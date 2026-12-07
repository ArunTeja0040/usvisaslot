/* compat-shim.js — Chrome-callback compatibility for promise-only WebExtension engines.
 *
 * Orion (Kagi's WebKit browser) implements WebExtensions promise-only on macOS:
 * a callback passed to a chrome.* method is silently ignored and a Promise is
 * returned instead. Orion macOS also ships no runtime.lastError (Kagi's own API
 * table reports "No" for both runtime.lastError and extension.lastError), which
 * is the giveaway — lastError exists only to serve callback-style calls.
 *
 * Result in Orion: every callback-style call in this extension never came back,
 * and nothing was logged. The dashboard opened only because that one path
 * (action.onClicked -> tabs.create) passes no callback.
 *
 * This file probes for that engine once and, ONLY if the probe proves the engine
 * is promise-only, wraps the callback-taking APIs so a Chrome-style callback
 * still fires and runtime.lastError still reads like Chrome's. On Chrome the
 * probe comes back negative and the shim does nothing at all — the shipped path
 * is untouched, no method is replaced.
 *
 * MUST load first in every context: first entry of each content_scripts "js"
 * array, first <script> in dashboard.html, and importScripts() at the top of
 * the service worker.
 */
(function () {
  "use strict";

  var api = typeof chrome !== "undefined" ? chrome : (typeof browser !== "undefined" ? browser : null);
  if (!api || !api.runtime) return;

  // Content scripts can be injected more than once per document.
  try {
    if (api.__shCompatShim) return;
    api.__shCompatShim = true;
  } catch (e) {
    return; // frozen namespace — leave the engine alone
  }

  // ---------------------------------------------------------------------------
  // Engine probe. This is the feature flag: a callback-honouring engine (Chrome,
  // Firefox) returns undefined when a callback is supplied; a promise-only
  // engine ignores the callback and hands back a Promise.
  // ---------------------------------------------------------------------------
  var promiseOnly = false;
  try {
    var probe = api.storage && api.storage.local
      ? api.storage.local.get("__shCompatProbe", function () {})
      : null;
    if (probe && typeof probe.then === "function") {
      promiseOnly = true;
      probe.then(function () {}, function () {}); // never leave it unhandled
    }
  } catch (e) {
    promiseOnly = false; // probe unavailable — assume the engine is fine
  }

  if (!promiseOnly) return; // Chrome / Firefox: shim stays inert

  // ---------------------------------------------------------------------------
  // runtime.lastError, so existing `if (chrome.runtime.lastError)` checks work.
  // Only defined on engines that lack it, so Chrome's native one is never shadowed.
  // ---------------------------------------------------------------------------
  var lastError = null;
  if (!("lastError" in api.runtime)) {
    try {
      Object.defineProperty(api.runtime, "lastError", {
        configurable: true,
        get: function () { return lastError; }
      });
    } catch (e) {
      // Read-only runtime: callbacks below still fire, errors just go unreported.
    }
  }

  // ---------------------------------------------------------------------------
  // Namespaces and their callback-taking methods. Anything absent is skipped.
  // ---------------------------------------------------------------------------
  var TARGETS = [
    ["storage", ["local", "sync", "session", "managed"],
      ["get", "set", "remove", "clear", "getBytesInUse", "getKeys"]],
    ["tabs", null,
      ["create", "get", "getCurrent", "query", "update", "remove", "reload", "sendMessage",
       "duplicate", "move", "captureVisibleTab", "goBack", "goForward", "discard",
       "insertCSS", "removeCSS", "executeScript", "detectLanguage", "highlight",
       "setZoom", "getZoom", "getZoomSettings"]],
    ["runtime", null,
      ["sendMessage", "sendNativeMessage", "getPlatformInfo", "openOptionsPage",
       "requestUpdateCheck", "setUninstallURL", "getContexts"]],
    ["alarms", null, ["create", "get", "getAll", "clear", "clearAll"]],
    ["scripting", null,
      ["executeScript", "insertCSS", "removeCSS", "registerContentScripts",
       "unregisterContentScripts", "updateContentScripts", "getRegisteredContentScripts"]],
    ["windows", null,
      ["create", "get", "getCurrent", "getLastFocused", "getAll", "update", "remove"]],
    ["identity", null,
      ["getAuthToken", "removeCachedAuthToken", "launchWebAuthFlow", "getProfileUserInfo",
       "clearAllCachedAuthTokens"]],
    ["permissions", null, ["contains", "getAll", "request", "remove"]],
    ["cookies", null, ["get", "getAll", "set", "remove"]],
    ["action", null, ["setIcon", "setTitle", "getTitle", "setBadgeText", "getBadgeText",
                      "setBadgeBackgroundColor", "setPopup", "getPopup", "enable", "disable"]]
  ];

  function wrap(host, method) {
    var orig = host[method];
    if (typeof orig !== "function" || orig.__shWrapped) return;

    function wrapped() {
      var args = Array.prototype.slice.call(arguments);
      var cb = typeof args[args.length - 1] === "function" ? args.pop() : null;

      // No callback: the caller wants the Promise. Hand the engine's own back.
      if (!cb) return orig.apply(host, args);

      var settled = false;
      function finish(cbArgs, error) {
        if (settled) return;           // engine honoured the callback AND returned a
        settled = true;                // promise — fire the caller's callback once
        lastError = error ? { message: String((error && error.message) || error) } : null;
        try {
          cb.apply(null, cbArgs || []);
        } finally {
          lastError = null;            // Chrome semantics: valid only inside the callback
        }
      }

      var ret;
      try {
        // Pass a callback through as well, in case this method does honour one.
        ret = orig.apply(host, args.concat(function () {
          finish(Array.prototype.slice.call(arguments), null);
        }));
      } catch (e) {
        try {
          ret = orig.apply(host, args); // method rejects the extra argument
        } catch (e2) {
          finish([undefined], e2);
          return;
        }
      }

      if (ret && typeof ret.then === "function") {
        ret.then(
          function (value) { finish([value], null); },
          function (err) { finish([undefined], err || new Error("rejected")); }
        );
      }
      return ret;
    }

    wrapped.__shWrapped = true;
    try { host[method] = wrapped; } catch (e) { /* frozen namespace: skip */ }
  }

  var wrapped = 0;
  TARGETS.forEach(function (entry) {
    var ns = api[entry[0]];
    if (!ns) return;
    var hosts = entry[1] ? entry[1].map(function (sub) { return ns[sub]; }) : [ns];
    hosts.forEach(function (host) {
      if (!host) return;
      entry[2].forEach(function (method) {
        if (typeof host[method] === "function" && !host[method].__shWrapped) {
          wrap(host, method);
          wrapped++;
        }
      });
    });
  });

  try {
    console.log("[compat-shim] promise-only engine detected — " + wrapped +
                " callback APIs bridged, runtime.lastError " +
                ("lastError" in api.runtime ? "available" : "unavailable"));
  } catch (e) {}
})();
