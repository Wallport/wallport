/**
 * Checks a room in real browsers: three screens, a phone and a player, each in
 * its own browser profile, linked by WebRTC. The phone and then the relays go
 * away halfway through the quiz, and it has to carry on.
 *
 *   npx tsx scripts/browser-check.ts [screenshot-folder]
 *
 * CHROME=/path/to/browser picks the browser.
 */
import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import jsqr from "jsqr";
import { chromium, type BrowserContextOptions, type Frame, type Page } from "playwright-core";
import { startRooms } from "../src/server.js";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shots = resolve(process.argv[2] ?? "browser-check");
mkdirSync(shots, { recursive: true });

// The package is CommonJS, and its types describe only the wrapped export.
const jsQR = ((jsqr as any).default ?? jsqr) as typeof jsqr.default;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
async function until(name: string, test: () => Promise<unknown>, ms = 15_000): Promise<boolean> {
  const end = Date.now() + ms;
  const begun = Date.now();
  let last = "";
  while (Date.now() < end) {
    try {
      if (await test()) return check(name, true, `${((Date.now() - begun) / 1000).toFixed(1)} s`), true;
    } catch (error) {
      last = String(error).split("\n")[0]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  check(name, false, last || "timed out");
  return false;
}

// The pages come from a plain file host, in a folder of a site, with no headers of its own.
// Two relays stand in for public ones, and a third address in the list is dead.
const relays = await Promise.all([startRooms({ port: 0, anyOrigin: true }), startRooms({ port: 0, anyOrigin: true })]);
const config = JSON.stringify({ relays: [...relays.map((r) => `ws://127.0.0.1:${r.port}/relay`), "ws://127.0.0.1:1/"], stun: [] });
const PUBLIC = fileURLToPath(new URL("../public", import.meta.url));
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json" };
const host = createServer((req, res) => {
  const name = new URL(req.url!, "http://host").pathname.replace(/^\/site\//, "") || "index.html";
  if (name === "config.json") return void res.writeHead(200, { "content-type": TYPES[".json"] }).end(config);
  try {
    const body = readFileSync(join(PUBLIC, name));
    res.writeHead(200, { "content-type": TYPES[extname(name)] ?? "text/plain" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(0, "127.0.0.1");
await once(host, "listening");
const base = `http://127.0.0.1:${(host.address() as AddressInfo).port}/site/`;
let served = true;
async function stopServing() {
  if (!served) return;
  served = false;
  host.closeAllConnections();
  host.close();
  await Promise.all(relays.map((r) => r.close()));
}
const browser = await chromium.launch({ executablePath: CHROME, args: process.getuid?.() === 0 ? ["--no-sandbox"] : [] });
const errors: string[] = [];
/** Stands in for a website that an app should never reach. */
const trapped: string[] = [];
const trap = createServer((req, res) => {
  trapped.push(req.url ?? "");
  res.writeHead(200, { "access-control-allow-origin": "*" }).end("reached");
}).listen(0, "127.0.0.1");
await once(trap, "listening");
const trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`;

async function device(options: BrowserContextOptions): Promise<Page> {
  const page = await (await browser.newContext(options)).newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  return page;
}
const TV = { viewport: { width: 1280, height: 720 } };
const TABLET = { viewport: { width: 800, height: 1100 }, hasTouch: true };
const PHONE = { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true };

/** The app's own frame: the inner of the two on show. */
const app = (page: Page): Frame => {
  const inner = page.frames().find((f) => f.parentFrame()?.parentFrame() === page.mainFrame());
  if (!inner) throw new Error("no app frame");
  return inner;
};
const text = (page: Page) => app(page).evaluate(() => document.body.innerText);
const links = (page: Page) => page.locator("#links").innerText();

/** Reads the code off a screenshot, as a camera would. */
async function scan(page: Page): Promise<string> {
  const png = (await page.locator("a:has(svg):visible").screenshot({ scale: "css" })).toString("base64");
  const image = await page.evaluate(async (data) => {
    // The page's own policy allows no data: images, so decode it another way.
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bitmap, 0, 0);
    return { data: Array.from(ctx.getImageData(0, 0, bitmap.width, bitmap.height).data), width: bitmap.width, height: bitmap.height };
  }, png);
  const found = jsQR(new Uint8ClampedArray(image.data), image.width, image.height);
  if (!found) throw new Error("the code could not be read");
  return found.data;
}

try {
  const [tv, red, blue] = await Promise.all([device(TV), device(TABLET), device(TABLET)]);
  await Promise.all([tv, red, blue].map((page) => page.goto(base)));
  await tv.locator("#qr svg").waitFor();
  await tv.screenshot({ path: join(shots, "1-screen.png") });

  const phoneContext = await browser.newContext(PHONE);
  let phone!: Page;
  for (const [page, name] of [[tv, "TV"], [red, "Red tablet"], [blue, "Blue tablet"]] as const) {
    const link = await scan(page);
    // A camera app opens each link in a new tab.
    phone = await phoneContext.newPage();
    phone.on("pageerror", (error) => errors.push(error.message));
    await phone.goto(link);
    if (name === "TV") {
      await phone.locator("#owner").fill("Sam");
      await phone.screenshot({ path: join(shots, "2-admit.png") });
    }
    await phone.locator("#name").fill(name);
    await phone.locator("#admit .main").click();
    await until(`${name} joins by its code`, async () => (await phone.locator("#status").innerText()).startsWith(`${name} is in`));
    if (name === "TV") {
      check("the screen says who controls it, and how apps are sealed, before showing one", /Sam's room/.test(await tv.locator("#cover").innerText()) && /sealed/.test(await tv.locator("#cover").innerText()));
      await tv.screenshot({ path: join(shots, "3-notice.png") });
    }
  }
  check("an older tab of the phone steps aside", await phoneContext.pages()[0]!.locator("#elsewhere").isVisible());

  await phone.locator("#invite").click();
  await tv.locator("#side svg").waitFor();
  const join1 = await scan(tv);
  const player = await device(PHONE);
  // Settings that are slow to load must not lose an early press of Join.
  await player.route("**/config.json", async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await player.goto(join1);
  await player.locator("#name").fill("Ana");
  await player.screenshot({ path: join(shots, "4-join.png") });
  await player.locator("#form button").click();

  for (const [page, name] of [[tv, "TV"], [red, "Red tablet"], [blue, "Blue tablet"], [player, "the player"]] as const) {
    await until(`${name} links directly to all 4 others`, async () => (await links(page)).includes("directly to 4"));
  }

  await phone.locator("#quiz").click();
  await until("the quiz opens on every device", async () =>
    (await text(tv)).includes("Space quiz") && (await Promise.all([red, blue, player].map(text))).every((t) => t.includes("Start")));
  await phone.screenshot({ path: join(shots, "5-phone.png"), fullPage: true });
  await tv.screenshot({ path: join(shots, "6-lobby.png") });

  await app(red).getByRole("button", { name: "Start" }).click();
  await until("one buzzer starts it for everyone", async () => (await text(tv)).includes("Question 1 of 8"));
  await Promise.all([app(red).locator(".buzz").click({ timeout: 3000 }).catch(() => {}), app(player).locator(".buzz").click({ timeout: 3000 }).catch(() => {})]);
  await until("only one of two buzzes wins", async () => /(Red tablet|Ana) buzzed first/.test(await text(tv)));
  const first = (await text(tv)).includes("Ana buzzed") ? player : red;
  await tv.screenshot({ path: join(shots, "7-buzzed.png") });
  await first.screenshot({ path: join(shots, "8-answer.png") });
  await app(first).getByRole("button", { name: "Venus" }).click();
  await until("a right answer scores", async () => (await text(tv)).includes("100 points"));

  // The phone goes, and then the relays and the host the pages came from.
  await phoneContext.close();
  await until("the screens notice the phone has gone", async () => (await links(tv)).includes("directly to 3"));
  await stopServing();
  await until("the next question comes with no phone, relays or host", async () => (await text(tv)).includes("Question 2 of 8"));
  await app(blue).locator(".buzz").click();
  await app(blue).getByRole("button", { name: "Yuri Gagarin" }).click();
  await until("the quiz still scores", async () => (await text(tv)).includes("Blue tablet got it"));
  await tv.screenshot({ path: join(shots, "9-no-phone.png") });

  // The screen that was keeping time goes too: another takes over.
  await tv.context().close();
  await until("another screen takes over the game", async () => (await app(blue).locator(".buzz").isEnabled()) && /Blue tablet: 100/.test(await text(blue)), 25_000);
  await blue.screenshot({ path: join(shots, "10-buzzer.png") });

  // What an app must not be able to do.
  // Written as text, because the TypeScript runner adds helpers that a page does not have.
  const sealed = await app(blue).evaluate(`(async () => {
    const out = {};
    const attempt = (name, fn) => {
      try { fn(); out[name] = "ALLOWED"; } catch { out[name] = "blocked"; }
    };
    attempt("storage", () => localStorage.length);
    attempt("page", () => window.top.document.title);
    attempt("webrtc", () => new RTCPeerConnection());
    out.fetch = await fetch("${trapUrl}/fetch").then(() => "ALLOWED", () => "blocked");
    out.image = await new Promise((done) => {
      const image = new Image();
      image.onload = () => done("ALLOWED");
      image.onerror = () => done("blocked");
      image.src = "${trapUrl}/image";
    });
    return out;
  })()`) as Record<string, string>;
  check("an app gets no storage, page, WebRTC or network", Object.values(sealed).every((v) => v === "blocked"), JSON.stringify(sealed));
  await app(red).evaluate(`location.href = "${trapUrl}/navigate?secret"`);
  await new Promise((r) => setTimeout(r, 1000));
  check("an app can't send data away by navigating itself", trapped.length === 0, trapped.join(" "));
  await app(player).evaluate(() => { document.body.appendChild(document.createElement("iframe")); });
  await until("an app that opens a frame of its own is stopped", async () => !player.frames().some((f) => f.parentFrame()?.parentFrame() === player.mainFrame()), 3000);
  check("no page errors", errors.length === 0, errors.join("; "));
} catch (error) {
  check("the check ran to the end", false, String(error));
} finally {
  await browser.close();
  trap.close();
  await stopServing();
}
console.log(failed ? `\n${failed} failed` : "\nAll passed");
process.exit(failed ? 1 : 0);
