import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Neo4jGraphQL } from "@neo4j/graphql";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { graphql, type GraphQLSchema } from "../src/data/graphql-cjs.js";
import { RelateStore } from "../src/data/relate-store.js";

const typeDefs = /* GraphQL */ `
  type Room @node {
    id: ID! @id
    name: String!
    devices: [Device!]! @relationship(type: "IN_ROOM", direction: IN)
  }
  type Device @node {
    id: ID! @id
    name: String!
    on: Boolean!
    room: [Room!]! @relationship(type: "IN_ROOM", direction: OUT)
  }
`;

let schema: GraphQLSchema;
const dirs: string[] = [];
const stores: RelateStore[] = [];

function open(location: string): RelateStore {
  const store = new RelateStore(location);
  stores.push(store);
  return store;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wallport-relate-"));
  dirs.push(dir);
  return join(dir, "store");
}

async function run(store: RelateStore, source: string) {
  const result = await graphql({ schema, source, contextValue: { executionContext: store.executionContext } });
  if (result.errors?.length) throw result.errors[0];
  return result.data as any;
}

beforeAll(async () => {
  schema = await new Neo4jGraphQL({ typeDefs }).getSchema();
});

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("RelateStore transactions", () => {
  it("rolls back every write when a transaction fails part-way", async () => {
    const store = open(":memory:");
    await expect(
      store.transaction((tx) => {
        tx.run("CREATE (:Room {name: 'Hall'})");
        tx.run("CREATE (:Room {name: 'Office'})");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await store.query("MATCH (r:Room) RETURN count(r) AS n")).toEqual([{ n: 0 }]);
  });

  it("stays usable after a failed statement", async () => {
    const store = open(":memory:");
    await expect(store.query("THIS IS NOT CYPHER")).rejects.toThrow();
    await store.query("CREATE (:Room {name: 'Hall'})");
    expect(await store.query("MATCH (r:Room) RETURN r.name AS name")).toEqual([{ name: "Hall" }]);
  });

  it("runs concurrent transactions one at a time", async () => {
    const store = open(":memory:");
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        store.transaction(async (tx) => {
          tx.run("CREATE (:Room {name: $name})", { name: `Room ${i}` });
          await new Promise((resolve) => setTimeout(resolve, 1));
          tx.run("MATCH (r:Room {name: $name}) SET r.ready = true", { name: `Room ${i}` });
        }),
      ),
    );
    expect(await store.query("MATCH (r:Room) WHERE r.ready RETURN count(r) AS n")).toEqual([{ n: 25 }]);
  });
});

describe("adapter details", () => {
  it("lets the library read a scalar @cypher field, which it reads by column position", async () => {
    const scalar = await new Neo4jGraphQL({
      typeDefs: `type Tag @node { name: String! } type Query { seven: Int! @cypher(statement: "RETURN 7 AS c", columnName: "c") }`,
    }).getSchema();
    const store = open(":memory:");
    const result = await graphql({ schema: scalar, source: "{ seven }", contextValue: { executionContext: store.executionContext } });
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ seven: 7 });
  });

  it("cancels a statement past its time limit, rolls it back, and stays usable", async () => {
    const store = new RelateStore(":memory:", { statementTimeoutMs: 300 });
    stores.push(store);
    await expect(store.query("UNWIND range(1, 50000000) AS i CREATE (:Room {name: 'x'}) RETURN count(*) AS c")).rejects.toThrow();
    expect(await store.query("MATCH (r:Room) RETURN count(r) AS c")).toEqual([{ c: 0 }]);
  });
});

describe("GraphQL on a Relate store on disk", () => {
  it("keeps GraphQL writes across close and reopen", async () => {
    const location = tempDir();
    const first = open(location);
    await run(
      first,
      `mutation { createDevices(input: [{ name: "Hall light", on: true, room: { create: [{ node: { name: "Hall" } }] } }]) { devices { id } } }`,
    );
    await first.close();

    const second = open(location);
    const data = await run(second, `{ rooms { name devices { name on } } }`);
    expect(data.rooms).toEqual([{ name: "Hall", devices: [{ name: "Hall light", on: true }] }]);
  });

  it("serialises concurrent GraphQL mutations", async () => {
    const store = open(tempDir());
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => run(store, `mutation { createRooms(input: [{ name: "Room ${i}" }]) { rooms { id } } }`)),
    );
    const data = await run(store, `{ roomsConnection { totalCount } }`);
    expect(data.roomsConnection.totalCount).toBe(20);
  });

  it("reports delete counts and applies updates", async () => {
    const store = open(tempDir());
    await run(store, `mutation { createDevices(input: [{ name: "Lamp", on: false }, { name: "Fan", on: false }]) { devices { id } } }`);
    const updated = await run(store, `mutation { updateDevices(where: { name: { eq: "Lamp" } }, update: { on: { set: true } }) { devices { name on } } }`);
    expect(updated.updateDevices.devices).toEqual([{ name: "Lamp", on: true }]);
    const deleted = await run(store, `mutation { deleteDevices(where: { name: { eq: "Fan" } }) { nodesDeleted } }`);
    expect(deleted.deleteDevices.nodesDeleted).toBe(1);
  });
});
