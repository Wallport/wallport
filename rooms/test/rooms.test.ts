import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInThisContext } from "node:vm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startRooms } from "../src/server.js";

let WP: any;
let K: any;
const nostrCrypto = () => (globalThis as any).nostrCrypto;
beforeAll(() => {
  // The pages are plain scripts with no build step, so load them as a browser does.
  (globalThis as any).self = globalThis;
  for (const name of ["vendor/nacl", "vendor/nostr", "keys", "store", "relays", "net", "mesh"]) {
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

it("reads an app's name and parts from its page", () => {
  const html = `<!doctype html><META charset=utf-8><meta content='Board, Buzzer &amp; bell,' name="wallport-parts"><title>\n Q &amp; A </title>`;
  expect(WP.describeApp(html, "x")).toMatchObject({ name: "Q & A", parts: ["Board", "Buzzer & bell"], hash: K.hash(html) });
  expect(WP.describeApp("<p>hi", "file.html")).toMatchObject({ name: "file.html", parts: [] });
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
  let open: any[];
  const sendAs = (from: string, to: string, message: unknown) =>
    open.find((l) => l.me === from && l.open && l.other?.me === to).send("room", JSON.stringify(message));
  beforeEach(() => {
    vi.useFakeTimers();
    listening = new Map();
    waiting = new Map();
    blocked = new Set();
    meetingUp = true;
    meshes = [];
    open = [];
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
      meet: ({ key }: any, onNote: any) => {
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
            open.push(end);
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

  /** Lets an agent into a room, as the phone does. */
  async function withAgent(screens = 2) {
    const { keys, phone, members } = await room(screens);
    const device = K.newDevice();
    const signer = K.newSigner();
    phone.publish((r: any) => r.members.push({ key: device.key, name: "Claude", role: "agent", part: null, sign: signer.key }));
    const agent = start({ room: keys.room, device, signer, signed: phone.signed() });
    await run();
    return { keys, phone, members, agent };
  }

  it("lets an agent choose the app while the phone is away, and the phone keeps that choice when it is back", async () => {
    const { phone, members, agent } = await withAgent();
    phone.stop();
    members[0].set("old", 1);
    await run(3000);
    const app = WP.describeApp("<title>Board</title>", "App");
    agent.addApp("<title>Board</title>");
    agent.choose(app);
    await run(1500);
    for (const screen of members) {
      expect(screen.record().app).toEqual(app);
      expect(screen.app()).toBe("<title>Board</title>");
      expect(screen.values()).toEqual({});
    }
    members[1].set("new", 2);
    const back = start({ ...phone.options, signed: phone.signed() });
    await run();
    expect(back.record().app).toEqual(app);
    expect(back.values()).toEqual({ new: 2 });
    // The phone has signed it, so it holds without the agent, and the phone can still change it.
    agent.leave();
    await run(2000);
    expect(back.people().some((p: any) => p.role === "agent")).toBe(false);
    expect(members[0].record().app).toEqual(app);
    expect(members[0].values()).toEqual({ new: 2 });
    back.publish((r: any) => (r.app = null));
    await run(100);
    expect(members[0].record().app).toBeNull();
  });

  it("crosses off an agent that quit while the phone was away, and keeps its app", async () => {
    const { keys, phone, members, agent } = await withAgent();
    phone.stop();
    await run(3000);
    const app = WP.describeApp("x", "X");
    agent.addApp("x");
    agent.choose(app);
    await run(1000);
    // Another device can't say goodbye for it.
    const text = JSON.stringify({ room: keys.room, bye: agent.me });
    sendAs(members[1].me, members[0].me, { t: "bye", by: agent.me, text, sig: K.sign(K.newSigner().secret, text) });
    let back = start({ ...phone.options, signed: phone.signed() });
    await run();
    expect(back.people().some((p: any) => p.role === "agent")).toBe(true);
    back.stop();
    agent.leave();
    await run(3000);
    back = start({ ...phone.options, signed: back.signed() });
    await run();
    expect(back.people().some((p: any) => p.role === "agent")).toBe(false);
    expect(back.record().app).toEqual(app);
  });

  it("ignores a choice of app from anyone but an agent the owner let in", async () => {
    const { keys, phone, members, agent } = await withAgent();
    const before = members[0].record().app;
    const app = WP.describeApp("bad", "Bad");
    // Reach into a link to say what an honest mesh never would.
    const say = (choice: unknown) => sendAs(members[1].me, members[0].me, { t: "choice", choice });
    const text = (room: string, n = 50) => JSON.stringify({ room, n, app });
    const own = K.newSigner();
    say({ by: members[1].me, text: text(keys.room), sig: K.sign(own.secret, text(keys.room)) });
    say({ by: agent.me, text: text(keys.room), sig: K.sign(own.secret, text(keys.room)) });
    // Signed by the agent, but for another room, and then too old.
    say({ by: agent.me, text: text("other"), sig: K.sign(agent.options.signer.secret, text("other")) });
    say({ by: agent.me, text: text(keys.room, 0), sig: K.sign(agent.options.signer.secret, text(keys.room, 0)) });
    await run(100);
    expect(members[0].record().app).toEqual(before);
    phone.publish((r: any) => {
      r.members = r.members.filter((m: any) => m.key !== agent.me);
      r.removed = [agent.me];
    });
    await run(1000);
    say({ by: agent.me, text: text(keys.room), sig: K.sign(agent.options.signer.secret, text(keys.room)) });
    await run(100);
    expect(members[0].record().app).toEqual(before);
    expect(agent.heard.out).toEqual(["removed"]);
  });

  it("gives the first part to the earliest screen, unless the owner picks another", async () => {
    const { phone, members, agent } = await withAgent(3);
    const parts = () => members[2].people().filter((p: any) => p.role === "display").map((p: any) => p.part);
    agent.choose({ ...WP.describeApp("x", "X"), parts: ["Board", "Buzzer"] });
    await run(100);
    expect(parts()).toEqual(["Board", "Buzzer", "Buzzer"]);
    const pick = (i: number, part: string) => phone.publish((r: any) => (r.members[i].part = part));
    pick(1, "Board");
    await run(100);
    expect(parts()).toEqual(["Buzzer", "Board", "Buzzer"]);
    pick(1, "Buzzer");
    pick(0, "Buzzer");
    await run(100);
    expect(parts()).toEqual(["Buzzer", "Buzzer", "Board"]);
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

it("asks less and less often for a device that is away, and links fast when it returns", async () => {
  vi.useFakeTimers();
  const keys = K.newOwner();
  const device = K.newDevice();
  const away = K.newDevice();
  let sent = 0;
  const mesh = WP.createMesh(
    { room: keys.room, device, ownerSecret: keys.secret },
    {
      meet: () => ({ send: () => sent++, stop() {} }),
      link: (events: any) => ({ offer: () => events.signal("sdp"), answer() {}, accept() {}, send() {}, close: () => events.close() }),
    },
    { change() {}, app() {}, data() {}, live() {}, out() {} },
  );
  mesh.publish((r: any) => Object.assign(r, { owner: device.key, ownerName: "S", removed: [], invite: null, ended: false, app: null, members: [{ key: away.key, name: "A", role: "display", part: null }] }));
  await vi.advanceTimersByTimeAsync(60_000);
  const first = sent;
  sent = 0;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(first).toBeGreaterThan(3);
  expect(sent).toBeLessThan(12);
  sent = 0;
  mesh.retry();
  await vi.advanceTimersByTimeAsync(1000);
  expect(sent).toBe(1);
  mesh.stop();
  vi.useRealTimers();
});

describe("relays", () => {
  const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

  it("signs an event the way Nostr asks", () => {
    const secret = nostrCrypto().schnorr.utils.randomSecretKey();
    const event = WP.nostrEvent(secret, "tag", 'a "note" é', 1_800_000_000_999);
    const text = JSON.stringify([0, event.pubkey, 1_800_000_000, 25050, [["t", "tag"]], 'a "note" é']);
    expect(event.id).toBe(createHash("sha256").update(text).digest("hex"));
    const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
    expect(nostrCrypto().schnorr.verify(bytes(event.sig), bytes(event.id), bytes(event.pubkey))).toBe(true);
  });

  it("delivers a note once when some relays are down, and hides who it is from and for", async () => {
    const events: any[] = [];
    const [one, two] = await Promise.all([1, 2].map(() => startRooms({ host: "127.0.0.1", port: 0, anyOrigin: true })));
    const g = globalThis as any;
    const real = g.WebSocket;
    g.addEventListener ??= () => {};
    g.removeEventListener ??= () => {};
    g.WebSocket = class extends real {
      send(text: string) {
        events.push(text);
        super.send(text);
      }
    };
    try {
      const relays = [one!, two!].map((r) => `ws://127.0.0.1:${r.port}/relay`).concat("ws://127.0.0.1:1/dead");
      const [a, b] = [K.newDevice(), K.newDevice()];
      const got: string[] = [];
      const states: boolean[] = [];
      const listener = WP.connectRelays({ relays }, b, (note: string) => got.push(note), (up: boolean) => states.push(up));
      const sender = WP.connectRelays({ relays }, a, () => {});
      await settle();
      sender.send(b.key, K.seal(a, b.key, "first"));
      await settle();
      await one!.close();
      sender.send(b.key, K.seal(a, b.key, "second"));
      await settle();
      expect(got.map((note) => K.unseal(b, note))).toEqual([{ from: a.key, body: "first" }, { from: a.key, body: "second" }]);
      expect(events.some((text) => text.includes(a.key) || text.includes(b.key))).toBe(false);
      expect(states).toEqual([true]);
      await two!.close();
      await settle();
      expect(states).toEqual([true, false]);
      listener.stop();
      sender.stop();
    } finally {
      g.WebSocket = real;
    }
  });

  it("sends a note once a relay opens, when none was open yet", async () => {
    const rooms = await startRooms({ host: "127.0.0.1", port: 0, anyOrigin: true });
    const config = { relays: [`ws://127.0.0.1:${rooms.port}/relay`] };
    const [a, b] = [K.newDevice(), K.newDevice()];
    const got: string[] = [];
    const listener = WP.connectRelays(config, b, (note: string) => got.push(note));
    await settle();
    const sender = WP.connectRelays(config, a, () => {});
    sender.send(b.key, "early");
    await settle();
    expect(got).toEqual(["early"]);
    listener.stop();
    sender.stop();
    await rooms.close();
  });
});

it("serves the pages sealed, with its own relay first in the list", async () => {
  const rooms = await startRooms({ host: "127.0.0.1", port: 0, relays: ["wss://relay.wallport.example"], stun: [] });
  const base = `http://127.0.0.1:${rooms.port}`;
  try {
    const frame = await fetch(base + "/frame.html");
    expect(frame.headers.get("content-security-policy")).toMatch(/^sandbox allow-scripts; default-src 'none'/);
    expect((await fetch(base + "/phone.html")).headers.get("content-security-policy")).toContain("script-src 'self';");
    expect((await fetch(base + "/../src/main.ts")).status).toBe(404);
    expect(await (await fetch(base + "/config.json")).json()).toMatchObject({ relays: ["/relay", "wss://relay.wallport.example"], stun: [] });
    // A page from elsewhere may not use this relay.
    const outsider = new WebSocket(base.replace("http", "ws") + "/relay", { origin: "https://elsewhere.example" });
    await expect(new Promise((resolve, reject) => outsider.on("open", resolve).on("error", reject))).rejects.toThrow();
  } finally {
    await rooms.close();
  }
});

it("serves each file as it is now, and nothing outside its folder", async () => {
  const top = mkdtempSync(join(tmpdir(), "rooms-"));
  const pages = join(top, "public");
  mkdirSync(pages);
  writeFileSync(join(top, "secret.js"), "secret");
  writeFileSync(join(pages, "a.js"), "one");
  writeFileSync(join(pages, "frame.html"), "frame");
  writeFileSync(join(pages, "config.json"), "{");
  symlinkSync(join(top, "secret.js"), join(pages, "link.js"));
  const rooms = await startRooms({ host: "127.0.0.1", port: 0, pages });
  // Sends the path exactly as written: fetch would tidy ".." away first.
  const ask = (path: string) =>
    new Promise<[number, string]>((resolve, reject) => {
      get({ host: "127.0.0.1", port: rooms.port, path }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk)).on("end", () => resolve([res.statusCode!, body]));
      }).on("error", reject);
    });
  try {
    expect(await ask("/a.js")).toEqual([200, "one"]);
    writeFileSync(join(pages, "a.js"), "two");
    writeFileSync(join(pages, "new.js"), "new");
    expect(await ask("/a.js?v=2")).toEqual([200, "two"]);
    expect(await ask("/new.js")).toEqual([200, "new"]);
    const outside = ["/../secret.js", "/%2e%2e/secret.js", "/..%2fsecret.js", "/link.js", "/../public/a.js", "//a.js", "/FRAME.HTML", "/gone.js"];
    for (const path of outside) expect([path, (await ask(path))[0]]).toEqual([path, 404]);
    // A half-saved config is an error for that request only.
    expect((await ask("/config.json"))[0]).toBe(500);
    writeFileSync(join(pages, "config.json"), JSON.stringify({ relays: ["wss://relay.wallport.example"], stun: [] }));
    expect(JSON.parse((await ask("/config.json"))[1]).relays).toEqual(["/relay", "wss://relay.wallport.example"]);
  } finally {
    await rooms.close();
    rmSync(top, { recursive: true });
  }
});
