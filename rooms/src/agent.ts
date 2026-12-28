/**
 * A coding agent's place in a room. It is a member like any other: it shows a
 * code, the owner's phone lets it in, and it links directly to every device.
 * It runs the same scripts as the pages, so there is one implementation of a
 * room.
 */
import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { RTCPeerConnection as Werift } from "werift";

const g = globalThis as any;
/** The pages' scripts expect a browser. This is what they use of one. */
function loadScripts() {
  if (g.WP?.createMesh) return g.WP;
  g.self ??= g;
  g.addEventListener ??= () => {};
  g.removeEventListener ??= () => {};
  g.RTCPeerConnection ??= class extends Werift {
    constructor(config: { iceServers: { urls: string[] }[] }) {
      // Only the STUN servers the room uses, never the library's own default.
      const iceServers = config.iceServers.flatMap((s) => s.urls.map((urls) => ({ urls })));
      super({ iceServers, iceUseDefaultStunServer: false } as any);
    }
  };
  for (const name of ["vendor/nacl", "vendor/nostr", "vendor/qrcode", "keys", "store", "relays", "net", "mesh"]) {
    runInThisContext(readFileSync(new URL(`../public/${name}.js`, import.meta.url), "utf8"), { filename: `${name}.js` });
  }
  return g.WP;
}

export interface Activity {
  kind: "message" | "data" | "people" | "app" | "out";
  [detail: string]: unknown;
}

const MAX_APP = 1024 * 1024;
const MAX_ACTIVITY = 200;

export class RoomAgent {
  private WP = loadScripts();
  private config: any = null;
  private device: { key: string; secret: string } | null = null;
  private signer: { key: string; secret: string } | null = null;
  private waiting: { secret: string; stop(): void } | null = null;
  private mesh: any = null;
  private link: string | null = null;
  private activity: Activity[] = [];
  private listeners = new Set<() => void>();
  private seen = "";
  private ended: string | null = null;

  /** Makes a code for the owner's phone to scan. `address` is where the room's pages are. */
  async join(name: string, address: string): Promise<{ page: string; link: string }> {
    if (this.mesh) throw new Error("Already in a room. Call leave_room first to join another.");
    this.waiting?.stop();
    const here = new URL(".", address.endsWith("/") ? address : `${address}/`).href;
    const response = await fetch(new URL("config.json", here)).catch(() => null);
    if (!response?.ok) throw new Error(`Could not read ${here}config.json. Is that the address the screens have open?`);
    const c: any = await response.json();
    const local = /^(localhost|127\.|\[::1\])/.test(new URL(here).hostname);
    // A phone can't open this computer's "localhost", so use the address the server gives for itself.
    const base: string = (c.fixed || local) && c.address ? c.address : here;
    this.config = {
      stun: c.stun ?? [],
      ip: null,
      clock: 0,
      relays: (c.relays ?? []).map((r: string) => new URL(r, here).href.replace(/^http/, "ws")),
    };
    this.device = this.WP.keys.newDevice();
    this.signer = this.WP.keys.newSigner();
    this.ended = null;
    this.activity = [];
    this.waiting = this.WP.awaitWelcome(this.config, this.device, () => {}, (room: string, signed: unknown) => this.enter(room, signed));
    const label = encodeURIComponent(name.slice(0, 24)).replace(/[!'()*]/g, "");
    const code = `#a=${this.device!.key}.${this.waiting!.secret}.${this.signer!.key}.${label || "Agent"}`;
    this.link = `${base}phone.html${code}`;
    return { page: `${base}agent.html${code}`, link: this.link };
  }

  private enter(room: string, signed: unknown) {
    this.waiting = null;
    this.link = null;
    this.mesh = this.WP.createMesh(
      { room, device: this.device, signed, signer: this.signer },
      {
        meet: (device: unknown, onNote: unknown) => this.WP.connectRelays(this.config, device, onNote),
        link: (events: unknown) => this.WP.createLink(this.config, events),
      },
      {
        change: () => this.changed(),
        app: () => {},
        data: (entries: [string, unknown, number, string][]) => {
          for (const [key, value, , author] of entries) {
            if (author !== this.mesh?.me) this.note({ kind: "data", key, value });
          }
        },
        live: (name: string, data: unknown, from: string) => {
          if (from !== this.mesh?.me) this.note({ kind: "message", name, data, from: from.slice(0, 12), from_name: this.nameOf(from) });
        },
        out: (why: string) => {
          this.mesh = null;
          this.ended = why;
          this.note({ kind: "out", why });
        },
      },
    );
    this.changed();
  }

  private nameOf(key: string): string | null {
    return this.mesh?.people().find((p: any) => p.key === key)?.name ?? null;
  }
  private note(activity: Activity) {
    this.activity.push(activity);
    if (this.activity.length > MAX_ACTIVITY) this.activity.shift();
    for (const tell of this.listeners) tell();
  }
  private changed() {
    if (!this.mesh) return;
    const { people, app } = this.status() as any;
    const now = JSON.stringify([people, app]);
    if (now === this.seen) return;
    const before = this.seen ? JSON.parse(this.seen) : [null, null];
    this.seen = now;
    if (JSON.stringify(before[0]) !== JSON.stringify(people)) this.note({ kind: "people", people });
    if (JSON.stringify(before[1]) !== JSON.stringify(app)) this.note({ kind: "app", app });
  }

  status(): Record<string, unknown> {
    if (!this.mesh) {
      if (this.waiting) return { state: "waiting for the code to be scanned", link: this.link };
      return { state: this.ended ? `not in a room (${this.ended})` : "not in a room" };
    }
    const app = this.mesh.record().app;
    return {
      state: "in a room",
      owner: this.mesh.record().ownerName,
      app: app ? { name: app.name, parts: app.parts } : null,
      people: this.mesh.people().map((p: any) => ({
        id: p.key.slice(0, 12), name: p.name, role: p.role, part: p.part, linked_directly: p.linked, ...(p.me ? { you: true } : {}),
      })),
    };
  }

  /** Resolves when `test` passes, or after `ms`. */
  private until(test: () => boolean, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const tell = () => {
        if (!test()) return;
        clearTimeout(timer);
        this.listeners.delete(tell);
        resolve();
      };
      const timer = setTimeout(() => {
        this.listeners.delete(tell);
        resolve();
      }, ms);
      this.listeners.add(tell);
      tell();
    });
  }
  /** Waits to be let in and linked to someone. */
  async joined(ms: number): Promise<boolean> {
    const linked = () => Boolean(this.mesh?.people().some((p: any) => !p.me && p.linked));
    await this.until(() => linked() || !this.waiting && !this.mesh, ms);
    return linked();
  }
  /** What has happened since the last call. Waits up to `ms` for something. */
  async next(ms: number): Promise<Activity[]> {
    await this.until(() => this.activity.length > 0, ms);
    return this.activity.splice(0);
  }

  private room() {
    if (!this.mesh) throw new Error("Not in a room yet. Call join_room and have the person scan the code.");
    return this.mesh;
  }
  private running() {
    const mesh = this.room();
    if (!mesh.record().app) throw new Error("No app is running. Call run_app first.");
    return mesh;
  }

  run(html: string, name: string, keepData: boolean) {
    const mesh = this.room();
    if (html.length > MAX_APP) throw new Error("An app can be up to 1 MB.");
    const app = this.WP.describeApp(html, name);
    const data = keepData ? mesh.values() : {};
    mesh.addApp(html);
    mesh.choose(app);
    if (mesh.record().app?.run !== app.run) throw new Error("The room did not take the app. The owner may have let this agent out.");
    for (const [key, value] of Object.entries(data)) mesh.set(key, value);
  }
  stopApp() {
    this.running().choose(null);
  }
  data(): Record<string, unknown> {
    return this.running().values();
  }
  set(key: string, value: unknown) {
    const mesh = this.running();
    mesh.set(key, value);
    const kept = mesh.values()[key];
    if (JSON.stringify(kept ?? null) !== JSON.stringify(value ?? null)) {
      throw new Error("Not saved. A key can be up to 100 characters, a value up to 16 KB, and an app can have 500 keys.");
    }
  }
  send(name: string, data: unknown) {
    if (JSON.stringify(data ?? null).length > 4096) throw new Error("A message can be up to 4 KB.");
    this.running().live(name, data ?? null);
  }

  /** Leaves, and waits long enough for the others to hear. */
  async leave() {
    this.waiting?.stop();
    const mesh = this.mesh;
    this.waiting = this.mesh = this.link = null;
    this.seen = "";
    if (!mesh) return;
    mesh.leave();
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}
