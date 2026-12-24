// The Wallport display shell. It is the only thing the display's browser ever
// navigates to: it pairs the display, holds the connection to the server, and
// shows each page in a sandboxed frame. Written for old wall-mounted browsers,
// so it avoids newer syntax and has no dependencies.
(function () {
  "use strict";

  var STORE_KEY = "wallport.display";
  var LOAD_TIMEOUT_MS = 12000;
  var STATUS_EVERY_MS = 20000;

  var root = document.getElementById("root");
  var notice = document.getElementById("notice");
  var noticeLabel = document.getElementById("notice-label");
  var noticeCode = document.getElementById("notice-code");
  var noticeScan = document.getElementById("notice-scan");
  var noticeHint = document.getElementById("notice-hint");
  var stage = document.getElementById("stage");
  var offline = document.getElementById("offline");

  var socket = null;
  var retryMs = 1000;
  var shown = null; // { pageId, version, frame } currently on screen
  var loading = null; // { pageId, version, frame, timer } being loaded behind it
  var failures = 0;

  // ---- identity -------------------------------------------------------------

  function identity() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    } catch (e) {
      return null;
    }
  }

  function viewport() {
    return { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 };
  }

  function register() {
    return fetch("/api/displays", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ viewport: viewport() }),
    }).then(function (response) {
      if (!response.ok) throw new Error("register failed: " + response.status);
      return response.json().then(function (me) {
        localStorage.setItem(STORE_KEY, JSON.stringify(me));
        return me;
      });
    });
  }

  // ---- connection -----------------------------------------------------------

  function connect() {
    var me = identity();
    var ready = me ? Promise.resolve(me) : register();
    ready.then(open, retry);
  }

  function open(me) {
    var scheme = location.protocol === "https:" ? "wss://" : "ws://";
    var ws = new WebSocket(scheme + location.host + "/ws");
    socket = ws;
    ws.onopen = function () {
      retryMs = 1000;
      offline.hidden = true;
      ws.send(JSON.stringify({ type: "hello", id: me.id, token: me.token, viewport: viewport(), userAgent: navigator.userAgent }));
      resumeLive();
    };
    ws.onmessage = function (event) {
      var message;
      try {
        message = JSON.parse(event.data);
      } catch (e) {
        return;
      }
      if (message.type === "state") applyState(message);
      if (message.type === "app") toPage(message);
      if (message.type === "forgotten") {
        // The server no longer knows this display: start again as a new one.
        localStorage.removeItem(STORE_KEY);
        clearStage();
      }
    };
    ws.onclose = function () {
      if (socket === ws) socket = null;
      retry();
    };
  }

  function retry() {
    // Whatever is on screen stays there; only a small dot shows the link is down.
    offline.hidden = false;
    if (!shown) showNotice("Connecting", null, "Waiting for the Wallport server.");
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 15000);
  }

  function say(message) {
    if (!socket || socket.readyState !== 1) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  function reportStatus() {
    say({ type: "status", viewport: viewport(), showing: shown ? { pageId: shown.pageId, version: shown.version } : null });
  }

  // ---- what is on screen ----------------------------------------------------

  function applyState(state) {
    root.setAttribute("data-rotation", String(state.rotation || 0));

    if (!state.paired) {
      clearStage();
      if (state.scan) showNotice("Add this display", state.code, "Scan with your phone, or tell your AI assistant the code.", state.scan);
      else showNotice("Pairing code", state.code, "Tell your AI assistant this code to add this display.");
      return;
    }
    if (!state.page) {
      clearStage();
      showNotice(state.name || "Display", null, "Paired and ready. Nothing is being shown yet.");
      return;
    }
    var current = loading || shown;
    if (current && current.pageId === state.page.id && current.version === state.page.version) return;
    load(state.page);
  }

  // Draws the rows of a QR code ("1" dark, "0" light) with the light border a
  // scanner needs. Drawn in whole device pixels per module, because old
  // browsers blur a small canvas when CSS enlarges it.
  function drawScan(rows) {
    var border = 4;
    var size = rows.length + border * 2;
    var wanted = Math.min(window.innerWidth, window.innerHeight) * 0.34 * (window.devicePixelRatio || 1);
    var scale = Math.max(2, Math.floor(wanted / size));
    noticeScan.width = size * scale;
    noticeScan.height = size * scale;
    var context = noticeScan.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, size * scale, size * scale);
    context.fillStyle = "#000";
    for (var row = 0; row < rows.length; row++) {
      for (var column = 0; column < rows[row].length; column++) {
        if (rows[row].charAt(column) === "1") context.fillRect((column + border) * scale, (row + border) * scale, scale, scale);
      }
    }
  }

  function showNotice(label, code, hint, scan) {
    if (scan) drawScan(scan);
    noticeScan.hidden = !scan;
    noticeLabel.textContent = label;
    noticeCode.textContent = code || "";
    noticeCode.hidden = !code;
    noticeHint.textContent = hint || "";
    notice.hidden = false;
  }

  function clearStage() {
    cancelLoading();
    if (shown) {
      forgetFrame(shown.frame);
      stage.removeChild(shown.frame);
    }
    shown = null;
    reportStatus();
  }

  function cancelLoading() {
    if (!loading) return;
    clearTimeout(loading.timer);
    forgetFrame(loading.frame);
    stage.removeChild(loading.frame);
    loading = null;
  }

  // The new page loads out of sight and replaces the old one only once it
  // says it is ready, so the wall never shows a blank or half-drawn page.
  // It loads at full size (invisible, not display:none) so a page that
  // measures itself as it starts gets the real screen size.
  function load(page) {
    cancelLoading();
    var frame = document.createElement("iframe");
    frame.className = "loading";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.src = page.url;
    loading = {
      pageId: page.id,
      version: page.version,
      frame: frame,
      timer: setTimeout(function () {
        // It never loaded: keep what is showing and ask for a fresh link.
        cancelLoading();
        failures += 1;
        setTimeout(function () {
          say({ type: "refresh" });
        }, Math.min(failures * 2000, 30000));
      }, LOAD_TIMEOUT_MS),
    };
    stage.appendChild(frame);
  }

  // ---- the page's app -----------------------------------------------------------
  // A page reaches its app only through here: its requests go up the socket
  // tagged with the page they came from, and answers come back to that frame.

  var appRefs = {}; // ref -> { frame, id, live: the request to send again after reconnecting, or null }
  var nextRef = 0;

  function frameOf(source) {
    if (shown && source === shown.frame.contentWindow) return shown;
    if (loading && source === loading.frame.contentWindow) return loading;
    return null;
  }

  function fromPage(entry, data) {
    var ref;
    var id = String(data.id).slice(0, 40);
    if (data.op === "stop") {
      for (ref in appRefs) {
        if (appRefs.hasOwnProperty(ref) && appRefs[ref].frame === entry.frame && appRefs[ref].id === id) {
          say({ type: "app", op: "stop", ref: ref });
          delete appRefs[ref];
        }
      }
      return;
    }
    nextRef += 1;
    ref = "r" + nextRef;
    var request = {
      type: "app",
      op: data.op === "live" ? "live" : "query",
      ref: ref,
      pageId: entry.pageId,
      query: typeof data.query === "string" ? data.query : "",
      variables: data.variables && typeof data.variables === "object" ? data.variables : {},
    };
    appRefs[ref] = { frame: entry.frame, id: id, live: request.op === "live" ? request : null };
    // A live query is sent again when the link comes back; a one-off query fails now.
    if (!say(request) && request.op === "query") toPage({ ref: ref, data: null, errors: ["Wallport is not reachable"] });
  }

  function toPage(message) {
    var entry = appRefs[message.ref];
    if (!entry) return;
    if (!entry.live) delete appRefs[message.ref];
    if (entry.frame.contentWindow) {
      entry.frame.contentWindow.postMessage({ wallport: "app", id: entry.id, data: message.data, errors: message.errors }, "*");
    }
  }

  function resumeLive() {
    for (var ref in appRefs) {
      if (!appRefs.hasOwnProperty(ref)) continue;
      if (appRefs[ref].live) say(appRefs[ref].live);
      else delete appRefs[ref];
    }
  }

  function forgetFrame(frame) {
    for (var ref in appRefs) {
      if (!appRefs.hasOwnProperty(ref) || appRefs[ref].frame !== frame) continue;
      if (appRefs[ref].live) say({ type: "app", op: "stop", ref: ref });
      delete appRefs[ref];
    }
  }

  window.addEventListener("message", function (event) {
    if (!event.data || event.data.wallport !== "app") return;
    var entry = frameOf(event.source);
    if (entry) fromPage(entry, event.data);
  });

  window.addEventListener("message", function (event) {
    if (!loading || event.source !== loading.frame.contentWindow) return;
    if (!event.data || event.data.wallport !== "ready") return;
    clearTimeout(loading.timer);
    if (shown) {
      forgetFrame(shown.frame);
      stage.removeChild(shown.frame);
    }
    loading.frame.className = "";
    shown = { pageId: loading.pageId, version: loading.version, frame: loading.frame };
    loading = null;
    failures = 0;
    notice.hidden = true;
    reportStatus();
  });

  // ---- keep the wall undisturbed ---------------------------------------------

  function stop(event) {
    event.preventDefault();
  }
  ["contextmenu", "gesturestart", "gesturechange", "dragstart", "selectstart"].forEach(function (name) {
    document.addEventListener(name, stop);
  });
  document.addEventListener(
    "touchmove",
    function (event) {
      if (event.touches.length > 1) event.preventDefault();
    },
    { passive: false },
  );
  document.addEventListener(
    "wheel",
    function (event) {
      if (event.ctrlKey) event.preventDefault();
    },
    { passive: false },
  );
  document.addEventListener("keydown", function (event) {
    var zoomKey = (event.ctrlKey || event.metaKey) && ["+", "-", "=", "0"].indexOf(event.key) !== -1;
    if (zoomKey) event.preventDefault();
  });

  // Keeping the screen awake only works over HTTPS; elsewhere the device's
  // kiosk settings have to do it.
  function stayAwake() {
    if (!navigator.wakeLock) return;
    navigator.wakeLock.request("screen").catch(function () {});
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") stayAwake();
  });
  stayAwake();

  window.addEventListener("resize", reportStatus);
  setInterval(reportStatus, STATUS_EVERY_MS);

  connect();
})();
