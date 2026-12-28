/* The room's saved data: a shared key and value store. Every device holds a
   copy. The later write wins, and every copy picks the same winner. */
(function (WP) {
  "use strict";
  var MAX_KEYS = 500, MAX_KEY = 100, MAX_VALUE = 16384, MAX_CLOCK = 9007199254740000;

  WP.createStore = function () {
    var entries = Object.create(null), count = 0, clock = 0;

    function newer(a, b) {
      return !b || a[2] > b[2] || (a[2] === b[2] && a[3] > b[3]);
    }
    /** Checks that an entry from another device has a sane shape: [key, value, clock, author]. */
    function valid(e) {
      if (!Array.isArray(e) || typeof e[0] !== "string" || !e[0] || e[0].length > MAX_KEY) return false;
      if (typeof e[2] !== "number" || e[2] % 1 !== 0 || e[2] < 1 || e[2] > MAX_CLOCK || typeof e[3] !== "string") return false;
      return JSON.stringify(e[1] === undefined ? null : e[1]).length <= MAX_VALUE;
    }
    /** Takes entries in, and returns those that changed something. */
    function merge(list) {
      var changed = [];
      if (!Array.isArray(list)) return changed;
      for (var i = 0; i < list.length; i++) {
        var e = list[i];
        if (!valid(e) || !newer(e, entries[e[0]])) continue;
        if (!entries[e[0]]) {
          if (count >= MAX_KEYS) continue;
          count++;
        }
        entries[e[0]] = e;
        if (e[2] > clock) clock = e[2];
        changed.push(e);
      }
      return changed;
    }
    return {
      merge: merge,
      set: function (key, value, author) {
        return merge([[key, value === undefined ? null : value, clock + 1, author]]);
      },
      all: function () {
        return Object.keys(entries).map(function (k) { return entries[k]; });
      },
      values: function () {
        var out = {};
        for (var k in entries) if (entries[k][1] !== null) out[k] = entries[k][1];
        return out;
      }
    };
  };
})(typeof window === "undefined" ? (globalThis.WP = globalThis.WP || {}) : (window.WP = window.WP || {}));
