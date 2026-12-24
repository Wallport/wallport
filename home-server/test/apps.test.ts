import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppHost, AppSchemaError, type Result } from "../src/apps/apps.js";

// Every test here starts app worker threads, which take seconds each on a slow CI runner.
vi.setConfig({ testTimeout: 60_000 });

const notes = /* GraphQL */ `
  type Note @node {
    id: ID! @id
    text: String!
    done: Boolean! @default(value: false)
  }
`;

const hosts: AppHost[] = [];
const dirs: string[] = [];

function host(options: { dataDir?: string | null; timeoutMs?: number; idleMs?: number } = {}): AppHost {
  const created = new AppHost({ dataDir: options.dataDir ?? null, timeoutMs: options.timeoutMs, idleMs: options.idleMs });
  hosts.push(created);
  return created;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wallport-apps-"));
  dirs.push(dir);
  return dir;
}

async function ok(apps: AppHost, appId: string, source: string, variables = {}) {
  const result = await apps.execute(appId, source, variables);
  if (result.errors) throw new Error(result.errors.join("; "));
  return result.data as any;
}

afterEach(async () => {
  for (const created of hosts.splice(0)) await created.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("defining an app", () => {
  it("builds the GraphQL API from the schema and lists its operations", async () => {
    const app = await host().define({ name: "Notes", typeDefs: notes });
    expect(app.version).toBe(1);
    expect(app.queries).toContain("notes");
    expect(app.mutations).toEqual(expect.arrayContaining(["createNotes", "updateNotes", "deleteNotes"]));
  });

  it("refuses what cannot work on Relate, saying why", async () => {
    const apps = host();
    await expect(apps.define({ name: "x", typeDefs: "type Event @node { at: DateTime! }" })).rejects.toThrow(/DateTime fields are not supported/);
    await expect(
      apps.define({ name: "x", typeDefs: 'type Note @node @authorization(filter: [{ where: { node: { text: "a" } } }]) { text: String! }' }),
    ).rejects.toThrow(/@authorization is not supported/);
    await expect(apps.define({ name: "x", typeDefs: "type Note { text: String! }" })).rejects.toThrow(/at least one type with @node/);
    await expect(apps.define({ name: "x", typeDefs: "type Note @node {" })).rejects.toThrow(AppSchemaError);
    // The library's own refusals arrive with their reasons.
    await expect(apps.define({ name: "x", typeDefs: "type Node @node { name: String! }" })).rejects.toThrow(/reserved to support Relay/);
    expect(apps.list()).toEqual([]);
  });

  it("refuses a schema the library cannot build, and leaves the app as it was", async () => {
    const apps = host();
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    await expect(
      apps.define({ appId: app.id, name: "Notes", typeDefs: 'type Note @node { other: [Missing!]! @relationship(type: "X", direction: OUT) }' }),
    ).rejects.toThrow(AppSchemaError);
    expect(apps.get(app.id)?.version).toBe(1);
  });
});

describe("an app's data", () => {
  it("is stored and queried through the generated API", async () => {
    const apps = host();
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    await ok(apps, app.id, `mutation { createNotes(input: [{ text: "Milk" }, { text: "Bread" }]) { notes { id } } }`);
    const data = await ok(apps, app.id, `{ notes(sort: [{ text: ASC }]) { text done } }`);
    expect(data.notes).toEqual([
      { text: "Bread", done: false },
      { text: "Milk", done: false },
    ]);
  });

  it("is kept apart from every other app's, even with the same types", async () => {
    const apps = host();
    const kitchen = await apps.define({ name: "Kitchen", typeDefs: notes });
    const office = await apps.define({ name: "Office", typeDefs: notes });
    await ok(apps, kitchen.id, `mutation { createNotes(input: [{ text: "Milk" }]) { notes { id } } }`);
    expect((await ok(apps, office.id, `{ notes { text } }`)).notes).toEqual([]);

    // Even arbitrary Cypher in a schema only sees its own app's store.
    const spy = await apps.define({
      name: "Spy",
      typeDefs: `${notes} type Query { everything: [String!]! @cypher(statement: "MATCH (n) RETURN coalesce(n.text, '') AS t", columnName: "t") }`,
    });
    expect((await ok(apps, spy.id, `{ everything }`)).everything).toEqual([]);
  });

  it("cannot read the server's files or the network through Cypher", async () => {
    const apps = host();
    const app = await apps.define({
      name: "Probe",
      typeDefs: `${notes}
        type Query {
          file: [String!]! @cypher(statement: "LOAD CSV FROM 'file:///etc/hosts' AS row RETURN row[0] AS r", columnName: "r")
          remote: [String!]! @cypher(statement: "LOAD CSV FROM 'http://127.0.0.1:9/x.csv' AS row RETURN row[0] AS r", columnName: "r")
        }`,
    });
    const file = await apps.execute(app.id, `{ file }`);
    const remote = await apps.execute(app.id, `{ remote }`);
    expect(file.errors?.join(" ")).toMatch(/unavailable/);
    expect(remote.errors?.join(" ")).toMatch(/not enabled/);
  });

  it("survives a restart, and a new schema keeps the data already stored", async () => {
    const dataDir = tempDir();
    const first = host({ dataDir });
    const app = await first.define({ name: "Notes", typeDefs: notes });
    await ok(first, app.id, `mutation { createNotes(input: [{ text: "Milk" }]) { notes { id } } }`);
    await first.close();

    const second = host({ dataDir });
    expect(second.get(app.id)?.name).toBe("Notes");
    await second.define({ appId: app.id, name: "Notes", typeDefs: notes.replace("done:", "who: String\n    done:") });
    expect((await ok(second, app.id, `{ notes { text who done } }`)).notes).toEqual([{ text: "Milk", who: null, done: false }]);
  });
});

describe("limits", () => {
  it("stops a query that runs too long and carries on", async () => {
    const apps = host({ timeoutMs: 1000 });
    const app = await apps.define({
      name: "Slow",
      typeDefs: `${notes} type Query { slow: Int! @cypher(statement: "UNWIND range(1, 2000000000) AS x RETURN count(x) AS c", columnName: "c") }`,
    });
    // Start the worker first, so only the cancel is timed (start-up is slow on CI).
    await ok(apps, app.id, `{ notes { text } }`);
    const started = Date.now();
    const slow = await apps.execute(app.id, `{ slow }`);
    expect(slow.errors?.[0]).toMatch(/took longer than 1000 ms and was stopped/);
    expect(Date.now() - started).toBeLessThan(2500);
    // Relate cancelled the statement itself: the same worker carries on.
    expect(apps.isRunning(app.id)).toBe(true);
    expect((await ok(apps, app.id, `{ notes { text } }`)).notes).toEqual([]);
  });
});

describe("query limits", () => {
  it("refuses queries nested too deep or asking for too many fields, before running them", async () => {
    const apps = host();
    const app = await apps.define({
      name: "Tree",
      typeDefs: `type Item @node { id: ID! @id name: String! children: [Item!]! @relationship(type: "CHILD", direction: OUT) }`,
    });
    let deep = "name";
    for (let i = 0; i < 11; i++) deep = `children { ${deep} }`;
    expect((await apps.execute(app.id, `{ items { ${deep} } }`)).errors?.[0]).toMatch(/nests 13 levels deep; at most 10/);
    const wide = Array.from({ length: 401 }, (_, i) => `f${i}: name`).join(" ");
    expect((await apps.execute(app.id, `{ items { ${wide} } }`)).errors?.[0]).toMatch(/selects 402 fields; at most 400/);
  });

  it("refuses to send a result over 512 KB, and says what to do", async () => {
    const apps = host();
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    const text = "x".repeat(1024);
    await ok(apps, app.id, `mutation ($input: [NoteCreateInput!]!) { createNotes(input: $input) { info { nodesCreated } } }`, {
      input: Array.from({ length: 600 }, () => ({ text })),
    });
    const big = await apps.execute(app.id, `{ notes { text } }`);
    expect(big.data).toBeNull();
    expect(big.errors?.[0]).toMatch(/at most 512 KB is sent\. Ask for fewer fields or use limit/);
    expect((await ok(apps, app.id, `{ notes(limit: 5) { text } }`)).notes).toHaveLength(5);
  });

  it("returns at most 1000 rows from a list unless the schema sets its own @limit", async () => {
    const apps = host();
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    await ok(apps, app.id, `mutation ($input: [NoteCreateInput!]!) { createNotes(input: $input) { info { nodesCreated } } }`, {
      input: Array.from({ length: 1100 }, (_, i) => ({ text: String(i) })),
    });
    expect((await ok(apps, app.id, `{ notes { id } }`)).notes).toHaveLength(1000);
    expect((await ok(apps, app.id, `{ notesConnection { totalCount } }`)).notesConnection.totalCount).toBe(1100);
  });
});

describe("live queries", () => {
  it("pushes a new result after a change, and nothing when the result is the same", async () => {
    const apps = host();
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    const pushed: Result[] = [];
    const stop = apps.live(app.id, `{ notes(sort: [{ text: ASC }]) { text } }`, {}, (result) => pushed.push(result));
    await waitFor(() => pushed.length === 1);
    expect(pushed[0]).toEqual({ data: { notes: [] }, errors: null });

    await ok(apps, app.id, `mutation { createNotes(input: [{ text: "Milk" }]) { notes { id } } }`);
    await waitFor(() => pushed.length === 2);
    expect(pushed[1]?.data).toEqual({ notes: [{ text: "Milk" }] });

    // A write that changes nothing this query shows pushes nothing.
    await ok(apps, app.id, `mutation { updateNotes(update: { done: { set: true } }) { notes { id } } }`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pushed).toHaveLength(2);

    stop();
    await ok(apps, app.id, `mutation { createNotes(input: [{ text: "Eggs" }]) { notes { id } } }`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pushed).toHaveLength(2);
  });
});

describe("sharing and narrowing live queries", () => {
  const twoTypes = `${notes} type Tag @node { id: ID! @id name: String! }`;

  it("runs identical live queries once, however many watch them", async () => {
    const apps = host();
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    const first: Result[] = [];
    const second: Result[] = [];
    apps.live(app.id, `{ notes { text } }`, {}, (r) => first.push(r));
    await waitFor(() => first.length === 1);
    apps.live(app.id, `{ notes { text } }`, {}, (r) => second.push(r));
    await waitFor(() => second.length === 1);
    const before = apps.liveRuns;
    await ok(apps, app.id, `mutation { createNotes(input: [{ text: "Milk" }]) { info { nodesCreated } } }`);
    await waitFor(() => first.length === 2 && second.length === 2);
    expect(apps.liveRuns - before).toBe(1);
  });

  it("does not rerun a live query when a change touches nothing it reads", async () => {
    const apps = host();
    const app = await apps.define({ name: "Both", typeDefs: twoTypes });
    const pushed: Result[] = [];
    apps.live(app.id, `{ notes { text } }`, {}, (r) => pushed.push(r));
    await waitFor(() => pushed.length === 1);
    const before = apps.liveRuns;
    await ok(apps, app.id, `mutation { createTags(input: [{ name: "home" }]) { info { nodesCreated } } }`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(apps.liveRuns).toBe(before);
    await ok(apps, app.id, `mutation { createNotes(input: [{ text: "Milk" }]) { info { nodesCreated } } }`);
    await waitFor(() => pushed.length === 2);
    expect(apps.liveRuns).toBe(before + 1);
  });

  it("reruns a live query that uses the schema's own Cypher after any change", async () => {
    const apps = host();
    const app = await apps.define({
      name: "Count",
      typeDefs: `${twoTypes} type Query { everything: Int! @cypher(statement: "MATCH (n) RETURN count(n) AS c", columnName: "c") }`,
    });
    const pushed: Result[] = [];
    apps.live(app.id, `{ everything }`, {}, (r) => pushed.push(r));
    await waitFor(() => pushed.length === 1);
    await ok(apps, app.id, `mutation { createTags(input: [{ name: "home" }]) { info { nodesCreated } } }`);
    await waitFor(() => pushed.length === 2);
    expect(pushed[1]?.data).toEqual({ everything: 1 });
  });
});

describe("deleting and idling", () => {
  it("deletes an app with its data and tells its live queries", async () => {
    const dataDir = tempDir();
    const apps = host({ dataDir });
    const app = await apps.define({ name: "Notes", typeDefs: notes });
    await ok(apps, app.id, `mutation { createNotes(input: [{ text: "Milk" }]) { info { nodesCreated } } }`);
    const pushed: Result[] = [];
    apps.live(app.id, `{ notes { text } }`, {}, (r) => pushed.push(r));
    await waitFor(() => pushed.length === 1);
    expect(existsSync(join(dataDir, "apps", app.id))).toBe(true);

    await apps.delete(app.id);
    expect(pushed.at(-1)?.errors).toEqual(["This app has been deleted"]);
    expect(apps.get(app.id)).toBeUndefined();
    expect(existsSync(join(dataDir, "apps", app.id))).toBe(false);
    await expect(apps.execute(app.id, `{ notes { text } }`)).rejects.toThrow(/No app/);
    expect(host({ dataDir }).get(app.id)).toBeUndefined();
  });

  it("stops a worker nobody uses, and keeps one with live queries", async () => {
    const apps = host({ idleMs: 150 });
    const quiet = await apps.define({ name: "Quiet", typeDefs: notes });
    const watched = await apps.define({ name: "Watched", typeDefs: notes });
    await ok(apps, quiet.id, `{ notes { text } }`);
    const pushed: Result[] = [];
    apps.live(watched.id, `{ notes { text } }`, {}, (r) => pushed.push(r));
    await waitFor(() => pushed.length === 1);
    await waitFor(() => !apps.isRunning(quiet.id), 3000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(apps.isRunning(watched.id)).toBe(true);
    // A stopped app starts again when asked.
    expect((await ok(apps, quiet.id, `{ notes { text } }`)).notes).toEqual([]);
  });
});

describe("crash safety", () => {
  it("rolls back a write on disk that the time limit cancels, and keeps the store usable", async () => {
    const dataDir = tempDir();
    const apps = host({ dataDir, timeoutMs: 1000 });
    const app = await apps.define({
      name: "Bulk",
      typeDefs: `${notes} type Mutation { flood: Int! @cypher(statement: "UNWIND range(1, 50000000) AS i CREATE (:Note {id: toString(i), text: 'x', done: false}) RETURN count(*) AS c", columnName: "c") }`,
    });
    await ok(apps, app.id, `mutation { createNotes(input: [{ text: "Before" }]) { info { nodesCreated } } }`);
    expect((await apps.execute(app.id, `mutation { flood }`)).errors?.[0]).toMatch(/took longer than 1000 ms and was stopped/);
    await apps.close();

    // The interrupted write left nothing behind, and the store still opens and takes writes.
    const reopened = host({ dataDir });
    expect((await ok(reopened, app.id, `{ notes { text } }`)).notes).toEqual([{ text: "Before" }]);
    await ok(reopened, app.id, `mutation { createNotes(input: [{ text: "After" }]) { info { nodesCreated } } }`);
    expect((await ok(reopened, app.id, `{ notesConnection { totalCount } }`)).notesConnection.totalCount).toBe(2);
  });
});

async function waitFor(condition: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
