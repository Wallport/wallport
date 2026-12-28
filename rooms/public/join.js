/* A person joining with their own phone, from the code on a screen. */
(function () {
  "use strict";
  var intro = document.getElementById("intro"), form = document.getElementById("form"), trouble = document.getElementById("trouble");
  var KEY = "[A-Za-z0-9_-]", found = new RegExp("^#j=(" + KEY + "{43})\\.(" + KEY + "{22})\\.(" + KEY + "{43})$").exec(location.hash);
  var WHY = { ended: "The room has ended.", removed: "You are no longer in the room.", left: "You have left the room." };

  function fail(text) {
    trouble.textContent = text;
    form.hidden = true;
  }
  if (!window.RTCPeerConnection) return fail("This browser is too old to link to other devices.");

  var config = WP.loadConfig();
  function enter(member) {
    intro.hidden = true;
    config.then(function (c) {
      WP.enterRoom(c, member, false, function (why) {
        intro.hidden = false;
        trouble.textContent = WHY[why] || "";
      });
    });
  }
  // Set at once, not after the settings load, or an early press would submit the form for real.
  form.onsubmit = function (event) {
    event.preventDefault();
    var name = document.getElementById("name").value.trim();
    if (!name || intro.hidden) return;
    var device = WP.keys.newDevice();
    enter({ room: found[1], device: device, pass: WP.keys.makePass(found[2], device.key, name), contact: found[3], role: "player" });
  };
  var saved = WP.savedMember.read();
  if (saved && saved.role === "player" && (!found || saved.room === found[1])) return enter(saved);
  if (!found) fail("Scan the join code on a screen to come in.");
})();
