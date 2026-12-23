/*
 * @MODULE: ios_v26_decision.js (浩子搞钱助手 V26 移动端 0-Diff 不可变决策与证据核验引擎)
 * @DO_NOT_DELETE: 与 Windows 端 core_v26_decision.py 保持严格 0-Diff 行为对齐：
 *                 evaluate / transition / savePlan / nextStatus / verifyClaim / 本地离线快照缓存与游标同步。
 * @TROUBLESHOOTING:
 *   1. 所有时间戳必须带时区偏移量（Z 或 ±HH:MM），缺失时严格抛错。
 *   2. 离线缓存独立存放在 localStorage['hz_v26_decision_store_v1']（上限 120 条），绝不污染原生核心 4MB 配额。
 *   3. order_enabled 永远为 false，不提供任何自动下单能力。
 */
(function (root) {
  "use strict";

  const VALID_SLOTS = new Set(["next_bar", "afternoon", "close"]);
  const VALID_REVIEW_OUTCOMES = new Set([
    "hypothesis_holds",
    "counter_evidence",
    "insufficient_evidence",
  ]);
  const STORAGE_KEY = "hz_v26_decision_store_v1";
  const MAX_SNAPSHOTS_PER_INST = 8;
  const MAX_INSTRUMENTS = 60;

  // 严格校验 ISO-8601 带时区偏移量（Z 或 +HH:MM / -HH:MM）
  const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

  function stamp(text) {
    if (typeof text !== "string" || !text.trim()) {
      throw new Error("offset required");
    }
    const s = text.trim();
    if (!ISO_OFFSET_RE.test(s)) {
      throw new Error("offset required");
    }
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) {
      throw new Error("offset required");
    }
    return ms;
  }

  function isoNowCn(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const cnMs = d.getTime() + 8 * 3600 * 1000;
    const cn = new Date(cnMs);
    const pad = (n) => String(n).padStart(2, "0");
    return (
      cn.getUTCFullYear() +
      "-" +
      pad(cn.getUTCMonth() + 1) +
      "-" +
      pad(cn.getUTCDate()) +
      "T" +
      pad(cn.getUTCHours()) +
      ":" +
      pad(cn.getUTCMinutes()) +
      ":" +
      pad(cn.getUTCSeconds()) +
      "+08:00"
    );
  }

  function deepEqual(a, b) {
    if (a === b) return true;
    if (a == null || b == null || typeof a !== typeof b) return false;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (!deepEqual(a[i], b[i])) return false;
      }
      return true;
    }
    if (typeof a === "object") {
      const ka = Object.keys(a);
      const kb = Object.keys(b);
      if (ka.length !== kb.length) return false;
      for (let i = 0; i < ka.length; i++) {
        const k = ka[i];
        if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
        if (!deepEqual(a[k], b[k])) return false;
      }
      return true;
    }
    return false;
  }

  function evaluate(x, now) {
    const current = stamp(now);
    const when = stamp(x.as_of);
    const exp = stamp(x.expires_at);
    if (when > current || exp <= when) {
      throw new Error("invalid snapshot window");
    }

    const reasons = [];
    if (x.confirmed_risk) reasons.push("ACTIVE_EVENT");
    if (x.origin === "demo") reasons.push("DEMO_ONLY");
    if (current >= exp) reasons.push("EXPIRED");
    if (x.coverage !== "complete") reasons.push("ANN_INCOMPLETE");
    if (x.tradability !== "verified") reasons.push("TRADE_UNKNOWN");
    if (!x.identity_ok) reasons.push("SYMBOL_UNKNOWN");
    const evidence = Array.isArray(x.evidence) ? x.evidence : [];
    if (evidence.length === 0) reasons.push("MISSING_EVIDENCE");

    const seenIds = new Set();
    for (let i = 0; i < evidence.length; i++) {
      const e = evidence[i];
      const pub = stamp(e.published);
      const seen = stamp(e.seen);
      if (e.instrument !== x.instrument || !(pub <= seen && seen <= when)) {
        throw new Error("unavailable evidence");
      }
      if (seenIds.has(e.id)) {
        throw new Error("duplicate evidence");
      }
      seenIds.add(e.id);
    }

    const state = x.confirmed_risk
      ? "BLOCK"
      : reasons.includes("EXPIRED")
      ? "STALE"
      : reasons.length > 0
      ? "REVIEW"
      : "OBSERVE";

    return {
      snapshot_id: x.id,
      revision: x.revision,
      instrument: x.instrument,
      raw_action: x.raw_action,
      scope: "new_risk",
      policy: state,
      reasons: reasons,
      can_save_observation: state === "OBSERVE",
      order_enabled: false,
    };
  }

  function transition(previous, incoming) {
    if (previous == null) return "APPLY";
    if (previous.instrument !== incoming.instrument) {
      throw new Error("select a different stream");
    }
    const delta = Number(incoming.revision) - Number(previous.revision);
    if (delta < 0) return "IGNORE_OLD";
    if (delta === 0) return deepEqual(previous, incoming) ? "DUPLICATE" : "CONFLICT";
    if (delta > 1) return "RESYNC";
    return stamp(incoming.as_of) >= stamp(previous.as_of) ? "APPLY" : "CONFLICT";
  }

  function savePlan(x, expectedSnapshot, expectedRevision, now, slot) {
    if (x.id !== expectedSnapshot || Number(x.revision) !== Number(expectedRevision)) {
      throw new Error("stale client");
    }
    if (!VALID_SLOTS.has(slot)) {
      throw new Error("invalid slot");
    }
    if (!evaluate(x, now).can_save_observation) {
      throw new Error("restricted");
    }
    return {
      snapshot_id: x.id,
      revision: Number(x.revision),
      slot: slot,
      status: "WATCH",
    };
  }

  function nextStatus(plan, decision) {
    if (
      plan.snapshot_id === decision.snapshot_id &&
      Number(plan.revision) === Number(decision.revision) &&
      decision.can_save_observation
    ) {
      return plan.status;
    }
    return decision.policy === "BLOCK" ? "SUSPENDED" : "RECHECK";
  }

  function verifyClaim(x, claim) {
    if (!claim || typeof claim !== "object" || Array.isArray(claim)) return false;
    const keys = Object.keys(claim);
    if (keys.length !== 4) return false;
    if (
      !Object.prototype.hasOwnProperty.call(claim, "evidence_id") ||
      !Object.prototype.hasOwnProperty.call(claim, "metric") ||
      !Object.prototype.hasOwnProperty.call(claim, "value") ||
      !Object.prototype.hasOwnProperty.call(claim, "unit")
    ) {
      return false;
    }
    const evidence = Array.isArray(x && x.evidence) ? x.evidence : [];
    for (let i = 0; i < evidence.length; i++) {
      const e = evidence[i];
      if (claim.evidence_id !== e.id) continue;
      const val = claim.value;
      return (
        typeof val === "number" &&
        Number.isFinite(val) &&
        claim.metric === e.metric &&
        claim.unit === e.unit &&
        val === e.value
      );
    }
    return false;
  }

  function buildVerifiedBullBear(snapshot, decision) {
    const evList = Array.isArray(snapshot && snapshot.evidence) ? snapshot.evidence : [];
    const support = [];
    const counter = [];
    for (let i = 0; i < evList.length; i++) {
      const e = evList[i];
      const claim = {
        evidence_id: e.id,
        metric: e.metric,
        value: e.value,
        unit: e.unit,
      };
      if (!verifyClaim(snapshot, claim)) continue;
      const metric = String(e.metric || "");
      const val = Number(e.value || 0);
      const summary = String(e.summary || "");
      if (metric === "change") {
        if (val > 0) {
          support.push({
            title: "日内/最新涨跌幅为正",
            detail: summary || "最新变动 " + (val > 0 ? "+" : "") + val.toFixed(2) + "%",
            claim: claim,
          });
        } else if (val < 0) {
          counter.push({
            title: "最新价格表现偏弱",
            detail: summary || "最新变动 " + val.toFixed(2) + "%",
            claim: claim,
          });
        }
      } else if (metric === "pure_alpha_20d") {
        if (val >= 2.0) {
          support.push({
            title: "剥离板块后 20 日独立走势显著走强",
            detail: summary || "剥离大盘与风格后纯Alpha +" + val.toFixed(2) + "%",
            claim: claim,
          });
        } else if (val <= -1.0) {
          counter.push({
            title: "剥离板块后 20 日独立走势偏弱或跟风",
            detail: summary || "剥离大盘与风格后纯Alpha " + val.toFixed(2) + "%",
            claim: claim,
          });
        }
      } else if (metric === "strategy_bull_count") {
        if (val >= 2) {
          support.push({
            title: "铁三角策略形成多数共识",
            detail: summary || "3套策略中有 " + Math.trunc(val) + " 套偏多/持有",
            claim: claim,
          });
        } else {
          counter.push({
            title: "铁三角策略尚未形成一致共识",
            detail: summary || "仅 " + Math.trunc(val) + " 套策略偏多，仍需等待确认",
            claim: claim,
          });
        }
      } else if (metric === "high_risk_ann_count") {
        if (val > 0) {
          counter.push({
            title: "近7日检出高敏风险公告",
            detail: summary || "检出 " + Math.trunc(val) + " 条高敏公告，触发新增风险阻断",
            claim: claim,
          });
        } else {
          support.push({
            title: "近7日官方公告未命中高敏风险",
            detail: summary || "公告完整扫描未见减持/立案/退市等高敏项",
            claim: claim,
          });
        }
      } else if (metric === "pages_complete") {
        if (snapshot.coverage === "complete") {
          support.push({
            title: "官方公告分页覆盖完整",
            detail: summary || "已完整取回 " + Math.round(val) + " 页公告",
            claim: claim,
          });
        } else {
          counter.push({
            title: "公告扫描覆盖不完整",
            detail: summary || "部分公告页未返回，不能据此排除潜在风险",
            claim: claim,
          });
        }
      }
    }
    return {
      snapshot_id: decision.snapshot_id,
      revision: decision.revision,
      policy: decision.policy,
      reasons: decision.reasons.slice(),
      order_enabled: false,
      support: support,
      counter: counter,
      verdict_note:
        "最终状态严格由规则核验器裁定；所有支持与反证均已通过类型化证据校验，绝不采纳越权下单建议。",
    };
  }

  // ---------- 本地离线缓存与游标状态 ----------
  function createLocalStore(storageAdapter) {
    const adapter =
      storageAdapter ||
      (typeof localStorage !== "undefined"
        ? {
            getItem: (k) => localStorage.getItem(k),
            setItem: (k, v) => localStorage.setItem(k, v),
          }
        : (function () {
            const mem = {};
            return {
              getItem: (k) => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null),
              setItem: (k, v) => {
                mem[k] = String(v);
              },
            };
          })());

    function loadState() {
      try {
        const raw = adapter.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") {
            return {
              snapshots: parsed.snapshots || {},
              plans: parsed.plans || {},
              reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
              cursor: String(parsed.cursor || "0"),
            };
          }
        }
      } catch (_) {}
      return { snapshots: {}, plans: {}, reviews: [], cursor: "0" };
    }

    function persistState(st) {
      try {
        const instKeys = Object.keys(st.snapshots || {});
        if (instKeys.length > MAX_INSTRUMENTS) {
          instKeys.slice(0, instKeys.length - MAX_INSTRUMENTS).forEach((k) => {
            delete st.snapshots[k];
          });
        }
        adapter.setItem(STORAGE_KEY, JSON.stringify(st));
      } catch (_) {}
    }

    return {
      upsertSnapshot(snapshot, nowIso) {
        const now = nowIso || isoNowCn();
        const verdict = evaluate(snapshot, now);
        const st = loadState();
        const inst = snapshot.instrument;
        const arr = Array.isArray(st.snapshots[inst]) ? st.snapshots[inst] : [];
        const prev = arr.length > 0 ? arr[arr.length - 1] : null;
        const tr = transition(prev, snapshot);
        if (tr === "APPLY") {
          arr.push(snapshot);
          if (arr.length > MAX_SNAPSHOTS_PER_INST) {
            arr.splice(0, arr.length - MAX_SNAPSHOTS_PER_INST);
          }
          st.snapshots[inst] = arr;
          persistState(st);
        } else if (tr === "RESYNC") {
          st.snapshots[inst] = [snapshot];
          persistState(st);
        }
        return { transition: tr, snapshot: snapshot, decision: verdict };
      },

      getDecision(instrument, revision, nowIso) {
        const st = loadState();
        const arr = Array.isArray(st.snapshots[instrument]) ? st.snapshots[instrument] : [];
        let snap = null;
        if (revision != null && revision !== "") {
          const revNum = Number(revision);
          for (let i = 0; i < arr.length; i++) {
            if (Number(arr[i].revision) === revNum) {
              snap = arr[i];
              break;
            }
          }
        } else if (arr.length > 0) {
          snap = arr[arr.length - 1];
        }
        if (!snap) return null;
        const now = nowIso || isoNowCn();
        const verdict = evaluate(snap, now);
        return { snapshot: snap, decision: verdict };
      },

      saveLocalReview(snapshotId, outcome, planId, nowIso) {
        if (!VALID_REVIEW_OUTCOMES.has(outcome)) {
          throw new Error("invalid outcome");
        }
        const st = loadState();
        const rec = {
          id: "R-LOCAL-" + Date.now().toString(36).toUpperCase(),
          snapshot_id: String(snapshotId || ""),
          plan_id: planId || null,
          outcome: outcome,
          recorded_at: nowIso || isoNowCn(),
        };
        st.reviews.push(rec);
        if (st.reviews.length > 200) st.reviews.splice(0, st.reviews.length - 200);
        persistState(st);
        return rec;
      },

      getCursor() {
        return loadState().cursor || "0";
      },

      setCursor(cursor) {
        const st = loadState();
        st.cursor = String(cursor || "0");
        persistState(st);
      },
    };
  }

  const api = {
    stamp: stamp,
    isoNowCn: isoNowCn,
    evaluate: evaluate,
    transition: transition,
    savePlan: savePlan,
    nextStatus: nextStatus,
    verifyClaim: verifyClaim,
    buildVerifiedBullBear: buildVerifiedBullBear,
    createLocalStore: createLocalStore,
    localStore: createLocalStore(),
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.HaoziV26 = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
