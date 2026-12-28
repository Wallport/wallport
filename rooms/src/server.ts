/**
 * Serves the rooms pages and the meeting point.
 *
 * The meeting point only introduces devices: each one listens at its own
 * public key, and others post sealed notes there. It keeps nothing, and it
 * cannot read a note or forge one. Once two devices are linked, their traffic
 * does not come here.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { extname, join, relative } from "node:path";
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

const ADDRESS = /^[A-Za-z0-9_-]{43}$/;
const MAX_NOTE = 64 * 1024;
const MAX_SOCKETS = 2000;
/** A note limit per device: a burst, then a steady rate each second. */
const BURST = 120;
const PER_SECOND = 30;

export interface RoomsOptions {
  host?: string;
  port?: number;
  /** The address phones should open, when it is not this machine's own. */
  publicUrl?: string;
  /** STUN servers, for links between different networks. None by default. */
  stun?: string[];
}

/** This machine's address on the local network. */
export function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  }
  return null;
}

/** Where other devices would reach the browser on the far end of a socket. */
function deviceAddress(req: IncomingMessage): string | null {
  const address = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (address === "::1" || address.startsWith("127.")) return lanAddress();
  return /^\d+(\.\d+){3}$/.test(address) ? address : null;
}

export async function startRooms(options: RoomsOptions = {}) {
  const files = new Map<string, { type: string; body: Buffer }>();
  const load = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) load(path);
      else {
        const type = TYPES[extname(name)];
        if (type) files.set("/" + relative(PUBLIC, path).replaceAll("\\", "/"), { type, body: readFileSync(path) });
      }
    }
  };
  load(PUBLIC);
  const ROUTES: Record<string, string> = { "/": "/screen.html", "/phone": "/phone.html", "/join": "/join.html" };
  let port = options.port ?? 7412;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const headers = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-cache" };
    const path = (req.url ?? "/").split("?")[0]!;
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, headers).end();
    if (path === "/config.json") {
      const lan = lanAddress();
      const address = options.publicUrl ?? (lan ? `http://${lan}:${port}` : null);
      res.writeHead(200, { ...headers, "content-type": "application/json" });
      return void res.end(JSON.stringify({ address, fixed: Boolean(options.publicUrl), stun: options.stun ?? [] }));
    }
    const file = files.get(ROUTES[path] ?? path);
    if (!file) return void res.writeHead(404, { ...headers, "content-type": "text/plain" }).end("Not found");
    res.writeHead(200, {
      ...headers,
      "content-type": file.type,
      "content-security-policy": path === "/frame.html" ? FRAME_CSP : PAGE_CSP,
    });
    res.end(file.body);
  });

  const listening = new Map<string, Set<WebSocket>>();
  const meeting = new WebSocketServer({ noServer: true, maxPayload: MAX_NOTE });
  server.on("upgrade", (req, socket, head) => {
    // Only pages from this address: another website must not use a visitor's browser to post here.
    let from = "";
    try {
      from = new URL(req.headers.origin ?? "").host;
    } catch {}
    if (req.url !== "/meet" || from !== req.headers.host || meeting.clients.size >= MAX_SOCKETS) return void socket.destroy();
    meeting.handleUpgrade(req, socket, head, (client) => meeting.emit("connection", client, req));
  });

  meeting.on("connection", (client: WebSocket, req: IncomingMessage) => {
    let at: string | null = null;
    let allowance = BURST;
    let last = Date.now();
    const alive = setInterval(() => client.ping(), 25_000);
    client.send(JSON.stringify({ t: "you", ip: deviceAddress(req) }));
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
      if (message?.t === "listen" && !at && ADDRESS.test(message.at)) {
        at = message.at as string;
        if (!listening.has(at)) listening.set(at, new Set());
        listening.get(at)!.add(client);
      } else if (message?.t === "send" && ADDRESS.test(message.to) && typeof message.note === "string") {
        for (const other of listening.get(message.to) ?? []) other.send(JSON.stringify({ t: "note", note: message.note }));
      }
    });
    client.on("error", () => client.terminate());
    client.on("close", () => {
      clearInterval(alive);
      if (!at) return;
      listening.get(at)?.delete(client);
      if (!listening.get(at)?.size) listening.delete(at);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, options.host ?? "0.0.0.0", resolve);
  });
  port = (server.address() as { port: number }).port;
  return {
    port,
    close: async () => {
      for (const client of meeting.clients) client.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
