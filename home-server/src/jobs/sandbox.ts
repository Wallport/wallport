/**
 * Runs a job's JavaScript in QuickJS compiled to WebAssembly. The job gets an
 * empty JavaScript world: no require, no import of anything, no process, no
 * file system, no network, no timers. All it can reach are the functions the
 * host hands it (query, request and log, over a JSON-only bridge).
 *
 * Each run gets a fresh runtime with its own memory cap, a cap on the CPU time
 * the guest itself uses (interrupted mid-loop if it goes over), and a cap on
 * wall time while it waits on the host. Every handle is tracked and disposed,
 * and if the WebAssembly module ever fails to tear down, it is replaced.
 *
 * The guest runs on the server's main thread, so the CPU cap is kept small.
 */
import { newQuickJSWASMModule, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle, type QuickJSWASMModule } from "quickjs-emscripten";

export interface SandboxLimits {
  /** CPU time the guest may use, in total across the run. */
  cpuMs: number;
  /** Wall time for the whole run, including waiting on host calls. */
  wallMs: number;
  memoryBytes: number;
  stackBytes: number;
  /** Host calls (query, request) allowed in one run. */
  maxCalls: number;
  maxLogLines: number;
}

export const DEFAULT_LIMITS: SandboxLimits = {
  cpuMs: 250,
  wallMs: 30_000,
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 512 * 1024,
  maxCalls: 50,
  maxLogLines: 50,
};

export const MAX_CODE_BYTES = 64 * 1024;
const MAX_LOG_CHARS = 300;
const MAX_RESULT_CHARS = 4096;

/** Answers the guest's calls. Throwing rejects the guest's promise with the message. */
export type HostCall = (name: "query" | "request", argument: unknown) => Promise<unknown>;

export interface SandboxResult {
  ok: boolean;
  /** What the job's function returned, as JSON, cut to 4 KB. */
  result: unknown;
  error: string | null;
  logs: string[];
  cpuMs: number;
  ms: number;
}

let modulePromise: Promise<QuickJSWASMModule> | null = null;
const loadModule = () => (modulePromise ??= newQuickJSWASMModule());

/** Wraps the bridge so the job sees plain functions, then removes the bridge from view. */
const PRELUDE = `
const __call = globalThis.__wallport_call;
const __facts = JSON.parse(globalThis.__wallport_facts);
delete globalThis.__wallport_call;
delete globalThis.__wallport_facts;
const __send = (name, value) => __call(name, JSON.stringify(value === undefined ? null : value)).then(JSON.parse);
const __text = (args) => args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ");
globalThis.console = {
  log: (...args) => { __call("log", JSON.stringify(__text(args))); },
  warn: (...args) => { __call("log", JSON.stringify("warn: " + __text(args))); },
  error: (...args) => { __call("log", JSON.stringify("error: " + __text(args))); },
};
globalThis.__wallport_context = Object.freeze({
  ...__facts,
  query: (source, variables) => __send("query", { source, variables: variables || {} }),
  request: (options) => __send("request", options || {}),
  log: (...args) => console.log(...args),
});
`;

/** Checks that code compiles as a module, without running it. Returns the error, or null. */
export async function checkCode(code: string): Promise<string | null> {
  if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) return `Job code is larger than ${MAX_CODE_BYTES / 1024} KB`;
  if (!/\bexport\s+default\b/.test(code)) return "A job must `export default async function (wallport) { ... }`";
  const module = await loadModule();
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(DEFAULT_LIMITS.memoryBytes);
  const context = runtime.newContext();
  try {
    const result = context.evalCode(code, "job.js", { type: "module", compileOnly: true });
    if (result.error) {
      const error = context.dump(result.error);
      result.error.dispose();
      return `The job does not compile: ${describe(error)}`;
    }
    result.value.dispose();
    return null;
  } finally {
    context.dispose();
    runtime.dispose();
  }
}

/**
 * Runs `code`'s default export with a context object holding `facts` plus
 * query, request and log. Never throws: failures come back in the result.
 */
export async function runSandboxed(code: string, facts: Record<string, unknown>, host: HostCall, limits: SandboxLimits = DEFAULT_LIMITS): Promise<SandboxResult> {
  const started = Date.now();
  const logs: string[] = [];
  let cpu = 0;
  let sliceStart = 0;
  let calls = 0;
  let finished = false;
  const handles = new Set<{ alive: boolean; dispose(): void }>();
  const pending = new Set<QuickJSDeferredPromise>();
  const keep = <T extends { alive: boolean; dispose(): void }>(handle: T): T => {
    handles.add(handle);
    return handle;
  };

  const module = await loadModule();
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  runtime.setInterruptHandler(() => performance.now() - sliceStart + cpu > limits.cpuMs);
  const context = runtime.newContext();
  const slice = <T>(work: () => T): T => {
    sliceStart = performance.now();
    try {
      return work();
    } finally {
      cpu += performance.now() - sliceStart;
    }
  };
  const pump = () => {
    if (!finished) slice(() => runtime.executePendingJobs());
  };

  const done = (ok: boolean, result: unknown, error: string | null): SandboxResult => ({
    ok,
    result: ok ? capResult(result) : null,
    error,
    logs,
    cpuMs: Math.round(cpu),
    ms: Date.now() - started,
  });

  try {
    const bridge = keep(
      context.newFunction("call", (nameHandle, argumentHandle) => {
        const name = context.getString(nameHandle);
        const argumentText = context.getString(argumentHandle);
        if (name === "log") {
          if (logs.length < limits.maxLogLines) logs.push(String(JSON.parse(argumentText)).slice(0, MAX_LOG_CHARS));
          else if (logs.length === limits.maxLogLines) logs.push("(more lines were dropped)");
          return context.undefined;
        }
        const deferred = context.newPromise();
        pending.add(deferred);
        const settle = (fn: () => void) => {
          if (finished) return;
          pending.delete(deferred);
          fn();
          deferred.dispose();
          pump();
        };
        // Settled on a later tick, never before the guest has its promise handle back.
        const fail = (message: string) =>
          queueMicrotask(() =>
            settle(() => {
              const error = context.newError(message);
              deferred.reject(error);
              error.dispose();
            }),
          );
        if (name !== "query" && name !== "request") fail(`Unknown call ${name}`);
        else if (++calls > limits.maxCalls) fail(`A job may make at most ${limits.maxCalls} calls in one run`);
        else {
          host(name, JSON.parse(argumentText)).then(
            (value) =>
              settle(() => {
                const text = context.newString(JSON.stringify(value ?? null));
                deferred.resolve(text);
                text.dispose();
              }),
            (error) => fail(String(error instanceof Error ? error.message : error)),
          );
        }
        return deferred.handle;
      }),
    );
    context.setProp(context.global, "__wallport_call", bridge);
    const factsText = keep(context.newString(JSON.stringify(facts)));
    context.setProp(context.global, "__wallport_facts", factsText);
    keep(context.unwrapResult(slice(() => context.evalCode(PRELUDE, "wallport.js"))));

    const moduleHandle = keep(context.unwrapResult(slice(() => context.evalCode(code, "job.js", { type: "module" }))));
    const loaded = context.getPromiseState(moduleHandle);
    let exportsHandle: QuickJSHandle;
    if (loaded.type === "fulfilled" && loaded.notAPromise) exportsHandle = moduleHandle;
    else {
      const outcome = await settled(context, moduleHandle, pump, started, limits.wallMs);
      if (outcome.error) {
        keep(outcome.error);
        return done(false, null, describe(context.dump(outcome.error)));
      }
      exportsHandle = keep(outcome.value);
    }

    const job = keep(context.getProp(exportsHandle, "default"));
    if (context.typeof(job) !== "function") return done(false, null, "A job must `export default async function (wallport) { ... }`");
    const argument = keep(context.getProp(context.global, "__wallport_context"));
    const returned = keep(context.unwrapResult(slice(() => context.callFunction(job, context.undefined, argument))));
    const outcome = await settled(context, returned, pump, started, limits.wallMs);
    if (outcome.error) {
      keep(outcome.error);
      return done(false, null, describe(context.dump(outcome.error)));
    }
    keep(outcome.value);
    return done(true, context.dump(outcome.value), null);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // QuickJS errors arrive as dumped objects; keep just the message.
    return done(false, null, cpu >= limits.cpuMs ? `The job used more than ${limits.cpuMs} ms of CPU and was stopped` : describe(safeParse(message)));
  } finally {
    finished = true;
    for (const deferred of pending) deferred.dispose();
    for (const handle of handles) if (handle.alive) handle.dispose();
    try {
      context.dispose();
      runtime.dispose();
    } catch {
      // A runtime that cannot be torn down has left the module unusable: start a fresh one.
      modulePromise = null;
    }
  }
}

/** Waits for a guest promise, running the guest's queued work as host calls answer. */
async function settled(context: QuickJSContext, handle: QuickJSHandle, pump: () => void, started: number, wallMs: number) {
  for (;;) {
    pump();
    const state = context.getPromiseState(handle);
    if (state.type === "fulfilled") return { value: state.value, error: undefined } as const;
    if (state.type === "rejected") return { value: undefined, error: state.error } as const;
    if (Date.now() - started > wallMs) throw new Error(`The job did not finish within ${Math.round(wallMs / 1000)} s and was stopped`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function describe(error: unknown): string {
  if (error && typeof error === "object") {
    const { name, message } = error as { name?: string; message?: string };
    if (message === "interrupted") return "The job used too much CPU and was stopped";
    if (message) return `${name && name !== "Error" ? `${name}: ` : ""}${message}`.slice(0, 500);
  }
  return String(error).slice(0, 500);
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function capResult(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  return text.length <= MAX_RESULT_CHARS ? value : `${text.slice(0, MAX_RESULT_CHARS)}… (cut)`;
}
