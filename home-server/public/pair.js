// The page a phone opens after scanning the code on a display: sign in, name
// the display, add it. Runs on phones, so unlike the shell it may be modern.
(function () {
  "use strict";

  function el(id) {
    return document.getElementById(id);
  }
  var sections = ["loading", "unavailable", "signed-out", "pair", "done"];
  function show(id) {
    sections.forEach(function (name) {
      el(name).hidden = name !== id;
    });
  }
  function fail(target, message) {
    target.textContent = message;
    target.hidden = false;
  }

  var code = (new URLSearchParams(location.search).get("code") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
  var paired = null; // { id, rotation } once added

  function post(path, body) {
    return fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then(function (response) {
      return response.json().then(function (data) {
        if (response.status === 401) {
          location.reload();
          throw new Error("Sign in again.");
        }
        if (!response.ok) throw new Error(data.error || "Something went wrong. Try again.");
        return data;
      });
    });
  }

  fetch("/api/me")
    .then(function (response) {
      return response.json();
    })
    .then(function (me) {
      if (!me.signInAvailable) return show("unavailable");
      if (!me.user) {
        el("sign-in").href = "/auth/login?return=" + encodeURIComponent(code ? "/pair?code=" + code : "/pair");
        return show("signed-out");
      }
      el("code").value = code;
      show("pair");
      (code ? el("name") : el("code")).focus();
    })
    .catch(function () {
      el("loading").firstElementChild.textContent = "Could not reach Wallport. Check your connection and reload.";
    });

  el("pair").addEventListener("submit", function (event) {
    event.preventDefault();
    var error = el("error");
    error.hidden = true;
    var entered = el("code").value.trim();
    var name = el("name").value.trim();
    if (!entered) return fail(error, "Enter the pairing code shown on the display.");
    if (!name) return fail(error, "Give the display a name, such as Kitchen.");
    var button = event.target.querySelector("button");
    button.disabled = true;
    post("/api/pair", { code: entered, name: name })
      .then(function (display) {
        paired = display;
        el("done-text").textContent = display.name + " has been added.";
        show("done");
      })
      .catch(function (problem) {
        fail(error, problem.message);
      })
      .then(function () {
        button.disabled = false;
      });
  });

  el("done").addEventListener("click", function (event) {
    var turn = event.target.getAttribute && event.target.getAttribute("data-turn");
    if (!turn || !paired) return;
    var error = el("turn-error");
    error.hidden = true;
    post("/api/configure", { id: paired.id, rotation: (paired.rotation + Number(turn)) % 360 })
      .then(function (display) {
        paired = display;
      })
      .catch(function (problem) {
        fail(error, problem.message);
      });
  });
})();
