/* ============================================================================
 * @MODULE: icons_v29.js — Haozi Money Helper v29.0 Offline Precision SVG Icons
 * @RESPONSIBILITY:
 *   Zero-dependency inline geometric SVG micro-icon library (16x16 viewBox,
 *   1.6px stroke, round caps, currentColor) replacing all OS color emojis
 *   across Windows & iOS for institutional Swiss Financial Editorial craft.
 * @CONSTRAINTS:
 *   - Zero external network calls, zero DOM-observer loops
 *   - Byte-identical across Windows (_internal/static/) and iOS (WebAssets/)
 * ============================================================================ */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.HaoziIcons = factory();
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var PATHS = {
    sun:     '<circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/>',
    partly:  '<path d="M6 4.2a2.4 2.4 0 0 1 3.7 1.8M6.5 1.8v1M2.9 3.6l.7.7"/><path d="M4.2 12.5h7.4a2.4 2.4 0 0 0 .3-4.8 3.2 3.2 0 0 0-6.1-.8 2.5 2.5 0 0 0-1.6 5.6Z"/>',
    cloud:   '<path d="M4.4 12.5h7.4a2.4 2.4 0 0 0 .3-4.8 3.3 3.3 0 0 0-6.3-.9 2.5 2.5 0 0 0-1.4 5.7Z"/>',
    rain:    '<path d="M4.2 10.2h7.6a2.3 2.3 0 0 0 .3-4.6 3.2 3.2 0 0 0-6.1-.9 2.4 2.4 0 0 0-1.8 5.5Z"/><path d="M5.5 12.3l-.8 2M8.3 12.3l-.8 2M11.1 12.3l-.8 2"/>',
    storm:   '<path d="M4.2 9.8h7.6a2.3 2.3 0 0 0 .3-4.6 3.2 3.2 0 0 0-6.1-.9 2.4 2.4 0 0 0-1.8 5.5Z"/><path d="M8.6 10.2L6.8 13h2l-1 2.2"/>',
    alert:   '<path d="M8 2.2L14 13H2L8 2.2Z"/><path d="M8 6.3v3.2M8 11.4h.01"/>',
    warn:    '<circle cx="8" cy="8" r="6"/><path d="M8 5v3.6M8 10.9h.01"/>',
    up:      '<path d="M8 3.2L13 11.8H3L8 3.2Z" fill="currentColor" stroke="none"/>',
    down:    '<path d="M8 12.8L3 4.2h10L8 12.8Z" fill="currentColor" stroke="none"/>',
    shield:  '<path d="M8 1.8l5 2v4.1c0 3.2-2.1 5.4-5 6.3-2.9-.9-5-3.1-5-6.3V3.8l5-2Z"/>',
    bolt:    '<path d="M9.2 1.8L3.8 8.8h4L6.8 14.2l5.4-7h-4l1-5.4Z"/>',
    pin:     '<path d="M5.5 2.5h5M6.5 2.5v3.8L4.8 8.5h6.4L9.5 6.3V2.5M8 8.5v5"/>',
    compass: '<circle cx="8" cy="8" r="6"/><path d="M10.4 5.6L9 9l-3.4 1.4L7 7l3.4-1.4Z"/>',
    bell:    '<path d="M4.2 10.5h7.6l-1-1.6V6.6a2.8 2.8 0 0 0-5.6 0v2.3l-1 1.6Z"/><path d="M6.8 12.6a1.3 1.3 0 0 0 2.4 0"/>',
    search:  '<circle cx="7.2" cy="7.2" r="4.6"/><path d="M10.7 10.7L14 14"/>',
    lock:    '<rect x="3.5" y="7.2" width="9" height="6.3" rx="1.5"/><path d="M5.5 7.2V5.3a2.5 2.5 0 0 1 5 0v1.9"/>',
    target:  '<circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="2.6"/><circle cx="8" cy="8" r=".7" fill="currentColor"/>',
    list:    '<path d="M3 4.2h10M3 8h10M3 11.8h7"/>',
    radio:   '<circle cx="8" cy="8" r="1.4" fill="currentColor"/><path d="M5.2 5.2a4 4 0 0 0 0 5.6M10.8 5.2a4 4 0 0 1 0 5.6M3.1 3.1a7 7 0 0 0 0 9.8M12.9 3.1a7 7 0 0 1 0 9.8"/>',
    bulb:    '<path d="M5.8 11.2c0-1.2-1.8-2-1.8-4.2a4 4 0 1 1 8 0c0 2.2-1.8 3-1.8 4.2H5.8Z"/><path d="M6.3 13.4h3.4"/>',
    gear:    '<circle cx="8" cy="8" r="2.3"/><path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1"/>',
    pause:   '<path d="M5.6 3.6v8.8M10.4 3.6v8.8"/>',
    dot:     '<circle cx="8" cy="8" r="3.4" fill="currentColor" stroke="none"/>'
  };

  var WEATHER_MAP = {
    sunny: "sun",
    partly: "partly",
    cloudy: "cloud",
    rain: "rain",
    storm: "storm"
  };

  function svg(name, extraClass) {
    var key = PATHS[name] ? name : "dot";
    var cls = extraClass ? ("hz-ico " + extraClass) : "hz-ico";
    return '<svg class="' + cls + '" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + PATHS[key] + "</svg>";
  }

  function weatherSvg(levelOrName, extraClass) {
    var mapped = WEATHER_MAP[levelOrName] || (PATHS[levelOrName] ? levelOrName : "partly");
    return svg(mapped, extraClass ? ("hz-ico-weather " + extraClass) : "hz-ico-weather");
  }

  return {
    VERSION: (typeof globalThis !== "undefined" && globalThis.HAOZI_VERSION && globalThis.HAOZI_VERSION.full) || "31.0.0",
    NAMES: Object.keys(PATHS),
    svg: svg,
    weatherSvg: weatherSvg
  };
});
