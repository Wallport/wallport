/**
 * The Wallport server: one HTTP port serving the display shell, the display
 * socket, page rendering and the MCP endpoint.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import qrcode from "qrcode-generator";
import { WebSocketServer, type WebSocket } from "ws";
import { AppError, AppHost } from "./apps/apps.js";
import { Director } from "./director/director.js";
import { JobHost } from "./jobs/jobs.js";
import { describeDisplay, handleMcp, type DisplayStatus } from "./mcp.js";
import { Oidc, SignInError, type OidcConfig } from "./oidc.js";
import { Registry, RegistryError, ROTATIONS, type Display, type Rotation, type Viewport } from "./registry.js";

export interface WallportOptions {
  /** Folder for Wallport's own state. `null` keeps everything in memory. */
  dataDir: string | null;
  host: string;
  port: number;
  /** Bearer token an MCP client must present. */
  adminToken: string;
  /**
   * Lets people sign in to add a display by scanning the code on it. Without
   * it, displays are added only through MCP.
   */
  oidc?: OidcConfig | null;
  /** A page's app query that takes longer than this is stopped. */
  appTimeoutMs?: number;
  /** Folder holding files offered for download. Defaults to `downloads/` beside `src/`. */
  downloadsDir?: string;
  /** How often the director and the job host look at the clock. Tests use 0 and call tick(). */
  tickMs?: number;
}

export interface Wallport {
  port: number;
  registry: Registry;
  apps: AppHost;
  director: Director;
  jobs: JobHost;
  close(): Promise<void>;
}

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const DOWNLOADS_DIR = fileURLToPath(new URL("../downloads/", import.meta.url));
const TICKET_TTL_MS = 60_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;
const MAX_LIVE_PER_DISPLAY = 20;
const MAX_APP_CALLS_IN_FLIGHT = 8;
/** A display may make this many app calls at once, then APP_CALLS_PER_SECOND. */
const APP_CALL_BURST = 60;
const APP_CALLS_PER_SECOND = 30;

/** The shell may only load its own files and frame pages Wallport renders. */
const SHELL_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' ws: wss:; frame-src 'self'; base-uri 'none'; form-action 'none'";

/**
 * A page is someone else's code on a wall. It runs in an opaque origin, with
 * no network access at all, and cannot navigate, open windows or show dialogs.
 */
const PAGE_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";

/**
 * In every page: wallport.query and wallport.live, which reach the page's app
 * through the shell. The page itself still has no network.
 */
const APP_CLIENT = `window.wallport=(function(){var n=0,calls={},lives={};
addEventListener("message",function(e){if(e.source!==parent)return;var m=e.data;if(!m||m.wallport!=="app")return;
if(calls[m.id]){var c=calls[m.id];delete calls[m.id];if(m.errors&&m.errors.length&&!m.data){var err=new Error(m.errors.join("; "));err.errors=m.errors;c[1](err)}else c[0](m.data)}
else if(lives[m.id])lives[m.id](m.data,m.errors||null)});
function send(op,q,v){var id="q"+(++n);parent.postMessage({wallport:"app",op:op,id:id,query:q,variables:v||{}},"*");return id}
return{query:function(q,v){return new Promise(function(ok,fail){calls[send("query",q,v)]=[ok,fail]})},
live:function(q,v,cb){var id=send("live",q,v);lives[id]=cb;return function(){if(!lives[id])return;delete lives[id];parent.postMessage({wallport:"app",op:"stop",id:id},"*")}}}})();`;

/** Added to every page: no zoom, no selection, no menus, and a signal to the shell that the page has loaded. */
const PAGE_PRELUDE = `<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>html{touch-action:manipulation;overscroll-behavior:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent}html,body{margin:0;height:100%;overflow:hidden}</style>
<script>(function(){var stop=function(e){e.preventDefault()};addEventListener("contextmenu",stop);addEventListener("gesturestart",stop);addEventListener("dragstart",stop);addEventListener("touchmove",function(e){if(e.touches.length>1)e.preventDefault()},{passive:false});addEventListener("DOMContentLoaded",function(){parent.postMessage({wallport:"ready"},"*")})})();</script>
<script>${APP_CLIENT}</script>
`;

interface Connection {
  socket: WebSocket;
  displayId: string;
  alive: boolean;
  /** Live queries this display's page is running, by the shell's reference. */
  lives: Map<string, { pageId: string; stop(): void }>;
  inFlight: number;
  /** App calls this display may still make before it is slowed down: refills over time. */
  allowance: number;
  allowanceAt: number;
  showing: DisplayStatus["showing"];
}

export async function startWallport(options: WallportOptions): Promise<Wallport> {
  const registry = new Registry(options.dataDir ? join(options.dataDir, "registry.json") : null);
  const apps = new AppHost({ dataDir: options.dataDir, timeoutMs: options.appTimeoutMs });
  // The one place that decides what every display shows.
  const director = new Director(registry, {
    file: options.dataDir ? join(options.dataDir, "director.json") : null,
    tickMs: options.tickMs,
    appExists: (appId) => apps.get(appId) !== undefined,
  });
  const jobs = new JobHost({ file: options.dataDir ? join(options.dataDir, "jobs.json") : null, apps, director, tickMs: options.tickMs });
  const connections = new Set<Connection>();
  const tickets = new Map<string, { pageId: string; displayId: string; expires: number }>();
  const oidc = options.oidc ? new Oidc(options.oidc) : null;
  const publicUrl = options.oidc ? options.oidc.publicUrl.replace(/\/$/, "") : null;
  const secureCookies = publicUrl !== null && publicUrl.startsWith("https:");
  // Over HTTPS the __Host- prefix stops another site on a sibling domain planting these.
  const sessionCookie = `${secureCookies ? "__Host-" : ""}wallport_session`;
  const loginCookie = `${secureCookies ? "__Host-" : ""}wallport_login`;
  const assets = {
    // "/" is for people. A wall display opens "/display", so that someone who
    // only types the address is not taken for a screen.
    "/": { type: "text/html; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "home.html")) },
    "/home.js": { type: "text/javascript; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "home.js")) },
    "/nav.js": { type: "text/javascript; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "nav.js")) },
    "/display": { type: "text/html; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "display.html")) },
    "/shell.js": { type: "text/javascript; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "shell.js")) },
    "/shell.css": { type: "text/css; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "shell.css")) },
    "/pair": { type: "text/html; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "pair.html")) },
    "/pair.js": { type: "text/javascript; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "pair.js")) },
    "/displays": { type: "text/html; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "displays.html")) },
    "/displays.js": { type: "text/javascript; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "displays.js")) },
    "/pair.css": { type: "text/css; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "pair.css")) },
    "/favicon-light.svg": { type: "image/svg+xml", body: readFileSync(join(PUBLIC_DIR, "favicon-light.svg")) },
    "/favicon-dark.svg": { type: "image/svg+xml", body: readFileSync(join(PUBLIC_DIR, "favicon-dark.svg")) },
    "/logo.svg": { type: "image/svg+xml", body: readFileSync(join(PUBLIC_DIR, "logo.svg")) },
    "/logo-ink.svg": { type: "image/svg+xml", body: readFileSync(join(PUBLIC_DIR, "logo-ink.svg")) },
    "/fonts.css": { type: "text/css; charset=utf-8", body: readFileSync(join(PUBLIC_DIR, "fonts.css")) },
    "/fonts/libre-franklin-400.woff2": { type: "font/woff2", body: readFileSync(join(PUBLIC_DIR, "fonts/libre-franklin-400.woff2")) },
    "/fonts/libre-franklin-600.woff2": { type: "font/woff2", body: readFileSync(join(PUBLIC_DIR, "fonts/libre-franklin-600.woff2")) },
    "/fonts/libre-franklin-700.woff2": { type: "font/woff2", body: readFileSync(join(PUBLIC_DIR, "fonts/libre-franklin-700.woff2")) },
  } as Record<string, { type: string; body: Buffer }>;

  const status = (displayId: string): DisplayStatus => {
    const live = [...connections].filter((connection) => connection.displayId === displayId);
    return { online: live.length > 0, showing: live.at(-1)?.showing ?? null };
  };

  /** A display as the pages for people show it. */
  const forPeople = (display: Display) => {
    const described = describeDisplay(display, status(display.id), registry);
    const plan = director.plan(display.id);
    const nextPage = plan.next?.pageId ? registry.getPage(plan.next.pageId) : undefined;
    return {
      id: described.id,
      name: described.name,
      online: described.online,
      rotation: described.rotation,
      tags: display.tags,
      size: described.page_size ? { width: described.page_size.width, height: described.page_size.height } : null,
      page: described.assigned_page ? { id: described.assigned_page.id, name: described.assigned_page.name } : null,
      // Why it shows that, and what comes next: the director's view.
      plan: {
        source: plan.source,
        reason: plan.reason,
        until: plan.until,
        next: plan.next ? { page: nextPage ? { id: nextPage.id, name: nextPage.name } : null, at: plan.next.at } : null,
        pinned: director.getPin(display.id) !== null,
        scheduled: director.scheduleFor(display) !== null,
      },
      lastSeen: display.lastSeen,
    };
  };

  // ---- display socket -----------------------------------------------------

  const sendState = (connection: Connection, display: Display): void => {
    const page = display.paired && display.pageId ? registry.getPage(display.pageId) : undefined;
    // Live queries from a page that is no longer assigned stop with it.
    for (const [ref, live] of connection.lives) {
      if (live.pageId !== page?.id || !page?.appId) {
        live.stop();
        connection.lives.delete(ref);
      }
    }
    let pageState = null;
    if (page) {
      // A short-lived, single-use address: pages are never reachable by a guessable URL.
      const ticket = randomBytes(24).toString("base64url");
      tickets.set(ticket, { pageId: page.id, displayId: display.id, expires: Date.now() + TICKET_TTL_MS });
      pageState = { id: page.id, version: page.version, url: `/render/${ticket}` };
    }
    connection.socket.send(
      JSON.stringify({
        type: "state",
        paired: display.paired,
        name: display.name,
        code: display.paired ? null : display.pairingCode,
        // Something a signed-in phone can scan. It carries only the pairing code.
        scan: !display.paired && display.pairingCode && publicUrl ? scanCode(`${publicUrl}/pair?code=${display.pairingCode}`) : null,
        rotation: display.rotation,
        page: pageState,
      }),
    );
  };

  const pushState = (displayId: string): void => {
    const display = registry.getDisplay(displayId);
    if (!display) return;
    for (const connection of connections) {
      if (connection.displayId === displayId) sendState(connection, display);
    }
  };

  registry.on("display", pushState);
  registry.on("removed", (displayId) => {
    for (const connection of connections) {
      if (connection.displayId !== displayId) continue;
      connection.socket.send(JSON.stringify({ type: "forgotten" }));
      connection.socket.close(4001, "forgotten");
    }
  });

  /**
   * A page's call to its app, passed on by the shell. Only the page assigned to
   * this display can reach an app, and only the app that page belongs to.
   */
  const handleApp = (connection: Connection, message: any): void => {
    const ref = typeof message.ref === "string" && message.ref.length <= 64 ? message.ref : null;
    if (!ref) return;
    const answer = (result: { data: unknown; errors: string[] | null }) => {
      if (connection.socket.readyState === connection.socket.OPEN) connection.socket.send(JSON.stringify({ type: "app", ref, ...result }));
    };
    const refuse = (error: string) => answer({ data: null, errors: [error] });

    if (message.op === "stop") {
      connection.lives.get(ref)?.stop();
      connection.lives.delete(ref);
      return;
    }
    const now = Date.now();
    connection.allowance = Math.min(APP_CALL_BURST, connection.allowance + ((now - connection.allowanceAt) / 1000) * APP_CALLS_PER_SECOND);
    connection.allowanceAt = now;
    if (connection.allowance < 1) return refuse(`Too many calls: at most ${APP_CALLS_PER_SECOND} a second`);
    connection.allowance -= 1;

    const display = registry.getDisplay(connection.displayId);
    const page = display?.paired && display.pageId && display.pageId === message.pageId ? registry.getPage(display.pageId) : undefined;
    if (!page) return refuse("This page is no longer on this display");
    if (!page.appId || !apps.get(page.appId)) return refuse("This page has no app: publish it with an app_id");
    if (typeof message.query !== "string" || !message.query.trim()) return refuse("A query is needed");
    const variables = message.variables && typeof message.variables === "object" && !Array.isArray(message.variables) ? message.variables : {};

    if (message.op === "live") {
      if (connection.lives.size >= MAX_LIVE_PER_DISPLAY) return refuse(`A page can run at most ${MAX_LIVE_PER_DISPLAY} live queries`);
      connection.lives.get(ref)?.stop();
      try {
        connection.lives.set(ref, { pageId: page.id, stop: apps.live(page.appId, message.query, variables, answer) });
      } catch (error) {
        refuse(error instanceof AppError ? error.message : "The live query failed");
      }
      return;
    }
    if (message.op !== "query") return refuse("Unknown app operation");
    if (connection.inFlight >= MAX_APP_CALLS_IN_FLIGHT) return refuse("Too many queries at once");
    connection.inFlight += 1;
    apps
      .execute(page.appId, message.query, variables)
      .then(answer, (error) => refuse(error instanceof AppError ? error.message : "The query failed"))
      .finally(() => (connection.inFlight -= 1));
  };

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  sockets.on("connection", (socket: WebSocket) => {
    let connection: Connection | null = null;
    // A socket that never identifies itself is dropped.
    const helloTimer = setTimeout(() => socket.close(4000, "no hello"), 10_000);

    socket.on("message", (raw) => {
      let message: any;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return socket.close(4002, "bad message");
      }

      if (!connection) {
        if (message?.type !== "hello" || typeof message.id !== "string" || typeof message.token !== "string") {
          return socket.close(4002, "expected hello");
        }
        const display = registry.authenticate(message.id, message.token);
        if (!display) {
          socket.send(JSON.stringify({ type: "forgotten" }));
          return socket.close(4001, "forgotten");
        }
        clearTimeout(helloTimer);
        connection = { socket, displayId: display.id, alive: true, showing: null, lives: new Map(), inFlight: 0, allowance: APP_CALL_BURST, allowanceAt: Date.now() };
        connections.add(connection);
        registry.seen(display.id, { viewport: parseViewport(message.viewport), userAgent: text(message.userAgent, 300) });
        registry.refreshCode(display.id);
        sendState(connection, registry.getDisplay(display.id)!);
        return;
      }

      if (message?.type === "status") {
        connection.showing = parseShowing(message.showing);
        registry.seen(connection.displayId, { viewport: parseViewport(message.viewport) });
      } else if (message?.type === "refresh") {
        const display = registry.getDisplay(connection.displayId);
        if (display) sendState(connection, display);
      } else if (message?.type === "app") {
        handleApp(connection, message);
      }
    });

    socket.on("pong", () => {
      if (connection) connection.alive = true;
    });
    socket.on("close", () => {
      clearTimeout(helloTimer);
      if (connection) {
        for (const live of connection.lives.values()) live.stop();
        connection.lives.clear();
        connections.delete(connection);
      }
    });
    socket.on("error", () => socket.terminate());
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [ticket, entry] of tickets) if (entry.expires < now) tickets.delete(ticket);
    for (const connection of connections) {
      if (!connection.alive) {
        connection.socket.terminate();
        continue;
      }
      connection.alive = false;
      connection.socket.ping();
      registry.refreshCode(connection.displayId);
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  // ---- http ---------------------------------------------------------------

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const { pathname: path, searchParams: query } = new URL(req.url ?? "/", "http://wallport");

    if (path === "/mcp") {
      if (!isAuthorised(req, options.adminToken)) {
        res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" });
        return void res.end(JSON.stringify({ error: "Missing or wrong bearer token" }));
      }
      const body = req.method === "POST" ? JSON.parse((await readBody(req)).toString("utf8") || "null") : undefined;
      return handleMcp({ registry, apps, director, jobs, status }, req, res, body);
    }

    if (req.method === "GET" && path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ ok: true }));
    }

    const asset = req.method === "GET" ? assets[path] : undefined;
    if (asset) {
      res.writeHead(200, {
        "content-type": asset.type,
        "content-security-policy": SHELL_CSP,
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "cache-control": "no-cache",
      });
      return void res.end(asset.body);
    }

    if (req.method === "POST" && path === "/api/displays") {
      // Only the shell, loaded from this server, may register a display.
      if (!sameOrigin(req)) return void send(res, 403, { error: "Cross-origin request refused" });
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      try {
        const { display, token } = registry.registerDisplay({
          viewport: parseViewport(body.viewport),
          userAgent: text(req.headers["user-agent"], 300),
        });
        return void send(res, 201, { id: display.id, token });
      } catch (error) {
        if (error instanceof RegistryError) return void send(res, 429, { error: error.message });
        throw error;
      }
    }

    // ---- people: sign in, then add the display in front of them ----------------

    if (req.method === "GET" && path === "/api/me") {
      const user = oidc?.user(cookie(req, sessionCookie)) ?? null;
      const androidApp = existsSync(join(options.downloadsDir ?? DOWNLOADS_DIR, "wallport-display.apk"));
      return void send(res, 200, { signInAvailable: oidc !== null, user: user ? { name: user.name } : null, androidApp });
    }

    if (oidc && req.method === "GET" && path === "/auth/login") {
      try {
        const { url, state } = await oidc.begin(safeReturn(query.get("return")));
        res.writeHead(302, { location: url, "set-cookie": setCookie(loginCookie, state, 600, secureCookies), "cache-control": "no-store" });
        return void res.end();
      } catch (error) {
        return authFailed(res, error);
      }
    }

    if (oidc && req.method === "GET" && path === "/auth/callback") {
      try {
        const code = query.get("code");
        const state = query.get("state");
        if (!code || !state) throw new SignInError("Sign-in was cancelled or did not complete. Scan the code again.");
        const done = await oidc.complete({ code, state, cookieState: cookie(req, loginCookie) });
        res.writeHead(302, {
          location: done.returnTo,
          "set-cookie": [setCookie(sessionCookie, done.sessionId, done.maxAgeSeconds, secureCookies), setCookie(loginCookie, "", 0, secureCookies)],
          "cache-control": "no-store",
        });
        return void res.end();
      } catch (error) {
        return authFailed(res, error);
      }
    }

    if (oidc && req.method === "POST" && path === "/auth/logout") {
      if (!sameOrigin(req)) return void send(res, 403, { error: "Cross-origin request refused" });
      oidc.signOut(cookie(req, sessionCookie));
      res.writeHead(200, { "content-type": "application/json", "set-cookie": setCookie(sessionCookie, "", 0, secureCookies), "cache-control": "no-store" });
      return void res.end(JSON.stringify({ ok: true }));
    }

    if (req.method === "GET" && path === "/api/displays") {
      if (!oidc?.user(cookie(req, sessionCookie))) return void send(res, 401, { error: "Sign in first" });
      const all = registry.listDisplays();
      return void send(res, 200, {
        displays: all.filter((display) => display.paired).map(forPeople),
        pages: registry.listPages().map((page) => ({ id: page.id, name: page.name })),
        // Displays that are switched on and showing a code, not yet added.
        waiting: all.filter((display) => !display.paired && status(display.id).online).length,
      });
    }

    if (req.method === "POST" && ["/api/pair", "/api/configure", "/api/show", "/api/resume", "/api/unpair"].includes(path)) {
      if (!sameOrigin(req)) return void send(res, 403, { error: "Cross-origin request refused" });
      if (!oidc?.user(cookie(req, sessionCookie))) return void send(res, 401, { error: "Sign in first" });
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}") ?? {};
      const rotation = ROTATIONS.includes(body.rotation) ? (body.rotation as Rotation) : undefined;
      const name = text(body.name, 60)?.trim() || undefined;
      try {
        if (path === "/api/pair") {
          if (typeof body.code !== "string" || !name) return void send(res, 400, { error: "A pairing code and a name are needed" });
          const display = registry.pair(body.code.slice(0, 32), { name, rotation });
          return void send(res, 200, { id: display.id, name: display.name, rotation: display.rotation });
        }
        if (typeof body.id !== "string") return void send(res, 400, { error: "A display is needed" });
        if (path === "/api/configure") {
          if (name === undefined && rotation === undefined) return void send(res, 400, { error: "A name or a rotation is needed" });
          return void send(res, 200, forPeople(registry.configure(body.id, { name, rotation })));
        }
        if (path === "/api/show") {
          if (body.pageId !== null && typeof body.pageId !== "string") return void send(res, 400, { error: "A page, or null for nothing, is needed" });
          director.pin(body.id, body.pageId, { by: "person" });
          return void send(res, 200, forPeople(registry.getDisplay(body.id)!));
        }
        if (path === "/api/resume") {
          director.release(body.id);
          return void send(res, 200, forPeople(registry.getDisplay(body.id)!));
        }
        // Only displays that have been added are listed, so only those can be removed here.
        if (!registry.getDisplay(body.id)?.paired) return void send(res, 400, { error: "No such display" });
        registry.unpair(body.id);
        return void send(res, 200, { ok: true });
      } catch (error) {
        if (error instanceof RegistryError) return void send(res, 400, { error: error.message });
        throw error;
      }
    }

    // The Android display app, when this build includes it (CI puts it in downloads/).
    if (req.method === "GET" && path === "/downloads/wallport-display.apk") {
      let app: Buffer;
      try {
        // Read whole (it is tens of kilobytes) so a missing or unreadable file is an answer, not a crash.
        app = await readFile(join(options.downloadsDir ?? DOWNLOADS_DIR, "wallport-display.apk"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("android app download failed:", (error as Error).message);
        return void send(res, 404, { error: "This Wallport does not include the Android app" });
      }
      res.writeHead(200, {
        "content-type": "application/vnd.android.package-archive",
        "content-length": app.length,
        "content-disposition": 'attachment; filename="wallport-display.apk"',
        "x-content-type-options": "nosniff",
        "cache-control": "no-cache",
      });
      return void res.end(app);
    }

    if (req.method === "GET" && path.startsWith("/render/")) {
      const ticket = path.slice("/render/".length);
      const entry = tickets.get(ticket);
      tickets.delete(ticket);
      const page = entry && entry.expires > Date.now() ? registry.getPage(entry.pageId) : undefined;
      if (!page) {
        res.writeHead(404, { "content-type": "text/plain", "content-security-policy": PAGE_CSP });
        return void res.end("This page link has expired.");
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": PAGE_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      });
      const display = registry.getDisplay(entry!.displayId);
      return void res.end(withPrelude(page.html, { id: entry!.displayId, name: display?.name ?? null }));
    }

    send(res, 404, { error: "Not found" });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const tooLarge = error instanceof BodyTooLarge;
      const badJson = error instanceof SyntaxError;
      if (!tooLarge && !badJson) console.error("request failed:", error);
      if (!res.headersSent) send(res, tooLarge ? 413 : badJson ? 400 : 500, { error: tooLarge ? "Request too large" : badJson ? "Invalid JSON" : "Internal error" });
      else res.end();
    });
  });

  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://wallport").pathname;
    if (path !== "/ws" || !sameOrigin(req)) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit("connection", ws, req));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });

  return {
    port: (server.address() as AddressInfo).port,
    registry,
    apps,
    director,
    jobs,
    close: async () => {
      clearInterval(heartbeat);
      director.close();
      await jobs.close();
      await apps.close();
      for (const connection of connections) connection.socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---- helpers --------------------------------------------------------------

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BodyTooLarge());
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function isAuthorised(req: IncomingMessage, adminToken: string): boolean {
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const wanted = Buffer.from(adminToken);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** True when the request comes from a page this server served. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}


function cookie(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at !== -1 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return null;
}

function setCookie(name: string, value: string, maxAgeSeconds: number, secure: boolean): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** After signing in, a person may only be sent back to the home page, the displays page or the pairing page. */
function safeReturn(value: string | null): string {
  return value && /^\/(displays|pair(\?code=[A-Za-z0-9]{1,12})?)?$/.test(value) ? value : "/pair";
}

function authFailed(res: ServerResponse, error: unknown): void {
  if (!(error instanceof SignInError)) console.error("sign-in failed:", error);
  const message = error instanceof SignInError ? error.message : "Sign-in failed. Try again.";
  const safe = message.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  res.writeHead(error instanceof SignInError ? 400 : 502, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<meta name="color-scheme" content="dark light"><title>Wallport</title>` +
      `<link rel="stylesheet" href="/fonts.css"><link rel="stylesheet" href="/pair.css">` +
      `<header class="bar"><a class="brand" href="/"><picture><source srcset="/logo-ink.svg" media="(prefers-color-scheme: light)">` +
      `<img src="/logo.svg" alt="Wallport" width="116" height="22"></picture></a></header>` +
      `<main><h1>Could not sign in</h1><p>${safe}</p><p><a href="/pair">Back to Wallport</a></p></main>`,
  );
}

/** The rows of a QR code for `value`, each a string of 1 (dark) and 0 (light). */
function scanCode(value: string): string[] {
  const code = qrcode(0, "M");
  code.addData(value);
  code.make();
  const size = code.getModuleCount();
  const rows: string[] = [];
  for (let row = 0; row < size; row++) {
    let line = "";
    for (let column = 0; column < size; column++) line += code.isDark(row, column) ? "1" : "0";
    rows.push(line);
  }
  return rows;
}

function withPrelude(html: string, display: { id: string; name: string | null }): string {
  // Which display the page is on, as JSON that cannot close the script element.
  const identity = JSON.stringify(display).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const prelude = PAGE_PRELUDE + `<script>wallport.display=${identity};</script>\n`;
  const head = /<head[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + "\n" + prelude + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  const at = doctype ? doctype[0].length : 0;
  return html.slice(0, at) + "\n" + prelude + html.slice(at);
}

function parseViewport(value: any): Viewport | null {
  const width = Number(value?.width);
  const height = Number(value?.height);
  const dpr = Number(value?.dpr);
  const sane = (n: number, max: number) => Number.isFinite(n) && n > 0 && n <= max;
  return sane(width, 20_000) && sane(height, 20_000) && sane(dpr, 16) ? { width: Math.round(width), height: Math.round(height), dpr } : null;
}

function parseShowing(value: any): DisplayStatus["showing"] {
  return typeof value?.pageId === "string" && Number.isInteger(value?.version) ? { pageId: value.pageId.slice(0, 64), version: value.version } : null;
}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}
