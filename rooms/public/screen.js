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
      // A new key and a new one-time secret each time, so an old code admits nobody.
      var device = WP.keys.newDevice(), secret = WP.keys.random(16);
      var meeting = WP.connectMeeting(device.key, function (note) {
        var opened = WP.keys.unseal(device, note), body = opened && opened.body;
        if (!body || body.k !== "welcome" || body.secret !== secret) return;
        var record = WP.readRecord(body.room, body.signed);
        if (!record || record.owner !== opened.from) return;
        if (!record.members.some(function (m) { return m.key === device.key; })) return;
        meeting.stop();
        enter({ room: body.room, device: device, signed: body.signed, role: "display" }, true);
      }, function (up) {
        trouble.textContent = up ? "" : "Can't reach the address this page came from. Trying again…";
      });
      WP.drawCode(document.getElementById("qr"), config.address + "/phone#s=" + device.key + "." + secret);
    }
    var saved = WP.savedMember.read();
    if (saved && saved.role === "display") enter(saved, false);
    else wait();
  });
})();
