import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Director } from "../src/director/director.js";
import { parseDays, weightedOrder, windowOpenUntil } from "../src/director/rules.js";
import { Registry } from "../src/registry.js";

// Friday 11 December 2026, 10:00 local time.
const FRIDAY_10AM = new Date(2026, 11, 11, 10, 0).getTime();
const MIN = 60_000;

let clock = FRIDAY_10AM;
const directors: Director[] = [];
const folders: string[] = [];

afterEach(() => {
  for (const director of directors.splice(0)) director.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  clock = FRIDAY_10AM;
});

function setup(file: string | null = null, registry = new Registry(null)) {
  const director = new Director(registry, { file, now: () => clock, tickMs: 0 });
  directors.push(director);
  const display = (name: string, tags: string[] = []) => {
    const { display } = registry.registerDisplay({ viewport: { width: 800, height: 1280, dpr: 1 }, userAgent: null });
    registry.pair(display.pairingCode!, { name });
    registry.configure(display.id, { tags });
    return display.id;
  };
  const page = (name: string, appId: string | null = null) => registry.publishPage({ name, html: `<p>${name}</p>`, appId }).id;
  const showing = (displayId: string) => registry.getPage(registry.getDisplay(displayId)!.pageId ?? "")?.name ?? null;
  const at = (ms: number) => {
    clock = ms;
    director.tick();
  };
  return { registry, director, display, page, showing, at };
}

describe("rules", () => {
  it("spreads heavier items through the cycle instead of bunching them", () => {
    expect(weightedOrder([2, 1, 1])).toEqual([0, 1, 0, 2]);
    expect(weightedOrder([1, 1, 1])).toEqual([0, 1, 2]);
    expect(weightedOrder([3, 1])).toEqual([0, 0, 0, 1]);
    expect(weightedOrder([2, 1])).toEqual([0, 1, 0]);
    expect(weightedOrder([2, 2, 1])).toEqual([0, 1, 0, 2, 1]);
    // Never the same item twice running, where the weights allow it, including across the wrap.
    for (const weights of [[2, 1, 1], [2, 2, 1], [3, 2, 1], [2, 1, 1, 1]]) {
      const order = weightedOrder(weights);
      for (let i = 0; i < order.length; i++) expect(order[i]).not.toBe(order[(i + 1) % order.length]);
    }
  });

  it("reads day names and groups", () => {
    expect(parseDays(["weekdays"])).toEqual([1, 2, 3, 4, 5]);
    expect(parseDays(["sat", "Sunday"])).toEqual([0, 6]);
    expect(parseDays(["every"])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(() => parseDays(["someday"])).toThrow(/not a day/);
  });

  it("opens a window past midnight on the day it starts, and closes it the next morning", () => {
    const night = { days: [5], from: "21:30", to: "06:30" }; // Friday night
    expect(windowOpenUntil(night, new Date(2026, 11, 11, 21, 0).getTime())).toBeNull();
    expect(windowOpenUntil(night, new Date(2026, 11, 11, 23, 0).getTime())).toBe(new Date(2026, 11, 12, 6, 30).getTime());
    expect(windowOpenUntil(night, new Date(2026, 11, 12, 6, 0).getTime())).toBe(new Date(2026, 11, 12, 6, 30).getTime());
    // Saturday night is not in the window's days.
    expect(windowOpenUntil(night, new Date(2026, 11, 12, 23, 0).getTime())).toBeNull();
    expect(windowOpenUntil(night, new Date(2026, 11, 13, 1, 0).getTime())).toBeNull();
  });
});

describe("the director", () => {
  it("rotates several defaults in a fixed, weighted order, every display in step", () => {
    const { director, display, page, showing, at } = setup();
    const left = display("Kitchen left", ["kitchen"]);
    const right = display("Kitchen right", ["kitchen"]);
    const chores = page("Chores");
    const calendar = page("Calendar");
    const photos = page("Photos");
    director.setSchedule({
      name: "Kitchen",
      tags: ["kitchen"],
      rotation: { items: [{ pageId: chores, weight: 2 }, { pageId: calendar }, { pageId: photos }], dwellSec: 300 },
    });

    const seen: (string | null)[] = [];
    for (let slot = 0; slot < 8; slot++) {
      at(FRIDAY_10AM + slot * 5 * MIN + 1000);
      seen.push(showing(left));
      expect(showing(right)).toBe(showing(left));
    }
    expect(seen).toEqual(["Chores", "Calendar", "Chores", "Photos", "Chores", "Calendar", "Chores", "Photos"]);

    at(FRIDAY_10AM + 1000);
    const plan = director.plan(left);
    expect(plan).toMatchObject({ source: "rotation", reason: "Kitchen: rotation, 1 of 4", until: FRIDAY_10AM + 5 * MIN, next: { pageId: calendar, source: "rotation" } });
  });

  it("staggers displays across the cycle when asked", () => {
    const { director, display, page, showing, at } = setup();
    const a = display("A", ["hall"]);
    const b = display("B", ["hall"]);
    director.setSchedule({ name: "Hall", tags: ["hall"], rotation: { items: [{ pageId: page("One") }, { pageId: page("Two") }], dwellSec: 60, group: "staggered" } });
    at(FRIDAY_10AM + 1000);
    expect([showing(a), showing(b)]).toEqual(["One", "Two"]);
    at(FRIDAY_10AM + MIN + 1000);
    expect([showing(a), showing(b)]).toEqual(["Two", "One"]);
  });

  it("lets an open time window win over the rotation, then hands back", () => {
    const { director, display, page, showing, at } = setup();
    const kitchen = display("Kitchen");
    const breakfast = page("Breakfast");
    director.setSchedule({
      name: "Kitchen",
      displayIds: [kitchen],
      rotation: { items: [{ pageId: page("Chores") }], dwellSec: 300 },
      windows: [{ days: parseDays(["weekdays"]), from: "06:30", to: "08:30", pageId: breakfast }],
    });
    at(new Date(2026, 11, 11, 7, 0).getTime()); // Friday
    expect(showing(kitchen)).toBe("Breakfast");
    expect(director.plan(kitchen)).toMatchObject({ source: "window", reason: "Kitchen: Breakfast, weekdays 06:30–08:30", next: { source: "rotation" } });
    at(new Date(2026, 11, 11, 8, 30).getTime());
    expect(showing(kitchen)).toBe("Chores");
    at(new Date(2026, 11, 12, 7, 0).getTime()); // Saturday
    expect(showing(kitchen)).toBe("Chores");
  });

  it("keeps a page shown by hand over the schedule until it expires or is released", () => {
    const { director, display, page, showing, at } = setup();
    const kitchen = display("Kitchen");
    const timer = page("Timer");
    director.setSchedule({ name: "Kitchen", displayIds: [kitchen], rotation: { items: [{ pageId: page("Chores") }], dwellSec: 300 } });
    expect(showing(kitchen)).toBe("Chores");

    director.pin(kitchen, timer, { minutes: 10, by: "assistant" });
    expect(showing(kitchen)).toBe("Timer");
    expect(director.plan(kitchen)).toMatchObject({ source: "pin", until: clock + 10 * MIN, next: { pageId: expect.any(String), source: "rotation" } });
    at(clock + 10 * MIN);
    expect(showing(kitchen)).toBe("Chores");
    expect(director.getPin(kitchen)).toBeNull();

    director.pin(kitchen, null, { by: "person" });
    expect(showing(kitchen)).toBeNull();
    at(clock + 24 * 60 * MIN);
    expect(showing(kitchen)).toBeNull();
    director.release(kitchen);
    expect(showing(kitchen)).toBe("Chores");
  });

  it("grants an app's request only where the display's schedule allows it, and only up to its priority", () => {
    const { director, display, page, showing, at } = setup();
    const kitchen = display("Kitchen", ["kitchen"]);
    const hall = display("Hall", ["hall"]);
    const loose = display("Spare", ["kitchen"]);
    const chores = page("Chores", "app-chores");
    const doorbell = page("Someone at the door", "app-doorbell");
    director.setSchedule({
      name: "Kitchen",
      displayIds: [kitchen],
      rotation: { items: [{ pageId: page("Photos") }], dwellSec: 300 },
      interrupts: { allow: [{ appId: "app-chores", upTo: "nudge" }, { appId: "app-doorbell", upTo: "urgent" }], quiet: { from: "21:30", to: "06:30", allowOnly: "urgent" } },
    });
    director.setSchedule({ name: "Hall", displayIds: [hall], rotation: { items: [{ pageId: page("Clock") }], dwellSec: 300 } });

    const asked = director.request({ appId: "app-chores", appName: "Chores", jobId: null, tags: ["kitchen", "hall"], priority: "nudge", minutes: 15, reason: "3 chores left" });
    expect(asked.granted.map((g) => g.displayId)).toEqual([kitchen]);
    expect(asked.refused).toEqual(
      expect.arrayContaining([
        { displayId: hall, name: "Hall", reason: expect.stringMatching(/does not let this app interrupt/) },
        { displayId: loose, name: "Spare", reason: expect.stringMatching(/no schedule/) },
      ]),
    );
    expect(asked.pageId).toBe(chores);
    expect(showing(kitchen)).toBe("Chores");
    expect(director.plan(kitchen)).toMatchObject({ source: "request", reason: "Chores asked (nudge): 3 chores left" });

    // Too high a priority for this app.
    const urgent = director.request({ appId: "app-chores", appName: "Chores", jobId: null, displayIds: [kitchen], priority: "urgent", minutes: 5, reason: "now!" });
    expect(urgent.granted).toEqual([]);
    expect(urgent.refused[0]!.reason).toMatch(/only up to nudge/);

    // A higher priority wins while both are open; when it ends the lower one is back.
    director.request({ appId: "app-doorbell", appName: "Doorbell", jobId: null, displayIds: [kitchen], priority: "urgent", minutes: 1, reason: "ding" });
    expect(showing(kitchen)).toBe("Someone at the door");
    at(clock + MIN);
    expect(showing(kitchen)).toBe("Chores");
    at(clock + 15 * MIN);
    expect(showing(kitchen)).toBe("Photos");

    // An app shows only its own pages.
    expect(() => director.request({ appId: "app-chores", appName: "Chores", jobId: null, pageId: doorbell, displayIds: [kitchen], priority: "nudge", minutes: 5, reason: "x" })).toThrow(/own pages/);

    // Quiet hours: a nudge is refused, urgent gets through.
    at(new Date(2026, 11, 11, 22, 0).getTime());
    expect(director.request({ appId: "app-chores", appName: "Chores", jobId: null, displayIds: [kitchen], priority: "nudge", minutes: 5, reason: "late" }).refused[0]!.reason).toMatch(/Quiet hours until 06:30/);
    expect(director.request({ appId: "app-doorbell", appName: "Doorbell", jobId: null, displayIds: [kitchen], priority: "urgent", minutes: 5, reason: "late ding" }).granted).toHaveLength(1);
  });

  it("an app's request interrupts a page shown by hand, which comes back afterwards", () => {
    const { director, display, page, showing, at } = setup();
    const kitchen = display("Kitchen");
    page("Bell", "bell");
    director.setSchedule({ name: "K", displayIds: [kitchen], rotation: { items: [{ pageId: page("Photos") }], dwellSec: 300 }, interrupts: { allow: [{ appId: "bell", upTo: "urgent" }] } });
    director.pin(kitchen, page("Recipe"), { by: "person" });
    director.request({ appId: "bell", appName: "Bell", jobId: null, displayIds: [kitchen], priority: "urgent", minutes: 2, reason: "ding" });
    expect(showing(kitchen)).toBe("Bell");
    at(clock + 2 * MIN);
    expect(showing(kitchen)).toBe("Recipe");
  });

  it("drops a deleted page from rotations, windows and pins, and keeps going", () => {
    const { registry, director, display, page, showing } = setup();
    const kitchen = display("Kitchen");
    const a = page("A");
    const b = page("B");
    director.setSchedule({ name: "K", displayIds: [kitchen], rotation: { items: [{ pageId: a }, { pageId: b }], dwellSec: 60 } });
    expect(showing(kitchen)).toBe("A");
    registry.deletePage(a);
    expect(showing(kitchen)).toBe("B");
    expect(director.listSchedules()[0]!.rotation!.items.map((item) => item.pageId)).toEqual([b]);
    director.pin(kitchen, b, { by: "person" });
    registry.deletePage(b);
    expect(director.getPin(kitchen)).toBeNull();
    expect(director.listSchedules()[0]!.rotation).toBeNull();
    expect(showing(kitchen)).toBeNull();
  });

  it("changes a display only when its page actually changes", () => {
    const { registry, director, display, page, at } = setup();
    const kitchen = display("Kitchen");
    director.setSchedule({ name: "K", displayIds: [kitchen], rotation: { items: [{ pageId: page("A") }, { pageId: page("B") }], dwellSec: 60 } });
    let pushes = 0;
    registry.on("display", () => pushes++);
    for (let second = 1; second < 60; second++) at(FRIDAY_10AM + second * 1000);
    expect(pushes).toBe(0);
    at(FRIDAY_10AM + 60_000);
    expect(pushes).toBe(1);
  });

  it("checks schedules before saving them", () => {
    const { director, display, page } = setup();
    const kitchen = display("Kitchen");
    const a = page("A");
    expect(() => director.setSchedule({ name: "x" })).toThrow(/display_ids or tags/);
    expect(() => director.setSchedule({ name: "x", displayIds: ["nope"] })).toThrow(/No display/);
    expect(() => director.setSchedule({ name: "x", displayIds: [kitchen], rotation: { items: [{ pageId: "nope" }] } })).toThrow(/No page/);
    expect(() => director.setSchedule({ name: "x", displayIds: [kitchen], rotation: { items: [{ pageId: a }], dwellSec: 2 } })).toThrow(/dwell/);
    expect(() => director.setSchedule({ name: "x", displayIds: [kitchen], rotation: { items: [{ pageId: a, weight: 11 }] } })).toThrow(/weight/);
    expect(() => director.setSchedule({ name: "x", displayIds: [kitchen], windows: [{ days: [1], from: "7:00", to: "08:00", pageId: a }] })).toThrow(/HH:MM/);
    expect(() => director.request({ appId: "x", appName: "x", jobId: null, displayIds: [kitchen], priority: "nudge", minutes: 61, reason: "" })).toThrow(/1 to 60 minutes/);
  });

  it("keeps schedules, pins and requests across a restart, and keeps what displays showed before it existed", () => {
    const folder = mkdtempSync(join(tmpdir(), "wallport-director-"));
    folders.push(folder);
    const registryFile = join(folder, "registry.json");
    const directorFile = join(folder, "director.json");

    // A display already showing a page before there was a director.
    const before = new Registry(registryFile);
    const { display } = before.registerDisplay({ viewport: null, userAgent: null });
    before.pair(display.pairingCode!, { name: "Old" });
    const page = before.publishPage({ name: "Old page", html: "<p>old</p>" });
    before.assign(display.id, page.id);

    const first = setup(directorFile, new Registry(registryFile));
    expect(first.showing(display.id)).toBe("Old page");
    expect(first.director.getPin(display.id)).toMatchObject({ pageId: page.id, until: null });
    const tv = first.display("TV", ["tv"]);
    first.director.setSchedule({ name: "TV", tags: ["tv"], rotation: { items: [{ pageId: first.page("One") }, { pageId: first.page("Two") }], dwellSec: 60 } });
    first.at(FRIDAY_10AM + 61_000);
    expect(first.showing(tv)).toBe("Two");
    first.director.close();

    const second = setup(directorFile, new Registry(registryFile));
    expect(second.showing(tv)).toBe("Two");
    expect(second.showing(display.id)).toBe("Old page");
    expect(second.director.listSchedules().map((schedule) => schedule.name)).toEqual(["TV"]);
  });
});
