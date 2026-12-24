/**
 * Checks Wallport in a real browser: starts a throwaway server, opens the
 * display shell in headless Chrome at a wall-tablet size, pairs it upside
 * down, publishes a page, and checks what a wall display must do.
 *
 *   npx tsx scripts/browser-check.ts [screenshot-folder]
 *
 * CHROME=/path/to/browser picks the browser (Chrome by default; Edge works).
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { startWallport } from "../src/server.js";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shots = resolve(process.argv[2] ?? "browser-check");
const WIDTH = 800;
const HEIGHT = 1280;

const PAGE = (label: string) => `<!doctype html>
<html><head><meta charset="utf-8"><title>${label}</title>
<style>
  body{background:#101418;color:#f2f4f7;font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4vmin}
  h1{font-size:12vmin;margin:0} #size{font-size:5vmin;color:#9aa4b2}
  button{font-size:6vmin;padding:3vmin 7vmin;border-radius:2vmin;border:0;background:#2f6feb;color:#fff}
  #taps{font-size:5vmin}
</style></head>
<body>
  <h1>${label}</h1><div id="size"></div>
  <button id="b">Tap me</button><div id="taps">0 taps</div>
<script>
  document.getElementById('size').textContent = innerWidth + ' x ' + innerHeight;
  var n = 0; document.getElementById('b').onclick = function(){ n++; document.getElementById('taps').textContent = n + ' taps' };
  var probe = { label: ${JSON.stringify(label)} };
  try { probe.storage = String(localStorage.length) } catch (e) { probe.storage = 'blocked' }
  try { probe.parent = String(parent.document.title) } catch (e) { probe.parent = 'blocked' }
  try { probe.cookie = 'readable:' + document.cookie } catch (e) { probe.cookie = 'blocked' }
  window.__probe = probe;
  fetch('/healthz').then(function(){ probe.fetch = 'ALLOWED' }, function(){ probe.fetch = 'blocked' });
  var img = new Image(); img.onload = function(){ probe.image = 'ALLOWED' }; img.onerror = function(){ probe.image = 'blocked' }; img.src = '/shell.css?x';
</script></body></html>`;

const APP_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Taps</title>
<style>
  body{background:#101418;color:#f2f4f7;font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4vmin}
  #count{font-size:30vmin;margin:0} button{font-size:6vmin;padding:3vmin 7vmin;border-radius:2vmin;border:0;background:#2f6feb;color:#fff}
</style></head>
<body>
  <p>Taps on every wall</p><p id="who"></p><h1 id="count">…</h1><button id="add">Add one</button><p id="err"></p>
<script>
  document.getElementById('who').textContent = wallport.display.name;
  wallport.live('{ taps { id } }', {}, function (data, errors) {
    document.getElementById('count').textContent = errors ? 'error: ' + errors[0] : String(data.taps.length);
  });
  document.getElementById('add').onclick = function () {
    wallport.query('mutation { createTaps(input: [{ by: "wall" }]) { taps { id } } }').then(null, function (e) {
      document.getElementById('err').textContent = e.message;
    });
  };
</script></body></html>`;

const results: Array<[ok: boolean, name: string, detail: string]> = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push([ok, name, detail]);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- a minimal Chrome DevTools client ---------------------------------------

class Cdp {
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  readonly contexts = new Map<number, { origin: string; frameId: string; session?: string }>();
  /** Sessions for frames Chrome runs in their own process, which sandboxed pages are. */
  readonly frameSessions = new Set<string>();
  /** The page session each frame session belongs to. */
  readonly frameParents = new Map<string, string>();
  constructor(private socket: WebSocket) {
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.id) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) waiter?.reject(new Error(message.error.message));
        else waiter?.resolve(message.result);
      } else if (message.method === "Target.attachedToTarget" && message.params.targetInfo.type === "iframe") {
        this.frameSessions.add(message.params.sessionId);
        this.frameParents.set(message.params.sessionId, message.sessionId);
      } else if (message.method === "Target.detachedFromTarget") {
        this.frameSessions.delete(message.params.sessionId);
        this.frameParents.delete(message.params.sessionId);
      } else if (message.method === "Runtime.executionContextCreated") {
        const { id, origin, auxData } = message.params.context;
        this.contexts.set(id, { origin, frameId: auxData?.frameId, session: message.sessionId });
      } else if (message.method === "Runtime.executionContextDestroyed") {
        this.contexts.delete(message.params.executionContextId);
      } else if (message.method === "Runtime.executionContextsCleared") {
        this.contexts.clear();
      }
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      // A frame torn down mid-call never answers: give up rather than hang the check.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} did not answer`));
      }, 5000);
      this.pending.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
    });
  }
}

const profile = mkdtempSync(join(tmpdir(), "wallport-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], {
  stdio: ["ignore", "ignore", "pipe"],
});
const wallport = await startWallport({
  dataDir: null,
  host: "127.0.0.1",
  port: 0,
  adminToken: "browser-check",
  // Sign-in is on so the pairing screen draws its code to scan. Nothing here signs in, so the issuer is never contacted.
  oidc: { issuer: "https://issuer.invalid/", clientId: "browser-check", publicUrl: "https://wallport.example" },
});
const base = `http://127.0.0.1:${wallport.port}`;
let exitCode = 1;

try {
  const endpoint = await new Promise<string>((resolve, reject) => {
    let buffer = "";
    chrome.stderr.on("data", (chunk) => {
      buffer += String(chunk);
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (match) resolve(match[1]!);
    });
    chrome.once("exit", () => reject(new Error("the browser exited before it was ready")));
    setTimeout(() => reject(new Error("the browser did not start")), 15_000);
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  const cdp = new Cdp(socket);

  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method: string, params: object = {}) => cdp.send(method, params, sessionId);
  await page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: true });
  await page("Emulation.setTouchEmulationEnabled", { enabled: true });
  await page("Page.enable");
  await page("Runtime.enable");
  await page("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

  /** Evaluates in the shell (top frame). */
  const inShell = async (expression: string) => (await page("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  /** Evaluates in every frame that is not the shell and returns the values that are not undefined. */
  const inPages = async (expression: string) => {
    const { frameTree } = await page("Page.getFrameTree");
    const values: any[] = [];
    for (const frameSession of [...cdp.frameSessions]) {
      try {
        const { result } = await cdp.send("Runtime.evaluate", { expression, returnByValue: true }, frameSession);
        if (result.value !== undefined && result.value !== null) values.push(result.value);
      } catch {
        // the frame went away
      }
    }
    for (const [contextId, context] of cdp.contexts) {
      if (context.frameId === frameTree.frame.id) continue;
      try {
        const { result } = await page("Runtime.evaluate", { expression, returnByValue: true, contextId });
        if (result.value !== undefined && result.value !== null) values.push(result.value);
      } catch {
        // the frame went away
      }
    }
    return values;
  };
  /** Like inPages, for the pages inside one display tab. */
  const inPagesOf = async (session: string, expression: string) => {
    const values: any[] = [];
    for (const [frameSession, parent] of [...cdp.frameParents]) {
      if (parent !== session) continue;
      try {
        const { result } = await cdp.send("Runtime.evaluate", { expression, returnByValue: true }, frameSession);
        if (result.value !== undefined && result.value !== null) values.push(result.value);
      } catch {
        // the frame went away
      }
    }
    return values;
  };
  const until = async <T>(what: string, probe: () => Promise<T>, timeout = 8000): Promise<T> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(100);
    }
  };
  const screenshot = async (name: string) => {
    const { data } = await page("Page.captureScreenshot", { format: "png" });
    mkdirSync(shots, { recursive: true });
    writeFileSync(join(shots, name), Buffer.from(data, "base64"));
  };
  const visibleFrames = () => inShell(`[...document.querySelectorAll('#stage iframe')].filter(f => !f.classList.contains('loading')).length`);

  // 1. pairing
  await page("Page.navigate", { url: base });
  const home = await until("the home page", () =>
    // The address starts as "/display" in the HTML and is filled in by the page's script; wait for the script.
    inShell(`(function(){var a=document.getElementById('display-address');return a&&a.textContent.indexOf('http')===0&&a.textContent})()`),
  );
  check("the server's address shows a page for people, not a display", home === `${base}/display` && (await inShell(`location.pathname`)) === "/", home);
  const signIn = await until("the sign-in link in the bar", () => inShell(`(function(){var a=document.querySelector('#account a');return a&&a.textContent+' '+a.getAttribute('href')})()`));
  check("the bar offers sign-in that comes back to the home page", signIn === "Sign in /auth/login?return=%2F", signIn);
  await page("Page.navigate", { url: `${base}/pair?code=ABC234` });
  const pairSignIn = await until("the bar on the add-a-display page", () => inShell(`(function(){var a=document.querySelector('#account a');return a&&document.querySelectorAll('.bar nav a').length+' links, '+a.getAttribute('href')})()`));
  check("the add-a-display page has the same bar and keeps the display's code through sign-in", pairSignIn === "3 links, /auth/login?return=%2Fpair%3Fcode%3DABC234", pairSignIn);
  await screenshot("0-add-a-display.png");
  await page("Page.navigate", { url: `${base}/displays` });
  const displaysSignIn = await until("the displays page", () =>
    inShell(`(function(){var a=document.querySelector('#account a');var s=document.getElementById('signed-out');return a&&s&&!s.hidden&&a.getAttribute('href')+' '+s.querySelector('a').getAttribute('href')+' '+document.getElementById('displays').children.length})()`),
  );
  check("the displays page asks a person to sign in, comes back to itself, and lists nothing before then", displaysSignIn === "/auth/login?return=%2Fdisplays /auth/login?return=%2Fdisplays 0", displaysSignIn);
  await screenshot("0-displays-signed-out.png");

  await page("Page.navigate", { url: `${base}/display` });
  const code = await until("a pairing code", () => inShell(`document.getElementById('notice-code').textContent`));
  check("an unpaired display shows a pairing code", /^[A-Z2-9]{6}$/.test(code), code);
  const scan = await inShell(`(function(){var c=document.getElementById('notice-scan');var r=c.getBoundingClientRect();return c.hidden?'hidden':Math.round(r.width)+'x'+Math.round(r.height)+' from '+c.width+'px'})()`);
  check("an unpaired display shows a code to scan", /^\d{3,}x\d{3,} from \d{3,}px$/.test(scan), scan);
  await screenshot("1-pairing.png");

  const display = wallport.registry.pair(code, { name: "Hallway", rotation: 180 });
  await until("the idle screen", () => inShell(`document.getElementById('notice-label').textContent === 'Hallway'`));
  check("pairing turns the screen 180 degrees", (await inShell(`document.getElementById('root').dataset.rotation`)) === "180");
  check("the display reported its real size", display.viewport?.width === WIDTH && display.viewport?.height === HEIGHT, `${display.viewport?.width}x${display.viewport?.height}`);
  await screenshot("2-paired-idle.png");

  // 2. publishing
  const published = wallport.registry.publishPage({ name: "Check", html: PAGE("Version 1") });
  wallport.director.pin(display.id, published.id, { by: "person" });
  await until("the page on screen", async () => (await visibleFrames()) === 1);
  check("a published page appears on the display", true);
  check("the pairing screen is gone once a page shows", (await inShell(`document.getElementById('notice').hidden`)) === true);
  // Read now, not when the page started: Chrome can run a page before its frame has a size.
  const size = String((await until("the page's own size", async () => (await inPages(`innerWidth && innerWidth + ' x ' + innerHeight`))[0])));
  check("the page fills the display", size === `${WIDTH} x ${HEIGHT}`, size);
  await screenshot("3-page-rotated.png");

  // 3. the sandbox
  const probe = await until("the page's sandbox probes", async () => {
    const [value] = await inPages(`window.__probe && window.__probe.fetch && window.__probe.image ? window.__probe : undefined`);
    return value as Record<string, string> | undefined;
  });
  check("a page cannot make network requests", probe.fetch === "blocked", probe.fetch);
  check("a page cannot load outside images", probe.image === "blocked", probe.image);
  check("a page cannot read the display's stored token", probe.storage === "blocked", probe.storage);
  check("a page cannot reach the shell around it", probe.parent === "blocked", probe.parent);
  check("a page cannot read cookies", probe.cookie === "blocked", probe.cookie);

  // 4. touch reaches the page, even upside down
  const [rect] = await inPages(`(() => { const b = document.getElementById('b'); if (!b) return; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  // The frame is turned 180 degrees, so its (x, y) is at (W - x, H - y) on the glass.
  const tap = { x: WIDTH - rect.x, y: HEIGHT - rect.y };
  await page("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [tap] });
  await page("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const taps = await until("the tap to register", async () => {
    const [value] = await inPages(`document.getElementById('taps') && document.getElementById('taps').textContent`);
    return value !== "0 taps" ? (value as string) : undefined;
  }).catch(() => "0 taps");
  check("a tap on the glass reaches the page's button", taps === "1 taps", taps);

  // 5. the wall cannot be zoomed
  await page("Input.synthesizePinchGesture", { x: WIDTH / 2, y: HEIGHT / 2, scaleFactor: 2.5, gestureSourceType: "touch" }).catch(() => undefined);
  await sleep(300);
  const scale = await inShell(`window.visualViewport ? window.visualViewport.scale : 1`);
  check("pinching does not zoom the display", scale === 1, `scale ${scale}`);

  // 6. updating: the old page stays up until the new one is ready
  let blank = false;
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      if ((await visibleFrames()) !== 1) blank = true;
      await sleep(15);
    }
  })();
  wallport.registry.publishPage({ name: "Check", html: PAGE("Version 2"), pageId: published.id });
  await until("version 2 on screen", async () => (await inPages(`window.__probe && window.__probe.label`)).includes("Version 2") && (await inShell(`document.querySelectorAll('#stage iframe').length`)) === 1);
  watching = false;
  await watcher;
  check("republishing updates the display", true);
  check("the display never went blank during the update", !blank);
  await screenshot("4-updated.png");

  // 6b. the director: a schedule turns the display to its next page, never blank in between
  const rotated = wallport.registry.publishPage({ name: "Rotated", html: PAGE("Rotation B") });
  const rotation = wallport.director.setSchedule({
    name: "Check",
    displayIds: [display.id],
    rotation: { items: [{ pageId: published.id }, { pageId: rotated.id }], dwellSec: 10 },
  });
  wallport.director.release(display.id);
  let turnedBlank = false;
  watching = true;
  const turnWatcher = (async () => {
    while (watching) {
      if ((await visibleFrames()) !== 1) turnedBlank = true;
      await sleep(15);
    }
  })();
  const turned = await until(
    "the rotation's next page",
    async () => (await inPages(`window.__probe && window.__probe.label`)).includes("Rotation B") && (await inShell(`document.querySelectorAll('#stage iframe').length`)) === 1,
    20_000,
  ).catch(() => false);
  watching = false;
  await turnWatcher;
  check("a schedule turns the display to its next page", turned === true);
  check("the display never went blank when the schedule turned", !turnedBlank);
  check("the director explains what is on and what comes next", wallport.director.plan(display.id).reason === "Check: rotation, 2 of 2", wallport.director.plan(display.id).reason);
  await screenshot("4b-rotated.png");
  wallport.director.deleteSchedule(rotation.id);

  // 7. an app shared by two displays
  const { browserContextId } = await cdp.send("Target.createBrowserContext");
  const second = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId: secondSession } = await cdp.send("Target.attachToTarget", { targetId: second.targetId, flatten: true });
  const other = (method: string, params: object = {}) => cdp.send(method, params, secondSession);
  await other("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: true });
  await other("Page.enable");
  await other("Runtime.enable");
  await other("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await other("Page.navigate", { url: `${base}/display` });
  const secondCode = await until("the second display's code", async () => (await other("Runtime.evaluate", { expression: `document.getElementById('notice-code').textContent`, returnByValue: true })).result.value);
  const secondDisplay = wallport.registry.pair(secondCode, { name: "Kitchen", rotation: 0 });

  const app = await wallport.apps.define({ name: "Taps", typeDefs: `type Tap @node { id: ID! @id by: String! }` });
  const tapsPage = wallport.registry.publishPage({ name: "Taps", html: APP_PAGE, appId: app.id });
  for (const id of [display.id, secondDisplay.id]) wallport.director.pin(id, tapsPage.id, { by: "person" });
  const counts = async () => [(await inPagesOf(sessionId, `document.getElementById('count') && document.getElementById('count').textContent`))[0], (await inPagesOf(secondSession, `document.getElementById('count') && document.getElementById('count').textContent`))[0]].join(" ");
  const firstCounts = await until("both displays to read the app", async () => ((await counts()) === "0 0" ? "0 0" : undefined)).catch(counts);
  check("a sandboxed page reads its app through the shell, on both displays", firstCounts === "0 0", firstCounts);
  const names = [(await inPagesOf(sessionId, `document.getElementById('who') && document.getElementById('who').textContent`))[0], (await inPagesOf(secondSession, `document.getElementById('who') && document.getElementById('who').textContent`))[0]].join(" ");
  check("each page knows which display it is on", names === "Hallway Kitchen", names);

  await inPagesOf(sessionId, `document.getElementById('add') && (document.getElementById('add').click(), true)`);
  const afterTap = await until("the tap to reach the other display", async () => ((await counts()) === "1 1" ? "1 1" : undefined)).catch(counts);
  check("a change made on one display shows on the other, live", afterTap === "1 1", afterTap);
  const errors = (await inPagesOf(sessionId, `document.getElementById('err') && document.getElementById('err').textContent`))[0];
  check("the change reported no error", !errors, String(errors));

  await wallport.apps.execute(app.id, `mutation { createTaps(input: [{ by: "assistant" }]) { taps { id } } }`);
  const afterTool = await until("a change from a tool to reach both displays", async () => ((await counts()) === "2 2" ? "2 2" : undefined)).catch(counts);
  check("a change made over MCP shows on both displays", afterTool === "2 2", afterTool);
  await screenshot("6-app-first-display.png");
  // A background tab is not drawn: bring the second display forward for its picture.
  await cdp.send("Target.activateTarget", { targetId: second.targetId });
  const secondShot = await Promise.race([other("Page.captureScreenshot", { format: "png" }), sleep(5000).then(() => null)]);
  if (secondShot) writeFileSync(join(shots, "6-app-second-display.png"), Buffer.from(secondShot.data, "base64"));
  await cdp.send("Target.activateTarget", { targetId });
  await cdp.send("Target.closeTarget", { targetId: second.targetId });
  // Its frames never answer again: stop asking them.
  for (const [frameSession, parent] of [...cdp.frameParents]) {
    if (parent !== secondSession) continue;
    cdp.frameSessions.delete(frameSession);
    cdp.frameParents.delete(frameSession);
  }
  wallport.director.pin(display.id, published.id, { by: "person" });
  await until("the check page back on the first display", async () => (await inPages(`window.__probe && window.__probe.label`)).includes("Version 2") && (await inShell(`document.querySelectorAll('#stage iframe').length`)) === 1);

  // A browser that has been a display still gets the home page, with a way back.
  await page("Page.navigate", { url: base });
  const offered = await until("the home page's note about this display", () => inShell(`(function(){var n=document.getElementById('was-display');return n&&!n.hidden&&location.pathname+' '+n.querySelector('a').getAttribute('href')})()`));
  check("a browser that has been a display still gets the home page, with a link to its display page", offered === "/ /display", String(offered));
  await screenshot("5-home-on-a-display.png");
  await inShell(`document.querySelector('#was-display a').click()`);
  await until("the display page again", async () => (await inShell(`location.pathname`)) === "/display");
  await until("the page back on screen", async () => (await visibleFrames()) === 1);
  check("that link brings the display back without adding it again", true);

  // 8. losing the server
  await wallport.close();
  await until("the offline dot", () => inShell(`document.getElementById('offline').hidden === false`), 10_000);
  check("with the server gone, the page stays on screen", (await visibleFrames()) === 1 && (await inShell(`document.getElementById('notice').hidden`)) === true);
  await screenshot("5-server-gone.png");

  socket.close();
  exitCode = results.every(([ok]) => ok) ? 0 : 1;
} catch (error) {
  console.error("FAIL  the check could not finish:", error instanceof Error ? error.message : error);
} finally {
  chrome.kill();
  await wallport.close().catch(() => undefined);
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} checks passed. Screenshots: ${shots}`);
process.exit(exitCode);
