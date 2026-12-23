/* ============================================================================
 * @MODULE: ios_bridge.js — Haozi Money Helper v25.3.1 WKWebView Swift 原生桥接契约层
 * @RESPONSIBILITY:
 *   1. 封装 JS <-> Swift（WKScriptMessageHandler）异步 RPC 通信与超时/取消（AbortSignal）管理。
 *   2. 暴露核心原生能力：httpFetch/httpCancel、按 Key 串行化持久化 storageGet/storageSet、
 *      系统分享导出 shareFile（UIActivityViewController）及局域网发现 discoverLanPeers。
 * @DO_NOT_DELETE:
 *   - storageChains 按 Key 串行写入队列是防止异步竞态覆盖持仓账本的核心锁，严禁改为并发直写。
 *   - shareFile 是 64MB CSV 与 Base Pack 导出的原生通道，必须维持 filename/content 契约与回退语义。
 *   - httpFetch 绑定 AbortSignal -> Swift httpCancel，防止切页后残留网络请求拖垮连接池。
 *   - Build Gate 红线：严禁使用全局子树监听。
 * @TROUBLESHOOTING:
 *   - 原生接口调用超时（Timeout）：核查 Swift 端是否注册对应 messageHandler 并回传 callId。
 *   - 存储写入偶发回滚：检查 storageChains 队列清理与 localStorage 回退回填路径。
 *   - shareFile 调起失败：确认 Swift 端临时文件目录权限与大字符串传输限制。
 * ============================================================================ */
/**
 * 浩子搞钱助手 iOS v25.3.1 — Native Swift <-> JS Bridge
 * Features:
 *  - AbortSignal cancellation wired to Swift URLSessionDataTask (`httpCancel`)
 *  - Per-key serialized storage write queue + localStorage fallback & backfill
 *  - Native foreground-visible notifications, Taptic haptics, and UIActivityViewController shareFile
 */
(function (root) {
  "use strict";

  const pending = new Map();
  const storageChains = new Map();
  let nextCallId = 1;

  function hasNativeHandler() {
    return (
      typeof window !== "undefined" &&
      window.webkit &&
      window.webkit.messageHandlers &&
      window.webkit.messageHandlers.haoziNative
    );
  }

  function makeAbortError() {
    if (typeof DOMException !== "undefined") {
      return new DOMException("The operation was aborted.", "AbortError");
    }
    const e = new Error("The operation was aborted.");
    e.name = "AbortError";
    return e;
  }

  function resetBridge(reason) {
    const msg = reason ? String(reason) : "BRIDGE_RESET";
    const entries = Array.from(pending.entries());
    pending.clear();
    for (const [key, entry] of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.cleanup) {
        try { entry.cleanup(); } catch (_) {}
      }
      if ((entry.action === "httpFetch" || entry.action === "yahooQuote") && hasNativeHandler()) {
        try {
          window.webkit.messageHandlers.haoziNative.postMessage({
            callId: 0,
            action: "httpCancel",
            payload: { targetCallId: entry.callId != null ? entry.callId : Number(key) },
          });
        } catch (_) {}
      }
      try {
        const err = new Error(msg);
        err.code = "BRIDGE_RESET";
        entry.reject(err);
      } catch (_) {}
    }
  }

  if (typeof window !== "undefined") {
    window.__haoziResetBridge = resetBridge;
    if (window.addEventListener) {
      window.addEventListener("pagehide", function () {
        resetBridge("PAGE_UNLOAD");
      });
    }
    window.__haoziResolve = function (callId, payload) {
      const key = String(callId);
      const entry = pending.get(key);
      if (!entry) return;
      pending.delete(key);
      if (entry.timer) clearTimeout(entry.timer);
      try {
        if (entry.cleanup) entry.cleanup();
      } catch (_) {
        // Ignore cleanup errors so Promise always settles
      } finally {
        if (payload && payload.__bridgeError) {
          const bErr = new Error(String(payload.__bridgeError));
          const bCode = payload.__bridgeCode != null ? String(payload.__bridgeCode).trim() : "";
          if (bCode) {
            bErr.code = bCode;
            bErr.__bridgeCode = bCode;
          }
          entry.reject(bErr);
        } else {
          entry.resolve(payload);
        }
      }
    };
  }

  function invokeNative(action, payload, timeoutMs, signal) {
    if (!hasNativeHandler()) {
      const e = new Error("NATIVE_UNAVAILABLE");
      e.code = "NATIVE_UNAVAILABLE";
      return Promise.reject(e);
    }
    if (signal && signal.aborted) {
      return Promise.reject(makeAbortError());
    }
    const callId = nextCallId++;
    const callKey = String(callId);
    const rawMs = (timeoutMs !== undefined && timeoutMs !== null && timeoutMs !== "") ? Number(timeoutMs) : 25000;
    const ms = Number.isFinite(rawMs) ? Math.max(2000, Math.min(125000, rawMs)) : 25000;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pending.has(callKey)) return;
        pending.delete(callKey);
        clearTimeout(timer);
        if (action === "httpFetch" || action === "yahooQuote") {
          try {
            window.webkit.messageHandlers.haoziNative.postMessage({
              callId: 0,
              action: "httpCancel",
              payload: { targetCallId: callId },
            });
          } catch (_) {}
        }
        reject(makeAbortError());
      };

      const cleanup = () => {
        if (signal && signal.removeEventListener) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const timer = setTimeout(() => {
        if (!pending.has(callKey)) return;
        pending.delete(callKey);
        try { cleanup(); } catch (_) {}
        if (action === "httpFetch" || action === "yahooQuote") {
          try {
            window.webkit.messageHandlers.haoziNative.postMessage({
              callId: 0,
              action: "httpCancel",
              payload: { targetCallId: callId },
            });
          } catch (_) {}
        }
        const tErr = new Error(`iOS原生调用超时 (${action})`);
        tErr.code = "BRIDGE_TIMEOUT";
        reject(tErr);
      }, ms);

      if (signal && signal.addEventListener) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      pending.set(callKey, { resolve, reject, timer, cleanup, action, callId });
      try {
        window.webkit.messageHandlers.haoziNative.postMessage({
          callId,
          action,
          payload: payload || {},
        });
      } catch (err) {
        clearTimeout(timer);
        try { cleanup(); } catch (_) {}
        pending.delete(callKey);
        reject(err);
      }
    });
  }

  const LS_PREFIX = "haozi_ios_";
  const LS_DIRTY_PREFIX = "__hz_ls_dirty_";
  const LS_DELETED_PREFIX = "__hz_ls_deleted_";
  const memStore = new Map();
  const dirtyStore = new Map();
  const deletedStore = new Set();
  const quotaDegraded = new Set();

  function _markDirty(key, ts) {
    const stamp = Number(ts) > 0 ? Number(ts) : Date.now();
    dirtyStore.set(key, stamp);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(LS_DIRTY_PREFIX + key, String(stamp));
      }
    } catch (_) {}
  }

  function _getDirtyTs(key) {
    const memTs = dirtyStore.get(key);
    if (Number.isFinite(memTs) && memTs > 0) return memTs;
    try {
      if (typeof localStorage !== "undefined") {
        const raw = localStorage.getItem(LS_DIRTY_PREFIX + key);
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
          dirtyStore.set(key, parsed);
          return parsed;
        }
      }
    } catch (_) {}
    return 0;
  }

  function _clearDirty(key) {
    dirtyStore.delete(key);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(LS_DIRTY_PREFIX + key);
      }
    } catch (_) {}
  }

  function _markDeleted(key) {
    deletedStore.add(key);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(LS_DELETED_PREFIX + key, "1");
      }
    } catch (_) {}
  }

  function _isDeleted(key) {
    if (deletedStore.has(key)) return true;
    try {
      if (typeof localStorage !== "undefined" && localStorage.getItem(LS_DELETED_PREFIX + key) === "1") {
        deletedStore.add(key);
        return true;
      }
    } catch (_) {}
    return false;
  }

  function _clearDeleted(key) {
    deletedStore.delete(key);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(LS_DELETED_PREFIX + key);
      }
    } catch (_) {}
  }

  function _lsGet(key) {
    if (quotaDegraded.has(key) && memStore.has(key)) return memStore.get(key);
    try {
      if (typeof localStorage !== "undefined") {
        const v = localStorage.getItem(LS_PREFIX + key);
        if (v !== null) return v;
      }
    } catch (_) {}
    return memStore.has(key) ? memStore.get(key) : null;
  }

  function _lsSet(key, val, forceFallback) {
    const nativeMode = hasNativeHandler();
    if (nativeMode && !forceFallback) return true; // Native mode persists to iOS Application Support; avoid 5MB localStorage double-write
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(LS_PREFIX + key, val);
        quotaDegraded.delete(key);
        memStore.set(key, val);
        return true;
      }
    } catch (_) {
      quotaDegraded.add(key);
      // v25.3.1 #02: Never remove the last durable localStorage copy on QuotaExceededError.
      memStore.set(key, val);
      return false;
    }
    memStore.set(key, val);
    return true;
  }

  function _lsRemove(key) {
    memStore.delete(key);
    quotaDegraded.delete(key);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(LS_PREFIX + key);
      }
    } catch (_) {}
  }

  function serializeStorage(key, fn) {
    const prev = storageChains.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    storageChains.set(key, tail);
    tail.finally(() => {
      if (storageChains.get(key) === tail) {
        storageChains.delete(key);
      }
    });
    return next;
  }

  let _customHttpFetcher = null;

  const HaoziNative = {
    isNative: hasNativeHandler,
    resetBridge: resetBridge,

    clearMemoryCache() {
      const nativeMode = hasNativeHandler();
      for (const k of Array.from(memStore.keys())) {
        if (!nativeMode && quotaDegraded.has(k)) continue;
        if (!dirtyStore.has(k) && _getDirtyTs(k) === 0) memStore.delete(k);
      }
      if (nativeMode) {
        for (const k of Array.from(quotaDegraded.values())) {
          if (!dirtyStore.has(k) && _getDirtyTs(k) === 0) quotaDegraded.delete(k);
        }
      }
    },

    setCustomHttpFetcher(fn) {
      _customHttpFetcher = fn;
    },

    // [DO_NOT_DELETE] 原生 Swift URLSession 代理请求（绕过 WKWebView CORS 限制并支持 AbortSignal -> httpCancel 取消）
    // [CONTRACT] 返回 { ok, status, text, headers } 标准结构，供 5 源引擎与局域网同步共同依赖
    async httpFetch(url, opts) {
      const o = opts || {};
      const signal = o.signal || null;
      if (signal && signal.aborted) throw makeAbortError();

      const normHeaders = {};
      if (o.headers) {
        if ((typeof Headers !== "undefined" && o.headers instanceof Headers) || (typeof o.headers.forEach === "function" && typeof o.headers.get === "function")) {
          o.headers.forEach((v, k) => { normHeaders[String(k)] = String(v); });
        } else if (Array.isArray(o.headers)) {
          for (const pair of o.headers) {
            if (Array.isArray(pair) && pair.length >= 2) normHeaders[String(pair[0])] = String(pair[1]);
          }
        } else if (typeof o.headers === "object") {
          for (const [k, v] of Object.entries(o.headers)) {
            if (v !== undefined && v !== null) normHeaders[k] = String(v);
          }
        }
      }
      const rawTimeout = (o.timeoutMs !== undefined && o.timeoutMs !== null && o.timeoutMs !== "") ? Number(o.timeoutMs) : 10000;
      const safeTimeoutMs = Number.isFinite(rawTimeout) ? Math.max(o.allowLanSync ? 800 : 2000, Math.min(120000, rawTimeout)) : 10000;

      const req = {
        url: String(url),
        method: String(o.method || "GET").toUpperCase(),
        headers: normHeaders,
        body: o.body != null ? String(o.body) : null,
        timeoutMs: safeTimeoutMs,
        encoding: String(o.encoding || "auto"),
        allowLanSync: !!o.allowLanSync,
        priority: o.priority ? String(o.priority) : null,
      };

      if (_customHttpFetcher) {
        if (signal) {
          let onAbort = null;
          const abortP = new Promise((_, reject) => {
            onAbort = () => reject(makeAbortError());
            signal.addEventListener("abort", onAbort, { once: true });
          });
          try {
            return await Promise.race([
              Promise.resolve().then(() => _customHttpFetcher(req)),
              abortP,
            ]);
          } finally {
            if (onAbort && signal.removeEventListener) {
              signal.removeEventListener("abort", onAbort);
            }
          }
        }
        return await _customHttpFetcher(req);
      }
      if (hasNativeHandler()) {
        return await invokeNative("httpFetch", req, req.timeoutMs + 4000, signal);
      }

      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      let timedOut = false;
      const t = ctrl ? setTimeout(() => { timedOut = true; ctrl.abort(); }, req.timeoutMs) : null;
      const onOuterAbort = () => ctrl && ctrl.abort();
      if (signal && signal.addEventListener) signal.addEventListener("abort", onOuterAbort, { once: true });
      try {
        let res, buf;
        try {
          res = await (root.__origFetch || fetch)(req.url, {
            method: req.method,
            headers: req.headers,
            body: req.body,
            signal: ctrl ? ctrl.signal : undefined,
          });
          buf = await res.arrayBuffer();
        } catch (ferr) {
          if (timedOut && !(signal && signal.aborted)) {
            const te = new Error("HTTP_TIMEOUT");
            te.code = "HTTP_TIMEOUT";
            throw te;
          }
          if (ferr && !ferr.code && ferr.name !== "AbortError") {
            if (typeof navigator !== "undefined" && navigator.onLine === false) {
              ferr.code = "NETWORK_OFFLINE";
            }
          }
          throw ferr;
        }
        const bytes = new Uint8Array(buf);
        const ct = (res.headers && res.headers.get && res.headers.get("content-type")) || "";
        let enc = req.encoding;
        if (enc === "auto") {
          enc = /gbk|gb2312|gb18030/i.test(ct) ? "gb18030" : "utf-8";
        }
        let text = "";
        try {
          text = new TextDecoder(enc, { fatal: false }).decode(bytes);
        } catch (_) {
          text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        }
        const headersObj = {};
        if (res.headers && res.headers.forEach) {
          res.headers.forEach((v, k) => {
            headersObj[k.toLowerCase()] = v;
          });
        }
        return { ok: res.ok, status: res.status, text, headers: headersObj };
      } finally {
        if (t) clearTimeout(t);
        if (signal && signal.removeEventListener) signal.removeEventListener("abort", onOuterAbort);
      }
    },

    // [DO_NOT_DELETE] 原生持久化读写入口（配合 storageChains 按 Key 串行队列 + localStorage 双重回退防丢数）
    async storageGet(key) {
      const k = String(key);
      return serializeStorage(k, async () => {
        if (hasNativeHandler()) {
          if (_isDeleted(k)) {
            try {
              await invokeNative("storageRemove", { key: k }, 5000);
              _clearDeleted(k);
            } catch (_) {}
            return null;
          }
          const dirtyTs = _getDirtyTs(k);
          if (dirtyTs > 0) {
            const localLatest = _lsGet(k);
            if (localLatest !== null) {
              try {
                await invokeNative("storageSet", { key: k, value: localLatest }, 5000);
                if (_getDirtyTs(k) === dirtyTs) {
                  _clearDirty(k);
                  _lsRemove(k);
                }
              } catch (_) {}
              return localLatest;
            }
            _clearDirty(k);
          }
          let nativeErr = null;
          try {
            const r = await invokeNative("storageGet", { key: k }, 5000);
            if (r && typeof r.value === "string") return r.value;
          } catch (err) {
            nativeErr = err;
          }
          const fallback = _lsGet(k);
          if (fallback !== null) {
            try {
              await invokeNative("storageSet", { key: k, value: fallback }, 5000);
              _clearDirty(k);
              _lsRemove(k);
            } catch (_) {}
            return fallback;
          }
          if (nativeErr) {
            throw (nativeErr instanceof Error ? nativeErr : new Error(String(nativeErr || "native storageGet failed")));
          }
          return null;
        }
        return _lsGet(k);
      });
    },

    async storageSet(key, value) {
      const k = String(key);
      if (value === undefined) {
        return this.storageRemove(k);
      }
      const str = typeof value === "string" ? value : JSON.stringify(value);
      return serializeStorage(k, async () => {
        _clearDeleted(k);
        if (hasNativeHandler()) {
          try {
            await invokeNative("storageSet", { key: k, value: str }, 6000);
            _clearDirty(k);
            _lsRemove(k);
            return true;
          } catch (_) {
            const persisted = _lsSet(k, str, true);
            if (persisted) _markDirty(k, Date.now());
            return Boolean(persisted);
          }
        }
        return Boolean(_lsSet(k, str));
      });
    },

    async setTheme(themeOrOpts) {
      if (hasNativeHandler()) {
        try {
          let payload;
          if (themeOrOpts && typeof themeOrOpts === "object") {
            payload = {
              theme: String(themeOrOpts.theme || "dark"),
              scheme: themeOrOpts.scheme != null ? String(themeOrOpts.scheme) : "",
              bgHex: themeOrOpts.bgHex != null ? String(themeOrOpts.bgHex) : "",
              ...(themeOrOpts.accentHex != null ? { accentHex: String(themeOrOpts.accentHex) } : {}),
              oled: !!themeOrOpts.oled,
            };
          } else {
            payload = { theme: String(themeOrOpts || "dark") };
          }
          await invokeNative("setTheme", payload, 3000);
          return true;
        } catch (_) {}
      }
      return false;
    },

    async storageRemove(key) {
      const k = String(key);
      return serializeStorage(k, async () => {
        _clearDirty(k);
        _lsRemove(k);
        if (hasNativeHandler()) {
          try {
            await invokeNative("storageRemove", { key: k }, 5000);
            _clearDeleted(k);
            return true;
          } catch (_) {
            _markDeleted(k);
            return false;
          }
        }
        _clearDeleted(k);
        return true;
      });
    },

    async notify(title, body, opts) {
      if (hasNativeHandler()) {
        try {
          const urgent = !!(opts && opts.urgent);
          const identifier = (opts && opts.identifier) ? String(opts.identifier).slice(0, 128) : "";
          const payload = { title: String(title || "浩子搞钱助手"), body: String(body || ""), urgent };
          if (identifier) payload.identifier = identifier;
          const res = await invokeNative("notify", payload, 60000);
          if (res && typeof res === "object") {
            return Object.assign({ ok: !res.denied, denied: !!res.denied }, res);
          }
          return { ok: !!res, denied: false };
        } catch (err) {
          return { ok: false, denied: false, error: err && err.message ? err.message : "NOTIFY_FAILED" };
        }
      }
      return { ok: false, denied: false };
    },

    // [DO_NOT_DELETE] 原生 UIActivityViewController 文件分享桥接：专供 64MB CSV 与 Base Pack JSON 导出使用
    // [TROUBLESHOOTING] 若返回超时（15s），检查导出内容体积或 Swift 端临时文件落盘日志
    async shareFile(filename, content) {
      const safeName = (filename !== undefined && filename !== null && String(filename).trim()) ? String(filename).trim() : "export.txt";
      const safeContent = (content !== undefined && content !== null) ? String(content) : "";
      if (hasNativeHandler()) {
        try {
          const res = await invokeNative("shareFile", { filename: safeName, content: safeContent }, 15000);
          if (res && typeof res === "object") return res;
          return { ok: !!res };
        } catch (err) {
          return { ok: false, error: err && err.message ? err.message : "SHARE_FAILED" };
        }
      }
      return { ok: false, error: "仅在 iOS App 内支持系统分享导出" };
    },

    haptic(style) {
      if (hasNativeHandler()) {
        try {
          window.webkit.messageHandlers.haoziNative.postMessage({
            callId: 0,
            action: "haptic",
            payload: { style: String(style || "light") },
          });
        } catch (_) {}
      }
    },

    async biometricAuth(reason) {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("biometricAuth", { reason: String(reason || "") }, 20000);
        } catch (err) {
          return { ok: false, error: String(err && err.message ? err.message : err) };
        }
      }
      return { ok: false, biometryType: "web-fallback", error: "仅原生 iOS 设备支持生物识别验证" };
    },

    // [CONTRACT] 原生 Bonjour / 局域网扫描桥接，返回局域网内可用的桌面端节点列表
    async discoverLanPeers(timeoutMs = 2220) {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("discoverLanPeers", { timeoutMs: Number(timeoutMs) || 2220 }, Math.max(4000, (Number(timeoutMs) || 2220) + 1540));
        } catch (err) {
          return { ok: false, peers: [], error: String(err && err.message ? err.message : err) };
        }
      }
      return { ok: true, serviceType: "_haozi._tcp", peers: [] };
    },

    async setOrientation(mode = "auto") {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("setOrientation", { mode: String(mode || "auto") }, 3000);
        } catch (_) {}
      }
      return { ok: true, mode: String(mode || "auto"), fallback: true };
    },

    async syncWidgetSnapshot(snap) {
      if (hasNativeHandler()) {
        try { return await invokeNative("syncWidgetSnapshot", snap || {}, 3000); } catch (_) {}
      }
      return { ok: true, fallback: true };
    },

    async startLiveActivity(params) {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("startLiveActivity", params || {}, 5000);
        } catch (err) {
          return {
            ok: false,
            code: (err && (err.code || err.__bridgeCode)) ? String(err.code || err.__bridgeCode) : "LIVE_ACTIVITY_ERROR",
            error: String((err && err.message) || err || "灵动岛启动失败"),
          };
        }
      }
      return { ok: false, code: "NATIVE_UNAVAILABLE", error: "仅原生 iOS 设备支持灵动岛" };
    },

    async updateLiveActivity(payload) {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("updateLiveActivity", payload || {}, 5000);
        } catch (err) {
          return {
            ok: false,
            code: (err && (err.code || err.__bridgeCode)) ? String(err.code || err.__bridgeCode) : "LIVE_ACTIVITY_ERROR",
            error: String((err && err.message) || err || "灵动岛更新失败"),
          };
        }
      }
      return { ok: false, code: "NATIVE_UNAVAILABLE", error: "仅原生 iOS 设备支持灵动岛" };
    },

    async endLiveActivity(params) {
      if (hasNativeHandler()) {
        try {
          const payload = (params && typeof params === "object") ? params : {};
          return await invokeNative("endLiveActivity", payload, 5000);
        } catch (err) {
          return {
            ok: false,
            code: (err && (err.code || err.__bridgeCode)) ? String(err.code || err.__bridgeCode) : "LIVE_ACTIVITY_ERROR",
            error: String((err && err.message) || err || "灵动岛结束失败"),
          };
        }
      }
      return { ok: true, endedCount: 0, fallback: true };
    },

    async getLiveActivityStatus() {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("getLiveActivityStatus", {}, 3000);
        } catch (err) {
          return {
            ok: false,
            active: false,
            code: (err && (err.code || err.__bridgeCode)) ? String(err.code || err.__bridgeCode) : "LIVE_ACTIVITY_ERROR",
            error: String((err && err.message) || err || "获取灵动岛状态失败"),
          };
        }
      }
      return { ok: false, active: false, supported: false, code: "NATIVE_UNAVAILABLE", error: "仅原生 iOS 设备支持灵动岛", fallback: true };
    },

    async openAppSettings() {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("openAppSettings", {}, 3000);
        } catch (err) {
          return {
            ok: false,
            code: (err && (err.code || err.__bridgeCode)) ? String(err.code || err.__bridgeCode) : "OPEN_SETTINGS_ERROR",
            error: String((err && err.message) || err || "打开系统设置失败"),
          };
        }
      }
      return { ok: false, code: "NATIVE_UNAVAILABLE", error: "仅原生 iOS 设备支持跳转系统设置", fallback: true };
    },

    async scheduleBgRefresh(enabled = true) {
      const en = enabled !== false;
      if (hasNativeHandler()) {
        try { return await invokeNative("scheduleBgRefresh", { enabled: en }, 3000); } catch (err) { return { ok: false, enabled: false, error: String((err && err.message) || err || "BG_REFRESH_FAILED") }; }
      }
      return { ok: true, enabled: en, fallback: true };
    },

    async yahooQuote(symbol, timeoutMs = 8000, signal = null) {
      let ms = timeoutMs;
      let sig = signal;
      if (timeoutMs && typeof timeoutMs === "object") {
        ms = timeoutMs.timeoutMs != null ? timeoutMs.timeoutMs : 8000;
        sig = timeoutMs.signal || signal || null;
      }
      if (sig && sig.aborted) throw makeAbortError();
      if (hasNativeHandler()) {
        try {
          return await invokeNative("yahooQuote", { symbol: String(symbol || "") }, ms, sig);
        } catch (err) {
          if (err && (err.name === "AbortError" || err.code === "ABORT_ERR")) throw err;
          return { ok: false, status: 0, text: "", error: String((err && err.message) || err || "YAHOO_QUOTE_FAILED") };
        }
      }
      return { ok: false, status: 0, text: "", fallback: true };
    },

    async appInfo() {
      if (hasNativeHandler()) {
        try {
          return await invokeNative("appInfo", {}, 3000);
        } catch (_) {}
      }
      return {
        platform: "ios-web",
        model: "iPhone",
        systemVersion: "18.0",
        appVersion: ((window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0") + "-iOS",
      };
    },
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HaoziNative;
  } else {
    root.HaoziNative = HaoziNative;
  }
})(typeof window !== "undefined" ? window : globalThis);
