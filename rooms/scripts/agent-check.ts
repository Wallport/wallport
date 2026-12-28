/**
 * Checks a coding agent in a real room: the MCP server as an agent starts it,
 * with a screen and a phone in a real browser. The phone goes away, and the
 * agent has to keep control of the app without it.
 *
 *   npx tsx scripts/agent-check.ts [screenshot-folder]
 *
 * CHROME=/path/to/browser picks the browser.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium, type Page } from "playwright-core";
import { startRooms } from "../src/server.js";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const shots = resolve(process.argv[2] ?? "browser-check");
mkdirSync(shots, { recursive: true });

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
async function until(name: string, test: () => Promise<unknown>, ms = 15_000) {
  const begun = Date.now();
  let last = "timed out";
  while (Date.now() - begun < ms) {
    try {
      if (await test()) return check(name, true, `${((Date.now() - begun) / 1000).toFixed(1)} s`);
    } catch (error) {
      last = String(error).split("\n")[0]!;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  check(name, false, last);
}

const rooms = await startRooms({ port: 0, relays: [], stun: [] });
const base = `http://127.0.0.1:${rooms.port}/`;
const browser = await chromium.launch({ executablePath: CHROME, args: process.getuid?.() === 0 ? ["--no-sandbox"] : [] });
const client = new Client({ name: "Claude", version: "1" });
/** Calls a tool and returns its answer, read as JSON where it is. */
async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result: any = await client.callTool({ name, arguments: args });
  const text: string = result.content[0].text;
  if (result.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
const app = (page: Page) => page.frames().find((f) => f.parentFrame()?.parentFrame() === page.mainFrame())!;
/** The same page by this computer's own name, because a proxy may stand in front of its network address. */
const here = (link: string) => base + link.slice(link.lastIndexOf("/") + 1);
const text = (page: Page) => app(page).evaluate(() => document.body.innerText);

const BOARD = (title: string) => `<!doctype html><title>${title}</title><body style="font:10vmin sans-serif;background:#123;color:#fff">
<h1>${title}</h1><p id="n"></p><button id="b">Tap</button>
<script>
  function draw() { document.getElementById("n").textContent = "Score " + (wallport.get("score") || 0); }
  document.getElementById("b").onclick = function () { wallport.send("tap", 7); };
  wallport.onChange(draw); draw();
</script>`;

try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../agent.mjs", import.meta.url))],
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "", WALLPORT_ROOMS_URL: base },
    stderr: "inherit",
  }));
  check("run_app before joining says what to do", await call("run_app", { html: "x" }).then(() => false, (e) => /join_room/.test(e.message)));

  const tv = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
  const phoneContext = await browser.newContext({ viewport: { width: 390, height: 780 } });
  let phone = await phoneContext.newPage();
  await tv.goto(base);
  await tv.locator("#qr svg").waitFor();
  await phone.goto(here((await tv.locator("#qr").getAttribute("href"))!));
  await phone.locator("#owner").fill("Sam");
  await phone.locator("#name").fill("TV");
  await phone.locator("#admit-yes").click();
  await phone.locator("#status", { hasText: "TV is in" }).waitFor();

  const links: string = await call("join_room");
  const [brief, codePage, phoneLink] = links.match(/http\S+/g)!;
  const opened = await fetch(brief!, { redirect: "manual" });
  check("the short link opens the code's page", opened.status === 302 && opened.headers.get("location") === codePage && brief!.length < 30);
  const computer = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  computer.on("pageerror", (error) => check("the code page has no errors", false, error.message));
  await computer.goto(here(codePage!));
  await until("the agent's link shows a code for the phone", async () => (await computer.locator("#qr").getAttribute("href")) === here(phoneLink!));
  await computer.screenshot({ path: join(shots, "11-agent-code.png") });
  phone = await phoneContext.newPage();
  await phone.goto(here((await computer.locator("#qr").getAttribute("href"))!));
  await phone.locator("#admit-title", { hasText: "Let this agent in?" }).waitFor();
  check("the phone is told what an agent can do", /change what runs on your screens/.test(await phone.locator("#admit-words").innerText()) && (await phone.locator("#name").inputValue()) === "Claude");
  await phone.screenshot({ path: join(shots, "12-agent-admit.png") });
  await phone.locator("#admit-yes").click();
  const status = await call("room_status", { wait_seconds: 20 });
  check("the agent is let in", status.state === "in a room" && status.owner === "Sam", JSON.stringify(status));
  await until("the screen links directly to the agent", async () => /directly to 2: .*Claude/.test(await tv.locator("#links").innerText()));
  await until("the phone lists it", async () => (await phone.locator("#agents").innerText()).includes("Claude"));
  await phone.locator("#agents").scrollIntoViewIfNeeded();
  await phone.screenshot({ path: join(shots, "13-agent-phone.png"), fullPage: true });

  const file = join(mkdtempSync(join(tmpdir(), "wallport-")), "board.html");
  writeFileSync(file, BOARD("First board"));
  await call("run_app", { file });
  await until("the agent's app shows on the screen", async () => (await text(tv)).includes("First board"));
  await until("the phone shows what the agent started", async () => (await phone.locator("#running").innerText()).includes("First board"));
  await call("set_data", { key: "score", value: 5 });
  await until("data the agent saves reaches the app", async () => (await text(tv)).includes("Score 5"));
  await phoneContext.pages()[0]!.close();
  await phone.goto("about:blank");

  await call("wait_for_activity");
  await app(tv).getByRole("button", { name: "Tap" }).click();
  const heard = await call("wait_for_activity", { wait_seconds: 10 });
  check("the agent hears a tap on the screen", heard.some((a: any) => a.kind === "message" && a.name === "tap" && a.data === 7 && a.from_name === "TV"), JSON.stringify(heard));

  await until("the screen notices the phone has gone", async () => (await tv.locator("#links").innerText()).includes("directly to 1"));
  await call("run_app", { html: BOARD("Second board"), keep_data: true });
  await until("the agent can change the app with the phone away, and keep its data", async () => /Second board[^]*Score 5/.test(await text(tv)));
  await tv.screenshot({ path: join(shots, "14-agent-app.png") });

  await phone.goto(`${base}phone.html`);
  await until("the phone catches up when it is back", async () => (await phone.locator("#running").innerText()).includes("Second board"));
  await client.close();
  await until("the phone crosses off an agent that has quit", async () => (await phone.locator("#agents li").count()) === 0);
  check("its app stays up", (await text(tv)).includes("Second board"));
} catch (error) {
  check("the check ran to the end", false, String(error));
} finally {
  await client.close().catch(() => {});
  await browser.close();
  await rooms.close();
}
console.log(failed ? `\n${failed} failed` : "\nAll passed");
process.exit(failed ? 1 : 0);
