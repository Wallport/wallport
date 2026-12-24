/**
 * One app's backend: its own Relate store and its generated GraphQL schema,
 * in a worker thread the app host can end if a query runs too long.
 */
import { parentPort, workerData } from "node:worker_threads";
import { Neo4jGraphQL } from "@neo4j/graphql";
import { Kind, execute, parse, print, printSchema, specifiedRules, validate, visit, type DocumentNode, type GraphQLSchema } from "../data/graphql-cjs.js";
import { RelateStore, type Tx } from "../data/relate-store.js";
import { MAX_RESULT_BYTES, cypherFields, depthLimit, fieldLimit, labelsIn, usesCustomCypher } from "./limits.js";

export interface WorkerInput {
  location: string;
  typeDefs: string;
  /** Relate cancels a statement that runs longer than this. */
  timeoutMs: number;
}

/** Rows a list may return when the schema sets no @limit of its own. */
export const DEFAULT_MAX_ROWS = 1000;

export type WorkerRequest =
  | { type: "execute"; id: number; source: string; variables: Record<string, unknown> }
  | { type: "close" };

/**
 * `labels` are the node labels the operation's Cypher touched, or "all" when it
 * used the schema's own Cypher, which may touch anything.
 */
export type Touched = string[] | "all";

export type WorkerReply =
  | { type: "ready"; queries: string[]; mutations: string[]; sdl: string }
  | { type: "failed"; error: string }
  | { type: "result"; id: number; data: unknown; errors: string[] | null; wrote: boolean; labels: Touched };

const port = parentPort!;
const input = workerData as WorkerInput;
const store = new RelateStore(input.location, { statementTimeoutMs: input.timeoutMs });
const custom = cypherFields(input.typeDefs);
let schema: GraphQLSchema;

/** Gives every stored type without a @limit of its own a ceiling, so no list can return the whole store. */
function withRowLimits(typeDefs: string): string {
  return print(
    visit(parse(typeDefs), {
      ObjectTypeDefinition(node) {
        const directives = node.directives ?? [];
        if (!directives.some((d) => d.name.value === "node") || directives.some((d) => d.name.value === "limit")) return undefined;
        const limit = {
          kind: Kind.DIRECTIVE,
          name: { kind: Kind.NAME, value: "limit" },
          arguments: [{ kind: Kind.ARGUMENT, name: { kind: Kind.NAME, value: "max" }, value: { kind: Kind.INT, value: String(DEFAULT_MAX_ROWS) } }],
        };
        return { ...node, directives: [...directives, limit] };
      },
    }),
  );
}

/** The library sometimes throws an array of errors. */
function describe(error: unknown): string {
  if (Array.isArray(error)) return error.map(describe).join("; ");
  if (error instanceof Error) return error.message;
  return String(error);
}

try {
  schema = await new Neo4jGraphQL({ typeDefs: withRowLimits(input.typeDefs) }).getSchema();
  port.postMessage({
    type: "ready",
    queries: Object.keys(schema.getQueryType()?.getFields() ?? {}),
    mutations: Object.keys(schema.getMutationType()?.getFields() ?? {}),
    sdl: printSchema(schema),
  } satisfies WorkerReply);
} catch (error) {
  port.postMessage({ type: "failed", error: describe(error) } satisfies WorkerReply);
}

/** The store's session, noting the labels in every statement the library runs. */
function noting(labels: Set<string>) {
  const base = store.executionContext;
  const wrap =
    <T>(work: (tx: Tx) => T | Promise<T>) =>
    (tx: Tx) =>
      work({
        run: (query, params) => {
          labelsIn(query, labels);
          return tx.run(query, params);
        },
      });
  return {
    ...base,
    executeRead: <T>(work: (tx: Tx) => T | Promise<T>) => base.executeRead(wrap(work)),
    executeWrite: <T>(work: (tx: Tx) => T | Promise<T>) => base.executeWrite(wrap(work)),
  };
}

function reply(id: number, result: Omit<Extract<WorkerReply, { type: "result" }>, "type" | "id">): void {
  port.postMessage({ type: "result", id, ...result } satisfies WorkerReply);
}

port.on("message", async (request: WorkerRequest) => {
  if (request.type === "close") {
    await store.close();
    port.close();
    return;
  }
  const refuse = (errors: string[]) => reply(request.id, { data: null, errors, wrote: false, labels: [] });

  let document: DocumentNode;
  try {
    document = parse(request.source, { maxTokens: 5000 });
  } catch (error) {
    return refuse([(error as Error).message]);
  }
  const invalid = validate(schema, document, [...specifiedRules, depthLimit, fieldLimit]);
  if (invalid.length) return refuse(invalid.map((error) => error.message));

  const wrote = document.definitions.some((d) => d.kind === "OperationDefinition" && d.operation === "mutation");
  const labels = new Set<string>();
  const result = await execute({
    schema,
    document,
    variableValues: request.variables,
    contextValue: { executionContext: noting(labels) },
  });
  const touched: Touched = usesCustomCypher(schema, document, custom) ? "all" : [...labels];
  const errors =
    result.errors?.map((error) =>
      String((error.originalError as { code?: unknown } | undefined)?.code ?? "").includes("TransactionTimedOut")
        ? `The query took longer than ${input.timeoutMs} ms and was stopped`
        : error.message,
    ) ?? null;
  const data = result.data ?? null;
  const size = Buffer.byteLength(JSON.stringify(data), "utf8");
  if (size > MAX_RESULT_BYTES) {
    // A mutation that partly failed, or succeeded with too big an answer, may still have written something.
    return reply(request.id, {
      data: null,
      errors: [`The result is ${Math.round(size / 1024)} KB; at most ${MAX_RESULT_BYTES / 1024} KB is sent. Ask for fewer fields or use limit.`],
      wrote,
      labels: touched,
    });
  }
  reply(request.id, { data, errors, wrote, labels: touched });
});
