/**
 * Serves the rooms pages, with a small relay of its own beside them.
 *
 * Nothing here is needed: public/ is plain files that any web host can serve,
 * and devices then meet through the public relays in public/config.json. The
 * relay here is for a network with no internet, and for tests.
 */
import { readFile, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";

const PUBLIC = fileURLToPath(new URL("../public", import.meta.url));

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' ws: wss:; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The outer of an app's two frames. The app's own frame is written inside it
 * and inherits this policy: no network, and an opaque origin. Because the
 * outer frame may load no frames by address, the app cannot send data away by
 * navigating itself either.
 */
export const FRAME_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
};

const TAG = /^[A-Za-z0-9_-]{43}$/;
/** The kind of event the pages use: a relay passes it on and does not keep it. */
const KIND = 25050;
const MAX_EVENT = 64 * 1024;
const MAX_SOCKETS = 2000;
/** An event limit per device: a burst, then a steady rate each second. */
const BURST = 120;
const PER_SECOND = 30;

/**
 * As much of a Nostr relay as the pages use: it passes short-lived events to
 * whoever is listening for their tag, and stores nothing. It leaves signatures
 * unchecked, because the pages trust only what is sealed inside.
 */
export function attachRelay(server: Server, path: string, anyOrigin = false) {
  const listening = new Map<string, Map<WebSocket, string>>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_EVENT });
  server.on("upgrade", (req, socket, head) => {
    // Only pages from this address: another website must not use a visitor's browser to post here.
    // A browser always says where a page came from. An agent (src/agent.ts) is not a page, and doesn't.
    let from: string | undefined;
    try {
      if (req.headers.origin !== undefined) from = new URL(req.headers.origin).host;
      else from = req.headers.host;
    } catch {}
    if (req.url !== path || (!anyOrigin && from !== req.headers.host) || sockets.clients.size >= MAX_SOCKETS) return void socket.destroy();
    sockets.handleUpgrade(req, socket, head, (client) => sockets.emit("connection", client));
  });
  sockets.on("connection", (client: WebSocket) => {
    let tag: string | null = null;
    let allowance = BURST;
    let last = Date.now();
    const alive = setInterval(() => client.ping(), 25_000);
    client.on("message", (raw) => {
      const now = Date.now();
      allowance = Math.min(BURST, allowance + ((now - last) / 1000) * PER_SECOND);
      last = now;
      if (allowance < 1) return;
      allowance -= 1;
      let message: any;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!Array.isArray(message)) return;
      if (message[0] === "REQ" && !tag && typeof message[1] === "string" && message[1].length <= 64) {
        const wanted = message[2]?.["#t"]?.[0];
        if (typeof wanted !== "string" || !TAG.test(wanted)) return;
        tag = wanted;
        if (!listening.has(tag)) listening.set(tag, new Map());
        listening.get(tag)!.set(client, message[1]);
        client.send(JSON.stringify(["EOSE", message[1]]));
      } else if (message[0] === "EVENT") {
        const event = message[1];
        const to = event?.tags?.[0]?.[1];
        const ok = event?.kind === KIND && typeof event.id === "string" && typeof to === "string";
        if (ok) for (const [other, id] of listening.get(to) ?? []) other.send(JSON.stringify(["EVENT", id, event]));
        client.send(JSON.stringify(["OK", String(event?.id), ok, ok ? "" : "blocked: only rooms events"]));
      }
    });
    client.on("error", () => client.terminate());
    client.on("close", () => {
      clearInterval(alive);
      if (!tag) return;
      listening.get(tag)?.delete(client);
      if (!listening.get(tag)?.size) listening.delete(tag);
    });
  });
  return {
    close: () => {
      for (const client of sockets.clients) client.terminate();
    },
  };
}

export interface RoomsOptions {
  host?: string;
  port?: number;
  /** The address phones should open, when it is not this machine's own. */
  publicUrl?: string;
  /** Relays to use besides this server's own. Those in public/config.json by default. */
  relays?: string[];
  /** STUN servers, for links between different networks. Those in public/config.json by default. */
  stun?: string[];
  /** Lets pages served from elsewhere use this server's relay. */
  anyOrigin?: boolean;
  /** The folder of pages to serve: public/ by default. */
  pages?: string;
}

/** This machine's address on the local network. */
export function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  }
  return null;
}

/** Where other devices on this network would reach the browser that is asking. */
function deviceAddress(req: IncomingMessage): string | null {
  const address = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (address === "::1" || address.startsWith("127.")) return lanAddress();
  return /^\d+(\.\d+){3}$/.test(address) ? address : null;
}

/**
 * Reads a page's file as it is now, so an edit shows on the next load. Only the
 * file's one exact path will do: links that lead out of the folder, "..", and
 * other spellings that a disk accepts (such as capitals on a Mac) find nothing.
 */
async function readPage(folder: string, path: string): Promise<{ type: string; body: Buffer } | null> {
  const type = TYPES[extname(path)];
  if (!type) return null;
  try {
    const root = await realpath(folder);
    const file = await realpath(join(root, path));
    if (!file.startsWith(root + sep) || file !== root + path.replaceAll("/", sep)) return null;
    return { type, body: await readFile(file) };
  } catch {
    return null;
  }
}

export async function startRooms(options: RoomsOptions = {}) {
  const pages = options.pages ?? PUBLIC;
  const ROUTES: Record<string, string> = { "/": "/index.html" };
  let port = options.port ?? 7412;

  const answer = async (req: IncomingMessage, res: ServerResponse) => {
    const headers = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-cache" };
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, headers).end();
    if (path === "/config.json") {
      const defaults = JSON.parse(await readFile(join(pages, "config.json"), "utf8"));
      const lan = lanAddress();
      const address = options.publicUrl ? `${options.publicUrl}/` : lan ? `http://${lan}:${port}/` : null;
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      return void res.end(JSON.stringify({
        address,
        fixed: Boolean(options.publicUrl),
        ip: deviceAddress(req),
        relays: ["/relay", ...(options.relays ?? defaults.relays)],
        stun: options.stun ?? defaults.stun,
      }));
    }
    const file = await readPage(pages, ROUTES[path] ?? path);
    if (!file) return void res.writeHead(404, { ...headers, "content-type": "text/plain" }).end("Not found");
    res.writeHead(200, {
      ...headers,
      "content-type": file.type,
      "content-security-policy": path === "/frame.html" ? FRAME_CSP : PAGE_CSP,
    });
    res.end(file.body);
  };
  const server = createServer((req, res) => {
    answer(req, res).catch((error) => {
      // Such as config.json saved half-edited: say so, and keep serving.
      console.error(`${req.url}: ${error instanceof Error ? error.message : error}`);
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end("Something went wrong");
    });
  });

  const relay = attachRelay(server, "/relay", options.anyOrigin);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, options.host ?? "0.0.0.0", resolve);
  });
  port = (server.address() as { port: number }).port;
  return {
    port,
    close: async () => {
      relay.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
