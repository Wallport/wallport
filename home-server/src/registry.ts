/**
 * What Wallport knows about displays and pages, kept in one JSON file.
 *
 * A display registers itself, shows a pairing code, and becomes usable once
 * someone who can read that code off the wall pairs it. Its token is stored
 * only as a hash.
 */
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Rotation = 0 | 90 | 180 | 270;
export const ROTATIONS: readonly Rotation[] = [0, 90, 180, 270];

export interface Viewport {
  width: number;
  height: number;
  dpr: number;
}

export interface Display {
  id: string;
  name: string | null;
  tokenHash: string;
  paired: boolean;
  pairingCode: string | null;
  pairingExpires: number | null;
  rotation: Rotation;
  /** The screen as the browser reports it, before Wallport's rotation. */
  viewport: Viewport | null;
  userAgent: string | null;
  /**
   * The page on screen, as the director decided it. Only the director changes
   * this (through assign), so every reason a display changes goes through one place.
   */
  pageId: string | null;
  /** Groups such as "kitchen" that schedules and requests can name instead of display ids. */
  tags: string[];
  createdAt: number;
  lastSeen: number;
}

export interface Page {
  id: string;
  name: string;
  version: number;
  html: string;
  updatedAt: number;
  /** The app whose data the page reads and writes through wallport.query and wallport.live. */
  appId?: string | null;
}

export class RegistryError extends Error {}

/** No 0/O, 1/I/L: the code is read off a wall and typed or spoken. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;
const CODE_TTL_MS = 10 * 60_000;
const MAX_UNPAIRED = 50;
const UNPAIRED_KEEP_MS = 24 * 60 * 60_000;
const MAX_FAILED_PAIRINGS_PER_MINUTE = 10;
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TAGS = 10;
const TAG = /^[a-z0-9][a-z0-9-]{0,29}$/;

/** Lower-cases and checks tags: letters, digits and hyphens, up to 30 characters, at most 10. */
export function normaliseTags(tags: string[]): string[] {
  const clean = [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
  for (const tag of clean) if (!TAG.test(tag)) throw new RegistryError(`"${tag}" is not a tag: use letters, digits and hyphens, up to 30 characters`);
  if (clean.length > MAX_TAGS) throw new RegistryError(`A display can have at most ${MAX_TAGS} tags`);
  return clean;
}

interface Snapshot {
  displays: Display[];
  pages: Page[];
}

export class Registry extends EventEmitter<{ display: [displayId: string]; removed: [displayId: string]; pageDeleted: [pageId: string] }> {
  private displays = new Map<string, Display>();
  private pages = new Map<string, Page>();
  private failedPairings: number[] = [];

  constructor(private readonly file: string | null) {
    super();
    if (file && existsSync(file)) {
      const snapshot = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
      for (const display of snapshot.displays) this.displays.set(display.id, { ...display, tags: display.tags ?? [] });
      for (const page of snapshot.pages) this.pages.set(page.id, page);
    }
  }

  // ---- displays -----------------------------------------------------------

  /** A new, unpaired display. The token is returned once and never stored. */
  registerDisplay(info: { viewport: Viewport | null; userAgent: string | null }): { display: Display; token: string } {
    this.pruneUnpaired();
    const unpaired = [...this.displays.values()].filter((display) => !display.paired);
    if (unpaired.length >= MAX_UNPAIRED) throw new RegistryError("Too many displays are waiting to be paired");

    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const display: Display = {
      id: randomUUID(),
      name: null,
      tokenHash: hashToken(token),
      paired: false,
      pairingCode: this.newCode(),
      pairingExpires: now + CODE_TTL_MS,
      rotation: 0,
      viewport: info.viewport,
      userAgent: info.userAgent,
      pageId: null,
      tags: [],
      createdAt: now,
      lastSeen: now,
    };
    this.displays.set(display.id, display);
    this.save();
    return { display, token };
  }

  authenticate(id: string, token: string): Display | null {
    const display = this.displays.get(id);
    if (!display) return null;
    const given = Buffer.from(hashToken(token), "hex");
    const stored = Buffer.from(display.tokenHash, "hex");
    return given.length === stored.length && timingSafeEqual(given, stored) ? display : null;
  }

  getDisplay(id: string): Display | undefined {
    return this.displays.get(id);
  }

  listDisplays(): Display[] {
    return [...this.displays.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Gives an unpaired display a fresh code once its old one has expired. */
  refreshCode(id: string): void {
    const display = this.displays.get(id);
    if (!display || display.paired) return;
    if (display.pairingExpires !== null && display.pairingExpires > Date.now()) return;
    display.pairingCode = this.newCode();
    display.pairingExpires = Date.now() + CODE_TTL_MS;
    this.changed(display);
  }

  seen(id: string, info: { viewport: Viewport | null; userAgent?: string | null }): void {
    const display = this.displays.get(id);
    if (!display) return;
    display.lastSeen = Date.now();
    const before = JSON.stringify([display.viewport, display.userAgent]);
    if (info.viewport) display.viewport = info.viewport;
    if (info.userAgent) display.userAgent = info.userAgent;
    // Heartbeats arrive every few seconds; only write the file when something changed.
    if (JSON.stringify([display.viewport, display.userAgent]) !== before) this.save();
  }

  pair(code: string, options: { name: string; rotation?: Rotation }): Display {
    const now = Date.now();
    this.failedPairings = this.failedPairings.filter((time) => now - time < 60_000);
    if (this.failedPairings.length >= MAX_FAILED_PAIRINGS_PER_MINUTE) {
      throw new RegistryError("Too many wrong pairing codes. Wait a minute and try again.");
    }
    const wanted = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const display = [...this.displays.values()].find(
      (candidate) =>
        !candidate.paired &&
        candidate.pairingCode !== null &&
        candidate.pairingExpires !== null &&
        candidate.pairingExpires > now &&
        sameText(candidate.pairingCode, wanted),
    );
    if (!display) {
      this.failedPairings.push(now);
      throw new RegistryError("No display is showing that pairing code. Codes expire after 10 minutes; read the current one off the display.");
    }
    display.paired = true;
    display.pairingCode = null;
    display.pairingExpires = null;
    display.name = options.name;
    if (options.rotation !== undefined) display.rotation = options.rotation;
    this.changed(display);
    return display;
  }

  configure(id: string, options: { name?: string; rotation?: Rotation; tags?: string[] }): Display {
    const display = this.requirePaired(id);
    const tags = options.tags === undefined ? undefined : normaliseTags(options.tags);
    if (options.name !== undefined) display.name = options.name;
    if (options.rotation !== undefined) display.rotation = options.rotation;
    if (tags !== undefined) display.tags = tags;
    this.changed(display);
    return display;
  }

  /** Forgets the display. Its token stops working immediately. */
  unpair(id: string): void {
    if (!this.displays.delete(id)) throw new RegistryError(`No display with id ${id}`);
    this.save();
    this.emit("removed", id);
  }

  // ---- pages --------------------------------------------------------------

  /**
   * Stores a page. Putting it on displays is the director's job, so that every
   * reason a display changes goes through one place.
   */
  publishPage(input: { name: string; html: string; pageId?: string; appId?: string | null }): Page {
    if (Buffer.byteLength(input.html, "utf8") > MAX_PAGE_BYTES) {
      throw new RegistryError(`Page HTML is larger than ${MAX_PAGE_BYTES / 1024 / 1024} MB`);
    }
    let page: Page;
    if (input.pageId) {
      const existing = this.pages.get(input.pageId);
      if (!existing) throw new RegistryError(`No page with id ${input.pageId}`);
      page = existing;
      page.name = input.name;
      page.html = input.html;
      page.version += 1;
      page.updatedAt = Date.now();
      if (input.appId !== undefined) page.appId = input.appId;
    } else {
      page = { id: randomUUID(), name: input.name, version: 1, html: input.html, updatedAt: Date.now(), appId: input.appId ?? null };
      this.pages.set(page.id, page);
    }
    this.save();
    // Displays showing this page pick up this version.
    for (const display of this.displays.values()) {
      if (display.pageId === page.id) this.emit("display", display.id);
    }
    return page;
  }

  getPage(id: string): Page | undefined {
    return this.pages.get(id);
  }

  listPages(): Page[] {
    return [...this.pages.values()].sort((a, b) => a.updatedAt - b.updatedAt);
  }

  deletePage(id: string): void {
    if (!this.pages.delete(id)) throw new RegistryError(`No page with id ${id}`);
    for (const display of this.displays.values()) {
      if (display.pageId === id) {
        display.pageId = null;
        this.emit("display", display.id);
      }
    }
    this.save();
    // The director drops schedules, pins and requests that named it, and decides again.
    this.emit("pageDeleted", id);
  }

  /** Detaches every page from an app that has gone. Returns the pages it changed. */
  detachApp(appId: string): Page[] {
    const changed = [...this.pages.values()].filter((page) => page.appId === appId);
    for (const page of changed) page.appId = null;
    if (changed.length) this.save();
    return changed;
  }

  /**
   * Puts a page on a display, or clears it with `null`. Only the director calls
   * this; everything else asks the director. Does nothing if it is already so.
   */
  assign(displayId: string, pageId: string | null): Display {
    const display = this.requirePaired(displayId);
    if (pageId !== null && !this.pages.has(pageId)) throw new RegistryError(`No page with id ${pageId}`);
    if (display.pageId === pageId) return display;
    display.pageId = pageId;
    this.changed(display);
    return display;
  }

  /** A paired display, or an error saying why not. */
  requirePairedDisplay(id: string): Display {
    return this.requirePaired(id);
  }

  // ---- internals ----------------------------------------------------------

  private requirePaired(id: string): Display {
    const display = this.displays.get(id);
    if (!display) throw new RegistryError(`No display with id ${id}`);
    if (!display.paired) throw new RegistryError("That display has not been paired yet");
    return display;
  }

  private changed(display: Display): void {
    this.save();
    this.emit("display", display.id);
  }

  private newCode(): string {
    const inUse = new Set([...this.displays.values()].map((display) => display.pairingCode));
    for (;;) {
      let code = "";
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!inUse.has(code)) return code;
    }
  }

  private pruneUnpaired(): void {
    const cutoff = Date.now() - UNPAIRED_KEEP_MS;
    for (const display of this.displays.values()) {
      if (!display.paired && display.lastSeen < cutoff) {
        this.displays.delete(display.id);
        this.emit("removed", display.id);
      }
    }
  }

  private save(): void {
    if (!this.file) return;
    const snapshot: Snapshot = { displays: [...this.displays.values()], pages: [...this.pages.values()] };
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    renameSync(temp, this.file);
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
