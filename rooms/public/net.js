/* The two ways a device reaches another: sealed notes through the meeting
   point, only to get introduced, and then a direct WebRTC link. */
(function (WP) {
  "use strict";
  var GATHER_MS = 700, GATHER_MAX_MS = 3000;

  /** Listens at this device's key. Keeps trying for as long as the page is open. */
  WP.connectMeeting = function (key, onNote, onState) {
    var socket = null, stopped = false, wait = 500, timer;
    var api = {
      ip: null,
      up: false,
      send: function (to, note) {
        if (socket && socket.readyState === 1) socket.send(JSON.stringify({ t: "send", to: to, note: note }));
      },
      stop: function () {
        stopped = true;
        clearTimeout(timer);
        if (socket) socket.close();
      }
    };
    function open() {
      socket = new WebSocket(location.origin.replace(/^http/, "ws") + "/meet");
      socket.onopen = function () {
        wait = 500;
        socket.send(JSON.stringify({ t: "listen", at: key }));
        api.up = true;
        if (onState) onState(true);
      };
      socket.onmessage = function (event) {
        var message = JSON.parse(event.data);
        if (message.t === "you") api.ip = message.ip;
        else if (message.t === "note") onNote(message.note);
      };
      socket.onclose = function () {
        api.up = false;
        if (stopped) return;
        if (onState) onState(false);
        timer = setTimeout(open, wait);
        wait = Math.min(wait * 2, 8000);
      };
    }
    open();
    return api;
  };

  /**
   * Browsers hide a device's address behind a made-up .local name, which many
   * networks and TVs cannot look up. The meeting point told this device its own
   * address, so offer that as well. It travels sealed, like the rest.
   */
  WP.addAddress = function (sdp, ip) {
    if (!ip) return sdp;
    return sdp.replace(/^(a=candidate:\S+ \d+ udp \d+ )\S+\.local( .*)$/gim, function (line, before, after) {
      return line + "\r\n" + before + ip + after;
    });
  };

  /** One direct link. `events` has signal(sdp), open(), message(channel, data) and close(). */
  WP.createLink = function (config, events) {
    var pc = new RTCPeerConnection({ iceServers: config.stun && config.stun.length ? [{ urls: config.stun }] : [] });
    var closed = false, opened = false;
    // Two channels, so a large app on its way does not hold up a tap.
    var room = pc.createDataChannel("room", { negotiated: true, id: 1 });
    var live = pc.createDataChannel("live", { negotiated: true, id: 2 });

    function close() {
      if (closed) return;
      closed = true;
      pc.close();
      events.close();
    }
    function check() {
      if (!opened && !closed && room.readyState === "open" && live.readyState === "open") {
        opened = true;
        events.open();
      }
    }
    [room, live].forEach(function (channel) {
      channel.onopen = check;
      channel.onclose = close;
      channel.onmessage = function (event) {
        if (!closed) events.message(channel.label, event.data);
      };
    });
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") close();
    };

    /** Waits for this device's addresses, then hands over one complete description. */
    function describe() {
      var done = false, timer;
      function finish() {
        if (done || closed) return;
        done = true;
        clearTimeout(timer);
        events.signal(WP.addAddress(pc.localDescription.sdp, config.ip()));
      }
      timer = setTimeout(finish, GATHER_MAX_MS);
      pc.onicecandidate = function (event) {
        if (!event.candidate) return finish();
        clearTimeout(timer);
        timer = setTimeout(finish, GATHER_MS);
      };
    }
    return {
      offer: function () {
        describe();
        pc.createOffer().then(function (d) { return pc.setLocalDescription(d); }).then(null, close);
      },
      answer: function (sdp) {
        describe();
        pc.setRemoteDescription({ type: "offer", sdp: sdp })
          .then(function () { return pc.createAnswer(); })
          .then(function (d) { return pc.setLocalDescription(d); })
          .then(null, close);
      },
      accept: function (sdp) {
        pc.setRemoteDescription({ type: "answer", sdp: sdp }).then(null, close);
      },
      send: function (channel, text) {
        try {
          (channel === "live" ? live : room).send(text);
        } catch (e) {
          close();
        }
      },
      close: close
    };
  };
})(typeof window === "undefined" ? (globalThis.WP = globalThis.WP || {}) : (window.WP = window.WP || {}));
