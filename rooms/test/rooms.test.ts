import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startRooms } from "../src/server.js";

let WP: any;
let K: any;
beforeAll(() => {
  // The pages are plain scripts with no build step, so load them as a browser does.
  (globalThis as any).self = globalThis;
  for (const name of ["vendor/nacl", "keys", "store", "net", "mesh"]) {
    runInThisContext(readFileSync(new URL(`../public/${name}.js`, import.meta.url), "utf8"), { filename: name });
  }
  WP = (globalThis as any).WP;
  K = WP.keys;
});

describe("keys", () => {
  it("seals a note that only the right device can open, and names its sender", () => {
    const [a, b, c] = [K.newDevice(), K.newDevice(), K.newDevice()];
    const note = K.seal(a, b.key, { hello: "wörld 🎉" });
    expect(K.unseal(b, note)).toEqual({ from: a.key, body: { hello: "wörld 🎉" } });
    expect(K.unseal(c, note)).toBeNull();
    expect(K.unseal(b, [c.key, ...note.split(".").slice(1)].join("."))).toBeNull();
    expect(K.unseal(b, "rubbish")).toBeNull();
  });
  it("accepts a pass only for the join code, key and name it was made for", () => {
    const seed = K.random(16);
    const pass = K.makePass(seed, K.newDevice().key, "Ana");
    expect(K.checkPass(seed, pass)).toBe(true);
    expect(K.checkPass(K.random(16), pass)).toBe(false);
    expect(K.checkPass(null, pass)).toBe(false);
    expect(K.checkPass(seed, { ...pass, name: "Bob" })).toBe(false);
  });
});

describe("store", () => {
  it("ends up the same whatever order writes arrive in", () => {
    const writes = [["a", 1, 1, "x"], ["a", 2, 1, "y"], ["b", 1, 2, "x"], ["b", null, 3, "y"], ["a", 0, 1, "w"]];
    const one = WP.createStore();
    const two = WP.createStore();
    one.merge(writes);
    for (const write of [...writes].reverse()) two.merge([write]);
    expect(one.values()).toEqual({ a: 2 });
    expect(two.values()).toEqual({ a: 2 });
  });
  it("refuses malformed, oversized and too many entries", () => {
    const store = WP.createStore();
    expect(store.merge([["a", 1, 1.5, "x"], ["a", 1, Infinity, "x"], ["", 1, 1, "x"], ["a", "z".repeat(20_000), 1, "x"], null, "a"])).toEqual([]);
    store.merge(Array.from({ length: 600 }, (_, i) => ["k" + i, i, 1, "x"]));
    expect(store.all()).toHaveLength(500);
  });
});

it("offers the device's real address beside a hidden one", () => {
  const sdp = "a=mid:0\r\na=candidate:1 1 udp 2113 abc-def.local 50000 typ host\r\na=end";
  expect(WP.addAddress(sdp, "192.0.2.7").split("\r\n")[2]).toBe("a=candidate:1 1 udp 2113 192.0.2.7 50000 typ host");
  expect(WP.addAddress(sdp, null)).toBe(sdp);
});

/** Devices that reach each other in memory, with control over which pairs can link. */
describe("mesh", () => {
  let listening: Map<string, (note: string) => void>;
  let waiting: Map<string, any>;
  let blocked: Set<string>;
  let meetingUp: boolean;
  let meshes: any[];
  beforeEach(() => {
    vi.useFakeTimers();
    listening = new Map();
    waiting = new Map();
    blocked = new Set();
    meetingUp = true;
    meshes = [];
  });
  afterEach(() => {
    for (const mesh of meshes) mesh.stop();
    vi.useRealTimers();
  });
  const later = (fn: () => void) => setTimeout(fn, 1);

  function start(options: any) {
    const heard = { live: [] as any[], out: [] as string[] };
    const me = options.device.key;
    const net = {
      meet: (key: string, onNote: any) => {
        listening.set(key, onNote);
        return {
          send: (to: string, note: string) => later(() => meetingUp && listening.get(to)?.(note)),
          stop: () => listening.get(key) === onNote && listening.delete(key),
        };
      },
      link: (events: any) => {
        const link: any = { me, open: false, other: null, events };
        const id = K.random(6);
        const join = (other: any) => {
          if (blocked.has([me, other.me].sort().join())) return;
          link.other = other;
          other.other = link;
          for (const end of [link, other]) {
            end.open = true;
            later(() => end.open && end.events.open());
          }
        };
        return Object.assign(link, {
          offer: () => (waiting.set(id, link), later(() => events.signal(id))),
          answer: (sdp: string) => (waiting.set(id, link), (link.offered = sdp), later(() => events.signal(id))),
          accept: (sdp: string) => join(waiting.get(sdp)),
          send: (channel: string, text: string) => {
            const other = link.other;
            later(() => other?.open && other.events.message(channel, text));
          },
          close: () => {
            if (link.closed) return;
            link.closed = true;
            link.open = false;
            events.close();
            const other = link.other;
            if (other) later(() => other.close());
          },
        });
      },
    };
    const mesh = WP.createMesh(options, net, {
      change() {}, app() {}, data() {},
      live: (name: string, data: unknown, from: string) => heard.live.push([name, data, from]),
      out: (why: string) => heard.out.push(why),
    });
    meshes.push(mesh);
    return Object.assign(mesh, { heard, options });
  }
  const run = (ms = 8000) => vi.advanceTimersByTimeAsync(ms);
  const linkedTo = (mesh: any) => mesh.people().filter((p: any) => !p.me && p.linked).length;

  async function room(screens = 3) {
    const keys = K.newOwner();
    const phone = start({ room: keys.room, device: K.newDevice(), ownerSecret: keys.secret });
    const devices = Array.from({ length: screens }, () => K.newDevice());
    phone.publish((r: any) => {
      Object.assign(r, { owner: phone.me, ownerName: "Sam", removed: [], invite: K.random(16), ended: false });
      r.members = devices.map((d: any, i: number) => ({ key: d.key, name: `Screen ${i + 1}`, role: "display", part: null }));
      r.app = { hash: phone.addApp("<p>app " + "x".repeat(40_000)), name: "App", run: "one", parts: [] };
    });
    const members = devices.map((device) => start({ room: keys.room, device, signed: phone.signed() }));
    await run();
    return { keys, phone, members };
  }

  it("links every device to every other, and hands round the app and its data", async () => {
    const { phone, members } = await room();
    expect([phone, ...members].map(linkedTo)).toEqual([3, 3, 3, 3]);
    expect(members[2].app()).toBe(phone.app());
    members[0].set("score", 5);
    members[1].live("tap", { x: 1 });
    await run(50);
    expect(members[2].values()).toEqual({ score: 5 });
    expect(members[2].heard.live).toEqual([["tap", { x: 1 }, members[1].me]]);
    expect(members.map((m) => m.lead())).toEqual(Array(3).fill(members[0].me));
  });

  it("carries on with no phone and no meeting point, and passes the lead on", async () => {
    const { phone, members } = await room();
    phone.stop();
    members[0].stop();
    meetingUp = false;
    await run();
    expect(members[1].lead()).toBe(members[1].me);
    expect(members[2].lead()).toBe(members[1].me);
    members[2].set("a", 1);
    await run(50);
    expect(members[1].values()).toEqual({ a: 1 });
  });

  it("lets a person in by the join code while the phone is away, and gives them everything", async () => {
    const { keys, phone, members } = await room();
    members[0].set("score", 5);
    const invite = phone.record().invite;
    phone.stop();
    await run(3000);
    const device = K.newDevice();
    const ana = start({ room: keys.room, device, pass: K.makePass(invite, device.key, "Ana"), contact: members[1].me });
    await run(12_000);
    expect(linkedTo(ana)).toBe(3);
    expect(ana.values()).toEqual({ score: 5 });
    expect(ana.app()).toBe(members[0].app());
    expect(members[2].people().find((p: any) => p.key === ana.me)).toMatchObject({ name: "Ana", role: "player", linked: true });
  });

  it("keeps out a stranger, and a person with an old join code", async () => {
    const { keys, phone, members } = await room();
    const old = phone.record().invite;
    phone.publish((r: any) => (r.invite = K.random(16)));
    await run(100);
    const [device, other] = [K.newDevice(), K.newDevice()];
    const late = start({ room: keys.room, device, pass: K.makePass(old, device.key, "Late"), contact: members[0].me });
    const stranger = start({ room: keys.room, device: other, contact: members[0].me });
    await run();
    expect([linkedTo(late), linkedTo(stranger), late.record(), stranger.record()]).toEqual([0, 0, null, null]);
  });

  it("ignores a record that the owner did not sign, or an older one", async () => {
    const { keys, phone, members } = await room();
    const before = phone.signed();
    phone.publish((r: any) => (r.ownerName = "Sam B"));
    await run(100);
    const forged = JSON.stringify({ ...members[0].record(), rev: 99, ownerName: "Mallory" });
    const mallory = members[1].options.device;
    const post = (signed: any) => listening.get(members[0].me)!(K.seal(mallory, members[0].me, { k: "hello", room: keys.room, signed }));
    post({ text: forged, sig: K.sign(K.newOwner().secret, forged) });
    post(before);
    expect(members[0].record().ownerName).toBe("Sam B");
  });

  it("removes a screen, even one that was away at the time, and ends the room", async () => {
    const { phone, members } = await room();
    const [gone, away, stays] = members;
    away.stop();
    await run(3000);
    phone.publish((r: any) => {
      r.members = r.members.filter((m: any) => m.key === stays.me);
      r.removed = [gone.me, away.me];
    });
    await run(2000);
    expect(gone.heard.out).toEqual(["removed"]);
    expect(linkedTo(stays)).toBe(1);
    const back = start({ ...away.options });
    await run();
    expect(back.heard.out).toEqual(["removed"]);
    phone.publish((r: any) => (r.ended = true));
    await run(100);
    expect(stays.heard.out).toEqual(["ended"]);
  });

  it("hands data and messages on between two devices that can't link", async () => {
    const keys = K.newOwner();
    const devices = [K.newDevice(), K.newDevice(), K.newDevice()];
    blocked.add([devices[0].key, devices[2].key].sort().join());
    const phone = start({ room: keys.room, device: devices[0], ownerSecret: keys.secret });
    phone.publish((r: any) => {
      Object.assign(r, { owner: phone.me, ownerName: "Sam", removed: [], invite: null, ended: false });
      r.members = devices.slice(1).map((d: any) => ({ key: d.key, name: "S", role: "display", part: null }));
      r.app = { hash: phone.addApp("app"), name: "App", run: "one", parts: [] };
    });
    const far = devices.slice(1).map((device) => start({ room: keys.room, device, signed: phone.signed() }))[1]!;
    await run();
    expect(linkedTo(far)).toBe(1);
    phone.set("a", 1);
    phone.live("tap", 1);
    await run(50);
    expect(far.values()).toEqual({ a: 1 });
    expect(far.heard.live).toEqual([["tap", 1, phone.me]]);
  });

  it("starts each run of an app with no data from the last", async () => {
    const { phone, members } = await room(1);
    members[0].set("a", 1);
    await run(50);
    phone.publish((r: any) => (r.app.run = "two"));
    await run(50);
    expect([phone.values(), members[0].values()]).toEqual([{}, {}]);
  });
});

describe("server", () => {
  it("seals the app frame, and passes notes only to the key they are for", async () => {
    const rooms = await startRooms({ host: "127.0.0.1", port: 0, stun: ["stun:stun.wallport.example"] });
    const base = `http://127.0.0.1:${rooms.port}`;
    try {
      const frame = await fetch(base + "/frame.html");
      expect(frame.headers.get("content-security-policy")).toMatch(/^sandbox allow-scripts; default-src 'none'/);
      expect((await fetch(base + "/phone")).headers.get("content-security-policy")).toContain("script-src 'self';");
      expect((await fetch(base + "/../src/main.ts")).status).toBe(404);
      expect(await (await fetch(base + "/config.json")).json()).toMatchObject({ stun: ["stun:stun.wallport.example"] });

      const connect = (origin = base) =>
        new Promise<{ socket: WebSocket; got: any[] }>((resolve, reject) => {
          const socket = new WebSocket(base.replace("http", "ws") + "/meet", { origin });
          const got: any[] = [];
          socket.on("message", (m) => got.push(JSON.parse(String(m))));
          socket.on("open", () => resolve({ socket, got }));
          socket.on("error", reject);
        });
      await expect(connect("https://elsewhere.example")).rejects.toThrow();
      const [a, b, c] = await Promise.all([connect(), connect(), connect()]);
      const [keyA, keyB] = [K.newDevice().key, K.newDevice().key];
      a.socket.send(JSON.stringify({ t: "listen", at: keyA }));
      b.socket.send(JSON.stringify({ t: "listen", at: keyB }));
      c.socket.send("not json");
      await new Promise((r) => setTimeout(r, 50));
      c.socket.send(JSON.stringify({ t: "send", to: keyA, note: "sealed" }));
      await vi.waitFor(() => expect(a.got).toContainEqual({ t: "note", note: "sealed" }));
      expect(b.got.filter((m) => m.t === "note")).toEqual([]);
      for (const { socket } of [a, b, c]) socket.close();
    } finally {
      await rooms.close();
    }
  });
});
