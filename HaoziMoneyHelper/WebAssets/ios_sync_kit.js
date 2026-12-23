/* ============================================================================
 * @MODULE: ios_sync_kit.js — Haozi Money Helper v25.3.1 同步与离线缓存工具套件
 * @RESPONSIBILITY:
 *   1. 封装量化 Worker 客户端（HaoziQuantWorkerClient），将重计算卸载至独立线程。
 *   2. 封装离线 K 线持久化缓存（HaoziOfflineKlineCache）、云端快照同步（HaoziCloudSnapshotSync）
 *      及自选分组/持仓风控护盾计算。
 * @DO_NOT_DELETE:
 *   - 通过依赖注入（createHaoziSyncKit(deps)）与 ios_engine.js 解耦，严禁直接硬编码全局状态。
 *   - HaoziOfflineKlineCache 的索引防抖刷盘（_indexFlushDelayMs）与原子读写不可破坏。
 *   - 云端/局域网快照同步的版本兼容字段与安全校验契约不可随意更改。
 *   - Build Gate 红线：严禁引入全局子树监听。
 * @TROUBLESHOOTING:
 *   - 离线重启后 K 线缓存未命中：检查 HaoziOfflineKlineCache._readIndex 索引一致性。
 *   - Worker 计算超时：核查 HaoziQuantWorkerClient.call 的 timeoutMs 与 ios_quant_worker.js 异常日志。
 * ============================================================================ */
/**
 * 浩子搞钱助手 iOS — Worker Client, Offline K-Line Cache, Cloud Sync, Groups & Risk Shield Kit (v25.3.1)
 * Modularized from ios_engine.js with explicit dependency injection.
 */
(function (root) {
  "use strict";

  function createHaoziSyncKit(deps) {
    const {
      Quant,
      parseSecid,
      fxRateToCny,
      currencyOfSecid,
      VERSION,
      isPlainObject,
      watchlistDedupKey,
      toPosNum,
      MarketDataService,
      HaoziLocalBackend,
    } = deps || {};

  // =========================================================================
  // v18.5.0 Wave 2 (I1 + I3): Off-Main-Thread Quant Worker Client + 30-Stock LRU Offline K-line Cache
  // =========================================================================
  // [DO_NOT_DELETE] 量化 Web Worker RPC 客户端：负责请求排队、超时熔断与主线程同步回退
  class HaoziQuantWorkerClient {
    constructor(workerUrl = "ios_quant_worker.js?v=31.0.0") {
      this.workerUrl = workerUrl;
      this._worker = null;
      this._seq = 1;
      this._pending = new Map();
      this._workerBroken = false;
      this._workerBrokenAt = 0;
      this._consecutiveFailures = 0;
    }

    _recordFailure() {
      this._consecutiveFailures += 1;
      if (this._consecutiveFailures >= 2) {
        this._workerBroken = true;
        this._workerBrokenAt = Date.now();
        this.dispose();
      }
    }

    _ensureWorker() {
      if (this._workerBroken) {
        if (this._workerBrokenAt > 0 && (Date.now() - this._workerBrokenAt) >= 60000) {
          this._workerBroken = false;
          this._workerBrokenAt = 0;
          this._consecutiveFailures = 0;
        } else {
          return null;
        }
      }
      if (this._worker) return this._worker;
      if (typeof Worker !== "function") return null;
      try {
        const w = new Worker(this.workerUrl);
        w.onmessage = (ev) => {
          const msg = ev && ev.data ? ev.data : {};
          const entry = this._pending.get(msg.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this._pending.delete(msg.id);
          if (msg.ok) {
            this._consecutiveFailures = 0;
            entry.resolve(msg.result);
          } else {
            const errMsg = String(msg.error || "后台计算未完成，已自动切换主线程重试");
            const isRangeErr = msg.errorName === "RangeError" || /\bRangeError\b/i.test(errMsg);
            if (!isRangeErr) this._recordFailure();
            const rejErr = isRangeErr ? new RangeError(errMsg) : new Error(errMsg);
            if (isRangeErr) rejErr.isInputError = true;
            entry.reject(rejErr);
          }
        };
        w.onerror = () => {
          this._recordFailure();
          this.dispose();
        };
        w.onmessageerror = () => {
          this._recordFailure();
          this.dispose();
        };
        this._worker = w;
        return w;
      } catch (_) {
        this._workerBroken = true;
        this._workerBrokenAt = Date.now();
        return null;
      }
    }

    _runFallback(action, payload) {
      const Q = (typeof globalThis !== "undefined" && globalThis.HaoziQuant) || (typeof Quant !== "undefined" ? Quant : null);
      if (!Q) throw new Error("HaoziQuant 不可用");
      const p = payload || {};
      const o = (p.opts && typeof p.opts === "object") ? p.opts : {};
      const mode = p.mode !== undefined ? p.mode : (o.mode !== undefined ? o.mode : "s1_vol_tgt");
      const params = p.params !== undefined ? p.params : (o.params || {});
      const rangeKey = p.rangeKey !== undefined ? p.rangeKey : (o.rangeKey || "1y");
      const customStart = p.customStart !== undefined ? p.customStart : o.customStart;
      const customEnd = p.customEnd !== undefined ? p.customEnd : o.customEnd;
      const extraOpts = p.extraOpts || o || {};

      if (action === "ping") return { ok: true, worker: false, fallback: true };
      const indCode = p.code || (extraOpts && extraOpts.code) || "";
      const radarStMult = p.radar_st_mult !== undefined ? p.radar_st_mult : (extraOpts ? extraOpts.radar_st_mult : undefined);
      if (action === "computeIndicators") return Q.computeIndicators(p.bars || [], params, radarStMult !== undefined ? { code: indCode, radar_st_mult: radarStMult } : indCode);
      if (action === "runBacktest") {
        const ind = p.ind || Q.computeIndicators(p.bars || [], params, { code: indCode, radar_st_mult: radarStMult });
        return Q.runBacktest(ind, mode, params, rangeKey, customStart, customEnd, extraOpts);
      }
      if (action === "analyzeFull") {
        const fbRes = Q.analyzeFull(p.bars || [], mode, params, rangeKey, customStart, customEnd, extraOpts);
        if (fbRes && typeof fbRes === "object") fbRes._computedByWorker = false;
        return fbRes;
      }
      if (action === "analyzeAllModes") {
        const ind = Q.computeIndicators(p.bars || [], params, { code: indCode, radar_st_mult: radarStMult });
        const modes = Array.isArray(p.modes) && p.modes.length ? p.modes : ["s1_vol_tgt", "d14a", "v3_b"];
        const out = {};
        for (const m of modes) {
          const rb = Q.runBacktest(ind, m, params, rangeKey, customStart, customEnd, extraOpts);
          out[m] = {
            metrics: rb.metrics,
            tradesCount: (rb.trades || []).length,
            openPosition: (rb && rb.latest && rb.latest.position) || null,
          };
        }
        return out;
      }
      if (action === "computeRangeStats") {
        const ind = p.ind || Q.computeIndicators(p.bars || [], params, { code: indCode, radar_st_mult: radarStMult });
        return Q.computeRangeStats(ind, p.opts || o || {});
      }
      if (action === "computeEtfRotationE2A") return Q.computeEtfRotationE2A(p.etfItems || p.items || [], p.opts || o || {});
      if (action === "computeStockRotationF1") return Q.computeStockRotationF1(p.universeItems || p.uni || p.items || [], p.opts || o || {});
      if (action === "buildRebalanceOrders") {
        const merged = Object.assign({}, p.opts || {}, p);
        if (p.targetWeights && !merged.target_weights) merged.target_weights = p.targetWeights;
        return Q.buildRebalanceOrders(merged);
      }
      if (action === "computeL1MarketRegime") return Q.computeL1MarketRegime(p.hs300Bars || p.barsA || [], p.csi1000Bars || p.barsB || []);
      if (action === "scoreL2CrossSection") return Q.scoreL2CrossSection(p.universeItems || p.uni || p.items || [], p.evalDate);
      if (action === "generateL2RotationPlan") return Q.generateL2RotationPlan(p.l1Latest, p.scores || [], p.holdingsA || [], p.holdingsB || [], p.trancheId || 0);
      if (action === "computeDynamicPortfolioU1V25" && typeof (Q.computeDynamicPortfolioU1V25 || Q.computeDynamicPortfolioU1V23) === "function") {
        return (Q.computeDynamicPortfolioU1V25 || Q.computeDynamicPortfolioU1V23)(p.universeItems || p.uni || p.items || [], p.opts || o || {});
      }
      if (action === "computeDynamicPortfolioU1V24" && typeof (Q.computeDynamicPortfolioU1V24 || Q.computeDynamicPortfolioU1V25 || Q.computeDynamicPortfolioU1V23) === "function") {
        return (Q.computeDynamicPortfolioU1V24 || Q.computeDynamicPortfolioU1V25 || Q.computeDynamicPortfolioU1V23)(p.universeItems || p.uni || p.items || [], p.opts || o || {});
      }
      if (action === "computeDynamicPortfolioU1V23" && typeof (Q.computeDynamicPortfolioU1V23 || Q.computeDynamicPortfolioU1V25) === "function") {
        return (Q.computeDynamicPortfolioU1V23 || Q.computeDynamicPortfolioU1V25)(p.universeItems || p.uni || p.items || [], p.opts || o || {});
      }
      if (action === "runU1PortfolioReplay" && typeof Q.runU1PortfolioReplay === "function") {
        return Q.runU1PortfolioReplay(p.universeItems || p.uni || p.items || [], p.opts || o || {});
      }
      throw new Error("未知动作: " + String(action));
    }

    async call(action, payload, timeoutMs = 15000, opts = null) {
      const effOpts = (timeoutMs && typeof timeoutMs === "object") ? timeoutMs : opts;
      const effTimeoutMs = (timeoutMs && typeof timeoutMs === "object") ? (Number(timeoutMs.timeoutMs) || 15000) : timeoutMs;
      const isStale = (effOpts && typeof effOpts.isStale === "function") ? effOpts.isStale : null;
      const makeStaleErr = () => {
        const staleErr = new Error("过期分析任务已取消");
        staleErr.name = "AbortError";
        staleErr.cancelled = true;
        staleErr.stale = true;
        return staleErr;
      };
      if (isStale && isStale()) throw makeStaleErr();
      const w = this._ensureWorker();
      if (!w) {
        if (isStale && isStale()) throw makeStaleErr();
        return this._runFallback(action, payload);
      }
      const id = this._seq++;
      try {
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this._pending.delete(id);
            this._recordFailure();
            const timeoutErr = new Error("行情策略计算耗时过长，请稍后重试");
            timeoutErr.isTimeout = true;
            reject(timeoutErr);
          }, Math.max(1000, Number(effTimeoutMs) || 15000));
          this._pending.set(id, { resolve, reject, timer });
          try {
            w.postMessage({ id, action, payload });
          } catch (err) {
            clearTimeout(timer);
            this._pending.delete(id);
            if (!(err instanceof RangeError)) {
              this._recordFailure();
              this.dispose();
            }
            reject(err);
          }
        });
      } catch (err) {
        if (isStale && isStale()) throw makeStaleErr();
        if (err && (err.isTimeout || err.isDisposed || err.cancelled || err.name === "AbortError" || err.name === "RangeError" || err.isInputError)) throw err;
        return this._runFallback(action, payload);
      }
    }

    dispose() {
      if (this._worker) {
        try { this._worker.terminate(); } catch (_) {}
        this._worker = null;
      }
      const pendingEntries = Array.from(this._pending.values());
      this._pending.clear();
      for (const entry of pendingEntries) {
        clearTimeout(entry.timer);
        const dispErr = new Error("后台计算已重置，请重新刷新");
        dispErr.name = "AbortError";
        dispErr.isDisposed = true;
        dispErr.cancelled = true;
        entry.reject(dispErr);
      }
    }
  }

  // [DO_NOT_DELETE] 离线 K 线持久化缓存：带防抖索引刷盘与损坏自愈，支撑弱网/无网冷启动秒开
  class HaoziOfflineKlineCache {
    constructor(opts = {}) {
      this.maxEntries = Math.max(5, Number(opts.maxEntries) || 30);
      this.ttlMs = Math.max(60000, Number(opts.ttlMs) || 7 * 24 * 3600 * 1000);
      this.indexKey = "haozi_v970_kline_lru_index";
      this._mem = new Map();
      this._storage = opts.storage || null;
      this._opChain = Promise.resolve();
      this._indexCache = null;
      this._indexDirty = false;
      this._indexFlushTimer = null;
      this._indexFlushDelayMs = Math.max(50, Number(opts.indexFlushDelayMs) || 2000);
      this._writtenSigs = new Map();
      this._clearGen = 0;
    }

    _barSig(klinePayload) {
      const bars = klinePayload && Array.isArray(klinePayload.bars) ? klinePayload.bars : null;
      if (!bars || !bars.length) return "";
      const last = bars[bars.length - 1] || {};
      return `${bars.length}|${last.date || ""}|${last.close ?? ""}|${last.volume ?? ""}`;
    }

    needsWrite(secid, klinePayload) {
      const sid = String(secid || "").trim();
      if (!sid) return false;
      const sig = this._barSig(klinePayload);
      if (!sig) return false;
      return !this._writtenSigs.has(sid) || this._writtenSigs.get(sid) !== sig;
    }

    _scheduleIndexFlush() {
      this._indexDirty = true;
      if (this._indexFlushTimer) clearTimeout(this._indexFlushTimer);
      this._indexFlushTimer = setTimeout(() => {
        this._indexFlushTimer = null;
        this.flush().catch(() => {});
      }, this._indexFlushDelayMs);
    }

    flush() {
      if (this._indexFlushTimer) {
        clearTimeout(this._indexFlushTimer);
        this._indexFlushTimer = null;
      }
      const doFlush = () => {
        if (this._indexFlushTimer) {
          clearTimeout(this._indexFlushTimer);
          this._indexFlushTimer = null;
        }
        if (!this._indexDirty || !Array.isArray(this._indexCache)) return Promise.resolve(false);
        this._indexDirty = false;
        const payloadStr = JSON.stringify(this._indexCache);
        return this._rawSet(this.indexKey, payloadStr).then(() => true, () => false);
      };
      return this._opChain.then(doFlush, doFlush);
    }

    _enqueue(fn) {
      const next = this._opChain.then(fn, fn);
      this._opChain = next.catch(() => {});
      return next;
    }

    async _rawGet(key) {
      let val = null;
      if (this._storage && typeof this._storage.get === "function") {
        try { val = await this._storage.get(key); } catch (_) { val = null; }
        if (val != null) return val;
      } else if (typeof globalThis !== "undefined" && globalThis.HaoziNative && typeof globalThis.HaoziNative.storageGet === "function") {
        try { val = await globalThis.HaoziNative.storageGet(key); } catch (_) { val = null; }
        if (val != null) return val;
      } else {
        try {
          if (typeof localStorage !== "undefined") val = localStorage.getItem(key);
        } catch (_) { val = null; }
        if (val != null) return val;
      }
      return this._mem.has(key) ? this._mem.get(key) : null;
    }

    async _rawSet(key, val) {
      this._mem.set(key, val);
      if (this._storage && typeof this._storage.set === "function") {
        return await this._storage.set(key, val);
      }
      if (typeof globalThis !== "undefined" && globalThis.HaoziNative && typeof globalThis.HaoziNative.storageSet === "function") {
        try { await globalThis.HaoziNative.storageSet(key, val); } catch (_) {}
        return;
      }
      if (typeof localStorage !== "undefined") {
        for (let attempt = 0; attempt < 6; attempt++) {
          try {
            localStorage.setItem(key, val);
            return;
          } catch (err) {
            const isQuota = err && (err.name === "QuotaExceededError" || err.code === 22 || err.code === 1014);
            if (!isQuota || key === this.indexKey) break;
            let idx = await this._readIndex();
            if (!idx.length) break;
            const oldest = idx.pop();
            if (oldest && oldest.secid) {
              const oldKey = this._itemKey(oldest.secid);
              this._mem.delete(oldKey);
              this._writtenSigs.delete(oldest.secid);
              try { localStorage.removeItem(oldKey); } catch (_) {}
            }
            this._indexCache = idx;
            const idxStr = JSON.stringify(idx);
            try { localStorage.setItem(this.indexKey, idxStr); } catch (_) {}
            this._mem.set(this.indexKey, idxStr);
          }
        }
      }
    }

    async _rawRemove(key) {
      this._mem.delete(key);
      if (this._storage && typeof this._storage.remove === "function") return await this._storage.remove(key);
      if (typeof globalThis !== "undefined" && globalThis.HaoziNative && typeof globalThis.HaoziNative.storageRemove === "function") {
        try { await globalThis.HaoziNative.storageRemove(key); return; } catch (_) {}
      }
      try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(key);
      } catch (_) {}
    }

    _itemKey(secid) { return "haozi_v970_kline_" + String(secid || "").replace(/[^a-zA-Z0-9._-]/g, "_"); }

    async _readIndex() {
      if (Array.isArray(this._indexCache)) return this._indexCache.slice();
      const raw = await this._rawGet(this.indexKey);
      if (!raw) {
        this._indexCache = [];
        return [];
      }
      try {
        const arr = typeof raw === "string" ? JSON.parse(raw) : raw;
        this._indexCache = Array.isArray(arr) ? arr : [];
        return this._indexCache.slice();
      } catch (_) {
        this._indexCache = [];
        return [];
      }
    }

    async put(secid, klinePayload, nowMs = Date.now()) {
      const sid = String(secid || "").trim();
      if (!sid || !klinePayload || !Array.isArray(klinePayload.bars) || !klinePayload.bars.length) return false;
      const sig = this._barSig(klinePayload);
      return this._enqueue(async () => {
        const rec = {
          secid: sid,
          savedAt: nowMs,
          version: VERSION,
          payload: klinePayload,
        };
        await this._rawSet(this._itemKey(sid), JSON.stringify(rec));
        if (sig) this._writtenSigs.set(sid, sig);
        let idx = await this._readIndex();
        idx = idx.filter((x) => x && x.secid !== sid);
        idx.unshift({ secid: sid, savedAt: nowMs, bars: klinePayload.bars.length });
        while (idx.length > this.maxEntries) {
          const evicted = idx.pop();
          if (evicted && evicted.secid) {
            this._writtenSigs.delete(evicted.secid);
            await this._rawRemove(this._itemKey(evicted.secid));
          }
        }
        this._indexCache = idx;
        this._mem.set(this.indexKey, JSON.stringify(idx));
        this._scheduleIndexFlush();
        return true;
      });
    }

    async get(secid, nowMs = Date.now()) {
      const sid = String(secid || "").trim();
      if (!sid) return null;
      const startGen = this._clearGen;
      const raw = await this._rawGet(this._itemKey(sid));
      if (!raw) return null;
      try {
        const rec = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (!rec || !rec.payload || !Array.isArray(rec.payload.bars)) return null;
        const sig = this._barSig(rec.payload);
        if (nowMs - Number(rec.savedAt || 0) > this.ttlMs) {
          await this._enqueue(async () => {
            if (this._clearGen === startGen && (!sig || this._writtenSigs.get(sid) === sig)) {
              this._writtenSigs.delete(sid);
              await this._rawRemove(this._itemKey(sid));
              const idx = (await this._readIndex()).filter((x) => x && x.secid !== sid);
              this._indexCache = idx;
              this._mem.set(this.indexKey, JSON.stringify(idx));
              this._scheduleIndexFlush();
            }
          });
          return null;
        }
        if (sig && this._clearGen === startGen && !this._writtenSigs.has(sid)) {
          this._writtenSigs.set(sid, sig);
        }
        return { ...rec.payload, fromOfflineCache: true, cachedAt: rec.savedAt };
      } catch (_) { return null; }
    }

    async stats() {
      const idx = await this._readIndex();
      return { count: idx.length, maxEntries: this.maxEntries, ttlDays: Math.round(this.ttlMs / (24 * 3600 * 1000)), items: idx };
    }

    async clear() {
      if (this._indexFlushTimer) {
        clearTimeout(this._indexFlushTimer);
        this._indexFlushTimer = null;
      }
      this._indexDirty = false;
      this._clearGen += 1;
      this._writtenSigs.clear();
      return this._enqueue(async () => {
        if (this._indexFlushTimer) {
          clearTimeout(this._indexFlushTimer);
          this._indexFlushTimer = null;
        }
        this._indexDirty = false;
        this._writtenSigs.clear();
        const idx = await this._readIndex();
        for (const it of idx) {
          if (it && it.secid) await this._rawRemove(this._itemKey(it.secid));
        }
        this._indexCache = [];
        await this._rawRemove(this.indexKey);
        return true;
      });
    }
  }

  const _v970QuantWorker = new HaoziQuantWorkerClient(`ios_quant_worker.js?v=${encodeURIComponent(VERSION || "31.0.0")}`);
  const _v970OfflineCache = new HaoziOfflineKlineCache({ maxEntries: 30 });
  if (typeof globalThis !== "undefined") {
    globalThis.__v970QuantWorker = _v970QuantWorker;
    globalThis.__v970OfflineCache = _v970OfflineCache;
  }

  // =========================================================================
  // v18.5.0 Wave 3 (I7 + I10): Cloud Snapshot LWW Conflict Merge + Watchlist Custom Groups
  // =========================================================================
  // [DO_NOT_DELETE] 跨端快照同步协调器：保障持仓、自选与配置在多端间安全合并（配合局域网/CSRF 校验策略）
  class HaoziCloudSnapshotSync {
    static fnv1a(str) {
      let h = 0x811c9dc5;
      const s = String(str || "");
      for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return ("00000000" + h.toString(16)).slice(-8);
    }

    static exportSnapshot(stateObj, nowMs = Date.now()) {
      const payload = stateObj && typeof stateObj === "object" ? stateObj : {};
      const body = JSON.stringify(payload);
      return {
        format: "haozi_cloud_snapshot_v1",
        version: VERSION,
        exportedAt: nowMs,
        checksum: HaoziCloudSnapshotSync.fnv1a(body),
        payload,
      };
    }

    static parseTs(v) {
      if (v === null || v === undefined || v === "") return 0;
      if (typeof v === "number") {
        if (!Number.isFinite(v) || v <= 0) return 0;
        return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
      }
      const s = String(v).trim();
      if (!s) return 0;
      if (/^\d+(\.\d+)?$/.test(s)) {
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
      }
      const parsed = Date.parse(s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2}(?::\d{2})?)$/, (_, d, h, rest) => `${d}T${h.padStart(2, "0")}:${rest}+08:00`));
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }

    static sha256Hex(str) {
      const s = String(str || "");
      let bytes;
      if (typeof TextEncoder === "function") {
        bytes = new TextEncoder().encode(s);
      } else {
        const utf8 = unescape(encodeURIComponent(s));
        bytes = new Uint8Array(utf8.length);
        for (let i = 0; i < utf8.length; i++) bytes[i] = utf8.charCodeAt(i);
      }
      const K = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
      ];
      let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
      let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
      const bitLen = bytes.length * 8;
      const padLen = (((bytes.length + 9 + 63) >> 6) << 6);
      const buf = new Uint8Array(padLen);
      buf.set(bytes);
      buf[bytes.length] = 0x80;
      const hi = Math.floor(bitLen / 0x100000000);
      const lo = bitLen >>> 0;
      buf[padLen - 8] = (hi >>> 24) & 0xff; buf[padLen - 7] = (hi >>> 16) & 0xff;
      buf[padLen - 6] = (hi >>> 8) & 0xff; buf[padLen - 5] = hi & 0xff;
      buf[padLen - 4] = (lo >>> 24) & 0xff; buf[padLen - 3] = (lo >>> 16) & 0xff;
      buf[padLen - 2] = (lo >>> 8) & 0xff; buf[padLen - 1] = lo & 0xff;
      const W = new Int32Array(64);
      const rotr = (x, n) => (x >>> n) | (x << (32 - n));
      for (let off = 0; off < padLen; off += 64) {
        for (let i = 0; i < 16; i++) {
          const j = off + i * 4;
          W[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) | 0;
        }
        for (let i = 16; i < 64; i++) {
          const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
          const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
          W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
          const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
          const ch = (e & f) ^ (~e & g);
          const t1 = (h + S1 + ch + K[i] + W[i]) | 0;
          const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
          const maj = (a & b) ^ (a & c) ^ (b & c);
          const t2 = (S0 + maj) | 0;
          h = g; g = f; f = e; e = (d + t1) | 0;
          d = c; c = b; b = a; a = (t1 + t2) | 0;
        }
        h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
        h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
      }
      return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => ("00000000" + (v >>> 0).toString(16)).slice(-8)).join("");
    }

    static _canonicalJson(val, pyStyle, floatOpts) {
      if (val === null || typeof val !== "object") {
        if (typeof val === "number" && Number.isFinite(val) && Number.isInteger(val) && floatOpts) {
          if (floatOpts.mode === "all") return String(val) + ".0";
          if (floatOpts.mode === "non_ts" && Math.abs(val) < 1e11) return String(val) + ".0";
          if (floatOpts.mode === "known_keys" && floatOpts.currentKey && floatOpts.knownKeys && floatOpts.knownKeys.has(floatOpts.currentKey)) {
            return String(val) + ".0";
          }
          if (floatOpts.mode === "bitmask") {
            const idx = floatOpts.counter++;
            if ((floatOpts.mask & (1 << idx)) !== 0) return String(val) + ".0";
          }
        }
        return JSON.stringify(val);
      }
      if (Array.isArray(val)) {
        const sep = pyStyle ? ", " : ",";
        return "[" + val.map((x) => (x === undefined ? "null" : HaoziCloudSnapshotSync._canonicalJson(x, pyStyle, floatOpts))).join(sep) + "]";
      }
      const keys = Object.keys(val).sort();
      const kvSep = pyStyle ? ": " : ":";
      const itemSep = pyStyle ? ", " : ",";
      const parts = [];
      for (const k of keys) {
        if (val[k] === undefined) continue;
        const childOpts = floatOpts && floatOpts.mode === "known_keys"
          ? Object.assign({}, floatOpts, { currentKey: k })
          : floatOpts;
        parts.push(JSON.stringify(k) + kvSep + HaoziCloudSnapshotSync._canonicalJson(val[k], pyStyle, childOpts));
      }
      return "{" + parts.join(itemSep) + "}";
    }

    static _countIntLeaves(val, limit = 11) {
      let count = 0;
      const walk = (v) => {
        if (count >= limit || v === null || v === undefined) return;
        if (typeof v === "number") {
          if (Number.isFinite(v) && Number.isInteger(v)) count += 1;
          return;
        }
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length && count < limit; i++) walk(v[i]);
          return;
        }
        if (typeof v === "object") {
          const ks = Object.keys(v).sort();
          for (let i = 0; i < ks.length && count < limit; i++) walk(v[ks[i]]);
        }
      };
      walk(val);
      return count;
    }

    static _extractRawJsonObjectValue(rawText, fieldName) {
      if (typeof rawText !== "string" || !rawText || !fieldName) return "";
      const n = rawText.length;
      let i = 0;
      const skipWs = () => {
        while (i < n) {
          const c = rawText.charCodeAt(i);
          if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xFEFF) i++;
          else break;
        }
      };
      const scanStringEnd = (startIdx) => {
        let j = startIdx + 1;
        let esc = false;
        while (j < n) {
          const ch = rawText[j];
          if (esc) { esc = false; }
          else if (ch === "\\") { esc = true; }
          else if (ch === "\"") { return j; }
          j++;
        }
        return -1;
      };
      const scanCompoundEnd = (startIdx, openCh, closeCh) => {
        let j = startIdx;
        let depth = 0;
        let inStr = false;
        let esc = false;
        while (j < n) {
          const ch = rawText[j];
          if (inStr) {
            if (esc) { esc = false; }
            else if (ch === "\\") { esc = true; }
            else if (ch === "\"") { inStr = false; }
          } else {
            if (ch === "\"") { inStr = true; }
            else if (ch === openCh) { depth++; }
            else if (ch === closeCh) {
              depth--;
              if (depth === 0) return j;
            }
          }
          j++;
        }
        return -1;
      };
      skipWs();
      if (i >= n || rawText[i] !== "{") return "";
      i++; // enter top-level object
      const seenKeys = new Set();
      let matchedRaw = "";
      let closedCleanly = false;
      while (i < n) {
        skipWs();
        if (i >= n) return "";
        if (rawText[i] === "}") {
          i++;
          closedCleanly = true;
          break;
        }
        if (rawText[i] !== "\"") return "";
        const keyEnd = scanStringEnd(i);
        if (keyEnd < 0) return "";
        let keyStr = "";
        try {
          keyStr = JSON.parse(rawText.slice(i, keyEnd + 1));
        } catch (_) {
          return "";
        }
        // Sprint 5 P0: Reject duplicate top-level keys to prevent SHA-256 verification bypass
        if (seenKeys.has(keyStr)) return "";
        seenKeys.add(keyStr);
        i = keyEnd + 1;
        skipWs();
        if (i >= n || rawText[i] !== ":") return "";
        i++;
        skipWs();
        if (i >= n) return "";
        const valCh = rawText[i];
        if (valCh === "{") {
          const objEnd = scanCompoundEnd(i, "{", "}");
          if (objEnd < 0) return "";
          if (keyStr === fieldName) {
            matchedRaw = rawText.slice(i, objEnd + 1);
          }
          i = objEnd + 1;
        } else if (valCh === "[") {
          const arrEnd = scanCompoundEnd(i, "[", "]");
          if (arrEnd < 0) return "";
          i = arrEnd + 1;
        } else if (valCh === "\"") {
          const strEnd = scanStringEnd(i);
          if (strEnd < 0) return "";
          i = strEnd + 1;
        } else {
          while (i < n && rawText[i] !== "," && rawText[i] !== "}" && !/\s/.test(rawText[i])) i++;
        }
        skipWs();
        if (i < n && rawText[i] === ",") {
          i++;
          continue;
        }
        if (i < n && rawText[i] === "}") {
          i++;
          closedCleanly = true;
          break;
        }
        return "";
      }
      if (!closedCleanly) return "";
      skipWs();
      if (i !== n) return "";
      return matchedRaw;
    }

    static _verifyWalBackup(snap, rawText) {
      if (!snap || typeof snap !== "object" || snap.format !== "haozi_wal_backup_v1") {
        return { ok: false, verifiedTarget: null };
      }
      const hasEntriesField = isPlainObject(snap.entries);
      const fallbackTarget = hasEntriesField ? snap.entries : (snap.payload || snap.data || snap.tables || null);
      const expectedSha = String(snap.sha256 || "").trim().toLowerCase();
      const expectedCksum = String(snap.checksum || "").trim().toLowerCase();
      // P2: WAL backup verification requires strong SHA-256 digest (weak FNV-1a alone is rejected)
      if (!expectedSha || !/^[0-9a-f]{64}$/.test(expectedSha)) return { ok: false, verifiedTarget: null };
      if (!fallbackTarget || typeof fallbackTarget !== "object") return { ok: false, verifiedTarget: null };

      let okSha = false;
      let verifiedTarget = fallbackTarget;
      let verifiedRawSub = "";

      // Sprint 5 P0+P1: Strictly extract target field while scanning the entire top-level object for duplicate keys.
      // Prioritize direct rawText SHA-256 verification (matches Python sort_keys=True directly); reject immediately on duplicate keys or malformed rawText.
      if (typeof rawText === "string" && rawText) {
        const targetKey = hasEntriesField ? "entries" : (isPlainObject(snap.payload) ? "payload" : (isPlainObject(snap.data) ? "data" : (isPlainObject(snap.tables) ? "tables" : "entries")));
        const rawSub = HaoziCloudSnapshotSync._extractRawJsonObjectValue(rawText, targetKey);
        if (!rawSub) return { ok: false, verifiedTarget: null };
        let parsedSub = null;
        try {
          parsedSub = JSON.parse(rawSub);
        } catch (_) {
          return { ok: false, verifiedTarget: null };
        }
        if (!isPlainObject(parsedSub)) return { ok: false, verifiedTarget: null };
        verifiedTarget = parsedSub;
        if (HaoziCloudSnapshotSync.sha256Hex(rawSub) === expectedSha) {
          okSha = true;
          verifiedRawSub = rawSub;
        }
      } else {
        try {
          if (typeof window !== "undefined") {
            window.HaoziDiagRing?.record?.("sync", "WARN", "WAL_NO_RAWTEXT", {
              format: snap.format,
              has_entries: hasEntriesField,
              sha256_prefix: expectedSha.slice(0, 12),
            });
          }
        } catch (_) {}
      }

      if (!okSha) {
        okSha = (
          HaoziCloudSnapshotSync.sha256Hex(HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, true)) === expectedSha ||
          HaoziCloudSnapshotSync.sha256Hex(HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, false)) === expectedSha ||
          HaoziCloudSnapshotSync.sha256Hex(JSON.stringify(verifiedTarget)) === expectedSha
        );
      }
      if (!okSha) {
        const pyFloatKeys = new Set([
          "total_capital", "initial_capital", "current_equity", "cash", "peak_equity",
          "drawdown_brake_pct", "cushion_pct", "cost", "avg_cost", "price", "target_price",
          "stop_price", "stop_loss", "threshold", "amount", "equity_before", "equity_after",
          "pnl_pct", "pnl_yuan", "fee", "commission", "slippage", "weight", "nav", "atr",
          "open", "high", "low", "close", "volume", "turnover", "pct", "rate", "ratio",
          "score", "shares", "buy_price", "entry_price", "exit_price", "peak_price",
          "fx_rate", "entry_fx_rate", "actual_fee", "stamp_tax", "dividend", "cum_dividend_cash",
          "split_ratio", "market_value", "unrealized_pnl", "realized_pnl", "profit", "loss",
        ]);
        okSha = (
          HaoziCloudSnapshotSync.sha256Hex(HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, true, { mode: "known_keys", knownKeys: pyFloatKeys })) === expectedSha ||
          HaoziCloudSnapshotSync.sha256Hex(HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, true, { mode: "all" })) === expectedSha ||
          HaoziCloudSnapshotSync.sha256Hex(HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, true, { mode: "non_ts" })) === expectedSha
        );
      }
      if (!okSha) {
        const intLeafCnt = HaoziCloudSnapshotSync._countIntLeaves(verifiedTarget, 11);
        if (intLeafCnt > 0 && intLeafCnt <= 10) {
          const totalMasks = 1 << intLeafCnt;
          for (let mask = 1; mask < totalMasks; mask++) {
            const cand = HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, true, { mode: "bitmask", mask, counter: 0 });
            if (HaoziCloudSnapshotSync.sha256Hex(cand) === expectedSha) {
              okSha = true;
              break;
            }
          }
        }
      }
      if (!okSha) return { ok: false, verifiedTarget: null };

      if (expectedCksum) {
        const okCksum = (
          (verifiedRawSub && HaoziCloudSnapshotSync.fnv1a(verifiedRawSub) === expectedCksum) ||
          HaoziCloudSnapshotSync.fnv1a(JSON.stringify(verifiedTarget)) === expectedCksum ||
          HaoziCloudSnapshotSync.fnv1a(HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, false)) === expectedCksum ||
          HaoziCloudSnapshotSync.fnv1a(HaoziCloudSnapshotSync._canonicalJson(verifiedTarget, true)) === expectedCksum
        );
        if (!okCksum) return { ok: false, verifiedTarget: null };
      }

      const ap = isPlainObject(verifiedTarget.autopilot_state) ? verifiedTarget.autopilot_state : null;
      const tj = verifiedTarget.v980_trade_journal;
      const hasJournal = Array.isArray(tj) || (isPlainObject(tj) && Array.isArray(tj.items)) || Array.isArray(verifiedTarget.journal);
      const hasKnownData = Boolean(
        Array.isArray(verifiedTarget.watchlist) ||
        (ap && Array.isArray(ap.holdings)) ||
        Array.isArray(verifiedTarget.holdings) ||
        hasJournal ||
        isPlainObject(verifiedTarget.settings) ||
        Array.isArray(verifiedTarget.price_alerts) ||
        Array.isArray(verifiedTarget.priceAlerts) ||
        Array.isArray(verifiedTarget.liveSimTrades) ||
        Array.isArray(verifiedTarget.live_sim_trades)
      );
      return hasKnownData ? { ok: true, verifiedTarget } : { ok: false, verifiedTarget: null };
    }

    static verifySnapshot(snap, rawText) {
      if (!snap || typeof snap !== "object") return false;
      if (snap.format === "haozi_wal_backup_v1") {
        return HaoziCloudSnapshotSync._verifyWalBackup(snap, rawText).ok;
      }
      if (snap.format !== "haozi_cloud_snapshot_v1" || !snap.payload || typeof snap.payload !== "object") {
        return false;
      }
      return HaoziCloudSnapshotSync.fnv1a(JSON.stringify(snap.payload)) === String(snap.checksum || "");
    }

    static mergeRecordsLWW(localArr, remoteArr, keyField = "secid", options = { preserveOrder: false }) {
      const preserveOrder = Boolean(options && options.preserveOrder);
      const normKey = (raw) => {
        const s = String(raw || "").trim();
        if (!s) return "";
        if (keyField !== "secid") return s;
        const dk = typeof watchlistDedupKey === "function" ? watchlistDedupKey(s) : s;
        return String(dk || s).trim().toUpperCase();
      };
      const tombMap = new Map();
      const ingestTombs = (src) => {
        if (!src || typeof src !== "object") return;
        for (const [rawK, rawV] of Object.entries(src)) {
          const k = normKey(rawK);
          const ts = HaoziCloudSnapshotSync.parseTs(rawV);
          if (k && ts > 0) {
            tombMap.set(k, Math.max(tombMap.get(k) || 0, ts));
          }
        }
      };
      if (options && typeof options === "object") {
        ingestTombs(options.tombstones);
        ingestTombs(options.localTombstones);
        ingestTombs(options.remoteTombstones);
      }
      const map = new Map();
      let seqIdx = 0;
      const orderHint = new Map();
      const ingest = (arr, isRemote) => {
        for (const item of (Array.isArray(arr) ? arr : [])) {
          if (!item || !item[keyField]) continue;
          const rawKey = String(item[keyField]);
          const k = normKey(rawKey);
          if (!k) continue;
          const curTs = HaoziCloudSnapshotSync.parseTs(item.updatedAt || item.updated_at || item.created_at || item.date);
          const delTs = tombMap.get(k) || 0;
          if (delTs > 0 && delTs >= curTs) continue;
          if (!orderHint.has(k)) orderHint.set(k, seqIdx++);
          const prev = map.get(k);
          const prevTs = prev ? HaoziCloudSnapshotSync.parseTs(prev.updatedAt || prev.updated_at || prev.created_at || prev.date) : -1;
          if (!prev) {
            map.set(k, { ...item });
          } else if (curTs > prevTs) {
            // Consistent LWW: strictly newer timestamp wins; ties preserve local priority
            const next = { ...item };
            if (isRemote && preserveOrder) {
              const remHasPinned = typeof next.pinned === "boolean";
              const locHasPinned = typeof prev.pinned === "boolean";
              if (!remHasPinned && locHasPinned) {
                next.pinned = prev.pinned;
              }
              const remHasGroup = typeof next.group === "string" && next.group.trim().length > 0;
              const locHasGroup = typeof prev.group === "string" && prev.group.trim().length > 0;
              if (!remHasGroup && locHasGroup) {
                next.group = prev.group;
              }
              const remHasOrd = next.sort_order != null && next.sort_order !== "" && typeof next.sort_order !== "boolean" && Number.isFinite(Number(next.sort_order));
              const locHasOrd = prev.sort_order != null && prev.sort_order !== "" && typeof prev.sort_order !== "boolean" && Number.isFinite(Number(prev.sort_order));
              if (!remHasOrd && locHasOrd) {
                next.sort_order = prev.sort_order;
              }
            }
            map.set(k, next);
          }
        }
      };
      ingest(localArr, false);
      ingest(remoteArr, true);
      const merged = Array.from(map.entries());
      if (preserveOrder) {
        merged.sort((ea, eb) => {
          const a = ea[1], b = eb[1];
          const pa = a && a.pinned ? 1 : 0;
          const pb = b && b.pinned ? 1 : 0;
          if (pa !== pb) return pb - pa;
          const oa = (a && a.sort_order != null && Number.isFinite(Number(a.sort_order))) ? Number(a.sort_order) : 1e9;
          const ob = (b && b.sort_order != null && Number.isFinite(Number(b.sort_order))) ? Number(b.sort_order) : 1e9;
          if (oa !== ob) return oa - ob;
          return (orderHint.get(ea[0]) || 0) - (orderHint.get(eb[0]) || 0);
        });
        return merged.map((e, idx) => Object.assign({}, e[1], { sort_order: idx }));
      }
      return merged.map((e) => e[1]);
    }

    static mergeSnapshotLWW(localState, remoteSnap, rawText) {
      let walVerifiedSrc = null;
      if (remoteSnap && remoteSnap.format === "haozi_wal_backup_v1") {
        const walCheck = HaoziCloudSnapshotSync._verifyWalBackup(remoteSnap, rawText);
        if (!walCheck.ok || !walCheck.verifiedTarget) {
          throw new Error("云端快照校验失败，文件可能已损坏");
        }
        walVerifiedSrc = walCheck.verifiedTarget;
      } else if (!HaoziCloudSnapshotSync.verifySnapshot(remoteSnap, rawText)) {
        throw new Error("云端快照校验失败，文件可能已损坏");
      }
      const loc = localState && typeof localState === "object" ? localState : {};
      let rem;
      if (remoteSnap.format === "haozi_wal_backup_v1") {
        const src = walVerifiedSrc;
        const apState = isPlainObject(src.autopilot_state) ? src.autopilot_state : (isPlainObject(src.autopilot) ? src.autopilot : null);
        const rawTj = src.v980_trade_journal;
        const flatJournal = Array.isArray(rawTj)
          ? rawTj
          : (isPlainObject(rawTj) && Array.isArray(rawTj.items)
            ? rawTj.items
            : (Array.isArray(src.journal) ? src.journal : (Array.isArray(src.trade_journal) ? src.trade_journal : [])));
        const rawWl = Array.isArray(src.watchlist)
          ? src.watchlist
          : (isPlainObject(src.watchlist) && Array.isArray(src.watchlist.items) ? src.watchlist.items : []);
        const rawHoldings = (apState && Array.isArray(apState.holdings))
          ? apState.holdings
          : (Array.isArray(src.holdings) ? src.holdings : []);
        const remTs = HaoziCloudSnapshotSync.parseTs(src.settingsUpdatedAt || src.updated_at || remoteSnap.exportedAt || remoteSnap.exported_at) || 0;
        const remApMeta = {};
        if (apState) {
          const _vn = (v) => v !== null && v !== undefined && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v));
          if (_vn(apState.total_capital) && Number(apState.total_capital) > 0) remApMeta.total_capital = Number(apState.total_capital);
          if (_vn(apState.cash) && Number(apState.cash) >= 0) remApMeta.cash = Number(apState.cash);
          if (_vn(apState.peak_equity) && Number(apState.peak_equity) > 0) remApMeta.peak_equity = Number(apState.peak_equity);
          if (typeof apState.exec_mode === "string" && apState.exec_mode) remApMeta.exec_mode = apState.exec_mode;
          if (_vn(apState.max_slots) && Number(apState.max_slots) >= 1) remApMeta.max_slots = Math.max(1, Math.min(4, Math.round(Number(apState.max_slots))));
          if (typeof apState.u1_profile === "string" && ["elite_4s", "balanced_6s", "strict_fresh", "wide_1500_strict"].includes(apState.u1_profile.trim().toLowerCase())) {
            remApMeta.u1_profile = apState.u1_profile.trim().toLowerCase();
          }
          if (typeof apState.alloc_mode === "string" && ["cash_sweep", "barbell_75_25"].includes(apState.alloc_mode.trim().toLowerCase())) {
            remApMeta.alloc_mode = apState.alloc_mode.trim().toLowerCase();
          }
          if (_vn(apState.cushion_pct)) remApMeta.cushion_pct = Number(apState.cushion_pct);
          if (Array.isArray(apState.trade_history)) remApMeta.trade_history = apState.trade_history.slice();
          remApMeta.updated_at = apState.updated_at || remTs;
        }
        const rawAlerts = Array.isArray(src.priceAlerts)
          ? src.priceAlerts
          : (Array.isArray(src.price_alerts)
            ? src.price_alerts
            : (isPlainObject(src.settings) && Array.isArray(src.settings.price_alerts) ? src.settings.price_alerts : []));
        const rawLiveSim = Array.isArray(src.liveSimTrades)
          ? src.liveSimTrades
          : (Array.isArray(src.live_sim_trades) ? src.live_sim_trades : []);
        rem = {
          watchlist: rawWl,
          holdings: rawHoldings,
          journal: flatJournal,
          liveSimTrades: rawLiveSim,
          autopilotMeta: remApMeta,
          priceAlerts: rawAlerts,
          settings: isPlainObject(src.settings) ? src.settings : {},
          managedPrefs: isPlainObject(src.managedPrefs) ? src.managedPrefs : {},
          tombstones: isPlainObject(src.tombstones) ? src.tombstones : {},
          watchlist_tombstones: (() => {
            const rawTm = isPlainObject(src.watchlist_tombstones)
              ? src.watchlist_tombstones
              : (isPlainObject(src.settings) && isPlainObject(src.settings.lan_watchlist_tombstones) ? src.settings.lan_watchlist_tombstones : {});
            const normTm = {};
            for (const [rk, rv] of Object.entries(rawTm)) {
              const s = String(rk || "").trim();
              if (!s) continue;
              const dk = typeof watchlistDedupKey === "function" ? watchlistDedupKey(s) : s;
              const canon = String(dk || s).trim().toUpperCase();
              const ts = HaoziCloudSnapshotSync.parseTs(rv);
              if (canon && ts > 0 && ts >= HaoziCloudSnapshotSync.parseTs(normTm[canon])) {
                normTm[canon] = rv;
              }
            }
            return normTm;
          })(),
          holdings_tombstones: isPlainObject(src.holdings_tombstones) ? src.holdings_tombstones : (apState && isPlainObject(apState.tombstones) ? apState.tombstones : {}),
          settingsUpdatedAt: remTs,
        };
      } else {
        rem = remoteSnap.payload;
      }
      const remSetTs = HaoziCloudSnapshotSync.parseTs(rem.settingsUpdatedAt || rem.updated_at);
      const locSetTs = HaoziCloudSnapshotSync.parseTs(loc.settingsUpdatedAt || loc.updated_at);
      const _cleanDefined = (obj) => {
        const out = {};
        if (!obj || typeof obj !== "object") return out;
        for (const [k, v] of Object.entries(obj)) {
          if (v !== undefined && v !== null && v !== "") out[k] = v;
        }
        return out;
      };
      const remApTs = HaoziCloudSnapshotSync.parseTs((rem.autopilotMeta && rem.autopilotMeta.updated_at) || rem.settingsUpdatedAt || rem.updated_at);
      const locApTs = HaoziCloudSnapshotSync.parseTs((loc.autopilotMeta && loc.autopilotMeta.updated_at) || loc.settingsUpdatedAt || loc.updated_at);
      const locCleanAp = _cleanDefined(loc.autopilotMeta);
      const remCleanAp = _cleanDefined(rem.autopilotMeta);
      const mergedApMeta = remApTs > locApTs
        ? { ...locCleanAp, ...remCleanAp }
        : { ...remCleanAp, ...locCleanAp };
      const _alertKey = (a) => {
        if (!a || typeof a !== "object") return "";
        if (a.id !== undefined && a.id !== null && String(a.id).trim()) return "id:" + String(a.id).trim();
        const s = String(a.secid || a.code || "").trim();
        const t = String(a.condition || a.condition_type || a.rule_type || a.type || a.direction || a.kind || "").trim();
        const rawP = a.threshold ?? a.target_price ?? a.price;
        const p = (rawP !== undefined && rawP !== null) ? String(rawP) : "";
        return s ? `${watchlistDedupKey(s) || s}:${t}:${p}` : "";
      };
      const _mergeTombObj = (...objs) => {
        const out = {};
        const tsMap = {};
        for (const o of objs) {
          if (!o || typeof o !== "object") continue;
          for (const [k, v] of Object.entries(o)) {
            const ts = HaoziCloudSnapshotSync.parseTs(v);
            if (k && ts > 0 && ts >= (tsMap[k] || 0)) {
              tsMap[k] = ts;
              out[k] = v;
            }
          }
        }
        return out;
      };
      const locTombs = isPlainObject(loc.tombstones) ? loc.tombstones : {};
      const remTombs = isPlainObject(rem.tombstones) ? rem.tombstones : {};
      const mergedWlTombs = _mergeTombObj(locTombs.watchlist, remTombs.watchlist, loc.watchlist_tombstones, rem.watchlist_tombstones);
      const mergedHoldTombs = _mergeTombObj(locTombs.holdings, remTombs.holdings, loc.holdings_tombstones, rem.holdings_tombstones);
      const mergedJournalTombs = _mergeTombObj(locTombs.journal, remTombs.journal);
      const mergedSimTombs = _mergeTombObj(locTombs.liveSimTrades, remTombs.liveSimTrades);
      const mergedAlertTombs = _mergeTombObj(locTombs.priceAlerts, remTombs.priceAlerts);
      const _alertMap = new Map();
      const _ingestAlerts = (arr) => {
        for (const a of (Array.isArray(arr) ? arr : [])) {
          const k = _alertKey(a);
          if (!k) continue;
          const curTs = HaoziCloudSnapshotSync.parseTs(a.updatedAt || a.updated_at || a.created_at);
          const delTs = HaoziCloudSnapshotSync.parseTs(mergedAlertTombs[k]);
          if (delTs > 0 && delTs >= curTs) continue;
          const prev = _alertMap.get(k);
          const prevTs = prev ? HaoziCloudSnapshotSync.parseTs(prev.updatedAt || prev.updated_at || prev.created_at) : -1;
          if (!prev) {
            _alertMap.set(k, { ...a });
          } else if (curTs > prevTs) {
            _alertMap.set(k, { ...a });
          }
        }
      };
      _ingestAlerts(loc.priceAlerts);
      _ingestAlerts(rem.priceAlerts);
      const mergedAlerts = Array.from(_alertMap.values());
      return {
        watchlist: HaoziCloudSnapshotSync.mergeRecordsLWW(loc.watchlist, rem.watchlist, "secid", { preserveOrder: true, tombstones: mergedWlTombs }),
        holdings: HaoziCloudSnapshotSync.mergeRecordsLWW(loc.holdings, rem.holdings, "secid", { preserveOrder: false, tombstones: mergedHoldTombs }),
        journal: HaoziCloudSnapshotSync.mergeRecordsLWW(loc.journal, rem.journal, "trade_id", { tombstones: mergedJournalTombs }),
        liveSimTrades: HaoziCloudSnapshotSync.mergeRecordsLWW(loc.liveSimTrades, rem.liveSimTrades, "id", { tombstones: mergedSimTombs }),
        tombstones: {
          watchlist: mergedWlTombs,
          holdings: mergedHoldTombs,
          journal: mergedJournalTombs,
          liveSimTrades: mergedSimTombs,
          priceAlerts: mergedAlertTombs,
        },
        autopilotMeta: mergedApMeta,
        priceAlerts: mergedAlerts,
        settings: remSetTs > locSetTs
          ? { ...(loc.settings || {}), ...(rem.settings || {}) }
          : { ...(rem.settings || {}), ...(loc.settings || {}) },
        managedPrefs: remSetTs > locSetTs
          ? { ...(loc.managedPrefs || {}), ...(rem.managedPrefs || {}) }
          : { ...(rem.managedPrefs || {}), ...(loc.managedPrefs || {}) },
        settingsUpdatedAt: Math.max(locSetTs, remSetTs),
        mergedAt: Date.now(),
      };
    }
  }

  class HaoziWatchlistGroups {
    constructor(initialGroups) {
      this.defaultGroups = ["全部", "加密", "持仓跟踪", "核心主线", "观察池"];
      this._map = new Map();
      if (initialGroups && typeof initialGroups === "object") {
        for (const [k, v] of Object.entries(initialGroups)) {
          const dk = this._keyOf(k);
          if (dk && typeof v === "string" && v.trim()) this._map.set(dk, v.trim().slice(0, 24));
        }
      }
      this._pinned = new Set();
    }

    _keyOf(secid) {
      const s = String(secid || "").trim();
      if (!s) return "";
      return watchlistDedupKey(s) || s;
    }

    syncFromWatchlist(watchlist) {
      if (!Array.isArray(watchlist)) return;
      const activeKeys = new Set();
      for (const it of watchlist) {
        if (!it || !it.secid) continue;
        const dk = this._keyOf(it.secid);
        if (!dk) continue;
        activeKeys.add(dk);
        if (typeof it.group === "string" && it.group.trim()) {
          this._map.set(dk, it.group.trim().slice(0, 24));
        }
        if (typeof it.pinned === "boolean") {
          if (it.pinned) this._pinned.add(dk);
          else this._pinned.delete(dk);
        }
      }
      for (const k of Array.from(this._map.keys())) {
        if (!activeKeys.has(k)) this._map.delete(k);
      }
      for (const k of Array.from(this._pinned.values())) {
        if (!activeKeys.has(k)) this._pinned.delete(k);
      }
    }

    setGroup(secid, groupName) {
      const dk = this._keyOf(secid);
      const g = String(groupName || "观察池").trim().slice(0, 24);
      if (!dk) return false;
      this._map.set(dk, g);
      return true;
    }

    getGroup(secid, item) {
      if (item && typeof item.group === "string" && item.group.trim()) {
        return item.group.trim().slice(0, 24);
      }
      return this._map.get(this._keyOf(secid)) || "观察池";
    }

    isPinned(secid, item) {
      if (item && typeof item.pinned === "boolean") return item.pinned;
      return this._pinned.has(this._keyOf(secid));
    }

    togglePin(secid) {
      const dk = this._keyOf(secid);
      if (!dk) return false;
      if (this._pinned.has(dk)) { this._pinned.delete(dk); return false; }
      this._pinned.add(dk);
      return true;
    }

    filterAndSort(watchlist, groupName = "全部") {
      const arr = Array.isArray(watchlist) ? watchlist.slice() : [];
      this.syncFromWatchlist(arr);
      const filtered = groupName === "全部"
        ? arr
        : (groupName === "加密"
          ? arr.filter((it) => it && (/^crypto\./i.test(String(it.secid || "")) || String(it.asset_type || "").toLowerCase() === "crypto"))
          : arr.filter((it) => it && this.getGroup(it.secid, it) === groupName));
      const indexed = filtered.map((it, idx) => ({ it, idx }));
      indexed.sort((a, b) => {
        const pa = this.isPinned(a.it && a.it.secid, a.it) ? 1 : 0;
        const pb = this.isPinned(b.it && b.it.secid, b.it) ? 1 : 0;
        if (pa !== pb) return pb - pa;
        const oa = (a.it && a.it.sort_order != null && Number.isFinite(Number(a.it.sort_order))) ? Number(a.it.sort_order) : a.idx;
        const ob = (b.it && b.it.sort_order != null && Number.isFinite(Number(b.it.sort_order))) ? Number(b.it.sort_order) : b.idx;
        if (oa !== ob) return oa - ob;
        return a.idx - b.idx;
      });
      return indexed.map((x) => x.it);
    }
  }

  if (typeof globalThis !== "undefined") {
    globalThis.__v980CloudSync = HaoziCloudSnapshotSync;
    globalThis.__v980WatchGroups = new HaoziWatchlistGroups();
  }

  if (typeof MarketDataService === "function" && !MarketDataService.prototype._v1001OfflineWired) {
    const _origGetKline = MarketDataService.prototype.getKline;
    if (typeof _origGetKline === "function") {
      MarketDataService.prototype.getKline = async function (secid, preferredSource, forceRefresh, ...more) {
        const normSecid = parseSecid(secid).secid || secid;
        const cacheKey = `${preferredSource || "auto"}|${normSecid}`;
        try {
          const data = await _origGetKline.call(this, secid, preferredSource, forceRefresh, ...more);
          if (data && Array.isArray(data.bars) && data.bars.length) {
            const _isAdj = data.adjusted !== false && data.bars.adjusted !== false;
            data.adjusted = _isAdj;
            if (Array.isArray(data.bars.warnings) && !Array.isArray(data.warnings)) data.warnings = data.bars.warnings.slice();
            if (data._freshNetwork === true || _v970OfflineCache.needsWrite(normSecid, data)) {
              if (_isAdj) _v970OfflineCache.put(normSecid, data).catch(() => {});
            }
          }
          return data;
        } catch (err) {
          if (err && err.name === "AbortError") throw err;
          const isForce = Boolean(forceRefresh);
          if (isForce && this.klineCache && this.klineCache.has(cacheKey)) {
            throw err;
          }
          const cached = await _v970OfflineCache.get(normSecid).catch(() => null);
          if (cached && Array.isArray(cached.bars) && cached.bars.length) {
            return cached;
          }
          throw err;
        }
      };
      MarketDataService.prototype._v1001OfflineWired = true;
    }
  }

  if (typeof HaoziLocalBackend === "function" && !HaoziLocalBackend.prototype.runWorkerAnalysis) {
    HaoziLocalBackend.prototype.runWorkerAnalysis = async function (bars, opts = {}) {
      return await _v970QuantWorker.call("analyzeAllModes", { bars, opts });
    };
  }

  if (typeof HaoziLocalBackend === "function" && !HaoziLocalBackend.prototype.analyzeFullWithWorker) {
    HaoziLocalBackend.prototype.analyzeFullWithWorker = async function (bars, mode, params, rangeKey, customStart, customEnd, extraOpts) {
      if (!(this._v1020AnalyzeFullSeqMap instanceof Map)) this._v1020AnalyzeFullSeqMap = new Map();
      const _rawSymKey = (extraOpts && (extraOpts.seqKey || extraOpts.taskKey || extraOpts.code || extraOpts.secid))
        || (Array.isArray(bars) && bars.length && bars[0] && (bars[0].secid || bars[0].code))
        || "";
      let seqKey;
      if (_rawSymKey) {
        seqKey = String(_rawSymKey);
      } else {
        this._v1020AnonSeq = (this._v1020AnonSeq || 0) + 1;
        seqKey = `_anon_${String(mode || "")}_${String(rangeKey || "")}_${this._v1020AnonSeq}`;
      }
      const seq = (this._v1020AnalyzeFullSeqMap.get(seqKey) || 0) + 1;
      if (this._v1020AnalyzeFullSeqMap.has(seqKey)) this._v1020AnalyzeFullSeqMap.delete(seqKey);
      else if (this._v1020AnalyzeFullSeqMap.size >= 256) {
        this._v1020AnalyzeFullSeqMap.delete(this._v1020AnalyzeFullSeqMap.keys().next().value);
      }
      this._v1020AnalyzeFullSeqMap.set(seqKey, seq);
      const Q = (typeof globalThis !== "undefined" && globalThis.HaoziQuant) || Quant;
      if (typeof Worker === "function" && _v970QuantWorker) {
        try {
          const res = await _v970QuantWorker.call("analyzeFull", {
            bars, mode, params, rangeKey, customStart, customEnd, extraOpts, seq,
          }, 15000, { isStale: () => seq !== this._v1020AnalyzeFullSeqMap.get(seqKey) });
          if (seq !== this._v1020AnalyzeFullSeqMap.get(seqKey)) {
            const err = new Error("过期分析任务已取消");
            err.name = "AbortError";
            err.cancelled = true;
            err.stale = true;
            throw err;
          }
          if (res && typeof res === "object") {
            if (res._computedByWorker !== false) res._computedByWorker = true;
            return res;
          }
        } catch (err) {
          if (err && (err.cancelled || err.stale || err.name === "AbortError" || err.isTimeout || err.isInputError || err.name === "RangeError")) throw err;
        }
      }
      if (seq !== this._v1020AnalyzeFullSeqMap.get(seqKey)) {
        const err = new Error("过期分析任务已取消");
        err.name = "AbortError";
        err.cancelled = true;
        err.stale = true;
        throw err;
      }
      const fb = Q.analyzeFull(bars, mode, params, rangeKey, customStart, customEnd, extraOpts);
      if (fb && typeof fb === "object") fb._computedByWorker = false;
      return fb;
    };
  }


  // =========================================================================
  // v18.5.0 S1+S2: Isomorphic 5D Readiness Scorecard & Holdings Risk Shield
  // =========================================================================
  function _v1100BuildReadiness5D(res) {
    if (!res || typeof res !== "object") return null;
    const q = res.quote || {};
    const sig = res.latest || res.signal || {};
    const m = res.metrics || {};
    const bars = Array.isArray(res.bars) ? res.bars : [];
    const lastBar = bars.length ? bars[bars.length - 1] : {};
    const num = (v, d = 0) => {
      if (v === null || v === undefined || v === "" || typeof v === "boolean") return d;
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    };

    const px = num(q.price != null ? q.price : lastBar.close, 0);
    const ma20 = num(lastBar.ma20 != null ? lastBar.ma20 : sig.ma20, 0);
    const ma60 = num(lastBar.ma60 != null ? lastBar.ma60 : sig.ma60, 0);
    const stopPxRaw = sig.stop_price != null ? sig.stop_price : (sig.stop_loss != null ? sig.stop_loss : ((sig.pre_levels && sig.pre_levels.stop_ref != null) ? sig.pre_levels.stop_ref : sig.stop_ref));
    const stopPx = num(stopPxRaw, 0);
    const targetPx = num(sig.target_price != null ? sig.target_price : (sig.take_profit != null ? sig.take_profit : sig.resistance), 0);
    const mdd = Math.abs(num(m.max_drawdown_pct, 18));
    const bhMddRaw = m.benchmark_max_drawdown_pct ?? m.buy_hold_max_drawdown_pct ?? m.bh_max_drawdown_pct;
    const bhMdd = Math.abs(num(bhMddRaw, Math.max(mdd * 1.4, 24)));
    const trades = Math.round(num(m.trades ?? m.trade_count, 0));
    const winRate = (trades === 0 && m.win_rate_pct == null && m.win_rate == null)
      ? 0
      : num(m.win_rate_pct != null ? m.win_rate_pct : m.win_rate, 50);
    const pf = num(m.profit_factor, 1.2);

    const above20 = px > ma20 && ma20 > 0;
    const above60 = px > ma60 && ma60 > 0;
    const bullAlign = ma20 > ma60 && ma60 > 0;
    const trendScore = (above20 && above60 && bullAlign) ? 86 : ((above20 && above60) ? 74 : (above20 ? 60 : (above60 ? 46 : 28)));
    const trendTone = trendScore >= 70 ? "ok" : (trendScore >= 45 ? "warn" : "bad");
    const trendMetric = `${trendScore}分 · ${trendTone === "ok" ? "多头顺势" : (trendTone === "warn" ? "震荡拉锯" : "空头压制")}`;
    const trendDesc = trendTone === "ok"
      ? "现价站稳20日与60日均线上方，处于右侧上升通道"
      : (trendTone === "warn" ? "股价在均线附近反复拉锯，趋势方向尚未完全走强" : "现价位于20日均线下方，短线偏弱，暂不适合左侧抢反弹");

    let rr = Math.max(0.8, Math.min(3.5, pf));
    let rrBreached = false;
    if (px > 0 && stopPx > 0) {
      if (px <= stopPx) {
        rr = 0.2;
        rrBreached = true;
      } else {
        const riskDist = px - stopPx;
        const rewDist = targetPx > px ? (targetPx - px) : Math.max(riskDist * 1.8, px * 0.08);
        rr = Math.max(0.2, Math.min(6.0, rewDist / Math.max(riskDist, 1e-6)));
      }
    }
    rr = Math.round(rr * 10) / 10;
    const rrScore = rrBreached ? 18 : Math.max(18, Math.min(95, Math.round(rr * 34)));
    const rrTone = rrBreached ? "bad" : (rr >= 2.0 ? "ok" : (rr >= 1.3 ? "warn" : "bad"));
    const rrDesc = rrBreached
      ? "现价已跌破止损参考位，赔率极差，严禁逆势接飞刀"
      : (rrTone === "ok"
        ? "潜在盈利空间明显大于止损风险，赔率划算"
        : (rrTone === "warn" ? "盈亏比处于中等水平，建议等回踩支撑再提高赔率" : "当前止损空间偏大而上方空间有限，赔率不划算"));

    const ddScore = trades === 0 ? 50 : Math.max(20, Math.min(95, Math.round(100 - mdd * 2.2)));
    const ddTone = trades === 0 ? "warn" : (mdd <= 15 ? "ok" : (mdd <= 25 ? "warn" : "bad"));
    const ddDesc = trades === 0
      ? `区间内暂无有效成交（一直持仓回撤 -${bhMdd.toFixed(1)}%），抗跌性待观察`
      : (ddTone === "ok"
        ? `策略历史最大回撤受控（一直持仓回撤 -${bhMdd.toFixed(1)}%），抗跌性优秀`
        : (ddTone === "warn" ? `历史回撤中等（-${mdd.toFixed(1)}%），需严守止损纪律控制仓位` : `历史波动回撤偏大（-${mdd.toFixed(1)}%），建议轻仓参与防深套`));

    const sampScore = (trades >= 8 && pf >= 1.4) ? Math.min(94, 72 + Math.min(22, trades)) : (trades >= 4 ? 58 : 34);
    const sampTone = sampScore >= 70 ? "ok" : (sampScore >= 45 ? "warn" : "bad");
    const sampDesc = sampTone === "ok"
      ? "历史触发样本充足且盈亏比扎实，规律具备统计参考价值"
      : (sampTone === "warn" ? "历史交易样本偏少，策略规律仍需结合趋势走势辅助判断" : "区间内有效信号不足4笔，历史胜率参考意义有限");

    const hasMa20 = px > 0 && ma20 > 0;
    const bias20 = hasMa20 ? ((px - ma20) / ma20 * 100) : null;
    let chaseScore, chaseTone, chaseMetric, chaseDesc;
    if (!hasMa20) {
      chaseScore = 50;
      chaseTone = "warn";
      chaseMetric = "缺少20日均线 · 待确认";
      chaseDesc = "暂无有效20日均线数据，无法判断短线乖离是否过热";
    } else if (bias20 < -10) {
      chaseScore = 38;
      chaseTone = "bad";
      chaseMetric = `乖离 ${bias20.toFixed(1)}% · 弱势深跌`;
      chaseDesc = "现价大幅低于20日均线，处于弱势下跌通道，切勿当作安全买点盲目抄底";
    } else if (bias20 <= 8) {
      chaseScore = Math.max(65, Math.min(92, Math.round(86 - Math.max(0, bias20) * 2)));
      chaseTone = "ok";
      chaseMetric = `乖离 ${bias20 >= 0 ? "+" : ""}${bias20.toFixed(1)}% · 安全`;
      chaseDesc = "现价贴近20日均线，没有短线透支拉升，不属于追高位置";
    } else if (bias20 <= 15) {
      chaseScore = 54;
      chaseTone = "warn";
      chaseMetric = `乖离 +${bias20.toFixed(1)}% · 偏高`;
      chaseDesc = "短线已偏离20日均线较多，直接追买容易遇回调洗盘";
    } else {
      chaseScore = 26;
      chaseTone = "bad";
      chaseMetric = `乖离 +${bias20.toFixed(1)}% · 过热`;
      chaseDesc = "短期乖离过高存在透支风险，严禁情绪化追高";
    }

    const items = [
      { key: "trend", question: "1. 趋势顺不顺", score: trendScore, tone: trendTone, metric: trendMetric, desc: trendDesc },
      { key: "rr", question: "2. 历史赔率划不划算", score: rrScore, tone: rrTone, metric: `亏1赚${rr.toFixed(1)}`, desc: rrDesc },
      { key: "drawdown", question: "3. 抗跌顶不顶得住", score: ddScore, tone: ddTone, metric: `-${mdd.toFixed(1)}%`, desc: ddDesc },
      { key: "sample", question: "4. 历史规律靠不靠谱", score: sampScore, tone: sampTone, metric: `${trades}笔 · 胜率${Math.round(winRate)}%`, desc: sampDesc },
      { key: "chase", question: "5. 现在买算不算追高", score: chaseScore, tone: chaseTone, metric: chaseMetric, desc: chaseDesc },
    ];
    const overall = Math.round(trendScore * 0.28 + rrScore * 0.22 + ddScore * 0.18 + sampScore * 0.14 + chaseScore * 0.18);
    const warnCount = items.filter((it) => it.tone !== "ok").length;
    const badCount = items.filter((it) => it.tone === "bad").length;
    const vTone = (overall >= 72 && badCount === 0) ? "buy" : ((overall >= 52 && badCount <= 1) ? "warn" : "bad");
    const vLabel = vTone === "buy" ? "适合介入" : (vTone === "warn" ? "轻仓试探" : "暂缓观望");
    return { overall_score: overall, verdict_tone: vTone, verdict_label: vLabel, warn_count: warnCount, items };
  }

  function _v1100BuildHoldingsShield(monStatus, apState) {
    const items = [];
    let portfolioDdPct = 0;
    const brakeLimitPct = -12.0;
    try {
      let ap = (apState && typeof apState === "object") ? apState : null;
      if (!ap && typeof window !== "undefined" && window.HaoziBackend && window.HaoziBackend._apState) {
        ap = window.HaoziBackend._apState;
      }
      if (!ap && typeof localStorage !== "undefined") {
        try {
          const raw = localStorage.getItem("hz_autopilot_state_v1") || localStorage.getItem("autopilot_state");
          if (raw) ap = JSON.parse(raw);
        } catch (_) {}
      }
      const holds = Array.isArray(ap && ap.holdings) ? ap.holdings.slice() : [];
      const stMap = {};
      ((monStatus && monStatus.states) || []).forEach((r) => {
        if (r && r.secid) stMap[String(r.secid)] = r;
        if (r && r.code) stMap[String(r.code)] = r;
      });
      let holdingsMktVal = 0;
      holds.forEach((h) => {
        if (!h) return;
        const shares = Number(h.shares || h.qty || 0);
        if (!(shares > 0)) return;
        const secid = String(h.secid || "");
        const code = String(h.code || (secid.includes(".") ? secid.split(".").pop() : secid));
        const ref = stMap[secid] || stMap[code] || {};
        const cost = Number(h.entry_price || h.cost_price || h.avg_cost || h.cost || 0);
        const rawLivePx = Number(ref.price || h.last_price || 0);
        const hasLivePx = Number.isFinite(rawLivePx) && rawLivePx > 0;
        const px = hasLivePx ? rawLivePx : (cost > 0 ? cost : 0);
        const fx = toPosNum(h.fx_rate, fxRateToCny(currencyOfSecid(secid || code)));
        holdingsMktVal += shares * px * fx;
        const stopPx = Number(h.stop_price || ref.stop_price || (cost > 0 ? cost * 0.93 : 0));
        const pnlPct = (hasLivePx && cost > 0) ? Math.round(((px - cost) / cost * 100) * 100) / 100 : 0;
        let distPct = null;
        let riskLevel = "unknown";
        let note = "暂无实时报价，请联网刷新后复核止损安全垫";
        const quoteStale = !hasLivePx;
        if (hasLivePx) {
          if (!(stopPx > 0)) {
            distPct = null;
            riskLevel = "unknown";
            note = "止损位待设定，止损距待计算";
          } else {
            distPct = Math.round(((px - stopPx) / px * 100) * 100) / 100;
            riskLevel = "safe";
            note = "安全垫充足：安心持有让趋势利润奔跑";
            if (distPct <= 0) { riskLevel = "danger"; note = "已触及或跌破硬止损线，需立即执行离场纪律"; }
            else if (distPct <= 2.5) { riskLevel = "danger"; note = "高危警戒：现价贴近止损位，盯紧收盘防破位"; }
            else if (distPct <= 6.0) { riskLevel = "warn"; note = "常规跟踪：距止损尚有缓冲，保持正常观察"; }
          }
        }
        items.push({
          secid: secid || ref.secid || "",
          code,
          name: String(h.name || ref.name || code),
          shares: /^crypto\./i.test(secid || ref.secid || "") ? (Math.round(shares * 1e6) / 1e6) : Math.round(shares),
          cost_price: (() => { const a = Math.abs(cost); const p = (a > 0 && a < 0.01) ? 1e6 : ((a > 0 && a < 1) ? 1e4 : 1000); return Math.round(cost * p) / p; })(),
          price: (() => { const a = Math.abs(px); const p = (a > 0 && a < 0.01) ? 1e6 : ((a > 0 && a < 1) ? 1e4 : 1000); return Math.round(px * p) / p; })(),
          stop_price: (() => { const a = Math.abs(stopPx); const p = (a > 0 && a < 0.01) ? 1e6 : ((a > 0 && a < 1) ? 1e4 : 1000); return Math.round(stopPx * p) / p; })(),
          pnl_pct: pnlPct,
          dist_to_stop_pct: distPct,
          quote_stale: quoteStale,
          risk_level: riskLevel,
          status_note: note,
        });
      });
      const cashVal = (ap && ap.cash != null && Number.isFinite(Number(ap.cash))) ? Number(ap.cash) : null;
      const curEq = cashVal !== null ? (cashVal + holdingsMktVal) : Number((ap && (ap.current_equity || ap.total_capital)) || 0);
      const peakEq = Number((ap && (ap.peak_equity || ap.total_capital)) || 0);
      if (peakEq > 0 && curEq > 0) {
        portfolioDdPct = Math.round(Math.min(0, (curEq - peakEq) / peakEq * 100) * 100) / 100;
      }
      items.sort((a, b) => (a.dist_to_stop_pct == null ? 9999 : a.dist_to_stop_pct) - (b.dist_to_stop_pct == null ? 9999 : b.dist_to_stop_pct));
    } catch (_) {}
    return {
      portfolio_dd_pct: portfolioDdPct,
      brake_limit_pct: brakeLimitPct,
      danger_count: items.filter((x) => x.risk_level === "danger").length,
      holdings: items,
    };
  }

    return {
      HaoziQuantWorkerClient,
      HaoziOfflineKlineCache,
      HaoziCloudSnapshotSync,
      HaoziWatchlistGroups,
      _v1100BuildReadiness5D,
      _v1100BuildHoldingsShield,
      _v970QuantWorker,
      _v970OfflineCache,
    };
  }

  root.createHaoziSyncKit = createHaoziSyncKit;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { createHaoziSyncKit };
  }
})(typeof window !== "undefined" ? window : globalThis);
