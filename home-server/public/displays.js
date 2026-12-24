// The page where a signed-in person sees their displays and manages them:
// rename, choose the page, turn the picture, remove. Runs on phones and
// computers, so unlike the shell it may be modern.
(function () {
  "use strict";

  var REFRESH_MS = 5000;

  function el(id) {
    return document.getElementById(id);
  }
  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  var sections = ["loading", "unavailable", "signed-out", "list"];
  function show(id) {
    sections.forEach(function (name) {
      el(name).hidden = name !== id;
    });
  }

  var cards = {}; // display id -> the parts of its card
  var pages = [];
  var pagesKey = "";
  var problem = el("problem");

  function call(method, path, body) {
    var options = { method: method, headers: { "content-type": "application/json" } };
    if (body) options.body = JSON.stringify(body);
    return fetch(path, options).then(function (response) {
      return response.json().then(function (data) {
        if (response.status === 401) {
          show("signed-out");
          throw new Error("Sign in again.");
        }
        if (!response.ok) throw new Error(data.error || "Something went wrong. Try again.");
        return data;
      });
    });
  }

  /** Runs one change to a display, then shows what the server now says. */
  function change(card, path, body) {
    problem.hidden = true;
    card.root.setAttribute("aria-busy", "true");
    return call("POST", path, body)
      .then(function (display) {
        if (display.id) update(card, display);
        return display;
      })
      .catch(function (error) {
        problem.textContent = error.message;
        problem.hidden = false;
      })
      .then(function (result) {
        card.root.removeAttribute("aria-busy");
        return result;
      });
  }

  function ago(time) {
    var minutes = Math.round((Date.now() - time) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return minutes + (minutes === 1 ? " minute ago" : " minutes ago");
    var hours = Math.round(minutes / 60);
    if (hours < 24) return hours + (hours === 1 ? " hour ago" : " hours ago");
    var days = Math.round(hours / 24);
    return days + (days === 1 ? " day ago" : " days ago");
  }

  function clock(time) {
    var date = new Date(time);
    var minutes = date.getMinutes();
    return date.getHours() + ":" + (minutes < 10 ? "0" : "") + minutes;
  }

  /** Why the display shows what it shows, and what comes next, in a sentence. */
  function why(plan) {
    if (!plan) return "";
    var text = plan.reason;
    if (plan.until) text += ", until " + clock(plan.until);
    if (plan.next) text += ". Then " + (plan.next.page ? plan.next.page.name : "nothing");
    return text + ".";
  }

  function fillPages(card) {
    var select = card.page;
    select.textContent = "";
    select.appendChild(new Option("Nothing", ""));
    pages.forEach(function (page) {
      select.appendChild(new Option(page.name, page.id));
    });
    select.value = card.display.page ? card.display.page.id : "";
  }

  function build(display) {
    var card = { display: display };
    var root = (card.root = make("li", "display"));
    var head = make("div", "head");
    card.title = make("h2");
    card.state = make("span", "state");
    head.appendChild(card.title);
    head.appendChild(card.state);
    card.facts = make("p", "facts");
    card.why = make("p", "why");

    var details = make("details");
    details.appendChild(make("summary", null, "Manage"));

    var form = make("form");
    form.noValidate = true;
    var nameId = "name-" + display.id;
    var nameLabel = make("label", null, "Name");
    nameLabel.htmlFor = nameId;
    var row = make("div", "row");
    card.name = make("input");
    card.name.id = nameId;
    card.name.maxLength = 60;
    card.name.autocomplete = "off";
    card.name.value = display.name || "";
    var rename = make("button", "button quiet", "Rename");
    rename.type = "submit";
    row.appendChild(card.name);
    row.appendChild(rename);
    form.appendChild(nameLabel);
    form.appendChild(row);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      var name = card.name.value.trim();
      if (!name) return card.name.focus();
      change(card, "/api/configure", { id: display.id, name: name }).then(function (done) {
        if (done) card.name.value = done.name;
      });
    });

    var pageId = "page-" + display.id;
    var pageLabel = make("label", null, "Show by hand");
    pageLabel.htmlFor = pageId;
    card.page = make("select");
    card.page.id = pageId;
    card.page.addEventListener("change", function () {
      change(card, "/api/show", { id: display.id, pageId: card.page.value || null });
    });
    // Hands the display back to its schedule after a page was shown by hand.
    card.resume = make("button", "button quiet resume", "Back to the schedule");
    card.resume.type = "button";
    card.resume.addEventListener("click", function () {
      change(card, "/api/resume", { id: display.id });
    });

    var turnLabel = make("p", "label", "Picture the wrong way up?");
    var turn = make("div", "turn");
    [
      ["Turn left", 270],
      ["Flip over", 180],
      ["Turn right", 90],
    ].forEach(function (choice) {
      var button = make("button", "button quiet", choice[0]);
      button.type = "button";
      button.addEventListener("click", function () {
        change(card, "/api/configure", { id: display.id, rotation: (card.display.rotation + choice[1]) % 360 });
      });
      turn.appendChild(button);
    });

    var remove = make("button", "button danger", "Remove this display");
    remove.type = "button";
    remove.addEventListener("click", function () {
      var name = card.display.name || "this display";
      if (!window.confirm("Remove " + name + "? It goes back to showing a code, and has to be added again to be used.")) return;
      change(card, "/api/unpair", { id: display.id }).then(function (done) {
        if (done) load();
      });
    });

    details.appendChild(form);
    details.appendChild(pageLabel);
    details.appendChild(card.page);
    details.appendChild(card.resume);
    details.appendChild(turnLabel);
    details.appendChild(turn);
    details.appendChild(remove);
    root.appendChild(head);
    root.appendChild(card.facts);
    root.appendChild(card.why);
    root.appendChild(details);
    fillPages(card);
    update(card, display);
    return card;
  }

  function update(card, display) {
    card.display = display;
    card.title.textContent = display.name || "Unnamed display";
    card.state.textContent = display.online ? "Online" : "Offline";
    card.state.className = "state " + (display.online ? "on" : "off");
    var facts = [display.page ? "Showing " + display.page.name : "Showing nothing"];
    if (display.size) facts.push(display.size.width + " × " + display.size.height);
    if (!display.online) facts.push("last seen " + ago(display.lastSeen));
    card.facts.textContent = facts.join(" · ");
    card.why.textContent = why(display.plan);
    card.resume.hidden = !(display.plan && display.plan.pinned && display.plan.scheduled);
    // Never change a field under someone's fingers.
    if (document.activeElement !== card.name) card.name.value = display.name || "";
    if (document.activeElement !== card.page) card.page.value = display.page ? display.page.id : "";
  }

  function render(data) {
    var list = el("displays");
    var key = JSON.stringify(data.pages);
    var pagesChanged = key !== pagesKey;
    pages = data.pages;
    pagesKey = key;

    var present = {};
    data.displays.forEach(function (display) {
      present[display.id] = true;
      var card = cards[display.id];
      if (!card) {
        card = cards[display.id] = build(display);
        list.appendChild(card.root);
      } else {
        card.display = display;
        if (pagesChanged && document.activeElement !== card.page) fillPages(card);
        update(card, display);
      }
    });
    Object.keys(cards).forEach(function (id) {
      if (present[id]) return;
      list.removeChild(cards[id].root);
      delete cards[id];
    });

    el("empty").hidden = data.displays.length > 0;
    var waiting = el("waiting");
    waiting.hidden = !data.waiting;
    if (data.waiting) {
      waiting.textContent = data.waiting === 1 ? "A display is showing a code, waiting to be added. " : data.waiting + " displays are showing a code, waiting to be added. ";
      var add = make("a", null, "Add it");
      add.href = "/pair";
      waiting.appendChild(add);
    }
    show("list");
  }

  function load() {
    return call("GET", "/api/displays").then(render);
  }

  fetch("/api/me")
    .then(function (response) {
      return response.json();
    })
    .then(function (me) {
      if (!me.signInAvailable) return show("unavailable");
      if (!me.user) return show("signed-out");
      return load().then(function () {
        setInterval(function () {
          // Keep the list current while someone is looking at it.
          if (document.visibilityState === "visible" && !el("list").hidden) load().catch(function () {});
        }, REFRESH_MS);
      });
    })
    .catch(function () {
      if (!el("loading").hidden) el("loading").firstElementChild.textContent = "Could not reach Wallport. Check your connection and reload.";
    });
})();
