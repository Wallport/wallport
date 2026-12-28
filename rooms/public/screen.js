/* A screen: shows a code, waits for a phone to admit it, then runs the room. */
(function () {
  "use strict";
  var intro = document.getElementById("intro"), trouble = document.getElementById("trouble"), full = document.getElementById("full");

  if (!window.RTCPeerConnection) {
    trouble.textContent = "This browser is too old to link to other devices.";
    return;
  }
  if (!document.documentElement.requestFullscreen) full.hidden = true;
  full.onclick = function () {
    document.documentElement.requestFullscreen().then(null, function () {});
  };

  WP.loadConfig().then(function (config) {
    function enter(member, isNew) {
      intro.hidden = true;
      WP.enterRoom(config, member, isNew, function () {
        intro.hidden = false;
        wait();
      });
    }
    function wait() {
      // A new key each time, so nobody can follow this screen from one room to the next.
      var device = WP.keys.newDevice();
      var welcome = WP.awaitWelcome(config, device, function (up) {
        trouble.textContent = up ? "" : "Can't reach any of the relays that introduce devices. Trying again…";
      }, function (room, signed) {
        enter({ room: room, device: device, signed: signed, role: "display" }, true);
      });
      WP.drawCode(document.getElementById("qr"), config.address + "phone.html#s=" + device.key + "." + welcome.secret);
    }
    var saved = WP.savedMember.read();
    if (saved && saved.role === "display") enter(saved, false);
    else wait();
  });
})();
