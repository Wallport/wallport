/**
 * The director's rules as pure functions of a clock: which item of a rotation
 * is up, whether a time window is open, and how priorities compare. Nothing
 * here keeps state, so the same time always gives the same answer, before and
 * after a restart.
 *
 * Times of day use the server's local time zone (set TZ to change it).
 */

export const PRIORITIES = ["ambient", "nudge", "urgent"] as const;
export type Priority = (typeof PRIORITIES)[number];

export function rank(priority: Priority): number {
  return PRIORITIES.indexOf(priority);
}

export interface RotationItem {
  pageId: string;
  /** How often it comes up relative to the others, 1 to 10. */
  weight: number;
  /** Overrides the rotation's dwell for this item. */
  dwellSec: number | null;
}

export interface Rotation {
  items: RotationItem[];
  dwellSec: number;
  /** "weighted": a fixed order with heavier items spread out. "shuffle": a new order every cycle. */
  order: "weighted" | "shuffle";
  /** "in-step": every display shows the same item. "staggered": displays are spread across the cycle. */
  group: "in-step" | "staggered";
}

export interface TimeWindow {
  /** 0 = Sunday ... 6 = Saturday. A window that crosses midnight belongs to the day it starts. */
  days: number[];
  from: string;
  to: string;
  pageId: string;
}

/**
 * The order of a weighted rotation, spread so the same item comes up twice
 * running as rarely as the weights allow, also where one cycle runs into the
 * next: weights 2, 1, 1 give a, b, a, c. Turns are sorted heaviest first and
 * dealt into every other position, then the gaps. Equal weights keep the
 * list order.
 */
export function weightedOrder(weights: number[]): number[] {
  if (weights.every((weight) => weight === weights[0])) {
    return Array.from({ length: weights[0] ?? 0 }, () => weights.map((_, item) => item)).flat();
  }
  const turns = weights
    .map((weight, item) => ({ weight, item }))
    .sort((a, b) => b.weight - a.weight || a.item - b.item)
    .flatMap(({ weight, item }) => Array.from({ length: weight }, () => item));
  const positions = [...Array.from({ length: Math.ceil(turns.length / 2) }, (_, i) => i * 2), ...Array.from({ length: Math.floor(turns.length / 2) }, (_, i) => i * 2 + 1)];
  const order = new Array<number>(turns.length);
  turns.forEach((item, index) => (order[positions[index]!] = item));
  return order;
}

function seeded(seed: number): () => number {
  // mulberry32
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashText(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

export interface RotationSlot {
  pageId: string;
  /** Position in the cycle, from 0, and the cycle's length, for "2 of 4". */
  position: number;
  of: number;
  /** When this item's turn ends. */
  until: number;
}

/**
 * The rotation item that is up at `now`. `anchor` is when the rotation
 * started; `offsetMs` shifts this display along the cycle (for staggered
 * groups). Returns null when no item is left.
 */
export function rotationAt(rotation: Rotation, seedKey: string, anchor: number, offsetMs: number, now: number): RotationSlot | null {
  const items = rotation.items;
  if (items.length === 0) return null;
  const base = weightedOrder(items.map((item) => item.weight));
  const dwellMs = (index: number) => (items[index]!.dwellSec ?? rotation.dwellSec) * 1000;
  const cycleMs = base.reduce((sum, index) => sum + dwellMs(index), 0);
  const elapsed = now - anchor + offsetMs;
  const cycle = Math.floor(elapsed / cycleMs);
  let into = elapsed - cycle * cycleMs;

  let order = base;
  if (rotation.order === "shuffle") {
    const random = seeded(hashText(seedKey) ^ cycle);
    order = [...base];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
  }
  for (let position = 0; position < order.length; position++) {
    const index = order[position]!;
    const length = dwellMs(index);
    if (into < length) return { pageId: items[index]!.pageId, position, of: order.length, until: now + (length - into) };
    into -= length;
  }
  return null; // not reached
}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isClock(text: string): boolean {
  return CLOCK.test(text);
}

function minutesOf(clock: string): number {
  const [, hours, minutes] = CLOCK.exec(clock)!;
  return Number(hours) * 60 + Number(minutes);
}

function at(day: Date, clock: string): number {
  const minutes = minutesOf(clock);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60).getTime();
}

/** When the window that is open at `now` closes, or null if it is not open. */
export function windowOpenUntil(window: { days: number[]; from: string; to: string }, now: number): number | null {
  const date = new Date(now);
  const today = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const from = minutesOf(window.from);
  const to = minutesOf(window.to);
  const minute = date.getHours() * 60 + date.getMinutes();
  if (from < to) {
    return window.days.includes(today.getDay()) && minute >= from && minute < to ? at(today, window.to) : null;
  }
  // Crosses midnight: open from `from` today until `to` tomorrow, or still open from yesterday.
  if (window.days.includes(today.getDay()) && minute >= from) {
    return at(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1), window.to);
  }
  if (window.days.includes(yesterday.getDay()) && minute < to) return at(today, window.to);
  return null;
}

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** "every", "weekdays", "weekends", or day names such as "mon", "tue". */
export function parseDays(days: string[]): number[] {
  const out = new Set<number>();
  for (const raw of days) {
    const day = raw.trim().toLowerCase().slice(0, 3);
    if (raw.trim().toLowerCase() === "every" || day === "eve" || day === "all") [0, 1, 2, 3, 4, 5, 6].forEach((d) => out.add(d));
    else if (raw.trim().toLowerCase() === "weekdays") [1, 2, 3, 4, 5].forEach((d) => out.add(d));
    else if (raw.trim().toLowerCase() === "weekends") [0, 6].forEach((d) => out.add(d));
    else if (DAY_NAMES.includes(day)) out.add(DAY_NAMES.indexOf(day));
    else throw new Error(`"${raw}" is not a day: use mon, tue, wed, thu, fri, sat, sun, weekdays, weekends or every`);
  }
  return [...out].sort();
}

export function describeDays(days: number[]): string {
  const key = [...days].sort().join(",");
  if (key === "0,1,2,3,4,5,6") return "every day";
  if (key === "1,2,3,4,5") return "weekdays";
  if (key === "0,6") return "weekends";
  return days.map((day) => DAY_NAMES[day]).join(", ");
}
