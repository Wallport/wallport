/* Shows an agent's code large enough to scan, from the link the agent gave. */
(function () {
  "use strict";
  var found = /^#(a=[\w.%~-]+)$/.exec(location.hash);
  if (!found) {
    document.querySelector(".scan").hidden = true;
    document.getElementById("trouble").textContent = "This link is incomplete. Ask the agent for its code again.";
    return;
  }
  WP.drawCode(document.getElementById("qr"), location.href.replace(/[^/]*([?#].*)?$/, "") + "phone.html#" + found[1]);
})();
