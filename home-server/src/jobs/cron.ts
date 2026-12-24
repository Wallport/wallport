/**
 * Five-field cron ("minute hour day-of-month month day-of-week") in the
 * server's local time. Fields take *, numbers, ranges (1-5), steps (* /15, 8-18/2),
 * lists (1,15) and, for days and months, names (mon, jan). As in classic cron,
 * when both day fields are restricted a day matching either one counts.
 */

export class CronError extends Error {}

export interface Cron {
  source: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function field(text: string, min: number, max: number, names: string[] | null, nameBase: number, label: string): Set<number> {
  const out = new Set<number>();
  const value = (part: string) => {
    const lower = part.toLowerCase();
    const named = names ? names.indexOf(lower) : -1;
    const number = named >= 0 ? named + nameBase : /^\d+$/.test(part) ? Number(part) : NaN;
    if (!(number >= min && number <= max)) throw new CronError(`"${part}" is not a valid ${label}`);
    return number;
  };
  for (const piece of text.split(",")) {
    const [range = "", stepText] = piece.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!(Number.isInteger(step) && step >= 1)) throw new CronError(`"${piece}" has a bad step in the ${label} field`);
    let low: number;
    let high: number;
    if (range === "*") [low, high] = [min, max];
    else if (range.includes("-")) {
      const [a = "", b = ""] = range.split("-");
      [low, high] = [value(a), value(b)];
      if (low > high) throw new CronError(`"${range}" runs backwards in the ${label} field`);
    } else {
      low = value(range);
      high = stepText === undefined ? low : max;
    }
    for (let n = low; n <= high; n += step) out.add(n);
  }
  return out;
}

export function parseCron(source: string): Cron {
  const parts = source.trim().split(/\s+/);
  if (parts.length !== 5) throw new CronError('A schedule has five fields: minute hour day-of-month month day-of-week, e.g. "0 19 * * *" for 7pm daily');
  const [m = "", h = "", dom = "", mon = "", dow = ""] = parts;
  const daysOfWeek = field(dow, 0, 7, DAYS, 0, "day of the week");
  if (daysOfWeek.has(7)) {
    daysOfWeek.delete(7);
    daysOfWeek.add(0);
  }
  return {
    source: parts.join(" "),
    minutes: field(m, 0, 59, null, 0, "minute"),
    hours: field(h, 0, 23, null, 0, "hour"),
    daysOfMonth: field(dom, 1, 31, null, 0, "day of the month"),
    months: field(mon, 1, 12, MONTHS, 1, "month"),
    daysOfWeek,
    domAny: dom === "*",
    dowAny: dow === "*",
  };
}

function dayMatches(cron: Cron, date: Date): boolean {
  if (!cron.months.has(date.getMonth() + 1)) return false;
  const dom = cron.daysOfMonth.has(date.getDate());
  const dow = cron.daysOfWeek.has(date.getDay());
  if (cron.domAny && cron.dowAny) return true;
  if (cron.domAny) return dow;
  if (cron.dowAny) return dom;
  return dom || dow;
}

/** The first time strictly after `after` that the schedule fires, or null if none within about 5 years. */
export function nextRun(cron: Cron, after: number): number | null {
  const start = new Date(after);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const hours = [...cron.hours].sort((a, b) => a - b);
  const minutes = [...cron.minutes].sort((a, b) => a - b);
  for (let dayOffset = 0; dayOffset < 366 * 5; dayOffset++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + dayOffset);
    if (!dayMatches(cron, day)) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).getTime();
        // A clock change can skip or repeat an hour; only a real future minute counts.
        if (candidate >= start.getTime() && new Date(candidate).getHours() === hour) return candidate;
      }
    }
  }
  return null;
}
