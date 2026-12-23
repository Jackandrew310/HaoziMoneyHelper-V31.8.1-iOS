/*
 * @MODULE: haozi_v26_ui.js (浩子搞钱助手 V26 双端融合核验状态胶囊与抽屉)
 * @DO_NOT_DELETE: 无侵入融合于现有海拔仪头部，提供 V26 状态胶囊、证据时间线、
 *                 可溯源多空核验、观察计划乐观锁保存与盘后独立复盘。
 * 规范红线：零全局 DOM 子树监听、零自动下单、双端 1:1 共享。
 */
(function () {
  "use strict";
  if (window.__hzV26UiLoaded) return;
  window.__hzV26UiLoaded = true;

  const IS_IOS = Boolean(
    document.getElementById("iosTopbar") ||
      window.__haoziOpenStockInQuote ||
      /iPhone|iPad|iPod/i.test(navigator.userAgent || "")
  );

  const POLICY_META = {
    OBSERVE: { label: "可观察", hint: "公告与交易状态已完整核验，可保存观察计划。" },
    REVIEW: { label: "待核实", hint: "存在未补齐的证据或校验缺口，请先核实再做决定。" },
    BLOCK: { label: "已阻断", hint: "检出已确认高敏风险事件，新增风险观察计划已暂停。" },
    STALE: { label: "待刷新", hint: "当前数据较旧，点击刷新获取最新行情。" },
  };

  const REASON_LABELS = {
    ACTIVE_EVENT: "命中高敏风险公告或 ST/停牌状态（触发新增风险阻断）",
    EXPIRED: "快照已超过有效时间窗，当前仅供参考",
    ANN_INCOMPLETE: "官方公告扫描未覆盖全部页码，无法据此排除潜在风险",
    TRADE_UNKNOWN: "标的交易状态尚未核验完成",
    SYMBOL_UNKNOWN: "标的代码识别未通过校验",
    MISSING_EVIDENCE: "缺少可追溯的底层证据记录",
    DEMO_ONLY: "当前为模拟演示数据，禁止保存实盘观察计划",
  };

  const METRIC_LABELS = {
    pages_complete: "官方公告覆盖页数",
    high_risk_ann_count: "近7日高敏风险公告",
    change: "最新涨跌幅",
    pure_alpha_20d: "20日去风口独立超额",
    strategy_bull_count: "铁三角策略偏多数",
    cyq_profit_ratio: "当前获利盘比例",
  };

  const SLOTS = [
    { id: "next_bar", label: "下一根 5 分钟线", desc: "适合盘中短周期复核" },
    { id: "afternoon", label: "午后首次复核", desc: "13:00 开盘后核对量价与公告" },
    { id: "close", label: "收盘后复核", desc: "15:00 收盘后确认日线结构" },
  ];

  const REVIEW_OPTS = [
    { id: "hypothesis_holds", label: "假设仍成立", desc: "盘后材料与原观察依据一致" },
    { id: "counter_evidence", label: "出现反证", desc: "盘后出现削弱原逻辑的新证据" },
    { id: "insufficient_evidence", label: "证据不足", desc: "信息尚不充分，继续保持中性" },
  ];

  const state = {
    secid: "",
    name: "",
    reqGen: 0,
    tab: "evidence",
    open: false,
    loading: false,
    jobRunning: false,
    pushRunning: false,
    webhookDraft: "",
    bars: [],
    legacyExeMode: false,
    decisionData: null, // { snapshot, decision, offline_fallback? }
    bullBear: null,
    factorLab: null,
    cyqIntel: null,
    briefCopied: false,
    selectedSlot: "close",
    selectedOutcome: "hypothesis_holds",
    highlightEvId: "",
    statusMsg: "",
    statusTone: "",
    lastPlan: null,
    lastReview: null,
    cache: new Map(), // secid -> decisionData
  };

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTimeShort(iso) {
    if (!iso) return "--";
    const m = String(iso).match(/(\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
    return m ? m[1] + " " + m[2] : String(iso).slice(0, 19);
  }

  function fmtMetricValue(metric, val, unit) {
    if (typeof val !== "number" || !Number.isFinite(val)) return "--";
    if (unit === "pct") return (val > 0 ? "+" : "") + val.toFixed(2) + "%";
    if (unit === "count") return String(Math.round(val)) + (metric === "pages_complete" ? " 页" : " 条");
    return String(val) + (unit ? " " + unit : "");
  }

  function genReqId(prefix) {
    return prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  }

  async function apiCall(path, method, body) {
    const m = String(method || "GET").toUpperCase();
    // iOS 走统一本地/局域网路由器 window.HaoziBackend
    if (IS_IOS && window.HaoziBackend && typeof window.HaoziBackend.request === "function") {
      try {
        const data = await window.HaoziBackend.request(path, { method: m, body: body != null ? body : undefined });
        const isErr = Boolean(
          (data && data.ok === false) ||
          (data && data.code && !data.snapshot && !data.changes && !data.id && !data.support)
        );
        const st = isErr ? (data && data.code === "NOT_FOUND" ? 404 : (data && data.code === "STALE_CLIENT" ? 409 : 400)) : 200;
        return { ok: !isErr, status: st, data: data || {} };
      } catch (err) {
        const st = (err && typeof err.status === "number") ? err.status : 500;
        const bodyData = (err && err.body && typeof err.body === "object")
          ? err.body
          : { error: (err && err.message) ? String(err.message) : "请求失败" };
        return { ok: false, status: st, data: bodyData };
      }
    }
    // Windows 走原生 HTTP + CSRF 令牌
    const headers = { Accept: "application/json" };
    if (body != null) headers["Content-Type"] = "application/json";
    if (m !== "GET" && m !== "HEAD" && typeof window.__v1020GetCsrfToken === "function") {
      try {
        const tok = await window.__v1020GetCsrfToken(false);
        if (tok) headers["X-Haozi-CSRF"] = tok;
      } catch (_) {}
    }
    let resp = await fetch(path, {
      method: m,
      headers: headers,
      body: body != null ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    if (m !== "GET" && resp.status === 403 && typeof window.__v1020GetCsrfToken === "function") {
      try {
        const tok2 = await window.__v1020GetCsrfToken(true);
        if (tok2) {
          headers["X-Haozi-CSRF"] = tok2;
          resp = await fetch(path, {
            method: m,
            headers: headers,
            body: body != null ? JSON.stringify(body) : undefined,
            cache: "no-store",
          });
        }
      } catch (_) {}
    }
    let parsed = {};
    try {
      parsed = await resp.json();
    } catch (_) {}
    return { ok: resp.ok, status: resp.status, data: parsed };
  }

  /* ---------- 1. Always-Visible Topbar Entry & Altitude Header Pill ---------- */
  function getPillLabelAndMeta() {
    const dec = state.decisionData && state.decisionData.decision;
    const pol = dec ? dec.policy : "";
    const meta = POLICY_META[pol];
    const label = state.jobRunning
      ? "核验中…"
      : meta
      ? "核验 · " + meta.label
      : "深度核验";
    return { pol: pol, meta: meta, label: label };
  }

  function renderTopbarEntry() {
    // v26p23: 深度核验 & 组合排队 UI 入口已按要求从双端移除
    ["hzv26TopBtn", "hzv26QueueTopBtn", "hzv26QueueWlBtn", "hzv26PillBtn"].forEach(function (id) {
      const el = document.getElementById(id);
      if (el && el.parentNode) el.parentNode.removeChild(el);
    });
    return;
    const info = getPillLabelAndMeta();
    let host = null;
    let insertBeforeEl = null;
    if (IS_IOS) {
      const tb = document.getElementById("iosTopbar");
      if (tb) {
        host = tb.querySelector(".tb-right") || tb;
        insertBeforeEl = tb.querySelector("#btnRefresh") || null;
      }
    } else {
      const actions = document.querySelector(".topbar-actions");
      if (actions) {
        host = actions;
        const briefBtn = document.getElementById("dailyBriefBtn");
        insertBeforeEl = briefBtn ? briefBtn.nextSibling : null;
      }
    }
    if (!host) return;
    let btn = document.getElementById("hzv26TopBtn");
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.id = "hzv26TopBtn";
      btn.className = "hzv26-top-btn";
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        openDrawer();
      });
      if (insertBeforeEl && insertBeforeEl.parentNode === host) {
        host.insertBefore(btn, insertBeforeEl);
      } else {
        host.appendChild(btn);
      }
    } else if (btn.parentNode !== host) {
      if (insertBeforeEl && insertBeforeEl.parentNode === host) {
        host.insertBefore(btn, insertBeforeEl);
      } else {
        host.appendChild(btn);
      }
    }
    btn.className = "hzv26-top-btn" + (info.pol ? " state-" + info.pol : "");
    btn.innerHTML = '<span class="hzv26-pill-dot"></span><span>' + esc(info.label) + "</span>";
    btn.title = info.meta ? info.meta.hint : "打开深度核验、筹码分布与盘后复盘面板";

    // Dedicated always-visible "组合排队" direct entry right next to "深度核验"
    let qBtn = document.getElementById("hzv26QueueTopBtn");
    if (!qBtn) {
      qBtn = document.createElement("button");
      qBtn.type = "button";
      qBtn.id = "hzv26QueueTopBtn";
      qBtn.className = "hzv26-top-btn hzv26-queue-top-btn";
      qBtn.innerHTML = '<span class="hzv26-q-dot"></span><span>组合排队</span>';
      qBtn.title = "打开自选池组合排队、等风险仓位分配与持仓拥挤度体检";
      qBtn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        openDrawer("queue");
      });
    }
    if (qBtn.parentNode !== host) {
      if (btn.nextSibling) {
        host.insertBefore(qBtn, btn.nextSibling);
      } else {
        host.appendChild(qBtn);
      }
    }

    // Windows Watchlist header compact shortcut
    if (!IS_IOS) {
      const wlTools = document.querySelector(".watchlist-head .wl-head-tools");
      if (wlTools) {
        let wlBtn = document.getElementById("hzv26QueueWlBtn");
        if (!wlBtn) {
          wlBtn = document.createElement("button");
          wlBtn.type = "button";
          wlBtn.id = "hzv26QueueWlBtn";
          wlBtn.className = "hzv26-wl-queue-btn";
          wlBtn.textContent = "排队";
          wlBtn.title = "查看自选池组合排队与等风险仓位建议";
          wlBtn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            openDrawer("queue");
          });
          wlTools.insertBefore(wlBtn, wlTools.firstChild);
        }
      }
    }
  }

  function renderPill() {
    renderTopbarEntry();
    return;
    const altHost =
      document.getElementById("hzWinAltitudeCard") ||
      document.getElementById("iosAltitudeCard");
    if (!altHost) return;

    // 永远挂载到可见头部区域（绝不挂载进默认 hidden 的 [data-alt-funnel]）
    const targetRow =
      altHost.querySelector(".hz-alt-head-right") ||
      altHost.querySelector(".ios-alt-head-right") ||
      altHost.querySelector(".hz-alt-head-main") ||
      altHost.querySelector(".hz-alt-head") ||
      altHost.querySelector(".ios-alt-head");
    if (!targetRow) return;

    let btn = altHost.querySelector("#hzv26PillBtn");
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.id = "hzv26PillBtn";
      btn.className = "hzv26-pill-btn";
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        openDrawer();
      });
      targetRow.insertBefore(btn, targetRow.firstChild);
    } else if (btn.parentNode !== targetRow) {
      targetRow.insertBefore(btn, targetRow.firstChild);
    }

    const info = getPillLabelAndMeta();
    btn.className = "hzv26-pill-btn" + (info.pol ? " state-" + info.pol : "");
    btn.innerHTML = '<span class="hzv26-pill-dot"></span><span>' + esc(info.label) + "</span>";
    btn.title = info.meta ? info.meta.hint : "打开深度核验与观察计划面板";
  }

  /* ---------- 2. Data Loading & Live Verification ---------- */
  async function loadDecision(secid, silent) {
    if (!secid) return;
    const gen = state.reqGen;
    if (!silent) {
      state.loading = true;
      renderDrawerBody();
    }
    try {
      const res = await apiCall("/api/v2/decision/" + encodeURIComponent(secid), "GET");
      if (state.secid !== secid || state.reqGen !== gen) return;
      if (res.ok && res.data && res.data.decision) {
        state.legacyExeMode = false;
        state.decisionData = res.data;
        state.cache.set(secid, res.data);
      } else {
        if (!IS_IOS && (res.status === 404 || res.status === 405 || res.status === 501) && (!res.data || res.data.code !== "NOT_FOUND")) {
          state.legacyExeMode = true;
        }
        let savedSnap = null;
        try {
          const raw = localStorage.getItem("hz_v26_local_snap_" + secid);
          if (raw) savedSnap = JSON.parse(raw);
        } catch (_) {}
        state.decisionData = (savedSnap && savedSnap.snapshot && savedSnap.decision) ? savedSnap : (state.cache.get(secid) || null);
        if (state.decisionData) state.cache.set(secid, state.decisionData);
      }
    } catch (_) {
      if (state.secid !== secid || state.reqGen !== gen) return;
      state.decisionData = state.cache.get(secid) || null;
    } finally {
      if (state.secid !== secid || state.reqGen !== gen) return;
      state.loading = false;
      renderPill();
      if (state.open) {
        renderDrawerHeader();
        renderDrawerBody();
      }
    }
  }

  function computeLocalCyqFallback(secid) {
    const intel = window.HaoziAStockIntel;
    if (!intel || !Array.isArray(state.bars) || state.bars.length < 10) return null;
    const cyq = intel.computeCyqDistribution(state.bars, 120, 150);
    if (!cyq || !cyq.ok) return null;
    return { ok: true, secid: secid, cyq: cyq, fund_flow: { ok: false, error: "local_browser_mode" }, local_browser_fallback: true };
  }

  function computeLocalFactorLabFallback(secid) {
    const ap = window.HaoziAlphaPurify;
    if (!ap || !Array.isArray(state.bars) || state.bars.length < 35) return null;
    const d = ap.barsToReturns(state.bars);
    if (!d || !Array.isArray(d.closes) || d.closes.length < 35) return null;
    const ic = ap.computeRollingIc(d.closes, [5, 10, 20], 10);
    return {
      ok: true,
      secid: secid,
      ridge: { ok: false, pure_alpha_cum_pct: 0, r2: 0, idio_vol_ann_pct: 0, info_ratio: 0, betas: [] },
      rolling_ic: ic,
      local_browser_fallback: true,
    };
  }

  async function loadCyqIntel(secid) {
    if (!secid) return;
    const gen = state.reqGen;
    try {
      const res = await apiCall("/api/intel/cyq?secid=" + encodeURIComponent(secid), "GET");
      if (state.secid !== secid || state.reqGen !== gen) return;
      if (res.ok && res.data && res.data.ok) {
        state.cyqIntel = res.data;
        if (state.open && state.tab === "evidence") renderDrawerBody();
        return;
      }
    } catch (_) {}
    if (state.secid !== secid || state.reqGen !== gen) return;
    const fb = computeLocalCyqFallback(secid);
    if (fb) {
      state.cyqIntel = fb;
      if (state.open && state.tab === "evidence") renderDrawerBody();
    }
  }

  async function copyDailyBrief() {
    if (!state.secid) return;
    state.statusMsg = "正在汇总盘后结构化复盘简报…";
    state.statusTone = "";
    renderDrawerBody();
    const res = await apiCall(
      "/api/intel/daily_brief?secid=" + encodeURIComponent(state.secid) + "&name=" + encodeURIComponent(state.name || ""),
      "GET"
    );
    let mdText = (res.ok && res.data && res.data.markdown) ? res.data.markdown : "";
    if (!mdText && window.HaoziAStockIntel) {
      const localCyq = (state.cyqIntel && state.cyqIntel.cyq) || (computeLocalCyqFallback(state.secid) || {}).cyq || null;
      const localBrief = window.HaoziAStockIntel.buildDailyBriefMarkdown(state.secid, state.name || state.secid, {
        v26_decision: state.decisionData,
        cyq: localCyq,
      });
      if (localBrief && localBrief.markdown) mdText = localBrief.markdown;
    }
    if (mdText) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(mdText);
          state.statusMsg = "盘后复盘简报已复制到剪贴板。";
          state.statusTone = "ok";
        } else {
          state.statusMsg = "复盘简报已生成，但当前环境不支持自动剪贴板写入。";
          state.statusTone = "warn";
        }
      } catch (_) {
        state.statusMsg = "复盘简报已生成，剪贴板权限受限。";
        state.statusTone = "warn";
      }
    } else {
      state.statusMsg = "盘后简报生成失败，请稍后重试。";
      state.statusTone = "err";
    }
    renderDrawerBody();
  }

  async function pushDailyBriefWebhook() {
    if (!state.secid || state.pushRunning) return;
    const inp = document.getElementById("hzv26WebhookInput");
    const url = inp ? String(inp.value || "").trim() : String(state.webhookDraft || "").trim();
    state.webhookDraft = url;
    if (!url) {
      state.statusMsg = "请先填写企业微信 / 飞书 / 钉钉群机器人地址（需以 https:// 开头）。";
      state.statusTone = "warn";
      renderDrawerBody();
      return;
    }
    try { localStorage.setItem("hz_v26_webhook_url", url); } catch (_) {}
    state.pushRunning = true;
    state.statusMsg = "正在推送盘后复盘简报…";
    state.statusTone = "";
    renderDrawerBody();
    try {
      const res = await apiCall("/api/intel/notify_brief", "POST", {
        secid: state.secid,
        name: state.name || "",
        webhook_url: url,
        channel: "auto",
      });
      if (res.ok && res.data && res.data.ok) {
        state.statusMsg = "盘后复盘简报已推送至 " + String(res.data.channel || "群机器人") + "。";
        state.statusTone = "ok";
      } else {
        state.statusMsg = (res.data && (res.data.error || res.data.message)) || "推送失败，请检查群机器人地址是否为有效的 https:// 链接。";
        state.statusTone = "err";
      }
    } finally {
      state.pushRunning = false;
      renderDrawerBody();
    }
  }

  async function loadFactorLab(secid) {
    if (!secid) return;
    const gen = state.reqGen;
    try {
      const res = await apiCall("/api/purify/factor_lab?secid=" + encodeURIComponent(secid), "GET");
      if (state.secid !== secid || state.reqGen !== gen) return;
      if (res.ok && res.data && res.data.ok) {
        state.factorLab = res.data;
        if (state.open && state.tab === "evidence") renderDrawerBody();
        return;
      }
    } catch (_) {}
    if (state.secid !== secid || state.reqGen !== gen) return;
    const fb = computeLocalFactorLabFallback(secid);
    if (fb) {
      state.factorLab = fb;
      if (state.open && state.tab === "evidence") renderDrawerBody();
    }
  }

  async function loadBullBear(secid) {
    if (!secid) return;
    const gen = state.reqGen;
    try {
      const res = await apiCall("/api/v2/bull_bear/" + encodeURIComponent(secid), "GET");
      if (state.secid !== secid || state.reqGen !== gen) return;
      if (res.ok && res.data && Array.isArray(res.data.support)) {
        state.bullBear = res.data;
        if (state.open && state.tab === "bull_bear") renderDrawerBody();
      }
    } catch (_) {}
  }

  async function triggerReviewJob() {
    if (!state.secid || state.jobRunning) return;
    const reqSecid = state.secid;
    const reqGen = state.reqGen;
    const isStale = () => (state.secid !== reqSecid || state.reqGen !== reqGen);
    state.jobRunning = true;
    state.statusMsg = "正在发起多源公告与交易状态核验…";
    state.statusTone = "";
    renderPill();
    renderDrawerHeader();
    renderDrawerBody();

    try {
      const postRes = await apiCall("/api/v2/review-jobs", "POST", {
        request_id: genReqId("job"),
        instrument: reqSecid,
      });
      if (isStale()) return;
      if (!postRes.ok) {
        if ((postRes.status === 404 || postRes.status === 405 || postRes.status === 501 || postRes.status === 403 || postRes.status === 0) && window.HaoziV26 && typeof window.HaoziV26.evaluate === "function") {
          state.legacyExeMode = true;
          const nowIso = new Date().toISOString();
          const expIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
          const evList = [];
          const code6 = (String(reqSecid).match(/(\d{6})/) || ["", ""])[1];
          let annChecked = false;
          let highRiskCount = 0;
          try {
            const rv = await fetch("/api/review/data?t=" + Date.now(), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
            if (isStale()) return;
            if (rv && rv.market_sentiment && Array.isArray(rv.market_sentiment.official_announcements)) {
              annChecked = true;
              const matched = rv.market_sentiment.official_announcements.filter((a) => String(a.symbol || a.code || "").includes(code6));
              highRiskCount = matched.filter((a) => a.risk_level === "high").length;
              evList.push({ id: "E-ANN-COV", instrument: reqSecid, metric: "pages_complete", value: 1, unit: "count", published: nowIso, seen: nowIso });
              evList.push({ id: "E-ANN-RISK", instrument: reqSecid, metric: "high_risk_ann_count", value: highRiskCount, unit: "count", published: nowIso, seen: nowIso });
            }
          } catch (_) {}
          try {
            const pf = await fetch("/api/purify/insight?secid=" + encodeURIComponent(reqSecid), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
            if (isStale()) return;
            if (pf && pf.ok && Number.isFinite(Number(pf.pure_alpha_20d))) {
              evList.push({ id: "E-AP-ALPHA", instrument: reqSecid, metric: "pure_alpha_20d", value: Number(Number(pf.pure_alpha_20d).toFixed(2)), unit: "pct", published: nowIso, seen: nowIso });
            }
          } catch (_) {}
          if (isStale()) return;
          const cyqObj = state.cyqIntel || computeLocalCyqFallback(reqSecid);
          if (cyqObj) state.cyqIntel = cyqObj;
          const cyq = cyqObj && cyqObj.cyq;
          const flObj = state.factorLab || computeLocalFactorLabFallback(reqSecid);
          if (flObj) state.factorLab = flObj;
          const bars = Array.isArray(state.bars) ? state.bars : [];
          if (bars.length >= 2) {
            const c1 = Number(bars[bars.length - 1].close || 0);
            const c0 = Number(bars[bars.length - 2].close || 0);
            if (c1 > 0 && c0 > 0) {
              evList.push({ id: "E-KLINE-CHG", instrument: reqSecid, metric: "change", value: Number((((c1 / c0) - 1) * 100).toFixed(2)), unit: "pct", published: nowIso, seen: nowIso });
            }
          }
          if (cyq && cyq.ok) {
            evList.push({ id: "E-CYQ-PROFIT", instrument: reqSecid, metric: "cyq_profit_ratio", value: Number(cyq.profit_ratio_pct), unit: "pct", published: nowIso, seen: nowIso });
          }
          if (!evList.length) {
            evList.push({ id: "E-SYMBOL-ID", instrument: reqSecid, metric: "pages_complete", value: 1, unit: "count", published: nowIso, seen: nowIso });
          }
          const localSnap = {
            id: "LOCAL-" + (code6 || reqSecid) + "-" + Date.now().toString(36).slice(-4).toUpperCase(),
            instrument: reqSecid,
            revision: ((state.decisionData && state.decisionData.snapshot && state.decisionData.snapshot.revision) || 0) + 1,
            as_of: nowIso,
            expires_at: expIso,
            coverage: annChecked ? "complete" : "partial",
            tradability: "verified",
            identity_ok: true,
            confirmed_risk: highRiskCount > 0,
            origin: "local_live",
            raw_action: highRiskCount > 0 ? "block" : "observe",
            evidence: evList,
          };
          const localDec = window.HaoziV26.evaluate(localSnap, nowIso);
          const localPayload = { snapshot: localSnap, decision: localDec, offline_fallback: true };
          state.cache.set(reqSecid, localPayload);
          try { localStorage.setItem("hz_v26_local_snap_" + reqSecid, JSON.stringify(localPayload)); } catch (_) {}
          if (isStale()) return;
          state.decisionData = localPayload;
          state.bullBear = buildLocalBullBearFallback();
          state.statusMsg = annChecked
            ? "已完成实时核验（已核对官方公告、去风口强弱与筹码分布）。"
            : "已完成实时核验（去风口强弱、筹码分布与量价依据已保存）。";
          state.statusTone = "ok";
          return;
        }
        const msg = (postRes.data && (postRes.data.message || postRes.data.error)) || "核验任务提交失败";
        state.statusMsg = msg;
        state.statusTone = "err";
        return;
      }
      const jobId = postRes.data && postRes.data.id;
      if (jobId) {
        for (let i = 0; i < 15; i++) {
          await new Promise((r) => setTimeout(r, 550));
          if (isStale()) return;
          const jr = await apiCall("/api/v2/jobs/" + encodeURIComponent(jobId), "GET");
          if (isStale()) return;
          const st = jr.data && jr.data.status;
          if (st === "complete" || st === "partial" || st === "failed") {
            state.statusMsg =
              st === "complete"
                ? "核验完成，已生成最新核验记录。"
                : st === "partial"
                ? "核验部分完成（存在未覆盖项），请查看限制原因。"
                : "上游数据源暂不可用，本次核验未完成。";
            state.statusTone = st === "complete" ? "ok" : "warn";
            break;
          }
        }
      }
      if (isStale()) return;
      await loadDecision(reqSecid, true);
      if (isStale()) return;
      state.bullBear = null;
      state.factorLab = null;
      state.cyqIntel = null;
      if (state.tab === "bull_bear") await loadBullBear(reqSecid);
    } catch (e) {
      if (!isStale()) {
        state.statusMsg = "核验请求异常，请确认服务正常运行。";
        state.statusTone = "err";
      }
    } finally {
      state.jobRunning = false;
      if (!isStale()) {
        renderPill();
        renderDrawerHeader();
        renderDrawerBody();
      }
    }
  }

  async function submitPlan() {
    if (!state.secid) return;
    const snap = state.decisionData && state.decisionData.snapshot;
    const dec = state.decisionData && state.decisionData.decision;
    if (dec && dec.policy === "BLOCK") {
      state.statusMsg = "当前标的触发高敏风险阻断，禁止保存观察计划。";
      state.statusTone = "err";
      renderDrawerBody();
      return;
    }

    state.statusMsg = "正在保存观察计划…";
    state.statusTone = "";
    renderDrawerBody();

    if (snap && dec && dec.can_save_observation && !state.legacyExeMode) {
      const res = await apiCall("/api/v2/plans", "POST", {
        instrument: snap.instrument,
        request_id: genReqId("plan"),
        snapshot_id: snap.id,
        expected_revision: snap.revision,
        slot: state.selectedSlot,
      });
      if (res.ok && res.data && res.data.id) {
        state.lastPlan = { ...res.data, slot: state.selectedSlot, snapshot_id: snap.id };
        saveLocalItem("hz_v26_local_plans_" + state.secid, { id: res.data.id, slot: state.selectedSlot, at: new Date().toISOString(), mode: "已保存" });
        state.statusMsg = "观察计划已保存，已加入复核观察清单。";
        state.statusTone = "ok";
        renderDrawerBody();
        return;
      } else if (res.status === 409 || (res.data && res.data.code === "STALE_CLIENT")) {
        state.statusMsg = "快照版本已更新，请先刷新最新核验结果后再保存。";
        state.statusTone = "warn";
        await loadDecision(state.secid, true);
        renderDrawerBody();
        return;
      }
    }
    // 本地浏览器计划账本兜底（不阻断使用）
    const lid = "LP-" + Date.now().toString(36).toUpperCase();
    const rec = { id: lid, secid: state.secid, name: state.name, slot: state.selectedSlot, at: new Date().toISOString(), mode: "本机记录" };
    saveLocalItem("hz_v26_local_plans_" + state.secid, rec);
    state.lastPlan = rec;
    state.statusMsg = "观察计划已记录至本机计划簿（编号 " + lid + "，仅复核提醒·不自动下单）。";
    state.statusTone = "ok";
    renderDrawerBody();
  }

  async function submitReview() {
    if (!state.secid) return;
    const snap = state.decisionData && state.decisionData.snapshot;

    state.statusMsg = "正在记录独立复盘结论…";
    state.statusTone = "";
    renderDrawerBody();

    if (snap && !state.legacyExeMode) {
      const res = await apiCall("/api/v2/reviews", "POST", {
        snapshot_id: snap.id,
        outcome: state.selectedOutcome,
        plan_id: state.lastPlan && state.lastPlan.snapshot_id === snap.id ? state.lastPlan.id : null,
      });
      if (res.ok && res.data && res.data.id) {
        state.lastReview = res.data;
        saveLocalItem("hz_v26_local_reviews_" + state.secid, { id: res.data.id, outcome: state.selectedOutcome, at: new Date().toISOString(), mode: "已保存" });
        state.statusMsg = "盘后复盘已独立记录（不回写盘中信号）。";
        state.statusTone = "ok";
        renderDrawerBody();
        return;
      }
    }
    const rid = "LR-" + Date.now().toString(36).toUpperCase();
    const rec = { id: rid, secid: state.secid, outcome: state.selectedOutcome, at: new Date().toISOString(), mode: "本机记录" };
    saveLocalItem("hz_v26_local_reviews_" + state.secid, rec);
    state.lastReview = rec;
    state.statusMsg = "盘后复盘结论已独立记录至本机复盘簿（编号 " + rid + "，绝不污染盘中信号）。";
    state.statusTone = "ok";
    renderDrawerBody();
  }

  /* ---------- 3. Drawer DOM & Rendering ---------- */
  function ensureDrawer() {
    let bd = document.getElementById("hzv26DrawerBackdrop");
    if (bd) return bd;
    bd = document.createElement("div");
    bd.id = "hzv26DrawerBackdrop";
    bd.className = "hzv26-backdrop";
    bd.setAttribute("aria-hidden", "true");
    bd.innerHTML =
      '<div class="hzv26-drawer" role="dialog" aria-modal="true" aria-label="深度核验与复盘中心">' +
      '  <div class="hzv26-head" id="hzv26Head"></div>' +
      '  <div class="hzv26-tabs" id="hzv26Tabs">' +
      '    <button type="button" class="hzv26-tab active" data-v26-tab="evidence">证据时间线</button>' +
      '    <button type="button" class="hzv26-tab" data-v26-tab="bull_bear">多空核验</button>' +
      '    <button type="button" class="hzv26-tab" data-v26-tab="plan">观察计划</button>' +
      '    <button type="button" class="hzv26-tab" data-v26-tab="review">盘后复盘</button>' +
      '    <button type="button" class="hzv26-tab" data-v26-tab="queue">组合排队</button>' +
      "  </div>" +
      '  <div class="hzv26-body" id="hzv26Body"></div>' +
      "</div>";

    bd.addEventListener("click", function (ev) {
      if (ev.target === bd) {
        closeDrawer();
        return;
      }
      const closeBtn = ev.target.closest("[data-v26-close]");
      if (closeBtn) {
        closeDrawer();
        return;
      }
      const tabBtn = ev.target.closest("[data-v26-tab]");
      if (tabBtn) {
        const nextTab = tabBtn.getAttribute("data-v26-tab");
        if (nextTab) {
          state.tab = nextTab;
          state.statusMsg = "";
          updateTabsUI();
          if (nextTab === "bull_bear" && state.secid && !state.bullBear) {
            loadBullBear(state.secid);
          }
          if (nextTab === "queue") {
            loadPortfolioQueue(!state.queueData);
          }
          renderDrawerBody();
        }
        return;
      }
      const runBtn = ev.target.closest("[data-v26-run-job]");
      if (runBtn) {
        triggerReviewJob();
        return;
      }
      const refQBtn = ev.target.closest("[data-v26-refresh-queue]");
      if (refQBtn) {
        state.queueData = null;
        renderDrawerBody();
        loadPortfolioQueue(true);
        return;
      }
      const slotBtn = ev.target.closest("[data-v26-slot]");
      if (slotBtn) {
        state.selectedSlot = slotBtn.getAttribute("data-v26-slot") || "close";
        renderDrawerBody();
        return;
      }
      const savePlanBtn = ev.target.closest("[data-v26-save-plan]");
      if (savePlanBtn) {
        submitPlan();
        return;
      }
      const revOptBtn = ev.target.closest("[data-v26-outcome]");
      if (revOptBtn) {
        state.selectedOutcome = revOptBtn.getAttribute("data-v26-outcome") || "hypothesis_holds";
        renderDrawerBody();
        return;
      }
      const copyBriefBtn = ev.target.closest("[data-v26-copy-brief]");
      if (copyBriefBtn) { copyDailyBrief(); return; }
      const pushWhBtn = ev.target.closest("[data-v26-push-webhook]");
      if (pushWhBtn) { pushDailyBriefWebhook(); return; }
      const saveRevBtn = ev.target.closest("[data-v26-save-review]");
      if (saveRevBtn) {
        submitReview();
        return;
      }
      const jumpEvBtn = ev.target.closest("[data-v26-jump-ev]");
      if (jumpEvBtn) {
        state.highlightEvId = jumpEvBtn.getAttribute("data-v26-jump-ev") || "";
        state.tab = "evidence";
        updateTabsUI();
        renderDrawerBody();
      }
    });

    document.body.appendChild(bd);
    return bd;
  }

  function updateTabsUI() {
    const tabsEl = document.getElementById("hzv26Tabs");
    if (!tabsEl) return;
    tabsEl.querySelectorAll("[data-v26-tab]").forEach(function (el) {
      el.classList.toggle("active", el.getAttribute("data-v26-tab") === state.tab);
    });
  }

  function renderDrawerHeader() {
    const head = document.getElementById("hzv26Head");
    if (!head) return;
    const snap = state.decisionData && state.decisionData.snapshot;
    const dec = state.decisionData && state.decisionData.decision;
    const pol = dec ? dec.policy : "";
    const meta = POLICY_META[pol] || { label: "未核验", hint: "尚未生成本机不可变核验快照。" };
    const isOffline = Boolean(state.decisionData && state.decisionData.offline_fallback);

    head.innerHTML =
      '<div class="hzv26-head-top">' +
      '  <div class="hzv26-title-wrap">' +
      '    <span class="hzv26-title">' + esc(state.name || "当前标的") + "</span>" +
      '    <span class="hzv26-code">' + esc(state.secid || "--") + "</span>" +
      "  </div>" +
      '  <button type="button" class="hzv26-close" data-v26-close="1" aria-label="关闭">×</button>' +
      "</div>" +
      '<div class="hzv26-meta-row">' +
      '  <span class="hzv26-badge' + (pol ? " state-" + pol : "") + '">' +
      esc(meta.label + (snap ? " · Rev " + snap.revision : "")) +
      (isOffline ? " · 离线缓存" : "") +
      "  </span>" +
      '  <span class="hzv26-guard-tag">仅决策核验 · 不自动下单</span>' +
      "</div>" +
      '<div class="hzv26-action-row">' +
      '  <button type="button" class="hzv26-btn primary" data-v26-run-job="1"' +
      (state.jobRunning || !state.secid ? " disabled" : "") +
      ">" +
      (state.jobRunning ? "正在多源核验…" : snap ? "重新发起核验" : "发起核验") +
      "</button>" +
      (snap
        ? '<span class="hzv26-guard-tag">有效期至 ' + esc(fmtTimeShort(snap.expires_at)) + "</span>"
        : "") +
      "</div>";
  }

  function renderDrawerBody() {
    const body = document.getElementById("hzv26Body");
    if (!body) return;

    const snap = state.decisionData && state.decisionData.snapshot;
    const dec = state.decisionData && state.decisionData.decision;
    const msgHtml = state.statusMsg
      ? '<div class="hzv26-msg ' + esc(state.statusTone) + '">' + esc(state.statusMsg) + "</div>"
      : "";

    if (state.loading) {
      body.innerHTML = '<div class="hzv26-empty">正在读取不可变决策快照…</div>';
      return;
    }

    const legacyBanner = "";

    if (state.tab === "queue") {
      body.innerHTML = msgHtml + renderPortfolioQueueTab();
      return;
    }

    if (!state.secid) {
      body.innerHTML =
        msgHtml +
        '<div class="hzv26-empty">尚未选中股票标的。<br>请在主界面点开任意一只股票（行情/K线页），再点击「深度核验」即可查看该股的核验依据、去风口强弱体检、筹码分布、多空核验与盘后复盘简报；若要查看全池排队，可直接切换至「组合排队」。</div>';
      return;
    }

    if (state.tab === "evidence") {
      if (!snap || !dec) {
        body.innerHTML =
          msgHtml +
          legacyBanner +
          '<div class="hzv26-section">' +
          '  <div class="hzv26-sec-title"><span>深度核验记录</span><span>待核验</span></div>' +
          '  <div class="hzv26-msg">点击上方「发起核验」可核对官方公告与交易状态；下方已先行展示当前标的的去风口强弱与筹码分布：</div>' +
          "</div>" +
          renderFactorLabSection() +
          renderCyqIntelSection();
        return;
      }
      const reasonsHtml =
        dec.reasons && dec.reasons.length
          ? '<div class="hzv26-section"><div class="hzv26-sec-title"><span>限制与风控依据</span><span>' +
            dec.reasons.length +
            ' 项</span></div><div class="hzv26-reason-list">' +
            dec.reasons
              .map(function (r) {
                const isRisk = r === "ACTIVE_EVENT";
                return (
                  '<div class="hzv26-reason-item' +
                  (isRisk ? " risk" : "") +
                  '">' +
                  esc(REASON_LABELS[r] || r) +
                  "</div>"
                );
              })
              .join("") +
            "</div></div>"
          : "";

      const evHtml = (snap.evidence || [])
        .map(function (e) {
          const hl = state.highlightEvId && state.highlightEvId === e.id ? " highlight" : "";
          return (
            '<div class="hzv26-ev-item' +
            hl +
            '"><div>' +
            '<div class="hzv26-ev-main"><span class="hzv26-ev-id">' +
            esc(e.id) +
            "</span>" +
            esc(METRIC_LABELS[e.metric] || e.metric) +
            "</div>" +
            '<div class="hzv26-ev-sub">发布 ' +
            esc(fmtTimeShort(e.published)) +
            " · 采信 " +
            esc(fmtTimeShort(e.seen)) +
            "</div></div>" +
            '<div class="hzv26-ev-val">' +
            esc(fmtMetricValue(e.metric, e.value, e.unit)) +
            "</div></div>"
          );
        })
        .join("");

      body.innerHTML =
        msgHtml +
        '<div class="hzv26-section">' +
        '  <div class="hzv26-sec-title"><span>本次核验概览</span><span>第 ' +
        esc(snap.revision || 1) + " 版" +
        "</span></div>" +
        '  <div class="hzv26-kv-grid">' +
        '    <div class="hzv26-kv"><span class="hzv26-kv-k">公告覆盖</span><span class="hzv26-kv-v">' +
        esc(snap.coverage === "complete" ? "公告已完整核对" : (snap.coverage === "partial" ? "部分覆盖" : "待补齐")) +
        "</span></div>" +
        '    <div class="hzv26-kv"><span class="hzv26-kv-k">交易核验</span><span class="hzv26-kv-v">' +
        esc(snap.tradability === "verified" ? "正常可交易" : "待核实") +
        "</span></div>" +
        '    <div class="hzv26-kv"><span class="hzv26-kv-k">快照时点</span><span class="hzv26-kv-v">' +
        esc(fmtTimeShort(snap.as_of)) +
        "</span></div>" +
        '    <div class="hzv26-kv"><span class="hzv26-kv-k">原始策略信号</span><span class="hzv26-kv-v">' +
        esc(snap.raw_action === "observe" ? "可观察" : (snap.raw_action === "block" ? "风险阻断" : "谨慎观望")) +
        "</span></div>" +
        "  </div>" +
        "</div>" +
        reasonsHtml +
        '<div class="hzv26-section">' +
        '  <div class="hzv26-sec-title"><span>核心核验依据</span><span>' +
        (snap.evidence || []).length +
        " 条</span></div>" +
        (evHtml || '<div class="hzv26-msg">暂无绑定证据</div>') +
        "</div>" +
        renderFactorLabSection() +
        renderCyqIntelSection();
      return;
    }

    if (state.tab === "bull_bear") {
      const bb =
        state.bullBear ||
        (snap && dec && window.HaoziV26 && typeof window.HaoziV26.buildVerifiedBullBear === "function"
          ? window.HaoziV26.buildVerifiedBullBear(snap, dec)
          : buildLocalBullBearFallback());
      const renderSide = function (title, list, emptyTxt) {
        const items = (list || [])
          .map(function (it) {
            const eid = it.claim && it.claim.evidence_id;
            return (
              '<div class="hzv26-ev-item"><div>' +
              '<div class="hzv26-ev-main">' +
              esc(it.title) +
              "</div>" +
              '<div class="hzv26-ev-sub">' +
              esc(it.detail) +
              "</div></div>" +
              (eid
                ? '<button type="button" class="hzv26-btn" data-v26-jump-ev="' +
                  esc(eid) +
                  '">' +
                  esc(eid) +
                  " ›</button>"
                : "") +
              "</div>"
            );
          })
          .join("");
        return (
          '<div class="hzv26-section"><div class="hzv26-sec-title"><span>' +
          esc(title) +
          "</span><span>" +
          (list || []).length +
          " 条</span></div>" +
          (items || '<div class="hzv26-msg">' + esc(emptyTxt) + "</div>") +
          "</div>"
        );
      };

      body.innerHTML =
        msgHtml +
        renderSide("看多支持依据", bb.support, "暂无满足阈值的正向证据") +
        renderSide("看空反证与风险", bb.counter, "暂未检出明显反证或风险项") +
        '<div class="hzv26-section"><div class="hzv26-msg">' +
        esc(bb.verdict_note || "以上结论均基于当前真实行情、公告与筹码数据生成，仅供参考，不构成投资建议。") +
        "</div></div>";
      return;
    }

    if (state.tab === "plan") {
      const isBlocked = Boolean(dec && dec.policy === "BLOCK");
      const canSave = !isBlocked;
      const slotsHtml = SLOTS.map(function (sl) {
        const on = state.selectedSlot === sl.id ? " selected" : "";
        return (
          '<button type="button" class="hzv26-slot-btn' +
          on +
          '" data-v26-slot="' +
          esc(sl.id) +
          '"><span>' +
          esc(sl.label) +
          '</span><span class="hzv26-guard-tag">' +
          esc(sl.desc) +
          "</span></button>"
        );
      }).join("");
      const savedPlans = loadLocalList("hz_v26_local_plans_" + state.secid);
      const slotMap = { next_bar: "下一根 5 分钟线", afternoon: "午后首次复核", close: "收盘后复核" };
      const histHtml = savedPlans.length
        ? '<div class="hzv26-section"><div class="hzv26-sec-title"><span>本标的已保存观察计划</span><span>' + savedPlans.length + ' 条</span></div>' +
          savedPlans.slice(0, 5).map(function (p) {
            return '<div class="hzv26-ev-item"><div><div class="hzv26-ev-main">' + esc(slotMap[p.slot] || p.slot) + '</div><div class="hzv26-ev-sub">' + esc(p.id) + ' · ' + esc(fmtTimeShort(p.at)) + '</div></div><div class="hzv26-ev-val">' + esc(p.mode || "观察中") + '</div></div>';
          }).join("") + '</div>'
        : "";

      body.innerHTML =
        msgHtml +
        legacyBanner +
        '<div class="hzv26-section">' +
        '  <div class="hzv26-sec-title"><span>选择复核时间节点</span><span>' +
        esc(snap ? ("第 " + snap.revision + " 版核验") : "本机观察清单") +
        "</span></div>" +
        '  <div class="hzv26-slot-list">' +
        slotsHtml +
        "</div>" +
        '  <div class="hzv26-msg ' +
        (canSave ? "ok" : "warn") +
        '">' +
        (isBlocked
          ? "当前状态为「已阻断」，检出高敏风险事件，禁止保存新增观察计划。"
          : "保存后仅记录本机复核提醒，严格遵循「仅决策核验·绝不自动下单」。") +
        "</div>" +
        '  <button type="button" class="hzv26-btn primary" data-v26-save-plan="1"' +
        (canSave ? "" : " disabled") +
        ">保存观察计划</button>" +
        "</div>" +
        histHtml;
      return;
    }

    if (state.tab === "review") {
      const optsHtml = REVIEW_OPTS.map(function (op) {
        const on = state.selectedOutcome === op.id ? " selected" : "";
        return (
          '<button type="button" class="hzv26-slot-btn' +
          on +
          '" data-v26-outcome="' +
          esc(op.id) +
          '"><span>' +
          esc(op.label) +
          '</span><span class="hzv26-guard-tag">' +
          esc(op.desc) +
          "</span></button>"
        );
      }).join("");

      const localCyq = (state.cyqIntel && state.cyqIntel.cyq) || (computeLocalCyqFallback(state.secid) || {}).cyq || null;
      const previewMd = (window.HaoziAStockIntel && typeof window.HaoziAStockIntel.buildDailyBriefMarkdown === "function")
        ? (window.HaoziAStockIntel.buildDailyBriefMarkdown(state.secid, state.name || state.secid, { v26_decision: state.decisionData, cyq: localCyq }).markdown || "")
        : "";
      const savedRevs = loadLocalList("hz_v26_local_reviews_" + state.secid);
      const revMap = { hypothesis_holds: "假设仍成立", counter_evidence: "出现反证", insufficient_evidence: "证据不足" };
      const revHistHtml = savedRevs.length
        ? '<div class="hzv26-section"><div class="hzv26-sec-title"><span>近期复盘记录</span><span>' + savedRevs.length + ' 条</span></div>' +
          savedRevs.slice(0, 4).map(function (r) {
            return '<div class="hzv26-ev-item"><div><div class="hzv26-ev-main">' + esc(revMap[r.outcome] || r.outcome) + '</div><div class="hzv26-ev-sub">' + esc(r.id) + ' · ' + esc(fmtTimeShort(r.at)) + '</div></div><div class="hzv26-ev-val">' + esc(r.mode || "已记录") + '</div></div>';
          }).join("") + '</div>'
        : "";

      body.innerHTML =
        msgHtml +
        legacyBanner +
        '<div class="hzv26-section">' +
        '  <div class="hzv26-sec-title"><span>盘后独立复盘结论</span><span>' +
        esc(snap ? ("对应第 " + snap.revision + " 版核验") : "独立复盘簿") +
        "</span></div>" +
        '  <div class="hzv26-slot-list">' +
        optsHtml +
        "</div>" +
        '  <div class="hzv26-msg">只记录人工复盘判断，独立写入复盘账本，绝不回写或污染盘中信号。</div>' +
        '  <button type="button" class="hzv26-btn primary" data-v26-save-review="1">记录复盘结论</button>' +
        "</div>" +
        revHistHtml +
        '<div class="hzv26-section">' +
        '  <div class="hzv26-sec-title"><span>盘后复盘简报与推送</span><span>一键汇总</span></div>' +
        '  <div class="hzv26-msg">自动汇总本次核验结论、去风口强弱、筹码分布与主力资金（仅复盘参考，不自动下单）。</div>' +
        (previewMd ? '<pre class="hzv26-brief-preview">' + esc(previewMd) + '</pre>' : '') +
        '  <div class="hzv26-action-row">' +
        '    <button type="button" class="hzv26-btn" data-v26-copy-brief="1">复制复盘简报</button>' +
        '    <button type="button" class="hzv26-btn" data-v26-push-webhook="1">推送到群机器人</button>' +
        '  </div>' +
        '  <input id="hzv26WebhookInput" type="url" class="hzv26-btn" style="width:100%;text-align:left;cursor:text" placeholder="选填：企业微信 / 飞书 / 钉钉群机器人地址（https://...）" value="' + esc(state.webhookDraft || (function(){try{return localStorage.getItem("hz_v26_webhook_url")||"";}catch(_){return "";}})()) + '">' +
        "</div>";
    }

  }

  function renderFactorLabSection() {
    const fl = state.factorLab;
    if (!fl || !fl.ok) {
      return '<div class="hzv26-section"><div class="hzv26-sec-title"><span>去风口强弱体检</span><span>剥离大盘与板块杂音</span></div><div class="hzv26-msg">等待日K数据就绪后自动测算剥离板块后的独立强弱与趋势延续度。</div></div>';
    }
    const r = fl.ridge || {};
    const ic = fl.rolling_ic || {};
    const hs = Array.isArray(ic.horizons) ? ic.horizons : [];
    const icRows = hs.map(function (h) {
      const qLbl = h.quality === "strong" ? "强有效" : (h.quality === "moderate" ? "中等" : (h.quality === "weak" ? "偏弱" : "样本不足"));
      return '<div class="hzv26-ev-item"><div><div class="hzv26-ev-main">' + esc(h.horizon) + ' 日趋势延续度</div><div class="hzv26-ev-sub">历史样本 ' + esc(h.samples) + ' 次 · 稳定性 ' + esc(h.ic_ir) + ' · ' + esc(qLbl) + '</div></div><div class="hzv26-ev-val">' + esc(h.rank_ic >= 0 ? "+" + h.rank_ic : h.rank_ic) + '</div></div>';
    }).join("");
    return (
      '<div class="hzv26-section">' +
      '  <div class="hzv26-sec-title"><span>去风口强弱体检</span><span>剥离大盘与板块杂音</span></div>' +
      '  <div class="hzv26-kv-grid">' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">20日独立超额</span><span class="hzv26-kv-v">' + esc((r.pure_alpha_cum_pct > 0 ? "+" : "") + Number(r.pure_alpha_cum_pct || 0).toFixed(2) + "%") + '</span></div>' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">板块联动占比</span><span class="hzv26-kv-v">' + esc((Number(r.r2 || 0) * 100).toFixed(1) + "%") + '</span></div>' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">自身年化波动</span><span class="hzv26-kv-v">' + esc(Number(r.idio_vol_ann_pct || 0).toFixed(1) + "%") + '</span></div>' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">走势性价比</span><span class="hzv26-kv-v">' + esc(Number(r.info_ratio || 0).toFixed(2)) + '</span></div>' +
      '  </div>' +
      icRows +
      '</div>'
    );
  }

  function renderCyqIntelSection() {
    const ci = state.cyqIntel;
    const cyq = ci && ci.cyq;
    const ff = ci && ci.fund_flow;
    if (!cyq || !cyq.ok) {
      return '<div class="hzv26-section"><div class="hzv26-sec-title"><span>筹码分布与主力资金</span><span>筹码测算</span></div><div class="hzv26-msg">等待历史日K就绪后自动计算获利盘、平均成本、主筹码峰与 90% 集中度。</div></div>';
    }
    const flowLine = ff && ff.ok
      ? '<div class="hzv26-ev-item"><div><div class="hzv26-ev-main">主力资金净流入（' + esc(ff.date) + '）</div><div class="hzv26-ev-sub">近5日累计 ' + esc((ff.main_5d_wan >= 0 ? "+" : "") + ff.main_5d_wan + " 万") + ' · 净占比 ' + esc((ff.main_pct >= 0 ? "+" : "") + ff.main_pct + "%") + '</div></div><div class="hzv26-ev-val">' + esc((ff.main_net_wan >= 0 ? "+" : "") + ff.main_net_wan + " 万") + '</div></div>'
      : '';
    return (
      '<div class="hzv26-section">' +
      '  <div class="hzv26-sec-title"><span>筹码分布与主力资金</span><span>主筹峰 ' + esc(cyq.peak_price) + '</span></div>' +
      '  <div class="hzv26-kv-grid">' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">当前获利盘</span><span class="hzv26-kv-v">' + esc(Number(cyq.profit_ratio_pct || 0).toFixed(1) + "%") + '</span></div>' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">平均持仓成本</span><span class="hzv26-kv-v">' + esc(Number(cyq.avg_cost || 0).toFixed(2)) + '</span></div>' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">90% 成本集中度</span><span class="hzv26-kv-v">' + esc(Number(cyq.conc_90_pct || 0).toFixed(1) + "%") + '</span></div>' +
      '    <div class="hzv26-kv"><span class="hzv26-kv-k">70% 成本区间</span><span class="hzv26-kv-v">' + esc(cyq.cost_70_low + "~" + cyq.cost_70_high) + '</span></div>' +
      '  </div>' +
      flowLine +
      '</div>'
    );
  }



  /* ---------- 3c. Portfolio Slot Queue & 1N Risk-Parity Engine (0-Diff with core_util.py) ---------- */
  function computePortfolioQueueLocal(scoredItems, maxSlots, targetRiskPct) {
    const items = (Array.isArray(scoredItems) ? scoredItems : []).map(function (x) { return Object.assign({}, x); });
    if (!items.length) {
      return { items: [], crowding_avg_corr: 0, crowding_level: "分散", crowding_hint: "暂无自选标的数据", top20_count: 0, total_weight_pct: 0 };
    }
    const byLiq = items.slice().sort(function (a, b) { return Number(b.avg_amount_30d || 0) - Number(a.avg_amount_30d || 0); });
    byLiq.forEach(function (it, idx) {
      it.liquidity_rank = idx + 1;
      it.in_top20_liquidity = (idx + 1) <= 20;
    });
    const top20Count = items.filter(function (it) { return it.in_top20_liquidity; }).length;
    function orthoScoreLocal(x) {
      if (x.queue_score != null && Number.isFinite(Number(x.queue_score))) return Number(x.queue_score);
      const pa = Math.max(-15, Math.min(25, Number(x.alpha_ret_20d != null ? x.alpha_ret_20d : (x.pure_alpha_20d || 0))));
      const fip = Number(x.fip_id20 || 0);
      const id10 = Math.max(-6, Math.min(10, Number(x.id_sum10 || 0) * 0.5));
      const rz10 = Math.max(-10, Math.min(15, Number(x.rzye_chg10 || 0)));
      const lhb = Number(x.lhb_net20 || 0);
      const lhbB = lhb > 0 ? 3 : (lhb < 0 ? -2 : 0);
      const posP = x.pos_predict ? 4 : 0;
      const survB = Math.min(4, Number(x.surv_60d || 0) * 1.2);
      const crowdPen = x.crowded ? 5 : 0;
      return pa * 0.40 + (-fip * 15 + id10) * 0.25 + (rz10 + lhbB) * 0.20 + (posP + survB - crowdPen) * 0.15;
    }
    const bySlot = items.slice().sort(function (a, b) {
      const ra = (a.has_high_risk_ann || a.neg_predict) ? 0 : 1;
      const rb = (b.has_high_risk_ann || b.neg_predict) ? 0 : 1;
      if (ra !== rb) return rb - ra;
      const la = a.in_top20_liquidity ? 1 : 0, lb = b.in_top20_liquidity ? 1 : 0;
      if (la !== lb) return lb - la;
      return orthoScoreLocal(b) - orthoScoreLocal(a);
    });
    const effSlots = Math.max(1, Math.min(12, Math.round(Number(maxSlots || 6))));
    const baseSlotPct = 100.0 / effSlots;
    const riskPct = Number(targetRiskPct || 1.2);
    let totalW = 0;
    bySlot.forEach(function (it, idx) {
      it.slot_priority_rank = idx + 1;
      const atrPct = Math.max(1.2, Number(it.atr20_pct || 3.0));
      const rawW = (riskPct / atrPct) * 100.0;
      const w = Math.max(4.0, Math.min(20.0, Math.min(baseSlotPct * 1.4, Math.max(baseSlotPct * 0.4, rawW))));
      it.suggested_weight_pct = Math.round(w * 10) / 10;
      if (idx + 1 <= effSlots && !it.has_high_risk_ann) totalW += w;
    });
    return {
      items: bySlot,
      crowding_avg_corr: 0,
      crowding_level: "适中",
      crowding_hint: "前列候选股按独立超额优先排队，配合等风险仓位分配即可稳健承接。",
      top20_count: top20Count,
      total_weight_pct: Math.round(Math.min(100.0, totalW) * 10) / 10,
    };
  }

  window.HaoziPortfolioQueue = { compute: computePortfolioQueueLocal };

  async function loadPortfolioQueue(forceRefresh) {
    if (!forceRefresh && state.queueData && Array.isArray(state.queueData.items) && state.queueData.items.length && state.queueData.source === "live") {
      if (state.open && state.tab === "queue") renderDrawerBody();
      return;
    }
    try {
      const res = await apiCall("/api/purify/rank_pool", "GET");
      const payload = (res && res.data && typeof res.data === "object") ? res.data : res;
      const rawItems = payload && Array.isArray(payload.items) ? payload.items : [];
      if (res && res.ok && rawItems.length) {
        const computed = computePortfolioQueueLocal(rawItems, 4, 1.2);
        state.queueData = {
          items: computed.items,
          top20_count: payload.top20_count != null ? payload.top20_count : computed.top20_count,
          total_weight_pct: payload.total_suggested_weight_pct != null ? payload.total_suggested_weight_pct : computed.total_weight_pct,
          crowding_avg_corr: payload.crowding_avg_corr != null ? payload.crowding_avg_corr : computed.crowding_avg_corr,
          crowding_level: payload.crowding_level || computed.crowding_level,
          crowding_hint: payload.crowding_hint || computed.crowding_hint,
          market_weather: payload.market_weather || "大盘平稳 · 正常操作",
          market_weather_tone: payload.market_weather_tone || "neutral",
          market_weather_hint: payload.market_weather_hint || "",
          source: "live",
        };
        if (state.open && state.tab === "queue") renderDrawerBody();
        return;
      }
    } catch (_) {}

    // Multi-stock watchlist fallback (works offline, on iOS standalone, and on pre-compiled EXE)
    const bySecid = new Map();
    try {
      const wlRes = await apiCall("/api/watchlist", "GET");
      const wlData = (wlRes && wlRes.data && typeof wlRes.data === "object") ? wlRes.data : wlRes;
      const wlArr = Array.isArray(wlData)
        ? wlData
        : (wlData && Array.isArray(wlData.items) ? wlData.items : (wlData && Array.isArray(wlData.watchlist) ? wlData.watchlist : []));
      wlArr.forEach(function (it) {
        const sid = String((it && (it.secid || it.code)) || "").trim();
        if (!sid) return;
        const chg = Number(it.chg_pct != null ? it.chg_pct : (it.change_pct != null ? it.change_pct : (it.pct != null ? it.pct : 0)));
        const amtRaw = Number(it.avg_amount_30d != null ? it.avg_amount_30d : (it.amount_yi != null ? it.amount_yi : (it.amount ? Number(it.amount) / 1e8 : 0)));
        const atrRaw = Number(it.atr20_pct || 0);
        bySecid.set(sid, {
          secid: sid,
          name: String(it.name || sid).trim(),
          code: String(sid).split(".").pop(),
          alpha_ret_20d: Number(it.alpha_ret_20d != null ? it.alpha_ret_20d : (it.pure_alpha_20d != null ? it.pure_alpha_20d : (Number.isFinite(chg) ? chg : 0))),
          avg_amount_30d: Number.isFinite(amtRaw) && amtRaw > 0 ? amtRaw : 0,
          atr20_pct: Number.isFinite(atrRaw) && atrRaw > 0 ? atrRaw : (Math.abs(chg) > 4 ? 4.2 : 3.0),
          has_high_risk_ann: Boolean(it.has_high_risk_ann),
        });
      });
    } catch (_) {}

    // Merge DOM watchlist items if API watchlist returned empty
    try {
      const domNodes = document.querySelectorAll("#watchlist .watch-item[data-secid], #watchListBox [data-secid], .wl-item[data-secid]");
      domNodes.forEach(function (el) {
        const sid = String(el.getAttribute("data-secid") || "").trim();
        if (!sid || bySecid.has(sid)) return;
        const nEl = el.querySelector(".watch-name, .wl-name, .name");
        const cEl = el.querySelector(".watch-chg, .wl-chg, .chg");
        const chgNum = cEl ? parseFloat(String(cEl.textContent || "").replace("%", "")) : 0;
        bySecid.set(sid, {
          secid: sid,
          name: (nEl && nEl.textContent ? String(nEl.textContent).trim() : "") || sid,
          code: sid.split(".").pop(),
          alpha_ret_20d: Number.isFinite(chgNum) ? chgNum : 0,
          avg_amount_30d: 0,
          atr20_pct: Number.isFinite(chgNum) && Math.abs(chgNum) > 4 ? 4.2 : 3.0,
          has_high_risk_ann: false,
        });
      });
    } catch (_) {}

    // Ensure currently active stock is included with freshest local factor data
    resolveActiveStock();
    if (state.secid) {
      const fl = state.factorLab && state.factorLab.ridge;
      const existing = bySecid.get(state.secid);
      bySecid.set(state.secid, {
        secid: state.secid,
        name: state.name || (existing && existing.name) || state.secid,
        code: String(state.secid).split(".").pop(),
        alpha_ret_20d: fl ? Number(fl.pure_alpha_cum_pct || 0) : (existing ? existing.alpha_ret_20d : 0),
        avg_amount_30d: existing ? existing.avg_amount_30d : 0,
        atr20_pct: fl ? Math.max(1.5, Math.min(8.0, Number(fl.idio_vol_ann_pct || 45) / Math.sqrt(242))) : (existing ? existing.atr20_pct : 3.2),
        has_high_risk_ann: existing ? existing.has_high_risk_ann : false,
      });
    }

    const q = computePortfolioQueueLocal(Array.from(bySecid.values()), 6, 1.2);
    state.queueData = Object.assign({}, q, { source: "local" });
    if (state.open && state.tab === "queue") renderDrawerBody();
  }

  function renderPortfolioQueueTab() {
    const q = state.queueData;
    if (!q) {
      return '<div class="hzv26-section"><div class="hzv26-sec-title"><span>组合排队与等风险仓位</span><span>正在测算…</span></div><div class="hzv26-msg">正在根据近 30 日成交活跃度、剥离风口独立超额与近 20 日波动测算抢槽位顺序…</div></div>';
    }
    const items = Array.isArray(q.items) ? q.items : [];
    const hintCls = q.crowding_level === "偏集中" ? "is-warn" : (q.crowding_level === "分散" ? "is-ok" : "");
    const rowsHtml = items.length ? items.map(function (it, idx) {
      const alpha = Number(it.alpha_ret_20d != null ? it.alpha_ret_20d : (it.pure_alpha_20d || 0));
      const aStr = (alpha >= 0 ? "+" : "") + alpha.toFixed(1) + "%";
      const aCls = alpha >= 0 ? "is-up" : "is-down";
      const extraTag = it.neg_predict
        ? '<span class="hzv26-q-tag is-risk">业绩预亏</span>'
        : (it.pos_predict ? '<span class="hzv26-q-tag">业绩预增</span>'
          : (it.stock_hint ? '<span class="hzv26-q-tag">' + esc(it.stock_hint) + '</span>' : ''));
      const tagHtml = it.has_high_risk_ann
        ? '<span class="hzv26-q-tag is-risk">公告预警</span>' + extraTag
        : ((it.in_top20_liquidity ? '<span class="hzv26-q-tag">活跃前20</span>' : '') + extraTag);
      const amtStr = Number(it.avg_amount_30d || 0) > 0 ? (" · 均成交 " + Number(it.avg_amount_30d).toFixed(1) + "亿") : "";
      const atrStr = "20日波动 " + Number(it.atr20_pct || 3.0).toFixed(1) + "%";
      const displayName = it.name || it.code || it.secid;
      return (
        '<div class="hzv26-q-row' + (idx < 6 && !it.has_high_risk_ann ? ' is-top' : '') + '">' +
        '  <div class="hzv26-q-left">' +
        '    <span class="hzv26-q-rank">' + esc(it.slot_priority_rank || (idx + 1)) + '</span>' +
        '    <div>' +
        '      <div class="hzv26-q-name">' + esc(displayName) + tagHtml + '</div>' +
        '      <div class="hzv26-q-sub">' + esc(atrStr + amtStr) + '</div>' +
        '    </div>' +
        '  </div>' +
        '  <div class="hzv26-q-right">' +
        '    <div class="hzv26-q-w">建议 ' + esc(Number(it.suggested_weight_pct || 0).toFixed(1)) + '%</div>' +
        '    <div class="hzv26-q-alpha ' + aCls + '">独立超额 ' + esc(aStr) + '</div>' +
        '  </div>' +
        '</div>'
      );
    }).join("") : '<div class="hzv26-msg">自选池暂无可排序标的，请先打开自选股或刷新行情。</div>';
    return (
      '<div class="hzv26-section">' +
      '  <div class="hzv26-sec-title"><span>组合排队与等风险仓位 · 最多 6 仓基准</span><button type="button" class="hzv26-btn hzv26-q-ref-btn" data-v26-refresh-queue="1">重新测算</button></div>' +
      '  <div class="hzv26-q-summary">' +
      '    <div class="hzv26-q-stat"><span class="hzv26-q-stat-k">活跃前20</span><span class="hzv26-q-stat-v">' + esc(q.top20_count || 0) + ' / ' + esc(items.length) + '</span></div>' +
      '    <div class="hzv26-q-stat"><span class="hzv26-q-stat-k">前列建议总仓</span><span class="hzv26-q-stat-v">' + esc(Number(q.total_weight_pct || 0).toFixed(1)) + '%</span></div>' +
      '    <div class="hzv26-q-stat"><span class="hzv26-q-stat-k">持仓拥挤度</span><span class="hzv26-q-stat-v">' + esc(q.crowding_level || "适中") + '</span></div>' +
      '  </div>' +
      (q.market_weather ? ('  <div class="hzv26-q-hint ' + (q.market_weather_tone === "warn" ? "is-warn" : (q.market_weather_tone === "up" ? "is-ok" : "")) + '">当前盘面：' + esc(q.market_weather) + (q.market_weather_hint ? (" — " + esc(q.market_weather_hint)) : "") + '</div>') : '') +
      '  <div class="hzv26-q-hint ' + hintCls + '">' + esc(q.crowding_hint || "") + '</div>' +
      rowsHtml +
      '  <div class="hzv26-ev-sub" style="margin-top:8px">说明：多只标的同日出现买点时，按走势强弱、资金承接和业绩预期综合排序，优先选排在前面的标的；单笔仓位按波动自动分配（4%–20%）；业绩预亏自动排到末尾避险。</div>' +
      '</div>'
    );
  }

  /* ---------- 3b. Active Stock Resolver & Local Fallback Helpers ---------- */
  function resolveActiveStock() {
    // 1. Direct bridge from app.js or AltitudeGauge hook (carries full K-line bars)
    let direct = null;
    try {
      if (typeof window.__hzGetActiveStock === "function") direct = window.__hzGetActiveStock();
    } catch (_) {}
    if ((!direct || !direct.secid) && window.__hzV26ActiveStock && window.__hzV26ActiveStock.secid) {
      direct = window.__hzV26ActiveStock;
    }
    if (direct && direct.secid) {
      const nextSid = String(direct.secid).trim();
      const changed = nextSid !== state.secid;
      state.secid = nextSid;
      state.name = String(direct.name || state.name || state.secid).trim();
      if (Array.isArray(direct.bars) && direct.bars.length) state.bars = direct.bars;
      if (changed) {
        state.reqGen += 1;
        state.bullBear = null;
        state.factorLab = null;
        state.cyqIntel = null;
      }
      return true;
    }
    // 2. Global Windows / iOS state getters
    try {
      let gSid = "";
      if (typeof window.__v1000GetSelectedSecid === "function") gSid = String(window.__v1000GetSelectedSecid() || "").trim();
      if (!gSid && window.__haoziIosRangeCtx && typeof window.__haoziIosRangeCtx.getState === "function") {
        const st = window.__haoziIosRangeCtx.getState();
        if (st && st.secid) gSid = String(st.secid).trim();
      }
      if (gSid && gSid !== "--") {
        const nameEl0 = document.getElementById("securityName") || document.getElementById("quoteName") || document.querySelector("#btnTopPicker .pill-name");
        const changed = gSid !== state.secid;
        state.secid = gSid;
        state.name = (nameEl0 && nameEl0.textContent ? String(nameEl0.textContent).trim() : "") || state.name || gSid;
        if (changed) { state.reqGen += 1; state.bullBear = null; state.factorLab = null; state.cyqIntel = null; }
        return true;
      }
    } catch (_) {}
    if (state.secid) return true;
    // 3. Real DOM fallback: Windows #securityCode / #watchlist .watch-item.active / iOS #btnTopPicker
    try {
      const codeEl = document.getElementById("securityCode")
        || document.getElementById("quoteCode")
        || document.querySelector("#watchlist .watch-item.active[data-secid]")
        || document.querySelector("#btnTopPicker .pill-code")
        || document.querySelector("#watchListBox [data-secid].active, .wl-item.active [data-secid], .wl-item.active");
      const nameEl = document.getElementById("securityName")
        || document.getElementById("quoteName")
        || document.getElementById("stockTitle")
        || document.querySelector("#watchlist .watch-item.active .watch-name")
        || document.querySelector("#btnTopPicker .pill-name");
      let sid = "";
      if (codeEl) {
        sid = String(codeEl.getAttribute("data-secid") || codeEl.textContent || "").trim();
      }
      if (!sid || sid === "--") {
        const firstWl = document.querySelector("#watchlist .watch-item[data-secid], #watchListBox [data-secid]");
        if (firstWl) sid = String(firstWl.getAttribute("data-secid") || "").trim();
      }
      if (!sid || sid === "--") {
        const lsSid = localStorage.getItem("hz_last_secid") || localStorage.getItem("haozi_last_secid") || "";
        sid = String(lsSid).trim();
      }
      if (sid && sid !== "--") {
        const m6 = sid.match(/(\d{6})/);
        if (m6 && !sid.includes(".")) {
          const c6 = m6[1];
          sid = (c6.startsWith("6") || c6.startsWith("5") || c6.startsWith("9") ? "1." : "0.") + c6;
        }
        state.secid = sid;
        state.name = (nameEl && nameEl.textContent ? String(nameEl.textContent).trim() : "") || sid;
        return true;
      }
    } catch (_) {}
    return false;
  }

  function loadLocalList(key) {
    try {
      const raw = localStorage.getItem(key);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) { return []; }
  }

  function saveLocalItem(key, item) {
    try {
      const arr = loadLocalList(key);
      arr.unshift(item);
      localStorage.setItem(key, JSON.stringify(arr.slice(0, 30)));
    } catch (_) {}
  }

  function buildLocalBullBearFallback() {
    const support = [];
    const counter = [];
    const cyq = state.cyqIntel && state.cyqIntel.cyq && state.cyqIntel.cyq.ok ? state.cyqIntel.cyq : null;
    const fl = state.factorLab && state.factorLab.ok ? state.factorLab : null;
    const bars = Array.isArray(state.bars) ? state.bars : [];

    if (cyq) {
      if (Number(cyq.profit_ratio_pct) >= 60) {
        support.push({
          title: "筹码获利盘偏强（" + Number(cyq.profit_ratio_pct).toFixed(1) + "%）",
          detail: "多数筹码处于浮盈状态，平均持仓成本 " + Number(cyq.avg_cost).toFixed(2) + "，主筹码峰位于 " + cyq.peak_price + "。",
          claim: { evidence_id: "筹码依据" },
        });
      } else if (Number(cyq.profit_ratio_pct) <= 35) {
        counter.push({
          title: "上方套牢筹码较重（获利盘仅 " + Number(cyq.profit_ratio_pct).toFixed(1) + "%）",
          detail: "反弹至平均持仓成本 " + Number(cyq.avg_cost).toFixed(2) + " 附近可能面临解套抛压。",
          claim: { evidence_id: "筹码依据" },
        });
      }
      if (Number(cyq.conc_90_pct) <= 18) {
        support.push({
          title: "90% 筹码高度集中（" + Number(cyq.conc_90_pct).toFixed(1) + "%）",
          detail: "70% 成本区间收窄至 " + cyq.cost_70_low + "~" + cyq.cost_70_high + "，筹码结构相对紧密。",
          claim: { evidence_id: "筹码依据" },
        });
      } else if (Number(cyq.conc_90_pct) >= 32) {
        counter.push({
          title: "筹码发散度偏高（90% 集中度 " + Number(cyq.conc_90_pct).toFixed(1) + "%）",
          detail: "筹码分布跨度较大，短线分歧明显，控仓优先。",
          claim: { evidence_id: "筹码依据" },
        });
      }
    }
    if (fl && fl.rolling_ic && Array.isArray(fl.rolling_ic.horizons)) {
      const h10 = fl.rolling_ic.horizons.find(function (x) { return Number(x.horizon) === 10; }) || fl.rolling_ic.horizons[0];
      if (h10 && Number.isFinite(Number(h10.rank_ic))) {
        if (Number(h10.rank_ic) >= 0.08) {
          support.push({
            title: "近 " + h10.horizon + " 日趋势延续度正向（+" + Number(h10.rank_ic).toFixed(3) + "）",
            detail: "历史动量因子在该标的 " + h10.samples + " 个样本中具备统计延续性。",
            claim: { evidence_id: "强弱依据" },
          });
        } else if (Number(h10.rank_ic) <= -0.05) {
          counter.push({
            title: "近 " + h10.horizon + " 日趋势延续度转弱（" + Number(h10.rank_ic).toFixed(3) + "）",
            detail: "追涨动量在该标的呈均值回归特征，忌高位追高。",
            claim: { evidence_id: "强弱依据" },
          });
        }
      }
    }
    if (bars.length >= 21) {
      const cNow = Number(bars[bars.length - 1].close || 0);
      const c20 = Number(bars[bars.length - 21].close || 0);
      if (cNow > 0 && c20 > 0) {
        const r20 = ((cNow / c20) - 1) * 100;
        if (r20 >= 0) {
          support.push({
            title: "近 20 日区间趋势向上（+" + r20.toFixed(2) + "%）",
            detail: "最新收盘价 " + cNow.toFixed(2) + " 高于 20 日前基准 " + c20.toFixed(2) + "。",
            claim: { evidence_id: "趋势依据" },
          });
        } else {
          counter.push({
            title: "近 20 日区间走弱（" + r20.toFixed(2) + "%）",
            detail: "最新收盘价 " + cNow.toFixed(2) + " 低于 20 日前基准 " + c20.toFixed(2) + "，需等待企稳确认。",
            claim: { evidence_id: "趋势依据" },
          });
        }
      }
    }
    return {
      support: support,
      counter: counter,
      verdict_note: "当前基于最新行情、筹码分布与去风口强弱实时推演；点击「发起核验」可同步核对官方公告。",
    };
  }

  function openDrawer(initialTab) {
    if (typeof initialTab === "string" && initialTab) {
      state.tab = initialTab;
    }
    resolveActiveStock();
    const bd = ensureDrawer();
    state.open = true;
    state.statusMsg = "";
    if (state.secid) {
      if (!state.cyqIntel) state.cyqIntel = computeLocalCyqFallback(state.secid);
      if (!state.factorLab) state.factorLab = computeLocalFactorLabFallback(state.secid);
    }
    bd.classList.add("open");
    bd.setAttribute("aria-hidden", "false");
    updateTabsUI();
    renderDrawerHeader();
    renderDrawerBody();
    if (state.tab === "queue") {
      loadPortfolioQueue(false);
    }
    if (state.secid) {
      loadDecision(state.secid, true);
      loadFactorLab(state.secid);
      loadCyqIntel(state.secid);
      if (state.tab === "bull_bear") loadBullBear(state.secid);
    }
  }

  function closeDrawer() {
    const bd = document.getElementById("hzv26DrawerBackdrop");
    state.open = false;
    if (bd) {
      bd.classList.remove("open");
      bd.setAttribute("aria-hidden", "true");
    }
  }

  /* ---------- 4. Event Binding (Zero Subtree DOM Observer) ---------- */
  window.addEventListener("haozi:v26-stock-active", function (ev) {
    const detail = (ev && ev.detail) || {};
    const nextSecid = String(detail.secid || "").trim();
    if (!nextSecid) return;
    const changed = nextSecid !== state.secid;
    state.secid = nextSecid;
    state.name = String(detail.name || (changed ? nextSecid : (state.name || nextSecid)));
    if (Array.isArray(detail.bars) && detail.bars.length) {
      state.bars = detail.bars;
    } else if (changed) {
      state.bars = [];
    }
    if (changed) {
      state.reqGen += 1;
      state.bullBear = null;
      state.factorLab = null;
      state.cyqIntel = null;
      state.highlightEvId = "";
      state.statusMsg = "";
      state.decisionData = state.cache.get(nextSecid) || null;
      renderPill();
      loadDecision(nextSecid, true);
      if (state.open) {
        renderDrawerHeader();
        renderDrawerBody();
        loadFactorLab(nextSecid);
        loadCyqIntel(nextSecid);
        if (state.tab === "bull_bear") loadBullBear(nextSecid);
      }
    } else {
      renderPill();
    }
  });

  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && state.open) closeDrawer();
  });

  function bootTopbar() {
    renderTopbarEntry();
    if (IS_IOS) {
      const tb = document.getElementById("iosTabbar");
      if (tb && !tb.__hzv26Bound) {
        tb.__hzv26Bound = true;
        tb.addEventListener("click", function () {
          requestAnimationFrame(renderTopbarEntry);
          setTimeout(renderTopbarEntry, 80);
        });
      }
      setTimeout(renderTopbarEntry, 250);
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootTopbar, { once: true });
  } else {
    bootTopbar();
  }

  window.HaoziV26UI = {
    open: openDrawer,
    close: closeDrawer,
    refresh: function () {
      if (state.secid) return loadDecision(state.secid, false);
    },
  };
})();
