/* ============================================================================
 * @MODULE: ios_diag_ring.js — Haozi Money Helper v25.3.1 结构化诊断环形缓冲区
 * @RESPONSIBILITY:
 *   1. 替代关键路径上的静默 catch，以有界容量（120 条）记录结构化错误与告警上下文。
 *   2. 提供 5 秒去重窗口（DEDUPE_WINDOW_MS）与文本脱敏截断，避免异常风暴耗尽内存。
 * @DO_NOT_DELETE:
 *   - MAX_ENTRIES（120）与 DEDUPE_WINDOW_MS（5000）为内存安全上限，严禁改为无界数组。
 *   - sanitizeText 防止异常堆栈中的超长响应体污染诊断面板或导出日志。
 *   - Build Gate 红线：严禁使用全局子树监听。
 * @TROUBLESHOOTING:
 *   - 诊断面板缺失最新报错：检查是否命中 5 秒同特征去重窗口，或调用方未接入 HaoziDiagRing.record。
 *   - 日志文本被截断：确认 sanitizeText 的 maxLen 参数是否符合排查需要。
 * ============================================================================ */
/**
 * 浩子搞钱助手 iOS — Structured Diagnostic Ring Buffer (v25.3.1)
 * Replaces silent catch blocks on critical paths with bounded, deduplicated observability.
 */
(function (root) {
  "use strict";

  const MAX_ENTRIES = 120;
  const DEDUPE_WINDOW_MS = 5000;
  const DEDUPE_SCAN_LIMIT = 16;
  const LEVEL_RANK = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, FATAL: 4 };
  const ring = [];

  function sanitizeText(val, maxLen) {
    let s = String(val === undefined || val === null ? "" : val).replace(/\s+/g, " ").trim();
    s = s.replace(/(token|key|secret|password|authorization|webhook)\s*[:=]\s*[^&\s,;}"']+/gi, "$1=[REDACTED]");
    s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]");
    s = s.replace(/("(?:token|key|secret|password|authorization|webhook[^"]*)"\s*:\s*")[^"]+"/gi, '$1[REDACTED]"');
    s = s.replace(/https?:\/\/[^\s"']*(?:qyapi\.weixin|oapi\.dingtalk|open\.feishu)[^\s"']*/gi, "[WEBHOOK_REDACTED]");
    return s.length > maxLen ? s.slice(0, maxLen) : s;
  }

  function levelRank(lv) {
    return Object.prototype.hasOwnProperty.call(LEVEL_RANK, lv) ? LEVEL_RANK[lv] : 2;
  }

  function record(scope, level, code, detail) {
    try {
      const now = Date.now();
      const sc = sanitizeText(scope || "core", 40);
      const lv = sanitizeText(level || "WARN", 12).toUpperCase();
      const cd = sanitizeText(code || "ERR", 48);
      let rawDetail = detail;
      if (detail && typeof detail === "object") {
        if (detail.message) {
          rawDetail = detail.message;
        } else {
          try {
            rawDetail = JSON.stringify(detail);
          } catch (_) {
            rawDetail = String(detail);
          }
        }
      }
      const dt = sanitizeText(rawDetail, 180);
      const minIdx = Math.max(0, ring.length - DEDUPE_SCAN_LIMIT);
      for (let i = ring.length - 1; i >= minIdx; i--) {
        const cand = ring[i];
        if (!cand || (now - cand.last_ts) > DEDUPE_WINDOW_MS) break;
        if (cand.scope === sc && cand.code === cd) {
          cand.count += 1;
          cand.last_ts = now;
          if (levelRank(lv) > levelRank(cand.level)) {
            cand.level = lv;
          }
          if (dt) cand.detail = dt;
          if (i !== ring.length - 1) {
            ring.splice(i, 1);
            ring.push(cand);
          }
          return cand;
        }
      }
      const entry = {
        ts: now,
        last_ts: now,
        scope: sc,
        level: lv,
        code: cd,
        detail: dt,
        count: 1,
      };
      ring.push(entry);
      if (ring.length > MAX_ENTRIES) ring.shift();
      return entry;
    } catch (_) {
      return null;
    }
  }

  function list(limit) {
    const n = Math.max(1, Math.min(MAX_ENTRIES, Number(limit) || 30));
    return ring.slice(-n).reverse().map((x) => Object.assign({}, x));
  }

  function summary() {
    let warnCount = 0;
    let errorCount = 0;
    for (const x of ring) {
      if (x.level === "ERROR" || x.level === "FATAL") errorCount += x.count;
      else if (x.level === "WARN") warnCount += x.count;
    }
    const latest = ring.length ? Object.assign({}, ring[ring.length - 1]) : null;
    return {
      total_events: ring.length,
      warn_count: warnCount,
      error_count: errorCount,
      latest,
    };
  }

  function clear() {
    ring.length = 0;
  }

  // v25.3.1: Non-invasive browser runtime error/rejection/console.error capture into HaoziDiagRing
  try {
    if (typeof root.addEventListener === "function" && !root.__hzDiagHooksInstalled) {
      root.__hzDiagHooksInstalled = true;
      root.addEventListener("error", (ev) => {
        const msg = (ev && ev.message) || "ScriptError";
        const loc = ev && ev.filename ? `${String(ev.filename).split("/").pop()}:${ev.lineno || 0}:${ev.colno || 0}` : "";
        record("window", "ERROR", "JS_ERROR", loc ? `${msg} @ ${loc}` : msg);
      });
      root.addEventListener("unhandledrejection", (ev) => {
        const r = ev && ev.reason;
        record("promise", "ERROR", "UNHANDLED_REJECTION", (r && (r.stack || r.message)) || String(r || "rejected"));
      });
      if (typeof console !== "undefined" && typeof console.error === "function") {
        const _origConErr = console.error;
        console.error = function (...args) {
          try {
            const msg = args.map((a) => {
              if (a && typeof a === "object") {
                if (a.message) return String(a.message);
                try { return JSON.stringify(a); } catch (_) { return String(a); }
              }
              return String(a);
            }).join(" ");
            record("console", "ERROR", "CONSOLE_ERROR", msg);
          } catch (_) {}
          return _origConErr.apply(console, args);
        };
      }
    }
  } catch (_) {}

  const api = Object.freeze({ record, list, summary, clear, MAX_ENTRIES });
  root.HaoziDiagRing = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
