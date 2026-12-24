/**
 * Runs @neo4j/graphql on Relate.
 *
 * The GraphQL library only needs something session-shaped to hand its generated
 * Cypher to. RelateStore opens one Relate store (a folder, or ":memory:") and
 * exposes that shape as `executionContext`, so no Neo4j server or Bolt
 * connection is involved.
 *
 * Relate allows one writer per store and its connection API is synchronous, so
 * every transaction is queued and runs alone on the single connection.
 */
import neo4j from "neo4j-driver";
import { Database, type Connection, type ParamValue } from "@relate/relate";

export interface RunResult {
  records: DriverRecord[];
  summary: { counters: { updates(): Record<string, number> } };
}

/** The parts of a neo4j-driver Record the GraphQL library reads. */
export interface DriverRecord extends Iterable<unknown> {
  keys: string[];
  /** By column name, or by position as the library does for scalar @cypher fields. */
  get(key: string | number): unknown;
  toObject(): Record<string, unknown>;
}

export interface Tx {
  run(query: string, params?: Record<string, unknown>): RunResult;
}

type Work<T> = (tx: Tx) => T | Promise<T>;

/** The library prefixes every statement with this; Relate rejects it. */
const VERSION_PREFIX = /^\s*CYPHER 5\s*/;

export class RelateStore {
  private readonly db: Database;
  private readonly conn: Connection;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;

  /**
   * `statementTimeoutMs` has Relate cancel any statement that runs longer; the
   * transaction then fails and rolls back, and the store stays usable.
   */
  constructor(location: string, options: { statementTimeoutMs?: number } = {}) {
    this.db = Database.open(location);
    this.conn = this.db.connect();
    if (options.statementTimeoutMs) this.conn.setStatementTimeout(options.statementTimeoutMs);
  }

  /**
   * Runs `work` as one transaction: everything it writes is committed
   * together, or rolled back together if it throws.
   */
  transaction<T>(work: Work<T>): Promise<T> {
    const run = this.tail.then(async () => {
      if (this.closed) throw new Error("RelateStore is closed");
      this.conn.begin();
      try {
        const result = await work({ run: (query, params) => this.run(query, params) });
        this.conn.commit();
        return result;
      } catch (error) {
        this.conn.rollback();
        throw error;
      }
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Pass as `contextValue.executionContext` when executing a GraphQL operation. */
  get executionContext() {
    return {
      // The library decides this is a session by the presence of beginTransaction.
      beginTransaction: () => {
        throw new Error("RelateStore runs transactions through executeRead / executeWrite");
      },
      executeRead: <T>(work: Work<T>) => this.transaction(work),
      executeWrite: <T>(work: Work<T>) => this.transaction(work),
      close: async () => undefined,
    };
  }

  /** Runs one statement in its own transaction and returns plain rows. */
  async query(cypher: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>[]> {
    return this.transaction((tx) => tx.run(cypher, params).records.map((record) => record.toObject()));
  }

  async close(): Promise<void> {
    await this.tail;
    if (this.closed) return;
    this.closed = true;
    this.conn.close();
    this.db.close();
  }

  private run(query: string, params: Record<string, unknown> = {}): RunResult {
    const result = this.conn.query(query.replace(VERSION_PREFIX, ""), toRelate(params) as Record<string, ParamValue>);
    const columns = result.columns;
    const stats = result.stats as unknown as Record<string, number>;
    return {
      records: result.rows.map((row) => {
        const values = fromRelate(row) as Record<string, unknown>;
        return {
          keys: columns,
          get: (key: string | number) => values[typeof key === "number" ? columns[key]! : key],
          toObject: () => values,
          *[Symbol.iterator]() {
            for (const column of columns) yield values[column];
          },
        };
      }),
      summary: { counters: { updates: () => toDriverCounters(stats) } },
    };
  }
}

/** neo4j-driver parameter values to values Relate binds. */
function toRelate(value: unknown): unknown {
  if (neo4j.isInt(value)) return value.inSafeRange() ? value.toNumber() : value.toBigInt();
  if (Array.isArray(value)) return value.map(toRelate);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toRelate(item)]));
  return value;
}

/** Relate result values to values GraphQL can serialise. */
function fromRelate(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (Array.isArray(value)) return value.map(fromRelate);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fromRelate(item)]));
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
}

/** Relate reports nodes_created; the library reads nodesCreated. */
function toDriverCounters(stats: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(stats).map(([key, count]) => [key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()), count]),
  );
}
