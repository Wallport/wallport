/**
 * Apps: a schema an AI defines over MCP, backed by its own Relate store.
 *
 * Every app runs in its own worker thread holding its own store, so apps
 * cannot see each other's data, and a query that runs too long or uses too
 * much memory ends that app's worker without touching Wallport or other apps.
 * Wallport is the only writer to each store, so after a mutation it reruns the
 * live queries that read what the mutation touched and pushes the ones whose
 * result changed: no database change feed is needed.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { AppSchemaError, checkTypeDefs } from "./check.js";
import type { Touched, WorkerInput, WorkerReply, WorkerRequest } from "./worker.js";

export { AppSchemaError } from "./check.js";

export interface App {
  id: string;
  name: string;
  typeDefs: string;
  version: number;
  updatedAt: number;
}

export interface AppApi {
  queries: string[];
  mutations: string[];
}

export interface Result {
  data: unknown;
  errors: string[] | null;
}

export interface AppHostOptions {
  /** Folder for app definitions and stores. `null` keeps everything in memory. */
  dataDir: string | null;
  /** A query that takes longer ends the app's worker. */
  timeoutMs?: number;
  /** Heap limit for each app's worker. */
  memoryMb?: number;
  /** A worker with no queries and no live queries for this long is stopped. */
  idleMs?: number;
}

export class AppError extends Error {}

interface Outcome extends Result {
  wrote: boolean;
  labels: Touched;
}

interface Running {
  worker: Worker;
  ready: Promise<AppApi & { sdl: string }>;
  pending: Map<number, { resolve(result: Outcome): void; reject(error: Error): void; timer: NodeJS.Timeout }>;
  nextId: number;
  lastUsed: number;
  /** Queries asked for and not yet answered, including any waiting for the worker to start. */
  active: number;
}

/** One live query, run once however many displays are watching it. */
interface LiveGroup {
  key: string;
  appId: string;
  source: string;
  variables: Record<string, unknown>;
  last: Result | null;
  lastKey: string | null;
  /** What the last run read; null until the first run finishes. */
  labels: Touched | null;
  watchers: Set<(result: Result) => void>;
}

const WORKER_URL = new URL("./worker.ts", import.meta.url);
// A worker thread cannot load TypeScript by itself: register tsx in it first.
const TSX_API = import.meta.resolve("tsx/esm/api");
const BOOTSTRAP = `import(${JSON.stringify(TSX_API)}).then((tsx) => { tsx.register(); return import(${JSON.stringify(WORKER_URL.href)}); });`;
export const MAX_LIVE_PER_APP = 200;
/** How long past the time limit a worker gets before it is ended. */
const BACKSTOP_MS = 2000;

export class AppHost {
  /** How many times a live query has been run; for tests. */
  liveRuns = 0;
  private readonly apps = new Map<string, App>();
  private readonly running = new Map<string, Running>();
  private readonly groups = new Map<string, LiveGroup>();
  private readonly waiting = new Map<string, Touched>();
  private readonly busy = new Set<string>();
  private readonly timeoutMs: number;
  private readonly memoryMb: number;
  private readonly idleMs: number;
  private readonly idleTimer: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly options: AppHostOptions) {
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.memoryMb = options.memoryMb ?? 128;
    this.idleMs = options.idleMs ?? 10 * 60_000;
    const file = this.file();
    if (file && existsSync(file)) {
      for (const app of JSON.parse(readFileSync(file, "utf8")).apps as App[]) this.apps.set(app.id, app);
    }
    this.idleTimer = setInterval(() => void this.stopIdle(), Math.min(this.idleMs, 60_000));
    this.idleTimer.unref();
  }

  list(): App[] {
    return [...this.apps.values()].sort((a, b) => a.updatedAt - b.updatedAt);
  }

  get(id: string): App | undefined {
    return this.apps.get(id);
  }

  /** Whether the app's worker is running. */
  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /**
   * Creates an app, or changes an existing app's schema. Data already stored
   * stays: fields a new schema drops are no longer exposed, and new fields
   * start empty.
   */
  async define(input: { name: string; typeDefs: string; appId?: string }): Promise<App & AppApi> {
    checkTypeDefs(input.typeDefs);
    const existing = input.appId ? this.apps.get(input.appId) : undefined;
    if (input.appId && !existing) throw new AppError(`No app with id ${input.appId}`);

    // Build the schema somewhere harmless first, so a bad one leaves the app as it was.
    const trial = this.start({ location: ":memory:", typeDefs: input.typeDefs, timeoutMs: this.timeoutMs });
    let api: AppApi;
    try {
      api = await trial.ready;
    } finally {
      await this.stop(trial);
    }

    const app: App = existing ?? { id: randomUUID(), name: input.name, typeDefs: input.typeDefs, version: 0, updatedAt: 0 };
    if (existing) await this.stopApp(existing.id);
    app.name = input.name;
    app.typeDefs = input.typeDefs;
    app.version += 1;
    app.updatedAt = Date.now();
    this.apps.set(app.id, app);
    this.save();
    if (existing) this.rerun(app.id, "all");
    return { ...app, queries: api.queries, mutations: api.mutations };
  }

  /** Deletes an app and all of its data. Its live queries are told, then stop. */
  async delete(appId: string): Promise<void> {
    if (!this.apps.has(appId)) throw new AppError(`No app with id ${appId}`);
    this.apps.delete(appId);
    this.save();
    for (const group of [...this.groups.values()]) {
      if (group.appId !== appId) continue;
      this.groups.delete(group.key);
      for (const watch of group.watchers) watch({ data: null, errors: ["This app has been deleted"] });
    }
    await this.stopApp(appId);
    if (this.options.dataDir) rmSync(join(this.options.dataDir, "apps", appId), { recursive: true, force: true });
  }

  /** The app's generated GraphQL schema, for an AI writing a page against it. */
  async describe(appId: string): Promise<AppApi & { sdl: string }> {
    return this.ensure(appId).ready;
  }

  /** Runs one GraphQL query or mutation against the app's store. */
  async execute(appId: string, source: string, variables: Record<string, unknown> = {}): Promise<Result> {
    const { data, errors, wrote, labels } = await this.run(appId, source, variables);
    if (wrote) this.rerun(appId, labels);
    return { data, errors };
  }

  /**
   * Runs a query now and again after every change that may affect it, calling
   * `push` whenever the result differs. Identical live queries on an app share
   * one run. Returns a function that stops it.
   */
  live(appId: string, source: string, variables: Record<string, unknown>, push: (result: Result) => void): () => void {
    if (!this.apps.has(appId)) throw new AppError(`No app with id ${appId}`);
    const key = `${appId}\n${source}\n${JSON.stringify(variables)}`;
    let group = this.groups.get(key);
    if (!group) {
      if ([...this.groups.values()].filter((g) => g.appId === appId).length >= MAX_LIVE_PER_APP) {
        throw new AppError("Too many different live queries on this app");
      }
      group = { key, appId, source, variables, last: null, lastKey: null, labels: null, watchers: new Set() };
      this.groups.set(key, group);
      void this.refresh(group);
    } else if (group.last) {
      const current = group.last;
      queueMicrotask(() => push(current));
    }
    const watching = group;
    watching.watchers.add(push);
    return () => {
      watching.watchers.delete(push);
      if (watching.watchers.size === 0 && this.groups.get(key) === watching) this.groups.delete(key);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.idleTimer);
    this.groups.clear();
    await Promise.all([...this.running.keys()].map((id) => this.stopApp(id)));
  }

  // ---- internals ----------------------------------------------------------

  /** Reruns the app's live queries that read what a change touched. Changes during a rerun fold into one more. */
  private rerun(appId: string, touched: Touched): void {
    this.waiting.set(appId, merge(this.waiting.get(appId), touched));
    if (this.busy.has(appId)) return;
    this.busy.add(appId);
    void (async () => {
      try {
        while (this.waiting.has(appId)) {
          const now = this.waiting.get(appId)!;
          this.waiting.delete(appId);
          const affected = [...this.groups.values()].filter((group) => group.appId === appId && overlaps(group.labels, now));
          await Promise.all(affected.map((group) => this.refresh(group)));
        }
      } finally {
        this.busy.delete(appId);
      }
    })();
  }

  private async refresh(group: LiveGroup): Promise<void> {
    this.liveRuns += 1;
    let result: Result;
    try {
      const outcome = await this.run(group.appId, group.source, group.variables);
      result = { data: outcome.data, errors: outcome.errors };
      group.labels = outcome.labels;
    } catch (error) {
      result = { data: null, errors: [(error as Error).message] };
      group.labels = "all";
    }
    const key = JSON.stringify(result);
    if (key === group.lastKey || this.groups.get(group.key) !== group) return;
    group.last = result;
    group.lastKey = key;
    for (const watch of group.watchers) watch(result);
  }

  private run(appId: string, source: string, variables: Record<string, unknown>): Promise<Outcome> {
    const running = this.ensure(appId);
    running.lastUsed = Date.now();
    running.active += 1;
    return running.ready
      .then(
        () =>
          new Promise<Outcome>((resolve, reject) => {
            const id = running.nextId++;
            // Relate cancels a slow statement itself. This is the backstop for work it cannot see,
            // and ending a thread mid-write leaves its store locked until Wallport restarts.
            const timer = setTimeout(() => {
              void this.stopApp(appId, new AppError(`The query took longer than ${this.timeoutMs} ms and its app was stopped`));
            }, this.timeoutMs + BACKSTOP_MS);
            running.pending.set(id, { resolve, reject, timer });
            running.worker.postMessage({ type: "execute", id, source, variables } satisfies WorkerRequest);
          }),
      )
      .finally(() => {
        running.active -= 1;
        running.lastUsed = Date.now();
      });
  }

  private ensure(appId: string): Running {
    if (this.closed) throw new AppError("Wallport is shutting down");
    const app = this.apps.get(appId);
    if (!app) throw new AppError(`No app with id ${appId}`);
    let running = this.running.get(appId);
    if (!running) {
      running = this.start({ location: this.location(appId), typeDefs: app.typeDefs, timeoutMs: this.timeoutMs });
      this.running.set(appId, running);
      const started = running;
      started.worker.on("exit", () => {
        if (this.running.get(appId) === started) this.running.delete(appId);
      });
    }
    return running;
  }

  private start(input: WorkerInput): Running {
    const worker = new Worker(BOOTSTRAP, {
      eval: true,
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: this.memoryMb },
    });
    const running: Running = { worker, ready: null as never, pending: new Map(), nextId: 1, lastUsed: Date.now(), active: 0 };
    running.ready = new Promise((resolve, reject) => {
      worker.on("message", (reply: WorkerReply) => {
        if (reply.type === "ready") resolve({ queries: reply.queries, mutations: reply.mutations, sdl: reply.sdl });
        else if (reply.type === "failed") reject(new AppSchemaError(`The schema could not be built: ${reply.error}`));
        else {
          const call = running.pending.get(reply.id);
          if (!call) return;
          running.pending.delete(reply.id);
          clearTimeout(call.timer);
          call.resolve({ data: reply.data, errors: reply.errors, wrote: reply.wrote, labels: reply.labels });
        }
      });
      const fail = (error: Error) => {
        reject(error);
        for (const call of running.pending.values()) {
          clearTimeout(call.timer);
          call.reject(error);
        }
        running.pending.clear();
      };
      worker.on("error", (error: Error) => fail(new AppError(`The app stopped: ${error.message}`)));
      worker.on("exit", () => fail(new AppError("The app stopped")));
    });
    running.ready.catch(() => undefined);
    return running;
  }

  /** Stops workers nobody has used for a while. An app with live queries keeps its worker. */
  private async stopIdle(): Promise<void> {
    const watched = new Set([...this.groups.values()].map((group) => group.appId));
    const cutoff = Date.now() - this.idleMs;
    for (const [appId, running] of [...this.running]) {
      if (!watched.has(appId) && running.active === 0 && running.lastUsed < cutoff) await this.stopApp(appId);
    }
  }

  private async stopApp(appId: string, reason?: Error): Promise<void> {
    const running = this.running.get(appId);
    if (!running) return;
    this.running.delete(appId);
    if (reason) {
      for (const call of running.pending.values()) {
        clearTimeout(call.timer);
        call.reject(reason);
      }
      running.pending.clear();
      await running.worker.terminate();
      return;
    }
    await this.stop(running);
  }

  private async stop(running: Running): Promise<void> {
    // Let the store close cleanly; fall back to ending the thread.
    const exited = new Promise((resolve) => running.worker.once("exit", resolve));
    running.worker.postMessage({ type: "close" } satisfies WorkerRequest);
    const timer = setTimeout(() => void running.worker.terminate(), 2000);
    await exited;
    clearTimeout(timer);
  }

  private location(appId: string): string {
    if (!this.options.dataDir) return ":memory:";
    const dir = join(this.options.dataDir, "apps");
    mkdirSync(dir, { recursive: true });
    return join(dir, appId);
  }

  private file(): string | null {
    return this.options.dataDir ? join(this.options.dataDir, "apps.json") : null;
  }

  private save(): void {
    const file = this.file();
    if (!file) return;
    mkdirSync(this.options.dataDir!, { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ apps: this.list() }, null, 2));
    renameSync(`${file}.tmp`, file);
  }
}

function merge(a: Touched | undefined, b: Touched): Touched {
  if (a === undefined) return b;
  if (a === "all" || b === "all") return "all";
  return [...new Set([...a, ...b])];
}

/** Whether a live query that read `read` may be affected by a change that touched `touched`. */
function overlaps(read: Touched | null, touched: Touched): boolean {
  if (read === null || read === "all" || touched === "all") return true;
  return read.some((label) => touched.includes(label));
}
