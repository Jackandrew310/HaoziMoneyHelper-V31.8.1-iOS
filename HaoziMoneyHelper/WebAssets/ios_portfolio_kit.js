/* ============================================================================
 * @MODULE: ios_portfolio_kit.js — Haozi Money Helper v25.3.1 持仓诊断与券商交割单套件
 * @RESPONSIBILITY:
 *   1. 提供组合相关性/集中度诊断（computePortfolioDiagnostics）与 ATR 仓位风控测算。
 *   2. 实现价格告警规则评估（evaluatePriceAlerts）、券商 CSV 解析（parseBrokerCsv）与滑点归因。
 * @DO_NOT_DELETE:
 *   - 采用 createHaoziPortfolioKit(deps) 显式依赖注入，与 ios_engine.js 共享汇率与价格精度函数。
 *   - parseBrokerCsv 对多券商编码/分隔符的容错逻辑不可删除，避免导入交割单失败。
 *   - Build Gate 红线：纯计算工具模块，严禁操作 DOM 或使用全局子树监听。
 * @TROUBLESHOOTING:
 *   - 券商 CSV 导入乱码或错列：检查 _splitCsvLine 分隔符识别与表头别名映射。
 *   - 仓位建议股数异常：核查 computeAtrRiskSizing 的 100 股手数取整与 A/港/美股币种换算。
 * ============================================================================ */
/**
 * 浩子搞钱助手 iOS — Portfolio Diagnostics, ATR Risk Sizing, Price Alerts & Broker CSV Kit (v25.3.1)
 * Modularized from ios_engine.js with explicit dependency injection.
 */
(function (root) {
  "use strict";

  function createHaoziPortfolioKit(deps) {
    const {
      parseSecid,
      inferMeta,
      fxRateToCny,
      currencyOfSecid,
      roundAdaptivePrice,
      fmtAdaptivePrice,
      toPosNum,
      getBuiltinStocks,
    } = deps || {};

  function _stripMktPrefix(raw) {
    const s0 = String(raw || "").trim();
    const dotIdx = s0.indexOf(".");
    if (dotIdx > 0) {
      const pfx = s0.slice(0, dotIdx).toLowerCase();
      if (["0", "1", "100", "105", "106", "107", "116", "124", "128", "crypto"].includes(pfx)) {
        return s0.slice(dotIdx + 1);
      }
    }
    return s0;
  }

  function resolveHoldingSector(item) {
    const raw = (item && typeof item === "object")
      ? String(item.sector || item.industry || item.board || item.theme || "").trim()
      : "";
    if (raw && raw !== "未知" && raw !== "--" && raw !== "沪市" && raw !== "深市" && raw !== "京市") {
      return raw;
    }
    const rawId = (item && typeof item === "object")
      ? String(item.secid || item.code || "").trim()
      : String(item || "").trim();
    if (!rawId) return "其他";
    const parsed = parseSecid(rawId);
    const sid = parsed.secid || rawId;
    const cd = parsed.code || _stripMktPrefix(sid);
    const known = (typeof getBuiltinStocks === "function" ? getBuiltinStocks() : []).find((s) => s.secid === sid) || (typeof getBuiltinStocks === "function" ? getBuiltinStocks() : []).find((s) => s.code === cd && parseSecid(s.secid).region === parsed.region);
    if (known && known.sector) return known.sector;
    const meta = inferMeta(sid, (item && typeof item === "object") ? item : {});
    if (meta && meta.sector && !["沪市", "深市", "京市"].includes(meta.sector)) {
      return meta.sector;
    }
    if (parsed.region === "HK" || /^(116|124|128)\./.test(sid) || /^\d{5}$/.test(cd)) return "港股";
    if (parsed.region === "US") return "美股";
    if (parsed.region === "CRYPTO") return "加密货币";
    if (/^\d{6}$/.test(cd)) {
      if (/^(688|689)/.test(cd)) return "科创板";
      if (/^30/.test(cd)) return "创业板";
      if (/^(43|83|87|88|920)/.test(cd)) return "北交所";
      if (/^(50|51|56|58|15|16)/.test(cd)) return "场内ETF";
    }
    return "A股主板";
  }

  function _extractKlineBars(klineMap, secid, code) {
    if (!klineMap || typeof klineMap !== "object") return [];
    const cands = [secid, code];
    if (secid && secid.includes(".")) cands.push(_stripMktPrefix(secid));
    for (const k of cands) {
      if (!k) continue;
      const v = (klineMap instanceof Map) ? klineMap.get(k) : klineMap[k];
      if (Array.isArray(v)) return v;
      if (v && typeof v === "object" && Array.isArray(v.bars)) return v.bars;
    }
    if (klineMap instanceof Map) {
      for (const [k, v] of klineMap.entries()) {
        if (typeof k === "string" && ((secid && k.endsWith("|" + secid)) || (code && k.endsWith("." + code)))) {
          if (Array.isArray(v)) return v;
          if (v && typeof v === "object" && Array.isArray(v.bars)) return v.bars;
        }
      }
    }
    return [];
  }

  function _dailyReturnMap(bars) {
    const map = new Map();
    if (!Array.isArray(bars) || bars.length < 2) return map;
    const clean = [];
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (!b || typeof b !== "object") continue;
      const dt = String(b.date || "").slice(0, 10);
      const cl = Number(b.close);
      if (dt.length >= 10 && Number.isFinite(cl) && cl > 0) {
        clean.push({ date: dt, close: cl });
      }
    }
    const tail = clean.length > 65 ? clean.slice(-65) : clean;
    for (let i = 1; i < tail.length; i++) {
      const prev = tail[i - 1].close;
      const cur = tail[i].close;
      if (prev > 0 && cur > 0) {
        map.set(tail[i].date, (cur - prev) / prev);
      }
    }
    return map;
  }

  function _pearsonCorr(xs, ys) {
    const n = Math.min(xs.length, ys.length);
    if (n < 10) return null;
    let sx = 0, sy = 0;
    for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
    const mx = sx / n, my = sy / n;
    let num = 0, vx = 0, vy = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - mx;
      const dy = ys[i] - my;
      num += dx * dy;
      vx += dx * dx;
      vy += dy * dy;
    }
    const den = Math.sqrt(vx * vy);
    if (!(den > 1e-12)) return null;
    return Math.max(-1, Math.min(1, num / den));
  }

  function computePortfolioDiagnostics(holdings, klineMap) {
    const list = Array.isArray(holdings) ? holdings.filter((h) => h && typeof h === "object") : [];
    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const round4 = (v) => Math.round((Number(v) || 0) * 10000) / 10000;

    const normItems = [];
    let totalMv = 0;
    for (const h of list) {
      const sidRaw = String(h.secid || h.code || "").trim();
      if (!sidRaw) continue;
      const parsed = parseSecid(sidRaw);
      const sid = parsed.secid || sidRaw;
      const cd = String(h.code || parsed.code || _stripMktPrefix(sid)).trim();
      const nm = String(h.name || cd);
      const sector = resolveHoldingSector(h);
      let mv = Number(h.market_value);
      if (!Number.isFinite(mv) || mv <= 0) {
        const sh = Number(h.shares || 0);
        const px = Number(h.price || h.current_price || h.entry_price || h.avg_cost || 0);
        const fx = toPosNum(h.fx_rate, fxRateToCny(h.currency || currencyOfSecid(sid, parsed.region)));
        mv = (sh > 0 && px > 0) ? (sh * px * fx) : 0;
      }
      if (!(mv > 0)) continue;
      totalMv += mv;
      normItems.push({ secid: sid, code: cd, name: nm, sector, market_value: mv });
    }

    const sectorAgg = new Map();
    for (const it of normItems) {
      const entry = sectorAgg.get(it.sector) || { sector: it.sector, market_value: 0, count: 0, codes: [], names: [] };
      entry.market_value += it.market_value;
      entry.count += 1;
      entry.codes.push(it.code);
      entry.names.push(it.name);
      sectorAgg.set(it.sector, entry);
    }

    const sectorBreakdown = Array.from(sectorAgg.values()).map((s) => ({
      sector: s.sector,
      market_value: round2(s.market_value),
      weight_pct: totalMv > 0 ? round2((s.market_value / totalMv) * 100) : 0,
      count: s.count,
      codes: s.codes,
      names: s.names,
    })).sort((a, b) => b.weight_pct - a.weight_pct || b.market_value - a.market_value);

    const maxSectorPct = sectorBreakdown.length ? sectorBreakdown[0].weight_pct : 0;
    const concentrationWarn = maxSectorPct > 40;
    const concentrationMessage = concentrationWarn
      ? `行业集中度偏高：「${sectorBreakdown[0].sector}」占比 ${maxSectorPct.toFixed(1)}%（超过 40% 警戒线），建议分散配置降低单一行业回撤风险。`
      : (sectorBreakdown.length ? `行业分布可控，最大单一行业「${sectorBreakdown[0].sector}」占比 ${maxSectorPct.toFixed(1)}%。` : "当前空仓，无行业集中度风险。");

    const retMaps = normItems.map((it) => ({
      item: it,
      rets: _dailyReturnMap(_extractKlineBars(klineMap, it.secid, it.code)),
    }));

    const highCorrPairs = [];
    const allCorrs = [];
    for (let i = 0; i < retMaps.length; i++) {
      for (let j = i + 1; j < retMaps.length; j++) {
        const a = retMaps[i], b = retMaps[j];
        if (!a.rets.size || !b.rets.size) continue;
        const commonDates = [];
        for (const dt of a.rets.keys()) {
          if (b.rets.has(dt)) commonDates.push(dt);
        }
        commonDates.sort();
        const winDates = commonDates.length > 60 ? commonDates.slice(-60) : commonDates;
        if (winDates.length < 10) continue;
        const xs = winDates.map((d) => a.rets.get(d));
        const ys = winDates.map((d) => b.rets.get(d));
        const r = _pearsonCorr(xs, ys);
        if (r === null) continue;
        const r4 = round4(r);
        allCorrs.push(r4);
        if (r4 >= 0.75) {
          highCorrPairs.push({
            secid_a: a.item.secid,
            code_a: a.item.code,
            name_a: a.item.name,
            secid_b: b.item.secid,
            code_b: b.item.code,
            name_b: b.item.name,
            corr: r4,
            overlap_days: winDates.length,
          });
        }
      }
    }
    highCorrPairs.sort((a, b) => b.corr - a.corr);

    const avgPairwiseCorr = allCorrs.length
      ? round4(allCorrs.reduce((s, v) => s + v, 0) / allCorrs.length)
      : null;

    let diversificationScore = 100;
    if (normItems.length === 1) {
      diversificationScore = 30;
    } else if (normItems.length > 1) {
      const hhi = sectorBreakdown.reduce((s, x) => s + Math.pow((x.weight_pct || 0) / 100, 2), 0);
      const sectorPenalty = Math.max(0, (hhi - 0.20) * 65);
      const concPenalty = maxSectorPct > 40 ? Math.min(25, (maxSectorPct - 40) * 0.5) : 0;
      const totalPairs = Math.max(1, (normItems.length * (normItems.length - 1)) / 2);
      const highCorrRatio = highCorrPairs.length / totalPairs;
      const corrPenalty = (highCorrRatio * 30) + (avgPairwiseCorr !== null && avgPairwiseCorr > 0.5 ? (avgPairwiseCorr - 0.5) * 25 : 0);
      diversificationScore = Math.max(0, Math.min(100, Math.round(100 - sectorPenalty - concPenalty - corrPenalty)));
    }

    return {
      holdings_count: normItems.length,
      total_market_value: round2(totalMv),
      sector_breakdown: sectorBreakdown,
      max_sector_pct: maxSectorPct,
      concentration_warn: concentrationWarn,
      concentration_message: concentrationMessage,
      high_corr_pairs: highCorrPairs,
      avg_pairwise_corr: avgPairwiseCorr,
      corr_pairs_checked: allCorrs.length,
      diversification_score: diversificationScore,
    };
  }

  function computeAtrRiskSizing(totalEquity, entryPrice, stopPrice, secid, riskPct = 0.01, opts = null) {
    const eq = Number(totalEquity);
    const ep = Number(entryPrice);
    const sp = Number(stopPrice);
    const metaHint = (secid && typeof secid === "object") ? secid : ((opts && typeof opts === "object") ? opts : {});
    const sidStr = (secid && typeof secid === "object")
      ? String(secid.secid || secid.code || "").trim()
      : String(secid || metaHint.secid || metaHint.code || "").trim();
    let parsed = sidStr ? parseSecid(sidStr) : { secid: "", region: "" };
    if (!parsed || !parsed.region || parsed.region === "UNKNOWN") {
      const hintRegion = String(metaHint.region || "").trim().toUpperCase();
      const hintCcy = String(metaHint.currency || "").trim().toUpperCase();
      const inferredRegion = hintRegion || (hintCcy === "HKD" ? "HK" : (hintCcy === "USD" ? "US" : "CN"));
      parsed = { secid: parsed && parsed.secid ? parsed.secid : sidStr, region: inferredRegion };
    }
    const normSid = parsed.secid || sidStr;
    const currency = String(metaHint.currency || currencyOfSecid(normSid, parsed.region) || "CNY").trim().toUpperCase();
    const fxRate = toPosNum(metaHint.fx_rate, fxRateToCny(currency));
    const rpRaw = Number(riskPct);
    const effRiskPct = (Number.isFinite(rpRaw) && rpRaw > 0 && rpRaw <= 0.25) ? rpRaw : 0.01;
    const isCrypto = parsed.region === "CRYPTO";
    const isAShare = !isCrypto && currency === "CNY";
    const isHk = !isCrypto && (parsed.region === "HK" || currency === "HKD");
    const _atrCode = String(parsed.code || _stripMktPrefix(normSid) || "").replace(/^(?:sh|sz|bj)/i, "");
    const isCnCb = isAShare && /^\d{6}$/.test(_atrCode) && (_atrCode.startsWith("11") || _atrCode.startsWith("12"));
    const isStar = isAShare && /^68[89]\d{3}$/.test(_atrCode);
    const isBse = isAShare && /^(?:43|83|87|88|920)\d{3,4}$/.test(_atrCode);
    const _hkLotFn = (deps && typeof deps.getHkLotSize === "function") ? deps.getHkLotSize : ((typeof root !== "undefined" && root.HaoziQuant && typeof root.HaoziQuant.getHkLotSize === "function") ? root.HaoziQuant.getHkLotSize : ((typeof window !== "undefined" && window.HaoziQuant && typeof window.HaoziQuant.getHkLotSize === "function") ? window.HaoziQuant.getHkLotSize : null));
    const hkLot = isHk ? ((_hkLotFn ? _hkLotFn(_atrCode) : 100) || 100) : 1;
    const lotSize = isCrypto ? 0.0001 : (isCnCb ? 10 : ((isStar || isBse) ? 1 : (isAShare ? 100 : (isHk ? hkLot : 1))));
    const minShares = isCrypto ? 0.0001 : (isStar ? 200 : (isBse ? 100 : lotSize));
    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

    if (!Number.isFinite(eq) || eq <= 0 || !Number.isFinite(ep) || ep <= 0 || !Number.isFinite(sp) || sp <= 0 || ep <= sp) {
      return {
        read_only: true,
        valid: false,
        secid: normSid,
        currency,
        fx_rate: fxRate,
        total_equity: Number.isFinite(eq) ? round2(eq) : 0,
        risk_pct: effRiskPct,
        risk_budget_cny: (Number.isFinite(eq) && eq > 0) ? round2(eq * effRiskPct) : 0,
        entry_price: Number.isFinite(ep) ? roundAdaptivePrice(ep) : 0,
        stop_price: Number.isFinite(sp) ? roundAdaptivePrice(sp) : 0,
        lot_size: lotSize,
        suggested_shares: 0,
        est_amount_cny: 0,
        position_weight_pct: 0,
        actual_risk_cny: 0,
        reason: "参数不足或止损价不低于入场价，无法计算只读 ATR 风险预算",
      };
    }

    const riskBudgetCny = eq * effRiskPct;
    const riskPerShareLocal = ep - sp;
    const riskPerShareCny = riskPerShareLocal * fxRate;
    const rawShares = riskBudgetCny / riskPerShareCny;
    const maxAffordable = isCrypto
      ? Math.floor((eq / (ep * fxRate)) * 10000) / 10000
      : Math.floor((eq / (ep * fxRate)) / lotSize) * lotSize;
    const roundedShares = isCrypto
      ? Math.floor(rawShares * 10000) / 10000
      : Math.floor(rawShares / lotSize) * lotSize;
    const _candShares = Math.max(0, Math.min(roundedShares, maxAffordable));
    const suggestedShares = _candShares >= minShares ? _candShares : 0;
    const estAmountCny = round2(suggestedShares * ep * fxRate);
    const positionWeightPct = round2((estAmountCny / eq) * 100);
    const actualRiskCny = round2(suggestedShares * riskPerShareCny);
    const stopDistancePct = round2((riskPerShareLocal / ep) * 100);
    const unitLbl = isCrypto ? "枚" : (isCnCb ? "张" : "股");

    return {
      read_only: true,
      valid: true,
      secid: normSid,
      currency,
      fx_rate: fxRate,
      total_equity: round2(eq),
      risk_pct: effRiskPct,
      risk_budget_cny: round2(riskBudgetCny),
      entry_price: roundAdaptivePrice(ep),
      stop_price: roundAdaptivePrice(sp),
      risk_per_share_local: roundAdaptivePrice(riskPerShareLocal),
      risk_per_share_cny: roundAdaptivePrice(riskPerShareCny),
      stop_distance_pct: stopDistancePct,
      lot_size: lotSize,
      raw_shares: isCrypto ? (Math.floor(rawShares * 10000) / 10000) : Math.floor(rawShares),
      suggested_shares: suggestedShares,
      est_amount_cny: estAmountCny,
      position_weight_pct: positionWeightPct,
      actual_risk_cny: actualRiskCny,
      note: suggestedShares > 0
        ? `只读参考：按 ${(effRiskPct * 100).toFixed(1)}% 单笔风险预算（¥${round2(riskBudgetCny)}）建议上限 ${suggestedShares} ${unitLbl}（约占总资产 ${positionWeightPct.toFixed(1)}%）`
        : `只读参考：单手风险超出 ${(effRiskPct * 100).toFixed(1)}% 预算（¥${round2(riskBudgetCny)}），谨慎轻仓`,
    };
  }

  const PRICE_ALERT_CONDITIONS = [
    "price_above",
    "price_below",
    "ma20_pullback",
    "ma60_pullback",
    "vol_surge",
    "pct_change_above",
    "intraday_drop",
  ];

  function normalizePriceAlertCondition(rawCond) {
    const c = String(rawCond || "").trim().toLowerCase();
    const aliases = {
      price_above: "price_above", above: "price_above", gte: "price_above", break_above: "price_above",
      price_below: "price_below", below: "price_below", lte: "price_below", break_below: "price_below",
      ma20_pullback: "ma20_pullback", pullback_ma20: "ma20_pullback",
      ma60_pullback: "ma60_pullback", pullback_ma60: "ma60_pullback",
      vol_surge: "vol_surge", volume_surge: "vol_surge",
      pct_change_above: "pct_change_above", pct_up: "pct_change_above", change_up: "pct_change_above", pct_above: "pct_change_above", surge_above: "pct_change_above",
      intraday_drop: "intraday_drop", pct_down: "intraday_drop", pct_change_below: "intraday_drop", change_down: "intraday_drop", drop_below: "intraday_drop", pct_below: "intraday_drop",
    };
    return aliases[c] || "";
  }

  function _computeSmaTail(bars, period) {
    const n = Math.max(2, Math.min(250, Math.round(Number(period) || 20)));
    if (!Array.isArray(bars) || bars.length < n) return null;
    const closes = [];
    for (let i = 0; i < bars.length; i++) {
      const c = Number(bars[i] && bars[i].close);
      if (Number.isFinite(c) && c > 0) closes.push(c);
    }
    if (closes.length < n) return null;
    let sumCur = 0;
    for (let i = closes.length - n; i < closes.length; i++) sumCur += closes[i];
    const curMa = sumCur / n;
    let prevMa = null;
    let prevClose = null;
    if (closes.length >= n + 1) {
      let sumPrev = 0;
      for (let i = closes.length - n - 1; i < closes.length - 1; i++) sumPrev += closes[i];
      prevMa = sumPrev / n;
      prevClose = closes[closes.length - 2];
    }
    return { period: n, curMa, prevMa, prevClose, lastClose: closes[closes.length - 1] };
  }

  function evaluatePriceAlerts(rules, quotesMap, klineMap, nowMsInput) {
    const list = Array.isArray(rules) ? rules : [];
    const nowMs = (typeof nowMsInput === "number" && Number.isFinite(nowMsInput)) ? nowMsInput : Date.now();
    const triggered = [];
    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const round3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;

    for (const rule of list) {
      if (!rule || typeof rule !== "object" || rule.enabled === false) continue;
      const cond = normalizePriceAlertCondition(rule.condition || rule.condition_type || rule.rule_type || rule.type || rule.kind);
      if (!cond) continue;
      const rawThr = rule.threshold !== undefined ? rule.threshold : (rule.target_price !== undefined ? rule.target_price : (rule.target !== undefined ? rule.target : rule.value));
      const hasThr = rawThr !== undefined && rawThr !== null && String(rawThr).trim() !== "" && typeof rawThr !== "boolean";
      const thr = hasThr ? Number(rawThr) : null;
      if (hasThr && !Number.isFinite(thr)) continue;
      if ((cond === "price_above" || cond === "price_below") && !(thr > 0)) continue;

      const rawSid = String(rule.secid || rule.code || "").trim();
      if (!rawSid) continue;
      const parsed = parseSecid(rawSid);
      const sid = parsed.secid || rawSid;
      const cd = String(rule.code || parsed.code || _stripMktPrefix(sid)).trim();

      const rawCdMin = rule.cooldown_minutes;
      const hasCdMin = rawCdMin !== undefined && rawCdMin !== null && String(rawCdMin).trim() !== "" && typeof rawCdMin !== "boolean";
      const parsedCdMin = hasCdMin ? Number(rawCdMin) : NaN;
      const cdMin = (Number.isFinite(parsedCdMin) && parsedCdMin >= 0) ? Math.min(1440, parsedCdMin) : 30;
      const cooldownMs = cdMin * 60 * 1000;
      let lastTs = 0;
      if (typeof rule.last_triggered_at === "number" && Number.isFinite(rule.last_triggered_at)) {
        lastTs = (rule.last_triggered_at > 0 && rule.last_triggered_at < 1e11) ? (rule.last_triggered_at * 1000) : rule.last_triggered_at;
      } else if (typeof rule.last_triggered_at === "string" && rule.last_triggered_at.trim()) {
        const _ltRaw = rule.last_triggered_at.trim();
        if (/^\d+(?:\.\d+)?$/.test(_ltRaw)) {
          const numTs = Number(_ltRaw);
          if (Number.isFinite(numTs) && numTs > 0) {
            lastTs = numTs < 1e11 ? (numTs * 1000) : numTs;
          }
        } else {
          const _ltNorm = _ltRaw.replace(/^(\d{4}-\d{2}-\d{2})[\sT]+(\d{1,2}):(\d{2}(?::\d{2}(?:\.\d+)?)?)$/, (_, d, h, rest) => `${d}T${h.padStart(2, "0")}:${rest}+08:00`);
          const parsedTs = Date.parse(_ltNorm);
          if (Number.isFinite(parsedTs)) lastTs = parsedTs;
        }
      }
      if (cooldownMs > 0 && lastTs > 0 && (nowMs - lastTs) < cooldownMs) continue;

      const q = (quotesMap && (quotesMap[sid] || quotesMap[rawSid] || quotesMap[cd])) || {};
      const curPx = Number(q.price != null ? q.price : q.last_price);
      const hasLivePx = Number.isFinite(curPx) && curPx > 0;
      const prevCloseQ = Number(q.prev_close != null ? q.prev_close : (q.pre_close != null ? q.pre_close : q.yclose));
      let pctChg = Number(q.pct_chg != null ? q.pct_chg : (q.change_pct != null ? q.change_pct : (q.pct != null ? q.pct : q.chg_pct)));
      if (!Number.isFinite(pctChg) && hasLivePx && Number.isFinite(prevCloseQ) && prevCloseQ > 0) {
        pctChg = ((curPx - prevCloseQ) / prevCloseQ) * 100;
      }
      const nm = String(rule.name || q.name || cd);
      const ccy = currencyOfSecid(sid, parsed.region);
      const ccySym = ccy === "USD" ? "$" : (ccy === "HKD" ? "HK$" : "¥");

      let hit = false;
      let curVal = null;
      let metricVal = null;
      let msg = "";
      let title = "";
      let level = "warn";
      let priority = 1;
      const _fmtAlPx = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return "--";
        if (n > 0 && n < 0.0001) return fmtAdaptivePrice(n);
        if (n > 0 && n < 0.01) return n.toFixed(6);
        if (n > 0 && n < 1) return n.toFixed(4);
        if (parsed.region === "CRYPTO" && n < 100) return n.toFixed(3);
        return n.toFixed(2);
      };
      const _rndAlVal = (v) => (v > 0 && v < 0.0001 ? roundAdaptivePrice(v) : (v > 0 && v < 0.01 ? Math.round(v * 1e6) / 1e6 : (v > 0 && v < 1 ? Math.round(v * 1e4) / 1e4 : round3(v))));

      if (cond === "price_above" && hasLivePx && thr > 0) {
        curVal = _rndAlVal(curPx);
        if (curPx >= thr) {
          hit = true;
          metricVal = curVal;
          level = "buy";
          priority = 1;
          title = `📈 突破目标价 · ${nm}`;
          msg = `${nm} 现价 ${ccySym}${_fmtAlPx(curPx)} 突破设定阈值 ${ccySym}${_fmtAlPx(thr)}`;
        }
      } else if (cond === "price_below" && hasLivePx && thr > 0) {
        curVal = _rndAlVal(curPx);
        if (curPx <= thr) {
          hit = true;
          metricVal = curVal;
          level = "sell";
          priority = 1;
          title = `📉 跌破警戒价 · ${nm}`;
          msg = `${nm} 现价 ${ccySym}${_fmtAlPx(curPx)} 跌破设定阈值 ${ccySym}${_fmtAlPx(thr)}`;
        }
      } else if (cond === "ma20_pullback" || cond === "ma60_pullback") {
        const bars = _extractKlineBars(klineMap, sid, cd);
        const maN = cond === "ma20_pullback" ? 20 : 60;
        const closes = [];
        for (let bi = 0; bi < bars.length; bi++) {
          const c = Number(bars[bi] && bars[bi].close);
          if (Number.isFinite(c) && c > 0) closes.push(c);
        }
        const maInfo = _computeSmaTail(bars, maN);
        const evalPx = hasLivePx ? curPx : (maInfo ? maInfo.lastClose : 0);
        if (maInfo && evalPx > 0 && maInfo.curMa > 0) {
          curVal = _rndAlVal(evalPx);
          const diffPct = (evalPx - maInfo.curMa) / maInfo.curMa;
          const tol = (thr !== null && thr > 0) ? (Math.abs(thr) / 100) : 0.015;
          let upChannel = true;
          if (maN === 20) {
            if (closes.length >= 25) {
              let sPrev5 = 0;
              for (let k = closes.length - 25; k < closes.length - 5; k++) sPrev5 += closes[k];
              upChannel = maInfo.curMa > (sPrev5 / 20);
            } else if (maInfo.prevMa != null) {
              upChannel = maInfo.curMa > maInfo.prevMa;
            } else if (closes.length >= 2) {
              upChannel = closes[closes.length - 1] > closes[0];
            }
            if (upChannel && closes.length >= 60) {
              let s60 = 0;
              for (let k = closes.length - 60; k < closes.length; k++) s60 += closes[k];
              const ma60Ref = s60 / 60;
              if (ma60Ref > 0 && maInfo.curMa < ma60Ref * 0.995) {
                upChannel = false;
              }
            }
          }
          if (diffPct >= -tol && diffPct <= tol && upChannel) {
            hit = true;
            metricVal = round2(diffPct * 100);
            level = "buy";
            priority = 2;
            title = maN === 20 ? `🎯 上升通道回踩MA20 · ${nm}` : `🛡️ 回踩MA60生命线 · ${nm}`;
            msg = `${nm} 现价 ${ccySym}${_fmtAlPx(evalPx)} 回踩 MA${maN}（${ccySym}${_fmtAlPx(maInfo.curMa)}，偏离≤${(tol * 100).toFixed(1)}%）`;
          }
        }
      } else if (cond === "vol_surge") {
        const bars = _extractKlineBars(klineMap, sid, cd);
        let vr = Number(q.volume_ratio != null ? q.volume_ratio : (q.vol_ratio != null ? q.vol_ratio : (q.lb || 0)));
        if (!(vr > 0) && bars.length >= 5) {
          const isCryptoVol = parsed.region === "CRYPTO";
          const isCnVol = parsed.region === "CN";
          const defVu = isCryptoVol ? "coin" : (isCnVol ? "lot" : "share");
          let barVu = "";
          for (let bi = bars.length - 1; bi >= 0; bi--) {
            const vu = String((bars[bi] && bars[bi].volume_unit) || "").trim().toLowerCase();
            if (vu === "lot" || vu === "share" || vu === "coin") { barVu = vu; break; }
          }
          if (!barVu) barVu = defVu;
          let qVu = String(q.volume_unit || "").trim().toLowerCase();
          if (qVu !== "lot" && qVu !== "share" && qVu !== "coin") {
            const qSrc = String(q.source || "").toLowerCase();
            if (isCryptoVol) qVu = "coin";
            else if (isCnVol && (qSrc.includes("sina") || qSrc.includes("新浪")) && sid !== "1.000001") qVu = "share";
            else qVu = defVu;
          }
          const _cbCodeVol = String(cd || "").replace(/^(?:sh|sz|bj)/i, "");
          const _lotMultVol = (isCnVol && /^\d{6}$/.test(_cbCodeVol) && (_cbCodeVol.startsWith("11") || _cbCodeVol.startsWith("12"))) ? 10 : 100;
          const alignVol = (val, fromVu, toVu) => {
            if (!(val > 0) || fromVu === toVu) return val;
            if (fromVu === "share" && toVu === "lot") return val / _lotMultVol;
            if (fromVu === "lot" && toVu === "share") return val * _lotMultVol;
            return val;
          };
          const barPairs = [];
          for (let bi = 0; bi < bars.length; bi++) {
            const b = bars[bi];
            if (!b || typeof b !== "object") continue;
            const bvRaw = Number(b.volume != null ? b.volume : b.vol);
            if (!Number.isFinite(bvRaw) || !(bvRaw > 0)) continue;
            const bVu = String(b.volume_unit || barVu).trim().toLowerCase();
            barPairs.push([String(b.date || "").slice(0, 10), alignVol(bvRaw, bVu, barVu)]);
          }
          const rawQVol = Number(q.volume != null ? q.volume : q.vol);
          const hasQVol = Number.isFinite(rawQVol) && rawQVol > 0;
          const lastV = hasQVol
            ? alignVol(rawQVol, qVu, barVu)
            : (barPairs.length ? barPairs[barPairs.length - 1][1] : 0);
          const qDate = String(q.date || "").slice(0, 10);
          const lastBarDate = barPairs.length ? barPairs[barPairs.length - 1][0] : "";
          const excludeLast = (!hasQVol) || Boolean(qDate && lastBarDate && lastBarDate === qDate);
          const candPairs = excludeLast ? barPairs.slice(-6, -1) : barPairs.slice(-5);
          const histVols = candPairs.map((x) => x[1]).filter((v) => Number.isFinite(v) && v > 0);
          if (histVols.length > 0 && lastV > 0) {
            const avgV = histVols.reduce((s, v) => s + v, 0) / histVols.length;
            if (avgV > 0) vr = lastV / avgV;
          }
        }
        const th = (thr !== null && thr > 0) ? thr : 2.5;
        if (vr > 0) {
          curVal = round2(vr);
          if (vr >= th) {
            hit = true;
            metricVal = curVal;
            level = "warn";
            priority = 1;
            title = `🔥 放量异动预警 · ${nm}`;
            msg = `${nm} 量比 ${vr.toFixed(2)} 达到放量阈值 ${th.toFixed(2)}`;
          }
        }
      } else if (cond === "pct_change_above" && Number.isFinite(pctChg)) {
        curVal = round2(pctChg);
        const th = (thr !== null && thr > 0) ? Math.abs(thr) : 5.0;
        if (pctChg >= th) {
          hit = true;
          metricVal = curVal;
          level = "buy";
          priority = 1;
          title = `🚀 涨幅达标预警 · ${nm}`;
          msg = `${nm} 当日涨幅 +${pctChg.toFixed(2)}% 触发涨幅阈值 +${th.toFixed(2)}%`;
        }
      } else if (cond === "intraday_drop" && Number.isFinite(pctChg)) {
        curVal = round2(pctChg);
        const th = -((thr !== null && thr !== 0) ? Math.abs(thr) : 5.0);
        if (pctChg <= th) {
          hit = true;
          metricVal = curVal;
          level = "sell";
          priority = 0;
          title = `🚨 盘中急跌预警 · ${nm}`;
          msg = `${nm} 当日跌幅 ${pctChg.toFixed(2)}% 触发急跌阈值 ${th.toFixed(2)}%`;
        }
      }

      if (hit) {
        const bjDt = new Date(nowMs + 8 * 3600000);
        const lastTrigIso = `${bjDt.getUTCFullYear()}-${String(bjDt.getUTCMonth() + 1).padStart(2, "0")}-${String(bjDt.getUTCDate()).padStart(2, "0")}T${String(bjDt.getUTCHours()).padStart(2, "0")}:${String(bjDt.getUTCMinutes()).padStart(2, "0")}:${String(bjDt.getUTCSeconds()).padStart(2, "0")}+08:00`;
        rule.last_triggered_at = lastTrigIso;
        rule.trigger_count = (Number(rule.trigger_count) || 0) + 1;
        if (rule.one_shot === true) {
          rule.enabled = false;
        }
        triggered.push({
          rule_id: String(rule.id || ""),
          secid: sid,
          code: cd,
          name: nm,
          condition: cond,
          threshold: thr,
          current_value: curVal,
          metric_value: metricVal !== null ? metricVal : curVal,
          price: hasLivePx ? roundAdaptivePrice(curPx) : curVal,
          kind: "CUSTOM_ALERT",
          level,
          tier: "TRIGGERED",
          priority,
          title: title || `${nm}(${cd}) 条件预警`,
          message: msg,
          note: String(rule.note || ""),
          triggered_at: new Date(nowMs).toISOString(),
          last_triggered_at: lastTrigIso,
          trigger_count: rule.trigger_count,
          one_shot: Boolean(rule.one_shot),
          cooldown_minutes: cdMin,
        });
      }
    }
    return triggered;
  }

  function _splitCsvLine(line, delim) {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = !inQuotes;
      } else if (ch === delim && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  }

  function parseBrokerCsv(csvText) {
    const raw = String(csvText || "").replace(/^\uFEFF/, "").trim();
    if (!raw) return [];
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) return [];
    const firstLine = lines[0];
    let delim = ",";
    let bestCnt = (firstLine.match(/,/g) || []).length;
    for (const cand of ["\t", ";"]) {
      const cnt = firstLine.split(cand).length - 1;
      if (cnt > bestCnt) { bestCnt = cnt; delim = cand; }
    }
    const headers = _splitCsvLine(firstLine, delim).map((h) => h.replace(/^\uFEFF/, "").trim());
    const colMap = {
      code: ["证券代码", "股票代码", "代码", "code", "symbol", "secid"],
      name: ["证券名称", "股票名称", "名称", "name"],
      date: ["成交日期", "发生日期", "交易日期", "日期", "date"],
      side: ["买卖标志", "业务名称", "买卖方向", "操作", "方向", "side", "action"],
      price: ["成交价格", "成交均价", "价格", "price"],
      shares: ["成交数量", "发生数量", "数量", "股数", "shares", "qty", "quantity"],
      fee: ["手续费", "佣金", "净佣金", "fee", "commission"],
      tax: ["印花税", "过户费", "tax"],
      order_id: ["合同编号", "合同号", "成交编号", "委托编号", "order_id"],
      status: ["委托状态", "成交状态", "状态", "备注", "status"],
      signal_price: ["信号参考价", "信号价", "signal_price"],
    };
    const pick = (rowObj, keys, defVal = "") => {
      for (const k of keys) {
        for (const hk of Object.keys(rowObj)) {
          if (hk === k || hk.toLowerCase() === k.toLowerCase()) {
            const val = rowObj[hk];
            if (val !== undefined && val !== null && String(val).trim() !== "") return String(val).trim();
          }
        }
      }
      return defVal;
    };

    const fills = [];
    const dupSeq = {};
    for (let li = 1; li < lines.length; li++) {
      const cols = _splitCsvLine(lines[li], delim);
      if (!cols.length) continue;
      const rowObj = {};
      for (let hi = 0; hi < headers.length; hi++) {
        rowObj[headers[hi]] = cols[hi] !== undefined ? cols[hi] : "";
      }
      let codeS = pick(rowObj, colMap.code).replace(/['"]/g, "").trim();
      if (!codeS) continue;
      const mktHint = (pick(rowObj, ["交易市场", "市场", "币种", "货币", "market", "currency"]) + " " + pick(rowObj, colMap.side)).toUpperCase();
      const isHkHint = /(HK|HKD|港|联交所)/.test(mktHint);
      if (/^\d+$/.test(codeS)) {
        if (codeS.length === 5) { /* preserve 5-digit HK stock code */ }
        else if (codeS.length < 5) codeS = isHkHint ? codeS.padStart(5, "0") : codeS.padStart(6, "0");
      }
      const sideRaw = pick(rowObj, colMap.side).toUpperCase();
      const stRaw = pick(rowObj, colMap.status);
      if (/[撤废]/.test(sideRaw + stRaw)) continue;
      let side = "";
      if (sideRaw.includes("买") || sideRaw.includes("BUY")) side = "BUY";
      else if (sideRaw.includes("卖") || sideRaw.includes("SELL")) side = "SELL";
      else continue;

      const px = Number(pick(rowObj, colMap.price, "0").replace(/,/g, ""));
      const shF = Number(pick(rowObj, colMap.shares, "0").replace(/,/g, ""));
      const fee = Number(pick(rowObj, colMap.fee, "0").replace(/,/g, "") || "0");
      const tax = Number(pick(rowObj, colMap.tax, "0").replace(/,/g, "") || "0");
      const sigPx = Number(pick(rowObj, colMap.signal_price, "0").replace(/,/g, "") || "0");
      if (![px, shF, fee, tax].every((v) => Number.isFinite(v))) continue;
      const parsedSid = parseSecid(codeS);
      const _allowFracCsv = parsedSid.region === "CRYPTO" || parsedSid.region === "US" || Math.abs(shF - Math.round(shF)) > 1e-8;
      const sh = _allowFracCsv ? Math.round(Math.abs(shF) * 1e8) / 1e8 : Math.abs(Math.trunc(shF));
      if (!(px > 0) || !(sh > 0) || fee < 0 || tax < 0) continue;

      let dtS = pick(rowObj, colMap.date).split(/\s+/)[0].replace(/[/.]/g, "-");
      if (/^\d{8}$/.test(dtS)) {
        dtS = `${dtS.slice(0, 4)}-${dtS.slice(4, 6)}-${dtS.slice(6, 8)}`;
      } else {
        const mDt = dtS.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
        if (mDt) dtS = `${mDt[1].padStart(4, "0")}-${mDt[2].padStart(2, "0")}-${mDt[3].padStart(2, "0")}`;
      }
      const dtNorm = dtS.slice(0, 10);
      const oid = pick(rowObj, colMap.order_id);
      const baseK = `${codeS}|${dtNorm}|${side}|${fmtAdaptivePrice(px)}|${sh}`;
      const seqN = (dupSeq[baseK] || 0) + 1;
      dupSeq[baseK] = seqN;
      const item = {
        secid: parsedSid.secid || codeS,
        code: parsedSid.code || codeS,
        name: pick(rowObj, colMap.name, codeS),
        date: dtNorm,
        side,
        price: roundAdaptivePrice(px),
        shares: sh,
        fee: Math.round((fee + tax) * 100) / 100,
        amount: Math.round(px * sh * 100) / 100,
        seq: seqN,
      };
      if (oid) item.order_id = oid;
      if (Number.isFinite(sigPx) && sigPx > 0) item.signal_price = roundAdaptivePrice(sigPx);
      fills.push(item);
    }
    return fills;
  }

  function computeSlippageAttribution(fills, signalRecords) {
    const sigs = Array.isArray(signalRecords) ? signalRecords : [];
    const sigByKey = new Map();
    const sigByCodeSide = new Map();
    for (const s of sigs) {
      if (!s || typeof s !== "object") continue;
      const cd = _stripMktPrefix(s.code || s.secid || "");
      const dt = String(s.date || "").slice(0, 10);
      const sd = String(s.side || "").toUpperCase();
      const rp = Number(s.ref_price || s.signal_price || 0);
      if (!cd || !dt || !(rp > 0) || !Number.isFinite(rp)) continue;
      sigByKey.set(`${cd}|${dt}|${sd}`, rp);
      const csk = `${cd}|${sd}`;
      if (!sigByCodeSide.has(csk)) sigByCodeSide.set(csk, []);
      sigByCodeSide.get(csk).push([dt, rp]);
    }
    const findSigRef = (cd, dt, sd) => {
      const exact = sigByKey.get(`${cd}|${dt}|${sd}`);
      if (exact && exact > 0) return [exact, "T+0"];
      const cands = sigByCodeSide.get(`${cd}|${sd}`) || [];
      const fMs = Date.parse(dt + "T00:00:00Z");
      if (!Number.isFinite(fMs)) return [0, ""];
      let bestPx = 0, bestGap = 99;
      for (const [sDt, sPx] of cands) {
        const sMs = Date.parse(sDt + "T00:00:00Z");
        if (!Number.isFinite(sMs)) continue;
        const gap = Math.round((fMs - sMs) / 86400000);
        if (gap >= 1 && gap <= 4 && gap < bestGap) { bestGap = gap; bestPx = sPx; }
      }
      return bestPx > 0 ? [bestPx, "T+1"] : [0, ""];
    };

    const rows = [], totBps = [], buyBps = [], sellBps = [];
    let totYuan = 0, matched = 0;
    for (const f of (Array.isArray(fills) ? fills : [])) {
      if (!f || typeof f !== "object") continue;
      const cd = _stripMktPrefix(f.code || f.secid || "");
      const dt = String(f.date || "").slice(0, 10);
      const sd = String(f.side || "").toUpperCase();
      let [refPx, matchLag] = findSigRef(cd, dt, sd);
      if (!(refPx > 0)) {
        const csvSig = Number(f.signal_price || 0);
        if (Number.isFinite(csvSig) && csvSig > 0) { refPx = csvSig; matchLag = "CSV"; }
      }
      const fillPx = Number(f.price || 0);
      const parsedFill = typeof parseSecid === "function" ? parseSecid(f.secid || f.code || "") : { region: f.region || "" };
      const shF = Number(f.shares || 0);
      const _allowFracSlip = parsedFill.region === "CRYPTO" || parsedFill.region === "US" || String(f.region || "").toUpperCase() === "CRYPTO" || String(f.region || "").toUpperCase() === "US" || Math.abs(shF - Math.round(shF)) > 1e-8;
      const sh = _allowFracSlip ? Math.round(shF * 1e8) / 1e8 : Math.trunc(shF);
      if (!Number.isFinite(fillPx) || !Number.isFinite(sh)) continue;
      const fillCcy = String(f.currency || (typeof currencyOfSecid === "function" ? currencyOfSecid(f.secid || f.code || "", f.region || parsedFill.region || "") : "CNY") || "CNY").toUpperCase();
      const defaultFx = typeof fxRateToCny === "function" ? fxRateToCny(fillCcy) : 1.0;
      const fxRate = typeof toPosNum === "function"
        ? toPosNum(f.fx_rate, toPosNum(defaultFx, 1.0))
        : ((Number(f.fx_rate) > 0 && Number.isFinite(Number(f.fx_rate))) ? Number(f.fx_rate) : ((Number(defaultFx) > 0 && Number.isFinite(Number(defaultFx))) ? Number(defaultFx) : 1.0));
      let slipBps = null, slipYuan = 0;
      if (refPx > 0 && fillPx > 0) {
        const rawDiff = sd === "BUY" ? (fillPx - refPx) : (refPx - fillPx);
        const sbVal = Math.round((rawDiff / refPx) * 10000 * 10) / 10;
        const syVal = Math.round(rawDiff * sh * fxRate * 100) / 100;
        if (Number.isFinite(sbVal) && Number.isFinite(syVal)) {
          matched++;
          slipBps = sbVal;
          slipYuan = syVal;
          totBps.push(slipBps);
          if (sd === "BUY") buyBps.push(slipBps);
          else if (sd === "SELL") sellBps.push(slipBps);
          totYuan += slipYuan;
        }
      }
      rows.push(Object.assign({}, f, {
        currency: fillCcy,
        fx_rate: fxRate,
        ref_price: refPx > 0 ? refPx : null,
        match_lag: matchLag,
        slippage_bps: slipBps,
        slippage_yuan: slipYuan,
      }));
    }
    const avg = (arr) => arr.length ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 10) / 10 : null;
    const avgBps = avg(totBps);
    const buyChaseAvg = avg(buyBps);
    const sellSlipAvg = avg(sellBps);
    const discipline = (matched > 0 && avgBps !== null)
      ? Math.max(0, Math.min(100, Math.round(100 - Math.max(0, avgBps) * 0.4)))
      : null;

    let coachAdvice = "";
    if (matched === 0) {
      coachAdvice = "当前交割单尚未匹配到系统信号基准（需先开启监控/领航沉淀信号记录，或导入含信号参考价的成交），暂不评定纪律分。";
    } else if (buyChaseAvg !== null && buyChaseAvg >= 60) {
      coachAdvice = `买入端平均追高 ${(buyChaseAvg / 100).toFixed(2)}%（主要滑点来源），建议严格执行次日防追高上限价，避免盘中情绪追涨。`;
    } else if (sellSlipAvg !== null && sellSlipAvg >= 60) {
      coachAdvice = `卖出端平均滑点 ${(sellSlipAvg / 100).toFixed(2)}%，存在犹豫拖延离场倾向，建议触及止损线后第一时间果断执行。`;
    } else if (avgBps !== null && avgBps <= 20) {
      coachAdvice = `执行纪律优秀（平均滑点 ${avgBps >= 0 ? "+" : ""}${(avgBps / 100).toFixed(2)}%，纪律分 ${discipline}），继续保持按计划价位成交的习惯。`;
    } else {
      coachAdvice = `整体滑点可控（平均 ${avgBps >= 0 ? "+" : ""}${(avgBps / 100).toFixed(2)}%），可优先使用条件单或分笔挂单进一步压低冲击成本。`;
    }

    return {
      ok: true,
      total_fills: rows.length,
      matched_signals: matched,
      avg_slippage_bps: avgBps !== null ? avgBps : 0.0,
      buy_chase_avg_bps: buyChaseAvg,
      sell_slip_avg_bps: sellSlipAvg,
      total_slippage_yuan: Math.round(totYuan * 100) / 100,
      discipline_score: discipline,
      coach_advice: coachAdvice,
      rows,
    };
  }

    return {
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
    };
  }

  root.createHaoziPortfolioKit = createHaoziPortfolioKit;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { createHaoziPortfolioKit };
  }
})(typeof window !== "undefined" ? window : globalThis);
