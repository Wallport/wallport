// The page a person sees at the server's address. A browser that has been a
// display is told so and offered its display page, never sent there: a person
// who once opened the display page here must still be able to reach this one.
// Plain ES5 like the shell, because that browser may be an old wall display.
(function () {
  "use strict";

  var STORE_KEY = "wallport.display"; // the shell's identity, see shell.js

  function el(id) {
    return document.getElementById(id);
  }

  try {
    if (localStorage.getItem(STORE_KEY)) {
      el("was-display").hidden = false;
      el("forget").onclick = function () {
        if (!window.confirm("Stop using this browser as a display? If it was added, it will have to be added again to be used as one.")) return;
        localStorage.removeItem(STORE_KEY);
        el("was-display").hidden = true;
      };
    }
  } catch (e) {
    // No storage: this browser has not been a display.
  }

  var address = el("display-address");
  address.textContent = location.protocol + "//" + location.host + "/display";

  var request = new XMLHttpRequest();
  request.open("GET", "/api/me");
  request.onload = function () {
    var me;
    try {
      me = JSON.parse(request.responseText);
    } catch (e) {
      return;
    }
    if (me.androidApp) el("android").hidden = false;
    if (!me.signInAvailable) {
      el("add-no-sign-in").hidden = false;
      return;
    }
    el("add-signed-in").hidden = false;
    el("add").hidden = false;
  };
  request.send();
})();
