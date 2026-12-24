/**
 * The director decides what every display shows. Nothing else changes a
 * display's page: a person or the assistant pins a page, schedules rotate pages
 * and open time windows, and apps ask for screen time, which each display's
 * schedule may grant or refuse. The director weighs them in one order:
 *
 *   1. an app's request that the display's schedule let through (highest priority, then newest)
 *   2. a page pinned by hand (by a person or the assistant), until it expires or is released
 *   3. the display's schedule: an open time window
 *   4. the display's schedule: its rotation
 *   5. nothing: the idle screen
 *
 * Decisions depend only on the clock and this state, so they survive restarts.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { RegistryError, type Display, type Registry } from "../registry.js";
import {
  describeDays,
  isClock,
  rank,
  rotationAt,
  windowOpenUntil,
  type Priority,
  type Rotation,
  type TimeWindow,
} from "./rules.js";

export const MAX_SCHEDULES = 50;
export const MAX_ROTATION_ITEMS = 30;
export const MAX_WINDOWS = 20;
export const MAX_REQUEST_MINUTES = 60;
export const MAX_PIN_MINUTES = 7 * 24 * 60;
export const MAX_REQUESTS_PER_APP = 20;
const MIN_DWELL_SEC = 10;
const MAX_DWELL_SEC = 24 * 60 * 60;

export class DirectorError extends RegistryError {}

export interface Interrupts {
  /** Apps that may interrupt, and the highest priority each may use. */
  allow: { appId: string; upTo: Priority }[];
  /** During these hours only requests of at least `allowOnly` get through. */
  quiet: { from: string; to: string; allowOnly: Priority } | null;
}

export interface Schedule {
  id: string;
  name: string;
  displayIds: string[];
  tags: string[];
  rotation: Rotation | null;
  windows: TimeWindow[];
  interrupts: Interrupts;
  /** When the rotation started; every display in step counts from here. */
  anchor: number;
  updatedAt: number;
}

export interface Pin {
  /** null: the idle screen, on purpose. */
  pageId: string | null;
  until: number | null;
  at: number;
  by: "person" | "assistant";
}

export interface ScreenRequest {
  id: string;
  appId: string;
  appName: string;
  jobId: string | null;
  pageId: string;
  /** Only the displays that granted it. */
  displayIds: string[];
  priority: Priority;
  reason: string;
  at: number;
  until: number;
}

export type Source = "request" | "pin" | "window" | "rotation" | "none";

export interface Decision {
  pageId: string | null;
  source: Source;
  reason: string;
  until: number | null;
  scheduleId: string | null;
  requestId: string | null;
}

export interface Plan extends Decision {
  next: { pageId: string | null; source: Source; reason: string; at: number } | null;
}

export interface ScheduleInput {
  name: string;
  displayIds?: string[];
  tags?: string[];
  rotation?: { items: { pageId: string; weight?: number; dwellSec?: number }[]; dwellSec?: number; order?: Rotation["order"]; group?: Rotation["group"] } | null;
  windows?: TimeWindow[];
  interrupts?: { allow?: { appId: string; upTo: Priority }[]; quiet?: Interrupts["quiet"] };
}

export interface RequestInput {
  appId: string;
  appName: string;
  jobId: string | null;
  pageId?: string;
  displayIds?: string[];
  tags?: string[];
  priority: Priority;
  minutes: number;
  reason: string;
}

export interface RequestOutcome {
  requestId: string | null;
  pageId: string;
  granted: { displayId: string; name: string | null; until: number }[];
  refused: { displayId: string; name: string | null; reason: string }[];
}

interface Snapshot {
  schedules: Schedule[];
  pins: Record<string, Pin>;
  requests: ScreenRequest[];
}

export interface DirectorOptions {
  /** Where to keep schedules, pins and requests. `null` keeps them in memory. */
  file: string | null;
  now?: () => number;
  /** How often to look again for a rotation turn, a window or an expiry. 0 turns the timer off (tests call tick). */
  tickMs?: number;
  appExists?: (appId: string) => boolean;
}

export class Director {
  private readonly schedules = new Map<string, Schedule>();
  private readonly pins = new Map<string, Pin>();
  private readonly requests = new Map<string, ScreenRequest>();
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout | null;
  private readonly appExists: (appId: string) => boolean;

  constructor(
    private readonly registry: Registry,
    private readonly options: DirectorOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.appExists = options.appExists ?? (() => true);
    const file = options.file;
    if (file && existsSync(file)) {
      const snapshot = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
      for (const schedule of snapshot.schedules) this.schedules.set(schedule.id, schedule);
      for (const [displayId, pin] of Object.entries(snapshot.pins)) this.pins.set(displayId, pin);
      for (const request of snapshot.requests) this.requests.set(request.id, request);
    } else {
      // First start with a director: what displays already show stays, as pins.
      for (const display of registry.listDisplays()) {
        if (display.paired && display.pageId) this.pins.set(display.id, { pageId: display.pageId, until: null, at: this.now(), by: "person" });
      }
      this.save();
    }
    registry.on("pageDeleted", (pageId) => this.forgetPage(pageId));
    registry.on("removed", (displayId) => this.forgetDisplay(displayId));
    const tickMs = options.tickMs ?? 1000;
    this.timer = tickMs > 0 ? setInterval(() => this.tick(), tickMs) : null;
    this.timer?.unref();
    this.tick();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
  }

  // ---- deciding -------------------------------------------------------------

  /** Decides again for every display and changes those that differ. Call after anything changes. */
  tick(): void {
    const now = this.now();
    let pruned = false;
    for (const [displayId, pin] of this.pins) {
      if (pin.until !== null && pin.until <= now) {
        this.pins.delete(displayId);
        pruned = true;
      }
    }
    for (const [id, request] of this.requests) {
      if (request.until <= now) {
        this.requests.delete(id);
        pruned = true;
      }
    }
    if (pruned) this.save();
    for (const display of this.registry.listDisplays()) {
      if (!display.paired) continue;
      const decision = this.decide(display, now);
      if (decision.pageId !== display.pageId) this.registry.assign(display.id, decision.pageId);
    }
  }

  decide(display: Display, now = this.now()): Decision {
    const pageExists = (pageId: string | null) => pageId === null || this.registry.getPage(pageId) !== undefined;
    const pageName = (pageId: string) => this.registry.getPage(pageId)?.name ?? pageId;

    const requests = [...this.requests.values()]
      .filter((request) => request.until > now && request.displayIds.includes(display.id) && pageExists(request.pageId))
      .sort((a, b) => rank(b.priority) - rank(a.priority) || b.at - a.at);
    const request = requests[0];
    if (request) {
      return {
        pageId: request.pageId,
        source: "request",
        reason: `${request.appName} asked (${request.priority}): ${request.reason}`,
        until: request.until,
        scheduleId: null,
        requestId: request.id,
      };
    }

    const pin = this.pins.get(display.id);
    if (pin && (pin.until === null || pin.until > now) && pageExists(pin.pageId)) {
      return {
        pageId: pin.pageId,
        source: "pin",
        reason: `${pin.pageId ? `Shown` : `Cleared`} by ${pin.by === "person" ? "a person" : "the assistant"}${pin.until ? "" : " until someone resumes the schedule"}`,
        until: pin.until,
        scheduleId: null,
        requestId: null,
      };
    }

    const schedule = this.scheduleFor(display);
    if (schedule) {
      for (const window of schedule.windows) {
        const until = pageExists(window.pageId) ? windowOpenUntil(window, now) : null;
        if (until !== null) {
          return {
            pageId: window.pageId,
            source: "window",
            reason: `${schedule.name}: ${pageName(window.pageId)}, ${describeDays(window.days)} ${window.from}–${window.to}`,
            until,
            scheduleId: schedule.id,
            requestId: null,
          };
        }
      }
      if (schedule.rotation) {
        const rotation = { ...schedule.rotation, items: schedule.rotation.items.filter((item) => pageExists(item.pageId)) };
        const slot = rotationAt(rotation, schedule.id, schedule.anchor, this.offset(schedule, display, rotation), now);
        if (slot) {
          return {
            pageId: slot.pageId,
            source: "rotation",
            reason: `${schedule.name}: rotation, ${slot.position + 1} of ${slot.of}`,
            until: slot.until,
            scheduleId: schedule.id,
            requestId: null,
          };
        }
      }
    }
    return { pageId: null, source: "none", reason: "Nothing is scheduled or shown on this display", until: null, scheduleId: null, requestId: null };
  }

  /** What a display shows now, why, and what comes after. */
  plan(displayId: string): Plan {
    const display = this.registry.requirePairedDisplay(displayId);
    const now = this.now();
    const decision = this.decide(display, now);
    let next: Plan["next"] = null;
    if (decision.until !== null) {
      const after = this.decide(display, decision.until);
      next = { pageId: after.pageId, source: after.source, reason: after.reason, at: decision.until };
    }
    return { ...decision, next };
  }

  /** The schedule that applies to a display: one naming it outranks one naming its tag; then the newest. */
  scheduleFor(display: Display): Schedule | null {
    const all = [...this.schedules.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    return all.find((schedule) => schedule.displayIds.includes(display.id)) ?? all.find((schedule) => schedule.tags.some((tag) => display.tags.includes(tag))) ?? null;
  }

  /** The paired displays a schedule reaches, oldest first. */
  displaysOf(schedule: Schedule): Display[] {
    return this.registry.listDisplays().filter((display) => display.paired && this.scheduleFor(display)?.id === schedule.id);
  }

  private offset(schedule: Schedule, display: Display, rotation: Rotation): number {
    if (rotation.group !== "staggered") return 0;
    const displays = this.displaysOf(schedule);
    const index = displays.findIndex((candidate) => candidate.id === display.id);
    if (index <= 0) return 0;
    const cycleMs = rotation.items.reduce((sum, item) => sum + item.weight * (item.dwellSec ?? rotation.dwellSec) * 1000, 0);
    return Math.floor((cycleMs * index) / displays.length);
  }

  // ---- pins -----------------------------------------------------------------

  /** Shows a page (or the idle screen, with null) on a display by hand, for `minutes` or until released. */
  pin(displayId: string, pageId: string | null, options: { minutes?: number; by: Pin["by"] }): Plan {
    this.registry.requirePairedDisplay(displayId);
    if (pageId !== null && !this.registry.getPage(pageId)) throw new DirectorError(`No page with id ${pageId}`);
    if (options.minutes !== undefined && !(options.minutes >= 1 && options.minutes <= MAX_PIN_MINUTES)) {
      throw new DirectorError(`minutes must be between 1 and ${MAX_PIN_MINUTES}`);
    }
    const now = this.now();
    this.pins.set(displayId, { pageId, until: options.minutes ? now + options.minutes * 60_000 : null, at: now, by: options.by });
    this.changed();
    return this.plan(displayId);
  }

  /** Releases a display's pin, so its schedule (if any) decides again. */
  release(displayId: string): Plan {
    this.registry.requirePairedDisplay(displayId);
    this.pins.delete(displayId);
    this.changed();
    return this.plan(displayId);
  }

  getPin(displayId: string): Pin | null {
    return this.pins.get(displayId) ?? null;
  }

  // ---- schedules --------------------------------------------------------------

  listSchedules(): Schedule[] {
    return [...this.schedules.values()].sort((a, b) => a.updatedAt - b.updatedAt);
  }

  getSchedule(id: string): Schedule | undefined {
    return this.schedules.get(id);
  }

  setSchedule(input: ScheduleInput, scheduleId?: string): Schedule {
    const existing = scheduleId ? this.schedules.get(scheduleId) : undefined;
    if (scheduleId && !existing) throw new DirectorError(`No schedule with id ${scheduleId}`);
    if (!existing && this.schedules.size >= MAX_SCHEDULES) throw new DirectorError(`There can be at most ${MAX_SCHEDULES} schedules`);

    const displayIds = [...new Set(input.displayIds ?? [])];
    for (const id of displayIds) this.registry.requirePairedDisplay(id);
    const tags = [...new Set((input.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
    if (!displayIds.length && !tags.length) throw new DirectorError("A schedule needs display_ids or tags to apply to");

    const page = (pageId: string) => {
      if (!this.registry.getPage(pageId)) throw new DirectorError(`No page with id ${pageId}`);
      return pageId;
    };
    const dwell = (seconds: number | undefined, fallback: number) => {
      const value = seconds ?? fallback;
      if (!(Number.isInteger(value) && value >= MIN_DWELL_SEC && value <= MAX_DWELL_SEC)) {
        throw new DirectorError(`A dwell must be a whole number of seconds from ${MIN_DWELL_SEC} to ${MAX_DWELL_SEC}`);
      }
      return value;
    };

    let rotation: Rotation | null = null;
    if (input.rotation && input.rotation.items.length) {
      if (input.rotation.items.length > MAX_ROTATION_ITEMS) throw new DirectorError(`A rotation can have at most ${MAX_ROTATION_ITEMS} pages`);
      const dwellSec = dwell(input.rotation.dwellSec, 300);
      rotation = {
        dwellSec,
        order: input.rotation.order ?? "weighted",
        group: input.rotation.group ?? "in-step",
        items: input.rotation.items.map((item) => {
          const weight = item.weight ?? 1;
          if (!(Number.isInteger(weight) && weight >= 1 && weight <= 10)) throw new DirectorError("A weight must be a whole number from 1 to 10");
          return { pageId: page(item.pageId), weight, dwellSec: item.dwellSec === undefined ? null : dwell(item.dwellSec, dwellSec) };
        }),
      };
    }

    const windows = (input.windows ?? []).map((window) => {
      if (!isClock(window.from) || !isClock(window.to)) throw new DirectorError("Window times are HH:MM, 24-hour");
      if (window.from === window.to) throw new DirectorError("A window must not start and end at the same time");
      if (!window.days.length) throw new DirectorError("A window needs at least one day");
      return { days: [...new Set(window.days)].sort(), from: window.from, to: window.to, pageId: page(window.pageId) };
    });
    if (windows.length > MAX_WINDOWS) throw new DirectorError(`A schedule can have at most ${MAX_WINDOWS} windows`);

    const allow = (input.interrupts?.allow ?? []).map((entry) => {
      if (!this.appExists(entry.appId)) throw new DirectorError(`No app with id ${entry.appId}`);
      return { appId: entry.appId, upTo: entry.upTo };
    });
    const quiet = input.interrupts?.quiet ?? null;
    if (quiet && (!isClock(quiet.from) || !isClock(quiet.to) || quiet.from === quiet.to)) throw new DirectorError("Quiet hours are HH:MM to a different HH:MM");

    const now = this.now();
    const schedule: Schedule = {
      id: existing?.id ?? randomUUID(),
      name: input.name,
      displayIds,
      tags,
      rotation,
      windows,
      interrupts: { allow, quiet },
      // Starting again from the first page shows the change straight away.
      anchor: now,
      updatedAt: now,
    };
    this.schedules.set(schedule.id, schedule);
    this.changed();
    return schedule;
  }

  deleteSchedule(id: string): void {
    if (!this.schedules.delete(id)) throw new DirectorError(`No schedule with id ${id}`);
    this.changed();
  }

  // ---- requests ---------------------------------------------------------------

  /**
   * An app asks for screen time. Each display decides by its own schedule: the
   * schedule must allow the app at this priority, outside quiet hours unless
   * the priority clears them. Displays without a schedule refuse.
   */
  request(input: RequestInput): RequestOutcome {
    if (!(input.minutes >= 1 && input.minutes <= MAX_REQUEST_MINUTES)) {
      throw new DirectorError(`A request lasts 1 to ${MAX_REQUEST_MINUTES} minutes`);
    }
    const now = this.now();
    const active = [...this.requests.values()].filter((request) => request.appId === input.appId && request.until > now);
    if (active.length >= MAX_REQUESTS_PER_APP) throw new DirectorError(`This app already has ${MAX_REQUESTS_PER_APP} requests open`);

    let pageId = input.pageId;
    if (pageId) {
      if (this.registry.getPage(pageId)?.appId !== input.appId) throw new DirectorError("An app can only ask to show its own pages");
    } else {
      const own = this.registry.listPages().filter((page) => page.appId === input.appId);
      if (!own.length) throw new DirectorError("This app has no pages to show: publish one with its app_id first");
      pageId = own[own.length - 1]!.id;
    }

    const tags = (input.tags ?? []).map((tag) => tag.trim().toLowerCase());
    const targets = new Map<string, Display>();
    for (const id of input.displayIds ?? []) {
      const display = this.registry.getDisplay(id);
      if (display?.paired) targets.set(id, display);
      else throw new DirectorError(`No paired display with id ${id}`);
    }
    for (const display of this.registry.listDisplays()) {
      if (display.paired && display.tags.some((tag) => tags.includes(tag))) targets.set(display.id, display);
    }
    if (!targets.size) throw new DirectorError("No paired display matches those display ids or tags");

    const until = now + Math.round(input.minutes * 60_000);
    const outcome: RequestOutcome = { requestId: null, pageId, granted: [], refused: [] };
    for (const display of targets.values()) {
      const refusal = this.refusal(display, input.appId, input.priority, now);
      if (refusal) outcome.refused.push({ displayId: display.id, name: display.name, reason: refusal });
      else outcome.granted.push({ displayId: display.id, name: display.name, until });
    }
    if (outcome.granted.length) {
      const request: ScreenRequest = {
        id: randomUUID(),
        appId: input.appId,
        appName: input.appName,
        jobId: input.jobId,
        pageId,
        displayIds: outcome.granted.map((grant) => grant.displayId),
        priority: input.priority,
        reason: input.reason.slice(0, 200),
        at: now,
        until,
      };
      this.requests.set(request.id, request);
      outcome.requestId = request.id;
      this.changed();
    }
    return outcome;
  }

  private refusal(display: Display, appId: string, priority: Priority, now: number): string | null {
    const schedule = this.scheduleFor(display);
    if (!schedule) return "This display has no schedule, so no app may interrupt it";
    const allowed = schedule.interrupts.allow.find((entry) => entry.appId === appId);
    if (!allowed) return `Schedule "${schedule.name}" does not let this app interrupt`;
    if (rank(priority) > rank(allowed.upTo)) return `Schedule "${schedule.name}" lets this app interrupt only up to ${allowed.upTo}`;
    const quiet = schedule.interrupts.quiet;
    if (quiet && rank(priority) < rank(quiet.allowOnly)) {
      const until = windowOpenUntil({ days: [0, 1, 2, 3, 4, 5, 6], from: quiet.from, to: quiet.to }, now);
      if (until !== null) return `Quiet hours until ${quiet.to}: only ${quiet.allowOnly} requests get through`;
    }
    return null;
  }

  listRequests(): ScreenRequest[] {
    const now = this.now();
    return [...this.requests.values()].filter((request) => request.until > now).sort((a, b) => a.at - b.at);
  }

  cancelRequest(id: string): void {
    if (!this.requests.delete(id)) throw new DirectorError(`No open request with id ${id}`);
    this.changed();
  }

  /** An app has gone: its requests end and schedules stop naming it. */
  forgetApp(appId: string): void {
    for (const [id, request] of this.requests) if (request.appId === appId) this.requests.delete(id);
    for (const schedule of this.schedules.values()) {
      schedule.interrupts.allow = schedule.interrupts.allow.filter((entry) => entry.appId !== appId);
    }
    this.changed();
  }

  // ---- housekeeping -------------------------------------------------------------

  private forgetPage(pageId: string): void {
    for (const [displayId, pin] of this.pins) if (pin.pageId === pageId) this.pins.delete(displayId);
    for (const [id, request] of this.requests) if (request.pageId === pageId) this.requests.delete(id);
    for (const schedule of this.schedules.values()) {
      if (schedule.rotation) {
        schedule.rotation.items = schedule.rotation.items.filter((item) => item.pageId !== pageId);
        if (!schedule.rotation.items.length) schedule.rotation = null;
      }
      schedule.windows = schedule.windows.filter((window) => window.pageId !== pageId);
    }
    this.changed();
  }

  private forgetDisplay(displayId: string): void {
    this.pins.delete(displayId);
    for (const request of this.requests.values()) request.displayIds = request.displayIds.filter((id) => id !== displayId);
    for (const schedule of this.schedules.values()) schedule.displayIds = schedule.displayIds.filter((id) => id !== displayId);
    this.save();
  }

  private changed(): void {
    this.save();
    this.tick();
  }

  private save(): void {
    const file = this.options.file;
    if (!file) return;
    const snapshot: Snapshot = {
      schedules: [...this.schedules.values()],
      pins: Object.fromEntries(this.pins),
      requests: [...this.requests.values()],
    };
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    renameSync(temp, file);
  }
}
