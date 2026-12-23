/* ============================================================================
 * @MODULE: ios_engine.js — Haozi Money Helper v25.3.1 iOS WKWebView 端侧核心引擎
 * @RESPONSIBILITY:
 *   1. 承担全量本地 API 路由（/api/pool_cache/*、行情、K线、持仓、风控与监控），
 *      与桌面端 Python 后端保持 100% Schema 对齐。
 *   2. 管理 IndexedDB（HaoziPoolKlineIDB）池化 K 线与 L1 股票池隔离存储、
 *      50MB 三阶段 GC 淘汰、跨日精确缺口增量拉取与除权跳变检测。
 *   3. 维护 5 源行情调度（东财/腾讯/新浪/Yahoo/Stooq）、HostGuard 冷却退避、
 *      动态节假日锚点（1.000300）及 60 秒节流诊断环（_v25DiagRecord）。
 * @DO_NOT_DELETE:
 *   - V25_IDB_L1_META_KEY（__meta_l1_universe__）必须常驻 IndexedDB 隔离层，
 *     严禁写回 5MB 上限的 localStorage，否则会挤爆真实账本写入。
 *   - _v25SafeLocalStorageSet 遇到 QuotaExceededError 时自动驱逐可丢弃缓存，
 *     保证关键账本/配置写入不丢数据。
 *   - 1.000300（沪深300）收盘后动态非交易日锚点（hz_v25_dyn_non_trade_day）
 *     是零硬编码节假日判断核心；跨日增量 K 线缺口拉取与 _exDiv 除权告警不可移除。
 *   - 50MB 三阶段 IDB GC（Pass1 清理孤儿 -> Pass2 压至260根 -> Pass3 淘汰低流动性）
 *     是 WKWebView 防磁盘配额溢出与 OOM 的硬底线。
 *   - Build Gate 红线：严禁在任何 iOS JS 文件中使用全局子树监听写法。
 * @TROUBLESHOOTING:
 *   - 账本保存报 QuotaExceededError：检查是否有新大对象误写入 localStorage 而未走 IDB。
 *   - 节假日/周末反复请求全量 K 线：核查 hz_v25_dyn_non_trade_day 与 1.000300 最新 bar 日期。
 *   - 股票池 K 线膨胀或除权价格错位：检查 3-pass IDB GC 日志、_exDiv 触发记录与 _v25DiagRing。
 * ============================================================================ */
/**
 * 浩子搞钱助手 iOS v25.3.1 — Hardened On-Device Backend & 5-Source Market Data Engine (三策略铁三角+智选优+一直持仓)
 * Fixes all P0/P1/P2 audit findings:
 *  - HostGuard: network-error catch & cooldown, Slot Reservation pacing, host+pathPrefix keys, 1x retry, no Connection: close
 *  - 5 Data Sources: <=25 chunked batches, Eastmoney np=1 & dict/array diff, Tencent US mirrors & empty-string guard,
 *    Yahoo adjclose carry-forward & gmtoffset, Stooq No-Data separation, Sina US dot/hyphen & prev_close
 *  - Bounded LRU caches (klineCache 120, quoteCache 300 active reads) + in-flight coalescing
 *  - 100% app.js API schema parity across all 17 routes + 12 special commands
 *  - Single-flight LocalStore.ensureLoaded(), AbortSignal + httpCancel, PC Sync status/JSON safety,
 *    monitor re-entrancy lock + dedupe + background pause, WeChat quiet hours + SendKey/Token auto-URL
 */
(function (root) {
  "use strict";
  function _diagRec(scope, level, code, err) {
    try {
      const dr = root.HaoziDiagRing || (typeof globalThis !== "undefined" ? globalThis.HaoziDiagRing : null);
      if (dr && typeof dr.record === "function") dr.record(scope, level, code, err);
    } catch (_) {}
  }
  function humanizeQuoteErr(rawErr) {
    const s = String(rawErr && rawErr.message ? rawErr.message : (rawErr || "")).trim();
    if (!s) return "行情服务暂时不可用";
    if (/^HOST_COOLDOWN:/i.test(s)) return "该行情通道刚触发限流，正在短暂冷却中";
    if (/STOOQ_QUOTA_LIMIT|DAILY_QUOTA_LIMIT/i.test(s)) return "备用行情源今日免费查询次数已用完";
    if (/HTTP_403|\b403\b/i.test(s)) return "行情源暂时拒绝访问（可能触发防刷限制）";
    if (/HTTP_429|\b429\b/i.test(s)) return "请求过于频繁，行情源已限流，请稍后再试";
    if (/TIMEOUT|AbortError/i.test(s)) return "行情请求超时，请检查网络连接";
    if (/NETWORK_ERR|Failed to fetch|offline/i.test(s)) return "网络连接异常，请检查 Wi-Fi 或移动网络";
    return s;
  }
  const Native = typeof module !== "undefined" && module.exports
    ? require("./ios_bridge.js")
    : root.HaoziNative;
  const Quant = typeof module !== "undefined" && module.exports
    ? require("./ios_quant.js")
    : root.HaoziQuant;
  const VERSION = (typeof window !== "undefined" && window.HAOZI_VERSION && window.HAOZI_VERSION.full) ? window.HAOZI_VERSION.full : "31.0.0";
  function getCnSessionMeta(nowDate) {
    try {
      const d = nowDate instanceof Date ? nowDate : new Date();
      const cnMs = d.getTime() + 8 * 3600 * 1000;
      const cn = new Date(cnMs);
      const y = cn.getUTCFullYear();
      const m = String(cn.getUTCMonth() + 1).padStart(2, "0");
      const day = String(cn.getUTCDate()).padStart(2, "0");
      const hh = cn.getUTCHours();
      const mm = cn.getUTCMinutes();
      const wd = cn.getUTCDay(); // 0=Sun, 6=Sat
      const dstr = `${y}-${m}-${day}`;
      const tstr = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
      const hhmm = hh * 100 + mm;
      if (wd === 0 || wd === 6) {
        return { trading_date: dstr, as_of_time: tstr, session_phase: "weekend", session_label: "周末休市 · 基于收盘测算", is_trading: false };
      }
      if (typeof CN_HOLIDAYS !== "undefined" && CN_HOLIDAYS.has(dstr)) {
        return { trading_date: dstr, as_of_time: tstr, session_phase: "holiday", session_label: "法定节假日休市 · 基于收盘测算", is_trading: false };
      }
      if (hhmm >= 915 && hhmm <= 929) {
        return { trading_date: dstr, as_of_time: tstr, session_phase: "pre_open", session_label: "集合竞价", is_trading: true };
      }
      if ((hhmm >= 930 && hhmm <= 1130) || (hhmm >= 1300 && hhmm <= 1439)) {
        return { trading_date: dstr, as_of_time: tstr, session_phase: "trading", session_label: "盘中实时", is_trading: true };
      }
      if (hhmm >= 1131 && hhmm <= 1259) {
        return { trading_date: dstr, as_of_time: tstr, session_phase: "lunch_break", session_label: "午间休市", is_trading: false };
      }
      if (hhmm >= 1440 && hhmm <= 1500) {
        return { trading_date: dstr, as_of_time: tstr, session_phase: "tail_window", session_label: "尾盘确认窗", is_trading: true };
      }
      return { trading_date: dstr, as_of_time: tstr, session_phase: "after_close", session_label: "休市 · 基于收盘测算", is_trading: false };
    } catch (_) {
      return { trading_date: "", as_of_time: "", session_phase: "after_close", session_label: "基于最新收盘测算", is_trading: false };
    }
  }
  function roundAdaptivePrice(v, minScale = 100) {
    const n = Number(v);
    if (!Number.isFinite(n) || n === 0) return 0;
    const abs = Math.abs(n);
    const base = abs < 0.01 ? 1e8 : (abs < 1 ? 1e6 : (abs < 100 ? 1e4 : 100));
    const scale = Math.max(base, Number.isFinite(Number(minScale)) && minScale > 0 ? Number(minScale) : 100);
    return Math.round(n * scale) / scale;
  }
  function fmtAdaptivePrice(v, minDec = 0) {
    const n = Number(v);
    if (!Number.isFinite(n) || n === 0) return "0.00";
    const abs = Math.abs(n);
    const autoDec = abs < 0.0001 ? 8 : (abs < 0.001 ? 7 : (abs < 0.01 ? 6 : (abs < 0.1 ? 5 : (abs < 1 ? 4 : 2))));
    const dec = Math.min(8, Math.max(autoDec, Number.isFinite(Number(minDec)) ? Number(minDec) : 0));
    return n.toFixed(dec);
  }
  const FX_TO_CNY = { CNY: 1.0, HKD: 0.92, USD: 7.25 };
  const FX_META = { source: "fallback", updated_at: "", last_attempt_ms: 0, error: "" };
  let _fxInFlight = null;
  let _fxRestoredFromStore = false;
  function _parseFxEastmoneyText(text) {
    const out = {};
    try {
      const obj = JSON.parse(String(text || "{}"));
      const diff = obj && obj.data && obj.data.diff;
      const rows = Array.isArray(diff) ? diff : (diff && typeof diff === "object" ? Object.values(diff) : []);
      for (const r of rows) {
        if (!r || typeof r !== "object") continue;
        const code = String(r.f12 || "").toUpperCase();
        const v = Number(r.f2);
        if (code === "USDCNH" && Number.isFinite(v) && v >= 5.5 && v <= 9.5) out.USD = Math.round(v * 10000) / 10000;
        else if (code === "HKDCNH" && Number.isFinite(v) && v >= 0.70 && v <= 1.20) out.HKD = Math.round(v * 10000) / 10000;
      }
    } catch (_) {}
    return out;
  }
  function _parseFxSinaText(text) {
    const out = {};
    const pairs = [["USD", "fx_susdcny", 5.5, 9.5], ["HKD", "fx_shkdcny", 0.70, 1.20]];
    for (const [k, sym, lo, hi] of pairs) {
      const m = String(text || "").match(new RegExp(`hq_str_${sym}="([^"]+)"`));
      if (!m) continue;
      const parts = m[1].split(",");
      for (const idx of [8, 1, 2, 3]) {
        const v = Number(parts[idx]);
        if (Number.isFinite(v) && v >= lo && v <= hi) { out[k] = Math.round(v * 10000) / 10000; break; }
      }
    }
    return out;
  }
  async function refreshLiveFxRates(guard, store, force = false) {
    if (!_fxRestoredFromStore && store && typeof store.get === "function") {
      _fxRestoredFromStore = true;
      try {
        const saved = await store.get("hz_live_fx_v1");
        if (saved && typeof saved === "object") {
          if (Number(saved.USD) >= 5.5 && Number(saved.USD) <= 9.5) FX_TO_CNY.USD = Number(saved.USD);
          if (Number(saved.HKD) >= 0.70 && Number(saved.HKD) <= 1.20) FX_TO_CNY.HKD = Number(saved.HKD);
          if (saved.updated_at && FX_META.source === "fallback") { FX_META.source = "cached"; FX_META.updated_at = String(saved.updated_at); }
        }
      } catch (_) {}
    }
    const nowMs = Date.now();
    const ttl = String(FX_META.source || "").startsWith("live") ? 21600000 : 300000;
    if (!force && (nowMs - FX_META.last_attempt_ms < ttl)) return Object.assign({}, FX_TO_CNY);
    if (_fxInFlight) return _fxInFlight;
    FX_META.last_attempt_ms = nowMs;
    _fxInFlight = (async () => {
      const found = {};
      let errMsg = "";
      const sources = [
        ["eastmoney", "https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f12,f2&secids=133.USDCNH,133.HKDCNH", "utf-8", { Referer: "https://quote.eastmoney.com/" }, _parseFxEastmoneyText],
        ["sina", "https://hq.sinajs.cn/list=fx_susdcny,fx_shkdcny", "gbk", { Referer: "https://finance.sina.com.cn" }, _parseFxSinaText],
      ];
      for (const [name, url, enc, headers, parser] of sources) {
        try {
          if (!guard || typeof guard.fetchText !== "function") break;
          const txt = await guard.fetchText(url, { sourceId: name, encoding: enc, timeoutMs: 4000, headers });
          const parsed = parser(txt);
          if (parsed.USD) found.USD = parsed.USD;
          if (parsed.HKD) found.HKD = parsed.HKD;
          if (found.USD && found.HKD) { FX_META.source = `live:${name}`; break; }
        } catch (e) { errMsg = `${name}:${(e && e.message) || "err"}`; }
      }
      if (found.USD || found.HKD) {
        if (found.USD) FX_TO_CNY.USD = found.USD;
        if (found.HKD) FX_TO_CNY.HKD = found.HKD;
        if (!String(FX_META.source || "").startsWith("live:")) FX_META.source = "live:partial";
        FX_META.updated_at = cnTimeStr();
        FX_META.error = "";
        try { if (store && typeof store.set === "function") await store.set("hz_live_fx_v1", { USD: FX_TO_CNY.USD, HKD: FX_TO_CNY.HKD, updated_at: FX_META.updated_at }); } catch (_) {}
      } else if (errMsg) {
        FX_META.error = errMsg;
      }
      return Object.assign({}, FX_TO_CNY);
    })().finally(() => { _fxInFlight = null; });
    return _fxInFlight;
  }
  function currencyOfRegion(region) {
    const r = String(region || "CN").toUpperCase();
    return (r === "US" || r === "CRYPTO") ? "USD" : (r === "HK" ? "HKD" : "CNY");
  }
  function currencyOfSecid(secid, region) {
    const s = String(secid || "").trim();
    const dot = s.indexOf(".");
    if (dot > 0) {
      const m = s.slice(0, dot);
      const c = s.slice(dot + 1);
      if (m.toLowerCase() === "crypto") return "USD";
      if (m === "1" && /^900\d{3}$/.test(c)) return "USD";
      if (m === "0" && /^200\d{3}$/.test(c)) return "HKD";
      if (m === "116" || m === "124" || m === "128") return "HKD";
      if (m === "105" || m === "106" || m === "107" || m === "100") return "USD";
    } else if (s) {
      const parsed = parseSecid(s);
      if (parsed && parsed.region && parsed.region !== "UNKNOWN") {
        if (parsed.secid && parsed.secid.includes(".") && parsed.secid !== s) {
          return currencyOfSecid(parsed.secid, parsed.region);
        }
        return currencyOfRegion(parsed.region);
      }
    }
    return currencyOfRegion(region);
  }
  function fxRateToCny(currency) {
    const c = String(currency || "CNY").toUpperCase();
    return FX_TO_CNY[c] || 1.0;
  }
  // v31.4.0: 简化交易费率——美股/港股/加密货币仅作行情观察（0费率），仅保留简洁 A 股规则
  function defaultTradeFeeRate(secid, side = "BUY") {
    const parsed = parseSecid(String(secid || ""));
    const reg = String(parsed.region || "CN").toUpperCase();
    const cd = String(parsed.code || "").trim();
    const isSell = String(side || "BUY").toUpperCase() === "SELL";
    if (reg === "CRYPTO" || reg === "US" || reg === "HK") return 0;
    const isCnEtfOrBond = /^\d{6}$/.test(cd) && /^(50|51|56|58|15|16|52|53|180|11|12)/.test(cd);
    if (isCnEtfOrBond) return 0.0003;
    return isSell ? 0.0008 : 0.0003;
  }
  // v18.5.0: 实盘持仓因果除权校正（严格 entry_date < bar.date、last_split_date 幂等、绝不改历史回测）
  function applyCausalSplitAdjustment(holding, bars, acc) {
    if (!holding || typeof holding !== "object" || !Array.isArray(bars) || !bars.length) {
      return { adjusted: false, reason: "invalid_input" };
    }
    if (bars.adjusted === false) {
      return { adjusted: false, reason: "unadjusted_bars" };
    }
    const entryDate = String(holding.entry_date || holding.buy_date || "").slice(0, 10);
    if (!entryDate || entryDate.length < 10) {
      return { adjusted: false, reason: "no_entry_date" };
    }
    const lastSplitDate = String(holding.last_split_date || "").slice(0, 10);
    const parsedHold = parseSecid(String(holding.secid || holding.code || ""));
    const holdRegion = String(holding.region || parsedHold.region || "").toUpperCase();
    const holdAsset = String(holding.asset_type || "").toLowerCase();
    const isFractionalMarket = holdRegion === "US" || holdRegion === "CRYPTO" || Boolean(parsedHold.isOtcFund) || parsedHold.market === "of" || holdAsset === "otc_fund" || holdAsset === "fund";
    const normHoldShares = (v) => {
      const n = Number(v || 0);
      if (!Number.isFinite(n) || !(n > 0)) return 0;
      return isFractionalMarket ? (Math.round(n * 1e8) / 1e8) : Math.round(n);
    };
    const normSplitShares = (v) => {
      const n = Number(v || 0);
      if (!Number.isFinite(n) || !(n > 0)) return 0;
      return isFractionalMarket ? (Math.round(n * 1e8) / 1e8) : Math.max(1, Math.round(n));
    };
    const oldShares = normHoldShares(holding.shares);
    const oldEntry = Number(holding.entry_price || 0);
    if (!(oldShares > 0) || !(oldEntry > 0)) {
      return { adjusted: false, reason: "invalid_holding" };
    }
    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const round3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
    const round4 = (v) => Math.round((Number(v) || 0) * 10000) / 10000;
    // 路径 A：显式因果除权/拆股事件（严格要求 entry_date < bar.date 且 bar.date > last_split_date）
    let appliedCount = 0;
    let lastEvent = null;
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (!bar || typeof bar !== "object") continue;
      const barDate = String(bar.date || "").slice(0, 10);
      if (!barDate || barDate.length < 10) continue;
      if (!(entryDate < barDate)) continue;
      if (lastSplitDate && barDate <= lastSplitDate) continue;
      if (holding.last_split_date && barDate <= String(holding.last_split_date).slice(0, 10)) continue;
      let priceRatio = 0;
      let splitPriceRatio = 0;
      let isSplit = Boolean(bar.is_split);
      const explicitDiv = Number(bar.dividend || 0);
      let isCashDiv = Boolean(bar.is_cash_dividend || (Number.isFinite(explicitDiv) && explicitDiv > 0));
      const isValidSplitOrRevRatio = (r) => (r > 0.05 && r < 0.995) || (r > 1.05 && r <= 20);
      const rawSplitRatio = Number(bar.split_ratio || 0);
      if (Number.isFinite(rawSplitRatio) && rawSplitRatio > 1.05) {
        splitPriceRatio = bar.is_reverse_split ? (rawSplitRatio <= 20 ? rawSplitRatio : 0) : (1 / rawSplitRatio);
        priceRatio = splitPriceRatio;
        if (splitPriceRatio > 0) isSplit = true;
      } else if (Number.isFinite(rawSplitRatio) && rawSplitRatio > 0.05 && rawSplitRatio < 0.995) {
        priceRatio = rawSplitRatio;
        if (isSplit || (!isCashDiv && priceRatio < 0.85)) {
          splitPriceRatio = priceRatio;
          isSplit = true;
        }
      } else if (i > 0) {
        const preC = Number(bar.pre_close || 0);
        const prevC = Number((bars[i - 1] && bars[i - 1].close) || 0);
        if (preC > 0 && prevC > 0 && (bar.is_ex_date || bar.ex_dividend || bar.is_split || bar.is_reverse_split)) {
          const r = preC / prevC;
          if (isValidSplitOrRevRatio(r)) {
            priceRatio = r;
            if (isSplit || bar.is_reverse_split || r > 1.05 || (!isCashDiv && r < 0.85)) {
              splitPriceRatio = r;
              isSplit = true;
            }
          }
        }
      }
      const hasValidRatio = isValidSplitOrRevRatio(priceRatio);
      const hasExplicitDiv = Number.isFinite(explicitDiv) && explicitDiv > 0;
      if (!hasValidRatio && !hasExplicitDiv) continue;
      const preEventSh = normHoldShares(holding.shares);
      let didSplit = false;
      let didCashDiv = false;
      // 步骤 1（非互斥）：送转/拆股/合股校正
      const effSplitRatio = isValidSplitOrRevRatio(splitPriceRatio) ? splitPriceRatio : (isSplit && hasValidRatio ? priceRatio : 0);
      if (isSplit && isValidSplitOrRevRatio(effSplitRatio) && preEventSh > 0) {
        holding.entry_price = round4(Number(holding.entry_price || 0) * effSplitRatio);
        holding.shares = normSplitShares(preEventSh / effSplitRatio);
        if (Number(holding.peak_price || 0) > 0) holding.peak_price = round4(Number(holding.peak_price) * effSplitRatio);
        if (Number(holding.stop_price || 0) > 0) holding.stop_price = round3(Number(holding.stop_price) * effSplitRatio);
        didSplit = true;
      }
      // 步骤 2（非互斥）：现金分红入账（合股 r > 1.05 严禁进入现金分红分支）
      const shouldCashDiv = !(priceRatio > 1.05) && (isCashDiv || (!didSplit && hasValidRatio && priceRatio >= 0.85));
      if (shouldCashDiv && preEventSh > 0) {
        const hasPrevClose = i > 0 && Number(bars[i - 1].close || 0) > 0;
        const refPx = hasPrevClose ? Number(bars[i - 1].close) : Number(bar.pre_close || bar.close || holding.entry_price || 0);
        const divPerSh = hasExplicitDiv
          ? explicitDiv
          : (hasValidRatio ? Math.max(0, hasPrevClose ? (refPx * (1 - priceRatio)) : (refPx * (1 - priceRatio) / Math.max(priceRatio, 0.05))) : 0);
        const fx = toPosNum(holding.fx_rate, fxRateToCny(currencyOfSecid(holding.secid)));
        const divCash = round2(preEventSh * divPerSh * fx);
        if (divCash > 0) {
          if (acc && typeof acc === "object") {
            acc.cash = round2(Number(acc.cash || 0) + divCash);
          }
          holding.cum_dividend_cash = round2(Number(holding.cum_dividend_cash || 0) + divCash);
          didCashDiv = true;
        }
        if (!didSplit && hasValidRatio) {
          if (Number(holding.peak_price || 0) > 0) holding.peak_price = round4(Number(holding.peak_price) * priceRatio);
          if (Number(holding.stop_price || 0) > 0) holding.stop_price = round3(Number(holding.stop_price) * priceRatio);
        }
      }
      if (!didSplit && !didCashDiv) continue;
      holding.last_split_date = barDate;
      appliedCount += 1;
      lastEvent = { date: barDate, ratio: round4(effSplitRatio || priceRatio || 1), is_split: didSplit, is_cash_dividend: didCashDiv };
    }
    if (appliedCount > 0) {
      return { adjusted: true, count: appliedCount, last_event: lastEvent, last_split_date: holding.last_split_date };
    }
    // 路径 B：前复权锚点漂移检测（与 Windows _v519_adjust_pos_for_split 对齐）
    let entryIdx = -1;
    let entryBarClose = 0;
    for (let i = 0; i < bars.length; i++) {
      const bd = String((bars[i] && bars[i].date) || "").slice(0, 10);
      if (bd === entryDate) {
        entryIdx = i;
        entryBarClose = Number(bars[i].close || 0);
        break;
      }
    }
    if (entryIdx < 0 || !(entryBarClose > 0)) {
      return { adjusted: false, reason: "entry_bar_not_found" };
    }
    const savedQfq = Number(holding.qfq_entry_close || 0);
    if (!(savedQfq > 0)) {
      holding.qfq_entry_close = round4(entryBarClose);
      return { adjusted: false, reason: "anchored" };
    }
    const ratio = entryBarClose / savedQfq;
    if (!((ratio > 0.05 && ratio < 0.995) || (ratio > 1.05 && ratio <= 20))) {
      return { adjusted: false, reason: "no_split_drift" };
    }
    let exBar = null;
    for (let j = entryIdx + 1; j < bars.length; j++) {
      const bj = bars[j];
      const dj = String((bj && bj.date) || "").slice(0, 10);
      if (!dj || !(entryDate < dj)) continue;
      if (lastSplitDate && dj <= lastSplitDate) continue;
      if (bj.is_split || bj.is_ex_date || bj.ex_dividend || Number(bj.dividend || 0) > 0) {
        exBar = bj;
        break;
      }
    }
    if (!exBar) {
      const lastBar = bars[bars.length - 1];
      const lastD = String((lastBar && lastBar.date) || "").slice(0, 10);
      if (!lastD || !(entryDate < lastD) || (lastSplitDate && lastD <= lastSplitDate)) {
        return { adjusted: false, reason: "already_adjusted" };
      }
      exBar = lastBar;
    }
    const exDate = String(exBar.date || "").slice(0, 10);
    if (Number(holding.peak_price || 0) > 0) holding.peak_price = round4(Number(holding.peak_price) * ratio);
    if (Number(holding.stop_price || 0) > 0) holding.stop_price = round3(Number(holding.stop_price) * ratio);
    const isCashDivDrift = !exBar.is_split && !(ratio > 1.05) && ratio >= 0.85;
    if (isCashDivDrift) {
      const divPerSh = Math.max(0, entryBarClose * (1 - ratio) / Math.max(ratio, 0.05));
      const fx = fxRateToCny(currencyOfSecid(holding.secid));
      const divCash = round2(oldShares * divPerSh * fx);
      if (acc && typeof acc === "object" && divCash > 0) {
        acc.cash = round2(Number(acc.cash || 0) + divCash);
      }
      holding.cum_dividend_cash = round2(Number(holding.cum_dividend_cash || 0) + divCash);
    } else {
      holding.entry_price = round4(oldEntry * ratio);
      holding.shares = normSplitShares(oldShares / ratio);
    }
    holding.qfq_entry_close = round4(entryBarClose);
    holding.last_split_date = exDate;
    return { adjusted: true, count: 1, last_event: { date: exDate, ratio: round4(ratio), is_split: !isCashDivDrift }, last_split_date: exDate };
  }
  // Sprint 5 P1: 公共 TWRR 计算（统一供 /api/cockpit/today 与 /api/portfolio/unified 调用）
  function computeApTwrrPct(apSt, totEq) {
    const st = (apSt && typeof apSt === "object") ? apSt : {};
    const eq = Number(totEq);
    const curEq = Number.isFinite(eq) && eq >= 0 ? eq : 0;
    const rawTotalCap = st.total_capital != null && st.total_capital !== "" && typeof st.total_capital !== "boolean" ? Number(st.total_capital) : NaN;
    const totalCap = Number.isFinite(rawTotalCap) ? Math.max(0, rawTotalCap) : 200000;
    const rawInitCap = st.initial_capital != null && st.initial_capital !== "" && typeof st.initial_capital !== "boolean" ? Number(st.initial_capital) : NaN;
    const totPnlPct = totalCap > 0 ? Math.round(((curEq - totalCap) / totalCap) * 10000) / 100 : 0;
    const cfs = Array.isArray(st.cashflows) ? st.cashflows : [];
    if (!cfs.length) return totPnlPct;
    const netInflow = Math.round(cfs.reduce((s, f) => s + Number((f && f.amount) || 0) * (f && f.type === "deposit" ? 1 : -1), 0) * 100) / 100;
    let nav = 1.0;
    let prevEq = (Number.isFinite(rawInitCap) && rawInitCap > 1e-6) ? rawInitCap : (totalCap - netInflow);
    if (!(prevEq > 1e-6)) {
      const firstEqB = Number(cfs[0] && cfs[0].equity_before);
      prevEq = (Number.isFinite(firstEqB) && firstEqB > 1e-6) ? firstEqB : (totalCap > 1e-6 ? totalCap : 0);
    }
    let units = prevEq > 1e-6 ? prevEq : 0;
    for (const f of cfs) {
      if (!f || typeof f !== "object") continue;
      const amt = Number(f.amount || 0);
      if (!Number.isFinite(amt) || !(amt > 0)) continue;
      const eqB = (f.equity_before != null && f.equity_before !== "" && typeof f.equity_before !== "boolean") ? Number(f.equity_before) : NaN;
      if (Number.isFinite(eqB) && eqB > 1e-6 && units > 1e-6) {
        const navAt = eqB / units;
        if (Number.isFinite(navAt) && navAt > 1e-6) nav = navAt;
      } else if (units > 1e-6 && Number.isFinite(eqB) && eqB <= 1e-6) {
        units = 0;
        nav = 1.0;
      }
      const deltaUnits = (f.type === "deposit" ? amt : -amt) / Math.max(nav, 1e-6);
      units += deltaUnits;
      if (units <= 1e-6) units = 0;
    }
    if (units > 1e-6) {
      if (curEq <= 1e-6) return -100;
      const endNav = curEq / units;
      if (Number.isFinite(endNav) && endNav > 1e-6) {
        return Math.round((endNav - 1) * 10000) / 100;
      }
      return totPnlPct;
    }
    return Math.round((nav - 1) * 10000) / 100;
  }
  // v18.5.0: 日频净值快照记录（幂等按日覆写，保留近 365 天）
  function recordDailyNavSnapshot(st, totEq, cash, mktVal, navDate, twrrPct) {
    if (!st || typeof st !== "object") return false;
    const eq = Number(totEq);
    if (!Number.isFinite(eq) || eq < 0) return false;
    const d = String(navDate || localDateStr()).slice(0, 10);
    if (!d || d.length < 10) return false;
    if (!Array.isArray(st.daily_nav_series)) st.daily_nav_series = [];
    const _rawTcSnap = st.total_capital != null && st.total_capital !== "" && typeof st.total_capital !== "boolean" ? Number(st.total_capital) : NaN;
    const initCap = (Number.isFinite(_rawTcSnap) && _rawTcSnap > 0) ? _rawTcSnap : (Number(st.initial_capital) > 0 ? Number(st.initial_capital) : 200000);
    const rawNavVal = Number.isFinite(Number(twrrPct))
      ? Math.round((1 + Number(twrrPct) / 100) * 10000) / 10000
      : (initCap > 0 ? Math.round((eq / initCap) * 10000) / 10000 : 1.0);
    const navVal = rawNavVal > 0 ? rawNavVal : 0.0001;
    const snap = {
      date: d,
      equity: Math.round(eq * 100) / 100,
      cash: Math.round((Number(cash) || 0) * 100) / 100,
      market_value: Math.round((Number(mktVal) || 0) * 100) / 100,
      nav: navVal,
    };
    const idx = st.daily_nav_series.findIndex((x) => x && x.date === d);
    if (idx >= 0) {
      const prev = st.daily_nav_series[idx];
      if (prev.equity === snap.equity && prev.cash === snap.cash && prev.market_value === snap.market_value && prev.nav === snap.nav) {
        return false;
      }
      st.daily_nav_series[idx] = snap;
    } else {
      st.daily_nav_series.push(snap);
      st.daily_nav_series.sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
      if (st.daily_nav_series.length > 365) {
        st.daily_nav_series = st.daily_nav_series.slice(-365);
      }
    }
    return true;
  }
  // =========================================================================
  // v18.5.0: 组合诊断（行业归因 + 60日相关性）、只读 ATR 风险预算、自定义条件预警与券商交割单解析
  // =========================================================================
  // v20.5.0 P1 Modularization: Portfolio/Alert/CSV kit injected from ios_portfolio_kit.js
  let _pfKitFactory = root.createHaoziPortfolioKit || (typeof globalThis !== "undefined" ? globalThis.createHaoziPortfolioKit : null);
  if (!_pfKitFactory && typeof require === "function") {
    try { _pfKitFactory = require("./ios_portfolio_kit.js").createHaoziPortfolioKit; } catch (_) {}
  }
  const _pfKit = _pfKitFactory ? _pfKitFactory({
    parseSecid: (...a) => parseSecid(...a),
    inferMeta: (...a) => inferMeta(...a),
    fxRateToCny: (...a) => fxRateToCny(...a),
    currencyOfSecid: (...a) => currencyOfSecid(...a),
    roundAdaptivePrice: (...a) => roundAdaptivePrice(...a),
    fmtAdaptivePrice: (...a) => fmtAdaptivePrice(...a),
    toPosNum: (...a) => toPosNum(...a),
    getBuiltinStocks: () => BUILTIN_STOCKS,
  }) : {};
  const {
    resolveHoldingSector,
    _extractKlineBars,
    _dailyReturnMap,
    _pearsonCorr,
    computePortfolioDiagnostics,
    computeAtrRiskSizing,
    PRICE_ALERT_CONDITIONS,
    normalizePriceAlertCondition,
    _computeSmaTail,
    evaluatePriceAlerts,
    _splitCsvLine,
    parseBrokerCsv,
    computeSlippageAttribution,
  } = _pfKit;
  function marketDateStr(region, d) {
    const dt = d instanceof Date ? d : new Date();
    const r = String(region || "CN").toUpperCase();
    const offsetHrs = r === "CRYPTO" ? 0 : (r === "US" ? (isUsDst(dt) ? -4 : -5) : 8);
    const shifted = new Date(dt.getTime() + offsetHrs * 3600 * 1000);
    return shifted.toISOString().slice(0, 10);
  }
  function localDateStr(d) {
    return marketDateStr("CN", d);
  }
  function cnTimeStr(d) {
    const dt = d instanceof Date ? d : new Date();
    const cn = new Date(dt.getTime() + 8 * 3600 * 1000);
    return cn.toISOString().slice(11, 19);
  }
  function mergeLiveQuoteIntoBars(bars, quote, region) {
    if (!Array.isArray(bars) || !bars.length) return [];
    const copy = bars.slice();
    if (bars.warnings) copy.warnings = bars.warnings;
    if (bars.adjusted !== undefined) copy.adjusted = bars.adjusted;
    if (!quote || typeof quote !== "object") return copy;
    // S12R1-A1-01: Guard suspended / EOD-only quotes
    if (quote.suspended === true || quote.is_eod_only === true) return copy;
    const px = toPosNum(quote.price, 0);
    if (!px) return copy;
    const reg = region || "CN";
    const qDate = (typeof Quant.normDateStr === "function" && Quant.normDateStr(quote.date))
      ? Quant.normDateStr(quote.date)
      : marketDateStr(reg);
    const last = copy[copy.length - 1];
    if (!qDate || !last || !last.date || qDate < last.date) return copy;
    const qOpen = toPosNum(quote.open, px);
    const qHigh = Math.max(toPosNum(quote.high, px), qOpen, px);
    const qLow = Math.min(toPosNum(quote.low, px), qOpen, px);
    let qVol = toNumOr(quote.volume, 0);
    const qAmt = toPosNum(quote.amount, 0) || (quote.amount_yi != null && Number.isFinite(Number(quote.amount_yi)) && Number(quote.amount_yi) > 0 ? Math.round(Number(quote.amount_yi) * 1e8) : 0);
    const isRolling24h = Boolean(quote.is_rolling_24h);
    // v31.8.1 P0-10: Reject weekend/holiday/pre-open or zero-volume flat quote BEFORE any ex-dividend adjustment
    if (qDate > last.date) {
      const dtParts = qDate.split("-").map(Number);
      const wd = (dtParts.length === 3) ? new Date(Date.UTC(dtParts[0], dtParts[1] - 1, dtParts[2])).getUTCDay() : 1;
      if (reg !== "CRYPTO" && (wd === 0 || wd === 6)) return copy;
      if (reg === "CN" && typeof CN_HOLIDAYS !== "undefined" && CN_HOLIDAYS.has(qDate)) return copy;
      if (reg === "HK" && typeof HK_HOLIDAYS !== "undefined" && HK_HOLIDAYS.has(qDate)) return copy;
      if (reg === "US" && typeof US_HOLIDAYS !== "undefined" && US_HOLIDAYS.has(qDate)) return copy;
      const isFlatZeroVol = !isRolling24h && qVol <= 0 && Math.abs(qHigh - qLow) < 1e-6 && Math.abs(px - (last.close || px)) < 1e-6;
      if (isFlatZeroVol) return copy;
    }
    // v31.4.0: ETF/股票除权自动前复权对齐（仅在报价日期与有效性校验通过后执行）
    const qPrevClose = toPosNum(quote.prev_close, 0);
    const refPrevClose = (qDate === last.date)
      ? (copy.length >= 2 ? toPosNum(copy[copy.length - 2].close, 0) : 0)
      : toPosNum(last.close, 0);
    if (reg !== "CRYPTO" && qPrevClose > 0 && refPrevClose > 0) {
      const gapRatio = Math.abs(qPrevClose - refPrevClose) / refPrevClose;
      const qCodeStr = String((quote && (quote.code || quote.secid)) || "").replace(/^\d+\./, "");
      const isFundOrBond = reg === "CN" && /^(?:50|51|52|53|56|58|15|16|180|11|12)\d{4}$/.test(qCodeStr);
      const exDivThresh = isFundOrBond ? 0.0045 : 0.02;
      if (gapRatio > exDivThresh) {
        const adjRatio = qPrevClose / refPrevClose;
        if (adjRatio >= 0.45 && adjRatio <= 1.05) {
          const cutIdx = (qDate === last.date) ? (copy.length - 1) : copy.length;
          const prec = isFundOrBond ? 1000 : 100;
          for (let bi = 0; bi < cutIdx; bi++) {
            const b0 = copy[bi];
            if (!b0 || typeof b0 !== "object") continue;
            copy[bi] = Object.assign({}, b0, {
              open: Math.round(Number(b0.open) * adjRatio * prec) / prec,
              high: Math.round(Number(b0.high) * adjRatio * prec) / prec,
              low: Math.round(Number(b0.low) * adjRatio * prec) / prec,
              close: Math.round(Number(b0.close) * adjRatio * prec) / prec,
            });
          }
          copy.adjusted = true;
        } else if (gapRatio > 0.08) {
          return copy;
        }
      }
    }
    // v20.5.0: Infer missing volume_unit by market and normalize quote volume_unit vs bar volume_unit
    const defaultVolUnit = reg === "CRYPTO" ? "coin" : (reg === "CN" ? "lot" : "share");
    const barUnit = (last.volume_unit === "lot" || last.volume_unit === "share" || last.volume_unit === "coin")
      ? last.volume_unit : defaultVolUnit;
    const quoteUnit = (quote.volume_unit === "lot" || quote.volume_unit === "share" || quote.volume_unit === "coin")
      ? quote.volume_unit : defaultVolUnit;
    if (barUnit === "lot" && quoteUnit === "share" && qVol > 0) qVol = Math.round(qVol / 100);
    else if (barUnit === "share" && quoteUnit === "lot" && qVol > 0) qVol = Math.round(qVol * 100);
    const effVolUnit = barUnit;
    const multAmt = (reg === "CN" && effVolUnit === "lot") ? 100 : 1;
    const estAmt = qAmt > 0 ? qAmt : (qVol > 0 ? Math.round(qVol * multAmt * px * 100) / 100 : 0);
    if (qDate === last.date) {
      copy[copy.length - 1] = Object.assign({}, last, {
        open: (Number(last.open) > 0 ? Number(last.open) : toPosNum(quote.open, px)),
        intraday: true,
        high: Math.max(last.high || 0, isRolling24h ? px : qHigh, px),
        low: Math.min(last.low > 0 ? last.low : px, isRolling24h ? px : qLow, px),
        close: px,
        volume: isRolling24h ? (last.volume || 0) : (qVol > 0 ? Math.max(last.volume || 0, qVol) : (last.volume || 0)),
        amount: isRolling24h ? (last.amount || 0) : (estAmt > 0 ? Math.max(last.amount || 0, estAmt) : (last.amount || 0)),
        volume_unit: effVolUnit,
      });
    } else if (isRolling24h) {
      copy.push({
        date: qDate,
        open: px,
        high: px,
        low: px,
        close: px,
        volume: 0,
        amount: 0,
        intraday: true,
        volume_unit: effVolUnit,
      });
    } else if (qVol > 0) {
      copy.push({
        date: qDate,
        open: qOpen,
        high: qHigh,
        low: qLow,
        close: px,
        volume: qVol > 0 ? qVol : 0,
        amount: estAmt,
        intraday: true,
        volume_unit: effVolUnit,
      });
    }
    return copy;
  }
  function _normIsoDateStr(s) {
    const str = String(s || "").trim();
    if (/^\d{8}$/.test(str)) return `${str.slice(0, 4)}-${str.slice(4, 6)}-${str.slice(6, 8)}`;
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
    return "";
  }
  const INTRADAY_VALID_SOURCES = new Set(["eastmoney", "tencent", "yahoo", "sina", "sina_crypto", "htx", "okx_aws", "binance", "okx", "gate"]);
  function extractLatestValidAvg(points) {
    if (!Array.isArray(points) || !points.length) return null;
    for (let i = points.length - 1; i >= 0; i--) {
      const pt = points[i];
      const v = Number(pt && pt.avg);
      if (Number.isFinite(v) && v > 0) return v;
    }
    return null;
  }
  function resolveIntradayContractMeta(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const reg = String(o.region || "CN").toUpperCase();
    const nowDt = o.nowDate instanceof Date ? o.nowDate : new Date();
    const mktToday = o.marketToday ? _normIsoDateStr(o.marketToday) : marketDateStr(reg, nowDt);
    const normTradeDate = _normIsoDateStr(o.tradeDate);
    const pts = Array.isArray(o.points) ? o.points : [];
    const hasPoints = pts.length > 0;
    const isOpen = (typeof o.isOpen === "boolean")
      ? o.isOpen
      : (() => {
          const st = buildMarketStatus(nowDt);
          return reg === "CRYPTO" ? true : (reg === "US" ? Boolean(st.us_open) : (reg === "HK" ? Boolean(st.hk_open) : Boolean(st.cn_open)));
        })();
    const rawSrc = o.source != null ? String(o.source).trim().toLowerCase() : "";
    let normSource = null;
    if (rawSrc) {
      if (INTRADAY_VALID_SOURCES.has(rawSrc)) {
        normSource = rawSrc;
      } else {
        for (const validSrc of INTRADAY_VALID_SOURCES) {
          if (rawSrc.startsWith(validSrc + "_") || rawSrc.startsWith(validSrc + "-") || rawSrc.startsWith(validSrc + ":")) {
            normSource = validSrc;
            break;
          }
        }
      }
    }
    const pcNum = o.prevClose != null ? Number(o.prevClose) : NaN;
    const prevClose = (Number.isFinite(pcNum) && pcNum > 0) ? pcNum : null;
    const explicitAvg = o.avgPrice != null ? Number(o.avgPrice) : NaN;
    const avgPrice = (Number.isFinite(explicitAvg) && explicitAvg > 0) ? explicitAvg : extractLatestValidAvg(pts);
    const forceStale = Boolean(o.forceStale);
    let status = "unavailable";
    let effOpen = false;
    let isPrevDay = false;
    let stale = true;
    let tradeDateOut = normTradeDate || "";
    const _bjNow = new Date(Date.now() + 8 * 3600000);
    const _bjWk = _bjNow.getUTCDay();
    const _bjHm = _bjNow.getUTCHours() * 100 + _bjNow.getUTCMinutes();
    const _isTodayData = Boolean(normTradeDate && mktToday && normTradeDate === mktToday);
    const _classifyTodayClosed = () => {
      if (reg === "CN") {
        if (_bjWk >= 1 && _bjWk <= 5 && _bjHm >= 915 && _bjHm < 930) return "auction";
        if (_bjWk >= 1 && _bjWk <= 5 && _bjHm >= 1130 && _bjHm < 1300) return "lunch";
        if (_bjHm >= 1500) return "post_close";
        return "post_close";
      }
      if (reg === "HK") {
        if (_bjWk >= 1 && _bjWk <= 5 && _bjHm >= 900 && _bjHm < 930) return "auction";
        if (_bjWk >= 1 && _bjWk <= 5 && _bjHm >= 1200 && _bjHm < 1300) return "lunch";
        if (_bjHm >= 1600) return "post_close";
        return "post_close";
      }
      return "post_close";
    };
    if (!hasPoints) {
      status = "unavailable";
      effOpen = false;
      isPrevDay = false;
      stale = true;
      tradeDateOut = normTradeDate || "";
    } else if (reg === "CRYPTO") {
      status = "live";
      effOpen = true;
      isPrevDay = false;
      stale = false;
      tradeDateOut = normTradeDate || mktToday;
    } else if (!forceStale && isOpen && (_isTodayData || (reg === "US" && hasPoints && (!normTradeDate || !mktToday || Math.abs((Date.parse(mktToday + "T00:00:00Z") - Date.parse(normTradeDate + "T00:00:00Z")) / 86400000) <= 2)))) {
      if (reg === "US") {
        const _usSt = buildMarketStatus(nowDt);
        const _uSess = _usSt.us_session || "regular";
        status = (_uSess === "overnight") ? "us_overnight" : (_uSess === "pre" ? "us_pre" : (_uSess === "post" ? "us_post" : "live"));
      } else {
        status = "live";
      }
      effOpen = true;
      isPrevDay = false;
      stale = false;
      tradeDateOut = normTradeDate || mktToday;
    } else if (_isTodayData) {
      status = _classifyTodayClosed();
      effOpen = false;
      isPrevDay = false;
      stale = status === "post_close";
      tradeDateOut = normTradeDate;
    } else {
      status = "prev_day";
      effOpen = false;
      isPrevDay = true;
      stale = true;
      tradeDateOut = normTradeDate || mktToday;
    }
    return {
      status,
      trade_date: tradeDateOut,
      source: normSource,
      prev_close: prevClose,
      avg_price: avgPrice,
      is_open: effOpen,
      market_open: effOpen,
      is_prev_day: isPrevDay,
      stale,
    };
  }
  function decimateMinMaxPairs(pairs, maxPts = 48) {
    if (!Array.isArray(pairs) || !pairs.length) return { pDec: [], tDec: [], pairs: [] };
    const cleanPairs = [];
    for (let i = 0; i < pairs.length; i++) {
      const item = pairs[i];
      if (!item || typeof item !== "object") continue;
      const pv = Number(item.p);
      if (Number.isFinite(pv) && pv > 0) {
        cleanPairs.push({ t: String(item.t || ""), p: pv });
      }
    }
    if (!cleanPairs.length) return { pDec: [], tDec: [], pairs: [] };
    const limit = Math.max(2, Math.floor(Number(maxPts) || 48));
    if (cleanPairs.length <= limit) {
      return {
        pDec: cleanPairs.map((x) => x.p),
        tDec: cleanPairs.map((x) => x.t),
        pairs: cleanPairs,
      };
    }
    const n = cleanPairs.length;
    const selectedIdx = [0];
    const innerCount = n - 2;
    const buckets = Math.max(1, Math.floor((limit - 2) / 2));
    for (let bi = 0; bi < buckets; bi++) {
      const start = 1 + Math.floor((bi * innerCount) / buckets);
      const end = 1 + Math.floor(((bi + 1) * innerCount) / buckets);
      if (start >= end) continue;
      let minV = cleanPairs[start].p;
      let maxV = cleanPairs[start].p;
      let minI = start;
      let maxI = start;
      for (let j = start + 1; j < end; j++) {
        const v = cleanPairs[j].p;
        if (v < minV) { minV = v; minI = j; }
        if (v > maxV) { maxV = v; maxI = j; }
      }
      if (minI === maxI) {
        selectedIdx.push(minI);
      } else if (minI < maxI) {
        selectedIdx.push(minI, maxI);
      } else {
        selectedIdx.push(maxI, minI);
      }
    }
    selectedIdx.push(n - 1);
    const uniqIdx = [];
    let prevIdx = -1;
    for (let k = 0; k < selectedIdx.length; k++) {
      const idx = selectedIdx[k];
      if (idx > prevIdx && idx < n) {
        uniqIdx.push(idx);
        prevIdx = idx;
      }
    }
    const finalIdx = uniqIdx.length > limit
      ? uniqIdx.slice(0, limit - 1).concat([n - 1])
      : uniqIdx;
    const kept = finalIdx.map((idx) => ({ t: cleanPairs[idx].t, p: cleanPairs[idx].p }));
    return {
      pDec: kept.map((x) => x.p),
      tDec: kept.map((x) => x.t),
      pairs: kept,
    };
  }
  function parseEastmoneyTrends2Payload(obj, opts) {
    const data = obj && obj.data && typeof obj.data === "object" ? obj.data : null;
    if (!data || !Array.isArray(data.trends) || !data.trends.length) return null;
    const isIdx = Boolean(opts && opts.isIdx);
    let prevClose = toPosNum(data.preClose, toPosNum(data.prePrice, null));
    let maxDate = "", hasMultiDate = false, priorDayClose = null;
    for (const line of data.trends) {
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(line || "").trim());
      if (m) {
        if (maxDate && m[1] !== maxDate) hasMultiDate = true;
        if (!maxDate || m[1] > maxDate) maxDate = m[1];
      }
    }
    let tradeDate = maxDate;
    const points = [];
    let sumP = 0, validCnt = 0, cumPV = 0, cumV = 0;
    for (const line of data.trends) {
      if (line == null) continue;
      const parts = String(line).trim().split(",");
      if (parts.length < 3) continue;
      const rawDt = String(parts[0] || "").trim();
      const pVal = Number(parts[2]);
      if (!Number.isFinite(pVal) || pVal <= 0) continue;
      const dtMatch = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})/.exec(rawDt);
      if (hasMultiDate && dtMatch && maxDate && dtMatch[1] < maxDate) { priorDayClose = pVal; continue; }
      let fmtT = "";
      if (dtMatch) {
        tradeDate = dtMatch[1];
        const tp = dtMatch[2].split(":");
        fmtT = `${tp[0].padStart(2, "0")}:${tp[1]}`;
      } else {
        const tmMatch = /(\d{1,2}):(\d{2})/.exec(rawDt);
        if (tmMatch) fmtT = `${tmMatch[1].padStart(2, "0")}:${tmMatch[2]}`;
        else fmtT = rawDt.slice(-5);
      }
      validCnt++;
      sumP += pVal;
      const rawVol = parts.length >= 6 ? Number(parts[5]) : 0;
      const mv = (Number.isFinite(rawVol) && rawVol >= 0) ? Math.round(rawVol * 100) / 100 : 0;
      const rawAmt = parts.length >= 7 ? Number(parts[6]) : NaN;
      const isCnTrends = !(opts && opts.region) || String(opts.region).toUpperCase() === "CN";
      const trendsMult = isCnTrends ? 100 : 1;
      if (mv > 0) {
        cumV += mv;
        const expAmt = pVal * mv * trendsMult;
        const rawAmtOk = Number.isFinite(rawAmt) && rawAmt > 0 && rawAmt > expAmt * 0.5 && rawAmt < expAmt * 2.0;
        cumPV += rawAmtOk ? (rawAmt / trendsMult) : (pVal * mv);
      }
      let avgVal = null;
      if (!isIdx) {
        const rawAvg = parts.length >= 8 ? Number(parts[7]) : NaN;
        if (Number.isFinite(rawAvg) && rawAvg > 0) {
          avgVal = roundAdaptivePrice(rawAvg, 1000);
        } else {
          avgVal = roundAdaptivePrice(cumV > 0 ? (cumPV / cumV) : (sumP / validCnt), 1000);
        }
      }
      points.push({ t: fmtT, p: pVal, avg: avgVal, v: mv, vol: mv });
    }
    if (!points.length) return null;
    // v31.4.0: 保留东财官方除权参考昨收 preClose，仅在缺失时才回退 priorDayClose（防止除权日分时涨跌幅失真）
    if ((prevClose == null || !(prevClose > 0)) && hasMultiDate && priorDayClose != null && priorDayClose > 0) prevClose = priorDayClose;
    const fallbackDate = _normIsoDateStr(opts && opts.fallbackDate);
    const _emVolUnit = (!(opts && opts.region) || String(opts.region).toUpperCase() === "CN") ? "lot" : "share";
    return {
      points,
      prev_close: prevClose,
      trade_date: tradeDate || fallbackDate || "",
      source: "eastmoney",
      volume_unit: _emVolUnit,
    };
  }
  function _parseHHMMToMins(s) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || "").trim());
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  }
  function _extractMarketHHMM(rawTsStr, region, round5m) {
    const s = String(rawTsStr || "").trim();
    if (!s) return "";
    const reg = String(region || "CN").toUpperCase();
    if (/[Zz]|[+-]\d{2}:?\d{2}$/.test(s)) {
      const dt = new Date(s);
      if (Number.isFinite(dt.getTime())) {
        const offsetH = reg === "US" ? (isUsDst(dt) ? -4 : -5) : 8;
        const local = new Date(dt.getTime() + offsetH * 3600 * 1000);
        const h = local.getUTCHours();
        const mRaw = local.getUTCMinutes();
        const m = round5m ? Math.floor(mRaw / 5) * 5 : mRaw;
        return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
      }
    }
    if (reg === "US") return "";
    const hmMatch = /(?:^|\s|T)(\d{1,2}):(\d{2})(?::\d{2})?/.exec(s);
    if (hmMatch) {
      const h = Number(hmMatch[1]);
      const mRaw = Number(hmMatch[2]);
      if (h >= 0 && h <= 23 && mRaw >= 0 && mRaw <= 59) {
        const m = round5m ? Math.floor(mRaw / 5) * 5 : mRaw;
        return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
      }
    }
    return "";
  }
  function _computeIntradayProgressMeta(region, points, tradeDate, mktDate, isOpen, nowDt) {
    const reg = String(region || "CN").toUpperCase();
    const now = nowDt instanceof Date ? nowDt : new Date();
    const mNorm = _normIsoDateStr(mktDate) || marketDateStr(reg, now);
    const dNorm = _normIsoDateStr(tradeDate) || mNorm;
    const isHalfDay = (reg === "HK" && typeof HK_HALF_DAYS !== "undefined" && HK_HALF_DAYS.has(mNorm))
      || (reg === "US" && typeof US_HALF_DAYS !== "undefined" && US_HALF_DAYS.has(mNorm));
    const totalSlots = reg === "CRYPTO"
      ? 288
      : (reg === "US" ? (isHalfDay ? 211 : 391) : (reg === "HK" ? (isHalfDay ? 151 : 331) : 241));
    const pts = Array.isArray(points) ? points : [];
    if (!pts.length) {
      return { total_slots: totalSlots, progress: 0, is_half_day: isHalfDay };
    }
    const lastPt = pts[pts.length - 1];
    const lastT = String((lastPt && typeof lastPt === "object" ? lastPt.t : "") || "").slice(-5);
    const offsetH = reg === "US" ? (isUsDst(now) ? -4 : -5) : 8;
    const localNow = new Date(now.getTime() + offsetH * 3600 * 1000);
    const nowHhmm = localNow.getUTCHours() * 100 + localNow.getUTCMinutes();
    const closeHhmm = reg === "US" ? (isHalfDay ? 1300 : 1600) : (reg === "HK" ? (isHalfDay ? 1200 : 1600) : 1500);
    const sessionEnded = reg === "CRYPTO"
      ? false
      : ((mNorm && dNorm && dNorm < mNorm) || (mNorm && dNorm === mNorm && !isOpen && nowHhmm >= closeHhmm));
    if (sessionEnded) {
      return { total_slots: totalSlots, progress: 1.0, is_half_day: isHalfDay };
    }
    const mm = /^(\d{1,2}):(\d{2})/.exec(lastT);
    let slot = null;
    if (mm) {
      const mins = Number(mm[1]) * 60 + Number(mm[2]);
      const maxS = Math.max(1, totalSlots - 1);
      if (reg === "CRYPTO") slot = Math.max(0, Math.min(maxS, Math.floor(mins / 5)));
      else if (reg === "US") slot = Math.max(0, Math.min(maxS, mins - 570));
      else if (reg === "HK") {
        if (mins <= 720) slot = Math.max(0, Math.min(150, mins - 570));
        else if (mins < 780) slot = 150;
        else slot = Math.max(150, Math.min(maxS, 150 + (mins - 780)));
      } else {
        if (mins <= 690) slot = Math.max(0, Math.min(120, mins - 570));
        else if (mins < 780) slot = 120;
        else slot = Math.max(120, Math.min(maxS, 120 + (mins - 780)));
      }
    }
    const progress = (slot !== null && totalSlots > 1)
      ? Math.round(Math.max(0, Math.min(1, slot / (totalSlots - 1))) * 10000) / 10000
      : Math.round(Math.max(0, Math.min(1, Math.max(0, pts.length - 1) / Math.max(1, totalSlots - 1))) * 10000) / 10000;
    return { total_slots: totalSlots, progress, is_half_day: isHalfDay };
  }
  function _resolveCryptoBucketHHMM(quote, nowDt) {
    const rawTsStr = quote ? String(quote.ts || quote.time || quote.timestamp || "").trim() : "";
    const parsedTs = _extractMarketHHMM(rawTsStr, "CRYPTO", true);
    if (parsedTs) return parsedTs;
    const baseMs = (quote && Number.isFinite(Number(quote.fetchedAtMs)) && Number(quote.fetchedAtMs) > 0)
      ? Number(quote.fetchedAtMs)
      : (nowDt instanceof Date ? nowDt.getTime() : Date.now());
    const bj = new Date(baseMs + 8 * 3600 * 1000);
    const h = bj.getUTCHours();
    const m5 = Math.floor(bj.getUTCMinutes() / 5) * 5;
    return `${String(h).padStart(2, "0")}:${String(m5).padStart(2, "0")}`;
  }
  function alignIntradayWithQuote(intraData, quote, region, opts) {
    if (!intraData || typeof intraData !== "object") return intraData;
    const reg = String(region || (intraData.secid ? parseSecid(intraData.secid).region : "CN") || "CN").toUpperCase();
    const nowDt = (opts && opts.nowDate instanceof Date) ? opts.nowDate : new Date();
    const mktDate = (opts && opts.mktDate) ? _normIsoDateStr(opts.mktDate) : marketDateStr(reg, nowDt);
    const marketIsOpen = (opts && typeof opts.isOpen === "boolean")
      ? opts.isOpen
      : (() => {
          const st = buildMarketStatus(nowDt);
          return reg === "CRYPTO" ? true : (reg === "US" ? Boolean(st.us_open) : (reg === "HK" ? Boolean(st.hk_open) : Boolean(st.cn_open)));
        })();
    const origPoints = Array.isArray(intraData.points) ? intraData.points : [];
    const points = origPoints.slice();
    const intraDate = _normIsoDateStr(intraData.trade_date || intraData.date);
    const hasQuoteObj = Boolean(quote && typeof quote === "object");
    const quoteDate = hasQuoteObj ? _normIsoDateStr(quote.date) : "";
    const qPxRaw = hasQuoteObj ? Number(quote.price) : NaN;
    const hasValidLiveQuote = Boolean(
      hasQuoteObj &&
      quote.suspended !== true &&
      quote.is_eod_only !== true &&
      Number.isFinite(qPxRaw) &&
      qPxRaw > 0
    );
    const qPcRaw = hasQuoteObj ? Number(quote.prev_close) : NaN;
    const qPc = (Number.isFinite(qPcRaw) && qPcRaw > 0) ? qPcRaw : null;
    const rawIntraPc = intraData.prev_close != null ? intraData.prev_close : intraData.pc;
    let prevClose = (rawIntraPc != null && Number.isFinite(Number(rawIntraPc)) && Number(rawIntraPc) > 0)
      ? Number(rawIntraPc)
      : null;
    const baseMeta = resolveIntradayContractMeta({
      points,
      region: reg,
      tradeDate: intraDate,
      isOpen: (intraData.is_open === false || intraData.market_open === false) ? false : marketIsOpen,
      source: intraData.source,
      prevClose,
      avgPrice: intraData.avg_price,
      forceStale: intraData.status === "prev_day" || intraData.stale === true,
      nowDate: nowDt,
      marketToday: mktDate,
    });
    let effStatus = baseMeta.status;
    if (intraData.status === "prev_day" || intraData.status === "unavailable") {
      effStatus = intraData.status;
    } else if (intraData.status === "live") {
      effStatus = baseMeta.status === "live" ? "live" : baseMeta.status;
    }
    const effIsOpen = (intraData.is_open === false || intraData.market_open === false || effStatus !== "live") ? false : baseMeta.is_open;
    const sameTradingDay = reg === "CRYPTO"
      ? true
      : Boolean(intraDate && mktDate && intraDate === mktDate && (!quoteDate || quoteDate === mktDate));
    const shouldAlignLive = Boolean(effStatus === "live" && effIsOpen !== false && sameTradingDay && hasValidLiveQuote);
    // v31.4.0: 除权日收盘后若分时昨收与官方行情昨收偏差 > 0.3% 且末价一致，以官方行情昨收对齐
    if (!shouldAlignLive && sameTradingDay && hasValidLiveQuote && qPc != null && prevClose != null && points.length > 0) {
      const _lastIntraP = Number(points[points.length - 1] && points[points.length - 1].p);
      if (Number.isFinite(_lastIntraP) && _lastIntraP > 0 && Math.abs(_lastIntraP - qPxRaw) / qPxRaw < 0.005) {
        if (Math.abs(prevClose - qPc) / qPc > 0.003) prevClose = qPc;
      }
    }
    let quoteTs = intraData.quote_ts || null;
    if (shouldAlignLive) {
      if (qPc != null) prevClose = qPc;
      const rawTsStr = String(quote.ts || quote.time || quote.timestamp || "").trim();
      quoteTs = rawTsStr || (quote.fetchedAtMs ? new Date(quote.fetchedAtMs).toISOString() : cnTimeStr(nowDt));
      let qHHMM = "";
      if (reg === "CRYPTO") {
        qHHMM = _resolveCryptoBucketHHMM(quote, nowDt);
      } else {
        qHHMM = _extractMarketHHMM(rawTsStr, reg, false);
        if (!qHHMM) {
          if (reg === "US") {
            const baseMs = (Number.isFinite(Number(quote.fetchedAtMs)) && Number(quote.fetchedAtMs) > 0)
              ? Number(quote.fetchedAtMs)
              : nowDt.getTime();
            const baseDt = new Date(baseMs);
            const et = new Date(baseMs + (isUsDst(baseDt) ? -4 : -5) * 3600 * 1000);
            qHHMM = et.toISOString().slice(11, 16);
          } else {
            qHHMM = cnTimeStr(nowDt).slice(0, 5);
          }
        }
      }
      if (points.length > 0) {
        const lastPt = points[points.length - 1];
        const lastT = String((lastPt && lastPt.t) || "").slice(-5);
        if (reg === "CRYPTO") {
          const lastMins = _parseHHMMToMins(lastT);
          const qMins = _parseHHMMToMins(qHHMM);
          const diffMins = (lastMins !== null && qMins !== null) ? ((qMins - lastMins + 1440) % 1440) : 0;
          if (qHHMM && lastT && diffMins >= 5 && diffMins <= 720) {
            points.push({
              t: qHHMM,
              p: qPxRaw,
              avg: (lastPt && lastPt.avg != null) ? lastPt.avg : null,
              v: 0,
              vol: 0,
            });
          } else {
            points[points.length - 1] = Object.assign({}, lastPt, { p: qPxRaw });
          }
        } else if (!qHHMM || !lastT || qHHMM <= lastT) {
          points[points.length - 1] = Object.assign({}, lastPt, { p: qPxRaw });
        } else {
          let deltaV = 0;
          if (!quote.is_rolling_24h) {
            const defU = reg === "CN" ? "lot" : "share";
            const intraU = intraData.volume_unit || defU;
            const qU = quote.volume_unit || defU;
            let qVolAligned = toNumOr(quote.volume, 0);
            if (intraU === "lot" && qU === "share" && qVolAligned > 0) qVolAligned = qVolAligned / 100;
            else if (intraU === "share" && qU === "lot" && qVolAligned > 0) qVolAligned = qVolAligned * 100;
            if (qVolAligned > 0) {
              let sumPtsVol = 0;
              for (let vi = 0; vi < points.length; vi++) {
                const pv0 = Number(points[vi] && (points[vi].v ?? points[vi].vol));
                if (Number.isFinite(pv0) && pv0 > 0) sumPtsVol += pv0;
              }
              deltaV = Math.round(Math.max(0, qVolAligned - sumPtsVol) * 100) / 100;
            }
          }
          points.push({
            t: qHHMM,
            p: qPxRaw,
            avg: (lastPt && lastPt.avg != null) ? lastPt.avg : null,
            v: deltaV,
            vol: deltaV,
          });
        }
      } else if (qHHMM) {
        let initV = 0;
        if (!quote.is_rolling_24h && reg !== "CRYPTO") {
          const defU = reg === "CN" ? "lot" : "share";
          const intraU = intraData.volume_unit || defU;
          const qU = quote.volume_unit || defU;
          let qVolAligned = toNumOr(quote.volume, 0);
          if (intraU === "lot" && qU === "share" && qVolAligned > 0) qVolAligned = qVolAligned / 100;
          else if (intraU === "share" && qU === "lot" && qVolAligned > 0) qVolAligned = qVolAligned * 100;
          if (qVolAligned > 0) initV = Math.round(qVolAligned * 100) / 100;
        }
        points.push({ t: qHHMM, p: qPxRaw, avg: null, v: initV, vol: initV });
      }
    } else if (prevClose == null && qPc != null) {
      prevClose = qPc;
    }
    let latest = null;
    if (shouldAlignLive) {
      latest = qPxRaw;
    } else if (points.length > 0) {
      const lp = Number(points[points.length - 1] && points[points.length - 1].p);
      if (Number.isFinite(lp) && lp > 0) latest = lp;
    }
    const change = (latest != null && prevClose != null && prevClose > 0)
      ? Math.round((latest - prevClose) * 10000) / 10000
      : null;
    const changePct = (latest != null && prevClose != null && prevClose > 0)
      ? Math.round(((latest - prevClose) / prevClose) * 10000) / 100
      : null;
    const avgPrice = extractLatestValidAvg(points);
    const pArr = [];
    const tArr = [];
    for (let pi = 0; pi < points.length; pi++) {
      const pt = points[pi];
      const pv = Number(pt && pt.p);
      if (Number.isFinite(pv) && pv > 0) {
        pArr.push(pv);
        tArr.push(String((pt && pt.t) || "").slice(-5));
      }
    }
    const progMeta = _computeIntradayProgressMeta(reg, effStatus === "unavailable" ? [] : points, baseMeta.trade_date, mktDate, effIsOpen, nowDt);
    return Object.assign({}, intraData, {
      date: baseMeta.trade_date || intraData.date || "",
      trade_date: baseMeta.trade_date,
      status: effStatus,
      source: baseMeta.source,
      pc: prevClose,
      prev_close: prevClose,
      avg_price: avgPrice != null ? avgPrice : baseMeta.avg_price,
      is_open: effIsOpen,
      market_open: effIsOpen,
      is_prev_day: effStatus === "prev_day",
      stale: effStatus !== "live" || Boolean(intraData.stale),
      points,
      p: effStatus === "unavailable" ? [] : pArr,
      t: effStatus === "unavailable" ? [] : tArr,
      progress: progMeta.progress,
      total_slots: progMeta.total_slots,
      is_half_day: progMeta.is_half_day,
      latest,
      change,
      change_pct: changePct,
      aligned_with_t0: shouldAlignLive,
      quote_ts: shouldAlignLive ? quoteTs : (intraData.quote_ts || null),
    });
  }
  function alignSparkWithQuote(spark, quote, mktDate, opts) {
    if (!spark || typeof spark !== "object" || !Array.isArray(spark.p) || spark.p.length < 1) return spark;
    if (spark.status !== "live" || spark.is_open === false) return spark;
    if (!quote || typeof quote !== "object" || quote.suspended === true || quote.is_eod_only === true) return spark;
    const lp = Number(quote.price);
    if (!Number.isFinite(lp) || lp <= 0) return spark;
    const livePc = (quote.prev_close != null && Number.isFinite(Number(quote.prev_close)) && Number(quote.prev_close) > 0)
      ? Number(quote.prev_close)
      : (spark.prev_close != null ? spark.prev_close : spark.pc);
    const reg = String(spark.region || "").toUpperCase();
    const nowDt = (opts && opts.nowDate instanceof Date) ? opts.nowDate : new Date();
    let shouldAppendCryptoBucket = false;
    let nextBucketT = "";
    if (reg === "CRYPTO") {
      nextBucketT = _resolveCryptoBucketHHMM(quote, nowDt);
      const lastT = String(spark.last_t || (Array.isArray(spark.t) && spark.t.length ? spark.t[spark.t.length - 1] : "") || "").slice(-5);
      const lastMins = _parseHHMMToMins(lastT);
      const qMins = _parseHHMMToMins(nextBucketT);
      if (lastMins !== null && qMins !== null) {
        const diffMins = (qMins - lastMins + 1440) % 1440;
        if (diffMins >= 5 && diffMins <= 720) {
          shouldAppendCryptoBucket = true;
        }
      }
    }
    const lastP = Number(spark.p[spark.p.length - 1]);
    const needTailUpdate = shouldAppendCryptoBucket || !Number.isFinite(lastP) || Math.abs(lastP - lp) > 1e-6;
    const needPcUpdate = livePc != null && (spark.pc !== livePc || spark.prev_close !== livePc);
    if (!needTailUpdate && !needPcUpdate) return spark;
    let nextP = spark.p;
    let nextT = Array.isArray(spark.t) ? spark.t : undefined;
    let nextLastT = spark.last_t;
    if (shouldAppendCryptoBucket) {
      nextP = spark.p.concat([lp]);
      if (Array.isArray(spark.t)) {
        nextT = spark.t.concat([nextBucketT]);
      }
      nextLastT = nextBucketT;
    } else if (needTailUpdate) {
      nextP = spark.p.slice(0, -1).concat([lp]);
    }
    const patched = Object.assign({}, spark, {
      pc: livePc,
      prev_close: livePc,
      p: nextP,
      min: Math.min(...nextP),
      max: Math.max(...nextP),
      market_open: spark.is_open !== false,
    });
    if (nextT !== undefined) patched.t = nextT;
    if (nextLastT !== undefined) patched.last_t = nextLastT;
    if (Array.isArray(nextT) && nextT.length === nextP.length) {
      patched.points = nextP.map((pv, idx) => ({ t: nextT[idx], p: pv }));
    }
    return patched;
  }
  const UA_POOL = [
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
  ];
  const SOURCE_LABELS = {
    tencent: "腾讯财经",
    eastmoney: "东方财富",
    sina: "新浪财经",
    yahoo: "Yahoo Finance (美/港/A)",
    stooq: "Stooq (美/港日线)",
  };
  // v18.5.0: 20 Global Mainstream Cryptocurrencies (Canonical secid: crypto.<SYMBOL>)
  const CRYPTO_CATALOG = [
    { secid: "crypto.BTC",  code: "BTC",  name: "比特币 (BTC)",    pinyin: "btb bitcoin btc",      market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "数字黄金", region: "CRYPTO" },
    { secid: "crypto.ETH",  code: "ETH",  name: "以太坊 (ETH)",    pinyin: "ytf ethereum eth",     market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "公链龙头", region: "CRYPTO" },
    { secid: "crypto.SOL",  code: "SOL",  name: "索拉纳 (SOL)",    pinyin: "sln solana sol",       market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "高性能公链", region: "CRYPTO" },
    { secid: "crypto.BNB",  code: "BNB",  name: "币安币 (BNB)",    pinyin: "bab binance bnb",      market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "平台生态", region: "CRYPTO" },
    { secid: "crypto.XRP",  code: "XRP",  name: "瑞波币 (XRP)",    pinyin: "rbb ripple xrp",       market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "跨境支付", region: "CRYPTO" },
    { secid: "crypto.DOGE", code: "DOGE", name: "狗狗币 (DOGE)",   pinyin: "ggb dogecoin doge",    market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "Meme龙头", region: "CRYPTO" },
    { secid: "crypto.ADA",  code: "ADA",  name: "艾达币 (ADA)",    pinyin: "adb cardano ada",      market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "公链生态", region: "CRYPTO" },
    { secid: "crypto.AVAX", code: "AVAX", name: "雪崩协议 (AVAX)", pinyin: "xbxy avalanche avax",  market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "公链生态", region: "CRYPTO" },
    { secid: "crypto.LINK", code: "LINK", name: "预言机 (LINK)",   pinyin: "yyj chainlink link",   market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "DeFi基建", region: "CRYPTO" },
    { secid: "crypto.DOT",  code: "DOT",  name: "波卡 (DOT)",      pinyin: "bk polkadot dot",      market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "跨链协议", region: "CRYPTO" },
    { secid: "crypto.TON",  code: "TON",  name: "Toncoin (TON)",  pinyin: "ton toncoin telegram", market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "社交公链", region: "CRYPTO" },
    { secid: "crypto.TRX",  code: "TRX",  name: "波场 (TRX)",      pinyin: "bc tron trx",          market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "稳定币结算", region: "CRYPTO" },
    { secid: "crypto.SUI",  code: "SUI",  name: "Sui (SUI)",      pinyin: "sui move",             market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "新一代公链", region: "CRYPTO" },
    { secid: "crypto.LTC",  code: "LTC",  name: "莱特币 (LTC)",    pinyin: "ltb litecoin ltc",     market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "数字白银", region: "CRYPTO" },
    { secid: "crypto.BCH",  code: "BCH",  name: "比特现金 (BCH)",  pinyin: "btxj bitcoincash bch", market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "支付分叉", region: "CRYPTO" },
    { secid: "crypto.UNI",  code: "UNI",  name: "Uniswap (UNI)",  pinyin: "uni uniswap dex",      market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "DeFi龙头", region: "CRYPTO" },
    { secid: "crypto.NEAR", code: "NEAR", name: "Near协议 (NEAR)", pinyin: "near ai",              market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "AI公链", region: "CRYPTO" },
    { secid: "crypto.APT",  code: "APT",  name: "Aptos (APT)",    pinyin: "apt aptos move",       market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "新一代公链", region: "CRYPTO" },
    { secid: "crypto.OP",   code: "OP",   name: "Optimism (OP)",  pinyin: "op optimism l2",       market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "以太坊L2", region: "CRYPTO" },
    { secid: "crypto.ARB",  code: "ARB",  name: "Arbitrum (ARB)", pinyin: "arb arbitrum l2",      market_label: "加密", type_label: "加密货币", asset_type: "crypto", sector: "以太坊L2", region: "CRYPTO" },
  ];
  const CRYPTO_BY_CODE = new Map(CRYPTO_CATALOG.map((c) => [c.code, c]));
  function extractCryptoSymbol(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const mPref = s.match(/^crypto[.:_-]([A-Za-z0-9]{2,12})$/i);
    if (mPref) return mPref[1].toUpperCase();
    const mPair = s.match(/^([A-Za-z0-9]{2,10})(?:[-_/]?USDT|[-_/]USD)$/i);
    if (mPair) {
      const base = mPair[1].toUpperCase();
      if (CRYPTO_BY_CODE.has(base)) return base;
    }
    return "";
  }
  const BUILTIN_STOCKS = [
    { secid: "1.688017", code: "688017", name: "绿的谐波", pinyin: "ldxb", market_label: "沪市", type_label: "科创板", asset_type: "stock", sector: "人形机器人" },
    { secid: "0.300502", code: "300502", name: "新易盛", pinyin: "xys", market_label: "深市", type_label: "创业板", asset_type: "stock", sector: "光模块" },
    { secid: "0.300308", code: "300308", name: "中际旭创", pinyin: "zjxc", market_label: "深市", type_label: "创业板", asset_type: "stock", sector: "光模块" },
    { secid: "0.300394", code: "300394", name: "天孚通信", pinyin: "tftx", market_label: "深市", type_label: "创业板", asset_type: "stock", sector: "光模块" },
    { secid: "1.600519", code: "600519", name: "贵州茅台", pinyin: "gzmt", market_label: "沪市", type_label: "主板", asset_type: "stock", sector: "消费白酒" },
    { secid: "0.300750", code: "300750", name: "宁德时代", pinyin: "ndsd", market_label: "深市", type_label: "创业板", asset_type: "stock", sector: "新能源" },
    { secid: "1.601138", code: "601138", name: "工业富联", pinyin: "gyfl", market_label: "沪市", type_label: "主板", asset_type: "stock", sector: "AI算力" },
    { secid: "0.002463", code: "002463", name: "沪电股份", pinyin: "hdgf", market_label: "深市", type_label: "主板", asset_type: "stock", sector: "AI算力" },
    { secid: "1.688981", code: "688981", name: "中芯国际", pinyin: "zxgj", market_label: "沪市", type_label: "科创板", asset_type: "stock", sector: "半导体" },
    { secid: "1.688041", code: "688041", name: "海光信息", pinyin: "hgxx", market_label: "沪市", type_label: "科创板", asset_type: "stock", sector: "半导体" },
    { secid: "1.688256", code: "688256", name: "寒武纪-U", pinyin: "hwj", market_label: "沪市", type_label: "科创板", asset_type: "stock", sector: "AI芯片" },
    { secid: "0.002371", code: "002371", name: "北方华创", pinyin: "bfhc", market_label: "深市", type_label: "主板", asset_type: "stock", sector: "半导体" },
    { secid: "1.688012", code: "688012", name: "中微公司", pinyin: "zwgs", market_label: "沪市", type_label: "科创板", asset_type: "stock", sector: "半导体" },
    { secid: "0.002475", code: "002475", name: "立讯精密", pinyin: "lxjm", market_label: "深市", type_label: "主板", asset_type: "stock", sector: "消费电子" },
    { secid: "0.002594", code: "002594", name: "比亚迪", pinyin: "byd", market_label: "深市", type_label: "主板", asset_type: "stock", sector: "新能源车" },
    { secid: "1.515880", code: "515880", name: "通信ETF", pinyin: "txetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "0.159526", code: "159526", name: "机器人ETF", pinyin: "jqretf", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.511260", code: "511260", name: "十年国债ETF", pinyin: "sngzetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "债券ETF" },
    { secid: "1.511090", code: "511090", name: "30年国债ETF", pinyin: "30ngzetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "债券ETF" },
    { secid: "1.511010", code: "511010", name: "国债ETF", pinyin: "gzetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "债券ETF" },
    { secid: "1.511380", code: "511380", name: "可转债ETF", pinyin: "kzzetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "债券ETF" },
    { secid: "1.511880", code: "511880", name: "银华日利", pinyin: "yhrl", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "货币ETF" },
    { secid: "1.511990", code: "511990", name: "华宝添益", pinyin: "hbty", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "货币ETF" },
    { secid: "1.518880", code: "518880", name: "黄金ETF", pinyin: "hjetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "商品ETF" },
    { secid: "0.159934", code: "159934", name: "黄金ETF易方达", pinyin: "hjetfyfd", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "商品ETF" },
    { secid: "0.159937", code: "159937", name: "博时黄金ETF", pinyin: "bshjetf", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "商品ETF" },
    { secid: "1.510300", code: "510300", name: "沪深300ETF", pinyin: "hs300etf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "宽基ETF" },
    { secid: "1.510500", code: "510500", name: "中证500ETF", pinyin: "zz500etf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "宽基ETF" },
    { secid: "1.510050", code: "510050", name: "上证50ETF", pinyin: "sz50etf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "宽基ETF" },
    { secid: "1.512100", code: "512100", name: "中证1000ETF", pinyin: "zz1000etf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "宽基ETF" },
    { secid: "1.588000", code: "588000", name: "科创50ETF", pinyin: "kc50etf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "宽基ETF" },
    { secid: "0.159915", code: "159915", name: "创业板ETF", pinyin: "cybetf", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "宽基ETF" },
    { secid: "0.159949", code: "159949", name: "创业板50ETF", pinyin: "cyb50etf", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "宽基ETF" },
    { secid: "1.510880", code: "510880", name: "红利ETF", pinyin: "hletf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "红利ETF" },
    { secid: "1.512890", code: "512890", name: "红利低波ETF", pinyin: "hldbetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "红利ETF" },
    { secid: "1.512480", code: "512480", name: "半导体ETF", pinyin: "bdtetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.588200", code: "588200", name: "科创芯片ETF", pinyin: "kcxpetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.512760", code: "512760", name: "芯片ETF", pinyin: "xpetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "0.159995", code: "159995", name: "芯片ETF华夏", pinyin: "xpetfhx", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "0.159819", code: "159819", name: "人工智能ETF", pinyin: "rgznetf", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.515030", code: "515030", name: "新能源车ETF", pinyin: "xnycetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.512010", code: "512010", name: "医药ETF", pinyin: "yyetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.512690", code: "512690", name: "酒ETF", pinyin: "jetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.512880", code: "512880", name: "证券ETF", pinyin: "zqetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.512800", code: "512800", name: "银行ETF", pinyin: "yhetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.512660", code: "512660", name: "军工ETF", pinyin: "jgetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.515790", code: "515790", name: "光伏ETF", pinyin: "gfetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.516160", code: "516160", name: "新能源ETF", pinyin: "xnyetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "0.159928", code: "159928", name: "消费ETF", pinyin: "xfetf", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "行业ETF" },
    { secid: "1.513100", code: "513100", name: "纳指ETF", pinyin: "nzetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "1.513500", code: "513500", name: "标普500ETF", pinyin: "bp500etf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "1.513050", code: "513050", name: "中概互联ETF", pinyin: "zghletf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "1.513180", code: "513180", name: "恒生科技指数ETF", pinyin: "hskjzsetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "1.513130", code: "513130", name: "恒生科技ETF", pinyin: "hskjetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "0.159920", code: "159920", name: "恒生ETF", pinyin: "hsetf", market_label: "深市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "1.513060", code: "513060", name: "恒生医疗ETF", pinyin: "hsyletf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "1.513330", code: "513330", name: "恒生互联网ETF", pinyin: "hshlwetf", market_label: "沪市", type_label: "ETF", asset_type: "fund", sector: "跨境ETF" },
    { secid: "116.00700", code: "00700", name: "腾讯控股", pinyin: "txkg", market_label: "港股", type_label: "港股", asset_type: "hk", sector: "港股科技" },
    { secid: "116.09988", code: "09988", name: "阿里巴巴-W", pinyin: "albb", market_label: "港股", type_label: "港股", asset_type: "hk", sector: "港股科技" },
    { secid: "116.01810", code: "01810", name: "小米集团-W", pinyin: "xmjt", market_label: "港股", type_label: "港股", asset_type: "hk", sector: "港股科技" },
    { secid: "105.NVDA", code: "NVDA", name: "英伟达 NVIDIA", pinyin: "ywd", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股AI" },
    { secid: "105.AAPL", code: "AAPL", name: "苹果 Apple", pinyin: "pg", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股科技" },
    { secid: "105.MSFT", code: "MSFT", name: "微软 Microsoft", pinyin: "wr", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股科技" },
    { secid: "105.TSLA", code: "TSLA", name: "特斯拉 Tesla", pinyin: "tsl", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股新能源" },
    { secid: "105.META", code: "META", name: "Meta Platforms", pinyin: "meta", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股科技" },
    { secid: "105.GOOGL", code: "GOOGL", name: "谷歌 Alphabet", pinyin: "gg", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股科技" },
    { secid: "105.AMZN", code: "AMZN", name: "亚马逊 Amazon", pinyin: "ymx", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股科技" },
    { secid: "105.AMD", code: "AMD", name: "超威半导体 AMD", pinyin: "cwbdt", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股AI" },
    { secid: "105.AVGO", code: "AVGO", name: "博通 Broadcom", pinyin: "bt", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股AI" },
    { secid: "106.TSM", code: "TSM", name: "台积电 TSMC", pinyin: "tjd", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股半导体" },
    { secid: "106.ANET", code: "ANET", name: "Arista Networks", pinyin: "anet", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股AI" },
    { secid: "106.BABA", code: "BABA", name: "阿里巴巴 Alibaba", pinyin: "albb", market_label: "美股", type_label: "美股", asset_type: "us", sector: "中概互联" },
    { secid: "106.JPM", code: "JPM", name: "摩根大通 JPMorgan", pinyin: "mgdt", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股金融" },
    { secid: "105.PLTR", code: "PLTR", name: "Palantir", pinyin: "pltr", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股AI" },
    { secid: "105.COIN", code: "COIN", name: "Coinbase", pinyin: "coin", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股金融" },
    { secid: "105.ARM", code: "ARM", name: "ARM Holdings", pinyin: "arm", market_label: "美股", type_label: "美股", asset_type: "us", sector: "美股半导体" },
    { secid: "105.QQQ", code: "QQQ", name: "纳指100 ETF", pinyin: "nz100", market_label: "美股", type_label: "美股ETF", asset_type: "us", sector: "美股指数" },
    { secid: "107.SPY", code: "SPY", name: "标普500 ETF", pinyin: "bp500", market_label: "美股", type_label: "美股ETF", asset_type: "us", sector: "美股指数" },
  ];
  BUILTIN_STOCKS.push(...CRYPTO_CATALOG);
  // US market prefix cache with bounded LRU cap: uppercase code -> "105" | "106" | "107"
  const US_MARKET_MAP_MAX = 500;
  const usMarketMap = new Map();
  const BUILTIN_US_MARKETS = new Map();
  function setUsMarket(code, mkt) {
    if (!code || (mkt !== "105" && mkt !== "106" && mkt !== "107")) return;
    const key = String(code).toUpperCase().replace(/[_-]/g, ".");
    if (usMarketMap.has(key)) usMarketMap.delete(key);
    else if (usMarketMap.size >= US_MARKET_MAP_MAX) {
      const oldest = usMarketMap.keys().next().value;
      usMarketMap.delete(oldest);
    }
    usMarketMap.set(key, mkt);
  }
  for (const s of BUILTIN_STOCKS) {
    const dot = String(s.secid || "").indexOf(".");
    if (dot > 0) {
      const m = s.secid.slice(0, dot);
      if (m === "105" || m === "106" || m === "107") {
        const k = String(s.code || s.secid.slice(dot + 1)).toUpperCase().replace(/[_-]/g, ".");
        BUILTIN_US_MARKETS.set(k, m);
        setUsMarket(k, m);
      }
    }
  }
  const OVERVIEW_INDICES = [
    { secid: "1.000001", code: "000001", name: "上证指数", asset_type: "index" },
    { secid: "0.399001", code: "399001", name: "深证成指", asset_type: "index" },
    { secid: "0.399006", code: "399006", name: "创业板指", asset_type: "index" },
    { secid: "1.000688", code: "000688", name: "科创50", asset_type: "index" },
    { secid: "1.000300", code: "000300", name: "沪深300", asset_type: "index" },
    { secid: "124.HSTECH", code: "HSTECH", name: "恒生科技", asset_type: "index" },
    { secid: "100.NDX", code: "NDX", name: "纳斯达克", asset_type: "index" },
  ];
  const GLOBAL_INDEX_ALIAS = {
    "116.HSTECH": { secid: "124.HSTECH", market: "124", code: "HSTECH", region: "HK", tx: "hkHSTECH", yh: "HSTECH.HK", sina: "" },
    "124.HSTECH": { secid: "124.HSTECH", market: "124", code: "HSTECH", region: "HK", tx: "hkHSTECH", yh: "HSTECH.HK", sina: "" },
    "124.HSI": { secid: "124.HSI", market: "124", code: "HSI", region: "HK", tx: "hkHSI", yh: "^HSI", sina: "" },
    "116.HSI": { secid: "124.HSI", market: "124", code: "HSI", region: "HK", tx: "hkHSI", yh: "^HSI", sina: "" },
    "124.HSCEI": { secid: "124.HSCEI", market: "124", code: "HSCEI", region: "HK", tx: "hkHSCEI", yh: "^HSCE", sina: "" },
    "116.HSCEI": { secid: "124.HSCEI", market: "124", code: "HSCEI", region: "HK", tx: "hkHSCEI", yh: "^HSCE", sina: "" },
    "105.NDX": { secid: "100.NDX", market: "100", code: "IXIC", region: "US", tx: "us.IXIC", yh: "^IXIC", sina: "gb_ixic" },
    "100.NDX": { secid: "100.NDX", market: "100", code: "IXIC", region: "US", tx: "us.IXIC", yh: "^IXIC", sina: "gb_ixic" },
    "100.IXIC": { secid: "100.NDX", market: "100", code: "IXIC", region: "US", tx: "us.IXIC", yh: "^IXIC", sina: "gb_ixic" },
    "1.000688": { secid: "1.000688", market: "1", code: "000688", region: "CN", tx: "sh000688", yh: "000688.SS", sina: "sh000688" },
  };
  const DEFAULT_WATCHLIST = []; // v25.3.1: 默认不预置自选股，避免干扰双端同步
  const DEFAULT_SETTINGS = {
    mode: "auto_best",
    range: "1y",
    data_source: "auto",
    auto_refresh: true,
    refresh_sec: 30,
    monitor_interval: 180,
    auto_monitor_cn: true,
    sound: true,
    theme: "dark",
    accent_palette: "champagne",
    wechat_push_enabled: false,
    wechat_webhook_url: "",
    wechat_quiet_start: "23:30",
    wechat_quiet_end: "08:30",
    wechat_push_monitor: true,
    wechat_push_sim: true,
    use_pc_server: false,
    pc_server_url: "",
    lan_auto_sync: true,
    watchlist_order_ts: 0,
    radar_url: "",
    radar_sizing: "equal",
    price_alerts: [],
    v1700_committed_fills: [],
    params: Object.assign({}, Quant.DEFAULT_PARAMS),
  };
  const ALLOWED_SETTINGS_KEYS = new Set(Object.keys(DEFAULT_SETTINGS).filter((k) => k !== "params"));
  const ALLOWED_PARAM_KEYS = Object.keys(Quant.DEFAULT_PARAMS);
  function cleanParams(rawParams) {
    let norm;
    try {
      norm = Quant.normalizeParams(rawParams || DEFAULT_SETTINGS.params);
    } catch (_) {
      const safeRaw = Object.assign({}, rawParams || {});
      safeRaw.initial_capital = DEFAULT_SETTINGS.params.initial_capital;
      norm = Quant.normalizeParams(safeRaw);
    }
    const out = {};
    for (const k of ALLOWED_PARAM_KEYS) {
      out[k] = norm[k];
    }
    out.position_pct = 100.0;
    return out;
  }
  const VALID_RANGES = new Set(["1m", "3m", "6m", "ytd", "1y", "2y", "3y", "5y", "all", "custom"]);
  const VALID_SOURCES = new Set(["auto", "tencent", "eastmoney", "sina", "yahoo", "stooq"]);
  const VALID_THEMES = new Set(["dark", "light", "system", "auto"]);
  const VALID_ACCENT_PALETTES = new Set(["champagne", "glacier", "emerald", "amethyst", "crimson"]);
  const VALID_RADAR_SIZINGS = new Set(["equal", "inv_vol"]);
  function isPlainObject(v) {
    return !!v && typeof v === "object" && !Array.isArray(v);
  }
  function escMd(s) {
    return String(s == null ? "" : s).replace(/[\r\n]+/g, " ").replace(/([*_`~[\]])/g, "\\$1");
  }
  const BOOL_SETTINGS_KEYS = new Set([
    "auto_refresh",
    "auto_monitor_cn",
    "sound",
    "wechat_push_enabled",
    "wechat_push_monitor",
    "wechat_push_sim",
    "use_pc_server", "lan_auto_sync",
  ]);
  function normalizeQuietHHMM(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (trimmed === "") return "";
    const m = trimmed.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }
  function validateHttpUrl(raw) {
    if (typeof raw !== "string") return null;
    const s = raw.trim();
    if (!s) return "";
    if (s.length > 500) return null;
    try {
      const u = new URL(s);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      if (u.username || u.password) return null;
      return s;
    } catch (_) {
      return null;
    }
  }
  function isPrivateLanHost(hostname) {
    const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!h) return false;
    if (h === "localhost" || h === "::1" || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home")) return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (!m) return false;
    const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
    if ([a, b, c, d].some((x) => x < 0 || x > 255)) return false;
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    return false;
  }
  function validatePcServerUrl(raw) {
    if (typeof raw !== "string") return null;
    const s = raw.trim();
    if (!s) return "";
    if (s.length > 500) return null;
    try {
      const u = new URL(s);
      if (u.username || u.password) return null;
      if (u.protocol === "https:") return u.origin;
      if (u.protocol === "http:" && isPrivateLanHost(u.hostname)) return u.origin;
      return null;
    } catch (_) {
      return null;
    }
  }
  function validateRadarUrl(raw) {
    if (typeof raw !== "string") return null;
    const s = raw.trim();
    if (!s) return "";
    if (s.length > 500) return null;
    try {
      const u = new URL(s);
      if (u.username || u.password) return null;
      const host = String(u.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
      if (!host) return null;
      if (/^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return null;
      if (u.protocol === "https:") return s;
      if (u.protocol === "http:" && isPrivateLanHost(host)) return s;
      return null;
    } catch (_) {
      return null;
    }
  }
  function sanitizeSettingsPatch(rawPatch, baseSettings) {
    const base = Object.assign({}, DEFAULT_SETTINGS, baseSettings || {});
    base.params = cleanParams(base.params || DEFAULT_SETTINGS.params);
    if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) return base;
    const out = Object.assign({}, base);
    if (rawPatch.params && typeof rawPatch.params === "object" && !Array.isArray(rawPatch.params)) {
      out.params = cleanParams(Object.assign({}, out.params, rawPatch.params));
    }
    if (typeof rawPatch.palette === "string" && rawPatch.accent_palette === undefined) {
      const pv = rawPatch.palette.toLowerCase();
      if (VALID_ACCENT_PALETTES.has(pv)) out.accent_palette = pv;
    }
    for (const [k, v] of Object.entries(rawPatch)) {
      if (!ALLOWED_SETTINGS_KEYS.has(k)) continue;
      if (k === "mode") {
        if (typeof v === "string" && v.trim()) out.mode = Quant.normalizeMode(v.trim());
      } else if (k === "range") {
        if (typeof v === "string" && VALID_RANGES.has(v)) out.range = v;
      } else if (k === "data_source") {
        if (typeof v === "string" && VALID_SOURCES.has(v)) out.data_source = v;
      } else if (k === "theme") {
        if (typeof v === "string" && VALID_THEMES.has(v.toLowerCase())) out.theme = v.toLowerCase() === "auto" ? "system" : v.toLowerCase();
      } else if (k === "accent_palette") {
        if (typeof v === "string" && VALID_ACCENT_PALETTES.has(v.toLowerCase())) out.accent_palette = v.toLowerCase();
      } else if (BOOL_SETTINGS_KEYS.has(k)) {
        if (typeof v === "boolean") out[k] = v;
      } else if (k === "refresh_sec") {
        const n = Number(v);
        if (typeof v !== "boolean" && v !== "" && v !== null && Number.isFinite(n)) {
          out.refresh_sec = Math.max(5, Math.min(3600, Math.round(n)));
        }
      } else if (k === "monitor_interval") {
        const n = Number(v);
        if (typeof v !== "boolean" && v !== "" && v !== null && Number.isFinite(n)) {
          out.monitor_interval = Math.max(15, Math.min(3600, Math.round(n)));
        }
      } else if (k === "wechat_quiet_start" || k === "wechat_quiet_end") {
        const normHM = normalizeQuietHHMM(v);
        if (normHM !== null) out[k] = normHM;
      } else if (k === "wechat_webhook_url") {
        if (typeof v === "string") out.wechat_webhook_url = v.trim().slice(0, 500);
      } else if (k === "pc_server_url") {
        const validUrl = validatePcServerUrl(v);
        if (validUrl !== null) out.pc_server_url = validUrl;
      } else if (k === "watchlist_order_ts") {
        const n = Number(v);
        if (typeof v !== "boolean" && v !== "" && v !== null && Number.isFinite(n) && n >= 0) {
          out.watchlist_order_ts = Math.round(n);
        }
      } else if (k === "radar_url") {
        const validRadar = validateRadarUrl(v);
        if (validRadar !== null) out.radar_url = validRadar;
      } else if (k === "radar_sizing") {
        if (typeof v === "string" && VALID_RADAR_SIZINGS.has(v.trim().toLowerCase())) {
          out.radar_sizing = v.trim().toLowerCase();
        }
      } else if (k === "price_alerts") {
        if (Array.isArray(v)) {
          out.price_alerts = v.filter((x) => x && typeof x === "object").map((x) => Object.assign({}, x));
        }
      } else if (k === "v1700_committed_fills") {
        if (Array.isArray(v)) {
          out.v1700_committed_fills = v.filter((x) => typeof x === "string" && x.trim()).slice(-2000);
        }
      }
    }
    const normPcUrl = validatePcServerUrl(out.pc_server_url);
    out.pc_server_url = normPcUrl !== null ? normPcUrl : "";
    const normRadarUrl = validateRadarUrl(out.radar_url);
    out.radar_url = normRadarUrl !== null ? normRadarUrl : "";
    if (!VALID_RADAR_SIZINGS.has(out.radar_sizing)) out.radar_sizing = "equal";
    if (!out.pc_server_url && out.use_pc_server) {
      out.use_pc_server = false;
    }
    return out;
  }
  function isValidSecid(raw) {
    if (typeof raw !== "string") return false;
    const s = raw.trim();
    if (!s || s.length > 32) return false;
    if (/[\s/?#&=<>\\'"`]/.test(s)) return false;
    if (GLOBAL_INDEX_ALIAS[s.toUpperCase()]) return true;
    if (/^(?:of[._-]?\d{6}|\d{6}\.of)$/i.test(s)) return true;
    if (/^crypto\.[A-Za-z0-9]{2,12}$/i.test(s) || extractCryptoSymbol(s)) return true;
    if (/^(?:0|1)\.\d{6}$/.test(s)) return true;
    if (/^116\.\d{1,5}$/.test(s)) return true;
    if (/^(?:100|124)\.[A-Za-z0-9._\-]{1,12}$/.test(s)) return true;
    if (/^(?:105|106|107)\.[A-Za-z][A-Za-z0-9._\-]{0,9}$/.test(s)) return true;
    if (/^(?:sh|sz|bj)\d{6}$/i.test(s) || /^\d{6}\.(?:sh|sz|bj|ss)$/i.test(s)) return true;
    if (/^hk\d{1,5}$/i.test(s) || /^\d{1,5}\.hk$/i.test(s)) return true;
    if (/^\d{5,6}$/.test(s)) return true;
    if (/^[A-Za-z][A-Za-z0-9._\-]{0,11}\.us$/i.test(s)) return true;
    if (/^us[._-]?[A-Za-z][A-Za-z0-9._\-]{0,9}$/i.test(s)) return true;
    if (/^[A-Za-z][A-Za-z0-9._\-]{0,9}$/.test(s)) return true;
    return false;
  }
  function watchlistDedupKey(secid) {
    const p = parseSecid(secid);
    if (p.region === "CRYPTO") return `CRYPTO:${p.code.toUpperCase()}`;
    return p.region === "US" ? `US:${p.code.toUpperCase()}` : p.secid;
  }
  function monoNow() {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }
  // Official market holidays (2025-2027)
  const CN_HOLIDAYS = new Set([
    // 2025
    "2025-01-01", "2025-01-28", "2025-01-29", "2025-01-30", "2025-01-31", "2025-02-03", "2025-02-04",
    "2025-04-04", "2025-05-01", "2025-05-02", "2025-05-05", "2025-06-02",
    "2025-10-01", "2025-10-02", "2025-10-03", "2025-10-06", "2025-10-07", "2025-10-08",
    // 2026
    "2026-01-01", "2026-01-02", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-23",
    "2026-04-06", "2026-05-01", "2026-05-04", "2026-05-05", "2026-06-19",
    "2026-09-25", "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07",
    // 2027
    "2027-01-01", "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12",
    "2027-04-05", "2027-05-03", "2027-05-04", "2027-05-05", "2027-06-09",
    "2027-09-15", "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
  ]);
  const HK_HOLIDAYS = new Set([
    // 2025
    "2025-01-01", "2025-01-29", "2025-01-30", "2025-01-31", "2025-04-04", "2025-04-18", "2025-04-21",
    "2025-05-01", "2025-05-05", "2025-07-01", "2025-10-01", "2025-10-07", "2025-10-29", "2025-12-25", "2025-12-26",
    // 2026
    "2026-01-01", "2026-02-17", "2026-02-18", "2026-02-19", "2026-04-03", "2026-04-06", "2026-04-07",
    "2026-05-01", "2026-05-25", "2026-06-19", "2026-07-01", "2026-09-26", "2026-10-01", "2026-10-19", "2026-12-25",
    // 2027
    "2027-01-01", "2027-02-08", "2027-02-09", "2027-03-26", "2027-03-29", "2027-04-05",
    "2027-05-01", "2027-05-13", "2027-06-09", "2027-07-01", "2027-09-16", "2027-10-01", "2027-10-08", "2027-12-27",
  ]);
  const US_HOLIDAYS = new Set([
    // 2025
    "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18", "2025-05-26",
    "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25",
    // 2026
    "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
    "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
    // 2027
    "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
    "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  ]);
  function isUsDst(date) {
    const dt = date || new Date();
    const y = dt.getUTCFullYear();
    // 2nd Sunday of March at 07:00 UTC (02:00 EST -> 03:00 EDT)
    const mar1 = new Date(Date.UTC(y, 2, 1));
    const marSunOffset = (7 - mar1.getUTCDay()) % 7;
    const dstStart = Date.UTC(y, 2, 1 + marSunOffset + 7, 7, 0, 0);
    // 1st Sunday of November at 06:00 UTC (02:00 EDT -> 01:00 EST)
    const nov1 = new Date(Date.UTC(y, 10, 1));
    const novSunOffset = (7 - nov1.getUTCDay()) % 7;
    const dstEnd = Date.UTC(y, 10, 1 + novSunOffset, 6, 0, 0);
    const ms = dt.getTime();
    return ms >= dstStart && ms < dstEnd;
  }
  function resolveExecMode(rawMode) {
    const norm = Quant.normalizeMode(rawMode);
    return norm === "auto_best" ? "s1_vol_tgt" : ((norm === "dk_swing" || norm === "v3_a") ? "s1_vol_tgt" : norm);
  }
  const HK_HALF_DAYS = new Set(["2025-01-28", "2025-12-24", "2025-12-31", "2026-02-16", "2026-12-24", "2026-12-31", "2027-02-05", "2027-12-24", "2027-12-31"]);
  const US_HALF_DAYS = new Set(["2025-07-03", "2025-11-28", "2025-12-24", "2026-11-27", "2026-12-24", "2027-11-26"]);
  function toPosNum(v, fallback) {
    if (v === null || v === undefined) return fallback;
    if (typeof v === "string") {
      v = v.trim();
      if (!v || v === "-") return fallback;
    }
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }
  function toNumOr(v, fallback) {
    if (v === null || v === undefined) return fallback;
    if (typeof v === "string") {
      v = v.trim();
      if (!v || v === "-") return fallback;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  function buildMarketStatus(nowDate) {
    // Compute Beijing Time (UTC+8) for CN/HK and US Eastern Time (dynamic DST) for US
    const now = nowDate instanceof Date ? nowDate : new Date();
    const cn = new Date(now.getTime() + 8 * 3600 * 1000);
    const wd = cn.getUTCDay(); // 0=Sun, 6=Sat
    const cnDateStr = cn.toISOString().slice(0, 10);
    const hhmm = cn.getUTCHours() * 100 + cn.getUTCMinutes();
    const isWeekday = wd >= 1 && wd <= 5;
    const cnOpen = isWeekday && !CN_HOLIDAYS.has(cnDateStr) && ((hhmm >= 915 && hhmm <= 1135) || (hhmm >= 1255 && hhmm <= 1505));
    const hkHalf = HK_HALF_DAYS.has(cnDateStr);
    const hkOpen = isWeekday && !HK_HOLIDAYS.has(cnDateStr) && ((hhmm >= 920 && hhmm <= 1205) || (!hkHalf && hhmm >= 1255 && hhmm <= 1610));
    const usDst = isUsDst(now);
    const et = new Date(now.getTime() + (usDst ? -4 : -5) * 3600 * 1000);
    const etWd = et.getUTCDay();
    const etDateStr = et.toISOString().slice(0, 10);
    const etHhmm = et.getUTCHours() * 100 + et.getUTCMinutes();
    const usHalfDay = US_HALF_DAYS.has(etDateStr);
    const usHoliday = US_HOLIDAYS.has(etDateStr);
    const usCloseHhmm = usHalfDay ? 1305 : 1605;
    const usPostCloseHhmm = usHalfDay ? 1700 : 2000;
    // v31.4.0: 适配美股 23/5 全天候规则（2026-12-06 NYSE/Nasdaq 正式生效）
    // 夜盘 21:00-04:00 ET (周日晚~周四晚) | 盘前 04:00-09:30 ET | 盘中 09:30-16:00 ET | 盘后 16:00-20:00 ET | 维护 20:00-21:00 ET
    const nextEt = new Date(et.getTime() + 86400000);
    const nextEtDateStr = nextEt.toISOString().slice(0, 10);
    const nextUsHoliday = US_HOLIDAYS.has(nextEtDateStr);
    let usSession = "closed";
    if (etWd >= 1 && etWd <= 5 && !usHoliday) {
      if (etHhmm >= 930 && etHhmm <= usCloseHhmm) usSession = "regular";
      else if (etHhmm >= 400 && etHhmm < 930) usSession = "pre";
      else if (etHhmm > usCloseHhmm && etHhmm <= usPostCloseHhmm) usSession = "post";
      else if (etHhmm < 400) usSession = "overnight";
      else if (etWd <= 4 && etHhmm >= 2100 && !nextUsHoliday) usSession = "overnight";
      else if (etWd <= 4 && etHhmm > usPostCloseHhmm && etHhmm < 2100) usSession = "pause";
    } else if (etWd === 0 && etHhmm >= 2100 && !nextUsHoliday) {
      usSession = "overnight";
    }
    const usRegularOpen = usSession === "regular";
    const usExtendedOpen = usSession === "overnight" || usSession === "pre" || usSession === "regular" || usSession === "post";
    const usOpen = usExtendedOpen;
    const usSessionLabels = {
      overnight: "美股夜盘",
      pre: "美股盘前",
      regular: "美股盘中",
      post: "美股盘后",
      pause: "美股维护休市",
      closed: "美股休市",
    };
    const usSessionLabel = usSessionLabels[usSession] || "美股休市";
    const isOpen = cnOpen || hkOpen || usOpen;
    return {
      is_open: isOpen,
      open: isOpen,
      cn_open: cnOpen,
      hk_open: hkOpen,
      us_open: usOpen,
      us_regular_open: usRegularOpen,
      us_extended_open: usExtendedOpen,
      us_session: usSession,
      us_session_label: usSessionLabel,
      us_dst: usDst,
      hk_half_day: hkHalf,
      us_half_day: usHalfDay,
      code: cnOpen ? "cn_live" : (hkOpen ? "hk_live" : (usOpen ? `us_${usSession}` : "closed")),
      label: cnOpen ? "A股交易中" : (hkOpen ? "港股交易中" : (usOpen ? usSessionLabel : "休市中")),
      detail: cnOpen ? "沪深实时行情" : (hkOpen ? "港股实时行情" : (usOpen ? `${usSessionLabel} · 美股 23/5 全时段` : "非交易时段，展示最新收盘")),
      next_event: isOpen ? "盘中自动刷新已就绪" : "下一交易时段自动恢复",
    };
  }
  if (typeof window !== "undefined") {
    window.HaoziMarketCalendar = { CN_HOLIDAYS, HK_HOLIDAYS, US_HOLIDAYS, HK_HALF_DAYS, US_HALF_DAYS, buildMarketStatus };
  }
  function getSmartIntradayTtlMs(region, nowDate) {
    const now = nowDate instanceof Date ? nowDate : new Date();
    const reg = String(region || "CN").toUpperCase();
    if (reg === "CRYPTO") return 10000;
    const st = buildMarketStatus(now);
    const isOpen = reg === "US" ? Boolean(st.us_open) : (reg === "HK" ? Boolean(st.hk_open) : Boolean(st.cn_open));
    if (isOpen) return 10000;
    const cn = new Date(now.getTime() + 8 * 3600 * 1000);
    const wd = cn.getUTCDay();
    const cnDateStr = cn.toISOString().slice(0, 10);
    const hhmm = cn.getUTCHours() * 100 + cn.getUTCMinutes();
    const isWeekday = wd >= 1 && wd <= 5;
    if (reg === "CN" && isWeekday && !CN_HOLIDAYS.has(cnDateStr) && hhmm > 1135 && hhmm < 1255) {
      return 60000;
    }
    if (reg === "HK" && isWeekday && !HK_HOLIDAYS.has(cnDateStr) && !HK_HALF_DAYS.has(cnDateStr) && hhmm > 1205 && hhmm < 1255) {
      return 60000;
    }
    return 3600000;
  }
  function getMarketSessionCode(nowDate) {
    const now = nowDate instanceof Date ? nowDate : new Date();
    const st = buildMarketStatus(now);
    if (st.cn_open) return "cn_live";
    const cn = new Date(now.getTime() + 8 * 3600 * 1000);
    const wd = cn.getUTCDay();
    const cnDateStr = cn.toISOString().slice(0, 10);
    const hhmm = cn.getUTCHours() * 100 + cn.getUTCMinutes();
    const isWeekday = wd >= 1 && wd <= 5;
    if (isWeekday && !CN_HOLIDAYS.has(cnDateStr) && hhmm > 1135 && hhmm < 1255) return "lunch_break";
    if (st.hk_open) return "hk_live";
    if (st.us_open) return "us_live";
    return "closed";
  }
  function isInQuietHours(startStr, endStr, nowDate) {
    const parseHM = (s) => {
      const norm = normalizeQuietHHMM(s);
      if (!norm) return null;
      const parts = norm.split(":");
      return Number(parts[0]) * 60 + Number(parts[1]);
    };
    const s = parseHM(startStr);
    const e = parseHM(endStr);
    if (s === null || e === null || s === e) return false;
    const now = nowDate instanceof Date ? nowDate : new Date();
    const cn = new Date(now.getTime() + 8 * 3600 * 1000);
    const cur = cn.getUTCHours() * 60 + cn.getUTCMinutes();
    if (s < e) return cur >= s && cur < e;
    return cur >= s || cur < e; // Cross-midnight quiet window e.g. 23:30 - 08:30 (UTC+8)
  }
  function chunkArray(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }
  function makeAbortError() {
    if (typeof DOMException !== "undefined") {
      return new DOMException("Aborted", "AbortError");
    }
    const ae = new Error("Aborted");
    ae.name = "AbortError";
    return ae;
  }
  function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal && signal.aborted) return Promise.reject(makeAbortError());
    return new Promise((resolve, reject) => {
      let onAbort = null;
      const timer = setTimeout(() => {
        if (onAbort && signal && signal.removeEventListener) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      }, ms);
      if (signal && signal.addEventListener) {
        onAbort = () => {
          clearTimeout(timer);
          reject(makeAbortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
  function raceWithSignal(promise, signal) {
    if (!signal) return promise;
    if (promise && typeof promise.catch === "function") {
      promise.catch(() => {});
    }
    if (signal.aborted) return Promise.reject(makeAbortError());
    let onAbort = null;
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(makeAbortError());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return Promise.race([promise, abortPromise]).finally(() => {
      if (onAbort && signal.removeEventListener) {
        signal.removeEventListener("abort", onAbort);
      }
    });
  }
  /* -------------------- Anti-Ban HostGuard -------------------- */
  class HostGuard {
    constructor() {
      this.cooldowns = new Map(); // host+pathPrefix -> { until, fails }
      this.lastReq = new Map();   // host -> scheduled timestamp (Slot Reservation!)
      this.stats = new Map();     // sourceId -> { ok, fail, lastOk, lastErr, latencyMs }
      this.inflightGets = new Map(); // url+encoding -> Promise (v18.5.0 singleflight)
      this.uaIdx = 0;
    }
    nextUA() {
      const ua = UA_POOL[this.uaIdx % UA_POOL.length];
      this.uaIdx++;
      return ua;
    }
    slotKey(url) {
      try {
        const u = new URL(url);
        const segs = u.pathname.split("/").filter(Boolean).slice(0, 2).map((s) => {
          const eq = s.indexOf("=");
          return eq > 0 ? s.slice(0, eq + 1) : s;
        });
        return `${u.host}/${segs.join("/")}`;
      } catch (_) {
        return "unknown";
      }
    }
    isCoolingDown(key) {
      const e = this.cooldowns.get(key);
      if (!e) return false;
      if (monoNow() < e.until) return true;
      if (e.until > 0) {
        this.cooldowns.delete(key);
      }
      return false;
    }
    markFail(key, sourceId, reason, isHardBan) {
      const nowMono = monoNow();
      let e = this.cooldowns.get(key);
      if (!e || (e.until > 0 && nowMono >= e.until)) {
        e = { until: 0, fails: 0, hardBan: false, reason: "" };
      }
      e.fails += 1;
      e.reason = String(reason || "error").slice(0, 120);
      if (isHardBan) {
        e.hardBan = true;
        const cdSec = Math.min(600, 30 * Math.pow(2, Math.min(4, e.fails - 1)));
        e.until = Math.max(e.until, nowMono + cdSec * 1000);
      } else if (e.fails >= 3) {
        const cdSec = Math.min(180, 20 * Math.pow(2, Math.min(3, e.fails - 3)));
        e.until = Math.max(e.until, nowMono + cdSec * 1000);
      }
      this.cooldowns.set(key, e);
      if (sourceId) {
        const s = this.stats.get(sourceId) || { ok: 0, fail: 0, lastOk: null, lastErr: "", latencyMs: null };
        s.fail += 1;
        s.lastErr = String(reason || "error").slice(0, 120);
        this.stats.set(sourceId, s);
      }
    }
    clearSoftCooldowns(includeHardBan = false) {
      if (includeHardBan) {
        this.cooldowns.clear();
        return;
      }
      for (const [k, v] of this.cooldowns.entries()) {
        if (!v || !v.hardBan) this.cooldowns.delete(k);
      }
    }
    markOk(key, sourceId, latencyMs, host) {
      const curSlot = this.cooldowns.get(key);
      if (!curSlot || !curSlot.hardBan || monoNow() >= curSlot.until) {
        this.cooldowns.delete(key);
      }
      if (host) {
        const curHost = this.cooldowns.get(host);
        if (curHost && (!curHost.hardBan || monoNow() >= curHost.until)) {
          this.cooldowns.delete(host);
        }
      }
      if (sourceId) {
        const s = this.stats.get(sourceId) || { ok: 0, fail: 0, lastOk: null, lastErr: "", latencyMs: null };
        s.ok += 1;
        s.lastOk = new Date().toISOString();
        s.lastErr = "";
        if (Number.isFinite(latencyMs)) s.latencyMs = Math.round(latencyMs);
        this.stats.set(sourceId, s);
      }
    }
    async _reserveSlot(host, minGapMs, signal) {
      const now = monoNow();
      const prev = this.lastReq.get(host) || 0;
      const gap = (minGapMs || 80) + Math.floor(Math.random() * 40);
      const scheduled = Math.max(now, prev + gap);
      this.lastReq.set(host, scheduled);
      const wait = scheduled - now;
      if (wait > 0) {
        try {
          await sleep(wait, signal);
        } catch (err) {
          if (this.lastReq.get(host) === scheduled) {
            if (prev > 0) this.lastReq.set(host, prev);
            else this.lastReq.delete(host);
          }
          throw err;
        }
      }
    }
    _trimMap(m, maxSize = 256) {
      if (m.size <= maxSize) return;
      const drop = m.size - Math.floor(maxSize * 0.75);
      let n = 0;
      for (const k of m.keys()) {
        m.delete(k);
        if (++n >= drop) break;
      }
    }
    async fetchText(url, opts) {
      const o = opts || {};
      if (o.signal && o.signal.aborted) throw makeAbortError();
      const _sfKey = (!o.method || String(o.method).toUpperCase() === "GET") && !o.body && !o.noDedup
        ? `${url}|${o.encoding || ""}` : "";
      if (_sfKey && this.inflightGets.has(_sfKey)) {
        return await raceWithSignal(this.inflightGets.get(_sfKey), o.signal);
      }
      if (!_sfKey) {
        return await this._fetchTextCore(url, o);
      }
      const sharedOpts = Object.assign({}, o, { signal: null });
      const _run = this._fetchTextCore(url, sharedOpts);
      this.inflightGets.set(_sfKey, _run);
      this._trimMap(this.cooldowns, 256);
      this._trimMap(this.lastReq, 256);
      const cleanup = () => { if (this.inflightGets.get(_sfKey) === _run) this.inflightGets.delete(_sfKey); };
      _run.then(cleanup, cleanup);
      return await raceWithSignal(_run, o.signal);
    }
    async _fetchTextCore(url, opts) {
      const o = opts || {};
      let host = "";
      try { host = new URL(url).host; } catch (_) {}
      const cKey = this.slotKey(url);
      if (!o.ignoreCooldown && (this.isCoolingDown(cKey) || this.isCoolingDown(host))) {
        throw new Error(`HOST_COOLDOWN:${cKey}`);
      }
      const maxAttempts = Math.max(1, o.retries != null ? Number(o.retries) : 2);
      const DETERMINISTIC_BRIDGE_CODES = new Set(["SSRF_BLOCKED", "ATS_BLOCKED", "RESPONSE_TOO_LARGE"]);
      let lastErr = null;
      let failReason = null;
      let failHardBan = false;
      let failRecorded = false;
      const recordFinalFail = () => {
        if (failRecorded || !failReason) return;
        failRecorded = true;
        const dedup = o.failDedupSet;
        if (dedup && dedup.has(cKey)) return;
        if (dedup) dedup.add(cKey);
        this.markFail(cKey, o.sourceId, failReason, failHardBan);
        if (failHardBan && host) this.markFail(host, null, failReason, true);
      };
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await this._reserveSlot(host, o.minGapMs, o.signal);
        const t0 = monoNow();
        try {
          const headers = Object.assign({ "User-Agent": this.nextUA(), Accept: "*/*" }, o.headers || {});
          const _hHub = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
          const _effUrl = (_hHub && typeof _hHub.resolveHostUrl === "function") ? _hHub.resolveHostUrl(url) : url;
          const res = await Native.httpFetch(_effUrl, {
            method: o.method || "GET",
            headers,
            body: o.body || null,
            timeoutMs: o.timeoutMs || 5500,
            encoding: o.encoding || "auto",
            priority: o.priority || undefined,
            signal: o.signal || null,
          });
          const lat = monoNow() - t0;
          const st = res ? res.status : 0;
          if (!res || !res.ok || st === 429 || st === 403) {
            if (st === 400 || st === 404) {
              const cliErr = new Error(`HTTP_${st}`);
              cliErr._noRetry = true;
              cliErr._skipFailMark = true;
              throw cliErr;
            }
            let hostFailureReported = false;
            if (_hHub && typeof _hHub.reportHostFailure === "function" && (!st || st >= 500 || st === 429)) {
              _hHub.reportHostFailure(_effUrl, `HTTP_${st}`);
              hostFailureReported = true;
            }
            const hardBan = st === 403 || st === 429;
            failReason = `HTTP ${st}`;
            failHardBan = hardBan;
            lastErr = new Error(`HTTP_${st}`);
            if (hostFailureReported) lastErr._hostFailureReported = true;
            if (hardBan || attempt >= maxAttempts) {
              recordFinalFail();
              throw lastErr;
            }
            await sleep(350, o.signal);
            continue;
          }
          if (_hHub && typeof _hHub.reportHostSuccess === "function") _hHub.reportHostSuccess(_effUrl); const text = String(res.text || "").replace(/^\uFEFF/, "");
          const trimmed = text.trim();
          const respCt = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
          if (!trimmed || respCt.includes("text/html") || /^<(?:!doctype|html|head|body|script)\b/i.test(trimmed)) {
            const badReason = !trimmed ? "EMPTY_RESPONSE" : "HTML_RESPONSE";
            failReason = badReason;
            failHardBan = false;
            lastErr = new Error(badReason);
            if (attempt >= maxAttempts) {
              recordFinalFail();
              throw lastErr;
            }
            await sleep(350, o.signal);
            continue;
          }
          if (typeof o.validate === "function" && !o.validate(text)) {
            failReason = "INVALID_PAYLOAD";
            failHardBan = false;
            lastErr = new Error("INVALID_PAYLOAD");
            if (attempt >= maxAttempts) {
              recordFinalFail();
              throw lastErr;
            }
            await sleep(350, o.signal);
            continue;
          }
          this.markOk(cKey, o.sourceId, lat, host);
          return text;
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          const bCode = err && (err.code || err.__bridgeCode);
          const bCodeStr = bCode ? String(bCode) : "";
          if (bCodeStr && (DETERMINISTIC_BRIDGE_CODES.has(bCodeStr) || bCodeStr === "HTTP_CANCELLED" || bCodeStr === "NETWORK_OFFLINE" || bCodeStr === "BRIDGE_RESET" || bCodeStr === "REDIRECT_BLOCKED")) {
            throw err;
          }
          if (!err || !err._skipFailMark) {
            if (!failReason) failReason = err && err.message ? err.message : "NETWORK_ERR";
            if (!err || !err._hostFailureReported) {
              try { const _eH = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub); if (_eH && typeof _eH.reportHostFailure === "function") _eH.reportHostFailure(url, failReason); } catch (_) {}
            }
          }
          lastErr = err;
          if (
            (err && err._noRetry) ||
            attempt >= maxAttempts ||
            String(err && err.message) === "HTTP_403" ||
            String(err && err.message) === "HTTP_429"
          ) {
            if (!err || !err._skipFailMark) recordFinalFail();
            throw err;
          }
          await sleep(350, o.signal);
        }
      }
      recordFinalFail();
      throw lastErr || new Error("FETCH_FAILED");
    }
  }
  /* -------------------- Symbol Helpers -------------------- */
  function parseSecid(secid) {
    let s = String(secid || "").trim();
    const _mOf = s.match(/^(?:of[._-]?(\d{6})|(\d{6})\.of)$/i); if (_mOf) { const _oc = _mOf[1] || _mOf[2]; return { market: "of", code: _oc, secid: `of.${_oc}`, region: "CN", isOtcFund: true }; }
    const cSym = extractCryptoSymbol(s);
    if (cSym) {
      return { market: "crypto", code: cSym, secid: `crypto.${cSym}`, region: "CRYPTO" };
    }
    const gAlias = GLOBAL_INDEX_ALIAS[s.toUpperCase()];
    if (gAlias) {
      return { market: gAlias.market, code: gAlias.code, secid: gAlias.secid, region: gAlias.region };
    }
    const usSuf = s.match(/^([A-Za-z][A-Za-z0-9._\-]{0,9})\.us$/i);
    if (usSuf) {
      const cleanUS = usSuf[1].toUpperCase().replace(/[_-]/g, ".");
      const m = usMarketMap.get(cleanUS) || "105";
      return { market: m, code: cleanUS, secid: `${m}.${cleanUS}`, region: "US" };
    }
    const hkPref = s.match(/^hk[._-]?(\d{1,5})$/i);
    const hkSuf = !hkPref ? s.match(/^(\d{1,5})\.hk$/i) : null;
    if (hkPref || hkSuf) {
      const hkCode = (hkPref ? hkPref[1] : hkSuf[1]).padStart(5, "0");
      return { market: "116", code: hkCode, secid: `116.${hkCode}`, region: "HK" };
    }
    const cnSuf = s.match(/^(\d{6})\.(sh|sz|bj|ss)$/i);
    if (cnSuf) {
      const ex = cnSuf[2].toLowerCase();
      const m = (ex === "sh" || ex === "ss") ? "1" : "0";
      return { market: m, code: cnSuf[1], secid: `${m}.${cnSuf[1]}`, region: "CN" };
    }
    const dot = s.indexOf(".");
    if (dot > 0 && /^\d{1,3}$/.test(s.slice(0, dot))) {
      const m = s.slice(0, dot);
      const region = (m === "105" || m === "106" || m === "107" || m === "100") ? "US" : ((m === "116" || m === "124" || m === "128") ? "HK" : "CN");
      let rawCode = s.slice(dot + 1);
      if (region === "US") rawCode = rawCode.replace(/\.us$/i, "");
      const code = region === "US"
        ? rawCode.toUpperCase().replace(/[_-]/g, ".")
        : (region === "HK" && /^\d{1,5}$/.test(rawCode) ? rawCode.padStart(5, "0") : rawCode);
      return { market: m, code, secid: `${m}.${code}`, region };
    }
    const cnPref = s.match(/^(sh|sz|bj)(\d{6})$/i);
    if (cnPref) {
      const m = cnPref[1].toLowerCase() === "sh" ? "1" : "0";
      return { market: m, code: cnPref[2], secid: `${m}.${cnPref[2]}`, region: "CN" };
    }
    const up = s.toUpperCase();
    if (/^[A-Z][A-Z0-9._\-]{0,9}$/.test(up)) {
      const cleanUS = up.replace(/[_-]/g, ".");
      const m = usMarketMap.get(cleanUS) || "105";
      return { market: m, code: cleanUS, secid: `${m}.${cleanUS}`, region: "US" };
    }
    if (/^\d{5}$/.test(s)) return { market: "116", code: s, secid: "116." + s, region: "HK" };
    if (/^(?:6\d{5}|5\d{5}|11\d{4}|900\d{3}|930\d{3})$/.test(s)) return { market: "1", code: s, secid: "1." + s, region: "CN" };
    if (/^(?:0\d{5}|3\d{5}|15\d{4}|16\d{4}|12\d{4}|180\d{3}|200\d{3}|8\d{5}|4\d{5}|92\d{4}|980\d{3})$/.test(s)) return { market: "0", code: s, secid: "0." + s, region: "CN" };
    if (/^\d{6}$/.test(s)) return { market: "1", code: s, secid: "1." + s, region: "CN" };
    return { market: "", code: s, secid: s, region: "UNKNOWN" };
  }
  // v18.5.0: Shanghai index whitelist (unambiguous SH index codes) & universal A/HK/US code normalization
  const SH_INDEX_WHITELIST = new Set(["000300", "000016", "000688", "000905", "000852"]);
  function normalizeUniversalSecid(raw, opts) {
    let s = String(raw || "").trim();
    if (!s) return "";
    const allowShIndexWhitelist = !(opts && opts.shIndexWhitelist === false);
    if (allowShIndexWhitelist && /^000(?:300|016|688|905|852)$/.test(s)) {
      return `1.${s}`;
    }
    const usPref = s.match(/^us[._-]([A-Za-z][A-Za-z0-9._\-]{0,9})$/i);
    if (usPref) {
      const cleanUS = usPref[1].toUpperCase().replace(/[_-]/g, ".");
      const m = usMarketMap.get(cleanUS) || "105";
      return `${m}.${cleanUS}`;
    }
    const p = parseSecid(s);
    return p.region !== "UNKNOWN" ? p.secid : "";
  }
  function isFractionalShareRegion(secidOrParsed) {
    let r = "";
    let p = null;
    if (secidOrParsed && typeof secidOrParsed === "object") {
      p = secidOrParsed;
      r = String(secidOrParsed.region || "").toUpperCase();
    } else {
      const raw = String(secidOrParsed || "").trim();
      const up = raw.toUpperCase();
      if (up === "OF") return true;
      if (up === "CRYPTO" || up === "US" || up === "CN" || up === "HK" || up === "UNKNOWN") {
        r = up;
      } else {
        p = parseSecid(raw);
        r = String(p.region || "").toUpperCase();
      }
    }
    return r === "CRYPTO" || r === "US" || Boolean(p && (Boolean(p.isOtcFund) || p.market === "of"));
  }
  function roundSharesForSecid(shares, secidOrParsed) {
    const raw = Number(shares || 0);
    if (!Number.isFinite(raw)) return 0;
    return isFractionalShareRegion(secidOrParsed) ? (Math.round(raw * 1e6) / 1e6) : Math.round(raw);
  }
  function toEastmoneySecid(secid, overrideMarket) {
    const p = parseSecid(secid);
    if (p.secid === "100.NDX" || p.secid === "105.NDX") return "100.IXIC";
    if (p.region === "US") {
      const m = overrideMarket || usMarketMap.get(p.code.toUpperCase()) || p.market;
      return `${m}.${p.code.toUpperCase().replace(/[.-]/g, "_")}`;
    }
    return p.secid;
  }
  function isRealStockName(name, code) {
    if (name == null) return false;
    const s = String(name).trim();
    if (!s || s === "-" || s === "--" || s === "N/A" || s === "null" || s === "undefined") return false;
    if (s.includes("\uFFFD")) return false;
    const c = String(code || "").trim().toUpperCase();
    const sU = s.toUpperCase();
    if (c && (sU === c || sU === c.replace(/^0+/, ""))) return false;
    if (/^\d{1,3}\.[A-Z0-9._-]+$/i.test(s)) return false;
    return true;
  }
  function inferMeta(secid, hintOrName) {
    const p = parseSecid(secid);
    const hint = (hintOrName && typeof hintOrName === "object") ? hintOrName : { name: hintOrName };
    const ovIdx = OVERVIEW_INDICES.find((x) => x.secid === p.secid);
    const known = ovIdx || BUILTIN_STOCKS.find((x) => x.secid === p.secid) || BUILTIN_STOCKS.find((x) => x.code.toUpperCase() === p.code.toUpperCase() && parseSecid(x.secid).region === p.region);
    if (p.market === "of") return { secid: p.secid, code: p.code, name: (hint && hint.name) || `场外基金 ${p.code}`, market: "of", region: "CN", asset_type: "otc_fund", type_label: "场外基金", market_label: "A股基金", currency: "CNY", decimals: 4, is_otc_fund: true };
    let marketLabel = p.region === "CRYPTO" ? "加密" : (p.region === "US" ? "美股" : (p.region === "HK" ? "港股" : (p.market === "1" ? "沪市" : "深市")));
    let typeLabel = p.region === "CRYPTO" ? "加密货币" : (p.region === "US" ? "美股" : (p.region === "HK" ? "港股" : "主板"));
    let assetType = p.region === "CRYPTO" ? "crypto" : (p.region === "US" ? "us" : (p.region === "HK" ? "hk" : "stock"));
    if (ovIdx && ovIdx.asset_type === "index") {
      typeLabel = ovIdx.type_label || "指数";
      assetType = "index";
    } else if (p.region === "CN") {
      if ((p.market === "1" && /^(?:000|930|980)\d{3}$/.test(p.code)) || (p.market === "0" && /^(?:399|899|980)\d{3}$/.test(p.code))) {
        typeLabel = "指数";
        assetType = "index";
      } else if (/^(8|4|92)/.test(p.code)) {
        marketLabel = "北交所";
        typeLabel = "北交所";
      } else if (p.code.startsWith("688") || p.code.startsWith("689")) {
        typeLabel = "科创板";
      } else if (p.code.startsWith("300") || p.code.startsWith("301") || p.code.startsWith("302")) {
        typeLabel = "创业板";
      } else if (/^(?:508|180)\d{3}$/.test(p.code)) {
        typeLabel = "REITs";
        assetType = "fund";
      } else if (/^(?:51|52|53|56|58|15)/.test(p.code)) {
        typeLabel = "ETF";
        assetType = "fund";
      } else if (p.code.startsWith("50") || p.code.startsWith("16")) {
        typeLabel = "LOF";
        assetType = "fund";
      } else if (/^(?:11|12)\d{4}$/.test(p.code)) {
        typeLabel = "可转债";
        assetType = "bond";
      } else if (/^(?:200|900)\d{3}$/.test(p.code)) {
        typeLabel = "B股";
        assetType = "stock";
      }
    }
    return {
      secid: p.secid,
      code: p.code,
      name: (isRealStockName(hint.name, p.code) ? String(hint.name).trim() : (known ? known.name : p.code)),
      market_label: hint.market_label || (known && known.market_label ? known.market_label : marketLabel),
      type_label: hint.type_label || (known && known.type_label ? known.type_label : typeLabel),
      asset_type: hint.asset_type || (known && known.asset_type ? known.asset_type : assetType),
      sector: hint.sector || (known && known.sector ? known.sector : (assetType === "index" ? "大盘指数" : marketLabel)),
      region: p.region,
      _known: !!known,
    };
  }
  function isIndexSecid(secid, meta) {
    const p = parseSecid(secid);
    if (p.market === "124" || p.market === "100") return true;
    if (OVERVIEW_INDICES.some((o) => o.secid === p.secid && o.asset_type === "index")) return true;
    if (meta && meta.asset_type === "index") return true;
    if (p.region === "CN" && ((p.market === "1" && /^(?:000|930)\d{3}$/.test(p.code)) || (p.market === "0" && /^(?:399|899|980)\d{3}$/.test(p.code)))) return true;
    return false;
  }
  function toTencentSym(secid) {
    const _ga = GLOBAL_INDEX_ALIAS[String(secid || "").trim().toUpperCase()];
    if (_ga && _ga.tx) return _ga.tx;
    const p = parseSecid(secid);
    if (p.region === "US") return `us${p.code.toUpperCase().replace(/[_-]/g, ".")}`;
    if (p.region === "HK") return /^\d+$/.test(p.code) ? `hk${p.code.padStart(5, "0")}` : `hk${p.code.toUpperCase()}`;
    if (/^(8|4|92)/.test(p.code)) return `bj${p.code}`;
    return `${p.market === "1" ? "sh" : "sz"}${p.code}`;
  }
  function toYahooSym(secid) {
    const _ga = GLOBAL_INDEX_ALIAS[String(secid || "").trim().toUpperCase()];
    if (_ga && _ga.yh) return _ga.yh;
    const p = parseSecid(secid);
    if (p.region === "US") return p.code.toUpperCase().replace(/[._]/g, "-");
    if (p.region === "HK") return /^\d+$/.test(p.code) ? `${p.code.replace(/^0+/, "").padStart(4, "0")}.HK` : `${p.code.toUpperCase()}.HK`;
    if (/^(8|4|92)/.test(p.code)) return null;
    return `${p.code}.${p.market === "1" ? "SS" : "SZ"}`;
  }
  function toStooqSym(secid) {
    const p = parseSecid(secid);
    if (p.region === "US") return `${p.code.toLowerCase().replace(/[._]/g, "-")}.us`;
    if (p.region === "HK") return `${p.code.replace(/^0+/, "")}.hk`;
    return null;
  }
  /* -------------------- 5 Market Data Sources -------------------- */

  // =========================================================================
  // v25.3.1: Persistent Cross-Platform Pool Cache (v25_pool_cache_v1) + IDB K-line Store
  // =========================================================================
  const V25_POOL_CACHE_KEY = "hz_v25_pool_cache_v1";
  const V25_L1_TTL_DAYS = 7;

  function _v25ComputeBoardCounts(stocks) {
    const bc = { main: 0, chinext: 0, star: 0 };
    if (!Array.isArray(stocks)) return bc;
    for (const it of stocks) {
      if (!it || typeof it !== "object") continue;
      const c6 = String(it.code || "").replace(/^[01]\./, "").trim().padStart(6, "0");
      if (/^(300|301)\d{3}$/.test(c6)) bc.chinext++;
      else if (/^(688|689)\d{3}$/.test(c6)) bc.star++;
      else if (/^\d{6}$/.test(c6)) bc.main++;
    }
    return bc;
  }

  const V25_CN_HOLIDAYS = new Set([
    // 2025
    "2025-01-01",
    "2025-01-28","2025-01-29","2025-01-30","2025-01-31","2025-02-03","2025-02-04",
    "2025-04-04","2025-05-01","2025-05-02","2025-05-05","2025-06-02",
    "2025-10-01","2025-10-02","2025-10-03","2025-10-06","2025-10-07","2025-10-08",
    // 2026
    "2026-01-01","2026-01-02",
    "2026-02-16","2026-02-17","2026-02-18","2026-02-19","2026-02-20","2026-02-23",
    "2026-04-06","2026-05-01","2026-05-04","2026-05-05","2026-06-19",
    "2026-09-25","2026-10-01","2026-10-02","2026-10-05","2026-10-06","2026-10-07",
    // 2027
    "2027-01-01",
    "2027-02-05","2027-02-08","2027-02-09","2027-02-10","2027-02-11","2027-02-12",
    "2027-04-05","2027-05-03","2027-05-04","2027-05-05","2027-06-09",
    "2027-09-15","2027-10-01","2027-10-04","2027-10-05","2027-10-06","2027-10-07",
  ]);

  function _v25CnNowInfo(nowMsOpt) {
    const baseMs = Number.isFinite(Number(nowMsOpt)) ? Number(nowMsOpt) : Date.now();
    const bj = new Date(baseMs + 8 * 3600000);
    const fmtUtcDate = (dtObj) => `${dtObj.getUTCFullYear()}-${String(dtObj.getUTCMonth() + 1).padStart(2, "0")}-${String(dtObj.getUTCDate()).padStart(2, "0")}`;
    const todayStr = fmtUtcDate(bj);
    const dow = bj.getUTCDay(); // 0=Sun..6=Sat
    const hhmm = bj.getUTCHours() * 100 + bj.getUTCMinutes();
    const isWkday = dow >= 1 && dow <= 5 && !V25_CN_HOLIDAYS.has(todayStr);
    const isLiveSess = isWkday && hhmm >= 915 && hhmm <= 1505;
    let td = new Date(bj.getTime());
    if (dow === 6) td = new Date(td.getTime() - 1 * 86400000);
    else if (dow === 0) td = new Date(td.getTime() - 2 * 86400000);
    else if (hhmm < 925) td = new Date(td.getTime() - 1 * 86400000);
    for (let _g = 0; _g < 20; _g++) {
      const _tdDow = td.getUTCDay();
      const _tdStr = fmtUtcDate(td);
      if (_tdDow === 0 || _tdDow === 6 || V25_CN_HOLIDAYS.has(_tdStr)) {
        td = new Date(td.getTime() - 86400000);
      } else {
        break;
      }
    }
    let targetTradeDate = fmtUtcDate(td);
    // [DO_NOT_DELETE] 动态非交易日锚点：读取由 1.000300（沪深300）收盘后写入的真实交易日，消除硬编码节假日表过期风险
    // [TROUBLESHOOTING] 若法定节假日仍触发全量拉取，核查 localStorage["hz_v25_dyn_non_trade_day"] 是否落盘
    // Phase 2: Dynamic index-anchored holiday detection (active on weekends, pre-market & multi-day holiday rollbacks)
    try {
      if (typeof localStorage !== "undefined") {
        const dynRaw = localStorage.getItem("hz_v25_dyn_non_trade_day");
        if (dynRaw) {
          const dyn = JSON.parse(dynRaw);
          const dynAnchor = String((dyn && (dyn.lastTradeDate || dyn.anchor)) || "").slice(0, 10);
          const dynDate = String((dyn && dyn.date) || "").slice(0, 10);
          if (dynAnchor && dynDate && dynDate >= targetTradeDate && dynAnchor < targetTradeDate) {
            targetTradeDate = dynAnchor;
          }
        }
      }
    } catch (_) {}
    return { todayStr, targetTradeDate, lastTradeDate: targetTradeDate, isWkday, isLiveSess, hhmm };
  }

  // [DO_NOT_DELETE] 1.000300（沪深300）收盘后动态节假日锚点回写：工作日 15:05 后最新 bar 仍旧于今日即判定非交易日
  // [CONTRACT] 通过 _v25SafeLocalStorageSet 写入 hz_v25_dyn_non_trade_day 供全局日历读取
  function _v25RecordDynHolidayAnchor(secid, bars, _cnInfo) {
    if (secid !== "1.000300" || !Array.isArray(bars) || !bars.length) return;
    try {
      const _ci = _cnInfo || _v25CnNowInfo();
      const _ld = String((bars[bars.length - 1] || {}).date || "").slice(0, 10);
      if (_ld && _ci.isWkday && _ci.hhmm >= 1505 && _ld < _ci.todayStr) {
        _v25SafeLocalStorageSet("hz_v25_dyn_non_trade_day", JSON.stringify({ date: _ci.todayStr, anchor: _ld, lastTradeDate: _ld }));
      }
    } catch (_) {}
  }

  const _v25DiagRing = [];
  const _v25DiagLastMs = new Map();
  const _v25ExDivAlerts = new Map();
  // [DO_NOT_DELETE] 60 秒节流诊断记录器（上限 80 条），防止高频网络/存储异常刷爆内存与日志环
  // [TROUBLESHOOTING] 排查静默失败时可读取 _v25DiagRing，注意同一 tag 在 60s 内仅保留首条
  function _v25DiagRecord(tag, err) {
    try {
      const now = Date.now();
      if ((now - (_v25DiagLastMs.get(tag) || 0)) < 60000) return;
      _v25DiagLastMs.set(tag, now);
      _v25DiagRing.push({ ts: new Date(now).toISOString(), tag: String(tag), err: String((err && err.message) || err || "").slice(0, 180) });
      if (_v25DiagRing.length > 80) _v25DiagRing.splice(0, _v25DiagRing.length - 80);
    } catch (_) {}
  }
  function _v25RecordExDivAlert(secid, refDate) {
    const k = String(secid || "");
    if (!k) return;
    _v25ExDivAlerts.set(k, {
      secid: k,
      code: k.includes(".") ? k.split(".").pop() : k,
      detected_at: new Date().toISOString(),
      ref_date: String(refDate || "").slice(0, 10),
      hint: "检测到前复权除权除息变动，若当前持有该股请核对成本价与持股数",
    });
    if (_v25ExDivAlerts.size > 50) _v25ExDivAlerts.delete(_v25ExDivAlerts.keys().next().value);
  }

  const HaoziPoolKlineIDB = (() => {
    const DB_NAME = "hz_v25_pool_kline_db";
    const STORE = "klines";
    const MEM_FALLBACK_MAX = 200;
    const memFallback = new Map();
    let dbProm = null;
    let _idbWriteGen = 0;
    let _idbLatestCache = { gen: -1, val: "" };
    let _idbSummaryCache = { gen: -1, count: 0, latest: "", totalBars: 0, symbolsHash: "" };
    const _SHA256_K = [
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
    ];
    function _sha256Hex16(asciiStr) {
      if (!asciiStr) return "";
      const n = asciiStr.length;
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = asciiStr.charCodeAt(i) & 0xff;
      const bitLen = n * 8;
      const paddedLen = (((n + 9 + 63) >> 6) << 6);
      const buf = new Uint8Array(paddedLen);
      buf.set(bytes);
      buf[n] = 0x80;
      const dv = new DataView(buf.buffer);
      dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
      dv.setUint32(paddedLen - 4, bitLen >>> 0, false);
      let h0=0x6a09e667, h1=0xbb67ae85, h2=0x3c6ef372, h3=0xa54ff53a, h4=0x510e527f, h5=0x9b05688c, h6=0x1f83d9ab, h7=0x5be0cd19;
      const w = new Int32Array(64);
      for (let off = 0; off < paddedLen; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4, false);
        for (let i = 16; i < 64; i++) {
          const s0 = ((w[i-15]>>>7)|(w[i-15]<<25)) ^ ((w[i-15]>>>18)|(w[i-15]<<14)) ^ (w[i-15]>>>3);
          const s1 = ((w[i-2]>>>17)|(w[i-2]<<15)) ^ ((w[i-2]>>>19)|(w[i-2]<<13)) ^ (w[i-2]>>>10);
          w[i] = (w[i-16] + s0 + w[i-7] + s1) | 0;
        }
        let a=h0, b=h1, c=h2, d=h3, e=h4, f=h5, g=h6, h=h7;
        for (let i = 0; i < 64; i++) {
          const S1 = ((e>>>6)|(e<<26)) ^ ((e>>>11)|(e<<21)) ^ ((e>>>25)|(e<<7));
          const ch = (e & f) ^ ((~e) & g);
          const t1 = (h + S1 + ch + _SHA256_K[i] + w[i]) | 0;
          const S0 = ((a>>>2)|(a<<30)) ^ ((a>>>13)|(a<<19)) ^ ((a>>>22)|(a<<10));
          const maj = (a & b) ^ (a & c) ^ (b & c);
          const t2 = (S0 + maj) | 0;
          h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
        }
        h0=(h0+a)|0; h1=(h1+b)|0; h2=(h2+c)|0; h3=(h3+d)|0;
        h4=(h4+e)|0; h5=(h5+f)|0; h6=(h6+g)|0; h7=(h7+h)|0;
      }
      const hex = (x) => ((x >>> 0).toString(16)).padStart(8, "0");
      return hex(h0) + hex(h1);
    }
    function memSetBounded(key, val) {
      if (memFallback.has(key)) memFallback.delete(key);
      memFallback.set(key, val);
      while (memFallback.size > MEM_FALLBACK_MAX) {
        const oldest = memFallback.keys().next().value;
        if (oldest === undefined) break;
        memFallback.delete(oldest);
      }
    }
    function isIdbInvalidState(err) {
      if (!err) return false;
      const name = String(err.name || "");
      const msg = String(err.message || "");
      return name === "InvalidStateError" || /InvalidStateError|closing|closed/i.test(msg);
    }
    function openDb() {
      if (typeof indexedDB === "undefined") return Promise.resolve(null);
      if (dbProm) return dbProm;
      dbProm = new Promise((resolve) => {
        try {
          const req = indexedDB.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
          };
          req.onsuccess = () => {
            const db = req.result;
            if (db) {
              db.onclose = () => { dbProm = null; };
              db.onversionchange = () => {
                try { if (typeof db.close === "function") db.close(); } catch (_) {}
                dbProm = null;
              };
            }
            resolve(db);
          };
          req.onerror = () => { dbProm = null; resolve(null); };
          req.onblocked = () => { dbProm = null; resolve(null); };
        } catch (_) { dbProm = null; resolve(null); }
      });
      return dbProm;
    }
    async function runWithRetry(opFn, onNoDb) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const db = await openDb();
        if (!db) return onNoDb();
        try {
          return await opFn(db);
        } catch (err) {
          if (isIdbInvalidState(err)) {
            dbProm = null;
            if (attempt === 0) continue;
          }
          return onNoDb();
        }
      }
      return onNoDb();
    }
    return {
      async get(key) {
        if (memFallback.has(key)) return memFallback.get(key);
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readonly");
            const r = tx.objectStore(STORE).get(key);
            r.onsuccess = () => {
              const val = r.result || null;
              if (val) memSetBounded(key, val);
              resolve(val);
            };
            r.onerror = () => reject(r.error || tx.error || new Error("IDB_GET_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => null);
      },
      async getMany(keys) {
        const out = new Map();
        if (!Array.isArray(keys) || !keys.length) return out;
        const missing = [];
        for (const k of keys) {
          if (memFallback.has(k)) out.set(k, memFallback.get(k));
          else missing.push(k);
        }
        if (!missing.length) return out;
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readonly");
            const store = tx.objectStore(STORE);
            for (const k of missing) {
              const r = store.get(k);
              r.onsuccess = () => {
                const val = r.result || null;
                if (val) {
                  out.set(k, val);
                  if (memFallback.size < MEM_FALLBACK_MAX) memSetBounded(k, val);
                }
              };
            }
            tx.oncomplete = () => resolve(out);
            tx.onerror = () => reject(tx.error || new Error("IDB_GETMANY_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => out);
      },
      getWriteGen() { return _idbWriteGen; },
      async put(key, val) {
        _idbWriteGen += 1;
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readwrite");
            tx.objectStore(STORE).put(val, key);
            tx.oncomplete = () => {
              memSetBounded(key, val);
              if (!String(key || "").startsWith("__meta_") && _idbLatestCache.gen >= 0) {
                const bs = val && Array.isArray(val.bars) ? val.bars : null;
                if (bs && bs.length) {
                  const d = String((bs[bs.length - 1] || {}).date || "").slice(0, 10);
                  if (d > _idbLatestCache.val) _idbLatestCache.val = d;
                }
                _idbLatestCache.gen = _idbWriteGen;
              }
              resolve(true);
            };
            tx.onerror = () => reject(tx.error || new Error("IDB_PUT_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => {
          memSetBounded(key, val);
          return false;
        });
      },
      async pruneExpired(protectedSet, maxAgeDays = 14, maxEntries = 600) {
        const prot = protectedSet instanceof Set ? protectedSet : new Set(Array.isArray(protectedSet) ? protectedSet : []);
        const cutoffMs = Date.now() - Math.max(3, Number(maxAgeDays) || 14) * 86400000;
        const cap = Math.max(100, Number(maxEntries) || 600);
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readwrite");
            const store = tx.objectStore(STORE);
            const entries = [];
            let removed = 0;
            const req = store.openCursor();
            req.onsuccess = (ev) => {
              const cur = ev.target.result;
              if (cur) {
                const k = String(cur.key || "");
                const v = cur.value || {};
                if (!k.startsWith("__meta_")) {
                  const ts = Number(v.updated_ts || v.ts || 0);
                  const isProt = prot.has(k) || k === "1.000300" || k === "0.399006" || k === "1.000001" || k === "1.000688";
                  const isStaleUnadjEtf = v.adjusted === false && /^([01])\.(5[012368]|1[568])/.test(k);
                  if ((!isProt && ts > 0 && ts < cutoffMs) || isStaleUnadjEtf) {
                    cur.delete();
                    memFallback.delete(k);
                    removed++;
                  } else {
                    entries.push({ key: k, ts: ts || 0, isProt });
                  }
                }
                cur.continue();
              } else {
                if (entries.length > cap) {
                  const evictable = entries.filter((x) => !x.isProt).sort((a, b) => a.ts - b.ts);
                  const needDrop = entries.length - cap;
                  for (let i = 0; i < Math.min(needDrop, evictable.length); i++) {
                    store.delete(evictable[i].key);
                    memFallback.delete(evictable[i].key);
                    removed++;
                  }
                }
              }
            };
            tx.oncomplete = () => { if (removed > 0) _idbWriteGen += 1; resolve({ ok: true, removed }); };
            tx.onerror = () => reject(tx.error || new Error("IDB_PRUNE_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => ({ ok: false, removed: 0 }));
      },
      async count() {
        const memCount = () => Array.from(memFallback.keys()).filter((k) => !String(k).startsWith("__meta_")).length;
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readonly");
            const store = tx.objectStore(STORE);
            const rCnt = store.count();
            const rMeta = (typeof store.getKey === "function")
              ? store.getKey("__meta_l1_universe__")
              : store.get("__meta_l1_universe__");
            let total = 0;
            let hasMeta = false;
            rCnt.onsuccess = () => { total = Number(rCnt.result || 0); };
            rMeta.onsuccess = () => { hasMeta = rMeta.result !== undefined && rMeta.result !== null; };
            tx.oncomplete = () => {
              const metaBias = hasMeta ? 1 : 0;
              resolve(Math.max(0, total - metaBias));
            };
            tx.onerror = () => reject(tx.error || new Error("IDB_COUNT_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), memCount);
      },
      async getAll() {
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          const out = new Map();
          try {
            const tx = db.transaction(STORE, "readonly");
            const store = tx.objectStore(STORE);
            if (typeof store.getAll === "function" && typeof store.getAllKeys === "function") {
              const rK = store.getAllKeys();
              const rV = store.getAll();
              tx.oncomplete = () => {
                const ks = rK.result || [], vs = rV.result || [];
                for (let i = 0; i < ks.length; i++) {
                  const sk = String(ks[i] || "");
                  if (sk && vs[i] && !sk.startsWith("__meta_") && !out.has(sk)) { out.set(sk, vs[i]); }
                }
                resolve(out);
              };
              tx.onerror = () => reject(tx.error || new Error("IDB_GETALL_ERR"));
              tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
            } else {
              const cur = store.openCursor();
              cur.onsuccess = (ev) => {
                const c = ev.target && ev.target.result;
                if (c) { const sk = String(c.key || ""); if (sk && !sk.startsWith("__meta_") && !out.has(sk)) { out.set(sk, c.value); } c.continue(); }
                else resolve(out);
              };
              cur.onerror = () => reject(cur.error || tx.error || new Error("IDB_CURSOR_ERR"));
              tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
            }
          } catch (e) { reject(e); }
        }), () => {
          const out = new Map();
          for (const [mk, mv] of memFallback.entries()) { if (!String(mk).startsWith("__meta_")) out.set(mk, mv); }
          return out;
        });
      },
      async putBatch(entries) {
        if (!Array.isArray(entries) || !entries.length) return 0;
        _idbWriteGen += 1;
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readwrite");
            const store = tx.objectStore(STORE);
            for (const [k, v] of entries) store.put(v, k);
            tx.oncomplete = () => {
              for (const [k, v] of entries) {
                if (memFallback.has(k) || memFallback.size < MEM_FALLBACK_MAX) memSetBounded(k, v);
                if (!String(k || "").startsWith("__meta_") && _idbLatestCache.gen >= 0) {
                  const bs = v && Array.isArray(v.bars) ? v.bars : null;
                  if (bs && bs.length) {
                    const d = String((bs[bs.length - 1] || {}).date || "").slice(0, 10);
                    if (d > _idbLatestCache.val) _idbLatestCache.val = d;
                  }
                }
              }
              if (_idbLatestCache.gen >= 0) _idbLatestCache.gen = _idbWriteGen;
              resolve(entries.length);
            };
            tx.onerror = () => reject(tx.error || new Error("IDB_PUTBATCH_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => {
          for (const [k, v] of entries) memSetBounded(k, v);
          return 0;
        });
      },
      async latestDate() {
        if (_idbLatestCache.gen === _idbWriteGen && _idbLatestCache.val) {
          return _idbLatestCache.val;
        }
        const check = (v, curBest) => {
          const bs = v && Array.isArray(v.bars) ? v.bars : null;
          if (bs && bs.length) {
            const d = String((bs[bs.length - 1] || {}).date || "").slice(0, 10);
            if (d > curBest) return d;
          }
          return curBest;
        };
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          let best = "";
          try {
            const tx = db.transaction(STORE, "readonly");
            const cur = tx.objectStore(STORE).openCursor();
            cur.onsuccess = (ev) => {
              const c = ev.target && ev.target.result;
              if (c) {
                if (!String(c.key || "").startsWith("__meta_")) best = check(c.value, best);
                c.continue();
              } else {
                _idbLatestCache = { gen: _idbWriteGen, val: best };
                resolve(best);
              }
            };
            cur.onerror = () => reject(cur.error || tx.error || new Error("IDB_LATEST_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => {
          let best = "";
          for (const [mk, v] of memFallback.entries()) {
            if (!String(mk).startsWith("__meta_")) best = check(v, best);
          }
          return best;
        });
      },
      async deleteKeys(keys) {
        if (!Array.isArray(keys) || !keys.length) return 0;
        _idbWriteGen += 1;
        _idbLatestCache = { gen: -1, val: "" };
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readwrite");
            const store = tx.objectStore(STORE);
            for (const k of keys) store.delete(k);
            tx.oncomplete = () => {
              for (const k of keys) memFallback.delete(k);
              resolve(keys.length);
            };
            tx.onerror = () => reject(tx.error || new Error("IDB_DEL_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => {
          for (const k of keys) memFallback.delete(k);
          return 0;
        });
      },
      async summary() {
        if (_idbSummaryCache.gen === _idbWriteGen && _idbSummaryCache.gen >= 0) {
          return { count: _idbSummaryCache.count, latest: _idbSummaryCache.latest, totalBars: _idbSummaryCache.totalBars, symbolsHash: _idbSummaryCache.symbolsHash };
        }
        const buildFromEntries = (entries) => {
          let cnt = 0, latest = "", totalBars = 0;
          const codeSet = new Set();
          for (const [rawK, v] of entries) {
            const ks = String(rawK || "").trim();
            if (!ks || ks.startsWith("__meta_")) continue;
            const isIdx = ks.startsWith("idx_") || isIndexSecid(ks);
            if (!isIdx) cnt += 1;
            const bs = v && Array.isArray(v.bars) ? v.bars : null;
            if (bs && bs.length) {
              totalBars += bs.length;
              if (!isIdx) {
                const d = String((bs[bs.length - 1] || {}).date || "").slice(0, 10);
                if (d > latest) latest = d;
              }
            }
            if (!isIdx) {
              const c6 = (ks.includes(".") ? ks.split(".").pop() : ks).trim().padStart(6, "0");
              if (/^\d{6}$/.test(c6)) codeSet.add(c6);
            }
          }
          const sorted = Array.from(codeSet).sort();
          const symHash = sorted.length ? _sha256Hex16(sorted.join(",")) : "";
          _idbSummaryCache = { gen: _idbWriteGen, count: cnt, latest, totalBars, symbolsHash: symHash };
          if (_idbLatestCache.gen !== _idbWriteGen) _idbLatestCache = { gen: _idbWriteGen, val: latest };
          return { count: cnt, latest, totalBars, symbolsHash: symHash };
        };
        return await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readonly");
            const store = tx.objectStore(STORE);
            if (typeof store.getAllKeys === "function" && typeof store.getAll === "function") {
              let keysRes = null, valsRes = null;
              const rk = store.getAllKeys();
              const rv = store.getAll();
              rk.onsuccess = () => { keysRes = rk.result || []; };
              rv.onsuccess = () => { valsRes = rv.result || []; };
              rk.onerror = () => reject(rk.error || tx.error || new Error("IDB_SUM_KEYS_ERR"));
              rv.onerror = () => reject(rv.error || tx.error || new Error("IDB_SUM_VALS_ERR"));
              tx.oncomplete = () => {
                const pairs = [];
                const len = Math.min((keysRes || []).length, (valsRes || []).length);
                for (let i = 0; i < len; i++) pairs.push([keysRes[i], valsRes[i]]);
                resolve(buildFromEntries(pairs));
              };
              tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
            } else {
              const pairs = [];
              const cur = store.openCursor();
              cur.onsuccess = (ev) => {
                const c = ev.target && ev.target.result;
                if (c) { pairs.push([c.key, c.value]); c.continue(); }
                else resolve(buildFromEntries(pairs));
              };
              cur.onerror = () => reject(cur.error || tx.error || new Error("IDB_SUM_CUR_ERR"));
              tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
            }
          } catch (e) { reject(e); }
        }), () => buildFromEntries(Array.from(memFallback.entries())));
      },
      hashCodes(codes) {
        if (!Array.isArray(codes) || !codes.length) return "";
        const set = new Set();
        for (const c of codes) {
          const cs = String(c || "").split(".").pop().trim().padStart(6, "0");
          if (/^\d{6}$/.test(cs)) set.add(cs);
        }
        const sorted = Array.from(set).sort();
        return sorted.length ? _sha256Hex16(sorted.join(",")) : "";
      },
      async clear() {
        _idbWriteGen += 1;
        _idbLatestCache = { gen: -1, val: "" };
        _idbSummaryCache = { gen: -1, count: 0, latest: "", totalBars: 0, symbolsHash: "" };
        memFallback.clear();
        await runWithRetry((db) => new Promise((resolve, reject) => {
          try {
            const tx = db.transaction(STORE, "readwrite");
            tx.objectStore(STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error("IDB_CLEAR_ERR"));
            tx.onabort = () => reject(tx.error || new Error("IDB_TX_ABORT"));
          } catch (e) { reject(e); }
        }), () => undefined);
      },
      _resetForTest() { dbProm = null; _idbLatestCache = { gen: -1, val: "" }; _idbSummaryCache = { gen: -1, count: 0, latest: "", totalBars: 0, symbolsHash: "" }; memFallback.clear(); },
    };
  })();

  // [DO_NOT_DELETE] L1 股票池隔离键：全量股票池元数据必须存入 IndexedDB，严禁写回 5MB localStorage
  // [CONTRACT] 与 V25_POOL_CACHE_KEY 配合完成旧缓存迁移与清理，确保账本/设置永不被池缓存挤爆
  const V25_IDB_L1_META_KEY = "__meta_l1_universe__";
  let _v25PoolDocMem = null;

  // P0-3 FIX: Evict expendable caches from 5MB localStorage whenever critical ledger/journal writes hit QuotaExceededError
  // [DO_NOT_DELETE] localStorage 5MB QuotaExceededError 自愈写入口：写入溢出时优先驱逐可重建缓存并重试
  // [TROUBLESHOOTING] 若仍返回 false，说明存在未列入 disposable 的大体积 key 占用配额
  function _v25SafeLocalStorageSet(key, val) {
    if (typeof localStorage === "undefined") return false;
    try {
      localStorage.setItem(key, val);
      return true;
    } catch (e) {
      try {
        const disposable = [V25_POOL_CACHE_KEY, "hz_v25_lkg_universe_v1", "hz_ios_proven_pool_v4_win55", "hz_otc_fund_dir_v1"];
        for (const dk of disposable) {
          if (dk !== key) try { localStorage.removeItem(dk); } catch (_) {}
        }
        for (const k of Object.keys(localStorage)) {
          if (k !== key && (k.startsWith("hz_v15_ios_today_cache_") || k === "hz_v15_ios_portfolio_cache")) {
            try { localStorage.removeItem(k); } catch (_) {}
          }
        }
        localStorage.setItem(key, val);
        return true;
      } catch (_) { return false; }
    }
  }

  // Hydrate L1 universe from IndexedDB on boot and migrate legacy localStorage copy out of 5MB quota
  (function _v25HydratePoolDocFromIDB() {
    try {
      if (typeof localStorage !== "undefined") {
        const legacyRaw = localStorage.getItem(V25_POOL_CACHE_KEY);
        if (legacyRaw) {
          const parsed = JSON.parse(legacyRaw);
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.stocks)) {
            _v25PoolDocMem = parsed;
            HaoziPoolKlineIDB.put(V25_IDB_L1_META_KEY, parsed).then(() => {
              try { localStorage.removeItem(V25_POOL_CACHE_KEY); } catch (_) {}
              try { localStorage.removeItem("hz_v25_lkg_universe_v1"); } catch (_) {}
            }).catch(() => {});
            return;
          }
        }
      }
    } catch (_) {}
    HaoziPoolKlineIDB.get(V25_IDB_L1_META_KEY).then((doc) => {
      if (doc && typeof doc === "object" && Array.isArray(doc.stocks)) _v25PoolDocMem = doc;
    }).catch(() => {});
  })();

  function _v25ReadPoolCacheDoc() {
    if (_v25PoolDocMem && Array.isArray(_v25PoolDocMem.stocks)) return _v25PoolDocMem;
    try {
      if (typeof localStorage === "undefined") return null;
      const raw = localStorage.getItem(V25_POOL_CACHE_KEY);
      if (!raw) return null;
      const doc = JSON.parse(raw);
      if (doc && typeof doc === "object" && Array.isArray(doc.stocks)) {
        _v25PoolDocMem = doc;
        return doc;
      }
      return null;
    } catch (_) { return null; }
  }

  function _v25WritePoolCacheDoc(doc) {
    if (!doc || typeof doc !== "object") return;
    _v25PoolDocMem = doc;
    // Persist L1 universe in IndexedDB (hundreds of MB quota), keeping 5MB localStorage free for user ledger!
    HaoziPoolKlineIDB.put(V25_IDB_L1_META_KEY, doc).then((ok) => {
      if (ok) {
        try { if (typeof localStorage !== "undefined") localStorage.removeItem(V25_POOL_CACHE_KEY); } catch (_) {}
      } else {
        _v25SafeLocalStorageSet(V25_POOL_CACHE_KEY, JSON.stringify(doc));
      }
    }).catch(() => {
      _v25SafeLocalStorageSet(V25_POOL_CACHE_KEY, JSON.stringify(doc));
    });
  }


  class MarketDataService {
    constructor(guard) {
      this.guard = guard;
      this.activeSource = "tencent";
      this.klineCache = new Map(); // normalized secid -> { ts, bars, source } (LRU max 120)
      this.quoteCache = new Map(); // normalized secid -> { ts, quote } (LRU max 300, TTL 8s)
      this.inflightKline = new Map();
      this.inflightQuotes = new Map();
      this._klineGen = new Map();
      this._cacheEpoch = 1;
      this.klineRequests = 0;
      this.klineCacheHits = 0;
    }
    _lruSet(map, key, val, maxSize) {
      if (map.has(key)) map.delete(key);
      else if (map.size >= maxSize) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      map.set(key, val);
    }
    // 1. Tencent K-line (3 distinct mirrors + US exchange suffix probing + Array/null guards)
    async fetchKlineTencent(secid, signal, limitBars = 0) {
      const p = parseSecid(secid);
      const baseSym = toTencentSym(secid);
      const endpoint = p.region === "US" ? "usfqkline" : "newfqkline";
      const _gaKl = GLOBAL_INDEX_ALIAS[String(secid || "").trim().toUpperCase()];
      const usCode = p.code.toUpperCase().replace(/[_-]/g, ".");
      const symCandidates = (_gaKl && _gaKl.tx)
        ? [_gaKl.tx]
        : (p.region === "US"
          ? Array.from(new Set([`us${usCode}`, `us${usCode}.OQ`, `us${usCode}.N`, `us${usCode}.P`, `us${usCode}.AM`]))
          : [baseSym]);
      const mirrorBases = [
        `https://web.ifzq.gtimg.cn/appstock/app/${endpoint}/get`,
        `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/${endpoint}/get`,
      ];
      let lastErr = null;
      const failDedupSet = new Set();
      for (const sym of symCandidates) {
        for (const base of mirrorBases) {
          const _txLim = (limitBars && limitBars > 0) ? Math.max(5, Math.min(640, Math.floor(limitBars))) : 640;
          const url = `${base}?param=${encodeURIComponent(sym)},day,,,${_txLim},qfq`;
          try {
            const text = await this.guard.fetchText(url, {
              sourceId: "tencent",
              encoding: "utf-8",
              timeoutMs: 4500,
              retries: 1,
              signal,
              failDedupSet,
              headers: { Referer: "https://gu.qq.com/" },
            });
            const obj = JSON.parse(text);
            const dataObj = obj && obj.data && typeof obj.data === "object" && !Array.isArray(obj.data) ? obj.data : null;
            const node = dataObj && (dataObj[sym] || Object.values(dataObj)[0]);
            if (!node || typeof node !== "object") continue;
            const kField = (Array.isArray(node.qfqday) && node.qfqday.length) ? "qfqday" : "day";
            const rawRows = node[kField];
            const rows = Array.isArray(rawRows) ? rawRows : [];
            const bars = [];
            const isTencentStar = p.region === "CN" && /^(688|689)/.test(p.code);
            const tAmtMult = (p.region === "CN" && !isTencentStar) ? 100 : 1;
            for (const r of rows) {
              if (!Array.isArray(r) || r.length < 6 || r[0] == null) continue;
              const cl = Number(r[2]);
              const vl = Number(r[5]) || 0;
              const txAmt = (r.length >= 9 && Number(r[8]) > 0)
                ? Math.round(Number(r[8]) * (p.region === "CN" ? 10000 : 1) * 100) / 100
                : ((cl > 0 && vl > 0) ? Math.round(vl * tAmtMult * cl * 100) / 100 : 0);
              bars.push({
                date: String(r[0]).slice(0, 10),
                open: Number(r[1]),
                close: cl,
                high: Number(r[3]),
                low: Number(r[4]),
                volume: isTencentStar ? Math.round(vl / 100) : vl,
                volume_unit: p.region === "CN" ? "lot" : "share",
                amount: txAmt,
              });
            }
            const clean = Quant.sanitizeBars(bars);
            clean.adjusted = (kField === "qfqday");
            if (clean.length >= (_txLim < 20 ? 2 : 20)) {
              if (p.region === "US" && !usMarketMap.has(usCode)) {
                if (sym.endsWith(".OQ")) setUsMarket(usCode, "105");
                else if (sym.endsWith(".N")) setUsMarket(usCode, "106");
                else if (sym.endsWith(".AM") || sym.endsWith(".P")) setUsMarket(usCode, "107");
              }
              if (clean.length >= 120) {
                try {
                  const earliest = clean[0].date;
                  const prevEnd = new Date(new Date(earliest + "T00:00:00Z").getTime() - 86400000).toISOString().slice(0, 10);
                  const deepUrl = url.replace(",,,640,qfq", `,,${prevEnd},640,qfq`);
                  const t2 = await this.guard.fetchText(deepUrl, {
                    sourceId: "tencent",
                    encoding: "utf-8",
                    timeoutMs: 6000,
                    retries: 1,
                    signal,
                    failDedupSet,
                    headers: { Referer: "https://gu.qq.com/" },
                  });
                  const o2 = JSON.parse(t2);
                  const d2 = o2 && o2.data && typeof o2.data === "object" && !Array.isArray(o2.data) ? o2.data : null;
                  const n2 = d2 && (d2[sym] || Object.values(d2)[0]);
                  const rawR2 = n2 && typeof n2 === "object" ? n2[kField] : null;
                  const r2 = Array.isArray(rawR2) ? rawR2 : [];
                  const older = [];
                  const isCnMkt = (p.market === "0" || p.market === "1");
                  const isStar2 = isCnMkt && /^(688|689)/.test(p.code);
                  const amtMult2 = (isCnMkt && !isStar2) ? 100 : 1;
                  for (const r of r2) {
                    if (Array.isArray(r) && r.length >= 6 && r[0] != null) {
                      const _c = Number(r[2]);
                      const _v = Number(r[5]) || 0;
                      const _amt = (r.length >= 9 && Number(r[8]) > 0)
                        ? Number(r[8]) * (isCnMkt ? 10000 : 1)
                        : (_v > 0 && _c > 0 ? Math.round(_v * amtMult2 * _c) : 0);
                      older.push({
                        date: String(r[0]).slice(0, 10),
                        open: Number(r[1]),
                        close: _c,
                        high: Number(r[3]),
                        low: Number(r[4]),
                        volume: isStar2 ? Math.round(_v / 100) : _v,
                        amount: _amt,
                        volume_unit: isCnMkt ? "lot" : "share",
                      });
                    }
                  }
                  if (older.length) {
                    const merged = Quant.sanitizeBars(older.concat(bars));
                    if (kField === "day") merged.adjusted = false;
                    return merged;
                  }
                } catch (err2) {
                  if (err2 && err2.name === "AbortError") throw err2;
                }
              }
              if (kField === "day") clean.adjusted = false;
              return clean;
            }
            break;
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
            lastErr = err;
          }
        }
      }
      throw lastErr || new Error("TENCENT_KLINE_EMPTY");
    }
    // 2. Yahoo Finance v8 Chart (adjclose carry-forward + exchange gmtoffset)
    async fetchKlineYahoo(secid, signal) {
      const p = parseSecid(secid);
      const ySym = toYahooSym(secid);
      if (!ySym) throw new Error("YAHOO_UNSUPPORTED_SYMBOL");
      const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"];
      let lastErr = null;
      const failDedupSet = new Set();
      for (const h of hosts) {
        try {
          const url = `https://${h}/v8/finance/chart/${encodeURIComponent(ySym)}?range=5y&interval=1d&includeAdjustedClose=true`;
          const text = await this.guard.fetchText(url, {
            sourceId: "yahoo",
            encoding: "utf-8",
            signal,
            failDedupSet,
            headers: { Accept: "application/json" },
          });
          const obj = JSON.parse(text);
          const res = obj && obj.chart && obj.chart.result && obj.chart.result[0];
          if (!res || !Array.isArray(res.timestamp)) continue;
          const ts = res.timestamp;
          const gmtoffset = Number((res.meta && res.meta.gmtoffset) || 0);
          const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
          const adj = (res.indicators && res.indicators.adjclose && res.indicators.adjclose[0] && res.indicators.adjclose[0].adjclose) || null;
          const bars = [];
          let firstValidRatio = 1.0;
          if (adj) {
            for (let k = 0; k < ts.length; k++) {
              const rc = q.close && Number(q.close[k]);
              const ra = adj[k] != null ? Number(adj[k]) : NaN;
              if (Number.isFinite(rc) && rc > 0 && Number.isFinite(ra) && ra > 0) {
                firstValidRatio = ra / rc;
                break;
              }
            }
          }
          let lastRatio = firstValidRatio;
          for (let i = 0; i < ts.length; i++) {
            const rawTs = ts[i];
            if (rawTs == null || !Number.isFinite(Number(rawTs)) || Number(rawTs) <= 0) continue;
            const tsSec = Number(rawTs);
            const rawC = q.close && q.close[i];
            const rawO = q.open && q.open[i];
            if (rawC == null || rawO == null) continue;
            const c = Number(rawC), o = Number(rawO);
            if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(o) || o <= 0) continue;
            const hi = toPosNum(q.high && q.high[i], Math.max(o, c));
            const lo = toPosNum(q.low && q.low[i], Math.min(o, c));
            const v = toNumOr(q.volume && q.volume[i], 0);
            let ratio = lastRatio;
            if (adj && adj[i] != null && Number.isFinite(Number(adj[i])) && Number(adj[i]) > 0) {
              ratio = Number(adj[i]) / c;
              lastRatio = ratio;
            }
            const dt = new Date((tsSec + gmtoffset) * 1000);
            if (!Number.isFinite(dt.getTime())) continue;
            const d = dt.toISOString().slice(0, 10);
            const yCl = roundAdaptivePrice(c * ratio, 10000);
            const yVol = p.region === "CN" ? Math.round(v / 100) : v;
            bars.push({
              date: d,
              open: roundAdaptivePrice(o * ratio, 10000),
              high: roundAdaptivePrice(hi * ratio, 10000),
              low: roundAdaptivePrice(lo * ratio, 10000),
              close: yCl,
              volume: yVol,
              amount: (c > 0 && v > 0) ? Math.round(v * c * 100) / 100 : 0,
              volume_unit: p.region === "CN" ? "lot" : "share",
            });
          }
          const clean = Quant.sanitizeBars(bars);
          if (clean.length >= 20) { clean.volume_unit = p.region === "CN" ? "lot" : "share"; return clean; }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          lastErr = err;
        }
      }
      throw lastErr || new Error("YAHOO_KLINE_EMPTY");
    }
    // 3. Stooq CSV (separates "No data" from quota limit!)
    async fetchKlineStooq(secid, signal) {
      const sSym = toStooqSym(secid);
      if (!sSym) throw new Error("STOOQ_UNSUPPORTED_MARKET");
      const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(sSym)}&i=d`;
      const text = await this.guard.fetchText(url, { sourceId: "stooq", encoding: "utf-8", signal });
      if (/exceeded|daily hits limit/i.test(text)) {
        this.guard.markFail(this.guard.slotKey(url), "stooq", "DAILY_QUOTA_LIMIT", true);
        throw new Error("STOOQ_QUOTA_LIMIT");
      }
      if (/no data/i.test(text)) {
        throw new Error("STOOQ_NO_DATA");
      }
      const lines = text.trim().split(/\r?\n/);
      if (lines.length < 25 || !/^Date,Open,High,Low,Close/i.test(lines[0])) {
        throw new Error("STOOQ_BAD_CSV");
      }
      const bars = [];
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split(",");
        if (cols.length < 5) continue;
        const stCl = Number(cols[4]);
        const stVol = Number(cols[5]) || 0;
        bars.push({
          date: cols[0].trim(),
          open: Number(cols[1]),
          high: Number(cols[2]),
          low: Number(cols[3]),
          close: stCl,
          volume: stVol,
          amount: (stCl > 0 && stVol > 0) ? Math.round(stVol * stCl * 100) / 100 : 0,
          volume_unit: "share",
        });
      }
      const clean = Quant.sanitizeBars(bars).slice(-1540);
      if (clean.length < 20) throw new Error("STOOQ_TOO_SHORT");
      clean.adjusted = false;
      clean.volume_unit = "share";
      return clean;
    }
    // 4. Eastmoney K-line (with US 105/106/107 auto-probing & usMarketMap cache)
    async fetchKlineEastmoney(secid, signal, limitBars = 0) {
      const p = parseSecid(secid);
      const codeKey = p.code.toUpperCase();
      const emCode = codeKey.replace(/[.-]/g, "_");
      const marketCandidates = p.region === "US"
        ? Array.from(new Set([usMarketMap.get(codeKey), p.market, "105", "106", "107"].filter(Boolean)))
        : [p.market];
      let lastErr = null;
      const failDedupSet = new Set();
      for (const mkt of marketCandidates) {
        const emSecid = p.region === "US" ? `${mkt}.${emCode}` : p.secid;
        const nodes = [
          `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(emSecid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=1&end=20500101&lmt=${(limitBars && limitBars > 0) ? Math.max(5, Math.min(1000, Math.floor(limitBars))) : 1000}`,
        ];
        for (const url of nodes) {
          try {
            const text = await this.guard.fetchText(url, {
              sourceId: "eastmoney",
              encoding: "utf-8",
              timeoutMs: 4500,
              retries: 1,
              signal,
              failDedupSet,
              headers: { Referer: "https://quote.eastmoney.com/" },
            });
            const obj = JSON.parse(text);
            const rows = obj && obj.data && obj.data.klines;
            if (!Array.isArray(rows) || rows.length < ((limitBars && limitBars > 0 && limitBars < 20) ? 2 : 20)) break;
            const bars = [];
            for (const line of rows) {
              if (line == null) continue;
              const c = String(line).split(",");
              if (c.length < 6) continue;
              bars.push({
                date: c[0],
                open: Number(c[1]),
                close: Number(c[2]),
                high: Number(c[3]),
                low: Number(c[4]),
                volume: Number(c[5]) || 0,
                volume_unit: p.region === "CN" ? "lot" : "share",
                amount: Number(c[6]) || 0,
              });
            }
            const clean = Quant.sanitizeBars(bars);
            if (clean.length >= ((limitBars && limitBars > 0 && limitBars < 20) ? 2 : 20)) {
              if (p.region === "US") setUsMarket(codeKey, mkt);
              return clean;
            }
            break;
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
            lastErr = err;
          }
        }
      }
      throw lastErr || new Error("EM_KLINE_EMPTY");
    }
    // 5. Sina A-share K-line
    async fetchKlineSina(secid, signal) {
      const p = parseSecid(secid);
      if (p.region !== "CN") throw new Error("SINA_KLINE_CN_ONLY");
      const prefix = /^(8|4|92)/.test(p.code) ? "bj" : (p.market === "1" ? "sh" : "sz");
      const sym = `${prefix}${p.code}`;
      const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${sym}&scale=240&ma=no&datalen=640`;
      const text = await this.guard.fetchText(url, {
        sourceId: "sina",
        encoding: "utf-8",
        timeoutMs: 4500,
        retries: 1,
        signal,
        headers: { Referer: "https://finance.sina.com.cn/" },
      });
      const arr = JSON.parse(text);
      if (!Array.isArray(arr) || arr.length < 20) throw new Error("SINA_KLINE_EMPTY");
      const bars = [];
      for (const r of arr) {
        if (!r || typeof r !== "object" || r.day == null) continue;
        const sCl = Number(r.close);
        const sRawVol = Number(r.volume) || 0;
        bars.push({
          date: String(r.day).slice(0, 10),
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: sCl,
          volume: Math.round(sRawVol / 100),
          volume_unit: "lot",
          amount: (sCl > 0 && sRawVol > 0) ? Math.round(sRawVol * sCl * 100) / 100 : 0,
        });
      }
      const clean = Quant.sanitizeBars(bars);
      if (clean.length < 20) throw new Error("SINA_KLINE_SHORT");
      clean.adjusted = false;
      clean.warnings = (clean.warnings || []).concat(["当前回退至新浪不复权日线，若期间有分红送转，回测收益与止损轨可能存在偏差"]);
      return clean;
    }
    async fetchCryptoKline(secid, signal) {
      const p = parseSecid(secid);
      const sym = p.code.toUpperCase();
      const errs = [];
      const klDeadline = monoNow() + 6500;
      const getTo = (cap = 3200) => Math.min(cap, Math.max(900, Math.round(klDeadline - monoNow())));
      const mode = (typeof this.getCryptoSourceMode === "function") ? this.getCryptoSourceMode() : "auto";
      const order = mode === "global_first"
        ? ["binance", "okx", "htx", "okx_aws", "cryptocompare"]
        : ["htx", "okx_aws", "binance", "okx", "cryptocompare"];
      const probeKline = async (srcName) => {
        if (klDeadline - monoNow() <= 400) return null;
        try {
          if (srcName === "htx") {
            for (const htxHost of ["https://api-aws.huobi.pro", "https://api.huobi.pro"]) {
              if (klDeadline - monoNow() <= 400) break;
              try {
                const url = `${htxHost}/market/history/kline?symbol=${encodeURIComponent(sym.toLowerCase() + "usdt")}&period=1day&size=500`;
                const text = await this.guard.fetchText(url, { sourceId: "htx", timeoutMs: getTo(2800), retries: 0, priority: "normal", signal });
                const obj = JSON.parse(text);
                const rows = (obj && Array.isArray(obj.data)) ? obj.data.slice().reverse() : [];
                if (rows.length >= 20) {
                  const bars = [];
                  for (const r of rows) {
                    const ts = Number(r && r.id) * 1000;
                    const o = Number(r && r.open), h = Number(r && r.high), l = Number(r && r.low), c = Number(r && r.close);
                    const v = Number(r && r.amount), amt = Number(r && r.vol);
                    if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;
                    const dt = new Date(ts);
                    if (isNaN(dt.getTime())) continue;
                    const dStr = dt.toISOString().slice(0, 10);
                    const oOk = Number.isFinite(o) && o > 0 ? o : c;
                    const hOk = Number.isFinite(h) && h > 0 ? Math.max(h, oOk, c) : Math.max(oOk, c);
                    const lOk = Number.isFinite(l) && l > 0 ? Math.min(l, oOk, c) : Math.min(oOk, c);
                    bars.push({ date: dStr, open: oOk, high: hOk, low: lOk, close: c, volume: (Number.isFinite(v) && v >= 0) ? v : 0, volume_unit: "coin", amount: (Number.isFinite(amt) && amt >= 0) ? amt : 0 });
                  }
                  if (bars.length >= 20) { bars.adjusted = true; bars._source = "htx"; bars.volume_unit = "coin"; return bars; }
                }
              } catch (e) { if (e && e.name === "AbortError") throw e; errs.push("htx:" + humanizeQuoteErr(e)); }
            }
          } else if (srcName === "okx_aws") {
            const url = `https://aws.okx.com/api/v5/market/candles?instId=${encodeURIComponent(sym + "-USDT")}&bar=1Dutc&limit=300`;
            const text = await this.guard.fetchText(url, { sourceId: "okx_aws", timeoutMs: getTo(3200), retries: 0, priority: "normal", signal });
            const obj = JSON.parse(text);
            const rows = (obj && Array.isArray(obj.data)) ? obj.data.slice().reverse() : [];
            if (rows.length >= 20) {
              const bars = [];
              for (const r of rows) {
                if (!Array.isArray(r) || r.length < 6) continue;
                const ts = Number(r[0]);
                const o = Number(r[1]), h = Number(r[2]), l = Number(r[3]), c = Number(r[4]), v = Number(r[5]);
                const _amt7 = r.length >= 8 ? Number(r[7]) : NaN;
                const amt = (Number.isFinite(_amt7) && _amt7 > 0) ? _amt7 : (c * v);
                if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;
                const dt = new Date(ts);
                if (isNaN(dt.getTime())) continue;
                const dStr = dt.toISOString().slice(0, 10);
                const oOk = Number.isFinite(o) && o > 0 ? o : c;
                const hOk = Number.isFinite(h) && h > 0 ? Math.max(h, oOk, c) : Math.max(oOk, c);
                const lOk = Number.isFinite(l) && l > 0 ? Math.min(l, oOk, c) : Math.min(oOk, c);
                bars.push({ date: dStr, open: oOk, high: hOk, low: lOk, close: c, volume: (Number.isFinite(v) && v >= 0) ? v : 0, volume_unit: "coin", amount: (Number.isFinite(amt) && amt >= 0) ? amt : 0 });
              }
              if (bars.length >= 20) { bars.adjusted = true; bars._source = "okx_aws"; bars.volume_unit = "coin"; return bars; }
            }
          } else if (srcName === "binance") {
            const url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(sym + "USDT")}&interval=1d&limit=500`;
            const text = await this.guard.fetchText(url, { sourceId: "binance", timeoutMs: getTo(3200), retries: 0, priority: "normal", signal });
            const arr = JSON.parse(text);
            if (Array.isArray(arr) && arr.length >= 20) {
              const bars = [];
              for (const r of arr) {
                if (!Array.isArray(r) || r.length < 6) continue;
                const ts = Number(r[0]);
                const o = Number(r[1]), h = Number(r[2]), l = Number(r[3]), c = Number(r[4]), v = Number(r[5]), amt = Number(r[7]);
                if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;
                const dt = new Date(ts);
                if (isNaN(dt.getTime())) continue;
                const dStr = dt.toISOString().slice(0, 10);
                const oOk = Number.isFinite(o) && o > 0 ? o : c;
                const hOk = Number.isFinite(h) && h > 0 ? Math.max(h, oOk, c) : Math.max(oOk, c);
                const lOk = Number.isFinite(l) && l > 0 ? Math.min(l, oOk, c) : Math.min(oOk, c);
                bars.push({ date: dStr, open: oOk, high: hOk, low: lOk, close: c, volume: (Number.isFinite(v) && v >= 0) ? v : 0, volume_unit: "coin", amount: (Number.isFinite(amt) && amt >= 0) ? amt : 0 });
              }
              if (bars.length >= 20) { bars.adjusted = true; bars._source = "binance"; bars.volume_unit = "coin"; return bars; }
            }
          } else if (srcName === "okx") {
            const url = `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(sym + "-USDT")}&bar=1Dutc&limit=300`;
            const text = await this.guard.fetchText(url, { sourceId: "okx", timeoutMs: getTo(3200), retries: 0, priority: "normal", signal });
            const obj = JSON.parse(text);
            const rows = (obj && Array.isArray(obj.data)) ? obj.data.slice().reverse() : [];
            if (rows.length >= 20) {
              const bars = [];
              for (const r of rows) {
                if (!Array.isArray(r) || r.length < 6) continue;
                const ts = Number(r[0]);
                const o = Number(r[1]), h = Number(r[2]), l = Number(r[3]), c = Number(r[4]), v = Number(r[5]);
                const _amt7 = r.length >= 8 ? Number(r[7]) : NaN;
                const amt = (Number.isFinite(_amt7) && _amt7 > 0) ? _amt7 : (c * v);
                if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;
                const dt = new Date(ts);
                if (isNaN(dt.getTime())) continue;
                const dStr = dt.toISOString().slice(0, 10);
                const oOk = Number.isFinite(o) && o > 0 ? o : c;
                const hOk = Number.isFinite(h) && h > 0 ? Math.max(h, oOk, c) : Math.max(oOk, c);
                const lOk = Number.isFinite(l) && l > 0 ? Math.min(l, oOk, c) : Math.min(oOk, c);
                bars.push({ date: dStr, open: oOk, high: hOk, low: lOk, close: c, volume: (Number.isFinite(v) && v >= 0) ? v : 0, volume_unit: "coin", amount: (Number.isFinite(amt) && amt >= 0) ? amt : 0 });
              }
              if (bars.length >= 20) { bars.adjusted = true; bars._source = "okx"; bars.volume_unit = "coin"; return bars; }
            }
          } else if (srcName === "cryptocompare") {
            const url = `https://min-api.cryptocompare.com/data/v2/histoday?fsym=${encodeURIComponent(sym)}&tsym=USDT&limit=365`;
            const text = await this.guard.fetchText(url, { sourceId: "cryptocompare", timeoutMs: getTo(3200), retries: 0, priority: "normal", signal });
            const obj = JSON.parse(text);
            const rows = (obj && obj.Data && Array.isArray(obj.Data.Data)) ? obj.Data.Data : [];
            const bars = [];
            for (const r of rows) {
              const ts = Number(r && r.time) * 1000;
              const o = Number(r && r.open), h = Number(r && r.high), l = Number(r && r.low), c = Number(r && r.close);
              const v = Number(r && r.volumefrom), amt = Number(r && r.volumeto);
              if (!Number.isFinite(ts) || !Number.isFinite(c) || c <= 0) continue;
              const dt = new Date(ts);
              if (isNaN(dt.getTime())) continue;
              const dStr = dt.toISOString().slice(0, 10);
              const oOk = Number.isFinite(o) && o > 0 ? o : c;
              const hOk = Number.isFinite(h) && h > 0 ? Math.max(h, oOk, c) : Math.max(oOk, c);
              const lOk = Number.isFinite(l) && l > 0 ? Math.min(l, oOk, c) : Math.min(oOk, c);
              bars.push({ date: dStr, open: oOk, high: hOk, low: lOk, close: c, volume: (Number.isFinite(v) && v >= 0) ? v : 0, volume_unit: "coin", amount: (Number.isFinite(amt) && amt >= 0) ? amt : 0 });
            }
            if (bars.length >= 20) { bars.adjusted = true; bars._source = "cryptocompare"; bars.volume_unit = "coin"; return bars; }
          }
        } catch (e) {
          if (e && e.name === "AbortError") throw e;
          errs.push(`${srcName}:${humanizeQuoteErr(e)}`);
        }
        return null;
      };
      // v20.5.0 Parallel Wave-1/Wave-2 racing (6.5s budget, first >=20 bars resolves immediately)
      for (const wave of [order.slice(0, 3), order.slice(3)]) {
        if (!wave.length || klDeadline - monoNow() <= 400) break;
        if (signal && signal.aborted) { const ae = new Error("Aborted"); ae.name = "AbortError"; throw ae; }
        const winner = await new Promise((resolve, reject) => {
          let settled = 0;
          let finished = false;
          const onAbort = () => {
            if (!finished) { finished = true; clearTimeout(timer); const ae = new Error("Aborted"); ae.name = "AbortError"; reject(ae); }
          };
          const done = (val) => {
            if (!finished) { finished = true; clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort); resolve(val || null); }
          };
          if (signal) signal.addEventListener("abort", onAbort, { once: true });
          const timer = setTimeout(() => done(null), Math.max(300, Math.round(klDeadline - monoNow())));
          for (const sn of wave) {
            probeKline(sn).then((bars) => {
              if (bars && bars.length >= 20) done(bars);
            }).catch((err) => {
              if (err && err.name === "AbortError") onAbort();
            }).finally(() => {
              settled++;
              if (settled >= wave.length) done(null);
            });
          }
        });
        if (winner) return winner;
      }
      throw new Error(`加密行情K线获取失败（${errs.join("；") || "无有效数据"}）`);
    }
    getCryptoSourceMode() {
      if (this._cryptoSrcMode && ["auto", "cn_first", "global_first"].includes(this._cryptoSrcMode)) {
        return this._cryptoSrcMode;
      }
      try {
        const saved = String(localStorage.getItem("hz_crypto_source_mode") || "auto").trim().toLowerCase();
        if (["auto", "cn_first", "global_first"].includes(saved)) {
          this._cryptoSrcMode = saved;
          return saved;
        }
      } catch (_) {}
      this._cryptoSrcMode = "auto";
      return "auto";
    }
    setCryptoSourceMode(mode) {
      const m = ["auto", "cn_first", "global_first"].includes(String(mode || "").trim().toLowerCase())
        ? String(mode).trim().toLowerCase()
        : "auto";
      this._cryptoSrcMode = m;
      try { localStorage.setItem("hz_crypto_source_mode", m); } catch (_) {}
      this._rankCryptoSources(true);
      return m;
    }
    getCryptoSourceStatus() {
      const now = monoNow();
      const health = {};
      const h = this._cryptoSrcHealth || {};
      Object.keys(h).forEach((k) => {
        health[k] = {
          fails: Number(h[k].fails || 0),
          cooling: Boolean(now < Number(h[k].cooldownUntil || 0)),
          ewma_ms: Math.round(Number(h[k].ewmaMs || 0)),
        };
      });
      return {
        mode: this.getCryptoSourceMode(),
        last_source: this._lastCryptoSource || "",
        health,
      };
    }
    _rankCryptoSources(forceRefresh) {
      if (!this._cryptoSrcHealth) {
        this._cryptoSrcHealth = {
          sina_crypto: { fails: 0, cooldownUntil: 0, ewmaMs: 420 },
          htx: { fails: 0, cooldownUntil: 0, ewmaMs: 480 },
          okx_aws: { fails: 0, cooldownUntil: 0, ewmaMs: 520 },
          binance: { fails: 0, cooldownUntil: 0, ewmaMs: 800 },
          okx: { fails: 0, cooldownUntil: 0, ewmaMs: 850 },
          gate: { fails: 0, cooldownUntil: 0, ewmaMs: 900 },
          cryptocompare: { fails: 0, cooldownUntil: 0, ewmaMs: 1100 },
        };
      }
      const now = monoNow();
      const mode = this.getCryptoSourceMode();
      const order = mode === "global_first"
        ? ["binance", "okx", "gate", "okx_aws", "htx", "sina_crypto", "cryptocompare"]
        : ["sina_crypto", "htx", "okx_aws", "binance", "okx", "gate", "cryptocompare"];
      if (forceRefresh) {
        for (const s of order) {
          if (this._cryptoSrcHealth[s]) {
            this._cryptoSrcHealth[s].cooldownUntil = 0;
            this._cryptoSrcHealth[s].fails = 0;
          }
        }
      }
      const healthy = [];
      const cooling = [];
      order.forEach((s, idx) => {
        const st = this._cryptoSrcHealth[s];
        if (!st) return;
        if (now < st.cooldownUntil) cooling.push({ s, idx, key: st.cooldownUntil });
        else healthy.push({ s, idx, fails: st.fails, ms: st.ewmaMs });
      });
      if (mode === "cn_first" || mode === "global_first") {
        healthy.sort((a, b) => (a.fails - b.fails) || (a.idx - b.idx) || (a.ms - b.ms));
      } else {
        healthy.sort((a, b) => (a.fails - b.fails) || (a.ms - b.ms) || (a.idx - b.idx));
      }
      cooling.sort((a, b) => (a.key - b.key) || (a.idx - b.idx));
      return healthy.map((x) => x.s).concat(cooling.map((x) => x.s));
    }
    _markCryptoSource(srcName, ok, latMs) {
      if (!this._cryptoSrcHealth || !this._cryptoSrcHealth[srcName]) return;
      const st = this._cryptoSrcHealth[srcName];
      if (ok) {
        st.fails = 0;
        st.cooldownUntil = 0;
        this._lastCryptoSource = srcName;
        if (Number.isFinite(latMs) && latMs > 0) st.ewmaMs = st.ewmaMs * 0.7 + latMs * 0.3;
      } else {
        st.fails = (st.fails || 0) + 1;
        if (st.fails >= 2) {
          const cdMs = Math.min(120000, 30000 * Math.pow(2, Math.min(2, st.fails - 2)));
          st.cooldownUntil = Math.max(st.cooldownUntil || 0, monoNow() + cdMs);
        }
      }
    }
    _parseSinaCryptoLine(line) {
      if (!line || line.indexOf('="') < 0) return null;
      const eqIdx = line.indexOf('="');
      const head = line.slice(0, eqIdx);
      const body = line.slice(eqIdx + 2);
      const symKey = head.split("hq_str_").pop().trim().toLowerCase();
      if (!symKey.startsWith("btc_btc") || !symKey.endsWith("usd")) return null;
      const sym = symKey.slice(7, -3).toUpperCase();
      if (!sym) return null;
      const payload = body.split('"')[0].trim();
      if (!payload) return null;
      const parts = payload.split(",");
      if (parts.length < 9) return null;
      const numPos = (v) => { const n = Number(v); return (Number.isFinite(n) && n > 0) ? n : NaN; };
      const px = numPos(parts[8]) || numPos(parts[1]);
      if (!Number.isFinite(px) || px <= 0) return null;
      const prev = numPos(parts[3]) || numPos(parts[5]) || px;
      if (prev > 0 && Math.abs((px - prev) / prev) > 0.95) return null;
      const op = numPos(parts[5]) || prev;
      const hi = numPos(parts[6]) || px;
      const lo = numPos(parts[7]) || px;
      let pct = parts.length > 10 ? Number(parts[10]) : NaN;
      if (!Number.isFinite(pct) || Math.abs(pct) > 500) pct = prev > 0 ? ((px - prev) / prev) * 100 : 0;
      return { sym, price: px, open: op, high: Math.max(hi, px), low: lo > 0 ? Math.min(lo, px) : px, prev, pct };
    }
    async fetchCryptoQuotes(secids, signal, opts) {
      const o = opts || {};
      const forceRef = Boolean(o.forceRefresh);
      const syms = [];
      const sidBySym = {};
      for (const raw of (secids || [])) {
        const p = parseSecid(raw);
        if (p.region !== "CRYPTO") continue;
        const sym = p.code.toUpperCase();
        if (!sidBySym[sym]) { sidBySym[sym] = p.secid; syms.push(sym); }
      }
      const out = {};
      if (!syms.length) return out;
      const nowMs = Date.now();
      const buildQuote = (sym, price, open, high, low, prevClose, pct, vol, amt, src) => {
        const cat = CRYPTO_BY_CODE.get(sym);
        const chg = (Number.isFinite(prevClose) && prevClose > 0) ? (price - prevClose) : 0;
        const calcPct = Number.isFinite(pct) ? pct : ((prevClose > 0) ? ((price - prevClose) / prevClose) * 100 : 0);
        return {
          secid: `crypto.${sym}`,
          code: sym,
          name: cat ? cat.name : sym,
          price,
          prev_close: prevClose > 0 ? prevClose : price,
          open: open > 0 ? open : price,
          high: high > 0 ? high : price,
          low: low > 0 ? low : price,
          change: Number(chg.toFixed(6)),
          change_pct: Number(calcPct.toFixed(2)),
          volume: Number.isFinite(vol) ? vol : 0,
          volume_unit: "coin",
          is_rolling_24h: true,
          amount: Number.isFinite(amt) ? amt : 0,
          amount_yi: (Number.isFinite(amt) && amt >= 0) ? Math.round((amt / 1e8) * 100) / 100 : null,
          amplitude: (prevClose > 0 && high > 0 && low > 0 && high >= low) ? Number((((high - low) / prevClose) * 100).toFixed(2)) : null,
          currency: "USD",
          region: "CRYPTO",
          asset_type: "crypto",
          market_label: "加密",
          type_label: "加密货币",
          sector: cat ? cat.sector : "数字资产",
          date: marketDateStr("CRYPTO"),
          source: src,
          fetchedAtMs: nowMs,
          _stale: false,
        };
      };
      const ranked = this._rankCryptoSources(forceRef);
      const reqBase = { retries: 0, priority: "realtime", signal, ignoreCooldown: forceRef, noDedup: forceRef };
      const crDeadline = monoNow() + (forceRef ? 5500 : 3800);
      const probeOneSource = async (srcName, targetSyms) => {
        const localOut = {};
        const t0 = monoNow();
        const remMs = crDeadline - t0;
        if (remMs <= 300 || !targetSyms.length) return { srcName, localOut, elapsed: 0 };
        const getTo = (cap = 2220) => Math.min(cap, Math.max(700, Math.round(crDeadline - monoNow())));
        let gotThis = 0;
        try {
          if (srcName === "sina_crypto") {
            const sinaKeys = targetSyms.map((s) => `btc_btc${s.toLowerCase()}usd`);
            const url = `https://hq.sinajs.cn/list=${sinaKeys.join(",")}`;
            const text = await this.guard.fetchText(url, Object.assign({}, reqBase, {
              sourceId: "sina_crypto",
              timeoutMs: getTo(2220),
              encoding: "gb18030",
              headers: { Referer: "https://finance.sina.com.cn" },
            }));
            for (const line of String(text || "").split(/\r?\n/)) {
              const psc = this._parseSinaCryptoLine(line);
              if (!psc || !sidBySym[psc.sym]) continue;
              localOut[sidBySym[psc.sym]] = buildQuote(psc.sym, psc.price, psc.open, psc.high, psc.low, psc.prev, psc.pct, 0, 0, "sina_crypto");
              gotThis++;
            }
          } else if (srcName === "htx") {
            if (targetSyms.length <= 4) {
              await Promise.all(targetSyms.map(async (sym) => {
                for (const htxHost of ["https://api-aws.huobi.pro", "https://api.huobi.pro"]) {
                  if (crDeadline - monoNow() <= 300) break;
                  try {
                    const u = `${htxHost}/market/detail/merged?symbol=${encodeURIComponent(sym.toLowerCase() + "usdt")}`;
                    const text = await this.guard.fetchText(u, Object.assign({}, reqBase, { sourceId: "htx", timeoutMs: getTo(1800) }));
                    const obj = JSON.parse(text);
                    const tick = obj && obj.tick;
                    const px = Number(tick && tick.close);
                    if (!Number.isFinite(px) || px <= 0) continue;
                    const op = Number(tick.open), hi = Number(tick.high), lo = Number(tick.low);
                    const prev = Number.isFinite(op) && op > 0 ? op : px;
                    const pct = prev > 0 ? ((px - prev) / prev) * 100 : 0;
                    localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(tick.amount), Number(tick.vol), "htx");
                    gotThis++;
                    break;
                  } catch (e) { if (e && e.name === "AbortError") throw e; }
                }
              }));
            } else {
              for (const htxHost of ["https://api-aws.huobi.pro", "https://api.huobi.pro"]) {
                if (crDeadline - monoNow() <= 300) break;
                try {
                  const text = await this.guard.fetchText(`${htxHost}/market/tickers`, Object.assign({}, reqBase, { sourceId: "htx", timeoutMs: getTo(2220) }));
                  const obj = JSON.parse(text);
                  const rows = (obj && Array.isArray(obj.data)) ? obj.data : [];
                  const missMap = new Map(targetSyms.map((s) => [`${s.toLowerCase()}usdt`, s]));
                  for (const it of rows) {
                    const sym = missMap.get(String((it && it.symbol) || "").toLowerCase());
                    if (!sym) continue;
                    const px = Number(it.close);
                    if (!Number.isFinite(px) || px <= 0) continue;
                    const op = Number(it.open), hi = Number(it.high), lo = Number(it.low);
                    const prev = Number.isFinite(op) && op > 0 ? op : px;
                    const pct = prev > 0 ? ((px - prev) / prev) * 100 : 0;
                    localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(it.amount), Number(it.vol), "htx");
                    gotThis++;
                  }
                  if (gotThis > 0) break;
                } catch (e) { if (e && e.name === "AbortError") throw e; }
              }
            }
          } else if (srcName === "okx_aws") {
            if (targetSyms.length <= 4) {
              await Promise.all(targetSyms.map(async (sym) => {
                if (crDeadline - monoNow() <= 300) return;
                try {
                  const u = `https://aws.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(sym + "-USDT")}`;
                  const text = await this.guard.fetchText(u, Object.assign({}, reqBase, { sourceId: "okx_aws", timeoutMs: getTo(1800) }));
                  const obj = JSON.parse(text);
                  const it = obj && Array.isArray(obj.data) && obj.data[0];
                  if (!it) return;
                  const px = Number(it.last);
                  if (!Number.isFinite(px) || px <= 0) return;
                  const op = Number(it.open24h), hi = Number(it.high24h), lo = Number(it.low24h);
                  const prev = Number.isFinite(op) && op > 0 ? op : px;
                  const pct = prev > 0 ? ((px - prev) / prev) * 100 : 0;
                  localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(it.vol24h), Number(it.volCcy24h), "okx_aws");
                  gotThis++;
                } catch (e) { if (e && e.name === "AbortError") throw e; }
              }));
            } else {
              const text = await this.guard.fetchText("https://aws.okx.com/api/v5/market/tickers?instType=SPOT", Object.assign({}, reqBase, { sourceId: "okx_aws", timeoutMs: getTo(2220) }));
              const obj = JSON.parse(text);
              const rows = (obj && Array.isArray(obj.data)) ? obj.data : [];
              const missSet = new Set(targetSyms);
              for (const it of rows) {
                const inst = String((it && it.instId) || "").toUpperCase();
                if (!inst.endsWith("-USDT")) continue;
                const sym = inst.slice(0, -5);
                if (!missSet.has(sym)) continue;
                const px = Number(it.last);
                if (!Number.isFinite(px) || px <= 0) continue;
                const op = Number(it.open24h), hi = Number(it.high24h), lo = Number(it.low24h);
                const prev = Number.isFinite(op) && op > 0 ? op : px;
                const pct = prev > 0 ? ((px - prev) / prev) * 100 : 0;
                localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(it.vol24h), Number(it.volCcy24h), "okx_aws");
                gotThis++;
              }
            }
          } else if (srcName === "binance") {
            const pairs = JSON.stringify(targetSyms.map((s) => `${s}USDT`));
            const url = `https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${encodeURIComponent(pairs)}`;
            const text = await this.guard.fetchText(url, Object.assign({}, reqBase, { sourceId: "binance", timeoutMs: getTo(2220) }));
            const arr = JSON.parse(text);
            if (Array.isArray(arr)) {
              for (const it of arr) {
                const pair = String((it && it.symbol) || "").toUpperCase();
                if (!pair.endsWith("USDT")) continue;
                const sym = pair.slice(0, -4);
                if (!sidBySym[sym]) continue;
                const px = Number(it.lastPrice);
                if (!Number.isFinite(px) || px <= 0) continue;
                const op = Number(it.openPrice), hi = Number(it.highPrice), lo = Number(it.lowPrice);
                const pct = Number(it.priceChangePercent);
                const prev = Number.isFinite(op) && op > 0 ? op : (Number.isFinite(pct) && pct > -99.9 ? px / (1 + pct / 100) : px);
                localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(it.volume), Number(it.quoteVolume), "binance");
                gotThis++;
              }
            }
          } else if (srcName === "okx") {
            if (targetSyms.length <= 4) {
              await Promise.all(targetSyms.map(async (sym) => {
                if (crDeadline - monoNow() <= 300) return;
                try {
                  const u = `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(sym + "-USDT")}`;
                  const text = await this.guard.fetchText(u, Object.assign({}, reqBase, { sourceId: "okx", timeoutMs: getTo(1800) }));
                  const obj = JSON.parse(text);
                  const it = obj && Array.isArray(obj.data) && obj.data[0];
                  if (!it) return;
                  const px = Number(it.last);
                  if (!Number.isFinite(px) || px <= 0) return;
                  const op = Number(it.open24h), hi = Number(it.high24h), lo = Number(it.low24h);
                  const prev = Number.isFinite(op) && op > 0 ? op : px;
                  const pct = prev > 0 ? ((px - prev) / prev) * 100 : 0;
                  localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(it.vol24h), Number(it.volCcy24h), "okx");
                  gotThis++;
                } catch (e) { if (e && e.name === "AbortError") throw e; }
              }));
            } else {
              const text = await this.guard.fetchText("https://www.okx.com/api/v5/market/tickers?instType=SPOT", Object.assign({}, reqBase, { sourceId: "okx", timeoutMs: getTo(2220) }));
              const obj = JSON.parse(text);
              const rows = (obj && Array.isArray(obj.data)) ? obj.data : [];
              const missSet = new Set(targetSyms);
              for (const it of rows) {
                const inst = String((it && it.instId) || "").toUpperCase();
                if (!inst.endsWith("-USDT")) continue;
                const sym = inst.slice(0, -5);
                if (!missSet.has(sym)) continue;
                const px = Number(it.last);
                if (!Number.isFinite(px) || px <= 0) continue;
                const op = Number(it.open24h), hi = Number(it.high24h), lo = Number(it.low24h);
                const prev = Number.isFinite(op) && op > 0 ? op : px;
                const pct = prev > 0 ? ((px - prev) / prev) * 100 : 0;
                localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(it.vol24h), Number(it.volCcy24h), "okx");
                gotThis++;
              }
            }
          } else if (srcName === "gate") {
            if (targetSyms.length <= 4) {
              await Promise.all(targetSyms.map(async (sym) => {
                if (crDeadline - monoNow() <= 300) return;
                try {
                  const u = `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${encodeURIComponent(sym + "_USDT")}`;
                  const text = await this.guard.fetchText(u, Object.assign({}, reqBase, { sourceId: "gate", timeoutMs: getTo(1800) }));
                  const arr = JSON.parse(text);
                  const it = Array.isArray(arr) && arr[0];
                  if (!it) return;
                  const px = Number(it.last);
                  if (!Number.isFinite(px) || px <= 0) return;
                  const pct = Number(it.change_percentage);
                  const prev = (Number.isFinite(pct) && pct > -99.9) ? (px / (1 + pct / 100)) : px;
                  localOut[sidBySym[sym]] = buildQuote(sym, px, prev, Number(it.high_24h), Number(it.low_24h), prev, pct, Number(it.base_volume), Number(it.quote_volume), "gate");
                  gotThis++;
                } catch (e) { if (e && e.name === "AbortError") throw e; }
              }));
            } else {
              const text = await this.guard.fetchText("https://api.gateio.ws/api/v4/spot/tickers", Object.assign({}, reqBase, { sourceId: "gate", timeoutMs: getTo(2220) }));
              const arr = JSON.parse(text);
              const missSet = new Set(targetSyms);
              if (Array.isArray(arr)) {
                for (const it of arr) {
                  const pair = String((it && it.currency_pair) || "").toUpperCase();
                  if (!pair.endsWith("_USDT")) continue;
                  const sym = pair.slice(0, -5);
                  if (!missSet.has(sym)) continue;
                  const px = Number(it.last);
                  if (!Number.isFinite(px) || px <= 0) continue;
                  const pct = Number(it.change_percentage);
                  const prev = (Number.isFinite(pct) && pct > -99.9) ? (px / (1 + pct / 100)) : px;
                  localOut[sidBySym[sym]] = buildQuote(sym, px, prev, Number(it.high_24h), Number(it.low_24h), prev, pct, Number(it.base_volume), Number(it.quote_volume), "gate");
                  gotThis++;
                }
              }
            }
          } else if (srcName === "cryptocompare") {
            const url = `https://min-api.cryptocompare.com/data/pricemultifull?fsyms=${encodeURIComponent(targetSyms.join(","))}&tsyms=USDT`;
            const text = await this.guard.fetchText(url, Object.assign({}, reqBase, { sourceId: "cryptocompare", timeoutMs: getTo(2220) }));
            const obj = JSON.parse(text);
            const rawMap = (obj && obj.RAW) || {};
            for (const sym of targetSyms) {
              const node = rawMap[sym] && (rawMap[sym].USDT || rawMap[sym].USD);
              const px = Number(node && node.PRICE);
              if (!Number.isFinite(px) || px <= 0) continue;
              const op = Number(node.OPEN24HOUR), hi = Number(node.HIGH24HOUR), lo = Number(node.LOW24HOUR);
              const pct = Number(node.CHANGEPCT24HOUR);
              const prev = Number.isFinite(op) && op > 0 ? op : px;
              localOut[sidBySym[sym]] = buildQuote(sym, px, op, hi, lo, prev, pct, Number(node.VOLUME24HOUR), Number(node.VOLUME24HOURTO), "cryptocompare");
              gotThis++;
            }
          }
        } catch (e) {
          if (e && e.name === "AbortError") throw e;
        }
        return { srcName, localOut, elapsed: monoNow() - t0 };
      };
      // v20.5.0 Parallel Wave-1 (top 3 healthy sources raced concurrently, early-resolve once all syms populated) -> Wave-2
      const waves = [ranked.slice(0, 3), ranked.slice(3)];
      for (const wave of waves) {
        const missing = syms.filter((s) => !out[sidBySym[s]]);
        if (!missing.length || !wave.length) break;
        const remMs = crDeadline - monoNow();
        if (remMs <= 350) break;
        if (signal && signal.aborted) {
          const ae = new Error("Aborted"); ae.name = "AbortError"; throw ae;
        }
        await new Promise((resolve, reject) => {
          let settled = 0;
          let finished = false;
          const onAbort = () => {
            if (!finished) {
              finished = true;
              clearTimeout(timer);
              const ae = new Error("Aborted"); ae.name = "AbortError";
              reject(ae);
            }
          };
          const done = () => {
            if (!finished) {
              finished = true;
              clearTimeout(timer);
              if (signal) signal.removeEventListener("abort", onAbort);
              resolve();
            }
          };
          if (signal) signal.addEventListener("abort", onAbort, { once: true });
          const timer = setTimeout(done, Math.max(200, Math.round(crDeadline - monoNow())));
          for (const sn of wave) {
            probeOneSource(sn, missing.slice()).then(({ srcName, localOut, elapsed }) => {
              const keys = Object.keys(localOut || {});
              for (const k of keys) {
                if (!out[k]) out[k] = localOut[k];
              }
              this._markCryptoSource(srcName, keys.length > 0, elapsed);
              if (syms.every((s) => Boolean(out[sidBySym[s]]))) done();
            }).catch((err) => {
              if (err && err.name === "AbortError") { onAbort(); return; }
              this._markCryptoSource(sn, false, 0);
            }).finally(() => {
              settled++;
              if (settled >= wave.length) done();
            });
          }
        });
      }
      // Stale-cache fallback for any still-missing symbol so iOS boot/watchlist never stalls or goes blank
      for (const sym of syms) {
        const sid = sidBySym[sym];
        if (!out[sid] && this.quoteCache) {
          const oldHit = this.quoteCache.get(sid);
          if (oldHit && oldHit.quote && Number(oldHit.quote.price) > 0) {
            out[sid] = Object.assign({}, oldHit.quote, { _stale: true });
          }
        }
      }
      return out;
    }
    async fetchCryptoIntraday(secid, signal) {
      const p = parseSecid(secid);
      const sym = p.code.toUpperCase();
      const fmtHHMM = (tsMs) => {
        const d = new Date(tsMs + 8 * 3600 * 1000);
        return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
      };
      const buildOut = (rows, src) => {
        const points = [];
        let sumP = 0, cumPV = 0, cumV = 0;
        let lastTsMs = 0;
        for (const r of rows) {
          if (!Number.isFinite(r.close) || r.close <= 0) continue;
          const mv = (Number.isFinite(r.vol) && r.vol >= 0) ? r.vol : 0;
          sumP += r.close;
          cumV += mv;
          cumPV += (r.amt > 0 ? r.amt : r.close * mv);
          const avg = cumV > 0 ? (cumPV / cumV) : (sumP / (points.length + 1));
          if (Number.isFinite(r.ts) && r.ts > lastTsMs) lastTsMs = r.ts;
          points.push({ t: fmtHHMM(r.ts), p: r.close, avg: roundAdaptivePrice(avg, 1e6), v: mv, vol: mv });
        }
        const _r0Open = rows.length ? Number(rows[0].open) : NaN;
        const _r0Close = rows.length ? Number(rows[0].close) : NaN;
        const prevClose = (Number.isFinite(_r0Open) && _r0Open > 0) ? _r0Open : ((Number.isFinite(_r0Close) && _r0Close > 0) ? _r0Close : null);
        const tradeDate = lastTsMs > 0 ? marketDateStr("CRYPTO", new Date(lastTsMs)) : marketDateStr("CRYPTO");
        const metaC = resolveIntradayContractMeta({
          points,
          region: "CRYPTO",
          tradeDate,
          isOpen: true,
          source: src,
          prevClose,
        });
        return {
          secid: p.secid,
          date: metaC.trade_date,
          trade_date: metaC.trade_date,
          status: metaC.status,
          market_open: metaC.is_open,
          is_open: metaC.is_open,
          is_prev_day: metaC.is_prev_day,
          stale: metaC.stale,
          prev_close: metaC.prev_close,
          avg_price: metaC.avg_price,
          points,
          volume_unit: "coin",
          source: metaC.source,
          region: "CRYPTO",
        };
      };
      // Source 0 (CN-friendly): HTX 5m & OKX AWS 5m when not global_first
      const inDeadline = monoNow() + 4000;
      const getTo = (cap = 2220) => Math.min(cap, Math.max(700, Math.round(inDeadline - monoNow())));
      const mode = (typeof this.getCryptoSourceMode === "function") ? this.getCryptoSourceMode() : "auto";
      const order = mode === "global_first"
        ? ["binance", "okx", "htx", "okx_aws", "gate"]
        : ["htx", "okx_aws", "binance", "okx", "gate"];
      const probeIntra = async (srcName) => {
        if (inDeadline - monoNow() <= 350) return null;
        try {
          if (srcName === "htx") {
            for (const htxHost of ["https://api-aws.huobi.pro", "https://api.huobi.pro"]) {
              if (inDeadline - monoNow() <= 350) break;
              try {
                const url = `${htxHost}/market/history/kline?symbol=${encodeURIComponent(sym.toLowerCase() + "usdt")}&period=5min&size=288`;
                const text = await this.guard.fetchText(url, { sourceId: "htx", timeoutMs: getTo(2000), retries: 0, priority: "realtime", signal });
                const obj = JSON.parse(text);
                const arr = (obj && Array.isArray(obj.data)) ? obj.data.slice().reverse() : [];
                if (arr.length >= 10) {
                  const rows = arr.map((r) => ({ ts: Number(r.id) * 1000, open: Number(r.open), close: Number(r.close), vol: Number(r.amount) || 0, amt: Number(r.vol) || 0 }));
                  return buildOut(rows, "htx");
                }
              } catch (e) { if (e && e.name === "AbortError") throw e; }
            }
          } else if (srcName === "okx_aws") {
            const url = `https://aws.okx.com/api/v5/market/candles?instId=${encodeURIComponent(sym + "-USDT")}&bar=5m&limit=288`;
            const text = await this.guard.fetchText(url, { sourceId: "okx_aws", timeoutMs: getTo(2220), retries: 0, priority: "realtime", signal });
            const obj = JSON.parse(text);
            const arr = (obj && Array.isArray(obj.data)) ? obj.data.slice().reverse() : [];
            if (arr.length >= 10) {
              const rows = arr.map((r) => {
                const c = Number(r[4]), v = Number(r[5]) || 0, a7 = r.length >= 8 ? Number(r[7]) : NaN;
                return { ts: Number(r[0]), open: Number(r[1]), close: c, vol: v, amt: (Number.isFinite(a7) && a7 > 0) ? a7 : (Number.isFinite(c) ? c * v : 0) };
              });
              return buildOut(rows, "okx_aws");
            }
          } else if (srcName === "binance") {
            const url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(sym + "USDT")}&interval=5m&limit=288`;
            const text = await this.guard.fetchText(url, { sourceId: "binance", timeoutMs: getTo(2220), retries: 0, priority: "realtime", signal });
            const arr = JSON.parse(text);
            if (Array.isArray(arr) && arr.length >= 10) {
              const rows = arr.map((r) => ({ ts: Number(r[0]), open: Number(r[1]), close: Number(r[4]), vol: Number(r[5]) || 0, amt: Number(r[7]) || 0 }));
              return buildOut(rows, "binance");
            }
          } else if (srcName === "okx") {
            const url = `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(sym + "-USDT")}&bar=5m&limit=288`;
            const text = await this.guard.fetchText(url, { sourceId: "okx", timeoutMs: getTo(2220), retries: 0, priority: "realtime", signal });
            const obj = JSON.parse(text);
            const arr = (obj && Array.isArray(obj.data)) ? obj.data.slice().reverse() : [];
            if (arr.length >= 10) {
              const rows = arr.map((r) => {
                const c = Number(r[4]), v = Number(r[5]) || 0, a7 = r.length >= 8 ? Number(r[7]) : NaN;
                return { ts: Number(r[0]), open: Number(r[1]), close: c, vol: v, amt: (Number.isFinite(a7) && a7 > 0) ? a7 : (Number.isFinite(c) ? c * v : 0) };
              });
              return buildOut(rows, "okx");
            }
          } else if (srcName === "gate") {
            const url = `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${encodeURIComponent(sym + "_USDT")}&interval=5m&limit=288`;
            const text = await this.guard.fetchText(url, { sourceId: "gate", timeoutMs: getTo(2220), retries: 0, priority: "realtime", signal });
            const arr = JSON.parse(text);
            if (Array.isArray(arr) && arr.length >= 10) {
              const rows = arr.map((r) => ({ ts: Number(r[0]) * 1000, open: Number(r[5]), close: Number(r[2]), vol: Number(r[6]) || 0, amt: Number(r[1]) || 0 }));
              return buildOut(rows, "gate");
            }
          }
        } catch (e) {
          if (e && e.name === "AbortError") throw e;
        }
        return null;
      };
      // v20.5.0 Parallel Wave-1/Wave-2 racing (4.0s budget, first valid 5m series wins immediately)
      for (const wave of [order.slice(0, 3), order.slice(3)]) {
        if (!wave.length || inDeadline - monoNow() <= 350) break;
        if (signal && signal.aborted) { const ae = new Error("Aborted"); ae.name = "AbortError"; throw ae; }
        const winner = await new Promise((resolve, reject) => {
          let settled = 0;
          let finished = false;
          const onAbort = () => {
            if (!finished) { finished = true; clearTimeout(timer); const ae = new Error("Aborted"); ae.name = "AbortError"; reject(ae); }
          };
          const done = (val) => {
            if (!finished) { finished = true; clearTimeout(timer); if (signal) signal.removeEventListener("abort", onAbort); resolve(val || null); }
          };
          if (signal) signal.addEventListener("abort", onAbort, { once: true });
          const timer = setTimeout(() => done(null), Math.max(250, Math.round(inDeadline - monoNow())));
          for (const sn of wave) {
            probeIntra(sn).then((res) => {
              if (res && Array.isArray(res.points) && res.points.length >= 10) done(res);
            }).catch((err) => {
              if (err && err.name === "AbortError") onAbort();
            }).finally(() => {
              settled++;
              if (settled >= wave.length) done(null);
            });
          }
        });
        if (winner) return winner;
      }
      return {
        secid: p.secid,
        date: "",
        trade_date: "",
        status: "unavailable",
        market_open: false,
        is_open: false,
        is_prev_day: false,
        stale: true,
        prev_close: null,
        avg_price: null,
        points: [],
        source: null,
        region: "CRYPTO",
      };
    }
    async _tryLofOtcFallback(p, secid, forceRefresh) { if (!(((p.market === "0" && /^16\d{4}$/.test(p.code)) || (p.market === "1" && /^50\d{4}$/.test(p.code))) && typeof window !== "undefined" && window.HaoziOtcFundKit && typeof window.HaoziOtcFundKit.fetchOtcFundKline === "function")) return null; try { const r = await window.HaoziOtcFundKit.fetchOtcFundKline("of." + p.code, !!forceRefresh); return (r && Array.isArray(r.bars) && r.bars.length >= 20) ? Object.assign({}, r, { is_otc_fund: true, otc_fallback_from: secid }) : null; } catch (_) { return null; } }
    async getKline(rawSecid, preferredSource, forceRefresh, signal) {
      const p = parseSecid(rawSecid);
      const secid = p.secid;
      if (p.market === "of" && typeof window !== "undefined" && window.HaoziOtcFundKit) return await window.HaoziOtcFundKit.fetchOtcFundKline(secid, !!forceRefresh);
      this.klineRequests++;
      const cacheKey = `${preferredSource || "auto"}|${secid}`;
      const todayStr = marketDateStr(p.region);
      const myEpoch = this._cacheEpoch || 1;
      let cached = this.klineCache.get(cacheKey);
      // v25.3.1: Hydrate persisted per-stock K-line from IndexedDB on cold App restart (CN A-shares)
      let _persisted = null;
      if (!cached && p.region === "CN") {
        try {
          _persisted = await HaoziPoolKlineIDB.get(secid);
          if (_persisted && Array.isArray(_persisted.bars) && _persisted.bars.length >= 65) {
            const _cnInfo = _v25CnNowInfo();
            const _lastD = String((_persisted.bars[_persisted.bars.length - 1] || {}).date || "").slice(0, 10);
            const _ageMs = Date.now() - Number(_persisted.updated_ts || 0);
            let _postCloseOk = true;
            if (!_cnInfo.isLiveSess && _lastD === _cnInfo.todayStr && _cnInfo.hhmm >= 1505) {
              const _uTs = Number(_persisted.updated_ts || _persisted.ts || 0);
              if (Number.isFinite(_uTs) && _uTs > 1000000000000) {
                const _uBj = new Date(_uTs + 8 * 3600000);
                const _uDate = `${_uBj.getUTCFullYear()}-${String(_uBj.getUTCMonth() + 1).padStart(2, "0")}-${String(_uBj.getUTCDate()).padStart(2, "0")}`;
                const _uHhmm = _uBj.getUTCHours() * 100 + _uBj.getUTCMinutes();
                _postCloseOk = (_uDate === _cnInfo.todayStr && _uHhmm >= 1505);
              } else if (_persisted.updated_at) {
                const _uRaw = String(_persisted.updated_at);
                _postCloseOk = (_uRaw.slice(0, 10) === _cnInfo.todayStr && _uRaw.slice(11, 16) >= "15:05");
              } else {
                _postCloseOk = false;
              }
            }
            const _pAdj = (_persisted.adjusted !== false && _persisted.source !== "sina");
            if (_persisted.bars) _persisted.bars.adjusted = _pAdj;
            const _isFreshPersisted = Boolean(_pAdj && _lastD && _lastD >= _cnInfo.targetTradeDate && (_cnInfo.isLiveSess ? (_ageMs < 900000) : _postCloseOk));
            if (!forceRefresh && _isFreshPersisted) {
              const _restored = { ts: monoNow(), epoch: myEpoch, tradeDate: todayStr, bars: _persisted.bars, source: _persisted.source || "idb_cache", adjusted: _pAdj, postCloseSettled: Boolean(!_cnInfo.isLiveSess && _cnInfo.hhmm >= 1505 && _postCloseOk), _freshNetwork: false };
              this._lruSet(this.klineCache, cacheKey, _restored, 1800);
              this.klineCacheHits++;
              return _restored;
            }
            cached = { ts: 0, epoch: myEpoch, tradeDate: _lastD, bars: _persisted.bars, source: _persisted.source || "idb_cache", adjusted: _pAdj, _fromIdb: true };
            // [DO_NOT_DELETE] 跨日精确缺口增量 K 线拉取：仅请求 gapDays + 4 根重叠 bar，大幅节省流量与 5 源配额
            // [CONTRACT] 缺口 > 60 天或重叠比对触发除权跳变时自动退回全量前复权拉取
            // v25.3.1 P0-3 FIX: True cross-day exact-gap delta fetch (fetch only gapDays + 4 overlap bars + ex-dividend check)
            if (!forceRefresh && _lastD && _lastD < _cnInfo.targetTradeDate && _persisted.bars.length >= 120) {
              try {
                const _tMs = Date.parse(_cnInfo.targetTradeDate + "T00:00:00Z");
                const _lMs = Date.parse(_lastD + "T00:00:00Z");
                const _gapDays = (Number.isFinite(_tMs) && Number.isFinite(_lMs)) ? Math.max(1, Math.ceil((_tMs - _lMs) / 86400000)) : 5;
                if (_gapDays <= 60) {
                  const _incLim = Math.min(90, Math.max(6, _gapDays + 4));
                  let _incBars = null, _incSrc = "";
                  for (const _fnName of ["fetchKlineTencent", "fetchKlineEastmoney"]) {
                    try {
                      const _got = await this[_fnName](secid, signal, _incLim);
                      if (Array.isArray(_got) && _got.length >= 2) { _incBars = _got; _incSrc = _fnName.includes("Tencent") ? "tencent" : "eastmoney"; break; }
                    } catch (_) {}
                  }
                  if (_incBars && _incBars.length >= 2) {
                    const _cMap = new Map();
                    for (const _b of _persisted.bars) { if (_b && _b.date) _cMap.set(String(_b.date).slice(0, 10), _b); }
                    // [DO_NOT_DELETE] 重叠日收盘价 > 0.5% 偏差判定为除权/复权跳变（_exDiv），立即记录除权告警并放弃拼接
                    // [TROUBLESHOOTING] 触发 _v25RecordExDivAlert 后会在设置页提示核对持仓成本
                    let _exDiv = false, _overlapCnt = 0;
                    for (const _nb of _incBars) {
                      const _nd = String((_nb && _nb.date) || "").slice(0, 10);
                      const _oldB = _cMap.get(_nd);
                      if (_oldB && Number(_oldB.close) > 0 && Number(_nb.close) > 0) {
                        _overlapCnt++;
                        if (Math.abs(Number(_nb.close) - Number(_oldB.close)) / Number(_oldB.close) > 0.005) {
                          _exDiv = true;
                          _v25RecordExDivAlert(secid, _nd);
                          break;
                        }
                      }
                    }
                    if (!_exDiv && _overlapCnt >= 1) {
                      for (const _nb of _incBars) { if (_nb && _nb.date) _cMap.set(String(_nb.date).slice(0, 10), _nb); }
                      const _spliced = Array.from(_cMap.values()).sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(-320);
                      const _incEntry = { ts: monoNow(), epoch: myEpoch, tradeDate: todayStr, bars: _spliced, source: _incSrc || _persisted.source || "tencent", adjusted: true, postCloseSettled: Boolean(!_cnInfo.isLiveSess && _cnInfo.hhmm >= 1505), _freshNetwork: true, _incrementalDelta: true };
                      this._lruSet(this.klineCache, cacheKey, Object.assign({}, _incEntry, { _freshNetwork: false }), 1800);
                      HaoziPoolKlineIDB.put(secid, { secid, source: _incEntry.source, adjusted: true, updated_ts: Date.now(), bars: _spliced }).catch(() => {});
                      _v25RecordDynHolidayAnchor(secid, _spliced, _cnInfo);
                      return _incEntry;
                    }
                  }
                }
              } catch (_) {}
            }
          }
        } catch (_) {}
      }
      const _isUnadjCache = cached && (cached.source === "sina" || (cached.bars && cached.bars.adjusted === false));
      const _cnHitInfo = p.region === "CN" ? _v25CnNowInfo() : null;
      const _isPostCloseNow = Boolean(_cnHitInfo && !_cnHitInfo.isLiveSess && _cnHitInfo.hhmm >= 1505);
      const _isCnIdxLive = Boolean(_cnHitInfo && _cnHitInfo.isLiveSess && isIndexSecid(secid));
      const _coldTtlMs = _isCnIdxLive
        ? 90000
        : (_isUnadjCache ? 300000 : ((typeof window !== "undefined" && window.HaoziQuoteHub) ? 21600000 : 300000));
      const _ramPostCloseOk = !_isPostCloseNow || Boolean(cached && cached.postCloseSettled);
      if (!forceRefresh && cached && !cached._fromIdb && cached.epoch === myEpoch && cached.tradeDate === todayStr && _ramPostCloseOk && (monoNow() - cached.ts) < _coldTtlMs) {
        this.klineCacheHits++;
        cached._freshNetwork = false;
        this._lruSet(this.klineCache, cacheKey, cached, 1800);
        const _kHub = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
        const _liveQ = this.getLatestQuoteSnapshot ? this.getLatestQuoteSnapshot(secid) : null;
        if (_kHub && typeof _kHub.synthesizeTodayBarFromT0 === "function" && _liveQ && Array.isArray(cached.bars)) { const _sb = _kHub.synthesizeTodayBarFromT0(cached.bars, _liveQ, { market: p.region, code: secid, prevBars: cached.bars }); if (_sb && _sb !== cached.bars) { if (cached.bars.adjusted !== undefined) _sb.adjusted = cached.bars.adjusted; if (cached.bars.warnings !== undefined) _sb.warnings = cached.bars.warnings; } return Object.assign({}, cached, { bars: _sb }); }
        return cached;
      }
      if (!forceRefresh && this.inflightKline.has(cacheKey)) {
        const shared = this.inflightKline.get(cacheKey);
        return await raceWithSignal(shared, signal);
      }
      const myGen = forceRefresh
        ? ((this._klineGen.get(cacheKey) || 0) + 1)
        : (this._klineGen.get(cacheKey) || 0);
      if (forceRefresh) {
        this._lruSet(this._klineGen, cacheKey, myGen, 64);
        this.inflightKline.delete(cacheKey);
      }
      if (!this._klineFailUntil) this._klineFailUntil = new Map();
      if (!forceRefresh) {
        const _failRec = this._klineFailUntil.get(cacheKey);
        if (_failRec && _failRec.until > monoNow()) {
          throw new Error(_failRec.msg);
        }
      }
      const effSig = forceRefresh ? signal : null;
      const work = (async () => {
        if (p.region === "CRYPTO") {
          const _cHub = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
          const rawBars = await this.fetchCryptoKline(secid, effSig);
          const bars = (_cHub && typeof _cHub.sanitizeKlineBars === "function") ? _cHub.sanitizeKlineBars(rawBars, secid) : rawBars;
          const entry = {
            ts: monoNow(),
            epoch: myEpoch,
            tradeDate: marketDateStr("CRYPTO"),
            bars,
            source: bars._source || "binance",
            adjusted: true,
          };
          const cachedEntry = Object.assign({}, entry, { _freshNetwork: false });
          if ((this._klineGen.get(cacheKey) || 0) === myGen && (this._cacheEpoch || 1) === myEpoch) {
            this._lruSet(this.klineCache, cacheKey, cachedEntry, 1800);
          }
          return Object.assign({}, entry, { _freshNetwork: true });
        }
        const isCnEtfLike = p.region === "CN" && /^(?:50|51|52|53|56|58|15|16|180)\d{4}$/.test(p.code);
        let order = p.region === "US"
          ? ["tencent", "yahoo", "stooq", "eastmoney"]
          : p.region === "HK"
          ? ["tencent", "yahoo", "eastmoney", "stooq"]
          : (isCnEtfLike ? ["eastmoney", "tencent", "sina", "yahoo"] : ["tencent", "eastmoney", "sina", "yahoo"]);
        if (preferredSource && preferredSource !== "auto" && order.includes(preferredSource)) {
          order = [preferredSource, ...order.filter((x) => x !== preferredSource)];
        }
        const fetchers = { tencent: (s) => this.fetchKlineTencent(secid, s || effSig), yahoo: (s) => this.fetchKlineYahoo(secid, s || effSig), stooq: (s) => this.fetchKlineStooq(secid, s || effSig), eastmoney: (s) => this.fetchKlineEastmoney(secid, s || effSig), sina: (s) => this.fetchKlineSina(secid, s || effSig) };
        const _qHub = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
        if (_qHub && typeof _qHub.runSmartKline === "function") {
          const _kr = await _qHub.runSmartKline({ secid, preferredSource, fallbackOrder: order, fetchers, prevBars: forceRefresh ? null : (cached && Array.isArray(cached.bars) ? cached.bars : null), prevSource: forceRefresh ? "" : (cached ? (cached.source || "") : ""), forceRefresh: Boolean(forceRefresh), signal: effSig, lane: forceRefresh ? "P0" : "P1" });
          if (_kr && _kr.bars && _kr.bars.length >= 20) {
            this.activeSource = _kr.source || order[0];
            const _cnNowW1 = p.region === "CN" ? _v25CnNowInfo() : null;
            const entry = { ts: monoNow(), epoch: myEpoch, tradeDate: marketDateStr(p.region), bars: _kr.bars, source: this.activeSource, adjusted: _kr.bars.adjusted !== false, qfqAligned: Boolean(_kr.qfqAligned), postCloseSettled: Boolean(_cnNowW1 && !_cnNowW1.isLiveSess && _cnNowW1.hhmm >= 1505) };
            const _krAdjMem = (_kr.bars.adjusted !== false && this.activeSource !== "sina");
            const _prevMemAdj = Boolean(cached && cached.adjusted !== false && cached.source !== "sina" && Array.isArray(cached.bars) && cached.bars.length >= 20);
            if ((this._klineGen.get(cacheKey) || 0) === myGen && (this._cacheEpoch || 1) === myEpoch && (_krAdjMem || !_prevMemAdj)) this._lruSet(this.klineCache, cacheKey, Object.assign({}, entry, { _freshNetwork: false }), 1800);
            if (p.region === "CN" && Array.isArray(_kr.bars) && _kr.bars.length >= 65) {
              const _krAdj = (_kr.bars.adjusted !== false && this.activeSource !== "sina");
              if (_krAdj || !(_persisted && _persisted.adjusted !== false && _persisted.source !== "sina")) {
                HaoziPoolKlineIDB.put(secid, { secid, source: this.activeSource, adjusted: _krAdj, updated_ts: Date.now(), bars: _kr.bars.slice(-320) }).catch((e) => _v25DiagRecord("idb_put_kline", e));
              }
              _v25RecordDynHolidayAnchor(secid, _kr.bars);
            }
            return Object.assign({}, entry, { _freshNetwork: true });
          }
          const _lof1 = await this._tryLofOtcFallback(p, secid, forceRefresh); if (_lof1) return _lof1;
          throw new Error(`行情暂时获取失败（${(_kr && _kr.errors || []).map((e) => `${e.src}：${humanizeQuoteErr(e.err)}`).join("；") || "无可用数据源"}），请稍后下拉重试`);
        }
        const errors = [];
        for (const src of order) {
          try {
            const bars = await fetchers[src]();
            if (bars && bars.length >= 20) {
              this.activeSource = src;
              const _cnNowW2 = p.region === "CN" ? _v25CnNowInfo() : null;
              const entry = { ts: monoNow(), epoch: myEpoch, tradeDate: marketDateStr(p.region), bars, source: src, adjusted: bars.adjusted !== false, postCloseSettled: Boolean(_cnNowW2 && !_cnNowW2.isLiveSess && _cnNowW2.hhmm >= 1505) };
              const _bAdjMem = (bars.adjusted !== false && src !== "sina");
              const _prevMemAdj2 = Boolean(cached && cached.adjusted !== false && cached.source !== "sina" && Array.isArray(cached.bars) && cached.bars.length >= 20);
              if ((this._klineGen.get(cacheKey) || 0) === myGen && (this._cacheEpoch || 1) === myEpoch && (_bAdjMem || !_prevMemAdj2)) this._lruSet(this.klineCache, cacheKey, Object.assign({}, entry, { _freshNetwork: false }), 1800);
              if (p.region === "CN" && Array.isArray(bars) && bars.length >= 65) {
                const _bAdj = (bars.adjusted !== false && src !== "sina");
                if (_bAdj || !(_persisted && _persisted.adjusted !== false && _persisted.source !== "sina")) {
                  HaoziPoolKlineIDB.put(secid, { secid, source: src, adjusted: _bAdj, updated_ts: Date.now(), bars: bars.slice(-320) }).catch((e) => _v25DiagRecord("idb_put_kline", e));
                }
              }
              _v25RecordDynHolidayAnchor(secid, bars);
              return Object.assign({}, entry, { _freshNetwork: true });
            }
          } catch (err) { if (err && err.name === "AbortError") throw err; errors.push(`${src}：${humanizeQuoteErr(err)}`); }
        }
        const _lof2 = await this._tryLofOtcFallback(p, secid, forceRefresh); if (_lof2) return _lof2;
        const _errMsgAll = `行情暂时获取失败（${errors.join("；")}），请稍后下拉重试`;
        if (this._klineFailUntil) this._klineFailUntil.set(cacheKey, { until: monoNow() + 4000, msg: _errMsgAll });
        throw new Error(_errMsgAll);
      })();
      if (!forceRefresh) {
        this.inflightKline.set(cacheKey, work);
        const cleanupInflight = () => {
          if (this.inflightKline.get(cacheKey) === work) {
            this.inflightKline.delete(cacheKey);
          }
        };
        work.then(cleanupInflight, cleanupInflight);
      }
      return await raceWithSignal(work, signal);
    }
    // Batch quotes: Eastmoney ulist.np (chunked <=25, usMarketMap mapping, d.f13 != null guard, missing US 106/107 probe)
    async fetchQuotesEastmoneyBatch(secids, signal, opts) {
      const out = {};
      const forceRef = Boolean(opts && opts.forceRefresh);
      if (!secids.length) return out;
      const codeMap = new Map();
      const triedMarkets = new Map();
      const _emCodeKey = (p) => (p.region === "CN" ? `${p.market}.${p.code.toUpperCase()}` : `${p.region}:${p.code.toUpperCase()}`);
      for (const s of secids) {
        const p = parseSecid(s);
        codeMap.set(_emCodeKey(p), s);
        if (p.region === "US" && p.market !== "100" && p.market !== "124") triedMarkets.set(s, new Set());
      }
      const runBatch = async (emList, origBatch) => {
        if (!emList.length) return;
        try {
          const joined = emList.join(",");
          const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?np=1&fltt=2&invt=2&ut=bd1d9ddb04089700cf9c27f6f7426281&fields=f2,f3,f4,f5,f6,f7,f8,f9,f12,f13,f14,f15,f16,f17,f18,f20,f21,f23,f100,f115,f124&secids=${encodeURIComponent(joined)}`;
          const text = await this.guard.fetchText(url, {
            sourceId: "eastmoney",
            encoding: "utf-8",
            timeoutMs: 7000,
            ignoreCooldown: forceRef,
            noDedup: forceRef,
            signal,
            headers: { Referer: "https://quote.eastmoney.com/" },
          });
          const obj = JSON.parse(text);
          const diff = obj && obj.data && obj.data.diff;
          const rows = Array.isArray(diff) ? diff : (diff && typeof diff === "object" ? Object.values(diff) : []);
          const tsStr = cnTimeStr();
          for (const d of rows) {
            if (!d || d.f12 == null || d.f13 == null) continue;
            const rawPxEm = toPosNum(d.f2, 0);
            const prevEm = toPosNum(d.f18, rawPxEm);
            const px = rawPxEm || prevEm;
            if (!px) continue;
            const isSuspEm = rawPxEm === 0 && prevEm > 0;
            const parsedRaw = parseSecid(`${d.f13}.${d.f12}`);
            if (parsedRaw.region === "US" && (parsedRaw.market === "105" || parsedRaw.market === "106" || parsedRaw.market === "107")) {
              setUsMarket(parsedRaw.code.toUpperCase(), parsedRaw.market);
            }
            const rawSid = parsedRaw.secid;
            const targetSid = origBatch.includes(rawSid) ? rawSid : (codeMap.get(_emCodeKey(parsedRaw)) || rawSid);
            const rawAmtF6 = toNumOr(d.f6, null);
            const rawTs124 = toPosNum(d.f124, 0);
            const qDate = rawTs124 > 1e9 ? marketDateStr(parsedRaw.region, new Date(rawTs124 * 1000)) : marketDateStr(parsedRaw.region);
            const rawF3 = toNumOr(d.f3, null);
            const rawF4 = toNumOr(d.f4, null);
            const calcChgEm = prevEm > 0 ? Math.round((px - prevEm) * 1000) / 1000 : 0;
            const calcPctEm = prevEm > 0 ? Math.round(((px / prevEm) - 1) * 10000) / 100 : 0;
            const finalPctEm = isSuspEm ? 0 : (rawF3 !== null ? rawF3 : calcPctEm);
            const finalChgEm = isSuspEm ? 0 : (rawF4 !== null ? rawF4 : calcChgEm);
            out[targetSid] = {
              secid: targetSid,
              code: parsedRaw.code,
              name: isRealStockName(d.f14, parsedRaw.code) ? String(d.f14).trim() : parsedRaw.code,
              price: px,
              change_pct: finalPctEm,
              change: finalChgEm,
              high: toPosNum(d.f15, px),
              low: toPosNum(d.f16, px),
              open: toPosNum(d.f17, px),
              prev_close: prevEm,
              suspended: isSuspEm,
              volume: Math.max(0, toNumOr(d.f5, 0)),
              volume_unit: parsedRaw.region === "CN" ? "lot" : "share",
              date: qDate,
              amount: (rawAmtF6 !== null && rawAmtF6 >= 0) ? Math.round(rawAmtF6 * 100) / 100 : null,
              amount_yi: (rawAmtF6 !== null && rawAmtF6 >= 0) ? Math.round((rawAmtF6 / 1e8) * 100) / 100 : null,
              amplitude: toNumOr(d.f7, null),
              turnover: toNumOr(d.f8, null),
              pe_ttm: toNumOr(d.f115 != null ? d.f115 : d.f9, null),
              total_cap_yi: toPosNum(d.f20, null) !== null ? Math.round((Number(d.f20) / 1e8) * 100) / 100 : null,
              float_cap_yi: toPosNum(d.f21, null) !== null ? Math.round((Number(d.f21) / 1e8) * 100) / 100 : null,
              pb: toNumOr(d.f23, null),
              industry: (d.f100 != null && String(d.f100).trim() !== "" && String(d.f100).trim() !== "-") ? String(d.f100).trim() : null,
              currency: parsedRaw.region === "US" ? "USD" : (parsedRaw.region === "HK" ? "HKD" : (parsedRaw.secid.startsWith("1.900") ? "USD" : (parsedRaw.secid.startsWith("0.200") ? "HKD" : "CNY"))),
              timestamp: tsStr,
              source: "eastmoney",
            };
          }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
        }
      };
      for (const batch of chunkArray(secids, 25)) {
        const emList = batch.map((s) => {
          const p = parseSecid(s);
          if (p.region === "US" && p.market !== "100" && p.market !== "124") {
            const m = usMarketMap.get(p.code.toUpperCase()) || p.market;
            triedMarkets.get(s).add(m);
            return toEastmoneySecid(s, m);
          }
          return toEastmoneySecid(s);
        });
        await runBatch(emList, batch);
      }
      // Probe alternative US exchanges (106 NYSE / 107 AMEX / 105 NASDAQ) for any missing US quotes
      for (const altMkt of ["106", "107", "105"]) {
        const missingUS = secids.filter((s) => {
          if (out[s]) return false;
          const tried = triedMarkets.get(s);
          return tried && !tried.has(altMkt);
        });
        if (!missingUS.length) continue;
        for (const batch of chunkArray(missingUS, 25)) {
          const emList = batch.map((s) => {
            triedMarkets.get(s).add(altMkt);
            return toEastmoneySecid(s, altMkt);
          });
          await runBatch(emList, batch);
        }
      }
      return out;
    }
    // Batch quotes: Tencent qt.gtimg.cn (chunked <=25, empty-string guard, market-aware fundamentals)
    async fetchQuotesTencentBatch(secids, signal, opts) {
      const out = {};
      const forceRef = Boolean(opts && opts.forceRefresh);
      if (!secids.length) return out;
      for (const batch of chunkArray(secids, 25)) {
        const symMap = new Map();
        const syms = [];
        for (const s of batch) {
          const t = toTencentSym(s);
          const tl = t.toLowerCase();
          symMap.set(tl, s);
          symMap.set(tl.replace(/\./g, "_"), s);
          syms.push(t);
        }
        const urls = [
          `https://qt.gtimg.cn/q=${syms.join(",")}`,
          `https://sqt.gtimg.cn/q=${syms.join(",")}`,
        ];
        let text = "";
        for (const u of urls) {
          try {
            text = await this.guard.fetchText(u, {
              sourceId: "tencent",
              encoding: "gb18030",
              timeoutMs: 5500,
              priority: "realtime",
              ignoreCooldown: forceRef,
              noDedup: forceRef,
              signal,
              headers: { Referer: "https://gu.qq.com/" },
            });
            if (text && text.includes("~")) break;
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
          }
        }
        if (!text) continue;
        const tsStr = cnTimeStr();
        const qtRe = /v_([^=\s]+)="([^"]*)"/g;
        let m;
        while ((m = qtRe.exec(text)) !== null) {
          const rawKey = m[1].trim().toLowerCase();
          const baseKey = rawKey.replace(/\.[a-z]+$/, "");
          const sid = symMap.get(rawKey) || symMap.get(baseKey);
          if (!sid) continue;
          const f = m[2].split("~");
          if (f.length < 35) continue;
          const rawPrice = toPosNum(f[3], 0);
          const prev = toPosNum(f[4], rawPrice);
          const price = rawPrice || prev;
          if (!price) continue;
          const isSusp = rawPrice === 0 && prev > 0;
          const open = toPosNum(f[5], price);
          const high = toPosNum(f[33], price);
          const low = toPosNum(f[34], price);
          const calcChgTx = prev > 0 ? Math.round((price - prev) * 1000) / 1000 : 0;
          const calcPctTx = prev > 0 ? Math.round(((price / prev) - 1) * 10000) / 100 : 0;
          let chg = isSusp ? 0 : toNumOr(f[31], calcChgTx);
          let chgPct = isSusp ? 0 : toNumOr(f[32], calcPctTx);
          if (!isSusp && prev > 0 && Math.abs(chgPct - calcPctTx) > 0.5) {
            chgPct = calcPctTx;
            chg = calcChgTx;
          }
          const region = parseSecid(sid).region;
          const rawDt = String(f[30] || "").trim();
          let qDate = "";
          const dm8 = /^(\d{4})(\d{2})(\d{2})/.exec(rawDt);
          const dmDash = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(rawDt);
          if (dm8) qDate = Quant.normDateStr(`${dm8[1]}-${dm8[2]}-${dm8[3]}`);
          else if (dmDash) qDate = Quant.normDateStr(`${dmDash[1]}-${dmDash[2]}-${dmDash[3]}`);
          if (!qDate) qDate = marketDateStr(region);
          if (!(price > 0) || prev < 0 || open < 0 || high < 0 || low < 0) continue;
          const parsedCode = parseSecid(sid).code;
          const isStarBoard = region === "CN" && (parsedCode.startsWith("688") || parsedCode.startsWith("689"));
          const rawVolTx = Math.max(0, toNumOr(region !== "CN" ? (f[36] || f[6]) : f[6], 0));
          const rawAmtFieldTx = toNumOr(f[37], null);
          const txAmtCcy = (rawAmtFieldTx !== null && rawAmtFieldTx >= 0)
            ? Math.round((region === "CN" ? rawAmtFieldTx * 10000 : rawAmtFieldTx) * 100) / 100
            : (rawVolTx > 0 ? Math.round(rawVolTx * ((region === "CN" && !isStarBoard) ? 100 : 1) * price * 100) / 100 : null);
          const normVolTx = isStarBoard ? Math.round(rawVolTx / 100) : rawVolTx;
          const volUnit = region === "CN" ? "lot" : "share";
          out[sid] = {
            secid: sid,
            code: parsedCode,
            name: isRealStockName(f[1], parsedCode) ? String(f[1]).trim() : parsedCode,
            price,
            prev_close: prev,
            open,
            high,
            low,
            volume: normVolTx,
            volume_unit: volUnit,
            date: qDate,
            change: chg,
            change_pct: chgPct,
            pe_ttm: toNumOr(f[39], null),
            pb: region === "CN" ? toNumOr(f[46], null) : (region === "US" ? toNumOr(f[51], null) : null),
            total_cap_yi: toNumOr(f[45], null),
            float_cap_yi: region === "CN" ? toNumOr(f[44], null) : null,
            turnover: toNumOr(f[38], null),
            amount: txAmtCcy,
            amount_yi: (txAmtCcy !== null && txAmtCcy >= 0) ? Math.round((txAmtCcy / 1e8) * 100) / 100 : null,
            amplitude: toNumOr(f[43], null),
            currency: region === "US" ? "USD" : (region === "HK" ? "HKD" : (sid.startsWith("1.900") ? "USD" : (sid.startsWith("0.200") ? "HKD" : "CNY"))),
            suspended: isSusp,
            timestamp: tsStr,
            source: "tencent",
          };
        }
      }
      return out;
    }
    // Sina US Real-Time Quotes (fixes . vs - symbol rule + prev_close f[26] + chunked <=25)
    async fetchQuotesSinaUS(secids, signal, opts) {
      const out = {};
      const forceRef = Boolean(opts && opts.forceRefresh);
      const usIds = secids.filter((s) => parseSecid(s).region === "US");
      if (!usIds.length) return out;
      for (const batch of chunkArray(usIds, 25)) {
        try {
        const symMap = new Map();
        const qList = [];
        for (const s of batch) {
          const _ga = GLOBAL_INDEX_ALIAS[String(s).trim().toUpperCase()];
          const key = (_ga && _ga.sina) ? _ga.sina.toLowerCase() : `gb_${parseSecid(s).code.toLowerCase().replace(/[._-]/g, "$")}`;
          symMap.set(key, s);
          qList.push(encodeURIComponent(key));
        }
        const url = `https://hq.sinajs.cn/list=${qList.join(",")}`;
        const text = await this.guard.fetchText(url, {
          sourceId: "sina",
          encoding: "gb18030",
          timeoutMs: 5500,
          priority: "realtime",
          ignoreCooldown: forceRef,
          noDedup: forceRef,
          signal,
          headers: { Referer: "https://finance.sina.com.cn" },
        });
        const tsStr = cnTimeStr();
        const lineRe = /hq_str_([^=\s]+)\s*=\s*"([^"]*)"/g;
        let m;
        while ((m = lineRe.exec(text)) !== null) {
          const sid = symMap.get(m[1].trim().toLowerCase());
          if (!sid) continue;
          const f = m[2].split(",");
          if (f.length < 8) continue;
          // Anchor on YYYY-MM-DD date column (f[priceIdx + 2]) to prevent column shift on commas or suspended 0.00 prices
          let priceIdx = -1;
          for (let idx = 1; idx < Math.min(f.length - 6, 8); idx++) {
            if (/\d{4}-\d{2}-\d{2}/.test(f[idx + 2] || "") && Number.isFinite(Number(f[idx + 1]))) {
              priceIdx = idx;
              break;
            }
          }
          if (priceIdx < 0) continue;
          const rawPriceSu = toPosNum(f[priceIdx], 0);
          const rawChgSu = toNumOr(f[priceIdx + 3], null);
          let prevClose = f.length > priceIdx + 25 ? toPosNum(f[priceIdx + 25], 0) : 0;
          if (!prevClose && rawPriceSu > 0 && rawChgSu !== null && (rawPriceSu - rawChgSu) > 0) {
            prevClose = Math.round((rawPriceSu - rawChgSu) * 10000) / 10000;
          }
          const price = rawPriceSu || prevClose;
          if (!price) continue;
          if (!prevClose) prevClose = price;
          const isSuspSu = rawPriceSu === 0 && prevClose > 0;
          const parsedName = f.slice(0, priceIdx).join(",").trim();
          const rawBjTs = String(f[priceIdx + 2] || "").trim();
          let qDate = marketDateStr("US");
          const bjFull = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2}:\d{2})/.exec(rawBjTs);
          if (bjFull) {
            const bjDt = new Date(`${bjFull[1]}T${bjFull[2].padStart(2, "0")}:${bjFull[3]}+08:00`);
            if (Number.isFinite(bjDt.getTime())) qDate = marketDateStr("US", bjDt);
          } else {
            const dtMatch = /(\d{4}-\d{2}-\d{2})/.exec(rawBjTs);
            if (dtMatch && Quant.normDateStr(dtMatch[1])) qDate = Quant.normDateStr(dtMatch[1]);
          }
          const qVol = f.length > priceIdx + 9 ? Math.max(0, toNumOr(f[priceIdx + 9], 0)) : 0;
          const rawPctSu = toNumOr(f[priceIdx + 1], null);
          const calcPctSu = prevClose > 0 ? Math.round(((price / prevClose) - 1) * 10000) / 100 : 0;
          out[sid] = {
            secid: sid,
            code: parseSecid(sid).code,
            name: parsedName || parseSecid(sid).code,
            price,
            prev_close: prevClose,
            open: toPosNum(f[priceIdx + 4], price),
            high: toPosNum(f[priceIdx + 5], price),
            low: toPosNum(f[priceIdx + 6], price),
            volume: qVol,
            volume_unit: "share",
            amount: (qVol > 0 && price > 0) ? Math.round(qVol * price * 100) / 100 : null,
            amount_yi: (qVol > 0 && price > 0) ? Math.round((qVol * price / 1e8) * 100) / 100 : null,
            date: qDate,
            suspended: isSuspSu,
            change: isSuspSu ? 0 : (rawChgSu !== null ? rawChgSu : Math.round((price - prevClose) * 1000) / 1000),
            change_pct: isSuspSu ? 0 : (rawPctSu !== null ? rawPctSu : calcPctSu),
            currency: "USD",
            timestamp: tsStr,
            source: "sina",
          };
        }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
        }
      }
      return out;
    }
    // v18.5.0: Full Sina batch quotes (A-share sh/sz/bj + HK rt_hk + US gb_)
    async fetchQuotesSinaBatch(secids, signal, opts) {
      const out = {};
      const forceRef = Boolean(opts && opts.forceRefresh);
      if (!secids.length) return out;
      const usList = [];
      const cnHkList = [];
      for (const s of secids) {
        const p = parseSecid(s);
        if (p.region === "US") usList.push(s);
        else cnHkList.push(s);
      }
      if (usList.length) {
        const usRes = await this.fetchQuotesSinaUS(usList, signal, opts).catch(() => ({}));
        Object.assign(out, usRes);
      }
      if (!cnHkList.length) return out;
      const tsStr = cnTimeStr();
      for (const batch of chunkArray(cnHkList, 25)) {
        const symMap = new Map();
        const qList = [];
        for (const s of batch) {
          const p = parseSecid(s);
          const ga = GLOBAL_INDEX_ALIAS[String(s).trim().toUpperCase()];
          let key = "";
          if (ga && ga.sina) key = ga.sina.toLowerCase();
          else if (p.region === "HK") {
            if (!/^\d{1,5}$/.test(p.code)) continue;
            key = `rt_hk${p.code.padStart(5, "0")}`;
          } else if (p.region === "CN") {
            const pfx = /^(8|4|92)/.test(p.code) ? "bj" : (p.market === "1" ? "sh" : "sz");
            key = `${pfx}${p.code}`;
          }
          if (!key) continue;
          symMap.set(key, { sid: s, p });
          qList.push(encodeURIComponent(key));
        }
        if (!qList.length) continue;
        try {
          const url = `https://hq.sinajs.cn/list=${qList.join(",")}`;
          const text = await this.guard.fetchText(url, {
            sourceId: "sina",
            encoding: "gb18030",
            timeoutMs: 5500,
            retries: 1,
            noDedup: true,
            priority: "realtime",
            signal,
            headers: { Referer: "https://finance.sina.com.cn" },
          });
          const lineRe = /hq_str_([^=\s]+)\s*=\s*"([^"]*)"/g;
          let m;
          while ((m = lineRe.exec(text)) !== null) {
            const rawKey = m[1].trim().toLowerCase();
            const item = symMap.get(rawKey);
            if (!item || !m[2]) continue;
            const { sid, p } = item;
            const f = m[2].split(",");
            if (rawKey.startsWith("rt_hk")) {
              if (f.length < 18) continue;
              const rawPx = toPosNum(f[6], 0);
              const prev = toPosNum(f[3], rawPx);
              const price = rawPx || prev;
              if (!price) continue;
              const isSusp = rawPx === 0 && prev > 0;
              const calcChg = prev > 0 ? Math.round((price - prev) * 1000) / 1000 : 0;
              const calcPct = prev > 0 ? Math.round(((price / prev) - 1) * 10000) / 100 : 0;
              const qDate = Quant.normDateStr(String(f[17] || "").replace(/\//g, "-")) || marketDateStr("HK");
              const rawAmt = toNumOr(f[11], null);
              const rawNm = isRealStockName(f[1], p.code) ? f[1].trim() : (isRealStockName(f[0], p.code) ? f[0].trim() : p.code);
              out[sid] = {
                secid: sid, code: p.code, name: rawNm,
                price, prev_close: prev,
                open: toPosNum(f[2], price), high: toPosNum(f[4], price), low: toPosNum(f[5], price),
                volume: Math.max(0, toNumOr(f[12], 0)), volume_unit: "share",
                amount: (rawAmt !== null && rawAmt >= 0) ? Math.round(rawAmt * 100) / 100 : null,
                amount_yi: (rawAmt !== null && rawAmt >= 0) ? Math.round((rawAmt / 1e8) * 100) / 100 : null,
                date: qDate, suspended: isSusp,
                change: isSusp ? 0 : toNumOr(f[7], calcChg),
                change_pct: isSusp ? 0 : toNumOr(f[8], calcPct),
                currency: "HKD", timestamp: tsStr, fetchedAtMs: Date.now(), source: "sina",
              };
            } else {
              if (f.length < 31) continue;
              const rawPx = toPosNum(f[3], 0);
              const prev = toPosNum(f[2], rawPx);
              const price = rawPx || prev;
              if (!(price > 0) || prev < 0) continue;
              const openPx = toPosNum(f[1], price);
              const highPx = toPosNum(f[4], price);
              const lowPx = toPosNum(f[5], price);
              if (openPx < 0 || highPx < 0 || lowPx < 0) continue;
              const isSusp = rawPx === 0 && prev > 0;
              const chg = isSusp ? 0 : Math.round((price - prev) * 1000) / 1000;
              const chgPct = isSusp ? 0 : (prev > 0 ? Math.round(((price / prev) - 1) * 10000) / 100 : 0);
              const rawVol = Math.max(0, toNumOr(f[8], 0));
              const isStar = p.code.startsWith("688") || p.code.startsWith("689");
              const rawAmt = toNumOr(f[9], null);
              const qDate = Quant.normDateStr(String(f[30] || "").trim()) || marketDateStr("CN");
              const rawNm = isRealStockName(f[0], p.code) ? f[0].trim() : p.code;
              out[sid] = {
                secid: sid, code: p.code, name: rawNm,
                price, prev_close: prev,
                open: openPx, high: highPx, low: lowPx,
                volume: Math.round(rawVol / 100),
                volume_unit: "lot",
                amount: (rawAmt !== null && rawAmt >= 0) ? Math.round(rawAmt * 100) / 100 : (rawVol > 0 ? Math.round(rawVol * price * 100) / 100 : null),
                amount_yi: (rawAmt !== null && rawAmt >= 0) ? Math.round((rawAmt / 1e8) * 100) / 100 : (rawVol > 0 ? Math.round((rawVol * price / 1e8) * 100) / 100 : null),
                date: qDate, suspended: isSusp, change: chg, change_pct: chgPct,
                currency: sid.startsWith("1.900") ? "USD" : (sid.startsWith("0.200") ? "HKD" : "CNY"),
                timestamp: tsStr, fetchedAtMs: Date.now(), source: "sina",
              };
            }
          }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
        }
      }
      return out;
    }
    // v18.5.0: Stooq EOD quote adapter for US/HK
    async fetchQuotesStooq(secids, signal) {
      const out = {};
      const targets = secids.filter((s) => Boolean(toStooqSym(s)));
      if (!targets.length) return out;
      const tsStr = cnTimeStr();
      let cursor = 0;
      const worker = async () => {
        while (cursor < targets.length) {
          if (signal && signal.aborted) throw makeAbortError();
          const sid = targets[cursor++];
          const p = parseSecid(sid);
          try {
            const bars = await this.fetchKlineStooq(sid, signal);
            if (!Array.isArray(bars) || !bars.length) continue;
            const last = bars[bars.length - 1];
            const prev = bars.length > 1 ? bars[bars.length - 2] : last;
            const price = toPosNum(last.close, 0);
            if (!price) continue;
            const pc = toPosNum(prev.close, price);
            out[sid] = {
              secid: sid, code: p.code, name: p.code,
              price, prev_close: pc,
              open: toPosNum(last.open, price), high: toPosNum(last.high, price), low: toPosNum(last.low, price),
              volume: Math.max(0, toNumOr(last.volume, 0)), volume_unit: "share",
              amount: (Number(last.amount) > 0) ? Math.round(Number(last.amount) * 100) / 100 : ((toNumOr(last.volume, 0) > 0) ? Math.round(toNumOr(last.volume, 0) * price * 100) / 100 : null),
              amount_yi: (Number(last.amount) > 0) ? Math.round((Number(last.amount) / 1e8) * 100) / 100 : ((toNumOr(last.volume, 0) > 0) ? Math.round((toNumOr(last.volume, 0) * price / 1e8) * 100) / 100 : null),
              date: last.date, is_eod_only: true,
              change: Math.round((price - pc) * 1000) / 1000,
              change_pct: pc > 0 ? Math.round(((price / pc) - 1) * 10000) / 100 : 0,
              currency: p.region === "US" ? "USD" : "HKD",
              timestamp: tsStr, fetchedAtMs: Date.now(), source: "stooq",
            };
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, targets.length) }, () => worker()));
      return out;
    }
    // Lightweight Yahoo v8 chart meta.regularMarketPrice (supports US/HK/CN .SS/.SZ)
    async fetchQuotesYahooFallback(secids, signal) {
      const out = {};
      const targets = secids.filter((s) => Boolean(toYahooSym(s)));
      if (!targets.length) return out;
      const tsStr = cnTimeStr();
      let cursor = 0;
      const worker = async () => {
        while (cursor < targets.length) {
          if (signal && signal.aborted) throw makeAbortError();
          const sid = targets[cursor++];
          const p = parseSecid(sid);
          const ySym = toYahooSym(sid);
          if (!ySym) continue;
          const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?range=5d&interval=1d`;
          try {
            const text = await this.guard.fetchText(url, {
              sourceId: "yahoo",
              encoding: "utf-8",
              timeoutMs: 5000,
              retries: 1,
              signal,
              headers: { Accept: "application/json" },
            });
            const obj = JSON.parse(text);
            const res0 = obj && obj.chart && obj.chart.result && obj.chart.result[0];
            const meta = res0 && res0.meta;
            const price = toPosNum(meta && meta.regularMarketPrice, 0);
            if (!price) continue;
            const mktTime = toPosNum(meta.regularMarketTime, 0);
            const gmtOff = toNumOr(meta.gmtoffset, 0);
            const qDate = mktTime > 0
              ? new Date((mktTime + gmtOff) * 1000).toISOString().slice(0, 10)
              : marketDateStr(p.region);
            let prev = toPosNum(meta.previousClose, 0);
            if (!prev) {
              const tsArr = (res0 && Array.isArray(res0.timestamp)) ? res0.timestamp : [];
              const qArr = (res0 && res0.indicators && Array.isArray(res0.indicators.quote) && res0.indicators.quote[0] && Array.isArray(res0.indicators.quote[0].close))
                ? res0.indicators.quote[0].close : [];
              for (let ci = Math.min(tsArr.length, qArr.length) - 1; ci >= 0; ci--) {
                const cVal = toPosNum(qArr[ci], 0);
                if (!cVal) continue;
                const _cMs = (Number(tsArr[ci]) + gmtOff) * 1000;
                if (!Number.isFinite(_cMs)) continue;
                const _cDt = new Date(_cMs);
                if (isNaN(_cDt.getTime())) continue;
                const cDate = _cDt.toISOString().slice(0, 10);
                if (cDate < qDate) { prev = cVal; break; }
              }
            }
            if (!prev) prev = toPosNum(meta.chartPreviousClose, price);
            const chg = Math.round((price - prev) * 1000) / 1000;
            const chgPct = prev > 0 ? Math.round(((price / prev) - 1) * 10000) / 100 : 0;
            out[sid] = {
              secid: sid,
              code: p.code,
              name: String(meta.shortName || meta.longName || p.code),
              price,
              prev_close: prev,
              open: toPosNum(meta.regularMarketOpen, price),
              high: toPosNum(meta.regularMarketDayHigh, price),
              low: toPosNum(meta.regularMarketDayLow, price),
              volume: p.region === "CN" ? Math.round(Math.max(0, toNumOr(meta.regularMarketVolume, 0)) / 100) : Math.max(0, toNumOr(meta.regularMarketVolume, 0)),
              volume_unit: p.region === "CN" ? "lot" : "share",
              amount: (() => { const rv = Math.max(0, toNumOr(meta.regularMarketVolume, 0)); return rv > 0 ? Math.round(rv * price * 100) / 100 : null; })(),
              amount_yi: (() => { const rv = Math.max(0, toNumOr(meta.regularMarketVolume, 0)); return rv > 0 ? Math.round((rv * price / 1e8) * 100) / 100 : null; })(),
              date: qDate,
              change: chg,
              change_pct: chgPct,
              currency: meta.currency || (p.region === "US" ? "USD" : (p.region === "HK" ? "HKD" : "CNY")),
              timestamp: tsStr,
              source: "yahoo",
            };
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
          }
        }
      };
      const nWorkers = Math.min(4, targets.length);
      await Promise.all(Array.from({ length: nWorkers }, () => worker()));
      return out;
    }
    setQuoteSnapshot(sid, quote, opts) {
      const normSid = parseSecid(String(sid || "")).secid;
      if (!normSid || !quote || typeof quote !== "object") return null;
      const px = Number(quote.price);
      if (!Number.isFinite(px) || px <= 0) return null;
      const curEpoch = this._cacheEpoch || 1;
      const epoch = (opts && Number.isFinite(opts.epoch)) ? opts.epoch : curEpoch;
      if (epoch !== curEpoch) return null;
      const fetchedAtMs = (Number.isFinite(Number(quote.fetchedAtMs)) && Number(quote.fetchedAtMs) > 0)
        ? Number(quote.fetchedAtMs)
        : Date.now();
      if (!quote.fetchedAtMs) quote.fetchedAtMs = fetchedAtMs;
      const force = Boolean(opts && opts.force);
      const prevHit = this.quoteCache.get(normSid);
      const prevTs = (prevHit && prevHit.epoch === epoch && prevHit.quote && prevHit.quote.fetchedAtMs)
        ? prevHit.quote.fetchedAtMs
        : 0;
      if (!prevTs || force || fetchedAtMs >= prevTs) {
        this._lruSet(this.quoteCache, normSid, { ts: monoNow(), epoch, fetchedAtMs, quote }, 300);
      }
      return quote;
    }
    getLatestQuoteSnapshot(sid, maxAgeMs = 60000) {
      const normSid = parseSecid(String(sid || "")).secid;
      if (!normSid) return null;
      const hit = this.quoteCache.get(normSid);
      if (!hit || !hit.quote) return null;
      if (hit.epoch !== (this._cacheEpoch || 1)) return null;
      if (Number.isFinite(maxAgeMs) && maxAgeMs > 0 && (monoNow() - hit.ts) >= maxAgeMs) return null;
      this._lruSet(this.quoteCache, normSid, hit, 300);
      return hit.quote;
    }
    async getQuotes(secids, preferredSource, signal, forceRefresh) {
      const list = Array.from(new Set(secids.filter(Boolean).map((s) => parseSecid(s).secid)));
      const out = {};
      if (!list.length) return out;
      const myQuoteEpoch = this._cacheEpoch || 1;
      if (forceRefresh) {
        if (this.guard && typeof this.guard.clearSoftCooldowns === "function") this.guard.clearSoftCooldowns(true);
        if (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub && typeof window.HaoziQuoteHub.hub.clearSoftCooldowns === "function") {
          window.HaoziQuoteHub.hub.clearSoftCooldowns("getQuotes_refresh");
        }
      }
      if (!forceRefresh) {
        const now = monoNow();
        for (const sid of list) {
          const hit = this.quoteCache.get(sid);
          const _qIsEq = list.length <= 3 && /^(0|1)\.(00|30|60|68)/.test(sid);
          const _qPartial = _qIsEq && hit && hit.quote && hit.quote.total_cap_yi == null && hit.quote.pe_ttm == null && hit.quote.turnover == null;
          if (hit && !_qPartial && hit.epoch === myQuoteEpoch && (now - hit.ts) < 8000) {
            this._lruSet(this.quoteCache, sid, hit, 300);
            out[sid] = hit.quote;
          }
        }
      }
      if (list.some((s) => currencyOfSecid(s) !== "CNY")) {
        try { refreshLiveFxRates(this.guard, this.store, false).catch(() => {}); } catch (_) {}
      }
      const _ofMiss = list.filter((s) => !out[s] && /^of\.\d{6}$/i.test(s));
      if (_ofMiss.length && typeof window !== "undefined" && window.HaoziOtcFundKit) Object.assign(out, await window.HaoziOtcFundKit.fetchOtcFundQuotes(_ofMiss, !!forceRefresh).catch(() => ({})));
      const stillMissing = list.filter((s) => !out[s] && !/^of\.\d{6}$/i.test(s));
      if (!stillMissing.length) return out;
      if (!this._quoteGen) this._quoteGen = new Map();
      const reqGens = new Map();
      for (const s of stillMissing) {
        const curG = this._quoteGen.get(s) || 0;
        const nextG = forceRefresh ? (curG + 1) : curG;
        if (forceRefresh) this._lruSet(this._quoteGen, s, nextG, 256);
        reqGens.set(s, nextG);
      }
      if (!this._secidInflight) this._secidInflight = new Map();
      const srcKeyPrefix = `${preferredSource || "auto"}|`;
      const waitPromises = [];
      let toFetch = stillMissing;
      if (!forceRefresh) {
        toFetch = [];
        for (const sid of stillMissing) {
          const pInflight = this._secidInflight.get(srcKeyPrefix + sid);
          if (pInflight) {
            waitPromises.push(raceWithSignal(pInflight, signal).then((m) => { if (m && m[sid]) out[sid] = m[sid]; }).catch((err) => { if (err && err.name === "AbortError") throw err; }));
          } else {
            toFetch.push(sid);
          }
        }
        if (!toFetch.length) {
          await Promise.all(waitPromises);
          return out;
        }
      }
      const inflightKey = `${preferredSource || "auto"}|${toFetch.slice().sort().join(",")}`;
      if (forceRefresh) {
        this.inflightQuotes.delete(inflightKey);
      } else if (this.inflightQuotes.has(inflightKey)) {
        const shared = await raceWithSignal(this.inflightQuotes.get(inflightKey), signal);
        if (waitPromises.length) await Promise.all(waitPromises);
        return Object.assign({}, out, shared);
      }
      stillMissing.length = 0;
      for (const s of toFetch) stillMissing.push(s);
      const orderMap = {
        eastmoney: ["eastmoney", "tencent", "sina", "yahoo", "stooq"],
        sina:      ["sina", "tencent", "eastmoney", "yahoo", "stooq"],
        yahoo:     ["yahoo", "tencent", "eastmoney", "sina", "stooq"],
        stooq:     ["stooq", "yahoo", "tencent", "eastmoney", "sina"],
        tencent:   ["tencent", "eastmoney", "sina", "yahoo", "stooq"],
        auto:      ["tencent", "eastmoney", "sina", "yahoo", "stooq"],
      };
      const order = orderMap[preferredSource] || orderMap.auto;
      const effSig = forceRefresh ? signal : null;
      const work = (async () => {
        const fetched = {};
        let firstHitSrc = "";
        const cryptoMissing = stillMissing.filter((s) => parseSecid(s).region === "CRYPTO");
        const cryptoTask = (async () => {
          if (!cryptoMissing.length) return;
          try {
            const cBatch = await this.fetchCryptoQuotes(cryptoMissing, effSig, { forceRefresh: Boolean(forceRefresh) });
            const _cQHub = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
            for (const [k, v] of Object.entries(cBatch)) {
              if (!v || !Number.isFinite(Number(v.price)) || Number(v.price) <= 0) continue;
              if (_cQHub && typeof _cQHub.sanitizeQuote === "function") {
                const san = _cQHub.sanitizeQuote(v, null, "CRYPTO");
                if (!san.ok) continue;
              }
              v.fetchedAtMs = v.fetchedAtMs || Date.now();
              fetched[k] = v;
              const curGen = this._quoteGen.get(k) || 0;
              const myGen = reqGens.get(k) || 0;
              if ((this._cacheEpoch || 1) === myQuoteEpoch && myGen >= curGen) {
                this.setQuoteSnapshot(k, v, { epoch: myQuoteEpoch, force: Boolean(forceRefresh) });
              }
            }
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
          }
        })();
        const _fetchBySrc = async (src, missing, cSig) => { const _s = cSig || effSig; return src === "tencent" ? this.fetchQuotesTencentBatch(missing, _s, { forceRefresh: Boolean(forceRefresh) }) : src === "eastmoney" ? this.fetchQuotesEastmoneyBatch(missing, _s, { forceRefresh: Boolean(forceRefresh) }) : src === "sina" ? this.fetchQuotesSinaBatch(missing, _s, { forceRefresh: Boolean(forceRefresh) }) : src === "yahoo" ? this.fetchQuotesYahooFallback(missing, _s) : src === "stooq" ? this.fetchQuotesStooq(missing, _s) : {}; };
        const _commitQ = (k, v) => { fetched[k] = v; if ((this._cacheEpoch || 1) === myQuoteEpoch && (reqGens.get(k) || 0) >= (this._quoteGen.get(k) || 0)) this.setQuoteSnapshot(k, v, { epoch: myQuoteEpoch, force: Boolean(forceRefresh) }); };
        const stockTask = (async () => {
          const _qHub = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
          if (_qHub && typeof _qHub.runSmartQuotes === "function") {
            const _res = await _qHub.runSmartQuotes({ secids: stillMissing, preferredSource, fallbackOrder: order, fetchBySource: _fetchBySrc, signal: effSig, refQuotes: out, lane: forceRefresh ? "P0" : (stillMissing.length <= 3 ? "P0" : "P1") });
            if (_res.firstHitSrc && !firstHitSrc) firstHitSrc = _res.firstHitSrc;
            const _gotKeys = Object.entries(_res.fetched || {});
            for (const [k, v] of _gotKeys) _commitQ(k, v);
            if (typeof _qHub.recordGuardianPulse === "function") _qHub.recordGuardianPulse(_gotKeys.length > 0, `quotes:${stillMissing.length}`);
            return;
          }
          for (const src of order) {
            const missing = stillMissing.filter((s) => !fetched[s] && parseSecid(s).region !== "CRYPTO");
            if (!missing.length) break;
            try {
              const entries = Object.entries(await _fetchBySrc(src, missing) || {});
              if (entries.length && !firstHitSrc) firstHitSrc = src;
              for (const [k, v] of entries) {
                if (!v) continue;
                if (v.suspended === true && !(Number(v.price) > 0) && Number(v.prev_close) > 0) v.price = Number(v.prev_close);
                if (!Number.isFinite(Number(v.price)) || Number(v.price) <= 0) continue;
                v.fetchedAtMs = v.fetchedAtMs || Date.now();
                _commitQ(k, v);
              }
            } catch (err) { if (err && err.name === "AbortError") throw err; }
          }
        })();
        await Promise.all([cryptoTask, stockTask]);
        if (firstHitSrc) this.activeSource = firstHitSrc;
        return fetched;
      })();
      if (!forceRefresh) {
        this.inflightQuotes.set(inflightKey, work);
        const fetchedSids = stillMissing.slice();
        for (const s of fetchedSids) this._secidInflight.set(srcKeyPrefix + s, work);
        const cleanup = () => {
          if (this.inflightQuotes.get(inflightKey) === work) this.inflightQuotes.delete(inflightKey);
          for (const s of fetchedSids) {
            if (this._secidInflight.get(srcKeyPrefix + s) === work) this._secidInflight.delete(srcKeyPrefix + s);
          }
        };
        work.then(cleanup, cleanup);
      }
      const resMap = await raceWithSignal(work, signal);
      if (waitPromises.length) await Promise.all(waitPromises);
      return Object.assign({}, out, resMap);
    }
    async search(query, signal) {
      const q = String(query || "").trim().slice(0, 64);
      if (!q) {
        this._recRot = ((this._recRot || 0) + 1) % 10000;
        let poolCands = [];
        try {
          const rawP = typeof localStorage !== "undefined" ? localStorage.getItem("hz_ios_proven_pool_v4_win55") : null;
          const parsedP = rawP ? JSON.parse(rawP) : null;
          if (parsedP && Array.isArray(parsedP.items)) {
            poolCands = parsedP.items.filter((r) => r && evaluateStrategyProven(r).passed).slice(0, 40).map((r) => inferMeta(r.secid || r.code, { name: r.name, market_label: "股票池精选" }));
          }
        } catch (_) {}
        const baseList = poolCands.length >= 6 ? poolCands : BUILTIN_STOCKS.filter((x) => !isIndexSecid(x.secid)).concat([inferMeta("of.001411", { name: "诺安创新驱动混合A", asset_type: "otc_fund", market_label: "场外基金" })]);
        const n = baseList.length || 1;
        const stride = (n % 7 !== 0) ? 7 : ((n % 5 !== 0) ? 5 : 3);
        let step = n > 1 ? ((this._recRot * stride) % n) : 0;
        if (n > 1 && step === 0) step = stride % n || 1;
        const rotated = baseList.slice(step).concat(baseList.slice(0, step)).slice(0, 12);
        return { items: rotated, remote_status: poolCands.length >= 6 ? "pool_recommended" : "recommended" };
      }
      const ql = q.toLowerCase();
      let qNorm = ql;
      if (/^crypto[.:_-]/i.test(qNorm)) {
        qNorm = qNorm.replace(/^crypto[.:_-]/i, "");
      }
      if (/^[a-z0-9]{2,10}(?:[-_/]?usdt|[-_/]usd)$/i.test(qNorm)) {
        qNorm = qNorm.replace(/(?:[-_/]?usdt|[-_/]usd)$/i, "");
      }
      if (/^(?:sh|sz|bj)(?:[._-]?\d{4,6})$/i.test(qNorm)) {
        qNorm = qNorm.replace(/^(?:sh|sz|bj)[._-]?/i, "");
      } else if (/^hk(?:[._-]?\d{1,5})$/i.test(qNorm)) {
        qNorm = qNorm.replace(/^hk[._-]?/i, "");
      } else if (/^us[._-][a-z0-9._-]+$/i.test(qNorm)) {
        qNorm = qNorm.replace(/^us[._-]/i, "");
      }
      if (/^[a-z0-9._-]+\.(?:sh|sz|bj|hk|us|ss)$/i.test(qNorm)) {
        qNorm = qNorm.replace(/\.(?:sh|sz|bj|hk|us|ss)$/i, "");
      }
      qNorm = qNorm.replace(/[_-]/g, ".");
      const hasQNorm = qNorm.length > 0;
      const qNoZero = hasQNorm && /^\d+$/.test(qNorm) ? qNorm.replace(/^0+/, "") : "";
      const isDelisted = (name) => /(?:退市|已退|\(退\)|（退）|退$)/.test(String(name || "").trim());
      const scoreItem = (s) => {
        const codeL = String(s.code || "").toLowerCase();
        const codeNoZero = /^\d+$/.test(codeL) ? codeL.replace(/^0+/, "") : "";
        const nameL = String(s.name || "").toLowerCase();
        const pyL = String(s.pinyin || "").toLowerCase();
        const sidL = String(s.secid || "").toLowerCase();
        if (sidL === ql || (hasQNorm && codeL === qNorm) || (qNoZero && codeNoZero === qNoZero)) return 100;
        if (nameL === ql || (pyL && pyL === ql)) return 90;
        if ((hasQNorm && codeL.startsWith(qNorm)) || (pyL && pyL.startsWith(ql))) return 75;
        if (nameL.startsWith(ql)) return 65;
        if ((hasQNorm && codeL.includes(qNorm)) || nameL.includes(ql) || (pyL && pyL.includes(ql)) || sidL.includes(ql)) return 45;
        return 10;
      };
      const localHits = BUILTIN_STOCKS.filter((s) => {
        const codeL = s.code.toLowerCase();
        const codeNoZero = /^\d+$/.test(codeL) ? codeL.replace(/^0+/, "") : "";
        const pyL = String(s.pinyin || "").toLowerCase();
        return (
          (hasQNorm && codeL.includes(qNorm)) ||
          (qNoZero && codeNoZero && codeNoZero === qNoZero) ||
          s.name.toLowerCase().includes(ql) ||
          (pyL && pyL.includes(ql)) ||
          s.secid.toLowerCase().includes(ql)
        );
      });
      let remote = [];
      let remoteStatus = "ok";
      try {
        const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(q)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=15`;
        const text = await this.guard.fetchText(url, {
          sourceId: "eastmoney",
          encoding: "utf-8",
          timeoutMs: 5000,
          retries: 1,
          signal,
          headers: { Referer: "https://quote.eastmoney.com/" },
        });
        const obj = JSON.parse(text);
        const rawRows = obj && obj.QuotationCodeTable && obj.QuotationCodeTable.Data;
        const rows = Array.isArray(rawRows) ? rawRows : [];
        for (const r of rows) {
          if (!r || !r.Code) continue;
          if (isDelisted(r.Name)) continue;
          const sid = r.QuoteID || (r.MktNum != null ? `${r.MktNum}.${r.Code}` : "");
          if (!sid || !isValidSecid(String(sid))) continue;
          const parsed = parseSecid(sid);
          if (parsed.region === "US" && (parsed.market === "105" || parsed.market === "106" || parsed.market === "107")) {
            setUsMarket(parsed.code.toUpperCase(), parsed.market);
          }
          remote.push(inferMeta(parsed.secid, { name: r.Name }));
        }
        if (!remote.length) remoteStatus = "empty";
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        remoteStatus = "error";
      }
      let otcHits = [];
      if (typeof window !== "undefined" && window.HaoziOtcFundKit) {
        try { otcHits = await window.HaoziOtcFundKit.searchOtcFunds(q, 10); } catch (_) {}
      }
      const merged = new Map();
      for (const x of [...localHits, ...remote, ...otcHits]) {
        if (isDelisted(x.name)) continue;
        const dKey = watchlistDedupKey(x.secid);
        if (!merged.has(dKey)) merged.set(dKey, x);
      }
      const ranked = Array.from(merged.values())
        .map((it, idx) => ({ it, sc: scoreItem(it), idx }))
        .sort((a, b) => (b.sc - a.sc) || (a.idx - b.idx))
        .slice(0, 18)
        .map((x) => x.it);
      return { items: ranked, remote_status: remoteStatus };
    }
  }
  /* -------------------- Local Persistent Store (Single-Flight ensureLoaded!) -------------------- */
  class LocalStore {
    constructor() {
      this.settings = Object.assign({}, DEFAULT_SETTINGS, { params: cleanParams(Quant.DEFAULT_PARAMS) });
      this.watchlist = DEFAULT_WATCHLIST.map((x) => Object.assign({}, x));
      this.myTrades = [];
      this.poolSnapshots = [];
      this.radarCache = null;
      this.sparkCache = {};
      this.liveSim = {
        capital: 1000000,
        cash: 1000000,
        holding: null, // Strictly All-in Single Position
        history: [],
        equity_curve: [],
        run_logs: [],
        auto_running: false,
        scan_count: 0,
        last_scan_at: null,
        updated: new Date().toISOString(),
      };
      this.loaded = false;
      this.loadedKeys = new Set();
      this.corruptKeys = new Set();
      this._loadPromise = null;
    }
    async ensureLoaded() {
      const keys = ["settings", "watchlist", "my_trades", "live_sim", "pool_snapshots", "radar_daily_cache", "spark_cache"];
      if (this.loaded && keys.every((k) => this.loadedKeys.has(k) || this.corruptKeys.has(k))) return;
      if (this._loadPromise) return await this._loadPromise;
      this._loadPromise = (async () => {
        try {
          const pendingKeys = keys.filter((k) => !this.loadedKeys.has(k) && !this.corruptKeys.has(k));
          if (!pendingKeys.length) {
            this.loaded = true;
            return;
          }
          const results = await Promise.allSettled(pendingKeys.map((k) => Native.storageGet(k)));
          for (let i = 0; i < pendingKeys.length; i++) {
            const k = pendingKeys[i];
            const res = results[i];
            if (res.status !== "fulfilled") continue;
            let parsed = null;
            if (typeof res.value === "string" && res.value.trim()) {
              try {
                parsed = JSON.parse(res.value);
              } catch (_) {
                Native.storageSet(`${k}_corrupt_bak`, res.value).catch(() => {});
                this.corruptKeys.add(k);
                continue;
              }
            }
            this.loadedKeys.add(k);
            if (k === "settings" && isPlainObject(parsed)) {
              this.settings = sanitizeSettingsPatch(parsed, DEFAULT_SETTINGS);
            } else if (k === "watchlist" && Array.isArray(parsed)) {
              const seenWl = new Set();
              const cleanWl = [];
              const nowIso = new Date().toISOString();
              for (let idx = 0; idx < parsed.length; idx++) {
                const x = parsed[idx];
                if (!isPlainObject(x) || !isValidSecid(String(x.secid || ""))) continue;
                const dKey = watchlistDedupKey(String(x.secid));
                if (seenWl.has(dKey)) continue;
                seenWl.add(dKey);
                cleanWl.push(this._sanitizeWatchItem(x, cleanWl.length, nowIso));
                if (cleanWl.length >= 100) break;
              }
              this.watchlist = this._normalizeWatchlistOrder(cleanWl);
              this._syncWatchGroupsFromStore();
            } else if (k === "my_trades" && Array.isArray(parsed)) {
              const cleanTrades = [];
              for (const x of parsed) {
                if (!isPlainObject(x)) continue;
                const pr = Number(x.price), sh = Number(x.shares);
                const sd = String(x.side || "").toUpperCase();
                if (!Number.isFinite(pr) || pr <= 0 || !Number.isFinite(sh) || sh <= 0) continue;
                if (sd !== "BUY" && sd !== "SELL") continue;
                cleanTrades.push({
                  id: String(x.id || `tr_${cleanTrades.length}`),
                  secid: typeof x.secid === "string" ? x.secid.trim() : "",
                  name: typeof x.name === "string" ? x.name.slice(0, 80) : "",
                  side: sd,
                  date: Quant.normDateStr(x.date) || localDateStr(),
                  price: pr,
                  shares: sh,
                  note: typeof x.note === "string" ? x.note.slice(0, 200) : "",
                });
                if (cleanTrades.length >= 2000) break;
              }
              this.myTrades = cleanTrades;
            } else if (k === "live_sim" && isPlainObject(parsed)) {
              const rawCap = Number(parsed.capital);
              const cap = Number.isFinite(rawCap) && rawCap >= 10000 ? Math.min(1e9, rawCap) : 1000000;
              const rawCash = Number(parsed.cash);
              const cash = Number.isFinite(rawCash) && rawCash >= 0 ? rawCash : cap;
              const hist = Array.isArray(parsed.history)
                ? parsed.history.filter((x) => isPlainObject(x) && Number.isFinite(Number(x.price)) && Number.isFinite(Number(x.shares))).slice(0, 200)
                : [];
              const eqc = Array.isArray(parsed.equity_curve)
                ? parsed.equity_curve.filter((x) => isPlainObject(x) && Number.isFinite(Number(x.equity))).slice(-500)
                : [];
              const runLogs = Array.isArray(parsed.run_logs)
                ? parsed.run_logs.filter((x) => typeof x === "string" || isPlainObject(x)).slice(-100)
                : [];
              const scanCnt = Number.isFinite(Number(parsed.scan_count)) && Number(parsed.scan_count) >= 0 ? Math.round(Number(parsed.scan_count)) : 0;
              let hold = null;
              if (isPlainObject(parsed.holding) && typeof parsed.holding.secid === "string" && parsed.holding.secid.trim()) {
                const hSh = Number(parsed.holding.shares);
                const hEp = Number(parsed.holding.entry_price);
                if (Number.isFinite(hSh) && hSh > 0 && Number.isFinite(hEp) && hEp > 0) {
                  const hCost = Number(parsed.holding.entry_cost);
                  hold = Object.assign({}, parsed.holding, {
                    shares: hSh,
                    entry_price: hEp,
                    entry_cost: Number.isFinite(hCost) && hCost > 0 ? hCost : hSh * hEp,
                  });
                }
              }
              this.liveSim = Object.assign(this.liveSim, parsed, {
                capital: cap,
                cash,
                history: hist,
                equity_curve: eqc,
                run_logs: runLogs,
                scan_count: scanCnt,
                auto_running: !!parsed.auto_running,
                holding: hold,
              });
            } else if (k === "pool_snapshots" && Array.isArray(parsed)) {
              this.poolSnapshots = parsed.filter((x) => isPlainObject(x)).slice(0, 50);
            } else if (k === "radar_daily_cache" && isPlainObject(parsed)) {
              this.radarCache = parsed;
            } else if (k === "spark_cache" && isPlainObject(parsed)) {
              const cleanSpark = {};
              let scCnt = 0;
              for (const [sid, rec] of Object.entries(parsed)) {
                if (!isPlainObject(rec)) continue;
                // v20.5.0: Automatically ignore and purge legacy 20d pseudo-intraday cache entries
                if (rec.mode !== "intraday" && rec.mode !== "nav_30d") continue;
                const rawArr = Array.isArray(rec.p) ? rec.p : (Array.isArray(rec.v) ? rec.v : null);
                if (!rawArr || rawArr.length < 1) continue;
                const nums = rawArr.map(Number).filter(Number.isFinite).slice(-60);
                if (nums.length >= 1) {
                  const minV = Number.isFinite(Number(rec.min)) ? Number(rec.min) : Math.min(...nums);
                  const maxV = Number.isFinite(Number(rec.max)) ? Number(rec.max) : Math.max(...nums);
                  const pcRaw = rec.prev_close != null ? rec.prev_close : rec.pc;
                  const pcV = (pcRaw != null && Number.isFinite(Number(pcRaw)) && Number(pcRaw) > 0) ? Number(pcRaw) : null;
                  const tdV = _normIsoDateStr(rec.trade_date || rec.d);
                  const srcRaw = rec.source != null ? String(rec.source).trim().toLowerCase() : "";
                  const isOtcSp = rec.mode === "nav_30d";
                  const srcV = (INTRADAY_VALID_SOURCES.has(srcRaw) || (isOtcSp && srcRaw === "eastmoney_fund_nav")) ? srcRaw : null;
                  const avgV = (rec.avg_price != null && Number.isFinite(Number(rec.avg_price)) && Number(rec.avg_price) > 0) ? Number(rec.avg_price) : null;
                  cleanSpark[sid] = {
                    d: tdV,
                    trade_date: tdV,
                    pc: pcV,
                    prev_close: pcV,
                    avg_price: avgV,
                    source: srcV,
                    status: "prev_day",
                    p: nums,
                    v: nums,
                    min: minV,
                    max: maxV,
                    open: (typeof rec.open === "number" && Number.isFinite(rec.open) && rec.open > 0) ? rec.open : roundAdaptivePrice(nums[0], 1000),
                    t: Array.isArray(rec.t) && rec.t.length === nums.length ? rec.t.slice() : undefined,
                    total_slots: Number(rec.total_slots) > 1 ? Number(rec.total_slots) : undefined,
                    raw_count: Number(rec.raw_count) > 0 ? Number(rec.raw_count) : undefined,
                    last_t: typeof rec.last_t === "string" ? rec.last_t : undefined,
                    region: typeof rec.region === "string" ? rec.region : undefined,
                    progress: rec.progress != null && Number.isFinite(Number(rec.progress)) ? Number(rec.progress) : undefined,
                    is_open: false,
                    market_open: false,
                    is_prev_day: true,
                    stale: !isOtcSp,
                    label: isOtcSp ? (rec.label || "近30日复权净值") : undefined,
                    is_otc_fund: isOtcSp ? true : undefined,
                    mode: isOtcSp ? "nav_30d" : "intraday",
                  };
                  if (++scCnt >= 120) break;
                }
              }
              this.sparkCache = cleanSpark;
            }
          }
          this.loaded = keys.every((k) => this.loadedKeys.has(k) || this.corruptKeys.has(k));
        } finally {
          this._loadPromise = null;
        }
      })();
      return await this._loadPromise;
    }
    _allowWrite(key, force) {
      if (force || this.corruptKeys.has(key)) {
        // Backup was already written to `${key}_corrupt_bak` during load(); allow explicit user write to self-heal
        this.corruptKeys.delete(key);
        this.loadedKeys.add(key);
        return true;
      }
      return this.loadedKeys.has(key);
    }
    async saveSettings(force) {
      if (!this._allowWrite("settings", force)) return false;
      await Native.storageSet("settings", JSON.stringify(this.settings));
      return true;
    }
    _sanitizeWatchItem(raw, fallbackOrder, nowIso) {
      const meta = inferMeta(String(raw.secid || ""), raw);
      const rawGrp = typeof raw.group === "string" ? raw.group.trim().slice(0, 24) : "";
      const rawOrd = Number(raw.sort_order);
      const sortOrder = Number.isFinite(rawOrd) && rawOrd >= 0 ? Math.floor(rawOrd) : (Number.isFinite(fallbackOrder) ? fallbackOrder : 0);
      const upd = (typeof raw.updated_at === "string" && raw.updated_at.trim())
        ? raw.updated_at.trim()
        : ((typeof raw.updatedAt === "string" && raw.updatedAt.trim()) ? raw.updatedAt.trim() : (nowIso || new Date().toISOString()));
      return {
        secid: meta.secid,
        code: meta.code,
        name: meta.name,
        region: meta.region,
        market_label: meta.market_label,
        type_label: meta.type_label || (typeof raw.type_label === "string" ? raw.type_label.trim() : ""),
        asset_type: meta.asset_type,
        sector: meta.sector || (typeof raw.sector === "string" ? raw.sector.trim() : ""),
        pinned: Boolean(raw.pinned),
        group: rawGrp || "观察池",
        sort_order: sortOrder,
        updated_at: upd,
      };
    }
    _normalizeWatchlistOrder(list) {
      const arr = Array.isArray(list) ? list : [];
      const nowIso = new Date().toISOString();
      const seen = new Set();
      const clean = [];
      for (let i = 0; i < arr.length; i++) {
        const it = arr[i];
        if (!isPlainObject(it) || !isValidSecid(String(it.secid || ""))) continue;
        const dk = watchlistDedupKey(String(it.secid));
        if (seen.has(dk)) continue;
        seen.add(dk);
        clean.push({ item: this._sanitizeWatchItem(it, i, nowIso), origIdx: clean.length });
        if (clean.length >= 100) break;
      }
      clean.sort((a, b) => {
        const pa = a.item.pinned ? 1 : 0;
        const pb = b.item.pinned ? 1 : 0;
        if (pa !== pb) return pb - pa;
        const oa = Number.isFinite(a.item.sort_order) ? a.item.sort_order : a.origIdx;
        const ob = Number.isFinite(b.item.sort_order) ? b.item.sort_order : b.origIdx;
        if (oa !== ob) return oa - ob;
        return a.origIdx - b.origIdx;
      });
      return clean.map((x, idx) => Object.assign({}, x.item, { sort_order: idx }));
    }
    _syncWatchGroupsFromStore() {
      try {
        const wg = (typeof globalThis !== "undefined" && globalThis.__v980WatchGroups) ? globalThis.__v980WatchGroups : null;
        if (wg && typeof wg.syncFromWatchlist === "function") {
          wg.syncFromWatchlist(this.watchlist);
        }
      } catch (_) {}
    }
    async saveWatchlist(force) {
      if (!this._allowWrite("watchlist", force)) return false;
      const nowIso = new Date().toISOString();
      // Preserve in-memory order while enforcing pinned-first and stripping transient price/change_pct/spark before persistence
      const pinned = [];
      const unpinned = [];
      const seen = new Set();
      for (let i = 0; i < (Array.isArray(this.watchlist) ? this.watchlist.length : 0); i++) {
        const raw = this.watchlist[i];
        if (!isPlainObject(raw) || !isValidSecid(String(raw.secid || ""))) continue;
        const dk = watchlistDedupKey(String(raw.secid));
        if (seen.has(dk)) continue;
        seen.add(dk);
        const cleanItem = this._sanitizeWatchItem(raw, i, nowIso);
        if (cleanItem.pinned) pinned.push(cleanItem);
        else unpinned.push(cleanItem);
        if (pinned.length + unpinned.length >= 100) break;
      }
      const persisted = [...pinned, ...unpinned].map((it, idx) => Object.assign({}, it, { sort_order: idx }));
      this.watchlist = persisted;
      this._syncWatchGroupsFromStore();
      await Native.storageSet("watchlist", JSON.stringify(persisted));
      return true;
    }
    async saveMyTrades(force) {
      if (!this._allowWrite("my_trades", force)) return false;
      if (this.myTrades.length > 2000) this.myTrades.length = 2000;
      await Native.storageSet("my_trades", JSON.stringify(this.myTrades));
      return true;
    }
    async savePoolSnapshots(force) {
      if (!this._allowWrite("pool_snapshots", force)) return false;
      if (this.poolSnapshots.length > 50) this.poolSnapshots.length = 50;
      await Native.storageSet("pool_snapshots", JSON.stringify(this.poolSnapshots));
      return true;
    }
    _prepareSparkCacheForDisk() {
      const cur = this.sparkCache || {};
      const isValidRealSpark = (rec) => Boolean(rec && typeof rec === "object" && (rec.mode === "intraday" || rec.mode === "nav_30d") && Array.isArray(rec.p) && rec.p.length >= 1);
      const wlSet = new Set((Array.isArray(this.watchlist) ? this.watchlist : []).map((w) => parseSecid(w.secid).secid).filter(Boolean));
      const out = {};
      for (const sid of wlSet) {
        if (isValidRealSpark(cur[sid])) out[sid] = cur[sid];
      }
      const others = Object.entries(cur).filter(([k, v]) => !wlSet.has(k) && isValidRealSpark(v));
      const room = Math.max(0, 100 - Object.keys(out).length);
      if (room > 0) {
        for (const [k, v] of others.slice(-room)) out[k] = v;
      }
      this.sparkCache = out;
      return out;
    }
    flushSparkCache() {
      if (this._sparkSaveTimer) {
        clearTimeout(this._sparkSaveTimer);
        this._sparkSaveTimer = null;
      }
      if (!this._sparkSaveDirty) return Promise.resolve(false);
      this._sparkSaveDirty = false;
      if (!this._allowWrite("spark_cache", false)) return Promise.resolve(false);
      try {
        const out = this._prepareSparkCacheForDisk();
        return Native.storageSet("spark_cache", JSON.stringify(out)).then(() => true, () => false);
      } catch (_) {
        return Promise.resolve(false);
      }
    }
    async saveSparkCache(force) {
      if (!this._allowWrite("spark_cache", force)) return false;
      try {
        this._prepareSparkCacheForDisk();
        if (force) {
          if (this._sparkSaveTimer) {
            clearTimeout(this._sparkSaveTimer);
            this._sparkSaveTimer = null;
          }
          this._sparkSaveDirty = false;
          await Native.storageSet("spark_cache", JSON.stringify(this.sparkCache || {}));
          return true;
        }
        this._sparkSaveDirty = true;
        if (this._sparkSaveTimer) clearTimeout(this._sparkSaveTimer);
        this._sparkSaveTimer = setTimeout(() => {
          this._sparkSaveTimer = null;
          this.flushSparkCache().catch(() => {});
        }, 1500);
        return true;
      } catch (_) {
        return false;
      }
    }
    async saveRadarCache(snapshot, force) {
      if (!isPlainObject(snapshot)) return false;
      this.radarCache = snapshot;
      if (!this._allowWrite("radar_daily_cache", force)) return false;
      await Native.storageSet("radar_daily_cache", JSON.stringify(snapshot));
      return true;
    }
    async saveLiveSim(force) {
      if (!this._allowWrite("live_sim", force)) return false;
      if (Array.isArray(this.liveSim.history) && this.liveSim.history.length > 200) {
        this.liveSim.history.length = 200;
      }
      if (Array.isArray(this.liveSim.equity_curve) && this.liveSim.equity_curve.length > 500) {
        this.liveSim.equity_curve = this.liveSim.equity_curve.slice(-500);
      }
      this.liveSim.updated = new Date().toISOString();
      const _savedOk = await Native.storageSet("live_sim", JSON.stringify(this.liveSim));
      return _savedOk !== false;
    }
  }
  /* -------------------- Main On-Device Backend -------------------- */
  function evaluateStrategyProven(item) {
    if (!item || typeof item !== "object") return { passed: false, exclude_reason: "缺少历史策略回测记录", proven_badge: "" };
    const trades = Number(item.trade_count ?? item.realized_trade_count ?? item.trades ?? 0) || 0;
    if (trades < 3) return { passed: false, exclude_reason: `历史成交样本不足(${trades}笔 < 3笔)，无法验证稳定性`, proven_badge: "" };
    const sidStr = String(item.secid || "").trim(), codeStr = String(item.code || sidStr).split(".").pop().trim();
    if ((sidStr && !/^(0|1)\.\d{6}$/.test(sidStr)) || (codeStr && (!/^\d{6}$/.test(codeStr) || /^(83|87|43|92)/.test(codeStr)))) return { passed: false, exclude_reason: "仅支持沪深A股及场内ETF(排除美港股/北交所/加密/场外)", proven_badge: "" };
    const isEtf = item.asset_type === "fund" || /^(51|56|58|15|16|50)\d{4}$/.test(codeStr);
    const minRet = isEtf ? 10 : 15;
    const _finOpt = (v) => (v === null || v === undefined || v === "" || typeof v === "boolean") ? null : (Number.isFinite(Number(v)) ? Number(v) : null);
    const ret = _finOpt(item.total_return_pct), win = _finOpt(item.win_rate_pct), ddRaw = _finOpt(item.max_drawdown_pct), excessRaw = _finOpt(item.excess_vs_bh_pct), pfRaw = _finOpt(item.profit_factor);
    if (ret === null || win === null) return { passed: false, exclude_reason: "历史收益或胜率指标缺失，待核验", proven_badge: "" };
    const dd = ddRaw !== null ? Math.abs(ddRaw) : 0, excess = excessRaw !== null ? excessRaw : 0, pf = pfRaw !== null ? pfRaw : 0;
    const beatsBh = excessRaw !== null ? (excess >= 0) : Boolean(item.beats_bh);
    if (ret <= 0) return { passed: false, exclude_reason: `既往策略不赚钱(${ret.toFixed(1)}%)，直接淘汰`, proven_badge: "" };
    if (ret < minRet) return { passed: false, exclude_reason: `既往策略收益偏低(+${ret.toFixed(1)}% < ${minRet}%)，盈利能力不足`, proven_badge: "" };
    if (win < 55) return { passed: false, exclude_reason: `历史策略胜率偏低(${Math.round(win)}% < 55%)，直接淘汰`, proven_badge: "" };
    if (dd > 28) return { passed: false, exclude_reason: `历史最大回撤过大(-${dd.toFixed(1)}% > 28%)，风控不达标`, proven_badge: "" };
    if (pf > 0 && pf < 1.30) return { passed: false, exclude_reason: `历史盈亏比偏低(${pf.toFixed(2)} < 1.30)，风险收益比不足`, proven_badge: "" };
    if (!beatsBh || (excessRaw !== null && excess < 0)) return { passed: false, exclude_reason: `策略跑输买入持有(${excess.toFixed(1)}% < 0%)，策略失效`, proven_badge: "" };
    let triggeredAny = false;
    const actS = [];
    for (const [bk, rk, wk] of [["dk_buy", "dk_return_pct", "dk_win_pct"], ["v7_buy", "v7_return_pct", "v7_win_pct"], ["v6_buy", "v6_return_pct", "v6_win_pct"]]) {
      if (item[bk]) {
        triggeredAny = true;
        const sr = _finOpt(item[rk]), sw = _finOpt(item[wk]);
        if (sr !== null && sw !== null) actS.push([sr, sw]);
      }
    }
    if (triggeredAny && (!actS.length || !actS.some(([sr, sw]) => sr >= 8 && sw >= 50))) return { passed: false, exclude_reason: "当前触发买点的策略本身历史盈利或胜率不达标或缺失", proven_badge: "" };
    const lbl = String(item.best_label || item.best_mode_label || "三策略").trim();
    const badge = `${lbl} · 历史+${ret.toFixed(1)}% · 胜率${Math.round(win)}% · 回撤-${dd.toFixed(1)}%${excess > 0 ? ` · 超额+${excess.toFixed(1)}%` : ""}`;
    return { passed: true, exclude_reason: "", proven_badge: badge };
  }
  if (typeof Quant === "object" && Quant) Quant.evaluateStrategyProven = evaluateStrategyProven;
  class HaoziLocalBackend {
    constructor() {
      this.guard = new HostGuard();
      this.data = new MarketDataService(this.guard);
      this.store = new LocalStore();
      this.monitorRunning = false;
      this.monitorPausedBg = false;
      this.monitorTimer = null;
      this._monitorBusy = false;
      this.monitorStates = [];
      this.monitorEvents = [];
      this.alertDedupe = new Map(); // secid|action -> timestamp
      this.lastEventId = 0;
      this.lastCheckTime = null;
      this.nextCheckAt = 0;
      this._intraCache = new Map();
      this._fundCache = new Map();
      this._profileCache = new Map();
      this._poolPromise = null;
      // v25.3.1: Non-blocking L1 dual-index (HS300 & ChiNext) cold-start pre-warm so first stock analysis has L1 ready
      setTimeout(() => { try { this.data.getKline("1.000300", null, false, null).catch(() => null); this.data.getKline("0.399006", null, false, null).catch(() => null); } catch (_) {} }, 180);
      this._poolSeq = 0;
      this._radarLocalPromise = null;
      this._routeInflight = new Map();
      this._fundLkgSaveTimer = null;
      this._fundLkgDirty = false;
      this._profileLkgSaveTimer = null;
      this._profileLkgDirty = false;
      this._lanCbMap = new Map();
      this._lanProbeInflight = new Map();
    }
    _getLanCb(origin) {
      const key = String(origin || "").trim();
      if (!this._lanCbMap) this._lanCbMap = new Map();
      let cb = this._lanCbMap.get(key);
      if (!cb) {
        cb = { state: "CLOSED", failCount: 0, openedAt: 0, cooldownMs: 60000, lastOkAt: 0 };
        this._lanCbMap.set(key, cb);
      }
      return cb;
    }
    _isLanCircuitOpen(origin) {
      if (!origin) return false;
      const cb = this._getLanCb(origin);
      if (cb.state !== "OPEN") return false;
      const elapsed = Date.now() - cb.openedAt;
      if (elapsed < cb.cooldownMs) return true;
      cb.state = "HALF_OPEN";
      return false;
    }
    _recordLanSuccess(origin) {
      if (!origin) return;
      const cb = this._getLanCb(origin);
      cb.state = "CLOSED";
      cb.failCount = 0;
      cb.openedAt = 0;
      cb.cooldownMs = 60000;
      cb.lastOkAt = Date.now();
    }
    _tripLanCircuit(origin) {
      if (!origin) return;
      const cb = this._getLanCb(origin);
      cb.failCount = (cb.failCount || 0) + 1;
      cb.state = "OPEN";
      cb.openedAt = Date.now();
      const tiers = [60000, 120000, 180000];
      cb.cooldownMs = tiers[Math.min(cb.failCount - 1, tiers.length - 1)];
      if (this._pcCsrfCache) this._pcCsrfCache.delete(origin);
    }
    async _ensureLanReachable(safeOrigin, signal = null) {
      if (!safeOrigin) return { ok: false, open: true, reason: "未配置合法电脑端地址" };
      if (this._isLanCircuitOpen(safeOrigin)) {
        return { ok: false, open: true, reason: "电脑端暂时离线（熔断冷却中），已自动切换为本机引擎" };
      }
      const cb = this._getLanCb(safeOrigin);
      if (cb.state === "CLOSED" && cb.lastOkAt > 0 && (Date.now() - cb.lastOkAt) < 30000) {
        return { ok: true, open: false };
      }
      if (!this._lanProbeInflight) this._lanProbeInflight = new Map();
      let probeP = this._lanProbeInflight.get(safeOrigin);
      if (!probeP) {
        probeP = (async () => {
          try {
            const r = await Native.httpFetch(safeOrigin + "/api/health", {
              method: "GET",
              headers: { Accept: "application/json", Origin: "haozi://app" },
              timeoutMs: 1200,
              priority: "realtime",
              allowLanSync: true,
            });
            if (r && r.ok) {
              this._recordLanSuccess(safeOrigin);
              return { ok: true, open: false };
            }
            this._tripLanCircuit(safeOrigin);
            return { ok: false, open: true, reason: `电脑端探活失败 (HTTP ${r ? r.status : 0})，已切换本机引擎` };
          } catch (err) {
            this._tripLanCircuit(safeOrigin);
            return { ok: false, open: true, reason: "电脑端暂时离线（探活超时），已自动切换为本机引擎" };
          } finally {
            this._lanProbeInflight.delete(safeOrigin);
          }
        })();
        this._lanProbeInflight.set(safeOrigin, probeP);
      }
      return await raceWithSignal(probeP, signal);
    }
    normalizeWechatUrl(raw) {
      const s = String(raw || "").trim();
      if (!s) return "";
      if (/^https?:\/\//i.test(s)) return s;
      if (/^sctp\d+t/i.test(s)) {
        const m = s.match(/^sctp(\d+)t/i);
        return `https://${m[1]}.push.ft07.com/send/${encodeURIComponent(s)}.send`;
      }
      if (/^SCT/i.test(s)) return `https://sctapi.ftqq.com/${encodeURIComponent(s)}.send`;
      if (/^[0-9a-f]{32}$/i.test(s)) return `https://www.pushplus.plus/send?token=${encodeURIComponent(s)}`;
      return s;
    }
    async sendWechatPush(title, content, opts) {
      const o = opts || {};
      const st = this.store.settings;
      if (!o.bypassEnabled && !st.wechat_push_enabled) {
        return { ok: false, skipped: true, error: "微信推送开关未开启", message: "微信推送开关未开启" };
      }
      if (!o.bypassQuiet && isInQuietHours(st.wechat_quiet_start, st.wechat_quiet_end)) {
        const qm = `当前处于免打扰时段 (${st.wechat_quiet_start}-${st.wechat_quiet_end})`;
        return { ok: false, skipped: true, error: qm, message: qm };
      }
      const url = this.normalizeWechatUrl(o.overrideUrl || st.wechat_webhook_url);
      if (!url) return { ok: false, error: "还没有填写微信提醒接收地址或推送密钥", message: "还没有填写微信提醒接收地址或推送密钥" };
      if (/^http:\/\//i.test(url) && !/^http:\/\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost\b|[^/]+\.local\b)/i.test(url)) return { ok: false, error: "iOS 仅支持 HTTPS 公网推送地址，请改用 https://", message: "iOS 仅支持 HTTPS 公网推送地址，请改用 https://" };
      if (validateHttpUrl(url) === null) {
        const invMsg = "微信提醒地址格式不对，请检查链接或推送密钥是否完整";
        return { ok: false, error: invMsg, message: invMsg };
      }
      try {
        const parsedU = new URL(url);
        const hostL = parsedU.hostname.toLowerCase();
        let postUrl = parsedU.toString();
        let body = "", channel = "webhook";
        const headers = { "Content-Type": "application/json; charset=utf-8" };
        const safeTitle = String(title || "浩子搞钱助手").slice(0, 120);
        const rawContent = String(content || "");
        const utf8ByteLen = (txt) => {
          const s = String(txt || "");
          if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(s).length;
          let n = 0;
          for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if (c < 0x80) n += 1;
            else if (c < 0x800) n += 2;
            else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
            else n += 3;
          }
          return n;
        };
        const truncUtf8 = (txt, maxBytes) => {
          const s = String(txt || "");
          if (utf8ByteLen(s) <= maxBytes) return s;
          const suffix = "\n...(已截断)";
          const budget = Math.max(32, maxBytes - utf8ByteLen(suffix));
          let out = "", used = 0;
          for (const ch of s) {
            const cb = utf8ByteLen(ch);
            if (used + cb > budget) break;
            out += ch;
            used += cb;
          }
          return out + suffix;
        };
        let isKnownJsonChannel = false;
        if (hostL === "sctapi.ftqq.com" || hostL.endsWith(".push.ft07.com") || hostL === "push.ft07.com") {
          channel = "Server酱";
          isKnownJsonChannel = true;
          const desp = truncUtf8(rawContent, 16000);
          body = JSON.stringify({ title: safeTitle, desp });
        } else if (hostL === "pushplus.plus" || hostL.endsWith(".pushplus.plus")) {
          channel = "PushPlus";
          isKnownJsonChannel = true;
          let tokenVal = (parsedU.searchParams.get("token") || "").trim();
          const topicVal = (parsedU.searchParams.get("topic") || "").trim();
          const ppChVal = (parsedU.searchParams.get("channel") || "").trim();
          const pathMatch = /^\/send\/([^/?#]+)/i.exec(parsedU.pathname || "");
          if (!tokenVal && pathMatch) {
            tokenVal = decodeURIComponent(pathMatch[1]).trim();
            parsedU.pathname = "/send";
          } else if (!parsedU.pathname || parsedU.pathname === "/") {
            parsedU.pathname = "/send";
          }
          if (!tokenVal) {
            const em = "PushPlus URL 缺少 token 参数";
            return { ok: false, channel, error: em, message: em };
          }
          parsedU.searchParams.delete("token");
          parsedU.searchParams.delete("topic");
          parsedU.searchParams.delete("channel");
          parsedU.hash = "";
          postUrl = parsedU.toString();
          const ppPayload = { token: tokenVal, title: safeTitle, content: truncUtf8(rawContent, 16000), template: "markdown" };
          if (topicVal) ppPayload.topic = topicVal;
          if (ppChVal) ppPayload.channel = ppChVal;
          body = JSON.stringify(ppPayload);
        } else if (hostL === "open.feishu.cn" || hostL === "open.larksuite.com" || hostL.includes("feishu") || hostL.includes("lark")) {
          channel = "飞书";
          isKnownJsonChannel = true;
          body = JSON.stringify({ msg_type: "text", content: { text: truncUtf8(`${safeTitle}\n${rawContent}`, 4000) } });
        } else if (hostL === "oapi.dingtalk.com" || hostL.includes("dingtalk")) {
          channel = "钉钉";
          isKnownJsonChannel = true;
          body = JSON.stringify({ msgtype: "markdown", markdown: { title: safeTitle, text: truncUtf8(`### ${safeTitle}\n${rawContent}`, 4000) } });
        } else {
          channel = hostL.includes("weixin.qq.com") ? "企业微信" : "webhook";
          isKnownJsonChannel = hostL.includes("weixin.qq.com");
          const mdFull = `### ${safeTitle}\n${rawContent}`;
          const mdTrunc = truncUtf8(mdFull, 3960);
          body = JSON.stringify({ msgtype: "markdown", markdown: { content: mdTrunc } });
        }
        const res = await Native.httpFetch(postUrl, { method: "POST", headers, body, timeoutMs: 10000, signal: o.signal || null });
        if (res && res.ok) {
          let bizOk = true, bizErr = "";
          const rawText = String(res.text || "").trim();
          const respCt = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
          if (!rawText) {
            if (isKnownJsonChannel) {
              bizOk = false;
              bizErr = "服务端返回空响应体";
            }
          } else {
            try {
              const j = JSON.parse(rawText);
              if (!isPlainObject(j)) {
                bizOk = false;
                bizErr = "返回非对象响应";
              } else {
                const errcode = j.errcode !== undefined ? Number(j.errcode) : null;
                const statusCode = j.StatusCode !== undefined ? Number(j.StatusCode) : null;
                const errno = j.errno !== undefined ? Number(j.errno) : (isPlainObject(j.data) && j.data.errno !== undefined ? Number(j.data.errno) : null);
                const code = j.code !== undefined ? Number(j.code) : null;
                if (j.ok === false) {
                  bizOk = false;
                  bizErr = j.error || j.errmsg || j.message || "ok=false";
                } else if (statusCode !== null && Number.isFinite(statusCode) && statusCode !== 0) {
                  bizOk = false;
                  bizErr = j.StatusMessage || j.msg || `StatusCode ${j.StatusCode}`;
                } else if (errcode !== null && Number.isFinite(errcode) && errcode !== 0) {
                  bizOk = false;
                  bizErr = j.errmsg || `errcode ${j.errcode}`;
                } else if (errno !== null && Number.isFinite(errno) && errno !== 0) {
                  bizOk = false;
                  bizErr = j.errmsg || j.message || `errno ${errno}`;
                } else if (code !== null && Number.isFinite(code) && code !== 0 && code !== 200) {
                  bizOk = false;
                  bizErr = j.msg || j.message || `code ${j.code}`;
                }
              }
            } catch (_) {
              if (!isKnownJsonChannel && /^(?:ok|success)$/i.test(rawText)) {
                bizOk = true;
              } else {
                bizOk = false;
                bizErr = (respCt.includes("text/html") || /^\s*</.test(rawText))
                  ? "微信提醒地址似乎填错了（返回了网页而非推送接口）"
                  : "微信推送服务返回了无法识别的数据，请检查地址是否正确";
              }
            }
          }
          if (bizOk) return { ok: true, status: res.status, channel, message: `已通过 ${channel} 发送推送` };
          return { ok: false, status: res.status, channel, error: `${channel}拒绝: ${bizErr}`, message: `${channel}拒绝: ${bizErr}` };
        }
        const stCode = res ? res.status : 0;
        const errMsg = (stCode === 401 || stCode === 403)
          ? `微信提醒密钥验证失败（错误码 ${stCode}），请检查是否填错或已过期`
          : `微信提醒发送失败（错误码 ${stCode}），请稍后重试`;
        return { ok: false, status: stCode, error: errMsg, message: errMsg };
      } catch (err) {
        const isTimeout = !!(err && (err.name === "AbortError" || err.code === "BRIDGE_TIMEOUT" || err.code === "HTTP_TIMEOUT" || /超时|TIMEOUT/i.test(String(err.message || ""))));
        const msg = isTimeout
          ? "微信推送请求超时，请检查网络连接后重试"
          : (err && err.message ? err.message : "微信推送异常");
        return { ok: false, timeout: isTimeout, error: msg, message: msg };
      }
    }
    async runMonitorCheck() {
      if (this._monitorPromise) return await this._monitorPromise;
      this._monitorBusy = true;
      const monCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      this._monitorAbortCtrl = monCtrl;
      const monSignal = monCtrl ? monCtrl.signal : null;
      this._monitorPromise = (async () => {
      try {
        await this.store.ensureLoaded();
        if (!this._apState) { await this._loadAutopilotState().catch(() => {}); }
        if (monSignal && monSignal.aborted) return this.getMonitorStatus(0);
        const customRules = await this._loadPriceAlertRules().catch(() => []);
        const monSidSet = new Set();
        for (const w of this.store.watchlist) {
          const nSid = parseSecid(w.secid).secid || w.secid;
          if (nSid) monSidSet.add(nSid);
        }
        for (const r of customRules) {
          if (!r || r.enabled === false) continue;
          const nSid = parseSecid(String(r.secid || r.code || "")).secid;
          if (nSid) monSidSet.add(nSid);
        }
        const secids = Array.from(monSidSet);
        const quotes = await this.data.getQuotes(secids, this.store.settings.data_source, monSignal, false).catch((e) => { if (e && e.name === "AbortError") throw e; return {}; });
        const monKlineMap = this._collectCachedKlines ? this._collectCachedKlines(secids) : {};
        const nowMono = monoNow();
        for (const [dk, dts] of this.alertDedupe.entries()) {
          if ((nowMono - dts) > 6 * 3600 * 1000) {
            this.alertDedupe.delete(dk);
          }
        }
        const nowStr = cnTimeStr();
        const nowIso = new Date().toISOString();
        this.lastCheckTime = nowStr;
        const states = [];
        const pendingAlerts = [];
        const p = Quant.normalizeParams(this.store.settings.params || {});
        const monMode = resolveExecMode(this.store.settings.mode);
        const inQuiet = isInQuietHours(this.store.settings.wechat_quiet_start, this.store.settings.wechat_quiet_end);
        for (const w of this.store.watchlist) {
          if (monSignal && monSignal.aborted) break;
          const normWSid = parseSecid(w.secid).secid || w.secid;
          const q = quotes[normWSid] || quotes[w.secid];
          const px = q ? q.price : (w.price || null);
          const chg = toNumOr(q ? q.change_pct : w.change_pct, 0);
          if (q) { w.price = q.price; w.change_pct = chg; }
          const meta = inferMeta(w.secid, w.name);
          const isIdx = isIndexSecid(meta.secid, meta);
          let action = "WAIT";
          let actionLabel = "空仓观望";
          let tone = "neutral";
          let rsrs = null, er20 = null, stopPrice = null, nearStop = false, hardStopBreach = false, regimeLabel = "实时", calcError = null, sigBarDate = "";
          try {
            const kl = await this.data.getKline(normWSid, this.store.settings.data_source, false, monSignal);
            if (kl && Array.isArray(kl.bars) && kl.bars.length) monKlineMap[normWSid] = kl.bars;
            if (kl && kl.bars && kl.bars.length >= 40) {
              const mergedBars = mergeLiveQuoteIntoBars(kl.bars, q, meta.region);
              const ind = Quant.computeIndicators(mergedBars, p, meta.secid);
              const _l1Mon = (!isIdx && meta.region === "CN") ? await this._ensureL1Bars(monSignal, 1200) : {};
              const bt = Quant.runBacktest(ind, monMode, p, "1y", null, null, { includeSeries: false, region: meta.region, code: meta.secid, name: meta.name, isIndex: isIdx, hs300Bars: _l1Mon.hs300Bars || null, cybBars: _l1Mon.cybBars || null });
              if (bt && bt.latest) {
                action = bt.latest.action;
                actionLabel = bt.latest.action_label;
                tone = bt.latest.tone;
                sigBarDate = String(bt.latest.date || "").slice(0, 10);
                rsrs = bt.latest.rsrs;
                er20 = bt.latest.er20;
                const posStop = (bt.latest.in_position && Number.isFinite(Number(bt.latest.stop_price)) && Number(bt.latest.stop_price) > 0)
                  ? Number(bt.latest.stop_price)
                  : null;
                stopPrice = posStop || (bt.latest.pre_levels && bt.latest.pre_levels.stop_ref) || null;
                regimeLabel = bt.latest.regime || "BOX";
                // v31.3.0 #24: Strictly separate hard stop-loss breach (px <= posStop) from nearStop (0 < dist <= 3%)
                if (bt.latest.in_position && posStop && px && px > 0) {
                  if (px <= posStop) {
                    hardStopBreach = true;
                    nearStop = false;
                  } else if (((px - posStop) / px) <= 0.03) {
                    nearStop = true;
                  }
                }
              }
            }
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
            calcError = err && err.message ? String(err.message).slice(0, 120) : "指标计算异常";
            action = "ERROR";
            actionLabel = "计算异常";
            tone = "neutral";
          }
          states.push({
            secid: w.secid,
            code: w.code,
            name: w.name,
            market_label: meta.market_label,
            type_label: w.type_label || meta.type_label || "",
            asset_type: w.asset_type || meta.asset_type || "stock",
            price: px,
            change_pct: chg,
            action,
            action_label: nearStop ? "临近止损" : actionLabel,
            tone: nearStop ? "sell" : tone,
            rsrs,
            er20,
            stop_price: stopPrice,
            near_stop: nearStop,
            position: null,
            regime_label: regimeLabel,
            error: calcError,
            intraday: true,
            updated_at: nowStr,
          });
          // v20.5.0: 严格仅在策略买点 / 卖点 / 临近止损时进入提醒队列，彻底屏蔽普通涨跌异动
          const sigAlert = (action === "BUY" || action === "SELL" || hardStopBreach || nearStop);
          if (q && !calcError && sigAlert) {
            const isHardBreach = Boolean(hardStopBreach || (stopPrice && px > 0 && px <= stopPrice));
            const isStopBreach = Boolean(isHardBreach || nearStop);
            const isTakeProfitSell = Boolean(action === "SELL" && !isStopBreach && /(止盈|锁利|双顶|减半|移动)/.test(String(actionLabel || "")));
            let priority = 3;
            let alertCode = "SIGNAL_BUY";
            let alertDir = "BUY";
            let alertTag = actionLabel || "策略买点";
            let alertLevel = "buy";
            let isUrgentStop = false;
            if (isStopBreach || (action === "SELL" && !isTakeProfitSell)) {
              priority = 1;
              alertCode = "URGENT_STOP_LOSS";
              alertDir = "SELL";
              alertTag = isHardBreach ? "跌破止损线" : (nearStop ? "临近止损线" : (actionLabel || "止损卖点"));
              alertLevel = "sell";
              isUrgentStop = true;
            } else if (isTakeProfitSell) {
              priority = 2;
              alertCode = "TRAILING_TAKE_PROFIT";
              alertDir = "SELL";
              alertTag = actionLabel || "止盈卖点";
              alertLevel = "sell";
            } else {
              priority = 3;
              alertCode = "SIGNAL_BUY";
              alertDir = "BUY";
              alertTag = actionLabel || "策略买点";
              alertLevel = "buy";
            }
            // R2-P2 (P1-4): 1:1 U1 Monitor Arbitration — suppress non-P0 single-stock SELL on U1 HOLD stocks; enrich U1 SELL; always pass P0 hard stop-loss
            let _u1ArbSuppress = false;
            try {
              const _u1Snap = (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.getCachedPortfolio === "function")
                ? window.HaoziU1Engine.getCachedPortfolio()
                : (typeof window !== "undefined" && window.__hzLastU1Portfolio ? window.__hzLastU1Portfolio : null);
              const _u1To = (_u1Snap && _u1Snap.today_orders) || null;
              if (_u1To && alertDir === "SELL") {
                const _pureW = String((w && (w.code || w.secid)) || "").replace(/^[01]\./, "").trim();
                const _inHolds = Array.isArray(_u1To.holds) && _u1To.holds.some((x) => String((x && x.code) || "").trim() === _pureW);
                const _inSells = Array.isArray(_u1To.sells) && _u1To.sells.some((x) => String((x && x.code) || "").trim() === _pureW);
                const _isP0Hard = Boolean(isHardBreach);
                if (_inHolds && !_inSells && !_isP0Hard) {
                  _u1ArbSuppress = true;
                } else if (_inSells && alertTag && !String(alertTag).includes("U1双核离场确认")) {
                  alertTag = `[U1双核离场确认] ${alertTag}`;
                }
              }
            } catch (_) {}
            if (_u1ArbSuppress) continue;
            pendingAlerts.push({
              priority,
              alertCode,
              alertDir,
              alertTag,
              alertLevel,
              isUrgentStop,
              sigDate: sigBarDate,
              w,
              meta,
              q,
              chg,
              stopPrice,
              nearStop,
            });
          }
        }
        // v20.5.0: 持久化信号日与状态迁移去重账本（跨重开 App / 跨日零重复打扰）
        const LEDGER_KEY = "hz_notified_signals_v2";
        const nowWallMs = Date.now();
        const TTL_MS = 30 * 86400 * 1000;
        const mergeLedgerRaw = (target, raw) => {
          if (!raw) return;
          try {
            const parsed = (typeof raw === "string") ? JSON.parse(raw) : raw;
            if (!parsed || typeof parsed !== "object") return;
            if (parsed.sent && typeof parsed.sent === "object") {
              for (const k of Object.keys(parsed.sent)) {
                const v = Number(parsed.sent[k]);
                if (Number.isFinite(v) && (!target.sent[k] || v > Number(target.sent[k]))) target.sent[k] = v;
              }
            }
            if (parsed.state && typeof parsed.state === "object") {
              for (const k of Object.keys(parsed.state)) {
                const st = parsed.state[k];
                if (st && Number.isFinite(Number(st.ts)) && (!target.state[k] || Number(st.ts) > Number(target.state[k].ts))) {
                  target.state[k] = st;
                }
              }
            }
          } catch (_) {}
        };
        const loadLedger = async () => {
          const obj = { sent: {}, state: {} };
          if (this._notifyLedgerCache) mergeLedgerRaw(obj, this._notifyLedgerCache);
          try { if (typeof localStorage !== "undefined") mergeLedgerRaw(obj, localStorage.getItem(LEDGER_KEY)); } catch (e) { _diagRec("notify", "WARN", "LEDGER_LS_READ", e); }
          try {
            if (typeof Native !== "undefined" && Native && typeof Native.storageGet === "function") {
              const natRaw = await Native.storageGet(LEDGER_KEY);
              mergeLedgerRaw(obj, natRaw);
            }
          } catch (e) { _diagRec("notify", "WARN", "LEDGER_NATIVE_READ", e); }
          for (const k of Object.keys(obj.sent)) {
            if (!Number.isFinite(Number(obj.sent[k])) || (nowWallMs - Number(obj.sent[k])) > TTL_MS) delete obj.sent[k];
          }
          for (const k of Object.keys(obj.state)) {
            const st = obj.state[k];
            if (!st || !Number.isFinite(Number(st.ts)) || (nowWallMs - Number(st.ts)) > TTL_MS) delete obj.state[k];
          }
          this._notifyLedgerCache = obj;
          return obj;
        };
        const saveLedger = async (obj) => {
          this._notifyLedgerCache = obj;
          const serialized = JSON.stringify(obj);
          if (!_v25SafeLocalStorageSet(LEDGER_KEY, serialized)) _diagRec("notify", "WARN", "LEDGER_LS_WRITE", "QuotaExceeded");
          try {
            if (typeof Native !== "undefined" && Native && typeof Native.storageSet === "function") {
              await Native.storageSet(LEDGER_KEY, serialized);
            }
          } catch (e) { _diagRec("notify", "WARN", "LEDGER_NATIVE_WRITE", e); }
        };
        const ledger = await loadLedger();
        let ledgerDirty = false;
        // 1) 状态回归重置：若标的已回到观望/持仓无信号，重置其活跃信号态，以便下次出现新买卖点时正常提醒
        for (const st of states) {
          if (!st || st.error) continue;
          const isActiveSig = (st.action === "BUY" || st.action === "SELL" || st.near_stop);
          if (!isActiveSig) {
            const prevSt = ledger.state[st.secid];
            if (prevSt && prevSt.dir !== "NONE") {
              ledger.state[st.secid] = { dir: "NONE", code: "", sigDate: "", day: "", ts: nowWallMs };
              ledgerDirty = true;
            }
          }
        }
        pendingAlerts.sort((a, b) => a.priority - b.priority);
        for (const item of pendingAlerts) {
          if (monSignal && monSignal.aborted) break;
          const mktDay = marketDateStr(item.meta.region);
          const effSigDate = (item.sigDate && item.sigDate.length >= 10) ? item.sigDate.slice(0, 10) : mktDay;
          const dedupeKey = `${mktDay}|${monMode}|${item.w.secid}|${item.alertCode}|${effSigDate}`;
          // 规则1：同日同策略同标的同信号日已提醒过 -> 跳过（跨 App 重启生效）
          if (ledger.sent[dedupeKey]) continue;
          // 规则2：同一方向同类型信号持续未切换（如昨日买点延续至今日重开）-> 跳过，直到回归观望或切换方向
          const prevState = ledger.state[item.w.secid];
          if (prevState && prevState.dir === item.alertDir && prevState.code === item.alertCode && (!item.isUrgentStop || prevState.day === mktDay)) {
            ledger.sent[dedupeKey] = nowWallMs;
            ledgerDirty = true;
            continue;
          }
          // 规则3：历史信号冷启动静默入账（非当日新触发的非紧急信号，仅记录状态不弹窗轰炸）
          if (!item.isUrgentStop && effSigDate < mktDay) {
            ledger.sent[dedupeKey] = nowWallMs;
            ledger.state[item.w.secid] = { dir: item.alertDir, code: item.alertCode, sigDate: effSigDate, day: mktDay, ts: nowWallMs };
            ledgerDirty = true;
            continue;
          }
          this.lastEventId += 1;
          const title = `${item.w.name}(${item.w.code}) ${item.alertTag}`;
          const stopHint = (item.nearStop || item.isUrgentStop) && Number.isFinite(Number(item.stopPrice))
            ? ` · 止损参考 ${fmtAdaptivePrice(item.stopPrice)}`
            : "";
          const msg = `现价 ${item.q.price} (${item.chg >= 0 ? "+" : ""}${item.chg.toFixed(2)}%)${stopHint}`;
          const mdTitle = `${escMd(item.w.name)}(${escMd(item.w.code)}) ${escMd(item.alertTag)}`;
          const ev = {
            id: this.lastEventId,
            ts: nowIso,
            time: nowStr,
            level: item.alertLevel,
            priority: item.priority,
            code_type: item.alertCode,
            title,
            message: msg,
            secid: item.w.secid,
            code: item.w.code,
            name: item.w.name,
          };
          this.monitorEvents.unshift(ev);
          if (this.monitorEvents.length > 50) this.monitorEvents.length = 50;
          const nativeNotifyId = "hz_sig_" + dedupeKey.replace(/[^a-zA-Z0-9_.-]/g, "_");
          try {
            const notifyPromise = Native.notify("浩子搞钱助手 · " + title, msg, { urgent: !!item.isUrgentStop, identifier: nativeNotifyId });
            if (monSignal) {
              await Promise.race([
                notifyPromise,
                new Promise((resolve) => {
                  if (monSignal.aborted) resolve({ ok: false, aborted: true });
                  else monSignal.addEventListener("abort", () => resolve({ ok: false, aborted: true }), { once: true });
                }),
              ]);
            } else {
              await notifyPromise;
            }
          } catch (_) {}
          if (!inQuiet && this.store.settings.wechat_push_monitor) {
            try {
              await this.sendWechatPush("浩子搞钱助手 · 买卖点提醒", `${mdTitle}\n${msg}`);
            } catch (_) {}
          }
          ledger.sent[dedupeKey] = nowWallMs;
          ledger.state[item.w.secid] = { dir: item.alertDir, code: item.alertCode, sigDate: effSigDate, day: mktDay, ts: nowWallMs };
          ledgerDirty = true;
          this.alertDedupe.set(dedupeKey, monoNow());
        }
        if (ledgerDirty) await saveLedger(ledger);
        // BUG-12: 接入自定义条件预警 evaluatePriceAlerts
        if (!(monSignal && monSignal.aborted) && Array.isArray(customRules) && customRules.length) {
          const customHits = evaluatePriceAlerts(customRules, quotes, monKlineMap);
          if (customHits.length) {
            await this._savePriceAlertRules(customRules).catch(() => {});
            for (const ch of customHits) {
              if (monSignal && monSignal.aborted) break;
              this.lastEventId += 1;
              const cTitle = `${ch.name}(${ch.code}) 条件预警`;
              const cMsg = ch.message || `${ch.name} 触发自定义条件 ${ch.condition}`;
              this.monitorEvents.unshift({
                id: this.lastEventId,
                ts: nowIso,
                time: nowStr,
                level: "warn",
                priority: 1,
                code_type: "CUSTOM_ALERT",
                title: cTitle,
                message: cMsg,
                secid: ch.secid,
                code: ch.code,
                name: ch.name,
              });
              if (this.monitorEvents.length > 50) this.monitorEvents.length = 50;
              try {
                const cDay = marketDateStr(inferMeta(ch.secid || "", ch.name || "").region);
                const cId = "hz_sig_custom_" + `${cDay}_${ch.secid || ch.code}_${ch.condition || "alert"}`.replace(/[^a-zA-Z0-9_.-]/g, "_");
                await Native.notify("浩子搞钱助手 · " + cTitle, cMsg, { identifier: cId });
              } catch (_) {}
              if (!inQuiet && this.store.settings.wechat_push_monitor) {
                try {
                  await this.sendWechatPush("浩子搞钱助手 · 条件预警", `${escMd(cTitle)}
${cMsg}`);
                } catch (_) {}
              }
            }
          }
        }
        if (!(monSignal && monSignal.aborted)) {
          this.monitorStates = states;
        }
        return this.getMonitorStatus(0);
      } catch (err) {
        if (err && err.name === "AbortError") return this.getMonitorStatus(0);
        throw err;
      } finally {
        this._monitorBusy = false;
        this._monitorPromise = null;
        if (this._monitorAbortCtrl === monCtrl) this._monitorAbortCtrl = null;
      }
      })();
      return await this._monitorPromise;
    }
    getMonitorStatus(sinceId) {
      const since = Number(sinceId || 0);
      const mkt = buildMarketStatus();
      const nextIn = this.monitorRunning && this.nextCheckAt > Date.now()
        ? Math.ceil((this.nextCheckAt - Date.now()) / 1000)
        : 0;
      const stObj = {
        running: this.monitorRunning,
        checking: this._monitorBusy,
        market_open: mkt.is_open,
        cn_market_open: this.isCnTradingHoursNow(),
        paused_by_market: Boolean(this.monitorRunning && !mkt.is_open && !(this.store.watchlist || []).some((w) => w && /^crypto\./i.test(String(w.secid || "")))),
        auto_monitor_cn: this.store.settings.auto_monitor_cn !== false,
        interval: this.store.settings.monitor_interval || 180,
        next_check_in: nextIn,
        last_check: this.lastCheckTime,
        last_event_id: this.lastEventId,
        states: this.monitorStates,
        events: this.monitorEvents.filter((e) => e.id > since),
        all_events: this.monitorEvents,
        diag_summary: (root.HaoziDiagRing && typeof root.HaoziDiagRing.summary === "function") ? root.HaoziDiagRing.summary() : null,
      };
      const _apForShield = (this._apState && typeof this._apState === "object" && Array.isArray(this._apState.holdings))
        ? Object.assign({}, this._apState, {
            holdings: this._apState.holdings.map((h) => {
              if (!h || typeof h !== "object") return h;
              const rawId = String(h.secid || h.code || "").trim();
              if (!rawId) return h;
              const pH = parseSecid(rawId);
              const normSid = pH.secid || rawId;
              const ccy = String(h.currency || currencyOfSecid(normSid, h.region || pH.region) || "CNY").toUpperCase();
              const fx = toPosNum(h.fx_rate, fxRateToCny(ccy));
              return Object.assign({}, h, { secid: normSid, currency: ccy, fx_rate: fx });
            }),
          })
        : this._apState;
      stObj.holdings_shield = _v1100BuildHoldingsShield(stObj, _apForShield);
      return stObj;
    }
    _scheduleNextMonitor() {
      if (this.monitorTimer) { clearTimeout(this.monitorTimer); this.monitorTimer = null; }
      if (!this.monitorRunning || this.monitorPausedBg) return;
      const gen = (this._monGen = (this._monGen || 0) + 1);
      const sec = Math.max(15, Math.min(3600, Number(this.store.settings.monitor_interval || 60)));
      this.nextCheckAt = Date.now() + sec * 1000;
      this.monitorTimer = setTimeout(() => {
        if (!this.monitorRunning || this.monitorPausedBg || this._monGen !== gen) return;
        const nextStep = () => {
          if (this.monitorRunning && !this.monitorPausedBg && this._monGen === gen) {
            this._scheduleNextMonitor();
          }
        };
        if (buildMarketStatus().is_open || (this.store.watchlist || []).some((w) => w && /^crypto\./i.test(String(w.secid || "")))) {
          this.runMonitorCheck().catch(() => {}).finally(nextStep);
        } else {
          nextStep();
        }
      }, sec * 1000);
    }
    isCnTradingHoursNow(d) {
      const dt = d instanceof Date ? d : new Date();
      const cn = new Date(dt.getTime() + 8 * 3600 * 1000);
      const day = cn.getUTCDay();
      if (day === 0 || day === 6) return false;
      const dStr = cn.toISOString().slice(0, 10);
      if (typeof CN_HOLIDAYS !== "undefined" && CN_HOLIDAYS.has(dStr)) return false;
      const hm = cn.getUTCHours() * 100 + cn.getUTCMinutes();
      return (hm >= 915 && hm <= 1130) || (hm >= 1300 && hm <= 1505);
    }
    autoStartMonitorIfCnTrading() {
      const _pcBaseAuto = (this.store.settings.use_pc_server && this.store.settings.pc_server_url) ? validatePcServerUrl(this.store.settings.pc_server_url) : "";
      if (_pcBaseAuto && !this._isLanCircuitOpen(_pcBaseAuto)) return { started: false, reason: "pc_server_mode", status: null };
      if (this.monitorRunning) return { started: false, reason: "already_running", status: this.getMonitorStatus(0) };
      if (this.store.settings.auto_monitor_cn === false) return { started: false, reason: "disabled", status: this.getMonitorStatus(0) };
      if (!Array.isArray(this.store.watchlist) || !this.store.watchlist.length) return { started: false, reason: "empty_watchlist", status: this.getMonitorStatus(0) };
      if (this._monManualStoppedDay && this._monManualStoppedDay === localDateStr()) return { started: false, reason: "manual_stopped_today", status: this.getMonitorStatus(0) };
      if (!this.isCnTradingHoursNow()) return { started: false, reason: "cn_market_closed", status: this.getMonitorStatus(0) };
      const sec = Math.max(15, Math.min(600, Number(this.store.settings.monitor_interval || 180)));
      const st = this.startMonitor(sec);
      return { started: true, reason: "cn_trading_auto_start", status: st };
    }
    startMonitor(intervalSec) {
      const sec = Math.max(15, Math.min(600, Number(intervalSec || this.store.settings.monitor_interval || 180)));
      this.store.settings.monitor_interval = sec;
      this.store.saveSettings().catch(() => {});
      this._monManualStoppedDay = "";
      if (this.monitorTimer) { clearTimeout(this.monitorTimer); this.monitorTimer = null; }
      this.monitorRunning = true;
      this.monitorPausedBg = false;
      if (Native && typeof Native.scheduleBgRefresh === "function") Native.scheduleBgRefresh(true).catch(() => {});
      const gen = (this._monGen = (this._monGen || 0) + 1);
      this.runMonitorCheck().catch(() => {}).finally(() => {
        if (this.monitorRunning && !this.monitorPausedBg && this._monGen === gen) {
          this._scheduleNextMonitor();
        }
      });
      return this.getMonitorStatus(0);
    }
    stopMonitor(isManual = true) {
      this._monGen = (this._monGen || 0) + 1;
      if (this.monitorTimer) {
        clearTimeout(this.monitorTimer);
        this.monitorTimer = null;
      }
      if (this._monitorAbortCtrl) {
        try { this._monitorAbortCtrl.abort(); } catch (_) {}
        this._monitorAbortCtrl = null;
      }
      this.monitorRunning = false;
      this.monitorPausedBg = false;
      this.nextCheckAt = 0;
      if (isManual !== false) {
        this._monManualStoppedDay = localDateStr();
        if (Native && typeof Native.scheduleBgRefresh === "function") Native.scheduleBgRefresh(false).catch(() => {});
      }
      return this.getMonitorStatus(0);
    }
    // === v18.5.0 Champion AutoPilot Engine (1:1 parity with Windows) ===
    async _loadAutopilotState() {
      if (this._apState && !this._apLoadFailed) return this._apState;
      if (this._apLoadPromise) return await this._apLoadPromise;
      const work = (async () => {
        const def = { total_capital: 200000, initial_capital: 200000, cash: 200000, u1_profile: "elite_4s", alloc_mode: "cash_sweep", max_slots: 4, cushion_pct: 8.0, exec_mode: "d14a_real_champ", peak_equity: 200000, daily_orders: {}, idempotency_keys: [], trade_history: [], cashflows: [], daily_nav_series: [], holdings: [], updated_at: cnTimeStr() };
        this._apLoadFailed = false;
        this._apIsFresh = false;
        try {
          const raw = await Native.storageGet("autopilot_state");
          if (!raw) { this._apIsFresh = true; }
          if (raw) {
            const obj = JSON.parse(raw);
            if (isPlainObject(obj)) {
              const _tcNum = obj.total_capital != null && obj.total_capital !== "" && typeof obj.total_capital !== "boolean" ? Number(obj.total_capital) : NaN;
              def.total_capital = Number.isFinite(_tcNum) ? Math.max(0, Math.min(1e9, _tcNum)) : 200000;
              const _icNum = obj.initial_capital != null && obj.initial_capital !== "" && typeof obj.initial_capital !== "boolean" ? Number(obj.initial_capital) : NaN;
              def.initial_capital = (Number.isFinite(_icNum) && _icNum >= 0) ? Math.max(0, Math.min(1e9, _icNum)) : def.total_capital;
              const _cNum = obj.cash != null && obj.cash !== "" && typeof obj.cash !== "boolean" ? Number(obj.cash) : NaN;
              def.cash = Math.max(0, Math.min(1e9, Number.isFinite(_cNum) ? _cNum : def.total_capital));
              def.u1_profile = "elite_4s";
              const _rawAm = String(obj.alloc_mode || "").trim().toLowerCase();
              def.alloc_mode = (_rawAm === "barbell_75_25") ? "barbell_75_25" : "cash_sweep";
              const _defMs = 4;
              const _ms = Number(obj.max_slots);
              def.max_slots = (Number.isFinite(_ms) && _ms >= 1) ? Math.max(1, Math.min(4, Math.round(_ms))) : _defMs;
              def.exec_mode = ["d14a_real_champ", "d14b_low_dd", "r20c_pyramid", "r20b_high_win"].includes(obj.exec_mode) ? obj.exec_mode : "d14a_real_champ";
              const _rawPeakObj = Number(obj.peak_equity);
              const _hasCfPeakAdj = Boolean(obj.peak_adjusted_by_cashflow || (Array.isArray(obj.cashflows) && obj.cashflows.length > 0));
              def.peak_adjusted_by_cashflow = _hasCfPeakAdj;
              def.peak_equity = (Number.isFinite(_rawPeakObj) && _rawPeakObj > 0 && _hasCfPeakAdj)
                ? _rawPeakObj
                : Math.max(def.total_capital, (Number.isFinite(_rawPeakObj) && _rawPeakObj > 0) ? _rawPeakObj : def.total_capital);
              def.daily_orders = isPlainObject(obj.daily_orders) ? obj.daily_orders : {};
              def.idempotency_keys = Array.isArray(obj.idempotency_keys) ? obj.idempotency_keys.slice(-200) : [];
              def.trade_history = Array.isArray(obj.trade_history) ? obj.trade_history.slice(-500) : [];
              def.cashflows = Array.isArray(obj.cashflows) ? obj.cashflows.filter((x) => x && typeof x === "object") : [];
              def.daily_nav_series = Array.isArray(obj.daily_nav_series)
                ? obj.daily_nav_series.filter((x) => x && typeof x === "object" && typeof x.date === "string" && x.date.length >= 10 && Number.isFinite(Number(x.equity))).slice(-365)
                : [];
              def.cushion_pct = Math.max(3, Math.min(20, Number(obj.cushion_pct) || 8.0));
              if (Array.isArray(obj.holdings)) {
                def.holdings = obj.holdings.filter((h) => h && h.secid && Number(h.shares) > 0 && Number(h.entry_price) > 0);
              }
            }
          }
          this._apState = def;
          return def;
        } catch (err) {
          this._apLoadFailed = true;
          this._apState = def;
          return def;
        }
      })();
      this._apLoadPromise = work;
      try {
        return await work;
      } finally {
        if (this._apLoadPromise === work) this._apLoadPromise = null;
      }
    }
    async _saveAutopilotState(st) {
      if (this._apLoadFailed) {
        throw new Error("智能领航本地档案读取异常，为防覆盖已阻止写入，请重启应用后重试");
      }
      this._apIsFresh = false;
      st = st || this._apState;
      if (!st) return null;
      st.updated_at = cnTimeStr();
      const savedOk = await Native.storageSet("autopilot_state", JSON.stringify(st));
      if (savedOk === false) {
        throw new Error("本地存储空间不足或写入失败，数据未落盘，请清理空间后重试或导出备份");
      }
      this._apState = st;
      return st;
    }
    _persistProvenPool(items, rejMap) {
      try {
        if (typeof localStorage === "undefined") return;
        const compact = (Array.isArray(items) ? items : []).slice(0, 80).map((x) => ({
          secid: x.secid, code: x.code, name: x.name, sector: x.sector, asset_type: x.asset_type, market_label: x.market_label, type_label: x.type_label,
          action: x.action, radar_type: x.radar_type, timing_tier: x.timing_tier || "", timing_label: x.timing_label || "",
          score: x.score, buy_resonance: x.buy_resonance, hold_resonance: x.hold_resonance, beats_bh: x.beats_bh,
          best_mode: x.best_mode, best_mode_label: x.best_mode_label, trade_count: x.trade_count,
          total_return_pct: x.total_return_pct, win_rate_pct: x.win_rate_pct, max_drawdown_pct: x.max_drawdown_pct,
          excess_vs_bh_pct: x.excess_vs_bh_pct, profit_factor: x.profit_factor ?? 0, calmar: x.calmar ?? 0,
          atr_pct: x.atr_pct ?? null, bias20_pct: x.bias20_pct ?? null, days_since_entry: x.days_since_entry ?? null, near_buy_dist_pct: x.near_buy_dist_pct ?? null,
          dk_buy: !!x.dk_buy, v7_buy: !!x.v7_buy, v6_buy: !!x.v6_buy, dk_return_pct: x.dk_return_pct ?? null, dk_win_pct: x.dk_win_pct ?? null, v7_return_pct: x.v7_return_pct ?? null, v7_win_pct: x.v7_win_pct ?? null, v6_return_pct: x.v6_return_pct ?? null, v6_win_pct: x.v6_win_pct ?? null, proven_badge: x.proven_badge, strategy_proven: true, weather_score: x.weather_score ?? null, weather_alignment: x.weather_alignment || "", caution_breakout: Boolean(x.caution_breakout),
        }));
        const rejObj = rejMap instanceof Map ? Object.fromEntries(Array.from(rejMap.entries()).slice(0, 120)) : {};
        const _bj = new Date(Date.now() + 8 * 3600000), _scanDate = localDateStr(), _bjMins = _bj.getUTCHours() * 60 + _bj.getUTCMinutes(), _wk = _bj.getUTCDay();
        const _settled = (_wk === 0 || _wk === 6 || _bjMins >= 905);
        localStorage.setItem("hz_ios_proven_pool_v4_win55", JSON.stringify({ ts: Date.now(), scan_date: _scanDate, updated_at: cnTimeStr(), post_close_settled: _settled, pool_key: this._lastPoolKey || "", items: compact, rej: rejObj }));
      } catch (_) {}
    }
    _isPoolFreshToday(meta) {
      if (!meta || !meta.scan_date || meta.scan_date !== localDateStr()) return false;
      const _bj = new Date(Date.now() + 8 * 3600000), _wk = _bj.getUTCDay(), _m = _bj.getUTCHours() * 60 + _bj.getUTCMinutes();
      const _age = Math.max(0, Date.now() - Number(meta.ts || meta.scan_ts || 0));
      if (_wk >= 1 && _wk <= 5 && _m >= 565 && _m <= 905 && _age > 1200000) return false;
      if (_wk >= 1 && _wk <= 5 && _m >= 905 && !meta.post_close_settled) return false;
      return true;
    }
    _hydrateProvenPool() {
      try {
        if (Array.isArray(this._lastPoolItems) && this._lastPoolItems.length && this._lastPoolMeta && this._isPoolFreshToday(this._lastPoolMeta)) return;
        if (typeof localStorage === "undefined") return;
        const raw = localStorage.getItem("hz_ios_proven_pool_v4_win55");
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.items) || !this._isPoolFreshToday(parsed)) { this._lastPoolItems = []; this._lastPoolMeta = null; return; }
        this._lastPoolItems = parsed.items.filter((x) => x && parseSecid(x.secid || x.code).region === "CN" && !isIndexSecid(parseSecid(x.secid || x.code).secid) && x.timing_tier !== "FILTERED_OUT" && evaluateStrategyProven(x).passed);
        this._lastPoolMeta = { ts: parsed.ts, scan_date: parsed.scan_date, updated_at: parsed.updated_at, post_close_settled: !!parsed.post_close_settled }; if (!this._lastPoolPayload) { const _it = this._lastPoolItems, _hh = (String(parsed.updated_at || "").match(/\d{2}:\d{2}/) || [""])[0]; this._lastPoolKey = parsed.pool_key || ""; this._lastPoolPayload = { ok: true, kind: "quality_pool", status: "done", _poolKey: parsed.pool_key || "", range_label: "近1年", limit: _it.length, updated_at: parsed.updated_at, scan_date: parsed.scan_date, scan_ts: parsed.ts, post_close_settled: !!parsed.post_close_settled, is_today: true, is_stale: false, freshness_label: parsed.post_close_settled ? `今日收盘已定稿 · ${_hh}` : `今日 ${_hh} 已更新`, counts: { total: _it.length, stocks: _it.length, etfs: 0, buy: _it.filter((x) => x.timing_tier === "FRESH_BUY").length, buy_any: _it.filter((x) => x.timing_tier === "FRESH_BUY").length, near_buy: _it.filter((x) => x.timing_tier === "NEAR_BUY").length, early_hold: 0, dual_buy: _it.filter((x) => Number(x.buy_resonance || 0) >= 2).length, triple_buy: _it.filter((x) => Number(x.buy_resonance || 0) >= 3).length, watch: _it.filter((x) => x.timing_tier === "NEAR_BUY").length, sell: 0, excluded_unproven: 0 }, top10: _it.slice(0, 10), sector_strengths: [], items: _it }; }
        if (parsed.rej && typeof parsed.rej === "object" && !(this._lastPoolRejected instanceof Map)) this._lastPoolRejected = new Map(Object.entries(parsed.rej));
      } catch (_) {}
    }
    _getCachedL1Bars() { const c = this.data && this.data.klineCache, pick = (sid) => { if (!c) return null; for (const [k, v] of c.entries()) if (k.endsWith(`|${sid}`) && v && Array.isArray(v.bars) && v.bars.length >= 60) return v.bars; return null; }; return { hs300Bars: pick("1.000300"), cybBars: pick("0.399006") }; }
    async _ensureL1Bars(signal, timeoutMs = 1200) { let r = this._getCachedL1Bars(); if (r.hs300Bars && r.cybBars) return r; try { const [a, b] = await Promise.race([Promise.all([r.hs300Bars ? { bars: r.hs300Bars } : this.data.getKline("1.000300", null, false, signal).catch(() => null), r.cybBars ? { bars: r.cybBars } : this.data.getKline("0.399006", null, false, signal).catch(() => null)]), new Promise((res) => setTimeout(() => res([null, null]), timeoutMs))]); r = { hs300Bars: (a && Array.isArray(a.bars) && a.bars.length >= 60) ? a.bars : r.hs300Bars, cybBars: (b && Array.isArray(b.bars) && b.bars.length >= 60) ? b.bars : r.cybBars }; } catch (_) {} return r; }
    async _evalOneProvenOnDemand(sid, cd, nm, sec, signal) {
      try {
        const kl = await this.data.getKline(sid, this.store.settings.data_source || "auto", false, signal);
        const bars = (kl && Array.isArray(kl.bars)) ? kl.bars : [];
        if (bars.length < 160) return { passed: false, exclude_reason: "次新或K线数据不足，无法验证历史策略", proven_badge: "" };
        const _lDt = bars[bars.length - 1] && bars[bars.length - 1].date; if (_lDt && (Date.now() - Date.parse(`${_lDt}T15:00:00+08:00`)) > 6 * 86400000) return { passed: false, exclude_reason: "K线数据已停更超过6日，已拦截", proven_badge: "" };
        if (/(银行|农商行|城商行|保险|水电|电力|公用|公路|高速|铁建|中铁|中建|交建|电建|中冶|中国化学|中国核建|中国能建|中国中车|中国建筑|中国移动|中国电信|中国联通|煤炭|石油|石化|港口)/.test(`${nm || ""} ${sec || ""}`)) return { passed: false, exclude_reason: "防守低波权重股，已拦截", proven_badge: "" };
        const _mOd = inferMeta(sid || cd, nm), _l1Od = await this._ensureL1Bars(signal, 1200);
        const ind = Quant.computeIndicators(bars, { mode: "d14a" }, _mOd.secid || sid || cd);
        const rk = "1y", btOpts = { mode_switch_cooldown: true, includeSeries: false, code: _mOd.secid || sid || cd, region: _mOd.region || "CN", assetType: _mOd.asset_type || "stock", asset_type: _mOd.asset_type || "stock", name: nm || _mOd.name, isIndex: isIndexSecid(_mOd.secid || sid, _mOd), hs300Bars: _l1Od.hs300Bars || null, cybBars: _l1Od.cybBars || null };
        const rD14 = Quant.runBacktest(ind, "d14a", { mode: "d14a" }, rk, null, null, btOpts);
        const rS1 = Quant.runBacktest(ind, "s1_vol_tgt", { mode: "s1_vol_tgt" }, rk, null, null, btOpts);
        const rV3B = Quant.runBacktest(ind, "v3_b", { mode: "v3_b" }, rk, null, null, btOpts);
        const modes = [{ key: "s1_vol_tgt", res: rS1 }, { key: "d14a", res: rD14 }, { key: "v3_b", res: rV3B }];
        const _mRetFin = (m) => (m && m.total_return_pct != null && m.total_return_pct !== "" && Number.isFinite(Number(m.total_return_pct))) ? Number(m.total_return_pct) : -999;
        modes.sort((a, b) => _mRetFin(b.res && b.res.metrics) - _mRetFin(a.res && a.res.metrics));
        const bm = modes[0].res.metrics || {}, ret = Number(bm.total_return_pct || 0), bench = Number(bm.benchmark_return_pct || 0);
        const rec = {
          secid: sid, code: cd, name: nm, sector: sec, score: Math.round(50 + ret * 0.25),
          best_mode: modes[0].key, best_mode_label: Quant.MODE_LABELS[modes[0].key] || modes[0].key,
          buy_resonance: (rD14.latest.action === "BUY" ? 1 : 0) + (rS1.latest.action === "BUY" ? 1 : 0) + (rV3B.latest.action === "BUY" ? 1 : 0), dk_buy: rS1.latest.action === "BUY", v7_buy: rV3B.latest.action === "BUY", v6_buy: rD14.latest.action === "BUY", dk_return_pct: Number((rS1.metrics || {}).total_return_pct || 0), dk_win_pct: Number((rS1.metrics || {}).win_rate_pct || 0), v7_return_pct: Number((rV3B.metrics || {}).total_return_pct || 0), v7_win_pct: Number((rV3B.metrics || {}).win_rate_pct || 0), v6_return_pct: Number((rD14.metrics || {}).total_return_pct || 0), v6_win_pct: Number((rD14.metrics || {}).win_rate_pct || 0),
          trade_count: Number(bm.trade_count || bm.trades || 0), total_return_pct: ret, profit_factor: Number(bm.profit_factor || 0),
          win_rate_pct: Number(bm.win_rate_pct || 0), max_drawdown_pct: Number(bm.max_drawdown_pct || 0),
          excess_vs_bh_pct: +(ret - bench).toFixed(2), beats_bh: ret >= bench, calmar: Number(bm.calmar_ratio || 0), weather_score: (modes[0].res.latest.weather && modes[0].res.latest.weather.score != null) ? modes[0].res.latest.weather.score : null, weather_alignment: (modes[0].res.latest.weather && modes[0].res.latest.weather.alignment) || "", caution_breakout: Boolean(modes[0].res.latest.weather && modes[0].res.latest.weather.alignment === "caution_breakout"),
        };
        const ev = evaluateStrategyProven(rec);
        return ev.passed ? Object.assign({}, ev, { rec }) : ev;
      } catch (_) {
        return { passed: false, exclude_reason: "历史策略回测校验超时，已拦截", proven_badge: "" };
      }
    }
    async buildAutopilotPlan(signal, forceRefresh = false) {
      const st = await this._loadAutopilotState();
      const todayBj = localDateStr();
      const radar = this.store.radarCache || {};
      const mm = radar.market_m || radar.market_filter || {};
      const regimeCode = String(mm.regime_code || mm.status || "IDLE").toUpperCase();
      const s6 = mm.index_score_6 ?? null;
      const brPct = mm.breadth_ma50_pct ?? null;
      const maxSlots = Math.max(1, Math.min(30, Math.round(Number(st.max_slots) || 4)));
      const cushionPct = Number(st.cushion_pct || 8.0);
      const buyFee = 0.0015, sellFee = 0.0020;
      let shouldTrade = false, tradeLevel = "idle", targetSlots = 0, weatherIcon = "⛅";
      let headline = "尚未更新今日全市场扫描 · 暂不发新买单";
      let sub = "请先刷新获取最新大盘状态与候选列表；您现有的持仓止损风控已正常生效";
      const tg = isPlainObject(mm.trinity_gates) ? mm.trinity_gates : null;
      const tgSfx = tg && tg.summary ? `（${tg.summary}）` : "";
      if (regimeCode === "ATTACK") {
        shouldTrade = true; tradeLevel = "attack"; targetSlots = maxSlots; weatherIcon = "☀️";
        headline = `双核进攻 · 最多满配 ${maxSlots} 只龙头`;
        sub = `大盘晴朗，U1 双核引擎（双核驭波 + 磐石稳趋）正常进攻配置${tgSfx}`;
      } else if (regimeCode === "HALF") {
        shouldTrade = true; tradeLevel = "half"; targetSlots = maxSlots >= 5 ? 2 : 1; weatherIcon = "🌤️";
        headline = `结构分化控仓 · 精选 ${targetSlots} 只强龙`;
        sub = `双核驭波按20日下行波动率自适应控仓，优先关注趋势较强的板块与标的${tgSfx}`;
      } else if (regimeCode === "WARN_DAY1") {
        shouldTrade = false; tradeLevel = "warn"; targetSlots = 0; weatherIcon = "🌧️";
        headline = "首日防抖 · 暂停新买守现有持仓";
        sub = `U1 双核暂停新开仓，守好现有持仓止损线，不盲目恐慌割肉${tgSfx}`;
      } else if (regimeCode === "MELTDOWN") {
        shouldTrade = false; tradeLevel = "meltdown"; targetSlots = 0; weatherIcon = "⛈️";
        headline = `弱市熔断 · 激活D15补跌盾（${cushionPct}%豁免线）`;
        sub = `暂停新买：亏损或浮盈<${cushionPct}%仓位按D15盾防守止血；浮盈≥${cushionPct}%强龙豁免保留并收紧止损${tgSfx}`;
      }
      this._hydrateProvenPool();
      const provenPoolMap = new Map(), rejectedPoolMap = new Map(this._lastPoolRejected instanceof Map ? this._lastPoolRejected : []), provenActionable = [];
      for (const pit of (Array.isArray(this._lastPoolItems) ? this._lastPoolItems : [])) {
        if (!isPlainObject(pit)) continue;
        const parsedPit = parseSecid(pit.secid || pit.code);
        if (parsedPit.region !== "CN" || isIndexSecid(parsedPit.secid)) continue;
        const psid = parsedPit.secid, pcd = String(pit.code || (psid.split(".")[1] || psid)).trim();
        if (!psid) continue;
        const ev = evaluateStrategyProven(pit);
        if (ev.passed) {
          const enr = Object.assign({}, pit, { strategy_proven: true, proven_badge: ev.proven_badge, proven_exclude_reason: "" });
          provenPoolMap.set(psid, enr); if (pcd) provenPoolMap.set(pcd, enr);
          const isFreshBuyPit = (pit.timing_tier === "FRESH_BUY") || (!pit.timing_tier && (Number(pit.buy_resonance || 0) >= 1 || pit.action === "BUY"));
          if (isFreshBuyPit) provenActionable.push(enr);
        } else { rejectedPoolMap.set(psid, ev.exclude_reason); if (pcd) rejectedPoolMap.set(pcd, ev.exclude_reason); }
      }
      const candMap = new Map(), rawCands = [], seenRawSid = new Set();
      for (const pit of provenActionable) { const psid = parseSecid(pit.secid || pit.code).secid; if (psid && !seenRawSid.has(psid)) { seenRawSid.add(psid); rawCands.push(pit); } }
      for (const k of ["buy_candidates", "candidates", "top_picks"]) {
        if (Array.isArray(radar[k])) for (const it of radar[k]) {
          if (!isPlainObject(it)) continue;
          const rParsed = parseSecid(it.secid || it.code);
          if (rParsed.region !== "CN" || isIndexSecid(rParsed.secid)) continue;
          const rsid = rParsed.secid;
          if (rsid && seenRawSid.has(rsid)) continue;
          if (rsid) seenRawSid.add(rsid);
          rawCands.push(it);
        }
      }
      // v18.5.0: Never inject fake-scored watchlist_fallback candidates
      const needSids = [];
      for (const h of st.holdings) needSids.push(h.secid);
      for (const it of rawCands.slice(0, 15)) {
        const sid = parseSecid(it.secid || it.code).secid;
        if (sid) {
          if (!candMap.has(sid)) candMap.set(sid, it);
          if (!needSids.includes(sid)) needSids.push(sid);
        }
      }
      let liveQ = {};
      if (needSids.length) {
        try { liveQ = await this.data.getQuotes(needSids, this.store.settings.data_source || "auto", signal, Boolean(forceRefresh)); } catch (_) {}
      }
      const lotRules = (cd) => this._lotRules(cd);
      const sellFeeFor = (sidOrCd) => defaultTradeFeeRate(sidOrCd, "SELL");
      const roundHalf = (shares, cd) => this._roundHalf(shares, cd);
      const sellOrders = [], holdPlans = [], heldSet = new Set();
      let estSellProceeds = 0, holdMktVal = 0;
      const _apKlineMap = new Map();
      const _needKlSids = [];
      for (const h of st.holdings) {
        const _hs = parseSecid(h.secid).secid;
        const _ci = candMap.get(_hs) || {};
        if (!(Number(_ci.atr || 0) > 0) || !(Number(_ci.ma20 || 0) > 0)) _needKlSids.push(_hs);
      }
      if (_needKlSids.length) {
        const _prefSrc = this.store.settings.data_source || "auto";
        await Promise.all(_needKlSids.slice(0, 8).map(async (_ks) => {
          try { _apKlineMap.set(_ks, await this.data.getKline(_ks, _prefSrc, false, signal)); } catch (e) { if (e && e.name === "AbortError") throw e; }
        }));
      }
      for (const h of st.holdings) {
        const sid = parseSecid(h.secid).secid;
        const cd = h.code || sid.split(".")[1] || sid;
        heldSet.add(sid); heldSet.add(cd);
        const q = liveQ[sid] || {};
        const cinfo = candMap.get(sid) || {};
        const liveNm = String(q.name || cinfo.name || "").trim();
        if (liveNm && liveNm !== cd && (!h.name || h.name === cd)) {
          h.name = liveNm;
          st._dirtyV701 = true;
        }
        const entryPx = Number(h.entry_price);
        const _rawLivePx = Number(q.price);
        const _rawCandPx = Number(cinfo.close);
        const _hasLiveQ = Number.isFinite(_rawLivePx) && _rawLivePx > 0;
        const quoteStale = !_hasLiveQ;
        let curPx = _hasLiveQ ? _rawLivePx : ((Number.isFinite(_rawCandPx) && _rawCandPx > 0) ? _rawCandPx : entryPx);
        if (!(Number.isFinite(curPx) && curPx > 0)) curPx = entryPx;
        const oldPeak = Number(h.peak_price || entryPx);
        const peakPx = Math.max(oldPeak, curPx);
        const _p6134 = parseSecid(sid);
        const _r6134 = _p6134.region;
        const shares = (_r6134 === "CRYPTO" || _r6134 === "US" || Boolean(_p6134.isOtcFund) || /^of\./i.test(sid)) ? (Math.round(Number(h.shares || 0) * 1e8) / 1e8) : Math.round(Number(h.shares));
        const fx = toPosNum(h.fx_rate, fxRateToCny(currencyOfSecid(sid)));
        const mktVal = Math.round(shares * curPx * fx * 100) / 100;
        holdMktVal += mktVal;
        const pnlPct = entryPx > 0 ? Math.round(((curPx / entryPx) - 1) * 10000) / 100 : 0;
        const pnlAmt = Math.round((curPx - entryPx) * shares * fx * 100) / 100;
        const hRegion = (inferMeta(sid).region || "CN").toUpperCase();
        const isT1 = hRegion === "CN" && Boolean(h.entry_date && String(h.entry_date).slice(0, 10) === todayBj);
        let atrVal = Number(cinfo.atr || 0);
        if (!(atrVal > 0) && Number(cinfo.atr_pct || 0) > 0) atrVal = curPx * (Number(cinfo.atr_pct) / 100);
        let ma20Val = Number(cinfo.ma20 || 0);
        let biasVal = cinfo.bias20_pct != null ? Number(cinfo.bias20_pct) : (cinfo.bias20 != null ? Number(cinfo.bias20) : null);
        if (!(atrVal > 0) || !(ma20Val > 0)) {
          try {
            const kr = _apKlineMap.get(sid) || await this.data.getKline(sid, this.store.settings.data_source || "auto", false, signal);
            const bars = (kr && Array.isArray(kr.bars)) ? kr.bars : [];
            const closes = bars.map((b) => Number(b.close || 0)).filter((v) => v > 0);
            if (closes.length >= 20) {
              if (!(ma20Val > 0)) ma20Val = roundAdaptivePrice(closes.slice(-20).reduce((a, b) => a + b, 0) / 20);
              if (biasVal == null && ma20Val > 0) biasVal = Math.round(((curPx / ma20Val) - 1) * 10000) / 100;
            }
            if (!(atrVal > 0) && bars.length >= 15) {
              const trs = [];
              for (let k = Math.max(1, bars.length - 14); k < bars.length; k++) {
                const hv = Number(bars[k].high || bars[k].close || 0);
                const lv = Number(bars[k].low || bars[k].close || 0);
                const pcv = Number(bars[k - 1].close || 0);
                if (hv > 0 && lv > 0 && pcv > 0) trs.push(Math.max(hv - lv, Math.abs(hv - pcv), Math.abs(lv - pcv)));
              }
              if (trs.length) atrVal = roundAdaptivePrice(trs.reduce((a, b) => a + b, 0) / trs.length);
            }
          } catch (klErr) {
            if (klErr && klErr.name === "AbortError") throw klErr;
          }
        }
        const atrEst = atrVal > 0 ? atrVal : (curPx * 0.032);
        const oldStop = Number(h.stop_price || 0);
        const beFloor = (peakPx >= entryPx * 1.18 || pnlPct >= 18.0 || Boolean(h.halved)) ? entryPx * 1.012 : 0;
        let baseStop = roundAdaptivePrice(Math.max(oldStop, entryPx * 0.93, beFloor, peakPx - (regimeCode === "ATTACK" ? 2.4 : 2.0) * atrEst));
        if (peakPx > oldPeak + 1e-12 || baseStop > oldStop + 1e-12) {
          h.peak_price = roundAdaptivePrice(peakPx);
          h.stop_price = baseStop;
          st._dirtyV701 = true;
        }
        const tightStop = roundAdaptivePrice(Math.max(baseStop, peakPx - 1.38 * atrEst, entryPx * 1.01));
        const ma20Ref = ma20Val > 0 ? ma20Val : roundAdaptivePrice(peakPx * 0.945);
        const bias20Pct = biasVal != null ? biasVal : (ma20Ref > 0 ? ((curPx / ma20Ref) - 1) * 100 : 0);
        const secSellFee = sellFeeFor(sid || cd);
        const cushionActive = pnlPct >= cushionPct;
        const _hCur = currencyOfSecid(sid);
        const hSym = _hCur === "USD" ? "$" : (_hCur === "HKD" ? "HK$" : "¥");
        const curPxR = roundAdaptivePrice(curPx);
        let sellType = null, sellReason = "";
        const _isDefEtfH = (cd === "511260" || cd === "518880" || sid === "1.511260" || sid === "1.518880");
        let holdUntil = _isDefEtfH
          ? "🛡️ 防御压舱/泊车底仓 · 不随大盘熔断清仓，按今日配置模式动态调仓"
          : `跌破移动止损 ${hSym}${fmtAdaptivePrice(baseStop)} 时全清离场`;
        if (_isDefEtfH) {
          // 防守压舱/泊车 ETF 不受股票止损与大盘熔断清仓规则约束
        } else if (curPx <= baseStop) {
          sellType = "SELL_ALL";
          sellReason = `触发策略移动止损（现价 ${hSym}${fmtAdaptivePrice(curPx)} ≤ 止损 ${hSym}${fmtAdaptivePrice(baseStop)}），果断全清`;
        } else if (regimeCode === "MELTDOWN") {
          if (!cushionActive) {
            sellType = "SELL_ALL";
            sellReason = `大盘雷暴熔断且浮盈 ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}% 不足 ${cushionPct}% 安全垫，全清防守`;
          } else {
            const guardLine = roundAdaptivePrice(Math.max(tightStop, ma20Ref));
            if (curPx < guardLine) {
              sellType = "SELL_ALL";
              sellReason = `大盘熔断且跌破保护防线（${hSym}${fmtAdaptivePrice(guardLine)}），全清锁定利润`;
            } else if (pnlPct >= 15.0) {
              sellType = "SELL_HALF";
              sellReason = `大盘熔断但浮盈达 +${pnlPct.toFixed(1)}%（已达安全垫），建议先卖一半落袋，余仓沿 ${hSym}${fmtAdaptivePrice(guardLine)} 博弈`;
            } else {
              holdUntil = `🛡️ ${cushionPct}% 浮盈安全垫生效：跌破收紧防线 ${hSym}${fmtAdaptivePrice(guardLine)} 立即全清`;
            }
          }
        } else if (pnlPct >= 20.0 && bias20Pct >= 18.0) {
          sellType = "SELL_HALF";
          sellReason = `浮盈达 +${pnlPct.toFixed(1)}% 且短线加速超买（偏离20日线 +${bias20Pct.toFixed(1)}%），先卖一半锁利`;
        } else if (cushionActive) {
          holdUntil = `🛡️ 已达到 ${cushionPct}% 浮盈安全垫：继续持有，跌破移动止损 ${hSym}${fmtAdaptivePrice(baseStop)} 时止盈`;
        }
        const cProg = Math.round(Math.max(0, Math.min(100, (pnlPct / cushionPct) * 100)));
        const isSuspH = Boolean(q.suspended);
        const hSector = String(h.sector || cinfo.sector || cinfo.industry || "").trim() || this._resolveSectorKey({ code: cd, name: h.name });
        const hMeta = {
          halved: Boolean(h.halved),
          entry_date: h.entry_date ? String(h.entry_date).slice(0, 10) : null,
          peak_price: roundAdaptivePrice(peakPx),
          sector: hSector,
          quote_stale: quoteStale,
        };
        if (sellType && (isT1 || isSuspH)) {
          const lockMsg = isSuspH ? `今日停牌不可交易：复牌首日优先执行「${sellReason}」` : `今日新买（T+1 锁仓）：明日开盘优先观察「${sellReason}」`;
          holdPlans.push(Object.assign({ secid: sid, code: cd, name: h.name, shares, entry_price: entryPx, current_price: curPxR, market_value: mktVal, pnl_pct: pnlPct, pnl_amount: pnlAmt, stop_price: baseStop, cushion_active: cushionActive, cushion_progress_pct: cProg, t1_locked: isT1, suspended: isSuspH, hold_until: lockMsg }, hMeta));
          continue;
        }
        if (sellType === "SELL_HALF") {
          const [halfSh, note] = roundHalf(shares, sid || cd);
          if (halfSh <= 0) {
            holdPlans.push(Object.assign({ secid: sid, code: cd, name: h.name, shares, entry_price: entryPx, current_price: curPxR, market_value: mktVal, pnl_pct: pnlPct, pnl_amount: pnlAmt, stop_price: tightStop, cushion_active: cushionActive, cushion_progress_pct: cProg, t1_locked: false, hold_until: `${note}；止损已收紧至 ${hSym}${fmtAdaptivePrice(tightStop)}` }, hMeta));
            continue;
          }
          const proceeds = Math.round(halfSh * curPx * fx * (1 - secSellFee) * 100) / 100;
          estSellProceeds += proceeds;
          const remSh = Math.round((shares - halfSh) * 1e6) / 1e6;
          sellOrders.push({
            secid: sid, code: cd, name: h.name, sector: hSector,
            action: "SELL_HALF", action_label: "减仓一半锁利 (50%)",
            sell_shares: halfSh, sell_lots: Math.floor(halfSh / 100), remain_shares: remSh,
            current_price: curPxR, entry_price: entryPx, stop_price: baseStop,
            pnl_pct: pnlPct, est_proceeds: proceeds, reason: sellReason,
            idempotency_key: `${todayBj}:${sid}:SELL_HALF`,
            audit_trace: [
              `触发动作：减仓一半锁利 (50%) · 卖出 ${halfSh} 股`,
              `当前行情：现价 ${hSym}${fmtAdaptivePrice(curPx)}（浮盈 ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%）`,
              `触发依据：${sellReason}`,
            ],
          });
          holdPlans.push(Object.assign({ secid: sid, code: cd, name: h.name, shares: remSh, entry_price: entryPx, current_price: curPxR, market_value: Math.round(remSh * curPx * fx * 100) / 100, pnl_pct: pnlPct, pnl_amount: Math.round((curPx - entryPx) * remSh * fx * 100) / 100, stop_price: tightStop, cushion_active: cushionActive, cushion_progress_pct: 100, t1_locked: false, hold_until: `减半后剩余 ${remSh} 股：沿收紧止损 ${hSym}${fmtAdaptivePrice(tightStop)} 继续博弈` }, hMeta, { halved: true }));
        } else if (sellType === "SELL_ALL") {
          const proceeds = Math.round(shares * curPx * fx * (1 - secSellFee) * 100) / 100;
          estSellProceeds += proceeds;
          sellOrders.push({
            secid: sid, code: cd, name: h.name, sector: hSector,
            action: "SELL_ALL", action_label: "全清离场 (100%)",
            sell_shares: shares, sell_lots: Math.floor(shares / 100), remain_shares: 0,
            current_price: curPxR, entry_price: entryPx, stop_price: baseStop,
            pnl_pct: pnlPct, est_proceeds: proceeds, reason: sellReason,
            idempotency_key: `${todayBj}:${sid}:SELL_ALL`,
            audit_trace: [
              `触发动作：全清离场 (100%) · 卖出 ${shares} 股`,
              `当前行情：现价 ${hSym}${fmtAdaptivePrice(curPx)} vs 止损 ${hSym}${fmtAdaptivePrice(baseStop)}（浮盈 ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%）`,
              `触发依据：${sellReason}`,
            ],
          });
        } else {
          holdPlans.push(Object.assign({ secid: sid, code: cd, name: h.name, shares, entry_price: entryPx, current_price: curPxR, market_value: mktVal, pnl_pct: pnlPct, pnl_amount: pnlAmt, stop_price: baseStop, cushion_active: cushionActive, cushion_progress_pct: cProg, t1_locked: isT1, hold_until: holdUntil }, hMeta));
        }
      }
      const curCash = Number(st.cash || 0);
      const totalEq = Math.round((curCash + holdMktVal) * 100) / 100;
      const _stTotalCap = (Number.isFinite(Number(st.total_capital)) && st.total_capital !== null && st.total_capital !== "" && typeof st.total_capital !== "boolean") ? Number(st.total_capital) : 200000;
      const effCap = Math.max(_stTotalCap, totalEq);
      const projCash = Math.round((curCash + estSellProceeds) * 100) / 100;
      const freeSlots = shouldTrade ? Math.max(0, targetSlots - holdPlans.length) : 0;
      const buyOrders = [];
      const skippedSectorCap = [];
      const skippedOverheat = [];
      const skippedUnproven = [];
      const sectorCounts = {};
      for (const hp of holdPlans) {
        const sk = this._resolveSectorKey(hp);
        sectorCounts[sk] = (sectorCounts[sk] || 0) + 1;
      }
      if (freeSlots > 0 && projCash >= 2000) {
        const ranked = [];
        const seenC = new Set();
        let onDemandEvalCnt = 0;
        for (const it of rawCands) {
          const parsedCand = parseSecid(it.secid || it.code);
          const sid = parsedCand.secid;
          const cd = it.code || sid.split(".")[1] || sid;
          if (!sid || parsedCand.region !== "CN" || isIndexSecid(sid) || heldSet.has(sid) || heldSet.has(cd) || seenC.has(sid)) continue;
          seenC.add(sid);
          const q = liveQ[sid] || {};
          const px = Number(q.price || it.close || it.price || 0);
          if (!(px > 0) || q.suspended) continue;
          let pRec = provenPoolMap.get(sid) || provenPoolMap.get(cd) || null, pOk = false, pRej = "", pBadge = "";
          if (pRec) { pOk = true; pBadge = String(pRec.proven_badge || ""); }
          else if (rejectedPoolMap.has(sid) || rejectedPoolMap.has(cd)) { pRej = rejectedPoolMap.get(sid) || rejectedPoolMap.get(cd) || "既往策略战绩不达标"; }
          else if (it.trade_count != null && it.total_return_pct != null) { const ev = evaluateStrategyProven(it); pOk = ev.passed; pRej = ev.exclude_reason; pBadge = ev.proven_badge; if (pOk) pRec = it; }
          else if (onDemandEvalCnt < 6) {
            onDemandEvalCnt++;
            const ev = await this._evalOneProvenOnDemand(sid, cd, String(it.name || q.name || cd), String(it.sector || it.industry || ""), signal);
            pOk = Boolean(ev && ev.passed); pRej = (ev && ev.exclude_reason) || "既往策略战绩不达标"; pBadge = (ev && ev.proven_badge) || "";
            if (pOk && ev.rec) { pRec = ev.rec; provenPoolMap.set(sid, pRec); } else { rejectedPoolMap.set(sid, pRej); }
          } else { pRej = "尚未通过选股三策略历史战绩验证，已拦截"; }
          if (!pOk) { skippedUnproven.push({ secid: sid, code: cd, name: String(it.name || q.name || cd), reason: "skipped_unproven", detail: pRej }); continue; }
          const effTiming = String((pRec && pRec.timing_tier) || it.timing_tier || "");
          const hasFreshSignal = (effTiming === "FRESH_BUY") || (!effTiming && (Number((pRec && pRec.buy_resonance) ?? it.buy_resonance ?? 0) >= 1 || String((pRec && pRec.action) || it.action || "") === "BUY"));
          if (!hasFreshSignal) {
            skippedUnproven.push({ secid: sid, code: cd, name: String(it.name || q.name || cd), reason: "skipped_timing", detail: "非当日新鲜买点（已过期持仓或观察等待中），不盲目追高" });
            continue;
          }
          const r6Sc = Number(it.score || it.total_score || 75);
          const rps50 = Number(it.rps50 || it.rps120 || 75);
          const rps20 = Number(it.rps20 != null ? it.rps20 : rps50);
          const er20 = Number(it.er20 != null ? it.er20 : 0.25);
          if (er20 < 0.15) continue;
          const prevClose = Number(q.prev_close || q.pre_close || it.close || 0);
          const openPx = Number(q.open || 0);
          const intradayChg = (q.change_pct != null && Number.isFinite(Number(q.change_pct)))
            ? Number(q.change_pct)
            : (prevClose > 0 ? ((px / prevClose) - 1) * 100 : 0);
          const openGap = (openPx > 0 && prevClose > 0) ? ((openPx / prevClose) - 1) * 100 : 0;
          if (intradayChg >= 5.5 || openGap >= 4.5) {
            skippedOverheat.push({
              secid: sid,
              code: cd,
              name: String(it.name || q.name || cd),
              price: Math.round(px * 100) / 100,
              intraday_chg_pct: Math.round(intradayChg * 100) / 100,
              open_gap_pct: Math.round(openGap * 100) / 100,
              reason: intradayChg >= 5.5
                ? `盘中涨幅 +${intradayChg.toFixed(1)}% ≥ 5.5%，触发高开追高硬拦截`
                : `早盘高开 +${openGap.toFixed(1)}% ≥ 4.5%，触发高开追高硬拦截`,
            });
            continue;
          }
          const poolSc = Number((pRec && (pRec.score || pRec.composite_score)) || r6Sc), buyResCnt = Number((pRec && pRec.buy_resonance) || 0), beatsBhV = Boolean(pRec && pRec.beats_bh);
          const _wAl = String((pRec && pRec.weather_alignment) || (it.weather && it.weather.alignment) || ""), _wSc = (pRec && pRec.weather_score != null) ? Number(pRec.weather_score) : ((it.weather && it.weather.score != null) ? Number(it.weather.score) : null), _cBrk = Boolean((pRec && pRec.caution_breakout) || _wAl === "caution_breakout" || (_wSc !== null && _wSc < 58)); const rankScore = Math.round((0.50 * poolSc + 0.25 * rps50 + 0.15 * rps20 + 0.10 * Math.min(100, er20 * 100) + (buyResCnt >= 2 ? 8 : (buyResCnt === 1 ? 4 : 0)) + (beatsBhV ? 3 : 0) - (_cBrk ? 12 : 0)) * 10) / 10;
          const atrPctRaw = Number(it.atr_pct || it.atr14_pct || (it.atr14 && px > 0 ? (Number(it.atr14) / px) * 100 : 0) || (q.amp_pct ? Math.max(1.2, Number(q.amp_pct) * 0.75) : 0) || 2.5);
          ranked.push({
            secid: sid, code: cd, name: String((pRec && pRec.name) || it.name || q.name || cd),
            sector: (pRec && pRec.sector) || it.sector || it.industry || it.board || it.theme || "",
            price: roundAdaptivePrice(px),
            rank_score: rankScore,
            rps50: Math.round(rps50 * 10) / 10,
            rps20: Math.round(rps20 * 10) / 10,
            er20: Math.round(er20 * 1000) / 1000,
            atr_pct: Math.round(atrPctRaw * 100) / 100,
            from_fallback: it.source === "watchlist_fallback",
            strategy_proven: true, proven_badge: pBadge, best_label: String((pRec && (pRec.best_label || pRec.best_mode_label)) || ""),
            timing_tier: effTiming || "FRESH_BUY", timing_label: String((pRec && pRec.timing_label) || it.timing_label || "今日新鲜买点"),
            total_return_pct: Math.round(Number((pRec && pRec.total_return_pct) || 0) * 100) / 100, win_rate_pct: Math.round(Number((pRec && pRec.win_rate_pct) || 0) * 10) / 10, excess_vs_bh_pct: Math.round(Number((pRec && pRec.excess_vs_bh_pct) || 0) * 100) / 100, weather_score: _wSc, weather_alignment: _wAl || (_cBrk ? "caution_breakout" : ""), caution_breakout: _cBrk,
          });
        }
        ranked.sort((a, b) => b.rank_score - a.rank_score);
        let remCash = projCash;
        const slotTarget = effCap / maxSlots;
        for (const cand of ranked) {
          if (buyOrders.length >= freeSlots) break;
          const sk = this._resolveSectorKey(cand);
          if ((sectorCounts[sk] || 0) >= 2) {
            skippedSectorCap.push({ secid: cand.secid, code: cand.code, name: cand.name, sector: sk, rank_score: cand.rank_score });
            continue;
          }
          const budget = Math.min(slotTarget, remCash / Math.max(1, freeSlots - buyOrders.length));
          const [step, minSh] = lotRules(cand.secid || cand.code);
          const fx = fxRateToCny(currencyOfSecid(cand.secid));
          const candBuyFee = defaultTradeFeeRate(cand.secid || cand.code, "BUY");
          const unitCny = cand.price * fx;
          const buySh = unitCny > 0 ? this._floorToStep(budget / (unitCny * (1 + candBuyFee)), step) : 0;
          if (buySh < minSh - 1e-12) continue;
          const estCost = Math.round(buySh * unitCny * (1 + candBuyFee) * 100) / 100;
          if (estCost > remCash) continue;
          remCash = Math.round((remCash - estCost) * 100) / 100;
          sectorCounts[sk] = (sectorCounts[sk] || 0) + 1;
          const pbTxt = cand.proven_badge || `历史+${Number(cand.total_return_pct || 0).toFixed(1)}% · 胜率${Math.round(Number(cand.win_rate_pct || 0))}%`;
          buyOrders.push({
            secid: cand.secid, code: cand.code, name: cand.name, sector: sk,
            buy_shares: buySh, buy_lots: Math.floor(buySh / 100),
            ref_price: cand.price,
            ...( (() => { const av = Number(cand.atr_pct), cu = String(cand.code || "").toUpperCase(), su = String(cand.secid || "").toUpperCase(), hb = /^(300|301|688|689|8|4)/.test(cu) || /^(105\.|106\.|107\.|116\.|CRYPTO\.)/.test(su); const sp = (Number.isFinite(av) && av > 0) ? (hb ? Math.min(12.5, Math.max(6.5, av * 2.2)) : Math.min(10.5, Math.max(5.5, av * 2.0))) : (hb ? 9.0 : 8.0); const cp = (Number.isFinite(av) && av > 0) ? (hb ? Math.min(5.0, Math.max(2.2, av * 0.95)) : Math.min(4.2, Math.max(2.0, av * 0.85))) : (hb ? 3.5 : 3.0); return { max_chase_price: roundAdaptivePrice(cand.price * (1 + cp / 100)), init_stop_price: roundAdaptivePrice(cand.price * (1 - sp / 100)) }; })() ),
            est_cost: estCost,
            weight_pct: effCap > 0 ? Math.round((estCost / effCap) * 1000) / 10 : 0,
            rank_score: cand.rank_score, rps50: cand.rps50, rps20: cand.rps20, er20: cand.er20, atr_pct: cand.atr_pct,
            timing_tier: cand.timing_tier || "FRESH_BUY", timing_label: cand.timing_label || "今日新鲜买点",
            strategy_proven: true, proven_badge: pbTxt, best_label: cand.best_label || "", total_return_pct: cand.total_return_pct || 0, win_rate_pct: cand.win_rate_pct || 0, excess_vs_bh_pct: cand.excess_vs_bh_pct || 0, weather_score: cand.weather_score ?? null, weather_alignment: cand.weather_alignment || "", caution_breakout: Boolean(cand.caution_breakout), weather_warning: cand.caution_breakout ? "个股天气偏弱(<58分)，谨防假突破，建议半仓试探" : "",
            reason: `板块[${sk}] · 触发三策略新鲜趋势买点`,
          });
        }
      }
      if (st._dirtyV701) {
        delete st._dirtyV701;
        await this._saveAutopilotState(st).catch(() => {});
      }
      const planOut = {
        ok: true,
        version: VERSION,
        as_of_date: String((radar.meta && radar.meta.as_of_date) || todayBj).slice(0, 10),
        strategy_name: `智能领航（最多持 ${maxSlots} 只 · 顺势优选 + ${cushionPct}% 利润安全垫）`,
        config: { total_capital: Math.round(st.total_capital * 100) / 100, cash: Math.round(curCash * 100) / 100, max_slots: maxSlots, cushion_pct: cushionPct },
        market_verdict: { regime_code: regimeCode, weather_icon: weatherIcon, should_trade: shouldTrade, level: tradeLevel, headline, sub, index_score_6: s6, breadth_ma50_pct: brPct, target_slots: targetSlots, need_r6_scan: tradeLevel === "idle", trinity_gates: tg || {} },
        summary: {
          sell_count: sellOrders.length,
          sell_all_count: sellOrders.filter((x) => x.action === "SELL_ALL").length,
          sell_half_count: sellOrders.filter((x) => x.action === "SELL_HALF").length,
          buy_count: buyOrders.length,
          hold_count: holdPlans.length,
          cushion_protected_count: holdPlans.filter((x) => x.cushion_active).length,
          free_slots: freeSlots,
          est_sell_proceeds: Math.round(estSellProceeds * 100) / 100,
          est_buy_cost: Math.round(buyOrders.reduce((a, x) => a + x.est_cost, 0) * 100) / 100,
          total_equity: totalEq,
          current_cash: Math.round(curCash * 100) / 100,
          projected_cash: projCash,
        },
        sell_orders: sellOrders,
        buy_orders: buyOrders,
        hold_plans: holdPlans,
        skipped_sector_cap: skippedSectorCap,
        skipped_overheat: skippedOverheat,
        skipped_unproven: skippedUnproven,
      };
      const enriched = this._enrich7LayerPlan(planOut, st);
      if (st._dirtyV701) {
        delete st._dirtyV701;
        await this._saveAutopilotState(st).catch(() => {});
      }
      return enriched;
    }
    _sectorFitTag(code, name, atrPct) {
      const nm = String(name || "");
      const cd = String(code || "").trim();
      if (/(银行|保险|电力|石油|海油|神华|移动|煤炭|高速|茅台|五粮液|格力)/.test(nm)) {
        return { level: "caution", label: "慢牛红利·谨防趋势洗盘", tag: "慢牛红利·谨防趋势洗盘", tip: "慢牛红利·谨防趋势洗盘" };
      }
      if (/^(51|58|15)/.test(cd)) return { level: "high", label: "ETF·趋势择时高适配", tag: "ETF·趋势择时高适配", tip: "ETF·趋势择时高适配" };
      if (/(黄金|铜|铝|矿业|军工|航发|沈飞|药|医疗|旭创|易盛|寒武纪|海光|华创|谐波)/.test(nm)) {
        return { level: "high", label: "趋势主线·高适配", tag: "趋势主线·高适配", tip: "趋势主线·高适配" };
      }
      if (/^(300|301|688|689)/.test(cd)) return { level: "mid", label: "高波成长·轻仓稳健", tag: "高波成长·轻仓稳健", tip: "高波成长·轻仓稳健" };
      return { level: "mid", label: "均衡标的·按纪律执行", tag: "均衡标的·按纪律执行", tip: "均衡标的·按纪律执行" };
    }
    _boardSectorKey(code) {
      const cd = String(code || "").trim();
      if (/^(688|689)/.test(cd)) return "科创板";
      if (/^(300|301)/.test(cd)) return "创业板";
      if (/^(600|601|603|605)/.test(cd)) return "沪市主板";
      return "深市主板";
    }
    _resolveSectorKey(item) {
      if (item && typeof item === "object") {
        const raw = String(item.sector || item.industry || item.board || item.theme || "").trim();
        if (raw && raw !== "未知" && raw !== "--") return raw;
        return this._boardSectorKey(item.code || item.secid || "");
      }
      return this._boardSectorKey(item);
    }
    _lotRules(cd) {
      const raw = String(cd || "").trim(), _pr = parseSecid(raw);
      if (_pr.region === "CRYPTO") return [0.0001, 0.0001];
      if (Boolean(_pr.isOtcFund) || /^of\./i.test(raw)) return [0.01, 0.01];
      if (_pr.region === "HK") { const hkLot = (Quant && typeof Quant.getHkLotSize === "function") ? Quant.getHkLotSize(raw) : 100; return [hkLot, hkLot]; }
      if (_pr.region === "US" || /^(105|106|107)\./.test(raw)) return [1, 1];
      const c = raw.split(".").pop();
      if (/^(688|689)/.test(c)) return [1, 200];
      if (/^(43|83|87|88|920)/.test(c)) return [1, 100];
      return [100, 100];
    }
    _floorToStep(rawQty, step) {
      const q = Number(rawQty);
      const s = Number(step);
      if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(s) || s <= 0) return 0;
      const floored = Math.floor((q + 1e-12) / s) * s;
      return s < 1 ? Number(floored.toFixed(8)) : Math.round(floored);
    }
    _roundHalf(shares, cd) {
      const raw = String(cd || "").trim(), _pr = parseSecid(raw);
      const sh = Number(shares || 0);
      if (Boolean(_pr.isOtcFund) || /^of\./i.test(raw)) {
        if (!Number.isFinite(sh) || sh < 0.02 - 1e-12) return [0, "持仓份额不足拆半，按整体持有或全清处理"];
        const half = Math.round(sh * 0.5 * 10000) / 10000;
        const rem = Math.round((sh - half) * 10000) / 10000;
        if (half < 0.01 - 1e-12 || rem < 0.01 - 1e-12) return [0, "拆半后剩余份额不足最小交易单位，暂不拆半"];
        return [half, ""];
      }
      const [step, minSh] = this._lotRules(cd);
      if (!Number.isFinite(sh) || sh < minSh * 2 - 1e-12) return [0, "持仓股数不足拆半，按整体持有或全清处理"];
      const half = step < 1
        ? Math.round((Math.floor(((sh / 2) + 1e-12) / step) * step) * 1e6) / 1e6
        : Math.floor(Math.floor(sh / 2) / step) * step;
      const rem = Math.round((sh - half) * 1e6) / 1e6;
      if (half < minSh - 1e-12 || rem < minSh - 1e-12) return [0, "拆半后剩余股数不足最小交易单位，暂不拆半"];
      return [half, ""];
    }
    _enrich7LayerPlan(plan, st) {
      if (!plan || !plan.ok) return plan;
      const todayBj = localDateStr();
      const mv = plan.market_verdict || {};
      const cfg = plan.config || {};
      const sm = plan.summary || {};
      const regime = String(mv.regime_code || "IDLE").toUpperCase();
      const execMode = (st && ["d14a_real_champ", "d14b_low_dd", "r20c_pyramid", "r20b_high_win"].includes(st.exec_mode)) ? st.exec_mode : "d14a_real_champ";
      const isPyramid = execMode === "r20c_pyramid";
      const maxSlots = Number(cfg.max_slots || 3);
      const cushionPct = Number(cfg.cushion_pct || 8.0);
      const s6 = mv.index_score_6;
      const brPct = mv.breadth_ma50_pct;
      const asOfDate = String(plan.as_of_date || "").slice(0, 10);
      const asOfMs = asOfDate ? Date.parse(asOfDate + "T00:00:00Z") : NaN;
      const todayMs = Date.parse(todayBj + "T00:00:00Z");
      const ageDays = (Number.isFinite(asOfMs) && Number.isFinite(todayMs)) ? Math.floor((todayMs - asOfMs) / 86400000) : 999;
      const isStale = (!asOfDate) || (asOfDate < todayBj && Boolean(mv.need_r6_scan)) || ageDays > 5;
      const staleReason = isStale ? `扫描快照(${asOfDate || "未知"})已过期，暂停新开仓，请先刷新行情与选股数据` : "";
      const l1Issues = [];
      if (mv.need_r6_scan || regime === "IDLE") l1Issues.push("今日全市场扫描未完成，暂停新开仓");
      if (s6 == null || brPct == null) l1Issues.push("大盘趋势/宽度因子缺失，拒绝盲目开仓");
      if (isStale) l1Issues.push(staleReason);
      const l1Ok = l1Issues.length === 0;
      const _rawCap = (cfg.total_capital !== undefined && cfg.total_capital !== null && cfg.total_capital !== "")
        ? Number(cfg.total_capital)
        : ((st && st.total_capital !== undefined && st.total_capital !== null && st.total_capital !== "") ? Number(st.total_capital) : 200000);
      const totCap = Number.isFinite(_rawCap) ? _rawCap : 200000;
      const _rawEq = (sm.total_equity !== undefined && sm.total_equity !== null && sm.total_equity !== "")
        ? Number(sm.total_equity)
        : totCap;
      const totEq = Number.isFinite(_rawEq) ? _rawEq : totCap;
      const prevPeakEq = Number(st.peak_equity || 0);
      const isZeroEmptyAccount = totCap <= 0 && totEq <= 0;
      let peakEq = prevPeakEq;
      let curDdPct = 0;
      let eqBrakeActive = false;
      if (!isZeroEmptyAccount) {
        if (totEq > peakEq && totEq > 0) {
          peakEq = totEq;
          if (peakEq > prevPeakEq + 1e-6) {
            st.peak_equity = Math.round(peakEq * 100) / 100;
            st._dirtyV701 = true;
          }
        }
        const ddBase = peakEq > 0 ? peakEq : (totCap > 0 ? totCap : 0);
        if (ddBase > 0) {
          curDdPct = Math.round(((totEq / ddBase) - 1) * 10000) / 100;
        }
        eqBrakeActive = (totCap > 0 && totEq <= 0) || curDdPct <= -8.0;
      }
      const tHist = Array.isArray(st.trade_history) ? st.trade_history : [];
      const last10 = tHist.slice(-10);
      const win10 = last10.filter((x) => Number(x && x.pnl_pct) > 0).length;
      const winRate10 = last10.length ? Math.round((win10 / last10.length) * 1000) / 10 : null;
      const l5Throttled = last10.length >= 10 && (win10 / 10) < 0.25;
      const dailyMap = isPlainObject(st.daily_orders) ? st.daily_orders : {};
      const todayOrderCnt = Number(dailyMap[todayBj] || 0);
      const dailyCap = 4;
      const l7Remaining = Math.max(0, dailyCap - todayOrderCnt);
      const l7Status = l7Remaining > 0 ? "PASS" : "THROTTLED";
      const sellOrders = Array.isArray(plan.sell_orders) ? plan.sell_orders.slice() : [];
      const holdPlans = Array.isArray(plan.hold_plans) ? plan.hold_plans.slice() : [];
      const addOrders = [];
      const effAtrLabel = regime === "ATTACK" ? "宽幅追踪止损（强市防洗盘）" : "紧贴追踪止损（震荡防回撤）";
      const countTradingDays = (startStr, endStr, reg) => {
        if (!startStr || !endStr || startStr >= endStr) return 0;
        const sMs = Date.parse(startStr + "T00:00:00Z");
        const eMs = Date.parse(endStr + "T00:00:00Z");
        if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || eMs <= sMs) return 0;
        const holSet = reg === "US" ? US_HOLIDAYS : (reg === "HK" ? HK_HOLIDAYS : CN_HOLIDAYS);
        let cnt = 0;
        for (let t = sMs + 86400000; t <= eMs; t += 86400000) {
          const d = new Date(t);
          const wd = d.getUTCDay();
          if (wd === 0 || wd === 6) continue;
          const ymd = d.toISOString().slice(0, 10);
          if (holSet && holSet.has(ymd)) continue;
          cnt++;
        }
        return cnt;
      };
      const newHolds = [];
      for (const hp of holdPlans) {
        const pnl = Number(hp.pnl_pct || 0);
        const curPx = Number(hp.current_price || 0);
        const entPx = Number(hp.entry_price || curPx || 1);
        const stopPx = Number(hp.stop_price || 0);
        const sh = Number(hp.shares || 0);
        const entryDateStr = hp.entry_date ? String(hp.entry_date).slice(0, 10) : "";
        const hpRegion = (inferMeta(hp.secid || hp.code || "").region || "CN").toUpperCase();
        const holdDays = countTradingDays(entryDateStr, todayBj, hpRegion);
        const stopBufferPct = (curPx > 0 && stopPx > 0) ? Math.round(((curPx - stopPx) / curPx) * 10000) / 100 : null;
        const stagnantWarn = holdDays >= 15 && pnl < 3.0;
        hp.hold_days = holdDays;
        hp.stop_buffer_pct = stopBufferPct;
        hp.stagnant_warn = stagnantWarn;
        hp.atr_regime_label = effAtrLabel;
        hp.sector_fit = this._sectorFitTag(hp.code, hp.name);
        hp.audit_trace = [
          `当前行情：现价 ¥${fmtAdaptivePrice(curPx)}（浮盈 ${pnl >= 0 ? "+" : ""}${pnl.toFixed(1)}% · 持仓 ${holdDays} 天）`,
          `止损保护：${effAtrLabel} · 防守止损 ¥${fmtAdaptivePrice(stopPx)}${stopBufferPct != null ? `（缓冲 ${stopBufferPct >= 0 ? "+" : ""}${stopBufferPct.toFixed(1)}%）` : ""}`,
          `今日限额：已记录 ${todayOrderCnt}/${dailyCap} 笔`,
        ];
        if (stagnantWarn) {
          hp.audit_trace.push(`滞涨预警：已持仓 ${holdDays} 天且收益仅 ${pnl >= 0 ? "+" : ""}${pnl.toFixed(1)}%（触发 15 日滞涨体检）`);
          if (hp.hold_until && !String(hp.hold_until).includes("滞涨")) {
            hp.hold_until = `⏱️ 15日滞涨预警（已持 ${holdDays} 天）：${hp.hold_until}`;
          }
        }
        // 四维持仓健康雷达 (stop_health / profit_lock / stagnation / health_score / risk_alerts)
        const stopStatus = stopBufferPct === null
          ? "warn"
          : (stopBufferPct <= 0 ? "danger" : (stopBufferPct < 2.0 ? "warn" : "safe"));
        const stopScore = stopBufferPct === null
          ? 60
          : (stopBufferPct <= 0 ? 10 : (stopBufferPct < 2.0 ? 45 : (stopBufferPct < 5.0 ? 75 : 95)));
        const stopLabel = stopStatus === "danger"
          ? `已破止损 (${stopBufferPct.toFixed(1)}%)`
          : (stopStatus === "warn"
            ? `紧贴止损 (+${stopBufferPct != null ? stopBufferPct.toFixed(1) : "--"}%)`
            : `止损安全 (+${stopBufferPct.toFixed(1)}%)`);
        const profitStatus = (Boolean(hp.halved) || pnl >= 18.0)
          ? "locked"
          : (Boolean(hp.cushion_active) ? "cushion" : (pnl >= 0 ? "neutral" : "loss"));
        const profitScore = profitStatus === "locked" ? 96 : (profitStatus === "cushion" ? 85 : (pnl >= 0 ? 68 : Math.max(20, Math.round(60 + pnl * 4))));
        const profitLabel = profitStatus === "locked"
          ? "已锁利保本"
          : (profitStatus === "cushion" ? "浮盈安全垫生效" : (pnl >= 0 ? "浮盈积累中" : "浮亏承压"));
        const stagStatus = stagnantWarn ? "warn" : (holdDays >= 10 && pnl < 3.0 ? "watch" : "ok");
        const stagScore = stagStatus === "warn" ? 35 : (stagStatus === "watch" ? 65 : 92);
        const stagLabel = stagnantWarn
          ? `15日滞涨预警 (${holdDays}天)`
          : (stagStatus === "watch" ? `动量偏慢 (${holdDays}天)` : `节奏正常 (${holdDays}天)`);
        const hpAlerts = [];
        if (stopStatus === "danger") hpAlerts.push({ code: "STOP_BREACHED", level: "danger", text: `现价跌破止损 ¥${fmtAdaptivePrice(stopPx)}` });
        else if (stopStatus === "warn") hpAlerts.push({ code: "STOP_NEAR", level: "warn", text: `距止损仅 +${stopBufferPct != null ? stopBufferPct.toFixed(1) : "--"}%` });
        if (stagnantWarn) hpAlerts.push({ code: "STAGNANT_WARN", level: "warn", text: `持仓满 ${holdDays} 天滞涨，建议评估换股` });
        if (hp.t1_locked) hpAlerts.push({ code: "T1_LOCKED", level: "info", text: "今日新买 T+1 锁仓" });
        if (hp.suspended) hpAlerts.push({ code: "SUSPENDED", level: "danger", text: "当日停牌不可交易" });
        const healthScore = Math.max(5, Math.min(100, Math.round(0.45 * stopScore + 0.35 * profitScore + 0.20 * stagScore)));
        hp.health_radar = {
          stop_health: { status: stopStatus, label: stopLabel, buffer_pct: stopBufferPct, score: stopScore },
          profit_lock: { status: profitStatus, label: profitLabel, pnl_pct: pnl, halved: Boolean(hp.halved), cushion_active: Boolean(hp.cushion_active), score: profitScore },
          stagnation: { status: stagStatus, code: stagnantWarn ? "STAGNANT_WARN" : "OK", hold_days: holdDays, label: stagLabel, score: stagScore },
          health_score: healthScore,
          risk_alerts: hpAlerts,
        };
        if (!hp.t1_locked && !hp.suspended && pnl >= 18.0 && !hp.halved && !sellOrders.some((s) => s.secid === hp.secid)) {
          const hpSid = hp.secid || hp.code;
          const [halfSh] = this._roundHalf(sh, hpSid);
          if (halfSh > 0) {
            const cur = currencyOfSecid(hpSid);
            const fx = fxRateToCny(cur);
            const hSym = cur === "USD" ? "$" : (cur === "HKD" ? "HK$" : "¥");
            const sellFee = defaultTradeFeeRate(hpSid, "SELL");
            const bePx = roundAdaptivePrice(entPx * 1.012);
            const bePxStr = `${hSym}${fmtAdaptivePrice(bePx)}`;
            const remSh = Math.max(0, Number((sh - halfSh).toFixed(8)));
            sellOrders.push({
              secid: hp.secid, code: hp.code, name: hp.name, sector: hp.sector || this._resolveSectorKey(hp),
              action: "SELL_HALF", action_label: "止盈减半锁保本 (50%)",
              sell_shares: halfSh, sell_lots: Math.floor(halfSh / 100), remain_shares: remSh,
              current_price: curPx, entry_price: entPx, stop_price: stopPx, pnl_pct: pnl,
              est_proceeds: Math.round(halfSh * curPx * fx * (1 - sellFee) * 100) / 100,
              reason: `浮盈已达 +${pnl.toFixed(1)}%（触发 +18% 分批锁利）：先卖一半落袋，余仓止损上移至保本线 ${bePxStr}`,
              idempotency_key: `${todayBj}:${hp.secid}:SELL_HALF_TP18`,
              audit_trace: [
                `止盈触发：浮盈超过 18%，按 ${/^(688|689)/.test(String(hp.code || "")) ? "科创板" : "主板"} 步长拆半卖出 ${halfSh} 股`,
                `保本风控：剩余 ${remSh} 股自动锁定保本线 ${bePxStr}`,
              ],
            });
            hp.shares = remSh;
            hp.market_value = Math.round(remSh * curPx * fx * 100) / 100;
            hp.halved = true;
            hp.hold_until = `已触发 +18% 卖半仓：余仓 ${remSh} 股沿保本线 ${bePxStr} 零风险博弈`;
          }
        }
        const l7BuyRemainingLoop = Math.max(0, l7Remaining - sellOrders.length);
        if (isPyramid && (regime === "ATTACK" || regime === "HALF") && pnl >= 6.0 && pnl < 18.0 && !hp.halved && !sellOrders.some((s) => s.secid === hp.secid) && l1Ok && addOrders.length < l7BuyRemainingLoop && !eqBrakeActive) {
          const slotVal = totEq / Math.max(1, maxSlots);
          if (Number(hp.market_value || 0) < slotVal * 0.72) {
            const addBudget = Math.max(0, Math.min(slotVal * 0.45, Number(sm.projected_cash || 0)));
            const hpSid = hp.secid || hp.code;
            const [step, minSh] = this._lotRules(hpSid);
            const fx = fxRateToCny(currencyOfSecid(hpSid));
            const buyFee = defaultTradeFeeRate(hpSid, "BUY");
            const unitCny = curPx * fx;
            const addSh = unitCny > 0 ? this._floorToStep(addBudget / (unitCny * (1 + buyFee)), step) : 0;
            if (addSh >= minSh - 1e-12) {
              addOrders.push({
                secid: hp.secid, code: hp.code, name: hp.name, sector: hp.sector || this._resolveSectorKey(hp),
                action: "ADD_ON", action_label: "趋势确认加仓（补满单只目标仓位）",
                buy_shares: addSh, buy_lots: Math.floor(addSh / 100),
                ref_price: curPx, max_chase_price: roundAdaptivePrice(curPx * 1.03),
                est_cost: Math.round(addSh * unitCny * (1 + buyFee) * 100) / 100,
                reason: `试探仓已浮盈 +${pnl.toFixed(1)}%（涨超 6% 确认走强），按纪律补满单只目标仓位`,
                idempotency_key: `${todayBj}:${hp.secid}:ADD_ON_S2`,
                audit_trace: [
                  `加仓触发：试探仓浮盈达标，确认顺势加仓`,
                  `今日限额：今日剩余可买 ${l7BuyRemainingLoop} 笔（已计入卖出 ${sellOrders.length} 笔）`,
                ],
              });
            }
          }
        }
        newHolds.push(hp);
      }
      // 统一为全部 sell_orders 补齐 idempotency_key 与 audit_trace
      for (const so of sellOrders) {
        if (!so.idempotency_key) {
          so.idempotency_key = `${todayBj}:${so.secid || so.code}:${so.action || "SELL"}`;
        }
        if (!Array.isArray(so.audit_trace) || !so.audit_trace.length) {
          const spnl = Number(so.pnl_pct || 0);
          so.audit_trace = [
            `触发动作：${so.action_label || so.action || "卖出"} · ${so.sell_shares || 0} 股`,
            `当前行情：现价 ¥${fmtAdaptivePrice(so.current_price || 0)}（浮盈 ${spnl >= 0 ? "+" : ""}${spnl.toFixed(1)}%）`,
            `触发依据：${so.reason || "触发风控/止盈纪律"}`,
          ];
        }
      }
      const rawBuys = Array.isArray(plan.buy_orders) ? plan.buy_orders : [];
      const filteredBuys = [];
      const heldSecCounts = {};
      for (const hp of newHolds) {
        const sk = this._resolveSectorKey(hp);
        heldSecCounts[sk] = (heldSecCounts[sk] || 0) + 1;
      }
      let effTargetSlots = Number(mv.target_slots || 0);
      if (eqBrakeActive && effTargetSlots > 2) effTargetSlots = 2;
      if (l5Throttled && effTargetSlots > 1) effTargetSlots = 1;
      const effFreeSlots = l1Ok ? Math.max(0, effTargetSlots - newHolds.length) : 0;
      const l7BuyRemaining = Math.max(0, l7Remaining - sellOrders.length);
      let remCash = Math.max(0, Number(sm.projected_cash || 0) - addOrders.reduce((acc, a) => acc + Number(a.est_cost || 0), 0));
      for (const bo of rawBuys) {
        if (filteredBuys.length >= effFreeSlots) break;
        if (filteredBuys.length + addOrders.length >= l7BuyRemaining) break;
        const sk = this._resolveSectorKey(bo);
        if ((heldSecCounts[sk] || 0) >= 2) {
          if (!Array.isArray(plan.skipped_sector_cap)) plan.skipped_sector_cap = [];
          if (!plan.skipped_sector_cap.some((x) => x && x.secid === bo.secid)) {
            plan.skipped_sector_cap.push({
              secid: bo.secid,
              code: bo.code,
              name: bo.name,
              sector: sk,
              reason: `同板块「${sk}」已达 2 只上限，风控自动过滤`,
            });
          }
          continue;
        }
        const bc = Object.assign({}, bo);
        const refPx = Number(bc.ref_price || 0);
        const bcSid = bc.secid || bc.code;
        const [step, minSh] = this._lotRules(bcSid);
        const fx = fxRateToCny(currencyOfSecid(bcSid));
        const buyFee = defaultTradeFeeRate(bcSid, "BUY");
        const unitCny = refPx * fx;
        const useInvVol = (execMode === "d14a_real_champ" || execMode === "d14b_low_dd");
        const maxAff = (remCash > 0 && unitCny > 0) ? this._floorToStep(remCash / (unitCny * (1 + buyFee)), step) : 0;
        if (useInvVol && unitCny > 0) {
          const apV = Number(bc.atr_pct || 3.2) / 100;
          const ivScale = Math.min(1.35, Math.max(0.55, 0.032 / Math.max(0.012, apV)));
          const ivSh = Math.min(maxAff, this._floorToStep(Number(bc.buy_shares || 0) * ivScale, step));
          if (ivSh < minSh - 1e-12) continue;
          bc.buy_shares = ivSh;
          bc.buy_lots = Math.floor(ivSh / 100);
          bc.est_cost = Math.round(ivSh * unitCny * (1 + buyFee) * 100) / 100;
          bc.weight_pct = Math.round((bc.est_cost / Math.max(1, totEq)) * 1000) / 10;
          bc.sizing_mode = "inv_vol";
        }
        // 金字塔模式先计算试探仓位与 est_cost，再从 remCash 扣款
        if (isPyramid && unitCny > 0) {
          let probeSh = this._floorToStep(Number(bc.buy_shares || 0) * 0.55, step);
          if (probeSh < minSh - 1e-12) probeSh = minSh;
          probeSh = Math.min(maxAff, probeSh);
          if (probeSh < minSh - 1e-12) continue;
          bc.buy_shares = probeSh;
          bc.buy_lots = Math.floor(probeSh / 100);
          bc.est_cost = Math.round(probeSh * unitCny * (1 + buyFee) * 100) / 100;
          bc.weight_pct = Math.round((bc.est_cost / Math.max(1, totEq)) * 1000) / 10;
          bc.position_stage = "STAGE1_PROBE_55";
          bc.action_label = "试探买入（半仓 55%）";
        } else {
          if (unitCny > 0 && (Number(bc.buy_shares || 0) < minSh - 1e-12 || Number(bc.est_cost || 0) > remCash)) {
            if (maxAff < minSh - 1e-12) continue;
            bc.buy_shares = maxAff;
            bc.buy_lots = Math.floor(maxAff / 100);
            bc.est_cost = Math.round(maxAff * unitCny * (1 + buyFee) * 100) / 100;
            bc.weight_pct = Math.round((bc.est_cost / Math.max(1, totEq)) * 1000) / 10;
          }
          bc.position_stage = "FULL_SLOT_100";
          bc.action_label = "标准仓位买入（100%）";
        }
        remCash = Math.max(0, Math.round((remCash - Number(bc.est_cost || 0)) * 100) / 100);
        bc.stop_init = refPx > 0 ? roundAdaptivePrice(refPx * 0.93) : bc.stop_init;
        bc.sector_fit = this._sectorFitTag(bc.code, bc.name);
        bc.idempotency_key = `${todayBj}:${bc.secid}:BUY_${bc.position_stage}`;
        bc.audit_trace = [
          `大盘环境：大盘强度 ${s6}/6 分，市场赚钱效应 ${brPct}%`,
          `选股依据：${isPyramid ? "先买半仓试探（涨 6% 再补满）" : "按标准仓位买入"} · 趋势强且未追高`,
          `执行纪律：预估交易费率 0.20%，超过 ¥${bc.max_chase_price} 不追买`,
          `风险控制：同板块「${sk}」已占 ${(heldSecCounts[sk] || 0) + 1}/2 只，硬止损 -7%（¥${bc.stop_init}）`,
          `今日限额：今日第 ${todayOrderCnt + filteredBuys.length + 1}/${dailyCap} 笔操作`,
        ];
        heldSecCounts[sk] = (heldSecCounts[sk] || 0) + 1;
        filteredBuys.push(bc);
      }
      plan.strategy_name = `智能领航（${execMode === "d14b_low_dd" ? "分散稳健" : "精选进攻"} · 最多持 ${maxSlots} 只 · ${cushionPct}% 利润安全垫）`;
      cfg.exec_mode = execMode;
      cfg.peak_equity = Math.round(peakEq * 100) / 100;
      plan.sell_orders = sellOrders;
      plan.buy_orders = filteredBuys;
      plan.add_orders = addOrders;
      plan.hold_plans = newHolds;
      sm.sell_count = sellOrders.length;
      sm.buy_count = filteredBuys.length;
      sm.add_count = addOrders.length;
      sm.hold_count = newHolds.length;
      sm.free_slots = effFreeSlots;
      sm.est_buy_cost = Math.round((filteredBuys.reduce((a, x) => a + Number(x.est_cost || 0), 0) + addOrders.reduce((a, x) => a + Number(x.est_cost || 0), 0)) * 100) / 100;
      plan.seven_layer = {
        architecture_version: "V90_3WORKSPACE_7LAYER_OS",
        exec_mode: execMode,
        exec_mode_label: execMode === "d14b_low_dd" ? "分散稳健（最多持 4 只 · 波动大少买 + 涨 18% 保本）" : "精选进攻（最多持 3 只 · 波动大少买 + 涨 18% 保本）",
        l1_perception: { ok: l1Ok, issues: l1Issues, status: l1Ok ? "正常" : "暂停开仓", as_of_date: asOfDate, is_stale: isStale, stale_reason: staleReason },
        l2_decision: { regime, ecosystem: "强市追龙头 + 震荡做低吸", er20_min: 0.15, bias20_max: 20.0 },
        l3_execution: { buy_cost_bps: 20, sell_cost_bps: 25, impact_bps: 5, anti_chase_pct: 3.0, skipped_overheat: Array.isArray(plan.skipped_overheat) ? plan.skipped_overheat : [] },
        l4_risk: { atr_rule: effAtrLabel, hard_floor_pct: -8.0, sector_cap: 2, skipped_sector_cap: Array.isArray(plan.skipped_sector_cap) ? plan.skipped_sector_cap : [], equity_dd_pct: curDdPct, equity_brake_active: eqBrakeActive, time_stop_days: 15 },
        l5_evolution: { recent_trades_10: last10.length, win_rate_10_pct: winRate10, health_status: l5Throttled ? "降频保护" : "健康运行", throttled: l5Throttled },
        l6_engineering: { idempotency_enabled: true },
        l7_compliance: { rule_ref: "2025.07 沪深程序化交易实施细则", execution_mode: "LOCAL_PAPER_ADVISORY_ONLY", broker_order_capable: false, boundary_note: "个人自用 · 本地纸面仿真与监控（无实盘下单通道）", daily_orders_used: todayOrderCnt, daily_orders_cap: dailyCap, status: l7Status },
      };
      const brief = this.buildMobileBriefAndPrimaryAction(plan);
      plan.mobile_brief = brief;
      plan.primary_action = brief.primary_action;
      plan.worst_buffer_summary = brief.worst_buffer_summary;
      return plan;
    }
    buildMobileBriefAndPrimaryAction(plan) {
      const mv = (plan && plan.market_verdict) || {};
      const sellOrders = Array.isArray(plan && plan.sell_orders) ? plan.sell_orders : [];
      const holdPlans = Array.isArray(plan && plan.hold_plans) ? plan.hold_plans : [];
      const buyOrders = Array.isArray(plan && plan.buy_orders) ? plan.buy_orders : [];
      const addOrders = Array.isArray(plan && plan.add_orders) ? plan.add_orders : [];
      const l1 = (plan && plan.seven_layer && plan.seven_layer.l1_perception) || {};
      const bjNow = new Date(Date.now() + 8 * 3600000);
      const day = bjNow.getUTCDay();
      const hhmm = bjNow.getUTCHours() * 100 + bjNow.getUTCMinutes();
      const isWeekday = day >= 1 && day <= 5;
      let session = "post_market", sessionLabel = "盘后复盘", sessionIcon = "🌆";
      if (!isWeekday) {
        session = "weekend"; sessionLabel = "周末复盘"; sessionIcon = "🌙";
      } else if (hhmm < 915) {
        session = "pre_market"; sessionLabel = "盘前备战"; sessionIcon = "🌅";
      } else if ((hhmm >= 915 && hhmm <= 1132) || (hhmm >= 1300 && hhmm <= 1505)) {
        session = "intraday"; sessionLabel = "盘中盯盘"; sessionIcon = "📡";
      } else if (hhmm > 1132 && hhmm < 1300) {
        session = "midday_break"; sessionLabel = "午间休市"; sessionIcon = "☕";
      }
      const sellAlls = sellOrders.filter((x) => x.action === "SELL_ALL");
      const sellHalfs = sellOrders.filter((x) => x.action === "SELL_HALF");
      let safeCount = 0, warnCount = 0, dangerCount = 0, lockedCount = 0, stagnantCount = 0;
      let worstItem = null;
      let minBuffer = Infinity;
      for (const s of sellAlls) {
        dangerCount++;
        const curPx = Number(s.current_price || 0);
        const stopPx = Number(s.stop_price || 0);
        const buf = (curPx > 0 && stopPx > 0) ? Math.round(((curPx - stopPx) / curPx) * 10000) / 100 : -0.1;
        if (buf < minBuffer) {
          minBuffer = buf;
          worstItem = { name: s.name || s.code, secid: s.secid, buffer: buf, isSellAll: true };
        }
      }
      for (const hp of holdPlans) {
        const hr = hp.health_radar || {};
        const stStatus = (hr.stop_health && hr.stop_health.status) || "safe";
        if (stStatus === "danger") dangerCount++;
        else if (stStatus === "warn") warnCount++;
        else safeCount++;
        if (hr.profit_lock && (hr.profit_lock.status === "locked" || hr.profit_lock.status === "cushion")) lockedCount++;
        if (hp.stagnant_warn || (hr.stagnation && hr.stagnation.status === "warn")) stagnantCount++;
        const buf = (hp.stop_buffer_pct != null && Number.isFinite(Number(hp.stop_buffer_pct)))
          ? Number(hp.stop_buffer_pct)
          : ((Number(hp.current_price) > 0 && Number(hp.stop_price) > 0) ? Math.round(((Number(hp.current_price) - Number(hp.stop_price)) / Number(hp.current_price)) * 10000) / 100 : null);
        if (buf !== null && buf < minBuffer) {
          minBuffer = buf;
          worstItem = { name: hp.name || hp.code, secid: hp.secid, buffer: buf, hold_until: hp.hold_until };
        }
      }
      let worstBufferSummary = "空仓无持仓风险，静待大盘右侧信号";
      if (worstItem) {
        if (worstItem.isSellAll || minBuffer <= 0) {
          worstBufferSummary = `🚨 ${worstItem.name} 已破止损（${minBuffer <= 0 ? minBuffer.toFixed(1) + "%" : "触发全清"}）`;
        } else if (minBuffer < 2.0) {
          worstBufferSummary = `⚠️ ${worstItem.name} 紧贴止损（仅余 +${minBuffer.toFixed(1)}%）`;
        } else {
          worstBufferSummary = `🛡 最窄止损距：${worstItem.name} +${minBuffer.toFixed(1)}%`;
        }
      }
      let primaryAction = null;
      if (sellAlls.length > 0) {
        const s0 = sellAlls[0];
        primaryAction = {
          level: "danger",
          action_type: "SELL_ALL",
          title: `优先清仓止损：${s0.name || s0.code}${sellAlls.length > 1 ? ` 等 ${sellAlls.length} 只` : ""}`,
          reason: s0.reason || "已触及移动止损或熔断清仓条件，先保本控回撤",
          cta_label: "立即核对卖出",
          target_secid: s0.secid || "",
        };
      } else if (worstItem && minBuffer <= 0) {
        primaryAction = {
          level: "danger",
          action_type: "WATCH_STOP",
          title: `破位预警：${worstItem.name} 已跌破止损线`,
          reason: worstItem.hold_until || "已触及止损线（T+1 或停牌顺延），请第一时间盯盘处置",
          cta_label: "查看破位持仓",
          target_secid: worstItem.secid || "",
        };
      } else if (worstItem && minBuffer < 2.0) {
        primaryAction = {
          level: "warn",
          action_type: "WATCH_STOP",
          title: `止损警戒：${worstItem.name} 距止损仅 +${minBuffer.toFixed(1)}%`,
          reason: worstItem.hold_until || "距离防守止损不足 2%，请紧盯盘中支撑",
          cta_label: "盯紧防线",
          target_secid: worstItem.secid || "",
        };
      } else if (sellHalfs.length > 0) {
        const sh0 = sellHalfs[0];
        primaryAction = {
          level: "warn",
          action_type: "SELL_HALF",
          title: `分批锁利：${sh0.name || sh0.code} 建议减半`,
          reason: sh0.reason || "浮盈达标，建议落袋一半并将余仓上移至保本线",
          cta_label: "核对减半锁利",
          target_secid: sh0.secid || "",
        };
      } else if (addOrders.length > 0 || buyOrders.length > 0) {
        const target = addOrders[0] || buyOrders[0];
        const isAdd = addOrders.length > 0;
        primaryAction = {
          level: "buy",
          action_type: isAdd ? "ADD_ON" : "BUY",
          title: isAdd
            ? `趋势确认加仓：${target.name || target.code}`
            : `顺势开仓：${target.name || target.code}${buyOrders.length > 1 ? ` 等 ${buyOrders.length} 只` : ""}`,
          reason: target.reason || "大盘与个股右侧共振，符合建仓纪律",
          cta_label: isAdd ? "查看加仓计划" : "查看买入计划",
          target_secid: target.secid || "",
        };
      } else if (stagnantCount > 0) {
        const st0 = holdPlans.find((x) => x.stagnant_warn) || holdPlans[0];
        primaryAction = {
          level: "warn",
          action_type: "REVIEW_STAGNANT",
          title: `滞涨体检：${st0.name || st0.code} 已持 ${st0.hold_days || 15} 天`,
          reason: "持仓满 15 日且收益低于 5%，建议评估是否换仓提效",
          cta_label: "复核滞涨持仓",
          target_secid: st0.secid || "",
        };
      } else if (l1.is_stale || mv.need_r6_scan) {
        primaryAction = {
          level: "warn",
          action_type: "SCAN_RADAR",
          title: "行情快照待刷新",
          reason: l1.stale_reason || "请先刷新选股数据以获取最新大盘与候选池状态",
          cta_label: "立即刷新扫描",
          target_secid: "",
        };
      } else {
        primaryAction = {
          level: "safe",
          action_type: holdPlans.length > 0 ? "HOLD" : "WAIT",
          title: holdPlans.length > 0 ? "持仓健康，继续沿止损线持有" : "大盘观望期，保持空仓纪律",
          reason: mv.headline || "暂无紧急买卖动作，耐心等待下一信号",
          cta_label: holdPlans.length > 0 ? "查看持仓体检" : "查看组合选股",
          target_secid: holdPlans[0] ? (holdPlans[0].secid || "") : "",
        };
      }
      const riskLevel = (dangerCount > 0 || primaryAction.level === "danger")
        ? "danger"
        : ((warnCount > 0 || stagnantCount > 0 || primaryAction.level === "warn") ? "warn" : "safe");
      return {
        session,
        session_label: sessionLabel,
        session_icon: sessionIcon,
        market_one_liner: mv.headline || "大盘环境监测中",
        primary_action: primaryAction,
        worst_buffer_summary: worstBufferSummary,
        risk_level: riskLevel,
        health_counts: {
          total: holdPlans.length,
          safe: safeCount,
          warn: warnCount,
          danger: dangerCount,
          locked: lockedCount,
          stagnant: stagnantCount,
        },
        updated_at: cnTimeStr(),
      };
    }
    async _withApStateLock(fn) {
      const prev = this._apWriteQueue || Promise.resolve();
      let release;
      const gate = new Promise((res) => { release = res; });
      const chained = prev.catch(() => {}).then(() => gate);
      this._apWriteQueue = chained;
      await prev.catch(() => {});
      try {
        return await fn();
      } finally {
        release();
        if (this._apWriteQueue === chained) this._apWriteQueue = null;
      }
    }
    async _withApWriteLock(fn) {
      return await this._withApStateLock(fn);
    }
    async updateAutopilotConfig(body, signal) {
      const lockRes = await this._withApStateLock(async () => {
        return await this._updateAutopilotConfigLocked(body, signal);
      });
      if (lockRes && lockRes.__needBuildPlan) {
        return this.buildAutopilotPlan(signal);
      }
      return lockRes;
    }
    async _updateAutopilotConfigLocked(body, signal) {
      const b = isPlainObject(body) ? body : {};
      const action = String(b.action || "update_settings").trim().toLowerCase();
      const st = b.__stateDraft ? b.__stateDraft : JSON.parse(JSON.stringify(await this._loadAutopilotState()));
      const todayBj = localDateStr();
      const _parseStrictBool = (v) => {
        if (v === true || v === 1) return true;
        if (v === false || v === 0 || v == null) return false;
        const s = String(v).trim().toLowerCase();
        return s === "true" || s === "1" || s === "yes";
      };
      const _parseActualFee = (raw) => {
        if (raw === undefined || raw === null || String(raw).trim() === "") return { has: false, val: 0 };
        if (typeof raw === "boolean" || Array.isArray(raw)) throw new Error("实收手续费必须为非负有效数字");
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) throw new Error("实收手续费必须为非负有效数字");
        return { has: true, val: n };
      };
      // v20.5.0: 优先使用透传 actual_fee，无真实费用时按 defaultTradeFeeRate 分市场默认费率计提
      if (action === "update_settings") {
        if (b.total_capital != null) {
          const tc = Number(b.total_capital);
          if (!Number.isFinite(tc) || tc < 10000 || tc > 1e9) return { ok: false, error: "总资金须在 10,000 至 10 亿元之间" };
          const diff = tc - st.total_capital;
          st.total_capital = Math.round(tc * 100) / 100;
          const _hasExplicitInitCap = b.initial_capital != null && b.initial_capital !== "" && typeof b.initial_capital !== "boolean" && Number.isFinite(Number(b.initial_capital)) && Number(b.initial_capital) >= 0;
          const _cfList = Array.isArray(st.cashflows) ? st.cashflows : (Array.isArray(st.cash_flows) ? st.cash_flows : []);
          if (_hasExplicitInitCap) {
            st.initial_capital = Math.round(Number(b.initial_capital) * 100) / 100;
          } else if (_cfList.length === 0) {
            st.initial_capital = st.total_capital;
          }
          st.cash = !st.holdings.length ? st.total_capital : Math.max(0, Math.round((st.cash + diff) * 100) / 100);
        } else if (b.initial_capital != null && b.initial_capital !== "" && typeof b.initial_capital !== "boolean" && Number.isFinite(Number(b.initial_capital)) && Number(b.initial_capital) >= 0) {
          st.initial_capital = Math.round(Number(b.initial_capital) * 100) / 100;
        }
        if (b.cash != null && Number.isFinite(Number(b.cash)) && Number(b.cash) >= 0) st.cash = Math.round(Number(b.cash) * 100) / 100;
        if (b.u1_profile != null || b.profile != null) {
          const _rawUp = String(b.u1_profile != null ? b.u1_profile : b.profile).trim().toLowerCase();
          if (_rawUp === "elite_4s" || _rawUp === "balanced_6s" || _rawUp === "strict_fresh" || _rawUp === "wide_1500_strict") {
            st.u1_profile = "elite_4s";
            if (b.max_slots == null) st.max_slots = 4;
            try { if (typeof localStorage !== "undefined") { localStorage.setItem("hz_u1_profile", "elite_4s"); localStorage.setItem("hz_v2022_prefs_ts", String(Date.now())); } } catch (_) {}
            try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
          } else {
            return { ok: false, error: "无效的策略档位（v27.0 已统一为 U1 精选 4 槽 elite_4s）" };
          }
        }
        if (b.alloc_mode != null) {
          const _rawAm = String(b.alloc_mode).trim().toLowerCase();
          if (_rawAm === "cash_sweep" || _rawAm === "barbell_75_25") {
            st.alloc_mode = _rawAm;
            try { if (typeof localStorage !== "undefined") { localStorage.setItem("hz_u1_alloc_mode", _rawAm); localStorage.setItem("hz_v2022_prefs_ts", String(Date.now())); } } catch (_) {}
            try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
          } else {
            return { ok: false, error: "无效的资金配置模式（仅支持 cash_sweep / barbell_75_25）" };
          }
        }
        if (b.max_slots != null) { const _ms = Number(b.max_slots); st.max_slots = Math.max(1, Math.min(4, Math.round(_ms || 4))); }
        const _reqExecMode = b.exec_mode || b.execution_mode;
        if (["d14a_real_champ", "d14b_low_dd", "r20c_pyramid", "r20b_high_win"].includes(_reqExecMode)) st.exec_mode = _reqExecMode;
        if (b.cushion_pct != null) st.cushion_pct = Math.max(3, Math.min(20, Number(b.cushion_pct) || 8));
      } else if (action === "add_holding" || action === "execute_buy") {
        const rawCode = String(b.secid || b.code || "").trim();
        if (!isValidSecid(rawCode)) return { ok: false, error: "请输入有效的股票代码（如 300502、600519）" };
        const sid = parseSecid(rawCode).secid;
        const rawEpField = b.entry_price !== undefined ? b.entry_price : b.price;
        if (typeof b.shares === "boolean" || typeof rawEpField === "boolean" || Array.isArray(b.shares) || Array.isArray(rawEpField)) {
          return { ok: false, error: "股数与成交价必须为有效数字" };
        }
        const shRaw = Number(b.shares || 0);
        const ep = Number(rawEpField || 0);
        const _pBuyAp = parseSecid(sid);
        const _rBuyAp = _pBuyAp.region;
        const _isCrBuyAp = _rBuyAp === "CRYPTO" || _rBuyAp === "US" || Boolean(_pBuyAp.isOtcFund) || _pBuyAp.market === "of";
        const sh = _isCrBuyAp ? Math.round(shRaw * 1e8) / 1e8 : Math.round(shRaw);
        if (!sid || !Number.isFinite(shRaw) || sh <= 0 || sh > 1e9 || !Number.isFinite(ep) || ep <= 0 || ep > 1e6) {
          return { ok: false, error: "请填写有效的股票代码、股数（1~10亿）与成交价（>0 且 ≤100万）" };
        }
        const hasStopInput = b.stop_price != null && String(b.stop_price).trim() !== "";
        const parsedSp = hasStopInput ? Number(b.stop_price) : null;
        if (action === "execute_buy" && hasStopInput && (!Number.isFinite(parsedSp) || parsedSp <= 0 || parsedSp >= ep)) {
          return { ok: false, error: "买入止损价必须低于成交价" };
        }
        const _rPxAp = (v, fb = 2) => { const n = Number(v) || 0, a = Math.abs(n); const p = (a > 0 && a < 0.01) ? 1e8 : ((a > 0 && a < 1) ? 1e6 : Math.pow(10, fb)); return Math.round(n * p) / p; };
        const customSp = (hasStopInput && Number.isFinite(parsedSp) && parsedSp > 0) ? _rPxAp(parsedSp, 3) : null;
        const _buyCurrency = String(b.currency || currencyOfSecid(sid) || "CNY").toUpperCase();
        const _buyFx = toPosNum(b.fx_rate, fxRateToCny(_buyCurrency));
        let _buyFeeCny = 0;
        if (action === "execute_buy") {
          const idemKey = String(b.idempotency_key || "").trim();
          if (!Array.isArray(st.idempotency_keys)) st.idempotency_keys = [];
          if (idemKey && st.idempotency_keys.includes(idemKey)) {
            return { __needBuildPlan: true };
          }
          const _buyAf = _parseActualFee(b.actual_fee);
          const _buyFeeLocal = _buyAf.has
            ? _buyAf.val
            : (sh * ep * defaultTradeFeeRate(sid, "BUY"));
          _buyFeeCny = Math.round(_buyFeeLocal * _buyFx * 100) / 100;
          const buyCost = Math.round((sh * ep + _buyFeeLocal) * _buyFx * 100) / 100;
          if (buyCost > Number(st.cash || 0) + 1e-6) {
            throw new Error(`可用现金不足（需 ¥${buyCost.toFixed(2)}，当前 ¥${Number(st.cash || 0).toFixed(2)}），无法买入`);
          }
          st.cash = Math.max(0, Math.round((st.cash - buyCost) * 100) / 100);
          if (idemKey) {
            st.idempotency_keys.push(idemKey);
            if (st.idempotency_keys.length > 200) st.idempotency_keys = st.idempotency_keys.slice(-200);
          }
          if (!isPlainObject(st.daily_orders)) st.daily_orders = {};
          st.daily_orders[todayBj] = Number(st.daily_orders[todayBj] || 0) + 1;
        }
        const cd = parseSecid(sid).code || rawCode;
        const nm = String(b.name || cd).trim();
        const _buyDedup = watchlistDedupKey(sid);
        const ex = st.holdings.find((x) => x.secid === sid || watchlistDedupKey(x.secid) === _buyDedup);
        const edUse = String(b.entry_date || (action === "execute_buy" ? todayBj : "")).slice(0, 10);
        if (ex) {
          const _oldCostLocal = Number(ex.shares || 0) * Number(ex.entry_price || 0);
          const _addCostLocal = sh * ep;
          const _totCostLocal = _oldCostLocal + _addCostLocal;
          const _oldEntryFx = toPosNum(ex.entry_fx_rate, toPosNum(ex.fx_rate, _buyFx));
          const _isT1BuyAp = _pBuyAp.region === "CN" && !/^(51|56|58|15|16|11|12)/.test(String(cd || ""));
          const _exLockDateAp = String(ex.avail_date || ex.last_buy_date || ex.entry_date || "").slice(0, 10);
          const _exRolledOverAp = _isT1BuyAp && Boolean(_exLockDateAp) && _exLockDateAp < todayBj;
          const _oldAvailAp = _exRolledOverAp
            ? Number(ex.shares || 0)
            : ((ex.available_shares !== undefined && ex.available_shares !== null && Number.isFinite(Number(ex.available_shares)))
              ? Math.min(Number(ex.shares || 0), Math.max(0, Number(ex.available_shares)))
              : ((_isT1BuyAp && String(ex.entry_date || "").slice(0, 10) >= todayBj) ? 0 : Number(ex.shares || 0)));
          const nsh = _isCrBuyAp ? Math.round((ex.shares + sh) * 1e8) / 1e8 : (ex.shares + sh);
          ex.entry_price = _rPxAp((_oldCostLocal + _addCostLocal) / nsh, 4);
          ex.shares = nsh;
          ex.available_shares = (_isT1BuyAp && edUse >= todayBj) ? _oldAvailAp : (_isCrBuyAp ? Math.round((_oldAvailAp + sh) * 1e8) / 1e8 : Math.min(nsh, _oldAvailAp + sh));
          ex.avail_date = edUse >= todayBj ? edUse : todayBj;
          ex.last_buy_date = edUse;
          if (nm && nm !== cd && (!ex.name || ex.name === cd)) ex.name = nm;
          if (!ex.entry_date && edUse) ex.entry_date = edUse;
          if (edUse) ex.last_buy_date = edUse;
          ex.currency = String(ex.currency || _buyCurrency).toUpperCase();
          ex.entry_fx_rate = _totCostLocal > 0
            ? Math.round(((_oldCostLocal * _oldEntryFx + _addCostLocal * _buyFx) / _totCostLocal) * 1000000) / 1000000
            : _buyFx;
          ex.buy_fee_cny = Math.round((Math.max(0, Number(ex.buy_fee_cny || 0)) + Math.max(0, _buyFeeCny)) * 100) / 100;
          ex.peak_price = Math.max(ex.peak_price || ep, ep);
          if (customSp != null) ex.stop_price = customSp;
        } else {
          const _isT1NewAp = _pBuyAp.region === "CN" && !/^(51|56|58|15|16|11|12)/.test(String(cd || ""));
          st.holdings.push({
            secid: sid,
            code: cd,
            name: nm,
            shares: sh,
            available_shares: (_isT1NewAp && edUse >= todayBj) ? 0 : sh,
            avail_date: edUse,
            entry_price: ep,
            entry_date: edUse,
            last_buy_date: edUse,
            currency: _buyCurrency,
            entry_fx_rate: _buyFx,
            buy_fee_cny: Math.round(Math.max(0, _buyFeeCny) * 100) / 100,
            peak_price: ep,
            stop_price: customSp != null ? customSp : ((cd === "511260" || cd === "518880") ? null : _rPxAp(ep * 0.93, 2)),
          });
        }
      } else if (action === "execute_sell") {
        const idemKey = String(b.idempotency_key || "").trim();
        if (!Array.isArray(st.idempotency_keys)) st.idempotency_keys = [];
        if (idemKey && st.idempotency_keys.includes(idemKey)) {
          return { __needBuildPlan: true };
        }
        const rawCode = String(b.secid || b.code || "").trim();
        const sid = parseSecid(rawCode).secid;
        const sidDedup = watchlistDedupKey(sid);
        const sellAll = _parseStrictBool(b.sell_all);
        if (typeof b.price === "boolean" || Array.isArray(b.price) || (!sellAll && (typeof b.shares === "boolean" || Array.isArray(b.shares)))) {
          return { ok: false, error: "卖出股数与成交价必须为有效数字" };
        }
        const sellShRaw = Number(b.shares);
        const _pSellAp = parseSecid(sid);
        const _rSellAp = _pSellAp.region;
        const _isCrSellAp = _rSellAp === "CRYPTO" || _rSellAp === "US" || Boolean(_pSellAp.isOtcFund) || _pSellAp.market === "of";
        const sellSh = _isCrSellAp ? Math.round(sellShRaw * 1e8) / 1e8 : Math.round(sellShRaw);
        const sellPx = Number(b.price);
        if (!sellAll && (!Number.isFinite(sellShRaw) || sellSh <= 0 || sellSh > 1e9)) {
          return { ok: false, error: "卖出股数必须为大于 0 的有限正数（全清请显式传 sell_all: true）" };
        }
        if (!Number.isFinite(sellPx) || sellPx <= 0 || sellPx > 1e6) {
          return { ok: false, error: "卖出成交价必须为大于 0 的有限正数" };
        }
        if (!Array.isArray(st.trade_history)) st.trade_history = [];
        const nextH = [];
        let executedAny = false;
        let _lastActualSold = 0;
        for (const h of st.holdings) {
          if (h.secid === sid || h.code === rawCode || watchlistDedupKey(h.secid) === sidDedup) {
            const _pHAp = parseSecid(h.secid || sid);
            const _isT1HAp = _pHAp.region === "CN" && !/^(51|56|58|15|16|11|12)/.test(String(_pHAp.code || h.code || ""));
            let _availHAp = Number(h.shares || 0);
            if (_isT1HAp) {
              const _hLockDateAp = String(h.avail_date || h.last_buy_date || h.entry_date || "").slice(0, 10);
              if (_hLockDateAp && _hLockDateAp < todayBj) {
                _availHAp = Number(h.shares || 0);
              } else if (h.available_shares !== undefined && h.available_shares !== null && Number.isFinite(Number(h.available_shares))) {
                _availHAp = Math.min(_availHAp, Math.max(0, Number(h.available_shares)));
              } else if (String(h.entry_date || "").slice(0, 10) >= todayBj) {
                _availHAp = 0;
              }
            }
            if (_availHAp <= 0) {
              return { ok: false, error: `卖出失败：${h.name || sid} 当前可卖股数为 0（T+1 锁仓中）` };
            }
            if (!sellAll && sellSh > _availHAp + 1e-8) {
              return { ok: false, error: `卖出失败：卖出股数(${sellSh})超过当前可卖股数(${_availHAp})` };
            }
            const actual = sellAll ? _availHAp : Math.min(_availHAp, sellSh);
            _lastActualSold = actual;
            b.__executedShares = actual;
            const px = sellPx;
            const _esParsed = parseSecid(h.secid || sid);
            const _esCd = _esParsed.code || String(h.code || sid);
            const _esReg = _esParsed.region;
            const _esCurrency = String(h.currency || currencyOfSecid(h.secid || sid) || "CNY").toUpperCase();
            const _esFx = toPosNum(b.fx_rate, fxRateToCny(_esCurrency));
            const _esEntryFx = toPosNum(h.entry_fx_rate, toPosNum(h.fx_rate, _esFx));
            const _sellAf = _parseActualFee(b.actual_fee);
            const _esFeeLocal = _sellAf.has
              ? _sellAf.val
              : (actual * px * defaultTradeFeeRate(h.secid || sid, "SELL"));
            const _esProceedsCny = Math.max(0, Math.round((actual * px - _esFeeLocal) * _esFx * 100) / 100);
            st.cash = Math.round((st.cash + _esProceedsCny) * 100) / 100;
            if (idemKey && !st.idempotency_keys.includes(idemKey)) {
              st.idempotency_keys.push(idemKey);
              if (st.idempotency_keys.length > 200) st.idempotency_keys = st.idempotency_keys.slice(-200);
            }
            const localPnlPct = h.entry_price > 0 ? Math.round(((px / h.entry_price) - 1) * 10000) / 100 : 0;
            const cnyPnlPct = (h.entry_price > 0 && _esEntryFx > 0)
              ? Math.round((((px * _esFx) / (h.entry_price * _esEntryFx)) - 1) * 10000) / 100
              : localPnlPct;
            const fxPnlPct = Math.round((cnyPnlPct - localPnlPct) * 100) / 100;
            const sellDate = String(b.sell_date || b.date || todayBj).slice(0, 10);
            const _rawRem = h.shares - actual;
            const remainSh = (_esReg === "CRYPTO" || _esReg === "US" || Boolean(_esParsed.isOtcFund) || _esParsed.market === "of") ? (Math.abs(_rawRem) <= 1e-8 ? 0 : Math.round(_rawRem * 1e8) / 1e8) : _rawRem;
            const _esSellFeeCny = Math.round(_esFeeLocal * _esFx * 100) / 100;
            const _remBuyFeeCny = Math.max(0, Number(h.buy_fee_cny || 0));
            const _allocBuyFeeCny = (remainSh > 0 && h.shares > 0)
              ? Math.round(_remBuyFeeCny * (actual / h.shares) * 100) / 100
              : Math.round(_remBuyFeeCny * 100) / 100;
            const _nextBuyFeeCny = remainSh > 0 ? Math.max(0, Math.round((_remBuyFeeCny - _allocBuyFeeCny) * 100) / 100) : 0;
            const _totFeeCny = Math.round((_esSellFeeCny + _allocBuyFeeCny) * 100) / 100;
            st.trade_history.push({
              secid: h.secid,
              code: h.code || _esCd,
              name: h.name || _esCd,
              sector: resolveHoldingSector(h),
              strategy: String(h.strategy || h.strategy_mode || h.mode || st.exec_mode || "d14a_real_champ"),
              mode: String(h.strategy_mode || h.mode || st.exec_mode || "d14a_real_champ"),
              shares: actual,
              entry_price: h.entry_price,
              sell_price: px,
              currency: _esCurrency,
              entry_fx_rate: _esEntryFx,
              fx_rate: _esFx,
              buy_fee_cny: _allocBuyFeeCny,
              sell_fee_cny: _esSellFeeCny,
              fee_cny: _totFeeCny,
              pnl: Math.round(((px * _esFx - h.entry_price * _esEntryFx) * actual - _esSellFeeCny - _allocBuyFeeCny) * 100) / 100,
              pnl_pct: localPnlPct,
              local_pnl_pct: localPnlPct,
              cny_pnl_pct: cnyPnlPct,
              fx_pnl_pct: fxPnlPct,
              date: sellDate,
              partial: remainSh > 0,
            });
            if (st.trade_history.length > 500) {
              st.trade_history = st.trade_history.slice(-500);
            }
            if (remainSh > 0) {
              h.shares = remainSh;
              h.available_shares = Math.max(0, Math.min(remainSh, Math.round((_availHAp - actual) * 1e8) / 1e8));
              h.avail_date = todayBj;
              h.buy_fee_cny = _nextBuyFeeCny;
              if (localPnlPct >= 18.0 || Boolean(b.halved)) {
                h.halved = true;
                const _beRaw = Number(h.entry_price || 0) * 1.012;
                const _beP = (_beRaw > 0 && _beRaw < 0.01) ? 1e8 : ((_beRaw > 0 && _beRaw < 1) ? 1e6 : 100);
                const beStop = Math.round(_beRaw * _beP) / _beP;
                h.stop_price = Math.max(Number(h.stop_price || 0), beStop);
              }
              nextH.push(h);
            }
            executedAny = true;
          } else nextH.push(h);
        }
        if (b.strict_exist && !executedAny) {
          return { ok: false, error: "未找到对应持仓" };
        }
        st.holdings = nextH;
        if (executedAny) {
          if (idemKey) {
            st.idempotency_keys.push(idemKey);
            if (st.idempotency_keys.length > 200) st.idempotency_keys = st.idempotency_keys.slice(-200);
          }
          if (!isPlainObject(st.daily_orders)) st.daily_orders = {};
          st.daily_orders[todayBj] = Number(st.daily_orders[todayBj] || 0) + 1;
        }
      } else if (action === "remove_holding") {
        const rawCode = String(b.secid || b.code || "").trim();
        const sidRm = parseSecid(rawCode).secid;
        const rmDedup = watchlistDedupKey(sidRm || rawCode);
        st.holdings = st.holdings.filter((h) => (
          h.secid !== rawCode
          && h.code !== rawCode
          && (!sidRm || h.secid !== sidRm)
          && (!rmDedup || watchlistDedupKey(h.secid || h.code) !== rmDedup)
        ));
      } else if (action === "clear_holdings") {
        st.holdings = [];
        st.cash = st.total_capital;
      } else {
        return { ok: false, error: `不支持的操作类型：${action}` };
      }
      if (!b.__deferSave) {
        await this._saveAutopilotState(st);
      }
      return { __needBuildPlan: true, executed_shares: b.__executedShares };
    }
    async _getPcCsrfToken(safeOrigin, forceRefresh = false, signal = null) {
      if (!safeOrigin) return "";
      if (this._isLanCircuitOpen(safeOrigin)) return "";
      if (!this._pcCsrfCache) this._pcCsrfCache = new Map();
      const cached = this._pcCsrfCache.get(safeOrigin);
      if (!forceRefresh && cached && cached.token && (Date.now() - cached.ts) < 10 * 60 * 1000) {
        return cached.token;
      }
      for (const ep of ["/api/lan/csrf", "/api/system/csrf", "/api/csrf", "/api/health"]) {
        try {
          const r = await Native.httpFetch(safeOrigin + ep, {
            method: "GET",
            headers: { Accept: "application/json", Origin: "haozi://app" },
            timeoutMs: 1200,
            priority: "realtime",
            allowLanSync: true,
            signal,
          });
          if (!r || r.status === 0) {
            this._tripLanCircuit(safeOrigin);
            break;
          }
          if (r.ok) {
            this._recordLanSuccess(safeOrigin);
            const hdrTok = (r.headers && (r.headers["x-haozi-csrf"] || r.headers["X-Haozi-CSRF"])) || "";
            let bodyTok = "";
            try {
              const j = JSON.parse(r.text || "{}");
              bodyTok = String(j.csrf_token || j.token || j.csrf || "").trim();
            } catch (_) {}
            const tok = String(hdrTok || bodyTok || "").trim();
            if (tok) {
              this._pcCsrfCache.set(safeOrigin, { token: tok, ts: Date.now() });
              return tok;
            }
          }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          this._tripLanCircuit(safeOrigin);
          break;
        }
      }
      return "";
    }
    _scheduleFundLkgSave() {
      this._fundLkgDirty = true;
      if (this._fundLkgSaveTimer) clearTimeout(this._fundLkgSaveTimer);
      this._fundLkgSaveTimer = setTimeout(() => {
        this._fundLkgSaveTimer = null;
        if (!this._fundLkgDirty || !this._fundLkgMap) return;
        this._fundLkgDirty = false;
        Native.storageSet("fundamentals_lkg_v1", JSON.stringify(this._fundLkgMap)).catch(() => {});
      }, 1500);
    }
    _scheduleProfileLkgSave() {
      this._profileLkgDirty = true;
      if (this._profileLkgSaveTimer) clearTimeout(this._profileLkgSaveTimer);
      this._profileLkgSaveTimer = setTimeout(() => {
        this._profileLkgSaveTimer = null;
        if (!this._profileLkgDirty || !this._profileLkgMap) return;
        this._profileLkgDirty = false;
        Native.storageSet("profile_lkg_v1", JSON.stringify(this._profileLkgMap)).catch(() => {});
      }, 1500);
    }
    flushPendingWrites() {
      const pending = [];
      try {
        if (this.store && typeof this.store.flushSparkCache === "function") {
          const p = this.store.flushSparkCache();
          if (p && typeof p.then === "function") pending.push(p.catch(() => false));
        }
      } catch (_) {}
      try {
        if (this._fundLkgSaveTimer) {
          clearTimeout(this._fundLkgSaveTimer);
          this._fundLkgSaveTimer = null;
        }
        if (this._fundLkgDirty && this._fundLkgMap) {
          this._fundLkgDirty = false;
          const p = Native.storageSet("fundamentals_lkg_v1", JSON.stringify(this._fundLkgMap));
          if (p && typeof p.then === "function") pending.push(p.catch(() => false));
        }
      } catch (_) {}
      try {
        if (this._profileLkgSaveTimer) {
          clearTimeout(this._profileLkgSaveTimer);
          this._profileLkgSaveTimer = null;
        }
        if (this._profileLkgDirty && this._profileLkgMap) {
          this._profileLkgDirty = false;
          const p = Native.storageSet("profile_lkg_v1", JSON.stringify(this._profileLkgMap));
          if (p && typeof p.then === "function") pending.push(p.catch(() => false));
        }
      } catch (_) {}
      try {
        if (typeof _v970OfflineCache !== "undefined" && _v970OfflineCache && typeof _v970OfflineCache.flush === "function") {
          const p = _v970OfflineCache.flush();
          if (p && typeof p.then === "function") pending.push(p.catch(() => false));
        }
      } catch (_) {}
      return pending.length ? Promise.allSettled(pending).then(() => true) : Promise.resolve(true);
    }
    pauseBackground() {
      this._lastResumeMono = 0;
      this._monGen = (this._monGen || 0) + 1;
      if (this.monitorRunning) {
        this.monitorPausedBg = true;
      }
      if (this.monitorTimer) {
        clearTimeout(this.monitorTimer);
        this.monitorTimer = null;
      }
      if (this._monitorAbortCtrl) {
        try { this._monitorAbortCtrl.abort(); } catch (_) {}
        this._monitorAbortCtrl = null;
      }
      this.flushPendingWrites();
    }
    resumeForeground() {
      const nowM = monoNow();
      if (this._lastResumeMono && (nowM - this._lastResumeMono) < 1000) return;
      this._lastResumeMono = nowM;
      if (!this.monitorRunning) {
        if (this.store && !this.store.loaded && typeof this.store.ensureLoaded === "function") {
          this.store.ensureLoaded().then(() => {
            if (!this.monitorRunning) {
              try { this.autoStartMonitorIfCnTrading(); } catch (_) {}
            }
          }).catch(() => {});
        } else {
          try { this.autoStartMonitorIfCnTrading(); } catch (_) {}
        }
      }
      if (this.monitorRunning && this.monitorPausedBg) {
        this.monitorPausedBg = false;
        const gen = (this._monGen = (this._monGen || 0) + 1);
        if (buildMarketStatus().is_open) {
          this.runMonitorCheck().catch(() => {}).finally(() => {
            if (this.monitorRunning && !this.monitorPausedBg && this._monGen === gen) {
              this._scheduleNextMonitor();
            }
          });
        } else {
          this._scheduleNextMonitor();
        }
      }
      this.guard.clearSoftCooldowns();
      for (const [k, v] of this.data.quoteCache.entries()) {
        if (!v || (nowM - v.ts) >= 8000) this.data.quoteCache.delete(k);
      }
      if (this._intraCache) {
        for (const [k, v] of this._intraCache.entries()) {
          if (!v || !v.data || !Array.isArray(v.data.points) || v.data.points.length === 0) {
            this._intraCache.delete(k);
            continue;
          }
          const regK = parseSecid(k).region;
          const mktDateK = marketDateStr(regK);
          const smartTtlK = getSmartIntradayTtlMs(regK);
          const effTtlK = (Number.isFinite(v.ttlMs) && v.ttlMs > 0) ? Math.min(v.ttlMs, smartTtlK) : smartTtlK;
          if (v.tradeDate !== mktDateK || (nowM - v.ts) >= effTtlK) {
            this._intraCache.delete(k);
          }
        }
      }
      if (this._sparkLiveCache) this._sparkLiveCache.clear();
    }
    _buildLiveSimResponse(sim, holdingQuote) {
      let marketVal = 0;
      let posObj = null;
      if (sim.holding) {
        const pHold = parseSecid(sim.holding.secid);
        const ccy = sim.holding.currency || currencyOfRegion(pHold.region);
        const fx = toPosNum(sim.holding.fx_rate, fxRateToCny(ccy));
        const livePx = toPosNum(holdingQuote && holdingQuote.price, 0);
        if (livePx > 0) sim.holding.last_price = livePx;
        const curPx = livePx || toPosNum(sim.holding.last_price, sim.holding.entry_price);
        const unrealPct = sim.holding.entry_price > 0 ? Math.round(((curPx / sim.holding.entry_price) - 1) * 10000) / 100 : 0;
        const marketValLocal = Math.round(sim.holding.shares * curPx * 100) / 100;
        marketVal = Math.round(sim.holding.shares * curPx * fx * 100) / 100;
        posObj = Object.assign({}, sim.holding, {
          currency: ccy,
          fx_rate: fx,
          entry_price: sim.holding.entry_price,
          avg_cost: sim.holding.entry_price,
          current_price: curPx,
          last_price: curPx,
          market_value_local: marketValLocal,
          market_value_cny: marketVal,
          unrealized_pct: unrealPct,
        });
      }
      const totalEq = Math.round((sim.cash + marketVal) * 100) / 100;
      const totalRetPct = sim.capital > 0 ? Math.round(((totalEq / sim.capital) - 1) * 10000) / 100 : 0;
      const closed = (sim.history || []).filter((x) => x.side === "SELL");
      const wins = closed.filter((x) => (x.return_pct || 0) > 0);
      const liveMode = resolveExecMode(this.store.settings && this.store.settings.mode);
      const liveModeLabel = Quant.MODE_LABELS[liveMode] || "双核驭波";
      const acct = {
        account_id: `${liveMode}_allin`,
        account_name: `${liveModeLabel} · 全仓单票`,
        mode: liveMode,
        color: "#38bdf8",
        total_equity: totalEq,
        total_return_pct: totalRetPct,
        cash: sim.cash,
        perf: {
          trade_count: closed.length,
          win_rate_pct: closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : null,
          max_drawdown_pct: (() => {
            let pk = Number(sim.capital) > 0 ? Number(sim.capital) : 0;
            let dd = 0;
            const pts = (sim.equity_curve || []).map((pt) => Number(pt.equity || 0));
            pts.push(totalEq);
            for (const v of pts) {
              if (!Number.isFinite(v) || v <= 0) continue;
              if (v > pk) pk = v;
              if (pk > 0) dd = Math.min(dd, ((v - pk) / pk) * 100);
            }
            return Math.round(dd * 100) / 100;
          })(),
        },
        position: posObj,
        equity_curve: sim.equity_curve || [],
        trades: sim.history || [],
        health_alert: null,
      };
      return {
        ok: true,
        mode: "all_in_single",
        base_currency: "CNY",
        fx_rates: Object.assign({}, FX_TO_CNY),
        fx_meta: Object.assign({}, FX_META),
        capital: sim.capital,
        initial_capital: sim.capital,
        cash: sim.cash,
        total_equity: totalEq,
        total_return_pct: totalRetPct,
        holding: posObj,
        history: sim.history || [],
        trades: sim.history || [],
        accounts: [acct],
        auto_running: !!sim.auto_running,
        scanning: false,
        pool_size: BUILTIN_STOCKS.length,
        interval_sec: 60,
        scan_count: sim.scan_count || 0,
        last_scan_at: sim.last_scan_at,
        last_scan_summary: posObj ? `当前全仓持有 ${posObj.name} (${posObj.unrealized_pct >= 0 ? "+" : ""}${posObj.unrealized_pct}%)` : "当前空仓等待最优信号",
        today_signals: [],
        run_logs: sim.run_logs || [],
        saved_config: { initial_capital: sim.capital },
        updated: sim.updated,
      };
    }
    buildDiagnosticsReport() {
      const sources = {};
      const findings = [];
      let okSources = 0;
      let failedOnlySources = 0;
      let totalCalls = 0;
      for (const id of ["tencent", "eastmoney", "sina", "yahoo", "stooq"]) {
        const st = this.guard.stats.get(id) || { ok: 0, fail: 0, lastOk: null, lastErr: "", latencyMs: null };
        sources[id] = st;
        totalCalls += (st.ok || 0) + (st.fail || 0);
        if (st.ok > 0 && !st.lastErr) okSources++;
        if (st.fail > 0 && st.ok === 0) failedOnlySources++;
        if (st.lastErr) {
          findings.push({ level: "warn", source: id, message: `${SOURCE_LABELS[id] || id} 最近请求异常: ${st.lastErr}` });
        }
      }
      const activeCooldowns = [];
      const nowMono = monoNow();
      for (const [k, v] of this.guard.cooldowns.entries()) {
        if (v && v.until > nowMono) {
          const remSec = Math.ceil((v.until - nowMono) / 1000);
          activeCooldowns.push({ key: k, remaining_sec: remSec, fails: v.fails, hard_ban: !!v.hardBan, reason: v.reason || "" });
          findings.push({
            level: v.hardBan ? "error" : "warn",
            source: k,
            message: `节点 ${k} 处于冷却保护（剩余 ${remSec}s，失败 ${v.fails} 次${v.hardBan ? "，硬限流" : ""}）`,
          });
        }
      }
      const allFailed = failedOnlySources >= 5 || (activeCooldowns.length > 0 && okSources === 0 && failedOnlySources > 0);
      const healthy = !allFailed;
      const statusCode = totalCalls === 0 ? "IDLE" : (allFailed ? "UNHEALTHY" : (findings.length ? "DEGRADED" : "HEALTHY"));
      const hitRate = this.data.klineRequests > 0
        ? Math.round((this.data.klineCacheHits / this.data.klineRequests) * 1000) / 10
        : 0;
      return {
        ok: healthy,
        status: statusCode,
        version: VERSION,
        platform: "iOS",
        active_source: this.data.activeSource,
        kline_requests: this.data.klineRequests,
        kline_cache_hits: this.data.klineCacheHits,
        kline_lru_size: this.data.klineCache.size,
        cache_hit_rate_pct: hitRate,
        findings,
        cooldowns: activeCooldowns,
        sources,
        integrity: {
          ok: healthy,
          status_code: statusCode,
          checked: 5,
          status: totalCalls === 0
            ? "iOS原生引擎已就绪（冷启动尚未发起行情请求）"
            : (healthy
              ? (findings.length ? `iOS原生引擎运行正常（检测到 ${findings.length} 项数据源告警）` : "iOS原生引擎运行正常")
              : "全部行情数据源均处于冷却或异常状态，请检查网络后重试"),
        },
      };
    }
    async handleAnalyzeSpecial(secid, body, signal) {
      if (secid === "__DIAGNOSTICS__") {
        return this.buildDiagnosticsReport();
      }
      if (secid === "__WECHAT_TEST__") {
        return await this.sendWechatPush(
          "浩子搞钱助手 iOS · 微信推送测试成功",
          `测试时间：${new Date().toLocaleString()}\n客户端：iOS v${VERSION}`,
          { overrideUrl: body.wechat_webhook_url || body.webhook_url, bypassQuiet: true, bypassEnabled: true, signal }
        );
      }
      if (secid === "__MY_TRADES__") {
        const action = body.action || "list";
        if (action === "add") {
          const price = Number(body.price);
          const shares = Number(body.shares);
          if (!Number.isFinite(price) || price <= 0 || price > 1e8 || !Number.isFinite(shares) || shares <= 0 || shares > 1e10) {
            return { ok: false, error: "成交价格和股数必须为合理范围内的正数" };
          }
          const side = String(body.side || "BUY").toUpperCase();
          if (side !== "BUY" && side !== "SELL") {
            return { ok: false, error: "交易方向仅支持 BUY 或 SELL" };
          }
          this._tradeSeq = (this._tradeSeq || 0) + 1;
          const rawTgt = typeof (body.target_secid || body.secid_target) === "string"
            ? String(body.target_secid || body.secid_target).trim()
            : "";
          const normTgt = rawTgt && isValidSecid(rawTgt) ? parseSecid(rawTgt).secid : "";
          const safeName = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
          const safeDate = (typeof body.date === "string" && Quant.normDateStr(body.date))
            ? Quant.normDateStr(body.date)
            : marketDateStr(normTgt ? parseSecid(normTgt).region : "CN");
          const safeNote = typeof body.note === "string" ? body.note.slice(0, 200) : "";
          if (this.store.myTrades.length >= 2000) {
            return { ok: false, error: "成交记录已达上限（2000 条），请导出备份或清理旧记录后再添加" };
          }
          const item = {
            id: `tr_${Date.now()}_${this._tradeSeq}_${Math.random().toString(36).slice(2, 6)}`,
            secid: normTgt,
            name: safeName,
            side,
            date: safeDate,
            price,
            shares,
            note: safeNote,
            seq: this._tradeSeq,
            created_at: Date.now(),
          };
          this.store.myTrades.unshift(item);
          await this.store.saveMyTrades();
        } else if (action === "delete" && body.id) {
          this.store.myTrades = this.store.myTrades.filter((x) => x.id !== body.id);
          await this.store.saveMyTrades();
        }
        const rawTarget = String(body.target_secid || "").trim();
        const targetDedup = rawTarget ? watchlistDedupKey(rawTarget) : "";
        const items = targetDedup
          ? this.store.myTrades.filter((x) => x.secid && watchlistDedupKey(x.secid) === targetDedup)
          : this.store.myTrades;
        const DUST = 1e-8;
        // Preserve insertion order for same-day trades (myTrades stores newest first via unshift)
        const indexedItems = items.map((it, idx) => ({ it, revIdx: items.length - idx }));
        const sortedItems = indexedItems.sort((a, b) => {
          const da = String(a.it.date || ""), db = String(b.it.date || "");
          if (da !== db) return da < db ? -1 : 1;
          const ca = Number(a.it.created_at || 0), cb = Number(b.it.created_at || 0);
          if (ca && cb && ca !== cb) return ca - cb;
          const sa = Number(a.it.seq || 0), sb = Number(b.it.seq || 0);
          if (sa && sb && sa !== sb) return sa - sb;
          return a.revIdx - b.revIdx;
        }).map((x) => x.it);
        const groups = new Map();
        for (const t of sortedItems) {
          const parsedT = t.secid ? parseSecid(t.secid) : { secid: "__UNKNOWN__", region: "CN" };
          const gKey = t.secid ? watchlistDedupKey(t.secid) : "__UNKNOWN__";
          const ccy = currencyOfRegion(parsedT.region);
          let g = groups.get(gKey);
          if (!g) {
            g = { currency: ccy, totalBuyCost: 0, curShares: 0, avgCost: 0, realizedPnl: 0, oversold: 0, tradeCount: 0 };
            groups.set(gKey, g);
          }
          g.tradeCount++;
          if (t.side === "BUY") {
            const addCost = t.price * t.shares;
            g.totalBuyCost += addCost;
            const newSh = g.curShares + t.shares;
            g.avgCost = newSh > DUST ? ((g.curShares * g.avgCost + addCost) / newSh) : t.price;
            g.curShares = Math.abs(newSh) < DUST ? 0 : newSh;
          } else {
            if (g.curShares >= t.shares - DUST) {
              const matched = Math.min(g.curShares, t.shares);
              g.realizedPnl += matched * (t.price - g.avgCost);
              g.curShares -= t.shares;
              if (Math.abs(g.curShares) < DUST) {
                g.curShares = 0;
                g.avgCost = 0;
              }
            } else {
              if (g.curShares > DUST) {
                g.realizedPnl += g.curShares * (t.price - g.avgCost);
              }
              const extra = t.shares - Math.max(0, g.curShares);
              g.oversold += extra;
              g.curShares = 0;
              g.avgCost = 0;
            }
          }
        }
        const curPx = toPosNum(body.current_price, 0);
        const byCurrency = {
          CNY: { currency: "CNY", buy_cost: 0, bought_amount: 0, net_pnl: 0, net_return_pct: 0, oversold_shares: 0, remaining_shares: 0, trade_count: 0, count: 0 },
          HKD: { currency: "HKD", buy_cost: 0, bought_amount: 0, net_pnl: 0, net_return_pct: 0, oversold_shares: 0, remaining_shares: 0, trade_count: 0, count: 0 },
          USD: { currency: "USD", buy_cost: 0, bought_amount: 0, net_pnl: 0, net_return_pct: 0, oversold_shares: 0, remaining_shares: 0, trade_count: 0, count: 0 },
        };
        let totalOversold = 0;
        let totalRemaining = 0;
        for (const [gKey, g] of groups.entries()) {
          const bkt = byCurrency[g.currency] || byCurrency.CNY;
          bkt.buy_cost += g.totalBuyCost;
          bkt.trade_count += g.tradeCount;
          bkt.oversold_shares += g.oversold;
          bkt.remaining_shares += g.curShares;
          totalOversold += g.oversold;
          totalRemaining += g.curShares;
          let unreal = 0;
          if (g.curShares > DUST) {
            const usePx = (targetDedup && gKey === targetDedup && curPx > 0) ? curPx : g.avgCost;
            unreal = g.curShares * (usePx - g.avgCost);
          }
          bkt.net_pnl += (g.realizedPnl + unreal);
        }
        const activeCurrencies = [];
        for (const ccy of ["CNY", "HKD", "USD"]) {
          const b = byCurrency[ccy];
          b.buy_cost = Math.round(b.buy_cost * 100) / 100;
          b.bought_amount = b.buy_cost;
          b.net_pnl = Math.round(b.net_pnl * 100) / 100;
          b.oversold_shares = Math.round(b.oversold_shares * 1e6) / 1e6;
          b.remaining_shares = Math.round(b.remaining_shares * 1e6) / 1e6;
          b.count = b.trade_count;
          b.net_return_pct = b.buy_cost > 0 ? Math.round((b.net_pnl / b.buy_cost) * 10000) / 100 : 0;
          if (b.trade_count > 0) activeCurrencies.push(ccy);
        }
        const mixedCurrency = activeCurrencies.length > 1;
        const singleBkt = activeCurrencies.length === 1 ? byCurrency[activeCurrencies[0]] : null;
        const sumBuyCost = mixedCurrency ? null : (singleBkt ? singleBkt.buy_cost : 0);
        return {
          ok: true,
          trades: items,
          items,
          total: this.store.myTrades.length,
          summary: {
            currency: singleBkt ? singleBkt.currency : (mixedCurrency ? "MIXED" : "CNY"),
            mixed_currency: mixedCurrency,
            multi_currency: mixedCurrency,
            active_currencies: activeCurrencies,
            buy_cost: sumBuyCost,
            bought_amount: sumBuyCost,
            net_pnl: mixedCurrency ? null : (singleBkt ? singleBkt.net_pnl : 0),
            net_return_pct: mixedCurrency ? null : (singleBkt ? singleBkt.net_return_pct : 0),
            oversold_shares: Math.round(totalOversold * 1e6) / 1e6,
            remaining_shares: Math.round(totalRemaining * 1e6) / 1e6,
            count: items.length,
            by_currency: byCurrency,
            note: mixedCurrency ? "包含多币种成交，已按 CNY/HKD/USD 分币种独立汇总（禁止 1:1 混加）" : "",
          },
        };
      }
      if (secid === "__LIVE_SIM__") {
        const cfg = Object.assign({}, body, isPlainObject(body.config) ? body.config : {});
        if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.handleU1LiveSim === "function") {
          return await window.HaoziU1Engine.handleU1LiveSim(this, cfg, signal, { Quant, cnTimeStr, marketDateStr, toNumOr, toPosNum });
        }
        return { ok: false, status: "error", error: "组合模拟盘模块尚未就绪，请稍候重试" };
      }
      if (secid === "__AI_SIM__") {
        const cfg = Object.assign({}, body, isPlainObject(body.config) ? body.config : {});
        if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.handleU1HistReplay === "function") {
          return await window.HaoziU1Engine.handleU1HistReplay(this, cfg, signal, { Quant, cnTimeStr, marketDateStr, toNumOr, toPosNum });
        }
        return { ok: false, status: "error", error: "历史推演模块尚未就绪，请稍候重试" };
      }
      if (secid === "__QUALITY_POOL__") {
        const poolKey = `${body.range || "1y"}|${body.mode || this.store.settings.mode || "s1_vol_tgt"}|${body.deep !== false ? "deep" : "lite"}|${this.store.settings.data_source || "auto"}|${JSON.stringify(this.store.settings.params || {})}`;
        if (!this._poolPromises) this._poolPromises = new Map();
        if (!body.refresh) { this._hydrateProvenPool(); if (this._lastPoolPayload && this._lastPoolPayload._poolKey === poolKey && this._isPoolFreshToday(this._lastPoolPayload)) return this._lastPoolPayload; }
        if (!body.refresh && this._poolPromises.has(poolKey)) return await raceWithSignal(this._poolPromises.get(poolKey), signal);
        const myPoolSeq = (this._poolSeq = (this._poolSeq || 0) + 1);
        const runPool = (async () => {
          const poolList = await this._fetchDynamicCnPoolUniverse(null);
          const qMap = await this.data.getQuotes(poolList.map((x) => x.secid), this.store.settings.data_source, null, !!body.refresh).catch(() => ({}));
          const p = Object.assign(Quant.normalizeParams(this.store.settings.params || {}), { initial_capital: 1000000 }), _l1Qp = await this._ensureL1Bars(null, 1500);
          const rk = body.range || "1y";
          const items = new Array(poolList.length);
          let cursor = 0;
          const worker = async () => {
            while (cursor < poolList.length) {
              const idx = cursor++;
              const s = poolList[idx];
              if (parseSecid(s.secid).region !== "CN" || isIndexSecid(s.secid)) { items[idx] = null; continue; }
              const q = qMap[s.secid] || {};
              const hasQuote = q.price != null && Number.isFinite(Number(q.price)) && Number(q.price) > 0;
              const liveName = String(q.name || s.name || "").toUpperCase();
              if (liveName.includes("ST") || liveName.includes("退")) {
                items[idx] = null;
                continue;
              }
              let hasDeep = false, _wPool = null;
              let effPrice = hasQuote ? Number(q.price) : null;
              let effChg = q.change_pct != null && Number.isFinite(Number(q.change_pct)) ? Number(q.change_pct) : null;
              let avgAmtYi = (q.amount_yi != null && Number.isFinite(Number(q.amount_yi))) ? Number(q.amount_yi) : null;
              const chg = effChg != null ? effChg : 0;
              let score = 0, rawCausalScore = 0;
              let radarType = "offline", action = "OFFLINE";
              let winRate = null, totalRet = null, benchRet = 0, maxDD = null, tradeCnt = 0, profitFactor = 0, calmarVal = 0;
              let bestMode = "s1_vol_tgt";
              let selectionBasis = "区间综合最优（点详情看盲测）";
              let dkStatus = "观望", v7Status = "观望", v6Status = "观望";
              let dkAction = "WAIT", v7Action = "WAIT", v6Action = "WAIT";
              let buyResonance = 0, holdResonance = 0, resonanceCount = 0;
              let radarLabel = "K线不足/待更新";
              let stopRef = null, lowLiquidity = false;
              let atr14Pct = 0, bias20Pct = 0, er20Val = 0, daysSinceEntry = null, nearBuyDistPct = null;
              let timingTier = "FILTERED_OUT", timingLabel = "", closeLast = 0, rD14 = null, rS1 = null, rV3B = null;
              if (body.deep !== false) {
                try {
                  const kl = await this.data.getKline(s.secid, this.store.settings.data_source, !!body.refresh, null);
                  if (kl && kl.bars && kl.bars.length >= 160) {
                    const lastK = kl.bars[kl.bars.length - 1];
                    const prevK = kl.bars.length > 1 ? kl.bars[kl.bars.length - 2] : lastK;
                    if (effPrice == null && lastK && lastK.close > 0) {
                      effPrice = lastK.close;
                      if (effChg == null && prevK && prevK.close > 0) {
                        effChg = Math.round(((lastK.close / prevK.close) - 1) * 10000) / 100;
                      }
                    }
                    const tail20 = kl.bars.slice(-20);
                    const amtVals = tail20.map((b) => {
                      if (b.amount > 0) return b.amount / 1e8;
                      if (b.volume > 0 && b.close > 0) return (b.volume * 100 * b.close) / 1e8;
                      return 0;
                    }).filter((v) => v > 0);
                    if (amtVals.length > 0) {
                      avgAmtYi = Math.round((amtVals.reduce((a, b) => a + b, 0) / amtVals.length) * 100) / 100;
                    }
                    const minAmtReq = s.asset_type === "fund" ? 0.4 : 0.8;
                    if (avgAmtYi !== null && avgAmtYi < minAmtReq) lowLiquidity = true;
                    const _rawBars = hasQuote ? mergeLiveQuoteIntoBars(kl.bars, q, "CN") : kl.bars;
                    const _daysWin = Quant.RANGE_DAYS[rk] || 252;
                    const mergedBars = _rawBars.length > (_daysWin + 260) ? _rawBars.slice(-(_daysWin + 260)) : _rawBars;
                    const ind = Quant.computeIndicators(mergedBars, p, s.secid);
                    const lastI = mergedBars.length - 1;
                    closeLast = Number(ind.closes[lastI] || effPrice || 0);
                    const atrLast = Number(ind.atr14[lastI]);
                    atr14Pct = (closeLast > 0 && Number.isFinite(atrLast) && atrLast > 0) ? Math.round((atrLast / closeLast) * 10000) / 100 : 0;
                    if (s.asset_type !== "fund" && atr14Pct > 0 && atr14Pct < 1.5) { lowLiquidity = true; items[idx] = null; continue; }
                    if (s.asset_type === "fund" && atr14Pct > 0 && atr14Pct < 0.8) { lowLiquidity = true; items[idx] = null; continue; }
                    const ma20Last = Number(ind.ma20[lastI]);
                    const ma60Last = Number(ind.ma60[lastI]);
                    er20Val = Number.isFinite(ind.er20[lastI]) ? Number(ind.er20[lastI]) : 0;
                    bias20Pct = Number.isFinite(ind.bias20[lastI]) ? Math.round(Number(ind.bias20[lastI]) * 10000) / 100 : 0;
                    const btOpts = { includeSeries: false, region: "CN", code: s.secid, name: s.name, isIndex: false, hs300Bars: _l1Qp.hs300Bars || null, cybBars: _l1Qp.cybBars || null };
                    rD14 = Quant.runBacktest(ind, "d14a", p, rk, null, null, btOpts);
                    rS1 = Quant.runBacktest(ind, "s1_vol_tgt", p, rk, null, null, btOpts);
                    rV3B = Quant.runBacktest(ind, "v3_b", p, rk, null, null, btOpts);
                    const _isNear = (rObj) => { const lat = rObj && rObj.latest; if (!lat || lat.in_position || lat.action === "BUY" || lat.action === "HOLD") return false; const cks = (lat.buy && lat.buy.checks) || []; if (!cks.length) return false; return cks.filter((c) => c && c.ok).length >= Math.max(2, cks.length - 1); };
                    const _fmtSt = (rObj) => { const a = rObj.latest.action; if (a === "BUY") return "触发买入"; if (a === "HOLD") return "持仓中"; if (a === "SELL") return "触发卖出"; return _isNear(rObj) ? "临近买点" : "空仓观望"; };
                    const d14Action = rD14.latest.action;
                    dkAction = rS1.latest.action; v7Action = rV3B.latest.action; v6Action = d14Action;
                    dkStatus = _fmtSt(rS1); v7Status = _fmtSt(rV3B); v6Status = _fmtSt(rD14);
                    const buyCnt = (d14Action === "BUY" ? 1 : 0) + (dkAction === "BUY" ? 1 : 0) + (v7Action === "BUY" ? 1 : 0);
                    const holdCnt = (d14Action === "HOLD" ? 1 : 0) + (dkAction === "HOLD" ? 1 : 0) + (v7Action === "HOLD" ? 1 : 0);
                    const sellCnt = (d14Action === "SELL" ? 1 : 0) + (dkAction === "SELL" ? 1 : 0) + (v7Action === "SELL" ? 1 : 0);
                    buyResonance = buyCnt;
                    holdResonance = holdCnt;
                    resonanceCount = buyCnt;
                    // Measure days since entry for active HOLD signals
                    const entryDates = [rS1, rD14, rV3B]
                      .filter((r) => r && r.latest && r.latest.action === "HOLD" && r.latest.position && r.latest.position.entry_date)
                      .map((r) => String(r.latest.position.entry_date).slice(0, 10));
                    if (entryDates.length) {
                      let minDays = null;
                      for (const ed of entryDates) {
                        const ei = mergedBars.findIndex((b) => String(b.date || "").slice(0, 10) >= ed);
                        if (ei >= 0) {
                          const age = Math.max(0, lastI - ei);
                          if (minDays === null || age < minDays) minDays = age;
                        }
                      }
                      daysSinceEntry = minDays;
                    }
                    const modeMap = [
                      { key: "s1_vol_tgt", res: rS1, prio: 4 },
                      { key: "d14a", res: rD14, prio: 3 },
                      { key: "v3_b", res: rV3B, prio: 2 },
                    ];
                    const scoreOne = (m) => {
                      const r = Number(m.total_return_pct || 0), ann = Number(m.annual_return_pct ?? m.annualized_return_pct ?? r);
                      const dd = Math.abs(Number(m.max_drawdown_pct || 0)), w = Number(m.win_rate_pct ?? 45);
                      const tr = Number(m.trade_count || 0), exp = Number(m.exposure_pct || 0);
                      return (tr <= 0 && exp < 35) ? -500 : (r * 0.45 + (ann / Math.max(dd, 6.0)) * 18.0 + (w - 45.0) * 0.35);
                    };
                    modeMap.sort((a, b) => (scoreOne(b.res.metrics) - scoreOne(a.res.metrics)) || (b.prio - a.prio));
                    bestMode = modeMap[0].key;
                    const bestRes = modeMap[0].res;
                    selectionBasis = "区间综合最优（点详情看盲测）";
                    const avgCausal = (rD14.latest.causal_score + rS1.latest.causal_score + rV3B.latest.causal_score) / 3;
                    rawCausalScore = Math.round(avgCausal);
                    const _bm = bestRes.metrics || {};
                    const _bRet = Math.max(-40, Math.min(120, Number(_bm.total_return_pct || 0)));
                    const _bWin = Number.isFinite(Number(_bm.win_rate_pct)) ? Number(_bm.win_rate_pct) : 45;
                    const _bCal = Math.max(-3, Math.min(6, Number(_bm.calmar_ratio || _bm.calmar || 0)));
                    calmarVal = Number.isFinite(_bCal) ? Math.round(_bCal * 100) / 100 : 0;
                    profitFactor = Number(_bm.profit_factor || 0);
                    const _bDd = Math.min(60, Math.abs(Number(_bm.max_drawdown_pct || 0)));
                    const _bhRet = Number(_bm.benchmark_return_pct || 0);
                    benchRet = Number.isFinite(_bhRet) ? _bhRet : 0;
                    const _excessBh = Number.isFinite(_bhRet) ? +(_bRet - _bhRet).toFixed(2) : 0;
                    const _alphaAdj = _excessBh > 0 ? Math.min(18, _excessBh * 0.40) : (_excessBh < -8 ? -Math.min(28, Math.abs(_excessBh + 8) * 0.65) : 0);
                    const _isDefBank = s.asset_type !== "fund" && /(银行|农商行|城商行|保险|水电|电力|公用|公路|高速|铁建|中铁|中建|交建|电建|中冶|中国化学|中国核建|中国能建|中国中车|中国建筑|中国移动|中国电信|中国联通|煤炭|石油|石化|港口)/.test(`${s.name || ""} ${s.sector || ""}`);
                    if (_isDefBank) { lowLiquidity = true; items[idx] = null; continue; }
                    const preLv = (bestRes.latest && bestRes.latest.pre_levels) || {};
                    const brk20 = Number(preLv.breakout_20 || 0);
                    const _lastBarDt = mergedBars[mergedBars.length - 1] && mergedBars[mergedBars.length - 1].date;
                    if (_lastBarDt && (Date.now() - Date.parse(`${_lastBarDt}T15:00:00+08:00`)) > 6 * 86400000) { items[idx] = null; continue; }
                    const ma20_5d = mergedBars.length >= 26 ? (mergedBars.slice(-26, -6).reduce((a, b) => a + Number(b.close || 0), 0) / 20) : 0;
                    const uptrendOk = (ma60Last > 0 && closeLast >= ma60Last) && (ma20Last > 0 && closeLast >= ma20Last * 0.99) && (ma20_5d <= 0 || ma20Last >= ma20_5d * 0.995) && (er20Val >= 0.20);
                    nearBuyDistPct = (brk20 > closeLast && closeLast > 0) ? Math.round(((brk20 - closeLast) / closeLast) * 10000) / 100 : null;
                    const v20 = mergedBars.slice(-20).map((b) => Number(b.volume || 0)).filter((v) => v > 0);
                    const vLast = v20.length ? v20[v20.length - 1] : 0, v5 = v20.slice(-5), vMa5 = v5.length ? v5.reduce((a, b) => a + b, 0) / v5.length : vLast, vMa20 = v20.length ? v20.reduce((a, b) => a + b, 0) / v20.length : vLast;
                    const volCoilOk = uptrendOk && vMa20 > 0 && vLast <= vMa20 * 1.05 && vMa5 <= vMa20 * 1.05;
                    const isFreshBuy = buyCnt >= 1 && bias20Pct <= 8.0 && (effChg == null || effChg < 5.5);
                    const isNearBuy = buyCnt === 0 && holdCnt === 0 && sellCnt === 0 && nearBuyDistPct !== null && nearBuyDistPct >= 0.1 && nearBuyDistPct <= 2.5 && volCoilOk && bias20Pct <= 5.5 && (effChg == null || (effChg > -2.5 && effChg < 5.5));
                    if (isFreshBuy) {
                      action = "BUY"; radarType = "buy"; timingTier = "FRESH_BUY"; timingLabel = buyCnt >= 2 ? "多策略新鲜买点" : "今日新鲜买点";
                      if (buyCnt >= 2) radarLabel = "U1双核共振买点"; else if (dkAction === "BUY") radarLabel = "双核驭波买点"; else if (d14Action === "BUY") radarLabel = "磐石稳趋买点"; else radarLabel = "趋势买点";
                    } else if (isNearBuy) {
                      action = "WATCH"; radarType = "near_buy"; timingTier = "NEAR_BUY"; timingLabel = `临近买点 · 差${nearBuyDistPct.toFixed(1)}%`; radarLabel = "临近买点";
                    } else {
                      action = sellCnt >= 1 ? "SELL" : (holdCnt >= 1 ? "HOLD" : "WAIT");
                      radarType = sellCnt >= 1 ? "sell" : (holdCnt >= 1 ? "hold" : "watch");
                      timingTier = "FILTERED_OUT"; radarLabel = sellCnt >= 1 ? "离场预警" : "已过时或远离买点";
                    }
                    const timingBonus = timingTier === "FRESH_BUY" ? 12 : (timingTier === "NEAR_BUY" ? 6 : -15);
                    const _s1063 = 35 + _bRet * 0.40 + (_bWin - 45) * 0.35 + _bCal * 5 + _alphaAdj + buyResonance * 7.5 + timingBonus - Math.max(0, _bDd - 20) * 0.50;
                    score = Math.max(0, Math.min(100, Math.round(_s1063)));
                    winRate = bestRes.metrics.win_rate_pct;
                    totalRet = bestRes.metrics.total_return_pct;
                    maxDD = bestRes.metrics.max_drawdown_pct;
                    tradeCnt = bestRes.metrics.trade_count;
                    stopRef = bestRes.latest.stop_price || (bestRes.latest.pre_levels && bestRes.latest.pre_levels.stop_ref) || stopRef;
                    _wPool = bestRes.latest.weather || null;
                    hasDeep = true;
                  }
                } catch (err) { if (err && err.name === "AbortError") throw err; }
              }
              if (lowLiquidity) {
                items[idx] = null;
                continue;
              }
              const isOfflineItem = !hasQuote && !hasDeep;
              items[idx] = {
                offline: isOfflineItem,
                has_deep: hasDeep,
                secid: s.secid,
                code: s.code,
                name: s.name,
                region: "CN",
                market_label: s.market_label,
                type_label: s.type_label,
                asset_type: s.asset_type,
                sector: s.sector,
                close: effPrice,
                price: effPrice,
                change_pct: effChg,
                avg_amount_yi: avgAmtYi,
                atr_pct: atr14Pct,
                bias20_pct: bias20Pct,
                er20: Math.round(er20Val * 1000) / 1000,
                days_since_entry: daysSinceEntry,
                near_buy_dist_pct: nearBuyDistPct,
                timing_tier: timingTier,
                timing_label: timingLabel,
                rr_ratio: (closeLast > 0) ? Math.round((Math.max(closeLast * (atr14Pct || 2) / 100 * 3, closeLast * 0.12) / Math.max((stopRef > 0 && closeLast > stopRef) ? (closeLast - stopRef) : (closeLast * 0.05), closeLast * (atr14Pct || 2) / 100 * 0.5, 0.01)) * 100) / 100 : null,
                causal_score: rawCausalScore || score,
                composite_score: score,
                score,
                best_mode: bestMode,
                best_mode_label: Quant.MODE_LABELS[bestMode] || bestMode,
                selection_basis: typeof selectionBasis === "string" ? selectionBasis : "区间综合最优（点详情看盲测）",
                radar_type: radarType,
                radar_label: radarLabel,
                buy_resonance: buyResonance,
                hold_resonance: holdResonance,
                resonance_count: resonanceCount,
                dual_resonance: buyResonance >= 2 || resonanceCount >= 2,
                dual_buy: buyResonance >= 2,
                triple_buy: buyResonance >= 3,
                s1_buy: dkAction === "BUY",
                dk_buy: dkAction === "BUY",
                d14a_buy: v6Action === "BUY",
                v6_buy: v6Action === "BUY",
                v3b_buy: v7Action === "BUY",
                v7_buy: v7Action === "BUY", dk_return_pct: (hasDeep && rS1) ? Number((rS1.metrics || {}).total_return_pct || 0) : null, dk_win_pct: (hasDeep && rS1) ? Number((rS1.metrics || {}).win_rate_pct || 0) : null, v7_return_pct: (hasDeep && rV3B) ? Number((rV3B.metrics || {}).total_return_pct || 0) : null, v7_win_pct: (hasDeep && rV3B) ? Number((rV3B.metrics || {}).win_rate_pct || 0) : null, v6_return_pct: (hasDeep && rD14) ? Number((rD14.metrics || {}).total_return_pct || 0) : null, v6_win_pct: (hasDeep && rD14) ? Number((rD14.metrics || {}).win_rate_pct || 0) : null,
                action,
                win_rate_pct: winRate,
                total_return_pct: totalRet,
                profit_factor: profitFactor,
                calmar: calmarVal,
                benchmark_return_pct: +Number(benchRet || 0).toFixed(2),
                excess_vs_bh_pct: +(Number(totalRet || 0) - Number(benchRet || 0)).toFixed(2),
                beats_bh: Number(totalRet || 0) >= Number(benchRet || 0),
                weather_score: (_wPool && _wPool.score != null) ? _wPool.score : null,
                weather_alignment: (_wPool && _wPool.alignment) || "",
                caution_breakout: Boolean(_wPool && _wPool.alignment === "caution_breakout"),
                max_drawdown_pct: maxDD,
                trade_count: tradeCnt,
                dk_status: dkStatus,
                v7_status: v7Status,
                v6_status: v6Status,
                dk_action: dkAction,
                v7_action: v7Action,
                v6_action: v6Action,
                d14_action: v6Action,
                d14_status: v6Status,
                stop_ref: stopRef,
              };
            }
          };
          await Promise.all([worker(), worker(), worker(), worker()]);
          const liveItems = items.filter((x) => x && !x.offline && x.has_deep);
          if (liveItems.length === 0) {
            return {
              ok: false,
              degraded: true,
              kind: "quality_pool",
              status: "offline",
              error: "当前网络不可用，未能获取精选池实时行情与 K 线数据",
              counts: { total: 0, buy: 0, watch: 0, sell: 0 },
              top10: [],
              sector_strengths: [],
              items: [],
            };
          }
          const _timingRank = (x) => (x.timing_tier === "FRESH_BUY" ? 3 : (x.timing_tier === "NEAR_BUY" ? 2 : (x.timing_tier === "EARLY_HOLD" ? 1 : 0)));
          const provenItems = [], rejectedMap = new Map();
          for (const it of liveItems) {
            const ev = evaluateStrategyProven(it);
            it.strategy_proven = ev.passed; it.proven_badge = ev.proven_badge; it.proven_exclude_reason = ev.exclude_reason;
            if (ev.passed && _timingRank(it) > 0) {
              provenItems.push(it);
            } else {
              const rsn = !ev.passed ? ev.exclude_reason : (it.action === "SELL" ? "当前处于离场预警期，不建议新开仓" : "非新鲜买点或临近触发区，已自动过滤陈旧信号");
              if (it.secid) rejectedMap.set(it.secid, rsn);
              if (it.code) rejectedMap.set(it.code, rsn);
            }
          }
          const excludedUnprovenCnt = liveItems.length - provenItems.length;
          provenItems.sort((a, b) =>
            (_timingRank(b) - _timingRank(a))
            || (Number(b.buy_resonance || 0) - Number(a.buy_resonance || 0))
            || (Number(!!b.beats_bh) - Number(!!a.beats_bh))
            || ((b.score || 0) - (a.score || 0))
          );
          const freshAndNear = provenItems.filter((x) => x.timing_tier === "FRESH_BUY" || x.timing_tier === "NEAR_BUY");
          const top10 = (freshAndNear.length >= 3 ? freshAndNear : provenItems).slice(0, 10);
          if (this._poolSeq === myPoolSeq) {
            this._lastPoolItems = provenItems;
            this._lastPoolRejected = rejectedMap;
            this._persistProvenPool(provenItems, rejectedMap);
          }
          const secMap = new Map();
          for (const it of provenItems) {
            const cur = secMap.get(it.sector) || { sector: it.sector, count: 0, sumScore: 0 };
            cur.count++; cur.sumScore += it.causal_score;
            secMap.set(it.sector, cur);
          }
          const sectorStrengths = Array.from(secMap.values()).map((x) => ({
            sector: x.sector, count: x.count, avg_score: Math.round(x.sumScore / x.count),
          })).sort((a, b) => b.avg_score - a.avg_score);
          const _bjNow = new Date(Date.now() + 8 * 3600000), _bjWk = _bjNow.getUTCDay(), _bjM = _bjNow.getUTCHours() * 60 + _bjNow.getUTCMinutes();
          const _settledNow = (_bjWk === 0 || _bjWk === 6 || _bjM >= 905), _updNow = cnTimeStr(), _hhmm = (_updNow.match(/\d{2}:\d{2}/) || [""])[0];
          const _outPayload = {
            ok: true, kind: "quality_pool", status: "done", range_label: Quant.RANGE_LABELS[body.range || "1y"] || "近1年",
            limit: provenItems.length, scanned_total: poolList.length, offline_skipped: items.filter((x) => x && x.offline).length,
            updated_at: _updNow, scan_date: localDateStr(), scan_ts: Date.now(), post_close_settled: _settledNow, is_today: true, is_stale: false,
            freshness_label: (_bjWk >= 1 && _bjWk <= 5 && _bjM >= 905) ? `今日收盘已定稿 · ${_hhmm}` : `今日 ${_hhmm} 已更新`,
            counts: {
              total: provenItems.length,
              stocks: provenItems.filter((x) => x.asset_type !== "fund").length,
              etfs: provenItems.filter((x) => x.asset_type === "fund").length,
              buy: provenItems.filter((x) => x.timing_tier === "FRESH_BUY").length,
              buy_any: provenItems.filter((x) => x.timing_tier === "FRESH_BUY").length,
              near_buy: provenItems.filter((x) => x.timing_tier === "NEAR_BUY").length,
              early_hold: provenItems.filter((x) => x.timing_tier === "EARLY_HOLD").length,
              dual_buy: provenItems.filter((x) => x.dual_buy).length,
              triple_buy: provenItems.filter((x) => x.triple_buy).length,
              s1_buy: provenItems.filter((x) => x.s1_buy).length,
              d14a_buy: provenItems.filter((x) => x.d14a_buy).length,
              v3b_buy: provenItems.filter((x) => x.v3b_buy).length,
              watch: provenItems.filter((x) => x.timing_tier === "NEAR_BUY").length,
              sell: liveItems.filter((x) => x.radar_type === "sell").length,
              excluded_unproven: excludedUnprovenCnt,
            },
            top10,
            sector_strengths: sectorStrengths,
            items: provenItems,
          };
          _outPayload._poolKey = poolKey; this._lastPoolKey = poolKey; this._lastPoolPayload = _outPayload;
          return _outPayload;
        })();
        this._poolPromises.set(poolKey, runPool);
        const clearPoolPromise = () => {
          if (this._poolPromises && this._poolPromises.get(poolKey) === runPool) this._poolPromises.delete(poolKey);
        };
        runPool.then(clearPoolPromise, clearPoolPromise);
        return await raceWithSignal(runPool, signal);
      }
      if (secid === "__POOL_TRACKER__") { this._hydrateProvenPool();
        const cfg = isPlainObject(body.config) ? body.config : (isPlainObject(body) ? body : {});
        const act = cfg.action || "list";
        if (act === "delete" && cfg.snapshot_id) {
          this.store.poolSnapshots = this.store.poolSnapshots.filter((x) => x.snapshot_id !== cfg.snapshot_id);
          await this.store.savePoolSnapshots();
        } else if (act === "snapshot") {
          const srcPicks = (this._lastPoolItems && this._lastPoolItems.length ? this._lastPoolItems : BUILTIN_STOCKS.filter((x) => parseSecid(x.secid).region === "CN")).slice(0, 5);
          const snapDate = localDateStr();
          const qMap = await this.data.getQuotes(srcPicks.map((x) => x.secid), this.store.settings.data_source, signal).catch(() => ({}));
          const picks = [];
          for (const x of srcPicks) {
            const pNorm = parseSecid(x.secid);
            const q = qMap[pNorm.secid] || qMap[x.secid] || null;
            const entryPx = q && Number(q.price) > 0 ? Number(q.price) : (Number(x.price) > 0 ? Number(x.price) : null);
            if (entryPx && entryPx > 0) {
              const px3 = roundAdaptivePrice(entryPx, 1000);
              picks.push({
                secid: pNorm.secid,
                code: pNorm.code,
                name: (q && q.name) || x.name || pNorm.code,
                base_price: px3,
                pick_price: px3,
                entry_price: px3,
                action: x.action || "BUY",
                score: Number.isFinite(Number(x.score)) ? Number(x.score) : 0,
              });
            }
          }
          if (picks.length > 0) {
            const snap = {
              snapshot_id: "snap_" + snapDate.replace(/-/g, "") + "_" + Date.now().toString(36),
              snapshot_date: snapDate,
              date: snapDate,
              created_at: new Date().toISOString(),
              is_backfill: false,
              picks,
            };
            this.store.poolSnapshots.unshift(snap);
            if (this.store.poolSnapshots.length > 60) this.store.poolSnapshots.length = 60;
            await this.store.savePoolSnapshots();
          }
        } else if (act === "backfill") {
          const srcPicks = (this._lastPoolItems && this._lastPoolItems.length ? this._lastPoolItems : BUILTIN_STOCKS.filter((x) => parseSecid(x.secid).region === "CN")).slice(0, 5);
          const rawDaysIn = cfg.lookback_days !== undefined ? cfg.lookback_days : (cfg.days !== undefined ? cfg.days : (body.lookback_days !== undefined ? body.lookback_days : body.days));
          const rawDays = Number(rawDaysIn);
          const lookbackDays = Number.isFinite(rawDays) ? Math.max(1, Math.min(365, Math.round(rawDays))) : 30;
          const todayMs = Date.parse(localDateStr() + "T00:00:00Z");
          const targetDateStr = new Date(todayMs - lookbackDays * 86400000).toISOString().slice(0, 10);
          let matchedSnapDate = targetDateStr;
          const picks = [];
          for (const x of srcPicks) {
            try {
              const kl = await this.data.getKline(x.secid, this.store.settings.data_source, false, signal);
              if (kl && Array.isArray(kl.bars) && kl.bars.length > 0) {
                let targetBar = null;
                for (let bi = kl.bars.length - 1; bi >= 0; bi--) {
                  if (kl.bars[bi].date <= targetDateStr) {
                    targetBar = kl.bars[bi];
                    break;
                  }
                }
                if (!targetBar) targetBar = kl.bars[0];
                const histPx = toPosNum(targetBar && targetBar.close, 0);
                if (histPx > 0) {
                  if (targetBar.date && targetBar.date <= targetDateStr) matchedSnapDate = targetBar.date;
                  picks.push({
                    secid: x.secid,
                    name: x.name,
                    code: x.code,
                    base_price: histPx,
                    pick_price: histPx,
                    return_pct: 0,
                  });
                }
              }
            } catch (err) {
              if (err && err.name === "AbortError") throw err;
            }
          }
          if (!picks.length) {
            return {
              ok: false,
              error: "未能获取有效历史前复权日K基准价，已拒绝保存空白快照",
              summary: { total_snapshots: this.store.poolSnapshots.length, total_picks: 0, overall_avg_return_pct: 0, overall_win_rate_pct: 0 },
              snapshots: this.store.poolSnapshots,
              backfill: { running: false, stage: "error", done: 0, total: 0, last_error: "未能获取有效历史基准价" },
            };
          }
          this._snapSeq = (this._snapSeq || 0) + 1;
          const snapMs = Date.parse(matchedSnapDate + "T00:00:00Z");
          const dynHoldDays = Number.isFinite(snapMs) ? Math.max(0, Math.floor((todayMs - snapMs) / 86400000)) : lookbackDays;
          const snap = {
            snapshot_id: `snap_${Date.now()}_${this._snapSeq}_${Math.random().toString(36).slice(2, 6)}`,
            snapshot_date: matchedSnapDate,
            source: "当前名单历史走势（非历史选股回测）",
            source_type: "current_list_price_trace",
            lookahead_warning: true,
            is_true_backtest: false,
            pick_count: picks.length,
            hold_days: dynHoldDays,
            lookback_days: lookbackDays,
            avg_return_pct: 0,
            win_rate_pct: 0,
            best_pick: "--",
            picks,
          };
          this.store.poolSnapshots.unshift(snap);
          if (this.store.poolSnapshots.length > 50) this.store.poolSnapshots.length = 50;
          await this.store.savePoolSnapshots();
        }
        const snaps = (this.store.poolSnapshots || []).filter((sn) => sn && typeof sn === "object");
        const allSecids = [];
        for (const sn of snaps) {
          if (Array.isArray(sn.picks)) {
            for (const pk of sn.picks) {
              if (pk && typeof pk === "object" && pk.secid) allSecids.push(pk.secid);
            }
          }
        }
        const liveQ = allSecids.length
          ? await this.data.getQuotes(allSecids, this.store.settings.data_source, signal).catch(() => ({}))
          : {};
        let totalPicks = 0, overallRetSum = 0, overallWins = 0, overallScored = 0, lookaheadExcluded = 0;
        const enrichedSnaps = snaps.map((sn) => {
          const isLookaheadSnap = Boolean(sn.lookahead_warning || sn.is_true_backtest === false || sn.source_type === "current_list_price_trace");
          if (isLookaheadSnap) lookaheadExcluded++;
          const rawPicks = (Array.isArray(sn.picks) ? sn.picks : []).filter((pk) => pk && typeof pk === "object" && pk.secid);
          let retSum = 0, winCnt = 0, scoredCnt = 0;
          let bestPick = "--";
          let bestRet = -Infinity;
          const todayMs = Date.parse(localDateStr() + "T00:00:00Z");
          const picks = rawPicks.map((pk) => {
            const normSid = parseSecid(pk.secid).secid;
            const q = liveQ[normSid] || liveQ[pk.secid];
            const basePx = toPosNum(pk.base_price !== undefined ? pk.base_price : (pk.pick_price !== undefined ? pk.pick_price : pk.entry_price), 0);
            const curPx = toPosNum(q && q.price, 0);
            const priceStale = !(basePx > 0 && curPx > 0);
            let retPct = priceStale ? null : Math.round(((curPx / basePx) - 1) * 10000) / 100;
            if (basePx > 0 && curPx > 0) {
              scoredCnt++;
              retSum += retPct;
              if (retPct > 0) winCnt++;
              if (!isLookaheadSnap) {
                overallScored++;
                overallRetSum += retPct;
                if (retPct > 0) overallWins++;
              }
              if (retPct > bestRet) {
                bestRet = retPct;
                bestPick = pk.name || pk.code || bestPick;
              }
            }
            return Object.assign({}, pk, {
              base_price: basePx,
              pick_price: basePx,
              current_price: curPx || pk.current_price || basePx,
              return_pct: retPct,
              since_pick_pct: retPct,
              price_stale: priceStale,
            });
          });
          totalPicks += picks.length;
          const normSnapDate = Quant.normDateStr(sn.snapshot_date || sn.date);
          let safeHoldDays = 0;
          if (normSnapDate) {
            const snapMs = Date.parse(normSnapDate + "T00:00:00Z");
            if (Number.isFinite(snapMs) && Number.isFinite(todayMs)) {
              safeHoldDays = Math.max(0, Math.floor((todayMs - snapMs) / 86400000));
            }
          } else {
            const rawSnapDays = Number(sn.hold_days);
            safeHoldDays = Number.isFinite(rawSnapDays) ? Math.max(0, Math.min(3650, Math.round(rawSnapDays))) : 0;
          }
          return Object.assign({}, sn, {
            hold_days: safeHoldDays,
            pick_count: picks.length,
            avg_return_pct: scoredCnt > 0 ? Math.round((retSum / scoredCnt) * 100) / 100 : 0,
            win_rate_pct: scoredCnt > 0 ? Math.round((winCnt / scoredCnt) * 1000) / 10 : 0,
            best_pick: bestPick,
            picks,
          });
        });
        return {
          ok: true,
          summary: {
            total_snapshots: enrichedSnaps.length,
            total_picks: totalPicks,
            overall_avg_return_pct: overallScored > 0 ? Math.round((overallRetSum / overallScored) * 100) / 100 : 0,
            overall_win_rate_pct: overallScored > 0 ? Math.round((overallWins / overallScored) * 1000) / 10 : 0,
          },
          snapshots: enrichedSnaps,
          backfill: { running: false, stage: "idle", done: enrichedSnaps.length, total: enrichedSnaps.length, last_error: "" },
        };
      }
      if (secid === "__DAILY_BRIEF__" || secid === "__DAILY_REVIEW__") {
        const wl = this.store.watchlist;
        const qMap = await this.data.getQuotes(wl.map((x) => x.secid), this.store.settings.data_source, signal, true).catch((e) => { if (e && e.name === "AbortError") throw e; return {}; });
        const p = Quant.normalizeParams(this.store.settings.params || {});
        const bMode = resolveExecMode(this.store.settings.mode);
        const bModeLabel = Quant.MODE_LABELS[bMode] || "双核驭波";
        const buyAlerts = [], sellAlerts = [], nearStop = [], myHoldings = [];
        const lines = [];
        for (const w of wl) {
          const q = qMap[w.secid];
          if (!q) { lines.push(`- ${escMd(w.name)}(${escMd(w.code)}): 暂无最新报价`); continue; }
          const chgVal = toNumOr(q.change_pct, 0);
          const meta = inferMeta(w.secid, w.name);
          const isIdx = isIndexSecid(meta.secid, meta);
          let sigLabel = "观望", stopRef = null, rsrs = null;
          try {
            const kl = await this.data.getKline(w.secid, this.store.settings.data_source, false, signal);
            if (kl && kl.bars && kl.bars.length >= 40) {
              const mergedBars = mergeLiveQuoteIntoBars(kl.bars, q, meta.region);
              const ind = Quant.computeIndicators(mergedBars, p, meta.secid);
              const _l1Sim = (!isIdx && meta.region === "CN") ? await this._ensureL1Bars(signal, 1200) : {};
              const bt = Quant.runBacktest(ind, bMode, p, "1y", null, null, { includeSeries: false, region: meta.region, code: meta.secid, name: meta.name, isIndex: isIdx, hs300Bars: _l1Sim.hs300Bars || null, cybBars: _l1Sim.cybBars || null });
              sigLabel = bt.latest.action_label;
              stopRef = bt.latest.stop_price || (bt.latest.pre_levels && bt.latest.pre_levels.stop_ref) || null;
              rsrs = bt.latest.rsrs;
              const entry = { secid: w.secid, code: w.code, name: w.name, price: q.price, change_pct: chgVal, rsrs, stop_price: stopRef, action_label: sigLabel };
              if (bt.latest.action === "BUY") buyAlerts.push(entry);
              else if (bt.latest.action === "SELL") sellAlerts.push(entry);
              if (bt.latest.in_position && stopRef !== null && Number.isFinite(Number(stopRef)) && Number(stopRef) > 0 && q.price > 0 && ((q.price - Number(stopRef)) / q.price) <= 0.03) nearStop.push(entry);
            }
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
            const entry = { secid: w.secid, code: w.code, name: w.name, price: q.price, change_pct: chgVal };
            if (chgVal >= 3) buyAlerts.push(entry);
            else if (chgVal <= -3) sellAlerts.push(entry);
          }
          const sign = chgVal >= 0 ? "+" : "";
          const stopTxt = (stopRef !== null && Number.isFinite(Number(stopRef)) && Number(stopRef) > 0) ? ` · 止损参考 ${fmtAdaptivePrice(stopRef)}` : "";
          lines.push(`- **${escMd(w.name)}(${escMd(w.code)})**: ${q.price} (${sign}${chgVal.toFixed(2)}%) · ${escMd(sigLabel)}${stopTxt}`);
        }
        const mdSections = [`**日期**: ${localDateStr()} · **策略**: ${bModeLabel} · 全仓单票`];
        const DUST_H = 1e-8;
        const trSorted = (this.store.myTrades || []).slice().sort((a, b) => {
          const da = String(a.date || ""), db = String(b.date || "");
          if (da !== db) return da < db ? -1 : 1;
          return (a.side === "BUY" ? 0 : 1) - (b.side === "BUY" ? 0 : 1);
        });
        const hMap = new Map();
        for (const t of trSorted) {
          if (!t || !t.secid) continue;
          const pT = parseSecid(t.secid);
          const gKey = watchlistDedupKey(pT.secid);
          let g = hMap.get(gKey);
          if (!g) {
            g = { secid: pT.secid, code: pT.code, name: t.name || inferMeta(pT.secid).name, shares: 0, avgCost: 0 };
            hMap.set(gKey, g);
          }
          if (t.name) g.name = t.name;
          if (t.side === "BUY") {
            const newSh = g.shares + t.shares;
            g.avgCost = newSh > DUST_H ? ((g.shares * g.avgCost + t.price * t.shares) / newSh) : t.price;
            g.shares = newSh;
          } else {
            g.shares = Math.max(0, g.shares - t.shares);
            if (g.shares < DUST_H) { g.shares = 0; g.avgCost = 0; }
          }
        }
        const activeTradeHoldings = Array.from(hMap.values()).filter((g) => g.shares > DUST_H && g.avgCost > 0);
        if (activeTradeHoldings.length) {
          const missIds = activeTradeHoldings.map((g) => g.secid).filter((sid) => !qMap[sid]);
          const extraQ = missIds.length ? await this.data.getQuotes(missIds, this.store.settings.data_source, signal).catch(() => ({})) : {};
          const holdLines = [];
          for (const g of activeTradeHoldings) {
            const qh = qMap[g.secid] || extraQ[g.secid];
            const curPx = toPosNum(qh && qh.price, g.avgCost);
            const avgCostR = Math.round(g.avgCost * 10000) / 10000;
            const unrealPct = avgCostR > 0 ? Math.round(((curPx / avgCostR) - 1) * 10000) / 100 : 0;
            myHoldings.push({
              secid: g.secid,
              code: g.code,
              name: g.name,
              shares: Math.round(g.shares * 1e6) / 1e6,
              entry_price: avgCostR,
              avg_cost: avgCostR,
              current_price: curPx,
              last_price: curPx,
              unrealized_pct: unrealPct,
              source: "my_trades",
            });
            holdLines.push(`- **${escMd(g.name)}**: 成本 ${avgCostR} · 现价 ${curPx} · 浮盈 ${unrealPct >= 0 ? "+" : ""}${unrealPct.toFixed(2)}%`);
          }
          mdSections.push(`**我的持仓 (${myHoldings.length})**:\n${holdLines.join("\n")}`);
        } else if (this.store.liveSim.holding) {
          const h = this.store.liveSim.holding;
          let curPx = (qMap[h.secid] && qMap[h.secid].price) || null;
          if (!curPx) {
            const hq = await this.data.getQuotes([h.secid], this.store.settings.data_source, signal).catch(() => ({}));
            curPx = (hq[h.secid] && hq[h.secid].price) || h.entry_price;
          }
          const unrealPct = h.entry_price > 0 ? Math.round(((curPx / h.entry_price) - 1) * 10000) / 100 : 0;
          const enrichedH = Object.assign({}, h, { avg_cost: h.entry_price, current_price: curPx, last_price: curPx, unrealized_pct: unrealPct, source: "live_sim" });
          myHoldings.push(enrichedH);
          mdSections.push(`**模拟盘持仓**:\n- **${escMd(h.name)}**: 成本 ${h.entry_price} · 现价 ${curPx} · 浮盈 ${unrealPct >= 0 ? "+" : ""}${unrealPct.toFixed(2)}%`);
        }
        if (buyAlerts.length) {
          mdSections.push(`**买入信号 (${buyAlerts.length})**:\n` + buyAlerts.map((x) => `- ${escMd(x.name)}(${escMd(x.code)}) 现价 ${x.price}`).join("\n"));
        }
        if (sellAlerts.length) {
          mdSections.push(`**离场预警 (${sellAlerts.length})**:\n` + sellAlerts.map((x) => `- ${escMd(x.name)}(${escMd(x.code)}) 现价 ${x.price}`).join("\n"));
        }
        if (nearStop.length) {
          mdSections.push(`**临近止损 (${nearStop.length})**:\n` + nearStop.map((x) => `- ${escMd(x.name)}(${escMd(x.code)}) 止损参考 ${fmtAdaptivePrice(x.stop_price)}`).join("\n"));
        }
        mdSections.push(`**自选概览**:\n${lines.join("\n")}`);
        const md = mdSections.join("\n\n");
        let wechatPush = { ok: false, skipped: true, message: "未请求推送" };
        if (body.push_wechat) {
          wechatPush = await this.sendWechatPush("浩子搞钱助手 · 每日复盘简报", md, { bypassQuiet: true, bypassEnabled: true, signal });
        }
        return {
          ok: true,
          mode: bMode,
          mode_label: bModeLabel,
          date: localDateStr(),
          generated_at: cnTimeStr(),
          scanned_count: Object.keys(qMap).length,
          total_watchlist: wl.length,
          my_holdings: myHoldings,
          buy_alerts: buyAlerts,
          sell_alerts: sellAlerts,
          near_stop: nearStop,
          markdown: md,
          wechat_push: wechatPush,
          pushed: !!wechatPush.ok,
        };
      }
      if (secid === "__STRESS_TEST__") {
        const target = body.target_secid || (this.store.watchlist[0] && this.store.watchlist[0].secid) || "1.688017";
        const meta = inferMeta(target);
        const isIdx = isIndexSecid(meta.secid, meta);
        const kl = await this.data.getKline(target, this.store.settings.data_source, false, signal);
        if (!kl || !Array.isArray(kl.bars) || kl.bars.length < 60) {
          return { ok: false, error: `历史K线不足 60 根（当前 ${kl && Array.isArray(kl.bars) ? kl.bars.length : 0} 根），无法执行压力测试` };
        }
        const p = Quant.normalizeParams(Object.assign({}, this.store.settings.params, isPlainObject(body.params) ? body.params : {}));
        const normRes = body.resolved_mode ? Quant.normalizeMode(body.resolved_mode) : null;
        const normReq = body.mode ? Quant.normalizeMode(body.mode) : null;
        const mode = (normRes && normRes !== "auto_best")
          ? normRes
          : ((normReq && normReq !== "auto_best") ? normReq : resolveExecMode(this.store.settings.mode));
        const rk = body.range || "1y";
        const cStart = body.start || body.custom_start || null;
        const cEnd = body.end || body.custom_end || null;
        const ind = await _v970QuantWorker.call("computeIndicators", { bars: kl.bars, params: p, code: meta.secid });
        const cleanBars = ind.bars || [];
        if (cleanBars.length < 60) {
          return { ok: false, error: `有效清洗后K线不足 60 根（当前 ${cleanBars.length} 根），无法执行压力测试` };
        }
        const _l1St = (!isIdx && meta.region === "CN") ? await this._ensureL1Bars(signal, 1200) : {};
        const btMeta = { includeSeries: false, region: meta.region, code: meta.secid, name: meta.name, isIndex: isIdx, hs300Bars: _l1St.hs300Bars || null, cybBars: _l1St.cybBars || null };
        const fRows = [];
        for (const addBps of [0, 5, 15, 25]) {
          const r = await _v970QuantWorker.call("runBacktest", {
            ind,
            mode,
            params: Object.assign({}, p, { cost_bps: p.cost_bps + addBps, _allowHighCostBps: true }),
            rangeKey: rk,
            customStart: cStart,
            customEnd: cEnd,
            extraOpts: btMeta,
          });
          fRows.push({
            slip_bps: addBps,
            total_return_pct: r.metrics.total_return_pct,
            sharpe_ratio: r.metrics.sharpe_ratio,
            profit_factor: r.metrics.profit_factor,
            max_drawdown_pct: r.metrics.max_drawdown_pct,
            trade_count: r.metrics.trade_count,
          });
        }
        const r0 = fRows[0].total_return_pct;
        const r25 = fRows[3].total_return_pct;
        const baseTrades = fRows[0].trade_count || 0;
        const frictionPassed = baseTrades > 0 && r25 > 0 && (r0 <= 0 || (r25 / r0) >= 0.55);
        const frictionVerdict = baseTrades === 0
          ? "无有效成交（样本不足）"
          : (frictionPassed ? "通过（多扣 0.25% 成交差价仍能稳健盈利）" : "偏脆弱（成交价差扩大后收益明显缩水，建议减少频繁交易）");
        const _stSlice = Quant.sliceRangeIndices ? Quant.sliceRangeIndices(cleanBars, rk, cStart, cEnd) : { startIdx: 0, endIdx: cleanBars.length - 1 };
        const sRows = [];
        for (const cfg of [
          { label: "参数收紧 (-15%)", mult: 0.85 },
          { label: "当前基准参数", mult: 1.0 },
          { label: "参数放宽 (+15%)", mult: 1.15 },
        ]) {
          let runInd = ind, runP = p, runMeta = btMeta;
          if (cfg.mult !== 1.0) {
            const patch = {};
            if (mode === "d14a") {
              patch.d14a_atr_mult = Math.round((p.d14a_atr_mult || 2.4) * cfg.mult * 1000) / 1000;
              patch.d14a_er_min = Math.round((p.d14a_er_min || 0.15) * cfg.mult * 1000) / 1000;
              runP = Quant.normalizeParams(Object.assign({}, p, patch));
            } else if (mode === "s1_vol_tgt" || mode === "s1_pure" || mode === "dk_swing") {
              const _sp = Math.max(20, _stSlice.endIdx - _stSlice.startIdx);
              const _shf = Math.round((cfg.mult - 1.0) * Math.max(8, Math.round(_sp * 0.2)));
              const _nStart = Math.max(0, Math.min(_stSlice.endIdx - 10, _stSlice.startIdx + _shf));
              patch.cost_bps = Math.max(0, Math.round((p.cost_bps || 3) * (2 - cfg.mult) * 100) / 100);
              runP = Quant.normalizeParams(Object.assign({}, p, patch));
              runMeta = Object.assign({}, btMeta, { forceStartIdx: _nStart, forceEndIdx: _stSlice.endIdx });
            } else if (mode === "v3_b") {
              const w120 = Math.max(40, Math.round(120 * cfg.mult)), nB = cleanBars.length, maArr = new Array(nB).fill(NaN);
              let sumC = 0;
              for (let bi = 0; bi < nB; bi++) { sumC += Number(cleanBars[bi].close || 0); if (bi >= w120) sumC -= Number(cleanBars[bi - w120].close || 0); if (bi >= w120 - 1) maArr[bi] = sumC / w120; }
              runInd = Object.assign({}, ind, { ma120: maArr, atr14: (Array.isArray(ind.atr14) || ArrayBuffer.isView(ind.atr14)) ? ind.atr14.map((v) => Number.isFinite(v) ? v * cfg.mult : v) : ind.atr14 });
            } else {
              patch.atr_mult = Math.round(p.atr_mult * cfg.mult * 1000) / 1000;
              patch.v5_rsrs_floor = Math.round(p.v5_rsrs_floor * cfg.mult * 1000) / 1000;
              patch.v5_rsrs_cap = Math.round(p.v5_rsrs_cap * cfg.mult * 1000) / 1000;
              patch.v5_k_atr_floor = Math.round(p.v5_k_atr_floor * cfg.mult * 1000) / 1000;
              patch.v5_k_atr_cap = Math.round(p.v5_k_atr_cap * cfg.mult * 1000) / 1000;
              runP = Quant.normalizeParams(Object.assign({}, p, patch));
              runInd = await _v970QuantWorker.call("computeIndicators", { bars: cleanBars, params: runP, code: meta.secid });
            }
          }
          const r = await _v970QuantWorker.call("runBacktest", {
            ind: runInd,
            mode,
            params: runP,
            rangeKey: rk,
            customStart: cStart,
            customEnd: cEnd,
            extraOpts: runMeta,
          });
          sRows.push({
            label: cfg.label,
            mult: cfg.mult,
            total_return_pct: r.metrics.total_return_pct,
            sharpe_ratio: r.metrics.sharpe_ratio,
            max_drawdown_pct: r.metrics.max_drawdown_pct,
            trade_count: r.metrics.trade_count,
          });
        }
        const rets = sRows.map((x) => x.total_return_pct);
        const absSpread = Math.round((Math.max(...rets) - Math.min(...rets)) * 100) / 100;
        const baseAbs = Math.max(10.0, Math.abs(sRows[1].total_return_pct || 0));
        const relRatio = absSpread / baseAbs;
        const relSpread = Math.round(relRatio * 10000) / 100;
        const allSensZero = sRows.every((x) => (x.trade_count || 0) === 0);
        const sensGrade = allSensZero
          ? "无有效成交（样本不足）"
          : (relRatio <= 0.35 ? "稳健" : (relRatio <= 0.75 ? "中等" : "偏敏感"));
        const slice = Quant.sliceRangeIndices ? Quant.sliceRangeIndices(cleanBars, rk, cStart, cEnd) : { startIdx: 0, endIdx: cleanBars.length - 1 };
        const sIdx = Math.max(0, slice.startIdx);
        const eIdx = Math.max(sIdx, slice.endIdx);
        const spanLen = eIdx - sIdx + 1;
        let cutDate = "";
        let truncPass = null;
        let signalsChecked = 0;
        let matchRatePct = null;
        let truncVerdict = "回测区间不足 15 个交易日，已跳过截断检验";
        if (spanLen >= 15) {
          const cutIdx = Math.min(eIdx - 1, Math.max(sIdx + 10, sIdx + Math.floor(spanLen * 0.7)));
          cutDate = cleanBars[cutIdx] ? cleanBars[cutIdx].date : "";
          const rangeStartDate = cleanBars[sIdx] ? cleanBars[sIdx].date : cleanBars[0].date;
          const truncInd = await _v970QuantWorker.call("computeIndicators", { bars: cleanBars.slice(0, cutIdx + 1), params: p, code: meta.secid });
          const truncRes = await _v970QuantWorker.call("runBacktest", { ind: truncInd, mode, params: p, rangeKey: "custom", customStart: rangeStartDate, customEnd: cutDate, extraOpts: btMeta });
          const fullCutRes = await _v970QuantWorker.call("runBacktest", { ind, mode, params: p, rangeKey: "custom", customStart: rangeStartDate, customEnd: cutDate, extraOpts: btMeta });
          const sigSetOf = (res) => {
            const out = new Set();
            for (const t of (res.trades || [])) {
              if (t.entry_date) out.add(`B:${t.entry_date}`);
              if (!t.forced && t.exit_date) out.add(`S:${t.exit_date}`);
            }
            return out;
          };
          const setA = sigSetOf(truncRes);
          const setB = sigSetOf(fullCutRes);
          const unionSet = new Set([...setA, ...setB]);
          let interCnt = 0;
          for (const x of setA) { if (setB.has(x)) interCnt++; }
          signalsChecked = unionSet.size;
          const truncDiff = Math.round(Math.abs((truncRes.metrics.total_return_pct || 0) - (fullCutRes.metrics.total_return_pct || 0)) * 100) / 100;
          truncVerdict = "检验区间内暂无交易（样本不足），暂无法判定";
          if (signalsChecked > 0) {
            matchRatePct = Math.round((interCnt / signalsChecked) * 1000) / 10;
            truncPass = matchRatePct >= 99.9 && truncDiff <= 2.0;
            truncVerdict = truncPass
              ? `历史买卖信号前后 100% 一致（收益偏差 ${truncDiff.toFixed(2)}%），绝无“事后诸葛亮”`
              : `历史买卖信号存在差异（一致率 ${matchRatePct.toFixed(1)}%，收益偏差 ${truncDiff.toFixed(2)}%），建议谨慎参考`;
          }
        }
        return {
          ok: true,
          kind: "stress_test",
          secid: target,
          name: meta.name,
          mode,
          mode_label: Quant.MODE_LABELS[mode] || mode,
          range: rk,
          friction: {
            passed: frictionPassed,
            verdict: frictionVerdict,
            rows: fRows,
          },
          sensitivity: {
            grade: sensGrade,
            spread_pct: absSpread,
            relative_spread_pct: relSpread,
            rows: sRows,
          },
          truncation: {
            cut_date: cutDate,
            signals_checked: signalsChecked,
            match_rate_pct: matchRatePct,
            passed: truncPass,
            verdict: truncVerdict,
          },
        };
      }
      return { ok: true, secid };
    }
    // =========================================================================
    // Built-in Zero-Config Local R6 Bull-Stock Radar Scanner (iOS Direct Mode)
    // =========================================================================
    static get RADAR_CORE_ASHARE_POOL() {
      return [
        { secid: "1.688017", code: "688017", name: "绿的谐波" },
        { secid: "0.300502", code: "300502", name: "新易盛" },
        { secid: "0.300308", code: "300308", name: "中际旭创" },
        { secid: "0.300394", code: "300394", name: "天孚通信" },
        { secid: "1.601138", code: "601138", name: "工业富联" },
        { secid: "0.002463", code: "002463", name: "沪电股份" },
        { secid: "1.688981", code: "688981", name: "中芯国际" },
        { secid: "1.688041", code: "688041", name: "海光信息" },
        { secid: "1.688256", code: "688256", name: "寒武纪-U" },
        { secid: "0.002371", code: "002371", name: "北方华创" },
        { secid: "1.688012", code: "688012", name: "中微公司" },
        { secid: "0.002475", code: "002475", name: "立讯精密" },
        { secid: "0.300750", code: "300750", name: "宁德时代" },
        { secid: "0.002594", code: "002594", name: "比亚迪" },
        { secid: "1.600519", code: "600519", name: "贵州茅台" },
        { secid: "0.000858", code: "000858", name: "五粮液" },
        { secid: "0.000333", code: "000333", name: "美的集团" },
        { secid: "0.300308", code: "300308", name: "中际旭创" },
        { secid: "0.300502", code: "300502", name: "新易盛" },
        { secid: "1.600030", code: "600030", name: "中信证券" },
        { secid: "0.300059", code: "300059", name: "东方财富" },
        { secid: "1.601899", code: "601899", name: "紫金矿业" },
        { secid: "1.600900", code: "600900", name: "长江电力" },
        { secid: "1.600276", code: "600276", name: "恒瑞医药" },
        { secid: "0.300760", code: "300760", name: "迈瑞医疗" },
        { secid: "1.603259", code: "603259", name: "药明康德" },
        { secid: "0.002050", code: "002050", name: "三花智控" },
        { secid: "1.601689", code: "601689", name: "拓普集团" },
        { secid: "0.300124", code: "300124", name: "汇川技术" },
        { secid: "1.603501", code: "603501", name: "韦尔股份" },
        { secid: "1.603986", code: "603986", name: "兆易创新" },
        { secid: "0.000977", code: "000977", name: "浪潮信息" },
        { secid: "1.603019", code: "603019", name: "中科曙光" },
        { secid: "0.002230", code: "002230", name: "科大讯飞" },
        { secid: "0.000063", code: "000063", name: "中兴通讯" },
        { secid: "0.300476", code: "300476", name: "胜宏科技" },
        { secid: "0.300274", code: "300274", name: "阳光电源" },
        { secid: "1.601127", code: "601127", name: "赛力斯" },
        { secid: "0.002384", code: "002384", name: "东山精密" },
        { secid: "0.002916", code: "002916", name: "深南电路" },
        { secid: "1.600418", code: "600418", name: "江淮汽车" },
        { secid: "1.688111", code: "688111", name: "金山办公" },
        { secid: "1.600893", code: "600893", name: "航发动力" },
        { secid: "0.000725", code: "000725", name: "京东方A" },
        { secid: "1.600089", code: "600089", name: "特变电工" },
      ];
    }
    _isCnMarketClosedNow(d) {
      const dt = d instanceof Date ? d : new Date();
      const cn = new Date(dt.getTime() + 8 * 3600 * 1000);
      const day = cn.getUTCDay(); // 0 Sun, 6 Sat
      if (day === 0 || day === 6) return true;
      const dStr = cn.toISOString().slice(0, 10);
      if (typeof CN_HOLIDAYS !== "undefined" && CN_HOLIDAYS.has(dStr)) return true;
      const hm = cn.getUTCHours() * 100 + cn.getUTCMinutes();
      return hm < 915 || hm >= 1505;
    }
    async _fetchRadarDailyBars(secid, limit = 180, signal = null) {
      const p = parseSecid(secid);
      const lmt = Math.max(120, Math.min(260, Number(limit) || 180));
      const nodes = [
        `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(p.secid)}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=1&end=20500101&lmt=${lmt}`,
      ];
      const failDedupSet = new Set();
      for (const url of nodes) {
        try {
          const text = await this.guard.fetchText(url, {
            sourceId: "eastmoney",
            encoding: "utf-8",
            signal,
            failDedupSet,
            timeoutMs: 9000,
            headers: { Referer: "https://quote.eastmoney.com/" },
          });
          const obj = JSON.parse(text);
          const rows = obj && obj.data && obj.data.klines;
          if (!Array.isArray(rows) || rows.length < 30) break;
          const bars = [];
          for (const line of rows) {
            if (line == null) continue;
            const c = String(line).split(",");
            if (c.length < 6) continue;
            bars.push({
              date: c[0],
              open: Number(c[1]),
              close: Number(c[2]),
              high: Number(c[3]),
              low: Number(c[4]),
              volume: Number(c[5]) || 0,
              amount: Number(c[6]) || 0,
            });
          }
          const clean = Quant.sanitizeBars(bars);
          if (clean.length >= 30) return clean;
          break;
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
        }
      }
      // Fallback to multi-source getKline (Tencent / Eastmoney / Sina)
      const kl = await this.data.getKline(p.secid, "auto", false, signal);
      if (kl && Array.isArray(kl.bars) && kl.bars.length >= 30) {
        return kl.bars.length > lmt ? kl.bars.slice(-lmt) : kl.bars;
      }
      return [];
    }
    async _fetchRadarCandidateUniverse(signal = null) {
      const picked = [];
      const seen = new Set();
      let universeSource = "builtin_core";
      const addItem = (secidRaw, codeRaw, nameRaw, allowSpecial = false, sectorRaw = "") => {
        const p = parseSecid(secidRaw || codeRaw);
        if (p.region !== "CN" || isIndexSecid(p.secid)) return;
        const name = String(nameRaw || p.code).trim();
        if (!allowSpecial && /(ST|退|^PT|^S(?![A-Z])|^[NC])/i.test(name)) return;
        if (seen.has(p.secid)) return;
        seen.add(p.secid);
        picked.push({ secid: p.secid, code: p.code, name, sector: String(sectorRaw || "").trim() });
      };
      // 1) Try Eastmoney clist top turnover A-shares (top 80 after filtering ST & low-price)
      try {
        const clistUrl = "https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=150&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f2,f3,f6,f8,f12,f13,f14,f20,f21,f26,f100";
        const text = await this.guard.fetchText(clistUrl, {
          sourceId: "eastmoney",
          encoding: "utf-8",
          signal,
          timeoutMs: 8000,
          headers: { Referer: "https://quote.eastmoney.com/" },
        });
        const obj = JSON.parse(text);
        const rawDiff = obj && obj.data && obj.data.diff;
        const diff = Array.isArray(rawDiff) ? rawDiff : (isPlainObject(rawDiff) ? Object.values(rawDiff) : []);
        if (diff.length >= 15) {
          for (const row of diff) {
            if (picked.length >= 80) break;
            if (!row || typeof row !== "object") continue;
            const px = Number(row.f2);
            const code = String(row.f12 || "").trim();
            const mkt = row.f13 === 1 || row.f13 === "1" ? "1" : "0";
            const name = String(row.f14 || "").trim();
            const tCapYi = (row.f20 !== null && row.f20 !== undefined && row.f20 !== "" && row.f20 !== "-") ? Number(row.f20) / 1e8 : null;
            const fCapYi = (row.f21 !== null && row.f21 !== undefined && row.f21 !== "" && row.f21 !== "-") ? Number(row.f21) / 1e8 : null;
            const turnPct = (row.f8 !== null && row.f8 !== undefined && row.f8 !== "" && row.f8 !== "-") ? Number(row.f8) : null;
            if (!/^\d{6}$/.test(code) || /^(8|4|920|200|900)/.test(code)) continue;
            if (!Number.isFinite(px) || px < 2.5) continue;
            if (/(ST|退|^PT|^S(?![A-Z])|^[NC])/i.test(name)) continue;
            if (tCapYi !== null && Number.isFinite(tCapYi) && tCapYi < 50) continue;
            if (fCapYi !== null && Number.isFinite(fCapYi) && fCapYi < 30) continue;
            const _bjNow = new Date(Date.now() + 8 * 3600000);
            const _bjHhmm = _bjNow.getUTCHours() * 100 + _bjNow.getUTCMinutes();
            const _isIntradayTurn = (_bjNow.getUTCDay() >= 1 && _bjNow.getUTCDay() <= 5 && _bjHhmm >= 915 && _bjHhmm <= 1505);
            if (!_isIntradayTurn && turnPct !== null && Number.isFinite(turnPct) && turnPct < 0.5 && (tCapYi === null || tCapYi < 1000)) continue;
            const listDt = String(row.f26 || "").trim();
            if (/^\d{8}$/.test(listDt)) {
              const _cut = new Date(_bjNow.getTime() - 180 * 86400000);
              const _cutStr = `${_cut.getUTCFullYear()}${String(_cut.getUTCMonth() + 1).padStart(2, "0")}${String(_cut.getUTCDate()).padStart(2, "0")}`;
              if (listDt > _cutStr) continue;
            }
            const sectorName = (row.f100 !== null && row.f100 !== undefined && row.f100 !== "" && row.f100 !== "-") ? String(row.f100).trim() : "";
            addItem(`${mkt}.${code}`, code, name, false, sectorName);
          }
          if (picked.length >= 20) {
            universeSource = "eastmoney_clist";
          }
        }
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
      }
      // 2) Fallback to built-in 45 liquid A-share leaders if clist failed or returned too few
      if (picked.length < 20) {
        universeSource = "builtin_core";
        for (const item of HaoziLocalBackend.RADAR_CORE_ASHARE_POOL) {
          addItem(item.secid, item.code, item.name);
        }
      }
      // 3) Always merge user's active CN holdings (exempt from ST/quality filter so stop-loss alerts never miss)
      for (const h of this._getActiveCnHoldings()) {
        addItem(h.secid, h.code, h.name, true);
      }
      return { items: picked, universeSource };
    }
    async _fetchDynamicCnPoolUniverse(signal = null, opts = null) {
      const forceRef = Boolean(opts && opts.forceRefresh);
      const _cnInfo = _v25CnNowInfo();
      // v25.3.1: L1 Full-Market Wide Pool with strict 7-day TTL (never re-scan full A-share market on every startup!)
      const _cachedDoc = _v25ReadPoolCacheDoc();
      if (!forceRef && _cachedDoc && Array.isArray(_cachedDoc.stocks) && _cachedDoc.stocks.length >= 50) {
        const _isFb = String(_cachedDoc.source || "").toLowerCase() === "fallback";
        const _ttlDays = _isFb ? 1 : Number(_cachedDoc.l1_ttl_days || V25_L1_TTL_DAYS);
        const _updTs = Number(_cachedDoc.updated_ts || 0);
        const _ageDays = _updTs > 0 ? ((Date.now() - _updTs) / 86400000) : 999;
        if (_ageDays < _ttlDays) {
          return _cachedDoc.stocks.map((x) => ({
            secid: x.secid || ((String(x.code || "").startsWith("6") ? "1." : "0.") + x.code),
            code: String(x.code || "").padStart(6, "0"),
            name: x.name || x.code,
            region: "CN",
            market_label: String(x.code || "").startsWith("6") ? "沪市" : "深市",
            type_label: /^(300|301)/.test(String(x.code || "")) ? "创业板" : (/^(688|689)/.test(String(x.code || "")) ? "科创板" : "主板"),
            board: x.board || (/^(300|301|688|689)/.test(String(x.code || "")) ? "20cm" : "10cm"),
            asset_type: "stock",
            sector: x.sector || "沪深A股活跃",
            amount_yi: Number(x.amount_yi || 0),
          }));
        }
      }

      const _aRe = /^(?:600|601|603|605|000|001|002|003|300|301|688|689)\d{3}$/;
      const _bjNow = new Date(Date.now() + 8 * 3600000), _bjHhmm = _bjNow.getUTCHours() * 100 + _bjNow.getUTCMinutes();
      const _isIntra = (_bjNow.getUTCDay() >= 1 && _bjNow.getUTCDay() <= 5 && _bjHhmm >= 915 && _bjHhmm <= 1505);
      const _cutDt = new Date(_bjNow.getTime() - 120 * 86400000);
      const _cutStr = `${_cutDt.getUTCFullYear()}${String(_cutDt.getUTCMonth() + 1).padStart(2, "0")}${String(_cutDt.getUTCDate()).padStart(2, "0")}`;
      const fetchClist = async (url) => {
        try {
          const txt = await this.guard.fetchText(url, { sourceId: "eastmoney", encoding: "utf-8", signal, timeoutMs: 8000, headers: { Referer: "https://quote.eastmoney.com/" } });
          const obj = JSON.parse(txt), rawDiff = obj && obj.data && obj.data.diff;
          return Array.isArray(rawDiff) ? rawDiff : (isPlainObject(rawDiff) ? Object.values(rawDiff) : []);
        } catch (err) { if (err && err.name === "AbortError") throw err; return []; }
      };
      const _emPrefix = "https://push2.eastmoney.com/api/qt/clist/get?po=1&np=1&pz=100&fid=f6&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fields=f2,f3,f5,f6,f7,f8,f10,f12,f13,f14,f17,f18,f20,f21,f24,f26,f100,f109";
      const seen = new Set(), cands = [];
      const minTurnYi = (_isIntra && _bjHhmm < 935) ? 0.0 : ((_isIntra && _bjHhmm < 1030) ? 0.10 : ((_isIntra && _bjHhmm < 1330) ? 0.30 : 0.50));
      const pushRow = (code, mkt, name, sec, px, chg, amtYi, amp, turn, volR, opPx, pcPx, tCapYi, chg60, chg5, listDt) => {
        if (!_aRe.test(code)) return;
        const secid = `${mkt}.${code}`;
        if (seen.has(secid) || /(ST|退|^PT|^S(?![A-Z])|^[NC])/i.test(name)) return;
        if (!Number.isFinite(px) || px < 4.0) return;
        if (minTurnYi > 0 && Number.isFinite(amtYi) && amtYi > 0 && amtYi < minTurnYi) return;
        if (/^\d{8}$/.test(listDt) && listDt > _cutStr) return;
        seen.add(secid);
        const typeLbl = /^(300|301)/.test(code) ? "创业板" : (/^(688|689)/.test(code) ? "科创板" : "主板");
        cands.push({
          secid, code, name, region: "CN",
          market_label: mkt === "1" ? "沪市" : "深市",
          type_label: typeLbl,
          board: /^(300|301|688|689)/.test(code) ? "20cm" : "10cm",
          asset_type: "stock",
          sector: sec || "沪深A股活跃",
          amount_yi: Number.isFinite(amtYi) ? Math.round(amtYi * 1000) / 1000 : 0,
        });
      };
      const n = (v) => (v !== null && v !== undefined && v !== "" && v !== "-") ? Number(v) : NaN;
      const _sourcesUsed = [];
      // v25.3.1: Scan ALL 4 A-share boards independently with ZERO 1000/1500 cap (ChiNext + STAR + SH Main + SZ Main)
      const _boards = [
        { fs: "m:0+t:80", maxPg: 20 },
        { fs: "m:1+t:23", maxPg: 10 },
        { fs: "m:1+t:2", maxPg: 24 },
        { fs: "m:0+t:6", maxPg: 24 },
      ];
      const _emStartCnt = cands.length;
      for (const b of _boards) {
        let stopPg = false;
        for (let pgS = 1; pgS <= b.maxPg && !stopPg; pgS += 4) {
          const batch = await Promise.all([0, 1, 2, 3].filter((k) => pgS + k <= b.maxPg).map((k) => fetchClist(`${_emPrefix}&fs=${b.fs}&pn=${pgS + k}`)));
          for (const rows of batch) {
            if (!rows.length) { stopPg = true; continue; }
            let pMin = Infinity;
            for (const row of rows) {
              if (!row || typeof row !== "object") continue;
              const aYi = n(row.f6) / 1e8; if (Number.isFinite(aYi) && aYi > 0 && aYi < pMin) pMin = aYi;
              const sec = (row.f100 && row.f100 !== "-") ? String(row.f100).trim() : "";
              pushRow(String(row.f12 || "").trim(), (row.f13 === 1 || row.f13 === "1") ? "1" : "0", String(row.f14 || "").trim(), sec, n(row.f2), n(row.f3), aYi, n(row.f7), n(row.f8), n(row.f10), n(row.f17), n(row.f18), n(row.f20) / 1e8, n(row.f24), n(row.f109), String(row.f26 || "").trim());
            }
            if (rows.length < 80 || (minTurnYi > 0 && pMin < minTurnYi)) stopPg = true;
          }
        }
      }
      if (cands.length > _emStartCnt) _sourcesUsed.push("eastmoney");

      // Tier-2 zero-waste full-market top-up: Tencent (only if EastMoney incomplete or missed ChiNext/STAR)
      let _bcNow = _v25ComputeBoardCounts(cands);
      if (cands.length < 1600 || _bcNow.chinext < 120 || _bcNow.star < 50) {
        let _qFail = 0;
        const _qqBefore = cands.length;
        for (let qpg = 0; qpg < 55 && cands.length < 6000; qpg++) {
          try {
            const qUrl = `https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList?_appver=11.17.0&board_code=aStock&sort_type=turnover&direct=down&offset=${qpg * 100}&count=100`;
            const qObj = JSON.parse(await this.guard.fetchText(qUrl, { sourceId: "tencent", encoding: "utf-8", signal, timeoutMs: 7000, retries: 1, headers: { Referer: "https://gu.qq.com/" } }));
            const qRows = (qObj && qObj.data && (qObj.data.rank_list || qObj.data.list)) || [];
            if (!Array.isArray(qRows) || !qRows.length) { if (++_qFail >= 2) break; continue; }
            _qFail = 0;
            for (const r of qRows) {
              const rawC = String(r.code || "").trim().toLowerCase();
              const isSh = rawC.startsWith("sh");
              const code = rawC.replace(/^(sh|sz)/, "");
              const rawAmt = Number(r.cje || r.turnover || 0);
              const aYi = rawAmt >= 1e6 ? (rawAmt / 1e8) : (rawAmt >= 50 ? (rawAmt / 1e4) : rawAmt);
              pushRow(code, isSh ? "1" : "0", String(r.name || "").trim(), String(r.industry || "").trim(), Number(r.zxj || r.price), Number(r.zdf || r.chg || 0), aYi, 4.0, Number(r.hsl || 2.0), 1.0, Number(r.kp || r.zxj), Number(r.zs || r.zxj), Number(r.zsz || 100), NaN, NaN, "");
            }
            if (qRows.length < 60) break;
          } catch (_) { if (++_qFail >= 2) break; }
        }
        if (cands.length > _qqBefore) _sourcesUsed.push("tencent");
      }

      // Tier-3 zero-waste full-market top-up: Sina Market_Center
      _bcNow = _v25ComputeBoardCounts(cands);
      if (cands.length < 1600 || _bcNow.chinext < 120 || _bcNow.star < 50) {
        let _sFail = 0;
        const _snBefore = cands.length;
        for (let pg = 1; pg <= 68 && cands.length < 6000; pg++) {
          try {
            const sUrl = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${pg}&num=80&sort=amount&asc=0&node=hs_a&symbol=&_s_r_a=page`;
            const sRows = JSON.parse(await this.guard.fetchText(sUrl, { sourceId: "sina", encoding: "utf-8", signal, timeoutMs: 8000, retries: 1, headers: { Referer: "https://finance.sina.com.cn/" } }));
            if (!Array.isArray(sRows) || !sRows.length) { if (++_sFail >= 2) break; continue; }
            _sFail = 0;
            let sMin = Infinity;
            for (const r of sRows) {
              const sym = String(r.symbol || ""), code = String(r.code || sym.slice(2)).trim(), aYi = Number(r.amount) / 1e8;
              if (Number.isFinite(aYi) && aYi > 0 && aYi < sMin) sMin = aYi;
              pushRow(code, sym.startsWith("sh") ? "1" : "0", String(r.name || "").trim(), "", Number(r.trade), Number(r.changepercent), aYi, 4.0, Number(r.turnoverratio), 1.0, Number(r.open), Number(r.settlement), Number(r.mktcap) / 1e4, NaN, NaN, "");
            }
            if (sRows.length < 60 || (minTurnYi > 0 && sMin < minTurnYi)) break;
          } catch (_) { if (++_sFail >= 2) break; }
        }
        if (cands.length > _snBefore) _sourcesUsed.push("sina");
      }

      // Merge LKG local universe if all 3 online sources returned partial (< 1200) + backfill missing sectors
      let _lkgRows = (_cachedDoc && Array.isArray(_cachedDoc.stocks)) ? _cachedDoc.stocks : [];
      if (!_lkgRows.length) {
        try {
          const rawLkg = localStorage.getItem("hz_v25_lkg_universe_v1");
          if (rawLkg) { const parsed = JSON.parse(rawLkg); if (Array.isArray(parsed)) _lkgRows = parsed; }
        } catch (_) {}
      }
      if (_lkgRows.length) {
        const _secMap = new Map();
        for (const lr of _lkgRows) { if (lr && lr.secid && lr.sector && lr.sector !== "沪深A股活跃") _secMap.set(lr.secid, lr.sector); }
        for (const c of cands) { if ((!c.sector || c.sector === "沪深A股活跃") && _secMap.has(c.secid)) c.sector = _secMap.get(c.secid); }
        if (cands.length < 1200) {
          for (const lr of _lkgRows) {
            if (lr && lr.secid && !seen.has(lr.secid)) {
              seen.add(lr.secid);
              cands.push(Object.assign({}, lr));
            }
          }
          if (!_sourcesUsed.includes("lkg")) _sourcesUsed.push("lkg");
        }
      }
      cands.sort((a, b) => ((Number(b.amount_yi) || 0) - (Number(a.amount_yi) || 0)) || a.code.localeCompare(b.code));
      if (cands.length >= 200) {
        const _expDt = new Date(Date.now() + (8 + V25_L1_TTL_DAYS * 24) * 3600000);
        const _expStr = `${_expDt.getUTCFullYear()}-${String(_expDt.getUTCMonth() + 1).padStart(2, "0")}-${String(_expDt.getUTCDate()).padStart(2, "0")}`;
        const _slim = cands.map((x) => ({
          code: x.code, secid: x.secid, name: x.name, board: x.board, sector: x.sector, amount_yi: x.amount_yi,
        }));
        _v25WritePoolCacheDoc({
          schema_version: "v25_pool_cache_v1",
          l1_ttl_days: V25_L1_TTL_DAYS,
          updated_at: _cnInfo.todayStr,
          updated_ts: Date.now(),
          expires_at: _expStr,
          source: _sourcesUsed.join("+") || "eastmoney",
          board_counts: _v25ComputeBoardCounts(_slim),
          count: _slim.length,
          stocks: _slim,
        });
      }
      return cands;
    }
    async _v25RunPoolCacheGC(hardCapMb = 75.0, softCapMb = 65.0) {
      const allMap = await HaoziPoolKlineIDB.getAll();
      const doc = _v25ReadPoolCacheDoc() || { stocks: [] };
      const l1Amt = new Map();
      for (const s of (doc.stocks || [])) {
        if (s && s.secid) l1Amt.set(String(s.secid), Number(s.amount_yi || 0));
      }
      const prot = new Set(["1.000300", "0.399006", "1.000001", "0.399001", "1.000905", "1.000688"]);
      try {
        const hList = this._getActiveCnHoldings ? this._getActiveCnHoldings() : [];
        for (const h of hList) { if (h && h.secid) prot.add(String(h.secid)); }
        const wl = (this.store && Array.isArray(this.store.watchlist)) ? this.store.watchlist : [];
        for (const w of wl) { if (w && w.secid) prot.add(String(w.secid)); }
      } catch (_) {}

      const estEntryBytes = (v) => (v && Array.isArray(v.bars) ? v.bars.length * 52 + 120 : 120);
      let beforeBytes = 0;
      for (const v of allMap.values()) beforeBytes += estEntryBytes(v);
      const hardBytes = hardCapMb * 1048576, softBytes = softCapMb * 1048576;
      const nowMs = Date.now();
      const toDelete = [];
      const toCompact = [];
      const recs = [];

      // [DO_NOT_DELETE] 50MB 三阶段 IDB GC（Pass1 删空/45天孤儿 -> Pass2 超45MB压至260根 -> Pass3 超50MB按流动性LRU淘汰）
      // [CONTRACT] 受保护标的（持仓/自选/基准指数）永不被 Pass2/Pass3 误删，260 根上限严格保障 MA250 计算安全
      // Pass 1: Evict empty or orphan (>45d stale & not in L1 & not protected)
      for (const [k, v] of allMap.entries()) {
        const bs = v && Array.isArray(v.bars) ? v.bars : [];
        if (!bs.length) { toDelete.push(k); continue; }
        const lastD = String((bs[bs.length - 1] || {}).date || "").slice(0, 10);
        const lastMs = lastD ? Date.parse(lastD + "T00:00:00Z") : 0;
        const ageDays = lastMs ? Math.floor((nowMs - lastMs) / 86400000) : 999;
        const isProt = prot.has(k);
        if (!isProt && !l1Amt.has(k) && ageDays > 45) {
          toDelete.push(k);
          continue;
        }
        let effBars = bs;
        if (bs.length > 320) {
          effBars = bs.slice(-320);
          toCompact.push([k, Object.assign({}, v, { bars: effBars })]);
        }
        recs.push({ k, v, bars: effBars, sz: effBars.length * 52 + 120, lastD, amt: l1Amt.has(k) ? l1Amt.get(k) : -1, isProt });
      }
      if (toDelete.length) await HaoziPoolKlineIDB.deleteKeys(toDelete);
      let curBytes = recs.reduce((s, r) => s + r.sz, 0);

      // Pass 2: If > 45MB soft cap, compact non-protected stocks to 260 bars (full 1Y + MA250 safe)
      if (curBytes > softBytes) {
        for (const r of recs) {
          if (curBytes <= softBytes) break;
          if (r.isProt || r.bars.length <= 260) continue;
          const trimmed = r.bars.slice(-260);
          const newSz = trimmed.length * 52 + 120;
          curBytes -= Math.max(0, r.sz - newSz);
          r.bars = trimmed;
          r.sz = newSz;
          toCompact.push([r.k, Object.assign({}, r.v, { bars: trimmed })]);
        }
      }
      if (toCompact.length) await HaoziPoolKlineIDB.putBatch(toCompact);

      // Pass 3: If STILL > 50MB hard cap, evict coldest/lowest-liquidity non-protected stocks down to 45MB
      const lruDel = [];
      if (curBytes > hardBytes) {
        const evictable = recs.filter((r) => !r.isProt).sort((a, b) => (a.amt - b.amt) || a.lastD.localeCompare(b.lastD) || a.k.localeCompare(b.k));
        for (const r of evictable) {
          if (curBytes <= softBytes) break;
          lruDel.push(r.k);
          curBytes -= r.sz;
        }
      }
      if (lruDel.length) await HaoziPoolKlineIDB.deleteKeys(lruDel);
      if (toDelete.length || toCompact.length || lruDel.length) {
        try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
      }
      return {
        ok: true,
        before_mb: Math.round((beforeBytes / 1048576) * 100) / 100,
        after_mb: Math.round((curBytes / 1048576) * 100) / 100,
        budget_mb: hardCapMb,
        pruned_files: toDelete.length + lruDel.length,
        compacted_files: toCompact.length,
      };
    }
    _getActiveCnHoldings() {
      const map = new Map();
      const addH = (secid, code, name) => {
        if (!secid) return;
        const pm = parseSecid(secid);
        if (pm.region !== "CN" || isIndexSecid(pm.secid)) return;
        if (!map.has(pm.secid)) {
          map.set(pm.secid, { secid: pm.secid, code: code || pm.code, name: name || pm.code });
        }
      };
      // 1) liveSim.holding (single all-in position)
      const hSim = this.store.liveSim && this.store.liveSim.holding;
      if (isPlainObject(hSim) && hSim.secid && Number(hSim.shares) > 0) {
        addH(hSim.secid, hSim.code, hSim.name);
      }
      // 2) myTrades net positive CN holdings
      const netTrades = new Map();
      const sortedMt = (Array.isArray(this.store.myTrades) ? this.store.myTrades : [])
        .slice()
        .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
      for (const tr of sortedMt) {
        if (!tr || !tr.secid) continue;
        const pm = parseSecid(tr.secid);
        if (pm.region !== "CN" || isIndexSecid(pm.secid)) continue;
        const sh = Number(tr.shares || 0);
        if (!Number.isFinite(sh) || sh <= 0) continue;
        const cur = netTrades.get(pm.secid) || { secid: pm.secid, code: pm.code, name: tr.name || pm.code, shares: 0 };
        if (String(tr.side || "").toUpperCase() === "BUY") cur.shares += sh;
        else if (String(tr.side || "").toUpperCase() === "SELL") cur.shares = Math.max(0, cur.shares - sh);
        if (tr.name) cur.name = tr.name;
        netTrades.set(pm.secid, cur);
      }
      for (const cur of netTrades.values()) {
        if (cur.shares > 0) addH(cur.secid, cur.code, cur.name);
      }
      // 3) AutoPilot active CN holdings
      const apHolds = (this._apState && Array.isArray(this._apState.holdings)) ? this._apState.holdings : [];
      for (const ah of apHolds) {
        if (ah && ah.secid && Number(ah.shares) > 0) {
          addH(ah.secid, ah.code, ah.name);
        }
      }
      // 4) Only real holdings (live sim + open my_trades + autopilot); do NOT pollute with unheld watchlist items
      return Array.from(map.values());
    }
    _computeSmaTail(values, period) {
      const n = values.length;
      if (n === 0) return NaN;
      const p = Math.min(period, n);
      let sum = 0;
      for (let i = n - p; i < n; i++) sum += values[i];
      return sum / p;
    }
    _applyRadarSizing(snap, sizing) {
      if (!snap || typeof snap !== "object") return snap;
      const safeSizing = VALID_RADAR_SIZINGS.has(sizing) ? sizing : "equal";
      const out = Object.assign({}, snap, { sizing: safeSizing });
      if (Array.isArray(snap.candidates)) {
        out.candidates = snap.candidates.map((c) => {
          if (!c || typeof c !== "object") return c;
          const w = safeSizing === "inv_vol"
            ? (c.weight_inv_vol_pct ?? c.weight_pct)
            : (c.weight_equal_pct ?? c.weight_pct);
          return Object.assign({}, c, { weight_pct: w });
        });
      }
      return out;
    }
    async runLocalR6RadarScan({ sizing = "equal", forceRefresh = false, signal = null } = {}) {
      const safeSizing = VALID_RADAR_SIZINGS.has(sizing) ? sizing : "equal";
      if (!forceRefresh && this._radarLocalPromise) {
        const shared = await raceWithSignal(this._radarLocalPromise, signal);
        const remapped = this._applyRadarSizing(shared.radar || shared.data, safeSizing);
        return Object.assign({}, shared, { sizing: safeSizing, radar: remapped, data: remapped });
      }
      const mySeq = (this._radarScanSeq = (this._radarScanSeq || 0) + 1);
      const work = (async () => {
        const maxSlots = 8;
        const now = new Date();
        const nowIso = now.toISOString();
        const todayStr = localDateStr(now);
        const isMarketClosed = this._isCnMarketClosedNow(now);
        // Step 1: Fetch 3 broad indices (aligned with Windows R6: 中证500, 创业板指, 科创50) & compute index_score_6 (0~6)
        const indexDefs = [
          { secid: "1.000905", name: "中证500" },
          { secid: "0.399006", name: "创业板指" },
          { secid: "1.000688", name: "科创50" },
        ];
        const indexResults = await Promise.all(
          indexDefs.map(async (idx) => {
            try {
              const bars = await this._fetchRadarDailyBars(idx.secid, 180, null);
              if (!bars || bars.length < 60) return { ...idx, ok: false, score: 0 };
              const closes = bars.map((b) => b.close);
              const last = closes[closes.length - 1];
              const ma20 = this._computeSmaTail(closes, 20);
              const ma60 = this._computeSmaTail(closes, 60);
              const pts = (last >= ma20 ? 1 : 0) + (last >= ma60 ? 1 : 0);
              return {
                ...idx,
                ok: true,
                score: pts,
                close: Math.round(last * 100) / 100,
                ma20: Math.round(ma20 * 100) / 100,
                ma60: Math.round(ma60 * 100) / 100,
                date: bars[bars.length - 1].date,
              };
            } catch (_) {
              return { ...idx, ok: false, score: 0 };
            }
          })
        );
        const validIdxCount = indexResults.filter((x) => x.ok).length;
        const indexScore6 = indexResults.reduce((acc, x) => acc + (x.score || 0), 0);
        const idxDate = (indexResults.find((x) => x.ok && x.date) || {}).date || "";
        // Step 2: Fetch high-liquidity A-share universe & batch-fetch daily K-lines (concurrency = 6)
        const { items: universe, universeSource } = await this._fetchRadarCandidateUniverse(null);
        const CONCURRENCY = 6;
        const rawMetrics = [];
        const _earlyHoldings = this._getActiveCnHoldings();
        const _earlyHoldingSet = new Set(_earlyHoldings.map((h) => h.secid));
        let cursor = 0;
        const worker = async () => {
          while (cursor < universe.length) {
            const item = universe[cursor++];
            const isHeld = _earlyHoldingSet.has(item.secid);
            try {
              const bars = await this._fetchRadarDailyBars(item.secid, 220, null);
              if (!bars || bars.length < (isHeld ? 20 : 120)) continue;
              const n = bars.length;
              const closes = bars.map((b) => b.close);
              const vols = bars.map((b) => b.volume || 0);
              const amts = bars.map((b) => Number(b.amount || 0));
              const last = bars[n - 1];
              const close = last.close;
              if (!Number.isFinite(close) || close <= 0) continue;
              const tail20Amts = amts.slice(-20).filter((v) => Number.isFinite(v) && v > 0);
              const avgAmt20 = tail20Amts.length ? (tail20Amts.reduce((a, b) => a + b, 0) / tail20Amts.length) : 0;
              const zeroVol20 = vols.slice(-20).filter((v) => !(Number(v) > 0)).length;
              const isBadNameOrCode = /(ST|退|^PT|^S(?![A-Z])|^[NC])/i.test(String(item.name || "")) || /^(8|4|920|200|900)/.test(String(item.code || ""));
              const isRadarEligible = (
                bars.length >= 120 &&
                close >= 2.5 &&
                !isBadNameOrCode &&
                Number(last.volume || 0) > 0 &&
                zeroVol20 <= 2 &&
                !(tail20Amts.length >= 10 && avgAmt20 < 1.0e8)
              );
              if (!isRadarEligible && !isHeld) continue;
              const ma20 = this._computeSmaTail(closes, 20);
              const ma50 = this._computeSmaTail(closes, 50);
              const ma150 = this._computeSmaTail(closes, 150);
              const ma200 = this._computeSmaTail(closes, 200);
              const idx50 = Math.max(0, n - 1 - Math.min(50, n - 1));
              const idx120 = Math.max(0, n - 1 - Math.min(120, n - 1));
              const ret50 = closes[idx50] > 0 ? (close / closes[idx50] - 1) : 0;
              const ret120 = closes[idx120] > 0 ? (close / closes[idx120] - 1) : 0;
              // 20-day Kaufman Efficiency Ratio (er20)
              const erLookback = Math.min(20, n - 1);
              let pathSum = 0;
              for (let i = n - erLookback; i < n; i++) {
                pathSum += Math.abs(closes[i] - closes[i - 1]);
              }
              const netMove = Math.abs(close - closes[n - 1 - erLookback]);
              const er20 = pathSum > 0 ? Math.max(0, Math.min(1, netMove / pathSum)) : 0;
              // 20-day bias (%)
              const bias20 = ma20 > 0 ? ((close - ma20) / ma20) * 100 : 0;
              // Window high/low for trend template
              let winHigh = -Infinity, winLow = Infinity;
              for (let i = 0; i < n; i++) {
                if (bars[i].high > winHigh) winHigh = bars[i].high;
                if (bars[i].low > 0 && bars[i].low < winLow) winLow = bars[i].low;
              }
              // Trend template (close > MA50 > MA150 >= MA200 approx + structural strength)
              const aboveMa50 = close > ma50;
              const trendTemplate = Boolean(
                aboveMa50 &&
                ma50 > ma150 &&
                ma150 >= ma200 * 0.99 &&
                close >= winLow * 1.20 &&
                close >= winHigh * 0.72 &&
                ret50 > 0
              );
              // VCP squeeze aligned with Windows R6: ATR10 / ATR40 < 0.85
              const trArr = new Array(n).fill(0);
              for (let ti = 0; ti < n; ti++) {
                const h = bars[ti].high, l = bars[ti].low;
                trArr[ti] = ti === 0 ? Math.max(0, h - l) : Math.max(h - l, Math.abs(h - bars[ti - 1].close), Math.abs(l - bars[ti - 1].close));
              }
              const atr10 = this._computeSmaTail(trArr, 10);
              const atr40 = this._computeSmaTail(trArr, 40);
              const vol20 = this._computeSmaTail(vols, 20);
              const vcpSqueeze = Boolean(aboveMa50 && atr40 > 1e-9 && (atr10 / atr40) < 0.85);
              // 50-day Sharpe momentum (ret50 / annualized_vol50)
              const momWin = Math.min(50, n - 1);
              let sumDr = 0, sumDr2 = 0, cntDr = 0;
              for (let di = n - momWin; di < n; di++) {
                if (closes[di - 1] > 0) {
                  const dr = closes[di] / closes[di - 1] - 1;
                  sumDr += dr;
                  sumDr2 += dr * dr;
                  cntDr++;
                }
              }
              const meanDr = cntDr > 0 ? (sumDr / cntDr) : 0;
              const stdDr = cntDr > 1 ? Math.sqrt(Math.max(0, (sumDr2 - cntDr * meanDr * meanDr) / (cntDr - 1))) : 0;
              const sharpeMom50 = stdDr > 1e-6 ? (ret50 / (stdDr * Math.sqrt(50))) : 0;
              // Active upward gap within last 15 bars with volume confirmation & unbroken support
              let activeGap = false;
              const gapStart = Math.max(1, n - 15);
              for (let i = gapStart; i < n; i++) {
                const prevH = bars[i - 1].high;
                if (prevH > 0 && bars[i].low > prevH * 1.015 && close >= bars[i].low * 0.995) {
                  if (vol20 <= 0 || (bars[i].volume || 0) >= vol20 * 1.45) {
                    activeGap = true;
                    break;
                  }
                }
              }
              // S11R1-IE-01: Reuse canonical Quant.computeIndicators with radar_st_mult=2.8
              const qInd = Quant.computeIndicators(bars, { dk_atr_len: 14 }, { code: item.secid, radar_st_mult: 2.8 });
              const lastIdx = qInd.n - 1;
              const rawStLine = (qInd.radarStLine && Number.isFinite(qInd.radarStLine[lastIdx]))
                ? qInd.radarStLine[lastIdx]
                : (qInd.dkStLine && Number.isFinite(qInd.dkStLine[lastIdx]) ? qInd.dkStLine[lastIdx] : close * 0.9);
              const rawStDir = (qInd.radarStDir && Number.isFinite(qInd.radarStDir[lastIdx]))
                ? qInd.radarStDir[lastIdx]
                : 0;
              const rawAtr14 = (qInd.radarAtr && Number.isFinite(qInd.radarAtr[lastIdx]))
                ? qInd.radarAtr[lastIdx]
                : (qInd.atr14 && Number.isFinite(qInd.atr14[lastIdx]) ? qInd.atr14[lastIdx] : close * 0.032);
              const stStop28 = Math.round(rawStLine * 100) / 100;
              const stopSpacePct = close > 0 ? Math.round(((stStop28 / close) - 1) * 10000) / 100 : 0;
              const atr14Pct = close > 0 && Number.isFinite(rawAtr14) ? (rawAtr14 / close) : 0.032;
              const maxBuyPrice = Math.round(close * 1.055 * 100) / 100;
              rawMetrics.push({
                secid: item.secid,
                code: item.code,
                name: item.name,
                sector: item.sector || "",
                date: last.date,
                close: Math.round(close * 100) / 100,
                aboveMa50,
                ret50,
                ret120,
                sharpeMom50,
                er20: Math.round(er20 * 1000) / 1000,
                bias20: Math.round(bias20 * 100) / 100,
                trendTemplate,
                vcpSqueeze,
                activeGap,
                isRadarEligible,
                stStop28,
                stopSpacePct,
                atr14Pct,
                maxBuyPrice,
                stDir: rawStDir,
              });
            } catch (_) {
              // Skip individual failed ticker without aborting the scan
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, universe.length)) }, () => worker()));
        // Step 3: Cross-sectional RPS50 & RPS120 percentiles + breadth_ma50_pct + composite score
        const validCount = rawMetrics.length;
        // Average-tie rank percentile aligned with Windows R6
        const assignPercentile = (arr, field, outField) => {
          const sorted = arr.slice().sort((a, b) => a[field] - b[field]);
          const nLen = sorted.length;
          let i = 0;
          while (i < nLen) {
            let j = i;
            while (j + 1 < nLen && sorted[j + 1][field] === sorted[i][field]) j++;
            const avgRank = (i + j) / 2 + 1;
            const pct = Math.round((avgRank / nLen) * 1000) / 10;
            for (let k = i; k <= j; k++) sorted[k][outField] = pct;
            i = j + 1;
          }
        };
        if (validCount > 0) {
          assignPercentile(rawMetrics, "ret50", "rps50");
          assignPercentile(rawMetrics, "ret120", "rps120");
          assignPercentile(rawMetrics, "sharpeMom50", "sharpeMomPct");
        }
        const aboveMa50Count = rawMetrics.filter((m) => m.aboveMa50).length;
        const breadthMa50Pct = validCount > 0
          ? Math.round((aboveMa50Count / validCount) * 1000) / 10
          : 0;
        const baseWt = Math.round((100 / maxSlots) * 100) / 100;
        for (const m of rawMetrics) {
          const rpsPart = 0.30 * (m.rps50 || 0) + 0.25 * (m.rps120 || 0) + 0.15 * (m.sharpeMomPct || 0);
          const erPart = 12 * (m.er20 || 0);
          const trendPart = m.trendTemplate ? 10 : (m.aboveMa50 ? 4 : 0);
          const bonusPart = (m.vcpSqueeze ? 6 : 0) + (m.activeGap ? 6 : 0);
          const overExtPenalty = m.bias20 > 15 ? Math.min(12, (m.bias20 - 15) * 0.6) : (m.bias20 < -8 ? 5 : 0);
          const rawScore = Math.max(0, Math.min(99.9, rpsPart + erPart + trendPart + bonusPart - overExtPenalty));
          m.score = Math.round(rawScore * 10) / 10;
          // Require SuperTrend bullish (stDir === 1) without weak fallback
          m.qualified = m.isRadarEligible && Boolean(m.stDir === 1 && m.aboveMa50 && (m.trendTemplate || (m.rps50 >= 65 && m.rps120 >= 60)) && m.bias20 <= 20 && Number(m.er20 || 0) >= 0.15);
        }
        const qualifiedList = rawMetrics.filter((m) => m.qualified);
        const topRaw = qualifiedList.slice().sort((a, b) => b.score - a.score).slice(0, 20);
        const candidates = topRaw.map((m, idxPos) => {
          const atrRatio = Number.isFinite(m.atr14Pct) && m.atr14Pct > 0 ? m.atr14Pct : 0.032;
          const invScale = Math.max(0.55, Math.min(1.35, 0.032 / atrRatio));
          const wtInv = Math.round(baseWt * invScale * 10) / 10;
          const wtEq = Math.round(baseWt * 10) / 10;
          const atrPctVal = Math.round(atrRatio * 10000) / 100;
          const tags = [];
          if (m.vcpSqueeze) tags.push("缩量蓄势");
          if (m.activeGap) tags.push("放量缺口");
          if (m.trendTemplate) tags.push("趋势领涨");
          const ma20Real = (m.bias20 != null && Number.isFinite(Number(m.bias20)) && (1 + Number(m.bias20) / 100) > 0)
            ? Math.round((m.close / (1 + Number(m.bias20) / 100)) * 10000) / 10000 : null;
          const atrReal = atrRatio > 0 ? Math.round(m.close * atrRatio * 10000) / 10000 : null;
          return {
            rank: idxPos + 1,
            secid: m.secid,
            code: m.code,
            name: m.name,
            sector: m.sector || "",
            close: m.close,
            score: m.score,
            rps50: m.rps50,
            rps120: m.rps120,
            er20: m.er20,
            bias20: m.bias20,
            bias20_pct: m.bias20,
            atr: atrReal,
            ma20: ma20Real,
            trend_template: m.trendTemplate,
            vcp_squeeze: m.vcpSqueeze,
            active_gap: m.activeGap,
            active_earn_gap: false,
            st_stop_28: m.stStop28,
            stop_price: m.stStop28,
            stop_space_pct: m.stopSpacePct,
            atr_pct: atrPctVal,
            atr14_pct: atrPctVal,
            max_buy_price: m.maxBuyPrice,
            weight_equal_pct: wtEq,
            weight_inv_vol_pct: wtInv,
            weight_pct: safeSizing === "inv_vol" ? wtInv : wtEq,
            tags,
          };
        });
        // Normalize top max_slots inverse-volatility weights sum to 100% (both >100% and <100%) and sync weight_pct
        const topN = Math.min(maxSlots, candidates.length);
        if (topN > 0) {
          let invSum = 0;
          for (let i = 0; i < topN; i++) invSum += candidates[i].weight_inv_vol_pct;
          if (invSum > 0 && Math.abs(invSum - 100) > 0.0001) {
            const normFactor = 100 / invSum;
            for (let i = 0; i < candidates.length; i++) {
              candidates[i].weight_inv_vol_pct = Math.round(candidates[i].weight_inv_vol_pct * normFactor * 10) / 10;
              if (safeSizing === "inv_vol") candidates[i].weight_pct = candidates[i].weight_inv_vol_pct;
            }
          }
        }
        // Compute asOfDate BEFORE Step 4 so consec_m_zero compares market dates (not calendar date)
        const latestStockDate = rawMetrics.reduce((best, m) => (m.date && m.date > best ? m.date : best), "");
        const asOfDate = idxDate || latestStockDate || todayStr;
        // Step 4: Compute Market M regime aligned with Windows R6 & holding risk alerts
        const prevCache = isPlainObject(this.store.radarCache) ? this.store.radarCache : null;
        const prevM = prevCache && isPlainObject(prevCache.market_m) ? prevCache.market_m : null;
        const prevDate = prevCache && prevCache.meta ? String(prevCache.meta.as_of_date || "") : String((prevCache && prevCache.date) || "");
        const prevConsec = prevM ? (Number(prevM.consec_m_zero) || 0) : 0;
        let regimeCode = "WARN_DAY1";
        let regimeLabel = "首日防抖 · 暂停开仓";
        let light = "yellow";
        let allowedBuySlots = 0;
        let forceLiquidate = false;
        let consecMZero = 0;
        if (validIdxCount < 3 || validCount < 10) {
          regimeCode = "DATA_INSUFFICIENT";
          regimeLabel = "数据不足 · 暂缓判断";
          light = "idle";
          allowedBuySlots = 0;
          forceLiquidate = false;
          consecMZero = 0;
        } else if (indexScore6 >= 4 && breadthMa50Pct >= 35) {
          regimeCode = "ATTACK";
          regimeLabel = "强市进攻 · 满额出击";
          light = "green";
          allowedBuySlots = maxSlots;
          consecMZero = 0;
        } else if (indexScore6 >= 2 && breadthMa50Pct >= 22) {
          regimeCode = "HALF";
          regimeLabel = "震荡半仓 · 精选龙头";
          light = "amber";
          allowedBuySlots = Math.max(1, Math.floor(maxSlots / 2));
          consecMZero = 0;
        } else {
          const isNewMarketDay = !prevDate || prevDate !== asOfDate;
          consecMZero = isNewMarketDay ? (prevConsec + 1) : Math.max(1, prevConsec);
          if (consecMZero >= 2 || (indexScore6 === 0 && breadthMa50Pct < 20)) {
            regimeCode = "MELTDOWN";
            regimeLabel = "弱市熔断 · 防守清仓";
            light = "red";
            allowedBuySlots = 0;
            forceLiquidate = true;
          } else {
            regimeCode = "WARN_DAY1";
            regimeLabel = "首日防抖 · 暂停开仓";
            light = "yellow";
            allowedBuySlots = 0;
            forceLiquidate = false;
          }
        }
        // Build holding_alerts & pending_sells for active CN holdings (with Windows lifecycle fields & carry-over)
        const activeHoldings = this._getActiveCnHoldings();
        const holdingSecids = new Set(activeHoldings.map((h) => h.secid));
        const holdingAlerts = [];
        const pendingSells = [];
        const seenPending = new Set();
        // Carry over unresolved pending_sells from previous snapshot for still-held tickers
        if (prevCache && Array.isArray(prevCache.pending_sells)) {
          for (const ps of prevCache.pending_sells) {
            if (!isPlainObject(ps) || !ps.secid || !holdingSecids.has(ps.secid)) continue;
            seenPending.add(ps.secid);
            pendingSells.push(Object.assign({}, ps, { as_of_date: asOfDate, status: ps.status || "PENDING_SELL" }));
          }
        }
        for (const m of rawMetrics) {
          if (!holdingSecids.has(m.secid)) continue;
          if (m.stDir === 0 || m.close < m.stStop28) {
            const rec = {
              secid: m.secid,
              code: m.code,
              name: m.name,
              close: m.close,
              st_stop_28: m.stStop28,
              stop_price: m.stStop28,
              stop_space_pct: m.stopSpacePct,
              type: "st_stop",
              alert_type: "ST_BREAK",
              as_of_date: asOfDate,
              triggered_date: asOfDate,
              status: "PENDING_SELL",
              reason: `收盘 ¥${fmtAdaptivePrice(m.close)} 跌破宽止损线（止损位 ¥${fmtAdaptivePrice(m.stStop28)}），建议关注止损`,
            };
            holdingAlerts.push(rec);
            if (!seenPending.has(m.secid)) {
              seenPending.add(m.secid);
              pendingSells.push(rec);
            }
          } else if (forceLiquidate) {
            const rec = {
              secid: m.secid,
              code: m.code,
              name: m.name,
              close: m.close,
              st_stop_28: m.stStop28,
              stop_price: m.stStop28,
              stop_space_pct: m.stopSpacePct,
              type: "m_liquidate",
              alert_type: "M_LIQUIDATE",
              as_of_date: asOfDate,
              triggered_date: asOfDate,
              status: "PENDING_SELL",
              reason: "大盘风控信号触发弱市防守，建议按纪律减仓或清仓",
            };
            holdingAlerts.push(rec);
            if (!seenPending.has(m.secid)) {
              seenPending.add(m.secid);
              pendingSells.push(rec);
            }
          }
        }
        if (forceLiquidate) {
          const seenMetricSecids = new Set(rawMetrics.map((m) => m.secid));
          for (const h of _earlyHoldings) {
            if (!seenMetricSecids.has(h.secid) && !seenPending.has(h.secid)) {
              const rec = {
                secid: h.secid,
                code: h.code,
                name: h.name || h.code,
                close: null,
                st_stop_28: null,
                stop_price: null,
                stop_space_pct: null,
                type: "m_liquidate",
                alert_type: "M_LIQUIDATE",
                as_of_date: asOfDate,
                triggered_date: asOfDate,
                status: "PENDING_SELL",
                reason: "大盘风控信号触发弱市防守，建议按纪律减仓或清仓（该股日线暂缺，仍执行防守保护）",
              };
              holdingAlerts.push(rec);
              seenPending.add(h.secid);
              pendingSells.push(rec);
            }
          }
        }
        const snapshot = {
          date: asOfDate,
          trade_date: asOfDate,
          source_mode: "local_r6",
          sizing: safeSizing,
          meta: {
            as_of_date: asOfDate,
            generated_at: nowIso,
            is_market_closed: isMarketClosed,
            qualified_total: qualifiedList.length,
            scanned_total: validCount,
            universe_source: universeSource,
            source_mode: "local_r6",
            engine: "ios_local_r6",
          },
          market_m: {
            regime_code: regimeCode,
            regime: regimeLabel,
            regime_label: regimeLabel,
            light,
            index_score_6: indexScore6,
            breadth_ma50_pct: breadthMa50Pct,
            allowed_buy_slots: allowedBuySlots,
            buy_slots: allowedBuySlots,
            max_slots: maxSlots,
            consec_m_zero: consecMZero,
            force_liquidate: forceLiquidate,
            indices: indexResults,
            trinity_gates: (() => {
              const findIdx = (kw) => (Array.isArray(indexResults) ? indexResults.find((x) => x && (String(x.code || "").includes(kw) || String(x.name || "").includes(kw))) : null);
              const zz = findIdx("000905") || findIdx("000300") || findIdx("中证500") || findIdx("沪深300");
              const cy = findIdx("399006") || findIdx("创业板");
              const main10 = zz ? (Number(zz.close || 0) >= Number(zz.ma60 || 0) && Number(zz.ma60 || 0) > 0) : (indexScore6 >= 3);
              const growth20 = cy ? (Number(cy.close || 0) >= Number(cy.ma60 || 0) && Number(cy.ma60 || 0) > 0) : (indexScore6 >= 3);
              const dualOr = Boolean(main10 || growth20);
              const d15 = Boolean(consecMZero >= 3 || regimeCode === "MELTDOWN");
              return {
                main_10cm_open: main10,
                growth_20cm_open: growth20,
                dual_or_open: dualOr,
                d15_shield_active: d15,
                summary: `主板L1${main10 ? "开" : "关"} · 双创L1${growth20 ? "开" : "关"} · 长风双指或门${dualOr ? "开" : "关"}${d15 ? " · D15补跌盾激活" : ""}`,
              };
            })(),
          },
          candidates,
          holding_alerts: holdingAlerts,
          pending_sells: pendingSells,
          _cached_at: nowIso,
          _source_mode: "local_r6",
        };
        const isInvalidSnap = regimeCode === "DATA_INSUFFICIENT" || validCount < 10;
        if (isInvalidSnap && prevCache && Array.isArray(prevCache.candidates) && prevCache.candidates.length > 0) {
          return {
            ok: true,
            cached: true,
            offline_fallback: true,
            source_mode: "local_r6",
            sizing: safeSizing,
            fetched_at: nowIso,
            radar: prevCache,
            data: prevCache,
          };
        }
        if (!isInvalidSnap && mySeq === this._radarScanSeq) {
          await this.store.saveRadarCache(snapshot, true).catch(() => {});
        }
        return {
          ok: true,
          cached: false,
          offline_fallback: false,
          source_mode: "local_r6",
          sizing: safeSizing,
          fetched_at: nowIso,
          radar: snapshot,
          data: snapshot,
        };
      })();
      this._radarLocalPromise = work;
      const clearPromise = () => {
        if (this._radarLocalPromise === work) this._radarLocalPromise = null;
      };
      work.then(clearPromise, clearPromise);
      return await raceWithSignal(work, signal);
    }
    async handleRequest(rawUrl, method, body, signal) {
      await this.store.ensureLoaded();
      if (!this._apState) { await this._loadAutopilotState().catch(() => {}); }
      if (signal && signal.aborted) throw makeAbortError();
      const u = new URL(rawUrl, "http://localhost");
      const pathname = u.pathname;
      const qs = u.searchParams;
      const m = String(method || "GET").toUpperCase();
      const isSingleFlightRoute = m === "GET" && (
        pathname === "/api/intraday" ||
        pathname === "/api/cockpit/today" ||
        pathname === "/api/portfolio/unified" ||
        pathname === "/api/bootstrap" ||
        pathname === "/api/watchlist/sparks"
      );
      if (isSingleFlightRoute && this._routeInflight instanceof Map) {
        const sfKey = `${m}|${pathname}${u.search}`;
        if (this._routeInflight.has(sfKey)) {
          return await raceWithSignal(this._routeInflight.get(sfKey), signal);
        }
        const sharedP = this._handleRequestInner(u, pathname, qs, m, body, null);
        this._routeInflight.set(sfKey, sharedP);
        const cleanupSf = () => {
          if (this._routeInflight.get(sfKey) === sharedP) {
            this._routeInflight.delete(sfKey);
          }
        };
        sharedP.then(cleanupSf, cleanupSf);
        return await raceWithSignal(sharedP, signal);
      }
      return await this._handleRequestInner(u, pathname, qs, m, body, signal);
    }
    async _handleRequestInner(u, pathname, qs, m, body, signal) {
      if (m === "POST" && body !== null && body !== undefined && !isPlainObject(body)) {
        return { ok: false, error: "请求体必须为 JSON 对象" };
      }
      if (pathname === "/api/monitor/stop" && (this.monitorRunning || this.monitorTimer)) {
        this.stopMonitor();
      }
      const _pcBaseGuard = (this.store.settings.use_pc_server && this.store.settings.pc_server_url) ? validatePcServerUrl(this.store.settings.pc_server_url) : "";
      if (_pcBaseGuard && !this._isLanCircuitOpen(_pcBaseGuard) && (this.monitorRunning || this.monitorTimer)) {
        this.stopMonitor(false);
      }
      // v18.5.0: 纯公网行情/分析/分时/大盘/资料/搜索路由永久本地化，0ms 直连手机本地 5 源引擎
      const isLocalOnly = pathname.startsWith("/api/pool_cache/") || pathname === "/api/health" || pathname === "/api/lan/pull_snapshot" || pathname === "/api/lan/watchlist_preview" || pathname === "/api/lan/watchlist_sync" || pathname === "/api/lan/push_order" || pathname === "/api/lan/push_proposal" || pathname === "/api/lan/push_prefs" || pathname === "/api/system/integrity" || pathname === "/api/shutdown" || pathname.startsWith("/api/settings") || pathname === "/api/radar/latest" || pathname === "/api/watchlist/sparks" || pathname === "/api/monitor/auto_start" || pathname === "/api/monitor/test_notify" || pathname === "/api/quotes/realtime" || pathname === "/api/quotes/live" || pathname === "/api/quotes/hub_health" || pathname === "/api/intraday" || pathname === "/api/overview" || pathname === "/api/analyze" || pathname === "/api/fundamentals" || pathname === "/api/profile" || pathname === "/api/search" || pathname === "/api/sources" || (pathname === "/api/v6/autopilot/settings" && m === "GET");
      const isSplitBrainWriteRoute = pathname === "/api/portfolio/quick_trade" || pathname === "/api/radar/sync_to_watchlist" || pathname === "/api/v2/plans" || pathname === "/api/v2/review-jobs" || pathname === "/api/v2/reviews";
      const isReadFallbackRoute = (pathname === "/api/watchlist" && m === "GET") || (pathname === "/api/bootstrap" && m === "GET") || pathname === "/api/autopilot/plan" || pathname === "/api/range_stats" || pathname === "/api/rotation_plan" || pathname === "/api/etf_rotation" || pathname === "/api/u1_portfolio" || pathname === "/api/portfolio/unified" || pathname === "/api/cockpit/today" || pathname === "/api/ledger/attribution" || pathname === "/api/ledger/export_csv" || pathname === "/api/journal/list" || pathname === "/api/monitor/stop_alerts" || (pathname === "/api/alerts/rules" && m === "GET") || (m === "GET" && (pathname.startsWith("/api/v2/decision/") || pathname.startsWith("/api/v2/bull_bear/") || pathname === "/api/v2/changes")) || (m === "GET" && (pathname === "/api/purify/factor_lab" || pathname === "/api/purify/exposure_matrix")) || (m === "GET" && (pathname === "/api/intel/cyq" || pathname === "/api/intel/daily_brief"));
      let pcFallbackReason = "";
      if (this.store.settings.use_pc_server && this.store.settings.pc_server_url && !isLocalOnly) {
        const safeOrigin = validatePcServerUrl(this.store.settings.pc_server_url);
        if (!safeOrigin) {
          if (isSplitBrainWriteRoute) {
            return { ok: false, error: "电脑端暂时离线，为防双端账本分叉已暂停写入，请稍后重试或关闭局域网同步", pc_offline: true, offline_fallback: false };
          }
          throw new Error("桌面端同步地址仅支持局域网私网段或 HTTPS 协议，请检查设置");
        } else if (this._isLanCircuitOpen(safeOrigin)) {
          // 熔断 OPEN 状态：0ms 跳过 LAN
          if (isSplitBrainWriteRoute) {
            return { ok: false, error: "电脑端暂时离线，为防双端账本分叉已暂停写入，请稍后重试或关闭局域网同步", pc_offline: true, offline_fallback: false };
          }
          if (isReadFallbackRoute) {
            pcFallbackReason = "电脑端暂时离线（熔断冷却中），已自动切换为本机账本";
          } else {
            return { ok: false, error: "电脑端暂时离线，请稍后重试或关闭局域网同步", pc_offline: true, offline_fallback: false };
          }
        } else {
          const probeRes = await this._ensureLanReachable(safeOrigin, signal);
          if (!probeRes || !probeRes.ok) {
            if (isSplitBrainWriteRoute) {
              return { ok: false, error: "电脑端暂时离线，为防双端账本分叉已暂停写入，请稍后重试或关闭局域网同步", pc_offline: true, offline_fallback: false };
            }
            if (isReadFallbackRoute) {
              pcFallbackReason = (probeRes && probeRes.reason) || "电脑端暂时离线，已自动切换为本机账本";
            } else {
              return { ok: false, error: "电脑端暂时离线，请稍后重试或关闭局域网同步", pc_offline: true, offline_fallback: false };
            }
          } else {
            try {
              const isWriteMethod = m !== "GET" && m !== "HEAD";
              const hasBody = body != null && isWriteMethod;
              const isHeavyPcRoute = (pathname === "/api/u1_portfolio" || pathname === "/api/rotation_plan" || pathname === "/api/cockpit/today" || pathname.startsWith("/api/radar") || pathname.startsWith("/api/autopilot"));
              const doPcFetch = async (forceRefreshCsrf) => {
                const fwdHeaders = { Accept: "application/json", Origin: "haozi://app" };
                if (hasBody) fwdHeaders["Content-Type"] = "application/json";
                if (isWriteMethod) {
                  const tok = await this._getPcCsrfToken(safeOrigin, forceRefreshCsrf, signal);
                  if (tok) fwdHeaders["X-Haozi-CSRF"] = tok;
                }
                return await Native.httpFetch(safeOrigin + pathname + u.search, {
                  method: m,
                  headers: fwdHeaders,
                  body: hasBody ? JSON.stringify(body) : null,
                  timeoutMs: isHeavyPcRoute ? 35000 : 25000,
                  allowLanSync: true,
                  signal,
                });
              };
              let res = await doPcFetch(false);
              if (isWriteMethod && res && res.status === 403) {
                res = await doPcFetch(true);
              }
              if (!res || res.status === 0) {
                this._tripLanCircuit(safeOrigin);
                throw new Error("电脑端网络连接中断，已触发局域网熔断");
              }
              if (!res.ok) {
                let remoteMsg = "";
                let errBody = null;
                try {
                  const errJ = JSON.parse((res && res.text) || "{}");
                  if (isPlainObject(errJ)) {
                    errBody = errJ;
                    if (errJ.error || errJ.message) {
                      remoteMsg = String(errJ.error || errJ.message).slice(0, 160);
                    }
                  }
                } catch (_) {}
                const httpErr = new Error(remoteMsg || `桌面端同步服务错误 (HTTP ${res.status})`);
                httpErr._isHttpError = true;
                httpErr.status = res.status;
                httpErr.body = errBody;
                throw httpErr;
              }
              this._recordLanSuccess(safeOrigin);
              try {
                const parsedPcRes = JSON.parse(res.text || "{}");
                if (isWriteMethod && parsedPcRes && parsedPcRes.ok && (pathname === "/api/autopilot/config" || pathname === "/api/v6/autopilot/settings") && isPlainObject(body)) {
                  const _pxUp = String(body.u1_profile != null ? body.u1_profile : (body.profile != null ? body.profile : "")).trim().toLowerCase();
                  if (_pxUp === "elite_4s" || _pxUp === "balanced_6s" || _pxUp === "strict_fresh" || _pxUp === "wide_1500_strict") {
                    try { if (typeof localStorage !== "undefined") { localStorage.setItem("hz_u1_profile", "elite_4s"); localStorage.setItem("hz_v2022_prefs_ts", String(Date.now())); } } catch (_) {}
                    try { if (this._apState) { this._apState.u1_profile = "elite_4s"; if (body.max_slots == null) this._apState.max_slots = 4; this._saveAutopilotState(this._apState).catch(() => {}); } } catch (_) {}
                    try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
                  }
                  const _pxAm = String(body.alloc_mode != null ? body.alloc_mode : "").trim().toLowerCase();
                  if (_pxAm === "cash_sweep" || _pxAm === "barbell_75_25") {
                    try { if (typeof localStorage !== "undefined") { localStorage.setItem("hz_u1_alloc_mode", _pxAm); localStorage.setItem("hz_v2022_prefs_ts", String(Date.now())); } } catch (_) {}
                    try { if (this._apState) { this._apState.alloc_mode = _pxAm; this._saveAutopilotState(this._apState).catch(() => {}); } } catch (_) {}
                    try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
                  }
                }
                if (m === "GET" && pathname.startsWith("/api/v2/decision/") && parsedPcRes && parsedPcRes.snapshot && typeof window !== "undefined" && window.HaoziV26 && window.HaoziV26.localStore) {
                  try { window.HaoziV26.localStore.upsertSnapshot(parsedPcRes.snapshot); } catch (_) {}
                }
                return parsedPcRes;
              } catch (_) {
                const parseErr = new Error("电脑端返回了无法识别的内容，请确认电脑版已正常启动且地址填写正确");
                parseErr._isHttpError = true;
                throw parseErr;
              }
            } catch (pcErr) {
              if (pcErr && pcErr.name === "AbortError") throw pcErr;
              if (!pcErr || !pcErr._isHttpError) {
                this._tripLanCircuit(safeOrigin);
              }
              // v18.5.0 [P0-2]: 局域网同步写接口严禁静默本地回退，防止双端账本脑裂
              if (isSplitBrainWriteRoute) {
                if (pcErr && pcErr._isHttpError) {
                  return { ok: false, error: pcErr.message || "电脑端操作失败", pc_offline: false, offline_fallback: false };
                }
                return { ok: false, error: "电脑端暂时离线，为防双端账本分叉已暂停写入，请稍后重试或关闭局域网同步", pc_offline: true, offline_fallback: false };
              }
              // S9-08 / v18.5.0: 只读接口保留 offline_fallback 本地回退
              if (!isReadFallbackRoute) throw pcErr;
              pcFallbackReason = String((pcErr && pcErr.message) || "桌面端暂时离线，已自动切换为本机账本");
            }
          }
        }
      }
      if (pathname === "/api/health") {
        const rep = this.buildDiagnosticsReport();
        return {
          ok: rep.ok,
          status: rep.status,
          version: VERSION,
          platform: "iOS",
          source: this.data.activeSource,
          active_source: this.data.activeSource,
          cooldown_count: rep.cooldowns.length,
          integrity_ok: rep.integrity.ok,
          corrupt_keys: Array.from(this.store.corruptKeys),
        };
      }
      if (pathname === "/api/lan/pull_snapshot") {
        const rawUrl = String((body && body.pc_server_url) || qs.get("url") || (this.store.settings && this.store.settings.pc_server_url) || "").trim();
        const pcBase = validatePcServerUrl(rawUrl);
        if (!pcBase) return { ok: false, error: "请填写合法的局域网电脑地址（例如 http://192.168.x.x:8765）" };
        try {
          const r = await Native.httpFetch(pcBase + "/api/lan/snapshot", {
            method: "GET",
            headers: { Accept: "application/json", Origin: "haozi://app" },
            timeoutMs: 6000,
            allowLanSync: true,
            signal,
          });
          if (!r || !r.ok) return { ok: false, error: `无法连接电脑端（HTTP ${r ? r.status : 0}），请确认电脑版已升级至 v27.0 且处于同一 Wi-Fi` };
          const snap = JSON.parse(r.text || "{}");
          if (!snap || !snap.ok) return { ok: false, error: (snap && snap.error) || "电脑端快照返回异常" };
          let wlCount = 0;
          if (Array.isArray(snap.watchlist) && snap.watchlist.length) {
            const existing = new Map((this.store.watchlist || []).map((w) => [w.secid, w]));
            for (const item of snap.watchlist) {
              if (!item || !(item.secid || item.code)) continue;
              const pSid = parseSecid(item.secid || item.code);
              existing.set(pSid.secid, Object.assign({}, existing.get(pSid.secid) || {}, item, { secid: pSid.secid, code: pSid.code }));
            }
            this.store.watchlist = Array.from(existing.values());
            wlCount = this.store.watchlist.length;
            await this.store.saveWatchlist().catch(() => {});
          }
          if (snap.settings && typeof snap.settings === "object") {
            const cleanSnapSet = Object.assign({}, snap.settings);
            for (const _sk of Object.keys(cleanSnapSet)) { if (typeof cleanSnapSet[_sk] === "string" && cleanSnapSet[_sk].startsWith("****")) delete cleanSnapSet[_sk]; }
            delete cleanSnapSet.use_pc_server;
            const keepPc = { pc_server_url: pcBase };
            this.store.settings = sanitizeSettingsPatch(Object.assign({}, cleanSnapSet, keepPc), this.store.settings);
            await this.store.saveSettings(false).catch(() => {});
          } else {
            this.store.settings = sanitizeSettingsPatch({ pc_server_url: pcBase }, this.store.settings);
            await this.store.saveSettings(false).catch(() => {});
          }
          let u1ProfSynced = "";
          let allocModeSynced = "";
          if (typeof snap.u1_profile === "string" && ["elite_4s", "balanced_6s", "strict_fresh", "wide_1500_strict"].includes(snap.u1_profile.trim().toLowerCase())) {
            u1ProfSynced = "elite_4s";
          }
          const _rawSnapAm = String(snap.alloc_mode || (snap.prefs_state && snap.prefs_state.alloc_mode) || "").trim().toLowerCase();
          if (_rawSnapAm === "cash_sweep" || _rawSnapAm === "barbell_75_25") {
            allocModeSynced = _rawSnapAm;
          }
          if (u1ProfSynced || allocModeSynced) {
            try {
              const apStLan = await this._loadAutopilotState();
              let apDirty = false;
              if (apStLan && u1ProfSynced && (apStLan.u1_profile !== "elite_4s" || apStLan.max_slots !== 4)) {
                apStLan.u1_profile = "elite_4s";
                apStLan.max_slots = 4;
                apDirty = true;
              }
              if (apStLan && allocModeSynced && apStLan.alloc_mode !== allocModeSynced) {
                apStLan.alloc_mode = allocModeSynced;
                apDirty = true;
              }
              if (apDirty) await this._saveAutopilotState(apStLan).catch(() => {});
              if (typeof localStorage !== "undefined") {
                if (u1ProfSynced) localStorage.setItem("hz_u1_profile", "elite_4s");
                if (allocModeSynced) localStorage.setItem("hz_u1_alloc_mode", allocModeSynced);
                const _snapPfTs = Number((snap.prefs_state && snap.prefs_state.updated_at) || 0);
                if (_snapPfTs > 0) localStorage.setItem("hz_v2022_prefs_ts", String(_snapPfTs));
              }
              if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache();
            } catch (_) {}
          }
          return { ok: true, version: snap.version || "", lan_url: snap.lan_url || pcBase, watchlist_count: wlCount, settings_synced: !!(snap.settings), u1_profile: u1ProfSynced || undefined, alloc_mode: allocModeSynced || undefined };
        } catch (err) {
          return { ok: false, error: `局域网同步失败：${(err && err.message) || err}` };
        }
      }
      if (pathname === "/api/lan/watchlist_preview") {
        const rawUrl = String((body && body.pc_server_url) || qs.get("url") || (this.store.settings && this.store.settings.pc_server_url) || "").trim();
        const pcBase = validatePcServerUrl(rawUrl);
        if (!pcBase) return { ok: false, error: "请填写合法的局域网电脑地址（例如 http://192.168.x.x:8765）" };
        try {
          const r = await Native.httpFetch(pcBase + "/api/lan/snapshot", {
            method: "GET",
            headers: { Accept: "application/json", Origin: "haozi://app" },
            timeoutMs: 5000,
            allowLanSync: true,
            signal,
          });
          if (!r || !r.ok) {
            return { ok: false, error: `无法连接电脑端（HTTP ${r ? r.status : 0}），请确认：① 手机与电脑在同一 Wi-Fi；② 电脑版已启动；③ Windows 防火墙已放行 8765 端口` };
          }
          let snap = null;
          try {
            snap = JSON.parse(r.text || "{}");
          } catch (_) {
            return { ok: false, error: "电脑端返回了无法识别的数据，请确认地址正确且电脑版已正常启动" };
          }
          if (!snap || !snap.ok) {
            return { ok: false, error: (snap && snap.error) || "电脑端快照返回异常" };
          }
          if (this.store.settings && this.store.settings.pc_server_url !== pcBase) {
            this.store.settings = sanitizeSettingsPatch({ pc_server_url: pcBase }, this.store.settings);
            await this.store.saveSettings(false).catch(() => {});
          }
          const rawPcList = Array.isArray(snap.watchlist) ? snap.watchlist : [];
          const rawIosList = Array.isArray(this.store.watchlist) ? this.store.watchlist : [];
          const iosKeySet = new Set();
          for (const w of rawIosList) {
            const rawSid = w && (w.secid || w.code);
            if (!rawSid) continue;
            iosKeySet.add(watchlistDedupKey(rawSid));
          }
          const pcKeySet = new Set();
          for (const w of rawPcList) {
            const rawSid = w && (w.secid || w.code);
            if (!rawSid) continue;
            pcKeySet.add(watchlistDedupKey(rawSid));
          }
          const pcSeen = new Set();
          const pcWatchlist = [];
          for (const item of rawPcList) {
            const rawSid = item && (item.secid || item.code);
            if (!rawSid) continue;
            const pSid = parseSecid(rawSid);
            const k = watchlistDedupKey(pSid.secid);
            if (pcSeen.has(k)) continue;
            pcSeen.add(k);
            const metaInfo = inferMeta(pSid.secid, item.name);
            pcWatchlist.push(Object.assign({}, item, {
              secid: pSid.secid,
              code: pSid.code,
              name: item.name || metaInfo.name,
              region: item.region || pSid.region,
              in_ios: iosKeySet.has(k),
            }));
          }
          const iosSeen = new Set();
          const iosWatchlist = [];
          for (const item of rawIosList) {
            const rawSid = item && (item.secid || item.code);
            if (!rawSid) continue;
            const pSid = parseSecid(rawSid);
            const k = watchlistDedupKey(pSid.secid);
            if (iosSeen.has(k)) continue;
            iosSeen.add(k);
            const metaInfo = inferMeta(pSid.secid, item.name);
            iosWatchlist.push(Object.assign({}, item, {
              secid: pSid.secid,
              code: pSid.code,
              name: item.name || metaInfo.name,
              region: item.region || pSid.region,
              in_pc: pcKeySet.has(k),
            }));
          }
          return {
            ok: true,
            pc_version: snap.version || "",
            pc_name: snap.hostname || "电脑端",
            lan_url: snap.lan_url || pcBase,
            pc_order_ts: Number(snap.watchlist_order_ts || 0) || 0,
            ios_order_ts: Number((this.store.settings && this.store.settings.watchlist_order_ts) || 0) || 0,
            pc_lan_auto_sync: snap.lan_auto_sync !== false,
            pc_watchlist: pcWatchlist,
            ios_watchlist: iosWatchlist,
            pc_version: snap.version || "", pc_sync_schema_version: Number(snap.sync_schema_version || 0) || 0, pc_data_epoch: snap.data_epoch || "", u1_profile: snap.u1_profile || null, watchlist_tombstones: snap.watchlist_tombstones || {}, skin_state: snap.skin_state || null, prefs_state: snap.prefs_state || null, pool_meta: snap.pool_meta || null, dict_meta: snap.dict_meta || null,
          };
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          return { ok: false, error: `连接电脑端超时或失败（${(err && err.message) || err}），请排查：① 手机与电脑是否在同一 Wi-Fi；② 电脑版是否已启动；③ Windows 防火墙是否放行 8765 端口` };
        }
      }
      if (pathname === "/api/lan/push_order") {
        const b = body || {};
        const rawUrl = String(b.pc_server_url || (this.store.settings && this.store.settings.pc_server_url) || "").trim();
        const pcBase = validatePcServerUrl(rawUrl);
        if (!pcBase) return { ok: false, error: "未配置有效的局域网电脑地址" };
        try {
          const itemsPayload = (this.store.watchlist || []).map((w, idx) => ({
            secid: w.secid,
            pinned: Boolean(w.pinned),
            sort_order: idx,
          }));
          const orderTs = Number(b.order_ts || (this.store.settings && this.store.settings.watchlist_order_ts) || Date.now()) || Date.now();
          const doPushOrd = async (forceRefreshCsrf) => {
            const tok = await this._getPcCsrfToken(pcBase, forceRefreshCsrf, signal);
            const headers = { Accept: "application/json", "Content-Type": "application/json", Origin: "haozi://app", "X-Haozi-Sync-Schema": "2700", "X-Haozi-Client-Version": VERSION };
            if (tok) headers["X-Haozi-CSRF"] = tok;
            return await Native.httpFetch(pcBase + "/api/lan/watchlist_order", {
              method: "POST",
              headers,
              body: JSON.stringify({ items: itemsPayload, order_ts: orderTs, source: "iPhone" }),
              timeoutMs: 5000,
              allowLanSync: true,
              signal,
            });
          };
          let r = await doPushOrd(false);
          if (r && r.status === 403) r = await doPushOrd(true);
          if (!r || !r.ok) return { ok: false, error: `排序同步失败（HTTP ${r ? r.status : 0}）` };
          let j = {};
          try { j = JSON.parse(r.text || "{}"); } catch (_) {}
          return Object.assign({ ok: true }, j);
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          return { ok: false, error: `排序同步失败：${(err && err.message) || err}` };
        }
      }
      if (pathname === "/api/lan/push_proposal") {
        const b = body || {};
        const rawUrl = String(b.pc_server_url || (this.store.settings && this.store.settings.pc_server_url) || "").trim();
        const pcBase = validatePcServerUrl(rawUrl);
        if (!pcBase) return { ok: false, error: "未配置有效的局域网电脑地址" };
        try {
          const doPushProp = async (forceRefreshCsrf) => {
            const tok = await this._getPcCsrfToken(pcBase, forceRefreshCsrf, signal);
            const headers = { Accept: "application/json", "Content-Type": "application/json", Origin: "haozi://app" };
            if (tok) headers["X-Haozi-CSRF"] = tok;
            return await Native.httpFetch(pcBase + "/api/lan/watchlist_proposal", {
              method: "POST",
              headers,
              body: JSON.stringify({
                proposal_id: b.proposal_id || "",
                device_name: b.device_name || "iPhone",
                add_items: Array.isArray(b.add_items) ? b.add_items : [],
                remove_items: Array.isArray(b.remove_items) ? b.remove_items : [],
                order_items: Array.isArray(b.order_items) ? b.order_items : [],
                order_ts: Number(b.order_ts || (this.store.settings && this.store.settings.watchlist_order_ts) || 0) || 0,
              }),
              timeoutMs: 5000,
              allowLanSync: true,
              signal,
            });
          };
          let r = await doPushProp(false);
          if (r && r.status === 403) r = await doPushProp(true);
          if (!r || !r.ok) return { ok: false, error: `发送自选变更提议失败（HTTP ${r ? r.status : 0}）` };
          let j = {};
          try { j = JSON.parse(r.text || "{}"); } catch (_) {}
          return Object.assign({ ok: true }, j);
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          return { ok: false, error: `发送自选变更提议失败：${(err && err.message) || err}` };
        }
      }
      if (pathname === "/api/lan/push_prefs") {
        const b = body || {}, pcBase = validatePcServerUrl(String(b.pc_server_url || (this.store.settings && this.store.settings.pc_server_url) || "").trim());
        if (!pcBase) return { ok: false, error: "未配置有效的局域网电脑地址" };
        try {
          const doPost = async (rf) => { const tok = await this._getPcCsrfToken(pcBase, rf, signal), headers = { Accept: "application/json", "Content-Type": "application/json", Origin: "haozi://app" }; if (tok) headers["X-Haozi-CSRF"] = tok; return await Native.httpFetch(pcBase + "/api/lan/prefs_sync", { method: "POST", headers, body: JSON.stringify({ source: b.source || "iPhone", skin_meta: b.skin_meta, prefs_meta: b.prefs_meta }), timeoutMs: 5000, allowLanSync: true, signal }); };
          let r = await doPost(false); if (r && r.status === 403) r = await doPost(true);
          return r && r.ok ? Object.assign({ ok: true }, (() => { try { return JSON.parse(r.text || "{}"); } catch (_) { return {}; } })()) : { ok: false, error: `同步设置失败（HTTP ${r ? r.status : 0}）` };
        } catch (err) { if (err && err.name === "AbortError") throw err; return { ok: false, error: String((err && err.message) || err) }; }
      }
      if (pathname === "/api/lan/watchlist_sync") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/lan/watchlist_sync" };
        const b = body || {};
        const direction = String(b.direction || "").trim();
        if (direction !== "pc_to_ios" && direction !== "ios_to_pc") {
          return { ok: false, error: "无效的同步方向（仅支持 pc_to_ios 或 ios_to_pc）" };
        }
        const rawItems = Array.isArray(b.items) ? b.items : [];
        const normItems = [];
        const itemSeen = new Set();
        for (const rawItem of rawItems) {
          const isStr = typeof rawItem === "string";
          const rawSid = isStr ? rawItem.trim() : (rawItem && (rawItem.secid || rawItem.code));
          if (!rawSid) continue;
          const pSid = parseSecid(rawSid);
          const k = watchlistDedupKey(pSid.secid);
          if (itemSeen.has(k)) continue;
          itemSeen.add(k);
          const baseObj = isStr ? {} : Object.assign({}, rawItem);
          delete baseObj.in_ios;
          delete baseObj.in_pc;
          const metaInfo = inferMeta(pSid.secid, baseObj.name);
          const _soRaw = baseObj.sort_order;
          const _soVal = (_soRaw !== undefined && _soRaw !== null && typeof _soRaw !== "boolean" && Number.isFinite(Number(_soRaw)))
            ? Number(_soRaw) : normItems.length;
          normItems.push(Object.assign({}, baseObj, {
            secid: pSid.secid,
            code: pSid.code,
            name: baseObj.name || metaInfo.name,
            region: baseObj.region || pSid.region,
            pinned: Boolean(baseObj.pinned),
            sort_order: _soVal,
            group: typeof baseObj.group === "string" && baseObj.group.trim() ? baseObj.group.trim() : (baseObj.group || "观察池"),
          }));
        }
        const rawRemoveSecids = Array.isArray(b.remove_secids) ? b.remove_secids : [];
        const removeKeySet = new Set();
        for (const rs of rawRemoveSecids) {
          const rsid = typeof rs === "string" ? rs.trim() : (rs && (rs.secid || rs.code));
          if (rsid) removeKeySet.add(watchlistDedupKey(String(rsid)));
        }
        if (!normItems.length && removeKeySet.size === 0) {
          return { ok: false, error: "请至少勾选 1 只有效的自选股" };
        }
        if (direction === "pc_to_ios") {
          const existingMap = new Map();
          const existingOrderKeys = [];
          for (const w of (this.store.watchlist || [])) {
            const rawSid = w && (w.secid || w.code);
            if (!rawSid) continue;
            const pSid = parseSecid(rawSid);
            const k = watchlistDedupKey(pSid.secid);
            if (!existingMap.has(k)) existingOrderKeys.push(k);
            existingMap.set(k, Object.assign({}, w, { secid: pSid.secid, code: pSid.code }));
          }
          const orderedSynced = [];
          const syncedKeys = new Set();
          let syncedCount = 0;
          const sortedNorm = normItems.slice().sort((a, b) => {
            const pa = a.pinned ? 0 : 1;
            const pb = b.pinned ? 0 : 1;
            if (pa !== pb) return pa - pb;
            return (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
          });
          for (const item of sortedNorm) {
            const k = watchlistDedupKey(item.secid);
            const prev = existingMap.get(k) || {};
            const merged = Object.assign({}, prev, item, {
              secid: item.secid,
              code: item.code,
              name: item.name || prev.name || item.code,
              pinned: Boolean(item.pinned),
              group: item.group || prev.group || "观察池",
            });
            orderedSynced.push(merged);
            syncedKeys.add(k);
            syncedCount++;
          }
          let removedCount = 0;
          for (const k of existingOrderKeys) {
            if (removeKeySet.has(k) && !syncedKeys.has(k)) {
              removedCount++;
              continue;
            }
            if (!syncedKeys.has(k) && existingMap.has(k)) {
              orderedSynced.push(existingMap.get(k));
            }
          }
          const pinnedFirst = orderedSynced.filter((x) => Boolean(x.pinned)).concat(orderedSynced.filter((x) => !x.pinned));
          this.store.watchlist = pinnedFirst.map((x, idx) => Object.assign({}, x, { sort_order: idx, pinned: Boolean(x.pinned) }));
          await this.store.saveWatchlist();
          const rawUrlOpt = String(b.pc_server_url || "").trim();
          const pcBaseOpt = rawUrlOpt ? validatePcServerUrl(rawUrlOpt) : "";
          if (pcBaseOpt && this.store.settings && this.store.settings.pc_server_url !== pcBaseOpt) {
            this.store.settings = sanitizeSettingsPatch({ pc_server_url: pcBaseOpt }, this.store.settings);
            await this.store.saveSettings(false).catch(() => {});
          }
          return {
            ok: true,
            direction,
            synced_count: syncedCount,
            removed_count: removedCount,
            total_count: this.store.watchlist.length,
            watchlist: this.store.watchlist,
          };
        }
        // direction === "ios_to_pc"
        const rawUrl = String(b.pc_server_url || qs.get("url") || (this.store.settings && this.store.settings.pc_server_url) || "").trim();
        const pcBase = validatePcServerUrl(rawUrl);
        if (!pcBase) {
          return { ok: false, error: "请填写合法的局域网电脑地址（例如 http://192.168.x.x:8765）" };
        }
        try {
          const doPush = async (forceRefreshCsrf) => {
            const tok = await this._getPcCsrfToken(pcBase, forceRefreshCsrf, signal);
            const headers = {
              Accept: "application/json",
              "Content-Type": "application/json",
              Origin: "haozi://app",
              "X-Haozi-Sync-Schema": "2700",
              "X-Haozi-Client-Version": VERSION,
            };
            if (tok) headers["X-Haozi-CSRF"] = tok;
            return await Native.httpFetch(pcBase + "/api/lan/watchlist_sync", {
              method: "POST",
              headers,
              body: JSON.stringify({
                items: normItems.map((it, idx) => Object.assign({}, it, { pinned: Boolean(it.pinned), sort_order: idx })),
                order: normItems.map((it) => it.secid),
                remove_secids: rawRemoveSecids,
                mode: b.mode === "replace" ? "replace" : "merge",
                sync_schema_version: 2700,
                client_version: VERSION,
              }),
              timeoutMs: 8000,
              allowLanSync: true,
              signal,
            });
          };
          let r = await doPush(false);
          if (r && r.status === 403) {
            r = await doPush(true);
          }
          if (!r || !r.ok) {
            let remoteMsg = "";
            try {
              const errJ = JSON.parse((r && r.text) || "{}");
              if (isPlainObject(errJ) && (errJ.error || errJ.message)) {
                remoteMsg = String(errJ.error || errJ.message).slice(0, 160);
              }
            } catch (_) {}
            return {
              ok: false,
              error: remoteMsg || `推送自选股至电脑端失败（HTTP ${r ? r.status : 0}），请确认同一 Wi-Fi 且 Windows 防火墙放行 8765 端口`,
            };
          }
          let j = {};
          try {
            j = JSON.parse(r.text || "{}");
          } catch (_) {
            return { ok: false, error: "电脑端返回了无法识别的同步结果" };
          }
          if (!j || j.ok === false) {
            return { ok: false, error: (j && j.error) || "电脑端接收自选股失败" };
          }
          const syncedCount = Number.isFinite(Number(j.synced_count)) ? Number(j.synced_count) : normItems.length;
          const totalCount = Number.isFinite(Number(j.total_count))
            ? Number(j.total_count)
            : (Array.isArray(j.watchlist) ? j.watchlist.length : normItems.length);
          return {
            ok: true,
            direction,
            synced_count: syncedCount,
            total_count: totalCount,
          };
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          return { ok: false, error: `推送自选股至电脑端超时或失败（${(err && err.message) || err}），请排查同一 Wi-Fi 与 Windows 防火墙 8765 端口` };
        }
      }
      if (pathname === "/api/quotes/realtime") {
        const rawCodesStr = String(qs.get("codes") || qs.get("secids") || "").trim();
        const wantIntraday = qs.get("intraday") === "1" || String(qs.get("intraday") || "").toLowerCase() === "true";
        const marketSession = getMarketSessionCode();
        if (!rawCodesStr) {
          const nowMsEmpty = Date.now();
          return {
            ok: true,
            ts: Math.floor(nowMsEmpty / 1000),
            ts_ms: nowMsEmpty,
            market_session: marketSession,
            source: "none",
            quotes: {},
            intraday: {},
          };
        }
        const rawList = rawCodesStr.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 60);
        const normSecids = [];
        const seen = new Set();
        const aliasMap = new Map();
        for (const rc of rawList) {
          const norm = normalizeUniversalSecid(rc, { shIndexWhitelist: true });
          if (norm) {
            if (!aliasMap.has(norm)) aliasMap.set(norm, new Set());
            aliasMap.get(norm).add(rc);
            if (!seen.has(norm)) {
              seen.add(norm);
              normSecids.push(norm);
            }
          }
        }
        if (!normSecids.length) {
          const nowMsNoNorm = Date.now();
          return {
            ok: true,
            ts: Math.floor(nowMsNoNorm / 1000),
            ts_ms: nowMsNoNorm,
            market_session: marketSession,
            source: "none",
            quotes: {},
            intraday: {},
          };
        }
        const forceRefreshRt = qs.get("refresh") === "1" || String(qs.get("refresh") || "").toLowerCase() === "true";
        if (forceRefreshRt && this.data && this.data.guard && typeof this.data.guard.clearSoftCooldowns === "function") {
          this.data.guard.clearSoftCooldowns();
        }
        const quotes = {};
        const freshSet = new Set();
        let txCount = 0;
        let sinaCount = 0;
        let cryptoCount = 0;
        const cryptoIds = normSecids.filter((s) => parseSecid(s).region === "CRYPTO");
        const stockIds = normSecids.filter((s) => parseSecid(s).region !== "CRYPTO");
        await Promise.all([
          (async () => {
            if (!cryptoIds.length) return;
            try {
              const crRes = await this.data.fetchCryptoQuotes(cryptoIds, signal, { forceRefresh: forceRefreshRt });
              for (const [sid, q] of Object.entries(crRes || {})) {
                if (q && Number.isFinite(Number(q.price)) && Number(q.price) > 0) {
                  q._stale = false;
                  quotes[sid] = q;
                  freshSet.add(sid);
                  cryptoCount++;
                }
              }
            } catch (err) {
              if (err && err.name === "AbortError") throw err;
            }
          })(),
          (async () => {
            if (!stockIds.length) return;
            try {
              const txRes = await this.data.fetchQuotesTencentBatch(stockIds, signal, { forceRefresh: forceRefreshRt });
              for (const [sid, q] of Object.entries(txRes || {})) {
                if (q && Number.isFinite(Number(q.price)) && Number(q.price) > 0 && Number(q.prev_close || 0) >= 0) {
                  q._stale = false;
                  quotes[sid] = q;
                  freshSet.add(sid);
                  txCount++;
                }
              }
            } catch (err) {
              if (err && err.name === "AbortError") throw err;
            }
            const missing = stockIds.filter((s) => !quotes[s]);
            if (missing.length) {
              try {
                const sinaRes = await this.data.fetchQuotesSinaBatch(missing, signal, { forceRefresh: forceRefreshRt });
                for (const [sid, q] of Object.entries(sinaRes || {})) {
                  if (q && Number.isFinite(Number(q.price)) && Number(q.price) > 0 && Number(q.prev_close || 0) >= 0) {
                    q._stale = false;
                    quotes[sid] = q;
                    freshSet.add(sid);
                    sinaCount++;
                  }
                }
              } catch (err) {
                if (err && err.name === "AbortError") throw err;
              }
            }
          })(),
        ]);
        // Populate shared quoteCache ONLY with genuinely fresh snapshots (never refresh stale timestamps)
        for (const sid of freshSet) {
          this.data.setQuoteSnapshot(sid, quotes[sid]);
        }
        // Tag any failed symbols that only have cached quotes as _stale: true so UI never lies green
        const staleSecids = [];
        const failedSecids = [];
        for (const sid of normSecids) {
          if (freshSet.has(sid)) continue;
          const cachedHit = this.data && this.data.quoteCache && this.data.quoteCache.get(sid);
          if (cachedHit && cachedHit.quote && Number(cachedHit.quote.price) > 0) {
            quotes[sid] = Object.assign({}, cachedHit.quote, { _stale: true });
            staleSecids.push(sid);
          } else {
            failedSecids.push(sid);
          }
        }
        // Optional intraday series (reusing 10s trading / 60s lunch / 3600s closed cache, aligned with quotes[sid])
        const intradayMap = {};
        if (wantIntraday && normSecids.length) {
          for (const batch of chunkArray(normSecids, 6)) {
            const resArr = await Promise.all(batch.map(async (sid) => {
              try {
                const ir = await this.handleRequest(`/api/intraday?secid=${encodeURIComponent(sid)}`, "GET", null, signal);
                return [sid, (ir && ir.data) ? ir.data : null];
              } catch (err) {
                if (err && err.name === "AbortError") throw err;
                return [sid, null];
              }
            }));
            for (const [sid, iData] of resArr) {
              if (iData) {
                const qForSid = quotes[sid] || quotes[parseSecid(sid).secid] || null;
                intradayMap[sid] = qForSid ? alignIntradayWithQuote(iData, qForSid, parseSecid(sid).region) : iData;
              }
            }
          }
        }
        for (const [norm, aliases] of aliasMap.entries()) {
          const qObj = quotes[norm];
          const iObj = intradayMap[norm];
          for (const rc of aliases) {
            if (rc && rc !== norm) {
              if (qObj && !quotes[rc]) quotes[rc] = qObj;
              if (iObj && !intradayMap[rc]) intradayMap[rc] = iObj;
            }
          }
        }
        const _srcParts = [];
        if (txCount > 0) _srcParts.push("tencent");
        if (sinaCount > 0) _srcParts.push("sina");
        if (cryptoCount > 0) _srcParts.push("crypto");
        const srcLabel = _srcParts.length ? _srcParts.join("+") : "none";
        const nowMsDone = Date.now();
        return {
          ok: true,
          ts: Math.floor(nowMsDone / 1000),
          ts_ms: nowMsDone,
          market_session: marketSession,
          source: srcLabel,
          fresh_count: freshSet.size,
          stale_secids: staleSecids,
          failed_secids: failedSecids,
          quotes,
          intraday: intradayMap,
        };
      }
      if (pathname === "/api/etf_rotation") {
        try {
        const Q = (typeof window !== "undefined" && window.HaoziQuant) ? window.HaoziQuant : (typeof Quant !== "undefined" ? Quant : null);
        if (!Q || typeof Q.computeEtfRotationE2A !== "function") {
          return { ok: false, error: "iOS 量化模块未加载核心ETF轮动引擎" };
        }
        const rawCap = qs.get("capital");
        const rawGcap = qs.get("gold_cap");
        const cap = (rawCap === null || rawCap === "") ? 200000 : Number(rawCap);
        const gcap = (rawGcap === null || rawGcap === "") ? 0.60 : Number(rawGcap);
        if (!Number.isFinite(cap) || cap <= 0) return { ok: false, error: "总资金必须为大于 0 的有效数字" };
        if (!Number.isFinite(gcap) || gcap < 0 || gcap > 1) return { ok: false, error: "黄金封顶比例须在 0 到 1 之间" };
        const forceRef = qs.get("refresh") === "1";
        const unwrapB = (r) => (Array.isArray(r && r.bars) ? r.bars : (Array.isArray(r) ? r : []));
        const etfItems = [];
        const normToEtfCode = new Map();
        const coreEtfList = Array.isArray(Q.V14_CORE_ETF_LIST) ? Q.V14_CORE_ETF_LIST : [];
        for (const info of coreEtfList) {
          const etfNorm = parseSecid(info.code).secid;
          if (etfNorm) normToEtfCode.set(etfNorm, info.code);
          normToEtfCode.set(String(info.code).toLowerCase(), info.code);
        }
        for (const batch of chunkArray(coreEtfList, 6)) {
          const batchRes = await Promise.all(batch.map(async (info) => {
            const etfNorm = parseSecid(info.code).secid;
            try {
              const raw = await this.data.getKline(etfNorm, null, forceRef, signal);
              const bars = unwrapB(raw);
              return bars.length ? { code: info.code, name: info.name, bars } : null;
            } catch (err) {
              if (err && err.name === "AbortError") throw err;
              return null;
            }
          }));
          for (const item of batchRes) {
            if (item) etfItems.push(item);
          }
        }
        if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
        const apHolds = (this._apState && Array.isArray(this._apState.holdings)) ? this._apState.holdings : [];
        const curHoldsMap = {};
        for (const h of apHolds) {
          if (!h) continue;
          const rawKey = String(h.secid || h.code || "").trim();
          const sh = Math.round(Number(h.shares || 0));
          if (!rawKey || !(sh > 0)) continue;
          const normKey = parseSecid(rawKey).secid;
          const matchedKey = normToEtfCode.get(normKey) || normToEtfCode.get(rawKey.toLowerCase()) || normKey || rawKey;
          curHoldsMap[matchedKey] = (curHoldsMap[matchedKey] || 0) + sh;
        }
        const e2aRes = await _v970QuantWorker.call("computeEtfRotationE2A", { etfItems, opts: { total_capital: cap, current_holdings: curHoldsMap, gold_cap: gcap } });
        return Object.assign({ ok: true }, e2aRes, pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {});
        } catch (etfErr) {
          if (etfErr && etfErr.name === "AbortError") throw etfErr;
          return { ok: false, error: String((etfErr && etfErr.message) || etfErr || "ETF 轮动计算失败") };
        }
      }
      if (pathname === "/api/u1_portfolio" && typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.handleU1Route === "function") {
        return await window.HaoziU1Engine.handleU1Route(this, qs, m, body, signal, pcFallbackReason);
      }
      if (pathname === "/api/rotation_plan") {
        try {
          const Q = (typeof window !== "undefined" && window.HaoziQuant) ? window.HaoziQuant : (typeof Quant !== "undefined" ? Quant : null);
          if (!Q || typeof Q.computeL1MarketRegime !== "function" || typeof Q.scoreL2CrossSection !== "function" || typeof Q.generateL2RotationPlan !== "function") {
            return { ok: false, error: "量化引擎未就绪" };
          }
          const rawTr = Number(qs.get("tranche") || 0);
          const trancheId = Number.isFinite(rawTr) ? (Math.abs(Math.trunc(rawTr)) % 2) : 0;
          const prof = String(qs.get("profile") || "growth20").trim().toLowerCase() === "broad" ? "broad" : "growth20";
          const forceRef = qs.get("refresh") === "1";
          const idA = "1.000300";
          const idB = prof === "growth20" ? "0.399006" : "1.000852";
          const unwrapB = (r) => (Array.isArray(r && r.bars) ? r.bars : (Array.isArray(r) ? r : []));
          let barsA = [], barsB = [];
          try {
            const [rA, rB] = await Promise.all([
              this.data.getKline(idA, null, forceRef, signal).catch(() => null),
              this.data.getKline(idB, null, forceRef, signal).catch(() => null),
            ]);
            barsA = unwrapB(rA);
            barsB = unwrapB(rB);
          } catch (_e) {}
          const l1 = await _v970QuantWorker.call("computeL1MarketRegime", { hs300Bars: barsA, csi1000Bars: barsB });
          if (l1 && l1.latest) {
            l1.latest.profile = prof;
            l1.latest.profile_label = prof === "growth20" ? "双创20cm成长（创业板指+沪深300）" : "全市场稳健（沪深300+中证1000）";
          }
          const wl = Array.isArray(this.store && this.store.watchlist) ? this.store.watchlist : [];
          const rcands = (this.store && this.store.radarCache && Array.isArray(this.store.radarCache.candidates)) ? this.store.radarCache.candidates : [];
          const seenSc = new Set();
          const targets = [];
          for (const item of [...wl, ...rcands]) {
            const rawSc = String((item && (item.secid || item.code)) || "").trim();
            const _ps = rawSc ? parseSecid(rawSc) : null; const sc = (_ps && _ps.region === "CN" && !_ps.isOtcFund && !isIndexSecid(_ps.secid)) ? _ps.secid : "";
            if (!sc || seenSc.has(sc)) continue;
            if (prof === "growth20" && typeof Q.is20cmCode === "function" && !Q.is20cmCode(sc)) continue;
            seenSc.add(sc);
            targets.push({ secid: sc, name: String(item.name || sc) });
            if (targets.length >= 60) break;
          }
          const uni = [];
          for (let i = 0; i < targets.length; i += 6) {
            const batch = targets.slice(i, i + 6);
            const resBatch = await Promise.all(batch.map(async (w) => {
              const sc = w.secid;
              try {
                const kr = await this.data.getKline(sc, null, forceRef, signal);
                const kb = unwrapB(kr);
                return kb.length >= 65 ? { symbol: sc, name: w.name, bars: kb } : null;
              } catch (_e) { return null; }
            }));
            for (const item of resBatch) { if (item) uni.push(item); }
          }
          if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_e) {} }
          const apH = (this._apState && Array.isArray(this._apState.holdings)) ? this._apState.holdings : [];
          const posList = apH.map((h) => String((h && (h.secid || h.code)) || "")).filter(Boolean);
          const halfN = Math.ceil(posList.length / 2);
          const scores = await _v970QuantWorker.call("scoreL2CrossSection", { universeItems: uni });
          const rotEngine = String(qs.get("engine") || prof || "").trim().toLowerCase();
          const isL1Deg = Boolean((l1 && l1.l1_degraded) || !(l1 && Array.isArray(l1.series) && l1.series.length));
          const degWarn = isL1Deg ? "大盘指数数据缺失，当前为离线默认控仓估算，请联网刷新后再执行下单" : "";
          if (rotEngine === "stock_f1" && typeof Q.computeStockRotationF1 === "function") {
            const rawF1Cap = qs.get("capital");
            const f1Cap = (rawF1Cap === null || rawF1Cap === "") ? 200000 : Number(rawF1Cap);
            const rawF1K = qs.get("k");
            const f1K = (rawF1K === null || rawF1K === "") ? 20 : Math.round(Number(rawF1K));
            if (!Number.isFinite(f1Cap) || f1Cap < 1000 || f1Cap > 1e9) return { ok: false, error: "总资金须为 1,000 至 10 亿之间的有效数字" };
            if (!Number.isFinite(f1K) || f1K < 1 || f1K > 100) return { ok: false, error: "持股数量 k 须在 1 到 100 之间" };
            const f1Ballast = qs.get("bond_ballast_20") === "1" || qs.get("bond_ballast_20") === "true";
            const f1L1 = qs.get("l1_soft_switch") === "1" || qs.get("l1_soft_switch") === "true";
            const f1Exp = (l1 && l1.latest && Number.isFinite(Number(l1.latest.target_pct))) ? (Number(l1.latest.target_pct) / 100) : 1.0;
            const curHoldsMap = {};
            for (const h of apH) {
              if (!h) continue;
              const rawKey = String(h.secid || h.code || "").trim();
              const parsedH = parseSecid(rawKey);
              const sh = parsedH.region === "CRYPTO" ? (Math.round(Number(h.shares || 0) * 1e6) / 1e6) : Math.round(Number(h.shares || 0));
              if (!rawKey || !(sh > 0)) continue;
              const normKey = parsedH.secid || rawKey;
              curHoldsMap[normKey] = (curHoldsMap[normKey] || 0) + sh;
            }
            const f1Res = await _v970QuantWorker.call("computeStockRotationF1", {
              universeItems: uni,
              opts: { total_capital: f1Cap, k: f1K, bond_ballast_20: f1Ballast, l1_soft_switch: f1L1, l1_exposure: f1Exp, current_holdings: curHoldsMap },
            });
            return Object.assign({ ok: true, l1_degraded: isL1Deg, degraded_warning: degWarn }, f1Res);
          }
          const plan = await _v970QuantWorker.call("generateL2RotationPlan", {
            l1Latest: (l1 && l1.latest) || {},
            scores,
            holdingsA: posList.slice(0, halfN),
            holdingsB: posList.slice(halfN),
            trancheId,
          });
          return { ok: true, l1_degraded: isL1Deg, degraded_warning: degWarn, plan };
        } catch (rotErr) {
          return { ok: false, error: String((rotErr && rotErr.message) || rotErr || "轮动计算失败") };
        }
      }
      if (pathname === "/api/pool_cache/gc" && m === "POST") {
        const resGc = await this._v25RunPoolCacheGC();
        const stGc = await this.handleRequest("/api/pool_cache/status", "GET", null, signal);
        return Object.assign({}, resGc, { status: stGc });
      }
      if (pathname === "/api/pool_cache/status") {
        const doc = _v25ReadPoolCacheDoc();
        const stocks = (doc && Array.isArray(doc.stocks)) ? doc.stocks : [];
        const bc = (doc && doc.board_counts) ? doc.board_counts : _v25ComputeBoardCounts(stocks);
        const ttl = Number((doc && doc.l1_ttl_days) || V25_L1_TTL_DAYS);
        const updTs = Number((doc && doc.updated_ts) || 0);
        const ageDays = updTs > 0 ? Math.floor((Date.now() - updTs) / 86400000) : ttl;
        const remDays = updTs > 0 ? Math.max(0, ttl - ageDays) : 0;
        const idbSum = typeof HaoziPoolKlineIDB.summary === "function"
          ? await HaoziPoolKlineIDB.summary()
          : { count: await HaoziPoolKlineIDB.count(), latest: await HaoziPoolKlineIDB.latestDate(), totalBars: 0, symbolsHash: "" };
        const kCnt = Number(idbSum.count || 0);
        const kLatest = String(idbSum.latest || "");
        const kTotalBars = Number(idbSum.totalBars || 0);
        const symHash = String(idbSum.symbolsHash || "") || (stocks.length && typeof HaoziPoolKlineIDB.hashCodes === "function" ? HaoziPoolKlineIDB.hashCodes(stocks.map((s) => s && s.code)) : "");
        // Real bar-based IDB footprint estimate (~52B/bar + 120B/stock + L1 metadata)
        const estBytes = kTotalBars > 0
          ? Math.round(kTotalBars * 52 + kCnt * 120 + stocks.length * 140)
          : Math.round(kCnt * 16800 + stocks.length * 140);
        const packMb = Math.round((estBytes / 1048576) * 100) / 100;
        const l2Snap = (this.store && this.store.radarCache) || null;
        const l2Date = String((l2Snap && (l2Snap.as_of_date || l2Snap.updated_at)) || "").slice(0, 10);
        const l1Upd = String((doc && doc.updated_at) || "").slice(0, 10);
        const rev = `${l1Upd || "none"}|${stocks.length}|${kCnt}|${kLatest || l2Date || "none"}`;
        return {
          ok: true,
          schema_version: "v25_pool_pack_v2",
          cache_rev: rev,
          symbols_hash: symHash,
          updated_at: new Date().toISOString(),
          updated_ts: updTs,
          l1_ttl_days: ttl,
          l1_updated_at: l1Upd,
          l1_expires_at: String((doc && doc.expires_at) || "").slice(0, 10),
          l1_remaining_days: remDays,
          l1_count: stocks.length,
          l1_source: String((doc && doc.source) || ""),
          board_counts: bc,
          kline_cached_count: kCnt,
          kline_latest_date: kLatest || l2Date,
          idx_latest_date: await (async () => {
            try {
              const [i3, ic] = await Promise.all([HaoziPoolKlineIDB.get("1.000300"), HaoziPoolKlineIDB.get("0.399006")]);
              const ds = [i3, ic].map((r) => (r && Array.isArray(r.bars) && r.bars.length) ? String((r.bars[r.bars.length - 1] || {}).date || "").slice(0, 10) : "").filter(Boolean);
              return ds.length ? ds.sort()[0] : "";
            } catch (_) { return ""; }
          })(),
          l2_l4_date: l2Date,
          pack_size_mb: packMb,
          budget_mb: 75.0,
          gc_needed: packMb > 65.0,
          storage_engine: "indexeddb_isolated",
          ex_dividend_alerts: Array.from(_v25ExDivAlerts.values()).slice(-10),
          diag_summary: { count: _v25DiagRing.length, recent: _v25DiagRing.slice(-10) },
        };
      }
      if (pathname === "/api/pool_cache/bundle") {
        const st = await this.handleRequest("/api/pool_cache/status", "GET", null, signal);
        const off = Math.max(0, parseInt(qs.get("offset") || "0", 10) || 0);
        const lim = Math.max(0, parseInt(qs.get("limit") || "0", 10) || 0);
        const sinceRev = String(qs.get("since_rev") || "").trim();
        if (off === 0 && sinceRev && sinceRev === st.cache_rev) {
          return { ok: true, unchanged: true, schema_version: "v25_pool_pack_v2", cache_rev: st.cache_rev, status: st };
        }
        const sinceDate = String(qs.get("since_date") || "").trim().slice(0, 10);
        const incKl = String(qs.get("include_klines") || "1").trim() !== "0";
        const klineBase = {};
        let totalKl = 0, hasMore = false, nextOff = 0;
        if (incKl) {
          const _bGen = this._getIdbWriteGen();
          const _bNow = Date.now();
          let allMap = (this._v26IdbBulkSnap && this._v26IdbBulkSnap.gen === _bGen && (_bNow - this._v26IdbBulkSnap.ts) < 15000 && this._v26IdbBulkSnap.map instanceof Map)
            ? this._v26IdbBulkSnap.map
            : null;
          if (!allMap) {
            allMap = await HaoziPoolKlineIDB.getAll();
            if (allMap instanceof Map) this._v26IdbBulkSnap = { gen: _bGen, ts: Date.now(), map: allMap };
          }
          const allEntries = Array.from(allMap.entries()).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
          totalKl = allEntries.length;
          const pageEntries = lim > 0 ? allEntries.slice(off, off + lim) : allEntries.slice(off);
          hasMore = lim > 0 && (off + lim) < totalKl;
          nextOff = hasMore ? (off + lim) : totalKl;
          for (const [k, v] of pageEntries) {
            const bs = v && Array.isArray(v.bars) ? v.bars : null;
            if (!bs || !bs.length) continue;
            const _ksPre = String(k || "").trim();
            const _isIdxRow = _ksPre.startsWith("idx_") || isIndexSecid(_ksPre);
            const rows = [];
            for (const b of bs.slice(-320)) {
              if (!b || !b.date) continue;
              const d = String(b.date).slice(0, 10);
              if (sinceDate && !_isIdxRow && d < sinceDate) continue;
              rows.push([
                d,
                Math.round((Number(b.open) || 0) * 10000) / 10000,
                Math.round((Number(b.high) || 0) * 10000) / 10000,
                Math.round((Number(b.low) || 0) * 10000) / 10000,
                Math.round((Number(b.close) || 0) * 10000) / 10000,
                Math.round((Number(b.volume) || 0) * 100) / 100,
                Math.round((Number(b.amount) || 0) * 100) / 100,
              ]);
            }
            if (rows.length) {
              const _ks = String(k || "").trim();
              const _isIdxExp = _ks.startsWith("idx_") || isIndexSecid(_ks);
              const _c6Exp = (_ks.startsWith("idx_") ? _ks.slice(4) : (_ks.includes(".") ? _ks.split(".").pop() : _ks)).trim().padStart(6, "0");
              const _outK = (_isIdxExp && /^\d{6}$/.test(_c6Exp)) ? `idx_${_c6Exp}` : _ks;
              klineBase[_outK] = rows;
            }
          }
        }
        const out = {
          ok: true,
          unchanged: false,
          schema_version: "v25_pool_pack_v2",
          pack_mode: sinceDate ? "delta" : (lim > 0 ? "chunk" : (incKl ? "full_base" : "meta_only")),
          since_date: sinceDate,
          cache_rev: st.cache_rev,
          exported_at: new Date().toISOString(),
          status: st,
          chunk: { offset: off, limit: lim, total_klines: totalKl, has_more: hasMore, next_offset: nextOff },
          kline_base: klineBase,
          kline_count: Object.keys(klineBase).length,
        };
        if (off === 0) {
          const doc = _v25ReadPoolCacheDoc() || { stocks: [] };
          out.l1_universe = {
            schema_version: "v25_pool_pack_v2",
            l1_ttl_days: st.l1_ttl_days,
            updated_at: st.l1_updated_at,
            updated_ts: st.updated_ts,
            expires_at: st.l1_expires_at,
            source: st.l1_source || "ios_sync",
            board_counts: st.board_counts,
            count: (doc.stocks || []).length,
            stocks: doc.stocks || [],
          };
          out.l2_l4_snapshot = (this.store && this.store.radarCache) || null;
        }
        return out;
      }
      if (pathname === "/api/pool_cache/import" && m === "POST") {
        const b = body && typeof body === "object" ? body : {};
        const sv = String(b.schema_version || "");
        if (sv !== "v25_pool_pack_v2" && sv !== "v25_pool_cache_v1") {
          return { ok: false, error: "无效的基础缓存包格式（需要 v25_pool_pack_v2 或 v25_pool_cache_v1）" };
        }
        let importedStocks = 0, importedKlines = 0;
        const l1 = b.l1_universe;
        if (l1 && Array.isArray(l1.stocks) && l1.stocks.length >= 50) {
          const seenImp = new Set(), clean = [];
          for (const it of l1.stocks) {
            if (!it || typeof it !== "object") continue;
            const c6 = String(it.code || "").replace(/^[01]\./, "").trim().padStart(6, "0");
            if (!/^\d{6}$/.test(c6) || seenImp.has(c6)) continue;
            seenImp.add(c6);
            clean.push({
              code: c6,
              secid: it.secid || parseSecid(c6).secid,
              name: String(it.name || c6),
              board: it.board || (/^(300|301|688|689)/.test(c6) ? "20cm" : "10cm"),
              sector: String(it.sector || it.industry || ""),
              amount_yi: Number(it.amount_yi || 0),
            });
          }
          if (clean.length >= 50) {
            const cnNow = _v25CnNowInfo();
            const ttlD = Number(l1.l1_ttl_days || V25_L1_TTL_DAYS);
            _v25WritePoolCacheDoc({
              schema_version: "v25_pool_pack_v2",
              l1_ttl_days: ttlD,
              updated_at: String(l1.updated_at || cnNow.todayStr).slice(0, 10),
              updated_ts: Number(l1.updated_ts || Date.now()),
              expires_at: String(l1.expires_at || "").slice(0, 10),
              source: String(l1.source || "pc_sync"),
              board_counts: _v25ComputeBoardCounts(clean),
              count: clean.length,
              stocks: clean,
            });
            importedStocks = clean.length;
          }
        }
        const kbase = b.kline_base;
        const exdivConflicts = [];
        if (kbase && typeof kbase === "object") {
          const parsedList = [];
          const keysToFetch = [];
          const nowMs = Date.now();
          for (const [rawK, rawRows] of Object.entries(kbase)) {
            if (!Array.isArray(rawRows) || !rawRows.length) continue;
            const rawKs = String(rawK || "").trim();
            const isIdx = rawKs.startsWith("idx_");
            const hasMktPrefix = !isIdx && /^[01]\.\d{6}$/.test(rawKs);
            const c6 = (isIdx ? rawKs.slice(4) : (rawKs.includes(".") ? rawKs.split(".").pop() : rawKs)).trim().padStart(6, "0");
            if (!/^\d{6}$/.test(c6)) continue;
            const secidKey = hasMktPrefix
              ? rawKs
              : (isIdx ? (((c6.startsWith("0") || c6.startsWith("93")) ? "1." : "0.") + c6) : parseSecid(c6).secid);
            const incBars = [];
            for (const r of rawRows) {
              let _b = null;
              if (Array.isArray(r) && r.length >= 5 && r[0]) {
                _b = { date: String(r[0]).slice(0, 10), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5] || 0), amount: Number(r[6] || 0) };
              } else if (r && typeof r === "object" && r.date) {
                _b = { date: String(r.date).slice(0, 10), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume || 0), amount: Number(r.amount || 0) };
                if (r.volume_unit) _b.volume_unit = String(r.volume_unit);
              }
              if (!_b) continue;
              if (!/^\d{4}-\d{2}-\d{2}$/.test(_b.date)) continue;
              if (!Number.isFinite(_b.open) || !Number.isFinite(_b.high) || !Number.isFinite(_b.low) || !Number.isFinite(_b.close)) continue;
              if (_b.open <= 0 || _b.high <= 0 || _b.low <= 0 || _b.close <= 0) continue;
              if (_b.high < Math.max(_b.open, _b.close) - 1e-9 || _b.low > Math.min(_b.open, _b.close) + 1e-9 || _b.high < _b.low) continue;
              if (!Number.isFinite(_b.volume) || _b.volume < 0) _b.volume = 0;
              if (!Number.isFinite(_b.amount) || _b.amount < 0) _b.amount = 0;
              incBars.push(_b);
            }
            if (!incBars.length) continue;
            parsedList.push([secidKey, incBars]);
            keysToFetch.push(secidKey);
          }
          if (parsedList.length) {
            const prevMap = typeof HaoziPoolKlineIDB.getMany === "function"
              ? await HaoziPoolKlineIDB.getMany(keysToFetch)
              : new Map();
            const batchEntries = [];
            for (const [secidKey, incBars] of parsedList) {
              const prev = prevMap.get(secidKey) || null;
              const isIdxKey = secidKey.startsWith("idx_") || isIndexSecid(secidKey);
              const _exFirstD = (prev && Array.isArray(prev.bars) && prev.bars.length) ? String((prev.bars[0] && prev.bars[0].date) || "").slice(0, 10) : "";
              const _exLastD = (prev && Array.isArray(prev.bars) && prev.bars.length) ? String((prev.bars[prev.bars.length - 1] && prev.bars[prev.bars.length - 1].date) || "").slice(0, 10) : "";
              const _incFirstD = incBars.reduce((mn, x) => (!mn || x.date < mn ? x.date : mn), "");
              const _incLastD = incBars.reduce((mx, x) => (!mx || x.date > mx ? x.date : mx), "");
              // v31.3.0 #23: Never full-replace if incoming pack is older than existing local latest bar
              const _incCoversLatest = !_exLastD || (Boolean(_incLastD) && _incLastD >= _exLastD);
              const _isFullReplace = !(prev && Array.isArray(prev.bars) && prev.bars.length) || (_incCoversLatest && ((isIdxKey && incBars.length >= 60) || incBars.length >= 240 || (Boolean(_exFirstD && _incFirstD) && _incFirstD <= _exFirstD)));
              if (_isFullReplace) {
                const replaced = incBars.slice().sort((x, y) => x.date.localeCompare(y.date)).slice(-320);
                batchEntries.push([secidKey, { secid: secidKey, source: "pack_sync", adjusted: true, updated_ts: nowMs, bars: replaced }]);
              } else {
                const mergedMap = new Map();
                for (const eb of prev.bars) { if (eb && eb.date) mergedMap.set(String(eb.date).slice(0, 10), eb); }
                let hasJump = false;
                if (!isIdxKey) {
                  for (const nb of incBars) {
                    const ob = mergedMap.get(nb.date);
                    if (ob && Number(ob.close) > 0 && Number(nb.close) > 0) {
                      if (Math.abs(Number(nb.close) - Number(ob.close)) / Number(ob.close) > 0.005) {
                        hasJump = true;
                        exdivConflicts.push({ secid: secidKey, date: nb.date, old_close: Number(ob.close), new_close: Number(nb.close) });
                        break;
                      }
                    }
                  }
                }
                if (hasJump) continue;
                for (const nb of incBars) mergedMap.set(nb.date, nb);
                const merged = Array.from(mergedMap.values()).sort((x, y) => x.date.localeCompare(y.date)).slice(-320);
                batchEntries.push([secidKey, { secid: secidKey, source: "pack_sync", adjusted: true, updated_ts: nowMs, bars: merged }]);
              }
            }
            if (batchEntries.length) {
              importedKlines = await HaoziPoolKlineIDB.putBatch(batchEntries);
            }
          }
        }
        if (b.l2_l4_snapshot && typeof b.l2_l4_snapshot === "object" && this.store) {
          this.store.radarCache = b.l2_l4_snapshot;
          try {
            if (typeof this.store.saveRadarCache === "function") await this.store.saveRadarCache(b.l2_l4_snapshot, true);
          } catch (_) {}
        }
        this._lastPoolPayload = null;
        this._lastPoolItems = null;
        this._lastPoolMeta = null;
        if (importedKlines > 0 || importedStocks > 0) {
          this._v26IdbBulkSnap = null;
          if (importedKlines > 0 && this.data) {
            if (this.data.klineCache) this.data.klineCache.clear();
            this.data._cacheEpoch = (this.data._cacheEpoch || 1) + 1;
          }
          try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
        }
        let gcRes = null;
        const chunkMeta = b.chunk && typeof b.chunk === "object" ? b.chunk : {};
        if (!chunkMeta.has_more) {
          const curSum = typeof HaoziPoolKlineIDB.summary === "function"
            ? await HaoziPoolKlineIDB.summary()
            : { count: await HaoziPoolKlineIDB.count(), totalBars: 0 };
          const curEstBytes = curSum.totalBars > 0
            ? (curSum.totalBars * 52 + curSum.count * 120)
            : (curSum.count * 16800);
          if (curEstBytes > 65 * 1048576) {
            gcRes = await this._v25RunPoolCacheGC(75.0, 65.0).catch(() => null);
          }
        }
        const _hadKlinesInput = Boolean(kbase && typeof kbase === "object" && Object.keys(kbase).length > 0);
        const st = await this.handleRequest("/api/pool_cache/status", "GET", null, signal);
        if (_hadKlinesInput && importedKlines <= 0 && !exdivConflicts.length) {
          return { ok: false, persisted: false, error: "本地持久存储写入失败（已写入 0 条K线）", imported_stocks: importedStocks, imported_klines: 0, gc: gcRes, status: st };
        }
        return { ok: true, persisted: true, imported_stocks: importedStocks, imported_klines: importedKlines, exdiv_conflicts: exdivConflicts, gc: gcRes, status: st };
      }
      if (pathname === "/api/cache/predownload/status" && m === "GET") {
        const ps = this._v316PredlState || { running: false, done: 0, total: 0, stage: "空闲" };
        return { ok: true, ...ps };
      }
      if ((pathname === "/api/cache/reset_keep_watchlist" || pathname === "/api/cache/predownload") && m === "POST") {
        const _runIosPredownload = async (includePoolRescan) => {
          const benchIds = ["1.000300", "0.399006", "1.000001", "1.000688", "1.511260", "1.518880"];
          const wlIds = Array.isArray(this.store && this.store.watchlist)
            ? this.store.watchlist.map((w) => String((w && w.secid) || "").trim()).filter(Boolean)
            : [];
          const targets = Array.from(new Set([...benchIds, ...wlIds]));
          this._v316PredlState = { running: true, done: 0, total: targets.length, stage: `正在补齐基准指数与 ${wlIds.length} 只自选股` };
          try {
            try { if (this.data && typeof this.data.getQuotes === "function" && targets.length) await this.data.getQuotes(targets.slice(0, 40), this.store.settings.data_source, null, true); } catch (_) {}
            let doneN = 0;
            for (const sid of targets) {
              try {
                if (this.data && typeof this.data.getKline === "function") {
                  await this.data.getKline(sid, this.store.settings.data_source, true, null);
                }
              } catch (_) {}
              doneN += 1;
              this._v316PredlState = { running: true, done: doneN, total: targets.length, stage: `已补齐 ${doneN}/${targets.length}（基准 + 自选）` };
            }
            if (includePoolRescan && typeof this._fetchDynamicCnPoolUniverse === "function") {
              this._fetchDynamicCnPoolUniverse(null, { forceRefresh: true }).catch(() => {});
            }
          } finally {
            this._v316PredlState = { running: false, done: targets.length, total: targets.length, stage: "基准与自选股补齐完成" };
          }
        };
        if (pathname === "/api/cache/predownload") {
          _runIosPredownload(Boolean(body && body.rescan)).catch(() => {});
          return { ok: true, started: true, stage: "后台正在自动补齐基准指数与自选股最新数据" };
        }
        // v31.6.0 反向白名单：严格保留自选股、皮肤主题与 reset_epoch，清空全部缓存与 Native 历史键
        const resetEpoch = Date.now();
        const keepLs = new Set(["hz_v91_scheme", "hz_v2022_skin_meta", "hz_theme", "hz_oled", "hz_watchlist", "v1020_oled_black", "haozi_v1020_oled_black", "hz_reset_epoch"]);
        try {
          if (typeof localStorage !== "undefined") {
            Object.keys(localStorage).forEach((k) => {
              if (!keepLs.has(k) && /^(hz[._-]|v15|v25|v970|intra|kline|radar|sim|exdiv)/i.test(k)) {
                try { localStorage.removeItem(k); } catch (_) {}
              }
            });
            localStorage.setItem("hz_cache_schema_ver", "31.8.1");
            localStorage.setItem("hz_reset_epoch", String(resetEpoch));
          }
        } catch (_) {}
        if (this.data) {
          if (this.data.klineCache) this.data.klineCache.clear();
          if (this.data.quoteCache) this.data.quoteCache.clear();
        }
        if (this._intraCache) this._intraCache.clear();
        this._lastPoolPayload = null;
        this._lastPoolItems = null;
        this._lastPoolMeta = null;
        _v25PoolDocMem = null;
        this._v26IdbBulkSnap = null;
        await HaoziPoolKlineIDB.clear();
        try { if (typeof window !== "undefined" && window.__v970OfflineCache && typeof window.__v970OfflineCache.clear === "function") await window.__v970OfflineCache.clear(); } catch (_) {}
        try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
        const _PURGE_NATIVE_KEYS = [
          "autopilot_state", "live_sim", "my_trades", "pool_snapshots",
          "fundamentals_lkg_v1", "profile_lkg_v1", "radar_daily_cache",
          "spark_cache", "v980_broker_fills", "v980_trade_journal",
        ];
        for (const nk of _PURGE_NATIVE_KEYS) {
          try { await Native.storageSet(nk, "null"); } catch (_) {}
        }
        if (this.store) {
          this.store.radarCache = null;
          if (this.store.settings && typeof this.store.settings === "object") {
            this.store.settings.reset_epoch = resetEpoch;
            try { await Native.storageSet("settings", JSON.stringify(this.store.settings)); } catch (_) {}
          }
          if (this.store.liveSim && typeof this.store.liveSim === "object") {
            this.store.liveSim.trades = [];
            this.store.liveSim.history = [];
            this.store.liveSim.equity_curve = [];
          }
          try { if (typeof this.saveStore === "function") await this.saveStore(); } catch (_) {}
        }
        const autoRebuild = body && body.auto_rebuild === false ? false : true;
        if (autoRebuild) _runIosPredownload(true).catch(() => {});
        const st = await this.handleRequest("/api/pool_cache/status", "GET", null, signal);
        return { ok: true, mode: "reset_keep_watchlist", watchlist_preserved: true, reset_epoch: resetEpoch, purged_native_keys: _PURGE_NATIVE_KEYS.length, rebuild_started: autoRebuild, status: st };
      }
      if (pathname === "/api/pool_cache/clear" && m === "POST") {
        const effMode = String((body && body.mode) || "full").trim().toLowerCase();
        const doRescan = Boolean(body && body.rescan);
        this._lastPoolPayload = null;
        this._lastPoolItems = null;
        this._lastPoolMeta = null;
        if (effMode === "delta") {
          try { localStorage.removeItem("hz_ios_proven_pool_v4_win55"); } catch (_) {}
          this._v26IdbBulkSnap = null;
          try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
          this._fetchDynamicCnPoolUniverse(null, { forceRefresh: true }).catch(() => {});
          const st = await this.handleRequest("/api/pool_cache/status", "GET", null, signal);
          return { ok: true, mode: "delta", cleared: false, rescan_started: true, status: st };
        }
        try { localStorage.removeItem(V25_POOL_CACHE_KEY); } catch (_) {}
        try { localStorage.removeItem("hz_v25_lkg_universe_v1"); } catch (_) {}
        try { localStorage.removeItem("hz_ios_proven_pool_v4_win55"); } catch (_) {}
        try { localStorage.removeItem("hz_v25_sync_cursor_v2"); } catch (_) {}
        try { localStorage.removeItem("hz_v25_pool_symbols_hash_v1"); } catch (_) {}
        try {
          if (typeof localStorage !== "undefined") {
            Object.keys(localStorage).forEach((k) => {
              if (k.startsWith("hz_v15_ios_today_cache_") || k === "hz_v15_ios_portfolio_cache") {
                try { localStorage.removeItem(k); } catch (_) {}
              }
            });
          }
        } catch (_) {}
        if (this.data && this.data.klineCache) this.data.klineCache.clear();
        _v25PoolDocMem = null;
        this._v26IdbBulkSnap = null;
        await HaoziPoolKlineIDB.clear();
        try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
        if (this.store) {
          this.store.radarCache = null;
          try { await Native.storageSet("radar_daily_cache", "null"); } catch (_) {}
        }
        let rescanStarted = false;
        if (doRescan) {
          rescanStarted = true;
          this._fetchDynamicCnPoolUniverse(null, { forceRefresh: true }).catch(() => {});
        }
        const st = await this.handleRequest("/api/pool_cache/status", "GET", null, signal);
        return { ok: true, mode: "full", cleared: true, rescan_started: rescanStarted, status: st };
      }
      if (pathname === "/api/cockpit/today") {
        try {
          if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
          const apSt = (this._apState && typeof this._apState === "object") ? this._apState : {};
          const apCap = (Number.isFinite(Number(apSt.total_capital)) && apSt.total_capital !== null && apSt.total_capital !== "" && typeof apSt.total_capital !== "boolean") ? Number(apSt.total_capital) : 200000;
          const apCash = Number(apSt.cash !== undefined ? apSt.cash : apCap);
          const apHolds = Array.isArray(apSt.holdings) ? apSt.holdings : [];
          const rawEng = String(qs.get("engine") || qs.get("mode") || "u1_barbell_v23").toLowerCase();
          const eng = rawEng === "stock_f1" ? "stock_f1" : (rawEng === "autopilot" ? "autopilot" : "u1_barbell_v23");
          const capQ = Number(qs.get("capital"));
          const effCap = (Number.isFinite(capQ) && capQ >= 10000 && capQ <= 1e9) ? capQ : apCap;
          const forceRef = qs.get("refresh") === "1";
          let weatherLbl = "大盘观察中 · 均衡应对", weatherTone = "neutral", targetPct = 60, l1Deg = false, degWarn = "";
          let trinityGates = null, regimeCode = "IDLE";
          try {
            const r6Cached = (this.store && this.store.radarCache) || null;
            const mm = (r6Cached && (r6Cached.market_m || r6Cached.market_filter)) || null;
            if (mm && typeof mm === "object") {
              if (mm.trinity_gates && typeof mm.trinity_gates === "object") trinityGates = mm.trinity_gates;
              const rc = String(mm.regime_code || "").toUpperCase();
              if (rc === "ATTACK") { regimeCode = rc; weatherLbl = "大盘晴朗 · 双核进攻"; weatherTone = "ok"; targetPct = 90; }
              else if (rc === "HALF") { regimeCode = rc; weatherLbl = "结构分化 · 控仓精选"; weatherTone = "neutral"; targetPct = 55; }
              else if (rc === "WARN_DAY1") { regimeCode = rc; weatherLbl = "首日防抖 · 暂停新买守持仓"; weatherTone = "warn"; targetPct = 35; }
              else if (rc === "MELTDOWN") { regimeCode = rc; weatherLbl = "弱市熔断 · 激活防守保护"; weatherTone = "warn"; targetPct = 15; }
              try {
                const _u1DynTgt = Number(window && window.__hzLastU1Portfolio && window.__hzLastU1Portfolio.macro_dashboard && window.__hzLastU1Portfolio.macro_dashboard.target_exposure_pct);
                if (Number.isFinite(_u1DynTgt) && _u1DynTgt >= 0 && _u1DynTgt <= 100) targetPct = Math.round(_u1DynTgt);
              } catch (_) {}
            }
          } catch (_) {}
          let smart = null, rebal = { orders: [], remaining_cash: apCash, remaining_cash_pct: 100, est_fee_yuan: 0, copy_text: "", skipped_notes: [] };
          if (eng === "stock_f1") {
            const rawKQ = qs.get("k");
            const parsedKQ = (rawKQ !== null && rawKQ !== "") ? Math.round(Number(rawKQ)) : (effCap < 50000 ? 5 : 20);
            const kQ = (Number.isFinite(parsedKQ) && parsedKQ >= 1 && parsedKQ <= 100) ? parsedKQ : (effCap < 50000 ? 5 : 20);
            const fr = await this.handleRequest(`/api/rotation_plan?engine=stock_f1&profile=broad&capital=${encodeURIComponent(effCap)}&k=${kQ}&l1_soft_switch=1${forceRef ? "&refresh=1" : ""}`, "GET", null, signal);
            smart = fr && fr.smart_v14 ? fr.smart_v14 : null;
            rebal = (fr && fr.rebalance) || rebal;
            this._hydrateProvenPool();
            if (rebal && Array.isArray(rebal.orders)) {
              const _pMapF1 = new Map(); for (const _pi of (this._lastPoolItems || [])) { if (_pi && _pi.secid) _pMapF1.set(_pi.secid, _pi); if (_pi && _pi.code) _pMapF1.set(_pi.code, _pi); }
              let _rejF1 = 0, _odF1 = 0; const _keptF1 = [];
              for (const _fo of rebal.orders) { if (_fo && _fo.action === "BUY") { const _fcd = String(_fo.secid || _fo.code || "").trim(), _fs = _fcd.includes(".") ? _fcd.split(".")[1] : _fcd; let _pr = _pMapF1.get(_fcd) || _pMapF1.get(_fs); if (!_pr && !(this._lastPoolRejected instanceof Map && (this._lastPoolRejected.has(_fcd) || this._lastPoolRejected.has(_fs))) && _odF1 < 6) { _odF1++; const _evF1 = await this._evalOneProvenOnDemand(_fcd, _fs, _fo.name || _fs, "", signal); if (_evF1 && _evF1.passed) _pr = Object.assign({}, _evF1.rec || {}, { proven_badge: _evF1.proven_badge }); } if (!_pr) { _rejF1++; continue; } _keptF1.push(Object.assign({}, _fo, { strategy_proven: true, proven_badge: _pr.proven_badge || "" })); } else _keptF1.push(_fo); }
              rebal = Object.assign({}, rebal, { orders: _keptF1 });
              if (_rejF1 > 0) rebal.skipped_notes = (Array.isArray(rebal.skipped_notes) ? rebal.skipped_notes : []).concat([`已按严苛胜率/盈利白名单拦截 ${_rejF1} 只未达标候选股`]);
            }
            l1Deg = Boolean(fr && fr.l1_degraded);
            degWarn = String((fr && fr.degraded_warning) || "");
            targetPct = Math.round(Number((fr && fr.equity_budget) || 0.6) * 100);
            weatherLbl = `强股轮动 · 建议仓位 ${targetPct}%`;
            weatherTone = targetPct >= 80 ? "ok" : (targetPct <= 40 ? "warn" : "neutral");
          } else if (eng === "u1_barbell_v23") {
            smart = { state_code: "HOLD_PROFIT_OR_NORMAL", badge_label: "U1 组合同步中", headline: "正在同步 U1 趋势组合信号", plain_reason: "按 U1 双核与宏观宽度生成今日建议", defense_line: "跌破个股止损线果断离场", urgency: "normal" };
          } else {
            const ap = await this.handleRequest(`/api/autopilot/plan${forceRef ? "?refresh=1" : ""}`, "GET", null, signal);
            const mv = (ap && ap.market_verdict) || {};
            if (mv.trinity_gates && typeof mv.trinity_gates === "object") trinityGates = mv.trinity_gates;
            if (mv.regime_code) regimeCode = String(mv.regime_code).toUpperCase();
            weatherLbl = mv.headline || mv.title || weatherLbl;
            weatherTone = mv.level === "attack" ? "ok" : (mv.level === "warn" || mv.level === "meltdown" ? "warn" : "neutral");
            targetPct = Number(mv.target_pct || targetPct || 60);
            const ords = [];
            ((ap && ap.sell_orders) || []).forEach((s) => { const _cd = s.secid || s.code || ""; const _pS = parseSecid(_cd); const _isCr = _pS.region === "CRYPTO"; const _rawSh = Number(s.sell_shares != null ? s.sell_shares : (s.shares || 0)); const _sh = roundSharesForSecid(_rawSh, _pS); const _px = Number(s.current_price != null ? s.current_price : (s.price || 0)); const _unit = _isCr ? "枚" : "股"; ords.push({ action: "SELL", code: _cd, name: s.name || "", price: _px, delta_shares: -_sh, est_amount: Math.round(_sh * _px * 100) / 100, action_label: `卖出 ${_sh} ${_unit}`, target_weight_pct: 0, reason: String(s.reason || "") }); });
            ((ap && ap.buy_orders) || []).filter((b) => parseSecid((b && (b.secid || b.code)) || "").region === "CN").forEach((b) => { const _cd = b.secid || b.code || ""; const _rawSh = Number(b.buy_shares != null ? b.buy_shares : (b.shares || 0)); const _sh = Math.round(_rawSh); const _px = Number(b.ref_price != null ? b.ref_price : (b.price || 0)); ords.push({ action: "BUY", code: _cd, name: b.name || "", price: _px, delta_shares: _sh, est_amount: Math.round(_sh * _px * 100) / 100, action_label: `买入 ${_sh} 股`, target_weight_pct: Number(b.weight_pct || 0), stop_price: b.init_stop_price != null ? b.init_stop_price : b.stop_price, max_chase_price: b.max_chase_price != null ? b.max_chase_price : null, reason: String(b.reason || ""), timing_tier: String(b.timing_tier || "FRESH_BUY"), timing_label: String(b.timing_label || ""), strategy_proven: Boolean(b.strategy_proven), proven_badge: String(b.proven_badge || ""), best_label: String(b.best_label || ""), total_return_pct: b.total_return_pct, win_rate_pct: b.win_rate_pct, excess_vs_bh_pct: b.excess_vs_bh_pct, weather_score: b.weather_score ?? null, weather_alignment: String(b.weather_alignment || ""), caution_breakout: Boolean(b.caution_breakout), weather_warning: String(b.weather_warning || "") }); });
            rebal.orders = ords;
            if (ap && Array.isArray(ap.skipped_unproven) && ap.skipped_unproven.length) {
              rebal.skipped_notes = (Array.isArray(rebal.skipped_notes) ? rebal.skipped_notes : []).concat([`已按统一选股标准排除 ${ap.skipped_unproven.length} 只历史策略战绩不佳、失灵或未达显著盈利门槛的候选股`]);
            }
            smart = {
              state_code: ords.length ? "PLAN_BUY_T1" : "HOLD_PROFIT_OR_NORMAL",
              badge_label: ords.length ? `今日 ${ords.length} 笔建议` : "安心持仓",
              headline: ords.length ? `U1 双核盯盘共 ${ords.length} 笔操作建议` : "今日无需调仓，守好现有持仓止损线即可",
              plain_reason: mv.sub || "按 U1 双核（双核驭波 / 磐石稳趋）实时信号生成，先卖腾出现金再按整手买入。",
              defense_line: "跌破个股止损线果断离场，盈利超 18% 可一键上移止损保本",
              urgency: ords.length ? "action" : "normal",
            };
          }
          const ckSids = Array.from(new Set(apHolds.map((h) => {
            const rk = String((h && (h.secid || h.code)) || "").trim();
            return rk ? (parseSecid(rk).secid || rk) : "";
          }).filter(Boolean)));
          const ckQmap = ckSids.length ? await this.data.getQuotes(ckSids, this.store.settings.data_source, signal, false).catch(() => ({})) : {};
          let ckMv = 0;
          const prevH = [];
          const heldKeys = new Set();
          const heldSectorMv = {};
          for (const h of apHolds) {
            if (!h || !(h.secid || h.code)) continue;
            const rawHsid = String(h.secid || h.code).trim();
            const parsedH = parseSecid(rawHsid);
            const hsid = parsedH.secid || rawHsid;
            const hcd = String(h.code || parsedH.code || hsid.split(".").pop()).trim().toUpperCase();
            const hq = ckQmap[hsid] || ckQmap[rawHsid] || {};
            const qpx = Number(hq.price);
            const hc = Number(h.entry_price || 0);
            const hpLive = Number.isFinite(qpx) && qpx > 0;
            const hp = hpLive ? qpx : (Number.isFinite(hc) && hc > 0 ? hc : 0);
            const hsh = roundSharesForSecid(h.shares, parsedH);
            const hfx = toPosNum(h.fx_rate, fxRateToCny(h.currency || currencyOfSecid(hsid, parsedH.region)));
            const hmv = hp * hsh * hfx;
            ckMv += hmv;
            if (hsh > 0) {
              heldKeys.add(hsid.toUpperCase());
              if (hcd) heldKeys.add(hcd);
              const hSec = resolveHoldingSector(Object.assign({}, h, { secid: hsid, code: hcd }));
              heldSectorMv[hSec] = (heldSectorMv[hSec] || 0) + hmv;
            }
            const pk = Math.max(Number(h.peak_price || 0), hp, hc);
            const isDefPrev = (hcd === "511260" || hcd === "518880");
            const autoHs = (!isDefPrev && hc > 0) ? Math.round(Math.max(hc * 0.93, pk * 0.92) * 1000) / 1000 : 0;
            const hs = Number(h.stop_price) > 0 ? Number(h.stop_price) : autoHs;
            const pnlP = (hc > 0 && hp > 0) ? Math.round(((hp / hc) - 1) * 10000) / 100 : 0;
            const bufP = (hpLive && hp > 0 && hs > 0) ? Math.round(((hp - hs) / hp) * 10000) / 100 : null;
            const lampPrev = !hpLive ? "UNKNOWN" : ((hs > 0 && hp <= hs) ? "TRIGGERED" : ((hs > 0 && bufP != null && bufP <= 2.5) ? "WARN" : "SAFE"));
            prevH.push({ secid: hsid, name: String(hq.name || h.name || hsid), shares: hsh, entry_price: hc, price: hp, pnl_pct: pnlP, stop_price: hs, stop_buffer_pct: bufP, lamp: lampPrev });
          }
          const _lampRankIos = { TRIGGERED: 0, WARN: 1, UNKNOWN: 2, SAFE: 3 };
          prevH.sort((a, b) => ((_lampRankIos[a.lamp] ?? 2) - (_lampRankIos[b.lamp] ?? 2)) || ((a.stop_buffer_pct ?? 999) - (b.stop_buffer_pct ?? 999)));
          if (prevH.length > 6) prevH.length = 6;
          const ckTotalEq = (apCash + ckMv) > 0 ? (apCash + ckMv) : effCap;
          const allOrds = (Array.isArray(rebal.orders) ? rebal.orders : []).map((o) => {
            const oo = Object.assign({}, o);
            const opx = Number(oo.price || 0);
            if (oo.action === "BUY" && Number.isFinite(opx) && opx > 0) {
              const _oDefCd = String(oo.code || oo.secid || "").replace(/^[01]\./, "").trim();
              if (!oo.stop_price && _oDefCd !== "511260" && _oDefCd !== "518880") oo.stop_price = Math.round(opx * 0.93 * 1000) / 1000;
              if (!oo.max_chase_price) oo.max_chase_price = Math.round(opx * 1.03 * 1000) / 1000;
              if (!oo.reason) {
                const twp = Number(oo.target_weight_pct || 0);
                oo.reason = twp > 0 ? `目标仓位 ${twp.toFixed(0)}% · 按策略轮动买入` : "策略信号触发买入";
              }
              const ordRawId = String(oo.secid || oo.code || "").trim();
              const parsedOrd = parseSecid(ordRawId);
              const ordSid = parsedOrd.secid || ordRawId;
              const ordCd = String(parsedOrd.code || ordSid.split(".").pop()).trim().toUpperCase();
              oo.atr_risk_sizing = computeAtrRiskSizing(ckTotalEq, opx, oo.stop_price, ordSid, 0.01);
              const alreadyHeld = heldKeys.has(ordSid.toUpperCase()) || (ordCd && heldKeys.has(ordCd));
              const ordSector = resolveHoldingSector(Object.assign({}, oo, { secid: ordSid, code: ordCd }));
              const secMv = Number(heldSectorMv[ordSector] || 0);
              const curSecPct = ckMv > 0 ? Math.round((secMv / ckMv) * 10000) / 100 : 0;
              const sectorWarn = curSecPct >= 35;
              if (alreadyHeld || sectorWarn) {
                const types = [];
                const msgs = [];
                if (alreadyHeld) { types.push("ALREADY_HELD"); msgs.push("账户已持有该标的，注意避免重复加仓"); }
                if (sectorWarn) { types.push("SECTOR_CONCENTRATION"); msgs.push(`同行业「${ordSector}」当前持仓占比已达 ${curSecPct.toFixed(1)}%（≥35%）`); }
                oo.conflict_warning = {
                  level: "WARN",
                  types,
                  already_held: alreadyHeld,
                  sector: ordSector,
                  sector_pct: curSecPct,
                  message: msgs.join("；"),
                };
              } else {
                oo.conflict_warning = null;
              }
            }
            return oo;
          });
          const _todayRes = {
            ok: true, version: VERSION, active_engine: eng,
            session_meta: getCnSessionMeta(),
            market_weather: Object.assign(
              { label: weatherLbl, tone: weatherTone, target_pct: targetPct, regime_code: regimeCode, trinity_gates: trinityGates || {}, anti_jitter_mode: "fast_defense_2d_confirm" },
              (() => { const sm = getCnSessionMeta(); return { session_phase: sm.session_phase, session_label: sm.session_label, as_of_time: sm.as_of_time, trading_date: sm.trading_date }; })()
            ),
            account: { total_capital: effCap, cash: apCash, market_value: Math.round(ckMv * 100) / 100, total_equity: Math.round((apCash + ckMv) * 100) / 100, holdings_count: apHolds.length, max_slots: Number(apSt.max_slots || 4) },
            smart_v14: smart,
            actions: { sell: allOrds.filter((o) => o.action === "SELL"), buy: allOrds.filter((o) => o.action === "BUY"), hold: allOrds.filter((o) => o.action === "HOLD"), remaining_cash: Number(rebal.remaining_cash || 0), remaining_cash_pct: Number(rebal.remaining_cash_pct || 0), est_fee_yuan: Number(rebal.est_fee_yuan || 0), copy_text: String(rebal.copy_text || ""), skipped_notes: Array.isArray(rebal.skipped_notes) ? rebal.skipped_notes : [] },
            holdings_preview: prevH, l1_degraded: l1Deg, degraded_warning: degWarn,
            ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
          };
          // v25.3.1: Record daily NAV snapshot on Today open so 21d PortVol20 series accumulates even without opening Holdings
          try {
            if (_todayRes.account && Number(_todayRes.account.total_equity) > 0) {
              const _todayTwrrPct = computeApTwrrPct(apSt, _todayRes.account.total_equity);
              const _navTd = (_todayRes.session_meta && _todayRes.session_meta.trading_date) ? String(_todayRes.session_meta.trading_date).slice(0, 10) : localDateStr();
              if (recordDailyNavSnapshot(apSt, _todayRes.account.total_equity, _todayRes.account.cash, _todayRes.account.market_value, _navTd, _todayTwrrPct)) {
                if (typeof this._saveAutopilotState === "function") { this._saveAutopilotState().catch(() => {}); }
              }
            }
          } catch (_) {}
          if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.enrichToday === "function") {
            try {
              await window.HaoziU1Engine.enrichToday(this, _todayRes, qs, signal);
            } catch (_u1Err) {
              _todayRes.u1_error = true;
              _todayRes.degraded_warning = (_u1Err && _u1Err.message) ? `U1 趋势组合计算异常：${_u1Err.message}` : "U1 趋势组合计算暂未完成，请点击刷新重试";
            }
          }
          return _todayRes;
        } catch (e) {
          return { ok: false, error: "今日建议计算繁忙，请稍后重试" };
        }
      }
      if (pathname === "/api/portfolio/unified") {
        try {
          if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
          if (this._apLoadFailed) {
            return { ok: false, load_failed: true, error: "暂时无法读取本地档案，请重试" };
          }
          const apSt = (this._apState && typeof this._apState === "object") ? this._apState : {};
          const _rawUnifiedCap = (Number.isFinite(Number(apSt.total_capital)) && apSt.total_capital !== null && apSt.total_capital !== "" && typeof apSt.total_capital !== "boolean") ? Number(apSt.total_capital) : NaN;
          const totalCap = Number.isFinite(_rawUnifiedCap) ? Math.max(0, _rawUnifiedCap) : 200000;
          const _rawUnifiedInitCap = (Number.isFinite(Number(apSt.initial_capital)) && apSt.initial_capital !== null && apSt.initial_capital !== "" && typeof apSt.initial_capital !== "boolean") ? Number(apSt.initial_capital) : NaN;
          const origInitCap = Number.isFinite(_rawUnifiedInitCap) ? Math.max(0, _rawUnifiedInitCap) : totalCap;
          const cash = Number(apSt.cash !== undefined ? apSt.cash : totalCap);
          const peakEq = Number(apSt.peak_equity || totalCap);
          const holds = Array.isArray(apSt.holdings) ? apSt.holdings : [];
          const sids = Array.from(new Set(holds.map((h) => parseSecid(String((h && h.secid) || "")).secid).filter(Boolean)));
          const qmap = sids.length ? await this.data.getQuotes(sids, this.store.settings.data_source, signal, false).catch(() => ({})) : {};
          const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
          const round3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
          let mktVal = 0, todayPnl = 0;
          const positions = [], sentinelItems = [];
          for (const h of holds) {
            if (!h || !h.secid || !(Number(h.shares || 0) > 0)) continue;
            const parsedH = parseSecid(String(h.secid));
            const sid = parsedH.secid || String(h.secid);
            const q = qmap[sid] || qmap[String(h.secid)] || {};
            const qpx = Number(q.price);
            const pxLive = Number.isFinite(qpx) && qpx > 0;
            const cost = (Number.isFinite(Number(h.entry_price)) && Number(h.entry_price) > 0) ? Number(h.entry_price) : 0;
            const px = pxLive ? qpx : cost;
            const qpc = Number(q.prev_close);
            const prevC = (Number.isFinite(qpc) && qpc > 0) ? qpc : px;
            const pk = Math.max(Number(h.peak_price || 0), px, cost);
            // v31.3.0 #26: Defensive ETFs (511260/518880) are exempt from automatic equity stop-loss sentinel
            const isDefEtf = (parsedH.code === "511260" || parsedH.code === "518880");
            const autoStop = (!isDefEtf && cost > 0) ? roundAdaptivePrice(Math.max(cost * 0.93, pk * 0.92)) : 0;
            const stop = Number(h.stop_price || 0) > 0 ? Number(h.stop_price) : autoStop;
            const sh = roundSharesForSecid(h.shares, parsedH);
            const ccy = String(h.currency || currencyOfSecid(sid, parsedH.region) || "CNY").toUpperCase();
            const fx = fxRateToCny(ccy);
            const entryFx = toPosNum(h.entry_fx_rate, toPosNum(h.fx_rate, fx));
            const ccySym = ccy === "USD" ? "$" : (ccy === "HKD" ? "HK$" : "¥");
            const mv = px * sh * fx; mktVal += mv;
            const tpnl = (pxLive && prevC > 0 && px > 0) ? (px - prevC) * sh * fx : 0; todayPnl += tpnl;
            const pnl = (cost > 0 && px > 0) ? (px * fx - cost * entryFx) * sh : 0;
            const localPnlPct = (cost > 0 && px > 0) ? Math.round(((px / cost) - 1) * 10000) / 100 : 0;
            const cnyPnlPct = (cost > 0 && px > 0 && entryFx > 0) ? Math.round((((px * fx) / (cost * entryFx)) - 1) * 10000) / 100 : localPnlPct;
            const fxPnlPct = Math.round((cnyPnlPct - localPnlPct) * 100) / 100;
            // v31.3.0 #26: Missing live quote -> UNKNOWN lamp (never fake SAFE); defensive ETFs without custom stop stay SAFE when live
            const bufPct = (pxLive && px > 0 && stop > 0) ? Math.round(((px - stop) / px) * 10000) / 100 : null;
            const lamp = !pxLive
              ? "UNKNOWN"
              : ((stop > 0 && px <= stop) ? "TRIGGERED" : ((stop > 0 && bufPct != null && bufPct <= 2.5) ? "WARN" : "SAFE"));
            const lock18Stop = cost > 0 ? roundAdaptivePrice(cost * 1.012) : 0;
            const nm = String(q.name || h.name || sid);
            const stratMode = String(h.strategy_mode || h.mode || apSt.strategy_mode || "d14a");
            const srcTag = String(q.source || h.source || this.data.activeSource || "local");
            const rec = {
              secid: sid,
              code: parseSecid(sid).code,
              name: nm,
              sector: resolveHoldingSector(Object.assign({}, h, { secid: sid, name: nm })),
              shares: sh,
              avg_cost: roundAdaptivePrice(cost),
              price: roundAdaptivePrice(px),
              peak_price: roundAdaptivePrice(pk),
              market_value: round2(mv),
              pnl: round2(pnl),
              pnl_pct: localPnlPct,
              cny_pnl_pct: cnyPnlPct,
              local_pnl_pct: localPnlPct,
              fx_pnl_pct: fxPnlPct,
              today_pnl: round2(tpnl),
              stop_price: roundAdaptivePrice(stop),
              stop_buffer_pct: bufPct,
              lamp,
              strategy_mode: stratMode,
              source: srcTag,
              entry_date: h.entry_date ? String(h.entry_date).slice(0, 10) : null,
              last_buy_date: h.last_buy_date ? String(h.last_buy_date).slice(0, 10) : (h.entry_date ? String(h.entry_date).slice(0, 10) : null),
              currency: ccy,
              fx_rate: fx,
              entry_fx_rate: entryFx,
              tp12_hit: localPnlPct >= 12,
              lock18_hit: localPnlPct >= 18 && stop < lock18Stop,
              tp25_hit: localPnlPct >= 25,
              lock18_stop: lock18Stop,
            };
            positions.push(rec);
            if (lamp === "TRIGGERED") sentinelItems.push({ level: "P0", secid: sid, name: nm, title: `${nm} 已跌破止损线（${ccySym}${fmtAdaptivePrice(rec.stop_price)}）`, detail: `现价 ${ccySym}${fmtAdaptivePrice(rec.price)}，建议按纪律执行卖出防守。`, action: "sell" });
            else if (lamp === "WARN") sentinelItems.push({ level: "P1", secid: sid, name: nm, title: `${nm} 距止损仅 ${bufPct.toFixed(1)}%`, detail: `现价 ${ccySym}${fmtAdaptivePrice(rec.price)}，止损线 ${ccySym}${fmtAdaptivePrice(rec.stop_price)}，已自动加密关注。`, action: "view" });
            else if (rec.lock18_hit) sentinelItems.push({ level: "P2", secid: sid, name: nm, title: `${nm} 浮盈 +${localPnlPct.toFixed(1)}%，可锁定保本`, detail: `一键将止损上移至 ${ccySym}${fmtAdaptivePrice(lock18Stop)}，保住本金和手续费。`, action: "lock_breakeven" });
          }
          const _lampRank = { TRIGGERED: 0, WARN: 1, UNKNOWN: 2, SAFE: 3 };
          positions.sort((a, b) => {
            const ra = _lampRank[a.lamp] ?? 9;
            const rb = _lampRank[b.lamp] ?? 9;
            if (ra !== rb) return ra - rb;
            return (a.stop_buffer_pct != null ? Number(a.stop_buffer_pct) : 999) - (b.stop_buffer_pct != null ? Number(b.stop_buffer_pct) : 999);
          });
          const totEq = cash + mktVal;
          const totPnl = totEq - totalCap;
          const totPnlPct = totalCap > 0 ? Math.round((totPnl / totalCap) * 10000) / 100 : 0;
          const todayPct = totEq > 0 ? Math.round((todayPnl / Math.max(totEq - todayPnl, 1)) * 10000) / 100 : 0;
          let _peakDirty = false;
          if (this._apState && totEq > peakEq + 1e-6) { this._apState.peak_equity = Math.round(totEq * 100) / 100; _peakDirty = true; }
          const ddPct = Math.round(((totEq / Math.max(peakEq, totEq, 1)) - 1) * 10000) / 100;
          const cfs = Array.isArray(apSt.cashflows) ? apSt.cashflows : [];
          const netInflow = Math.round(cfs.reduce((s, f) => s + Number(f.amount || 0) * (f.type === "deposit" ? 1 : -1), 0) * 100) / 100;
          const thList = Array.isArray(apSt.trade_history) ? apSt.trade_history.slice(-500).reverse() : [];
          const wlCnt = (this.store && Array.isArray(this.store.watchlist)) ? this.store.watchlist.length : 0;
          const twrrPct = computeApTwrrPct(apSt, totEq);
          const _navDirty = Boolean(!this._apIsFresh && this._apState && recordDailyNavSnapshot(this._apState, totEq, cash, mktVal, localDateStr(), twrrPct));
          if (!this._apIsFresh && (_navDirty || _peakDirty) && typeof this._saveAutopilotState === "function") await this._saveAutopilotState(this._apState).catch(() => {});
          const _rawNav = Array.isArray(apSt.daily_nav_series) ? apSt.daily_nav_series.slice(-180) : [];
          const _baseEq = _rawNav.length ? (Number(_rawNav[0].equity || _rawNav[0].total_equity || 0) || 1) : 1;
          const _baseNav = _rawNav.length && Number.isFinite(Number(_rawNav[0].nav)) && Number(_rawNav[0].nav) > 0 ? Number(_rawNav[0].nav) : 0;
          const _baseDt = _rawNav.length ? String(_rawNav[0].date || "").slice(0, 10) : "";
          const _baseHs = _rawNav.length ? Number(_rawNav[0].bench_hs300 || 0) : 0;
          const _baseCyb = _rawNav.length ? Number(_rawNav[0].bench_cyb || 0) : 0;
          const dailyNavSeries = _rawNav.map((pt) => {
            const eq = Number(pt.equity != null ? pt.equity : (pt.total_equity || _baseEq));
            const ptNav = Number(pt.nav), ptDt = String(pt.date || "").slice(0, 10);
            const _cfAdj = (!Number.isFinite(ptNav) || !(ptNav > 0) || !(_baseNav > 0)) ? cfs.reduce((s, f) => { const fd = String(f.date || "").slice(0, 10); return (fd > _baseDt && fd <= ptDt) ? (s + Number(f.amount || 0) * (f.type === "deposit" ? 1 : -1)) : s; }, 0) : 0;
            const navPctVal = (_baseNav > 0 && Number.isFinite(ptNav) && ptNav > 0) ? Math.round(((ptNav / _baseNav) - 1) * 10000) / 100 : Math.round((((eq - _cfAdj) / _baseEq) - 1) * 10000) / 100;
            return {
              ...pt,
              nav_pct: navPctVal,
              bench_hs300_pct: _baseHs > 0 && Number(pt.bench_hs300 || 0) > 0 ? Math.round(((Number(pt.bench_hs300) / _baseHs) - 1) * 10000) / 100 : (pt.bench_hs300_pct ?? null),
              bench_cyb_pct: _baseCyb > 0 && Number(pt.bench_cyb || 0) > 0 ? Math.round(((Number(pt.bench_cyb) / _baseCyb) - 1) * 10000) / 100 : (pt.bench_cyb_pct ?? null),
            };
          });
          const diagKlineMap = this._collectCachedKlines(positions.map((p) => p.secid));
          const portfolioDiagnostics = computePortfolioDiagnostics(positions, diagKlineMap);
          const _pfRes = {
            ok: true, version: VERSION,
            capital_configured: Boolean(!this._apIsFresh || positions.length > 0 || thList.length > 0 || cfs.length > 0),
            account: { total_equity: Math.round(totEq * 100) / 100, total_capital: totalCap, initial_capital: origInitCap, cash: Math.round(cash * 100) / 100, market_value: Math.round(mktVal * 100) / 100, today_pnl: Math.round(todayPnl * 100) / 100, today_pnl_pct: todayPct, total_pnl: Math.round(totPnl * 100) / 100, total_pnl_pct: totPnlPct, twrr_pct: twrrPct, drawdown_pct: ddPct, brake_limit_pct: -Number(apSt.drawdown_brake_pct || 12) },
            session_meta: getCnSessionMeta(),
            positions,
            trade_history: thList,
            daily_nav_series: dailyNavSeries,
            portfolio_diagnostics: portfolioDiagnostics,
            watchlist_count: wlCnt,
            cashflow_summary: { net_inflow: netInflow, count: cfs.length, recent: cfs.slice(-10).reverse() },
            sentinel: (() => {
              const hasDanger = positions.some((p) => p.lamp === "TRIGGERED" || p.lamp === "WARN");
              return {
                running: Boolean(this.monitorRunning),
                status_label: this.monitorRunning
                  ? (hasDanger ? "高危加密盯盘中（15秒）" : "盘中自动盯盘中")
                  : (positions.length ? "已就绪 · 有持仓自动开启" : "空仓待机"),
                cadence_sec: hasDanger ? 15 : 30,
                urgent_count: sentinelItems.filter((x) => x.level !== "P2").length,
                items: sentinelItems,
              };
            })(),
            ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
          };
          if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.enrichHoldings === "function") await window.HaoziU1Engine.enrichHoldings(this, _pfRes, qs, signal).catch(() => {});
          return _pfRes;
        } catch (e) {
          return { ok: false, error: "读取持仓账本失败" };
        }
      }
      if (pathname === "/api/portfolio/quick_trade" && m === "POST") {
        const _tagQtFb = (obj) => (pcFallbackReason && obj && typeof obj === "object"
          ? Object.assign(obj, { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason })
          : obj);
        try {
          const b = body || {};
          const side = String(b.side || "buy").toLowerCase();
          const _isIndexRealLedgerBlocked = (rawSid) => {
            const sn = parseSecid(String(rawSid || "").trim()).secid || String(rawSid || "").trim();
            return /^(1\.000\d{3}|0\.399\d{3}|100\.[A-Za-z0-9._-]+|124\.HSTECH)$/i.test(sn);
          };
          if (side === "set_capital") {
            const nc = Number(b.total_capital || 0);
            if (typeof b.total_capital === "boolean" || !Number.isFinite(nc) || nc < 10000 || nc > 1e9) return { ok: false, error: "总资金须为 10,000 至 10 亿之间的有效数字" };
            const r = await this.updateAutopilotConfig({ total_capital: nc }, signal);
            if (r && r.ok === false) return r;
            return _tagQtFb({ ok: true, result: r });
          }
          if (side === "deposit" || side === "withdraw") {
            const amt = Number(b.amount || 0);
            if (typeof b.amount === "boolean" || !Number.isFinite(amt) || amt <= 0 || amt > 1e9) return { ok: false, error: "请输入有效的出入金金额（单笔上限 10 亿）" };
            return await this._withApStateLock(async () => {
              if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
              const readCap = (stObj) => {
                const rawC = stObj && stObj.total_capital != null && stObj.total_capital !== "" && typeof stObj.total_capital !== "boolean" ? Number(stObj.total_capital) : NaN;
                return Number.isFinite(rawC) ? Math.max(0, rawC) : 200000;
              };
              const readCash = (stObj, fallbackCap) => {
                const rawC = stObj && stObj.cash != null && stObj.cash !== "" && typeof stObj.cash !== "boolean" ? Number(stObj.cash) : NaN;
                return Number.isFinite(rawC) ? Math.max(0, rawC) : fallbackCap;
              };
              const preCap = readCap(this._apState);
              const preCash = readCash(this._apState, preCap);
              if (side === "withdraw" && amt > preCash + 1e-6) return { ok: false, error: `可用现金不足（当前可用 ¥${Math.round(preCash).toLocaleString()}）` };
              const delta = side === "deposit" ? amt : -amt;
              if (preCash + delta > 1e9 || preCap + delta > 1e9) return { ok: false, error: "账户总资金上限为 10 亿元" };
              const _cfH0 = Array.isArray(this._apState && this._apState.holdings) ? this._apState.holdings : [];
              const _cfSids = Array.from(new Set(_cfH0.map((h) => (h && h.secid ? parseSecid(h.secid).secid : "")).filter(Boolean)));
              const _cfQm = _cfSids.length ? await this.data.getQuotes(_cfSids, this.store.settings.data_source, signal, false).catch(() => ({})) : {};
              // Sprint 5 P0: Re-read latest cash/total_capital/holdings after await getQuotes to eliminate TOCTOU / Lost Update
              const curCap = readCap(this._apState);
              const curCash = readCash(this._apState, curCap);
              if (side === "withdraw" && amt > curCash + 1e-6) return { ok: false, error: `可用现金不足（当前可用 ¥${Math.round(curCash).toLocaleString()}）` };
              if (curCash + delta > 1e9 || curCap + delta > 1e9) return { ok: false, error: "账户总资金上限为 10 亿元" };
              // v31.8.1 P0-4: Clone _apState before mutating; only commit to memory after storageSet succeeds
              const _cfDraft = JSON.parse(JSON.stringify(this._apState));
              if (_cfDraft.initial_capital == null || !Number.isFinite(Number(_cfDraft.initial_capital))) {
                _cfDraft.initial_capital = curCap;
              }
              const _cfH = Array.isArray(_cfDraft.holdings) ? _cfDraft.holdings : [];
              const _cfMv = _cfH.reduce((s, h) => {
                if (!h) return s;
                const rawSid = String(h.secid || h.code || "").trim();
                const parsedCf = rawSid ? parseSecid(rawSid) : { secid: "", region: "" };
                const normSid = parsedCf.secid || rawSid;
                const qpx = Number((_cfQm[normSid] || _cfQm[h.secid] || _cfQm[h.code] || {}).price);
                const px = (Number.isFinite(qpx) && qpx > 0) ? qpx : Number(h.entry_price || 0);
                const fx = toPosNum(h.fx_rate, fxRateToCny(h.currency || currencyOfSecid(normSid || rawSid, h.region || parsedCf.region)));
                return s + Number(h.shares || 0) * px * fx;
              }, 0);
              const eqBefore = Math.round((curCash + _cfMv) * 100) / 100;
              _cfDraft.cash = Math.round(Math.max(0, curCash + delta) * 100) / 100;
              _cfDraft.total_capital = Math.round(Math.max(0, curCap + delta) * 100) / 100;
              const _eqAfterCf = Math.round(Math.max(0, eqBefore + delta) * 100) / 100;
              const _curPeakCf = Number(_cfDraft.peak_equity || 0);
              if (eqBefore > 0 && _curPeakCf > 0) {
                _cfDraft.peak_equity = Math.round(Math.max(_eqAfterCf, _curPeakCf * (_eqAfterCf / eqBefore)) * 100) / 100;
              } else {
                _cfDraft.peak_equity = _eqAfterCf;
              }
              _cfDraft.peak_adjusted_by_cashflow = true;
              if (!Array.isArray(_cfDraft.cashflows)) _cfDraft.cashflows = [];
              _cfDraft.cashflows.push({ type: side, amount: amt, equity_before: eqBefore, note: String(b.note || (side === "deposit" ? "入金" : "出金")).slice(0, 80), date: localDateStr() });
              if (typeof this._saveAutopilotState === "function") await this._saveAutopilotState(_cfDraft);
              try { if (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
              return _tagQtFb({ ok: true, result: { side, amount: amt, cash: this._apState.cash, total_capital: this._apState.total_capital, initial_capital: this._apState.initial_capital } });
            });
          }
          if (side === "batch") {
            const rawOrds = Array.isArray(b.orders) ? b.orders : [];
            if (!rawOrds.length) return { ok: false, error: "行动清单为空" };
            return await this._withApStateLock(async () => {
            if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
            // v18.5.0 [P0-2] / v18.5.0: 全量原子前置校验（格式、止损价、持仓与卖后资金），任一笔不合法立即拒绝且 0 笔执行
            const validated = [];
            for (let oi = 0; oi < rawOrds.length; oi++) {
              const bo = rawOrds[oi];
              if (!bo || typeof bo !== "object" || Array.isArray(bo)) {
                return { ok: false, error: `批量订单第 ${oi + 1} 笔格式非法（必须为对象）` };
              }
              const bs = String(bo.side !== undefined ? bo.side : (bo.action !== undefined ? bo.action : "")).trim().toLowerCase();
              if (bs !== "buy" && bs !== "sell") {
                return { ok: false, error: `批量订单第 ${oi + 1} 笔方向非法（仅支持 buy 或 sell）` };
              }
              const bSellAll = bs === "sell" && (bo.sell_all === true || bo.sell_all === 1 || ["true", "1", "yes"].includes(String(bo.sell_all ?? "").trim().toLowerCase()));
              const rawShField = bo.shares !== undefined ? bo.shares : bo.delta_shares;
              if ((!bSellAll && (typeof rawShField === "boolean" || Array.isArray(rawShField))) || typeof bo.price === "boolean" || Array.isArray(bo.price)) {
                return { ok: false, error: `批量订单第 ${oi + 1} 笔股数或价格类型非法` };
              }
              const rawCode = String(bo.secid || bo.code || "").trim();
              const bsid = isValidSecid(rawCode) ? normalizeUniversalSecid(rawCode) : "";
              if (!bsid) {
                return { ok: false, error: `批量订单第 ${oi + 1} 笔股票代码非法` };
              }
              if (bs === "buy" && _isIndexRealLedgerBlocked(bsid)) {
                return { ok: false, error: "指数标的仅支持行情查看与模拟演练，不能记入真实持仓账本" };
              }
              const bshRaw = Number(rawShField), bpx = Number(bo.price), _pB = parseSecid(bsid), _isCrB = _pB.region === "CRYPTO", _maxBsh = _isCrB ? 1e12 : 1e6;
              if (!bSellAll && (!Number.isFinite(bshRaw) || bshRaw <= 0 || bshRaw > _maxBsh)) return { ok: false, error: `批量订单第 ${oi + 1} 笔数量非法（须大于 0 且不超过 ${_maxBsh.toLocaleString()}）` };
              if (!Number.isFinite(bpx) || bpx <= 0 || bpx > 1e6) return { ok: false, error: `批量订单第 ${oi + 1} 笔价格非法（须大于 0 且不超过 1,000,000）` };
              const bsh = bSellAll ? 0 : roundSharesForSecid(bshRaw, _pB);
              if (!bSellAll && (bsh <= 0 || bsh > _maxBsh)) return { ok: false, error: `批量订单第 ${oi + 1} 笔数量非法（取整后须大于 0 且不超过 ${_maxBsh.toLocaleString()}）` };
              if (bs === "buy" && bo.stop_price != null && String(bo.stop_price).trim() !== "") {
                const bsp = Number(bo.stop_price);
                if (!Number.isFinite(bsp) || bsp <= 0 || bsp >= bpx) {
                  return { ok: false, error: `批量订单第 ${oi + 1} 笔买入止损价必须低于成交价` };
                }
              }
              validated.push({ bo, bs, bsid, bpx, bsh, bSellAll, oi });
            }
            const sorted = validated.filter((x) => x.bs === "sell").concat(validated.filter((x) => x.bs === "buy"));
            const simSt = this._apState || (typeof this._loadAutopilotState === "function" ? await this._loadAutopilotState() : { cash: 0, holdings: [] });
            // v31.8.1 P0-4: Check batch idempotency key FIRST before holding/cash validation so full-sell replay succeeds idempotently
            const _batchTopIdem = String(b.idempotency_key || "").trim();
            if (_batchTopIdem && Array.isArray(simSt && simSt.idempotency_keys) && simSt.idempotency_keys.includes(_batchTopIdem)) {
              return _tagQtFb({ ok: true, idempotent_skip: true, result: { executed: [], errors: [], skipped_duplicate: true } });
            }
            const simHoldSh = new Map();
            const simTotalSh = new Map();
            const _todayBjBatch = localDateStr();
            (Array.isArray(simSt && simSt.holdings) ? simSt.holdings : []).forEach((h) => {
              if (!h) return;
              const pHs = parseSecid(h.secid || h.code);
              const hs = pHs.secid;
              const hQty = roundSharesForSecid(h.shares, pHs);
              const _isAshareStk = pHs.region === "CN" && !/^(51|56|58|15|16|11|12)/.test(String(pHs.code || ""));
              let sellableQty = hQty;
              if (_isAshareStk) {
                const _bLockDate = String(h.avail_date || h.last_buy_date || h.entry_date || "").trim().slice(0, 10);
                if (_bLockDate && _bLockDate < _todayBjBatch) {
                  sellableQty = hQty;
                } else if (h.available_shares !== undefined && h.available_shares !== null) {
                  sellableQty = Math.min(hQty, Math.max(0, roundSharesForSecid(h.available_shares, pHs)));
                } else if (String(h.entry_date || "").trim().slice(0, 10) >= _todayBjBatch) {
                  sellableQty = 0;
                }
              }
              if (hs) {
                simTotalSh.set(hs, Math.round(((simTotalSh.get(hs) || 0) + hQty) * 1e6) / 1e6);
                simHoldSh.set(hs, Math.round(((simHoldSh.get(hs) || 0) + sellableQty) * 1e6) / 1e6);
              }
            });
            let simCash = Number((simSt && simSt.cash) || 0);
            for (const item of sorted) {
              const { bo, bs, bsid, bpx, bsh, bSellAll, oi } = item;
              const bFx = fxRateToCny(currencyOfSecid(bsid));
              if (bs === "sell") {
                const totHeld = simTotalSh.get(bsid) || 0;
                const avail = simHoldSh.get(bsid) || 0;
                if (totHeld <= 0) {
                  return { ok: false, error: `批量订单第 ${oi + 1} 笔卖出失败：未持有 ${bo.name || bsid}` };
                }
                if (avail <= 0) {
                  return { ok: false, error: `批量订单第 ${oi + 1} 笔卖出失败：${bo.name || bsid} 当前可卖股数为 0（T+1 锁仓中）` };
                }
                const sellAct = bSellAll ? avail : bsh;
                if (!bSellAll && sellAct > avail + 1e-8) {
                  return { ok: false, error: `批量订单第 ${oi + 1} 笔卖出股数（${sellAct}）超过当前可卖股数（${avail}）` };
                }
                item.resolvedShares = sellAct;
                const remSim = Math.round((avail - sellAct) * 1e6) / 1e6;
                simHoldSh.set(bsid, remSim <= 1e-8 ? 0 : remSim);
                const _sFee = defaultTradeFeeRate(bsid, "SELL");
                simCash = Math.round((simCash + sellAct * bpx * bFx * (1 - _sFee)) * 100) / 100;
              } else {
                item.resolvedShares = bsh;
                const _bFee = defaultTradeFeeRate(bsid, "BUY");
                const buyCost = Math.round(bsh * bpx * bFx * (1 + _bFee) * 100) / 100;
                if (buyCost > simCash + 1e-6) {
                  return { ok: false, error: `批量买入资金不足：卖后预计可用 ¥${simCash.toFixed(2)}，第 ${oi + 1} 笔买入 ${bo.name || bsid} 需 ¥${buyCost.toFixed(2)}` };
                }
                simCash = Math.round((simCash - buyCost) * 100) / 100;
              }
            }
            const _batchDraft = JSON.parse(JSON.stringify(this._apState));
            const executed = [], errors = [];
            for (const item of sorted) {
              const { bo, bs, bsid, bpx, oi } = item;
              const execSh = item.resolvedShares;
              const _itemIdem = String(bo.idempotency_key || (_batchTopIdem ? `${_batchTopIdem}_${oi}` : "")).trim();
              try {
                const r = await this._updateAutopilotConfigLocked({ action: bs === "buy" ? "execute_buy" : "execute_sell", secid: bsid, name: String(bo.name || bsid), shares: execSh, sell_all: false, price: bpx, stop_price: bo.stop_price, idempotency_key: _itemIdem, actual_fee: bo.actual_fee, strict_exist: bs !== "buy", __stateDraft: _batchDraft, __deferSave: true }, signal);
                if (r && r.ok === false) { errors.push(`${bo.name || bsid}: ${r.error || "失败"}`); break; }
                const recSh = (r && Number.isFinite(Number(r.executed_shares)) && Number(r.executed_shares) > 0) ? Number(r.executed_shares) : execSh;
                executed.push({ side: bs, secid: bsid, name: String(bo.name || bsid), shares: recSh, price: bpx });
              } catch (ordErr) { errors.push(`${bo.name || bsid}: ${(ordErr && ordErr.message) || "执行异常"}`); break; }
            }
            if (errors.length) {
              return _tagQtFb({ ok: false, error: errors.slice(0, 3).join("；"), result: { executed: [], errors, rolled_back: true } });
            }
            if (_batchTopIdem) {
              if (!Array.isArray(_batchDraft.idempotency_keys)) _batchDraft.idempotency_keys = [];
              if (!_batchDraft.idempotency_keys.includes(_batchTopIdem)) {
                _batchDraft.idempotency_keys.push(_batchTopIdem);
                if (_batchDraft.idempotency_keys.length > 200) _batchDraft.idempotency_keys = _batchDraft.idempotency_keys.slice(-200);
              }
            }
            await this._saveAutopilotState(_batchDraft);
            for (const exItem of executed) {
              if (exItem.side === "buy") {
                if (_isIndexRealLedgerBlocked(exItem.secid)) return { ok: false, error: "指数标的仅支持行情查看与模拟演练，不能记入真实持仓账本" };
                try { await this.handleRequest("/api/watchlist", "POST", { secid: exItem.secid, name: exItem.name }, signal); } catch (_) {}
              }
            }
            return _tagQtFb({ ok: true, result: { executed, errors } });
            });
          }
          if (side === "set_stop") {
            return await this._withApStateLock(async () => {
              if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
              const rawSid = String(b.secid || b.code || "").trim(), normSid = normalizeUniversalSecid(rawSid);
              const spRaw = b.stop_price != null ? b.stop_price : b.stop_loss, sp = (spRaw != null && String(spRaw).trim() !== "") ? Number(spRaw) : null;
              const tpRaw = b.take_profit, tp = (tpRaw != null && String(tpRaw).trim() !== "") ? Number(tpRaw) : undefined;
              if ((sp !== null && (!Number.isFinite(sp) || sp < 0 || sp > 1e6)) || (tp !== undefined && (!Number.isFinite(tp) || tp < 0 || tp > 1e6))) return { ok: false, error: "止损/止盈价非法" };
              const holds = (this._apState && Array.isArray(this._apState.holdings)) ? this._apState.holdings.map((x) => Object.assign({}, x)) : [];
              let found = false;
              for (const h of holds) { const hs = String(h.secid || ""), hsN = normalizeUniversalSecid(hs); if (hs === rawSid || hs === normSid || (hsN && hsN === normSid)) { if (sp !== null) { h.stop_price = sp; h.stop_loss = sp; } if (tp !== undefined) h.take_profit = tp; found = true; } }
              if (!found) return { ok: false, error: "未找到对应持仓" };
              this._apState.holdings = holds;
              if (typeof this._saveAutopilotState === "function") await this._saveAutopilotState(this._apState);
              else if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") await window.HaoziNative.storageSet("autopilot_state", JSON.stringify(this._apState)).catch(() => {});
              return _tagQtFb({ ok: true, result: { secid: normSid || rawSid, stop_price: sp, take_profit: tp } });
            });
          }
          if (side === "lock_breakeven") {
            return await this._withApStateLock(async () => {
              if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
              const rawSid = String(b.secid || b.code || "").trim();
              const normSid = normalizeUniversalSecid(rawSid);
              const holds = (this._apState && Array.isArray(this._apState.holdings)) ? this._apState.holdings.map((x) => Object.assign({}, x)) : [];
              let found = false, newStop = 0;
              for (const h of holds) {
                const hs = String(h.secid || "");
                const hsNorm = normalizeUniversalSecid(hs);
                if ((hs === rawSid || hs === normSid || (hsNorm && hsNorm === normSid)) && Number(h.entry_price || 0) > 0) {
                  const _lbVal = Math.max(Number(h.stop_price || 0), Number(h.entry_price) * 1.012);
                  const _lbPow = (_lbVal > 0 && _lbVal < 0.01) ? 1e8 : ((_lbVal > 0 && _lbVal < 1) ? 1e6 : 1000);
                  newStop = Math.round(_lbVal * _lbPow) / _lbPow;
                  h.stop_price = newStop;
                  found = true;
                }
              }
              if (!found) return { ok: false, error: "未找到对应持仓" };
              this._apState.holdings = holds;
              if (typeof this._saveAutopilotState === "function") await this._saveAutopilotState(this._apState);
              else if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") await window.HaoziNative.storageSet("autopilot_state", JSON.stringify(this._apState)).catch(() => {});
              return _tagQtFb({ ok: true, result: { secid: normSid || rawSid, stop_price: newStop } });
            });
          }
          if (side !== "buy" && side !== "sell") return { ok: false, error: "不支持的操作类型" };
          const sellAll = side === "sell" && (b.sell_all === true || b.sell_all === 1 || ["true", "1", "yes"].includes(String(b.sell_all ?? "").trim().toLowerCase()));
          if ((!sellAll && typeof b.shares === "boolean") || typeof b.price === "boolean") return { ok: false, error: "请提供有效的代码、股数与成交价" };
          const rawTradeCode = String(b.secid || b.code || "").trim();
          const sid = isValidSecid(rawTradeCode) ? normalizeUniversalSecid(rawTradeCode) : "";
          const shRaw = Number(b.shares || 0);
          const px = Number(b.price || 0);
          if (!sid || (!sellAll && (!Number.isFinite(shRaw) || shRaw <= 0 || shRaw > 1e9)) || !Number.isFinite(px) || px <= 0 || px > 1e6) return { ok: false, error: "请提供有效的代码、股数与成交价" };
          const sh = sellAll ? 0 : roundSharesForSecid(shRaw, sid);
          if (!sellAll && sh <= 0) return { ok: false, error: "股数取整后必须大于 0" };
          if (side === "buy" && _isIndexRealLedgerBlocked(b.secid || b.code)) return { ok: false, error: "指数标的仅支持行情查看与模拟演练，不能记入真实持仓账本" };
          const r = await this.handleRequest("/api/autopilot/config", "POST", { action: side === "buy" ? "execute_buy" : "execute_sell", secid: sid, name: String(b.name || sid), shares: sh, sell_all: sellAll, price: px, stop_price: b.stop_price, note: String(b.note || ""), idempotency_key: b.idempotency_key, actual_fee: b.actual_fee, strict_exist: side !== "buy" }, signal);
          if (r && r.ok === false) return r;
          if (side === "buy" && b.auto_watch !== false) {
            try { await this.handleRequest("/api/watchlist", "POST", { secid: sid, name: String(b.name || sid) }, signal); } catch (_) {}
          }
          return _tagQtFb({ ok: true, result: r });
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e || "记账失败") };
        }
      }
      if (pathname === "/api/quotes/hub_health") { return { ok: true, hub: (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) ? window.HaoziQuoteHub.hub.getHealthSnapshot() : null }; }
    if (pathname === "/api/system/integrity") {
        const rep = this.buildDiagnosticsReport();
        const corruptList = Array.from(this.store.corruptKeys || []);
        const isOk = Boolean(rep.ok) && corruptList.length === 0;
        return {
          ok: isOk,
          status: isOk ? rep.status : "ALERT",
          version: VERSION,
          platform: "iOS",
          checked: rep.integrity.checked,
          active_source: this.data.activeSource,
          corrupt_keys: corruptList,
          findings: rep.findings,
          cooldowns: rep.cooldowns,
          integrity: Object.assign({}, rep.integrity, { ok: isOk, corrupt_keys: corruptList }),
        };
      }
      if (pathname === "/api/shutdown") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/shutdown" };
        this.stopMonitor();
        return { ok: true, message: "iOS 端监控已停止，如需关闭应用请直接上滑退回桌面" };
      }
      if (pathname === "/api/bootstrap") {
        const forceRef = qs.get("refresh") === "1";
        const wlIds = this.store.watchlist.map((w) => parseSecid(w.secid).secid);
        const ovIds = OVERVIEW_INDICES.map((o) => parseSecid(o.secid).secid);
        let quotesDegraded = false;
        const quotes = await this.data.getQuotes([...wlIds, ...ovIds], this.store.settings.data_source, signal, forceRef).catch(() => {
          quotesDegraded = true;
          return {};
        });
        let wlNameDirty = false;
        const watchlist = this.store.watchlist.map((w) => {
          const normSid = parseSecid(w.secid).secid;
          const q = quotes[normSid] || quotes[w.secid];
          if (q && !isRealStockName(w.name, w.code) && isRealStockName(q.name, w.code)) {
            w.name = String(q.name).trim();
            wlNameDirty = true;
          }
          return Object.assign({}, w, q ? { name: isRealStockName(w.name, w.code) ? w.name : (isRealStockName(q.name, w.code) ? String(q.name).trim() : w.name), price: q.price, change_pct: q.change_pct, change: q.change, prev_close: q.prev_close, suspended: Boolean(q.suspended), source: q.source } : {});
        });
        if (wlNameDirty) { try { this.store.saveWatchlist(); } catch (_) {} }
        const overview = OVERVIEW_INDICES.map((o) => {
          const normSid = parseSecid(o.secid).secid;
          const q = quotes[normSid] || quotes[o.secid];
          return Object.assign({}, o, q ? { price: q.price, change_pct: q.change_pct, change: q.change } : { price: null, change_pct: null });
        });
        return {
          ok: true,
          app: { name: "浩子搞钱助手", version: VERSION, platform: "iOS" },
          settings: this.store.settings,
          params_defaults: Quant.DEFAULT_PARAMS,
          watchlist,
          overview,
          market: buildMarketStatus(),
          monitor: this.getMonitorStatus(0),
          data_source: SOURCE_LABELS[this.data.activeSource] || this.data.activeSource,
          active_source: this.data.activeSource,
          server_time: cnTimeStr(),
          quotes_degraded: quotesDegraded,
          ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
        };
      }
      if (pathname === "/api/quotes/live") {
        const rawSids = String(qs.get("secids") || "").split(",").map((s) => s.trim()).filter(Boolean);
        const forceRef = qs.get("refresh") !== "0";
        const quotes = rawSids.length
          ? await this.data.getQuotes(rawSids, this.store.settings.data_source, signal, forceRef).catch((e) => { if (e && e.name === "AbortError") throw e; return {}; })
          : {};
        let wlDirtyLive = false;
        for (const w of this.store.watchlist) {
          const normSid = parseSecid(w.secid).secid;
          const q = quotes[normSid] || quotes[w.secid];
          if (q && !isRealStockName(w.name, w.code) && isRealStockName(q.name, w.code)) {
            w.name = String(q.name).trim();
            wlDirtyLive = true;
          }
        }
        if (wlDirtyLive) { try { this.store.saveWatchlist(); } catch (_) {} }
        return {
          ok: true,
          quotes,
          market: buildMarketStatus(),
          data_source: SOURCE_LABELS[this.data.activeSource] || this.data.activeSource,
          active_source: this.data.activeSource,
          server_time: cnTimeStr(),
        };
      }
      if (pathname === "/api/sources") {
        if (qs.get("probe") === "1") {
          const withTimeout = (p) => Promise.race([p.catch(() => null), new Promise((r) => setTimeout(() => r(null), 4000))]);
          await Promise.all([
            withTimeout(this.data.fetchQuotesTencentBatch(["1.000001"], signal)),
            withTimeout(this.data.fetchQuotesEastmoneyBatch(["1.000001"], signal)),
            withTimeout(this.data.fetchQuotesSinaBatch(["1.000001"], signal)),
            withTimeout(this.data.fetchQuotesYahooFallback(["105.AAPL"], signal)),
            withTimeout(this.data.fetchQuotesStooq(["105.AAPL"], signal)),
          ]);
        }
        const list = ["tencent", "eastmoney", "sina", "yahoo", "stooq"].map((id) => {
          const st = this.guard.stats.get(id) || { ok: 0, fail: 0, lastOk: null, lastErr: "", latencyMs: null };
          const healthy = (st.ok === 0 && st.fail === 0) ? null : (st.ok > 0 && !st.lastErr);
          return {
            id,
            label: SOURCE_LABELS[id],
            name: SOURCE_LABELS[id],
            active: this.data.activeSource === id,
            healthy,
            ok: healthy !== false,
            latency_ms: st.latencyMs,
            ok_count: st.ok,
            fail_count: st.fail,
            last_error: st.lastErr,
          };
        });
        return {
          ok: true,
          active: this.data.activeSource,
          data_source: SOURCE_LABELS[this.data.activeSource] || this.data.activeSource,
          active_label: SOURCE_LABELS[this.data.activeSource] || this.data.activeSource,
          configured: this.store.settings.data_source || "auto",
          sources: list,
        };
      }
      if (pathname === "/api/overview") {
        const quotes = await this.data.getQuotes(OVERVIEW_INDICES.map((o) => o.secid), this.store.settings.data_source, signal, qs.get("refresh") === "1").catch((e) => { if (e && e.name === "AbortError") throw e; return {}; });
        const items = OVERVIEW_INDICES.map((o) => Object.assign({}, quotes[o.secid] || { price: null, change_pct: null }, o));
        const validCnt = items.filter((it) => Number.isFinite(Number(it.price)) && Number(it.price) > 0).length;
        if (validCnt === 0) {
          return { ok: false, degraded: true, error: "大盘指数行情暂时不可用", items, market: buildMarketStatus() };
        }
        return { ok: true, items, market: buildMarketStatus() };
      }
      const applyWatchlistReorderLocal = async (payload) => {
        const b = isPlainObject(payload) ? payload : {};
        const hasItems = Array.isArray(b.items);
        const hasSecids = Array.isArray(b.secids);
        const hasOrder = Array.isArray(b.order);
        const hasSecid = typeof b.secid === "string" && b.secid.trim().length > 0;
        const hasPinnedMap = isPlainObject(b.pinned_map) && Object.keys(b.pinned_map).length > 0;
        const hasGroupMap = isPlainObject(b.group_map) && Object.keys(b.group_map).length > 0;
        if (!(hasItems || hasSecids || hasOrder || hasSecid || hasPinnedMap || hasGroupMap)) {
          return { ok: false, error: "缺少排序或分组更新参数（需提供 items / secids / order / secid / pinned_map / group_map 之一）" };
        }
        const normPinnedBool = (v) => {
          if (typeof v === "boolean") return v;
          if (typeof v === "number") return v !== 0;
          if (typeof v === "string") {
            const s = v.trim().toLowerCase();
            if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
            if (s === "false" || s === "0" || s === "no" || s === "off" || s === "") return false;
          }
          return Boolean(v);
        };
        const normGroupVal = (v) => {
          if (typeof v !== "string") return null;
          const s = v.trim().slice(0, 24);
          return s || "观察池";
        };
        const nowIso = new Date().toISOString();
        const curList = Array.isArray(this.store.watchlist) ? this.store.watchlist : [];
        const byKey = new Map();
        for (const item of curList) {
          if (!item || !item.secid) continue;
          byKey.set(watchlistDedupKey(item.secid), Object.assign({}, item));
        }
        // Apply per-item metadata updates (pinned, group<=24) from items / pinned_map / group_map / single secid
        let sortedItems = null;
        if (hasItems) {
          const validItems = b.items
            .map((it, pos) => ({ it, pos }))
            .filter((x) => isPlainObject(x.it) && x.it.secid);
          const allHaveNumericSort = validItems.length > 0 && validItems.every((x) => {
            const so = x.it.sort_order;
            return so != null && so !== "" && typeof so !== "boolean" && Number.isFinite(Number(so));
          });
          if (allHaveNumericSort) {
            validItems.sort((a, bItem) => {
              const diff = Number(a.it.sort_order) - Number(bItem.it.sort_order);
              return diff !== 0 ? diff : (a.pos - bItem.pos);
            });
          }
          sortedItems = validItems.map((x) => x.it);
          for (const it of sortedItems) {
            const dk = watchlistDedupKey(String(it.secid));
            const target = byKey.get(dk);
            if (!target) continue;
            if (it.pinned !== undefined) target.pinned = normPinnedBool(it.pinned);
            if (typeof it.group === "string") target.group = normGroupVal(it.group);
            target.updated_at = nowIso;
          }
        }
        if (hasPinnedMap) {
          for (const [sid, val] of Object.entries(b.pinned_map)) {
            const target = byKey.get(watchlistDedupKey(sid));
            if (target) { target.pinned = normPinnedBool(val); target.updated_at = nowIso; }
          }
        }
        if (hasGroupMap) {
          for (const [sid, val] of Object.entries(b.group_map)) {
            const target = byKey.get(watchlistDedupKey(sid));
            if (target && typeof val === "string") {
              target.group = normGroupVal(val);
              target.updated_at = nowIso;
            }
          }
        }
        if (hasSecid) {
          const rawSingle = String(b.secid).trim();
          if (!isValidSecid(rawSingle)) {
            return { ok: false, error: "无效的股票代码 (secid)" };
          }
          const target = byKey.get(watchlistDedupKey(rawSingle));
          if (!target) {
            return { ok: false, error: `自选股中未找到标的: ${rawSingle}` };
          }
          if (b.pinned !== undefined) target.pinned = normPinnedBool(b.pinned);
          if (typeof b.group === "string") target.group = normGroupVal(b.group);
          target.updated_at = nowIso;
        }
        const rawOrder = hasOrder
          ? b.order
          : (hasSecids
            ? b.secids
            : (sortedItems ? sortedItems.map((x) => x && x.secid).filter(Boolean) : null));
        const ordered = [];
        const usedKeys = new Set();
        if (Array.isArray(rawOrder) && rawOrder.length) {
          for (const rawSid of rawOrder) {
            const dk = watchlistDedupKey(String(rawSid || ""));
            if (!dk || usedKeys.has(dk) || !byKey.has(dk)) continue;
            usedKeys.add(dk);
            const obj = byKey.get(dk);
            obj.updated_at = nowIso;
            ordered.push(obj);
          }
        }
        // Concurrency no-drop invariant: append any existing stocks absent from payload in their original order
        for (const item of curList) {
          const dk = watchlistDedupKey(item.secid);
          if (!usedKeys.has(dk) && byKey.has(dk)) {
            usedKeys.add(dk);
            ordered.push(byKey.get(dk));
          }
        }
        // Enforce pinned stably sorted first, then contiguous sort_order 0..N-1
        const pinnedPart = ordered.filter((x) => Boolean(x.pinned));
        const unpinnedPart = ordered.filter((x) => !x.pinned);
        this.store.watchlist = [...pinnedPart, ...unpinnedPart].map((x, idx) => Object.assign({}, x, { sort_order: idx }));
        await this.store.saveWatchlist();
        const nextOrderTs = (b && Number.isFinite(Number(b.silent_order_ts)) && Number(b.silent_order_ts) > 0)
          ? Math.round(Number(b.silent_order_ts))
          : Date.now();
        if (this.store.settings) {
          this.store.settings = sanitizeSettingsPatch({ watchlist_order_ts: nextOrderTs }, this.store.settings);
          await this.store.saveSettings(false).catch(() => {});
        }
        try {
          if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
            window.dispatchEvent(new CustomEvent("haozi:watchlist-mutated", {
              detail: { kind: "reorder", silent: Boolean(b && Number(b.silent_order_ts) > 0), order_ts: nextOrderTs },
            }));
          }
        } catch (_) {}
        return { ok: true, watchlist: this.store.watchlist, count: this.store.watchlist.length, watchlist_order_ts: nextOrderTs };
      };
      if (pathname === "/api/watchlist/reorder") {
        if (m !== "POST") return { ok: false, error: "仅支持 POST /api/watchlist/reorder" };
        return await applyWatchlistReorderLocal(body);
      }
      if (pathname === "/api/watchlist") {
        if (m === "POST") {
          const action = String((body && body.action) || "add").trim().toLowerCase();
          if (action === "reorder") {
            return await applyWatchlistReorderLocal(body);
          }
          if (action !== "add" && action !== "remove") {
            return { ok: false, error: `不支持的自选股操作: ${action}` };
          }
          const rawSecid = body && body.secid;
          if (!isValidSecid(String(rawSecid || ""))) {
            return { ok: false, error: "无效的股票代码 (secid)" };
          }
          const dedupKey = watchlistDedupKey(String(rawSecid));
          if (action === "remove") {
            this.store.watchlist = this.store.watchlist.filter((w) => watchlistDedupKey(w.secid) !== dedupKey);
            this.store.watchlist.forEach((w, idx) => { w.sort_order = idx; });
            await this.store.saveWatchlist();
            try {
              if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
                window.dispatchEvent(new CustomEvent("haozi:watchlist-mutated", { detail: { kind: "remove", secid: String(rawSecid) } }));
              }
            } catch (_) {}
          } else {
            const normId = parseSecid(String(rawSecid)).secid;
            if (!this.store.watchlist.some((w) => watchlistDedupKey(w.secid) === dedupKey)) {
              if (this.store.watchlist.length >= 100) {
                return { ok: false, error: "自选股数量已达上限（最多 100 只）" };
              }
              const hint = (body && body.hint) || { name: body && body.name };
              const nowIso = new Date().toISOString();
              const newItem = this.store._sanitizeWatchItem(Object.assign({}, inferMeta(normId, hint), {
                pinned: Boolean(body && body.pinned),
                group: (body && typeof body.group === "string" && body.group.trim()) ? body.group.trim().slice(0, 24) : "观察池",
                updated_at: nowIso,
              }), 0, nowIso);
              if (newItem.pinned) {
                this.store.watchlist.unshift(newItem);
              } else {
                const firstUnpinned = this.store.watchlist.findIndex((w) => !w.pinned);
                this.store.watchlist.splice(firstUnpinned < 0 ? this.store.watchlist.length : firstUnpinned, 0, newItem);
              }
              this.store.watchlist.forEach((w, idx) => { w.sort_order = idx; });
              await this.store.saveWatchlist();
              try {
                if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
                  window.dispatchEvent(new CustomEvent("haozi:watchlist-mutated", { detail: { kind: "add", secid: normId } }));
                }
              } catch (_) {}
            }
          }
        }
        const _wlQuoteP = this.data.getQuotes(this.store.watchlist.map((w) => w.secid), this.store.settings.data_source, signal, qs.get("refresh") === "1").catch(() => ({}));
        const quotes = m === "POST"
          ? await Promise.race([_wlQuoteP, new Promise((res) => setTimeout(() => res({}), 1500))])
          : await _wlQuoteP;
        const prefSrc = this.store.settings.data_source || "auto";
        this._sparkLiveCache = this._sparkLiveCache || new Map();
        const mktStat = buildMarketStatus();
        const nowWlM = monoNow();
        const watchlist = this.store.watchlist.map((w) => {
          const parsedW = parseSecid(w.secid);
          const normId = parsedW.secid;
          const mktDate = marketDateStr(parsedW.region);
          const liveHit = this._sparkLiveCache.get(normId);
          const smartSparkTtl = getSmartIntradayTtlMs(parsedW.region);
          const effSparkTtl = (liveHit && Number.isFinite(liveHit.ttlMs) && liveHit.ttlMs > 0) ? Math.min(liveHit.ttlMs, smartSparkTtl) : smartSparkTtl;
          let spark = null;
          const mktOpenW = parsedW.region === "CRYPTO" ? true : (parsedW.region === "US" ? Boolean(mktStat.us_open) : (parsedW.region === "HK" ? Boolean(mktStat.hk_open) : Boolean(mktStat.cn_open)));
          if (liveHit && liveHit.tradeDate === mktDate && (nowWlM - liveHit.ts) < effSparkTtl && liveHit.obj && (liveHit.obj.mode === "intraday" || liveHit.obj.mode === "nav_30d") && Array.isArray(liveHit.obj.p) && liveHit.obj.p.length >= 1) {
            const liveOpenPx = (typeof liveHit.obj.open === "number" && Number.isFinite(liveHit.obj.open) && liveHit.obj.open > 0)
              ? liveHit.obj.open
              : Math.round(liveHit.obj.p[0] * 1000) / 1000;
            const liveMeta = resolveIntradayContractMeta({
              points: liveHit.obj.p,
              region: parsedW.region,
              tradeDate: liveHit.obj.trade_date || liveHit.obj.d,
              isOpen: mktOpenW && liveHit.obj.is_open !== false,
              source: liveHit.obj.source,
              prevClose: liveHit.obj.prev_close != null ? liveHit.obj.prev_close : liveHit.obj.pc,
              avgPrice: liveHit.obj.avg_price,
              forceStale: liveHit.obj.status === "prev_day" && liveHit.obj.stale === true,
              marketToday: mktDate,
            });
            spark = Object.assign({}, liveHit.obj, {
              d: liveMeta.trade_date,
              trade_date: liveMeta.trade_date,
              status: liveMeta.status,
              source: liveMeta.source,
              pc: liveMeta.prev_close,
              prev_close: liveMeta.prev_close,
              avg_price: liveMeta.avg_price,
              open: liveOpenPx,
              region: parsedW.region,
              is_open: liveMeta.is_open,
              market_open: liveMeta.is_open,
              is_prev_day: liveMeta.is_prev_day,
              stale: liveMeta.stale,
              mode: liveHit.obj.mode || "intraday",
            });
          } else if (this.store.sparkCache && this.store.sparkCache[normId]) {
            const scRec = this.store.sparkCache[normId];
            if (scRec.mode !== "intraday" && scRec.mode !== "nav_30d") {
              delete this.store.sparkCache[normId];
            } else {
              const pts = Array.isArray(scRec.p) ? scRec.p : (Array.isArray(scRec.v) ? scRec.v : null);
              if (pts && pts.length >= 1) {
                const cachedOpenPx = (typeof scRec.open === "number" && Number.isFinite(scRec.open) && scRec.open > 0)
                  ? scRec.open
                  : Math.round(pts[0] * 1000) / 1000;
                const scMeta = resolveIntradayContractMeta({
                  points: pts,
                  region: parsedW.region,
                  tradeDate: scRec.trade_date || scRec.d,
                  isOpen: mktOpenW && scRec.is_open !== false,
                  source: scRec.source,
                  prevClose: scRec.prev_close != null ? scRec.prev_close : scRec.pc,
                  avgPrice: scRec.avg_price,
                  forceStale: scRec.stale !== false,
                  marketToday: mktDate,
                });
                spark = Object.assign({}, scRec, {
                  d: scMeta.trade_date,
                  trade_date: scMeta.trade_date,
                  status: scMeta.status,
                  source: scMeta.source,
                  pc: scMeta.prev_close,
                  prev_close: scMeta.prev_close,
                  avg_price: scMeta.avg_price,
                  p: pts,
                  min: Number.isFinite(scRec.min) ? scRec.min : Math.min(...pts),
                  max: Number.isFinite(scRec.max) ? scRec.max : Math.max(...pts),
                  open: cachedOpenPx,
                  region: parsedW.region,
                  is_open: scMeta.is_open,
              market_open: scMeta.is_open,
                  is_prev_day: scMeta.is_prev_day,
                  stale: scMeta.stale,
                  mode: scRec.mode || "intraday",
                });
              }
            }
          }
          const liveQ = quotes[w.secid] || quotes[normId] || null;
          spark = alignSparkWithQuote(spark, liveQ, mktDate);
          if (liveQ && !isRealStockName(w.name, w.code) && isRealStockName(liveQ.name, w.code)) {
            w.name = String(liveQ.name).trim();
            this._v1310WlNameDirty = true;
          }
          return Object.assign({}, w, liveQ ? { name: isRealStockName(w.name, w.code) ? w.name : (isRealStockName(liveQ.name, w.code) ? String(liveQ.name).trim() : w.name), price: liveQ.price, change_pct: liveQ.change_pct, change: liveQ.change, prev_close: liveQ.prev_close, suspended: Boolean(liveQ.suspended), source: liveQ.source } : {}, spark ? { spark } : {});
        });
        if (this._v1310WlNameDirty) { this._v1310WlNameDirty = false; try { this.store.saveWatchlist(); } catch (_) {} }
        return {
          ok: true,
          watchlist,
          ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
          market: buildMarketStatus(),
          data_source: SOURCE_LABELS[this.data.activeSource] || this.data.activeSource,
          active_source: this.data.activeSource,
          server_time: cnTimeStr(),
        };
      }
      if (pathname === "/api/watchlist/sparks") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/watchlist/sparks" };
        const prefSrc = this.store.settings.data_source || "auto";
        const forceRef = qs.get("refresh") === "1";
        const mktStat = buildMarketStatus();
        const rawList = (body && Array.isArray(body.secids) && body.secids.length)
          ? body.secids
          : this.store.watchlist.map((w) => w.secid);
        const normIds = Array.from(new Set(rawList.map((s) => parseSecid(s).secid).filter((id) => id && isValidSecid(id)))).slice(0, 100);
        this._sparkLiveCache = this._sparkLiveCache || new Map();
        const rawPts = body && body.points != null ? Number(body.points) : 48;
        const targetPoints = (body && body.points != null && body.points !== "" && typeof body.points !== "boolean" && Number.isFinite(rawPts))
          ? Math.max(24, Math.min(60, Math.round(rawPts)))
          : 48;
        const MAX_COLD_FETCH = 12;
        const BUDGET_MS = 4500;
        const isRegionOpen = (region) => (region === "CRYPTO" ? true : (region === "US" ? Boolean(mktStat.us_open) : (region === "HK" ? Boolean(mktStat.hk_open) : Boolean(mktStat.cn_open))));
        const sparks = {};
        const toFetch = [];
        let dirty = false;
        let cacheHits = 0;
        let fetchedCount = 0;
        const nowM = monoNow();
        for (const sid of normIds) {
          const parsedS = parseSecid(sid);
          if (parsedS.market === "of" && typeof window !== "undefined" && window.HaoziOtcFundKit) {
            try { const _osp = await window.HaoziOtcFundKit.buildOtcSpark(sid, forceRef); if (_osp) { sparks[sid] = _osp; this._sparkLiveCache.set(sid, { ts: nowM, ttlMs: 1800000, tradeDate: marketDateStr("CN"), obj: _osp }); if (this.store && this.store.sparkCache) { this.store.sparkCache[sid] = _osp; dirty = true; } cacheHits++; continue; } } catch (_) {}
            sparks[sid] = { status: "unavailable", mode: "nav_30d", p: [], points: [] }; continue;
          }
          const mktOpen = isRegionOpen(parsedS.region);
          const smartTtl = getSmartIntradayTtlMs(parsedS.region);
          const mktDate = marketDateStr(parsedS.region);
          const lHit = this._sparkLiveCache.get(sid);
          const effHitTtl = (lHit && Number.isFinite(lHit.ttlMs) && lHit.ttlMs > 0) ? Math.min(lHit.ttlMs, smartTtl) : smartTtl;
          if (!forceRef && lHit && lHit.tradeDate === mktDate && (nowM - lHit.ts) < effHitTtl && lHit.obj && lHit.obj.mode === "intraday" && Array.isArray(lHit.obj.p) && lHit.obj.p.length >= 1) {
            const cachedOpenPx = (typeof lHit.obj.open === "number" && Number.isFinite(lHit.obj.open) && lHit.obj.open > 0)
              ? lHit.obj.open
              : Math.round(lHit.obj.p[0] * 1000) / 1000;
            const hitMeta = resolveIntradayContractMeta({
              points: lHit.obj.p,
              region: parsedS.region,
              tradeDate: lHit.obj.trade_date || lHit.obj.d,
              isOpen: mktOpen && lHit.obj.is_open !== false,
              source: lHit.obj.source,
              prevClose: lHit.obj.prev_close != null ? lHit.obj.prev_close : lHit.obj.pc,
              avgPrice: lHit.obj.avg_price,
              forceStale: lHit.obj.status === "prev_day" && lHit.obj.stale === true,
              marketToday: mktDate,
            });
            const qSnapHit = this.data.getLatestQuoteSnapshot(sid);
            sparks[sid] = alignSparkWithQuote(
              Object.assign({}, lHit.obj, {
                d: hitMeta.trade_date,
                trade_date: hitMeta.trade_date,
                status: hitMeta.status,
                source: hitMeta.source,
                pc: hitMeta.prev_close,
                prev_close: hitMeta.prev_close,
                avg_price: hitMeta.avg_price,
                open: cachedOpenPx,
                region: parsedS.region,
                is_open: hitMeta.is_open,
                market_open: hitMeta.is_open,
                points: Array.isArray(lHit.obj.points)
                  ? lHit.obj.points
                  : lHit.obj.p.map((pv, idx) => ({ t: (Array.isArray(lHit.obj.t) && lHit.obj.t[idx]) || "", p: pv })),
                total_slots: Number(lHit.obj.total_slots) > 1 ? Number(lHit.obj.total_slots) : (parsedS.region === "CRYPTO" ? 288 : (parsedS.region === "US" ? (US_HALF_DAYS.has(mktDate) ? 211 : 391) : (parsedS.region === "HK" ? (HK_HALF_DAYS.has(mktDate) ? 151 : 331) : 241))),
                progress: Number.isFinite(Number(lHit.obj.progress)) ? Number(lHit.obj.progress) : (hitMeta.is_open ? 0.5 : 1),
                is_half_day: Boolean((parsedS.region === "HK" && HK_HALF_DAYS.has(mktDate)) || (parsedS.region === "US" && US_HALF_DAYS.has(mktDate))),
                is_prev_day: hitMeta.is_prev_day,
                stale: hitMeta.stale,
                mode: "intraday",
              }),
              qSnapHit,
              mktDate
            );
            cacheHits++;
            continue;
          }
          toFetch.push({ sid, region: parsedS.region, mktOpen, smartTtl, mktDate });
        }
        const coldJobs = toFetch.slice(0, MAX_COLD_FETCH);
        const pendingSet = new Set(toFetch.slice(MAX_COLD_FETCH).map((j) => j.sid));
        const fetchStartM = monoNow();
        let abortedErr = null;
        let cursor = 0;
        const worker = async () => {
          while (cursor < coldJobs.length) {
            if (signal && signal.aborted) {
              abortedErr = makeAbortError();
              break;
            }
            if ((monoNow() - fetchStartM) >= BUDGET_MS) {
              while (cursor < coldJobs.length) {
                pendingSet.add(coldJobs[cursor++].sid);
              }
              break;
            }
            const job = coldJobs[cursor++];
            const { sid, region, mktOpen, smartTtl, mktDate } = job;
            try {
              let built = null;
              // 1) Fetch true intraday minute series (multi-source + LKG handled in /api/intraday)
              const intraRes = await this._fetchIntradaySeries(sid, signal, forceRef).catch((err) => {
                if (err && err.name === "AbortError") throw err;
                return null;
              });
              if (intraRes && Array.isArray(intraRes.points) && intraRes.points.length >= 1) {
                const rawPairs = [];
                for (let _ri = 0; _ri < intraRes.points.length; _ri += 1) {
                  const _pt = intraRes.points[_ri];
                  const _pv = Number(_pt && _pt.p);
                  if (Number.isFinite(_pv) && _pv > 0) {
                    rawPairs.push({ t: String((_pt && _pt.t) || "").slice(-5), p: _pv });
                  }
                }
                if (rawPairs.length >= 1) {
                  const dec = decimateMinMaxPairs(rawPairs, targetPoints);
                  const pDec = dec.pDec;
                  const tDec = dec.tDec;
                  const lastT = rawPairs[rawPairs.length - 1].t || "";
                  const dNorm = _normIsoDateStr(intraRes.trade_date || intraRes.date) || _normIsoDateStr(mktDate);
                  const mNorm = _normIsoDateStr(mktDate);
                  const isHalfDay = (region === "HK" && typeof HK_HALF_DAYS !== "undefined" && HK_HALF_DAYS.has(mNorm))
                    || (region === "US" && typeof US_HALF_DAYS !== "undefined" && US_HALF_DAYS.has(mNorm));
                  const totalSlots = region === "CRYPTO"
                    ? 288
                    : (region === "US" ? (isHalfDay ? 211 : 391) : (region === "HK" ? (isHalfDay ? 151 : 331) : 241));
                  const timeToSlot = (reg, ts) => {
                    const mm = /^(\d{1,2}):(\d{2})/.exec(String(ts || ""));
                    if (!mm) return null;
                    const mins = Number(mm[1]) * 60 + Number(mm[2]);
                    if (reg === "CRYPTO") return Math.max(0, Math.min(287, Math.floor(mins / 5)));
                    if (reg === "US") return Math.max(0, Math.min(390, mins - 570));
                    if (reg === "HK") {
                      if (mins <= 720) return Math.max(0, Math.min(150, mins - 570));
                      if (mins < 780) return 150;
                      return Math.max(150, Math.min(330, 150 + (mins - 780)));
                    }
                    if (mins <= 690) return Math.max(0, Math.min(120, mins - 570));
                    if (mins < 780) return 120;
                    return Math.max(120, Math.min(240, 120 + (mins - 780)));
                  };
                  let progress = 1.0;
                  const _nowHms = (() => {
                    const nowD = new Date();
                    const tz = region === "US" ? "America/New_York" : "Asia/Shanghai";
                    try {
                      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(nowD);
                      const hh = Number((parts.find((x) => x.type === "hour") || {}).value || 0);
                      const mm = Number((parts.find((x) => x.type === "minute") || {}).value || 0);
                      return hh * 100 + mm;
                    } catch (_) { return 0; }
                  })();
                  const _closeHhmm = region === "US" ? (isHalfDay ? 1300 : 1600) : (region === "HK" ? (isHalfDay ? 1200 : 1600) : 1500);
                  const sessionEnded = region === "CRYPTO" ? false : ((mNorm && dNorm && dNorm < mNorm) || (mNorm && dNorm === mNorm && !mktOpen && _nowHms >= _closeHhmm));
                  if (!sessionEnded) {
                    const slot = timeToSlot(region, lastT);
                    if (slot !== null && totalSlots > 1) {
                      progress = Math.round(Math.max(0, Math.min(1, slot / (totalSlots - 1))) * 10000) / 10000;
                    } else {
                      progress = Math.round(Math.max(0, Math.min(1, Math.max(0, rawPairs.length - 1) / (totalSlots - 1))) * 10000) / 10000;
                    }
                  }
                  const pcVal = (intraRes.prev_close != null && Number.isFinite(Number(intraRes.prev_close)) && Number(intraRes.prev_close) > 0)
                    ? Number(intraRes.prev_close)
                    : pDec[0];
                  const sparkMeta = resolveIntradayContractMeta({
                    points: intraRes.points,
                    region,
                    tradeDate: dNorm,
                    isOpen: mktOpen && !sessionEnded && intraRes.is_open !== false,
                    source: intraRes.source,
                    prevClose: pcVal,
                    avgPrice: intraRes.avg_price,
                    forceStale: intraRes.status === "prev_day" && intraRes.stale === true,
                    marketToday: mktDate,
                  });
                  built = {
                    d: sparkMeta.trade_date,
                    trade_date: sparkMeta.trade_date,
                    status: sparkMeta.status,
                    source: sparkMeta.source,
                    pc: sparkMeta.prev_close != null ? sparkMeta.prev_close : pcVal,
                    prev_close: sparkMeta.prev_close != null ? sparkMeta.prev_close : pcVal,
                    avg_price: sparkMeta.avg_price,
                    p: pDec,
                    t: tDec,
                    points: dec.pairs,
                    min: Math.min(...pDec),
                    max: Math.max(...pDec),
                    open: roundAdaptivePrice(pDec[0], 1000),
                    total_slots: totalSlots,
                    raw_count: rawPairs.length,
                    last_t: lastT,
                    region,
                    progress,
                    is_half_day: isHalfDay,
                    is_open: sparkMeta.is_open,
                    market_open: sparkMeta.is_open,
                    is_prev_day: sparkMeta.is_prev_day,
                    stale: sparkMeta.stale,
                    mode: "intraday",
                  };
                }
              }
              // 2) v20.5.0: Never fabricate 20d pseudo-intraday; fallback ONLY to real intraday LKG or honest unavailable
              if (!built) {
                const liveLkg = this._sparkLiveCache.get(sid);
                const diskLkg = (this.store.sparkCache && this.store.sparkCache[sid]) ? this.store.sparkCache[sid] : null;
                if (diskLkg && diskLkg.mode !== "intraday") {
                  delete this.store.sparkCache[sid];
                  dirty = true;
                }
                const lkgCand = (liveLkg && liveLkg.obj && liveLkg.obj.mode === "intraday" && Array.isArray(liveLkg.obj.p) && liveLkg.obj.p.length >= 1)
                  ? liveLkg.obj
                  : ((diskLkg && diskLkg.mode === "intraday" && Array.isArray(diskLkg.p) && diskLkg.p.length >= 1) ? diskLkg : null);
                if (lkgCand) {
                  const lkgMeta = resolveIntradayContractMeta({
                    points: lkgCand.p,
                    region,
                    tradeDate: lkgCand.trade_date || lkgCand.d,
                    isOpen: false,
                    source: lkgCand.source,
                    prevClose: lkgCand.prev_close != null ? lkgCand.prev_close : lkgCand.pc,
                    avgPrice: lkgCand.avg_price,
                    forceStale: true,
                    marketToday: mktDate,
                  });
                  const _isHalfLkg = (region === "HK" && HK_HALF_DAYS.has(mktDate)) || (region === "US" && US_HALF_DAYS.has(mktDate));
                  const _defSlotsLkg = region === "CRYPTO" ? 288 : (region === "US" ? (_isHalfLkg ? 211 : 391) : (region === "HK" ? (_isHalfLkg ? 151 : 331) : 241));
                  built = Object.assign({}, lkgCand, {
                    d: lkgMeta.trade_date,
                    trade_date: lkgMeta.trade_date,
                    status: "prev_day",
                    source: lkgMeta.source,
                    pc: lkgMeta.prev_close,
                    prev_close: lkgMeta.prev_close,
                    avg_price: lkgMeta.avg_price,
                    points: Array.isArray(lkgCand.points)
                      ? lkgCand.points
                      : lkgCand.p.map((pv, idx) => ({ t: (Array.isArray(lkgCand.t) && lkgCand.t[idx]) || "", p: pv })),
                    total_slots: Number(lkgCand.total_slots) > 1 ? Number(lkgCand.total_slots) : _defSlotsLkg,
                    progress: Number.isFinite(Number(lkgCand.progress)) ? Number(lkgCand.progress) : 1,
                    is_half_day: _isHalfLkg,
                    region,
                    is_open: false,
                    market_open: false,
                    is_prev_day: true,
                    stale: true,
                    mode: "intraday",
                  });
                } else {
                  const qSnapUnavail = this.data.getLatestQuoteSnapshot(sid);
                  const pcUnavail = (qSnapUnavail && Number.isFinite(Number(qSnapUnavail.prev_close)) && Number(qSnapUnavail.prev_close) > 0)
                    ? Number(qSnapUnavail.prev_close)
                    : null;
                  const _isHalfU = (region === "HK" && HK_HALF_DAYS.has(mktDate)) || (region === "US" && US_HALF_DAYS.has(mktDate));
                  const _defSlotsU = region === "CRYPTO" ? 288 : (region === "US" ? (_isHalfU ? 211 : 391) : (region === "HK" ? (_isHalfU ? 151 : 331) : 241));
                  built = {
                    d: "",
                    trade_date: "",
                    status: "unavailable",
                    source: null,
                    pc: pcUnavail,
                    prev_close: pcUnavail,
                    avg_price: null,
                    p: [],
                    t: [],
                    points: [],
                    progress: 0,
                    total_slots: _defSlotsU,
                    is_half_day: _isHalfU,
                    region,
                    is_open: false,
                    market_open: false,
                    is_prev_day: false,
                    stale: true,
                    mode: "intraday",
                  };
                }
              }
              if (built) {
                const qSnapBuilt = this.data.getLatestQuoteSnapshot(sid);
                built = alignSparkWithQuote(built, qSnapBuilt, mktDate);
                sparks[sid] = built;
                fetchedCount++;
                if (built.mode === "intraday" && Array.isArray(built.p) && built.p.length >= 1) {
                  this.data._lruSet(this._sparkLiveCache, sid, { ts: monoNow(), ttlMs: smartTtl, tradeDate: mktDate, obj: built }, 120);
                  this.store.sparkCache[sid] = Object.assign({}, built, { v: built.p });
                  dirty = true;
                }
              }
            } catch (err) {
              if (err && err.name === "AbortError") {
                abortedErr = err;
                break;
              }
            }
          }
        };
        const workers = [];
        const conc = Math.min(3, coldJobs.length);
        for (let wi = 0; wi < conc; wi++) workers.push(worker());
        await Promise.all(workers);
        if (dirty) this.store.saveSparkCache(false).catch(() => {});
        if (abortedErr) throw abortedErr;
        const pending = Array.from(pendingSet);
        const elapsedMs = Math.round(monoNow() - fetchStartM);
        return {
          ok: true,
          sparks,
          pending,
          market: mktStat,
          meta: {
            total: normIds.length,
            hits: cacheHits,
            fetched: fetchedCount,
            pending: pending.length,
            points: targetPoints,
            elapsed_ms: elapsedMs,
            budget_ms: BUDGET_MS,
            max_cold_fetch: MAX_COLD_FETCH,
          },
        };
      }
      if (pathname === "/api/monitor/auto_start") {
        const resAuto = this.autoStartMonitorIfCnTrading();
        return Object.assign({ ok: true }, resAuto);
      }
      if (pathname === "/api/monitor/test_notify") {
        const resN = await Native.notify(
          "浩子搞钱助手 · 手机通知测试成功",
          `A 股盘中每 ${Number(this.store.settings.monitor_interval || 180)} 秒自动巡检，仅触发买卖点或硬止损时推送，普通涨跌不打扰，同信号不重复。`
        );
        return Object.assign({ ok: !!(resN && resN.ok) }, resN || {});
      }
      if (pathname === "/api/search") {
        const res = await this.data.search(qs.get("q") || "", signal);
        const items = Array.isArray(res) ? res : (res.items || []);
        const remoteStatus = (res && res.remote_status) || "ok";
        return { ok: true, results: items, items, remote_status: remoteStatus };
      }
      if (pathname === "/api/settings") {
        if (m === "POST") {
          if (body && body.reset) {
            // Preserve WeChat & PC sync configuration on reset!
            const keepWechat = {
              wechat_push_enabled: this.store.settings.wechat_push_enabled,
              wechat_webhook_url: this.store.settings.wechat_webhook_url,
              wechat_quiet_start: this.store.settings.wechat_quiet_start,
              wechat_quiet_end: this.store.settings.wechat_quiet_end,
              wechat_push_monitor: this.store.settings.wechat_push_monitor,
              wechat_push_sim: this.store.settings.wechat_push_sim,
              use_pc_server: this.store.settings.use_pc_server,
              pc_server_url: this.store.settings.pc_server_url,
              radar_url: this.store.settings.radar_url,
              radar_sizing: this.store.settings.radar_sizing,
              price_alerts: this.store.settings.price_alerts,
              v1700_committed_fills: this.store.settings.v1700_committed_fills,
            };
            this.store.settings = Object.assign({}, DEFAULT_SETTINGS, keepWechat, { params: cleanParams(Quant.DEFAULT_PARAMS) });
          } else if (body && body.settings && typeof body.settings === "object" && !Array.isArray(body.settings)) {
            this.store.settings = sanitizeSettingsPatch(body.settings, this.store.settings);
          }
          const _pcBaseSetPost = (this.store.settings.use_pc_server && this.store.settings.pc_server_url) ? validatePcServerUrl(this.store.settings.pc_server_url) : "";
          if (_pcBaseSetPost && !this._isLanCircuitOpen(_pcBaseSetPost) && !(body && body.skip_pc_push)) {
            this.stopMonitor(false);
          }
          const prefSrc = this.store.settings.data_source || "auto";
          this.data.activeSource = prefSrc === "auto" ? "tencent" : prefSrc;
          this.data.klineCache.clear();
          this.data.quoteCache.clear();
          this.data.inflightKline.clear();
          this.data.inflightQuotes.clear();
          this.data._cacheEpoch = (this.data._cacheEpoch || 1) + 1;
          if (this._poolPromises) this._poolPromises.clear();
          this.guard.clearSoftCooldowns();
          this._lastPoolItems = null; this._lastPoolPayload = null; this._lastPoolKey = "";
          if (this._intraCache) this._intraCache.clear();
          if (this._sparkLiveCache) this._sparkLiveCache.clear();
          // v18.5.0: Preserve LKG fundamentals & profile caches across settings saves so info never blanks out
          if (Quant && typeof Quant.clearIndicatorCache === "function") Quant.clearIndicatorCache();
          const forceSaveSettings = !!(body && (body.reset || body.force_recover));
          await this.store.saveSettings(forceSaveSettings);
          if (this.store.settings.use_pc_server && this.store.settings.pc_server_url && !(body && body.skip_pc_push)) {
            const pcBase = validatePcServerUrl(this.store.settings.pc_server_url);
            if (pcBase && !this._isLanCircuitOpen(pcBase)) {
              const syncPayload = body && body.reset ? { reset: true } : {
                settings: {
                  mode: this.store.settings.mode,
                  range: this.store.settings.range,
                  data_source: this.store.settings.data_source,
                  monitor_interval: this.store.settings.monitor_interval,
                  wechat_push_enabled: this.store.settings.wechat_push_enabled,
                  wechat_webhook_url: this.store.settings.wechat_webhook_url,
                  wechat_quiet_start: this.store.settings.wechat_quiet_start,
                  wechat_quiet_end: this.store.settings.wechat_quiet_end,
                  wechat_push_monitor: this.store.settings.wechat_push_monitor,
                  wechat_push_sim: this.store.settings.wechat_push_sim,
                  params: this.store.settings.params,
                },
              };
              try {
                const postHdrs = { "Content-Type": "application/json", Origin: "haozi://app" };
                const tok = await this._getPcCsrfToken(pcBase, false, signal);
                if (tok) postHdrs["X-Haozi-CSRF"] = tok;
                let rPost = await Native.httpFetch(`${pcBase}/api/settings`, {
                  method: "POST",
                  headers: postHdrs,
                  body: JSON.stringify(syncPayload),
                  timeoutMs: 6000,
                  allowLanSync: true,
                });
                if (rPost && rPost.status === 403) {
                  const tok2 = await this._getPcCsrfToken(pcBase, true, signal);
                  if (tok2) postHdrs["X-Haozi-CSRF"] = tok2;
                  rPost = await Native.httpFetch(`${pcBase}/api/settings`, {
                    method: "POST",
                    headers: postHdrs,
                    body: JSON.stringify(syncPayload),
                    timeoutMs: 6000,
                    allowLanSync: true,
                  });
                }
                if (!rPost || rPost.status === 0) {
                  this._tripLanCircuit(pcBase, "settings_push_network_fail");
                } else if (rPost.ok) {
                  this._recordLanSuccess(pcBase);
                }
              } catch (pushErr) {
                if (!pushErr || pushErr.name !== "AbortError") {
                  this._tripLanCircuit(pcBase, String((pushErr && pushErr.message) || "settings_push_error"));
                }
              }
            }
          }
        } else if (this.store.settings.use_pc_server && this.store.settings.pc_server_url) {
          const pcBase = validatePcServerUrl(this.store.settings.pc_server_url);
          if (pcBase) {
            if (this._isLanCircuitOpen(pcBase)) {
              return { ok: true, settings: this.store.settings, offline_fallback: true, source_mode: "local_fallback", error_hint: "电脑端暂时离线（熔断冷却中），已使用本机设置" };
            }
            const probeSet = await this._ensureLanReachable(pcBase, signal);
            if (!probeSet || !probeSet.ok) {
              return { ok: true, settings: this.store.settings, offline_fallback: true, source_mode: "local_fallback", error_hint: (probeSet && probeSet.reason) || "电脑端暂时离线，已使用本机设置" };
            }
            try {
              const rPc = await Native.httpFetch(`${pcBase}/api/settings`, { timeoutMs: 1500, priority: "realtime", allowLanSync: true, signal });
              if (!rPc || rPc.status === 0) {
                this._tripLanCircuit(pcBase);
                return { ok: true, settings: this.store.settings, offline_fallback: true, source_mode: "local_fallback", error_hint: "电脑端连接失败，已使用本机设置" };
              }
              if (rPc.status === 403) {
                return { ok: true, settings: this.store.settings, offline_fallback: true, lan_settings_forbidden: true, source_mode: "local_fallback", error_hint: "电脑端拒绝局域网读取设置（HTTP 403），已使用本机设置" };
              }
              if (rPc.ok) this._recordLanSuccess(pcBase);
              const rPcText = (rPc && rPc.ok && typeof rPc.text === "string") ? rPc.text : (rPc && rPc.body ? rPc.body : "{}");
              const jPc = JSON.parse(rPcText || "{}");
              if (jPc && isPlainObject(jPc.settings)) {
                const remotePatch = {};
                if (jPc.settings.mode) remotePatch.mode = jPc.settings.mode;
                if (jPc.settings.range) remotePatch.range = jPc.settings.range;
                if (jPc.settings.data_source) remotePatch.data_source = jPc.settings.data_source;
                if (jPc.settings.monitor_interval != null) remotePatch.monitor_interval = jPc.settings.monitor_interval;
                for (const wk of ["wechat_push_enabled", "wechat_webhook_url", "wechat_quiet_start", "wechat_quiet_end", "wechat_push_monitor", "wechat_push_sim"]) {
                  if (jPc.settings[wk] !== undefined) {
                    if (wk === "wechat_webhook_url" && typeof jPc.settings[wk] === "string" && jPc.settings[wk].trim().startsWith("****")) {
                      continue;
                    }
                    remotePatch[wk] = jPc.settings[wk];
                  }
                }
                if (isPlainObject(jPc.settings.params)) remotePatch.params = jPc.settings.params;
                this.store.settings = sanitizeSettingsPatch(remotePatch, this.store.settings);
                await this.store.saveSettings(false).catch(() => {});
              }
            } catch (setErr) {
              if (setErr && setErr.name === "AbortError") throw setErr;
              this._tripLanCircuit(pcBase);
              return { ok: true, settings: this.store.settings, offline_fallback: true, source_mode: "local_fallback", error_hint: "电脑端暂时离线，已使用本机设置" };
            }
          }
        }
        return { ok: true, settings: this.store.settings };
      }
      if (pathname === "/api/range_stats") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/range_stats" };
        try {
        const b = body || {};
        const secid = String(b.secid || "").trim();
        if (!secid) return { ok: false, error: "缺少股票代码 (secid)" };
        const meta = inferMeta(secid, b.hint || b.name);
        const params = Quant.normalizeParams(Object.assign({}, this.store.settings.params, isPlainObject(b.params) ? b.params : {}));
        const [kl, qMap] = await Promise.all([
          this.data.getKline(meta.secid, this.store.settings.data_source, false, signal),
          this.data.getQuotes([meta.secid], this.store.settings.data_source, signal, false).catch(() => ({})),
        ]);
        const liveQ = qMap[meta.secid];
        if (liveQ && liveQ.name && liveQ.name !== meta.code) meta.name = liveQ.name;
        let mergedBars = mergeLiveQuoteIntoBars(kl.bars, liveQ, meta.region);
        let h300Bars = null, cybBars = null;
        const pMeta = parseSecid(meta.secid);
        const isCnIndex = pMeta.region === "CN" && ((pMeta.market === "1" && /^000\d{3}$/.test(pMeta.code)) || (pMeta.market === "0" && /^399\d{3}$/.test(pMeta.code)));
        if (!isCnIndex && meta.asset_type !== "index" && String(meta.region || "CN").toUpperCase() === "CN") {
          try {
            const _l1RaceRs = Promise.all([
              this.data.getKline("1.000300", null, false, signal).catch(() => null),
              this.data.getKline("0.399006", null, false, signal).catch(() => null),
            ]);
            const [r300, rCyb] = await Promise.race([
              _l1RaceRs,
              new Promise((resolve) => setTimeout(() => resolve([null, null]), 1840)),
            ]);
            h300Bars = (r300 && Array.isArray(r300.bars)) ? r300.bars : null;
            cybBars = (rCyb && Array.isArray(rCyb.bars)) ? rCyb.bars : null;
            if (typeof Quant.attachL1MarketFlags === "function" && (h300Bars || cybBars)) {
              mergedBars = Quant.attachL1MarketFlags(mergedBars, h300Bars, cybBars);
            }
          } catch (_) {}
        }
        const ind = await _v970QuantWorker.call("computeIndicators", { bars: mergedBars, params, code: meta.secid });
        return await _v970QuantWorker.call("computeRangeStats", {
          ind,
          opts: {
            start_date: b.start_date || "",
            end_date: b.end_date || "",
            mode: b.mode || this.store.settings.mode || "s1_vol_tgt",
            code: meta.secid,
            name: b.name || meta.name,
            asset_type: b.asset_type || meta.asset_type || "stock",
            is_index: isCnIndex || (b.asset_type || meta.asset_type) === "index",
            limit_pct: b.limit_pct,
            params,
            hs300Bars: h300Bars,
            cybBars: cybBars,
          },
        });
        } catch (rsErr) {
          if (rsErr && rsErr.name === "AbortError") throw rsErr;
          return { ok: false, error: String((rsErr && rsErr.message) || rsErr || "区间统计计算失败") };
        }
      }
      if (pathname === "/api/analyze") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/analyze" };
        const b = body || {};
        const secid = String(b.secid || "").trim();
        if (!secid) {
          return { ok: false, error: "缺少股票代码 (secid)" };
        }
        if (secid.startsWith("__") && secid.endsWith("__")) {
          return await this.handleAnalyzeSpecial(secid, b, signal);
        }
        const meta = inferMeta(secid, b.hint || b.name);
        const mode = Quant.normalizeMode(b.mode || this.store.settings.mode || "auto_best");
        const rangeKey = b.range || this.store.settings.range || "1y";
        const params = Quant.normalizeParams(Object.assign({}, this.store.settings.params, isPlainObject(b.params) ? b.params : {}));
        const [kl, qMap] = await Promise.all([
          this.data.getKline(meta.secid, this.store.settings.data_source, !!b.refresh, signal),
          this.data.getQuotes([meta.secid], this.store.settings.data_source, signal, !!b.refresh).catch(() => ({})),
        ]);
        const lastBar = kl.bars[kl.bars.length - 1];
        const prevBar = kl.bars.length > 1 ? kl.bars[kl.bars.length - 2] : lastBar;
        const liveQ = qMap[meta.secid];
        const quote = liveQ || {
          secid: meta.secid,
          code: meta.code,
          name: meta.name,
          price: lastBar.close,
          open: lastBar.open,
          high: lastBar.high,
          low: lastBar.low,
          prev_close: prevBar.close,
          change: Math.round((lastBar.close - prevBar.close) * 1000) / 1000,
          change_pct: prevBar.close > 0 ? Math.round(((lastBar.close / prevBar.close) - 1) * 10000) / 100 : 0,
          timestamp: lastBar.date,
          source: kl.source,
        };
        if (quote.name && quote.name !== meta.code) meta.name = quote.name;
        const pMeta = parseSecid(meta.secid);
        const isOverviewIndex = OVERVIEW_INDICES.some((o) => o.secid === meta.secid && o.asset_type === "index");
        const isCnIndex = pMeta.region === "CN" && ((pMeta.market === "1" && /^000\d{3}$/.test(pMeta.code)) || (pMeta.market === "0" && /^399\d{3}$/.test(pMeta.code)));
        const isIndex = isOverviewIndex || isCnIndex || meta.asset_type === "index";
        const rawRadarMult = b.radar_st_mult !== undefined ? b.radar_st_mult : qs.get("radar_st_mult");
        const radarStMult = typeof Quant.normalizeRadarStMult === "function"
          ? Quant.normalizeRadarStMult(rawRadarMult)
          : (() => {
              if (rawRadarMult === null || rawRadarMult === undefined || rawRadarMult === "" || typeof rawRadarMult === "boolean") return null;
              const n = Number(rawRadarMult);
              return (Number.isFinite(n) && n >= 1.0 && n <= 6.0) ? Math.round(n * 100) / 100 : null;
            })();
        let mergedBars = mergeLiveQuoteIntoBars(kl.bars, liveQ, meta.region);
        const _needCnL1 = !isIndex && String(meta.region || "CN").toUpperCase() === "CN" && typeof Quant.attachL1MarketFlags === "function";
        let _l1Ready = !_needCnL1;
        if (_needCnL1) {
          try {
            if (!this._l1LastGood) {
              this._l1LastGood = { h300: [], cyb: [] };
              try {
                const _rawL1 = typeof localStorage !== "undefined" ? localStorage.getItem("hz_l1_idx_v1") : null;
                if (_rawL1) {
                  const _pL1 = JSON.parse(_rawL1);
                  if (_pL1 && Array.isArray(_pL1.h300)) this._l1LastGood.h300 = _pL1.h300;
                  if (_pL1 && Array.isArray(_pL1.cyb)) this._l1LastGood.cyb = _pL1.cyb;
                }
              } catch (_) {}
            }
            // Never pass per-request AbortSignal to L1 index fetches so mode/stock switches never abort L1 warming
            const _l1RaceAn = Promise.all([
              this.data.getKline("1.000300", null, false, null).catch(() => null),
              this.data.getKline("0.399006", null, false, null).catch(() => null),
            ]);
            const [h300Res, cybRes] = await Promise.race([
              _l1RaceAn,
              new Promise((resolve) => setTimeout(() => resolve([null, null]), 4500)),
            ]);
            let h300Bars = (h300Res && Array.isArray(h300Res.bars) && h300Res.bars.length >= 60) ? h300Res.bars : [];
            let cybBars = (cybRes && Array.isArray(cybRes.bars) && cybRes.bars.length >= 60) ? cybRes.bars : [];
            if (h300Bars.length >= 60 || cybBars.length >= 60) {
              if (h300Bars.length >= 60) this._l1LastGood.h300 = h300Bars.map((x) => ({ date: x.date, close: x.close }));
              if (cybBars.length >= 60) this._l1LastGood.cyb = cybBars.map((x) => ({ date: x.date, close: x.close }));
              try {
                if (typeof localStorage !== "undefined") {
                  localStorage.setItem("hz_l1_idx_v1", JSON.stringify({
                    ts: Date.now(),
                    h300: this._l1LastGood.h300.slice(-800),
                    cyb: this._l1LastGood.cyb.slice(-800),
                  }));
                }
              } catch (_) {}
            }
            if (h300Bars.length < 60 && this._l1LastGood.h300.length >= 60) h300Bars = this._l1LastGood.h300;
            if (cybBars.length < 60 && this._l1LastGood.cyb.length >= 60) cybBars = this._l1LastGood.cyb;
            if (h300Bars.length >= 60 || cybBars.length >= 60) {
              mergedBars = Quant.attachL1MarketFlags(mergedBars, h300Bars, cybBars);
              _l1Ready = true;
            }
          } catch (_) {}
        }
        const extraOpts = {
          region: meta.region, code: meta.secid, name: meta.name, isIndex, radar_st_mult: radarStMult,
        };
        const result = typeof this.analyzeFullWithWorker === "function"
          ? await this.analyzeFullWithWorker(mergedBars, mode, params, rangeKey, b.start || b.custom_start, b.end || b.custom_end, extraOpts)
          : Quant.analyzeFull(mergedBars, mode, params, rangeKey, b.start || b.custom_start, b.end || b.custom_end, extraOpts);
        if (result && typeof result === "object") result.l1_ready = _l1Ready;
        if (radarStMult !== null) {
          meta.radar_st_mult = radarStMult;
          meta.radar_stop_price = (result.latest && result.latest.radar_stop_price != null)
            ? result.latest.radar_stop_price
            : (result.radar_stop_price ?? null);
          meta.radar_stop_space_pct = (result.latest && result.latest.radar_stop_space_pct != null)
            ? result.latest.radar_stop_space_pct
            : null;
          meta.radar_aligned = !!result.radar_aligned;
        }
        if (liveQ && Number(liveQ.price) > 0 && liveQ.change_pct != null && Array.isArray(result.bars) && result.bars.length) {
          const _lastB = result.bars[result.bars.length - 1];
          const _qD = _normIsoDateStr(liveQ.date);
          const _lastD = _lastB ? _normIsoDateStr(_lastB.date) : "";
          const _qPx = Number(liveQ.price);
          const _lastClose = _lastB ? Number(_lastB.close) : NaN;
          const _pxMatched = Number.isFinite(_lastClose) && _lastClose > 0 && Math.abs(_lastClose - _qPx) <= Math.max(0.01, _qPx * 1e-4);
          if (_lastB && _qD && _lastD === _qD && _pxMatched) {
            _lastB.change_pct = Number(liveQ.change_pct);
            if (result.latest && typeof result.latest === "object") result.latest.change_pct = Number(liveQ.change_pct);
          }
        }
        if ((meta.asset_type === "otc_fund" || (kl && (kl.is_otc_fund || String(kl.source || "").includes("eastmoney_fund")))) && typeof window !== "undefined" && window.HaoziOtcFundKit) window.HaoziOtcFundKit.applyOtcFundOverlay(result, meta.asset_type === "otc_fund" ? meta.secid : ("of." + parseSecid(meta.secid).code));
        if (result && typeof result === "object") {
          const resBars = Array.isArray(result.bars) ? result.bars : [];
          if (resBars.length && Array.isArray(result.trades) && result.trades.length) {
            const barDateIdx = new Map();
            const barDates = new Array(resBars.length);
            for (let bi = 0; bi < resBars.length; bi++) {
              const bd = _normIsoDateStr(resBars[bi] && resBars[bi].date) || String((resBars[bi] && resBars[bi].date) || "").slice(0, 10);
              barDates[bi] = bd;
              if (bd && !barDateIdx.has(bd)) barDateIdx.set(bd, bi);
            }
            const lastBarIdx = resBars.length - 1;
            for (const tr of result.trades) {
              if (!tr || typeof tr !== "object") continue;
              if (!Number.isInteger(tr.entry_plot_index)) {
                const eDate = _normIsoDateStr(tr.entry_date) || String(tr.entry_date || "").slice(0, 10);
                if (eDate && barDateIdx.has(eDate)) {
                  tr.entry_plot_index = barDateIdx.get(eDate);
                } else if (eDate) {
                  if (barDates[0] && eDate < barDates[0]) {
                    tr.entry_plot_index = 0;
                  } else {
                    let foundIdx = lastBarIdx;
                    for (let bi = 0; bi < barDates.length; bi++) {
                      if (barDates[bi] && barDates[bi] >= eDate) { foundIdx = bi; break; }
                    }
                    tr.entry_plot_index = foundIdx;
                  }
                }
              }
              if (!Number.isInteger(tr.exit_plot_index)) {
                const xDate = _normIsoDateStr(tr.exit_date) || String(tr.exit_date || "").slice(0, 10);
                if (xDate && barDateIdx.has(xDate)) {
                  tr.exit_plot_index = barDateIdx.get(xDate);
                } else if (xDate) {
                  if (barDates[0] && xDate < barDates[0]) {
                    tr.exit_plot_index = 0;
                  } else {
                    let foundIdx = lastBarIdx;
                    for (let bi = barDates.length - 1; bi >= 0; bi--) {
                      if (barDates[bi] && barDates[bi] <= xDate) { foundIdx = bi; break; }
                    }
                    tr.exit_plot_index = foundIdx;
                  }
                }
              }
            }
          }
          const backfillDrawdown = (curve) => {
            if (!Array.isArray(curve) || !curve.length) return;
            let peak = 0;
            for (const pt of curve) {
              if (!pt || typeof pt !== "object") continue;
              const rawEq = Number(pt.equity);
              const rawStrat = Number(pt.strategy);
              const val = (Number.isFinite(rawEq) && rawEq > 0) ? rawEq : ((Number.isFinite(rawStrat) && rawStrat > 0) ? rawStrat : NaN);
              if (Number.isFinite(val) && val > peak) peak = val;
              if (pt.drawdown_pct === null || pt.drawdown_pct === undefined || !Number.isFinite(Number(pt.drawdown_pct))) {
                const dd = (peak > 0 && Number.isFinite(val)) ? ((val / peak) - 1) * 100 : 0;
                const ddR2 = Math.round(dd * 100) / 100;
                pt.drawdown_pct = Object.is(ddR2, -0) ? 0 : ddR2;
              }
            }
          };
          backfillDrawdown(result.equity);
          backfillDrawdown(result.equity_curve);
        }
        const payload = Object.assign(result, {
          ok: true,
          meta,
          quote,
          market: buildMarketStatus(),
          data_source: SOURCE_LABELS[kl.source] || kl.source,
          source: kl.source,
          adjusted: kl.adjusted !== false,
          fromOfflineCache: Boolean(kl.fromOfflineCache),
          cachedAt: kl.cachedAt || null,
          updated: cnTimeStr(),
        });
        payload.readiness_5d = _v1100BuildReadiness5D(payload);
        return payload;
      }
      if (pathname === "/api/v6/portfolio") {
        const rangeKey = qs.get("range") || "1y";
        const items = BUILTIN_STOCKS.slice(0, 10);
        const qMap = await this.data.getQuotes(items.map((x) => x.secid), this.store.settings.data_source, signal).catch(() => ({}));
        const perStock = items.map((s) => {
          const q = qMap[s.secid] || {};
          return {
            secid: s.secid,
            name: s.name,
            sector: s.sector,
            total_return_pct: q.change_pct || 0,
            max_drawdown_pct: 0,
            trades: 0,
            win_rate_pct: 0,
            hold_days: 0,
          };
        });
        const today = localDateStr();
        return {
          ok: true,
          mode_label: `${Quant.MODE_LABELS[resolveExecMode(this.store.settings.mode)] || "双核驭波"} · 全仓单票轮动`,
          range: { start: today, end: today, days: Quant.RANGE_DAYS[rangeKey] || 365 },
          max_slots: 1,
          initial_capital: this.store.settings.params.initial_capital || 1000000,
          cash_annual_rf_pct: 1.8,
          utilization_pct: 0,
          final_w: 100,
          total_return_pct: 0,
          annual_return_pct: 0,
          max_drawdown_pct: 0,
          equity: [],
          per_stock: perStock,
          skipped: [],
        };
      }
      if (pathname === "/api/fundamentals") {
        const rawSid = String(qs.get("secid") || "").trim();
        if (!rawSid || !isValidSecid(rawSid)) return { ok: false, error: "无效的股票代码" };
        const parsed = parseSecid(rawSid);
        const secid = parsed.secid;
        const forceRef = qs.get("refresh") === "1";
        if (forceRef) {
          if (this.guard && typeof this.guard.clearSoftCooldowns === "function") this.guard.clearSoftCooldowns(true);
          if (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub && typeof window.HaoziQuoteHub.hub.clearSoftCooldowns === "function") {
            window.HaoziQuoteHub.hub.clearSoftCooldowns("fundamentals_refresh");
          }
        }
        this._fundCache = this._fundCache || new Map();
        const fHit = this._fundCache.get(secid);
        if (!forceRef && fHit && fHit.tradeDate === localDateStr() && (monoNow() - fHit.ts) < 60000) {
          this.data._lruSet(this._fundCache, secid, fHit, 60);
          return { ok: true, data: fHit.data };
        }
        const meta = inferMeta(secid);
        if (parsed.region === "CRYPTO") {
          const qMap = await this.data.getQuotes([secid], this.store.settings.data_source || "auto", signal, forceRef);
          const q = qMap && qMap[secid] ? qMap[secid] : {};
          const cData = {
            secid,
            code: parsed.code,
            name: meta.name,
            region: "CRYPTO",
            currency: "USD",
            asset_type: "crypto",
            price: q.price || null,
            prev_close: q.prev_close || null,
            open: q.open || null,
            high: q.high || null,
            low: q.low || null,
            change_pct: q.change_pct != null ? q.change_pct : null,
            volume: q.volume || null,
            amount: q.amount || null,
            sector: meta.sector,
            market_label: "加密",
            type_label: "加密货币",
            source: q.source || "binance",
          };
          this.data._lruSet(this._fundCache, secid, { ts: monoNow(), tradeDate: localDateStr(), data: cData }, 60);
          return { ok: true, data: cData };
        }
        const isIdx = isIndexSecid(secid, meta);
        const isFundOrIdx = isIdx || meta.asset_type === "fund" || meta.asset_type === "bond";
        // v18.5.0: Guaranteed field-level enrichment (Tencent + EastMoney) + persistent LKG fallback
        // v18.5.0: Single-flight LKG loader (prevents disk wipe race) + marketDateStr tradeDate isolation
        const mktDate = typeof marketDateStr === "function" ? marketDateStr(parsed.region) : localDateStr();
        const _ensureFundLkg = async () => {
          if (this._fundLkgMap) return this._fundLkgMap;
          if (!this._fundLkgLoadPromise) {
            this._fundLkgLoadPromise = Native.storageGet("fundamentals_lkg_v1")
              .then((raw) => {
                const parsedLkg = (raw && typeof raw === "string") ? JSON.parse(raw) : raw;
                this._fundLkgMap = (parsedLkg && typeof parsedLkg === "object" && !Array.isArray(parsedLkg)) ? parsedLkg : {};
                return this._fundLkgMap;
              })
              .catch(() => (this._fundLkgMap = {}));
          }
          return this._fundLkgLoadPromise;
        };
        const _saveFundLkg = async (dObj) => {
          try {
            const map = await _ensureFundLkg();
            const prev = Object.assign({}, map[secid] || {});
            if (prev.tradeDate && prev.tradeDate !== mktDate) {
              delete prev.turnover; delete prev.amplitude; delete prev.amount_yi; delete prev.price;
            }
            const posOnly = new Set(["total_cap_yi", "float_cap_yi", "price"]);
            for (const k of ["price", "prev_close", "total_cap_yi", "float_cap_yi", "pe_ttm", "pb", "turnover", "amount_yi", "amplitude", "currency", "source", "updated"]) {
              const v = dObj[k];
              if (v == null || v === "") continue;
              if (posOnly.has(k) && Number(v) <= 0) continue;
              if (k === "pe_ttm" && Number(v) === 0) continue;
              prev[k] = v;
            }
            prev.secid = secid;
            prev.tradeDate = mktDate;
            delete map[secid];
            map[secid] = prev;
            const keys = Object.keys(map);
            if (keys.length > 80) delete map[keys[0]];
            this._scheduleFundLkgSave();
          } catch (_) {}
        };
        const _lkgAll = await _ensureFundLkg();
        const lkgRaw = (fHit && fHit.data) || _lkgAll[secid] || {};
        const lkgSameDay = !lkgRaw.tradeDate || lkgRaw.tradeDate === mktDate;
        const lkgPrev = lkgSameDay ? lkgRaw : { total_cap_yi: lkgRaw.total_cap_yi, float_cap_yi: lkgRaw.float_cap_yi, pe_ttm: lkgRaw.pe_ttm, pb: lkgRaw.pb, currency: lkgRaw.currency, source: lkgRaw.source };
        const srcOrder = ["tencent", "eastmoney"];
        const userSrc = String(this.store.settings.data_source || "auto");
        if (userSrc === "eastmoney") srcOrder.reverse();
        let qMerged = {};
        const _mergeFundQ = (qi) => {
          if (!qi || typeof qi !== "object") return;
          for (const [k, v] of Object.entries(qi)) {
            const emptyCur = qMerged[k] == null || qMerged[k] === "" || (["total_cap_yi", "float_cap_yi"].includes(k) && Number(qMerged[k]) <= 0) || (k === "pe_ttm" && Number(qMerged[k]) === 0);
            const validNew = v != null && v !== "" && !(["total_cap_yi", "float_cap_yi"].includes(k) && Number(v) <= 0) && !(k === "pe_ttm" && Number(v) === 0);
            if (emptyCur && validNew) qMerged[k] = v;
          }
        };
        // v25.3.1 QuoteGuardian 4源并行竞速（彻底消除旧串行瀑布69秒卡死，最快150ms~1.5s出齐总市值/PE/换手）
        const _fundOpts = { forceRefresh: Boolean(forceRef) };
        const _hasFullCore = () => !isFundOrIdx
          ? (qMerged.total_cap_yi != null && qMerged.pe_ttm != null && qMerged.turnover != null)
          : ((!isIdx && qMerged.turnover != null) || qMerged.amplitude != null);
        const _probeTencent = async () => {
          try {
            const qm = await this.data.fetchQuotesTencentBatch([secid], signal, _fundOpts);
            return (qm && qm[secid]) ? { tag: "tencent", data: qm[secid] } : null;
          } catch (_) { return null; }
        };
        const _probeEastmoney = async () => {
          try {
            const emGetUrl = `https://push2.eastmoney.com/api/qt/stock/get?fltt=2&invt=2&secid=${encodeURIComponent(secid)}&fields=f43,f57,f58,f60,f116,f117,f162,f167,f168,f171`;
            const emJson = JSON.parse(await this.guard.fetchText(emGetUrl, { sourceId: "eastmoney", signal, timeoutMs: 3200, retries: 1, ignoreCooldown: Boolean(forceRef), noDedup: Boolean(forceRef), headers: { Referer: "https://quote.eastmoney.com/" } }));
            const d = emJson && emJson.data;
            if (!d) return null;
            return {
              tag: "eastmoney",
              data: {
                price: Number(d.f43) > 0 ? Number(d.f43) : null,
                prev_close: Number(d.f60) > 0 ? Number(d.f60) : null,
                total_cap_yi: Number(d.f116) > 0 ? Math.round((Number(d.f116) / 1e8) * 100) / 100 : null,
                float_cap_yi: Number(d.f117) > 0 ? Math.round((Number(d.f117) / 1e8) * 100) / 100 : null,
                pe_ttm: (d.f162 != null && d.f162 !== "-" && Number.isFinite(Number(d.f162))) ? Number(d.f162) : null,
                pb: (d.f167 != null && d.f167 !== "-" && Number.isFinite(Number(d.f167))) ? Number(d.f167) : null,
                turnover: (d.f168 != null && d.f168 !== "-" && Number.isFinite(Number(d.f168))) ? Number(d.f168) : null,
                amplitude: (d.f171 != null && d.f171 !== "-" && Number.isFinite(Number(d.f171))) ? Number(d.f171) : null,
                source: "eastmoney",
              },
            };
          } catch (_) { return null; }
        };
        const _probeBaidu = async () => {
          if (isFundOrIdx || parsed.region !== "CN") return null;
          try {
            const bdUrl = `https://finance.pae.baidu.com/vapi/v1/getquotation?srcid=5353&all=1&pointType=string&group=quotation_kline_ab&query=${encodeURIComponent(parsed.code)}&code=${encodeURIComponent(parsed.code)}&market_type=ab&new_repl=1`;
            const bdObj = JSON.parse(await this.guard.fetchText(bdUrl, { sourceId: "baidu", signal, timeoutMs: 3400, retries: 1, ignoreCooldown: Boolean(forceRef), noDedup: Boolean(forceRef), headers: { Accept: "application/json" } }));
            const bdList = bdObj && bdObj.Result && bdObj.Result.pankouinfos && Array.isArray(bdObj.Result.pankouinfos.list) ? bdObj.Result.pankouinfos.list : [];
            if (!bdList.length) return null;
            const _parseYi = (raw) => {
              const s = String(raw || "").trim();
              const m = /^([+-]?\d+(?:\.\d+)?)\s*(万亿|亿|万)?/.exec(s);
              if (!m) return null;
              let v = Number(m[1]);
              if (!Number.isFinite(v) || v <= 0) return null;
              if (m[2] === "万亿") v *= 10000;
              else if (m[2] === "万") v /= 10000;
              return Math.round(v * 100) / 100;
            };
            const _parseNum = (raw) => {
              const n = Number(String(raw || "").replace(/[%倍,\s]/g, ""));
              return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
            };
            const bdPatch = { source: "百度股市通 (Guardian自愈)" };
            for (const item of bdList) {
              const nm = String((item && item.name) || "");
              const val = item && item.value;
              if (nm === "总市值" && bdPatch.total_cap_yi == null) bdPatch.total_cap_yi = _parseYi(val);
              else if (nm === "流通市值" && bdPatch.float_cap_yi == null) bdPatch.float_cap_yi = _parseYi(val);
              else if ((nm === "市盈率(TTM)" || nm === "市盈率(动)" || nm === "市盈率") && bdPatch.pe_ttm == null) bdPatch.pe_ttm = _parseNum(val);
              else if (nm === "市净率" && bdPatch.pb == null) bdPatch.pb = _parseNum(val);
              else if (nm === "换手率" && bdPatch.turnover == null) bdPatch.turnover = _parseNum(val);
              else if (nm === "振幅" && bdPatch.amplitude == null) bdPatch.amplitude = _parseNum(val);
            }
            return (bdPatch.total_cap_yi != null || bdPatch.pe_ttm != null || bdPatch.turnover != null) ? { tag: "baidu", data: bdPatch } : null;
          } catch (_) { return null; }
        };
        const _probeYahooCrumb = async () => {
          if (isFundOrIdx) return null;
          const ySym = toYahooSym(secid);
          if (!ySym) return null;
          try {
            let yText = "";
            if (typeof Native !== "undefined" && Native && typeof Native.yahooQuote === "function") {
              const yNative = await Native.yahooQuote(ySym, 5000).catch(() => null);
              if (yNative && yNative.ok && yNative.text) yText = String(yNative.text);
            }
            if (!yText) {
              const yUrl = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(ySym)}`;
              yText = await this.guard.fetchText(yUrl, { sourceId: "yahoo", signal, timeoutMs: 3200, retries: 1, ignoreCooldown: Boolean(forceRef), noDedup: Boolean(forceRef), headers: { Accept: "application/json" } }).catch(() => "");
            }
            if (!yText) return null;
            const yObj = JSON.parse(yText);
            const r0 = yObj && yObj.quoteResponse && Array.isArray(yObj.quoteResponse.result) ? yObj.quoteResponse.result[0] : null;
            if (!r0) return null;
            const mCap = toPosNum(r0.marketCap, 0);
            const shares = toPosNum(r0.sharesOutstanding, 0);
            const vol = toPosNum(r0.regularMarketVolume, 0);
            const yTurn = (shares > 0 && vol > 0) ? Math.round((vol / shares) * 10000) / 100 : null;
            const yHi = toPosNum(r0.regularMarketDayHigh, 0);
            const yLo = toPosNum(r0.regularMarketDayLow, 0);
            const yPc = toPosNum(r0.regularMarketPreviousClose, 0);
            const yAmp = (yHi > 0 && yLo > 0 && yPc > 0) ? Math.round(((yHi - yLo) / yPc) * 10000) / 100 : null;
            const rawPe = Number.isFinite(Number(r0.trailingPE)) && Number(r0.trailingPE) !== 0 ? Number(r0.trailingPE) : (Number.isFinite(Number(r0.forwardPE)) && Number(r0.forwardPE) !== 0 ? Number(r0.forwardPE) : null);
            const yPe = rawPe != null ? Math.round(rawPe * 100) / 100 : null;
            const yPb = Number.isFinite(Number(r0.priceToBook)) && Number(r0.priceToBook) !== 0 ? Math.round(Number(r0.priceToBook) * 100) / 100 : null;
            return {
              tag: "yahoo_crumb",
              data: {
                price: toPosNum(r0.regularMarketPrice, 0) || null,
                prev_close: yPc || null,
                total_cap_yi: mCap > 0 ? Math.round((mCap / 1e8) * 100) / 100 : null,
                pe_ttm: yPe,
                pb: yPb,
                turnover: yTurn,
                amplitude: yAmp,
                source: "Yahoo Finance (Guardian自愈)",
              },
            };
          } catch (_) { return null; }
        };
        const _probes = userSrc === "eastmoney"
          ? [_probeEastmoney(), _probeTencent(), _probeBaidu(), _probeYahooCrumb()]
          : [_probeTencent(), _probeEastmoney(), _probeBaidu(), _probeYahooCrumb()];
        const _wonTags = [];
        await new Promise((resolveRace) => {
          let settled = false;
          let pending = _probes.length;
          const done = () => { if (!settled) { settled = true; clearTimeout(raceTimer); resolveRace(); } };
          const raceTimer = setTimeout(done, 4600);
          for (const p of _probes) {
            p.then((res) => {
              if (res && res.data) {
                _mergeFundQ(res.data);
                _wonTags.push(res.tag);
                if (_hasFullCore()) done();
              }
            }).catch(() => {}).finally(() => {
              pending -= 1;
              if (pending <= 0) done();
            });
          }
        });
        if (_wonTags.length && typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub && typeof window.HaoziQuoteHub.hub._logHeal === "function") {
          window.HaoziQuoteHub.hub._logHeal("QUOTE_FUND_ENRICHED", `${secid} parallel=[${_wonTags.join(",")}] cap=${qMerged.total_cap_yi != null ? "ok" : "na"} pe=${qMerged.pe_ttm != null ? "ok" : "na"} turn=${qMerged.turnover != null ? "ok" : "na"}`);
        }
        if (qMerged.price == null) {
          const qFb = await this.data.getQuotes([secid], "auto", signal, true).catch(() => ({}));
          _mergeFundQ(qFb && qFb[secid]);
        }
        const _toFin = (v) => (v == null || typeof v === "boolean" || (typeof v === "string" && v.trim() === "")) ? null : (Number.isFinite(Number(v)) ? Number(v) : null);
        const pickNum = (a, b) => { const x = _toFin(a); return x !== null ? x : _toFin(b); };
        let ampVal = _toFin(qMerged.amplitude);
        if (ampVal == null && Number(qMerged.high) > 0 && Number(qMerged.low) > 0 && Number(qMerged.prev_close) > 0) {
          ampVal = Math.round(((Number(qMerged.high) - Number(qMerged.low)) / Number(qMerged.prev_close)) * 10000) / 100;
        }
        if (ampVal == null && !qMerged.suspended) ampVal = _toFin(lkgPrev.amplitude);
        const outData = {
          secid,
          price: pickNum(qMerged.price, lkgPrev.price),
          prev_close: pickNum(qMerged.prev_close, lkgPrev.prev_close),
          total_cap_yi: isFundOrIdx ? null : pickNum(qMerged.total_cap_yi, lkgPrev.total_cap_yi),
          float_cap_yi: (isFundOrIdx || parsed.region !== "CN") ? null : pickNum(qMerged.float_cap_yi, lkgPrev.float_cap_yi),
          pe_ttm: isFundOrIdx ? null : pickNum(qMerged.pe_ttm, lkgPrev.pe_ttm),
          pb: isFundOrIdx ? null : pickNum(qMerged.pb, lkgPrev.pb),
          turnover: isIdx ? null : pickNum(qMerged.turnover, lkgPrev.turnover),
          amount_yi: pickNum(qMerged.amount_yi, lkgPrev.amount_yi),
          amplitude: ampVal,
          currency: qMerged.currency || lkgPrev.currency || currencyOfSecid(secid, parsed.region),
          source: qMerged.source || lkgPrev.source || null,
          updated: qMerged.timestamp || lkgPrev.updated || null,
        };
        const hasCoreFund = (
          outData.total_cap_yi != null ||
          outData.float_cap_yi != null ||
          outData.pe_ttm != null ||
          outData.pb != null ||
          outData.turnover != null
        );
        const hasRealFund = isFundOrIdx
          ? (outData.turnover != null || outData.amount_yi != null || outData.amplitude != null)
          : hasCoreFund;
        if (hasRealFund) {
          this.data._lruSet(this._fundCache, secid, { ts: monoNow(), tradeDate: localDateStr(), data: outData }, 60);
          _saveFundLkg(outData);
          return { ok: true, degraded: false, data: outData };
        }
        return { ok: !!qMerged.price, degraded: true, error: "当前网络繁忙，未能获取完整基本面数据", data: outData };
      }
      if (pathname === "/api/intraday") {
        const rawSid = String(qs.get("secid") || "").trim();
        if (!rawSid || !isValidSecid(rawSid)) return { ok: false, error: "无效的股票代码" };
        const parsed = parseSecid(rawSid);
        const secid = parsed.secid;
        if (parsed.market === "of") return { ok: true, data: { secid, points: [], mode: "nav_only", is_otc_fund: true, message: "场外基金按复权净值日K展示，无盘中分时" } };
        const mktDate = marketDateStr(parsed.region);
        this._intraCache = this._intraCache || new Map();
        const meta = inferMeta(secid);
        const isIdx = isIndexSecid(secid, meta);
        const iHit = this._intraCache.get(secid);
        const smartIntraTtl = getSmartIntradayTtlMs(parsed.region);
        const intraTtl = (iHit && Number.isFinite(iHit.ttlMs)) ? Math.min(iHit.ttlMs, smartIntraTtl) : smartIntraTtl;
        const buildLkgFallback = (hitEntry) => {
          if (!hitEntry || !hitEntry.data || !Array.isArray(hitEntry.data.points) || !hitEntry.data.points.length) return null;
          const lkgMeta = resolveIntradayContractMeta({
            points: hitEntry.data.points,
            region: parsed.region,
            tradeDate: hitEntry.data.trade_date || hitEntry.data.date,
            isOpen: false,
            source: hitEntry.data.source,
            prevClose: hitEntry.data.prev_close,
            avgPrice: hitEntry.data.avg_price,
            forceStale: true,
            marketToday: mktDate,
          });
          const ptsLkg = hitEntry.data.points;
          const lastLp = Number(ptsLkg[ptsLkg.length - 1] && ptsLkg[ptsLkg.length - 1].p);
          const latestLkg = (Number.isFinite(lastLp) && lastLp > 0) ? lastLp : null;
          const pcLkg = lkgMeta.prev_close;
          const chgLkg = (latestLkg != null && pcLkg != null && pcLkg > 0) ? Math.round((latestLkg - pcLkg) * 10000) / 10000 : null;
          const chgPctLkg = (latestLkg != null && pcLkg != null && pcLkg > 0) ? Math.round(((latestLkg - pcLkg) / pcLkg) * 10000) / 100 : null;
          const pLkgArr = [];
          const tLkgArr = [];
          for (let li = 0; li < ptsLkg.length; li++) {
            const pv = Number(ptsLkg[li] && ptsLkg[li].p);
            if (Number.isFinite(pv) && pv > 0) {
              pLkgArr.push(pv);
              tLkgArr.push(String((ptsLkg[li] && ptsLkg[li].t) || "").slice(-5));
            }
          }
          const progLkg = _computeIntradayProgressMeta(parsed.region, ptsLkg, lkgMeta.trade_date, mktDate, false);
          return Object.assign({}, hitEntry.data, {
            date: lkgMeta.trade_date,
            trade_date: lkgMeta.trade_date,
            status: "prev_day",
            source: lkgMeta.source,
            pc: pcLkg,
            prev_close: pcLkg,
            avg_price: lkgMeta.avg_price,
            is_open: false,
            market_open: false,
            is_prev_day: true,
            stale: true,
            p: pLkgArr,
            t: tLkgArr,
            points: ptsLkg,
            progress: progLkg.progress,
            total_slots: progLkg.total_slots,
            is_half_day: progLkg.is_half_day,
            latest: latestLkg,
            change: chgLkg,
            change_pct: chgPctLkg,
            aligned_with_t0: false,
          });
        };
        if (iHit && qs.get("refresh") !== "1" && iHit.tradeDate === mktDate && (monoNow() - iHit.ts) < intraTtl && iHit.data && Array.isArray(iHit.data.points) && iHit.data.points.length > 0) {
          this.data._lruSet(this._intraCache, secid, iHit, 30);
          const qSnapHit = this.data.getLatestQuoteSnapshot(secid);
          return { ok: true, data: alignIntradayWithQuote(iHit.data, qSnapHit, parsed.region) };
        }
        if (parsed.region === "CRYPTO") {
          const cIntra = await this.data.fetchCryptoIntraday(secid, signal);
          const hasPts = Array.isArray(cIntra.points) && cIntra.points.length > 0;
          if (hasPts) {
            this.data._lruSet(this._intraCache, secid, { ts: monoNow(), tradeDate: mktDate, ttlMs: 10000, data: cIntra }, 30);
            const qSnapC = this.data.getLatestQuoteSnapshot(secid);
            return { ok: true, degraded: false, data: alignIntradayWithQuote(cIntra, qSnapC, "CRYPTO") };
          }
          const cLkg = buildLkgFallback(iHit);
          if (cLkg) {
            return { ok: true, degraded: true, data: cLkg };
          }
          const qSnapC = this.data.getLatestQuoteSnapshot(secid);
          return { ok: false, degraded: true, data: alignIntradayWithQuote(cIntra, qSnapC, "CRYPTO") };
        }
        const fetchEastmoneyIntraday = async (targetSecid, candSig) => {
          return await this.fetchEastmoneyIntraday(targetSecid, candSig || signal, { isIdx, fallbackDate: mktDate });
        };
        const fetchTencentIntraday = async (candSig) => { const effSig = candSig || signal;
          const sym = toTencentSym(secid);
          const usCodeUp = parsed.code.toUpperCase();
          const mappedUsMkt = parsed.region === "US" ? (usMarketMap.get(usCodeUp) || parsed.market) : "";
          const usSufMap = { "105": ".OQ", "106": ".N", "107": ".AM" };
          const prefUsCand = (parsed.region === "US" && usSufMap[mappedUsMkt]) ? `us${parsed.code}${usSufMap[mappedUsMkt]}` : null;
          const candidates = parsed.region === "US"
            ? Array.from(new Set([prefUsCand, sym, `us${parsed.code}.OQ`, `us${parsed.code}.N`, `us${parsed.code}.AM`, `us${parsed.code}.P`].filter(Boolean)))
            : [sym];
          let tPoints = [], tPrevClose = null, tDateStr = "", tNetErr = false;
          for (const cand of candidates) {
            if (effSig && effSig.aborted) { const ae = new Error("Aborted"); ae.name = "AbortError"; throw ae; }
            try {
              let text = "";
              for (const txHost of ["web.ifzq.gtimg.cn", "ifzq.gtimg.cn"]) {
                try {
                  text = await this.guard.fetchText(`https://${txHost}/appstock/app/minute/query?code=${encodeURIComponent(cand)}`, {
                    sourceId: "tencent",
                    encoding: "utf-8",
                    timeoutMs: 5500,
                    retries: 1,
                    priority: "realtime",
                    signal: effSig,
                    headers: { Referer: "https://gu.qq.com/" },
                  });
                  if (text && text.includes("data")) break;
                } catch (txErr) {
                  if (txErr && txErr.name === "AbortError") throw txErr;
                  tNetErr = true;
                }
              }
              if (!text) continue;
              const obj = JSON.parse(text);
              const dObj = obj && obj.data && typeof obj.data === "object" && !Array.isArray(obj.data) ? obj.data : null;
              const node = dObj ? (dObj[cand] || Object.values(dObj)[0]) : null;
              const rawRows = node && node.data && node.data.data;
              const rows = Array.isArray(rawRows) ? rawRows : [];
              if (!rows.length) continue;
              const rawDate = (node && node.data && node.data.date) ? String(node.data.date).trim() : "";
              if (/^\d{8}$/.test(rawDate)) {
                tDateStr = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
              } else if (/^\d{4}-\d{2}-\d{2}/.test(rawDate)) {
                tDateStr = rawDate.slice(0, 10);
              }
              const qtObj = node && node.qt && typeof node.qt === "object" ? node.qt : null;
              const qt = qtObj ? (qtObj[cand] || Object.values(qtObj)[0]) : null;
              if (Array.isArray(qt) && qt[4]) tPrevClose = toPosNum(qt[4], null);
              let sumP = 0, validCnt = 0, cumPV = 0, cumV = 0, prevCumVol = 0;
              tPoints = [];
              for (const line of rows) {
                if (line == null) continue;
                const parts = String(line).trim().split(/\s+/);
                const pVal = Number(parts[1]);
                if (!Number.isFinite(pVal) || pVal <= 0) continue;
                validCnt++; sumP += pVal;
                const cumVol = Number(parts[2]);
                const cumAmt = parts.length >= 4 ? Number(parts[3]) : NaN;
                let deltaVol = 0;
                if (Number.isFinite(cumVol) && cumVol > 0) {
                  deltaVol = cumVol >= prevCumVol ? (cumVol - prevCumVol) : 0;
                  if (deltaVol > 0) {
                    cumPV += pVal * deltaVol;
                    cumV += deltaVol;
                  }
                  if (cumVol > prevCumVol) prevCumVol = cumVol;
                }
                let avgVal = null;
                if (!isIdx) {
                  if (Number.isFinite(cumAmt) && cumAmt > 0 && Number.isFinite(cumVol) && cumVol > 0) {
                    const vwap100 = parsed.region === "CN" ? (cumAmt / (cumVol * 100)) : (cumAmt / cumVol);
                    const vwap1 = cumAmt / cumVol;
                    if (vwap100 > pVal * 0.5 && vwap100 < pVal * 2.0) avgVal = vwap100;
                    else if (vwap1 > pVal * 0.5 && vwap1 < pVal * 2.0) avgVal = vwap1;
                  }
                  if (avgVal === null) {
                    avgVal = cumV > 0 ? (cumPV / cumV) : (sumP / validCnt);
                  }
                  avgVal = Math.round(avgVal * 1000) / 1000;
                }
                const rawT = String(parts[0] || "").trim();
                let fmtT = rawT;
                if (/^\d{3,4}$/.test(rawT)) {
                  const paddedT = rawT.padStart(4, "0");
                  fmtT = `${paddedT.slice(0, 2)}:${paddedT.slice(2)}`;
                } else if (/^\d{1,2}:\d{2}$/.test(rawT)) {
                  const _tParts = rawT.split(":");
                  fmtT = `${_tParts[0].padStart(2, "0")}:${_tParts[1]}`;
                }
                const _isStarIntra = parsed.region === "CN" && /^(688|689)/.test(parsed.code);
                const _normDv = _isStarIntra ? (deltaVol / 100) : deltaVol;
                const _mv = (Number.isFinite(_normDv) && _normDv >= 0) ? Math.round(_normDv * 100) / 100 : 0;
                tPoints.push({ t: fmtT, p: pVal, avg: avgVal, v: _mv, vol: _mv });
              }
              if (tPoints.length) break;
            } catch (err) {
              if (err && err.name === "AbortError") throw err;
              tNetErr = true;
            }
          }
          return { points: tPoints, prev_close: tPrevClose, trade_date: tDateStr, source: tPoints.length ? "tencent" : null, volume_unit: parsed.region === "CN" ? "lot" : "share", hadNetErr: tNetErr };
        };
        const fetchYahooIntraday = async (candSig) => { const effSig = candSig || signal;
          const ySym = toYahooSym(secid);
          const yHosts = ySym ? ["query1.finance.yahoo.com", "query2.finance.yahoo.com"] : [];
          let yPoints = [], yPrevClose = null, yDateStr = "", yNetErr = false;
          for (const [yRange, yInterval] of [["1d", "1m"], ["5d", "5m"]]) {
            if (yPoints.length) break;
            for (const yHost of yHosts) {
              if (yPoints.length) break;
              try {
                const _yPrePost = parsed.region === "US" ? "true" : "false";
                const yUrl = `https://${yHost}/v8/finance/chart/${encodeURIComponent(ySym)}?range=${yRange}&interval=${yInterval}&includePrePost=${_yPrePost}`;
                const yText = await this.guard.fetchText(yUrl, {
                  sourceId: "yahoo",
                  encoding: "utf-8",
                  timeoutMs: 7000,
                  retries: 1,
                  signal: effSig,
                });
                const yObj = JSON.parse(yText);
                const res0 = yObj && yObj.chart && yObj.chart.result && yObj.chart.result[0];
                if (res0 && Array.isArray(res0.timestamp)) {
                  const q0 = (res0.indicators && res0.indicators.quote && res0.indicators.quote[0]) || {};
                  const closes = Array.isArray(q0.close) ? q0.close : [];
                  const vols = Array.isArray(q0.volume) ? q0.volume : [];
                  if (res0.meta) {
                    yPrevClose = toPosNum(res0.meta.previousClose, toPosNum(res0.meta.chartPreviousClose, yPrevClose));
                  }
                  let sumP = 0, cnt = 0, cumPV = 0, cumV = 0;
                  for (let i = 0; i < res0.timestamp.length; i++) {
                    const rawTs = res0.timestamp[i];
                    if (rawTs == null || !Number.isFinite(Number(rawTs)) || Number(rawTs) <= 0) continue;
                    const utcMs = Number(rawTs) * 1000;
                    const utcDt = new Date(utcMs);
                    if (!Number.isFinite(utcDt.getTime())) continue;
                    const pVal = Number(closes[i]);
                    if (!Number.isFinite(pVal) || pVal <= 0) continue;
                    const vVal = Number(vols[i]);
                    const tzOffsetHrs = parsed.region === "US" ? (isUsDst(utcDt) ? -4 : -5) : 8;
                    const exDt = new Date(utcMs + tzOffsetHrs * 3600 * 1000);
                    const rowDay = exDt.toISOString().slice(0, 10);
                    if (yDateStr && rowDay !== yDateStr) {
                      if (yPoints.length && Number.isFinite(yPoints[yPoints.length - 1].p) && yPoints[yPoints.length - 1].p > 0) yPrevClose = yPoints[yPoints.length - 1].p;
                      yPoints = [];
                      sumP = 0; cnt = 0; cumPV = 0; cumV = 0;
                    }
                    yDateStr = rowDay;
                    cnt++; sumP += pVal;
                    if (Number.isFinite(vVal) && vVal > 0) {
                      cumPV += pVal * vVal;
                      cumV += vVal;
                    }
                    const avgVal = isIdx ? null : Math.round((cumV > 0 ? (cumPV / cumV) : (sumP / cnt)) * 1000) / 1000;
                    const hh = String(exDt.getUTCHours()).padStart(2, "0");
                    const mm = String(exDt.getUTCMinutes()).padStart(2, "0");
                    const _normYv = (parsed.region === "CN" && Number.isFinite(vVal) && vVal > 0) ? (vVal / 100) : vVal;
                    const _yv = (Number.isFinite(_normYv) && _normYv >= 0) ? Math.round(_normYv * 100) / 100 : 0;
                    yPoints.push({ t: `${hh}:${mm}`, p: Math.round(pVal * 1000) / 1000, avg: avgVal, v: _yv, vol: _yv });
                  }
                }
              } catch (err) {
                if (err && err.name === "AbortError") throw err;
                yNetErr = true;
              }
            }
          }
          return { points: yPoints, prev_close: yPrevClose, trade_date: yDateStr, source: yPoints.length ? "yahoo" : null, volume_unit: parsed.region === "CN" ? "lot" : "share", hadNetErr: yNetErr };
        };
        // v20.5.0 Multi-source intraday routing:
        // CN: Eastmoney trends2 <-> Tencent minute
        // HK: Eastmoney trends2 <-> Tencent minute -> Yahoo 1m/5m
        // US: Tencent -> Eastmoney trends2 -> Yahoo 1m/5m
        const fetchSinaIntraday = async (candSig) => {
          if (parsed.region !== "CN") return { points: [], prev_close: null, trade_date: "", source: null, hadNetErr: false };
          try {
            const url = `https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_x=/CN_MarketDataService.getKLineData?symbol=${encodeURIComponent(toTencentSym(secid))}&scale=5&ma=no&datalen=60`;
            const text = await this.guard.fetchText(url, { sourceId: "sina", encoding: "utf-8", timeoutMs: 5500, retries: 1, priority: "realtime", signal: candSig || signal, headers: { Referer: "https://finance.sina.com.cn/" } });
            const h = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
            return (h && typeof h.parseSinaIntradayPayload === "function") ? h.parseSinaIntradayPayload(text, isIdx) : { points: [], prev_close: null, trade_date: "", source: null, hadNetErr: false };
          } catch (err) { if (err && err.name === "AbortError") throw err; return { points: [], prev_close: null, trade_date: "", source: null, hadNetErr: true }; }
        };
        const prefSrcIntra = String(this.store.settings.data_source || "auto").toLowerCase();
        const _usStIntra = parsed.region === "US" ? buildMarketStatus() : null;
        const _usExtSession = Boolean(_usStIntra && (_usStIntra.us_session === "overnight" || _usStIntra.us_session === "pre" || _usStIntra.us_session === "post"));
        const sourceOrder = parsed.region === "US"
          ? (_usExtSession ? ["yahoo", "eastmoney", "tencent"] : ["eastmoney", "yahoo", "tencent"])
          : (parsed.region === "HK"
              ? (prefSrcIntra === "tencent" ? ["tencent", "eastmoney", "yahoo"] : ["eastmoney", "tencent", "yahoo"])
              : (prefSrcIntra === "eastmoney" ? ["eastmoney", "tencent", "sina"] : ["tencent", "eastmoney", "sina"]));
        let points = [], prevClose = null, dateStr = "", usedSource = null, hadNetworkError = false;
        const _iFetchers = { eastmoney: (s) => fetchEastmoneyIntraday(secid, s), tencent: fetchTencentIntraday, sina: fetchSinaIntraday, yahoo: fetchYahooIntraday };
        const _iHub = (typeof window !== "undefined" && window.HaoziQuoteHub && window.HaoziQuoteHub.hub) || null;
        if (_iHub && typeof _iHub.runSmartIntraday === "function") {
          const _ir = await _iHub.runSmartIntraday({ secid, preferredSource: prefSrcIntra, fallbackOrder: sourceOrder, fetchers: _iFetchers, signal, lane: "P0" });
          if (_ir && _ir.data && Array.isArray(_ir.data.points) && _ir.data.points.length) { points = _ir.data.points; if (_ir.data.prev_close != null) prevClose = _ir.data.prev_close; if (_ir.data.trade_date) dateStr = _ir.data.trade_date; usedSource = _ir.data.source || _ir.source; }
          else if (_ir && _ir.errors && _ir.errors.length) hadNetworkError = true;
        } else {
          for (const srcName of sourceOrder) {
            const rSrc = _iFetchers[srcName] ? await _iFetchers[srcName]() : null;
            if (rSrc && rSrc.hadNetErr) hadNetworkError = true;
            if (rSrc && Array.isArray(rSrc.points) && rSrc.points.length) { points = rSrc.points; if (rSrc.prev_close != null) prevClose = rSrc.prev_close; if (rSrc.trade_date) dateStr = rSrc.trade_date; usedSource = rSrc.source || srcName; break; }
          }
        }
        // LKG fallback when live fetch fails or returns empty points
        if (!points.length) {
          const lkgData = buildLkgFallback(iHit);
          if (lkgData) {
            return { ok: true, degraded: true, data: lkgData };
          }
        }
        let qSnapFresh = this.data.getLatestQuoteSnapshot(secid);
        if (prevClose == null && qSnapFresh) {
          prevClose = toPosNum(qSnapFresh.prev_close, null);
        }
        if (prevClose == null) {
          try {
            const qFb = await this.data.getQuotes([secid], this.store.settings.data_source, signal, false);
            const qItem = qFb && (qFb[secid] || qFb[parseSecid(secid).secid]);
            if (qItem) {
              qSnapFresh = qItem;
              prevClose = toPosNum(qItem.prev_close, null);
            }
          } catch (_) {}
        }
        const intraMeta = resolveIntradayContractMeta({
          points,
          region: parsed.region,
          tradeDate: dateStr,
          source: usedSource,
          prevClose,
          marketToday: mktDate,
        });
        const outData = {
          secid,
          date: intraMeta.trade_date,
          trade_date: intraMeta.trade_date,
          status: intraMeta.status,
          source: intraMeta.source,
          pc: intraMeta.prev_close,
          prev_close: intraMeta.prev_close,
          avg_price: intraMeta.avg_price,
          is_open: intraMeta.is_open,
          market_open: intraMeta.is_open,
          is_prev_day: intraMeta.is_prev_day,
          stale: intraMeta.stale,
          volume_unit: parsed.region === "CN" ? "lot" : "share",
          points,
        };
        const allOffline = points.length === 0 && hadNetworkError;
        if (points.length > 0) {
          this.data._lruSet(this._intraCache, secid, {
            ts: monoNow(),
            tradeDate: mktDate,
            ttlMs: getSmartIntradayTtlMs(parsed.region),
            data: outData,
          }, 30);
        }
        const alignedData = alignIntradayWithQuote(outData, qSnapFresh, parsed.region);
        return allOffline
          ? { ok: false, degraded: true, error: "当前网络不可用，未能获取分时数据", data: alignedData }
          : { ok: true, degraded: false, data: alignedData };
      }
      if (pathname === "/api/profile") {
        const rawSid = String(qs.get("secid") || "").trim();
        if (!rawSid || !isValidSecid(rawSid)) return { ok: false, error: "无效的股票代码" };
        const parsed = parseSecid(rawSid);
        const secid = parsed.secid;
        const meta = inferMeta(secid);
        const isIdx = isIndexSecid(secid, meta);
        if (parsed.region === "CRYPTO") {
          const cat = CRYPTO_BY_CODE.get(parsed.code.toUpperCase());
          return {
            ok: true,
            fallback: false,
            data: {
              secid,
              name: meta.name,
              industries: ["数字资产", (cat && cat.sector) || "加密货币"],
              concepts: ["7×24全天候", "USDT现货", (cat && cat.sector) || "主流币"],
              summary: `${meta.name}（${parsed.code}/USDT）为全球主流加密资产，支持 7×24 小时连续行情与技术面信号跟踪。`,
            },
          };
        }
        const isCnStock = parsed.region === "CN" && /^\d{6}$/.test(parsed.code);
        const isHkUsStock = parsed.region === "HK" || parsed.region === "US";
        const isNonStock = (
          (!isCnStock && !isHkUsStock) ||
          isIdx ||
          ["index", "fund", "bond"].includes(String(meta.asset_type || "").toLowerCase()) ||
          (isCnStock && /^(?:51|52|53|56|58|15|16|50|180|11|12|200|900)/.test(parsed.code))
        );
        if (isNonStock) {
          return {
            ok: true,
            fallback: false,
            data: {
              secid,
              name: meta.name,
              industries: [],
              concepts: [],
              summary: "",
            },
          };
        }
        this._profileCache = this._profileCache || new Map();
        const forceRef = qs.get("refresh") === "1";
        const pHit = this._profileCache.get(secid);
        if (!forceRef && pHit && (monoNow() - pHit.ts) < 6 * 3600 * 1000) {
          this.data._lruSet(this._profileCache, secid, pHit, 100);
          return { ok: true, fallback: false, data: pHit.data };
        }
        const ex = parsed.market === "1" ? "SH" : (/^(?:8|4|92)/.test(parsed.code) ? "BJ" : "SZ");
        const industries = [];
        const _qCachedP = this.data.quoteCache.get(secid);
        if (_qCachedP && _qCachedP.quote && _qCachedP.quote.industry) industries.push(_qCachedP.quote.industry);
        const concepts = [];
        let summary = "";
        let hadErr = false;
        const blockWords = ["融资融券", "转融券", "富时罗素", "深股通", "沪股通", "标普概念", "MSCI", "昨日涨停", "昨日连板", "预盈预增", "百元股", "机构重仓", "基金重仓", "标准普尔", "沪深300", "上证", "中证", "深证", "大盘", "中盘", "小盘", "专精特新", "科创板", "创业板", "指数"];
        const isBlocked = (nm) => blockWords.some((w) => nm.includes(w));
        if (isCnStock) try {
          const u1 = `https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=${ex}${parsed.code}`;
          const t1 = await this.guard.fetchText(u1, {
            sourceId: "eastmoney",
            encoding: "utf-8",
            timeoutMs: 4500,
            retries: 1,
            signal,
            headers: { Referer: "https://emweb.securities.eastmoney.com/" },
          });
          const j1 = JSON.parse(t1);
          if (isPlainObject(j1)) {
            for (const row of (Array.isArray(j1.ssbk) ? j1.ssbk : [])) {
              if (!isPlainObject(row)) continue;
              let nm = String(row.BOARD_NAME || "").replace(/[\u2160\u2161\u2162_]/g, "").trim();
              if (nm && !isBlocked(nm) && !nm.endsWith("概念") && !industries.includes(nm)) {
                industries.push(nm);
              }
            }
            for (const row of (Array.isArray(j1.hxtc) ? j1.hxtc : [])) {
              if (isPlainObject(row) && (row.KEY_CLASSIF === "主营业务" || row.KEY_CLASSIF === "核心题材")) {
                const kw = String(row.MAINPOINT_CONTENT || row.KEYWORD || "").trim();
                if (kw) { summary = kw; if (row.KEY_CLASSIF === "主营业务") break; }
              }
            }
          }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          hadErr = true;
        }
        if (isCnStock && !summary) {
          try {
            const uSurvey = `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax?code=${ex}${parsed.code}`;
            const tSurvey = await this.guard.fetchText(uSurvey, {
              sourceId: "eastmoney",
              encoding: "utf-8",
              timeoutMs: 4000,
              retries: 1,
              signal,
              headers: { Referer: "https://emweb.securities.eastmoney.com/" },
            });
            const jSurvey = JSON.parse(tSurvey);
            const rawJbzl = jSurvey && jSurvey.jbzl;
            const jbzl = Array.isArray(rawJbzl) ? rawJbzl[0] : rawJbzl;
            if (isPlainObject(jbzl)) {
              summary = String(jbzl.zyyw || jbzl.ZYYW || jbzl.MAIN_BUSINESS || jbzl.jyfw || jbzl.JYFW || jbzl.BUSINESS_SCOPE || "").trim();
            }
          } catch (errSurvey) {
            if (errSurvey && errSurvey.name === "AbortError") throw errSurvey;
            hadErr = true;
          }
        }
        if (isCnStock) try {
          const u2 = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_F10_CORETHEME_BOARDTYPE&columns=ALL&filter=(SECUCODE%3D%22${parsed.code}.${ex}%22)&pageNumber=1&pageSize=100&source=HSF10&client=PC`;
          const t2 = await this.guard.fetchText(u2, {
            sourceId: "eastmoney",
            encoding: "utf-8",
            timeoutMs: 4500,
            retries: 1,
            signal,
            headers: { Referer: "https://emweb.securities.eastmoney.com/" },
          });
          const j2 = JSON.parse(t2);
          const rows2 = (j2 && j2.result && Array.isArray(j2.result.data)) ? j2.result.data : [];
          for (const row of rows2) {
            if (!isPlainObject(row)) continue;
            let nm = String(row.BOARD_NAME || "").trim();
            if (!nm || isBlocked(nm)) continue;
            if (nm.endsWith("概念")) nm = nm.slice(0, -2);
            if (nm && !concepts.includes(nm)) {
              concepts.push(nm);
              if (concepts.length >= 8) break;
            }
          }
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          hadErr = true;
        }
        // v18.5.0: Fast push2 stock/get f127 industry fallback when F10 is slow/blocked + persistent LKG cache
        if (!industries.length) {
          try {
            const uFast = `https://push2.eastmoney.com/api/qt/stock/get?fltt=2&invt=2&fields=f58,f127,f128&secid=${encodeURIComponent(secid)}`;
            const tFast = await this.guard.fetchText(uFast, {
              sourceId: "eastmoney",
              encoding: "utf-8",
              timeoutMs: 3500,
              retries: 1,
              signal,
              headers: { Referer: "https://quote.eastmoney.com/" },
            });
            const jFast = JSON.parse(tFast || "{}");
            const dFast = jFast && jFast.data;
            if (dFast) {
              const indFast = String(dFast.f127 || "").trim();
              if (indFast && indFast !== "-" && !industries.includes(indFast)) industries.push(indFast);
            }
          } catch (_) {}
        }
        if (!this._profileLkgMap) {
          if (!this._profileLkgLoadPromise) {
            this._profileLkgLoadPromise = Native.storageGet("profile_lkg_v1")
              .then((rawP) => {
                const pp = (rawP && typeof rawP === "string") ? JSON.parse(rawP) : rawP;
                this._profileLkgMap = (pp && typeof pp === "object" && !Array.isArray(pp)) ? pp : {};
                return this._profileLkgMap;
              })
              .catch(() => (this._profileLkgMap = {}));
          }
          await this._profileLkgLoadPromise;
        }
        const lkgProf = (pHit && pHit.data) || (this._profileLkgMap && this._profileLkgMap[secid]) || null;
        const finalInd = industries.length ? industries : ((lkgProf && Array.isArray(lkgProf.industries) && lkgProf.industries.length) ? lkgProf.industries : ((meta._known && meta.sector) ? [meta.sector] : []));
        const finalCon = concepts.length ? concepts : ((lkgProf && Array.isArray(lkgProf.concepts)) ? lkgProf.concepts : []);
        const finalSum = summary.length ? summary : ((lkgProf && lkgProf.summary) ? lkgProf.summary : "");
        const hasAnyProf = finalInd.length > 0 || finalCon.length > 0 || finalSum.length > 0;
        const outData = { secid, name: meta.name, industries: finalInd, concepts: finalCon, summary: finalSum };
        if (hasAnyProf) {
          this.data._lruSet(this._profileCache, secid, { ts: monoNow(), data: outData }, 100);
          try {
            this._profileLkgMap = this._profileLkgMap || {};
            this._profileLkgMap[secid] = outData;
            const pks = Object.keys(this._profileLkgMap);
            if (pks.length > 100) delete this._profileLkgMap[pks[0]];
            this._scheduleProfileLkgSave();
          } catch (_) {}
          return { ok: true, fallback: false, data: outData };
        }
        return { ok: true, fallback: true, data: outData };
      }
      if (pathname === "/api/radar/latest") {
        const reqSizing = String(qs.get("sizing") || "").trim().toLowerCase();
        const sizing = VALID_RADAR_SIZINGS.has(reqSizing)
          ? reqSizing
          : (VALID_RADAR_SIZINGS.has(this.store.settings.radar_sizing) ? this.store.settings.radar_sizing : "equal");
        const forceRefresh = qs.get("refresh") === "1" || Boolean(body && body.refresh);
        let sourceUrl = validateRadarUrl(this.store.settings.radar_url || "");
        let remoteSourceMode = "";
        if (sourceUrl) {
          try {
            const uParsed = new URL(sourceUrl);
            remoteSourceMode = isPrivateLanHost(uParsed.hostname) ? "pc_lan" : "cloud_json";
          } catch (_) {
            remoteSourceMode = "cloud_json";
          }
        } else if (this.store.settings.use_pc_server && this.store.settings.pc_server_url) {
          const pcOrigin = validatePcServerUrl(this.store.settings.pc_server_url);
          if (pcOrigin) {
            const pcQs = new URLSearchParams();
            if (forceRefresh) pcQs.set("refresh", "1");
            if (sizing) pcQs.set("sizing", sizing);
            const pcQStr = pcQs.toString() ? `?${pcQs.toString()}` : "";
            sourceUrl = `${pcOrigin}/api/radar/latest${pcQStr}`;
            remoteSourceMode = "pc_lan";
          }
        }
        const cachedSnapshot = isPlainObject(this.store.radarCache) ? this.store.radarCache : null;
        // Zero-config mode: no remote URL configured -> fast-path today's local cache, or run built-in local R6 scan
        if (!sourceUrl) {
          const todayStr = localDateStr();
          const cacheDate = cachedSnapshot
            ? String((cachedSnapshot.meta && cachedSnapshot.meta.as_of_date) || cachedSnapshot.date || cachedSnapshot.trade_date || "")
            : "";
          const cachedAtDay = cachedSnapshot && cachedSnapshot._cached_at
            ? localDateStr(new Date(cachedSnapshot._cached_at))
            : "";
          const cacheRegime = cachedSnapshot && cachedSnapshot.market_m ? String(cachedSnapshot.market_m.regime_code || "") : "";
          const cacheWasClosed = cachedSnapshot && cachedSnapshot.meta ? Boolean(cachedSnapshot.meta.is_market_closed) : true;
          const nowClosed = this._isCnMarketClosedNow(new Date());
          const staleIntradayAfterClose = !cacheWasClosed && nowClosed;
          const _cachedScanned = Number(cachedSnapshot && cachedSnapshot.meta && cachedSnapshot.meta.scanned_total) || 0;
          const isValidTodayLocal = Boolean(
            cachedSnapshot &&
            Array.isArray(cachedSnapshot.candidates) &&
            (cachedSnapshot.candidates.length > 0 || _cachedScanned >= 10) &&
            cacheRegime !== "DATA_INSUFFICIENT" &&
            !staleIntradayAfterClose &&
            (cachedSnapshot.market_m != null || cachedSnapshot.status != null) &&
            (cacheDate === todayStr || cachedAtDay === todayStr)
          );
          if (!forceRefresh && isValidTodayLocal) {
            const snapWithMode = this._applyRadarSizing(Object.assign({}, cachedSnapshot, {
              source_mode: cachedSnapshot.source_mode || cachedSnapshot._source_mode || "local_r6",
            }), sizing);
            return {
              ok: true,
              cached: true,
              offline_fallback: false,
              source_mode: "local_r6",
              sizing,
              radar: snapWithMode,
              data: snapWithMode,
            };
          }
          const _pcLanUrl = (typeof window !== "undefined" && window.HaoziLanAutoSync && typeof window.HaoziLanAutoSync.getConnectedUrl === "function") ? window.HaoziLanAutoSync.getConnectedUrl() : "";
          if (_pcLanUrl) { try { const _pcRes = await Native.httpFetch(`${_pcLanUrl}/api/radar/latest?sizing=${encodeURIComponent(sizing)}${forceRefresh ? "&refresh=1" : ""}`, { method: "GET", headers: { Accept: "application/json" }, timeoutMs: 4000, allowLanSync: true, signal }); if (_pcRes && _pcRes.ok) { const _pj = JSON.parse(_pcRes.text || "{}"); const _pr = (_pj && (_pj.radar || _pj.data)) || _pj; if (_pr && Array.isArray(_pr.items || _pr.candidates) && ((_pr.items || _pr.candidates).length > 0 || Number(_pr.scanned_total || 0) >= 10)) { const _s = this._applyRadarSizing(Object.assign({}, _pr, { source_mode: "pc_lan", _cached_at: Date.now() }), sizing); this.store.radarCache = _s; await this.store.saveRadarCache().catch(() => {}); return { ok: true, cached: false, source_mode: "pc_lan", sizing, radar: _s, data: _s }; } } } catch (_) {} }
          return await this.runLocalR6RadarScan({ sizing, forceRefresh, signal });
        }
        // Remote mode (PC LAN or GitHub/Cloud static JSON)
        let _radarLanOrigin = "";
        if (remoteSourceMode === "pc_lan") {
          try { _radarLanOrigin = new URL(sourceUrl).origin; } catch (_) {}
        }
        try {
          if (remoteSourceMode === "pc_lan" && _radarLanOrigin) {
            if (this._isLanCircuitOpen(_radarLanOrigin)) {
              const cbErr = new Error("电脑端暂时离线（熔断冷却中）");
              cbErr._alreadyTripped = true;
              throw cbErr;
            }
            const probeRad = await this._ensureLanReachable(_radarLanOrigin, signal);
            if (!probeRad || !probeRad.ok) {
              const pErr = new Error((probeRad && probeRad.reason) || "电脑端探活超时");
              pErr._alreadyTripped = true;
              throw pErr;
            }
          }
          let fetchUrl = sourceUrl;
          if (forceRefresh) {
            const uSrc = new URL(sourceUrl);
            uSrc.searchParams.set("_t", String(Date.now()));
            fetchUrl = uSrc.toString();
          }
          const res = await Native.httpFetch(fetchUrl, {
            method: "GET",
            headers: { Accept: "application/json" },
            timeoutMs: remoteSourceMode === "pc_lan" ? 2500 : 12000,
            encoding: "utf-8",
            allowLanSync: remoteSourceMode === "pc_lan",
            signal,
          });
          if (!res || res.status === 0) {
            if (remoteSourceMode === "pc_lan" && _radarLanOrigin) this._tripLanCircuit(_radarLanOrigin);
            const netErr = new Error(`HTTP ${res ? res.status : 0}`);
            netErr._alreadyTripped = true;
            throw netErr;
          }
          if (!res.ok) {
            const httpErr = new Error(`HTTP ${res.status}`);
            httpErr._isHttpError = true;
            throw httpErr;
          }
          if (remoteSourceMode === "pc_lan" && _radarLanOrigin) this._recordLanSuccess(_radarLanOrigin);
          const text = String(res.text || "").replace(/^\uFEFF/, "").trim();
          if (!text) throw new Error("空响应体");
          let rawObj;
          try {
            rawObj = JSON.parse(text);
          } catch (_) {
            throw new Error("返回内容非有效 JSON");
          }
          // S9-01: Unwrap rawObj.radar ?? rawObj.data ?? rawObj cleanly
          const snapshot = isPlainObject(rawObj)
            ? (isPlainObject(rawObj.radar)
                ? rawObj.radar
                : (isPlainObject(rawObj.data) ? rawObj.data : rawObj))
            : null;
          if (!isPlainObject(snapshot) || (snapshot.market_m == null && snapshot.status == null && snapshot.market == null) || !Array.isArray(snapshot.candidates)) {
            throw new Error("雷达 JSON 缺少必要字段 (market_m / candidates)");
          }
          const fetchedAt = new Date().toISOString();
          const savedSnapshot = Object.assign({}, snapshot, {
            source_mode: remoteSourceMode,
            _cached_at: fetchedAt,
            _source_url: sourceUrl,
            _source_mode: remoteSourceMode,
          });
          if (Array.isArray(rawObj.holdings) && !Array.isArray(savedSnapshot.holdings)) savedSnapshot.holdings = rawObj.holdings;
          if (Array.isArray(rawObj.pending_sells) && !Array.isArray(savedSnapshot.pending_sells)) savedSnapshot.pending_sells = rawObj.pending_sells;
          if (isPlainObject(rawObj.scan_status) && !savedSnapshot.scan_status) savedSnapshot.scan_status = rawObj.scan_status;
          if (isPlainObject(rawObj.config) && !savedSnapshot.config) savedSnapshot.config = rawObj.config;
          await this.store.saveRadarCache(savedSnapshot, true).catch(() => {});
          return {
            ok: true,
            cached: false,
            offline_fallback: false,
            source_mode: remoteSourceMode,
            sizing,
            source_url: sourceUrl,
            fetched_at: fetchedAt,
            radar: savedSnapshot,
            data: savedSnapshot,
            holdings: rawObj.holdings || savedSnapshot.holdings || [],
            pending_sells: rawObj.pending_sells || savedSnapshot.pending_sells || [],
            scan_status: rawObj.scan_status || savedSnapshot.scan_status || null,
            config: rawObj.config || savedSnapshot.config || null,
          };
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          if (remoteSourceMode === "pc_lan" && _radarLanOrigin && !err._alreadyTripped && !err._isHttpError) {
            this._tripLanCircuit(_radarLanOrigin);
          }
          const errHint = err && err.message ? String(err.message).slice(0, 160) : "网络请求失败";
          if (cachedSnapshot) {
            const cachedMode = cachedSnapshot.source_mode || cachedSnapshot._source_mode || remoteSourceMode;
            return {
              ok: true,
              cached: true,
              offline_fallback: true,
              source_mode: cachedMode,
              sizing,
              source_url: sourceUrl,
              radar: cachedSnapshot,
              data: cachedSnapshot,
              error_hint: `远端拉取失败（${errHint}），已展示最近缓存`,
            };
          }
          // No cache available -> automatically degrade to built-in local R6 scan
          const localRes = await this.runLocalR6RadarScan({ sizing, forceRefresh, signal });
          return Object.assign({}, localRes, {
            offline_fallback: true,
            error_hint: `远端数据源连接失败（${humanizeQuoteErr(errHint)}），已自动切换为手机本地计算`,
          });
        }
      }
      if (pathname === "/api/radar/refresh") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/radar/refresh" };
        const b = body || {};
        const reqSizing = String(b.sizing || qs.get("sizing") || this.store.settings.radar_sizing || "equal").trim().toLowerCase();
        const sizing = VALID_RADAR_SIZINGS.has(reqSizing) ? reqSizing : "equal";
        return await this.runLocalR6RadarScan({ sizing, forceRefresh: true, signal });
      }
      if (pathname === "/api/radar/config") {
        if (m === "POST") {
          const b = body || {};
          const patch = {};
          if (typeof b.sizing === "string" && VALID_RADAR_SIZINGS.has(b.sizing.toLowerCase())) patch.radar_sizing = b.sizing.toLowerCase();
          if (typeof b.radar_url === "string") patch.radar_url = b.radar_url.trim();
          if (Object.keys(patch).length) {
            this.store.settings = sanitizeSettingsPatch(patch, this.store.settings);
            await this.store.saveSettings(true).catch(() => {});
          }
        }
        return { ok: true, config: { sizing: this.store.settings.radar_sizing || "equal", radar_url: this.store.settings.radar_url || "" } };
      }
      if (pathname === "/api/autopilot/plan") {
        const apRes = await this.buildAutopilotPlan(signal, qs.get("refresh") === "1");
        if (pcFallbackReason && apRes && typeof apRes === "object") {
          apRes.offline_fallback = true;
          apRes.source_mode = "local_fallback";
          apRes.error_hint = pcFallbackReason;
        }
        return apRes;
      }
      if (pathname === "/api/autopilot/config" || pathname === "/api/v6/autopilot/settings") {
        if (m === "GET") {
          const st = await this._loadAutopilotState();
          const settingsObj = {
            total_capital: st.total_capital,
            initial_capital: st.initial_capital != null ? st.initial_capital : st.total_capital,
            cash: st.cash,
            u1_profile: st.u1_profile || "elite_4s",
            max_slots: st.max_slots,
            cushion_pct: st.cushion_pct,
            exec_mode: st.exec_mode,
            execution_mode: st.exec_mode,
            peak_equity: st.peak_equity,
            drawdown_brake_pct: st.drawdown_brake_pct != null ? st.drawdown_brake_pct : 12,
            holdings_count: Array.isArray(st.holdings) ? st.holdings.length : 0,
            updated_at: st.updated_at || cnTimeStr(),
          };
          return Object.assign({ ok: true, settings: settingsObj, holdings: Array.isArray(st.holdings) ? st.holdings : [] }, settingsObj);
        }
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 GET 或 POST 请求" };
        return await this.updateAutopilotConfig(body, signal);
      }

      if (pathname === "/api/radar/sync_to_watchlist") {
        if (m !== "POST") {
          return { ok: false, status: 405, error: "仅支持 POST 请求" };
        }
        const b = body || {};
        let rawList = [];
        if (Array.isArray(b.items)) rawList = b.items;
        else if (Array.isArray(b.stocks)) rawList = b.stocks;
        else if (Array.isArray(b.codes)) rawList = b.codes;
        else if (b.secid || b.code) rawList = [b];

        if (!rawList.length) {
          return { ok: false, error: "请选择至少一只有效的雷达股票" };
        }

        const existingKeys = new Set(this.store.watchlist.map((w) => watchlistDedupKey(w.secid)));
        const toAdd = [];
        const added = [];
        const skipped = [];
        let limitReached = false;

        for (const entry of rawList) {
          const isObj = isPlainObject(entry);
          const rawCode = isObj
            ? String(entry.secid || entry.code || "").trim()
            : String(entry || "").trim();
          if (!rawCode || !isValidSecid(rawCode)) {
            skipped.push({ code: rawCode, reason: "invalid" });
            continue;
          }
          const parsed = parseSecid(rawCode);
          const dKey = watchlistDedupKey(parsed.secid);
          if (existingKeys.has(dKey)) {
            skipped.push({ secid: parsed.secid, code: parsed.code, reason: "duplicate" });
            continue;
          }
          if (this.store.watchlist.length + toAdd.length >= 100) {
            limitReached = true;
            skipped.push({ secid: parsed.secid, code: parsed.code, reason: "limit_100" });
            continue;
          }
          const hint = isObj
            ? { name: entry.name || entry["名称"], sector: entry.sector || entry.board }
            : {};
          const itemMeta = inferMeta(parsed.secid, hint);
          existingKeys.add(dKey);
          toAdd.push(itemMeta);
          added.push({ secid: itemMeta.secid, code: itemMeta.code, name: itemMeta.name });
        }

        if (toAdd.length > 0) {
          this.store.watchlist = [...toAdd, ...this.store.watchlist];
          await this.store.saveWatchlist();
        }
        return {
          ok: true,
          added,
          skipped,
          added_count: added.length,
          skipped_count: skipped.length,
          limit_reached: limitReached,
          total: this.store.watchlist.length,
          watchlist: this.store.watchlist,
          ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
        };
      }

      if (pathname === "/api/monitor/status") return this.getMonitorStatus(qs.get("since"));
      if (pathname === "/api/monitor/start") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/monitor/start" };
        return this.startMonitor(body && body.interval);
      }
      if (pathname === "/api/monitor/stop") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/monitor/stop" };
        return this.stopMonitor();
      }
      if (pathname === "/api/monitor/check") {
        if (m !== "POST") return { ok: false, status: 405, error: "仅支持 POST /api/monitor/check" };
        return await this.runMonitorCheck();
      }

      // =====================================================================
      // v18.5.0: 自定义条件预警规则引擎 (/api/alerts/rules)
      // =====================================================================
      if (pathname === "/api/alerts/rules" && m === "GET") {
        const rules = await this._loadPriceAlertRules();
        return {
          ok: true,
          count: rules.length,
          rules,
          supported_conditions: PRICE_ALERT_CONDITIONS.slice(),
          ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
        };
      }
      if (pathname === "/api/alerts/rules" && m === "POST") {
        const b = body || {};
        const act = String(b.action || "add").trim().toLowerCase();
        const rules = await this._loadPriceAlertRules();
        const nowIso = new Date().toISOString();

        if (act === "add" || act === "create") {
          const rawSid = String(b.secid || b.code || "").trim();
          const cond = normalizePriceAlertCondition(b.condition || b.condition_type || b.rule_type || b.type || b.kind);
          const rawThrInput = b.threshold !== undefined ? b.threshold : (b.target_price !== undefined ? b.target_price : (b.target !== undefined ? b.target : b.value));
          const hasThrInput = rawThrInput !== undefined && rawThrInput !== null && String(rawThrInput).trim() !== "";
          const thr = hasThrInput ? Number(rawThrInput) : null;
          if (!rawSid) return { ok: false, error: "请提供股票代码或 secid" };
          if (!cond) return { ok: false, error: `不支持的预警条件，可选：${PRICE_ALERT_CONDITIONS.join(", ")}` };
          if (hasThrInput && (typeof rawThrInput === "boolean" || !Number.isFinite(thr))) return { ok: false, error: "预警阈值必须为有效数字" };
          if ((cond === "price_above" || cond === "price_below") && (!hasThrInput || !(thr > 0))) return { ok: false, error: "价格预警阈值必须大于 0" };
          const parsed = parseSecid(rawSid);
          const sid = parsed.secid || rawSid;
          const cd = String(b.code || parsed.code || sid.split(".").pop()).trim();
          const meta = inferMeta(sid, { name: b.name });
          const hasCdIn = b.cooldown_minutes !== undefined && b.cooldown_minutes !== null && String(b.cooldown_minutes).trim() !== "" && typeof b.cooldown_minutes !== "boolean";
          const cdParsed = hasCdIn ? Number(b.cooldown_minutes) : NaN;
          const cdMin = (Number.isFinite(cdParsed) && cdParsed >= 0) ? Math.min(1440, Math.round(cdParsed)) : 30;
          const sidLower = sid.toLowerCase();
          const dupIdx = !b.id ? rules.findIndex((r) => {
            if (!r || String(r.secid || "").toLowerCase() !== sidLower || String(r.condition || "") !== cond) return false;
            const rHas = r.threshold !== undefined && r.threshold !== null && String(r.threshold).trim() !== "";
            if (!hasThrInput && !rHas) return true;
            if (hasThrInput !== rHas) return false;
            return Math.abs(Number(r.threshold) - thr) <= Math.max(1e-8, Math.abs(thr) * 1e-6);
          }) : -1;
          if (dupIdx >= 0) {
            const existing = Object.assign({}, rules[dupIdx], {
              enabled: true,
              name: String(b.name || rules[dupIdx].name || (meta && meta.name) || cd),
              note: b.note !== undefined ? String(b.note || "").slice(0, 120) : String(rules[dupIdx].note || ""),
              one_shot: b.one_shot !== undefined ? Boolean(b.one_shot) : Boolean(rules[dupIdx].one_shot),
              trigger_count: Number(rules[dupIdx].trigger_count) || 0,
              updated_at: nowIso,
            });
            rules[dupIdx] = existing;
            await this._savePriceAlertRules(rules);
            return { ok: true, action: "add", deduplicated: true, rule: existing, count: rules.length, rules };
          }
          if (rules.length >= 200) return { ok: false, error: "条件预警规则最多支持 200 条，请先删除旧规则" };
          const rule = {
            id: String(b.id || `pa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
            secid: sid,
            code: cd,
            name: String(b.name || (meta && meta.name) || cd),
            condition: cond,
            threshold: thr,
            enabled: b.enabled !== false,
            one_shot: Boolean(b.one_shot),
            trigger_count: 0,
            note: String(b.note || "").slice(0, 120),
            cooldown_minutes: cdMin,
            last_triggered_at: null,
            created_at: nowIso,
            updated_at: nowIso,
          };
          rules.push(rule);
          await this._savePriceAlertRules(rules);
          return { ok: true, action: "add", rule, count: rules.length, rules };
        }
        if (act === "update") {
          const rid = String(b.id || "").trim();
          const idx = rules.findIndex((r) => r && r.id === rid);
          if (idx < 0) return { ok: false, error: "未找到对应预警规则" };
          const cur = Object.assign({}, rules[idx]);
          if (b.secid !== undefined || b.code !== undefined) {
            const rawSid = String(b.secid || b.code || "").trim();
            if (rawSid) {
              const parsed = parseSecid(rawSid);
              cur.secid = parsed.secid || rawSid;
              cur.code = String(b.code || parsed.code || cur.secid.split(".").pop()).trim();
            }
          }
          if (b.name !== undefined) cur.name = String(b.name || cur.code);
          const rawUpdCond = b.condition !== undefined ? b.condition : (b.condition_type !== undefined ? b.condition_type : (b.rule_type !== undefined ? b.rule_type : b.type));
          if (rawUpdCond !== undefined) {
            const nc = normalizePriceAlertCondition(rawUpdCond);
            if (!nc) return { ok: false, error: `不支持的预警条件，可选：${PRICE_ALERT_CONDITIONS.join(", ")}` };
            cur.condition = nc;
          }
          if (b.threshold !== undefined) {
            if (b.threshold === null || String(b.threshold).trim() === "") {
              cur.threshold = null;
            } else {
              const nt = Number(b.threshold);
              if (typeof b.threshold === "boolean" || !Number.isFinite(nt)) return { ok: false, error: "预警阈值必须为有效数字" };
              cur.threshold = nt;
            }
          }
          if ((cur.condition === "price_above" || cur.condition === "price_below") && (cur.threshold == null || !Number.isFinite(Number(cur.threshold)) || Number(cur.threshold) <= 0)) {
            return { ok: false, error: "价格预警阈值必须大于 0" };
          }
          if (b.enabled !== undefined) cur.enabled = Boolean(b.enabled);
          if (b.one_shot !== undefined) cur.one_shot = Boolean(b.one_shot);
          if (cur.trigger_count == null) cur.trigger_count = 0;
          if (b.note !== undefined) cur.note = String(b.note || "").slice(0, 120);
          if (b.cooldown_minutes !== undefined && b.cooldown_minutes !== null && String(b.cooldown_minutes).trim() !== "" && typeof b.cooldown_minutes !== "boolean") {
            const cm = Number(b.cooldown_minutes);
            if (Number.isFinite(cm) && cm >= 0) cur.cooldown_minutes = Math.min(1440, Math.round(cm));
          }
          if (b.reset_cooldown) cur.last_triggered_at = null;
          cur.updated_at = nowIso;
          rules[idx] = cur;
          await this._savePriceAlertRules(rules);
          return { ok: true, action: "update", rule: cur, count: rules.length, rules };
        }
        if (act === "delete") {
          const rid = String(b.id || "").trim();
          const next = rules.filter((r) => r && r.id !== rid);
          if (next.length === rules.length) return { ok: false, error: "未找到对应预警规则" };
          await this._savePriceAlertRules(next);
          return { ok: true, action: "delete", deleted_id: rid, count: next.length, rules: next };
        }
        if (act === "toggle") {
          const rid = String(b.id || "").trim();
          const idx = rules.findIndex((r) => r && r.id === rid);
          if (idx < 0) return { ok: false, error: "未找到对应预警规则" };
          const cur = Object.assign({}, rules[idx]);
          cur.enabled = (typeof b.enabled === "boolean") ? b.enabled : !cur.enabled;
          cur.last_triggered_at = null;
          if (cur.trigger_count == null) cur.trigger_count = 0;
          if (cur.one_shot == null) cur.one_shot = false;
          cur.updated_at = nowIso;
          rules[idx] = cur;
          await this._savePriceAlertRules(rules);
          return { ok: true, action: "toggle", rule: cur, count: rules.length, rules };
        }
        return { ok: false, error: "不支持的操作类型（仅支持 add/update/delete/toggle）" };
      }

      // =====================================================================
      // v18.5.0: 补齐 4 个原 Windows 独享高端路由 (1:1 契约对齐)
      // =====================================================================
      if (pathname === "/api/ledger/import_csv" && m === "POST") {
        try {
          const b = body || {};
          let csvText = String(b.csv_text || "");
          if (!csvText.trim() && b.csv_b64) {
            try {
              const rawB64 = String(b.csv_b64).replace(/^data:[^;]+;base64,/i, "");
              const binStr = typeof atob === "function" ? atob(rawB64) : Buffer.from(rawB64, "base64").toString("binary");
              const bytes = new Uint8Array(binStr.length);
              for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
              if (typeof TextDecoder !== "undefined") {
                let txt = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
                if ((txt.match(/\uFFFD/g) || []).length > 0) {
                  try { txt = new TextDecoder("gb18030", { fatal: false }).decode(bytes); } catch (_) {}
                }
                csvText = txt.replace(/^\uFEFF/, "");
              } else {
                csvText = Buffer.from(bytes).toString("utf8").replace(/^\uFEFF/, "");
              }
            } catch (_) {}
          }
          const newFills = parseBrokerCsv(csvText);
          const expectedCols = ["证券代码", "证券名称", "成交日期", "买卖标志", "成交价格", "成交数量", "手续费(可选)", "印花税(可选)", "合同编号(可选)"];
          const existing = await this._loadBrokerFills();
          const seen = new Set();
          const merged = [];
          for (const f of existing.concat(newFills)) {
            if (!f || typeof f !== "object") continue;
            const pv = fmtAdaptivePrice(f.price || 0);
            const _shNumF = Number(f.shares || 0);
            const _isFracF = isFractionalShareRegion(String(f.secid || f.code || "")) || Math.abs(_shNumF - Math.round(_shNumF)) > 1e-8;
            const sv = _isFracF ? _shNumF.toFixed(8) : String(Math.trunc(_shNumF));
            const oidOrSeq = String(f.order_id || "").trim() || String(f.seq || 1);
            const fk = `${String(f.code || "")}|${String(f.date || "").slice(0, 10)}|${String(f.side || "").toUpperCase()}|${pv}|${sv}|${oidOrSeq}`;
            if (!seen.has(fk)) {
              seen.add(fk);
              merged.push(f);
            }
          }
          merged.sort((a, b2) => String(b2.date || "").localeCompare(String(a.date || "")) || String(b2.code || "").localeCompare(String(a.code || "")));
          if (newFills.length) {
            await this._saveBrokerFills(merged);
          }
          const sigRecs = Array.isArray(b.signal_records) ? b.signal_records : [];
          const res = computeSlippageAttribution(merged, sigRecs);
          res.imported_count = newFills.length;
          res.preview = newFills;
          res.expected_columns = expectedCols;
          res.committed = false;
          res.committed_count = 0;
          res.commit_errors = [];
          if (newFills.length === 0) {
            res.warning = "未解析到有效成交记录，请检查分隔符（支持逗号/制表符/分号）与表头列名是否包含：证券代码、成交日期、买卖标志、成交价格、成交数量";
          } else if (b.commit === true || b.commit_to_ledger === true) {
            await this._withApStateLock(async () => {
              if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
              const committedSet = new Set(Array.isArray(this.store.settings.v1700_committed_fills) ? this.store.settings.v1700_committed_fills : []);
              const chrono = newFills.slice().sort((a, b2) => String(a.date || "").localeCompare(String(b2.date || "")) || ((a.side === "BUY" ? 0 : 1) - (b2.side === "BUY" ? 0 : 1)));
              let okCnt = 0;
              let skippedDup = 0;
              const cErrs = [];
              try {
                for (const f of chrono) {
                  const sid = isValidSecid(f.secid || f.code) ? normalizeUniversalSecid(f.secid || f.code) : (f.secid || f.code);
                  const _shNumFp = Number(f.shares || 0);
                  const _isFracFp = isFractionalShareRegion(String(sid || "")) || Math.abs(_shNumFp - Math.round(_shNumFp)) > 1e-8;
                  const _shFp = _isFracFp ? _shNumFp.toFixed(8) : String(Math.trunc(_shNumFp));
                  const _oidFp = String(f.order_id || "").trim() || String(f.seq || 1);
                  const fp = `${f.date || ""}|${f.side}|${sid}|${_shFp}|${fmtAdaptivePrice(f.price || 0)}|${_oidFp}`;
                  if (committedSet.has(fp)) { skippedDup++; continue; }
                  const act = f.side === "BUY" ? "execute_buy" : "execute_sell", actualFee = (Number(f.fee) || 0) + (Number(f.stamp_tax) || 0), fillDt = f.date || localDateStr();
                  try {
                    const r = await this._updateAutopilotConfigLocked({ action: act, secid: sid, name: f.name || f.code, shares: f.shares, price: f.price, actual_fee: actualFee, entry_date: fillDt, sell_date: fillDt, date: fillDt, strict_exist: false }, signal);
                    if (r && r.ok === false) cErrs.push(`${f.name || f.code} (${f.side}): ${r.error || "同步失败"}`);
                    else { okCnt++; committedSet.add(fp); }
                  } catch (fillErr) { cErrs.push(`${f.name || f.code} (${f.side}): ${(fillErr && fillErr.message) || "同步异常"}`); }
                }
              } finally {
                if (okCnt > 0) { this.store.settings.v1700_committed_fills = Array.from(committedSet).slice(-2000); await this.store.saveSettings(true).catch(() => {}); }
              }
              res.committed = okCnt > 0;
              res.committed_count = okCnt;
              res.skipped_duplicate_count = skippedDup;
              res.commit_errors = cErrs;
            });
          }
          return res;
        } catch (e) {
          return { ok: false, error: String((e && e.message) || "交割单导入失败，请稍后重试") };
        }
      }

      if (pathname === "/api/ledger/attribution" && m === "GET") {
        try {
          if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
          const apSt = (this._apState && typeof this._apState === "object") ? this._apState : {};
          const holds = Array.isArray(apSt.holdings) ? apSt.holdings : [];
          const thList = Array.isArray(apSt.trade_history) ? apSt.trade_history : [];
          const _rawNav = Array.isArray(apSt.daily_nav_series) ? apSt.daily_nav_series.slice(-180) : [];
          const _attrCfs = Array.isArray(apSt.cashflows) ? apSt.cashflows : [];
          const _baseEq = _rawNav.length ? (Number(_rawNav[0].equity || _rawNav[0].total_equity || 0) || 1) : 1;
          const _baseHs = _rawNav.length ? Number(_rawNav[0].bench_hs300 || 0) : 0;
          const _baseCyb = _rawNav.length ? Number(_rawNav[0].bench_cyb || 0) : 0;
          let _twrrChainNav = 1.0;
          let _prevAttrEq = null;
          let _prevAttrDt = "";
          const dailyNavSeries = _rawNav.map((pt, ptIdx) => {
            const eq = Number(pt.equity != null ? pt.equity : (pt.total_equity != null ? pt.total_equity : _baseEq));
            const ptDt = String(pt.date || "").slice(0, 10);
            if (ptIdx === 0) {
              _twrrChainNav = 1.0;
              _prevAttrEq = eq;
              _prevAttrDt = ptDt;
            } else {
              const periodFlows = _attrCfs.filter((f) => {
                if (!f || typeof f !== "object") return false;
                const fd = String(f.date || "").slice(0, 10);
                const amt = Number(f.amount || 0);
                return fd && Number.isFinite(amt) && amt > 0 && fd > _prevAttrDt && fd <= ptDt;
              });
              if (periodFlows.length === 0) {
                if (_prevAttrEq > 1e-6 && Number.isFinite(eq) && eq > 0) {
                  _twrrChainNav *= (eq / _prevAttrEq);
                }
              } else {
                const allHaveEqBefore = periodFlows.every((f) => Number.isFinite(Number(f.equity_before)) && Number(f.equity_before) > 1e-6);
                if (allHaveEqBefore && _prevAttrEq > 1e-6) {
                  let subPrev = _prevAttrEq;
                  for (const f of periodFlows) {
                    const eqB = Number(f.equity_before);
                    const signedAmt = Number(f.amount || 0) * (String(f.type || "").toLowerCase() === "withdraw" ? -1 : 1);
                    if (subPrev > 1e-6 && eqB > 1e-6) _twrrChainNav *= (eqB / subPrev);
                    subPrev = Math.max(0, eqB + signedAmt);
                  }
                  if (subPrev > 1e-6 && Number.isFinite(eq) && eq > 0) {
                    _twrrChainNav *= (eq / subPrev);
                  }
                } else {
                  const netCf = periodFlows.reduce((s, f) => s + Number(f.amount || 0) * (String(f.type || "").toLowerCase() === "withdraw" ? -1 : 1), 0);
                  const adjEnd = eq - netCf;
                  if (_prevAttrEq > 1e-6 && adjEnd > 1e-6) {
                    _twrrChainNav *= (adjEnd / _prevAttrEq);
                  } else {
                    const adjStart = _prevAttrEq + netCf;
                    if (adjStart > 1e-6 && Number.isFinite(eq) && eq > 0) {
                      _twrrChainNav *= (eq / adjStart);
                    }
                  }
                }
              }
              _prevAttrEq = eq;
              _prevAttrDt = ptDt;
            }
            return {
              ...pt,
              nav: Math.round(_twrrChainNav * 10000) / 10000,
              nav_pct: Math.round((_twrrChainNav - 1) * 10000) / 100,
              bench_hs300_pct: _baseHs > 0 && Number(pt.bench_hs300 || 0) > 0 ? Math.round(((Number(pt.bench_hs300) / _baseHs) - 1) * 10000) / 100 : (pt.bench_hs300_pct ?? null),
              bench_cyb_pct: _baseCyb > 0 && Number(pt.bench_cyb || 0) > 0 ? Math.round(((Number(pt.bench_cyb) / _baseCyb) - 1) * 10000) / 100 : (pt.bench_cyb_pct ?? null),
            };
          });
          const sids = Array.from(new Set(holds.map((h) => parseSecid(String((h && (h.secid || h.code)) || "")).secid).filter(Boolean)));
          const qmap = sids.length ? await this.data.getQuotes(sids, this.store.settings.data_source, signal, false).catch(() => ({})) : {};
          const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

          const posForDiag = [];
          const secAttrMap = new Map();
          let totalHoldMv = 0;
          for (const h of holds) {
            if (!h || !(Number(h.shares || 0) > 0)) continue;
            const parsedH = parseSecid(String(h.secid || h.code || ""));
            const sid = parsedH.secid || String(h.secid || h.code || "");
            const q = qmap[sid] || qmap[String(h.secid || "")] || {};
            const qpx = Number(q.price);
            const cost = Number(h.entry_price || 0);
            const px = (Number.isFinite(qpx) && qpx > 0) ? qpx : cost;
            const sh = roundSharesForSecid(h.shares, parsedH);
            const fx = toPosNum(h.fx_rate, fxRateToCny(h.currency || currencyOfSecid(sid, parsedH.region)));
            const mv = px * sh * fx;
            const unrealPnl = (cost > 0 && px > 0) ? (px - cost) * sh * fx : 0;
            const sector = resolveHoldingSector(Object.assign({}, h, { secid: sid }));
            totalHoldMv += mv;
            posForDiag.push({ secid: sid, code: parseSecid(sid).code, name: String(q.name || h.name || sid), sector, market_value: round2(mv), shares: sh, price: px, fx_rate: fx });
            const sa = secAttrMap.get(sector) || { sector, market_value: 0, unrealized_pnl: 0, realized_pnl: 0, holdings_count: 0, closed_trades: 0 };
            sa.market_value += mv;
            sa.unrealized_pnl += unrealPnl;
            sa.holdings_count += 1;
            secAttrMap.set(sector, sa);
          }

          const stratAgg = new Map();
          for (const t of thList) {
            if (!t || typeof t !== "object") continue;
            const strat = String(t.strategy || t.strategy_mode || t.mode || apSt.exec_mode || "d14a_real_champ").trim() || "default";
            const fx = fxRateToCny(currencyOfSecid(t.secid || t.code || ""));
            let pnlYuan = Number(t.pnl);
            if (!Number.isFinite(pnlYuan)) {
              const ep = Number(t.entry_price || 0);
              const sp = Number(t.sell_price || 0);
              const sh = Number(t.shares || 0);
              pnlYuan = (ep > 0 && sp > 0 && sh > 0) ? (sp - ep) * sh * fx : 0;
            }
            const pnlPct = Number.isFinite(Number(t.pnl_pct)) ? Number(t.pnl_pct) : 0;
            const stE = stratAgg.get(strat) || { strategy: strat, trades: 0, wins: 0, losses: 0, total_pnl: 0, gross_profit: 0, gross_loss: 0, pnl_pct_sum: 0 };
            stE.trades += 1;
            stE.total_pnl += pnlYuan;
            stE.pnl_pct_sum += pnlPct;
            if (pnlYuan > 0 || (pnlYuan === 0 && pnlPct > 0)) {
              stE.wins += 1;
              stE.gross_profit += Math.max(0, pnlYuan);
            } else if (pnlYuan < 0 || pnlPct < 0) {
              stE.losses += 1;
              stE.gross_loss += Math.abs(Math.min(0, pnlYuan));
            }
            stratAgg.set(strat, stE);

            const tSec = resolveHoldingSector(t);
            const sa = secAttrMap.get(tSec) || { sector: tSec, market_value: 0, unrealized_pnl: 0, realized_pnl: 0, holdings_count: 0, closed_trades: 0 };
            sa.realized_pnl += pnlYuan;
            sa.closed_trades += 1;
            secAttrMap.set(tSec, sa);
          }

          const strategyAttribution = Array.from(stratAgg.values()).map((s) => {
            const winRatePct = s.trades > 0 ? Math.round((s.wins / s.trades) * 1000) / 10 : 0;
            const avgWin = s.wins > 0 ? (s.gross_profit / s.wins) : 0;
            const avgLoss = s.losses > 0 ? (s.gross_loss / s.losses) : 0;
            const plRatio = avgLoss > 0 ? round2(avgWin / avgLoss) : (avgWin > 0 ? 99.0 : null);
            return {
              strategy: s.strategy,
              trades: s.trades,
              wins: s.wins,
              losses: s.losses,
              win_rate_pct: winRatePct,
              profit_loss_ratio: plRatio,
              total_pnl: round2(s.total_pnl),
              gross_profit: round2(s.gross_profit),
              gross_loss: round2(s.gross_loss),
              avg_pnl_pct: s.trades > 0 ? round2(s.pnl_pct_sum / s.trades) : 0,
            };
          }).sort((a, b) => b.total_pnl - a.total_pnl);

          const sectorAttribution = Array.from(secAttrMap.values()).map((s) => ({
            sector: s.sector,
            market_value: round2(s.market_value),
            weight_pct: totalHoldMv > 0 ? round2((s.market_value / totalHoldMv) * 100) : 0,
            unrealized_pnl: round2(s.unrealized_pnl),
            realized_pnl: round2(s.realized_pnl),
            total_pnl: round2(s.unrealized_pnl + s.realized_pnl),
            holdings_count: s.holdings_count,
            closed_trades: s.closed_trades,
          })).sort((a, b) => b.market_value - a.market_value || b.total_pnl - a.total_pnl);

          const klineMap = this._collectCachedKlines(posForDiag.map((p) => p.secid));
          const portfolioDiagnostics = computePortfolioDiagnostics(posForDiag, klineMap);
          const fills = await this._loadBrokerFills();
          const slipAttr = computeSlippageAttribution(fills, []);

          return Object.assign({}, slipAttr, {
            ok: true,
            daily_nav_series: dailyNavSeries,
            sector_attribution: sectorAttribution,
            strategy_attribution: strategyAttribution,
            portfolio_diagnostics: portfolioDiagnostics,
            ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
          });
        } catch (e) {
          return { ok: false, error: String((e && e.message) || "归因分析加载失败") };
        }
      }

      if (pathname === "/api/ledger/export_csv" && m === "GET") {
        try {
          if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
          const apSt = (this._apState && typeof this._apState === "object") ? this._apState : {};
          const holds = Array.isArray(apSt.holdings) ? apSt.holdings : [];
          const thList = Array.isArray(apSt.trade_history) ? apSt.trade_history : [];
          const cfs = Array.isArray(apSt.cashflows) ? apSt.cashflows : [];
          const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
          const roundPx = (v) => {
            const n = Number(v) || 0;
            const an = Math.abs(n);
            if (an > 0 && an < 0.01) return Math.round(n * 1e6) / 1e6;
            if (an > 0 && an < 1) return Math.round(n * 1e4) / 1e4;
            return Math.round(n * 100) / 100;
          };
          const csvCell = (val) => {
            let s = (val === null || val === undefined) ? "" : String(val);
            if (typeof val === "string" && s && !/^-?\d+(\.\d+)?$/.test(s) && /^[=+\-@\t\r]/.test(s)) {
              s = "'" + s;
            }
            return (/[",\r\n]/.test(s)) ? `"${s.replace(/"/g, '""')}"` : s;
          };
          const header = ["记录类型", "日期", "代码", "名称", "方向/类型", "股数", "成本价/买入价", "现价/卖出价", "金额/盈亏", "盈亏%", "策略", "行情状态", "备注"].map(csvCell).join(",");
          const rows = [];
          let holdCount = 0;
          let tradeCount = 0;
          let cfCount = 0;

          for (const h of holds) {
            if (!h || !(Number(h.shares || 0) > 0)) continue;
            const parsedH = parseSecid(String(h.secid || h.code || ""));
            const sid = parsedH.secid || String(h.secid || h.code || "");
            const code = String(h.code || sid.split(".").pop() || "").trim();
            const sh = (parsedH.region === "CRYPTO" || parsedH.region === "US" || Boolean(parsedH.isOtcFund) || /^of\./i.test(sid)) ? (Math.round(Number(h.shares || 0) * 1e6) / 1e6) : Math.round(Number(h.shares || 0));
            const entryPx = Number(h.entry_price || 0);
            const curPx = Number(h.current_price || h.last_price || entryPx || 0);
            const fx = toPosNum(h.fx_rate, fxRateToCny(h.currency || currencyOfSecid(sid, parsedH.region)));
            const unrealPnl = (entryPx > 0 && curPx > 0) ? round2((curPx - entryPx) * sh * fx) : 0;
            const unrealPct = (entryPx > 0 && curPx > 0) ? round2(((curPx / entryPx) - 1) * 100) : 0;
            const strat = String(h.strategy || h.strategy_mode || h.mode || apSt.exec_mode || "d14a_real_champ").trim();
            const regime = String(h.market_regime || h.regime || "").trim().toUpperCase();
            const noteParts = [];
            if (Number(h.stop_price || 0) > 0) noteParts.push(`止损价:${roundPx(h.stop_price)}`);
            const secName = resolveHoldingSector(Object.assign({}, h, { secid: sid }));
            if (secName) noteParts.push(`板块:${secName}`);
            rows.push([
              "持仓",
              String(h.entry_date || h.buy_date || h.date || "").slice(0, 10),
              code,
              String(h.name || code),
              "持有",
              sh,
              entryPx > 0 ? roundPx(entryPx) : "",
              curPx > 0 ? roundPx(curPx) : "",
              unrealPnl,
              unrealPct,
              strat,
              regime,
              noteParts.join(" | "),
            ].map(csvCell).join(","));
            holdCount += 1;
          }

          for (const t of thList) {
            if (!t || typeof t !== "object") continue;
            const parsedT = parseSecid(String(t.secid || t.code || ""));
            const sid = parsedT.secid || String(t.secid || t.code || "").trim();
            const code = String(t.code || sid.split(".").pop() || "").trim();
            const sh = (parsedT.region === "CRYPTO" || parsedT.region === "US" || Boolean(parsedT.isOtcFund) || /^of\./i.test(sid)) ? (Math.round(Number(t.shares || 0) * 1e6) / 1e6) : Math.round(Number(t.shares || 0));
            const ep = Number(t.entry_price || 0);
            const sp = Number(t.sell_price || 0);
            const fx = fxRateToCny(currencyOfSecid(sid));
            let pnlYuan = Number(t.pnl);
            if (!Number.isFinite(pnlYuan)) {
              pnlYuan = (ep > 0 && sp > 0 && sh > 0) ? (sp - ep) * sh * fx : 0;
            }
            const pnlPct = Number.isFinite(Number(t.pnl_pct)) ? round2(Number(t.pnl_pct)) : (ep > 0 && sp > 0 ? round2(((sp / ep) - 1) * 100) : "");
            const strat = String(t.strategy || t.strategy_mode || t.mode || apSt.exec_mode || "d14a_real_champ").trim();
            const regime = String(t.market_regime || t.regime || "").trim().toUpperCase();
            rows.push([
              "已平仓",
              String(t.date || t.sell_date || t.closed_at || "").slice(0, 10),
              code,
              String(t.name || code),
              t.partial ? "减仓" : "清仓",
              sh,
              ep > 0 ? roundPx(ep) : "",
              sp > 0 ? roundPx(sp) : "",
              round2(pnlYuan),
              pnlPct,
              strat,
              regime,
              String(t.sector || resolveHoldingSector(t) || ""),
            ].map(csvCell).join(","));
            tradeCount += 1;
          }

          for (const cf of cfs) {
            if (!cf || typeof cf !== "object") continue;
            const rawType = String(cf.type || "").trim().toLowerCase();
            const typeLabel = rawType === "deposit" ? "入金" : (rawType === "withdraw" ? "出金" : (rawType || "流水"));
            rows.push([
              "现金流水",
              String(cf.date || "").slice(0, 10),
              "",
              "",
              typeLabel,
              "",
              "",
              "",
              round2(Number(cf.amount || 0)),
              "",
              "",
              "",
              String(cf.note || ""),
            ].map(csvCell).join(","));
            cfCount += 1;
          }

          const filename = `haozi_ledger_${localDateStr().replace(/-/g, "")}.csv`;
          const csvText = "\uFEFF" + [header, ...rows].join("\r\n");
          return Object.assign({
            ok: true,
            filename,
            csv_text: csvText,
            row_count: rows.length,
            counts: { holdings: holdCount, trades: tradeCount, cashflows: cfCount },
          }, pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {});
        } catch (e) {
          return { ok: false, error: String((e && e.message) || "导出账本 CSV 失败") };
        }
      }

      if (pathname === "/api/journal/list" && m === "GET") {
        if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
        const apSt = (this._apState && typeof this._apState === "object") ? this._apState : {};
        const tradeHistory = Array.isArray(apSt.trade_history) ? apSt.trade_history : [];
        const doc = await this._loadTradeJournal();
        const res = this._buildJournalListResponse(doc, tradeHistory, apSt);
        return Object.assign(res, pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {});
      }

      if (pathname === "/api/journal/save" && m === "POST") {
        try {
          const b = body || {};
          const tid = String(b.trade_id || `j_${Date.now()}`).trim();
          if (!tid) return { ok: false, error: "trade_id 不能为空" };
          let pnlVal = null;
          if (b.pnl_pct !== undefined && b.pnl_pct !== null && String(b.pnl_pct).trim() !== "") {
            if (typeof b.pnl_pct === "boolean") return { ok: false, error: "pnl_pct 必须为有效数字" };
            const pv = Number(b.pnl_pct);
            if (!Number.isFinite(pv)) return { ok: false, error: "pnl_pct 必须为有限数字（禁止 NaN/Inf）" };
            pnlVal = pv;
          }
          const rawTags = Array.isArray(b.tags)
            ? b.tags
            : (typeof b.tags === "string" ? b.tags.split(/[,，]/) : []);
          const cleanTags = rawTags.map((t) => String(t || "").trim().slice(0, 24)).filter(Boolean).slice(0, 8);
          const doc = await this._loadTradeJournal();
          let pnlYuanVal = null;
          if (b.pnl !== undefined && b.pnl !== null && String(b.pnl).trim() !== "" && typeof b.pnl !== "boolean") {
            const py = Number(b.pnl);
            if (Number.isFinite(py)) pnlYuanVal = Math.round(py * 100) / 100;
          }
          const item = {
            trade_id: tid,
            code: String(b.code || "").trim(),
            name: String(b.name || "").trim(),
            note_md: String(b.note_md || "").slice(0, 2000),
            tags: cleanTags,
            mood: String(b.mood || "calm").trim().slice(0, 20) || "calm",
            pnl_pct: pnlVal,
            ...(pnlYuanVal !== null ? { pnl: pnlYuanVal } : {}),
            ...(b.strategy ? { strategy: String(b.strategy).trim().slice(0, 48) } : {}),
            ...(b.market_regime || b.regime ? { market_regime: String(b.market_regime || b.regime).trim().toUpperCase().slice(0, 32) } : {}),
            ...(b.trade_date || b.date ? { trade_date: String(b.trade_date || b.date).trim().slice(0, 10) } : {}),
            updated_at: new Date().toISOString().slice(0, 19),
          };
          doc.items[tid] = item;
          await this._saveTradeJournal(doc);
          return { ok: true, item };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || "保存复盘笔记失败") };
        }
      }

      if (pathname === "/api/monitor/stop_alerts" && m === "GET") {
        try {
          if (typeof this._loadAutopilotState === "function") { try { await this._loadAutopilotState(); } catch (_) {} }
          const apSt = (this._apState && typeof this._apState === "object") ? this._apState : {};
          const holds = Array.isArray(apSt.holdings) ? apSt.holdings : [];
          const rules = await this._loadPriceAlertRules();

          const sidSet = new Set();
          for (const h of holds) {
            if (!h || !(Number(h.shares || 0) > 0)) continue;
            const sid = parseSecid(String(h.secid || h.code || "")).secid;
            if (sid) sidSet.add(sid);
          }
          for (const r of rules) {
            if (!r || r.enabled === false) continue;
            const sid = parseSecid(String(r.secid || r.code || "")).secid;
            if (sid) sidSet.add(sid);
          }
          const allSids = Array.from(sidSet);
          const qmap = allSids.length ? await this.data.getQuotes(allSids, this.store.settings.data_source, signal, false).catch(() => ({})) : {};
          const day = localDateStr();
          const alerts = [];

          for (const h of holds) {
            if (!h || !(Number(h.shares || 0) > 0)) continue;
            const rawSid = String(h.secid || h.code || "").trim();
            if (!rawSid) continue;
            const parsedH = parseSecid(rawSid);
            const sid = parsedH.secid || rawSid;
            const _c6Stop = String(parsedH.code || sid.replace(/^[01]\./, "")).trim();
            if (_c6Stop === "511260" || _c6Stop === "518880") continue;
            const q = qmap[sid] || qmap[rawSid] || {};
            const qpx = Number(q.price);
            const curPx = (Number.isFinite(qpx) && qpx > 0) ? qpx : Number(h.current_price || h.last_price || 0);
            if (!(curPx > 0)) continue;
            const stopPx = Number(h.stop_price || 0);
            const entryPx = Number(h.entry_price || 0);
            const name = String(q.name || h.name || sid);
            const ccy = currencyOfSecid(sid, parsedH.region);
            const ccySym = ccy === "USD" ? "$" : (ccy === "HKD" ? "HK$" : "¥");

            const stopBufRatio = stopPx > 0 ? ((curPx - stopPx) / curPx) : null;
            let stopTier = "SAFE";
            if (stopBufRatio !== null) {
              if (stopBufRatio <= 0) stopTier = "TRIGGERED";
              else if (stopBufRatio <= 0.025) stopTier = "WARN";
              else if (stopBufRatio <= 0.04) stopTier = "WATCH";
            }

            if (stopPx > 0 && curPx <= stopPx) {
              if (entryPx > 0 && curPx >= entryPx) {
                const gp = Math.round(((curPx / entryPx) - 1) * 10000) / 100;
                alerts.push({ secid: sid, name, kind: "TRAILING_TAKE_PROFIT", level: "WARN", tier: "TRIGGERED", priority: 1, price: curPx, stop_price: stopPx, stop_buffer_pct: Math.round(stopBufRatio * 10000) / 100, message: `${name} 现价 ${ccySym}${fmtAdaptivePrice(curPx)} 跌破移动止盈线 ${ccySym}${fmtAdaptivePrice(stopPx)}（当前仍浮盈 +${gp.toFixed(1)}%），建议落袋止盈锁定利润`, day });
              } else {
                alerts.push({ secid: sid, name, kind: "URGENT_STOP_LOSS", level: "CRITICAL", tier: "TRIGGERED", priority: 0, price: curPx, stop_price: stopPx, stop_buffer_pct: Math.round(stopBufRatio * 10000) / 100, message: `${name} 现价 ${ccySym}${fmtAdaptivePrice(curPx)} 已跌破止损价 ${ccySym}${fmtAdaptivePrice(stopPx)}，请立即检查并执行止损离场`, day });
              }
            } else if (stopPx > 0 && stopBufRatio <= 0.025) {
              const bufPct = Math.round(stopBufRatio * 10000) / 100;
              alerts.push({ secid: sid, name, kind: "STOP_NEAR", level: "WARN", tier: "WARN", priority: 1, price: curPx, stop_price: stopPx, stop_buffer_pct: bufPct, message: `${name} 离止损价 ${ccySym}${fmtAdaptivePrice(stopPx)} 只剩 ${bufPct}% 安全空间，请注意盯盘`, day });
            } else if (stopPx > 0 && stopBufRatio <= 0.04) {
              const bufPct = Math.round(stopBufRatio * 10000) / 100;
              alerts.push({ secid: sid, name, kind: "STOP_WATCH", level: "INFO", tier: "WATCH", priority: 2, price: curPx, stop_price: stopPx, stop_buffer_pct: bufPct, message: `${name} 距止损价 ${ccySym}${fmtAdaptivePrice(stopPx)} 安全空间 ${bufPct}%，进入重点观察区`, day });
            } else if (entryPx > 0 && ((curPx / entryPx) - 1) >= 0.18 && (stopPx <= 0 || stopPx < entryPx * 1.012)) {
              const gainPct = Math.round(((curPx / entryPx) - 1) * 10000) / 100;
              alerts.push({ secid: sid, name, kind: "LOCK_18", level: "INFO", tier: stopTier, priority: 1, price: curPx, stop_price: stopPx, stop_buffer_pct: stopBufRatio !== null ? Math.round(stopBufRatio * 10000) / 100 : null, message: `${name} 盈利已达 +${gainPct}%，建议将止损线上移至 ${ccySym}${fmtAdaptivePrice(entryPx * 1.012)} 锁定保本`, day });
            }
          }

          const klineMap = this._collectCachedKlines(allSids);
          const customAlerts = evaluatePriceAlerts(rules, qmap, klineMap);
          if (customAlerts.length) {
            await this._savePriceAlertRules(rules).catch(() => {});
          }

          return {
            ok: true,
            stop_near_threshold_pct: 2.5,
            alerts,
            custom_alerts: customAlerts,
            total_count: alerts.length + customAlerts.length,
            ...(pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}),
          };
        } catch (e) {
          return { ok: false, error: "止损预警检查暂时繁忙，请稍后重试" };
        }
      }

      /* [P4_INTEL_ROUTES] */
      if (m === "GET" && pathname === "/api/intel/cyq") {
        const intel = (typeof window !== "undefined" && window.HaoziAStockIntel) ? window.HaoziAStockIntel : null;
        if (!intel) return { ok: false, error: "CYQ 本地引擎未加载" };
        const rawSid = String(u.searchParams.get("secid") || "").trim();
        const sid = (parseSecid(rawSid).secid || rawSid);
        if (!sid) return { ok: false, error: "缺少股票代码" };
        const klMap = (typeof this._collectCachedKlinesAsync === "function")
          ? await this._collectCachedKlinesAsync([sid])
          : this._collectCachedKlines([sid]);
        const sObj = klMap[sid] || klMap[rawSid];
        const bars = (sObj && Array.isArray(sObj.bars)) ? sObj.bars : (Array.isArray(sObj) ? sObj : []);
        const cyq = intel.computeCyqDistribution(bars, 120, 150);
        return { ok: Boolean(cyq.ok), secid: sid, cyq: cyq, fund_flow: { ok: false, error: "offline_mode" }, offline_fallback: true };
      }
      if (m === "GET" && pathname === "/api/intel/daily_brief") {
        const intel = (typeof window !== "undefined" && window.HaoziAStockIntel) ? window.HaoziAStockIntel : null;
        if (!intel) return { ok: false, error: "复盘简报本地引擎未加载" };
        const rawSid = String(u.searchParams.get("secid") || "").trim();
        const sid = (parseSecid(rawSid).secid || rawSid);
        const name = String(u.searchParams.get("name") || sid).trim();
        if (!sid) return { ok: false, error: "缺少股票代码" };
        const v26Dec = (typeof window !== "undefined" && window.HaoziV26 && window.HaoziV26.localStore)
          ? window.HaoziV26.localStore.getDecision(sid)
          : null;
        const klMap = (typeof this._collectCachedKlinesAsync === "function")
          ? await this._collectCachedKlinesAsync([sid])
          : this._collectCachedKlines([sid]);
        const sObj = klMap[sid] || klMap[rawSid];
        const bars = (sObj && Array.isArray(sObj.bars)) ? sObj.bars : (Array.isArray(sObj) ? sObj : []);
        const cyq = intel.computeCyqDistribution(bars, 120, 150);
        return { ...intel.buildDailyBriefMarkdown(sid, name, { v26_decision: v26Dec, cyq: cyq }), offline_fallback: true };
      }

      /* [P3_ALPHAPURIFY_ROUTES] */
      if (m === "GET" && pathname === "/api/purify/factor_lab") {
        const ap = (typeof window !== "undefined" && window.HaoziAlphaPurify) ? window.HaoziAlphaPurify : null;
        if (!ap) return { ok: false, error: "AlphaPurify 本地引擎未加载" };
        const rawSid = String(u.searchParams.get("secid") || "").trim();
        const sid = (parseSecid(rawSid).secid || rawSid);
        if (!sid) return { ok: false, error: "缺少股票代码" };
        const klMap = (typeof this._collectCachedKlinesAsync === "function")
          ? await this._collectCachedKlinesAsync([sid, "1.000300", "0.399006", "1.000905"])
          : this._collectCachedKlines([sid, "1.000300", "0.399006", "1.000905"]);
        const sObj = klMap[sid];
        const sBars = (sObj && Array.isArray(sObj.bars)) ? sObj.bars : (Array.isArray(sObj) ? sObj : []);
        const sData = ap.barsToReturns(sBars);
        if (sData.closes.length < 35) {
          return { ok: false, secid: sid, error: "本地缓存日K不足，请先打开该股K线后再体检" };
        }
        const mObj = klMap["1.000300"];
        const mBars = (mObj && Array.isArray(mObj.bars)) ? mObj.bars : (Array.isArray(mObj) ? mObj : []);
        const code6 = sid.includes(".") ? sid.split(".")[1] : sid.slice(0, 6);
        const stSid = /^(300|301|688|689)/.test(code6) ? "0.399006" : "1.000905";
        const stObj = klMap[stSid];
        const stBars = (stObj && Array.isArray(stObj.bars)) ? stObj.bars : (Array.isArray(stObj) ? stObj : []);
        const mRets = ap.barsToReturns(mBars).returns;
        const stRets = ap.barsToReturns(stBars).returns;
        const n = (mRets.length && stRets.length) ? Math.min(sData.returns.length, mRets.length, stRets.length) : sData.returns.length;
        const ridge = (mRets.length && stRets.length && n >= 20)
          ? ap.ridgeNeutralize(sData.returns.slice(-n), [mRets.slice(-n), stRets.slice(-n)], 0.05, true)
          : { ok: false, pure_alpha_cum_pct: 0, r2: 0, idio_vol_ann_pct: 0, info_ratio: 0, betas: [] };
        const ic = ap.computeRollingIc(sData.closes, [5, 10, 20], 10);
        return {
          ok: true,
          secid: sid,
          style_bench: stSid,
          ridge: {
            ok: Boolean(ridge.ok),
            pure_alpha_cum_pct: ridge.pure_alpha_cum_pct || 0,
            r2: ridge.r2 || 0,
            idio_vol_ann_pct: ridge.idio_vol_ann_pct || 0,
            info_ratio: ridge.info_ratio || 0,
            betas: ridge.betas || [],
          },
          rolling_ic: ic,
          offline_fallback: true,
        };
      }
      if (m === "GET" && (pathname === "/api/purify/exposure_matrix" || pathname === "/api/purify/portfolio_exposure")) {
        const ap = (typeof window !== "undefined" && window.HaoziAlphaPurify) ? window.HaoziAlphaPurify : null;
        if (!ap) return { ok: false, count: 0, symbols: [], matrix: [] };
        const raw = String(u.searchParams.get("secids") || "").trim();
        const sids = raw ? raw.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 12) : [];
        if (sids.length < 2) return { ok: true, count: sids.length, symbols: sids, matrix: [], avg_pair_corr: 0, effective_bets: sids.length, high_corr_pairs: [] };
        const klMap = (typeof this._collectCachedKlinesAsync === "function")
          ? await this._collectCachedKlinesAsync(sids.concat(["1.000300"]))
          : this._collectCachedKlines(sids.concat(["1.000300"]));
        const mObj = klMap["1.000300"];
        const mRets = ap.barsToReturns((mObj && mObj.bars) || mObj || []).returns;
        const resMap = {};
        for (const sid of sids) {
          const sr = ap.barsToReturns((klMap[sid] && klMap[sid].bars) || klMap[sid] || []).returns;
          if (sr.length < 15) continue;
          if (mRets.length >= 15) {
            const k = Math.min(sr.length, mRets.length);
            const r = ap.ridgeNeutralize(sr.slice(-k), [mRets.slice(-k)], 0.05, true);
            resMap[sid] = r.ok ? r.residuals : sr.slice(-k);
          } else {
            resMap[sid] = sr;
          }
        }
        return { ...ap.computeExposureMatrix(resMap, 40), offline_fallback: true };
      }

      /* [V26_DECISION_ROUTES] */
      if (pathname.startsWith("/api/v2/")) {
        const v26 = (typeof window !== "undefined" && window.HaoziV26) ? window.HaoziV26 : null;
        if (!v26 || !v26.localStore) {
          return { code: "SERVICE_UNAVAILABLE", message: "V26 本地核验引擎未加载", retryable: true };
        }
        if (m === "GET" && pathname.startsWith("/api/v2/decision/")) {
          const inst = decodeURIComponent(pathname.slice("/api/v2/decision/".length)).trim();
          const rev = u.searchParams.get("revision");
          const cached = v26.localStore.getDecision(inst, rev);
          if (!cached) {
            return { code: "NOT_FOUND", message: "本地暂无该标的的核验缓存，请连接电脑端同步", retryable: false, offline_fallback: true };
          }
          return { ...cached, offline_fallback: true, ...(pcFallbackReason ? { error_hint: pcFallbackReason } : {}) };
        }
        if (m === "GET" && pathname.startsWith("/api/v2/bull_bear/")) {
          const inst = decodeURIComponent(pathname.slice("/api/v2/bull_bear/".length)).trim();
          const cached = v26.localStore.getDecision(inst);
          if (!cached) {
            return { code: "NOT_FOUND", message: "本地暂无该标的的核验缓存", retryable: false, offline_fallback: true };
          }
          return { ...v26.buildVerifiedBullBear(cached.snapshot, cached.decision), offline_fallback: true };
        }
        if (m === "GET" && pathname === "/api/v2/changes") {
          return { changes: [], next_cursor: v26.localStore.getCursor(), has_more: false, offline_fallback: true };
        }
        if (m === "POST" && pathname === "/api/v2/reviews") {
          try {
            const rec = v26.localStore.saveLocalReview(body && body.snapshot_id, body && body.outcome, body && body.plan_id);
            return { ...rec, offline_fallback: true };
          } catch (e) {
            return { code: "INVALID_OUTCOME", message: String(e && e.message || "复盘结论非法"), retryable: false };
          }
        }
        return { code: "PC_REQUIRED", message: "核验任务与观察计划写入需连接电脑端以保证版本一致性", retryable: true, pc_offline: true };
      }

      return { ok: false, error: `未知接口: ${pathname}` };
    }

    _collectCachedKlines(secids) {
      const out = {};
      if (!this.data || !(this.data.klineCache instanceof Map)) return out;
      const prefSrc = String((this.store && this.store.settings && this.store.settings.data_source) || "auto");
      for (const rawSid of (Array.isArray(secids) ? secids : [])) {
        const sid = parseSecid(String(rawSid || "")).secid || String(rawSid || "");
        if (!sid) continue;
        let hit = this.data.klineCache.get(`${prefSrc}|${sid}`) || this.data.klineCache.get(`auto|${sid}`) || this.data.klineCache.get(sid);
        if (!hit) {
          for (const [ck, cv] of this.data.klineCache.entries()) {
            if (typeof ck === "string" && ck.endsWith(`|${sid}`) && cv && Array.isArray(cv.bars) && cv.bars.length) {
              hit = cv;
              break;
            }
          }
        }
        if (hit && Array.isArray(hit.bars) && hit.bars.length) {
          out[sid] = hit.bars;
        }
      }
      return out;
    }

    _getIdbWriteGen() {
      try { return typeof HaoziPoolKlineIDB.getWriteGen === "function" ? HaoziPoolKlineIDB.getWriteGen() : 0; } catch (_) { return 0; }
    }

    // v26.0 Stage 1: Hydrate L1 Base Pack universe from IndexedDB on cold start (0 network when cached)
    async _getV25PoolCacheStocks() {
      if (_v25PoolDocMem && Array.isArray(_v25PoolDocMem.stocks) && _v25PoolDocMem.stocks.length > 0) {
        return _v25PoolDocMem.stocks;
      }
      try {
        const doc = await HaoziPoolKlineIDB.get(V25_IDB_L1_META_KEY);
        if (doc && typeof doc === "object" && Array.isArray(doc.stocks) && doc.stocks.length > 0) {
          _v25PoolDocMem = doc;
          return doc.stocks;
        }
      } catch (_) {}
      const fallback = _v25ReadPoolCacheDoc();
      return (fallback && Array.isArray(fallback.stocks)) ? fallback.stocks : [];
    }

    // v26.0 Stage 1: Bulk IndexedDB K-line hydration (1 single getAll() scan + 15s RAM snapshot, invalidated by writeGen)
    async _collectCachedKlinesAsync(secids) {
      const out = this._collectCachedKlines(secids);
      const curGen = this._getIdbWriteGen();
      const nowMs = Date.now();
      let idbMap = null;
      if (this._v26IdbBulkSnap && this._v26IdbBulkSnap.gen === curGen && (nowMs - this._v26IdbBulkSnap.ts) < 15000) {
        idbMap = this._v26IdbBulkSnap.map;
      } else {
        try {
          idbMap = await HaoziPoolKlineIDB.getAll();
          if (idbMap instanceof Map) {
            this._v26IdbBulkSnap = { gen: curGen, ts: Date.now(), map: idbMap };
          }
        } catch (_) {
          idbMap = null;
        }
      }
      if (idbMap instanceof Map && idbMap.size > 0) {
        const list = Array.isArray(secids) && secids.length > 0 ? secids : Array.from(idbMap.keys());
        for (const rawSid of list) {
          const sid = parseSecid(String(rawSid || "")).secid || String(rawSid || "");
          if (!sid) continue;
          const rec = idbMap.get(sid);
          if (!rec || !Array.isArray(rec.bars) || !rec.bars.length) continue;
          const prevBars = out[sid];
          if (!Array.isArray(prevBars) || !prevBars.length) {
            out[sid] = rec.bars;
          } else {
            const prevLast = String((prevBars[prevBars.length - 1] || {}).date || "").slice(0, 10);
            const recLast = String((rec.bars[rec.bars.length - 1] || {}).date || "").slice(0, 10);
            if (recLast > prevLast || (recLast === prevLast && rec.bars.length > prevBars.length)) {
              out[sid] = rec.bars;
            }
          }
        }
      }
      return out;
    }

    // v26.0 Stage 1: Suspended-stock calendar lock (prevents post-close/weekend stale refetch loops)
    _v26GetVerifiedDates(tradeDate) {
      const td = String(tradeDate || "").slice(0, 10);
      if (!td) return new Set();
      if (this._v26VerifiedTdMem && this._v26VerifiedTdMem.trade_date === td) {
        return new Set(this._v26VerifiedTdMem.codes);
      }
      let codes = new Set();
      try {
        if (typeof localStorage !== "undefined") {
          const raw = localStorage.getItem("hz_v26_verified_td_v1");
          if (raw) {
            const doc = JSON.parse(raw);
            if (doc && doc.trade_date === td && Array.isArray(doc.codes)) {
              codes = new Set(doc.codes.map((c) => String(c || "").trim()).filter(Boolean));
            }
          }
        }
      } catch (_) {}
      this._v26VerifiedTdMem = { trade_date: td, codes: new Set(codes) };
      return codes;
    }

    _v26MarkVerifiedDates(tradeDate, newCodes) {
      const td = String(tradeDate || "").slice(0, 10);
      if (!td || !newCodes) return;
      const arr = Array.isArray(newCodes) ? newCodes : Array.from(newCodes);
      if (!arr.length) return;
      const cur = this._v26GetVerifiedDates(td);
      let changed = false;
      for (const c of arr) {
        const s = String(c || "").trim();
        if (s && !cur.has(s)) { cur.add(s); changed = true; }
      }
      if (!changed) return;
      this._v26VerifiedTdMem = { trade_date: td, codes: new Set(cur) };
      try {
        _v25SafeLocalStorageSet("hz_v26_verified_td_v1", JSON.stringify({ trade_date: td, codes: Array.from(cur) }));
      } catch (_) {}
    }

    async _loadPriceAlertRules() {
      if (this.store && this.store.settings && Array.isArray(this.store.settings.price_alerts)) {
        return this.store.settings.price_alerts;
      }
      try {
        if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.getItem === "function") {
          const raw = localStorage.getItem("hz_price_alerts_v1");
          if (raw) {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) {
              if (this.store && this.store.settings) this.store.settings.price_alerts = arr;
              return arr;
            }
          }
        }
      } catch (_) {}
      if (this.store && this.store.settings) {
        if (!Array.isArray(this.store.settings.price_alerts)) this.store.settings.price_alerts = [];
        return this.store.settings.price_alerts;
      }
      return [];
    }

    async _savePriceAlertRules(rules) {
      const clean = Array.isArray(rules) ? rules.slice(0, 200) : [];
      if (this.store && this.store.settings) {
        this.store.settings.price_alerts = clean;
        await this.store.saveSettings(true).catch(() => {});
      }
      try {
        if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.setItem === "function") {
          localStorage.setItem("hz_price_alerts_v1", JSON.stringify(clean));
        }
      } catch (_) {}
      return clean;
    }

    async _loadBrokerFills() {
      if (Array.isArray(this._brokerFills)) return this._brokerFills;
      let raw = null;
      try { raw = await Native.storageGet("v980_broker_fills"); } catch (_) {}
      if (!raw) {
        try {
          if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.getItem === "function") {
            raw = localStorage.getItem("v980_broker_fills");
          }
        } catch (_) {}
      }
      if (raw) {
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed)) {
            this._brokerFills = parsed;
            return this._brokerFills;
          }
        } catch (_) {}
      }
      this._brokerFills = [];
      return this._brokerFills;
    }

    async _saveBrokerFills(fills) {
      const clean = Array.isArray(fills) ? fills.slice(0, 2000) : [];
      this._brokerFills = clean;
      const serialized = JSON.stringify(clean);
      await Native.storageSet("v980_broker_fills", serialized).catch(() => {});
      try {
        if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.setItem === "function") {
          _v25SafeLocalStorageSet("v980_broker_fills", serialized);
        }
      } catch (_) {}
      return clean;
    }

    async _loadTradeJournal() {
      if (this._tradeJournalDoc && isPlainObject(this._tradeJournalDoc.items)) return this._tradeJournalDoc;
      let raw = null;
      try { raw = await Native.storageGet("v980_trade_journal"); } catch (_) {}
      if (!raw) {
        try {
          if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.getItem === "function") {
            raw = localStorage.getItem("v980_trade_journal");
          }
        } catch (_) {}
      }
      const doc = { items: {} };
      if (raw) {
        try {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (isPlainObject(parsed) && isPlainObject(parsed.items)) {
            doc.items = Object.assign({}, parsed.items);
          } else if (Array.isArray(parsed)) {
            parsed.forEach((it, idx) => {
              if (isPlainObject(it)) {
                const tid = String(it.trade_id || `item_${idx + 1}`).trim() || `item_${idx + 1}`;
                doc.items[tid] = Object.assign({}, it, { trade_id: tid });
              }
            });
          } else if (isPlainObject(parsed) && Array.isArray(parsed.items)) {
            parsed.items.forEach((it, idx) => {
              if (isPlainObject(it)) {
                const tid = String(it.trade_id || `item_${idx + 1}`).trim() || `item_${idx + 1}`;
                doc.items[tid] = Object.assign({}, it, { trade_id: tid });
              }
            });
          }
        } catch (_) {}
      }
      this._tradeJournalDoc = doc;
      return this._tradeJournalDoc;
    }

    async _saveTradeJournal(doc) {
      const clean = (isPlainObject(doc) && isPlainObject(doc.items)) ? { items: doc.items } : { items: {} };
      this._tradeJournalDoc = clean;
      const serialized = JSON.stringify(clean);
      await Native.storageSet("v980_trade_journal", serialized).catch(() => {});
      try {
        if (typeof localStorage !== "undefined" && localStorage && typeof localStorage.setItem === "function") {
          _v25SafeLocalStorageSet("v980_trade_journal", serialized);
        }
      } catch (_) {}
      return clean;
    }

    _buildJournalListResponse(doc, tradeHistory = [], apSt = {}) {
      const safePnl = (v) => {
        if (v === null || v === undefined || typeof v === "boolean") return null;
        const f = Number(v);
        return Number.isFinite(f) ? f : null;
      };
      const items = Object.values((doc && doc.items) || {});
      items.sort((a, b) => String((b && b.updated_at) || "").localeCompare(String((a && a.updated_at) || "")));

      const tagAgg = new Map();
      const moodAgg = new Map();
      for (const it of items) {
        if (!it || typeof it !== "object") continue;
        const pnl = safePnl(it.pnl_pct);
        for (const tg of (Array.isArray(it.tags) ? it.tags : [])) {
          const st = tagAgg.get(tg) || { tag: tg, count: 0, wins: 0, pnl_sum: 0, pnl_n: 0 };
          st.count += 1;
          if (pnl !== null) { st.pnl_n += 1; st.pnl_sum += pnl; if (pnl > 0) st.wins += 1; }
          tagAgg.set(tg, st);
        }
        const md = String(it.mood || "calm").trim().toLowerCase() || "calm";
        const stm = moodAgg.get(md) || { mood: md, count: 0, wins: 0, pnl_sum: 0, pnl_n: 0 };
        stm.count += 1;
        if (pnl !== null) { stm.pnl_n += 1; stm.pnl_sum += pnl; if (pnl > 0) stm.wins += 1; }
        moodAgg.set(md, stm);
      }

      const tagStats = Array.from(tagAgg.values()).map((st) => ({
        tag: st.tag,
        count: st.count,
        win_rate_pct: st.pnl_n > 0 ? Math.round((st.wins / st.pnl_n) * 1000) / 10 : null,
        avg_pnl_pct: st.pnl_n > 0 ? Math.round((st.pnl_sum / st.pnl_n) * 100) / 100 : null,
      })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

      const byMood = Array.from(moodAgg.values()).map((st) => ({
        mood: st.mood,
        count: st.count,
        win_rate_pct: st.pnl_n > 0 ? Math.round((st.wins / st.pnl_n) * 1000) / 10 : null,
        avg_pnl_pct: st.pnl_n > 0 ? Math.round((st.pnl_sum / st.pnl_n) * 100) / 100 : null,
      })).sort((a, b) => b.count - a.count || a.mood.localeCompare(b.mood));

      const bleedCands = tagStats.filter((t) => t.avg_pnl_pct !== null && t.avg_pnl_pct < 0)
        .sort((a, b) => a.avg_pnl_pct - b.avg_pnl_pct || b.count - a.count);
      const topBleed = bleedCands[0] || null;
      const calmM = byMood.find((m2) => m2.mood === "calm" && m2.avg_pnl_pct !== null) || null;
      const nonCalm = byMood.filter((m2) => m2.mood !== "calm" && m2.avg_pnl_pct !== null);
      const worstMood = nonCalm.length ? nonCalm.reduce((w, c) => (c.avg_pnl_pct < w.avg_pnl_pct ? c : w), nonCalm[0]) : null;

      let coachReport;
      if (!items.length) {
        coachReport = {
          top_bleed_tag: null,
          mood_impact: "暂无足够复盘样本",
          prescription: "每次平仓后花 30 秒记录情绪与标签，满 3 笔即可自动诊断最大失血习惯。",
          summary: "暂无复盘记录，建议从下一笔交易开始标注情绪与买卖理由。",
        };
      } else {
        const bleedTxt = topBleed
          ? `最大失血标签「${topBleed.tag}」（共 ${topBleed.count} 笔，均盈亏 ${topBleed.avg_pnl_pct >= 0 ? "+" : ""}${topBleed.avg_pnl_pct.toFixed(1)}%，胜率 ${topBleed.win_rate_pct}%）`
          : "当前复盘标签暂无显著负期望失血点";
        let moodTxt, presc;
        if (calmM && worstMood && worstMood.avg_pnl_pct < calmM.avg_pnl_pct - 1.5) {
          moodTxt = `冷静状态下均盈亏 ${calmM.avg_pnl_pct >= 0 ? "+" : ""}${calmM.avg_pnl_pct.toFixed(1)}%，而「${worstMood.mood}」情绪下骤降至 ${worstMood.avg_pnl_pct >= 0 ? "+" : ""}${worstMood.avg_pnl_pct.toFixed(1)}%，情绪波动直接侵蚀收益。`;
          presc = topBleed
            ? `出现「${worstMood.mood}」情绪时强制冷静 15 分钟再下单，且对「${topBleed.tag}」类机会仓位减半或直接过滤。`
            : `出现「${worstMood.mood}」情绪时暂停临盘冲动交易，严格按盘前计划执行。`;
        } else if (topBleed) {
          moodTxt = "情绪分布整体平稳，主要损耗来自特定交易模式。";
          presc = `下一步纠偏：对「${topBleed.tag}」标签设置硬性过滤或缩减至 1/3 仓试探，把资金集中到高胜率模式。`;
        } else {
          moodTxt = "当前情绪与执行记录整体健康。";
          presc = "继续保持冷静复盘与按计划止损的纪律，定期回看高胜率标签强化正反馈。";
        }
        coachReport = { top_bleed_tag: topBleed, mood_impact: moodTxt, prescription: presc, summary: `${bleedTxt}。${presc}` };
      }

      // v18.5.0: Auto-link live closed trade_history -> unreviewed_trades, mistake_book, strategy_regime_matrix
      const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
      const normCode = (raw) => {
        const s = String(raw || "").trim().toUpperCase();
        const stripped = /^(?:\d{1,3}|CRYPTO)\./.test(s) ? s.slice(s.indexOf(".") + 1) : s;
        return stripped.replace(/[_-]/g, ".");
      };
      const defaultExecMode = String((apSt && apSt.exec_mode) || "d14a_real_champ").trim() || "d14a_real_champ";
      const thList = Array.isArray(tradeHistory) ? tradeHistory : [];

      const itemByTradeId = new Map();
      const itemByCodeDate = new Map();
      for (const it of items) {
        if (!it || typeof it !== "object") continue;
        const tid = String(it.trade_id || "").trim();
        if (tid) itemByTradeId.set(tid, it);
        const cKey = normCode(it.code);
        const dKey = String(it.trade_date || it.date || it.updated_at || "").slice(0, 10);
        if (cKey && dKey) {
          const cdKey = `${cKey}::${dKey}`;
          if (!itemByCodeDate.has(cdKey)) itemByCodeDate.set(cdKey, it);
        }
      }

      const matchedItemIds = new Set();
      const matchedTradeByItemId = new Map();
      const unreviewedTrades = [];
      const matrixAgg = new Map();

      const addMatrixSample = (strategy, regime, pnlYuan, pnlPct) => {
        const stKey = String(strategy || defaultExecMode).trim() || defaultExecMode;
        const rgKey = String(regime || "UNKNOWN").trim().toUpperCase() || "UNKNOWN";
        const mKey = `${stKey}::${rgKey}`;
        const cell = matrixAgg.get(mKey) || {
          strategy: stKey,
          market_regime: rgKey,
          trades: 0,
          wins: 0,
          losses: 0,
          total_pnl: 0,
          pnl_pct_sum: 0,
          pnl_pct_n: 0,
        };
        cell.trades += 1;
        if (pnlYuan !== null && Number.isFinite(pnlYuan)) cell.total_pnl += pnlYuan;
        if (pnlPct !== null && Number.isFinite(pnlPct)) {
          cell.pnl_pct_sum += pnlPct;
          cell.pnl_pct_n += 1;
        }
        const winFlag = (pnlYuan !== null && pnlYuan !== 0) ? (pnlYuan > 0) : (pnlPct !== null && pnlPct > 0);
        const lossFlag = (pnlYuan !== null && pnlYuan !== 0) ? (pnlYuan < 0) : (pnlPct !== null && pnlPct < 0);
        if (winFlag) cell.wins += 1;
        else if (lossFlag) cell.losses += 1;
        matrixAgg.set(mKey, cell);
      };

      thList.forEach((t, idx) => {
        if (!t || typeof t !== "object") return;
        const tCode = normCode(t.code || t.secid || "");
        const tDate = String(t.date || t.sell_date || t.closed_at || "").slice(0, 10);
        const tId = String(t.trade_id || t.id || `th_${tCode}_${tDate}_${idx}`).trim();
        const ep = Number(t.entry_price || 0);
        const sp = Number(t.sell_price || 0);
        const _pT = parseSecid(String(t.secid || t.code || ""));
        const sh = roundSharesForSecid(t.shares, _pT);
        const fx = fxRateToCny(String(t.currency || currencyOfSecid(t.secid || t.code || "", _pT.region) || "CNY").toUpperCase());
        const entryFxT = toPosNum(t.entry_fx_rate, toPosNum(t.entry_fx, toPosNum(t.fx_rate, fx)));
        const sellFxT = toPosNum(t.sell_fx_rate, toPosNum(t.sell_fx, toPosNum(t.fx_rate, fx)));
        let tPnlYuan = safePnl(t.pnl_yuan !== undefined ? t.pnl_yuan : t.pnl);
        if (tPnlYuan === null && ep > 0 && sp > 0 && sh > 0) {
          tPnlYuan = round2((sp * sellFxT - ep * entryFxT) * sh);
        }
        let tPnlPct = safePnl(t.pnl_pct);
        if (tPnlPct === null && ep > 0 && sp > 0) {
          tPnlPct = round2(((sp / ep) - 1) * 100);
        }

        const matchedItem = itemByTradeId.get(tId) || (tCode && tDate ? itemByCodeDate.get(`${tCode}::${tDate}`) : null) || null;
        const tStrategy = String(t.strategy || t.strategy_mode || t.mode || (matchedItem && matchedItem.strategy) || defaultExecMode).trim() || defaultExecMode;
        const tRegime = String(t.market_regime || t.regime || t.regime_code || (matchedItem && (matchedItem.market_regime || matchedItem.regime)) || "UNKNOWN").trim().toUpperCase() || "UNKNOWN";

        if (matchedItem) {
          const mid = String(matchedItem.trade_id || "").trim();
          if (mid) {
            matchedItemIds.add(mid);
            matchedTradeByItemId.set(mid, { pnl: tPnlYuan, pnl_pct: tPnlPct, strategy: tStrategy, market_regime: tRegime, date: tDate });
          }
        } else {
          unreviewedTrades.push({
            trade_id: tId,
            secid: String(t.secid || "").trim(),
            code: tCode,
            name: String(t.name || tCode).trim(),
            date: tDate,
            shares: sh,
            entry_price: ep,
            sell_price: sp,
            pnl: tPnlYuan !== null ? round2(tPnlYuan) : 0,
            pnl_yuan: tPnlYuan !== null ? round2(tPnlYuan) : 0,
            pnl_pct: tPnlPct !== null ? round2(tPnlPct) : null,
            strategy: tStrategy,
            market_regime: tRegime,
            sector: String(t.sector || "").trim(),
            partial: Boolean(t.partial),
          });
        }

        addMatrixSample(tStrategy, tRegime, tPnlYuan !== null ? tPnlYuan : 0, tPnlPct);
      });

      unreviewedTrades.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.trade_id || "").localeCompare(String(a.trade_id || "")));

      // Include standalone reviewed journal entries (not already counted in trade_history) into strategy_regime_matrix
      for (const it of items) {
        if (!it || typeof it !== "object") continue;
        const tid = String(it.trade_id || "").trim();
        if (tid && matchedItemIds.has(tid)) continue;
        const pnlPct = safePnl(it.pnl_pct);
        const pnlYuan = safePnl(it.pnl_yuan !== undefined ? it.pnl_yuan : it.pnl);
        if (pnlPct === null && pnlYuan === null) continue;
        const strat = String(it.strategy || "manual").trim() || "manual";
        const reg = String(it.market_regime || it.regime || "UNKNOWN").trim().toUpperCase() || "UNKNOWN";
        addMatrixSample(strat, reg, pnlYuan !== null ? pnlYuan : 0, pnlPct);
      }

      // Build mistake_book (aggregate loss count & cumulative PnL by tag)
      const mistakeAgg = new Map();
      for (const it of items) {
        if (!it || typeof it !== "object") continue;
        const tid = String(it.trade_id || "").trim();
        const linked = tid ? matchedTradeByItemId.get(tid) : null;
        const pnlPct = safePnl(it.pnl_pct) !== null ? safePnl(it.pnl_pct) : (linked ? linked.pnl_pct : null);
        const _itPnlYuan = safePnl(it.pnl_yuan !== undefined ? it.pnl_yuan : it.pnl);
        const pnlYuan = _itPnlYuan !== null ? _itPnlYuan : (linked ? linked.pnl : null);
        const isLoss = (pnlPct !== null && pnlPct < 0) || (pnlPct === null && pnlYuan !== null && pnlYuan < 0);
        if (!isLoss) continue;
        for (const tg of (Array.isArray(it.tags) ? it.tags : [])) {
          const mb = mistakeAgg.get(tg) || {
            tag: tg,
            loss_count: 0,
            total_pnl: 0,
            total_pnl_pct: 0,
            pnl_pct_n: 0,
            worst_pnl_pct: null,
            samples: [],
          };
          mb.loss_count += 1;
          if (pnlYuan !== null) mb.total_pnl += pnlYuan;
          if (pnlPct !== null) {
            mb.total_pnl_pct += pnlPct;
            mb.pnl_pct_n += 1;
            if (mb.worst_pnl_pct === null || pnlPct < mb.worst_pnl_pct) mb.worst_pnl_pct = pnlPct;
          }
          if (mb.samples.length < 3) {
            mb.samples.push({
              trade_id: tid,
              code: String(it.code || "").trim(),
              name: String(it.name || "").trim(),
              pnl_pct: pnlPct !== null ? round2(pnlPct) : null,
              pnl: pnlYuan !== null ? round2(pnlYuan) : null,
              note_md: String(it.note_md || "").slice(0, 120),
              updated_at: String(it.updated_at || ""),
            });
          }
          mistakeAgg.set(tg, mb);
        }
      }

      const mistakeBook = Array.from(mistakeAgg.values()).map((mb) => {
        const tagMeta = tagAgg.get(mb.tag);
        const totalTagCount = tagMeta ? tagMeta.count : mb.loss_count;
        return {
          tag: mb.tag,
          loss_count: mb.loss_count,
          total_count: totalTagCount,
          loss_rate_pct: totalTagCount > 0 ? Math.round((mb.loss_count / totalTagCount) * 1000) / 10 : 0,
          total_pnl: round2(mb.total_pnl),
          total_pnl_pct: round2(mb.total_pnl_pct),
          avg_loss_pct: mb.pnl_pct_n > 0 ? round2(mb.total_pnl_pct / mb.pnl_pct_n) : null,
          worst_pnl_pct: mb.worst_pnl_pct !== null ? round2(mb.worst_pnl_pct) : null,
          sample_trades: mb.samples,
        };
      }).sort((a, b) => b.loss_count - a.loss_count || a.total_pnl - b.total_pnl || a.total_pnl_pct - b.total_pnl_pct || a.tag.localeCompare(b.tag));

      const strategyRegimeMatrix = Array.from(matrixAgg.values()).map((cell) => ({
        strategy: cell.strategy,
        market_regime: cell.market_regime,
        trades: cell.trades,
        count: cell.trades,
        wins: cell.wins,
        losses: cell.losses,
        win_rate_pct: cell.trades > 0 ? Math.round((cell.wins / cell.trades) * 1000) / 10 : 0,
        avg_pnl_pct: cell.pnl_pct_n > 0 ? round2(cell.pnl_pct_sum / cell.pnl_pct_n) : 0,
        total_pnl: round2(cell.total_pnl),
        total_pnl_pct: round2(cell.pnl_pct_sum),
      })).sort((a, b) => b.trades - a.trades || b.total_pnl - a.total_pnl || a.strategy.localeCompare(b.strategy) || a.market_regime.localeCompare(b.market_regime));

      return {
        ok: true,
        count: items.length,
        items,
        tag_stats: tagStats,
        by_mood: byMood,
        coach_report: coachReport,
        unreviewed_trades: unreviewedTrades,
        unreviewed_count: unreviewedTrades.length,
        mistake_book: mistakeBook,
        strategy_regime_matrix: strategyRegimeMatrix,
      };
    }
  }

  HaoziLocalBackend.prototype.fetchEastmoneyIntraday = async function (rawSid, signal, opts) {
    const parsed = parseSecid(String(rawSid || ""));
    const secid = parsed.secid;
    if (!secid || !isValidSecid(secid) || parsed.region === "CRYPTO") {
      return { points: [], prev_close: null, trade_date: "", source: null, hadNetErr: false };
    }
    const emCandidates = [];
    if (parsed.region === "US" && parsed.market !== "100" && parsed.market !== "124") {
      const prefMkt = usMarketMap.get(parsed.code.toUpperCase()) || parsed.market;
      const mList = Array.from(new Set([prefMkt, "105", "106", "107"].filter(Boolean)));
      for (const mkt of mList) emCandidates.push(toEastmoneySecid(secid, mkt));
    } else {
      emCandidates.push(toEastmoneySecid(secid));
    }
    let hadNetErr = false;
    for (const emSecid of emCandidates) {
      if (signal && signal.aborted) { const ae = new Error("Aborted"); ae.name = "AbortError"; throw ae; }
      try {
        for (const ndays of [1, 2]) {
          for (const emHost of ["push2his.eastmoney.com", "push2.eastmoney.com"]) {
            if (signal && signal.aborted) { const ae = new Error("Aborted"); ae.name = "AbortError"; throw ae; }
            try {
              const _emIscr = parsed.region === "US" ? 1 : 0;
              const url = `https://${emHost}/api/qt/stock/trends2/get?secid=${encodeURIComponent(emSecid)}&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=${ndays}&iscr=${_emIscr}&iscca=0&ut=fa5fd1943c7b386f172d6893dbfba10b`;
              const text = await this.guard.fetchText(url, {
                sourceId: "eastmoney",
                encoding: "utf-8",
                timeoutMs: 5500,
                retries: 1,
                priority: "realtime",
                signal,
                headers: { Referer: "https://quote.eastmoney.com/" },
              });
              const obj = JSON.parse(text);
              const parsedRes = parseEastmoneyTrends2Payload(obj, Object.assign({ region: parsed.region }, opts || {}));
              if (parsedRes && Array.isArray(parsedRes.points) && parsedRes.points.length) {
                return Object.assign({}, parsedRes, { hadNetErr });
              }
            } catch (hostErr) {
              if (hostErr && hostErr.name === "AbortError") throw hostErr;
              hadNetErr = true;
            }
          }
        }
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
        hadNetErr = true;
      }
    }
    return { points: [], prev_close: null, trade_date: "", source: null, hadNetErr };
  };

  HaoziLocalBackend.prototype._fetchIntradaySeries = async function (rawSid, signal, forceRef) {
    const parsed = parseSecid(String(rawSid || ""));
    const secid = parsed.secid;
    if (!secid || !isValidSecid(secid)) return null;
    const res = await this.handleRequest(`/api/intraday?secid=${encodeURIComponent(secid)}${forceRef ? "&refresh=1" : ""}`, "GET", null, signal);
    return (res && res.data) ? res.data : null;
  };

  const backend = new HaoziLocalBackend();

  // Intercept window.fetch for same-origin /api/* with full Request + AbortSignal support
  if (typeof window !== "undefined") {
    const origFetch = window.fetch ? window.fetch.bind(window) : null;
    window.__origFetch = origFetch;
    window.HaoziBackend = backend;
    // v31.5.0: 启动 2.5 秒后自动执行过期缓存淘汰（14天TTL + 600上限 + 清除旧未复权ETF缓存）与基准自愈预下载
    setTimeout(() => {
      try {
        const wlSet = new Set(Array.isArray(backend.store && backend.store.watchlist) ? backend.store.watchlist.map((w) => String((w && w.secid) || "")) : []);
        HaoziPoolKlineIDB.pruneExpired(wlSet, 14, 600).catch(() => {});
        const curSch = (typeof localStorage !== "undefined") ? localStorage.getItem("hz_cache_schema_ver") : "31.8.1";
        if (curSch !== "31.8.1") {
          try { localStorage.setItem("hz_cache_schema_ver", "31.8.1"); } catch (_) {}
          backend.handleRequest("/api/cache/predownload", "POST", { rescan: false }).catch(() => {});
        }
      } catch (_) {}
    }, 2500);
    window.__haoziFlushPendingWrites = () => {
      try {
        const res = backend.flushPendingWrites();
        return (res && typeof res.then === "function") ? res : Promise.resolve(true);
      } catch (_) {
        return Promise.resolve(false);
      }
    };
    window.__haoziOnBackground = () => { try { backend.pauseBackground(); } catch (_) {} };
    window.__haoziOnForeground = () => { try { backend.resumeForeground(); } catch (_) {} };
    window.__haoziOnMemoryWarning = () => {
      try {
        backend.data._cacheEpoch = (backend.data._cacheEpoch || 1) + 1;
        backend.data.klineCache.clear();
        backend.data.quoteCache.clear();
        if (backend.data._quoteGen) backend.data._quoteGen.clear();
        if (backend.data._klineGen) backend.data._klineGen.clear();
        if (backend._intraCache) backend._intraCache.clear();
        if (backend._fundCache) backend._fundCache.clear();
        if (backend._profileCache) backend._profileCache.clear();
        usMarketMap.clear();
        for (const [k, m] of BUILTIN_US_MARKETS.entries()) usMarketMap.set(k, m);
        const nowM = monoNow();
        for (const [k, v] of backend.guard.cooldowns.entries()) {
          if (!v || v.until <= nowM) backend.guard.cooldowns.delete(k);
        }
        backend.guard.lastReq.clear();
        backend.alertDedupe.clear();
        if (backend._alertDirHistory) backend._alertDirHistory.clear();
        if (backend._sparkLiveCache) backend._sparkLiveCache.clear();
        try { backend.flushPendingWrites(); } catch (_) {}
        backend._fundLkgMap = null;
        backend._fundLkgLoadPromise = null;
        backend._profileLkgMap = null;
        backend._profileLkgLoadPromise = null;
        backend._lastPoolItems = null;
        if (backend._v1020AnalyzeFullSeqMap instanceof Map) backend._v1020AnalyzeFullSeqMap.clear();
        if (typeof _v970OfflineCache !== "undefined" && _v970OfflineCache && _v970OfflineCache._mem) {
          _v970OfflineCache._mem.clear();
        }
        if (typeof _v970QuantWorker !== "undefined" && _v970QuantWorker && _v970QuantWorker._pending && _v970QuantWorker._pending.size === 0 && typeof _v970QuantWorker.dispose === "function") {
          _v970QuantWorker.dispose();
        }
        if (Native && typeof Native.clearMemoryCache === "function") Native.clearMemoryCache();
        if (Quant && typeof Quant.clearIndicatorCache === "function") Quant.clearIndicatorCache();
      } catch (_) {}
    };
    window.addEventListener("online", () => { try { backend.guard.clearSoftCooldowns(); } catch (_) {} });
    if (typeof document !== "undefined" && document.addEventListener) {
      document.addEventListener("visibilitychange", () => {
        try {
          if (document.visibilityState === "hidden") backend.pauseBackground();
          else if (document.visibilityState === "visible") backend.resumeForeground();
        } catch (_) {}
      });
    }

    window.fetch = async function (input, init) {
      const rawUrl = typeof input === "string" ? input : (input && input.url) || "";
      let parsedUrl = null;
      try { parsedUrl = new URL(rawUrl, (window.location && window.location.origin && window.location.origin !== "null") ? window.location.origin : "http://localhost/"); } catch (_) {}

      const isRelApi = typeof rawUrl === "string" && rawUrl.startsWith("/api/");
      const isSameOrigin = isRelApi || (parsedUrl && parsedUrl.origin === window.location.origin);
      if (isSameOrigin && parsedUrl && parsedUrl.pathname.startsWith("/api/")) {
        const method = (init && init.method) || (input && input.method) || "GET";
        const signal = (init && init.signal) || (input && input.signal) || null;
        if (signal && signal.aborted) {
          throw makeAbortError();
        }
        let body = null;
        if (init && init.body !== undefined) {
          const rawBody = init.body;
          if (rawBody != null) {
            if (typeof rawBody === "string") {
              if (rawBody.trim()) {
                try {
                  body = JSON.parse(rawBody);
                } catch (_) {
                  return new Response(JSON.stringify({ ok: false, error: "请求体 JSON 格式无效" }), {
                    status: 400,
                    headers: { "Content-Type": "application/json; charset=utf-8" },
                  });
                }
              }
            } else {
              body = rawBody;
            }
          }
        } else if (typeof Request !== "undefined" && input instanceof Request && method.toUpperCase() !== "GET" && method.toUpperCase() !== "HEAD") {
          const txt = await input.clone().text().catch(() => "");
          if (txt && txt.trim()) {
            try {
              body = JSON.parse(txt);
            } catch (_) {
              return new Response(JSON.stringify({ ok: false, error: "请求体 JSON 格式无效" }), {
                status: 400,
                headers: { "Content-Type": "application/json; charset=utf-8" },
              });
            }
          }
        }
        const relPath = parsedUrl.pathname + parsedUrl.search;

        const runPromise = backend.handleRequest(relPath, method, body, signal);
        const finalPromise = raceWithSignal(runPromise, signal);

        try {
          const payload = await finalPromise;
          const httpStatus = (payload && payload.ok === false && Number.isInteger(payload.status) && payload.status >= 400 && payload.status < 600) ? payload.status : 200;
          return new Response(JSON.stringify(payload ?? null), {
            status: httpStatus,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          return new Response(JSON.stringify({ ok: false, error: err && err.message ? err.message : "本地引擎异常" }), {
            status: 500,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }
      }
      return origFetch(input, init);
    };
  }

  // v20.5.0 P1 Modularization: Worker/OfflineCache/CloudSync/Groups/Shield kit injected from ios_sync_kit.js
  let _syncKitFactory = root.createHaoziSyncKit || (typeof globalThis !== "undefined" ? globalThis.createHaoziSyncKit : null);
  if (!_syncKitFactory && typeof require === "function") {
    try { _syncKitFactory = require("./ios_sync_kit.js").createHaoziSyncKit; } catch (_) {}
  }
  const _syncKit = _syncKitFactory ? _syncKitFactory({
    Quant,
    parseSecid: (...a) => parseSecid(...a),
    fxRateToCny: (...a) => fxRateToCny(...a),
    currencyOfSecid: (...a) => currencyOfSecid(...a),
    VERSION,
    isPlainObject: (...a) => isPlainObject(...a),
    watchlistDedupKey: (...a) => watchlistDedupKey(...a),
    toPosNum: (...a) => toPosNum(...a),
    MarketDataService,
    HaoziLocalBackend,
  }) : {};
  const {
    HaoziQuantWorkerClient,
    HaoziOfflineKlineCache,
    HaoziCloudSnapshotSync,
    HaoziWatchlistGroups,
    _v1100BuildReadiness5D,
    _v1100BuildHoldingsShield,
    _v970QuantWorker = (typeof globalThis !== "undefined" ? globalThis.__v970QuantWorker : null),
    _v970OfflineCache = (typeof globalThis !== "undefined" ? globalThis.__v970OfflineCache : null),
  } = _syncKit;
  if (typeof window !== "undefined") {
    window.HaoziV11Readiness5D = _v1100BuildReadiness5D;
    window.HaoziV11HoldingsShield = _v1100BuildHoldingsShield;
    window.HaoziFxRateToCny = fxRateToCny;
    window.HaoziCurrencyOfSecid = currencyOfSecid;
  }
  if (typeof backend !== "undefined" && backend && typeof backend._loadAutopilotState === "function") {
    backend._loadAutopilotState().catch(() => {});
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { HaoziLocalBackend, HaoziPoolKlineIDB, HaoziQuantWorkerClient, HaoziOfflineKlineCache, HaoziCloudSnapshotSync, HaoziWatchlistGroups, MarketDataService, HostGuard, LocalStore, parseSecid, toEastmoneySecid, inferMeta, toTencentSym, toYahooSym, toStooqSym, isInQuietHours, normalizeQuietHHMM, buildMarketStatus, isUsDst, marketDateStr, localDateStr, cnTimeStr, mergeLiveQuoteIntoBars, alignIntradayWithQuote, alignSparkWithQuote, decimateMinMaxPairs, resolveIntradayContractMeta, parseEastmoneyTrends2Payload, extractLatestValidAvg, currencyOfRegion, currencyOfSecid, fxRateToCny, defaultTradeFeeRate, applyCausalSplitAdjustment, computeApTwrrPct, recordDailyNavSnapshot, resolveHoldingSector, computePortfolioDiagnostics, computeAtrRiskSizing, evaluatePriceAlerts, normalizePriceAlertCondition, PRICE_ALERT_CONDITIONS, parseBrokerCsv, computeSlippageAttribution, FX_TO_CNY, FX_META, refreshLiveFxRates, CN_HOLIDAYS, HK_HOLIDAYS, US_HOLIDAYS, sanitizeSettingsPatch, validateRadarUrl, isValidSecid, watchlistDedupKey, raceWithSignal, sleep, VERSION, BUILTIN_STOCKS, usMarketMap };
  }
})(typeof window !== "undefined" ? window : globalThis);
