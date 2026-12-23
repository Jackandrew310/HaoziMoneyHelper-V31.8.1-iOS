/* ============================================================================
 * @MODULE: version_ssot.js — Haozi Money Helper Single Source of Truth (SSOT)
 * Managed automatically by bump_version.py from VERSION.json.
 * Zero !important, zero @layer, zero DOM observers.
 * ============================================================================ */
(function (root, factory) {
  var ver = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = ver;
  }
  if (root) {
    root.HAOZI_VERSION = ver;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var V = Object.freeze({
    full: "31.8.1",
    short: "v31.8",
    build: 3181,
    assetRev: "31.8.1",
    syncSchema: 2700,
    minPeerSchema: 2500,
    cacheEpoch: "27.0.0-r9"
  });

  function hydrateDomVersion() {
    if (typeof document === "undefined") return;
    try {
      if (document.title && /v\d+\.\d+/.test(document.title)) {
        document.title = document.title.replace(/v\d+\.\d+(?:\.\d+)?/, V.short);
      }
      var ids = ["sidebarVersion", "drawerVersion", "guideVersion"];
      for (var i = 0; i < ids.length; i++) {
        var el = document.getElementById(ids[i]);
        if (el) el.textContent = V.short;
      }
      var nodes = document.querySelectorAll("[data-hz-ver]");
      for (var j = 0; j < nodes.length; j++) {
        nodes[j].textContent = nodes[j].getAttribute("data-hz-ver") === "full" ? V.full : V.short;
      }
    } catch (_) {}
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", hydrateDomVersion, { once: true });
    } else {
      hydrateDomVersion();
    }
  }

  return V;
});
