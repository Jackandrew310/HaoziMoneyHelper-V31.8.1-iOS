/* Haozi Purify v3.2 — Native K-Line, Intraday & Quote Advice Deep Fusion
 * Wired to Phase 1 (/api/purify/insight Multi-OLS neutralization) &
 * Phase 2 (/api/review/refresh live pulse + watchlist risk radar + iOS LAN sync).
 */
(function () {
  "use strict";
  if (window.__hzPurifyV3Loaded) return;
  window.__hzPurifyV3Loaded = true;

  const IS_IOS = Boolean(
    document.getElementById("iosTopbar") ||
    window.__haoziOpenStockInQuote ||
    /iPhone|iPad|iPod/i.test(navigator.userAgent || "")
  );

  const OVERLAY_KEY = "hzp_v3_kline_overlay";
  const LAN_URL_KEY = "hzp_v3_lan_url";
  const LAN_PULSE_CACHE_KEY = "hzp_v3_lan_pulse_cache";

  let overlayEnabled = localStorage.getItem(OVERLAY_KEY) !== "0";
  let pcLanUrl = (function () {
    try { return String(localStorage.getItem(LAN_URL_KEY) || "").replace(/\/+$/, ""); } catch (_) { return ""; }
  })();

  let pulseData = null;
  let pulseFromLan = false;
  let pulseTab = "limit_up";
  let lastInsight = null;
  let lastAltitudeCtx = null;
  let lastGate = null;
  let lastFitness = null;
  let lastTradability = null;
  let lastPortExposure = null;
  let portExposureLoading = false;
  let lastIntraMetrics = null;
  const insightCache = new Map();
  const serverInsightCache = new Map(); // secid -> { ts, data }
  const inflightServer = new Set();
  const trackedCharts = new WeakMap();

  /* ---------- Utilities ---------- */
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function num(v, dflt) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (dflt == null ? 0 : dflt);
  }

  function fmtPx(v, dec) {
    if (!Number.isFinite(v)) return "--";
    const d = dec != null ? dec : (v < 10 ? 3 : 2);
    return v.toFixed(d);
  }

  function fmtSignedPct(v) {
    if (!Number.isFinite(v)) return "--";
    return (v > 0 ? "+" : "") + v.toFixed(1) + "%";
  }

  function cssVar(name, fallback) {
    try {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (_) {
      return fallback;
    }
  }

  function withAlpha(color, alpha) {
    const c = String(color || "").trim();
    if (!c) return "rgba(157,134,242," + alpha + ")";
    if (c.startsWith("#")) {
      let hex = c.slice(1);
      if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
      if (hex.length === 6) {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        return "rgba(" + r + "," + g + "," + b + "," + alpha + ")";
      }
    }
    const m = c.match(/rgba?\s*\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (m) return "rgba(" + m[1] + "," + m[2] + "," + m[3] + "," + alpha + ")";
    return c;
  }

  function toSecid(codeOrSecid) {
    const raw = String(codeOrSecid || "").trim();
    if (!raw) return "";
    if (/^[01]\.\d{6}$/.test(raw)) return raw;
    const m = raw.match(/(\d{6})/);
    if (!m) return raw;
    const c = m[1];
    const isSh = /^(6|5|11|900|930)/.test(c);
    return (isSh ? "1." : "0.") + c;
  }

  function pureCode(secid) {
    const m = String(secid || "").match(/(\d{6})/);
    return m ? m[1] : String(secid || "").toUpperCase();
  }

  function getActiveSecid() {
    try {
      if (typeof window.__v1000GetSelectedSecid === "function") {
        const s = window.__v1000GetSelectedSecid();
        if (s) return s;
      }
      if (window.__haoziIosRangeCtx && typeof window.__haoziIosRangeCtx.getState === "function") {
        const st = window.__haoziIosRangeCtx.getState();
        if (st && st.secid) return st.secid;
      }
    } catch (_) {}
    if (lastAltitudeCtx && lastAltitudeCtx.meta && lastAltitudeCtx.meta.secid) {
      return lastAltitudeCtx.meta.secid;
    }
    const el = document.getElementById("securityCode");
    return el ? toSecid(el.textContent) : "";
  }

  function getBackendOrigin() {
    if (!IS_IOS) return "";
    return pcLanUrl || "";
  }

  function navigateToStock(secid, name) {
    const sid = toSecid(secid);
    if (!sid) return;
    closePulseDrawer();
    try {
      if (IS_IOS && typeof window.__haoziOpenStockInQuote === "function") {
        window.__haoziOpenStockInQuote(sid);
        return;
      }
      if (window.__hzAppBridge && typeof window.__hzAppBridge.setPage === "function") {
        window.__hzAppBridge.setPage("analysis");
      }
      if (typeof window.__haoziSelectSymbol === "function") {
        window.__haoziSelectSymbol(sid, name || "");
      }
    } catch (_) {}
  }

  /* ---------- AlphaPurify Local CYQ + Server Multi-OLS Fusion Engine ---------- */
  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function winsorizeMAD(values, nSigma) {
    if (!values.length) return [];
    const med = median(values);
    const devs = values.map((v) => Math.abs(v - med));
    const mad = median(devs) * 1.4826 || 1e-6;
    const lo = med - nSigma * mad;
    const hi = med + nSigma * mad;
    return values.map((v) => Math.max(lo, Math.min(hi, v)));
  }

  function buildVerdictAndText(ins, srv, nativeLatest) {
    const closeNow = ins.closeNow;
    const avgCost = ins.avgCost;
    const supPx = ins.support;
    const resPx = ins.resistance;
    const profitPct = ins.profitPct;
    const trappedPct = ins.trappedPct;
    const distCostPct = ins.distCostPct;
    const conc90 = ins.conc90;
    const sum5 = ins.sum5;
    const volRatio = ins.volRatio;

    const hasServer = Boolean(srv && srv.mode === "multi_ols_purified");
    const strengthTag = hasServer ? srv.strength_tag : ins.localStrengthTag;
    const strengthTone = hasServer ? srv.strength_tone : ins.localStrengthTone;
    const pureAlpha20d = hasServer ? num(srv.pure_alpha_20d) : null;
    const benchLabel = hasServer ? String(srv.bench_label || "同风格") : "";
    const attributionSummary = hasServer ? String(srv.attribution_summary || "") : "";

    const nativeCode = String(
      (nativeLatest && nativeLatest.smart_v14 && nativeLatest.smart_v14.state_code) || ""
    ).toUpperCase();

    let actionLabel = "耐心观察";
    let actionTone = "accent";
    let headline = "筹码与走势仍在整理，等待方向明朗再动手";
    let whyText = "";
    let riskText = "";

    const mainIsPositive = nativeCode.includes("BUY") || nativeCode.includes("HOLD") || nativeCode.includes("ADD");
    if (nativeCode.includes("SELL") || nativeCode.includes("EXIT") || (strengthTag === "偏弱防守" && !mainIsPositive)) {
      actionLabel = "谨慎观望";
      actionTone = "down";
      headline = hasServer
        ? "相对大盘走势偏弱，暂以防守为主"
        : "短期走势偏弱，暂以防守为主";
    } else if (strengthTag === "偏弱防守" && mainIsPositive) {
      actionLabel = "筹码提醒";
      actionTone = "warn";
      headline = "主策略仍偏多，但下方筹码承接一般，留意支撑位防守";
      whyText = hasServer
        ? attributionSummary + "；当前获利盘仅 " + profitPct + "%，上方套牢盘（" + trappedPct + "%）压制明显。"
        : "近 20 日净强弱走弱，当前获利盘仅 " + profitPct + "%，上方套牢盘（" + trappedPct + "%）对反弹压制明显。";
      riskText = "若跌破下方支撑 " + fmtPx(supPx) + " 需防范继续探底，等重新站稳主力成本 " + fmtPx(avgCost) + " 上方再看。";
    } else if (strengthTag === "急拉弱质" || ins.isSpikeWeak) {
      actionLabel = "警惕脉冲";
      actionTone = "warn";
      headline = "近5日短线急拉但20日趋势质地偏弱，谨防脉冲回落";
      whyText = (hasServer ? attributionSummary + "；" : "近5日短线拉升较急但20日延续性不足，") +
        "现价距主力成本 " + fmtSignedPct(distCostPct) + "，获利盘 " + profitPct + "%。";
      riskText = "短线脉冲追高胜率偏低，建议等回踩 " + fmtPx(supPx) + " 一带承接稳住再考虑。";
    } else if (strengthTag === "纯跟风") {
      actionLabel = "风口共振";
      actionTone = "accent";
      headline = "涨幅偏靠板块风口带动，顺势可关注但留意风口分歧";
      whyText = hasServer
        ? attributionSummary + "；现价距主力成本 " + fmtSignedPct(distCostPct) + "，获利盘 " + profitPct + "%。"
        : "近期走势跟随板块共振，现价距主力成本 " + fmtSignedPct(distCostPct) + "。";
      riskText = "当前偏随板块联动，板块分歧时易回落，下方留意 " + fmtPx(supPx) + " 支撑位。";
    } else if (distCostPct > 14 && sum5 > 0.08) {
      actionLabel = "警惕追高";
      actionTone = "warn";
      headline = "短线偏离主力成本较远，持股可逢高分批落袋";
      whyText = (hasServer ? attributionSummary + "；" : "走势虽属「" + strengthTag + "」，") +
        "但现价已高出主力平均成本 " + fmtSignedPct(distCostPct) + "，获利盘高达 " + profitPct + "%。";
      riskText = "获利兑现意愿升温，新开仓切忌追高，可等回踩 " + fmtPx(avgCost) + " 附近承接稳住再考虑。";
    } else if (strengthTone === "up" && distCostPct >= -3 && distCostPct <= 7) {
      actionLabel = "重点观察";
      actionTone = "up";
      headline = hasServer
        ? "剥离风口后自身真走强，现价紧贴主力成本区"
        : "剔除跟风杂音后真走强，现价贴近主力成本区";
      whyText = (hasServer ? attributionSummary + "；" : "净走势保持「" + strengthTag + "」，") +
        "筹码结构" + (conc90 < 18 ? "高度集中" : "较为稳健") + "，现价紧贴主力成本 " + fmtPx(avgCost) + " 附近。";
      riskText = trappedPct >= 35
        ? "上方仍有 " + trappedPct + "% 套牢盘，冲向 " + fmtPx(resPx) + " 压力区时留意抛压消化。"
        : "若放量跌破下方支撑 " + fmtPx(supPx) + " 则转入防守，不扛单。";
    } else if (strengthTone === "up") {
      actionLabel = "顺势持有";
      actionTone = "up";
      headline = "独立趋势保持良性推进，依托成本支撑顺势跟踪";
      whyText = (hasServer ? attributionSummary + "；" : "去噪后仍属「" + strengthTag + "」，") +
        "获利盘 " + profitPct + "%，量能" + (volRatio >= 1.15 ? "温和放大配合良好" : "保持平稳") + "。";
      riskText = "上行关注 " + fmtPx(resPx) + " 一带阻力反应，下方以 " + fmtPx(supPx) + " 作为强弱防守线。";
    } else {
      actionLabel = "耐心观察";
      actionTone = "accent";
      headline = "当前处于震荡换手阶段，盯紧支撑与压力的突破方向";
      whyText = (hasServer ? attributionSummary + "；" : "近 20 日净强弱中性，") +
        "获利盘 " + profitPct + "%，主力平均成本在 " + fmtPx(avgCost) + " 附近。";
      riskText = "方向未明前少做频繁进出，站稳 " + fmtPx(resPx) + " 或回踩 " + fmtPx(supPx) + " 企稳更有把握。";
    }

    // Cross-check official announcements (prioritizing high-risk alerts!)
    let highRiskAnn = false;
    if (ins.matchedAnn && ins.matchedAnn.title) {
      const tag = ins.matchedAnn.risk_tag ? ("【" + ins.matchedAnn.risk_tag + "】") : "近期有官方公告：";
      if (ins.matchedAnn.risk_level === "high") highRiskAnn = true;
      riskText = tag + "「" + String(ins.matchedAnn.title).slice(0, 28) + "」；" + riskText;
    } else if (ins.isHot) {
      riskText = "今日位列市场人气前十，短线博弈加剧，注意节奏；" + riskText;
    }

    ins.strengthTag = strengthTag;
    ins.strengthTone = strengthTone;
    ins.pureAlpha20d = pureAlpha20d;
    ins.benchLabel = benchLabel;
    ins.isServerPurified = hasServer;
    if (hasServer && srv && srv.is_spike_weak) ins.isSpikeWeak = true;
    ins.actionLabel = actionLabel;
    ins.actionTone = actionTone;
    ins.headline = headline;
    ins.whyText = whyText;
    ins.riskText = riskText;
    ins.highRiskAnn = highRiskAnn;
    return ins;
  }

  function computePurifiedInsight(bars, secid, name, nativeLatest) {
    if (!Array.isArray(bars) || bars.length < 12) return null;
    const slice = bars.slice(-120);
    const n = slice.length;
    const last = slice[n - 1];
    const closeNow = num(last.close);
    if (!(closeNow > 0)) return null;

    const rawRets = [];
    for (let i = 1; i < n; i++) {
      const prev = num(slice[i - 1].close);
      const cur = num(slice[i].close);
      if (prev > 0 && cur > 0) rawRets.push((cur - prev) / prev);
    }
    const cleanRets = winsorizeMAD(rawRets, 3.0);
    const r20 = cleanRets.slice(-20);
    const r5 = cleanRets.slice(-5);
    const sum20 = r20.reduce((a, b) => a + b, 0);
    const sum5 = r5.reduce((a, b) => a + b, 0);
    const mean20 = r20.length ? sum20 / r20.length : 0;
    const vol20 = Math.sqrt(
      r20.reduce((a, b) => a + (b - mean20) * (b - mean20), 0) / Math.max(1, r20.length)
    ) || 0.01;
    const purifiedSharpe20 = (mean20 / vol20) * Math.sqrt(20);

    const vols = slice.map((b) => Math.max(0, num(b.volume)));
    const avgVol20 = vols.slice(-20).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(20, n));
    const avgVol5 = vols.slice(-5).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(5, n));
    const volRatio = avgVol20 > 0 ? avgVol5 / avgVol20 : 1.0;

    let loP = Infinity;
    let hiP = -Infinity;
    for (let i = 0; i < n; i++) {
      const lo = num(slice[i].low, num(slice[i].close));
      const hi = num(slice[i].high, num(slice[i].close));
      if (lo > 0 && lo < loP) loP = lo;
      if (hi > hiP) hiP = hi;
    }
    if (!(hiP > loP)) { loP = closeNow * 0.92; hiP = closeNow * 1.08; }
    const BINS = 48;
    const step = (hiP - loP) / BINS;
    const weights = new Float64Array(BINS);
    const avgVolAll = vols.reduce((a, b) => a + b, 0) / Math.max(1, n) || 1;

    for (let i = 0; i < n; i++) {
      const b = slice[i];
      const o = num(b.open, num(b.close));
      const c = num(b.close);
      const h = Math.max(o, c, num(b.high, c));
      const l = Math.min(o, c, num(b.low, c));
      const typical = (o + c + h + l) / 4;
      const relVol = avgVolAll > 0 ? (vols[i] / avgVolAll) : 1;
      const decay = Math.max(0.012, Math.min(0.18, 0.032 * relVol));
      for (let k = 0; k < BINS; k++) weights[k] *= (1 - decay);

      let bStart = Math.max(0, Math.floor((l - loP) / step));
      let bEnd = Math.min(BINS - 1, Math.floor((h - loP) / step));
      if (bEnd < bStart) bEnd = bStart;
      let triSum = 0;
      const tri = [];
      for (let k = bStart; k <= bEnd; k++) {
        const px = loP + (k + 0.5) * step;
        const dist = Math.abs(px - typical);
        const halfSpan = Math.max(step, (h - l) * 0.55);
        const w = Math.max(0.15, 1 - dist / halfSpan);
        tri.push(w);
        triSum += w;
      }
      for (let k = bStart; k <= bEnd; k++) {
        weights[k] += decay * (tri[k - bStart] / (triSum || 1));
      }
    }

    let totalW = 0, avgCost = 0, profitW = 0, maxW = 0, peakIdx = 0;
    for (let k = 0; k < BINS; k++) {
      totalW += weights[k];
      if (weights[k] > maxW) { maxW = weights[k]; peakIdx = k; }
    }
    if (totalW <= 0) totalW = 1;

    const cyqBins = [];
    for (let k = 0; k < BINS; k++) {
      const px = loP + (k + 0.5) * step;
      const norm = weights[k] / totalW;
      avgCost += px * norm;
      if (px <= closeNow) profitW += norm;
      cyqBins.push({ price: px, weight: norm, ratio: maxW > 0 ? weights[k] / maxW : 0, profit: px <= closeNow, isPeak: k === peakIdx });
    }

    let cum = 0, p05 = loP, p95 = hiP;
    for (let k = 0; k < BINS; k++) {
      cum += cyqBins[k].weight;
      if (cum >= 0.05 && p05 === loP) p05 = cyqBins[k].price;
      if (cum >= 0.95) { p95 = cyqBins[k].price; break; }
    }
    const conc90 = avgCost > 0 ? ((p95 - p05) / avgCost) * 100 : 25;

    let supPx = 0, supW = 0, resPx = 0, resW = 0;
    for (let k = 0; k < BINS; k++) {
      const b = cyqBins[k];
      if (b.price <= closeNow * 0.992 && b.weight > supW) { supW = b.weight; supPx = b.price; }
      if (b.price >= closeNow * 1.012 && b.weight > resW) { resW = b.weight; resPx = b.price; }
    }
    const recent20 = slice.slice(-20);
    const low20 = Math.min(...recent20.map((b) => num(b.low, closeNow)));
    const high20 = Math.max(...recent20.map((b) => num(b.high, closeNow)));
    if (!(supPx > 0)) supPx = Math.min(avgCost, low20);
    if (!(resPx > 0)) resPx = Math.max(high20, closeNow * 1.06);

    // Unify CYQ profit ratio & avgCost with HaoziAStockIntel (120-bin turnover CYQ) so Altitude Gauge & V26 Drawer match 1:1
    let unifiedAvgCost = avgCost;
    let unifiedProfitPct = Math.round(profitW * 100);
    let unifiedConc90 = conc90;
    try {
      if (window.HaoziAStockIntel && typeof window.HaoziAStockIntel.computeCyqDistribution === "function") {
        const intelCyq = window.HaoziAStockIntel.computeCyqDistribution(bars, 120, 150);
        if (intelCyq && intelCyq.ok && Number.isFinite(Number(intelCyq.avg_cost)) && Number(intelCyq.avg_cost) > 0) {
          unifiedAvgCost = Number(intelCyq.avg_cost);
          unifiedProfitPct = Math.round(Number(intelCyq.profit_ratio_pct || 0));
          unifiedConc90 = Number(intelCyq.conc_90_pct || conc90);
        }
      }
    } catch (_) {}
    avgCost = unifiedAvgCost;
    const profitPct = unifiedProfitPct;
    const trappedPct = Math.max(0, 100 - profitPct);
    const distCostPct = avgCost > 0 ? ((closeNow - avgCost) / avgCost) * 100 : 0;
    const distResPct = closeNow > 0 ? ((resPx - closeNow) / closeNow) * 100 : 0;
    const distSupPct = closeNow > 0 ? ((supPx - closeNow) / closeNow) * 100 : 0;

    const code6 = pureCode(secid);
    let matchedAnn = null, isHot = false, isLimitUp = false;
    if (pulseData && pulseData.market_sentiment) {
      const ms = pulseData.market_sentiment;
      const anns = ms.official_announcements || [];
      matchedAnn = anns.find((a) => pureCode(a.symbol || a.code) === code6) || null;
      isHot = (ms.hot_stocks || []).some((h) => pureCode(h.symbol || h.code) === code6);
      isLimitUp = (ms.limit_up_pool || []).some((l) => pureCode(l.symbol || l.code) === code6);
    }

    const isLocalSpikeWeak = Boolean(
      sum5 > 0.03 && purifiedSharpe20 < 0.2 &&
      !(purifiedSharpe20 >= 0.25 && sum20 > 0) &&
      !(purifiedSharpe20 <= -0.65 || sum20 < -0.06)
    );
    let localStrengthTag = "震荡蓄势", localStrengthTone = "accent";
    if (purifiedSharpe20 >= 0.85 && sum20 > 0.04) { localStrengthTag = "真走强"; localStrengthTone = "up"; }
    else if (purifiedSharpe20 >= 0.25 && sum20 > 0) { localStrengthTag = "温和偏强"; localStrengthTone = "up"; }
    else if (purifiedSharpe20 <= -0.65 || sum20 < -0.06) { localStrengthTag = "偏弱防守"; localStrengthTone = "down"; }
    else if (isLocalSpikeWeak) { localStrengthTag = "急拉弱质"; localStrengthTone = "warn"; }

    // Local 10-day Chaikin Money Flow (cmf10) for iOS standalone offline v3_b guard
    let cmf10 = 0;
    try {
      const recent10 = slice.slice(-10);
      let mfvSum = 0, volSum10 = 0;
      for (let i = 0; i < recent10.length; i++) {
        const b = recent10[i] || {};
        const hi = num(b.high, 0), lo = num(b.low, 0), cl = num(b.close, 0), vo = Math.max(0, num(b.volume, 0));
        if (hi > lo && vo > 0) {
          mfvSum += (((cl - lo) - (hi - cl)) / (hi - lo)) * vo;
          volSum10 += vo;
        }
      }
      if (volSum10 > 0) cmf10 = Math.round((mfvSum / volSum10) * 10000) / 10000;
    } catch (_) {}

    const sidNorm = toSecid(secid);
    const ins = {
      secid: sidNorm,
      name: name || "",
      closeNow, avgCost, support: supPx, resistance: resPx,
      profitPct, trappedPct, conc90: unifiedConc90, distCostPct, distResPct, distSupPct,
      sum5, volRatio, cmf10, localStrengthTag, localStrengthTone,
      isSpikeWeak: isLocalSpikeWeak,
      isHot, isLimitUp, matchedAnn, cyqBins,
    };

    const cachedSrv = serverInsightCache.get(sidNorm);
    const srvData = (cachedSrv && Date.now() - cachedSrv.ts < 90000) ? cachedSrv.data : null;
    buildVerdictAndText(ins, srvData, nativeLatest);

    // Trigger non-blocking backend Multi-OLS enrichment if not cached
    if (sidNorm && !srvData) {
      fetchServerPurifyInsight(sidNorm, nativeLatest);
    }
    return ins;
  }

  function fetchServerPurifyInsight(secid, nativeLatest) {
    const sid = toSecid(secid);
    if (!sid || inflightServer.has(sid)) return;
    const origin = getBackendOrigin();
    if (IS_IOS && !origin) return; // Offline on iOS without LAN PC
    inflightServer.add(sid);
    const url = origin + "/api/purify/insight?secid=" + encodeURIComponent(sid);
    fetch(url, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((srv) => {
        if (!srv || !srv.ok) return;
        serverInsightCache.set(sid, { ts: Date.now(), data: srv });
        const cur = insightCache.get(sid);
        if (cur && srv.mode === "multi_ols_purified") {
          buildVerdictAndText(cur, srv, nativeLatest || (lastAltitudeCtx && lastAltitudeCtx.latest));
          if (lastInsight && lastInsight.secid === sid) {
            lastInsight = cur;
            renderKlineReadoutPill(cur);
            renderQuoteAdviceUI(cur);
            if (lastIntraMetrics && lastIntraMetrics.secid === sid) {
              const d = computeIntradayDiagnosis(lastIntraMetrics, cur);
              renderIntradayDiagUI(d.text, d.tone);
            }
          }
        }
      })
      .catch(() => {})
      .finally(() => { inflightServer.delete(sid); });
  }

  /* ---------- 1. Native K-Line Option Enhancement ---------- */
  function extractBarsFromKlineOption(option) {
    if (!option || !Array.isArray(option.series)) return null;
    const kSeries = option.series.find((s) => s && s.type === "candlestick" && Array.isArray(s.data));
    if (!kSeries || kSeries.data.length < 12) return null;
    const vSeries = option.series.find(
      (s) => s && s.type === "bar" && Array.isArray(s.data) && s.data.length === kSeries.data.length
    );
    const bars = [];
    for (let i = 0; i < kSeries.data.length; i++) {
      const raw = kSeries.data[i];
      const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.value) ? raw.value : null);
      if (!arr || arr.length < 4) continue;
      let vol = 0;
      if (vSeries) {
        const vr = vSeries.data[i];
        vol = typeof vr === "number" ? vr : (vr && vr.value != null ? Number(vr.value) : 0);
      }
      bars.push({ open: num(arr[0]), close: num(arr[1]), low: num(arr[2]), high: num(arr[3]), volume: Math.max(0, num(vol)) });
    }
    return bars;
  }

  function enhanceKlineOption(option, chart) {
    const bars = extractBarsFromKlineOption(option);
    if (!bars) return option;

    const secid = getActiveSecid();
    const nameEl = document.getElementById("securityName");
    const stockName = (lastAltitudeCtx && lastAltitudeCtx.meta && lastAltitudeCtx.meta.name) ||
      (nameEl ? nameEl.textContent.trim() : "");
    const nativeLatest = lastAltitudeCtx && lastAltitudeCtx.latest ? lastAltitudeCtx.latest : null;

    const insight = computePurifiedInsight(bars, secid, stockName, nativeLatest);
    if (!insight) return option;

    lastInsight = insight;
    if (insight.secid) insightCache.set(insight.secid, insight);

    option.series = option.series.filter(
      (s) => !(s && (s.id === "hzp_cyq_profile" || s.id === "hzp_cost_lines"))
    );

    const colUpLive = cssVar("--hz-trade-up", cssVar("--up", "#F24957"));
    const colDownLive = cssVar("--hz-trade-down", cssVar("--down", "#1EC98B"));
    const bgHexLive = cssVar("--hz-bg", cssVar("--lb", cssVar("--bg", "#090A0C")));
    const isLightLive = /^#?[fFeEdDcC]/.test(String(bgHexLive || "").trim()) ||
      (typeof document !== "undefined" && document.documentElement &&
       /light|paper|day|ivory|snow/i.test(String(document.documentElement.getAttribute("data-theme") || document.documentElement.getAttribute("data-skin") || "")));

    // v31.0: Harmonize K-line candles, MA curves & subtle hairline grid with 4-skill curated OKLCH palette
    if (Array.isArray(option.series)) {
      const maPalette = isLightLive
        ? { MA5: "#18181B", MA10: "#B45309", MA20: "#6D28D9", MA60: "#0369A1" }
        : { MA5: "#E8EAEF", MA10: "#E5A93B", MA20: "#9B8AFB", MA60: "#5BA4E6" };
      for (let si = 0; si < option.series.length; si++) {
        const s = option.series[si];
        if (!s || typeof s !== "object") continue;
        if (s.type === "candlestick") {
          s.itemStyle = Object.assign({}, s.itemStyle || {}, {
            color: colUpLive,
            color0: colDownLive,
            borderColor: colUpLive,
            borderColor0: colDownLive,
          });
        } else if (s.type === "line" && maPalette[s.name]) {
          s.lineStyle = Object.assign({}, s.lineStyle || {}, { color: maPalette[s.name] });
        }
      }
    }
    if (option.yAxis) {
      const yArr0 = Array.isArray(option.yAxis) ? option.yAxis : [option.yAxis];
      if (yArr0[0] && typeof yArr0[0] === "object") {
        yArr0[0].splitLine = Object.assign({}, yArr0[0].splitLine || {}, {
          lineStyle: Object.assign({}, (yArr0[0].splitLine && yArr0[0].splitLine.lineStyle) || {}, {
            color: isLightLive ? "rgba(15,23,42,0.06)" : "rgba(255,255,255,0.055)",
            type: [3, 4],
            width: 1,
          }),
        });
      }
    }

    // v31.3.0 UX: Non-intrusive, K-line-first CYQ layout:
    // - Desktop (Win): Sleek 64px right lane (down from 88px) keeping K-line candles wide & crisp.
    // - Mobile (iOS): 0px K-line squeeze AND 0px Y-axis occlusion — translucent watermark profile flush to right border.
    const cyqLaneW = IS_IOS ? 0 : 64;
    const cyqLaneGap = IS_IOS ? 0 : 6;
    const cyqReserve = IS_IOS ? 0 : (cyqLaneW + cyqLaneGap);
    const grids = Array.isArray(option.grid) ? option.grid : (option.grid ? [option.grid] : []);
    const yAxes = Array.isArray(option.yAxis) ? option.yAxis : (option.yAxis ? [option.yAxis] : []);
    let iosRightGutter = 54;
    for (let gi = 0; gi < grids.length; gi++) {
      const g = grids[gi];
      if (!g || typeof g !== "object") continue;
      const _curGridW = (chart && typeof chart.getWidth === "function") ? Number(chart.getWidth()) : 0;
      if (typeof g._hzBaseRight !== "number" || (g._hzBaseGridW && _curGridW && Math.abs(_curGridW - g._hzBaseGridW) > 12)) {
        const _rawR = String(g.right ?? "").trim();
        let parsedR = NaN;
        if (typeof g.right === "number") parsedR = g.right;
        else if (_rawR.endsWith("%") && _curGridW > 0) parsedR = Math.round((parseFloat(_rawR) / 100) * _curGridW);
        else parsedR = parseFloat(_rawR);
        g._hzBaseRight = (Number.isFinite(parsedR) && parsedR >= 24) ? parsedR : (IS_IOS ? 54 : 64);
        g._hzBaseGridW = _curGridW;
      }
      if (gi === 0) iosRightGutter = g._hzBaseRight;
      g.right = overlayEnabled ? (g._hzBaseRight + cyqReserve) : g._hzBaseRight;
    }
    for (let yi = 0; yi < yAxes.length; yi++) {
      const ax = yAxes[yi];
      if (!ax || typeof ax !== "object") continue;
      if (ax.position === "right") {
        if (typeof ax._hzBaseOffset !== "number") {
          ax._hzBaseOffset = Number.isFinite(Number(ax.offset)) ? Number(ax.offset) : 0;
        }
        ax.offset = overlayEnabled ? (ax._hzBaseOffset + cyqReserve) : ax._hzBaseOffset;
      }
    }

    if (overlayEnabled) {
      const colUp = colUpLive;
      const colTrapped = isLightLive ? "#2563A6" : "#5BA4E6";
      const colPeak = isLightLive ? "#B45309" : "#E5A93B";
      const colText = cssVar("--hz-fg", cssVar("--fg", cssVar("--text", "#F4F4F6")));
      const isLightSkin = isLightLive;
      const dec = insight.closeNow < 10 ? 3 : 2;
      const bins = insight.cyqBins || [];

      // Dedicated zero-overlap right CYQ lane drawn strictly outside [cs.x, cs.x + cs.width]
      option.series.push({
        id: "hzp_cyq_profile",
        name: "筹码轮廓",
        type: "custom",
        silent: true,
        xAxisIndex: 0,
        yAxisIndex: 0,
        z: IS_IOS ? 1 : 10,
        clip: false,
        encode: { x: 0, y: 1 },
        data: bars.map(function (b, idx) { return [idx, b.close]; }),
        renderItem: function (params, api) {
          if (params.dataIndexInside !== 0) return null;
          const cs = params.coordSys;
          if (!cs || !cs.width || !cs.height) return null;
          // iOS: anchor flush to right inner edge of K-line plot (never covers Y-axis numbers, 0px squeeze!)
          const laneRightX = IS_IOS ? (cs.x + cs.width - 1) : (cs.x + cs.width + cyqLaneGap + cyqLaneW);
          const laneLeftX = IS_IOS ? (cs.x + cs.width) : (cs.x + cs.width + cyqLaneGap);
          const maxBarW = IS_IOS
            ? Math.max(26, Math.min(68, Math.round(cs.width * 0.22)))
            : Math.max(34, cyqLaneW - 6);
          const xRef = Number.isFinite(params.dataIndex) ? params.dataIndex : 0;
          const children = [];

          // 1. Desktop-only whisper-subtle 1px hairline divider between K-line and CYQ lane
          if (!IS_IOS) {
            children.push({
              type: "line",
              shape: { x1: laneLeftX, y1: cs.y + 2, x2: laneLeftX, y2: cs.y + cs.height - 2 },
              style: {
                stroke: isLightSkin ? "rgba(20,20,22,0.065)" : "rgba(255,255,255,0.05)",
                lineWidth: 1,
              },
            });
          }

          // 2. Collect visible bin geometry inside vertical bounds [cs.y + 22, cs.y + cs.height - 4]
          const profitPts = [];
          const trapPts = [];
          const visibleBins = [];
          for (let i = 0; i < bins.length; i++) {
            const b = bins[i];
            if (!b || b.ratio < 0.02) continue;
            const pt = api.coord([xRef, b.price]);
            if (!pt || !Number.isFinite(pt[1])) continue;
            const y = pt[1];
            if (y < cs.y + (IS_IOS ? 6 : 18) || y > cs.y + cs.height - 4) continue;
            const w = Math.max(3, b.ratio * maxBarW);
            visibleBins.push({ b: b, y: y, w: w });
            if (b.profit) profitPts.push([laneRightX - w, y]);
            else trapPts.push([laneRightX - w, y]);
          }

          // Smooth mountain envelope (获利红 / 套牢冷蓝)
          if (profitPts.length >= 2) {
            const polyP = [[laneRightX, profitPts[0][1]]].concat(profitPts, [[laneRightX, profitPts[profitPts.length - 1][1]]]);
            children.push({
              type: "polygon",
              shape: { points: polyP },
              style: { fill: IS_IOS ? withAlpha(colUp, isLightSkin ? 0.055 : 0.065) : ((window.HaoziChroma && typeof window.HaoziChroma.getCyqEnvelopeColor === "function") ? window.HaoziChroma.getCyqEnvelopeColor(true, isLightSkin) : withAlpha(colUp, isLightSkin ? 0.10 : 0.11)) },
            });
          }
          if (trapPts.length >= 2) {
            const polyT = [[laneRightX, trapPts[0][1]]].concat(trapPts, [[laneRightX, trapPts[trapPts.length - 1][1]]]);
            children.push({
              type: "polygon",
              shape: { points: polyT },
              style: { fill: IS_IOS ? withAlpha(colTrapped, isLightSkin ? 0.05 : 0.06) : ((window.HaoziChroma && typeof window.HaoziChroma.getCyqEnvelopeColor === "function") ? window.HaoziChroma.getCyqEnvelopeColor(false, isLightSkin) : withAlpha(colTrapped, isLightSkin ? 0.09 : 0.10)) },
            });
          }

          // Crisp horizontal CYQ bars anchored flush to laneRightX (100% separated from K-line candles)
          const stepH = visibleBins.length > 1
            ? Math.max(2.0, Math.min(4.0, (cs.height / Math.max(28, bins.length)) * 0.70))
            : 2.8;
          for (let i = 0; i < visibleBins.length; i++) {
            const vb = visibleBins[i];
            const b = vb.b;
            const barH = b.isPeak ? (stepH + 1.2) : stepH;
            // v31.3.0 UX: Translucent watermark-grade bars so candles remain dominant
            const fill = IS_IOS
              ? (b.isPeak
                  ? withAlpha(colPeak, 0.42)
                  : (b.profit
                      ? withAlpha(colUp, Math.min(0.28, 0.10 + b.ratio * 0.18))
                      : withAlpha(colTrapped, Math.min(0.26, 0.09 + b.ratio * 0.17))))
              : (b.isPeak
                  ? withAlpha(colPeak, 0.78)
                  : (b.profit
                      ? withAlpha(colUp, Math.min(0.56, 0.20 + b.ratio * 0.32))
                      : withAlpha(colTrapped, Math.min(0.50, 0.18 + b.ratio * 0.28))));
            children.push({
              type: "rect",
              shape: { x: laneRightX - vb.w, y: vb.y - barH / 2, width: vb.w, height: barH, r: [1.5, 0, 0, 1.5] },
              style: { fill: fill },
            });
          }

          // 3. Whisper-thin 主力成本 hairline + right Y-axis docked price tag (ZERO occlusion over CYQ bars or candles)
          const uiFont = "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif";
          if (insight.avgCost > 0) {
            const cpt = api.coord([xRef, insight.avgCost]);
            if (cpt && Number.isFinite(cpt[1]) && cpt[1] >= cs.y + 14 && cpt[1] <= cs.y + cs.height - 10) {
              const cy = cpt[1];
              // Subtle hairline across K-line plot
              children.push({
                type: "line",
                shape: { x1: cs.x, y1: cy, x2: laneLeftX, y2: cy },
                style: { stroke: withAlpha(colPeak, isLightSkin ? 0.30 : 0.24), lineWidth: 1, lineDash: [4, 4] },
              });
              // Crisp gold guide across CYQ lane to right edge
              children.push({
                type: "line",
                shape: { x1: laneLeftX, y1: cy, x2: IS_IOS ? laneRightX : (laneRightX + 4), y2: cy },
                style: { stroke: withAlpha(colPeak, 0.88), lineWidth: 1.25, lineDash: [3, 2] },
              });
              // TradingView-style price marker docked flush on right Y-axis
              const axisTxt = fmtPx(insight.avgCost, dec);
              const axisW = Math.max(IS_IOS ? 40 : 44, axisTxt.length * (IS_IOS ? 5.8 : 6.4) + 8);
              const axisH = IS_IOS ? 15 : 16;
              const axisX = IS_IOS ? (cs.x + cs.width + 2) : (laneRightX + 4);
              const axisY = Math.max(cs.y + 2, Math.min(cs.y + cs.height - axisH - 2, cy - axisH / 2));
              children.push({
                type: "rect",
                shape: { x: axisX, y: axisY, width: axisW, height: axisH, r: 3 },
                style: {
                  fill: isLightSkin ? "#B45309" : "#E0AA52",
                },
              });
              children.push({
                type: "text",
                style: {
                  x: axisX + axisW / 2,
                  y: axisY + axisH / 2 + 0.5,
                  text: axisTxt,
                  fill: isLightSkin ? "#FFFFFF" : "#090A0C",
                  font: (IS_IOS ? "700 10.5px " : "700 11px ") + uiFont,
                  textAlign: "center",
                  textVerticalAlign: "middle",
                },
              });
            } else if (cpt && Number.isFinite(cpt[1])) {
              const isAbove = cpt[1] < cs.y + 14;
              const edgeTxt = (isAbove ? "▲成本 " : "▼成本 ") + fmtPx(insight.avgCost, dec);
              const edgeW = Math.max(58, edgeTxt.length * 6.4 + 10);
              const edgeH = 16;
              const edgeX = Math.max(cs.x + 4, laneLeftX - edgeW - 6);
              const edgeY = isAbove ? (cs.y + 4) : (cs.y + cs.height - edgeH - 4);
              children.push({
                type: "rect",
                shape: { x: edgeX, y: edgeY, width: edgeW, height: edgeH, r: 3 },
                style: { fill: withAlpha(isLightSkin ? "#B45309" : "#E0AA52", 0.90) },
              });
              children.push({
                type: "text",
                style: {
                  x: edgeX + edgeW / 2,
                  y: edgeY + edgeH / 2 + 0.5,
                  text: edgeTxt,
                  fill: isLightSkin ? "#FFFFFF" : "#090A0C",
                  font: "700 10.5px " + uiFont,
                  textAlign: "center",
                  textVerticalAlign: "middle",
                },
              });
            }
          }

          // 4. Desktop-only 1-line compact CYQ header (iOS omits redundant 2-line stack since top bar & right axis already show them)
          if (!IS_IOS) {
            children.push({
              type: "text",
              style: {
                x: laneRightX - 2,
                y: cs.y + 9,
                text: "获利 " + insight.profitPct + "%",
                fill: isLightSkin ? "#52525B" : withAlpha(colText, 0.68),
                font: "500 10.5px " + uiFont,
                textAlign: "right",
                textVerticalAlign: "middle",
              },
            });
          }

          return { type: "group", children: children };
        },
      });
    }

    // v26p23: Prevent bottom X-axis date overlap on compact iOS viewports
    if (IS_IOS && option.xAxis) {
      const xAxes = Array.isArray(option.xAxis) ? option.xAxis : [option.xAxis];
      xAxes.forEach(function (ax) {
        if (!ax || typeof ax !== "object") return;
        ax.axisLabel = Object.assign({}, ax.axisLabel || {}, {
          hideOverlap: true,
          margin: 6,
          showMaxLabel: false,
        });
      });
    }

    requestAnimationFrame(function () {
      ensureKlineToggleBtn();
      renderKlineReadoutPill(insight);
      renderQuoteAdviceUI(insight);
    });

    return option;
  }

  /* ---------- 2. Native Intraday Chart Enhancement (True-Alpha vs Pure-Follower Aware) ---------- */
  function isIntradayOption(domId, option) {
    if (!option || !Array.isArray(option.series)) return false;
    if (option.series.some((s) => s && s.type === "candlestick")) return false;
    if (domId === "v94IntradayChart" || domId === "intradayChart") return true;
    return option.series.some((s) => s && (s.name === "分时" || s.name === "均价" || s.name === "价格"));
  }

  function computeIntradayDiagnosis(metrics, ins) {
    const diffAvgPct = metrics.diffAvgPct;
    const latestP = metrics.latestP;
    const dec = latestP < 10 ? 3 : 2;
    const isFollower = Boolean(ins && ins.strengthTag === "纯跟风");
    const isTrueStrong = Boolean(ins && ins.strengthTag === "真走强");
    const nearRes = ins && ins.resistance > 0 && Math.abs(latestP - ins.resistance) / ins.resistance < 0.015;
    const nearSup = ins && ins.support > 0 && Math.abs(latestP - ins.support) / ins.support < 0.015;
    const nearCost = ins && ins.avgCost > 0 && Math.abs(latestP - ins.avgCost) / ins.avgCost < 0.015;

    if (isFollower && diffAvgPct >= 1.5) {
      return {
        text: "纯跟风急拉偏离均线（+" + diffAvgPct.toFixed(1) + "%）· 谨防板块回落带崩，勿追高",
        tone: "warn",
      };
    }
    if (diffAvgPct >= 2.2 && nearRes) {
      return { text: "急拉偏离均线 · 临近压力位 " + fmtPx(ins.resistance, dec) + "，勿盲目追高", tone: "warn" };
    }
    if (diffAvgPct >= 1.8) {
      return { text: "急拉远离均价线（+" + diffAvgPct.toFixed(1) + "%）· 注意分时回踩节奏", tone: "warn" };
    }
    if (diffAvgPct >= 0.25) {
      return {
        text: isTrueStrong ? "真强股站稳均价线 · 盘中承接稳健" : "站稳均价线上方 · 盘中承接稳健",
        tone: "up",
      };
    }
    if (diffAvgPct <= -0.25 && nearCost) {
      return {
        text: "回踩主力成本支撑附近（" + fmtPx(ins.avgCost, dec) + "）· 观察放量承接",
        tone: "up",
      };
    }
    if (diffAvgPct <= -1.2) {
      return nearSup
        ? { text: "下探至参考支撑 " + fmtPx(ins.support, dec) + " 附近 · 观察承接力度", tone: "warn" }
        : { text: "运行在均价下方 · 反抽偏弱，耐心等企稳", tone: "down" };
    }
    if (diffAvgPct < -0.25) {
      return { text: "略低于均价线 · 弱势震荡消化", tone: "down" };
    }
    if (nearSup) {
      return { text: "回踩参考支撑位附近 · 留意放量企稳信号", tone: "up" };
    }
    return { text: "盘中围绕均价平稳换手", tone: "neutral" };
  }

  function enhanceIntradayOption(domId, option) {
    if (!isIntradayOption(domId, option)) return option;
    const priceSeries = option.series.find(
      (s) => s && s.type === "line" && (s.name === "分时" || s.name === "价格" || s.name === "现价") && Array.isArray(s.data)
    ) || option.series.find((s) => s && s.type === "line" && Array.isArray(s.data));
    if (!priceSeries) return option;

    const avgSeries = option.series.find((s) => s && s.type === "line" && (s.name === "均价" || s.name === "均线") && Array.isArray(s.data));
    const volSeries = option.series.find((s) => s && s.type === "bar" && Array.isArray(s.data));
    const xArr = Array.isArray(option.xAxis)
      ? (option.xAxis[0] && option.xAxis[0].data) || []
      : (option.xAxis && option.xAxis.data) || [];

    const validPts = [];
    for (let i = 0; i < priceSeries.data.length; i++) {
      const raw = priceSeries.data[i];
      const p = typeof raw === "number" ? raw : (raw && raw.value != null ? Number(raw.value) : NaN);
      if (!Number.isFinite(p) || p <= 0) continue;
      let av = NaN;
      if (avgSeries && avgSeries.data[i] != null) {
        const ar = avgSeries.data[i];
        av = typeof ar === "number" ? ar : (ar && ar.value != null ? Number(ar.value) : NaN);
      }
      let vl = 0;
      if (volSeries && volSeries.data[i] != null) {
        const vr = volSeries.data[i];
        vl = typeof vr === "number" ? vr : (vr && vr.value != null ? Number(vr.value) : 0);
      }
      validPts.push({ idx: i, t: String(xArr[i] || ""), p: p, avg: av, vol: Math.max(0, num(vl)) });
    }
    if (validPts.length < 3) return option;

    const minP = Math.min(...validPts.map((x) => x.p));
    const maxP = Math.max(...validPts.map((x) => x.p));
    const latest = validPts[validPts.length - 1];
    const first = validPts[0];
    const avgNow = Number.isFinite(latest.avg) ? latest.avg : first.p;
    const diffAvgPct = avgNow > 0 ? ((latest.p - avgNow) / avgNow) * 100 : 0;

    const secid = getActiveSecid();
    const ins = insightCache.get(secid) || lastInsight;
    lastIntraMetrics = { secid: secid, latestP: latest.p, diffAvgPct: diffAvgPct };
    const diag = computeIntradayDiagnosis(lastIntraMetrics, ins);

    const colUp = cssVar("--up", "#EF4444");
    const colDown = cssVar("--down", "#22C55E");
    const colAccent = cssVar("--lx", cssVar("--accent", "#9D86F2"));
    const colAmber = cssVar("--amber", "#E09F3E");
    const dec = latest.p < 10 ? 3 : 2;

    option.series = option.series.filter(
      (s) => !(s && (s.id === "hzp_intra_levels" || s.id === "hzp_intra_spikes"))
    );

    // v31.7.0 Unified Near-Range Projection (matches visible intraday Y-axis on Win & iOS)
    if (ins && overlayEnabled) {
      const y0 = Array.isArray(option.yAxis) ? option.yAxis[0] : option.yAxis;
      const yMinAxis = y0 && Number.isFinite(Number(y0.min)) ? Number(y0.min) : NaN;
      const yMaxAxis = y0 && Number.isFinite(Number(y0.max)) ? Number(y0.max) : NaN;
      const hasAxisRange = Number.isFinite(yMinAxis) && Number.isFinite(yMaxAxis) && yMaxAxis > yMinAxis;
      const padSpan = hasAxisRange ? (yMaxAxis - yMinAxis) * 0.04 : 0;
      const bandLo = hasAxisRange ? (yMinAxis + padSpan) : (minP * 0.975);
      const bandHi = hasAxisRange ? (yMaxAxis - padSpan) : (maxP * 1.025);
      const intraMarks = [];
      const candidates = [
        { v: ins.avgCost, label: "主力成本", color: colAccent },
        { v: ins.resistance, label: "压力参考", color: colAmber },
        { v: ins.support, label: "支撑参考", color: colDown },
      ];
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (Number.isFinite(c.v) && c.v > 0 && c.v >= bandLo && c.v <= bandHi) {
          intraMarks.push({
            yAxis: c.v,
            lineStyle: { color: withAlpha(c.color, 0.78), width: 1.15, type: [5, 3] },
            label: {
              show: true,
              position: i % 2 === 0 ? "insideStartTop" : "insideEndTop",
              distance: 4,
              formatter: c.label + " " + fmtPx(c.v, dec),
              color: c.color,
              fontWeight: 600,
              backgroundColor: withAlpha(cssVar("--lb", cssVar("--bg", "#111018")), 0.84),
              borderColor: withAlpha(c.color, 0.52),
              borderWidth: 1,
              padding: [2, 6],
              borderRadius: 4,
              fontSize: 10,
            },
          });
        }
      }
      if (intraMarks.length) {
        option.series.push({
          id: "hzp_intra_levels",
          name: "盘中参考位",
          type: "line",
          data: [],
          silent: true,
          xAxisIndex: 0,
          yAxisIndex: 0,
          z: 5,
          markLine: { symbol: ["none", "none"], silent: true, animation: false, data: intraMarks },
        });
      }
    }

    // Volume-Surge Micro-Anchors
    const nzVols = validPts.map((x) => x.vol).filter((v) => v > 0);
    const medVol = median(nzVols);
    if (medVol > 0) {
      const spikes = [];
      for (let i = 1; i < validPts.length; i++) {
        const cur = validPts[i];
        const prev = validPts[i - 1];
        const ratio = cur.vol / medVol;
        const delta = prev.p > 0 ? (cur.p - prev.p) / prev.p : 0;
        if (ratio >= 2.8 && Math.abs(delta) >= 0.0035) {
          spikes.push({ idx: cur.idx, p: cur.p, t: cur.t, ratio: ratio, up: delta > 0 });
        }
      }
      spikes.sort((a, b) => b.ratio - a.ratio);
      const topSpikes = spikes.slice(0, 3);
      if (topSpikes.length) {
        option.series.push({
          id: "hzp_intra_spikes",
          name: "盘中放量异动",
          type: "scatter",
          xAxisIndex: 0,
          yAxisIndex: 0,
          z: 14,
          symbolSize: 7,
          data: topSpikes.map((sp) => ({
            value: [sp.idx, sp.p],
            name: (sp.t ? sp.t + " " : "") + (sp.up ? "放量急拉" : "放量下杀") + " · " + sp.ratio.toFixed(1) + "倍量",
            itemStyle: { color: sp.up ? colUp : colDown, borderColor: cssVar("--lb", cssVar("--bg", "#111018")), borderWidth: 1.5 },
          })),
          tooltip: { formatter: function (p) { return p && p.name ? esc(p.name) : ""; } },
        });
      }
    }

    requestAnimationFrame(function () {
      renderIntradayDiagUI(diag.text, diag.tone);
    });

    return option;
  }

  /* ---------- 3. UI Renderers ---------- */
  function ensureKlineToggleBtn() {
    if (!IS_IOS) {
      const seg = document.getElementById("klineOverlaySeg");
      if (!seg || document.getElementById("hzpBtnKlineOverlay")) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "hzpBtnKlineOverlay";
      btn.className = "hz-ov-btn hzp-kline-toggle" + (overlayEnabled ? " active" : "");
      btn.setAttribute("aria-pressed", overlayEnabled ? "true" : "false");
      btn.title = "在日K线右侧叠加筹码分布轮廓与主力成本/套牢压力参考线";
      btn.textContent = "筹码";
      btn.addEventListener("click", toggleKlineOverlay);
      seg.appendChild(btn);
    } else {
      const bar = document.querySelector(".hz-chart-toolbar");
      if (!bar || document.getElementById("hzpBtnKlineOverlay")) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "hzpBtnKlineOverlay";
      btn.className = "ios-btn sm hzp-kline-toggle" + (overlayEnabled ? " active" : "");
      btn.setAttribute("aria-pressed", overlayEnabled ? "true" : "false");
      btn.textContent = "筹码";
      btn.addEventListener("click", toggleKlineOverlay);
      bar.appendChild(btn);
    }
  }

  function toggleKlineOverlay() {
    overlayEnabled = !overlayEnabled;
    try { localStorage.setItem(OVERLAY_KEY, overlayEnabled ? "1" : "0"); } catch (_) {}
    const btn = document.getElementById("hzpBtnKlineOverlay");
    if (btn) {
      btn.classList.toggle("active", overlayEnabled);
      btn.setAttribute("aria-pressed", overlayEnabled ? "true" : "false");
    }
    reapplyTrackedCharts();
  }

  function renderKlineReadoutPill(ins) {
    if (!ins) return;
    const roWin = document.getElementById("klineReadout");
    const roIos = document.getElementById("chartReadout");
    const ro = roWin || roIos;
    if (!ro) return;
    let pill = document.getElementById("hzpReadoutPill");
    if (!pill) {
      pill = document.createElement(roIos && !roWin ? "div" : "span");
      pill.id = "hzpReadoutPill";
    }
    if (roIos && !roWin) {
      const rowWrap = roIos.closest(".chart-readout-row") || roIos;
      if (rowWrap.parentElement && pill.previousElementSibling !== rowWrap) {
        rowWrap.insertAdjacentElement("afterend", pill);
      }
    } else if (pill.parentElement !== ro) {
      ro.appendChild(pill);
    }
    const cls = ins.distCostPct > 12 ? "is-warn" : (ins.distCostPct >= 0 ? "is-up" : "is-down");
    let alphaPart = "";
    if (ins.isServerPurified && Number.isFinite(ins.pureAlpha20d)) {
      const alphaPrefix = IS_IOS ? "同风格 " : (ins.pureAlpha20d >= 0 ? "跑赢同风格 " : "跑输同风格 ");
      const alphaTxt = alphaPrefix + fmtSignedPct(ins.pureAlpha20d);
      alphaPart = '<span class="hzp-ro-sep">·</span><span class="hzp-ro-alpha tone-' + ins.strengthTone + '">' + esc(alphaTxt) + "</span>";
    }
    pill.className = "hzp-ro-pill " + cls;
    pill.innerHTML = IS_IOS
      ? '<span>成本 <b>' + esc(fmtSignedPct(ins.distCostPct)) + '</b></span><span class="hzp-ro-sep">·</span><span>获利 <b>' + ins.profitPct + '%</b></span>' + alphaPart
      : '<span>距主力成本 <b>' + esc(fmtSignedPct(ins.distCostPct)) + '</b></span><span class="hzp-ro-sep">·</span><span>获利盘 <b>' + ins.profitPct + '%</b></span>' + alphaPart;
  }

  function renderIntradayDiagUI(text, tone) {
    if (!IS_IOS) {
      const host = document.getElementById("v94IntraSub") || document.getElementById("intradaySub");
      if (!host) return;
      let pill = document.getElementById("hzpIntraDiag");
      if (!pill) {
        pill = document.createElement("span");
        pill.id = "hzpIntraDiag";
        host.insertAdjacentElement("afterend", pill);
      }
      pill.className = "hzp-intra-diag tone-" + tone;
      pill.innerHTML = '<i class="hzp-dot"></i><span>' + esc(text) + "</span>";
    } else {
      const box = document.getElementById("mainChartBox");
      if (!box || !box.parentElement) return;
      let bar = document.getElementById("hzpIosIntraDiag");
      if (!bar) {
        bar = document.createElement("div");
        bar.id = "hzpIosIntraDiag";
        bar.className = "hzp-ios-intra-bar";
        box.parentElement.insertBefore(bar, box);
      }
      bar.hidden = false;
      bar.innerHTML =
        '<span class="hzp-intra-diag tone-' + tone + '" style="margin-left:0"><i class="hzp-dot"></i><span>' +
        esc(text) + "</span></span>";
    }
  }

  function hideIosIntradayDiag() {
    const bar = document.getElementById("hzpIosIntraDiag");
    if (bar) bar.hidden = true;
  }

  /* ---------- 3B. True Native Altitude Gauge Fusion (Zero Bolted-On Card) ---------- */
  function openPurifyPopover(ins) {
    if (!ins) return;
    let bd = document.getElementById("hzpPopoverBackdrop");
    if (!bd) {
      bd = document.createElement("div");
      bd.id = "hzpPopoverBackdrop";
      bd.className = "hzp-popover-backdrop";
      bd.addEventListener("click", function (ev) {
        if (ev.target === bd || (ev.target.closest && ev.target.closest("[data-hzp-close-pop]"))) {
          bd.hidden = true;
        }
      });
      document.body.appendChild(bd);
    }
    const dec = ins.closeNow < 10 ? 3 : 2;
    const strengthTxt = (ins.isServerPurified && Number.isFinite(ins.pureAlpha20d))
      ? (ins.strengthTag + " " + fmtSignedPct(ins.pureAlpha20d))
      : ins.strengthTag;
    const resSub = ins.distResPct > 0 ? "上方 " + fmtSignedPct(ins.distResPct) : "已突破";
    const supSub = "下方 " + fmtSignedPct(ins.distSupPct);

    bd.innerHTML =
      '<div class="hzp-popover-card tone-' + ins.actionTone + '" role="dialog" aria-label="真净水归因与排雷详情">' +
        '<div class="hzp-popover-head">' +
          '<div class="hzp-popover-head-left">' +
            '<span class="hzp-action-badge">' + esc(ins.actionLabel) + "</span>" +
            '<span class="hzp-chip tone-' + ins.strengthTone + '">' + esc(strengthTxt) + "</span>" +
          "</div>" +
          '<div class="hzp-popover-head-right">' +
            '<button type="button" class="hzp-mini-btn" data-hzp-open-pulse="1" data-hzp-close-pop="1">盘面速览 ↗</button>' +
            '<button type="button" class="hzp-mini-btn" data-hzp-close-pop="1">关闭</button>' +
          "</div>" +
        "</div>" +
        '<div class="hzp-popover-headline">' + esc(ins.headline) + "</div>" +
        '<div class="hzp-pop-stats">' +
          '<div class="hzp-pop-stat"><span>主力平均成本</span><b>' + esc(fmtPx(ins.avgCost, dec)) + '</b><em>' + esc(fmtSignedPct(ins.distCostPct)) + "</em></div>" +
          '<div class="hzp-pop-stat"><span>当前获利盘</span><b>' + ins.profitPct + '%</b><em>套牢 ' + ins.trappedPct + "%</em></div>" +
          '<div class="hzp-pop-stat"><span>上方压力位</span><b class="is-warn">' + esc(fmtPx(ins.resistance, dec)) + '</b><em>' + esc(resSub) + "</em></div>" +
          '<div class="hzp-pop-stat"><span>下方支撑位</span><b class="is-down">' + esc(fmtPx(ins.support, dec)) + '</b><em>' + esc(supSub) + "</em></div>" +
        "</div>" +
        '<div class="hzp-pop-lines">' +
          '<div class="hzp-line-item"><span class="hzp-line-tag">归因账本</span><span>' + esc(ins.whyText) + "</span></div>" +
          '<div class="hzp-line-item ' + (ins.highRiskAnn ? "is-high-risk" : "is-risk") + '"><span class="hzp-line-tag">' + (ins.highRiskAnn ? "公告预警" : "防踩坑") + "</span><span>" + esc(ins.riskText) + "</span></div>" +
        "</div>" +
      "</div>";
    bd.hidden = false;
  }

  function renderQuoteAdviceUI(ins) {
    if (!ins) return;
    hideIosIntradayDiag();

    // Ensure zero bolted-on card remains in DOM
    const legacyCard = document.getElementById("hzPurifyAdviceCard");
    if (legacyCard) legacyCard.remove();

    // 1. Smart Banner purified chips (top quote header strip)
    const banner =
      document.getElementById("v14SmartBanner") ||
      document.querySelector(".v14-smart-banner") ||
      document.querySelector(".ios-v14-smart");
    if (banner) {
      let chips = document.getElementById("hzpBannerChips");
      if (!chips) {
        chips = document.createElement("span");
        chips.id = "hzpBannerChips";
        chips.className = "hzp-banner-chips";
        const anchor =
          banner.querySelector(".v14-smart-headline") ||
          banner.querySelector(".ios-v14-hl") ||
          banner.firstElementChild;
        if (anchor && anchor.parentElement) anchor.insertAdjacentElement("afterend", chips);
        else banner.appendChild(chips);
      }
      const strengthPill = (ins.isServerPurified && Number.isFinite(ins.pureAlpha20d))
        ? (ins.strengthTag + " " + fmtSignedPct(ins.pureAlpha20d))
        : ins.strengthTag;
      const distLabel = ins.distCostPct >= 0
        ? "高于成本 " + fmtSignedPct(ins.distCostPct)
        : "低于成本 " + fmtSignedPct(ins.distCostPct);
      chips.innerHTML =
        '<span class="hzp-chip tone-' + ins.strengthTone + '">' + esc(strengthPill) + "</span>" +
        '<span class="hzp-chip">获利盘 ' + ins.profitPct + "%</span>" +
        '<span class="hzp-chip">' + esc(distLabel) + "</span>";
    }

    // 2. Native Altitude Gauge Fusion (Windows #hzWinAltitudeCard / iOS #iosAltitudeCard)
    const altHost = document.getElementById("hzWinAltitudeCard") || document.getElementById("iosAltitudeCard");
    if (!altHost) return;

    // 2a. Fuse into top native funnel badge row (interactive pill -> opens attribution popover)
    const funnelRow = altHost.querySelector("[data-alt-funnel]") || altHost.querySelector(".ios-alt-funnel-row") || altHost.querySelector(".hz-alt-head") || altHost.querySelector(".ios-alt-head");
    if (funnelRow) {
      if (funnelRow.hasAttribute("hidden")) funnelRow.hidden = false;
      const metricsHost = funnelRow.querySelector(".hz-alt-funnel-metrics") || funnelRow.querySelector(".ios-alt-funnel-metrics") || funnelRow;
      let pill = altHost.querySelector("#hzpNativePurifyBadge");
      if (!pill) {
        pill = document.createElement("button");
        pill.type = "button";
        pill.id = "hzpNativePurifyBadge";
        metricsHost.appendChild(pill);
      }
      const alphaStr = (ins.isServerPurified && Number.isFinite(ins.pureAlpha20d))
        ? (" " + fmtSignedPct(ins.pureAlpha20d))
        : "";
      const riskPrefix = ins.highRiskAnn ? "⚠公告 · " : "";
      const toneCls = ins.highRiskAnn ? "tone-risk" : ("tone-" + ins.strengthTone);
      pill.className = "hzp-native-pill " + toneCls;
      pill.title = "点击查看 20 日真净水归因账本与防踩坑详情";
      pill.setAttribute("data-hzp-open-pop", "1");
      const activeGate = (lastGate && lastAltitudeCtx && toSecid(lastAltitudeCtx.meta && lastAltitudeCtx.meta.secid) === ins.secid) ? lastGate : null;
      const _pillEffMode = String((lastAltitudeCtx && (lastAltitudeCtx.effective_mode || lastAltitudeCtx.mode)) || (lastAltitudeCtx && lastAltitudeCtx.meta && lastAltitudeCtx.meta.mode) || "").toLowerCase();
      const _pillIsD14a = (_pillEffMode === "d14a" || _pillEffMode === "磐石稳趋");
      const _pillIsV3b = (_pillEffMode === "v3_b" || _pillEffMode === "v3b" || _pillEffMode === "长风捕龙");
      const _pillGStat = (activeGate && activeGate.status) ? String(activeGate.status) : "";
      const isEffectiveHardGate = Boolean(
        activeGate && activeGate.intercepted &&
        (!_pillIsD14a || _pillGStat === "veto_risk") &&
        (!_pillIsV3b || (_pillGStat !== "veto_regime" && _pillGStat !== "veto_flow"))
      );
      if (isEffectiveHardGate) {
        pill.className = "hzp-native-pill tone-" + esc(activeGate.tone || "warn");
        pill.title = activeGate.reason || "策略买点已被净水风控拦截";
        pill.innerHTML = '<span>⛔ ' + esc(activeGate.badge) + '</span><i class="hzp-pill-info" aria-hidden="true">详情</i>';
      } else if (ins.strengthTag === "纯跟风") {
        if (_pillIsD14a) {
          pill.className = "hzp-native-pill tone-accent";
          pill.title = "涨幅偏靠板块风口带动，磐石稳趋顺风口不硬拦，留意板块分歧";
          pill.innerHTML = '<span>' + esc(riskPrefix + "风口共振" + alphaStr) + '</span><i class="hzp-pill-info" aria-hidden="true">详情</i>';
        } else {
          pill.className = "hzp-native-pill tone-warn";
          pill.title = "涨幅主要靠板块带动、自身独立跑输，短线追高易吃面先观望";
          pill.innerHTML = '<span>' + esc(riskPrefix + "纯跟风观望" + alphaStr) + '</span><i class="hzp-pill-info" aria-hidden="true">详情</i>';
        }
      } else {
        pill.innerHTML = '<span>' + esc(riskPrefix + ins.strengthTag + alphaStr) + '</span><i class="hzp-pill-info" aria-hidden="true">详情</i>';
      }
      // Phase 2: Single-Source-of-Truth U1 Portfolio Verdict Banner when stock is in active U1 holds/buys/sells
      try {
        const _u1Map = (typeof window !== "undefined" && window.__v23U1CtxMap) ? window.__v23U1CtxMap : null;
        const _c6 = String(ins.secid || "").replace(/^[01]\./, "").trim();
        const _u1Rec = (_u1Map && _c6) ? (_u1Map[_c6] || _u1Map[ins.secid] || null) : null;
        if (altHost) {
          let u1Bar = altHost.querySelector("#hzpU1AuthBar");
          if (_u1Rec && _u1Rec.role) {
            const rU = String(_u1Rec.role).toUpperCase();
            const txtMap = {
              HOLD: "🛡️ U1 双核组合裁决：继续持有（以「今日」组合指令为准，下方单股指标仅供参考）",
              BUY: "🎯 U1 双核组合裁决：今日建议买入（以「今日」组合指令为准）",
              SELL: "⚠️ U1 双核组合裁决：触发组合离场（请优先按「今日」卖出指令执行）",
            };
            const authTxt = txtMap[rU];
            if (authTxt) {
              if (!u1Bar) {
                u1Bar = document.createElement("div");
                u1Bar.id = "hzpU1AuthBar";
                u1Bar.style.cssText = "margin:6px 0 4px;padding:7px 10px;border-radius:8px;font-size:12px;font-weight:600;line-height:1.45;background:rgba(157,134,242,0.12);border:1px solid rgba(157,134,242,0.34);color:#e4e2f0;";
                altHost.insertBefore(u1Bar, altHost.firstChild);
              }
              u1Bar.textContent = authTxt;
              u1Bar.hidden = false;
            } else if (u1Bar) { u1Bar.hidden = true; }
          } else if (u1Bar) { u1Bar.hidden = true; }
        }
      } catch (_) {}
      // iOS compact fitness strip inside #iosAltitudeCard footer (when backend strategy_fitness arrives over LAN)
      if (IS_IOS && lastFitness && lastFitness.summary_text && altHost) {
        let fitBar = altHost.querySelector("#hzpIosFitnessBar");
        if (!fitBar) {
          fitBar = document.createElement("div");
          fitBar.id = "hzpIosFitnessBar";
          altHost.appendChild(fitBar);
        }
        fitBar.className = "hzp-fitness-strip is-ios tone-" + esc(lastFitness.recommended_tone || "neutral");
        fitBar.innerHTML = '<span class="hzp-fit-lbl">' + (isEffectiveHardGate ? "净水把关" : "风格体检") + '</span><span class="hzp-fit-txt">' + esc(lastFitness.summary_text) + "</span>";
      }
    }

    // 2b. Unified Conflict-Free Verdict Hierarchy (never show "接/性价比大增" alongside "否决/净水拦截"!)
    const badgeEl = altHost.querySelector("[data-alt-badge]") || altHost.querySelector("#iosAltBadge");
    const titleEl = altHost.querySelector("[data-alt-title]") || altHost.querySelector("#iosAltTitle");
    const plainEl = altHost.querySelector("[data-alt-plain]") || altHost.querySelector("#iosAltPlain");
    const hasFunnelVeto = Boolean(altHost.querySelector(".hz-alt-fm-verdict .is-red, .ios-alt-fm-verdict .is-red"));
    const activeGate2 = (lastGate && lastAltitudeCtx && toSecid(lastAltitudeCtx.meta && lastAltitudeCtx.meta.secid) === ins.secid) ? lastGate : null;
    const isWeakDefend = Boolean(
      ins.strengthTag === "偏弱防守" ||
      (ins.isServerPurified && Number.isFinite(ins.pureAlpha20d) && ins.pureAlpha20d <= -3.0) ||
      (activeGate2 && activeGate2.status === "veto_weak")
    );
    const isSpikeWeak = Boolean(
      ins.isSpikeWeak ||
      ins.strengthTag === "急拉弱质" ||
      (activeGate2 && activeGate2.status === "veto_spike")
    );
    const effModeStr = String(
      (lastAltitudeCtx && (lastAltitudeCtx.effective_mode || lastAltitudeCtx.mode)) ||
      (lastAltitudeCtx && lastAltitudeCtx.meta && lastAltitudeCtx.meta.mode) || ""
    ).toLowerCase();
    const isD14aSteady = (effModeStr === "d14a" || effModeStr === "磐石稳趋");
    const isV3bBreakout = (effModeStr === "v3_b" || effModeStr === "v3b" || effModeStr === "长风捕龙");
    // v26p25 P4A (407-stock empirical optimal):
    // (1) High-risk announcement / earnings loss (ALL modes including 磐石稳趋),
    // (2) 大盘偏冷 (双核驭波 only; 磐石稳趋 & 长风捕龙 exempt),
    // (3) 偏弱防守 / 急拉弱质 / 纯跟风 (双核驭波 & 长风捕龙; 磐石稳趋 exempt); v3_b CMF10 hard-veto removed to preserve right-tail winners.
    const isLocalCmfWeak = false;
    const isAnnHardVeto = Boolean(ins.highRiskAnn || (activeGate2 && activeGate2.status === "veto_risk"));
    const isFollowerVeto = Boolean(
      !isD14aSteady && (
        ins.strengthTag === "纯跟风" ||
        (activeGate2 && activeGate2.status === "veto_follower")
      )
    );
    const _gStatus2 = (activeGate2 && activeGate2.status) ? String(activeGate2.status) : "";
    const backendHardVeto = Boolean(
      activeGate2 && activeGate2.intercepted &&
      (!isD14aSteady || _gStatus2 === "veto_risk") &&
      (!isV3bBreakout || (_gStatus2 !== "veto_regime" && _gStatus2 !== "veto_flow"))
    );
    const isIntercepted = Boolean(
      isAnnHardVeto ||
      backendHardVeto ||
      isFollowerVeto ||
      (!isD14aSteady && (isWeakDefend || isSpikeWeak))
    );
    const curBadgeTxt = badgeEl ? String(badgeEl.textContent || "").trim() : "";
    const isBuyishBadge = ["接", "买", "冲", "加"].includes(curBadgeTxt);

    if ((isIntercepted || hasFunnelVeto) && isBuyishBadge) {
      if (badgeEl) {
        badgeEl.textContent = isAnnHardVeto ? "警" : "观";
        badgeEl.style.color = isAnnHardVeto ? "#ef4444" : "#f59e0b";
        badgeEl.style.borderColor = isAnnHardVeto ? "#ef4444" : "#f59e0b";
        badgeEl.style.backgroundColor = isAnnHardVeto ? "rgba(239,68,68,0.16)" : "rgba(245,158,11,0.16)";
      }
      if (titleEl) {
        const _gStat = activeGate2 && activeGate2.status ? String(activeGate2.status) : "";
        if (isAnnHardVeto) {
          const _isEarnNeg = Boolean(activeGate2 && activeGate2.neg_predict);
          if (_isEarnNeg) {
            titleEl.textContent = "暂缓跟进 · 业绩预亏预警";
          } else {
            const _rTag = (ins.matchedAnn && ins.matchedAnn.risk_tag) || (activeGate2 && activeGate2.high_risk_ann && activeGate2.high_risk_ann.risk_tag) || "高敏公告";
            titleEl.textContent = "暂缓跟进 · 公告预警（" + _rTag + "）";
          }
        } else if (_gStat === "veto_regime") {
          titleEl.textContent = "暂缓跟进 · 大盘偏冷先观望";
        } else if (isIntercepted && hasFunnelVeto) {
          titleEl.textContent = "暂缓跟进 · 多项风险提示";
        } else if (isWeakDefend) {
          titleEl.textContent = "暂缓跟进 · 自身偏弱拦截";
        } else if (isSpikeWeak) {
          titleEl.textContent = "暂缓跟进 · 急拉弱质拦截";
        } else if (isFollowerVeto) {
          titleEl.textContent = "暂缓跟进 · 纯跟风先观望";
        } else if (isIntercepted) {
          titleEl.textContent = "暂缓跟进 · 净水风控拦截";
        } else {
          titleEl.textContent = "谨慎观望 · 漏斗红线否决";
        }
      }
      if (plainEl) {
        if (ins.highRiskAnn && ins.matchedAnn && ins.matchedAnn.risk_tag) {
          plainEl.textContent = "原短线信号「" + curBadgeTxt + "」已降级：近7日存在" + ins.matchedAnn.risk_tag + "公告，严防消息面风险。";
        } else if (isWeakDefend) {
          plainEl.textContent = "原短线信号「" + curBadgeTxt + "」已被拦截：剥离风口后自身独立走弱，弱势反弹胜率偏低，建议先防守观望。";
        } else if (isSpikeWeak) {
          plainEl.textContent = "原短线信号「" + curBadgeTxt + "」已被拦截：近5日短线急拉但20日趋势质地偏弱，谨防脉冲回落追高。";
        } else if (isIntercepted && activeGate2 && activeGate2.reason) {
          plainEl.textContent = "原短线信号「" + curBadgeTxt + "」已被拦截：" + activeGate2.reason;
        } else {
          plainEl.textContent = "原短线信号「" + curBadgeTxt + "」被三项漏斗指标触发红线否决，建议等待结构转强。";
        }
      }
    }

    // Remove duplicate #hzpUnifiedGateNote when interception is already unified into title/plain or funnel badge
    const oldNoteEl = altHost.querySelector("#hzpUnifiedGateNote");
    if (isIntercepted || hasFunnelVeto) {
      if (oldNoteEl) oldNoteEl.remove();
    } else if (plainEl && plainEl.parentElement) {
      let gateNote = "";
      let gateCls = "tone-neutral";
      if (ins.strengthTag === "真走强" && Number.isFinite(ins.pureAlpha20d)) {
        gateNote = "✓ 净水确认：剥离风口后自身真走强 " + fmtSignedPct(ins.pureAlpha20d);
        gateCls = "tone-up";
      } else if (isD14aSteady && (isWeakDefend || isSpikeWeak)) {
        gateNote = "磐石稳趋提示：当前自身偏弱或短线偏急，按磐石纪律控仓即可（仅公告雷触发硬拦截）";
        gateCls = "tone-neutral";
      } else if (ins.strengthTag === "纯跟风") {
        gateNote = "风口共振提示：涨幅偏靠板块带动，顺势可关注，留意风口分歧";
        gateCls = "tone-neutral";
      }
      if (gateNote) {
        let noteEl = oldNoteEl;
        if (!noteEl) {
          noteEl = document.createElement("div");
          noteEl.id = "hzpUnifiedGateNote";
          plainEl.insertAdjacentElement("afterend", noteEl);
        }
        noteEl.className = "hzp-unified-note " + gateCls;
        noteEl.textContent = gateNote;
      } else if (oldNoteEl) {
        oldNoteEl.remove();
      }
    }

    // 2c. Fuse Main Cost & Profit Ratio cleanly into bottom 2x2 grid (zero orphan "|" separator!)
    const teleEl = altHost.querySelector(".hz-alt-tele") || altHost.querySelector(".ios-alt-telemetry");
    if (teleEl) {
      let costSpan = altHost.querySelector("#hzpAltCostStat");
      if (!costSpan) {
        costSpan = document.createElement("span");
        costSpan.id = "hzpAltCostStat";
        costSpan.className = "hzp-alt-cost-stat";
        teleEl.appendChild(costSpan);
      }
      const dec = ins.closeNow < 10 ? 3 : 2;
      costSpan.innerHTML =
        '主力成本 <strong>' + esc(fmtPx(ins.avgCost, dec)) + '</strong> · 获利 <strong>' + ins.profitPct + '%</strong>';
    }
  }

  /* ---------- 4. Lightweight "盘面速览" Quick Drawer + Live Refresh + iOS LAN Sync ---------- */

  function syncLiveWeatherBanners(d) {
    const reg = d && d.market_regime;
    if (!reg || !reg.weather_label) return;
    try {
      const wTitle = document.getElementById("v60WeatherTitle");
      if (wTitle && (wTitle.textContent.indexOf("监测中") !== -1 || wTitle.textContent.indexOf("同步") !== -1 || !wTitle.dataset.hzpSynced)) {
        wTitle.textContent = reg.weather_label;
        wTitle.dataset.hzpSynced = "1";
      }
      const wBreadth = document.getElementById("v60ChipBreadth");
      if (wBreadth && Number.isFinite(Number(reg.breadth_pct))) {
        wBreadth.textContent = "强势占比 " + Number(reg.breadth_pct).toFixed(0) + "%";
      }
      // iOS top 大盘观察 banner: replace stale "同步市场信号" with live weather label
      if (IS_IOS) {
        const nodes = document.querySelectorAll(".v60-ios-sub, .v60-weather-sub, .ios-v60-sub, .v60-banner-sub");
        nodes.forEach(function (el) {
          if (el && (el.textContent.indexOf("同步市场信号") !== -1 || el.dataset.hzpSynced === "1")) {
            el.textContent = reg.weather_label;
            el.dataset.hzpSynced = "1";
          }
        });
      }
    } catch (_) {}
  }

  function applyLoadedPulse(d, fromLan) {
    if (!d || !d.market_sentiment) return;
    pulseData = d;
    pulseFromLan = Boolean(fromLan);
    if (IS_IOS && fromLan) {
      try { localStorage.setItem(LAN_PULSE_CACHE_KEY, JSON.stringify(d)); } catch (_) {}
    }
    renderPulseDrawerBody();
    if (lastInsight) {
      // Re-match announcements in case fresh watchlist alerts arrived
      const code6 = pureCode(lastInsight.secid);
      const anns = d.market_sentiment.official_announcements || [];
      lastInsight.matchedAnn = anns.find((a) => pureCode(a.symbol || a.code) === code6) || null;
      const cachedSrv = serverInsightCache.get(lastInsight.secid);
      buildVerdictAndText(lastInsight, cachedSrv ? cachedSrv.data : null, lastAltitudeCtx && lastAltitudeCtx.latest);
      renderQuoteAdviceUI(lastInsight);
    }
    syncLiveWeatherBanners(d);
  }

  function loadPulseData(forceFresh) {
    if (!IS_IOS) {
      const url = "/api/review/data" + (forceFresh ? "?t=" + Date.now() : "");
      return fetch(url, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (d) applyLoadedPulse(d, false); return d; })
        .catch(() => null);
    }
    // iOS: try LAN PC first if connected, otherwise cached LAN pulse, otherwise bundled seed
    if (pcLanUrl) {
      return fetch(pcLanUrl + "/api/review/data?t=" + Date.now(), { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d && d.market_sentiment) { applyLoadedPulse(d, true); return d; }
          return loadIosOfflinePulse();
        })
        .catch(() => loadIosOfflinePulse());
    }
    return loadIosOfflinePulse();
  }

  function loadIosOfflinePulse() {
    try {
      const cached = localStorage.getItem(LAN_PULSE_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && parsed.market_sentiment) {
          applyLoadedPulse(parsed, true);
          return Promise.resolve(parsed);
        }
      }
    } catch (_) {}
    return fetch("/haozi_market_pulse.json", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d) applyLoadedPulse(d, false); return d; })
      .catch(() => null);
  }

  function triggerWinPulseRefresh(btn) {
    if (IS_IOS || !btn) return;
    btn.disabled = true;
    btn.textContent = "联网更新中…";
    fetch("/api/review/refresh?wait=1", { method: "POST" })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (res && res.data && res.data.market_sentiment) {
          applyLoadedPulse(res.data, false);
        } else {
          return loadPulseData(true);
        }
      })
      .catch(() => loadPulseData(true))
      .finally(() => {
        btn.disabled = false;
        btn.textContent = "立即更新";
      });
  }

  function ensurePulseDrawerDOM() {
    if (document.getElementById("hzpPulseBackdrop")) return;
    const bd = document.createElement("div");
    bd.id = "hzpPulseBackdrop";
    bd.className = "hzp-pulse-backdrop";
    bd.hidden = true;
    bd.innerHTML =
      '<div class="hzp-pulse-drawer" role="dialog" aria-label="今日盘面速览">' +
        '<div class="hzp-pulse-head">' +
          "<h3>今日盘面速览</h3>" +
          '<div class="hzp-pulse-head-actions">' +
            (!IS_IOS
              ? '<button type="button" class="hzp-mini-btn" id="hzpBtnRefreshPulse">立即更新</button>'
              : '<button type="button" class="hzp-mini-btn" id="hzpBtnIosLanSync">同步电脑</button>') +
            '<button type="button" class="hzp-mini-btn" id="hzpBtnClosePulse">关闭</button>' +
          "</div>" +
        "</div>" +
        '<div class="hzp-pulse-body" id="hzpPulseBody"></div>' +
      "</div>";
    document.body.appendChild(bd);

    bd.addEventListener("click", function (ev) { if (ev.target === bd) closePulseDrawer(); });
    const closeBtn = document.getElementById("hzpBtnClosePulse");
    if (closeBtn) closeBtn.addEventListener("click", closePulseDrawer);
    const refBtn = document.getElementById("hzpBtnRefreshPulse");
    if (refBtn) refBtn.addEventListener("click", () => triggerWinPulseRefresh(refBtn));
    const iosSyncBtn = document.getElementById("hzpBtnIosLanSync");
    if (iosSyncBtn) {
      iosSyncBtn.addEventListener("click", function () {
        if (!pcLanUrl) {
          iosSyncBtn.textContent = "未连电脑";
          setTimeout(function () { iosSyncBtn.textContent = "同步电脑"; }, 1800);
          return;
        }
        iosSyncBtn.disabled = true;
        iosSyncBtn.textContent = "同步中…";
        loadPulseData(true).finally(function () {
          iosSyncBtn.disabled = false;
          iosSyncBtn.textContent = "已同步 ✓";
          setTimeout(function () { iosSyncBtn.textContent = "同步电脑"; }, 1800);
        });
      });
    }
  }

  function openPulseDrawer() {
    ensurePulseDrawerDOM();
    const bd = document.getElementById("hzpPulseBackdrop");
    if (bd) bd.hidden = false;
    if (!pulseData) loadPulseData(false);
    else renderPulseDrawerBody();
  }

  function closePulseDrawer() {
    const bd = document.getElementById("hzpPulseBackdrop");
    if (bd) bd.hidden = true;
  }

  function renderPulseDrawerBody() {
    const body = document.getElementById("hzpPulseBody");
    if (!body) return;
    if (!pulseData || !pulseData.market_sentiment) {
      body.innerHTML = '<div class="hzp-thermo-card">正在读取今日盘面数据…</div>';
      return;
    }
    const ms = pulseData.market_sentiment;
    const reg = pulseData.market_regime || {};
    const luTotal = num(ms.limit_up_total, (ms.limit_up_pool || []).length);
    const asOf = (pulseData.meta && (pulseData.meta.refreshed_at || pulseData.meta.as_of)) || "最新";
    const syncNote = (IS_IOS && pulseFromLan) ? " · 已同步电脑端" : "";
    const hasReg = Boolean(reg && reg.weather_label);
    const breadthPct = Number.isFinite(Number(reg.breadth_pct)) ? Number(reg.breadth_pct) : null;
    const blowRate = Number.isFinite(Number(reg.blow_rate)) ? Number(reg.blow_rate) : null;
    const mmChg5 = Number.isFinite(Number(reg.mm_chg5)) ? Number(reg.mm_chg5) : null;
    const srcStatus = reg.source_status || (reg.degraded ? "备用源接管中" : "多源主线畅通");

    let zone = 2, label = "温和偏暖", badgeCls = "";
    let desc = "今日涨停 " + luTotal + " 家，盘面以结构性轮动为主，优先聚焦贴近成本的真强股。";
    if (hasReg) {
      label = reg.weather_label;
      if (reg.weather_tone === "up") { zone = 3; badgeCls = "is-hot"; }
      else if (reg.weather_tone === "warn") { zone = 1; badgeCls = "is-cold"; }
      else { zone = luTotal >= 65 ? 3 : 2; badgeCls = ""; }
      if (reg.weather_hint) desc = reg.weather_hint;
    } else if (luTotal >= 80) {
      zone = 4; label = "情绪高涨"; badgeCls = "is-hot";
      desc = "今日涨停 " + luTotal + " 家，短线赚钱效应活跃，但高位连板分歧加大，切忌盲目追高。";
    } else if (luTotal >= 50) {
      zone = 3; label = "活跃偏强"; badgeCls = "is-hot";
      desc = "今日涨停 " + luTotal + " 家，主线轮动顺畅，适合结合 K 线支撑位择强低吸。";
    } else if (luTotal <= 25) {
      zone = 1; label = "偏冷防守"; badgeCls = "is-cold";
      desc = "今日涨停仅 " + luTotal + " 家，资金偏向谨慎，多看少动、严守下方支撑位。";
    }

    const kpiHtml =
      '<div class="hzp-live-grid">' +
        '<div class="hzp-live-kpi"><span class="k">今日涨停</span><b class="v">' + luTotal + ' 家</b></div>' +
        '<div class="hzp-live-kpi"><span class="k">强势占比</span><b class="v">' + (breadthPct != null ? breadthPct.toFixed(0) + "%" : "--") + '</b></div>' +
        '<div class="hzp-live-kpi"><span class="k">今日炸板率</span><b class="v' + (blowRate != null && blowRate > 40 ? " is-warn" : "") + '">' + (blowRate != null ? blowRate.toFixed(0) + "%" : "--") + '</b></div>' +
        '<div class="hzp-live-kpi"><span class="k">两融5日</span><b class="v' + (mmChg5 != null ? (mmChg5 >= 0 ? " is-up" : " is-down") : "") + '">' + (mmChg5 != null ? fmtSignedPct(mmChg5, 1) : "--") + '</b></div>' +
      '</div>';

    const segs = [0, 1, 2, 3, 4].map((z) => '<i data-z="' + z + '" class="' + (z <= zone ? "on" : "") + '"></i>').join("");
    let rowsHtml = "";
    if (pulseTab === "limit_up") {
      const list = (ms.limit_up_pool || []).slice(0, 16);
      rowsHtml = list.map((it) => {
        const sid = toSecid(it.symbol || it.code);
        const nm = it.name || sid;
        const pct = num(it.change_pct, 10);
        const board = it.high_days || (it.continuous_days ? (it.continuous_days + "连板") : "首板");
        const reason = it.reason || it.industry || "资金封板";
        return (
          '<div class="hzp-pulse-row" data-hzp-jump="' + esc(sid) + '" data-hzp-name="' + esc(nm) + '">' +
            '<div class="hzp-pulse-row-main">' +
              '<div class="hzp-pulse-row-title">' + esc(nm) + ' <span class="hzp-chip tone-up">' + esc(board) + "</span></div>" +
              '<div class="hzp-pulse-row-sub">' + esc(reason) + "</div>" +
            "</div>" +
            '<div class="hzp-pulse-row-right"><div class="hzp-pulse-pct up">+' + pct.toFixed(1) + "%</div></div>" +
          "</div>"
        );
      }).join("");
    } else if (pulseTab === "hot") {
      const list = (ms.hot_stocks || []).slice(0, 10);
      rowsHtml = list.map((it, idx) => {
        const sid = toSecid(it.symbol || it.code);
        const nm = it.name || sid;
        const rawPct = it.change_pct != null ? Number(it.change_pct) : NaN;
        const hasValidPct = Number.isFinite(rawPct) && Math.abs(rawPct) <= 50;
        const rawHeat = it.heat != null ? Number(it.heat) : (Number.isFinite(rawPct) && Math.abs(rawPct) > 50 ? rawPct : NaN);
        const rightTxt = hasValidPct
          ? fmtSignedPct(rawPct)
          : (Number.isFinite(rawHeat) && rawHeat > 0
            ? ("热度 " + (rawHeat >= 10000 ? (rawHeat / 10000).toFixed(1) + "万" : Math.round(rawHeat)))
            : "高人气");
        const cls = hasValidPct ? (rawPct >= 0 ? "up" : "down") : "";
        let rawTag = it.concept || it.tag || "市场高人气关注";
        if (Array.isArray(rawTag)) rawTag = rawTag.join(" · ");
        else rawTag = String(rawTag).replace(/^\[|\]$/g, "").replace(/['"]/g, "").replace(/,\s*/g, " · ");
        return (
          '<div class="hzp-pulse-row" data-hzp-jump="' + esc(sid) + '" data-hzp-name="' + esc(nm) + '">' +
            '<div class="hzp-pulse-row-main">' +
              '<div class="hzp-pulse-row-title"><span class="hzp-rank-num' + (idx < 3 ? " is-top3" : "") + '">#' + (idx + 1) + '</span> ' + esc(nm) + "</div>" +
              '<div class="hzp-pulse-row-sub">' + esc(rawTag) + "</div>" +
            "</div>" +
            '<div class="hzp-pulse-row-right"><div class="hzp-pulse-pct ' + cls + '">' + esc(rightTxt) + "</div></div>" +
          "</div>"
        );
      }).join("");
    } else {
      const list = (ms.official_announcements || []).slice(0, 16);
      rowsHtml = list.map((it) => {
        const sid = toSecid(it.symbol || it.code);
        const nm = it.name || sid;
        const isHigh = it.risk_level === "high";
        const isEvent = it.risk_level === "event";
        const riskHtml = isHigh
          ? '<span class="hzp-ann-risk-high">' + esc(it.risk_tag || "高危预警") + "</span>"
          : (isEvent && it.risk_tag ? '<span class="hzp-ann-risk-event">' + esc(it.risk_tag) + "</span>" : "");
        const wlHtml = it.is_watchlist ? '<span class="hzp-ann-wl-badge">自选</span>' : "";
        return (
          '<div class="hzp-pulse-row ' + (isHigh ? "is-high-risk" : "") + '" data-hzp-jump="' + esc(sid) + '" data-hzp-name="' + esc(nm) + '">' +
            '<div class="hzp-pulse-row-main">' +
              '<div class="hzp-pulse-row-title">' + esc(nm) + wlHtml + riskHtml + ' <span class="hzp-chip">' + esc(it.date || "") + "</span></div>" +
              '<div class="hzp-pulse-row-sub">' + esc(it.title || "官方公告") + "</div>" +
            "</div>" +
          "</div>"
        );
      }).join("");
    }

    body.innerHTML =
      '<div class="hzp-thermo-card">' +
        '<div class="hzp-thermo-top">' +
          '<span class="hzp-thermo-badge ' + badgeCls + '">' + esc(label) + "</span>" +
          '<span class="hzp-src-badge ' + (reg.degraded ? "is-warn" : "is-ok") + '">' + esc(srcStatus) + "</span>" +
        "</div>" +
        kpiHtml +
        '<div class="hzp-thermo-desc">' + esc(desc) + "</div>" +
        '<div class="hzp-thermo-foot"><div class="hzp-thermo-segs">' + segs + '</div><span class="hzp-thermo-date">' + esc(asOf + syncNote) + "</span></div>" +
      "</div>" +
      '<div class="hzp-pulse-tabs">' +
        '<button type="button" class="hzp-pulse-tab ' + (pulseTab === "limit_up" ? "active" : "") + '" data-hzp-ptab="limit_up">今日涨停</button>' +
        '<button type="button" class="hzp-pulse-tab ' + (pulseTab === "hot" ? "active" : "") + '" data-hzp-ptab="hot">人气榜</button>' +
        '<button type="button" class="hzp-pulse-tab ' + (pulseTab === "ann" ? "active" : "") + '" data-hzp-ptab="ann">官方公告</button>' +
      "</div>" +
      '<div class="hzp-pulse-list">' + (rowsHtml || '<div class="hzp-thermo-card">暂无条目</div>') + "</div>";
  }

  function ensureTopbarPulseEntry() {
    if (!IS_IOS) {
      const host = document.querySelector(".topbar-actions");
      if (!host || document.getElementById("hzpTopbarPulseBtn")) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "hzpTopbarPulseBtn";
      btn.className = "hzp-topbar-btn";
      btn.title = "查看今日市场情绪体温、涨停主线与官方公告";
      btn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M3 12h4l3-7 4 14 3-7h4"/></svg><span>盘面速览</span>';
      btn.addEventListener("click", openPulseDrawer);
      host.insertBefore(btn, host.firstChild);
    } else {
      // v31.3.0: Do not inject dynamic ECG button into #iosTopbar .tb-right (eliminates flash-and-vanish on renderTopbar)
      const orphan = document.getElementById("hzpTopbarPulseBtn");
      if (orphan && orphan.parentNode) orphan.parentNode.removeChild(orphan);
    }
  }

  /* ---------- 5. Zero-Flicker ECharts Interceptor & AltitudeGauge Decorator ---------- */
  const activeInstances = new Set();

  function wrapChartInstance(inst, dom) {
    if (!inst || trackedCharts.has(inst)) return inst;
    const domId = dom && dom.id ? dom.id : "";
    if (!["klineChart", "mainChartBox", "v94IntradayChart", "intradayChart"].includes(domId)) {
      return inst;
    }
    const origSetOption = inst.setOption.bind(inst);
    const origDispose = inst.dispose ? inst.dispose.bind(inst) : null;
    const rec = { domId: domId, lastOpt: null, origSetOption: origSetOption };
    trackedCharts.set(inst, rec);
    activeInstances.add(inst);

    inst.setOption = function (option, optsOrNotMerge, lazyUpdate) {
      try {
        if (option && typeof option === "object" && Array.isArray(option.series)) {
          rec.lastOpt = option;
          if (option.series.some((s) => s && s.type === "candlestick")) {
            enhanceKlineOption(option, inst);
          } else if (isIntradayOption(domId, option)) {
            enhanceIntradayOption(domId, option);
          }
        }
      } catch (e) {
        try { console.warn("[HaoziPurifyV32 chart warn]", e); } catch (_) {}
      }
      return origSetOption(option, optsOrNotMerge, lazyUpdate);
    };

    if (origDispose) {
      inst.dispose = function () {
        activeInstances.delete(inst);
        return origDispose();
      };
    }
    return inst;
  }

  function reapplyTrackedCharts() {
    activeInstances.forEach((inst) => {
      try {
        if (inst.isDisposed && inst.isDisposed()) { activeInstances.delete(inst); return; }
        const rec = trackedCharts.get(inst);
        if (rec && rec.lastOpt) inst.setOption(rec.lastOpt, { notMerge: true, lazyUpdate: true });
      } catch (_) {}
    });
  }

  function installEchartsHook() {
    if (!window.echarts || window.echarts.__hzpV3Wrapped) return;
    const origInit = window.echarts.init.bind(window.echarts);
    window.echarts.init = function (dom, theme, opts) {
      const inst = origInit(dom, theme, opts);
      return wrapChartInstance(inst, dom);
    };
    window.echarts.__hzpV3Wrapped = true;
    ["klineChart", "mainChartBox", "v94IntradayChart", "intradayChart"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        const inst = window.echarts.getInstanceByDom(el);
        if (inst) wrapChartInstance(inst, el);
      }
    });
  }

  function installAltitudeHook() {
    if (!window.HaoziAltitudeGauge || window.HaoziAltitudeGauge.__hzpV3Wrapped) return;
    const origGauge = window.HaoziAltitudeGauge;
    const origMount = origGauge.mount;
    if (typeof origMount !== "function") return;
    const wrappedMount = function (el, data, opts) {
      const _src = (data && data.a && typeof data.a === "object") ? data.a : (data || {});
      lastAltitudeCtx = _src || null;
      if (_src && _src.purify_gate) lastGate = _src.purify_gate;
      if (_src && _src.strategy_fitness) lastFitness = _src.strategy_fitness;
      if (_src && _src.tradability_calibration) { lastTradability = _src.tradability_calibration; renderTradabilityBadge(lastTradability); }
      const _v26Secid = (_src && _src.meta && _src.meta.secid) || (data && data.secid) || getActiveSecid();
      const _v26Name = (_src && _src.meta && _src.meta.name) || (data && data.name) || "";
      const _v26Bars = (_src && Array.isArray(_src.bars)) ? _src.bars : ((data && Array.isArray(data.bars)) ? data.bars : []);
      const _v26Latest = (_src && _src.latest) || (data && data.l) || (data && data.latest) || null;
      try {
        if (_v26Secid) {
          const _v26Detail = { secid: _v26Secid, name: _v26Name, bars: _v26Bars, latest: _v26Latest, holdingCost: Number((opts && opts.holdingCost) || 0), signals: Array.isArray(_src.signals) ? _src.signals : [], trades: Array.isArray(_src.trades) ? _src.trades : [] };
          window.__hzV26ActiveStock = _v26Detail;
          window.dispatchEvent(new CustomEvent("haozi:v26-stock-active", { detail: _v26Detail }));
        }
      } catch (_) {}
      const res = origMount.apply(this, arguments);
      try {
        if (_v26Bars.length >= 12) {
          const secid = _v26Secid;
          const name = _v26Name;
          const ins = computePurifiedInsight(_v26Bars, secid, name, _v26Latest);
          if (ins) {
            lastInsight = ins;
            if (ins.secid) insightCache.set(ins.secid, ins);
            renderQuoteAdviceUI(ins);
          }
        } else if (lastInsight) {
          renderQuoteAdviceUI(lastInsight);
        }
      } catch (_) {}
      return res;
    };
    const origUpdateLivePrice = typeof origGauge.updateLivePrice === "function" ? origGauge.updateLivePrice.bind(origGauge) : null;
    const wrappedUpdateLivePrice = function (px, secid) {
      const r = origUpdateLivePrice ? origUpdateLivePrice(px, secid) : undefined;
      try {
        if (lastInsight && (!secid || toSecid(secid) === lastInsight.secid)) {
          renderQuoteAdviceUI(lastInsight);
        }
      } catch (_) {}
      return r;
    };
    const patchObj = { mount: wrappedMount, __hzpV3Wrapped: true };
    if (origUpdateLivePrice) patchObj.updateLivePrice = wrappedUpdateLivePrice;
    try {
      if (Object.isFrozen(origGauge) || !Object.isExtensible(origGauge)) {
        window.HaoziAltitudeGauge = Object.assign({}, origGauge, patchObj);
      } else {
        Object.assign(origGauge, patchObj);
      }
    } catch (_) {
      window.HaoziAltitudeGauge = Object.assign({}, origGauge, patchObj);
    }
  }


  /* ---------- 5B. Cross-Sectional Pool Leader Ranking (Watchlist & Trend Radar) ---------- */
  const poolRankMap = new Map();
  let poolRankLoading = false;
  let radarLeaderActive = false;
  let radarNoRiskActive = false;

  function getPoolRankScore(secid) {
    const sid = toSecid(secid);
    const it = poolRankMap.get(sid);
    return it && Number.isFinite(it.composite_score) ? it.composite_score : -999;
  }

  function getPoolItem(secid) {
    return poolRankMap.get(toSecid(secid)) || null;
  }

  function makePoolBadgeHtml(it) {
    if (!it) return "";
    const parts = [];
    if (it.has_high_risk_ann) {
      parts.push('<span class="hzp-wl-badge tone-risk" title="' + esc((it.ann_risk_tag || "高敏公告") + "：" + (it.ann_title || "")) + '">⚠公告</span>');
    }
    const alphaTxt = Number.isFinite(it.alpha_ret_20d) ? (" " + fmtSignedPct(it.alpha_ret_20d)) : "";
    const label = it.leader_tag === "真龙头" ? ("#" + it.pool_rank + " 真龙头" + alphaTxt) : (it.leader_tag + (it.leader_tag === "真走强" ? alphaTxt : ""));
    parts.push(
      '<span class="hzp-wl-badge tone-' + esc(it.leader_tone || "neutral") + '" title="近20日剥离大盘/风格后自身净超额 ' + esc(fmtSignedPct(it.alpha_ret_20d)) + '（同池排名 #' + it.pool_rank + '）">' +
      esc(label) + "</span>"
    );
    return parts.join("");
  }

  function decorateWatchlistDom() {
    if (!poolRankMap.size) return;
    // Windows watchlist items
    document.querySelectorAll("#watchlist .watch-item[data-secid]").forEach(function (el) {
      const sid = toSecid(el.dataset.secid);
      const it = poolRankMap.get(sid);
      let slot = el.querySelector(".hzp-wl-slot");
      if (!it) { if (slot) slot.remove(); return; }
      if (!slot) {
        slot = document.createElement("div");
        slot.className = "hzp-wl-slot";
        const host = el.querySelector(".watch-type") || el.querySelector(".watch-name") || el;
        host.appendChild(slot);
      }
      slot.innerHTML = makePoolBadgeHtml(it);
    });
    // iOS watchlist items
    document.querySelectorAll("#watchListBox [data-secid]").forEach(function (el) {
      const sid = toSecid(el.dataset.secid);
      const it = poolRankMap.get(sid);
      let slot = el.querySelector(".hzp-wl-slot");
      if (!it) { if (slot) slot.remove(); return; }
      if (!slot) {
        slot = document.createElement("div");
        slot.className = "hzp-wl-slot";
        const host = el.querySelector(".wgc-sub, .watch-sub, .wl-sub, .wl-info") || el;
        host.appendChild(slot);
      }
      slot.innerHTML = makePoolBadgeHtml(it);
    });
  }

  function decorateAndSortRadarDom() {
    const view = document.getElementById("poolScanView");
    if (!view) return;
    const cards = Array.from(view.querySelectorAll("[data-secid]")).filter(function (el) {
      return !el.closest("#poolFilterBar") && el.offsetParent !== null || el.dataset.hzpHiddenByRisk === "1";
    });
    if (!cards.length) return;
    const parentGroups = new Map();
    cards.forEach(function (card) {
      const sid = toSecid(card.dataset.secid);
      const it = poolRankMap.get(sid);
      if (it) {
        let slot = card.querySelector(".hzp-radar-slot");
        if (!slot) {
          slot = document.createElement("div");
          slot.className = "hzp-radar-slot";
          const hd = card.querySelector(".pool-card-head, .card-head, header") || card.firstElementChild || card;
          hd.appendChild(slot);
        }
        slot.innerHTML = makePoolBadgeHtml(it);
      }
      if (radarNoRiskActive && it && it.has_high_risk_ann) {
        card.style.display = "none";
        card.dataset.hzpHiddenByRisk = "1";
      } else if (card.dataset.hzpHiddenByRisk === "1") {
        card.style.display = "";
        delete card.dataset.hzpHiddenByRisk;
      }
      if (radarLeaderActive && card.parentElement) {
        if (!parentGroups.has(card.parentElement)) parentGroups.set(card.parentElement, []);
        parentGroups.get(card.parentElement).push(card);
      }
    });
    if (radarLeaderActive) {
      parentGroups.forEach(function (list, parent) {
        if (list.length < 2) return;
        list.sort(function (a, b) {
          return getPoolRankScore(b.dataset.secid) - getPoolRankScore(a.dataset.secid);
        });
        list.forEach(function (node) { parent.appendChild(node); });
      });
    }
  }

  function refreshPoolRank(secids, opts) {
    const origin = getBackendOrigin();
    if (IS_IOS && !origin) return Promise.resolve(null);
    if (poolRankLoading && !(opts && opts.force)) return Promise.resolve(null);
    poolRankLoading = true;
    const qs = [];
    if (Array.isArray(secids) && secids.length) {
      qs.push("secids=" + encodeURIComponent(secids.slice(0, 60).join(",")));
    }
    if (opts && opts.force) qs.push("force=1");
    const url = origin + "/api/purify/rank_pool" + (qs.length ? "?" + qs.join("&") : "");
    return fetch(url, { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (res) {
        if (!res || !res.ok || !Array.isArray(res.items)) return res;
        res.items.forEach(function (it) {
          if (it && it.secid) poolRankMap.set(toSecid(it.secid), it);
        });
        decorateWatchlistDom();
        decorateAndSortRadarDom();
        if (typeof window.__hzRenderWatchlist === "function") {
          try { window.__hzRenderWatchlist(); } catch (_) {}
          requestAnimationFrame(decorateWatchlistDom);
        }
        return res;
      })
      .catch(function () { return null; })
      .finally(function () { poolRankLoading = false; });
  }

  function ensureRadarLeaderTools() {
    // Windows Trend Radar filter bar
    const bar = document.getElementById("poolFilterBar");
    if (bar && bar.parentElement && !document.getElementById("hzpRadarLeaderBtn")) {
      let wrap = document.getElementById("hzpRadarTools");
      if (!wrap) {
        wrap = document.createElement("div");
        wrap.id = "hzpRadarTools";
        wrap.className = "hzp-radar-tools";
        bar.insertAdjacentElement("afterend", wrap);
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "hzpRadarLeaderBtn";
      btn.className = "hzp-radar-pill";
      btn.title = "同池横向剥离大盘与板块风口，一键按自身独立强弱筛出真龙头";
      btn.textContent = "去风口找真龙头";
      btn.addEventListener("click", function () {
        radarLeaderActive = !radarLeaderActive;
        btn.classList.toggle("active", radarLeaderActive);
        const view = document.getElementById("poolScanView");
        const sids = view ? Array.from(view.querySelectorAll("[data-secid]")).map(function (n) { return n.dataset.secid; }).filter(Boolean) : [];
        if (radarLeaderActive && sids.length) {
          btn.textContent = "净水排序中…";
          refreshPoolRank(sids).finally(function () {
            btn.textContent = "真龙头已排 ✓";
            decorateAndSortRadarDom();
          });
        } else {
          btn.textContent = "去风口找真龙头";
          decorateAndSortRadarDom();
        }
      });
      bar.appendChild(btn);

      const riskBtn = document.createElement("button");
      riskBtn.type = "button";
      riskBtn.id = "hzpRadarNoRiskBtn";
      riskBtn.className = "hzp-radar-pill";
      riskBtn.title = "自动隐藏近 7 天有减持/预亏/问询/停牌等高敏公告的标的";
      riskBtn.textContent = "排雷";
      riskBtn.addEventListener("click", function () {
        radarNoRiskActive = !radarNoRiskActive;
        riskBtn.classList.toggle("active", radarNoRiskActive);
        decorateAndSortRadarDom();
      });
      wrap.appendChild(riskBtn);
    }

    // iOS Watchlist group bar
    const iosBar = document.getElementById("watchGrpBar");
    if (IS_IOS && iosBar && !document.getElementById("hzpIosLeaderBtn")) {
      const ibtn = document.createElement("button");
      ibtn.type = "button";
      ibtn.id = "hzpIosLeaderBtn";
      ibtn.className = "hzp-ios-leader-pill";
      ibtn.textContent = "真龙头排序";
      ibtn.addEventListener("click", function () {
        const box = document.getElementById("watchListBox");
        const sids = box ? Array.from(box.querySelectorAll("[data-secid]")).map(function (n) { return n.dataset.secid; }).filter(Boolean) : [];
        ibtn.classList.toggle("active");
        const on = ibtn.classList.contains("active");
        if (on) {
          ibtn.textContent = "排序中…";
          refreshPoolRank(sids).finally(function () {
            ibtn.textContent = "真龙头 ✓";
            if (box) {
              const items = Array.from(box.querySelectorAll(":scope > [data-secid]"));
              items.sort(function (a, b) { return getPoolRankScore(b.dataset.secid) - getPoolRankScore(a.dataset.secid); });
              items.forEach(function (n) { box.appendChild(n); });
            }
          });
        } else {
          ibtn.textContent = "真龙头排序";
        }
      });
      iosBar.appendChild(ibtn);
    }
  }


  /* ---------- 5C. Round 3: Tradability Calibration Badge & Portfolio Wind-Tunnel Health Strip ---------- */
  function renderTradabilityBadge(cal) {
    if (!cal || !cal.badge) return;
    const target = document.getElementById("tradesSubtitle") || document.getElementById("tradesFoot");
    if (!target || !target.parentElement) return;
    let badge = document.getElementById("hzpTradabilityPill");
    if (!badge) {
      badge = document.createElement("span");
      badge.id = "hzpTradabilityPill";
      target.insertAdjacentElement("afterend", badge);
    }
    badge.className = "hzp-trad-pill " + (cal.all_tradable ? "tone-ok" : "tone-warn");
    badge.title = cal.detail || cal.badge;
    badge.textContent = cal.badge;
  }

  function renderPortfolioExposureStrip(pe) {
    const host =
      document.getElementById("v15HoldingsRoot") ||
      document.getElementById("autopilotView") ||
      document.getElementById("hzHoldHealthBar") ||
      document.getElementById("apHoldSection");
    if (!host || !pe || !pe.count) return;
    let bar = document.getElementById("hzpPortExposureBar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "hzpPortExposureBar";
      host.insertBefore(bar, host.firstChild);
    }
    const isOpen = bar.dataset.hzpOpen === "1";
    bar.className = "hzp-port-exp tone-" + esc(pe.risk_tone || "neutral") + (isOpen ? " is-open" : "");
    const rowsHtml = (pe.items || []).slice(0, 12).map(function (it) {
      const riskChip = it.risk_ann_tag ? '<span class="hzp-wl-badge tone-risk">⚠' + esc(it.risk_ann_tag) + "</span>" : "";
      return (
        '<div class="hzp-port-row" data-hzp-jump="' + esc(it.secid) + '">' +
          '<span class="hzp-port-code">' + esc(it.code) + " · " + esc(it.board_group) + "</span>" +
          '<span class="hzp-port-meta">风口占比 <b>' + esc(it.r2_pct) + '%</b> · 独立超额 <b>' + esc(fmtSignedPct(it.pure_alpha_20d)) + "</b></span>" +
          '<span class="hzp-port-tags">' + riskChip + '<span class="hzp-wl-badge tone-' + esc(it.strength_tone || "neutral") + '">' + esc(it.strength_tag) + "</span></span>" +
        "</div>"
      );
    }).join("");
    bar.innerHTML =
      '<div class="hzp-port-head" role="button" tabindex="0" data-hzp-toggle-port="1">' +
        '<div class="hzp-port-head-left">' +
          '<span class="hzp-port-tag">组合风口体检 · ' + esc(pe.co_movement_risk) + "</span>" +
          '<span class="hzp-port-diag">' + esc(pe.plain_diagnosis) + "</span>" +
        "</div>" +
        '<span class="hzp-port-caret" aria-hidden="true">' + (isOpen ? "收起 ▴" : "明细 ▾") + "</span>" +
      "</div>" +
      '<div class="hzp-port-body">' + rowsHtml + "</div>";
  }

  function refreshPortfolioExposure(force) {
    const origin = getBackendOrigin();
    if (IS_IOS && !origin) return Promise.resolve(null);
    if (portExposureLoading && !force) return Promise.resolve(null);
    const host =
      document.getElementById("v15HoldingsRoot") ||
      document.getElementById("autopilotView") ||
      document.getElementById("hzHoldHealthBar") ||
      document.getElementById("apHoldSection");
    if (!host) return Promise.resolve(null);
    portExposureLoading = true;
    const qs = force ? "?force=1" : "";
    const url = origin + "/api/purify/portfolio_exposure" + qs;
    return fetch(url, { cache: "no-store" })
      .then(function (r) {
        if (r.ok) return r.json();
        if (r.status === 404) {
          return fetch(origin + "/api/purify/exposure_matrix" + qs, { cache: "no-store" }).then(function (r2) { return r2.ok ? r2.json() : null; });
        }
        return null;
      })
      .then(function (res) {
        if (res && res.ok && res.count > 0) {
          lastPortExposure = res;
          renderPortfolioExposureStrip(res);
        }
        return res;
      })
      .catch(function () { return null; })
      .finally(function () { portExposureLoading = false; });
  }

  window.HaoziPurify = {
    getPoolRankScore: getPoolRankScore,
    getPoolItem: getPoolItem,
    refreshPoolRank: refreshPoolRank,
    decorateWatchlist: decorateWatchlistDom,
    decorateRadar: decorateAndSortRadarDom,
    refreshPortfolioExposure: refreshPortfolioExposure,
  };

  /* ---------- 6. Event Delegation, iOS LAN Auto-Sync & Skin Sync ---------- */
  document.addEventListener("click", function (ev) {
    const t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('[data-hzp-open-pulse="1"]')) { openPulseDrawer(); return; }
    if (t.closest('[data-hzp-open-pop="1"]')) { openPurifyPopover(lastInsight); return; }
    if (t.closest('[data-hzp-toggle-port="1"]')) {
      const bar = document.getElementById("hzpPortExposureBar");
      if (bar) {
        const nextOpen = bar.dataset.hzpOpen !== "1";
        bar.dataset.hzpOpen = nextOpen ? "1" : "0";
        bar.classList.toggle("is-open", nextOpen);
        const caret = bar.querySelector(".hzp-port-caret");
        if (caret) caret.textContent = nextOpen ? "收起 ▴" : "明细 ▾";
      }
      return;
    }
    const quadHd = t.closest(".hzp-quad-collapsible .hz-alt-quad-head, .hzp-quad-collapsible .ios-alt-quad-hd");
    if (quadHd) {
      const box = quadHd.closest(".hzp-quad-collapsible");
      if (box) {
        const willOpen = box.classList.contains("is-collapsed");
        box.classList.toggle("is-collapsed", !willOpen);
        box.dataset.hzpQuadOpen = willOpen ? "1" : "0";
      }
      return;
    }
    const tabBtn = t.closest("[data-hzp-ptab]");
    if (tabBtn) { pulseTab = tabBtn.getAttribute("data-hzp-ptab") || "limit_up"; renderPulseDrawerBody(); return; }
    const row = t.closest("[data-hzp-jump]");
    if (row) navigateToStock(row.getAttribute("data-hzp-jump"), row.getAttribute("data-hzp-name"));
  });

  // iOS LAN Auto-Sync listener: pull fresh Windows pulse & unlock PC Multi-OLS purify!
  window.addEventListener("haozi:lan-sync-status", function (ev) {
    const d = ev && ev.detail;
    if (!d || !d.connected || !d.connectedUrl) return;
    const cleanUrl = String(d.connectedUrl).replace(/\/+$/, "");
    if (cleanUrl && cleanUrl !== pcLanUrl) {
      pcLanUrl = cleanUrl;
      try { localStorage.setItem(LAN_URL_KEY, pcLanUrl); } catch (_) {}
      loadPulseData(true);
      if (lastInsight && lastInsight.secid) {
        fetchServerPurifyInsight(lastInsight.secid, lastAltitudeCtx && lastAltitudeCtx.latest);
      }
    }
  });

  function onThemeChange() { reapplyTrackedCharts(); }

  function watchSkinChanges() {
    try {
      const mo = new MutationObserver(function () { onThemeChange(); });
      mo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-v91-scheme", "data-oled", "class"],
      });
    } catch (_) {}
  }

  function boot() {
    installEchartsHook();
    installAltitudeHook();
    ensureTopbarPulseEntry();
    loadPulseData(false);

    window.addEventListener("haozi:win-skin-changed", onThemeChange);
    window.addEventListener("haozi:skin-changed", onThemeChange);
    window.addEventListener("lens-palette", onThemeChange);

    try {
      const mo = new MutationObserver(onThemeChange);
      mo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-v91-scheme", "data-color", "data-color-mode", "data-oled", "class"],
      });
    } catch (_) {}

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        const pop = document.getElementById("hzpPopoverBackdrop");
        if (pop && !pop.hidden) pop.hidden = true;
      }
    });

    const wlSel = document.getElementById("watchlistSortMode");
    if (wlSel && !wlSel.dataset.hzpBound) {
      wlSel.dataset.hzpBound = "1";
      wlSel.addEventListener("change", function () {
        if (wlSel.value === "purify_leader") {
          refreshPoolRank(null);
        } else {
          requestAnimationFrame(decorateWatchlistDom);
        }
      });
    }

    setTimeout(function () {
      installEchartsHook();
      installAltitudeHook();
      ensureTopbarPulseEntry();
      ensureRadarLeaderTools();
      if (!IS_IOS) refreshPoolRank(null);
    }, 900);

    // Light periodic check (guarded by visibility + backoff to avoid 404 storm)
    let _hzPortExpFailTs = 0;
    let _hzPortExpOkTs = 0;
    let _hzPortExpLastSig = "";
    if (window.__hzPurifyPollTimer) { try { clearInterval(window.__hzPurifyPollTimer); } catch (_) {} }
    window.__hzPurifyPollTimer = setInterval(function () {
      if (typeof document !== "undefined" && document.hidden) return;
      ensureRadarLeaderTools();
      if (poolRankMap.size) decorateWatchlistDom();
      const _nowMs = Date.now();
      if (lastPortExposure) {
        const _sig = String(lastPortExposure.as_of || lastPortExposure.ts || "") + "|" + String(lastPortExposure.total_exposure_pct ?? "");
        if (_sig !== _hzPortExpLastSig) {
          _hzPortExpLastSig = _sig;
          renderPortfolioExposureStrip(lastPortExposure);
        }
      }
      const _dueRefresh = !lastPortExposure ? (_nowMs - _hzPortExpFailTs > 30000) : (_nowMs - _hzPortExpOkTs > 45000 && _nowMs - _hzPortExpFailTs > 30000);
      if ((!IS_IOS || pcLanUrl) && _dueRefresh) {
        refreshPortfolioExposure(false).then(function (res) {
          if (res) _hzPortExpOkTs = Date.now();
          else _hzPortExpFailTs = Date.now();
        });
      }
    }, 2500);
  }

  // v26.6: Dual-platform ECharts Intraday Legend Bar & Line Polish (enhances iOS without touching ios_app.js)
  (function installIntradayPolishHook() {
    if (typeof window === "undefined" || window.__hzIosIntradayUpgraded) return;
    const isIosEnv = Boolean(document.getElementById("iosTopbar") || /iPhone|iPad|iPod/i.test(navigator.userAgent || ""));
    if (!isIosEnv) return;
    function patchEcharts() {
      if (!window.echarts || typeof window.echarts.init !== "function" || window.echarts.__hzV26IntradayPatched) return;
      window.echarts.__hzV26IntradayPatched = true;
      window.__hzIosIntradayUpgraded = true;
      const origInit = window.echarts.init;
      window.echarts.init = function () {
        const inst = origInit.apply(this, arguments);
        if (inst && typeof inst.setOption === "function" && !inst.__hzV26SetOptWrapped) {
          inst.__hzV26SetOptWrapped = true;
          const origSetOpt = inst.setOption.bind(inst);
          inst.setOption = function (opt, ...rest) {
            try {
              if (opt && Array.isArray(opt.series)) {
                const hasPrice = opt.series.some((s) => s && (s.name === "分时" || s.name === "现价"));
                const hasAvg = opt.series.some((s) => s && s.name === "均价");
                if (hasPrice && hasAvg) {
                  const legendItems = [];
                  opt.series.forEach((s) => {
                    if (!s || !s.name || s.type !== "line") return;
                    if (s.name === "分时" || s.name === "现价") {
                      s.smooth = 0.12;
                      s.lineStyle = Object.assign({}, s.lineStyle, { width: 2.2, cap: "round", join: "round" });
                      legendItems.push({ name: s.name, itemStyle: { color: (s.itemStyle && s.itemStyle.color) || "#ef4444" } });
                    } else if (s.name === "均价") {
                      s.smooth = 0.18;
                      s.lineStyle = Object.assign({}, s.lineStyle, { width: 1.75, opacity: 0.96, cap: "round" });
                      legendItems.push({ name: s.name, itemStyle: { color: (s.lineStyle && s.lineStyle.color) || "#f5c56b" } });
                    } else if (s.name === "分时15均") {
                      s.smooth = 0.24;
                      s.lineStyle = Object.assign({}, s.lineStyle, { width: 1.35, color: "#b794f4", type: [4, 3], opacity: 0.78 });
                      legendItems.push({ name: s.name, itemStyle: { color: "#b794f4" } });
                    } else {
                      s.smooth = 0.18;
                      s.lineStyle = Object.assign({}, s.lineStyle, { width: 1.35, type: [2, 3], opacity: 0.88 });
                      legendItems.push({ name: s.name, itemStyle: { color: (s.lineStyle && s.lineStyle.color) || "#60a5fa" } });
                    }
                  });
                  if (legendItems.length && !opt.legend) {
                    opt.legend = {
                      show: true, top: 2, left: 10, right: 10,
                      itemWidth: 12, itemHeight: 3, itemGap: 12, icon: "roundRect", selectedMode: true,
                      textStyle: { color: "#e2e8f0", fontSize: 11.5, fontWeight: 500 },
                      data: legendItems,
                    };
                    if (Array.isArray(opt.grid) && opt.grid[0] && (typeof opt.grid[0].top === "number" ? opt.grid[0].top < 28 : true)) {
                      opt.grid[0] = Object.assign({}, opt.grid[0], { top: 30 });
                    }
                  }
                }
              }
            } catch (_) {}
            return origSetOpt(opt, ...rest);
          };
        }
        return inst;
      };
    }
    patchEcharts();
    document.addEventListener("DOMContentLoaded", patchEcharts, { once: true });
  })();

  if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
