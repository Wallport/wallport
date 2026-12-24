import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startWallport, type Wallport } from "../src/server.js";

const ADMIN_TOKEN = "test-admin-token";
let wallport: Wallport;
let base: string;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
  wallport = await startWallport({ dataDir: null, host: "127.0.0.1", port: 0, adminToken: ADMIN_TOKEN });
  base = `http://127.0.0.1:${wallport.port}`;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await wallport.close();
});

/** A stand-in for the display shell: registers, connects, and collects what the server sends. */
async function fakeDisplay(viewport = { width: 800, height: 1280, dpr: 2 }) {
  const response = await fetch(`${base}/api/displays`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ viewport }),
  });
  expect(response.status).toBe(201);
  const me = (await response.json()) as { id: string; token: string };

  const socket = new WebSocket(`${base.replace("http", "ws")}/ws`, { origin: base });
  cleanups.push(() => socket.terminate());
  const messages: any[] = [];
  const waiters: Array<() => void> = [];
  socket.on("message", (raw) => {
    messages.push(JSON.parse(String(raw)));
    for (const wake of waiters.splice(0)) wake();
  });
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  socket.send(JSON.stringify({ type: "hello", ...me, viewport, userAgent: "FakeDisplay/1.0" }));

  // An app's worker can take seconds to start on a slow CI runner.
  const next = async (match: (message: any) => boolean, waitMs = 15_000) => {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const index = messages.findIndex(match);
      if (index !== -1) return messages.splice(index, 1)[0];
      if (Date.now() > deadline) throw new Error(`no matching message; got ${JSON.stringify(messages)}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  };
  return { me, socket, next };
}

async function mcpClient(token = ADMIN_TOKEN) {
  const client = new Client({ name: "wallport-test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  cleanups.push(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result: any = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), data: JSON.parse(result.content[0].text) };
}

describe("pairing a display and publishing a page", () => {
  it("goes from pairing code to a rendered page", async () => {
    const display = await fakeDisplay();
    const waiting = await display.next((m) => m.type === "state");
    expect(waiting.paired).toBe(false);
    expect(waiting.code).toMatch(/^[A-Z2-9]{6}$/);

    const client = await mcpClient();
    expect((await call(client, "list_displays")).data).toEqual({ displays: [], waiting_to_pair: 1 });

    const paired = await call(client, "pair_display", { code: waiting.code.toLowerCase(), name: "Hallway", rotation: 180 });
    expect(paired.isError).toBe(false);
    expect(paired.data).toMatchObject({ name: "Hallway", paired: true, online: true, rotation: 180, page_size: { width: 800, height: 1280 } });

    const idle = await display.next((m) => m.type === "state" && m.paired);
    expect(idle).toMatchObject({ name: "Hallway", rotation: 180, code: null, page: null });

    const page = await call(client, "publish_page", { name: "Hello", html: "<!doctype html><html><head><title>t</title></head><body><h1>Hello wall</h1></body></html>" });
    expect(page.data).toMatchObject({ name: "Hello", version: 1 });

    await call(client, "show_page", { display_id: paired.data.id, page_id: page.data.id });
    const showing = await display.next((m) => m.type === "state" && m.page);
    expect(showing.page).toMatchObject({ id: page.data.id, version: 1 });

    const rendered = await fetch(base + showing.page.url);
    expect(rendered.status).toBe(200);
    const csp = rendered.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).toContain("default-src 'none'");
    const html = await rendered.text();
    expect(html).toContain("<h1>Hello wall</h1>");
    expect(html).toContain('wallport:"ready"');
    expect(html).toContain("window.wallport=");
    // The page address works once.
    expect((await fetch(base + showing.page.url)).status).toBe(404);

    // The display reports what is on screen, and the AI can read it back.
    display.socket.send(JSON.stringify({ type: "status", viewport: { width: 800, height: 1280, dpr: 2 }, showing: { pageId: page.data.id, version: 1 } }));
    await expect.poll(async () => (await call(client, "list_displays")).data.displays[0].showing).toEqual({ pageId: page.data.id, version: 1 });

    // Republishing pushes the new version to the display without another show_page.
    await call(client, "publish_page", { name: "Hello", html: "<h1>Hello again</h1>", page_id: page.data.id });
    const updated = await display.next((m) => m.type === "state" && m.page?.version === 2);
    expect(await (await fetch(base + updated.page.url)).text()).toContain("<h1>Hello again</h1>");
  });

  it("publishes a page straight onto the displays named in display_ids", async () => {
    const client = await mcpClient();
    const ids: string[] = [];
    const displays = [await fakeDisplay(), await fakeDisplay()];
    for (const [index, display] of displays.entries()) {
      const waiting = await display.next((m) => m.type === "state");
      ids.push((await call(client, "pair_display", { code: waiting.code, name: `Wall ${index}` })).data.id);
    }

    const page = await call(client, "publish_page", { name: "Both", html: "<h1>Both walls</h1>", display_ids: ids });
    expect(page.isError).toBe(false);
    expect(page.data.shown_on.map((d: any) => d.assigned_page.id)).toEqual([page.data.id, page.data.id]);
    for (const display of displays) {
      const showing = await display.next((m) => m.type === "state" && m.page);
      expect(showing.page).toMatchObject({ id: page.data.id, version: 1 });
    }

    // One bad display id stores nothing and moves no display.
    const before = (await call(client, "list_pages")).data.pages.length;
    const refused = await call(client, "publish_page", { name: "Nope", html: "<p>no</p>", display_ids: [ids[0], "missing"] });
    expect(refused.isError).toBe(true);
    expect((await call(client, "list_pages")).data.pages.length).toBe(before);
    expect((await call(client, "list_displays")).data.displays.map((d: any) => d.assigned_page.id)).toEqual([page.data.id, page.data.id]);
  });

  it("swaps width and height in page_size for a display turned on its side", async () => {
    const display = await fakeDisplay({ width: 1280, height: 800, dpr: 1 });
    const { code } = await display.next((m) => m.type === "state");
    const client = await mcpClient();
    const paired = await call(client, "pair_display", { code, name: "Sideways", rotation: 90 });
    expect(paired.data.page_size).toEqual({ width: 800, height: 1280, pixel_ratio: 1 });
  });

  it("forgets an unpaired display at once", async () => {
    const display = await fakeDisplay();
    const { code } = await display.next((m) => m.type === "state");
    const client = await mcpClient();
    const paired = await call(client, "pair_display", { code, name: "Office" });
    await display.next((m) => m.type === "state" && m.paired);

    await call(client, "unpair_display", { display_id: paired.data.id });
    await display.next((m) => m.type === "forgotten");

    // Its token no longer works.
    const again = new WebSocket(`${base.replace("http", "ws")}/ws`, { origin: base });
    cleanups.push(() => again.terminate());
    const first = await new Promise<any>((resolve, reject) => {
      again.once("message", (raw) => resolve(JSON.parse(String(raw)))).once("error", reject);
      again.once("open", () => again.send(JSON.stringify({ type: "hello", ...display.me })));
    });
    expect(first.type).toBe("forgotten");
  });
});

// Each app starts a worker thread, which takes seconds on a slow CI runner.
describe("apps", { timeout: 60_000 }, () => {
  const notes = `type Note @node { id: ID! @id text: String! }`;
  const list = `{ notes(sort: [{ text: ASC }]) { text } }`;

  it("shares one app's data between the displays showing its page, live", async () => {
    const client = await mcpClient();
    const ids: string[] = [];
    const displays = [await fakeDisplay(), await fakeDisplay()];
    for (const [index, display] of displays.entries()) {
      const waiting = await display.next((m) => m.type === "state");
      ids.push((await call(client, "pair_display", { code: waiting.code, name: `Wall ${index}` })).data.id);
    }
    const [a, b] = displays as [Awaited<ReturnType<typeof fakeDisplay>>, Awaited<ReturnType<typeof fakeDisplay>>];

    const app = await call(client, "define_app", { name: "Notes", type_defs: notes });
    expect(app.isError).toBe(false);
    expect(app.data.mutations).toContain("createNotes");
    const seeded = await call(client, "query_app", { app_id: app.data.id, query: `mutation { createNotes(input: [{ text: "Milk" }]) { notes { text } } }` });
    expect(seeded.data).toEqual({ data: { createNotes: { notes: [{ text: "Milk" }] } }, errors: null });

    const page = await call(client, "publish_page", { name: "Notes", html: "<p>notes</p>", app_id: app.data.id, display_ids: ids });
    expect(page.data.app_id).toBe(app.data.id);
    for (const display of displays) await display.next((m) => m.type === "state" && m.page);

    // The rendered page carries the client a page uses to reach its app.
    const generated = (await call(client, "get_app", { app_id: app.data.id })).data.generated_schema;
    expect(generated).toContain("type Note");

    a.socket.send(JSON.stringify({ type: "app", op: "live", ref: "r1", pageId: page.data.id, query: list }));
    expect(await a.next((m) => m.type === "app" && m.ref === "r1")).toMatchObject({ data: { notes: [{ text: "Milk" }] }, errors: null });

    // A change made on display B reaches display A.
    b.socket.send(JSON.stringify({ type: "app", op: "query", ref: "w1", pageId: page.data.id, query: `mutation { createNotes(input: [{ text: "Bread" }]) { notes { text } } }` }));
    expect(await b.next((m) => m.type === "app" && m.ref === "w1")).toMatchObject({ errors: null });
    expect(await a.next((m) => m.type === "app" && m.ref === "r1")).toMatchObject({ data: { notes: [{ text: "Bread" }, { text: "Milk" }] } });

    // So does one made over MCP.
    await call(client, "query_app", { app_id: app.data.id, query: `mutation { deleteNotes(where: { text: { eq: "Milk" } }) { nodesDeleted } }` });
    expect(await a.next((m) => m.type === "app" && m.ref === "r1")).toMatchObject({ data: { notes: [{ text: "Bread" }] } });

    // Once display A shows another page, its live query stops.
    const other = await call(client, "publish_page", { name: "Other", html: "<p>other</p>" });
    await call(client, "show_page", { display_id: ids[0], page_id: other.data.id });
    await a.next((m) => m.type === "state" && m.page?.id === other.data.id);
    await call(client, "query_app", { app_id: app.data.id, query: `mutation { createNotes(input: [{ text: "Eggs" }]) { notes { text } } }` });
    await expect(a.next((m) => m.type === "app" && m.ref === "r1", 1500)).rejects.toThrow(/no matching message/);
  });

  it("lets a page reach only its own app, and only while it is on the display", async () => {
    const client = await mcpClient();
    const display = await fakeDisplay();
    const waiting = await display.next((m) => m.type === "state");
    const id = (await call(client, "pair_display", { code: waiting.code, name: "Wall" })).data.id;

    const plain = await call(client, "publish_page", { name: "Plain", html: "<p>plain</p>", display_ids: [id] });
    await display.next((m) => m.type === "state" && m.page);
    display.socket.send(JSON.stringify({ type: "app", op: "query", ref: "x1", pageId: plain.data.id, query: "{ notes { text } }" }));
    expect((await display.next((m) => m.ref === "x1")).errors[0]).toMatch(/has no app/);

    const app = await call(client, "define_app", { name: "Notes", type_defs: notes });
    const appPage = await call(client, "publish_page", { name: "App", html: "<p>app</p>", app_id: app.data.id });
    // A page that is stored but not on this display cannot be used from it.
    display.socket.send(JSON.stringify({ type: "app", op: "query", ref: "x2", pageId: appPage.data.id, query: "{ notes { text } }" }));
    expect((await display.next((m) => m.ref === "x2")).errors[0]).toMatch(/no longer on this display/);

    expect((await call(client, "publish_page", { name: "Bad", html: "<p>x</p>", app_id: "missing" })).isError).toBe(true);
    const refused = await call(client, "define_app", { name: "Bad", type_defs: "type Event @node { at: DateTime! }" });
    expect(refused.isError).toBe(true);
    expect(refused.data.error).toMatch(/DateTime/);
  });
});

describe("apps, hardened", { timeout: 60_000 }, () => {
  async function pairedDisplay(client: Client, name: string) {
    const display = await fakeDisplay();
    const waiting = await display.next((m) => m.type === "state");
    const id = (await call(client, "pair_display", { code: waiting.code, name })).data.id as string;
    return { display, id };
  }

  it("tells each page which display it is on", async () => {
    const client = await mcpClient();
    const { display, id } = await pairedDisplay(client, "Kitchen </script> wall");
    const page = await call(client, "publish_page", { name: "Who", html: "<!doctype html><html><head></head><body>who</body></html>", display_ids: [id] });
    const showing = await display.next((m) => m.type === "state" && m.page?.id === page.data.id);
    const html = await (await fetch(base + showing.page.url)).text();
    expect(html).toContain(`wallport.display={"id":"${id}","name":"Kitchen \\u003c/script> wall"}`);
    expect(html).not.toContain("Kitchen </script>");
  });

  it("deletes an app, leaving its pages without one", async () => {
    const client = await mcpClient();
    const { display, id } = await pairedDisplay(client, "Wall");
    const app = await call(client, "define_app", { name: "Notes", type_defs: "type Note @node { id: ID! @id text: String! }" });
    const page = await call(client, "publish_page", { name: "Notes", html: "<p>n</p>", app_id: app.data.id, display_ids: [id] });
    await display.next((m) => m.type === "state" && m.page);
    display.socket.send(JSON.stringify({ type: "app", op: "live", ref: "l1", pageId: page.data.id, query: "{ notes { text } }" }));
    await display.next((m) => m.ref === "l1");

    const deleted = await call(client, "delete_app", { app_id: app.data.id });
    expect(deleted.data).toEqual({ deleted: app.data.id, pages_detached: [{ id: page.data.id, name: "Notes" }] });
    expect((await display.next((m) => m.ref === "l1")).errors).toEqual(["This app has been deleted"]);
    expect((await call(client, "list_apps")).data.apps).toEqual([]);
    expect((await call(client, "get_page", { page_id: page.data.id })).data.app_id).toBeNull();
    display.socket.send(JSON.stringify({ type: "app", op: "query", ref: "q1", pageId: page.data.id, query: "{ notes { text } }" }));
    expect((await display.next((m) => m.ref === "q1")).errors[0]).toMatch(/has no app/);
  });

  it("slows a display that makes too many app calls", async () => {
    const client = await mcpClient();
    const { display } = await pairedDisplay(client, "Wall");
    for (let i = 0; i < 70; i++) {
      display.socket.send(JSON.stringify({ type: "app", op: "query", ref: `r${i}`, pageId: "not-this-one", query: "{ a }" }));
    }
    const answers = [];
    for (let i = 0; i < 70; i++) answers.push(await display.next((m) => m.ref === `r${i}`));
    const limited = answers.filter((a) => /Too many calls/.test(a.errors[0])).length;
    expect(limited).toBeGreaterThanOrEqual(8);
    expect(limited).toBeLessThanOrEqual(12);
  });
});

describe("what is refused", () => {
  it("rejects a wrong pairing code and locks out after repeated guesses", async () => {
    await fakeDisplay();
    const client = await mcpClient();
    const wrong = await call(client, "pair_display", { code: "ZZZZZZ", name: "Nope" });
    expect(wrong.isError).toBe(true);
    for (let i = 0; i < 9; i++) await call(client, "pair_display", { code: "ZZZZZZ", name: "Nope" });
    const locked = await call(client, "pair_display", { code: "ZZZZZZ", name: "Nope" });
    expect(locked.data.error).toContain("Too many wrong pairing codes");
  });

  it("requires the bearer token for MCP", async () => {
    const none = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(none.status).toBe(401);
    await expect(mcpClient("wrong-token")).rejects.toThrow();
  });

  it("will not show a page on a display that is not paired", async () => {
    const display = await fakeDisplay();
    const client = await mcpClient();
    const page = await call(client, "publish_page", { name: "P", html: "<p>hi</p>" });
    const result = await call(client, "show_page", { display_id: display.me.id, page_id: page.data.id });
    expect(result.isError).toBe(true);
  });

  it("refuses display registration and sockets from other web origins", async () => {
    const response = await fetch(`${base}/api/displays`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: "{}",
    });
    expect(response.status).toBe(403);

    const socket = new WebSocket(`${base.replace("http", "ws")}/ws`, { origin: "http://evil.example" });
    cleanups.push(() => socket.terminate());
    await expect(new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject))).rejects.toThrow();
  });

  it("serves the shell with a policy that only allows its own files", async () => {
    const response = await fetch(`${base}/display`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toContain("/shell.js");
  });

  it("serves a page for people at the root, not the display shell", async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    const html = await response.text();
    expect(html).toContain("/home.js");
    expect(html).not.toContain("/shell.js");

    // A browser that has been a display is offered its display page, never sent
    // there: a person who once opened the display page must still reach this one.
    expect(html).toContain('id="was-display"');
    expect(html).toContain('href="/display"');
    const script = await (await fetch(`${base}/home.js`)).text();
    expect(script).not.toMatch(/location\.(replace|assign|href\s*=)/);
  });
});

describe("the director, schedules and jobs over MCP", { timeout: 60_000 }, () => {
  it("rotates a schedule, lets a page be shown by hand, and lets a job's request through", async () => {
    const display = await fakeDisplay();
    const waiting = await display.next((m) => m.type === "state");
    const client = await mcpClient();
    const paired = (await call(client, "pair_display", { code: waiting.code, name: "Kitchen" })).data;
    expect((await call(client, "configure_display", { display_id: paired.id, tags: ["Kitchen"] })).data.tags).toEqual(["kitchen"]);

    const html = (text: string) => `<!doctype html><html><body><h1>${text}</h1></body></html>`;
    const photos = (await call(client, "publish_page", { name: "Photos", html: html("Photos") })).data;
    const calendar = (await call(client, "publish_page", { name: "Calendar", html: html("Calendar") })).data;
    const timer = (await call(client, "publish_page", { name: "Timer", html: html("Timer") })).data;

    const schedule = await call(client, "set_schedule", {
      name: "Kitchen",
      tags: ["kitchen"],
      rotation: { pages: [{ page_id: photos.id, weight: 2 }, { page_id: calendar.id }], dwell_seconds: 600 },
      windows: [{ days: ["every"], from: "03:00", to: "03:01", page_id: timer.id }],
    });
    expect(schedule.isError).toBe(false);
    expect(schedule.data).toMatchObject({ applies_to: [{ id: paired.id, name: "Kitchen" }], windows: [{ days: "every day" }] });
    await display.next((m) => m.type === "state" && m.page?.id === photos.id);

    const listed = (await call(client, "list_displays")).data.displays[0];
    expect(listed.now).toMatchObject({ page: { id: photos.id, name: "Photos" }, because: "rotation", reason: "Kitchen: rotation, 1 of 3", next: { page: { name: "Calendar" } } });

    // By hand, for a while, then back to the schedule.
    const shown = await call(client, "show_page", { display_id: paired.id, page_id: timer.id, minutes: 5 });
    expect(shown.data.now).toMatchObject({ because: "pin", next: { page: { id: photos.id } } });
    await display.next((m) => m.type === "state" && m.page?.id === timer.id);
    await call(client, "resume_schedule", { display_id: paired.id });
    await display.next((m) => m.type === "state" && m.page?.id === photos.id);

    // An app with a job that asks for the kitchen.
    const app = (await call(client, "define_app", { name: "Chores", type_defs: "type Chore @node { id: ID! @id title: String! }" })).data;
    const board = (await call(client, "publish_page", { name: "Chores board", html: html("Chores"), app_id: app.id })).data;
    const job = await call(client, "set_job", {
      app_id: app.id,
      name: "Nudge",
      when: "0 19 * * *",
      code: `export default async function (wallport) {
        await wallport.query('mutation { createChores(input: [{ title: "Bins" }]) { chores { id } } }');
        const left = await wallport.query("{ chores { title } }");
        return wallport.request({ tags: ["kitchen"], minutes: 10, reason: left.data.chores.length + " chores left" });
      }`,
    });
    expect(job.isError).toBe(false);
    expect(job.data.next_run).toMatch(/T/);

    // Not allowed yet: the schedule does not name the app.
    const refused = (await call(client, "run_job", { job_id: job.data.id })).data;
    expect(refused).toMatchObject({ ok: true, result: { granted: [], refused: [{ name: "Kitchen", reason: expect.stringMatching(/does not let this app/) }] } });

    await call(client, "set_schedule", {
      schedule_id: schedule.data.id,
      name: "Kitchen",
      tags: ["kitchen"],
      rotation: { pages: [{ page_id: photos.id }], dwell_seconds: 600 },
      interrupts: { allow: [{ app_id: app.id, up_to: "nudge" }] },
    });
    const granted = (await call(client, "run_job", { job_id: job.data.id })).data;
    expect(granted).toMatchObject({ ok: true, result: { page_id: board.id, granted: [{ name: "Kitchen" }], refused: [] } });
    await display.next((m) => m.type === "state" && m.page?.id === board.id);
    expect((await call(client, "list_displays")).data.displays[0].now).toMatchObject({ because: "request", reason: "Chores asked (nudge): 2 chores left" });
    expect((await call(client, "list_schedules")).data.open_requests).toHaveLength(1);
    expect((await call(client, "get_job", { job_id: job.data.id })).data.runs).toHaveLength(2);

    // A broken job is refused before it is saved.
    expect((await call(client, "set_job", { app_id: app.id, name: "Bad", when: "sometimes", code: "export default async () => 1" })).isError).toBe(true);

    // Deleting the app ends its request and its jobs; the schedule takes over again.
    await call(client, "delete_app", { app_id: app.id });
    await display.next((m) => m.type === "state" && m.page?.id === photos.id);
    expect((await call(client, "list_jobs")).data.jobs).toEqual([]);
  });
});
