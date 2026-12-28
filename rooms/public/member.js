/* What every member's page shares, and the view of a screen or player that is
   in a room. */
(function (WP) {
  "use strict";
  var SAVED = "wallport.member", NOTICE_MS = 6000;

  WP.el = function (tag, id, text) {
    var el = document.createElement(tag);
    if (id) el.id = id;
    if (text) el.textContent = text;
    return el;
  };

  /** Draws `link` as a code to scan. The code is a link too, for anyone with no camera to hand. */
  WP.drawCode = function (anchor, link) {
    if (anchor.href === link) return;
    var code = qrcode(0, "L"), path = "";
    code.addData(link);
    code.make();
    var n = code.getModuleCount();
    for (var y = 0; y < n; y++) {
      for (var x = 0; x < n; x++) if (code.isDark(y, x)) path += "M" + x + " " + y + "h1v1h-1z";
    }
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 " + n + " " + n);
    svg.setAttribute("shape-rendering", "crispEdges");
    var dots = document.createElementNS("http://www.w3.org/2000/svg", "path");
    dots.setAttribute("d", path);
    dots.setAttribute("fill", "#000");
    svg.appendChild(dots);
    anchor.textContent = "";
    anchor.appendChild(svg);
    anchor.href = link;
    anchor.target = "_blank";
    anchor.rel = "noopener";
  };

  /** The settings in config.json. `address` is where other devices should open Wallport. */
  WP.loadConfig = function () {
    var here = location.href.replace(/[^/]*([?#].*)?$/, ""), clock = 0;
    return fetch("config.json", { cache: "no-store" }).then(function (r) {
      var out = Date.parse(r.headers.get("date")) - Date.now();
      // Relays refuse a note whose time is far out, and a TV's clock often is.
      if (Math.abs(out) > 15 * 60000) clock = out;
      return r.json();
    }).then(null, function () { return {}; }).then(function (c) {
      var local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
      return {
        stun: c.stun || [],
        ip: c.ip || null,
        clock: clock,
        // A relay can be on the page's own server, written without a host.
        relays: (c.relays || []).map(function (r) { return new URL(r, here).href.replace(/^http/, "ws"); }),
        address: (c.fixed || local) && c.address ? c.address : here
      };
    });
  };
  WP.joinLink = function (config, room, invite, contact) {
    return config.address + "join.html#j=" + room + "." + invite + "." + contact;
  };

  WP.realNet = function (config, onState) {
    return {
      meet: function (device, onNote) { return WP.connectRelays(config, device, onNote, onState); },
      link: function (events) { return WP.createLink(config, events); }
    };
  };

  /** Kept for this tab only, so that a reload does not lose the room. Closing the tab forgets it. */
  WP.savedMember = {
    read: function () {
      try { return JSON.parse(sessionStorage.getItem(SAVED)); } catch (e) { return null; }
    },
    write: function (value) {
      try { sessionStorage.setItem(SAVED, JSON.stringify(value)); } catch (e) {}
    },
    clear: function () {
      try { sessionStorage.removeItem(SAVED); } catch (e) {}
    }
  };

  /** Runs `fn` when the device is back: its network returned, or its page was opened again. */
  WP.onReturn = function (fn) {
    addEventListener("online", fn);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) fn();
    });
  };

  function keepAwake() {
    if (!navigator.wakeLock) return;
    navigator.wakeLock.request("screen").then(null, function () {});
  }

  /**
   * Shows the room. `member` is what savedMember keeps: room, device, role and
   * either signed or pass and contact. `out(why)` runs when the room is over for
   * this device.
   */
  WP.enterRoom = function (config, member, isNew, out) {
    var root = WP.el("div", "room"), middle = WP.el("div", "middle"), stageBox = WP.el("div", "stage");
    var cover = WP.el("div", "cover"), side = WP.el("aside", "side"), strip = WP.el("footer", "strip");
    var title = WP.el("h1"), words = WP.el("p"), code = WP.el("a"), links = WP.el("span", "links"), leave = WP.el("button", "", "Leave");
    code.setAttribute("aria-label", "Code to join the room");
    side.appendChild(code);
    side.appendChild(WP.el("p", "", "Scan to join in"));
    side.hidden = true;
    cover.setAttribute("role", "status");
    cover.appendChild(title);
    cover.appendChild(words);
    stageBox.appendChild(cover);
    middle.appendChild(stageBox);
    middle.appendChild(side);
    leave.type = "button";
    strip.appendChild(links);
    strip.appendChild(leave);
    root.appendChild(middle);
    root.appendChild(strip);
    document.body.appendChild(root);

    var mesh = null, running = false, noticeUntil = isNew && member.role === "display" ? Date.now() + NOTICE_MS : 0;
    var stage = WP.createStage(stageBox, function () { return mesh; }, function (up) {
      running = up;
      draw();
    });

    function draw() {
      if (!mesh) return;
      var record = mesh.record();
      var others = mesh.people().filter(function (p) { return !p.me && p.linked; }).map(function (p) { return p.name; });
      links.className = others.length ? "" : "alone";
      links.textContent = others.length ? "Linked directly to " + others.length + ": " + others.join(", ") : "Not linked to anyone yet";
      if (!record) {
        title.textContent = "Joining…";
        words.textContent = "Looking for the screen you scanned. Keep it on, and stay online.";
        return;
      }
      var notice = Date.now() < noticeUntil;
      cover.hidden = running && !notice;
      if (notice) {
        title.textContent = "This screen is now in " + record.ownerName + "'s room";
        words.textContent = "Whoever holds that phone decides what runs here. Apps run in two sealed frames: they can't load or open web addresses, or read anything saved in this browser.";
      } else {
        title.textContent = record.app ? "Getting " + record.app.name + "…" : "You're in " + record.ownerName + "'s room";
        words.textContent = record.app ? "It comes straight from the other devices." : "Waiting for an app to be started from the phone.";
      }
      var first = record.members.filter(function (m) { return m.role === "display"; })[0];
      side.hidden = !(record.invite && first && first.key === mesh.me);
      if (!side.hidden) WP.drawCode(code, WP.joinLink(config, member.room, record.invite, mesh.me));
    }
    function changed() {
      if (!mesh) return;
      if (mesh.signed()) {
        member.signed = mesh.signed();
        WP.savedMember.write(member);
      }
      if (Date.now() >= noticeUntil) stage.update();
      stage.people();
      draw();
    }
    function finish(why) {
      clearInterval(timer);
      WP.savedMember.clear();
      stage.clear();
      if (mesh && why === "left") mesh.leave();
      else if (mesh) mesh.stop();
      document.body.removeChild(root);
      out(why);
    }

    WP.savedMember.write(member);
    mesh = WP.createMesh(
      { room: member.room, device: member.device, signed: member.signed, pass: member.pass, contact: member.contact },
      WP.realNet(config),
      { change: changed, app: changed, data: stage.data, live: stage.live, out: finish }
    );
    changed();
    var timer = setInterval(changed, 1000);

    var sure = 0;
    leave.onclick = function () {
      if (Date.now() - sure < 4000) return finish("left");
      sure = Date.now();
      leave.textContent = "Tap again to leave";
      setTimeout(function () { leave.textContent = "Leave"; }, 4000);
    };
    keepAwake();
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) keepAwake();
    });
    WP.onReturn(function () { mesh.retry(); });
  };
})(window.WP);
