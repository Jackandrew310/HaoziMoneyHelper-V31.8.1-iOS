/* ============================================================================
 * @MODULE: ios_app.js — Haozi Money Helper v25.3.1 iOS 主应用控制器
 * @RESPONSIBILITY:
 *   1. 协调标签页切换、状态存储、主题/10套皮肤映射（V91_IOS_THEMES / V91_LEGACY_SKIN_MAP）与图表生命周期。
 *   2. 桥接 ios_engine.js、ios_v15_ui.js、ios_modules.js 与原生导航事件。
 * @DO_NOT_DELETE:
 *   - GATE 40 硬红线：本文件总行数必须严格小于 8300 行（硬上限 < 8350L），严禁无节制堆砌新功能！
 *   - 10 套皮肤键值与旧版 V91_LEGACY_SKIN_MAP 兼容映射不可删除，否则老用户升级后主题回退异常。
 *   - Build Gate 红线：严禁使用全局子树监听。
 * @TROUBLESHOOTING:
 *   - 升级后皮肤错乱或白屏：检查 data-palette / hz_v91_scheme 规范化与原生背景色同步。
 *   - 行数触发 GATE 40 报警：将独立功能模块下沉至 ios_modules.js 或 ios_v15_ui.js。
 * ============================================================================ */
  function deriveQuickWeather(w) {
    if (!w) return null;
    const chg = Number(w.change_pct);
    if (!Number.isFinite(chg)) return { icon: "阴", short_label: "阴天", level: "cloudy" };
    if (chg >= 2.5) return { icon: "晴", short_label: "晴朗", level: "sunny" };
    if (chg >= 0.4) return { icon: "多云", short_label: "多云", level: "partly" };
    if (chg > -1.2) return { icon: "阴", short_label: "阴天", level: "cloudy" };
    if (chg > -3.5) return { icon: "雨", short_label: "小雨", level: "rain" };
    return { icon: "雷", short_label: "雷雨", level: "storm" };
  }
/* ==========================================================================
   浩子搞钱助手 · iOS v25.3.1 Flagship Application Controller
   All-in Single Position · Zero-Race · Safe Storage · Real Charts & Sparklines
   ========================================================================== */
(function () {
  "use strict";
  const IOS_CACHE_EPOCH = "27.0.0-r9";
  try {
    if (localStorage.getItem("hz_ios_cache_epoch") !== IOS_CACHE_EPOCH) {
      const keep = ["hz_watchlist", "hz_holdings", "hz_theme", "hz_scheme", "hz_v91_scheme", "hz_color_mode", "hz_u1_profile", "hz_wl_spark_on", "hz_wl_layout", "hz_lan_host", "hz_v2010_lan_auto_sync", "hz_v2022_skin_meta"];
      const purge = ["hz_cache_", "hz_kline_", "hz_intra_", "hz_u1_", "hz_today_", "hz_snap_", "hz_pool_", "hz_v25_", "hz_v2420_", "hz_v26_", "hz_sim_", "hz_ios_proven_pool_", "hz_v2010_lan_dismissed_"];
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const k = localStorage.key(i);
        if (!k || keep.some((p) => k === p || k.startsWith(p))) continue;
        if (purge.some((p) => k.startsWith(p))) localStorage.removeItem(k);
      }
      try { if (typeof sessionStorage !== "undefined") sessionStorage.clear(); } catch (_) {}
      try {
        if (typeof indexedDB !== "undefined" && typeof indexedDB.deleteDatabase === "function") {
          ["HaoziV25PoolDB", "hz_v25_pool_cache_v1", "haozi_cache_db"].forEach((dbName) => {
            try { indexedDB.deleteDatabase(dbName); } catch (_) {}
          });
        }
      } catch (_) {}
      localStorage.setItem("hz_ios_cache_epoch", IOS_CACHE_EPOCH);
    }
  } catch (_) {}
  const Native = window.HaoziNative || {
    haptic: () => {},
    setTheme: () => {},
    shareFile: async () => ({ ok: false }),
    appInfo: async () => ({ appVersion: (window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0" }),
  };
  /* ---------- Safe localStorage Wrapper (Never Throws on SecurityError / Quota) ---------- */
  const lsMemFallback = new Map();
  function lsGet(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      if (v !== null && v !== "") return v;
    } catch (_) {}
    if (lsMemFallback.has(key)) {
      const mv = lsMemFallback.get(key);
      if (mv !== null && mv !== "") return mv;
    }
    return fallback;
  }
  let _lsSyncTimer = null;
  function lsSet(key, val) {
    const s = String(val);
    lsMemFallback.set(key, s);
    try { localStorage.setItem(key, s); } catch (_) {}
    if (key && (key.startsWith("hz_") || key.startsWith("haozi_v"))) {
      if (_lsSyncTimer) clearTimeout(_lsSyncTimer);
      _lsSyncTimer = setTimeout(() => {
        _lsSyncTimer = null;
        if (typeof window.__v1020SyncManagedPrefs === "function") {
          window.__v1020SyncManagedPrefs().catch(() => {});
        }
      }, 400);
    }
  }
  function lsGetNum(key, fallback) {
    const n = Number(lsGet(key, ""));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }
  /* ---------- XSS-Safe Escaping & Formatters ---------- */
  function escHtml(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function is3DecAsset(secidOrCode, assetType) {
    const at = String(assetType || "").toLowerCase();
    const s = String(secidOrCode || "");
    if (at === "otc_fund" || /^of\./i.test(s)) return false; if (at === "fund" || at === "bond" || at === "etf" || at === "crypto" || /^crypto\./i.test(s)) return true;
    const c = s.includes(".") ? s.split(".")[1] : s;
    return /^(?:50|51|52|53|56|58|15|16|180|11|12)\d{3,4}$/.test(c);
  }
  function adaptivePriceDec(n, dec = 2) {
    const base = Number.isFinite(Number(dec)) ? Math.max(0, Math.min(8, Number(dec))) : 2;
    if (!Number.isFinite(n) || n <= 0) return base;
    const a = Math.abs(n);
    if (a < 0.0001) return Math.max(base, 8);
    if (a < 0.001) return Math.max(base, 7);
    if (a < 0.01) return Math.max(base, 6);
    if (a < 0.1) return Math.max(base, 5);
    if (a < 1) return Math.max(base, 4);
    return base;
  }
  function resolvePriceDecimals(meta, refPx, secid) {
    const m = meta || {};
    const metaDec = Number(m.decimals);
    const n = Number(refPx);
    const sid = String(secid || m.secid || "");
    const isCrypto = /^crypto\./i.test(sid) || String(m.asset_type || "").toLowerCase() === "crypto" || String(m.region || "").toUpperCase() === "CRYPTO";
    let pxDec = (String(m.asset_type || "").toLowerCase() === "otc_fund" || /^of\./i.test(sid)) ? 4 : (is3DecAsset(sid, m.asset_type) ? 3 : 2);
    if (Number.isFinite(n) && n > 0) {
      if (n < 0.0001) pxDec = 8;
      else if (n < 0.001) pxDec = 7;
      else if (n < 0.01) pxDec = 6;
      else if (n < 0.1) pxDec = 5;
      else if (n < 1) pxDec = Math.max(pxDec, 4);
      else if (isCrypto) pxDec = n >= 100 ? 2 : (n >= 10 ? 3 : 4);
    } else if (isCrypto) {
      pxDec = 4;
    }
    if (Number.isFinite(metaDec) && metaDec >= 0 && metaDec <= 8) return Math.min(8, Math.max(metaDec, pxDec));
    return Math.min(8, pxDec);
  }
  window.__haoziResolvePriceDecimals = resolvePriceDecimals;
  function bjTodayISO(d) {
    const ms = (d instanceof Date ? d.getTime() : Date.now()) + 8 * 3600000;
    return new Date(ms).toISOString().slice(0, 10);
  }
  function fmtPx(v, dec = 2) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return "--";
    return n.toFixed(adaptivePriceDec(n, dec));
  }
  function _isEmptyVal(v) {
    return v === null || v === undefined || v === "" || typeof v === "boolean";
  }
  function fmtPct(v) {
    if (_isEmptyVal(v)) return "--";
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    const norm = Math.abs(n) < 0.005 ? 0 : n;
    return (norm > 0 ? "+" : "") + norm.toFixed(2) + "%";
  }
  function fmtDrawdown(v) {
    if (_isEmptyVal(v)) return "--";
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    const mag = Math.abs(n);
    if (mag < 0.005) return "0.00%";
    return "-" + mag.toFixed(2) + "%";
  }
  function fmtMoney(v) {
    if (_isEmptyVal(v)) return "--";
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + "亿";
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + "万";
    return n.toFixed(2);
  }
  function splitPrice(v, dec = 2) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return { int: "--", dec: "" };
    if (Math.abs(n) >= 1e21) return { int: n.toExponential(2), dec: "" };
    const effDec = adaptivePriceDec(n, dec);
    const s = n.toFixed(effDec).split(".");
    return { int: s[0], dec: s.length > 1 ? "." + s[1] : "" };
  }
  function currencySym(regionOrCur, secid) {
    const s = String(regionOrCur || "").toUpperCase();
    if (s === "US" || s === "USD" || s === "CRYPTO" || s === "USDT") return "$";
    if (s === "HK" || s === "HKD") return "HK$";
    const sid = String(secid || "");
    if (/^(105|106|107|crypto)\./i.test(sid) || /^1\.900\d{3}$/.test(sid)) return "$";
    if (sid.startsWith("116.") || /^0\.200\d{3}$/.test(sid)) return "HK$";
    return "¥";
  }
  function upDownCls(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n === 0) return "";
    return n > 0 ? "c-up" : "c-down";
  }
  function withAlpha(color, alpha) {
    const a = Math.max(0, Math.min(1, Number(alpha)));
    const c = String(color || "").trim();
    const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      return `rgba(${r},${g},${b},${a})`;
    }
    const rgb = c.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (rgb) return `rgba(${rgb[1]},${rgb[2]},${rgb[3]},${a})`;
    return c || `rgba(148,163,184,${a})`;
  }
  function isAShareSecid(secid, region) {
    const r = String(region || "").toUpperCase();
    if (r === "US" || r === "HK" || r === "CRYPTO") return false;
    if (r === "CN") return true;
    const sid = String(secid || "");
    if (/^(105|106|107|116|crypto)\./i.test(sid)) return false;
    return /^(0|1)\./.test(sid) || /^\d{6}$/.test(sid);
  }
  function isHkSecid(secid, region) {
    const r = String(region || "").toUpperCase();
    if (r === "HK") return true;
    if (r === "CN" || r === "US") return false;
    const sid = String(secid || "").trim();
    return sid.startsWith("116.") || /^\d{5}$/.test(sid);
  }
  function currencyCodeOf(region, secid) {
    const r = String(region || "").toUpperCase();
    if (r === "US" || r === "USD" || r === "CRYPTO" || r === "USDT" || /^crypto\./i.test(String(secid || ""))) return "USD";
    if (r === "HK" || r === "HKD") return "HKD";
    if (r === "CN" || r === "CNY") return "CNY";
    const sid = String(secid || "").trim();
    if (/^(105|106|107)\./.test(sid)) return "USD";
    if (sid.startsWith("116.") || /^\d{5}$/.test(sid)) return "HKD";
    return "CNY";
  }

  function isStarMarketSecid(secid, region) {
    if (!isAShareSecid(secid, region)) return false;
    const sid = String(secid || "").trim();
    const code = sid.includes(".") ? sid.split(".")[1] : sid;
    return /^(?:688|689)/.test(code);
  }

  function isBjMarketSecid(secid, region) {
    if (!isAShareSecid(secid, region)) return false;
    const sid = String(secid || "").trim();
    const code = sid.includes(".") ? sid.split(".")[1] : sid;
    return /^(?:8|4|920)/.test(code);
  }

  function getLotSize(secid, region) {
    const sid = String(secid || "").trim();
    const code = sid.includes(".") ? sid.split(".")[1] : sid;
    if (isHkSecid(sid, region)) {
      if (window.HaoziQuant && typeof window.HaoziQuant.getHkLotSize === "function") {
        return window.HaoziQuant.getHkLotSize(code);
      }
      return 100;
    }
    if (!isAShareSecid(sid, region)) return 1;
    if (isStarMarketSecid(sid, region)) return 200;
    return 100;
  }

  function calcAllinShares(cash, price, secid, region, fxRate) {
    const c = Number(cash);
    const p = Number(price);
    const fx = (Number.isFinite(Number(fxRate)) && Number(fxRate) > 0) ? Number(fxRate) : 1;
    const lot = getLotSize(secid, region);
    const isStar = isStarMarketSecid(secid, region);
    const isBj = isBjMarketSecid(secid, region);
    const isHk = isHkSecid(secid, region);
    if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(p) || p <= 0) {
      return { shares: 0, remain: Number.isFinite(c) && c > 0 ? c : 0, lot, isStar, isBj, isHk, fx };
    }
    const feeBps = (state && state.settings && state.settings.params && Number.isFinite(Number(state.settings.params.cost_bps)))
      ? Math.max(0, Math.min(200, Number(state.settings.params.cost_bps)))
      : 15;
    const _hkCode5 = isHk ? String(secid || "").split(".").pop().padStart(5, "0") : "";
    const _isHkEtf = isHk && ["02800", "03033", "02828", "03067", "03188", "02822"].includes(_hkCode5);
    const feeRate = (feeBps > 0 && isHk && !_isHkEtf) ? (feeBps / 10000 + 0.001) : (feeBps / 10000);
    const unitPriceCny = p * fx;
    const unitCostCny = unitPriceCny * (1 + feeRate);
    const isCrypto = /^crypto\./i.test(String(secid || "")) || String(region || "").toUpperCase() === "CRYPTO";
    const raw = isCrypto ? (Math.floor(((c + 1e-9) / unitCostCny) * 1e4) / 1e4) : Math.floor((c + 1e-9) / unitCostCny);
    const shares = isCrypto ? (raw >= 0.0001 ? raw : 0) : (isStar ? (raw >= 200 ? raw : 0) : (isBj ? (raw >= 100 ? raw : 0) : (lot > 1 ? Math.floor(raw / lot) * lot : raw)));
    const grossCny = Math.round(shares * unitPriceCny * 100) / 100;
    const buyFeeCny = Math.round(grossCny * feeRate * 100) / 100;
    const remain = Math.max(0, Math.round((c - grossCny - buyFeeCny) * 100) / 100);
    return { shares, remain, lot, isStar, isBj, isHk, isCrypto, fx };
  }

  function preferredScrollBehavior() {
    return (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) ? "auto" : "smooth";
  }

  function isTextInput(el) {
    if (!el || !el.tagName) return false;
    if (el.readOnly || el.disabled) return false;
    const tag = el.tagName.toUpperCase();
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") {
      const t = String(el.type || "text").toLowerCase();
      return !/^(checkbox|radio|range|button|submit|reset|file|color|image|hidden|date|time|datetime-local|month|week)$/.test(t);
    }
    return !!el.isContentEditable;
  }

  function closestFromEvent(e, sel) {
    const t = e && e.target;
    if (!t) return null;
    const el = t.nodeType === 3 ? t.parentElement : t;
    return el && typeof el.closest === "function" ? el.closest(sel) : null;
  }

  const ALLOWED_BADGE_TONES = new Set(["buy", "sell", "danger", "hold", "neutral"]);
  function safeBadgeTone(tone) {
    const t = String(tone || "").trim().toLowerCase();
    return ALLOWED_BADGE_TONES.has(t) ? t : "neutral";
  }

  function calcChartRightPad(values, formatter, extraLabels) {
    let maxLen = 0;
    const arr = Array.isArray(values) ? values : [];
    for (let i = 0; i < arr.length; i++) {
      const v = Number(arr[i]);
      if (!Number.isFinite(v)) continue;
      const s = String(formatter ? formatter(v) : v);
      if (s.length > maxLen) maxLen = s.length;
    }
    const extras = Array.isArray(extraLabels) ? extraLabels : [];
    for (let i = 0; i < extras.length; i++) {
      const s = String(extras[i] || "");
      // CJK chars count ~1.6x width
      let w = 0;
      for (let j = 0; j < s.length; j++) w += s.charCodeAt(j) > 127 ? 1.65 : 1;
      if (w > maxLen) maxLen = Math.ceil(w);
    }
    // v31.3.0 UX: Compact Y-axis gutter on portrait mobile so K-line candles get +35–60px extra width
    return Math.max(46, Math.min(72, Math.ceil(maxLen * 6.0) + 10));
  }

  function _fmtWarnText(w) {
    if (w == null) return "";
    if (typeof w === "string" || typeof w === "number") return String(w).trim();
    if (typeof w === "object") {
      const s = w.text || w.msg || w.message || w.detail || w.label || w.title || w.reason || "";
      if (typeof s === "string" || typeof s === "number") return String(s).trim();
    }
    return "";
  }

  function setReadoutParts(el, parts) {
    if (!el) return;
    if (!Array.isArray(parts)) {
      el.innerHTML = `<span class="cr-item">${escHtml(parts || "")}</span>`;
      return;
    }
    const renderOne = (x) => (x && typeof x === "object")
      ? `<span class="cr-item${x.cls ? " " + escHtml(x.cls) : ""}">${escHtml(x.t || "")}</span>`
      : `<span class="cr-item">${escHtml(x)}</span>`;
    if (parts.some((x) => x && x.row)) {
      el.innerHTML = parts.filter(Boolean).map((r) => `<div class="cr-row ${escHtml(r.cls || "")}">${(r.items || []).filter(Boolean).map(renderOne).join("")}</div>`).join("");
      return;
    }
    el.innerHTML = `<div class="cr-row cr-row-flat">${parts.filter((x) => x !== null && x !== undefined && x !== "").map(renderOne).join("")}</div>`;
  }

  function bindChartTouchLock(box) {
    if (!box || box.dataset.touchLocked === "1") return;
    box.dataset.touchLocked = "1";
    let sx = 0, sy = 0, dir = null;
    let scrollLocked = false;
    let prevScrollOverflow = "";
    let scrubRaf = 0, pendingScrub = null;
    let twoRaf = 0, pendingTwo = null;
    let pMidX = 0, pDist = 0, pStart = 0, pEnd = 100, pPlotLeft = 8, pPlotW = 300;

    const getInst = () => {
      if (box.id === "mainChartBox" && state.chartInst && !state.chartInst.isDisposed()) return state.chartInst;
      if (box.id === "simChartBox" && state.simChartInst && !state.simChartInst.isDisposed()) return state.simChartInst;
      return null;
    };
    const lockScroll = () => {
      if (scrollLocked) return;
      scrollLocked = true;
      box.classList.add("v1020-chart-locked");
      const scParent = document.getElementById("iosScroll");
      if (scParent) {
        prevScrollOverflow = scParent.style.overflowY;
        scParent.style.overflowY = "hidden";
        scParent.style.touchAction = "none";
      }
    };
    const unlockScroll = () => {
      if (scrubRaf) { cancelAnimationFrame(scrubRaf); scrubRaf = 0; }
      if (twoRaf) { cancelAnimationFrame(twoRaf); twoRaf = 0; }
      pendingScrub = null;
      pendingTwo = null;
      if (scrollLocked) {
        scrollLocked = false;
        box.classList.remove("v1020-chart-locked");
        const scParent = document.getElementById("iosScroll");
        if (scParent) {
          scParent.style.overflowY = prevScrollOverflow || "";
          scParent.style.touchAction = "";
        }
      }
    };
    let lastHapticAt = 0;
    const dispatchScrubAt = (clientX, clientY, withHaptic) => {
      const inst = getInst();
      if (!inst) return;
      const rect = box.getBoundingClientRect();
      const lx = Math.max(2, Math.min(rect.width - 2, clientX - rect.left));
      const ly = Math.max(2, Math.min(rect.height - 2, clientY - rect.top));
      try { inst.dispatchAction({ type: "showTip", x: lx, y: ly }); } catch (_) {}
      if (withHaptic && typeof Native !== "undefined" && Native && typeof Native.haptic === "function") {
        const now = Date.now();
        if (now - lastHapticAt >= 55) { lastHapticAt = now; Native.haptic("selection"); }
      }
    };
    const scheduleScrub = (clientX, clientY) => {
      pendingScrub = { x: clientX, y: clientY };
      if (scrubRaf) return;
      scrubRaf = requestAnimationFrame(() => {
        scrubRaf = 0;
        const pt = pendingScrub;
        pendingScrub = null;
        if (pt) dispatchScrubAt(pt.x, pt.y, true);
      });
    };
    const initTwoFinger = (t0, t1) => {
      const inst = getInst();
      pMidX = (t0.clientX + t1.clientX) / 2;
      pDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const rect = box.getBoundingClientRect();
      pPlotLeft = rect.left + 8;
      pPlotW = Math.max(120, rect.width - 68);
      pStart = 0; pEnd = 100;
      if (inst) {
        try {
          const dz = (inst.getOption()?.dataZoom || [])[0];
          if (dz && typeof dz.start === "number" && typeof dz.end === "number") {
            pStart = dz.start;
            pEnd = dz.end;
          }
          inst.dispatchAction({ type: "hideTip" });
        } catch (_) {}
      }
    };
    window.__v1020UnlockChartLongPress = unlockScroll;
    if (!window.__v1020GlobalUnlockBound) {
      window.__v1020GlobalUnlockBound = true;
      const _globUnlock = () => {
        if (typeof window.__v1020UnlockChartLongPress === "function") window.__v1020UnlockChartLongPress();
      };
      window.addEventListener("touchend", _globUnlock, { passive: true });
      window.addEventListener("touchcancel", _globUnlock, { passive: true });
      window.addEventListener("blur", _globUnlock, { passive: true });
    }
    box.addEventListener("touchstart", (e) => {
      if (window.__haoziRangeModeActive) return;
      if (e.touches.length >= 2) {
        dir = "two";
        lockScroll();
        initTwoFinger(e.touches[0], e.touches[1]);
        return;
      }
      if (e.touches.length === 1) {
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        dir = null;
      }
    }, { capture: true, passive: true });
    box.addEventListener("touchmove", (e) => {
      if (window.__haoziRangeModeActive) return;
      if (e.touches.length >= 2) {
        if (dir !== "two") {
          dir = "two";
          lockScroll();
          initTwoFinger(e.touches[0], e.touches[1]);
        }
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        if (box.id === "mainChartBox" && state.chartMode === "kline") {
          const t0 = e.touches[0], t1 = e.touches[1];
          const curMidX = (t0.clientX + t1.clientX) / 2;
          const curDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
          const origSpan = Math.max(4, pEnd - pStart);
          const panShiftPct = -((curMidX - pMidX) / pPlotW) * origSpan;
          const distDelta = Math.abs(curDist - pDist);
          const scale = (pDist > 18 && curDist > 18 && distDelta >= 16) ? (pDist / curDist) : 1;
          const barsLen = Number(state._v121BarsLen) || 120;
          const minSpan = Math.max(4, Math.min(18, 1200 / Math.max(20, barsLen)));
          const newSpan = Math.max(minSpan, Math.min(100, origSpan * scale));
          const anchorRatio = Math.max(0, Math.min(1, (pMidX - pPlotLeft) / pPlotW));
          const anchorPct = pStart + origSpan * anchorRatio + panShiftPct;
          let nextStart = anchorPct - newSpan * anchorRatio;
          let nextEnd = nextStart + newSpan;
          if (nextStart < 0) { nextEnd = Math.min(100, nextEnd - nextStart); nextStart = 0; }
          if (nextEnd > 100) { nextStart = Math.max(0, nextStart - (nextEnd - 100)); nextEnd = 100; }
          pendingTwo = { start: nextStart, end: nextEnd };
          if (!twoRaf) {
            twoRaf = requestAnimationFrame(() => {
              twoRaf = 0;
              const z = pendingTwo;
              pendingTwo = null;
              const inst = getInst();
              if (z && inst) {
                try { inst.dispatchAction({ type: "dataZoom", start: z.start, end: z.end }); } catch (_) {}
              }
            });
          }
        }
        return;
      }
      if (e.touches.length !== 1 || dir === "two_cooldown") return;
      const cx = e.touches[0].clientX;
      const cy = e.touches[0].clientY;
      const dx = Math.abs(cx - sx);
      const dy = Math.abs(cy - sy);
      if (!dir && (dx > 6 || dy > 6)) {
        dir = dy > dx * 1.25 ? "v" : "h";
        if (dir === "h") lockScroll();
      }
      if (dir === "v") {
        e.stopPropagation();
      } else if (dir === "h") {
        if (e.cancelable) e.preventDefault();
        e.stopPropagation();
        scheduleScrub(cx, cy);
      }
    }, { capture: true, passive: false });
    let lastTapAt = 0, lastTapX = 0, lastTapY = 0, lastTouchTapAt = 0;
    const _tryDoubleTapReset = (cx, cy, isTouch) => {
      if (box.id !== "mainChartBox" || state.chartMode !== "kline") return false;
      const now = Date.now();
      if (!isTouch && now - lastTouchTapAt < 500) return false;
      if (isTouch) lastTouchTapAt = now;
      if (lastTapAt && (now - lastTapAt) > 20 && (now - lastTapAt) < 280 && Math.abs(cx - lastTapX) < 28 && Math.abs(cy - lastTapY) < 28) {
        lastTapAt = 0;
        const inst = getInst();
        if (inst) {
          try {
            inst.dispatchAction({ type: "dataZoom", start: 0, end: 100 });
            if (typeof Native !== "undefined" && Native && typeof Native.haptic === "function") Native.haptic("light");
            showToast("已重置图表缩放");
          } catch (_) {}
        }
        return true;
      }
      lastTapAt = now; lastTapX = cx; lastTapY = cy;
      return false;
    };
    box.addEventListener("click", (e) => {
      if (window.__haoziRangeModeActive || box.id !== "mainChartBox") return;
      _tryDoubleTapReset(e.clientX || 0, e.clientY || 0, false);
    }, { passive: true });
    box.addEventListener("touchend", (e) => {
      const wasQuickTap = !dir && e.touches.length === 0 && e.changedTouches && e.changedTouches.length === 1;
      const wasTwo = dir === "two" || dir === "two_cooldown";
      if (e.touches.length === 1 && wasTwo) {
        dir = "two_cooldown";
        return;
      }
      if (e.touches.length === 0) {
        unlockScroll();
        dir = null;
        if (wasQuickTap) {
          const ct = e.changedTouches[0];
          if (Math.abs((ct.clientX || 0) - sx) < 12 && Math.abs((ct.clientY || 0) - sy) < 12) {
            const didReset = _tryDoubleTapReset(ct.clientX || 0, ct.clientY || 0, true);
            if (!didReset) dispatchScrubAt(ct.clientX || 0, ct.clientY || 0, true);
          }
        }
      }
    }, { capture: true, passive: true });
    box.addEventListener("touchcancel", () => {
      unlockScroll();
      dir = null;
      const inst = getInst();
      if (inst) { try { inst.dispatchAction({ type: "hideTip" }); } catch (_) {} }
    }, { capture: true, passive: true });
  }

  const RECENT_STOCKS_KEY = "hz_recent_stocks";
  function getRecentStocks() {
    try {
      const arr = JSON.parse(lsGet(RECENT_STOCKS_KEY, "[]"));
      if (!Array.isArray(arr)) return [];
      return arr.filter((x) => x && x.secid).slice(0, 6);
    } catch (_) {
      return [];
    }
  }
  function recordRecentStock(secid, name, code) {
    const sid = String(secid || "").trim();
    if (!sid) return;
    const fallbackCode = sid.includes(".") ? sid.split(".")[1] : sid;
    const list = getRecentStocks().filter((x) => x.secid !== sid);
    const prev = getRecentStocks().find((x) => x.secid === sid) || {};
    list.unshift({
      secid: sid,
      name: String(name || prev.name || fallbackCode).trim(),
      code: String(code || prev.code || fallbackCode).trim(),
    });
    lsSet(RECENT_STOCKS_KEY, JSON.stringify(list.slice(0, 6)));
  }

  function sanitizeFilename(name, fallback) {
    const s = String(name || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_").replace(/^\.+/, "").trim();
    return s || (fallback || "export.txt");
  }

  function csvCell(v) {
    let s = v == null ? "" : String(v);
    const trimmed = s.trimStart();
    const isSafeNumber = /^[+-]?\d+(\.\d+)?%?$/.test(trimmed);
    if (!isSafeNumber && /^[=+\-@\t\r\n|]/.test(trimmed)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function isValidStockCode(q) {
    const s = String(q || "").trim();
    return /^(\d{5,6}|[A-Za-z]{1,5}([.-][A-Za-z])?|(0|1|105|106|107|116)\.[A-Za-z0-9._-]{1,12})$/.test(s);
  }

  /* ---------- Global State ---------- */
  const TAB_ORDER = ["pool", "quote", "monitor"];
  const RANGE_OPTS = [
    { k: "3m", l: "3月" }, { k: "6m", l: "6月" }, { k: "1y", l: "1年" },
    { k: "2y", l: "2年" }, { k: "3y", l: "3年" }, { k: "all", l: "全部" },
    { k: "custom", l: "自定义" },
  ];
  const MODE_OPTS = [
    { k: "auto_best", l: "智选推荐" },
    { k: "s1_vol_tgt", l: "双核驭波" },
    { k: "d14a", l: "磐石稳趋" },
    { k: "v3_b", l: "长风捕龙" },
  ];
  const MODES = MODE_OPTS;
  // [DO_NOT_DELETE] 主题调色板注册表，与 ios_glass.css data-palette 变量一一对应
  const PALETTE_OPTS = [
    { k: "champagne", l: "香槟铂金", dot: "#d4b483" },
    { k: "glacier", l: "冰川钛蓝", dot: "#67b8f7" },
    { k: "emerald", l: "翠玉青瓷", dot: "#34d399" },
    { k: "amethyst", l: "雾紫星曜", dot: "#b794f4" },
    { k: "crimson", l: "酒红鎏铜", dot: "#d98996" },
  ];
  const VALID_PALETTES = new Set(PALETTE_OPTS.map((p) => p.k));
  function normalizePalette(p) {
    const k = String(p || "").trim().toLowerCase();
    return VALID_PALETTES.has(k) ? k : "champagne";
  }
  function normalizeClientMode(m) {
    if (window.HaoziQuant && typeof window.HaoziQuant.normalizeMode === "function") {
      return window.HaoziQuant.normalizeMode(m);
    }
    if (m === "s1_vol_tgt" || m === "d14a" || m === "v3_b" || m === "auto_best") return m;
    if (m === "v7_dk_pro" || m === "dk_short") return "v3_b";
    if (m === "dk_swing" || m === "v3_a" || m === "s1_pure" || m === "s1" || m === "v6_adaptive" || m === "v6_master" || m === "v5_adaptive" || m === "v2_gated") return "s1_vol_tgt";
    return "auto_best";
  }

  const state = {
    tab: "quote",
    quoteSubTab: "detail",
    riskSubTab: "monitor",
    analysisCache: new Map(),
    scrollMap: (typeof window !== "undefined" ? (window.__hzScrollMap = { watch: 0, quote: 0, pool: 0, "monitor:holdings": 0, "monitor:sim": 0 }) : { watch: 0, quote: 0 }),
    secid: (window.HaoziSmartUx && window.HaoziSmartUx.getLastSecid()) || "",
    mode: "auto_best",
    range: "1y",
    appliedMode: "auto_best",
    appliedRange: "1y",
    customStart: "",
    customEnd: "",
    customApplied: false,
    appliedCustomStart: "",
    appliedCustomEnd: "",
    appliedCustomApplied: false,
    monitorReqSeq: 0,
    monitorLoadSeq: 0,
    monitorControlBusy: false,
    monitorEpoch: 0,
    watchlistSeq: 0,
    bootstrapSeq: 0,
    settingsBusy: false,
    settingsSeq: 0,
    trackerMutating: false,
    trackerPollTimer: null,
    userDirtyModeRange: false,
    chartMode: "intraday",
    viewMode: "pro",
    theme: lsGet("hz_theme", "auto"),
    colorScheme: lsGet("hz_color", "cn"),
    palette: normalizePalette(lsGet("hz_palette", "champagne")),
    watchEditMode: false,
    userSelectedStock: false,
    loadingWatch: false,
    watchError: "",
    watchLoaded: false,
    openingSettings: false,
    watchMutatingSecids: new Set(),
    allinCapital: lsGetNum("hz_allin_cap", 100000),
    highlightTrade: null, // { eIdx, xIdx }

    settings: null,
    overview: [],
    watchlist: [],
    analysis: null,
    fundamentals: null,
    profile: null,
    intraday: null,
    intradayLoading: false,
    intradayReqSeq: 0,
    lastChartKey: "",

    poolSubTab: "autopilot",
    radarSourceTab: "a_top20",
    autopilot: null,
    apLoading: false,
    apError: "",
    apBusy: false,
    apLoadSeq: 0,
    apShowWhy: false,
    apInlineSyncKey: "",
    pool: null,
    poolFilter: "all",
    poolReqSeq: 0,
    poolPollTimer: null,
    loadingPool: false,
    poolError: "",

    radar: null,
    radarSizing: lsGet("hz_radar_sizing", "equal") === "inv_vol" ? "inv_vol" : "equal",
    radarFromCache: false,
    radarLoading: false,
    radarError: "",
    radarReqSeq: 0,
    radarSyncingCodes: new Set(),
    radarStMult: null,
    radarContext: null,

    simSubTab: "live",
    liveSim: null,
    simReqSeq: 0,
    simMutationSeq: 0,
    simStatusSeq: 0,
    simMutating: false,
    loadingSim: false,
    simError: "",
    aiRange: "1y",
    aiSim: null,
    aiSimKey: "",
    aiSimReqSeq: 0,
    aiSimAbort: null,
    aiSimPollTimer: null,
    loadingAiSim: false,
    aiSimError: "",
    simBuyTarget: "",
    simBuyPrice: "",
    simSellPrice: "",

    monitor: null,
    loadingMonitor: false,
    monitorError: "",
    monitorPollTimer: null,

    stockReqSeq: 0,
    stockAbort: null,
    loadingStock: false,
    stockError: "",
    refreshing: false,
    sheetSeq: 0,
    searchSeq: 0,
    searchTimer: null,
    chartInst: null,
    simChartInst: null,
    sheetOnCloseRollback: null,
  };

  /* ---------- Toast & Busy Guard ---------- */
  let toastTimer = null;
  function humanizeUiErrorText(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const m = s.match(/^([^：:]+[：:])\s*(.+)$/);
    const prefix = m ? m[1] : "";
    const body = m ? m[2] : s;
    if (/Failed to fetch|Load failed|NetworkError|Internet connection appears to be offline|offline/i.test(body)) return prefix + "网络连接不稳定，请稍后重试";
    if (/AbortError|BRIDGE_TIMEOUT|HTTP_TIMEOUT|timeout|timed out/i.test(body)) return prefix + "请求响应超时，请稍后重试";
    if (/HTTP[_\s]*429|Too Many Requests/i.test(body)) return prefix + "请求较频繁，请稍等片刻再试";
    if (/HTTP[_\s]*5\d\d|Bad Gateway|Service Unavailable/i.test(body)) return prefix + "行情服务暂时繁忙，已自动尝试备用源";
    if (/^(TypeError|SyntaxError|ReferenceError):/i.test(body)) return prefix + "数据处理异常，请稍后重试";
    return s;
  }

  function showToast(msg) {
    const el = document.getElementById("iosToast");
    if (!el) return;
    const text = humanizeUiErrorText(msg);
    el.classList.remove("has-undo");
    el.textContent = text;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), text.length > 18 ? 3200 : 2300);
  }

  function showUndoToast(msg, onUndo, durationMs = 4000) {
    const el = document.getElementById("iosToast");
    if (!el) return;
    el.classList.add("has-undo");
    el.innerHTML = `<span class="toast-msg">${escHtml(String(msg || ""))}</span><button type="button" class="toast-undo-btn" id="iosToastUndoBtn">撤销</button>`;
    el.classList.add("show");
    clearTimeout(toastTimer);
    const btn = document.getElementById("iosToastUndoBtn");
    if (btn) {
      btn.onclick = (e) => {
        e.stopPropagation();
        clearTimeout(toastTimer);
        el.classList.remove("show", "has-undo");
        if (typeof onUndo === "function") onUndo();
      };
    }
    toastTimer = setTimeout(() => {
      el.classList.remove("show", "has-undo");
    }, durationMs);
  }

  async function withBusy(btn, fn) {
    if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      showToast("操作失败：" + (err && err.message ? err.message : "请稍后重试"));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ---------- Theme, Palette, Color & Mood Application ---------- */

  function isLightTheme() {
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "light") return true;
    if (attr === "dark") return false;
    return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
  }

  function applyVisualPrefs(theme, colorScheme, palette, opts) {
    const t = theme || "auto";
    const pal = normalizePalette(palette || state.palette);
    const syncNative = !(opts && opts.syncNative === false);
    if (t === "light" || t === "dark") {
      document.documentElement.setAttribute("data-theme", t);
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    document.documentElement.setAttribute("data-color", colorScheme || "cn");
    if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") { try { window.HaoziChroma.syncFromDom(true); } catch (_) {} }
    queueMicrotask(()=>window.dispatchEvent(new Event("lens-palette")));
    document.documentElement.setAttribute("data-palette", pal);
    try {
      const effLight = isLightTheme();
      if (effLight) {
        const _hadOled = Boolean((document.documentElement && document.documentElement.classList.contains("v1020-oled-black")) || (document.body && document.body.classList.contains("v1020-oled-black")));
        if (document.documentElement) document.documentElement.classList.remove("v1020-oled-black");
        if (document.body) document.body.classList.remove("v1020-oled-black");
        if (_hadOled) { try { localStorage.setItem("haozi_v1020_oled_black", "0"); } catch (_) {} }
      }
      const iconUrl = effLight ? "/icon-light.png" : "/icon-dark.png";
    const _v91Btn = document.getElementById("v91IosBrandBtn");
    if (_v91Btn && typeof getV91IosTheme === "function") { const _t = getV91IosTheme(); _v91Btn.style.background = _t.bg; _v91Btn.innerHTML = _t.svg; }
      document.querySelectorAll(".brand-logo, [data-app-icon]").forEach((img) => {
        if (img.getAttribute("src") !== iconUrl) img.setAttribute("src", iconUrl);
      });
    } catch (_) {}
    if (syncNative) {
      try {
        const schemeId = (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.v91Scheme) || lsGet("hz_v91_scheme", "obsidian_glass");
        const isOled = Boolean(document.body && (document.documentElement.classList.contains("v1020-oled-black") || document.body.classList.contains("v1020-oled-black")));
        const pair = V91_IOS_NATIVE_BG_MAP[schemeId] || V91_IOS_NATIVE_BG_MAP.obsidian_glass;
        const effDark = isOled || !isLightTheme();
        const bgHex = isOled ? "#000000" : (effDark ? pair.dark : pair.light);
        const accentHex = (getComputedStyle(document.documentElement).getPropertyValue("--accent") || "").trim();
        Native.setTheme({ theme: t === "auto" ? "auto" : (isOled ? "dark" : t), scheme: schemeId, bgHex, accentHex, oled: isOled });
      } catch (_) {}
    }
  }

  // v18.5.0 Phase 2 Consolidation: Single authoritative 6-skin native background map
  const V91_IOS_NATIVE_BG_MAP = {
    obsidian_glass: { dark: "#0C0E12", light: "#F0F2F5" },
    cyber_monolith: { dark: "#0D0E11", light: "#EFEFF2" },
    carbon_telemetry: { dark: "#0D0E10", light: "#F0F1F3" },
    titanium_synth: { dark: "#0F1115", light: "#ECEFF3" },
    neon_biosphere: { dark: "#111112", light: "#F3F2EE" },
    aurora_neural: { dark: "#111018", light: "#F2F1F6" },
    nothing_mono: { dark: "#0B0B0C", light: "#EFEFED" },
    nordic_frost: { dark: "#101316", light: "#EEF1F4" },
    midnight_indigo: { dark: "#0B1018", light: "#EEF2F7" },
    graphite_amber: { dark: "#110E0B", light: "#F4F0E9" },
  };
  window.V91_IOS_NATIVE_BG_MAP = V91_IOS_NATIVE_BG_MAP;

  function mountRiskSubTabBar(sc, activeKey) {
    if (!sc || sc.querySelector("#v90RiskSeg")) return;
    const isSim = activeKey === "sim";
    const seg = document.createElement("div");
    seg.className = "seg";
    seg.id = "v90RiskSeg";
    seg.style.marginBottom = "10px";
    seg.innerHTML = `<button type="button" class="seg-btn${isSim ? "" : " active"}" data-rsub="monitor">盘中风控</button><button type="button" class="seg-btn${isSim ? " active" : ""}" data-rsub="sim">模拟账本</button>`;
    sc.prepend(seg);
  }

  function updateAmbientMood(chgPct) {
    const n = Number(chgPct);
    const mood = !Number.isFinite(n) || n === 0 ? "neutral" : (n > 0 ? "up" : "down");
    document.documentElement.setAttribute("data-mood", mood);
  }

  function translateNetError(err, fallback) {
    if (!err) return fallback || "请求失败，请稍后重试";
    if (err.name === "AbortError") return "请求已取消";
    const msg = String(err.message || err || "");
    if (/HTTP_TIMEOUT|timed?\s*out|timeout/i.test(msg)) return "网络请求超时，请检查网络或稍后重试";
    if (/Failed to fetch|NetworkError|Load failed|fetch failed|ERR_NETWORK|ECONNREFUSED/i.test(msg)) return "网络连接失败，请检查网络或服务状态";
    if (err.name === "SyntaxError" || /Unexpected token|JSON\.parse|Unexpected end of JSON/i.test(msg)) return "服务器返回数据格式异常";
    return msg || fallback || "请求失败，请稍后重试";
  }

  async function api(url, opts) {
    let res;
    try {
      res = await fetch(url, opts);
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
      throw new Error(translateNetError(err, "网络连接失败"));
    }
    if (!res.ok) {
      let errMsg = `请求失败 (${res.status})`;
      try {
        const errData = await res.json();
        if (errData && errData.error) errMsg = translateNetError(errData.error, errMsg);
      } catch (_) {}
      throw new Error(errMsg);
    }
    let data;
    try {
      data = await res.json();
    } catch (err) {
      throw new Error(translateNetError(err, "服务器返回数据格式异常"));
    }
    if (data && data.ok === false) {
      const apiErr = new Error(translateNetError(data.error, `请求失败 (${res.status})`));
      apiErr.data = data;
      throw apiErr;
    }
    return data;
  }

  /* ---------- Bottom Sheet Engine (Direction-Locked Swipe + Focus/Inert + Escape + Velocity) ---------- */
  let lastFocusEl = null;
  let sheetCleanupTimer = null;
  let resetSheetDrag = null;

  function openSheet(title, bodyHtml, opts) {
    const o = opts || {};
    const bd = document.getElementById("sheetBackdrop");
    if (bd && bd.classList.contains("open") && typeof state.sheetOnCloseRollback === "function") {
      const prevRb = state.sheetOnCloseRollback;
      state.sheetOnCloseRollback = null;
      try { prevRb(); } catch (_) {}
    }
    sheetClosing = false;
    clearTimeout(sheetClosingTimer);
    sheetClosingTimer = null;
    const seq = ++state.sheetSeq;
    clearTimeout(sheetCleanupTimer);
    sheetCleanupTimer = null;
    if (typeof resetSheetDrag === "function") resetSheetDrag();
    state.sheetOnCloseRollback = o.onCloseRollback || null;
    const root = document.getElementById("appRoot");
    const panel = document.getElementById("sheetPanel");
    const stage = document.getElementById("appStage");
    const tabbar = document.getElementById("iosTabbar");
    if (!bd || !panel) return seq;
    if (!bd.classList.contains("open")) {
      lastFocusEl = document.activeElement && typeof document.activeElement.focus === "function" ? document.activeElement : null;
    }
    panel.innerHTML = `
      <div class="sheet-handle" id="sheetHandle"></div>
      <div class="sheet-hd">
        <div class="sheet-title" id="sheetTitle">${escHtml(title)}</div>
        <button type="button" class="sheet-close" id="sheetCloseBtn" aria-label="关闭">✕</button>
      </div>
      <div id="sheetBody">${bodyHtml}</div>
    `;
    panel.scrollTop = 0;
    const sb = document.getElementById("sheetBody");
    if (sb) sb.scrollTop = 0;
    panel.style.transition = "";
    panel.style.transform = "";
    if (stage) stage.inert = true;
    if (tabbar) tabbar.inert = true;
    bd.inert = false;
    bd.setAttribute("aria-hidden", "false");
    bd.classList.add("open");
    if (root) root.classList.add("sheet-active");
    Native.haptic("light");

    const closeBtn = document.getElementById("sheetCloseBtn");
    if (closeBtn) closeBtn.onclick = () => closeSheet(true);
    if (o.afterRender) o.afterRender(panel, seq);
    if (!panel.contains(document.activeElement)) {
      const focusTarget = closeBtn || panel;
      try { focusTarget.focus({ preventScroll: true }); } catch (_) { try { focusTarget.focus(); } catch (__) {} }
    }
    try { window.HaoziEventBus?.emit?.("sheet:changed", { open: true, title: String(title || "") }); } catch (_) {}
    return seq;
  }

  let sheetClosing = false;
  let sheetClosingTimer = null;
  function closeSheet(runRollback) {
    if (sheetClosing) return;
    const bdCheck = document.getElementById("sheetBackdrop");
    if (bdCheck && !bdCheck.classList.contains("open")) return;
    sheetClosing = true;
    clearTimeout(sheetClosingTimer);
    sheetClosingTimer = setTimeout(() => { sheetClosing = false; sheetClosingTimer = null; }, 260);
    if (typeof resetSheetDrag === "function") resetSheetDrag();
    const panel = document.getElementById("sheetPanel");
    if (panel && document.activeElement && panel.contains(document.activeElement) && typeof document.activeElement.blur === "function") {
      document.activeElement.blur();
    }
    const closeSeq = ++state.sheetSeq;
    clearTimeout(state.searchTimer);
    const root = document.getElementById("appRoot");
    const bd = document.getElementById("sheetBackdrop");
    const stage = document.getElementById("appStage");
    const tabbar = document.getElementById("iosTabbar");
    if (stage) stage.inert = false;
    if (tabbar) tabbar.inert = false;
    if (bd) {
      bd.classList.remove("open");
      bd.inert = true;
      bd.setAttribute("aria-hidden", "true");
    }
    if (root) root.classList.remove("sheet-active");
    try { window.HaoziEventBus?.emit?.("sheet:changed", { open: false }); } catch (_) {}
    if (panel) {
      panel.style.transition = "";
      panel.style.transform = "";
    }
    if (runRollback && typeof state.sheetOnCloseRollback === "function") {
      try { state.sheetOnCloseRollback(); } catch (_) {}
    }
    state.sheetOnCloseRollback = null;
    const prevFocus = lastFocusEl;
    lastFocusEl = null;
    if (prevFocus && document.contains(prevFocus) && typeof prevFocus.focus === "function") {
      try { prevFocus.focus({ preventScroll: true }); } catch (_) { try { prevFocus.focus(); } catch (__) {} }
    }
    clearTimeout(sheetCleanupTimer);
    sheetCleanupTimer = setTimeout(() => {
      if (state.sheetSeq === closeSeq && panel && bd && !bd.classList.contains("open")) {
        panel.innerHTML = "";
        panel.style.transform = "";
        panel.style.transition = "";
      }
    }, 360);
  }

  function bindSheetAndKeyboard() {
    const bd = document.getElementById("sheetBackdrop");
    const panel = document.getElementById("sheetPanel");
    const root = document.getElementById("appRoot");
    const sc = document.getElementById("iosScroll");

    if (bd && panel) {
      bd.addEventListener("click", (e) => { if (e.target === bd) closeSheet(true); });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && bd.classList.contains("open")) {
          e.preventDefault();
          closeSheet(true);
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          const target = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
          if (!target) return;
          if (isTextInput(target) || target.tagName === "BUTTON" || target.tagName === "A" || target.tagName === "SELECT") return;
          const btnEl = closestFromEvent(e, '[role="button"]');
          if (btnEl && !btnEl.hasAttribute("disabled") && btnEl.getAttribute("aria-disabled") !== "true") {
            e.preventDefault();
            btnEl.click();
          }
        }
      });
      let startX = 0, startY = 0, dy = 0, dragStartTime = 0, tracking = false, dragging = false, startedOnHandle = false, touchStartTarget = null, crossedThreshold = false;
      const hasInnerScroll = (targetEl) => {
        let el = targetEl && targetEl.nodeType === 3 ? targetEl.parentElement : targetEl;
        while (el && el !== panel) {
          if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight + 1) return true;
          el = el.parentElement;
        }
        const sb = document.getElementById("sheetBody");
        return (sb ? sb.scrollTop : panel.scrollTop) > 0;
      };
      const resetDrag = () => {
        tracking = false; dragging = false; startedOnHandle = false; touchStartTarget = null; dy = 0; dragStartTime = 0; crossedThreshold = false;
        panel.style.transition = "";
        panel.style.transform = "";
      };
      resetSheetDrag = resetDrag;
      panel.addEventListener("touchstart", (e) => {
        if (e.touches.length !== 1) { resetDrag(); return; }
        const onHandle = !!closestFromEvent(e, ".sheet-handle, .sheet-hd");
        touchStartTarget = e.target;
        if (onHandle || !hasInnerScroll(touchStartTarget)) {
          startX = e.touches[0].clientX;
          startY = e.touches[0].clientY;
          startedOnHandle = onHandle;
          dy = 0; dragStartTime = performance.now(); tracking = true; dragging = false;
        }
      }, { passive: true });
      panel.addEventListener("touchmove", (e) => {
        if (!tracking || e.touches.length !== 1) return;
        const curDx = e.touches[0].clientX - startX;
        const curDy = e.touches[0].clientY - startY;
        if (!dragging) {
          if (curDy > 10 && Math.abs(curDy) > Math.abs(curDx) * 1.4) {
            // Re-verify neither sheet nor inner scrollable container (e.g. .brief-pre) is scrolled
            if ((!startedOnHandle && hasInnerScroll(touchStartTarget || e.target)) || !e.cancelable) {
              tracking = false;
              return;
            }
            const ae = document.activeElement;
            if (isTextInput(ae) && panel.contains(ae)) ae.blur();
            dragging = true;
            dragStartTime = performance.now();
            panel.style.transition = "none";
          } else if (Math.abs(curDx) > 12 || curDy < -10) {
            tracking = false;
            return;
          }
        }
        if (dragging) {
          if (e.cancelable) e.preventDefault();
          if (curDy <= 0) {
            dy = 0;
            crossedThreshold = false;
            panel.style.transform = "translateY(0px)";
          } else {
            dy = curDy;
            const damped = dy <= 140 ? dy : 140 + (dy - 140) * 0.48;
            if (dy > 85 && !crossedThreshold) {
              crossedThreshold = true;
              Native.haptic("selection");
            } else if (dy <= 72 && crossedThreshold) {
              crossedThreshold = false;
            }
            panel.style.transform = `translateY(${Math.round(damped)}px)`;
          }
        }
      }, { passive: false });
      panel.addEventListener("touchend", () => {
        if (!tracking && !dragging) return;
        const dt = Math.max(1, performance.now() - dragStartTime);
        const v = dy / dt;
        const shouldClose = dragging && (dy > 85 || (dy > 32 && v > 0.45));
        if (shouldClose) {
          tracking = false; dragging = false; dy = 0; dragStartTime = 0;
          panel.style.transition = "";
          void panel.offsetHeight;
          closeSheet(true);
        } else {
          resetDrag();
        }
      });
      panel.addEventListener("touchcancel", resetDrag);
    }

    // Keyboard visibility -> hide floating TabBar & shrink Sheet height (filtered via isTextInput)
    const setKbd = (open) => { if (root) root.classList.toggle("kbd-open", !!open); };
    document.addEventListener("focusin", (e) => {
      if (isTextInput(e.target)) {
        setKbd(true);
        setTimeout(() => { try { e.target.scrollIntoView({ block: "center", behavior: preferredScrollBehavior() }); } catch (_) {} }, 180);
      }
    });
    document.addEventListener("focusout", () => {
      setTimeout(() => {
        const ae = document.activeElement;
        if (!isTextInput(ae)) setKbd(false);
      }, 120);
    });
    const bindSwipeDismissKbd = (el) => {
      if (!el) return;
      let touchStartY = 0;
      el.addEventListener("touchstart", (e) => { if (e.touches.length === 1) touchStartY = e.touches[0].clientY; }, { passive: true });
      el.addEventListener("touchmove", (e) => {
        if (e.touches.length === 1 && Math.abs(e.touches[0].clientY - touchStartY) > 14) {
          const ae = document.activeElement;
          if (isTextInput(ae)) ae.blur();
        }
      }, { passive: true });
    };
    bindSwipeDismissKbd(sc);
    // Decoupled from sheet panel swipe-to-dismiss so keyboard dismissal never conflicts with sheet drag

    if (window.visualViewport) {
      let _vvRaf = 0, _lastVvH = -1, _lastKbdInset = -1;
      const applyVV = () => {
        _vvRaf = 0; const vv = window.visualViewport;
        const h = Math.min(Math.floor(vv.height), Math.max(160, Math.floor(vv.height * 0.86)));
        const kbdInset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
        if (h !== _lastVvH) { _lastVvH = h; document.documentElement.style.setProperty("--vv-max-h", h + "px"); }
        if (kbdInset !== _lastKbdInset) { _lastKbdInset = kbdInset; document.documentElement.style.setProperty("--kbd-inset", kbdInset + "px"); }
      };
      const updateVV = () => { if (!_vvRaf) _vvRaf = requestAnimationFrame(applyVV); };
      window.visualViewport.addEventListener("resize", updateVV); window.visualViewport.addEventListener("scroll", updateVV, { passive: true }); applyVV();
    }
  }

  /* ---------- Data Loaders (Independent Settings + Zero Race) ---------- */
  async function hydrateLocalSettings() {
    const baseSettingsSeq = state.settingsSeq;
    try {
      const sRes = await api("/api/settings");
      if (sRes && sRes.settings && baseSettingsSeq === state.settingsSeq) {
        state.settings = sRes.settings;
        if (!state.userDirtyModeRange) {
          if (state.settings.mode) {
            const _rawSavedM = String(state.settings.mode || "").trim();
            state.mode = normalizeClientMode(_rawSavedM);
            state.appliedMode = state.mode;
            if (_rawSavedM && _rawSavedM !== state.mode && _rawSavedM !== "auto_best") {
              try {
                if (!localStorage.getItem("hz_v14_legacy_migrated")) {
                  localStorage.setItem("hz_v14_legacy_migrated", _rawSavedM + "->" + state.mode);
                  if (typeof showToast === "function") showToast(`已将旧版策略自动升级至 v14 新引擎`, "info");
                }
              } catch (_) {}
            }
          }
          if (state.settings.range) {
            state.range = state.settings.range;
            state.appliedRange = state.range;
          }
        }
      }
    } catch (_) {}
  }

  function syncWatchlistBadgesInDom() {
    const wl = Array.isArray(state.watchlist) ? state.watchlist : [];
    const cnt = wl.length;
    try {
      document.querySelectorAll('[data-qsub="watch"]').forEach((b) => {
        b.textContent = `我的自选 (${cnt})`;
      });
      const starBtn = document.getElementById("btnStarWatch");
      if (starBtn && state.secid && !state.watchMutatingSecids.has(state.secid)) {
        const starred = wl.some((w) => w && w.secid === state.secid);
        starBtn.textContent = starred ? "★ 已自选" : "☆ 加自选";
        starBtn.classList.toggle("primary", starred);
      }
    } catch (_) {}
  }

  async function loadBootstrap(forceRefresh) {
    const myBootSeq = ++state.bootstrapSeq;
    const myWatchSeq = ++state.watchlistSeq;
    state.loadingWatch = true;
    state.watchError = "";
    renderTopbar();
    if (isWatchView() && !state.watchlist.length) renderBody();
    try {
      await hydrateLocalSettings();

      const q = forceRefresh ? "?refresh=1" : "";
      const [wRes, oRes] = await Promise.allSettled([
        api("/api/watchlist" + q),
        api("/api/overview" + q),
      ]);
      if (myWatchSeq === state.watchlistSeq) {
        if (wRes.status === "fulfilled" && Array.isArray(wRes.value.watchlist)) {
          state.watchlist = mergeWatchlistSparks(wRes.value.watchlist);
          state.watchLoaded = true;
          state.watchError = "";
          if (!state.secid && !state.userSelectedStock) {
            state.secid = (state.watchlist[0] && state.watchlist[0].secid) || "1.688017";
          }
        } else {
          state.watchError = translateNetError(wRes.reason, "加载自选列表失败，请稍后重试");
          if (!state.secid && !state.userSelectedStock) {
            state.secid = "1.688017";
          }
        }
      }
      if (myBootSeq === state.bootstrapSeq && wRes.status === "fulfilled" && wRes.value) {
        if (wRes.value.market) state.marketStatus = wRes.value.market;
        if (wRes.value.data_source) state.activeSourceLabel = wRes.value.data_source;
        if (wRes.value.server_time) state.lastQuoteTime = wRes.value.server_time;
      }
      if (myBootSeq === state.bootstrapSeq && oRes.status === "fulfilled") {
        if (oRes.value && oRes.value.market) state.marketStatus = oRes.value.market;
        const ovList = Array.isArray(oRes.value.items) ? oRes.value.items : (Array.isArray(oRes.value.overview) ? oRes.value.overview : null);
        if (ovList && ovList.length) { state.overview = ovList; _lastOverviewFetchAt = Date.now(); _overviewSeq++; }
      }
      return wRes.status === "fulfilled";
    } finally {
      if (myBootSeq === state.bootstrapSeq) {
        state.loadingWatch = false;
        renderTopbar();
        syncWatchlistBadgesInDom();
        if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
        if (isWatchView()) renderBody();
        if (typeof hydrateWatchlistSparks === "function") {
          hydrateWatchlistSparks(Boolean(forceRefresh)).catch(() => {});
        }
      }
    }
  }

  let _lastOverviewFetchAt = 0;
  let _overviewInflight = null;
  let _overviewSeq = 0;
  async function loadOverview(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && (now - _lastOverviewFetchAt) < 12000 && Array.isArray(state.overview) && state.overview.some((x) => x && Number(x.price) > 0)) {
      return true;
    }
    if (!forceRefresh && _overviewInflight) return _overviewInflight;
    const myOvSeq = ++_overviewSeq;
    _lastOverviewFetchAt = now;
    const reqP = (async () => {
      try {
        const r = await api(`/api/overview${forceRefresh ? "?refresh=1" : ""}`);
        if (myOvSeq !== _overviewSeq) return false;
        if (r && r.market) state.marketStatus = r.market;
        const list = Array.isArray(r.items) ? r.items : (Array.isArray(r.overview) ? r.overview : null);
        if (list && list.length) {
          state.overview = list;
          if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
          if (isWatchView()) renderBody();
          return true;
        }
      } catch (_) {}
      return false;
    })().finally(() => { if (_overviewInflight === reqP) _overviewInflight = null; });
    _overviewInflight = reqP;
    return reqP;
  }

  let _sparkHydrateSeq = 0;
  const _sparkTriedSet = new Set();
  const _sparkInflightSet = new Set();
  function isValidSparkData(sp) {
    if (Array.isArray(sp)) return sp.length >= 2;
    if (sp && typeof sp === "object" && Array.isArray(sp.p)) return sp.mode === "intraday" ? sp.p.length >= 1 : sp.p.length >= 2;
    return false;
  }

  async function fetchCurrentIntraday(reqSid, opts) {
    const o = opts || {};
    const sid = reqSid || state.secid;
    if (!sid) return false;
    const intraSeq = ++state.intradayReqSeq;
    const hadData = Boolean(state.intraday && state.intraday.secid === sid && Array.isArray(state.intraday.points) && state.intraday.points.length);
    if (!hadData) state.intraday = null;
    if (!hadData || o.showLoading) {
      state.intradayLoading = true;
      if (o.renderLoadingNow && state.tab === "quote" && state.chartMode === "intraday" && state.analysis) renderMainChart();
    }
    try {
      const r = await api(`/api/intraday?secid=${encodeURIComponent(sid)}${o.forceRefresh ? "&refresh=1" : ""}`, o.signal ? { signal: o.signal } : undefined);
      if (sid !== state.secid || intraSeq !== state.intradayReqSeq) return false;
      if (o.stockSeq != null && o.stockSeq !== state.stockReqSeq) return false;
      const _kitI = window.HaoziIntradayKit;
      const _rawI = (r?.data && (!r.data.secid || r.data.secid === sid) && Array.isArray(r.data.points)
        && r.data.points.some(pt => Number.isFinite(Number(pt?.p)) && Number(pt.p)>0)) ? {...r.data, secid:sid} : null;
      if (_rawI && _kitI && _kitI.saveIntraLkg) _kitI.saveIntraLkg(sid, _rawI);
      state.intraday = _rawI || (_kitI && _kitI.loadIntraLkg ? _kitI.loadIntraLkg(sid) : null) || null;
      state.intradayLoading = false;
      window.HaoziIosV15UI?.reconcileQuoteViews?.("intraday");
      if (state.tab === "quote" && state.chartMode === "intraday" && state.analysis) renderMainChart();
      return Boolean(state.intraday);
    } catch (_) {
      if (sid === state.secid && intraSeq === state.intradayReqSeq && (o.stockSeq == null || o.stockSeq === state.stockReqSeq)) {
        state.intraday = window.HaoziIntradayKit?.loadIntraLkg?.(sid) || (hadData ? {...state.intraday, _fromCache:true} : null);
        state.intradayLoading = false;
        if (state.tab === "quote" && state.chartMode === "intraday" && state.analysis) renderMainChart();
      }
      return false;
    }
  }

  const _sparkCacheMap = new Map();
  function mergeWatchlistSparks(nextList, opts) {
    const allowSid = opts && opts.allowSecid ? opts.allowSecid : null;
    const pendingSid = (_pendingWatchUndo && _pendingWatchUndo.sid) ? _pendingWatchUndo.sid : null;
    const mutSet = state.watchMutatingSecids;
    const prevItemMap = new Map();
    for (const w of (Array.isArray(state.watchlist) ? state.watchlist : [])) {
      if (w && w.secid) {
        prevItemMap.set(w.secid, w);
        if (isValidSparkData(w.spark)) _sparkCacheMap.set(w.secid, w.spark);
      }
    }
    const _qKeys = ["price", "change_pct", "prev_close", "change", "volume", "amount", "timestamp", "source", "open", "high", "low", "market_open"];
    return (Array.isArray(nextList) ? nextList : []).filter((w) => {
      if (!w || !w.secid) return false;
      if (allowSid && w.secid === allowSid) return true;
      if (pendingSid && w.secid === pendingSid) return false;
      if (mutSet && mutSet.has(w.secid)) return false;
      return true;
    }).map((w) => {
      const prev = prevItemMap.get(w.secid);
      const cachedSp = _sparkCacheMap.get(w.secid);
      const merged = Object.assign({}, w);
      if (isValidSparkData(merged.spark)) {
        _sparkCacheMap.set(w.secid, merged.spark);
      } else if (prev && isValidSparkData(prev.spark)) {
        merged.spark = prev.spark;
      } else if (isValidSparkData(cachedSp)) {
        merged.spark = cachedSp;
      }
      if (prev) {
        for (const k of _qKeys) {
          if ((merged[k] === undefined || merged[k] === null || merged[k] === "") && prev[k] !== undefined && prev[k] !== null && prev[k] !== "") merged[k] = prev[k];
        }
      }
      return merged;
    });
  }

  async function hydrateWatchlistSparks(forceRefresh, _round) {
    const round = Number(_round) || 0;
    const wl = Array.isArray(state.watchlist) ? state.watchlist : [];
    if (!wl.length) return;
    if (forceRefresh) _sparkTriedSet.clear();
    const missing = forceRefresh
      ? wl.filter((w) => !_sparkInflightSet.has(w.secid)).map((w) => w.secid)
      : wl.filter((w) => (!isValidSparkData(w.spark) || (w.spark && w.spark.mode !== "intraday" && w.spark.mode !== "nav_30d")) && !_sparkTriedSet.has(w.secid) && !_sparkInflightSet.has(w.secid)).map((w) => w.secid);
    if (!missing.length) return;
    missing.forEach((s) => {
      _sparkInflightSet.add(s);
      const wItem = wl.find((x) => x && x.secid === s);
      if (wItem && !isValidSparkData(wItem.spark)) {
        const escS = CSS.escape ? CSS.escape(s) : s;
        document.querySelectorAll(`.spark-slot[data-spark-sid="${escS}"]`).forEach((slot) => {
          slot.innerHTML = miniSparkSVG(wItem.change_pct, { status: "loading" }, slot.dataset.sparkWide === "1");
        });
      }
    });
    const mySeq = ++_sparkHydrateSeq;
    let pendingCount = 0;
    try {
      const res = await api(`/api/watchlist/sparks${forceRefresh ? "?refresh=1" : ""}`, {
        method: "POST",
        body: JSON.stringify({ secids: missing }),
      });
      if (!res || !res.sparks) return;
      const spMap = res.sparks;
      const pendingSet = new Set(Array.isArray(res.pending) ? res.pending : []);
      pendingCount = pendingSet.size;
      for (const sid of missing) {
        if (!pendingSet.has(sid) && !isValidSparkData(spMap[sid])) _sparkTriedSet.add(sid);
      }
      if (mySeq !== _sparkHydrateSeq) return;
      for (const w of state.watchlist) {
        const sp = spMap[w.secid];
        if (isValidSparkData(sp)) {
          let finalSp = sp;
          const livePx = Number(w.price);
          if (sp && typeof sp === "object" && !Array.isArray(sp) && Array.isArray(sp.p)) {
            const pts = sp.p.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
            if (!pts.length) continue;
            const canTailOverride = sp.status === "live" && sp.is_open !== false && !sp.suspended;
            const tailEps = Math.max(Math.abs(livePx) * 1e-6, 1e-12);
            if (canTailOverride && Number.isFinite(livePx) && livePx > 0 && Math.abs(pts[pts.length - 1] - livePx) > tailEps) {
              pts[pts.length - 1] = livePx;
            }
            finalSp = Object.assign({}, sp, {
              p: pts,
              min: Math.min(...pts),
              max: Math.max(...pts),
              pc: (sp.pc != null && Number(sp.pc) > 0) ? Number(sp.pc) : ((Number(w.prev_close) > 0) ? Number(w.prev_close) : null),
            });
          }
          w.spark = finalSp;
          _sparkCacheMap.set(w.secid, finalSp);
          const escSid = CSS.escape ? CSS.escape(w.secid) : w.secid;
          document.querySelectorAll(`.spark-slot[data-spark-sid="${escSid}"]`).forEach((slot) => {
            slot.innerHTML = miniSparkSVG(w.change_pct, finalSp, slot.dataset.sparkWide === "1");
          });
        } else if (missing.includes(w.secid) && !pendingSet.has(w.secid) && !isValidSparkData(w.spark)) {
          const escSid = CSS.escape ? CSS.escape(w.secid) : w.secid;
          document.querySelectorAll(`.spark-slot[data-spark-sid="${escSid}"]`).forEach((slot) => {
            slot.innerHTML = miniSparkSVG(w.change_pct, { status: "unavailable" }, slot.dataset.sparkWide === "1");
          });
        }
      }
    } catch (_) {
    } finally {
      missing.forEach((s) => _sparkInflightSet.delete(s));
    }
    if (pendingCount > 0 && mySeq === _sparkHydrateSeq && round < 4) {
      setTimeout(() => {
        if (mySeq === _sparkHydrateSeq && isWatchView()) {
          hydrateWatchlistSparks(false, round + 1).catch(() => {});
        }
      }, 150);
    }
  }

  const RADAR_CACHE_KEY = "haozi.radar.daily";

  function toAShareSecid(codeOrSecid) {
    const raw = String(codeOrSecid || "").trim();
    if (!raw) return "";
    if (/^(?:0|1)\.\d{6}$/.test(raw)) return raw;
    const sufMatch = /^(\d{1,6})\.(SH|SZ|BJ)$/i.exec(raw);
    if (sufMatch) {
      const c6 = sufMatch[1].padStart(6, "0");
      const mkt = sufMatch[2].toUpperCase() === "SH" ? "1" : "0";
      return `${mkt}.${c6}`;
    }
    const prefMatch = /^(SH|SZ|BJ)(\d{1,6})$/i.exec(raw);
    if (prefMatch) {
      const c6 = prefMatch[2].padStart(6, "0");
      const mkt = prefMatch[1].toUpperCase() === "SH" ? "1" : "0";
      return `${mkt}.${c6}`;
    }
    if (raw.includes(".")) return raw;
    const code = /^\d+$/.test(raw) ? raw.padStart(6, "0") : raw;
    // BSE (920/83/87/88/43) -> 0.; SH (6/5/11/900/930) -> 1.; SZ & others -> 0.
    if (/^(?:92\d{4}|8\d{5}|4\d{5})$/.test(code)) return `0.${code}`;
    if (/^(?:6\d{5}|5\d{5}|11\d{4}|900\d{3}|930\d{3})$/.test(code)) return `1.${code}`;
    return `0.${code}`;
  }

  function readRadarLocalCache() {
    try {
      const raw = localStorage.getItem(RADAR_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch (_) {}
    return null;
  }

  function writeRadarLocalCache(payload) {
    if (!payload || typeof payload !== "object") return;
    try {
      localStorage.setItem(RADAR_CACHE_KEY, JSON.stringify(payload));
    } catch (_) {}
  }

  function normalizeRadarPayload(raw) {
    return (window.HaoziIosHelpers && typeof window.HaoziIosHelpers.normalizeRadarPayload === "function")
      ? window.HaoziIosHelpers.normalizeRadarPayload(raw, toAShareSecid)
      : null;
  }

  function hydrateRadarFromLocalCache() {
    const cached = readRadarLocalCache();
    if (!cached) return false;
    const norm = normalizeRadarPayload(cached);
    if (!norm) return false;
    state.radar = norm;
    state.radarFromCache = true;
    return true;
  }

  // v18.5.0: iOS idle background radar preloader with tracked handles
  let _v122IosRadarIdleStarted = false, _idleRadarDelayTimer = null, _idleRadarTimer = null;
  function clearIdleRadarTimers() {
    if (_idleRadarDelayTimer) { clearTimeout(_idleRadarDelayTimer); _idleRadarDelayTimer = null; }
    if (_idleRadarTimer) { clearInterval(_idleRadarTimer); _idleRadarTimer = null; }
    _v122IosRadarIdleStarted = false;
  }
  function scheduleIosIdleRadarPrefetch() {
    // Wave 0: disabled legacy 10-min /api/radar/latest zombie prefetch
    _v122IosRadarIdleStarted = true;
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scheduleIosIdleRadarPrefetch, { once: true });
  else scheduleIosIdleRadarPrefetch();

  async function loadRadar(forceRefresh) {
    if (state.radarLoading && !forceRefresh) return { ok: false };
    if (!state.radar) hydrateRadarFromLocalCache();
    const seq = ++state.radarReqSeq;
    state.radarLoading = true;
    state.radarError = "";
    renderTopbar();
    if (state.tab === "pool" && state.poolSubTab === "radar") renderBody();
    try {
      const qs = new URLSearchParams();
      if (forceRefresh) qs.set("refresh", "1");
      if (state.radarSizing) qs.set("sizing", state.radarSizing);
      const qStr = qs.toString() ? "?" + qs.toString() : "";
      const res = await api("/api/radar/latest" + qStr);
      if (seq !== state.radarReqSeq) return { ok: false, stale: true };
      const norm = normalizeRadarPayload(res);
      if (!norm) throw new Error("选股数据格式异常");
      state.radar = norm;
      state.radarFromCache = Boolean(norm.engineCached);
      state.radarError = "";
      writeRadarLocalCache(res);
      if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
      return { ok: true };
    } catch (err) {
      if (seq !== state.radarReqSeq) return { ok: false, stale: true };
      const hadCache = state.radar ? true : hydrateRadarFromLocalCache();
      if (hadCache) {
        state.radarFromCache = true;
        state.radarError = "";
        if (forceRefresh) showToast("当前离线，已显示上次保存的信号");
        return { ok: false, cached: true };
      }
      state.radarError = (err && err.message) || "趋势选股扫描暂未成功，请检查网络连接后重试";
      if (forceRefresh) showToast(state.radarError);
      return { ok: false };
    } finally {
      if (seq === state.radarReqSeq) {
        state.radarLoading = false;
        renderTopbar();
        if (state.tab === "pool" && state.poolSubTab === "radar") renderBody();
      }
    }
  }

  async function syncRadarStockToWatchlist(item, btn) {
    if (!item || !item.secid) return;
    const key = item.secid;
    if (state.radarSyncingCodes.has(key)) return;
    state.radarSyncingCodes.add(key);
    const myWatchSeq = ++state.watchlistSeq;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "同步中...";
    }
    try {
      const r = await api("/api/radar/sync_to_watchlist", {
        method: "POST",
        body: JSON.stringify({
          secid: item.secid,
          code: item.code,
          name: item.name,
          close: Number.isFinite(item.close) ? item.close : undefined,
          stop_price: Number.isFinite(item.stopPrice) ? item.stopPrice : undefined,
          st_mult: 2.8,
          items: [{ secid: item.secid, code: item.code, name: item.name }],
        }),
      });
      if (myWatchSeq === state.watchlistSeq) {
        if (r && Array.isArray(r.watchlist)) {
          state.watchlist = mergeWatchlistSparks(r.watchlist);
        } else if (!state.watchlist.some((w) => w.secid === item.secid)) {
          state.watchlist.unshift({
            secid: item.secid,
            code: item.code,
            name: item.name,
            price: Number.isFinite(item.close) ? item.close : null,
            region: "CN",
            market_label: "A股",
          });
        }
      }
      Native.haptic("success");
      if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
      showToast(`已将 ${item.name} 加入自选`);
    } catch (err) {
      showToast("加入自选失败：" + (err && err.message ? err.message : "请稍后重试"));
    } finally {
      state.radarSyncingCodes.delete(key);
      if (state.tab === "pool" && state.poolSubTab === "radar") renderBody();
    }
  }

  function openRadarStockInQuote(item) {
    if (!item) return;
    const secid = toAShareSecid(item.secid || item.code);
    if (!secid) return;
    state.userSelectedStock = true;
    state.userDirtyModeRange = true;
    state.mode = "s1_vol_tgt";
    state.radarStMult = 2.8;
    state.radarContext = {
      secid,
      code: item.code || (secid.includes(".") ? secid.split(".")[1] : secid),
      name: item.name || secid,
      stopPrice: Number.isFinite(Number(item.stopPrice ?? item.st_stop_28)) && Number(item.stopPrice ?? item.st_stop_28) > 0 ? Number(item.stopPrice ?? item.st_stop_28) : null,
      stopPct: Number.isFinite(Number(item.stopPct)) ? Number(item.stopPct) : null,
      maxBuyPrice: Number.isFinite(Number(item.maxBuyPrice ?? item.max_buy_price)) && Number(item.maxBuyPrice ?? item.max_buy_price) > 0 ? Number(item.maxBuyPrice ?? item.max_buy_price) : null,
      date: (state.radar && state.radar.date) || "",
    };
    const changed = secid !== state.secid;
    state.secid = secid;
    state.analysis = null;
    if (changed) {
      ensureChartForSymbol();
      state.fundamentals = null;
      state.profile = null;
      state.intraday = null;
    }
    state.stockError = "";
    state.highlightTrade = null;
    state.scrollMap.quote = 0;
    window.HaoziScrollAnchor?.clear?.();
    Native.haptic("light");
    switchTab("quote", { skipRenderIfLoading: true, fromProgrammatic: true });
    loadStock(secid, { fullReload: true, preserveRadar: true });
  }

  function ensureChartForSymbol() {
    const sid = state.secid;
    if (!sid || state._chartSid === sid) return;
    state._chartSid = sid;
    state.chartMode = window.HaoziIosV15UI?.resolveDefaultChartMode?.(sid)
      || (/^of\./i.test(String(sid).trim()) ? "kline" : "intraday");
    state.intradayLoading = false;
    state._intraSlotPts = null;
  }

  function openStockInQuote(secid) {
    if (typeof window.__haoziResetRangeMode === "function") window.__haoziResetRangeMode();
    if (secid) state.userSelectedStock = true;
    const hadRadar = state.radarStMult != null;
    state.radarStMult = null;
    state.radarContext = null;
    const changed = Boolean((secid && secid !== state.secid) || hadRadar);
    if (secid) window.HaoziSmartUx?.saveLastSecid?.(secid);
    if (secid && secid !== state.secid) {
      state.secid = secid;
      state.analysis = null;
      state.fundamentals = null;
      state.profile = null;
      state.intraday = null;
      state.stockError = "";
      state.highlightTrade = null;
      state.scrollMap.quote = 0;
      window.HaoziScrollAnchor?.clear?.();
      ensureChartForSymbol();
    } else if (hadRadar) {
      state.analysis = null;
    }
    switchTab("quote", { skipRenderIfLoading: changed, fromProgrammatic: true });
    loadStock(state.secid, { fullReload: changed });
  }

  async function loadStock(secid, opts) {
    const o = opts || {};
    const prevSid = state.secid;
    const isSameStockSilent = Boolean((o.silent || o.fromForeground) && (!secid || secid === prevSid) && state.analysis && !o.fullReload);
    const _stratFp = (a) => {
      if (!a || typeof a !== "object") return "";
      const l = a.latest || {};
      const stp = l.stop_price ?? (l.pre_levels && l.pre_levels.stop_ref) ?? "";
      return [l.action || "", l.action_label || "", stp, l.signal || "", Array.isArray(a.trades) ? a.trades.length : 0].join("|");
    };
    const _prevStratFp = isSameStockSilent ? _stratFp(state.analysis) : "";
    if (secid) { state.secid = secid; window.HaoziSmartUx?.saveLastSecid?.(secid); }
    ensureChartForSymbol();
    if (state.secid !== prevSid) {
      if (!o.preserveRadar) {
        state.radarStMult = null;
        state.radarContext = null;
      }
      state.analysis = null;
      state.fundamentals = null;
      state.profile = null;
      state.intraday = null;
      state.highlightTrade = null;
      state.scrollMap.quote = 0;
      window.HaoziScrollAnchor?.clear?.();
    }
    const seq = ++state.stockReqSeq;
    if (state.stockAbort) {
      try { state.stockAbort.abort(); } catch (_) {}
    }
    const ctrl = new AbortController();
    state.stockAbort = ctrl;
    state.loadingStock = true;
    state.stockError = "";
    renderTopbar();
    if (state.tab === "quote" && (!state.analysis || o.fullReload)) renderBody();

    try {
      const useActiveCustom = (state.range === "custom" && state.customApplied && state.customStart && state.customEnd);
      const useAppliedCustom = (state.range === "custom" && !useActiveCustom && state.appliedRange === "custom" && state.appliedCustomApplied && state.appliedCustomStart && state.appliedCustomEnd);
      const effectiveRange = useActiveCustom
        ? "custom"
        : (state.range === "custom"
          ? (useAppliedCustom ? "custom" : ((state.appliedRange && state.appliedRange !== "custom") ? state.appliedRange : "1y"))
          : state.range);
      const body = {
        secid: state.secid,
        mode: state.mode,
        range: effectiveRange,
        refresh: !!o.forceRefresh,
      };
      if (state.settings && state.settings.params && typeof state.settings.params === "object") {
        body.params = state.settings.params;
      }
      if (useActiveCustom) {
        body.start = state.customStart;
        body.end = state.customEnd;
      } else if (useAppliedCustom) {
        body.start = state.appliedCustomStart;
        body.end = state.appliedCustomEnd;
      }
      if (state.radarStMult != null && Number.isFinite(Number(state.radarStMult))) {
        body.radar_st_mult = Number(state.radarStMult);
      }
      const reqSecid = state.secid;
      const needIntra = (state.chartMode === "intraday") || !state.intraday || o.forceRefresh || (state.secid !== prevSid);
      const needMeta = Boolean(o.forceRefresh || (state.secid !== prevSid));
      // Fire secondary payloads in parallel without blocking primary /api/analyze first paint
      const _fDegraded = state.fundamentals && state.fundamentals.secid === reqSecid && /^(0|1)\.(00|30|60|68)/.test(reqSecid) && state.fundamentals.total_cap_yi == null && state.fundamentals.pe_ttm == null && state.fundamentals.turnover == null;
      if (needMeta || !state.fundamentals || _fDegraded) {
        api(`/api/fundamentals?secid=${encodeURIComponent(reqSecid)}${o.forceRefresh ? "&refresh=1" : ""}`, { signal: ctrl.signal })
          .then((r) => {
            if (seq !== state.stockReqSeq) return;
            if (r && r.data) { const _sidF = r.data.secid || reqSecid; const _p = (state.fundamentals && state.fundamentals.secid === _sidF) ? state.fundamentals : {}; state.fundamentals = Object.assign({}, _p, Object.fromEntries(Object.entries(r.data).filter(([k, v]) => v != null && v !== '' && !(['total_cap_yi','float_cap_yi','price'].includes(k) && Number(v) <= 0) && !(k === 'pe_ttm' && Number(v) === 0)))); }
            if (state.tab === "quote" && state.analysis) updateFundamentalsBar();
          })
          .catch(() => {});
      }
      if (needMeta || !state.profile) {
        api(`/api/profile?secid=${encodeURIComponent(reqSecid)}${o.forceRefresh ? "&refresh=1" : ""}`, { signal: ctrl.signal })
          .then((r) => {
            if (seq !== state.stockReqSeq) return;
            if (r && r.data) { const _p = (state.profile && state.profile.secid === reqSecid) ? state.profile : {}; state.profile = { secid: reqSecid, name: r.data.name || _p.name || '', industries: (r.data.industries && r.data.industries.length) ? r.data.industries : (_p.industries || []), concepts: (r.data.concepts && r.data.concepts.length) ? r.data.concepts : (_p.concepts || []), summary: r.data.summary || _p.summary || '' }; }
            if (state.tab === "quote" && state.analysis) updateProfileTags();
          })
          .catch(() => {});
      }
      if (needIntra) {
        fetchCurrentIntraday(reqSecid, { forceRefresh: Boolean(o.forceRefresh), signal: ctrl.signal, stockSeq: seq });
      }

      const _dsKey = (state.settings && state.settings.data_source) || "auto";
      const _iosCacheKey = `${body.secid}|${_dsKey}|${body.mode}|${body.range}|${body.start || ""}|${body.end || ""}|${body.radar_st_mult ?? ""}|${JSON.stringify(body.params || {})}`;
      let analyzeRes = null;
      let _fromAnalysisCache = false;
      if (!o.forceRefresh && state.analysisCache && state.analysisCache.has(_iosCacheKey)) {
        const _hit = state.analysisCache.get(_iosCacheKey);
        if (_hit && (Date.now() - _hit.ts) < 60000) {
          state.analysisCache.delete(_iosCacheKey);
          state.analysisCache.set(_iosCacheKey, _hit);
          analyzeRes = _hit.data;
          _fromAnalysisCache = true;
        } else {
          state.analysisCache.delete(_iosCacheKey);
        }
      }
      if (!analyzeRes) {
        analyzeRes = await api("/api/analyze", { method: "POST", body: JSON.stringify(body), signal: ctrl.signal });
      }
      if (seq !== state.stockReqSeq) return { ok: false, aborted: true };
      if (!_fromAnalysisCache && analyzeRes && analyzeRes.bars && !analyzeRes.fromOfflineCache && analyzeRes.l1_ready !== false && state.analysisCache) {
        for (const [_ck, _cv] of Array.from(state.analysisCache.entries())) {
          if (_ck.startsWith(body.secid + "|") && _cv && _cv.data && _cv.data.l1_ready === false) state.analysisCache.delete(_ck);
        }
        state.analysisCache.set(_iosCacheKey, { ts: Date.now(), data: analyzeRes });
        while (state.analysisCache.size > 12) {
          const _fk = state.analysisCache.keys().next().value;
          state.analysisCache.delete(_fk);
        }
      }
      state.analysis = analyzeRes;
      window.HaoziIosV15UI?.reconcileQuoteViews?.("stock");
      if (analyzeRes && analyzeRes.market) state.marketStatus = analyzeRes.market;
      window.HaoziLiveIsland?.refreshNow?.();
      if (analyzeRes && analyzeRes.latest && analyzeRes.latest.weather) {
        state.stockWeatherMap = state.stockWeatherMap || {};
        const _wsid = (analyzeRes.meta && analyzeRes.meta.secid) || state.secid;
        if (_wsid) state.stockWeatherMap[_wsid] = analyzeRes.latest.weather;
      }
      state.appliedMode = state.mode;
      state.appliedRange = effectiveRange;
      if (useActiveCustom) {
        state.appliedCustomStart = state.customStart;
        state.appliedCustomEnd = state.customEnd;
        state.appliedCustomApplied = true;
      } else if (effectiveRange !== "custom") {
        state.appliedCustomApplied = false;
      }

      if (state.analysis && state.analysis.meta) {
        if (state.analysis.meta.secid && state.analysis.meta.secid !== state.secid) {
          state.secid = String(state.analysis.meta.secid);
        }
        recordRecentStock(state.secid, state.analysis.meta.name, state.analysis.meta.code);
      }
      if (state.analysis && state.analysis.quote) {
        updateAmbientMood(state.analysis.quote.change_pct);
        const w = state.watchlist.find((x) => x.secid === state.secid);
        if (w && !_fromAnalysisCache && !state.analysis.fromOfflineCache) {
          w.price = state.analysis.quote.price;
          w.change_pct = state.analysis.quote.change_pct;
          if (state.analysis.quote.prev_close != null) w.prev_close = state.analysis.quote.prev_close;
          const mNm = String((state.analysis.meta && state.analysis.meta.name) || state.analysis.quote.name || "").trim();
          if (mNm && mNm !== "-" && mNm.toUpperCase() !== String(w.code || "").toUpperCase()) w.name = mNm;
          if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
        }
      }
      return { ok: true };
    } catch (err) {
      if (err && err.name === "AbortError") return { ok: false, aborted: true };
      if (seq !== state.stockReqSeq) return { ok: false, aborted: true };
      state.stockError = (err && err.message) || "加载行情失败";
      if (state.tab !== "quote") showToast("行情暂时无法获取，请稍后重试");
      return { ok: false };
    } finally {
      if (seq === state.stockReqSeq) {
        state.loadingStock = false;
        renderTopbar();
        if (state.tab === "quote") {
          const _stratChanged = isSameStockSilent && (_prevStratFp !== _stratFp(state.analysis));
          const _canReuseChart = isSameStockSilent && !_stratChanged && !isWatchView() && state.analysis && state.chartInst && !state.chartInst.isDisposed() && document.getElementById("mainChartBox") === state.chartInst.getDom();
          if (_canReuseChart) {
            const _q = state.analysis.quote || {}, _m = state.analysis.meta || {}, _chg = Number(_q.change_pct);
            const _pxEl = document.querySelector(".hero-price"), _pill = document.querySelector(".hero-meta-row .chg-pill");
            if (state.tab === "quote" && state.quoteSubTab !== "watch" && state.analysis && state.analysis.quote) { const _aq = state.analysis.quote, _al = state.analysis.latest || {}, _am = state.analysis.meta || {}, _isCr = /^crypto\./i.test(String(state.secid || "")), _ad = (_am.asset_type === "otc_fund" || /^of\./i.test(String(state.secid || ""))) ? 4 : (_isCr ? (Number(_aq.price) >= 100 ? 2 : 3) : (is3DecAsset(state.secid, _am.asset_type || "") ? 3 : (_am.decimals != null ? Number(_am.decimals) : 2))), _ac = _aq.change_pct == null ? null : Number(_aq.change_pct); window.HaoziPlainUx?.syncIosStickyQuote?.({ active: true, name: _am.name || state.secid, code: _am.code || "", priceText: `${currencySym(_am.region || _aq.currency, state.secid)}${fmtPx(_aq.price, _ad)}`, pctText: fmtPct(_ac), dirCls: upDownCls(_ac), pillCls: _ac === null || Math.abs(_ac) < 0.005 ? "neutral" : (_ac > 0 ? "up" : "down"), actionLabel: _al.action_label || "观望", toneCls: safeBadgeTone(_al.tone) }); }
            if (_pxEl && Number(_q.price) > 0) { const _sym = currencySym(_m.region || _q.currency, state.secid), _hDec = (_m.asset_type === "otc_fund" || /^of\./i.test(String(state.secid || ""))) ? 4 : (/^crypto\./i.test(String(state.secid || "")) ? (Number(_q.price) >= 100 ? 2 : 3) : (is3DecAsset(state.secid, _m.asset_type) ? 3 : 2)), _fp = fmtPx(_q.price, _hDec).split("."), _cE = _pxEl.querySelector(".hero-cur"), _iE = _pxEl.querySelector(".hero-int"), _dE = _pxEl.querySelector(".hero-dec"); if (_iE && _dE) { if (_cE) _cE.textContent = _sym; _iE.textContent = _fp[0]; _dE.textContent = _fp[1] ? ("." + _fp[1]) : ""; } else _pxEl.textContent = _sym + _fp.join("."); if (Number.isFinite(_chg)) { _pxEl.classList.remove("c-up", "c-down", "c-flat"); _pxEl.classList.add(Math.abs(_chg) < 0.005 ? "c-flat" : (_chg > 0 ? "c-up" : "c-down")); } }
            if (_pill && Number.isFinite(_chg)) { _pill.textContent = fmtPct(_chg); _pill.className = `chg-pill ${Math.abs(_chg) < 0.005 ? "neutral" : (_chg > 0 ? "up" : "down")}`; }
            updateFundamentalsBar();
            renderMainChart();
          } else {
            renderBody(); try { window.HaoziIosV15UI?.reconcileQuoteViews?.("stock"); } catch (_) {}
            window.HaoziScrollAnchor?.restore?.(state.secid);
          }
        }
      }
    }
  }

  function normalizePoolItem(raw) {
    if (!raw || typeof raw !== "object") return raw;
    const price = raw.price ?? raw.close ?? null;
    let marketLabel = raw.market_label || "";
    if (!marketLabel) {
      const reg = String(raw.region || "").toUpperCase();
      const sid = String(raw.secid || "");
      if (reg === "US" || /^(105|106|107)\./.test(sid)) marketLabel = "美股";
      else if (reg === "HK" || sid.startsWith("116.")) marketLabel = "港股";
      else marketLabel = "A股";
    }
    const dkAction = raw.dk_action || (raw.dk_buy ? "BUY" : (raw.dk_hold ? "HOLD" : (raw.dk_sell ? "SELL" : "")));
    const v7Action = raw.v7_action || (raw.v7_buy ? "BUY" : (raw.v7_hold ? "HOLD" : (raw.v7_sell ? "SELL" : "")));
    const v6Action = raw.v6_action || (raw.v6_buy ? "BUY" : (raw.v6_hold ? "HOLD" : (raw.v6_sell ? "SELL" : "")));
    const rawRadar = String(raw.radar_type || "").toLowerCase();
    let action = raw.action || "";
    if (!action) {
      if (raw.dual_buy || rawRadar.includes("buy") || dkAction === "BUY" || v7Action === "BUY" || v6Action === "BUY") action = "BUY";
      else if (rawRadar.includes("hold") || dkAction === "HOLD" || v7Action === "HOLD" || v6Action === "HOLD") action = "HOLD";
      else if (rawRadar.includes("sell") || dkAction === "SELL" || v7Action === "SELL" || v6Action === "SELL") action = "SELL";
      else action = "WAIT";
    }
    let radarType = rawRadar;
    if (radarType === "near_buy") radarType = "near_buy";
    else if (raw.dual_buy || radarType.includes("buy")) radarType = "buy";
    else if (radarType.includes("sell")) radarType = "sell";
    else if (radarType !== "hold") {
      if (action === "BUY") radarType = "buy";
      else if (action === "SELL") radarType = "sell";
    }
    const radarLabel = raw.radar_label || (radarType === "buy" ? "新鲜买点" : (radarType === "near_buy" ? "临近买点" : (radarType === "sell" ? "卖点" : (action === "HOLD" ? "持仓" : "观望"))));
    const resCount = Number(raw.resonance_count ?? (raw.dual_buy || raw.dual_resonance ? 2 : 0));
    return Object.assign({}, raw, {
      price,
      market_label: marketLabel,
      dk_action: dkAction,
      v7_action: v7Action,
      v6_action: v6Action,
      action,
      radar_type: radarType,
      radar_label: radarLabel,
      timing_tier: raw.timing_tier || "",
      timing_label: raw.timing_label || "", rr_ratio: raw.rr_ratio ?? null, stop_ref: raw.stop_ref ?? null,
      atr_pct: raw.atr_pct ?? null,
      bias20_pct: raw.bias20_pct ?? null,
      resonance_count: resCount,
      dual_resonance: Boolean(raw.dual_resonance || raw.dual_buy || resCount >= 2),
    });
  }

  async function loadPool(forceRefresh, opts) {
    const isPoll = Boolean(opts && opts.isPoll), isSilent = Boolean(opts && opts.silent);
    if (state.loadingPool && !forceRefresh && !isPoll) return { ok: false };
    clearTimeout(state.poolPollTimer);
    state.poolPollTimer = null;
    const seq = ++state.poolReqSeq;
    state.loadingPool = true;
    state.poolError = "";
    if (!isSilent) renderTopbar();
    if (state.tab === "pool" && state.poolSubTab !== "autopilot" && !isPoll && !isSilent) renderBody();
    try {
      const poolRange = (state.range === "custom") ? ((state.appliedRange && state.appliedRange !== "custom") ? state.appliedRange : "1y") : state.range;
      const res = await api("/api/analyze", { method: "POST", body: JSON.stringify({ secid: "__QUALITY_POOL__", range: poolRange, refresh: !!forceRefresh, deep: true }) });
      if (seq !== state.poolReqSeq) return { ok: false, stale: true };
      const normalizedRes = (res && typeof res === "object") ? Object.assign({}, res, { items: Array.isArray(res.items) ? res.items.map(normalizePoolItem) : [] }) : res;
      state.pool = normalizedRes; window.__hzIosPool = normalizedRes;
      try { window.dispatchEvent(new CustomEvent("haozi:pool-updated", { detail: normalizedRes })); } catch (_) {}
      if (normalizedRes && normalizedRes.status === "scanning") {
        state.poolPollTimer = setTimeout(() => {
          state.poolPollTimer = null;
          if (seq !== state.poolReqSeq || document.hidden) return;
          if (state.tab === "pool" && (state.poolSubTab === "pool" || (state.poolSubTab === "radar" && state.radarSourceTab === "global_etf"))) {
            loadPool(false, { isPoll: true });
          }
        }, 2000);
        return { ok: true, scanning: true };
      }
      return { ok: true };
    } catch (err) {
      if (seq !== state.poolReqSeq) return { ok: false, stale: true };
      state.poolError = (err && err.message) || "精选池加载失败";
      if (!isSilent) showToast(state.poolError);
      return { ok: false };
    } finally {
      if (seq === state.poolReqSeq) {
        state.loadingPool = false;
        renderTopbar();
        if (state.tab === "pool" && (state.poolSubTab === "pool" || (state.poolSubTab === "radar" && state.radarSourceTab === "global_etf"))) renderBody();
      }
    }
  }

  async function loadLiveSim(actionPayload, throwOnErr) {
    const isMutation = !!(actionPayload && actionPayload.action && actionPayload.action !== "status");
    if (isMutation && state.simMutating) return { ok: false };
    if (!isMutation && (state.loadingSim || state.simMutating)) return { ok: false };
    const myMutSeq = isMutation ? ++state.simMutationSeq : state.simMutationSeq;
    const myStatusSeq = ++state.simStatusSeq;
    state.simReqSeq++;
    if (isMutation) state.simMutating = true;
    state.loadingSim = true;
    state.simError = "";
    renderTopbar();
    if (isSimView() && state.simSubTab === "live" && !actionPayload) renderBody();
    try {
      const res = await api("/api/analyze", {
        method: "POST",
        body: JSON.stringify(Object.assign({ secid: "__LIVE_SIM__", action: "status" }, actionPayload || {})),
      });
      if (isMutation) {
        if (myMutSeq !== state.simMutationSeq) return { ok: false, stale: true };
      } else {
        if (myStatusSeq !== state.simStatusSeq || myMutSeq !== state.simMutationSeq || state.simMutating) {
          return { ok: false, stale: true };
        }
      }
      if (res && res.ok === false) {
        const msg = res.error || res.message || "组合模拟盘操作失败";
        state.simError = msg;
        if (throwOnErr) throw new Error(msg);
        showToast(msg);
        return { ok: false };
      }
      state.liveSim = res;
      return { ok: true, data: res };
    } catch (err) {
      const isCurrent = isMutation
        ? (myMutSeq === state.simMutationSeq)
        : (myStatusSeq === state.simStatusSeq && myMutSeq === state.simMutationSeq);
      if (!isCurrent) return { ok: false, stale: true };
      state.simError = (err && err.message) || "组合模拟盘加载失败";
      if (throwOnErr) throw err;
      showToast(state.simError);
      return { ok: false };
    } finally {
      if (isMutation && myMutSeq === state.simMutationSeq) state.simMutating = false;
      const isCurrent = isMutation
        ? (myMutSeq === state.simMutationSeq)
        : (myStatusSeq === state.simStatusSeq && myMutSeq === state.simMutationSeq);
      if (isCurrent) {
        state.loadingSim = false;
        renderTopbar();
        if (isSimView() && state.simSubTab === "live") renderBody();
      }
    }
  }

  async function loadAiSim(force, opts) {
    const isPoll = Boolean(opts && opts.isPoll);
    const target = resolveAiSimTarget();
    const aiRange = state.aiRange || "1y";
    const safeCap = Number.isFinite(Number(state.allinCapital)) && Number(state.allinCapital) > 0 ? Number(state.allinCapital) : 100000;
    const key = `${target}|${aiRange}|${safeCap}`;
    if (!isPoll && state.aiSim && state.aiSim.status !== "running" && state.aiSimKey === key && !force && !state.loadingAiSim) {
      if (isSimView() && state.simSubTab === "backtest") renderBody();
      return { ok: true };
    }
    clearTimeout(state.aiSimPollTimer);
    state.aiSimPollTimer = null;
    const seq = ++state.aiSimReqSeq;
    if (state.aiSimAbort) {
      try { state.aiSimAbort.abort(); } catch (_) {}
    }
    const ctrl = new AbortController();
    state.aiSimAbort = ctrl;
    if (!isPoll && state.aiSimKey !== key) {
      state.aiSim = null;
      state.aiSimKey = "";
      if (typeof disposeSimChart === "function") disposeSimChart();
    }
    state.loadingAiSim = true;
    state.aiSimError = "";
    renderTopbar();
    if (isSimView() && state.simSubTab === "backtest" && !isPoll) renderBody();
    try {
      const payload = { secid: "__AI_SIM__", config: { action: isPoll ? "status" : "start", range: aiRange, initial_capital: Math.max(100000, safeCap), max_slots: 4, alloc_mode: (function(){ try { return localStorage.getItem("hz_u1_alloc_mode") || "cash_sweep"; } catch(_) { return "cash_sweep"; } })() } };
      const res = await api("/api/analyze", { method: "POST", body: JSON.stringify(payload), signal: ctrl.signal });
      if (seq !== state.aiSimReqSeq) return { ok: false, aborted: true };
      if (res && (res.status === "error" || res.ok === false)) {
        state.aiSim = null;
        state.aiSimKey = "";
        state.aiSimError = res.error || res.message || "历史回测运行失败";
        showToast(state.aiSimError);
        return { ok: false };
      }
      if (res && res.status === "running") {
        state.aiSim = res;
        state.aiSimKey = "";
        state.aiSimPollTimer = setTimeout(() => {
          state.aiSimPollTimer = null;
          if (seq !== state.aiSimReqSeq || document.hidden) return;
          if (isSimView() && state.simSubTab === "backtest") {
            loadAiSim(true, { isPoll: true });
          }
        }, 1840);
        return { ok: true, running: true };
      }
      state.aiSim = res;
      state.aiSimKey = key;
      return { ok: true };
    } catch (err) {
      if (err && err.name === "AbortError") return { ok: false, aborted: true };
      if (seq !== state.aiSimReqSeq) return { ok: false, aborted: true };
      state.aiSimError = (err && err.message) || "历史回测加载失败";
      showToast(state.aiSimError);
      return { ok: false };
    } finally {
      if (seq === state.aiSimReqSeq) {
        state.loadingAiSim = false;
        renderTopbar();
        if (isSimView() && state.simSubTab === "backtest") renderBody();
      }
    }
  }

  async function loadMonitor(runCheck, opts) {
    const silent = Boolean(opts && opts.silent);
    if (state.loadingMonitor || state.monitorControlBusy) return { ok: false };
    const myEpoch = state.monitorEpoch;
    const myLoadSeq = ++state.monitorLoadSeq;
    const mySeq = ++state.monitorReqSeq;
    state.loadingMonitor = true;
    state.monitorError = "";
    if (!silent) {
      renderTopbar();
      if (state.tab === "monitor" && !isSimView() && !state.monitor) renderBody();
    }
    try {
      const res = await api(runCheck ? "/api/monitor/check" : "/api/monitor/status", runCheck ? { method: "POST" } : undefined);
      if (mySeq !== state.monitorReqSeq || myEpoch !== state.monitorEpoch || state.monitorControlBusy) return { ok: false, stale: true };
      state.monitor = res;
      window.HaoziLiveIsland?.refreshNow?.();
      syncMonitorPoll();
      return { ok: true };
    } catch (err) {
      if (mySeq !== state.monitorReqSeq || myEpoch !== state.monitorEpoch) return { ok: false, stale: true };
      state.monitorError = (err && err.message) || "监控状态刷新失败";
      showToast(state.monitorError);
      return { ok: false };
    } finally {
      if (myLoadSeq === state.monitorLoadSeq) {
        state.loadingMonitor = false;
        renderTopbar();
        const _v15HoldActive = Boolean(silent && window.HaoziIosV15UI && typeof window.HaoziIosV15UI.getHoldingsSub === "function" && window.HaoziIosV15UI.getHoldingsSub() === "holdings");
        if (state.tab === "monitor" && !isSimView() && !_v15HoldActive) renderBody();
      }
    }
  }

  function syncMonitorPoll() {
    clearInterval(state.monitorPollTimer);
    state.monitorPollTimer = null;
    if (state.tab === "monitor" && !isSimView() && state.monitor && state.monitor.running && !document.hidden) {
      state.monitorPollTimer = setInterval(() => {
        if (!document.hidden && state.tab === "monitor" && !isSimView() && state.monitor && state.monitor.running && !state.loadingMonitor) {
          loadMonitor(false, { silent: true });
        }
      }, 15000);
    }
  }

  // v18.5.0: Smart LiveAutoRefresh (chained setTimeout + touch timestamp guard + market-open aware + in-place patch)
  let _liveRefTimer = null, _liveRefAbort = null, _liveRefInflight = false, _liveRefGen = 0, _liveTouchUntil = 0;
  ["touchstart", "touchmove", "touchend", "touchcancel"].forEach((evName) => document.addEventListener(evName, (ev) => {
    const cnt = ev && ev.touches ? ev.touches.length : 0;
    _liveTouchUntil = (evName === "touchcancel" || cnt === 0) ? 0 : (Date.now() + 5000);
  }, { passive: true }));
  function _isLiveRefreshBlocked() {
    if (Date.now() < _liveTouchUntil || state.refreshing || state.loadingStock || state.loadingWatch || state.watchEditMode || window.__haoziRangeModeActive) return true;
    const bd = document.getElementById("sheetBackdrop");
    return Boolean((bd && bd.classList.contains("open")) || document.querySelector(".is-reordering, .watch-swipe-open, .is-swiping, #mainChartBox.v1020-chart-locked, #v1020PtrBanner.visible"));
  }
  let _gWakeT = null;
  function stopLiveAutoRefresh() { _liveRefGen++; if (_gWakeT) { clearTimeout(_gWakeT); _gWakeT = null; } if (_liveRefTimer) { clearTimeout(_liveRefTimer); _liveRefTimer = null; } if (_liveRefAbort) { try { _liveRefAbort.abort(); } catch (_) {} _liveRefAbort = null; } }
  if (typeof window.addEventListener === "function" && !window._v2430GuardianWakeBound) {
    window._v2430GuardianWakeBound = true;
    const _triggerOnDemandHeal = () => {
      if (window.HaoziIosV15UI && window.HaoziIosV15UI.ownsRealtime) return;
      if (state.settings && state.settings.auto_refresh === false) return;
      if (document.visibilityState !== "visible" || _isLiveRefreshBlocked()) return;
      if (_gWakeT) { clearTimeout(_gWakeT); _gWakeT = null; }
      _gWakeT = setTimeout(() => {
        _gWakeT = null;
        if (window.HaoziIosV15UI && window.HaoziIosV15UI.ownsRealtime) return;
        if (state.settings && state.settings.auto_refresh === false) return;
        if (document.visibilityState === "visible") { stopLiveAutoRefresh(); _runLiveRefreshTick(_liveRefGen); }
      }, 800);
    };
    window.addEventListener("haozi:quote-guardian-heal", _triggerOnDemandHeal);
    window.addEventListener("haozi:network-changed", (ev) => { if (ev && ev.detail && ev.detail.status === "satisfied" && !ev.detail.isInitial) _triggerOnDemandHeal(); });
  }
  function syncLiveAutoRefresh() {
    if (window.HaoziIosV15UI && window.HaoziIosV15UI.ownsRealtime) { stopLiveAutoRefresh(); return; }
    stopLiveAutoRefresh();
    if (document.visibilityState !== "visible" || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
    const s = state.settings || {}; if (s.auto_refresh === false) return;
    const _qHub = window.HaoziQuoteHub && window.HaoziQuoteHub.hub;
    const delayMs = (_qHub && typeof _qHub.computeAdaptiveRefreshMs === "function")
      ? _qHub.computeAdaptiveRefreshMs({ secid: state.secid, watchlist: state.watchlist, marketStatus: state.marketStatus, baseSec: s.refresh_sec || 15, isHidden: document.visibilityState !== "visible", isOnline: typeof navigator === "undefined" || navigator.onLine !== false })
      : Math.max(5, Math.min(3600, Number(s.refresh_sec || 15))) * 1000;
    if (!delayMs) return;
    const gen = _liveRefGen; _liveRefTimer = setTimeout(() => _runLiveRefreshTick(gen), delayMs);
  }
  function _patchWatchQuotesInPlace() {
    const wMap = new Map((state.watchlist || []).map((w) => [w.secid, w]));
    document.querySelectorAll("[data-secid]").forEach((el) => {
      const w = wMap.get(el.dataset.secid); if (!w) return;
      const dec = (w.asset_type === "otc_fund" || /^of\./i.test(String(w.secid || ""))) ? 4 : (/^crypto\./i.test(String(w.secid || "")) ? (Number(w.price) > 0 && Number(w.price) < 1 ? 4 : (Number(w.price) < 100 ? 3 : 2)) : (is3DecAsset(w.secid, w.asset_type) ? 3 : 2));
      const pxEl = el.querySelector(".lr-px, .wgc-px"), chgEl = el.querySelector(".lr-chg, .wgc-chg"), nmEl = el.querySelector(".lr-name, .wgc-name");
      if (nmEl && w.name) nmEl.textContent = w.name;
      if (pxEl && w.price != null) pxEl.textContent = currencySym(w.region, w.secid) + fmtPx(w.price, dec);
      if (chgEl && w.change_pct != null) { chgEl.textContent = fmtPct(w.change_pct); chgEl.classList.remove("c-up", "c-down", "c-flat", "up", "down", "neutral"); const _uc = upDownCls(w.change_pct); if (_uc) chgEl.classList.add(_uc); }
    });
    const ovMap = new Map((state.overview || []).map((o) => [o.secid, o]));
    document.querySelectorAll(".idx-strip .idx-pill[data-secid]").forEach((el) => {
      const o = ovMap.get(el.dataset.secid); if (!o) return;
      const pxEl = el.querySelector(".idx-px"), chgEl = el.querySelector(".idx-chg");
      if (pxEl && o.price != null) pxEl.textContent = fmtPx(o.price, 2);
      if (chgEl && o.change_pct != null) { chgEl.textContent = fmtPct(o.change_pct); chgEl.className = `idx-chg ${upDownCls(o.change_pct)}`; }
    });
    if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
  }
  async function _runLiveRefreshTick(gen) {
    if (gen !== _liveRefGen || document.visibilityState !== "visible") return;
    if (_isLiveRefreshBlocked() || _liveRefInflight) { _liveRefTimer = setTimeout(() => _runLiveRefreshTick(gen), 3000); return; }
    _liveRefInflight = true; _liveRefAbort = new AbortController(); const sig = _liveRefAbort.signal;
    try {
      if (!(/^crypto\./i.test(String(state.secid || "")) || (state.watchlist || []).some((w) => w && /^crypto\./i.test(String(w.secid || "")))) && state.marketStatus && state.marketStatus.is_open === false) { const r = await api("/api/overview", { signal: sig }); if (r && r.market) state.marketStatus = r.market; return; }
      const needSids = Array.from(new Set([...(state.secid ? [state.secid] : []), ...(state.watchlist || []).map((w) => w.secid), ...(state.overview || []).map((o) => o.secid)].filter(Boolean)));
      if (!needSids.length) return;
      const r = await api(`/api/quotes/live?secids=${encodeURIComponent(needSids.join(","))}&refresh=1`, { signal: sig });
      if (gen !== _liveRefGen || !r || !r.quotes) return;
      if (r.market) state.marketStatus = r.market; if (r.data_source) state.activeSourceLabel = r.data_source; if (r.server_time) state.lastQuoteTime = r.server_time;
      const qMap = r.quotes;
      (state.watchlist || []).forEach((w) => { const q = qMap[w.secid]; if (q && Number(q.price) > 0) { w.price = q.price; w.change_pct = q.change_pct; w.change = q.change; w.prev_close = q.prev_close; if (q.name && q.name !== "-" && q.name.toUpperCase() !== String(w.code || "").toUpperCase()) w.name = q.name; } });
      (state.overview || []).forEach((o) => { const q = qMap[o.secid]; if (q && Number(q.price) > 0) { o.price = q.price; o.change_pct = q.change_pct; o.change = q.change; } });
      if (state.secid && qMap[state.secid] && state.analysis && state.analysis.quote) {
        for (const [_qk, _qv] of Object.entries(qMap[state.secid])) { if (_qv != null && _qv !== '') state.analysis.quote[_qk] = _qv; }
        if (state.tab === 'quote') updateFundamentalsBar();
        const pill = document.querySelector(".hero-meta-row .chg-pill"), pxElH = document.querySelector(".hero-price"), chg = Number(state.analysis.quote.change_pct);
        if (state.tab === "quote" && state.quoteSubTab !== "watch") { const _al2 = state.analysis.latest || {}, _am2 = state.analysis.meta || {}, _aq2 = state.analysis.quote || {}, _isCr2 = /^crypto\./i.test(String(state.secid || "")), _ad2 = (_am2.asset_type === "otc_fund" || /^of\./i.test(String(state.secid || ""))) ? 4 : (_isCr2 ? (Number(_aq2.price) >= 100 ? 2 : 3) : (is3DecAsset(state.secid, _am2.asset_type || "") ? 3 : (_am2.decimals != null ? Number(_am2.decimals) : 2))); window.HaoziPlainUx?.syncIosStickyQuote?.({ active: true, name: _am2.name || state.secid, code: _am2.code || "", priceText: `${currencySym(_am2.region || _aq2.currency, state.secid)}${fmtPx(_aq2.price, _ad2)}`, pctText: fmtPct(chg), dirCls: upDownCls(chg), pillCls: !Number.isFinite(chg) || Math.abs(chg) < 0.005 ? "neutral" : (chg > 0 ? "up" : "down"), actionLabel: _al2.action_label || "观望", toneCls: safeBadgeTone(_al2.tone) }); }
        if (pxElH && Number(state.analysis.quote.price) > 0) { const _q2 = state.analysis.quote, _m2 = state.analysis.meta || {}, _sym2 = currencySym(_m2.region || _q2.currency, state.secid), _hDec2 = (_m2.asset_type === "otc_fund" || /^of\./i.test(String(state.secid || ""))) ? 4 : (/^crypto\./i.test(String(state.secid || "")) ? (Number(_q2.price) >= 100 ? 2 : 3) : (is3DecAsset(state.secid, _m2.asset_type || "") ? 3 : 2)), _fp2 = fmtPx(_q2.price, _hDec2).split("."), _c2 = pxElH.querySelector(".hero-cur"), _i2 = pxElH.querySelector(".hero-int"), _d2 = pxElH.querySelector(".hero-dec"); if (_i2 && _d2) { if (_c2) _c2.textContent = _sym2; _i2.textContent = _fp2[0]; _d2.textContent = _fp2[1] ? ("." + _fp2[1]) : ""; } else pxElH.textContent = _sym2 + _fp2.join("."); }
        if (pill && Number.isFinite(chg)) { pill.textContent = fmtPct(chg); pill.className = `chg-pill ${Math.abs(chg) < 0.005 ? "neutral" : (chg > 0 ? "up" : "down")}`; }
        // Dynamically refresh 一图看懂 & strategy tips when live price changes or every 45s
        const _curLivePx = Number(state.analysis.quote.price || 0);
        const _prevAltPx = Number(state._lastAltLivePx || 0);
        const _nowLiveTs = Date.now();
        const _pxMoved = _curLivePx > 0 && _prevAltPx > 0 && Math.abs(_curLivePx - _prevAltPx) / _prevAltPx >= 0.006;
        if (state.tab === "quote" && !isWatchView() && _curLivePx > 0 && (_pxMoved || !_prevAltPx || (_nowLiveTs - Number(state._lastStrategyLiveSyncTs || 0) >= 45000))) {
          state._lastAltLivePx = _curLivePx;
          state._lastStrategyLiveSyncTs = _nowLiveTs;
          loadStock(state.secid, { forceRefresh: true, silent: true, fromForeground: true }).catch(() => {});
        }
      }
      _patchWatchQuotesInPlace();
    } catch (_) {} finally { _liveRefInflight = false; if (gen === _liveRefGen) syncLiveAutoRefresh(); }
  }

  /* ---------- Tab Switching ---------- */
  function isSimView() { return (state.tab === "pool" && state.poolSubTab === "sim") || (state.tab === "monitor" && state.riskSubTab === "sim"); }
  function isWatchView() {
    return state.tab === "quote" && state.quoteSubTab === "watch";
  }
  function setQuoteSubTab(sub, opts) {
    const nextSub = sub === "watch" ? "watch" : "detail";
    const sc = document.getElementById("iosScroll");
    const prevSub = state.quoteSubTab;
    if (sc) state.scrollMap[prevSub === "watch" ? "watch" : "quote"] = sc.scrollTop;
    if (prevSub === "watch" && nextSub !== "watch") state.watchEditMode = false;
    state.quoteSubTab = nextSub;
    if (nextSub === "watch") {
      disposeMainChart();
      try { window.HaoziAltitudeGauge?.destroy?.(); } catch (_) {}
      const ck = document.getElementById("v60IosCockpit");
      if (ck) ck.remove();
    }
    renderTopbar();
    if (!(opts && opts.skipRender)) renderBody();
    if (sc) sc.scrollTop = state.scrollMap[nextSub === "watch" ? "watch" : "quote"] || 0;
    if (nextSub === "detail" && !state.analysis && !state.loadingStock && state.secid && !(opts && opts.skipLoad)) {
      loadStock(state.secid, { fullReload: true });
    }
  }
  function getScrollKey(tabVal, qSub, rSub) {
    if (typeof window !== "undefined") window.__hzScrollMap = state.scrollMap;
    if (tabVal === "quote") return qSub === "watch" ? "watch" : "quote";
    if (tabVal === "pool") return "pool:" + (window.HaoziIosV15UI?.getTodaySub?.() || state.poolSubTab || "autopilot");
    if (tabVal === "monitor") return "monitor:" + (window.HaoziIosV15UI?.getHoldingsSub?.() || (rSub === "sim" ? "sim" : "holdings"));
    return tabVal;
  }
  function switchTab(tab, opts) {
    try { const _tEl = document.getElementById("iosToast"); if (_tEl) _tEl.classList.remove("show"); } catch (_) {}
    if (tab !== "quote" && state.stockError) state.stockError = null;
    if (typeof window.__haoziResetRangeMode === "function") window.__haoziResetRangeMode();
    const rawTab = tab;
    const prevTab = state.tab;
    const prevSub = state.quoteSubTab;
    const prevRiskSub = state.riskSubTab;
    const prevScrollKey = getScrollKey(prevTab, prevSub, prevRiskSub);
    const sc = document.getElementById("iosScroll");
    if (tab === "watch") {
      state.quoteSubTab = "watch";
      tab = "quote";
    } else if (tab === "sim") {
      state.poolSubTab = "sim";
      tab = "pool";
      try { if (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.setSubView === "function") window.HaoziIosV15UI.setSubView("pool", "sim"); } catch (_) {}
    } else if (tab === "quote" && opts && opts.fromProgrammatic) {
      state.quoteSubTab = "detail";
    }
    if (!TAB_ORDER.includes(tab)) return;
    if (tab === state.tab) {
      if (tab === "quote" && prevSub !== state.quoteSubTab) {
        if (sc) state.scrollMap[prevSub === "watch" ? "watch" : "quote"] = sc.scrollTop;
        if (prevSub === "watch") state.watchEditMode = false;
        if (state.quoteSubTab === "watch") {
          if (document.body && document.body.classList.contains("v980-landscape-chart") && typeof window.__v980ExitLandscapeChart === "function") {
            window.__v980ExitLandscapeChart();
          }
          disposeMainChart();
          try { window.HaoziAltitudeGauge?.destroy?.(); } catch (_) {}
          const ck = document.getElementById("v60IosCockpit");
          if (ck) ck.remove();
        }
        renderTopbar();
        if (!(opts && opts.skipRenderIfLoading)) { renderBody(); triggerV184Stagger(sc); }
        if (sc) sc.scrollTop = state.scrollMap[state.quoteSubTab === "watch" ? "watch" : "quote"] || 0;
        return;
      }
      if (tab === "monitor" && prevRiskSub !== state.riskSubTab) {
        if (sc) state.scrollMap["monitor:" + (prevRiskSub === "sim" ? "sim" : "holdings")] = sc.scrollTop;
        if (prevRiskSub === "sim" && state.riskSubTab !== "sim") {
          disposeSimChart(); clearTimeout(state.aiSimPollTimer); state.aiSimPollTimer = null;
          if (state.aiSimAbort) { try { state.aiSimAbort.abort(); } catch (_) {} state.aiSimAbort = null; }
        }
        renderTopbar();
        renderBody();
        triggerV184Stagger(sc);
        if (state.riskSubTab === "sim" && state.simSubTab === "live" && !state.liveSim && !state.loadingSim) loadLiveSim();
        if (state.riskSubTab === "monitor" && !state.monitor && !state.loadingMonitor) loadMonitor();
        if (sc) sc.scrollTop = state.scrollMap["monitor:" + (state.riskSubTab === "sim" ? "sim" : "holdings")] || 0;
        return;
      }
      if (tab === "quote" && rawTab !== "watch" && !(opts && opts.fromProgrammatic)) {
        openSearchSheet();
        return;
      }
      if (sc) sc.scrollTo({ top: 0, behavior: preferredScrollBehavior() });
      return;
    }
    if (document.body && document.body.classList.contains("v980-landscape-chart") && typeof window.__v980ExitLandscapeChart === "function") {
      window.__v980ExitLandscapeChart();
    }
    if (sc) state.scrollMap[prevScrollKey] = sc.scrollTop;
    if (prevScrollKey === "watch") state.watchEditMode = false;
    if (state.tab === "quote" && tab !== "quote") {
      disposeMainChart();
      try { window.HaoziAltitudeGauge?.destroy?.(); } catch (_) {}
    }
    if (state.tab === "pool" && tab !== "pool") {
      clearTimeout(state.poolPollTimer);
      state.poolPollTimer = null;
    }
    const nextIsSim = (tab === "pool" && state.poolSubTab === "sim") || (tab === "monitor" && state.riskSubTab === "sim");
    if (isSimView() && !nextIsSim) {
      disposeSimChart();
      clearTimeout(state.aiSimPollTimer);
      state.aiSimPollTimer = null;
      if (state.aiSimAbort) { try { state.aiSimAbort.abort(); } catch (_) {} state.aiSimAbort = null; }
    }

    state.tab = tab;
    Native.haptic("selection");
    updateTabbarVisual();
    try { window.HaoziEventBus?.emit?.("tab:changed", { tab, prevTab }); } catch (_) {}
    renderTopbar();
    renderBody();
    if (sc) {
      const nextScrollKey = getScrollKey(state.tab, state.quoteSubTab, state.riskSubTab);
      const _tY = state.scrollMap[nextScrollKey] || 0;
      sc.scrollTop = _tY;
      requestAnimationFrame(() => { if (sc) sc.scrollTop = _tY; });
      sc.classList.remove("ios-view-enter");
      void sc.offsetWidth;
      sc.classList.add("ios-view-enter");
    }
    triggerV184Stagger(sc);
    if (typeof triggerV91CyberScan === "function") triggerV91CyberScan();

    if (tab === "quote" && !state.analysis && !state.loadingStock && state.secid && !(opts && opts.skipRenderIfLoading)) loadStock(state.secid, { fullReload: true });
    if (tab === "pool") {
      if (state.poolSubTab === "autopilot" && !state.autopilot && !state.apLoading && !state.apError) loadIosAutopilot(false);
      else if (state.poolSubTab === "radar" && state.radarSourceTab !== "global_etf" && !state.radar && !state.radarLoading && !state.radarError) loadRadar(false);
      else if ((state.poolSubTab === "pool" || (state.poolSubTab === "radar" && state.radarSourceTab === "global_etf")) && (!state.pool || state.pool.status === "scanning") && !state.loadingPool && !state.poolError) loadPool(false);
    }
    if (isSimView() && state.simSubTab === "live" && !state.liveSim && !state.loadingSim && !state.simError) loadLiveSim();
    if (isSimView() && state.simSubTab === "backtest" && !state.loadingAiSim) loadAiSim(false);
    if (tab === "monitor" && !state.monitor && !state.loadingMonitor) loadMonitor(false);
    syncMonitorPoll();
  }

  function updateTabbarVisual() {
    const idx = TAB_ORDER.indexOf(state.tab);
    const ind = document.getElementById("tabIndicator");
    if (ind && idx >= 0) ind.style.transform = `translateX(${idx * 100}%)`;
    document.querySelectorAll(".ftab").forEach((b) => {
      const act = b.dataset.tab === state.tab;
      b.classList.toggle("active", act);
      if (act) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
  }

  let mainChartRO = null;
  let simChartRO = null;

  function observeChartResize(box, getInst, isMain) {
    if (isMain) {
      if (mainChartRO) { mainChartRO.disconnect(); mainChartRO = null; }
    } else {
      if (simChartRO) { simChartRO.disconnect(); simChartRO = null; }
    }
    if (!box || typeof ResizeObserver === "undefined") return;
    let rafId = 0;
    const ro = new ResizeObserver(() => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const inst = getInst();
        if (inst && !(typeof inst.isDisposed === "function" && inst.isDisposed())) {
          try { inst.resize(); } catch (_) {}
        }
      });
    });
    ro.observe(box);
    if (isMain) mainChartRO = ro;
    else simChartRO = ro;
  }

  function disposeMainChart() {
    if (state._v121ZoomTimer) { clearTimeout(state._v121ZoomTimer); state._v121ZoomTimer = null; }
    if (typeof window.__haoziResetRangeMode === "function") window.__haoziResetRangeMode();
    if (typeof window.__v1020UnlockChartLongPress === "function") window.__v1020UnlockChartLongPress();
    if (mainChartRO) { mainChartRO.disconnect(); mainChartRO = null; }
    if (state.chartInst) { try { state.chartInst.dispose(); } catch (_) {} state.chartInst = null; }
  }
  function disposeSimChart() {
    if (simChartRO) { simChartRO.disconnect(); simChartRO = null; }
    if (state.simChartInst) { try { state.simChartInst.dispose(); } catch (_) {} state.simChartInst = null; }
  }

  function redrawActiveCharts() {
    if (state.tab === "quote" && state.chartInst) renderMainChart();
    if (isSimView() && state.simChartInst) {
      if (state.simSubTab === "backtest" && state.aiSim) renderSimChart("backtest", state.aiSim);
      else if (state.simSubTab === "live" && state.liveSim) {
        const acc = (state.liveSim.accounts && state.liveSim.accounts[0]) || null;
        if (acc) renderSimChart("live", acc);
      }
    }
  }

  /* ---------- Topbar (Deduplicated: Search Embedded in Left Pill on Quote Tab!) ---------- */

  /* v23.9.0 MASCULINE 10-HUE ARCHITECTURAL DESIGN SYSTEM */
  const V91_IOS_THEMES = [
    {
      "id": "obsidian_glass",
      "name": "深空",
      "iconName": "深空",
      "badge": "雾蓝×青瓷",
      "motionTag": "雾蓝×青瓷",
      "tag": "深空 · 雾蓝×青瓷",
      "fullTag": "深空 · 雾蓝×青瓷",
      "icoRadius": "14px",
      "darkBg": "#080a0e",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#080a0e",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#080a0e",
        "#93baff",
        "#74d3c5",
        "#2356b0"
      ],
      "bg": "linear-gradient(150deg,#12151b,#080a0e)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#080a0e",
        "card": "#12151b",
        "border": "1px solid #93baff42",
        "r": "14px",
        "c1": "#93baff",
        "c2": "#74d3c5"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #2356b042",
        "r": "14px",
        "c1": "#2356b0",
        "c2": "#006d68"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><polygon points=\"14,3 24.5,10.5 20.5,24 7.5,24 3.5,10.5\" stroke=\"#93baff\" stroke-width=\"1.9\"/><polygon points=\"14,8 19.5,14 14,20 8.5,14\" fill=\"#74d3c5\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><polygon points=\"14,3 24.5,10.5 20.5,24 7.5,24 3.5,10.5\" stroke=\"#2356b0\" stroke-width=\"1.9\"/><polygon points=\"14,8 19.5,14 14,20 8.5,14\" fill=\"#006d68\"/></svg>"
    },
    {
      "id": "cyber_monolith",
      "name": "燃点",
      "iconName": "燃点",
      "badge": "朱砂×浅蓝",
      "motionTag": "朱砂×浅蓝",
      "tag": "燃点 · 朱砂×浅蓝",
      "fullTag": "燃点 · 朱砂×浅蓝",
      "icoRadius": "8px",
      "darkBg": "#090a0c",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#090a0c",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#090a0c",
        "#ff957c",
        "#91bcff",
        "#a93421"
      ],
      "bg": "linear-gradient(150deg,#141519,#090a0c)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#090a0c",
        "card": "#141519",
        "border": "1px solid #ff957c42",
        "r": "8px",
        "c1": "#ff957c",
        "c2": "#91bcff"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #a9342142",
        "r": "8px",
        "c1": "#a93421",
        "c2": "#2856a6"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"4\" width=\"20\" height=\"20\" rx=\"2\" stroke=\"#ff957c\" stroke-width=\"1.9\"/><path d=\"M14 2v4M14 22v4M2 14h4M22 14h4\" stroke=\"#91bcff\" stroke-width=\"2\" stroke-linecap=\"round\"/><rect x=\"11\" y=\"11\" width=\"6\" height=\"6\" rx=\"1\" fill=\"#91bcff\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"4\" width=\"20\" height=\"20\" rx=\"2\" stroke=\"#a93421\" stroke-width=\"1.9\"/><path d=\"M14 2v4M14 22v4M2 14h4M22 14h4\" stroke=\"#2856a6\" stroke-width=\"2\" stroke-linecap=\"round\"/><rect x=\"11\" y=\"11\" width=\"6\" height=\"6\" rx=\"1\" fill=\"#2856a6\"/></svg>"
    },
    {
      "id": "carbon_telemetry",
      "name": "碳晶",
      "iconName": "碳晶",
      "badge": "嫩绿×雾蓝",
      "motionTag": "嫩绿×雾蓝",
      "tag": "碳晶 · 嫩绿×雾蓝",
      "fullTag": "碳晶 · 嫩绿×雾蓝",
      "icoRadius": "10px",
      "darkBg": "#090b0c",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#090b0c",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#090b0c",
        "#b6d797",
        "#9fbcfa",
        "#416923"
      ],
      "bg": "linear-gradient(150deg,#131619,#090b0c)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#090b0c",
        "card": "#131619",
        "border": "1px solid #b6d79742",
        "r": "10px",
        "c1": "#b6d797",
        "c2": "#9fbcfa"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #41692342",
        "r": "10px",
        "c1": "#416923",
        "c2": "#2d55a3"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><circle cx=\"14\" cy=\"14\" r=\"9.5\" stroke=\"#b6d797\" stroke-width=\"2\"/><path d=\"M14 14L20.5 9.5\" stroke=\"#9fbcfa\" stroke-width=\"2.2\" stroke-linecap=\"round\"/><circle cx=\"14\" cy=\"14\" r=\"2.3\" fill=\"#9fbcfa\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><circle cx=\"14\" cy=\"14\" r=\"9.5\" stroke=\"#416923\" stroke-width=\"2\"/><path d=\"M14 14L20.5 9.5\" stroke=\"#2d55a3\" stroke-width=\"2.2\" stroke-linecap=\"round\"/><circle cx=\"14\" cy=\"14\" r=\"2.3\" fill=\"#2d55a3\"/></svg>"
    },
    {
      "id": "titanium_synth",
      "name": "白钛",
      "iconName": "白钛",
      "badge": "银蓝×蜜柑",
      "motionTag": "银蓝×蜜柑",
      "tag": "白钛 · 银蓝×蜜柑",
      "fullTag": "白钛 · 银蓝×蜜柑",
      "icoRadius": "10px",
      "darkBg": "#080a0d",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#080a0d",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#080a0d",
        "#b6cced",
        "#f9b18b",
        "#395b87"
      ],
      "bg": "linear-gradient(150deg,#12161c,#080a0d)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#080a0d",
        "card": "#12161c",
        "border": "1px solid #b6cced42",
        "r": "10px",
        "c1": "#b6cced",
        "c2": "#f9b18b"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #395b8742",
        "r": "10px",
        "c1": "#395b87",
        "c2": "#a13e1d"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"11\" width=\"3.5\" height=\"6\" rx=\"1.2\" fill=\"#b6cced\"/><rect x=\"9.5\" y=\"6\" width=\"3.5\" height=\"16\" rx=\"1.2\" fill=\"#f9b18b\"/><rect x=\"15\" y=\"8.5\" width=\"3.5\" height=\"11\" rx=\"1.2\" fill=\"#b6cced\"/><rect x=\"20.5\" y=\"4.5\" width=\"3.5\" height=\"19\" rx=\"1.2\" fill=\"#f9b18b\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"11\" width=\"3.5\" height=\"6\" rx=\"1.2\" fill=\"#395b87\"/><rect x=\"9.5\" y=\"6\" width=\"3.5\" height=\"16\" rx=\"1.2\" fill=\"#a13e1d\"/><rect x=\"15\" y=\"8.5\" width=\"3.5\" height=\"11\" rx=\"1.2\" fill=\"#395b87\"/><rect x=\"20.5\" y=\"4.5\" width=\"3.5\" height=\"19\" rx=\"1.2\" fill=\"#a13e1d\"/></svg>"
    },
    {
      "id": "neon_biosphere",
      "name": "潮汐",
      "iconName": "潮汐",
      "badge": "海盐×丁香",
      "motionTag": "海盐×丁香",
      "tag": "潮汐 · 海盐×丁香",
      "fullTag": "潮汐 · 海盐×丁香",
      "icoRadius": "17px",
      "darkBg": "#060b0e",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#060b0e",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#060b0e",
        "#78d5c4",
        "#c0acff",
        "#006b60"
      ],
      "bg": "linear-gradient(150deg,#10171c,#060b0e)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#060b0e",
        "card": "#10171c",
        "border": "1px solid #78d5c442",
        "r": "17px",
        "c1": "#78d5c4",
        "c2": "#c0acff"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #006b6042",
        "r": "17px",
        "c1": "#006b60",
        "c2": "#6942ad"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><circle cx=\"11\" cy=\"14\" r=\"6.3\" stroke=\"#78d5c4\" stroke-width=\"2\"/><circle cx=\"17\" cy=\"14\" r=\"6.3\" stroke=\"#c0acff\" stroke-width=\"2\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><circle cx=\"11\" cy=\"14\" r=\"6.3\" stroke=\"#006b60\" stroke-width=\"2\"/><circle cx=\"17\" cy=\"14\" r=\"6.3\" stroke=\"#6942ad\" stroke-width=\"2\"/></svg>"
    },
    {
      "id": "aurora_neural",
      "name": "幻相",
      "iconName": "幻相",
      "badge": "鸢尾×冰蓝",
      "motionTag": "鸢尾×冰蓝",
      "tag": "幻相 · 鸢尾×冰蓝",
      "fullTag": "幻相 · 鸢尾×冰蓝",
      "icoRadius": "16px",
      "darkBg": "#090910",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#090910",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#090910",
        "#b9a6ff",
        "#80cee9",
        "#6342b8"
      ],
      "bg": "linear-gradient(150deg,#15151e,#090910)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#090910",
        "card": "#15151e",
        "border": "1px solid #b9a6ff42",
        "r": "16px",
        "c1": "#b9a6ff",
        "c2": "#80cee9"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #6342b842",
        "r": "16px",
        "c1": "#6342b8",
        "c2": "#086583"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><polygon points=\"14,3 24,9 24,19 14,25 4,19 4,9\" stroke=\"#b9a6ff\" stroke-width=\"1.9\"/><rect x=\"11\" y=\"11\" width=\"6\" height=\"6\" rx=\"1\" fill=\"#80cee9\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><polygon points=\"14,3 24,9 24,19 14,25 4,19 4,9\" stroke=\"#6342b8\" stroke-width=\"1.9\"/><rect x=\"11\" y=\"11\" width=\"6\" height=\"6\" rx=\"1\" fill=\"#086583\"/></svg>"
    },
    {
      "id": "nothing_mono",
      "name": "素影",
      "iconName": "素影",
      "badge": "雪白×绯红",
      "motionTag": "雪白×绯红",
      "tag": "素影 · 雪白×绯红",
      "fullTag": "素影 · 雪白×绯红",
      "icoRadius": "6px",
      "darkBg": "#080809",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#080809",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#080809",
        "#e2e4e8",
        "#ff8287",
        "#22262c"
      ],
      "bg": "linear-gradient(150deg,#151517,#080809)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#080809",
        "card": "#151517",
        "border": "1px solid #e2e4e842",
        "r": "6px",
        "c1": "#e2e4e8",
        "c2": "#ff8287"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #22262c42",
        "r": "6px",
        "c1": "#22262c",
        "c2": "#ae283d"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"4\" width=\"20\" height=\"20\" rx=\"2\" stroke=\"#e2e4e8\" stroke-width=\"1.8\" stroke-dasharray=\"3 2\"/><circle cx=\"18.5\" cy=\"9.5\" r=\"3.2\" fill=\"#ff8287\"/><circle cx=\"10\" cy=\"18\" r=\"2.2\" fill=\"#e2e4e8\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"4\" width=\"20\" height=\"20\" rx=\"2\" stroke=\"#22262c\" stroke-width=\"1.8\" stroke-dasharray=\"3 2\"/><circle cx=\"18.5\" cy=\"9.5\" r=\"3.2\" fill=\"#ae283d\"/><circle cx=\"10\" cy=\"18\" r=\"2.2\" fill=\"#22262c\"/></svg>"
    },
    {
      "id": "nordic_frost",
      "name": "冰川",
      "iconName": "冰川",
      "badge": "冰青×杏橙",
      "motionTag": "冰青×杏橙",
      "tag": "冰川 · 冰青×杏橙",
      "fullTag": "冰川 · 冰青×杏橙",
      "icoRadius": "12px",
      "darkBg": "#070b10",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#070b10",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#070b10",
        "#89d4ef",
        "#f6ba91",
        "#00617d"
      ],
      "bg": "linear-gradient(150deg,#10171f,#070b10)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#070b10",
        "card": "#10171f",
        "border": "1px solid #89d4ef42",
        "r": "12px",
        "c1": "#89d4ef",
        "c2": "#f6ba91"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #00617d42",
        "r": "12px",
        "c1": "#00617d",
        "c2": "#984615"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><polygon points=\"14,3 24,14 14,25 4,14\" stroke=\"#89d4ef\" stroke-width=\"1.9\"/><circle cx=\"14\" cy=\"14\" r=\"3.2\" fill=\"#f6ba91\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><polygon points=\"14,3 24,14 14,25 4,14\" stroke=\"#00617d\" stroke-width=\"1.9\"/><circle cx=\"14\" cy=\"14\" r=\"3.2\" fill=\"#984615\"/></svg>"
    },
    {
      "id": "midnight_indigo",
      "name": "蓝调",
      "iconName": "蓝调",
      "badge": "蓝紫×薄荷",
      "motionTag": "蓝紫×薄荷",
      "tag": "蓝调 · 蓝紫×薄荷",
      "fullTag": "蓝调 · 蓝紫×薄荷",
      "icoRadius": "13px",
      "darkBg": "#070914",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#070914",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#070914",
        "#99adff",
        "#80ddcb",
        "#3b50be"
      ],
      "bg": "linear-gradient(150deg,#111522,#070914)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#070914",
        "card": "#111522",
        "border": "1px solid #99adff42",
        "r": "13px",
        "c1": "#99adff",
        "c2": "#80ddcb"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #3b50be42",
        "r": "13px",
        "c1": "#3b50be",
        "c2": "#006b60"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"4\" width=\"20\" height=\"20\" rx=\"3\" stroke=\"#99adff\" stroke-width=\"1.9\"/><rect x=\"9.5\" y=\"9.5\" width=\"9\" height=\"9\" rx=\"1.5\" fill=\"#80ddcb\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"4\" width=\"20\" height=\"20\" rx=\"3\" stroke=\"#3b50be\" stroke-width=\"1.9\"/><rect x=\"9.5\" y=\"9.5\" width=\"9\" height=\"9\" rx=\"1.5\" fill=\"#006b60\"/></svg>"
    },
    {
      "id": "graphite_amber",
      "name": "余晖",
      "iconName": "余晖",
      "badge": "杏橙×青蓝",
      "motionTag": "杏橙×青蓝",
      "tag": "余晖 · 杏橙×青蓝",
      "fullTag": "余晖 · 杏橙×青蓝",
      "icoRadius": "11px",
      "darkBg": "#0b0b0e",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#0b0b0e",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#0b0b0e",
        "#f8ba88",
        "#90cada",
        "#974606"
      ],
      "bg": "linear-gradient(150deg,#18181c,#0b0b0e)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#0b0b0e",
        "card": "#18181c",
        "border": "1px solid #f8ba8842",
        "r": "11px",
        "c1": "#f8ba88",
        "c2": "#90cada"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #97460642",
        "r": "11px",
        "c1": "#974606",
        "c2": "#186078"
      },
      "svg": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"6\" width=\"20\" height=\"16\" rx=\"2.5\" stroke=\"#f8ba88\" stroke-width=\"1.8\"/><circle cx=\"10.5\" cy=\"14\" r=\"3\" stroke=\"#90cada\" stroke-width=\"1.9\"/><line x1=\"16\" y1=\"11.5\" x2=\"21\" y2=\"11.5\" stroke=\"#f8ba88\" stroke-width=\"1.8\" stroke-linecap=\"round\"/><line x1=\"16\" y1=\"16.5\" x2=\"20\" y2=\"16.5\" stroke=\"#90cada\" stroke-width=\"1.8\" stroke-linecap=\"round\"/></svg>",
      "svgLight": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 28 28\" width=\"20\" height=\"20\" fill=\"none\"><rect x=\"4\" y=\"6\" width=\"20\" height=\"16\" rx=\"2.5\" stroke=\"#974606\" stroke-width=\"1.8\"/><circle cx=\"10.5\" cy=\"14\" r=\"3\" stroke=\"#186078\" stroke-width=\"1.9\"/><line x1=\"16\" y1=\"11.5\" x2=\"21\" y2=\"11.5\" stroke=\"#974606\" stroke-width=\"1.8\" stroke-linecap=\"round\"/><line x1=\"16\" y1=\"16.5\" x2=\"20\" y2=\"16.5\" stroke=\"#186078\" stroke-width=\"1.8\" stroke-linecap=\"round\"/></svg>"
    }
  ];

  let _v91SwitchTimer = null;
  let _v91CyberScanTimer = null;
  let _v184StaggerTimer = null;

  function triggerV184Stagger(rootEl) {
    try {
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const host = rootEl || document.getElementById("iosScroll") || document.body;
      if (!host) return;
      host.querySelectorAll(".v184-stagger-enter").forEach((c) => c.classList.remove("v184-stagger-enter"));
      const cards = Array.from(host.querySelectorAll(".gcard, .ios-v15-card")).filter((c) => !c.hidden && !c.classList.contains("ios-v15-hidden") && !c.closest(".ios-v15-hidden, [hidden]")).slice(0, 6);
      if (!cards.length) return;
      cards.forEach((c, i) => {
        c.style.setProperty("--stagger-i", String(i));
      });
      void host.offsetWidth;
      cards.forEach((c) => c.classList.add("v184-stagger-enter"));
      clearTimeout(_v184StaggerTimer);
      _v184StaggerTimer = setTimeout(() => {
        host.querySelectorAll(".v184-stagger-enter").forEach((c) => c.classList.remove("v184-stagger-enter"));
      }, 520);
    } catch (_) {}
  }
  window.__haoziTriggerV184Stagger = triggerV184Stagger;

  function triggerV91CyberScan() {
    if (document.documentElement.dataset.v91Scheme !== "cyber_monolith") return;
    const root = document.getElementById("appRoot");
    if (!root) return;
    root.classList.remove("v91-cyber-scan");
    void root.offsetWidth;
    root.classList.add("v91-cyber-scan");
    clearTimeout(_v91CyberScanTimer);
    _v91CyberScanTimer = setTimeout(() => root.classList.remove("v91-cyber-scan"), 420);
  }

  const V91_IOS_LIGHT_ICONS = {
    obsidian_glass: { bg: "linear-gradient(135deg,#ffffff,#eaf0f8)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20"><polygon points="14,3 25,11 20,24 8,24 3,11" fill="none" stroke="#1D4F8A" stroke-width="2"/><polygon points="14,7 20,14 14,21 8,14" fill="#8C6823" opacity="0.95"/></svg>' },
    cyber_monolith: { bg: "linear-gradient(135deg,#ffffff,#f9f0f2)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><rect x="4.5" y="4.5" width="19" height="19" rx="2" stroke="#9E2A3B" stroke-width="2"/><path d="M14 2v4.5M14 21.5V26M2 14h4.5M21.5 14H26" stroke="#85611B" stroke-width="1.8" stroke-linecap="round"/><polygon points="14,8.5 19.5,14 14,19.5 8.5,14" fill="#9E2A3B"/></svg>' },
    carbon_telemetry: { bg: "linear-gradient(135deg,#ffffff,#f7f3ef)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><circle cx="14" cy="14" r="9.5" stroke="#9C451C" stroke-width="2"/><path d="M14 14L20.5 9.5" stroke="#2C5680" stroke-width="2.2" stroke-linecap="round"/><circle cx="14" cy="14" r="2.2" fill="#2C5680"/></svg>' },
    titanium_synth: { bg: "linear-gradient(135deg,#ffffff,#f0f3f7)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><rect x="4" y="11" width="3.5" height="6" rx="1.5" fill="#2B3440"/><rect x="9.5" y="6" width="3.5" height="16" rx="1.5" fill="#B34B12"/><rect x="15" y="8.5" width="3.5" height="11" rx="1.5" fill="#2B3440"/><rect x="20.5" y="4.5" width="3.5" height="19" rx="1.5" fill="#B34B12"/></svg>' },
    neon_biosphere: { bg: "linear-gradient(135deg,#ffffff,#edf5fa)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><circle cx="11" cy="14" r="6.5" stroke="#145B7D" stroke-width="2"/><circle cx="17" cy="14" r="6.5" stroke="#8F5127" stroke-width="2"/></svg>' },
    aurora_neural: { bg: "linear-gradient(135deg,#ffffff,#f4f1fa)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><path d="M14 3L17 11L25 14L17 17L14 25L11 17L3 14L11 11Z" stroke="#5A3E9E" stroke-width="1.9" fill="rgba(130,99,29,0.22)"/><circle cx="14" cy="14" r="2.6" fill="#82631D"/></svg>' },
    nothing_mono: { bg: "linear-gradient(135deg,#ffffff,#f5f5f3)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><rect x="4.5" y="4.5" width="19" height="19" rx="3" stroke="#18181B" stroke-width="1.8" stroke-dasharray="3 2"/><circle cx="18.5" cy="9.5" r="3.2" fill="#B52B24"/><circle cx="10.5" cy="17.5" r="2.2" fill="#18181B"/></svg>' },
    nordic_frost: { bg: "linear-gradient(135deg,#ffffff,#eef4fa)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><path d="M14 4V24M5.3 9L22.7 19M22.7 9L5.3 19" stroke="#2A537A" stroke-width="1.9" stroke-linecap="round"/><circle cx="14" cy="14" r="3.5" fill="#8A5B22"/></svg>' },
    midnight_indigo: { bg: "linear-gradient(135deg,#ffffff,#eff2fa)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><rect x="4" y="4" width="20" height="20" rx="4" stroke="#324796" stroke-width="1.9"/><rect x="9" y="9" width="10" height="10" rx="2" fill="#A6332A"/></svg>' },
    graphite_amber: { bg: "linear-gradient(135deg,#ffffff,#f7f4ec)", svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28" width="20" height="20" fill="none"><rect x="4" y="6" width="20" height="16" rx="3" stroke="#7D5718" stroke-width="1.8"/><circle cx="10.5" cy="14" r="3" stroke="#2B547E" stroke-width="1.9"/><line x1="16" y1="11.5" x2="21" y2="11.5" stroke="#7D5718" stroke-width="1.8" stroke-linecap="round"/><line x1="16" y1="16.5" x2="20" y2="16.5" stroke="#2B547E" stroke-width="1.8" stroke-linecap="round"/></svg>' },
  };
  (function _v312CurateIosSkins() {
    const _k = new Set(["obsidian_glass", "aurora_neural", "nothing_mono", "graphite_amber"]);
    const _rn = { obsidian_glass: "曜石深蓝", aurora_neural: "星曜紫金", nothing_mono: "徕卡墨黑", graphite_amber: "黑金爵士" };
    for (let _i = V91_IOS_THEMES.length - 1; _i >= 0; _i--) {
      if (!_k.has(V91_IOS_THEMES[_i].id)) V91_IOS_THEMES.splice(_i, 1);
      else if (_rn[V91_IOS_THEMES[_i].id]) V91_IOS_THEMES[_i].name = _rn[V91_IOS_THEMES[_i].id];
    }
  })();
  function getV91IosTheme() {
    // [DO_NOT_DELETE] 旧版皮肤 ID -> 10 套旗舰皮肤平滑迁移映射，防止老版本升级后皮肤回退错乱
    const V91_LEGACY_SKIN_MAP = { swiss_bauhaus: "graphite_amber", champagne_horology: "obsidian_glass", jade_porcelain: "obsidian_glass", cyber_monolith: "graphite_amber", carbon_telemetry: "graphite_amber", titanium_synth: "obsidian_glass", neon_biosphere: "obsidian_glass", nordic_frost: "obsidian_glass", midnight_indigo: "aurora_neural" };
    try {
      const _curS = localStorage.getItem("hz_v91_scheme") || "";
      if (V91_LEGACY_SKIN_MAP[_curS]) localStorage.setItem("hz_v91_scheme", V91_LEGACY_SKIN_MAP[_curS]);
    } catch (_) {}
    const id = lsGet("hz_v91_scheme", "obsidian_glass");
    const base = V91_IOS_THEMES.find((x) => x.id === id) || V91_IOS_THEMES[0];
    const isLight = isLightTheme();
    const lt = isLight ? V91_IOS_LIGHT_ICONS[base.id] : null;
    return lt ? Object.assign({}, base, { bg: lt.bg, svg: lt.svg }) : base;
  }

  function applyV91IosScheme(id, mode, opts) {
    const o = opts || {};
    const t = V91_IOS_THEMES.find((x) => x.id === id) || V91_IOS_THEMES[0];
    if (!o.silent && !o.previewOnly && o.animate !== false && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      document.documentElement.classList.add("v91-scheme-switching");
      document.documentElement.setAttribute("data-v184-switching", "1");
      clearTimeout(_v91SwitchTimer);
      _v91SwitchTimer = setTimeout(() => {
        document.documentElement.classList.remove("v91-scheme-switching");
        document.documentElement.removeAttribute("data-v184-switching");
      }, 340);
    }
    document.documentElement.dataset.v91Scheme = t.id;
    queueMicrotask(()=>window.dispatchEvent(new Event("lens-palette")));
    lsSet("hz_v91_scheme", t.id);
    if (mode === "auto" || mode === "dark" || mode === "light") {
      state.theme = mode;
      lsSet("hz_theme", mode);
      if (typeof applyVisualPrefs === "function") applyVisualPrefs(mode, state.colorScheme, state.palette, { syncNative: o.syncNative !== false });
      else if (mode === "auto") document.documentElement.removeAttribute("data-theme");
      else document.documentElement.dataset.theme = mode;
    } else if (o.syncNative !== false && typeof applyVisualPrefs === "function") {
      applyVisualPrefs(state.theme || "auto", state.colorScheme, state.palette, { syncNative: true });
    }
    const fav = document.querySelector('link[rel="icon"]');
    if (fav) { try { fav.href = "data:image/svg+xml," + encodeURIComponent(t.svg); } catch (_) {} }
    renderTopbar();
    if (typeof redrawActiveCharts === "function") redrawActiveCharts();
    if (t.id === "cyber_monolith" && o.animate !== false) triggerV91CyberScan();
    if (!o.previewOnly) {
      const _effTheme = (mode === "auto" || mode === "dark" || mode === "light") ? mode : (state.theme || lsGet("hz_theme", "auto") || "auto");
      if (!o.fromSync && !o.silent) {
        const _meta = { scheme: t.id, theme: _effTheme, updated_at: Date.now(), explicit: true, source: "iPhone" };
        try { localStorage.setItem("hz_v2022_skin_meta", JSON.stringify(_meta)); } catch (_) {}
        try { window.dispatchEvent(new CustomEvent("haozi:skin-changed", { detail: _meta })); } catch (_) {}
      }
    }
    if (o.syncManaged !== false && typeof window.__v1020SyncManagedPrefs === "function") {
      window.__v1020SyncManagedPrefs().catch(() => {});
    }
  }
  window.__hzApplyIosSkin = applyV91IosScheme;

  function renderV91StudioCardsHtml(activeId, isLightPreview) {
    return V91_IOS_THEMES.map((t) => {
      const sw = Array.isArray(t.swatches) ? t.swatches : [];
      const fallbackPv = isLightPreview
        ? { canvas: "#f3f4f6", card: "#ffffff", r: "8px", c1: sw[1] || "#0284c7", c2: sw[2] || "#475569" }
        : { canvas: sw[0] || "#07090E", card: "rgba(15,20,29,0.94)", r: "8px", c1: sw[1] || "#6CA6DF", c2: sw[2] || "#D8B774" };
      const pv = (isLightPreview ? t.previewLight : t.previewDark) || fallbackPv;
      const lt = isLightPreview ? V91_IOS_LIGHT_ICONS[t.id] : null;
      const icoBg = (lt && lt.bg) || t.bg;
      const icoSvg = (lt && lt.svg) || t.svg;
      const subTag = t.motionTag || t.tag || "外观主题";
      const isAct = t.id === activeId;
      return `
        <button type="button" class="v91-studio-card ${isAct ? "active" : ""}" data-v91-ios-id="${t.id}" aria-pressed="${isAct ? "true" : "false"}">
          <span class="v91-studio-check" aria-hidden="true">✓</span>
          <div class="v91-mini-canvas" style="background:${pv.canvas}">
            <div class="v91-mini-card" style="background:${pv.card};border-radius:${pv.r}">
              <span class="v91-mini-line" style="width:72%;background:${pv.c1}"></span>
              <span class="v91-mini-line" style="width:46%;background:${pv.c2}"></span>
            </div>
            <span class="v91-dual-dot" aria-hidden="true"><i style="background:${pv.c1}"></i><i style="background:${pv.c2}"></i></span>
          </div>
          <div class="v91-studio-meta">
            <span class="v91-studio-ico" style="background:${icoBg}">${icoSvg}</span>
            <span class="v91-studio-copy" style="min-width:0;flex:1">
              <div class="v91-studio-name">${escHtml(t.name)}</div>
              <div class="v91-motion-tag" title="${escHtml(t.fullTag || subTag)}">${escHtml(subTag)}</div>
            </span>
          </div>
        </button>`;
    }).join("");
  }

  function openV91ThemeSheet() {
    const cur = getV91IosTheme();
    const curThemePref = state.theme || lsGet("hz_theme", "auto") || "auto";
    const isLightNow = typeof isLightTheme === "function" ? isLightTheme() : document.documentElement.dataset.theme === "light";
    openSheet("外观主题", `
      <div class="form-row" style="margin-bottom:10px">
        <div class="seg" id="v91ModeSeg" role="group" aria-label="日夜外观模式">
          <button type="button" class="seg-btn ${curThemePref === "auto" ? "active" : ""}" data-v91-mode="auto" aria-pressed="${curThemePref === "auto" ? "true" : "false"}">跟随系统</button>
          <button type="button" class="seg-btn ${curThemePref === "dark" ? "active" : ""}" data-v91-mode="dark" aria-pressed="${curThemePref === "dark" ? "true" : "false"}">夜间</button>
          <button type="button" class="seg-btn ${curThemePref === "light" ? "active" : ""}" data-v91-mode="light" aria-pressed="${curThemePref === "light" ? "true" : "false"}">日间</button>
        </div>
      </div>
      <div class="v91-studio-grid" id="v91StudioGrid">
        ${renderV91StudioCardsHtml(cur.id, isLightNow)}
      </div>
    `);
    const sb = document.getElementById("sheetBody");
    if (sb) {
      sb.onclick = (e) => {
        const mb = e.target.closest("button[data-v91-mode]");
        if (mb) {
          const nextMode = mb.dataset.v91Mode || "auto";
          Native.haptic("selection");
          applyV91IosScheme(getV91IosTheme().id, nextMode);
          sb.querySelectorAll("button[data-v91-mode]").forEach((x) => {
            const act = x === mb;
            x.classList.toggle("active", act);
            x.setAttribute("aria-pressed", act ? "true" : "false");
          });
          const grid = document.getElementById("v91StudioGrid");
          if (grid) {
            const lightNow = typeof isLightTheme === "function" ? isLightTheme() : false;
            grid.innerHTML = renderV91StudioCardsHtml(getV91IosTheme().id, lightNow);
          }
          return;
        }
        const tb = e.target.closest("button[data-v91-ios-id]");
        if (tb) {
          const nextId = tb.dataset.v91IosId;
          Native.haptic("selection");
          applyV91IosScheme(nextId);
          sb.querySelectorAll("button[data-v91-ios-id]").forEach((x) => {
            const act = x.dataset.v91IosId === nextId;
            x.classList.toggle("active", act);
            x.setAttribute("aria-pressed", act ? "true" : "false");
          });
        }
      };
    }
  }

  function renderTopbar() {
    const el = document.getElementById("iosTopbar");
    if (!el) return;
    window.__hzSyncPulseRibbonVisibility?.(state.tab, state.quoteSubTab, state.secid);
    if (state.tab !== "quote" || state.quoteSubTab === "watch") window.HaoziPlainUx?.hideIosStickyQuote?.();
    const ana = state.analysis;
    const titleName = (ana && ana.meta && ana.meta.name) || (state.watchlist.find((w) => w.secid === state.secid)?.name) || "选择股票";
    const titleCode = (ana && ana.meta && ana.meta.code) || (state.secid.includes(".") ? state.secid.split(".")[1] : state.secid);
    const tabNames = {
      watch: "我的自选",
      quote: titleName,
      pool: state.poolSubTab === "sim" ? "模拟演练" : (state.poolSubTab === "autopilot" ? "今日" : "选股"),
      sim: "模拟账本",
      monitor: "我的持仓",
    };
    const isBusy = state.refreshing || state.loadingWatch || state.loadingStock || state.loadingPool || state.radarLoading || state.apLoading || state.apBusy || state.loadingSim || state.loadingAiSim || state.loadingMonitor;
    const _tbSig = [state.tab, state.quoteSubTab, state.poolSubTab, titleName, titleCode, isWatchView() ? 1 : 0, isBusy ? 1 : 0, getV91IosTheme().id, isLightTheme() ? 1 : 0].join("|");
    if (el.dataset.v312Sig === _tbSig && el.firstElementChild) return;
    el.dataset.v312Sig = _tbSig;

    el.innerHTML = `
      <div class="tb-left"><button type="button" id="v91IosBrandBtn" class="v91-ios-brand-ico" style="background:${getV91IosTheme().bg}" aria-label="切换精选主题与日夜模式" title="切换精选主题与日夜模式">${getV91IosTheme().svg}</button>
        ${(state.tab === "quote" && state.quoteSubTab !== "watch")
          ? `<button type="button" class="l-pill" id="btnTopPicker" aria-label="切换或搜索股票：${escHtml(titleName)} ${escHtml(titleCode)}">
               <span class="pill-name">${escHtml(titleName)}</span>
               <span class="pill-code">${escHtml(titleCode)}</span><span class="pill-chev" aria-hidden="true">▾</span>
             </button>`
          : `<div class="l-pill" style="cursor:default">
               <span class="pill-name">${escHtml(isWatchView() ? "自选行情" : (tabNames[state.tab] || titleName))}</span>
             </div>`}
      </div>
      <div class="tb-right">
        ${(state.tab === "quote" && state.quoteSubTab !== "watch") ? "" : `<button type="button" class="l-icon" id="btnSearch" aria-label="搜索股票"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg></button>`}
        <button type="button" class="l-icon ${isBusy ? "spinning" : ""}" id="btnRefresh" aria-label="刷新当前页面">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
        </button>
        <button type="button" class="l-icon" id="btnSettings" aria-label="应用与量化设置">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
      </div>
    `;

    const tp = document.getElementById("btnTopPicker");
    if (tp) tp.onclick = openSearchSheet;
    const bs = document.getElementById("btnSearch");
    if (bs) bs.onclick = openSearchSheet;
    const ck = document.getElementById("btnIosCmdk");
    if (ck) ck.onclick = () => { Native.haptic("light"); if (window.HaoziCmdK) window.HaoziCmdK.open(); };
    document.getElementById("btnSettings").onclick = openSettingsSheet;
    const vt = document.getElementById("btnViewToggle");
    if (vt) {
      vt.onclick = () => {
        state.viewMode = state.viewMode === "pro" ? "simple" : "pro";
        lsSet("hz_view_mode", state.viewMode);
        Native.haptic("light");
        renderTopbar();
        renderBody();
      };
    }
    const _v91b = document.getElementById("v91IosBrandBtn"); if (_v91b) _v91b.onclick = () => (window.__haoziOpenV91ThemeSheet || openV91ThemeSheet)();
    document.getElementById("btnRefresh").onclick = async () => {
      if (state.refreshing) return;
      const reqTab = isWatchView() ? "watch" : (isSimView() ? "sim" : state.tab);
      const reqSimSub = state.simSubTab;
      const reqPoolSub = state.poolSubTab;
      state.refreshing = true;
      if (state.analysisCache && typeof state.analysisCache.clear === "function") state.analysisCache.clear();
      Native.haptic("medium");
      renderTopbar();
      let ok = false;
      try {
        if (reqTab === "quote") {
          const [stRes] = await Promise.all([
            loadStock(state.secid, { forceRefresh: true }),
            loadOverview(true), window.HaoziIosV15UI?.refreshQuotesNow?.().catch(() => {}),
          ]);
          ok = stRes.ok;
        }
        else if (reqTab === "watch") ok = await loadBootstrap(true);
        else if (reqTab === "pool") { const _v15 = window.HaoziIosV15UI; if (_v15) { const _r15 = await _v15.fetchToday(null, true, true); _v15.renderCurrentView({ force: true }); ok = Boolean(_r15 && _r15.ok !== false); } else { ok = (await loadPool(true)).ok; } }
        else if (reqTab === "sim") {
          ok = reqSimSub === "live" ? (await loadLiveSim({ action: "status" })).ok : (await loadAiSim(true)).ok;
        } else if (reqTab === "monitor") { if (window.HaoziIosV15UI) { const _p15 = await window.HaoziIosV15UI.fetchPortfolio(true, true); window.HaoziIosV15UI.renderCurrentView({ force: true }); ok = Boolean(_p15 && _p15.ok !== false); } else { ok = (await loadMonitor(true)).ok; } }
        const curActiveTab = isWatchView() ? "watch" : (isSimView() ? "sim" : state.tab);
        if (reqTab === curActiveTab) {
          if (ok) {
            const msgMap = {
              quote: "已拉取最新实时行情",
              watch: "已刷新自选行情",
              pool: reqPoolSub === "autopilot" ? "已刷新今日决策指令" : ((reqPoolSub === "radar" && state.radarSourceTab !== "global_etf") ? "已刷新趋势选股" : "已刷新精选股池"),
              sim: reqSimSub === "live" ? "已刷新实时模拟盘" : "已重跑历史回测",
              monitor: "已完成盘中巡检",
            };
            showToast(msgMap[reqTab] || "刷新完成");
          } else if (reqTab === "watch") {
            showToast(state.watchError || "刷新自选失败，请稍后重试");
          }
        }
      } finally {
        state.refreshing = false;
        renderTopbar();
      }
    };
  }

  function renderBody() {
    clearWatchDragState();
    if (typeof window.__v1020UnlockChartLongPress === "function") window.__v1020UnlockChartLongPress();
    const sc = document.getElementById("iosScroll");
    if (!sc) return;
    try {
      if (state.tab === "quote" && state.quoteSubTab === "watch") {
        disposeMainChart();
        try { window.HaoziAltitudeGauge?.destroy?.(); } catch (_) {}
        const ck = document.getElementById("v60IosCockpit");
        if (ck) ck.remove();
        renderWatchTab(sc);
        if (typeof hydrateWatchlistSparks === "function") hydrateWatchlistSparks(false).catch(() => {});
      }
      else if (state.tab === "quote") renderQuoteTab(sc);
      else if (state.tab === "pool") {
        // Keep the mounted screener intact during unrelated bootstrap/monitor callbacks.
        const ownsFunnel = state.poolSubTab !== "sim" && window.HaoziIosV15UI?.getTodaySub?.() === "screener"
          && sc.querySelector("#iosV15Mount .v25-sand-funnel");
        if (!ownsFunnel) renderPoolTab(sc);
      }
      else if (state.tab === "monitor") {
        if (state.riskSubTab === "sim") renderSimTab(sc);
        else renderMonitorTab(sc);
      }
      if ((state.tab === "quote" || state.tab === "pool" || state.tab === "monitor") && window.HaoziIosV15UI && typeof window.HaoziIosV15UI.onTabRender === "function") {
        window.HaoziIosV15UI.onTabRender(state.tab);
      }
    } catch (renderErr) {
      try { window.HaoziAltitudeGauge?.destroy?.(); } catch (_) {}
      try { console.error("[Haozi iOS renderBody error]", renderErr); } catch (_) {}
      sc.innerHTML = `<div class="gcard empty-box"><p>页面加载遇到临时异常：${escHtml((renderErr && renderErr.message) || "请重试")}</p><button type="button" class="ios-btn primary" id="btnRetryRenderErr">重新加载</button></div>`;
      const rb = document.getElementById("btnRetryRenderErr");
      if (rb) rb.onclick = () => { if (state.tab === "quote" && state.secid) loadStock(state.secid, { forceRefresh: true, fullReload: true }); else renderBody(); };
    }
  }

  /* ---------- TAB 1: WATCHLIST (R12: True Intraday Spark + Native Drag Reorder + Swipe Undo + 2-Col Matrix) ---------- */
  function miniSparkSVG(chgPct, spark, isWide, opts) {
    if (window.HaoziIntradayKit && typeof window.HaoziIntradayKit.renderMiniSparkSVG === "function") {
      return window.HaoziIntradayKit.renderMiniSparkSVG(chgPct, spark, isWide, opts);
    }
    const W = isWide ? 124 : 92, H = isWide ? 32 : 30;
    return `<svg class="${isWide ? "spark-svg spark-svg-wide" : "spark-svg"} is-unavailable" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" fill="none" aria-hidden="true" data-status="unavailable"><line x1="2" y1="${H / 2}" x2="${W - 2}" y2="${H / 2}" stroke="var(--text-muted)" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.46"/></svg>`;
  }

  let _pendingWatchUndo = null;
  function flushPendingWatchDelete() {
    if (!_pendingWatchUndo) return;
    const job = _pendingWatchUndo;
    _pendingWatchUndo = null;
    clearTimeout(job.timer);
    if (job.commit) job.commit();
  }
  window.__haoziFlushPendingWatchDelete = flushPendingWatchDelete;

  let _watchDragCleanup = null;
  function clearWatchDragState() {
    if (typeof _watchDragCleanup === "function") {
      try { _watchDragCleanup(); } catch (_) {}
      _watchDragCleanup = null;
    }
  }

  function renderWatchTab(sc) {
    clearWatchDragState();
    if (state.loadingWatch && !state.watchlist.length && !state.watchLoaded) {
      sc.innerHTML = `<div class="gcard"><div class="gcard-title">正在加载自选行情...</div><div class="skel" style="margin-top:12px;height:56px"></div><div class="skel" style="margin-top:8px;height:56px"></div><div class="skel" style="margin-top:8px;height:56px"></div></div>`;
      return;
    }
    if (state.watchError && !state.watchlist.length) {
      sc.innerHTML = `<div class="seg" id="watchSubSeg" style="margin-bottom:10px"><button type="button" class="seg-btn" data-qsub="detail">行情分析</button><button type="button" class="seg-btn active" data-qsub="watch">我的自选</button></div><div class="gcard empty-box"><p style="margin:0 0 12px">${escHtml(state.watchError)}</p><button type="button" class="ios-btn primary" id="btnRetryWatch">重新加载</button></div>`;
      sc.querySelectorAll("#watchSubSeg .seg-btn").forEach((b) => { b.onclick = () => setQuoteSubTab(b.dataset.qsub || "detail"); });
      const retryBtn = document.getElementById("btnRetryWatch");
      if (retryBtn) retryBtn.onclick = () => loadBootstrap(true);
      return;
    }
    if (!state.watchlist.length && state.watchEditMode) state.watchEditMode = false;
    const idxHtml = (state.overview || []).map((o) => `
      <div class="idx-pill" data-secid="${escHtml(o.secid)}" role="button" tabindex="0">
        <div class="idx-name">${escHtml(o.name)}</div>
        <div class="idx-px">${fmtPx(o.price)}</div>
        <div class="idx-chg ${upDownCls(o.change_pct)}">${fmtPct(o.change_pct)}</div>
      </div>
    `).join("");

    const wg = window.__v980WatchGroups;
    if (wg && typeof wg.syncFromWatchlist === "function") wg.syncFromWatchlist(state.watchlist || []);
    const activeWatchGrp = lsGet("haozi_v1010_active_group", "全部") || "全部";
    const activeWatchSort = lsGet("hz_watch_sort_mode", "manual") || "manual";
    const savedLayout = lsGet("hz_watch_layout", "list") === "grid" ? "grid" : "list";
    const isGridLayout = savedLayout === "grid" && !state.watchEditMode;
    const baseWatchlist = (wg && typeof wg.filterAndSort === "function")
      ? wg.filterAndSort(state.watchlist || [], activeWatchGrp)
      : (state.watchlist || []).slice();

    const defaultGrps = (wg && Array.isArray(wg.defaultGroups)) ? wg.defaultGroups : ["全部", "持仓跟踪", "核心主线", "观察池"];
    const grpCounts = { "全部": (state.watchlist || []).length };
    for (const g of defaultGrps) { if (g !== "全部") grpCounts[g] = 0; }
    for (const w of (state.watchlist || [])) {
      const gName = (wg && typeof wg.getGroup === "function") ? wg.getGroup(w.secid, w) : (w.group || "观察池");
      grpCounts[gName] = (grpCounts[gName] || 0) + 1;
      if (/^crypto\./i.test(String(w.secid || "")) || String(w.asset_type || "").toLowerCase() === "crypto") grpCounts["加密"] = (grpCounts["加密"] || 0) + 1;
    }

    const apHoldsMap = new Map();
    const apHoldsArr = (state.autopilot && Array.isArray(state.autopilot.hold_plans)) ? state.autopilot.hold_plans : [];
    for (const hp of apHoldsArr) {
      if (hp && hp.secid) apHoldsMap.set(String(hp.secid), hp);
      if (hp && hp.code) apHoldsMap.set(String(hp.code), hp);
    }
    const monStateMap = new Map();
    const rawMonStates = state.monitor && state.monitor.states;
    if (Array.isArray(rawMonStates)) {
      for (const ms of rawMonStates) {
        if (ms && ms.secid) monStateMap.set(String(ms.secid), ms);
        if (ms && ms.code) monStateMap.set(String(ms.code), ms);
      }
    } else if (rawMonStates && typeof rawMonStates === "object") {
      for (const [k, ms] of Object.entries(rawMonStates)) {
        if (ms && typeof ms === "object") {
          monStateMap.set(String(ms.secid || k), ms);
          if (ms.code) monStateMap.set(String(ms.code), ms);
        }
      }
    }
    const isItemPinned = (w) => {
      if (w && typeof w.pinned === "boolean") return w.pinned;
      return Boolean(wg && wg._pinned && wg._pinned.has(String(w && w.secid)));
    };
    const watchMetaMap = new Map();
    for (const w of baseWatchlist) {
      const sid = String(w.secid || "");
      const cd = String(w.code || "");
      const hp = apHoldsMap.get(sid) || apHoldsMap.get(cd) || null;
      const ms = monStateMap.get(sid) || monStateMap.get(cd) || null;
      const chgVal = (w.change_pct != null && w.change_pct !== "" && Number.isFinite(Number(w.change_pct))) ? Number(w.change_pct) : null;
      const pxVal = Number(w.price || (hp && hp.current_price) || 0);
      const stopPx = hp ? Number(hp.stop_price || 0) : (ms ? Number(ms.stop_price || 0) : 0);
      let stopBuf = null;
      if (hp && hp.stop_buffer_pct != null && Number.isFinite(Number(hp.stop_buffer_pct))) {
        stopBuf = Number(hp.stop_buffer_pct);
      } else if (pxVal > 0 && stopPx > 0) {
        stopBuf = ((pxVal - stopPx) / pxVal) * 100;
      }
      let holdPnlPct = null;
      if (hp && hp.pnl_pct != null && Number.isFinite(Number(hp.pnl_pct))) {
        holdPnlPct = Number(hp.pnl_pct);
      } else if (hp && Number(hp.avg_cost || hp.cost_price) > 0 && pxVal > 0) {
        const cPx = Number(hp.avg_cost || hp.cost_price);
        holdPnlPct = ((pxVal - cPx) / cPx) * 100;
      }
      const msAct = String((ms && (ms.action || ms.last_action || ms.signal)) || "").toUpperCase();
      const isBuy = msAct === "BUY";
      const isSell = msAct === "SELL";
      const isAnomaly = (chgVal !== null && Math.abs(chgVal) >= 4.5) || Boolean(ms && (ms.near_stop || ms.alert_triggered));
      const badges = [];
      if (hp && stopBuf !== null && stopBuf <= 3.0) {
        badges.push({ cls: stopBuf <= 0 ? "is-danger" : "is-warn", text: stopBuf <= 0 ? `破止损${stopBuf.toFixed(1)}%` : `距止损${stopBuf.toFixed(1)}%` });
      }
      if (isSell) {
        badges.push({ cls: "is-sell", text: "▼ 卖点" });
      }
      if (hp) {
        badges.push({ cls: "is-hold", text: "持仓" });
      }
      if (isBuy) {
        badges.push({ cls: "is-buy", text: "▲ 买点" });
      }
      if (isAnomaly) {
        badges.push({ cls: "is-warn", text: "波动" });
      }
      let smartScore = 0;
      if (hp && stopBuf !== null && stopBuf <= 0) smartScore += 1200;
      else if (hp && stopBuf !== null && stopBuf < 2.5) smartScore += 950;
      if (isSell) smartScore += 780;
      if (isBuy) smartScore += 520;
      if (hp) smartScore += 320;
      if (isAnomaly) smartScore += 160;
      if (isItemPinned(w)) smartScore += 80;
      if (chgVal !== null) smartScore += Math.min(40, Math.abs(chgVal) * 3);
      watchMetaMap.set(sid, {
        badges: badges.slice(0, 2),
        smartScore,
        chgVal: chgVal !== null ? chgVal : -999,
        pinned: isItemPinned(w),
        hp,
        holdPnlPct,
        stopBuf,
      });
    }

    const visibleWatchlist = baseWatchlist.slice();
    if (!state.watchEditMode) {
      const _pCmp = (a, b) => ((watchMetaMap.get(String(a.secid || ""))?.pinned ? 0 : 1) - (watchMetaMap.get(String(b.secid || ""))?.pinned ? 0 : 1));
      if (activeWatchSort === "smart") {
        visibleWatchlist.sort((a, b) => _pCmp(a, b) || ((watchMetaMap.get(String(b.secid || ""))?.smartScore || 0) - (watchMetaMap.get(String(a.secid || ""))?.smartScore || 0)));
      } else if (activeWatchSort === "chg") {
        visibleWatchlist.sort((a, b) => _pCmp(a, b) || ((watchMetaMap.get(String(b.secid || ""))?.chgVal ?? -999) - (watchMetaMap.get(String(a.secid || ""))?.chgVal ?? -999)));
      } else {
        visibleWatchlist.sort((a, b) => _pCmp(a, b));
      }
    }

    const wlHtml = visibleWatchlist.map((w) => {
      const sid = String(w.secid || "");
      const cur = currencySym(w.region, sid);
      const dec = (w.asset_type === "otc_fund" || /^of\./i.test(String(sid || ""))) ? 4 : (/^crypto\./i.test(String(sid || "")) ? (Number(w.price) > 0 && Number(w.price) < 1 ? 4 : (Number(w.price) < 100 ? 3 : 2)) : (is3DecAsset(sid, w.asset_type) ? 3 : 2));
      const wmeta = watchMetaMap.get(sid) || { badges: [], pinned: false, hp: null, holdPnlPct: null, stopBuf: null };
      const wBadgesHtml = wmeta.badges.length
        ? `<span class="hz-wbadge-row">${wmeta.badges.map((bd) => `<span class="hz-wbadge ${bd.cls}">${escHtml(bd.text)}</span>`).join("")}</span>`
        : "";
      const pinIconHtml = (!state.watchEditMode && wmeta.pinned) ? `<span class="watch-pin-ic" aria-label="已置顶">${window.HaoziIcons ? window.HaoziIcons.svg("pin") : ""}</span>` : "";
      const holdInfoParts = [];
      if (wmeta.hp && wmeta.holdPnlPct !== null) {
        const pSign = wmeta.holdPnlPct >= 0 ? "+" : "";
        holdInfoParts.push(`<span class="watch-hold-pill ${wmeta.holdPnlPct >= 0 ? "up" : "down"}">浮盈 ${pSign}${wmeta.holdPnlPct.toFixed(1)}%</span>`);
      }
      if (wmeta.hp && wmeta.stopBuf !== null) {
        holdInfoParts.push(`<span class="watch-hold-pill ${wmeta.stopBuf <= 2.5 ? "warn" : ""}">止损距 ${wmeta.stopBuf.toFixed(1)}%</span>`);
      }
      const holdMetaHtml = holdInfoParts.length ? `<span class="watch-hold-meta">${holdInfoParts.join("")}</span>` : "";

      if (isGridLayout) {
        let topBadge = "";
        if (wmeta.badges[0]) {
          let bTxt = String(wmeta.badges[0].text || "");
          if (bTxt.includes("破止损") || bTxt.includes("破损")) bTxt = "破损";
          else if (bTxt.includes("距止损") || bTxt.includes("警戒")) bTxt = "距损";
          topBadge = `<div class="wgc-badge-row"><span class="hz-wbadge ${wmeta.badges[0].cls}">${escHtml(bTxt)}</span></div>`;
        }
        return `
          <div class="watch-grid-card" data-secid="${escHtml(sid)}" role="button" tabindex="0">
            <div class="wgc-top">
              <div class="wgc-name-wrap">${pinIconHtml}<span class="wgc-name">${escHtml(w.name)}</span></div>
              <button type="button" class="watch-isl-btn ${window.HaoziLiveIsland?.has?.(sid) ? "is-on" : ""}" data-isl-toggle="${escHtml(sid)}" aria-pressed="${window.HaoziLiveIsland?.has?.(sid) ? "true" : "false"}" aria-label="${window.HaoziLiveIsland?.has?.(sid) ? "移出灵动岛" : "加入灵动岛"}"><span class="watch-isl-dot" aria-hidden="true"></span></button>
            </div>
            ${topBadge}
            <div class="wgc-sub"><span class="mono">${escHtml(w.code)}</span><span>${escHtml(w.market_label || "")}</span></div>
            <div class="wgc-spark"><span class="spark-slot" data-spark-sid="${escHtml(sid)}" data-spark-wide="1">${miniSparkSVG(w.change_pct, w.spark, true, { loading: !isValidSparkData(w.spark) && _sparkInflightSet.has(sid) })}</span></div>
            <div class="wgc-foot">
              <span class="mono lr-px">${cur}${fmtPx(w.price, dec)}</span>
              <span class="mono lr-chg ${upDownCls(w.change_pct)}">${fmtPct(w.change_pct)}</span>
            </div>
            ${holdMetaHtml ? `<div class="wgc-hold">${holdMetaHtml}</div>` : ""}
          </div>
        `;
      }

      if (state.watchEditMode) {
        const curGrp = (wg && typeof wg.getGroup === "function") ? wg.getGroup(sid, w) : (w.group || "观察池");
        const grpOpts = ["持仓跟踪", "核心主线", "观察池"].map((g) => `<option value="${escHtml(g)}" ${g === curGrp ? "selected" : ""}>${escHtml(g)}</option>`).join("");
        return `
          <div class="list-row watch-edit-row" data-secid="${escHtml(sid)}">
            <div class="wer-top">
              <div class="lr-main">
                <div class="lr-title">${pinIconHtml}<span class="lr-name">${escHtml(w.name)}</span></div>
                <div class="lr-sub"><span class="mono">${escHtml(w.code)}</span><span>${escHtml(w.market_label || "")}</span></div>
              </div>
              <button type="button" class="watch-drag-handle" data-drag-sid="${escHtml(sid)}" aria-label="拖动排序 ${escHtml(w.name)}">☰</button>
            </div>
            <div class="watch-edit-ctrls">
              <select class="watch-grp-sel" data-grp-sid="${escHtml(sid)}" aria-label="分组">${grpOpts}</select>
              <button type="button" class="ios-btn sm watch-pin-btn ${wmeta.pinned ? "primary" : ""}" data-pin-sid="${escHtml(sid)}" title="置顶">${wmeta.pinned ? "已顶" : "置顶"}</button>
              <button type="button" class="del-btn" data-del="${escHtml(sid)}" aria-label="删除 ${escHtml(w.name)}">✕</button>
            </div>
          </div>
        `;
      }

      return `
        <div class="watch-swipe-wrap" data-secid="${escHtml(sid)}">
          <div class="watch-swipe-actions" aria-hidden="true" inert>
            <button type="button" class="ws-act-btn ws-act-pin" data-act-pin="${escHtml(sid)}">${wmeta.pinned ? "取消顶" : "置顶"}</button>
            <button type="button" class="ws-act-btn ws-act-grp" data-act-grp="${escHtml(sid)}">分组</button>
            <button type="button" class="ws-act-btn ws-act-del" data-act-del="${escHtml(sid)}">删除</button>
          </div>
          <div class="list-row watch-swipe-card" data-secid="${escHtml(sid)}" role="button" tabindex="0">
            <div class="lr-main">
              <div class="lr-title">${pinIconHtml}<span class="lr-name">${escHtml(w.name)}</span></div>
              <div class="lr-sub"><span class="mono">${escHtml(w.code)}</span><span>${escHtml(w.market_label || "")}</span></div>
            </div>
            <span class="spark-slot" data-spark-sid="${escHtml(sid)}">${miniSparkSVG(w.change_pct, w.spark, false, { loading: !isValidSparkData(w.spark) && _sparkInflightSet.has(sid) })}</span>
            <div class="lr-right">
              <div>
                <div class="mono lr-px">${cur}${fmtPx(w.price, dec)}</div>
                <div class="mono lr-chg lr-chg-pill ${upDownCls(w.change_pct)}">${fmtPct(w.change_pct)}</div>
              </div>
              <button type="button" class="watch-isl-btn ${window.HaoziLiveIsland?.has?.(sid) ? "is-on" : ""}" data-isl-toggle="${escHtml(sid)}" aria-pressed="${window.HaoziLiveIsland?.has?.(sid) ? "true" : "false"}" aria-label="${window.HaoziLiveIsland?.has?.(sid) ? "移出灵动岛" : "加入灵动岛"}"><span class="watch-isl-dot" aria-hidden="true"></span></button>
            </div>
            ${(() => { const _qw = (state.stockWeatherMap && state.stockWeatherMap[sid]) || deriveQuickWeather(w); const _wTag = _qw ? `<span class="v63-mini-w" data-wlevel="${escHtml(_qw.level || "cloudy")}">${escHtml(_qw.icon)} ${escHtml(_qw.short_label)}${(_qw.confirmed === false && _qw.transition_note) ? "·观察" : ""}</span>` : ""; const _allTags = `${wBadgesHtml || ""}${_wTag}${holdMetaHtml || ""}`; return _allTags ? `<div class="lr-tags-row">${_allTags}</div>` : ""; })()}
          </div>
        </div>
      `;
    }).join("") || (
      (state.watchlist || []).length > 0
        ? `<div class="empty-box"><div style="margin-bottom:10px">「${escHtml(activeWatchGrp)}」分组下暂无股票</div><button type="button" class="ios-btn sm primary" id="btnShowAllWatch">查看全部自选</button></div>`
        : `<div class="empty-box"><div style="margin-bottom:10px">还没有自选股，点击下方按钮添加关注的 A 股 / 港股 / 美股 / 加密货币</div><button type="button" class="ios-btn sm primary" id="btnEmptyAddWatch">+ 添加自选股</button></div>`
    );

    const watchErrBanner = state.watchError
      ? `<div class="well" style="margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--warn);font-size:12px"><span style="min-width:0">${escHtml(state.watchError)}</span><button type="button" class="ios-btn sm" id="btnRetryWatchInline">重试</button></div>`
      : "";
    sc.innerHTML = `
      <div class="seg" id="watchSubSeg" role="group" aria-label="行情与自选切换" style="margin-bottom:10px">
        <button type="button" class="seg-btn" data-qsub="detail">行情分析</button>
        <button type="button" class="seg-btn active" data-qsub="watch">我的自选 (${(state.watchlist || []).length})</button>
      </div>
      ${watchErrBanner}
      ${idxHtml ? `<div class="idx-strip">${idxHtml}</div>` : ""}
      <div class="gcard">
        <div class="watch-toolbar-top">
          <div class="watch-tb-title">自选 <span class="watch-tb-cnt">(${visibleWatchlist.length})</span></div>
          <div class="watch-tb-actions">
            ${(!state.watchEditMode && state.watchlist.length) ? `<button type="button" class="watch-tb-btn watch-isl-summary" id="btnWatchIslandSummary" aria-label="管理灵动岛盯盘股票"><span class="isl-ico" aria-hidden="true">◎</span><span>灵动岛</span></button>` : ""}
            ${(!state.watchEditMode && state.watchlist.length) ? `<button type="button" class="watch-tb-btn" id="btnWatchSortCycle" aria-label="切换自选排序">${activeWatchSort === "chg" ? "⇅ 涨跌" : (activeWatchSort === "smart" ? "⇅ 智能" : "⇅ 默认")}</button>` : ""}
            ${(!state.watchEditMode && state.watchlist.length) ? `<button type="button" class="watch-tb-btn ${lsGet("hz_wl_spark_on", "1") !== "0" ? "is-spark-active" : ""}" id="btnWatchSparkToggle" aria-pressed="${lsGet("hz_wl_spark_on", "1") !== "0" ? "true" : "false"}" aria-label="显示或隐藏自选日内分时">${lsGet("hz_wl_spark_on", "1") !== "0" ? "分时✓" : "分时"}</button><button type="button" class="watch-tb-btn is-icon" id="btnWatchLayout" aria-label="${savedLayout === "grid" ? "切换为列表视图" : "切换为矩阵视图"}">${savedLayout === "grid" ? "☰" : "⊞"}</button>` : ""}
            <button type="button" class="watch-tb-btn" id="btnAddWatch">+ 添加</button>
            ${state.watchlist.length ? `<button type="button" class="watch-tb-btn ${state.watchEditMode ? "primary" : ""}" id="btnEditWatch">${state.watchEditMode ? "完成" : "编辑"}</button>` : ""}
          </div>
        </div>
        ${state.watchEditMode ? `<div class="watch-edit-hint">拖动右侧手柄排序，点击完成自动保存</div>` : ""}
        <div class="chip-row" id="watchGrpBar" role="group" aria-label="自选股分组筛选">
          ${defaultGrps.map((g) => `<button type="button" class="chip ${activeWatchGrp === g ? "active" : ""}" data-wgrp="${escHtml(g)}" aria-pressed="${activeWatchGrp === g ? "true" : "false"}">${escHtml(g)}<span class="watch-grp-cnt">${grpCounts[g] || 0}</span></button>`).join("")}
        </div>
        <div id="watchListBox" class="${isGridLayout ? "watch-grid-2col" : "watch-list-box"}${lsGet("hz_wl_spark_on", "1") === "0" ? " is-spark-off" : ""}">${wlHtml}</div>
      </div>
    `;

    const persistWatchGroupsMirror = () => {
      if (!wg) return;
      const payload = {
        groups: wg._map ? Object.fromEntries(wg._map.entries()) : {},
        pinned: wg._pinned ? Array.from(wg._pinned.values()) : [],
      };
      lsSet("hz_watch_groups", JSON.stringify(payload));
      if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        window.HaoziNative.storageSet("watch_groups", JSON.stringify(payload)).catch(() => {});
      }
    };

    const commitReorderToServer = async (nextFullList, extraPayload, errMsg) => {
      const prevSnapshot = (state.watchlist || []).slice();
      const myWatchSeq = ++state.watchlistSeq;
      state.watchlist = nextFullList.map((it, idx) => Object.assign({}, it, { sort_order: idx }));
      if (wg && typeof wg.syncFromWatchlist === "function") wg.syncFromWatchlist(state.watchlist);
      persistWatchGroupsMirror();
      try {
        const payload = Object.assign({
          order: state.watchlist.map((x) => x.secid),
          items: state.watchlist.map((x, idx) => ({
            secid: x.secid,
            pinned: Boolean(x.pinned),
            group: x.group || "观察池",
            sort_order: idx,
          })),
        }, extraPayload || {});
        const r = await api("/api/watchlist/reorder", { method: "POST", body: JSON.stringify(payload) });
        if (!r || !r.ok) throw new Error((r && r.error) || "排序保存失败");
        if (myWatchSeq === state.watchlistSeq && Array.isArray(r.watchlist)) {
          state.watchlist = mergeWatchlistSparks(r.watchlist);
          try { window.HaoziEventBus?.emit?.("watchlist:changed", { source: "ios_app_reorder", action: "reorder", preserveData: true, count: state.watchlist.length }); } catch (_) {}
          if (wg && typeof wg.syncFromWatchlist === "function") wg.syncFromWatchlist(state.watchlist);
          persistWatchGroupsMirror();
        }
        return true;
      } catch (_) {
        if (myWatchSeq === state.watchlistSeq) {
          state.watchlist = prevSnapshot;
          if (wg && typeof wg.syncFromWatchlist === "function") wg.syncFromWatchlist(state.watchlist);
          persistWatchGroupsMirror();
          if (isWatchView()) renderBody();
        }
        showToast(errMsg || "保存失败，已回滚");
        return false;
      }
    };

    const handleTogglePin = async (sid) => {
      const target = (state.watchlist || []).find((x) => x && x.secid === sid);
      if (!target) return;
      const nextPinned = !isItemPinned(target);
      const updated = state.watchlist.map((x) => x.secid === sid ? Object.assign({}, x, { pinned: nextPinned }) : x);
      const pinnedPart = updated.filter((x) => Boolean(x.pinned));
      const unpinnedPart = updated.filter((x) => !x.pinned);
      const nextFull = [...pinnedPart, ...unpinnedPart];
      Native.haptic("light");
      const ok = await commitReorderToServer(nextFull, { secid: sid, pinned: nextPinned }, "置顶同步失败，已恢复");
      if (ok && isWatchView()) {
        showToast(nextPinned ? `已置顶 ${target.name}` : `已取消置顶 ${target.name}`);
        renderBody();
      }
    };

    const handleChangeGroup = async (sid, nextGrp) => {
      const cleanGrp = String(nextGrp || "观察池").trim().slice(0, 24) || "观察池";
      const target = (state.watchlist || []).find((x) => x && x.secid === sid);
      if (!target) return;
      const nextFull = state.watchlist.map((x) => x.secid === sid ? Object.assign({}, x, { group: cleanGrp }) : x);
      Native.haptic("light");
      const ok = await commitReorderToServer(nextFull, { secid: sid, group: cleanGrp }, "分组保存失败，已恢复");
      if (ok) {
        showToast(`已移至「${cleanGrp}」`);
        if (isWatchView()) renderBody();
      }
    };

    const handleDeleteWithUndo = (delSid) => {
      if (!delSid || state.watchMutatingSecids.has(delSid)) return;
      flushPendingWatchDelete();
      const idx = (state.watchlist || []).findIndex((x) => x && x.secid === delSid);
      if (idx < 0) return;
      const removedItem = state.watchlist[idx];
      const prevOrderIds = state.watchlist.map((x) => x.secid);
      ++state.watchlistSeq;
      state.watchlist = state.watchlist.filter((x) => x.secid !== delSid);
      Native.haptic("medium");
      if (isWatchView()) renderBody();

      let committed = false;
      let undone = false;
      let commitPromise = null;
      const commitDelete = () => {
        if (committed || undone) return commitPromise || Promise.resolve();
        committed = true;
        state.watchMutatingSecids.add(delSid);
        const myWatchSeq = ++state.watchlistSeq;
        commitPromise = (async () => {
          try {
            const r = await api("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "remove", secid: delSid }) });
            if (!undone && myWatchSeq === state.watchlistSeq && r && Array.isArray(r.watchlist)) {
              state.watchlist = mergeWatchlistSparks(r.watchlist);
            }
            if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
            try { window.HaoziEventBus?.emit?.("watchlist:changed", { source: "ios_app_remove", secid: delSid, count: state.watchlist.length }); } catch (_) {}
          } catch (_) {
            if (!undone && !state.watchlist.some((x) => x.secid === delSid)) {
              state.watchlist.splice(Math.min(idx, state.watchlist.length), 0, removedItem);
              ++state.watchlistSeq;
              if (isWatchView()) renderBody();
              showToast("删除失败，已恢复");
            }
          } finally {
            state.watchMutatingSecids.delete(delSid);
          }
        })();
        return commitPromise;
      };

      const timer = setTimeout(() => {
        if (_pendingWatchUndo && _pendingWatchUndo.sid === delSid) {
          _pendingWatchUndo = null;
          commitDelete();
        }
      }, 4000);

      _pendingWatchUndo = { sid: delSid, timer, commit: commitDelete };
      showUndoToast(`已移除 ${removedItem.name}`, () => {
        undone = true;
        if (_pendingWatchUndo && _pendingWatchUndo.sid === delSid) {
          clearTimeout(_pendingWatchUndo.timer);
          _pendingWatchUndo = null;
        }
        if (!state.watchlist.some((x) => x.secid === delSid)) {
          const restored = state.watchlist.slice();
          restored.splice(Math.min(idx, restored.length), 0, removedItem);
          ++state.watchlistSeq;
          state.watchlist = restored;
          Native.haptic("light");
          if (isWatchView()) renderBody();
          showToast(`已撤销移除 ${removedItem.name}`);
        }
        if (committed) {
          const undoSeq = ++state.watchlistSeq;
          (async () => {
            try {
              if (commitPromise) await commitPromise;
              await api("/api/watchlist", {
                method: "POST",
                body: JSON.stringify({ action: "add", secid: delSid, name: removedItem.name, group: removedItem.group, pinned: removedItem.pinned }),
              });
              const r = await api("/api/watchlist/reorder", { method: "POST", body: JSON.stringify({ order: prevOrderIds }) });
              if (undoSeq === state.watchlistSeq && r && Array.isArray(r.watchlist)) {
                state.watchlist = mergeWatchlistSparks(r.watchlist, { allowSecid: delSid });
                if (isWatchView()) renderBody();
              }
            } catch (_) {}
          })();
        }
      }, 4000);
    };

    const openGroupPickerSheet = (sid) => {
      const target = (state.watchlist || []).find((x) => x && x.secid === sid);
      if (!target) return;
      const curGrp = (wg && typeof wg.getGroup === "function") ? wg.getGroup(sid, target) : (target.group || "观察池");
      const opts = ["持仓跟踪", "核心主线", "观察池"];
      openSheet(`移动分组 · ${target.name}`, `
        <div style="display:flex;flex-direction:column;gap:8px;padding:4px 0">
          ${opts.map((g) => `<button type="button" class="ios-btn ${g === curGrp ? "primary" : ""}" data-pick-grp="${escHtml(g)}" style="justify-content:space-between"><span>${escHtml(g)}</span><span>${g === curGrp ? "当前" : ""}</span></button>`).join("")}
        </div>
      `);
      document.querySelectorAll("[data-pick-grp]").forEach((b) => {
        b.onclick = () => {
          const chosen = b.dataset.pickGrp || "观察池";
          closeSheet();
          handleChangeGroup(sid, chosen);
        };
      });
    };

    const watchIslSumBtn = document.getElementById("btnWatchIslandSummary");
    if (watchIslSumBtn) {
      watchIslSumBtn.onclick = () => { Native.haptic("light"); window.HaoziLiveIsland?.openControlSheet?.(); };
    }
    sc.querySelectorAll(".watch-isl-btn[data-isl-toggle]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const sid = btn.dataset.islToggle;
        if (sid) window.HaoziLiveIsland?.toggle?.(sid);
      };
    });
    window.HaoziLiveIsland?.syncAllBadges?.();
    const sortCycleBtn = document.getElementById("btnWatchSortCycle");
    if (sortCycleBtn) {
      sortCycleBtn.onclick = () => {
        const order = ["manual", "smart", "chg"];
        const idx = order.indexOf(activeWatchSort);
        const nextSort = order[(idx + 1) % order.length];
        lsSet("hz_watch_sort_mode", nextSort);
        Native.haptic("light");
        const labels = { manual: "默认顺序", smart: "智能排序", chg: "涨跌幅排序" };
        showToast(`已切换为${labels[nextSort] || "默认顺序"}`);
        renderBody();
      };
    }
    sc.querySelectorAll("#watchGrpBar [data-wgrp]").forEach((btn) => {
      btn.onclick = () => {
        const chosen = btn.dataset.wgrp || "全部";
        lsSet("haozi_v1010_active_group", chosen);
        if (window.__v1020SyncManagedPrefs) window.__v1020SyncManagedPrefs();
        Native.haptic("light");
        renderBody();
      };
    });
    const sparkToggleBtn = document.getElementById("btnWatchSparkToggle");
    if (sparkToggleBtn) {
      sparkToggleBtn.onclick = () => {
        const nextOn = lsGet("hz_wl_spark_on", "1") === "0";
        lsSet("hz_wl_spark_on", nextOn ? "1" : "0");
        Native.haptic("selection");
        showToast(nextOn ? "已显示自选日内分时" : "已隐藏自选日内分时");
        renderBody();
      };
    }
    const layoutBtn = document.getElementById("btnWatchLayout");
    if (layoutBtn) {
      layoutBtn.onclick = () => {
        const nextL = savedLayout === "grid" ? "list" : "grid";
        lsSet("hz_watch_layout", nextL);
        if (window.__v1020SyncManagedPrefs) window.__v1020SyncManagedPrefs();
        Native.haptic("selection");
        renderBody();
      };
    }
    const showAllWatchBtn = document.getElementById("btnShowAllWatch");
    if (showAllWatchBtn) {
      showAllWatchBtn.onclick = () => {
        lsSet("haozi_v1010_active_group", "全部");
        if (window.__v1020SyncManagedPrefs) window.__v1020SyncManagedPrefs();
        Native.haptic("light");
        renderBody();
      };
    }
    const emptyAddWatchBtn = document.getElementById("btnEmptyAddWatch");
    if (emptyAddWatchBtn) emptyAddWatchBtn.onclick = openSearchSheet;
    sc.querySelectorAll(".idx-pill").forEach((el) => { el.onclick = () => openStockInQuote(el.dataset.secid); });
    const retryInline = document.getElementById("btnRetryWatchInline");
    if (retryInline) retryInline.onclick = () => loadBootstrap(true);

    // Swipe-left action tray (list non-edit mode, v18.5.0: zero bleed-through + multi-touch guard + click suppression)
    let suppressNextClickTs = 0;
    let openSwipeWrap = null;
    const setSwipeTrayA11y = (wrapEl, isOpen) => {
      if (!wrapEl) return;
      const tray = wrapEl.querySelector(".watch-swipe-actions");
      if (!tray) return;
      tray.setAttribute("aria-hidden", isOpen ? "false" : "true");
      if (isOpen) {
        tray.removeAttribute("inert");
        tray.inert = false;
      } else {
        tray.setAttribute("inert", "");
        tray.inert = true;
      }
    };
    const resetSwipeVisual = (wrapEl) => {
      if (!wrapEl) return;
      const card = wrapEl.querySelector(".watch-swipe-card");
      if (card) {
        card.style.transition = "";
        card.style.transform = "";
      }
      wrapEl.classList.remove("is-swiping", "watch-swipe-open");
      wrapEl.style.removeProperty("--swipe-p");
      wrapEl.style.removeProperty("--swipe-reveal");
      setSwipeTrayA11y(wrapEl, false);
    };
    const closeOpenSwipe = () => {
      if (openSwipeWrap) {
        resetSwipeVisual(openSwipeWrap);
        openSwipeWrap = null;
      }
    };
    if (!state.watchEditMode && !isGridLayout) {
      const MAX_SWIPE = 168;
      sc.querySelectorAll(".watch-swipe-wrap").forEach((wrap) => {
        const card = wrap.querySelector(".watch-swipe-card");
        if (!card) return;
        let sx = 0, sy = 0, swiping = false, lockedScroll = false, curDx = 0, startOpen = false;
        const abortSwipeToRest = () => {
          if (!swiping) return;
          swiping = false;
          suppressNextClickTs = Date.now() + 320;
          resetSwipeVisual(wrap);
          if (openSwipeWrap === wrap) openSwipeWrap = null;
        };
        card.addEventListener("touchstart", (e) => {
          if (e.target && e.target.closest && e.target.closest(".watch-isl-btn")) return;
          if (e.touches.length !== 1) {
            abortSwipeToRest();
            return;
          }
          const listBoxEl = document.getElementById("watchListBox");
          if (listBoxEl && listBoxEl.classList.contains("is-reordering")) return;
          sx = e.touches[0].clientX;
          sy = e.touches[0].clientY;
          swiping = false;
          lockedScroll = false;
          startOpen = wrap.classList.contains("watch-swipe-open");
          curDx = startOpen ? -MAX_SWIPE : 0;
          if (openSwipeWrap && openSwipeWrap !== wrap) closeOpenSwipe();
        }, { passive: true });
        card.addEventListener("touchmove", (e) => {
          if (e.touches.length !== 1) {
            abortSwipeToRest();
            return;
          }
          const listBoxEl = document.getElementById("watchListBox");
          if (listBoxEl && listBoxEl.classList.contains("is-reordering")) { abortSwipeToRest(); return; }
          const dx = e.touches[0].clientX - sx;
          const dy = e.touches[0].clientY - sy;
          if (!swiping && !lockedScroll) {
            if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) { lockedScroll = true; return; }
            if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.35) {
              swiping = true;
              card.style.transition = "none";
              wrap.classList.add("is-swiping");
            }
          }
          if (swiping) {
            if (e.cancelable) e.preventDefault();
            const base = startOpen ? -MAX_SWIPE : 0;
            curDx = Math.max(-MAX_SWIPE - 16, Math.min(0, base + dx));
            const revealPx = Math.max(0, Math.min(MAX_SWIPE, Math.round(Math.abs(curDx))));
            const progress = Math.max(0, Math.min(1, revealPx / MAX_SWIPE));
            wrap.style.setProperty("--swipe-p", progress.toFixed(3));
            wrap.style.setProperty("--swipe-reveal", `${revealPx}px`);
            card.style.transform = `translate3d(${curDx}px, 0, 0)`;
          }
        }, { passive: false });
        const endSwipe = () => {
          if (!swiping) return;
          swiping = false;
          suppressNextClickTs = Date.now() + 320;
          wrap.classList.remove("is-swiping");
          card.style.transition = "";
          if (curDx <= -68) {
            card.style.transform = `translate3d(-${MAX_SWIPE}px, 0, 0)`;
            wrap.classList.add("watch-swipe-open");
            wrap.style.setProperty("--swipe-p", "1");
            wrap.style.setProperty("--swipe-reveal", `${MAX_SWIPE}px`);
            setSwipeTrayA11y(wrap, true);
            openSwipeWrap = wrap;
            Native.haptic("light");
          } else {
            resetSwipeVisual(wrap);
            if (openSwipeWrap === wrap) openSwipeWrap = null;
          }
        };
        card.addEventListener("touchend", endSwipe, { passive: true });
        card.addEventListener("touchcancel", abortSwipeToRest, { passive: true });
      });
      sc.querySelectorAll("[data-act-pin]").forEach((btn) => {
        btn.onclick = (e) => { e.stopPropagation(); closeOpenSwipe(); handleTogglePin(btn.dataset.actPin); };
      });
      sc.querySelectorAll("[data-act-grp]").forEach((btn) => {
        btn.onclick = (e) => { e.stopPropagation(); closeOpenSwipe(); openGroupPickerSheet(btn.dataset.actGrp); };
      });
      sc.querySelectorAll("[data-act-del]").forEach((btn) => {
        btn.onclick = (e) => { e.stopPropagation(); closeOpenSwipe(); handleDeleteWithUndo(btn.dataset.actDel); };
      });
    }

    // Dual-path Native-feel Drag Reorder (edit-mode handle instant drag OR normal-mode 260ms long-press)
    const listBox = document.getElementById("watchListBox");
    const scrollEl = document.getElementById("iosScroll");
    if (listBox && !isGridLayout && visibleWatchlist.length >= 2) {
      const itemSel = state.watchEditMode ? ".watch-edit-row" : ".watch-swipe-wrap";
      let dragActive = false;
      let dragEl = null;
      let dragPinned = false;
      let dragStartY = 0;
      let dragLastClientY = 0;
      let lpTimer = null;
      let autoScrollRaf = 0;
      let initialVisibleIds = [];
      const isRowPinned = (el) => {
        if (!el || !el.dataset || !el.dataset.secid) return false;
        const hit = (state.watchlist || []).find((x) => x && x.secid === el.dataset.secid);
        return Boolean(hit && hit.pinned);
      };

      const stopAutoScroll = () => {
        if (autoScrollRaf) { cancelAnimationFrame(autoScrollRaf); autoScrollRaf = 0; }
      };

      const finishDrag = (commit) => {
        if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
        stopAutoScroll();
        if (!dragActive) return;
        dragActive = false;
        const movedEl = dragEl;
        dragEl = null;
        if (movedEl) {
          movedEl.classList.remove("watch-dragging");
          movedEl.style.transform = "";
          movedEl.style.zIndex = "";
        }
        listBox.classList.remove("is-reordering");
        if (scrollEl) {
          scrollEl.style.overflowY = "";
          scrollEl.style.touchAction = "";
        }
        suppressNextClickTs = Date.now() + 350;
        const newVisibleIds = Array.from(listBox.querySelectorAll(`:scope > ${itemSel}`)).map((el) => el.dataset.secid).filter(Boolean);
        const changed = newVisibleIds.length === initialVisibleIds.length && newVisibleIds.some((id, i) => id !== initialVisibleIds[i]);
        if (!commit) {
          if (changed && isWatchView()) renderBody();
          return;
        }
        if (!changed) return;

        // Safe group-subsequence backfill into full state.watchlist (v18.5.0: smooth smart/chg -> manual baseline)
        const fullList = (state.watchlist || []).slice();
        const bySid = new Map(fullList.map((w) => [w.secid, w]));
        const visibleSet = new Set(newVisibleIds);
        let nextFull;
        if (activeWatchSort !== "manual") {
          const orderedVisible = newVisibleIds.map((id) => bySid.get(id)).filter(Boolean);
          const hiddenRest = fullList.filter((w) => w && !visibleSet.has(w.secid));
          const combined = orderedVisible.concat(hiddenRest);
          nextFull = combined.filter((w) => Boolean(w.pinned)).concat(combined.filter((w) => !w.pinned));
          lsSet("hz_watch_sort_mode", "manual");
        } else {
          const slotIndices = [];
          for (let i = 0; i < fullList.length; i++) {
            if (visibleSet.has(fullList[i].secid)) slotIndices.push(i);
          }
          nextFull = fullList.slice();
          if (slotIndices.length === newVisibleIds.length) {
            for (let k = 0; k < slotIndices.length; k++) {
              const itemObj = bySid.get(newVisibleIds[k]);
              if (itemObj) nextFull[slotIndices[k]] = itemObj;
            }
          }
        }
        Native.haptic("medium");
        commitReorderToServer(nextFull, null, "排序保存失败，已恢复原顺序").then((ok) => {
          if (ok && isWatchView()) renderBody();
        });
      };

      const checkSwapAt = (clientY) => {
        if (!dragActive || !dragEl) return;
        const siblings = Array.from(listBox.querySelectorAll(`:scope > ${itemSel}`));
        const curIdx = siblings.indexOf(dragEl);
        if (curIdx < 0) return;
        for (let i = 0; i < siblings.length; i++) {
          if (i === curIdx) continue;
          const sib = siblings[i];
          if (isRowPinned(sib) !== dragPinned) continue;
          const rect = sib.getBoundingClientRect();
          const mid = rect.top + rect.height / 2;
          if (i < curIdx && clientY < mid) {
            listBox.insertBefore(dragEl, sib);
            dragStartY = clientY;
            dragEl.style.transform = "translate3d(0, 0, 0) scale(1.015)";
            Native.haptic("light");
            break;
          } else if (i > curIdx && clientY > mid) {
            listBox.insertBefore(dragEl, sib.nextSibling);
            dragStartY = clientY;
            dragEl.style.transform = "translate3d(0, 0, 0) scale(1.015)";
            Native.haptic("light");
            break;
          }
        }
      };

      const runEdgeAutoScroll = () => {
        if (!dragActive || !scrollEl) { stopAutoScroll(); return; }
        const scRect = scrollEl.getBoundingClientRect();
        const edgeZone = 64;
        let speed = 0;
        if (dragLastClientY < scRect.top + edgeZone) {
          speed = -Math.max(3, Math.round(((scRect.top + edgeZone - dragLastClientY) / edgeZone) * 14));
        } else if (dragLastClientY > scRect.bottom - edgeZone) {
          speed = Math.max(3, Math.round(((dragLastClientY - (scRect.bottom - edgeZone)) / edgeZone) * 14));
        }
        if (speed !== 0) {
          const prevTop = scrollEl.scrollTop;
          scrollEl.scrollTop += speed;
          if (scrollEl.scrollTop !== prevTop) {
            checkSwapAt(dragLastClientY);
          }
        }
        autoScrollRaf = requestAnimationFrame(runEdgeAutoScroll);
      };

      const activateDrag = (targetRow, clientY) => {
        if (dragActive || !targetRow) return;
        closeOpenSwipe();
        dragActive = true;
        dragEl = targetRow;
        dragPinned = isRowPinned(targetRow);
        dragStartY = clientY;
        dragLastClientY = clientY;
        initialVisibleIds = Array.from(listBox.querySelectorAll(`:scope > ${itemSel}`)).map((el) => el.dataset.secid).filter(Boolean);
        listBox.classList.add("is-reordering");
        dragEl.classList.add("watch-dragging");
        dragEl.style.zIndex = "30";
        if (scrollEl) {
          scrollEl.style.overflowY = "hidden";
          scrollEl.style.touchAction = "none";
        }
        Native.haptic("medium");
        autoScrollRaf = requestAnimationFrame(runEdgeAutoScroll);
      };

      let touchStartX = 0, touchStartY = 0;
      const onTouchStart = (e) => {
        if (e.touches.length > 1) {
          if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
          finishDrag(false);
          return;
        }
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        touchStartX = t.clientX;
        touchStartY = t.clientY;
        const handle = e.target && e.target.closest ? e.target.closest(".watch-drag-handle") : null;
        const row = e.target && e.target.closest ? e.target.closest(itemSel) : null;
        if (!row) return;
        if (state.watchEditMode) {
          if (!handle) return;
          if (e.cancelable) e.preventDefault();
          activateDrag(row, t.clientY);
        } else {
          if (e.target && e.target.closest && e.target.closest(".ws-act-btn, .del-btn, .watch-grp-sel, .watch-pin-btn, .watch-isl-btn")) return;
          if (lpTimer) clearTimeout(lpTimer);
          lpTimer = setTimeout(() => {
            lpTimer = null;
            activateDrag(row, touchStartY);
          }, 260);
        }
      };

      const onTouchMove = (e) => {
        if (e.touches.length > 1) {
          if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
          finishDrag(false);
          return;
        }
        if (e.touches.length !== 1) return;
        const t = e.touches[0];
        if (!dragActive) {
          if (lpTimer && (Math.abs(t.clientY - touchStartY) > 8 || Math.abs(t.clientX - touchStartX) > 8)) {
            clearTimeout(lpTimer);
            lpTimer = null;
          }
          return;
        }
        if (e.cancelable) e.preventDefault();
        dragLastClientY = t.clientY;
        const dy = t.clientY - dragStartY;
        if (dragEl) dragEl.style.transform = `translate3d(0, ${dy}px, 0) scale(1.015)`;
        checkSwapAt(t.clientY);
      };

      const onWindowEnd = () => finishDrag(true);
      const onWindowCancel = () => finishDrag(false);
      const onVisChange = () => { if (document.hidden) finishDrag(false); };

      listBox.addEventListener("touchstart", onTouchStart, { passive: false });
      listBox.addEventListener("touchmove", onTouchMove, { passive: false });
      window.addEventListener("touchend", onWindowEnd, { passive: true });
      window.addEventListener("touchcancel", onWindowCancel, { passive: true });
      window.addEventListener("blur", onWindowCancel);
      document.addEventListener("visibilitychange", onVisChange);

      _watchDragCleanup = () => {
        finishDrag(false);
        listBox.removeEventListener("touchstart", onTouchStart);
        listBox.removeEventListener("touchmove", onTouchMove);
        window.removeEventListener("touchend", onWindowEnd);
        window.removeEventListener("touchcancel", onWindowCancel);
        window.removeEventListener("blur", onWindowCancel);
        document.removeEventListener("visibilitychange", onVisChange);
      };
    }

    sc.querySelectorAll(".list-row, .watch-grid-card").forEach((el) => {
      el.onclick = (e) => {
        if (Date.now() < suppressNextClickTs) return;
        if (openSwipeWrap) { closeOpenSwipe(); return; }
        if (state.watchEditMode || closestFromEvent(e, ".del-btn, .watch-grp-sel, .watch-pin-btn, .watch-drag-handle, .ws-act-btn, .watch-isl-btn")) return;
        openStockInQuote(el.dataset.secid);
      };
    });

    sc.querySelectorAll(".watch-grp-sel").forEach((sel) => {
      sel.onchange = (e) => {
        e.stopPropagation();
        const sid = sel.dataset.grpSid;
        if (sid) handleChangeGroup(sid, sel.value);
      };
    });
    sc.querySelectorAll(".watch-pin-btn").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const sid = btn.dataset.pinSid;
        if (sid) handleTogglePin(sid);
      };
    });
    sc.querySelectorAll(".del-btn").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const delSid = btn.dataset.del;
        if (delSid) handleDeleteWithUndo(delSid);
      };
    });
    sc.querySelectorAll("#watchSubSeg .seg-btn").forEach((b) => {
      b.onclick = () => { Native.haptic("selection"); setQuoteSubTab(b.dataset.qsub || "detail"); };
    });
    document.getElementById("btnAddWatch").onclick = () => openSearchSheet({ mode: "add_watch" });
    const editBtn = document.getElementById("btnEditWatch");
    if (editBtn) editBtn.onclick = () => { state.watchEditMode = !state.watchEditMode; Native.haptic("light"); renderBody(); };
  }

  /* ---------- TAB 2: QUOTE ---------- */
  function fmtCapYi(val, cur) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return "--";
    const sym = cur || "¥";
    if (n >= 10000) return `${sym}${(n / 10000).toFixed(2)}万亿`;
    return `${sym}${n >= 100 ? n.toFixed(1) : n.toFixed(2)}亿`;
  }

  function fmtPeTtm(val) {
    if (val === null || val === undefined || val === "") return "--";
    const n = Number(val);
    if (!Number.isFinite(n) || n === 0) return "--";
    if (n < 0) return "亏损";
    return n.toFixed(1);
  }

  function updateFundamentalsBar() {
    window.HaoziSmartUx?.updateFundBarDom?.(state, { currencySym, fmtCapYi, fmtPeTtm, escHtml });
  }

  function buildProfileTagsHtml() {
    const pr = state.profile;
    if (!pr) {
      if (/^crypto\./i.test(state.secid || "")) {
        const sec = (state.analysis && state.analysis.meta && state.analysis.meta.sector) || (state.analysis && state.analysis.quote && state.analysis.quote.sector) || "";
        return `<span class="badge neutral">7×24 全天候</span><span class="badge neutral">USDT 现货</span>${sec ? `<span class="badge neutral">${escHtml(sec)}</span>` : ""}`;
      }
      return "";
    }
    const chipsHtml = "";
    const rawBiz = String(pr.summary || "").replace(/\s+/g, " ").trim();
    const biz = (!rawBiz || /^(-+|—+|暂无|无|N\/A)$/i.test(rawBiz)) ? "" : rawBiz;
    const isLong = biz.length > 78;
    const bizHtml = biz
      ? `<div class="v61-ios-biz${isLong ? " is-expandable" : ""}" data-v62-biz="1" data-expanded="0">
          <div class="v61-ios-biz-hd">
            <span class="v61-ios-biz-k">公司主营业务</span>
            ${isLong ? `<span class="v61-ios-biz-toggle" data-v62-biz-tgl="1">展开全文 ▾</span>` : ""}
          </div>
          <span class="v61-ios-biz-v" data-v62-biz-short="1">${escHtml(isLong ? biz.slice(0, 78) + "…" : biz)}</span>
          ${isLong ? `<span class="v61-ios-biz-v" data-v62-biz-full="1" hidden>${escHtml(biz)}</span>` : ""}
        </div>`
      : "";
    return chipsHtml + bizHtml;
  }

  function bindProfileBizToggle(el) {
    if (!el || el.dataset.bizBound === "1") return;
    el.dataset.bizBound = "1";
    el.addEventListener("click", (e) => {
      const card = e.target && e.target.closest ? e.target.closest('[data-v62-biz="1"].is-expandable') : null;
      if (!card) return;
      const expanded = card.dataset.expanded === "1";
      card.dataset.expanded = expanded ? "0" : "1";
      const sEl = card.querySelector("[data-v62-biz-short]");
      const fEl = card.querySelector("[data-v62-biz-full]");
      const tEl = card.querySelector("[data-v62-biz-tgl]");
      if (sEl) sEl.hidden = !expanded;
      if (fEl) fEl.hidden = expanded;
      if (tEl) tEl.textContent = expanded ? "展开全文 ▾" : "收起 ▴";
    });
  }

  function updateProfileTags() {
    const el = document.getElementById("heroProfileTags");
    if (el) {
      el.innerHTML = buildProfileTagsHtml();
      bindProfileBizToggle(el);
    }
  }

  function renderQuoteTab(sc) {
    const _existingChartBox = (state.analysis && state.chartInst && !state.chartInst.isDisposed() && state.lastChartSecid === state.secid) ? sc.querySelector("#mainChartBox") : null;
    const _preserveChartBox = (_existingChartBox && state.chartInst.getDom() === _existingChartBox) ? _existingChartBox : null;
    if (!_preserveChartBox) disposeMainChart();
    if (state.stockError && !state.analysis) {
      try { window.HaoziAltitudeGauge?.destroy?.(); } catch (_) {}
      window.HaoziPlainUx?.hideIosStickyQuote?.();
      sc.innerHTML = `<div class="seg" id="quoteSubSeg" style="margin-bottom:10px"><button type="button" class="seg-btn active" data-qsub="detail">行情分析</button><button type="button" class="seg-btn" data-qsub="watch">我的自选</button></div><div class="gcard ios-v25-quote-err"><div class="ios-v25-qerr-row"><span class="ios-v25-qerr-msg">行情暂时无法获取</span><button type="button" class="ios-btn sm primary" id="btnRetryStock">重试</button></div><details class="ios-v25-qerr-det"><summary>查看详情</summary><div class="ios-v25-qerr-raw">${escHtml(state.stockError)}</div></details></div>`;
      sc.querySelectorAll("#quoteSubSeg .seg-btn").forEach((b) => { b.onclick = () => setQuoteSubTab(b.dataset.qsub || "detail"); });
      document.getElementById("btnRetryStock").onclick = () => loadStock(state.secid, { forceRefresh: true, fullReload: true });
      return;
    }
    if (!state.analysis) {
      try { window.HaoziAltitudeGauge?.destroy?.(); } catch (_) {}
      window.HaoziPlainUx?.hideIosStickyQuote?.();
      sc.innerHTML = `<div class="seg" id="quoteSubSeg" style="margin-bottom:10px"><button type="button" class="seg-btn active" data-qsub="detail">行情分析</button><button type="button" class="seg-btn" data-qsub="watch">我的自选</button></div><div class="gcard"><div class="skel" style="width:45%;height:34px"></div><div class="skel" style="width:100%;height:260px;margin-top:14px"></div></div>`;
      sc.querySelectorAll("#quoteSubSeg .seg-btn").forEach((b) => { b.onclick = () => setQuoteSubTab(b.dataset.qsub || "detail"); });
      return;
    }

    const a = state.analysis;
    const q = a.quote || {};
    const m = a.metrics || {};
    const l = a.latest || {};
    const meta = a.meta || {};
    const f = state.fundamentals || {};
    const cur = currencySym(meta.region || q.currency, state.secid);
    const dec = resolvePriceDecimals(meta, q.price, state.secid);
    const sp = splitPrice(q.price, dec);
    const chg = (q.change_pct != null && q.change_pct !== "" && Number.isFinite(Number(q.change_pct))) ? Number(q.change_pct) : null;
    const inWatch = state.watchlist.some((w) => w.secid === state.secid);

    const baseStopPx = l.stop_price || (l.pre_levels && l.pre_levels.stop_ref) || 0;
    const radarActive = state.radarStMult != null && Number.isFinite(Number(state.radarStMult));
    const radarStopVal = radarActive
      ? (Number(l.radar_stop_price) || (a.radar_st_mult ? Number(baseStopPx) : 0) || (state.radarContext && Number(state.radarContext.stopPrice)) || Number(baseStopPx) || 0)
      : 0;
    const isReplayMode = (l.is_current === false);
    const refPx = (isReplayMode && Number(l.close) > 0) ? Number(l.close) : Number(q.price);
    const stopPx = (radarActive && radarStopVal > 0) ? radarStopVal : baseStopPx;
    const radarStopBufPct = (radarActive && stopPx > 0 && refPx > 0)
      ? ((stopPx / refPx) - 1) * 100
      : (state.radarContext && Number.isFinite(state.radarContext.stopPct) ? state.radarContext.stopPct : null);
    const radarSyncBanner = radarActive ? `
      <div class="radar-sync-banner" id="radarSyncBanner">
        <div class="radar-sync-info">
          <div class="radar-sync-title">
            <span>趋势选股同源止损线</span>
            <span class="badge hold">宽幅防洗盘</span>
          </div>
          <div class="radar-sync-val">止损位 ${cur}${fmtPx(stopPx, dec)}${radarStopBufPct != null ? ` · 止损空间 ${fmtPct(radarStopBufPct)}` : ""}${state.radarContext && Number.isFinite(state.radarContext.maxBuyPrice) ? ` · 防追高 ≤ ${cur}${fmtPx(state.radarContext.maxBuyPrice, dec)}` : ""}</div>
        </div>
        <button type="button" class="ios-btn sm radar-sync-close" id="btnClearRadarStop" aria-label="关闭趋势选股止损并恢复默认止损线">恢复默认止损</button>
      </div>
    ` : "";
    const allinCalc = calcAllinShares(state.allinCapital, refPx, state.secid, meta.region);

    const rangeChips = RANGE_OPTS.map((r) => `<button type="button" class="chip ${state.range === r.k ? "active" : ""}" data-range="${r.k}" aria-pressed="${state.range === r.k ? "true" : "false"}">${r.l}</button>`).join("");
    const modeChips = MODE_OPTS.map((md) => `<button type="button" class="chip ${state.mode === md.k ? "active" : ""}" data-mode="${md.k}" aria-pressed="${state.mode === md.k ? "true" : "false"}">${md.l}</button>`).join("");

    const _allTradesRev = (a.trades || []).slice(-50).reverse();
    const _tWinCnt = _allTradesRev.filter((x) => !x.forced && Number(x.net_return_pct || 0) > 0).length;
    const _tLossCnt = _allTradesRev.filter((x) => !x.forced && Number(x.net_return_pct || 0) < 0).length;
    const _curIosTf = state.tradeFilter || "all";
    if (state._tradesExpSecid !== state.secid) { state.tradesExpanded = false; state._tradesExpSecid = state.secid; }
    const _tradesLimit = 6;
    const _tradesExp = Boolean(state.tradesExpanded);
    const _tWinRateTxt = m.win_rate_pct != null && Number.isFinite(Number(m.win_rate_pct)) ? ` · 胜率 ${Number(m.win_rate_pct).toFixed(0)}%` : "";
    let _tVisMatchCnt = 0;
    const _tradesRowsHtml = ((() => {
      const _bArr = Array.isArray(a.bars) ? a.bars : [];
      const _d2i = new Map();
      _bArr.forEach((b, i) => { const d = String(b && b.date || "").slice(0, 10); if (d) _d2i.set(d, i); });
      return _allTradesRev.map((t) => {
        const ret = Number(t.net_return_pct || 0);
        const hDays = (t.hold_days != null && Number.isFinite(Number(t.hold_days))) ? Number(t.hold_days) : 0;
        const oc = t.forced ? "open" : (ret > 0 ? "win" : (ret < 0 ? "loss" : "flat"));
        const pillHtml = t.forced ? '<span class="badge hold trade-pill">持仓中</span>' : (ret >= 0 ? '<span class="badge buy trade-pill">盈</span>' : '<span class="badge sell trade-pill">亏</span>');
        const filterMatch = !((_curIosTf === "win" && oc !== "win") || (_curIosTf === "loss" && oc !== "loss"));
        if (filterMatch) _tVisMatchCnt += 1;
        const hiddenAttr = (!filterMatch || (!_tradesExp && _tVisMatchCnt > _tradesLimit)) ? " hidden" : "";
        const _resFn = window.HaoziTradeKLineHelper?.resolveTradeBarIdx;
        const eIdx = _resFn ? _resFn(_bArr, _d2i, t.entry_plot_index, t.entry_date) : (_d2i.get(String(t.entry_date || "").slice(0, 10)) ?? -1);
        const xIdx = _resFn ? _resFn(_bArr, _d2i, t.exit_plot_index, t.exit_date) : (_d2i.get(String(t.exit_date || "").slice(0, 10)) ?? -1);
        return `
        <div class="list-row trade-row is-${oc}" data-outcome="${oc}" data-eidx="${eIdx}" data-xidx="${xIdx}" role="button" tabindex="0"${hiddenAttr}>
          <div class="lr-main">
            <div class="lr-title">${pillHtml}<span class="lr-name trade-date-span">${escHtml(String(t.entry_date || "").replace(/^20(\d\d-)/, "$1"))} → ${escHtml(String(t.exit_date || "").replace(/^20(\d\d-)/, "$1"))}</span></div>
            <div class="lr-sub">${escHtml(t.exit_reason || "")} · 持 ${hDays} 天</div>
          </div>
          <div class="lr-right">
            <div>
              <div class="mono ${upDownCls(ret)}" style="font-size:14px;font-weight:700">${ret > 0 ? "▲ " : (ret < 0 ? "▼ " : "")}${fmtPct(ret)}</div>
              <div class="mono" style="font-size:12px;color:var(--text-secondary)">${fmtPx(t.entry_price, dec)}→${fmtPx(t.exit_price, dec)}</div>
            </div>
          </div>
        </div>`;
      }).join("");
    })() || `<div class="empty-box" style="padding:14px">当前区间暂无触发交易</div>`);
    const _tradesMoreBtnHtml = _allTradesRev.length > _tradesLimit
      ? `<button type="button" class="ios-trades-more-btn" id="btnToggleAllIosTrades"${_tVisMatchCnt <= _tradesLimit ? " hidden" : ""}>${_tradesExp ? `收起至最近 ${_tradesLimit} 笔 ▴` : `展开全部 ${_tVisMatchCnt} 笔 ▾`}</button>`
      : "";
    const tradesCardHtml = `
      <section class="gcard ios-trades-card" id="hzIosTradesCard" aria-label="逐笔交易明细">
        <div class="v121-trade-hd">
          <div class="ios-trades-hd-title">
            <span class="gcard-title">逐笔交易明细</span>
            <span class="ios-trades-hd-meta mono">${_allTradesRev.length}笔${_tWinRateTxt}</span>
          </div>
          ${_allTradesRev.length ? `<div class="v121-trade-filter" id="iosTradeFilterBar">
            <button type="button" class="v121-tf-btn ${_curIosTf === "all" ? "active" : ""}" data-itf="all">全部(${_allTradesRev.length})</button>
            <button type="button" class="v121-tf-btn ${_curIosTf === "win" ? "active" : ""}" data-itf="win">盈(${_tWinCnt})</button>
            <button type="button" class="v121-tf-btn ${_curIosTf === "loss" ? "active" : ""}" data-itf="loss">亏(${_tLossCnt})</button>
          </div>` : ""}
        </div>
        <div class="ios-trades-list" id="iosTradesList">${_tradesRowsHtml}</div>
        ${_tradesMoreBtnHtml}
      </section>`;
    const tradesHtml = "";

    const stockErrBanner = state.stockError
      ? `<div class="well" style="margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--warn);font-size:12px"><span style="min-width:0">${escHtml(state.stockError)}</span><button type="button" class="ios-btn sm" id="btnRetryStockInline">重试</button></div>`
      : "";
    const _firstWarnTxt = Array.isArray(a.warnings) ? a.warnings.map(_fmtWarnText).find(Boolean) : "";
    const warnBanner = _firstWarnTxt
      ? `<div class="well" style="margin-bottom:10px;color:var(--warn);font-size:12px">${escHtml(_firstWarnTxt)}</div>` : "";

    const _regHeroV316 = String((meta && meta.region) || "").toUpperCase();
    const _isQoHeroV316 = (_regHeroV316 === "US" || _regHeroV316 === "HK" || _regHeroV316 === "CRYPTO") || /^(100|105|106|107|116|124)\./.test(String(state.secid || "")) || /^crypto\./i.test(String(state.secid || ""));
    const _codeHeroV316 = String((meta && meta.code) || "").replace(/^[01]\./, "");
    const _isBondEtfV316 = /^(511010|511090|511260|511360|511380|511880|511990|518880|159934|159937)$/.test(_codeHeroV316);
    const v14SmartHtml = _isQoHeroV316
      ? ""
      : (_isBondEtfV316
        ? `<div class="well" style="margin-top:8px;font-size:12px;color:var(--muted)">固收 / 避险 ETF · 净值走势独立于权益大盘择时，不套用高波动股票评分</div>`
        : ((window.HaoziIosV14UI && l && (l.smart_v14 || l.weather)) ? window.HaoziIosV14UI.renderSmartBannerHtml(l.smart_v14, l.weather) : ""));
    const _ssotAct = String((l && (l.action || l.signal)) || "").toUpperCase();
    const _ssotV14Code = String((l && l.smart_v14 && l.smart_v14.state_code) || "").toUpperCase();
    const _ssotPosLbl = String((l && l.position_advice && (l.position_advice.label || l.position_advice.tier)) || "");
    const _ssotPosPct = (l && l.position_advice && l.position_advice.pct != null) ? Number(l.position_advice.pct) : null;
    const _isNoBuySSOT = Boolean(
      _ssotAct === "WAIT" || _ssotAct === "SELL" || _ssotAct === "AVOID" || _ssotAct === "FLAT"
      || /^WAIT|^SELL|^EXIT|^AVOID|^DEFENSE/.test(_ssotV14Code)
      || (_ssotPosPct !== null && Number.isFinite(_ssotPosPct) && _ssotPosPct <= 0)
      || /0%|空仓|观望|暂不买|卖出|离场/.test(_ssotPosLbl)
    );
    const _hCur = window.HaoziPlainUx?.findUserHolding?.(state.secid, [state.autopilot && state.autopilot.holdings, state.autopilot && state.autopilot.hold_plans, (state.liveSim && state.liveSim.position) ? [state.liveSim.position] : [], window.HaoziIosV15UI?.getPortfolioPositions?.()]) || null;
    state._lastQuoteHoldSig = _hCur && _hCur.qty > 0 ? `${_hCur.secid}|${_hCur.qty}|${_hCur.cost}|${_hCur.stop_price || ""}` : "";
    const _altCtx = { a, q, l, m, cur, dec, stopPx, secid: state.secid, userHolding: _hCur };
    sc.innerHTML = `
      ${stockErrBanner}
      <div class="seg" id="quoteSubSeg" role="group" aria-label="行情与自选切换" style="margin-bottom:10px">
        <button type="button" class="seg-btn active" data-qsub="detail">行情分析</button>
        <button type="button" class="seg-btn" data-qsub="watch">我的自选 (${(state.watchlist || []).length})</button>
      </div>
      ${(() => {
        if (q && q.name && meta) {
          const qn = String(q.name).trim();
          const mc = String(meta.code || "").trim();
          if (qn && qn !== mc && !/^\d{5,6}$/.test(qn) && (!meta.name || meta.name === mc || /^\d{5,6}$/.test(String(meta.name).trim()))) {
            meta.name = qn;
            const topNm = document.getElementById("topStockName");
            if (topNm && (topNm.textContent === mc || !topNm.textContent)) topNm.textContent = qn;
          }
        }
        return "";
      })()}
      ${warnBanner}
      <div class="gcard ios-hero-card">
        <div class="hero-top">
          <div>
            <div class="hero-price ${upDownCls(chg)} ${(function(){ const _p = Number(q.price); const _prev = state._lastHeroPx && state._lastHeroPx[state.secid]; if (!state._lastHeroPx) state._lastHeroPx = {}; if (Number.isFinite(_p)) state._lastHeroPx[state.secid] = _p; return (Number.isFinite(_p) && Number.isFinite(_prev) && _p !== _prev) ? (_p > _prev ? "v60-tick-up" : "v60-tick-down") : ""; })()}">
              <span class="hero-cur">${cur}</span>
              <span class="hero-int">${sp.int}</span>
              <span class="hero-dec">${sp.dec}</span>
            </div>
            <div class="hero-meta-row">
              <span class="chg-pill ${chg === null || Math.abs(chg) < 0.005 ? "neutral" : (chg > 0 ? "up" : "down")}">${fmtPct(chg)}</span>
              <span>${escHtml(meta.market_label || "")} · ${escHtml(a.data_source || "")}</span>
              ${a.fromOfflineCache === true ? `<span id="v1020OfflineKlineBadge" class="v1020-offline-badge" title="网络不可用时自动显示上次保存的数据">${window.HaoziIcons ? window.HaoziIcons.svg("dot", "hz-ico-warn") : ""}上次保存数据</span>` : ""}
            </div>
          </div>
          ${(() => {
            const _regU = String((meta && meta.region) || "").toUpperCase();
            const _isQo = (_regU === "US" || _regU === "HK" || _regU === "CRYPTO") || /^(100|105|106|107|116|124)\./.test(String(state.secid || "")) || /^crypto\./i.test(String(state.secid || ""));
            if (_isQo) {
              const _qoTxt = _regU === "CRYPTO" ? "7×24 行情观察" : (_regU === "US" ? "美股 23/5 行情" : "港股行情观察");
              return `<span class="badge neutral" aria-label="纯行情观察模式">${_qoTxt}</span>`;
            }
            return `<span class="badge ${safeBadgeTone(l.tone)}" aria-label="策略信号：${escHtml(l.action_label || "观望")}">${escHtml(l.action_label || "观望")}</span>`;
          })()}
        </div>
        <div class="hero-btn-pair">
          <button type="button" class="ios-island-pill" id="btnQuoteLiveIsland" aria-label="一键将当前股票加入灵动岛"><span class="isl-ico" aria-hidden="true">◎</span><span>上岛</span></button>
          <button type="button" class="ios-btn sm" id="btnStarWatch" ${state.watchMutatingSecids.has(state.secid) ? "disabled" : ""}>${state.watchMutatingSecids.has(state.secid) ? "处理中..." : (inWatch ? "★ 已自选" : "☆ 加自选")}</button>
        </div>
        ${window.HaoziSmartUx ? window.HaoziSmartUx.renderFundBarHtml(state, { currencySym, fmtCapYi, fmtPeTtm, escHtml }) : ""}
        ${v14SmartHtml}
        <div class="profile-tags" id="heroProfileTags">${buildProfileTagsHtml()}</div>
      </div>

      ${(() => {
        const _regQ = String((meta && meta.region) || "").toUpperCase();
        const _isQoQ = (_regQ === "US" || _regQ === "HK" || _regQ === "CRYPTO") || /^(100|105|106|107|116|124)\./.test(String(state.secid || "")) || /^crypto\./i.test(String(state.secid || ""));
        if (_isQoQ && state.chartMode === "equity") { state.chartMode = "kline"; }
        return "";
      })()}
      ${radarSyncBanner}
      <div class="gcard" id="chartCard">
        <div class="hz-chart-toolbar" style="display:flex;align-items:center;flex-wrap:nowrap;gap:5px">
          <div class="seg" id="chartSeg" role="group" aria-label="图表视图切换" style="flex:1 1 auto;min-width:0">
            <button type="button" class="seg-btn ${state.chartMode === "kline" ? "active" : ""}" data-cm="kline" aria-pressed="${state.chartMode === "kline" ? "true" : "false"}">K线</button>
            <button type="button" class="seg-btn ${state.chartMode === "intraday" ? "active" : ""}" data-cm="intraday" aria-pressed="${state.chartMode === "intraday" ? "true" : "false"}">分时</button>
            ${(() => {
              const _regU2 = String((meta && meta.region) || "").toUpperCase();
              const _isQo2 = (_regU2 === "US" || _regU2 === "HK" || _regU2 === "CRYPTO") || /^(100|105|106|107|116|124)\./.test(String(state.secid || "")) || /^crypto\./i.test(String(state.secid || ""));
              return _isQo2 ? "" : `<button type="button" class="seg-btn ${state.chartMode === "equity" ? "active" : ""}" data-cm="equity" aria-pressed="${state.chartMode === "equity" ? "true" : "false"}">收益</button>`;
            })()}
          </div>
          ${(() => {
            const _regU2 = String((meta && meta.region) || "").toUpperCase();
            const _isQo2 = (_regU2 === "US" || _regU2 === "HK" || _regU2 === "CRYPTO") || /^(100|105|106|107|116|124)\./.test(String(state.secid || "")) || /^crypto\./i.test(String(state.secid || ""));
            return _isQo2 ? "" : `<button type="button" class="ios-btn sm hz-tb-act" id="btnChartRangeStat" aria-label="日K区间盈利测算" style="flex-shrink:0;padding:0 10px;white-space:nowrap" ${state.chartMode === "kline" ? "" : "hidden"}>测算</button>`;
          })()}
          <button type="button" class="ios-btn sm hz-tb-act" id="btnChartLandscape" aria-label="横屏全屏查看 K 线图" style="flex-shrink:0;padding:0 10px;white-space:nowrap">横屏</button>
        </div>
        <div class="chart-readout-row">
          <div class="chart-readout" id="chartReadout"><span class="cr-item">单指点选/滑动查价 · 双指左右拖动/缩放</span></div>
        </div>
        <div class="ios-chart-stage">
          <div class="chart-box" id="mainChartBox"></div>
          <button type="button" class="ios-reset-fab" id="iosResetZoomFab" hidden>回到最新 · 全景 ⇥</button>
        </div>
        <div id="quoteRangeRow" ${state.chartMode === "intraday" ? "hidden" : ""}>
          <div class="chip-row" role="group" aria-label="回测区间选择" style="margin-top:10px">${rangeChips}</div>
          ${state.range === "custom" ? `
            <div class="date-grid">
              <input type="date" class="ios-input" id="customStartIn" aria-label="自定义开始日期" value="${escHtml(state.customStart || (a.range && a.range.display_start) || "")}">
              <input type="date" class="ios-input" id="customEndIn" aria-label="自定义结束日期" value="${escHtml(state.customEnd || (a.range && a.range.display_end) || "")}">
            </div>
            <button type="button" class="ios-btn primary sm" id="btnApplyCustom" style="width:100%;margin-top:8px">应用自定义区间</button>
          ` : ""}
        </div>
        ${(() => {
          const _regU3 = String((meta && meta.region) || "").toUpperCase();
          const _isQo3 = (_regU3 === "US" || _regU3 === "HK" || _regU3 === "CRYPTO") || /^(100|105|106|107|116|124)\./.test(String(state.secid || "")) || /^crypto\./i.test(String(state.secid || ""));
          if (_isQo3) {
            const _ruleHint = _regU3 === "CRYPTO"
              ? "加密货币 7×24 全天候行情 · 纯行情观察模式（无需模拟买卖与复杂计费）"
              : (_regU3 === "US"
                ? "美股 23/5 全时段行情（夜盘 21:00–04:00 / 盘前 / 盘中 / 盘后 ET）· 纯行情观察模式"
                : "港股行情（09:30–12:00 / 13:00–16:00 HKT）· 纯行情观察模式");
            return `<div class="gcard-sub" style="margin-top:8px;font-size:11.5px;opacity:.78">${_ruleHint}</div>`;
          }
          return `<div class="hz-ios-strat-wb" id="quoteModeChipsRow" role="group" aria-label="区间策略收益对比与切换" style="margin-top:8px" ${state.chartMode === "intraday" ? "hidden" : ""}>${window.HaoziIosStrategyWorkbench ? window.HaoziIosStrategyWorkbench.renderHtml({ a, state, escHtml, fmtPct, fmtDrawdown, upDownCls }) : modeChips}</div>`;
        })()}
      </div>
      ${(() => {
        const _regU4 = String((meta && meta.region) || "").toUpperCase();
        const _isQo4 = (_regU4 === "US" || _regU4 === "HK" || _regU4 === "CRYPTO") || /^(100|105|106|107|116|124)\./.test(String(state.secid || "")) || /^crypto\./i.test(String(state.secid || ""));
        if (_isQo4) return "";
        const r5d = (a && a.readiness_5d) || (typeof window.HaoziV11Readiness5D === "function" ? window.HaoziV11Readiness5D(a) : null);
        const ux = window.HaoziPlainUx;
        const altHtml = window.HaoziAltitudeGauge ? window.HaoziAltitudeGauge.renderCardHtml(_altCtx) : "";
        const corePro = (ux && ux.renderIosCoreCard) ? (() => {
          const ctx = {
            a, l, m, q, state, dec, cur, stopPx, radarActive, userHolding: _hCur,
            isNoBuySSOT: _isNoBuySSOT, allinCalc, tradesHtml,
            escHtml, fmtWarnText: _fmtWarnText, fmtPx, fmtMoney, upDownCls, fmtPct, fmtDrawdown, r5d,
          };
          return ux.renderIosCoreCard(ctx) + ux.renderIosProCard(ctx);
        })() : "";
        return altHtml + tradesCardHtml + corePro;
      })()}
    `;

    window.HaoziPlainUx?.syncIosStickyQuote?.({
      active: state.tab === "quote" && state.quoteSubTab !== "watch",
      name: (meta && meta.name) || state.secid || "--",
      code: (meta && meta.code) || "",
      priceText: `${cur}${fmtPx(q.price, dec)}`,
      pctText: fmtPct(chg),
      dirCls: upDownCls(chg),
      pillCls: chg === null || Math.abs(chg) < 0.005 ? "neutral" : (chg > 0 ? "up" : "down"),
      actionLabel: l.action_label || "观望",
      toneCls: safeBadgeTone(l.tone),
    });
    const retryStockInline = document.getElementById("btnRetryStockInline");
    if (retryStockInline) retryStockInline.onclick = () => loadStock(state.secid, { forceRefresh: true });
    const iosQuickAlertBtn = document.getElementById("btnIosQuickAlert");
    if (iosQuickAlertBtn) {
      iosQuickAlertBtn.onclick = async () => {
        if (iosQuickAlertBtn.disabled) return;
        const target = Number(iosQuickAlertBtn.dataset.target || 0);
        const curPxCheck = Number(iosQuickAlertBtn.dataset.close || 0);
        const sid = String(iosQuickAlertBtn.dataset.secid || state.secid || "").trim();
        const nm = String(iosQuickAlertBtn.dataset.name || sid).trim();
        const lbl = String(iosQuickAlertBtn.dataset.label || "突破位");
        const cSym = String(iosQuickAlertBtn.dataset.cur || cur || "¥");
        const dNum = Number(iosQuickAlertBtn.dataset.dec || dec || 2);
        if (!sid || !Number.isFinite(target) || target <= 0 || (curPxCheck > 0 && target <= curPxCheck)) { showToast("当前价格已过参考位，暂无需设上破提醒"); return; }
        iosQuickAlertBtn.disabled = true;
        iosQuickAlertBtn.textContent = "设置中...";
        try {
          const res = await api("/api/alerts/rules", { method: "POST", body: JSON.stringify({ action: "add", secid: sid, name: nm, condition: "price_above", rule_type: "price_above", type: "price_above", threshold: target, enabled: true, note: `突破${lbl}自动提醒` }) });
          if (res && res.ok !== false) {
            iosQuickAlertBtn.textContent = `✓ 已设 ${cSym}${fmtPx(target, dNum)} 提醒`;
            iosQuickAlertBtn.classList.add("is-done");
            window.HaoziPlainUx?.markQuickAlertSet?.(sid, target);
            try { window.HaoziEventBus?.emit?.("alerts:changed", { secid: sid, rule: res.rule }); } catch (_) {}
            Native.haptic("light");
            showToast(res.deduplicated ? `该提醒已存在（${cSym}${fmtPx(target, dNum)}）` : `已设置提醒：上破 ${cSym}${fmtPx(target, dNum)} 时通知你`);
          } else {
            iosQuickAlertBtn.disabled = false;
            iosQuickAlertBtn.textContent = `上破${lbl} ${cSym}${fmtPx(target, dNum)} 时提醒我`;
            showToast((res && res.error) || "设置提醒失败");
          }
        } catch (err) {
          iosQuickAlertBtn.disabled = false;
          iosQuickAlertBtn.textContent = `上破${lbl} ${cSym}${fmtPx(target, dNum)} 时提醒我`;
          showToast("设置提醒失败：" + String((err && err.message) || err));
        }
      };
    }
    const syncIosTradesVisibility = () => {
      const tf = state.tradeFilter || "all";
      const expanded = Boolean(state.tradesExpanded);
      let matched = 0;
      sc.querySelectorAll("#hzIosTradesCard .trade-row[data-outcome]").forEach((row) => {
        const oc = row.dataset.outcome || "";
        const ok = !((tf === "win" && oc !== "win") || (tf === "loss" && oc !== "loss"));
        if (ok) matched += 1;
        row.hidden = !ok || (!expanded && matched > _tradesLimit);
      });
      const moreBtn = document.getElementById("btnToggleAllIosTrades");
      if (moreBtn) {
        moreBtn.hidden = matched <= _tradesLimit;
        moreBtn.textContent = expanded ? `收起至最近 ${_tradesLimit} 笔 ▴` : `展开全部 ${matched} 笔 ▾`;
      }
    };
    const iosTfBar = document.getElementById("iosTradeFilterBar");
    if (iosTfBar) {
      iosTfBar.onclick = (ev) => {
        const btn = ev.target && ev.target.closest("button[data-itf]");
        if (!btn) return;
        state.tradeFilter = btn.dataset.itf || "all";
        iosTfBar.querySelectorAll("button[data-itf]").forEach((b) => b.classList.toggle("active", b === btn));
        syncIosTradesVisibility();
      };
    }
    const iosTradesMoreBtn = document.getElementById("btnToggleAllIosTrades");
    if (iosTradesMoreBtn) {
      iosTradesMoreBtn.onclick = () => {
        state.tradesExpanded = !state.tradesExpanded;
        Native.haptic("selection");
        syncIosTradesVisibility();
      };
    }
    const clearRadarBtn = document.getElementById("btnClearRadarStop");
    if (clearRadarBtn) {
      clearRadarBtn.onclick = () => {
        state.radarStMult = null;
        state.radarContext = null;
        Native.haptic("light");
        showToast("已恢复默认止损线");
        loadStock(state.secid);
      };
    }
    const chartLandBtn = document.getElementById("btnChartLandscape");
    if (chartLandBtn) {
      chartLandBtn.onclick = () => {
        if (window.__v980ToggleLandscapeChart) window.__v980ToggleLandscapeChart();
      };
    }
    const islandPillBtn = document.getElementById("btnQuoteLiveIsland");
    if (islandPillBtn) {
      window.HaoziLiveIsland?.syncAllBadges?.();
      islandPillBtn.onclick = () => {
        if (typeof window.__haoziHandleQuoteIslandClick === "function") window.__haoziHandleQuoteIslandClick();
      };
    }

    sc.querySelectorAll("#quoteSubSeg .seg-btn").forEach((b) => {
      b.onclick = () => { Native.haptic("selection"); setQuoteSubTab(b.dataset.qsub || "detail"); };
    });
    const resetFabIos = document.getElementById("iosResetZoomFab");
    if (resetFabIos) {
      resetFabIos.onclick = () => {
        state.highlightTrade = null;
        if (state.chartInst) state.chartInst.dispatchAction({ type: "dataZoom", start: 0, end: 100 });
        resetFabIos.hidden = true;
        Native.haptic("light");
      };
    }
    sc.querySelectorAll("#chartSeg .seg-btn").forEach((b) => {
      b.onclick = () => {
        window.HaoziScrollAnchor?.capture?.(b, "#chartSeg", { key: state.secid });
        if (typeof window.__haoziResetRangeMode === "function") window.__haoziResetRangeMode();
        state.chartMode = b.dataset.cm; state._chartSid = state.secid;
        sc.querySelectorAll("#chartSeg .seg-btn").forEach((x) => {
          const act = x === b;
          x.classList.toggle("active", act);
          x.setAttribute("aria-pressed", act ? "true" : "false");
        });
        const rsBtn = document.getElementById("btnChartRangeStat");
        if (rsBtn) rsBtn.hidden = state.chartMode !== "kline";
        const mcRow = document.getElementById("quoteModeChipsRow");
        if (mcRow) mcRow.hidden = state.chartMode === "intraday";
        const rRow = document.getElementById("quoteRangeRow");
        if (rRow) rRow.hidden = state.chartMode === "intraday";
        Native.haptic("light");
        const _hasIntraPts = Boolean(state.intraday && Array.isArray(state.intraday.points) && state.intraday.points.length > 0);
        if (state.chartMode === "intraday" && !_hasIntraPts) {
          fetchCurrentIntraday(state.secid, { forceRefresh: true, showLoading: true, renderLoadingNow: true });
        } else {
          renderMainChart();
        }
        window.HaoziScrollAnchor?.restore?.(state.secid);
      };
    });

    sc.querySelectorAll("[data-range]").forEach((b) => {
      b.onclick = async () => {
        window.HaoziScrollAnchor?.capture?.(b, b.closest("#quoteRangeRow") ? "#quoteRangeRow" : `[data-range="${b.dataset.range}"]`, { key: state.secid });
        state.userDirtyModeRange = true;
        state.range = b.dataset.range;
        state.highlightTrade = null;
        sc.querySelectorAll("[data-range]").forEach((x) => {
          const act = x === b;
          x.classList.toggle("active", act);
          x.setAttribute("aria-pressed", act ? "true" : "false");
        });
        Native.haptic("light");
        if (state.range === "custom") { renderBody(); return; }
        state.customApplied = false;
        const res = await loadStock(state.secid);
        if (res && !res.ok && !res.aborted && state.analysis) {
          state.range = state.appliedRange;
          state.customApplied = state.appliedCustomApplied;
          if (state.tab === "quote") renderBody();
        }
      };
    });
    const customStartEl = document.getElementById("customStartIn");
    const customEndEl = document.getElementById("customEndIn");
    if (customStartEl) {
      customStartEl.addEventListener("change", () => { state.customStart = (customStartEl.value || "").trim(); });
    }
    if (customEndEl) {
      customEndEl.addEventListener("change", () => { state.customEnd = (customEndEl.value || "").trim(); });
    }
    const btnApplyC = document.getElementById("btnApplyCustom");
    if (btnApplyC) {
      btnApplyC.onclick = async () => {
        const cs = (document.getElementById("customStartIn")?.value || "").trim();
        const ce = (document.getElementById("customEndIn")?.value || "").trim();
        const isoRe = /^\d{4}-\d{2}-\d{2}$/;
        const todayISO = bjTodayISO();
        if (!isoRe.test(cs) || !isoRe.test(ce)) return showToast("请选择有效的起止日期 (YYYY-MM-DD)");
        if (cs >= ce) return showToast("开始日期必须早于结束日期（至少间隔 1 天）");
        if (ce > todayISO) return showToast("结束日期不能晚于今天");
        state.customStart = cs;
        state.customEnd = ce;
        state.customApplied = true;
        state.highlightTrade = null;
        const res = await loadStock(state.secid);
        if (res && !res.ok && !res.aborted && state.analysis) {
          state.range = state.appliedRange;
          state.customStart = state.appliedCustomStart;
          state.customEnd = state.appliedCustomEnd;
          state.customApplied = state.appliedCustomApplied;
          if (state.tab === "quote") renderBody();
        }
      };
    }
    const syncModeButtons = (targetMode) => {
      sc.querySelectorAll("[data-mode]").forEach((x) => {
        const act = x.dataset.mode === targetMode;
        x.classList.toggle("active", act);
        x.classList.toggle("is-active", act);
        if (targetMode !== "auto_best") x.classList.remove("is-eff-active");
        x.setAttribute("aria-pressed", act ? "true" : "false");
      });
    };
    sc.querySelectorAll("[data-mode]").forEach((b) => {
      b.onclick = async () => {
        if (b.dataset.mode === state.mode && state.analysis && state.appliedMode === state.mode) return;
        const prevRadarMult = state.radarStMult;
        const prevRadarCtx = state.radarContext;
        state.userDirtyModeRange = true;
        state.mode = b.dataset.mode;
        state.highlightTrade = null;
        if (state.mode !== "s1_vol_tgt") {
          state.radarStMult = null;
          state.radarContext = null;
        }
        window.HaoziScrollAnchor?.capture?.(b, b.closest(".hz-ios-sw-grid") ? ".hz-ios-sw-grid" : (b.closest(".hz-ios-sw-head") ? ".hz-ios-sw-head" : `[data-mode="${state.mode}"]`), { key: state.secid });
        syncModeButtons(state.mode);
        Native.haptic("light");
        const res = await loadStock(state.secid);
        if (res && !res.ok && !res.aborted && state.analysis) {
          state.mode = state.appliedMode;
          state.radarStMult = prevRadarMult;
          state.radarContext = prevRadarCtx;
          if (state.tab === "quote") renderBody();
        }
      };
    });
    sc.querySelectorAll(".cmp-mode-row").forEach((row) => {
      row.onclick = async () => {
        const nextM = row.dataset.cmpmode;
        if (!nextM || nextM === state.mode) return;
        const prevRadarMult = state.radarStMult;
        const prevRadarCtx = state.radarContext;
        state.userDirtyModeRange = true;
        state.mode = nextM;
        state.highlightTrade = null;
        if (nextM !== "s1_vol_tgt") {
          state.radarStMult = null;
          state.radarContext = null;
        }
        window.HaoziScrollAnchor?.capture?.(row, `.cmp-mode-row[data-cmpmode="${nextM}"]`, { key: state.secid });
        syncModeButtons(nextM);
        Native.haptic("light");
        const res = await loadStock(state.secid);
        if (res && !res.ok && !res.aborted && state.analysis) {
          state.mode = state.appliedMode;
          state.radarStMult = prevRadarMult;
          state.radarContext = prevRadarCtx;
          if (state.tab === "quote") renderBody();
        }
      };
    });

    bindProfileBizToggle(document.getElementById("heroProfileTags"));

    const starBtn = document.getElementById("btnStarWatch");
    if (starBtn) {
      starBtn.onclick = async () => {
        const targetSecid = state.secid;
        const targetName = meta.name;
        if (!targetSecid || state.watchMutatingSecids.has(targetSecid)) return;
        const currentlyIn = state.watchlist.some((w) => w.secid === targetSecid);
        state.watchMutatingSecids.add(targetSecid);
        const myWatchSeq = ++state.watchlistSeq;
        starBtn.disabled = true;
        starBtn.textContent = "处理中...";
        try {
          const r = await api("/api/watchlist", {
            method: "POST",
            body: JSON.stringify({ action: currentlyIn ? "remove" : "add", secid: targetSecid, name: targetName }),
          });
          if (myWatchSeq === state.watchlistSeq) {
            state.watchlist = mergeWatchlistSparks(r.watchlist || [], currentlyIn ? null : { allowSecid: targetSecid });
          }
          Native.haptic("success");
          if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
          try { window.HaoziEventBus?.emit?.("watchlist:changed", { source: "ios_app_star", secid: targetSecid, count: state.watchlist.length }); } catch (_) {}
          showToast(currentlyIn ? `已将 ${targetName || targetSecid} 移出自选` : `已将 ${targetName || targetSecid} 加入自选`);
        } catch (err) {
          showToast("操作失败：" + (err && err.message ? err.message : "请稍后重试"));
        } finally {
          state.watchMutatingSecids.delete(targetSecid);
          const curBtn = document.getElementById("btnStarWatch");
          if (curBtn && state.tab === "quote" && state.secid === targetSecid) {
            const nowIn = state.watchlist.some((w) => w.secid === targetSecid);
            curBtn.disabled = false;
            curBtn.textContent = nowIn ? "★ 已自选" : "☆ 加自选";
          }
          document.querySelectorAll('[data-qsub="watch"]').forEach((b) => { b.textContent = `我的自选 (${(state.watchlist || []).length})`; });
        }
      };
    }
    const btnGoSim = document.getElementById("btnGoLiveSim");
    if (btnGoSim) {
      btnGoSim.onclick = () => {
        state.simBuyTarget = state.secid;
        state.simBuyPrice = Number.isFinite(Number(q.price)) && Number(q.price) > 0 ? Number(q.price).toFixed(dec) : "";
        state.simSellPrice = "";
        state.simSubTab = "live";
        Native.haptic("medium");
        switchTab("sim");
        showToast(`已带入 ${meta.name || state.secid} 现价，进入全仓模拟`);
      };
    }
    const btnStress = document.getElementById("btnStressTest");
    if (btnStress) btnStress.onclick = openStressTestSheet;
    const btnExport = document.getElementById("btnExportTrades");
    if (btnExport) btnExport.onclick = (e) => withBusy(e.currentTarget, exportTradesCSV);

    sc.querySelectorAll(".trade-row").forEach((row) => {
      row.onclick = () => {
        const eIdx = Number(row.dataset.eidx);
        const xIdx = Number(row.dataset.xidx);
        if (eIdx >= 0) {
          const normX = xIdx >= eIdx ? xIdx : eIdx;
          const isSame = state.highlightTrade && state.highlightTrade.eIdx === eIdx && state.highlightTrade.xIdx === normX;
          if (isSame) {
            state.highlightTrade = null;
            renderMainChart();
            showToast("已取消该笔交易高亮");
          } else {
            state.chartMode = "kline";
            state.highlightTrade = { eIdx, xIdx: normX };
            sc.querySelectorAll("#chartSeg .seg-btn").forEach((x) => {
              const act = x.dataset.cm === "kline";
              x.classList.toggle("active", act);
              x.setAttribute("aria-pressed", act ? "true" : "false");
            });
            const mcRowTr = document.getElementById("quoteModeChipsRow"), rRowTr = document.getElementById("quoteRangeRow"), rsBtnTr = document.getElementById("btnChartRangeStat");
            if (mcRowTr) mcRowTr.hidden = false; if (rRowTr) rRowTr.hidden = false; if (rsBtnTr) rsBtnTr.hidden = false;
            renderMainChart();
            const card = document.getElementById("chartCard");
            if (card) card.scrollIntoView({ behavior: preferredScrollBehavior(), block: "start" });
            showToast("已定位并高亮该笔交易区间");
          }
        }
      };
    });

    if (_preserveChartBox) {
      const _freshBox = sc.querySelector("#mainChartBox");
      if (_freshBox && _freshBox !== _preserveChartBox) _freshBox.replaceWith(_preserveChartBox);
    }
    window.HaoziAltitudeGauge?.mount?.(document.getElementById("iosAltitudeCard"), _altCtx);
    renderMainChart();
  }

  function setLsHudStatus(text, opts) {
    const hud = document.getElementById("hzLsHud");
    if (!hud || !document.body || !document.body.classList.contains("v980-landscape-chart")) return;
    const a = state.analysis || {}, q = a.quote || {}, m = a.meta || {};
    const left = hud.querySelector(".hz-ls-hud-left"), right = hud.querySelector(".hz-ls-hud-right");
    const dec = resolvePriceDecimals(m, q.price, state.secid), cur = currencySym(m.region, state.secid);
    const chg = (q.change_pct !== null && q.change_pct !== undefined && q.change_pct !== "" && Number.isFinite(Number(q.change_pct))) ? Number(q.change_pct) : null;
    if (left) left.innerHTML = `<span class="hz-ls-name">${escHtml(m.name || q.name || state.secid)}</span><span class="hz-ls-px mono ${upDownCls(chg)}">${cur}${fmtPx(q.price, dec)}</span><span class="hz-ls-chg mono ${upDownCls(chg)}">${fmtPct(chg)}</span>`;
    if (right) {
      const kit = window.HaoziIntradayKit;
      const rawTxt = String(text || "");
      const stHint = (opts && opts.status) || (rawTxt.includes("分时获取中") ? "loading" : (rawTxt.includes("暂无分时") ? "unavailable" : ""));
      if (stHint && kit && typeof kit.formatStatusCapsule === "function") {
        const cap = kit.formatStatusCapsule(stHint, opts && opts.dateStr);
        right.innerHTML = `<span class="${escHtml(cap.cls)}">${escHtml(cap.text)}</span>`;
      } else {
        right.innerHTML = `<span class="hz-ls-kv">${escHtml(rawTxt)}</span>`;
      }
    }
  }

  /* ---------- Dual-Pane ECharts Renderer (Real Trade Highlight + X-Axis Crosshair + Adaptive Theme) ---------- */
  function renderMainChart() {
    const box = document.getElementById("mainChartBox");
    const readout = document.getElementById("chartReadout");
    if (!box || !window.echarts || !state.analysis) return;

    setReadoutParts(readout, "单指点选/滑动查价 · 双指左右拖动/缩放");
    const a = state.analysis;
    const chartKey = `${state.secid}|${state.range}|${state.mode}|${state.chartMode}|${state.radarStMult ?? ""}`;
    const _reuseSameChart = Boolean(state.chartInst && !state.chartInst.isDisposed() && state.chartInst.getDom() === box && state.lastChartKey === chartKey && !state.highlightTrade);
    let savedZoom = null;
    if (_reuseSameChart && state.chartMode === "kline") {
      try {
        const curOpt = state.chartInst.getOption();
        if (curOpt && Array.isArray(curOpt.dataZoom) && curOpt.dataZoom[0]) {
          const z0 = curOpt.dataZoom[0];
          if (Number.isFinite(z0.start) && Number.isFinite(z0.end)) {
            savedZoom = { start: z0.start, end: z0.end };
          }
        }
      } catch (_) {}
    }

    if (state.chartMode === "intraday") {
      const kit = window.HaoziIntradayKit;
      const ptsCheck = (state.intraday && state.intraday.points) || [];
      const hasValidIntraPt = ptsCheck.some((pt) => pt && pt.p !== null && pt.p !== undefined && pt.p !== "" && Number.isFinite(Number(pt.p)) && Number(pt.p) > 0);
      if (state.intradayLoading && !hasValidIntraPt) {
        state._intraSlotPts = null;
        disposeMainChart();
        const rfLoad = document.getElementById("iosResetZoomFab");
        if (rfLoad) rfLoad.hidden = true;
        setReadoutParts(readout, [{ t: "分时获取中…", cls: "hz-intra-pill is-loading" }]);
        setLsHudStatus("分时获取中…", { status: "loading" });
        box.innerHTML = kit ? kit.renderLoadingSkeletonHTML() : `<div class="hz-intra-skel"><span class="hz-intra-skel-txt">分时获取中…</span></div>`;
        return;
      }
      if (!ptsCheck.length || !hasValidIntraPt) {
        const emptyTitle = ptsCheck.length ? "停牌或暂无有效分时价格" : "暂无分时数据（休市或数据源暂不可用）";
        state._intraSlotPts = null;
        disposeMainChart();
        const rfEmpty = document.getElementById("iosResetZoomFab");
        if (rfEmpty) rfEmpty.hidden = true;
        setReadoutParts(readout, [{ t: "暂无分时", cls: "hz-intra-pill is-unavail" }, emptyTitle]);
        setLsHudStatus("暂无分时", { status: "unavailable" });
        box.innerHTML = kit ? kit.renderUnavailableHTML(emptyTitle) : `<div class="empty-box" style="padding:84px 12px"><p style="margin:0 0 10px">${emptyTitle}</p><button type="button" class="ios-btn sm primary" id="btnRetryIntra">重新获取分时</button></div>`;
        const retryIntra = document.getElementById("btnRetryIntra");
        if (retryIntra) {
          retryIntra.onclick = () => withBusy(retryIntra, () => fetchCurrentIntraday(state.secid, { forceRefresh: true, showLoading: true, renderLoadingNow: true }));
        }
        return;
      }
    } else if (state.chartMode === "kline" && !(a.bars && a.bars.length)) {
      disposeMainChart();
      const rfEmpty = document.getElementById("iosResetZoomFab");
      if (rfEmpty) rfEmpty.hidden = true;
      setReadoutParts(readout, "暂无日K线数据（可能停牌或数据源暂不可用）");
      setLsHudStatus("暂无日K线数据");
      box.innerHTML = `<div class="empty-box" style="padding:90px 12px"><p style="margin:0 0 10px">暂无日K线数据</p><button type="button" class="ios-btn sm primary" id="btnRetryKline">重新拉取日K</button></div>`;
      const retryKline = document.getElementById("btnRetryKline");
      if (retryKline) retryKline.onclick = () => withBusy(retryKline, () => loadStock(state.secid, { forceRefresh: true, fullReload: true }));
      return;
    }

    if(state.chartMode==="equity" && (!Array.isArray(a.equity) || !a.equity.some(p=>p && p.strategy!=null && p.strategy!=="" && Number.isFinite(Number(p.strategy))))) {
      disposeMainChart();
      const reset=document.getElementById("iosResetZoomFab"); if(reset)reset.hidden=true;
      setReadoutParts(readout,"该区间没有有效的策略净值");
      setLsHudStatus("收益数据不足");
      box.innerHTML='<div class="empty-box" style="padding:64px 12px"><p>暂无收益序列，请切换区间或重试</p><button type="button" class="ios-btn sm" id="retryEquity">重新读取</button></div>';
      const retry=box.querySelector("#retryEquity");
      retry.onclick=()=>withBusy(retry,()=>loadStock(state.secid,{forceRefresh:true,fullReload:true}));
      return;
    }
    const targetDpr = Math.min(3, window.devicePixelRatio || 1);
    if (!state.chartInst || state.chartInst.isDisposed() || state.chartInst.getDom() !== box || state.chartDpr !== targetDpr) {
      disposeMainChart();
      box.innerHTML = "";
      state.chartInst = window.echarts.init(box, null, { devicePixelRatio: targetDpr });
      state.chartDpr = targetDpr;
      observeChartResize(box, () => state.chartInst, true);
      bindChartTouchLock(box);
    }
    state.lastChartKey = chartKey;
    state.lastChartSecid = state.secid;

    const isLight = isLightTheme();
    const de = document.documentElement;
    const themeCacheKey = `${de.getAttribute("data-theme") || ""}|${de.getAttribute("data-v91-scheme") || ""}|${de.getAttribute("data-color") || ""}|${de.getAttribute("data-palette") || ""}|${de.classList.contains("v1020-oled-black") ? 1 : 0}|${isLight ? 1 : 0}`;
    if (!state._chartCssCache || state._chartCssCacheKey !== themeCacheKey) {
      const cs = getComputedStyle(de);
      const _acc = cs.getPropertyValue("--accent").trim() || "#d4b483";
      state._chartCssCacheKey = themeCacheKey;
      state._chartCssCache = {
        colUp: cs.getPropertyValue("--up").trim() || "#ff6b86",
        colDown: cs.getPropertyValue("--down").trim() || "#22dfa4",
        colWarn: cs.getPropertyValue("--warn").trim() || "#fbbf24",
        colAcc: _acc,
        colSub: cs.getPropertyValue("--text-secondary").trim() || "#94a3b8",
        colGrid: cs.getPropertyValue("--chart-grid").trim() || (isLight ? "rgba(15,23,42,0.09)" : "rgba(148,163,184,0.12)"),
        colMa5: cs.getPropertyValue("--ma5").trim() || (isLight ? "#b45309" : "#e8c26a"),
        colMa10: cs.getPropertyValue("--ma10").trim() || (isLight ? "#7c3aed" : "#a78bfa"),
        colMa20: cs.getPropertyValue("--ma20").trim() || _acc,
        colMa60: cs.getPropertyValue("--ma60").trim() || "#3b82f6",
      };
    }
    const { colUp, colDown, colWarn, colAcc, colSub, colGrid, colMa5, colMa10, colMa20, colMa60 } = state._chartCssCache;
    const ptrStyle = { type: "cross", lineStyle: { color: withAlpha(colAcc, 0.55) }, crossStyle: { color: withAlpha(colAcc, 0.55) } };
    const bLabelCol = isLight ? "#fff" : "#0b1120";
    const sLabelCol = isLight ? "#fff" : "#0b1120";

    const isLs = Boolean(document.body && document.body.classList.contains("v980-landscape-chart"));
    const _refPx4Dec = Number((a.quote && a.quote.price) || (state.intraday && state.intraday.latest) || (a.bars && a.bars.length ? a.bars[a.bars.length - 1].close : 0));
    const dec = resolvePriceDecimals(a.meta, _refPx4Dec, state.secid);
    const fmtVolShort = (v, unit, compact = true) => window.HaoziFmt
      ? window.HaoziFmt.formatVolume(v, { unit, secid: state.secid, compact })
      : ((Number(v) > 0) ? String(Math.round(Number(v))) : "--");
    const updateLandscapeHud = (modeType, datum) => {
      const hud = document.getElementById("hzLsHud");
      if (!hud) return;
      const leftEl = hud.querySelector(".hz-ls-hud-left");
      const rightEl = hud.querySelector(".hz-ls-hud-right");
      const q = a.quote || {};
      const mInfo = a.meta || {};
      const curSym = currencySym(mInfo.region, state.secid);
      const qChg = (q.change_pct !== null && q.change_pct !== undefined && q.change_pct !== "" && Number.isFinite(Number(q.change_pct))) ? Number(q.change_pct) : null;
      if (leftEl) {
        leftEl.innerHTML = `<span class="hz-ls-name">${escHtml(mInfo.name || q.name || state.secid)}</span><span class="hz-ls-px mono ${upDownCls(qChg)}">${curSym}${fmtPx(q.price, dec)}</span><span class="hz-ls-chg mono ${upDownCls(qChg)}">${fmtPct(qChg)}</span>`;
      }
      if (!rightEl) return;
      if (modeType === "kline" && datum) {
        rightEl.innerHTML = [
          `<span class="hz-ls-kv">${escHtml(String(datum.date || "").replace(/^\d{4}-/, ""))}</span>`,
          `<span class="hz-ls-kv">开<b>${fmtPx(datum.open, dec)}</b></span>`,
          `<span class="hz-ls-kv">高<b>${fmtPx(datum.high, dec)}</b></span>`,
          `<span class="hz-ls-kv">低<b>${fmtPx(datum.low, dec)}</b></span>`,
          `<span class="hz-ls-kv">收<b class="${upDownCls(datum.change_pct)}">${fmtPx(datum.close, dec)}</b></span>`,
          `<span class="hz-ls-kv">量<b>${fmtVolShort(datum.volume, datum.volume_unit, true)}</b></span>`,
          `<span class="hz-ls-kv" style="color:${colMa5}">M5:${datum.ma5 != null ? fmtPx(datum.ma5, dec) : "-"}</span>`,
          `<span class="hz-ls-kv" style="color:${colMa10}">M10:${datum.ma10 != null ? fmtPx(datum.ma10, dec) : "-"}</span>`,
          `<span class="hz-ls-kv" style="color:${colMa20}">M20:${datum.ma20 != null ? fmtPx(datum.ma20, dec) : "-"}</span>`,
          `<span class="hz-ls-kv" style="color:${colMa60}">M60:${datum.ma60 != null ? fmtPx(datum.ma60, dec) : "-"}</span>`,
        ].join("");
      } else if (modeType === "intraday" && datum) {
        const kit = window.HaoziIntradayKit;
        rightEl.innerHTML = kit
          ? kit.formatLandscapeHudRight(datum, state._intraPrevClose, { dec, status: state._intraStatus, dateStr: state._intraDateStr, isIndex: state._intraIsIndex, secid: state.secid, volumeUnit: state.intraday && state.intraday.volume_unit })
          : `<span class="hz-ls-kv">${escHtml(datum.t || "")}</span>`;
      } else if (modeType === "equity" && datum) {
        const sP = navToReturnPct(datum.strategy);
        const bP = navToReturnPct(datum.benchmark);
        rightEl.innerHTML = [
          `<span class="hz-ls-kv">${escHtml(String(datum.date || "").replace(/^\d{4}-/, ""))}</span>`,
          `<span class="hz-ls-kv">策略<b class="${upDownCls(sP)}">${sP != null ? fmtPct(sP) : "--"}</b></span>`,
          `<span class="hz-ls-kv">基准<b>${bP != null ? fmtPct(bP) : "--"}</b></span>`,
          `<span class="hz-ls-kv">回撤<b class="c-down">${fmtDrawdown(datum.drawdown_pct)}</b></span>`,
        ].join("");
      }
    };
    const fmtKlineParts = (b) => [
      { row: 1, cls: "cr-row-ohlc", items: [
        { t: String(b.date || "").replace(/^\d{4}-/, ""), cls: "cr-dt" },
        `开 ${fmtPx(b.open, dec)}`, `高 ${fmtPx(b.high, dec)}`, `低 ${fmtPx(b.low, dec)}`,
        { t: `收 ${fmtPx(b.close, dec)}`, cls: "cr-close " + upDownCls(b.change_pct) },
        { t: fmtPct(b.change_pct), cls: "cr-chg " + upDownCls(b.change_pct) },
      ] },
      { row: 2, cls: "cr-row-ma", items: [
        { t: `M5 ${b.ma5 != null ? fmtPx(b.ma5, dec) : "-"}`, cls: "cr-ma5" },
        { t: `M10 ${b.ma10 != null ? fmtPx(b.ma10, dec) : "-"}`, cls: "cr-ma10" },
        { t: `M20 ${b.ma20 != null ? fmtPx(b.ma20, dec) : "-"}`, cls: "cr-ma20" },
        { t: `M60 ${b.ma60 != null ? fmtPx(b.ma60, dec) : "-"}`, cls: "cr-ma60" },
        Number(b.volume) > 0 ? { t: `量 ${fmtVolShort(b.volume, b.volume_unit, true)}`, cls: "cr-vol" } : "",
      ] },
    ];
    const fmtIntraParts = (pt, prevCArg) => {
      const kit = window.HaoziIntradayKit;
      if (kit && typeof kit.formatReadoutParts === "function") {
        const raw = kit.formatReadoutParts(pt, prevCArg ?? state._intraPrevClose, { dec, status: state._intraStatus, dateStr: state._intraDateStr, isIndex: state._intraIsIndex, secid: state.secid, volumeUnit: state.intraday && state.intraday.volume_unit });
        if (Array.isArray(raw) && raw.length > 3 && !raw.some((x) => x && x.row)) {
          const splitAt = raw.findIndex((x) => { const s = String(typeof x === "object" && x ? x.t : x || ""); return s.startsWith("均 ") || s.startsWith("偏 ") || s.startsWith("量 "); });
          if (splitAt > 0) return [{ row: 1, cls: "cr-row-intra-top", items: raw.slice(0, splitAt) }, { row: 2, cls: "cr-row-intra-sub", items: raw.slice(splitAt) }];
        }
        return raw;
      }
      return pt ? [pt.t || "", `价 ${fmtPx(pt.p, dec)}`] : [];
    };
    const navToReturnPct = (v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? (n - 1) * 100 : null;
    };
    const fmtEqParts = (pt) => {
      const sPct = navToReturnPct(pt.strategy);
      const bPct = navToReturnPct(pt.benchmark);
      return [{ row: 1, cls: "cr-row-eq", items: [
        { t: String(pt.date || "").replace(/^\d{4}-/, ""), cls: "cr-dt" },
        { t: `策略 ${sPct != null ? fmtPct(sPct) : "--"}`, cls: "cr-close " + upDownCls(sPct) },
        { t: `基准 ${bPct != null ? fmtPct(bPct) : "--"}`, cls: "" },
        { t: `回撤 ${fmtDrawdown(pt.drawdown_pct)}`, cls: "" },
      ] }];
    };
    let opt = null;

    if (state.chartMode === "kline") {
      const bars = a.bars || [];
      const dates = bars.map((b) => b.date);
      const ohlc = bars.map((b) => [b.open, b.close, b.low, b.high]);
      const _isIntl = de.getAttribute("data-color") === "intl";
      const _mUp = isLight ? "#D9384E" : "#F45B69", _mDown = isLight ? "#0D9488" : "#14B89A";
      const kUp = _isIntl ? _mDown : _mUp, kDown = _isIntl ? _mUp : _mDown;
      const kGridCol = isLight ? "rgba(15,23,42,0.07)" : "rgba(148,163,184,0.09)";
      const hasVol = bars.some((b) => Number(b && b.volume) > 0);
      const vols = hasVol ? bars.map((b) => ({
        value: b.volume || 0,
        itemStyle: { color: b.close >= b.open ? withAlpha(colUp, 0.55) : withAlpha(colDown, 0.5), borderRadius: [2, 2, 0, 0] },
      })) : [];
      const ma5 = bars.map((b) => b.ma5);
      const ma10 = bars.map((b) => b.ma10);
      const ma20 = bars.map((b) => b.ma20);
      const ma60 = bars.map((b) => b.ma60);
      const isRepChart = Boolean(a.latest && a.latest.is_current === false);
      const lastPx = isRepChart
        ? (Number(a.latest && a.latest.close) || (bars.length ? bars[bars.length - 1].close : null))
        : ((a.quote && a.quote.price) || (bars.length ? bars[bars.length - 1].close : null));
      const baseStopRef = (a.latest && (a.latest.stop_price || (a.latest.pre_levels && a.latest.pre_levels.stop_ref))) || null;
      const radarChartActive = state.radarStMult != null && Number.isFinite(Number(state.radarStMult));
      const radarStopRef = radarChartActive
        ? (Number(a.latest && a.latest.radar_stop_price) || (a.radar_st_mult ? Number(baseStopRef) : 0) || (state.radarContext && Number(state.radarContext.stopPrice)) || Number(baseStopRef) || null)
        : null;
      const stopRef = (radarChartActive && radarStopRef) ? radarStopRef : baseStopRef;
      const stopLabelTxt = (radarChartActive && radarStopRef)
        ? `选股${Number(state.radarStMult).toFixed(1)}×止 ${fmtPx(radarStopRef, dec)}`
        : (stopRef ? "止 " + fmtPx(stopRef, dec) : "");

      if (bars.length) { setReadoutParts(readout, fmtKlineParts(bars[bars.length - 1])); if (isLs) updateLandscapeHud("kline", bars[bars.length - 1]); }

      // v18.5.0: Segmented holding-only stop_line + decluttered markLines
      if (state._v121ZoomTimer) { clearTimeout(state._v121ZoomTimer); state._v121ZoomTimer = null; }
      // v18.5.0: Strict 1:1 stop_line length check, isolated 1-day circle, zero flat/overlap dashed lines
      const stopLineArr = (Array.isArray(a.stop_line) && a.stop_line.length === bars.length) ? a.stop_line.map((v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null)) : [];
      const stopLinePlot = stopLineArr.map((v, idx, arr) => (v != null && (idx === 0 || arr[idx - 1] == null) && (idx === arr.length - 1 || arr[idx + 1] == null)) ? { value: v, symbol: "circle", symbolSize: 5, itemStyle: { color: colWarn } } : v);
      const hasStopSeg = stopLineArr.some((v) => v !== null);
      const isHoldNow = Boolean((a.latest && a.latest.in_position) || (a.position && Number(a.position.shares) > 0));
      const markLines = [];
      const _preL = (a.latest && a.latest.pre_levels) || {};
      if (_preL.breakout_20 && !isHoldNow) {
        markLines.push({ yAxis: Number(_preL.breakout_20), lineStyle: { color: "#3b82f6", type: "dotted", width: 1.1 }, label: { show: true, position: "insideStartTop", formatter: `突破观察位 ${fmtPx(_preL.breakout_20, dec)}`, fontSize: 10, color: "#3b82f6", backgroundColor: isLight ? "rgba(255,255,255,0.86)" : "rgba(11,17,32,0.82)", padding: [2, 5], borderRadius: 4 } });
      }
      if (!isHoldNow && radarChartActive && state.radarContext && Number(state.radarContext.maxBuyPrice) > 0) {
        markLines.push({ yAxis: Number(state.radarContext.maxBuyPrice), lineStyle: { color: colAcc, type: "dashed", width: 1.1 }, label: { show: true, position: "insideStartBottom", formatter: `防追高 ${fmtPx(state.radarContext.maxBuyPrice, dec)}`, fontSize: 10, color: colAcc, backgroundColor: isLight ? "rgba(255,255,255,0.86)" : "rgba(11,17,32,0.82)", padding: [2, 5], borderRadius: 4 } });
      }
      if (lastPx) markLines.push({ yAxis: lastPx, lineStyle: { color: colAcc, type: "dashed", width: 1, opacity: 0.28 }, label: { formatter: fmtPx(lastPx, dec), backgroundColor: colAcc, color: isLight ? "#fff" : "#0b1120", padding: [2, 5], borderRadius: 4, fontSize: 10 } });
      if (radarChartActive && radarStopRef && isHoldNow && !hasStopSeg) {
        markLines.push({ yAxis: radarStopRef, lineStyle: { color: colWarn, type: "dashed", width: 1.8 }, label: { formatter: stopLabelTxt, backgroundColor: colWarn, color: isLight ? "#fff" : "#0b1120", padding: [2, 6], borderRadius: 4, fontSize: 10, fontWeight: 700 } });
      } else if (isHoldNow && stopRef && !hasStopSeg) {
        markLines.push({ yAxis: stopRef, lineStyle: { color: colWarn, type: "dashed", width: 1.2 }, label: { formatter: stopLabelTxt, color: colWarn, fontSize: 10 } });
      }
      const _u1Ctx = window.__hzV23QuoteCtx || window.__hzU1DrillCtx, _u1Cd = String((a.quote && a.quote.code) || state.code || state.activeCode || (state.secid || "").split(".").pop() || "");
      const _u1Stop = (_u1Ctx && (String(_u1Ctx.code || "") === _u1Cd || String(_u1Ctx.secid || "") === String(state.secid || "")) && Number(_u1Ctx.stop_ref) > 0) ? Number(_u1Ctx.stop_ref) : ((_preL.stop_ref && !isHoldNow) ? Number(_preL.stop_ref) : 0);
      if (_u1Stop > 0 && !(isHoldNow && hasStopSeg && Math.abs(_u1Stop - Number(stopRef || 0)) < 1e-4)) markLines.push({ yAxis: _u1Stop, lineStyle: { color: isHoldNow ? "#F45B69" : "#60A5FA", type: [4, 4], width: 1.05, opacity: 0.74 }, label: { show: true, position: "insideEndTop", formatter: `组合止损 ${fmtPx(_u1Stop, dec)}`, fontSize: 10, color: isHoldNow ? "#F45B69" : "#60A5FA", backgroundColor: isLight ? "rgba(255,255,255,0.88)" : "rgba(11,17,32,0.86)", padding: [2, 7], borderRadius: 999 } });

      let zoomStart = savedZoom ? savedZoom.start : 0;
      let zoomEnd = savedZoom ? savedZoom.end : 100;
      const dateToIdx = new Map();
      bars.forEach((b, i) => { const d = String(b && b.date || "").slice(0, 10); if (d) dateToIdx.set(d, i); });
      const _resolveBarIdx = (rawIdx, rawDate) => window.HaoziTradeKLineHelper ? window.HaoziTradeKLineHelper.resolveTradeBarIdx(bars, dateToIdx, rawIdx, rawDate) : (dateToIdx.get(String(rawDate || "").slice(0, 10)) ?? -1);
      const _buildAdaptiveIosPoints = (visBars, zStart = 0, zEnd = 100) => {
        const pts = [], trList = a.trades || [], totalTr = trList.length;
        const sIdx = Math.max(0, Math.floor((Math.max(0, zStart) / 100) * bars.length));
        const eEnd = Math.min(bars.length - 1, Math.ceil((Math.min(100, zEnd) / 100) * bars.length));
        const cW = Math.max(240, (state.chartInst && typeof state.chartInst.getWidth === "function" ? state.chartInst.getWidth() : 340) || 340);
        const pxPerBar = cW / Math.max(1, visBars);
        const res = trList.map((t, idx) => ({ t, idx, eIdx: _resolveBarIdx(t.entry_plot_index, t.entry_date), xIdx: _resolveBarIdx(t.exit_plot_index, t.exit_date) }));
        const visSig = res.reduce((acc, r) => acc + (r.eIdx >= sIdx && r.eIdx <= eEnd ? 1 : 0) + (!r.t.forced && r.xIdx >= sIdx && r.xIdx <= eEnd ? 1 : 0), 0);
        const avgPxGap = visSig > 0 ? (cW / visSig) : 9999;
        const isSparse = visSig <= 10 || avgPxGap >= 42;
        const isMod = !isSparse && (visSig <= 22 || avgPxGap >= 22);
        let lastB = -9999, lastS = -9999, lastLblB = -9999, lastLblS = -9999;
        const seenEntryIdx = new Set(), seenEntryDate = new Set();
        res.forEach(({ t, idx, eIdx, xIdx }) => {
          const isHl = Boolean(state.highlightTrade && (state.highlightTrade.eIdx === eIdx || state.highlightTrade.xIdx === xIdx));
          const isKey = isHl || idx >= totalTr - 2 || Math.abs(Number(t.net_return_pct || 0)) >= 12;
          const eDate = String(t.entry_date || "").slice(0, 10);
          if (eDate) seenEntryDate.add(eDate);
          if (eIdx >= 0 && (isSparse || isKey || (eIdx - lastB) * pxPerBar >= 8)) {
            seenEntryIdx.add(eIdx); lastB = eIdx;
            const inView = eIdx >= sIdx && eIdx <= eEnd, lblGap = (eIdx - lastLblB) * pxPerBar;
            const showPin = isSparse || (isMod && inView && ((isKey && lblGap >= 24) || lblGap >= 32)) || (!isMod && inView && isKey && lblGap >= 30);
            if (showPin) { lastLblB = eIdx; pts.push({ name: "B", trade: t, tradeSide: "buy", eIdx, xIdx, coord: [eIdx, bars[eIdx].low], value: "买", symbol: "pin", symbolOffset: [0, 10], itemStyle: { color: kUp, borderColor: isLight ? "#fff" : "rgba(11,17,32,0.85)", borderWidth: 1, shadowBlur: 8, shadowColor: withAlpha(colUp, 0.45) }, symbolSize: isHl ? 22 : 19, label: { show: true, color: "#fff", fontSize: 9, fontWeight: 700 } }); }
            else if (isMod || isKey) pts.push({ name: "B", trade: t, tradeSide: "buy", eIdx, xIdx, coord: [eIdx, bars[eIdx].low], symbol: "triangle", symbolOffset: [0, 7], itemStyle: { color: kUp, shadowBlur: 4, shadowColor: withAlpha(colUp, 0.35) }, symbolSize: 9, label: { show: false } });
            else pts.push({ name: "B", trade: t, tradeSide: "buy", eIdx, xIdx, coord: [eIdx, bars[eIdx].low], symbol: "circle", itemStyle: { color: kUp, borderColor: isLight ? "#fff" : "#0b1120", borderWidth: 1 }, symbolSize: 6.5, label: { show: false } });
          }
          if (!t.forced && xIdx >= 0 && (isSparse || isKey || (xIdx - lastS) * pxPerBar >= 8)) {
            lastS = xIdx;
            const inView = xIdx >= sIdx && xIdx <= eEnd, lblGap = (xIdx - lastLblS) * pxPerBar;
            const showPin = isSparse || (isMod && inView && ((isKey && lblGap >= 24) || lblGap >= 32)) || (!isMod && inView && isKey && lblGap >= 30);
            if (showPin) { lastLblS = xIdx; pts.push({ name: "S", trade: t, tradeSide: "sell", eIdx, xIdx, coord: [xIdx, bars[xIdx].high], value: "卖", symbol: "pin", symbolOffset: [0, -10], itemStyle: { color: kDown, borderColor: isLight ? "#fff" : "rgba(11,17,32,0.85)", borderWidth: 1, shadowBlur: 8, shadowColor: withAlpha(colDown, 0.45) }, symbolSize: isHl ? 22 : 19, label: { show: true, color: "#fff", fontSize: 9, fontWeight: 700 } }); }
            else if (isMod || isKey) pts.push({ name: "S", trade: t, tradeSide: "sell", eIdx, xIdx, coord: [xIdx, bars[xIdx].high], symbol: "triangle", symbolRotate: 180, symbolOffset: [0, -7], itemStyle: { color: kDown, shadowBlur: 4, shadowColor: withAlpha(colDown, 0.35) }, symbolSize: 9, label: { show: false } });
            else pts.push({ name: "S", trade: t, tradeSide: "sell", eIdx, xIdx, coord: [xIdx, bars[xIdx].high], symbol: "circle", itemStyle: { color: kDown, borderColor: isLight ? "#fff" : "#0b1120", borderWidth: 1 }, symbolSize: 6.5, label: { show: false } });
          }
        });
        const openPos = a.latest && a.latest.position;
        if (openPos && openPos.entry_date) {
          const pDate = String(openPos.entry_date).slice(0, 10), pIdx = _resolveBarIdx(openPos.entry_plot_index, pDate);
          if (pIdx >= 0 && !seenEntryIdx.has(pIdx) && !seenEntryDate.has(pDate)) {
            pts.push({ name: "持仓买点", trade: Object.assign({ forced: true, exit_date: bars[bars.length - 1]?.date, exit_price: bars[bars.length - 1]?.close }, openPos), tradeSide: "holding", eIdx: pIdx, xIdx: bars.length - 1, coord: [pIdx, bars[pIdx].low], value: "买", symbol: "pin", symbolOffset: [0, 10], itemStyle: { color: kUp, borderColor: isLight ? "#fff" : "rgba(11,17,32,0.85)", borderWidth: 1, shadowBlur: 8, shadowColor: withAlpha(colUp, 0.45) }, symbolSize: 20, label: { show: true, color: "#fff", fontSize: 9, fontWeight: 700 } });
          }
        }
        return pts;
      };
      const _initVisBars = Math.max(1, Math.round(bars.length * Math.max(1, (zoomEnd - zoomStart)) / 100));
      const markPoints = _buildAdaptiveIosPoints(_initVisBars, zoomStart, zoomEnd);
      state._v121BuildIosPts = _buildAdaptiveIosPoints;
      state._v121BarsLen = bars.length;
      state._v121LastTier = `${Math.round(zoomStart / 4)}:${Math.round(zoomEnd / 4)}`;
      const markAreas = [];
      if (state.highlightTrade && bars.length) {
        const { eIdx, xIdx } = state.highlightTrade;
        const pad = Math.max(12, Math.round((xIdx - eIdx) * 0.5));
        zoomStart = Math.max(0, Math.floor(((eIdx - pad) / bars.length) * 100));
        zoomEnd = Math.min(100, Math.ceil(((xIdx + pad + 1) / bars.length) * 100));
        markAreas.push([{ xAxis: Math.max(0, eIdx) }, { xAxis: Math.min(bars.length - 1, xIdx) }]);
      }

      const extraLabels = [];
      if (stopLabelTxt) extraLabels.push(stopLabelTxt);
      // v31.3.0 UX: Do not inflate right Y-axis gutter with long CJK markLine text (stop label stays on the line)
      const baseRightPad = calcChartRightPad(bars.flatMap((b) => [b.high, b.low]).concat(lastPx ? [lastPx] : []), (v) => fmtPx(v, dec), isLs ? extraLabels : []);
      const rightPad = Math.max(isLs ? Math.max(baseRightPad, 56) : baseRightPad, dec >= 6 ? (isLs ? 82 : 70) : 0);
      opt = {
        animation: false,
        grid: hasVol
          ? (isLs
              ? [
                  { left: 10, right: rightPad, top: 8, bottom: "22%" },
                  { left: 10, right: rightPad, top: "80%", bottom: 18 },
                ]
              : [
                  { left: 4, right: rightPad, top: 8, bottom: "22%" },
                  { left: 4, right: rightPad, top: "80%", bottom: 18 },
                ])
          : (isLs
              ? [{ left: 10, right: rightPad, top: 8, bottom: 20 }]
              : [{ left: 4, right: rightPad, top: 8, bottom: 20 }]),
        tooltip: isLs ? (() => {
          const _csT = getComputedStyle(document.documentElement);
          const _tBg = _csT.getPropertyValue("--glass-elevated-bg").trim() || (isLight ? "rgba(255,255,255,0.95)" : "rgba(14,20,34,0.94)");
          const _tBd = _csT.getPropertyValue("--glass-border-strong").trim() || (isLight ? "rgba(15,23,42,0.14)" : "rgba(255,255,255,0.16)");
          const _tTx = _csT.getPropertyValue("--text-primary").trim() || (isLight ? "#0f172a" : "#f5f7fa");
          const _trByDate = {};
          (a.trades || []).forEach((tr) => {
            if (tr.entry_date) (_trByDate[tr.entry_date] ||= []).push({ side: "buy", price: tr.entry_price, ret: tr.net_return_pct });
            if (tr.exit_date) (_trByDate[tr.exit_date] ||= []).push({ side: "sell", price: tr.exit_price, ret: tr.net_return_pct, reason: tr.exit_reason });
          });
          const _op = a.latest && a.latest.position;
          if (_op && _op.entry_date && !(_trByDate[_op.entry_date] || []).some((x) => x.side === "buy")) {
            (_trByDate[_op.entry_date] ||= []).push({ side: "holding", price: _op.entry_price, ret: _op.unrealized_pct });
          }
          const _mpNow = (window.__v1100LandscapeApi && window.__v1100LandscapeApi.getMaPrefs) ? window.__v1100LandscapeApi.getMaPrefs() : { ma5: true, ma10: true, ma20: true, ma60: true, stop: true };
          return {
            trigger: "axis", confine: true, axisPointer: ptrStyle, showContent: true,
            backgroundColor: _tBg, borderColor: _tBd, borderWidth: 1, padding: 0,
            textStyle: { color: _tTx, fontSize: 12 },
            extraCssText: "backdrop-filter:blur(18px) saturate(160%);-webkit-backdrop-filter:blur(18px) saturate(160%);border-radius:14px;box-shadow:0 14px 36px rgba(0,0,0,0.42);pointer-events:none;",
            position(pt, _p, _d, _r, sz) {
              const vw = (sz && sz.viewSize && sz.viewSize[0]) || 600, vh = (sz && sz.viewSize && sz.viewSize[1]) || 300;
              const bw = (sz && sz.contentSize && sz.contentSize[0]) || 176, bh = (sz && sz.contentSize && sz.contentSize[1]) || 118;
              const px = Array.isArray(pt) ? Number(pt[0] || 0) : 0, py = Array.isArray(pt) ? Number(pt[1] || 0) : 0;
              const x = px < vw / 2 ? Math.max(12, vw - bw - 14) : 14;
              const y = Math.max(10, Math.min(py - Math.round(bh * 0.35), Math.max(10, vh - bh - 10)));
              return [x, y];
            },
            formatter(params) {
              const arr = Array.isArray(params) ? params : [params];
              const idx = arr[0] && arr[0].dataIndex;
              const b = bars[idx];
              if (!b) return "";
              const cls = b.close >= b.open ? kUp : kDown;
              const chg = Number(b.change_pct);
              const pctCls = !Number.isFinite(chg) || chg === 0 ? colSub : (chg > 0 ? kUp : kDown);
              const pctTxt = Number.isFinite(chg) ? `${chg > 0 ? "+" : ""}${chg.toFixed(2)}%` : "--";
              const _ampBase = (Number.isFinite(Number(b.prev_close)) && Number(b.prev_close) > 0) ? Number(b.prev_close) : ((Number(b.open) > 0) ? Number(b.open) : Number(b.low));
              const amp = (_ampBase > 0 && b.high >= b.low) ? `${(((b.high - b.low) / _ampBase) * 100).toFixed(2)}%` : "--";
              const maTags = [
                _mpNow.ma5 !== false ? `<span style="color:${colMa5}">M5 <b>${b.ma5 != null ? fmtPx(b.ma5, dec) : "--"}</b></span>` : "",
                _mpNow.ma10 !== false ? `<span style="color:${colMa10}">M10 <b>${b.ma10 != null ? fmtPx(b.ma10, dec) : "--"}</b></span>` : "",
                _mpNow.ma20 !== false ? `<span style="color:${colMa20}">M20 <b>${b.ma20 != null ? fmtPx(b.ma20, dec) : "--"}</b></span>` : "",
                _mpNow.ma60 !== false ? `<span style="color:${colMa60}">M60 <b>${b.ma60 != null ? fmtPx(b.ma60, dec) : "--"}</b></span>` : "",
              ].filter(Boolean).join("");
              const sigs = (_trByDate[b.date] || []).map((t) => {
                const c = t.side === "buy" ? kUp : (t.side === "holding" ? colAcc : kDown);
                const lbl = t.side === "buy" ? "买入信号" : (t.side === "holding" ? "当前持仓" : "卖出信号");
                const v = t.side === "buy" ? fmtPx(t.price, dec) : `${fmtPx(t.price, dec)} · ${fmtPct(t.ret)}`;
                return `<div style="display:flex;justify-content:space-between;gap:12px;color:${c};font-size:11.5px;padding-top:3px;"><span>${lbl}</span><b style="font-variant-numeric:tabular-nums;">${v}</b></div>${t.reason ? `<div style="font-size:11px;color:${colSub};padding-top:1px;">${escHtml(t.reason)}</div>` : ""}`;
              }).join("");
              return `<div style="min-width:162px;max-width:192px;padding:6px 9px;font-size:12px;line-height:1.3;">`
                + `<div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:4px;border-bottom:1px solid ${kGridCol};"><b>${escHtml(b.date)}</b><span style="color:${pctCls};font-weight:700;font-variant-numeric:tabular-nums;">${pctTxt}</span></div>`
                + `<div style="display:grid;grid-template-columns:1fr 1fr;gap:2px 10px;padding:4px 0;font-variant-numeric:tabular-nums;">`
                + `<span style="color:${colSub}">开 <b style="color:${_tTx}">${fmtPx(b.open, dec)}</b></span><span style="color:${colSub}">高 <b style="color:${kUp}">${fmtPx(b.high, dec)}</b></span>`
                + `<span style="color:${colSub}">低 <b style="color:${kDown}">${fmtPx(b.low, dec)}</b></span><span style="color:${colSub}">收 <b style="color:${cls}">${fmtPx(b.close, dec)}</b></span>`
                + `<span style="color:${colSub}">量 <b style="color:${_tTx}">${fmtVolShort(b.volume, b.volume_unit, true)}</b></span><span style="color:${colSub}">振 <b style="color:${_tTx}">${amp}</b></span>`
                + `</div>`
                + (maTags ? `<div style="display:flex;flex-wrap:wrap;gap:2px 7px;padding-top:4px;border-top:1px solid ${kGridCol};font-size:12px;font-variant-numeric:tabular-nums;">${maTags}</div>` : "")
                + (sigs ? `<div style="margin-top:4px;padding-top:3px;border-top:1px solid ${kGridCol};">${sigs}</div>` : "")
                + `</div>`;
            },
          };
        })() : { trigger: "axis", axisPointer: ptrStyle, showContent: false },
        axisPointer: { link: [{ xAxisIndex: "all" }], lineStyle: { color: withAlpha(colAcc, 0.55), type: "dashed" } },
        dataZoom: [{ type: "inside", xAxisIndex: hasVol ? [0, 1] : [0], start: zoomStart, end: zoomEnd, moveOnMouseMove: false, moveOnMouseWheel: false, zoomOnMouseWheel: false, preventDefaultMouseMove: false }],
        xAxis: hasVol ? [
          { type: "category", data: dates, axisLine: { lineStyle: { color: kGridCol } }, axisLabel: { show: false }, axisTick: { show: false } },
          { type: "category", gridIndex: 1, data: dates, axisLine: { lineStyle: { color: kGridCol } }, axisLabel: { color: colSub, fontSize: 10, hideOverlap: true, alignMinLabel: "left", alignMaxLabel: "right", margin: 5 }, axisTick: { show: false } },
        ] : [
          { type: "category", data: dates, axisLine: { lineStyle: { color: kGridCol } }, axisLabel: { color: colSub, fontSize: 10, hideOverlap: true, alignMinLabel: "left", alignMaxLabel: "right", margin: 5 }, axisTick: { show: false } },
        ],
        yAxis: hasVol ? [
          { scale: true, boundaryGap: ["4%", "6%"], position: "right", splitLine: { lineStyle: { color: kGridCol, type: "dashed", width: 1 } }, axisLabel: { color: colSub, fontSize: 10, formatter: (v) => fmtPx(v, dec) } },
          { scale: true, gridIndex: 1, position: "right", splitNumber: 2, splitLine: { show: false }, axisLabel: { show: false } },
        ] : [
          { scale: true, boundaryGap: ["4%", "6%"], position: "right", splitLine: { lineStyle: { color: kGridCol, type: "dashed", width: 1 } }, axisLabel: { color: colSub, fontSize: 10, formatter: (v) => fmtPx(v, dec) } },
        ],
        series: (() => {
          const _mp = (window.__v1100LandscapeApi && window.__v1100LandscapeApi.getMaPrefs) ? window.__v1100LandscapeApi.getMaPrefs() : { ma5: true, ma10: true, ma20: true, ma60: true, stop: true };
          return [
            {
              name: "K线", type: "candlestick", data: ohlc,
              itemStyle: { color: kUp, color0: kDown, borderColor: kUp, borderColor0: kDown, borderWidth: 1 },
              markLine: { symbol: "none", silent: true, data: markLines },
              markPoint: { data: markPoints },
              markArea: markAreas.length ? { silent: true, itemStyle: { color: withAlpha(colAcc, 0.16) }, data: markAreas } : undefined,
            },
            { name: "MA5", type: "line", data: _mp.ma5 !== false ? ma5 : [], smooth: 0.15, showSymbol: false, sampling: bars.length > 500 ? "lttb" : undefined, lineStyle: { width: 1.15, opacity: 0.84, color: colMa5 } },
            { name: "MA10", type: "line", data: _mp.ma10 !== false ? ma10 : [], smooth: 0.15, showSymbol: false, sampling: bars.length > 500 ? "lttb" : undefined, lineStyle: { width: 1.15, opacity: 0.84, color: colMa10 } },
            { name: "MA20", type: "line", data: _mp.ma20 !== false ? ma20 : [], smooth: 0.15, showSymbol: false, sampling: bars.length > 500 ? "lttb" : undefined, lineStyle: { width: 1.65, opacity: 0.96, color: colMa20 } },
            { name: "止损轨", type: "line", step: "end", data: (hasStopSeg && _mp.stop !== false) ? stopLinePlot : [], smooth: false, showSymbol: false, connectNulls: false, lineStyle: { width: 1.4, type: "dashed", color: colWarn, opacity: (hasStopSeg && _mp.stop !== false) ? 0.9 : 0 }, z: 6 },
            { name: "MA60", type: "line", data: _mp.ma60 !== false ? ma60 : [], smooth: 0.15, showSymbol: false, sampling: bars.length > 500 ? "lttb" : undefined, lineStyle: { width: 1.45, opacity: 0.88, color: colMa60 } },
            ...(hasVol ? [{ name: "量", type: "bar", xAxisIndex: 1, yAxisIndex: 1, large: bars.length > 500, largeThreshold: 600, data: vols }] : []),
          ];
        })(),
      };
    } else if (state.chartMode === "intraday") {
      const kit = window.HaoziIntradayKit;
      const built = kit && typeof kit.buildIntradayChartOption === "function"
        ? kit.buildIntradayChartOption({
            intraday: state.intraday,
            quote: a.quote,
            meta: a.meta,
            secid: state.secid,
            dec,
            isLight,
            isLs,
            colors: { colUp, colDown, colAcc, colSub, colGrid },
            calcChartRightPad,
          })
        : null;
      if (!built || !built.ok) {
        state._intraSlotPts = null;
        disposeMainChart();
        setReadoutParts(readout, [{ t: "暂无分时", cls: "hz-intra-pill is-unavail" }, "停牌或暂无有效分时价格"]);
        setLsHudStatus("暂无分时", { status: "unavailable" });
        box.innerHTML = kit ? kit.renderUnavailableHTML("停牌或暂无有效分时价格") : `<div class="empty-box" style="padding:84px 12px"><p style="margin:0 0 10px">停牌或暂无有效分时价格</p><button type="button" class="ios-btn sm primary" id="btnRetryIntra">重新获取分时</button></div>`;
        const retryIntra2 = document.getElementById("btnRetryIntra");
        if (retryIntra2) retryIntra2.onclick = () => withBusy(retryIntra2, () => fetchCurrentIntraday(state.secid, { forceRefresh: true, showLoading: true, renderLoadingNow: true }));
        return;
      }
      state._intraPrevClose = built.prevC;
      state._intraStatus = built.status;
      state._intraDateStr = built.dateStr;
      state._intraIsIndex = built.isIndex;
      state._intraSlotPts = built.alignedPts;
      state._lastIntraIdx = -1;
      setReadoutParts(readout, fmtIntraParts(built.lastValidPt, built.prevC));
      if (isLs) updateLandscapeHud("intraday", built.lastValidPt);
      opt = built.option;
    } else {
      const eq = a.equity.map(p=>p||{});
      if (eq.length) { setReadoutParts(readout, fmtEqParts(eq[eq.length - 1])); if (isLs) updateLandscapeHud("equity", eq[eq.length - 1]); }
      else { setReadoutParts(readout, "暂无策略收益数据"); setLsHudStatus("暂无收益数据"); }
      const lastEqVal = eq.length ? Number(eq[eq.length - 1].strategy) : 1;
      const eqColor = Number.isFinite(lastEqVal) ? (lastEqVal > 1 ? colUp : (lastEqVal < 1 ? colDown : colAcc)) : colAcc;
      const eqValidVals = eq.flatMap((x) => [x.strategy, x.benchmark]).filter((v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)));
      const eqPctVals = eqValidVals.map((v) => (Number(v) - 1) * 100);
      const eqPctSpan = eqPctVals.length >= 2 ? (Math.max(...eqPctVals) - Math.min(...eqPctVals)) : 0;
      const eqPctDec = eqPctSpan < 5 ? 2 : (eqPctSpan < 20 ? 1 : 0);
      const fmtEqY = (v) => {
        const p = (Number(v) - 1) * 100;
        if (!Number.isFinite(p) || Math.abs(p) < 1e-6) return "0%";
        const s = p.toFixed(eqPctDec);
        return (Math.abs(Number(s)) < 1e-6 ? "0" : (p > 0 ? "+" : "") + s) + "%";
      };
      const eqShowSym = eq.filter(p=>p.strategy!=null).length <= 2;
      const rightPad = calcChartRightPad(eqValidVals, fmtEqY);
      opt = {
        animation: false,
        legend:{top:0,left:2,selectedMode:false,data:["策略","一直持仓"],itemWidth:16,itemHeight:7,textStyle:{fontSize:11,color:colSub}},
        grid:{left:8,right:Math.max(rightPad,52),top:36,bottom:24},
        tooltip: (isLs && typeof window.__hzBuildLsEquityTooltip === "function") ? window.__hzBuildLsEquityTooltip(eq, ptrStyle, { isLight, colUp, colDown, colAcc, colSub, colGrid }) : { trigger: "axis", hideDelay: 15000, enterable: true, axisPointer: ptrStyle, showContent: false },
        xAxis: { type: "category", data: eq.map((x) => x.date), axisLabel: { color: colSub, fontSize: 10, hideOverlap: true, alignMinLabel: "left", alignMaxLabel: "right", margin: 5 }, axisLine: { lineStyle: { color: colGrid } }, axisTick: { show: false } },
        yAxis: { type:"value", scale:true, min:r=>r.max===r.min?r.min-0.01:undefined, max:r=>r.max===r.min?r.max+0.01:undefined, boundaryGap: ["4%", "6%"], position: "right", splitLine: { lineStyle: { color: colGrid } }, axisLabel: { color: colSub, fontSize: 10, formatter: fmtEqY } },
        series: [
          {
            name: "超额区间", type: "custom", clip:true, silent: true, z: 2,
            // Use row indices only on X. Never let interval IDs expand the NAV axis.
          encode: {x:0, y:[1,2], tooltip:[]}, tooltip:{show:false},
          data: eq.slice(0, -1).map((_, i) => [i, eq[i].strategy, eq[i].benchmark]),
            renderItem: (params, api) => {
              const i = Number(api.value(0));
            const values = [eq[i]?.strategy,eq[i]?.benchmark,eq[i+1]?.strategy,eq[i+1]?.benchmark];
            if(values.some(v=>v==null||v===""||!Number.isFinite(Number(v)))) return;
            const [s0,b0,s1,b1]=values.map(Number);
            const pS0 = api.coord([i, s0]), pB0 = api.coord([i, b0]), pS1 = api.coord([i + 1, s1]), pB1 = api.coord([i + 1, b1]);
              const d0 = s0 - b0, d1 = s1 - b1;
              const wFill = isLight ? "rgba(13, 148, 136, 0.20)" : "rgba(20, 184, 154, 0.22)";
              const lFill = isLight ? "rgba(217, 56, 78, 0.17)" : "rgba(244, 91, 105, 0.20)";
              if ((d0 >= 0 && d1 >= 0) || (d0 <= 0 && d1 <= 0)) return { type: "polygon", shape: { points: [pS0, pS1, pB1, pB0] }, style: { fill: (d0 + d1) >= 0 ? wFill : lFill } };
              const t = d0 / (d0 - d1), pC = [pS0[0] + (pS1[0] - pS0[0]) * t, pS0[1] + (pS1[1] - pS0[1]) * t];
              return { type: "group", children: [{ type: "polygon", shape: { points: [pS0, pC, pB0] }, style: { fill: d0 >= 0 ? wFill : lFill } }, { type: "polygon", shape: { points: [pC, pS1, pB1] }, style: { fill: d1 >= 0 ? wFill : lFill } }] };
            },
          },
          { name: "策略", type: "line", itemStyle:{color:eqColor}, data: eq.map((x) => x.strategy), showSymbol: eqShowSym, symbolSize: 6, lineStyle: { color: eqColor, width: 2 }, z: 4 },
          { name: "一直持仓", type: "line", itemStyle:{color:colSub}, data: eq.map((x) => x.benchmark), showSymbol: eqShowSym, symbolSize: 5, lineStyle: { color: colSub, width: 1.3, type: "dashed" }, z: 3 },
        ],
      };
    }

    const _gridSig = `${state.chartMode}:${Array.isArray(opt && opt.grid) ? opt.grid.length : 1}`;
    const _sameLayout = _reuseSameChart && state.chartMode !== "intraday" && state._lastChartGridSig === _gridSig;
    state._lastChartGridSig = _gridSig;
    state.chartInst.setOption(opt, _sameLayout ? { notMerge: false, replaceMerge: ["series"], lazyUpdate: true } : true);
    const _syncResetFab = () => {
      const rf = document.getElementById("iosResetZoomFab");
      if (!rf) return;
      if (state.chartMode !== "kline" || !state.chartInst) { rf.hidden = true; return; }
      try {
        const dz = (state.chartInst.getOption()?.dataZoom || [])[0];
        if (dz && typeof dz.start === "number" && typeof dz.end === "number") {
          rf.hidden = !(dz.start > 1 || dz.end < 99);
        } else {
          rf.hidden = true;
        }
      } catch (_) { rf.hidden = true; }
    };
    _syncResetFab();
    state.chartInst.off("dataZoom");
    state.chartInst.on("dataZoom", () => {
      _syncResetFab();
      if (state.chartMode !== "kline" || !state.chartInst || typeof state._v121BuildIosPts !== "function") return;
      clearTimeout(state._v121ZoomTimer);
      state._v121ZoomTimer = setTimeout(() => {
        try {
          const dz = (state.chartInst.getOption()?.dataZoom || [])[0];
          if (!dz || typeof dz.start !== "number" || typeof dz.end !== "number") return;
          const vb = Math.max(1, Math.round((state._v121BarsLen || 1) * Math.max(1, (dz.end - dz.start)) / 100));
          const tier = `${Math.round(dz.start / 4)}:${Math.round(dz.end / 4)}`;
          if (state._v121LastTier === tier) return;
          state._v121LastTier = tier;
          state.chartInst.setOption({ series: [{ name: "K线", markPoint: { data: state._v121BuildIosPts(vb, dz.start, dz.end) } }] });
        } catch (_) {}
      }, 100);
    });
    state.chartInst.off("click");
    state.chartInst.on("click", (p) => {
      if (state.chartMode !== "kline" || !p || !p.data || !p.data.trade) return;
      const d = p.data;
      window.HaoziTradeKLineHelper?.showTradeStrategySheet?.(d.trade, d.tradeSide || "buy", a, d.eIdx >= 0 ? () => { state.highlightTrade = { eIdx: d.eIdx, xIdx: d.xIdx >= d.eIdx ? d.xIdx : d.eIdx }; renderMainChart(); } : null);
    });
    state.chartInst.off("updateAxisPointer");
    state.chartInst.on("updateAxisPointer", (ev) => {
      if (!ev.axesInfo || !ev.axesInfo.length) return;
      const xInfo = ev.axesInfo.find((ax) => ax.axisDim === "x");
      if (!xInfo) return;
      const idx = xInfo.value;
      if (state.chartMode === "kline" && a.bars && a.bars[idx]) {
        if (readout) setReadoutParts(readout, fmtKlineParts(a.bars[idx]));
        if (document.body && document.body.classList.contains("v980-landscape-chart")) updateLandscapeHud("kline", a.bars[idx]);
      } else if (state.chartMode === "intraday") {
        const iPt = Array.isArray(state._intraSlotPts) ? state._intraSlotPts[idx] : (state.intraday && state.intraday.points && state.intraday.points[idx]);
        if (iPt) {
          if (readout) setReadoutParts(readout, fmtIntraParts(iPt, state._intraPrevClose));
          if (document.body && document.body.classList.contains("v980-landscape-chart")) updateLandscapeHud("intraday", iPt);
          if (state._lastIntraIdx !== idx) {
            state._lastIntraIdx = idx;
            const _nowH = Date.now();
            if (!state._lastIntraHapticTs || (_nowH - state._lastIntraHapticTs) >= 45) {
              state._lastIntraHapticTs = _nowH;
              if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("selection");
              else if (typeof Native !== "undefined" && Native && typeof Native.haptic === "function") Native.haptic("selection");
            }
          }
        }
      } else if (state.chartMode === "equity" && a.equity && a.equity[idx]) {
        if (readout) setReadoutParts(readout, fmtEqParts(a.equity[idx]));
        if (document.body && document.body.classList.contains("v980-landscape-chart")) updateLandscapeHud("equity", a.equity[idx]);
      }
    });
  }

  /* ---------- TAB 3: SUPERSTOCK RADAR R6 + QUALITY POOL ---------- */
  function bindPoolSubTab(sc) {
    sc.querySelectorAll("[data-psub]").forEach((b) => {
      b.onclick = () => {
        const nextSub = b.dataset.psub;
        const curNorm = state.poolSubTab === "autopilot" ? "autopilot" : "radar";
        if (!nextSub || nextSub === curNorm) return;
        state.poolSubTab = nextSub;
        Native.haptic("light");
        renderTopbar();
        if (nextSub === "autopilot") {
          if (state.poolPollTimer) { clearTimeout(state.poolPollTimer); state.poolPollTimer = null; }
          if (!state.autopilot && !state.apLoading && typeof loadIosAutopilot === "function") loadIosAutopilot(false);
          else renderBody();
        } else {
          if ((!state.pool || state.pool.status === "scanning") && !state.loadingPool) loadPool(false);
          else renderBody();
          if (!state.radar && !state.radarLoading && typeof loadRadar === "function") loadRadar(false);
        }
      };
    });
    sc.querySelectorAll("[data-rsrc]").forEach((b) => {
      b.onclick = () => {
        const nextSrc = b.dataset.rsrc === "global_etf" ? "global_etf" : "a_top20";
        if (nextSrc === state.radarSourceTab && state.poolSubTab === "radar") return;
        state.poolSubTab = "radar";
        state.radarSourceTab = nextSrc;
        Native.haptic("light");
        if (nextSrc === "global_etf") {
          if ((!state.pool || state.pool.status === "scanning") && !state.loadingPool) loadPool(false);
          else renderBody();
        } else {
          if (state.poolPollTimer) { clearTimeout(state.poolPollTimer); state.poolPollTimer = null; }
          if (!state.radar && !state.radarLoading) loadRadar(false);
          else renderBody();
        }
      };
    });
  }



  function buildIosAutopilotCopyText(plan) {
    if (!plan) return "";
    const mv = plan.market_verdict || {};
    const sm = plan.summary || {};
    const sells = plan.sell_orders || [];
    const buys = plan.buy_orders || [];
    const holds = plan.hold_plans || [];
    const lines = [
      `【浩子搞钱助手 · 智能领航指令单】${plan.as_of_date || ""}`,
      `大盘：${mv.headline || ""}`,
      `概况：卖 ${sm.sell_count || 0} 只 · 买 ${sm.buy_count || 0} 只 · 持 ${sm.hold_count || 0} 只 · 可用现金 ¥${Math.round(Number(sm.projected_cash || 0)).toLocaleString()}`,
    ];
    if (sells.length) {
      lines.push("", "【先卖】");
      sells.forEach((o, i) => lines.push(`${i + 1}. ${o.name}(${o.code}) ${o.action_label} ${o.sell_shares}股(${o.sell_lots}手) 参考¥${fmtPx(o.current_price, 2)}`));
    }
    if (buys.length) {
      lines.push("", "【再买】");
      buys.forEach((o, i) => lines.push(`${i + 1}. ${o.name}(${o.code}) 买${o.buy_shares}股(${o.buy_lots}手/${o.weight_pct}%仓) 参考¥${fmtPx(o.ref_price, 2)} 超过¥${fmtPx(o.max_chase_price, 2)}不追 跌破¥${fmtPx(o.init_stop_price, 2)}止损`));
    }
    if (holds.length) {
      lines.push("", "【现有持仓】");
      holds.forEach((h, i) => lines.push(`${i + 1}. ${h.name}(${h.code}) ${h.shares}股 现价¥${fmtPx(h.current_price, 2)} 跌破¥${fmtPx(h.stop_price, 2)}卖出`));
    }
    return lines.join("\n");
  }

  async function copyIosText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        Native.haptic("success");
        showToast("已复制今日指令单");
        return;
      }
    } catch (_) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      Native.haptic("success");
      showToast("已复制今日指令单");
    } catch (_) {
      showToast("当前环境暂不支持自动复制");
    }
  }

  async function loadIosAutopilot(forceRefresh) {
    if (state.apBusy) return { ok: false };
    if (state.apLoading && !forceRefresh) return { ok: false };
    const seq = (state.apLoadSeq = (state.apLoadSeq || 0) + 1);
    state.apLoading = true;
    state.apError = "";
    renderTopbar();
    if (!state.autopilot && state.tab === "pool" && state.poolSubTab === "autopilot") renderBody();
    let ok = false;
    try {
      const res = await api(`/api/autopilot/plan${forceRefresh ? "?refresh=1" : ""}`);
      if (seq !== state.apLoadSeq) return { ok: false };
      if (res && res.ok) {
        state.autopilot = res;
        state.apError = "";
        state.apInlineSyncKey = "";
        ok = true;
        window.HaoziLiveIsland?.refreshNow?.();
        if (typeof window.__v60SyncIosCockpit === "function") {
          try { window.__v60SyncIosCockpit(); } catch (_) {}
        }
      } else {
        state.apError = (res && res.error) ? (typeof res.error === "string" ? res.error : (res.error.message || JSON.stringify(res.error))) : "未能获取智能领航决策";
      }
    } catch (err) {
      if (seq !== state.apLoadSeq) return { ok: false };
      state.apError = err && err.message ? err.message : "加载智能领航决策失败";
    } finally {
      if (seq === state.apLoadSeq) {
        state.apLoading = false;
        renderTopbar();
        if (state.tab === "pool" && state.poolSubTab === "autopilot") renderBody();
        else if (isWatchView() && !document.querySelector(".is-reordering")) renderBody();
        else if (state.tab === "quote" && state.quoteSubTab !== "watch" && ok && state.analysis) {
          const _hNow = window.HaoziPlainUx?.findUserHolding?.(state.secid, [state.autopilot && state.autopilot.holdings, state.autopilot && state.autopilot.hold_plans, window.HaoziIosV15UI?.getPortfolioPositions?.()]);
          const _sigNow = _hNow && _hNow.qty > 0 ? `${_hNow.secid}|${_hNow.qty}|${_hNow.cost}|${_hNow.stop_price || ""}` : "";
          const _hasDomStrip = Boolean(document.querySelector("#hzQuoteSmartVerdict .hz-guardian-strip"));
          if (_sigNow !== (state._lastQuoteHoldSig || "") || _hasDomStrip !== Boolean(_sigNow)) {
            state._lastQuoteHoldSig = _sigNow;
            renderBody();
          }
        }
      }
    }
    return { ok };
  }

  async function postIosAutopilot(payload, okMsg) {
    if (state.apBusy) { showToast("正在同步上一笔操作，请稍候"); return; }
    state.apBusy = true;
    // Invalidate any stale in-flight read without blocking apLoading cleanup
    const postEpoch = (state.apLoadSeq = (state.apLoadSeq || 0) + 1);
    state.apLoading = false;
    renderTopbar();
    try {
      const res = await api("/api/autopilot/config", { method: "POST", body: JSON.stringify(payload) });
      if (postEpoch !== state.apLoadSeq) return;
      if (res && res.ok) {
        state.autopilot = res;
        state.apError = "";
        state.apInlineSyncKey = "";
        window.HaoziLiveIsland?.handleHoldingsChanged?.(Array.isArray(res.hold_plans) ? res.hold_plans : [], payload);
        try { window.HaoziEventBus?.emit?.("portfolio:changed", { source: "ios_autopilot", action: payload && payload.action ? String(payload.action) : "config" }); } catch (_) {}
        Native.haptic("success");
        if (okMsg) showToast(okMsg);
        if (state.tab === "pool" && state.poolSubTab === "autopilot") renderBody();
      } else if (res && res.error) {
        showToast(typeof res.error === "string" ? res.error : (res.error.message || JSON.stringify(res.error)));
      }
    } catch (err) {
      showToast(err && err.message ? err.message : "操作失败");
    } finally {
      state.apBusy = false;
      renderTopbar();
    }
  }

  function openIosAutopilotSheet(plan) {
    const cfg = plan.config || {};
    const holds = plan.hold_plans || [];
    const maxSlots = Number(cfg.max_slots) <= 3 ? 3 : (Number(cfg.max_slots) === 4 ? 4 : 5);
    const cush = Number(cfg.cushion_pct || 8);
    let confirmClear = false;
    const holdListHtml = holds.length ? holds.map((h) => `
      <div class="ap9-ios-sh-hrow">
        <span><b>${escHtml(h.name)}</b> <span class="mono" style="opacity:.7">${escHtml(h.code)} · ${h.shares}股</span></span>
        <button type="button" class="ios-btn sm ap9-ios-sh-rm" data-sid="${escHtml(h.secid)}">移除</button>
      </div>
    `).join("") : `<div class="well-k">暂无持仓记录</div>`;

    openSheet("智能领航 · 账户与持仓管理", `
      <div class="form-row">
        <label class="form-lbl">总资金与可用现金（元）</label>
        <div style="display:flex;gap:6px">
          <input type="number" class="ios-input" id="iosApCap" value="${Math.round(cfg.total_capital || 200000)}" min="10000" step="10000" placeholder="总资金">
          <input type="number" class="ios-input" id="iosApCash" value="${Math.round(cfg.cash || 0)}" min="0" step="1000" placeholder="可用现金">
        </div>
      </div>
      <div class="form-row">
        <label class="form-lbl">持股上限</label>
        <div class="seg" id="iosApSlotSeg">
          <button type="button" class="seg-btn ${maxSlots === 5 ? "active" : ""}" data-mslot="5">最多持 5 只（稳健）</button>
          <button type="button" class="seg-btn ${maxSlots === 3 ? "active" : ""}" data-mslot="3">最多持 3 只（精选）</button>
        </div>
      </div>
      <div class="form-row">
        <label class="form-lbl">利润安全垫开启线（推荐 8%）</label>
        <div class="seg" id="iosApCushSeg">
          <button type="button" class="seg-btn ${cush === 6 ? "active" : ""}" data-cush="6">6%</button>
          <button type="button" class="seg-btn ${cush === 8 ? "active" : ""}" data-cush="8">8% 推荐</button>
          <button type="button" class="seg-btn ${cush === 10 ? "active" : ""}" data-cush="10">10%</button>
        </div>
      </div>
      <button type="button" class="ios-btn primary" id="iosApSaveCap" style="width:100%;margin-bottom:14px">保存账户设置</button>
      <div class="form-row"><label class="form-lbl">手动录入已有持仓</label>
        <div style="display:flex;gap:6px;margin-bottom:6px"><input type="text" class="ios-input" id="iosApCode" placeholder="代码如 300502"><input type="text" class="ios-input" id="iosApName" placeholder="简称(可不填)"></div>
        <div style="display:flex;gap:6px"><input type="number" class="ios-input" id="iosApSh" placeholder="股数/枚数" step="any"><input type="number" class="ios-input" id="iosApPx" placeholder="成本价" step="any"></div>
      </div>
      <button type="button" class="ios-btn primary" id="iosApAddH" style="width:100%;margin-bottom:12px">+ 确认录入持仓</button>
      <div class="form-row"><label class="form-lbl">已记录持仓（${holds.length} 只）</label>${holdListHtml}</div>
      ${holds.length ? `<button type="button" class="ios-btn danger" id="iosApClearAll" style="width:100%;margin-top:8px">清空全部持仓并恢复现金</button>` : ""}
    `, {
      afterRender: (panel) => {
        let selSlot = maxSlots;
        let selCush = cush;
        const initCashStr = String(Math.round(cfg.cash || 0));
        panel.querySelectorAll("[data-mslot]").forEach((sb) => {
          sb.onclick = () => { selSlot = Number(sb.dataset.mslot || 5); panel.querySelectorAll("[data-mslot]").forEach((x) => x.classList.toggle("active", x === sb)); };
        });
        panel.querySelectorAll("[data-cush]").forEach((cb) => {
          cb.onclick = () => { selCush = Number(cb.dataset.cush || 8); panel.querySelectorAll("[data-cush]").forEach((x) => x.classList.toggle("active", x === cb)); };
        });
        panel.querySelector("#iosApSaveCap").onclick = () => {
          if (state.apBusy) return showToast("正在同步上一笔操作，请稍候");
          const val = Number(panel.querySelector("#iosApCap").value || 0);
          const rawCash = String(panel.querySelector("#iosApCash").value ?? "").trim();
          if (!Number.isFinite(val) || val < 10000) return showToast("总资金须不少于 10,000 元");
          if (rawCash !== "" && (!Number.isFinite(Number(rawCash)) || Number(rawCash) < 0)) return showToast("可用现金须为非负数字");
          const payload = { action: "update_settings", total_capital: val, max_slots: selSlot, cushion_pct: selCush };
          if (rawCash !== "" && rawCash !== initCashStr) payload.cash = Number(rawCash);
          closeSheet();
          postIosAutopilot(payload, "账户设置已更新");
        };
        panel.querySelector("#iosApAddH").onclick = () => {
          if (state.apBusy) return showToast("正在同步上一笔操作，请稍候");
          const code = (panel.querySelector("#iosApCode").value || "").trim();
          const name = (panel.querySelector("#iosApName").value || "").trim();
          const sh = Number(panel.querySelector("#iosApSh").value || 0);
          const px = Number(panel.querySelector("#iosApPx").value || 0);
          const isCr = (window.HaoziBackend && typeof window.HaoziBackend.parseSecid === "function" ? window.HaoziBackend.parseSecid(code).region === "CRYPTO" : false) || /^crypto\./i.test(code) || /^[A-Z0-9]{2,12}(USDT|USDC|USD)$/i.test(code) || /^(BTC|ETH|SOL|BNB|XRP|DOGE|ADA|AVAX|DOT|LINK|LTC|SHIB|PEPE|SUI|TON|TRX|UNI|AAVE|ARB|OP)$/i.test(code); const shOk = isCr ? (Number.isFinite(sh) && sh > 0 && sh <= 1e9) : (Number.isFinite(sh) && sh > 0 && Number.isInteger(sh));
          if (!code || !shOk || !Number.isFinite(px) || px <= 0) return showToast(isCr ? "请填写完整代码、正数份额(≤10亿)与有效成本价" : "请填写完整代码、正整数股数与有效成本价");
          closeSheet();
          const submitCode = (isCr && !/^crypto\./i.test(code)) ? ("crypto." + code.toUpperCase().replace(/(USDT|USDC|USD)$/i, "")) : code;
          postIosAutopilot({ action: "add_holding", code: submitCode, name, shares: sh, entry_price: px }, "已录入实盘持仓");
        };
        panel.querySelectorAll(".ap9-ios-sh-rm").forEach((rb) => {
          rb.onclick = () => { if (state.apBusy) return showToast("正在同步上一笔操作，请稍候"); closeSheet(); postIosAutopilot({ action: "remove_holding", secid: rb.dataset.sid }, "已移除该持仓"); };
        });
        const clrBtn = panel.querySelector("#iosApClearAll");
        if (clrBtn) {
          clrBtn.onclick = () => {
            if (state.apBusy) return showToast("正在同步上一笔操作，请稍候");
            if (!confirmClear) { confirmClear = true; clrBtn.textContent = "再次点击确认清空全部持仓"; return; }
            const removedSecids = (plan?.hold_plans || []).map((h) => h.secid || h.code).filter(Boolean);
            closeSheet();
            postIosAutopilot({ action: "clear_holdings", removedSecids }, "已清空全部持仓");
          };
        }
      }
    });
  }

  function renderAutopilotSubView(sc, segHtml) {
    const plan = state.autopilot;
    if (!plan) {
      if (state.apError) {
        sc.innerHTML = segHtml + `<div class="gcard"><div class="gcard-title">${window.HaoziIcons ? window.HaoziIcons.svg("compass") : ""}智能领航加载失败</div><div class="well-k" style="margin:8px 0 12px">${escHtml(state.apError)}</div><button type="button" class="ios-btn primary" id="btnApRetryIos" style="width:100%">重新加载</button></div>`;
        bindPoolSubTab(sc);
        const retryBtn = sc.querySelector("#btnApRetryIos");
        if (retryBtn) retryBtn.onclick = () => loadIosAutopilot(true);
        return;
      }
      sc.innerHTML = segHtml + `<div class="gcard"><div class="gcard-title">${window.HaoziIcons ? window.HaoziIcons.svg("compass") : ""}正在生成智能领航决策指令…</div><div class="skel" style="margin-top:12px;height:68px"></div></div>`;
      bindPoolSubTab(sc);
      return;
    }

    const mv = plan.market_verdict || {};
    const sm = plan.summary || {};
    const cfg = plan.config || {};
    const sells = plan.sell_orders || [];
    const buys = plan.buy_orders || [];
    const adds = plan.add_orders || [];
    const holds = plan.hold_plans || [];
    const sl7 = plan.seven_layer || null;
    const execMode = (sl7 && sl7.exec_mode) || cfg.exec_mode || "d14a_real_champ";
    const maxSlots = Number(cfg.max_slots) <= 3 ? 3 : (Number(cfg.max_slots) === 4 ? 4 : 5);
    const targetSlots = Math.max(0, Math.min(maxSlots, Number(mv.target_slots ?? maxSlots)));
    const cushionPct = Number(cfg.cushion_pct || 6);
    const todoCount = sells.length + buys.length + adds.length;
    const v80IosCard = sl7 ? `
      <div class="gcard v80-ios-card">
        <div class="v80-ios-strip">
          <span class="v80-ios-pill ${sl7.l1_perception?.ok && !sl7.l1_perception?.is_stale ? "ok" : "warn"}">行情${escHtml(sl7.l1_perception?.is_stale ? "偏旧" : (sl7.l1_perception?.status || "正常"))}</span>
          <span class="v80-ios-pill ok">趋势优选</span>
          <span class="v80-ios-pill ${sl7.l4_risk?.equity_brake_active ? "warn" : "ok"}">${sl7.l4_risk?.equity_brake_active ? "回撤保护中" : "风控正常"}</span>
          <span class="v80-ios-pill ${sl7.l7_compliance?.status === "PASS" ? "ok" : "warn"}">今日限额 ${sl7.l7_compliance?.daily_orders_used ?? 0}/${sl7.l7_compliance?.daily_orders_cap ?? 4}</span>
        </div>
        <div class="seg" id="v80IosModeSeg" style="margin-top:8px">
          <button type="button" class="seg-btn ${(execMode === "d14a_real_champ" || execMode === "r20c_pyramid") ? "active" : ""}" data-v80-imode="d14a_real_champ">精选进攻（最多持 3 只）</button>
          <button type="button" class="seg-btn ${(execMode === "d14b_low_dd" || execMode === "r20b_high_win") ? "active" : ""}" data-v80-imode="d14b_low_dd">分散稳健（最多持 4 只）</button>
        </div>
        ${adds.length ? adds.map((a) => `<div class="well" style="margin-top:8px;font-size:12px"><strong>确认加仓 ${escHtml(a.name)}</strong> (${escHtml(a.code)}) · +${a.buy_shares}股 · 参考 ¥${Number(a.ref_price).toFixed(2)}</div>`).join("") : ""}
      </div>` : "";

    const pips = [];
    holds.forEach((h) => pips.push(h.cushion_active ? "is-cushion" : "is-hold"));
    buys.forEach(() => pips.push("is-buy"));
    while (pips.length < maxSlots) pips.push((!mv.should_trade || pips.length >= targetSlots) ? "is-locked" : "is-free");
    const pipsHtml = pips.slice(0, Math.max(maxSlots, holds.length)).map((c) => `<i class="ap9-ios-pip ${c}"></i>`).join("");

    const whyText = [
      mv.index_score_6 != null ? `趋势 ${mv.index_score_6}/6` : null,
      mv.breadth_ma50_pct != null ? `全市场强势占比 ${Number(mv.breadth_ma50_pct).toFixed(0)}%` : null,
      `上限 ${targetSlots}/${maxSlots} 只`,
      `安全垫 ${cushionPct}%`,
    ].filter(Boolean).join(" · ");

    const offlineBannerHtml = plan.offline_fallback
      ? `<div class="gcard ap9-ios-calm" style="border-color:var(--warn, #f2ad36);margin-bottom:8px"><span>${window.HaoziIcons ? window.HaoziIcons.svg("warn", "hz-ico-warn") : ""}</span><div style="flex:1;font-size:12px">桌面端暂时离线，当前展示本机账本（${escHtml(plan.error_hint || "请确认局域网同步状态")}）</div></div>`
      : "";
    const mb = plan.mobile_brief || {};
    const pa = plan.primary_action || mb.primary_action || {
      level: sells.some((x) => x.action === "SELL_ALL") ? "danger" : (todoCount > 0 ? "warn" : "safe"),
      action_type: todoCount > 0 ? "TODO" : (holds.length ? "HOLD" : "WAIT"),
      title: todoCount > 0 ? `今日待办 ${todoCount} 笔，请优先核对` : (holds.length ? "持仓健康，继续沿止损线持有" : "大盘观望期，保持空仓纪律"),
      reason: mv.headline || "按策略纪律执行",
      cta_label: todoCount > 0 ? "查看今日待办" : "查看持仓明细",
      target_secid: holds[0] ? holds[0].secid : "",
    };
    const worstSummary = String(plan.worst_buffer_summary || mb.worst_buffer_summary || (holds.length ? `核心持仓 ${holds.length} 只` : "当前空仓无止损警报"));
    const riskLevel = String(mb.risk_level || (pa.level === "danger" ? "danger" : (pa.level === "warn" ? "warn" : "safe")));
    const hc = mb.health_counts || {
      total: holds.length,
      safe: holds.filter((h) => !h.health_radar || (h.health_radar.stop_health && h.health_radar.stop_health.status === "safe")).length,
      warn: holds.filter((h) => h.health_radar && h.health_radar.stop_health && h.health_radar.stop_health.status === "warn").length,
      danger: holds.filter((h) => h.health_radar && h.health_radar.stop_health && h.health_radar.stop_health.status === "danger").length,
      locked: holds.filter((h) => h.cushion_active || h.halved).length,
      stagnant: holds.filter((h) => h.stagnant_warn).length,
    };

    if (window.HaoziNative && typeof window.HaoziNative.syncWidgetSnapshot === "function") {
      try {
        const wlList = Array.isArray(state.watchlist) ? state.watchlist : [];
        const wlMap = new Map(wlList.map((w) => [String(w && w.secid || "").trim(), w]));
        const sigMap = new Map();
        ((state.monitor && Array.isArray(state.monitor.states)) ? state.monitor.states : []).forEach((ms) => { if (ms && ms.secid) sigMap.set(String(ms.secid).trim(), { act: String(ms.action || ""), lbl: String(ms.action_label || "") }); });
        (Array.isArray(plan.buy_orders) ? plan.buy_orders : []).forEach((o) => { if (o && o.secid) sigMap.set(String(o.secid).trim(), { act: "BUY", lbl: "买点" }); });
        (Array.isArray(plan.sell_orders) ? plan.sell_orders : []).forEach((o) => { if (o && o.secid) sigMap.set(String(o.secid).trim(), { act: "SELL", lbl: "卖点" }); });
        const posSources = holds.length
          ? holds
          : (Array.isArray(plan.positions) ? plan.positions : (Array.isArray(state.portfolio) ? state.portfolio : []));
        const widgetItems = [];
        const seenWidgetSids = new Set();
        for (const h of posSources) {
          if (widgetItems.length >= 6) break;
          const sid = String((h && h.secid) || "").trim();
          if (!sid || seenWidgetSids.has(sid)) continue;
          seenWidgetSids.add(sid);
          const wRef = wlMap.get(sid);
          const qsRef = window.HaoziQuoteStore?.get?.(sid);
          const px = Number((qsRef && Number(qsRef.price) > 0 ? qsRef.price : null) ?? h.current_price ?? h.price ?? (wRef && wRef.price) ?? 0) || 0;
          const stopPx = Number(h.stop_price ?? h.stopPrice ?? 0) || 0;
          const bufPct = (px > 0 && stopPx > 0) ? ((px - stopPx) / px) * 100 : (Number(h.stop_buffer_pct ?? h.bufferPct ?? 0) || 0);
          const chg = Number((qsRef && qsRef.change_pct != null ? qsRef.change_pct : null) ?? h.change_pct ?? (wRef && wRef.change_pct) ?? 0) || 0;
          widgetItems.push({
            secid: sid,
            name: String(h.name || (wRef && wRef.name) || h.code || sid),
            price: px,
            changePct: chg,
            stopPrice: stopPx,
            bufferPct: Number.isFinite(bufPct) ? Number(bufPct.toFixed(2)) : 0,
            signalAction: (h.stop_hit || (sigMap.get(sid) && sigMap.get(sid).act.toUpperCase().includes("SELL"))) ? "SELL" : ((sigMap.get(sid) && sigMap.get(sid).act.toUpperCase().includes("BUY")) ? "BUY" : "HOLD"),
            signalLabel: h.stop_hit ? "破位卖" : String((sigMap.get(sid) && sigMap.get(sid).lbl) || h.action_label || (stopPx > 0 ? "持有" : "观望")).slice(0, 4),
          });
        }
        for (const w of wlList) {
          if (widgetItems.length >= 6) break;
          const sid = String((w && w.secid) || "").trim();
          if (!sid || seenWidgetSids.has(sid)) continue;
          seenWidgetSids.add(sid);
          const qsW = window.HaoziQuoteStore?.get?.(sid);
          const px = Number((qsW && Number(qsW.price) > 0 ? qsW.price : null) ?? w.price ?? w.current_price ?? 0) || 0;
          const stopPx = Number(w.stop_price ?? w.stopPrice ?? 0) || 0;
          const bufPct = (px > 0 && stopPx > 0) ? ((px - stopPx) / px) * 100 : (Number(w.stop_buffer_pct ?? w.bufferPct ?? 0) || 0);
          widgetItems.push({
            secid: sid,
            name: String(w.name || w.code || sid),
            price: px,
            changePct: Number((qsW && qsW.change_pct != null ? qsW.change_pct : null) ?? w.change_pct ?? w.pct ?? 0) || 0,
            stopPrice: stopPx,
            bufferPct: Number.isFinite(bufPct) ? Number(bufPct.toFixed(2)) : 0,
            signalAction: (sigMap.get(sid) && sigMap.get(sid).act.toUpperCase().includes("BUY")) ? "BUY" : ((sigMap.get(sid) && sigMap.get(sid).act.toUpperCase().includes("SELL")) ? "SELL" : "WAIT"),
            signalLabel: String((sigMap.get(sid) && sigMap.get(sid).lbl) || "观望").slice(0, 4),
          });
        }
        const _wSnap = {
          updatedAt: String(mb.updated_at || plan.as_of_date || ""),
          marketHeadline: String(mv.headline || "平稳"),
          marketScore: Number(mv.index_score_6 || 0),
          targetSlots: Number(targetSlots || 0),
          todoCount: Number(todoCount || 0),
          topHoldingSummary: holds.length ? `${holds[0].name} (${holds[0].code}) ${Number(holds[0].pnl_pct || 0) >= 0 ? "+" : ""}${Number(holds[0].pnl_pct || 0).toFixed(1)}%` : "当前空仓",
          stopLineSummary: worstSummary,
          primaryAction: String(pa.title || ""),
          riskLevel,
          worstBufferSummary: worstSummary,
          isOffline: Boolean(plan.offline_fallback),
          colorMode: state.colorScheme || "cn",
          items: widgetItems,
        };
        state._lastWidgetSnap = _wSnap;
        state._lastWidgetSyncAt = Date.now();
        window.HaoziNative.syncWidgetSnapshot(_wSnap);
      } catch (_) {}
    }
    let todoCardHtml = offlineBannerHtml + v80IosCard;
    if (todoCount === 0) {
      const needScan = Boolean(mv.need_r6_scan || mv.level === "idle");
      const calmMsg = needScan
        ? "今日尚未更新全市场扫描，暂不发新买单；先扫描一次获取实时市场状态与强势候选。"
        : (mv.should_trade ? "今日无需买卖，守好下方持仓止损线即可。" : "大盘偏弱，今日暂停新买，守好持仓底线即可。");
      const calmAction = needScan
        ? `<button type="button" class="ios-btn sm primary" id="btnApScanR6Ios">扫描候选股</button>`
        : (holds.length ? `<button type="button" class="ios-btn sm" id="btnApCopyIos">复制底线</button>` : "");
      todoCardHtml += `<div class="gcard ap9-ios-calm"><span>${window.HaoziIcons ? window.HaoziIcons.svg(needScan ? "search" : (mv.should_trade ? "dot" : "pause")) : ""}</span><div style="flex:1">${escHtml(calmMsg)}</div>${calmAction}</div>`;
    } else {
      const fmtApPx = (v, sid) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) return "--"; const isCr = /^crypto\./i.test(String(sid || "")); const dec = n < 0.01 ? 8 : (n < 1 ? 6 : (isCr && n < 100 ? 4 : 2)); return n.toFixed(dec); };
      const sellHtml = sells.map((o) => {
        const ikey = `sell:${o.secid}`;
        const open = state.apInlineSyncKey === ikey;
        const oSym = currencySym(o.region || o.currency, o.secid || o.code);
        const curStr = fmtApPx(o.current_price, o.secid || o.code);
        return `
          <div class="well ap9-ios-row">
            <div class="ap-ios-top">
              <button type="button" class="ap-ios-stock-btn" data-jump-sid="${escHtml(o.secid)}"><span class="badge sell">先卖</span> <b>${escHtml(o.name)}</b> <span class="mono" style="opacity:.7">${escHtml(o.code)}</span></button>
              <span class="mono" style="font-size:12.5px"><b>${o.sell_shares}股</b> (${o.sell_lots}手)</span>
            </div>
            <div class="well-k" style="margin:2px 0 6px">${escHtml(o.reason)}</div>
            <div class="ap-ios-foot">
              <span class="mono" style="font-size:12px;opacity:.8">参考 ${oSym}${curStr} · 回笼 ¥${Math.round(Number(o.est_proceeds || 0)).toLocaleString()}</span>
              <button type="button" class="ios-btn sm danger ap9-ios-open" data-ikey="${escHtml(ikey)}">${open ? "收起" : "记一笔已卖"}</button>
            </div>
            ${open ? `
              <div class="ap9-ios-confirm">
                <input type="number" class="ios-input ap9-ic-px" value="${curStr === "--" ? "" : curStr}" step="any" placeholder="成交价">
                <input type="number" class="ios-input ap9-ic-sh" value="${o.sell_shares}" step="any" placeholder="股数">
                <button type="button" class="ios-btn sm primary ap9-ic-go" data-mode="sell" data-sid="${escHtml(o.secid)}" data-name="${escHtml(o.name)}">确认</button>
              </div>` : ""}
          </div>`;
      }).join("");
      const divHtml = (sells.length && buys.length) ? `<div class="ap9-ios-div">先卖回笼约 ¥${Math.round(Number(sm.est_sell_proceeds || 0)).toLocaleString()}，再按以下计划买入</div>` : "";
      const buyHtml = buys.map((o) => {
        const ikey = `buy:${o.secid}`;
        const open = state.apInlineSyncKey === ikey;
        const oSym = currencySym(o.region || o.currency, o.secid || o.code);
        const refStr = fmtApPx(o.ref_price, o.secid || o.code);
        return `
          <div class="well ap9-ios-row">
            <div class="ap-ios-top">
              <button type="button" class="ap-ios-stock-btn" data-jump-sid="${escHtml(o.secid)}"><span class="badge buy">再买 ${o.weight_pct}%</span> <b>${escHtml(o.name)}</b> <span class="mono" style="opacity:.7">${escHtml(o.code)}</span></button>
              <span class="mono" style="font-size:12.5px"><b>${o.buy_shares}股</b> (${o.buy_lots}手)</span>
            </div>
            ${o.sector_fit && o.sector_fit.label ? `<div class="v90-ios-sf-row"><span class="v90-ios-sf is-${escHtml(o.sector_fit.level || 'mid')}">${escHtml(o.sector_fit.label)}</span></div>` : ""}
            <div class="well-k" style="margin:2px 0 4px">${escHtml(o.reason)}</div>
            <div class="ap-ios-chips mono"><span>参考 ${oSym}${refStr}</span><span>超过 ${oSym}${fmtApPx(o.max_chase_price, o.secid || o.code)} 不追</span><span>跌破 ${oSym}${fmtApPx(o.init_stop_price, o.secid || o.code)} 止损</span></div>
            <div class="ap-ios-foot">
              <span class="mono" style="font-size:12px;opacity:.8">预计 ¥${Math.round(Number(o.est_cost || 0)).toLocaleString()}</span>
              <button type="button" class="ios-btn sm primary ap9-ios-open" data-ikey="${escHtml(ikey)}">${open ? "收起" : "记一笔已买"}</button>
            </div>
            ${open ? `
              <div class="ap9-ios-confirm">
                <input type="number" class="ios-input ap9-ic-px" value="${refStr === "--" ? "" : refStr}" step="any" placeholder="成交价">
                <input type="number" class="ios-input ap9-ic-sh" value="${o.buy_shares}" step="any" placeholder="股数">
                <button type="button" class="ios-btn sm primary ap9-ic-go" data-mode="buy" data-sid="${escHtml(o.secid)}" data-name="${escHtml(o.name)}">确认</button>
              </div>` : ""}
          </div>`;
      }).join("");
      todoCardHtml += `
        <div class="gcard" id="apTodoSection">
          <div class="gcard-hd"><div class="gcard-title">今日待办（${todoCount} 笔）</div><button type="button" class="ios-btn sm" id="btnApCopyIos">复制清单</button></div>
          ${sellHtml}${divHtml}${buyHtml}
        </div>`;
    }

    const healthOverviewBar = holds.length ? `
      <div class="hz-health-overview-bar" id="hzHoldHealthBar">
        <span class="hz-ho-pill is-safe">${window.HaoziIcons ? window.HaoziIcons.svg("shield") : ""}安全 ${hc.safe || 0}</span>
        <span class="hz-ho-pill ${(hc.danger || 0) > 0 ? "is-danger" : "is-warn"}">${window.HaoziIcons ? window.HaoziIcons.svg("warn", "hz-ico-warn") : ""}警戒 ${(hc.warn || 0) + (hc.danger || 0)}</span>
        <span class="hz-ho-pill is-lock">${window.HaoziIcons ? window.HaoziIcons.svg("lock") : ""}锁利 ${hc.locked || 0}</span>
        <span class="hz-ho-pill ${(hc.stagnant || 0) > 0 ? "is-warn" : "is-neutral"}">⏱ 滞涨 ${hc.stagnant || 0}</span>
      </div>` : "";

    const holdHtml = holds.length ? holds.map((h) => {
      const curPx = Number(h.current_price || 0);
      const stopPx = Number(h.stop_price || 0);
      const pnlPct = Number(h.pnl_pct || 0);
      const safeDist = (h.stop_buffer_pct != null && Number.isFinite(Number(h.stop_buffer_pct)))
        ? Number(h.stop_buffer_pct)
        : (curPx > 0 && stopPx > 0 ? ((curPx - stopPx) / curPx) * 100 : 0);
      const cProg = Math.max(0, Math.min(100, Number(h.cushion_progress_pct || 0)));
      const hr = h.health_radar || null;
      const hrScore = hr && hr.health_score != null ? Number(hr.health_score) : null;
      const stopSt = (hr && hr.stop_health && hr.stop_health.status) || (safeDist <= 0 ? "danger" : (safeDist < 2.0 ? "warn" : "safe"));
      const traceArr = Array.isArray(h.audit_trace) ? h.audit_trace : [];
      const hSym = currencySym(h.region || h.currency, h.secid || h.code);
      const isCrH = /^crypto\./i.test(String(h.secid || h.code || ""));
      const fmtHoldPx = (v) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) return "--"; const dec = n < 0.01 ? 8 : (n < 1 ? 6 : (isCrH && n < 100 ? 4 : 2)); return n.toFixed(dec); };
      return `
        <div class="well ap9-ios-row hz-hold-card is-${escHtml(stopSt)}">
          <div class="ap-ios-top">
            <button type="button" class="ap-ios-stock-btn" data-jump-sid="${escHtml(h.secid)}"><b>${escHtml(h.name)}</b> <span class="mono" style="opacity:.7">${escHtml(h.code)} · ${h.shares}${isCrH ? "枚" : "股"}</span></button>
            <div class="mono" style="text-align:right"><b class="${pnlPct >= 0 ? "c-up" : "c-down"}">${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(2)}%</b><div style="font-size:12px;opacity:.7">${hSym}${fmtHoldPx(curPx)}</div></div>
          </div>
          <div class="ap-ios-cush-row">
            <span class="mono" style="font-size:12px">跌破 <b>${hSym}${fmtHoldPx(stopPx)}</b> 卖 (${safeDist >= 0 ? "+" : ""}${safeDist.toFixed(1)}%)</span>
            <div class="ap-ios-cush-bar"><div class="ap-ios-cush-fill ${h.cushion_active ? "is-active" : ""}" style="width:${cProg}%"></div></div>
            <span style="font-size:12px;opacity:.85">${h.cushion_active ? "安全垫已开" : `${cProg}%`}</span>
          </div>
          <div class="hz-hold-meta-row">
            ${hrScore != null ? `<span class="hz-wbadge ${stopSt === "danger" ? "is-danger" : (stopSt === "warn" ? "is-warn" : "is-hold")}">体检 ${hrScore}分</span>` : ""}
            ${h.stagnant_warn ? `<span class="hz-wbadge is-warn">⏱ 15日滞涨 (${h.hold_days || 15}天)</span>` : (h.hold_days > 0 ? `<span class="hz-wbadge is-neutral">已持 ${h.hold_days} 天</span>` : "")}
            ${h.sector ? `<span class="hz-wbadge is-neutral">${escHtml(h.sector)}</span>` : ""}
          </div>
          ${h.hold_until ? `<div class="hz-hold-until">${escHtml(h.hold_until)}</div>` : ""}
          ${traceArr.length ? `<details class="hz-audit-details"><summary>决策依据 (${traceArr.length})</summary><ul class="hz-audit-list">${traceArr.map((t) => `<li>${escHtml(t)}</li>`).join("")}</ul></details>` : ""}
        </div>`;
    }).join("") : `<div class="empty-box" style="padding:10px 0"><div style="margin-bottom:8px">还没有录入持仓，录完后会自动盯紧每只股票的止损线</div><button type="button" class="ios-btn sm primary" id="btnEmptyAddHold">+ 设本金 / 录持仓</button></div>`;

    const onboardCardHtml = !lsGet("hz_onboarded", "") ? `
      <div class="gcard" id="hzOnboardCard" style="border-color:var(--accent, #7CA7C8)">
        <div class="gcard-hd" style="margin-bottom:6px">
          <div class="gcard-title">新手 3 步快速上手</div>
          <button type="button" class="ios-btn sm" id="btnDismissOnboard">我知道了</button>
        </div>
        <div style="display:grid;gap:6px;font-size:12.5px;color:var(--text-secondary);line-height:1.5">
          <div><b>① 设本金录持仓</b>：点下方「设置」填投入本金和现有持仓</div>
          <div><b>② 看买卖与止损</b>：每天看今日买卖指令，跌破止损线及时卖出</div>
          <div><b>③ 加自选开提醒</b>：把关注股票加自选，盘中自动盯盘提醒</div>
        </div>
      </div>` : "";

    const mobileBriefCardHtml = `
      <div class="gcard hz-brief-card ap-ios-hero is-${escHtml(riskLevel)}" id="hzMobileBriefCard" data-aplevel="${escHtml(mv.level || "idle")}">
        <div class="hz-brief-top">
          <span class="hz-brief-session">${window.HaoziIcons ? window.HaoziIcons.weatherSvg(mv.weather_level || "partly") : ""}${escHtml(mb.session_label || "今日领航简报")}${plan.as_of_date ? ` · ${escHtml(plan.as_of_date)}` : ""}</span>
          <div style="display:flex;gap:6px;flex-shrink:0">
            <button type="button" class="ios-btn sm" id="btnApOpenDailyBrief">${window.HaoziIcons ? window.HaoziIcons.svg("list") : ""}复盘</button>
            <button type="button" class="ios-btn sm" id="btnApSettingsIos">设置</button>
          </div>
        </div>
        <div class="hz-brief-mkt">${escHtml(mb.market_one_liner || mv.headline || "大盘环境监测中")}</div>
        <div class="hz-brief-grid mono">
          <div class="hz-bg-cell"><div class="hz-bg-k">今日待办</div><div class="hz-bg-v">${todoCount} 笔</div></div>
          <div class="hz-bg-cell"><div class="hz-bg-k">可用现金</div><div class="hz-bg-v">¥${Math.round((sm.projected_cash || 0) / 1000) / 10}万</div></div>
          <div class="hz-bg-cell"><div class="hz-bg-k">持仓仓位</div><div class="hz-bg-v">${holds.length}/${maxSlots} ${pipsHtml}</div></div>
        </div>
        <div class="hz-brief-buf">${escHtml(worstSummary)}</div>
        <div class="hz-primary-action is-${escHtml(pa.level || riskLevel)}">
          <div class="hz-pa-copy">
            <div class="hz-pa-kicker">今日唯一主行动</div>
            <div class="hz-pa-title">${escHtml(pa.title || "")}</div>
            <div class="hz-pa-reason">${escHtml(pa.reason || "")}</div>
          </div>
          <button type="button" class="ios-btn sm ${pa.level === "danger" ? "danger" : "primary"}" id="btnApPrimaryCta" style="flex-shrink:0">${escHtml(pa.cta_label || "立即查看")}</button>
        </div>
        <div class="ap9-ios-strip mono">
          <span>${window.HaoziIcons ? window.HaoziIcons.weatherSvg(mv.weather_level || "partly") : ""}${escHtml(mv.sub || mv.headline || "纪律优先")}</span>
          <button type="button" class="ap9-ios-why-btn" id="btnApWhyIos">${state.apShowWhy ? "收起 ▴" : "依据 ▾"}</button>
        </div>
        ${state.apShowWhy ? `<div class="well-k mono" style="margin-top:6px;font-size:12px">${escHtml(whyText)}</div>` : ""}
      </div>
    `;

    sc.innerHTML = segHtml + onboardCardHtml + mobileBriefCardHtml + `
      ${todoCardHtml}

      ${(() => {
        const l3Skip = Array.isArray(plan.skipped_overheat) ? plan.skipped_overheat : ((plan.seven_layer && plan.seven_layer.l3_execution && Array.isArray(plan.seven_layer.l3_execution.skipped_overheat)) ? plan.seven_layer.l3_execution.skipped_overheat : []);
        const l4Skip = Array.isArray(plan.skipped_sector_cap) ? plan.skipped_sector_cap : ((plan.seven_layer && plan.seven_layer.l4_risk && Array.isArray(plan.seven_layer.l4_risk.skipped_sector_cap)) ? plan.seven_layer.l4_risk.skipped_sector_cap : []);
        const totalSkipped = l3Skip.length + l4Skip.length;
        if (!totalSkipped) return "";
        const rows = [
          ...l3Skip.map((x) => `<li><b>${escHtml((x && (x.name || x.code)) || "候选标的")}</b>：${escHtml((x && x.reason) || "短期涨幅过高，防追高已过滤")}</li>`),
          ...l4Skip.map((x) => `<li><b>${escHtml((x && (x.name || x.code)) || "候选标的")}</b>：${escHtml((x && x.reason) || "同板块已达上限，风控自动过滤")}</li>`),
        ].join("");
        return `<div class="gcard" id="apRiskFilterCard"><details class="hz-audit-details"><summary>${window.HaoziIcons ? window.HaoziIcons.svg("shield") : ""}风控已自动过滤 ${totalSkipped} 只候选（防追高 ${l3Skip.length} / 同板块上限 ${l4Skip.length}）</summary><ul style="margin:6px 0 0;padding-left:18px;font-size:12px;color:var(--text-secondary);line-height:1.55">${rows}</ul></details></div>`;
      })()}

      <div class="gcard" id="apHoldSection">
        <div class="gcard-hd"><div class="gcard-title">我的持仓（${holds.length} 只）</div><button type="button" class="ios-btn sm primary" id="btnApManualIos">+ 录持仓</button></div>
        ${healthOverviewBar}
        ${holdHtml}
      </div>
    `;
    bindPoolSubTab(sc);
    const dismissOnboardBtn = document.getElementById("btnDismissOnboard");
    if (dismissOnboardBtn) {
      dismissOnboardBtn.onclick = () => {
        lsSet("hz_onboarded", "1");
        Native.haptic("light");
        renderBody();
      };
    }
    const emptyHoldBtn = document.getElementById("btnEmptyAddHold");
    if (emptyHoldBtn) emptyHoldBtn.onclick = () => openIosAutopilotSheet(plan);
    document.getElementById("btnApSettingsIos").onclick = () => openIosAutopilotSheet(plan);
    document.getElementById("btnApManualIos").onclick = () => openIosAutopilotSheet(plan);
    document.getElementById("btnApWhyIos").onclick = () => { state.apShowWhy = !state.apShowWhy; renderBody(); };
    const cpBtn = document.getElementById("btnApCopyIos");
    if (cpBtn) cpBtn.onclick = () => copyIosText(buildIosAutopilotCopyText(plan));
    const scanBtn = document.getElementById("btnApScanR6Ios");
    if (scanBtn) scanBtn.onclick = () => { state.poolSubTab = "radar"; state.radarSourceTab = "a_top20"; renderTopbar(); renderBody(); loadRadar(true); };
    const dailyBriefBtn = document.getElementById("btnApOpenDailyBrief");
    if (dailyBriefBtn) dailyBriefBtn.onclick = () => { Native.haptic("light"); if (typeof openDailyBriefSheet === "function") openDailyBriefSheet(); };
    const primaryCtaBtn = document.getElementById("btnApPrimaryCta");
    if (primaryCtaBtn) {
      primaryCtaBtn.onclick = () => {
        Native.haptic("medium");
        const actType = String(pa.action_type || "");
        if (actType === "SCAN_RADAR") {
          state.poolSubTab = "radar"; state.radarSourceTab = "a_top20"; renderTopbar(); renderBody(); loadRadar(true);
        } else if (["SELL_ALL", "SELL_HALF", "BUY", "ADD_ON", "TODO"].includes(actType)) {
          const tdEl = document.getElementById("apTodoSection");
          if (tdEl && typeof tdEl.scrollIntoView === "function") tdEl.scrollIntoView({ behavior: "smooth", block: "start" });
          else if (pa.target_secid) openStockInQuote(pa.target_secid);
        } else if (pa.target_secid) {
          openStockInQuote(pa.target_secid);
        } else {
          const hdEl = document.getElementById("apHoldSection");
          if (hdEl && typeof hdEl.scrollIntoView === "function") hdEl.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      };
    }
    sc.querySelectorAll("#v80IosModeSeg [data-v80-imode]").forEach((btn) => {
      btn.onclick = () => {
        const mode = btn.getAttribute("data-v80-imode");
        if (!mode || mode === execMode) return;
        postIosAutopilot({ action: "update_settings", exec_mode: mode }, mode === "d14a_real_champ" ? "已切换为「精选进攻（最多持 3 只）」" : "已切换为「分散稳健（最多持 4 只）」");
      };
    });
    sc.querySelectorAll(".ap-ios-stock-btn").forEach((b) => {
      b.onclick = () => {
        const sid = b.dataset.jumpSid;
        if (!sid) return;
        const hit = [...buys, ...holds, ...sells].find((x) => x && x.secid === sid);
        if (hit && typeof openRadarStockInQuote === "function") {
          openRadarStockInQuote({
            secid: hit.secid, code: hit.code, name: hit.name,
            stopPrice: Number(hit.init_stop_price || hit.stop_price || hit.tight_stop || 0) || null,
            maxBuyPrice: Number(hit.max_chase_price || 0) || null,
          });
        } else {
          openStockInQuote(sid);
        }
      };
    });
    sc.querySelectorAll(".ap9-ios-open").forEach((b) => {
      b.onclick = () => { state.apInlineSyncKey = (state.apInlineSyncKey === b.dataset.ikey) ? "" : b.dataset.ikey; renderBody(); };
    });
    sc.querySelectorAll(".ap9-ic-go").forEach((b) => {
      b.onclick = () => {
        const box = b.closest(".ap9-ios-confirm");
        const px = Number(box && box.querySelector(".ap9-ic-px") ? box.querySelector(".ap9-ic-px").value : 0);
        const sh = Number(box && box.querySelector(".ap9-ic-sh") ? box.querySelector(".ap9-ic-sh").value : 0);
        if (!(px > 0) || !(sh > 0)) return showToast("请填写有效成交价与股数");
        if (b.dataset.mode === "sell") postIosAutopilot({ action: "execute_sell", secid: b.dataset.sid, shares: sh, price: px }, `已记一笔卖出 ${b.dataset.name}`);
        else postIosAutopilot({ action: "execute_buy", secid: b.dataset.sid, name: b.dataset.name, shares: sh, price: px }, `已记一笔买入 ${b.dataset.name}`);
      };
    });
  }


  window.__hzIosLoadPool = (force, opts) => loadPool(force, opts);
  window.__hzIosAddWatch = (it, btn) => syncRadarStockToWatchlist(it, btn);
  window.__hzIosIsBusy = () => Boolean(state.loading || state.loadingPool);
  window.__haoziSwitchIosTodaySim = (on) => {
    state.poolSubTab = on ? "sim" : "autopilot";
    if (on) {
      if (state.simSubTab === "live" && !state.liveSim && !state.loadingSim) loadLiveSim();
    } else {
      disposeSimChart();
      clearTimeout(state.aiSimPollTimer);
      state.aiSimPollTimer = null;
      if (state.aiSimAbort) { try { state.aiSimAbort.abort(); } catch (_) {} state.aiSimAbort = null; }
    }
    renderTopbar();
    renderBody();
  };
  function renderPoolTab(sc) {
    if (state.poolSubTab === "sim") { renderSimTab(sc); return; }
    if (state.poolSubTab === "pool") {
      state.poolSubTab = "radar";
      state.radarSourceTab = "global_etf";
    }
    const isAp = state.poolSubTab === "autopilot";
    const segHtml = `
      <div class="seg" role="group" aria-label="领航与选股视图切换" style="margin-bottom:10px">
        <button type="button" class="seg-btn ${isAp ? "active" : ""}" data-psub="autopilot" aria-pressed="${isAp ? "true" : "false"}">今日领航</button>
        <button type="button" class="seg-btn ${!isAp ? "active" : ""}" data-psub="radar" aria-pressed="${!isAp ? "true" : "false"}">趋势选股</button>
      </div>
    `;

    if (isAp) {
      renderAutopilotSubView(sc, segHtml);
      return;
    }

    const combinedHead = segHtml;

    if ((state.loadingPool && !state.pool) || (state.pool && state.pool.status === "scanning" && !(state.pool.items && state.pool.items.length))) {
      const scanHint = (state.pool && (state.pool.message || state.pool.progress_text)) || "正在筛选 A 股与核心 ETF 三策略买点信号...";
      sc.innerHTML = combinedHead + `<div class="gcard"><div class="gcard-title">${escHtml(scanHint)}</div><div class="skel" style="margin-top:12px;height:60px"></div><div class="skel" style="margin-top:10px;height:60px"></div></div>`;
      bindPoolSubTab(sc);
      return;
    }
    if (state.poolError && !state.pool) {
      sc.innerHTML = combinedHead + `<div class="gcard empty-box"><p>${escHtml(state.poolError)}</p><button type="button" class="ios-btn primary" id="btnRetryPool">重试扫描</button></div>`;
      bindPoolSubTab(sc);
      document.getElementById("btnRetryPool").onclick = () => loadPool(true);
      return;
    }
    const _isCnPoolItem = (it) => /^(?:0|1)\.\d{6}$|^\d{6}$/.test(String((it && (it.secid || it.code)) || "").trim()) && it.market_label !== "美股" && it.market_label !== "港股";
    const items = ((state.pool && state.pool.items) || []).filter(_isCnPoolItem);
    const curPoolFilter = ["all", "buy", "near_buy", "stock", "fund"].includes(state.poolFilter) ? state.poolFilter : "all";
    const filtered = items.filter((it) => {
      if (curPoolFilter === "all") return true;
      if (curPoolFilter === "buy") return it.timing_tier === "FRESH_BUY" || it.action === "BUY";
      if (curPoolFilter === "near_buy") return it.timing_tier === "NEAR_BUY" || it.timing_tier === "EARLY_HOLD" || it.radar_type === "near_buy";
      if (curPoolFilter === "fund") return it.asset_type === "fund" || it.type_label === "ETF";
      if (curPoolFilter === "stock") return it.asset_type !== "fund" && it.type_label !== "ETF";
      return true;
    });

    const filters = [
      { k: "all", l: `全部精选 (${items.length})` },
      { k: "buy", l: `今日新买点 (${items.filter((x) => x.timing_tier === "FRESH_BUY" || x.action === "BUY").length})` },
      { k: "near_buy", l: `临近观察 (${items.filter((x) => x.timing_tier === "NEAR_BUY" || x.timing_tier === "EARLY_HOLD" || x.radar_type === "near_buy").length})` },
    ];

    const rowsHtml = filtered.map((it) => {
      const cur = "¥";
      const dec = is3DecAsset(it.secid, it.asset_type) ? 3 : 2;
      const resCnt = Number(it.resonance_count || 0);
      const isResonance = Boolean(it.dual_resonance || resCnt >= 2);
      const shortAct = (a) => a === "BUY" ? "买入" : (a === "HOLD" ? "持有" : (a === "SELL" ? "卖出" : "观望"));
      const triSummary = (it.dk_action || it.v7_action || it.v6_action)
        ? `驭波:${shortAct(it.dk_action)} · 磐石:${shortAct(it.v6_action || it.d14_action)} · 捕龙:${shortAct(it.v7_action)}`
        : "";
      const inW = state.watchlist.some((w) => w.secid === it.secid);
      const bCls = it.radar_type === "buy" ? "buy" : (it.radar_type === "near_buy" ? "hold" : (it.radar_type === "sell" ? "sell" : "neutral"));
      return `<div class="ios-pick-card" data-secid="${escHtml(it.secid)}" role="button" tabindex="0">
        <div class="ipc-hd">
          <div class="ipc-id"><span class="ipc-name">${escHtml(it.name)}</span><span class="ipc-code mono">${escHtml(it.code)}</span><span class="badge ${bCls}">${escHtml(it.timing_label || it.radar_label)}</span>${(it.caution_breakout || it.weather_alignment === "caution_breakout") ? `<span class="ios-v15-caution-tag">${window.HaoziIcons ? window.HaoziIcons.svg("warn", "hz-ico-warn") : ""} 谨防假突破</span>` : ""}${isResonance ? `<span class="badge hold">${resCnt}/3共振</span>` : ""}</div>
          <div class="ipc-px mono ${upDownCls(it.change_pct)}"><b>${cur}${fmtPx(it.price, dec)}</b><span>${fmtPct(it.change_pct)}</span></div>
        </div>
        <div class="ipc-metrics">
          <div><span class="ipc-k">策略收益</span><b class="mono ${upDownCls(it.total_return_pct)}">${it.total_return_pct != null ? fmtPct(it.total_return_pct) : "--"}</b></div>
          <div><span class="ipc-k">历史胜率</span><b class="mono">${it.win_rate_pct != null ? it.win_rate_pct + "%" : "--"}</b></div>
          <div><span class="ipc-k">止损 / 盈亏比</span><b class="mono">${it.stop_ref != null ? fmtPx(it.stop_ref, dec) : "--"}${it.rr_ratio ? ` · ${Number(it.rr_ratio).toFixed(1)}` : ""}</b></div>
        </div>
        <div class="ipc-ft">
          <span class="ipc-tri ${isResonance ? "c-acc" : ""}">${escHtml(triSummary || (it.market_label || ""))}</span>
          <button type="button" class="ios-btn sm" data-pool-watch="${escHtml(it.secid)}" ${inW ? "disabled" : ""}>${inW ? "已自选" : "+自选"}</button>
        </div>
      </div>`;
    }).join("") || `<div class="empty-box">今日无高胜算新买点，空仓/守持仓。</div>`;

    sc.innerHTML = combinedHead + `
      <div class="gcard">
        <div class="gcard-hd">
          <div>
            <div class="gcard-title">智能选股</div>
            <div class="gcard-sub">${escHtml(String((state.pool && state.pool.freshness_label) || "").replace(/\s*·\s*$/, "") || ("今日 " + ((String((state.pool && state.pool.updated_at) || "").match(/\d{2}:\d{2}/) || ["--"])[0]) + " 已更新"))} · 沪深A股多策略筛选</div>
          </div>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            <button type="button" class="ios-btn sm" id="btnPoolRefresh">刷新</button>
            <button type="button" class="ios-btn sm" id="btnPoolTracker">历史验真</button>
          </div>
        </div>
        <div class="chip-row" role="group" aria-label="选股池市场与信号筛选" style="margin-bottom:10px">
          ${filters.map((f) => `<button type="button" class="chip ${curPoolFilter === f.k ? "active" : ""}" data-pf="${f.k}" aria-pressed="${curPoolFilter === f.k ? "true" : "false"}">${escHtml(f.l)}</button>`).join("")}
        </div>
        <div>${rowsHtml}</div>
      </div>
    `;

    bindPoolSubTab(sc);
    sc.querySelectorAll("[data-pf]").forEach((b) => { b.onclick = () => { state.poolFilter = b.dataset.pf; renderBody(); }; });
    sc.querySelectorAll(".ios-pick-card, .list-row").forEach((el) => { el.onclick = (e) => { if (e.target && e.target.closest("[data-pool-watch]")) return; openStockInQuote(el.dataset.secid); }; });
    sc.querySelectorAll("[data-pool-watch]").forEach((b) => { b.onclick = (e) => { e.stopPropagation(); const it = items.find((x) => x.secid === b.dataset.poolWatch); if (it) syncRadarStockToWatchlist(it, b); }; });
    const btnRef = document.getElementById("btnPoolRefresh");
    if (btnRef) btnRef.onclick = () => { loadPool(true); if (typeof loadRadar === "function") loadRadar(false); };
    document.getElementById("btnPoolTracker").onclick = openPoolTrackerSheet;
  }

  /* ---------- TAB 4: ALL-IN SINGLE POSITION SIM (Real Equity Charts + Readout + Validation) ---------- */
  function buildSimCandidates() {
    const candidates = state.watchlist.slice();
    if (state.secid && !candidates.some((w) => w.secid === state.secid)) {
      const m = (state.analysis && state.analysis.meta) || { secid: state.secid, code: state.secid, name: state.secid };
      const q = (state.analysis && state.analysis.quote) || {};
      candidates.unshift({ secid: state.secid, code: m.code || state.secid, name: m.name || state.secid, price: q.price, region: m.region, asset_type: m.asset_type });
    }
    return candidates;
  }

  function resolveAiSimTarget(candidatesList) {
    const candidates = Array.isArray(candidatesList) ? candidatesList : buildSimCandidates();
    if (state.simBuyTarget && candidates.some((c) => c.secid === state.simBuyTarget)) {
      return state.simBuyTarget;
    }
    const fallback = state.secid || (candidates[0] ? candidates[0].secid : "1.688017");
    state.simBuyTarget = fallback;
    return fallback;
  }

  function renderSimChart(mode, dataObj) {
    const box = document.getElementById("simChartBox");
    const readout = document.getElementById("simChartReadout");
    if (!box || !window.echarts) return;
    disposeSimChart();

    if (mode === "backtest") {
      const hasBt = dataObj && Array.isArray(dataObj.accounts) && dataObj.accounts.length > 0 && Array.isArray(dataObj.accounts[0].equity_curve) && dataObj.accounts[0].equity_curve.length > 0;
      if (!hasBt) {
        if (readout) readout.textContent = "暂无回测净值数据";
        box.innerHTML = `<div class="empty-box" style="padding:70px 12px">当前区间暂无足够历史数据生成净值曲线</div>`;
        return;
      }
    } else if (mode === "live") {
      const curve = (dataObj && Array.isArray(dataObj.equity_curve)) ? dataObj.equity_curve : [];
      if (!curve.length) {
        if (readout) readout.textContent = "暂无账户净值记录";
        box.innerHTML = `<div class="empty-box" style="padding:70px 12px">首次全仓买卖后自动生成账户净值曲线</div>`;
        return;
      }
    } else {
      return;
    }

    const barsLen = mode === "backtest"
      ? ((dataObj && dataObj.accounts && dataObj.accounts[0] && Array.isArray(dataObj.accounts[0].equity_curve)) ? dataObj.accounts[0].equity_curve.length : 0)
      : ((dataObj && Array.isArray(dataObj.equity_curve)) ? dataObj.equity_curve.length : 0);
    box.innerHTML = "";
    state.simChartInst = window.echarts.init(box, null, { devicePixelRatio: Math.min(2, window.devicePixelRatio || 1) });
    observeChartResize(box, () => state.simChartInst, false);
    bindChartTouchLock(box);
    const cs = getComputedStyle(document.documentElement);
    const colUp = cs.getPropertyValue("--up").trim() || "#ff6b86";
    const colDown = cs.getPropertyValue("--down").trim() || "#22dfa4";
    const colAcc = cs.getPropertyValue("--accent").trim() || "#d4b483";
    const colWarn = cs.getPropertyValue("--warn").trim() || "#fbbf24";
    const colSub = cs.getPropertyValue("--text-secondary").trim() || "#94a3b8";
    const isLight = isLightTheme();
    const colGrid = cs.getPropertyValue("--chart-grid").trim() || (isLight ? "rgba(15,23,42,0.09)" : "rgba(148,163,184,0.12)");
    const simPtrStyle = { type: "cross", lineStyle: { color: withAlpha(colAcc, 0.55) }, crossStyle: { color: withAlpha(colAcc, 0.55) } };

    if (mode === "backtest") {
      const colors = [colUp, colAcc, "#06b6d4", colWarn];
      const dates = (dataObj.accounts[0].equity_curve || []).map((p) => p.date);
      const hasBuyHoldAcc = dataObj.accounts.some((ac) => ac.is_benchmark || ac.mode === "buy_hold");
      let stratIdx = 0;
      const series = dataObj.accounts.map((ac) => {
        const isBench = Boolean(ac.is_benchmark || ac.mode === "buy_hold");
        const lineStyle = isBench
          ? { width: 1.5, type: "dashed", color: colSub }
          : { width: 1.9, color: colors[(stratIdx++) % colors.length] };
        return {
          name: ac.label ?? ac.account_name ?? (isBench ? "一直持仓" : ac.mode),
          type: "line",
          showSymbol: dates.length <= 2,
          symbolSize: 6,
          lineStyle,
          data: (ac.equity_curve || []).map((p) => p.equity),
        };
      });
      if (!hasBuyHoldAcc && dataObj.benchmark_curve && dataObj.benchmark_curve.length) {
        series.push({
          name: "一直持仓", type: "line", showSymbol: dates.length <= 2, symbolSize: 5,
          lineStyle: { width: 1.5, type: "dashed", color: colSub },
          data: dataObj.benchmark_curve.map((p) => p.value),
        });
      }
      const rightPad = calcChartRightPad(series.flatMap((s) => s.data || []), (v) => fmtMoney(v));
      const renderBtReadout = (idx) => {
        if (!readout || idx < 0 || idx >= dates.length) return;
        const parts = [dates[idx]];
        dataObj.accounts.forEach((ac) => {
          const pt = (ac.equity_curve || [])[idx];
          if (pt) parts.push(`${ac.label ?? ac.account_name ?? ac.mode ?? ""} ${fmtMoney(pt.equity)}`);
        });
        if (!hasBuyHoldAcc && dataObj.benchmark_curve && dataObj.benchmark_curve[idx]) {
          parts.push(`一直持仓 ${fmtMoney(dataObj.benchmark_curve[idx].value)}`);
        }
        setReadoutParts(readout, parts);
      };
      if (dates.length) renderBtReadout(dates.length - 1);
      state.simChartInst.setOption({
        animation: false,
        legend: { top: 2, textStyle: { color: colSub, fontSize: 10 }, itemWidth: 12 },
        grid: { left: 8, right: rightPad, top: 30, bottom: 24 },
        tooltip: { trigger: "axis", axisPointer: simPtrStyle, showContent: false },
        xAxis: { type: "category", data: dates, axisLabel: { color: colSub, fontSize: 10 } },
        yAxis: { scale: true, position: "right", splitLine: { lineStyle: { color: colGrid } }, axisLabel: { color: colSub, fontSize: 10, formatter: (v) => fmtMoney(v) } },
        series,
      });
      state.simChartInst.off("updateAxisPointer");
      state.simChartInst.on("updateAxisPointer", (ev) => {
        if (!ev.axesInfo || !ev.axesInfo.length) return;
        const xInfo = ev.axesInfo.find((ax) => ax.axisDim === "x");
        if (xInfo) renderBtReadout(xInfo.value);
      });
    } else {
      const curve = dataObj.equity_curve || [];
      const firstEq = curve.length ? Number(curve[0].equity) : 0;
      const lastEq = curve.length ? Number(curve[curve.length - 1].equity) : 0;
      const liveCol = (Number.isFinite(firstEq) && Number.isFinite(lastEq))
        ? (lastEq > firstEq ? colUp : (lastEq < firstEq ? colDown : colAcc))
        : colAcc;
      const rightPad = calcChartRightPad(curve.map((p) => p.equity), (v) => fmtMoney(v));
      const renderLiveReadout = (idx) => {
        if (!readout || !curve[idx]) return;
        setReadoutParts(readout, [curve[idx].date, `账户总资产 ${fmtMoney(curve[idx].equity)}`]);
      };
      renderLiveReadout(curve.length - 1);
      state.simChartInst.setOption({
        animation: false,
        grid: { left: 8, right: rightPad, top: 16, bottom: 24 },
        tooltip: { trigger: "axis", axisPointer: simPtrStyle, showContent: false },
        xAxis: { type: "category", data: curve.map((p) => p.date), axisLabel: { color: colSub, fontSize: 10 } },
        yAxis: { scale: true, position: "right", splitLine: { lineStyle: { color: colGrid } }, axisLabel: { color: colSub, fontSize: 10, formatter: (v) => fmtMoney(v) } },
        series: [{
          name: "账户总资产", type: "line", data: curve.map((p) => p.equity), showSymbol: curve.length <= 2, symbolSize: 6,
          lineStyle: { color: liveCol, width: 2 },
          areaStyle: { color: new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: withAlpha(liveCol, 0.18) }, { offset: 1, color: withAlpha(liveCol, 0.02) }]) },
        }],
      });
      state.simChartInst.off("updateAxisPointer");
      state.simChartInst.on("updateAxisPointer", (ev) => {
        if (!ev.axesInfo || !ev.axesInfo.length) return;
        const xInfo = ev.axesInfo.find((ax) => ax.axisDim === "x");
        if (xInfo) renderLiveReadout(xInfo.value);
      });
    }
  }


  async function stopAiSimIos() {
    if (state.aiSimAbort) { try { state.aiSimAbort.abort(); } catch (_) {} state.aiSimAbort = null; }
    clearTimeout(state.aiSimPollTimer); state.aiSimPollTimer = null;
    state.loadingAiSim = false;
    state.aiSimError = "";
    try { await api("/api/analyze", { method: "POST", body: { secid: "__AI_SIM__", config: { action: "cancel" } }, timeout: 5000 }); } catch (_) {}
    showToast("已停止历史推演");
    renderTopbar();
    renderBody();
  }

  function renderSimTab(sc) {
    disposeSimChart();
    const segHtml = `
      <div class="hz-subtabs" role="tablist" aria-label="模拟演练模式切换">
        <button type="button" class="hz-subtab ${state.simSubTab === "live" ? "active" : ""}" data-ss="live" role="tab" aria-selected="${state.simSubTab === "live" ? "true" : "false"}">实时模拟盘</button>
        <button type="button" class="hz-subtab ${state.simSubTab === "backtest" ? "active" : ""}" data-ss="backtest" role="tab" aria-selected="${state.simSubTab === "backtest" ? "true" : "false"}">历史推演</button>
      </div>
    `;

    if (state.simSubTab === "backtest") {
      const histOpts = [{ k: "3m", l: "近3月" }, { k: "6m", l: "近6月" }, { k: "1y", l: "近1年" }, { k: "2y", l: "近2年" }];
      const curRk = histOpts.some((x) => x.k === state.aiRange) ? state.aiRange : "1y";
      const aiRangeChips = histOpts.map((r) => `<button type="button" class="chip ${curRk === r.k ? "active" : ""}" data-airange="${r.k}" aria-pressed="${curRk === r.k ? "true" : "false"}">${r.l}</button>`).join("");
      const isRun = Boolean(state.loadingAiSim || (state.aiSim && state.aiSim.status === "running"));
      const aiControlHtml = `
        <div class="gcard" style="padding:12px">
          <div class="gcard-sub" style="margin-bottom:8px">同步「今日」最新 U1 双核精选（最多4只），按真实历史行情逐日回放收益与回撤</div>
          <div class="chip-row" role="group" aria-label="推演区间选择" style="margin-bottom:10px">${aiRangeChips}</div>
          <div style="display:flex;gap:8px">
            <button type="button" class="ios-btn primary" id="btnStartAi" style="flex:1" ${isRun ? "disabled" : ""}>${isRun ? "推演中..." : "开始历史推演"}</button>
            ${isRun ? `<button type="button" class="ios-btn danger" id="btnStopAi">停止推演</button>` : ""}
          </div>
        </div>
      `;

      if (isRun) {
        sc.innerHTML = segHtml + aiControlHtml + `<div class="gcard"><div class="gcard-title">正在按历史行情逐日推演组合收益...</div><div class="skel" style="margin-top:12px;height:140px"></div></div>`;
      } else if (state.aiSimError) {
        sc.innerHTML = segHtml + aiControlHtml + `<div class="gcard empty-box"><p>${escHtml(state.aiSimError)}</p><button type="button" class="ios-btn primary" id="btnRetryAi">重新推演</button></div>`;
        const br = document.getElementById("btnRetryAi"); if (br) br.onclick = () => loadAiSim(true);
      } else if (state.aiSim && state.aiSim.status === "done") {
        const d = state.aiSim;
        const perf = d.perf || {};
        const holds = Array.isArray(d.holdings) ? d.holdings : [];
        const trs = Array.isArray(d.trades) ? d.trades : [];
        sc.innerHTML = segHtml + aiControlHtml + `
          <div class="gcard">
            <div class="gcard-hd">
              <div>
                <div class="gcard-title">智能趋势组合历史推演</div>
                <div class="gcard-sub">${escHtml(d.start_date || "--")} → ${escHtml(d.end_date || "--")}（${Number(d.trading_days || 0)}个交易日 · 漏斗池${Number(d.universe_count || 0)}只）</div>
              </div>
            </div>
            <div class="well-grid-3" style="margin-bottom:10px">
              <div class="well"><div class="well-k">期末总资产</div><div class="well-v">${fmtMoney(d.total_equity)}</div></div>
              <div class="well"><div class="well-k">累计收益</div><div class="well-v ${upDownCls(d.total_return_pct)}">${fmtPct(d.total_return_pct)}</div></div>
              <div class="well"><div class="well-k">年化收益</div><div class="well-v ${upDownCls(d.annual_return_pct)}">${fmtPct(d.annual_return_pct)}</div></div>
            </div>
            <div class="well-grid-3" style="margin-bottom:12px">
              <div class="well"><div class="well-k">跑赢基准</div><div class="well-v ${upDownCls(d.excess_return_pct)}">${fmtPct(d.excess_return_pct)}</div></div>
              <div class="well"><div class="well-k">最大回撤</div><div class="well-v down">${fmtDrawdown(perf.max_drawdown_pct || 0)}</div></div>
              <div class="well"><div class="well-k">平仓胜率</div><div class="well-v">${Number(perf.win_rate_pct || 0).toFixed(1)}% (${Number(perf.realized_trades || 0)}笔)</div></div>
            </div>
            <div class="chart-readout" id="simChartReadout">滑动图表查看智能组合历史收益</div>
            <div class="sim-chart-box" id="simChartBox"></div>
          </div>
          <div class="gcard">
            <div class="gcard-title" style="margin-bottom:8px">期末模拟持仓 (${holds.length})</div>
            ${holds.length ? holds.map((h) => `
              <div class="list-row">
                <div class="lr-main">
                  <div class="lr-title" style="display:flex;align-items:center;gap:6px"><span class="lr-name">${escHtml(h.name || h.code)}</span><span class="badge">${escHtml(h.strategy_name || "U1 双核")}</span></div>
                  <div class="lr-sub">${Number(h.shares || 0)}股 · 成本 ¥${fmtPx(h.avg_cost, 2)} · 期末 ¥${fmtPx(h.last_price, 2)}</div>
                </div>
                <div class="lr-right"><div class="mono ${upDownCls(h.unrealized_pct)}" style="font-weight:700">${fmtPct(h.unrealized_pct)}</div></div>
              </div>
            `).join("") : `<div class="empty-box">期末空仓（100% 现金）</div>`}
          </div>
          ${trs.length ? `<div class="gcard"><div class="gcard-title" style="margin-bottom:8px">历史成交明细 (${trs.length})</div>${trs.slice().reverse().slice(0, 25).map((t) => `
            <div class="list-row">
              <div class="lr-main">
                <div class="lr-title" style="display:flex;align-items:center;gap:6px">${String(t.side).toUpperCase() === "BUY" ? '<span class="badge buy">买入</span>' : '<span class="badge sell">卖出</span>'}<span class="lr-name">${escHtml(t.name || t.code)}</span></div>
                <div class="lr-sub">${escHtml(t.date || "")} · ${Number(t.shares || 0)}股 · ${escHtml(t.strategy_name || "U1 双核")}</div>
              </div>
              <div class="lr-right"><div class="mono" style="font-weight:700">¥${fmtPx(t.price, 2)}${t.return_pct != null ? ` (${fmtPct(t.return_pct)})` : ""}</div></div>
            </div>
          `).join("")}</div>` : ""}
        `;
        renderSimChart("live", d);
      } else {
        sc.innerHTML = segHtml + aiControlHtml + `<div class="gcard empty-box"><p>选择区间后点击「开始历史推演」，查看智能组合在历史行情中的收益与波动表现。</p></div>`;
      }
      const bs = document.getElementById("btnStartAi"); if (bs) bs.onclick = () => loadAiSim(true);
      const bstop = document.getElementById("btnStopAi"); if (bstop) bstop.onclick = () => stopAiSimIos();
      sc.querySelectorAll("[data-airange]").forEach((b) => {
        b.onclick = () => { state.aiRange = b.dataset.airange; Native.haptic("light"); loadAiSim(true); };
      });
      bindSimSubTab(sc);
      return;
    }

    if (state.simError && !state.liveSim) {
      sc.innerHTML = segHtml + `<div class="gcard empty-box"><p>${escHtml(state.simError)}</p><div class="btn-row"><button type="button" class="ios-btn primary" id="btnRetrySim">重试</button><button type="button" class="ios-btn danger" id="btnEmergencyReset">重置账户</button></div></div>`;
      document.getElementById("btnRetrySim").onclick = () => loadLiveSim({ action: "status" });
      document.getElementById("btnEmergencyReset").onclick = () => openSimResetSheet();
      bindSimSubTab(sc);
      return;
    }
    if (!state.liveSim && !state.simError) {
      sc.innerHTML = segHtml + (state.loadingSim ? `<div class="gcard"><div class="gcard-title">正在加载实时模拟盘...</div><div class="skel" style="margin-top:12px;height:68px"></div><div class="skel" style="margin-top:10px;height:180px"></div></div>` : `<div class="gcard empty-box"><p>实时模拟盘暂未加载</p><button type="button" class="ios-btn primary" id="btnRetrySim0">重新加载</button></div>`);
      bindSimSubTab(sc); const rb0 = document.getElementById("btnRetrySim0"); if (rb0) rb0.onclick = () => loadLiveSim();
      return;
    }
    const sim = state.liveSim || {};
    const accList = Array.isArray(sim.accounts) ? sim.accounts : [];
    const acc = accList[0] || { account_name: "智能趋势组合模拟盘", initial_capital: 200000, cash: 200000, total_equity: 200000, total_return_pct: 0, exposure_pct: 0, max_slots: 4, holdings: [], trades: [], equity_curve: [], perf: {} };
    const totalEq = acc.total_equity ?? acc.equity ?? sim.total_equity ?? 200000;
    const holds = Array.isArray(acc.holdings) ? acc.holdings : (acc.position ? [acc.position] : []);
    const hist = Array.isArray(acc.trades) ? acc.trades : [];
    const expPct = acc.exposure_pct != null ? Number(acc.exposure_pct).toFixed(1) : "0.0";
    const defExpPct = Number(acc.defensive_exposure_pct || 0);
    const aShareCnt = Number.isFinite(Number(acc.a_share_holdings_count)) ? Number(acc.a_share_holdings_count) : holds.filter((x) => !x.is_defensive_etf && x.code !== "511260" && x.code !== "518880").length;
    const defCnt = Math.max(0, holds.length - aShareCnt);
    const maxSlots = Number(acc.max_slots || 4);
    const perf = acc.perf || {};
    const macroLbl = (sim.macro && sim.macro.regime_label) ? sim.macro.regime_label : "与今日选股共用同一套规则";

    sc.innerHTML = segHtml + `
      <div class="gcard">
        <div class="gcard-hd">
          <div>
            <div class="gcard-title">实时模拟盘</div>
            <div class="gcard-sub">${escHtml(macroLbl)} · 最多${maxSlots}只分仓</div>
          </div>
          <button type="button" class="ios-btn sm" id="btnSimReset">重置本金</button>
        </div>
        <div class="well-grid-3" style="margin-bottom:10px">
          <div class="well"><div class="well-k">总资产</div><div class="well-v">${fmtMoney(totalEq)}</div></div>
          <div class="well"><div class="well-k">累计收益</div><div class="well-v ${upDownCls(acc.total_return_pct)}">${fmtPct(acc.total_return_pct)}</div></div>
          <div class="well"><div class="well-k">可用现金</div><div class="well-v">${fmtMoney(acc.cash)}</div></div>
        </div>
        <div class="well-grid-3" style="margin-bottom:12px">
          <div class="well"><div class="well-k">A股持仓 / 仓位</div><div class="well-v">${aShareCnt}/${maxSlots}只 · ${expPct}%${defCnt > 0 ? ` (+防御${defExpPct.toFixed(0)}%)` : ""}</div></div>
          <div class="well"><div class="well-k">平仓胜率</div><div class="well-v">${Number(perf.win_rate_pct || 0).toFixed(1)}% (${Number(perf.realized_trades || 0)}笔)</div></div>
          <div class="well"><div class="well-k">最大回撤</div><div class="well-v down">${fmtDrawdown(perf.max_drawdown_pct || 0)}</div></div>
        </div>
        ${sim.last_scan_summary ? `<div class="well-k" style="margin-bottom:10px;line-height:1.5">${escHtml(sim.last_scan_summary)}</div>` : ""}
        <div style="display:flex;gap:8px;margin-bottom:10px">
          <button type="button" class="ios-btn primary" id="btnSimRunOnce" style="flex:1">立即同步今日信号</button>
        </div>
        <div class="chart-readout" id="simChartReadout">滑动图表查看收益曲线</div>
        <div class="sim-chart-box" id="simChartBox"></div>
      </div>

      <div class="gcard">
        <div class="gcard-title" style="margin-bottom:8px">当前模拟持仓 (A股 ${aShareCnt}/${maxSlots}${defCnt > 0 ? ` · 防御 ${defCnt}只` : ""})</div>
        ${holds.length ? holds.map((h) => {
          const isDefRow = Boolean(h.is_defensive_etf || h.code === "511260" || h.code === "518880");
          return `
          <div class="list-row">
            <div class="lr-main">
              <div class="lr-title" style="display:flex;align-items:center;gap:6px"><span class="lr-name">${escHtml(h.name || h.code)}</span><span class="badge">${escHtml(h.strategy_name || "U1 双核")}</span></div>
              <div class="lr-sub">${Number(h.shares || 0)}股 · 成本 ¥${fmtPx(h.avg_cost, 2)} · 现价 ¥${fmtPx(h.last_price, 2)}${isDefRow ? " · T+0 豁免止损" : (h.stop_ref ? ` · 止损 ¥${fmtPx(h.stop_ref, 2)}` : "")}</div>
            </div>
            <div class="lr-right" style="display:flex;align-items:center;gap:8px">
              <div style="text-align:right">
                <div class="mono ${upDownCls(h.unrealized_pct)}" style="font-weight:700">${fmtPct(h.unrealized_pct)}</div>
                <div class="mono" style="font-size:11px;color:var(--text-secondary)">仓位 ${Number(h.weight_pct || 0).toFixed(1)}%</div>
              </div>
              <button type="button" class="ios-btn sm danger" data-ios-sim-sell="${escHtml(h.code)}" data-ios-sim-sname="${escHtml(h.name || h.code)}">卖出</button>
            </div>
          </div>
        `; }).join("") : `<div class="empty-box">当前空仓 · 点击上方「立即同步今日信号」即可按今日同款智能选股规则自动跟踪。</div>`}
      </div>

      ${(hist && hist.length) ? `
        <div class="gcard">
          <div class="gcard-title" style="margin-bottom:10px">成交记录 (${hist.length})</div>
          ${hist.slice().reverse().slice(0, 20).map((h) => {
            const hSide = String(h.side || h.action || "").toUpperCase();
            return `
            <div class="list-row">
              <div class="lr-main">
                <div class="lr-title" style="display:flex;align-items:center;gap:6px">${hSide === "BUY" ? '<span class="badge buy">买入</span>' : '<span class="badge sell">卖出</span>'}<span class="lr-name">${escHtml(h.name || h.code)}</span></div>
                <div class="lr-sub">${escHtml(h.date || h.time || "")} · ${Number(h.shares || 0)}股 · ${escHtml(h.strategy_name || "U1 双核")}</div>
              </div>
              <div class="lr-right"><div class="mono" style="font-weight:700">¥${fmtPx(h.price ?? h.exit_price ?? h.entry_price, 2)}${h.return_pct != null ? ` (${fmtPct(h.return_pct)})` : ""}</div></div>
            </div>`;
          }).join("")}
        </div>
      ` : ""}
    `;

    bindSimSubTab(sc);
    renderSimChart("live", acc);
    const runBtn = document.getElementById("btnSimRunOnce");
    if (runBtn) runBtn.onclick = () => loadLiveSim({ action: "run_once" });
    sc.querySelectorAll("[data-ios-sim-sell]").forEach((b) => {
      b.onclick = () => {
        const scode = b.dataset.iosSimSell || "";
        const sname = b.dataset.iosSimSname || scode;
        openSheet(`确认卖出「${escHtml(sname)}」`, `
          <p style="font-size:13px;color:var(--text-secondary);margin-top:0">确认后将按最新市价卖出该只模拟持仓（${escHtml(scode)}）。</p>
          <div class="btn-row">
            <button type="button" class="ios-btn" id="btnCancelSimSell">取消</button>
            <button type="button" class="ios-btn danger" id="btnConfirmSimSell">确认卖出</button>
          </div>
        `, {
          afterRender: () => {
            const cb = document.getElementById("btnCancelSimSell");
            if (cb) cb.onclick = () => closeSheet(false);
            const okb = document.getElementById("btnConfirmSimSell");
            if (okb) okb.onclick = (e) => withBusy(e.currentTarget, async () => {
              await loadLiveSim({ action: "manual_sell", code: scode });
              closeSheet(false);
            });
          },
        });
      };
    });
    const btnReset = document.getElementById("btnSimReset");
    if (btnReset) btnReset.onclick = openSimResetSheet;
  }
  function openSimResetSheet() {
    openSheet("确认重置全仓模拟账户", `
      <p style="font-size:13px;color:var(--text-secondary);margin-top:0">重置将清空当前模拟持仓与全部历史成交记录，无法撤销。</p>
      <div class="form-row">
        <label class="form-lbl" for="resetCapIn">新初始本金（1 万 ~ 10 亿，默认 20 万）</label>
        <input type="number" inputmode="decimal" min="10000" max="1000000000" class="ios-input" id="resetCapIn" value="200000">
      </div>
      <div class="btn-row">
        <button type="button" class="ios-btn" id="btnCancelReset">取消</button>
        <button type="button" class="ios-btn danger" id="btnConfirmReset">确认重置</button>
      </div>
    `, {
      afterRender: () => {
        document.getElementById("btnCancelReset").onclick = () => closeSheet(false);
        document.getElementById("btnConfirmReset").onclick = (e) => withBusy(e.currentTarget, async () => {
          const raw = (document.getElementById("resetCapIn").value || "").trim();
          const cap = Number(raw);
          if (!raw || !Number.isFinite(cap) || cap < 10000 || cap > 1000000000) {
            return showToast("初始本金须在 1 万 ~ 10 亿之间");
          }
          const r = await loadLiveSim({ action: "reset", initial_capital: cap }, true);
          if (!r || !r.ok) return;
          state.simBuyPrice = "";
          state.simSellPrice = "";
          closeSheet(false);
          Native.haptic("warning");
          showToast(`模拟账户已重置为 ${fmtMoney(cap)}`);
        });
      },
    });
  }

  function bindSimSubTab(sc) {
    sc.querySelectorAll("[data-ss]").forEach((b) => {
      b.onclick = () => {
        const nextSub = b.dataset.ss;
        if (nextSub === state.simSubTab) return;
        if (state.simSubTab === "backtest" && nextSub !== "backtest") {
          clearTimeout(state.aiSimPollTimer);
          state.aiSimPollTimer = null;
          if (state.aiSimAbort) {
            try { state.aiSimAbort.abort(); } catch (_) {}
            state.aiSimAbort = null;
          }
        }
        state.simSubTab = nextSub;
        Native.haptic("light");
        if (state.simSubTab === "backtest") loadAiSim(false);
        else if (!state.liveSim && !state.loadingSim) loadLiveSim();
        else renderBody();
      };
    });
  }

  /* ---------- TAB 5: MONITOR ---------- */
  function bindRiskSubTab(sc) {
    sc.querySelectorAll("#v90RiskSeg .seg-btn").forEach((b) => {
      b.onclick = () => {
        const next = b.dataset.rsub === "sim" ? "sim" : "monitor";
        if (next === state.riskSubTab) return;
        const prevKey = state.riskSubTab === "sim" ? "monitor:sim" : "monitor:holdings";
        state.scrollMap[prevKey] = sc.scrollTop;
        if (prevKey === "monitor:sim" && next !== "sim") {
          disposeSimChart(); clearTimeout(state.aiSimPollTimer); state.aiSimPollTimer = null;
          if (state.aiSimAbort) { try { state.aiSimAbort.abort(); } catch (_) {} state.aiSimAbort = null; }
        }
        state.riskSubTab = next;
        Native.haptic("light");
        renderTopbar();
        renderBody();
        sc.scrollTop = state.scrollMap[next === "sim" ? "monitor:sim" : "monitor:holdings"] || 0;
        if (next === "sim" && state.simSubTab === "live" && !state.liveSim && !state.loadingSim) loadLiveSim();
        if (next === "sim" && state.simSubTab !== "live" && !state.aiSim && !state.loadingAiSim) loadAiSim(false);
        if (next === "monitor" && !state.monitor && !state.loadingMonitor) loadMonitor(false);
        if (typeof syncMonitorPoll === "function") syncMonitorPoll();
      };
    });
  }

  function renderMonitorTab(sc) {
    const riskSegHtml = `<div class="seg" id="v90RiskSeg" style="margin-bottom:10px"><button type="button" class="seg-btn active" data-rsub="monitor">盘中风控</button><button type="button" class="seg-btn" data-rsub="sim">模拟账本</button></div>`;
    if (state.monitorError && !state.monitor) {
      sc.innerHTML = `${riskSegHtml}<div class="gcard empty-box"><p>${escHtml(state.monitorError)}</p><button type="button" class="ios-btn primary" id="btnRetryMon">重试</button></div>`;
      bindRiskSubTab(sc);
      document.getElementById("btnRetryMon").onclick = () => loadMonitor(false);
      return;
    }
    if (!state.monitor && !state.monitorError) {
      sc.innerHTML = `${riskSegHtml}` + (state.loadingMonitor ? `<div class="gcard"><div class="gcard-title">正在同步实时盯盘状态...</div><div class="skel" style="margin-top:12px;height:86px"></div><div class="skel" style="margin-top:10px;height:140px"></div></div>` : `<div class="gcard empty-box"><p>盯盘状态暂未同步</p><button type="button" class="ios-btn primary" id="btnRetryMon0">重新加载</button></div>`);
      bindRiskSubTab(sc); const rm0 = document.getElementById("btnRetryMon0"); if (rm0) rm0.onclick = () => loadMonitor(false);
      return;
    }
    const mon = state.monitor || { running: false, interval: 180, states: [], events: [] };
    const shield = (mon && mon.holdings_shield)
      || (typeof window.HaoziV11HoldingsShield === "function" ? window.HaoziV11HoldingsShield(mon) : null)
      || { portfolio_dd_pct: 0, brake_limit_pct: -12, danger_count: 0, holdings: [] };
    const ddPct = Number.isFinite(Number(shield.portfolio_dd_pct)) ? Number(shield.portfolio_dd_pct) : 0;
    const brakeLim = Number.isFinite(Number(shield.brake_limit_pct)) && Number(shield.brake_limit_pct) < 0 ? Number(shield.brake_limit_pct) : -12;
    const ddUsedRatio = Math.max(0, Math.min(100, (Math.abs(Math.min(0, ddPct)) / Math.abs(brakeLim)) * 100));
    const shieldList = Array.isArray(shield.holdings)
      ? shield.holdings.slice().sort((x, y) => Number(x.dist_to_stop_pct ?? 99) - Number(y.dist_to_stop_pct ?? 99))
      : [];
    const dangerCnt = Number.isFinite(Number(shield.danger_count))
      ? Number(shield.danger_count)
      : shieldList.filter((h) => h && h.risk_level === "danger").length;
    const l1Tone = (dangerCnt > 0 || ddUsedRatio >= 75) ? "danger" : (ddUsedRatio >= 40 ? "warn" : "safe");
    const l1Label = l1Tone === "danger" ? "高危警戒" : (l1Tone === "warn" ? "注意回撤" : "安全运行");

    const holdingsRunwayHtml = shieldList.length ? shieldList.map((h) => {
      const hDec = is3DecAsset(h.secid || h.code, "") ? 3 : 2;
      const hasDist = h.dist_to_stop_pct !== null && h.dist_to_stop_pct !== undefined && h.dist_to_stop_pct !== "" && Number.isFinite(Number(h.dist_to_stop_pct));
      const distVal = hasDist ? Number(h.dist_to_stop_pct) : 99;
      const distTxt = (!hasDist || distVal >= 90) ? "--" : `${distVal > 0 ? "+" : ""}${distVal.toFixed(2)}%`;
      const rLvl = (hasDist && distVal <= 0) ? "danger" : (h.risk_level === "danger" ? "danger" : (h.risk_level === "warn" ? "warn" : "safe"));
      const rBadge = !hasDist ? "待同步" : (distVal <= 0 ? "已破止损" : (rLvl === "danger" ? "临近止损" : (rLvl === "warn" ? "常规跟踪" : "安全垫足")));
      const barPct = distVal <= 0 ? 4 : Math.max(8, Math.min(100, (distVal / 12) * 100));
      return `
        <div class="v11-shield-item is-${rLvl}" data-secid="${escHtml(h.secid || h.code)}" role="button" tabindex="0">
          <div class="v11-sh-top">
            <div class="v11-sh-id">
              <span class="v11-sh-name">${escHtml(h.name || h.code)}</span>
              <span class="mono v11-sh-code">${escHtml(h.code || "")}</span>
            </div>
            <div class="v11-sh-badges">
              <span class="mono v11-sh-pnl ${upDownCls(h.pnl_pct)}">${fmtPct(h.pnl_pct)}</span>
              <span class="badge ${rLvl === "danger" ? "sell" : (rLvl === "warn" ? "warn" : "buy")}">${rBadge}</span>
            </div>
          </div>
          <div class="v11-sh-prices mono">
            <span>现价 <b>${fmtPx(h.price, hDec)}</b></span>
            <span>硬止损 <b class="c-down">${fmtPx(h.stop_price, hDec)}</b></span>
            <span>距止损 <b class="${rLvl === "danger" ? "c-down" : (rLvl === "warn" ? "c-warn" : "c-up")}">${distTxt}</b></span>
          </div>
          <div class="v11-runway-track" aria-label="持仓止损安全跑道">
            <div class="v11-runway-fill is-${rLvl}" style="width:${barPct}%"></div>
          </div>
          <div class="v11-sh-note">${escHtml(h.status_note || "")}</div>
        </div>
      `;
    }).join("") : `<div class="empty-box" style="padding:14px 10px">当前暂无在持仓位 · 建仓后自动激活硬止损跑道守护</div>`;

    const allStates = Array.isArray(mon.states) ? mon.states : [];
    const isActiveSignal = (st) => {
      if (!st || st.error) return false;
      const act = String(st.action || "").toUpperCase();
      const tone = String(st.tone || "").toLowerCase();
      if (act === "BUY" || act === "SELL" || Boolean(st.near_stop)) return true;
      if (act === "HOLD" || act === "WAIT" || act === "ERROR") return false;
      return tone === "buy" || tone === "sell" || tone === "danger";
    };
    const activeStates = allStates.filter(isActiveSignal);
    const quietStates = allStates.filter((st) => !isActiveSignal(st));
    const renderStateRow = (st) => {
      const cur = currencySym(st.market_label === "美股" ? "US" : (st.market_label === "港股" ? "HK" : "CN"), st.secid);
      const dec = is3DecAsset(st.secid, st.asset_type) ? 3 : 2;
      return `
        <div class="list-row" data-secid="${escHtml(st.secid)}" role="button" tabindex="0">
          <div class="lr-main">
            <div class="lr-title" style="display:flex;align-items:center;gap:6px"><span class="lr-name" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0">${escHtml(st.name)}</span><span class="badge ${safeBadgeTone(st.tone)}" style="flex-shrink:0">${escHtml(st.action_label || "观望")}</span></div>
            <div class="lr-sub">
              <span class="mono">${escHtml(st.code)}</span>
              ${st.rsrs != null ? `<span>动能 ${Number(st.rsrs).toFixed(2)}</span>` : ""}
              ${st.stop_price != null ? `<span>止损 ${fmtPx(st.stop_price, dec)}</span>` : ""}
            </div>
          </div>
          <div class="lr-right">
            <div>
              <div class="mono" style="font-size:14px;font-weight:700">${cur}${fmtPx(st.price, dec)}</div>
              <div class="mono ${upDownCls(st.change_pct)}" style="font-size:12px;font-weight:700">${fmtPct(st.change_pct)}</div>
            </div>
          </div>
        </div>
      `;
    };
    const activeStatesHtml = activeStates.map(renderStateRow).join("") || `<div class="empty-box" style="padding:12px">当前自选股暂无买卖点或止损信号</div>`;
    const quietStatesHtml = quietStates.length ? `
      <details class="v11-quiet-fold" ${state.monQuietFoldOpen ? "open" : ""}>
        <summary>静默观望自选（${quietStates.length} 只 · 点击展开）</summary>
        <div style="margin-top:6px">${quietStates.map(renderStateRow).join("")}</div>
      </details>
    ` : "";

    const monStatusText = mon.running ? (mon.paused_by_market ? "休盘待机" : `运行中 · ${Number(mon.interval || 180)}s`) : "已暂停";
    const monDotCls = mon.running ? (mon.paused_by_market ? "is-warn" : "is-on") : "is-off";

    sc.innerHTML = `
      <details class="v11-mon-ops-fold" ${state.monOpsFoldOpen ? "open" : ""}>
        <summary class="v11-mon-ops-bar">
          <span class="v11-mon-ops-left">
            <span class="v11-mon-dot ${monDotCls}" aria-hidden="true"></span>
            <span>自动盯盘 · ${escHtml(monStatusText)}</span>
            <span class="v11-mon-last mono">上次 ${escHtml(mon.last_check || "--")}</span>
          </span>
          <span class="v11-mon-ops-pill">${window.HaoziIcons ? window.HaoziIcons.svg("gear") : ""}巡检设置 ▾</span>
        </summary>
        <div class="v11-mon-ops-drawer">
          <div class="chip-row" role="group" aria-label="盘中巡检间隔" style="margin-bottom:8px">
            ${[60, 180, 300].map((sec) => `<button type="button" class="chip ${Number(mon.interval || 180) === sec ? "active" : ""}" data-intv="${sec}" aria-pressed="${Number(mon.interval || 180) === sec ? "true" : "false"}" ${state.monitorControlBusy ? "disabled" : ""}>每 ${sec} 秒</button>`).join("")}
          </div>
          <div class="btn-row" style="margin-bottom:8px">
            <button type="button" class="ios-btn sm ${mon.running ? "danger" : "primary"}" id="btnToggleMon" ${state.monitorControlBusy ? "disabled" : ""}>${mon.running ? "停止监控" : "启动监控"}</button>
            <button type="button" class="ios-btn sm" id="btnCheckMon">立即巡检</button>
          </div>
          <div class="btn-row">
            <button type="button" class="ios-btn sm" id="btnTestIosNotify">测试通知</button>
            <button type="button" class="ios-btn sm" id="btnDailyBrief">每日简报</button>
            <button type="button" class="ios-btn sm" id="btnPlaybook">策略百科</button>
          </div>
        </div>
      </details>

      <div class="gcard v11-shield-l1 is-${l1Tone}">
        <div class="gcard-hd" style="margin-bottom:8px">
          <div>
            <div class="gcard-title">${window.HaoziIcons ? window.HaoziIcons.svg("shield") : ""}账户总安全盾</div>
            <div class="gcard-sub">持仓 ${shieldList.length} 只 · 高危预警 ${dangerCnt} 只</div>
          </div>
          <span class="badge ${l1Tone === "danger" ? "sell" : (l1Tone === "warn" ? "warn" : "buy")}">${l1Label}</span>
        </div>
        <div class="v11-brake-meta mono">
          <span>组合当前回撤 <b class="${ddPct < -4 ? "c-down" : ""}">${ddPct.toFixed(2)}%</b></span>
          <span>风控刹车线 <b>${brakeLim.toFixed(1)}%</b></span>
        </div>
        <div class="v11-brake-track" aria-label="组合回撤刹车进度条">
          <div class="v11-brake-fill is-${l1Tone}" style="width:${Math.max(4, ddUsedRatio)}%"></div>
        </div>
      </div>

      <div class="gcard v11-shield-l2">
        <div class="gcard-hd" style="margin-bottom:8px">
          <div class="gcard-title">${window.HaoziIcons ? window.HaoziIcons.svg("alert", "hz-ico-danger") : ""}持仓硬止损跑道 (${shieldList.length})</div>
          <span class="gcard-sub">按危险度置顶</span>
        </div>
        <div class="v11-shield-list">${holdingsRunwayHtml}</div>
      </div>

      <div class="gcard v11-shield-l3">
        <div class="gcard-hd" style="margin-bottom:6px">
          <div>
            <div class="gcard-title">${window.HaoziIcons ? window.HaoziIcons.svg("target") : ""}买卖点信号 (${activeStates.length})</div>
            <div class="gcard-sub">仅买卖点/止损提醒 · 屏蔽普通涨跌 · 同信号不重复</div>
          </div>
          <span class="gcard-sub">共 ${allStates.length} 只</span>
        </div>
        <div>${activeStatesHtml}</div>
        ${quietStatesHtml}
      </div>

      ${(mon.events && mon.events.length) ? `
        <div class="gcard">
          <div class="gcard-title" style="margin-bottom:8px">预警事件流</div>
          ${mon.events.slice().sort((a, b) => Number(b.id || 0) - Number(a.id || 0)).slice(0, 12).map((ev) => `
            <div class="well" style="margin-bottom:6px">
              <div style="font-size:13px;font-weight:700">${escHtml(ev.title)}</div>
              <div class="well-k">${escHtml(ev.time || ev.ts || "")} · ${escHtml(ev.message || "")}</div>
            </div>
          `).join("")}
        </div>
      ` : ""}
    `;

    const btnTestN = document.getElementById("btnTestIosNotify");
    if (btnTestN) {
      btnTestN.onclick = () => withBusy(btnTestN, async () => {
        Native.haptic("light");
        try {
          const r = await api("/api/monitor/test_notify", { method: "POST" });
          if (r && r.denied) showToast("请在 iPhone 设置 → 通知中开启「浩子搞钱助手」");
          else if (r && r.ok) showToast("已发送手机通知，请留意顶部横幅");
          else showToast((r && r.error) || "通知发送失败，请检查系统通知权限");
        } catch (err) {
          if (err && err.data && err.data.denied) {
            showToast("请在 iPhone 设置 → 通知中开启「浩子搞钱助手」");
          } else {
            showToast(err && err.message ? err.message : "测试通知失败");
          }
        }
      });
    }
    const syncMonitorControlsDisabled = (busy) => {
      sc.querySelectorAll("[data-intv]").forEach((x) => { x.disabled = busy; });
      const tb = document.getElementById("btnToggleMon");
      if (tb) tb.disabled = busy;
    };
    sc.querySelectorAll("[data-intv]").forEach((b) => {
      b.onclick = () => {
        if (state.monitorControlBusy) return;
        withBusy(b, async () => {
          state.monitorControlBusy = true;
          syncMonitorControlsDisabled(true);
          const sec = Number(b.dataset.intv);
          const myEpoch = ++state.monitorEpoch;
          const mySeq = ++state.monitorReqSeq;
          const isRunning = Boolean(state.monitor && state.monitor.running);
          try {
            if (isRunning) {
              const res = await api("/api/monitor/start", { method: "POST", body: JSON.stringify({ interval: sec }) });
              if (myEpoch === state.monitorEpoch && mySeq === state.monitorReqSeq) state.monitor = res;
            } else {
              await api("/api/settings", { method: "POST", body: JSON.stringify({ settings: { monitor_interval: sec } }) });
              if (myEpoch === state.monitorEpoch && mySeq === state.monitorReqSeq && state.monitor) state.monitor.interval = sec;
              showToast(`已将巡检间隔设为每 ${sec} 秒`);
            }
          } finally {
            state.monitorControlBusy = false;
            syncMonitorControlsDisabled(false);
          }
          syncMonitorPoll();
          if (state.tab === "monitor" && !isSimView()) renderBody();
        });
      };
    });
    document.getElementById("btnToggleMon").onclick = (e) => {
      if (state.monitorControlBusy) return;
      withBusy(e.currentTarget, async () => {
        state.monitorControlBusy = true;
        syncMonitorControlsDisabled(true);
        const myEpoch = ++state.monitorEpoch;
        const mySeq = ++state.monitorReqSeq;
        const curMon = state.monitor || mon;
        const ep = curMon.running ? "/api/monitor/stop" : "/api/monitor/start";
        try {
          const res = await api(ep, { method: "POST", body: JSON.stringify({ interval: curMon.interval || 180 }) });
          if (myEpoch !== state.monitorEpoch || mySeq !== state.monitorReqSeq) return;
          state.monitor = res;
          syncMonitorPoll();
          Native.haptic("medium");
        } finally {
          state.monitorControlBusy = false;
          syncMonitorControlsDisabled(false);
        }
        if (state.tab === "monitor" && !isSimView()) renderBody();
      });
    };
    document.getElementById("btnCheckMon").onclick = (e) => withBusy(e.currentTarget, () => loadMonitor(true));
    document.getElementById("btnDailyBrief").onclick = openDailyBriefSheet;
    document.getElementById("btnPlaybook").onclick = openPlaybookSheet;
    const opsFoldEl = sc.querySelector(".v11-mon-ops-fold");
    if (opsFoldEl) opsFoldEl.addEventListener("toggle", () => { state.monOpsFoldOpen = Boolean(opsFoldEl.open); });
    const quietFoldEl = sc.querySelector(".v11-quiet-fold");
    if (quietFoldEl) quietFoldEl.addEventListener("toggle", () => { state.monQuietFoldOpen = Boolean(quietFoldEl.open); });
    sc.querySelectorAll(".list-row, .v11-shield-item[data-secid]").forEach((el) => { el.onclick = () => { if (el.dataset.secid) openStockInQuote(el.dataset.secid); }; });
  
    mountRiskSubTabBar(sc, "monitor");
    bindRiskSubTab(sc);
  }

  /* ---------- SHEETS ---------- */
  function openSearchSheet(opts) {
    const addMode = Boolean(opts && opts.mode === "add_watch");
    const recents = getRecentStocks();
    const recentHtml = recents.length ? `
      <div style="margin-top:10px">
        <div class="well-k" style="margin-bottom:6px">最近查看 (${recents.length})</div>
        <div class="chip-row" id="recentStockChips">
          ${recents.map((r) => `<button type="button" class="chip" data-rsid="${escHtml(r.secid)}" data-rname="${escHtml(r.name)}"><span class="chip-name">${escHtml(r.name)}</span><span class="mono" style="opacity:0.75;flex-shrink:0">${escHtml(r.code)}</span></button>`).join("")}
        </div>
      </div>
    ` : "";
    const pickTarget = async (sid, name) => {
      if (!addMode) { closeSheet(false); openStockInQuote(sid); return; }
      const targetSid = String(sid || "").trim();
      if (!targetSid || state.watchMutatingSecids.has(targetSid)) return;
      if (state.watchlist.some((w) => w.secid === targetSid)) { showToast(`${name || targetSid} 已在自选股中`); closeSheet(false); return; }
      state.watchMutatingSecids.add(targetSid);
      const mySeq = ++state.watchlistSeq;
      try {
        const r = await api("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "add", secid: targetSid, name: name || "" }) });
        if (mySeq === state.watchlistSeq) state.watchlist = mergeWatchlistSparks(r.watchlist || [], { allowSecid: targetSid });
        Native.haptic("success");
        if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
        try { window.HaoziEventBus?.emit?.("watchlist:changed", { source: "ios_search_add", secid: targetSid, count: state.watchlist.length }); } catch (_) {}
        closeSheet(false); renderBody(); showToast(`已将 ${name || targetSid} 加入自选`);
      } catch (err) {
        showToast("加自选失败：" + (err && err.message ? err.message : "请稍后重试"));
      } finally { state.watchMutatingSecids.delete(targetSid); }
    };
    openSheet(addMode ? "搜索并添加自选股" : "搜索 A股 / 港股 / 美股 / 加密货币", `
      <input type="search" class="ios-input" id="searchInput" aria-label="搜索股票或币种代码、名称" placeholder="输入代码或名称，如 NVDA、688017、00700、BTC" autocomplete="off">
      ${recentHtml}
      <div id="searchResults" style="margin-top:12px"></div>
    `, {
      afterRender: (panel, mySheetSeq) => {
        const inp = document.getElementById("searchInput");
        const box = document.getElementById("searchResults");
        let lastRenderedQuery = null;
        panel.querySelectorAll("[data-rsid]").forEach((btn) => { btn.onclick = () => pickTarget(btn.dataset.rsid, btn.dataset.rname); });
        let lastRecSig = "";
        let recRot = 0;
        const doSearch = async (q, refreshRec = false) => {
          const normQ = String(q || "").trim();
          const mySearch = ++state.searchSeq;
          if (refreshRec && !normQ) recRot = (recRot + 1) % 10000;
          box.innerHTML = `<div class="skel" style="height:48px;margin-bottom:8px"></div><div class="skel" style="height:48px;margin-bottom:8px"></div><div class="skel" style="height:48px"></div>`;
          try {
            const qs = normQ
              ? `/api/search?q=${encodeURIComponent(normQ)}`
              : `/api/search?q=&refresh=1&rot=${recRot}&_t=${Date.now()}`;
            const r = await api(qs);
            if (mySearch !== state.searchSeq || mySheetSeq !== state.sheetSeq) return;
            let list = ((r && (r.items ?? r.results)) || []).slice();
            if (!normQ && list.length > 1) {
              const sig = list.map((x) => x && x.secid).join(",");
              if (refreshRec && sig && sig === lastRecSig) {
                const step = Math.max(1, Math.min(5, list.length - 1));
                list = list.slice(step).concat(list.slice(0, step));
              }
              lastRecSig = list.map((x) => x && x.secid).join(",");
            }
            const canDirect = isValidStockCode(normQ);
            const wlSet = addMode ? new Set(state.watchlist.map((w) => w.secid)) : null;
            const recHdr = !normQ ? `<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;font-size:12px;color:var(--text-secondary)"><span>优质股票推荐（股票池 / 精选）</span><button type="button" class="ios-btn sm" id="btnIosRefreshRec" style="padding:2px 8px;font-size:12px">↻ 换一批</button></div>` : "";
            box.innerHTML = recHdr + list.slice(0, 15).map((it) => {
              const badgeHtml = addMode ? (wlSet.has(it.secid) ? `<span class="badge neutral">已自选</span>` : `<span class="badge buy">+ 加自选</span>`) : `<span class="badge neutral">查看</span>`;
              return `<div class="list-row" data-sid="${escHtml(it.secid)}" data-sname="${escHtml(it.name || "")}" role="button" tabindex="0"><div class="lr-main"><div class="lr-title"><span class="lr-name">${escHtml(it.name)}</span></div><div class="lr-sub"><span class="mono">${escHtml(it.code)}</span><span>${escHtml(it.market_label || "")}</span></div></div>${badgeHtml}</div>`;
            }).join("") || `<div class="empty-box">未找到匹配标的${canDirect ? ` · <button type="button" class="ios-btn sm primary" id="btnDirectOpen">直接按代码 ${escHtml(normQ)} ${addMode ? "+ 加自选" : "查看"}</button>` : ""}</div>`;
            lastRenderedQuery = normQ;
            const refRecBtn = document.getElementById("btnIosRefreshRec"); if (refRecBtn) refRecBtn.onclick = () => doSearch("", true);
            box.querySelectorAll(".list-row").forEach((row) => { row.onclick = () => pickTarget(row.dataset.sid, row.dataset.sname); });
            const direct = document.getElementById("btnDirectOpen");
            if (direct) direct.onclick = () => pickTarget(normQ, "");
          } catch (err) {
            if (mySearch === state.searchSeq && mySheetSeq === state.sheetSeq) {
              lastRenderedQuery = null;
              box.innerHTML = `<div class="empty-box"><p style="margin:0 0 10px">搜索失败：${escHtml(err.message || "网络异常")}</p><button type="button" class="ios-btn sm primary" id="btnRetrySearch">重试搜索</button></div>`;
              const retryBtn = document.getElementById("btnRetrySearch");
              if (retryBtn) retryBtn.onclick = () => doSearch(inp.value.trim());
            }
          }
        };
        inp.oninput = () => { clearTimeout(state.searchTimer); state.searchTimer = setTimeout(() => doSearch(inp.value.trim()), 200); };
        inp.addEventListener("keydown", (e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          clearTimeout(state.searchTimer);
          const q = inp.value.trim();
          if (!q) return;
          const firstRow = box.querySelector(".list-row[data-sid]");
          if (firstRow && q === lastRenderedQuery) pickTarget(firstRow.dataset.sid, firstRow.dataset.sname);
          else if (/^(?:(?:0|1)\.\d{6}|of\.\d{6}|(?:100|105|106|107|116|124)\.|crypto\.)/i.test(q)) pickTarget(q, "");
          else doSearch(q);
        });
        doSearch("");
        inp.focus();
      },
    });
  }

  function getProParamGroups() {
    return (window.HaoziIosHelpers && window.HaoziIosHelpers.PRO_PARAM_GROUPS) || [];
  }

  async function openSettingsSheet() {
    if (state.openingSettings) return;
    state.openingSettings = true;
    try {
      if (state.settings === null) {
        try {
          const sr = await api("/api/settings");
          if (sr && sr.settings) state.settings = sr.settings;
        } catch (_) {}
      }
    } finally {
      state.openingSettings = false;
    }
    const settingsReady = state.settings !== null;
    let origTheme = state.theme;
    let origColor = state.colorScheme;
    const origPalette = state.palette;
    const s = state.settings || { params: {} };
    const defP = (window.HaoziQuant && window.HaoziQuant.DEFAULT_PARAMS) || {};
    const p = Object.assign({}, defP, s.params || {});

    const paramCount = getProParamGroups().reduce((sum, g) => sum + g.items.length, 0);
    const proParamFields = getProParamGroups().map((grp) => `
      <div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border-subtle)">
        <div style="font-size:12px;font-weight:700;color:var(--text-primary);margin-bottom:4px">${escHtml(grp.title)}</div>
        ${grp.items.map((item) => `
          <div class="pro-param-row">
            <label class="pro-param-lbl" for="proParam_${escHtml(item.k)}">${escHtml(item.l)}</label>
            <input type="number" step="any" class="ios-input pro-param-in" id="proParam_${escHtml(item.k)}" data-pk="${escHtml(item.k)}" aria-label="${escHtml(item.l)}" value="${escHtml(p[item.k] ?? "")}" ${item.k === "position_pct" ? "readonly" : ""}>
          </div>
        `).join("")}
      </div>
    `).join("");

    const curSkin = getV91IosTheme();
    const origSkinId = curSkin.id;
    const skinPreviewHtml = `
      <button type="button" class="v91-quick-skin-bar" id="btnSettingsSkinStudio">
        <span style="display:flex;align-items:center;gap:10px;min-width:0">
          <span class="v91-studio-ico" style="width:34px;height:34px;border-radius:10px;background:${curSkin.bg}">${curSkin.svg}</span>
          <span style="min-width:0">
            <div style="font-size:13.5px;font-weight:700;color:var(--text-primary)">${escHtml(curSkin.name)}</div>
            <div style="font-size:12px;color:var(--text-secondary)">${escHtml(curSkin.motionTag)} · 4 套精选主题</div>
          </span>
        </span>
        <span class="ios-btn sm primary" style="pointer-events:none">换肤</span>
      </button>
    `;

    const wechatFoldOpen = Boolean(s.wechat_push_enabled || s.wechat_webhook_url || s.webhook_url);
    openSheet("应用与量化设置", `
      ${!settingsReady ? `<div class="well" style="margin-bottom:10px;color:var(--warn);font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:8px"><span style="min-width:0">本地配置尚未加载完成，为防止覆写已有设置，保存与重置已暂时锁定。</span><button type="button" class="ios-btn sm primary" id="btnReloadSettings">重新加载配置</button></div>` : ""}
      <div class="ios-set-hd">显示与习惯</div>
      <div class="ios-set-group">
        <div class="ios-set-row">
          <span class="form-lbl">外观日夜模式</span>
          <div class="seg" role="group" aria-label="外观日夜模式">
            <button type="button" class="seg-btn ${state.theme === "auto" ? "active" : ""}" data-th="auto" aria-pressed="${state.theme === "auto" ? "true" : "false"}">跟随系统</button>
            <button type="button" class="seg-btn ${state.theme === "dark" ? "active" : ""}" data-th="dark" aria-pressed="${state.theme === "dark" ? "true" : "false"}">夜间</button>
            <button type="button" class="seg-btn ${state.theme === "light" ? "active" : ""}" data-th="light" aria-pressed="${state.theme === "light" ? "true" : "false"}">日间</button>
          </div>
        </div>
        <div class="ios-set-row">
          <span class="form-lbl">涨跌配色习惯</span>
          <div class="seg" role="group" aria-label="涨跌配色习惯">
            <button type="button" class="seg-btn ${state.colorScheme === "cn" ? "active" : ""}" data-col="cn" aria-pressed="${state.colorScheme === "cn" ? "true" : "false"}">红涨绿跌 (A股)</button>
            <button type="button" class="seg-btn ${state.colorScheme === "intl" ? "active" : ""}" data-col="intl" aria-pressed="${state.colorScheme === "intl" ? "true" : "false"}">绿涨红跌 (美股)</button>
          </div>
        </div>
        <div class="ios-set-row">
          <span class="form-lbl">外观主题</span>
          ${skinPreviewHtml}
        </div>
      </div>

      <div class="ios-set-hd">盘中刷新与盯盘</div>
      <div class="ios-set-group">
        <label class="ios-set-row switch-row">
          <span style="min-width:0">
            <div style="font-size:13px;font-weight:600;color:var(--text-primary)">盘中自动刷新实时行情</div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:2px">交易时段无闪烁局部刷新，休市自动降频</div>
          </span>
          <input type="checkbox" class="ios-toggle" id="setAutoRefresh" ${s.auto_refresh !== false ? "checked" : ""}>
        </label>
        <div class="ios-set-row">
          <label class="form-lbl" for="setRefreshSec">盘中自动刷新频率</label>
          <select class="ios-input" id="setRefreshSec">
            <option value="5" ${Number(s.refresh_sec || 15) === 5 ? "selected" : ""}>每 5 秒（高频刷新）</option>
            <option value="15" ${Number(s.refresh_sec || 15) === 15 ? "selected" : ""}>每 15 秒（推荐）</option>
            <option value="30" ${Number(s.refresh_sec || 15) === 30 ? "selected" : ""}>每 30 秒（省电均衡）</option>
            <option value="60" ${Number(s.refresh_sec || 15) === 60 ? "selected" : ""}>每 60 秒（低频）</option>
          </select>
        </div>
        <label class="ios-set-row switch-row">
          <span style="min-width:0">
            <div style="font-size:13px;font-weight:600;color:var(--text-primary)">A 股开盘自动盯盘（每 180 秒）</div>
            <div style="font-size:12px;color:var(--text-muted);margin-top:2px">交易时段自动巡检自选股并推送策略提醒</div>
          </span>
          <input type="checkbox" class="ios-toggle" id="setAutoMonCn" ${s.auto_monitor_cn !== false ? "checked" : ""}>
        </label>
      </div>

      <div class="ios-set-hd">微信信号推送</div>
      <div class="ios-set-group">
        <label class="ios-set-row switch-row">
          <span>启用微信交易信号推送</span>
          <input type="checkbox" class="ios-toggle" id="setWechatOn" ${s.wechat_push_enabled ? "checked" : ""}>
        </label>
        <details class="ios-set-fold"${wechatFoldOpen ? " open" : ""}>
          <summary>推送地址与免打扰时段</summary>
          <div class="form-row" style="margin-top:8px">
            <label class="form-lbl" for="setWebhook">微信提醒地址或推送密钥（企业微信 / Server酱）</label>
            <div style="display:flex;gap:6px;min-width:0">
              <input type="password" autocomplete="off" class="ios-input" id="setWebhook" value="${escHtml(s.wechat_webhook_url || s.webhook_url || "")}" placeholder="粘贴机器人链接或推送密钥">
              <button type="button" class="ios-btn sm" id="btnTestWechat">测试</button>
            </div>
          </div>
          <div class="date-grid" style="margin-bottom:4px">
            <div><label class="form-lbl" for="setQuietS">免打扰开始</label><input type="time" class="ios-input" id="setQuietS" value="${escHtml(s.wechat_quiet_start != null ? s.wechat_quiet_start : "23:30")}"></div>
            <div><label class="form-lbl" for="setQuietE">免打扰结束</label><input type="time" class="ios-input" id="setQuietE" value="${escHtml(s.wechat_quiet_end != null ? s.wechat_quiet_end : "08:30")}"></div>
          </div>
        </details>
      </div>

      <div class="ios-set-hd">电脑端同步与自定义源</div>
      <div class="ios-set-group">
        <div class="ios-set-row" style="padding:10px 12px;display:flex;gap:8px;align-items:center;">
          <button type="button" class="ios-btn primary" id="btnIosOneClickSync" style="flex:1;min-height:40px;font-weight:700;">${window.HaoziIcons ? window.HaoziIcons.svg("bolt") : ""}一键全部同步</button>
          <button type="button" class="ios-btn sm" id="btnIosOpenLanSheet" style="flex-shrink:0;min-height:40px;">自选明细</button>
        </div>
        <div class="ios-set-row" style="padding:10px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <div style="min-width:0;flex:1">
            <div style="font-size:13.5px;font-weight:600;">Wi-Fi 后台自动同步</div>
            <div class="form-hint" style="margin-top:2px;">连接 Wi-Fi 后自动发现电脑并同步：排序静默同步，增删股票弹窗确认</div>
            <div id="hzAutoLanStatusPill" style="margin-top:4px;font-size:12px;color:var(--hz-accent-2,var(--accent-gold,#d4af37));">${escHtml((window.HaoziLanAutoSync && window.HaoziLanAutoSync.getStatusText()) || "连接 Wi-Fi 后后台自动同步")}</div>
            <button type="button" class="ios-btn sm" id="btnIosSyncDictPool" style="margin-top:6px;padding:4px 10px;font-size:12px">仅更新字典与选股池</button>
          </div>
          <label class="ios-switch" style="flex-shrink:0"><input type="checkbox" id="setLanAutoSync" ${s.lan_auto_sync !== false ? "checked" : ""}><span class="ios-slider"></span></label>
        </div>
        <details class="ios-set-fold">
          <summary>电脑端局域网同步与选股数据源</summary>
          <div class="form-row" style="margin-top:8px">
            <label class="form-lbl" for="setPcUrl">电脑端同步地址（选填，同一 Wi-Fi 下自动同步）</label>
            <input type="url" class="ios-input" id="setPcUrl" value="${escHtml(s.pc_server_url || "")}" placeholder="http://192.168.x.x:8765">
          </div>
          <div class="form-row" style="margin-bottom:4px">
            <label class="form-lbl" for="setRadarUrl">趋势选股自定义数据源（选填，留空即手机直接算）</label>
            <input type="url" class="ios-input" id="setRadarUrl" value="${escHtml(s.radar_url || "")}" placeholder="留空自动使用本机计算，也可填电脑端或云端地址">
            <div class="form-hint" id="setRadarUrlHint">${(!s.radar_url && s.pc_server_url) ? "留空时自动使用电脑端同步数据，连不上时自动切换手机直接算" : "新手留空即可：手机直接算趋势选股，无需任何配置"}</div>
          </div>
        </details>
      </div>

      <div class="ios-set-hd">行情源诊断与量化参数</div>
      <div class="ios-set-group">
        <details class="ios-set-fold">
          <summary>行情数据源偏好与 5 源测活</summary>
          <div class="form-row" style="margin-top:8px;margin-bottom:4px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px">
              <label class="form-lbl" for="setDataSource" style="margin:0">行情数据源偏好</label>
              <button type="button" class="ios-btn sm" id="btnProbeSources" style="padding:3px 8px;font-size:12px">检测连通性</button>
            </div>
            <select class="ios-input" id="setDataSource">
              <option value="auto" ${s.data_source === "auto" ? "selected" : ""}>自动优选（多源自动切换 · 推荐）</option>
              <option value="tencent" ${s.data_source === "tencent" ? "selected" : ""}>腾讯行情优先（A股/港/美实时）</option>
              <option value="eastmoney" ${s.data_source === "eastmoney" ? "selected" : ""}>东方财富优先（全市场批量）</option>
              <option value="sina" ${s.data_source === "sina" ? "selected" : ""}>新浪财经优先（A/港/美实时）</option>
              <option value="yahoo" ${s.data_source === "yahoo" ? "selected" : ""}>Yahoo Finance 优先（美/港/A股）</option>
              <option value="stooq" ${s.data_source === "stooq" ? "selected" : ""}>Stooq 全球日线（美/港股备用）</option>
            </select>
            <div id="iosSourceStatusBox" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;font-size:12px;color:var(--text-muted)">正在读取 5 大行情源状态…</div>
          </div>
        </details>
        <details class="ios-set-fold pro-fold">
          <summary>专业量化策略参数（${paramCount} 项 · 新手无需修改）</summary>
          <div class="form-hint" style="margin-top:8px">${window.HaoziIcons ? window.HaoziIcons.svg("bulb") : ""}新手无需修改，系统已按历史表现设好默认值，保持默认即可。</div>
          <div style="margin-top:8px">${proParamFields}</div>
        </details>
      </div>

      <div id="iosV25PoolCacheMount"></div>
      <div id="iosV253DiagLogMount"></div>
      <div class="ios-set-footer">
        <div class="btn-row">
          <button type="button" class="ios-btn" id="btnResetParams" ${!settingsReady ? "disabled" : ""}>恢复桌面默认</button>
          <button type="button" class="ios-btn primary" id="btnSaveSettings" ${!settingsReady ? "disabled" : ""}>保存设置</button>
        </div>
      </div>
      <p style="margin:12px 2px 2px;font-size:12px;color:var(--text-muted);line-height:1.5;text-align:center">风险提示与免责声明：本工具仅供量化策略学习与模拟回测参考，不构成任何投资建议，股市有风险，投资需谨慎。</p>
    `, {
      onCloseRollback: () => {
        state.theme = origTheme;
        state.colorScheme = origColor;
        state.palette = origPalette;
        applyVisualPrefs(origTheme, origColor, origPalette);
        redrawActiveCharts();
      },
      afterRender: (panel, mySheetSeq) => {
        let selTh = origTheme, selCol = origColor, selPal = origPalette;
        if (window.HaoziV15PoolCacheUI && typeof window.HaoziV15PoolCacheUI.mount === "function") window.HaoziV15PoolCacheUI.mount(panel.querySelector("#iosV25PoolCacheMount"));
        if (window.HaoziIosDiagExport && typeof window.HaoziIosDiagExport.mount === "function") window.HaoziIosDiagExport.mount(panel.querySelector("#iosV253DiagLogMount"));
        const reloadBtn = document.getElementById("btnReloadSettings");
        if (reloadBtn) {
          reloadBtn.onclick = () => withBusy(reloadBtn, async () => {
            const sr = await api("/api/settings");
            if (mySheetSeq !== state.sheetSeq) return;
            if (sr && sr.settings) {
              state.settings = sr.settings;
              showToast("配置已加载");
              openSettingsSheet();
            } else {
              showToast("配置加载失败，请稍后重试");
            }
          });
        }
        const skinStudioBtn = document.getElementById("btnSettingsSkinStudio");
        if (skinStudioBtn) {
          skinStudioBtn.onclick = () => {
            Native.haptic("selection");
            (window.__haoziOpenV91ThemeSheet || openV91ThemeSheet)();
          };
        }
        const _instantPersistVisual = (patchObj) => {
          if (state.settingsBusy) return;
          state.settingsSeq += 1;
          state.theme = selTh;
          state.colorScheme = selCol;
          origTheme = selTh;
          origColor = selCol;
          lsSet("hz_theme", selTh); if (patchObj && patchObj.theme) { const _m = { scheme: document.documentElement.dataset.v91Scheme || lsGet("hz_v91_scheme", "obsidian_glass"), theme: selTh, updated_at: Date.now(), explicit: true, source: "iPhone" }; try { localStorage.setItem("hz_v2022_skin_meta", JSON.stringify(_m)); window.dispatchEvent(new CustomEvent("haozi:skin-changed", { detail: _m })); } catch (_) {} }
          lsSet("hz_color", selCol);
          applyVisualPrefs(selTh, selCol, selPal, { syncNative: true });
          redrawActiveCharts();
          if (state.settings && typeof state.settings === "object") Object.assign(state.settings, patchObj);
          api("/api/settings", { method: "POST", body: JSON.stringify(patchObj) }).catch(() => {});
        };
        panel.querySelectorAll("[data-th]").forEach((b) => {
          b.onclick = () => {
            if (state.settingsBusy) return;
            selTh = b.dataset.th;
            Native.haptic("selection");
            panel.querySelectorAll("[data-th]").forEach((x) => { const act = x === b; x.classList.toggle("active", act); x.setAttribute("aria-pressed", act ? "true" : "false"); });
            _instantPersistVisual({ theme: selTh });
          };
        });
        panel.querySelectorAll("[data-col]").forEach((b) => {
          b.onclick = () => {
            if (state.settingsBusy) return;
            selCol = b.dataset.col;
            Native.haptic("selection");
            panel.querySelectorAll("[data-col]").forEach((x) => { const act = x === b; x.classList.toggle("active", act); x.setAttribute("aria-pressed", act ? "true" : "false"); });
            _instantPersistVisual({ color_scheme: selCol });
          };
        });
        const refreshAfterSettingsChange = () => {
          if (state.analysisCache && typeof state.analysisCache.clear === "function") state.analysisCache.clear();
          state.intraday = null;
          state.pool = null;
          state.poolError = "";
          state.aiSim = null;
          state.aiSimKey = "";
          state.aiSimError = "";
          loadOverview(true).catch(() => {});
          loadBootstrap(true).catch(() => {}); window.HaoziIosV15UI?.invalidateAfterSettings?.();
          if (state.tab === "quote") {
            loadStock(state.secid, { forceRefresh: true });
          } else if (state.tab === "pool" && !isSimView() && !window.HaoziIosV15UI?.ownsRealtime) {
            if (state.poolSubTab === "autopilot") loadIosAutopilot(true);
            else if (state.poolSubTab === "radar" && state.radarSourceTab !== "global_etf") loadRadar(true);
            else loadPool(true);
          } else if (isSimView()) {
            if (state.simSubTab === "backtest") loadAiSim(true);
            else loadLiveSim({ action: "status" });
          }
        };
        document.getElementById("btnTestWechat").onclick = (e) => withBusy(e.currentTarget, async () => {
          const urlVal = document.getElementById("setWebhook").value.trim();
          const r = await api("/api/analyze", {
            method: "POST",
            body: JSON.stringify({ secid: "__WECHAT_TEST__", wechat_webhook_url: urlVal, webhook_url: urlVal }),
          });
          showToast(r.message || r.error || (r.ok ? "测试推送已发送" : "推送失败"));
        });
        const syncSettingsActionBtns = (busy) => {
          const rb = document.getElementById("btnResetParams");
          const sb = document.getElementById("btnSaveSettings");
          if (rb) rb.disabled = busy || !settingsReady;
          if (sb) sb.disabled = busy || !settingsReady;
          panel.querySelectorAll("[data-th],[data-col]").forEach((x) => { x.disabled = Boolean(busy); });
        };
        let resetArmTimer = null;
        document.getElementById("btnResetParams").onclick = (e) => {
          if (state.settingsBusy) return;
          const btn = e.currentTarget;
          if (btn.dataset.armed !== "1") {
            btn.dataset.armed = "1";
            btn.classList.add("danger");
            btn.textContent = "再次点击确认恢复";
            Native.haptic("warning");
            clearTimeout(resetArmTimer);
            resetArmTimer = setTimeout(() => {
              btn.dataset.armed = "0";
              btn.classList.remove("danger");
              btn.textContent = "恢复桌面默认";
            }, 4000);
            return;
          }
          clearTimeout(resetArmTimer);
          btn.dataset.armed = "0";
          btn.classList.remove("danger");
          btn.textContent = "恢复桌面默认";
          withBusy(btn, async () => {
            state.settingsBusy = true;
            syncSettingsActionBtns(true);
            const mySeq = ++state.settingsSeq;
            try {
              const r = await api("/api/settings", { method: "POST", body: JSON.stringify({ reset: true }) });
              if (mySeq !== state.settingsSeq) return;
              state.settings = r.settings || {};
              origTheme = state.theme; origColor = state.colorScheme;
              state.mode = normalizeClientMode(state.settings.mode || "auto_best");
              state.range = state.settings.range || "1y";
              state.appliedMode = state.mode;
              state.appliedRange = state.range;
              state.customStart = "";
              state.customEnd = "";
              state.customApplied = false;
              state.appliedCustomStart = "";
              state.appliedCustomEnd = "";
              state.appliedCustomApplied = false;
              state.radarStMult = null;
              state.radarContext = null;
              state.analysis = null;
              state.aiRange = (state.settings.range && state.settings.range !== "custom") ? state.settings.range : "1y";
              state.userDirtyModeRange = false;
              showToast("已恢复桌面版默认量化参数");
              closeSheet(true);
              refreshAfterSettingsChange();
            } finally {
              state.settingsBusy = false;
              syncSettingsActionBtns(false);
            }
          });
        };
        const pcUrlIn = document.getElementById("setPcUrl");
        const radarUrlIn = document.getElementById("setRadarUrl");
        const radarHintEl = document.getElementById("setRadarUrlHint");
        const syncRadarHint = () => {
          if (!radarHintEl) return;
          const rVal = radarUrlIn ? radarUrlIn.value.trim() : "";
          const pVal = pcUrlIn ? pcUrlIn.value.trim() : "";
          radarHintEl.style.display = "";
          if (rVal) {
            radarHintEl.textContent = "已填写自定义数据源，连不上时会自动切换为手机直接算";
          } else if (pVal) {
            radarHintEl.textContent = "留空时自动使用电脑端同步数据，连不上时自动切换手机直接算";
          } else {
            radarHintEl.textContent = "新手留空即可：手机直接算趋势选股，无需任何配置";
          }
        };
        const oneClickSyncBtn = document.getElementById("btnIosOneClickSync");
        if (oneClickSyncBtn) oneClickSyncBtn.onclick = async () => { oneClickSyncBtn.disabled = true; oneClickSyncBtn.textContent = "正在一键同步…"; Native.haptic("light"); try { const r = window.HaoziLanAutoSync && window.HaoziLanAutoSync.syncAllNow ? await window.HaoziLanAutoSync.syncAllNow({ forceScan: true }) : null; showToast(r && r.ok ? `已一键同步${r.pcName ? ` · ${r.pcName}` : ""}${r.syncedPool ? ` · 选股池 ${r.syncedPool} 只` : ""}` : ((r && r.error) || "请确认已连接同一 Wi-Fi 且电脑端已开启")); } finally { oneClickSyncBtn.disabled = false; oneClickSyncBtn.textContent = "一键全部同步"; } };
        const openLanBtn = document.getElementById("btnIosOpenLanSheet");
        if (openLanBtn) openLanBtn.onclick = () => { Native.haptic("selection"); window.__haoziOpenLanSyncSheet?.(); };
        const syncDpBtn = document.getElementById("btnIosSyncDictPool"); if (syncDpBtn) syncDpBtn.onclick = async () => { syncDpBtn.disabled = true; syncDpBtn.textContent = "同步中…"; try { const r = window.HaoziLanAutoSync ? await window.HaoziLanAutoSync.syncAllDictAndPoolNow() : null; showToast(r && r.ok ? `已更新字典 ${r.syncedDict || 0} 条${r.syncedPool ? ` · 同步选股池 ${r.syncedPool} 只` : ""}` : "同步失败，请检查网络或电脑连接"); } finally { syncDpBtn.disabled = false; syncDpBtn.textContent = "仅更新字典与选股池"; } };
        if (pcUrlIn) pcUrlIn.addEventListener("input", syncRadarHint);
        if (radarUrlIn) radarUrlIn.addEventListener("input", syncRadarHint);
        syncRadarHint();

        document.getElementById("btnSaveSettings").onclick = (e) => {
          if (state.settingsBusy) return;
          withBusy(e.currentTarget, async () => {
            if (state.settings === null) return showToast("配置尚未就绪，已保护原设置不被覆写");
            const pcUrl = document.getElementById("setPcUrl").value.trim();
            if (pcUrl && !/^https?:\/\//i.test(pcUrl)) return showToast("PC 联动地址必须以 http:// 或 https:// 开头");
            const radarUrl = (document.getElementById("setRadarUrl") ? document.getElementById("setRadarUrl").value : "").trim();
            if (radarUrl && !/^https?:\/\//i.test(radarUrl)) return showToast("选股数据源 URL 必须以 http:// 或 https:// 开头");
            const webhookVal = document.getElementById("setWebhook").value.trim();
            const nextParams = {};
            const paramInputs = Array.from(panel.querySelectorAll(".pro-param-in"));
            for (const inp of paramInputs) {
              if (inp.validity && (inp.validity.badInput || inp.validity.rangeUnderflow || inp.validity.rangeOverflow)) {
                return showToast(`参数「${inp.dataset.pk || ""}」数值超出范围或格式无效`);
              }
              if (inp.value !== "" && Number.isFinite(Number(inp.value))) nextParams[inp.dataset.pk] = Number(inp.value);
            }
            const rawRefSec = Number(document.getElementById("setRefreshSec") ? document.getElementById("setRefreshSec").value : 15);
            const clampedRefSec = Math.max(5, Math.min(3600, Number.isFinite(rawRefSec) && rawRefSec > 0 ? Math.round(rawRefSec) : 15));
            const payload = {
              settings: {
                auto_refresh: Boolean(document.getElementById("setAutoRefresh") ? document.getElementById("setAutoRefresh").checked : true),
                refresh_sec: clampedRefSec,
                auto_monitor_cn: Boolean(document.getElementById("setAutoMonCn") ? document.getElementById("setAutoMonCn").checked : true),
                data_source: document.getElementById("setDataSource").value,
                wechat_webhook_url: webhookVal,
                webhook_url: webhookVal,
                wechat_push_enabled: document.getElementById("setWechatOn").checked,
                wechat_quiet_start: (document.getElementById("setQuietS").value || "").trim(),
                wechat_quiet_end: (document.getElementById("setQuietE").value || "").trim(),
                pc_server_url: pcUrl,
                use_pc_server: !!pcUrl,
                lan_auto_sync: Boolean(document.getElementById("setLanAutoSync") ? document.getElementById("setLanAutoSync").checked : true),
                radar_url: radarUrl,
                params: nextParams,
              },
            };
            state.settingsBusy = true;
            syncSettingsActionBtns(true);
            const mySeq = ++state.settingsSeq;
            try {
              const r = await api("/api/settings", { method: "POST", body: JSON.stringify(payload) });
              if (mySeq !== state.settingsSeq) return;
              state.settings = r.settings || payload.settings;
              if (window.HaoziLanAutoSync && typeof window.HaoziLanAutoSync.setEnabledLocal === "function") {
                window.HaoziLanAutoSync.setEnabledLocal(state.settings.lan_auto_sync !== false);
              }
              state.theme = selTh;
              state.colorScheme = selCol;
              state.palette = selPal;
              lsSet("hz_theme", selTh); { const _m = { scheme: document.documentElement.dataset.v91Scheme || lsGet("hz_v91_scheme", "obsidian_glass"), theme: selTh, updated_at: Date.now(), explicit: true, source: "iPhone" }; try { localStorage.setItem("hz_v2022_skin_meta", JSON.stringify(_m)); window.dispatchEvent(new CustomEvent("haozi:skin-changed", { detail: _m })); } catch (_) {} }
              lsSet("hz_color", selCol);
              lsSet("hz_palette", selPal);
              applyVisualPrefs(selTh, selCol, selPal);
              Native.haptic("success");
              showToast("设置已保存");
              closeSheet(false);
              redrawActiveCharts();
              refreshAfterSettingsChange();
              syncLiveAutoRefresh();
            } finally {
              state.settingsBusy = false;
              syncSettingsActionBtns(false);
            }
          });
        };
      },
    });
  }

  async function openStressTestSheet() {
    const seq = openSheet("策略压力体检", `<div class="skel" style="height:120px"></div>`);
    try {
      const useActiveCustom = (state.range === "custom" && state.customApplied && state.customStart && state.customEnd);
      const useAppliedCustom = (state.range === "custom" && !useActiveCustom && state.appliedRange === "custom" && state.appliedCustomApplied && state.appliedCustomStart && state.appliedCustomEnd);
      const stressRange = useActiveCustom
        ? "custom"
        : (state.range === "custom"
          ? (useAppliedCustom ? "custom" : ((state.appliedRange && state.appliedRange !== "custom") ? state.appliedRange : "1y"))
          : state.range);
      const payload = {
        secid: "__STRESS_TEST__",
        target_secid: state.secid,
        mode: state.mode,
        resolved_mode: state.analysis && state.analysis.mode,
        range: stressRange,
      };
      if (state.settings && state.settings.params) {
        payload.params = state.settings.params;
      }
      if (useActiveCustom) {
        payload.start = state.customStart;
        payload.end = state.customEnd;
      } else if (useAppliedCustom) {
        payload.start = state.appliedCustomStart;
        payload.end = state.appliedCustomEnd;
      }
      const r = await api("/api/analyze", { method: "POST", body: JSON.stringify(payload) });
      if (seq !== state.sheetSeq) return;
      const body = document.getElementById("sheetBody");
      if (!body) return;
      const fr = r.friction || {};
      const frRows = Array.isArray(fr.rows) ? fr.rows : [];
      const sv = r.sensitivity || {};
      const svRows = Array.isArray(sv.rows) ? sv.rows : [];
      const tr = r.truncation || null;
      const trPassedTxt = tr ? (tr.passed === true ? "通过" : (tr.passed === false ? "未通过" : "样本不足")) : "";
      const trBadgeCls = tr ? (tr.passed === true ? "buy" : (tr.passed === false ? "sell" : "neutral")) : "neutral";
      const trBadgeTxt = tr ? (tr.passed === true ? "✓ 通过" : (tr.passed === false ? "✕ 未通过" : "— 样本不足")) : "";
      const trLine = tr ? `\n防“事后诸葛亮”真实性检验: ${trPassedTxt} (${tr.verdict || ""})` : "";
      body.innerHTML = `
        <div class="well" style="margin-bottom:10px">
          <div class="gcard-title">成交价差抗压测试 · ${escHtml(fr.verdict || "--")}</div>
          ${frRows.length ? frRows.map((x) => `<div class="well-k" style="margin-top:6px">额外价差 +${(Number(x.slip_bps || 0) / 100).toFixed(2)}%：收益 <b class="${upDownCls(x.total_return_pct)}">${fmtPct(x.total_return_pct)}</b> · 稳健度 ${escHtml(x.sharpe_ratio ?? "--")} · 最大回撤 ${fmtDrawdown(x.max_drawdown_pct)}</div>`).join("") : `<div class="well-k" style="margin-top:6px">暂无价差测试数据</div>`}
        </div>
        <div class="well" style="margin-bottom:10px">
          <div class="gcard-title">止损微调稳定性 · ${escHtml(sv.grade || "--")} (收益波动 ${escHtml(sv.spread_pct ?? "--")}%)</div>
          ${svRows.length ? svRows.map((x) => `<div class="well-k" style="margin-top:6px">${escHtml(x.label || "")}：收益 <b class="${upDownCls(x.total_return_pct)}">${fmtPct(x.total_return_pct)}</b> · 交易 ${Number(x.trade_count || 0)} 笔</div>`).join("") : `<div class="well-k" style="margin-top:6px">暂无稳定性数据</div>`}
        </div>
        ${tr ? `
          <div class="well" style="margin-bottom:10px">
            <div class="gcard-hd" style="margin-bottom:4px">
              <div class="gcard-title">防“事后诸葛亮”真实性检验</div>
              <span class="badge ${trBadgeCls}">${trBadgeTxt}</span>
            </div>
            <div class="well-k">${tr.cut_date ? `检验节点 ${escHtml(tr.cut_date)} · ` : ""}${escHtml(tr.verdict || (tr.passed === true ? "历史买卖信号前后完全一致，绝无偷看未来行情" : (tr.passed === false ? "历史信号存在偏差，请谨慎参考" : "检验区间内暂无交易，暂无法判定")))}</div>
          </div>
        ` : ""}
        <button type="button" class="ios-btn primary" id="btnShareStress" style="width:100%">分享体检报告</button>
      `;
      document.getElementById("btnShareStress").onclick = (e) => withBusy(e.currentTarget, () => shareTextFile(
        `stress_${state.secid}.txt`,
        `浩子搞钱助手 · ${r.name || state.secid} 压力体检 (${r.mode_label || state.mode})\n成交价差抗压结论: ${fr.verdict || "--"}\n止损微调稳定性: ${sv.grade || "--"} (收益波动 ${sv.spread_pct ?? "--"}%)${trLine}`
      ));
    } catch (err) {
      if (seq !== state.sheetSeq) return;
      const body = document.getElementById("sheetBody");
      if (body) {
        body.innerHTML = `<div class="empty-box"><p style="margin:0 0 12px">${escHtml(err.message || "体检失败")}</p><button type="button" class="ios-btn sm primary" id="btnRetryStress">重试体检</button></div>`;
        const rb = document.getElementById("btnRetryStress");
        if (rb) rb.onclick = () => openStressTestSheet();
      }
    }
  }

  async function openDailyBriefSheet() {
    const seq = openSheet("每日复盘简报", `<div class="skel" style="height:140px"></div>`);
    try {
      const r = await api("/api/analyze", { method: "POST", body: JSON.stringify({ secid: "__DAILY_BRIEF__" }) });
      if (seq !== state.sheetSeq) return;
      const body = document.getElementById("sheetBody");
      if (!body) return;
      body.innerHTML = `
        <div class="well-grid-3" style="margin-bottom:10px">
          <div class="well"><div class="well-k">买点信号</div><div class="well-v c-up">${(r.buy_alerts || []).length}</div></div>
          <div class="well"><div class="well-k">卖点预警</div><div class="well-v c-down">${(r.sell_alerts || []).length}</div></div>
          <div class="well"><div class="well-k">临近止损</div><div class="well-v c-warn">${(r.near_stop || []).length}</div></div>
        </div>
        <pre class="brief-pre" id="briefPreText"></pre>
        <div class="btn-row" style="margin-top:12px">
          <button type="button" class="ios-btn" id="btnExportBrief">原生分享简报</button>
          <button type="button" class="ios-btn primary" id="btnPushBrief">推送微信</button>
        </div>
      `;
      let mdText = String(r.markdown || "").trim();
      if (!mdText) {
        const briefDate = r.date || bjTodayISO();
        const lines = [`# 每日复盘简报 (${briefDate})`];
        const appendSec = (title, arr) => {
          if (!Array.isArray(arr) || !arr.length) return;
          lines.push("", `## ${title} (${arr.length})`);
          arr.forEach((it) => {
            if (typeof it === "string") { lines.push(`- ${it}`); return; }
            if (!it || typeof it !== "object") return;
            const nm = it.name || it.secid || it.code || "";
            const cd = it.code ? ` (${it.code})` : "";
            const px = it.price != null ? ` 现价 ${it.price}` : "";
            const rs = it.reason || it.action_label || it.message || "";
            lines.push(`- ${nm}${cd}${px}${rs ? ` · ${rs}` : ""}`);
          });
        };
        appendSec("买点信号", r.buy_alerts);
        appendSec("卖点预警", r.sell_alerts);
        appendSec("临近止损", r.near_stop);
        appendSec("我的持仓", r.my_holdings);
        if (typeof r.summary === "string" && r.summary.trim()) lines.push("", r.summary.trim());
        if (lines.length > 1) mdText = lines.join("\n");
      }
      document.getElementById("briefPreText").textContent = mdText || "暂无简报内容";
      const exportBtn = document.getElementById("btnExportBrief");
      if (exportBtn) {
        if (!mdText) exportBtn.disabled = true;
        exportBtn.onclick = (e) => withBusy(e.currentTarget, () => shareTextFile(`daily_brief_${r.date || "today"}.md`, mdText));
      }
      document.getElementById("btnPushBrief").onclick = (e) => withBusy(e.currentTarget, async () => {
        const pr = await api("/api/analyze", { method: "POST", body: JSON.stringify({ secid: "__DAILY_BRIEF__", push_wechat: true }) });
        if (seq !== state.sheetSeq) return;
        const isPushed = Boolean(pr && (pr.pushed ?? (pr.wechat_push && pr.wechat_push.ok)));
        showToast(isPushed ? "已推送至微信" : ((pr && pr.wechat_push && (pr.wechat_push.message || pr.wechat_push.error)) || (pr && (pr.message || pr.error)) || "请先在设置中配置微信推送"));
      });
    } catch (err) {
      if (seq !== state.sheetSeq) return;
      const body = document.getElementById("sheetBody");
      if (body) {
        body.innerHTML = `<div class="empty-box"><p style="margin:0 0 12px">${escHtml(err.message || "生成失败")}</p><button type="button" class="ios-btn sm primary" id="btnRetryBrief">重新生成</button></div>`;
        const rb = document.getElementById("btnRetryBrief");
        if (rb) rb.onclick = () => openDailyBriefSheet();
      }
    }
  }

  async function openPoolTrackerSheet() {
    clearTimeout(state.trackerPollTimer);
    state.trackerPollTimer = null;
    state._trackerResumePoll = null;
    const seq = openSheet("历史选股池追踪", `<div class="skel" style="height:100px"></div>`, {
      onCloseRollback: () => {
        clearTimeout(state.trackerPollTimer);
        state.trackerPollTimer = null;
        state._trackerResumePoll = null;
      },
    });
    let wasBackfillRunning = false;
    let trackerFetching = false;

    const syncTrackerButtons = (body, busy) => {
      if (!body) return;
      const snapBtn = body.querySelector("#btnSnapNow");
      if (snapBtn) snapBtn.disabled = busy;
      body.querySelectorAll("[data-delsnap]").forEach((b) => { b.disabled = busy; });
    };

    const scheduleBackfillPoll = () => {
      state._trackerResumePoll = () => {
        if (seq === state.sheetSeq && !state.trackerPollTimer && !trackerFetching) renderTrackerInPlace(true);
      };
      clearTimeout(state.trackerPollTimer);
      state.trackerPollTimer = setTimeout(() => {
        state.trackerPollTimer = null;
        if (seq !== state.sheetSeq || document.hidden) return;
        renderTrackerInPlace(true);
      }, 2000);
    };

    const renderTrackerInPlace = async (isPoll) => {
      if (trackerFetching) return;
      trackerFetching = true;
      try {
        const r = await api("/api/analyze", { method: "POST", body: JSON.stringify({ secid: "__POOL_TRACKER__", action: "list" }) });
        if (seq !== state.sheetSeq) return;
        const body = document.getElementById("sheetBody");
        if (!body) return;
        const backfillRunning = Boolean(r && r.backfill && r.backfill.running);
        if (backfillRunning) {
          wasBackfillRunning = true;
          scheduleBackfillPoll();
        } else {
          state._trackerResumePoll = null;
          if (isPoll && wasBackfillRunning) {
            wasBackfillRunning = false;
            showToast("历史选股记录已补全");
          }
        }
        const snaps = Array.isArray(r.snapshots) ? r.snapshots : [];
        const sum = r.summary || {};
        const avgRet = sum.overall_avg_return_pct != null ? Number(sum.overall_avg_return_pct) : null;
        const winRate = sum.overall_win_rate_pct != null ? Number(sum.overall_win_rate_pct) : null;
        const disableActions = state.trackerMutating || backfillRunning;
        body.innerHTML = `
          <div class="well-grid-3" style="margin-bottom:10px">
            <div class="well"><div class="well-k">记录 / 标的</div><div class="well-v">${Number(sum.total_snapshots ?? snaps.length)} / ${Number(sum.total_picks ?? 0)}</div></div>
            <div class="well"><div class="well-k">平均收益</div><div class="well-v ${avgRet != null ? upDownCls(avgRet) : ""}">${avgRet != null ? fmtPct(avgRet) : "--"}</div></div>
            <div class="well"><div class="well-k">整体胜率</div><div class="well-v">${winRate != null && Number.isFinite(winRate) ? winRate.toFixed(1) + "%" : "--"}</div></div>
          </div>
          ${backfillRunning ? `<div class="well" style="margin-bottom:10px;color:var(--accent);font-size:12px">电脑端正在补全历史选股记录，每 2 秒自动刷新进度...</div>` : ""}
          <button type="button" class="ios-btn primary" id="btnSnapNow" style="width:100%;margin-bottom:10px" ${disableActions ? "disabled" : ""}>${backfillRunning ? "后台回填中..." : "记录今日实盘 Top5 快照"}</button>
          ${snaps.map((sn) => {
            const picks = Array.isArray(sn.picks) ? sn.picks : [];
            return `
            <div class="well" style="margin-bottom:8px">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
                <div>
                  <div class="gcard-title">${escHtml(sn.snapshot_date)} · ${escHtml(sn.source || "")}</div>
                  <div class="well-k">标的 ${Number(sn.pick_count || picks.length || 0)} 只 · 均益 <b class="${upDownCls(sn.avg_return_pct)}">${sn.avg_return_pct != null ? fmtPct(sn.avg_return_pct) : "--"}</b> · 胜率 ${sn.win_rate_pct != null ? escHtml(sn.win_rate_pct) + "%" : "--"}</div>
                </div>
                <button type="button" class="del-btn" data-delsnap="${escHtml(sn.snapshot_id)}" aria-label="删除 ${escHtml(sn.snapshot_date || "")} 记录" ${disableActions ? "disabled" : ""}>✕</button>
              </div>
              ${picks.length ? `
                <div style="margin-top:8px;display:flex;flex-direction:column;gap:4px">
                  ${picks.map((pk) => {
                    const pDec = is3DecAsset(pk.secid, pk.asset_type) ? 3 : 2;
                    const pCur = currencySym(pk.region, pk.secid);
                    const pBase = pk.base_price ?? pk.pick_price;
                    return `
                      <div class="list-row" data-pksid="${escHtml(pk.secid)}" role="button" tabindex="0" style="padding:6px 8px;margin-bottom:0">
                        <div class="lr-main">
                          <div class="lr-title" style="font-size:12.5px"><span class="lr-name">${escHtml(pk.name || pk.secid)}</span> <span class="mono" style="font-size:12px;color:var(--text-secondary)">${escHtml(pk.code || "")}</span></div>
                        </div>
                        <div class="lr-right">
                          <div class="mono" style="font-size:12px">基准 ${pCur}${fmtPx(pBase, pDec)} · <b class="${upDownCls(pk.since_pick_pct ?? pk.return_pct)}">${(pk.since_pick_pct ?? pk.return_pct) != null ? fmtPct(pk.since_pick_pct ?? pk.return_pct) : "--"}</b></div>
                        </div>
                      </div>
                    `;
                  }).join("")}
                </div>
              ` : `<div class="well-k" style="margin-top:6px">首选 ${escHtml(sn.best_pick && typeof sn.best_pick === "object" ? (sn.best_pick.name || sn.best_pick.code || "--") : (sn.best_pick || "--"))}</div>`}
            </div>
          `;
          }).join("") || `<div class="empty-box">暂无历史选股记录</div>`}
        `;
        body.querySelectorAll("[data-pksid]").forEach((row) => {
          row.onclick = () => { closeSheet(false); openStockInQuote(row.dataset.pksid); };
        });
        const snapBtn = body.querySelector("#btnSnapNow");
        if (snapBtn) {
          snapBtn.onclick = () => {
            if (state.trackerMutating) return;
            withBusy(snapBtn, async () => {
              state.trackerMutating = true;
              syncTrackerButtons(body, true);
              try {
                const br = await api("/api/analyze", { method: "POST", body: JSON.stringify({ secid: "__POOL_TRACKER__", action: "snapshot" }) });
                if (seq !== state.sheetSeq) return;
                if (br && br.backfill && br.backfill.running) {
                  wasBackfillRunning = true;
                  showToast("电脑端正在补全历史选股记录，请稍候...");
                  scheduleBackfillPoll();
                } else {
                  showToast("已保存当前精选前 5 名记录");
                }
              } finally {
                state.trackerMutating = false;
                syncTrackerButtons(document.getElementById("sheetBody"), false);
              }
              if (seq === state.sheetSeq) await renderTrackerInPlace(false);
            });
          };
        }
        body.querySelectorAll("[data-delsnap]").forEach((btn) => {
          btn.onclick = () => {
            if (state.trackerMutating) return;
            withBusy(btn, async () => {
              state.trackerMutating = true;
              syncTrackerButtons(body, true);
              try {
                await api("/api/analyze", { method: "POST", body: JSON.stringify({ secid: "__POOL_TRACKER__", action: "delete", snapshot_id: btn.dataset.delsnap }) });
              } finally {
                state.trackerMutating = false;
                syncTrackerButtons(document.getElementById("sheetBody"), false);
              }
              if (seq === state.sheetSeq) await renderTrackerInPlace(false);
            });
          };
        });
      } catch (err) {
        if (seq !== state.sheetSeq) return;
        const body = document.getElementById("sheetBody");
        if (body) {
          body.innerHTML = `<div class="empty-box"><p style="margin:0 0 12px">${escHtml(err.message || "加载失败")}</p><button type="button" class="ios-btn sm primary" id="btnRetryTracker">重试加载</button></div>`;
          const rb = document.getElementById("btnRetryTracker");
          if (rb) rb.onclick = () => renderTrackerInPlace(false);
        }
      } finally {
        trackerFetching = false;
      }
    };

    await renderTrackerInPlace(false);
  }

  function openPlaybookSheet() {
    const html = (window.HaoziIosHelpers && typeof window.HaoziIosHelpers.getPlaybookHtml === "function") ? window.HaoziIosHelpers.getPlaybookHtml() : "";
    openSheet("策略通俗指南", html);
  }

  async function shareTextFile(filename, content) {
    const safeName = sanitizeFilename(filename, "export.txt");
    const res = await Native.shareFile(safeName, content);
    if (res && res.ok) showToast("已调起系统分享");
    else showToast((res && res.error) || "当前环境暂不支持系统分享");
  }

  async function exportTradesCSV() {
    if (!state.analysis || !(state.analysis.trades || []).length) return showToast("当前区间暂无交易可导出");
    const meta = state.analysis.meta || {};
    const cur = meta.currency || currencyCodeOf(meta.region, state.secid);
    const header = "\uFEFF" + ["序号", "币种", "状态", "买入日", "买入价", "卖出日", "卖出价", "持有天数", "收益率%", "盈亏", "平仓原因"].map(csvCell).join(",") + "\r\n";
    const rows = state.analysis.trades.map((t) => [
      t.seq ?? "",
      cur,
      t.forced ? "未平仓估值" : "已平仓",
      t.entry_date ?? "",
      t.entry_price ?? "",
      t.exit_date ?? "",
      t.exit_price ?? "",
      t.hold_days ?? "",
      t.net_return_pct ?? "",
      t.pnl ?? "",
      t.exit_reason || "",
    ].map(csvCell).join(",")).join("\r\n");
    await shareTextFile(sanitizeFilename(`trades_${state.secid}.csv`, "trades.csv"), header + rows);
  }

  async function init() {
    applyVisualPrefs(state.theme, state.colorScheme, state.palette);
    if (window.matchMedia) {
      const mql = window.matchMedia("(prefers-color-scheme: light)");
      const onSysThemeChange = () => {
        if (state.theme === "auto") {
          applyVisualPrefs("auto", state.colorScheme, state.palette);
          redrawActiveCharts();
        }
      };
      if (typeof mql.addEventListener === "function") mql.addEventListener("change", onSysThemeChange);
      else if (typeof mql.addListener === "function") mql.addListener(onSysThemeChange);
    }
    bindSheetAndKeyboard();
    const _v194TabTap = window.HaoziIosTabDoubleTap
      ? window.HaoziIosTabDoubleTap.createTabTapHandler({
          getActiveTab: () => state.tab,
          switchTab: (t) => switchTab(t),
          haptic: (kind) => Native.haptic(kind),
          cycleQuoteSubTab: () => { setQuoteSubTab(state.quoteSubTab === "watch" ? "detail" : "watch"); return true; },
          onSingleActiveTap: (t) => { if (!window.__haoziNativeChrome && t === "quote" && state.quoteSubTab !== "watch") openSearchSheet(); },
        })
      : (t) => switchTab(t);
    document.querySelectorAll(".ftab").forEach((b) => { b.onclick = () => _v194TabTap(b.dataset.tab, b); });
    let _v139HiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      document.body.classList.toggle("v60-page-hidden", document.visibilityState !== "visible");
      syncMonitorPoll();
      if (document.visibilityState !== "visible") {
        _v139HiddenAt = Date.now();
        window.HaoziSmartUx?.saveLastSecid?.(state.secid);
        stopLiveAutoRefresh();
        clearIdleRadarTimers();
        if (state.cockpitTimer) { clearInterval(state.cockpitTimer); state.cockpitTimer = null; }
        if (state.aiSimPollTimer) { clearTimeout(state.aiSimPollTimer); state.aiSimPollTimer = null; }
        if (state.poolPollTimer) { clearTimeout(state.poolPollTimer); state.poolPollTimer = null; }
        if (state.trackerPollTimer) { clearTimeout(state.trackerPollTimer); state.trackerPollTimer = null; }
      } else {
        const awayMs = _v139HiddenAt > 0 ? (Date.now() - _v139HiddenAt) : 0;
        const ovOk = Array.isArray(state.overview) && state.overview.some((x) => x && Number(x.price) > 0);
        const v15Owns = Boolean(window.HaoziIosV15UI && window.HaoziIosV15UI.ownsRealtime);
        if (!ovOk || !state.watchLoaded || awayMs >= 6000) {
          if (state.analysisCache && typeof state.analysisCache.clear === "function") state.analysisCache.clear();
          loadBootstrap(true).catch(() => {});
          if (!v15Owns) loadOverview(true).catch(() => {});
          if (!isWatchView() && state.tab === "quote" && state.secid) loadStock(state.secid, { forceRefresh: true, silent: true, fromForeground: true }).catch(() => {});
          if (state.tab === "pool") {
            if (isSimView()) loadLiveSim(null, false).catch(() => {});
            else if (state.poolSubTab === "radar") loadRadar(false).catch(() => {});
            else loadIosAutopilot(false).catch(() => {});
          }
        }
        if (state.tab === "monitor") loadMonitor(false).catch(() => {});
        if (typeof window.__v73StartIosCockpitLoops === "function") window.__v73StartIosCockpitLoops();
        window.HaoziLiveIsland?.syncStatusFromNative?.();
        syncLiveAutoRefresh();
        resumeActiveTaskPolls();
      }
    });
    setTimeout(() => { syncLiveAutoRefresh(); window.HaoziLiveIsland?.syncStatusFromNative?.(); }, 1540);
    window.addEventListener("pagehide", () => {
      window.HaoziSmartUx?.saveLastSecid?.(state.secid);
      stopLiveAutoRefresh();
      clearIdleRadarTimers();
      flushPendingWatchDelete();
      clearWatchDragState();
      clearInterval(state.monitorPollTimer);
      state.monitorPollTimer = null;
      clearTimeout(state.aiSimPollTimer);
      state.aiSimPollTimer = null;
      clearTimeout(state.poolPollTimer);
      state.poolPollTimer = null;
      clearTimeout(state.trackerPollTimer);
      state.trackerPollTimer = null;
      clearTimeout(state.searchTimer);
      clearTimeout(sheetCleanupTimer);
      if (state.cockpitTimer) { clearInterval(state.cockpitTimer); state.cockpitTimer = null; }
      if (state.cockpitInitTimer) { clearTimeout(state.cockpitInitTimer); state.cockpitInitTimer = null; }
      if (state.cockpitObserver) { try { state.cockpitObserver.disconnect(); } catch (_) {} state.cockpitObserver = null; }
    });
    window.addEventListener("pageshow", (ev) => {
      if (ev && ev.persisted) {
        if (typeof window.__v73StartIosCockpitLoops === "function") window.__v73StartIosCockpitLoops();
        syncMonitorPoll();
        syncLiveAutoRefresh();
        resumeActiveTaskPolls();
        scheduleIosIdleRadarPrefetch();
        if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
        if (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.onForeground === "function") window.HaoziIosV15UI.onForeground();
      }
    });
    const _triggerReactiveRefreshOnReady = (reason) => {
      const needBoot = !state.watchLoaded || Boolean(state.watchError) || !(Array.isArray(state.overview) && state.overview.some((x) => x && Number(x.price) > 0));
      if (needBoot || reason === "foreground_resume") {
        loadBootstrap(true).catch(() => {});
      }
      if (state.tab === "quote" && !isWatchView() && state.secid) {
        if (!state.analysis || state.stockError || reason === "foreground_resume") {
          loadStock(state.secid, { forceRefresh: true, silent: true, fromForeground: true }).catch(() => {});
        }
      } else if (state.tab === "pool") {
        if (isSimView()) loadLiveSim(null, false).catch(() => {});
        else if (state.poolSubTab === "radar" && (state.radarError || state.radarFromCache || reason === "foreground_resume")) loadRadar(false).catch(() => {});
        else if (state.apError || reason === "foreground_resume") loadIosAutopilot(false).catch(() => {});
      } else if (state.tab === "monitor" && reason === "foreground_resume") {
        loadMonitor(false).catch(() => {});
      }
    };
    window.addEventListener("haozi:network-changed", (ev) => {
      const d = (ev && ev.detail) || {};
      if (d.status === "satisfied") _triggerReactiveRefreshOnReady("network_satisfied");
    });
    window.addEventListener("haozi:app-became-active", (ev) => {
      const d = (ev && ev.detail) || {};
      if (d.status === "satisfied" || d.isWifi) _triggerReactiveRefreshOnReady("permission_dialog_dismissed");
    });
    window.addEventListener("hz:foreground-resume", (ev) => {
      const det = (ev && ev.detail) || {};
      if (det.crossedDay || Number(det.awaySeconds || 0) >= 5 || !state.watchLoaded) {
        if (state.analysisCache && typeof state.analysisCache.clear === "function") state.analysisCache.clear();
        _triggerReactiveRefreshOnReady("foreground_resume");
      }
    });
    window.addEventListener("online", () => {
      _triggerReactiveRefreshOnReady("online");
      if (isWatchView() && state.watchError) loadBootstrap(true);
      else if (state.tab === "pool" && !isSimView()) {
        if (state.poolSubTab === "autopilot" && state.apError) loadIosAutopilot(false);
        else if (state.poolSubTab === "radar" && state.radarSourceTab !== "global_etf" && (state.radarError || state.radarFromCache)) loadRadar(false);
        else if ((state.poolSubTab === "pool" || (state.poolSubTab === "radar" && state.radarSourceTab === "global_etf")) && state.poolError) loadPool(false);
      }
      else if (isSimView() && state.simError) loadLiveSim();
      else if (state.tab === "monitor" && state.monitorError) loadMonitor(false);
      else if (state.tab === "quote") {
        if (!state.analysis && state.secid) loadStock(state.secid, { fullReload: true });
        if (state.chartMode === "intraday" && !(state.intraday && Array.isArray(state.intraday.points) && state.intraday.points.length > 0) && state.secid) {
          fetchCurrentIntraday(state.secid, { forceRefresh: true, showLoading: true, renderLoadingNow: true });
        }
        loadOverview(true).catch(() => {});
      }
    });
    let _offToastAt = 0;
    window.addEventListener("offline", () => { if (Date.now() - _offToastAt > 5000) { _offToastAt = Date.now(); showToast("网络已断开，当前显示上次保存的数据"); } });
    updateTabbarVisual();
    renderTopbar();
    renderBody();
    hydrateRadarFromLocalCache();
    await hydrateLocalSettings();
    let _bootStockFired = false;
    if (state.secid) {
      _bootStockFired = true;
      ensureChartForSymbol();
      loadStock(state.secid, { fullReload: true }).catch(() => {});
    }
    await loadBootstrap(false);
    if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
    api("/api/monitor/auto_start", { method: "POST" })
      .then((res) => {
        if (res && res.status && res.reason !== "pc_server_mode") state.monitor = res.status;
        if (res && res.started) syncMonitorPoll();
        if (state.tab === "monitor" && !isSimView()) renderBody();
      })
      .catch(() => {});
    loadIosAutopilot(false).catch(() => {});
    // U1 owns Today. Legacy radar scans only on explicit entry or legacy fallback.
    if (!window.HaoziIosV15UI?.ownsRealtime) loadRadar(false).then((r) => {
      if (r && r.ok && state.tab === "pool" && state.poolSubTab === "autopilot") loadIosAutopilot(false).catch(() => {});
    }).catch(() => {});
    if (!_bootStockFired && !state.userSelectedStock && state.secid) {
      ensureChartForSymbol();
      loadStock(state.secid, { fullReload: true }).catch(() => {});
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
  /* ---------- v6.0 iOS Global Cockpit (delegated to ios_modules.js in v18.5.0) ---------- */
  if (window.HaoziIosModules && typeof window.HaoziIosModules.initV60IosCockpit === "function") {
    window.HaoziIosModules.initV60IosCockpit({ state, Native, escHtml, switchTab, loadIosAutopilot, loadStock });
  }


  /* === v18.5.0 NI1: Real Live State Read/Write Handles & Watchlist Rerender === */
  window.__v1020GetLiveState = function () {
    const a = state.analysis || null;
    const q = (a && a.quote) || {};
    const l = (a && a.latest) || {};
    const meta = (a && a.meta) || {};
    const wl = Array.isArray(state.watchlist) ? state.watchlist.slice() : [];
    const holdings = (state.autopilot && Array.isArray(state.autopilot.holdings))
      ? state.autopilot.holdings.slice()
      : ((state.liveSim && state.liveSim.position) ? [state.liveSim.position] : []);
    const liveSimTrades = (state.liveSim && Array.isArray(state.liveSim.trades)) ? state.liveSim.trades.slice() : [];
    const journal = [];
    const sid = String(state.secid || meta.secid || (wl[0] && wl[0].secid) || "");
    const wMatch = wl.find((w) => w && w.secid === sid) || null;
    const price = Number(q.price || l.close || (wMatch && wMatch.price) || 0);
    const changePct = Number(
      (q.change_pct !== undefined && q.change_pct !== null && Number.isFinite(Number(q.change_pct)))
        ? q.change_pct
        : ((wMatch && Number.isFinite(Number(wMatch.change_pct))) ? wMatch.change_pct : 0)
    );
    const stopPrice = Number(l.radar_stop_price || l.stop_price || (l.pre_levels && l.pre_levels.stop_ref) || 0);
    const bufferPct = (l.position && Number.isFinite(Number(l.position.stop_buffer_pct)))
      ? Number(l.position.stop_buffer_pct)
      : ((price > 0 && stopPrice > 0) ? Math.round(((price - stopPrice) / price) * 10000) / 100 : 0);
    const _apSrc = (state.autopilot && typeof state.autopilot === "object")
      ? state.autopilot
      : ((window.HaoziBackend && window.HaoziBackend._apState && typeof window.HaoziBackend._apState === "object") ? window.HaoziBackend._apState : {});
    const _validNum = (v) => v !== null && v !== undefined && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v));
    const autopilotMeta = { updated_at: _apSrc.updated_at || Date.now() };
    if (_validNum(_apSrc.total_capital) && Number(_apSrc.total_capital) > 0) autopilotMeta.total_capital = Number(_apSrc.total_capital);
    if (_validNum(_apSrc.cash) && Number(_apSrc.cash) >= 0) autopilotMeta.cash = Number(_apSrc.cash);
    if (_validNum(_apSrc.peak_equity) && Number(_apSrc.peak_equity) > 0) autopilotMeta.peak_equity = Number(_apSrc.peak_equity);
    if (typeof _apSrc.exec_mode === "string" && _apSrc.exec_mode) autopilotMeta.exec_mode = _apSrc.exec_mode;
    if (_validNum(_apSrc.max_slots) && Number(_apSrc.max_slots) >= 1) autopilotMeta.max_slots = Math.max(1, Math.min(30, Math.round(Number(_apSrc.max_slots))));
    if (typeof _apSrc.u1_profile === "string" && ["elite_4s", "balanced_6s", "strict_fresh", "wide_1500_strict"].includes(_apSrc.u1_profile.trim().toLowerCase())) {
      autopilotMeta.u1_profile = _apSrc.u1_profile.trim().toLowerCase();
    }
    if (_validNum(_apSrc.cushion_pct)) autopilotMeta.cushion_pct = Number(_apSrc.cushion_pct);
    if (Array.isArray(_apSrc.trade_history)) autopilotMeta.trade_history = _apSrc.trade_history.slice();
    const _rawAlerts = (state.settings && Array.isArray(state.settings.price_alerts))
      ? state.settings.price_alerts
      : (Array.isArray(state.priceAlerts) ? state.priceAlerts : []);
    return {
      watchlist: wl,
      holdings,
      journal,
      liveSimTrades: Array.isArray(liveSimTrades) ? liveSimTrades : [],
      autopilotMeta,
      priceAlerts: _rawAlerts.slice(),
      settings: state.settings ? { ...state.settings } : {},
      managedPrefs: typeof window.__v1020CollectManagedPrefs === "function" ? window.__v1020CollectManagedPrefs() : {},
      activeGroup: lsGet("haozi_v1010_active_group", "全部") || "全部",
      currentStock: {
        secid: sid,
        name: String(meta.name || q.name || (wMatch && wMatch.name) || sid || "未选标的"),
        price: Number.isFinite(price) ? price : 0,
        changePct: Number.isFinite(changePct) ? changePct : 0,
        stopPrice: Number.isFinite(stopPrice) ? stopPrice : 0,
        bufferPct: Number.isFinite(bufferPct) ? bufferPct : 0,
      },
    };
  };

  window.__haoziSelectStock = (sid) => { if (sid) openStockInQuote(sid); };
  window.__haoziShowToast = showToast; window.showToast = showToast; window.__haoziToast = showToast;
  window.__haoziEscHtml = escHtml;
  window.__haoziOpenPlaybook = openPlaybookSheet;
  window.__haoziOpenSheet = openSheet;
  window.__haoziCloseSheet = closeSheet;
  window.__haoziOpenV91ThemeSheet = openV91ThemeSheet;
  window.__haoziOpenSettingsSheet = openSettingsSheet;
  window.__haoziGetV91Theme = getV91IosTheme;
  window.__haoziApplyV91Scheme = applyV91IosScheme;
  window.__haoziOpenStockInQuote = openStockInQuote;
  window.__haoziRefreshAfterLanSync = async function (opts) {
    const o = opts || {};
    if (o.forceDefaultSort) lsSet("hz_watch_sort_mode", "manual");
    if (o.orderOnly) {
      if (Array.isArray(o.watchlist)) {
        state.watchlist = mergeWatchlistSparks(o.watchlist);
      } else {
        const r = await api("/api/watchlist").catch(() => null);
        if (r && Array.isArray(r.watchlist)) state.watchlist = mergeWatchlistSparks(r.watchlist);
      }
      if (window.__v980WatchGroups && typeof window.__v980WatchGroups.syncFromWatchlist === "function") {
        window.__v980WatchGroups.syncFromWatchlist(state.watchlist || []);
      }
      try { window.HaoziEventBus?.emit?.("watchlist:changed", { source: "lan_sync_order", action: "reorder", preserveData: true, count: (state.watchlist || []).length }); } catch (_) {}
      syncWatchlistBadgesInDom();
      if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
      if (isWatchView()) renderBody();
      hydrateWatchlistSparks(false).catch(() => {});
      return;
    }
    const r = await api("/api/watchlist").catch(() => null);
    if (r && Array.isArray(r.watchlist)) {
      state.watchlist = mergeWatchlistSparks(r.watchlist);
      state.watchLoaded = true;
    } else {
      await loadBootstrap(false).catch(() => {});
    }
    try { window.HaoziEventBus?.emit?.("watchlist:changed", { source: "lan_sync", count: (state.watchlist || []).length }); } catch (_) {}
    try { window.HaoziEventBus?.emit?.("portfolio:changed", { source: "lan_sync" }); } catch (_) {}
    syncWatchlistBadgesInDom();
    if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
    if (isWatchView()) renderBody();
    hydrateWatchlistSparks(false).catch(() => {});
  };
  if (window.HaoziEventBus && typeof window.HaoziEventBus.on === "function" && !window.__hzIosPortfolioBusBound) {
    window.__hzIosPortfolioBusBound = true;
    window.HaoziEventBus.on("watchlist:changed", () => {
      syncWatchlistBadgesInDom();
    });
    window.HaoziEventBus.on("alerts:changed", (ev) => {
      if (ev && ev.source === "drawer" && state.tab === "quote" && state.quoteSubTab !== "watch" && state.analysis) renderBody();
    });
    window.HaoziEventBus.on("portfolio:changed", (ev) => {
      if (!ev || ev.source !== "ios_autopilot") loadIosAutopilot(false).then(() => { if (typeof window.__v1020RerenderWatchlist === "function") window.__v1020RerenderWatchlist(); }).catch(() => {});
      if (typeof window.__v1020RerenderWatchlist === "function") window.__v1020RerenderWatchlist();
      if (!ev || ev.side === "buy" || ev.side === "batch" || ev.side === "sell" || ev.side === "lock_breakeven") {
        const myWSeq = ++state.watchlistSeq;
        api("/api/watchlist").then((r) => {
          if (myWSeq !== state.watchlistSeq || !r || !Array.isArray(r.watchlist)) return;
          state.watchlist = mergeWatchlistSparks(r.watchlist);
          state.watchLoaded = true;
          if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
          if (isWatchView() || state.tab === "quote") renderBody();
        }).catch(() => {});
      }
    });
  }
  window.__haoziSyncThemeState = function (th) {
    if (th === "dark" || th === "light" || th === "auto") state.theme = th;
  };
  window.__haoziRedrawActiveCharts = redrawActiveCharts;
  window.__v1100LandscapeApi = {
    getState: () => ({ chartMode: state.chartMode, range: state.range, secid: state.secid }),
    getMaPrefs: () => {
      try {
        const raw = JSON.parse(localStorage.getItem("hz_kline_ma_prefs") || "null");
        if (raw && typeof raw === "object") return Object.assign({ ma5: true, ma10: true, ma20: true, ma60: true, stop: true }, raw);
      } catch (_) {}
      return { ma5: true, ma10: true, ma20: true, ma60: true, stop: true };
    },
    setMaPrefs: (next, opts) => {
      const merged = Object.assign({ ma5: true, ma10: true, ma20: true, ma60: true, stop: true }, next || {});
      try { localStorage.setItem("hz_kline_ma_prefs", JSON.stringify(merged)); } catch (_) {}
      if (!(opts && opts.fromSync)) {
        try { window.dispatchEvent(new CustomEvent("haozi:prefs-changed", { detail: { kline_ma_prefs: merged, updated_at: Date.now() } })); } catch (_) {}
      }
      if (state.tab === "quote" && state.chartMode === "kline") renderMainChart();
      return merged;
    },
    toggleMa: (k) => {
      const cur = window.__v1100LandscapeApi.getMaPrefs();
      if (!["ma5", "ma10", "ma20", "ma60", "stop"].includes(k)) return cur;
      cur[k] = !(cur[k] !== false);
      Native.haptic("light");
      return window.__v1100LandscapeApi.setMaPrefs(cur);
    },
    setChartMode: (cm) => {
      if (!cm) return;
      if (typeof window.__haoziResetRangeMode === "function") window.__haoziResetRangeMode();
      state.chartMode = cm; state._chartSid = state.secid;
      document.querySelectorAll("#chartSeg .seg-btn").forEach((x) => {
        const act = x.dataset.cm === cm;
        x.classList.toggle("active", act);
        x.setAttribute("aria-pressed", act ? "true" : "false");
      });
      const rsBtnLs = document.getElementById("btnChartRangeStat");
      if (rsBtnLs) rsBtnLs.hidden = cm !== "kline";
      const mcRowLs = document.getElementById("quoteModeChipsRow");
      if (mcRowLs) mcRowLs.hidden = cm === "intraday";
      const rRowLs = document.getElementById("quoteRangeRow");
      if (rRowLs) rRowLs.hidden = cm === "intraday";
      Native.haptic("light");
      const _hasIntraPtsLs = Boolean(state.intraday && Array.isArray(state.intraday.points) && state.intraday.points.length > 0);
      if (cm === "intraday" && !_hasIntraPtsLs) {
        fetchCurrentIntraday(state.secid, { forceRefresh: true, showLoading: true, renderLoadingNow: true });
      } else {
        renderMainChart();
      }
    },
    setRange: async (rk) => {
      if (!rk || rk === state.range) return true;
      const prevRange = state.range;
      const prevDirty = state.userDirtyModeRange;
      const prevHighlight = state.highlightTrade;
      const prevCustom = state.customApplied;
      state.userDirtyModeRange = true;
      state.range = rk;
      state.highlightTrade = null;
      state.customApplied = false;
      Native.haptic("light");
      try {
        const res = await loadStock(state.secid);
        if (!res || (res.ok === false && !res.aborted)) {
          state.range = prevRange;
          state.userDirtyModeRange = prevDirty;
          state.highlightTrade = prevHighlight;
          state.customApplied = prevCustom;
          return false;
        }
        return true;
      } catch (_) {
        state.range = prevRange;
        state.userDirtyModeRange = prevDirty;
        state.highlightTrade = prevHighlight;
        state.customApplied = prevCustom;
        return false;
      }
    },
    redraw: () => {
      if (state.tab === "quote" && state.analysis) {
        renderMainChart();
        if (state.chartInst && !(typeof state.chartInst.isDisposed === "function" && state.chartInst.isDisposed())) {
          try { state.chartInst.resize(); } catch (_) {}
        }
      }
    },
    resize: () => {
      if (state.chartInst && !(typeof state.chartInst.isDisposed === "function" && state.chartInst.isDisposed())) {
        try { state.chartInst.resize(); } catch (_) {}
      }
    },
  };
  window.__v1020SetLanSyncUrl = async function (url, opts) {
    const clean = String(url || "").trim();
    if (!clean) return { ok: false, error: "地址为空" };
    const enableProxy = Boolean(opts && opts.enableProxy === true);
    const nextSet = { pc_server_url: clean };
    if (enableProxy) nextSet.use_pc_server = true;
    else if (!state.settings || state.settings.use_pc_server !== true) nextSet.use_pc_server = false;
    try {
      const r = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ skip_pc_push: true, settings: nextSet }),
      });
      if (r && r.settings) state.settings = Object.assign({}, state.settings || {}, r.settings);
      return { ok: true, url: clean };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  };

  window.__v1020ApplyMergedState = async function (merged) {
    if (!merged || typeof merged !== "object") return { ok: false };
    if (Array.isArray(merged.watchlist)) {
      state.watchlist = mergeWatchlistSparks(merged.watchlist);
      if (window.HaoziBackend && window.HaoziBackend.store) window.HaoziBackend.store.watchlist = state.watchlist.slice();
      if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        window.HaoziNative.storageSet("watchlist", JSON.stringify(state.watchlist)).catch(() => {});
      }
    }
    const _hasApMeta = Boolean(merged.autopilotMeta && typeof merged.autopilotMeta === "object");
    if (Array.isArray(merged.holdings) || _hasApMeta) {
      if (!state.autopilot || typeof state.autopilot !== "object") state.autopilot = {};
      const _applyMetaTo = (target) => {
        if (Array.isArray(merged.holdings)) target.holdings = merged.holdings.slice();
        if (_hasApMeta) {
          const m = merged.autopilotMeta;
          const _vn = (v) => v !== null && v !== undefined && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v));
          if (_vn(m.total_capital) && Number(m.total_capital) > 0) target.total_capital = Number(m.total_capital);
          if (_vn(m.cash) && Number(m.cash) >= 0) target.cash = Number(m.cash);
          if (_vn(m.peak_equity) && Number(m.peak_equity) > 0) target.peak_equity = Number(m.peak_equity);
          if (typeof m.exec_mode === "string" && m.exec_mode) target.exec_mode = m.exec_mode;
          if (_vn(m.max_slots) && Number(m.max_slots) >= 1) target.max_slots = Math.max(1, Math.min(30, Math.round(Number(m.max_slots))));
          if (typeof m.u1_profile === "string" && ["elite_4s", "balanced_6s", "strict_fresh", "wide_1500_strict"].includes(m.u1_profile.trim().toLowerCase())) {
            target.u1_profile = m.u1_profile.trim().toLowerCase();
            try { localStorage.setItem("hz_u1_profile", target.u1_profile); } catch (_) {}
          }
          if (_vn(m.cushion_pct)) target.cushion_pct = Number(m.cushion_pct);
          if (Array.isArray(m.trade_history)) target.trade_history = m.trade_history.slice();
          if (m.updated_at) target.updated_at = m.updated_at;
        }
      };
      _applyMetaTo(state.autopilot);
      if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        try {
          const rawAp = await window.HaoziNative.storageGet("autopilot_state");
          const apObj = rawAp ? (typeof rawAp === "string" ? JSON.parse(rawAp) : rawAp) : {};
          _applyMetaTo(apObj);
          await window.HaoziNative.storageSet("autopilot_state", JSON.stringify(apObj));
          if (window.HaoziBackend) window.HaoziBackend._apState = apObj;
        } catch (_) {}
      } else if (window.HaoziBackend) {
        if (!window.HaoziBackend._apState || typeof window.HaoziBackend._apState !== "object") window.HaoziBackend._apState = {};
        _applyMetaTo(window.HaoziBackend._apState);
      }
    }
    if (Array.isArray(merged.liveSimTrades)) {
      if (!state.liveSim || typeof state.liveSim !== "object") state.liveSim = {};
      state.liveSim.trades = merged.liveSimTrades.slice();
      let _lsObj = Object.assign({}, (window.HaoziBackend && window.HaoziBackend.store && window.HaoziBackend.store.liveSim && typeof window.HaoziBackend.store.liveSim === "object") ? window.HaoziBackend.store.liveSim : {});
      if (window.HaoziNative && typeof window.HaoziNative.storageGet === "function") {
        try {
          const rawLs = await window.HaoziNative.storageGet("live_sim");
          const parsedLs = rawLs ? (typeof rawLs === "string" ? JSON.parse(rawLs) : rawLs) : null;
          if (parsedLs && typeof parsedLs === "object" && !Array.isArray(parsedLs)) _lsObj = Object.assign({}, _lsObj, parsedLs);
        } catch (_) {}
      }
      _lsObj.trades = merged.liveSimTrades.slice();
      if (!Array.isArray(_lsObj.history) || !_lsObj.history.length) _lsObj.history = merged.liveSimTrades.slice();
      _lsObj.updated = new Date().toISOString();
      if (window.HaoziBackend && window.HaoziBackend.store) window.HaoziBackend.store.liveSim = Object.assign({}, window.HaoziBackend.store.liveSim || {}, _lsObj);
      if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        await window.HaoziNative.storageSet("live_sim", JSON.stringify(_lsObj)).catch(() => {});
      }
    }
    if (Array.isArray(merged.journal) && merged.journal.length) {
      const _tjDoc = { items: {} };
      merged.journal.forEach((it, idx) => {
        if (it && typeof it === "object") {
          const tid = String(it.trade_id || it.id || `item_${idx + 1}`).trim() || `item_${idx + 1}`;
          _tjDoc.items[tid] = Object.assign({}, it, { trade_id: tid });
        }
      });
      const _tjSer = JSON.stringify(_tjDoc);
      if (window.HaoziBackend) window.HaoziBackend._tradeJournalDoc = _tjDoc;
      if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        await window.HaoziNative.storageSet("v980_trade_journal", _tjSer).catch(() => {});
      }
      try { if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.setItem === "function") localStorage.setItem("v980_trade_journal", _tjSer); } catch (_) {}
    }
    if (merged.settings && typeof merged.settings === "object") {
      state.settings = Object.assign({}, state.settings || {}, merged.settings);
    }
    if (Array.isArray(merged.priceAlerts)) {
      state.priceAlerts = merged.priceAlerts.slice();
      if (!state.settings || typeof state.settings !== "object") state.settings = {};
      state.settings.price_alerts = merged.priceAlerts.slice();
    }
    if ((merged.settings && typeof merged.settings === "object") || Array.isArray(merged.priceAlerts)) {
      if (window.HaoziBackend && window.HaoziBackend.store) window.HaoziBackend.store.settings = Object.assign({}, window.HaoziBackend.store.settings || {}, state.settings);
      if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        window.HaoziNative.storageSet("settings", JSON.stringify(state.settings)).catch(() => {});
      }
    }
    if (merged.managedPrefs && typeof merged.managedPrefs === "object" && typeof window.__v1020SyncManagedPrefs === "function") {
      await window.__v1020SyncManagedPrefs(merged.managedPrefs);
    }
    renderTopbar();
    renderBody();
    if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
    try {
      if (window.HaoziEventBus && typeof window.HaoziEventBus.emit === "function") {
        window.HaoziEventBus.emit("watchlist:changed", { source: "backup_import", count: state.watchlist.length });
        window.HaoziEventBus.emit("portfolio:changed", { source: "backup_import" });
        window.HaoziEventBus.emit("alerts:changed", { source: "backup_import" });
      }
    } catch (_) {}
    return {
      ok: true,
      watchlistCount: state.watchlist.length,
      holdingsCount: (state.autopilot && Array.isArray(state.autopilot.holdings)) ? state.autopilot.holdings.length : 0,
    };
  };

  window.__v1020RerenderWatchlist = function () {
    renderTopbar();
    renderBody();
    if (typeof window.__v60SyncIosCockpit === "function") window.__v60SyncIosCockpit();
  };

  window.__haoziHandleDeepLink = function (rawUrl) {
    try {
      const str = String(rawUrl || "").trim();
      if (!str || !/^haozi:\/\//i.test(str)) return false;
      const parsed = new URL(str);
      const host = String(parsed.hostname || "").toLowerCase();
      const pathParts = String(parsed.pathname || "").split("/").filter(Boolean);
      if (host === "island-next") {
        if (window.HaoziLiveIsland && typeof window.HaoziLiveIsland.nextStock === "function") {
          window.HaoziLiveIsland.nextStock({ silent: false }).catch(() => {});
        }
        return true;
      }
      const _leaveSimIfNeeded = () => {
        if (!isSimView()) return;
        disposeSimChart();
        clearTimeout(state.aiSimPollTimer);
        state.aiSimPollTimer = null;
        if (state.aiSimAbort) { try { state.aiSimAbort.abort(); } catch (_) {} state.aiSimAbort = null; }
      };
      const _navDeepLinkTab = (targetTab, applySubState) => {
        const sameMainTab = state.tab === targetTab;
        _leaveSimIfNeeded();
        applySubState();
        switchTab(targetTab, { fromProgrammatic: true });
        if (sameMainTab) { renderTopbar(); renderBody(); }
      };
      if (host === "autopilot" || host === "decision" || host === "today") {
        if (window.HaoziIosV15UI) window.HaoziIosV15UI.setSubView("pool", "today");
        _navDeepLinkTab("pool", () => { state.poolSubTab = "autopilot"; });
        const focus = String(parsed.searchParams.get("focus") || "").toLowerCase();
        const _focusV15Action = () => {
          const mount = document.getElementById("iosV15Mount");
          if (!mount) return;
          const actBox = mount.querySelector(".ios-v15-action-card, .ios-v15-act-row") || mount;
          const focusBtn = mount.querySelector('[data-v15-action="batch-apply"], [data-v15-quick], [data-v15-action="refresh-today"], button:not([disabled])');
          if (actBox && typeof actBox.scrollIntoView === "function") actBox.scrollIntoView({ behavior: "smooth", block: "center" });
          actBox.style.transition = "box-shadow 0.28s ease";
          actBox.style.boxShadow = "0 0 0 2px var(--accent)";
          setTimeout(() => { actBox.style.boxShadow = ""; }, 1600);
          if (focus === "action" && focusBtn && focusBtn.offsetParent !== null) {
            try { focusBtn.focus({ preventScroll: true }); } catch (_) {}
          }
        };
        if (window.HaoziIosV15UI) {
          Promise.resolve(window.HaoziIosV15UI.fetchToday()).then(() => {
            window.HaoziIosV15UI.renderCurrentView();
            setTimeout(_focusV15Action, 120);
          }).catch(() => {});
        } else if (typeof loadIosAutopilot === "function") {
          loadIosAutopilot(false);
        }
        setTimeout(_focusV15Action, 220);
        return true;
      }
      if (host === "radar") {
        if (window.HaoziIosV15UI) window.HaoziIosV15UI.setSubView("pool", "screener");
        _navDeepLinkTab("pool", () => { state.poolSubTab = "radar"; state.radarSourceTab = "a_top20"; });
        if (typeof loadRadar === "function") loadRadar(false);
        return true;
      }
      if (host === "pool") {
        if (window.HaoziIosV15UI) window.HaoziIosV15UI.setSubView("pool", "screener");
        _navDeepLinkTab("pool", () => { state.poolSubTab = "pool"; });
        if (typeof loadPool === "function") loadPool(false);
        return true;
      }
      if (host === "risk" || host === "monitor" || host === "holdings") {
        if (window.HaoziIosV15UI) window.HaoziIosV15UI.setSubView("monitor", "holdings");
        _navDeepLinkTab("monitor", () => { state.riskSubTab = "monitor"; });
        if (typeof loadMonitor === "function") loadMonitor(false);
        return true;
      }
      if (host === "stock" || host === "quote") {
        const rawSecid = host === "stock"
          ? decodeURIComponent(pathParts[0] || parsed.searchParams.get("secid") || "")
          : decodeURIComponent(parsed.searchParams.get("secid") || pathParts[0] || "");
        const cleanSecid = String(rawSecid || "").trim();
        if (cleanSecid) {
          openStockInQuote(cleanSecid);
          return true;
        }
      }
      return false;
    } catch (_) {
      return false;
    }
  };

  const _prevOnBg = window.__haoziOnBackground;
  window.__haoziOnBackground = function () {
    if (typeof _prevOnBg === "function") { try { _prevOnBg(); } catch (_) {} }
    try { stopLiveAutoRefresh(); } catch (_) {}
    try { clearIdleRadarTimers(); } catch (_) {}
    try { if (state.monitorPollTimer) { clearInterval(state.monitorPollTimer); state.monitorPollTimer = null; } } catch (_) {}
    try { if (state.cockpitTimer) { clearInterval(state.cockpitTimer); state.cockpitTimer = null; } } catch (_) {}
    try { if (state.cockpitInitTimer) { clearTimeout(state.cockpitInitTimer); state.cockpitInitTimer = null; } } catch (_) {}
    try { if (state.aiSimPollTimer) { clearTimeout(state.aiSimPollTimer); state.aiSimPollTimer = null; } } catch (_) {}
    try { if (state.poolPollTimer) { clearTimeout(state.poolPollTimer); state.poolPollTimer = null; } } catch (_) {}
    try { if (state.trackerPollTimer) { clearTimeout(state.trackerPollTimer); state.trackerPollTimer = null; } } catch (_) {}
    try { if (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.onBackground === "function") window.HaoziIosV15UI.onBackground(); } catch (_) {}
  };
  function resumeActiveTaskPolls() {
    if (document.hidden) return;
    if (state.aiSim?.status === "running" && !state.aiSimPollTimer && !state.loadingAiSim && isSimView() && state.simSubTab === "backtest") {
      loadAiSim(true, { isPoll: true }).catch(() => {});
    }
    if (state.pool?.status === "scanning" && !state.poolPollTimer && !state.loadingPool && state.tab === "pool" && (state.poolSubTab === "pool" || (state.poolSubTab === "radar" && state.radarSourceTab === "global_etf"))) {
      loadPool(false, { isPoll: true }).catch(() => {});
    }
    if (typeof state._trackerResumePoll === "function" && !state.trackerPollTimer) {
      try { state._trackerResumePoll(); } catch (_) {}
    }
  }
  const _prevOnFg = window.__haoziOnForeground;
  window.__haoziOnForeground = function () {
    if (typeof _prevOnFg === "function") { try { _prevOnFg(); } catch (_) {} }
    try { syncLiveAutoRefresh(); syncMonitorPoll(); resumeActiveTaskPolls(); scheduleIosIdleRadarPrefetch(); } catch (_) {}
    try { if (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.onForeground === "function") window.HaoziIosV15UI.onForeground(); } catch (_) {}
  };
  const _prevOnMem = window.__haoziOnMemoryWarning;
  window.__haoziOnMemoryWarning = function () {
    if (typeof _prevOnMem === "function") { try { _prevOnMem(); } catch (_) {} }
    try { if (state.tab !== "quote" || isWatchView()) { disposeMainChart(); window.HaoziAltitudeGauge?.destroy?.(); } } catch (_) {}
    try { if (!isSimView()) disposeSimChart(); } catch (_) {}
    try { if (state.analysisCache && typeof state.analysisCache.clear === "function") state.analysisCache.clear(); } catch (_) {}
    try { const _curW = state.secid && state.stockWeatherMap ? state.stockWeatherMap[state.secid] : null; state.stockWeatherMap = _curW ? { [state.secid]: _curW } : {}; } catch (_) {}
    try { state._lastHeroPx = {}; } catch (_) {}
  };
  window.__haoziApi = api;
  window.__haoziIosRangeCtx = {
    getState: () => state, api, openSheet, closeSheet, Native, escHtml, is3DecAsset, renderMainChart, miniSparkSVG, currencySym, loadMonitor, refreshWatchlist: loadBootstrap,
    isTouchLocked: () => Date.now() < _liveTouchUntil,
    isLiveBlocked: _isLiveRefreshBlocked,
    patchWatchInPlace: _patchWatchQuotesInPlace,
    updateFundamentalsBar,
    silentRefreshAnalysis: (sid) => {
      if (sid && sid === state.secid && !state.loadingStock) loadStock(sid, { silent: true, forceRefresh: true });
    },
    syncWidgetThrottled: () => {
      const now = Date.now();
      if (!window.HaoziNative?.syncWidgetSnapshot || now - (state._lastWidgetSyncAt || 0) < 15000) return;
      const base = state._lastWidgetSnap;
      if (!base || !Array.isArray(base.items) || !base.items.length) return;
      const items = base.items.map((it) => {
        const qs = window.HaoziQuoteStore?.get?.(it.secid);
        const px = Number((qs && Number(qs.price) > 0 ? qs.price : null) ?? it.price ?? 0) || 0;
        const chg = Number((qs && qs.change_pct != null ? qs.change_pct : null) ?? it.changePct ?? 0) || 0;
        const buf = (px > 0 && it.stopPrice > 0) ? Number((((px - it.stopPrice) / px) * 100).toFixed(2)) : it.bufferPct;
        return Object.assign({}, it, { price: px, changePct: chg, bufferPct: buf });
      }).filter((x) => x && x.secid && Number(x.price) > 0);
      if (!items.length) return;
      state._lastWidgetSyncAt = now;
      const snap = Object.assign({ marketHeadline: "实时", marketScore: 0, targetSlots: 0, todoCount: 0, topHoldingSummary: "", stopLineSummary: "", primaryAction: "", riskLevel: "safe", worstBufferSummary: "", isOffline: false }, base, { updatedAt: new Date(now).toISOString(), colorMode: state.colorScheme || "cn", items });
      if (!snap.riskLevel || snap.riskLevel === "low") snap.riskLevel = "safe";
      try { window.HaoziNative.syncWidgetSnapshot(snap); } catch (_) {}
    },
    refreshIntraday: async (forceRefresh) => {
      if (!state.secid || state.tab !== "quote" || isWatchView() || state.chartMode !== "intraday") return false;
      return fetchCurrentIntraday(state.secid, { forceRefresh: Boolean(forceRefresh) });
    },
  };
  try { const _t0 = getV91IosTheme(); document.documentElement.dataset.v91Scheme = _t0.id; const _f0 = document.querySelector('link[rel="icon"]'); if (_f0) _f0.href = "data:image/svg+xml," + encodeURIComponent(_t0.svg); } catch (_) {}
})();
