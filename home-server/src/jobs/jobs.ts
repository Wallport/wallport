/**
 * An app's background jobs: JavaScript that runs on a cron schedule, or by
 * hand, inside the QuickJS sandbox. A job can query and change only its own
 * app's data, and it cannot take a screen: it asks the director, and each
 * display's schedule decides.
 *
 * Runs missed while Wallport was stopped are skipped, not caught up. A job
 * never runs twice at once.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AppHost } from "../apps/apps.js";
import { DirectorError, type Director, type RequestOutcome } from "../director/director.js";
import { PRIORITIES, type Priority } from "../director/rules.js";
import { RegistryError } from "../registry.js";
import { parseCron, nextRun, CronError } from "./cron.js";
import { checkCode, runSandboxed, DEFAULT_LIMITS, type SandboxLimits, type SandboxResult } from "./sandbox.js";

export const MAX_JOBS_PER_APP = 20;
export const MAX_JOBS = 200;
const KEEP_RUNS = 10;
const MAX_RUNNING = 4;

export class JobError extends RegistryError {}

export interface Job {
  id: string;
  appId: string;
  name: string;
  /** Five-field cron, or null for a job that runs only by hand. */
  when: string | null;
  code: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface JobRun extends SandboxResult {
  at: number;
  trigger: "schedule" | "hand";
}

interface Snapshot {
  jobs: Job[];
  runs: Record<string, JobRun[]>;
}

export interface JobHostOptions {
  file: string | null;
  apps: AppHost;
  director: Director;
  now?: () => number;
  /** How often to check for due jobs. 0 turns the timer off (tests call tick). */
  tickMs?: number;
  limits?: SandboxLimits;
}

export class JobHost {
  private readonly jobs = new Map<string, Job>();
  private readonly runs = new Map<string, JobRun[]>();
  private readonly due = new Map<string, number>();
  private readonly running = new Set<string>();
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout | null;
  private closed = false;

  constructor(private readonly options: JobHostOptions) {
    this.now = options.now ?? Date.now;
    const file = options.file;
    if (file && existsSync(file)) {
      const snapshot = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
      for (const job of snapshot.jobs) this.jobs.set(job.id, job);
      for (const [id, runs] of Object.entries(snapshot.runs)) this.runs.set(id, runs);
    }
    for (const job of this.jobs.values()) this.reschedule(job);
    const tickMs = options.tickMs ?? 1000;
    this.timer = tickMs > 0 ? setInterval(() => this.tick(), tickMs) : null;
    this.timer?.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    while (this.running.size) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  list(appId?: string): Job[] {
    return [...this.jobs.values()].filter((job) => !appId || job.appId === appId).sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  lastRuns(id: string): JobRun[] {
    return this.runs.get(id) ?? [];
  }

  nextRunAt(id: string): number | null {
    return this.due.get(id) ?? null;
  }

  async set(input: { appId: string; name: string; when: string | null; code: string; enabled?: boolean }, jobId?: string): Promise<Job> {
    if (!this.options.apps.get(input.appId)) throw new JobError(`No app with id ${input.appId}`);
    const existing = jobId ? this.jobs.get(jobId) : undefined;
    if (jobId && !existing) throw new JobError(`No job with id ${jobId}`);
    if (existing && existing.appId !== input.appId) throw new JobError("A job cannot move to another app");
    if (!existing) {
      if (this.jobs.size >= MAX_JOBS) throw new JobError(`There can be at most ${MAX_JOBS} jobs`);
      if (this.list(input.appId).length >= MAX_JOBS_PER_APP) throw new JobError(`An app can have at most ${MAX_JOBS_PER_APP} jobs`);
    }
    let when: string | null = null;
    if (input.when !== null && input.when.trim()) {
      try {
        when = parseCron(input.when).source;
      } catch (error) {
        if (error instanceof CronError) throw new JobError(error.message);
        throw error;
      }
    }
    const problem = await checkCode(input.code);
    if (problem) throw new JobError(problem);
    const now = this.now();
    const job: Job = {
      id: existing?.id ?? randomUUID(),
      appId: input.appId,
      name: input.name,
      when,
      code: input.code,
      enabled: input.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.jobs.set(job.id, job);
    this.reschedule(job);
    this.save();
    return job;
  }

  delete(id: string): void {
    if (!this.jobs.delete(id)) throw new JobError(`No job with id ${id}`);
    this.runs.delete(id);
    this.due.delete(id);
    this.save();
  }

  /** An app has gone: its jobs go with it. */
  deleteForApp(appId: string): void {
    for (const job of this.list(appId)) {
      this.jobs.delete(job.id);
      this.runs.delete(job.id);
      this.due.delete(job.id);
    }
    this.save();
  }

  /** Starts every job that is due. */
  tick(): void {
    if (this.closed) return;
    const now = this.now();
    for (const [id, at] of this.due) {
      if (at > now || this.running.size >= MAX_RUNNING) continue;
      const job = this.jobs.get(id);
      if (!job) continue;
      this.reschedule(job, now);
      if (!this.running.has(id)) void this.run(id, "schedule");
    }
  }

  /** Runs a job now and returns how it went. */
  async run(id: string, trigger: JobRun["trigger"] = "hand"): Promise<JobRun> {
    const job = this.jobs.get(id);
    if (!job) throw new JobError(`No job with id ${id}`);
    if (this.running.has(id)) throw new JobError("That job is already running");
    this.running.add(id);
    const at = this.now();
    try {
      const app = this.options.apps.get(job.appId);
      const date = new Date(at);
      const facts = {
        now: at,
        today: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
        job: { id: job.id, name: job.name },
        app: { id: job.appId, name: app?.name ?? null },
      };
      const result = await runSandboxed(job.code, facts, (name, argument) => this.answer(job, name, argument), this.options.limits ?? DEFAULT_LIMITS);
      const run: JobRun = { ...result, at, trigger };
      this.runs.set(id, [run, ...(this.runs.get(id) ?? [])].slice(0, KEEP_RUNS));
      if (this.jobs.has(id)) this.save();
      return run;
    } finally {
      this.running.delete(id);
    }
  }

  /** The guest's query and request calls. */
  private async answer(job: Job, name: "query" | "request", argument: unknown): Promise<unknown> {
    const app = this.options.apps.get(job.appId);
    if (!app) throw new Error("This job's app no longer exists");
    const given = (argument ?? {}) as Record<string, unknown>;
    if (name === "query") {
      if (typeof given.source !== "string") throw new Error("query(source, variables) needs a GraphQL string");
      const variables = given.variables && typeof given.variables === "object" ? (given.variables as Record<string, unknown>) : {};
      return this.options.apps.execute(job.appId, given.source, variables);
    }
    const strings = (value: unknown, label: string) => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`request: ${label} must be a list of strings`);
      return value as string[];
    };
    const priority = (given.priority ?? "nudge") as Priority;
    if (!PRIORITIES.includes(priority)) throw new Error(`request: priority is one of ${PRIORITIES.join(", ")}`);
    const minutes = given.minutes === undefined ? 5 : Number(given.minutes);
    try {
      const outcome: RequestOutcome = this.options.director.request({
        appId: job.appId,
        appName: app.name,
        jobId: job.id,
        pageId: typeof given.page_id === "string" ? given.page_id : undefined,
        displayIds: strings(given.displays, "displays"),
        tags: strings(given.tags, "tags"),
        priority,
        minutes,
        reason: typeof given.reason === "string" ? given.reason : job.name,
      });
      return {
        request_id: outcome.requestId,
        page_id: outcome.pageId,
        granted: outcome.granted.map((grant) => ({ display_id: grant.displayId, name: grant.name, until: new Date(grant.until).toISOString() })),
        refused: outcome.refused.map((refusal) => ({ display_id: refusal.displayId, name: refusal.name, reason: refusal.reason })),
      };
    } catch (error) {
      if (error instanceof DirectorError || error instanceof RegistryError) throw new Error(error.message);
      throw error;
    }
  }

  private reschedule(job: Job, after = this.now()): void {
    if (!job.enabled || !job.when) {
      this.due.delete(job.id);
      return;
    }
    const at = nextRun(parseCron(job.when), after);
    if (at === null) this.due.delete(job.id);
    else this.due.set(job.id, at);
  }

  private save(): void {
    const file = this.options.file;
    if (!file) return;
    const snapshot: Snapshot = { jobs: [...this.jobs.values()], runs: Object.fromEntries(this.runs) };
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    renameSync(temp, file);
  }
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}
