/* ============================================================================
 * @MODULE: ios_quote_hub.js — Haozi Money Helper v25.3.1 智愈 5 源行情中枢
 * @RESPONSIBILITY:
 *   1. 统一调度多市场行情数据源（腾讯/东财/新浪/Yahoo/Stooq 及加密交易所），按市场分桶（CN_MAIN/CN_BJ/CN_ETF/HK/US/CRYPTO）。
 *   2. 实现动态 P95 软超时对冲竞速（hedgedRace）、字段级拼装（mergeHydratedQuote）与优先级队列。
 *   3. 执行防回跳/前复权连续性守护（guardKlineContinuity）与 6 类错误指纹自动自愈。
 * @DO_NOT_DELETE:
 *   - 分市场源顺序（DEFAULT_MANIFEST.markets）与备用域名池（host_pools）是单源封禁时的容灾底线，严禁删减。
 *   - guardKlineContinuity 防回跳与 QFQ 复权漂移守卫（0.5% 阈值）不可删除，防止坏源污染本地 K 线。
 *   - mergeHydratedQuote 字段级补全逻辑确保缺成交额/昨收时能从次源无感补齐。
 *   - Build Gate 红线：严禁在模块中引入全局子树监听。
 * @TROUBLESHOOTING:
 *   - 某市场行情大面积超时：检查 sources_manifest.json 加载状态与对应源熔断器（breaker）计数。
 *   - K 线出现价格回跳或前复权断层：排查 guardKlineContinuity 的 overlap_days 与 max_drift_pct 日志。
 *   - 涨跌幅显示 NaN：核查 mergeHydratedQuote 中 price 与 prev_close 的正有限数校验。
 * ============================================================================ */
/* 浩子搞钱助手 v25.3.1 — 智愈行情中枢 (Autonomous Self-Healing Market Data Hub)
 * 职责：分市场拆桶、6 类错误指纹识别与自动修复、EWMA 动态排位、动态 P95 软超时对冲竞速、
 * AIMD 自适应并发、字段级拼装 (Field-Level Hydration)、物理哨兵与 QFQ 复权连续性守护、
 * P0/P1/P2 三级优先级调度、OS 网络切换无感自愈。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    if (typeof root.window !== "undefined" && typeof setTimeout === "function") {
      setTimeout(() => { try { api.hub.loadManifestFromUrl("sources_manifest.json"); } catch (_) {} }, 50);
    }
    root.HaoziQuoteHub = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function (root) {
  "use strict";

  const DEFAULT_MANIFEST = {
    manifest_version: (typeof window !== "undefined" && window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0",
    host_pools: {
      "eastmoney_quote": ["push2.eastmoney.com", "82.push2.eastmoney.com", "push2ex.eastmoney.com"],
      "eastmoney_kline": ["push2his.eastmoney.com", "82.push2his.eastmoney.com"],
      "tencent_quote": ["qt.gtimg.cn", "sqt.gtimg.cn"],
      "tencent_kline": ["web.ifzq.gtimg.cn", "proxy.finance.qq.com"],
      "sina_quote": ["hq.sinajs.cn"],
      "data-api.binance.vision": ["data-api.binance.vision", "api.binance.com", "api1.binance.com"],
      "www.okx.com": ["www.okx.com", "aws.okx.com"]
    },
    schema_version: 1,
    hedging: {
      enabled: true,
      p95_multiplier: 1.6,
      t0_soft_timeout_ms: { min: 350, default: 480, max: 1500 },
      kline_soft_timeout_ms: { min: 900, default: 1800, max: 2800 },
      intraday_soft_timeout_ms: { min: 500, default: 800, max: 1800 },
    },
    aimd: {
      min_concurrency: 2,
      initial_concurrency: 4,
      max_concurrency: 8,
      additive_step_successes: 6,
      multiplicative_beta: 0.5,
      cooldown_steps_sec: [15, 45, 120],
    },
    sanity: {
      kline_qfq_overlap_days: 3,
      kline_qfq_max_drift_pct: 0.5,
      t0_max_price_jump_pct: 25.0,
      t0_required_fields: ["price", "prev_close"],
      t0_hydratable_fields: ["prev_close", "open", "high", "low", "volume", "amount", "amount_yi", "turnover", "total_cap_yi", "float_cap_yi", "pe_ttm", "pb", "amplitude", "name", "pct", "change_pct", "trade_date"],
      kline_cold_ttl_intraday_sec: 21600,
      kline_cold_ttl_closed_sec: 43200,
    },
    markets: {
      // [DO_NOT_DELETE] 5 源分市场主备路由表（腾讯/东财/新浪/Yahoo/Stooq），单源限流或故障时按序自动降级
      CN_MAIN: { quote_order: ["tencent", "eastmoney", "sina"], kline_order: ["tencent", "eastmoney", "sina", "yahoo"], intraday_order: ["eastmoney", "tencent", "sina"], batch_size: { tencent: 60, eastmoney: 40, sina: 60 } },
      CN_BJ:   { quote_order: ["eastmoney", "tencent", "sina"], kline_order: ["eastmoney", "tencent", "sina"], intraday_order: ["eastmoney", "tencent", "sina"], batch_size: { eastmoney: 30, tencent: 40, sina: 40 } },
      CN_ETF:  { quote_order: ["tencent", "eastmoney", "sina"], kline_order: ["tencent", "eastmoney", "sina"], intraday_order: ["eastmoney", "tencent", "sina"], batch_size: { tencent: 60, eastmoney: 40, sina: 60 } },
      HK:      { quote_order: ["tencent", "eastmoney", "yahoo"], kline_order: ["tencent", "yahoo", "eastmoney", "stooq"], intraday_order: ["tencent", "eastmoney", "yahoo"], batch_size: { tencent: 40, eastmoney: 30, yahoo: 20 } },
      US:      { quote_order: ["tencent", "sina", "yahoo", "eastmoney", "stooq"], kline_order: ["tencent", "yahoo", "stooq", "eastmoney"], intraday_order: ["yahoo", "tencent", "eastmoney"], batch_size: { tencent: 40, sina: 40, yahoo: 20, eastmoney: 25, stooq: 10 } },
      CRYPTO:  { quote_order: ["binance", "okx", "gate", "htx", "cryptocompare", "sina"], kline_order: ["binance", "okx", "gate", "htx", "cryptocompare"], intraday_order: ["binance", "okx", "gate"], batch_size: { binance: 30, okx: 20, gate: 20, htx: 20, cryptocompare: 20, sina: 30 } },
      EU:      { quote_order: ["yahoo", "eastmoney", "tencent", "stooq"], kline_order: ["yahoo", "stooq", "eastmoney", "tencent"], intraday_order: ["yahoo", "eastmoney", "tencent"], batch_size: { yahoo: 20, eastmoney: 25, tencent: 30, stooq: 10 } },
      JP:      { quote_order: ["yahoo", "eastmoney", "tencent", "stooq"], kline_order: ["yahoo", "stooq", "eastmoney", "tencent"], intraday_order: ["yahoo", "eastmoney", "tencent"], batch_size: { yahoo: 20, eastmoney: 25, tencent: 30, stooq: 10 } },
      GLOBAL:  { quote_order: ["yahoo", "eastmoney", "tencent", "stooq"], kline_order: ["yahoo", "stooq", "eastmoney", "tencent"], intraday_order: ["yahoo", "eastmoney", "tencent"], batch_size: { yahoo: 20, eastmoney: 25, tencent: 30, stooq: 10 } },
    },
    fault_playbooks: {
      NET_TCP_STALL: "reset_host_pool_and_failover",
      NET_DNS_HIJACK: "flush_pool_and_switch_backup_host",
      SRC_RATE_LIMIT: "aimd_halve_and_cooldown_rotate_host",
      SRC_SCHEMA_DRIFT: "trip_parser_breaker_and_failover",
      DATA_POISONING: "reject_packet_and_cross_verify",
      LOCAL_CACHE_CORRUPT: "atomic_reset_cache_and_backfill",
    },
  };

  function nowMs() {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return performance.now();
    }
    return Date.now();
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function isFinitePos(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0;
  }

  function isFiniteNonNeg(v) {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0;
  }

  const US_100_INDICES = new Set(["NDX", "NDX100", "IXIC", "SPX", "DJIA", "DJI", "RUT", "SOX", "VIX", "NYA", "MID", "SML", "OEX", "XAX", "W5000", "COMP"]);
  const HK_100_INDICES = new Set(["HSI", "HSCEI", "HSTECH", "HSCI", "VHSI", "HSCCI"]);
  const JP_100_INDICES = new Set(["N225", "TPX", "TOPIX"]);
  const EU_EUR_100_INDICES = new Set(["GDAXI", "DAX", "FCHI", "CAC", "SX5E", "STOXX50E", "AEX", "IBEX", "MIB"]);
  const EU_GBP_100_INDICES = new Set(["FTSE", "UKX"]);
  const EU_CHF_100_INDICES = new Set(["SMI"]);
  const KR_100_INDICES = new Set(["KS11", "KOSPI"]);
  const TW_100_INDICES = new Set(["TWII"]);
  const SG_100_INDICES = new Set(["STI"]);
  const AU_100_INDICES = new Set(["AS51", "AXJO"]);

  function classify100Index(s) {
    const u = String(s || "").trim().toUpperCase();
    const code = u.startsWith("100.") ? u.slice(4) : u;
    if (US_100_INDICES.has(code)) return { bucket: "US", currency: "USD", tz: "America/New_York" };
    if (HK_100_INDICES.has(code)) return { bucket: "HK", currency: "HKD", tz: "Asia/Hong_Kong" };
    if (JP_100_INDICES.has(code)) return { bucket: "JP", currency: "JPY", tz: "Asia/Tokyo" };
    if (EU_EUR_100_INDICES.has(code)) return { bucket: "EU", currency: "EUR", tz: "Europe/Berlin" };
    if (EU_GBP_100_INDICES.has(code)) return { bucket: "EU", currency: "GBP", tz: "Europe/London" };
    if (EU_CHF_100_INDICES.has(code)) return { bucket: "EU", currency: "CHF", tz: "Europe/Zurich" };
    if (KR_100_INDICES.has(code)) return { bucket: "GLOBAL", currency: "KRW", tz: "Asia/Seoul" };
    if (TW_100_INDICES.has(code)) return { bucket: "GLOBAL", currency: "TWD", tz: "Asia/Taipei" };
    if (SG_100_INDICES.has(code)) return { bucket: "GLOBAL", currency: "SGD", tz: "Asia/Singapore" };
    if (AU_100_INDICES.has(code)) return { bucket: "GLOBAL", currency: "AUD", tz: "Australia/Sydney" };
    return { bucket: "GLOBAL", currency: "CNY", tz: "Asia/Shanghai" };
  }

  function isUs100Index(s) {
    const u = String(s || "").trim().toUpperCase();
    return u.startsWith("100.") && US_100_INDICES.has(u.slice(4));
  }

  function isCnConvertibleBond(secid) {
    const s = String(secid || "").trim().toLowerCase();
    if (!s) return false;
    if (s.includes(".")) {
      const [mkt, code] = s.split(".", 2);
      if (/^\d{6}$/.test(code)) {
        return (mkt === "1" && code.startsWith("11")) || (mkt === "0" && code.startsWith("12"));
      }
      return false;
    }
    return /^(sh11\d{4}|sz12\d{4})$/.test(s);
  }

  class PriorityLaneScheduler {
    constructor(maxConcurrent = 8, defaultSourceLimit = 4) {
      this._maxConcurrent = clamp(Math.floor(Number(maxConcurrent) || 8), 1, 16);
      this._defaultSourceLimit = clamp(Math.floor(Number(defaultSourceLimit) || 4), 1, 12);
      this._active = 0;
      this._queues = { 0: [], 1: [], 2: [] };
      this._srcLimits = new Map();
      this._srcActive = new Map();
    }

    setMaxConcurrent(n) {
      this._maxConcurrent = clamp(Math.floor(Number(n) || 8), 1, 16);
      this._drain();
    }

    setSourceLimit(src, n) {
      if (!src) return;
      this._srcLimits.set(String(src), clamp(Math.floor(Number(n) || this._defaultSourceLimit), 1, 12));
      this._drain();
    }

    getSourceLimit(src) {
      if (!src) return this._defaultSourceLimit;
      const lim = this._srcLimits.get(String(src));
      return Number.isFinite(lim) ? lim : this._defaultSourceLimit;
    }

    schedule(lane, taskFn, src = null) {
      const p = lane === 0 || lane === "P0" ? 0 : (lane === 1 || lane === "P1" ? 1 : 2);
      const srcKey = src ? String(src) : "";
      return new Promise((resolve, reject) => {
        this._queues[p].push({ taskFn, resolve, reject, src: srcKey });
        this._drain();
      });
    }

    _takeEligible(q) {
      for (let i = 0; i < q.length; i++) {
        const item = q[i];
        if (!item.src) return q.splice(i, 1)[0];
        const act = this._srcActive.get(item.src) || 0;
        const lim = this.getSourceLimit(item.src);
        if (act < lim) return q.splice(i, 1)[0];
      }
      return null;
    }

    _drain() {
      while (this._active < this._maxConcurrent) {
        const next = this._takeEligible(this._queues[0]) || this._takeEligible(this._queues[1]) || this._takeEligible(this._queues[2]);
        if (!next) break;
        this._active++;
        if (next.src) {
          this._srcActive.set(next.src, (this._srcActive.get(next.src) || 0) + 1);
        }
        const release = () => {
          this._active = Math.max(0, this._active - 1);
          if (next.src) {
            this._srcActive.set(next.src, Math.max(0, (this._srcActive.get(next.src) || 0) - 1));
          }
        };
        Promise.resolve()
          .then(() => next.taskFn())
          .then(
            (res) => { release(); next.resolve(res); this._drain(); },
            (err) => { release(); next.reject(err); this._drain(); }
          );
      }
    }

    getStats() {
      const sourceLimits = {};
      for (const [k, v] of this._srcLimits.entries()) sourceLimits[k] = v;
      return {
        maxConcurrent: this._maxConcurrent,
        active: this._active,
        sourceLimits,
        pending: { P0: this._queues[0].length, P1: this._queues[1].length, P2: this._queues[2].length },
      };
    }
  }

  class QuoteHubEngine {
    constructor(manifest) {
      this._manifest = this._validateManifest(manifest) ? manifest : DEFAULT_MANIFEST;
      this._prevManifest = this._manifest;
      this._stats = new Map(); // key: `${bucket}|${dataType}|${src}`
      this._aimd = new Map();  // key: src -> { limit, streak, failCount, cooldownUntil, parserTrippedUntil }
      this._faultCounts = {
        NET_TCP_STALL: 0,
        NET_DNS_HIJACK: 0,
        SRC_RATE_LIMIT: 0,
        SRC_SCHEMA_DRIFT: 0,
        DATA_POISONING: 0,
        LOCAL_CACHE_CORRUPT: 0,
      };
      this._healEvents = [];
      this._networkGen = 1;
      this._lastNetInterface = "unknown";
      this._lastGoodQuoteTs = 0;
      this._consecutiveFails = 0;
      this._healedCount = 0;
      this._lastGuardianHealTs = 0;
      this._hostPoolIdx = new Map();
      this._hostFailCounts = new Map();
      this._manifestLoadedFromFile = false;
      this._lastNativeFlushMs = 0;
      this._nativeFlushCount = 0;
      this._scheduler = new PriorityLaneScheduler(this._manifest.aimd.max_concurrency || 8, this._manifest.aimd.initial_concurrency || 4);
    }

    _validateManifest(m) {
      return Boolean(
        m && typeof m === "object" &&
        m.markets && typeof m.markets === "object" &&
        m.hedging && typeof m.hedging === "object" &&
        m.aimd && typeof m.aimd === "object"
      );
    }

    applyManifest(nextManifest) {
      if (!this._validateManifest(nextManifest)) {
        this._logHeal("MANIFEST_REJECTED", "invalid_schema_rollback_to_prev");
        return false;
      }
      this._prevManifest = this._manifest;
      this._manifest = nextManifest;
      this._logHeal("MANIFEST_APPLIED", `version=${nextManifest.manifest_version || "custom"}`);
      return true;
    }

    rollbackManifest() {
      if (this._prevManifest && this._prevManifest !== this._manifest) {
        this._manifest = this._prevManifest;
        this._logHeal("MANIFEST_ROLLBACK", `version=${this._manifest.manifest_version || "default"}`);
        return true;
      }
      return false;
    }

    getManifest() {
      return this._manifest;
    }

    _logHeal(action, detail) {
      this._healedCount = (this._healedCount || 0) + 1;
      this._healEvents.push({ ts: Date.now(), action, detail: String(detail || "") });
      if (this._healEvents.length > 40) this._healEvents.shift();
    }

    // 1. 分市场拆桶：A股主板 / 北交所 / ETF / 港股 / 美股 / 加密
    classifyMarketBucket(rawSecid) {
      const s = String(rawSecid || "").trim();
      const upper = s.toUpperCase();
      if (upper.startsWith("99.") || upper.startsWith("CRYPTO:") || upper.startsWith("CRYPTO.")) {
        return "CRYPTO";
      }
      if (s.startsWith("100.")) {
        return classify100Index(s).bucket;
      }
      if (s.startsWith("105.") || s.startsWith("106.") || s.startsWith("107.") || /^US\./i.test(s)) {
        return "US";
      }
      if (s.startsWith("116.") || s.startsWith("124.") || s.startsWith("128.") || /^HK\./i.test(s)) {
        return "HK";
      }
      if (!upper.includes(".") && /USDT$|BTC$|ETH$/.test(upper)) {
        return "CRYPTO";
      }
      const m = s.match(/^([01])\.(\d{6})$/);
      if (m) {
        const mkt = m[1];
        const code = m[2];
        if (mkt === "0" && (code.startsWith("8") || code.startsWith("4") || code.startsWith("92"))) {
          return "CN_BJ";
        }
        if ((mkt === "1" && (code.startsWith("50") || code.startsWith("51") || code.startsWith("52") || code.startsWith("53") || code.startsWith("56") || code.startsWith("58"))) ||
            (mkt === "0" && (code.startsWith("15") || code.startsWith("16") || code.startsWith("18")))) {
          return "CN_ETF";
        }
        return "CN_MAIN";
      }
      return "CN_MAIN";
    }

    bucketSecids(secids) {
      const buckets = {};
      const seen = new Set();
      for (const raw of (secids || [])) {
        const s = String(raw || "").trim();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        const b = this.classifyMarketBucket(s);
        if (!buckets[b]) buckets[b] = [];
        buckets[b].push(s);
      }
      return buckets;
    }

    // 2. 6 类错误指纹识别与自动修复剧本
    classifyFault(err, meta) {
      const msg = String((err && (err.message || err.code || err)) || "").toLowerCase();
      const status = Number((meta && meta.status) || (err && err.status) || 0);
      if (meta && meta.cacheCorrupt) return "LOCAL_CACHE_CORRUPT";
      if (meta && meta.poisoned) return "DATA_POISONING";
      if (meta && meta.schemaDrift) return "SRC_SCHEMA_DRIFT";
      if (status === 403 || status === 429 || /403|429|rate.?limit|forbidden|captcha|blocked|反爬|限流/.test(msg)) {
        return "SRC_RATE_LIMIT";
      }
      if (/dns|enotfound|eai_again|host.*not.*found|cannot.*find.*host|nxdomain/.test(msg)) {
        return "NET_DNS_HIJACK";
      }
      if (/timeout|timed.?out|stall|econnreset|epipe|broken.?pipe|network.*lost|socket|abort|tls|ssl/.test(msg)) {
        return "NET_TCP_STALL";
      }
      if (/json|unexpected token|parse|schema|empty.*payload|missing.*field|malformed/.test(msg)) {
        return "SRC_SCHEMA_DRIFT";
      }
      return "NET_TCP_STALL";
    }

    _getMetric(bucket, dataType, src) {
      const key = `${bucket}|${dataType}|${src}`;
      let m = this._stats.get(key);
      if (!m) {
        m = {
          ewmaMs: 320,
          latencies: [],
          outcomes: [], // 1=ok, 0=fail
          completeness: 1.0,
          okCount: 0,
          failCount: 0,
          lastTs: 0,
        };
        this._stats.set(key, m);
      }
      return m;
    }

    _getAimd(src) {
      let a = this._aimd.get(src);
      if (!a) {
        const cfg = this._manifest.aimd || DEFAULT_MANIFEST.aimd;
        a = {
          limit: cfg.initial_concurrency || 4,
          streak: 0,
          failCount: 0,
          cooldownUntil: 0,
          parserTrippedUntil: 0,
          lastFault: "",
        };
        this._aimd.set(src, a);
      }
      return a;
    }

    recordOutcome(bucket, dataType, src, { ok, latencyMs, completeness = 1.0, err = null, meta = null }) {
      const m = this._getMetric(bucket, dataType, src);
      const a = this._getAimd(src);
      const cfg = this._manifest.aimd || DEFAULT_MANIFEST.aimd;
      const now = nowMs();
      m.lastTs = Date.now();

      if (ok) {
        const lat = clamp(Number(latencyMs) || 250, 10, 15000);
        m.ewmaMs = m.okCount === 0 ? lat : (m.ewmaMs * 0.72 + lat * 0.28);
        m.latencies.push(lat);
        if (m.latencies.length > 50) m.latencies.shift();
        m.outcomes.push(1);
        if (m.outcomes.length > 20) m.outcomes.shift();
        const comp = clamp(Number(completeness), 0, 1);
        m.completeness = m.completeness * 0.7 + comp * 0.3;
        m.okCount++;

        a.failCount = 0;
        a.streak++;
        if (a.streak >= (cfg.additive_step_successes || 6)) {
          a.streak = 0;
          a.limit = clamp(a.limit + 1, cfg.min_concurrency || 2, cfg.max_concurrency || 8);
          this._syncSchedulerConcurrency(src);
        }
        return { fault: null, playbook: null };
      }

      const fault = this.classifyFault(err, meta);
      const playbook = (this._manifest.fault_playbooks && this._manifest.fault_playbooks[fault]) || "failover";
      this._faultCounts[fault] = (this._faultCounts[fault] || 0) + 1;
      m.outcomes.push(0);
      if (m.outcomes.length > 20) m.outcomes.shift();
      m.failCount++;

      a.streak = 0;
      a.failCount++;
      a.lastFault = fault;
      const steps = cfg.cooldown_steps_sec || [15, 45, 120];
      const stepIdx = Math.min(a.failCount - 1, steps.length - 1);
      const cdMs = steps[stepIdx] * 1000;

      if (fault === "SRC_RATE_LIMIT") {
        a.limit = Math.max(cfg.min_concurrency || 2, Math.floor(a.limit * (cfg.multiplicative_beta || 0.5)));
        a.cooldownUntil = now + cdMs;
        this._syncSchedulerConcurrency(src);
        this._logHeal("AIMD_RATE_LIMIT_HEAL", `${src} limit->${a.limit} cooldown=${steps[stepIdx]}s`);
      } else if (fault === "SRC_SCHEMA_DRIFT") {
        if (!a.parserTrippedMap || typeof a.parserTrippedMap !== "object") a.parserTrippedMap = {};
        a.parserTrippedMap[`${bucket}|${dataType}`] = now + Math.max(cdMs, 60000);
        this._logHeal("PARSER_BREAKER_TRIP", `${src} (${bucket}/${dataType}) muted ${Math.round(Math.max(cdMs, 60000) / 1000)}s`);
      } else if (fault === "NET_TCP_STALL" || fault === "NET_DNS_HIJACK") {
        a.cooldownUntil = now + Math.min(cdMs, 20000);
        this._triggerNativePoolFlush(fault);
        this._logHeal("CONN_STALL_FAILOVER", `${src} fault=${fault} cooldown=${Math.round(Math.min(cdMs, 20000) / 1000)}s`);
      } else if (fault === "DATA_POISONING") {
        this._logHeal("POISON_PACKET_BLOCKED", `${src} (${bucket}) rejected`);
      }
      return { fault, playbook };
    }

    _syncSchedulerConcurrency(targetSrc = null) {
      if (!this._scheduler) return;
      const cfg = this._manifest.aimd || DEFAULT_MANIFEST.aimd;
      const minC = cfg.min_concurrency || 2;
      const maxC = cfg.max_concurrency || 8;
      if (typeof this._scheduler.setSourceLimit === "function") {
        if (targetSrc) {
          const a = this._aimd.get(targetSrc);
          if (a && Number.isFinite(a.limit)) {
            this._scheduler.setSourceLimit(targetSrc, clamp(a.limit, minC, maxC));
          }
        } else {
          for (const [src, a] of this._aimd.entries()) {
            if (a && Number.isFinite(a.limit)) {
              this._scheduler.setSourceLimit(src, clamp(a.limit, minC, maxC));
            }
          }
        }
      }
    }

    getAimdLimit(src) {
      return this._getAimd(src).limit;
    }

    // v25.3.1 QuoteGuardian: 手动刷新/守护主动触发时，解封所有软冷却、解析器熔断并重置 AIMD 并发上限
    clearSoftCooldowns(reason = "manual_refresh") {
      const now = nowMs();
      const cfg = this._manifest.aimd || DEFAULT_MANIFEST.aimd;
      const initLim = cfg.initial_concurrency || 4;
      const cleared = [];
      for (const [src, a] of this._aimd.entries()) {
        if (!a) continue;
        if (
          (a.cooldownUntil && a.cooldownUntil > now) ||
          (a.parserTrippedUntil && a.parserTrippedUntil > now) ||
          a.failCount > 0 ||
          (Number.isFinite(a.limit) && a.limit < initLim)
        ) {
          a.cooldownUntil = 0;
          a.parserTrippedUntil = 0;
          if (a.parserTrippedMap && typeof a.parserTrippedMap === "object") a.parserTrippedMap = {};
          a.failCount = 0;
          a.streak = 0;
          a.limit = initLim;
          this._syncSchedulerConcurrency(src);
          cleared.push(src);
        }
      }
      if (cleared.length) {
        this._logHeal("GUARDIAN_SOFT_RESET", `reason=${reason} cleared=${cleared.join(",")}`);
      }
      return cleared;
    }

    // 3. 动态 P95 软超时计算（用于对冲竞速）
    getSoftTimeoutMs(bucket, dataType, src) {
      const h = (this._manifest.hedging) || DEFAULT_MANIFEST.hedging;
      const bounds = dataType === "kline"
        ? h.kline_soft_timeout_ms
        : (dataType === "intraday" ? h.intraday_soft_timeout_ms : h.t0_soft_timeout_ms);
      const b = bounds || { min: 350, default: 480, max: 1500 };
      const m = this._stats.get(`${bucket}|${dataType}|${src}`);
      if (!m || m.latencies.length < 5) return b.default;
      const sorted = m.latencies.slice().sort((x, y) => x - y);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
      return Math.round(clamp(p95 * (h.p95_multiplier || 1.6), b.min, b.max));
    }

    // 4. EWMA 动态健康排位（取代静态瀑布顺序）
    rankSources(bucket, dataType, preferredSource, fallbackOrder) {
      const mCfg = (this._manifest.markets && this._manifest.markets[bucket]) || {};
      const manifestOrder = mCfg[`${dataType}_order`] || (dataType === "quote" ? mCfg.quote_order : null);
      const baseOrder = Array.isArray(manifestOrder) && manifestOrder.length
        ? manifestOrder.slice()
        : (Array.isArray(fallbackOrder) && fallbackOrder.length
            ? fallbackOrder.slice()
            : ["tencent", "eastmoney", "sina"]);

      const now = nowMs();
      const scored = baseOrder.map((src, idx) => {
        const m = this._stats.get(`${bucket}|${dataType}|${src}`);
        const a = this._aimd.get(src);
        const _pMapTs = (a && a.parserTrippedMap && a.parserTrippedMap[`${bucket}|${dataType}`]) || 0;
        const parserBlocked = Boolean(a && Math.max(a.parserTrippedUntil || 0, _pMapTs) > now);
        const cooling = Boolean(a && a.cooldownUntil > now);
        const succRate = m && m.outcomes.length
          ? (m.outcomes.reduce((acc, v) => acc + v, 0) / m.outcomes.length)
          : 0.92;
        const ewma = m ? m.ewmaMs : 350;
        const comp = m ? m.completeness : 1.0;
        // 综合健康分：成功率(50) + 完整度(25) + 速度(25) - 冷却惩罚 - 解析器熔断惩罚 + 初始序微偏置
        let score = succRate * 50 + comp * 25 + clamp((1200 - ewma) / 1200, 0, 1) * 25 - idx * 1.2;
        if (preferredSource && preferredSource !== "auto" && src === preferredSource) score += 18;
        if (cooling) score -= 45;
        if (parserBlocked) score -= 90;
        return { src, score, parserBlocked, cooling };
      });

      scored.sort((a, b) => b.score - a.score);
      // v24.3.0 QuoteGuardian: 全源熔断防死锁——若所有候选源均处于冷却/熔断，自动半开解封得分最高源并记录自愈
      if (scored.length && scored.every((x) => x.cooling || x.parserBlocked)) {
        const bestSrc = scored[0].src;
        const a = this._aimd.get(bestSrc);
        if (a) {
          a.cooldownUntil = Math.min(a.cooldownUntil || 0, now);
          a.parserTrippedUntil = Math.min(a.parserTrippedUntil || 0, now);
          if (a.parserTrippedMap && typeof a.parserTrippedMap === "object") {
            delete a.parserTrippedMap[`${bucket}|${dataType}`];
          }
          a.failCount = 0;
          a.lastFault = "";
          a.limit = Math.max(a.limit || 2, (this._manifest && this._manifest.aimd && this._manifest.aimd.initial_concurrency) || 4);
          this._logHeal("GUARDIAN_HALF_OPEN_RELEASE", `bucket=${bucket} type=${dataType} src=${bestSrc}`);
        }
      }
      // 保留所有候选源（即使冷却也放到末尾兜底，绝不因全冷却返回空数组）
      return scored.map((x) => x.src);
    }

    // 5. 软超时对冲竞速（Hedged Racing：支持子级 AbortController 取消败者、双阶段中断与零监听器泄漏）
    // [DO_NOT_DELETE] 动态 P95 软超时对冲竞速：主源慢响应时自动并发补发备源，兼顾首包延迟与多源防封配额
    async hedgedRace({ candidates, runner, softTimeoutMs = 480, isComplete = null, signal = null }) {
      const list = (candidates || []).filter(Boolean);
      if (!list.length) return { value: null, source: "", hedged: false, errors: [], attempted: [] };
      const checkOk = typeof isComplete === "function"
        ? isComplete
        : (v) => Boolean(v && (typeof v !== "object" || Object.keys(v).length > 0));

      const errors = [];
      const attempted = new Set();
      let bestPartial = null;
      let bestPartialSrc = "";

      const makeChildCtrl = () => {
        if (typeof AbortController !== "function") return { controller: null, signal: signal || null, cleanup: () => {} };
        const ctrl = new AbortController();
        if (signal && signal.aborted) {
          try { ctrl.abort(); } catch (_) {}
          return { controller: ctrl, signal: ctrl.signal, cleanup: () => {} };
        }
        const onExtAbort = () => { try { ctrl.abort(); } catch (_) {} };
        if (signal && typeof signal.addEventListener === "function") {
          signal.addEventListener("abort", onExtAbort, { once: true });
        }
        const cleanup = () => {
          if (signal && typeof signal.removeEventListener === "function") {
            try { signal.removeEventListener("abort", onExtAbort); } catch (_) {}
          }
        };
        return { controller: ctrl, signal: ctrl.signal, cleanup };
      };

      const runOne = (src) => {
        const child = makeChildCtrl();
        const t0 = nowMs();
        let abortedByRace = false;
        const promise = Promise.resolve()
          .then(() => runner(src, child.signal))
          .then((val) => {
            child.cleanup();
            if (!abortedByRace && !(child.signal && child.signal.aborted)) {
              attempted.add(src);
            }
            return { ok: true, src, val, elapsedMs: nowMs() - t0 };
          })
          .catch((err) => {
            child.cleanup();
            const isAbort = abortedByRace || (err && err.name === "AbortError") || Boolean(child.signal && child.signal.aborted);
            if (!isAbort) {
              attempted.add(src);
            }
            return { ok: false, src, err, aborted: isAbort, elapsedMs: nowMs() - t0 };
          });
        return {
          promise,
          abort: () => {
            abortedByRace = true;
            try { if (child.controller) child.controller.abort(); } catch (_) {}
            child.cleanup();
          },
        };
      };

      if (signal && signal.aborted) {
        const ab = new Error("Aborted");
        ab.name = "AbortError";
        throw ab;
      }

      // 若只有一个候选源，直接执行
      if (list.length === 1 || !this._manifest.hedging || !this._manifest.hedging.enabled) {
        for (const src of list) {
          if (signal && signal.aborted) { const ab = new Error("Aborted"); ab.name = "AbortError"; throw ab; }
          const r = await runOne(src).promise;
          if (r.ok && checkOk(r.val)) return { value: r.val, source: src, hedged: false, elapsedMs: r.elapsedMs, errors, attempted: Array.from(attempted) };
          if (r.ok && r.val && !bestPartial) { bestPartial = r.val; bestPartialSrc = src; }
          if (!r.ok) errors.push({ src, err: r.err });
        }
        return { value: bestPartial, source: bestPartialSrc, hedged: false, errors, attempted: Array.from(attempted) };
      }

      // 启动主源，并在 softTimeoutMs 后按需拉起第 2 源并发对冲
      const t0Task = runOne(list[0]);
      let hedgeTimer = null;
      let hedged = false;
      const raceFirst = await new Promise((resolve) => {
        let settled = false;
        const onAbort = () => done("abort", null);
        const done = (tag, payload) => {
          if (settled) return;
          settled = true;
          if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
          if (signal && typeof signal.removeEventListener === "function") {
            try { signal.removeEventListener("abort", onAbort); } catch (_) {}
          }
          resolve({ tag, payload });
        };
        t0Task.promise.then((r) => done("p0", r));
        hedgeTimer = setTimeout(() => {
          hedged = true;
          done("timeout", null);
        }, clamp(Number(softTimeoutMs) || 480, 120, 3000));
        if (signal && typeof signal.addEventListener === "function") {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      });

      if (raceFirst.tag === "abort") {
        t0Task.abort();
        const ab = new Error("Aborted");
        ab.name = "AbortError";
        throw ab;
      }
      if (raceFirst.tag === "p0") {
        const r0 = raceFirst.payload;
        if (r0.ok && checkOk(r0.val)) {
          return { value: r0.val, source: r0.src, hedged: false, elapsedMs: r0.elapsedMs, errors, attempted: Array.from(attempted) };
        }
        if (r0.ok && r0.val) { bestPartial = r0.val; bestPartialSrc = r0.src; }
        if (!r0.ok) errors.push({ src: r0.src, err: r0.err });
      } else {
        // 触发软超时对冲：立刻并发拉起候选源 1，与尚未完成的 p0 竞速，胜者立即取消败者
        this._logHeal("HEDGED_RACE_TRIGGERED", `${list[0]} > ${softTimeoutMs}ms -> racing ${list[1]}`);
        const t1Task = runOne(list[1]);
        const winner = await new Promise((resolve) => {
          let finished = 0;
          let resolved = false;
          const results = [];
          const onAbort2 = () => {
            if (resolved) return;
            resolved = true;
            t0Task.abort();
            t1Task.abort();
            resolve({ aborted: true, winner: null, all: results });
          };
          const finish = (out) => {
            if (resolved) return;
            resolved = true;
            if (signal && typeof signal.removeEventListener === "function") {
              try { signal.removeEventListener("abort", onAbort2); } catch (_) {}
            }
            resolve(out);
          };
          if (signal && signal.aborted) { onAbort2(); return; }
          if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", onAbort2, { once: true });
          }
          const onRes = (r, isFirst) => {
            finished++;
            results.push(r);
            if (!resolved && r.ok && checkOk(r.val)) {
              if (isFirst) t1Task.abort();
              else t0Task.abort();
              finish({ aborted: false, winner: r, all: results });
              return;
            }
            if (!resolved && finished >= 2) {
              finish({ aborted: false, winner: null, all: results });
            }
          };
          t0Task.promise.then((r) => onRes(r, true));
          t1Task.promise.then((r) => onRes(r, false));
        });
        if (winner.aborted) {
          const ab = new Error("Aborted");
          ab.name = "AbortError";
          throw ab;
        }
        if (winner.winner) {
          return { value: winner.winner.val, source: winner.winner.src, hedged: true, elapsedMs: winner.winner.elapsedMs, errors, attempted: Array.from(attempted) };
        }
        for (const r of winner.all) {
          if (r.ok && r.val && !bestPartial) { bestPartial = r.val; bestPartialSrc = r.src; }
          if (!r.ok) errors.push({ src: r.src, err: r.err });
        }
      }

      // 其余候选源顺序兜底
      const startIdx = hedged ? 2 : 1;
      for (let i = startIdx; i < list.length; i++) {
        if (signal && signal.aborted) { const ab = new Error("Aborted"); ab.name = "AbortError"; throw ab; }
        const r = await runOne(list[i]).promise;
        if (r.ok && checkOk(r.val)) {
          return { value: r.val, source: r.src, hedged, elapsedMs: r.elapsedMs, errors, attempted: Array.from(attempted) };
        }
        if (r.ok && r.val && !bestPartial) { bestPartial = r.val; bestPartialSrc = r.src; }
        if (!r.ok) errors.push({ src: r.src, err: r.err });
      }
      return { value: bestPartial, source: bestPartialSrc, hedged, errors, attempted: Array.from(attempted) };
    }

    // 6. 物理合理性哨兵 + 字段级拼装 (Field-Level Hydration)
    sanitizeQuote(q, refQuote, bucket) {
      if (!q || typeof q !== "object") return { ok: false, reason: "empty" };
      const price = Number(q.price);
      if (!Number.isFinite(price) || price <= 0) return { ok: false, reason: "invalid_price" };
      const prevClose = Number(q.prev_close || q.prevClose || 0);
      const refPx = isFinitePos(refQuote && refQuote.price) ? Number(refQuote.price) : prevClose;
      const qName = String(q.name || "").trim();
      const isCnIpo5 = (bucket === "CN_MAIN" || bucket === "CN_BJ") && (
        Boolean(q.is_ipo) || Boolean(q.no_price_limit) || /^[NC][^\x00-\x7f]/.test(qName)
      );
      const maxJump = bucket === "CRYPTO"
        ? 85.0
        : (isCnIpo5
          ? 400.0
          : (bucket === "HK"
            ? 200.0
            : (bucket === "US"
              ? 85.0
              : ((this._manifest.sanity && this._manifest.sanity.t0_max_price_jump_pct) || 25.0))));
      // 极端错价哨兵（港股无涨跌幅与 A 股新股前 5 日放宽阈值，仍拦截 10 倍/0.1 倍脏包）
      if (isFinitePos(refPx) && bucket !== "CRYPTO") {
        const jumpPct = Math.abs((price - refPx) / refPx) * 100;
        if (jumpPct > maxJump * 1.5 && jumpPct > 45.0) {
          return { ok: false, reason: `price_jump_${jumpPct.toFixed(1)}pct`, poisoned: true };
        }
      }
      if (q.volume !== undefined && q.volume !== null && !isFiniteNonNeg(q.volume)) {
        return { ok: false, reason: "negative_volume", poisoned: true };
      }
      // v24.3.0 智能异常就地修复：OHLC 物理一致性 + 涨跌幅交叉校准（停牌/盘前竞价免误报）
      const repaired = [];
      const isSuspOrPre = q.suspended === true || (Number(q.volume || 0) === 0 && !isFinitePos(q.open));
      if (!isSuspOrPre) {
        const o = Number(q.open);
        const h = Number(q.high);
        const l = Number(q.low);
        if (q.open != null && (!Number.isFinite(o) || o <= 0)) {
          q.open = prevClose > 0 ? prevClose : price;
          repaired.push("open");
        }
        const effOpen = isFinitePos(q.open) ? Number(q.open) : price;
        const hiFloor = Math.max(price, effOpen);
        const loCeil = Math.min(price, effOpen);
        if (q.high != null && (!Number.isFinite(h) || h < hiFloor)) {
          q.high = hiFloor;
          repaired.push("high");
        }
        if (q.low != null && (!Number.isFinite(l) || l <= 0 || l > loCeil)) {
          q.low = loCeil;
          repaired.push("low");
        }
      }
      if (isFinitePos(prevClose)) {
        const calcChg = +(price - prevClose).toFixed(4);
        const calcPct = +(((price - prevClose) / prevClose) * 100).toFixed(2);
        const rawPct = (q.change_pct !== undefined && q.change_pct !== null && q.change_pct !== "") ? q.change_pct : q.pct;
        const curPct = (rawPct !== undefined && rawPct !== null && rawPct !== "") ? Number(rawPct) : NaN;
        if (!Number.isFinite(curPct) || Math.abs(curPct - calcPct) > 0.35) {
          q.change = calcChg;
          q.change_pct = calcPct;
          q.pct = calcPct;
          repaired.push("pct");
        } else {
          if (q.change_pct === undefined || q.change_pct === null || q.change_pct === "") q.change_pct = curPct;
          if (q.pct === undefined || q.pct === null || q.pct === "") q.pct = curPct;
        }
      }
      if (repaired.length) {
        this._logHeal("QUOTE_FIELD_REPAIRED", `bucket=${bucket || ""} fields=${repaired.join(",")}`);
      }
      return { ok: true, reason: "", repaired };
    }

    // 6b. v24.3.0 K线级统一异常清洗与自愈（坏根剔除、日期去重排序、OHLC倒挂修复）
    sanitizeKlineBars(bars, secid = "") {
      if (!Array.isArray(bars) || !bars.length) return bars;
      let dropped = 0;
      let fixed = 0;
      const byDate = new Map();
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i];
        if (!b || typeof b !== "object") { dropped++; continue; }
        const dt = String(b.date || "").trim();
        const close = Number(b.close);
        if (!dt || !Number.isFinite(close) || close <= 0) { dropped++; continue; }
        let open = Number(b.open);
        let high = Number(b.high);
        let low = Number(b.low);
        let vol = Number(b.volume);
        let dirty = false;
        if (!Number.isFinite(open) || open <= 0) { open = close; dirty = true; }
        const hiMin = Math.max(open, close);
        const loMax = Math.min(open, close);
        if (!Number.isFinite(high) || high < hiMin) { high = hiMin; dirty = true; }
        if (!Number.isFinite(low) || low <= 0 || low > loMax) { low = loMax; dirty = true; }
        if (!Number.isFinite(vol) || vol < 0) { vol = 0; dirty = true; }
        if (dirty) fixed++;
        const cleanBar = dirty ? Object.assign({}, b, { date: dt, open, high, low, close, volume: vol }) : b;
        if (byDate.has(dt)) dropped++;
        byDate.set(dt, cleanBar);
      }
      const out = Array.from(byDate.values());
      let outOfOrder = false;
      for (let i = 1; i < out.length; i++) {
        if (out[i].date < out[i - 1].date) { outOfOrder = true; break; }
      }
      if (outOfOrder) {
        out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        fixed++;
      }
      if (bars.adjusted !== undefined) out.adjusted = bars.adjusted;
      if (bars.warnings !== undefined) out.warnings = bars.warnings;
      if (bars._source !== undefined) out._source = bars._source;
      if (dropped > 0 || fixed > 0) {
        this._logHeal("KLINE_SANITIZED", `secid=${secid} dropped=${dropped} fixed=${fixed}`);
      }
      return out;
    }

    // 6c. v24.3.0 QuoteGuardian 行情守护监控（连续失败自愈 + 按需自适应刷新调度）
    recordGuardianPulse(ok, context = "") {
      const now = Date.now();
      if (ok) {
        this._lastGoodQuoteTs = now;
        this._consecutiveFails = 0;
        return { state: "healthy", healed: false };
      }
      this._consecutiveFails = (this._consecutiveFails || 0) + 1;
      if (this._consecutiveFails >= 3 && (now - (this._lastGuardianHealTs || 0)) > 12000) {
        this._lastGuardianHealTs = now;
        this._consecutiveFails = 0;
        this._triggerNativePoolFlush("GUARDIAN_CONSECUTIVE_FAIL");
        const mNow = nowMs();
        for (const [, a] of this._aimd.entries()) {
          if (a.lastFault === "NET_TCP_STALL" || a.lastFault === "NET_DNS_HIJACK") {
            a.cooldownUntil = Math.min(a.cooldownUntil || 0, mNow);
            a.failCount = 0;
          }
        }
        this._logHeal("GUARDIAN_AUTO_RECOVER", `ctx=${context}`);
        try {
          if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
            window.dispatchEvent(new CustomEvent("haozi:quote-guardian-heal", { detail: { reason: "consecutive_fail", context, ts: now } }));
          }
        } catch (_) {}
        return { state: "recovering", healed: true };
      }
      return { state: "degraded", healed: false };
    }

    computeAdaptiveRefreshMs({ secid = "", watchlist = [], marketStatus = null, baseSec = 15, isHidden = false, isOnline = true } = {}) {
      if (isHidden || !isOnline) return 0;
      const baseMs = Math.max(5, Math.min(3600, Number(baseSec || 15))) * 1000;
      const sid = String(secid || "").trim();
      const sids = [sid, ...(Array.isArray(watchlist) ? watchlist.map((w) => (w && (w.secid || w.code)) || "") : [])].filter(Boolean);
      if (/^of\.\d{6}$/i.test(sid)) return 600000;
      if (sids.some((s) => /^crypto\./i.test(s))) return baseMs;
      const bj = new Date(Date.now() + 8 * 3600000);
      const wk = bj.getUTCDay();
      const hm = bj.getUTCHours() * 100 + bj.getUTCMinutes();
      const isWeekday = wk >= 1 && wk <= 5;
      const hasUS = sids.some((s) => /^(105|106|107)\./.test(s) || isUs100Index(s));
      const hasHK = sids.some((s) => /^(116|124)\./.test(s));
      const cnActive = isWeekday && ((hm >= 915 && hm <= 1132) || (hm >= 1258 && hm <= 1505));
      const cnLunch = isWeekday && (hm > 1132 && hm < 1258);
      const hkActive = hasHK && isWeekday && ((hm >= 915 && hm <= 1205) || (hm >= 1258 && hm <= 1610));
      const usActive = hasUS && ((isWeekday && hm >= 2125) || ((wk >= 2 && wk <= 6) && hm <= 510));
      if (cnActive || hkActive || usActive || (marketStatus && marketStatus.is_open === true)) return baseMs;
      if (cnLunch) return Math.max(baseMs, 60000);
      return 600000;
    }

    getGuardianStatus() {
      const now = nowMs();
      const tripped = [];
      for (const [src, a] of this._aimd.entries()) {
        if ((a.cooldownUntil && a.cooldownUntil > now) || (a.parserTrippedUntil && a.parserTrippedUntil > now)) {
          tripped.push(src);
        }
      }
      const ageSec = this._lastGoodQuoteTs ? Math.max(0, Math.round((Date.now() - this._lastGoodQuoteTs) / 1000)) : null;
      const state = this._consecutiveFails >= 2 ? "recovering" : (tripped.length >= 2 ? "degraded" : "healthy");
      return {
        state,
        healed_count: this._healedCount || 0,
        consecutive_fails: this._consecutiveFails || 0,
        last_good_age_sec: ageSec,
        tripped_sources: tripped,
        network_gen: this._networkGen || 0,
        interface_type: this._lastNetInterface || "unknown",
      };
    }

    isQuotePartial(q, bucket, secid, lane) {
      if (!q || typeof q !== "object") return true;
      if (!isFinitePos(q.price)) return true;
      const pc = Number(q.prev_close || q.prevClose || 0);
      if (!Number.isFinite(pc) || pc <= 0) return true;
      const hasOhl = isFinitePos(q.open) || isFinitePos(q.high) || isFinitePos(q.low);
      const hasVol = isFiniteNonNeg(q.volume) && (Number(q.volume) > 0 || Number(q.amount) > 0);
      if (!(hasOhl || hasVol)) return true;
      // v20.27.1: On P0 active stock view (CN_MAIN/CN_BJ/HK/US non-index/non-ETF), if Sina/fallback lacks all valuation/turnover fields, trigger field-level hydration
      const b = String(bucket || "").toUpperCase();
      if (lane === "P0" && (b === "CN_MAIN" || b === "CN_BJ" || b === "HK" || b === "US")) {
        const sid = String(secid || q.secid || "").trim();
        const code = sid.includes(".") ? sid.split(".")[1] : sid;
        const mkt = sid.includes(".") ? sid.split(".")[0] : "";
        const isIdxOrBond = (mkt === "1" && (code.startsWith("000") || code.startsWith("880") || code.startsWith("11")))
          || (mkt === "0" && (code.startsWith("399") || code.startsWith("12")))
          || mkt === "100" || mkt === "124";
        if (!isIdxOrBond) {
          const hasCap = isFinitePos(q.total_cap_yi) || isFinitePos(q.float_cap_yi);
          const hasPe = q.pe_ttm != null && Number.isFinite(Number(q.pe_ttm)) && Number(q.pe_ttm) !== 0;
          const hasTurn = isFinitePos(q.turnover);
          if (!hasCap && !hasPe && !hasTurn) return true;
        }
      }
      return false;
    }

    quoteCompleteness(q) {
      if (!q || typeof q !== "object" || !isFinitePos(q.price)) return 0;
      const sid = String(q.secid || "");
      const isEq = /^(0|1)\.(00|30|60|68)/.test(sid) || /^(sh|sz)(00|30|60|68)/i.test(sid);
      const fields = isEq
        ? ["price", "prev_close", "open", "high", "low", "volume", "amount", "name", "total_cap_yi", "pe_ttm", "turnover"]
        : ["price", "prev_close", "open", "high", "low", "volume", "amount", "name"];
      let hit = 0;
      for (const f of fields) {
        const v = f === "prev_close" ? (q.prev_close ?? q.prevClose) : q[f];
        if (f === "name") { if (v && String(v).trim()) hit++; }
        else if (f === "volume" || f === "amount" || f === "turnover") { if (isFiniteNonNeg(v)) hit++; }
        else if (f === "pe_ttm") { if (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) !== 0) hit++; }
        else { if (isFinitePos(v)) hit++; }
      }
      return hit / fields.length;
    }

    // [DO_NOT_DELETE] 5 源字段级拼装（Field-Level Hydration）：主源缺字段时由次源安全补齐并重算涨跌幅
    mergeHydratedQuote(primary, secondary) {
      if (!primary) return secondary || null;
      if (!secondary) return primary;
      const merged = Object.assign({}, primary);
      const fields = (this._manifest.sanity && this._manifest.sanity.t0_hydratable_fields)
        || DEFAULT_MANIFEST.sanity.t0_hydratable_fields;
      let hydratedCount = 0;
      const signedFields = new Set(["pct", "change_pct", "change"]);
      const nonZeroSigned = new Set(["pe_ttm", "pb"]);
      for (const f of fields) {
        const pv = merged[f];
        const sv = secondary[f];
        const isSigned = signedFields.has(f);
        const isNzSigned = nonZeroSigned.has(f);
        const pEmpty = pv === undefined || pv === null || pv === "" || (typeof pv === "number" && (!Number.isFinite(pv) || (isNzSigned ? pv === 0 : (!isSigned && pv <= 0))));
        const sValid = sv !== undefined && sv !== null && sv !== "" && (typeof sv !== "number" || (Number.isFinite(sv) && (isNzSigned ? sv !== 0 : (isSigned || sv > 0))));
        if (pEmpty && sValid) {
          merged[f] = sv;
          hydratedCount++;
        }
      }
      // prevClose 别名同步
      if (!isFinitePos(merged.prevClose) && isFinitePos(merged.prev_close)) merged.prevClose = merged.prev_close;
      if (!isFinitePos(merged.prev_close) && isFinitePos(merged.prevClose)) merged.prev_close = merged.prevClose;
      const pctMissing = merged.pct === undefined || merged.pct === null || merged.pct === "" || !Number.isFinite(Number(merged.pct));
      const chgPctMissing = merged.change_pct === undefined || merged.change_pct === null || merged.change_pct === "" || !Number.isFinite(Number(merged.change_pct));
      if (chgPctMissing && !pctMissing) merged.change_pct = Number(merged.pct);
      else if (pctMissing && !chgPctMissing) merged.pct = Number(merged.change_pct);
      else if (pctMissing && chgPctMissing && isFinitePos(merged.price) && isFinitePos(merged.prev_close)) {
        const calcPct = +(((Number(merged.price) - Number(merged.prev_close)) / Number(merged.prev_close)) * 100).toFixed(2);
        merged.pct = calcPct;
        merged.change_pct = calcPct;
      }
      if (hydratedCount > 0) {
        merged._hydratedFields = hydratedCount;
        merged._hydratedFrom = secondary.source || secondary._source || "secondary";
      }
      return merged;
    }

    // 7. QFQ 切源连续性守护（防止不同数据源复权因子不同导致指标跳变，同时保护 forceRefresh 与真实除权前复权缩放）
    // [DO_NOT_DELETE] K 线防回跳与 QFQ 前复权连续性哨兵：拦截坏源日期倒退、断层或超阈值复权漂移
    // [TROUBLESHOOTING] 若频繁拒收新 K 线，检查重叠区漂移是否由真实除权引起（> kline_qfq_max_drift_pct）
    guardKlineContinuity(newBars, prevBars, secid, opts) {
      const o = (opts && typeof opts === "object") ? opts : {};
      if (o.forceRefresh) {
        return { bars: newBars, aligned: false, ratio: 1.0, driftPct: 0, skippedReason: "force_refresh" };
      }
      if (!Array.isArray(newBars) || newBars.length < 5 || !Array.isArray(prevBars) || prevBars.length < 5) {
        return { bars: newBars, aligned: false, ratio: 1.0, driftPct: 0 };
      }
      const prevMap = new Map();
      for (let i = Math.max(0, prevBars.length - 20); i < prevBars.length; i++) {
        const b = prevBars[i];
        const d = String((b && (b.date || b.d)) || "").slice(0, 10);
        const c = Number(b && (b.close ?? b.c));
        if (d && Number.isFinite(c) && c > 0) prevMap.set(d, c);
      }
      const ratios = [];
      const needDays = (this._manifest.sanity && this._manifest.sanity.kline_qfq_overlap_days) || 3;
      for (let i = newBars.length - 2; i >= 0 && ratios.length < needDays; i--) {
        const b = newBars[i];
        const d = String((b && (b.date || b.d)) || "").slice(0, 10);
        const c = Number(b && (b.close ?? b.c));
        if (d && prevMap.has(d) && Number.isFinite(c) && c > 0) {
          ratios.push(prevMap.get(d) / c);
        }
      }
      if (ratios.length < 2) return { bars: newBars, aligned: false, ratio: 1.0, driftPct: 0 };
      ratios.sort((x, y) => x - y);
      const medRatio = ratios[Math.floor(ratios.length / 2)];
      const driftPct = Math.abs(medRatio - 1.0) * 100;
      const maxDrift = (this._manifest.sanity && this._manifest.sanity.kline_qfq_max_drift_pct) || 0.5;
      const spread = Math.abs(ratios[ratios.length - 1] - ratios[0]) / medRatio;
      // 除权/拆股/合股(反向拆股)前复权识别防护：新拉取的 QFQ K线整体同比例复权漂移时，绝不倒推缩放回旧价
      const newSrcLower = String(o.newSource || "").trim().toLowerCase();
      const newAdjLower = String(o.newAdjust || "").trim().toLowerCase();
      const isNewQfq = newBars.adjusted !== false && newAdjLower !== "none" && !newSrcLower.includes("sina") && !newSrcLower.includes("stooq");
      const newLast = newBars[newBars.length - 1];
      const prevLast = prevBars[prevBars.length - 1];
      const newLastDate = String((newLast && (newLast.date || newLast.d)) || "").slice(0, 10);
      const prevLastDate = String((prevLast && (prevLast.date || prevLast.d)) || "").slice(0, 10);
      const isSameSource = Boolean(o.newSource && o.prevSource && o.newSource === o.prevSource);
      const isLikelyExDivRebase = isNewQfq && spread < 0.015 && (
        medRatio > 1.0 + (maxDrift / 100) || medRatio < 1.0 - (maxDrift / 100)
      ) && (
        newLastDate > prevLastDate || isSameSource || prevBars.adjusted === false
      );
      if (isLikelyExDivRebase) {
        this._logHeal("QFQ_EXDIV_REBASE_PRESERVED", `${secid || ""} drift=${driftPct.toFixed(2)}% ratio=${medRatio.toFixed(4)}`);
        return { bars: newBars, aligned: false, ratio: medRatio, driftPct, skippedReason: "qfq_exdiv_rebase" };
      }
      // 如果重叠交易日普遍漂移 >0.5% 且比例一致（如未复权回退源与缓存 QFQ 基准不同），自动按比例校准
      if (driftPct > maxDrift && spread < 0.015 && medRatio > 0.1 && medRatio < 10.0) {
        const scaled = newBars.map((b) => {
          const nb = Object.assign({}, b);
          for (const k of ["open", "high", "low", "close", "o", "h", "l", "c"]) {
            if (Number.isFinite(Number(nb[k])) && Number(nb[k]) > 0) {
              nb[k] = Number((Number(nb[k]) * medRatio).toFixed(4));
            }
          }
          return nb;
        });
        if (newBars.adjusted !== undefined) scaled.adjusted = newBars.adjusted;
        if (newBars.warnings !== undefined) scaled.warnings = Array.isArray(newBars.warnings) ? newBars.warnings.slice() : newBars.warnings;
        this._logHeal("QFQ_CONTINUITY_ALIGNED", `${secid || ""} drift=${driftPct.toFixed(2)}% ratio=${medRatio.toFixed(4)}`);
        return { bars: scaled, aligned: true, ratio: medRatio, driftPct };
      }
      return { bars: newBars, aligned: false, ratio: 1.0, driftPct };
    }

    // 7.5 主动触发 iOS 原生 URLSession 连接池清理（同 Wi-Fi 僵尸 TCP 假死自愈，5s 节流防抖）
    _triggerNativePoolFlush(reason = "NET_TCP_STALL") {
      const now = nowMs();
      if (this._lastNativeFlushMs > 0 && (now - this._lastNativeFlushMs < 5000)) return false;
      this._lastNativeFlushMs = now;
      this._nativeFlushCount++;
      try {
        const mh = root && root.webkit && root.webkit.messageHandlers && root.webkit.messageHandlers.haoziNative;
        if (mh && typeof mh.postMessage === "function") {
          mh.postMessage({ action: "flushHttpPool", callId: 0, payload: { reason } });
          this._logHeal("NATIVE_POOL_FLUSHED", `reason=${reason} count=${this._nativeFlushCount}`);
          return true;
        }
      } catch (_) {}
      return false;
    }

    // 8. OS 级网络切换自愈回调（由 Swift NWPathMonitor 触发）
    onNetworkPathChanged(info) {
      this._networkGen++;
      this._lastNetInterface = (info && info.interfaceType) || "unknown";
      // 清除所有瞬态网络超时冷却（保留限流/解析器熔断冷却）
      const now = nowMs();
      for (const [src, a] of this._aimd.entries()) {
        if (a.lastFault === "NET_TCP_STALL" || a.lastFault === "NET_DNS_HIJACK") {
          a.cooldownUntil = Math.min(a.cooldownUntil, now);
          a.failCount = 0;
        }
      }
      this._logHeal("OS_NET_PATH_HEALED", `gen=${this._networkGen} iface=${this._lastNetInterface} status=${(info && info.status) || "satisfied"}`);
      return { networkGen: this._networkGen, interfaceType: this._lastNetInterface };
    }

    schedule(lane, taskFn, src = null) {
      return this._scheduler.schedule(lane, taskFn, src);
    }

    // 9. 智能批量行情执行器：分市场拆桶 + EWMA动态排位 + 软超时对冲 + 物理哨兵 + 字段级拼装
    // [DO_NOT_DELETE] 5 源智能行情聚合入口：分市场拆桶 + 优先级车道调度 + 字段级补全 + 物理哨兵校验
    async runSmartQuotes({ secids, preferredSource, fallbackOrder, fetchBySource, signal, refQuotes, lane = "P1" }) {
      const buckets = this.bucketSecids((secids || []).filter((s) => this.classifyMarketBucket(s) !== "CRYPTO"));
      const fetched = {};
      let firstHitSrc = "";
      const bucketEntries = Object.entries(buckets);
      await Promise.all(bucketEntries.map(async ([bucket, bSecids]) => {
        const order = this.rankSources(bucket, "quote", preferredSource, fallbackOrder);
        const partialMap = {};
        const softMs = this.getSoftTimeoutMs(bucket, "quote", order[0]);
        // 第一步：对整桶使用软超时对冲竞速取主结果
        const raceRes = await this.hedgedRace({
          candidates: order.slice(0, 2),
          softTimeoutMs: softMs,
          signal,
          isComplete: (b) => b && typeof b === "object" && Object.keys(b).length > 0,
          runner: async (src, candSig) => {
            if (candSig && candSig.aborted) return null;
            const t0 = nowMs();
            let recorded = false;
            try {
              const batch = await this.schedule(lane, () => fetchBySource(src, bSecids, candSig || signal), src);
              if (candSig && candSig.aborted) return null;
              const entries = Object.entries(batch || {});
              let compSum = 0;
              let validCnt = 0;
              for (const [k, v] of entries) {
                if (v && isFinitePos(v.price)) {
                  compSum += this.quoteCompleteness(v);
                  validCnt++;
                }
              }
              const ok = validCnt > 0;
              this.recordOutcome(bucket, "quote", src, {
                ok,
                latencyMs: nowMs() - t0,
                completeness: ok ? compSum / validCnt : 0,
                err: ok ? null : new Error("empty_payload"),
                meta: ok ? null : { schemaDrift: entries.length === 0 ? false : true },
              });
              recorded = true;
              if (!ok) throw new Error("empty_batch");
              return batch;
            } catch (err) {
              if (candSig && candSig.aborted) return null;
              if (err && err.name === "AbortError") throw err;
              if (!recorded) this.recordOutcome(bucket, "quote", src, { ok: false, latencyMs: nowMs() - t0, err });
              throw err;
            }
          },
        });
        const applyBatch = (batch, src) => {
          if (!batch || typeof batch !== "object") return;
          for (const [k, rawV] of Object.entries(batch)) {
            if (!rawV) continue;
            const v = Object.assign({}, rawV);
            if (v.suspended === true && !(Number(v.price) > 0) && Number(v.prev_close) > 0) {
              v.price = Number(v.prev_close);
            }
            const refQ = (refQuotes && refQuotes[k]) || fetched[k] || null;
            const sanity = this.sanitizeQuote(v, refQ, bucket);
            if (!sanity.ok) {
              if (sanity.poisoned) {
                this.recordOutcome(bucket, "quote", src, { ok: false, latencyMs: 50, err: new Error(sanity.reason), meta: { poisoned: true } });
              }
              continue;
            }
            v.fetchedAtMs = v.fetchedAtMs || Date.now();
            if (!firstHitSrc && src) firstHitSrc = src;
            if (fetched[k]) {
              fetched[k] = this.mergeHydratedQuote(fetched[k], v);
            } else {
              fetched[k] = v;
            }
            if (this.isQuotePartial(fetched[k], bucket, k, lane)) partialMap[k] = true;
            else delete partialMap[k];
          }
        };
        if (raceRes && raceRes.value) applyBatch(raceRes.value, raceRes.source);

        // 第二步：仅针对「缺失标的 + 半残字段标的」向剩余候选源做定向补全 (Field-Level Hydration)
        const tried = new Set([...(Array.isArray(raceRes && raceRes.attempted) ? raceRes.attempted : []), ...(raceRes && raceRes.source ? [raceRes.source] : [])]);
        for (const src of order) {
          if (signal && signal.aborted) break;
          if (tried.has(src)) continue;
          const need = bSecids.filter((s) => !fetched[s] || partialMap[s]);
          if (!need.length) break;
          const t0 = nowMs();
          try {
            const batch = await this.schedule(lane, () => fetchBySource(src, need, signal), src);
            tried.add(src);
            const entries = Object.entries(batch || {});
            const ok = entries.some(([, v]) => v && isFinitePos(v.price));
            this.recordOutcome(bucket, "quote", src, { ok, latencyMs: nowMs() - t0, completeness: ok ? 0.9 : 0 });
            applyBatch(batch, src);
          } catch (err) {
            if (err && err.name === "AbortError") throw err;
            tried.add(src);
            this.recordOutcome(bucket, "quote", src, { ok: false, latencyMs: nowMs() - t0, err });
          }
        }
      }));
      return { fetched, firstHitSrc };
    }

    // 10. 智能日K执行器：EWMA动态排位 + 软超时对冲 + QFQ切源连续性守护
    async runSmartKline({ secid, preferredSource, fallbackOrder, fetchers, prevBars, prevSource = "", signal, lane = "P0", forceRefresh = false }) {
      const bucket = this.classifyMarketBucket(secid);
      const order = this.rankSources(bucket, "kline", preferredSource, fallbackOrder);
      const softMs = this.getSoftTimeoutMs(bucket, "kline", order[0]);
      const raceRes = await this.hedgedRace({
        candidates: order,
        softTimeoutMs: softMs,
        signal,
        isComplete: (bars) => Array.isArray(bars) && bars.length >= 20,
        runner: async (src, candSig) => {
          if (candSig && candSig.aborted) return null;
          const fn = fetchers[src];
          if (typeof fn !== "function") throw new Error("missing_fetcher");
          const t0 = nowMs();
          let recorded = false;
          try {
            const bars = await this.schedule(lane, () => fn(candSig || signal), src);
            if (candSig && candSig.aborted) return null;
            const ok = Array.isArray(bars) && bars.length >= 20;
            const isUnadj = ok && (bars.adjusted === false || src === "sina" || src === "stooq");
            this.recordOutcome(bucket, "kline", src, {
              ok,
              latencyMs: nowMs() - t0,
              completeness: ok ? (isUnadj ? 0.35 : 1.0) : 0,
              err: ok ? null : new Error("short_kline"),
              meta: ok ? null : { schemaDrift: true },
            });
            recorded = true;
            if (!ok) throw new Error("short_kline");
            return bars;
          } catch (err) {
            if (candSig && candSig.aborted) return null;
            if (err && err.name === "AbortError") throw err;
            if (!recorded) this.recordOutcome(bucket, "kline", src, { ok: false, latencyMs: nowMs() - t0, err });
            throw err;
          }
        },
      });
      if (raceRes && Array.isArray(raceRes.value) && raceRes.value.length >= 20) {
        const cleaned = this.sanitizeKlineBars(raceRes.value, secid);
        const guarded = this.guardKlineContinuity(cleaned, prevBars, secid, { forceRefresh: Boolean(forceRefresh), newSource: raceRes.source, prevSource: prevSource || (prevBars && prevBars._source) || "" });
        this.recordGuardianPulse(true, `kline:${secid}`);
        return {
          bars: guarded.bars,
          source: raceRes.source,
          hedged: raceRes.hedged,
          qfqAligned: guarded.aligned,
          errors: raceRes.errors || [],
        };
      }
      this.recordGuardianPulse(false, `kline:${secid}`);
      return { bars: null, source: "", hedged: Boolean(raceRes && raceRes.hedged), qfqAligned: false, errors: (raceRes && raceRes.errors) || [] };
    }

    // 11. 冷热分离：基于实时 T0 行情在本地合成/刷新当日尾根日K（消除 6h 冷缓存盘中陈旧问题）
    synthesizeTodayBarFromT0(bars, t0Quote, opts = {}) {
      if (!Array.isArray(bars) || !bars.length || !t0Quote || typeof t0Quote !== "object") return bars;
      const px = Number(t0Quote.price);
      if (!Number.isFinite(px) || px <= 0) return bars;
      const copyMeta = (dst) => {
        if (bars.adjusted !== undefined) dst.adjusted = bars.adjusted;
        if (bars.warnings !== undefined) dst.warnings = Array.isArray(bars.warnings) ? bars.warnings.slice() : bars.warnings;
        if (bars._source !== undefined) dst._source = bars._source;
        return dst;
      };
      const o = (opts && typeof opts === "object") ? opts : {};
      const sid = String(t0Quote.secid || t0Quote.code || o.secid || o.code || "").trim().toUpperCase();
      const region = String(t0Quote.region || t0Quote.market || o.region || o.market || "").trim().toUpperCase();
      const isCrypto = sid.startsWith("CRYPTO.") || region === "CRYPTO";
      const isUS = sid.startsWith("105.") || sid.startsWith("106.") || sid.startsWith("107.") || sid.startsWith("US.") || isUs100Index(sid) || region === "US";
      const isNonCnMarket = isUS || sid.startsWith("100.") || sid.startsWith("EU.") || sid.startsWith("UK.") || sid.startsWith("JP.") || (region !== "" && !["CN", "A", "CN_A", "HK", "CRYPTO"].includes(region));

      // (1) 停牌与休市标志防护
      if (
        t0Quote.suspended === true ||
        t0Quote.is_suspended === true ||
        t0Quote.halted === true ||
        t0Quote.is_trading_day === false ||
        t0Quote.market_closed === true ||
        /停牌|休市|SUSPEND|HALT|CLOSED/i.test(String(t0Quote.status || t0Quote.trade_status || ""))
      ) {
        return bars;
      }
      const isIndex = Boolean(t0Quote.is_index) || /^(1\.000|0\.399|0\.899|1\.930|0\.980|1\.980|124\.|100\.)/.test(sid);
      const hasVolField = t0Quote.volume !== undefined && t0Quote.volume !== null;
      const vol = isFiniteNonNeg(t0Quote.volume) ? Number(t0Quote.volume) : 0;
      const amt = isFiniteNonNeg(t0Quote.amount) ? Number(t0Quote.amount) : 0;
      if (!isCrypto && !isIndex && hasVolField && vol <= 0 && amt <= 0) {
        return bars;
      }

      // (2) 交易日校验（非北京时间市场严禁回退北京时间日期；非加密市场拦截周末休市日）
      let t0Date = String(t0Quote.trade_date || t0Quote.date || "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(t0Date)) {
        if (isNonCnMarket) return bars;
        try {
          const refDt = isCrypto ? new Date() : new Date(Date.now() + 8 * 3600000);
          t0Date = refDt.toISOString().slice(0, 10);
        } catch (_) {
          return bars;
        }
      }
      if (!isCrypto) {
        const dtCheck = new Date(t0Date + "T00:00:00Z");
        if (!Number.isFinite(dtCheck.getTime())) return bars;
        const dow = dtCheck.getUTCDay();
        if (dow === 0 || dow === 6) return bars;
      }

      const last = bars[bars.length - 1];
      const lastDate = String((last && (last.date || last.d)) || "").slice(0, 10);
      const lastClose = Number(last && (last.close ?? last.c));
      const op = isFinitePos(t0Quote.open) ? Number(t0Quote.open) : px;

      // (3) >8% 除权/复权跳空防护（prev_close 与上一日收盘价偏差 >8% 说明尚未完成复权同步）
      if (!isCrypto && t0Date > lastDate && Number.isFinite(lastClose) && lastClose > 0) {
        const t0PrevClose = Number(t0Quote.prev_close ?? t0Quote.pre_close ?? t0Quote.prevClose);
        if (Number.isFinite(t0PrevClose) && t0PrevClose > 0) {
          if (Math.abs(t0PrevClose - lastClose) / lastClose > 0.08) return bars;
        } else if (Math.abs(op - lastClose) / lastClose > 0.08 && Math.abs(px - lastClose) / lastClose > 0.08) {
          return bars;
        }
      }

      // (4) 加密 24h 滚动高低量防护 & volume_unit (lot <-> share) 单位对齐
      const hi = isCrypto ? px : Math.max(isFinitePos(t0Quote.high) ? Number(t0Quote.high) : px, px, op);
      const lo = isCrypto ? px : Math.min(isFinitePos(t0Quote.low) ? Number(t0Quote.low) : px, px, op);
      const barUnit = String((last && last.volume_unit) || "").trim().toLowerCase();
      const t0Unit = String(t0Quote.volume_unit || "").trim().toLowerCase();
      let volAligned = vol;
      const lotMult = isCnConvertibleBond(sid) ? 10 : 100;
      if (t0Unit === "lot" && barUnit === "share") {
        volAligned = vol * lotMult;
      } else if (t0Unit === "share" && barUnit === "lot") {
        volAligned = vol / lotMult;
      }
      const out = copyMeta(bars.slice());
      if (lastDate === t0Date) {
        const hasT0Open = isFinitePos(t0Quote.open);
        const nextOpen = hasT0Open ? op : (isFinitePos(last.open ?? last.o) ? Number(last.open ?? last.o) : px);
        const prevHi = isFinitePos(last.high ?? last.h) ? Number(last.high ?? last.h) : hi;
        const prevLo = isFinitePos(last.low ?? last.l) ? Number(last.low ?? last.l) : lo;
        const prevVol = isFiniteNonNeg(last.volume ?? last.v) ? Number(last.volume ?? last.v) : 0;
        const prevAmt = isFiniteNonNeg(last.amount ?? last.a) ? Number(last.amount ?? last.a) : 0;
        const patched = Object.assign({}, last, {
          open: nextOpen,
          close: px,
          high: isCrypto ? Math.max(prevHi, px) : Math.max(prevHi, hi, px),
          low: isCrypto ? Math.min(prevLo, px) : Math.min(prevLo, lo, px),
          volume: isCrypto ? prevVol : Math.max(prevVol, volAligned),
          amount: isCrypto ? prevAmt : Math.max(prevAmt, amt),
          _synthesizedT0: true,
        });
        if (last.o !== undefined) patched.o = patched.open;
        if (last.c !== undefined) patched.c = patched.close;
        if (last.h !== undefined) patched.h = patched.high;
        if (last.l !== undefined) patched.l = patched.low;
        if (last.v !== undefined) patched.v = patched.volume;
        out[out.length - 1] = patched;
        return out;
      }
      if (t0Date > lastDate) {
        const newOpen = isCrypto && Number.isFinite(lastClose) && lastClose > 0 ? lastClose : op;
        const newHi = isCrypto ? Math.max(newOpen, px) : hi;
        const newLo = isCrypto ? Math.min(newOpen, px) : lo;
        const newVol = isCrypto ? 0 : volAligned;
        const newAmt = isCrypto ? 0 : amt;
        const bar = { date: t0Date, open: newOpen, high: newHi, low: newLo, close: px, volume: newVol, amount: newAmt, _synthesizedT0: true };
        if (barUnit || t0Unit) bar.volume_unit = barUnit || t0Unit;
        if (last && last.c !== undefined) { bar.d = t0Date; bar.o = newOpen; bar.h = newHi; bar.l = newLo; bar.c = px; bar.v = newVol; }
        out.push(bar);
        return out;
      }
      return bars;
    }

    // 12. 多域名池故障自动切换 (host_pools)
    _findHostPool(hostname) {
      const h = String(hostname || "").toLowerCase();
      const pools = (this._manifest && this._manifest.host_pools) || {};
      if (Array.isArray(pools[h]) && pools[h].length > 1) return { key: h, hosts: pools[h] };
      for (const [k, arr] of Object.entries(pools)) {
        if (Array.isArray(arr) && arr.length > 1 && arr.some((x) => String(x).toLowerCase() === h)) {
          return { key: k, hosts: arr };
        }
      }
      return null;
    }

    resolveHostUrl(rawUrl) {
      try {
        const u = new URL(String(rawUrl || ""));
        const pool = this._findHostPool(u.hostname);
        if (!pool) return rawUrl;
        const idx = (this._hostPoolIdx.get(pool.key) || 0) % pool.hosts.length;
        const activeHost = pool.hosts[idx];
        if (activeHost) {
          const actLower = activeHost.toLowerCase();
          let changed = false;
          if (actLower !== u.hostname.toLowerCase()) {
            u.hostname = activeHost;
            changed = true;
          }
          if (actLower === "proxy.finance.qq.com" && u.pathname.startsWith("/appstock/")) {
            u.pathname = "/ifzqgtimg" + u.pathname;
            changed = true;
          } else if (actLower === "web.ifzq.gtimg.cn" && u.pathname.startsWith("/ifzqgtimg/")) {
            u.pathname = u.pathname.slice("/ifzqgtimg".length);
            changed = true;
          }
          if (changed) return u.toString();
        }
      } catch (_) {}
      return rawUrl;
    }

    reportHostFailure(rawUrl, reason = "") {
      try {
        const u = new URL(String(rawUrl || ""));
        const pool = this._findHostPool(u.hostname);
        if (!pool) return null;
        const prevIdx = (this._hostPoolIdx.get(pool.key) || 0) % pool.hosts.length;
        const nextIdx = (prevIdx + 1) % pool.hosts.length;
        this._hostPoolIdx.set(pool.key, nextIdx);
        this._hostFailCounts.set(pool.key, (this._hostFailCounts.get(pool.key) || 0) + 1);
        const nextHost = pool.hosts[nextIdx];
        this._logHeal("HOST_POOL_ROTATED", `${pool.hosts[prevIdx]} -> ${nextHost}${reason ? ` (${reason})` : ""}`);
        return nextHost;
      } catch (_) {
        return null;
      }
    }

    reportHostSuccess(rawUrl) {
      try {
        const u = new URL(String(rawUrl || ""));
        const pool = this._findHostPool(u.hostname);
        if (pool) this._hostFailCounts.set(pool.key, 0);
      } catch (_) {}
    }

    // 13. 智能分时执行器（EWMA 排位 + 软超时对冲 + 故障指纹自愈）
    async runSmartIntraday({ secid, preferredSource, fallbackOrder, fetchers, signal, lane = "P0" }) {
      const bucket = this.classifyMarketBucket(secid);
      const order = this.rankSources(bucket, "intraday", preferredSource, fallbackOrder);
      const softMs = this.getSoftTimeoutMs(bucket, "intraday", order[0]);
      const raceRes = await this.hedgedRace({
        candidates: order,
        softTimeoutMs: softMs,
        signal,
        isComplete: (res) => Boolean(res && Array.isArray(res.points) && res.points.length > 0),
        runner: async (src, candSig) => {
          if (candSig && candSig.aborted) return null;
          const fn = fetchers[src];
          if (typeof fn !== "function") throw new Error("missing_intraday_fetcher");
          const t0 = nowMs();
          let recorded = false;
          try {
            const res = await this.schedule(lane, () => fn(candSig || signal), src);
            if (candSig && candSig.aborted) return null;
            const ok = Boolean(res && Array.isArray(res.points) && res.points.length > 0);
            this.recordOutcome(bucket, "intraday", src, {
              ok,
              latencyMs: nowMs() - t0,
              completeness: ok ? 1.0 : 0,
              err: ok ? null : new Error("empty_intraday"),
            });
            recorded = true;
            if (!ok) throw new Error("empty_intraday");
            return res;
          } catch (err) {
            if (candSig && candSig.aborted) return null;
            if (err && err.name === "AbortError") throw err;
            if (!recorded) this.recordOutcome(bucket, "intraday", src, { ok: false, latencyMs: nowMs() - t0, err });
            throw err;
          }
        },
      });
      if (raceRes && raceRes.value && Array.isArray(raceRes.value.points) && raceRes.value.points.length > 0) {
        return { data: raceRes.value, source: raceRes.source, hedged: raceRes.hedged, errors: raceRes.errors || [] };
      }
      return { data: null, source: "", hedged: Boolean(raceRes && raceRes.hedged), errors: (raceRes && raceRes.errors) || [] };
    }


    parseSinaIntradayPayload(text, isIdx, secid = "") {
      const lb = text ? text.indexOf("[") : -1, rb = text ? text.lastIndexOf("]") : -1;
      if (lb < 0 || rb <= lb) return { points: [], prev_close: null, trade_date: "", source: null, hadNetErr: false };
      const rows = JSON.parse(text.slice(lb, rb + 1));
      if (!Array.isArray(rows) || !rows.length) return { points: [], prev_close: null, trade_date: "", source: null, hadNetErr: false };
      const _sid = String(secid || "").trim();
      const isShIdx = _sid.startsWith("1.000") || _sid.toLowerCase().startsWith("sh000");
      let maxD = "", priorClose = null;
      for (const r of rows) {
        const d = String((r && r.day) || "").slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d > maxD) maxD = d;
      }
      const sPts = [];
      let sumP = 0, validCnt = 0, cumPV = 0, cumV = 0;
      for (const r of rows) {
        const ds = String((r && r.day) || "").trim();
        const d = ds.slice(0, 10);
        const pVal = Number(r && r.close);
        if (!Number.isFinite(pVal) || pVal <= 0) continue;
        if (maxD && d < maxD) { priorClose = pVal; continue; }
        const tm = ds.slice(11, 16);
        if (!/^\d{2}:\d{2}$/.test(tm)) continue;
        const rawV = Number(r && r.volume);
        const lotDiv = isCnConvertibleBond(_sid) ? 10 : 100;
        const mv = (Number.isFinite(rawV) && rawV >= 0) ? Math.round((isShIdx ? rawV : (rawV / lotDiv)) * 100) / 100 : 0;
        validCnt++; sumP += pVal;
        if (mv > 0) { cumPV += pVal * mv; cumV += mv; }
        const avgVal = isIdx ? null : Math.round((cumV > 0 ? (cumPV / cumV) : (sumP / validCnt)) * 1000) / 1000;
        sPts.push({ t: tm, p: pVal, avg: avgVal, v: mv, vol: mv });
      }
      return { points: sPts, prev_close: priorClose, trade_date: maxD, source: sPts.length ? "sina" : null, volume_unit: "lot", hadNetErr: false };
    }

    // 14. 运行时异步热加载 sources_manifest.json（原子校验 + 异常回滚）
    async loadManifestFromUrl(url = "/sources_manifest.json") {
      try {
        const fetchFn = (root && (root.__origFetch || root.fetch)) || (typeof fetch === "function" ? fetch : null);
        if (typeof fetchFn !== "function") return false;
        const resp = await fetchFn(url, { cache: "no-store" });
        if (!resp || !resp.ok) return false;
        const parsed = await resp.json();
        if (this.applyManifest(parsed)) {
          this._manifestLoadedFromFile = true;
          this._logHeal("MANIFEST_LOADED", `v${parsed.manifest_version || DEFAULT_MANIFEST.manifest_version} from ${url}`);
          return true;
        }
      } catch (_) {}
      return false;
    }

    getHealthSnapshot() {
      const sources = {};
      for (const [k, m] of this._stats.entries()) {
        const succRate = m.outcomes.length
          ? Number((m.outcomes.reduce((a, b) => a + b, 0) / m.outcomes.length).toFixed(3))
          : 1.0;
        sources[k] = {
          ewmaMs: Math.round(m.ewmaMs),
          successRate: succRate,
          completeness: Number(m.completeness.toFixed(3)),
          okCount: m.okCount,
          failCount: m.failCount,
          lastTs: m.lastTs,
        };
      }
      const aimd = {};
      const now = nowMs();
      for (const [src, a] of this._aimd.entries()) {
        aimd[src] = {
          limit: a.limit,
          coolingSec: a.cooldownUntil > now ? Math.ceil((a.cooldownUntil - now) / 1000) : 0,
          parserTrippedSec: a.parserTrippedUntil > now ? Math.ceil((a.parserTrippedUntil - now) / 1000) : 0,
          lastFault: a.lastFault,
        };
      }
      return {
        manifestVersion: this._manifest.manifest_version || DEFAULT_MANIFEST.manifest_version,
        manifestLoadedFromFile: Boolean(this._manifestLoadedFromFile),
        activeHostPools: Object.fromEntries(Array.from(this._hostPoolIdx.entries()).map(([k, i]) => {
          const arr = (this._manifest.host_pools && this._manifest.host_pools[k]) || [];
          return [k, arr[i % Math.max(1, arr.length)] || k];
        })),
        networkGen: this._networkGen,
        interfaceType: this._lastNetInterface,
        faultCounts: Object.assign({}, this._faultCounts),
        scheduler: this._scheduler.getStats(),
        aimd,
        sources,
        recentHeals: this._healEvents.slice(-20),
        guardian: this.getGuardianStatus(),
      };
    }
  }

  const singleton = new QuoteHubEngine(DEFAULT_MANIFEST);

  // 挂接 Swift NWPathMonitor 网络切换自愈钩子
  if (root && typeof root === "object") {
    root.__hzOnNetworkPathChanged = function (info) {
      try {
        return singleton.onNetworkPathChanged(info || {});
      } catch (_) {
        return null;
      }
    };
  }

  return {
    VERSION: DEFAULT_MANIFEST.manifest_version,
    QuoteHubEngine,
    PriorityLaneScheduler,
    DEFAULT_MANIFEST,
    hub: singleton,
  };
});


/* ==================== v23.0.0: Universal A-Share OTC Mutual Fund Kit (1:1 Windows Parity) ==================== */
(function (root) {
  "use strict";
  const klineCache = new Map();
  const quoteCache = new Map();
  const nameCache = new Map();
  const OTC_KLINE_CACHE_MAX = 256;
  const OTC_META_CACHE_MAX = 512;
  function lruSet(map, key, val, max) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > max) {
      const oldestKey = map.keys().next().value;
      map.delete(oldestKey);
    }
  }

  function isOtcFundSecid(secid) {
    return /^(?:OF[._-]?\d{6}|\d{6}\.OF)$/i.test(String(secid || "").trim());
  }
  function normOtcFundSecid(secid) {
    const s = String(secid || "").trim().toUpperCase();
    const m = s.match(/^(?:OF[._-]?(\d{6})|(\d{6})\.OF)$/);
    return m ? ("of." + (m[1] || m[2])) : String(secid || "").trim();
  }
  function isQdiiName(name) {
    const n = String(name || "").toUpperCase();
    return ["QDII", "纳斯达克", "纳指", "标普", "道琼斯", "美国", "恒生", "港股", "海外", "全球", "亚太", "日经", "德国", "印度", "越南", "中概"].some((k) => n.includes(k));
  }
  function bjNowDateObj() {
    const now = new Date();
    const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
    return new Date(utcMs + 8 * 3600000);
  }
  function fmtDateYmd(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }
  function isCnTradingHoliday(d) {
    const wd = d.getDay();
    if (wd === 0 || wd === 6) return true;
    const ymd = fmtDateYmd(d);
    const cal = (typeof globalThis !== "undefined" && globalThis.HaoziMarketCalendar)
      || (typeof window !== "undefined" && window.HaoziMarketCalendar)
      || null;
    const hols = cal && cal.CN_HOLIDAYS;
    if (hols && typeof hols.has === "function") {
      if (hols.has(ymd)) return true;
      const yrPfx = `${d.getFullYear()}-`;
      let covered = false;
      for (const h of hols) {
        if (String(h).startsWith(yrPfx)) { covered = true; break; }
      }
      if (covered) return false;
    }
    const mm = d.getMonth() + 1;
    const dd = d.getDate();
    return (mm === 1 && dd === 1) || (mm === 5 && dd === 1) || (mm === 10 && dd >= 1 && dd <= 3);
  }
  function addTradingDays(baseDate, n) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
    let rem = Math.max(0, Math.floor(Number(n) || 0));
    let steps = 0;
    const maxSteps = Math.max(60, rem * 10);
    while (rem > 0 && steps < maxSteps) {
      d.setDate(d.getDate() + 1);
      steps++;
      if (!isCnTradingHoliday(d)) rem--;
    }
    return d;
  }
  function addCalendarDays(baseDate, n) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
    d.setDate(d.getDate() + (Number(n) || 0));
    return d;
  }
  function fmtMdWk(d) {
    const wks = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}(${wks[d.getDay()]})`;
  }
  async function fetchTextViaBridge(url, referer, timeoutMs) {
    const headers = { Referer: referer || "https://fund.eastmoney.com/" };
    if (typeof window !== "undefined" && window.HaoziNative && typeof window.HaoziNative.httpFetch === "function") {
      const r = await window.HaoziNative.httpFetch(url, { method: "GET", headers, timeoutMs: timeoutMs || 8500 });
      return typeof r === "string" ? r : String((r && (r.text || r.body || r.data)) || "");
    }
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const tid = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, timeoutMs || 8500) : null;
    try {
      const resp = await fetch(url, { headers, signal: ctrl ? ctrl.signal : undefined });
      return await resp.text();
    } finally {
      if (tid) clearTimeout(tid);
    }
  }
  const dirCache = { ts: 0, rows: null, inflight: null };
  const sparkCache = new Map();
  const DIR_LS_KEY = "hz_otc_fund_dir_v1";
  async function loadOtcFundDirectory(force) {
    const now = Date.now();
    if (!force && Array.isArray(dirCache.rows) && dirCache.rows.length > 500 && (now - dirCache.ts) < 86400000) {
      return dirCache.rows;
    }
    if (!force && !dirCache.rows) {
      try {
        const rawLs = typeof localStorage !== "undefined" ? localStorage.getItem(DIR_LS_KEY) : null;
        if (rawLs) {
          const parsed = JSON.parse(rawLs);
          if (parsed && Array.isArray(parsed.rows) && parsed.rows.length > 500 && (now - Number(parsed.ts || 0)) < 86400000) {
            dirCache.rows = parsed.rows;
            dirCache.ts = Number(parsed.ts || now);
            return dirCache.rows;
          }
        }
      } catch (_) {}
    }
    if (dirCache.inflight) return dirCache.inflight;
    dirCache.inflight = (async () => {
      const rows = [];
      try {
        const txt = await fetchTextViaBridge("https://fund.eastmoney.com/js/fundcode_search.js", "https://fund.eastmoney.com/", 10000);
        const m = String(txt || "").match(/var\s+r\s*=\s*(\[[\s\S]*\])\s*;?/);
        if (m) {
          const raw = JSON.parse(m[1]);
          for (const item of (raw || [])) {
            if (!Array.isArray(item) || item.length < 4) continue;
            const code = String(item[0] || "").trim();
            const pyS = String(item[1] || "").trim().toUpperCase();
            const name = String(item[2] || "").trim();
            const ftype = String(item[3] || "").trim();
            const pyF = item.length >= 5 ? String(item[4] || "").trim().toUpperCase() : "";
            if (!/^\d{6}$/.test(code) || !name) continue;
            if (/货币|理财/.test(ftype) || /货币|现金宝|余额宝/.test(name)) continue;
            rows.push([code, pyS, name, ftype, pyF]);
          }
        }
      } catch (_) {}
      if (rows.length > 500) {
        dirCache.rows = rows;
        dirCache.ts = Date.now();
        try {
          if (typeof localStorage !== "undefined") {
            localStorage.setItem(DIR_LS_KEY, JSON.stringify({ ts: dirCache.ts, rows }));
          }
        } catch (_) {}
      }
      dirCache.inflight = null;
      return dirCache.rows || rows;
    })();
    return dirCache.inflight;
  }
  async function searchOtcFunds(query, limit) {
    const q = String(query || "").trim();
    if (!q) return [];
    const qClean = q.replace(/^(?:of[._-]?)|(?:\.of)$/i, "").trim();
    if (!qClean) return [];
    const lim = limit || 10;
    const qUp = qClean.toUpperCase();
    const out = [];
    const seen = new Set();
    try {
      const dirRows = await loadOtcFundDirectory(false);
      if (Array.isArray(dirRows) && dirRows.length) {
        const scored = [];
        for (const row of dirRows) {
          const [code, pyS, name, ftype, pyF] = row;
          const nu = name.toUpperCase();
          let sc = 0;
          if (qUp === code || qUp === nu) sc = 100;
          else if (code.startsWith(qUp)) sc = 95;
          else if (nu.startsWith(qUp)) sc = 90;
          else if (pyS === qUp) sc = 88;
          else if (qUp.length >= 2 && pyS.startsWith(qUp)) sc = 82;
          else if (nu.includes(qUp)) sc = 78;
          else if (qUp.length >= 3 && pyF && pyF.startsWith(qUp)) sc = 72;
          else if (qUp.length >= 3 && pyS.includes(qUp)) sc = 66;
          if (sc > 0) scored.push({ sc, code, pyS, name, ftype });
        }
        scored.sort((a, b) => (b.sc - a.sc) || (a.name.length - b.name.length) || a.code.localeCompare(b.code));
        for (const it of scored.slice(0, lim)) {
          const sid = "of." + it.code;
          if (seen.has(sid)) continue;
          seen.add(sid);
          lruSet(nameCache, it.code, it.name, OTC_META_CACHE_MAX);
          out.push({
            secid: sid, code: it.code, raw_code: it.code, name: it.name, clean_name: it.name, pinyin: it.pyS,
            asset_type: "otc_fund", type_label: "场外基金", market_label: "A股基金",
            market_bucket: "A股基金", fund_type: it.ftype || "公募基金", source: "eastmoney_fund_dir",
          });
        }
      }
    } catch (_) {}
    if (out.length < Math.min(4, lim)) {
      try {
        const url = "https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx?m=1&key=" + encodeURIComponent(qClean);
        const txt = await fetchTextViaBridge(url, "https://fund.eastmoney.com/", 4500);
        const data = JSON.parse(txt);
        const rows = (data && Array.isArray(data.Datas)) ? data.Datas : [];
        for (const r of rows) {
          if (!r || Number(r.CATEGORY) !== 700) continue;
          const code = String(r.CODE || "").trim();
          const name = String(r.NAME || "").trim();
          if (!/^\d{6}$/.test(code) || !name) continue;
          const ftype = String((r.FundBaseInfo && r.FundBaseInfo.FTYPE) || "");
          if (/货币|理财/.test(ftype) || /货币|现金宝|余额宝/.test(name)) continue;
          const sid = "of." + code;
          if (seen.has(sid)) continue;
          seen.add(sid);
          lruSet(nameCache, code, name, OTC_META_CACHE_MAX);
          out.push({
            secid: sid, code, raw_code: code, name, clean_name: name, pinyin: "",
            asset_type: "otc_fund", type_label: "场外基金", market_label: "A股基金",
            market_bucket: "A股基金", fund_type: ftype || "公募基金", source: "eastmoney_fund",
          });
          if (out.length >= lim) break;
        }
      } catch (_) {}
    }
    if (!out.length && /^\d{6}$/.test(qClean)) {
      const sid = "of." + qClean;
      out.push({
        secid: sid, code: qClean, raw_code: qClean, name: "场外基金 " + qClean, clean_name: "场外基金 " + qClean, pinyin: "",
        asset_type: "otc_fund", type_label: "场外基金", market_label: "A股基金",
        market_bucket: "A股基金", fund_type: "公募基金", source: "eastmoney_fund_direct",
      });
    }
    return out.slice(0, lim);
  }
  async function buildOtcSpark(secid, forceRefresh) {
    const ns = normOtcFundSecid(secid);
    const now = Date.now();
    const hit = sparkCache.get(ns);
    if (!forceRefresh && hit && (now - hit.ts) < 1800000) return hit.obj;
    const res = await fetchOtcFundKline(ns, !!forceRefresh);
    const bars = (res && Array.isArray(res.bars)) ? res.bars : [];
    if (bars.length < 2) return null;
    const tail = bars.slice(-30);
    const p = [];
    const points = [];
    for (const b of tail) {
      const c = Number(b && b.close);
      const d = String((b && b.date) || "");
      if (Number.isFinite(c) && c > 0) {
        const cv = Math.round(c * 10000) / 10000;
        p.push(cv);
        points.push({ t: d.length >= 10 ? d.slice(5) : d, p: cv });
      }
    }
    if (p.length < 2) return null;
    const lastD = String((tail[tail.length - 1] && tail[tail.length - 1].date) || "");
    const obj = {
      p, points, pc: p[0], prev_close: p[0], min: Math.min(...p), max: Math.max(...p),
      open: p[0], last: p[p.length - 1], d: lastD, trade_date: lastD,
      status: "prev_day", mode: "nav_30d", label: "近30日复权净值", region: "CN",
      is_open: false, market_open: false, is_prev_day: true, is_otc_fund: true, stale: false,
      progress: 1, total_slots: p.length, source: "eastmoney_fund_nav",
    };
    lruSet(sparkCache, ns, { ts: now, obj }, OTC_META_CACHE_MAX);
    return obj;
  }
  function parsePingzhongdata(jsText, code) {
    let name = "";
    const mNm = jsText.match(/var\s+fS_name\s*=\s*"([^"]+)"/);
    if (mNm) name = mNm[1].trim();
    const acPts = [];
    const mAc = jsText.match(/var\s+Data_ACWorthTrend\s*=\s*(\[[\s\S]*?\]);/);
    if (mAc) {
      try {
        const rawAc = JSON.parse(mAc[1]);
        for (const pt of (rawAc || [])) {
          if (Array.isArray(pt) && pt.length >= 2 && pt[0] != null && pt[1] != null) {
            const v = Number(pt[1]);
            if (Number.isFinite(v) && v > 0) {
              const d = new Date(Number(pt[0]) + 8 * 3600000);
              const ds = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
              acPts.push([ds, v]);
            }
          }
        }
      } catch (_) {}
    }
    const unitMap = new Map();
    const mNw = jsText.match(/var\s+Data_netWorthTrend\s*=\s*(\[[\s\S]*?\]);/);
    if (mNw) {
      try {
        const rawNw = JSON.parse(mNw[1]);
        for (const pt of (rawNw || [])) {
          if (pt && pt.x != null && pt.y != null) {
            const d = new Date(Number(pt.x) + 8 * 3600000);
            const ds = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
            unitMap.set(ds, [Number(pt.y), pt.equityReturn != null ? Number(pt.equityReturn) : null]);
          }
        }
      } catch (_) {}
    }
    if (!acPts.length && unitMap.size) {
      for (const [ds, pair] of unitMap.entries()) {
        if (pair[0] > 0) acPts.push([ds, pair[0]]);
      }
    }
    const dedup = new Map();
    for (const [ds, v] of acPts) dedup.set(ds, v);
    const ordered = Array.from(dedup.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const bars = [];
    let prevC = null;
    for (const [ds, acV] of ordered) {
      const c = Math.round(acV * 10000) / 10000;
      const o = prevC != null ? prevC : c;
      const uPair = unitMap.get(ds);
      const uNav = (uPair && uPair[0] > 0) ? Math.round(uPair[0] * 10000) / 10000 : c;
      let eqRet = (uPair && Number.isFinite(uPair[1])) ? Math.round(uPair[1] * 100) / 100 : null;
      if (eqRet == null && prevC && prevC > 0) eqRet = Math.round(((c / prevC) - 1) * 10000) / 100;
      bars.push({ date: ds, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: 0, amount: 0, unit_nav: uNav, change_pct: eqRet });
      prevC = c;
    }
    return { name: name || `场外基金 ${code}`, bars };
  }
  async function fetchOtcFundKline(secid, forceRefresh) {
    const ns = normOtcFundSecid(secid);
    const code = ns.split(".")[1] || ns;
    const bjToday = fmtDateYmd(bjNowDateObj());
    const hit = klineCache.get(ns);
    if (!forceRefresh && hit && hit.bjToday === bjToday && (Date.now() - hit.ts) < 14400000) {
      return Object.assign({}, hit.payload, { bars: hit.payload.bars.map((b) => Object.assign({}, b)) });
    }
    let name = "";
    let bars = [];
    try {
      const jsTxt = await fetchTextViaBridge(`https://fund.eastmoney.com/pingzhongdata/${code}.js`, "https://fund.eastmoney.com/", 9000);
      const parsed = parsePingzhongdata(jsTxt, code);
      name = parsed.name;
      bars = parsed.bars;
    } catch (_) {}
    if (bars.length < 10) {
      try {
        const txt = await fetchTextViaBridge(`https://api.fund.eastmoney.com/f10/lsjz?fundCode=${code}&pageIndex=1&pageSize=400`, "https://fundf10.eastmoney.com/", 8000);
        const data = JSON.parse(txt);
        const rows = (data && data.Data && Array.isArray(data.Data.LSJZList)) ? data.Data.LSJZList : [];
        const pts = [];
        for (const r of rows) {
          const ds = String(r.FSRQ || "").slice(0, 10);
          const acV = Number(r.LJJZ || r.DWJZ);
          const dwV = Number(r.DWJZ || acV);
          const chgV = r.JZZZL !== "" && r.JZZZL != null && r.JZZZL !== "--" ? Number(r.JZZZL) : null;
          if (ds && Number.isFinite(acV) && acV > 0) pts.push([ds, acV, dwV, Number.isFinite(chgV) ? chgV : null]);
        }
        pts.sort((a, b) => (a[0] < b[0] ? -1 : 1));
        let prevC = null;
        bars = pts.map(([ds, acV, dwV, chgV]) => {
          const c = Math.round(acV * 10000) / 10000;
          const o = prevC != null ? prevC : c;
          const ret = chgV != null ? chgV : (prevC && prevC > 0 ? Math.round(((c / prevC) - 1) * 10000) / 100 : 0);
          prevC = c;
          return { date: ds, open: o, high: Math.max(o, c), low: Math.min(o, c), close: c, volume: 0, amount: 0, unit_nav: Math.round(dwV * 10000) / 10000, change_pct: ret };
        });
      } catch (_) {}
    }
    if (!name) name = nameCache.get(code) || `场外基金 ${code}`;
    else lruSet(nameCache, code, name, OTC_META_CACHE_MAX);
    const lastB = bars[bars.length - 1] || {};
    const prevB = bars.length >= 2 ? bars[bars.length - 2] : lastB;
    const acNav = Number(lastB.close || 0);
    const prevAc = Number(prevB.close || acNav || 0);
    const chgPct = lastB.change_pct != null ? Number(lastB.change_pct) : (prevAc > 0 ? Math.round(((acNav / prevAc) - 1) * 10000) / 100 : 0);
    const rawUnitNav = Number(lastB.unit_nav || acNav || 0);
    const qObj = {
      secid: ns, code, name, asset_type: "otc_fund", type_label: "场外基金", market_label: "A股基金",
      currency: "CNY", price: acNav > 0 ? Math.round(acNav * 10000) / 10000 : null,
      unit_nav: rawUnitNav > 0 ? Math.round(rawUnitNav * 10000) / 10000 : null,
      ac_nav: acNav > 0 ? Math.round(acNav * 10000) / 10000 : null,
      prev_close: prevAc > 0 ? Math.round(prevAc * 10000) / 10000 : null,
      change: acNav > 0 && prevAc > 0 ? Math.round((acNav - prevAc) * 10000) / 10000 : 0,
      change_pct: chgPct, date: String(lastB.date || ""), nav_date: String(lastB.date || ""),
      is_otc_fund: true, is_qdii: isQdiiName(name), source: "eastmoney_fund",
    };
    const payload = {
      secid: ns, code, name, asset_type: "otc_fund", type_label: "场外基金", market_label: "A股基金",
      currency: "CNY", is_otc_fund: true, is_qdii: qObj.is_qdii, nav_date: qObj.nav_date,
      unit_nav: qObj.unit_nav, bars, source: "eastmoney_fund", quote: qObj,
    };
    if (bars.length) lruSet(klineCache, ns, { ts: Date.now(), bjToday, payload }, OTC_KLINE_CACHE_MAX);
    if (qObj.price != null) lruSet(quoteCache, ns, { ts: Date.now(), quote: qObj }, OTC_META_CACHE_MAX);
    return payload;
  }
  async function fetchOtcFundQuotes(secids, forceRefresh) {
    const out = {};
    for (const raw of (secids || [])) {
      const ns = normOtcFundSecid(raw);
      const hit = quoteCache.get(ns);
      if (!forceRefresh && hit && (Date.now() - hit.ts) < 1800000) {
        out[ns] = Object.assign({}, hit.quote);
        continue;
      }
      try {
        const kl = await fetchOtcFundKline(ns, forceRefresh);
        if (kl && kl.quote && kl.quote.price != null) out[ns] = Object.assign({}, kl.quote);
      } catch (_) {}
    }
    return out;
  }
  function buildOtcFundRules(secid, name, bars, latestAction, navDate) {
    const nowBj = bjNowDateObj();
    const todayD = new Date(nowBj.getFullYear(), nowBj.getMonth(), nowBj.getDate());
    const wd = nowBj.getDay();
    const before15 = wd !== 0 && wd !== 6 && nowBj.getHours() < 15;
    let pricingD, cutoffText;
    if (before15) {
      pricingD = todayD;
      const rem = Math.max(0, 15 * 60 - (nowBj.getHours() * 60 + nowBj.getMinutes()));
      cutoffText = `距今日 15:00 截单还有 ${Math.floor(rem / 60)}小时${rem % 60}分 · 此刻下单按今日收盘净值计价`;
    } else {
      pricingD = addTradingDays(todayD, 1);
      cutoffText = "已过 15:00 或休市 · 此刻下单顺延至下一交易日收盘净值计价";
    }
    const qdii = isQdiiName(name);
    const confirmT = qdii ? 2 : 1;
    const cashMinT = qdii ? 5 : 2;
    const cashMaxT = qdii ? 7 : 3;
    const buyConfirmD = addTradingDays(pricingD, confirmT);
    const hold7dD = addCalendarDays(buyConfirmD, 7);
    const sellConfirmD = addTradingDays(pricingD, confirmT);
    const cashMinD = addTradingDays(pricingD, cashMinT);
    const cashMaxD = addTradingDays(pricingD, cashMaxT);
    const natMin = Math.max(1, Math.round((cashMinD - todayD) / 86400000));
    const natMax = Math.max(natMin, Math.round((cashMaxD - todayD) / 86400000));
    const act = String(latestAction || "WAIT").toUpperCase();
    const execTip = act === "BUY"
      ? `最新净值(${navDate || "最近交易日"})触发买点 · 建议于 ${fmtMdWk(pricingD)} 14:30~14:50 提交申购`
      : (act === "SELL"
        ? `最新净值(${navDate || "最近交易日"})触发止盈/止损 · 建议于 ${fmtMdWk(pricingD)} 14:30~14:50 提交赎回（如满7天）`
        : (act === "HOLD"
          ? "当前处于持仓趋势中 · 每日晚间核对复权净值与动态止损线即可，无需盘中盯盘"
          : "当前观望等待趋势走强 · 场外基金不追高，等均线多头与动量确认后再在尾盘申购"));
    return {
      is_otc_fund: true, is_qdii: qdii, fund_category: qdii ? "QDII场外基金" : "A股场外基金",
      nav_date: navDate || "", before_cutoff: before15, cutoff_text: cutoffText,
      pricing_date: fmtDateYmd(pricingD), pricing_label: fmtMdWk(pricingD),
      buy_confirm_date: fmtDateYmd(buyConfirmD), buy_confirm_label: fmtMdWk(buyConfirmD),
      hold_7d_free_date: fmtDateYmd(hold7dD), hold_7d_free_label: fmtMdWk(hold7dD),
      sell_confirm_date: fmtDateYmd(sellConfirmD), sell_confirm_label: fmtMdWk(sellConfirmD),
      cash_arrival_min_date: fmtDateYmd(cashMinD), cash_arrival_max_date: fmtDateYmd(cashMaxD),
      cash_arrival_label: `${fmtMdWk(cashMinD)} ~ ${fmtMdWk(cashMaxD)}`,
      cash_natural_days_min: natMin, cash_natural_days_max: natMax,
      cash_days_text: `T+${cashMinT}~T+${cashMaxT}交易日（约 ${natMin}~${natMax} 个自然日到手）`,
      confirm_t: confirmT, cash_cooldown_days: cashMinT, execution_tip: execTip,
      strategy_notes: [
        "严格 T+1 未知价执行：当日晚间净值出信号，回测按次一交易日收盘复权净值成交，零未来函数",
        "7 天持仓保护：买入后 7 个自然日内抑制常规震荡卖出，仅极端暴跌(-8%)触发硬风控",
        `在途资金冷却：赎回后锁定 ${cashMinT} 个交易日资金在途空窗，贴近真实到账节奏`,
      ],
    };
  }
  function applyOtcFundOverlay(res, secid) {
    if (!res || typeof res !== "object") return res;
    const sid = normOtcFundSecid(secid || (res.meta && res.meta.secid) || "");
    if (!sid) return res;
    res.meta = Object.assign({}, res.meta, { secid: sid, asset_type: "otc_fund", type_label: "场外基金", market_label: "A股基金", decimals: 4, is_otc_fund: true });
    const name = String(res.meta.name || sid);
    const bars = Array.isArray(res.bars) ? res.bars : (res.chart && Array.isArray(res.chart.bars) ? res.chart.bars : []);
    if (bars.length < 25) {
      res.is_otc_fund = true;
      res.in_position = false; res.stop_is_active = false; res.position = null; res.open_position = null;
      if (res.latest && typeof res.latest === "object") { res.latest.in_position = false; res.latest.position = null; }
      res.otc_fund_rules = buildOtcFundRules(sid, name, bars, "WAIT", bars.length ? String(bars[bars.length - 1].date || "").slice(0, 10) : "");
      return res;
    }
    const n = bars.length;
    const closes = bars.map((b) => Number(b.close || 0));
    const dates = bars.map((b) => String(b.date || "").slice(0, 10));
    const cashCooldown = isQdiiName(name) ? 5 : 2;
    const sma = (idx, w) => {
      const s = Math.max(0, idx - w + 1);
      let acc = 0;
      for (let k = s; k <= idx; k++) acc += closes[k];
      return acc / Math.max(1, idx - s + 1);
    };
    const c2cVol = (idx, w) => {
      const s = Math.max(1, idx - w + 1);
      let acc = 0, cnt = 0;
      for (let k = s; k <= idx; k++) if (closes[k - 1] > 0) { acc += Math.abs(closes[k] / closes[k - 1] - 1); cnt++; }
      return cnt ? Math.max(0.008, Math.min(0.055, (acc / cnt) * 1.28)) : 0.015;
    };
    const er = (idx, w) => {
      if (idx < w) return 0;
      let path = 0;
      for (let k = idx - w + 1; k <= idx; k++) path += Math.abs(closes[k] - closes[k - 1]);
      return path > 1e-9 ? Math.abs(closes[idx] - closes[idx - w]) / path : 0;
    };
    const calDays = (d1, d2) => {
      const t1 = Date.parse(d1), t2 = Date.parse(d2);
      return (Number.isFinite(t1) && Number.isFinite(t2)) ? Math.round((t2 - t1) / 86400000) : 7;
    };

    const bhRet = closes[0] > 0 ? Math.round((closes[n - 1] / closes[0] - 1) * 10000) / 100 : 0;
    let bhPeak = closes[0] > 0 ? closes[0] : 1, bhMdd = 0;
    for (let k = 0; k < n; k++) {
      if (closes[k] > bhPeak) bhPeak = closes[k];
      if (bhPeak > 0) { const ddv = (closes[k] / bhPeak - 1) * 100; if (ddv < bhMdd) bhMdd = ddv; }
    }
    bhMdd = Math.round(bhMdd * 100) / 100;

    const PROFILES = {
      s1_vol_tgt: { label: "双核驭波", volMult: 2.8, stopMin: 0.055, stopMax: 0.135, ma20Buf: 0.965, erMin: 0.22, biasMax: 0.075, cMa20: 1.000, ma10Ma20: 0.992, cMa60: 0.985, exitMa20: 0.982, exitNeedMa10: true, exitMa60: null },
      d14a:       { label: "磐石稳趋", volMult: 2.2, stopMin: 0.045, stopMax: 0.100, ma20Buf: 0.978, erMin: 0.28, biasMax: 0.060, cMa20: 1.005, ma10Ma20: 1.000, cMa60: 1.000, exitMa20: 0.992, exitNeedMa10: false, exitMa60: null },
      v3_b:       { label: "长风捕龙", volMult: 3.6, stopMin: 0.080, stopMax: 0.180, ma20Buf: 0.940, erMin: 0.16, biasMax: 0.110, cMa20: 1.000, ma10Ma20: 0.980, cMa60: 0.970, exitMa20: null, exitNeedMa10: false, exitMa60: 0.975 },
    };

    const runProfile = (mk) => {
      const cfg = PROFILES[mk];
      let pos = false, entryIdx = -1, entryPx = 0, entryDt = "", peakPx = 0, cooldownUntil = -1;
      let pendingBuy = false, pendingSell = false, pendingReason = "";
      let equity = 1, peakEq = 1, maxDd = 0;
      const trades = [], eqCurve = [], stopSeries = new Array(n).fill(null);
      let lastAct = "WAIT", lastStop = null, lastLockRem = 0;
      for (let i = 0; i < n; i++) {
        const c = closes[i], d = dates[i];
        if (pendingBuy && !pos && i >= cooldownUntil && c > 0) {
          pos = true; entryIdx = i; entryPx = c; entryDt = d; peakPx = c; pendingBuy = false;
        } else if (pendingSell && pos && c > 0) {
          const ret = entryPx > 0 ? Math.round((c / entryPx - 1) * 10000) / 100 : 0;
          equity *= (entryPx > 0 ? c / entryPx : 1);
          const _rTxt = pendingReason || "T+1趋势止盈/止损";
          trades.push({ entry_date: entryDt, exit_date: d, entry_price: Math.round(entryPx * 10000) / 10000, exit_price: Math.round(c * 10000) / 10000, return_pct: ret, pnl_pct: ret, net_return_pct: ret, hold_days: calDays(entryDt, d), reason: _rTxt, exit_reason: _rTxt, is_open: false, forced: false, entry_plot_index: entryIdx, exit_plot_index: i });
          pos = false; entryIdx = -1; entryPx = 0; peakPx = 0; cooldownUntil = i + cashCooldown; pendingSell = false; pendingReason = "";
        }
        const curEq = equity * (pos && entryPx > 0 ? c / entryPx : 1);
        if (curEq > peakEq) peakEq = curEq;
        const dd = peakEq > 0 ? (curEq / peakEq - 1) * 100 : 0;
        if (dd < maxDd) maxDd = dd;
        const benchNav = (closes.length && closes[0] > 0) ? Math.round((c / closes[0]) * 10000) / 10000 : 1;
        eqCurve.push({ date: d, strategy: Math.round(curEq * 10000) / 10000, benchmark: benchNav, equity: Math.round(curEq * 10000000) / 100, value: Math.round(curEq * 10000) / 10000 });
        const ma10 = sma(i, 10), ma20 = sma(i, 20), ma60 = sma(i, 60), vol20 = c2cVol(i, 20), er20 = er(i, 20);
        const stopBuf = Math.max(cfg.stopMin, Math.min(cfg.stopMax, cfg.volMult * vol20));
        if (pos) {
          if (c > peakPx) peakPx = c;
          const curStop = Math.round(Math.max(peakPx * (1 - stopBuf), ma20 * cfg.ma20Buf) * 10000) / 10000;
          stopSeries[i] = curStop;
          const heldCal = calDays(entryDt, d);
          const ddEntry = entryPx > 0 ? (c / entryPx - 1) : 0;
          if (heldCal < 7) {
            if (ddEntry <= -0.08) { pendingSell = true; pendingReason = "极端风控止损(<-8%)"; lastAct = "SELL"; }
            else { lastAct = "HOLD"; lastLockRem = Math.max(0, 7 - heldCal); }
          } else {
            lastLockRem = 0;
            if (c < curStop) { pendingSell = true; pendingReason = "跌破动态止损线(T+1赎回)"; lastAct = "SELL"; }
            else if (cfg.exitMa20 !== null && c < ma20 * cfg.exitMa20 && (!cfg.exitNeedMa10 || ma10 < ma20)) { pendingSell = true; pendingReason = "跌破20日均线转弱(T+1赎回)"; lastAct = "SELL"; }
            else if (cfg.exitMa60 !== null && c < ma60 * cfg.exitMa60) { pendingSell = true; pendingReason = "跌破60日趋势线(T+1赎回)"; lastAct = "SELL"; }
            else { lastAct = "HOLD"; }
          }
          lastStop = curStop;
        } else {
          lastStop = c > 0 ? Math.round(c * (1 - stopBuf) * 10000) / 10000 : null;
          const bias20 = ma20 > 0 ? (c / ma20 - 1) : 0;
          if (i >= 20 && i >= cooldownUntil && c > ma20 * cfg.cMa20 && ma10 >= ma20 * cfg.ma10Ma20 && c >= ma60 * cfg.cMa60 && er20 >= cfg.erMin && bias20 <= cfg.biasMax) {
            pendingBuy = true; lastAct = "BUY";
          } else { lastAct = "WAIT"; }
        }
      }
      if (pos && entryPx > 0 && closes[n - 1] > 0) {
        const openRet = Math.round((closes[n - 1] / entryPx - 1) * 10000) / 100;
        trades.push({ entry_date: entryDt, exit_date: dates[n - 1], entry_price: Math.round(entryPx * 10000) / 10000, exit_price: Math.round(closes[n - 1] * 10000) / 10000, return_pct: openRet, pnl_pct: openRet, net_return_pct: openRet, hold_days: calDays(entryDt, dates[n - 1]), reason: "当前持仓中", exit_reason: "当前持仓中", is_open: true, forced: true, entry_plot_index: entryIdx, exit_plot_index: n - 1 });
      }
      const closed = trades.filter((t) => !t.is_open);
      const wins = closed.filter((t) => (t.return_pct || 0) > 0);
      const losses = closed.filter((t) => (t.return_pct || 0) <= 0);
      const totRet = eqCurve.length ? Math.round((eqCurve[eqCurve.length - 1].value - 1) * 10000) / 100 : 0;
      const winRate = closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : 0;
      const sumW = wins.reduce((a, t) => a + t.return_pct, 0);
      const sumL = Math.abs(losses.reduce((a, t) => a + t.return_pct, 0));
      const mddAbs = Math.round(Math.abs(maxDd) * 100) / 100;
      const calmar = mddAbs > 0.1 ? Math.round((totRet / mddAbs) * 100) / 100 : 0;
      const metricsD = {
        mode: mk, mode_label: cfg.label,
        total_return_pct: totRet, buy_hold_return_pct: bhRet, benchmark_return_pct: bhRet, benchmark_max_drawdown_pct: bhMdd,
        excess_return_pct: Math.round((totRet - bhRet) * 100) / 100,
        max_drawdown_pct: -mddAbs, win_rate_pct: winRate, trade_count: closed.length, trades: closed.length,
        profit_factor: sumL > 0.01 ? Math.round((sumW / sumL) * 100) / 100 : (sumW > 0 ? 2.5 : 0),
        calmar_ratio: calmar, calmar,
      };
      const actPos = (pos && entryPx > 0) ? { entry_date: entryDt, entry_price: Math.round(entryPx * 10000) / 10000, stop_price: lastStop, unrealized_net_pct: Math.round((closes[n - 1] / entryPx - 1) * 10000) / 100 } : null;
      return { mode: mk, label: cfg.label, trades, equity_curve: eqCurve, stop_line: stopSeries, metrics: metricsD, action: lastAct, stop_ref: lastStop, lock_rem: lastLockRem, in_position: Boolean(pos), position: actPos, score: Math.round((totRet - 0.35 * mddAbs) * 10000) / 10000 };
    };

    const keys = ["s1_vol_tgt", "d14a", "v3_b"];
    const runs = { s1_vol_tgt: runProfile("s1_vol_tgt"), d14a: runProfile("d14a"), v3_b: runProfile("v3_b") };
    let bestMode = "s1_vol_tgt";
    for (const mk of keys) {
      if (runs[mk].score > runs[bestMode].score || (runs[mk].score === runs[bestMode].score && runs[mk].metrics.total_return_pct > runs[bestMode].metrics.total_return_pct)) bestMode = mk;
    }
    const reqM = String(res.requested_mode || "").trim().toLowerCase();
    let effRaw = String(res.effective_mode || res.mode || "s1_vol_tgt").trim().toLowerCase();
    if (effRaw === "dk_swing" || effRaw === "v3_a" || effRaw === "s1_pure") effRaw = "s1_vol_tgt";
    else if (effRaw === "v7_dk_pro" || effRaw === "v7") effRaw = "v3_b";
    const activeMode = reqM === "auto_best" ? bestMode : (runs[effRaw] ? effRaw : "s1_vol_tgt");
    const actRun = runs[activeMode];

    res.mode = activeMode; res.effective_mode = activeMode; res.mode_label = actRun.label;
    res.trades = actRun.trades; res.equity_curve = actRun.equity_curve; res.equity = actRun.equity_curve;
    res.stop_line = actRun.stop_line; res.is_otc_fund = true;
    res.in_position = actRun.in_position; res.stop_is_active = actRun.in_position;
    res.position = actRun.position; res.open_position = actRun.position;
    res.metrics = Object.assign({}, res.metrics, actRun.metrics);

    res.comparison = {
      s1_vol_tgt: Object.assign({}, runs.s1_vol_tgt.metrics),
      dk_swing: Object.assign({}, runs.s1_vol_tgt.metrics),
      d14a: Object.assign({}, runs.d14a.metrics),
      v3_b: Object.assign({}, runs.v3_b.metrics),
      v7_dk_pro: Object.assign({}, runs.v3_b.metrics),
      buy_hold: { mode: "buy_hold", mode_label: "一直持仓", label: "一直持仓", total_return_pct: bhRet, max_drawdown_pct: bhMdd, win_rate_pct: null, trade_count: 1, trades: 1, is_benchmark: true },
    };
    const ranking = keys.map((mk) => ({
      mode: mk, label: runs[mk].label, action: runs[mk].action,
      total_return_pct: runs[mk].metrics.total_return_pct, max_drawdown_pct: runs[mk].metrics.max_drawdown_pct,
      win_rate_pct: runs[mk].metrics.win_rate_pct, trade_count: runs[mk].metrics.trade_count,
      is_wf_selected: mk === bestMode, is_selected: mk === activeMode,
    }));
    res.auto_best = Object.assign({}, res.auto_best, {
      active: reqM === "auto_best", selected_mode: activeMode, selected_label: actRun.label,
      best_mode: bestMode, best_label: runs[bestMode].label, wf_mode: bestMode, ranking,
    });
    res.resonance_signals = keys.map((mk) => ({ mode: mk, label: runs[mk].label, action: runs[mk].action }));
    const bullCnt = keys.filter((mk) => runs[mk].action === "BUY" || runs[mk].action === "HOLD").length;
    const sellCnt = keys.filter((mk) => runs[mk].action === "SELL").length;

    const navDt = dates[n - 1] || "";
    const rules = buildOtcFundRules(sid, name, bars, actRun.action, navDt);
    res.otc_fund_rules = rules;
    const actLabels = { BUY: "建议尾盘申购(T+1)", SELL: "建议尾盘赎回(T+1)", HOLD: "趋势持仓中", WAIT: "观望等待" };
    res.latest = Object.assign({}, res.latest, {
      action: actRun.action, action_label: actLabels[actRun.action] || "观望等待", signal: actRun.action,
      close: Math.round(closes[n - 1] * 10000) / 10000, price: Math.round(closes[n - 1] * 10000) / 10000,
      date: navDt, stop_price: actRun.stop_ref, otc_lock_remaining_days: actRun.lock_rem,
      otc_execution_tip: rules.execution_tip, is_otc_fund: true,
      in_position: actRun.in_position, position: actRun.position,
      resonance: { bullish_count: bullCnt, sell_count: sellCnt, total: 3 },
      pre_levels: Object.assign({}, (res.latest && res.latest.pre_levels) || {}, { stop_ref: actRun.stop_ref, stop_is_active: actRun.in_position }),
    });
    const _sv14 = Object.assign({}, res.smart_v14 || {});
    const _sref = Number(actRun.stop_ref || 0);
    if (actRun.action === "HOLD") {
      Object.assign(_sv14, {
        state_code: "HOLD_POS", badge_label: "趋势持仓中",
        headline: `「${actRun.label}」趋势持仓中 · 顺势持有`,
        plain_reason: `当前满足「${actRun.label}」场外净值持仓条件，继续顺势持有。`,
        defense_line: _sref > 0 ? `动态防守参考位 ${_sref.toFixed(4)} 元（净值有效跌破则触发赎回）` : "按收盘净值跟踪动态止损线",
      });
    } else if (actRun.action === "BUY") {
      Object.assign(_sv14, {
        state_code: "PLAN_BUY_T1", badge_label: "触发买入",
        headline: `「${actRun.label}」触发买入信号 · 尾盘评估申购`,
        plain_reason: `复权净值突破「${actRun.label}」入场条件，建议交易日 14:30~14:50 评估申购。`,
        defense_line: _sref > 0 ? `预设止损参考位 ${_sref.toFixed(4)} 元` : "按策略止损线执行防守",
      });
    } else if (actRun.action === "SELL") {
      Object.assign(_sv14, {
        state_code: "PLAN_SELL_T1", badge_label: "触发卖出",
        headline: `「${actRun.label}」触发离场信号 · 建议控制回撤`,
        plain_reason: `复权净值触发「${actRun.label}」离场/止损条件，建议交易日 14:30~14:50 评估赎回。`,
        defense_line: _sref > 0 ? `防守参考位 ${_sref.toFixed(4)} 元已跌破` : "趋势转弱，及时锁定利润",
      });
    } else {
      Object.assign(_sv14, {
        state_code: "WAIT_FLAT", badge_label: "空仓观望",
        headline: "暂不买入 · 趋势未走稳先拿现金休息",
        plain_reason: `当前未满足「${actRun.label}」开仓条件，等待净值趋势重新走强再启动。`,
        defense_line: _sref > 0 ? `预设防守参考位 ${_sref.toFixed(4)} 元（跌破说明短线走弱）` : "当前空仓无持仓风险",
      });
    }
    res.smart_v14 = _sv14;
    return res;
  }

  root.HaoziOtcFundKit = {
    isOtcFundSecid, normOtcFundSecid, isQdiiName,
    loadOtcFundDirectory, searchOtcFunds, fetchOtcFundKline, fetchOtcFundQuotes, buildOtcSpark,
    buildOtcFundRules, applyOtcFundOverlay, clearDirCache: () => { dirCache.ts = 0; dirCache.rows = null; dirCache.inflight = null; try { localStorage.removeItem(DIR_LS_KEY); } catch (_) {} },
  };
})(typeof window !== "undefined" ? window : globalThis);
