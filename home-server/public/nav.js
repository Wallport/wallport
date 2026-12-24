// The bar across the top of the pages for people: who is signed in, and
// signing in and out. Plain ES5, because the home page can be opened by an old
// display browser.
(function () {
  "use strict";

  var account = document.getElementById("account");
  if (!account) return;

  function link(text, href) {
    var a = document.createElement("a");
    a.textContent = text;
    a.href = href;
    return a;
  }

  function signOut() {
    var request = new XMLHttpRequest();
    request.open("POST", "/auth/logout");
    request.setRequestHeader("content-type", "application/json");
    request.onloadend = function () {
      location.reload();
    };
    request.send("{}");
  }

  var request = new XMLHttpRequest();
  request.open("GET", "/api/me");
  request.onload = function () {
    var me;
    try {
      me = JSON.parse(request.responseText);
    } catch (e) {
      return;
    }
    if (!me.signInAvailable) return;
    if (!me.user) {
      // Come back to this page, with the display's code if there is one.
      var code = (/[?&]code=([A-Za-z0-9]{1,12})(&|$)/.exec(location.search) || [])[1];
      var back = location.pathname === "/pair" ? "/pair" + (code ? "?code=" + code : "") : location.pathname === "/displays" ? "/displays" : "/";
      account.appendChild(link("Sign in", "/auth/login?return=" + encodeURIComponent(back)));
      return;
    }
    var name = document.createElement("span");
    name.className = "name";
    name.textContent = me.user.name;
    var out = document.createElement("button");
    out.type = "button";
    out.className = "link";
    out.textContent = "Sign out";
    out.onclick = signOut;
    account.appendChild(name);
    account.appendChild(out);
  };
  request.send();
})();
