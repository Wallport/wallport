import { afterEach, describe, expect, it, vi } from "vitest";
import { AppHost } from "../src/apps/apps.js";
import { Director } from "../src/director/director.js";
import { CronError, nextRun, parseCron } from "../src/jobs/cron.js";
import { JobHost } from "../src/jobs/jobs.js";
import { checkCode, DEFAULT_LIMITS, runSandboxed, type HostCall } from "../src/jobs/sandbox.js";
import { Registry } from "../src/registry.js";

// App workers take seconds to start on a slow CI runner.
vi.setConfig({ testTimeout: 60_000 });

const local = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
const noHost: HostCall = async () => {
  throw new Error("no host here");
};
const run = (body: string, host: HostCall = noHost, limits = DEFAULT_LIMITS) =>
  runSandboxed(`export default async function (wallport) { ${body} }`, { today: "2026-12-11", app: { id: "a", name: "A" } }, host, limits);

describe("cron", () => {
  it("finds the next time a schedule fires, in local time", () => {
    const friday9am = local(2026, 12, 11, 9, 0);
    expect(nextRun(parseCron("0 19 * * *"), friday9am)).toBe(local(2026, 12, 11, 19, 0));
    expect(nextRun(parseCron("0 19 * * *"), local(2026, 12, 11, 19, 0))).toBe(local(2026, 12, 12, 19, 0));
    expect(nextRun(parseCron("*/15 8-18 * * mon-fri"), local(2026, 12, 11, 18, 50))).toBe(local(2026, 12, 14, 8, 0));
    expect(nextRun(parseCron("30 6 1 jan *"), friday9am)).toBe(local(2027, 1, 1, 6, 30));
    // Both day fields restricted: either one matches, as in classic cron.
    expect(nextRun(parseCron("0 12 13 * sat"), friday9am)).toBe(local(2026, 12, 12, 12, 0));
    expect(nextRun(parseCron("0 0 * * 7"), friday9am)).toBe(local(2026, 12, 13, 0, 0));
    expect(nextRun(parseCron("0 0 31 2 *"), friday9am)).toBeNull();
  });

  it("explains what is wrong with a bad schedule", () => {
    expect(() => parseCron("0 19 * *")).toThrow(CronError);
    expect(() => parseCron("60 * * * *")).toThrow(/not a valid minute/);
    expect(() => parseCron("0 25 * * *")).toThrow(/not a valid hour/);
    expect(() => parseCron("0 9 * * funday")).toThrow(/day of the week/);
    expect(() => parseCron("*/0 * * * *")).toThrow(/bad step/);
    expect(() => parseCron("0 18-8 * * *")).toThrow(/backwards/);
  });
});

describe("the job sandbox", () => {
  it("runs a job's default export with its context and returns what it returns", async () => {
    const result = await run(`console.log("hello", wallport.today); return { app: wallport.app.name, sum: 1 + 2 };`);
    expect(result).toMatchObject({ ok: true, result: { app: "A", sum: 3 }, error: null, logs: ["hello 2026-12-11"] });
  });

  it("offers nothing from the outside world", async () => {
    const result = await run(`return {
      require: typeof require, process: typeof process, fetch: typeof fetch, XMLHttpRequest: typeof XMLHttpRequest,
      WebSocket: typeof WebSocket, setTimeout: typeof setTimeout, std: typeof std, os: typeof os,
      bridge: typeof __wallport_call, globals: Object.getOwnPropertyNames(globalThis).filter((n) => /^[a-z]/.test(n)).sort(),
    };`);
    expect(result.ok).toBe(true);
    expect(result.result).toEqual({
      require: "undefined",
      process: "undefined",
      fetch: "undefined",
      XMLHttpRequest: "undefined",
      WebSocket: "undefined",
      setTimeout: "undefined",
      std: "undefined",
      os: "undefined",
      bridge: "undefined",
      // Only the language's own globals, and the console we added.
      globals: expect.not.arrayContaining(["require", "process", "fetch", "std", "os", "setTimeout"]),
    });
  });

  it("cannot import anything", async () => {
    for (const source of [`import fs from "fs"; export default async () => 1;`, `import "node:child_process"; export default async () => 1;`]) {
      const result = await runSandboxed(source, {}, noHost);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/could not load module/);
    }
    const dynamic = await run(`return await import("fs");`);
    expect(dynamic.ok).toBe(false);
  });

  it("stops a job that loops forever, and one that never finishes", async () => {
    const loop = await run(`for (;;) {}`);
    expect(loop).toMatchObject({ ok: false, error: expect.stringMatching(/CPU/) });
    expect(loop.cpuMs).toBeLessThan(DEFAULT_LIMITS.cpuMs + 100);

    const hang = await run(`await new Promise(() => {});`, noHost, { ...DEFAULT_LIMITS, wallMs: 300 });
    expect(hang).toMatchObject({ ok: false, error: expect.stringMatching(/did not finish/) });

    const waiting = await run(`await wallport.query("{ x }");`, () => new Promise(() => {}), { ...DEFAULT_LIMITS, wallMs: 300 });
    expect(waiting).toMatchObject({ ok: false, error: expect.stringMatching(/did not finish/) });

    // And the sandbox still works afterwards.
    expect((await run(`return 1;`)).result).toBe(1);
  });

  it("stops a job that uses too much memory", async () => {
    const result = await run(`const a = []; for (;;) a.push(new Array(100000).fill(1));`, noHost, { ...DEFAULT_LIMITS, cpuMs: 5000 });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/memory/i) });
  });

  it("passes calls to the host and returns its answers, up to a limit", async () => {
    const calls: unknown[] = [];
    const host: HostCall = async (name, argument) => {
      calls.push([name, argument]);
      if (name === "request") throw new Error("refused for a reason");
      return { data: { n: calls.length }, errors: null };
    };
    const result = await run(
      `const first = await wallport.query("{ n }", { a: 1 });
       let refusal = null;
       try { await wallport.request({ tags: ["kitchen"] }); } catch (e) { refusal = e.message; }
       return { first: first.data.n, refusal };`,
      host,
    );
    expect(result).toMatchObject({ ok: true, result: { first: 1, refusal: "refused for a reason" } });
    expect(calls).toEqual([
      ["query", { source: "{ n }", variables: { a: 1 } }],
      ["request", { tags: ["kitchen"] }],
    ]);

    const many = await run(`for (let i = 0; i < 100; i++) await wallport.query("{ n }"); return "done";`, async () => ({ data: null }), { ...DEFAULT_LIMITS, maxCalls: 5 });
    expect(many).toMatchObject({ ok: false, error: expect.stringMatching(/at most 5 calls/) });
  });

  it("caps logs and reports a thrown error", async () => {
    const result = await run(`for (let i = 0; i < 200; i++) console.log("line " + i); throw new TypeError("nope");`);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("TypeError: nope");
    expect(result.logs).toHaveLength(DEFAULT_LIMITS.maxLogLines + 1);
    expect(result.logs.at(-1)).toMatch(/dropped/);
  });

  it("checks code before it is saved", async () => {
    expect(await checkCode(`export default async function () {}`)).toBeNull();
    expect(await checkCode(`export default async function () {`)).toMatch(/does not compile/);
    expect(await checkCode(`async function nothingExported() {}`)).toMatch(/export default/);
    expect(await checkCode("x".repeat(70 * 1024))).toMatch(/larger than/);
  });
});

describe("the job host", () => {
  const notes = `type Note @node { id: ID! @id text: String! }`;
  const hosts: Array<{ close(): unknown }> = [];
  afterEach(async () => {
    for (const host of hosts.splice(0).reverse()) await host.close();
  });

  async function setup() {
    let clock = local(2026, 12, 11, 18, 59);
    const registry = new Registry(null);
    const apps = new AppHost({ dataDir: null });
    const director = new Director(registry, { file: null, now: () => clock, tickMs: 0, appExists: (id) => apps.get(id) !== undefined });
    const jobs = new JobHost({ file: null, apps, director, now: () => clock, tickMs: 0 });
    hosts.push(apps, director, jobs);
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    const { display } = registry.registerDisplay({ viewport: null, userAgent: null });
    registry.pair(display.pairingCode!, { name: "Kitchen" });
    registry.configure(display.id, { tags: ["kitchen"] });
    const page = registry.publishPage({ name: "Notes page", html: "<p>notes</p>", appId: app.id });
    return { registry, apps, director, jobs, app, display, page, setClock: (ms: number) => (clock = ms) };
  }

  it("runs a job on its schedule: it changes its app's data and asks for a display", async () => {
    const { registry, apps, director, jobs, app, display, page, setClock } = await setup();
    director.setSchedule({ name: "Kitchen", tags: ["kitchen"], interrupts: { allow: [{ appId: app.id, upTo: "nudge" }] } });
    const job = await jobs.set({
      appId: app.id,
      name: "Evening note",
      when: "0 19 * * *",
      code: `export default async function (wallport) {
        await wallport.query('mutation ($t: String!) { createNotes(input: [{ text: $t }]) { notes { id } } }', { t: "Bins out " + wallport.today });
        const asked = await wallport.request({ tags: ["kitchen"], priority: "nudge", minutes: 10, reason: "Bins tonight" });
        return asked.granted.map((g) => g.name);
      }`,
    });
    expect(jobs.nextRunAt(job.id)).toBe(local(2026, 12, 11, 19, 0));

    jobs.tick();
    expect(jobs.lastRuns(job.id)).toEqual([]);
    setClock(local(2026, 12, 11, 19, 0));
    jobs.tick();
    await expect.poll(() => jobs.lastRuns(job.id).length, { timeout: 30_000 }).toBe(1);
    expect(jobs.lastRuns(job.id)[0]).toMatchObject({ ok: true, result: ["Kitchen"], trigger: "schedule" });
    expect(jobs.nextRunAt(job.id)).toBe(local(2026, 12, 12, 19, 0));

    const stored = await apps.execute(app.id, "{ notes { text } }");
    expect(stored.data).toEqual({ notes: [{ text: "Bins out 2026-12-11" }] });
    expect(registry.getDisplay(display.id)!.pageId).toBe(page.id);
    expect(director.plan(display.id)).toMatchObject({ source: "request", reason: "Notes asked (nudge): Bins tonight" });
  });

  it("tells a job which displays refused it and why", async () => {
    const { jobs, app } = await setup();
    const job = await jobs.set({ appId: app.id, name: "Ask", when: null, code: `export default async (w) => (await w.request({ tags: ["kitchen"] })).refused.map((r) => r.reason)` });
    const result = await jobs.run(job.id);
    expect(result).toMatchObject({ ok: true, result: ["This display has no schedule, so no app may interrupt it"] });
  });

  it("refuses bad jobs, and removes an app's jobs with it", async () => {
    const { jobs, app } = await setup();
    await expect(jobs.set({ appId: app.id, name: "x", when: "every day", code: "export default async () => 1" })).rejects.toThrow(/five fields/);
    await expect(jobs.set({ appId: app.id, name: "x", when: null, code: "export default async () => {" })).rejects.toThrow(/does not compile/);
    await expect(jobs.set({ appId: "nope", name: "x", when: null, code: "export default async () => 1" })).rejects.toThrow(/No app/);
    await jobs.set({ appId: app.id, name: "ok", when: "*/5 * * * *", code: "export default async () => 1" });
    expect(jobs.list(app.id)).toHaveLength(1);
    jobs.deleteForApp(app.id);
    expect(jobs.list()).toHaveLength(0);
  });
});
