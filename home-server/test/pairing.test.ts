import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import jsQRModule from "jsqr";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startWallport, type Wallport } from "../src/server.js";

// jsqr is CommonJS; its types describe the module, not the function Node hands over.
const jsQR = jsQRModule as unknown as typeof jsQRModule.default;

const CLIENT_ID = "wallport-test";
const PUBLIC_URL = "https://wallport.test";

let wallport: Wallport;
let base: string;
let issuer: FakeIssuer;
const cleanups: Array<() => unknown> = [];

/** A stand-in OpenID Connect provider: discovery, keys, and a token endpoint. */
interface FakeIssuer {
  url: string;
  /** What the next ID token says. `nonce` comes from the sign-in request. */
  claims: Record<string, unknown>;
  audience: string;
  tokenRequests: URLSearchParams[];
  close(): Promise<void>;
}

async function startIssuer(): Promise<FakeIssuer> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };
  const fake: FakeIssuer = { url: "", claims: {}, audience: CLIENT_ID, tokenRequests: [], close: async () => {} };
  const server: Server = createServer((req, res) => {
    const json = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/.well-known/openid-configuration") {
      return json({ issuer: fake.url, authorization_endpoint: `${fake.url}authorize`, token_endpoint: `${fake.url}token`, jwks_uri: `${fake.url}jwks` });
    }
    if (req.url === "/jwks") return json({ keys: [jwk] });
    if (req.url === "/token" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        fake.tokenRequests.push(new URLSearchParams(body));
        const idToken = await new SignJWT(fake.claims)
          .setProtectedHeader({ alg: "RS256", kid: "test" })
          .setIssuer(fake.url)
          .setAudience(fake.audience)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        json({ access_token: "unused", token_type: "Bearer", id_token: idToken });
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  fake.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return fake;
}

beforeEach(async () => {
  issuer = await startIssuer();
  wallport = await startWallport({
    dataDir: null,
    host: "127.0.0.1",
    port: 0,
    adminToken: "test-admin-token",
    oidc: { issuer: issuer.url, clientId: CLIENT_ID, clientSecret: "test-secret", publicUrl: PUBLIC_URL },
  });
  base = `http://127.0.0.1:${wallport.port}`;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await wallport.close();
  await issuer.close();
});

/** Registers a display and returns the first state the server sends it. */
async function waitingDisplay() {
  const response = await fetch(`${base}/api/displays`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ viewport: { width: 800, height: 1280, dpr: 2 } }),
  });
  const me = (await response.json()) as { id: string; token: string };
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws`, { origin: base });
  cleanups.push(() => socket.terminate());
  const states: any[] = [];
  socket.on("message", (raw) => states.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  socket.send(JSON.stringify({ type: "hello", ...me, viewport: { width: 800, height: 1280, dpr: 2 }, userAgent: "FakeDisplay/1.0" }));
  await expect.poll(() => states.length).toBeGreaterThan(0);
  return { id: me.id, states, first: states[0] };
}

function cookies(response: Response): Record<string, string> {
  const jar: Record<string, string> = {};
  for (const line of response.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const at = pair!.indexOf("=");
    jar[pair!.slice(0, at)] = pair!.slice(at + 1);
  }
  return jar;
}

/** Walks the sign-in as a browser would and returns the session cookie header. */
async function signIn(returnTo = "/pair", claims: Record<string, unknown> = { sub: "user-1", name: "Ada" }) {
  const login = await fetch(`${base}/auth/login?return=${encodeURIComponent(returnTo)}`, { redirect: "manual" });
  expect(login.status).toBe(302);
  const authorize = new URL(login.headers.get("location")!);
  const state = authorize.searchParams.get("state")!;
  issuer.claims = { ...claims, nonce: authorize.searchParams.get("nonce") };
  const callback = await fetch(`${base}/auth/callback?code=abc&state=${state}`, {
    redirect: "manual",
    headers: { cookie: `__Host-wallport_login=${cookies(login)["__Host-wallport_login"]}` },
  });
  return { authorize, callback, session: `__Host-wallport_session=${cookies(callback)["__Host-wallport_session"]}` };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, ...headers }, body: JSON.stringify(body) });

describe("adding a display by scanning it", () => {
  it("shows a code that scans to the pairing page", async () => {
    const display = await waitingDisplay();
    const rows: string[] = display.first.scan;
    const scale = 4;
    const border = 4;
    const size = (rows.length + border * 2) * scale;
    const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
    rows.forEach((row, y) =>
      [...row].forEach((module, x) => {
        if (module !== "1") return;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const at = (((y + border) * scale + dy) * size + (x + border) * scale + dx) * 4;
            pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
          }
        }
      }),
    );
    expect(jsQR(pixels, size, size)?.data).toBe(`${PUBLIC_URL}/pair?code=${display.first.code}`);
  });

  it("pairs the display for a signed-in person, who can then turn its picture", async () => {
    const display = await waitingDisplay();
    const { authorize, callback, session } = await signIn(`/pair?code=${display.first.code}`);

    expect(authorize.searchParams.get("redirect_uri")).toBe(`${PUBLIC_URL}/auth/callback`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`/pair?code=${display.first.code}`);
    expect(issuer.tokenRequests[0]!.get("code_verifier")).toBeTruthy();

    const me = await (await fetch(`${base}/api/me`, { headers: { cookie: session } })).json();
    expect(me).toEqual({ signInAvailable: true, user: { name: "Ada" }, androidApp: false });

    const paired = await post("/api/pair", { code: display.first.code.toLowerCase(), name: " Kitchen " }, { cookie: session });
    expect(paired.status).toBe(200);
    expect(await paired.json()).toEqual({ id: display.id, name: "Kitchen", rotation: 0 });
    await expect.poll(() => display.states.at(-1)).toMatchObject({ paired: true, name: "Kitchen", scan: null });

    const turned = await post("/api/configure", { id: display.id, rotation: 180 }, { cookie: session });
    expect(turned.status).toBe(200);
    await expect.poll(() => display.states.at(-1)?.rotation).toBe(180);

    const out = await post("/auth/logout", {}, { cookie: session });
    expect(out.status).toBe(200);
    expect((await post("/api/configure", { id: display.id, rotation: 0 }, { cookie: session })).status).toBe(401);
  });

  it("refuses to pair without a session, from another origin, or with a wrong code", async () => {
    const display = await waitingDisplay();
    expect((await post("/api/pair", { code: display.first.code, name: "Kitchen" })).status).toBe(401);
    expect((await post("/api/pair", { code: display.first.code, name: "Kitchen" }, { cookie: "__Host-wallport_session=made-up" })).status).toBe(401);

    const { session } = await signIn();
    expect((await post("/api/pair", { code: display.first.code, name: "Kitchen" }, { cookie: session, origin: "https://elsewhere.example" })).status).toBe(403);
    const wrong = await post("/api/pair", { code: "ZZZZZZ", name: "Kitchen" }, { cookie: session });
    expect(wrong.status).toBe(400);
    expect(display.states.at(-1).paired).toBe(false);
  });

  it("returns a person who signed in from the home page to the home page, and nowhere else on the site", async () => {
    expect((await signIn("/")).callback.headers.get("location")).toBe("/");
    expect((await signIn("/displays")).callback.headers.get("location")).toBe("/displays");
    for (const elsewhere of ["/display", "/mcp", "//elsewhere.example/", "/pair/../display", "/displays?code=ABC234", "/displays/"]) {
      expect((await signIn(elsewhere)).callback.headers.get("location")).toBe("/pair");
    }
  });

  it("shows the same bar, with a place for the account, on every page for people", async () => {
    for (const path of ["/", "/displays", "/pair"]) {
      const html = await (await fetch(`${base}${path}`)).text();
      expect(html).toContain('<nav aria-label="Main">');
      expect(html).toContain('<a href="/displays"');
      expect(html.match(/aria-current="page"/g)).toHaveLength(1);
      expect(html).toContain('id="account"');
      expect(html).toContain('<script src="/nav.js"></script>');
    }
    expect((await fetch(`${base}/nav.js`)).status).toBe(200);
  });

  it("rejects a sign-in that another browser started, is replayed, or sends people elsewhere", async () => {
    const login = await fetch(`${base}/auth/login?return=${encodeURIComponent("https://elsewhere.example/")}`, { redirect: "manual" });
    const authorize = new URL(login.headers.get("location")!);
    const state = authorize.searchParams.get("state")!;
    issuer.claims = { sub: "user-1", nonce: authorize.searchParams.get("nonce") };

    // No cookie from the browser that started it.
    const planted = await fetch(`${base}/auth/callback?code=abc&state=${state}`, { redirect: "manual" });
    expect(planted.status).toBe(400);
    expect(planted.headers.get("set-cookie")).toBeNull();
    // The state is used up, even with the right cookie.
    const replay = await fetch(`${base}/auth/callback?code=abc&state=${state}`, { redirect: "manual", headers: { cookie: `__Host-wallport_login=${state}` } });
    expect(replay.status).toBe(400);

    // A return address outside the pairing page is ignored.
    const { callback } = await signIn("//elsewhere.example/pair");
    expect(callback.headers.get("location")).toBe("/pair");
  });

  it("rejects an identity for another app, with the wrong nonce, or outside the allowed groups", async () => {
    issuer.audience = "some-other-app";
    expect((await signIn()).callback.status).toBe(400);
    issuer.audience = CLIENT_ID;

    const login = await fetch(`${base}/auth/login`, { redirect: "manual" });
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    issuer.claims = { sub: "user-1", nonce: "not-the-one-sent" };
    const wrongNonce = await fetch(`${base}/auth/callback?code=abc&state=${state}`, { redirect: "manual", headers: { cookie: `__Host-wallport_login=${state}` } });
    expect(wrongNonce.status).toBe(400);

    await wallport.close();
    wallport = await startWallport({
      dataDir: null,
      host: "127.0.0.1",
      port: 0,
      adminToken: "test-admin-token",
      oidc: { issuer: issuer.url, clientId: CLIENT_ID, publicUrl: PUBLIC_URL, allowedGroups: ["wallport-admins"] },
    });
    base = `http://127.0.0.1:${wallport.port}`;
    expect((await signIn("/pair", { sub: "user-2", groups: ["family"] })).callback.status).toBe(400);
    expect((await signIn("/pair", { sub: "user-3", groups: ["family", "wallport-admins"] })).callback.status).toBe(302);
  });
});

describe("managing displays", () => {
  /** A display that a signed-in person has added. */
  async function addedDisplay(session: string, name = "Kitchen") {
    const display = await waitingDisplay();
    expect((await post("/api/pair", { code: display.first.code, name }, { cookie: session })).status).toBe(200);
    return display;
  }
  const list = async (session: string) => (await fetch(`${base}/api/displays`, { headers: { cookie: session } })).json() as Promise<any>;

  it("lists the displays that have been added, what each shows, and how many are waiting", async () => {
    const { session } = await signIn("/displays");
    const kitchen = await addedDisplay(session);
    await waitingDisplay();
    const page = wallport.registry.publishPage({ name: "Weather", html: "<p>Sunny</p>" });
    wallport.director.pin(kitchen.id, page.id, { by: "person" });

    const listed = await list(session);
    expect(listed.displays).toEqual([
      {
        id: kitchen.id,
        name: "Kitchen",
        online: true,
        rotation: 0,
        tags: [],
        size: { width: 800, height: 1280 },
        page: { id: page.id, name: "Weather" },
        plan: { source: "pin", reason: "Shown by a person until someone resumes the schedule", until: null, next: null, pinned: true, scheduled: false },
        lastSeen: expect.any(Number),
      },
    ]);
    expect(listed.pages).toEqual([{ id: page.id, name: "Weather" }]);
    expect(listed.waiting).toBe(1);
    // Nothing a display or a page keeps private leaves the server.
    expect(JSON.stringify(listed)).not.toMatch(/token|Sunny|pairingCode/);
  });

  it("renames a display, turns it, changes its page and clears it", async () => {
    const { session } = await signIn("/displays");
    const display = await addedDisplay(session);
    const page = wallport.registry.publishPage({ name: "Weather", html: "<p>Sunny</p>" });

    const renamed = await post("/api/configure", { id: display.id, name: " Hallway " }, { cookie: session });
    expect(await renamed.json()).toMatchObject({ id: display.id, name: "Hallway", rotation: 0 });
    await expect.poll(() => display.states.at(-1)?.name).toBe("Hallway");

    const turned = await post("/api/configure", { id: display.id, rotation: 90 }, { cookie: session });
    expect(await turned.json()).toMatchObject({ name: "Hallway", rotation: 90, size: { width: 1280, height: 800 } });

    const shown = await post("/api/show", { id: display.id, pageId: page.id }, { cookie: session });
    expect(await shown.json()).toMatchObject({ page: { id: page.id, name: "Weather" } });
    await expect.poll(() => display.states.at(-1)?.page?.id).toBe(page.id);

    const cleared = await post("/api/show", { id: display.id, pageId: null }, { cookie: session });
    expect(await cleared.json()).toMatchObject({ page: null });
    await expect.poll(() => display.states.at(-1)?.page).toBe(null);

    expect((await post("/api/configure", { id: display.id }, { cookie: session })).status).toBe(400);
    expect((await post("/api/configure", { id: display.id, name: "   " }, { cookie: session })).status).toBe(400);
    expect((await post("/api/show", { id: display.id }, { cookie: session })).status).toBe(400);
    expect((await post("/api/show", { id: display.id, pageId: "no-such-page" }, { cookie: session })).status).toBe(400);
    expect((await list(session)).displays[0]).toMatchObject({ name: "Hallway", rotation: 90, page: null });
  });

  it("says why a display shows its page, and hands it back to its schedule", async () => {
    const { session } = await signIn("/displays");
    const display = await addedDisplay(session);
    const photos = wallport.registry.publishPage({ name: "Photos", html: "<p>photos</p>" });
    const recipe = wallport.registry.publishPage({ name: "Recipe", html: "<p>recipe</p>" });
    wallport.director.setSchedule({ name: "Kitchen", displayIds: [display.id], rotation: { items: [{ pageId: photos.id }], dwellSec: 600 } });

    expect((await list(session)).displays[0]).toMatchObject({
      page: { name: "Photos" },
      plan: { source: "rotation", reason: "Kitchen: rotation, 1 of 1", pinned: false, scheduled: true },
    });
    const shown = await (await post("/api/show", { id: display.id, pageId: recipe.id }, { cookie: session })).json();
    expect(shown).toMatchObject({ page: { name: "Recipe" }, plan: { source: "pin", pinned: true, scheduled: true } });
    await expect.poll(() => display.states.at(-1)?.page?.id).toBe(recipe.id);

    const resumed = await (await post("/api/resume", { id: display.id }, { cookie: session })).json();
    expect(resumed).toMatchObject({ page: { name: "Photos" }, plan: { source: "rotation", pinned: false } });
    await expect.poll(() => display.states.at(-1)?.page?.id).toBe(photos.id);
    expect((await post("/api/resume", { id: display.id })).status).toBe(401);
  });

  it("removes a display, which goes back to needing to be added", async () => {
    const { session } = await signIn("/displays");
    const display = await addedDisplay(session);
    const waiting = await waitingDisplay();

    // A display that has not been added is not this page's to remove.
    expect((await post("/api/unpair", { id: waiting.id }, { cookie: session })).status).toBe(400);
    expect((await post("/api/unpair", { id: "no-such-display" }, { cookie: session })).status).toBe(400);

    const removed = await post("/api/unpair", { id: display.id }, { cookie: session });
    expect(removed.status).toBe(200);
    await expect.poll(() => display.states.at(-1)).toEqual({ type: "forgotten" });
    expect((await list(session)).displays).toEqual([]);
  });

  it("is closed to anyone not signed in, and to other sites", async () => {
    const { session } = await signIn("/displays");
    const display = await addedDisplay(session);

    expect((await fetch(`${base}/api/displays`)).status).toBe(401);
    expect((await fetch(`${base}/api/displays`, { headers: { cookie: "__Host-wallport_session=made-up" } })).status).toBe(401);
    for (const [path, body] of [
      ["/api/configure", { id: display.id, name: "Mine" }],
      ["/api/show", { id: display.id, pageId: null }],
      ["/api/unpair", { id: display.id }],
    ] as const) {
      expect((await post(path, body)).status).toBe(401);
      expect((await post(path, body, { cookie: session, origin: "https://elsewhere.example" })).status).toBe(403);
    }
    expect((await list(session)).displays[0]).toMatchObject({ name: "Kitchen" });
  });
});

describe("without sign-in configured", () => {
  it("shows no code to scan and offers no sign-in", async () => {
    await wallport.close();
    wallport = await startWallport({ dataDir: null, host: "127.0.0.1", port: 0, adminToken: "test-admin-token" });
    base = `http://127.0.0.1:${wallport.port}`;

    const display = await waitingDisplay();
    expect(display.first.scan).toBeNull();
    expect(await (await fetch(`${base}/api/me`)).json()).toEqual({ signInAvailable: false, user: null, androidApp: false });
    expect((await fetch(`${base}/auth/login`, { redirect: "manual" })).status).toBe(404);
    expect((await post("/api/pair", { code: display.first.code, name: "Kitchen" })).status).toBe(401);
    expect((await fetch(`${base}/pair`)).status).toBe(200);
  });
});
