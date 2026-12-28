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

  WP.loadConfig().then(function (config) {
    function enter(member) {
      intro.hidden = true;
      WP.enterRoom(config, member, false, function (why) {
        intro.hidden = false;
        trouble.textContent = WHY[why] || "";
      });
    }
    var saved = WP.savedMember.read();
    if (saved && saved.role === "player" && (!found || saved.room === found[1])) return enter(saved);
    if (!found) return fail("Scan the join code on a screen to come in.");
    form.onsubmit = function (event) {
      event.preventDefault();
      var name = document.getElementById("name").value.trim();
      if (!name) return;
      var device = WP.keys.newDevice();
      enter({ room: found[1], device: device, pass: WP.keys.makePass(found[2], device.key, name), contact: found[3], role: "player" });
    };
  });
})();
