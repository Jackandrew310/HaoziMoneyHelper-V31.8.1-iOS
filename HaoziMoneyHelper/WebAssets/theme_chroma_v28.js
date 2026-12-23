/* ============================================================================
 * @MODULE: theme_chroma_v28.js — Haozi Money Helper v31.0 OKLCH + APCA Curated Editorial Engine
 * @RESPONSIBILITY:
 *   1. Uses offline chroma.js v3.1.2 in OKLCH perceptual space to derive
 *      opaque Tonal Elevation surfaces (Swiss Financial Editorial × Apple
 *      Native), hairline dividers, and primary/trading variants across all
 *      10 flagship skins × (Dark / OLED / Light) × (CN / INTL).
 *   2. Enforces APCA perceptual contrast gates (chroma.contrastAPCA):
 *        - --hz-fg on --hz-surface:           |Lc| >= 80
 *        - --hz-fg-secondary on --hz-surface: |Lc| >= 60
 *        - --hz-fg-muted on --hz-surface:     |Lc| >= 45
 *        - --hz-primary-fg on --hz-primary:   |Lc| >= 60
 *        - --hz-trade-up/down on --hz-surface:|Lc| >= 50
 *   3. Bridges calibrated OKLCH + APCA tokens into all 42 live legacy Windows
 *      & iOS CSS variables while stripping heavy static card drop-shadows
 *      (Taste Skill anti-slop) and reserving floating shadows strictly for
 *      the 3 true floating overlays (--hz-shadow-float).
 *   4. Provides sub-millisecond cached OKLCH gradient scales for K-line CYQ
 *      (筹码峰) profit/trapped/peak rendering via window.HaoziChroma.
 * @CONSTRAINTS:
 *   - Zero DOM-observer loops (Track 9 Build Gate compliant)
 *   - Byte-identical across Windows (_internal/static/) and iOS (WebAssets/)
 * ============================================================================ */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(typeof globalThis !== "undefined" && globalThis.chroma ? globalThis.chroma : null);
  } else {
    root.HaoziChroma = factory(root.chroma || null);
  }
})(typeof window !== "undefined" ? window : globalThis, function (injectedChroma) {
  "use strict";

  var SKIN_SEEDS = {
    obsidian_glass:   { bg: "#090a0c", primary: "#d8a24a", mono: false },
    carbon_telemetry: { bg: "#0a0a0b", primary: "#e07a2f", mono: false },
    titanium_synth:   { bg: "#0c0c0e", primary: "#3b82d6", mono: false },
    neon_biosphere:   { bg: "#080d0b", primary: "#22b573", mono: false },
    aurora_neural:    { bg: "#0b0a10", primary: "#8472e0", mono: false },
    cyber_monolith:   { bg: "#090b0c", primary: "#2ba8b8", mono: false },
    graphite_amber:   { bg: "#0e0c0a", primary: "#c9852e", mono: false },
    midnight_indigo:  { bg: "#090b12", primary: "#5570e0", mono: false },
    nordic_frost:     { bg: "#0b1014", primary: "#4f96c4", mono: false },
    nothing_mono:     { bg: "#070707", primary: "#ececec", mono: true  }
  };

  var SKIN_IDS = Object.keys(SKIN_SEEDS);
  var _cyqScaleCache = {};
  var _lastAppliedKey = "";

  function getChroma(overrideChroma) {
    if (overrideChroma && typeof overrideChroma.oklch === "function") return overrideChroma;
    if (injectedChroma && typeof injectedChroma.oklch === "function") return injectedChroma;
    if (typeof window !== "undefined" && window.chroma && typeof window.chroma.oklch === "function") return window.chroma;
    if (typeof globalThis !== "undefined" && globalThis.chroma && typeof globalThis.chroma.oklch === "function") return globalThis.chroma;
    return null;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function toRgba(colorObj, alpha) {
    var rgb = colorObj.rgb();
    var a = clamp(Number(alpha), 0, 1);
    return "rgba(" + Math.round(rgb[0]) + "," + Math.round(rgb[1]) + "," + Math.round(rgb[2]) + "," + Number(a.toFixed(3)) + ")";
  }

  function toRgbTriplet(colorObj) {
    var rgb = colorObj.rgb();
    return Math.round(rgb[0]) + "," + Math.round(rgb[1]) + "," + Math.round(rgb[2]);
  }

  function apcaAbs(ch, fg, bg) {
    try {
      return Math.abs(ch.contrastAPCA(fg, bg));
    } catch (_) {
      return 0;
    }
  }

  function ensureApca(ch, colorHex, bgHex, minLc, isDarkBg) {
    var cur = ch(colorHex);
    if (apcaAbs(ch, cur.hex(), bgHex) >= minLc) return cur.hex();
    var lch = cur.oklch();
    var L = Number.isFinite(lch[0]) ? lch[0] : (isDarkBg ? 0.72 : 0.42);
    var C = Number.isFinite(lch[1]) ? lch[1] : 0;
    var H = Number.isFinite(lch[2]) ? lch[2] : 0;
    var step = isDarkBg ? 0.025 : -0.025;
    for (var i = 0; i < 36; i++) {
      L = clamp(L + step, 0.04, 0.98);
      var adjC = (L > 0.90 || L < 0.16) ? Math.min(C, 0.04) : C;
      var cand = ch.oklch(L, adjC, H).hex();
      if (apcaAbs(ch, cand, bgHex) >= minLc) return cand;
    }
    return isDarkBg ? "#f8fafc" : "#0f172a";
  }

  function calibratePrimaryPair(ch, primaryHex, isLightMode, isMono, minLc) {
    if (isMono) {
      return isLightMode
        ? { primary: "#0f172a", hover: "#1e293b", fg: "#ffffff", ring: "#334155" }
        : { primary: "#e2e8f0", hover: "#ffffff", fg: "#090b10", ring: "#e2e8f0" };
    }
    var p = ch(primaryHex);
    var lch = p.oklch();
    var L = Number.isFinite(lch[0]) ? lch[0] : 0.56;
    var C = Number.isFinite(lch[1]) ? lch[1] : 0.16;
    var H = Number.isFinite(lch[2]) ? lch[2] : 250;

    var fgLight = "#ffffff";
    var fgDark = "#090b10";
    var lcWhite = apcaAbs(ch, fgLight, p.hex());
    var lcDark = apcaAbs(ch, fgDark, p.hex());
    var chosenFg = lcWhite >= lcDark ? fgLight : fgDark;
    var chosenHex = p.hex();

    if (Math.max(lcWhite, lcDark) < minLc) {
      var dir = (chosenFg === fgLight) ? -0.025 : 0.025;
      for (var i = 0; i < 20; i++) {
        L = clamp(L + dir, 0.24, 0.88);
        chosenHex = ch.oklch(L, C, H).hex();
        if (apcaAbs(ch, chosenFg, chosenHex) >= minLc) break;
      }
    }

    var hoverL = isLightMode ? clamp(L - 0.06, 0.20, 0.85) : clamp(L + 0.06, 0.26, 0.90);
    var hoverHex = ch.oklch(hoverL, C, H).hex();
    var ringL = isLightMode ? clamp(L, 0.42, 0.62) : clamp(L + 0.08, 0.55, 0.78);
    var ringHex = ch.oklch(ringL, Math.min(C, 0.20), H).hex();
    return { primary: chosenHex, hover: hoverHex, fg: chosenFg, ring: ringHex };
  }

  function derivePalette(scheme, theme, isOled, colorMode, overrideChroma) {
    var ch = getChroma(overrideChroma);
    var sid = SKIN_SEEDS[scheme] ? scheme : "obsidian_glass";
    var seed = SKIN_SEEDS[sid];
    var isLight = theme === "light";
    var oledActive = Boolean(isOled) && !isLight;
    var isIntl = colorMode === "intl";

    if (!ch) return null;

    var bgLch = ch(seed.bg).oklch();
    var bgH = Number.isFinite(bgLch[2]) ? bgLch[2] : 255;
    var bgC = Number.isFinite(bgLch[1]) ? Math.min(bgLch[1], 0.008) : 0.004;
    if (seed.mono) bgC = 0;

    var bg, surface, surfaceElevated, surfaceHover, border, borderStrong;
    var fg, fgSecondary, fgMuted;
    var specular, shadowCard, shadowFloat, glassBg, glassSurfaceGrad;

    if (isLight) {
      var lightTintC = seed.mono ? 0 : 0.004;
      var warmPaperH = seed.mono ? 0 : 82;
      bg              = ch.oklch(0.966, lightTintC, warmPaperH).hex();
      surface         = "#ffffff";
      surfaceElevated = ch.oklch(0.944, lightTintC, warmPaperH).hex();
      surfaceHover    = ch.oklch(0.918, lightTintC, warmPaperH).hex();
      border          = ch.oklch(0.886, lightTintC, warmPaperH).hex();
      borderStrong    = ch.oklch(0.798, lightTintC, warmPaperH).hex();

      fg          = ensureApca(ch, "#141416", surface, 82, false);
      fgSecondary = ensureApca(ch, "#42424a", surface, 62, false);
      fgMuted     = ensureApca(ch, "#64646e", surface, 48, false);

      specular         = "rgba(255,255,255,0.92)";
      shadowCard       = "0 1px 2px rgba(15,23,42,0.035)";
      shadowFloat      = "0 14px 36px -10px rgba(15,23,42,0.16), 0 0 0 1px rgba(15,23,42,0.06)";
      glassBg          = "rgba(255,255,255,0.84)";
      glassSurfaceGrad = "none";
    } else if (oledActive) {
      bg              = "#000000";
      surface         = ch.oklch(0.142, bgC * 0.60, bgH).hex();
      surfaceElevated = ch.oklch(0.188, bgC * 0.70, bgH).hex();
      surfaceHover    = ch.oklch(0.232, bgC * 0.80, bgH).hex();
      border          = ch.oklch(0.238, bgC * 0.80, bgH).hex();
      borderStrong    = ch.oklch(0.320, bgC * 0.90, bgH).hex();

      fg          = ensureApca(ch, "#f4f4f6", surface, 82, true);
      fgSecondary = ensureApca(ch, "#a8a9b2", surface, 62, true);
      fgMuted     = ensureApca(ch, "#787a84", surface, 48, true);

      specular         = "rgba(255,255,255,0.045)";
      shadowCard       = "inset 0 1px 0 rgba(255,255,255,0.045)";
      shadowFloat      = "0 16px 42px rgba(0,0,0,0.72), inset 0 1px 0 rgba(255,255,255,0.06)";
      glassBg          = "rgba(8,10,14,0.88)";
      glassSurfaceGrad = "none";
    } else {
      var baseL = clamp(Number.isFinite(bgLch[0]) ? bgLch[0] : 0.122, 0.112, 0.145);
      bg              = ch.oklch(baseL, bgC, bgH).hex();
      surface         = ch.oklch(baseL + 0.052, bgC * 1.05, bgH).hex();
      surfaceElevated = ch.oklch(baseL + 0.092, bgC * 1.10, bgH).hex();
      surfaceHover    = ch.oklch(baseL + 0.126, bgC * 1.12, bgH).hex();
      border          = ch.oklch(baseL + 0.138, bgC * 1.10, bgH).hex();
      borderStrong    = ch.oklch(baseL + 0.215, bgC * 1.15, bgH).hex();

      fg          = ensureApca(ch, "#f4f4f6", surface, 82, true);
      fgSecondary = ensureApca(ch, "#a8a9b2", surface, 62, true);
      fgMuted     = ensureApca(ch, "#787a84", surface, 48, true);

      specular         = "rgba(255,255,255,0.055)";
      shadowCard       = "inset 0 1px 0 rgba(255,255,255,0.055)";
      shadowFloat      = "0 16px 40px -8px rgba(0,0,0,0.52), inset 0 1px 0 rgba(255,255,255,0.07)";
      glassBg          = toRgba(ch(surface), 0.84);
      glassSurfaceGrad = "none";
    }

    var pri = calibratePrimaryPair(ch, seed.primary, isLight, seed.mono, 60);
    var priTriplet = toRgbTriplet(ch(pri.primary));
    var btnPriGrad = "linear-gradient(180deg, " + pri.hover + " 0%, " + pri.primary + " 100%)";

    var rawRed   = isLight ? "#d62839" : "#f24957";
    var rawGreen = isLight ? "#0e8a5f" : "#1ec98b";
    var calRed   = ensureApca(ch, rawRed,   surface, 50, !isLight);
    var calGreen = ensureApca(ch, rawGreen, surface, 50, !isLight);
    var tradeUp   = isIntl ? calGreen : calRed;
    var tradeDown = isIntl ? calRed   : calGreen;
    var tradeFlat = ensureApca(ch, isLight ? "#64748b" : "#94a3b8", surface, 45, !isLight);

    var primarySoft   = toRgba(ch(pri.primary), isLight ? 0.10 : 0.15);
    var tradeUpSoft   = toRgba(ch(tradeUp), isLight ? 0.10 : 0.15);
    var tradeDownSoft = toRgba(ch(tradeDown), isLight ? 0.10 : 0.15);

    var cyqProfitLow  = isIntl ? (isLight ? "#6ee7b7" : "#0f4c3a") : (isLight ? "#fda4af" : "#6e1d2b");
    var cyqProfitHigh = isIntl ? (isLight ? "#0e8a5f" : "#1ec98b") : (isLight ? "#d62839" : "#f24957");
    var cyqTrapLow    = isLight ? "#93c5fd" : "#1b344d";
    var cyqTrapHigh   = isLight ? "#2563a6" : "#5ba4e6";
    var cyqPeak       = isLight ? "#b45309" : "#e5a93b";

    var tokens = {
      "--hz-bg": bg,
      "--hz-surface": surface,
      "--hz-surface-elevated": surfaceElevated,
      "--hz-surface-hover": surfaceHover,
      "--hz-fg": fg,
      "--hz-fg-secondary": fgSecondary,
      "--hz-fg-muted": fgMuted,
      "--hz-border": border,
      "--hz-border-strong": borderStrong,
      "--hz-ring": pri.ring,
      "--hz-primary": pri.primary,
      "--hz-primary-hover": pri.hover,
      "--hz-primary-fg": pri.fg,
      "--hz-primary-soft": primarySoft,
      "--hz-trade-up": tradeUp,
      "--hz-trade-down": tradeDown,
      "--hz-trade-flat": tradeFlat,
      "--hz-trade-up-soft": tradeUpSoft,
      "--hz-trade-down-soft": tradeDownSoft,
      "--hz-cyq-profit-low": cyqProfitLow,
      "--hz-cyq-profit-high": cyqProfitHigh,
      "--hz-cyq-trap-low": cyqTrapLow,
      "--hz-cyq-trap-high": cyqTrapHigh,
      "--hz-cyq-peak": cyqPeak,
      "--hz-specular": specular,
      "--hz-shadow-card": shadowCard,
      "--hz-shadow-float": shadowFloat,
      "--hz-glass-bg": glassBg
    };

    var legacyBridge = {
      "--bg": bg,
      "--bg-0": bg,
      "--lb": bg,
      "--panel": surface,
      "--lp": surface,
      "--panel-2": surfaceElevated,
      "--glass-surface-bg": surface,
      "--glass-well-bg": surfaceElevated,
      "--glass-surface": glassSurfaceGrad,
      "--line": border,
      "--line-strong": borderStrong,
      "--border": border,
      "--border-subtle": border,
      "--glass-well-border": "transparent",
      "--rim-side": "transparent",
      "--rim-top": specular,
      "--shadow-card": shadowCard,
      "--text": fg,
      "--text-primary": fg,
      "--fg": fg,
      "--text-2": fgSecondary,
      "--text-secondary": fgSecondary,
      "--secondary": fgSecondary,
      "--muted": fgMuted,
      "--text-muted": fgMuted,
      "--faint": fgMuted,
      "--accent": pri.primary,
      "--hz-accent": pri.primary,
      "--lx": pri.primary,
      "--teal": pri.primary,
      "--teal-soft": primarySoft,
      "--q4-rgb": priTriplet,
      "--ink-on": pri.fg,
      "--btn-pri": btnPriGrad,
      "--btn-pri-fg": pri.fg,
      "--up": tradeUp,
      "--down": tradeDown,
      "--radius": "10px",
      "--lr": "10px",
      "--radius-card": "16px",
      "--radius-well": "8px",
      "--radius-row": "0px"
    };

    return {
      meta: {
        scheme: sid,
        theme: isLight ? "light" : "dark",
        oled: oledActive,
        colorMode: isIntl ? "intl" : "cn"
      },
      tokens: tokens,
      legacyBridge: legacyBridge,
      apca: {
        fgOnSurface:        Number(apcaAbs(ch, fg, surface).toFixed(1)),
        secondaryOnSurface: Number(apcaAbs(ch, fgSecondary, surface).toFixed(1)),
        mutedOnSurface:     Number(apcaAbs(ch, fgMuted, surface).toFixed(1)),
        primaryFgOnPrimary: Number(apcaAbs(ch, pri.fg, pri.primary).toFixed(1)),
        tradeUpOnSurface:   Number(apcaAbs(ch, tradeUp, surface).toFixed(1)),
        tradeDownOnSurface: Number(apcaAbs(ch, tradeDown, surface).toFixed(1))
      }
    };
  }

  function readDomState() {
    if (typeof document === "undefined" || !document.documentElement) {
      return { scheme: "obsidian_glass", theme: "dark", oled: false, colorMode: "cn" };
    }
    var de = document.documentElement;
    var body = document.body;
    var scheme = de.getAttribute("data-v91-scheme") ||
      (typeof localStorage !== "undefined" && localStorage.getItem("hz_v91_scheme")) ||
      "obsidian_glass";
    var theme = de.getAttribute("data-theme") === "light" ? "light" : "dark";
    var oled = theme !== "light" && (
      de.getAttribute("data-oled") === "1" ||
      de.classList.contains("v1020-oled-black") ||
      Boolean(body && body.classList.contains("v1020-oled-black"))
    );
    var colorAttr = de.getAttribute("data-color") || de.getAttribute("data-color-mode") || "cn";
    var colorMode = colorAttr === "intl" ? "intl" : "cn";
    return { scheme: scheme, theme: theme, oled: oled, colorMode: colorMode };
  }

  function applyPaletteToDom(pal) {
    if (!pal || !pal.tokens || typeof document === "undefined" || !document.documentElement) return pal;
    var style = document.documentElement.style;
    var tKeys = Object.keys(pal.tokens);
    for (var i = 0; i < tKeys.length; i++) {
      style.setProperty(tKeys[i], pal.tokens[tKeys[i]]);
    }
    if (pal.legacyBridge) {
      var bKeys = Object.keys(pal.legacyBridge);
      for (var j = 0; j < bKeys.length; j++) {
        style.setProperty(bKeys[j], pal.legacyBridge[bKeys[j]]);
      }
    }
    return pal;
  }

  function syncFromDom(force) {
    var st = readDomState();
    var key = st.scheme + "|" + st.theme + "|" + (st.oled ? "1" : "0") + "|" + st.colorMode;
    if (!force && key === _lastAppliedKey) return null;
    var pal = derivePalette(st.scheme, st.theme, st.oled, st.colorMode);
    if (!pal) return null;
    _lastAppliedKey = key;
    return applyPaletteToDom(pal);
  }

  function getCyqScaleBundle(isLightSkin, colorModeOverride, overrideChroma) {
    var ch = getChroma(overrideChroma);
    if (!ch) return null;
    var st = readDomState();
    var colorMode = colorModeOverride || st.colorMode;
    var isIntl = colorMode === "intl";
    var key = (isLightSkin ? "L" : "D") + "|" + (isIntl ? "I" : "C");
    if (_cyqScaleCache[key]) return _cyqScaleCache[key];

    var profitStops = isIntl
      ? (isLightSkin ? ["#6ee7b7", "#10b981", "#047857"] : ["#065f46", "#10b981", "#34d399"])
      : (isLightSkin ? ["#fda4af", "#f43f5e", "#be123c"] : ["#881337", "#f43f5e", "#fb7185"]);
    var trapStops = isLightSkin
      ? ["#93c5fd", "#2563a6", "#0369a1"]
      : ["#1e3a5f", "#2563a6", "#38bdf8"];

    var bundle = {
      profit: ch.scale(profitStops).mode("oklch"),
      trapped: ch.scale(trapStops).mode("oklch"),
      peak: isLightSkin ? "#d97706" : "#fbbf24"
    };
    _cyqScaleCache[key] = bundle;
    return bundle;
  }

  function getCyqBarColor(ratio, isProfit, isPeak, isLightSkin, colorModeOverride, overrideChroma) {
    var ch = getChroma(overrideChroma);
    var r = clamp(Number(ratio) || 0, 0, 1);
    var bundle = getCyqScaleBundle(Boolean(isLightSkin), colorModeOverride, ch);
    if (!bundle || !ch) {
      if (isPeak) return "rgba(245,158,11,0.92)";
      return isProfit
        ? "rgba(244,63,94," + Math.min(0.78, 0.34 + r * 0.38).toFixed(3) + ")"
        : "rgba(56,189,248," + Math.min(0.70, 0.28 + r * 0.34).toFixed(3) + ")";
    }
    if (isPeak) {
      return toRgba(ch(bundle.peak), isLightSkin ? 0.94 : 0.92);
    }
    var base = isProfit ? bundle.profit(r) : bundle.trapped(r);
    var alpha = isProfit
      ? clamp(0.36 + r * 0.44, 0.36, 0.80)
      : clamp(0.30 + r * 0.40, 0.30, 0.70);
    return toRgba(base, alpha);
  }

  function getCyqEnvelopeColor(isProfit, isLightSkin, colorModeOverride, overrideChroma) {
    var ch = getChroma(overrideChroma);
    var bundle = getCyqScaleBundle(Boolean(isLightSkin), colorModeOverride, ch);
    if (!bundle || !ch) {
      return isProfit ? "rgba(244,63,94,0.15)" : "rgba(56,189,248,0.13)";
    }
    var mid = isProfit ? bundle.profit(0.65) : bundle.trapped(0.65);
    return toRgba(mid, isLightSkin ? 0.13 : 0.16);
  }

  function auditAllSkins(overrideChroma) {
    var ch = getChroma(overrideChroma);
    if (!ch) return { ok: false, error: "chroma_unavailable", results: [] };
    var modes = [
      { theme: "dark",  oled: false },
      { theme: "dark",  oled: true  },
      { theme: "light", oled: false }
    ];
    var colorModes = ["cn", "intl"];
    var results = [];
    var failures = [];

    for (var s = 0; s < SKIN_IDS.length; s++) {
      for (var m = 0; m < modes.length; m++) {
        for (var c = 0; c < colorModes.length; c++) {
          var pal = derivePalette(SKIN_IDS[s], modes[m].theme, modes[m].oled, colorModes[c], ch);
          var a = pal.apca;
          var pass =
            a.fgOnSurface >= 80 &&
            a.secondaryOnSurface >= 60 &&
            a.mutedOnSurface >= 45 &&
            a.primaryFgOnPrimary >= 60 &&
            a.tradeUpOnSurface >= 50 &&
            a.tradeDownOnSurface >= 50;
          var entry = {
            scheme: SKIN_IDS[s],
            mode: modes[m].oled ? "oled" : modes[m].theme,
            colorMode: colorModes[c],
            pass: pass,
            apca: a
          };
          results.push(entry);
          if (!pass) failures.push(entry);
        }
      }
    }
    return {
      ok: failures.length === 0,
      total: results.length,
      passed: results.length - failures.length,
      failed: failures.length,
      failures: failures,
      results: results
    };
  }

  if (typeof window !== "undefined") {
    try { syncFromDom(true); } catch (_) {}
    window.addEventListener("DOMContentLoaded", function () { syncFromDom(true); });
    window.addEventListener("hz:theme-change", function () { syncFromDom(true); });
    window.addEventListener("lens-palette", function () { syncFromDom(true); });
    window.addEventListener("storage", function (ev) {
      if (!ev || !ev.key || /theme|v91|oled|color/i.test(ev.key)) syncFromDom(true);
    });
  }

  return {
    VERSION: (typeof globalThis !== "undefined" && globalThis.HAOZI_VERSION && globalThis.HAOZI_VERSION.full) || "31.0.0",
    SKIN_IDS: SKIN_IDS,
    derivePalette: derivePalette,
    syncFromDom: syncFromDom,
    getCyqBarColor: getCyqBarColor,
    getCyqEnvelopeColor: getCyqEnvelopeColor,
    auditAllSkins: auditAllSkins
  };
});
