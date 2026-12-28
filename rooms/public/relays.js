/* How devices find each other before they have a link: short sealed notes,
   passed on by several public Nostr relays at once. Relays do not store them. A
   relay sees a tag, a throwaway key and sealed bytes. Any one relay is enough. */
(function (WP) {
  "use strict";
  // An ephemeral kind: relays pass it on and do not keep it.
  var KIND = 25050, HOLD_MS = 8000, WAIT_MS = 1000, WAIT_MAX_MS = 60000, CONNECT_MS = 8000;
  var K = WP.keys;

  function hex(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    return out;
  }
  /** Where a device listens. A hash, so a relay is not told the device's key. */
  function tagFor(key) {
    return K.hash("wallport note " + key);
  }

  /** Signs an event as Nostr asks (NIP-01), with a key made for this page alone. */
  WP.nostrEvent = function (secret, tag, content, now) {
    var event = {
      pubkey: hex(nostrCrypto.schnorr.getPublicKey(secret)),
      created_at: Math.floor(now / 1000),
      kind: KIND,
      tags: [["t", tag]],
      content: content
    };
    var id = nostrCrypto.sha256(new TextEncoder().encode(JSON.stringify([0, event.pubkey, event.created_at, KIND, event.tags, content])));
    event.id = hex(id);
    event.sig = hex(nostrCrypto.schnorr.sign(id, secret));
    return event;
  };

  /**
   * Listens for notes to `device` on every relay, for as long as the page is open.
   * `onState(up)` hears when the first relay opens and when the last one drops.
   */
  WP.connectRelays = function (config, device, onNote, onState) {
    var secret = nostrCrypto.schnorr.utils.randomSecretKey(), mine = tagFor(device.key);
    var relays = config.relays.map(function (url) { return { url: url, socket: null, open: false, wait: WAIT_MS, timer: 0 }; });
    var recent = [], seen = {}, seenList = [], stopped = false, wasUp = null;
    // The outer seal's key belongs to nobody, so a relay can't tell who a note is from.
    function wrap(to, note) { return K.seal(K.newDevice(), to, note); }

    function state() {
      var up = relays.some(function (r) { return r.open; });
      // Don't report trouble while the first tries are still under way.
      var trying = wasUp === null && relays.some(function (r) { return r.socket && r.socket.readyState === 0; });
      if (stopped || up === wasUp || (!up && trying)) return;
      wasUp = up;
      if (onState) onState(up);
    }
    function heard(text) {
      var message;
      try { message = JSON.parse(text); } catch (e) { return; }
      var event = message && message[0] === "EVENT" && message[2];
      // The same note arrives from each relay. Take the first.
      if (stopped || !event || typeof event.content !== "string" || seen[event.id]) return;
      seen[event.id] = true;
      seenList.push(event.id);
      if (seenList.length > 500) delete seen[seenList.shift()];
      var opened = K.unseal(device, event.content);
      if (opened && typeof opened.body === "string") onNote(opened.body);
    }
    function connect(r) {
      var socket, done = false, patience;
      function down() {
        if (done) return;
        done = true;
        clearTimeout(patience);
        r.open = false;
        if (stopped) return;
        state();
        r.timer = setTimeout(function () { connect(r); }, r.wait * (1 + Math.random() / 2));
        r.wait = Math.min(r.wait * 2, WAIT_MAX_MS);
      }
      try {
        socket = r.socket = new WebSocket(r.url);
      } catch (e) {
        return down();
      }
      patience = setTimeout(function () {
        down();
        socket.close();
      }, CONNECT_MS);
      socket.onopen = function () {
        if (done || stopped) return socket.close();
        clearTimeout(patience);
        r.open = true;
        r.since = Date.now();
        socket.send(JSON.stringify(["REQ", "notes", { kinds: [KIND], "#t": [mine] }]));
        // Notes sent while this relay was still opening.
        recent.forEach(function (n) {
          if (Date.now() - n.at < HOLD_MS) socket.send(n.text);
        });
        state();
      };
      socket.onmessage = function (event) { heard(event.data); };
      socket.onclose = function () {
        // Only a connection that lasted earns a quick return.
        if (r.open && Date.now() - r.since > 30000) r.wait = WAIT_MS;
        down();
      };
    }
    function retryNow() {
      relays.forEach(function (r) {
        if (r.open || stopped || (r.socket && r.socket.readyState === 0)) return;
        clearTimeout(r.timer);
        r.wait = WAIT_MS;
        connect(r);
      });
    }

    if (!relays.length) setTimeout(state, 0);
    relays.forEach(connect);
    addEventListener("online", retryNow);
    return {
      send: function (to, note) {
        var event = WP.nostrEvent(secret, tagFor(to), wrap(to, note), Date.now() + (config.clock || 0));
        var text = JSON.stringify(["EVENT", event]);
        recent = recent.filter(function (n) { return Date.now() - n.at < HOLD_MS; }).concat({ at: Date.now(), text: text });
        relays.forEach(function (r) {
          if (r.open && r.socket.readyState === 1) r.socket.send(text);
        });
      },
      stop: function () {
        stopped = true;
        removeEventListener("online", retryNow);
        relays.forEach(function (r) {
          clearTimeout(r.timer);
          if (r.socket) r.socket.close();
        });
      }
    };
  };
})(typeof window === "undefined" ? (globalThis.WP = globalThis.WP || {}) : (window.WP = window.WP || {}));
