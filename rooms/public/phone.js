/* The owner's phone. It holds the room's key: it admits screens and chooses
   the app. The room carries on without it. */
(function () {
  "use strict";
  var SAVED = "wallport.room", TAB = "wallport.tab", MAX_PEOPLE = 16, MAX_APP = 1024 * 1024;
  var SCREEN_WORDS = "You choose what runs on it. Apps run in two sealed frames on the screen: they can't load or open web addresses, or read anything saved in its browser.";
  var AGENT_WORDS = "It will be able to change what runs on your screens, and to see and change the app's shared data, even while your phone is away. Only let in an agent that you started yourself.";
  var K = WP.keys, $ = function (id) { return document.getElementById(id); };
  var tab = K.random(8), config = null, room = null, mesh = null, scanned = null, waiting = null, saving = null, stopped = false;

  function read() {
    try { return JSON.parse(localStorage.getItem(SAVED)); } catch (e) { return null; }
  }
  function save() {
    clearTimeout(saving);
    saving = null;
    // A tab that was asleep must not write over what a newer one saved.
    if (!room || !mesh || stopped || localStorage.getItem(TAB) !== tab) return;
    room.signed = mesh.signed();
    room.entries = mesh.entries();
    var record = mesh.record();
    room.apps = {};
    if (record.app && mesh.app()) room.apps[record.app.hash] = mesh.app();
    try {
      localStorage.setItem(SAVED, JSON.stringify(room));
    } catch (e) {
      say("This browser won't save the room, so keep this page open.");
    }
  }
  function saveSoon() {
    if (!saving) saving = setTimeout(save, 400);
  }
  function say(text) {
    $("status").textContent = text;
  }

  // ---- the room ----

  function open() {
    mesh = WP.createMesh(
      { room: room.room, device: room.device, ownerSecret: room.secret, signed: room.signed, entries: room.entries, apps: room.apps },
      WP.realNet(config),
      { change: changed, app: changed, data: saveSoon, live: function () {}, out: function () {} }
    );
  }
  function create(ownerName) {
    var owner = K.newOwner();
    room = { room: owner.room, secret: owner.secret, device: K.newDevice(), signed: null, entries: [], apps: {} };
    open();
    mesh.publish(function (r) {
      r.owner = room.device.key;
      r.ownerName = ownerName;
      r.members = [];
      r.removed = [];
      r.invite = null;
      r.app = null;
      r.ended = false;
    });
  }
  function displays(record) {
    return record.members.filter(function (m) { return m.role === "display"; });
  }
  function changed() {
    if (!mesh || !mesh.record() || stopped) return;
    var record = mesh.record();
    // People who joined by the code are written into the record, so the phone can remove them later.
    var arrived = mesh.people().filter(function (p) {
      return p.role === "player" && !record.members.some(function (m) { return m.key === p.key; });
    }).slice(0, MAX_PEOPLE - record.members.length);
    if (arrived.length) {
      return mesh.publish(function (r) {
        arrived.forEach(function (p) {
          r.members.push({ key: p.key, name: p.name, role: "player", part: null });
        });
      });
    }
    if (waiting && mesh.people().some(function (p) { return p.key === waiting.key && p.linked; })) {
      clearInterval(waiting.timer);
      say(waiting.name + " is in. You can lock your phone at any time: the screens carry on.");
      waiting = null;
    }
    saveSoon();
    draw();
  }

  function row(person) {
    var li = WP.el("li"), who = WP.el("span", "", person.name), link = WP.el("span", "", person.linked ? "Linked directly" : "Not linked right now");
    var record = mesh.record(), parts = record.app ? record.app.parts : [];
    who.className = "who";
    link.className = person.linked ? "link on" : "link";
    who.appendChild(link);
    li.appendChild(who);
    if (person.role === "display" && parts.length > 1) {
      var select = WP.el("select");
      select.setAttribute("aria-label", "What " + person.name + " shows");
      parts.forEach(function (part) {
        var option = WP.el("option", "", part);
        option.selected = part === person.part;
        select.appendChild(option);
      });
      select.onchange = function () {
        var part = select.value;
        mesh.publish(function (r) {
          r.members.forEach(function (m) { if (m.key === person.key) m.part = part; });
        });
      };
      li.appendChild(select);
    }
    var remove = WP.el("button", "", "Remove");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove " + person.name);
    remove.onclick = function () {
      mesh.publish(function (r) {
        r.members = r.members.filter(function (m) { return m.key !== person.key; });
        r.removed = r.removed.concat(person.key).slice(-50);
        // They may still have the old join code, so change it.
        if (person.role === "player" && r.invite) r.invite = K.random(16);
      });
    };
    li.appendChild(remove);
    return li;
  }
  var drawn = "";
  function draw() {
    var record = mesh && mesh.record();
    var has = !!record && !record.ended && record.members.length > 0;
    $("room").hidden = !has;
    $("empty").hidden = has || !!scanned || !!waiting;
    if (!has) return;
    var people = mesh.people().filter(function (p) { return !p.me; });
    // Leave the lists alone unless something changed, so an open menu stays open.
    var now = JSON.stringify([people, record.app, record.invite]);
    if (now === drawn) return;
    drawn = now;
    [["screens", "display"], ["people", "player"], ["agents", "agent"]].forEach(function (list) {
      $(list[0]).textContent = "";
      people.filter(function (p) { return p.role === list[1]; }).forEach(function (p) { $(list[0]).appendChild(row(p)); });
    });
    var linked = people.filter(function (p) { return p.linked; }).length;
    $("reach").textContent = linked ? "This phone is linked directly to " + linked + (linked === 1 ? " device." : " devices.") : "This phone isn't linked to any device right now.";
    $("running").textContent = record.app ? record.app.name + " is running." : "Nothing is running.";
    $("quiz").textContent = record.app && record.app.name === "Buzzer quiz" ? "Restart buzzer quiz" : "Start buzzer quiz";
    $("stop").hidden = !record.app;
    $("invite").textContent = record.invite ? "Stop letting people join" : "Let people join with their phones";
    $("code").hidden = !record.invite;
    if (record.invite) WP.drawCode($("qr"), WP.joinLink(config, room.room, record.invite, room.device.key));
  }

  // ---- adding a screen ----

  function askToAdmit() {
    var record = mesh && mesh.record();
    if (record && record.members.length >= MAX_PEOPLE) {
      scanned = null;
      return say("The room is full. Remove a device to add another.");
    }
    if (record && record.members.some(function (m) { return m.key === scanned.key; })) {
      scanned = null;
      return say("That one is already in your room.");
    }
    $("owner-row").hidden = !!record;
    var agent = !!scanned.sign;
    $("admit-title").textContent = agent ? "Let this agent in?" : "Add this screen?";
    $("name-label").textContent = agent ? "Name for the agent" : "Name for the screen";
    $("admit-words").textContent = agent ? AGENT_WORDS : SCREEN_WORDS;
    $("admit-yes").textContent = agent ? "Let it in" : "Add screen";
    $("name").value = scanned.name || "Screen " + (record ? displays(record).length + 1 : 1);
    $("admit").hidden = false;
    draw();
  }
  $("admit").onsubmit = function (event) {
    event.preventDefault();
    var screen = scanned, name = $("name").value.trim() || (screen.sign ? "Agent" : "Screen");
    if (!mesh) create($("owner").value.trim() || "Phone");
    scanned = null;
    $("admit").hidden = true;
    mesh.publish(function (r) {
      if (screen.sign) r.members.push({ key: screen.key, name: name, role: "agent", part: null, sign: screen.sign });
      else r.members.push({ key: screen.key, name: name, role: "display", part: null });
    });
    say("Linking to " + name + "…");
    var tries = 0;
    function welcome() {
      if (++tries > 20) {
        clearInterval(waiting.timer);
        waiting = null;
        return say(name + " didn't answer. If it is still waiting, remove it here and scan a new code.");
      }
      mesh.tell(screen.key, { k: "welcome", secret: screen.secret });
    }
    if (waiting) clearInterval(waiting.timer);
    waiting = { key: screen.key, name: name, timer: setInterval(welcome, 1500) };
    setTimeout(welcome, 300);
    save();
    draw();
  };
  $("not-now").onclick = function () {
    scanned = null;
    $("admit").hidden = true;
    draw();
  };

  // ---- apps ----

  function run(html, fallback) {
    if (html.length > MAX_APP) return say("That file is too big. An app can be up to 1 MB.");
    mesh.addApp(html);
    mesh.publish(function (r) { r.app = WP.describeApp(html, fallback); });
    say("");
  }
  $("quiz").onclick = function () {
    fetch("apps/quiz.html").then(function (r) {
      if (!r.ok) throw new Error();
      return r.text();
    }).then(function (html) { run(html, "Buzzer quiz"); }, function () { say("Couldn't load the quiz. Check your connection and try again."); });
  };
  $("file").onchange = function () {
    var file = $("file").files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      run(String(reader.result), file.name);
      $("file").value = "";
    };
    reader.readAsText(file);
  };
  $("stop").onclick = function () {
    mesh.publish(function (r) { r.app = null; });
  };
  $("invite").onclick = function () {
    mesh.publish(function (r) { r.invite = r.invite ? null : K.random(16); });
  };

  var sure = 0;
  $("end").onclick = function () {
    if (Date.now() - sure > 4000) {
      sure = Date.now();
      $("end").textContent = "Tap again to end it";
      setTimeout(function () { $("end").textContent = "End the room"; }, 4000);
      return;
    }
    sure = 0;
    $("end").textContent = "End the room";
    mesh.publish(function (r) { r.ended = true; });
    var old = mesh;
    clearTimeout(saving);
    saving = room = mesh = null;
    localStorage.removeItem(SAVED);
    // A moment for the news to reach the screens.
    setTimeout(old.stop, 1000);
    say("The room has ended.");
    draw();
  };

  // ---- one tab at a time: scanning a second screen opens a second tab ----

  function start() {
    stopped = false;
    try { localStorage.setItem(TAB, tab); } catch (e) {}
    $("elsewhere").hidden = true;
    room = read();
    if (room) {
      open();
      changed();
    }
    if (scanned) askToAdmit();
    draw();
  }
  addEventListener("storage", function (event) {
    if (event.key !== TAB || event.newValue === tab || stopped) return;
    stopped = true;
    if (mesh) mesh.stop();
    if (waiting) clearInterval(waiting.timer);
    waiting = mesh = room = null;
    $("room").hidden = $("empty").hidden = $("admit").hidden = true;
    $("elsewhere").hidden = false;
    say("");
  });
  $("here").onclick = start;
  addEventListener("pagehide", save);

  function agentName(text) {
    try { return decodeURIComponent(text).slice(0, 24); } catch (e) { return "Agent"; }
  }
  function readScan() {
    // A screen's code starts with s. An agent's starts with a, and adds its signing key and a name to suggest.
    var found = /^#(?:s=([\w-]{43})\.([\w-]{22})|a=([\w-]{43})\.([\w-]{22})\.([\w-]{43})\.([\w%.~-]{1,80}))$/.exec(location.hash);
    // Take the one-time secret out of the address bar and the history.
    if (location.hash) history.replaceState(null, "", location.pathname);
    if (found) scanned = found[1] ? { key: found[1], secret: found[2] } : { key: found[3], secret: found[4], sign: found[5], name: agentName(found[6]) };
    return !!found;
  }
  addEventListener("hashchange", function () {
    if (readScan() && !stopped) askToAdmit();
  });

  if (!window.RTCPeerConnection) return say("This browser is too old to link to other devices.");
  readScan();
  WP.loadConfig().then(function (c) {
    config = c;
    $("address").textContent = document.querySelector(".address").textContent = c.address;
    start();
    setInterval(function () { if (mesh) changed(); }, 1000);
    WP.onReturn(function () { if (mesh) mesh.retry(); });
  });
})();
