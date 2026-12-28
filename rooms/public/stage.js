/* Runs the room's app inside two sealed frames, and is the app's only way out:
   it passes the app's reads and writes to the mesh. */
(function (WP) {
  "use strict";
  var BURST = 120, PER_SECOND = 60, MAX_LIVE = 4096;

  /** Runs inside the app's own frame, before any of the app's code. */
  function client(start) {
    var gone = ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection", "RTCDataChannel", "WebTransport"];
    for (var i = 0; i < gone.length; i++) {
      try {
        Object.defineProperty(window, gone[i], { value: undefined, configurable: false, writable: false });
      } catch (e) {}
    }
    var outer = parent, data = start.data, people = start.people;
    var fns = { change: [], live: [], people: [] };
    function tell(op, m) {
      m.wallport = "from-app";
      m.op = op;
      outer.postMessage(m, "*");
    }
    function call(kind, args) {
      fns[kind].slice().forEach(function (fn) {
        try { fn.apply(null, args); } catch (e) { setTimeout(function () { throw e; }, 0); }
      });
    }
    function copy(v) { return v === undefined ? null : JSON.parse(JSON.stringify(v)); }
    var api = {
      me: start.me,
      lead: start.lead,
      people: function () { return copy(people); },
      get: function (key) { return copy(data[key]); },
      all: function () { return copy(data); },
      set: function (key, value) {
        value = copy(value);
        if (value === null) delete data[key]; else data[key] = value;
        tell("set", { key: String(key), value: value });
      },
      send: function (name, value) { tell("live", { name: String(name), data: copy(value) }); },
      onChange: function (fn) { fns.change.push(fn); },
      onMessage: function (fn) { fns.live.push(fn); },
      onPeople: function (fn) { fns.people.push(fn); }
    };
    addEventListener("message", function (event) {
      var m = event.data;
      if (event.source !== outer || !m || m.wallport !== "to-app") return;
      if (m.op === "data") {
        m.entries.forEach(function (e) {
          if (e[1] === null) delete data[e[0]]; else data[e[0]] = e[1];
        });
        m.entries.forEach(function (e) { call("change", [e[0], copy(e[1])]); });
      } else if (m.op === "live") {
        call("live", [m.name, m.data, m.from]);
      } else if (m.op === "people") {
        people = m.people;
        api.me = m.me;
        api.lead = m.lead;
        call("people", [copy(people)]);
      }
    });
    addEventListener("DOMContentLoaded", function () { tell("ready", {}); });
    window.wallport = api;
  }

  function withClient(html, start) {
    var json = JSON.stringify(start).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    var script = "<script>(" + client.toString() + ")(" + json + ")<\/script>";
    var at = /^\s*(<!doctype[^>]*>)?\s*(<html[^>]*>)?\s*(<head[^>]*>)?/i.exec(html)[0].length;
    return html.slice(0, at) + script + html.slice(at);
  }

  /** An app sees short ids, never the keys behind them. */
  function shortId(key) {
    return key.slice(0, 12);
  }

  /** `box` is the element to fill. `mesh()` returns the mesh. `onState(running)` hears when an app is up. */
  WP.createStage = function (box, mesh, onState) {
    var current = null, coming = null, told = "";

    function view() {
      var m = mesh(), lead = m.lead(), mine = null;
      var parts = m.record().app ? m.record().app.parts : [];
      var people = m.people().filter(function (p) { return p.role !== "owner"; }).map(function (p) {
        // The first part goes only to a screen that was given it. Everyone else takes the last.
        var part = parts.indexOf(p.part) >= 0 ? p.part : parts[parts.length - 1] || null;
        var out = { id: shortId(p.key), name: p.name, role: p.role, part: part, here: p.linked };
        if (p.me) mine = out;
        return out;
      });
      return { me: mine, people: people, lead: lead === m.me };
    }
    function post(frame, message) {
      message.wallport = "to-app";
      if (frame && frame.running) frame.el.contentWindow.postMessage(message, "*");
    }
    function remove(frame) {
      if (!frame) return;
      clearTimeout(frame.timer);
      if (frame.el.parentNode) frame.el.parentNode.removeChild(frame.el);
    }
    function show(frame) {
      if (coming !== frame) return;
      var before = current;
      current = frame;
      coming = null;
      clearTimeout(frame.timer);
      frame.el.className = "app shown";
      remove(before);
      onState(true);
    }
    function clear() {
      remove(coming);
      remove(current);
      coming = current = null;
      onState(false);
    }
    function update() {
      var record = mesh().record();
      if (!record || !record.app) {
        if (current || coming) clear();
        return;
      }
      var html = mesh().app(), run = record.app.run;
      if (!html || (coming && coming.run === run) || (!coming && current && current.run === run)) return;
      remove(coming);
      // The app that is up stays up until the next one has loaded behind it.
      var el = document.createElement("iframe");
      el.setAttribute("sandbox", "allow-scripts");
      el.title = record.app.name;
      el.className = "app";
      el.src = "/frame.html";
      var frame = (coming = { el: el, run: run, html: html, running: false, allowance: BURST, last: Date.now(), timer: 0 });
      frame.timer = setTimeout(function () { show(frame); }, 8000);
      box.appendChild(el);
    }

    addEventListener("message", function (event) {
      var m = event.data;
      var frame = [current, coming].filter(function (f) { return f && f.el.contentWindow === event.source; })[0];
      if (!frame || !m) return;
      if (m.wallport === "frame-ready" && !frame.running) {
        var start = view();
        start.data = mesh().values();
        frame.running = true;
        frame.el.contentWindow.postMessage({ wallport: "run", html: withClient(frame.html, start) }, "*");
      } else if (m.wallport === "stopped") {
        frame.running = false;
        frame.el.className = "app";
        onState(false);
      } else if (m.wallport === "from-app") {
        if (m.op === "ready") return show(frame);
        var now = Date.now();
        frame.allowance = Math.min(BURST, frame.allowance + ((now - frame.last) / 1000) * PER_SECOND);
        frame.last = now;
        // A new app may not write until it is the one on show, so a run's data is only ever its own.
        if (frame.allowance < 1 || frame.run !== (mesh().record().app || {}).run) return;
        frame.allowance -= 1;
        if (m.op === "set" && typeof m.key === "string") mesh().set(m.key, m.value);
        else if (m.op === "live" && typeof m.name === "string" && JSON.stringify(m.data || null).length <= MAX_LIVE) mesh().live(m.name, m.data);
      }
    });

    return {
      update: update,
      clear: clear,
      /** Tells the app who is here, when that changes. */
      people: function () {
        if (!mesh() || !mesh().record()) return;
        var now = view(), text = JSON.stringify(now);
        if (text === told) return;
        told = text;
        now.op = "people";
        [current, coming].forEach(function (frame) { post(frame, now); });
      },
      data: function (entries) {
        entries = entries.map(function (e) { return [e[0], e[1]]; });
        [current, coming].forEach(function (frame) { post(frame, { op: "data", entries: entries }); });
      },
      live: function (name, data, from) {
        [current, coming].forEach(function (frame) { post(frame, { op: "live", name: name, data: data, from: shortId(from) }); });
      }
    };
  };
})(typeof window === "undefined" ? (globalThis.WP = globalThis.WP || {}) : (window.WP = window.WP || {}));
