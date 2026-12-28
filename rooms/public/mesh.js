/* One device's part in a room.

   The owner's phone signs one small record: who is in, what they run and the
   join code. Everyone holds a copy and passes on the newest, so a device can
   check another without the phone. Each device links directly to every other. */
(function (WP) {
  "use strict";
  var K = WP.keys;
  var MAX_PEOPLE = 16, MAX_APP = 1024 * 1024, PIECE = 12000;
  var MAX_TURN = 1e15;
  var PING_MS = 1500, SILENT_MS = 6500, TRY_MS = 9000, SETTLE_MS = 4000;
  // Tries at an absent device get rarer, because each one goes through someone else's relay.
  var RETRY_MS = 2000, RETRY_MAX_MS = 60000, RETRY_JOINING_MS = 6000;

  function goodApp(app) {
    return app === null || (!!app && typeof app.hash === "string" && typeof app.name === "string" && typeof app.run === "string" && Array.isArray(app.parts));
  }
  function goodRecord(r) {
    return !!r && typeof r.rev === "number" && typeof r.owner === "string" && Array.isArray(r.members) &&
      r.members.length <= MAX_PEOPLE && Array.isArray(r.removed) &&
      r.members.every(function (m) { return m && typeof m.key === "string" && typeof m.name === "string"; }) &&
      goodApp(r.app) && (r.n === undefined || typeof r.n === "number");
  }

  /** Reads a signed record, or returns null if the room's owner did not sign it. */
  WP.readRecord = function (room, signed) {
    if (!signed || typeof signed.text !== "string" || !K.verify(room, signed.text, signed.sig)) return null;
    try {
      var record = JSON.parse(signed.text);
      return goodRecord(record) ? record : null;
    } catch (e) {
      return null;
    }
  };

  /** What a signed record or choice says about an app's page. */
  WP.describeApp = function (html, fallback) {
    function plain(text) {
      return text.replace(/&(amp|lt|gt|quot|#39);/g, function (all, name) {
        return { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" }[name];
      }).replace(/\s+/g, " ").trim();
    }
    var title = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
    var meta = (html.match(/<meta\b[^>]*>/gi) || []).filter(function (tag) { return /\bname\s*=\s*["']?wallport-parts\b/i.test(tag); })[0];
    var content = meta && /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(meta);
    return {
      hash: K.hash(html),
      name: ((title && plain(title[1])) || fallback).slice(0, 60),
      run: K.random(8),
      parts: (content ? content[1] || content[2] || "" : "").split(",").map(function (p) { return plain(p).slice(0, 40); }).filter(Boolean).slice(0, 8)
    };
  };

  /**
   * Waits to be let in by whoever scans this device's code. `done(room, signed)`
   * runs once the owner's phone has written this device into a room.
   */
  WP.awaitWelcome = function (config, device, onState, done) {
    // One-time, so an old code lets nobody in.
    var secret = K.random(16);
    var relays = WP.connectRelays(config, device, function (note) {
      var opened = K.unseal(device, note), body = opened && opened.body;
      if (!body || body.k !== "welcome" || body.secret !== secret) return;
      var record = WP.readRecord(body.room, body.signed);
      if (!record || record.owner !== opened.from) return;
      if (!record.members.some(function (m) { return m.key === device.key; })) return;
      relays.stop();
      done(body.room, body.signed);
    }, onState);
    return { secret: secret, stop: relays.stop };
  };

  /**
   * options: room, device {key, secret}, and optionally signed (the record so
   * far), pass, contact (a member to ask first), ownerSecret, signer (an agent's
   * own signing pair), entries, apps.
   * net: meet(device, onNote) and link(events).
   * on: change(), app(), data(entries), live(name, data, from), out(why).
   */
  WP.createMesh = function (options, net, on) {
    var me = options.device.key, room = options.room;
    // `base` is the record as signed. `record` is the same with the newest choice of app in it.
    var signed = null, base = null, choice = null, byes = Object.create(null), record = null, store = WP.createStore();
    var passes = Object.create(null), peers = Object.create(null), apps = options.apps || {}, arriving = null;
    var seen = Object.create(null), seenList = [], sent = 0, started = Date.now(), over = false, asked = {};
    var tag = K.random(4), ready = false;

    // ---- who is in ----

    function member(key) {
      if (!record) return null;
      if (key === record.owner) return { key: key, name: record.ownerName, role: "owner", part: null };
      for (var i = 0; i < record.members.length; i++) if (record.members[i].key === key) return record.members[i];
      var pass = passes[key];
      if (pass && record.removed.indexOf(key) < 0 && passHolds(pass)) return { key: key, name: pass.name, role: "player", part: null };
      return null;
    }
    function passHolds(pass) {
      if (pass.seed !== record.invite) {
        pass.good = K.checkPass(record.invite, pass);
        pass.seed = record.invite;
      }
      return pass.good;
    }
    function everyone() {
      if (!record) return options.contact ? [options.contact] : [];
      var keys = [record.owner].concat(record.members.map(function (m) { return m.key; }));
      for (var key in passes) if (keys.indexOf(key) < 0 && member(key)) keys.push(key);
      return keys;
    }
    function addPass(pass) {
      if (!record || !pass || member(pass.key) || record.removed.indexOf(pass.key) >= 0) return false;
      if (everyone().length > MAX_PEOPLE || !K.checkPass(record.invite, pass)) return false;
      passes[pass.key] = { key: pass.key, name: pass.name, sig: pass.sig, seed: record.invite, good: true };
      return true;
    }
    function linked(key) {
      return !!(peers[key] && peers[key].link);
    }

    // ---- the signed record ----

    function adopt(next) {
      if (!next || (signed && next.text === signed.text)) return false;
      var read = WP.readRecord(room, next);
      if (!read || (base && read.rev <= base.rev)) return false;
      signed = { text: next.text, sig: next.sig };
      base = read;
      settle();
      send("room", { t: "record", signed: signed });
      if (me !== record.owner) {
        if (record.ended) return leave("ended"), true;
        if (record.removed.indexOf(me) >= 0) return leave("removed"), true;
      }
      if (!ready) return true;
      // Not at once: whoever was let out needs a moment to receive the record that says so.
      setTimeout(function () {
        Object.keys(peers).forEach(function (key) {
          if (!member(key)) drop(key);
        });
      }, 500);
      fetchApp();
      on.change();
      return true;
    }

    /**
     * An agent that the owner let in may choose the app, even while the phone is
     * away. Its choice is signed with the key that the owner's record lists for
     * it, and counts only while it is newer than the record's own.
     */
    function readChoice(next) {
      if (!base || !next || typeof next.text !== "string") return null;
      var by = base.members.filter(function (m) { return m.key === next.by && m.role === "agent"; })[0];
      if (!by || !K.verify(by.sign, next.text, next.sig)) return null;
      try {
        var read = JSON.parse(next.text);
        return read.room === room && read.n % 1 === 0 && read.n > (base.n || 0) && read.n < MAX_TURN && goodApp(read.app) ? read : null;
      } catch (e) {
        return null;
      }
    }
    function choose(next) {
      var read = readChoice(next), now = choice && readChoice(choice);
      if (!read || (now && (read.n < now.n || (read.n === now.n && next.text <= choice.text)))) return;
      choice = { by: next.by, text: next.text, sig: next.sig };
      settle();
      send("room", { t: "choice", choice: choice });
      // The owner's phone writes it into the record, so it holds after the agent has gone.
      if (options.ownerSecret) return publish(function () {});
      fetchApp();
      on.change();
    }
    /**
     * A device has left for good, so the owner's phone crosses it off. An agent
     * signs its goodbye, so that the others can keep it for a phone that is away.
     */
    function farewell(from, m) {
      var key = from;
      if (m.by !== undefined) {
        var agent = base && base.members.filter(function (one) { return one.key === m.by && one.role === "agent"; })[0];
        if (!agent || byes[m.by] || m.text !== byeText(m.by) || !K.verify(agent.sign, m.text, m.sig)) return;
        key = m.by;
        byes[key] = { t: "bye", by: key, text: m.text, sig: m.sig };
        send("room", byes[key]);
      }
      if (!options.ownerSecret || !member(key)) return;
      publish(function (r) {
        r.members = r.members.filter(function (one) { return one.key !== key; });
        r.removed = r.removed.concat(key).slice(-50);
      });
    }
    function byeText(key) { return JSON.stringify({ room: room, bye: key }); }

    /** Works out what is running. A new run starts with no data. */
    function settle() {
      var run = record && record.app ? record.app.run : null, read = readChoice(choice);
      if (!read) choice = null;
      record = JSON.parse(JSON.stringify(base));
      if (read) {
        record.n = read.n;
        record.app = read.app;
      }
      if ((record.app ? record.app.run : null) !== run) store = WP.createStore();
    }
    /** Owner only: signs a changed record and hands it to everyone. */
    function publish(change) {
      var next = JSON.parse(JSON.stringify(record || { rev: 0 }));
      var before = JSON.stringify(next.app);
      change(next);
      next.rev += 1;
      if (JSON.stringify(next.app) !== before) next.n = (next.n || 0) + 1;
      var text = JSON.stringify(next);
      adopt({ text: text, sig: K.sign(options.ownerSecret, text) });
    }
    function leave(why) {
      if (over) return;
      over = true;
      setTimeout(function () {
        stop();
        on.out(why);
      }, 0);
    }

    // ---- links ----

    function peer(key) {
      return peers[key] || (peers[key] = { link: null, attempt: null, heard: 0, next: 0, tries: 0, up: [] });
    }
    function drop(key) {
      var p = peers[key];
      if (!p) return;
      delete peers[key];
      if (p.attempt) p.attempt.link.close();
      if (p.link) p.link.close();
    }
    function note(to, body) {
      body.room = room;
      body.signed = signed;
      body.pass = options.pass || null;
      relays.send(to, K.seal(options.device, to, body));
    }
    /** Starts one try at a link. The link in use, if any, stays until the new one opens. */
    function attempt(key, id, offered) {
      var p = peer(key), mine = { id: id, at: Date.now(), link: null };
      if (p.attempt) {
        var old = p.attempt;
        p.attempt = null;
        old.link.close();
      }
      p.attempt = mine;
      mine.link = net.link({
        signal: function (sdp) {
          if (!over) note(key, { k: offered ? "answer" : "offer", id: id, sdp: sdp });
        },
        open: function () {
          if (over || p.attempt !== mine) return mine.link.close();
          var before = p.link;
          p.attempt = null;
          p.link = mine.link;
          p.heard = Date.now();
          p.tries = 0;
          if (before) before.close();
          greet(key);
          on.change();
        },
        message: function (channel, text) {
          if (p.link === mine.link || p.attempt === mine) receive(key, p, text);
        },
        close: function () {
          if (p.attempt === mine) p.attempt = null;
          if (p.link !== mine.link) return;
          p.link = null;
          p.up = [];
          p.next = 0;
          if (!over) on.change();
        }
      });
      if (offered) mine.link.answer(offered);
      else mine.link.offer();
    }
    function busy(p) {
      return p.attempt && Date.now() - p.attempt.at < TRY_MS;
    }

    function onNote(text) {
      var opened = K.unseal(options.device, text);
      if (!opened || over) return;
      var from = opened.from, body = opened.body;
      if (!body || body.room !== room || from === me) return;
      adopt(body.signed);
      if (over) return;
      if (body.k === "out") return;
      if (body.pass && body.pass.key === from) addPass(body.pass);
      if (!member(from)) {
        // Someone who was let out may not have heard yet. The record says so.
        if (record && (record.ended || record.removed.indexOf(from) >= 0)) note(from, { k: "out" });
        return;
      }
      var p = peer(from);
      p.tries = 0;
      if (body.k === "hello") {
        // A try that began before the other device was here will never be answered.
        var tried = busy(p) ? Date.now() - p.attempt.at : Infinity;
        if (me < from && (tried > 3000 || tried > body.age)) attempt(from, K.random(8), null);
        else if (me > from && body.fresh) note(from, { k: "hello", age: Date.now() - started });
      } else if (body.k === "offer" && me > from && typeof body.sdp === "string") {
        attempt(from, body.id, body.sdp);
      } else if (body.k === "answer" && p.attempt && p.attempt.id === body.id && typeof body.sdp === "string") {
        p.attempt.link.accept(body.sdp);
      }
    }

    // ---- what travels over a link ----

    /** Sends to one device, or to every linked device when `key` is left out. */
    function send(channel, message, key) {
      var text = JSON.stringify(message);
      Object.keys(peers).forEach(function (k) {
        if ((key === undefined || key === k) && peers[k] && peers[k].link) peers[k].link.send(channel, text);
      });
    }
    function sendEntries(entries, key) {
      var batch = [], size = 0;
      function flush() {
        if (batch.length) send("room", { t: "data", run: record.app.run, entries: batch }, key);
        batch = [];
        size = 0;
      }
      entries.forEach(function (e) {
        batch.push(e);
        size += JSON.stringify(e).length;
        if (size > PIECE) flush();
      });
      flush();
    }
    function greet(key) {
      send("room", { t: "record", signed: signed }, key);
      send("room", { t: "passes", list: passList() }, key);
      if (choice) send("room", { t: "choice", choice: choice }, key);
      // After the choice, because an agent's choice counts only while the agent is in.
      Object.keys(byes).forEach(function (gone) { if (member(gone)) send("room", byes[gone], key); });
      if (record && record.app) sendEntries(store.all(), key);
      ping();
      fetchApp();
    }
    function passList() {
      return Object.keys(passes).map(function (k) {
        return { key: k, name: passes[k].name, sig: passes[k].sig };
      }).concat(options.pass ? [options.pass] : []);
    }
    function ping() {
      send("live", { t: "ping", up: Object.keys(peers).filter(linked) });
    }
    /** Devices that `from` has no link of its own to: this one hands messages on to them. */
    function handOn(from, author, tell) {
      Object.keys(peers).forEach(function (key) {
        if (key !== from && key !== author && linked(key) && peers[key].up.indexOf(from) < 0) tell(key);
      });
    }

    function receive(from, p, text) {
      var m;
      p.heard = Date.now();
      try {
        m = JSON.parse(text);
      } catch (e) {
        return;
      }
      if (!m || over || !member(from)) return;
      if (m.t === "ping") {
        if (Array.isArray(m.up)) p.up = m.up;
      } else if (m.t === "record") {
        adopt(m.signed);
      } else if (m.t === "choice") {
        choose(m.choice);
      } else if (m.t === "bye") {
        farewell(from, m);
      } else if (m.t === "passes" && Array.isArray(m.list)) {
        var added = m.list.slice(0, MAX_PEOPLE).filter(addPass);
        if (added.length) {
          send("room", { t: "passes", list: added });
          on.change();
        }
      } else if (m.t === "data" && record.app && m.run === record.app.run) {
        var changed = store.merge(m.entries);
        if (!changed.length) return;
        handOn(from, null, function (key) { sendEntries(changed, key); });
        on.data(changed);
      } else if (m.t === "live" && record.app && m.run === record.app.run && typeof m.id === "string" && typeof m.name === "string") {
        // A message handed on names its author. Take the author's own word for it where there is a link.
        if (seen[m.id] || !member(m.from) || (m.from !== from && linked(m.from))) return;
        remember(m.id);
        handOn(from, m.from, function (key) { send("live", m, key); });
        on.live(m.name, m.data, m.from);
      } else if (m.t === "want" && !apps[m.hash]) {
        send("room", { t: "nope", hash: m.hash }, from);
      } else if (m.t === "nope") {
        // Someone else has it. The next check asks them.
        if (arriving && arriving.from === from && arriving.hash === m.hash) arriving = null;
      } else if (m.t === "want") {
        var html = apps[m.hash], pieces = Math.ceil(html.length / PIECE) || 1;
        for (var i = 0; i < pieces; i++) {
          send("room", { t: "app", hash: m.hash, i: i, of: pieces, text: html.substr(i * PIECE, PIECE) }, from);
        }
      } else if (m.t === "app") {
        takeApp(from, m);
      }
    }
    function remember(id) {
      seen[id] = true;
      seenList.push(id);
      if (seenList.length > 500) delete seen[seenList.shift()];
    }

    // ---- the app's page: fetched from any linked device, checked against the signed record ----

    function fetchApp() {
      if (over || !record || !record.app) return;
      var hash = record.app.hash;
      if (apps[hash]) return on.app();
      if (arriving && arriving.hash === hash && Date.now() - arriving.at < 5000 && linked(arriving.from)) return;
      var sources = Object.keys(peers).filter(linked);
      if (!sources.length) return;
      // Ask a different device each time, in case one does not have it.
      sources.sort(function (a, b) {
        return (asked[a] || 0) - (asked[b] || 0) || (choice ? (b === choice.by) - (a === choice.by) : 0);
      });
      asked[sources[0]] = Date.now();
      arriving = { hash: hash, from: sources[0], at: Date.now(), next: 0, text: "" };
      send("room", { t: "want", hash: hash }, sources[0]);
    }
    function takeApp(from, m) {
      var a = arriving;
      if (!a || a.from !== from || a.hash !== m.hash || a.next !== m.i || typeof m.text !== "string") return;
      a.text += m.text;
      a.next++;
      a.at = Date.now();
      if (a.text.length > MAX_APP) arriving = null;
      else if (a.next === m.of) {
        arriving = null;
        if (K.hash(a.text) !== a.hash) return;
        apps[a.hash] = a.text;
        fetchApp();
      }
    }

    // ---- upkeep ----

    function tick() {
      var now = Date.now(), keys = everyone();
      keys.forEach(function (key) {
        if (key === me) return;
        var p = peer(key);
        if (p.link) {
          if (now - p.heard > SILENT_MS) p.link.close();
          return;
        }
        if (busy(p) || now < p.next) return;
        p.next = now + Math.min(RETRY_MS * Math.pow(1.5, p.tries++), record ? RETRY_MAX_MS : RETRY_JOINING_MS) * (1 + Math.random() / 2);
        if (me < key && record) attempt(key, K.random(8), null);
        else note(key, { k: "hello", fresh: !record, age: Date.now() - started });
      });
      fetchAppIfMissing();
    }
    function fetchAppIfMissing() {
      if (record && record.app && !apps[record.app.hash]) fetchApp();
    }
    function stop() {
      over = true;
      clearInterval(ticker);
      clearInterval(pinger);
      relays.stop();
      Object.keys(peers).forEach(drop);
    }

    /**
     * The screen that keeps an app's time and settles who was first: the
     * earliest display that is linked, or any player when there is none.
     */
    function lead() {
      if (!record) return null;
      var displays = record.members.filter(function (m) { return m.role === "display"; });
      for (var i = 0; i < displays.length; i++) {
        if (displays[i].key === me || linked(displays[i].key)) return displays[i].key;
        // A device that has just arrived waits for its links before it takes charge.
        if (Date.now() - started < SETTLE_MS) return null;
      }
      return everyone().filter(function (key) {
        return member(key).role === "player" && (key === me || linked(key));
      }).sort()[0] || null;
    }

    /**
     * Which part of the app each device shows. The owner can pick for a screen.
     * Otherwise the first part goes to the earliest screen, and the last to everyone else.
     */
    function partFor(m) {
      var parts = record && record.app ? record.app.parts : [];
      if (!parts.length) return null;
      function picked(one) { return parts.indexOf(one.part) >= 0; }
      if (picked(m)) return m.part;
      var free = record.members.filter(function (one) { return one.role === "display" && !picked(one); })[0];
      var taken = record.members.some(function (one) { return one.part === parts[0]; });
      return !taken && free && free.key === m.key ? parts[0] : parts[parts.length - 1];
    }

    var relays = net.meet(options.device, onNote);
    adopt(options.signed);
    if (options.entries && record && record.app) store.merge(options.entries);
    ready = true;
    var ticker = setInterval(tick, 500);
    var pinger = setInterval(ping, PING_MS);

    return {
      me: me,
      publish: publish,
      tell: note,
      stop: stop,
      /** Agents only: runs an app (or none, with null) in the room. */
      choose: function (app) {
        var text = JSON.stringify({ room: room, n: (record.n || 0) + 1, app: app });
        choose({ by: me, text: text, sig: K.sign(options.signer.secret, text) });
      },
      /** Leaves for good, and tells the others so that the owner's phone can cross this device off. */
      leave: function () {
        var text = byeText(me);
        send("room", options.signer ? { t: "bye", by: me, text: text, sig: K.sign(options.signer.secret, text) } : { t: "bye" });
        over = true;
        setTimeout(stop, 300);
      },
      /** Tries every missing link again now. */
      retry: function () {
        Object.keys(peers).forEach(function (key) {
          peers[key].next = peers[key].tries = 0;
        });
      },
      lead: lead,
      record: function () { return record; },
      signed: function () { return signed; },
      app: function () { return record && record.app ? apps[record.app.hash] || null : null; },
      addApp: function (html) {
        var hash = K.hash(html);
        apps[hash] = html;
        return hash;
      },
      entries: function () { return store.all(); },
      values: function () { return store.values(); },
      people: function () {
        return everyone().map(function (key) {
          var m = member(key) || { key: key, name: "", role: "display", part: null };
          return { key: key, name: m.name, role: m.role, part: partFor(m), me: key === me, linked: key === me || linked(key) };
        });
      },
      set: function (key, value) {
        if (over || !record || !record.app) return;
        var changed = store.set(key, value, me);
        if (!changed.length) return;
        sendEntries(changed);
        on.data(changed);
      },
      live: function (name, data) {
        if (over || !record || !record.app) return;
        var m = { t: "live", run: record.app.run, id: me.slice(0, 12) + tag + ++sent, from: me, name: name, data: data };
        remember(m.id);
        send("live", m);
        on.live(name, data, me);
      }
    };
  };
})(typeof window === "undefined" ? (globalThis.WP = globalThis.WP || {}) : (window.WP = window.WP || {}));
