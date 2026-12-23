/* ============================================================================
 * @MODULE: ios_quant_worker.js — Haozi Money Helper v25.3.1 量化专用 Web Worker
 * @RESPONSIBILITY:
 *   1. 在独立 Worker 线程按需加载 ios_quant.js，承接高耗时回测、截面打分与调仓计算。
 *   2. 隔离主线程 CPU 峰值，保证 WKWebView 120Hz 滚动与手势交互零掉帧。
 * @DO_NOT_DELETE:
 *   - importScripts("ios_quant.js" + _qSearch) 保留查询参数透传以绕过缓存版本错配，不可硬编码剥离。
 *   - 与 HaoziQuantWorkerClient 的消息协议（id/action/payload/ok/result/error）必须严格一致。
 *   - Build Gate 红线：Worker 环境无 DOM，严禁引用 window 或使用全局子树监听。
 * @TROUBLESHOOTING:
 *   - Worker 报 HaoziQuant undefined：检查 WebAssets 打包路径下 ios_quant.js 是否同目录存在。
 *   - 主线程收到 Worker 错误：核对 onmessage 中 action 分发名是否与 ios_sync_kit.js 同步更新。
 * ============================================================================ */
/* 浩子搞钱助手 iOS v25.3.1 · Wave 2 (I1): Dedicated Quant Web Worker (Off-Main-Thread Compute) */
(function () {
  "use strict";

  let quantLoaded = false;
  function ensureQuant() {
    if (quantLoaded && self.HaoziQuant) return self.HaoziQuant;
    if (typeof importScripts === "function") {
      const _qSearch = (self.location && typeof self.location.search === "string" && self.location.search) ? self.location.search : "?v=31.0.0";
      importScripts("ios_quant.js" + _qSearch);
    }
    quantLoaded = Boolean(self.HaoziQuant);
    return self.HaoziQuant;
  }

  function syncAliasPairs(target, src, pairs) {
    for (const [camel, snake] of pairs) {
      const vCamel = src && src[camel] !== undefined ? src[camel] : target[camel];
      const vSnake = src && src[snake] !== undefined ? src[snake] : target[snake];
      const val = vSnake !== undefined ? vSnake : vCamel;
      if (val !== undefined) {
        if (target[camel] === undefined) target[camel] = val;
        if (target[snake] === undefined) target[snake] = val;
      }
    }
    return target;
  }

  function resolveCallArgs(p) {
    const o = (p && p.opts && typeof p.opts === "object") ? p.opts : ((p && p.options && typeof p.options === "object") ? p.options : {});
    const mode = p.mode !== undefined ? p.mode : (o.mode !== undefined ? o.mode : "s1_vol_tgt");
    const params = p.params !== undefined ? p.params : (o.params || {});
    const rangeKey = p.rangeKey !== undefined ? p.rangeKey : (p.range_key !== undefined ? p.range_key : (o.rangeKey !== undefined ? o.rangeKey : (o.range_key || "1y")));
    const customStart = p.customStart !== undefined ? p.customStart : (p.custom_start !== undefined ? p.custom_start : (o.customStart !== undefined ? o.customStart : o.custom_start));
    const customEnd = p.customEnd !== undefined ? p.customEnd : (p.custom_end !== undefined ? p.custom_end : (o.customEnd !== undefined ? o.customEnd : o.custom_end));
    const extraOpts = Object.assign({}, o, p.extraOpts && typeof p.extraOpts === "object" ? p.extraOpts : (p.extra_opts && typeof p.extra_opts === "object" ? p.extra_opts : {}));
    const _fwdKeys = [
      "code", "name", "assetType", "asset_type", "region",
      "hs300Bars", "hs300_bars", "cybBars", "cyb_bars", "cybzBars", "cybz_bars",
      "isIndex", "is_index", "limitPct", "limit_pct",
      "radarStMult", "radar_st_mult", "closeAtEnd", "close_at_end",
      "initialCapitalOverride", "initialCapital", "initial_capital",
      "allowIpoFallback", "allow_ipo_fallback",
      "lotSize", "lot_size", "stopMultScale", "stop_mult_scale",
    ];
    for (const k of _fwdKeys) {
      if (p[k] !== undefined && extraOpts[k] === undefined) extraOpts[k] = p[k];
    }
    syncAliasPairs(extraOpts, p, [
      ["assetType", "asset_type"],
      ["hs300Bars", "hs300_bars"],
      ["cybBars", "cyb_bars"],
      ["cybzBars", "cybz_bars"],
      ["isIndex", "is_index"],
      ["limitPct", "limit_pct"],
      ["radarStMult", "radar_st_mult"],
      ["closeAtEnd", "close_at_end"],
      ["initialCapital", "initial_capital"],
      ["allowIpoFallback", "allow_ipo_fallback"],
      ["lotSize", "lot_size"],
      ["stopMultScale", "stop_mult_scale"],
    ]);
    const _capNorm = extraOpts.initialCapitalOverride !== undefined
      ? extraOpts.initialCapitalOverride
      : (extraOpts.initialCapital !== undefined ? extraOpts.initialCapital : extraOpts.initial_capital);
    if (_capNorm !== undefined) {
      extraOpts.initialCapitalOverride = _capNorm;
      if (extraOpts.initialCapital === undefined) extraOpts.initialCapital = _capNorm;
      if (extraOpts.initial_capital === undefined) extraOpts.initial_capital = _capNorm;
    }
    if (extraOpts.cybBars === undefined && extraOpts.cybzBars !== undefined) extraOpts.cybBars = extraOpts.cybzBars;
    if (extraOpts.cyb_bars === undefined && extraOpts.cybBars !== undefined) extraOpts.cyb_bars = extraOpts.cybBars;
    return { mode, params, rangeKey, customStart, customEnd, extraOpts };
  }

  function handleAction(action, payload) {
    const Q = ensureQuant();
    if (!Q) throw new Error("HaoziQuant 未能在 Worker 线程中加载");
    const p = payload || {};
    if (action === "ping") {
      return { ok: true, worker: true, version: "31.0.0" };
    }
    if (action === "computeIndicators") {
      const ciCode = p.code !== undefined ? p.code : ((p.opts && p.opts.code) || "");
      const ciParams = p.params !== undefined ? p.params : ((p.opts && p.opts.params) || {});
      const ciRadar = p.radar_st_mult !== undefined ? p.radar_st_mult : (p.radarStMult !== undefined ? p.radarStMult : (p.opts && (p.opts.radar_st_mult !== undefined ? p.opts.radar_st_mult : p.opts.radarStMult)));
      const ciArg = ciRadar !== undefined ? { code: ciCode, radar_st_mult: ciRadar } : ciCode;
      return Q.computeIndicators(p.bars || [], ciParams, ciArg);
    }
    if (action === "runBacktest") {
      const args = resolveCallArgs(p);
      const radarStMult = args.extraOpts.radar_st_mult !== undefined ? args.extraOpts.radar_st_mult : args.extraOpts.radarStMult;
      const ind = p.ind || Q.computeIndicators(p.bars || [], args.params, { code: p.code || (args.extraOpts && args.extraOpts.code) || "", radar_st_mult: radarStMult });
      return Q.runBacktest(ind, args.mode, args.params, args.rangeKey, args.customStart, args.customEnd, args.extraOpts);
    }
    if (action === "computeRangeStats") {
      const rsOpts = Object.assign({}, p.opts && typeof p.opts === "object" ? p.opts : (p.options && typeof p.options === "object" ? p.options : {}));
      const _rsKeys = [
        "code", "name", "assetType", "asset_type", "region", "mode", "primaryMode", "primary_mode",
        "startDate", "start_date", "endDate", "end_date", "params",
        "hs300Bars", "hs300_bars", "cybBars", "cyb_bars", "cybzBars", "cybz_bars",
        "limitPct", "limit_pct", "isIndex", "is_index", "initialCapitalOverride", "initialCapital", "initial_capital",
        "radarStMult", "radar_st_mult", "lotSize", "lot_size", "stopMultScale", "stop_mult_scale",
      ];
      for (const k of _rsKeys) {
        if (p[k] !== undefined && rsOpts[k] === undefined) rsOpts[k] = p[k];
      }
      syncAliasPairs(rsOpts, p, [
        ["assetType", "asset_type"],
        ["primaryMode", "primary_mode"],
        ["startDate", "start_date"],
        ["endDate", "end_date"],
        ["hs300Bars", "hs300_bars"],
        ["cybBars", "cyb_bars"],
        ["cybzBars", "cybz_bars"],
        ["limitPct", "limit_pct"],
        ["isIndex", "is_index"],
        ["initialCapital", "initial_capital"],
        ["radarStMult", "radar_st_mult"],
        ["lotSize", "lot_size"],
        ["stopMultScale", "stop_mult_scale"],
      ]);
      const _rsCapNorm = rsOpts.initialCapitalOverride !== undefined
        ? rsOpts.initialCapitalOverride
        : (rsOpts.initialCapital !== undefined ? rsOpts.initialCapital : rsOpts.initial_capital);
      if (_rsCapNorm !== undefined) {
        rsOpts.initialCapitalOverride = _rsCapNorm;
        if (rsOpts.initialCapital === undefined) rsOpts.initialCapital = _rsCapNorm;
        if (rsOpts.initial_capital === undefined) rsOpts.initial_capital = _rsCapNorm;
      }
      if (rsOpts.cybBars === undefined && rsOpts.cybzBars !== undefined) rsOpts.cybBars = rsOpts.cybzBars;
      const rsCode = rsOpts.code || p.code || "";
      const rsParams = rsOpts.params || p.params || {};
      const rsRadar = rsOpts.radar_st_mult !== undefined ? rsOpts.radar_st_mult : rsOpts.radarStMult;
      const ind = p.ind || Q.computeIndicators(p.bars || [], rsParams, rsRadar !== undefined ? { code: rsCode, radar_st_mult: rsRadar } : rsCode);
      return Q.computeRangeStats(ind, rsOpts);
    }
    if (action === "computeEtfRotationE2A") {
      const items = p.etfItems || p.etf_items || p.items || p.uni || [];
      return Q.computeEtfRotationE2A(items, p.opts || p.options || {});
    }
    if (action === "computeStockRotationF1") {
      const items = p.universeItems || p.universe_items || p.items || p.uni || [];
      return Q.computeStockRotationF1(items, p.opts || p.options || {});
    }
    if (action === "buildRebalanceOrders") {
      const merged = Object.assign({}, p.opts || p.options || {}, p);
      syncAliasPairs(merged, p, [
        ["targetWeights", "target_weights"],
        ["currentHoldings", "current_holdings"],
        ["latestPrices", "latest_prices"],
        ["namesMap", "names_map"],
        ["suspendedCodes", "suspended_codes"],
        ["totalCapital", "total_capital"],
        ["assetType", "asset_type"],
        ["lotSize", "lot_size"],
        ["minTradeYuan", "min_trade_yuan"],
      ]);
      return Q.buildRebalanceOrders(merged);
    }
    if (action === "analyzeFull") {
      const args = resolveCallArgs(p);
      return Q.analyzeFull(
        p.bars || [],
        args.mode,
        args.params,
        args.rangeKey,
        args.customStart,
        args.customEnd,
        args.extraOpts
      );
    }
    if (action === "analyzeAllModes") {
      const args = resolveCallArgs(p);
      const radarStMult = args.extraOpts.radar_st_mult !== undefined ? args.extraOpts.radar_st_mult : args.extraOpts.radarStMult;
      const ind = Q.computeIndicators(p.bars || [], args.params, { code: p.code || (args.extraOpts && args.extraOpts.code) || "", radar_st_mult: radarStMult });
      const modes = Array.isArray(p.modes) && p.modes.length ? p.modes : ["s1_vol_tgt", "d14a", "v3_b"];
      const out = {};
      for (const mode of modes) {
        const rb = Q.runBacktest(ind, mode, args.params, args.rangeKey, args.customStart, args.customEnd, args.extraOpts);
        out[mode] = {
          metrics: rb.metrics,
          tradesCount: (rb.trades || []).length,
          openPosition: (rb && rb.latest && rb.latest.position) || null,
        };
      }
      return out;
    }
    if (action === "computeL1MarketRegime" && typeof Q.computeL1MarketRegime === "function") {
      const barsA = p.hs300Bars || p.hs300_bars || p.barsA || p.bars_a || [];
      const barsB = p.csi1000Bars || p.csi1000_bars || p.barsB || p.bars_b || [];
      return Q.computeL1MarketRegime(barsA, barsB);
    }
    if (action === "scoreL2CrossSection" && typeof Q.scoreL2CrossSection === "function") {
      const items = p.universeItems || p.universe_items || p.items || p.uni || [];
      const evalDate = p.evalDate !== undefined ? p.evalDate : p.eval_date;
      return Q.scoreL2CrossSection(items, evalDate);
    }
    if (action === "generateL2RotationPlan" && typeof Q.generateL2RotationPlan === "function") {
      return Q.generateL2RotationPlan(
        p.l1Latest !== undefined ? p.l1Latest : p.l1_latest,
        p.scores,
        p.holdingsA !== undefined ? p.holdingsA : p.holdings_a,
        p.holdingsB !== undefined ? p.holdingsB : p.holdings_b,
        p.trancheId !== undefined ? p.trancheId : p.tranche_id
      );
    }
    if ((action === "computeDynamicPortfolioU1V25" || action === "computeDynamicPortfolioU1V24" || action === "computeDynamicPortfolioU1V23") && typeof (Q.computeDynamicPortfolioU1V25 || Q.computeDynamicPortfolioU1V23) === "function") {
      const _uSig = String(p.universeSig || "");
      let items;
      if (p.useCachedUniverse && _uSig) {
        if (self._v26WorkerUniverseCache && self._v26WorkerUniverseCache.sig === _uSig && Array.isArray(self._v26WorkerUniverseCache.items)) {
          items = self._v26WorkerUniverseCache.items;
        } else {
          return { __needUniverse: true };
        }
      } else {
        items = p.universeItems || p.universe_items || p.items || p.uni || [];
        if (_uSig && Array.isArray(items) && items.length > 0) {
          self._v26WorkerUniverseCache = { sig: _uSig, items };
        }
      }
      const u1Opts = Object.assign({}, p.opts || p.options || {});
      syncAliasPairs(u1Opts, p, [
        ["totalCapital", "total_capital"],
        ["currentHoldings", "current_holdings"],
        ["hs300Bars", "hs300_bars"],
        ["cybzBars", "cybz_bars"],
        ["maxSlots", "max_slots"],
        ["useV3b", "use_v3b"],
        ["leaderWeight", "leader_weight"],
        ["lowvolWeight", "lowvol_weight"],
        ["maxR10Cap20cm", "max_r10_cap_20cm"],
        ["portfolioEquityHistory", "portfolio_equity_history"],
      ]);
      if (u1Opts.cybz_bars === undefined && (p.cybBars || p.cyb_bars)) u1Opts.cybz_bars = p.cybBars || p.cyb_bars;
      if (p.profile !== undefined && u1Opts.profile === undefined) u1Opts.profile = p.profile;
      return (Q.computeDynamicPortfolioU1V25 || Q.computeDynamicPortfolioU1V23)(items, u1Opts);
    }
    if (action === "runU1PortfolioReplay" && typeof Q.runU1PortfolioReplay === "function") {
      const items = p.universeItems || p.universe_items || p.items || p.uni || [];
      const repOpts = Object.assign({}, p.opts || p.options || {});
      syncAliasPairs(repOpts, p, [
        ["initialCapital", "initial_capital"],
        ["totalCapital", "total_capital"],
        ["maxSlots", "max_slots"],
        ["startDate", "start_date"],
        ["costBps", "cost_bps"],
        ["hs300Bars", "hs300_bars"],
        ["cybzBars", "cybz_bars"],
        ["useV3b", "use_v3b"],
        ["leaderWeight", "leader_weight"],
        ["lowvolWeight", "lowvol_weight"],
        ["maxR10Cap20cm", "max_r10_cap_20cm"],
      ]);
      if (repOpts.cybz_bars === undefined && (p.cybBars || p.cyb_bars)) repOpts.cybz_bars = p.cybBars || p.cyb_bars;
      if (p.profile !== undefined && repOpts.profile === undefined) repOpts.profile = p.profile;
      return Q.runU1PortfolioReplay(items, repOpts);
    }
    throw new Error("未知 Worker 动作: " + String(action));
  }

  self.onmessage = function (ev) {
    const msg = ev && ev.data ? ev.data : {};
    const id = msg.id;
    const t0 = Date.now();
    try {
      const result = handleAction(msg.action, msg.payload);
      self.postMessage({ id, ok: true, result, elapsedMs: Date.now() - t0 });
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err && err.message ? err.message : String(err),
        errorName: err && err.name ? String(err.name) : undefined,
        elapsedMs: Date.now() - t0,
      });
    }
  };
})();
