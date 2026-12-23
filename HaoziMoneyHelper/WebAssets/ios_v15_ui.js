/* ============================================================================
 * @MODULE: ios_v15_ui.js — Haozi Money Helper v25.3.1 iOS 现代统一 UI 层 (V15V2)
 * @RESPONSIBILITY:
 *   1. 渲染「今日」唯一行动台、「持仓」统一真实账本、「行情」Hero 与「设置」股票池缓存面板。
 *   2. 提供原生文件导出桥接（优先调用 HaoziNative.shareFile 导出交割单 CSV 与大体积 Base Pack）。
 *   3. 提供全局 XSS 安全转义守卫（window.hzEscHtml / window.hzSafeHtml）与 375px 窄屏图表自适应。
 * @DO_NOT_DELETE:
 *   - window.hzEscHtml / window.hzSafeHtml 为全站动态模板 XSS 防护底座，禁止移除或绕过。
 *   - shareOrDownloadCsv 与 Base Pack 导出必须优先走 HaoziNative.shareFile，
 *     避免 WKWebView Blob 下载失败或 64MB 导出卡死。
 *   - 设置页股票池状态栏必须保留「IDB隔离」标识与 ex_dividend_alerts 除权持仓核对提示。
 *   - 配合 ios_app.js / ios_modules.js 10 套皮肤切换器及 ios_theme_v114.css 375px 防竖折守卫。
 *   - Build Gate 红线：严禁使用全局子树监听，防止 WKWebView 主线程抖动。
 * @TROUBLESHOOTING:
 *   - 导出 CSV 或 JSON 包点击无响应：检查 window.HaoziNative.shareFile 桥接及 Swift 端回调超时。
 *   - 股票池面板显示「读取失败」或无除权提示：检查 /api/pool_cache/status 返回的 ex_dividend_alerts。
 *   - 375px iPhone SE 图表宽度塌陷或卡片竖折：检查 chartW 兜底宽度及 ios_theme_v114.css 规则。
 * ============================================================================ */
/* ============================================================
   Haozi Money Helper v25.3.1 — iOS Modern Unified UI (V15V2 Complete)
   - 「今日」唯一行动台（最高不追价 + 止损价 + 一键记入持仓 + 策略说明）
   - 「持仓」统一真实账本（常驻总亏损保护条 + 出入金 + 今日盈亏/真实收益 + 历史复盘折叠）
   - 「行情」Hero 卡片一键记买入
   - 0 infinite-loop on error, offline cache fallback, subview scroll memory, deep-link sync
   ============================================================ */
(function () {
  "use strict";

  const SSE_OPTIN_KEY = "hz_ios_v15_sse_optin";
  function getSseOptIn() {
    try { return localStorage.getItem(SSE_OPTIN_KEY) === "1"; } catch (_) { return false; }
  }
  function setSseOptIn(enabled) {
    try { localStorage.setItem(SSE_OPTIN_KEY, enabled ? "1" : "0"); } catch (_) {}
  }
  function normSecid(raw) {
    if (typeof window !== "undefined" && window.HaoziQuoteStore && typeof window.HaoziQuoteStore.normSecid === "function") {
      return window.HaoziQuoteStore.normSecid(raw);
    }
    const s = String(raw || "").trim();
    if (!s) return "";
    if (/^(105|106|107)\./.test(s)) return s.slice(0, 4) + s.slice(4).toUpperCase().replace(/[_-]/g, ".");
    if (/^\d+\./.test(s)) return s;
    if (/^crypto\./i.test(s)) return "crypto." + s.slice(7).toUpperCase();
    if (/^(?:6\d{5}|5\d{5}|11\d{4}|900\d{3}|930\d{3})$/.test(s)) return "1." + s;
    if (/^(?:0\d{5}|3\d{5}|15\d{4}|16\d{4}|12\d{4}|180\d{3}|200\d{3}|8\d{5}|4\d{5}|92\d{4}|980\d{3})$/.test(s)) return "0." + s;
    if (/^\d{6}$/.test(s)) return "1." + s;
    if (/^\d{5}$/.test(s)) return "116." + s;
    const up = s.toUpperCase();
    const mCrPair = up.match(/^([A-Z]{2,10})[-/_]?USDT?$/);
    const crRe = /^(BTC|ETH|SOL|DOGE|XRP|BNB|ADA|AVAX|LINK|SHIB|PEPE|SUI|TON|TRX|LTC|BCH|DOT|UNI|ATOM|ARB|OP|NEAR|APT|FIL|AAVE)$/;
    if (mCrPair && crRe.test(mCrPair[1])) return "crypto." + mCrPair[1];
    if (crRe.test(up)) return "crypto." + up;
    if (!/^(ALL|CASH|AUTO|HOLD|BUY|SELL|NONE|NULL|UNDEFINED)$/.test(up) && /^[A-Z][A-Z0-9._-]{0,9}$/.test(up)) return "105." + up.replace(/[_-]/g, ".");
    return s;
  }

  const V15 = {
    todaySub: "today",       // "today" | "screener"
    screenerMode: "barbell", // "barbell" | "legacy"
    screenerFilter: "",      // "" (auto) | "eligible" | "near" | "rejected"
    screenerBoard: "all",    // "all" | "main" | "chinext" | "star"
    holdingsSub: "holdings", // "holdings" | "sim"
    mode: (function(){ try { const raw = String(localStorage.getItem("hz_v15_today_engine") || "").trim().toLowerCase(); const next = "u1_barbell_v23"; if (raw !== next) localStorage.setItem("hz_v15_today_engine", next); return next; } catch(_) { return "u1_barbell_v23"; } })(),
    _u1CtxMap: {},
    todayData: null,
    portfolioData: null,
    loadingToday: false,
    loadingPortfolio: false,
    scrollBySub: {},
    _mo: null,
    _moRaf: 0,
    _mutating: false,
    _todayReqSeq: 0,
    _holdReqSeq: 0,
    _todayVer: 0,
    _holdVer: 0,
    _lastRenderedSig: "",
    _lastTodayFetchAt: 0,
    _lastPortfolioFetchAt: 0,
    alertRules: [],
    alertsLoaded: false,
    triggeredAlerts: [],
    unreadAlertCount: 0,
    alertsDrawerOpen: false,
    batchSubmitting: false,
    _alertLastTriggerAt: {},
    _busBound: false,
  };

  const RT = {
    snapTimer: null,
    intraTimer: null,

    wakeTimer: null,
    snapAbort: null,
    snapInflight: false,
    intraInflight: false,

    snapInflightAt: 0,
    intraInflightAt: 0,

    sseSource: null,
    sseSecid: "",
    sseLastMsgAt: 0,
    sseGuardTimer: null,
    sseDegraded: false,
    sseDegradedUntil: 0,
    realtimeEndpointFallback: false,
    realtimeCooldownUntil: 0,
    lastPatchAt: 0,
    lastSource: "",
    paused: false,
    pulseTimer: null,
    sparkRaf: 0,
    dirtySparkSids: new Set(),
    lastKlineRenderAt: 0,
    _lastChartSig: "",
    _lastFgAt: 0,
    _todayDirty: false,
    _portfolioDirty: false,
    u1WarmupTimer: null,
    u1WarmupCycles: 0,
    _cacheMeta: {},
    _lastMarketStatusRef: null,
    _lastMarketStatusAt: 0,
  };


  /* ---------- V18.5.0 Unified Topbar Pulse Ribbon (Market Weather + Realtime Index Rotation) ---------- */
  const PULSE_INDICES = [
    { secid: "1.000001", short: "上证", name: "上证指数", aliases: ["000001", "sh000001", "上证指数"] },
    { secid: "0.399006", short: "创业板", name: "创业板指", aliases: ["399006", "sz399006", "创业板指"] },
    { secid: "1.000688", short: "科创50", name: "科创50", aliases: ["000688", "sh000688", "科创50"] },
    { secid: "1.000300", short: "沪深300", name: "沪深300", aliases: ["000300", "sh000300", "沪深300"] },
    { secid: "0.399001", short: "深证", name: "深证成指", aliases: ["399001", "sz399001", "深证成指"] },
    { secid: "124.HSTECH", short: "恒科", name: "恒生科技", aliases: ["116.HSTECH", "HSTECH", "恒生科技", "恒生科技指数"] },
    { secid: "100.NDX", short: "纳指", name: "纳斯达克", aliases: ["105.NDX", "100.IXIC", "NDX", "IXIC", "纳斯达克", "纳斯达克综合", "纳斯达克指数"] },
  ];
  const PULSE_META_BY_ID = new Map(PULSE_INDICES.map((x) => [x.secid, x]));
  const PULSE_ALIAS_TO_ID = new Map();
  PULSE_INDICES.forEach((x) => {
    PULSE_ALIAS_TO_ID.set(x.secid, x.secid);
    PULSE_ALIAS_TO_ID.set(x.name, x.secid);
    (x.aliases || []).forEach((a) => PULSE_ALIAS_TO_ID.set(a, x.secid));
  });

  const PULSE = {
    quotes: {},
    narrowPool: ["0.399006", "1.000688", "1.000300", "0.399001", "124.HSTECH", "100.NDX"],
    widePool1: ["0.399006", "1.000688", "1.000300"],
    widePool2: ["0.399001", "124.HSTECH", "100.NDX"],
    narrowIdx: 0,
    wideIdx1: 0,
    wideIdx2: 0,
    step: 0,
    popoverOpen: false,
    touchPaused: false,
    tickTimers: {},
    swapTimers: {},
    progRaf1: 0,
    progRaf2: 0,
    progToken: 0,
    swapRafs: {},
    swapTokens: {},
    tickRafs: {},
    tickTokens: {},
    lastResizeWide: null,
  };

  function resolvePulseSecid(raw, nameHint) {
    const s = String(raw || "").trim();
    if (s && PULSE_ALIAS_TO_ID.has(s)) return PULSE_ALIAS_TO_ID.get(s);
    const ns = normSecid(s);
    if (ns && PULSE_ALIAS_TO_ID.has(ns)) return PULSE_ALIAS_TO_ID.get(ns);
    const nm = String(nameHint || "").trim();
    if (nm && PULSE_ALIAS_TO_ID.has(nm)) return PULSE_ALIAS_TO_ID.get(nm);
    return "";
  }

  /* ---------- V18.5.0 Unified SSOT Quote Store (Single Source of Truth) ---------- */
  const QUOTE_STORE = new Map();
  const SOURCE_PRIORITY = {
    sse: 5,
    t0_poll: 4,
    intraday: 3,
    overview: 2,
    watchlist: 2,
    analyze: 1,
    bff: 1,
  };

  function canonSecid(raw, nameHint) {
    return resolvePulseSecid(raw, nameHint) || normSecid(raw);
  }

  function getCnNowInfo() {
    try {
      const now = new Date();
      const cn = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" }));
      const y = cn.getFullYear();
      const m = String(cn.getMonth() + 1).padStart(2, "0");
      const d = String(cn.getDate()).padStart(2, "0");
      const hh = String(cn.getHours()).padStart(2, "0");
      const mm = String(cn.getMinutes()).padStart(2, "0");
      return { dateStr: `${y}-${m}-${d}`, hhmm: `${hh}:${mm}`, mins: cn.getHours() * 60 + cn.getMinutes() };
    } catch (_) {
      const cn = new Date(Date.now() + 8 * 3600000);
      const y = cn.getUTCFullYear();
      const m = String(cn.getUTCMonth() + 1).padStart(2, "0");
      const d = String(cn.getUTCDate()).padStart(2, "0");
      const hh = String(cn.getUTCHours()).padStart(2, "0");
      const mm = String(cn.getUTCMinutes()).padStart(2, "0");
      return { dateStr: `${y}-${m}-${d}`, hhmm: `${hh}:${mm}`, mins: cn.getUTCHours() * 60 + cn.getUTCMinutes() };
    }
  }

  function getQuote(rawSid, nameHint) {
    const sid = canonSecid(rawSid, nameHint);
    if (!sid) return null;
    const localRec = QUOTE_STORE.get(sid);
    if (localRec) return localRec;
    if (window.HaoziQuoteStore && typeof window.HaoziQuoteStore.get === "function") {
      return window.HaoziQuoteStore.get(sid);
    }
    return null;
  }

  function upsertQuote(rawSid, q, source, tsMs, opts) {
    if (!q || typeof q !== "object") return { accepted: false, record: null, dir: 0 };
    const sid = canonSecid(q.secid || q.code || rawSid, q.name);
    if (!sid) return { accepted: false, record: null, dir: 0 };
    const px = Number(q.price);
    if (!Number.isFinite(px) || px <= 0) return { accepted: false, record: QUOTE_STORE.get(sid) || null, dir: 0 };

    const srcKey = String(source || "t0_poll");
    const prio = SOURCE_PRIORITY[srcKey] || 1;
    const pickNum = (val, fb) => {
      if (val != null && val !== "" && typeof val !== "boolean" && Number.isFinite(Number(val))) return Number(val);
      return fb != null && Number.isFinite(Number(fb)) ? Number(fb) : null;
    };
    const pickPos = (val, fb) => {
      const n = pickNum(val, null);
      if (n != null && n > 0) return n;
      const f = pickNum(fb, null);
      return f != null && f > 0 ? f : null;
    };

    const now = Date.now();
    const qItemTs = pickPos(q.quoteTs != null ? q.quoteTs : (q.fetchedAtMs != null ? q.fetchedAtMs : q.ts), null);
    const hasArgTs = Number.isFinite(Number(tsMs)) && Number(tsMs) > 0;
    const hasRealTs = Boolean(qItemTs != null || hasArgTs);
    const isPrevDay = Boolean(q.is_prev_day === true || q.is_eod_only === true || q._stale === true);
    const ts = qItemTs != null ? qItemTs : (hasArgTs ? Number(tsMs) : (isPrevDay ? 0 : now));
    const prev = QUOTE_STORE.get(sid);
    const force = Boolean(opts && opts.force);
    const prevAge = prev ? (now - (prev.updatedAt || prev.ts || 0)) : Infinity;
    const FRESH_WIN_MS = 60000;

    if (prev && !force) {
      if (isPrevDay && prevAge < FRESH_WIN_MS && !prev.is_prev_day) {
        return { accepted: false, record: prev, dir: 0 };
      }
      if (!hasRealTs && prevAge < FRESH_WIN_MS && (prio <= prev.priority && prev.ts > 0)) {
        return { accepted: false, record: prev, dir: 0 };
      }
      if (prio < prev.priority) {
        // Anti-rollback within 60s freshness window; allow stale realtime snapshots to be refreshed
        if (prevAge < FRESH_WIN_MS) {
          if (prio <= 2 && prev.priority >= 3) return { accepted: false, record: prev, dir: 0 };
          if (ts <= prev.ts + 15000) return { accepted: false, record: prev, dir: 0 };
        }
      } else if (prio === prev.priority && hasRealTs && ts < prev.ts && prevAge < FRESH_WIN_MS) {
        return { accepted: false, record: prev, dir: 0 };
      } else if (prio > prev.priority && hasRealTs && ts < prev.ts - 5000 && prevAge < FRESH_WIN_MS) {
        return { accepted: false, record: prev, dir: 0 };
      }
    }

    const prevClose = pickPos(q.prev_close, prev && prev.prev_close);
    let change = pickNum(q.change, null);
    let changePct = pickNum(q.change_pct, null);
    if (change == null && prevClose != null) change = px - prevClose;
    if (changePct == null && prevClose != null) changePct = ((px - prevClose) / prevClose) * 100;
    if (change == null && prev) change = prev.change;
    if (changePct == null && prev) changePct = prev.change_pct;

    const rawAmtYi = pickNum(q.amount_yi, null);
    const rawAmt = pickNum(q.amount, rawAmtYi != null ? Math.round(rawAmtYi * 1e8) : null);
    const finalAmt = rawAmt != null ? rawAmt : (prev ? prev.amount : null);
    const finalAmtYi = rawAmtYi != null ? rawAmtYi : (finalAmt != null ? Math.round((finalAmt / 1e8) * 100) / 100 : (prev ? prev.amount_yi : null));
    const _posOrNull = (v) => (v != null && v !== "" && Number.isFinite(Number(v)) && Number(v) > 0) ? Number(v) : null;
    const finalTurnover = pickNum(q.turnover != null ? q.turnover : q.turnover_rate, prev && (prev.turnover != null ? prev.turnover : prev.turnover_rate));
    const finalCapYi = _posOrNull(q.total_cap_yi != null ? q.total_cap_yi : q.mkt_cap) ?? _posOrNull(prev && (prev.total_cap_yi != null ? prev.total_cap_yi : prev.mkt_cap));
    const finalVolUnit = (window.HaoziFmt && typeof window.HaoziFmt.inferVolumeUnit === "function")
      ? window.HaoziFmt.inferVolumeUnit(q.volume_unit || (prev && prev.volume_unit), sid)
      : (q.volume_unit || (prev && prev.volume_unit) || (/^crypto\./i.test(sid) ? "coin" : (/^(100|105|106|107|116|124)\./i.test(sid) ? "share" : "lot")));

    const dir = prev && Number(prev.price) > 0 && Math.abs(px - prev.price) > 1e-6 ? (px > prev.price ? 1 : -1) : 0;
    const rec = {
      secid: sid,
      price: px,
      change_pct: changePct,
      change: change,
      prev_close: prevClose,
      open: pickPos(q.open, prev && prev.open),
      high: pickPos(q.high, prev && prev.high),
      low: pickPos(q.low, prev && prev.low),
      volume: pickNum(q.volume, prev && prev.volume),
      volume_unit: finalVolUnit,
      amount: finalAmt,
      amount_yi: finalAmtYi,
      turnover: finalTurnover,
      turnover_rate: finalTurnover,
      pe_ttm: pickNum(q.pe_ttm, prev && prev.pe_ttm),
      pb: pickNum(q.pb, prev && prev.pb),
      total_cap_yi: finalCapYi,
      mkt_cap: finalCapYi,
      amplitude: pickNum(q.amplitude, prev && prev.amplitude),
      vol_ratio: pickNum(q.vol_ratio, prev && prev.vol_ratio),
      is_rolling_24h: q.is_rolling_24h != null ? Boolean(q.is_rolling_24h) : Boolean(prev && prev.is_rolling_24h),
      is_prev_day: isPrevDay,
      region: q.region || (prev && prev.region) || "",
      currency: q.currency || (prev && prev.currency) || "",
      asset_type: q.asset_type || (prev && prev.asset_type) || "",
      name: (q.name && q.name !== "-") ? String(q.name) : ((prev && prev.name) || (PULSE_META_BY_ID.get(sid) || {}).name || ""),
      source: srcKey,
      priority: prio,
      ts: (!force && prev) ? Math.max(ts, prev.ts) : ts,
      updatedAt: now,
    };
    if (QUOTE_STORE.has(sid)) QUOTE_STORE.delete(sid);
    QUOTE_STORE.set(sid, rec);
    while (QUOTE_STORE.size > 150) {
      const oldestSid = QUOTE_STORE.keys().next().value;
      if (oldestSid == null) break;
      QUOTE_STORE.delete(oldestSid);
    }
    if (PULSE_META_BY_ID.has(sid)) {
      PULSE.quotes[sid] = {
        price: rec.price,
        change_pct: rec.change_pct,
        name: rec.name || (PULSE_META_BY_ID.get(sid) || {}).name || sid,
        updatedAt: rec.updatedAt,
        fromRealtime: prio >= 4,
      };
    }
    if (!(opts && opts.skipGlobalUpsert) && window.HaoziQuoteStore && typeof window.HaoziQuoteStore.upsert === "function") {
      try {
        window.HaoziQuoteStore.upsert({ [sid]: rec }, { source: srcKey, ts: rec.ts, origin: "v15_single", silent: true });
      } catch (_) {}
    }
    return { accepted: true, record: rec, dir };
  }

  function ingestQuoteMap(quoteMap, source, tsMs, opts) {
    const records = {};
    const changedDirMap = new Map();
    if (!quoteMap || typeof quoteMap !== "object") return { records, changedDirMap };
    const innerOpts = opts ? Object.assign({}, opts, { skipGlobalUpsert: true }) : { skipGlobalUpsert: true };
    Object.entries(quoteMap).forEach(([k, q]) => {
      const res = upsertQuote(k, q, source, tsMs, innerOpts);
      if (res.record) {
        records[res.record.secid] = res.record;
        if (res.accepted && res.dir) changedDirMap.set(res.record.secid, res.dir);
      }
    });
    if (!(opts && opts.skipGlobalUpsert) && Object.keys(records).length && window.HaoziQuoteStore && typeof window.HaoziQuoteStore.upsert === "function") {
      try {
        window.HaoziQuoteStore.upsert(records, {
          source: String(source || "t0_poll"),
          ts: tsMs,
          origin: "v15_ingest",
        });
      } catch (_) {}
    }
    return { records, changedDirMap };
  }

  function isWidePulseViewport() {
    try {
      return typeof window.matchMedia === "function" && window.matchMedia("(min-width: 520px)").matches;
    } catch (_) {
      return window.innerWidth >= 520;
    }
  }

  function getPulseSlotSecid(slotIdx) {
    if (slotIdx === 0) return "1.000001";
    const wide = isWidePulseViewport();
    if (slotIdx === 1) return wide ? PULSE.widePool1[PULSE.wideIdx1 % PULSE.widePool1.length] : PULSE.narrowPool[PULSE.narrowIdx % PULSE.narrowPool.length];
    return PULSE.widePool2[PULSE.wideIdx2 % PULSE.widePool2.length];
  }

  function fmtIdxPx(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return "--";
    return n.toFixed(2);
  }

  function getPulseWeatherModel() {
    let r = null;
    try {
      const st = window.__haoziIosRangeCtx && typeof window.__haoziIosRangeCtx.getState === "function" ? window.__haoziIosRangeCtx.getState() : null;
      if (st && st.radar && typeof st.radar === "object") r = st.radar;
    } catch (_) {}
    const td = (V15.todayData && V15.todayData.ok !== false) ? V15.todayData : null;
    const mw = (td && td.market_weather && typeof td.market_weather === "object") ? td.market_weather : null;
    const smart = (td && td.smart_v14 && typeof td.smart_v14 === "object") ? td.smart_v14 : null;

    // Prevent mixing stale-date state.radar with newer todayData.market_weather
    const rDate = r && r.date ? String(r.date).slice(0, 10) : "";
    const tdDate = String((mw && mw.date) || (td && (td.trade_date || td.date || td.as_of_date)) || (!td || td._offline_snapshot ? "" : getCnNowInfo().dateStr)).slice(0, 10);
    if (r && mw && rDate && tdDate && rDate < tdDate) {
      r = null;
    }

    let tone = "neutral";
    let icon = "⛅";
    let shortLabel = "大盘观察";
    let shortHint = "同步市场信号";
    let title = "大盘环境评估中";
    let modeBadge = "大盘环境";
    let trendScore = "--";
    let breadth = "--";
    let posCap = "--";
    let summary = "正在同步指数趋势、全市场强势占比与仓位上限，轻点指数可直接查看K线。";

    if (r && (r.lamp || r.regimeText || r.date)) {
      const lamp = String(r.lamp || "").toLowerCase();
      if (lamp === "green") { tone = "ok"; icon = "☀️"; shortLabel = "大盘·偏强晴朗"; shortHint = "适合积极做多"; }
      else if (lamp === "amber") { tone = "ok"; icon = "🌤️"; shortLabel = "大盘·多云转晴"; shortHint = "震荡半仓(精选龙头)"; }
      else if (lamp === "red") { tone = "danger"; icon = "⛈️"; shortLabel = "大盘·防守预警"; shortHint = "优先控仓防守"; }
      else if (lamp === "yellow") { tone = "warn"; icon = "🌧️"; shortLabel = "大盘·小雨观察"; shortHint = "防误判确认暂不新买"; }
      else { tone = "warn"; icon = "⛅"; shortLabel = "大盘·震荡多云"; shortHint = "聚焦主线低吸"; }

      const modeTag = r.isIntraday ? "盘中预估" : "收盘确认";
      modeBadge = r.date ? `${modeTag} · ${r.date}` : modeTag;
      title = String(r.regimeText || r.lampLabel || shortLabel);
      const s6n = r.indexScore6 != null && Number.isFinite(Number(r.indexScore6)) ? Number(r.indexScore6) : null;
      const brn = r.breadthPct != null && Number.isFinite(Number(r.breadthPct)) ? Number(r.breadthPct) : null;
      const sln = r.buySlots != null && Number.isFinite(Number(r.buySlots)) ? Number(r.buySlots) : null;
      const maxSl = Number.isFinite(Number(r.maxSlots)) && Number(r.maxSlots) > 0 ? Number(r.maxSlots) : 8;
      if (s6n != null) {
        const s6w = s6n >= 5 ? "强势" : (s6n >= 3 ? "偏强" : (s6n >= 1 ? "偏弱" : "极弱"));
        trendScore = `${s6n}/6 ${s6w}`;
      }
      if (brn != null) {
        const brw = brn >= 60 ? "普涨" : (brn >= 45 ? "温和" : (brn >= 32 ? "偏冷" : "冰点"));
        breadth = `${brn.toFixed(0)}% ${brw}`;
      }
      if (sln != null) {
        posCap = sln <= 0 ? `空仓 0/${maxSl}` : `${sln}/${maxSl} 仓`;
      }
      summary = String(r.regimeText || (smart && (smart.headline || smart.plain_advice)) || (tone === "ok" ? "趋势与全市场强势占比偏暖，可按计划分批执行信号。" : (tone === "danger" ? "大盘处于防守警戒区，优先控仓止损、不盲目逢低买入。" : "结构分化震荡，聚焦强势主线并严格控制追高。")));
    }

    if (mw) {
      const mTone = String(mw.tone || "").toLowerCase();
      if (tone === "neutral" && (mTone === "ok" || mTone === "warn" || mTone === "danger")) {
        tone = mTone;
        icon = mTone === "ok" ? "☀️" : (mTone === "danger" ? "⛈️" : "⛅");
        shortHint = mTone === "ok" ? "适合积极做多" : (mTone === "danger" ? "优先控仓防守" : "聚焦主线低吸");
      }
      const rawLbl = String(mw.label || "").trim();
      const cleanLbl = rawLbl.replace(/[（(].*$/, "").trim();
      if (rawLbl && (!r || !r.lamp)) {
        const lblForMatch = cleanLbl || rawLbl;
        if (/强|晴|牛|多头/.test(lblForMatch)) { shortLabel = "大盘·偏强晴朗"; shortHint = "适合积极做多"; icon = "☀️"; tone = "ok"; }
        else if (/防|警|熊|空仓|雷|熔断/.test(lblForMatch)) { shortLabel = "大盘·防守预警"; shortHint = "优先控仓防守"; icon = "⛈️"; tone = "danger"; }
        else if (/弱|阴|雨|冷/.test(lblForMatch)) { shortLabel = "大盘·偏弱阴天"; shortHint = "谨慎控仓观望"; icon = "🌧️"; tone = "warn"; }
        else if (/震荡|多云|分化|中性|平衡/.test(lblForMatch)) { shortLabel = "大盘·震荡多云"; shortHint = "聚焦主线低吸"; icon = "⛅"; tone = "warn"; }
        else { shortLabel = lblForMatch.slice(0, 6); shortHint = tone === "ok" ? "适合积极做多" : (tone === "danger" ? "优先控仓防守" : "聚焦主线低吸"); }
        title = rawLbl;
      }
      if ((!r || posCap === "--") && mw.target_pct != null && Number.isFinite(Number(mw.target_pct))) {
        posCap = `${Math.round(Number(mw.target_pct))}% 上限`;
      }
      if (!r && tdDate) {
        modeBadge = `今日评估 · ${tdDate}`;
      }
      if (trendScore === "--" && tone !== "neutral") {
        trendScore = tone === "ok" ? "偏强上行" : (tone === "danger" ? "弱势防守" : "震荡整理");
      }
      if (breadth === "--" && tone !== "neutral") {
        breadth = tone === "ok" ? "偏暖活跃" : (tone === "danger" ? "承压偏冷" : "结构分化");
      }
      if ((!r || !r.regimeText) && smart && (smart.headline || smart.plain_advice || smart.plain_reason)) {
        summary = String(smart.headline || smart.plain_advice || smart.plain_reason);
      }
    }

    return { tone, icon, shortLabel, shortHint, title, modeBadge, trendScore, breadth, posCap, summary };
  }

  function syncPulseFromOverview() {
    try {
      const st = window.__haoziIosRangeCtx && typeof window.__haoziIosRangeCtx.getState === "function" ? window.__haoziIosRangeCtx.getState() : null;
      const ov = st && Array.isArray(st.overview) ? st.overview : [];
      ov.forEach((item) => {
        if (!item || typeof item !== "object") return;
        const sid = resolvePulseSecid(item.secid || item.code, item.name);
        if (!sid) return;
        upsertQuote(sid, item, "overview");
      });
    } catch (_) {}
  }

  function ensurePulseRibbon() {
    let rib = document.getElementById("iosV15PulseRibbon");
    if (rib) return rib;
    const stage = document.getElementById("appStage");
    const topbar = document.getElementById("iosTopbar");
    if (!stage || !topbar) return null;

    rib = document.createElement("section");
    rib.id = "iosV15PulseRibbon";
    rib.className = "ios-v15-pulse-ribbon";
    rib.setAttribute("aria-label", "大盘股市天气与核心指数实时轮动");

    const klineSvg = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 11.5L6 8l2.5 2.2L13.5 4.5"/><path d="M10.5 4.5h3v3"/></svg>';
    const mkSlotHtml = (slotIdx) => {
      const fixed = slotIdx === 0;
      return `
        <div class="ios-pr-slot ${fixed ? "is-anchor" : "is-rot"}" data-pr-slot="${slotIdx}" data-pr-secid="">
          <button type="button" class="ios-pr-slot-main" data-pr-action="${fixed ? "kline" : "cycle"}" data-pr-slot-idx="${slotIdx}" aria-label="${fixed ? "查看上证指数K线" : "切换轮动指数"}">
            <span class="ios-pr-row1">
              <span class="ios-pr-iname" data-pr-name>--</span>
              <span class="ios-pr-ipct" data-pr-pct>--</span>
            </span>
            <span class="ios-pr-row2">
              <span class="ios-pr-ipx" data-pr-price>--</span>
              ${fixed ? '<span class="ios-pr-anchor-tag" aria-hidden="true">K线</span>' : '<span class="ios-pr-dots" data-pr-dots aria-hidden="true"></span>'}
            </span>
          </button>
          ${fixed ? "" : `<button type="button" class="ios-pr-kbtn" data-pr-action="kline" data-pr-slot-idx="${slotIdx}" aria-label="一键查看该指数K线" title="看K线">${klineSvg}</button>`}
        </div>
      `;
    };

    const popIdxHtml = PULSE_INDICES.map((idx) => `
      <button type="button" class="ios-pr-pop-idx" data-pr-pop-secid="${escH(idx.secid)}">
        <span class="ios-pr-pop-inm">${escH(idx.short)}</span>
        <span class="ios-pr-pop-ipx" data-pr-pop-price="${escH(idx.secid)}">--</span>
        <span class="ios-pr-pop-ipct" data-pr-pop-pct="${escH(idx.secid)}">--</span>
      </button>
    `).join("");

    rib.innerHTML = `
      <div class="ios-pr-bar">
        <button type="button" id="iosV15WeatherChip" class="ios-pr-weather" data-tone="neutral" aria-expanded="false" aria-controls="iosV15WeatherPopover">
          <span class="ios-pr-wleft">
            <span class="ios-pr-dot" aria-hidden="true"></span>
            <span class="ios-pr-wico" data-pr-w-icon aria-hidden="true">⛅</span>
            <span class="ios-pr-wlbl" data-pr-w-label>大盘观察</span>
            <span class="ios-pr-wsep" aria-hidden="true">·</span>
            <span class="ios-pr-whint" data-pr-w-hint>同步市场信号</span>
          </span>
          <span class="ios-pr-wright">
            <span id="iosV1856FreshBadge" class="ios-v1856-fresh is-live" role="status" aria-live="polite" title="行情状态 · 点击刷新"><span class="hz-fresh-dot" aria-hidden="true"></span><span class="hz-fresh-txt">实时</span></span>
            <span class="ios-pr-wrot" data-pr-w-rot>1/6 轮动</span>
            <span class="ios-pr-wchev" aria-hidden="true">▸</span>
          </span>
        </button>
        <div class="ios-pr-indices" role="region" aria-label="核心大盘指数">
          ${mkSlotHtml(0)}
          ${mkSlotHtml(1)}
          ${mkSlotHtml(2)}
        </div>
        <div class="ios-pr-prog" aria-hidden="true"><div class="ios-pr-prog-bar" id="iosV15PulseProg"></div></div>
      </div>
      <div id="iosV15WeatherPopover" class="ios-pr-popover" hidden role="dialog" aria-modal="true" aria-label="股市天气详情">
        <div class="ios-pr-pop-hd">
          <div class="ios-pr-pop-titlewrap">
            <span class="ios-pr-pop-ico" data-pr-pop-icon aria-hidden="true">⛅</span>
            <span class="ios-pr-pop-title" data-pr-pop-title>大盘环境评估中</span>
          </div>
          <span class="ios-pr-pop-mode" data-pr-pop-mode>大盘环境</span>
        </div>
        <div class="ios-pr-pop-kpis">
          <div class="ios-pr-pop-kpi">
            <span class="ios-pr-pop-k">趋势评分</span>
            <span class="ios-pr-pop-v" data-pr-pop-trend>--</span>
          </div>
          <div class="ios-pr-pop-kpi">
            <span class="ios-pr-pop-k">全市场强势占比</span>
            <span class="ios-pr-pop-v" data-pr-pop-breadth>--</span>
          </div>
          <div class="ios-pr-pop-kpi">
            <span class="ios-pr-pop-k">仓位上限</span>
            <span class="ios-pr-pop-v" data-pr-pop-cap>--</span>
          </div>
        </div>
        <div class="ios-pr-pop-desc" data-pr-pop-summary>正在同步市场状态与环境说明...</div>
        <div class="ios-pr-pop-idxgrid" aria-label="核心指数快跳">${popIdxHtml}</div>
      </div>
    `;

    topbar.insertAdjacentElement("afterend", rib);

    // Pause rotation while user is touching the ribbon
    let _pulseTouchSafety = null;
    const onTouchEnd = () => {
      if (_pulseTouchSafety) { clearTimeout(_pulseTouchSafety); _pulseTouchSafety = null; }
      PULSE.touchPaused = false;
      updatePulsePausedClass();
    };
    const onTouchStart = () => {
      PULSE.touchPaused = true;
      updatePulsePausedClass();
      if (_pulseTouchSafety) clearTimeout(_pulseTouchSafety);
      _pulseTouchSafety = setTimeout(onTouchEnd, 5000);
      try {
        window.addEventListener("pointerup", onTouchEnd, { once: true, passive: true });
        window.addEventListener("touchend", onTouchEnd, { once: true, passive: true });
        window.addEventListener("touchcancel", onTouchEnd, { once: true, passive: true });
      } catch (_) {}
    };
    rib.addEventListener("pointerdown", onTouchStart, { passive: true });
    rib.addEventListener("pointerup", onTouchEnd, { passive: true });
    rib.addEventListener("pointercancel", onTouchEnd, { passive: true });
    rib.addEventListener("pointerleave", onTouchEnd, { passive: true });
    rib.addEventListener("touchstart", onTouchStart, { passive: true });
    rib.addEventListener("touchend", onTouchEnd, { passive: true });
    rib.addEventListener("touchcancel", onTouchEnd, { passive: true });

    syncPulseFromOverview();
    patchPulseWeatherInPlace();
    patchPulseSlotsInPlace(null, -1);
    try { updateIosFreshnessBadge("tick"); } catch (_) {}
    if (!RT._freshAgeTimer) {
      RT._freshAgeTimer = setInterval(runFreshAgeTick, 15000);
    }
    updatePulsePausedClass();
    return rib;
  }

  function runFreshAgeTick() {
    try {
      if (document.hidden) return;
      updateIosFreshnessBadge("tick");
      checkIosCnDayAndCheckpoints(false);
      if (!isRealtimeBlocked() && !isAutoRefreshDisabled() && (typeof navigator === "undefined" || navigator.onLine !== false) && isCnMarketOpenNow()) {
        const nowTs = Date.now();
        const tab = getActiveTab();
        if (tab === "pool" && V15.todaySub === "today" && !V15.loadingToday && !RT.u1WarmupTimer && (nowTs - Number(V15._lastTodayFetchAt || 0)) >= 60000) {
          fetchToday(null, false, false).then(() => {
            if (document.hidden || isRealtimeBlocked() || getActiveTab() !== "pool" || (V15.todaySub !== "today" && V15.todaySub !== "screener")) return;
            renderCurrentView();
            patchQuotesInPlace(null, null);
          }).catch(() => {});
        } else if (tab === "monitor" && V15.holdingsSub === "holdings" && !V15.loadingPortfolio && (nowTs - Number(V15._lastPortfolioFetchAt || 0)) >= 60000) {
          fetchPortfolio(false, false).then(() => {
            if (document.hidden || isRealtimeBlocked() || getActiveTab() !== "monitor" || V15.holdingsSub !== "holdings") return;
            renderCurrentView();
            patchQuotesInPlace(null, null);
          }).catch(() => {});
        }
      }
    } catch (_) {}
  }

  function isPulseRibbonEligible() {
    const rib = document.getElementById("iosV15PulseRibbon");
    if (rib && rib.hidden) return false;
    return getActiveTab() === "quote";
  }

  function updatePulsePausedClass() {
    const rib = document.getElementById("iosV15PulseRibbon");
    if (!rib) return;
    const isPaused = Boolean(RT.paused || document.hidden || !isCnMarketOpenNow() || !isPulseRibbonEligible() || PULSE.touchPaused || PULSE.popoverOpen || !RT.pulseTimer);
    rib.classList.toggle("is-paused", isPaused);
  }

  function restartPulseProgress() {
    const bar = document.getElementById("iosV15PulseProg");
    if (!bar) return;
    if (PULSE.progRaf1) { cancelAnimationFrame(PULSE.progRaf1); PULSE.progRaf1 = 0; }
    if (PULSE.progRaf2) { cancelAnimationFrame(PULSE.progRaf2); PULSE.progRaf2 = 0; }
    const tok = ++PULSE.progToken;
    bar.classList.remove("is-running");
    if (document.hidden) return;
    PULSE.progRaf1 = requestAnimationFrame(() => {
      PULSE.progRaf1 = 0;
      if (tok !== PULSE.progToken || document.hidden) return;
      PULSE.progRaf2 = requestAnimationFrame(() => {
        PULSE.progRaf2 = 0;
        if (tok !== PULSE.progToken || document.hidden || !bar.isConnected) return;
        bar.classList.add("is-running");
        updatePulsePausedClass();
      });
    });
  }

  window.__hzSyncPulseRibbonVisibility = function (tab, quoteSubTab, secid) {
    const rib = document.getElementById("iosV15PulseRibbon");
    if (!rib) return;
    const hideForNonCn = tab === "quote" && quoteSubTab !== "watch" && Boolean(window.HaoziPlainUx && window.HaoziPlainUx.isNonCn(secid));
    const changed = rib.hidden !== hideForNonCn;
    rib.hidden = hideForNonCn;
    if (hideForNonCn && PULSE.popoverOpen) setPulsePopoverOpen(false);
    if (hideForNonCn || tab !== "quote") {
      stopPulseRotation();
    } else if (!RT.pulseTimer && !RT.paused && !document.hidden && !isAutoRefreshDisabled() && isCnMarketOpenNow()) {
      startPulseRotation();
    }
    if (changed && window.HaoziPlainUx && typeof window.HaoziPlainUx.repositionIosStickyQuote === "function") {
      requestAnimationFrame(() => window.HaoziPlainUx.repositionIosStickyQuote());
    }
  };

  function setPulsePopoverOpen(open) {
    const want = Boolean(open);
    PULSE.popoverOpen = want;
    const pop = document.getElementById("iosV15WeatherPopover");
    const chip = document.getElementById("iosV15WeatherChip");
    const rib = document.getElementById("iosV15PulseRibbon");
    if (pop) pop.hidden = !want;
    if (chip) chip.setAttribute("aria-expanded", want ? "true" : "false");
    if (rib) rib.classList.toggle("is-pop-open", want);
    if (want) {
      patchPulseWeatherInPlace();
      patchPulseSlotsInPlace(null, -1);
    }
    updatePulsePausedClass();
  }

  function patchPulseWeatherInPlace() {
    const rib = document.getElementById("iosV15PulseRibbon");
    if (!rib) return;
    const w = getPulseWeatherModel();
    const chip = rib.querySelector("#iosV15WeatherChip");
    if (chip) chip.setAttribute("data-tone", w.tone);
    const setTxt = (sel, txt) => {
      const el = rib.querySelector(sel);
      if (el && el.textContent !== txt) el.textContent = txt;
    };
    setTxt("[data-pr-w-icon]", w.icon);
    setTxt("[data-pr-w-label]", w.shortLabel);
    setTxt("[data-pr-w-hint]", w.shortHint || "同步市场信号");
    setTxt("[data-pr-pop-icon]", w.icon);
    setTxt("[data-pr-pop-title]", w.title);
    setTxt("[data-pr-pop-mode]", w.modeBadge);
    setTxt("[data-pr-pop-trend]", w.trendScore);
    setTxt("[data-pr-pop-breadth]", w.breadth);
    setTxt("[data-pr-pop-cap]", w.posCap);
    setTxt("[data-pr-pop-summary]", w.summary);
  }

  function patchPulseSlotsInPlace(changedDirMap, swapSlotIdx) {
    const rib = document.getElementById("iosV15PulseRibbon");
    if (!rib) return;
    const wide = isWidePulseViewport();
    [0, 1, 2].forEach((slotIdx) => {
      const slotEl = rib.querySelector(`[data-pr-slot="${slotIdx}"]`);
      if (!slotEl) return;
      const sid = getPulseSlotSecid(slotIdx);
      const meta = PULSE_META_BY_ID.get(sid) || { short: sid, name: sid };
      const q = QUOTE_STORE.get(sid) || PULSE.quotes[sid] || null;
      slotEl.setAttribute("data-pr-secid", sid);

      const nmEl = slotEl.querySelector("[data-pr-name]");
      const pctEl = slotEl.querySelector("[data-pr-pct]");
      const pxEl = slotEl.querySelector("[data-pr-price]");
      const dotsEl = slotEl.querySelector("[data-pr-dots]");

      if (nmEl && nmEl.textContent !== meta.short) nmEl.textContent = meta.short;
      const pxTxt = q && Number(q.price) > 0 ? fmtIdxPx(q.price) : "--";
      const pctNum = q && q.change_pct != null && Number.isFinite(Number(q.change_pct)) ? Number(q.change_pct) : null;
      const pctTxt = pctNum != null ? fmtPct(pctNum) : "--";
      if (pxEl && pxEl.textContent !== pxTxt) pxEl.textContent = pxTxt;
      if (pctEl) {
        if (pctEl.textContent !== pctTxt) pctEl.textContent = pctTxt;
        setToneClass(pctEl, pctNum);
      }

      if (dotsEl && slotIdx > 0) {
        const poolLen = slotIdx === 1 ? (wide ? PULSE.widePool1.length : PULSE.narrowPool.length) : PULSE.widePool2.length;
        const curIdx = slotIdx === 1 ? (wide ? PULSE.wideIdx1 : PULSE.narrowIdx) % poolLen : (PULSE.wideIdx2 % poolLen);
        const dotSig = `${curIdx + 1}/${poolLen}`;
        if (dotsEl.textContent !== dotSig) dotsEl.textContent = dotSig;
      }

      if (swapSlotIdx === slotIdx) {
        if (PULSE.swapRafs[slotIdx]) {
          cancelAnimationFrame(PULSE.swapRafs[slotIdx][0]);
          cancelAnimationFrame(PULSE.swapRafs[slotIdx][1]);
          PULSE.swapRafs[slotIdx] = null;
        }
        const sTok = (PULSE.swapTokens[slotIdx] = (PULSE.swapTokens[slotIdx] || 0) + 1);
        slotEl.classList.remove("is-swapping");
        if (PULSE.swapTimers[slotIdx]) { clearTimeout(PULSE.swapTimers[slotIdx]); PULSE.swapTimers[slotIdx] = null; }
        if (!document.hidden) {
          const r1 = requestAnimationFrame(() => {
            if (sTok !== PULSE.swapTokens[slotIdx] || document.hidden) return;
            const r2 = requestAnimationFrame(() => {
              PULSE.swapRafs[slotIdx] = null;
              if (sTok !== PULSE.swapTokens[slotIdx] || document.hidden || !slotEl.isConnected) return;
              slotEl.classList.add("is-swapping");
            });
            PULSE.swapRafs[slotIdx] = [0, r2];
          });
          PULSE.swapRafs[slotIdx] = [r1, 0];
          PULSE.swapTimers[slotIdx] = setTimeout(() => {
            PULSE.swapTimers[slotIdx] = null;
            if (sTok === PULSE.swapTokens[slotIdx]) slotEl.classList.remove("is-swapping");
          }, 380);
        }
      }

      const tickDir = changedDirMap && changedDirMap.get(sid);
      if (tickDir) {
        if (PULSE.tickRafs[slotIdx]) {
          cancelAnimationFrame(PULSE.tickRafs[slotIdx][0]);
          cancelAnimationFrame(PULSE.tickRafs[slotIdx][1]);
          PULSE.tickRafs[slotIdx] = null;
        }
        const tTok = (PULSE.tickTokens[slotIdx] = (PULSE.tickTokens[slotIdx] || 0) + 1);
        const tickCls = tickDir > 0 ? "is-tick-up" : "is-tick-down";
        slotEl.classList.remove("is-tick-up", "is-tick-down");
        if (PULSE.tickTimers[slotIdx]) { clearTimeout(PULSE.tickTimers[slotIdx]); PULSE.tickTimers[slotIdx] = null; }
        if (!document.hidden) {
          const r1 = requestAnimationFrame(() => {
            if (tTok !== PULSE.tickTokens[slotIdx] || document.hidden) return;
            const r2 = requestAnimationFrame(() => {
              PULSE.tickRafs[slotIdx] = null;
              if (tTok !== PULSE.tickTokens[slotIdx] || document.hidden || !slotEl.isConnected) return;
              slotEl.classList.remove("is-tick-up", "is-tick-down");
              slotEl.classList.add(tickCls);
            });
            PULSE.tickRafs[slotIdx] = [0, r2];
          });
          PULSE.tickRafs[slotIdx] = [r1, 0];
          PULSE.tickTimers[slotIdx] = setTimeout(() => {
            PULSE.tickTimers[slotIdx] = null;
            if (tTok === PULSE.tickTokens[slotIdx]) slotEl.classList.remove("is-tick-up", "is-tick-down");
          }, 500);
        }
      }
    });

    const wRotEl = rib.querySelector("[data-pr-w-rot]");
    if (wRotEl) {
      const rotPoolLen = wide ? PULSE.widePool1.length : PULSE.narrowPool.length;
      const rotCur = (wide ? PULSE.wideIdx1 : PULSE.narrowIdx) % rotPoolLen;
      const rotTxt = `${rotCur + 1}/${rotPoolLen} 轮动`;
      if (wRotEl.textContent !== rotTxt) wRotEl.textContent = rotTxt;
    }

    // Also patch quick-jump index grid inside popover in place (textContent only)
    PULSE_INDICES.forEach((idx) => {
      const q = QUOTE_STORE.get(idx.secid) || PULSE.quotes[idx.secid] || null;
      const pEl = rib.querySelector(`[data-pr-pop-price="${escH(idx.secid)}"]`);
      const cEl = rib.querySelector(`[data-pr-pop-pct="${idx.secid}"]`);
      if (pEl) {
        const pxTxt = q && Number(q.price) > 0 ? fmtIdxPx(q.price) : "--";
        if (pEl.textContent !== pxTxt) pEl.textContent = pxTxt;
      }
      if (cEl) {
        const pctNum = q && q.change_pct != null && Number.isFinite(Number(q.change_pct)) ? Number(q.change_pct) : null;
        const pctTxt = pctNum != null ? fmtPct(pctNum) : "--";
        if (cEl.textContent !== pctTxt) cEl.textContent = pctTxt;
        setToneClass(cEl, pctNum);
      }
    });
  }

  function cyclePulseSlot(slotIdx, fromManual) {
    if (slotIdx <= 0) return;
    const wide = isWidePulseViewport();
    if (slotIdx === 1) {
      if (wide) PULSE.wideIdx1 = (PULSE.wideIdx1 + 1) % PULSE.widePool1.length;
      else PULSE.narrowIdx = (PULSE.narrowIdx + 1) % PULSE.narrowPool.length;
    } else if (slotIdx === 2) {
      PULSE.wideIdx2 = (PULSE.wideIdx2 + 1) % PULSE.widePool2.length;
    }
    patchPulseSlotsInPlace(null, slotIdx);
    if (fromManual) {
      if (RT.pulseTimer) {
        stopPulseRotation();
        startPulseRotation();
      } else {
        restartPulseProgress();
      }
    }
  }

  function stopPulseRotation() {
    if (RT.pulseTimer) {
      clearInterval(RT.pulseTimer);
      RT.pulseTimer = null;
    }
    updatePulsePausedClass();
  }

  function startPulseRotation() {
    stopPulseRotation();
    if (RT.paused || document.hidden || !isCnMarketOpenNow() || !isPulseRibbonEligible()) {
      updatePulsePausedClass();
      return;
    }
    restartPulseProgress();
    RT.pulseTimer = setInterval(() => {
      if (!isCnMarketOpenNow() || !isPulseRibbonEligible()) {
        stopPulseRotation();
        updatePulsePausedClass();
        return;
      }
      if (isRealtimeBlocked() || PULSE.touchPaused || PULSE.popoverOpen) {
        updatePulsePausedClass();
        return;
      }
      PULSE.step++;
      const wide = isWidePulseViewport();
      const targetSlot = wide ? (PULSE.step % 2 === 1 ? 1 : 2) : 1;
      cyclePulseSlot(targetSlot, false);
      restartPulseProgress();
    }, 5000);
    updatePulsePausedClass();
  }

  function escH(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function num(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (fallback == null ? 0 : fallback);
  }

  function fmtMoney(v) {
    const n = num(v, 0);
    const sign = n < 0 ? "-" : "";
    const abs = Math.abs(n);
    const sym = currencySymSafe(arguments[1], arguments[2]);
    if (abs >= 1e8) return sign + sym + (abs / 1e8).toFixed(2) + "亿";
    if (abs >= 1e4) return sign + sym + (abs / 1e4).toFixed(2) + "万";
    return sign + sym + Math.round(abs).toLocaleString("zh-CN");
  }

  function is3DecAssetSafe(secidOrCode, assetType) {
    try {
      const ctx = window.__haoziIosRangeCtx;
      if (ctx && typeof ctx.is3DecAsset === "function") return Boolean(ctx.is3DecAsset(secidOrCode, assetType));
    } catch (_) {}
    const at = String(assetType || "").toLowerCase();
    if (at === "fund" || at === "bond" || at === "etf") return true;
    const raw = String(secidOrCode || "");
    const c = raw.includes(".") ? raw.split(".")[1] : raw;
    return /^(?:50|51|52|53|56|58|15|16|180|11|12)\d{3,4}$/.test(c);
  }

  function currencySymSafe(regionOrCur, secid) {
    try {
      const ctx = window.__haoziIosRangeCtx;
      if (ctx && typeof ctx.currencySym === "function") return ctx.currencySym(regionOrCur, secid);
    } catch (_) {}
    const r = String(regionOrCur || "").toUpperCase();
    if (r === "US" || r === "USD" || r === "CRYPTO" || r === "USDT") return "$";
    if (r === "HK" || r === "HKD") return "HK$";
    const sid = String(secid || "");
    if (/^(100|105|106|107|crypto)\./i.test(sid) || /^1\.900\d{3}$/.test(sid)) return "$";
    if (sid.startsWith("116.") || /^0\.200\d{3}$/.test(sid)) return "HK$";
    return "¥";
  }

  function fmtPx(v, secid, assetType) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return "--";
    const baseDec = (String(assetType || "").toLowerCase() === "otc_fund" || /^of\./i.test(String(secid || ""))) ? 4 : (is3DecAssetSafe(secid, assetType) ? 3 : 2);
    const dec = n < 0.0001 ? 8 : (n < 0.001 ? 7 : (n < 0.01 ? 6 : (n < 0.1 ? 5 : (n < 1 ? Math.max(baseDec, 4) : baseDec))));
    return n.toFixed(dec);
  }

  function fmtPxWithCur(v, secid, assetType, regionOrCur) {
    const s = fmtPx(v, secid, assetType);
    return s === "--" ? "--" : (currencySymSafe(regionOrCur, secid) + s);
  }

  function fmtPct(v) {
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return "--";
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    const norm = Math.abs(n) < 0.005 ? 0 : n;
    return (norm > 0 ? "+" : "") + norm.toFixed(2) + "%";
  }

  function toast(msg) {
    if (typeof window.__haoziShowToast === "function") {
      window.__haoziShowToast(String(msg || ""));
    }
  }

  function getApi() {
    return typeof window.__haoziApi === "function" ? window.__haoziApi : null;
  }

  function getActiveTab() {
    try {
      if (window.__haoziIosRangeCtx && typeof window.__haoziIosRangeCtx.getState === "function") {
        const st = window.__haoziIosRangeCtx.getState();
        if (st && st.tab) return String(st.tab);
      }
    } catch (_) {}
    const activeBtn = document.querySelector("#iosTabbar .ftab.active");
    return activeBtn ? String(activeBtn.dataset.tab || "pool") : "pool";
  }

  function openQuote(secid, u1Ctx) {
    const sid = String(secid || "").trim();
    if (!sid) return;
    try {
      const nSid = normSecid(sid);
      const code6 = nSid.replace(/^[01]\./, "");
      const resolvedCtx = (u1Ctx && typeof u1Ctx === "object")
        ? u1Ctx
        : ((V15._u1CtxMap && (V15._u1CtxMap[nSid] || V15._u1CtxMap[code6])) || null);
      if (resolvedCtx) {
        window.__hzV23QuoteCtx = Object.assign({ secid: nSid, code: code6, ts: Date.now() }, resolvedCtx);
      } else {
        window.__hzV23QuoteCtx = null;
      }
    } catch (_) {}
    if (typeof window.__haoziHandleDeepLink === "function") {
      window.__haoziHandleDeepLink("haozi://quote/" + encodeURIComponent(sid));
    }
  }

  function jumpTab(tabName) {
    const btn = document.querySelector('#iosTabbar .ftab[data-tab="' + tabName + '"]');
    if (btn) btn.click();
  }

  async function copyTextSafe(text) {
    const str = String(text || "");
    if (!str) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) return true;
    } catch (_) {}
    return false;
  }

  function fnv1a32(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16);
  }

  function writeThrottledCache(storageKey, data, force) {
    try {
      const now = Date.now();
      const meta = RT._cacheMeta[storageKey];
      if (!force && meta && (now - meta.at) < 60000) return false;
      const raw = JSON.stringify(data);
      const sig = `${raw.length}:${fnv1a32(raw)}`;
      if (!force && meta && meta.sig === sig) {
        meta.at = now;
        return false;
      }
      localStorage.setItem(storageKey, raw);
      RT._cacheMeta[storageKey] = { at: now, sig };
      return true;
    } catch (_) {
      return false;
    }
  }

  // v20.6.0 Phase 1: Full-session CST checkpoint scheduler, cross-day invalidation & native foreground bridge
  const V206_CN_CHECKPOINTS = [
    { hhmm: 926, key: "09:26", label: "竞价落定" },
    { hhmm: 935, key: "09:35", label: "开盘初稳" },
    { hhmm: 1125, key: "11:25", label: "午盘前核对" },
    { hhmm: 1445, key: "14:45", label: "尾盘确认窗" },
    { hhmm: 1506, key: "15:06", label: "收盘核对" },
  ];
  let _v206IosLastCnDate = "";
  const _v206IosFiredCp = new Set();

  function getIosCnSessionClock(nowDate) {
    try {
      const d = nowDate instanceof Date ? nowDate : new Date();
      const cn = new Date(d.getTime() + 8 * 3600 * 1000);
      const y = cn.getUTCFullYear();
      const m = String(cn.getUTCMonth() + 1).padStart(2, "0");
      const day = String(cn.getUTCDate()).padStart(2, "0");
      const hh = cn.getUTCHours();
      const mm = cn.getUTCMinutes();
      const wd = cn.getUTCDay();
      const hhmm = hh * 100 + mm;
      const dstr = `${y}-${m}-${day}`;
      const tstr = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
      if (wd === 0 || wd === 6) return { trading_date: dstr, as_of_time: tstr, hhmm, wd, session_phase: "weekend", session_label: "周末休市 · 基于收盘测算", is_trading: false };
      if (hhmm >= 915 && hhmm <= 929) return { trading_date: dstr, as_of_time: tstr, hhmm, wd, session_phase: "pre_open", session_label: "集合竞价", is_trading: true };
      if ((hhmm >= 930 && hhmm <= 1130) || (hhmm >= 1300 && hhmm <= 1439)) return { trading_date: dstr, as_of_time: tstr, hhmm, wd, session_phase: "trading", session_label: "盘中实时", is_trading: true };
      if (hhmm >= 1131 && hhmm <= 1259) return { trading_date: dstr, as_of_time: tstr, hhmm, wd, session_phase: "lunch_break", session_label: "午间休市", is_trading: false };
      if (hhmm >= 1440 && hhmm <= 1500) return { trading_date: dstr, as_of_time: tstr, hhmm, wd, session_phase: "tail_window", session_label: "尾盘确认窗", is_trading: true };
      return { trading_date: dstr, as_of_time: tstr, hhmm, wd, session_phase: "after_close", session_label: "休市 · 基于收盘测算", is_trading: false };
    } catch (_) {
      return { trading_date: "", as_of_time: "", hhmm: 0, wd: 0, session_phase: "after_close", session_label: "基于收盘测算", is_trading: false };
    }
  }

  function formatIosSessionPill(serverMeta, fetchedAtMs) {
    const clk = getIosCnSessionClock();
    const meta = (serverMeta && typeof serverMeta === "object" && serverMeta.session_label) ? serverMeta : clk;
    const updTime = fetchedAtMs > 0 ? getIosCnSessionClock(new Date(fetchedAtMs)).as_of_time : (meta.as_of_time || clk.as_of_time);
    const liveCls = meta.session_phase === "tail_window" ? "is-tail" : (meta.is_trading ? "is-live" : "is-closed");
    const txt = `${meta.session_label}${updTime ? " · 读取 " + updTime : ""}`;
    return `<span class="ios-v20-session-pill ${liveCls}">${escH(txt)}</span>`;
  }

  // v20.7.0 Phase 2: Risk-priority sorting & visual stop-buffer bar

  // v20.8.0 Phase 3: Situational session guidance & Holdings risk triage bar
  function buildIosSituationalCue(serverMeta, sellCount, buyCount, riskHoldCount) {
    const clk = getIosCnSessionClock();
    const phase = (serverMeta && serverMeta.session_phase) ? String(serverMeta.session_phase) : clk.session_phase;
    const sc = Number(sellCount || 0), bc = Number(buyCount || 0), rc = Number(riskHoldCount || 0);
    if (rc > 0) {
      if (phase === "trading" || phase === "tail_window" || phase === "pre_open") {
        return { tone: "danger", text: `优先风控 · ${rc} 只持仓触及或逼近止损，先处理持仓再看买单` };
      }
      if (phase === "lunch_break") {
        return { tone: "danger", text: `午间风控提醒 · ${rc} 只持仓触及或逼近止损，13:00 开盘优先处理` };
      }
      return { tone: "danger", text: `休市风控提醒 · 收盘 ${rc} 只持仓触及或逼近止损，请提前备好次日防守计划` };
    }
    if (phase === "tail_window") {
      const actTxt = (sc + bc) > 0 ? `${sc} 卖 / ${bc} 买待核对，确认上限价后可执行` : "当前无新操作，守好持仓止损即可";
      return { tone: "tail", text: `尾盘确认窗（日线最稳时段）· ${actTxt}` };
    }
    if (phase === "pre_open") {
      return { tone: "info", text: "集合竞价 · 09:26 自动重算今日清单，暂勿盲目追单" };
    }
    if (phase === "trading") {
      if (sc > 0) return { tone: "warn", text: `盘中实时 · 优先处理 ${sc} 笔风控卖出，买单可等尾盘确认` };
      if (bc > 0) return { tone: "info", text: `盘中实时 · ${bc} 笔候选买单严守上限价，14:45 自动复核` };
      return { tone: "info", text: "盘中实时 · 暂无必须交易项，关键节点将自动增量刷新" };
    }
    if (phase === "lunch_break") {
      return { tone: "muted", text: "午间休市 · 13:00 自动恢复实时刷新与盯盘" };
    }
    return { tone: "muted", text: "休市复盘 · 基于最新收盘测算，适合核对持仓与条件预警" };
  }

  function buildIosHoldingsTriageHtml(posList) {
    const list = Array.isArray(posList) ? posList : [];
    const trig = list.filter((p) => String((p && p.lamp) || "SAFE").toUpperCase() === "TRIGGERED");
    const warn = list.filter((p) => String((p && p.lamp) || "SAFE").toUpperCase() === "WARN");
    const lockReady = list.filter((p) => Boolean(p && p.lock18_hit && p.secid));
    if (!trig.length && !warn.length && !lockReady.length) return "";
    const tone = trig.length ? "is-danger" : (warn.length ? "is-warn" : "is-accent");
    const parts = [];
    if (trig.length) parts.push(`${trig.length}只破止损(已置顶)`);
    if (warn.length) parts.push(`${warn.length}只近止损`);
    if (lockReady.length) parts.push(`${lockReady.length}只可锁保本`);
    const lockBtn = lockReady.length
      ? `<button type="button" class="ios-btn sm ios-v15-quote-buy" data-v15-action="batch-lock-breakeven" data-lock-secids="${escH(lockReady.map((p) => p.secid).join(","))}">一键锁保本(${lockReady.length})</button>`
      : "";
    return `<div class="gcard ios-v15-card ios-v208-triage ${tone}"><div class="ios-v208-triage-txt"><b>风控巡检</b> · ${escH(parts.join(" · "))}</div>${lockBtn}</div>`;
  }

  function renderIosStopBufferBar(bufVal, lamp, hCode) {
    const v = (bufVal != null && String(bufVal).trim() !== "") ? Number(bufVal) : NaN;
    const ratio = Number.isFinite(v) ? Math.max(4, Math.min(100, Math.round((Math.max(0, v) / 12) * 100))) : 50;
    const lmp = String(lamp || "SAFE").toLowerCase();
    const qAttr = hCode ? ` data-quote-code="${escH(hCode)}" data-quote-field="buf_fill"` : "";
    return `<div class="ios-v207-buf-track"><div class="ios-v207-buf-fill is-${escH(lmp)}"${qAttr} style="width:${ratio}%"></div></div>`;
  }

  function checkIosCnDayAndCheckpoints(forceCrossedDay) {
    const clk = getIosCnSessionClock();
    if (!clk.trading_date) return false;
    const crossed = Boolean(forceCrossedDay) || (_v206IosLastCnDate && _v206IosLastCnDate !== clk.trading_date);
    if (!_v206IosLastCnDate) {
      _v206IosLastCnDate = clk.trading_date;
    } else if (crossed) {
      _v206IosLastCnDate = clk.trading_date;
      _v206IosFiredCp.clear();
      RT._todayDirty = true;
      RT._portfolioDirty = true;
      V15._lastTodayFetchAt = 0;
      V15._lastPortfolioFetchAt = 0;
      try {
        const _apiRoll = getApi();
        if (typeof _apiRoll === "function") {
          _apiRoll("/api/radar/latest").catch(() => {});
        }
      } catch (_) {}
      const tab = getActiveTab();
      if (tab === "pool" && (V15.todaySub === "today" || V15.todaySub === "screener")) {
        RT._todayDirty = false;
        fetchToday(null, true, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
      } else if (tab === "monitor" && V15.holdingsSub === "holdings") {
        RT._portfolioDirty = false;
        fetchPortfolio(true, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
      }
      return true;
    }
    if (clk.wd === 0 || clk.wd === 6) return false;
    for (const cp of V206_CN_CHECKPOINTS) {
      const k = `${clk.trading_date}@${cp.key}`;
      if (_v206IosFiredCp.has(k)) continue;
      if (clk.hhmm >= cp.hhmm && clk.hhmm <= cp.hhmm + 4) {
        _v206IosFiredCp.add(k);
        const tab = getActiveTab();
        if (tab === "pool" && (V15.todaySub === "today" || V15.todaySub === "screener")) {
          RT._todayDirty = false;
          fetchToday(null, true, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
        } else if (tab === "monitor" && V15.holdingsSub === "holdings") {
          RT._portfolioDirty = false;
          fetchPortfolio(true, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
        } else {
          RT._todayDirty = true;
          RT._portfolioDirty = true;
        }
        return true;
      }
    }
    return false;
  }

  function stopU1WarmupPoll() {
    if (RT.u1WarmupTimer) {
      clearTimeout(RT.u1WarmupTimer);
      RT.u1WarmupTimer = null;
    }
    RT.u1WarmupCycles = 0;
  }

  function scheduleU1WarmupPoll(resetCycles) {
    if (resetCycles) RT.u1WarmupCycles = 0;
    if (typeof document !== "undefined" && document.hidden) return;
    if (getActiveTab() !== "pool" || (V15.todaySub !== "today" && V15.todaySub !== "screener")) {
      stopU1WarmupPoll();
      return;
    }
    const d = V15.todayData?._offline_snapshot ? null : V15.todayData;
    const u1 = d && d.u1_portfolio;
    const isFastSwr = Boolean(
      (u1 && (u1.swr_refreshing || u1.overlay_refreshing))
      || (d && (d.swr_refreshing || d.overlay_refreshing))
    );
    const refreshing = Boolean(
      isFastSwr
      || (u1 && (u1.wide_kline_refreshing || u1.universe_refreshing))
      || (d && (d.wide_kline_refreshing || d.universe_refreshing))
    );
    if (!refreshing) {
      stopU1WarmupPoll();
      return;
    }
    if (RT.u1WarmupCycles >= 12) {
      if (RT.u1WarmupTimer) { clearTimeout(RT.u1WarmupTimer); RT.u1WarmupTimer = null; }
      return;
    }
    if (RT.u1WarmupTimer) return;
    const _warmDelayMs = Math.min(30000, (isFastSwr ? 3000 : 8000) * (1 + Math.floor(RT.u1WarmupCycles / 2)));
    RT.u1WarmupTimer = setTimeout(() => {
      RT.u1WarmupTimer = null;
      if ((typeof document !== "undefined" && document.hidden) || getActiveTab() !== "pool" || (V15.todaySub !== "today" && V15.todaySub !== "screener")) {
        stopU1WarmupPoll();
        return;
      }
      if (V15.loadingToday || RT.u1WarmupCycles >= 12) return;
      RT.u1WarmupCycles += 1;
      fetchToday(null, Boolean(V15.todayData?._lensVerify && !V15.todayData?._lensForced), false).then(() => {
        const _sc = document.getElementById("iosScroll");
        const _st = _sc ? _sc.scrollTop : 0;
        renderCurrentView();
        patchQuotesInPlace(null, null);
        if (_sc && _st > 0) _sc.scrollTop = _st;
      }).catch(() => {});
    }, _warmDelayMs);
  }


  // Keep prior results together only during a refresh of the same session and profile.
  function hzLocked(d) { return !!(d && (d._hzStage || d._offline_snapshot || d.offline_fallback || d.research_only || d.u1_portfolio?.research_only)); }
  function hzPending(x) {
    return !!(x && (x.swr_refreshing || x.overlay_refreshing || x.wide_kline_refreshing || x.universe_refreshing || x.fast_first_screen));
  }
  function hzProfile(x) {
    const u = x?.u1_portfolio || x;
    return u?.u1_profile || u?.profile || u?.macro_dashboard?.profile || x?.u1_profile || "elite_4s";
  }
  function hzDay(x) {
    return String(x?.session_meta?.trading_date || x?.session_meta?.trade_date || x?.trade_date || x?.as_of_date || x?.u1_portfolio?.as_of_date || "").slice(0,10);
  }
  function hzStage(d, prev) {
    const u = d.u1_portfolio || d;
    if (!hzPending(d) && !hzPending(u)) return d;
    const old = prev?.u1_portfolio || prev;
    const keep = old && (!prev.account || !d.account || ["cash","holdings_count","total_capital"].every(k => prev.account[k] === d.account[k])) && old.ok !== false && !prev._offline_snapshot && !prev.offline_fallback &&
      (!prev._hzStage || prev._hzStage === "last") && (!prev.research_only || prev._hzStage === "last") &&
      !old.research_only && hzProfile(prev) === hzProfile(d) && hzDay(prev) === hzDay(d) &&
      prev._hzDay === new Date(Date.now()+28800000).toISOString().slice(0,10) && Array.isArray(old.ranked_candidates);
    const tag = keep ? "last" : "wait";
    const result = { ...(keep ? prev : d), _hzStage: tag, research_only:true };
    const phase = {
      wide_kline_refreshing:!!(d.wide_kline_refreshing || u.wide_kline_refreshing),
      wide_kline_progress:d.wide_kline_progress || u.wide_kline_progress,
      universe_refreshing:!!(d.universe_refreshing || u.universe_refreshing),
      overlay_refreshing:!!(d.overlay_refreshing || u.overlay_refreshing),
      swr_refreshing:!!(d.swr_refreshing || u.swr_refreshing || u.fast_first_screen)
    };
    Object.assign(result,phase);
    if (d.u1_portfolio) result.u1_portfolio = {...(keep ? old : u), ...phase, _hzStage:tag};
    return result;
  }
  function hzNotice(d) {
    if((d?.u1_portfolio||d)?.calendar_audit?.blocked)return '<div role="status" class="hz-note">基准日线不完整 · 暂停新买，详见选股</div>';
    if (!d?._hzStage) return "";
    const msg = d._lensVerify ? "本轮双核暂为零 · 正在复核，保留上次结果，仅供查看" : d._hzStage === "last" ? "更新中 · 保留上次完整结果，仅供查看" :
      d._hzStage === "error" ? "更新失败 · 上次结果仅供查看，请重试" : "正在核对行情与股票池 · 初步结果仅供查看";
    return `<div role="status" class="hz-note">${msg}</div>`;
  }

  let hzFlight = null;
  function fetchToday(forceMode, forceRefresh, forceWrite) {
    let key = "";
    try { key = localStorage.getItem("hz_u1_profile") || "elite_4s"; } catch (_) {}
    if (!forceMode && !forceRefresh && hzFlight?.key === key && hzFlight.seq === V15._todayReqSeq) return hzFlight.promise;
    const promise = hzFetchToday(forceMode, forceRefresh, forceWrite);
    const rec = {key, promise, seq:V15._todayReqSeq};
    hzFlight = rec;
    const clear = () => { if (hzFlight === rec) hzFlight = null; };
    promise.then(clear,clear);
    return promise;
  }

  async function hzFetchToday(forceMode, forceRefresh, forceWrite) {
    const api = getApi();
    if (!api) return null;
    if (forceMode) V15.mode = "u1_barbell_v23";
    else if (V15.mode !== "u1_barbell_v23") V15.mode = "u1_barbell_v23";
    const reqSeq = ++V15._todayReqSeq;
    V15.loadingToday = true; RT._todayDirty = false;
    const _pToday = "elite_4s";
    let timeout;
    try {
      const url = "/api/cockpit/today?engine=" + encodeURIComponent(V15.mode) + (_pToday ? "&profile=" + encodeURIComponent(_pToday) : "") + "&alloc_mode=" + encodeURIComponent(hzGetAllocMode()) + (forceRefresh ? "&refresh=1" : "");
      const data = await Promise.race([
        api(url),
        new Promise((_, rej) => timeout = setTimeout(() => rej(new Error("今日建议加载超时（45秒），请点击重试")), 45000)),
      ]);
      if (reqSeq !== V15._todayReqSeq) return { _stale: true, data: V15.todayData };
      if (!data || data.u1_error || !data.u1_portfolio || data.ok === false || data.u1_portfolio?.ok === false ||
          (data.u1_portfolio && !Array.isArray(data.u1_portfolio.ranked_candidates)))
        throw new Error(data?.error || "候选数据不完整");
      if (_pToday && hzProfile(data) !== _pToday) throw new Error("档位正在切换");
      lensCheck(data,V15.todayData);
      const view = hzStage(data, V15.todayData);
      if (view.u1_portfolio?.offline_fallback) view.offline_fallback = true;
      view._hzDay = new Date(Date.now()+28800000).toISOString().slice(0,10);
      lensPublish(view,data);
      if (forceRefresh && view._lensVerify && !data._lensVerify) view._lensForced=true;
      V15.todayData = view;
      V15._todayVer++;
      V15._lastTodayFetchAt = Date.now();
      RT._todayDirty = false;
      if (V15.todayData.ok !== false) {
        RT.todayRetryCnt = 0;
        if (RT.todayRetryTimer) { clearTimeout(RT.todayRetryTimer); RT.todayRetryTimer = null; }
        let _resolvedProf = _pToday || "elite_4s";
        try { _resolvedProf = "elite_4s"; } catch (_) {}
        if (!view._hzStage && !view._offline_snapshot && !view.offline_fallback && !view.research_only && !view.u1_portfolio?.research_only) writeThrottledCache("hz_v15_ios_today_cache_" + V15.mode + "_" + _resolvedProf, view, Boolean(forceWrite));
        if (!view._hzStage) try {
          const acts = V15.todayData.actions || {};
          ["sell", "buy", "hold"].forEach((k) => {
            if (Array.isArray(acts[k])) acts[k].forEach((x) => { if (x && Number(x.price) > 0) upsertQuote(x.secid || x.code, x, "bff"); });
          });
          if (Array.isArray(V15.todayData.holdings_preview)) {
            V15.todayData.holdings_preview.forEach((hp) => {
              if (!hp || typeof hp !== "object") return;
              if (Number(hp.price) > 0) {
                hp._basePx = Number(hp.price);
                upsertQuote(hp.secid, hp, "bff");
              }
              if (hp.pnl_pct != null && Number.isFinite(Number(hp.pnl_pct))) hp._basePnlPct = Number(hp.pnl_pct);
            });
          }
        } catch (_) {}
      }
    } catch (e) {
      if (reqSeq !== V15._todayReqSeq) return { _stale: true, data: V15.todayData };
      let cached = null;
      try { cached = JSON.parse(localStorage.getItem("hz_v15_ios_today_cache_" + V15.mode + "_" + (_pToday || "elite_4s")) || "null"); } catch (_) {}
      if (cached && (hzPending(cached) || hzPending(cached.u1_portfolio))) cached = null;
      if (V15.todayData?.ok && hzProfile(V15.todayData) === (_pToday || "elite_4s") && V15.todayData._hzStage !== "wait") cached = V15.todayData;
      V15._lastTodayFetchAt = 0;
      const _bSteps = [5000, 15000, 45000];
      const _curTry = Number(RT.todayRetryCnt || 0);
      const _canHeal = (typeof document === "undefined" || !document.hidden) && (typeof navigator === "undefined" || navigator.onLine !== false) && _curTry < _bSteps.length;
      let _healTxt = "";
      if (_canHeal) {
        const _dMs = _bSteps[_curTry];
        RT.todayRetryCnt = _curTry + 1;
        if (RT.todayRetryTimer) clearTimeout(RT.todayRetryTimer);
        RT.todayRetryTimer = setTimeout(() => {
          RT.todayRetryTimer = null;
          if ((typeof document === "undefined" || !document.hidden) && (typeof navigator === "undefined" || navigator.onLine !== false) && getActiveTab() === "pool" && !V15.loadingToday) {
            fetchToday(null, true, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
          }
        }, _dMs);
        _healTxt = `（${Math.round(_dMs / 1000)}秒后自动重试）`;
      }
      if (cached && cached.ok !== false && hzProfile(cached) === (_pToday || "elite_4s")) {
        V15.todayData = Object.assign({}, cached, { u1_portfolio:cached.u1_portfolio ? {...cached.u1_portfolio,_hzStage:"error",research_only:true} : null, _offline_snapshot: true, _hzStage:"error", degraded_warning: `网络暂不可用，当前显示上次保存的数据${_healTxt}` });
      } else {
        V15.todayData = { ok: false, error: `${String((e && e.message) || e || "加载失败")}${_healTxt}` };
      }
      V15._todayVer++;
    } finally {
      clearTimeout(timeout);
      if (reqSeq === V15._todayReqSeq) V15.loadingToday = false;
    }
    try { patchPulseWeatherInPlace(); } catch (_) {}
    try { scheduleU1WarmupPoll(Boolean(forceRefresh)); } catch (_) {}
    return V15.todayData;
  }

  function hydratePortfolioFromCache() {
    if (V15.portfolioData) return false;
    try {
      const cached = JSON.parse(localStorage.getItem("hz_v15_ios_portfolio_cache") || "null");
      if (cached && cached.ok !== false && cached.account) {
        V15.portfolioData = Object.assign({}, cached, { _swr_snapshot: true });
        V15._holdVer++;
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function fetchPortfolio(forceWrite, forceRefresh) {
    const api = getApi();
    if (!api) return null;
    // Wave 1: in-flight guard for background refreshes + instant SWR cache hydration
    if (!forceRefresh && V15.loadingPortfolio) return V15.portfolioData;
    hydratePortfolioFromCache();
    const reqSeq = ++V15._holdReqSeq;
    V15.loadingPortfolio = true;
    try {
      const _pHold = "elite_4s";
      const _pQs = [_pHold ? "profile=" + encodeURIComponent(_pHold) : "", forceRefresh ? "refresh=1" : ""].filter(Boolean).join("&");
      const data = await api("/api/portfolio/unified" + (_pQs ? "?" + _pQs : ""));
      if (reqSeq !== V15._holdReqSeq) return { _stale: true, data: V15.portfolioData };
      V15.portfolioData = (data && typeof data === "object") ? data : { ok: false, error: "数据返回异常" };
      V15._holdVer++;
      V15._lastPortfolioFetchAt = Date.now();
      RT._portfolioDirty = false;
      if (V15.portfolioData.ok !== false) {
        RT.holdRetryCnt = 0;
        if (RT.holdRetryTimer) { clearTimeout(RT.holdRetryTimer); RT.holdRetryTimer = null; }
        writeThrottledCache("hz_v15_ios_portfolio_cache", V15.portfolioData, Boolean(forceWrite));
        try {
          const acct = V15.portfolioData.account;
          if (acct && typeof acct === "object") {
            const eq = num(acct.total_equity, 0);
            const tw = acct.twrr_pct != null && Number.isFinite(Number(acct.twrr_pct))
              ? Number(acct.twrr_pct)
              : (acct.total_pnl_pct != null && Number.isFinite(Number(acct.total_pnl_pct)) ? Number(acct.total_pnl_pct) : null);
            const dd = Number.isFinite(Number(acct.drawdown_pct)) ? Number(acct.drawdown_pct) : 0;
            acct._anchorEquity = eq;
            acct._anchorTwrrPct = tw;
            acct._anchorDdPct = dd;
            acct._anchorPeakEquity = Number(acct.peak_equity) > 0
              ? Number(acct.peak_equity)
              : (eq > 0 && (1 + dd / 100) > 0.05 ? eq / (1 + dd / 100) : eq);
          }
          try {
            if (acct && Number(acct.total_equity) > 0 && window.HaoziU1Engine && typeof window.HaoziU1Engine.recordEquitySnapshot === "function") {
              const _td = (V15.portfolioData.session_meta && V15.portfolioData.session_meta.trading_date) || null;
              window.HaoziU1Engine.recordEquitySnapshot(_td, Number(acct.total_equity));
            }
          } catch (_) {}
          if (Array.isArray(V15.portfolioData.positions)) {
            V15.portfolioData.positions.forEach((h) => {
              if (!h || typeof h !== "object") return;
              const pVal = Number(h.price != null ? h.price : h.live_price);
              if (Number.isFinite(pVal) && pVal > 0) upsertQuote(h.secid, { secid: h.secid, name: h.name, price: pVal }, "bff");
            });
          }
        } catch (_) {}
      }
    } catch (e) {
      if (reqSeq !== V15._holdReqSeq) return { _stale: true, data: V15.portfolioData };
      let cached = null;
      try { cached = JSON.parse(localStorage.getItem("hz_v15_ios_portfolio_cache") || "null"); } catch (_) {}
      if (cached && cached.ok !== false) {
        V15.portfolioData = Object.assign({}, cached, { _offline_snapshot: true, degraded_warning: "网络暂不可用，当前显示上次保存的数据" });
      } else {
        V15.portfolioData = { ok: false, error: String((e && e.message) || e || "加载失败") };
      }
      V15._holdVer++;
      // v25.3.1: bounded exponential backoff self-healing (5s -> 15s -> 45s) symmetric with Windows renderHoldings
      const _hTry = Number(RT.holdRetryCnt || 0);
      const _hDelays = [5000, 15000, 45000];
      if (_hTry < _hDelays.length) {
        const _hDelay = _hDelays[_hTry];
        RT.holdRetryCnt = _hTry + 1;
        if (RT.holdRetryTimer) clearTimeout(RT.holdRetryTimer);
        RT.holdRetryTimer = setTimeout(() => {
          RT.holdRetryTimer = null;
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          if (typeof navigator !== "undefined" && navigator.onLine === false) return;
          fetchPortfolio(false, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
        }, _hDelay);
      }
    } finally {
      if (reqSeq === V15._holdReqSeq) V15.loadingPortfolio = false;
    }
    return V15.portfolioData;
  }

  async function postQuickTrade(payload) {
    const api = getApi();
    if (!api) return { ok: false, error: "数据服务尚未就绪" };
    const res = await api("/api/portfolio/quick_trade", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    });
    try {
      if (res && res.ok !== false && window.HaoziU1Engine) {
        if (typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache();
        const eq = Number((res.account && res.account.total_equity) || (res.result && res.result.total_equity) || 0);
        if (Number.isFinite(eq) && eq > 0 && typeof window.HaoziU1Engine.recordEquitySnapshot === "function") {
          window.HaoziU1Engine.recordEquitySnapshot(null, eq);
        }
      }
    } catch (_) {}
    return res;
  }

  function setLegacyHidden(sc, hide) {
    if (!sc) return;
    Array.from(sc.children).forEach((el) => {
      if (el.id === "iosV15Mount") return;
      if (hide) el.classList.add("ios-v15-hidden");
      else el.classList.remove("ios-v15-hidden");
    });
  }

  function ensureMount(sc) {
    if (!sc) return null;
    let m = document.getElementById("iosV15Mount");
    if (!m) {
      m = document.createElement("div");
      m.id = "iosV15Mount";
      m.className = "ios-v15-mount";
      sc.insertBefore(m, sc.firstChild);
    } else if (m.parentNode !== sc || sc.firstChild !== m) {
      sc.insertBefore(m, sc.firstChild);
    }
    return m;
  }

  function removeMount() {
    const m = document.getElementById("iosV15Mount");
    if (m && m.parentNode) m.parentNode.removeChild(m);
  }


  /* ---------- V18.5.0 Glass Styles, NAV/Attribution Cards, ATR/Conflict Badges & Conditional Alerts ---------- */
  const ALERT_RULE_TYPES = Object.freeze([
    { id: "price_above", label: "价格突破", unit: "元", op: "≥", placeholder: "目标价格，如 15.80" },
    { id: "price_below", label: "价格跌破", unit: "元", op: "≤", placeholder: "防守价格，如 12.20" },
    { id: "pct_change_above", label: "涨幅达标", unit: "%", op: "≥", placeholder: "涨幅阈值%，如 5" },
    { id: "ma20_pullback", label: "回踩 MA20", unit: "%", op: "偏离≤", placeholder: "偏离阈值%，如 1.5" },
    { id: "ma60_pullback", label: "回踩 MA60", unit: "%", op: "偏离≤", placeholder: "偏离阈值%，如 1.5" },
    { id: "vol_surge", label: "放量异动", unit: "", op: "量比≥", placeholder: "量比阈值，如 2.5" },
    { id: "intraday_drop", label: "盘中急跌", unit: "%", op: "跌幅≤-", placeholder: "跌幅阈值%，如 5" },
  ]);
  const ALERT_TYPE_MAP = new Map(ALERT_RULE_TYPES.map((t) => [t.id, t]));
  const ALERT_TYPE_ALIASES = {
    price_up: "price_above",
    price_down: "price_below",
    pct_up: "pct_change_above",
    pct_above: "pct_change_above",
    change_up: "pct_change_above",
    surge_above: "pct_change_above",
    pct_down: "intraday_drop",
    stop_near: "price_below",
    vol_surge: "vol_surge",
  };

  function getAlertTypeMeta(rawType) {
    const key = String(rawType || "").trim().toLowerCase();
    const mapped = ALERT_TYPE_ALIASES[key] || key;
    return ALERT_TYPE_MAP.get(mapped) || { id: mapped || "price_above", label: rawType ? String(rawType) : "条件预警", unit: "", op: "", placeholder: "阈值" };
  }

  function ensureV16Styles() {
    if (typeof document === "undefined" || !document.head) return;
    if (document.getElementById("iosV16UiStyles")) return;
    const st = document.createElement("style");
    st.id = "iosV16UiStyles";
    st.textContent = `
      .ios-v20-session-pill { margin-left: auto; font-size: 12px; font-weight: 600; padding: 2px 7px; border-radius: 999px; border: 0.5px solid var(--border-subtle, rgba(148,163,184,.28)); color: var(--text-secondary, #94a3b8); background: var(--glass-well-bg, rgba(148,163,184,.08)); white-space: nowrap; }
      .ios-v20-session-pill.is-live { color: var(--hz-accent, var(--accent, #6CA6DF)); border-color: color-mix(in srgb, var(--hz-accent, #6CA6DF) 35%, transparent); background: color-mix(in srgb, var(--hz-accent, #6CA6DF) 12%, transparent); }
      .ios-v20-session-pill.is-tail { color: #f59e0b; border-color: rgba(245,158,11,.42); background: rgba(245,158,11,.12); }
      .ios-v207-acct-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 10px; padding-top: 8px; border-top: 0.5px solid var(--border-subtle, rgba(148,163,184,.18)); }
      .ios-v207-acct-cell { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .ios-v207-acct-cell b { font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ios-v207-buf-track { height: 4px; border-radius: 999px; background: rgba(148,163,184,.18); overflow: hidden; margin: 6px 0 2px; }
      .ios-v207-buf-fill { height: 100%; border-radius: 999px; background: var(--hz-accent, var(--accent, #6CA6DF)); transition: width .25s ease; }
      .ios-v207-buf-fill.is-warn { background: #f59e0b; }
      .ios-v207-buf-fill.is-triggered { background: #ef4444; }
      .ios-v208-cue { margin-top: 8px; font-size: 12px; line-height: 1.4; padding: 6px 9px; border-radius: 8px; background: var(--glass-well-bg, rgba(148,163,184,.08)); color: var(--text-secondary, #94a3b8); border: 0.5px solid var(--border-subtle, rgba(148,163,184,.2)); }
      .ios-v208-cue.is-tail { color: #f59e0b; border-color: rgba(245,158,11,.38); background: rgba(245,158,11,.10); }
      .ios-v208-cue.is-warn { color: #f59e0b; border-color: rgba(245,158,11,.34); background: rgba(245,158,11,.08); }
      .ios-v208-cue.is-danger { color: #ef4444; border-color: rgba(239,68,68,.40); background: rgba(239,68,68,.10); }
      .ios-v208-cue.is-info { color: var(--text-primary, #e2e8f0); border-color: color-mix(in srgb, var(--hz-accent, #6CA6DF) 28%, transparent); background: color-mix(in srgb, var(--hz-accent, #6CA6DF) 12%, transparent); }
      .ios-v208-triage { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 10px 12px; border: 0.5px solid color-mix(in srgb, var(--hz-accent, #6CA6DF) 34%, transparent); background: color-mix(in srgb, var(--hz-accent, #6CA6DF) 12%, transparent); }
      .ios-v208-triage.is-warn { border-color: rgba(245,158,11,.38); background: rgba(245,158,11,.10); }
      .ios-v208-triage.is-danger { border-color: rgba(239,68,68,.42); background: rgba(239,68,68,.11); }
      .ios-v208-triage-txt { font-size: 12px; color: var(--text-primary); }
      html[data-theme='light'] .ios-v20-session-pill.is-live { color: #0284c7; }
      html[data-theme='light'] .ios-v20-session-pill.is-tail, html[data-theme='light'] .ios-v208-cue.is-tail, html[data-theme='light'] .ios-v208-cue.is-warn, body[data-theme='light'] .ios-v208-cue.is-warn { color: #b45309; }
      html[data-theme='light'] .ios-v208-cue.is-danger, body[data-theme='light'] .ios-v208-cue.is-danger { color: #dc2626; }
      .ios-v16-alert-btn { position: relative; flex-shrink: 0; white-space: nowrap; }
      .ios-v16-alert-dot {
        display: none; align-items: center; justify-content: center;
        min-width: 14px; height: 14px; padding: 0 3px; border-radius: 999px;
        background: var(--danger, #ff6b86); color: #ffffff;
        font-size: 12px; font-weight: 700; line-height: 1;
        margin-left: 3px; font-variant-numeric: tabular-nums;
      }
      .ios-v16-alert-dot.is-on { display: inline-flex; }
      .ios-v16-nav-wrap {
        width: 100%; max-width: 100%; box-sizing: border-box;
        border-radius: 10px; padding: 8px 8px 6px;
        background: var(--glass-well-bg, var(--glass-surface-bg));
        border: 0.5px solid var(--glass-well-border, var(--border-subtle));
        overflow: hidden;
      }
      .ios-v16-nav-svg { width: 100%; height: 112px; display: block; overflow: visible; }
      .ios-v16-nav-meta {
        display: flex; justify-content: space-between; align-items: center;
        flex-wrap: wrap; gap: 6px; font-size: 12px; color: var(--text-secondary);
        font-variant-numeric: tabular-nums; margin-top: 6px;
      }
      .ios-v16-nav-legend { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
      .ios-v16-leg-item { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
      .ios-v16-leg-swatch { width: 10px; height: 2.5px; border-radius: 2px; flex-shrink: 0; }
      .ios-v16-leg-swatch.is-nav { background: var(--hz-accent, var(--accent, #6CA6DF)); }
      .ios-v16-leg-swatch.is-bench { background: var(--text-secondary, #94a3b8); opacity: 0.78; }
      .ios-v16-alpha-pill {
        font-size: 12px; font-weight: 700; padding: 2px 7px; border-radius: 999px;
        background: var(--glass-well-bg, var(--glass-surface-bg));
        font-variant-numeric: tabular-nums; white-space: nowrap;
      }
      .ios-v16-alpha-pill.up { color: var(--up, #ef4444); background: color-mix(in srgb, var(--up, #ef4444) 14%, transparent); }
      .ios-v16-alpha-pill.down { color: var(--down, #10b981); background: color-mix(in srgb, var(--down, #10b981) 14%, transparent); }
      .ios-v16-attr-list { display: flex; flex-direction: column; gap: 8px; }
      .ios-v16-attr-row { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .ios-v16-attr-hd {
        display: flex; justify-content: space-between; align-items: center; gap: 6px;
        font-size: 12px; min-width: 0;
      }
      .ios-v16-attr-name {
        font-weight: 600; color: var(--text-primary);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1;
      }
      .ios-v16-attr-val {
        font-weight: 700; font-variant-numeric: tabular-nums; flex-shrink: 0;
        display: inline-flex; align-items: center; gap: 5px;
      }
      .ios-v16-overweight-tag {
        font-size: 12px; font-weight: 700; padding: 1px 5px; border-radius: 5px;
        background: color-mix(in srgb, var(--danger, #ff6b86) 18%, transparent);
        color: var(--danger, #ff6b86); white-space: nowrap;
      }
      .ios-v16-attr-track {
        width: 100%; height: 6px; border-radius: 999px;
        background: var(--glass-well-bg, var(--glass-surface-bg)); overflow: hidden;
      }
      .ios-v16-attr-fill {
        height: 100%; border-radius: 999px;
        background: var(--hz-accent, var(--accent, #6CA6DF)); transition: width 0.25s ease;
      }
      .ios-v16-attr-row.is-overweight .ios-v16-attr-fill {
        background: linear-gradient(90deg, var(--warn, #fbbf24), var(--danger, #ff6b86));
      }
      .ios-v16-attr-row.is-overweight .ios-v16-attr-val { color: var(--danger, #ff6b86); }
      .ios-v16-corr-box {
        margin-top: 4px; padding-top: 8px; border-top: 0.5px solid var(--border-subtle);
        display: flex; flex-direction: column; gap: 6px;
      }
      .ios-v16-corr-title { font-size: 12px; font-weight: 700; color: var(--warn, #fbbf24); }
      .ios-v16-corr-row {
        display: flex; justify-content: space-between; align-items: center; gap: 6px;
        padding: 6px 8px; border-radius: 8px; font-size: 12px; min-width: 0;
        background: color-mix(in srgb, var(--warn, #fbbf24) 11%, transparent);
        border: 0.5px solid color-mix(in srgb, var(--warn, #fbbf24) 28%, transparent);
      }
      .ios-v16-corr-pair {
        min-width: 0; flex: 1; overflow-wrap: anywhere; font-weight: 600; color: var(--text-primary);
      }
      .ios-v16-corr-badge {
        flex-shrink: 0; font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums;
        padding: 1px 6px; border-radius: 999px;
        background: color-mix(in srgb, var(--danger, #ff6b86) 16%, transparent);
        color: var(--danger, #ff6b86);
      }
      .ios-v16-atr-box {
        margin-top: 5px; padding: 5px 8px; border-radius: 8px;
        background: var(--glass-well-bg, var(--glass-surface-bg));
        border: 0.5px solid var(--glass-well-border, var(--border-subtle));
        font-size: 12px; line-height: 1.45; color: var(--text-secondary);
        font-variant-numeric: tabular-nums; overflow-wrap: anywhere; max-width: 100%; box-sizing: border-box;
      }
      .ios-v16-atr-lbl {
        display: inline-block; font-size: 12px; font-weight: 700; padding: 1px 5px; border-radius: 4px;
        margin-right: 5px; color: var(--hz-accent, var(--accent, #6CA6DF));
        background: color-mix(in srgb, var(--hz-accent, #6CA6DF) 14%, transparent);
      }
      .ios-v16-conflict-badge {
        margin-top: 4px; display: inline-flex; align-items: flex-start; gap: 4px;
        padding: 4px 8px; border-radius: 7px; font-size: 12px; font-weight: 600; line-height: 1.4;
        background: color-mix(in srgb, var(--warn, #fbbf24) 15%, transparent);
        border: 0.5px solid color-mix(in srgb, var(--warn, #fbbf24) 35%, transparent);
        color: var(--warn, #f59e0b); max-width: 100%; box-sizing: border-box; overflow-wrap: anywhere;
      }
      .ios-v16-alert-banner {
        padding: 8px 10px; border-radius: 10px; font-size: 12px; line-height: 1.45;
        background: color-mix(in srgb, var(--danger, #ff6b86) 14%, transparent);
        border: 0.5px solid color-mix(in srgb, var(--danger, #ff6b86) 32%, transparent);
        color: var(--text-primary);
      }
      .ios-v16-alert-list { display: flex; flex-direction: column; gap: 8px; max-height: 240px; overflow-y: auto; }
      .ios-v16-alert-item {
        display: flex; justify-content: space-between; align-items: center; gap: 8px;
        padding: 8px 10px; border-radius: 10px;
        background: var(--glass-well-bg, var(--glass-surface-bg));
        border: 0.5px solid var(--border-subtle); min-width: 0;
      }
      .ios-v16-alert-item.is-off { opacity: 0.58; }
      .ios-v16-alert-info { min-width: 0; flex: 1; }
      .ios-v16-alert-acts { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
      .ios-v16-select {
        width: 100%; box-sizing: border-box; padding: 9px 10px; border-radius: 10px;
        border: 0.5px solid var(--border-subtle); background: var(--glass-well-bg, var(--glass-surface-bg));
        color: var(--text-primary); font-size: 15px;
      }
      @media (max-width: 390px) {
        .ios-v15-topstrip { gap: 5px; }
        .ios-v15-topstrip .ios-btn.sm { padding-left: 7px; padding-right: 7px; font-size: 12px; }
      }
      .ios-v17-empty-box { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 10px 6px; text-align: center; }
      .ios-v17-empty-btns { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
      .ios-v17-termbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 0.5px dashed var(--border-subtle); font-size: 12px; color: var(--text-secondary); }
      .ios-v17-termchip { display: inline-flex; align-items: center; gap: 2px; padding: 2px 7px; border-radius: 999px; background: var(--glass-well-bg, rgba(148,163,184,0.12)); border: 0.5px solid var(--border-subtle); color: var(--text-primary); font-size: 12px; }
      .ios-v17-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 10px; padding: 3px; border-radius: 10px; background: var(--glass-well-bg, rgba(148,163,184,0.12)); }
      .ios-v17-tab { border: none; border-radius: 8px; padding: 7px 10px; font-size: 12.5px; font-weight: 600; background: transparent; color: var(--text-secondary); cursor: pointer; }
      .ios-v17-tab.active { background: var(--glass-surface-bg, rgba(30,41,59,0.9)); color: var(--hz-accent, var(--accent, #6CA6DF)); box-shadow: 0 1px 4px rgba(0,0,0,0.18); }
      .ios-v17-ta { width: 100%; min-height: 92px; padding: 9px 10px; border-radius: 10px; border: 0.5px solid var(--border-subtle); background: var(--glass-well-bg, var(--glass-surface-bg)); color: var(--text-primary); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; resize: vertical; box-sizing: border-box; }
      .ios-v17-preview-box { margin-top: 8px; padding: 8px 10px; border-radius: 10px; border: 0.5px solid var(--border-subtle); background: var(--glass-well-bg, rgba(148,163,184,0.08)); font-size: 12px; max-height: 170px; overflow-y: auto; }
      .ios-v17-coach { padding: 10px 11px; border-radius: 12px; border: 0.5px solid var(--border-subtle); background: var(--glass-well-bg, color-mix(in srgb, var(--hz-accent, #6CA6DF) 12%, transparent)); margin-bottom: 10px; font-size: 12px; line-height: 1.5; }
      .ios-v17-tagwrap { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 8px; }
      .ios-v17-tagpill { font-size: 12px; padding: 3px 8px; border-radius: 999px; border: 0.5px solid var(--border-subtle); background: var(--glass-surface-bg); color: var(--text-primary); cursor: pointer; }
      .ios-v17-jlist { display: flex; flex-direction: column; gap: 8px; max-height: 210px; overflow-y: auto; margin-bottom: 10px; }
      .ios-v17-jitem { padding: 8px 10px; border-radius: 10px; border: 0.5px solid var(--border-subtle); background: var(--glass-well-bg, rgba(148,163,184,0.08)); font-size: 12px; }
    `;
    document.head.appendChild(st);
  }

  function termQ(key) {
    if (window.HaoziIosTermDict && typeof window.HaoziIosTermDict.badgeHtml === "function") {
      return window.HaoziIosTermDict.badgeHtml(key);
    }
    const k = escH(String(key || ""));
    return k ? `<button type="button" class="hz-term-q" data-hz-term="${k}" aria-label="解释${k}">?</button>` : "";
  }

  function renderAtrSizingHtml(atrSizing, code, curReg) {
    if (atrSizing == null || atrSizing === false || atrSizing === "") return "";
    if (typeof atrSizing === "string" || typeof atrSizing === "number") {
      const txt = String(atrSizing).trim();
      if (!txt) return "";
      return `<div class="ios-v16-atr-box"><span class="ios-v16-atr-lbl">波动仓位参考${termQ("ATR")}</span><span>${escH(txt)}</span></div>`;
    }
    if (typeof atrSizing !== "object") return "";
    const parts = [];
    const sugSh = atrSizing.suggested_shares != null ? atrSizing.suggested_shares : (atrSizing.shares != null ? atrSizing.shares : atrSizing.qty);
    if (sugSh != null && Number.isFinite(Number(sugSh)) && Number(sugSh) > 0) {
      parts.push(`建议 ${Math.round(Number(sugSh))}股`);
    }
    const riskYuan = atrSizing.risk_budget_cny != null ? atrSizing.risk_budget_cny
      : (atrSizing.risk_budget_yuan != null ? atrSizing.risk_budget_yuan
      : (atrSizing.risk_budget != null ? atrSizing.risk_budget : atrSizing.risk_amount));
    const rawRiskPct = atrSizing.risk_budget_pct != null ? atrSizing.risk_budget_pct : atrSizing.risk_pct;
    const riskPct = (rawRiskPct != null && Number.isFinite(Number(rawRiskPct)) && Number(rawRiskPct) > 0)
      ? (Number(rawRiskPct) <= 1 ? Number(rawRiskPct) * 100 : Number(rawRiskPct))
      : null;
    if (riskYuan != null && Number.isFinite(Number(riskYuan)) && Number(riskYuan) > 0) {
      const pctSuffix = riskPct != null ? ` (${riskPct.toFixed(1)}%)` : "";
      parts.push(`风险预算 ${fmtMoney(Number(riskYuan))}${pctSuffix}`);
    } else if (riskPct != null) {
      parts.push(`单笔风险 ${riskPct.toFixed(1)}%`);
    }
    const estCost = atrSizing.est_cost_cny != null ? atrSizing.est_cost_cny : atrSizing.est_amount_cny;
    if (estCost != null && Number.isFinite(Number(estCost)) && Number(estCost) > 0) {
      parts.push(`预计金额 ${fmtMoney(Number(estCost))}`);
    }
    const atrPct = atrSizing.atr_pct != null ? atrSizing.atr_pct : atrSizing.atr14_pct;
    const atrVal = atrSizing.atr != null ? atrSizing.atr : atrSizing.atr14;
    if (atrPct != null && Number.isFinite(Number(atrPct)) && Number(atrPct) > 0) {
      parts.push(`ATR ${Number(atrPct).toFixed(2)}%`);
    } else if (atrVal != null && Number.isFinite(Number(atrVal)) && Number(atrVal) > 0) {
      parts.push(`ATR ${fmtPx(atrVal)}`);
    }
    const stopDist = atrSizing.stop_distance_pct != null ? atrSizing.stop_distance_pct : atrSizing.stop_dist_pct;
    if (stopDist != null && Number.isFinite(Number(stopDist)) && Number(stopDist) > 0) {
      parts.push(`止损距 ${Number(stopDist).toFixed(1)}%`);
    }
    const maxW = atrSizing.position_weight_pct != null ? atrSizing.position_weight_pct
      : (atrSizing.max_weight_pct != null ? atrSizing.max_weight_pct : atrSizing.weight_pct);
    if (maxW != null && Number.isFinite(Number(maxW)) && Number(maxW) > 0) {
      parts.push(`占仓 ${Number(maxW).toFixed(1)}%`);
    }
    const summary = String(atrSizing.summary || atrSizing.label || atrSizing.note || "").trim();
    if (summary && !parts.length) parts.push(summary);
    if (!parts.length) return "";
    return `<div class="ios-v16-atr-box"><span class="ios-v16-atr-lbl">波动仓位参考${termQ("ATR")}</span><span>${escH(parts.join(" · "))}</span></div>`;
  }

  function renderConflictWarningHtml(conflictWarn) {
    if (!conflictWarn) return "";
    const msgs = [];
    const pushItem = (w) => {
      if (!w) return;
      if (typeof w === "string") {
        const s = w.trim();
        if (s) msgs.push(s);
      } else if (typeof w === "object") {
        const m = String(w.message || w.reason || w.title || w.detail || w.text || "").trim();
        if (m) msgs.push(m);
      }
    };
    if (Array.isArray(conflictWarn)) conflictWarn.forEach(pushItem);
    else pushItem(conflictWarn);
    if (!msgs.length) return "";
    return msgs.slice(0, 2).map((m) => `<div class="ios-v16-conflict-badge" role="note">⚠️ ${escH(m)}</div>`).join("");
  }

  function renderNavBenchmarkCardHtml(d) {
    if (!d || typeof d !== "object") return "";
    const perf = (d.performance && typeof d.performance === "object") ? d.performance : {};
    const acct = (d.account && typeof d.account === "object") ? d.account : {};
    const rawNav = Array.isArray(d.daily_nav_series) ? d.daily_nav_series
      : (Array.isArray(perf.daily_nav_series) ? perf.daily_nav_series
      : (Array.isArray(acct.daily_nav_series) ? acct.daily_nav_series
      : (Array.isArray(d.nav_curve) ? d.nav_curve
      : (Array.isArray(d.equity_curve) ? d.equity_curve
      : (Array.isArray(perf.nav_curve) ? perf.nav_curve
      : (Array.isArray(perf.equity_curve) ? perf.equity_curve
      : (Array.isArray(acct.nav_curve) ? acct.nav_curve
      : (Array.isArray(acct.equity_curve) ? acct.equity_curve : []))))))));
    const rawBench = Array.isArray(d.benchmark_curve) ? d.benchmark_curve
      : (Array.isArray(perf.benchmark_curve) ? perf.benchmark_curve
      : (Array.isArray(acct.benchmark_curve) ? acct.benchmark_curve : []));
    const hasHs300 = rawNav.some((x) => x && (x.bench_hs300_pct != null || x.bench_hs300 != null));
    const hasCyb = rawNav.some((x) => x && (x.bench_cyb_pct != null || x.bench_cyb != null));
    const benchName = String(d.benchmark_name || perf.benchmark_name || acct.benchmark_name || (!hasHs300 && hasCyb ? "创业板指" : "沪深300"));

    const toSeries = (arr, isBench) => {
      const pts = [];
      let baseVal = null;
      for (const it of arr) {
        if (!it || typeof it !== "object") continue;
        const dt = String(it.date || it.d || it.t || "").slice(0, 10);
        let pct = null;
        if (isBench) {
          if (it.bench_hs300_pct != null && Number.isFinite(Number(it.bench_hs300_pct))) pct = Number(it.bench_hs300_pct);
          else if (it.bench_cyb_pct != null && Number.isFinite(Number(it.bench_cyb_pct))) pct = Number(it.bench_cyb_pct);
          else if (it.bench_return_pct != null && Number.isFinite(Number(it.bench_return_pct))) pct = Number(it.bench_return_pct);
          else if (it.benchmark_pct != null && Number.isFinite(Number(it.benchmark_pct))) pct = Number(it.benchmark_pct);
          else if (it.return_pct != null && Number.isFinite(Number(it.return_pct))) pct = Number(it.return_pct);
          else {
            const v = Number(it.bench_hs300 != null ? it.bench_hs300 : (it.bench_cyb != null ? it.bench_cyb : (it.nav != null ? it.nav : (it.benchmark_nav != null ? it.benchmark_nav : (it.bench_nav != null ? it.bench_nav : (it.benchmark != null ? it.benchmark : (it.bench != null ? it.bench : it.value)))))));
            if (Number.isFinite(v) && v > 0) {
              if (baseVal == null) baseVal = v;
              pct = ((v / baseVal) - 1) * 100;
            }
          }
        } else {
          if (it.nav_pct != null && Number.isFinite(Number(it.nav_pct))) pct = Number(it.nav_pct);
          else if (it.return_pct != null && Number.isFinite(Number(it.return_pct))) pct = Number(it.return_pct);
          else if (it.ret_pct != null && Number.isFinite(Number(it.ret_pct))) pct = Number(it.ret_pct);
          else {
            const v = Number(it.nav != null ? it.nav : (it.equity != null ? it.equity : (it.total_equity != null ? it.total_equity : it.value)));
            if (Number.isFinite(v) && v > 0) {
              if (baseVal == null) baseVal = v;
              pct = ((v / baseVal) - 1) * 100;
            }
          }
        }
        if (pct != null && Number.isFinite(pct)) pts.push({ date: dt, pct });
      }
      return pts;
    };

    const navPts = toSeries(rawNav, false);
    let benchPts = rawBench.length ? toSeries(rawBench, true) : [];
    if (!benchPts.length && rawNav.length) {
      const embedded = rawNav.filter((x) => x && (x.bench_hs300_pct != null || x.bench_cyb_pct != null || x.bench_hs300 != null || x.bench_cyb != null || x.bench_nav != null || x.benchmark_nav != null || x.benchmark != null || x.bench != null || x.bench_return_pct != null || x.benchmark_pct != null));
      if (embedded.length >= 2) benchPts = toSeries(embedded, true);
    }

    if (navPts.length < 2) {
      return `
        <div class="gcard ios-v15-card ios-v16-nav-card">
          <div class="ios-v15-card-hd">
            <span class="ios-v15-card-title">净值与基准对比</span>
            <span class="ios-v15-muted">${escH(benchName)}</span>
          </div>
          <div class="ios-v15-muted">暂无足够净值序列，持仓满 2 个交易日后将自动绘制组合净值与 ${escH(benchName)} 对比曲线。</div>
        </div>
      `;
    }

    const W = 320, H = 112, padX = 8, padY = 10;
    const allPcts = navPts.map((x) => x.pct).concat(benchPts.map((x) => x.pct)).concat([0]);
    let minV = Math.min(...allPcts);
    let maxV = Math.max(...allPcts);
    if (Math.abs(maxV - minV) < 0.5) { minV -= 1; maxV += 1; }
    const span = maxV - minV;
    const toX = (idx, len) => padX + (len <= 1 ? 0 : (idx / (len - 1)) * (W - padX * 2));
    const toY = (val) => padY + ((maxV - val) / span) * (H - padY * 2);

    const navCoords = navPts.map((pt, i) => `${toX(i, navPts.length).toFixed(1)},${toY(pt.pct).toFixed(1)}`);
    const benchCoords = benchPts.length >= 2
      ? benchPts.map((pt, i) => `${toX(i, benchPts.length).toFixed(1)},${toY(pt.pct).toFixed(1)}`)
      : [];
    const zeroY = toY(0).toFixed(1);
    const firstX = toX(0, navPts.length).toFixed(1);
    const lastX = toX(navPts.length - 1, navPts.length).toFixed(1);
    const areaPoly = `${firstX},${(H - padY).toFixed(1)} ${navCoords.join(" ")} ${lastX},${(H - padY).toFixed(1)}`;

    const lastNav = navPts[navPts.length - 1].pct;
    const lastBench = benchPts.length ? benchPts[benchPts.length - 1].pct : null;
    const alpha = lastBench != null ? (lastNav - lastBench) : null;
    const alphaCls = alpha != null ? (alpha > 0 ? "up" : (alpha < 0 ? "down" : "")) : "";
    const startDt = navPts[0].date || "";
    const endDt = navPts[navPts.length - 1].date || "";

    return `
      <div class="gcard ios-v15-card ios-v16-nav-card">
        <div class="ios-v15-card-hd">
          <span class="ios-v15-card-title">净值与基准对比</span>
          ${alpha != null
            ? `<span class="ios-v16-alpha-pill ${alphaCls}">超额 ${escH(fmtPct(alpha))}</span>`
            : `<span class="ios-v16-alpha-pill ${lastNav > 0 ? "up" : (lastNav < 0 ? "down" : "")}">组合 ${escH(fmtPct(lastNav))}</span>`}
        </div>
        <div class="ios-v16-nav-wrap">
          <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="ios-v16-nav-svg" role="img" aria-label="持仓净值与基准对比曲线">
            <defs>
              <linearGradient id="iosV16NavGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--hz-accent, var(--accent, #6CA6DF))" stop-opacity="0.26" />
                <stop offset="100%" stop-color="var(--hz-accent, var(--accent, #6CA6DF))" stop-opacity="0.01" />
              </linearGradient>
            </defs>
            <line x1="${padX}" y1="${zeroY}" x2="${W - padX}" y2="${zeroY}" stroke="var(--border-subtle, rgba(148,163,184,0.35))" stroke-width="1" stroke-dasharray="3 3" vector-effect="non-scaling-stroke" />
            <polygon points="${areaPoly}" fill="url(#iosV16NavGrad)" />
            ${benchCoords.length ? `<polyline points="${benchCoords.join(" ")}" fill="none" stroke="var(--text-secondary, #94a3b8)" stroke-width="1.5" stroke-dasharray="4 3" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />` : ""}
            <polyline points="${navCoords.join(" ")}" fill="none" stroke="var(--hz-accent, var(--accent, #6CA6DF))" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
          </svg>
          <div class="ios-v16-nav-meta">
            <div class="ios-v16-nav-legend">
              <span class="ios-v16-leg-item"><span class="ios-v16-leg-swatch is-nav"></span>组合 ${escH(fmtPct(lastNav))}</span>
              ${lastBench != null ? `<span class="ios-v16-leg-item"><span class="ios-v16-leg-swatch is-bench"></span>${escH(benchName)} ${escH(fmtPct(lastBench))}</span>` : ""}
            </div>
            ${(startDt || endDt) ? `<span>${escH(startDt)}${startDt && endDt ? " ~ " : ""}${escH(endDt)}</span>` : ""}
          </div>
        </div>
      </div>
    `;
  }

  function renderAttributionCardHtml(d) {
    if (!d || typeof d !== "object") return "";
    const diagObj = (d.portfolio_diagnostics && typeof d.portfolio_diagnostics === "object") ? d.portfolio_diagnostics : {};
    const attrObj = (d.attribution && typeof d.attribution === "object") ? d.attribution : {};
    const riskObj = (d.risk && typeof d.risk === "object") ? d.risk : {};
    const corrObj = (d.correlation && typeof d.correlation === "object") ? d.correlation : {};

    let rawInds = (Array.isArray(diagObj.sector_breakdown) && diagObj.sector_breakdown.length ? diagObj.sector_breakdown : null)
      || attrObj.industries || attrObj.sectors || d.sector_attribution || d.industry_attribution || d.sector_weights || d.industry_weights || null;
    let items = [];
    if (Array.isArray(rawInds)) {
      items = rawInds.filter((x) => x && typeof x === "object").map((x) => ({
        name: String(x.name || x.industry || x.sector || x.label || "未分类"),
        weight: Number(x.weight_pct != null ? x.weight_pct : (x.pct != null ? x.pct : x.weight)),
        pnlPct: x.pnl_pct != null ? Number(x.pnl_pct) : (x.contribution_pct != null ? Number(x.contribution_pct) : null),
      })).filter((x) => Number.isFinite(x.weight) && x.weight > 0);
    } else if (rawInds && typeof rawInds === "object") {
      items = Object.entries(rawInds).map(([k, v]) => ({
        name: String(k || "未分类"),
        weight: Number(typeof v === "object" && v ? (v.weight_pct != null ? v.weight_pct : (v.pct != null ? v.pct : v.weight)) : v),
        pnlPct: typeof v === "object" && v && v.pnl_pct != null ? Number(v.pnl_pct) : null,
      })).filter((x) => Number.isFinite(x.weight) && x.weight > 0);
    }

    // Auto-normalize 0..1 ratios to 0..100%
    if (items.length) {
      const sumW = items.reduce((acc, x) => acc + x.weight, 0);
      if (sumW > 0 && sumW <= 1.05 && items.every((x) => x.weight <= 1.0)) {
        items.forEach((x) => { x.weight = x.weight * 100; });
      }
    } else if (Array.isArray(d.positions) && d.positions.length) {
      const byInd = new Map();
      let totalMv = 0;
      d.positions.forEach((h) => {
        if (!h || typeof h !== "object") return;
        const ind = String(h.industry || h.sector || h.theme || "").trim();
        if (!ind) return;
        const mv = Number(h.market_value != null ? h.market_value : (num(h.shares, 0) * num(h.price != null ? h.price : h.live_price, 0)));
        if (Number.isFinite(mv) && mv > 0) {
          totalMv += mv;
          byInd.set(ind, (byInd.get(ind) || 0) + mv);
        }
      });
      if (totalMv > 0) {
        byInd.forEach((mv, name) => {
          items.push({ name, weight: (mv / totalMv) * 100, pnlPct: null });
        });
      }
    }

    items.sort((a, b) => b.weight - a.weight);
    const topInds = items.slice(0, 5);

    const rawPairs = (Array.isArray(diagObj.high_corr_pairs) && diagObj.high_corr_pairs.length ? diagObj.high_corr_pairs : null)
      || d.high_corr_pairs || attrObj.high_corr_pairs || corrObj.high_corr_pairs || riskObj.high_corr_pairs || [];
    const corrPairs = (Array.isArray(rawPairs) ? rawPairs : []).map((p) => {
      if (Array.isArray(p) && p.length >= 2) {
        return { a: String(p[0] || ""), b: String(p[1] || ""), corr: Number(p[2]) };
      }
      if (p && typeof p === "object") {
        const pairArr = Array.isArray(p.pair) ? p.pair : null;
        const a = String(p.name_a || p.a || (pairArr && pairArr[0]) || p.secid_a || p.left || "").trim();
        const b = String(p.name_b || p.b || (pairArr && pairArr[1]) || p.secid_b || p.right || "").trim();
        const corr = Number(p.corr != null ? p.corr : (p.correlation != null ? p.correlation : p.r));
        return { a, b, corr };
      }
      return null;
    }).filter((x) => x && x.a && x.b);

    if (!topInds.length && !corrPairs.length) return "";

    const hasOverweight = Boolean(diagObj.concentration_warn) || topInds.some((x) => x.weight > 40);
    const barsHtml = topInds.length
      ? `<div class="ios-v16-attr-list">
          ${topInds.map((it) => {
            const over = it.weight > 40;
            const wPct = Math.max(2, Math.min(100, it.weight));
            const contribTxt = it.pnlPct != null && Number.isFinite(it.pnlPct) ? ` · ${fmtPct(it.pnlPct)}` : "";
            return `
              <div class="ios-v16-attr-row ${over ? "is-overweight" : ""}">
                <div class="ios-v16-attr-hd">
                  <span class="ios-v16-attr-name">${escH(it.name)}</span>
                  <span class="ios-v16-attr-val">
                    ${over ? '<span class="ios-v16-overweight-tag">集中警示 &gt;40%</span>' : ""}
                    <span>${it.weight.toFixed(1)}%${escH(contribTxt)}</span>
                  </span>
                </div>
                <div class="ios-v16-attr-track">
                  <div class="ios-v16-attr-fill" style="width:${wPct.toFixed(1)}%"></div>
                </div>
              </div>
            `;
          }).join("")}
        </div>`
      : "";

    const corrHtml = corrPairs.length
      ? `<div class="ios-v16-corr-box">
          <div class="ios-v16-corr-title">⚠️ 高相关性持仓提醒（${corrPairs.length} 组）${termQ("相关度")}</div>
          ${corrPairs.slice(0, 5).map((cp) => `
            <div class="ios-v16-corr-row">
              <span class="ios-v16-corr-pair">${escH(cp.a)} ↔ ${escH(cp.b)}</span>
              ${Number.isFinite(cp.corr) ? `<span class="ios-v16-corr-badge">r=${cp.corr.toFixed(2)}</span>` : '<span class="ios-v16-corr-badge">高相关</span>'}
            </div>
          `).join("")}
        </div>`
      : "";

    return `
      <div class="gcard ios-v15-card ios-v16-attr-card">
        <div class="ios-v15-card-hd">
          <span class="ios-v15-card-title">行业归因与相关性${termQ("相关度")}</span>
          ${hasOverweight
            ? '<span class="ios-v16-overweight-tag">单行业超40%</span>'
            : `<span class="ios-v15-muted">Top ${topInds.length || corrPairs.length}</span>`}
        </div>
        ${barsHtml}
        ${corrHtml}
      </div>
    `;
  }

  function updateAlertBadgeInPlace() {
    if (typeof document === "undefined") return;
    const cnt = Math.max(0, Number(V15.unreadAlertCount || 0));
    document.querySelectorAll("[data-v16-alert-dot]").forEach((el) => {
      el.textContent = cnt > 99 ? "99+" : (cnt > 0 ? String(cnt) : "");
      el.classList.toggle("is-on", cnt > 0);
    });
  }

  async function fetchAlertRules() {
    const api = getApi();
    if (!api) return V15.alertRules;
    try {
      const res = await api("/api/alerts/rules");
      const list = Array.isArray(res)
        ? res
        : (res && Array.isArray(res.rules) ? res.rules : (res && Array.isArray(res.items) ? res.items : (res && Array.isArray(res.data) ? res.data : [])));
      V15.alertRules = list.filter((x) => x && typeof x === "object");
      V15.alertsLoaded = true;
      window.HaoziPlainUx?.syncQuickAlertRules?.(V15.alertRules);
    } catch (_) {}
    return V15.alertRules;
  }

  function evaluateAlertRulesAgainstQuotes(quoteMap) {
    if (!Array.isArray(V15.alertRules) || !V15.alertRules.length) return;
    if (!quoteMap || typeof quoteMap !== "object") return;
    const now = Date.now();
    const posBySid = new Map();
    if (V15.portfolioData && Array.isArray(V15.portfolioData.positions)) {
      V15.portfolioData.positions.forEach((p) => { if (p && p.secid) posBySid.set(canonSecid(p.secid, p.name), p); });
    }
    const fired = [];
    for (const r of V15.alertRules) {
      if (!r || r.enabled === false) continue;
      const sid = canonSecid(r.secid || r.code);
      if (!sid) continue;
      const q = quoteMap[sid] || getQuote(sid);
      if (!q || !(Number(q.price) > 0)) continue;
      const condKey = r.condition || r.rule_type || r.type;
      const rid = String(r.id || `${sid}:${condKey}:${r.threshold}`);
      if (now - (V15._alertLastTriggerAt[rid] || 0) < 60000) continue;

      const meta = getAlertTypeMeta(condKey);
      const rawThr = r.threshold !== undefined ? r.threshold : r.value;
      if (rawThr === null || rawThr === undefined || rawThr === "" || typeof rawThr === "boolean") continue;
      const thr = Number(rawThr);
      if (!Number.isFinite(thr)) continue;
      if ((meta.id === "price_above" || meta.id === "price_below") && !(thr > 0)) continue;
      const px = Number(q.price);
      const rawChg = (q.change_pct !== undefined && q.change_pct !== null && q.change_pct !== "") ? q.change_pct : q.pct_chg;
      const chgPct = (rawChg !== null && rawChg !== undefined && rawChg !== "" && typeof rawChg !== "boolean" && Number.isFinite(Number(rawChg))) ? Number(rawChg) : NaN;
      const pos = posBySid.get(sid);
      let hit = false;
      let detail = "";
      if (meta.id === "price_above" && px >= thr) {
        hit = true; detail = `现价 ${fmtPx(px, sid)} ≥ ${thr}`;
      } else if (meta.id === "price_below" && px <= thr) {
        hit = true; detail = `现价 ${fmtPx(px, sid)} ≤ ${thr}`;
      } else if (meta.id === "ma20_pullback" || meta.id === "ma60_pullback") {
        const maKey = meta.id === "ma20_pullback" ? "ma20" : "ma60";
        const maVal = Number(q[maKey] != null ? q[maKey] : (pos && pos[maKey]));
        const tolPct = thr > 0 ? thr : 1.5;
        if (Number.isFinite(maVal) && maVal > 0) {
          const diffPct = Math.abs((px - maVal) / maVal) * 100;
          if (diffPct <= tolPct) {
            hit = true;
            detail = `现价 ${fmtPx(px, sid)} 回踩 ${maKey.toUpperCase()}（偏离 ${diffPct.toFixed(2)}% ≤ ${tolPct}%）`;
          }
        }
      } else if (meta.id === "pct_change_above" && Number.isFinite(chgPct) && chgPct >= thr) {
        hit = true; detail = `涨幅 ${chgPct.toFixed(2)}% ≥ ${thr}%`;
      } else if (meta.id === "intraday_drop" && Number.isFinite(chgPct) && chgPct <= -Math.abs(thr)) {
        hit = true; detail = `跌幅 ${chgPct.toFixed(2)}% ≤ -${Math.abs(thr)}%`;
      } else if (meta.id === "vol_surge") {
        const vr = Number(q.volume_ratio != null ? q.volume_ratio : q.vol_ratio);
        const th = thr > 0 ? thr : 2.5;
        if (Number.isFinite(vr) && vr >= th) { hit = true; detail = `量比 ${vr.toFixed(2)} ≥ ${th}`; }
      }
      if (hit) {
        V15._alertLastTriggerAt[rid] = now;
        fired.push({
          id: rid,
          secid: sid,
          name: String(r.name || q.name || sid),
          rule_type: meta.id,
          label: meta.label,
          threshold: thr,
          detail,
          ts: now,
        });
      }
    }
    if (fired.length && window.HaoziEventBus && typeof window.HaoziEventBus.emit === "function") {
      window.HaoziEventBus.emit("alerts:triggered", { alerts: fired, count: fired.length, ts: now });
    }
  }

  function renderAlertsListHtml(rules) {
    if (!Array.isArray(rules) || !rules.length) {
      return `<div class="ios-v17-empty-box">
        <div class="ios-v15-muted">暂无条件预警规则，可在下方快速添加 6 类盘中预警。</div>
        <div class="ios-v17-empty-btns">
          <button type="button" class="ios-btn sm primary" id="v17AlertEmptyCta">⚡ 一键填入常用预警</button>
        </div>
      </div>`;
    }
    return rules.map((r) => {
      const id = String(r.id != null ? r.id : "");
      const sid = String(r.secid || r.code || "");
      const nm = String(r.name || sid || "未命名");
      const ruleKind = String(r.condition || r.rule_type || r.type || "");
      const meta = getAlertTypeMeta(ruleKind);
      const rawThr = r.threshold != null ? r.threshold : (r.value != null ? r.value : "");
      const thr = (ruleKind === "intraday_drop" && rawThr !== "" && Number.isFinite(Number(rawThr)))
        ? Math.abs(Number(rawThr))
        : rawThr;
      const enabled = r.enabled !== false;
      const note = String(r.note || "").trim();
      return `
        <div class="ios-v16-alert-item ${enabled ? "" : "is-off"}" data-v16-rule-id="${escH(id)}">
          <div class="ios-v16-alert-info">
            <div class="ios-v15-act-top">
              <span class="ios-v15-name">${escH(nm)}</span>
              <span class="ios-v15-code">${escH(sid.replace(/^[01]\./, ""))}</span>
            </div>
            <div class="ios-v15-muted">${escH(meta.label)} ${escH(meta.op)}${escH(String(thr))}${escH(meta.unit)}${note ? " · " + escH(note) : ""}</div>
          </div>
          <div class="ios-v16-alert-acts">
            <button type="button" class="ios-btn sm" data-v16-alert-toggle="${escH(id)}" data-v16-next-enabled="${enabled ? "0" : "1"}">${enabled ? "暂停" : "启用"}</button>
            <button type="button" class="ios-btn sm" data-v16-alert-del="${escH(id)}">删除</button>
          </div>
        </div>
      `;
    }).join("");
  }

  function renderTriggeredBannerHtml() {
    if (!V15.triggeredAlerts.length) return "";
    const latest = V15.triggeredAlerts.slice(0, 3);
    return `
      <div class="ios-v16-alert-banner" id="v16TriggeredBanner">
        <div class="ios-v15-card-hd" style="margin-bottom:4px;">
          <strong>🔔 最近触发（${V15.triggeredAlerts.length}）</strong>
          <button type="button" class="ios-v15-linkbtn" id="v16ClearTriggeredBtn">清空</button>
        </div>
        ${latest.map((a) => `<div>• <b>${escH(a.name || a.secid || "")}</b> ${escH(a.label || "")} ${escH(a.detail || a.message || "")}</div>`).join("")}
      </div>
    `;
  }

  async function openAlertsDrawer() {
    const openSheet = window.__haoziOpenSheet;
    const closeSheet = window.__haoziCloseSheet;
    if (typeof openSheet !== "function") return;
    ensureV16Styles();
    V15.unreadAlertCount = 0;
    V15.alertsDrawerOpen = true;
    updateAlertBadgeInPlace();

    let defaultSecid = "";
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      if (st && st.secid) defaultSecid = String(st.secid);
    } catch (_) {}

    const typeOptsHtml = ALERT_RULE_TYPES.map((t) => `<option value="${escH(t.id)}">${escH(t.label)}（${escH(t.op)}阈值${escH(t.unit)}）</option>`).join("");
    const bodyHtml = `
      <div class="ios-v15-sheet" id="v16AlertsDrawerRoot">
        <div id="v16AlertsTriggeredSlot">${renderTriggeredBannerHtml()}</div>
        <div class="ios-v16-alert-list" id="v16AlertsListSlot">
          <div class="ios-v15-muted">正在加载条件预警规则...</div>
        </div>
        <div class="ios-v15-form" style="padding-top:8px;border-top:0.5px solid var(--border-subtle);">
          <div class="ios-v15-row2">
            <label class="ios-v15-field">
              <span>标的代码</span>
              <input type="text" id="v16AlSecid" value="${escH(defaultSecid)}" placeholder="如 600519 / 1.510300">
            </label>
            <label class="ios-v15-field">
              <span>预警类型（7 类）</span>
              <select id="v16AlType" class="ios-v16-select">${typeOptsHtml}</select>
            </label>
          </div>
          <div class="ios-v16-price-anchor" id="v16AlPriceAnchor">
            <span class="ios-v16-anchor-px mono" id="v16AlLivePxText">当前现价 --</span>
            <div class="ios-v16-anchor-chips">
              <button type="button" class="ios-btn sm" data-al-pct="3">+3%</button>
              <button type="button" class="ios-btn sm" data-al-pct="5">+5%</button>
              <button type="button" class="ios-btn sm" data-al-pct="-5">-5%</button>
            </div>
          </div>
          <div class="ios-v15-row2">
            <label class="ios-v15-field">
              <span>触发阈值</span>
              <input type="number" inputmode="decimal" step="any" id="v16AlThreshold" placeholder="如 15.80">
            </label>
            <label class="ios-v15-field">
              <span>备注（选填）</span>
              <input type="text" id="v16AlNote" placeholder="如 突破前高提醒">
            </label>
          </div>
          <div class="ios-v15-sheet-acts">
            <button type="button" class="ios-btn" id="v16AlCloseBtn">关闭</button>
            <button type="button" class="ios-btn primary" id="v16AlAddBtn">+ 添加预警</button>
          </div>
        </div>
      </div>
    `;

    const refreshListDom = async () => {
      const slot = document.getElementById("v16AlertsListSlot");
      if (!slot) return;
      const rules = await fetchAlertRules();
      slot.innerHTML = renderAlertsListHtml(rules);
    };

    const bindDrawer = () => {
      const root = document.getElementById("v16AlertsDrawerRoot");
      const closeBtn = document.getElementById("v16AlCloseBtn");
      const addBtn = document.getElementById("v16AlAddBtn");
      const typeSel = document.getElementById("v16AlType");
      const thrIn = document.getElementById("v16AlThreshold");

      const secAlIn = document.getElementById("v16AlSecid");
      const livePxEl = document.getElementById("v16AlLivePxText");
      const getAlLivePrice = () => {
        const sid = normSecid((secAlIn && secAlIn.value) || defaultSecid || "");
        if (!sid) return null;
        const q = getQuote(sid);
        const px = q ? Number(q.price) : NaN;
        if (Number.isFinite(px) && px > 0) return { sid, px };
        try {
          const ctx = window.__haoziIosRangeCtx;
          const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
          const aPx = st && st.analysis && st.analysis.quote ? Number(st.analysis.quote.price) : NaN;
          if (st && normSecid(st.secid) === sid && Number.isFinite(aPx) && aPx > 0) return { sid, px: aPx };
        } catch (_) {}
        return null;
      };
      const fmtAnchorPx = (px, sid) => {
        if (!Number.isFinite(px) || px <= 0) return "--";
        if (/^crypto\./i.test(sid)) return px < 0.01 ? px.toFixed(6) : (px < 1 ? px.toFixed(4) : (px < 1000 ? px.toFixed(3) : px.toFixed(2)));
        return /^(1\.5|0\.15|0\.16)/.test(sid) ? px.toFixed(3) : px.toFixed(2);
      };
      const curSymOf = (sid) => {
        if (/^(crypto\.|105\.|106\.|107\.)/i.test(sid)) return "$";
        if (/^(116\.|124\.)/.test(sid)) return "HK$";
        return "¥";
      };
      const syncAlPriceAnchor = () => {
        if (!livePxEl) return;
        const hit = getAlLivePrice();
        livePxEl.textContent = hit ? `当前现价 ${curSymOf(hit.sid)}${fmtAnchorPx(hit.px, hit.sid)}` : "当前现价 --（输入代码后可按现价快填）";
      };
      syncAlPriceAnchor();
      if (secAlIn) secAlIn.addEventListener("input", syncAlPriceAnchor);
      if (root) {
        root.querySelectorAll("[data-al-pct]").forEach((btn) => {
          btn.onclick = () => {
            const hit = getAlLivePrice();
            if (!hit) { toast("未获取到该标的现价，请手动输入阈值"); return; }
            const pct = Number(btn.getAttribute("data-al-pct") || 0);
            const target = hit.px * (1 + pct / 100);
            if (thrIn) thrIn.value = fmtAnchorPx(target, hit.sid);
            if (typeSel) {
              typeSel.value = pct >= 0 ? "price_above" : "price_below";
              const m = getAlertTypeMeta(typeSel.value);
              if (thrIn) thrIn.placeholder = m.placeholder || "输入阈值";
            }
            try { if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("selection"); } catch (_) {}
          };
        });
      }
      if (typeSel && thrIn) {
        typeSel.onchange = () => {
          const m = getAlertTypeMeta(typeSel.value);
          thrIn.placeholder = m.placeholder || "输入阈值";
        };
      }
      if (closeBtn) {
        closeBtn.onclick = () => {
          V15.alertsDrawerOpen = false;
          if (typeof closeSheet === "function") closeSheet();
        };
      }
      if (addBtn) {
        addBtn.onclick = async () => {
          if (addBtn.disabled) return;
          const api = getApi();
          if (!api) { toast("数据服务尚未就绪"); return; }
          const rawCode = String((document.getElementById("v16AlSecid") || {}).value || "").trim();
          const secid = normSecid(rawCode);
          const rule_type = String((document.getElementById("v16AlType") || {}).value || "price_above");
          const rawThreshold = Number((document.getElementById("v16AlThreshold") || {}).value);
          const threshold = (rule_type === "intraday_drop" && Number.isFinite(rawThreshold)) ? Math.abs(rawThreshold) : rawThreshold;
          const note = String((document.getElementById("v16AlNote") || {}).value || "").trim();
          if (!secid) { toast("请输入标的代码"); return; }
          if (!Number.isFinite(threshold) || threshold <= 0) { toast("请输入有效的非零阈值"); return; }
          const q = getQuote(secid);
          const name = (q && q.name) ? q.name : rawCode;
          addBtn.disabled = true;
          addBtn.textContent = "添加中...";
          try {
            const res = await api("/api/alerts/rules", {
              method: "POST",
              body: JSON.stringify({ action: "add", secid, name, condition: rule_type, rule_type, type: rule_type, threshold, enabled: true, note }),
            });
            if (res && res.ok !== false) {
              toast("已添加条件预警规则");
              if (thrIn) thrIn.value = "";
              const noteEl = document.getElementById("v16AlNote");
              if (noteEl) noteEl.value = "";
              await refreshListDom();
            } else {
              toast((res && res.error) || "添加预警失败");
            }
          } catch (e) {
            toast("添加预警失败：" + String((e && e.message) || e));
          } finally {
            addBtn.disabled = false;
            addBtn.textContent = "+ 添加预警";
          }
        };
      }
      if (root) {
        root.addEventListener("click", async (ev) => {
          const emptyCta = ev.target && ev.target.closest ? ev.target.closest("#v17AlertEmptyCta") : null;
          if (emptyCta) {
            const secEl = document.getElementById("v16AlSecid");
            const noteEl = document.getElementById("v16AlNote");
            const firstPos = V15.portfolioData && Array.isArray(V15.portfolioData.positions) && V15.portfolioData.positions[0];
            if (secEl && !String(secEl.value || "").trim()) {
              secEl.value = (firstPos && (firstPos.secid || firstPos.code)) ? String(firstPos.secid || firstPos.code) : "1.510300";
              syncAlPriceAnchor();
            }
            if (typeSel) {
              typeSel.value = "price_above";
              const m = getAlertTypeMeta("price_above");
              if (thrIn) thrIn.placeholder = m.placeholder || "输入阈值";
            }
            if (noteEl && !String(noteEl.value || "").trim()) noteEl.value = "盘中关键位提醒";
            if (thrIn) { thrIn.focus(); thrIn.scrollIntoView({ behavior: "smooth", block: "center" }); }
            toast("已填入默认标的，输入阈值即可添加预警");
            return;
          }
          const clr = ev.target && ev.target.closest ? ev.target.closest("#v16ClearTriggeredBtn") : null;
          if (clr) {
            V15.triggeredAlerts = [];
            V15.unreadAlertCount = 0;
            updateAlertBadgeInPlace();
            const tSlot = document.getElementById("v16AlertsTriggeredSlot");
            if (tSlot) tSlot.innerHTML = "";
            return;
          }
          const tBtn = ev.target && ev.target.closest ? ev.target.closest("[data-v16-alert-toggle]") : null;
          if (tBtn) {
            const api = getApi();
            if (!api || tBtn.disabled) return;
            const id = tBtn.getAttribute("data-v16-alert-toggle");
            const nextEnabled = tBtn.getAttribute("data-v16-next-enabled") === "1";
            tBtn.disabled = true;
            try {
              const res = await api("/api/alerts/rules", {
                method: "POST",
                body: JSON.stringify({ action: "toggle", id, enabled: nextEnabled }),
              });
              if (res && res.ok !== false) {
                toast(nextEnabled ? "已启用该预警" : "已暂停该预警");
                await refreshListDom();
                try { window.HaoziEventBus?.emit?.("alerts:changed", { source: "drawer" }); } catch (_) {}
              } else {
                toast((res && res.error) || "操作失败");
              }
            } catch (e) {
              toast("操作失败：" + String((e && e.message) || e));
            } finally {
              tBtn.disabled = false;
            }
            return;
          }
          const dBtn = ev.target && ev.target.closest ? ev.target.closest("[data-v16-alert-del]") : null;
          if (dBtn) {
            const api = getApi();
            if (!api || dBtn.disabled) return;
            const id = dBtn.getAttribute("data-v16-alert-del");
            dBtn.disabled = true;
            try {
              const res = await api("/api/alerts/rules", {
                method: "POST",
                body: JSON.stringify({ action: "delete", id }),
              });
              if (res && res.ok !== false) {
                toast("已删除预警规则");
                await refreshListDom();
                try { window.HaoziEventBus?.emit?.("alerts:changed", { source: "drawer" }); } catch (_) {}
              } else {
                toast((res && res.error) || "删除失败");
              }
            } catch (e) {
              toast("删除失败：" + String((e && e.message) || e));
            } finally {
              dBtn.disabled = false;
            }
          }
        });
      }
      refreshListDom();
    };

    openSheet("条件预警管理", bodyHtml, {
      afterRender: bindDrawer,
      onCloseRollback: () => { V15.alertsDrawerOpen = false; },
    });
  }

  function bindEventBusListeners() {
    if (V15._busBound) return;
    const bus = window.HaoziEventBus;
    if (bus && typeof bus.on === "function" && !V15._wlBusBound) { V15._wlBusBound = true; bus.on("watchlist:changed", (ev) => { if (ev && (ev.action === "reorder" || ev.preserveData === true || ev.source === "ios_app_reorder")) return; try { V15.todayData = null; if (typeof runT0SnapshotTick === "function") runT0SnapshotTick(true).catch(() => {}); } catch (_) {} }); }
    if (!bus || typeof bus.on !== "function") return;
    V15._busBound = true;

    bus.on("portfolio:changed", (ev) => {
      if (ev && ev.source === "ios_v15_ui") return;
      V15.portfolioData = null;
      V15.todayData = null;
      const tab = getActiveTab();
      if (tab === "monitor" && V15.holdingsSub === "holdings") {
        RT._portfolioDirty = false;
        RT._todayDirty = true;
        fetchPortfolio(true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
      } else if (tab === "pool" && V15.todaySub === "today") {
        RT._todayDirty = false;
        RT._portfolioDirty = true;
        fetchToday(null, true, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
      } else {
        RT._todayDirty = true;
        RT._portfolioDirty = true;
      }
    });

    bus.on("alerts:changed", (ev) => {
      if (!ev || ev.source !== "drawer") fetchAlertRules().catch(() => {});
    });

    bus.on("quotes:updated", (detail) => {
      if (!detail || typeof detail !== "object") return;
      const origin = String(detail.origin || "");
      if (origin === "v15_t0" || origin === "v15_ingest") return;
      if (detail.quotes && typeof detail.quotes === "object") {
        patchQuotesInPlace(detail.quotes, detail.source || "bus", { skipGlobalUpsert: true });
        evaluateAlertRulesAgainstQuotes(detail.quotes);
      }
    });

    bus.on("alerts:triggered", (detail) => {
      const list = Array.isArray(detail)
        ? detail
        : (detail && Array.isArray(detail.alerts) ? detail.alerts : (detail && typeof detail === "object" ? [detail] : []));
      if (!list.length) return;
      list.forEach((a) => {
        if (!a || typeof a !== "object") return;
        V15.triggeredAlerts.unshift(a);
      });
      if (V15.triggeredAlerts.length > 20) V15.triggeredAlerts.length = 20;
      const isAlertsDrawerAlive = Boolean(V15.alertsDrawerOpen && document.getElementById("v16AlertsDrawerRoot"));
      if (!isAlertsDrawerAlive) {
        V15.alertsDrawerOpen = false;
        V15.unreadAlertCount += list.length;
        updateAlertBadgeInPlace();
      } else {
        const tSlot = document.getElementById("v16AlertsTriggeredSlot");
        if (tSlot) tSlot.innerHTML = renderTriggeredBannerHtml();
      }
      const first = list[0];
      const msg = first && (first.title || first.message || `${first.name || first.secid || "标的"} ${first.label || "预警"} ${first.detail || ""}`).trim();
      if (msg) toast("🔔 预警触发：" + msg);
    });
  }

  function v23CodeToSecid(code) {
    const c = String(code || "").trim();
    if (!c) return "";
    if (/^[01]\.\d{6}$/.test(c)) return c;
    if (/^\d{6}$/.test(c)) return (/^6/.test(c) ? "1." : "0.") + c;
    return normSecid(c);
  }

  function v23IsStarCode(code) {
    const c = String(code || "").replace(/^[01]\./, "");
    return /^68[89]/.test(c);
  }

  function v23Is20cmCode(code) {
    const c = String(code || "").replace(/^[01]\./, "");
    return /^(300|301|688|689)/.test(c);
  }

  function v23BoardLabel(code) {
    const c = String(code || "").replace(/^[01]\./, "");
    if (/^68[89]/.test(c)) return "科创板";
    if (/^30[01]/.test(c)) return "创业板";
    if (/^(8|4|92)/.test(c)) return "北交30cm";
    if (/^60/.test(c)) return "沪主板";
    if (/^00/.test(c)) return "深主板";
    return "A股";
  }


  /* ---------- v26.3 U1 双轨配置模式引擎（方案1 全仓国债泊车 / 方案2 75/25 稳健杠铃） ---------- */
  const HZ_ALLOC_KEY = "hz_u1_alloc_mode";
  const HZ_ALLOC_META = {
    cash_sweep: {
      id: "cash_sweep",
      shortTitle: "方案 1 · 进取国债泊车",
      sub: "全仓优选股票，空仓资金自动买十年国债",
      bench: "默认推荐 · 7年年化 29.6% · 回撤 -25.4%",
      eqScale: 1.0,
      permBondPct: 0.0,
      permGoldPct: 0.0,
    },
    barbell_75_25: {
      id: "barbell_75_25",
      shortTitle: "方案 2 · 稳健双轨杠铃",
      sub: "75% 股票进攻 + 25% 国债黄金常驻压舱",
      bench: "严控回撤 · 7年年化 27.0% · 回撤 -18.3%",
      eqScale: 0.75,
      permBondPct: 12.5,
      permGoldPct: 12.5,
    },
  };
  function hzNormAllocMode(v) {
    const s = String(v || "").trim().toLowerCase();
    return s === "barbell_75_25" ? "barbell_75_25" : "cash_sweep";
  }
  function hzGetAllocMode() {
    try { return hzNormAllocMode(typeof localStorage !== "undefined" ? localStorage.getItem(HZ_ALLOC_KEY) : "cash_sweep"); }
    catch (_) { return "cash_sweep"; }
  }
  function hzSetAllocMode(nextMode) {
    const m = hzNormAllocMode(nextMode);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(HZ_ALLOC_KEY, m);
        localStorage.setItem("hz_v2022_prefs_ts", String(Date.now()));
      }
    } catch (_) {}
    try {
      // v31.3.0 #34: Use canonical window.HaoziBackend.handleRequest(url, method, body)
      if (typeof window !== "undefined" && window.HaoziBackend && typeof window.HaoziBackend.handleRequest === "function") {
        window.HaoziBackend.handleRequest("/api/autopilot/config", "POST", { action: "update_settings", alloc_mode: m }).catch(() => {});
      }
    } catch (_) {}
    return m;
  }
  function hzScaleSharesForAlloc(rawShares, code, eqScale) {
    const sh = Math.abs(Number(rawShares || 0));
    if (!(sh > 0) || eqScale >= 0.999) return Math.round(sh);
    const pure = String(code || "").replace(/^[01]\./, "");
    const isFrac = /^(?:crypto|105|106|107)\./i.test(String(code || ""));
    if (isFrac) return Number((sh * eqScale).toFixed(4));
    const isStar = /^(688|689)\d{3}$/.test(pure);
    const step = isStar ? 1 : 100;
    const minLot = isStar ? 200 : 100;
    const scaled = isStar ? Math.floor(sh * eqScale) : Math.floor((sh * eqScale) / step) * step;
    return scaled >= minLot ? scaled : 0;
  }
  function hzComputeAllocPlan(totalEqRaw, rawTgtExp, rawCurExp, rawPostExp, allocMode) {
    const mode = hzNormAllocMode(allocMode);
    const meta = HZ_ALLOC_META[mode];
    const totalEq = Math.max(0, Number(totalEqRaw) || 0);
    const eqScale = meta.eqScale;
    const CASH_BUF = 3.0;
    const DEADBAND = 5.0;
    const effTgtEqPct = Math.max(0, Math.min(100 * eqScale, (Number(rawTgtExp) || 0) * eqScale));
    const effCurEqPct = Math.max(0, Math.min(100, Number(rawCurExp) || 0));
    const effPostEqPct = Math.max(0, Math.min(100 * eqScale, (Number(rawPostExp) || 0) * eqScale));
    const offensiveMaxPct = 100.0 * eqScale;
    const offensiveIdlePct = Math.max(0, offensiveMaxPct - effPostEqPct);
    const rawSweepPct = Math.max(0, offensiveIdlePct - CASH_BUF);
    const sweepActive = rawSweepPct >= DEADBAND;
    const sweepBondPct = sweepActive ? rawSweepPct : 0.0;
    const totalBondPct = meta.permBondPct + sweepBondPct;
    const totalGoldPct = meta.permGoldPct;
    const defTotalPct = totalBondPct + totalGoldPct;
    const cashBufPct = Math.max(0, 100.0 - effPostEqPct - defTotalPct);
    const _dqIos = (window.__hzLastDefQuotes && typeof window.__hzLastDefQuotes === "object") ? window.__hzLastDefQuotes : {};
    const liveBondPx = Number((window.HaoziQuoteHub?.get?.("1.511260")?.price || window.HaoziQuoteStore?.get?.("1.511260")?.price || _dqIos["511260"]) || 0);
    const liveGoldPx = Number((window.HaoziQuoteHub?.get?.("1.518880")?.price || window.HaoziQuoteStore?.get?.("1.518880")?.price || _dqIos["518880"]) || 0);
    const bondAmt = totalEq * (totalBondPct / 100);
    const goldAmt = totalEq * (totalGoldPct / 100);
    const bondShares = (liveBondPx > 0 && bondAmt > 0) ? Math.floor(bondAmt / (liveBondPx * 100)) * 100 : 0;
    const goldShares = (liveGoldPx > 0 && goldAmt > 0) ? Math.floor(goldAmt / (liveGoldPx * 100)) * 100 : 0;
    const etfs = [
      {
        secid: "1.511260",
        code: "511260",
        name: "十年国债ETF",
        tag: mode === "barbell_75_25" ? (sweepActive ? "永固12.5% + 泊车" : "永固压舱 12.5%") : (sweepActive ? "闲置泊车 · T+0" : "满仓免泊"),
        pct: totalBondPct,
        amount: bondAmt,
        price: liveBondPx,
        shares: bondShares,
        active: totalBondPct >= 1.0,
        tone: "bond",
        note: sweepActive
          ? `进攻闲置 ${offensiveIdlePct.toFixed(0)}%（扣3%缓冲）自动泊车，T+0 随时切回股票`
          : (mode === "barbell_75_25" ? "永固压舱底仓，与A股进攻仓负相关（r=-0.14）" : "当前进攻仓接近满载（闲置<5%死区），无需泊车"),
      },
    ];
    if (mode === "barbell_75_25") {
      etfs.push({
        secid: "1.518880",
        code: "518880",
        name: "黄金ETF",
        tag: "永固压舱 12.5% · T+0",
        pct: totalGoldPct,
        amount: goldAmt,
        price: liveGoldPx,
        shares: goldShares,
        active: true,
        tone: "gold",
        note: "低相关抗通胀压舱石（占总资产12.5%），不随大盘宽度清仓",
      });
    }
    return {
      mode, meta, eqScale, totalEq,
      effTgtEqPct, effCurEqPct, effPostEqPct,
      offensiveIdlePct, sweepActive, sweepBondPct,
      totalBondPct, totalGoldPct, defTotalPct, cashBufPct,
      etfs,
    };
  }

  function v23Render3Lamps(sigFlags, sigCnt, compact) {
    const sf = (sigFlags && typeof sigFlags === "object") ? sigFlags : {};
    const hasFlags = ("d15" in sf) || ("s1" in sf);
    const d15On = Boolean(sf.d15);
    const s1On = Boolean(sf.s1);
    if (!hasFlags && Number.isFinite(Number(sigCnt))) {
      const cnt = Math.max(0, Math.min(2, Math.round(Number(sigCnt))));
      return `<span class="v23-trinity-pills ${compact ? "is-compact" : ""}"><span class="v23-lamp ${cnt > 0 ? "is-on" : "is-off"}">双核 ${cnt}/2</span></span>`;
    }
    return `
      <span class="v23-trinity-pills ${compact ? "is-compact" : ""}" aria-label="U1 双核策略信号">
        <span class="v23-lamp ${s1On ? "is-on" : "is-off"}">双核</span>
        <span class="v23-lamp ${d15On ? "is-on" : "is-off"}">磐石</span>
      </span>
    `;
  }

  function v23BuildMacroMeta(u1) {
    const md = (u1 && u1.macro_dashboard) || {};
    const b50 = Number(md.breadth50_pct);
    const bTier = !Number.isFinite(b50) ? "mid" : (b50 < 15 ? "bear" : (b50 < 35 ? "mid" : "bull"));
    const _iosTgtExp = Number.isFinite(Number(md.target_exposure_pct)) ? Math.round(Number(md.target_exposure_pct)) : (bTier === "bear" ? 0 : (bTier === "mid" ? 50 : 100));
    const bTierTxt = bTier === "bear" ? "防御0%" : (md.vol_throttle_active ? `波动降档${_iosTgtExp}%` : (bTier === "mid" ? `均衡${_iosTgtExp}%` : `进攻${_iosTgtExp}%`));
    const pvNum = (md.port_vol_20_pct != null && Number.isFinite(Number(md.port_vol_20_pct))) ? Number(md.port_vol_20_pct) : null;
    const pv20 = pvNum !== null ? `${pvNum.toFixed(1)}%` : "静默(<21日)";
    const pvPctBar = pvNum !== null ? Math.min(100, Math.max(6, Math.round((pvNum / 25) * 100))) : 0;
    const volThrottle = Boolean(md.vol_throttle_active);
    const curExp = Number.isFinite(Number(md.current_exposure_pct)) ? Number(md.current_exposure_pct).toFixed(1) : "0.0";
    const tgtExp = Number.isFinite(Number(md.target_exposure_pct)) ? Number(md.target_exposure_pct).toFixed(1) : "0.0";
    const postExp = Number.isFinite(Number(md.post_rebalance_exposure_pct)) ? Number(md.post_rebalance_exposure_pct).toFixed(1) : tgtExp;
    const uniCnt = Number((u1 && u1.universe_count) || 0);
    const warns = Array.isArray(u1 && u1.warnings) ? u1.warnings : [];
    const poolWarn = warns.length
      ? String(warns[0] || "")
      : ((u1 && u1.pool_advisor && u1.pool_advisor.tier_code === "starved" && u1.pool_advisor.message) ? String(u1.pool_advisor.message) : ((uniCnt > 0 && uniCnt < 500) ? `股票池后台补齐中（已就绪 ${uniCnt}/800 只），就绪 ≥ 500 只后覆盖更完整。` : ""));
    const _rp = String((u1 && u1.u1_profile) || md.profile || (typeof localStorage !== "undefined" ? localStorage.getItem("hz_u1_profile") : "") || "elite_4s").trim().toLowerCase();
    const u1Profile = "elite_4s";
    const maxSlots = Number.isFinite(Number(md.max_slots)) && Number(md.max_slots) > 0 ? Number(md.max_slots) : ((u1Profile === "elite_4s" || u1Profile === "wide_1500_strict") ? 4 : 6);
    const activeSlots = Number.isFinite(Number(md.active_slots)) ? Number(md.active_slots) : 0;
    const filterTotal = (Number(md.hard_excluded_count ?? (u1 && u1.hard_excluded_count) ?? 0) || 0) + (Number(md.dual_rejected_count ?? (u1 && u1.dual_rejected_count) ?? 0) || 0);
    return { md, b50, bTier, bTierTxt, pvNum, pv20, pvPctBar, volThrottle, curExp, tgtExp, postExp, uniCnt, poolWarn, u1Profile, maxSlots, activeSlots, filterTotal };
  }

  function v23FmtBarbellScore(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return "0.0";
    const s = n <= 2 ? n * 100 : n;
    return s.toFixed(1);
  }

  function v23SyncU1CtxMap(u1) {
    if (!u1) return;
    V15._u1CtxMap = {};
    const to = u1.today_orders || {};
    const sells = Array.isArray(to.sells) ? to.sells : [];
    const buys = Array.isArray(to.buys) ? to.buys : [];
    const holds = Array.isArray(to.holds) ? to.holds : [];
    const diagList = Array.isArray(u1.holdings_diagnosis) ? u1.holdings_diagnosis : [];
    const cands = Array.isArray(u1.ranked_candidates) ? u1.ranked_candidates : [];
    const buyByCode = {};
    buys.forEach((b) => { if (b && b.code) buyByCode[String(b.code).replace(/^[01]\./, "")] = b; });
    const regCtx = (item, act) => {
      if (!item || !item.code) return;
      const code6 = String(item.code).replace(/^[01]\./, "");
      const sid = v23CodeToSecid(code6);
      const bRec = buyByCode[code6] || null;
      const stopRefVal = Number(item.stop_ref) > 0 ? Number(item.stop_ref) : (bRec && Number(bRec.stop_ref) > 0 ? Number(bRec.stop_ref) : null);
      const sellType = String(item.sell_type || item.reason_code || "").toUpperCase();
      const isDeferred = Boolean(item.deferred || String(item.status || "").toUpperCase() === "DEFER_SELL" || sellType === "DEFER_SELL");
      const maxCorrVal = item.max_corr != null ? Number(item.max_corr) : (item.max_corr_with_book != null ? Number(item.max_corr_with_book) : null);
      const rec = {
        secid: sid, code: code6, name: String(item.name || code6),
        action: act,
        sell_type: sellType,
        status: String(item.status || ""),
        deferred: isDeferred,
        sig_cnt: item.sig_cnt != null ? item.sig_cnt : (bRec ? bRec.sig_cnt : null),
        sig_flags: item.sig_flags || (bRec && bRec.sig_flags) || null,
        stop_ref: stopRefVal,
        max_corr: Number.isFinite(maxCorrVal) ? maxCorrVal : null,
        max_corr_peer: item.max_corr_peer || "",
        reason: String(item.reason || (bRec && bRec.reason) || item.reject_reason || ""),
      };
      V15._u1CtxMap[sid] = rec;
      V15._u1CtxMap[code6] = rec;
    };
    sells.forEach((x) => {
      const sellType = String((x && (x.sell_type || x.reason_code)) || "").toUpperCase();
      const isDef = Boolean(x && (x.deferred || sellType === "DEFER_SELL" || String(x.status || "").toUpperCase() === "DEFER_SELL"));
      regCtx(x, isDef ? "DEFER_SELL" : (sellType === "MACRO_TRIM" ? "TRIM" : "SELL"));
    });
    buys.forEach((x) => regCtx(x, "BUY"));
    holds.forEach((x) => regCtx(x, "HOLD"));
    diagList.forEach((dg) => {
      if (!dg || !dg.code) return;
      const code6 = String(dg.code).replace(/^[01]\./, "");
      if (String(dg.status || "").toUpperCase() === "DEFER_SELL" || !V15._u1CtxMap[code6]) {
        const st = String(dg.status || "").toUpperCase();
        const act = st === "DEFER_SELL" ? "DEFER_SELL" : (st === "MACRO_TRIM" ? "TRIM" : (st === "SIGNAL_EXIT" ? "SELL" : "HOLD"));
        regCtx(dg, act);
      }
    });
    cands.slice(0, 30).forEach((x) => {
      const code6 = String((x && x.code) || "").replace(/^[01]\./, "");
      if (code6 && !V15._u1CtxMap[code6]) regCtx(x, x.selected ? "BUY" : "WATCH");
    });
  }

  function v23RenderTop5PreviewHtml(cands, totalCount, nearBreakouts) {
    const list = Array.isArray(cands) ? cands.slice(0, 5) : [];
    const nearList = Array.isArray(nearBreakouts) ? nearBreakouts.slice(0, 5) : [];
    if (!list.length && !nearList.length) return `<div class="gcard ios-v15-card hz-empty">双核精选与临近突破 · ${V15.todayData?._hzStage ? "等待更新" : "本轮暂无候选"}</div>`;
    const nearHtml = (() => {
      if (!nearList.length) return `<div class="hz-empty">临近突破 · ${V15.todayData?._hzStage ? "等待更新" : "暂无"}</div>`;
      return `
        <div class="gcard ios-v15-card v23-mob-top5">
          <div class="v23-mob-top5-hd">
            <span class="ios-v15-card-title">临近突破 Top ${nearList.length} 观察</span>
            <span class="v23-mob-top5-sub">站上50日线 · 距20日高点 ≤4.5%</span>
          </div>
          <div class="v23-mob-top5-list">
            ${nearList.map((nb, idx) => {
              const code6 = String((nb && nb.code) || "").replace(/^[01]\./, "");
              const sid = v23CodeToSecid(code6);
              const distP = Number(nb.dist_high20_pct || 0);
              return `
                <div class="v23-top5-row" role="button" tabindex="0" data-v15-open="${escH(sid)}">
                  <span class="v23-scr-rank">#${String(idx + 1).padStart(2, "0")}</span>
                  <span class="v23-top5-name">${escH(nb.name || code6)}</span>
                  <span class="v23-top5-code">${escH(code6)}</span>
                  <span class="v23-top5-score">趋势${Number(nb.bull_score_v2 || 0).toFixed(0)}</span>
                  <span class="v23-near-gap">${distP >= 0 ? `+${distP.toFixed(1)}%` : `${distP.toFixed(1)}%`}</span>
                </div>`;
            }).join("")}
          </div>

        </div>`;
    })();
    const tot = Math.max(list.length, Number(totalCount || list.length));
    return `
      <div class="gcard ios-v15-card v23-mob-top5">
        <div class="v23-mob-top5-hd">
          <span class="ios-v15-card-title">双核精选 · ${list.length ? "前 " + list.length + " 只" : (V15.todayData?._hzStage ? "等待更新" : "暂无")}</span>
          <span class="v23-mob-top5-sub">按综合趋势与风控评分排序</span>
        </div>
        <div class="v23-mob-top5-list">
          ${list.map((c, idx) => {
            const code6 = String((c && c.code) || "").replace(/^[01]\./, "");
            const sid = v23CodeToSecid(code6);
            const rk = String(Number(c.rank || (idx + 1))).padStart(2, "0");
            const selected = Boolean(c.selected);
            const rej = String(c.reject_reason || "");
            const stCls = selected ? "is-selected" : (rej ? "is-corr" : "is-full");
            const stTxt = selected ? "✓ 入选" : (rej.includes("相关") ? "相关拦截" : (rej.includes("行业") ? "行业上限" : "观察"));
            const alpha = Number(c.net_alpha_v2 != null ? c.net_alpha_v2 : c.barbell_score);
            return `
              <div class="v23-top5-row" role="button" tabindex="0" data-v15-open="${escH(sid)}">
                <span class="v23-scr-rank">#${rk}</span>
                <span class="v23-top5-name">${escH(c.name || code6)}</span>
                <span class="v23-top5-code">${escH(code6)}</span>
                ${v25PillHtml(v25ClassifyAlpha(alpha), Number.isFinite(alpha) ? alpha.toFixed(1) : "--")}
                <span class="v23-scr-status ${stCls}">${stTxt}</span>
              </div>`;
          }).join("")}
        </div>
        <button type="button" class="v23-mob-top5-cta" data-v23-go-screener="1">全部选股漏斗 →</button>
      </div>${nearHtml}`;
  }

  function v25ClassifyBull(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return { tone: "slate", tag: "--", full: "无数据", red: false, good: false };
    if (n >= 72) return { tone: "emerald", tag: "黄金", full: "黄金大牛胚 (≥72)", red: false, good: true };
    if (n >= 65) return { tone: "cobalt", tag: "优质", full: "优质强势区 (65–72)", red: false, good: true };
    if (n >= 58) return { tone: "sky", tag: "及格", full: "有效及格区 (58–65)", red: false, good: false };
    if (n >= 48) return { tone: "slate", tag: "噪音", full: "边缘噪音区 (48–58)", red: false, good: false };
    return { tone: "red", tag: "禁用", full: "劣质禁用区 (<48)", red: true, good: false };
  }
  function v25ClassifyFake(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return { tone: "slate", tag: "--", full: "无数据", red: false, good: false };
    if (n < 25) return { tone: "emerald", tag: "极安", full: "铁板真突破 (<25)", red: false, good: true };
    if (n < 32) return { tone: "cobalt", tag: "优良", full: "安全优良区 (25–32)", red: false, good: true };
    if (n <= 40) return { tone: "amber", tag: "警戒", full: "警戒容忍区 (32–40)", red: false, good: false };
    if (n < 58) return { tone: "orange", tag: "高危", full: "高危假突破 (40–58)", red: false, good: false };
    return { tone: "red", tag: "陷阱", full: "极端诱多陷阱 (≥58)", red: true, good: false };
  }
  function v25ClassifyRs60(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return { tone: "slate", tag: "--", full: "无数据", red: false, good: false };
    if (n >= 0 && n <= 20) return { tone: "emerald", tag: "初升", full: "黄金起爆带 (0%~+20%)", red: false, good: true };
    if (n >= -10 && n < 0) return { tone: "cobalt", tag: "首启", full: "底部首启带 (-10%~0%)", red: false, good: true };
    if (n > 20 && n <= 35) return { tone: "amber", tag: "衰减", full: "中后段衰减带 (+20%~+35%)", red: false, good: false };
    if (n >= -20 && n < -10) return { tone: "slate", tag: "弱势", full: "弱势无意义带 (-20%~-10%)", red: false, good: false };
    if (n > 35 && n < 55) return { tone: "orange", tag: "过热", full: "高位过热区 (+35%~+55%)", red: false, good: false };
    if (n >= 55) return { tone: "red", tag: "死区", full: "极端接盘死区 (≥+55%)", red: true, good: false };
    return { tone: "red", tag: "骗线", full: "弱股骗线死区 (<-20%)", red: true, good: false };
  }
  function v25ClassifyAlpha(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return { tone: "slate", tag: "--", full: "无数据" };
    if (n >= 45) return { tone: "emerald", tag: "S级", full: "S级精锐 (≥45)" };
    if (n >= 35) return { tone: "cobalt", tag: "A级", full: "A级优良 (35–45)" };
    if (n >= 15) return { tone: "slate", tag: "B级", full: "B级噪音 (15–35)" };
    return { tone: "red", tag: "C级", full: "C级淘汰 (<15)" };
  }
  function v25VerdictPillHtml(bull, fake, rs60) {
    const b = v25ClassifyBull(bull), f = v25ClassifyFake(fake), r = v25ClassifyRs60(rs60);
    if (b.red || f.red || r.red) {
      return `<span class="v25-sem-pill is-red" title="三项指标触发红线一票否决">⛔ 一票否决</span>`;
    }
    if (b.good && f.good && r.good) {
      return `<span class="v25-sem-pill is-emerald" title="大牛≥65 · 假突破<32 · RS60在-10%~+20%">★ 两绿一蓝</span>`;
    }
    return "";
  }
  function v25PillHtml(clsObj, valTxt) {
    return `<span class="v25-sem-pill is-${clsObj.tone}" title="${clsObj.full}"><em>${clsObj.tag}</em><b>${valTxt}</b></span>`;
  }
  function openIosV25MetricGlossary(focusKey) {
    const old = document.getElementById("iosV25MetricGlossary");
    if (old) old.remove();
    const items = [
      {
        key: "alpha",
        name: "综合分",
        formula: "趋势分 − 0.80 × 风险分",
        dir: "越高越强 · 决定入选排序",
        desc: "扣除诱多风险后的综合性价比得分，用于对通过门禁的候选股做最终排序。",
        tiers: [
          { tone: "emerald", txt: "S级 ≥45" },
          { tone: "cobalt", txt: "A级 35–45" },
          { tone: "slate", txt: "B级 15–35" },
          { tone: "red", txt: "C级 <15" },
        ],
      },
      {
        key: "bull",
        name: "趋势分",
        formula: "0–100 · 趋势动量与结构健康度",
        dir: "越高越扎实",
        desc: "综合中期相对强弱、均线顺排、量价配合与趋势顺畅度（ER20），衡量主升结构扎实程度。",
        tiers: [
          { tone: "emerald", txt: "黄金 ≥72" },
          { tone: "cobalt", txt: "优质 65–72" },
          { tone: "sky", txt: "及格 58–65" },
          { tone: "slate", txt: "噪音 48–58" },
          { tone: "red", txt: "禁用 <48" },
        ],
      },
      {
        key: "fake",
        name: "风险分",
        formula: "0–100 · 诱多与追高风险分",
        dir: "越低越安全",
        desc: "识别长上影、放量滞涨、短期超买与乖离过热。越低代表真突破概率越高。",
        tiers: [
          { tone: "emerald", txt: "极安 <25" },
          { tone: "cobalt", txt: "优良 25–32" },
          { tone: "amber", txt: "警戒 32–40" },
          { tone: "orange", txt: "高危 40–58" },
          { tone: "red", txt: "陷阱 ≥58" },
        ],
      },
      {
        key: "rs60",
        name: "60日强弱",
        formula: "近 60 日相对沪深 300 超额涨幅",
        dir: "-10%~+20% 为起爆甜点区",
        desc: "衡量标的处于刚起爆的甜点带，还是已透支过多的接盘高位。过热或死区自动拦截。",
        tiers: [
          { tone: "emerald", txt: "初升 0%~+20%" },
          { tone: "cobalt", txt: "首启 -10%~0%" },
          { tone: "amber", txt: "衰减 +20%~+35%" },
          { tone: "orange", txt: "过热 +35%~+55%" },
          { tone: "red", txt: "死区 ≥+55% / 骗线 <-20%" },
        ],
      },
    ];
    const fk = String(focusKey || "").toLowerCase();
    const bd = document.createElement("div");
    bd.id = "iosV25MetricGlossary";
    bd.className = "v25-glossary-backdrop";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");
    bd.setAttribute("aria-label", "核心指标说明");
    bd.innerHTML = `
      <div class="v25-glossary-modal is-ios-sheet">
        <div class="v25-glossary-head">
          <div>
            <div class="v25-glossary-title">核心指标怎么看</div>
            <div class="v25-glossary-sub">轻点任意卡片指标名随时查阅 · 简洁读懂四维评分</div>
          </div>
          <button type="button" class="ios-btn sm" id="iosV25GlossaryCloseBtn">关闭</button>
        </div>
        <div class="v25-glossary-body">
          ${items.map((it) => `
            <div class="v25-glossary-item ${fk === it.key ? "is-focus" : ""}">
              <div class="v25-glossary-row">
                <span class="v25-glossary-name">${escH(it.name)}</span>
                <span class="v25-glossary-formula">${escH(it.formula)}</span>
                <span class="v25-glossary-dir">${escH(it.dir)}</span>
              </div>
              <div class="v25-glossary-desc">${escH(it.desc)}</div>
              <div class="v25-glossary-tiers">
                ${it.tiers.map((t) => `<span class="v25-sem-pill is-${t.tone}"><b>${escH(t.txt)}</b></span>`).join("")}
              </div>
            </div>
          `).join("")}
          <div class="v25-glossary-foot">
            <span class="v25-sem-pill is-emerald"><b>★ 两绿一蓝</b></span>
            <span>大牛≥65 · 假突破&lt;32 · RS60在-10%~+20%甜点区；</span>
            <span class="v25-sem-pill is-red"><b>⛔ 一票否决</b></span>
            <span>触及任一红线（大牛&lt;48 / 假突破≥58 / RS60≥+55%或&lt;-20%）直接拦截。</span>
          </div>
        </div>
      </div>`;
    const closeFn = () => bd.remove();
    bd.addEventListener("click", (ev) => { if (ev.target === bd) closeFn(); });
    bd.querySelector("#iosV25GlossaryCloseBtn")?.addEventListener("click", closeFn);
    document.body.appendChild(bd);
  }
  if (typeof window !== "undefined") window.openV25MetricGlossary = openIosV25MetricGlossary;
  if (typeof document !== "undefined" && !window.__iosV25GlossaryDelegated) {
    window.__iosV25GlossaryDelegated = true;
    document.addEventListener("click", (ev) => {
      const t = ev.target;
      if (!t || typeof t.closest !== "function") return;
      const gBtn = t.closest("[data-v25-glossary]");
      if (gBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        openIosV25MetricGlossary(gBtn.dataset ? gBtn.dataset.v25Glossary : "");
        return;
      }
      const dmItem = t.closest(".v25-dm-item");
      if (dmItem && t.tagName === "SPAN" && t === dmItem.firstElementChild) {
        const lbl = String(t.textContent || "").trim();
        const map = { "净Alpha": "alpha", "大牛分": "bull", "假突破": "fake", "RS60": "rs60" };
        if (map[lbl]) {
          ev.preventDefault();
          ev.stopPropagation();
          openIosV25MetricGlossary(map[lbl]);
        }
      }
    });
  }


  // Stable, account-scoped publication of U1 results. Quote ticks never enter this path.
  function lensCount(u) {
    const f=u?.funnel_stats || {};
    return [Number(f.universe_count ?? u?.universe_count ?? 0),Number(f.sig_triggered_count || 0),
      Number(f.eligible_count ?? u?.ranked_candidates?.length ?? 0),Number(f.near_breakout_count ?? u?.near_breakouts?.length ?? 0)];
  }
  function lensCheck(d, previous) {
    const u=d.u1_portfolio, old=previous?.u1_portfolio;
    if (u) { delete u._lensDelta; delete u._lensVerify; }
    delete d._lensVerify; delete d._lensForced;
    if (!u || hzPending(d) || hzPending(u) || d.offline_fallback || d._offline_snapshot || u.research_only) return;
    const [pool,signals,eligible,near]=lensCount(u);
    const f=u.funnel_stats || {};
    if (![pool,signals,eligible,near].every(n=>Number.isInteger(n)&&n>=0) ||
        !Array.isArray(u.near_breakouts) || !u.today_orders || !u.macro_dashboard ||
        (f.universe_count!=null && (signals>pool || near>pool)) ||
        (f.eligible_count != null && ((eligible>0)!==!!u.ranked_candidates.length || eligible<u.ranked_candidates.length)) ||
        (f.near_breakout_count != null && near<u.near_breakouts.length) ||
        (f.sig_triggered_count!=null && eligible>signals) ||
        (f.universe_count!=null && pool===0 && old && lensCount(old)[0]>0))
      throw new Error("股票池或候选统计不完整，请核对基础包");
    if (!old || hzProfile(d)!==hzProfile(previous) || hzDay(d)!==hzDay(previous) ||
        previous._hzDay!==new Date(Date.now()+28800000).toISOString().slice(0,10) ||
        previous._offline_snapshot || previous.offline_fallback || previous._hzStage==="wait" ||
        ["cash","holdings_count","total_capital"].some(k=>previous.account?.[k]!==d.account?.[k])) return;
    const before=lensCount(old);
    if (before[2]>0 && !eligible && !previous._lensVerify) {
      d._lensVerify=true;
      d.swr_refreshing=true;
      return;
    }
    const changes=before.map((n,i)=>n===[pool,signals,eligible,near][i]?"":`${["宽池","触发","双核","观察"][i]} ${n} → ${[pool,signals,eligible,near][i]}`).filter(Boolean);
    u._lensDelta=changes.length ? changes.join("　") : (old._lensDelta || "");
    if (previous._lensVerify && !eligible) u._lensDelta="复核后仍为空　"+u._lensDelta;
  }
  function lensKey(u) {
    if(!u) return "";
    return JSON.stringify([hzProfile(u),u._hzStage,u._lensVerify,u._lensDelta,u._hzDay,u.offline_fallback,u.research_only,
      u.calendar_audit,u._q5Exit,u.data_baseline,u.snapshot_date,u.funnel_stats,u.universe_count,u.macro_dashboard,u.ranked_candidates,
      u.near_breakouts,u.dual_rejected_preview,u.stage3_filtered_preview,u.today_orders,u.warnings,u.pool_advisor],
      (k,v)=>["dist_stop_pct","unreal_pnl_pct","market_value","_basePx","_basePnlPct"].includes(k)?undefined:v);
  }
  const q5Safe=x=>String(x??"").replace(/[<>&]/g,"").slice(0,110);
  function q5Gap(u){
    const c=u.calendar_audit;
    const explain=(n,ls,d)=>ls?.length?n+" 缺 "+ls.slice(-5).map(q5Safe).join("、"):n+" 最后日期 "+(q5Safe(d)||"未知");
    return `<section class="lens-log q5-gap" role="status"><strong>指数日线待核 · 暂停新买</strong><p>${explain("沪深300",c.hs_missing,c.hs_date)}<br>${explain("创业板指",c.cy_missing,c.cy_date)}</p>请补齐基准日线后刷新。此次不判断入选数量，持仓分析仅供复核。</section>`;
  }
  function q5Record(view,u){
    if(view._hzStage||view._lensVerify||view._offline_snapshot||view.offline_fallback||u.offline_fallback||u.research_only||u.calendar_audit?.blocked||!Array.isArray(u.ranked_candidates))return;
    try{
      const key="hz.q5.log."+hzProfile(view), day=view._hzDay||new Date(Date.now()+28800000).toISOString().slice(0,10);
      const prev=JSON.parse(localStorage.getItem(key)||"null");
      const codes=u.ranked_candidates.map(x=>String(x.code)).filter(x=>/^\d{6}$/.test(x)).slice(0,50).sort();
      const last=prev?.day===day?prev:{codes:[],rows:[]};
      if(codes.join()===last.codes.join()){u._q5Exit=last.rows;return}
      const rows=[...last.rows], all=[...(u.stage3_filtered_preview||[]),...(u.dual_rejected_preview||[])];
      for(const c of last.codes)if(!codes.includes(c)){
        const match=all.find(x=>String(x.code)===c);
        const why=match?.reason||match?.reject_reason||(u.near_breakouts?.some(x=>String(x.code)===c)?"当前列入临近突破":"本轮未展示，未返回逐股原因");
        rows.unshift(u._lensTime+"　"+c+" 移出 · "+why);
      }
      for(const c of codes)if(!last.codes.includes(c))rows.unshift(u._lensTime+"　"+c+" 首次显示或重新入列");
      u._q5Exit=rows.slice(0,30);
      localStorage.setItem(key,JSON.stringify({day,codes,rows:u._q5Exit}));
    }catch{}
  }
  function lensSummary(u){
    const f=u.funnel_stats||{}, [pool,t,e,n]=lensCount(u),r=u.ranked_candidates?.length||0,p=u.near_breakouts?.length||0;
    const state=u._hzStage==="error"?"更新失败 · 仅查看":u._lensVerify?"归零复核中 · 上轮只读":u._hzStage?"行情与宽池核对中":u.research_only?"只读结果":"筛选复盘";
    const a=[...(u.stage3_filtered_preview||[]),...(u.dual_rejected_preview||[])].find(x=>Number(x.sig_cnt)>0 && x.reason);
    const steps=[["首日与涨幅排除",f.fresh_passed_count==null?null:Math.max(0,t-f.fresh_passed_count)],["基础条件排除",f.hard_excluded_count],["双核评分排除",f.dual_rejected_count??u.dual_rejected_count],["通过双核",e]];
    const brief=!t?"未触发趋势信号":!e&&f.fresh_passed_count===0?"触发后未通过首日或涨幅条件":!e?"触发后未通过后续筛选":"已通过 "+e+" 只，展示 "+r+" 只";
    return `<section class="lens-log" aria-label="选股统计">
      <div><strong>${state}</strong><span>读取 ${q5Safe(u._lensTime)} · 报价独立更新</span></div>
      <p class="q5-brief">${brief}</p>
      <dl>${steps.map(([k,v])=>`<div><dt>${k}</dt><dd>${v==null?"—":Number(v)}</dd></div>`).join("")}</dl>
      ${!e&&a?`<p>${q5Safe(a.code)} · ${q5Safe(a.reason)}</p>`:""}
      ${u._lensDelta?`<b>${q5Safe(u._lensDelta)}</b>`:""}
      <details><summary>今日名单变化 · ${u._q5Exit?.length||0}</summary>本机当前档位，按读取时刻记录最近 30 条展示变化。${(u._q5Exit||[]).map(x=>`<p>${q5Safe(x)}</p>`).join("")}</details>
      <details><summary>为什么名单会变？</summary>触发 ${t} 只，临近突破 ${n} 只，展示 ${p} 只。临近股尚未触发，拦截明细也含触发前规则与组合限额。板块只筛展示名单。行情、指数、宽池和档位均会影响结果，普通报价更新不重算选股。近期日线缺口排除 ${Number(u.calendar_audit?.stock_gaps||0)} 只。</details>
    </section>`;
  }

  function lensPublish(view, incoming) {
    const u=view.u1_portfolio;
    if(!u) return;
    view._lensVerify=!!incoming._lensVerify || !!(view._hzStage==="last" && view._lensVerify);
    u._lensVerify=view._lensVerify;
    u._hzDay=view._hzDay;
    if(!view._hzStage || !u._lensTime) u._lensTime=new Date(Date.now()+28800000).toISOString().slice(11,19);
    q5Record(view,u);
  }

  // A fixed optical stack and one low-rate particle layer. No continuous RAF.
  let lensDispose=null;
  function mountV25SandFunnelIn(container) {
    if (lensDispose) lensDispose();
    const canvas=container?.querySelector("canvas.v25-sand-canvas");
    if(!canvas) return;
    const ctx=canvas.getContext("2d"), plate=document.createElement("canvas"), g=plate.getContext("2d");
    if(!ctx || !g) return;
    const reduce=matchMedia("(prefers-reduced-motion: reduce)");
    const tau=Math.PI*2, lit=Number(canvas.dataset.elig)>0, mobile=canvas.dataset.ios==="1";
    let w,h,x,dy,y0,rad,dpr,colors,visible=false,timer=0,phase=0,stopped=false;
    const rx=[1,.79,.53,.29,.105];
    function bake(){
      const rect=canvas.getBoundingClientRect();
      if(!rect.width || !rect.height)return;
      dpr=Math.min(devicePixelRatio||1,1.6);
      w=Math.round(rect.width);h=Math.round(rect.height); x=w/2; y0=h*.13;dy=h*.178;
      rad=Math.min(x*.92,h*.76);
      canvas.width=plate.width=Math.round(w*dpr);canvas.height=plate.height=Math.round(h*dpr);
      g.setTransform(dpr,0,0,dpr,0,0);
      const a="#9d86f2", sky="#38bdf8", b="#e09f3e";
      colors=[a,a,sky,lit?b:sky];
      const oval=(r,y)=>g.ellipse(x,y,r,r*.155,0,0,tau);
      for(let k=3;k>=0;k--){
        const r=rx[k]*rad,s=rx[k+1]*rad,top=y0+k*dy,base=top+dy*.88,c=colors[k];
        let grad=g.createLinearGradient(x-r,0,x+r,0);
        for(const [at,alpha] of [[0,"78"],[.12,"2c"],[.35,"0e"],[.68,"28"],[.88,"16"],[1,"72"]])grad.addColorStop(at,c+alpha);
        g.fillStyle=grad;g.strokeStyle=c+"90";g.lineWidth=1.05;
        g.beginPath();g.moveTo(x-r,top);g.lineTo(x-s,base);
        g.ellipse(x,base,s,s*.155,0,Math.PI,0,true);g.lineTo(x+r,top);
        g.ellipse(x,top,r,r*.155,0,0,Math.PI);g.closePath();g.fill();g.stroke();
        g.beginPath();oval(r,top);g.fillStyle=c+"1a";g.fill();g.strokeStyle=c+"cc";g.lineWidth=1.1;g.stroke();
      }
      const cg=g.createRadialGradient(x,y0+4*dy,2,x,y0+4*dy,rad*.28);
      cg.addColorStop(0,(lit?b:sky)+"99");cg.addColorStop(1,(lit?b:sky)+"00");
      g.fillStyle=cg;g.beginPath();g.arc(x,y0+4*dy,rad*.28,0,tau);g.fill();
      g.beginPath();oval(rad*.125,y0+4*dy);g.fillStyle=(lit?b:sky)+"88";g.fill();
    }
    function draw(){
      if(!w || !h)return;
      ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(plate,0,0);
      ctx.setTransform(dpr,0,0,dpr,0,0);
      for(let i=0;i<(mobile?76:145);i++){
        const u=(i*.75487766+phase*(1+(i%5)*.08))%1, t=u*4,k=Math.floor(t),f=t-k;
        const angle=i*2.399963+phase*8+Math.sin(i*113)*1.7, rr=rad*(rx[k]*(1-f)+rx[k+1]*f)*(.47+.5*(i%11)/10);
        ctx.globalAlpha=.36+.6*(1+Math.sin(angle))/2;ctx.fillStyle=colors[k];
        ctx.beginPath();ctx.arc(x+rr*Math.cos(angle),y0+t*dy+rr*.145*Math.sin(angle),i%9?1.15:2,0,tau);ctx.fill();
      }
      ctx.globalAlpha=1;
    }
    function wake(){
      clearTimeout(timer);timer=0;
      if(stopped)return;
      if(!canvas.isConnected){dispose();return;}
      if(document.hidden || !visible || !canvas.getClientRects().length)return;
      draw();
      if(!reduce.matches)timer=setTimeout(()=>{phase=(phase+.011)%100;wake();},mobile?85:62);
    }
    const resize=()=>{bake();wake();};
    const ro=new ResizeObserver(resize);
    const io=new IntersectionObserver(entries=>{visible=entries[0].isIntersecting;wake();});
    function dispose(){
      stopped=true;clearTimeout(timer);io.disconnect();ro.disconnect();
      document.removeEventListener("visibilitychange",wake);reduce.removeEventListener("change",wake);
      window.removeEventListener("lens-palette",resize);
      if(lensDispose===dispose)lensDispose=null;
    }
    lensDispose=dispose;
    document.addEventListener("visibilitychange",wake);reduce.addEventListener("change",wake);
    window.addEventListener("lens-palette",resize);
    ro.observe(canvas);io.observe(canvas);bake();draw();
  }

  function buildV25PoolScaleHtml(count,profile,minBull,maxFake) {
    const slots=["elite_4s","wide_1500_strict"].includes(profile)?4:6;
    return `<div class="hz-empty">本轮宽池 ${Number(count)} 只 · 最多 ${slots} 槽 · 大牛分 ≥ ${Number(minBull)} · 假突破 ≤ ${Number(maxFake)}。扩大宽池或切换档位会改变入选名单。双核通过后还需检查仓位、预算、行业与相关性限制。</div>`;
  }

  function buildV25TechFunnelHtml(opts) {
    const univ = Math.max(0, Number(opts.univ || 0));
    const above50 = Math.max(0, Number(opts.above50 || 0));
    const sigTrig = Math.max(0, Number(opts.sigTrig || 0));
    const elig = Math.max(0, Number(opts.elig || 0));
    const sel = Math.max(0, Number(opts.sel || 0));
    const near = Math.max(0, Number(opts.near || 0));
    const rej = Math.max(0, Number(opts.rej || 0));
    const activeTab = String(opts.activeTab || "eligible");
    const isIos = Boolean(opts.isIos);
    const minBull = Number(opts.minBull || 58);
    const maxFake = Number(opts.maxFake || 40);

    const pctTxt = (n) => (univ > 0 ? `${((n / univ) * 100).toFixed(n > 0 && (n / univ) < 0.01 ? 2 : 1)}%` : "0.0%");

    const trigTab = (elig > 0 && rej === 0) ? "eligible" : "rejected";
    const stages = [
      { id: "univ", tab: "", num: "01", label: isIos ? "全市场扫描" : "全市场扫描", sub: "覆盖活跃 A 股", val: `${univ}`, pct: univ > 0 ? "100%" : "0%", cls: "is-s1", zero: univ === 0 },
      { id: "ma50", tab: "", num: "02", label: isIos ? "中期走强" : "中期趋势走强", sub: "站上 50 日均线", val: `${above50}`, pct: pctTxt(above50), cls: "is-s2", zero: above50 === 0 },
      { id: "trig", tab: trigTab, num: "03", label: isIos ? "买点触发" : "趋势买点触发", sub: "满足双核突破条件", val: `${sigTrig}`, pct: pctTxt(sigTrig), cls: "is-s3", zero: sigTrig === 0 },
      { id: "core", tab: "eligible", num: "04", label: isIos ? "双核精选" : "双核风控精选", sub: elig > 0 ? `趋势≥${minBull} · 拟建仓 ${sel} 只` : `本轮暂无入选`, val: `${elig}`, pct: pctTxt(elig), cls: `is-s4${elig === 0 ? " is-zero" : ""}`, zero: elig === 0 },
    ];

    const leftRows = stages.map((st) => {
      const clickable = Boolean(st.tab);
      const tag = clickable ? "button" : "div";
      const attr = clickable ? `type="button" data-v23-scr-filter="${st.tab}"` : "";
      return `
        <${tag} class="v25-shud-item is-left ${st.cls} ${clickable ? "is-clickable" : ""}" ${attr}>
          <span class="v25-shud-idx">${st.num}</span>
          <div class="v25-shud-txt">
            <span class="v25-shud-lbl">${st.label}${st.id === "core" && elig > 0 ? `<i class="v25-fl-dot" aria-hidden="true"></i>` : ""}</span>
            ${!isIos ? `<span class="v25-shud-sub">${st.sub}</span>` : ""}
          </div>
        </${tag}>`;
    }).join("");

    const rightRows = stages.map((st) => {
      const clickable = Boolean(st.tab);
      const tag = clickable ? "button" : "div";
      const attr = clickable ? `type="button" data-v23-scr-filter="${st.tab}"` : "";
      return `
        <${tag} class="v25-shud-item is-right ${st.cls} ${st.zero ? "is-zero" : ""} ${clickable ? "is-clickable" : ""}" ${attr}>
          <strong class="v25-shud-val">${st.val}<small>只</small></strong>
          <span class="v25-shud-pct">${st.zero && st.id === "core" ? "未入选" : st.pct}</span>
        </${tag}>`;
    }).join("");

    return `
      <section class="${isIos ? "gcard ios-v15-card " : ""}v25-sand-funnel ${isIos ? "is-ios" : ""}" aria-label="立体沙粒选股漏斗">
        <div class="v25-sf-grid">
          <div class="v25-sf-col is-left">${leftRows}</div>
          <div class="v25-sf-vessel">
            <canvas class="v25-sand-canvas" data-univ="${univ}" data-above50="${above50}" data-sigtrig="${sigTrig}" data-elig="${elig}" data-ios="${isIos ? "1" : "0"}"></canvas>
            <div class="v25-sf-core-badge ${elig > 0 ? "is-lit" : "is-sealed"}">${elig > 0 ? `通过 ${elig} 只` : "本轮暂无入选"}</div>
          </div>
          <div class="v25-sf-col is-right">${rightRows}</div>
        </div>
        <div class="v25-tf-outlets">
          <button type="button" class="v25-tf-outlet is-core ${activeTab === "eligible" ? "is-active" : ""}" data-v23-scr-filter="eligible">
            <span class="v25-tfo-dot"></span>
            <span class="v25-tfo-lbl">双核名单</span>
            <strong class="v25-tfo-cnt">${opts.preview ?? elig} 只</strong>
          </button>
          <button type="button" class="v25-tf-outlet is-near ${activeTab === "near" ? "is-active" : ""}" data-v23-scr-filter="near">
            <span class="v25-tfo-dot"></span>
            <span class="v25-tfo-lbl">临近突破</span>
            <strong class="v25-tfo-cnt">${near} 只</strong>
          </button>
          <button type="button" class="v25-tf-outlet is-rej ${activeTab === "rejected" ? "is-active" : ""}" data-v23-scr-filter="rejected">
            <span class="v25-tfo-dot"></span>
            <span class="v25-tfo-lbl">${isIos ? "风控拦截" : "拦截明细"}</span>
            <strong class="v25-tfo-cnt">${rej} 只</strong>
          </button>
        </div>
      </section>`;
  }
  function renderScreenerHtml(subBar) {
    const d = V15.todayData;
    const u1 = (d && d.u1_portfolio && d.u1_portfolio.ok !== false && d.u1_portfolio.today_orders) ? d.u1_portfolio : null;
    const m = u1 ? v23BuildMacroMeta(u1) : null;
    V15.screenerMode = "barbell";

    const cmdBar = `
      <div class="gcard ios-v15-card v25-ios-scr-head">
          ${hzNotice(d)}
        <div class="v23-scr-cmd-top">
          <div class="v23-scr-title-inline"><strong>选股漏斗</strong></div>
          <button type="button" class="ios-btn sm v23-scr-refbtn" data-v15-action="refresh-today" title="重新核对当前档位">${V15.loadingToday ? "重算中..." : "重新核对"}</button>
        </div>
        ${m ? `
          <div class="v23-scr-cmd-meta">
            <span class="v26-eng-badge">U1 双核精选 · 最多4只</span>
            <span class="v23-scr-chip">扫描 <b>${m.uniCnt}</b>只</span>
            <span class="v23-gate-badge is-${m.bTier}">市场温度 ${Number.isFinite(m.b50) ? m.b50.toFixed(1) + "%" : "--"} · ${m.bTierTxt}</span>
            ${(() => {
              const _md = (u1 && u1.macro_dashboard) || {};
              const _bl = (u1 && u1.data_baseline) || {};
              const _blTxt = _bl.label || (u1 && u1.snapshot_date ? `日线样本(${u1.snapshot_date})` : "");
              const _h3 = _md.l1_hs300_bull;
              const _cy = _md.l1_cyb_bull;
              const _l1 = (_h3 != null || _cy != null) ? ` · 沪深300(${_h3 === true ? "多" : (_h3 === false ? "空" : "--")})/创(${_cy === true ? "多" : (_cy === false ? "空" : "--")})` : "";
              return _blTxt ? `<span class="v23-scr-chip">${escH(_blTxt + _l1)}</span>` : "";
            })()}
          </div>` : `<div class="v23-scr-cmd-meta"><span class="v23-scr-chip">数据同步中</span></div>`}
      </div>`;

    if (!d) return subBar + cmdBar + `<div class="gcard ios-v15-card"><div class="ios-v15-muted">正在加载选股数据…</div></div>`;
    if (d.ok === false) return subBar + cmdBar + `<div class="gcard ios-v15-card"><div class="ios-v15-muted">加载失败：${escH(d.error || "请稍后重试")}</div><button type="button" class="ios-btn sm" data-v15-action="refresh-today">重新加载</button></div>`;
    if (!u1) return subBar + cmdBar + `<div class="gcard ios-v15-card"><div class="ios-v15-muted">暂无选股数据，点击刷新同步行情。</div></div>`;

    if(u1.calendar_audit?.blocked){
      if(!window.__hzIosV315AutoHealBenchDone){
        window.__hzIosV315AutoHealBenchDone = true;
        Promise.resolve(typeof window.__haoziApi === "function"
          ? window.__haoziApi("/api/cache/predownload", { method: "POST", body: JSON.stringify({ rescan: false }) })
          : null).catch(() => null).then(async () => {
            for (let _pi = 0; _pi < 12; _pi++) {
              await new Promise((r) => setTimeout(r, 1000));
              try {
                const _ps = typeof window.__haoziApi === "function" ? await window.__haoziApi("/api/cache/predownload/status", { method: "GET" }) : null;
                if (!_ps || _ps.running === false) break;
              } catch (_) { break; }
            }
          }).finally(() => {
            fetchToday(null, true, true).then(() => renderCurrentView()).catch(() => {});
          });
        return subBar + cmdBar + q5Gap(u1) + `<div class="gcard ios-v15-card"><div class="ios-v15-muted">正在后台自动下载补齐沪深300 / 创业板指基准日线，请稍候…</div></div>`;
      }
      return subBar + cmdBar + q5Gap(u1) + `<div class="gcard ios-v15-card" style="text-align:center"><button type="button" class="ios-btn sm ios-v15-quote-buy" data-v15-action="v315-heal-bench">立即自动补齐并重核</button></div>`;
    }
    window.__hzIosV315AutoHealBenchDone = false;
    v23SyncU1CtxMap(u1);
    const fs = u1.funnel_stats || {};
    const cands = (Array.isArray(u1.ranked_candidates) ? u1.ranked_candidates : []).slice(0, 30);
    const nearBreakouts = (Array.isArray(u1.near_breakouts) ? u1.near_breakouts : []).slice(0, 30);
    const dualRejList = (Array.isArray(u1.dual_rejected_preview) ? u1.dual_rejected_preview : []).slice(0, 15);
    const stage3FilteredList = (Array.isArray(u1.stage3_filtered_preview) ? u1.stage3_filtered_preview : []).slice(0, 15);
    const buys = Array.isArray(u1.today_orders && u1.today_orders.buys) ? u1.today_orders.buys : [];
    const buyByCode = {};
    buys.forEach((b) => { if (b && b.code) buyByCode[String(b.code).replace(/^[01]\./, "")] = b; });

    const uniCnt = Number(fs.universe_count != null ? fs.universe_count : (m ? m.uniCnt : 0));
    const sigTrigCnt = Number(fs.sig_triggered_count || 0);
    const minBull = Number(fs.min_bull_score || 58);
    const maxFake = Number(fs.max_fake_risk || 40);
    const cntElig = cands.length;
    const cntNear = nearBreakouts.length;
    const corrRejCands = cands.filter((c) => c && !c.selected && Boolean(c.reject_reason));
    const _seenIntercepted = new Set();
    const allInterceptedList = [];
    const _pushIntercepted = (item) => {
      if (!item || !item.code) return;
      const code6 = String(item.code || "").replace(/^[01]\./, "");
      if (!code6 || _seenIntercepted.has(code6)) return;
      _seenIntercepted.add(code6);
      allInterceptedList.push({
        code: code6,
        name: item.name || code6,
        industry: item.industry || "",
        close: item.close,
        bull_score_v2: item.bull_score_v2,
        fake_risk_v2: item.fake_risk_v2,
        net_alpha_v2: item.net_alpha_v2,
        reject_reason: item.reject_reason || item.reason || "门禁拦截",
      });
    };
    corrRejCands.forEach(_pushIntercepted);
    dualRejList.forEach(_pushIntercepted);
    stage3FilteredList.forEach(_pushIntercepted);
    const cntRejTab = allInterceptedList.length;

    const validTabs = ["eligible", "near", "rejected"];
    const curTab = validTabs.includes(V15.screenerFilter) ? V15.screenerFilter : (cntElig > 0 ? "eligible" : (cntNear > 0 ? "near" : "eligible"));

    const syncHtml = uniCnt > 0 ? buildV25PoolScaleHtml(uniCnt, m ? m.u1Profile : "elite_4s", minBull, maxFake, u1.pool_advisor) : "";

    const above50Cnt = Number(fs.above_ma50_count != null ? fs.above_ma50_count : (m && Number.isFinite(m.b50) && uniCnt > 0 ? Math.round((m.b50 / 100) * uniCnt) : 0));
    const selCnt = cands.filter((c) => c && c.selected).length;
    const funnelHtml = buildV25TechFunnelHtml({
      univ: uniCnt, above50: above50Cnt, sigTrig: sigTrigCnt, elig: lensCount(u1)[2], preview: cntElig, sel: selCnt,
      near: cntNear, rej: cntRejTab, activeTab: curTab, isIos: true, minBull, maxFake,
    });

    let bodyHtml = "";
    if (curTab === "eligible") {
      bodyHtml = cands.length ? cands.map((c, idx) => {
        const code6 = String(c.code || "").replace(/^[01]\./, "");
        const sid = v23CodeToSecid(code6);
        const buyRec = buyByCode[code6] || null;
        const selected = Boolean(c.selected) || Boolean(buyRec);
        const rej = String(c.reject_reason || "");
        const bull = Number(c.bull_score_v2 || 0);
        const fake = Number(c.fake_risk_v2 || 0);
        const alpha = Number(c.net_alpha_v2 != null ? c.net_alpha_v2 : c.barbell_score);
        const pxVal = Number(c.close) > 0 ? Number(c.close) : (buyRec ? Number(buyRec.price) : 0);
        const shVal = buyRec && Number(buyRec.shares) > 0 ? Math.round(Number(buyRec.shares)) : (v23IsStarCode(code6) ? 200 : 100);
        const stopRef = Number(c.stop_ref) > 0 ? Number(c.stop_ref) : (buyRec && Number(buyRec.stop_ref) > 0 ? Number(buyRec.stop_ref) : null);
        return `
          <div class="gcard ios-v15-card v25-ios-card ${selected ? "is-selected" : ""}">
            <div class="v23-scr-card-body" role="button" tabindex="0" data-v15-open="${escH(sid)}">
              <div class="v23-scr-top">
                <span class="v23-scr-rank">#${String(Number(c.rank || (idx + 1))).padStart(2, "0")}</span>
                <span class="v23-scr-name">${escH(c.name || code6)}</span>
                <span class="v23-scr-code">${escH(code6)}</span>
                ${c.industry ? `<span class="v25-ind-pill">${escH(c.industry)}</span>` : ""}
                ${v25VerdictPillHtml(bull, fake, c.rs60_pct)}<span class="v23-scr-status ${selected ? "is-selected" : "is-corr"}">${selected ? "✓ 入选" : escH(rej || "观察")}</span>
              </div>
              <div class="v25-dual-meters is-ios">
                <div class="v25-dm-item"><span>净Alpha</span>${v25PillHtml(v25ClassifyAlpha(alpha), Number.isFinite(alpha) ? alpha.toFixed(1) : "--")}</div>
                <div class="v25-dm-item"><span>大牛分</span>${v25PillHtml(v25ClassifyBull(bull), bull.toFixed(1))}</div>
                <div class="v25-dm-item"><span>假突破</span>${v25PillHtml(v25ClassifyFake(fake), fake.toFixed(1))}</div>
                <div class="v25-dm-item"><span>RS60</span>${v25PillHtml(v25ClassifyRs60(c.rs60_pct), Number.isFinite(Number(c.rs60_pct)) ? `${Number(c.rs60_pct) >= 0 ? "+" : ""}${Number(c.rs60_pct).toFixed(1)}%` : "--")}</div>
              </div>
            </div>
            <div class="v23-scr-foot">
              <span class="v23-scr-px">现价 <b data-quote-code="${escH(sid)}" data-quote-field="price">${pxVal > 0 ? escH(fmtPxWithCur(pxVal, sid)) : "--"}</b></span>
              <div class="v23-scr-actbtns">
                <button type="button" class="ios-btn sm" data-v15-open="${escH(sid)}">看K线</button>
                ${selected ? `<button type="button" class="ios-btn sm ios-v15-trade-btn buy" ${hzLocked(d) ? "disabled" : ""} data-v15-quick="buy" data-secid="${escH(sid)}" data-name="${escH(c.name || code6)}" data-price="${escH(pxVal > 0 ? String(pxVal) : "")}" data-shares="${escH(String(shVal))}" data-stop="${escH(stopRef ? String(stopRef) : "")}">记已买</button>` : ""}
              </div>
            </div>
          </div>`;
      }).join("") : `
        <div class="gcard ios-v15-card v25-ios-empty">
          <div class="v25-empty-title">${m && Number.isFinite(m.b50) && m.b50 < 25 ? "大盘防守空仓档，今日不新开仓" : "今日暂无同时通过双核门禁的新买点"}</div>
          <div class="v25-empty-sub">${sigTrigCnt} 只计入趋势触发，${Number(fs.dual_rejected_count || 0)} 只在评分阶段未通过。其他环节请查看拦截明细。</div>
          <div class="v25-empty-actions">
            ${cntNear > 0 ? `<button type="button" class="ios-btn sm ios-v15-quote-buy" data-v23-scr-filter="near">看临近突破 (${cntNear})</button>` : ""}
            ${cntRejTab > 0 ? `<button type="button" class="ios-btn sm" data-v23-scr-filter="rejected">看风控拦截 (${cntRejTab})</button>` : ""}
          </div>
        </div>`;
    } else if (curTab === "near") {
      bodyHtml = nearBreakouts.length ? nearBreakouts.map((nb) => {
        const nCode = String(nb.code || "").replace(/^[01]\./, "");
        const nSid = v23CodeToSecid(nCode);
        const distP = Number(nb.dist_high20_pct != null ? nb.dist_high20_pct : (nb.dist_brk20_pct || 0));
        const _rctx = window.__haoziIosRangeCtx || null;
        const _st = _rctx && typeof _rctx.getState === "function" ? _rctx.getState() : null;
        const _wl = _st && Array.isArray(_st.watchlist) ? _st.watchlist : [];
        const inWl = _wl.some((w) => w && w.secid === nSid);
        return `
          <div class="gcard ios-v15-card v25-ios-card">
            <div class="v23-scr-card-body" role="button" tabindex="0" data-v15-open="${escH(nSid)}">
              <div class="v23-scr-top">
                <span class="v23-scr-name">${escH(nb.name || nCode)}</span>
                <span class="v23-scr-code">${escH(nCode)}</span>
                ${nb.industry ? `<span class="v25-ind-pill">${escH(nb.industry)}</span>` : ""}
                <span class="v23-near-gap">距高点 ${distP >= 0 ? `+${distP.toFixed(1)}%` : `${distP.toFixed(1)}%`}</span>
              </div>
              <div class="v25-dual-meters is-ios">
                <div class="v25-dm-item"><span>大牛分</span>${v25PillHtml(v25ClassifyBull(nb.bull_score_v2), Number(nb.bull_score_v2 || 0).toFixed(1))}</div>
                <div class="v25-dm-item"><span>假突破</span>${v25PillHtml(v25ClassifyFake(nb.fake_risk_v2), Number(nb.fake_risk_v2 || 0).toFixed(1))}</div>
                <div class="v25-dm-item"><span>RS60</span>${v25PillHtml(v25ClassifyRs60(nb.rs60_pct), Number.isFinite(Number(nb.rs60_pct)) ? `${Number(nb.rs60_pct) >= 0 ? "+" : ""}${Number(nb.rs60_pct).toFixed(1)}%` : "--")}</div>
                <div class="v25-dm-item"><span>现价</span><b data-quote-code="${escH(nSid)}" data-quote-field="price">¥${escH(fmtPx(nb.close, nSid))}</b></div>
              </div>
            </div>
            <div class="v23-scr-foot">
              <span class="v25-sc-hint">${nb.l1_blocked ? "站上50日线 · 大盘转弱仅观察" : "站上50日线 · 临近突破"}</span>
              ${inWl
                ? `<button type="button" class="v23-near-add-btn is-added" disabled>已在自选</button>`
                : `<button type="button" class="v23-near-add-btn" data-v23-near-add="${escH(nSid)}" data-name="${escH(nb.name || nCode)}">+ 自选</button>`}
            </div>
          </div>`;
      }).join("") : `<div class="gcard ios-v15-card v25-ios-empty"><div class="v25-empty-title">暂无临近 20 日新高的标的</div><div class="v25-empty-sub">大盘回调期个股距高点偏远，企稳后将自动浮现。</div></div>`;
    } else {
      bodyHtml = allInterceptedList.length ? allInterceptedList.map((r) => {
        const sid = v23CodeToSecid(r.code);
        return `
          <div class="gcard ios-v15-card v25-ios-card is-rejected" role="button" tabindex="0" data-v15-open="${escH(sid)}">
            <div class="v23-scr-top">
              <span class="v23-scr-name">${escH(r.name)}</span>
              <span class="v23-scr-code">${escH(r.code)}</span>
              ${r.industry ? `<span class="v25-ind-pill">${escH(r.industry)}</span>` : ""}
              <span class="v23-scr-status is-corr">${escH(r.reject_reason || "门禁拦截")}</span>
            </div>
            <div class="v25-dual-meters is-ios">
              <div class="v25-dm-item"><span>净Alpha</span>${v25PillHtml(v25ClassifyAlpha(r.net_alpha_v2), Number(r.net_alpha_v2 || 0).toFixed(1))}</div>
              <div class="v25-dm-item"><span>大牛分</span>${v25PillHtml(v25ClassifyBull(r.bull_score_v2), Number(r.bull_score_v2 || 0).toFixed(1))}</div>
              <div class="v25-dm-item"><span>假突破</span>${v25PillHtml(v25ClassifyFake(r.fake_risk_v2), Number(r.fake_risk_v2 || 0).toFixed(1))}</div>
              <div class="v25-dm-item"><span>现价</span><b data-quote-code="${escH(sid)}" data-quote-field="price">¥${escH(fmtPx(r.close, sid))}</b></div>
            </div>
          </div>`;
      }).join("") : `<div class="gcard ios-v15-card v25-ios-empty"><div class="v25-empty-title">今日暂无被风控拦截的触发标的</div></div>`;
    }

    const _iosBoardOf = (cd) => {
      const p = String(cd || "").replace(/^[01]\./, "");
      if (/^(300|301)/.test(p)) return "chinext";
      if (/^(688|689)/.test(p)) return "star";
      if (/^(60|00)/.test(p)) return "main";
      return "other";
    };
    const _curBoard = V15.screenerBoard || "all";
    const _tabRawList = curTab === "eligible" ? cands : (curTab === "near" ? nearBreakouts : allInterceptedList);
    const _bCnt = { all: _tabRawList.length, main: 0, chinext: 0, star: 0 };
    _tabRawList.forEach((it) => { const b = _iosBoardOf(it && it.code); if (_bCnt[b] != null) _bCnt[b] += 1; });
    const _bTabs = [
      { k: "all", lbl: `全部(${_bCnt.all})` },
      { k: "main", lbl: `主板(${_bCnt.main})` },
      { k: "chinext", lbl: `创业板(${_bCnt.chinext})` },
      { k: "star", lbl: `科创板(${_bCnt.star})` },
    ];
    const boardBarHtml = `<div class="v25-board-filter-bar" role="tablist" aria-label="板块筛选" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:6px 0 8px;">
      ${_bTabs.map((t) => `<button type="button" class="ios-btn sm ${_curBoard === t.k ? "primary" : ""}" data-v25-board-filter="${t.k}" style="padding:4px 9px;font-size:12px;">${t.lbl}</button>`).join("")}
      <button type="button" class="ios-btn sm v25-glossary-trigger" data-v25-glossary="alpha" style="margin-left:auto;padding:4px 9px;font-size:12px;">? 指标说明</button>
    </div>`;
    let filteredBodyHtml = bodyHtml;
    if (_curBoard !== "all" && _tabRawList.length) {
      const _fList = _tabRawList.filter((it) => _iosBoardOf(it && it.code) === _curBoard);
      if (_fList.length === 0) {
        const _bn = _curBoard === "chinext" ? "创业板" : (_curBoard === "star" ? "科创板" : "主板");
        filteredBodyHtml = `<div class="gcard ios-v15-card v25-ios-empty"><div class="v25-empty-title">当前分类下暂无${_bn}标的</div><div class="v25-empty-sub">可点上方「全部」或其他板块查看。</div></div>`;
      } else {
        const _keepCodes = new Set(_fList.map((it) => String(it.code || "").replace(/^[01]\./, "")));
        const _wrap = document.createElement("div");
        _wrap.innerHTML = bodyHtml;
        Array.from(_wrap.children).forEach((el) => {
          const codeNode = el.querySelector(".v23-scr-code");
          const c6 = codeNode ? String(codeNode.textContent || "").trim() : "";
          if (c6 && !_keepCodes.has(c6)) el.remove();
        });
        filteredBodyHtml = _wrap.innerHTML;
      }
    }
    return subBar + cmdBar  + '<div class="q5-analysis">' + funnelHtml + lensSummary(u1) + "</div>" + boardBarHtml + `<div class="v23-scr-list">${filteredBodyHtml}</div>`;
  }

  function renderTodayHtml() {
    const d = V15.todayData;
    const subBar = `
      <div class="ios-v15-topstrip is-layered-today">
        <div class="ios-v15-topstrip-utilrow">
          <span class="ios-v15-topstrip-label">今日行动台</span>
          <div class="ios-v15-strip-tools">
            <button type="button" class="ios-btn sm ios-v16-alert-btn" data-v15-action="open-alerts-drawer" aria-label="条件预警">预警<span class="ios-v16-alert-dot ${V15.unreadAlertCount > 0 ? "is-on" : ""}" data-v16-alert-dot>${V15.unreadAlertCount > 0 ? escH(V15.unreadAlertCount > 99 ? "99+" : String(V15.unreadAlertCount)) : ""}</span></button>
            <div class="ios-v25-more-wrap">
              <button type="button" class="ios-btn sm ios-v25-more-btn" data-v15-action="toggle-more-menu" aria-haspopup="menu" aria-expanded="false" aria-label="更多功能">更多 ⋯</button>
              <div class="ios-v25-more-menu" role="menu" hidden>
                <button type="button" class="ios-v25-more-item ${getSseOptIn() ? "is-sse" : ""}" role="menuitem" data-v15-action="open-realtime-sheet" aria-label="实时行情设置">${getSseOptIn() ? "⚡ 实时行情（已开启）" : "实时行情设置"}</button>
                <button type="button" class="ios-v25-more-item" role="menuitem" data-v25-glossary="alpha" aria-label="核心指标说明">? 核心指标说明</button>
                <button type="button" class="ios-v25-more-item" role="menuitem" data-v15-action="open-playbook" aria-label="策略说明">策略说明</button>
              </div>
            </div>
          </div>
        </div>
        <div class="ios-v15-subseg is-full-row" role="tablist" aria-label="今日子视图">
          <button type="button" class="ios-v15-segbtn ${V15.todaySub === "today" ? "active" : ""}" data-v15-tsub="today">今日建议</button>
          <button type="button" class="ios-v15-segbtn ${V15.todaySub === "screener" ? "active" : ""}" data-v15-tsub="screener">选股漏斗</button>
          <button type="button" class="ios-v15-segbtn ${V15.todaySub === "sim" ? "active" : ""}" data-v15-tsub="sim">模拟演练</button>
        </div>
      </div>
    `;
    if (V15.todaySub === "screener") {
      return renderScreenerHtml(subBar);
    }
    if (V15.todaySub === "sim") {
      return subBar + `<div class="ios-v15-sim-banner">虚拟资金演练 · 自动同步「今日」U1 双核精选（最多4只）与 ${escH(HZ_ALLOC_META[hzGetAllocMode()].shortTitle)}，不影响真实持仓。</div>`;
    }
    if (!d) {
      return subBar + `<div class="gcard ios-v15-card"><div class="ios-v15-muted">正在加载今日建议…</div></div>`;
    }
    if (d.ok === false) {
      return subBar + `<div class="gcard ios-v15-card"><div class="ios-v15-muted">加载失败：${escH(d.error || "请稍后重试")}</div><button type="button" class="ios-btn sm" data-v15-action="refresh-today">重新加载</button></div>`;
    }

    const acct = d.account || {};
    const u1 = (d.u1_portfolio && d.u1_portfolio.ok !== false && d.u1_portfolio.today_orders) ? d.u1_portfolio : null;
    const totEq = acct.total_equity != null ? acct.total_equity : acct.total_capital;
    const mktVal = acct.market_value != null ? acct.market_value : 0;

    if (u1) {
      const to = u1.today_orders || {};
      const sells = Array.isArray(to.sells) ? to.sells : [];
      const buys = Array.isArray(to.buys) ? to.buys : [];
      const holds = Array.isArray(to.holds) ? to.holds : [];
      const cands = Array.isArray(u1.ranked_candidates) ? u1.ranked_candidates : [];
      const headline = String(to.summary_headline || "今日无调仓指令，守好现有持仓止损线");
      const m = v23BuildMacroMeta(u1);
      const allocMode = hzGetAllocMode();
      if (u1 && u1.defensive_quotes && typeof u1.defensive_quotes === "object") window.__hzLastDefQuotes = u1.defensive_quotes;
      const _iosTgtAlreadyNorm = Boolean(u1 && u1.alloc_mode === allocMode && u1.macro_dashboard && u1.macro_dashboard.exposure_denominator === "total_equity");
      const _iosRawTgtForPlan = (_iosTgtAlreadyNorm && allocMode === "barbell_75_25") ? Math.min(100, Number(m.tgtExp) / 0.75) : Number(m.tgtExp);
      const allocPlan = hzComputeAllocPlan(totEq, _iosRawTgtForPlan, Number(m.curExp), Number(m.postExp), allocMode);
      if (u1 && u1.alloc_plan && u1.alloc_plan.mode === allocMode) {
        allocPlan.backendTrims = Array.isArray(u1.alloc_plan.barbell_trims) ? u1.alloc_plan.barbell_trims : [];
        allocPlan.t0BondLiquidMv = Number(u1.alloc_plan.t0_bond_liquid_mv || 0);
        allocPlan.bondSellForEq = Number(u1.alloc_plan.bond_sell_for_eq || 0);
        if (Number.isFinite(Number(u1.alloc_plan.cur_eq_pct))) allocPlan.effCurEqPct = Number(u1.alloc_plan.cur_eq_pct);
        if (Number.isFinite(Number(u1.alloc_plan.eff_post_eq_pct))) allocPlan.effPostEqPct = Number(u1.alloc_plan.eff_post_eq_pct);
        if (Array.isArray(u1.alloc_plan.etfs) && u1.alloc_plan.etfs.length) allocPlan.etfs = u1.alloc_plan.etfs;
      }
      const _riskH = holds.filter((h) => { const l = String((h && h.lamp) || "").toLowerCase(); return l === "triggered" || l === "warn" || (h && h.dist_stop_pct != null && Number(h.dist_stop_pct) <= 3); }).length;
      const _sitCue = buildIosSituationalCue(d.session_meta, sells.length, buys.length, _riskH);
      const _iosSigGate = (u1 && u1.signal_gate && u1.signal_gate.badge) ? u1.signal_gate : null;
      const _iosSigGateHtml = _iosSigGate ? `<div class="v25-sync-strip" role="status" data-sig-gate="${escH(_iosSigGate.phase || "")}" style="margin:6px 0 8px;"><span>${_iosSigGate.phase === "INTRADAY_PREVIEW" ? "⏳" : (_iosSigGate.phase === "LATE_CONFIRM" ? "🔔" : "🔒")}</span><span>${escH(_iosSigGate.badge)}${_iosSigGate.beijing_time ? `（北京时间 ${escH(_iosSigGate.beijing_time)}）` : ""}</span></div>` : "";

      v23SyncU1CtxMap(u1);

      const renderU1Sell = (item) => {
        const sid = v23CodeToSecid(item.code);
        const sellType = String(item.sell_type || item.reason_code || "").toUpperCase();
        const isTrim = sellType === "MACRO_TRIM";
        const isDef = Boolean(item.deferred || sellType === "DEFER_SELL" || String(item.status || "").toUpperCase() === "DEFER_SELL");
        const sh = Math.round(num(item.shares, 0));
        const px = num(item.price, 0);
        const est = num(item.est_amount, sh * px);
        const pillCls = isDef ? "is-trim" : (isTrim ? "is-trim" : "is-sell");
        const pillTxt = isDef ? "顺延卖出" : (isTrim ? "风控减仓" : "信号清仓");
        return `
          <div class="ios-v15-act-row v23-ord-row v23-mob-ord is-sell ${isDef ? "is-defer" : ""}">
            <div class="ios-v15-act-main" role="button" tabindex="0" data-v15-open="${escH(sid)}">
              <div class="ios-v15-act-top">
                <span class="v23-act-pill ${pillCls}">${pillTxt}</span>
                <span class="ios-v15-name">${escH(item.name || item.code)}</span>
                <span class="ios-v15-code">${escH(String(item.code || "").replace(/^[01]\./, ""))}</span>
              </div>
              <div class="ios-v15-act-sub">
                <span>现价 <b data-quote-code="${escH(sid)}" data-quote-field="price">${escH(fmtPxWithCur(px, sid))}</b></span>
                <span>· ${sh}股</span>
                <span data-privacy-amount="1">· ${escH(fmtMoney(est))}</span>
              </div>
              ${isDef ? `<div class="v23-deferred-pill">⏸ ${item.t1_locked ? "今日新买（T+1锁仓）· 顺延至次日开盘执行" : "停牌/一字跌停 · 顺延至复牌/开板执行"}</div>` : ""}
              ${item.reason ? `<div class="ios-v15-reason">${escH(item.reason)}</div>` : ""}
            </div>
            ${isDef
              ? `<span class="v23-defer-note">次日开盘顺延</span>`
              : `<button type="button" class="ios-btn sm ios-v15-trade-btn sell"
              ${hzLocked(d) ? "disabled" : ""} data-v15-quick="sell" data-secid="${escH(sid)}" data-name="${escH(item.name || "")}"
              data-price="${escH(String(px || ""))}" data-shares="${escH(String(sh || ""))}">记卖出</button>`}
          </div>
        `;
      };

      const renderU1Buy = (item) => {
        const sid = v23CodeToSecid(item.code);
        const code6 = String(item.code || "").replace(/^[01]\./, "");
        const baseSh = Math.round(num(item.shares, 0));
        const _uiScale = (u1 && u1.alloc_mode === allocMode) ? 1.0 : allocPlan.eqScale;
        const sh = _uiScale < 0.999 ? hzScaleSharesForAlloc(baseSh, sid, _uiScale) : baseSh;
        const px = num(item.price, 0);
        const est = (_uiScale < 0.999 && px > 0) ? (sh * px) : num(item.est_amount, sh * px);
        const starLot = v23IsStarCode(code6);
        const stopRef = Number(item.stop_ref);
        const maxCorr = item.max_corr != null ? Number(item.max_corr) : null;
        const rawTgtW = Number.isFinite(Number(item.target_weight_pct)) ? Number(item.target_weight_pct) : 0;
        const tgtW = rawTgtW * allocPlan.eqScale;
        const _maxSlotW = Math.max(12, Math.ceil((100 * allocPlan.eqScale) / Math.max(1, m.maxSlots || 4)));
        const wtBarW = Math.max(8, Math.min(100, Math.round((tgtW / _maxSlotW) * 100)));
        return `
          <div class="ios-v15-act-row v23-ord-row v23-mob-ord is-buy">
            <div class="ios-v15-act-main" role="button" tabindex="0" data-v15-open="${escH(sid)}">
              <div class="ios-v15-act-top">
                <span class="v23-act-pill is-buy">建仓 · ${tgtW.toFixed(1)}%</span>
                <span class="ios-v15-name">${escH(item.name || code6)}</span>
                <span class="ios-v15-code">${escH(code6)}</span>
                ${item.industry ? `<span class="v25-ind-pill">${escH(item.industry)}</span>` : ""}
                ${item.entry_mode === "fresh" ? `<span class="v25-mode-pill is-fresh">新仓</span>` : (item.entry_mode === "continuation" ? `<span class="v25-mode-pill is-continuation">延续</span>` : "")}
              </div>
              <div class="v23-wt-row">
                <span class="v23-wt-lbl">目标仓位 ${tgtW.toFixed(1)}%</span>
                <div class="v23-wt-track"><div class="v23-wt-fill" style="width:${wtBarW}%"></div></div>
              </div>
              <div class="v23-ord-chips">
                ${v23Render3Lamps(item.sig_flags, item.sig_cnt, true)}
                ${starLot ? `<span class="v23-lot-pill">科创≥200股</span>` : `<span class="v23-lot-pill">A股100股步长</span>`}
                ${Number.isFinite(maxCorr) ? `<span class="v23-corr-pill">相关 ${maxCorr.toFixed(2)}</span>` : ""}
                ${item.proven_badge ? `<span class="ios-v15-proven-tag">${escH(item.proven_badge)}</span>` : ""}
                ${item.caution_breakout ? `<span class="ios-v15-caution-tag">⚠️ 谨防假突破</span>` : ""}
              </div>
              ${item.conflict_warning && item.conflict_warning.message ? `<div class="ios-v15-caution-tag">⚠️ ${escH(item.conflict_warning.message)}</div>` : ""}
              <div class="ios-v15-act-sub">
                <span>现价 <b data-quote-code="${escH(sid)}" data-quote-field="price">${escH(fmtPxWithCur(px, sid))}</b></span>
                <span>· ${sh}股</span>
                <span data-privacy-amount="1">· ${escH(fmtMoney(est))}</span>
              </div>
              ${Number.isFinite(stopRef) && stopRef > 0 ? `<div class="ios-v15-guardline">止损参考 ¥${escH(fmtPx(stopRef, sid))} · 综合分 ${v23FmtBarbellScore(item.barbell_score)}</div>` : ""}
              ${item.reason ? `<div class="ios-v15-reason">${escH(item.reason)}</div>` : ""}
            </div>
            <button type="button" class="ios-btn sm ios-v15-trade-btn buy"
              ${hzLocked(d) ? "disabled" : ""} data-v15-quick="buy" data-secid="${escH(sid)}" data-name="${escH(item.name || "")}"
              data-price="${escH(String(px || ""))}" data-shares="${escH(String(sh || ""))}"
              data-stop="${escH(Number.isFinite(stopRef) && stopRef > 0 ? String(stopRef) : "")}">记买入</button>
          </div>
        `;
      };

      const renderU1Hold = (item) => {
        const sid = v23CodeToSecid(item.code);
        const code6 = String(item.code || "").replace(/^[01]\./, "");
        const stopRef = Number(item.stop_ref);
        const mc = Number(item.max_corr);
        return `
          <div class="ios-v15-act-row v23-ord-row v23-mob-ord is-hold">
            <div class="ios-v15-act-main" role="button" tabindex="0" data-v15-open="${escH(sid)}">
              <div class="ios-v15-act-top">
                <span class="v23-act-pill is-hold">持有 · ${Number(item.weight_pct || 0).toFixed(1)}%</span>
                <span class="ios-v15-name">${escH(item.name || code6)}</span>
                <span class="ios-v15-code">${escH(code6)}</span>
              </div>
              <div class="v23-ord-chips">
                ${v23Render3Lamps(item.sig_flags, item.sig_cnt, true)}
                ${Number.isFinite(stopRef) && stopRef > 0 ? `<span class="v23-stop-chip">止损 ¥${escH(fmtPx(stopRef, sid))}</span>` : ""}
                ${Number.isFinite(mc) && mc >= 0.70 ? `<span class="v23-crowd-pill">拥挤 ${mc.toFixed(2)}</span>` : ""}
              </div>
            </div>
            <button type="button" class="ios-btn sm ios-v15-trade-btn" data-v15-open="${escH(sid)}">看图</button>
          </div>
        `;
      };

      const isSellDef = (s) => Boolean(s && (s.deferred || String(s.sell_type || s.reason_code || s.status || "").toUpperCase() === "DEFER_SELL"));
      const _iosHasBackendAlloc = Boolean(u1 && u1.alloc_plan && u1.alloc_plan.mode === allocMode);
      const _iosLiveTrims = _iosHasBackendAlloc && Array.isArray(u1.alloc_plan.barbell_trims)
        ? u1.alloc_plan.barbell_trims.filter((t) => t && !isSellDef(t) && !t.t1_locked && num(t.shares, 0) > 0 && num(t.price, 0) > 0)
        : [];
      const _iosLiveDefActs = _iosHasBackendAlloc && Array.isArray(u1.alloc_plan.etfs)
        ? u1.alloc_plan.etfs.filter((ef) => {
            if (!ef || num(ef.price, 0) <= 0) return false;
            const act = String(ef.action || "").toUpperCase();
            if (act === "SELL") return num(ef.held_shares, 0) > 0;
            if (act === "BUY") return num(ef.delta_shares != null ? ef.delta_shares : ef.action_shares, 0) >= 100;
            return false;
          })
        : [];
      const hasActionOrders = (sells.filter((s) => !isSellDef(s)).length + buys.length + _iosLiveTrims.length + _iosLiveDefActs.length) > 0;
      const copyPlanTxt = [
        `【浩子搞钱助手 ${(window.HAOZI_VERSION && window.HAOZI_VERSION.short) || 'v31.0'} · ${allocPlan.meta.shortTitle} · 精选4只】${headline}`,
        ...sells.filter(Boolean).map((s) => {
          const sCode = String(s.code || "").replace(/^[01]\./, "");
          const sName = String(s.name || sCode || "--");
          const sSh = Math.round(num(s.shares, 0));
          const sPx = Number.isFinite(Number(s.price)) && Number(s.price) > 0 ? Number(s.price) : "--";
          const sellType = String(s.sell_type || s.reason_code || "SIGNAL_EXIT").toUpperCase();
          const sellLbl = sellType === "DEFER_SELL" ? "顺延卖出" : (sellType === "MACRO_TRIM" ? "风控减仓" : (sellType === "SIGNAL_EXIT" ? "信号清仓" : (sellType === "STOP_LOSS" ? "止损清仓" : "卖出信号")));
          const defTag = isSellDef(s) ? (sellType === "DEFER_SELL" ? "顺延卖出" : `${sellLbl}·顺延`) : sellLbl;
          return `卖出 ${sName}(${sCode}) ${sSh}股 @${sPx} [${defTag}]`;
        }),
        ...buys.filter(Boolean).map((b) => {
          const bCode = String(b.code || "").replace(/^[01]\./, "");
          const bName = String(b.name || bCode || "--");
          const bShRaw = Math.round(num(b.shares, 0));
          const _cScale = (u1 && u1.alloc_mode === allocMode) ? 1.0 : allocPlan.eqScale;
          const bSh = _cScale < 0.999 ? hzScaleSharesForAlloc(bShRaw, v23CodeToSecid(bCode), _cScale) : bShRaw;
          const bPx = Number.isFinite(Number(b.price)) && Number(b.price) > 0 ? Number(b.price) : "--";
          const bW = Number.isFinite(Number(b.target_weight_pct)) ? (Number(b.target_weight_pct) * _cScale).toFixed(1) : "--";
          const bSt = Number.isFinite(Number(b.stop_ref)) && Number(b.stop_ref) > 0 ? Number(b.stop_ref) : "待同步";
          return bSh > 0 ? `买入 ${bName}(${bCode}) ${bSh}股 @${bPx} 目标${bW}% 止损${bSt}` : `跳过 ${bName}(${bCode})（按75%仓位缩放不足一手）`;
        }),
        ..._iosLiveTrims.map((t) => `方案2杠铃减仓 ${String(t.name || t.code)}(${String(t.code || "").replace(/^[01]\./, "")}) ${Math.round(num(t.shares, 0))}股 @${num(t.price, 0) > 0 ? num(t.price, 0) : "--"} [75%上限]`),
        ...allocPlan.etfs.filter((ef) => ef.active || String(ef.action || "").toUpperCase() === "SELL").map((ef) => {
          const act = String(ef.action || "").toUpperCase();
          const dSh = Math.round(num(ef.delta_shares != null ? ef.delta_shares : ef.action_shares, 0));
          if (act === "SELL") return `防守ETF卖出 ${ef.name}(${ef.code}) ${dSh > 0 ? dSh : Math.round(num(ef.held_shares, 0))}份 @${ef.price > 0 ? ef.price : "--"} [${ef.tag || ef.role || "T+0赎回"}]`;
          if (act === "BUY" && dSh >= 100) return `防守ETF买入 ${ef.name}(${ef.code}) ${dSh}份 @${ef.price > 0 ? ef.price : "--"} 目标${ef.pct.toFixed(1)}% [${ef.tag || ef.role || "防御配置"}]`;
          return `防御配置 ${ef.name}(${ef.code}) 目标${ef.pct.toFixed(1)}%${ef.amount > 0 ? ` 约${Math.round(ef.amount)}元` : ""} [${ef.tag || ef.role || "已达标"}]`;
        }),
        ...(_iosSigGate && _iosSigGate.phase === "INTRADAY_PREVIEW" ? ["⏳ 提示：当前为 14:50 前盘中预演期，收盘前信号可能变动"] : []),
      ].join("\n");
      if (!d.actions || typeof d.actions !== "object") d.actions = {};
      d.actions.copy_text = copyPlanTxt;

      const _maxSlotWLabel = Math.max(15, Math.ceil(100 / Math.max(1, m.maxSlots || 4)));
      const _allWarnsIos = Array.from(new Set([
        ...(Array.isArray(u1.warnings) ? u1.warnings : []),
        ...(Array.isArray(d.actions && d.actions.skipped_notes) ? d.actions.skipped_notes : []),
      ].map((x) => String(x || "").trim()).filter(Boolean)));
      const _extraWarnsHtml = _allWarnsIos.length > 1
        ? _allWarnsIos.slice(1).map((w) => `<div class="v25-sync-strip">ℹ️ ${escH(w)}</div>`).join("")
        : "";
      const _iosP1BondNeed = Number(allocPlan.bondSellForEq || 0);
      const _iosP1Banner = (_iosP1BondNeed > 100) ? (() => {
        const _bEfI = (allocPlan.etfs || []).find((x) => x && x.code === "511260") || {};
        const _bShI = Math.round(Number(_bEfI.delta_shares != null ? _bEfI.delta_shares : (_bEfI.action_shares || 0)) || (_bEfI.price > 0 ? Math.floor(_iosP1BondNeed / (_bEfI.price * 100)) * 100 : 100));
        return `<div class="v25-sync-strip" role="status" style="margin-bottom:8px;display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <span>⚡ <b>P1 资金筹措</b>：先 T+0 赎回十年国债ETF 约 ${escH(fmtMoney(_iosP1BondNeed))}</span>
          <button type="button" class="ios-btn sm ios-v15-trade-btn sell" data-v15-quick="sell" data-secid="1.511260" data-name="十年国债ETF" data-price="${_bEfI.price > 0 ? escH(String(_bEfI.price)) : ""}" data-shares="${escH(String(_bShI > 0 ? _bShI : 100))}">先记赎回</button>
        </div>`;
      })() : "";
      const _iosSellCodeSet = new Set(sells.map((s) => String((s && s.code) || "").replace(/^[01]\./, "")));
      const _iosTrimVis = _iosLiveTrims
        .filter((t) => !_iosSellCodeSet.has(String((t && t.code) || "").replace(/^[01]\./, "")))
        .map((t) => Object.assign({}, t, { sell_type: "MACRO_TRIM" }));
      const actionBlock = (_iosP1BondNeed > 100 || sells.length + _iosTrimVis.length + buys.length + holds.length > 0)
        ? [
            _iosP1Banner,
            sells.length ? `<div class="v23-stream-sec is-sell">建议卖出（${sells.length} · 仅触发卖点或风控时离场）</div>` + sells.map(renderU1Sell).join("") : "",
            _iosTrimVis.length ? `<div class="v23-stream-sec is-sell">方案2杠铃减仓（${_iosTrimVis.length} · 进攻轨上限75%）</div>` + _iosTrimVis.map(renderU1Sell).join("") : "",
            buys.length ? `<div class="v23-stream-sec is-buy">建议买入（${buys.length} · 按波动自动配仓 4%–${_maxSlotWLabel}%）</div>` + buys.map(renderU1Buy).join("") : "",
            holds.length ? `<div class="v23-stream-sec is-hold">趋势续持（${holds.length}）</div>` + holds.map(renderU1Hold).join("") : "",
            _extraWarnsHtml,
          ].join("")
        : `<div class="ios-v15-empty">${u1?.calendar_audit?.blocked?"指数待核，暂不生成新买建议。":"本轮没有需要执行的新订单。"}</div>${_extraWarnsHtml}`;

      const iosDefCardHtml = `
        <div class="gcard ios-v15-card v26-def-card">
          <div class="v26-def-head">
            <div class="v26-def-title-wrap">
              <span class="ios-v15-card-title">${allocMode === "barbell_75_25" ? "防御压舱石与闲置泊车" : "闲置资金国债泊车"}</span>
              <span class="v26-def-sub">${allocMode === "barbell_75_25" ? "25% 永固债金 + 闲置泊车 · T+0" : "空槽/防御期自动泊入十年国债 · T+0"}</span>
            </div>
            <span class="v26-def-total-pill">目标 <b>${allocPlan.defTotalPct.toFixed(1)}%</b></span>
          </div>
          <div class="v26-def-list">
            ${allocPlan.etfs.map((ef) => `
              <div class="v26-def-item is-${ef.tone} ${ef.active ? "is-active" : "is-idle"}">
                <div class="v26-def-item-main" role="button" tabindex="0" data-v15-open="${escH(ef.secid)}">
                  <div class="v26-def-item-top">
                    <span class="v26-def-dot is-${ef.tone}" aria-hidden="true"></span>
                    <span class="ios-v15-name">${escH(ef.name)}</span>
                    <span class="ios-v15-code">${escH(ef.code)}</span>
                    <span class="v26-def-tag is-${ef.tone}">${escH(ef.tag)}</span>
                  </div>
                  <div class="v26-def-metrics">
                    <span>目标 <b>${ef.pct.toFixed(1)}%</b></span>
                    <span data-privacy-amount="1">约 <b>${ef.amount > 0 ? escH(fmtMoney(ef.amount)) : "¥0"}</b></span>
                    ${ef.shares > 0 ? `<span><b>${ef.shares}份</b></span>` : ""}
                  </div>
                  <div class="v26-def-note">${escH(ef.note)}</div>
                </div>
                ${(() => {
                  const _efAct = String(ef.action || (ef.active ? "BUY" : "HOLD")).toUpperCase();
                  const _dSh = Number(ef.delta_shares != null ? ef.delta_shares : (ef.action_shares || 0));
                  const _hSh = Number(ef.held_shares || 0);
                  // v31.8.0 P0-7: HOLD or non-positive executable delta NEVER renders a buy/sell button
                  if (_efAct === "HOLD" || (_efAct !== "BUY" && _efAct !== "SELL") || !(Number.isFinite(_dSh) && _dSh > 0)) {
                    return `<button type="button" class="ios-btn sm ios-v15-trade-btn" data-v15-open="${escH(ef.secid)}">${_hSh > 0 ? "已达标" : "看图"}</button>`;
                  }
                  const _isSell = _efAct === "SELL";
                  const _tSh = _isSell ? (_hSh > 0 ? Math.min(_dSh, _hSh) : _dSh) : _dSh;
                  return `<button type="button" class="ios-btn sm ios-v15-trade-btn ${_isSell ? "sell" : "buy"}" data-v15-quick="${_isSell ? "sell" : "buy"}" data-secid="${escH(ef.secid)}" data-name="${escH(ef.name)}" data-price="${ef.price > 0 ? escH(String(ef.price)) : ""}" data-shares="${escH(String(_tSh))}">${_isSell ? "记卖出" : "记买入"}</button>`;
                })()}
              </div>`).join("")}
          </div>
          <div class="v26-def-foot">保留约 3% 机动现金，偏离低于 5% 免折腾 · 场内 T+0 随时切回股票</div>
        </div>`;

      return subBar + `
        <div class="gcard ios-v15-card v23-mob-hero v26-mob-hero is-${m.bTier}" data-alloc-mode="${escH(allocMode)}">
          <div class="v23-mob-hero-top">
            <span class="v26-eng-badge">U1 双核 · 最多4只</span>
            <span class="v23-gate-badge is-${m.bTier}">市场温度 ${Number.isFinite(m.b50) ? m.b50.toFixed(1) + "%" : "--"} · ${m.bTierTxt}</span>
          </div>
          ${hzNotice(d)}
          <div class="v26-mode-switch is-ios" role="tablist" aria-label="今日配置模式切换">
            ${["cash_sweep", "barbell_75_25"].map((mk) => {
              const mm = HZ_ALLOC_META[mk];
              const isAct = allocMode === mk;
              return `<button type="button" role="tab" aria-selected="${isAct ? "true" : "false"}" class="v26-mode-pill ${isAct ? "is-active" : ""}" data-v26-alloc-mode="${mk}">
                <span class="v26-mode-pill-top"><strong>${escH(mk === "cash_sweep" ? "方案1 · 国债泊车" : "方案2 · 75/25杠铃")}</strong></span>
                <span class="v26-mode-pill-sub">${escH(mk === "cash_sweep" ? "100%双核 + 闲置511260" : "75%双核 + 25%债金压舱")}</span>
              </button>`;
            }).join("")}
          </div>
          <div class="v23-vol-strip">
            <span class="v23-vol-lbl">组合波动 <b>${escH(m.pv20)}</b></span>
            <div class="v23-vol-track" aria-label="组合波动控仓线">
              <div class="v23-vol-fill ${m.volThrottle ? "is-hot" : ""}" style="width:${m.pvPctBar}%"></div>
              <div class="v23-vol-cap" style="left:${m.maxSlots === 4 ? 88 : 80}%" title="${m.maxSlots === 4 ? 22 : 20}% 波动控仓线"></div>
            </div>
            ${formatIosSessionPill(d.session_meta, V15._lastTodayFetchAt)}
          </div>
          <div class="v23-mob-headline">${escH(headline)}</div>
          ${_iosSigGateHtml}
          ${_sitCue && _sitCue.text ? `<div class="ios-v208-cue is-${escH(_sitCue.tone || "info")}">${escH(_sitCue.text)}</div>` : ""}
          <div class="v25-funnel-note">${u1?.calendar_audit?.blocked?"基准行情待同步 · 本轮暂不新开仓":`扫描 ${m.uniCnt} 只 → 触发 ${Number((u1.funnel_stats && u1.funnel_stats.sig_triggered_count) || 0)} 只 → 双核精选 ${Number((u1.funnel_stats && u1.funnel_stats.eligible_count != null) ? u1.funnel_stats.eligible_count : (u1.eligible_fresh_count != null ? u1.eligible_fresh_count : cands.length))} 只 · 临近 ${Array.isArray(u1.near_breakouts) ? u1.near_breakouts.length : 0} 只`}</div>
          <div class="v26-alloc-ribbon is-ios" aria-label="目标资金结构">
            <div class="v26-alloc-track">
              ${allocPlan.effPostEqPct > 0.5 ? `<div class="v26-alloc-seg is-eq" style="width:${allocPlan.effPostEqPct.toFixed(1)}%"></div>` : ""}
              ${allocPlan.totalBondPct > 0.5 ? `<div class="v26-alloc-seg is-bond" style="width:${allocPlan.totalBondPct.toFixed(1)}%"></div>` : ""}
              ${allocPlan.totalGoldPct > 0.5 ? `<div class="v26-alloc-seg is-gold" style="width:${allocPlan.totalGoldPct.toFixed(1)}%"></div>` : ""}
              ${allocPlan.cashBufPct > 0.5 ? `<div class="v26-alloc-seg is-cash" style="width:${allocPlan.cashBufPct.toFixed(1)}%"></div>` : ""}
            </div>
            <div class="v26-alloc-legend">
              <span><i class="v26-leg-dot is-eq"></i>A股 ${allocPlan.effPostEqPct.toFixed(0)}%</span>
              <span><i class="v26-leg-dot is-bond"></i>国债 ${allocPlan.totalBondPct.toFixed(1)}%</span>
              ${allocMode === "barbell_75_25" ? `<span><i class="v26-leg-dot is-gold"></i>黄金 ${allocPlan.totalGoldPct.toFixed(1)}%</span>` : ""}
              <span><i class="v26-leg-dot is-cash"></i>现 ${allocPlan.cashBufPct.toFixed(0)}%</span>
            </div>
          </div>
          ${(() => {
            const _isOffRo = Boolean(d._offline_snapshot || d.offline_fallback || d.research_only || u1.research_only);
            if (!_isOffRo || d._hzStage) return "";
            const _snapDt = String(d._snapshot_date || u1.snapshot_date || (d.session_meta && d.session_meta.trade_date) || "").slice(0, 10);
            const _roLbl = (d._offline_snapshot || d.offline_fallback)
              ? `历史只读快照${_snapDt ? `（${_snapDt}）` : ""} · 离线缓存仅供复盘，已禁止一键入账`
              : "研究只读模式 · 基准指数缺失或数据未就绪，已禁止一键入账";
            return `<div class="ios-v15-brake">${escH(_roLbl)}</div>`;
          })()}
          ${(() => {
            const _wkRef = Boolean(u1.wide_kline_refreshing || u1.universe_refreshing || d.wide_kline_refreshing || d.universe_refreshing);
            if (!_wkRef) return "";
            const _wp = d.wide_kline_progress || u1.wide_kline_progress || null;
            const _txt = (_wp && Number(_wp.total) > 0)
              ? `股池缓存更新中 ${Math.min(Number(_wp.done || 0), Number(_wp.total))}/${Number(_wp.total)}…`
              : "股池缓存更新中…";
            return `<div class="v25-warmup-pill" aria-live="polite"><span class="v25-warmup-dot" aria-hidden="true"></span><span>${escH(_txt)}</span></div>`;
          })()}
          ${m.volThrottle ? `<div class="v23-throttle-pill">⚡ 近期波动偏大 · 已自动收紧仓位上限</div>` : ""}
          ${d.degraded_warning ? `<div class="ios-v15-brake">${escH(d.degraded_warning)}</div>` : ""}
          ${m.poolWarn ? `<div class="v25-sync-strip">ℹ️ ${escH(m.poolWarn)}</div>` : ""}
          <div class="v23-mob-kpis">
            <div class="v23-mob-kpi"><span>进攻目标 / 当前</span><b>${allocPlan.effTgtEqPct.toFixed(0)}% / ${m.curExp}%</b></div>
            <div class="v23-mob-kpi"><span>防御 ETF</span><b>${allocPlan.defTotalPct.toFixed(1)}%</b></div>
            <div class="v23-mob-kpi"><span>可用现金</span><b data-privacy-amount="1">${escH(fmtMoney(acct.cash))}</b></div>
          </div>
          <div class="v23-mob-hero-btns">
            ${(() => {
              const _isOffRoBtn = Boolean(d._offline_snapshot || d.offline_fallback || d.research_only || u1.research_only);
              if (!hasActionOrders) return `<button type="button" class="ios-btn sm v23-hero-btn-main" data-v15-quick="buy">+ 记一笔成交</button>`;
              return _isOffRoBtn
                ? `<button type="button" class="ios-btn sm v23-hero-btn-main" data-v15-action="batch-apply" disabled title="历史只读快照已禁止批量入账">历史只读（禁入账）</button>`
                : `<button type="button" class="ios-btn sm ios-v15-quote-buy v23-hero-btn-main" data-v15-action="batch-apply">一键记入持仓</button>`;
            })()}
            <button type="button" class="ios-btn sm v23-hero-btn-sec" data-v23-go-screener="1">选股漏斗 →</button>
          </div>
          <div class="v23-mob-hero-utils">
            <button type="button" class="ios-v15-linkbtn" data-v15-action="edit-capital">改本金</button>
            <button type="button" class="ios-v15-linkbtn" data-v15-action="copy-plan">复制清单</button>
            <button type="button" class="ios-v15-linkbtn" data-v15-action="refresh-today">${V15.loadingToday ? "刷新中..." : "刷新建议"}</button>
            <span class="v23-util-eq" data-privacy-amount="1">总资产 <b data-quote-code="__acct__" data-quote-field="total_equity">${escH(fmtMoney(totEq))}</b></span>
          </div>
        </div>
        <div class="gcard ios-v15-card ios-v15-action-card v23-mob-stream">
          <div class="ios-v15-card-hd">
            <span class="ios-v15-card-title">今日可执行指令流${allocMode === "barbell_75_25" ? " · 75%进攻轨" : ""}</span>
            <span class="ios-v15-muted">缓冲现金 ${allocPlan.cashBufPct.toFixed(0)}%</span>
          </div>
          ${actionBlock}
        </div>
        ${iosDefCardHtml}
        ${v23RenderTop5PreviewHtml(cands, cands.length, u1.near_breakouts)}
      `;
    }

    // Explicit retry card when U1 engine failed to enrich today
    if (d.u1_error) {
      return subBar + `
        <div class="gcard ios-v15-card">
          <div class="ios-v15-brake">⚠️ ${escH(d.degraded_warning || "智能趋势组合正在计算，请稍后刷新重试")}</div>
          <div style="margin-top:12px;">
            <button type="button" class="ios-btn sm ios-v15-quote-buy" data-v15-action="refresh-today">立即重试</button>
          </div>
        </div>`;
    }
    // Legacy fallback when u1_portfolio is unavailable (e.g. offline legacy cache)
    const weather = d.market_weather || {};
    const smart = d.smart_v14 || {};
    const acts = d.actions || {};
    const _isCnBuy = (x) => { const s = String((x && (x.secid || x.code)) || "").trim(); if (!/^(?:0|1)\.\d{6}$|^\d{6}$/.test(s)) return false; const c = s.includes(".") ? s.split(".")[1] : s; return !/^(?:8|4|920|200|900)/.test(c); };
    const sells = (Array.isArray(acts.sell) ? acts.sell : []).filter((x) => x && typeof x === "object");
    const buys = (Array.isArray(acts.buy) ? acts.buy : []).filter((x) => x && typeof x === "object" && _isCnBuy(x));
    const holds = (Array.isArray(acts.hold) ? acts.hold : []).filter((x) => x && typeof x === "object");
    const skipped = Array.isArray(acts.skipped_notes) ? acts.skipped_notes : [];
    const wTone = weather.tone || "neutral";
    const wLabel = weather.label || "大盘观察中";
    const smartLine = smart.headline || smart.plain_advice || smart.plain_reason || "";
    const copyTxt = String(acts.copy_text || "");
    const hasActionOrders = (sells.length + buys.length) > 0;
    const renderLegacyAct = (item, kind) => {
      const code = String(item.secid || item.code || "");
      const name = String(item.name || code);
      const rawShares = Math.abs(num(item.delta_shares != null ? item.delta_shares : (item.shares != null ? item.shares : item.qty), 0));
      const shares = Math.round(rawShares);
      const tagTxt = kind === "sell" ? "卖出" : (kind === "buy" ? "买入" : "持有");
      return `
        <div class="ios-v15-act-row">
          <div class="ios-v15-act-main" role="button" tabindex="0" data-v15-open="${escH(code)}">
            <div class="ios-v15-act-top"><span class="ios-v15-tag ${kind}">${tagTxt}</span><span class="ios-v15-name">${escH(name)}</span><span class="ios-v15-code">${escH(code.replace(/^[01]\./, ""))}</span></div>
            ${item.reason ? `<div class="ios-v15-reason">${escH(item.reason)}</div>` : ""}
          </div>
          ${kind !== "hold" ? `<button type="button" class="ios-btn sm ios-v15-trade-btn ${kind}" data-v15-quick="${kind}" data-secid="${escH(code)}" data-name="${escH(name)}" data-price="${escH(String(item.price || ""))}" data-shares="${escH(String(shares || ""))}">记${tagTxt}</button>` : `<button type="button" class="ios-btn sm ios-v15-trade-btn" data-v15-open="${escH(code)}">看图</button>`}
        </div>
      `;
    };
    const actionBlock = (sells.length + buys.length + holds.length) > 0
      ? [
          sells.length ? `<div class="ios-v15-sec-lbl">先卖（${sells.length}）</div>` + sells.map((x) => renderLegacyAct(x, "sell")).join("") : "",
          buys.length ? `<div class="ios-v15-sec-lbl">再买（${buys.length}）</div>` + buys.map((x) => renderLegacyAct(x, "buy")).join("") : "",
          holds.length ? `<div class="ios-v15-sec-lbl">继续持有（${holds.length}）</div>` + holds.map((x) => renderLegacyAct(x, "hold")).join("") : "",
        ].join("")
      : `<div class="ios-v15-empty">今日暂无需要新下单的标的，拿住现金耐心等信号即可。</div>`;

    return subBar + `
      <div class="gcard ios-v15-card ios-v20-weather ios-v207-hero is-${escH(wTone)}">
        <div class="ios-v20-w-top"><span class="ios-v20-w-dot is-${escH(wTone)}"></span><span class="ios-v20-w-lbl">${escH(wLabel)}</span>${formatIosSessionPill(d.session_meta, V15._lastTodayFetchAt)}</div>
        ${smartLine ? `<div class="ios-v15-smart-hl" style="margin-top:8px;">${escH(smartLine)}</div>` : ""}
        <div class="ios-v207-acct-strip">
          <div class="ios-v207-acct-cell"><span class="ios-v15-k">总资产</span><b data-privacy-amount="1">${escH(fmtMoney(totEq))}</b></div>
          <div class="ios-v207-acct-cell"><span class="ios-v15-k">可用现金</span><b data-privacy-amount="1">${escH(fmtMoney(acct.cash))}</b></div>
          <div class="ios-v207-acct-cell"><span class="ios-v15-k">持仓市值</span><b data-privacy-amount="1">${escH(fmtMoney(mktVal))}</b></div>
        </div>
        <div class="ios-v15-btnrow" style="margin-top:8px;">
          <button type="button" class="ios-btn sm" data-v15-action="edit-capital">改本金</button>
          <button type="button" class="ios-btn sm" data-v15-action="refresh-today">${V15.loadingToday ? "刷新中..." : "刷新建议"}</button>
          ${copyTxt ? `<button type="button" class="ios-btn sm" data-v15-action="copy-plan">复制清单</button>` : ""}
          ${hasActionOrders ? `<button type="button" class="ios-btn sm ios-v15-quote-buy" data-v15-action="batch-apply">一键记入持仓</button>` : ""}
        </div>
      </div>
      <div class="gcard ios-v15-card ios-v15-action-card">
        <div class="ios-v15-card-hd"><span class="ios-v15-card-title">今日行动单</span></div>
        ${actionBlock}
        ${skipped.length ? `<div class="ios-v15-skip">${skipped.slice(0, 3).map((s) => "• " + escH(s)).join("<br>")}</div>` : ""}
      </div>
    `;
  }

  function renderHoldingsHtml() {
    const d = V15.portfolioData;
    const subBar = `
      <div class="ios-v15-topstrip is-holdings-strip">
        <span class="ios-v15-topstrip-label">真实持仓账本</span>
        <div class="ios-v15-strip-tools">
          <button type="button" class="ios-btn sm ios-v16-alert-btn" data-v15-action="open-alerts-drawer" aria-label="条件预警">预警<span class="ios-v16-alert-dot ${V15.unreadAlertCount > 0 ? "is-on" : ""}" data-v16-alert-dot>${V15.unreadAlertCount > 0 ? escH(V15.unreadAlertCount > 99 ? "99+" : String(V15.unreadAlertCount)) : ""}</span></button>
          <div class="ios-v25-more-wrap">
            <button type="button" class="ios-btn sm ios-v25-more-btn" data-v15-action="toggle-more-menu" aria-haspopup="menu" aria-expanded="false" aria-label="更多功能">更多 ⋯</button>
            <div class="ios-v25-more-menu" role="menu" hidden>
              <button type="button" class="ios-v25-more-item ${getSseOptIn() ? "is-sse" : ""}" role="menuitem" data-v15-action="open-realtime-sheet" aria-label="实时行情设置">${getSseOptIn() ? "⚡ 实时行情（已开启）" : "实时行情设置"}</button>
              <button type="button" class="ios-v25-more-item" role="menuitem" data-v25-glossary="alpha" aria-label="核心指标说明">? 核心指标说明</button>
                <button type="button" class="ios-v25-more-item" role="menuitem" data-v15-action="open-playbook" aria-label="策略说明">策略说明</button>
            </div>
          </div>
        </div>
      </div>
    `;
    if (V15.holdingsSub === "sim") {
      return subBar + `<div class="ios-v15-sim-banner">提示：当前为<strong>虚拟资金</strong>模拟练习，不影响真实持仓与资金。</div>`;
    }
    if (!d) {
      return subBar + `<div class="gcard ios-v15-card"><div class="ios-v15-muted">正在加载统一持仓账本与风险诊断中心...</div></div>`;
    }
    if (d.ok === false) {
      return subBar + `
        <div class="gcard ios-v15-card ios-v25-state-card">
          <div class="ios-v25-state-title">${d.load_failed ? "暂时无法读取本地档案" : "暂时无法加载持仓账本"}</div>
          <div class="ios-v15-muted">${escH(d.error || "为保护数据安全已暂停显示默认余额，请点击重试。")}</div>
          <div class="ios-v17-empty-btns" style="margin-top:12px;">
            <button type="button" class="ios-btn sm primary" data-v15-action="refresh-portfolio">重试读取</button>
          </div>
        </div>
      `;
    }

    const acct = d.account || {};
    const positions = (Array.isArray(d.positions) ? d.positions : []).filter((x) => x && typeof x === "object");
    const thList = (Array.isArray(d.trade_history) ? d.trade_history : []).filter((x) => x && typeof x === "object");
    const wlCnt = Math.max(0, Math.round(num(d.watchlist_count, 0)));
    const sentObj = (d.sentinel && typeof d.sentinel === "object" && !Array.isArray(d.sentinel)) ? d.sentinel : { items: Array.isArray(d.sentinel) ? d.sentinel : [] };
    const sentinelItems = (Array.isArray(sentObj.items) ? sentObj.items : []).filter((x) => x && typeof x === "object");
    const todayPnl = Number(acct.today_pnl || 0);
    const todayCls = todayPnl > 0 ? "up" : (todayPnl < 0 ? "down" : "");
    const twrrPct = Number(acct.twrr_pct != null ? acct.twrr_pct : acct.total_pnl_pct);
    const twrrCls = Number.isFinite(twrrPct) ? (twrrPct > 0 ? "up" : (twrrPct < 0 ? "down" : "")) : "";
    const ddPct = num(acct.drawdown_pct, 0);
    const brakeLim = num(acct.brake_limit_pct != null ? acct.brake_limit_pct : -12, -12);
    const ddRatio = Math.min(100, Math.round((Math.abs(ddPct) / Math.max(Math.abs(brakeLim), 1)) * 100));
    const brakeCls = ddRatio >= 85 ? "is-danger" : (ddRatio >= 60 ? "is-warn" : "");

    // Index v23.0 U1 diagnosis + holds + sells by 6-digit code
    const u1 = (d.u1_portfolio && d.u1_portfolio.ok !== false) ? d.u1_portfolio : ((V15.todayData && V15.todayData.u1_portfolio && V15.todayData.u1_portfolio.ok !== false) ? V15.todayData.u1_portfolio : null);
    const diagList = Array.isArray(d.u1_diagnosis) ? d.u1_diagnosis : (u1 && Array.isArray(u1.holdings_diagnosis) ? u1.holdings_diagnosis : []);
    const diagByCode = {};
    for (const dg of diagList) {
      if (dg && dg.code) diagByCode[String(dg.code).replace(/^[01]\./, "")] = Object.assign({}, dg);
    }
    if (u1 && u1.today_orders) {
      for (const hItem of (Array.isArray(u1.today_orders.holds) ? u1.today_orders.holds : [])) {
        if (!hItem || !hItem.code) continue;
        const c = String(hItem.code).replace(/^[01]\./, "");
        diagByCode[c] = Object.assign({}, diagByCode[c] || {}, {
          sig_flags: hItem.sig_flags || (diagByCode[c] && diagByCode[c].sig_flags) || null,
          max_corr_with_book: hItem.max_corr != null ? Number(hItem.max_corr) : null,
          max_corr_peer: hItem.max_corr_peer || "",
          stop_ref: hItem.stop_ref != null ? Number(hItem.stop_ref) : (diagByCode[c] && diagByCode[c].stop_ref),
        });
      }
      for (const sItem of (Array.isArray(u1.today_orders.sells) ? u1.today_orders.sells : [])) {
        if (!sItem || !sItem.code) continue;
        const c = String(sItem.code).replace(/^[01]\./, "");
        const sellType = String(sItem.sell_type || sItem.reason_code || "").toUpperCase();
        const isDefSell = Boolean(sItem.deferred || sellType === "DEFER_SELL" || String(sItem.status || "").toUpperCase() === "DEFER_SELL");
        const _isPartialSell = sellType === "MACRO_TRIM" || sellType === "PARTIAL_SIGNAL_EXIT";
        const _sigShares = Number(sItem.shares || sItem.suggest_shares || 0);
        diagByCode[c] = Object.assign({}, diagByCode[c] || {}, {
          sell_type: sellType || (diagByCode[c] && diagByCode[c].sell_type) || "",
          action: _isPartialSell ? "TRIM" : "SELL",
          shares: Number.isFinite(_sigShares) && _sigShares > 0 ? Math.round(_sigShares) : (diagByCode[c] && diagByCode[c].shares) || null,
          deferred: isDefSell,
          reason: sItem.reason || (diagByCode[c] && diagByCode[c].reason) || "",
        });
      }
    }

    // Build enriched holdings & sort by risk urgency (SELL/TRIGGERED -> TRIM/DEFER/CROWD/WARN -> HOLD/SAFE)
    V15._u1CtxMap = V15._u1CtxMap || {};
    const enriched = positions.map((h) => {
      const rawLamp = String(h.lamp || "SAFE").toUpperCase();
      const lamp = (rawLamp === "TRIGGERED" || rawLamp === "WARN" || rawLamp === "SAFE" || rawLamp === "UNKNOWN") ? rawLamp : "SAFE";
      const hCode = normSecid(h.secid || "");
      const code6 = hCode.replace(/^[01]\./, "");
      const isDefEtf = code6 === "511260" || code6 === "518880";
      const dg = isDefEtf ? null : (diagByCode[code6] || null);
      const pxVal = h.price != null ? h.price : h.live_price;
      const costVal = h.avg_cost != null ? h.avg_cost : h.cost;
      const u1Stop = (dg && Number(dg.stop_ref) > 0) ? Number(dg.stop_ref) : null;
      const stopVal = (h._userCustomStop && Number(h.stop_price) > 0)
        ? Number(h.stop_price)
        : (u1Stop != null ? u1Stop : (h.stop_price != null ? h.stop_price : h.stop_loss));
      if (Number(stopVal) > 0) h._effectiveStop = Number(stopVal);
      const pxNum = (pxVal !== null && pxVal !== undefined && pxVal !== "") ? Number(pxVal) : NaN;
      const _dgDistValid = dg && dg.dist_stop_pct !== null && dg.dist_stop_pct !== undefined && dg.dist_stop_pct !== "" && Number.isFinite(Number(dg.dist_stop_pct));
      const _hBufValid = h.stop_buffer_pct !== null && h.stop_buffer_pct !== undefined && h.stop_buffer_pct !== "" && Number.isFinite(Number(h.stop_buffer_pct));
      const _hBuf2Valid = h.buffer_pct !== null && h.buffer_pct !== undefined && h.buffer_pct !== "" && Number.isFinite(Number(h.buffer_pct));
      const distStop = (_dgDistValid && !h._userCustomStop)
        ? Number(dg.dist_stop_pct)
        : ((Number.isFinite(pxNum) && pxNum > 0 && Number(stopVal) > 0) ? Math.round(((pxNum - Number(stopVal)) / pxNum) * 1000) / 10 : (_hBufValid ? Number(h.stop_buffer_pct) : (_hBuf2Valid ? Number(h.buffer_pct) : NaN)));
      const dgSellType = dg ? String(dg.sell_type || dg.reason_code || "").toUpperCase() : "";
      const dgStatus = dg ? String(dg.status || "").toUpperCase() : "";
      const _isPartialDiag = dgStatus === "MACRO_TRIM" || dgSellType === "MACRO_TRIM" || dgSellType === "PARTIAL_SIGNAL_EXIT";
      const _isExitDiag = dgStatus === "SIGNAL_EXIT" || dgStatus === "STOP_EXIT" || dgStatus === "MELTDOWN_EXIT";
      const u1ActRaw = dg ? String(dg.action || (_isPartialDiag ? "TRIM" : (_isExitDiag ? "SELL" : "HOLD"))).toUpperCase() : "HOLD";
      let u1Act = _isPartialDiag ? "TRIM" : (u1ActRaw === "SELL" || u1ActRaw === "TRIM" ? u1ActRaw : "HOLD");
      const isDef = Boolean(dg && (dg.deferred || dgStatus === "DEFER_SELL" || dgSellType === "DEFER_SELL"));
      const _rawMaxCorr = (dg && dg.max_corr_with_book != null && dg.max_corr_with_book !== "") ? Number(dg.max_corr_with_book) : ((dg && dg.max_corr != null && dg.max_corr !== "") ? Number(dg.max_corr) : null);
      const maxCorr = Number.isFinite(_rawMaxCorr) ? _rawMaxCorr : null;
      const crowdingWarn = Number.isFinite(maxCorr) && maxCorr >= 0.70;
      const _defUserStopBreached = isDefEtf && Number(stopVal) > 0 && Number.isFinite(distStop) && distStop <= 0;
      const stopLamp = isDefEtf
        ? (_defUserStopBreached ? "TRIGGERED" : "SAFE")
        : (lamp === "UNKNOWN" && !Number.isFinite(distStop) ? "UNKNOWN" : ((Number.isFinite(distStop) && distStop <= 0) ? "TRIGGERED" : ((Number.isFinite(distStop) && distStop <= 3) ? "WARN" : lamp)));
      if (stopLamp === "TRIGGERED" && u1Act === "HOLD") u1Act = "SELL";
      const urgRank = isDefEtf ? 3 : ((u1Act === "SELL" && !isDef) || stopLamp === "TRIGGERED"
        ? 0
        : (u1Act === "TRIM" || isDef || crowdingWarn || stopLamp === "WARN" ? 1 : 2));
      const urgCls = urgRank === 0 ? "is-urg-sell" : (urgRank === 1 ? "is-urg-warn" : "is-urg-hold");

      V15._u1CtxMap[hCode] = {
        secid: hCode, code: code6, name: String(h.name || hCode),
        action: u1Act, sell_type: dgSellType, status: dgStatus, deferred: isDef,
        sig_cnt: dg ? dg.sig_cnt : null, sig_flags: dg ? dg.sig_flags : null,
        stop_ref: u1Stop != null ? u1Stop : (Number(stopVal) > 0 ? Number(stopVal) : null),
        dist_stop_pct: Number.isFinite(distStop) ? distStop : null,
        max_corr: maxCorr, max_corr_peer: (dg && dg.max_corr_peer) || "",
        reason: (dg && dg.reason) || "",
      };
      V15._u1CtxMap[code6] = V15._u1CtxMap[hCode];

      return { h, hCode, code6, isDefEtf, dg, pxVal, costVal, stopVal, distStop, u1Act, isDef, maxCorr, crowdingWarn, stopLamp, urgRank, urgCls };
    });

    enriched.sort((a, b) => {
      if (a.urgRank !== b.urgRank) return a.urgRank - b.urgRank;
      const da = Number.isFinite(a.distStop) ? a.distStop : 99;
      const db = Number.isFinite(b.distStop) ? b.distStop : 99;
      return da - db;
    });

    // Unified v25.1 dynamic N-slot (4/6) Exposure + Account Hero Card
    const md = (u1 && u1.macro_dashboard) || {};
    const holdProf = "elite_4s";
    const holdProfLbl = "U1 精选 4 只";
    const maxSlots = Math.min(4, Number.isFinite(Number(md.max_slots)) && Number(md.max_slots) > 0 ? Number(md.max_slots) : 4);
    const aShareEnriched = enriched.filter((it) => !it.isDefEtf);
    const slotCellsHtml = Array.from({ length: maxSlots }, (_, idx) => {
      const it = aShareEnriched[idx];
      if (!it) return `<span class="v23-slot-cell is-empty"></span>`;
      const cls = it.urgRank === 0 ? "is-sell" : (it.urgRank === 1 ? "is-warn" : "is-ok");
      return `<span class="v23-slot-cell ${cls}" title="${escH(it.h.name || it.code6)}"></span>`;
    }).join("");
    const totEqVal = Number(acct.total_equity || 0);
    const aShareMktVal = aShareEnriched.reduce((s, it) => s + Number(it.h.market_value != null ? it.h.market_value : (Number(it.h.shares || 0) * Number(it.pxVal || 0))), 0);
    const curExpPct = Number.isFinite(Number(md.current_exposure_pct)) ? Number(md.current_exposure_pct) : (totEqVal > 0 ? Math.round((aShareMktVal / totEqVal) * 1000) / 10 : 0);
    const hasTgtExp = md.target_exposure_pct != null && md.target_exposure_pct !== "" && Number.isFinite(Number(md.target_exposure_pct));
    const tgtExpPct = hasTgtExp ? Number(md.target_exposure_pct) : null;
    const deadbandPct = hasTgtExp ? Math.min(100, tgtExpPct + 12) : null;
    const overDeadband = hasTgtExp ? (curExpPct > deadbandPct) : false;

    const holdingsHtml = enriched.length
      ? enriched.map((it) => {
          const { h, hCode, code6, isDefEtf, dg, pxVal, costVal, stopVal, distStop, u1Act, isDef, maxCorr, crowdingWarn, stopLamp, urgCls } = it;
          const hp = Number(h.pnl_pct);
          const hCls = Number.isFinite(hp) ? (hp > 0 ? "up" : (hp < 0 ? "down" : "")) : "";
          const actCls = isDefEtf ? "is-hold" : (isDef ? "is-trim" : (u1Act === "SELL" ? "is-sell" : (u1Act === "TRIM" ? "is-trim" : "is-hold")));
          const actTxt = isDefEtf ? (code6 === "511260" ? "防御泊车 · T+0" : "黄金压舱 · T+0") : (isDef ? "DEFER 顺延" : (u1Act === "SELL" ? "SELL 清仓" : (u1Act === "TRIM" ? "TRIM 减仓" : "HOLD 续持")));
          const quickSide = (u1Act === "SELL" || u1Act === "TRIM" || stopLamp === "TRIGGERED") ? "sell" : "buy";
          const _dgSuggestSh = (dg && Number.isFinite(Number(dg.shares)) && Number(dg.shares) > 0) ? Math.round(Number(dg.shares)) : null;
          const _availCapSh = (h.available_shares != null && Number.isFinite(Number(h.available_shares))) ? Math.max(0, Math.round(Number(h.available_shares))) : num(h.shares, 100);
          const quickShares = quickSide === "sell" ? String(_dgSuggestSh != null ? Math.min(_dgSuggestSh, num(h.shares, _dgSuggestSh)) : _availCapSh) : "";
          const bufLabel = Number.isFinite(distStop)
            ? (distStop <= 0 ? `已破止损 ${distStop.toFixed(1)}%` : `止损安全垫 +${distStop.toFixed(1)}%`)
            : "止损安全垫待同步";

          return `
            <div class="gcard ios-v15-card ios-v15-hcard v23-mob-hcard ${urgCls}" data-holding-code="${escH(hCode)}" data-lamp="${escH(stopLamp.toLowerCase())}">
              <div class="ios-v15-h-top">
                <div class="ios-v15-h-title" role="button" tabindex="0" data-v15-open="${escH(h.secid || "")}">
                  <span class="v23-act-pill ${actCls}">${actTxt}</span>
                  <span class="ios-v15-name">${escH(h.name || h.secid)}</span>
                  <span class="ios-v15-code">${escH(code6)}</span>
                  ${(h.industry || (dg && dg.industry) || h.sector) ? `<span class="v25-ind-pill">${escH(h.industry || (dg && dg.industry) || h.sector)}</span>` : ""}
                </div>
                <div class="ios-v15-h-pnl ${hCls}" data-privacy-amount="1" data-quote-code="${escH(hCode)}" data-quote-field="pnl_pct">${fmtPct(h.pnl_pct)}</div>
              </div>
              <div class="v23-ord-chips">
                ${isDefEtf
                  ? `<span class="v23-lamp is-ok">${code6 === "511260" ? "国债避风港 · 免个股止损" : "永固压舱石 · 免个股止损"}</span>`
                  : `${dg ? v23Render3Lamps(dg.sig_flags, dg.sig_cnt, true) : `<span class="v23-lamp is-off">待扫描</span>`}
                     <span class="v23-lamp-badge ${escH(stopLamp.toLowerCase())}" data-quote-code="${escH(hCode)}" data-quote-field="lamp">${stopLamp === "TRIGGERED" ? "触发防守" : (stopLamp === "WARN" ? "接近止损" : "安全运行")}</span>
                     ${crowdingWarn ? `<span class="v23-crowd-pill">⚠️ 同源拥挤 ${maxCorr.toFixed(2)}${dg.max_corr_peer ? " · " + escH(dg.max_corr_peer) : ""}</span>` : ""}
                     ${isDef ? `<span class="v23-lot-pill">⏸ 停牌/跌停顺延</span>` : ""}`}
              </div>
              <div class="v23-hcard-buf">
                ${isDefEtf
                  ? `<div class="v23-hcard-buf-hd"><span>🛡️ 防御 ETF（T+0）：不参与个股止损与大盘熔断清仓，随双轨模式自动调仓</span></div>`
                  : `<div class="v23-hcard-buf-hd">
                      <span data-quote-code="${escH(hCode)}" data-quote-field="buf_label">${escH(bufLabel)}</span>
                      <span data-quote-code="${escH(hCode)}" data-quote-field="buf_px">现价 ${fmtPxWithCur(pxVal, h.secid, h.asset_type, h.region || h.currency)} / 止损 ${fmtPxWithCur(stopVal, h.secid, h.asset_type, h.region || h.currency)}</span>
                    </div>
                    ${renderIosStopBufferBar(distStop, stopLamp, hCode)}`}
              </div>
              <div class="ios-v15-h-grid v23-hcard-grid">
                <div><span class="ios-v15-k">持仓 / 现价</span><div class="ios-v15-v" data-privacy-amount="1" data-quote-code="${escH(hCode)}" data-quote-field="shares_price">${num(h.shares, 0)}${/^crypto\./i.test(String(h.secid || "")) ? "枚" : "股"} · ${fmtPxWithCur(pxVal, h.secid, h.asset_type, h.region || h.currency)}</div></div>
                <div><span class="ios-v15-k">成本价</span><div class="ios-v15-v">${fmtPxWithCur(costVal, h.secid, h.asset_type, h.region || h.currency)}</div></div>
                ${isDefEtf
                  ? `<div><span class="ios-v15-k">风控属性</span><div class="ios-v15-v">T+0 豁免止损</div></div>`
                  : `<div><span class="ios-v15-k">组合止损参考</span><div class="ios-v15-v" data-quote-code="${escH(hCode)}" data-quote-field="stop_buffer">${fmtPxWithCur(stopVal, h.secid, h.asset_type, h.region || h.currency)}${Number.isFinite(distStop) ? ` (${distStop.toFixed(1)}%)` : ""}</div></div>`}
              </div>
              ${!isDefEtf && dg && dg.reason ? `<div class="ios-v15-reason">${escH(dg.reason)}</div>` : ""}
              <div class="v23-hcard-actions">
                <button type="button" class="ios-btn sm" data-v15-open="${escH(h.secid || "")}">看K线</button>
                <button type="button" class="ios-btn sm" data-v15-quick="${quickSide}" data-secid="${escH(h.secid || "")}" data-name="${escH(h.name || "")}" data-price="${escH(String(pxVal || costVal || ""))}" data-shares="${escH(quickShares)}" data-stop="${escH(Number(stopVal) > 0 ? String(stopVal) : "")}">加/减仓</button>
                ${isDefEtf ? "" : `<button type="button" class="ios-btn sm" data-v15-stop="${escH(h.secid || "")}">设止损</button>`}
              </div>
            </div>
          `;
        }).join("")
      : `<div class="gcard ios-v15-card"><div class="ios-v17-empty-box">
          <div class="ios-v15-empty" style="padding:4px 0;">当前暂无持仓记录。记入第一笔成交或导入交割单后，系统将自动跟踪止损与盈亏。</div>
          <div class="ios-v17-empty-btns">
            <button type="button" class="ios-btn sm primary" data-v15-quick="buy" data-secid="" data-name="" data-price="" data-shares="">+ 记第一笔持仓</button>
            <button type="button" class="ios-btn sm" data-v15-action="open-ledger-journal">导入交割单</button>
            <button type="button" class="ios-btn sm" data-v15-jump="pool">去今日看建议</button>
          </div>
        </div></div>`;

    const sentinelHtml = sentinelItems.length
      ? `
        <div class="gcard ios-v15-card">
          <div class="ios-v15-card-hd"><span class="ios-v15-card-title">自动盯盘提醒（${sentinelItems.length}）</span></div>
          <div class="ios-v15-sentinel-list">
            ${sentinelItems.slice(0, 8).map((ev) => {
              const lv = String(ev.level || ev.severity || "P2").toUpperCase();
              return `<div class="ios-v15-sent-row" data-sev="${escH(lv.toLowerCase())}"><span class="ios-v15-sev">${escH(lv)}</span><div class="ios-v15-sent-body"><div class="ios-v15-sent-title">${escH(ev.title || ev.message || "")}</div>${ev.detail ? `<div class="ios-v15-muted">${escH(ev.detail)}</div>` : ""}</div></div>`;
            }).join("")}
          </div>
        </div>
      `
      : "";

    const historyFold = `
      <details class="gcard ios-v15-card ios-v15-fold">
        <summary><span>历史已平仓复盘（${thList.length} 笔）· 自选关注（${wlCnt} 只）</span><span class="ios-v15-fold-arrow">▾</span></summary>
        <div class="ios-v15-preview-list" style="margin-top:8px;">
          ${thList.length ? thList.slice(0, 10).map((t) => {
            const tp = Number(t.pnl_pct || 0);
            const cls = tp > 0 ? "up" : (tp < 0 ? "down" : "");
            return `<div class="ios-v15-prev-row"><span><b>${escH(t.name || t.secid)}</b> <span class="ios-v15-code">${escH(t.date || "")}</span></span><span class="ios-v15-prev-r ${cls}">${fmtPct(tp)}</span></div>`;
          }).join("") : `<div class="ios-v15-muted">暂无历史已平仓记录</div>`}
        </div>
      </details>
    `;

    const isFirstTimeFresh = (d.capital_configured === false) && positions.length === 0 && thList.length === 0;
    if (isFirstTimeFresh) {
      return subBar + `
        <div class="gcard ios-v15-card ios-v25-state-card">
          <div class="ios-v25-state-title">尚未设置本金</div>
          <div class="ios-v15-muted">先设置你的初始本金，或直接导入券商交割单建立真实持仓账本。</div>
          <div class="ios-v17-empty-btns" style="margin-top:14px;">
            <button type="button" class="ios-btn sm primary" data-v15-action="edit-capital">设置本金</button>
            <button type="button" class="ios-btn sm" data-v15-action="open-ledger-journal">导入交割单</button>
          </div>
        </div>
      `;
    }

    const _showRiskGauges = positions.length > 0;
    return subBar + `
      <div class="gcard ios-v15-card v23-mob-hold-hero">
        <div class="ios-v15-toprow v23-hold-headrow">
          <div class="v23-hold-head-left">
            <div class="ios-v15-k">风险诊断中心 · 总资产</div>
            <div class="ios-v15-big v23-hold-eq" data-privacy-amount="1" data-quote-code="__acct__" data-quote-field="total_equity">${escH(fmtMoney(acct.total_equity))}</div>
          </div>
          <div class="ios-v15-weather v23-hold-status-pill" data-tone="${positions.length ? "ok" : "neutral"}">
            <span class="ios-v15-dot"></span>
            <span>${escH(sentObj.status_label || (positions.length ? "自动盯盘中" : "空仓待机"))}</span>
          </div>
        </div>
        <div class="v23-hold-session-row">${formatIosSessionPill(d.session_meta, V15._lastPortfolioFetchAt)}</div>
        <div class="ios-v15-kpis v23-hold-kpis">
          <div class="ios-v15-kpi"><div class="ios-v15-k">今日盈亏</div><div class="ios-v15-v ${todayCls}" data-privacy-amount="1" data-quote-code="__acct__" data-quote-field="today_pnl">${escH(fmtMoney(todayPnl))} (${fmtPct(acct.today_pnl_pct)})</div></div>
          <div class="ios-v15-kpi"><div class="ios-v15-k">累计收益率${termQ("TWRR")}</div><div class="ios-v15-v ${twrrCls}" data-privacy-amount="1" data-quote-code="__acct__" data-quote-field="twrr_pct">${fmtPct(twrrPct)}</div></div>
          <div class="ios-v15-kpi"><div class="ios-v15-k">可用现金</div><div class="ios-v15-v" data-privacy-amount="1">${escH(fmtMoney(acct.cash))}</div></div>
        </div>
        ${(d.degraded_warning || d._offline_snapshot) ? `<div class="ios-v15-brake">${escH(d.degraded_warning || "网络暂不可用，当前显示上次保存的数据")}</div>` : ""}
        ${_showRiskGauges ? `<div class="v23-hold-meter-box">
          <div class="v23-meter-hd">
            <span class="v23-meter-sub">${holdProfLbl} · ${maxSlots}槽仓位仪表</span>
            <span class="v23-slot-pill">${positions.length} / ${maxSlots} 槽</span>
          </div>
          <div class="v23-slot-grid" style="grid-template-columns:repeat(${maxSlots},1fr)" aria-label="${maxSlots}槽占用状态">${slotCellsHtml}</div>
          <div class="v23-meter-nums">
            <span>当前 <b>${curExpPct.toFixed(1)}%</b></span>
            <span>目标 <b>${hasTgtExp ? `${tgtExpPct.toFixed(1)}%` : "待同步"}</b></span>
            <span class="v23-deadband-lbl">${hasTgtExp ? `+12%死区 ${deadbandPct.toFixed(0)}%` : "切「今日」同步目标仓位"}</span>
          </div>
          <div class="v23-meter-track">
            <div class="v23-meter-fill ${overDeadband ? "is-over" : ""}" style="width:${Math.min(100, Math.max(0, curExpPct))}%"></div>
            ${hasTgtExp ? `<div class="v23-meter-marker is-target" style="left:${Math.min(100, Math.max(0, tgtExpPct))}%" title="目标仓位"></div>` : ""}
            ${hasTgtExp ? `<div class="v23-meter-marker is-deadband" style="left:${Math.min(100, Math.max(0, deadbandPct))}%" title="+12% 死区上限"></div>` : ""}
          </div>
          ${md.vol_throttle_active ? `<div class="v23-throttle-pill" style="margin-top:6px;">⚡ 近期波动偏大·已自动控仓 · 组合波动率 ${Number(md.port_vol_20_pct || 0).toFixed(1)}%</div>` : ""}
        </div>
        <div class="ios-v15-brake-bar">
          <div class="ios-v15-brake-hd">
            <span class="ios-v15-k"><span data-quote-code="__acct__" data-quote-field="drawdown_text">总亏损保护：${ddPct.toFixed(1)}% / 上限 ${brakeLim}%</span>${termQ("回撤保护")}</span>
            <button type="button" class="ios-v15-linkbtn" data-v15-action="cashflow">出入金</button>
          </div>
          <div class="ios-v15-brake-track"><div class="ios-v15-brake-fill ${brakeCls}" data-quote-code="__acct__" data-quote-field="drawdown_fill" style="width:${ddRatio}%"></div></div>
        </div>` : ""}
        <div class="v23-hold-actions">
          <button type="button" class="ios-btn sm ios-v15-quote-buy" data-v15-quick="buy" data-secid="" data-name="" data-price="" data-shares="">+ 记买入</button>
          <button type="button" class="ios-btn sm" data-v15-action="open-ledger-journal">导入交割单</button>
          <button type="button" class="ios-btn sm" data-v15-action="refresh-portfolio">${V15.loadingPortfolio ? "刷新中..." : "刷新"}</button>
          <button type="button" class="ios-btn sm" data-v15-action="edit-capital">改本金</button>
        </div>
      </div>
      ${buildIosHoldingsTriageHtml(positions)}
      ${holdingsHtml}
      ${sentinelHtml}
      <details class="gcard ios-v15-card ios-v15-fold">
        <summary><span>净值曲线与风险归因（点击展开）</span><span class="ios-v15-fold-arrow">▾</span></summary>
        <div style="margin-top:8px;">
          ${renderNavBenchmarkCardHtml(d)}
          ${renderAttributionCardHtml(d)}
        </div>
      </details>
      ${historyFold}
    `;
  }

  function injectQuoteV23TrinityBanner(sc) {
    if (!sc) return;
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      const curSid = normSecid((st && st.secid) || "");
      if (!curSid) return;
      const code6 = curSid.replace(/^[01]\./, "");
      const drill = (window.__hzV23QuoteCtx && (normSecid(window.__hzV23QuoteCtx.secid) === curSid || String(window.__hzV23QuoteCtx.code) === code6))
        ? window.__hzV23QuoteCtx
        : null;
      const mapped = (V15._u1CtxMap && (V15._u1CtxMap[curSid] || V15._u1CtxMap[code6])) || null;
      const u1Info = drill || mapped;
      const a = (st && st.analysis && typeof st.analysis === "object") ? st.analysis : null;
      const latest = (a && a.latest && typeof a.latest === "object") ? a.latest : null;

      let stopRef = (u1Info && Number(u1Info.stop_ref) > 0) ? Number(u1Info.stop_ref) : null;
      if (stopRef == null && latest && latest.pre_levels && Number(latest.pre_levels.stop_ref) > 0) {
        stopRef = Number(latest.pre_levels.stop_ref);
      }

      // Sync U1 stop_ref into a.latest.pre_levels.stop_ref when drilling down from Today/Holdings
      if (stopRef != null && latest) {
        if (!latest.pre_levels || typeof latest.pre_levels !== "object") latest.pre_levels = {};
        if (Math.abs(Number(latest.pre_levels.stop_ref || 0) - stopRef) > 1e-4) {
          latest.pre_levels.stop_ref = stopRef;
          if (ctx && typeof ctx.renderMainChart === "function") {
            try { ctx.renderMainChart(); } catch (_) {}
          }
        }
      }

      const isStockDetail = Boolean(sc.querySelector("#quoteHeroCard, .hero-card, #mainChartBox")) && !sc.querySelector("#watchListBox");
      if (!isStockDetail || (!u1Info && stopRef == null)) {
        const stale = sc.querySelector("#iosV23TrinityBanner");
        if (stale) stale.remove();
        return;
      }

      const sf = (u1Info && u1Info.sig_flags) || null;
      const scnt = u1Info ? u1Info.sig_cnt : null;
      const isDefAct = Boolean(u1Info && (u1Info.deferred || String(u1Info.action || "").toUpperCase() === "DEFER_SELL" || String(u1Info.status || "").toUpperCase() === "DEFER_SELL"));
      const act = isDefAct ? "DEFER 顺延" : (u1Info && u1Info.action ? String(u1Info.action).toUpperCase() : "");
      const actCls = isDefAct ? "is-trim" : (act === "SELL" ? "is-sell" : (act === "TRIM" ? "is-trim" : (act === "BUY" ? "is-buy" : "is-hold")));
      const bannerSig = `${curSid}|${act}|${isDefAct ? 1 : 0}|${stopRef || ""}|${JSON.stringify(sf || scnt || "")}`;

      let banner = sc.querySelector("#iosV23TrinityBanner");
      if (banner && banner.dataset.v23Sig === bannerSig) return;
      if (!banner) {
        banner = document.createElement("div");
        banner.id = "iosV23TrinityBanner";
        banner.className = "v23-quote-banner";
        const anchor = sc.querySelector(".hero-card, .gcard, #quoteHeroCard") || sc.firstElementChild;
        if (anchor && anchor.parentNode) {
          anchor.parentNode.insertBefore(banner, anchor.nextSibling);
        } else {
          sc.insertBefore(banner, sc.firstChild);
        }
      }
      banner.dataset.v23Sig = bannerSig;
      banner.innerHTML = `
        <div class="v23-qb-top">
          <span class="v23-qb-title">U1 双核联动</span>
          ${act ? `<span class="v23-act-pill ${actCls}">${escH(act)}</span>` : ""}
          ${stopRef != null ? `<span class="v23-stop-chip">止损线 ¥${escH(fmtPx(stopRef, curSid))}</span>` : ""}
        </div>
        <div class="v23-qb-lamps">
          ${v23Render3Lamps(sf, scnt, false)}
          <span class="v23-qb-legend">双核驭波 · 磐石稳趋</span>
        </div>
      `;
    } catch (_) {}
  }

  function injectQuoteQuickBuy(sc) {
    if (!sc) return;
    const starBtn = sc.querySelector("#btnStarWatch");
    if (!starBtn || !starBtn.parentNode) return;
    if (sc.querySelector("#iosV15QuoteBuyBtn")) return;
    let row = starBtn.closest(".hero-btn-pair");
    if (!row) {
      row = starBtn.parentNode.querySelector(".ios-v15-hero-btns");
      if (!row) {
        row = document.createElement("div");
        row.className = "ios-v15-hero-btns";
        starBtn.parentNode.insertBefore(row, starBtn);
        row.appendChild(starBtn);
      }
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "iosV15QuoteBuyBtn";
    btn.className = "ios-btn sm ios-v15-quote-buy";
    btn.textContent = "+ 记买入";
    btn.addEventListener("click", () => {
      let secid = "", name = "", price = "";
      try {
        const st = window.__haoziIosRangeCtx && window.__haoziIosRangeCtx.getState ? window.__haoziIosRangeCtx.getState() : null;
        if (st) {
          secid = String(st.secid || "");
          const a = st.analysis || {};
          name = String((a.meta && a.meta.name) || st.stockName || secid);
          const q = getQuote(secid, name) || a.quote || {};
          if (q.price != null) price = String(q.price);
        }
      } catch (_) {}
      openQuickTradeSheet({ side: "buy", secid, name, price });
    });
    row.appendChild(btn);
  }

  function openQuickTradeSheet(opts) {
    const openSheet = window.__haoziOpenSheet;
    const closeSheet = window.__haoziCloseSheet;
    if (typeof openSheet !== "function") return;
    let side = opts.side === "sell" ? "sell" : "buy";
    const title = side === "sell" ? "记一笔卖出" : "记一笔买入";
    const getQtMarketMeta = (rawSec) => {
      const s = normSecid(rawSec || "");
      if (/^crypto\./i.test(s)) return { cur: "$", step: "any", mode: "decimal", defSh: 0.01, lbl: "数量（支持小数）" };
      if (/^of\./i.test(s)) return { cur: "¥", step: "any", mode: "decimal", defSh: 100, lbl: "份额（支持小数）" };
      if (/^(105|106|107)\./.test(s)) return { cur: "$", step: "1", mode: "numeric", defSh: 1, lbl: "股数（1股起）" };
      if (/^(116|124)\./.test(s)) {
        let hkLot = 100;
        try {
          if (window.HaoziQuant && typeof window.HaoziQuant.getHkLotSize === "function") {
            const hl = Number(window.HaoziQuant.getHkLotSize(s));
            if (Number.isFinite(hl) && hl > 0) hkLot = hl;
          }
        } catch (_) {}
        return { cur: "HK$", step: String(hkLot), mode: "numeric", defSh: hkLot, lbl: `股数（港股${hkLot}股/手）` };
      }
      if (/^(1\.688|1\.689)/.test(s)) return { cur: "¥", step: "1", mode: "numeric", defSh: 200, lbl: "股数（科创200股起）" };
      if (/^(0\.8|0\.4|0\.92)/.test(s)) return { cur: "¥", step: "1", mode: "numeric", defSh: 100, lbl: "股数（北交100股起）" };
      return { cur: "¥", step: "100", mode: "numeric", defSh: 100, lbl: "股数（整百）" };
    };
    const initMeta = getQtMarketMeta(opts.secid || "");
    const initSharesVal = (opts.shares !== undefined && opts.shares !== null && String(opts.shares).trim() !== "") ? String(opts.shares) : String(initMeta.defSh);
    const bodyHtml = `
      <div class="ios-v15-sheet">
        <div class="ios-v15-form">
          <div class="ios-v15-subseg">
            <button type="button" class="ios-v15-segbtn ${side === "buy" ? "active" : ""}" id="v15QtBuyTab">买入</button>
            <button type="button" class="ios-v15-segbtn ${side === "sell" ? "active" : ""}" id="v15QtSellTab">卖出</button>
          </div>
          <label class="ios-v15-field">
            <span>标的代码（如 600519 / NVDA / BTC）</span>
            <input type="text" id="v15QtSecid" value="${escH(opts.secid || "")}" placeholder="输入代码或 secid">
          </label>
          <label class="ios-v15-field">
            <span>标的名称（可选）</span>
            <input type="text" id="v15QtName" value="${escH(opts.name || "")}" placeholder="留空自动识别">
          </label>
          <div class="ios-v15-row2">
            <label class="ios-v15-field">
              <span style="display:flex;align-items:center;justify-content:space-between;gap:6px"><span id="v15QtPriceLbl">成交价（${initMeta.cur}）</span><button type="button" class="ios-v15-mini-fill" id="v15QtFillLiveBtn">填现价</button></span>
              <input type="number" inputmode="decimal" step="any" id="v15QtPrice" value="${escH(opts.price || "")}" placeholder="如 12.50">
            </label>
            <label class="ios-v15-field">
              <span id="v15QtSharesLbl">${initMeta.lbl}</span>
              <input type="number" inputmode="${initMeta.mode}" step="${initMeta.step}" id="v15QtShares" value="${escH(initSharesVal)}" placeholder="${String(initMeta.defSh)}">
            </label>
          </div>
          <label class="ios-v15-field">
            <span>参考止损价（选填，留空自动计算）</span>
            <input type="number" inputmode="decimal" step="any" id="v15QtStop" value="${escH(opts.stop_price || "")}" placeholder="自动计算">
          </label>
          <div class="ios-v15-sheet-acts">
            <button type="button" class="ios-btn" id="v15QtCancel">取消</button>
            <button type="button" class="ios-btn primary" id="v15QtSubmit">确认记账</button>
          </div>
        </div>
      </div>
    `;
    const bindForm = () => {
      const buyT = document.getElementById("v15QtBuyTab");
      const sellT = document.getElementById("v15QtSellTab");
      if (buyT && sellT) {
        buyT.onclick = () => { side = "buy"; buyT.classList.add("active"); sellT.classList.remove("active"); const t = document.getElementById("sheetTitle"); if (t) t.textContent = "记一笔买入"; };
        sellT.onclick = () => { side = "sell"; sellT.classList.add("active"); buyT.classList.remove("active"); const t = document.getElementById("sheetTitle"); if (t) t.textContent = "记一笔卖出"; };
      }
      const secEl = document.getElementById("v15QtSecid");
      const shEl = document.getElementById("v15QtShares");
      const shLbl = document.getElementById("v15QtSharesLbl");
      const pxLbl = document.getElementById("v15QtPriceLbl");
      const pxEl = document.getElementById("v15QtPrice");
      const fillBtn = document.getElementById("v15QtFillLiveBtn");
      let sharesDirty = false;
      if (shEl) shEl.addEventListener("input", () => { sharesDirty = true; });
      if (secEl && shEl) {
        secEl.addEventListener("input", () => {
          const mm = getQtMarketMeta(secEl.value || "");
          shEl.setAttribute("inputmode", mm.mode);
          shEl.setAttribute("step", mm.step);
          shEl.setAttribute("placeholder", String(mm.defSh));
          if (!sharesDirty) shEl.value = String(mm.defSh);
          if (shLbl) shLbl.textContent = mm.lbl;
          if (pxLbl) pxLbl.textContent = `成交价（${mm.cur}）`;
        });
      }
      if (fillBtn && pxEl) {
        fillBtn.onclick = (ev) => {
          ev.preventDefault();
          const sid = normSecid((secEl && secEl.value) || opts.secid || "");
          const q = sid ? getQuote(sid) : null;
          let px = q ? Number(q.price) : NaN;
          if (!Number.isFinite(px) || px <= 0) {
            try {
              const ctx = window.__haoziIosRangeCtx;
              const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
              if (st && normSecid(st.secid) === sid && st.analysis && st.analysis.quote) px = Number(st.analysis.quote.price);
            } catch (_) {}
          }
          if (!Number.isFinite(px) || px <= 0) { toast("暂未获取到该标的现价，请手动输入"); return; }
          const dec = /^crypto\./i.test(sid) ? (px < 0.0001 ? 8 : (px < 0.01 ? 6 : (px < 1 ? 4 : (px < 1000 ? 3 : 2)))) : (/^of\./i.test(sid) ? 4 : (/^(1\.5|0\.15|0\.16)/.test(sid) ? 3 : 2));
          pxEl.value = px.toFixed(dec);
          try { if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("selection"); } catch (_) {}
        };
      }
      const cancelBtn = document.getElementById("v15QtCancel");
      const subBtn = document.getElementById("v15QtSubmit");
      if (cancelBtn) cancelBtn.onclick = () => { if (typeof closeSheet === "function") closeSheet(); };
      if (subBtn) {
        subBtn.onclick = async () => {
          if (subBtn.disabled) return;
          const rawCode = String((document.getElementById("v15QtSecid") || {}).value || "").trim();
          const name = String((document.getElementById("v15QtName") || {}).value || "").trim();
          const price = Number((document.getElementById("v15QtPrice") || {}).value);
          const rawShares = Number((document.getElementById("v15QtShares") || {}).value);
          const stopRaw = String((document.getElementById("v15QtStop") || {}).value || "").trim();
          const stop_price = stopRaw ? Number(stopRaw) : null;
          if (!rawCode) { toast("请输入股票代码"); return; }
          if (!Number.isFinite(price) || price <= 0 || price > 1000000) { toast("请输入有效成交价（需大于 0 且不超过 100 万）"); return; }
          const normRawQt = normSecid(rawCode);
          const isCrQt = /^crypto\./i.test(normRawQt);
          const isOtcQt = /^of\./i.test(normRawQt);
          const allowDecSh = isCrQt || isOtcQt;
          if (!Number.isFinite(rawShares) || rawShares <= 0 || (!allowDecSh && !Number.isInteger(rawShares))) { toast(allowDecSh ? "数量/份额必须为有效正数" : "股数必须为正整数（不支持小数股）"); return; }
          if (rawShares > 100000000) { toast("单笔股数超出上限，请核对后重试"); return; }
          const shares = allowDecSh ? (Math.round(rawShares * (isCrQt ? 1e6 : 1e4)) / (isCrQt ? 1e6 : 1e4)) : rawShares;
          if (side === "sell") {
            const posList = (V15.portfolioData && Array.isArray(V15.portfolioData.positions)) ? V15.portfolioData.positions : [];
            const normT = normSecid(rawCode);
            const _usKey = (sid) => (/^(105|106|107)\./.test(sid) ? "US:" + sid.slice(4).toUpperCase().replace(/[_-]/g, ".") : sid);
            const normTK = _usKey(normT);
            const held = posList.find((p) => p && _usKey(normSecid(p.secid || p.code)) === normTK);
            const heldSh = held ? Number(held.shares || 0) : 0;
            if (held && Number.isFinite(heldSh) && heldSh > 0 && shares > heldSh) {
              toast(`卖出股数（${shares}）超过当前持仓（${heldSh}股）`);
              return;
            }
          }
          if (stopRaw && (!Number.isFinite(stop_price) || stop_price <= 0)) { toast("请输入有效参考止损价（须为正数）"); return; }
          if (side === "buy" && stopRaw && stop_price >= price) { toast("买入止损价必须低于成交价"); return; }
          subBtn.disabled = true;
          subBtn.textContent = "保存中...";
          try {
            const canonSecid = normSecid(rawCode);
            const payload = { side, secid: canonSecid, name, price, shares, stop_price };
            if (side === "buy") payload.auto_watch = true;
            const res = await postQuickTrade(payload);
            if (res && res.ok !== false) {
              if (typeof closeSheet === "function") closeSheet();
              toast(side === "sell" ? "已记录卖出并更新持仓" : "已记录买入并自动加入自选与盯盘");
              try { if (window.HaoziEventBus) window.HaoziEventBus.emit("portfolio:changed", { source: "ios_v15_ui", side, secid: canonSecid }); } catch (_) {}
              delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
              await refreshAll(false);
              try {
                const nextPos = (V15.portfolioData && Array.isArray(V15.portfolioData.positions)) ? V15.portfolioData.positions : [];
                if (side === "sell") {
                  window.HaoziLiveIsland?.handleHoldingsChanged?.(nextPos, { action: "execute_sell", secid: canonSecid });
                } else {
                  window.HaoziLiveIsland?.refreshNow?.({ force: true, silent: true });
                }
              } catch (_) {}
            } else {
              toast((res && res.error) || "记账失败");
            }
          } catch (e) {
            toast("记账失败：" + String((e && e.message) || e));
          } finally {
            subBtn.disabled = false;
            subBtn.textContent = "确认记账";
          }
        };
      }
    };
    openSheet(title, bodyHtml, { afterRender: bindForm });
  }

  function openCapitalSheet() {
    const openSheet = window.__haoziOpenSheet;
    const closeSheet = window.__haoziCloseSheet;
    if (typeof openSheet !== "function") return;
    const curCap = (V15.todayData && V15.todayData.account && V15.todayData.account.total_capital)
      || (V15.portfolioData && V15.portfolioData.account && V15.portfolioData.account.initial_capital)
      || 200000;
    const bodyHtml = `
      <div class="ios-v15-sheet">
        <div class="ios-v15-form">
          <label class="ios-v15-field">
            <span>计划投入总本金（人民币元，最低 10,000）</span>
            <input type="number" inputmode="numeric" step="1000" min="10000" id="v15CapInput" value="${escH(String(Math.round(num(curCap, 200000))))}">
          </label>
          <div class="ios-v15-sheet-acts">
            <button type="button" class="ios-btn" id="v15CapCancel">取消</button>
            <button type="button" class="ios-btn primary" id="v15CapSave">保存</button>
          </div>
        </div>
      </div>
    `;
    const bindCap = () => {
      const cBtn = document.getElementById("v15CapCancel");
      const sBtn = document.getElementById("v15CapSave");
      if (cBtn) cBtn.onclick = () => { if (typeof closeSheet === "function") closeSheet(); };
      if (sBtn) {
        sBtn.onclick = async () => {
          if (sBtn.disabled) return;
          const cap = Number((document.getElementById("v15CapInput") || {}).value);
          if (!Number.isFinite(cap) || cap < 10000) { toast("总本金须不低于 10,000 元"); return; }
          sBtn.disabled = true; sBtn.textContent = "保存中...";
          try {
            const res = await postQuickTrade({ side: "set_capital", total_capital: cap });
            if (res && res.ok !== false) {
              if (typeof closeSheet === "function") closeSheet();
              toast("已更新总本金为 " + fmtMoney(cap));
              delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
              await refreshAll(false);
            } else {
              toast((res && res.error) || "保存失败");
            }
          } catch (e) {
            toast("保存失败：" + String((e && e.message) || e));
          } finally {
            sBtn.disabled = false; sBtn.textContent = "保存";
          }
        };
      }
    };
    openSheet("设置投资总本金", bodyHtml, { afterRender: bindCap });
  }

  function openStopLossSheet(rawSecid) {
    const openSheet = window.__haoziOpenSheet;
    const closeSheet = window.__haoziCloseSheet;
    if (typeof openSheet !== "function") return;
    const targetSid = normSecid(rawSecid || "");
    const _matchKey = (s) => {
      const n = normSecid(s || "");
      if (/^(105|106|107)\./.test(n)) return "US:" + n.slice(4).toUpperCase().replace(/[_-]/g, ".");
      return n.replace(/^[01]\./, "");
    };
    const targetCode6 = _matchKey(targetSid);
    const positions = (V15.portfolioData && Array.isArray(V15.portfolioData.positions)) ? V15.portfolioData.positions : [];
    const pos = positions.find((p) => {
      if (!p) return false;
      const ps = normSecid(p.secid || p.code || "");
      return ps === targetSid || _matchKey(ps) === targetCode6;
    }) || null;
    if (!pos) { toast("未找到对应持仓记录"); return; }
    const sid = pos.secid || targetSid;
    const name = String(pos.name || targetCode6 || sid);
    const curPx = num(pos.price != null ? pos.price : (pos.live_price != null ? pos.live_price : pos.current_price), 0);
    const costPx = num(pos.avg_cost != null ? pos.avg_cost : (pos.cost != null ? pos.cost : pos.entry_price), 0);
    const curStop = num(pos._effectiveStop != null ? pos._effectiveStop : (pos.stop_price != null ? pos.stop_price : pos.stop_loss), 0);
    const _beRaw = costPx > 0 ? costPx * 1.012 : 0;
    const _bePrec = _beRaw < 0.001 ? 1e8 : (_beRaw < 0.1 ? 1e6 : 1000);
    const beTarget = _beRaw > 0 ? Math.round(_beRaw * _bePrec) / _bePrec : 0;
    const canBreakeven = curPx > 0 && costPx > 0 && curPx > costPx * 1.012;
    const beHint = canBreakeven
      ? `当前已浮盈 >1.2%，可一键上移至保本位 ${fmtPxWithCur(beTarget, sid, pos.asset_type, pos.region || pos.currency)}`
      : "当前未浮盈 >1.2%，不可设保本止损";
    const bodyHtml = `
      <div class="ios-v15-sheet">
        <div class="ios-v15-form">
          <div class="ios-v15-kpis" style="margin-bottom:8px;">
            <div class="ios-v15-kpi"><div class="ios-v15-k">当前价</div><div class="ios-v15-v">${curPx > 0 ? escH(fmtPxWithCur(curPx, sid, pos.asset_type, pos.region || pos.currency)) : "--"}</div></div>
            <div class="ios-v15-kpi"><div class="ios-v15-k">成本价</div><div class="ios-v15-v">${costPx > 0 ? escH(fmtPxWithCur(costPx, sid, pos.asset_type, pos.region || pos.currency)) : "--"}</div></div>
            <div class="ios-v15-kpi"><div class="ios-v15-k">当前止损</div><div class="ios-v15-v">${curStop > 0 ? escH(fmtPxWithCur(curStop, sid, pos.asset_type, pos.region || pos.currency)) : "未设置"}</div></div>
          </div>
          <label class="ios-v15-field">
            <span>自定义目标止损价</span>
            <input type="number" inputmode="decimal" step="any" min="0" id="v15StopInput" value="${escH(curStop > 0 ? String(curStop) : "")}" placeholder="请输入目标止损价">
          </label>
          <div class="ios-v15-form-err" id="v15StopErr" role="alert" aria-live="assertive" hidden></div>
          <div style="margin:6px 0 10px;">
            <button type="button" class="ios-btn sm" id="v15StopBreakevenBtn" ${canBreakeven ? "" : "disabled"} style="width:100%;justify-content:center;">一键保本止损 (+1.2%${beTarget > 0 ? " · " + escH(fmtPx(beTarget, sid)) : ""})</button>
            <div class="ios-v15-muted" id="v15StopBeHint" style="margin-top:4px;">${escH(beHint)}</div>
          </div>
          <div class="ios-v15-sheet-acts">
            <button type="button" class="ios-btn" id="v15StopCancel">取消</button>
            <button type="button" class="ios-btn primary" id="v15StopSave">保存止损</button>
          </div>
        </div>
      </div>
    `;
    const bindStop = () => {
      const cBtn = document.getElementById("v15StopCancel");
      const sBtn = document.getElementById("v15StopSave");
      const beBtn = document.getElementById("v15StopBreakevenBtn");
      const inpEl = document.getElementById("v15StopInput");
      const errEl = document.getElementById("v15StopErr");
      let kbTimer = null;
      const setInlineErr = (msg) => {
        if (!errEl) return;
        const txt = String(msg || "").trim();
        errEl.textContent = txt;
        errEl.hidden = !txt;
      };
      if (inpEl) {
        inpEl.oninput = () => setInlineErr("");
        inpEl.onfocus = () => {
          if (kbTimer) { clearTimeout(kbTimer); kbTimer = null; }
          kbTimer = setTimeout(() => {
            kbTimer = null;
            try {
              if (sBtn && sBtn.isConnected && typeof sBtn.scrollIntoView === "function") {
                sBtn.scrollIntoView({ block: "nearest", behavior: "smooth" });
              } else if (inpEl.isConnected && typeof inpEl.scrollIntoView === "function") {
                inpEl.scrollIntoView({ block: "center", behavior: "smooth" });
              }
            } catch (_) {}
          }, 260);
        };
        inpEl.onblur = () => { if (kbTimer) { clearTimeout(kbTimer); kbTimer = null; } };
      }
      if (cBtn) cBtn.onclick = () => { if (kbTimer) { clearTimeout(kbTimer); kbTimer = null; } if (typeof closeSheet === "function") closeSheet(); };
      if (beBtn) {
        beBtn.onclick = async () => {
          if (beBtn.disabled || !canBreakeven) return;
          beBtn.disabled = true;
          try {
            const res = await postQuickTrade({ side: "lock_breakeven", secid: sid });
            if (res && res.ok !== false) {
              if (RT && RT._cacheMeta) delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
              if (typeof closeSheet === "function") closeSheet();
              toast("已将止损位上移至成本保本位 (+1.2%)");
              try { if (window.HaoziEventBus) window.HaoziEventBus.emit("portfolio:changed", { source: "ios_v15_ui", side: "lock_breakeven", secid: sid }); } catch (_) {}
              await refreshAll(false);
              try { window.HaoziLiveIsland?.refreshNow?.({ force: true, silent: true }); } catch (_) {}
            } else {
              toast((res && res.error) || "保本止损设置失败");
            }
          } catch (e) {
            toast("操作失败：" + String((e && e.message) || e));
          } finally {
            if (beBtn.isConnected) beBtn.disabled = !canBreakeven;
          }
        };
      }
      if (sBtn) {
        sBtn.onclick = async () => {
          if (sBtn.disabled) return;
          const rawStr = String((inpEl && inpEl.value) || "").trim();
          const nextStop = rawStr === "" ? NaN : Number(rawStr);
          if (!Number.isFinite(nextStop) || nextStop <= 0) {
            const msg = "请输入有效的正数止损价";
            setInlineErr(msg);
            toast(msg);
            try { if (inpEl) inpEl.focus(); } catch (_) {}
            return;
          }
          if (curPx > 0 && nextStop >= curPx) {
            const msg = `止损价须低于当前现价 (${fmtPxWithCur(curPx, sid, pos.asset_type, pos.region || pos.currency)})，避免立即触发误报`;
            setInlineErr(msg);
            toast(msg);
            try { if (inpEl) inpEl.focus(); } catch (_) {}
            return;
          }
          setInlineErr("");
          sBtn.disabled = true; sBtn.textContent = "保存中...";
          try {
            const res = await postQuickTrade({ side: "set_stop", secid: sid, stop_price: nextStop });
            if (!res || res.ok === false) {
              toast((res && res.error) || "保存止损失败");
              return;
            }
            pos.stop_price = nextStop;
            pos.stop_loss = nextStop;
            pos._effectiveStop = nextStop;
            pos._userCustomStop = true;
            if (curPx > 0) {
              pos.stop_buffer_pct = ((curPx - nextStop) / curPx) * 100;
              pos.buffer_pct = pos.stop_buffer_pct;
              pos.lamp = curPx <= nextStop ? "TRIGGERED" : (pos.stop_buffer_pct <= 3 ? "WARN" : "SAFE");
            }
            if (RT && RT._cacheMeta) delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
            try { if (window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
            if (typeof closeSheet === "function") closeSheet();
            toast(`已更新 ${name} 止损价为 ${fmtPxWithCur(nextStop, sid, pos.asset_type, pos.region || pos.currency)}`);
            try { if (window.HaoziEventBus) window.HaoziEventBus.emit("portfolio:changed", { source: "ios_v15_ui", side: "set_stop", secid: sid, stop_price: nextStop }); } catch (_) {}
            renderCurrentView({ force: true });
            await refreshAll(false);
            try { window.HaoziLiveIsland?.refreshNow?.({ force: true, silent: true }); } catch (_) {}
          } catch (e) {
            toast("保存失败：" + String((e && e.message) || e));
          } finally {
            if (sBtn.isConnected) { sBtn.disabled = false; sBtn.textContent = "保存止损"; }
          }
        };
      }
    };
    openSheet(`设置止损 · ${name}`, bodyHtml, { afterRender: bindStop });
  }

  function openCashflowSheet() {
    const openSheet = window.__haoziOpenSheet;
    const closeSheet = window.__haoziCloseSheet;
    if (typeof openSheet !== "function") return;
    let cfSide = "deposit";
    const bodyHtml = `
      <div class="ios-v15-sheet">
        <div class="ios-v15-form">
          <div class="ios-v15-subseg">
            <button type="button" class="ios-v15-segbtn active" id="v15CfDepBtn">入金</button>
            <button type="button" class="ios-v15-segbtn" id="v15CfWdrBtn">出金</button>
          </div>
          <label class="ios-v15-field">
            <span>金额（元）</span>
            <input type="number" inputmode="numeric" step="1000" min="1" id="v15CfAmtInput" placeholder="如 20000">
          </label>
          <label class="ios-v15-field">
            <span>备注（选填）</span>
            <input type="text" id="v15CfNoteInput" placeholder="如 转入加仓资金">
          </label>
          <div class="ios-v15-sheet-acts">
            <button type="button" class="ios-btn" id="v15CfCancel">取消</button>
            <button type="button" class="ios-btn primary" id="v15CfSave">确认记录</button>
          </div>
        </div>
      </div>
    `;
    const bindCf = () => {
      const depB = document.getElementById("v15CfDepBtn");
      const wdrB = document.getElementById("v15CfWdrBtn");
      const cBtn = document.getElementById("v15CfCancel");
      const sBtn = document.getElementById("v15CfSave");
      if (depB && wdrB) {
        depB.onclick = () => { cfSide = "deposit"; depB.classList.add("active"); wdrB.classList.remove("active"); };
        wdrB.onclick = () => { cfSide = "withdraw"; wdrB.classList.add("active"); depB.classList.remove("active"); };
      }
      if (cBtn) cBtn.onclick = () => { if (typeof closeSheet === "function") closeSheet(); };
      if (sBtn) {
        sBtn.onclick = async () => {
          if (sBtn.disabled) return;
          const amount = Number((document.getElementById("v15CfAmtInput") || {}).value);
          const note = String((document.getElementById("v15CfNoteInput") || {}).value || "").trim();
          if (!Number.isFinite(amount) || amount <= 0) { toast("请输入大于 0 的金额"); return; }
          sBtn.disabled = true; sBtn.textContent = "保存中...";
          try {
            const res = await postQuickTrade({ side: cfSide, amount, note });
            if (res && res.ok !== false) {
              if (typeof closeSheet === "function") closeSheet();
              toast((cfSide === "deposit" ? "已记录入金 " : "已记录出金 ") + fmtMoney(amount));
              delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
              await refreshAll(false);
            } else {
              toast((res && res.error) || "记录失败");
            }
          } catch (e) {
            toast("记录失败：" + String((e && e.message) || e));
          } finally {
            sBtn.disabled = false; sBtn.textContent = "确认记录";
          }
        };
      }
    };
    openSheet("记录出入金", bodyHtml, { afterRender: bindCf });
  }

  async function openLedgerJournalDrawer(initialTab) {
    const openSheet = window.__haoziOpenSheet;
    const closeSheet = window.__haoziCloseSheet;
    if (typeof openSheet !== "function") return;
    ensureV16Styles();
    const startTab = initialTab === "journal" ? "journal" : "csv";

    const MOOD_LABELS = { calm: "冷静", fomo: "追高/FOMO", greed: "贪婪", fear: "恐惧", anxious: "焦虑" };
    const QUICK_TAGS = ["按计划执行", "严格止损", "追高", "提前卖飞", "扛单未止损", "情绪化交易"];

    const bodyHtml = `
      <div class="ios-v15-sheet" id="v17LedgerJournalRoot">
        <div class="ios-v17-tabs" role="tablist" aria-label="交割单与复盘切换">
          <button type="button" class="ios-v17-tab ${startTab === "csv" ? "active" : ""}" data-v17-lj-tab="csv">交割单 CSV</button>
          <button type="button" class="ios-v17-tab ${startTab === "journal" ? "active" : ""}" data-v17-lj-tab="journal">复盘错题本</button>
        </div>

        <div id="v17PaneCsv" ${startTab === "csv" ? "" : "hidden"}>
          <div class="ios-v15-muted" style="margin-bottom:6px;">支持粘贴券商交割单（逗号/制表符/分号分隔）或选择本地 CSV 文件，预览确认后一键落账。</div>
          <div class="ios-v15-btnrow" style="margin-bottom:8px;">
            <label class="ios-btn sm" style="cursor:pointer;">选择 CSV 文件<input type="file" id="v17CsvFileIn" accept=".csv,.txt,text/csv" style="display:none;"></label>
            <button type="button" class="ios-btn sm" id="v17CsvExportBtn">导出 / 分享 CSV</button>
          </div>
          <textarea id="v17CsvText" class="ios-v17-ta" placeholder="证券代码,证券名称,成交日期,买卖标志,成交价格,成交数量&#10;600519,贵州茅台,2026-05-06,买入,1520.00,100"></textarea>
          <div class="ios-v15-sheet-acts" style="margin-top:8px;">
            <button type="button" class="ios-btn" id="v17CsvPreviewBtn">预览解析</button>
            <button type="button" class="ios-btn primary" id="v17CsvCommitBtn">一键落账</button>
          </div>
          <div id="v17CsvPreviewSlot"></div>
        </div>

        <div id="v17PaneJournal" ${startTab === "journal" ? "" : "hidden"}>
          <div id="v17JournalCoachSlot"><div class="ios-v15-muted">正在加载复盘笔记与错题本汇总...</div></div>
          <div class="ios-v17-jlist" id="v17JournalListSlot"></div>
          <div class="ios-v15-form" style="padding-top:8px;border-top:0.5px solid var(--border-subtle);">
            <div class="ios-v15-row2">
              <label class="ios-v15-field">
                <span>标的代码</span>
                <input type="text" id="v17JCode" placeholder="如 600519">
              </label>
              <label class="ios-v15-field">
                <span>名称</span>
                <input type="text" id="v17JName" placeholder="如 贵州茅台">
              </label>
            </div>
            <div class="ios-v15-row2">
              <label class="ios-v15-field">
                <span>盈亏 %（选填）</span>
                <input type="number" inputmode="decimal" step="0.1" id="v17JPnl" placeholder="如 -3.5 或 8.2">
              </label>
              <label class="ios-v15-field">
                <span>当时情绪</span>
                <select id="v17JMood" class="ios-v16-select">
                  <option value="calm">冷静</option>
                  <option value="fomo">追高 / FOMO</option>
                  <option value="greed">贪婪</option>
                  <option value="fear">恐惧</option>
                  <option value="anxious">焦虑</option>
                </select>
              </label>
            </div>
            <label class="ios-v15-field">
              <span>标签（逗号分隔，点下方快捷添加）</span>
              <input type="text" id="v17JTags" placeholder="如 追高,提前卖飞">
            </label>
            <div class="ios-v17-tagwrap">
              ${QUICK_TAGS.map((t) => `<button type="button" class="ios-v17-tagpill" data-v17-qtag="${escH(t)}">+ ${escH(t)}</button>`).join("")}
            </div>
            <label class="ios-v15-field">
              <span>复盘笔记</span>
              <textarea id="v17JNote" class="ios-v17-ta" style="min-height:66px;" placeholder="记录本次买卖理由、偏离计划的原因以及下次改进点..."></textarea>
            </label>
            <div class="ios-v15-sheet-acts" style="margin-top:8px;">
              <button type="button" class="ios-btn" id="v17LjCloseBtn">关闭</button>
              <button type="button" class="ios-btn primary" id="v17JSaveBtn">保存复盘笔记</button>
            </div>
          </div>
        </div>
      </div>
    `;

    const buildFallbackCsv = () => {
      const rows = [["证券代码", "证券名称", "成交日期", "买卖标志", "成交价格", "成交数量", "盈亏%"]];
      const pd = V15.portfolioData || {};
      (Array.isArray(pd.positions) ? pd.positions : []).forEach((h) => {
        if (!h) return;
        rows.push([String(h.secid || h.code || ""), String(h.name || ""), String(h.entry_date || ""), "买入", String(h.avg_cost != null ? h.avg_cost : (h.cost || "")), String(h.shares || 0), h.pnl_pct != null ? String(h.pnl_pct) : ""]);
      });
      (Array.isArray(pd.trade_history) ? pd.trade_history : []).forEach((t) => {
        if (!t) return;
        rows.push([String(t.secid || t.code || ""), String(t.name || ""), String(t.date || ""), "卖出", String(t.sell_price != null ? t.sell_price : (t.price || "")), String(t.shares || 0), t.pnl_pct != null ? String(t.pnl_pct) : ""]);
      });
      const escCsv = (s) => {
        const v = String(s == null ? "" : s);
        return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
      };
      return "\uFEFF" + rows.map((r) => r.map(escCsv).join(",")).join("\n");
    };

    // [DO_NOT_DELETE] 交割单 CSV 导出路由：优先走原生 HaoziNative.shareFile，规避 WKWebView Blob 下载失效问题
    // [CONTRACT] 仅当非原生环境或桥接失败时降级到 navigator.share / Blob 兜底
    const shareOrDownloadCsv = async (csvStr, filename) => {
      try {
        if (window.HaoziNative && typeof window.HaoziNative.shareFile === "function" && (!window.HaoziNative.isNative || window.HaoziNative.isNative())) {
          const sr = await window.HaoziNative.shareFile(filename, csvStr).catch((err) => ({ ok: false, error: (err && err.message) || "" }));
          if (sr && sr.ok) { toast("已调起系统分享导出交割单 CSV"); return; }
          if (window.HaoziNative.isNative && window.HaoziNative.isNative()) {
            toast((sr && sr.error) || "系统分享导出失败，请稍后重试");
            return;
          }
        }
        const blob = new Blob([csvStr], { type: "text/csv;charset=utf-8;" });
        if (navigator.share && typeof File === "function") {
          const f = new File([blob], filename, { type: "text/csv" });
          if (!navigator.canShare || navigator.canShare({ files: [f] })) {
            await navigator.share({ title: "浩子搞钱助手交割单", files: [f] });
            toast("已调起系统分享导出 CSV");
            return;
          }
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { try { URL.revokeObjectURL(url); a.remove(); } catch (_) {} }, 1200);
        toast("已导出交割单 CSV");
      } catch (_) {
        const copied = await copyTextSafe(csvStr);
        toast(copied ? "已复制交割单 CSV 到剪贴板" : "导出失败，请稍后重试");
      }
    };

    const renderCsvPreview = (res, isCommit) => {
      const slot = document.getElementById("v17CsvPreviewSlot");
      if (!slot) return;
      if (!res || res.ok === false) {
        slot.innerHTML = `<div class="ios-v17-preview-box">${escH((res && res.error) || "解析失败，请检查 CSV 格式")}</div>`;
        return;
      }
      const list = Array.isArray(res.preview) ? res.preview : [];
      const warn = res.warning ? `<div style="color:var(--warn,#fbbf24);margin-bottom:6px;">${escH(res.warning)}</div>` : "";
      const errs = Array.isArray(res.commit_errors) && res.commit_errors.length
        ? `<div style="color:var(--down,#22dfa4);margin-top:6px;">部分异常：${escH(res.commit_errors.slice(0, 3).join("；"))}</div>` : "";
      const skipDup = Number(res.skipped_duplicate_count || 0);
      const dupTxt = skipDup > 0 ? `（跳过重复 ${skipDup} 笔）` : "";
      const head = isCommit
        ? `<div><strong>已落账 ${Number(res.committed_count || 0)} / ${Number(res.imported_count || list.length)} 笔${dupTxt}</strong></div>`
        : `<div><strong>解析成功：共 ${Number(res.imported_count || list.length)} 笔成交${dupTxt}</strong>（点击「一键落账」写入持仓）</div>`;
      const rowsHtml = list.slice(0, 8).map((f) => {
        const sideTxt = String(f.side || "").toUpperCase() === "SELL" ? "卖出" : "买入";
        return `<div style="display:flex;justify-content:space-between;gap:6px;padding:3px 0;border-bottom:0.5px dashed var(--border-subtle);">
          <span>${escH(String(f.date || "").slice(0, 10))} · <b>${escH(f.name || f.code || "")}</b> ${escH(sideTxt)}</span>
          <span class="mono">${escH(String(f.price ?? ""))} × ${escH(String(f.shares ?? ""))}</span>
        </div>`;
      }).join("");
      slot.innerHTML = `<div class="ios-v17-preview-box">${warn}${head}${rowsHtml}${errs}</div>`;
    };

    const loadJournal = async () => {
      const coachSlot = document.getElementById("v17JournalCoachSlot");
      const listSlot = document.getElementById("v17JournalListSlot");
      const api = getApi();
      if (!api || !coachSlot || !listSlot) return;
      try {
        const res = await api("/api/journal/list");
        const coach = (res && res.coach_report) || {};
        const tagStats = Array.isArray(res && res.tag_stats) ? res.tag_stats : [];
        const items = Array.isArray(res && res.items) ? res.items : [];
        const mistakeBook = Array.isArray(res && res.mistake_book) ? res.mistake_book : [];
        const unreviewed = Array.isArray(res && res.unreviewed_trades) ? res.unreviewed_trades : [];
        const bleed = coach.top_bleed_tag;
        const bleedHtml = bleed
          ? `<div style="margin-top:4px;color:var(--warn,#fbbf24);">最大失血标签：<b>${escH(bleed.tag)}</b>（${Number(bleed.count || 0)}笔 · 均盈亏 ${escH(fmtPct(bleed.avg_pnl_pct))} · 胜率 ${escH(String(bleed.win_rate_pct ?? "--"))}%）</div>`
          : "";
        const mistakeHtml = mistakeBook.length
          ? `<div style="margin-top:6px;padding-top:6px;border-top:0.5px dashed var(--border-subtle);">
              <div style="font-weight:700;color:var(--danger,#ff6b86);margin-bottom:4px;">🩸 错题本失血榜（Top ${Math.min(4, mistakeBook.length)}）</div>
              ${mistakeBook.slice(0, 4).map((m) => {
                const avgTxt = m.avg_loss_pct != null ? ` · 均亏 ${escH(fmtPct(m.avg_loss_pct))}` : "";
                const pnlTxt = Number(m.total_pnl || 0) < 0 ? ` · 累亏 ¥${Math.abs(Number(m.total_pnl)).toFixed(0)}` : "";
                return `<div style="display:flex;justify-content:space-between;gap:6px;font-size:12px;padding:2px 0;">
                  <span>#${escH(m.tag)}（亏 ${Number(m.loss_count || 0)}/${Number(m.total_count || m.loss_count || 0)} 笔 · 亏损率 ${escH(String(m.loss_rate_pct ?? "--"))}%）</span>
                  <span class="mono down">${avgTxt}${pnlTxt}</span>
                </div>`;
              }).join("")}
            </div>`
          : "";
        const unrevHtml = unreviewed.length
          ? `<div style="margin-top:6px;padding-top:6px;border-top:0.5px dashed var(--border-subtle);">
              <div style="font-weight:700;color:var(--hz-accent, var(--accent, #6CA6DF));margin-bottom:4px;">📝 待复盘已平仓交易（${unreviewed.length} 笔）</div>
              ${unreviewed.slice(0, 4).map((t) => {
                const pTxt = t.pnl_pct != null && Number.isFinite(Number(t.pnl_pct)) ? fmtPct(Number(t.pnl_pct)) : "";
                return `<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:12px;padding:2px 0;">
                  <span>${escH(String(t.date || "").slice(0, 10))} · <b>${escH(t.name || t.code || "")}</b> <span class="ios-v15-code">${escH(t.code || "")}</span></span>
                  <span class="mono">${escH(pTxt)}</span>
                </div>`;
              }).join("")}
            </div>`
          : "";
        const statsHtml = tagStats.length
          ? `<div class="ios-v17-tagwrap" style="margin-top:6px;">${tagStats.slice(0, 6).map((s) => `<span class="ios-v17-tagpill" style="cursor:default;">${escH(s.tag)} ×${Number(s.count || 0)}${s.avg_pnl_pct != null ? " · " + escH(fmtPct(s.avg_pnl_pct)) : ""}</span>`).join("")}</div>`
          : "";
        coachSlot.innerHTML = `
          <div class="ios-v17-coach">
            <div><strong>错题本诊断（共 ${items.length} 条复盘）</strong></div>
            <div>${escH(coach.summary || "暂无复盘记录，记录每笔交易的情绪与标签即可自动识别失血习惯。")}</div>
            ${coach.mood_impact ? `<div class="ios-v15-muted" style="margin-top:3px;">情绪影响：${escH(coach.mood_impact)}</div>` : ""}
            ${bleedHtml}
            ${mistakeHtml}
            ${unrevHtml}
            ${statsHtml}
          </div>
        `;
        listSlot.innerHTML = items.length
          ? items.slice(0, 12).map((it) => {
              const md = MOOD_LABELS[String(it.mood || "calm").toLowerCase()] || String(it.mood || "冷静");
              const pnlTxt = it.pnl_pct != null && Number.isFinite(Number(it.pnl_pct)) ? fmtPct(Number(it.pnl_pct)) : "";
              const pnlCls = it.pnl_pct != null && Number(it.pnl_pct) > 0 ? "up" : (it.pnl_pct != null && Number(it.pnl_pct) < 0 ? "down" : "");
              const tgs = Array.isArray(it.tags) ? it.tags : [];
              return `<div class="ios-v17-jitem">
                <div style="display:flex;justify-content:space-between;gap:6px;margin-bottom:3px;">
                  <span><b>${escH(it.name || it.code || "通用复盘")}</b> <span class="ios-v15-code">${escH(it.code || "")}</span> · ${escH(md)}</span>
                  ${pnlTxt ? `<span class="mono ${pnlCls}">${escH(pnlTxt)}</span>` : `<span class="ios-v15-muted">${escH(String(it.updated_at || "").slice(0, 10))}</span>`}
                </div>
                ${tgs.length ? `<div style="margin-bottom:3px;">${tgs.map((g) => `<span class="ios-v15-code" style="margin-right:5px;">#${escH(g)}</span>`).join("")}</div>` : ""}
                <div style="white-space:pre-wrap;word-break:break-word;">${escH(it.note_md || "")}</div>
              </div>`;
            }).join("")
          : `<div class="ios-v15-muted" style="text-align:center;padding:6px 0;">还没有复盘笔记，在下方记录第一条交易复盘吧。</div>`;
      } catch (e) {
        coachSlot.innerHTML = `<div class="ios-v15-muted">加载复盘失败：${escH((e && e.message) || "请稍后重试")}</div>`;
      }
    };

    const bindDrawer = () => {
      const root = document.getElementById("v17LedgerJournalRoot");
      const paneCsv = document.getElementById("v17PaneCsv");
      const paneJ = document.getElementById("v17PaneJournal");
      const fileIn = document.getElementById("v17CsvFileIn");
      const csvTa = document.getElementById("v17CsvText");
      const previewBtn = document.getElementById("v17CsvPreviewBtn");
      const commitBtn = document.getElementById("v17CsvCommitBtn");
      const exportBtn = document.getElementById("v17CsvExportBtn");
      const saveBtn = document.getElementById("v17JSaveBtn");
      const closeBtn = document.getElementById("v17LjCloseBtn");
      let journalLoaded = false;

      if (root) {
        root.addEventListener("click", (ev) => {
          const tabBtn = ev.target && ev.target.closest ? ev.target.closest("[data-v17-lj-tab]") : null;
          if (tabBtn) {
            const tab = tabBtn.getAttribute("data-v17-lj-tab");
            root.querySelectorAll("[data-v17-lj-tab]").forEach((b) => b.classList.toggle("active", b === tabBtn));
            if (paneCsv) paneCsv.hidden = tab !== "csv";
            if (paneJ) paneJ.hidden = tab !== "journal";
            if (tab === "journal" && !journalLoaded) { journalLoaded = true; loadJournal(); }
            return;
          }
          const qtag = ev.target && ev.target.closest ? ev.target.closest("[data-v17-qtag]") : null;
          if (qtag) {
            const tg = qtag.getAttribute("data-v17-qtag") || "";
            const inp = document.getElementById("v17JTags");
            if (inp && tg) {
              const parts = String(inp.value || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
              if (!parts.includes(tg)) parts.push(tg);
              inp.value = parts.join(", ");
            }
          }
        });
      }

      let pendingCsvB64 = "";
      let pendingCsvName = "";
      let importing = false;
      let importSeq = 0;
      const MAX_CSV_BYTES = 5 * 1024 * 1024;
      if (fileIn && csvTa) {
        csvTa.addEventListener("input", () => {
          if (String(csvTa.value || "").trim()) {
            pendingCsvB64 = "";
            pendingCsvName = "";
          }
        });
        fileIn.onchange = () => {
          const f = fileIn.files && fileIn.files[0];
          fileIn.value = "";
          if (!f) return;
          if (f.size > MAX_CSV_BYTES) {
            toast("CSV 文件不能超过 5MB，请拆分后导入");
            return;
          }
          const reader = new FileReader();
          reader.onload = () => {
            pendingCsvB64 = String(reader.result || "");
            pendingCsvName = String(f.name || "broker.csv");
            csvTa.value = "";
            csvTa.placeholder = `已加载文件：${pendingCsvName}（支持 GBK / UTF-8），直接点击「预览解析」或「一键落账」`;
            toast(`已加载 ${pendingCsvName}（支持 GBK），请点击「预览解析」或「一键落账」`);
          };
          reader.onerror = () => {
            pendingCsvB64 = "";
            pendingCsvName = "";
            toast("读取 CSV 文件失败，请重新选择或直接粘贴文本");
          };
          reader.readAsDataURL(f);
        };
      }

      const runImport = async (commitFlag, btnEl) => {
        const api = getApi();
        if (!api || !btnEl || importing || btnEl.disabled) return;
        const txt = String((csvTa && csvTa.value) || "").trim();
        if (!txt && !pendingCsvB64) { toast("请先粘贴或选择券商交割单 CSV"); return; }
        importing = true;
        const mySeq = ++importSeq;
        const oldLbl = btnEl.textContent;
        if (previewBtn) previewBtn.disabled = true;
        if (commitBtn) commitBtn.disabled = true;
        btnEl.textContent = commitFlag ? "落账中..." : "解析中...";
        try {
          const payload = txt
            ? { csv_text: txt, commit: Boolean(commitFlag) }
            : { csv_b64: pendingCsvB64, commit: Boolean(commitFlag) };
          const res = await api("/api/ledger/import_csv", {
            method: "POST",
            body: JSON.stringify(payload),
          });
          if (mySeq !== importSeq || !document.getElementById("v17PaneCsv")) return;
          renderCsvPreview(res, commitFlag);
          const skipDup = Number((res && res.skipped_duplicate_count) || 0);
          if (commitFlag && res && res.ok !== false && Number(res.committed_count || 0) > 0) {
            toast(`已落账 ${Number(res.committed_count)} 笔交割单${skipDup > 0 ? `（跳过重复 ${skipDup} 笔）` : ""}`);
            delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
            await refreshAll(false);
          } else if (commitFlag && res && res.ok !== false && skipDup > 0) {
            toast(`全部 ${skipDup} 笔已落账过，已自动去重跳过`);
          } else if (!commitFlag && res && res.ok !== false) {
            toast(`解析完成：${Number(res.imported_count || 0)} 笔`);
          }
        } catch (e) {
          if (mySeq === importSeq) toast("交割单导入失败：" + String((e && e.message) || e));
        } finally {
          importing = false;
          if (previewBtn && previewBtn.isConnected) previewBtn.disabled = false;
          if (commitBtn && commitBtn.isConnected) commitBtn.disabled = false;
          if (btnEl && btnEl.isConnected) btnEl.textContent = oldLbl;
        }
      };

      if (previewBtn) previewBtn.onclick = () => runImport(false, previewBtn);
      if (commitBtn) commitBtn.onclick = () => runImport(true, commitBtn);

      if (exportBtn) {
        exportBtn.onclick = async () => {
          if (exportBtn.disabled) return;
          const oldLbl = exportBtn.textContent;
          exportBtn.disabled = true;
          exportBtn.textContent = "导出中...";
          try {
            let csvOut = "";
            const api = getApi();
            if (api) {
              try {
                const res = await api("/api/ledger/export_csv");
                if (typeof res === "string" && res.trim()) csvOut = res;
                else if (res && typeof res === "object") csvOut = String(res.csv_text || res.csv || res.content || "");
              } catch (_) {}
            }
            if (!csvOut.trim()) csvOut = buildFallbackCsv();
            const dStr = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
            await shareOrDownloadCsv(csvOut, `haozi_ledger_${dStr}.csv`);
          } finally {
            exportBtn.disabled = false;
            exportBtn.textContent = oldLbl;
          }
        };
      }

      if (saveBtn) {
        saveBtn.onclick = async () => {
          const api = getApi();
          if (!api || saveBtn.disabled) return;
          const noteEl = document.getElementById("v17JNote");
          const codeEl = document.getElementById("v17JCode");
          const nameEl = document.getElementById("v17JName");
          const pnlEl = document.getElementById("v17JPnl");
          const moodEl = document.getElementById("v17JMood");
          const tagsEl = document.getElementById("v17JTags");
          const note_md = String((noteEl && noteEl.value) || "").trim();
          const tags = String((tagsEl && tagsEl.value) || "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
          if (!note_md && !tags.length) { toast("请填写复盘笔记或至少选择一个标签"); return; }
          const rawPnl = String((pnlEl && pnlEl.value) || "").trim();
          const pnl_pct = rawPnl !== "" && Number.isFinite(Number(rawPnl)) ? Number(rawPnl) : null;
          saveBtn.disabled = true;
          saveBtn.textContent = "保存中...";
          try {
            const res = await api("/api/journal/save", {
              method: "POST",
              body: JSON.stringify({
                trade_id: `j_${Date.now()}`,
                code: String((codeEl && codeEl.value) || "").trim(),
                name: String((nameEl && nameEl.value) || "").trim(),
                mood: String((moodEl && moodEl.value) || "calm"),
                tags,
                pnl_pct,
                note_md,
              }),
            });
            if (res && res.ok !== false) {
              toast("已保存复盘笔记");
              if (noteEl) noteEl.value = "";
              if (pnlEl) pnlEl.value = "";
              if (tagsEl) tagsEl.value = "";
              await loadJournal();
            } else {
              toast((res && res.error) || "保存复盘失败");
            }
          } catch (e) {
            toast("保存复盘失败：" + String((e && e.message) || e));
          } finally {
            saveBtn.disabled = false;
            saveBtn.textContent = "保存复盘笔记";
          }
        };
      }

      if (closeBtn) {
        closeBtn.onclick = () => { if (typeof closeSheet === "function") closeSheet(); };
      }

      if (startTab === "journal") { journalLoaded = true; loadJournal(); }
    };

    openSheet("交割单与复盘错题本", bodyHtml, { afterRender: bindDrawer });
  }

  function computeRenderSig(tab) {
    if (tab === "pool") return `pool:${V15.todaySub}:${V15.screenerMode}:${V15.screenerFilter}:${V15.screenerBoard}:${V15.mode}:${V15._todayVer}:${V15.loadingToday ? 1 : 0}:${getSseOptIn() ? 1 : 0}:${RT.sseDegraded ? 1 : 0}`;
    if (tab === "monitor") return `monitor:${V15.holdingsSub}:${V15._holdVer}:${V15.loadingPortfolio ? 1 : 0}:${getSseOptIn() ? 1 : 0}:${RT.sseDegraded ? 1 : 0}`;
    return `${tab}:none`;
  }

  function renderCurrentView(opts) {
    ensureV16Styles();
    ensurePulseRibbon();
    const sc = document.getElementById("iosScroll");
    if (!sc) return;
    const force = Boolean(opts && opts.force);
    V15._mutating = true;
    try {
      const tab = getActiveTab();
      const sig = computeRenderSig(tab);
      const tabSwitched = V15._lastStaggerTab !== tab;
      if (tab === "pool") {
        const prevMount = document.getElementById("iosV15Mount");
        const m = ensureMount(sc);
        const inFunnel=V15.todaySub==="screener";
        const stableKey=inFunnel ? JSON.stringify([V15.screenerMode,V15.screenerFilter,V15.screenerBoard,V15.todayData?._hzStage,lensKey(V15.todayData?.u1_portfolio)]) : "";
        const sameFunnel=inFunnel && m._lensKey===stableKey && m.querySelector(".v25-sand-funnel");
        if(sameFunnel){
          const t=m.querySelector(".lens-log span"), time=V15.todayData?.u1_portfolio?._lensTime;
          if(t && time)t.textContent="读取 "+time+" · 报价独立更新";
        }
        if (!sameFunnel && (force || !prevMount || prevMount !== m || !m.childElementCount || V15._lastRenderedSig !== sig)) {
          const keepScroll = sc.scrollTop;
          m.innerHTML = renderTodayHtml();
          m._lensKey=stableKey;
          mountV25SandFunnelIn(m);
          V15._lastRenderedSig = sig;
          if (keepScroll > 0 && Math.abs(sc.scrollTop - keepScroll) > 2) sc.scrollTop = keepScroll;
          if (QUOTE_STORE.size) patchQuotesInPlace(null, null);
        }
        setLegacyHidden(sc, V15.todaySub === "today" || (V15.todaySub === "screener" && V15.screenerMode !== "legacy"));
        const oldPoolSeg = sc.querySelector('.seg[aria-label*="选股"], .seg[aria-label*="领航"]');
        if (oldPoolSeg) oldPoolSeg.classList.add("ios-v15-hidden");
        if (tabSwitched) {
          V15._lastStaggerTab = tab;
          if (typeof window.__haoziTriggerV184Stagger === "function") window.__haoziTriggerV184Stagger(sc);
        }
        if (!(opts && opts.skipAutoFetch) && (V15.todaySub === "today" || (V15.todaySub === "screener" && V15.screenerMode !== "legacy")) && (RT._todayDirty || !V15.todayData) && !V15.loadingToday) {
          RT._todayDirty = false;
          fetchToday().then(() => renderCurrentView({ force: true })).catch(() => {});
        }
      } else if (tab === "monitor") {
        const prevMount = document.getElementById("iosV15Mount");
        const m = ensureMount(sc);
        if (force || !prevMount || prevMount !== m || !m.childElementCount || V15._lastRenderedSig !== sig) {
          const keepScroll = sc.scrollTop;
          m.innerHTML = renderHoldingsHtml();
          V15._lastRenderedSig = sig;
          if (keepScroll > 0 && Math.abs(sc.scrollTop - keepScroll) > 2) sc.scrollTop = keepScroll;
          if (QUOTE_STORE.size) patchQuotesInPlace(null, null);
        }
        setLegacyHidden(sc, V15.holdingsSub === "holdings");
        const oldSeg = sc.querySelector("#v90RiskSeg");
        if (oldSeg) oldSeg.classList.add("ios-v15-hidden");
        if (tabSwitched) {
          V15._lastStaggerTab = tab;
          if (typeof window.__haoziTriggerV184Stagger === "function") window.__haoziTriggerV184Stagger(sc);
        }
        if (!(opts && opts.skipAutoFetch) && V15.holdingsSub === "holdings" && (RT._portfolioDirty || !V15.portfolioData) && !V15.loadingPortfolio) {
          RT._portfolioDirty = false;
          fetchPortfolio().then(() => renderCurrentView({ force: true })).catch(() => {});
        }
      } else if (tab === "quote") {
        removeMount();
        V15._lastRenderedSig = sig;
        V15._lastStaggerTab = tab;
        setLegacyHidden(sc, false);
        injectQuoteQuickBuy(sc);
        injectQuoteV23TrinityBanner(sc);
      } else {
        removeMount();
        V15._lastStaggerTab = tab;
        V15._lastRenderedSig = sig;
        setLegacyHidden(sc, false);
      }
      syncSseStream();
    } finally {
      if (V15._mo && typeof V15._mo.takeRecords === "function") {
        V15._mo.takeRecords();
      }
      V15._mutating = false;
    }
  }

  /* ---------- V18.5.0 Four-Tier Realtime Scheduler & Zero-Flicker Patch ---------- */
  function isAutoRefreshDisabled() {
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      if (st && st.settings && st.settings.auto_refresh === false) return true;
    } catch (_) {}
    return false;
  }

  function isCnMarketOpenNow() {
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      const ms = st && st.marketStatus;
      if (ms && typeof ms.is_open === "boolean") {
        const rawTs = ms._fetchedAt != null ? ms._fetchedAt : (ms.fetchedAt != null ? ms.fetchedAt : (ms.updatedAt != null ? ms.updatedAt : ms.ts));
        let ts = NaN;
        if (typeof rawTs === "number") {
          if (Number.isFinite(rawTs) && rawTs > 0) ts = rawTs < 1e12 ? rawTs * 1000 : rawTs;
        } else if (typeof rawTs === "string") {
          const s = rawTs.trim();
          if (s) {
            const asNum = Number(s);
            if (Number.isFinite(asNum) && asNum > 0) {
              ts = asNum < 1e12 ? asNum * 1000 : asNum;
            } else {
              ts = Date.parse(s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2}(?::\d{2})?)$/, (_, d, h, rest) => `${d}T${h.padStart(2, "0")}:${rest}+08:00`));
            }
          }
        }
        if (!Number.isFinite(ts) || ts <= 0) {
          if (ms !== RT._lastMarketStatusRef) {
            RT._lastMarketStatusRef = ms;
            RT._lastMarketStatusAt = Date.now();
          }
          ts = RT._lastMarketStatusAt;
        }
        if (Date.now() - ts <= 180000) {
          return ms.is_open;
        }
      }
    } catch (_) {}
    try {
      const cal = window.HaoziMarketCalendar || {};
      const cn = new Date(Date.now() + 8 * 3600000);
      const day = cn.getUTCDay();
      if (day === 0 || day === 6) return false;
      const cnDateStr = cn.toISOString().slice(0, 10);
      if (cal.CN_HOLIDAYS && cal.CN_HOLIDAYS.has(cnDateStr)) return false;
      const mins = cn.getUTCHours() * 60 + cn.getUTCMinutes();
      return (mins >= 9 * 60 + 15 && mins <= 11 * 60 + 32) || (mins >= 12 * 60 + 58 && mins <= 15 * 60 + 5);
    } catch (_) {
      return false;
    }
  }

  function _iosSecidRegion(raw) {
    const s = String(raw || "").trim();
    if (/^crypto\./i.test(s)) return "CRYPTO";
    if (/^(100|105|106|107)\./.test(s)) return "US";
    if (/^(116|124)\./.test(s)) return "HK";
    return "CN";
  }

  const _IOS_FALLBACK_US_HOL = new Set([
    "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25",
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  ]);
  const _IOS_FALLBACK_US_HALF = new Set(["2025-07-03", "2025-11-28", "2025-12-24", "2026-11-27", "2026-12-24", "2027-11-26"]);
  const _IOS_FALLBACK_HK_HOL = new Set([
    "2025-01-01", "2025-01-29", "2025-01-30", "2025-01-31", "2025-04-04", "2025-04-18", "2025-04-21", "2025-05-01", "2025-05-05", "2025-07-01", "2025-10-01", "2025-10-07", "2025-10-29", "2025-12-25", "2025-12-26",
    "2026-01-01", "2026-02-17", "2026-02-18", "2026-02-19", "2026-04-03", "2026-04-06", "2026-04-07", "2026-05-01", "2026-05-25", "2026-06-19", "2026-07-01", "2026-09-26", "2026-10-01", "2026-10-19", "2026-12-25",
    "2027-01-01", "2027-02-08", "2027-02-09", "2027-03-26", "2027-03-29", "2027-04-05", "2027-05-01", "2027-05-13", "2027-06-09", "2027-07-01", "2027-09-16", "2027-10-01", "2027-10-08", "2027-12-27",
  ]);
  const _IOS_FALLBACK_HK_HALF = new Set(["2025-01-28", "2025-12-24", "2025-12-31", "2026-02-16", "2026-12-24", "2026-12-31", "2027-02-05", "2027-12-24", "2027-12-31"]);

  function _iosIsRegionOpen(region) {
    if (region === "CRYPTO") return true;
    if (region === "CN") return isCnMarketOpenNow();
    const cal = window.HaoziMarketCalendar || {};
    const usHol = cal.US_HOLIDAYS || _IOS_FALLBACK_US_HOL;
    const usHalf = cal.US_HALF_DAYS || _IOS_FALLBACK_US_HALF;
    const hkHol = cal.HK_HOLIDAYS || _IOS_FALLBACK_HK_HOL;
    const hkHalf = cal.HK_HALF_DAYS || _IOS_FALLBACK_HK_HALF;
    const now = new Date();
    if (region === "US") {
      try {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
        }).formatToParts(now);
        const wd = (parts.find((x) => x.type === "weekday") || {}).value || "";
        if (wd === "Sat" || wd === "Sun") return false;
        const uY = (parts.find((x) => x.type === "year") || {}).value || "";
        const uM = (parts.find((x) => x.type === "month") || {}).value || "";
        const uD = (parts.find((x) => x.type === "day") || {}).value || "";
        const etDateStr = (uY && uM && uD) ? `${uY}-${uM}-${uD}` : "";
        if (etDateStr && usHol.has(etDateStr)) return false;
        const hh = Number((parts.find((x) => x.type === "hour") || {}).value || 0) % 24;
        const mm = Number((parts.find((x) => x.type === "minute") || {}).value || 0);
        const mins = hh * 60 + mm;
        const closeMins = (etDateStr && usHalf.has(etDateStr)) ? (13 * 60 + 5) : (16 * 60 + 5);
        return mins >= 9 * 60 + 25 && mins <= closeMins;
      } catch (_) {
        const y = now.getUTCFullYear();
        const mar1Dow = new Date(Date.UTC(y, 2, 1)).getUTCDay();
        const dstStartUtc = Date.UTC(y, 2, 1 + ((7 - mar1Dow) % 7) + 7, 7, 0, 0);
        const nov1Dow = new Date(Date.UTC(y, 10, 1)).getUTCDay();
        const dstEndUtc = Date.UTC(y, 10, 1 + ((7 - nov1Dow) % 7), 6, 0, 0);
        const etOffsetH = (now.getTime() >= dstStartUtc && now.getTime() < dstEndUtc) ? -4 : -5;
        const et = new Date(now.getTime() + etOffsetH * 3600000);
        const d = et.getUTCDay();
        if (d === 0 || d === 6) return false;
        const etDateStr = et.toISOString().slice(0, 10);
        if (usHol.has(etDateStr)) return false;
        const mins = et.getUTCHours() * 60 + et.getUTCMinutes();
        const closeMins = usHalf.has(etDateStr) ? (13 * 60 + 5) : (16 * 60 + 5);
        return mins >= 9 * 60 + 25 && mins <= closeMins;
      }
    }
    try {
      const hk = new Date(now.getTime() + 8 * 3600000);
      const day = hk.getUTCDay();
      if (day === 0 || day === 6) return false;
      const hkDateStr = hk.toISOString().slice(0, 10);
      if (hkHol.has(hkDateStr)) return false;
      const mins = hk.getUTCHours() * 60 + hk.getUTCMinutes();
      const isHalf = hkHalf.has(hkDateStr);
      return (mins >= 9 * 60 + 15 && mins <= 12 * 60 + 2) || (!isHalf && mins >= 12 * 60 + 58 && mins <= 16 * 60 + 10);
    } catch (_) {
      return false;
    }
  }

  function getActiveMarketState(sids) {
    const list = Array.isArray(sids) ? sids : collectActiveSecids();
    const openMarkets = new Set();
    const openSecids = [];
    for (const s of list) {
      const reg = _iosSecidRegion(s);
      if (_iosIsRegionOpen(reg)) {
        openMarkets.add(reg);
        openSecids.push(s);
      }
    }
    return { anyOpen: openSecids.length > 0, openMarkets, openSecids };
  }

  function isAnyActiveMarketOpenNow(sids) {
    return getActiveMarketState(sids).anyOpen;
  }

  function isRealtimeBlocked() {
    if (RT.paused || document.hidden || document.visibilityState !== "visible") return true;
    if (isAutoRefreshDisabled()) return true;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
    const ctx = window.__haoziIosRangeCtx;
    if (ctx && typeof ctx.isTouchLocked === "function" && ctx.isTouchLocked()) return true;
    const bd = document.getElementById("sheetBackdrop");
    if (bd && bd.classList.contains("open")) return true;
    return false;
  }

  function collectActiveSecids() {
    const out = new Set();
    const add = (raw) => { const n = normSecid(raw); if (n) out.add(n); };
    const activeTab = getActiveTab();
    let st = null;
    try {
      const ctx = window.__haoziIosRangeCtx;
      st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
    } catch (_) {}

    // Always prioritize current symbol + Dynamic Island pinned symbols
    if (st) {
      if (st.secid) add(st.secid);
      if (st.pinnedLiveSecid) add(st.pinnedLiveSecid);
    }
    try {
      const _islList = window.HaoziLiveIsland?.getList?.();
      if (Array.isArray(_islList) && _islList.length) _islList.forEach((s) => add(s));
      else { const _pSid = localStorage.getItem("hz_pinned_live_secid"); if (_pSid) add(_pSid); }
    } catch (_) {}

    // Topbar pulse indices when visible on quote tab
    const rib = document.getElementById("iosV15PulseRibbon");
    if (activeTab === "quote" && (!rib || !rib.hidden)) {
      PULSE_INDICES.forEach((idx) => add(idx.secid));
    }

    if (activeTab === "quote") {
      if (st) {
        (st.watchlist || []).forEach((w) => w && add(w.secid));
        if (!rib || !rib.hidden) (st.overview || []).forEach((o) => o && add(o.secid));
      }
      document.querySelectorAll("[data-quote-code]").forEach((el) => {
        if (el.closest(".ios-v15-hidden, [hidden]")) return;
        const c = el.getAttribute("data-quote-code");
        if (c && c !== "__acct__") add(c);
      });
    } else if (activeTab === "pool" || activeTab === "radar") {
      if (st && st.radar && Array.isArray(st.radar.candidates)) {
        st.radar.candidates.slice(0, 20).forEach((c) => c && add(c.secid || c.code));
      }
      if (V15.todayData && V15.todayData.actions) {
        const a = V15.todayData.actions;
        ["sell", "buy", "hold"].forEach((k) => {
          if (Array.isArray(a[k])) a[k].forEach((x) => x && add(x.secid || x.code));
        });
      }
      if (V15.todayData && Array.isArray(V15.todayData.holdings_preview)) {
        V15.todayData.holdings_preview.forEach((h) => h && add(h.secid));
      }
    } else if (activeTab === "monitor") {
      if (V15.portfolioData && Array.isArray(V15.portfolioData.positions)) {
        V15.portfolioData.positions.forEach((h) => h && add(h.secid));
      }
      document.querySelectorAll("[data-quote-code]").forEach((el) => {
        if (el.closest(".ios-v15-hidden, [hidden]")) return;
        const c = el.getAttribute("data-quote-code");
        if (c && c !== "__acct__") add(c);
      });
    } else {
      document.querySelectorAll("[data-quote-code]").forEach((el) => {
        if (el.closest(".ios-v15-hidden, [hidden]")) return;
        const c = el.getAttribute("data-quote-code");
        if (c && c !== "__acct__") add(c);
      });
    }
    return Array.from(out).slice(0, 120);
  }

  function getAdaptiveSnapIntervalMs() {
    const activeTab = getActiveTab();
    if (activeTab !== "quote") return 8000;
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      if (st) {
        if (st.quoteSubTab === "watch") return 2500;
        if (st.secid) {
          return _iosIsRegionOpen(_iosSecidRegion(st.secid)) ? 2500 : 8000;
        }
      }
    } catch (_) {}
    return 2500;
  }

  function normalizeQuoteMap(payload) {
    const map = {};
    if (!payload || typeof payload !== "object") return map;
    const put = (k, q) => {
      if (!q || typeof q !== "object") return;
      const sid = normSecid(q.secid || q.code || k);
      if (!sid) return;
      map[sid] = q;
    };
    if (payload.quotes && typeof payload.quotes === "object" && !Array.isArray(payload.quotes)) {
      Object.entries(payload.quotes).forEach(([k, v]) => put(k, v));
    } else if (Array.isArray(payload.quotes)) {
      payload.quotes.forEach((q) => put("", q));
    } else if (Array.isArray(payload.items)) {
      payload.items.forEach((q) => put("", q));
    } else if (payload.secid || payload.code || payload.price != null) {
      put(payload.secid || payload.code, payload);
    }
    return map;
  }

  function setToneClass(el, val) {
    if (!el) return;
    el.classList.remove("up", "down", "neutral", "c-up", "c-down", "c-flat");
    const n = Number(val);
    if (!Number.isFinite(n) || Math.abs(n) < 0.0005) return;
    el.classList.add(n > 0 ? "up" : "down");
  }

  function syncMainChartAndHero(opts) {
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      if (!st || !st.secid) return;
      const a = st.analysis;
      const meta = (a && a.meta) || {};
      const sid = canonSecid(st.secid, meta.name);
      const qCur = getQuote(sid, meta.name);
      if (!qCur || !(Number(qCur.price) > 0)) return;

      const px = Number(qCur.price);
      const skipChartRender = Boolean(opts && opts.skipChartRender);
      const cn = getCnNowInfo();

      // 1. Sync st.analysis.quote & Hero price + color class + fundamentals bar
      if (a && a.quote && typeof a.quote === "object") {
        const syncKeys = ["price", "change_pct", "change", "prev_close", "open", "high", "low", "volume", "volume_unit", "amount", "amount_yi", "turnover", "turnover_rate", "pe_ttm", "pb", "total_cap_yi", "mkt_cap", "amplitude", "vol_ratio", "is_rolling_24h"];
        syncKeys.forEach((k) => {
          const v = qCur[k];
          if (v == null || v === "") return;
          if ((k === "total_cap_yi" || k === "mkt_cap") && Number(v) <= 0) return;
          if (k === "pe_ttm" && Number(v) === 0) return;
          a.quote[k] = v;
        });
        if (a.quote.amount == null && a.quote.amount_yi != null && Number.isFinite(Number(a.quote.amount_yi))) a.quote.amount = Math.round(Number(a.quote.amount_yi) * 1e8);
        if (a.quote.amount_yi == null && a.quote.amount != null && Number.isFinite(Number(a.quote.amount))) a.quote.amount_yi = Math.round((Number(a.quote.amount) / 1e8) * 100) / 100;
        if (a.quote.turnover == null && a.quote.turnover_rate != null) a.quote.turnover = a.quote.turnover_rate;
        if (a.quote.total_cap_yi == null && a.quote.mkt_cap != null) a.quote.total_cap_yi = a.quote.mkt_cap;
        if (st.tab === "quote" && st.quoteSubTab !== "watch") {
          const pxEl = document.querySelector(".hero-price");
          const pill = document.querySelector(".hero-meta-row .chg-pill");
          const chg = Number(a.quote.change_pct);
          const isCryptoHero = /^crypto\./i.test(String(st.secid || ""));
          const isOtcHero = String(meta.asset_type || "").toLowerCase() === "otc_fund" || /^of\./i.test(String(st.secid || ""));
          const dec = isOtcHero ? 4 : (isCryptoHero ? (px >= 100 ? 2 : 3) : ((typeof ctx.is3DecAsset === "function" && ctx.is3DecAsset(st.secid, meta.asset_type || "")) ? 3 : 2));
          const effDec = px < 0.0001 ? 8 : (px < 0.001 ? 7 : (px < 0.01 ? 6 : (px < 0.1 ? Math.max(dec, 5) : (px < 1 ? Math.max(dec, 4) : dec))));
          const sym = typeof ctx.currencySym === "function" ? ctx.currencySym(meta.region || a.quote.currency, st.secid) : "";
          const formatted = px.toFixed(effDec);
          const dirCls = Number.isFinite(chg) ? (Math.abs(chg) < 0.005 ? "c-flat" : (chg > 0 ? "c-up" : "c-down")) : "c-flat";
          const pillCls = Number.isFinite(chg) ? (Math.abs(chg) < 0.005 ? "neutral" : (chg > 0 ? "up" : "down")) : "neutral";
          if (pxEl) {
            const curEl = pxEl.querySelector(".hero-cur");
            const intEl = pxEl.querySelector(".hero-int");
            const decEl = pxEl.querySelector(".hero-dec");
            if (intEl && decEl) {
              const parts = formatted.split(".");
              if (curEl) curEl.textContent = sym;
              intEl.textContent = parts[0];
              decEl.textContent = parts[1] ? ("." + parts[1]) : "";
            } else {
              pxEl.textContent = sym + formatted;
            }
            pxEl.classList.remove("c-up", "c-down", "c-flat");
            pxEl.classList.add(dirCls);
          }
          if (pill && Number.isFinite(chg)) {
            pill.textContent = fmtPct(chg);
            pill.className = `chg-pill ${pillCls}`;
          }
          if (window.HaoziPlainUx && typeof window.HaoziPlainUx.syncIosStickyQuote === "function") {
            const sqEl = document.getElementById("hzIosStickyQuote");
            const sqActEl = sqEl ? sqEl.querySelector("[data-sq-act]") : null;
            const prevActLabel = sqActEl ? String(sqActEl.textContent || "").trim() : ((a.latest && a.latest.action_label) || "");
            const prevTone = (sqActEl && sqActEl.className.match(/\b(buy|sell|hold|neutral)\b/)) ? sqActEl.className.match(/\b(buy|sell|hold|neutral)\b/)[1] : "neutral";
            window.HaoziPlainUx.syncIosStickyQuote({
              active: true,
              name: meta.name || meta.code || st.secid || "--",
              code: meta.code || "",
              priceText: sym + formatted,
              pctText: Number.isFinite(chg) ? fmtPct(chg) : "--",
              dirCls,
              pillCls,
              actionLabel: prevActLabel,
              toneCls: prevTone,
            });
          }
          if (window.HaoziPlainUx && typeof window.HaoziPlainUx.patchCoreCardLivePrice === "function") {
            window.HaoziPlainUx.patchCoreCardLivePrice(px);
          }
          if (typeof ctx.updateFundamentalsBar === "function") ctx.updateFundamentalsBar();
        }
      }

      const isReplay = Boolean((a && a.latest && a.latest.is_current === false) || (st.intraday && (st.intraday.is_history || st.intraday.is_replay)));
      if (isReplay) return;

      const box = document.getElementById("mainChartBox");
      const isChartLocked = Boolean(
        (box && box.classList.contains("v1020-chart-locked")) ||
        (typeof ctx.isTouchLocked === "function" && ctx.isTouchLocked()) ||
        window.__haoziRangeModeActive
      );

      // 2. Align intraday points tail & prev_close (cross-timezone marketDateStr + strict status==="live" gate)
      if (st.intraday && st.intraday.status === "live" && Array.isArray(st.intraday.points) && st.intraday.points.length > 0) {
        const intraSid = st.intraday.secid ? canonSecid(st.intraday.secid) : sid;
        const mktRegion = _iosSecidRegion(sid);
        const mktNow = (window.HaoziIntradayKit && typeof window.HaoziIntradayKit.getMarketNowInfo === "function")
          ? window.HaoziIntradayKit.getMarketNowInfo(mktRegion)
          : cn;
        const rawIntraDate = st.intraday.trade_date || st.intraday.date || "";
        const intraDate = rawIntraDate ? String(rawIntraDate).slice(0, 10) : "";
        const isCryptoIntra = mktRegion === "CRYPTO" || /^24H/i.test(intraDate);
        const isTodayIntra = !intraDate || isCryptoIntra || intraDate === mktNow.dateStr;
        if (intraSid === sid && isTodayIntra) {
          if (qCur.prev_close != null && Number(qCur.prev_close) > 0 && !(Number(st.intraday.prev_close) > 0)) {
            st.intraday.prev_close = Number(qCur.prev_close);
          }
          const pts = st.intraday.points;
          const lastPt = pts[pts.length - 1];
          if (lastPt && typeof lastPt === "object") {
            const rawT = String(lastPt.t || "").trim();
            const mT = /(\d{1,2}):(\d{2})/.exec(rawT);
            const lastMins = mT ? (Number(mT[1]) * 60 + Number(mT[2])) : -1;
            const isIdx = Boolean(
              st.intraday.is_index === true ||
              lastPt.avg === null ||
              (window.HaoziIntradayKit && typeof window.HaoziIntradayKit.isIndexAsset === "function" && window.HaoziIntradayKit.isIndexAsset(sid, st.intraday, a && a.meta))
            );
            const inSession = mktRegion === "CRYPTO"
              ? true
              : (mktRegion === "US"
                  ? (_iosIsRegionOpen("US") && mktNow.mins >= 9 * 60 + 30 && mktNow.mins <= 16 * 60)
                  : (mktRegion === "HK"
                      ? (_iosIsRegionOpen("HK") && ((mktNow.mins >= 9 * 60 + 30 && mktNow.mins <= 12 * 60) || (mktNow.mins >= 13 * 60 && mktNow.mins <= 16 * 60)))
                      : (isCnMarketOpenNow() && ((mktNow.mins >= 9 * 60 + 30 && mktNow.mins <= 11 * 60 + 30) || (mktNow.mins >= 13 * 60 && mktNow.mins <= 15 * 60)))));
            if (inSession) {
              if (mktRegion === "CRYPTO") {
                const cur5mMins = Math.floor(mktNow.mins / 5) * 5;
                const cur5mHhmm = `${String(Math.floor(cur5mMins / 60) % 24).padStart(2, "0")}:${String(cur5mMins % 60).padStart(2, "0")}`;
                const diffMins = lastMins >= 0 ? ((cur5mMins - lastMins + 1440) % 1440) : 0;
                if (lastMins >= 0 && diffMins >= 5 && diffMins <= 720) {
                  const nextT = rawT.length > 5 ? `${mktNow.dateStr} ${cur5mHhmm}` : cur5mHhmm;
                  const nextAvg = isIdx ? null : (lastPt.avg != null ? lastPt.avg : px);
                  pts.push({ t: nextT, p: px, avg: nextAvg, v: 0, vol: 0 });
                } else {
                  lastPt.p = px;
                }
              } else if (lastMins >= 0 && mktNow.mins > lastMins) {
                const nextT = rawT.length > 5 ? `${mktNow.dateStr} ${mktNow.hhmm}` : mktNow.hhmm;
                const nextAvg = isIdx ? null : (lastPt.avg != null ? lastPt.avg : px);
                let deltaV = 0;
                if (!qCur.is_rolling_24h) {
                  const defU = mktRegion === "CN" ? "lot" : "share";
                  const iU = st.intraday.volume_unit || defU;
                  const qU = qCur.volume_unit || defU;
                  let qVolA = Number(qCur.volume || 0);
                  if (iU === "lot" && qU === "share" && qVolA > 0) qVolA = qVolA / 100;
                  else if (iU === "share" && qU === "lot" && qVolA > 0) qVolA = qVolA * 100;
                  if (Number.isFinite(qVolA) && qVolA > 0) {
                    let sumV = 0;
                    for (let vi = 0; vi < pts.length; vi++) {
                      const pv0 = Number(pts[vi] && (pts[vi].v ?? pts[vi].vol));
                      if (Number.isFinite(pv0) && pv0 > 0) sumV += pv0;
                    }
                    deltaV = Math.round(Math.max(0, qVolA - sumV) * 100) / 100;
                  }
                }
                pts.push({ t: nextT, p: px, avg: nextAvg, v: deltaV, vol: deltaV });
              } else {
                lastPt.p = px;
              }
            }
          }
          st.intraday.latest = px;
          const _ipc = Number(st.intraday.prev_close);
          if (Number.isFinite(_ipc) && _ipc > 0) {
            st.intraday.change = Math.round((px - _ipc) * 10000) / 10000;
            st.intraday.change_pct = Math.round(((px - _ipc) / _ipc) * 10000) / 100;
          }
          if (!skipChartRender && !isChartLocked && st.tab === "quote" && st.quoteSubTab !== "watch" && st.chartMode === "intraday" && a && typeof ctx.renderMainChart === "function") {
            const intraSig = `${sid}|${px}|${st.intraday.prev_close ?? ""}|${pts.length}|intraday|${st.range || ""}`;
            if (RT._lastChartSig !== intraSig) {
              RT._lastChartSig = intraSig;
              ctx.renderMainChart();
            }
          }
        }
      }

      // 3. Align daily K-line intraday tail bar & throttled refresh
      if (a && Array.isArray(a.bars) && a.bars.length > 0) {
        const lastBar = a.bars[a.bars.length - 1];
        const _barDate = lastBar ? String(lastBar.date || "").slice(0, 10) : "";
        const _mktRegion = _iosSecidRegion(sid);
        const _utcDateStr = new Date().toISOString().slice(0, 10);
        let _usDateStr = "";
        if (_mktRegion === "US") {
          try {
            const _usParts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
            const _uY = (_usParts.find((x) => x.type === "year") || {}).value || "";
            const _uM = (_usParts.find((x) => x.type === "month") || {}).value || "";
            const _uD = (_usParts.find((x) => x.type === "day") || {}).value || "";
            _usDateStr = (_uY && _uM && _uD) ? `${_uY}-${_uM}-${_uD}` : _utcDateStr;
          } catch (_) { _usDateStr = _utcDateStr; }
        }
        const _todayDateStr = _mktRegion === "CRYPTO" ? _utcDateStr : (_mktRegion === "US" ? _usDateStr : cn.dateStr);
        const _isTodayBar = Boolean(_barDate) && (_barDate === _todayDateStr);
        const _defUnit = _mktRegion === "CRYPTO" ? "coin" : (_mktRegion === "CN" ? "lot" : "share");
        const _barUnit = (lastBar && lastBar.volume_unit) || _defUnit;
        const _qUnit = qCur.volume_unit || _defUnit;
        let _qVolAligned = Number(qCur.volume || 0);
        if (!Number.isFinite(_qVolAligned) || _qVolAligned < 0) _qVolAligned = 0;
        if (_barUnit === "lot" && _qUnit === "share" && _qVolAligned > 0) _qVolAligned = Math.round(_qVolAligned / 100);
        else if (_barUnit === "share" && _qUnit === "lot" && _qVolAligned > 0) _qVolAligned = Math.round(_qVolAligned * 100);
        const _qAmtRaw = Number(qCur.amount || 0) > 0
          ? Number(qCur.amount)
          : (Number(qCur.amount_yi || 0) > 0 ? Math.round(Number(qCur.amount_yi) * 1e8) : 0);
        const _isRolling24h = Boolean(qCur.is_rolling_24h);
        const _mktOpenNow = _mktRegion === "CRYPTO" || _iosIsRegionOpen(_mktRegion);
        let _targetBar = null;

        if (lastBar && _isTodayBar) {
          lastBar.close = px;
          if (lastBar.high == null || px > Number(lastBar.high)) lastBar.high = px;
          if (!_isRolling24h && qCur.high != null && Number(qCur.high) > Number(lastBar.high)) lastBar.high = Number(qCur.high);
          if (lastBar.low == null || px < Number(lastBar.low)) lastBar.low = px;
          if (!_isRolling24h && qCur.low != null && Number(qCur.low) > 0 && Number(qCur.low) < Number(lastBar.low)) lastBar.low = Number(qCur.low);
          if (qCur.open != null && Number(qCur.open) > 0 && !(Number(lastBar.open) > 0)) lastBar.open = Number(qCur.open);
          if (!_isRolling24h) {
            if (_qVolAligned > 0) lastBar.volume = Math.max(Number(lastBar.volume || 0), _qVolAligned);
            if (_qAmtRaw > 0) lastBar.amount = Math.max(Number(lastBar.amount || 0), _qAmtRaw);
          }
          if (!lastBar.volume_unit) lastBar.volume_unit = _barUnit;
          if (qCur.change_pct != null && Number.isFinite(Number(qCur.change_pct))) {
            lastBar.change_pct = Number(qCur.change_pct);
          } else if (a.bars.length >= 2 && Number(a.bars[a.bars.length - 2].close) > 0) {
            const pc = Number(a.bars[a.bars.length - 2].close);
            lastBar.change_pct = ((px - pc) / pc) * 100;
          }
          _targetBar = lastBar;
        } else if (lastBar && !_isTodayBar && _todayDateStr && _barDate && _todayDateStr > _barDate && _mktOpenNow && (_qVolAligned > 0 || _isRolling24h)) {
          const _prevBarC = Number(lastBar.close || 0);
          const _qPc = Number(qCur.prev_close || 0);
          const _splitGapFail = (_mktRegion !== "CRYPTO" && _prevBarC > 0 && _qPc > 0 && Math.abs(_qPc - _prevBarC) / _prevBarC > 0.08);
          if (!_splitGapFail) {
            const _newOpen = _isRolling24h ? px : (Number(qCur.open) > 0 ? Number(qCur.open) : px);
            const _newHigh = _isRolling24h ? px : Math.max(Number(qCur.high) > 0 ? Number(qCur.high) : px, _newOpen, px);
            const _newLow = _isRolling24h ? px : Math.min(Number(qCur.low) > 0 ? Number(qCur.low) : px, _newOpen, px);
            const _newBar = {
              date: _todayDateStr,
              open: _newOpen,
              high: _newHigh,
              low: _newLow,
              close: px,
              volume: _isRolling24h ? 0 : _qVolAligned,
              amount: _isRolling24h ? 0 : _qAmtRaw,
              volume_unit: _barUnit,
              intraday: true,
              change_pct: (qCur.change_pct != null && Number.isFinite(Number(qCur.change_pct))) ? Number(qCur.change_pct) : (_prevBarC > 0 ? ((px - _prevBarC) / _prevBarC) * 100 : 0),
            };
            a.bars.push(_newBar);
            _targetBar = _newBar;
          }
        }

        if (_targetBar && !skipChartRender && !isChartLocked && st.tab === "quote" && st.quoteSubTab !== "watch" && st.chartMode === "kline" && typeof ctx.renderMainChart === "function") {
          const now = Date.now();
          const klineSig = `${sid}|${px}|${_targetBar.open ?? ""}|${_targetBar.high ?? ""}|${_targetBar.low ?? ""}|${_targetBar.volume ?? ""}|${a.bars.length}|kline|${st.range || ""}`;
          if (RT._lastChartSig !== klineSig && now - RT.lastKlineRenderAt >= 2800) {
            RT._lastChartSig = klineSig;
            RT.lastKlineRenderAt = now;
            ctx.renderMainChart();
          }
        }

        // 4. Intraday lightweight strategy sync (price move >= 0.35% or volume growth >= 15%, throttled >= 25s)
        if (_mktOpenNow && st.tab === "quote" && st.quoteSubTab !== "watch" && typeof ctx.silentRefreshAnalysis === "function") {
          if (!RT._lastStratSync) RT._lastStratSync = {};
          const nowMs = Date.now();
          const curVol = _targetBar ? Number(_targetBar.volume || 0) : _qVolAligned;
          const prevBase = RT._lastStratSync[sid];
          if (!prevBase || !Number.isFinite(prevBase.px) || prevBase.px <= 0) {
            RT._lastStratSync[sid] = { px, vol: curVol, at: nowMs };
          } else if (nowMs - prevBase.at >= 25000) {
            const pxMove = Math.abs(px - prevBase.px) / prevBase.px;
            const volGrow = (!_isRolling24h && prevBase.vol > 0 && curVol > prevBase.vol) ? ((curVol - prevBase.vol) / prevBase.vol) : 0;
            if (pxMove >= 0.0035 || volGrow >= 0.15) {
              RT._lastStratSync[sid] = { px, vol: curVol > 0 ? curVol : prevBase.vol, at: nowMs };
              ctx.silentRefreshAnalysis(sid);
            }
          }
        }
      }
    } catch (_) {}
  }

  function syncWatchlistSparksInPlace(changedDirMap) {
    try {
      if (changedDirMap instanceof Map) {
        if (!changedDirMap.size) return;
        changedDirMap.forEach((_, k) => {
          const cs = canonSecid(k);
          if (cs) RT.dirtySparkSids.add(cs);
        });
      } else if (changedDirMap && (Array.isArray(changedDirMap) || changedDirMap instanceof Set)) {
        changedDirMap.forEach((k) => {
          const cs = canonSecid(k);
          if (cs) RT.dirtySparkSids.add(cs);
        });
      } else {
        return;
      }
      if (!RT.dirtySparkSids.size) return;

      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      if (!st || !Array.isArray(st.watchlist) || !st.watchlist.length) return;

      st.watchlist.forEach((w) => {
        if (!w || typeof w !== "object") return;
        const cs = canonSecid(w.secid, w.name);
        if (!cs || !RT.dirtySparkSids.has(cs)) return;
        const px = Number(w.price);
        if (!Number.isFinite(px) || px <= 0 || !w.spark) return;
        if (
          typeof w.spark === "object" &&
          !Array.isArray(w.spark) &&
          (w.spark.status === "live" || isAnyActiveMarketOpenNow()) &&
          !w.spark.suspended &&
          Array.isArray(w.spark.p) &&
          w.spark.p.length > 0
        ) {
          w.spark.p[w.spark.p.length - 1] = px;
          if (Number(w.prev_close) > 0) w.spark.pc = Number(w.prev_close);
          let mn = Infinity, mx = -Infinity;
          for (let i = 0; i < w.spark.p.length; i++) {
            const v = Number(w.spark.p[i]);
            if (Number.isFinite(v) && v > 0) {
              if (v < mn) mn = v;
              if (v > mx) mx = v;
            }
          }
          if (mn < Infinity) w.spark.min = mn;
          if (mx > -Infinity) w.spark.max = mx;
        }
      });

      if (typeof ctx.miniSparkSVG !== "function") return;
      const isWatchVisible = Boolean((st.tab === "quote" && st.quoteSubTab === "watch") || document.querySelector(".spark-slot[data-spark-sid]"));
      if (!isWatchVisible) return;

      if (RT.sparkRaf) return;
      RT.sparkRaf = requestAnimationFrame(() => {
        RT.sparkRaf = 0;
        const dirty = new Set(RT.dirtySparkSids);
        RT.dirtySparkSids.clear();
        if (!dirty.size) return;
        try {
          const curSt = ctx.getState();
          if (!curSt || !Array.isArray(curSt.watchlist)) return;
          const byRaw = new Map();
          const byCanon = new Map();
          curSt.watchlist.forEach((w) => {
            if (!w || !w.secid) return;
            byRaw.set(String(w.secid), w);
            const cs = canonSecid(w.secid, w.name);
            if (cs) byCanon.set(cs, w);
          });
          document.querySelectorAll(".spark-slot[data-spark-sid]").forEach((slot) => {
            const rawSid = slot.getAttribute("data-spark-sid") || "";
            const cs = canonSecid(rawSid);
            if (!dirty.has(cs) && !dirty.has(rawSid)) return;
            const w = byRaw.get(rawSid) || byCanon.get(cs);
            if (!w || !w.spark) return;
            slot.innerHTML = ctx.miniSparkSVG(w.change_pct, w.spark, slot.dataset.sparkWide === "1");
          });
        } catch (_) {}
      });
    } catch (_) {}
  }

  function patchQuotesInPlace(quoteMap, source, opts) {
    let changedDirMap = null;
    if (quoteMap && typeof quoteMap === "object" && Object.keys(quoteMap).length) {
      const res = ingestQuoteMap(quoteMap, source || "t0_poll", undefined, opts);
      changedDirMap = res.changedDirMap;
      RT.lastPatchAt = Date.now();
    } else if (!QUOTE_STORE.size) {
      return;
    }

    const lookupQ = (rawSid, nameHint) => getQuote(rawSid, nameHint);

    // 1. Recompute holdings floating PnL, stop-loss buffer, lamp & account totals on client
    let acctTotalEquity = null, acctMktVal = null, acctTodayPnl = null, acctTodayPnlPct = null, acctTwrrPct = null;
    let acctDdPct = null, acctBrakeLim = -12;
    const hasPortfolio = Boolean(V15.portfolioData && V15.portfolioData.ok !== false && Array.isArray(V15.portfolioData.positions));
    if (hasPortfolio) {
      const acct = V15.portfolioData.account || {};
      acctBrakeLim = num(acct.brake_limit_pct != null ? acct.brake_limit_pct : -12, -12);
      let mktSum = 0, todayPnlSum = 0, prevMktSum = 0, anyHit = false;
      V15.portfolioData.positions.forEach((h) => {
        if (!h || typeof h !== "object") return;
        const q = lookupQ(h.secid, h.name);
        const shares = num(h.shares, 0);
        const cost = num(h.avg_cost != null ? h.avg_cost : h.cost, 0);
        const stop = num(h._effectiveStop != null ? h._effectiveStop : (h.stop_price != null ? h.stop_price : h.stop_loss), 0);
        let px = num(h.price != null ? h.price : h.live_price, 0);
        if (q && Number(q.price) > 0) {
          px = Number(q.price);
          h.price = px;
          h.live_price = px;
          anyHit = true;
          if (cost > 0) h.pnl_pct = ((px - cost) / cost) * 100;
          if (stop > 0 && px > 0) {
            h.stop_buffer_pct = ((px - stop) / px) * 100;
            h.buffer_pct = h.stop_buffer_pct;
            h.lamp = px <= stop ? "TRIGGERED" : (h.stop_buffer_pct <= 3 ? "WARN" : "SAFE");
          }
        }
        if (shares > 0 && px > 0) {
          const fx = (Number(h.fx_rate) > 0 && Number.isFinite(Number(h.fx_rate)))
            ? Number(h.fx_rate)
            : ((typeof window.HaoziFxRateToCny === "function" && typeof window.HaoziCurrencyOfSecid === "function")
              ? window.HaoziFxRateToCny(h.currency || window.HaoziCurrencyOfSecid(h.secid || ""))
              : (/^(100|105|106|107|crypto)\./i.test(h.secid || "") ? 7.25 : (/^(116|124)\./.test(h.secid || "") ? 0.92 : 1)));
          mktSum += shares * px * fx;
          const prevC = q && Number(q.prev_close) > 0 ? Number(q.prev_close) : (q && Number.isFinite(Number(q.change)) ? (px - Number(q.change)) : 0);
          if (prevC > 0) {
            todayPnlSum += shares * (px - prevC) * fx;
            prevMktSum += shares * prevC * fx;
          }
        }
      });
      if (anyHit) {
        const cash = num(acct.cash, 0);
        acctMktVal = mktSum;
        acctTotalEquity = cash + mktSum;
        acct.market_value = acctMktVal;
        acct.total_equity = acctTotalEquity;
        if (prevMktSum > 0) {
          acctTodayPnl = todayPnlSum;
          acctTodayPnlPct = (todayPnlSum / (cash + prevMktSum)) * 100;
          acct.today_pnl = acctTodayPnl;
          acct.today_pnl_pct = acctTodayPnlPct;
        }
        // Derive intraday twrr_pct & drawdown_pct from first-frame anchors
        const anchorEq = num(acct._anchorEquity, 0);
        const anchorTw = acct._anchorTwrrPct != null && Number.isFinite(Number(acct._anchorTwrrPct)) ? Number(acct._anchorTwrrPct) : null;
        if (anchorEq > 0 && anchorTw != null) {
          acctTwrrPct = ((1 + anchorTw / 100) * (acctTotalEquity / anchorEq) - 1) * 100;
          acct.twrr_pct = acctTwrrPct;
        } else {
          const initCap = num(acct.initial_capital != null ? acct.initial_capital : acct.total_capital, 0);
          if (initCap > 0) {
            acctTwrrPct = ((acctTotalEquity - initCap) / initCap) * 100;
            acct.total_pnl_pct = acctTwrrPct;
          }
        }
        const anchorPeak = num(acct._anchorPeakEquity, 0);
        if (anchorPeak > 0) {
          const effPeak = Math.max(anchorPeak, acctTotalEquity);
          acctDdPct = Math.min(0, ((acctTotalEquity - effPeak) / effPeak) * 100);
          acct.drawdown_pct = acctDdPct;
        }
      }
    }

    // 2. Sync V15.todayData in memory (with fallback PnL recomputation when portfolioData is absent)
    const previewByCode = new Map();
    if (V15.todayData && V15.todayData.ok !== false) {
      if (V15.todayData.account && acctTotalEquity != null) {
        V15.todayData.account.total_equity = acctTotalEquity;
        V15.todayData.account.market_value = acctMktVal;
      }
      if (V15.todayData.actions) {
        ["sell", "buy", "hold"].forEach((k) => {
          const arr = V15.todayData.actions[k];
          if (!Array.isArray(arr)) return;
          arr.forEach((item) => {
            const q = item && lookupQ(item.secid || item.code, item.name);
            if (q && Number(q.price) > 0) item.price = Number(q.price);
          });
        });
      }
      const syncU1PortfolioQuotes = (u1Obj) => {
        if (!u1Obj || typeof u1Obj !== "object") return;
        const toObj = u1Obj.today_orders;
        if (toObj && typeof toObj === "object") {
          ["sells", "buys", "holds"].forEach((k) => {
            const arr = toObj[k];
            if (!Array.isArray(arr)) return;
            arr.forEach((item) => {
              if (!item || typeof item !== "object") return;
              const sid = canonSecid(item.secid || item.code, item.name);
              const q = lookupQ(item.secid || item.code, item.name);
              if (q && Number(q.price) > 0) {
                const newPx = Number(q.price);
                const prevPx = Number(item.price || 0);
                item.price = newPx;
                const sh = Number(item.shares || 0);
                if (sh > 0) {
                  if (item.est_amount != null) item.est_amount = Math.round(sh * newPx * 100) / 100;
                  if (item.market_value != null) item.market_value = Math.round(sh * newPx * 100) / 100;
                }
                const posMatch = hasPortfolio
                  ? V15.portfolioData.positions.find((p) => p && canonSecid(p.secid || p.code, p.name) === sid)
                  : null;
                if (posMatch && Number.isFinite(Number(posMatch.pnl_pct))) {
                  item.unreal_pnl_pct = Math.round(Number(posMatch.pnl_pct) * 100) / 100;
                  if (item.pnl_pct != null) item.pnl_pct = posMatch.pnl_pct;
                } else if (prevPx > 0 && item.unreal_pnl_pct != null && Number.isFinite(Number(item.unreal_pnl_pct))) {
                  const denom = 1 + Number(item.unreal_pnl_pct) / 100;
                  if (denom > 0.01) {
                    const estCost = prevPx / denom;
                    const newPnl = ((newPx - estCost) / estCost) * 100;
                    item.unreal_pnl_pct = Math.round(newPnl * 100) / 100;
                    if (item.pnl_pct != null) item.pnl_pct = item.unreal_pnl_pct;
                  }
                }
                if (Number(item.stop_ref) > 0) {
                  item.dist_stop_pct = Math.round(((newPx - Number(item.stop_ref)) / newPx) * 10000) / 100;
                }
              }
              if ((k === "holds" || k === "sells") && sid && !previewByCode.has(sid) && item.unreal_pnl_pct != null && Number.isFinite(Number(item.unreal_pnl_pct))) {
                previewByCode.set(sid, { secid: sid, price: item.price, pnl_pct: item.unreal_pnl_pct, shares: item.shares, stop_price: item.stop_ref, buffer_pct: item.dist_stop_pct });
              }
            });
          });
        }
        if (Array.isArray(u1Obj.holdings_diagnosis)) {
          u1Obj.holdings_diagnosis.forEach((dg) => {
            if (!dg || typeof dg !== "object") return;
            const q = lookupQ(dg.secid || dg.code, dg.name);
            if (q && Number(q.price) > 0) {
              const newPx = Number(q.price);
              const prevPx = Number(dg.price || 0);
              dg.price = newPx;
              const sh = Number(dg.shares || 0);
              if (sh > 0 && dg.market_value != null) dg.market_value = Math.round(sh * newPx * 100) / 100;
              if (prevPx > 0 && dg.unreal_pnl_pct != null && Number.isFinite(Number(dg.unreal_pnl_pct))) {
                const denom = 1 + Number(dg.unreal_pnl_pct) / 100;
                if (denom > 0.01) {
                  const estCost = prevPx / denom;
                  dg.unreal_pnl_pct = Math.round(((newPx - estCost) / estCost) * 10000) / 100;
                }
              }
              if (Number(dg.stop_ref) > 0) {
                dg.dist_stop_pct = Math.round(((newPx - Number(dg.stop_ref)) / newPx) * 10000) / 100;
              }
            }
          });
        }
      };
      syncU1PortfolioQuotes(V15.todayData.u1_portfolio);
      if (hasPortfolio && V15.portfolioData.u1_portfolio && V15.portfolioData.u1_portfolio !== V15.todayData.u1_portfolio) {
        syncU1PortfolioQuotes(V15.portfolioData.u1_portfolio);
      }
      if (Array.isArray(V15.todayData.holdings_preview)) {
        let fbMktSum = 0, fbDeltaMv = 0, fbHasShares = false, fbAnyHit = false;
        V15.todayData.holdings_preview.forEach((hp) => {
          if (!hp || typeof hp !== "object") return;
          const sid = canonSecid(hp.secid, hp.name);
          const pos = hasPortfolio
            ? V15.portfolioData.positions.find((p) => p && canonSecid(p.secid, p.name) === sid)
            : null;
          if (pos && Number.isFinite(Number(pos.pnl_pct))) {
            hp.pnl_pct = pos.pnl_pct;
            if (Number(pos.price) > 0) hp.price = pos.price;
          } else if (!hasPortfolio) {
            const prevPx = num(hp.price, 0);
            let hitThis = false;
            const q = lookupQ(hp.secid, hp.name);
            if (q && Number(q.price) > 0) {
              const px = Number(q.price);
              let cost = num(hp.avg_cost != null ? hp.avg_cost : hp.cost, 0);
              if (!(cost > 0) && Number(hp._basePx) > 0 && Number.isFinite(Number(hp._basePnlPct)) && (1 + Number(hp._basePnlPct) / 100) > 0.01) {
                cost = Number(hp._basePx) / (1 + Number(hp._basePnlPct) / 100);
              }
              hp.price = px;
              if (cost > 0) hp.pnl_pct = ((px - cost) / cost) * 100;
              fbAnyHit = true;
              hitThis = true;
            }
            const sh = num(hp.shares, 0);
            const curPx = num(hp.price, 0);
            if (sh > 0 && curPx > 0) {
              const _fbFx = (Number(hp.fx_rate) > 0 && Number.isFinite(Number(hp.fx_rate)))
                ? Number(hp.fx_rate)
                : ((typeof window.HaoziFxRateToCny === "function" && typeof window.HaoziCurrencyOfSecid === "function")
                  ? window.HaoziFxRateToCny(hp.currency || window.HaoziCurrencyOfSecid(sid || hp.secid || ""))
                  : (/^(100|105|106|107|crypto)\./i.test(sid || hp.secid || "") ? 7.25 : (/^(116|124)\./.test(sid || hp.secid || "") ? 0.92 : 1)));
              fbMktSum += sh * curPx * _fbFx;
              if (hitThis && prevPx > 0) fbDeltaMv += sh * (curPx - prevPx) * _fbFx;
              fbHasShares = true;
            }
          }
          if (sid) previewByCode.set(sid, hp);
        });
        if (!hasPortfolio && fbAnyHit && fbHasShares && V15.todayData.account) {
          const cash = num(V15.todayData.account.cash, 0);
          const hCount = Number(V15.todayData.account.holdings_count || 0);
          if (hCount <= V15.todayData.holdings_preview.length) {
            acctMktVal = fbMktSum;
            acctTotalEquity = cash + fbMktSum;
          } else {
            const origMv = num(V15.todayData.account.market_value, 0);
            const origEq = num(V15.todayData.account.total_equity, 0);
            acctMktVal = Math.max(0, origMv + fbDeltaMv);
            acctTotalEquity = origEq > 0 ? Math.max(0, origEq + fbDeltaMv) : (cash + acctMktVal);
          }
          V15.todayData.account.market_value = acctMktVal;
          V15.todayData.account.total_equity = acctTotalEquity;
        }
      }
    }

    // 3. Zero-flicker partial DOM patch (textContent + semantic class + quick-trade data-price)
    const posByCode = new Map();
    if (hasPortfolio) {
      V15.portfolioData.positions.forEach((p) => { if (p) posByCode.set(canonSecid(p.secid, p.name), p); });
    }
    document.querySelectorAll("[data-quote-code][data-quote-field]").forEach((el) => {
      const rawCode = el.getAttribute("data-quote-code");
      const field = el.getAttribute("data-quote-field");
      if (rawCode === "__acct__") {
        if (field === "total_equity" && acctTotalEquity != null) el.textContent = fmtMoney(acctTotalEquity);
        else if (field === "market_value" && acctMktVal != null) el.textContent = fmtMoney(acctMktVal);
        else if (field === "today_pnl" && acctTodayPnl != null) {
          el.textContent = `${fmtMoney(acctTodayPnl)} (${fmtPct(acctTodayPnlPct)})`;
          setToneClass(el, acctTodayPnl);
        } else if (field === "twrr_pct" && acctTwrrPct != null) {
          el.textContent = fmtPct(acctTwrrPct);
          setToneClass(el, acctTwrrPct);
        } else if (field === "drawdown_text" && acctDdPct != null) {
          el.textContent = `总亏损保护：${acctDdPct.toFixed(1)}% / 上限 ${acctBrakeLim}%`;
        } else if (field === "drawdown_fill" && acctDdPct != null) {
          const ddRatio = Math.min(100, Math.round((Math.abs(acctDdPct) / Math.max(Math.abs(acctBrakeLim), 1)) * 100));
          el.style.width = `${ddRatio}%`;
          el.classList.remove("is-warn", "is-danger");
          if (ddRatio >= 85) el.classList.add("is-danger");
          else if (ddRatio >= 60) el.classList.add("is-warn");
        }
        return;
      }
      const code = canonSecid(rawCode);
      const q = lookupQ(code);
      const pos = posByCode.get(code) || previewByCode.get(code);
      if (field === "price" && q && Number(q.price) > 0) {
        el.textContent = fmtPxWithCur(q.price, code, (pos && pos.asset_type) || q.asset_type, (pos && (pos.region || pos.currency)) || q.region || q.currency);
        if (q.change_pct != null) setToneClass(el, q.change_pct);
      } else if (field === "change_pct" && q && q.change_pct != null) {
        el.textContent = fmtPct(q.change_pct);
        setToneClass(el, q.change_pct);
      } else if (field === "pnl_pct" && pos && Number.isFinite(Number(pos.pnl_pct))) {
        el.textContent = fmtPct(pos.pnl_pct);
        setToneClass(el, pos.pnl_pct);
      } else if (field === "shares_price" && pos && Number(pos.price) > 0) {
        el.textContent = `${num(pos.shares, 0)}${/^crypto\./i.test(String(pos.secid || code || "")) ? "枚" : "股"} · ${fmtPxWithCur(pos.price, pos.secid || code, pos.asset_type, pos.region || pos.currency)}`;
      } else if (field === "stop_buffer" && pos) {
        const stopVal = pos._effectiveStop != null ? pos._effectiveStop : (pos.stop_price != null ? pos.stop_price : pos.stop_loss);
        const bufVal = pos.stop_buffer_pct != null ? pos.stop_buffer_pct : pos.buffer_pct;
        el.textContent = `${fmtPxWithCur(stopVal, pos.secid || code, pos.asset_type, pos.region || pos.currency)}${bufVal != null && Number.isFinite(Number(bufVal)) ? ` (${Number(bufVal).toFixed(1)}%)` : ""}`;
      } else if (field === "buf_label" && pos) {
        const bufVal = pos.stop_buffer_pct != null ? Number(pos.stop_buffer_pct) : (pos.buffer_pct != null ? Number(pos.buffer_pct) : NaN);
        el.textContent = Number.isFinite(bufVal)
          ? (bufVal <= 0 ? `已破止损 ${bufVal.toFixed(1)}%` : `止损安全垫 +${bufVal.toFixed(1)}%`)
          : "止损安全垫待同步";
      } else if (field === "buf_px" && pos) {
        const stopVal = pos._effectiveStop != null ? pos._effectiveStop : (pos.stop_price != null ? pos.stop_price : pos.stop_loss);
        const pxNow = pos.price != null ? pos.price : pos.live_price;
        el.textContent = `现价 ${fmtPxWithCur(pxNow, pos.secid || code, pos.asset_type, pos.region || pos.currency)} / 止损 ${fmtPxWithCur(stopVal, pos.secid || code, pos.asset_type, pos.region || pos.currency)}`;
      } else if (field === "buf_fill" && pos) {
        const bufVal = pos.stop_buffer_pct != null ? Number(pos.stop_buffer_pct) : (pos.buffer_pct != null ? Number(pos.buffer_pct) : NaN);
        const ratio = Number.isFinite(bufVal) ? Math.max(4, Math.min(100, Math.round((Math.max(0, bufVal) / 12) * 100))) : 50;
        const lv = String(pos.lamp || "SAFE").toLowerCase();
        el.style.width = `${ratio}%`;
        el.classList.remove("is-safe", "is-warn", "is-triggered");
        el.classList.add(`is-${lv}`);
      } else if (field === "lamp" && pos) {
        const lv = String(pos.lamp || "SAFE").toUpperCase();
        const low = lv.toLowerCase();
        el.textContent = lv === "TRIGGERED" ? "触发防守" : (lv === "WARN" ? "接近止损" : "安全运行");
        el.classList.remove("safe", "warn", "triggered");
        el.classList.add(low);
        const card = el.closest(".ios-v15-hcard");
        if (card) card.setAttribute("data-lamp", low);
      }
    });

    // Keep all quick-trade action buttons' data-price synced in place
    document.querySelectorAll("[data-v15-quick][data-secid]").forEach((btn) => {
      const sid = canonSecid(btn.dataset.secid, btn.dataset.name);
      const q = sid ? lookupQ(sid) : null;
      if (q && Number(q.price) > 0) btn.setAttribute("data-price", String(q.price));
    });

    // 4. Sync ios_app.js state, watchlist sparklines & main chart/Hero in place
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      if (st) {
        (st.watchlist || []).forEach((w) => {
          const q = w && lookupQ(w.secid, w.name);
          if (q && Number(q.price) > 0) {
            w.price = q.price;
            if (q.change_pct != null) w.change_pct = q.change_pct;
            if (q.change != null) w.change = q.change;
            if (q.prev_close != null) w.prev_close = q.prev_close;
          }
        });
        (st.overview || []).forEach((o) => {
          const q = o && lookupQ(o.secid || o.code, o.name);
          if (q && Number(q.price) > 0) {
            o.price = q.price;
            if (q.change_pct != null) o.change_pct = q.change_pct;
            if (q.change != null) o.change = q.change;
          }
        });
        if (st.radar && typeof st.radar === "object") {
          [st.radar.candidates, st.radar.items, st.radar.list].forEach((arr) => {
            if (!Array.isArray(arr)) return;
            arr.forEach((c) => {
              const q = c && lookupQ(c.secid || c.code, c.name);
              if (q && Number(q.price) > 0) {
                c.price = q.price;
                c.live_price = q.price;
                if (q.change_pct != null) { c.change_pct = q.change_pct; c.changePct = q.change_pct; }
              }
            });
          });
        }
        syncMainChartAndHero();
        const _allSparkSids = new Set(changedDirMap instanceof Map ? changedDirMap.keys() : []);
        if (quoteMap && typeof quoteMap === "object") {
          Object.keys(quoteMap).forEach((k) => _allSparkSids.add(k));
        }
        syncWatchlistSparksInPlace(_allSparkSids);
        if (typeof ctx.patchWatchInPlace === "function") ctx.patchWatchInPlace();
        if (typeof ctx.syncWidgetThrottled === "function") ctx.syncWidgetThrottled();
      }
    } catch (_) {}

    // 5. Patch V18.5.0 Unified Topbar Pulse Ribbon indices from QUOTE_STORE
    try {
      patchPulseSlotsInPlace(changedDirMap, -1);
    } catch (_) {}
  }


  function syncIosOtcFundRuleCard(st) {
    try {
      const data = st && st.analysis;
      const sid = String((st && st.secid) || (data && data.meta && data.meta.secid) || "").trim().toLowerCase();
      const isOtc = Boolean((data && (data.is_otc_fund || (data.meta && data.meta.asset_type === "otc_fund"))) || sid.startsWith("of."));
      document.querySelectorAll('[data-cm="intraday"], [data-ls-cm="intraday"], [data-cmode="intraday"], [data-chart-mode="intraday"]').forEach((b) => { b.hidden = isOtc; if (isOtc && b.classList.contains("active")) { const kBtn = document.querySelector('[data-cm="kline"], [data-ls-cm="kline"], [data-cmode="kline"], [data-chart-mode="kline"]'); if (kBtn) kBtn.click(); } });
      const existing = document.getElementById("hzIosOtcFundRuleCard");
      if (existing) existing.remove();
    } catch (_) {}
  }

  function reconcileQuoteViews(reason) {
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      if (reason === "stock") {
        syncIosOtcFundRuleCard(st);
        if (st && st.secid && st.analysis && st.analysis.quote) {
          upsertQuote(st.secid, st.analysis.quote, "analyze");
          syncMainChartAndHero({ skipChartRender: true });
        }
        if (!RT.snapTimer && !RT.snapInflight && !RT.paused && !document.hidden && !isAutoRefreshDisabled() && isAnyActiveMarketOpenNow()) {
          scheduleT0Snapshot(2500);
        }
        return;
      }
      if (reason === "intraday") {
        if (st && st.secid && st.intraday && st.intraday.status === "live" && Array.isArray(st.intraday.points) && st.intraday.points.length > 0) {
          const lastPt = st.intraday.points[st.intraday.points.length - 1];
          if (lastPt && Number(lastPt.p) > 0) {
            upsertQuote(st.secid, {
              secid: st.secid,
              price: Number(lastPt.p),
              prev_close: st.intraday.prev_close,
            }, "intraday");
          }
          syncMainChartAndHero({ skipChartRender: true });
          // v25.3.1: Full intraday minute-series backfill into Watchlist sparkline (1:1 with Windows syncIntradayToWlSpark)
          try {
            const wlArr = Array.isArray(st.watchlist) ? st.watchlist : [];
            const canonTarget = canonSecid(st.secid);
            const matchedW = wlArr.find((w) => w && canonSecid(w.secid) === canonTarget);
            if (matchedW && st.intraday.points.length >= 2) {
              const ptsP = [];
              let mn = Infinity, mx = -Infinity;
              for (let i = 0; i < st.intraday.points.length; i++) {
                const pv = Number(st.intraday.points[i] && st.intraday.points[i].p);
                if (Number.isFinite(pv) && pv > 0) {
                  ptsP.push(pv);
                  if (pv < mn) mn = pv;
                  if (pv > mx) mx = pv;
                }
              }
              if (ptsP.length >= 2) {
                const pcVal = Number(st.intraday.prev_close || matchedW.prev_close || ptsP[0]);
                matchedW.spark = Object.assign({}, (matchedW.spark && typeof matchedW.spark === "object" && !Array.isArray(matchedW.spark)) ? matchedW.spark : {}, {
                  p: ptsP,
                  pc: Number.isFinite(pcVal) && pcVal > 0 ? pcVal : ptsP[0],
                  min: mn < Infinity ? mn : ptsP[0],
                  max: mx > -Infinity ? mx : ptsP[0],
                  mode: "intraday",
                  status: st.intraday.status || "live",
                  d: st.intraday.trade_date || st.intraday.date || "",
                  ts: Date.now(),
                });
                if (!RT.sparkRaf && typeof requestAnimationFrame === "function") {
                  RT.sparkRaf = requestAnimationFrame(() => {
                    RT.sparkRaf = 0;
                    try {
                      document.querySelectorAll(".spark-slot[data-spark-sid]").forEach((slot) => {
                        const rawSid = slot.getAttribute("data-spark-sid") || "";
                        if (canonSecid(rawSid) !== canonTarget) return;
                        if (ctx && typeof ctx.miniSparkSVG === "function") slot.innerHTML = ctx.miniSparkSVG(matchedW.change_pct, matchedW.spark, Boolean(slot.dataset && slot.dataset.sparkWide === "1"));
                      });
                    } catch (_) {}
                  });
                }
              }
            }
          } catch (_) {}
        }
        return;
      }
      syncPulseFromOverview();
      patchQuotesInPlace(null, null);
      patchPulseWeatherInPlace();
    } catch (_) {}
  }

  async function fetchRealtimeQuotes(secids, signal, forceRefresh) {
    const api = getApi();
    if (!api || !secids.length) return null;
    const qs = encodeURIComponent(secids.join(","));
    if (forceRefresh) RT.realtimeCooldownUntil = 0;
    if (!RT.realtimeEndpointFallback && Date.now() >= (RT.realtimeCooldownUntil || 0)) {
      try {
        const res = await api(`/api/quotes/realtime?secids=${qs}${forceRefresh ? "&refresh=1" : ""}`, signal ? { signal } : undefined);
        const map = normalizeQuoteMap(res);
        const freshCount = (res && typeof res.fresh_count === "number")
          ? res.fresh_count
          : Object.values(map).filter((q) => q && !q._stale).length;
        const staleSecids = Array.isArray(res && res.stale_secids) ? res.stale_secids : [];
        const failedSecids = Array.isArray(res && res.failed_secids) ? res.failed_secids : [];
        if (Object.keys(map).length > 0 || freshCount > 0) {
          RT.realtimeCooldownUntil = 0;
          if (res && res.market) {
            try { const st = window.__haoziIosRangeCtx && window.__haoziIosRangeCtx.getState(); if (st) st.marketStatus = Object.assign({}, res.market, { _fetchedAt: Date.now() }); } catch (_) {}
          }
          RT.lastSource = (res && (res.data_source || res.source)) || "realtime";
          return { map, freshCount, staleSecids, failedSecids };
        }
        if (res && res.ok === false && /\b404\b|not found|unknown/i.test(String(res.error || ""))) {
          RT.realtimeEndpointFallback = true;
        }
      } catch (e) {
        if (e && e.name === "AbortError") throw e;
        const errStr = String((e && (e.status || e.message)) || e || "");
        if (/\b404\b|not found/i.test(errStr)) {
          RT.realtimeEndpointFallback = true;
        } else {
          RT.realtimeCooldownUntil = Date.now() + 60 * 1000;
        }
      }
    }
    const fb = await api(`/api/quotes/live?secids=${qs}&refresh=1`, signal ? { signal } : undefined);
    if (fb && fb.market) {
      try { const st = window.__haoziIosRangeCtx && window.__haoziIosRangeCtx.getState(); if (st) st.marketStatus = Object.assign({}, fb.market, { _fetchedAt: Date.now() }); } catch (_) {}
    }
    RT.lastSource = (fb && fb.data_source) || "tencent";
    const fbMap = normalizeQuoteMap(fb);
    const fbKeys = Object.keys(fbMap);
    const failedFb = secids.filter((s) => !fbMap[normSecid(s)]);
    return { map: fbMap, freshCount: fbKeys.length, staleSecids: [], failedSecids: failedFb };
  }

  function stopRealtimeTimers() {
    if (RT.snapTimer) { clearTimeout(RT.snapTimer); RT.snapTimer = null; }
    if (RT.intraTimer) { clearTimeout(RT.intraTimer); RT.intraTimer = null; }

    if (RT.wakeTimer) { clearTimeout(RT.wakeTimer); RT.wakeTimer = null; }
    if (RT.fgWatchTimer) { clearTimeout(RT.fgWatchTimer); RT.fgWatchTimer = null; }
    if (RT._freshAgeTimer) { clearInterval(RT._freshAgeTimer); RT._freshAgeTimer = null; }
    if (RT._healDebounceTimer) { clearTimeout(RT._healDebounceTimer); RT._healDebounceTimer = null; }
    stopU1WarmupPoll();
    if (RT.snapAbort) {
      try { RT.snapAbort.abort(); } catch (_) {}
      RT.snapAbort = null;
      RT.snapInflight = false;
      RT.snapInflightAt = 0;
    }
    stopPulseRotation();
    closeSseStream();
  }

  function scheduleMarketWakeup(delayMs) {
    if (RT.wakeTimer) { clearTimeout(RT.wakeTimer); RT.wakeTimer = null; }
    if (RT.paused || document.hidden || isAutoRefreshDisabled()) return;
    RT.wakeTimer = setTimeout(() => {
      RT.wakeTimer = null;
      if (RT.paused || document.hidden || isAutoRefreshDisabled()) return;
      if (isAnyActiveMarketOpenNow()) {
        startRealtimeLoops();
        runT0SnapshotTick(false).catch(() => {});
      } else {
        scheduleMarketWakeup(180000);
      }
    }, delayMs == null ? 180000 : delayMs);
  }

  function closeSseStream() {
    if (RT.sseGuardTimer) { clearTimeout(RT.sseGuardTimer); RT.sseGuardTimer = null; }
    if (RT.sseSource) {
      try { RT.sseSource.close(); } catch (_) {}
      RT.sseSource = null;
    }
    RT.sseSecid = "";
    RT.sseLastMsgAt = 0;
  }

  function getLanServerUrl() {
    try {
      const ctx = window.__haoziIosRangeCtx;
      const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
      const hb = (typeof window !== "undefined" && window.HaoziBackend) ? window.HaoziBackend : null;
      const sets = [
        st && st.settings,
        hb && hb.store && hb.store.settings,
        hb && typeof hb.getSettings === "function" ? hb.getSettings() : null,
      ].filter((s) => s && typeof s === "object");
      if (sets.some((s) => s.use_pc_server === false)) return "";
      const fromSet = (s) => (s && s.use_pc_server !== false && s.pc_server_url) ? s.pc_server_url : "";
      const ls = (typeof localStorage !== "undefined" && localStorage) ? localStorage : null;
      const u = sets.map(fromSet).find(Boolean)
        || (ls && ls.getItem("hz_lan_server_url"))
        || (ls && ls.getItem("pc_server_url"))
        || "";
      const clean = String(u || "").trim().replace(/\/+$/, "");
      return /^https?:\/\/[^/\s]+/i.test(clean) ? clean : "";
    } catch (_) {
      return "";
    }
  }

  function syncSseStream() {
    const optIn = getSseOptIn();
    if (!optIn || RT.paused || document.hidden || isAutoRefreshDisabled() || !isCnMarketOpenNow() || typeof window.EventSource !== "function") {
      closeSseStream();
      return;
    }
    if (RT.sseDegraded && Date.now() < RT.sseDegradedUntil) {
      closeSseStream();
      return;
    }
    const ctx = window.__haoziIosRangeCtx;
    const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
    const isSingleQuote = Boolean(st && st.tab === "quote" && st.quoteSubTab !== "watch" && st.secid);
    if (!isSingleQuote) {
      closeSseStream();
      return;
    }
    const _lanUrl = getLanServerUrl();
    if (!_lanUrl) {
      closeSseStream();
      RT.sseDegraded = false;
      return;
    }
    const targetSid = normSecid(st.secid);
    if (!targetSid || /^(?:crypto|of)\./i.test(targetSid)) {
      closeSseStream();
      return;
    }
    if (RT.sseSource && RT.sseSecid === targetSid) return;
    closeSseStream();
    try {
      const es = new EventSource(_lanUrl + "/api/quotes/sse_single?secid=" + encodeURIComponent(targetSid));
      RT.sseSource = es;
      RT.sseSecid = targetSid;
      RT.sseDegraded = false;
      let gotMsg = false;
      RT.sseGuardTimer = setTimeout(() => {
        if (!gotMsg && RT.sseSource === es) {
          closeSseStream();
          RT.sseDegraded = true;
          RT.sseDegradedUntil = Date.now() + 60000;
          scheduleT0Snapshot(2500);
        }
      }, 6000);
      es.onmessage = (ev) => {
        if (RT.sseSource !== es) return;
        gotMsg = true;
        RT.sseLastMsgAt = Date.now();
        if (RT.sseGuardTimer) { clearTimeout(RT.sseGuardTimer); RT.sseGuardTimer = null; }
        RT.sseDegraded = false;
        try {
          const parsed = JSON.parse(ev.data || "{}");
          const qm = normalizeQuoteMap(parsed);
          if (Object.keys(qm).length) {
            RT.lastSource = "eastmoney_sse";
            patchQuotesInPlace(qm, "sse");
            updateIosFreshnessBadge("ok");
          }
        } catch (_) {}
      };
      es.onerror = () => {
        if (RT.sseSource !== es) return;
        closeSseStream();
        RT.sseDegraded = true;
        RT.sseDegradedUntil = Date.now() + 60000;
        scheduleT0Snapshot(2500);
      };
    } catch (_) {
      closeSseStream();
      RT.sseDegraded = true;
      RT.sseDegradedUntil = Date.now() + 60000;
    }
  }

  function scheduleT0Snapshot(delayMs) {
    if (RT.snapTimer) { clearTimeout(RT.snapTimer); RT.snapTimer = null; }
    if (RT.paused || document.hidden || isAutoRefreshDisabled() || !isAnyActiveMarketOpenNow()) return;
    const waitMs = delayMs == null ? getAdaptiveSnapIntervalMs() : delayMs;
    RT.snapTimer = setTimeout(runT0SnapshotTick, waitMs);
  }

  const _IOS_V1950_SRC_LABELS = {
    tencent: "腾讯行情",
    sina: "新浪行情",
    eastmoney: "东方财富",
    eastmoney_sse: "东财实时",
    sina_crypto: "新浪国内直连",
    htx: "HTX 亚太直连",
    okx_aws: "OKX 亚太镜像",
    binance: "Binance 全球",
    okx: "OKX 全球",
    gate: "Gate.io",
    cryptocompare: "CryptoCompare",
    realtime: "实时通道",
    auto: "智能自动",
  };
  function _iosV1950SrcLabel(k) {
    const s = String(k || "").trim().toLowerCase();
    return _IOS_V1950_SRC_LABELS[s] || (s || "智能选源");
  }
  function _iosV1950FmtTime(ts) {
    if (!ts) return "尚未同步";
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function _iosV1950FmtAge(ts) {
    if (!ts) return "未同步";
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 5) return "刚刚";
    if (sec < 60) return `${sec}秒前`;
    const min = Math.floor(sec / 60);
    return min < 60 ? `${min}分钟前` : `${Math.floor(min / 60)}小时前`;
  }
  function _iosV1950CloseFreshSheet() {
    const bd = document.getElementById("iosV1950FreshBackdrop");
    if (bd) bd.remove();
  }
  function _iosV1950RenderFreshSheetBody() {
    const body = document.getElementById("iosV1950FreshSheetBody");
    if (!body) return;
    const st = RT._freshStatus || "live";
    const badgeTxt = st === "stale" ? "待更新 · 上次数据" : (st === "delayed" ? "短暂延迟" : "同步正常");
    const badgeCls = st === "stale" ? "is-stale" : (st === "delayed" ? "is-delayed" : "is-live");
    const crStat = (window.HaoziBackend && window.HaoziBackend.data && typeof window.HaoziBackend.data.getCryptoSourceStatus === "function")
      ? window.HaoziBackend.data.getCryptoSourceStatus()
      : { mode: "auto", last_source: "" };
    const cMode = crStat.mode || "auto";
    const totalN = Number(RT._freshTotal || 0);
    const okN = Number(RT._freshCount || 0);
    const syncRatio = totalN > 0 ? `${Math.min(okN, totalN)}/${totalN}` : "--";
    const badList = Array.from(new Set([...(RT._freshStale || []), ...(RT._freshFailed || [])]));
    const warnHtml = badList.length
      ? `<div class="ios-v1950-fs-warn">待刷新标的 (${badList.length})：${escH(badList.slice(0, 3).join("、"))}${badList.length > 3 ? " 等" : ""}</div>`
      : "";
    const errHtml = RT._freshErr
      ? `<div class="ios-v1950-fs-warn">最近异常：${escH(RT._freshErr)}</div>`
      : "";
    body.innerHTML = `
      <div class="ios-v1950-fs-head">
        <div>
          <div class="ios-v1950-fs-title">行情连接与刷新</div>
          <div class="ios-v1950-fs-sub"><span class="ios-v1950-fs-dot ${badgeCls}"></span>${badgeTxt} · ${_iosV1950FmtTime(RT._freshLastOk)}（${_iosV1950FmtAge(RT._freshLastOk)}）</div>
        </div>
        <button type="button" class="ios-v1950-fs-close" data-fs-act="close" aria-label="关闭">✕</button>
      </div>
      <div class="ios-v1950-fs-grid">
        <div class="ios-v1950-fs-kv"><span>同步覆盖</span><b>${escH(syncRatio)}</b></div>
        <div class="ios-v1950-fs-kv"><span>股票行情源</span><b>${escH(_iosV1950SrcLabel(RT.lastSource))}</b></div>
        <div class="ios-v1950-fs-kv"><span>加密行情源</span><b>${escH(_iosV1950SrcLabel(crStat.last_source || (cMode === "global_first" ? "binance" : "sina_crypto")))}</b></div>
      </div>
      ${warnHtml}
      ${errHtml}
      <div class="ios-v1950-fs-sec">
        <div class="ios-v1950-fs-label">加密货币数据源策略（免外网直连）</div>
        <div class="ios-v1950-fs-seg" role="group" aria-label="加密货币源策略">
          <button type="button" class="ios-v1950-fs-chip ${cMode === "auto" ? "active" : ""}" data-fs-cmode="auto">智能自动</button>
          <button type="button" class="ios-v1950-fs-chip ${cMode === "cn_first" ? "active" : ""}" data-fs-cmode="cn_first">国内直连优先</button>
          <button type="button" class="ios-v1950-fs-chip ${cMode === "global_first" ? "active" : ""}" data-fs-cmode="global_first">全球直连优先</button>
        </div>
      </div>
      <div class="ios-v1950-fs-actions">
        <button type="button" class="ios-v1950-fs-btn is-primary" data-fs-act="force_all" ${RT._freshSyncing ? "disabled" : ""}>${RT._freshSyncing ? "正在全量同步..." : "全量强制刷新"}</button>
        <button type="button" class="ios-v1950-fs-btn" data-fs-act="reset_cb" ${RT._freshResetting ? "disabled" : ""}>${RT._freshResetting ? "正在重置..." : "重置行情连接"}</button>
      </div>`;
  }
  function openIosFreshnessSheet() {
    if (document.getElementById("iosV1950FreshBackdrop")) { _iosV1950CloseFreshSheet(); return; }
    const bd = document.createElement("div");
    bd.id = "iosV1950FreshBackdrop";
    bd.className = "ios-v1950-fs-backdrop";
    bd.innerHTML = `<div class="ios-v1950-fs-sheet" role="dialog" aria-modal="true" aria-label="行情连接与刷新"><div class="ios-v1950-fs-grab"></div><div id="iosV1950FreshSheetBody"></div></div>`;
    document.body.appendChild(bd);
    bd.addEventListener("click", async (ev) => {
      if (ev.target === bd) { _iosV1950CloseFreshSheet(); return; }
      const cBtn = ev.target.closest("[data-fs-cmode]");
      if (cBtn) {
        const mode = cBtn.dataset.fsCmode || "auto";
        try {
          if (window.HaoziBackend && window.HaoziBackend.data && typeof window.HaoziBackend.data.setCryptoSourceMode === "function") {
            window.HaoziBackend.data.setCryptoSourceMode(mode);
          }
        } catch (_) {}
        _iosV1950RenderFreshSheetBody();
        await runT0SnapshotTick(true).catch(() => {});
        _iosV1950RenderFreshSheetBody();
        return;
      }
      const aBtn = ev.target.closest("[data-fs-act]");
      if (!aBtn) return;
      const act = aBtn.dataset.fsAct;
      if (act === "close") { _iosV1950CloseFreshSheet(); return; }
      if (act === "force_all") {
        if (RT._freshSyncing || aBtn.disabled) return;
        RT._freshSyncing = true;
        _iosV1950RenderFreshSheetBody();
        try {
          RT.realtimeCooldownUntil = 0;
          RT.sseDegraded = false;
          RT.sseDegradedUntil = 0;
          if (window.HaoziBackend && window.HaoziBackend.data && window.HaoziBackend.data.guard && typeof window.HaoziBackend.data.guard.clearSoftCooldowns === "function") {
            window.HaoziBackend.data.guard.clearSoftCooldowns();
          }
          await runT0SnapshotTick(true);
          const ctx = window.__haoziIosRangeCtx;
          if (ctx && typeof ctx.refreshIntraday === "function") {
            try { await ctx.refreshIntraday(true); } catch (_) {}
          }
        } finally {
          RT._freshSyncing = false;
          updateIosFreshnessBadge("tick");
        }
      } else if (act === "reset_cb") {
        if (RT._freshResetting || aBtn.disabled) return;
        RT._freshResetting = true;
        aBtn.disabled = true;
        _iosV1950RenderFreshSheetBody();
        try {
          RT.realtimeCooldownUntil = 0;
          RT.sseDegraded = false;
          RT.sseDegradedUntil = 0;
          RT.snapInflight = false;
          RT._freshFails = 0;
          RT._freshErr = "";
          try {
            if (window.HaoziBackend && window.HaoziBackend.data && window.HaoziBackend.data.guard && typeof window.HaoziBackend.data.guard.clearSoftCooldowns === "function") {
              window.HaoziBackend.data.guard.clearSoftCooldowns();
            }
          } catch (_) {}
          startRealtimeLoops();
          await runT0SnapshotTick(true).catch(() => {});
        } finally {
          RT._freshResetting = false;
          updateIosFreshnessBadge("tick");
          _iosV1950RenderFreshSheetBody();
        }
      }
    });
    try {
      _iosV1950RenderFreshSheetBody();
    } catch (err) {
      const body = document.getElementById("iosV1950FreshSheetBody");
      if (body) {
        body.innerHTML = `<div class="ios-v1950-fs-head"><div class="ios-v1950-fs-title">行情连接与刷新</div><button type="button" class="ios-v1950-fs-close" data-fs-act="close" aria-label="关闭">✕</button></div><div class="ios-v1950-fs-warn">状态渲染异常：${escH(err && err.message ? err.message : String(err || "未知错误"))}</div>`;
      }
    }
  }
  function updateIosFreshnessBadge(event, reason) {
    if (event === "ok") { RT._freshLastOk = Date.now(); RT._freshFails = 0; RT._freshErr = ""; }
    else if (event === "fail") { RT._freshFails = (RT._freshFails || 0) + 1; RT._freshErr = String(reason || "刷新失败"); }
    const el = document.getElementById("iosV1856FreshBadge");
    if (!el) return;
    if (!el.dataset.hzBound) {
      el.dataset.hzBound = "1";
      el.addEventListener("click", (ev) => { ev.stopPropagation(); ev.preventDefault(); openIosFreshnessSheet(); });
    }
    const offline = (typeof navigator !== "undefined" && navigator.onLine === false);
    const activeSession = isAnyActiveMarketOpenNow();
    const ageSec = RT._freshLastOk ? Math.floor((Date.now() - RT._freshLastOk) / 1000) : 0;
    let st = "live";
    if (offline || (RT._freshFails || 0) >= 2 || (activeSession && RT._freshLastOk && ageSec >= 180)) st = "stale";
    else if ((RT._freshFails || 0) === 1 || (activeSession && RT._freshLastOk && ageSec >= 60)) st = "delayed";
    RT._freshStatus = st;
    el.classList.remove("is-live", "is-delayed", "is-stale");
    el.classList.add(st === "stale" ? "is-stale" : (st === "delayed" ? "is-delayed" : "is-live"));
    const txt = el.querySelector(".hz-fresh-txt");
    if (txt) {
      const _nextFreshLbl = RT._freshSyncing ? "同步中" : (st === "stale" ? "待更新" : (st === "delayed" ? "延迟" : (activeSession ? "实时" : "最新")));
      if (window.HaoziDomPatcher) window.HaoziDomPatcher.patchText(txt, _nextFreshLbl);
      else txt.textContent = _nextFreshLbl;
    }
    el.title = st === "stale"
      ? `行情刷新失败（${RT._freshErr || "上次保存数据"}），点击重新获取或查看连接状态`
      : (st === "delayed" ? "行情存在短暂延迟，点击重新获取或查看连接状态" : "行情同步正常，点击重新获取或查看连接状态");
    if (document.getElementById("iosV1950FreshSheetBody")) _iosV1950RenderFreshSheetBody();
  }
  function scheduleSelfHealTick(delayMs) {
    if (document.hidden || isAutoRefreshDisabled()) return;
    if (RT._healDebounceTimer) clearTimeout(RT._healDebounceTimer);
    RT._healDebounceTimer = setTimeout(() => {
      RT._healDebounceTimer = null;
      if (document.hidden || isAutoRefreshDisabled()) return;
      const now = Date.now();
      if (RT.snapInflight && RT._lastHealRunAt && (now - RT._lastHealRunAt) < 1500) return;
      RT._lastHealRunAt = now;
      updateIosFreshnessBadge("tick");
      runT0SnapshotTick(true).catch(() => {});
    }, delayMs == null ? 450 : delayMs);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => { updateIosFreshnessBadge("tick"); scheduleSelfHealTick(450); });
    window.addEventListener("offline", () => { updateIosFreshnessBadge("fail", "网络已断开"); });
    window.addEventListener("haozi:quote-guardian-heal", () => { scheduleSelfHealTick(400); });
    window.addEventListener("haozi:network-changed", (ev) => {
      const detail = ev && ev.detail;
      if (detail && detail.status === "satisfied" && !detail.isInitial) {
        scheduleSelfHealTick(450);
      }
    });
  }
  async function runT0SnapshotTick(forceOnce) {
    const allSids = collectActiveSecids();
    const mktState = getActiveMarketState(allSids);
    const sessionOpen = mktState.anyOpen;
    try { document.documentElement.dataset.marketOpen = sessionOpen ? "1" : "0"; } catch (_) {}
    const nextDelay = getAdaptiveSnapIntervalMs();
    if (!forceOnce && (isRealtimeBlocked() || !sessionOpen)) {
      updateIosFreshnessBadge("tick");
      if (!RT.paused && !document.hidden && !isAutoRefreshDisabled() && sessionOpen) scheduleT0Snapshot(nextDelay);
      return;
    }
    if (RT.snapInflight) {
      if (forceOnce && RT.snapAbort) {
        try { RT.snapAbort.abort(); } catch (_) {}
      } else {
        scheduleT0Snapshot(nextDelay);
        return;
      }
    }
    let targetSids = forceOnce ? allSids : mktState.openSecids;
    // Exclude active SSE single-stock secid only when healthy (received message within 15s) and not forced
    const sseActive = Boolean(
      !forceOnce &&
      RT.sseSource &&
      RT.sseSource.readyState === 1 &&
      !RT.sseDegraded &&
      RT.sseSecid &&
      RT.sseLastMsgAt > 0 &&
      (Date.now() - RT.sseLastMsgAt) < 15000
    );
    if (sseActive) {
      const sseNorm = normSecid(RT.sseSecid);
      targetSids = targetSids.filter((s) => normSecid(s) !== sseNorm);
    }
    if (!targetSids.length) {
      if (sessionOpen) scheduleT0Snapshot(nextDelay);
      return;
    }
    RT.snapInflight = true;
    RT.snapInflightAt = Date.now(); RT._lastQuoteAttempt = RT.snapInflightAt;
    const ctrl = new AbortController();
    RT.snapAbort = ctrl;
    try {
      const resObj = await fetchRealtimeQuotes(targetSids, ctrl.signal, Boolean(forceOnce));
      const qMap = resObj && resObj.map ? resObj.map : null;
      const freshCount = resObj && typeof resObj.freshCount === "number" ? resObj.freshCount : 0;
      const staleSecids = (resObj && Array.isArray(resObj.staleSecids)) ? resObj.staleSecids : [];
      const failedSecids = (resObj && Array.isArray(resObj.failedSecids)) ? resObj.failedSecids : [];
      RT._freshTotal = targetSids.length;
      RT._freshCount = freshCount;
      RT._freshStale = staleSecids;
      RT._freshFailed = failedSecids;
      if (qMap && Object.keys(qMap).length) {
        if (window.HaoziQuoteStore && typeof window.HaoziQuoteStore.upsert === "function") {
          try { window.HaoziQuoteStore.upsert(qMap, { source: "t0_poll", origin: "v15_t0" }); } catch (_) {}
        }
        patchQuotesInPlace(qMap, "t0_poll", { skipGlobalUpsert: true });
        try { evaluateAlertRulesAgainstQuotes(qMap); } catch (_) {}
        try {
          const _islSync = (window.HaoziLiveIsland && typeof window.HaoziLiveIsland.syncFromQuotes === "function")
            ? window.HaoziLiveIsland.syncFromQuotes
            : window.__haoziSyncLiveActivityFromQuotes;
          if (typeof _islSync === "function") {
            const _nowLa = Date.now();
            if (!RT._lastLaSyncAt || (_nowLa - RT._lastLaSyncAt) >= 4000) {
              RT._lastLaSyncAt = _nowLa;
              _islSync(qMap);
            }
          }
        } catch (_) {}
        let curSid = "";
        try {
          const st = window.__haoziIosRangeCtx && window.__haoziIosRangeCtx.getState();
          if (st && st.tab === "quote" && st.secid) curSid = normSecid(st.secid);
        } catch (_) {}
        const curBad = Boolean(curSid && (staleSecids.includes(curSid) || failedSecids.includes(curSid) || (qMap[curSid] && qMap[curSid]._stale)));
        if (freshCount <= 0) updateIosFreshnessBadge("fail", "上游行情暂不可用");
        else if (curBad) updateIosFreshnessBadge("fail", "当前标的刷新失败");
        else updateIosFreshnessBadge("ok");
      } else {
        updateIosFreshnessBadge("fail", "行情返回为空");
      }
    } catch (e) {
      if (!(e && e.name === "AbortError")) updateIosFreshnessBadge("fail", (e && e.message) || "连接超时");
    } finally {
      if (RT.snapAbort === ctrl) {
        RT.snapInflight = false;
        RT.snapInflightAt = 0;
        RT.snapAbort = null;
      }
      if (!RT.paused && !document.hidden && !isAutoRefreshDisabled()) {
        if (isAnyActiveMarketOpenNow()) scheduleT0Snapshot(getAdaptiveSnapIntervalMs());
        else if (!RT.wakeTimer) scheduleMarketWakeup(180000);
      }
    }
  }

  function scheduleT0Intraday(delayMs) {
    if (RT.intraTimer) { clearTimeout(RT.intraTimer); RT.intraTimer = null; }
    if (RT.paused || document.hidden || isAutoRefreshDisabled() || !isAnyActiveMarketOpenNow()) return;
    RT.intraTimer = setTimeout(runT0IntradayTick, delayMs == null ? 12000 : delayMs);
  }

  async function runT0IntradayTick() {
    const anyOpen = isAnyActiveMarketOpenNow();
    if (isRealtimeBlocked() || !anyOpen) {
      if (!RT.paused && !document.hidden && !isAutoRefreshDisabled() && anyOpen) scheduleT0Intraday(12000);
      return;
    }
    if (RT.intraInflight) {
      if (RT.intraInflightAt && (Date.now() - RT.intraInflightAt) > 15000) {
        RT.intraInflight = false;
        RT.intraInflightAt = 0;
      } else {
        if (!RT.paused && !document.hidden && !isAutoRefreshDisabled() && anyOpen) scheduleT0Intraday(12000);
        return;
      }
    }
    const ctx = window.__haoziIosRangeCtx;
    const st = ctx && typeof ctx.getState === "function" ? ctx.getState() : null;
    if (st && st.tab === "quote" && st.quoteSubTab !== "watch" && st.chartMode === "intraday" && typeof ctx.refreshIntraday === "function") {
      if (_iosIsRegionOpen(_iosSecidRegion(st.secid))) {
        const startedAt = Date.now();
        RT.intraInflight = true;
        RT.intraInflightAt = startedAt;
        try { await ctx.refreshIntraday(true); } catch (_) {} finally {
          if (RT.intraInflightAt === startedAt) {
            RT.intraInflight = false;
            RT.intraInflightAt = 0;
          }
        }
      }
    }
    if (!RT.paused && !document.hidden && !isAutoRefreshDisabled() && isAnyActiveMarketOpenNow()) scheduleT0Intraday(12000);
  }

  // runFreshAgeTick owns the minute-level portfolio refresh.
  function startRealtimeLoops() {
    RT.paused = false;
    if (RT.wakeTimer) { clearTimeout(RT.wakeTimer); RT.wakeTimer = null; }
    const anyOpen = isAnyActiveMarketOpenNow();
    try { document.documentElement.dataset.marketOpen = anyOpen ? "1" : "0"; } catch (_) {}
    if (document.hidden || document.visibilityState !== "visible") return;
    if (isAutoRefreshDisabled()) {
      stopRealtimeTimers();
      return;
    }
    if (!RT._freshAgeTimer) {
      RT._freshAgeTimer = setInterval(runFreshAgeTick, 15000);
    }
    syncSseStream();
    if (anyOpen) {
      scheduleT0Snapshot(getAdaptiveSnapIntervalMs());
      scheduleT0Intraday(12000);

      startPulseRotation();
    } else {
      stopPulseRotation();
      scheduleMarketWakeup(180000);
    }
  }

  function onBackground() {
    RT.paused = true;
    stopRealtimeTimers();
  }

  function onForeground(fromNative) {
    const nowFg = Date.now();
    const wasPaused = Boolean(RT.paused);
    if (!wasPaused && RT._lastFgAt && (nowFg - RT._lastFgAt) < 1500) return;
    if (!fromNative && document.hidden) return;
    RT._lastFgAt = nowFg;
    RT.paused = false;
    // Reset stale inflight locks on return from background (wasPaused) or stuck > 15s
    if (RT.snapInflight && (wasPaused || (RT.snapInflightAt && (nowFg - RT.snapInflightAt) > 15000))) {
      if (RT.snapAbort) { try { RT.snapAbort.abort(); } catch (_) {} RT.snapAbort = null; }
      RT.snapInflight = false;
      RT.snapInflightAt = 0;
    }
    if (RT.intraInflight && (wasPaused || (RT.intraInflightAt && (nowFg - RT.intraInflightAt) > 15000))) {
      RT.intraInflight = false;
      RT.intraInflightAt = 0;
    }

    RT.realtimeCooldownUntil = 0;
    try { document.documentElement.dataset.marketOpen = isAnyActiveMarketOpenNow() ? "1" : "0"; } catch (_) {}
    if (isAutoRefreshDisabled()) {
      stopRealtimeTimers();
      patchPulseWeatherInPlace();
      return;
    }
    try {
      if (window.HaoziBackend && window.HaoziBackend.data && window.HaoziBackend.data.guard && typeof window.HaoziBackend.data.guard.clearSoftCooldowns === "function") {
        window.HaoziBackend.data.guard.clearSoftCooldowns();
      }
    } catch (_) {}
    const live = isAnyActiveMarketOpenNow();
    if (!RT.snapInflight && nowFg - (RT._lastQuoteAttempt || 0) >= (live ? Math.min(3000, getAdaptiveSnapIntervalMs()) : 60000)) {
      runT0SnapshotTick(!live).catch(() => {});
    }
    const tab = getActiveTab();
    if (tab === "pool" && (V15.todaySub === "today" || V15.todaySub === "screener")) {
      if (!V15.loadingToday && (RT._todayDirty || !V15.todayData || V15.todayData._hzStage || nowFg - V15._lastTodayFetchAt >= 60000))
        fetchToday(null, false).then(() => renderCurrentView()).catch(() => {});
    } else if (tab === "monitor" && V15.holdingsSub === "holdings") {
      if (!V15.loadingPortfolio && (RT._portfolioDirty || !V15.portfolioData || nowFg - V15._lastPortfolioFetchAt >= 20000))
        fetchPortfolio().then(() => renderCurrentView()).catch(() => {});
    } else if (tab === "quote" && ctx && typeof ctx.silentRefreshAnalysis === "function") {
      const _curSid = (typeof ctx.getState === "function" && ctx.getState() && ctx.getState().secid) || "";
      const _awayMs = nowFg - Number(RT._lastHideAt || 0);
      if (_curSid && (crossedDay || _awayMs >= 90000)) {
        ctx.silentRefreshAnalysis(_curSid);
      }
    }
    patchPulseWeatherInPlace();
    startRealtimeLoops();
    if (RT.fgWatchTimer) { clearTimeout(RT.fgWatchTimer); RT.fgWatchTimer = null; }
    RT.fgWatchTimer = setTimeout(() => {
      RT.fgWatchTimer = null;
      if (!RT.paused && !document.hidden && !isAutoRefreshDisabled() && isAnyActiveMarketOpenNow() && !RT.snapTimer && !RT.snapInflight) {
        startRealtimeLoops();
      }
    }, 450);
  }

  function onTabRender(tab) {
    if (tab === "quote") {
      try { const _stQ = (window.__haoziIosRangeCtx && typeof window.__haoziIosRangeCtx.getState === "function") ? window.__haoziIosRangeCtx.getState() : null; if (_stQ && _stQ.quoteSubTab !== "watch") syncIosOtcFundRuleCard(_stQ); } catch (_) {}
      if (!RT.pulseTimer && !RT.paused && !document.hidden && !isAutoRefreshDisabled() && isCnMarketOpenNow() && isPulseRibbonEligible()) {
        startPulseRotation();
      }
      if (!RT.paused && !document.hidden && !isAutoRefreshDisabled() && !RT.snapInflight && isAnyActiveMarketOpenNow()) {
        if (RT.snapTimer) { clearTimeout(RT.snapTimer); RT.snapTimer = null; }
        scheduleT0Snapshot(getAdaptiveSnapIntervalMs());
      }
    } else {
      stopPulseRotation();
    }
    if (tab !== "pool" || V15.todaySub === "sim") {
      stopU1WarmupPoll();
    } else {
      scheduleU1WarmupPoll(false);
    }
    if (tab === "pool" && (V15.todaySub === "today" || V15.todaySub === "screener")) {
      const stale = RT._todayDirty || !V15.todayData || (Date.now() - V15._lastTodayFetchAt >= 60000);
      if (stale && !V15.loadingToday) {
        RT._todayDirty = false;
        if (V15.todayData) renderCurrentView();
        fetchToday(null, false).then(() => { const _sc = document.getElementById("iosScroll"); const _st = _sc ? _sc.scrollTop : 0; renderCurrentView(); patchQuotesInPlace(null, null); if (_sc && _st > 0) _sc.scrollTop = _st; });
      } else {
        renderCurrentView();
        patchQuotesInPlace(null, null);
      }
      return;
    }
    if (tab === "monitor" && V15.holdingsSub === "holdings") {
      hydratePortfolioFromCache();
      const stale = RT._portfolioDirty || !V15.portfolioData || Boolean(V15.portfolioData && V15.portfolioData._swr_snapshot) || (Date.now() - V15._lastPortfolioFetchAt > 20000);
      if (stale && !V15.loadingPortfolio) {
        RT._portfolioDirty = false;
        if (V15.portfolioData) renderCurrentView();
        fetchPortfolio().then(() => { const _sc = document.getElementById("iosScroll"); const _st = _sc ? _sc.scrollTop : 0; renderCurrentView(); patchQuotesInPlace(null, null); if (_sc && _st > 0) _sc.scrollTop = _st; });
      } else {
        renderCurrentView();
        patchQuotesInPlace(null, null);
      }
      return;
    }
    renderCurrentView();
    patchQuotesInPlace(null, null);
  }

  function openRealtimeSettingsSheet() {
    const openSheet = window.__haoziOpenSheet;
    const closeSheet = window.__haoziCloseSheet;
    if (typeof openSheet !== "function") return;
    const optIn = getSseOptIn();
    const isOpen = isCnMarketOpenNow();
    const hasLanSrv = Boolean(getLanServerUrl());
    const statusTxt = !isOpen
      ? "休市自动冻结（省电零请求）"
      : (!hasLanSrv
        ? "本地直连：当前自选 2.5s 实时更新 · 分时 12s 同步 · 后台静默更新"
        : (optIn ? (RT.sseDegraded ? "实时连接波动，已自动切回定时刷新" : "个股实时更新已开启（异常时自动补刷）") : "盘中 2.5s 实时更新 · 分时 12s 同步 · 后台静默更新"));
    const bodyHtml = `
      <div class="ios-v15-sheet">
        <div class="ios-v15-rt-status">当前状态：${escH(statusTxt)}</div>
        <div class="ios-v15-rt-row">
          <div class="ios-v15-rt-info">
            <div class="ios-v15-name">个股实时推送增强${hasLanSrv ? "" : "（仅连接桌面端可用）"}</div>
            <div class="ios-v15-muted">${hasLanSrv ? "默认关闭。仅在盘中查看个股详情时生效，网络波动时自动切回定时刷新。" : "当前为手机独立模式，已自动优选行情源定时更新，无需额外开启实时通道。"}</div>
          </div>
          <label class="ios-v15-switch" aria-label="个股实时推送增强开关">
            <input type="checkbox" id="v15SseOptInToggle" ${optIn && hasLanSrv ? "checked" : ""} ${hasLanSrv ? "" : "disabled"}>
            <span class="ios-v15-slider"></span>
          </label>
        </div>
        <div class="ios-v15-sheet-acts">
          <button type="button" class="ios-btn primary" id="v15RtCloseBtn">完成</button>
        </div>
      </div>
    `;
    openSheet("实时行情与调度设置", bodyHtml, {
      afterRender: () => {
        const cb = document.getElementById("v15SseOptInToggle");
        if (cb) {
          cb.onchange = () => {
            const on = Boolean(cb.checked);
            setSseOptIn(on);
            RT.sseDegraded = false;
            RT.sseDegradedUntil = 0;
            syncSseStream();
            renderCurrentView({ force: true });
            toast(on ? "已开启个股实时更新（异常时自动切回定时刷新）" : "已关闭实时更新，改用定时刷新");
          };
        }
        const closeBtn = document.getElementById("v15RtCloseBtn");
        if (closeBtn) closeBtn.onclick = () => { if (typeof closeSheet === "function") closeSheet(); };
      },
    });
  }

  function setSubView(tab, sub) {
    if (tab === "pool" && (sub === "today" || sub === "screener" || sub === "sim")) V15.todaySub = sub;
    if (tab === "monitor") V15.holdingsSub = "holdings";
    if (tab === "pool" && (V15.todaySub === "today" || V15.todaySub === "screener") && RT._todayDirty && !V15.loadingToday) {
      RT._todayDirty = false;
      fetchToday().then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
    } else if (tab === "monitor" && V15.holdingsSub === "holdings" && RT._portfolioDirty && !V15.loadingPortfolio) {
      RT._portfolioDirty = false;
      fetchPortfolio().then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
    }
    renderCurrentView();
  }

  function clearTodayLocalCaches() {
    try {
      ["etf_e2a", "stock_f1", "autopilot"].forEach((m) => {
        const k = "hz_v15_ios_today_cache_" + m;
        try { localStorage.removeItem(k); } catch (_) {}
        delete RT._cacheMeta[k];
      });
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && k.startsWith("hz_v15_ios_today_cache_")) {
          try { localStorage.removeItem(k); } catch (_) {}
          delete RT._cacheMeta[k];
        }
      }
      Object.keys(RT._cacheMeta).forEach((k) => {
        if (k.startsWith("hz_v15_ios_today_cache_")) delete RT._cacheMeta[k];
      });
    } catch (_) {}
  }

  async function refreshAll(forceRefresh) {
    clearTodayLocalCaches();
    delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
    await Promise.all([fetchToday(null, forceRefresh, true), fetchPortfolio(true, Boolean(forceRefresh))]);
    renderCurrentView();
    try {
      const ctx = window.__haoziIosRangeCtx;
      if (ctx) {
        if (typeof ctx.refreshWatchlist === "function") Promise.resolve(ctx.refreshWatchlist(false)).catch(() => {});
        const st = typeof ctx.getState === "function" ? ctx.getState() : null;
        if (st && st.tab === "monitor" && typeof ctx.loadMonitor === "function") {
          Promise.resolve(ctx.loadMonitor(false, { silent: true })).catch(() => {});
        }
      }
    } catch (_) {}
    patchQuotesInPlace(null, null);
  }

  function invalidateAfterSettings() {
    ++V15._todayReqSeq; V15.loadingToday = false;
    clearTodayLocalCaches();
    try { localStorage.removeItem("hz_v15_ios_portfolio_cache"); } catch (_) {}
    delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
    V15.todayData = null;
    V15.portfolioData = null;
    V15._lastTodayFetchAt = 0;
    V15._lastPortfolioFetchAt = 0;
    if (isAutoRefreshDisabled()) {
      stopRealtimeTimers();
    } else {
      startRealtimeLoops();
    }
    const tab = getActiveTab();
    if (tab === "pool" && (V15.todaySub === "today" || V15.todaySub === "screener")) {
      fetchToday(null, true, true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
    } else if (tab === "monitor" && V15.holdingsSub === "holdings") {
      fetchPortfolio(true).then(() => { renderCurrentView({ force: true }); patchQuotesInPlace(null, null); }).catch(() => {});
    }
  }

  function invalidatePoolCacheAndRefresh(triggerReload) {
    try {
      if (window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") {
        window.HaoziU1Engine.invalidateCache();
      }
    } catch (_) {}
    clearTodayLocalCaches();
    try { localStorage.removeItem("hz_v15_ios_portfolio_cache"); } catch (_) {}
    try { localStorage.removeItem("hz_v23_today_snap"); } catch (_) {}
    delete RT._cacheMeta["hz_v15_ios_portfolio_cache"];
    ++V15._todayReqSeq; V15.loadingToday = false;
    V15.todayData = null;
    V15._lastTodayFetchAt = 0;
    RT._todayDirty = true;
    if (triggerReload && !document.hidden && getActiveTab() === "pool" && V15.todaySub !== "sim") {
      return fetchToday(null, true, true)
        .then(() => {
          renderCurrentView({ force: true });
          patchQuotesInPlace(null, null);
        })
        .catch(() => {});
    }
    return Promise.resolve();
  }

  function bindEvents() {
    document.addEventListener("click", (ev) => {
      const rib = document.getElementById("iosV15PulseRibbon");
      if (!rib) return;
      const wChip = ev.target && ev.target.closest ? ev.target.closest("#iosV15WeatherChip") : null;
      if (wChip) {
        ev.stopPropagation();
        setPulsePopoverOpen(!PULSE.popoverOpen);
        return;
      }
      const popIdxBtn = ev.target && ev.target.closest ? ev.target.closest("[data-pr-pop-secid]") : null;
      if (popIdxBtn) {
        const sid = popIdxBtn.getAttribute("data-pr-pop-secid");
        setPulsePopoverOpen(false);
        if (sid) openQuote(sid);
        return;
      }
      const prActEl = ev.target && ev.target.closest ? ev.target.closest("[data-pr-action]") : null;
      if (prActEl) {
        const act = prActEl.getAttribute("data-pr-action");
        const sIdx = Number(prActEl.getAttribute("data-pr-slot-idx"));
        if (act === "kline") {
          const sid = getPulseSlotSecid(Number.isFinite(sIdx) ? sIdx : 0);
          setPulsePopoverOpen(false);
          if (sid) openQuote(sid);
        } else if (act === "cycle") {
          cyclePulseSlot(Number.isFinite(sIdx) ? sIdx : 1, true);
        }
        return;
      }
      if (PULSE.popoverOpen && !rib.contains(ev.target)) {
        setPulsePopoverOpen(false);
      }
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && PULSE.popoverOpen) setPulsePopoverOpen(false);
      if ((ev.key === "Enter" || ev.key === " ") && ev.target && ev.target.closest) {
        const openEl = ev.target.closest("[data-v15-open]");
        if (openEl && !ev.target.closest("button")) {
          ev.preventDefault();
          openQuote(openEl.dataset.v15Open);
        }
      }
    });

    let resizeRaf = 0;
    window.addEventListener("resize", () => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        const w = isWidePulseViewport();
        if (PULSE.lastResizeWide !== w) {
          PULSE.lastResizeWide = w;
          patchPulseSlotsInPlace(null, -1);
        }
      });
    });

    document.addEventListener("click", async (ev) => {
      const target = ev.target && ev.target.closest ? ev.target.closest("[data-v25-board-filter],[data-v25-profile],[data-v23-near-add],[data-v15-tsub],[data-v15-hsub],[data-v15-mode],[data-v15-action],[data-v15-quick],[data-v15-stop],[data-v15-lock],[data-v15-open],[data-v15-jump],[data-v23-scr-filter],[data-v23-go-screener]") : null;
      if (!target) return;
      const sc = document.getElementById("iosScroll");

      if (target.dataset.v25Profile) {
        ev.stopPropagation();
        const nextProf = String(target.dataset.v25Profile || "").trim().toLowerCase();
        if (nextProf !== "elite_4s" || target.classList.contains("is-active")) return;
        try { if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("selection"); } catch (_) {}
        const seg = target.closest(".v25-prof-seg");
        const _pLblMap = { elite_4s: "U1 精选 4 只" };
        if (seg) { seg.querySelectorAll(".v25-prof-btn").forEach((b) => { const isN = b.dataset.v25Profile === nextProf; b.classList.toggle("is-active", isN); b.disabled = true; if (isN) b.textContent = (_pLblMap[nextProf] || nextProf) + "·切换中"; }); } else { target.disabled = true; }
        try { localStorage.setItem("hz_u1_profile", nextProf); } catch (_) {}
        ++V15._todayReqSeq; V15.loadingToday = false;
        try {
          // v26.0 Stage 1: Non-blocking background config persist + instant local RAM Lake profile switch (no forceRef=true, no fetchPortfolio(true,true))
          RT._portfolioDirty = true;
          const _api = typeof getApi === "function" ? getApi() : null;
          if (typeof _api === "function") {
            await _api("/api/autopilot/config", { method: "POST", body: JSON.stringify({ action: "update_settings", u1_profile: nextProf }) }).catch(() => {});
          }
          await fetchToday(null, false, false);
          renderCurrentView({ force: true });
          const pLbl = _pLblMap[nextProf] || "精选4槽";
          const _u1Now = V15.todayData && V15.todayData.u1_portfolio;
          const _cntInfo = _u1Now ? ` · 精华 ${(Array.isArray(_u1Now.ranked_candidates) ? _u1Now.ranked_candidates.length : 0)} 只 / 临近 ${(Array.isArray(_u1Now.near_breakouts) ? _u1Now.near_breakouts.length : 0)} 只` : "";
          toast("已切换至「" + pLbl + "」" + _cntInfo);
        } catch (err) {
          toast((err && err.message) || "切换档位失败");
          renderCurrentView({ force: true });
        } finally {
          if (seg) { seg.querySelectorAll(".v25-prof-btn").forEach((b) => { b.disabled = false; }); } else { target.disabled = false; }
        }
        return;
      }
      if (target.dataset.v23NearAdd) {
        ev.stopPropagation();
        if (target.disabled) return;
        const sid = target.dataset.v23NearAdd;
        const nm = target.dataset.name || sid;
        target.disabled = true;
        target.textContent = "添加中…";
        try {
          const _api = typeof getApi === "function" ? getApi() : null;
          if (typeof _api !== "function") throw new Error("功能加载中，请稍后再试");
          const wRes = await _api("/api/watchlist", { method: "POST", body: JSON.stringify({ action: "add", secid: sid, name: nm }) });
          if (!wRes || wRes.ok === false) throw new Error((wRes && wRes.error) || "加入自选失败");
          const _rctx = window.__haoziIosRangeCtx || null;
          const _st = _rctx && typeof _rctx.getState === "function" ? _rctx.getState() : null;
          if (_st && Array.isArray(wRes.watchlist)) _st.watchlist = wRes.watchlist;
          try { window.HaoziEventBus?.emit?.("watchlist:changed", { source: "v23_near_add", secid: sid, preserveData: true }); } catch (_) {}
          target.textContent = "已在自选";
          target.classList.add("is-added");
          toast(`已将 ${nm} 加入自选`);
        } catch (err) {
          target.disabled = false;
          target.textContent = "+ 自选";
          toast((err && err.message) || "加入自选失败");
        }
        return;
      }
      if (target.dataset.v26AllocMode) {
        const nextM = hzNormAllocMode(target.dataset.v26AllocMode);
        if (nextM !== hzGetAllocMode()) {
          try { window.HaoziNative?.haptic?.("selection")?.catch?.(() => {}); } catch (_) {}
          hzSetAllocMode(nextM);
          renderCurrentView({ force: true });
          toast(`已切换：${HZ_ALLOC_META[nextM].shortTitle}`);
          try { Promise.resolve(fetchToday(null, false, true)).then(() => renderCurrentView()).catch(() => {}); } catch (_) {}
        }
        return;
      }
      if (target.dataset.v25BoardFilter) {
        if (target.dataset.v25BoardFilter !== V15.screenerBoard) { try { window.HaoziNative?.haptic?.("selection")?.catch?.(()=>{}); } catch (_) {} }
        V15.screenerBoard = target.dataset.v25BoardFilter || "all";
        renderCurrentView({ force: true });
        return;
      }
      if (target.dataset.v23ScrFilter) {
        if (target.dataset.v23ScrFilter !== V15.screenerFilter) { try { window.HaoziNative?.haptic?.("selection")?.catch?.(()=>{}); } catch (_) {} }
        const fromFunnelRow = Boolean(target.classList && target.classList.contains("v25-shud-item"));
        V15.screenerFilter = target.dataset.v23ScrFilter || "eligible";
        renderCurrentView({ force: true });
        if (fromFunnelRow) {
          requestAnimationFrame(() => {
            const listEl = document.querySelector("#iosScroll .v23-scr-list, .v23-scr-list");
            if (listEl && typeof listEl.scrollIntoView === "function") {
              listEl.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          });
        }
        return;
      }
      if (target.dataset.v23GoScreener) {
        const _smG = window.__hzScrollMap || V15.scrollBySub;
        if (sc) _smG["pool:" + V15.todaySub] = sc.scrollTop;
        V15.todaySub = "screener";
        V15.screenerMode = "barbell";
        renderCurrentView({ force: true });
        if (sc) sc.scrollTop = 0;
        return;
      }
      if (target.dataset.v15Tsub) {
        if (target.dataset.v15Tsub !== V15.todaySub) { try { window.HaoziNative?.haptic?.("selection")?.catch?.(()=>{}); } catch (_) {} }
        const _smT = window.__hzScrollMap || V15.scrollBySub;
        if (sc) _smT["pool:" + V15.todaySub] = sc.scrollTop;
        V15.todaySub = target.dataset.v15Tsub;
        if (V15.todaySub === "sim") {
          stopU1WarmupPoll();
          if (typeof window.__haoziSwitchIosTodaySim === "function") window.__haoziSwitchIosTodaySim(true);
        } else {
          if (typeof window.__haoziSwitchIosTodaySim === "function") window.__haoziSwitchIosTodaySim(false);
          if (V15.todaySub === "screener") {
            V15.screenerMode = "barbell";
          } else {
            const aBtn = document.querySelector('#iosScroll [data-psub="autopilot"]');
            if (aBtn && !aBtn.classList.contains("active")) aBtn.click();
          }
          scheduleU1WarmupPoll(false);
        }
        renderCurrentView();
        if (sc) sc.scrollTop = (window.__hzScrollMap || V15.scrollBySub)["pool:" + V15.todaySub] || 0;
        return;
      }
      if (target.dataset.v15Hsub) {
        const _smH = window.__hzScrollMap || V15.scrollBySub;
        if (sc) _smH["monitor:" + V15.holdingsSub] = sc.scrollTop;
        V15.holdingsSub = target.dataset.v15Hsub;
        if (V15.holdingsSub === "sim") {
          const simBtn = document.querySelector('#v90RiskSeg [data-rsub="sim"]');
          if (simBtn && !simBtn.classList.contains("active")) simBtn.click();
        } else {
          const monBtn = document.querySelector('#v90RiskSeg [data-rsub="monitor"]');
          if (monBtn && !monBtn.classList.contains("active")) monBtn.click();
        }
        renderCurrentView();
        if (sc) sc.scrollTop = (window.__hzScrollMap || V15.scrollBySub)["monitor:" + V15.holdingsSub] || 0;
        return;
      }
      if (target.dataset.v15Mode) {
        const nextMode = (window.HaoziU1Engine && typeof window.HaoziU1Engine.normalizeEngine === "function")
          ? window.HaoziU1Engine.normalizeEngine(target.dataset.v15Mode)
          : "u1_barbell_v23";
        V15.mode = nextMode;
        try { localStorage.setItem("hz_v15_today_engine", nextMode); } catch (_) {}
        V15.todayData = null;
        const p = fetchToday(nextMode, false);
        renderCurrentView({ skipAutoFetch: true });
        await p.catch(() => {});
        renderCurrentView({ force: true });
        return;
      }
      if (target.dataset.v15Jump) {
        if (target.dataset.v15Jump === "monitor") V15.holdingsSub = "holdings";
        jumpTab(target.dataset.v15Jump);
        return;
      }
      if (target.dataset.v15Open) {
        openQuote(target.dataset.v15Open);
        return;
      }
      if (target.dataset.v15Quick) {
        if (target.disabled || (getActiveTab() === "pool" && target.dataset.secid && hzLocked(V15.todayData))) return;
        openQuickTradeSheet({
          side: target.dataset.v15Quick,
          secid: target.dataset.secid || "",
          name: target.dataset.name || "",
          price: target.dataset.price || "",
          shares: target.dataset.shares || "",
          stop_price: target.dataset.stop || "",
        });
        return;
      }
      if (target.dataset.v15Stop) {
        openStopLossSheet(target.dataset.v15Stop);
        return;
      }
      if (target.dataset.v15Lock) {
        if (target.disabled) return;
        target.disabled = true;
        try {
          const res = await postQuickTrade({ side: "lock_breakeven", secid: target.dataset.v15Lock });
          if (res && res.ok !== false) {
            toast("已将止损位上移至成本保本位");
            try { if (window.HaoziEventBus) window.HaoziEventBus.emit("portfolio:changed", { source: "ios_v15_ui", side: "lock_breakeven", secid: target.dataset.v15Lock }); } catch (_) {}
            await refreshAll(false);
            try { window.HaoziLiveIsland?.refreshNow?.({ force: true, silent: true }); } catch (_) {}
          } else {
            toast((res && res.error) || "操作失败");
          }
        } catch (e) {
          toast("操作失败：" + String((e && e.message) || e));
        } finally {
          target.disabled = false;
        }
        return;
      }
      const act = target.dataset.v15Action;
      if (act === "batch-lock-breakeven") {
        if (target.disabled) return;
        const sids = String(target.dataset.lockSecids || "").split(",").map((s) => s.trim()).filter(Boolean);
        if (!sids.length) return;
        target.disabled = true;
        let okCnt = 0;
        try {
          for (const sid of sids) {
            try {
              const r = await postQuickTrade({ side: "lock_breakeven", secid: sid });
              if (r && r.ok !== false) okCnt += 1;
            } catch (_) {}
          }
          if (okCnt > 0) {
            toast(`已为 ${okCnt} 只持仓上移至成本保本位`);
            try { if (window.HaoziEventBus) window.HaoziEventBus.emit("portfolio:changed", { source: "ios_v15_ui", side: "batch_lock_breakeven" }); } catch (_) {}
            await refreshAll(false);
          } else {
            toast("批量上移保本未完成，请稍后重试");
          }
        } finally {
          target.disabled = false;
        }
        return;
      }
      if (act === "edit-capital") {
        openCapitalSheet();
      } else if (act === "cashflow") {
        openCashflowSheet();
      } else if (act === "open-alerts-drawer") {
        openAlertsDrawer();
      } else if (act === "open-ledger-journal") {
        openLedgerJournalDrawer("csv");
      } else if (act === "open-realtime-sheet") {
        document.querySelectorAll(".ios-v25-more-menu").forEach((m) => { m.hidden = true; });
        openRealtimeSettingsSheet();
      } else if (act === "toggle-more-menu") {
        const wrap = target.closest(".ios-v25-more-wrap");
        const menu = wrap && wrap.querySelector(".ios-v25-more-menu");
        if (menu) {
          const willOpen = menu.hidden;
          document.querySelectorAll(".ios-v25-more-menu").forEach((m) => { m.hidden = true; });
          document.querySelectorAll("[data-v15-action=toggle-more-menu]").forEach((b) => b.setAttribute("aria-expanded", "false"));
          menu.hidden = !willOpen;
          target.setAttribute("aria-expanded", willOpen ? "true" : "false");
        }
      } else if (act === "open-playbook") {
        document.querySelectorAll(".ios-v25-more-menu").forEach((m) => { m.hidden = true; });
        if (typeof window.__haoziOpenPlaybook === "function") window.__haoziOpenPlaybook();
      } else if (act === "v315-heal-bench") {
        if (target.disabled) return;
        target.disabled = true;
        const origTxt = target.textContent;
        target.textContent = "正在下载补齐基准日线…";
        try {
          if (typeof window.__haoziApi === "function") {
            await window.__haoziApi("/api/cache/predownload", { method: "POST", body: JSON.stringify({ rescan: false }) });
          }
          await fetchToday(null, true, true);
          renderCurrentView();
          toast("基准日线补齐完成，已重新核对");
        } catch (_) {
          toast("基准日线补齐失败，请检查网络后重试");
        } finally {
          if (target.isConnected) { target.disabled = false; target.textContent = origTxt; }
        }
      } else if (act === "refresh-today") {
        if (V15.loadingToday || target.disabled) return;
        target.disabled = true;
        try {
          const res = await fetchToday(null, true, true);
          renderCurrentView();
          if (!res || !res._stale) {
            toast(res?._hzStage ? "本次结果暂未确认，仅供查看" : res && res.ok !== false ? "已刷新今日建议" : ((res && res.error) || "刷新失败，请稍后重试"));
          }
        } finally {
          if (target.isConnected) target.disabled = false;
        }
      } else if (act === "refresh-portfolio") {
        if (V15.loadingPortfolio || target.disabled) return;
        target.disabled = true;
        try {
          const res = await fetchPortfolio(true, true);
          renderCurrentView();
          if (!res || !res._stale) {
            toast(res && res.ok !== false ? "已刷新持仓行情" : ((res && res.error) || "刷新失败，请稍后重试"));
          }
        } finally {
          if (target.isConnected) target.disabled = false;
        }
      } else if (act === "copy-plan") {
        const _tdRo = V15.todayData || {};
        const _u1Ro = _tdRo.u1_portfolio || {};
        const _isRo = Boolean(_tdRo._offline_snapshot || _tdRo.offline_fallback || _tdRo.research_only || _u1Ro.research_only);
        const rawTxt = String((_tdRo.actions && _tdRo.actions.copy_text) || "");
        const txt = rawTxt ? (_isRo ? `【过期/只读，仅供复盘】\n${rawTxt}` : rawTxt) : "";
        const ok = await copyTextSafe(txt);
        toast(ok ? (_isRo ? "已复制历史只读清单" : "已复制今日行动清单") : "当前暂无可复制的清单");
      } else if (act === "batch-apply") {
        if (V15.batchSubmitting || target.disabled) return;
        const _tdRoB = V15.todayData || {};
        const _u1RoB = _tdRoB.u1_portfolio || {};
        if (_tdRoB._offline_snapshot || _tdRoB.offline_fallback || _tdRoB.research_only || _u1RoB.research_only) {
          toast("当前为历史只读/研究模式，请刷新实时数据后再记入持仓");
          return;
        }
        const acts = (V15.todayData && V15.todayData.actions) || {};
        const mapO = (arr, defSide) => (Array.isArray(arr) ? arr : [])
          .filter((x) => x && typeof x === "object")
          .map((o) => {
            const sid = String(o.secid || o.code || "");
            const rawShares = Math.abs(num(o.delta_shares != null ? o.delta_shares : (o.shares != null ? o.shares : o.qty), 0));
            const baseSh = /^crypto\./i.test(sid) ? (Math.round(rawShares * 1e6) / 1e6) : Math.round(rawShares);
            const _curAm = hzGetAllocMode();
            const _u1Am = V15.todayData && V15.todayData.u1_portfolio && V15.todayData.u1_portfolio.alloc_mode;
            const _aScale = (_u1Am === _curAm) ? 1.0 : HZ_ALLOC_META[_curAm].eqScale;
            const shares = (!/^crypto\./i.test(sid) && String(o.action || defSide).toLowerCase() === "buy" && _aScale < 0.999) ? hzScaleSharesForAlloc(baseSh, sid, _aScale) : baseSh;
            return { side: String(o.action || defSide).toLowerCase(), secid: sid, name: o.name || "", price: num(o.price, 0), shares, stop_price: Number.isFinite(Number(o.stop_price)) && Number(o.stop_price) > 0 ? Number(o.stop_price) : null };
          })
          .filter((o) => o.secid && Number.isFinite(o.price) && o.price > 0 && Number.isFinite(o.shares) && o.shares > 0);
        const u1Obj = (V15.todayData && V15.todayData.u1_portfolio) || null;
        const u1To = (u1Obj && u1Obj.today_orders) || null;
        const _curAmB = hzGetAllocMode();
        const _apPlanB = (u1Obj && u1Obj.alloc_plan && u1Obj.alloc_plan.mode === _curAmB) ? u1Obj.alloc_plan : null;
        let ords = [];
        if (u1To) {
          const _aSells = mapO((u1To.sells || []).filter((s) => s && !s.deferred && String(s.sell_type || s.reason_code || s.status || "").toUpperCase() !== "DEFER_SELL").map((s) => Object.assign({ secid: v23CodeToSecid(s.code) }, s)), "sell");
          const _soldSet = new Set(_aSells.map((x) => x.secid));
          const _trims = _apPlanB && Array.isArray(_apPlanB.barbell_trims)
            ? _apPlanB.barbell_trims
                .filter((t) => t && !t.deferred && !t.t1_locked && num(t.shares, 0) > 0 && num(t.price, 0) > 0)
                .map((t) => ({ side: "sell", secid: v23CodeToSecid(t.secid || t.code), name: t.name || t.code || "", price: num(t.price, 0), shares: Math.round(num(t.shares, 0)), stop_price: null }))
                .filter((o) => o.secid && !_soldSet.has(o.secid) && o.price > 0 && o.shares > 0)
            : [];
          _trims.forEach((o) => _soldSet.add(o.secid));
          const _etfListB = (_apPlanB && Array.isArray(_apPlanB.etfs)) ? _apPlanB.etfs : [];
          const _defSells = _etfListB
            .filter((ef) => ef && String(ef.action || "").toUpperCase() === "SELL" && num(ef.held_shares, 0) > 0 && num(ef.price, 0) > 0)
            .slice()
            .sort((a, b) => Number(a.exec_priority || a.action_priority || 9) - Number(b.exec_priority || b.action_priority || 9))
            .map((ef) => {
              const hSh = Math.round(num(ef.held_shares, 0));
              const dSh = Math.round(num(ef.delta_shares != null ? ef.delta_shares : ef.action_shares, 0));
              // v31.3.0 #07: Never fallback dSh <= 0 to full held_shares liquidation
              const sh = (dSh >= 100 && hSh > 0) ? Math.min(dSh, hSh) : 0;
              return { side: "sell", secid: v23CodeToSecid(ef.secid || ef.code), name: ef.name || ef.code || "", price: num(ef.price, 0), shares: sh, stop_price: null };
            })
            .filter((o) => o.secid && o.price > 0 && o.shares > 0);
          const _aBuys = mapO((u1To.buys || []).map((b) => Object.assign({ secid: v23CodeToSecid(b.code), stop_price: b.stop_ref }, b)), "buy");
          const _defBuys = _etfListB
            .filter((ef) => ef && String(ef.action || "").toUpperCase() === "BUY" && num(ef.price, 0) > 0)
            .map((ef) => {
              const sh = Math.round(num(ef.delta_shares != null ? ef.delta_shares : ef.action_shares, 0));
              return { side: "buy", secid: v23CodeToSecid(ef.secid || ef.code), name: ef.name || ef.code || "", price: num(ef.price, 0), shares: sh, stop_price: null };
            })
            .filter((o) => o.secid && o.price > 0 && o.shares >= 100);
          ords = _aSells.concat(_trims, _defSells, _aBuys, _defBuys);
        } else {
          ords = mapO(acts.sell, "sell").concat(mapO(acts.buy, "buy"));
        }
        if (!ords.length) { toast("今日暂无有效价格与股数的行动单"); return; }
        const _sCntIos = ords.filter((x) => x.side === "sell").length;
        const _bCntIos = ords.filter((x) => x.side === "buy").length;
        const _rawBuysIos = (u1To && Array.isArray(u1To.buys)) ? u1To.buys : (Array.isArray(acts.buy) ? acts.buy : []);
        const _chaseWarnsIos = _rawBuysIos.filter((o) => {
          if (!o) return false;
          const sid = v23CodeToSecid(o.secid || o.code);
          const lpx = Number((window.HaoziQuoteHub?.get?.(sid)?.price || window.HaoziQuoteStore?.get?.(sid)?.price) || 0);
          const mcap = Number(o.max_chase_price || (Number(o.price) > 0 ? Number(o.price) * 1.03 : 0));
          return Number.isFinite(lpx) && lpx > 0 && Number.isFinite(mcap) && mcap > 0 && lpx > mcap;
        }).map((o) => String(o.name || o.code || ""));
        const _sigGateIosB = (u1Obj && u1Obj.signal_gate) ? u1Obj.signal_gate : null;
        const _intradayWarnIos = (_sigGateIosB && _sigGateIosB.phase === "INTRADAY_PREVIEW")
          ? "\n⏳ 提示：当前为 14:50 前盘中预演期，收盘前信号可能变动！"
          : "";
        const _warnTxtIos = (_chaseWarnsIos.length ? `\n⚠️ 注意：${_chaseWarnsIos.join("、")} 盘中实时价已高于追高上限(+3%)！` : "") + _intradayWarnIos;
        if (typeof window !== "undefined" && typeof window.confirm === "function") {
          if (!window.confirm(`确认批量记入实盘持仓？\n共 ${ords.length} 笔（卖出 ${_sCntIos} 笔 · 买入 ${_bCntIos} 笔）${_warnTxtIos}`)) return;
        }
        V15.batchSubmitting = true;
        target.disabled = true;
        try {
          // v31.3.0 #13: Attach deterministic per-plan idempotency_key to prevent duplicate buy/sell on retry
          const _bDay = String((V15.todayData && (V15.todayData.asof_date || V15.todayData.date)) || new Date().toISOString().slice(0, 10)).slice(0, 10);
          const _bSigRaw = ords.map((o) => `${o.side}:${o.secid}:${o.shares}:${Number(o.price || 0).toFixed(4)}`).join("|");
          let _bHash = 2166136261;
          for (let _hi = 0; _hi < _bSigRaw.length; _hi++) {
            _bHash ^= _bSigRaw.charCodeAt(_hi);
            _bHash = Math.imul(_bHash, 16777619) >>> 0;
          }
          const _batchIdemBase = `ios_batch_${_bDay}_${_curAmB}_${_bHash.toString(16)}`;
          const _ordsWithIdem = ords.map((o, _oi) => Object.assign({}, o, { idempotency_key: `${_batchIdemBase}_${_oi}` }));
          const res = await postQuickTrade({ side: "batch", idempotency_key: _batchIdemBase, orders: _ordsWithIdem });
          if (res && res.ok !== false) {
            toast("已将今日行动单批量记入持仓");
            try { if (window.HaoziEventBus) window.HaoziEventBus.emit("portfolio:changed", { source: "ios_v15_ui", side: "batch", count: ords.length }); } catch (_) {}
            await refreshAll(false);
          } else {
            toast((res && res.error) || "批量入账失败");
          }
        } catch (e) {
          toast("批量入账失败：" + String((e && e.message) || e));
        } finally {
          V15.batchSubmitting = false;
          if (target.isConnected) target.disabled = false;
        }
      }
    });

    const tabbar = document.getElementById("iosTabbar");
    if (tabbar) {
      tabbar.addEventListener("click", () => {
        if (PULSE.popoverOpen) setPulsePopoverOpen(false);
        setTimeout(() => onTabRender(getActiveTab()), 20);
      });
    }

    window.addEventListener("online", () => {
      RT.todayRetryCnt = 0;
      if (RT.todayRetryTimer) { clearTimeout(RT.todayRetryTimer); RT.todayRetryTimer = null; }
      RT.holdRetryCnt = 0;
      if (RT.holdRetryTimer) { clearTimeout(RT.holdRetryTimer); RT.holdRetryTimer = null; }
      const tab = getActiveTab();
      const needHeal = (V15.todayData && (V15.todayData.ok === false || V15.todayData._offline_snapshot)) ||
        (V15.portfolioData && (V15.portfolioData.ok === false || V15.portfolioData._offline_snapshot));
      if (needHeal || tab === "pool" || tab === "monitor") {
        refreshAll(true);
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") onBackground();
      else { checkIosCnDayAndCheckpoints(false); onForeground(false); }
    });
    window.addEventListener("hz:foreground-resume", (ev) => {
      const det = (ev && ev.detail) || {};
      const awaySec = Number(det.awaySeconds || 0);
      const crossedDay = Boolean(det.crossedDay);
      if (crossedDay) {
        checkIosCnDayAndCheckpoints(true);
      } else if (awaySec >= 30) {
        RT.todayRetryCnt = 0;
        if (RT.todayRetryTimer) { clearTimeout(RT.todayRetryTimer); RT.todayRetryTimer = null; }
        RT.holdRetryCnt = 0;
        if (RT.holdRetryTimer) { clearTimeout(RT.holdRetryTimer); RT.holdRetryTimer = null; }
        checkIosCnDayAndCheckpoints(false);
      } else {
        checkIosCnDayAndCheckpoints(false);
      }
      onForeground(true);
    });
    window.addEventListener("pagehide", () => { onBackground(); });
    window.addEventListener("pageshow", () => { onForeground(false); });
    window.addEventListener("focus", () => {
      if (RT.paused || (!RT.snapTimer && !RT.snapInflight && isAnyActiveMarketOpenNow())) onForeground(false);
    });

    const sc = document.getElementById("iosScroll");
    if (sc && typeof MutationObserver === "function") {
      // Strictly childList only on #iosScroll, rAF-coalesced & reentrancy-guarded
      const mo = new MutationObserver(() => {
        if (V15._mutating || V15._moRaf) return;
        V15._moRaf = requestAnimationFrame(() => {
          V15._moRaf = 0;
          if (!V15._mutating) renderCurrentView();
        });
      });
      V15._mo = mo;
      mo.observe(sc, { childList: true });
    }
  }

  function init() {
    if (typeof window.__haoziStopLegacyCockpit === "function") {
      try { window.__haoziStopLegacyCockpit(); } catch (_) {}
    }
    ensureV16Styles();
    bindEvents();
    bindEventBusListeners();
    ensurePulseRibbon();
    const prevV60Sync = window.__v60SyncIosCockpit;
    window.__v60SyncIosCockpit = function () {
      if (typeof prevV60Sync === "function") {
        try { prevV60Sync(); } catch (_) {}
      }
      try {
        ensurePulseRibbon();
        syncPulseFromOverview();
        patchPulseWeatherInPlace();
        patchPulseSlotsInPlace(null, -1);
      } catch (_) {}
    };
    setTimeout(() => {
      ensurePulseRibbon();
      syncPulseFromOverview();
      patchPulseWeatherInPlace();
      patchPulseSlotsInPlace(null, -1);
      renderCurrentView();
      if (!V15.portfolioData && !V15.loadingPortfolio) {
        fetchPortfolio().then(() => { if (QUOTE_STORE.size) patchQuotesInPlace(null, null); }).catch(() => {});
      }
      startRealtimeLoops();
      // Hydrate index prices once on launch even if market is currently closed
      runT0SnapshotTick(true).catch(() => {});
    }, 120);
  }

  window.HaoziIosV15UI = {
    ownsRealtime: true,
    quoteStore: QUOTE_STORE,
    invalidateAfterSettings,
    invalidatePoolCacheAndRefresh,
    reconcileQuoteViews,
    refreshAll,
    fetchToday,
    refreshQuotesNow: () => runT0SnapshotTick(true),
    // Chart choice is independent of session hours. OTC funds publish NAV only.
    resolveDefaultChartMode: sid => /^of\./i.test(String(sid || "").trim()) ? "kline" : "intraday",
    fetchPortfolio,
    openQuickTradeSheet,
    openCapitalSheet,
    openCashflowSheet,
    openRealtimeSettingsSheet,
    setSubView,
    getTodaySub: () => V15.todaySub,
    getHoldingsSub: () => V15.holdingsSub,
    getPortfolioPositions: () => (V15.portfolioData && Array.isArray(V15.portfolioData.positions)) ? V15.portfolioData.positions : [],
    renderCurrentView,
    onTabRender,
    onBackground,
    onForeground: () => onForeground(true),
    patchQuotesInPlace,
    getSseOptIn,
    setSseOptIn,
    openAlertsDrawer,
    openLedgerJournalDrawer,
    fetchAlertRules,
    ALERT_RULE_TYPES,
    renderNavBenchmarkCardHtml,
    renderAttributionCardHtml,
    renderAtrSizingHtml,
    renderConflictWarningHtml,
    renderTodayHtml,
    renderHoldingsHtml,
  };

  const _prevV15MemWarn = window.__haoziOnMemoryWarning;
  window.__haoziOnMemoryWarning = function () {
    if (typeof _prevV15MemWarn === "function") {
      try { _prevV15MemWarn(); } catch (_) {}
    }
    try {
      const keep = new Set(collectActiveSecids());
      for (const k of Array.from(QUOTE_STORE.keys())) {
        if (!keep.has(k) && QUOTE_STORE.size > 40) QUOTE_STORE.delete(k);
      }
      while (QUOTE_STORE.size > 40) {
        const fk = QUOTE_STORE.keys().next().value;
        if (fk == null) break;
        QUOTE_STORE.delete(fk);
      }
      RT.dirtySparkSids.clear();
      RT._lastChartSig = "";
    } catch (_) {}
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  // === v20.27.0 Smart Idle Background Pool Scanner + Unified Today Picks Card ===
  function _iosIsPoolFreshToday(d) {
    if (!d || d.status !== "done") return false;
    const bj = new Date(Date.now() + 8 * 3600000);
    const todayS = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, "0")}-${String(bj.getUTCDate()).padStart(2, "0")}`;
    const scanDate = String(d.scan_date || String(d.updated_at || "").slice(0, 10));
    if (scanDate !== todayS) return false;
    const wk = bj.getUTCDay(), mins = bj.getUTCHours() * 60 + bj.getUTCMinutes();
    const scanTsMs = Number(d.scan_ts || 0);
    const ageMs = Math.max(0, Date.now() - scanTsMs);
    if (wk >= 1 && wk <= 5 && mins >= 565 && scanTsMs > 0) {
      const scanBj = new Date(scanTsMs + 8 * 3600000);
      if ((scanBj.getUTCHours() * 60 + scanBj.getUTCMinutes()) < 565) return false;
    }
    if (wk >= 1 && wk <= 5 && mins >= 565 && mins <= 905 && ageMs > 1200000) return false;
    if (wk >= 1 && wk <= 5 && mins >= 905 && !d.post_close_settled) return false;
    return true;
  }
  window.__hzIosLastActAt = Date.now();
  ["pointerdown", "touchstart", "keydown"].forEach((ev) => {
    try { document.addEventListener(ev, () => { window.__hzIosLastActAt = Date.now(); }, { passive: true }); } catch (_) {}
  });
  let _iosSmartPoolStarted = false;
  function _startIosSmartIdlePool() {
    if (_iosSmartPoolStarted) return;
    _iosSmartPoolStarted = true;
    const _tick = () => {
      if (document.hidden) return;
      if (typeof window.__hzIosIsBusy === "function" && window.__hzIosIsBusy()) return;
      if (Date.now() - Number(window.__hzIosLastActAt || 0) < 3500) return;
      const cur = window.__hzIosPool;
      if (!cur || !_iosIsPoolFreshToday(cur)) {
        if (typeof window.__hzIosLoadPool === "function") {
          window.__hzIosLoadPool(Boolean(cur && cur.status === "done"), { silent: true }).catch(() => {});
        }
      }
    };
    // v23.9.0: retired legacy full-market radar background polling (unified U1 screener only)
    void _tick;
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", _startIosSmartIdlePool, { once: true });
  else _startIosSmartIdlePool();

  window.__hzRenderIosTodayPicksHtml = function (poolObj) {
    const pData = poolObj || window.__hzIosPool || null;
    const isScan = Boolean((pData && pData.status === "scanning") || (typeof window.__hzIosIsBusy === "function" && window.__hzIosIsBusy() && !pData));
    const isFresh = Boolean(pData && _iosIsPoolFreshToday(pData));
    const allItems = Array.isArray(pData && pData.items) ? pData.items.filter((x) => x && x.timing_tier !== "FILTERED_OUT") : [];
    const freshCnt = allItems.filter((x) => x.timing_tier === "FRESH_BUY").length;
    const nearCnt = allItems.filter((x) => x.timing_tier === "NEAR_BUY").length;
    const earlyCnt = allItems.filter((x) => x.timing_tier === "EARLY_HOLD").length;
    const statusCls = isScan ? "is-scanning" : (isFresh ? "is-fresh" : "is-stale");
    const statusTxt = isScan
      ? "后台空闲扫描中…"
      : (isFresh ? (String(pData.freshness_label || "").replace(/\s*·\s*$/, "") || `今日 ${(String(pData.updated_at || "").match(/\d{2}:\d{2}/) || ["--"])[0]} 已更新`) : "待手动刷新");
    const topPicks = allItems.slice(0, 5);
    const tierMeta = (it) => {
      if (it.timing_tier === "FRESH_BUY") return { cls: "is-buy", txt: it.timing_label || "今日新买点" };
      if (it.timing_tier === "NEAR_BUY") return { cls: "is-near", txt: it.timing_label || "临近买点" };
      return { cls: "is-early", txt: it.timing_label || "刚启动" };
    };
    const listHtml = (!pData || (isScan && !topPicks.length))
      ? `<div class="ios-v15-empty">${isScan ? "正在后台执行全市场两阶段严苛胜率/盈利扫描，完成后自动呈现今日结论…" : "请点击右上角「刷新」获取最新 U1 严选标的与今日结论。"}</div>`
      : (!topPicks.length
        ? `<div class="ios-v15-empty">今日无高胜算新买点，空仓/守持仓。</div>`
        : topPicks.map((it) => {
            const tm = tierMeta(it);
            const dec = (it.asset_type === "fund" || /^(51|56|58|15|16)/.test(String(it.code || ""))) ? 3 : 2;
            const resCnt = Number(it.resonance_count || 0);
            const pxVal = it.price != null ? Number(it.price).toFixed(dec) : "--";
            const chg = Number(it.change_pct);
            const chgCls = Number.isFinite(chg) ? (chg > 0 ? "up" : (chg < 0 ? "down" : "")) : "";
            const chgStr = Number.isFinite(chg) ? `${chg > 0 ? "+" : ""}${chg.toFixed(2)}%` : "--";
            const retStr = it.total_return_pct != null ? `${Number(it.total_return_pct) > 0 ? "+" : ""}${Number(it.total_return_pct).toFixed(1)}%` : "--";
            const winStr = it.win_rate_pct != null ? `${Number(it.win_rate_pct).toFixed(0)}%` : "--";
            return `
              <div class="ios-v2027-pick-row" data-v15-open="${escH(it.secid)}">
                <div class="ios-v2027-pick-main">
                  <div class="ios-v2027-pick-hd">
                    <span class="ios-v15-name">${escH(it.name)}</span>
                    <span class="ios-v15-code">${escH(it.code)}</span>
                    <span class="ios-v2027-tier-pill ${tm.cls}">${escH(tm.txt)}</span>
                  </div>
                  <div class="ios-v2027-pick-sub">
                    <span>${escH(it.best_mode_label || "双核优选")}${resCnt >= 2 ? " · 双核共振" : ""}</span>
                    <span>1年 ${retStr} · 胜率 ${winStr}${it.stop_ref ? ` · 止损¥${Number(it.stop_ref).toFixed(2)}` : ""}${it.rr_ratio ? ` · R/R ${Number(it.rr_ratio).toFixed(1)}` : ""}</span>
                  </div>
                </div>
                <div class="ios-v2027-pick-r">
                  <div class="mono ${chgCls}" style="font-size:13px;font-weight:700;">¥${pxVal}</div>
                  <div class="mono ${chgCls}" style="font-size:12px;">${chgStr}</div>
                </div>
              </div>`;
          }).join(""));
    return `
      <div class="gcard ios-v15-card ios-v2027-picks-card" id="iosV2027TodayPicksCard">
        <div class="ios-v15-card-hd" style="flex-wrap:wrap;gap:6px;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="ios-v15-card-title">今日高胜算选股结论</span>
            <span class="ios-v2027-fresh-pill ${statusCls}">${escH(statusTxt)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <button type="button" class="ios-v15-linkbtn" data-v2027-ios-action="refresh-pool">${isScan ? "扫描中…" : "刷新"}</button>
            <button type="button" class="ios-v15-linkbtn" data-v2027-ios-action="go-pool">全部 ›</button>
          </div>
        </div>
        <div class="ios-v2027-counts-strip">新买点 <b>${freshCnt}</b> · 临近买点 <b>${nearCnt}</b> · 刚启动 <b>${earlyCnt}</b></div>
        ${listHtml}
      </div>`;
  };

  window.addEventListener("haozi:pool-updated", (ev) => {
    const el = document.getElementById("iosV2027TodayPicksCard");
    if (el && typeof window.__hzRenderIosTodayPicksHtml === "function") {
      const wrap = document.createElement("div");
      wrap.innerHTML = window.__hzRenderIosTodayPicksHtml(ev && ev.detail);
      if (wrap.firstElementChild) el.replaceWith(wrap.firstElementChild);
    }
  });

  document.addEventListener("click", (ev) => {
    const btn = ev.target && ev.target.closest && ev.target.closest("[data-v2027-ios-action]");
    if (!btn) return;
    const act = btn.getAttribute("data-v2027-ios-action");
    if (act === "refresh-pool" && typeof window.__hzIosLoadPool === "function") {
      btn.textContent = "扫描中…";
      window.__hzIosLoadPool(true, { silent: false }).catch(() => {});
    } else if (act === "go-pool") {
      const scrBtn = document.querySelector('[data-v15-tsub="screener"]') || document.querySelector('#iosScroll [data-psub="radar"]');
      if (scrBtn) scrBtn.click();
    }
  });


  /* =========================================================================
   * IOS-NEW-3: Lightweight, idempotent ECharts setOption visual-compaction hook
   * Optimizes K-line, Intraday, and Equity charts without touching ios_app.js.
   * ========================================================================= */
  const V23_COMPACT_CHART_IDS = new Set([
    "mainChartBox", "simChartBox",
    "mainChart", "equityChart", "intradayChart", "klineChart"
  ]);

  function _v23IsTargetChartDom(dom) {
    if (!dom) return false;
    const id = String(dom.id || "");
    if (V23_COMPACT_CHART_IDS.has(id)) return true;
    try {
      if (dom.classList && dom.classList.contains("chart-box")) return true;
    } catch (_) {}
    return false;
  }

  function _v23CloneShallow(obj) {
    if (!obj || typeof obj !== "object") return obj;
    return Array.isArray(obj) ? obj.slice() : Object.assign({}, obj);
  }

  function _v23OptimizeCompactChartOption(dom, opt) {
    try {
      if (!opt || typeof opt !== "object") return opt;
      const rawSeries = Array.isArray(opt.series) ? opt.series : [];
      if (!rawSeries.length) return opt;

      // Require grid+yAxis or xAxis+yAxis before touching layout/axes (protects incremental setOption calls)
      const hasFullLayout = Boolean((opt.grid && opt.yAxis) || (opt.xAxis && opt.yAxis));
      const isKline = rawSeries.some((s) => s && s.type === "candlestick");
      const isIntraday = !isKline && rawSeries.some((s) => s && s.type === "line" && (s.name === "现价" || s.name === "分时")) && Array.isArray(opt.yAxis) && opt.yAxis.length >= 2;
      const isEquity = !isKline && !isIntraday && hasFullLayout && rawSeries.every((s) => s && (s.type === "line" || s.type === "scatter") && Array.isArray(s.data));

      if (!isKline && !(isIntraday && hasFullLayout) && !isEquity) return opt;

      // Clone top-level option so caller's object is NEVER mutated in place
      const nextOpt = Object.assign({}, opt);

      // 1) K-line chart compaction + dynamic Y-axis tight bounds + collision-free markLine labels
      if (isKline) {
        // Compute rough price span from candlestick data for markLine collision detection
        let kLo = Infinity, kHi = -Infinity;
        for (const s of rawSeries) {
          if (!s || s.type !== "candlestick" || !Array.isArray(s.data)) continue;
          for (let i = 0; i < s.data.length; i++) {
            const d = s.data[i];
            if (Array.isArray(d)) {
              for (let j = 0; j < Math.min(4, d.length); j++) {
                const v = Number(d[j]);
                if (Number.isFinite(v) && v > 0) {
                  if (v < kLo) kLo = v;
                  if (v > kHi) kHi = v;
                }
              }
            }
          }
        }
        const kSpan = (Number.isFinite(kLo) && Number.isFinite(kHi) && kHi > kLo) ? (kHi - kLo) : 0;
        // [DO_NOT_DELETE] 375px 窄屏图表宽度防塌陷守卫：DOM 尚未完成排版时提供安全回退宽度，防止窄屏 SVG 挤压变形
        const chartW = (dom && typeof dom.clientWidth === "number" && dom.clientWidth > 0) ? dom.clientWidth : 375;
        const isNarrow = chartW <= 430;

        nextOpt.series = rawSeries.map((s) => {
          if (!s || s.type !== "candlestick" || !s.markLine || !Array.isArray(s.markLine.data)) return s;
          const mlData = s.markLine.data;
          let breakoutY = null;
          let hasStartBottomOther = false;
          for (const ml of mlData) {
            if (!ml || !ml.label) continue;
            const fmt = typeof ml.label.formatter === "string" ? ml.label.formatter : "";
            const yv = Number(ml.yAxis);
            if (/突破观察/.test(fmt) && Number.isFinite(yv)) breakoutY = yv;
            if (!/(?:U1|组合)\s*止损/.test(fmt) && ml.label.position === "insideStartBottom") hasStartBottomOther = true;
          }
          const nextMlData = mlData.map((ml) => {
            if (!ml || !ml.label) return ml;
            const fmt = typeof ml.label.formatter === "string" ? ml.label.formatter : "";
            const isU1Stop = /(?:U1|组合)\s*止损/.test(fmt);
            const isBreakout = /突破观察/.test(fmt);
            if (!isU1Stop && !isBreakout) return ml;
            const nextLabel = Object.assign({}, ml.label);
            if (isBreakout) {
              nextLabel.position = "insideStartTop";
              if (nextLabel.distance == null) nextLabel.distance = [4, 2];
            } else if (isU1Stop) {
              const yv = Number(ml.yAxis);
              const nearBreakout = (breakoutY !== null && Number.isFinite(yv) && kSpan > 0 && Math.abs(yv - breakoutY) / kSpan < 0.14);
              const nearBottom = (Number.isFinite(yv) && Number.isFinite(kLo) && kSpan > 0 && (yv - kLo) / kSpan < 0.08);
              if (hasStartBottomOther || (isNarrow && nearBreakout)) {
                nextLabel.position = nearBottom ? "insideEndTop" : "insideEndBottom";
              } else {
                nextLabel.position = nearBottom ? "insideStartTop" : "insideStartBottom";
              }
              if (nextLabel.distance == null) nextLabel.distance = [4, 2];
            }
            return Object.assign({}, ml, { label: nextLabel });
          });
          return Object.assign({}, s, { markLine: Object.assign({}, s.markLine, { data: nextMlData }) });
        });

        if (hasFullLayout) {
          const rawY = Array.isArray(opt.yAxis) ? opt.yAxis : [opt.yAxis];
          const nextY = rawY.map((ax) => _v23CloneShallow(ax));
          const y0 = nextY[0];
          const noLeftY = !y0 || y0.position === "right";
          const dzList = Array.isArray(opt.dataZoom) ? opt.dataZoom : (opt.dataZoom ? [opt.dataZoom] : []);
          const hasSliderZoom = dzList.some((z) => z && z.type === "slider");
          if (hasSliderZoom) {
            nextOpt.dataZoom = dzList.map((z) => {
              if (!z || z.type !== "slider") return z;
              return Object.assign({}, z, { bottom: 2, height: Math.min(Number(z.height) || 14, 14) });
            });
          }
          if (Array.isArray(opt.grid) && opt.grid.length >= 2) {
            const nextGrid = opt.grid.map((g) => _v23CloneShallow(g));
            const g0 = nextGrid[0];
            const g1 = nextGrid[1];
            if (g0 && typeof g0 === "object") {
              if (noLeftY) g0.left = 6;
              g0.top = 8;
              g0.height = hasSliderZoom ? "62%" : "68%";
              delete g0.bottom;
            }
            if (g1 && typeof g1 === "object") {
              if (noLeftY) g1.left = 6;
              g1.top = hasSliderZoom ? "73%" : "79%";
              g1.height = hasSliderZoom ? "12%" : "14%";
              delete g1.bottom;
            }
            nextOpt.grid = nextGrid;
          }
          if (y0 && typeof y0 === "object") {
            y0.scale = true;
            y0.min = function (v) {
              if (!v || !Number.isFinite(v.min) || !Number.isFinite(v.max)) return v && v.min;
              const span = Math.max(v.max - v.min, Math.abs(v.max) * 0.02, 1e-4);
              return v.min - span * 0.05;
            };
            y0.max = function (v) {
              if (!v || !Number.isFinite(v.min) || !Number.isFinite(v.max)) return v && v.max;
              const span = Math.max(v.max - v.min, Math.abs(v.max) * 0.02, 1e-4);
              return v.max + span * 0.07;
            };
          }
          nextOpt.yAxis = Array.isArray(opt.yAxis) ? nextY : nextY[0];
        }
        return nextOpt;
      }

      // 2) Intraday chart compaction + asymmetric Y-axis tight bounds synced 1:1 with right pct axis
      if (isIntraday && hasFullLayout) {
        if (Array.isArray(opt.grid) && opt.grid.length >= 2) {
          const nextGrid = opt.grid.map((g) => _v23CloneShallow(g));
          const g0 = nextGrid[0];
          const g1 = nextGrid[1];
          if (g0 && typeof g0 === "object") {
            g0.top = 8;
            g0.height = "66%";
            delete g0.bottom;
          }
          if (g1 && typeof g1 === "object") {
            g1.top = "78%";
            g1.height = "14%";
            delete g1.bottom;
          }
          nextOpt.grid = nextGrid;
        }
        const priceSer = rawSeries.find((s) => s && s.type === "line" && (s.name === "现价" || s.name === "分时")) || rawSeries[0];
        let prevC = null;
        if (priceSer && priceSer.markLine && Array.isArray(priceSer.markLine.data) && priceSer.markLine.data.length) {
          const candPrev = Number(priceSer.markLine.data[0] && priceSer.markLine.data[0].yAxis);
          if (Number.isFinite(candPrev) && candPrev > 0) prevC = candPrev;
        }
        let pLo = Infinity, pHi = -Infinity, pCnt = 0;
        for (const s of rawSeries) {
          if (!s || s.type !== "line" || (s.yAxisIndex && s.yAxisIndex !== 0) || !Array.isArray(s.data)) continue;
          for (let i = 0; i < s.data.length; i++) {
            const pt = s.data[i];
            const val = Array.isArray(pt) ? Number(pt[1]) : (pt && typeof pt === "object" ? Number(pt.value) : Number(pt));
            if (Number.isFinite(val) && val > 0) {
              if (val < pLo) pLo = val;
              if (val > pHi) pHi = val;
              pCnt++;
            }
          }
        }
        const nextY = opt.yAxis.map((ax) => _v23CloneShallow(ax));
        const y0 = nextY[0];
        if (prevC && prevC > 0 && pCnt >= 1 && Number.isFinite(pLo) && Number.isFinite(pHi) && y0 && typeof y0 === "object") {
          const lo = Math.min(prevC, pLo);
          const hi = Math.max(prevC, pHi);
          const rawSpan = hi - lo;
          // Flat / one-word limit / single-point protection: guarantee non-zero finite span
          const span = rawSpan > 1e-9 ? Math.max(rawSpan, prevC * 0.002, 1e-4) : Math.max(prevC * 0.005, 1e-4);
          const pad = rawSpan > 1e-9 ? span * 0.08 : span * 0.5;
          const tightMin = Math.max(0, lo - pad);
          const tightMax = hi + pad;
          const oldMin = Number(y0.min);
          const oldMax = Number(y0.max);
          const oldSpan = (Number.isFinite(oldMin) && Number.isFinite(oldMax) && oldMax > oldMin) ? (oldMax - oldMin) : Infinity;
          const tightSpan = tightMax - tightMin;
          if (Number.isFinite(tightMin) && Number.isFinite(tightMax) && tightSpan > 1e-9 && (oldSpan > tightSpan * 1.12 || !Number.isFinite(oldSpan))) {
            const splits = 4;
            y0.min = tightMin;
            y0.max = tightMax;
            y0.splitNumber = splits;
            y0.interval = tightSpan / splits;
            y0.alignTicks = false;
            const yPctIdx = nextY.findIndex((ax, idx) => idx > 0 && ax && (ax.gridIndex === 0 || ax.gridIndex == null) && ax.position === "right");
            if (yPctIdx > 0) {
              const yPct = nextY[yPctIdx];
              const pctMin = ((tightMin - prevC) / prevC) * 100;
              const pctMax = ((tightMax - prevC) / prevC) * 100;
              const pctSpan = pctMax - pctMin;
              if (Number.isFinite(pctMin) && Number.isFinite(pctMax) && pctSpan > 1e-9) {
                yPct.min = pctMin;
                yPct.max = pctMax;
                yPct.splitNumber = splits;
                yPct.interval = pctSpan / splits;
                yPct.alignTicks = false;
              }
            }
            const newZr = Math.max(0.06, Math.min(0.94, (tightMax - prevC) / Math.max(1e-9, tightSpan)));
            const _resyncGrad = (grad) => {
              if (!grad || typeof grad !== "object" || !Array.isArray(grad.colorStops)) return null;
              const stops = grad.colorStops.map((st) => _v23CloneShallow(st));
              if (stops.length === 5) {
                stops[1].offset = Math.max(0.02, newZr - 0.01);
                stops[2].offset = newZr;
                stops[3].offset = Math.min(0.98, newZr + 0.01);
              } else if (stops.length === 3) {
                stops[1].offset = newZr;
              } else {
                return null;
              }
              if (window.echarts && window.echarts.graphic && typeof window.echarts.graphic.LinearGradient === "function") {
                return new window.echarts.graphic.LinearGradient(grad.x || 0, grad.y || 0, grad.x2 || 0, grad.y2 != null ? grad.y2 : 1, stops, Boolean(grad.global));
              }
              const cloned = _v23CloneShallow(grad);
              cloned.colorStops = stops;
              return cloned;
            };
            if (priceSer) {
              const pIdx = rawSeries.indexOf(priceSer);
              const nextAreaCol = priceSer.areaStyle && _resyncGrad(priceSer.areaStyle.color);
              const nextLineCol = priceSer.lineStyle && _resyncGrad(priceSer.lineStyle.color);
              if (pIdx >= 0 && (nextAreaCol || nextLineCol)) {
                const nextSerList = rawSeries.slice();
                const nextPriceSer = _v23CloneShallow(priceSer);
                if (nextAreaCol) nextPriceSer.areaStyle = Object.assign(_v23CloneShallow(priceSer.areaStyle), { color: nextAreaCol });
                if (nextLineCol) nextPriceSer.lineStyle = Object.assign(_v23CloneShallow(priceSer.lineStyle), { color: nextLineCol });
                nextSerList[pIdx] = nextPriceSer;
                nextOpt.series = Array.isArray(opt.series) ? nextSerList : nextPriceSer;
              }
            }
          }
        }
        nextOpt.yAxis = nextY;
        return nextOpt;
      }

      // 3) Equity curve chart compaction
      if (isEquity) {
        const rawY = Array.isArray(opt.yAxis) ? opt.yAxis : [opt.yAxis];
        const nextY = rawY.map((ax) => _v23CloneShallow(ax));
        const y0 = nextY[0];
        const noLeftY = !y0 || y0.position === "right";
        if (opt.grid) {
          const isArrG = Array.isArray(opt.grid);
          const nextGrid = isArrG ? opt.grid.map((g) => _v23CloneShallow(g)) : _v23CloneShallow(opt.grid);
          const g = isArrG ? nextGrid[0] : nextGrid;
          if (g && typeof g === "object") {
            if (noLeftY) g.left = 6;
            g.top = opt.legend ? (rawSeries.length >= 3 ? 28 : 24) : 8;
            g.bottom = 22;
          }
          nextOpt.grid = nextGrid;
        }
        if (y0 && typeof y0 === "object") {
          y0.scale = true;
          if (y0.min == null) {
            y0.min = function (v) {
              if (!v || !Number.isFinite(v.min) || !Number.isFinite(v.max)) return v && v.min;
              const span = Math.max(v.max - v.min, Math.abs(v.max) * 0.02, 1e-4);
              return v.min - span * 0.06;
            };
          }
          if (y0.max == null) {
            y0.max = function (v) {
              if (!v || !Number.isFinite(v.min) || !Number.isFinite(v.max)) return v && v.max;
              const span = Math.max(v.max - v.min, Math.abs(v.max) * 0.02, 1e-4);
              return v.max + span * 0.06;
            };
          }
        }
        nextOpt.yAxis = Array.isArray(opt.yAxis) ? nextY : nextY[0];
        return nextOpt;
      }
    } catch (_) {}
    return opt;
  }

  function _v23BindChartResizeSync(dom, inst) {
    try {
      if (!dom || !inst || typeof ResizeObserver !== "function") return;
      dom.__hzCompactInst = inst;
      if (dom.__hzCompactRo) return;
      let rafId = 0;
      const ro = new ResizeObserver(() => {
        if (rafId) return;
        rafId = (typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 16))(() => {
          rafId = 0;
          try {
            const cur = dom.__hzCompactInst;
            if (!cur || (typeof cur.isDisposed === "function" && cur.isDisposed())) {
              ro.disconnect();
              delete dom.__hzCompactRo;
              delete dom.__hzCompactInst;
              return;
            }
            if (dom.clientWidth > 0 && dom.clientHeight > 0 && typeof cur.resize === "function") {
              cur.resize();
            }
          } catch (_) {}
        });
      });
      ro.observe(dom);
      dom.__hzCompactRo = ro;
    } catch (_) {}
  }

  function _v23WrapECharts(ec) {
    if (!ec || typeof ec.init !== "function" || ec.init.__hzCompactHooked) return false;
    const origInit = ec.init;
    const wrappedInit = function (dom) {
      const inst = origInit.apply(this, arguments);
      try {
        if (inst && typeof inst.setOption === "function" && !inst.setOption.__hzCompactHooked && _v23IsTargetChartDom(dom)) {
          const origSetOption = inst.setOption;
          const wrappedSetOption = function (opt) {
            let nextOpt = opt;
            try {
              nextOpt = _v23OptimizeCompactChartOption(dom, opt);
            } catch (_) {
              nextOpt = opt;
            }
            const args = Array.prototype.slice.call(arguments);
            args[0] = nextOpt;
            return origSetOption.apply(this, args);
          };
          wrappedSetOption.__hzCompactHooked = true;
          inst.setOption = wrappedSetOption;
          _v23BindChartResizeSync(dom, inst);
        }
      } catch (_) {}
      return inst;
    };
    wrappedInit.__hzCompactHooked = true;
    ec.init = wrappedInit;
    return true;
  }

  function installEChartsCompactHook() {
    try {
      if (typeof window === "undefined") return;
      if (window.echarts) {
        _v23WrapECharts(window.echarts);
        return;
      }
      if (!window.__hzEChartsTrapInstalled) {
        window.__hzEChartsTrapInstalled = true;
        let _ecRef = undefined;
        try {
          Object.defineProperty(window, "echarts", {
            configurable: true,
            enumerable: true,
            get() { return _ecRef; },
            set(val) {
              _ecRef = val;
              try { _v23WrapECharts(val); } catch (_) {}
            },
          });
        } catch (_) {}
      }
    } catch (_) {}
  }

  installEChartsCompactHook();
  if (typeof document !== "undefined") {
    document.addEventListener("DOMContentLoaded", installEChartsCompactHook, { once: true });
  }
  if (typeof window !== "undefined") {
    window.addEventListener("load", installEChartsCompactHook, { once: true });
    setTimeout(installEChartsCompactHook, 250);
  }
})();

// ============================================================================
// v25.3.1: iOS Settings Pool Cache & Dual-Platform Sync Card (1:1 with Windows)
// ============================================================================
window.HaoziV15PoolCacheUI = (() => {
  let _iosPcPollTimer = null;
  let _iosPcWasRunning = false;
  let _iosPcBooting = false;
  let _iosPcStartAt = 0;
  let _iosPcStartDone = 0;

  function stopPoll() {
    if (_iosPcPollTimer) {
      clearTimeout(_iosPcPollTimer);
      _iosPcPollTimer = null;
    }
  }

  function invalidateIosAllCaches(triggerReload) {
    try {
      if (window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") {
        window.HaoziU1Engine.invalidateCache();
      }
    } catch (_) {}
    try {
      if (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.invalidatePoolCacheAndRefresh === "function") {
        return window.HaoziIosV15UI.invalidatePoolCacheAndRefresh(Boolean(triggerReload));
      }
    } catch (_) {}
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k && (k.startsWith("hz_v15_ios_today_cache_") || k === "hz_v15_ios_portfolio_cache" || k === "hz_v23_today_snap")) {
          try { localStorage.removeItem(k); } catch (_) {}
        }
      }
    } catch (_) {}
    return Promise.resolve();
  }

  function getProgressState(statusDoc) {
    const u1Prog = (window.HaoziU1Engine && typeof window.HaoziU1Engine.getWarmupProgress === "function")
      ? window.HaoziU1Engine.getWarmupProgress()
      : {
          running: Boolean(window.__hzU1BgWarmupRunning),
          done: Number((window.__hzU1BgWarmupProgress && window.__hzU1BgWarmupProgress.done) || 0),
          total: Number((window.__hzU1BgWarmupProgress && window.__hzU1BgWarmupProgress.total) || 0),
        };
    if (u1Prog.running) {
      return { running: true, done: u1Prog.done, total: u1Prog.total };
    }
    const st = statusDoc && (statusDoc.scan_status || statusDoc.wide_refresh_status);
    if (st && typeof st === "object" && (st.running === true || String(st.status || "").toLowerCase() === "running")) {
      const pr = (st.progress && typeof st.progress === "object") ? st.progress : st;
      return {
        running: true,
        done: Number(pr.done || st.done || 0),
        total: Number(pr.total || st.total || 0),
      };
    }
    if (_iosPcBooting) {
      return { running: true, done: 0, total: 0 };
    }
    return { running: false, done: 0, total: 0 };
  }

  function renderProgress(box, statusDoc) {
    if (!box) return false;
    const wrapEl = box.querySelector("#iosV25PcProgressWrap");
    const txtEl = box.querySelector("#iosV25PcProgressText");
    const barEl = box.querySelector("#iosV25PcProgressBar");
    if (!wrapEl || !txtEl || !barEl) return false;
    const p = getProgressState(statusDoc);
    if (!p.running) {
      wrapEl.hidden = true;
      barEl.style.width = "0%";
      _iosPcStartAt = 0;
      _iosPcStartDone = 0;
      stopPoll();
      if (_iosPcWasRunning) {
        _iosPcWasRunning = false;
        invalidateIosAllCaches(true);
      }
      return false;
    }
    const isServerScan = Boolean(
      statusDoc && statusDoc.scan_status &&
      (statusDoc.scan_status.running === true || String(statusDoc.scan_status.status || "").toLowerCase() === "running")
    );
    if (isServerScan) _iosPcWasRunning = true;
    wrapEl.hidden = false;
    const now = Date.now();
    if (!_iosPcStartAt || p.done < _iosPcStartDone) {
      _iosPcStartAt = now;
      _iosPcStartDone = p.done;
    }
    let etaSuffix = "";
    if (p.total > 0 && p.done > _iosPcStartDone && p.done < p.total) {
      const elapsedSec = (now - _iosPcStartAt) / 1000;
      if (elapsedSec >= 1.5) {
        const speed = (p.done - _iosPcStartDone) / elapsedSec;
        if (speed > 0) {
          const etaSec = Math.max(1, Math.round((p.total - p.done) / speed));
          etaSuffix = ` · ${speed.toFixed(1)}只/秒 · 约剩 ${etaSec}s`;
        }
      }
    }
    const pct = p.total > 0 ? Math.max(4, Math.min(100, Math.round((p.done / p.total) * 100))) : 18;
    barEl.style.width = `${pct}%`;
    txtEl.textContent = p.total > 0
      ? `股池缓存更新中 ${p.done}/${p.total}（${pct}%）${etaSuffix || "…"}`
      : "股池缓存更新中，正在拉取最新全市场宽池…";
    stopPoll();
    if (box.isConnected) {
      _iosPcPollTimer = setTimeout(() => {
        _iosPcPollTimer = null;
        if (box.isConnected) refreshMeta(box);
      }, 1600);
    }
    return true;
  }

  async function refreshMeta(box) {
    const api = typeof window.__haoziApi === "function" ? window.__haoziApi : null;
    if (!api || !box) return;
    const cntEl = box.querySelector("#iosV25PcCnt");
    const detEl = box.querySelector("#iosV25PcDet");
    try {
      const d = await api("/api/pool_cache/status");
      if (!d || !d.ok) throw new Error("状态异常");
      const bc = d.board_counts || {};
      if (cntEl) cntEl.textContent = d.l1_count > 0 ? `${d.l1_count} 只（7天周期剩 ${d.l1_remaining_days} 天）` : "尚未缓存";
      // [DO_NOT_DELETE] 设置页「IDB隔离」状态徽章与除权告警（ex_dividend_alerts）透出，提醒用户核对除权持仓成本
      // [CONTRACT] 字段来自 /api/pool_cache/status，与 ios_engine.js 的 _v25ExDivAlerts 严格联动
      const exCnt = Array.isArray(d.ex_dividend_alerts) ? d.ex_dividend_alerts.length : 0;
      const exTxt = exCnt > 0 ? ` ｜ ⚠ ${exCnt}只除权变动请核对持仓成本` : "";
      if (detEl) detEl.textContent = `主板 ${bc.main || 0} · 创业板 ${bc.chinext || 0} · 科创板 ${bc.star || 0} ｜ K线 ${d.kline_cached_count || 0} 只（${d.pack_size_mb != null ? d.pack_size_mb : 0}/${d.budget_mb || 50}MB IDB隔离）｜ 最新 ${d.kline_latest_date || "待补"}${exTxt}`;
      renderProgress(box, d);
    } catch (_) {
      if (cntEl) cntEl.textContent = "读取失败";
      stopPoll();
    }
  }

  function mount(host) {
    if (!host) return;
    stopPoll();
    host.innerHTML = `
      <div class="ios-set-hd">离线选股数据包与双端同步</div>
      <div class="ios-set-group" style="padding:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px;margin-bottom:6px">
          <span style="color:var(--text-muted)">全市场基础池</span>
          <b id="iosV25PcCnt" style="font-variant-numeric:tabular-nums">读取中…</b>
        </div>
        <div id="iosV25PcDet" style="font-size:12px;color:var(--text-muted);line-height:1.5;margin-bottom:10px">正在读取主板 / 创业板 / 科创板覆盖与基础包 K 线缓存…</div>
        <div class="ios-v25-pc-progress-wrap" id="iosV25PcProgressWrap" hidden aria-live="polite">
          <div class="ios-v25-pc-progress-head">
            <span class="ios-v25-pc-dot" aria-hidden="true"></span>
            <span id="iosV25PcProgressText">股池缓存更新中…</span>
          </div>
          <div class="ios-v25-pc-progress-track">
            <div class="ios-v25-pc-progress-bar" id="iosV25PcProgressBar" style="width:0%"></div>
          </div>
        </div>
        <div class="ios-v25-pc-grid">
          <button type="button" class="ios-btn sm danger" id="iosV315ResetKeepWlBtn" style="grid-column:1/-1">一键清空缓存与历史（仅保留自选股）并后台重建</button>
          <button type="button" class="ios-btn sm primary" id="iosV315PredlBtn">后台补齐基准与自选最新数据</button>
          <button type="button" class="ios-btn sm ios-v25-pc-rescan-btn" id="iosV25RescanPcBtn">重建全市场基础包</button>
          <button type="button" class="ios-btn sm" id="iosV25DeltaPcBtn">增量更新 / 查新股</button>
          <button type="button" class="ios-btn sm" id="iosV25SyncPcBtn">从电脑局域网同步</button>
          <button type="button" class="ios-btn sm" id="iosV25ExportPcBtn">导出离线数据包</button>
          <button type="button" class="ios-btn sm" id="iosV25ImportPcBtn">导入离线数据包</button>
          <button type="button" class="ios-btn sm ios-v25-pc-clear-btn" id="iosV25ClearPcBtn">仅清空缓存</button>
        </div>
        <input type="file" id="iosV25ImportPcFile" accept="application/json,.json" style="display:none">
      </div>
    `;
    const api = typeof window.__haoziApi === "function" ? window.__haoziApi : null;
    const toast = (m) => { try { if (typeof window.showToast === "function") window.showToast(m); } catch (_) {} };
    const deltaBtn = host.querySelector("#iosV25DeltaPcBtn");
    const clrBtn = host.querySelector("#iosV25ClearPcBtn");
    const resBtn = host.querySelector("#iosV25RescanPcBtn");
    const syncBtn = host.querySelector("#iosV25SyncPcBtn");
    const expBtn = host.querySelector("#iosV25ExportPcBtn");
    const impBtn = host.querySelector("#iosV25ImportPcBtn");
    const impFile = host.querySelector("#iosV25ImportPcFile");

    const resetWlBtn = host.querySelector("#iosV315ResetKeepWlBtn");
    const predlBtn = host.querySelector("#iosV315PredlBtn");
    if (resetWlBtn && api) {
      resetWlBtn.onclick = async () => {
        if (typeof window.confirm === "function" && !window.confirm("确认一键清空所有缓存与历史记录（严格保留自选股与皮肤主题），并立即后台自动重新下载最新基准指数与自选股数据吗？")) return;
        resetWlBtn.disabled = true;
        try {
          const r = await api("/api/cache/reset_keep_watchlist", { method: "POST", body: JSON.stringify({ auto_rebuild: true }) });
          if (r && r.ok) {
            toast("已清空全部缓存与历史（自选股已保留），后台正在自动重建最新数据");
            _iosPcBooting = true;
            renderProgress(host, null);
            invalidateIosAllCaches(true).finally(() => {
              _iosPcBooting = false;
              refreshMeta(host);
            });
          }
        } finally { resetWlBtn.disabled = false; }
      };
    }
    if (predlBtn && api) {
      predlBtn.onclick = async () => {
        predlBtn.disabled = true;
        try {
          const r = await api("/api/cache/predownload", { method: "POST", body: JSON.stringify({ rescan: false }) });
          if (r && r.ok) {
            toast("已开始后台补齐基准指数与自选股最新数据");
            invalidateIosAllCaches(true).catch(() => {});
          }
        } finally { setTimeout(() => { predlBtn.disabled = false; }, 1200); }
      };
    }
    if (deltaBtn && api) {
      deltaBtn.onclick = async () => {
        deltaBtn.disabled = true;
        try {
          const r = await api("/api/pool_cache/clear", { method: "POST", body: JSON.stringify({ mode: "delta", rescan: true }) });
          if (r && r.ok) {
            toast("已保留K线基础包，正在增量补齐最新日线与新股");
            _iosPcBooting = true;
            renderProgress(host, null);
            invalidateIosAllCaches(true).finally(() => {
              _iosPcBooting = false;
              refreshMeta(host);
            });
          }
        } finally { deltaBtn.disabled = false; }
      };
    }
    if (clrBtn && api) {
      clrBtn.onclick = async () => {
        if (typeof window.confirm === "function" && !window.confirm("基础包日常无需删除（平时点「增量更新」即可）。确认仅清空全部单股 K 线基础包吗？")) return;
        clrBtn.disabled = true;
        try {
          const r = await api("/api/pool_cache/clear", { method: "POST", body: JSON.stringify({ mode: "full", rescan: false }) });
          if (r && r.ok) {
            toast("已清空全市场基础包与单股 K 线缓存");
            await invalidateIosAllCaches(false);
            await refreshMeta(host);
          }
        } finally { clrBtn.disabled = false; }
      };
    }
    if (resBtn && api) {
      resBtn.onclick = async () => {
        if (typeof window.confirm === "function" && !window.confirm("确认一键清空本地基础包并重新下载最新全 A 股四板基础包吗？")) return;
        resBtn.disabled = true;
        try {
          const r = await api("/api/pool_cache/clear", { method: "POST", body: JSON.stringify({ mode: "full", rescan: true }) });
          if (r && r.ok) {
            toast("已清空旧缓存，正在下载最新全市场基础包");
            _iosPcBooting = true;
            renderProgress(host, null);
            invalidateIosAllCaches(true).finally(() => {
              _iosPcBooting = false;
              refreshMeta(host);
            });
          }
        } finally { resBtn.disabled = false; }
      };
    }
    if (syncBtn) {
      syncBtn.onclick = async () => {
        syncBtn.disabled = true;
        try {
          if (window.HaoziLanAutoSync && typeof window.HaoziLanAutoSync.syncPoolCacheNow === "function") {
            const r = await window.HaoziLanAutoSync.syncPoolCacheNow();
            if (r && r.ok) {
              toast(r.unchanged ? "当前已是电脑端最新基础包" : `已同步电脑端基础包（${r.imported_stocks || 0} 股 / ${r.imported_klines || 0} 份K线）`);
              if (!r.unchanged) invalidateIosAllCaches(true);
              await refreshMeta(host);
            } else {
              toast((r && r.error) || "未连上局域网电脑端");
            }
          }
        } finally { syncBtn.disabled = false; }
      };
    }
    if (expBtn && api) {
      expBtn.onclick = async () => {
        expBtn.disabled = true;
        try {
          const d = await api("/api/pool_cache/bundle?include_klines=1");
          if (!d || !d.ok) throw new Error("导出失败");
          // [DO_NOT_DELETE] 64MB 级 Base Pack 导出必须优先经 HaoziNative.shareFile 交由 Swift 原生系统分享，避免 Web 层内存溢出
          const fname = `haozi_pool_pack_v2_${(d.status && d.status.l1_updated_at) || "v25"}.json`;
          const jsonText = JSON.stringify(d);
          if (window.HaoziNative && typeof window.HaoziNative.shareFile === "function" && (!window.HaoziNative.isNative || window.HaoziNative.isNative())) {
            const sr = await window.HaoziNative.shareFile(fname, jsonText).catch((err) => ({ ok: false, error: (err && err.message) || "" }));
            if (sr && sr.ok) {
              toast(`已导出双端基础包（${(d.l1_universe && d.l1_universe.count) || 0} 股 / ${d.kline_count || 0} 份K线）`);
              return;
            }
            if (window.HaoziNative.isNative && window.HaoziNative.isNative()) {
              toast((sr && sr.error) || "系统分享导出失败，请稍后重试");
              return;
            }
          }
          const blob = new Blob([jsonText], { type: "application/json" });
          const a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = fname;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1500);
          toast(`已导出双端基础包（${(d.l1_universe && d.l1_universe.count) || 0} 股 / ${d.kline_count || 0} 份K线）`);
        } catch (err) { toast(`导出基础包失败：${(err && err.message) || err || "未知错误"}`); }
        finally { expBtn.disabled = false; }
      };
    }
    if (impBtn && impFile && api) {
      impBtn.onclick = () => impFile.click();
      impFile.onchange = async () => {
        const f = impFile.files && impFile.files[0];
        impFile.value = "";
        if (!f) return;
        if (f.size > 64 * 1024 * 1024) {
          toast("基础包文件不能超过 64MB，请重新导出后导入");
          return;
        }
        impBtn.disabled = true;
        try {
          const rawText = await f.text();
          const r = await api("/api/pool_cache/import", { method: "POST", body: rawText });
          if (r && r.ok) {
            toast(`已导入双端基础包（${r.imported_stocks || 0} 股 / ${r.imported_klines || 0} 份K线）`);
            invalidateIosAllCaches(true);
            await refreshMeta(host);
          } else {
            toast((r && r.error) || "导入格式无效");
          }
        } catch (err) { toast(`解析或导入基础包失败：${(err && err.message) || err || "未知错误"}`); }
        finally { impBtn.disabled = false; }
      };
    }
    refreshMeta(host);
  }
  return { mount, refreshMeta };
})();

// [DO_NOT_DELETE] 全局 XSS 安全转义底座（window.hzEscHtml / window.hzSafeHtml），禁止移除或覆盖为非转义实现
// [CONTRACT] 所有外部行情名称、公告文本与用户输入拼装 HTML 前必须经过此守卫
// v25.3.1 Phase 2: Safe HTML escaping & tagged template guard
if (typeof window !== "undefined" && typeof window.hzEscHtml !== "function") {
  window.hzEscHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  window.hzSafeHtml = (strings, ...vals) => strings.reduce((acc, str, i) => acc + str + (i < vals.length ? window.hzEscHtml(vals[i]) : ""), "");
}

// A single reflection per deliberate selection, independent of quote updates.
(() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const attrs = ["data-v25-board-filter","data-v25-profile","data-v15-tsub","data-v15-hsub","data-hub-page","data-cm","data-tab","data-v23-scr-filter","data-range","data-wl-filter"];
  const selector = attrs.map(a=>"button["+a+"]").join(",");
  let last=null,frame=0;
  function stop(){
    cancelAnimationFrame(frame);
    last?.classList.remove("hz-q4-echo");
    last=null;
  }
  document.addEventListener("click", ev=>{
    if(document.hidden || reduce.matches || !ev.isTrusted)return;
    const btn=ev.target.closest?.(selector);
    if(!btn || btn.disabled || btn.matches(".is-active,.active,[aria-selected=true]"))return;
    const attr=attrs.find(a=>btn.hasAttribute(a));
    const value=btn.getAttribute(attr);
    stop();
    frame=requestAnimationFrame(()=>{
      if(document.hidden || reduce.matches)return;
      const el=btn.isConnected?btn:[...document.querySelectorAll("button["+attr+"]")].find(n=>n.getAttribute(attr)===value && n.offsetWidth);
      if(!el || !el.offsetWidth)return;
      last=el;
      el.classList.add("hz-q4-echo");
    });
  },true);
  document.addEventListener("animationend",ev=>{
    if(ev.animationName==="hzQ4Glint" && ev.target===last)stop();
  });
  document.addEventListener("visibilitychange",stop);
  reduce.addEventListener("change",stop);
})();

