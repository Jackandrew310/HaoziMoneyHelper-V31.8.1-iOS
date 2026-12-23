/* ============================================================================
 * @MODULE: ios_modules.js — Haozi Money Helper v25.3.1 iOS 模块化扩展层
 * @RESPONSIBILITY:
 *   1. 承载从 ios_app.js 拆分出的独立功能域：隐私遮罩/FaceID、Bonjour 发现、崩溃断点恢复。
 *   2. 维护横屏 K 线工作台（#hzLsHud / #hzLsRail）、10 套皮肤元数据（V91_SCHEMES）及交互闭环。
 *   3. 提供 AbortError 静默守卫与 OLED/大字号/下拉刷新原生体验增强。
 * @DO_NOT_DELETE:
 *   - window.V91_SCHEMES 为 10 套皮肤选择器的权威配置表，与 ios_glass.css 皮肤变量一一对应。
 *   - 隐私遮罩与断点恢复逻辑不可删除，防止后台切屏泄露持仓或弱网中断丢失现场。
 *   - Build Gate 红线：严禁引入全局子树监听，保持轻量化 DOM 观察。
 * @TROUBLESHOOTING:
 *   - 皮肤切换后配色未生效：核对 data-v91-scheme 属性与 localStorage 的 hz_v91_scheme 键值。
 *   - 横屏 K 线工具栏错位：检查 #hzLsHud / #hzLsRail 尺寸监听与安全区变量。
 * ============================================================================ */
/* ==========================================================================
   浩子搞钱助手 iOS v25.3.1 · 模块化扩展层 (ios_modules.js)
   Phase 3 Consolidation: 将原追加在 ios_app.js 尾部的 4 个独立功能域 IIFE 拆分为独立模块：
   1. privacy_bonjour_ckpt — 隐私遮罩、FaceID 解锁、Bonjour 局域网发现与崩溃断点恢复
   2. landscape_workbench  — 横屏 K 线工作台（#hzLsHud + #hzLsRail + ResizeObserver）
   3. ni_closure           — 完整交互闭环与 OLED/大字号/下拉刷新原生增强
   4. abort_guard          — AbortError 静默守卫
   ========================================================================== */
/* === v18.5.0 Legacy v6.0 iOS Global Cockpit (migrated from ios_app.js for safe slimming) === */
function _initV60IosCockpitLegacy(ctx) {
  if (!ctx || !ctx.state) return;
  const { state, Native, escHtml, switchTab, loadIosAutopilot, loadStock } = ctx;
    const SLOT_DEFS = [
      [{ secid: "1.000001", name: "上证指数" }],
      [
        { secid: "0.399006", name: "创业板指" },
        { secid: "1.000688", name: "科创50" },
      ],
      [
        { secid: "1.000300", name: "沪深300" },
        { secid: "0.399001", name: "深证成指" },
        { secid: "124.HSTECH", name: "恒生科技" },
        { secid: "100.NDX", name: "纳斯达克" },
      ],
    ];
    const slotCur = [0, 0, 0];

    document.body.classList.toggle("v60-page-hidden", document.visibilityState !== "visible");

    function getIosWeatherState() {
      const r = state.radar && typeof state.radar === "object" ? state.radar : null;
      if (!r || (!r.lamp && !r.regimeText && !r.date)) {
        return {
          regime: "caution",
          mktIcon: "⛅",
          kicker: "股票天气 · 大盘与个股晴雨表 · 轻点查看详情",
          title: "点击进入趋势选股，查看今日市场建议",
          scoreStr: "趋势 --",
          breadthStr: "赚钱 --",
          slotsStr: "仓位 --",
        };
      }
      const lamp = String(r.lamp || "").toLowerCase();
      const regime = lamp === "green" ? "bull" : (lamp === "red" ? "fuse" : "caution");
      const modeTag = r.isIntraday ? "盘中预估" : "收盘确认";
      const dStr = r.date ? `${modeTag} ${r.date}` : modeTag;
      const title = r.regimeText || r.lampLabel || "大盘风控信号已更新";
      const maxSl = Number.isFinite(Number(r.maxSlots)) && Number(r.maxSlots) > 0 ? Number(r.maxSlots) : 8;
      const s6n = r.indexScore6 != null && Number.isFinite(Number(r.indexScore6)) ? Number(r.indexScore6) : null;
      const brn = r.breadthPct != null && Number.isFinite(Number(r.breadthPct)) ? Number(r.breadthPct) : null;
      const sln = r.buySlots != null && Number.isFinite(Number(r.buySlots)) ? Number(r.buySlots) : null;
      const s6w = s6n == null ? "" : (s6n >= 5 ? "强势" : s6n >= 3 ? "偏强" : s6n >= 1 ? "偏弱" : "极弱");
      const brw = brn == null ? "" : (brn >= 60 ? "普涨" : brn >= 45 ? "温和" : brn >= 32 ? "偏冷" : "冰点");
      const mktIcon = lamp === "green" ? "☀️" : (lamp === "red" ? "⛈️" : (lamp === "amber" ? "🌤️" : (lamp === "yellow" ? "🌧️" : "⛅")));
      const mktPrefix = lamp === "green" ? "大盘晴朗 · " : (lamp === "red" ? "大盘雷暴 · " : (lamp === "amber" ? "大盘多云转晴 · " : (lamp === "yellow" ? "大盘小雨 · " : "大盘多云 · ")));
      const ap = state.autopilot || null;
      const apSells = ap && Array.isArray(ap.sell_orders) ? ap.sell_orders.length : 0;
      const apBuys = ap && Array.isArray(ap.buy_orders) ? ap.buy_orders.length : 0;
      const apAdds = ap && Array.isArray(ap.add_orders) ? ap.add_orders.length : 0;
      const apTodo = apSells + apBuys + apAdds;
      const apRisk = (ap && ap.mobile_brief && ap.mobile_brief.risk_level) || (apSells > 0 ? "danger" : "safe");
      const alertText = apRisk === "danger"
        ? `🚨 止损预警${apTodo > 0 ? ` · 待办${apTodo}` : ""}`
        : (apTodo > 0 ? `● 领航待办 ${apTodo} 笔` : (apRisk === "warn" ? "⚠️ 持仓警戒" : ""));
      return {
        regime,
        mktIcon,
        kicker: `市场状态 · ${dStr}`,
        title: `${mktPrefix}${title}`,
        scoreStr: s6n != null ? `趋势${s6w} ${s6n}/6` : "趋势 --",
        breadthStr: brn != null ? `赚钱${brw} ${brn.toFixed(0)}%` : "赚钱 --",
        slotsStr: sln != null ? (sln <= 0 ? `空仓 0/${maxSl}` : `可买 ${sln}/${maxSl}`) : `仓位 --`,
        alertText,
        alertLevel: apRisk,
      };
    }

    const IDX_ALIASES = {
      "124.HSTECH": ["116.HSTECH", "HSTECH", "恒生科技指数"],
      "100.NDX": ["105.NDX", "100.IXIC", "NDX", "IXIC", "纳斯达克综合", "纳斯达克指数"],
    };
    function findOverviewIdx(ov, def) {
      const als = IDX_ALIASES[def.secid] || [];
      return ov.find((x) => x && (
        x.secid === def.secid ||
        x.name === def.name ||
        als.includes(x.secid) ||
        als.includes(x.code) ||
        als.includes(x.name)
      )) || null;
    }

    function renderSlotInner(sIdx, slide) {
      const ov = Array.isArray(state.overview) ? state.overview : [];
      const def = SLOT_DEFS[sIdx][slotCur[sIdx]];
      const q = findOverviewIdx(ov, def);
      const _qPxN = q && q.price !== null && q.price !== undefined && q.price !== "" ? Number(q.price) : NaN;
      const px = Number.isFinite(_qPxN) && _qPxN > 0 ? _qPxN.toFixed(_qPxN < 0.0001 ? 8 : (_qPxN < 0.001 ? 7 : (_qPxN < 0.01 ? 6 : (_qPxN < 0.1 ? 5 : (_qPxN < 1 ? 4 : 2))))) : "--";
      const pct = q && q.change_pct !== null && q.change_pct !== undefined && q.change_pct !== "" && Number.isFinite(Number(q.change_pct)) ? Number(q.change_pct) : null;
      const pctStr = pct !== null ? `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%` : "--";
      const cls = (pct === null || pct === 0) ? "" : (pct > 0 ? "c-up" : "c-down");
      const _defs = SLOT_DEFS[sIdx] || [];
      const _dots = _defs.length > 1 ? `<span class="v60-idx-dots">${_defs.map((_, di) => `<span class="v60-idx-dot${di === slotCur[sIdx] ? " on" : ""}"></span>`).join("")}</span>` : "";
      return `<div class="v60-idx-top"><span class="v60-idx-name">${escHtml((q && q.name) || def.name)}</span>${_dots}</div>
        <div class="${slide ? "v60-slot-slide" : ""}" style="margin-top:3px">
          <div class="mono" style="font-size:14px;font-weight:700;color:var(--text-primary)">${px}</div>
          <div class="mono ${cls}" style="font-size:12px;font-weight:600">${pctStr}</div>
        </div>`;
    }

    function renderStockWeatherRowHtml() {
      const curA = state.analysis;
      const curW = curA && curA.latest && curA.latest.weather;
      const curNm = (curA && curA.meta && curA.meta.name) || "";
      if (!curW) return "";
      const sc = (curW.score !== null && curW.score !== undefined && curW.score !== "" && Number.isFinite(Number(curW.score))) ? Number(curW.score) : 50;
      const tagsHtml = Array.isArray(curW.tags) && curW.tags.length
        ? `<div class="v63-ios-sw-tags">${curW.tags.slice(0, 3).map((t) => `<span class="v63-ios-sw-tag">${escHtml(t)}</span>`).join("")}</div>`
        : "";
      return `<div class="v63-ios-stock-weather" data-wlevel="${escHtml(curW.level || "cloudy")}">
        <div class="v63-ios-sw-top">
          <span class="v63-ios-sw-title">${escHtml(curW.icon || "⛅")} ${escHtml(curNm ? curNm + " · " : "当前个股 · ")}${escHtml(curW.label || "多云")}</span>
          <span class="v63-ios-sw-score mono">${sc}分</span>
        </div>
        <div class="v63-sw-bar" style="margin:5px 0 4px"><div class="v63-sw-fill" style="width:${Math.max(4, Math.min(100, sc))}%"></div></div>
        <div class="v63-ios-sw-sub">${escHtml(curW.summary || "")}</div>
        ${tagsHtml}
      </div>`;
    }

    let cockpitExpanded = false;

    function getCompactIdxSummary() {
      const def = SLOT_DEFS[0][0];
      const q = findOverviewIdx(Array.isArray(state.overview) ? state.overview : [], def);
      const _cPxN = q && q.price !== null && q.price !== undefined && q.price !== "" ? Number(q.price) : NaN;
      const pxVal = Number.isFinite(_cPxN) && _cPxN > 0 ? _cPxN.toFixed(_cPxN < 0.0001 ? 8 : (_cPxN < 0.001 ? 7 : (_cPxN < 0.01 ? 6 : (_cPxN < 0.1 ? 5 : (_cPxN < 1 ? 4 : 2))))) : "--";
      const pct = q && q.change_pct !== null && q.change_pct !== undefined && q.change_pct !== "" && Number.isFinite(Number(q.change_pct)) ? Number(q.change_pct) : null;
      const pctStr = pct !== null ? `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%` : "--";
      const cls = (pct === null || pct === 0) ? "" : (pct > 0 ? "c-up" : "c-down");
      return { name: (q && q.name) || def.name || "上证", pxVal, pctStr, cls };
    }

    function updateWeatherInPlace(host) {
      const btn = host.querySelector("#v60IosWeatherBtn");
      if (!btn) return false;
      const w = getIosWeatherState();
      const idx0 = getCompactIdxSummary();
      const cpIcon = host.querySelector("[data-v11-cp-icon]");
      const cpTitle = host.querySelector("[data-v11-cp-title]");
      const cpIdx = host.querySelector("[data-v11-cp-idx]");
      const cpAlert = host.querySelector("[data-v11-cp-alert]");
      if (cpIcon) cpIcon.textContent = w.mktIcon || "⛅";
      if (cpTitle) cpTitle.textContent = "市场状态";
      if (cpIdx) {
        cpIdx.className = `v11-cp-idx mono ${idx0.cls}`;
        cpIdx.textContent = `${idx0.name} ${idx0.pctStr}`;
      }
      if (cpAlert) {
        if (w.alertText) {
          cpAlert.textContent = w.alertText;
          cpAlert.className = `hz-cockpit-alert-pill is-${w.alertLevel || "warn"}`;
          cpAlert.style.display = "inline-flex";
        } else {
          cpAlert.textContent = "";
          cpAlert.style.display = "none";
        }
      }
      btn.dataset.regime = w.regime;
      const iEl = btn.querySelector("[data-v60-w-icon]");
      const kEl = btn.querySelector("[data-v60-w-kicker]");
      const tEl = btn.querySelector("[data-v60-w-title]");
      const c1 = btn.querySelector("[data-v60-w-score]");
      const c2 = btn.querySelector("[data-v60-w-breadth]");
      const c3 = btn.querySelector("[data-v60-w-slots]");
      if (iEl) iEl.textContent = w.mktIcon || "⛅";
      if (kEl) kEl.textContent = w.kicker;
      if (tEl) tEl.textContent = w.title;
      if (c1) c1.textContent = w.scoreStr;
      if (c2) c2.textContent = w.breadthStr;
      if (c3) c3.textContent = w.slotsStr;
      const aEl = btn.querySelector("[data-v60-w-alert]");
      if (aEl) {
        if (w.alertText) {
          aEl.textContent = w.alertText;
          aEl.className = `hz-cockpit-alert-pill is-${w.alertLevel || "warn"}`;
          aEl.style.display = "inline-flex";
        } else {
          aEl.textContent = "";
          aEl.style.display = "none";
        }
      }
      const swHost = host.querySelector("[data-v63-sw-host]");
      if (swHost) swHost.innerHTML = renderStockWeatherRowHtml();
      return true;
    }

    function mountOrUpdateIosCockpit(slideSlot) {
      if (window.HaoziIosV15UI) { const _old = document.getElementById("v60IosCockpit"); if (_old) _old.remove(); return; }
      const scrollEl = document.getElementById("iosScroll");
      if (!scrollEl || state.tab !== "quote" || state.quoteSubTab !== "detail") { const _old = document.getElementById("v60IosCockpit"); if (_old) _old.remove(); return; }
      let host = document.getElementById("v60IosCockpit");
      if (host && host.dataset.mounted === "1" && slideSlot >= 0) {
        // In-place update ONLY the rotating index slot + weather pill (never wipes .v60-ios-stock-strip scroll!)
        const slotEl = host.querySelector(`[data-v60-ios-slot="${slideSlot}"]`);
        if (slotEl) slotEl.innerHTML = renderSlotInner(slideSlot, true);
        const slot0 = host.querySelector('[data-v60-ios-slot="0"]');
        if (slot0 && slideSlot !== 0) slot0.innerHTML = renderSlotInner(0, false);
        updateWeatherInPlace(host);
        return;
      }
      if (!host) {
        host = document.createElement("div");
        host.id = "v60IosCockpit";
        host.className = "v60-ios-cockpit";
        scrollEl.prepend(host);
      }
      const w = getIosWeatherState();
      const wl = Array.isArray(state.watchlist) ? state.watchlist.slice(0, 12) : [];

      const slotsHtml = [0, 1, 2].map((sIdx) =>
        `<div class="v60-ios-idx-slot" data-v60-ios-slot="${sIdx}">${renderSlotInner(sIdx, slideSlot === sIdx)}</div>`
      ).join("");

      const wlHtml = wl.length ? `<div class="v60-ios-stock-strip" aria-label="快捷切换自选股">
        ${wl.map((it) => {
          const pct = (it.change_pct !== null && it.change_pct !== undefined && it.change_pct !== "" && Number.isFinite(Number(it.change_pct))) ? Number(it.change_pct) : null;
          const pctStr = pct !== null ? `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%` : "";
          const cls = (pct === null || pct === 0) ? "" : (pct > 0 ? "c-up" : "c-down");
          return `<button type="button" class="v60-ios-stock-chip ${it.secid === state.secid ? "active" : ""}" data-v60-ios-wl="${escHtml(it.secid)}">
            <span>${escHtml(it.name || it.code || it.secid)}</span>
            ${pctStr ? `<span class="${cls}" style="font-size:12px;font-variant-numeric:tabular-nums">${pctStr}</span>` : ""}
          </button>`;
        }).join("")}
      </div>` : "";

      const idx0 = getCompactIdxSummary();
      host.classList.toggle("is-expanded", cockpitExpanded);
      host.innerHTML = `
        <button type="button" class="v11-cockpit-pill" id="v11CockpitToggle" aria-expanded="${cockpitExpanded ? "true" : "false"}">
          <span class="v11-cp-left">
            <span data-v11-cp-icon class="v11-cp-icon" aria-hidden="true">${escHtml(w.mktIcon || "⛅")}</span>
            <span data-v11-cp-title class="v11-cp-title">${escHtml(w.kicker || w.title || "大盘晴雨")}</span>
            <span data-v11-cp-idx class="v11-cp-idx mono ${idx0.cls}">${escHtml(idx0.name)} ${escHtml(idx0.pctStr)}</span>
            <span data-v11-cp-alert class="hz-cockpit-alert-pill is-${escHtml(w.alertLevel || "warn")}" style="${w.alertText ? "display:inline-flex" : "display:none"}">${escHtml(w.alertText || "")}</span>
          </span>
          <span class="v11-cp-chev">${cockpitExpanded ? "收起 ▴" : "大盘 ▾"}</span>
        </button>
        <div class="v11-cockpit-body" ${cockpitExpanded ? "" : "hidden"}>
          <div class="v63-ios-weather-box">
            <button type="button" class="v60-ios-weather" id="v60IosWeatherBtn" data-regime="${w.regime}">
              <div style="display:flex;flex-direction:column;gap:6px;width:100%">
                <div style="display:flex;align-items:center;gap:8px;min-width:0;width:100%">
                  <span data-v60-w-icon style="font-size:20px;line-height:1;flex-shrink:0" aria-hidden="true">${escHtml(w.mktIcon || "⛅")}</span>
                  <div style="min-width:0;flex:1">
                    <div data-v60-w-kicker style="font-size:12px;opacity:0.78;font-weight:600">${escHtml(w.kicker)}</div>
                    <div data-v60-w-title style="font-size:13.5px;font-weight:700;line-height:1.35;margin-top:2px">${escHtml(w.title)}</div>
                  </div>
                </div>
                <div style="display:flex;gap:5px;flex-wrap:wrap;font-variant-numeric:tabular-nums;font-size:12px;font-weight:600">
                  <span data-v60-w-score style="padding:2px 7px;border-radius:6px;background:var(--glass-well-bg)">${escHtml(w.scoreStr)}</span>
                  <span data-v60-w-breadth style="padding:2px 7px;border-radius:6px;background:var(--glass-well-bg)">${escHtml(w.breadthStr)}</span>
                  <span data-v60-w-slots style="padding:2px 7px;border-radius:6px;background:var(--glass-well-bg)">${escHtml(w.slotsStr)}</span>
                  <span data-v60-w-alert class="hz-cockpit-alert-pill is-${escHtml(w.alertLevel || "warn")}" style="${w.alertText ? "display:inline-flex" : "display:none"}">${escHtml(w.alertText || "")}</span>
                </div>
              </div>
            </button>
            <div data-v63-sw-host>${renderStockWeatherRowHtml()}</div>
          </div>
          <div class="v60-ios-idx-strip">${slotsHtml}</div>
          ${wlHtml}
        </div>
      `;
      host.dataset.mounted = "1";

      const cpBtn = host.querySelector("#v11CockpitToggle");
      if (cpBtn) {
        cpBtn.addEventListener("click", () => {
          cockpitExpanded = !cockpitExpanded;
          host.classList.toggle("is-expanded", cockpitExpanded);
          cpBtn.setAttribute("aria-expanded", cockpitExpanded ? "true" : "false");
          const chev = cpBtn.querySelector(".v11-cp-chev");
          if (chev) chev.textContent = cockpitExpanded ? "收起 ▴" : "大盘 ▾";
          const bodyEl = host.querySelector(".v11-cockpit-body");
          if (bodyEl) bodyEl.hidden = !cockpitExpanded;
          if (typeof Native !== "undefined" && Native && typeof Native.haptic === "function") Native.haptic("selection");
        });
      }

      const wBtn = host.querySelector("#v60IosWeatherBtn");
      if (wBtn) {
        wBtn.addEventListener("click", () => {
          if (typeof Native !== "undefined" && Native && typeof Native.haptic === "function") Native.haptic("light");
          state.poolSubTab = "autopilot";
          switchTab("pool", { fromProgrammatic: true });
          if (!state.apLoading && (!state.autopilot || state.apError)) loadIosAutopilot(false);
        });
      }
      host.querySelectorAll("[data-v60-ios-slot]").forEach((el) => {
        el.addEventListener("click", () => {
          const sIdx = Number(el.dataset.v60IosSlot);
          if (sIdx > 0) {
            slotCur[sIdx] = (slotCur[sIdx] + 1) % SLOT_DEFS[sIdx].length;
            mountOrUpdateIosCockpit(sIdx);
          }
        });
      });
      host.querySelectorAll("[data-v60-ios-wl]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const sid = btn.dataset.v60IosWl;
          if (sid && sid !== state.secid) {
            state.userSelectedStock = true;
            loadStock(sid, { fullReload: true });
          }
        });
      });
    }

    window.__v60SyncIosCockpit = () => {
      const host = document.getElementById("v60IosCockpit");
      if (host && host.dataset.mounted === "1") {
        updateWeatherInPlace(host);
        [0, 1, 2].forEach((i) => {
          const el = host.querySelector(`[data-v60-ios-slot="${i}"]`);
          if (el) el.innerHTML = renderSlotInner(i, false);
        });
        const strip = host.querySelector(".v60-ios-stock-strip");
        const wl12 = (state.watchlist || []).slice(0, 12);
        const curIds = strip ? Array.from(strip.querySelectorAll("[data-v60-ios-wl]")).map((b) => b.dataset.v60IosWl).join(",") : "";
        const nextIds = wl12.map((w) => w.secid).join(",");
        if (!strip && wl12.length) {
          mountOrUpdateIosCockpit(-1);
          return;
        }
        if (strip) {
          if (!wl12.length) {
            strip.remove();
          } else if (curIds !== nextIds) {
            const prevScroll = strip.scrollLeft;
            strip.innerHTML = wl12.map((w) => {
              const hasPct = w.change_pct !== null && w.change_pct !== undefined && w.change_pct !== "" && Number.isFinite(Number(w.change_pct));
              const p = hasPct ? Number(w.change_pct) : null;
              const pctTxt = p !== null ? `${p > 0 ? "+" : ""}${p.toFixed(2)}%` : "--";
              const cls = p !== null ? (p > 0 ? "c-up" : (p < 0 ? "c-down" : "")) : "";
              return `<button type="button" class="v60-ios-stock-chip ${w.secid === state.secid ? "active" : ""}" data-v60-ios-wl="${escHtml(w.secid)}"><span class="nm">${escHtml(w.name || w.code || w.secid)}</span><span class="pct ${cls}">${pctTxt}</span></button>`;
            }).join("");
            strip.scrollLeft = prevScroll;
            strip.querySelectorAll("[data-v60-ios-wl]").forEach((btn) => {
              btn.onclick = () => {
                const sid = btn.dataset.v60IosWl;
                if (sid && sid !== state.secid) {
                  state.userSelectedStock = true;
                  loadStock(sid, { fullReload: true });
                }
              };
            });
          } else {
            const wMap = new Map(wl12.map((w) => [w.secid, w]));
            strip.querySelectorAll("[data-v60-ios-wl]").forEach((btn) => {
              const sid = btn.dataset.v60IosWl;
              btn.classList.toggle("active", sid === state.secid);
              const w = wMap.get(sid);
              const nmEl = btn.querySelector(".nm");
              if (w && nmEl && w.name) nmEl.textContent = w.name;
              const pctEl = btn.querySelector(".pct");
              if (w && pctEl) {
                const hasPct = w.change_pct !== null && w.change_pct !== undefined && w.change_pct !== "" && Number.isFinite(Number(w.change_pct));
                const p = hasPct ? Number(w.change_pct) : null;
                pctEl.textContent = p !== null ? `${p > 0 ? "+" : ""}${p.toFixed(2)}%` : "--";
                pctEl.className = `pct ${p !== null ? (p > 0 ? "c-up" : (p < 0 ? "c-down" : "")) : ""}`;
              }
            });
          }
        }
      } else {
        mountOrUpdateIosCockpit(-1);
      }
    };

    // Immediately re-mount #v60IosCockpit whenever renderQuote replaces #iosScroll.innerHTML (zero 5s delay!)
    let _remountScheduled = false;
    const _obsTarget = document.getElementById("iosScroll");
    let step = 0;
    function startIosCockpitLoops() {
      if (window.HaoziIosV15UI) return;
      if (_obsTarget && typeof MutationObserver !== "undefined" && !state.cockpitObserver) {
        state.cockpitObserver = new MutationObserver(() => {
          if (state.tab === "quote" && state.quoteSubTab === "detail" && !document.getElementById("v60IosCockpit") && !_remountScheduled) {
            _remountScheduled = true;
            requestAnimationFrame(() => {
              _remountScheduled = false;
              mountOrUpdateIosCockpit(-1);
            });
          }
        });
        state.cockpitObserver.observe(_obsTarget, { childList: true });
      }
      if (!state.cockpitTimer) {
        state.cockpitTimer = setInterval(() => {
          if (document.visibilityState !== "visible" || state.tab !== "quote" || state.quoteSubTab !== "detail") return;
          step++;
          const sIdx = step % 2 === 1 ? 1 : 2;
          slotCur[sIdx] = (slotCur[sIdx] + 1) % SLOT_DEFS[sIdx].length;
          mountOrUpdateIosCockpit(sIdx);
        }, 5000);
      }
    }
    function stopLegacyCockpit() {
      if (state.cockpitObserver) { try { state.cockpitObserver.disconnect(); } catch (_) {} state.cockpitObserver = null; }
      if (state.cockpitTimer) { clearInterval(state.cockpitTimer); state.cockpitTimer = null; }
      if (state.cockpitInitTimer) { clearTimeout(state.cockpitInitTimer); state.cockpitInitTimer = null; }
    }
    window.__v73StartIosCockpitLoops = startIosCockpitLoops;
    window.__haoziStopLegacyCockpit = stopLegacyCockpit;
    startIosCockpitLoops();
    state.cockpitInitTimer = setTimeout(() => { if (!window.HaoziIosV15UI) mountOrUpdateIosCockpit(-1); }, 600);
}

/* === v18.5.0 Unified Event Bus (window.HaoziEventBus) & Global Quote Store (window.HaoziQuoteStore) === */
(function initHaoziV16EventBusAndQuoteStore() {
  const _listeners = new Map();
  const EVENTS = Object.freeze({
    QUOTES_UPDATED: "quotes:updated",
    PORTFOLIO_CHANGED: "portfolio:changed",
    WATCHLIST_CHANGED: "watchlist:changed",
    THEME_CHANGED: "theme:changed",
    ALERTS_TRIGGERED: "alerts:triggered",
  });

  function on(event, fn) {
    const ev = String(event || "").trim();
    if (!ev || typeof fn !== "function") return () => {};
    let set = _listeners.get(ev);
    if (!set) {
      set = new Set();
      _listeners.set(ev, set);
    }
    set.add(fn);
    return () => off(ev, fn);
  }

  function off(event, fn) {
    const ev = String(event || "").trim();
    if (!ev) return;
    const set = _listeners.get(ev);
    if (!set) return;
    if (typeof fn === "function") set.delete(fn);
    else _listeners.delete(ev);
  }

  function emit(event, detail) {
    const ev = String(event || "").trim();
    if (!ev) return 0;
    const set = _listeners.get(ev);
    if (!set || !set.size) return 0;
    let count = 0;
    for (const fn of Array.from(set)) {
      try {
        fn(detail, ev);
        count += 1;
      } catch (_) {}
    }
    return count;
  }

  const eventBus = Object.freeze({ on, off, emit, EVENTS });
  window.HaoziEventBus = eventBus;

  const _store = new Map();
  const _SRC_PRIORITY = {
    sse: 5,
    t0_poll: 4,
    manual: 4,
    intraday: 3,
    overview: 2,
    watchlist: 2,
    analyze: 1,
    bff: 1,
  };
  const _ALIAS_MAP = {
    "116.HSTECH": "124.HSTECH",
    "HSTECH": "124.HSTECH",
    "105.NDX": "100.NDX",
    "100.IXIC": "100.NDX",
    "NDX": "100.NDX",
    "IXIC": "100.NDX",
  };

  function normSecid(raw) {
    const s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    if (_ALIAS_MAP[s]) return _ALIAS_MAP[s];
    if (/^(105|106|107)\./.test(s)) return `${s.slice(0, 4)}${s.slice(4).toUpperCase().replace(/[_-]/g, ".")}`;
    if (/^\d+\./.test(s)) return s;
    const mPref = /^(sh|sz|bj)(\d{6})$/i.exec(s);
    if (mPref) {
      const mkt = mPref[1].toLowerCase() === "sh" ? "1" : "0";
      return `${mkt}.${mPref[2]}`;
    }
    if (/^crypto\./i.test(s)) return `crypto.${s.slice(7).toUpperCase()}`;
    if (/^(?:6\d{5}|5\d{5}|11\d{4}|900\d{3}|930\d{3})$/.test(s)) return `1.${s}`;
    if (/^(?:0\d{5}|3\d{5}|15\d{4}|16\d{4}|12\d{4}|180\d{3}|200\d{3}|8\d{5}|4\d{5}|92\d{4}|980\d{3})$/.test(s)) return `0.${s}`;
    if (/^\d{6}$/.test(s)) return `1.${s}`;
    if (/^\d{5}$/.test(s)) return `116.${s}`;
    const up = s.toUpperCase();
    const mCrPair = up.match(/^([A-Z]{2,10})[-/_]?USDT?$/);
    const crRe = /^(BTC|ETH|SOL|DOGE|XRP|BNB|ADA|AVAX|LINK|SHIB|PEPE|SUI|TON|TRX|LTC|BCH|DOT|UNI|ATOM|ARB|OP|NEAR|APT|FIL|AAVE)$/;
    if (mCrPair && crRe.test(mCrPair[1])) return `crypto.${mCrPair[1]}`;
    if (crRe.test(up)) return `crypto.${up}`;
    if (!/^(ALL|CASH|AUTO|HOLD|BUY|SELL|NONE|NULL|UNDEFINED)$/.test(up) && /^[A-Z][A-Z0-9._-]{0,9}$/.test(up)) {
      const cleanUS = up.replace(/[_-]/g, ".");
      for (const k of _store.keys()) {
        if (/^(105|106|107)\./.test(k) && k.slice(4).toUpperCase() === cleanUS) return k;
      }
      return `105.${cleanUS}`;
    }
    return s;
  }

  function _pickNum(val, fb) {
    if (val != null && val !== "" && typeof val !== "boolean" && Number.isFinite(Number(val))) return Number(val);
    return fb != null && Number.isFinite(Number(fb)) ? Number(fb) : null;
  }

  function _pickPos(val, fb) {
    const n = _pickNum(val, null);
    if (n != null && n > 0) return n;
    const f = _pickNum(fb, null);
    return f != null && f > 0 ? f : null;
  }

  // v20.5.0 Unified cross-market volume & amount formatter (CN lot / HK&US share / Crypto coin)
  const HaoziFmt = (() => {
    function inferVolumeUnit(unit, secid) {
      const u = String(unit || "").trim().toLowerCase();
      if (u === "lot" || u === "share" || u === "coin") return u;
      const s = String(secid || "").trim();
      if (/^crypto\./i.test(s)) return "coin";
      if (/^(100|105|106|107|116|124)\./i.test(s) || /^[A-Za-z]/.test(s) || /^\d{5}$/.test(s)) return "share";
      return "lot";
    }
    function inferCoinSym(coin, secid) {
      const c = String(coin || "").trim().toUpperCase();
      if (c) return c;
      const m = /^crypto\.([A-Za-z0-9]+)/i.exec(String(secid || "").trim());
      return m ? m[1].toUpperCase() : "";
    }
    function formatVolume(val, opts) {
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) return "--";
      const o = opts || {};
      const unit = inferVolumeUnit(o.unit, o.secid);
      const compact = Boolean(o.compact);
      if (unit === "coin") {
        const sym = inferCoinSym(o.coin, o.secid);
        const suf = sym ? (compact ? sym : ` ${sym}`) : (compact ? "" : " 枚");
        if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿${suf}`;
        if (n >= 1e4) return `${(n / 1e4).toFixed(2)}万${suf}`;
        if (n >= 100) return `${n.toFixed(2)}${suf}`;
        if (n >= 1) return `${n.toFixed(3)}${suf}`;
        return `${n.toFixed(4)}${suf}`;
      }
      const suf = unit === "share" ? "股" : "手";
      if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿${suf}`;
      if (n >= 1e4) return `${(n / 1e4).toFixed(compact ? 1 : 2)}万${suf}`;
      return `${Math.round(n)}${suf}`;
    }
    function volumeLabel(unit, secid) {
      const u = inferVolumeUnit(unit, secid);
      if (u === "coin") return "总成交量";
      if (u === "share") return "总股数";
      return "总手";
    }
    return { inferVolumeUnit, inferCoinSym, formatVolume, volumeLabel };
  })();
  if (typeof window !== "undefined") window.HaoziFmt = HaoziFmt;

  function _upsertOne(rawKey, q, srcKey, prio, ts, now, hasExplicitOptTs) {
    if (!q || typeof q !== "object") return null;
    const sid = normSecid(q.secid || q.code || rawKey);
    if (!sid) return null;
    const px = Number(q.price);
    if (!Number.isFinite(px) || px <= 0) return null;

    const qItemTs = _pickPos(q.quoteTs != null ? q.quoteTs : (q.fetchedAtMs != null ? q.fetchedAtMs : q.ts), null);
    const hasRealTs = Boolean(qItemTs != null || hasExplicitOptTs);
    const isPrevDay = Boolean(q.is_prev_day === true || q.is_eod_only === true || q._stale === true);
    const effTs = qItemTs != null ? qItemTs : (hasExplicitOptTs ? ts : (isPrevDay ? 0 : ts));

    const prev = _store.get(sid);
    if (prev) {
      const prevFresh = (now - (prev.updatedAt || prev.ts || 0)) < 60000;
      if (isPrevDay && prevFresh && !prev.is_prev_day) return null;
      if (!hasRealTs && prevFresh && (prio <= prev.priority && prev.ts > 0)) return null;
      if (prio < prev.priority) {
        if (prio <= 2 && prev.priority >= 3) return null;
        if (effTs <= prev.ts + 15000) return null;
      } else if (prio === prev.priority && hasRealTs && effTs < prev.ts) {
        return null;
      } else if (prio > prev.priority && hasRealTs && effTs < prev.ts - 5000) {
        return null;
      }
    }

    const prevClose = _pickPos(q.prev_close, prev && prev.prev_close);
    let change = _pickNum(q.change, null);
    let changePct = _pickNum(q.change_pct, null);
    if (change == null && prevClose != null) change = px - prevClose;
    if (changePct == null && prevClose != null) changePct = ((px - prevClose) / prevClose) * 100;
    if (change == null && prev) change = prev.change;
    if (changePct == null && prev) changePct = prev.change_pct;

    const dir = prev && Number(prev.price) > 0 && Math.abs(px - prev.price) > 1e-6
      ? (px > prev.price ? 1 : -1)
      : 0;

    const rawAmtYi = _pickNum(q.amount_yi, null);
    const rawAmt = _pickNum(q.amount, rawAmtYi != null ? Math.round(rawAmtYi * 1e8) : null);
    const finalAmt = rawAmt != null ? rawAmt : (prev ? prev.amount : null);
    const finalAmtYi = rawAmtYi != null ? rawAmtYi : (finalAmt != null ? Math.round((finalAmt / 1e8) * 100) / 100 : (prev ? prev.amount_yi : null));
    const finalTurnover = _pickNum(q.turnover != null ? q.turnover : q.turnover_rate, prev && (prev.turnover != null ? prev.turnover : prev.turnover_rate));
    const finalCapYi = _pickNum(q.total_cap_yi != null ? q.total_cap_yi : q.mkt_cap, prev && (prev.total_cap_yi != null ? prev.total_cap_yi : prev.mkt_cap));
    const finalVolUnit = HaoziFmt.inferVolumeUnit(q.volume_unit || (prev && prev.volume_unit), sid);

    const rec = {
      secid: sid,
      price: px,
      change_pct: changePct,
      change,
      prev_close: prevClose,
      open: _pickPos(q.open, prev && prev.open),
      high: _pickPos(q.high, prev && prev.high),
      low: _pickPos(q.low, prev && prev.low),
      volume: _pickNum(q.volume, prev && prev.volume),
      volume_unit: finalVolUnit,
      amount: finalAmt,
      amount_yi: finalAmtYi,
      turnover: finalTurnover,
      turnover_rate: finalTurnover,
      pe_ttm: _pickNum(q.pe_ttm, prev && prev.pe_ttm),
      pb: _pickNum(q.pb, prev && prev.pb),
      total_cap_yi: finalCapYi,
      mkt_cap: finalCapYi,
      amplitude: _pickNum(q.amplitude, prev && prev.amplitude),
      vol_ratio: _pickNum(q.vol_ratio, prev && prev.vol_ratio),
      is_rolling_24h: q.is_rolling_24h != null ? Boolean(q.is_rolling_24h) : Boolean(prev && prev.is_rolling_24h),
      is_prev_day: isPrevDay,
      name: (q.name && q.name !== "-") ? String(q.name) : ((prev && prev.name) || ""),
      region: q.region || (prev && prev.region) || "",
      currency: q.currency || (prev && prev.currency) || "",
      asset_type: q.asset_type || (prev && prev.asset_type) || "",
      source: srcKey,
      priority: prio,
      ts: prev ? Math.max(effTs, prev.ts) : effTs,
      updatedAt: now,
    };
    if (_store.has(sid)) _store.delete(sid);
    _store.set(sid, rec);
    while (_store.size > 150) {
      const oldestKey = _store.keys().next().value;
      if (oldestKey == null) break;
      _store.delete(oldestKey);
    }
    return { rec, dir };
  }

  function upsert(mapOrInput, optsOrQuote, maybeOpts) {
    let entries = [];
    let opts = {};
    if (typeof mapOrInput === "string" && optsOrQuote && typeof optsOrQuote === "object") {
      entries = [[mapOrInput, optsOrQuote]];
      opts = typeof maybeOpts === "string" ? { source: maybeOpts } : (maybeOpts || {});
    } else {
      opts = typeof optsOrQuote === "string" ? { source: optsOrQuote } : (optsOrQuote || {});
      if (Array.isArray(mapOrInput)) {
        entries = mapOrInput.map((q) => ["", q]);
      } else if (mapOrInput && typeof mapOrInput === "object") {
        if ((mapOrInput.secid || mapOrInput.code) && mapOrInput.price != null) {
          entries = [[mapOrInput.secid || mapOrInput.code, mapOrInput]];
        } else if (mapOrInput.quotes && typeof mapOrInput.quotes === "object") {
          entries = Array.isArray(mapOrInput.quotes)
            ? mapOrInput.quotes.map((q) => ["", q])
            : Object.entries(mapOrInput.quotes);
        } else {
          entries = Object.entries(mapOrInput);
        }
      }
    }

    const srcKey = String(opts.source || "manual");
    const prio = _SRC_PRIORITY[srcKey] || 1;
    const now = Date.now();
    const hasExplicitOptTs = Number.isFinite(Number(opts.ts)) && Number(opts.ts) > 0;
    const ts = hasExplicitOptTs ? Number(opts.ts) : now;
    const updatedMap = {};
    const changedDir = {};
    let count = 0;

    for (const [k, q] of entries) {
      const res = _upsertOne(k, q, srcKey, prio, ts, now, hasExplicitOptTs);
      if (res && res.rec) {
        updatedMap[res.rec.secid] = Object.assign({}, res.rec);
        if (res.dir) changedDir[res.rec.secid] = res.dir;
        count += 1;
      }
    }

    const secids = Object.keys(updatedMap);
    const payload = {
      count,
      secids,
      quotes: updatedMap,
      changedDir,
      source: srcKey,
      origin: String(opts.origin || ""),
      ts,
    };

    if (count > 0 && !opts.silent) {
      eventBus.emit(EVENTS.QUOTES_UPDATED, payload);
    }
    return payload;
  }

  function get(secid) {
    const sid = normSecid(secid);
    if (!sid) return null;
    const rec = _store.get(sid);
    return rec ? Object.assign({}, rec) : null;
  }

  function getAll() {
    const out = {};
    _store.forEach((rec, sid) => {
      out[sid] = Object.assign({}, rec);
    });
    return out;
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    return eventBus.on(EVENTS.QUOTES_UPDATED, fn);
  }

  function clear() {
    _store.clear();
  }

  function size() {
    return _store.size;
  }

  function prune(maxEntries) {
    const limit = Math.max(0, Number(maxEntries) || 0);
    while (_store.size > limit) {
      const oldestKey = _store.keys().next().value;
      if (oldestKey == null) break;
      _store.delete(oldestKey);
    }
  }

  const _prevQuoteMemWarn = window.__haoziOnMemoryWarning;
  window.__haoziOnMemoryWarning = function () {
    if (typeof _prevQuoteMemWarn === "function") {
      try { _prevQuoteMemWarn(); } catch (_) {}
    }
    try { prune(40); } catch (_) {}
  };

  window.HaoziQuoteStore = Object.freeze({
    normSecid,
    upsert,
    get,
    getAll,
    subscribe,
    clear,
    prune,
    size,
  });
})();

window.HaoziIosModules = Object.freeze({
  version: (window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0",
  modules: [
    "privacy_bonjour_ckpt",
    "landscape_workbench",
    "ni_closure",
    "abort_guard",
    "v60_cockpit_legacy",
    "event_bus",
    "quote_store",
  ],
  initV60IosCockpit: _initV60IosCockpitLegacy,
  eventBus: window.HaoziEventBus,
  quoteStore: window.HaoziQuoteStore,
});

/* === v13.2.0 Wave 1 (I2 + I6 + I9): Privacy Mask + FaceID Unlock + Bonjour LAN Discovery + Crash Checkpoint === */
(function () {
  const PRIV_KEY = "haozi_v960_privacy_mask";
  const CKPT_KEY = "haozi_v960_view_checkpoint";

  function applyPrivacyClass(masked) {
    try {
      document.body.classList.toggle("v960-privacy-masked", Boolean(masked));
      localStorage.setItem(PRIV_KEY, masked ? "1" : "0");
    } catch (_) {}
  }

  window.__v960TogglePrivacyMask = async function (requireBiometric) {
    const currentlyMasked = document.body.classList.contains("v960-privacy-masked");
    if (currentlyMasked && requireBiometric && window.HaoziNative && typeof window.HaoziNative.biometricAuth === "function") {
      const res = await window.HaoziNative.biometricAuth("验证身份以解除资产隐身遮罩");
      if (!res || !res.ok) return currentlyMasked;
    }
    applyPrivacyClass(!currentlyMasked);
    if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") {
      window.HaoziNative.haptic("light");
    }
    return !currentlyMasked;
  };

  window.__v960DiscoverDesktop = async function () {
    if (!window.HaoziNative || typeof window.HaoziNative.discoverLanPeers !== "function") {
      return { ok: false, peers: [] };
    }
    const res = await window.HaoziNative.discoverLanPeers(2200);
    return res || { ok: false, peers: [] };
  };

  window.__v960SaveViewCheckpoint = function (snap) {
    try {
      if (!snap || typeof snap !== "object") return;
      localStorage.setItem(CKPT_KEY, JSON.stringify({ ...snap, ts: Date.now() }));
    } catch (_) {}
  };

  window.__v960RestoreViewCheckpoint = function () {
    try {
      const raw = localStorage.getItem(CKPT_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (obj && Date.now() - Number(obj.ts || 0) < 30 * 60 * 1000) return obj;
    } catch (_) {}
    return null;
  };

  try {
    if (localStorage.getItem(PRIV_KEY) === "1") applyPrivacyClass(true);
  } catch (_) {}

  const _prevBg = window.__haoziOnBackground;
  window.__haoziOnBackground = function () {
    try {
      if (typeof window.__haoziFlushPendingWatchDelete === "function") {
        window.__haoziFlushPendingWatchDelete();
      }
      const sc = document.getElementById("iosScroll");
      window.__v960SaveViewCheckpoint({ scrollY: sc ? sc.scrollTop : 0 });
    } catch (_) {}
    if (typeof _prevBg === "function") return _prevBg();
  };
})();


/* === v13.2.0 R11: Adaptive Landscape K-line Workbench (#hzLsHud + #hzLsRail + ResizeObserver) === */
(function () {
  let _lsRO = null;
  let _lsTimer = null;
  let _lsBootTimer = null;
  let _lsWinHandler = null;
  let _lsSeq = 0;

  function rebindLandscapeObservers() {
    if (_lsRO) { try { _lsRO.disconnect(); } catch (_) {} _lsRO = null; }
    if (_lsWinHandler) {
      window.removeEventListener("resize", _lsWinHandler);
      window.removeEventListener("orientationchange", _lsWinHandler);
      if (window.visualViewport) window.visualViewport.removeEventListener("resize", _lsWinHandler);
      _lsWinHandler = null;
    }
    if (!document.body || !document.body.classList.contains("v980-landscape-chart")) return;
    const box = document.getElementById("mainChartBox");
    if (box && typeof ResizeObserver !== "undefined") {
      _lsRO = new ResizeObserver(() => { scheduleLsRedraw(90); });
      _lsRO.observe(box);
    }
    _lsWinHandler = () => { scheduleLsRedraw(120); };
    window.addEventListener("resize", _lsWinHandler);
    window.addEventListener("orientationchange", _lsWinHandler);
    if (window.visualViewport) window.visualViewport.addEventListener("resize", _lsWinHandler);
  }

  function notify(msg) {
    if (typeof window.__haoziShowToast === "function") window.__haoziShowToast(msg);
  }

  window.__hzBuildLsEquityTooltip = function (eq, ptrStyle, c) {
    const bg = c.isLight ? "rgba(255,255,255,0.94)" : "rgba(10,16,30,0.92)";
    const bd = c.isLight ? "rgba(15,23,42,0.14)" : "rgba(148,163,184,0.22)";
    const tx = c.isLight ? "#0f172a" : "#f1f5f9";
    return {
      trigger: "axis", confine: true, axisPointer: ptrStyle, showContent: true,
      backgroundColor: bg, borderColor: bd, borderWidth: 1, padding: [6, 9],
      extraCssText: "border-radius:12px;backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:0 12px 28px rgba(0,0,0,0.34);",
      textStyle: { color: tx, fontSize: 12 },
      formatter: (params) => {
        const idx = Array.isArray(params) && params[0] ? params[0].dataIndex : -1;
        const row = (idx >= 0 && eq[idx]) ? eq[idx] : null;
        if (!row) return "";
        const stPct = (Number(row.strategy) - 1) * 100;
        const bmPct = (Number(row.benchmark) - 1) * 100;
        const exPct = stPct - bmPct;
        const fmtP = (v) => Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : "--";
        const colSt = stPct >= 0 ? c.colUp : c.colDown;
        const colEx = exPct >= 0 ? c.colUp : c.colDown;
        const _escT = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
        return `<div style="min-width:146px;line-height:1.32;font-variant-numeric:tabular-nums;">`
          + `<div style="font-weight:700;font-size:12px;margin-bottom:5px;color:${tx};">${_escT(row.date || "")}</div>`
          + `<div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:${c.colSub};">全仓策略</span><b style="color:${colSt};">${fmtP(stPct)}</b></div>`
          + `<div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:${c.colSub};">一直持仓</span><span style="color:${tx};">${fmtP(bmPct)}</span></div>`
          + `<div style="display:flex;justify-content:space-between;gap:14px;margin-top:4px;padding-top:4px;border-top:1px solid ${c.colGrid};"><span style="color:${c.colSub};">超额收益</span><b style="color:${colEx};">${fmtP(exPct)}</b></div>`
          + `</div>`;
      },
    };
  };

  function scheduleLsRedraw(delayMs) {
    if (_lsTimer) clearTimeout(_lsTimer);
    _lsTimer = setTimeout(() => {
      _lsTimer = null;
      if (window.__v1100LandscapeApi && typeof window.__v1100LandscapeApi.redraw === "function") {
        window.__v1100LandscapeApi.redraw();
      } else {
        window.dispatchEvent(new Event("resize"));
      }
    }, delayMs);
  }

  function syncLsRailActive() {
    const rail = document.getElementById("hzLsRail");
    if (!rail || !window.__v1100LandscapeApi) return;
    const st = window.__v1100LandscapeApi.getState();
    rail.querySelectorAll("[data-ls-cm]").forEach((b) => {
      const act = b.dataset.lsCm === st.chartMode;
      b.classList.toggle("active", act);
      b.setAttribute("aria-pressed", act ? "true" : "false");
    });
    rail.querySelectorAll("[data-ls-rng]").forEach((b) => {
      const act = b.dataset.lsRng === st.range;
      b.classList.toggle("active", act);
      b.setAttribute("aria-pressed", act ? "true" : "false");
    });
    const maWrap = document.getElementById("hzLsMaWrap");
    const maStrip = document.getElementById("hzLsMaStrip");
    const maTrig = document.getElementById("hzLsMaTrigger");
    if (maWrap) maWrap.hidden = st.chartMode !== "kline";
    if (st.chartMode !== "kline" && maStrip) { maStrip.hidden = true; if (maTrig) maTrig.classList.remove("is-open"); }
    if (maStrip) {
      const mp = (window.__v1100LandscapeApi.getMaPrefs && window.__v1100LandscapeApi.getMaPrefs()) || { ma5: true, ma10: true, ma20: true, ma60: true, stop: true };
      let onCnt = 0;
      maStrip.querySelectorAll("[data-ls-ma]").forEach((btn) => {
        const k = btn.dataset.lsMa;
        const on = mp[k] !== false;
        if (on) onCnt++;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      });
      if (maTrig) maTrig.textContent = `均线(${onCnt}) ▾`;
    }
  }

  let _lsKeyHandler = null;

  function mountLandscapeChrome() {
    if (!document.getElementById("hzLsHud")) {
      const hud = document.createElement("div");
      hud.id = "hzLsHud";
      hud.className = "hz-ls-hud";
      hud.innerHTML = `<button type="button" class="hz-ls-hud-back" id="hzLsHudBackBtn" aria-label="退出横屏">‹ 返回</button><div class="hz-ls-hud-step" role="group" aria-label="自选切股"><button type="button" class="hz-ls-step-btn" data-hz-wl-step="-1" aria-label="上一只自选">‹</button><button type="button" class="hz-ls-step-btn" data-hz-wl-step="1" aria-label="下一只自选">›</button></div><div class="hz-ls-hud-left"></div><div class="hz-ls-ma-toggle-wrap" id="hzLsMaWrap"><button type="button" class="hz-ls-ma-trigger" id="hzLsMaTrigger" aria-expanded="false">均线(5) ▾</button><div class="hz-ls-ma-popover" id="hzLsMaStrip" role="group" aria-label="均线显示开关" hidden><button type="button" class="hz-ls-ma-chip active" data-ls-ma="ma5"><i style="background:var(--ma5, var(--hz-accent, var(--accent, #6CA6DF)))"></i>M5</button><button type="button" class="hz-ls-ma-chip active" data-ls-ma="ma10"><i style="background:var(--ma10,#f59e0b)"></i>M10</button><button type="button" class="hz-ls-ma-chip active" data-ls-ma="ma20"><i style="background:var(--ma20,#a78bfa)"></i>M20</button><button type="button" class="hz-ls-ma-chip active" data-ls-ma="ma60"><i style="background:var(--ma60,#fb7185)"></i>M60</button><button type="button" class="hz-ls-ma-chip active" data-ls-ma="stop"><i style="background:var(--warn,#fbbf24)"></i>止损</button></div></div><div class="hz-ls-hud-right mono"></div>`;
      document.body.appendChild(hud);
      const backBtn = hud.querySelector("#hzLsHudBackBtn");
      if (backBtn) backBtn.onclick = () => { window.__v980ExitLandscapeChart(); };
      const maTrigBtn = hud.querySelector("#hzLsMaTrigger");
      const maPop = hud.querySelector("#hzLsMaStrip");
      if (maTrigBtn && maPop) {
        maTrigBtn.onclick = (ev) => {
          ev.stopPropagation();
          const willOpen = maPop.hidden;
          maPop.hidden = !willOpen;
          maTrigBtn.classList.toggle("is-open", willOpen);
          maTrigBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
        };
      }
      hud.querySelectorAll("[data-ls-ma]").forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          if (window.__v1100LandscapeApi && typeof window.__v1100LandscapeApi.toggleMa === "function") {
            window.__v1100LandscapeApi.toggleMa(btn.dataset.lsMa);
            syncLsRailActive();
          }
        };
      });
    }
    const hudStep = document.querySelector("#hzLsHud .hz-ls-hud-step");
    if (hudStep) {
      const liveNow = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : null;
      const wlCnt = (liveNow && Array.isArray(liveNow.watchlist)) ? liveNow.watchlist.filter((x) => x && x.secid).length : 0;
      hudStep.hidden = wlCnt < 2;
    }
    if (!document.getElementById("hzLsRail")) {
      const rail = document.createElement("div");
      rail.id = "hzLsRail";
      rail.className = "hz-ls-rail";
      rail.setAttribute("aria-label", "横屏快捷控制轨");
      rail.innerHTML = `
        <div class="hz-ls-rail-head">
          <button type="button" class="hz-ls-btn is-exit" id="hzLsExitBtn" aria-label="退出横屏">✕<span class="hz-ls-sub">退出</span></button>
        </div>
        <div class="hz-ls-rail-scroll">
          <button type="button" class="hz-ls-btn" data-ls-cm="kline">日K</button>
          <button type="button" class="hz-ls-btn" data-ls-cm="intraday">分时</button>
          <button type="button" class="hz-ls-btn" data-ls-cm="equity">收益</button>
          <div class="hz-ls-sep" aria-hidden="true"></div>
          <button type="button" class="hz-ls-btn" data-ls-rng="3m">3月</button>
          <button type="button" class="hz-ls-btn" data-ls-rng="6m">6月</button>
          <button type="button" class="hz-ls-btn" data-ls-rng="1y">1年</button>
          <button type="button" class="hz-ls-btn" data-ls-rng="all">全部</button>
        </div>
      `;
      document.body.appendChild(rail);
      const exitBtn = rail.querySelector("#hzLsExitBtn");
      if (exitBtn) exitBtn.onclick = () => { window.__v980ExitLandscapeChart(); };
      rail.querySelectorAll("[data-ls-cm]").forEach((b) => {
        b.onclick = () => {
          if (window.__v1100LandscapeApi) window.__v1100LandscapeApi.setChartMode(b.dataset.lsCm);
          rebindLandscapeObservers();
          syncLsRailActive();
          scheduleLsRedraw(60);
        };
      });
      rail.querySelectorAll("[data-ls-rng]").forEach((b) => {
        b.onclick = async () => {
          if (window.__v1100LandscapeApi) await window.__v1100LandscapeApi.setRange(b.dataset.lsRng);
          rebindLandscapeObservers();
          syncLsRailActive();
          scheduleLsRedraw(80);
        };
      });
    }
    if (!_lsKeyHandler) {
      _lsKeyHandler = (ev) => {
        if (ev && ev.key === "Escape" && document.body && document.body.classList.contains("v980-landscape-chart")) {
          window.__v980ExitLandscapeChart();
        }
      };
      window.addEventListener("keydown", _lsKeyHandler);
    }
    syncLsRailActive();
  }

  function unmountLandscapeChrome() {
    const hud = document.getElementById("hzLsHud");
    if (hud) hud.remove();
    const rail = document.getElementById("hzLsRail");
    if (rail) rail.remove();
    if (_lsRO) { try { _lsRO.disconnect(); } catch (_) {} _lsRO = null; }
    if (_lsWinHandler) {
      window.removeEventListener("resize", _lsWinHandler);
      window.removeEventListener("orientationchange", _lsWinHandler);
      if (window.visualViewport) window.visualViewport.removeEventListener("resize", _lsWinHandler);
      _lsWinHandler = null;
    }
    if (_lsKeyHandler) {
      window.removeEventListener("keydown", _lsKeyHandler);
      _lsKeyHandler = null;
    }
    if (_lsTimer) { clearTimeout(_lsTimer); _lsTimer = null; }
    if (_lsBootTimer) { clearTimeout(_lsBootTimer); _lsBootTimer = null; }
  }

  window.__v980ExitLandscapeChart = async function () {
    ++_lsSeq;
    const wasOn = Boolean(document.body && document.body.classList.contains("v980-landscape-chart"));
    try {
      if (document.body) document.body.classList.remove("v980-landscape-chart");
      unmountLandscapeChrome();
      if (wasOn && window.HaoziNative && typeof window.HaoziNative.setOrientation === "function") {
        await window.HaoziNative.setOrientation("auto");
      }
    } catch (_) {
      // ignore native bridge orientation failure; guarantee UI exit in finally
    } finally {
      if (document.body) document.body.classList.remove("v980-landscape-chart");
      unmountLandscapeChrome();
      window.HaoziPlainUx?.repositionIosStickyQuote?.();
      try { window.HaoziAltitudeGauge?.resume?.(); } catch (_) {}
      if (wasOn) {
        scheduleLsRedraw(160);
        setTimeout(() => {
          if (document.body && !document.body.classList.contains("v980-landscape-chart")) {
            if (typeof window.__haoziRedrawActiveCharts === "function") window.__haoziRedrawActiveCharts();
            else window.dispatchEvent(new Event("resize"));
          }
        }, 580);
      }
    }
    return false;
  };

  async function toggleChartLandscape() {
    const currentlyOn = Boolean(document.body && document.body.classList.contains("v980-landscape-chart"));
    if (!currentlyOn) {
      const chartBox = document.getElementById("mainChartBox");
      if (!chartBox) {
        notify("请先进入行情分析页查看 K 线图后再开启横屏");
        return false;
      }
      const mySeq = ++_lsSeq;
      document.body.classList.add("v980-landscape-chart");
      window.HaoziPlainUx?.hideIosStickyQuote?.();
      mountLandscapeChrome(); try { const _lsSt = (window.__haoziIosRangeCtx && typeof window.__haoziIosRangeCtx.getState === "function") ? window.__haoziIosRangeCtx.getState() : null; const _lsSid = String((_lsSt && _lsSt.secid) || "").toLowerCase(); const _lsOtc = _lsSid.startsWith("of.") || Boolean(_lsSt && _lsSt.analysis && _lsSt.analysis.is_otc_fund); const _lsIb = document.querySelector('#hzLsRail [data-ls-cm="intraday"]'); if (_lsIb) _lsIb.hidden = _lsOtc; } catch (_) {}
      if (window.HaoziNative && typeof window.HaoziNative.setOrientation === "function") {
        await window.HaoziNative.setOrientation("landscape");
      }
      if (mySeq !== _lsSeq || !document.body || !document.body.classList.contains("v980-landscape-chart")) {
        return false;
      }
      if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") {
        window.HaoziNative.haptic("light");
      }
      rebindLandscapeObservers();
      scheduleLsRedraw(80);
      if (_lsBootTimer) clearTimeout(_lsBootTimer);
      _lsBootTimer = setTimeout(() => {
        _lsBootTimer = null;
        if (mySeq === _lsSeq && document.body && document.body.classList.contains("v980-landscape-chart")) {
          scheduleLsRedraw(40);
          setTimeout(() => {
            if (mySeq === _lsSeq && document.body && document.body.classList.contains("v980-landscape-chart")) {
              scheduleLsRedraw(40);
            }
          }, 340);
        }
      }, 280);
      return true;
    }
    return await window.__v980ExitLandscapeChart();
  }

  window.__v980ToggleLandscapeChart = toggleChartLandscape;
  window.toggleChartLandscape = toggleChartLandscape;
})();


/* === v13.2.0 iOS Full User-Perceptible Closure + v13.2.0 NI1/NI3/NI5/NI6/NI7/NI8 Upgrades === */
(function () {
  const OLED_KEY = "haozi_v1020_oled_black";
  const FONT_KEY = "haozi_v1020_font_scale";
  const GRP_KEY = "haozi_v1010_active_group";
  const PRIV_KEY = "haozi_v960_privacy_mask";
  const MANAGED_STATIC_KEYS = [
    "hz_view_mode", "hz_theme", "hz_color", "hz_palette",
    "hz_allin_cap", "hz_radar_sizing", "hz_v91_scheme", "hz_recent_stocks",
    "hz_watch_groups", "hz_watch_layout",
    PRIV_KEY, GRP_KEY, OLED_KEY, FONT_KEY,
  ];

  function safeEsc(v) {
    if (typeof window.__haoziEscHtml === "function") return window.__haoziEscHtml(v);
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToolToast(msg) {
    if (typeof window.__haoziShowToast === "function") {
      window.__haoziShowToast(msg);
    }
  }

  function hydrateWatchGroupsFromRaw(raw) {
    try {
      const wg = window.__v980WatchGroups;
      if (!wg || !raw) return;
      const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (obj && obj.groups && typeof obj.groups === "object" && wg._map) {
        for (const [k, v] of Object.entries(obj.groups)) {
          wg._map.set(String(k), String(v));
        }
      }
      if (obj && Array.isArray(obj.pinned) && wg._pinned) {
        wg._pinned.clear();
        for (const s of obj.pinned) wg._pinned.add(String(s));
      }
    } catch (_) {}
  }

  /* NI8: OLED Pure Black & Dynamic Font Scale Helpers */
  function applyOledBlack(on) {
    try {
      const flag = Boolean(on);
      if (document && document.documentElement) document.documentElement.classList.toggle("v1020-oled-black", flag);
      if (document && document.body) document.body.classList.toggle("v1020-oled-black", flag);
      if (flag && document && document.documentElement) {
        if (document.documentElement.dataset) document.documentElement.dataset.theme = "dark";
        else if (typeof document.documentElement.setAttribute === "function") document.documentElement.setAttribute("data-theme", "dark");
        localStorage.setItem("hz_theme", "dark");
        if (typeof window.__haoziSyncThemeState === "function") window.__haoziSyncThemeState("dark");
      }
      localStorage.setItem(OLED_KEY, flag ? "1" : "0");
      if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") { try { window.HaoziChroma.syncFromDom(true); } catch (_) {} }
      if (window.HaoziEventBus && typeof window.HaoziEventBus.emit === "function") {
        window.HaoziEventBus.emit("theme:changed", { oled: flag, theme: flag ? "dark" : (localStorage.getItem("hz_theme") || "auto") });
      }
      if (window.HaoziNative && typeof window.HaoziNative.setTheme === "function") {
        const curScheme = (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.v91Scheme) || localStorage.getItem("hz_v91_scheme") || "obsidian_glass";
        const curTheme = flag ? "dark" : (localStorage.getItem("hz_theme") || "auto");
        const _bgMap = window.V91_IOS_NATIVE_BG_MAP || { obsidian_glass: { dark: "#0C0E12", light: "#F0F2F5" } };
        const pair = _bgMap[curScheme] || _bgMap.obsidian_glass;
        const isLt = curTheme === "light" || (curTheme !== "dark" && window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
        const accentHex = (getComputedStyle(document.documentElement).getPropertyValue("--accent") || "").trim();
        window.HaoziNative.setTheme({
          theme: curTheme,
          scheme: curScheme,
          bgHex: flag ? "#000000" : (isLt ? pair.light : pair.dark),
          accentHex,
          oled: flag,
        });
      }
    } catch (_) {}
  }

  function applyLargeFont(on) {
    try {
      const flag = Boolean(on);
      if (document && document.documentElement) document.documentElement.classList.toggle("v1020-font-lg", flag);
      if (document && document.body) document.body.classList.toggle("v1020-font-lg", flag);
      try {
        localStorage.setItem(FONT_KEY, flag ? "lg" : "normal");
      } catch (_) {}
      if (window.HaoziSmartText && typeof window.HaoziSmartText.scheduleScan === "function") {
        window.HaoziSmartText.scheduleScan(60);
      }
    } catch (_) {}
  }

  function reapplyAllVisualPrefs() {
    try {
      const savedScheme = localStorage.getItem("hz_v91_scheme") || "obsidian_glass";
      const savedTheme = localStorage.getItem("hz_theme") || "auto";
      if (typeof window.__haoziApplyV91Scheme === "function") {
        window.__haoziApplyV91Scheme(savedScheme, savedTheme, { animate: false, syncManaged: false, silent: true });
      } else if (document && document.documentElement) {
        document.documentElement.dataset.v91Scheme = savedScheme;
        if (savedTheme === "dark" || savedTheme === "light") document.documentElement.dataset.theme = savedTheme;
      }
      const isLightEff = (savedTheme === "light") || (savedTheme !== "dark" && window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
      applyOledBlack(!isLightEff && localStorage.getItem(OLED_KEY) === "1");
      applyLargeFont(localStorage.getItem(FONT_KEY) === "lg");
      if (document && document.body) {
        document.body.classList.toggle("v960-privacy-masked", localStorage.getItem(PRIV_KEY) === "1");
      }
      const wgRaw = localStorage.getItem("hz_watch_groups");
      if (wgRaw) hydrateWatchGroupsFromRaw(wgRaw);
    } catch (_) {}
  }

  window.__v1020ToggleOledBlack = function (force) {
    const next = typeof force === "boolean"
      ? force
      : !(document && document.body && (document.documentElement.classList.contains("v1020-oled-black") || document.body.classList.contains("v1020-oled-black")));
    applyOledBlack(next);
    if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("selection");
    if (typeof window.__haoziRedrawActiveCharts === "function") window.__haoziRedrawActiveCharts();
    if (typeof window.__v1020SyncManagedPrefs === "function") window.__v1020SyncManagedPrefs();
    return next;
  };

  window.__v1020ToggleLargeFont = function (force) {
    const next = typeof force === "boolean"
      ? force
      : !(document && document.body && (document.documentElement.classList.contains("v1020-font-lg") || document.body.classList.contains("v1020-font-lg")));
    applyLargeFont(next);
    if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("light");
    if (typeof window.__v1020SyncManagedPrefs === "function") window.__v1020SyncManagedPrefs();
    return next;
  };

  /* NI7: Unified hz_* & Preference Keys Sync to Managed Storage */
  window.__v1020CollectManagedPrefs = function () {
    const prefs = {};
    const EXCLUDED_CACHE_RE = /^hz_(radar_cache|kline|quote|market_cache|cache_)/i;
    try {
      if (typeof localStorage !== "undefined") {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && !EXCLUDED_CACHE_RE.test(k) && (k.startsWith("hz_") || MANAGED_STATIC_KEYS.includes(k))) {
            const v = localStorage.getItem(k);
            if (v !== null) prefs[k] = v;
          }
        }
        for (const k of MANAGED_STATIC_KEYS) {
          if (prefs[k] === undefined) {
            const v = localStorage.getItem(k);
            if (v !== null) prefs[k] = v;
          }
        }
      }
    } catch (_) {}
    return prefs;
  };

  window.__v1020SyncManagedPrefs = async function (incomingPrefs) {
    try {
      if (incomingPrefs && typeof incomingPrefs === "object" && typeof localStorage !== "undefined") {
        for (const [k, v] of Object.entries(incomingPrefs)) {
          if ((k.startsWith("hz_") || MANAGED_STATIC_KEYS.includes(k)) && v !== undefined && v !== null) {
            localStorage.setItem(k, String(v));
          }
        }
        reapplyAllVisualPrefs();
      }
    } catch (_) {}
    const merged = window.__v1020CollectManagedPrefs();
    try {
      if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        await window.HaoziNative.storageSet("managed_prefs", JSON.stringify(merged));
      }
    } catch (_) {}
    return merged;
  };

  window.__v1020LoadManagedPrefs = async function () {
    try {
      if (window.HaoziNative && typeof window.HaoziNative.storageGet === "function") {
        const raw = await window.HaoziNative.storageGet("managed_prefs");
        if (raw) {
          const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
          if (parsed && typeof parsed === "object" && typeof localStorage !== "undefined") {
            for (const [k, v] of Object.entries(parsed)) {
              if ((k.startsWith("hz_") || MANAGED_STATIC_KEYS.includes(k)) && localStorage.getItem(k) === null && v !== null) {
                localStorage.setItem(k, String(v));
              }
            }
          }
        }
        const wgRaw = await window.HaoziNative.storageGet("watch_groups");
        if (wgRaw) hydrateWatchGroupsFromRaw(wgRaw);
      }
    } catch (_) {}
    reapplyAllVisualPrefs();
  };

  /* NI3: Silent Foreground Bonjour Probe (5-min throttle) + Corner Green Dot on Tools Button */
  let _lastBonjourProbeTs = 0;
  let _lanDesktopOnline = false;
  let _lanPeerLabel = "";

  function updateLanBadgeUI() {
    const badge = document.getElementById("v1020LanOnlineBadge");
    if (!badge) return;
    badge.style.display = _lanDesktopOnline ? "block" : "none";
    const btn = document.getElementById("v1010BtnTools");
    if (btn && _lanPeerLabel) {
      btn.title = "快捷工具箱（已连电脑：" + _lanPeerLabel + "）";
    }
  }

  window.__v1020ForegroundBonjourProbe = async function (force) {
    const now = Date.now();
    if (!force && now - _lastBonjourProbeTs < 5 * 60 * 1000) {
      return { throttled: true, online: _lanDesktopOnline };
    }
    _lastBonjourProbeTs = now;
    try {
      const res = window.__v960DiscoverDesktop ? await window.__v960DiscoverDesktop() : { peers: [] };
      const peers = (res && Array.isArray(res.peers)) ? res.peers : [];
      _lanDesktopOnline = peers.length > 0;
      _lanPeerLabel = peers.length ? String(peers[0].name || peers[0].url || peers[0].ip || "Desktop") : "";
      updateLanBadgeUI();
      return { throttled: false, online: _lanDesktopOnline, peers, error: res && res.error ? res.error : "" };
    } catch (_) {
      return { throttled: false, online: false, peers: [] };
    }
  };

  const _prevFg = window.__haoziOnForeground;
  window.__haoziOnForeground = function () {
    window.__v1020ForegroundBonjourProbe(false).catch(() => {});
    if (typeof _prevFg === "function") return _prevFg();
  };

  /* NI5: Pull-to-Refresh Banner on #iosScroll (excluding #mainChartBox / #simChartBox) */
  function bindPullToRefresh() {
    const sc = document.getElementById("iosScroll");
    if (!sc || sc.dataset.v1020PtrBound === "1") return;
    sc.dataset.v1020PtrBound = "1";
    let banner = document.getElementById("v1020PtrBanner");
    if (!banner && document.body) {
      const wrap = document.createElement("div");
      wrap.innerHTML = `<div id="v1020PtrBanner" class="v1020-ptr-banner">↓ 下拉刷新行情</div>`;
      banner = wrap.firstElementChild;
      document.body.appendChild(banner);
    }
    let startX = 0;
    let startY = 0;
    let pulling = false;
    let armed = false;
    sc.addEventListener("touchstart", (e) => {
      if ((document.body && document.body.classList.contains("v980-landscape-chart")) || document.querySelector(".is-reordering") || (e.target && typeof e.target.closest === "function" && e.target.closest("#mainChartBox, #simChartBox, .idx-strip, .chip-row, .v60-ios-stock-strip, .watch-drag-handle, .is-reordering, .watch-swipe-open"))) {
        pulling = false;
        armed = false;
        return;
      }
      if (e.touches.length === 1 && sc.scrollTop <= 0) {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        pulling = true;
        armed = false;
      } else {
        pulling = false;
      }
    }, { passive: true });
    sc.addEventListener("touchmove", (e) => {
      if (document.querySelector(".is-reordering") || e.defaultPrevented) {
        pulling = false;
        armed = false;
        const bGuard = document.getElementById("v1020PtrBanner");
        if (bGuard) bGuard.classList.remove("visible");
        return;
      }
      if (!pulling || e.touches.length !== 1) return;
      if (sc.scrollTop > 0) { pulling = false; return; }
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      const b = document.getElementById("v1020PtrBanner");
      if (!b) return;
      if (Math.abs(dx) > 14 && dy <= Math.abs(dx) * 1.5) {
        pulling = false;
        armed = false;
        b.classList.remove("visible");
        return;
      }
      if (dy > 18 && dy > Math.abs(dx) * 1.5) {
        b.classList.add("visible");
        if (dy >= 64) {
          b.textContent = "↻ 松手立即刷新";
          if (!armed) {
            armed = true;
            if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("selection");
          }
        } else {
          b.textContent = "↓ 下拉刷新行情";
          armed = false;
        }
      } else {
        b.classList.remove("visible");
      }
    }, { passive: true });
    const finishPull = (e) => {
      const b = document.getElementById("v1020PtrBanner");
      if (document.querySelector(".is-reordering") || (e && e.defaultPrevented)) {
        pulling = false;
        armed = false;
        if (b) b.classList.remove("visible");
        return;
      }
      if (pulling && armed) {
        if (b) b.textContent = "正在刷新...";
        const btn = document.getElementById("btnRefresh");
        if (btn) btn.click();
        setTimeout(() => { if (b) b.classList.remove("visible"); }, 650);
      } else if (b) {
        b.classList.remove("visible");
      }
      pulling = false;
      armed = false;
    };
    sc.addEventListener("touchend", finishPull, { passive: true });
    sc.addEventListener("touchcancel", finishPull, { passive: true });
  }

  /* Slim Topbar: Single Tools Button with Corner LAN Green Dot (375px safe) */
  function injectTopbarControls() {
    const bar = document.getElementById("iosTopbar");
    if (!bar || document.getElementById("v1010IosQuickBar")) return;
    const target = bar.querySelector(".tb-right") || bar;
    const host = document.createElement("div");
    host.id = "v1010IosQuickBar";
    host.className = "v1020-tools-wrap";
    host.style.cssText = "flex-shrink:0;";
    host.innerHTML = `
      <button type="button" id="v1010BtnTools" class="l-icon" aria-label="快捷工具箱" title="快捷工具箱"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg></button>
      <span id="v1020LanOnlineBadge" class="v1020-lan-corner-dot" style="display:${_lanDesktopOnline ? "block" : "none"}" title="已发现局域网在线桌面端"></span>
    `;
    target.appendChild(host);
    updateLanBadgeUI();
    document.getElementById("v1010BtnTools").onclick = () => window.__v1010OpenQuickToolsSheet();
  }

  window.__v1010OpenQuickToolsSheet = function () {
    const isOled = document.body && (document.documentElement.classList.contains("v1020-oled-black") || document.body.classList.contains("v1020-oled-black"));
    const isLargeFont = document.body && (document.documentElement.classList.contains("v1020-font-lg") || document.body.classList.contains("v1020-font-lg"));
    const isPriv = document.body && document.body.classList.contains("v960-privacy-masked");
    const activeGrp = (typeof localStorage !== "undefined" && localStorage.getItem(GRP_KEY)) || "全部";
    const curSkin = (typeof window.__haoziGetV91Theme === "function")
      ? window.__haoziGetV91Theme()
      : { name: "曜石液态玻璃", motionTag: "液态玻璃", fullTag: "液态玻璃 · 大圆角折射", bg: "linear-gradient(135deg,#060b14,#0284c7)", svg: "" };
    const bodyHtml = `
      <div style="display:grid;gap:10px;padding-bottom:6px;">
        <button type="button" id="v1010QuickSkinBtn" class="v91-quick-skin-bar">
          <span style="display:flex;align-items:center;gap:10px;min-width:0">
            <span class="v91-studio-ico" style="width:34px;height:34px;border-radius:10px;background:${curSkin.bg}">${curSkin.svg}</span>
            <span style="min-width:0">
              <div style="font-size:13.5px;font-weight:700;color:var(--text-primary)">${safeEsc(curSkin.name)}</div>
              <div style="font-size:12px;color:var(--text-secondary)">${safeEsc(curSkin.motionTag || "简约主题")}</div>
            </span>
          </span>
          <span class="ios-btn sm primary" style="pointer-events:none">换肤</span>
        </button>
        <div class="well" style="padding:12px;display:grid;gap:10px;">
          <div style="font-weight:700;font-size:13.5px;color:var(--text-primary);">⚡ 看图与盯盘快捷操作</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" id="v1010SheetPriv" class="ios-btn sm ${isPriv ? "primary" : ""}">👁️ 隐藏金额${isPriv ? "：开" : "：关"}</button>
            <button type="button" id="v1010SheetLand" class="ios-btn sm">⛶ 横屏看图</button>
            <button type="button" id="v1010SheetPlaybook" class="ios-btn sm">📖 策略指南</button>
            <button type="button" id="v1020ToggleOled" class="ios-btn sm ${isOled ? "primary" : ""}">🖤 OLED纯黑${isOled ? "：开" : "：关"}</button>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border-subtle);">
            <button type="button" id="v1010PinIsland" class="ios-btn sm primary">📍 钉到灵动岛</button>
            <button type="button" id="v1010BgToggle" class="ios-btn sm ${(typeof localStorage !== "undefined" && localStorage.getItem("haozi_v312_bg_monitor") === "0") ? "" : "primary"}">🛡️ 后台止损巡检：${(typeof localStorage !== "undefined" && localStorage.getItem("haozi_v312_bg_monitor") === "0") ? "关" : "开"}</button>
          </div>
          <div style="font-size:12px;line-height:1.45;color:var(--text-secondary);">受 iOS 省电机制限制，后台巡检为尽力而为，剧烈波动请以券商条件单为准。</div>
        </div>
        <div class="well" style="padding:12px;display:grid;gap:10px;">
          <div style="font-weight:700;font-size:13.5px;color:var(--text-primary);">☁️ 数据备份与本地记录</div>
          <div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" id="v1010OpenLanSync" class="ios-btn sm primary">勾选同步电脑/手机</button>
              <button type="button" id="v1010ScanLan" class="ios-btn sm">秒扫局域网电脑</button>
            </div>
            <div id="v1010LanRes" style="margin-top:6px;font-size:12px;color:var(--text-secondary);"></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border-subtle);">
            <button type="button" id="v1010ExportSnap" class="ios-btn sm primary">导出备份</button>
            <button type="button" id="v1010ImportSnap" class="ios-btn sm">导入并合并</button>
            <input id="v1010SnapFile" type="file" accept=".json" style="display:none" />
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px solid var(--border-subtle);">
            <span style="font-size:12px;color:var(--text-secondary);">本地已存走势：<strong id="v1020OfflineCacheCount" style="color:var(--text-primary)">读取中...</strong></span>
            <button type="button" id="v1020ClearOfflineCache" class="ios-btn sm">清理记录</button>
          </div>
          <div style="display:grid;gap:8px;padding-top:8px;border-top:1px solid var(--border-subtle);">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <span style="font-size:12px;color:var(--text-secondary);">问题日志：<strong id="v253IosDiagCount" style="color:var(--text-primary)">读取中...</strong></span>
              <span style="font-size:11px;color:var(--text-secondary);">已隐藏金额与密码</span>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" id="v253IosExportDiagLog" class="ios-btn sm primary">导出问题日志</button>
              <button type="button" id="v253IosCopyDiagLog" class="ios-btn sm">复制问题摘要</button>
            </div>
          </div>
        </div>
      </div>
    `;
    if (typeof window.__haoziOpenSheet === "function") {
      window.__haoziOpenSheet("快捷工具箱", bodyHtml);
    } else {
      return;
    }

    const skinBtn = document.getElementById("v1010QuickSkinBtn");
    if (skinBtn) {
      skinBtn.onclick = () => {
        if (window.HaoziNative && window.HaoziNative.haptic) window.HaoziNative.haptic("selection");
        if (typeof window.__haoziOpenV91ThemeSheet === "function") window.__haoziOpenV91ThemeSheet();
      };
    }

    const privBtn = document.getElementById("v1010SheetPriv");
    if (privBtn) privBtn.onclick = async () => {
      try {
        const wasMasked = Boolean(document.body && document.body.classList.contains("v960-privacy-masked"));
        const on = window.__v960TogglePrivacyMask ? await window.__v960TogglePrivacyMask(true) : wasMasked;
        const actualMasked = Boolean(document.body && document.body.classList.contains("v960-privacy-masked"));
        privBtn.classList.toggle("primary", actualMasked);
        privBtn.textContent = `👁️ 隐藏金额${actualMasked ? "：开" : "：关"}`;
        if (wasMasked && actualMasked) {
          showToolToast("身份验证未通过，保持资产隐私遮罩开启");
          return;
        }
        if (window.__v1020SyncManagedPrefs) window.__v1020SyncManagedPrefs();
        if (window.HaoziNative && window.HaoziNative.haptic) window.HaoziNative.haptic("selection");
        showToolToast(on ? "已开启资产隐私遮罩" : "已解除资产隐私遮罩");
      } catch (err) {
        showToolToast("隐私开关操作失败：" + ((err && err.message) || err));
      }
    };
    const landBtn = document.getElementById("v1010SheetLand");
    if (landBtn) landBtn.onclick = async () => {
      try {
        if (typeof window.__haoziCloseSheet === "function") window.__haoziCloseSheet(false);
        if (window.__v980ToggleLandscapeChart) await window.__v980ToggleLandscapeChart();
      } catch (err) {
        showToolToast("横屏切换失败：" + ((err && err.message) || err));
      }
    };
    document.getElementById("v1010SheetPlaybook").onclick = () => {
      if (typeof window.__haoziOpenPlaybook === "function") window.__haoziOpenPlaybook();
    };

    const openLanSyncBtn = document.getElementById("v1010OpenLanSync");
    if (openLanSyncBtn) {
      openLanSyncBtn.onclick = () => {
        if (typeof window.__haoziOpenLanSyncSheet === "function") window.__haoziOpenLanSyncSheet();
      };
    }
    const scanLanBtn = document.getElementById("v1010ScanLan");
    if (scanLanBtn) scanLanBtn.onclick = async () => {
      const box = document.getElementById("v1010LanRes");
      if (box) box.textContent = "正在查找同一 Wi-Fi 下的电脑端...";
      try {
        const res = await window.__v1020ForegroundBonjourProbe(true);
        const peers = (res && res.peers) || [];
        if (peers.length && box) {
          box.innerHTML = peers.map((p) => {
            const peerName = safeEsc(p.name || "桌面端");
            const peerAddr = safeEsc(p.url || p.ip || "local");
            const peerUrl = String(p.url || (p.ip ? `http://${p.ip}:${p.port || 8765}` : "")).trim();
            const btnHtml = peerUrl
              ? `<button type="button" class="ios-btn sm primary v1020-set-lan-btn" data-peer-url="${safeEsc(peerUrl)}" style="margin-left:8px;">设为同步地址</button>`
              : "";
            return `<div style="margin-top:6px;display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;"><span>发现：<b>${peerName}</b> (${peerAddr})</span>${btnHtml}</div>`;
          }).join("");
          box.querySelectorAll(".v1020-set-lan-btn").forEach((b) => {
            b.onclick = async () => {
              try {
                const url = b.dataset.peerUrl || "";
                if (!url || typeof window.__v1020SetLanSyncUrl !== "function") return;
                const r = await window.__v1020SetLanSyncUrl(url);
                if (r && r.ok) {
                  showToolToast(`已将同步地址设为 ${url}`);
                } else {
                  showToolToast("设置同步地址失败：" + ((r && r.error) || "请检查网络"));
                }
              } catch (err) {
                showToolToast("设置同步地址失败：" + ((err && err.message) || err));
              }
            };
          });
        } else if (box) {
          box.textContent = (res && res.error)
            ? res.error
            : "未发现局域网在线桌面端，请确认电脑端已开启且在同一 Wi-Fi 下。";
        }
      } catch (err) {
        if (box) box.textContent = "局域网扫描失败：" + ((err && err.message) || err);
        showToolToast("局域网扫描失败：" + ((err && err.message) || err));
      }
    };

    const exportSnapBtn = document.getElementById("v1010ExportSnap");
    if (exportSnapBtn) exportSnapBtn.onclick = async () => {
      if (!window.__v980CloudSync || exportSnapBtn.disabled) return;
      exportSnapBtn.disabled = true;
      try {
        const live = typeof window.__v1020GetLiveState === "function"
          ? window.__v1020GetLiveState()
          : { watchlist: [], holdings: [], journal: [], settings: {}, managedPrefs: {} };
        const safeSettings = (live.settings && typeof live.settings === "object") ? { ...live.settings } : {};
        delete safeSettings.wechat_webhook_url;
        delete safeSettings.webhook_url;
        const snap = window.__v980CloudSync.exportSnapshot({
          watchlist: live.watchlist,
          holdings: live.holdings,
          journal: live.journal,
          liveSimTrades: Array.isArray(live.liveSimTrades) ? live.liveSimTrades : [],
          autopilotMeta: live.autopilotMeta || {},
          priceAlerts: Array.isArray(live.priceAlerts) ? live.priceAlerts : [],
          settings: safeSettings,
          managedPrefs: live.managedPrefs,
          settingsUpdatedAt: Date.now(),
        });
        const txt = JSON.stringify(snap, null, 2);
        if (window.HaoziNative && typeof window.HaoziNative.shareFile === "function") {
          const shareRes = await window.HaoziNative.shareFile("haozi_cloud_snapshot.json", txt);
          if (shareRes && shareRes.ok === false) {
            showToolToast(shareRes.error || "导出分享失败，请重试");
          } else {
            showToolToast("已打开系统分享，导出备份文件");
          }
        }
        return snap;
      } catch (err) {
        showToolToast("导出备份文件失败：" + ((err && err.message) || err));
      } finally {
        exportSnapBtn.disabled = false;
      }
    };
    const diagCntEl = document.getElementById("v253IosDiagCount");
    const diagExportBtn = document.getElementById("v253IosExportDiagLog");
    const diagCopyBtn = document.getElementById("v253IosCopyDiagLog");
    if (diagCntEl) {
      const s0 = (window.HaoziDiagRing && typeof window.HaoziDiagRing.summary === "function") ? window.HaoziDiagRing.summary() : { total_events: 0, error_count: 0 };
      diagCntEl.textContent = `${s0.total_events || 0} 条（异常 ${s0.error_count || 0}）`;
    }
    if (diagExportBtn) {
      diagExportBtn.onclick = async () => {
        diagExportBtn.disabled = true;
        try {
          if (window.HaoziIosDiagExport && typeof window.HaoziIosDiagExport.exportFile === "function") {
            await window.HaoziIosDiagExport.exportFile();
          }
        } catch (err) {
          showToolToast("导出问题日志失败：" + ((err && err.message) || err));
        } finally {
          diagExportBtn.disabled = false;
        }
      };
    }
    if (diagCopyBtn) {
      diagCopyBtn.onclick = async () => {
        diagCopyBtn.disabled = true;
        try {
          if (window.HaoziIosDiagExport && typeof window.HaoziIosDiagExport.copySummary === "function") {
            await window.HaoziIosDiagExport.copySummary();
          }
        } catch (err) {
          showToolToast("复制问题摘要失败：" + ((err && err.message) || err));
        } finally {
          diagCopyBtn.disabled = false;
        }
      };
    }
    document.getElementById("v1010ImportSnap").onclick = () => document.getElementById("v1010SnapFile").click();
    document.getElementById("v1010SnapFile").onchange = async (ev) => {
      const f = ev.target.files && ev.target.files[0];
      if (!f || !window.__v980CloudSync) return;
      try {
        const rawText = await f.text();
        const remote = JSON.parse(rawText);
        const live = typeof window.__v1020GetLiveState === "function"
          ? window.__v1020GetLiveState()
          : { watchlist: [], holdings: [], journal: [], settings: {}, managedPrefs: {} };
        const merged = window.__v980CloudSync.mergeSnapshotLWW(live, remote, rawText);
        if (typeof window.__v1020ApplyMergedState === "function") {
          await window.__v1020ApplyMergedState(merged);
        }
        showToolToast(`备份文件校验通过并已合并（自选 ${merged.watchlist.length} 只）`);
      } catch (err) {
        showToolToast("合并失败：" + (err && err.message ? err.message : err));
      } finally {
        try { ev.target.value = ""; } catch (_) {}
      }
    };

    const gWrap = document.getElementById("v1010GrpPills");
    const grps = (window.__v980WatchGroups && window.__v980WatchGroups.defaultGroups) || ["全部"];
    if (gWrap) {
    gWrap.innerHTML = grps.map((g) => `<button type="button" class="ios-btn sm ${g === activeGrp ? "primary" : ""}" data-v1010-grp="${safeEsc(g)}">${safeEsc(g)}</button>`).join("");
    gWrap.querySelectorAll("[data-v1010-grp]").forEach((b) => {
      b.onclick = () => {
        const chosen = b.dataset.v1010Grp || "全部";
        try { localStorage.setItem(GRP_KEY, chosen); } catch (_) {}
        gWrap.querySelectorAll("[data-v1010-grp]").forEach((x) => x.classList.toggle("primary", x === b));
        if (window.__v1020SyncManagedPrefs) window.__v1020SyncManagedPrefs();
        if (window.HaoziNative && window.HaoziNative.haptic) window.HaoziNative.haptic("selection");
        if (typeof window.__v1020RerenderWatchlist === "function") window.__v1020RerenderWatchlist();
      };
    });
    }

    document.getElementById("v1010PinIsland").onclick = () => {
      if (window.HaoziLiveIsland && typeof window.HaoziLiveIsland.openControlSheet === "function") {
        window.HaoziLiveIsland.openControlSheet();
      } else {
        showToolToast("灵动岛模块尚未就绪，请稍后重试");
      }
    };
    const _bgTogBtn = document.getElementById("v1010BgToggle");
    if (_bgTogBtn) _bgTogBtn.onclick = async () => {
      try {
        const curOff = (typeof localStorage !== "undefined" && localStorage.getItem("haozi_v312_bg_monitor") === "0");
        const nextOn = curOff;
        if (window.HaoziNative && typeof window.HaoziNative.scheduleBgRefresh === "function") {
          const r = await window.HaoziNative.scheduleBgRefresh(nextOn);
          if (r && r.ok === false) {
            showToolToast("设置失败：" + (r.error || "请检查系统后台刷新权限"));
            return;
          }
        }
        try { localStorage.setItem("haozi_v312_bg_monitor", nextOn ? "1" : "0"); } catch (_) {}
        _bgTogBtn.classList.toggle("primary", nextOn);
        _bgTogBtn.textContent = `🛡️ 后台止损巡检：${nextOn ? "开" : "关"}`;
        if (window.HaoziNative && window.HaoziNative.haptic) window.HaoziNative.haptic("selection");
        showToolToast(nextOn ? "已开启后台止损巡检" : "已关闭后台止损巡检");
      } catch (err) {
        showToolToast("操作失败：" + ((err && err.message) || err));
      }
    };
    const _bgNowBtn = document.getElementById("v1010BgNow");
    if (_bgNowBtn) _bgNowBtn.onclick = async () => {
      try {
        if (window.HaoziNative && typeof window.HaoziNative.scheduleBgRefresh === "function") {
          const r = await window.HaoziNative.scheduleBgRefresh(true);
          showToolToast(r && r.ok === false ? ("预约失败：" + (r.error || "请检查后台刷新权限")) : "已预约后台 15 分钟盘中止损巡检");
        }
      } catch (err) {
        showToolToast("预约后台巡检失败：" + ((err && err.message) || err));
      }
    };
    const _bgStopBtn = document.getElementById("v1010BgStop");
    if (_bgStopBtn) {
      _bgStopBtn.onclick = async () => {
        try {
          if (window.HaoziNative && typeof window.HaoziNative.scheduleBgRefresh === "function") {
            await window.HaoziNative.scheduleBgRefresh(false);
            showToolToast("已关闭后台止损巡检并取消待执行任务");
          }
        } catch (err) {
          showToolToast("关闭后台巡检失败：" + ((err && err.message) || err));
        }
      };
    }

    /* NI6: Offline K-line Cache Stats & Clear */
    const cacheCountEl = document.getElementById("v1020OfflineCacheCount");
    const refreshCacheCount = async () => {
      if (!cacheCountEl) return;
      if (window.__v970OfflineCache && typeof window.__v970OfflineCache.stats === "function") {
        const st = await window.__v970OfflineCache.stats().catch(() => ({ count: 0 }));
        cacheCountEl.textContent = `${st.count || 0} 只`;
      } else {
        cacheCountEl.textContent = "0 只";
      }
    };
    refreshCacheCount();
    const clearCacheBtn = document.getElementById("v1020ClearOfflineCache");
    if (clearCacheBtn) clearCacheBtn.onclick = async () => {
      try {
        if (window.__v970OfflineCache && typeof window.__v970OfflineCache.clear === "function") {
          await window.__v970OfflineCache.clear();
        }
        if (window.HaoziNative && window.HaoziNative.haptic) window.HaoziNative.haptic("light");
        await refreshCacheCount();
        showToolToast("已清理本地保存的走势数据");
      } catch (err) {
        showToolToast("清理记录失败：" + ((err && err.message) || err));
      }
    };

    /* NI8: OLED Pure Black & Large Font Switches */
    const oledBtn = document.getElementById("v1020ToggleOled");
    oledBtn.onclick = () => {
      const on = window.__v1020ToggleOledBlack();
      oledBtn.classList.toggle("primary", on);
      oledBtn.textContent = `🖤 OLED 纯黑省电${on ? "：开" : "：关"}`;
    };
    const fontBtn = document.getElementById("v1020ToggleLargeFont");
    if (fontBtn) fontBtn.onclick = () => {
      const on = window.__v1020ToggleLargeFont();
      fontBtn.classList.toggle("primary", on);
      fontBtn.textContent = `Aa 大字号模式${on ? "：开" : "：关"}`;
    };
  };

  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    let _tbRaf = 0;
    const obs = new MutationObserver(() => {
      if (_tbRaf) return;
      _tbRaf = requestAnimationFrame(() => {
        _tbRaf = 0;
        injectTopbarControls();
        bindPullToRefresh();
      });
    });
    const bootV1020 = () => {
      window.__v1020LoadManagedPrefs().catch(() => {});
      injectTopbarControls();
      bindPullToRefresh();
      const root = document.getElementById("iosTopbar");
      if (root) obs.observe(root, { childList: true });
    };
    if (document.readyState !== "loading") {
      bootV1020();
    } else {
      window.addEventListener("DOMContentLoaded", bootV1020);
    }
  }
})();

/* === iOS v13.2.0 AbortError Silence Guard === */
(function haoziIosV114AbortGuard() {
  try {
    window.addEventListener("unhandledrejection", (ev) => {
      const r = ev && ev.reason;
      if (r && (r.name === "AbortError" || String(r.message || "").includes("aborted"))) {
        ev.preventDefault();
      }
    });
  } catch (_) {}
})();


/* === v18.5.0 iOS K-Line Range Profit Calculator (Touch-Drag + Bottom Sheet + 4-Strategy Compare) === */
(function initHaoziIosRangeStats() {
  let rangeMode = false;
  let dragging = false;
  let touchListenersBound = false;
  let startX = 0;
  let startIdx = -1;
  let endIdx = -1;
  let activeBand = null;
  let lastData = null;

  function fmtNum(v, d = 2) { const n = Number(v); return Number.isFinite(n) ? n.toFixed(d) : "--"; }
  function fmtPct(v) { if (v === null || v === undefined || v === "" || typeof v === "boolean") return "--"; const n = Number(v); if (!Number.isFinite(n)) return "--"; if (Math.abs(n) < 0.005) return "0.00%"; return `${n > 0 ? "+" : ""}${n.toFixed(2)}%`; }
  function toneCls(v) { const n = Number(v); return (!Number.isFinite(n) || Math.abs(n) < 1e-6) ? "" : (n > 0 ? "c-up" : "c-down"); }
  function fmtVol(lots) {
    const n = Number(lots);
    if (!Number.isFinite(n) || n <= 0) return "--";
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿手`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万手`;
    return `${Math.round(n)}手`;
  }
  function fmtAmt(amt) {
    const n = Number(amt);
    if (!Number.isFinite(n) || n <= 0) return "--";
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
    return `${Math.round(n)}`;
  }
  function getCtx() { return window.__haoziIosRangeCtx || null; }
  function getInstAndDates() {
    const ctx = getCtx();
    const st = ctx && ctx.getState ? ctx.getState() : null;
    const inst = st && st.chartInst;
    const opt = inst && inst.getOption ? inst.getOption() : null;
    const dates = (opt && opt.xAxis && opt.xAxis[0] && Array.isArray(opt.xAxis[0].data)) ? opt.xAxis[0].data : [];
    return { ctx, st, inst, dates };
  }
  function pxToIdx(inst, dates, x, y, chartWidth) {
    if (!dates || !dates.length) return -1;
    if (inst && typeof inst.convertFromPixel === "function") {
      const yTry = Number.isFinite(y) && y > 10 ? y : 60;
      const attempts = [
        () => inst.convertFromPixel({ seriesIndex: 0 }, [x, yTry]),
        () => inst.convertFromPixel({ gridIndex: 0 }, [x, yTry]),
        () => inst.convertFromPixel({ xAxisIndex: 0 }, x),
      ];
      for (const fn of attempts) {
        try {
          const c = fn();
          const raw = Array.isArray(c) ? c[0] : c;
          if (Number.isFinite(raw)) return Math.max(0, Math.min(dates.length - 1, Math.round(raw)));
        } catch (_) {}
      }
    }
    const w = Math.max(1, Number(chartWidth) || 1);
    let sP = 0, eP = 100;
    try {
      const opt = inst && inst.getOption ? inst.getOption() : null;
      const dz = opt && Array.isArray(opt.dataZoom) && opt.dataZoom[0];
      if (dz && Number.isFinite(dz.start) && Number.isFinite(dz.end)) { sP = dz.start; eP = dz.end; }
    } catch (_) {}
    const i0 = Math.floor((sP / 100) * (dates.length - 1));
    const i1 = Math.ceil((eP / 100) * (dates.length - 1));
    const padL = 8, padR = Math.min(104, w * 0.22);
    const ratio = Math.max(0, Math.min(1, (x - padL) / Math.max(1, w - padL - padR)));
    return Math.max(0, Math.min(dates.length - 1, Math.round(i0 + ratio * Math.max(1, i1 - i0))));
  }
  function clearBand() { if (activeBand) { activeBand.remove(); activeBand = null; } }
  function setPan(inst, enabled) {
    if (!inst || !inst.getOption) return;
    try {
      const opt = inst.getOption();
      if (opt && Array.isArray(opt.dataZoom)) {
        inst.setOption({ dataZoom: opt.dataZoom.map((z) => z.type === "inside" ? { ...z, disabled: !enabled } : z) });
      }
    } catch (_) {}
  }
  function renderSheet(data) {
    const ctx = getCtx();
    if (!ctx) return;
    const st = ctx.getState();
    const esc = ctx.escHtml || window.hzEscHtml || ((s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));
    if (!data || !data.ok) {
      ctx.openSheet("📐 区域盈利测算", `<p style="color:var(--text-muted);font-size:13px">${esc((data && data.error) || "暂无测算数据")}</p>`);
      return;
    }
    lastData = data;
    const m = data.market || {};
    const p = data.primary || {};
    const bh = data.buy_hold || {};
    const strats = Array.isArray(data.strategies) ? data.strategies : [];
    const meta = (st && st.analysis && st.analysis.meta) || {};
    const _refPxRs = Number(m.high || m.avg_price || m.low || 0);
    const dec = (_refPxRs > 0 && _refPxRs < 0.01) ? 6 : ((_refPxRs > 0 && _refPxRs < 1) ? 4 : (ctx.is3DecAsset && ctx.is3DecAsset(data.secid, meta.asset_type) ? 3 : 2));
    const rowsHtml = strats.concat([bh]).map((s) => {
      const isPri = s.mode === data.primary_mode;
      const wr = s.win_rate_pct != null ? `${Number(s.win_rate_pct).toFixed(1)}%` : "--";
      return `<tr class="${isPri ? "is-pri" : ""}">
        <td>${esc(s.mode_label || s.mode)}${isPri ? " ★" : ""}</td>
        <td class="${toneCls(s.total_return_pct)}">${fmtPct(s.total_return_pct)}</td>
        <td class="${toneCls(s.excess_return_pct)}">${fmtPct(s.excess_return_pct)}</td>
        <td>${s.trade_count ?? 0}</td>
        <td>${wr}</td>
        <td class="c-down">${fmtPct(s.max_drawdown_pct)}</td>
      </tr>`;
    }).join("");

    const html = `
      <div class="ios-rs-datebar">
        <span class="ios-rs-dgrp">起 <b>${esc(String(m.start_date || "").replace(/-/g, "/"))}</b>
          <button type="button" class="ios-rs-step" data-ios-rs="prev_start" ${m.prev_start_date ? "" : "disabled"}>◀</button>
          <button type="button" class="ios-rs-step" data-ios-rs="next_start" ${m.next_start_date ? "" : "disabled"}>▶</button>
        </span>
        <span class="ios-rs-dgrp">止 <b>${esc(String(m.end_date || "").replace(/-/g, "/"))}</b>
          <button type="button" class="ios-rs-step" data-ios-rs="prev_end" ${m.prev_end_date ? "" : "disabled"}>◀</button>
          <button type="button" class="ios-rs-step" data-ios-rs="next_end" ${m.next_end_date ? "" : "disabled"}>▶</button>
        </span>
        <span>共 <b>${m.bar_count || 0}</b> 根</span>
      </div>
      <div class="ios-rs-hero">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px">
          <div style="font-size:13px;font-weight:700">${esc(p.mode_label || p.mode)} · 共 ${p.trade_count || 0} 笔（复利）</div>
          <div class="${toneCls(p.total_return_pct)}" style="font-size:21px;font-weight:800">${fmtPct(p.total_return_pct)}</div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:6px 12px;margin-top:6px;font-size:12px;color:var(--text-secondary)">
          <span>胜率 <b>${p.win_rate_pct != null ? `${Number(p.win_rate_pct).toFixed(1)}%` : "--"}</b></span>
          <span>盈亏比 <b>${p.profit_factor != null ? Number(p.profit_factor).toFixed(2) : "--"}</b></span>
          <span>回撤 <b class="c-down">${fmtPct(p.max_drawdown_pct)}</b></span>
          <span>超额 <b class="${toneCls(p.excess_return_pct)}">${fmtPct(p.excess_return_pct)}</b></span>
        </div>
      </div>
      <div class="ios-rs-zones">
        <div class="ios-rs-cell"><div class="ios-rs-k">持仓期(红区)涨跌</div><div class="ios-rs-v ${toneCls(p.holding_cum_pct)}">${fmtPct(p.holding_cum_pct)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">空仓避险期标的涨跌</div><div class="ios-rs-v ${toneCls(p.cash_avoided_pct)}">${fmtPct(p.cash_avoided_pct)}</div></div>
      </div>
      <div class="ios-rs-grid">
        <div class="ios-rs-cell"><div class="ios-rs-k">最低价</div><div class="ios-rs-v c-down">${fmtNum(m.low, dec)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">最高价</div><div class="ios-rs-v c-up">${fmtNum(m.high, dec)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">均价</div><div class="ios-rs-v">${fmtNum(m.avg_price, dec)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">${window.HaoziFmt ? window.HaoziFmt.volumeLabel(m.volume_unit, data.secid) : "总手"}</div><div class="ios-rs-v">${window.HaoziFmt ? window.HaoziFmt.formatVolume(m.total_volume != null ? m.total_volume : m.total_volume_lots, { unit: m.volume_unit, secid: data.secid }) : fmtVol(m.total_volume_lots)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">金额</div><div class="ios-rs-v">${fmtAmt(m.total_amount)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">振幅</div><div class="ios-rs-v">${fmtNum(m.amplitude_pct, 2)}%</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">区间涨跌</div><div class="ios-rs-v ${toneCls(m.change_pct)}">${fmtPct(m.change_pct)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">区间回撤</div><div class="ios-rs-v c-down">${fmtPct(m.benchmark_max_drawdown_pct)}</div></div>
        <div class="ios-rs-cell"><div class="ios-rs-k">${esc(m.market_index_label || "大盘")}</div><div class="ios-rs-v ${toneCls(m.market_index_change_pct)}">${m.market_index_change_pct != null ? fmtPct(m.market_index_change_pct) : "--"}</div></div>
      </div>
      <details class="ios-rs-compare">
        <summary><span>展开对比其他策略与一直持仓（${strats.length + 1} 项）</span><span>▾</span></summary>
        <div class="ios-rs-tbl-wrap"><table class="ios-rs-tbl">
          <thead><tr><th>策略</th><th>复利</th><th>超额</th><th>笔数</th><th>胜率</th><th>回撤</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table></div>
      </details>
    `;
    ctx.openSheet(`📐 区域测算 · ${data.name || meta.name || data.secid}`, html);
    const sb = document.getElementById("sheetBody");
    if (sb) {
      sb.querySelectorAll("[data-ios-rs]").forEach((btn) => {
        btn.onclick = () => {
          if (!lastData || !lastData.market) return;
          if (ctx.Native && ctx.Native.haptic) ctx.Native.haptic("selection");
          const step = btn.getAttribute("data-ios-rs");
          let ns = lastData.market.start_date, ne = lastData.market.end_date;
          if (step === "prev_start" && lastData.market.prev_start_date) ns = lastData.market.prev_start_date;
          if (step === "next_start" && lastData.market.next_start_date) ns = lastData.market.next_start_date;
          if (step === "prev_end" && lastData.market.prev_end_date) ne = lastData.market.prev_end_date;
          if (step === "next_end" && lastData.market.next_end_date) ne = lastData.market.next_end_date;
          runIosRangeQuery(ns, ne);
        };
      });
    }
  }
  async function runIosRangeQuery(startDate, endDate) {
    const ctx = getCtx();
    if (!ctx) return;
    const st = ctx.getState();
    if (!st || !st.secid) return;
    const mySeq = (runIosRangeQuery._seq = (runIosRangeQuery._seq || 0) + 1);
    const reqSecid = String(st.secid || "");
    const meta = (st.analysis && st.analysis.meta) || {};
    const effMode = (st.analysis && (st.analysis.effective_mode || st.analysis.mode)) || st.mode || "s1_vol_tgt";
    try {
      ctx.openSheet("📐 正在测算区间盈利...", '<p style="font-size:13px;color:var(--text-muted)">正在基于真实回测引擎计算所选区间全部 4 套策略与一直持仓数据...</p>');
      const res = await ctx.api("/api/range_stats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secid: st.secid,
          name: meta.name || "",
          asset_type: meta.asset_type || "stock",
          mode: effMode,
          params: (st.settings && st.settings.params) || {},
          start_date: startDate,
          end_date: endDate,
        }),
      });
      const curAfter = getCtx()?.getState?.()?.secid || "";
      if (mySeq !== runIosRangeQuery._seq || String(curAfter) !== reqSecid) return;
      renderSheet(res);
    } catch (err) {
      const curErr = getCtx()?.getState?.()?.secid || "";
      if (mySeq !== runIosRangeQuery._seq || String(curErr) !== reqSecid) return;
      renderSheet({ ok: false, error: `区间测算失败: ${err && err.message ? err.message : err}` });
    }
  }

  document.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("#btnChartRangeStat") : null;
    if (!btn) return;
    const { ctx, st, inst, dates } = getInstAndDates();
    if (!ctx || !st || st.chartMode !== "kline") {
      if (ctx) ctx.openSheet("📐 区域盈利测算", '<p style="font-size:13px;color:var(--text-muted)">请先切换到「日K + 量」视图，再进行区间盈利测算。</p>');
      return;
    }
    if (ctx.Native && ctx.Native.haptic) ctx.Native.haptic("selection");
    if (rangeMode && !dragging && inst && dates.length >= 2) {
      const opt = inst.getOption();
      const dz = opt && Array.isArray(opt.dataZoom) && opt.dataZoom[0];
      const sP = dz && Number.isFinite(dz.start) ? dz.start : 0;
      const eP = dz && Number.isFinite(dz.end) ? dz.end : 100;
      const i0 = Math.max(0, Math.floor((sP / 100) * (dates.length - 1)));
      const i1 = Math.min(dates.length - 1, Math.ceil((eP / 100) * (dates.length - 1)));
      rangeMode = false;
      window.__haoziRangeModeActive = false;
      unbindRangeTouchListeners();
      btn.classList.remove("active");
      setPan(inst, true);
      clearBand();
      runIosRangeQuery(dates[i0], dates[i1]);
      return;
    }
    rangeMode = !rangeMode;
    window.__haoziRangeModeActive = rangeMode;
    if (rangeMode) bindRangeTouchListeners();
    else unbindRangeTouchListeners();
    btn.classList.toggle("active", rangeMode);
    setPan(inst, !rangeMode);
    const ro = document.getElementById("chartReadout");
    if (ro) {
      ro.innerHTML = rangeMode
        ? '<span class="cr-item" style="color:var(--accent);font-weight:600">👆 手指在日K图左右滑动拉选区间 · 再点「测算」可测可视区间</span>'
        : '<span class="cr-item">长按图表锁定查价 · 双指缩放</span>';
    }
    if (!rangeMode) clearBand();
  });

  window.__haoziResetRangeMode = () => {
    dragging = false;
    rangeMode = false;
    window.__haoziRangeModeActive = false;
    unbindRangeTouchListeners();
    const btn = document.getElementById("btnChartRangeStat");
    if (btn) btn.classList.remove("active");
    const { inst } = getInstAndDates();
    setPan(inst, true);
    clearBand();
  };

  function onRangeTouchStart(e) {
    if (!rangeMode || !e.touches || e.touches.length !== 1) return;
    const box = document.getElementById("mainChartBox");
    if (!box || !box.contains(e.target)) return;
    const { ctx, st, inst, dates } = getInstAndDates();
    if (!st || st.chartMode !== "kline") {
      if (typeof window.__haoziResetRangeMode === "function") window.__haoziResetRangeMode();
      return;
    }
    if (!inst || dates.length < 2) return;
    const rect = box.getBoundingClientRect();
    const x = e.touches[0].clientX - rect.left;
    const y = e.touches[0].clientY - rect.top;
    const idx = pxToIdx(inst, dates, x, y, rect.width);
    if (idx < 0) return;
    dragging = true;
    startX = x;
    startIdx = idx;
    endIdx = idx;
    if (ctx && ctx.Native && ctx.Native.haptic) ctx.Native.haptic("selection");
    const stage = box.closest(".ios-chart-stage") || box.parentElement;
    clearBand();
    const div = document.createElement("div");
    div.className = "ios-range-band";
    div.style.left = `${x}px`;
    div.style.width = "2px";
    const _sp = document.createElement("span"); _sp.className = "ios-range-pill"; _sp.textContent = String(dates[idx] || ""); div.textContent = ""; div.appendChild(_sp);
    stage.appendChild(div);
    activeBand = div;
    e.preventDefault();
    e.stopPropagation();
  }

  function onRangeTouchMove(e) {
    if (!dragging || !e.touches || e.touches.length !== 1) return;
    const box = document.getElementById("mainChartBox");
    if (!box) return;
    const { inst, dates } = getInstAndDates();
    if (!dates.length) return;
    const rect = box.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.touches[0].clientX - rect.left));
    const y = e.touches[0].clientY - rect.top;
    const idx = pxToIdx(inst, dates, x, y, rect.width);
    if (idx >= 0) endIdx = idx;
    if (activeBand) {
      activeBand.style.left = `${Math.min(startX, x)}px`;
      activeBand.style.width = `${Math.max(2, Math.abs(x - startX))}px`;
      const i0 = Math.min(startIdx, endIdx), i1 = Math.max(startIdx, endIdx);
      const pill = activeBand.querySelector(".ios-range-pill");
      if (pill && dates[i0] && dates[i1]) pill.textContent = `${dates[i0]} → ${dates[i1]} · ${i1 - i0 + 1}根`;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  const finishDrag = (isCancel) => {
    if (!dragging) return;
    dragging = false;
    const { ctx, inst, dates } = getInstAndDates();
    rangeMode = false;
    window.__haoziRangeModeActive = false;
    unbindRangeTouchListeners();
    const btn = document.getElementById("btnChartRangeStat");
    if (btn) btn.classList.remove("active");
    setPan(inst, true);
    const i0 = Math.min(startIdx, endIdx), i1 = Math.max(startIdx, endIdx);
    clearBand();
    if (!isCancel && i0 >= 0 && i1 > i0 && dates[i0] && dates[i1]) {
      if (ctx && ctx.Native && ctx.Native.haptic) ctx.Native.haptic("selection");
      runIosRangeQuery(dates[i0], dates[i1]);
    }
  };
  const onRangeTouchEnd = () => finishDrag(false);
  const onRangeTouchCancel = () => finishDrag(true);

  function bindRangeTouchListeners() {
    if (touchListenersBound) return;
    touchListenersBound = true;
    document.addEventListener("touchstart", onRangeTouchStart, { capture: true, passive: false });
    document.addEventListener("touchmove", onRangeTouchMove, { capture: true, passive: false });
    document.addEventListener("touchend", onRangeTouchEnd, { capture: true });
    document.addEventListener("touchcancel", onRangeTouchCancel, { capture: true });
  }

  function unbindRangeTouchListeners() {
    if (!touchListenersBound) return;
    touchListenersBound = false;
    document.removeEventListener("touchstart", onRangeTouchStart, { capture: true });
    document.removeEventListener("touchmove", onRangeTouchMove, { capture: true });
    document.removeEventListener("touchend", onRangeTouchEnd, { capture: true });
    document.removeEventListener("touchcancel", onRangeTouchCancel, { capture: true });
  }
})();

// v18.5.0: 5-Source Connectivity Probe Panel inside iOS Settings Sheet
(() => {
  async function loadIosSourceStatus(probe) {
    const box = document.getElementById("iosSourceStatusBox");
    if (!box) return;
    if (probe) box.textContent = "正在并行测活 5 大行情源…";
    try {
      const resp = await fetch(`/api/sources${probe ? "?probe=1" : ""}`);
      const j = await resp.json();
      const list = (j && Array.isArray(j.sources)) ? j.sources : [];
      if (!list.length) { box.textContent = "暂无状态数据"; return; }
      const escHtml = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
      let hubHtml = "";
      try {
        const hResp = await fetch("/api/quotes/hub_health");
        const hj = await hResp.json();
        const hub = hj && hj.hub;
        if (hub) {
          const hCnt = Array.isArray(hub.recentHeals) ? hub.recentHeals.length : 0;
          const lastH = hCnt ? hub.recentHeals[hCnt - 1] : null;
          hubHtml = `<div style="width:100%;margin-top:6px;padding:6px 8px;border-radius:8px;background:rgba(148,163,184,0.10);font-size:12px;line-height:1.45">智愈中枢 v${escHtml(hub.manifestVersion || "23.9.0")} · 网络代次 #${escHtml(hub.networkGen || 1)}（${escHtml(hub.interfaceType || "auto")}）· 自愈 ${hCnt} 次${lastH ? ` · 最近：${escHtml(lastH.action)}` : ""}</div>`;
        }
      } catch (_) {}
      box.innerHTML = list.map((it) => {
        const dot = it.healthy === true ? "var(--ok, var(--hz-accent, var(--accent, #6CA6DF)))" : (it.healthy === false ? "#ef4444" : "#94a3b8");
        const lat = it.latency_ms != null ? ` ${Math.round(it.latency_ms)}ms` : "";
        const st = it.healthy === true ? "正常" : (it.healthy === false ? "异常" : "待测");
        const lbl = escHtml(String(it.label || "").split(" ")[0]);
        return `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;background:rgba(148,163,184,0.12)"><i style="width:6px;height:6px;border-radius:50%;background:${dot};display:inline-block"></i>${lbl}·${st}${lat}</span>`;
      }).join("") + hubHtml;
    } catch (_) {
      box.textContent = "状态读取失败";
    }
  }
  document.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest("#btnProbeSources") : null;
    if (btn) loadIosSourceStatus(true);
    const setBtn = e.target && e.target.closest ? e.target.closest("#btnSettings, [data-open-settings]") : null;
    if (setBtn) setTimeout(() => loadIosSourceStatus(false), 180);
  });
})();


/* v18.5.0: iOS Settings LAN Auto-Scan & Pull-Snapshot Sync Enhancer */
(function () {
  function enhanceLanSettings() {
    if (document.getElementById("hzLanSyncSheetRoot")) return;
    const inp = document.getElementById("setPcUrl");
    if (!inp || (typeof inp.closest === "function" && inp.closest("#hzLanSyncSheetRoot")) || document.getElementById("hzLanToolsBar")) return;
    const bar = document.createElement("div");
    bar.id = "hzLanToolsBar";
    bar.style.cssText = "display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center";
    bar.innerHTML =
      '<button type="button" class="ios-btn" id="hzLanScanBtn" style="flex:1;min-width:92px;padding:7px 10px;font-size:12px">一键秒扫电脑</button>' +
      '<button type="button" class="ios-btn primary" id="hzLanPullBtn" style="flex:1;min-width:128px;padding:7px 10px;font-size:12px">勾选式双向同步自选</button>' +
      '<div id="hzLanToolsMsg" style="width:100%;font-size:12px;color:var(--text-secondary);line-height:1.4"></div>';
    inp.parentNode && inp.parentNode.appendChild(bar);
    const msgEl = document.getElementById("hzLanToolsMsg");
    const scanBtn = document.getElementById("hzLanScanBtn");
    const pullBtn = document.getElementById("hzLanPullBtn");
    if (scanBtn) {
      scanBtn.onclick = async () => {
        if (msgEl) msgEl.textContent = "正在通过局域网 Bonjour 发现电脑端（最长 4 秒）…";
        try {
          const N = window.HaoziNative;
          if (!N || typeof N.discoverLanPeers !== "function") {
            if (msgEl) msgEl.textContent = "当前环境不支持自动扫描，请手动输入电脑端显示的 http://192.168.x.x:8765";
            return;
          }
          const r = await N.discoverLanPeers(4000);
          const peers = (r && Array.isArray(r.peers)) ? r.peers : [];
          if (peers.length && peers[0].url) {
            inp.value = peers[0].url;
            inp.dispatchEvent(new Event("input", { bubbles: true }));
            if (msgEl) msgEl.textContent = `已发现电脑端：${peers[0].url}（点击右侧「拉取电脑配置与自选」立即同步）`;
          } else {
            if (msgEl) msgEl.textContent = "未自动发现电脑端，请确认电脑版已打开且与手机在同一 Wi-Fi，再手动填写电脑 IP:端口";
          }
        } catch (e) {
          if (msgEl) msgEl.textContent = `扫描失败：${(e && e.message) || e}`;
        }
      };
    }
    if (pullBtn) {
      pullBtn.onclick = () => {
        const u = String(inp.value || "").trim();
        if (typeof window.__haoziOpenLanSyncSheet === "function") {
          window.__haoziOpenLanSyncSheet(u);
        } else if (msgEl) {
          msgEl.textContent = "同步面板初始化中，请稍后重试";
        }
      };
    }
  }
  if (typeof MutationObserver !== "undefined") {
    let _lanRaf = 0;
    const mo = new MutationObserver(() => {
      if (_lanRaf || document.getElementById("hzLanToolsBar")) return;
      _lanRaf = requestAnimationFrame(() => { _lanRaf = 0; enhanceLanSettings(); });
    });
    const start = () => {
      const sp = document.getElementById("sheetPanel") || document.getElementById("sheetBody");
      if (sp) mo.observe(sp, { childList: true });
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
    else start();
  }
})();

// ============================================================================
// v18.5.0 Phase 2: Extracted iOS Helpers (from ios_app.js to keep < 8,350 lines)
// ============================================================================
(function initHaoziIosV14Helpers() {
  "use strict";
  function normalizeRadarPayload(raw, toAShareSecidFn) {
    const toAShareSecid = typeof toAShareSecidFn === 'function' ? toAShareSecidFn : ((c) => String(c || ''));
    if (!raw || typeof raw !== "object") return null;
    const rootObj = (raw.radar && typeof raw.radar === "object" && !Array.isArray(raw.radar))
      ? raw.radar
      : ((raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)) ? raw.data : raw);
    const st = (rootObj.market_m && typeof rootObj.market_m === "object")
      ? rootObj.market_m
      : ((rootObj.status && typeof rootObj.status === "object")
          ? rootObj.status
          : ((rootObj.market && typeof rootObj.market === "object") ? rootObj.market : rootObj));
    const meta = (rootObj.meta && typeof rootObj.meta === "object") ? rootObj.meta : {};

    const dateStr = String(
      meta.as_of_date || rootObj.date || rootObj.trade_date || rootObj.signal_date || st.date || st.trade_date || raw.date || ""
    ).trim();

    const maxSlotsRaw = Number(st.max_slots ?? st.top_k ?? rootObj.max_slots ?? rootObj.top_k ?? 8);
    const maxSlots = Number.isFinite(maxSlotsRaw) && maxSlotsRaw > 0 ? Math.round(maxSlotsRaw) : 8;
    const buySlotsRaw = Number(st.allowed_buy_slots ?? st.buy_slots ?? st.target_slots ?? st.slots ?? rootObj.allowed_buy_slots ?? rootObj.buy_slots ?? 0);
    const buySlots = Number.isFinite(buySlotsRaw) && buySlotsRaw >= 0 ? Math.round(buySlotsRaw) : 0;
    const idxScoreRaw = Number(st.index_score_6 ?? st.s6 ?? st.index_score ?? rootObj.index_score_6 ?? NaN);
    const idxScore = Number.isFinite(idxScoreRaw) ? Math.round(idxScoreRaw) : null;

    let breadthPct = null;
    const brRaw = st.breadth_ma50_pct ?? rootObj.breadth_ma50_pct ?? st.breadth_pct ?? st.breadth_ma50 ?? rootObj.breadth_ma50;
    if (brRaw != null && brRaw !== "" && Number.isFinite(Number(brRaw))) {
      const brNum = Number(brRaw);
      breadthPct = (st.breadth_ma50_pct == null && rootObj.breadth_ma50_pct == null && brNum > 0 && brNum <= 1)
        ? brNum * 100
        : brNum;
    }

    const consecZero = Number(st.consec_m_zero ?? st.weak_days ?? st.m_zero_days ?? rootObj.consec_m_zero ?? 0) || 0;
    const regimeCode = String(st.regime_code || rootObj.regime_code || "").trim().toUpperCase();
    const regimeText = String(st.regime || st.regime_label || rootObj.regime || "").trim();
    const forceLiq = Boolean(
      st.force_liquidate ?? rootObj.force_liquidate ?? st.liquidate ??
      (regimeCode === "MELTDOWN" || (buySlots === 0 && (consecZero >= 2 || (idxScore === 0 && breadthPct != null && breadthPct < 20) || /熔断|清仓/.test(regimeText))))
    );

    const regimeCodeLampMap = {
      ATTACK: "green",
      HALF: "amber",
      WARN_DAY1: "yellow",
      MELTDOWN: "red",
      DATA_INSUFFICIENT: "idle",
      DATA_EMPTY: "idle",
      IDLE: "idle",
    };
    const explicitLight = String(st.light || st.regime_light || st.m_light || rootObj.light || "").trim().toLowerCase();
    let lamp = "yellow";
    if (regimeCode && regimeCodeLampMap[regimeCode]) {
      lamp = regimeCodeLampMap[regimeCode];
    } else if (["green", "amber", "yellow", "red", "idle"].includes(explicitLight)) {
      lamp = explicitLight;
    } else if (buySlots >= maxSlots && maxSlots > 0) {
      lamp = "green";
    } else if (buySlots > 0) {
      lamp = "amber";
    } else if (forceLiq) {
      lamp = "red";
    } else if (regimeCode || explicitLight) {
      lamp = "yellow";
    } else {
      lamp = "idle";
    }
    const lampLabelMap = {
      green: "市场偏强",
      amber: "震荡半仓",
      yellow: "防误判确认",
      red: "弱市紧急避险",
      idle: "数据不足",
    };

    const isIntraday = Boolean(
      meta.is_market_closed === false ||
      rootObj.is_market_closed === false ||
      raw.is_intraday || rootObj.is_intraday || st.is_intraday ||
      raw.intraday_estimate || rootObj.intraday_estimate || st.intraday_estimate ||
      raw.unconfirmed || rootObj.unconfirmed ||
      String(rootObj.data_state || st.data_state || raw.data_state || "").toLowerCase() === "intraday"
    );
    const engineCached = Boolean(raw.from_cache || rootObj.from_cache || raw.cached || rootObj.cached || raw.is_offline || rootObj.is_offline);
    const payloadSizing = String(rootObj.sizing || raw.sizing || st.sizing || "equal").toLowerCase();
    const sourceMode = String(raw.source_mode || rootObj.source_mode || meta.source_mode || rootObj._source_mode || "").trim().toLowerCase();
    const errorHint = String(raw.error_hint || "").trim();

    const rawAlerts = []
      .concat(Array.isArray(rootObj.holding_alerts) ? rootObj.holding_alerts : (Array.isArray(raw.holding_alerts) ? raw.holding_alerts : []))
      .concat(Array.isArray(rootObj.pending_sells) ? rootObj.pending_sells : (Array.isArray(raw.pending_sells) ? raw.pending_sells : []));
    const alertMap = new Map();
    rawAlerts.forEach((al) => {
      if (!al) return;
      const isStr = typeof al === "string";
      if (!isStr && (al.alert === false || String(al.status || "").toLowerCase() === "safe" || String(al.status || "").toLowerCase() === "ok")) return;
      const codeRaw = isStr ? al : (al.code || al.symbol || (al.secid ? String(al.secid).split(".")[1] : "") || "");
      const secid = isStr ? toAShareSecid(codeRaw) : toAShareSecid(al.secid || codeRaw);
      const code = String(codeRaw || (secid.includes(".") ? secid.split(".")[1] : secid)).trim();
      if (!code && !secid) return;
      const key = secid || code;
      const reason = isStr
        ? "触发 2 日清仓 / 止损预警"
        : String(al.reason || al.alert_label || al.message || (al.type === "m_liquidate" ? "触发大盘防守清仓" : "跌破宽止损线")).trim();
      const prev = alertMap.get(key);
      if (prev) {
        if (reason && !prev.reason.includes(reason)) prev.reason += " · " + reason;
        return;
      }
      alertMap.set(key, {
        secid,
        code,
        name: isStr ? code : String(al.name || code).trim(),
        reason,
        price: isStr ? null : (Number.isFinite(Number(al.close ?? al.price)) ? Number(al.close ?? al.price) : null),
        stopPrice: isStr ? null : (Number.isFinite(Number(al.st_stop_28 ?? al.stop_price ?? al.st_line ?? al.supertrend_stop)) ? Number(al.st_stop_28 ?? al.stop_price ?? al.st_line ?? al.supertrend_stop) : null),
      });
    });

    const rawCands =
      (Array.isArray(rootObj.candidates) && rootObj.candidates) ||
      (Array.isArray(rootObj.items) && rootObj.items) ||
      (Array.isArray(rootObj.signals) && rootObj.signals) ||
      (Array.isArray(rootObj.top_picks) && rootObj.top_picks) ||
      (Array.isArray(raw.candidates) && raw.candidates) ||
      [];

    const baseWt = 100 / Math.max(1, maxSlots);
    const candidates = rawCands.map((c) => {
      const codeRaw = String(c.code ?? c["代码"] ?? (c.secid ? String(c.secid).split(".")[1] : "")).trim();
      const code = /^\d{1,6}$/.test(codeRaw) ? codeRaw.padStart(6, "0") : codeRaw;
      const secid = toAShareSecid(c.secid || code);
      const name = String(c.name ?? c["名称"] ?? code).trim();
      const close = Number(c.close ?? c.price ?? c["收盘价"] ?? NaN);
      const score = Number(c.score ?? c.total_score ?? c.composite_score ?? c["综合评分"] ?? NaN);
      const maxBuyRaw = Number(c.max_buy_price ?? c.next_max_buy_price ?? c.buy_limit_price ?? NaN);
      const maxBuyPrice = Number.isFinite(maxBuyRaw) && maxBuyRaw > 0
        ? maxBuyRaw
        : (Number.isFinite(close) && close > 0 ? close * 1.055 : NaN);
      const stopRaw = Number(c.st_stop_28 ?? c.stop_price ?? c.st_line ?? c.supertrend_stop ?? c["大波段止损价"] ?? NaN);
      const stopPrice = Number.isFinite(stopRaw) && stopRaw > 0 ? stopRaw : NaN;
      const stopPctRaw = Number(c.stop_space_pct ?? c.stop_dist_pct ?? c["止损空间%"] ?? NaN);
      const stopPct = Number.isFinite(stopPctRaw)
        ? stopPctRaw
        : (Number.isFinite(close) && close > 0 && Number.isFinite(stopPrice) ? ((stopPrice / close) - 1) * 100 : NaN);

      let atrRatio = Number(c.atr_pct ?? c.atr14_pct ?? NaN);
      if (Number.isFinite(atrRatio) && atrRatio > 1) atrRatio = atrRatio / 100;

      const eqWtRaw = c.weight_equal_pct ?? c.equal_weight_pct ?? (c.sizing_weights && c.sizing_weights.equal) ?? (payloadSizing === "equal" ? (c.weight_pct ?? c.suggested_weight_pct ?? c["建议单票仓位%"]) : null);
      const ivWtRaw = c.weight_inv_vol_pct ?? c.inv_vol_weight_pct ?? (c.sizing_weights && c.sizing_weights.inv_vol) ?? (payloadSizing === "inv_vol" ? (c.weight_pct ?? c.suggested_weight_pct ?? c["建议单票仓位%"]) : null);

      const weightEqualPct = (eqWtRaw != null && Number.isFinite(Number(eqWtRaw))) ? Number(eqWtRaw) : baseWt;
      let weightInvVolPct = (ivWtRaw != null && Number.isFinite(Number(ivWtRaw))) ? Number(ivWtRaw) : null;
      if (weightInvVolPct == null) {
        if (Number.isFinite(atrRatio) && atrRatio > 0) {
          const scale = Math.max(0.55, Math.min(1.35, 0.032 / atrRatio));
          weightInvVolPct = baseWt * scale;
        } else {
          weightInvVolPct = weightEqualPct;
        }
      }

      const tagsArr = Array.isArray(c.tags) ? c.tags.map((t) => String(t)) : [];
      const isEarnGap = Boolean(
        c.active_earn_gap || c.real_earn_gap || c.is_earn_gap || c.earn_gap ||
        c["业绩超预期跳空"] === "是" || tagsArr.some((t) => /财报断层/.test(t))
      );
      const isVcp = Boolean(
        c.vcp_squeeze || c.is_vcp || c.vcp || tagsArr.some((t) => /vcp/i.test(t))
      );

      return {
        secid,
        code,
        name,
        close,
        score,
        maxBuyPrice,
        stopPrice,
        stopPct,
        weightEqualPct,
        weightInvVolPct,
        isEarnGap,
        isVcp,
      };
    });

    const topN = Math.min(maxSlots, candidates.length);
    if (topN > 0) {
      let invSum = 0;
      for (let i = 0; i < topN; i++) {
        const w = Number(candidates[i].weightInvVolPct);
        if (Number.isFinite(w) && w > 0) invSum += w;
      }
      if (invSum > 100.0001) {
        const scaleCap = 100 / invSum;
        for (let i = 0; i < candidates.length; i++) {
          const w = Number(candidates[i].weightInvVolPct);
          if (Number.isFinite(w) && w > 0) {
            candidates[i].weightInvVolPct = Math.round(w * scaleCap * 100) / 100;
          }
        }
      }
    }

    return {
      date: dateStr,
      lamp,
      lampLabel: lampLabelMap[lamp] || "防误判确认",
      regimeText,
      buySlots,
      maxSlots,
      indexScore6: idxScore,
      breadthPct,
      qualifiedTotal: Number.isFinite(Number(meta.qualified_total ?? st.qualified_total ?? rootObj.qualified_total))
        ? Number(meta.qualified_total ?? st.qualified_total ?? rootObj.qualified_total)
        : candidates.length,
      isIntraday,
      engineCached,
      sourceMode,
      errorHint,
      alerts: Array.from(alertMap.values()),
      candidates,
    };
  }

  const PRO_PARAM_GROUPS = [
    {
      title: "通用风控与交易规则",
      items: [
        { k: "initial_capital", l: "初始本金" },
        { k: "cost_bps", l: "单边交易费率（万分比，15=0.15%）" },
        { k: "max_gap_pct", l: "开盘高开拦截%" },
        { k: "cash_yield_annual", l: "空仓闲置资金货基年化%（默认0纯策略，可设1.5）" },
      ],
    },
    {
      title: "磐石稳趋（防守核心）",
      items: [
        { k: "d14a_atr_mult", l: "移动止损 ATR 倍数" },
        { k: "d14a_er_min", l: "趋势顺畅度门槛 (ER20)" },
      ],
    },
  ];

  function getPlaybookHtml() {
    return `
      <div class="well" style="margin-bottom:8px">
        <div class="gcard-title">1. U1 双核精选组合（${(window.HAOZI_VERSION && window.HAOZI_VERSION.short) || 'v31.0'} · 最多 4 只）</div>
        <div class="well-k" style="margin-top:4px">全市场动态初筛活跃 A 股（自动剔除 ST、僵尸股及当日追高股），经「双核驭波」与「磐石稳趋」双核共振及 0.70 相关性去重，精选最多 4 只高胜率标的并自动生成整手调仓指令。</div>
      </div>
      <div class="well" style="margin-bottom:8px">
        <div class="gcard-title">2. 双轨资金配置模式（一键切换 · 双端同步）</div>
        <div class="well-k" style="margin-top:4px"><b>全仓国债泊车（推荐默认）</b>：A股仓位上限 100%，闲置现金自动泊入十年国债ETF（511260，T+0 随时腾挪）；<b>75/25 稳健杠铃</b>：A股上限 75%，25% 长期配置十年国债（12.5%）+ 黄金ETF（12.5%），显著平滑大盘回撤。</div>
      </div>
      <div class="well" style="margin-bottom:8px">
        <div class="gcard-title">3. 双核驭波（主力引擎 · MA50 生命线）</div>
        <div class="well-k" style="margin-top:4px">股价站上 50 日均线且对应板块大盘走强入场（主板看沪深300 / 双创看创业板指）；按 20 日下行波动自适应控仓（45%~100%），上涨保留仓位、下跌主动收缩；大盘转弱或连破防守带 2 日清仓。</div>
      </div>
      <div class="well" style="margin-bottom:8px">
        <div class="gcard-title">4. 磐石稳趋（稳健副核 · 分批落袋 + -7% 硬止损）</div>
        <div class="well-k" style="margin-top:4px">站上 20 日均线顺势防追高，涨多分批落袋（主板 +12% 落半仓、双创 +25% 落 1/3），跌破 -7% 硬底止损；大盘连弱 3 日且浮盈 &lt; 15% 时提前防守离场，高浮盈强势股（≥ 15%）自动豁免。</div>
      </div>
      <div class="well" style="margin-bottom:8px">
        <div class="gcard-title">5. 14:50 尾盘确认防重绘门控</div>
        <div class="well-k" style="margin-top:4px">交易日 09:30–14:50 盘中信号仅作预演，不触发自动模拟调仓；14:50 后进入尾盘确认期，收盘后信号完全锁定，杜绝盘中假突破与日内来回打脸。</div>
      </div>
      <div class="well" style="margin-top:8px"><div class="well-k">风险提示：所有策略信号与历史回测仅作学习与模拟参考，不构成投资建议，股市有风险，入市需谨慎。</div></div>
    `;
  }

  window.HaoziIosHelpers = Object.freeze({
    normalizeRadarPayload,
    PRO_PARAM_GROUPS,
    getPlaybookHtml,
  });
})();

// v18.5.0 Phase 3: iOS Local L1/L2 Dual-Engine Rotation Helper (1:1 Parity with Windows)
(function initIosV1300RotationHelper() {
  function computeLocalL2RotationSummary(hs300Bars, csi1000Bars, universeItems, holdingsA, holdingsB, trancheId) {
    const Q = window.HaoziQuant;
    if (!Q || typeof Q.computeL1MarketRegime !== "function" || typeof Q.scoreL2CrossSection !== "function") {
      return null;
    }
    const l1 = Q.computeL1MarketRegime(hs300Bars || [], csi1000Bars || []);
    const scores = Q.scoreL2CrossSection(universeItems || []);
    return Q.generateL2RotationPlan(l1.latest, scores, holdingsA || [], holdingsB || [], trancheId || 0);
  }
  let _iosTranche = 0, _iosProfile = "growth20", _iosRotSeq = 0;
  async function refreshIosV13RotationCard() {
    const _v14Card = document.getElementById('iosV1300RotationCard');
    if (_v14Card && _v14Card.dataset && _v14Card.dataset.v14Owner === '1') return;
    const myRotSeq = ++_iosRotSeq;
    const badge = document.getElementById("iosV1300L1Badge");
    const body = document.getElementById("iosV1300RotBody");
    if (!badge || !body) return;
    badge.textContent = "计算中…";
    try {
      const _apiFn = window.__haoziApi;
      if (typeof _apiFn !== "function") throw new Error("本地服务正在启动，请稍后再试");
      const res = await _apiFn(`/api/rotation_plan?tranche=${_iosTranche}&profile=${_iosProfile}`);
      if (myRotSeq !== _iosRotSeq) return;
      const _v14Post = document.getElementById("iosV1300RotationCard");
      if (_v14Post && _v14Post.dataset && _v14Post.dataset.v14Owner === "1") return;
      if (!res || !res.ok || !res.plan) throw new Error((res && res.error) || "计算失败");
      const pl = res.plan;
      const l1 = pl.l1_regime || {};
      badge.textContent = `${l1.label || "震荡控仓"} · ${l1.target_slots ?? 3}槽 (${l1.target_pct ?? 60}%权益/${l1.cash_mmf_pct ?? 40}%货基)`;
      const buys = (pl.buy_orders || []).map((o) => `${o.name}(${o.engine}#${o.rank})`).join("、") || "无新开仓";
      const sells = (pl.sell_orders || []).map((o) => `${o.name}(${o.engine})`).join("、") || "无卖出";
      const degPrefix = (res.l1_degraded || res.degraded_warning) ? `⚠️ ${res.degraded_warning || "离线默认控仓估算"} | ` : "";
      body.textContent = `${degPrefix}${pl.tranche_label || ""} | 卖出：${sells} | 买入：${buys}`;
    } catch (_e) {
      const _v14Err = document.getElementById("iosV1300RotationCard");
      if (_v14Err && _v14Err.dataset && _v14Err.dataset.v14Owner === "1") return;
      badge.textContent = "风控状态待刷新";
      body.textContent = `轮动计划暂未就绪：${(_e && _e.message) ? _e.message : "请稍后重试"}`;
    }
  }
  document.addEventListener("click", (ev) => {
    const t = ev.target && ev.target.closest ? ev.target.closest("#iosV1310ProfileBtn, #iosV1300TrancheBtn, #iosV1300RefreshBtn") : null;
    if (!t) return;
    if (t.id === "iosV1310ProfileBtn") {
      _iosProfile = _iosProfile === "growth20" ? "broad" : "growth20";
      t.dataset.profile = _iosProfile;
      t.textContent = _iosProfile === "growth20" ? "双创20cm成长" : "全市场稳健";
    } else if (t.id === "iosV1300TrancheBtn") {
      _iosTranche = (_iosTranche + 1) % 2;
      t.dataset.tranche = String(_iosTranche);
      t.textContent = _iosTranche === 0 ? "奇数周 A 批" : "偶数周 B 批";
    }
    refreshIosV13RotationCard();
  });
  const _syncIosRotBtns = () => {
    const pBtn = document.getElementById("iosV1310ProfileBtn");
    const tBtn = document.getElementById("iosV1300TrancheBtn");
    if (pBtn) { pBtn.dataset.profile = _iosProfile; pBtn.textContent = _iosProfile === "growth20" ? "双创20cm成长" : "全市场稳健"; }
    if (tBtn) { tBtn.dataset.tranche = String(_iosTranche); tBtn.textContent = _iosTranche === 0 ? "奇数周 A 批" : "偶数周 B 批"; }
  };
  let _lastCardNode = null;
  if (typeof MutationObserver === "function" && !window.HaoziIosV15UI) {
    let _rotRaf = 0;
    const _rotObs = new MutationObserver(() => {
      if (window.HaoziIosV15UI) { try { _rotObs.disconnect(); } catch (_) {} return; }
      if (_rotRaf) return;
      _rotRaf = requestAnimationFrame(() => {
        _rotRaf = 0;
        if (window.HaoziIosV15UI) { try { _rotObs.disconnect(); } catch (_) {} return; }
        const card = document.getElementById("iosV1300RotationCard");
        if (card && card !== _lastCardNode) { _lastCardNode = card; _syncIosRotBtns(); if (!(typeof window !== "undefined" && window.HaoziIosV14UI)) refreshIosV13RotationCard(); }
      });
    });
    const _scEl = document.getElementById("iosScroll"); if (_scEl) _rotObs.observe(_scEl, { childList: true });
  }
  setTimeout(() => {
    const pBtn = document.getElementById("iosV1310ProfileBtn");
    const tBtn = document.getElementById("iosV1300TrancheBtn");
    if (pBtn) pBtn.textContent = _iosProfile === "growth20" ? "双创20cm成长" : "全市场稳健";
    if (tBtn) tBtn.textContent = _iosTranche === 0 ? "奇数周 A 批" : "偶数周 B 批";
    if (!(typeof window !== 'undefined' && window.HaoziIosV14UI)) refreshIosV13RotationCard();
  }, 1200);
  window.HaoziIosV13Rotation = Object.freeze({
    refreshIosV13RotationCard,
    computeLocalL2RotationSummary,
    disciplineNote: "严守纪律不主观提前离场；双核驭波采用MA50均线+20日下行波动控仓（45%~100%），磐石稳趋启用 -7% 硬底 + 大盘走弱保护，长风捕龙配备双指数确认+100%/30%翻倍利润锁。",
  });
})();


// ============================================================================
// v18.5.0 Phase 3 (R2 Hardened): iOS 375px Dual-Core Rotation Cockpit & 12-State Smart UI
// ============================================================================
(function initHaoziIosV14UI() {
  "use strict";
  const LS_CAP_KEY = "hz_v14_ios_rot_capital";
  const COPY_BTN_LABEL = "复制清单";
  let _engine = "stock_f1";
  let _kCompact = false;
  let _lastCopyText = "";
  let _seq = 0;
  let _copyTimer = null;

  function escH(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function renderSmartBannerHtml(smart, weather) {
    const wObj = (weather && typeof weather === "object") ? weather : null;
    const wScore = (wObj && wObj.score != null && Number.isFinite(Number(wObj.score))) ? Math.round(Number(wObj.score)) : null;
    const wIcon = (wObj && wObj.icon) ? String(wObj.icon) : "⛅";
    const wLbl = (wObj && wObj.label) ? String(wObj.label).trim() : "";
    const autoWeatherPill = wObj && (wScore !== null || wLbl)
      ? `${wIcon} 个股天气${wScore !== null ? ` ${wScore}分` : ""}${wLbl ? ` · ${wLbl}` : ""}`
      : "";
    if (!smart || typeof smart !== "object" || !smart.state_code) {
      if (!autoWeatherPill) return "";
      const wSummary = (wObj && (wObj.summary || wObj.label)) ? String(wObj.summary || wObj.label) : "个股强弱晴雨表";
      return `
      <div class="ios-v14-smart is-weather-only" data-urgency="normal" data-state-code="WEATHER_ONLY" data-weather-align="">
        <div class="ios-v14-smart-head">
          <span class="ios-v14-sem-dot" aria-hidden="true"></span>
          <span class="ios-v14-weather-pill">${escH(autoWeatherPill)}</span>
        </div>
        <strong class="ios-v14-hl">${escH(wSummary)}</strong>
      </div>`;
    }
    const urg = escH(smart.urgency || "normal");
    const sc = escH(smart.state_code || "WAIT_FLAT");
    const wa = escH(smart.weather_alignment || "");
    const pillTxt = smart.weather_pill || autoWeatherPill;
    const wp = pillTxt ? `<span class="ios-v14-weather-pill">${escH(pillTxt)}</span>` : "";
    return `
      <div class="ios-v14-smart" data-urgency="${urg}" data-state-code="${sc}" data-weather-align="${wa}">
        <div class="ios-v14-smart-head">
          <span class="ios-v14-sem-dot" aria-hidden="true"></span>
          <span class="ios-v14-badge">${escH(smart.badge_label || "空仓观望")}</span>
          ${wp}
        </div>
        <strong class="ios-v14-hl">${escH(smart.headline || "")}</strong>
        <div class="ios-v14-reason">${escH(smart.plain_reason || "")}</div>
        ${smart.defense_line ? `<div class="ios-v14-def">防守提示：${escH(smart.defense_line)}</div>` : ""}
      </div>`;
  }

  function mountV14RotationControls(card) {
    if (!card || card.dataset.v14Mounted === "1") return;
    card.dataset.v14Mounted = "1";
    card.dataset.v14Owner = "1";

    // P0-2: Hide legacy V13 controls & body so 375px card never stacks 7 buttons
    ["iosV1310ProfileBtn", "iosV1300TrancheBtn", "iosV1300RefreshBtn", "iosV1300RotBody"].forEach((id) => {
      const el = card.querySelector ? card.querySelector(`#${id}`) : document.getElementById(id);
      if (el) { el.hidden = true; if (el.style) el.style.display = "none"; }
    });
    const titleEl = card.querySelector ? card.querySelector(".gcard-title") : null;
    if (titleEl) titleEl.textContent = "稳健轮动 · 强股月轮动";
    const discEl = card.querySelector ? card.querySelector(".v13-discipline-bar") : null;
    if (discEl) discEl.textContent = "实盘纪律：先卖后买严格现金守恒，按 100 股整手下单；跌出前 2 倍安全排名后再换仓，避免频繁倒腾。";
    const subEl = card.querySelector ? card.querySelector("#iosV1300RotSub") : document.getElementById("iosV1300RotSub");
    if (subEl) {
      subEl.textContent = "月度精选强趋势低波股 · 跌出前 2 倍安全排名才换仓";
    }

    let savedCap = 200000;
    try { const v = Number(localStorage.getItem(LS_CAP_KEY) || 0); if (v >= 10000) savedCap = v; } catch (_) {}

    const bar = document.createElement("div");
    bar.className = "ios-v14-rot-bar";
    bar.innerHTML = `
      <div class="ios-v14-seg" role="tablist" aria-label="轮动模式">
        <button type="button" class="ios-v14-seg-btn active" data-ios-v14-eng="stock_f1" role="tab" aria-selected="true">强股月轮动</button>
      </div>
      <div class="ios-v14-cap-row">
        <label class="ios-v14-cap-lbl">资金 ¥<input id="iosV14RotCap" type="number" min="10000" step="10000" value="${savedCap}"></label>
        <button type="button" class="ios-btn primary" id="iosV14RefreshBtn">算整手单</button>
        <button type="button" class="ios-btn" id="iosV14CopyBtn">${COPY_BTN_LABEL}</button>
      </div>
      <div id="iosV14SmartSlot"></div>
      <div id="iosV14OrderList" class="ios-v14-orders"></div>`;
    card.appendChild(bar);

    bar.addEventListener("click", (ev) => {
      const engBtn = ev.target && ev.target.closest ? ev.target.closest("[data-ios-v14-eng]") : null;
      if (engBtn) {
        _engine = engBtn.dataset.iosV14Eng === "stock_f1" ? "stock_f1" : "etf_e2a";
        if (_engine === "etf_e2a") _kCompact = false;
        bar.querySelectorAll("[data-ios-v14-eng]").forEach((b) => {
          const isAct = b === engBtn;
          b.classList.toggle("active", isAct);
          b.setAttribute("aria-selected", String(isAct));
        });
        refreshIosV14Rotation();
        return;
      }
      if (ev.target && ev.target.id === "iosV14RefreshBtn") { refreshIosV14Rotation(); return; }
      if (ev.target && ev.target.id === "iosV14CopyBtn") { copyIosOrders(); return; }
      if (ev.target && ev.target.id === "iosV14CompactK5Btn") { _kCompact = true; refreshIosV14Rotation(); return; }
      if (ev.target && ev.target.id === "iosV14RestoreK20Btn") { _kCompact = false; refreshIosV14Rotation(); return; }
    });
    const capIn = bar.querySelector("#iosV14RotCap");
    if (capIn) capIn.addEventListener("change", () => refreshIosV14Rotation());

    // Auto-populate on first mount
    refreshIosV14Rotation();
  }

  async function refreshIosV14Rotation() {
    const seq = ++_seq;
    const capEl = document.getElementById("iosV14RotCap");
    const rawCap = Number((capEl && capEl.value) || 200000);
    const cap = Number.isFinite(rawCap) && rawCap >= 10000 ? rawCap : 10000;
    if (capEl && String(capEl.value) !== String(cap)) capEl.value = String(cap);
    if (cap >= 50000 && _kCompact) _kCompact = false;
    try { localStorage.setItem(LS_CAP_KEY, String(cap)); } catch (_) {}

    const slot = document.getElementById("iosV14SmartSlot");
    const listEl = document.getElementById("iosV14OrderList");
    const badge = document.getElementById("iosV1300L1Badge");
    const subEl = document.getElementById("iosV1300RotSub");
    if (subEl) {
      subEl.textContent = _engine === "etf_e2a"
        ? "双周精选 3 只核心 ETF · 弱市自动切黄金（≤60%）+ 货基避险"
        : `月度精选前 ${_kCompact ? 5 : 20} 只强趋势低波股 · 跌出前 ${_kCompact ? 10 : 40} 名才换仓`;
    }
    if (badge) badge.textContent = "计算中…";
    try {
      const apiFn = window.__haoziApi;
      if (typeof apiFn !== "function") throw new Error("本地引擎未就绪");
      const url = _engine === "etf_e2a"
        ? `/api/etf_rotation?capital=${encodeURIComponent(cap)}&gold_cap=0.60`
        : `/api/rotation_plan?engine=stock_f1&profile=broad&capital=${encodeURIComponent(cap)}&k=${_kCompact ? 5 : 20}`;
      const res = await apiFn(url);
      if (seq !== _seq) return;
      if (!res || !res.ok) throw new Error((res && res.error) || "计算失败");
      if (badge) badge.textContent = res.defense_mode ? "避险·黄金≤60%" : (res.engine_name || "稳健轮动");
      const sm = res.smart_v14 || null;
      if (slot) {
        let extraBtn = "";
        if (sm && sm.state_code === "CAPITAL_FIT_WARN") {
          extraBtn = `<button type="button" class="ios-btn ios-v14-k5-btn" id="iosV14CompactK5Btn">一键切前 5 只浓缩版</button>`;
        } else if (_engine === "stock_f1" && _kCompact) {
          extraBtn = `<button type="button" class="ios-btn ios-v14-k5-btn" id="iosV14RestoreK20Btn">切回 20 只标准版</button>`;
        }
        slot.innerHTML = renderSmartBannerHtml(sm) + extraBtn;
      }
      const rebal = res.rebalance || {};
      _lastCopyText = String(rebal.copy_text || "");
      const orders = Array.isArray(rebal.orders) ? rebal.orders : [];
      if (listEl) {
        const rows = orders.map((o) => `
          <div class="ios-v14-ord">
            <span><strong>${escH(o.name || o.code)}</strong> <small>${escH(o.code)} · ~¥${((n) => (Number.isFinite(n) && n > 0 ? n.toFixed(n < 0.0001 ? 8 : (n < 0.001 ? 7 : (n < 0.01 ? 6 : (n < 0.1 ? 5 : (n < 1 ? 4 : 2))))) : "0.00"))(Number(o.price || 0))}</small></span>
            <span class="ios-v14-ord-act">${escH(o.action_label || o.action)} · ${Number(o.target_weight_pct || 0).toFixed(1)}%</span>
          </div>`).join("");
        const degRow = (res.l1_degraded || res.degraded_warning)
          ? `<div class="ios-v14-ord ios-v14-warn" role="alert"><span>⚠️ ${escH(res.degraded_warning || "大盘指数数据缺失，当前为离线默认控仓估算，请联网刷新后再执行下单")}</span></div>`
          : "";
        const skipRows = Array.isArray(rebal.skipped_notes) && rebal.skipped_notes.length
          ? rebal.skipped_notes.map((n) => `<div class="ios-v14-ord ios-v14-note"><span>ℹ️ ${escH(n)}</span></div>`).join("")
          : "";
        const cashRow = `<div class="ios-v14-ord ios-v14-cash"><span>预留现金/货基（预估费 ¥${Number(rebal.est_fee_yuan || 0).toFixed(1)}）</span><span>¥${Math.round(Number(rebal.remaining_cash || 0)).toLocaleString()} (${Number(rebal.remaining_cash_pct || 0).toFixed(1)}%)</span></div>`;
        listEl.innerHTML = degRow + (rows || '<div class="ios-v14-ord">今日暂无调仓变动</div>') + skipRows + cashRow;
      }
    } catch (e) {
      if (seq !== _seq) return;
      _lastCopyText = "";
      if (badge) badge.textContent = "待刷新";
      if (slot) slot.innerHTML = "";
      if (listEl) listEl.textContent = `轮动计算待就绪：${(e && e.message) || e}`;
    }
  }

  async function copyIosOrders() {
    if (!_lastCopyText) return false;
    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(_lastCopyText);
        copied = true;
      } catch (_) { copied = false; }
    }
    if (!copied && typeof document !== "undefined" && document.body && typeof document.execCommand === "function") {
      const ta = document.createElement("textarea");
      ta.value = _lastCopyText;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      try { ta.select(); copied = Boolean(document.execCommand("copy")); } catch (_) { copied = false; }
      finally { if (ta.parentNode) ta.parentNode.removeChild(ta); }
    }
    const btn = document.getElementById("iosV14CopyBtn");
    if (btn && copied) {
      if (_copyTimer) clearTimeout(_copyTimer);
      btn.textContent = "已复制 ✓";
      _copyTimer = setTimeout(() => { btn.textContent = COPY_BTN_LABEL; _copyTimer = null; }, 1540);
    }
    return copied;
  }

  if (typeof MutationObserver === "function" && !window.HaoziIosV15UI) {
    let _raf = 0;
    const obs = new MutationObserver(() => {
      if (window.HaoziIosV15UI) { try { obs.disconnect(); } catch (_) {} return; }
      if (_raf) return;
      _raf = requestAnimationFrame(() => {
        _raf = 0;
        if (window.HaoziIosV15UI) { try { obs.disconnect(); } catch (_) {} return; }
        const card = document.getElementById("iosV1300RotationCard");
        if (card) mountV14RotationControls(card);
      });
    });
    const startObs = () => {
      if (window.HaoziIosV15UI) return;
      const sc = document.getElementById("iosScroll");
      if (sc) obs.observe(sc, { childList: true });
      const card = document.getElementById("iosV1300RotationCard");
      if (card) mountV14RotationControls(card);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startObs);
    else startObs();
  }

  const _V13_ROT_CARD_FALLBACK_HTML = '<div class="gcard" id="iosV1300RotationCard" data-v134-auto="1"><button type="button" id="iosV1310ProfileBtn" hidden></button></div>';
  window.HaoziIosV14UI = Object.freeze({
    renderSmartBannerHtml,
    mountV14RotationControls,
    refreshIosV14Rotation,
    copyIosOrders,
    getLastCopyText: () => _lastCopyText,
  });
})();
/* ==================== v18.5.0: iOS 原地量化术语微词典 (HaoziIosTermDict) ==================== */
(function initHaoziIosTermDict() {
  if (typeof window === "undefined" || window.HaoziIosTermDict) return;

  const RAW_TERMS = [
    {
      key: "RSRS",
      title: "RSRS（阻力支撑相对强度）",
      short: "衡量买盘承接力与趋势强弱的斜率指标",
      desc: "通过近期最高价与最低价的线性回归斜率，判断上涨阻力与下跌支撑的相对强弱。数值越高，说明资金承接越强、趋势越顺畅；显著走弱则提示上攻动能衰减。",
    },
    {
      key: "ER20",
      title: "ER20（20日趋势效率系数）",
      short: "看近20天走势是流畅趋势还是反复震荡",
      desc: "计算近20个交易日的净位移与总波动路程之比（范围 0~1）。越接近 1 代表单边趋势干脆利落；越接近 0 代表来回拉锯、容易打脸，策略会自动提高防守门槛。",
    },
    {
      key: "ATR",
      title: "ATR（真实波幅均值）",
      short: "衡量个股近期日均晃动幅度的波动尺子",
      desc: "综合当日振幅与隔夜跳空计算出的平均波动幅度。用于动态设定止损宽度与单笔风险预算：波动越大的标的，止损留白越宽、建议仓位越轻，防止被正常洗盘震出局。",
    },
    {
      key: "TWRR",
      title: "TWRR（时间加权收益率）",
      short: "剔除中途加减金干扰后的真实投资收益率",
      desc: "把账户按出入金节点分段复利计算，消除中途转入/转出本金对收益数字的扭曲，客观反映你的选股和择时策略本身到底赚了多少。",
    },
    {
      key: "SuperTrend",
      title: "SuperTrend（超级趋势轨）",
      short: "基于 ATR 动态跟随价格的趋势止损线",
      desc: "结合中轨与 ATR 倍数生成的自适应趋势跟踪线：股价站稳轨道上方视为多头延续可安心持有，一旦有效跌破轨道即触发防守减仓或离场信号。",
    },
    {
      key: "移动止盈",
      title: "移动止盈（动态追踪锁利）",
      short: "涨起来后自动抬高防守线，防坐过山车",
      desc: "持仓浮盈达到关键台阶（如 +12% / +18% / +25%）后，系统自动把止损位逐步上移至保本位及高点回撤位，既让利润继续奔跑，又牢牢锁住已到手收益。",
    },
    {
      key: "回撤保护",
      title: "回撤保护（账户总亏损刹车）",
      short: "组合从高点回撤逼近上限时自动防守",
      desc: "实时监控账户净值从阶段高点回落的幅度。当回撤接近你设定的红线（如 -12%）时，触发黄/红灯警示并收缩新开仓仓位，守住本金安全垫。",
    },
    {
      key: "相关度",
      title: "相关度（持仓同涨同跌系数）",
      short: "衡量两只持仓走势同步程度的指标（-1~1）",
      desc: "数值越接近 +1.0，说明两只股票越容易同时大涨大跌（常见于同赛道扎堆）。高相关度持仓会让分散失效、放大单边回撤，建议控制同赛道总权重。",
    },
  ];

  const termsMap = {};
  const aliasMap = new Map();
  RAW_TERMS.forEach((item) => {
    const frozenItem = Object.freeze({ ...item });
    termsMap[item.key] = frozenItem;
    aliasMap.set(item.key.toLowerCase(), frozenItem);
  });
  aliasMap.set("相关性", termsMap["相关度"]);
  aliasMap.set("总亏损保护", termsMap["回撤保护"]);
  aliasMap.set("追踪止盈", termsMap["移动止盈"]);
  const frozenTerms = Object.freeze(termsMap);

  function escAttr(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function get(key) {
    if (!key) return null;
    const k = String(key).trim();
    return frozenTerms[k] || aliasMap.get(k.toLowerCase()) || null;
  }

  function badgeHtml(key, label) {
    const item = get(key);
    if (!item) return "";
    const aria = label ? String(label) : `查看${item.key}白话解释`;
    return `<button type="button" class="hz-term-q" data-hz-term="${escAttr(item.key)}" aria-label="${escAttr(aria)}" title="${escAttr(item.title)}">?</button>`;
  }

  let popEl = null;
  let activeKey = null;
  let activeAnchor = null;

  function ensureStyle() {
    if (typeof document === "undefined" || document.getElementById("hzIosTermDictStyle")) return;
    const st = document.createElement("style");
    st.id = "hzIosTermDictStyle";
    st.textContent = `
      .hz-term-q {
        position: relative;
        display: inline-flex; align-items: center; justify-content: center;
        width: 16px; height: 16px; margin-left: 4px; padding: 0;
        border-radius: 999px; border: 1px solid var(--border-subtle, rgba(148,163,184,0.35));
        background: var(--glass-well-bg, rgba(148,163,184,0.14));
        color: var(--text-secondary, #94a3b8); font-size: 12px; font-weight: 700;
        line-height: 1; vertical-align: middle; cursor: pointer; flex-shrink: 0;
        -webkit-tap-highlight-color: transparent;
      }
      .hz-term-q::after { content: ""; position: absolute; inset: -14px; }
      .hz-term-q:active, .hz-term-q.is-open {
        color: var(--hz-accent, var(--accent, #6CA6DF)); border-color: var(--hz-accent, var(--accent, #6CA6DF));
      }
      .hz-term-pop {
        position: fixed; width: min(286px, calc(100vw - 24px));
        padding: 12px 13px; border-radius: 14px;
        background: var(--glass-surface-bg, rgba(15, 23, 42, 0.94));
        border: 0.5px solid var(--border-subtle, rgba(148, 163, 184, 0.32));
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
        -webkit-backdrop-filter: blur(18px); backdrop-filter: blur(18px);
        color: var(--text-primary, #f8fafc); text-align: left;
      }
      .hz-term-pop-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 5px; }
      .hz-term-pop-title { font-size: 13px; font-weight: 700; color: var(--hz-accent, var(--accent, #6CA6DF)); }
      .hz-term-pop-close {
        border: none; background: transparent; color: var(--text-secondary, #94a3b8);
        font-size: 15px; line-height: 1; padding: 2px 4px; cursor: pointer;
      }
      .hz-term-pop-short { font-size: 12px; font-weight: 600; margin-bottom: 5px; color: var(--text-primary, #f8fafc); }
      .hz-term-pop-desc { font-size: 12px; line-height: 1.55; color: var(--text-secondary, #cbd5e1); }
    `;
    document.head.appendChild(st);
  }

  function hide() {
    if (activeAnchor) {
      try { activeAnchor.classList.remove("is-open"); } catch (_) {}
    }
    activeKey = null;
    activeAnchor = null;
    if (popEl && popEl.parentNode) popEl.parentNode.removeChild(popEl);
    popEl = null;
  }

  function show(key, anchorEl) {
    const item = get(key);
    if (!item || typeof document === "undefined" || !document.body) return false;
    if (activeKey === item.key && activeAnchor === anchorEl && popEl) {
      hide();
      return false;
    }
    hide();
    ensureStyle();

    const pop = document.createElement("div");
    pop.className = "hz-term-pop";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", item.title);

    const hd = document.createElement("div");
    hd.className = "hz-term-pop-hd";
    const titleEl = document.createElement("span");
    titleEl.className = "hz-term-pop-title";
    titleEl.textContent = item.title;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "hz-term-pop-close";
    closeBtn.setAttribute("aria-label", "关闭术语解释");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (ev) => { ev.stopPropagation(); hide(); });
    hd.appendChild(titleEl);
    hd.appendChild(closeBtn);

    const shortEl = document.createElement("div");
    shortEl.className = "hz-term-pop-short";
    shortEl.textContent = item.short;

    const descEl = document.createElement("div");
    descEl.className = "hz-term-pop-desc";
    descEl.textContent = item.desc;

    pop.appendChild(hd);
    pop.appendChild(shortEl);
    pop.appendChild(descEl);
    pop.style.visibility = "hidden";
    document.body.appendChild(pop);

    const vw = window.innerWidth || 390;
    const vh = window.innerHeight || 844;
    const pr = pop.getBoundingClientRect();
    let left = Math.max(12, (vw - pr.width) / 2);
    let top = Math.max(16, (vh - pr.height) / 2);
    if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
      const ar = anchorEl.getBoundingClientRect();
      left = Math.min(Math.max(12, ar.left + ar.width / 2 - pr.width / 2), Math.max(12, vw - pr.width - 12));
      top = ar.bottom + 8;
      if (top + pr.height > vh - 16) {
        top = Math.max(12, ar.top - pr.height - 8);
      }
      anchorEl.classList.add("is-open");
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.style.visibility = "visible";

    popEl = pop;
    activeKey = item.key;
    activeAnchor = anchorEl || null;
    return true;
  }

  if (typeof document !== "undefined") {
    document.addEventListener("click", (ev) => {
      const trig = ev.target && ev.target.closest ? ev.target.closest("[data-hz-term]") : null;
      if (trig) {
        ev.preventDefault();
        ev.stopPropagation();
        const k = trig.getAttribute("data-hz-term");
        if (k) show(k, trig);
        return;
      }
      if (popEl && !popEl.contains(ev.target)) hide();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && popEl) hide();
    });
    window.addEventListener("scroll", () => { if (popEl) hide(); }, { capture: true, passive: true });
  }

  window.HaoziIosTermDict = Object.freeze({
    terms: frozenTerms,
    keys: Object.freeze(RAW_TERMS.map((x) => x.key)),
    get,
    badgeHtml,
    show,
    hide,
  });
})();


/* ==================== v18.5.0: 行情页一键灵动岛三态控制卡 + 勾选式双向自选局域网同步 ==================== */
(function initHaoziIosV172Sheets() {
  "use strict";
  const esc = (s) => (typeof window.__haoziEscHtml === "function")
    ? window.__haoziEscHtml(s)
    : String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const toast = (m) => { if (typeof window.__haoziShowToast === "function") window.__haoziShowToast(m); };
  const haptic = (t) => { try { window.HaoziNative?.haptic?.(t || "light"); } catch (_) {} };

  /* ==================== v18.5.0: 统一多票灵动岛管理器 window.HaoziLiveIsland (上限3只) ==================== */
  const ISL_LIST_KEY = "hz_pinned_live_secids";
  const ISL_LEGACY_KEY = "hz_pinned_live_secid";
  const ISL_MAX = 3;
  const ISL_ROT_MS = 8000;
  let _lastPushKey = "";
  let _lastPushAt = 0;
  let _activeIndex = 0;
  let _rotTimer = null;

  function _stopRotationTimer() {
    if (_rotTimer) {
      clearInterval(_rotTimer);
      _rotTimer = null;
    }
  }

  function _syncRotationTimer() {
    _stopRotationTimer();
    const list = getList();
    if (list.length < 2 || document.hidden) return;
    if (_activeIndex >= list.length || _activeIndex < 0) _activeIndex = 0;
    _rotTimer = setInterval(() => {
      const curList = getList();
      if (curList.length < 2 || document.hidden) {
        _stopRotationTimer();
        return;
      }
      const prevIdx = _activeIndex;
      _activeIndex = (_activeIndex + 1) % curList.length;
      _pushListToNative(curList, { force: true, silent: true, preferUpdate: true })
        .then((r) => {
          if (r && r.ok) _syncControlSheetActive();
          else _activeIndex = prevIdx;
        })
        .catch(() => { _activeIndex = prevIdx; });
    }, ISL_ROT_MS);
  }

  try {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) _stopRotationTimer();
      else _syncRotationTimer();
    });
    window.addEventListener("pagehide", _stopRotationTimer);
  } catch (_) {}

  function _cleanList(arr) {
    const out = [];
    const seen = new Set();
    (Array.isArray(arr) ? arr : []).forEach((raw) => {
      const sid = String(raw || "").trim();
      if (!sid || seen.has(sid) || out.length >= ISL_MAX) return;
      seen.add(sid);
      out.push(sid);
    });
    return out;
  }

  function _mirrorLegacyState(list) {
    const primary = list[0] || "";
    try {
      const st = window.__haoziIosRangeCtx?.getState?.();
      if (st && typeof st === "object") st.pinnedLiveSecid = primary;
    } catch (_) {}
    try {
      if (primary) localStorage.setItem(ISL_LEGACY_KEY, primary);
      else localStorage.removeItem(ISL_LEGACY_KEY);
    } catch (_) {}
  }

  function _saveList(arr) {
    const clean = _cleanList(arr);
    if (!clean.length || _activeIndex >= clean.length || _activeIndex < 0) _activeIndex = 0;
    try {
      if (clean.length) localStorage.setItem(ISL_LIST_KEY, JSON.stringify(clean));
      else localStorage.removeItem(ISL_LIST_KEY);
    } catch (_) {}
    _mirrorLegacyState(clean);
    _syncRotationTimer();
    return clean;
  }

  function getList() {
    let parsed = null;
    try {
      const raw = localStorage.getItem(ISL_LIST_KEY);
      if (raw) {
        const j = JSON.parse(raw);
        if (Array.isArray(j)) parsed = _cleanList(j);
      }
    } catch (_) {}
    if (parsed !== null) {
      _mirrorLegacyState(parsed);
      return parsed.slice();
    }
    let legacy = "";
    try {
      const st = window.__haoziIosRangeCtx?.getState?.();
      if (st && st.pinnedLiveSecid) legacy = String(st.pinnedLiveSecid).trim();
    } catch (_) {}
    if (!legacy) {
      try { legacy = String(localStorage.getItem(ISL_LEGACY_KEY) || "").trim(); } catch (_) {}
    }
    if (legacy) {
      const migrated = _saveList([legacy]);
      return migrated.slice();
    }
    return [];
  }

  function has(sid) {
    const clean = String(sid || "").trim();
    if (!clean) return false;
    return getList().includes(clean);
  }

  function count() {
    return getList().length;
  }

  const _lastKnownStockMap = Object.create(null);
  function buildStockPayload(secid, fallbackObj, qMap) {
    const _lkKey = String(secid || "").trim();
    if (!fallbackObj && _lkKey && _lastKnownStockMap[_lkKey]) fallbackObj = _lastKnownStockMap[_lkKey];
    const live = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : {};
    const cur = live.currentStock || {};
    const st = window.__haoziIosRangeCtx?.getState?.() || {};
    const sid = String(secid || cur.secid || "").trim();
    const shortCode = sid.includes(".") ? sid.split(".").pop() : sid;
    let name = "", price = 0, changePct = null, stopPrice = 0, bufferPct = null, signalAction = "", signalLabel = "", targetPrice = 0;

    if (qMap && typeof qMap === "object") {
      const qHit = qMap[sid] || qMap[shortCode];
      if (qHit && typeof qHit === "object") {
        name = String(qHit.name || name);
        if (Number(qHit.price) > 0) price = Number(qHit.price);
        if (qHit.change_pct != null && Number.isFinite(Number(qHit.change_pct))) changePct = Number(qHit.change_pct);
        else if (qHit.changePct != null && Number.isFinite(Number(qHit.changePct))) changePct = Number(qHit.changePct);
      }
    }

    if (window.HaoziQuoteStore && typeof window.HaoziQuoteStore.get === "function") {
      try {
        const qs = window.HaoziQuoteStore.get(sid) || window.HaoziQuoteStore.get(shortCode);
        if (qs && typeof qs === "object") {
          if (!name && qs.name) name = String(qs.name);
          if (!(price > 0) && Number(qs.price) > 0) price = Number(qs.price);
          if (changePct === null && qs.change_pct != null && Number.isFinite(Number(qs.change_pct))) changePct = Number(qs.change_pct);
        }
      } catch (_) {}
    }

    const holds = (st.autopilot && Array.isArray(st.autopilot.hold_plans)) ? st.autopilot.hold_plans : [];
    const hHit = holds.find((h) => h && (h.secid === sid || h.code === sid || h.code === shortCode));
    if (hHit) {
      name = name || hHit.name || hHit.code || "";
      if (!(price > 0) && Number(hHit.current_price) > 0) price = Number(hHit.current_price);
      if (!(stopPrice > 0) && Number(hHit.stop_price) > 0) stopPrice = Number(hHit.stop_price);
      if (bufferPct === null && hHit.stop_buffer_pct != null && Number.isFinite(Number(hHit.stop_buffer_pct))) {
        bufferPct = Number(hHit.stop_buffer_pct);
      }
      const hAct = String(hHit.action || hHit.signal || "").toUpperCase();
      if (!signalAction && (hAct.includes("SELL") || hAct.includes("EXIT") || hHit.stop_hit)) { signalAction = "SELL"; signalLabel = hHit.stop_hit ? "破位卖" : "卖点"; }
      else if (!signalAction && (hAct.includes("BUY") || hAct.includes("ADD"))) { signalAction = "BUY"; signalLabel = "买点"; }
      else if (!signalAction) { signalAction = "HOLD"; signalLabel = String(hHit.action_label || "持有").slice(0, 4); }
    }

    const v15Holds = (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.getPortfolioPositions === "function")
      ? window.HaoziIosV15UI.getPortfolioPositions()
      : [];
    const liveHolds = Array.isArray(live.holdings) ? live.holdings : [];
    const extraHolds = v15Holds.length ? v15Holds : liveHolds;
    const v15Hit = extraHolds.find((h) => {
      if (!h) return false;
      const hs = String(h.secid || "").trim();
      const hc = String(h.code || (hs.includes(".") ? hs.split(".").pop() : hs)).trim();
      return hs === sid || hc === sid || (shortCode && hc === shortCode);
    });
    if (v15Hit) {
      name = name || v15Hit.name || v15Hit.code || "";
      if (!(price > 0) && Number(v15Hit.current_price ?? v15Hit.price) > 0) price = Number(v15Hit.current_price ?? v15Hit.price);
      if (!(stopPrice > 0) && Number(v15Hit.stop_price ?? v15Hit.stopPrice) > 0) stopPrice = Number(v15Hit.stop_price ?? v15Hit.stopPrice);
      if (bufferPct === null && v15Hit.stop_buffer_pct != null && Number.isFinite(Number(v15Hit.stop_buffer_pct))) {
        bufferPct = Number(v15Hit.stop_buffer_pct);
      }
    }

    if (st.analysis && st.analysis.meta && (st.analysis.meta.secid === sid || st.secid === sid)) {
      const aq = st.analysis.quote || {};
      const al = st.analysis.latest || {};
      name = name || st.analysis.meta.name || aq.name || "";
      if (!(price > 0) && Number(aq.price) > 0) price = Number(aq.price);
      if (changePct === null && aq.change_pct != null && Number.isFinite(Number(aq.change_pct))) changePct = Number(aq.change_pct);
      if (!(stopPrice > 0)) stopPrice = Number(al.stop_price || (al.pre_levels && al.pre_levels.stop_ref) || 0);
      const rawSig = String(al.signal || al.action || (al.smart_v14 && al.smart_v14.action) || "").toUpperCase();
      if (!signalAction) {
        if (rawSig.includes("SELL") || rawSig.includes("EXIT")) { signalAction = "SELL"; signalLabel = "卖点"; }
        else if (rawSig.includes("BUY") || rawSig.includes("ADD")) { signalAction = "BUY"; signalLabel = "买点"; }
        else if (rawSig.includes("HOLD")) { signalAction = "HOLD"; signalLabel = "持有"; }
        else if (rawSig.includes("WAIT")) { signalAction = "WAIT"; signalLabel = "观望"; }
      }
      if (!(targetPrice > 0) && al.pre_levels && Number(al.pre_levels.buy_trigger) > 0) targetPrice = Number(al.pre_levels.buy_trigger);
    }

    if (cur.secid === sid) {
      name = name || cur.name || "";
      if (!(price > 0) && Number(cur.price) > 0) price = Number(cur.price);
      if (changePct === null && cur.changePct != null && Number.isFinite(Number(cur.changePct))) changePct = Number(cur.changePct);
      if (!(stopPrice > 0) && Number(cur.stopPrice) > 0) stopPrice = Number(cur.stopPrice);
      if (bufferPct === null && cur.bufferPct != null && Number.isFinite(Number(cur.bufferPct))) bufferPct = Number(cur.bufferPct);
    }

    const mStates = (st.monitor && Array.isArray(st.monitor.states)) ? st.monitor.states : [];
    const mHit = mStates.find((ms) => ms && (ms.secid === sid || ms.code === sid || ms.code === shortCode));
    if (mHit) {
      name = name || mHit.name || "";
      if (!(price > 0) && Number(mHit.price) > 0) price = Number(mHit.price);
      if (changePct === null && mHit.change_pct != null && Number.isFinite(Number(mHit.change_pct))) changePct = Number(mHit.change_pct);
      if (!(stopPrice > 0) && Number(mHit.stop_price) > 0) stopPrice = Number(mHit.stop_price);
      const mAct = String(mHit.action || mHit.signal || "").toUpperCase();
      if (!signalAction && (mAct.includes("SELL") || mAct.includes("EXIT"))) { signalAction = "SELL"; signalLabel = String(mHit.action_label || "卖点").slice(0, 4); }
      else if (!signalAction && (mAct.includes("BUY") || mAct.includes("ADD"))) { signalAction = "BUY"; signalLabel = String(mHit.action_label || "买点").slice(0, 4); }
      else if (!signalAction && mAct.includes("HOLD")) { signalAction = "HOLD"; signalLabel = String(mHit.action_label || "持有").slice(0, 4); }
    }

    const wl = Array.isArray(st.watchlist) && st.watchlist.length ? st.watchlist : (Array.isArray(live.watchlist) ? live.watchlist : []);
    const wHit = wl.find((w) => w && (w.secid === sid || w.code === shortCode));
    if (wHit) {
      name = name || wHit.name || "";
      if (!(price > 0) && Number(wHit.price) > 0) price = Number(wHit.price);
      if (changePct === null && wHit.change_pct != null && Number.isFinite(Number(wHit.change_pct))) changePct = Number(wHit.change_pct);
    }

    if (fallbackObj && typeof fallbackObj === "object") {
      name = name || fallbackObj.name || "";
      if (!(price > 0) && Number(fallbackObj.price) > 0) price = Number(fallbackObj.price);
      const fChg = fallbackObj.changePct ?? fallbackObj.change_pct;
      if (changePct === null && fChg != null && Number.isFinite(Number(fChg))) changePct = Number(fChg);
      if (!(stopPrice > 0) && Number(fallbackObj.stopPrice ?? fallbackObj.stop_price) > 0) {
        stopPrice = Number(fallbackObj.stopPrice ?? fallbackObj.stop_price);
      }
    }

    if (changePct === null) changePct = 0;
    if (price > 0 && stopPrice > 0) {
      bufferPct = Math.round(((price - stopPrice) / price) * 10000) / 100;
    } else if (bufferPct === null) {
      bufferPct = 0;
    }

    const _resObj = {
      secid: sid,
      name: String(name || sid),
      price: Number.isFinite(price) ? price : 0,
      changePct: Number.isFinite(changePct) ? changePct : 0,
      stopPrice: Number.isFinite(stopPrice) ? stopPrice : 0,
      bufferPct: Number.isFinite(bufferPct) ? bufferPct : 0,
      signalAction: signalAction || (fallbackObj && fallbackObj.signalAction) || (stopPrice > 0 ? "HOLD" : "WAIT"),
      signalLabel: signalLabel || (fallbackObj && fallbackObj.signalLabel) || "",
      targetPrice: Number.isFinite(targetPrice) && targetPrice > 0 ? targetPrice : Number((fallbackObj && fallbackObj.targetPrice) || 0),
    };
    if (_resObj.price > 0 && _resObj.secid) _lastKnownStockMap[_resObj.secid] = _resObj;
    return _resObj;
  }

  function _buildDualProtocolPayload(items) {
    const valid = (Array.isArray(items) ? items : []).filter((it) => it && it.secid && Number(it.price) > 0).slice(0, ISL_MAX);
    if (!valid.length) return null;
    const idx = ((Number(_activeIndex) || 0) % valid.length + valid.length) % valid.length;
    const lead = valid[idx] || valid[0];
    return {
      secid: lead.secid,
      name: lead.name,
      price: Number(lead.price),
      changePct: Number(lead.changePct || 0),
      stopPrice: Number(lead.stopPrice || 0),
      bufferPct: Number(lead.bufferPct || 0),
      activeIndex: idx,
      replaceExisting: true,
      items: valid.map((it) => ({
        secid: it.secid,
        name: it.name,
        price: Number(it.price),
        changePct: Number(it.changePct || 0),
        stopPrice: Number(it.stopPrice || 0),
        bufferPct: Number(it.bufferPct || 0),
        signalAction: String(it.signalAction || ""),
        signalLabel: String(it.signalLabel || ""),
        targetPrice: Number(it.targetPrice || 0),
      })),
    };
  }

  function openIslandPermissionGuide(errMsg) {
    if (typeof window.__haoziOpenSheet !== "function") {
      toast(errMsg || "请在系统设置中开启「实时活动」权限");
      return;
    }
    const hasOpenSettings = Boolean(window.HaoziNative && typeof window.HaoziNative.openAppSettings === "function");
    const html = `
      <div class="ios-isl-sheet" data-isl-sheet="guide">
        <div class="well" style="padding:12px;">
          <div style="font-size:14px;font-weight:700;color:var(--text-primary);margin-bottom:6px;">需要开启「实时活动」权限</div>
          <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.55;">
            灵动岛实时盯盘需要 iOS 系统授权。请前往：<b>设置 → 浩子搞钱助手 → 实时活动</b>，打开开关后返回即可一键上岛。
          </div>
          ${errMsg ? `<div style="margin-top:8px;font-size:12px;color:var(--warn,#fbbf24);">系统返回：${esc(errMsg)}</div>` : ""}
        </div>
        <div class="btn-row" style="margin-top:12px;">
          ${hasOpenSettings ? '<button type="button" class="ios-btn primary" id="hzIslOpenSettings" style="flex:1">前往系统设置</button>' : ""}
          <button type="button" class="ios-btn" id="hzIslGuideClose" style="flex:1">我知道了</button>
        </div>
      </div>
    `;
    window.__haoziOpenSheet("开启灵动岛盯盘权限", html);
    const goBtn = document.getElementById("hzIslOpenSettings");
    if (goBtn) {
      goBtn.onclick = () => {
        haptic("light");
        try { window.HaoziNative.openAppSettings(); } catch (_) {}
      };
    }
    const closeBtn = document.getElementById("hzIslGuideClose");
    if (closeBtn) closeBtn.onclick = () => { window.__haoziCloseSheet?.(); };
  }

  async function _pushListToNative(secids, opts) {
    const o = opts || {};
    const N = window.HaoziNative;
    if (!N || typeof N.startLiveActivity !== "function") {
      if (!o.silent) openIslandPermissionGuide("当前系统环境暂不支持灵动岛");
      return { ok: false, error: "当前系统功能暂不可用" };
    }
    const fallbackMap = o.fallbackMap || {};
    const qMap = o.qMap || null;
    const items = secids.map((sid) => buildStockPayload(sid, fallbackMap[sid], qMap));
    const payload = _buildDualProtocolPayload(items);
    if (!payload) {
      if (!o.silent) toast("当前标的暂无有效行情价格，请稍后重试");
      return { ok: false, error: "无有效价格" };
    }
    const _fk = (n) => { const v = Number(n || 0); return v.toFixed(v > 0 && v < 0.01 ? 6 : (v > 0 && v < 1 ? 4 : 2)); };
    const syncKey = payload.items.map((x) => `${x.secid}|${_fk(x.price)}|${_fk(x.stopPrice)}|${Number(x.changePct || 0).toFixed(2)}:${x.signalAction || ""}:${x.signalLabel || ""}:${_fk(x.targetPrice)}`).join(";") + `|idx=${payload.activeIndex}`;
    const now = Date.now();
    const minGap = Number(o.throttleMs || 12000);
    if (!o.force && syncKey === _lastPushKey && (now - _lastPushAt) < minGap) {
      return { ok: true, throttled: true };
    }
    _lastPushKey = syncKey;
    _lastPushAt = now;
    try {
      let r = null;
      if (o.preferUpdate && typeof N.updateLiveActivity === "function") {
        r = await N.updateLiveActivity(payload);
        if (!r || !r.ok) {
          r = await N.startLiveActivity(payload);
        }
      } else {
        r = await N.startLiveActivity(payload);
      }
      if (r && r.ok) return { ok: true, result: r, payload };
      const errText = (r && r.error) || "实时活动未开启或权限受限";
      if (!o.silent) openIslandPermissionGuide(errText);
      return { ok: false, error: errText };
    } catch (e) {
      const msg = (e && e.message) || String(e);
      if (!o.silent) openIslandPermissionGuide(msg);
      return { ok: false, error: msg };
    }
  }

  function syncAllBadges() {
    const list = getList();
    const cnt = list.length;
    const set = new Set(list);

    // 1. Quote page hero pill (#btnQuoteLiveIsland)
    const qBtn = document.getElementById("btnQuoteLiveIsland");
    if (qBtn) {
      let curSid = "";
      try {
        const st = window.__haoziIosRangeCtx?.getState?.();
        curSid = String((st && st.secid) || "").trim();
      } catch (_) {}
      const onCur = Boolean(curSid && set.has(curSid));
      qBtn.classList.remove("is-active", "is-other", "is-full");
      if (cnt === 0) {
        qBtn.innerHTML = '<span class="isl-ico" aria-hidden="true">◎</span><span>上岛</span>';
        qBtn.setAttribute("aria-label", "一键将当前股票加入灵动岛");
      } else if (onCur && cnt === 1) {
        qBtn.classList.add("is-active");
        qBtn.innerHTML = '<span class="isl-dot" aria-hidden="true"></span><span>岛上</span>';
        qBtn.setAttribute("aria-label", "当前股票正在灵动岛盯盘，点击管理");
      } else if (onCur && cnt > 1) {
        qBtn.classList.add("is-active");
        qBtn.innerHTML = `<span class="isl-dot" aria-hidden="true"></span><span>岛上 ${cnt}/${ISL_MAX}</span>`;
        qBtn.setAttribute("aria-label", `当前股票正在灵动岛盯盘（共 ${cnt}/${ISL_MAX} 只），点击管理`);
      } else if (cnt < ISL_MAX) {
        qBtn.classList.add("is-other");
        qBtn.innerHTML = `<span class="isl-ico" aria-hidden="true">◎</span><span>+上岛 ${cnt}/${ISL_MAX}</span>`;
        qBtn.setAttribute("aria-label", `灵动岛已有 ${cnt} 只股票，点击将当前股票加入灵动岛`);
      } else {
        qBtn.classList.add("is-other", "is-full");
        qBtn.innerHTML = `<span class="isl-dot" aria-hidden="true"></span><span>岛满 ${cnt}/${ISL_MAX}</span>`;
        qBtn.setAttribute("aria-label", `灵动岛已满 ${cnt}/${ISL_MAX} 只，点击管理`);
      }
    }

    // 2. Watchlist toolbar summary pill (#btnWatchIslandSummary)
    const wSum = document.getElementById("btnWatchIslandSummary");
    if (wSum) {
      wSum.classList.toggle("is-active", cnt > 0);
      if (cnt === 0) {
        wSum.innerHTML = '<span class="isl-ico" aria-hidden="true">◎</span><span>灵动岛</span>';
        wSum.setAttribute("aria-label", "打开灵动岛多票盯盘管理");
      } else {
        wSum.innerHTML = `<span class="isl-dot" aria-hidden="true"></span><span>岛 ${cnt}/${ISL_MAX}</span>`;
        wSum.setAttribute("aria-label", `灵动岛已盯盘 ${cnt}/${ISL_MAX} 只，点击管理`);
      }
    }

    // 3. Watchlist row & grid toggle buttons (.watch-isl-btn[data-isl-toggle]) in place
    document.querySelectorAll(".watch-isl-btn[data-isl-toggle]").forEach((btn) => {
      const sid = String(btn.dataset.islToggle || "").trim();
      const on = Boolean(sid && set.has(sid));
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.setAttribute("aria-label", on ? "移出灵动岛" : "加入灵动岛");
    });
  }

  let _mutChain = Promise.resolve();
  function _enqueueMut(fn) {
    const next = _mutChain.then(fn, fn);
    _mutChain = next.then(() => {}, () => {});
    return next;
  }

  async function _addCore(sid, fallback) {
    const clean = String(sid || "").trim();
    if (!clean) {
      toast("未识别到有效股票代码");
      return false;
    }
    const list = getList();
    if (list.includes(clean)) {
      await refreshNow({ force: true, silent: true });
      syncAllBadges();
      return true;
    }
    if (list.length >= ISL_MAX) {
      haptic("warning");
      toast("灵动岛最多同时盯 3 只，可先取消 1 只");
      return false;
    }
    const p = buildStockPayload(clean, fallback);
    if (!(p.price > 0)) {
      toast("当前标的暂无有效行情价格，请稍后重试");
      return false;
    }
    const nextList = list.concat([clean]);
    const fbMap = {};
    if (fallback) fbMap[clean] = fallback;
    const res = await _pushListToNative(nextList, { force: true, fallbackMap: fbMap });
    if (!res.ok) return false;
    _saveList(nextList);
    syncAllBadges();
    haptic("success");
    toast(`已上岛：${p.name}（${nextList.length}/${ISL_MAX}）`);
    return true;
  }

  async function _clearAllCore(opts) {
    const o = opts || {};
    if (!o.silent) haptic("medium");
    _lastPushKey = "";
    _lastPushAt = 0;
    try {
      if (window.HaoziNative && typeof window.HaoziNative.endLiveActivity === "function") {
        await window.HaoziNative.endLiveActivity();
      }
    } catch (_) {}
    _saveList([]);
    syncAllBadges();
    if (!o.silent) toast("已关闭全部灵动岛盯盘");
    return true;
  }

  async function _removeCore(sid, opts) {
    const o = opts || {};
    const clean = String(sid || "").trim();
    const list = getList();
    if (!clean || !list.includes(clean)) {
      syncAllBadges();
      return true;
    }
    const nextList = list.filter((s) => s !== clean);
    if (!nextList.length) {
      return _clearAllCore(o);
    }
    try {
      if (window.HaoziNative && typeof window.HaoziNative.endLiveActivity === "function") {
        await window.HaoziNative.endLiveActivity({ secid: clean });
      }
    } catch (_) {}
    const pushRes = await _pushListToNative(nextList, { force: true, silent: true });
    if (!pushRes || !pushRes.ok) {
      syncAllBadges();
      if (!o.silent) toast((pushRes && pushRes.error) || "更新灵动岛失败，请稍后重试");
      return false;
    }
    _saveList(nextList);
    syncAllBadges();
    if (!o.silent) {
      haptic("selection");
      const p = buildStockPayload(clean);
      toast(`已移出灵动岛：${p.name}（剩余 ${nextList.length}/${ISL_MAX}）`);
    }
    return true;
  }

  function add(sid, fallback) {
    return _enqueueMut(() => _addCore(sid, fallback));
  }

  function clearAll(opts) {
    return _enqueueMut(() => _clearAllCore(opts));
  }

  function remove(sid, opts) {
    return _enqueueMut(() => _removeCore(sid, opts));
  }

  function toggle(sid, fallback) {
    return _enqueueMut(() => {
      const clean = String(sid || "").trim();
      if (!clean) return false;
      if (has(clean)) return _removeCore(clean);
      return _addCore(clean, fallback);
    });
  }

  async function refreshNow(opts) {
    const o = opts || {};
    const list = getList();
    if (!list.length) return false;
    const res = await _pushListToNative(list, {
      force: Boolean(o.force),
      silent: o.silent !== false,
      preferUpdate: !o.force,
      throttleMs: o.throttleMs || 15000,
    });
    return Boolean(res && res.ok);
  }

  function syncFromQuotes(qMap) {
    try {
      if (!qMap || typeof qMap !== "object") return;
      const list = getList();
      if (!list.length) return;
      const hasAnyHit = list.some((sid) => {
        const code = sid.includes(".") ? sid.split(".").pop() : sid;
        const isCry = /^crypto\./i.test(String(sid || ""));
        const q = qMap[sid] || (isCry ? (qMap[`crypto.${code.toUpperCase()}`] || qMap[`crypto.${code.toLowerCase()}`]) : null) || qMap[code];
        return Boolean(q && Number(q.price) > 0);
      });
      if (!hasAnyHit) return;
      _pushListToNative(list, {
        qMap,
        silent: true,
        preferUpdate: true,
        throttleMs: 4000,
      }).catch(() => {});
    } catch (_) {}
  }

  async function syncStatusFromNative() {
    try {
      const N = window.HaoziNative;
      if (!N || typeof N.getLiveActivityStatus !== "function") {
        syncAllBadges();
        return null;
      }
      const st = await N.getLiveActivityStatus();
      if (st && typeof st === "object" && !st.fallback) {
        if (Array.isArray(st.secids)) {
          const nativeList = _cleanList(st.secids);
          if (!st.count && !st.active && nativeList.length === 0) {
            _saveList([]);
          } else {
            _saveList(nativeList);
          }
        } else if (!st.count && !st.active) {
          _saveList([]);
        } else if (st.active && st.secid) {
          const activeSid = String(st.secid).trim();
          const cur = getList();
          if (activeSid && !cur.includes(activeSid)) {
            _saveList([activeSid].concat(cur));
          } else if (activeSid && cur.length === 0) {
            _saveList([activeSid]);
          }
        }
      }
      if (st && typeof st === "object" && Number.isInteger(Number(st.activeIndex)) && Number(st.activeIndex) >= 0) {
        const curLen = getList().length;
        _activeIndex = curLen > 0 ? (Number(st.activeIndex) % curLen) : 0;
      }
      _syncRotationTimer();
      syncAllBadges();
      return st;
    } catch (_) {
      syncAllBadges();
      return null;
    }
  }

  function handleHoldingsChanged(nextHolds, payload) {
    try {
      const act = String((payload && payload.action) || "");
      const list = getList();
      if (!list.length) return;
      if (["add_holding", "execute_buy", "lock_breakeven", "update_holding"].includes(act)) {
        refreshNow({ force: true, silent: true }).catch(() => {});
        return;
      }
      const isSellOrClear = ["execute_sell", "remove_holding", "clear_holdings", "reset_state"].includes(act);
      if (!isSellOrClear) return;
      const holdsArr = Array.isArray(nextHolds) ? nextHolds : [];
      if (act === "reset_state") {
        clearAll({ silent: true }).catch(() => {});
        return;
      }
      const _extractCode = (raw) => {
        const s = String(raw || "").trim().toUpperCase();
        const stripped = /^(?:\d{1,3}|CRYPTO)\./.test(s) ? s.slice(s.indexOf(".") + 1) : s;
        return stripped.replace(/[_-]/g, ".");
      };
      if (act === "clear_holdings") {
        // Only remove stocks explicitly passed in removedSecids so watchlist-pinned stocks stay intact
        const removed = Array.isArray(payload && payload.removedSecids) ? payload.removedSecids : [];
        removed.forEach((raw) => {
          const rawStr = String(raw || "").trim();
          const rawC = _extractCode(rawStr);
          const matched = list.find((s) => s === rawStr || (rawC && _extractCode(s) === rawC));
          if (matched) remove(matched, { silent: true }).catch(() => {});
        });
        return;
      }
      const rawTarget = String((payload && (payload.secid || payload.code)) || "").trim();
      if (!rawTarget) return;
      const rawCode = _extractCode(rawTarget);
      const matchedSid = list.find((s) => s === rawTarget || (rawCode && _extractCode(s) === rawCode));
      if (matchedSid) {
        const stillHeld = holdsArr.some((h) => {
          if (!h) return false;
          const hs = String(h.secid || "").trim();
          const hc = _extractCode(h.code || hs);
          return hs === matchedSid || (rawCode && hc === rawCode);
        });
        if (!stillHeld) remove(matchedSid, { silent: true }).catch(() => {});
        else refreshNow({ force: true, silent: true }).catch(() => {});
      }
    } catch (_) {}
  }

  function openControlSheet(preferredSid) {
    if (typeof window.__haoziOpenSheet !== "function") return;
    const list = getList();
    const listSet = new Set(list);
    const live = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : {};
    const st = window.__haoziIosRangeCtx?.getState?.() || {};
    const holds = (st.autopilot && Array.isArray(st.autopilot.hold_plans)) ? st.autopilot.hold_plans : [];
    const wl = Array.isArray(st.watchlist) && st.watchlist.length ? st.watchlist : (Array.isArray(live.watchlist) ? live.watchlist : []);

    const _rCtx = window.__haoziIosRangeCtx || {};
    const curIdx = list.length ? (((Number(_activeIndex) || 0) % list.length + list.length) % list.length) : 0;
    const activeRowsHtml = list.length
      ? list.map((sid, idx) => {
          const info = buildStockPayload(sid);
          const chgSign = info.changePct > 0 ? "+" : "";
          const chgCls = info.changePct > 0.005 ? "c-up" : (info.changePct < -0.005 ? "c-down" : "c-flat");
          const isCur = idx === curIdx;
          const _sym = typeof _rCtx.currencySym === "function" ? _rCtx.currencySym("", sid) : (/^(105|106|107)\./.test(sid) ? "$" : (/^(116|124)\./.test(sid) ? "HK$" : "¥"));
          const _dec = (typeof _rCtx.is3DecAsset === "function" ? _rCtx.is3DecAsset(sid) : /^(1\.5[0168]|0\.1[568])/.test(sid)) ? 3 : 2;
          return `
            <div class="ios-isl-item${isCur ? " is-showing" : ""}">
              <div class="ios-isl-item-main">
                <span class="isl-dot" aria-hidden="true"></span>
                <div class="ios-isl-item-txt">
                  <div class="ios-isl-item-name">${esc(info.name)}${isCur ? ' <span class="ios-isl-cur-tag">当前展示</span>' : ""}</div>
                  <div class="mono ios-isl-item-sub">${info.price > 0 ? (_sym + info.price.toFixed(_dec)) : "--"} <span class="${chgCls}">${chgSign}${info.changePct.toFixed(2)}%</span>${info.stopPrice > 0 ? ` <span>· 止损 ${_sym}${info.stopPrice.toFixed(_dec)}</span>` : ""}</div>
                </div>
              </div>
              <button type="button" class="ios-btn sm ios-isl-rm-btn" data-isl-rm="${esc(sid)}">移出</button>
            </div>
          `;
        }).join("")
      : `<div class="well ios-isl-empty">暂未添加灵动岛盯盘股票，可在下方直接勾选（最多 ${ISL_MAX} 只）</div>`;

    const seenPick = new Set();
    const pickCandidates = [];
    const pushCand = (sid, name, tag) => {
      const clean = String(sid || "").trim();
      if (!clean || seenPick.has(clean) || pickCandidates.length >= 16) return;
      seenPick.add(clean);
      pickCandidates.push({ secid: clean, name: name || clean, tag });
    };
    if (preferredSid) {
      const pInfo = buildStockPayload(preferredSid);
      pushCand(preferredSid, pInfo.name, "当前");
    } else if (live.currentStock && live.currentStock.secid) {
      pushCand(live.currentStock.secid, live.currentStock.name, "当前");
    }
    holds.forEach((h) => h && pushCand(h.secid || h.code, h.name || h.code, "持仓"));
    wl.forEach((w) => w && pushCand(w.secid, w.name || w.code, "自选"));

    const picksHtml = pickCandidates.length
      ? `<div class="well ios-isl-picks">
           <div class="ios-isl-picks-hd">快速勾选 / 取消（${list.length}/${ISL_MAX}）</div>
           <div class="ios-isl-chips">${pickCandidates.map((c) => {
             const on = listSet.has(c.secid);
             return `<button type="button" class="chip ios-isl-chip ${on ? "active is-picked" : ""}" data-isl-pick="${esc(c.secid)}" aria-pressed="${on ? "true" : "false"}">${on ? "● " : "◎ "}${esc(c.name)}<span class="ios-isl-chip-tag">${esc(c.tag)}</span></button>`;
           }).join("")}</div>
         </div>`
      : "";

    const html = `
      <div class="ios-isl-sheet" data-isl-sheet="control">
        <div class="ios-isl-list">${activeRowsHtml}</div>
        ${picksHtml}
        <div class="btn-row" style="margin-top:12px;">
          <button type="button" class="ios-btn" id="hzIslNextStock" style="flex:1" ${list.length >= 2 ? "" : "disabled"}>⇄ 下一只</button>
          <button type="button" class="ios-btn primary" id="hzIslSyncNow" style="flex:1" ${list.length ? "" : "disabled"}>立即同步</button>
          <button type="button" class="ios-btn ios-isl-danger" id="hzIslEndAll" style="flex:1" ${list.length ? "" : "disabled"}>全部关闭</button>
        </div>
        <div class="ios-isl-note">盘中前台实时同步，后台交易时段自动省电更新，休市零耗电，关闭即刻消失。</div>
      </div>
    `;
    window.__haoziOpenSheet(`灵动岛多票盯盘 (${list.length}/${ISL_MAX})`, html);

    const isSheetAlive = () => Boolean(document.querySelector('.ios-isl-sheet[data-isl-sheet="control"]')?.isConnected);

    document.querySelectorAll(".ios-isl-rm-btn[data-isl-rm]").forEach((btn) => {
      btn.onclick = async () => {
        if (btn.disabled) return;
        const sid = btn.dataset.islRm || "";
        if (!sid) return;
        btn.disabled = true;
        try {
          await remove(sid);
          if (isSheetAlive()) openControlSheet(preferredSid);
        } catch (e) {
          toast((e && e.message) || "移出灵动岛失败");
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
      };
    });

    document.querySelectorAll(".ios-isl-chip[data-isl-pick]").forEach((btn) => {
      btn.onclick = async () => {
        if (btn.disabled) return;
        const sid = btn.dataset.islPick || "";
        if (!sid) return;
        btn.disabled = true;
        try {
          const ok = await toggle(sid);
          if (ok && isSheetAlive()) openControlSheet(preferredSid);
        } catch (e) {
          toast((e && e.message) || "切换灵动岛标的失败");
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
      };
    });

    const nextBtn = document.getElementById("hzIslNextStock");
    if (nextBtn) {
      nextBtn.onclick = async () => {
        if (nextBtn.disabled) return;
        nextBtn.disabled = true;
        try {
          const ok = await nextStock({ silent: false });
          if (ok) _syncControlSheetActive();
        } catch (e) {
          toast((e && e.message) || "切换展示标的失败");
        } finally {
          if (nextBtn.isConnected) nextBtn.disabled = false;
        }
      };
    }

    const syncBtn = document.getElementById("hzIslSyncNow");
    if (syncBtn) {
      syncBtn.onclick = async () => {
        if (syncBtn.disabled) return;
        syncBtn.disabled = true;
        try {
          const ok = await refreshNow({ force: true, silent: false });
          if (ok) {
            toast(`已同步 ${getList().length} 只标的最新行情至灵动岛`);
            if (isSheetAlive()) openControlSheet(preferredSid);
          }
        } catch (e) {
          toast((e && e.message) || "同步灵动岛失败");
        } finally {
          if (syncBtn.isConnected) syncBtn.disabled = false;
        }
      };
    }

    const endAllBtn = document.getElementById("hzIslEndAll");
    if (endAllBtn) {
      endAllBtn.onclick = async () => {
        if (endAllBtn.disabled) return;
        endAllBtn.disabled = true;
        try {
          await clearAll();
          if (isSheetAlive()) window.__haoziCloseSheet?.();
        } catch (e) {
          toast((e && e.message) || "关闭灵动岛失败");
        } finally {
          if (endAllBtn.isConnected) endAllBtn.disabled = false;
        }
      };
    }
  }

  function _syncControlSheetActive() {
    const sheet = document.querySelector('.ios-isl-sheet[data-isl-sheet="control"]');
    if (!sheet || !sheet.isConnected) return;
    const items = sheet.querySelectorAll(".ios-isl-item");
    if (!items.length) return;
    const curIdx = (((Number(_activeIndex) || 0) % items.length) + items.length) % items.length;
    items.forEach((el, i) => {
      const isCur = i === curIdx;
      el.classList.toggle("is-showing", isCur);
      const nameEl = el.querySelector(".ios-isl-item-name");
      if (!nameEl) return;
      let tag = nameEl.querySelector(".ios-isl-cur-tag");
      if (isCur && !tag) {
        nameEl.appendChild(document.createTextNode(" "));
        tag = document.createElement("span");
        tag.className = "ios-isl-cur-tag";
        tag.textContent = "当前展示";
        nameEl.appendChild(tag);
      } else if (!isCur && tag) {
        tag.remove();
      }
    });
  }

  async function nextStock(opts) {
    const o = opts || {};
    const list = getList();
    if (list.length < 2) {
      if (!o.silent) toast(list.length ? "当前仅 1 只标的在岛上" : "灵动岛暂无盯盘标的");
      return false;
    }
    const prevIdx = _activeIndex;
    _activeIndex = ((Number(_activeIndex) || 0) + 1) % list.length;
    const res = await _pushListToNative(list, { force: true, silent: Boolean(o.silent), preferUpdate: true });
    if (res && res.ok) {
      _syncRotationTimer();
      _syncControlSheetActive();
      if (!o.silent) {
        haptic("selection");
        const cur = buildStockPayload(list[_activeIndex]);
        toast(`灵动岛切换展示：${cur.name}（${_activeIndex + 1}/${list.length}）`);
      }
      return true;
    }
    _activeIndex = prevIdx;
    return false;
  }

  const LiveIslandApi = Object.freeze({
    maxCount: ISL_MAX,
    getList,
    has,
    count,
    toggle,
    add,
    remove,
    clearAll,
    nextStock,
    refreshNow,
    syncFromQuotes,
    syncStatusFromNative,
    syncAllBadges,
    openControlSheet,
    handleHoldingsChanged,
  });

  window.HaoziLiveIsland = LiveIslandApi;
  try { _syncRotationTimer(); } catch (_) {}

  // Backward-compatible global shims
  window.__haoziSetPinnedLiveSecid = function (sid) {
    const clean = String(sid || "").trim();
    if (!clean) {
      _saveList([]);
    } else {
      const rest = getList().filter((x) => x !== clean);
      _saveList([clean].concat(rest));
    }
    syncAllBadges();
  };

  window.__haoziSyncLiveActivityFromQuotes = syncFromQuotes;

  window.__haoziHandleQuoteIslandClick = async function () {
    haptic("light");
    const live = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : {};
    const st = window.__haoziIosRangeCtx?.getState?.() || {};
    const curSid = String(st.secid || (live.currentStock && live.currentStock.secid) || "").trim();
    if (!curSid) {
      openControlSheet("");
      return;
    }
    if (!has(curSid) && count() < ISL_MAX) {
      await toggle(curSid, live.currentStock);
    } else {
      openControlSheet(curSid);
    }
  };

  /* ---------- 勾选式双向「自选股局域网同步」Sheet ---------- */
  function normalizeLanBase(raw) {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (!/^https?:\/\//i.test(s)) s = "http://" + s;
    s = s.replace(/\/+$/, "");
    try {
      const u = new URL(s);
      if (!u.port) u.port = "8765";
      return `${u.protocol}//${u.hostname}:${u.port}`;
    } catch (_) {
      return "";
    }
  }


  window.__haoziOpenLanSyncSheet = function (initialUrl) {
    if (typeof window.__haoziOpenSheet !== "function") return;
    const liveInit = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : {};
    const savedUrl = String(initialUrl || (liveInit.settings && liveInit.settings.pc_server_url) || "").trim();
    const stateLan = {
      pcBase: normalizeLanBase(savedUrl),
      pcList: [],
      phoneList: Array.isArray(liveInit.watchlist) ? liveInit.watchlist.slice() : [],
      connected: false,
      dir: "pc2phone",
      selected: new Set(),
      busy: false,
    };

    const initStatus = (window.HaoziLanAutoSync && window.HaoziLanAutoSync.getStatusText && window.HaoziLanAutoSync.getStatusText()) || "连接 Wi-Fi 后后台自动同步";
    const html = `
      <div class="ios-lan-sync-sheet" id="hzLanSyncSheetRoot">
        <div class="well" id="hzLsTopActionCard" style="padding:12px;margin-bottom:10px;">
          <button type="button" class="ios-btn primary" id="hzLsOneClickBtn" style="width:100%;min-height:44px;font-size:14.5px;font-weight:700;">⚡ 一键全部同步</button>
          <div id="hzLsWifiPill" style="margin-top:7px;font-size:12px;color:var(--hz-accent-2,var(--accent-gold,#d4af37));line-height:1.4;">${esc(initStatus)}</div>
          <div style="margin-top:3px;font-size:11.5px;color:var(--text-secondary);">同步自选差异、排序、皮肤偏好、字典与选股池 · 连接 Wi-Fi 后后台自动进行</div>
        </div>
        <div class="well" style="padding:10px 12px;">
          <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;">
            <button type="button" class="ios-btn sm" id="hzLsScanBtn" style="flex-shrink:0">秒扫电脑</button>
            <input type="text" class="ios-input" id="hzLsUrlInp" value="${esc(savedUrl)}" placeholder="192.168.x.x:8765" style="flex:1;min-width:0;min-height:38px;">
            <button type="button" class="ios-btn sm" id="hzLsConnectBtn" style="flex-shrink:0">连接</button>
          </div>
          <div id="hzLsStatus" style="font-size:12px;color:var(--text-secondary);line-height:1.45;">可点上方「一键全部同步」自动完成，或手动指定电脑端 IP 逐项勾选。</div>
        </div>
        <div id="hzLsBody" style="margin-top:10px;"></div>
      </div>
    `;
    window.__haoziOpenSheet("自选股局域网同步", html);

    const urlInp = document.getElementById("hzLsUrlInp");
    const scanBtn = document.getElementById("hzLsScanBtn");
    const connBtn = document.getElementById("hzLsConnectBtn");
    const statusEl = document.getElementById("hzLsStatus");
    const bodyEl = document.getElementById("hzLsBody");

    const normId = (x) => String((x && (x.secid || x.code)) || "").trim();

    function computeRows() {
      const pcMap = new Map(stateLan.pcList.map((x) => [normId(x), x]).filter(([k]) => k));
      const phMap = new Map(stateLan.phoneList.map((x) => [normId(x), x]).filter(([k]) => k));
      if (stateLan.dir === "pc2phone") {
        return stateLan.pcList.map((item) => {
          const sid = normId(item);
          const inBoth = phMap.has(sid);
          return { secid: sid, name: item.name || sid, group: item.group || "观察池", isDiff: !inBoth, tag: inBoth ? "两端已有" : "仅电脑有" };
        }).filter((r) => r.secid);
      }
      return stateLan.phoneList.map((item) => {
        const sid = normId(item);
        const inBoth = pcMap.has(sid);
        return { secid: sid, name: item.name || sid, group: item.group || "观察池", isDiff: !inBoth, tag: inBoth ? "两端已有" : "仅手机有" };
      }).filter((r) => r.secid);
    }

    function selectDefaults() {
      stateLan.selected.clear();
      computeRows().forEach((r) => { if (r.isDiff) stateLan.selected.add(r.secid); });
    }

    function renderSyncBody() {
      if (!bodyEl) return;
      if (!stateLan.connected) { bodyEl.innerHTML = ""; return; }
      const rows = computeRows();
      const selCnt = rows.filter((r) => stateLan.selected.has(r.secid)).length;
      const listHtml = rows.length
        ? rows.map((r) => {
            const checked = stateLan.selected.has(r.secid) ? "checked" : "";
            const badgeCls = r.isDiff ? "buy" : "neutral";
            return `
              <label class="ios-lan-row">
                <input type="checkbox" class="ios-lan-chk" data-ls-sid="${esc(r.secid)}" ${checked}>
                <span class="ios-lan-row-main">
                  <span class="ios-lan-row-name">${esc(r.name)}</span>
                  <span class="mono ios-lan-row-code">${esc(r.secid)}</span>
                </span>
                <span class="badge ${badgeCls}">${esc(r.tag)}</span>
              </label>
            `;
          }).join("")
        : `<div class="empty-box" style="padding:18px 10px;font-size:12.5px;">该侧暂无自选股</div>`;

      const actionLabel = stateLan.dir === "pc2phone"
        ? `同步已选到手机 (${selCnt})`
        : `同步已选到电脑 (${selCnt})`;

      bodyEl.innerHTML = `
        <div class="seg" id="hzLsDirSeg" role="group" aria-label="同步方向" style="margin-bottom:8px;">
          <button type="button" class="seg-btn ${stateLan.dir === "pc2phone" ? "active" : ""}" data-ls-dir="pc2phone">电脑 → 手机 (${stateLan.pcList.length})</button>
          <button type="button" class="seg-btn ${stateLan.dir === "phone2pc" ? "active" : ""}" data-ls-dir="phone2pc">手机 → 电脑 (${stateLan.phoneList.length})</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:8px;flex-wrap:wrap;">
          <div style="display:flex;gap:6px;">
            <button type="button" class="ios-btn sm" id="hzLsPickDiff">仅选差异</button>
            <button type="button" class="ios-btn sm" id="hzLsPickAll">全选</button>
            <button type="button" class="ios-btn sm" id="hzLsPickNone">清空</button>
          </div>
          <span style="font-size:12px;color:var(--text-secondary);">已选 <b>${selCnt}</b> / ${rows.length}</span>
        </div>
        <button type="button" class="ios-btn primary" id="hzLsSubmitBtn" style="width:100%;margin-bottom:8px;" ${selCnt === 0 || stateLan.busy ? "disabled" : ""}>${esc(actionLabel)}</button>
        <div class="ios-lan-list">${listHtml}</div>
      `;

      bodyEl.querySelectorAll("[data-ls-dir]").forEach((b) => {
        b.onclick = () => {
          const nextD = b.dataset.lsDir;
          if (!nextD || nextD === stateLan.dir) return;
          stateLan.dir = nextD;
          selectDefaults();
          haptic("selection");
          renderSyncBody();
        };
      });
      bodyEl.querySelectorAll(".ios-lan-chk[data-ls-sid]").forEach((chk) => {
        chk.onchange = () => {
          const sid = chk.dataset.lsSid || "";
          if (chk.checked) stateLan.selected.add(sid);
          else stateLan.selected.delete(sid);
          renderSyncBody();
        };
      });
      const bDiff = document.getElementById("hzLsPickDiff");
      const bAll = document.getElementById("hzLsPickAll");
      const bNone = document.getElementById("hzLsPickNone");
      if (bDiff) bDiff.onclick = () => { selectDefaults(); haptic("light"); renderSyncBody(); };
      if (bAll) bAll.onclick = () => { rows.forEach((r) => stateLan.selected.add(r.secid)); haptic("light"); renderSyncBody(); };
      if (bNone) bNone.onclick = () => { stateLan.selected.clear(); haptic("light"); renderSyncBody(); };

      const subBtn = document.getElementById("hzLsSubmitBtn");
      if (subBtn) {
        subBtn.onclick = async () => {
          const chosen = rows.filter((r) => stateLan.selected.has(r.secid));
          if (!chosen.length || stateLan.busy) return;
          stateLan.busy = true;
          subBtn.disabled = true;
          subBtn.textContent = "同步中…";
          let okCnt = 0;
          try {
            const apiFn = window.__haoziApi;
            if (typeof apiFn !== "function") throw new Error("本地服务正在启动，请稍后再试");
            const isPc2Phone = stateLan.dir === "pc2phone";
            const res = await apiFn("/api/lan/watchlist_sync", {
              method: "POST",
              body: JSON.stringify({
                direction: isPc2Phone ? "pc_to_ios" : "ios_to_pc",
                pc_server_url: stateLan.pcBase,
                items: chosen,
              }),
            });
            if (!res || res.ok === false) {
              throw new Error((res && res.error) || "同步请求失败");
            }
            okCnt = Number(res.synced_count ?? chosen.length) || chosen.length;
            if (isPc2Phone) {
              if (typeof window.__v1020SetLanSyncUrl === "function" && stateLan.pcBase) {
                window.__v1020SetLanSyncUrl(stateLan.pcBase, { enableProxy: false }).catch(() => {});
              }
              if (typeof window.__haoziRefreshAfterLanSync === "function") {
                await window.__haoziRefreshAfterLanSync();
              }
              if (Array.isArray(res.watchlist)) {
                stateLan.phoneList = res.watchlist.slice();
              } else {
                const freshLive = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : {};
                stateLan.phoneList = Array.isArray(freshLive.watchlist) ? freshLive.watchlist.slice() : stateLan.phoneList;
              }
              if (statusEl) statusEl.textContent = `已完成「电脑 → 手机」同步：成功写入 ${okCnt} 只自选股（已局部刷新）。`;
              toast(`已同步 ${okCnt} 只电脑自选到手机`);
            } else {
              chosen.forEach((item) => {
                if (!stateLan.pcList.some((x) => normId(x) === item.secid)) {
                  stateLan.pcList.push({ secid: item.secid, name: item.name, group: item.group });
                }
              });
              if (statusEl) statusEl.textContent = `已完成「手机 → 电脑」同步：成功推送 ${okCnt} 只自选股至电脑端。`;
              toast(`已推送 ${okCnt} 只手机自选到电脑`);
            }
            haptic("success");
            selectDefaults();
          } catch (e) {
            const msg = (e && e.message) || String(e);
            if (statusEl) statusEl.textContent = `同步中断（已成功 ${okCnt} 只）：${msg}`;
            toast(`同步失败：${msg}`);
          } finally {
            stateLan.busy = false;
            renderSyncBody();
          }
        };
      }
    }

    let connSeq = 0;
    async function connectAndLoad(opts) {
      const isRecovery = Boolean(opts && opts.fromRecovery);
      const mySeq = (opts && typeof opts._seq === "number") ? opts._seq : ++connSeq;
      const isStale = () => mySeq !== connSeq || (statusEl && !statusEl.isConnected);
      const base = normalizeLanBase(urlInp ? urlInp.value : "");
      if (!base) {
        if (statusEl) statusEl.textContent = "请输入有效的电脑端 IP:端口（如 192.168.1.8:8765）";
        return;
      }
      stateLan.pcBase = base;
      if (urlInp) urlInp.value = base;
      const setInp = document.getElementById("setPcUrl");
      if (setInp) setInp.value = base;
      if (statusEl) statusEl.textContent = isRecovery ? `已发现电脑新地址 ${base}，正在重连…` : `正在连接 ${base} 读取电脑端自选列表…`;
      try {
        const apiFn = window.__haoziApi;
        if (typeof apiFn !== "function") throw new Error("本地服务正在启动，请稍后再试");
        const snap = await apiFn("/api/lan/watchlist_preview", {
          method: "POST",
          body: JSON.stringify({ pc_server_url: base }),
        });
        if (isStale()) return;
        if (!snap || snap.ok === false) throw new Error((snap && snap.error) || "电脑端同步数据异常，请重试");
        stateLan.pcList = Array.isArray(snap.pc_watchlist) ? snap.pc_watchlist.slice() : [];
        stateLan.phoneList = Array.isArray(snap.ios_watchlist) ? snap.ios_watchlist.slice() : [];
        stateLan.connected = true;
        selectDefaults();
        if (isRecovery && typeof window.__v1020SetLanSyncUrl === "function") {
          window.__v1020SetLanSyncUrl(base, { enableProxy: false }).catch(() => {});
        }
        if (statusEl) {
          statusEl.textContent = isRecovery
            ? `已自动发现电脑新地址并重连（v${snap.pc_version || snap.version || "18"}）：电脑 ${stateLan.pcList.length} 只 / 手机 ${stateLan.phoneList.length} 只。`
            : `已连接电脑端（v${snap.pc_version || snap.version || "18"}）：电脑 ${stateLan.pcList.length} 只 / 手机 ${stateLan.phoneList.length} 只，默认已勾选差异股。`;
        }
        haptic("success");
        renderSyncBody();
      } catch (e) {
        if (isStale()) return;
        if (!isRecovery) {
          try {
            const N = window.HaoziNative;
            if (statusEl) statusEl.textContent = "原地址暂不可达，正在静默扫描电脑新 IP…";
            let peers = [];
            if (N && typeof N.discoverLanPeers === "function") {
              const r = await N.discoverLanPeers(2200);
              peers = (r && Array.isArray(r.peers)) ? r.peers : [];
            }
            if (isStale()) return;
            if (peers.length) {
              const p0 = peers[0];
              const recovered = normalizeLanBase(p0.url || (p0.ip ? `http://${p0.ip}:${p0.port || 8765}` : ""));
              if (recovered && recovered !== base) {
                if (urlInp) urlInp.value = recovered;
                await connectAndLoad({ fromRecovery: true, _seq: mySeq });
                return;
              }
            }
          } catch (_) {}
          if (isStale()) return;
        }
        stateLan.connected = false;
        if (statusEl) statusEl.textContent = `连接失败：${(e && e.message) || e}（请确认电脑端已开启且与手机同一 Wi-Fi）`;
        renderSyncBody();
      }
    }

    if (scanBtn) {
      scanBtn.onclick = async () => {
        haptic("light");
        if (statusEl) statusEl.textContent = "正在双轨扫描同一 Wi-Fi 下的电脑端…";
        try {
          const N = window.HaoziNative;
          let peers = [];
          if (N && typeof N.discoverLanPeers === "function") {
            const r = await N.discoverLanPeers(3500);
            peers = (r && Array.isArray(r.peers)) ? r.peers : [];
          } else if (typeof window.__v1020ForegroundBonjourProbe === "function") {
            const r = await window.__v1020ForegroundBonjourProbe(true);
            peers = (r && Array.isArray(r.peers)) ? r.peers : [];
          }
          if (peers.length) {
            const p0 = peers[0];
            const foundUrl = normalizeLanBase(p0.url || (p0.ip ? `http://${p0.ip}:${p0.port || 8765}` : ""));
            if (foundUrl && urlInp) {
              urlInp.value = foundUrl;
              await connectAndLoad();
              return;
            }
          }
          if (statusEl) statusEl.textContent = "未自动发现电脑端，请手动输入电脑端显示的 IP:8765 后点击连接。";
        } catch (e) {
          if (statusEl) statusEl.textContent = `扫描失败：${(e && e.message) || e}`;
        }
      };
    }
    const oneClickBtn = document.getElementById("hzLsOneClickBtn");
    const wifiPill = document.getElementById("hzLsWifiPill");
    if (oneClickBtn) {
      oneClickBtn.onclick = async () => {
        if (stateLan.busy) return;
        stateLan.busy = true;
        oneClickBtn.disabled = true;
        oneClickBtn.textContent = "正在一键同步…";
        haptic("light");
        try {
          let r = null;
          if (window.HaoziLanAutoSync && typeof window.HaoziLanAutoSync.syncAllNow === "function") {
            r = await window.HaoziLanAutoSync.syncAllNow({ forceScan: !stateLan.connected });
          }
          if (r && r.ok) {
            if (r.pcBase) {
              stateLan.pcBase = r.pcBase;
              if (urlInp) urlInp.value = r.pcBase;
            }
            const diffCnt = r.diff ? ((r.diff.toAddOnIos || []).length + (r.diff.toRemoveOnIos || []).length + (r.diff.toAddOnPc || []).length + (r.diff.toRemoveOnPc || []).length) : 0;
            if (wifiPill) wifiPill.textContent = `已完成一键同步 · ${r.pcName || "电脑端"}${diffCnt > 0 ? `（发现 ${diffCnt} 项自选差异）` : ""}`;
            if (statusEl) statusEl.textContent = `一键同步完成：自选排序与配置已对齐${r.syncedPool ? ` · 选股池 ${r.syncedPool} 只` : ""}${r.syncedDict ? ` · 字典 ${r.syncedDict} 条` : ""}${diffCnt > 0 ? `；下方已自动勾选 ${diffCnt} 项双向自选差异` : ""}。`;
            toast("一键同步完成");
            haptic("success");
            if (r.pcBase) await connectAndLoad();
          } else {
            const msg = (r && r.error) || "未发现同一 Wi-Fi 下的电脑端";
            if (wifiPill) wifiPill.textContent = msg;
            if (statusEl) statusEl.textContent = msg;
            toast(msg);
          }
        } catch (e) {
          const msg = (e && e.message) || String(e);
          if (statusEl) statusEl.textContent = `一键同步失败：${msg}`;
          toast(`同步失败：${msg}`);
        } finally {
          stateLan.busy = false;
          oneClickBtn.disabled = false;
          oneClickBtn.textContent = "⚡ 一键全部同步";
        }
      };
    }
    const _onStatusEv = (ev) => {
      if (!wifiPill || !wifiPill.isConnected) {
        window.removeEventListener("haozi:lan-sync-status", _onStatusEv);
        return;
      }
      if (ev && ev.detail && ev.detail.text) wifiPill.textContent = ev.detail.text;
    };
    window.addEventListener("haozi:lan-sync-status", _onStatusEv);
    if (connBtn) connBtn.onclick = connectAndLoad;
    if (stateLan.pcBase) connectAndLoad();
  };
})();

/* ============================================================================
   v18.5.0 iOS Theme Studio 10-Skin Unified High-Craft Palette & Day/Night Sync
   (Non-invasive runtime sync for __haoziOpenV91ThemeSheet / __haoziGetV91Theme)
   ============================================================================ */
(function initV179IosThemeStudioUpgrade() {
  if (typeof window === "undefined" || window.__v179IosThemeStudioInited) return;
  window.__v179IosThemeStudioInited = true;

  const V179_IOS_SCHEMES = [
    {
      "id": "obsidian_glass",
      "name": "深空",
      "iconName": "深空",
      "badge": "雾蓝×青瓷",
      "motionTag": "雾蓝×青瓷",
      "tag": "深空 · 雾蓝×青瓷",
      "fullTag": "深空 · 雾蓝×青瓷",
      "icoRadius": "14px",
      "darkBg": "#080a0e",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#080a0e",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#080a0e",
        "#93baff",
        "#74d3c5",
        "#2356b0"
      ],
      "bg": "linear-gradient(150deg,#12151b,#080a0e)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#080a0e",
        "card": "#12151b",
        "border": "1px solid #93baff42",
        "r": "14px",
        "c1": "#93baff",
        "c2": "#74d3c5"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #2356b042",
        "r": "14px",
        "c1": "#2356b0",
        "c2": "#006d68"
      }
    },
    {
      "id": "cyber_monolith",
      "name": "燃点",
      "iconName": "燃点",
      "badge": "朱砂×浅蓝",
      "motionTag": "朱砂×浅蓝",
      "tag": "燃点 · 朱砂×浅蓝",
      "fullTag": "燃点 · 朱砂×浅蓝",
      "icoRadius": "8px",
      "darkBg": "#090a0c",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#090a0c",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#090a0c",
        "#ff957c",
        "#91bcff",
        "#a93421"
      ],
      "bg": "linear-gradient(150deg,#141519,#090a0c)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#090a0c",
        "card": "#141519",
        "border": "1px solid #ff957c42",
        "r": "8px",
        "c1": "#ff957c",
        "c2": "#91bcff"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #a9342142",
        "r": "8px",
        "c1": "#a93421",
        "c2": "#2856a6"
      }
    },
    {
      "id": "carbon_telemetry",
      "name": "碳晶",
      "iconName": "碳晶",
      "badge": "嫩绿×雾蓝",
      "motionTag": "嫩绿×雾蓝",
      "tag": "碳晶 · 嫩绿×雾蓝",
      "fullTag": "碳晶 · 嫩绿×雾蓝",
      "icoRadius": "10px",
      "darkBg": "#090b0c",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#090b0c",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#090b0c",
        "#b6d797",
        "#9fbcfa",
        "#416923"
      ],
      "bg": "linear-gradient(150deg,#131619,#090b0c)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#090b0c",
        "card": "#131619",
        "border": "1px solid #b6d79742",
        "r": "10px",
        "c1": "#b6d797",
        "c2": "#9fbcfa"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #41692342",
        "r": "10px",
        "c1": "#416923",
        "c2": "#2d55a3"
      }
    },
    {
      "id": "titanium_synth",
      "name": "白钛",
      "iconName": "白钛",
      "badge": "银蓝×蜜柑",
      "motionTag": "银蓝×蜜柑",
      "tag": "白钛 · 银蓝×蜜柑",
      "fullTag": "白钛 · 银蓝×蜜柑",
      "icoRadius": "10px",
      "darkBg": "#080a0d",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#080a0d",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#080a0d",
        "#b6cced",
        "#f9b18b",
        "#395b87"
      ],
      "bg": "linear-gradient(150deg,#12161c,#080a0d)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#080a0d",
        "card": "#12161c",
        "border": "1px solid #b6cced42",
        "r": "10px",
        "c1": "#b6cced",
        "c2": "#f9b18b"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #395b8742",
        "r": "10px",
        "c1": "#395b87",
        "c2": "#a13e1d"
      }
    },
    {
      "id": "neon_biosphere",
      "name": "潮汐",
      "iconName": "潮汐",
      "badge": "海盐×丁香",
      "motionTag": "海盐×丁香",
      "tag": "潮汐 · 海盐×丁香",
      "fullTag": "潮汐 · 海盐×丁香",
      "icoRadius": "17px",
      "darkBg": "#060b0e",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#060b0e",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#060b0e",
        "#78d5c4",
        "#c0acff",
        "#006b60"
      ],
      "bg": "linear-gradient(150deg,#10171c,#060b0e)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#060b0e",
        "card": "#10171c",
        "border": "1px solid #78d5c442",
        "r": "17px",
        "c1": "#78d5c4",
        "c2": "#c0acff"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #006b6042",
        "r": "17px",
        "c1": "#006b60",
        "c2": "#6942ad"
      }
    },
    {
      "id": "aurora_neural",
      "name": "幻相",
      "iconName": "幻相",
      "badge": "鸢尾×冰蓝",
      "motionTag": "鸢尾×冰蓝",
      "tag": "幻相 · 鸢尾×冰蓝",
      "fullTag": "幻相 · 鸢尾×冰蓝",
      "icoRadius": "16px",
      "darkBg": "#090910",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#090910",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#090910",
        "#b9a6ff",
        "#80cee9",
        "#6342b8"
      ],
      "bg": "linear-gradient(150deg,#15151e,#090910)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#090910",
        "card": "#15151e",
        "border": "1px solid #b9a6ff42",
        "r": "16px",
        "c1": "#b9a6ff",
        "c2": "#80cee9"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #6342b842",
        "r": "16px",
        "c1": "#6342b8",
        "c2": "#086583"
      }
    },
    {
      "id": "nothing_mono",
      "name": "素影",
      "iconName": "素影",
      "badge": "雪白×绯红",
      "motionTag": "雪白×绯红",
      "tag": "素影 · 雪白×绯红",
      "fullTag": "素影 · 雪白×绯红",
      "icoRadius": "6px",
      "darkBg": "#080809",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#080809",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#080809",
        "#e2e4e8",
        "#ff8287",
        "#22262c"
      ],
      "bg": "linear-gradient(150deg,#151517,#080809)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#080809",
        "card": "#151517",
        "border": "1px solid #e2e4e842",
        "r": "6px",
        "c1": "#e2e4e8",
        "c2": "#ff8287"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #22262c42",
        "r": "6px",
        "c1": "#22262c",
        "c2": "#ae283d"
      }
    },
    {
      "id": "nordic_frost",
      "name": "冰川",
      "iconName": "冰川",
      "badge": "冰青×杏橙",
      "motionTag": "冰青×杏橙",
      "tag": "冰川 · 冰青×杏橙",
      "fullTag": "冰川 · 冰青×杏橙",
      "icoRadius": "12px",
      "darkBg": "#070b10",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#070b10",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#070b10",
        "#89d4ef",
        "#f6ba91",
        "#00617d"
      ],
      "bg": "linear-gradient(150deg,#10171f,#070b10)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#070b10",
        "card": "#10171f",
        "border": "1px solid #89d4ef42",
        "r": "12px",
        "c1": "#89d4ef",
        "c2": "#f6ba91"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #00617d42",
        "r": "12px",
        "c1": "#00617d",
        "c2": "#984615"
      }
    },
    {
      "id": "midnight_indigo",
      "name": "蓝调",
      "iconName": "蓝调",
      "badge": "蓝紫×薄荷",
      "motionTag": "蓝紫×薄荷",
      "tag": "蓝调 · 蓝紫×薄荷",
      "fullTag": "蓝调 · 蓝紫×薄荷",
      "icoRadius": "13px",
      "darkBg": "#070914",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#070914",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#070914",
        "#99adff",
        "#80ddcb",
        "#3b50be"
      ],
      "bg": "linear-gradient(150deg,#111522,#070914)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#070914",
        "card": "#111522",
        "border": "1px solid #99adff42",
        "r": "13px",
        "c1": "#99adff",
        "c2": "#80ddcb"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #3b50be42",
        "r": "13px",
        "c1": "#3b50be",
        "c2": "#006b60"
      }
    },
    {
      "id": "graphite_amber",
      "name": "余晖",
      "iconName": "余晖",
      "badge": "杏橙×青蓝",
      "motionTag": "杏橙×青蓝",
      "tag": "余晖 · 杏橙×青蓝",
      "fullTag": "余晖 · 杏橙×青蓝",
      "icoRadius": "11px",
      "darkBg": "#0b0b0e",
      "lightBg": "#f3f5f8",
      "nativeBg": {
        "dark": "#0b0b0e",
        "light": "#f3f5f8"
      },
      "swatches": [
        "#0b0b0e",
        "#f8ba88",
        "#90cada",
        "#974606"
      ],
      "bg": "linear-gradient(150deg,#18181c,#0b0b0e)",
      "bgLight": "#f3f5f8",
      "previewDark": {
        "canvas": "#0b0b0e",
        "card": "#18181c",
        "border": "1px solid #f8ba8842",
        "r": "11px",
        "c1": "#f8ba88",
        "c2": "#90cada"
      },
      "previewLight": {
        "canvas": "#f3f5f8",
        "card": "#ffffff",
        "border": "1px solid #97460642",
        "r": "11px",
        "c1": "#974606",
        "c2": "#186078"
      }
    },
  ];

  const V179_SKIN_MAP = Object.create(null);
  V179_IOS_SCHEMES.forEach((s) => { V179_SKIN_MAP[s.id] = s; });
  // [DO_NOT_DELETE] 10 套旗舰皮肤权威配置出口（供设置页皮肤选择器与 ios_app.js 共同读取）
  // [CONTRACT] 皮肤 id 必须与 ios_glass.css 中 :root[data-v91-scheme="..."] 严格一致
  window.V91_SCHEMES = V179_IOS_SCHEMES;

  function isIosLightActive() {
    const attr = document.documentElement && document.documentElement.getAttribute("data-theme");
    if (attr === "light") return true;
    if (attr === "dark") return false;
    return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
  }

  function enhanceV179StudioGrid() {
    const grid = document.getElementById("v91StudioGrid");
    if (!grid) return;
    const isLight = isIosLightActive();
    grid.querySelectorAll(".v91-studio-card[data-v91-ios-id]").forEach((card) => {
      const id = card.getAttribute("data-v91-ios-id");
      const meta = V179_SKIN_MAP[id];
      if (!meta) return;
      const pv = isLight ? meta.previewLight : meta.previewDark;
      const canvasEl = card.querySelector(".v91-mini-canvas");
      const miniCardEl = card.querySelector(".v91-mini-card");
      const lines = card.querySelectorAll(".v91-mini-line");
      const dotWrap = card.querySelector(".v91-dual-dot");
      const nameEl = card.querySelector(".v91-studio-name");
      const tagEl = card.querySelector(".v91-motion-tag");
      if (canvasEl) canvasEl.style.background = pv.canvas;
      if (miniCardEl) {
        miniCardEl.style.background = pv.card;
        miniCardEl.style.borderRadius = pv.r;
        miniCardEl.style.border = pv.border;
        miniCardEl.style.removeProperty("clip-path");
      }
      if (lines[0]) lines[0].style.background = pv.c1;
      if (lines[1]) lines[1].style.background = pv.c2;
      if (dotWrap) {
        dotWrap.style.gap = "2px";
        dotWrap.style.padding = "2px 4px";
        dotWrap.setAttribute("title", "夜底 / 主色 / 撞色 / 日强调");
        dotWrap.innerHTML = meta.swatches.map((c) => `<i style="width:6px;height:6px;background:${c};box-shadow:inset 0 0 0 0.5px rgba(128,128,128,0.34)"></i>`).join("");
      }
      if (nameEl && meta.name) {
        nameEl.textContent = meta.name;
      }
      if (tagEl) {
        tagEl.textContent = meta.motionTag;
        tagEl.setAttribute("title", meta.fullTag);
      }
    });
  }

  function bindV179IosThemeStudio() {
    if (!window.V91_IOS_NATIVE_BG_MAP || typeof window.V91_IOS_NATIVE_BG_MAP !== "object") {
      window.V91_IOS_NATIVE_BG_MAP = {};
    }
    V179_IOS_SCHEMES.forEach((s) => {
      window.V91_IOS_NATIVE_BG_MAP[s.id] = { dark: s.nativeBg.dark, light: s.nativeBg.light };
    });
    if (typeof window.__haoziGetV91Theme === "function" && !window.__haoziGetV91Theme.__v179Wrapped) {
      const origGet = window.__haoziGetV91Theme;
      const wrappedGet = function () {
        const res = origGet.apply(this, arguments);
        const meta = res && V179_SKIN_MAP[res.id];
        if (!meta) return res;
        return Object.assign({}, res, {
          name: meta.name,
          badge: meta.badge,
          motionTag: meta.motionTag,
          fullTag: meta.fullTag,
          swatches: meta.swatches.slice(),
          previewDark: meta.previewDark,
          previewLight: meta.previewLight,
        });
      };
      wrappedGet.__v179Wrapped = true;
      window.__haoziGetV91Theme = wrappedGet;
    }
    if (typeof window.__haoziOpenV91ThemeSheet === "function" && !window.__haoziOpenV91ThemeSheet.__v179Wrapped) {
      const origOpen = window.__haoziOpenV91ThemeSheet;
      const wrappedOpen = function () {
        const out = origOpen.apply(this, arguments);
        enhanceV179StudioGrid();
        const sb = document.getElementById("sheetBody");
        if (sb && !sb.__v179StudioBound) {
          sb.__v179StudioBound = true;
          sb.addEventListener("click", (e) => {
            if (e.target && e.target.closest("button[data-v91-mode]")) {
              setTimeout(enhanceV179StudioGrid, 0);
            }
          });
        }
        return out;
      };
      wrappedOpen.__v179Wrapped = true;
      window.__haoziOpenV91ThemeSheet = wrappedOpen;
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindV179IosThemeStudio);
  } else {
    bindV179IosThemeStudio();
  }
  setTimeout(bindV179IosThemeStudio, 0);

  // v18.5.0: Exact date-verified trade bar index resolver + Daily K-Line Trade Strategy Sheet
  function resolveTradeBarIdx(bars, dateToIdx, rawIdx, rawDate) {
    if (!Array.isArray(bars) || !bars.length) return -1;
    const normD = String(rawDate || "").slice(0, 10);
    if (rawIdx !== null && rawIdx !== undefined && rawIdx !== "" && typeof rawIdx !== "boolean") {
      const p = Number(rawIdx);
      if (Number.isInteger(p) && p >= 0 && p < bars.length) {
        const bD = String((bars[p] && bars[p].date) || "").slice(0, 10);
        if (!normD || bD === normD) return p;
      }
    }
    if (normD && dateToIdx && typeof dateToIdx.has === "function" && dateToIdx.has(normD)) {
      return dateToIdx.get(normD);
    }
    if (normD) {
      for (let i = 0; i < bars.length; i += 1) {
        if (String((bars[i] && bars[i].date) || "").slice(0, 10) === normD) return i;
      }
      const targetMs = Date.parse(normD);
      if (Number.isFinite(targetMs)) {
        let bestIdx = -1;
        let bestDiff = Infinity;
        for (let i = 0; i < bars.length; i += 1) {
          const bMs = Date.parse(String((bars[i] && bars[i].date) || "").slice(0, 10));
          if (!Number.isFinite(bMs)) continue;
          const diffDays = (bMs - targetMs) / 86400000;
          if (diffDays >= 0 && diffDays <= 4 && diffDays < bestDiff) {
            bestDiff = diffDays;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) return bestIdx;
        for (let i = 0; i < bars.length; i += 1) {
          const bMs = Date.parse(String((bars[i] && bars[i].date) || "").slice(0, 10));
          if (!Number.isFinite(bMs)) continue;
          const absDays = Math.abs((bMs - targetMs) / 86400000);
          if (absDays <= 3 && absDays < bestDiff) {
            bestDiff = absDays;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0) return bestIdx;
      }
    }
    return -1;
  }

  function showTradeStrategySheet(trade, side, analysisData, onHighlight) {
    if (!trade) return;
    const old = document.getElementById("iosTradeStrategySheet");
    if (old) old.remove();
    const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const a = analysisData || {};
    const dec = Number((a.meta && a.meta.decimals) != null ? a.meta.decimals : 2);
    const fmtP = (v) => { if (v == null || !Number.isFinite(Number(v))) return "--"; const n = Number(v), an = Math.abs(n); const d = (an > 0 && an < 0.01) ? 6 : ((an > 0 && an < 1) ? 4 : dec); return n.toFixed(d); };
    const retVal = Number(trade.net_return_pct || 0);
    const retTxt = Number.isFinite(retVal) ? `${retVal > 0 ? "+" : ""}${retVal.toFixed(2)}%` : "--";
    const retCls = retVal > 0 ? "c-up" : (retVal < 0 ? "c-down" : "");
    const isBuy = side === "buy";
    const isHold = side === "holding" || Boolean(trade.forced);
    const badgeCls = isBuy ? "buy" : (isHold ? "hold" : "sell");
    const badgeTxt = isBuy ? "买点" : (isHold ? "持仓中" : "卖点");
    const titleTxt = isBuy ? "买入策略记录" : (isHold ? "当前持仓策略记录" : "卖出策略记录");
    const symName = (a.meta && a.meta.name) || (a.quote && a.quote.name) || (a.meta && a.meta.secid) || "当前标的";
    const modeName = a.mode_label || (a.latest && a.latest.strategy_name) || (a.mode === "s1_vol_tgt" ? "双核驭波" : (a.mode || "双核驭波"));
    const entryReason = trade.entry_reason || trade.signal_reason || trade.regime_label || "量价与趋势结构共振触发买入信号";
    const exitReason = isHold ? "当前仍处于策略持仓追踪期，未触发止损/止盈平仓" : (trade.exit_reason || "触发策略离场/止盈止损条件");
    const hDays = (trade.hold_days != null && Number.isFinite(Number(trade.hold_days))) ? `${Number(trade.hold_days)} 天` : "--";
    const wrap = document.createElement("div");
    wrap.id = "iosTradeStrategySheet";
    wrap.className = "ios-tsm-backdrop";
    wrap.innerHTML = `
      <div class="ios-tsm-sheet" role="dialog" aria-modal="true">
        <div class="ios-tsm-hd">
          <div>
            <div class="ios-tsm-title"><span class="badge ${badgeCls}">${badgeTxt}</span><span>${esc(titleTxt)}</span></div>
            <div class="ios-tsm-sub">${esc(symName)} · ${esc(modeName)}</div>
          </div>
          <button type="button" class="ios-tsm-close" aria-label="关闭">✕</button>
        </div>
        <div class="ios-tsm-grid">
          <div class="ios-tsm-kv"><span>买入日期 / 价格</span><b class="mono">${esc(trade.entry_date || "--")} · ${fmtP(trade.entry_price)}</b></div>
          <div class="ios-tsm-kv"><span>${isHold ? "参考日期 / 现价" : "卖出日期 / 价格"}</span><b class="mono">${esc(trade.exit_date || "--")} · ${fmtP(trade.exit_price)}</b></div>
          <div class="ios-tsm-kv"><span>净收益率</span><b class="mono ${retCls}">${retTxt}</b></div>
          <div class="ios-tsm-kv"><span>持仓天数</span><b class="mono">${esc(hDays)}</b></div>
        </div>
        <div class="ios-tsm-note">
          <div><b>建仓依据：</b>${esc(entryReason)}</div>
          <div><b>${isHold ? "持仓状态：" : "离场依据："}</b>${esc(exitReason)}</div>
        </div>
        <div class="ios-tsm-foot">
          ${typeof onHighlight === "function" ? `<button type="button" class="ios-btn sm" data-ios-tsm-hl="1">高亮该笔区间</button>` : ""}
          <button type="button" class="ios-btn sm primary" data-ios-tsm-ok="1">知道了</button>
        </div>
      </div>`;
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap || e.target.closest(".ios-tsm-close") || e.target.closest("[data-ios-tsm-ok]")) {
        wrap.remove();
      } else if (e.target.closest("[data-ios-tsm-hl]") && typeof onHighlight === "function") {
        wrap.remove();
        onHighlight();
      }
    });
    document.body.appendChild(wrap);
  }
  window.HaoziTradeKLineHelper = { resolveTradeBarIdx, showTradeStrategySheet };

})();

/* ==================== v18.5.0: iOS Web <-> SwiftUI Native Chrome Zero-Seam Bridge ==================== */
function initV182NativeChromeBridge() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (window.__haoziV182NativeChromeBridgeInited) return;
  window.__haoziV182NativeChromeBridgeInited = true;

  let _rafId = 0;
  let _lastSentJson = "";

  function safeLsGet(key) {
    try { return window.localStorage ? window.localStorage.getItem(key) : null; } catch (_) { return null; }
  }

  function safeLsSet(key, val) {
    try { if (window.localStorage) window.localStorage.setItem(key, val); } catch (_) {}
  }

  function readNativeChromeState() {
    const html = document.documentElement;
    const body = document.body;
    const activeTabEl = document.querySelector("#iosTabbar .ftab.active[data-tab]");
    const tab = (activeTabEl && activeTabEl.getAttribute("data-tab")) || "pool";
    const landscape = Boolean(body && body.classList.contains("v980-landscape-chart"));
    const sheetOpen = Boolean(
      document.querySelector(".sheet-backdrop.open") ||
      document.querySelector(".app-root.sheet-active") ||
      document.querySelector(".app-root.kbd-open")
    );
    const skin = (html && html.getAttribute("data-v91-scheme")) || safeLsGet("hz_v91_scheme") || "obsidian_glass";
    const themeAttr = html && html.getAttribute("data-theme");
    const theme = (themeAttr === "dark" || themeAttr === "light")
      ? themeAttr
      : (safeLsGet("hz_theme") || "auto");
    const oled = Boolean(html && html.classList.contains("v1020-oled-black"));
    const privacy = Boolean(
      body && (body.classList.contains("v960-privacy-on") || body.classList.contains("v960-privacy-masked"))
    );
    return { tab, landscape, sheetOpen, skin, theme, oled, privacy };
  }

  function pushNativeChromeState(force) {
    try {
      const payload = readNativeChromeState();
      const serialized = JSON.stringify(payload);
      if (!force && serialized === _lastSentJson) return payload;
      _lastSentJson = serialized;
      const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.haoziNative;
      if (handler && typeof handler.postMessage === "function") {
        handler.postMessage({
          callId: 0,
          action: "syncNativeChrome",
          payload,
        });
      }
      return payload;
    } catch (_) {
      return null;
    }
  }

  function scheduleNativeChromePush(force) {
    if (force) _lastSentJson = "";
    if (_rafId) return;
    const raf = typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame.bind(window)
      : (fn) => setTimeout(fn, 16);
    _rafId = raf(() => {
      _rafId = 0;
      pushNativeChromeState(Boolean(force));
    });
  }

  function inferSecidFromCode(raw) {
    const q = String(raw || "").trim();
    if (!q) return "";
    if (q.includes(".")) return q;
    if (/^\d{6}$/.test(q)) {
      if (q.startsWith("6") || q.startsWith("5")) return "1." + q;
      return "0." + q;
    }
    return "";
  }

  function openTargetSecid(secid) {
    const sid = String(secid || "").trim();
    if (!sid) return false;
    if (typeof window.__haoziSelectStock === "function") {
      window.__haoziSelectStock(sid);
      return true;
    }
    if (typeof window.__haoziOpenStockInQuote === "function") {
      window.__haoziOpenStockInQuote(sid);
      return true;
    }
    return false;
  }

  function fillSearchBoxAndTrigger(q) {
    const directInput = document.getElementById("iosSearchInput") || document.getElementById("searchInput");
    if (directInput) {
      directInput.value = q;
      directInput.dispatchEvent(new Event("input", { bubbles: true }));
      directInput.dispatchEvent(new Event("change", { bubbles: true }));
      const btn = document.getElementById("btnSearch");
      if (btn && directInput.id === "iosSearchInput") btn.click();
      return true;
    }
    const btnSearch = document.getElementById("btnSearch");
    if (btnSearch) {
      btnSearch.click();
      setTimeout(() => {
        const inp = document.getElementById("iosSearchInput") || document.getElementById("searchInput");
        if (inp) {
          inp.value = q;
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
        }
        scheduleNativeChromePush(true);
      }, 60);
      return true;
    }
    return false;
  }

  function selectTab(tab, opts) {
    const target = String(tab || "").trim();
    if (!target) return false;
    const buttons = document.querySelectorAll("#iosTabbar .ftab[data-tab]");
    let matched = null;
    for (let i = 0; i < buttons.length; i++) {
      if (buttons[i].getAttribute("data-tab") === target) {
        matched = buttons[i];
        break;
      }
    }
    if (!matched) return false;
    const isProg = Boolean(opts && opts.programmatic);
    if (!isProg || !matched.classList.contains("active")) {
      matched.click();
    }
    pushNativeChromeState(true);
    scheduleNativeChromePush(true);
    return true;
  }

  async function searchOrOpen(query) {
    const q = String(query || "").trim();
    selectTab("quote", { programmatic: true });
    if (!q) return false;

    if (q.includes(".")) {
      const opened = openTargetSecid(q);
      pushNativeChromeState(true);
      return opened;
    }

    if (typeof window.__haoziApi === "function") {
      try {
        const res = await window.__haoziApi("/api/search?q=" + encodeURIComponent(q));
        const list = (res && (res.items || res.results)) || [];
        if (Array.isArray(list) && list.length > 0 && list[0] && list[0].secid) {
          const opened = openTargetSecid(list[0].secid);
          pushNativeChromeState(true);
          if (opened) return true;
        }
      } catch (_) {}
    }

    const guessed = inferSecidFromCode(q);
    if (guessed && openTargetSecid(guessed)) {
      pushNativeChromeState(true);
      return true;
    }

    const filled = fillSearchBoxAndTrigger(q);
    scheduleNativeChromePush(true);
    return filled;
  }

  function applyAppearance(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const html = document.documentElement;
    const body = document.body;

    const hasSkin = typeof o.skin === "string" && o.skin.trim().length > 0;
    const hasTheme = o.theme === "dark" || o.theme === "light" || o.theme === "auto";

    if (hasSkin) {
      const skinId = o.skin.trim();
      const modeArg = hasTheme ? o.theme : undefined;
      if (typeof window.__haoziApplyV91Theme === "function") {
        window.__haoziApplyV91Theme(skinId, modeArg);
      } else if (typeof window.__haoziApplyV91Scheme === "function") {
        window.__haoziApplyV91Scheme(skinId, modeArg);
      } else {
        if (html) {
          if (!o.silent && !o.previewOnly) {
            html.setAttribute("data-v184-switching", "1");
            clearTimeout(window.__v184ModSwitchTimer);
            window.__v184ModSwitchTimer = setTimeout(() => html.removeAttribute("data-v184-switching"), 340);
          }
          html.setAttribute("data-v91-scheme", skinId);
          if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") { try { window.HaoziChroma.syncFromDom(true); } catch (_) {} }
        }
        safeLsSet("hz_v91_scheme", skinId);
      }
    }

    if (hasTheme && !hasSkin) {
      if (typeof window.__haoziApplyV91Scheme === "function") {
        const curSkin = (html && html.getAttribute("data-v91-scheme")) || safeLsGet("hz_v91_scheme") || "obsidian_glass";
        window.__haoziApplyV91Scheme(curSkin, o.theme);
      } else {
        if (html) {
          if (o.theme === "auto") html.removeAttribute("data-theme");
          else html.setAttribute("data-theme", o.theme);
        }
        safeLsSet("hz_theme", o.theme);
        if (typeof window.__haoziSyncThemeState === "function") window.__haoziSyncThemeState(o.theme);
      }
    } else if (hasTheme && hasSkin && typeof window.__haoziApplyV91Theme !== "function" && typeof window.__haoziApplyV91Scheme !== "function") {
      if (html) {
        if (o.theme === "auto") html.removeAttribute("data-theme");
        else html.setAttribute("data-theme", o.theme);
      }
      safeLsSet("hz_theme", o.theme);
      if (typeof window.__haoziSyncThemeState === "function") window.__haoziSyncThemeState(o.theme);
    }

    if (typeof o.oled === "boolean") {
      if (typeof window.__v1020ToggleOledBlack === "function") {
        window.__v1020ToggleOledBlack(o.oled);
      } else {
        if (html) html.classList.toggle("v1020-oled-black", o.oled);
        if (body) body.classList.toggle("v1020-oled-black", o.oled);
        safeLsSet("haozi_v1020_oled_black", o.oled ? "1" : "0");
      }
    }

    if (typeof o.privacy === "boolean") {
      const flag = o.privacy;
      if (body) {
        body.classList.toggle("v960-privacy-on", flag);
        body.classList.toggle("v960-privacy-masked", flag);
      }
      safeLsSet("haozi_v960_privacy_mask", flag ? "1" : "0");
      try { if (typeof window.__v1020SyncManagedPrefs === "function") window.__v1020SyncManagedPrefs(); } catch (_) {}
      try { if (window.HaoziNative && typeof window.HaoziNative.storageSet === "function") window.HaoziNative.storageSet("haozi_v960_privacy_mask", flag ? "1" : "0"); } catch (_) {}
    }

    pushNativeChromeState(true);
    scheduleNativeChromePush(true);
    return readNativeChromeState();
  }

  function refreshCurrent() {
    const btn = document.getElementById("btnRefresh");
    if (btn) {
      btn.click();
      scheduleNativeChromePush(false);
      return true;
    }
    if (typeof window.__haoziOnForeground === "function") {
      window.__haoziOnForeground();
      scheduleNativeChromePush(false);
      return true;
    }
    return false;
  }

  function openIslandSheet() {
    if (window.HaoziIosModules && window.HaoziIosModules.island && typeof window.HaoziIosModules.island.openControlSheet === "function") {
      window.HaoziIosModules.island.openControlSheet();
      scheduleNativeChromePush(true);
      return true;
    }
    if (window.HaoziLiveIsland && typeof window.HaoziLiveIsland.openControlSheet === "function") {
      window.HaoziLiveIsland.openControlSheet();
      scheduleNativeChromePush(true);
      return true;
    }
    return false;
  }

  function openSettingsSheet() {
    try {
      if (typeof window.__haoziCloseSheet === "function") {
        window.__haoziCloseSheet();
      }
    } catch (_) {}
    const btn = document.getElementById("btnSettings") || document.querySelector("[data-open-settings]");
    if (btn && typeof btn.click === "function") {
      btn.click();
      scheduleNativeChromePush(true);
      return true;
    }
    if (typeof window.__haoziOpenSettingsSheet === "function") {
      window.__haoziOpenSettingsSheet();
      scheduleNativeChromePush(true);
      return true;
    }
    if (typeof window.openSettingsSheet === "function") {
      window.openSettingsSheet();
      scheduleNativeChromePush(true);
      return true;
    }
    return false;
  }

  function wrapSheetHooks() {
    if (typeof window.__haoziOpenSheet === "function" && !window.__haoziOpenSheet.__v182Wrapped) {
      const origOpen = window.__haoziOpenSheet;
      const wrappedOpen = function () {
        const res = origOpen.apply(this, arguments);
        scheduleNativeChromePush(true);
        return res;
      };
      wrappedOpen.__v182Wrapped = true;
      window.__haoziOpenSheet = wrappedOpen;
    }
    if (typeof window.__haoziCloseSheet === "function" && !window.__haoziCloseSheet.__v182Wrapped) {
      const origClose = window.__haoziCloseSheet;
      const wrappedClose = function () {
        const res = origClose.apply(this, arguments);
        scheduleNativeChromePush(true);
        return res;
      };
      wrappedClose.__v182Wrapped = true;
      window.__haoziCloseSheet = wrappedClose;
    }
  }

  function attachListeners() {
    const tabbar = document.getElementById("iosTabbar");
    if (tabbar && !tabbar.__v182ChromeBound) {
      tabbar.__v182ChromeBound = true;
      tabbar.addEventListener("click", (e) => {
        if (e.target && e.target.closest(".ftab")) {
          scheduleNativeChromePush(false);
        }
      }, true);
    }

    document.addEventListener("click", (e) => {
      if (e.target && e.target.closest("#iosTabbar .ftab, .sheet-backdrop, [data-close-sheet], .sheet-close, #btnSearch, #btnTheme, #btnPrivacy")) {
        scheduleNativeChromePush(false);
      }
    }, true);

    window.addEventListener("haozi:tab-change", () => scheduleNativeChromePush(false));
    window.addEventListener("haozi:chrome-sync", () => scheduleNativeChromePush(true));
    window.addEventListener("orientationchange", () => {
      scheduleNativeChromePush(false);
      setTimeout(() => {
        if (typeof window.__haoziRedrawActiveCharts === "function") window.__haoziRedrawActiveCharts();
      }, 220);
      setTimeout(() => {
        if (typeof window.__haoziRedrawActiveCharts === "function") window.__haoziRedrawActiveCharts();
      }, 560);
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) scheduleNativeChromePush(true);
    });

    if (window.HaoziEventBus && typeof window.HaoziEventBus.on === "function") {
      try {
        window.HaoziEventBus.on("theme:changed", () => scheduleNativeChromePush(false));
        window.HaoziEventBus.on("tab:changed", () => scheduleNativeChromePush(false));
        window.HaoziEventBus.on("sheet:changed", () => scheduleNativeChromePush(false));
      } catch (_) {}
    }

    if (typeof MutationObserver === "function") {
      if (document.documentElement) {
        const htmlObs = new MutationObserver(() => scheduleNativeChromePush(false));
        htmlObs.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-v91-scheme", "data-theme", "class"],
          subtree: false,
        });
      }
      if (document.body) {
        const bodyObs = new MutationObserver(() => scheduleNativeChromePush(false));
        bodyObs.observe(document.body, {
          attributes: true,
          attributeFilter: ["class"],
          subtree: false,
        });
      }
      const _chromeNodeTargets = [
        document.getElementById("sheetBackdrop"),
        document.getElementById("appRoot"),
        ...Array.from(document.querySelectorAll("#iosTabbar .ftab")),
      ].filter(Boolean);
      if (_chromeNodeTargets.length) {
        const nodeObs = new MutationObserver(() => scheduleNativeChromePush(false));
        _chromeNodeTargets.forEach((el) => {
          nodeObs.observe(el, { attributes: true, attributeFilter: ["class"], subtree: false });
        });
      }
    }

    wrapSheetHooks();
    setTimeout(wrapSheetHooks, 0);
    pushNativeChromeState(true);
  }

  window.__haoziNativeUI = Object.freeze({
    selectTab,
    searchOrOpen,
    applyAppearance,
    refreshCurrent,
    openIslandSheet,
    openSettingsSheet,
    getState: readNativeChromeState,
    pushState: () => pushNativeChromeState(true),
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachListeners, { once: true });
  } else {
    attachListeners();
  }
}

initV182NativeChromeBridge();


/* === v18.5.0 Campaign I: Smart UX (Crypto 4-Metric Adaptive Bar & Last-Symbol Persistence) === */
(function initHaoziSmartUx() {
  if (typeof window === "undefined") return;
  const LAST_SECID_KEY = "hz_last_secid";
  const RECENT_KEY = "hz_recent_stocks";
  const SECID_RE = /^(?:\d+|crypto)\.[A-Za-z0-9._-]+$/i;

  function isValidSecid(raw) {
    return typeof raw === "string" && SECID_RE.test(raw.trim());
  }

  function getLastSecid() {
    try {
      const saved = localStorage.getItem(LAST_SECID_KEY);
      if (isValidSecid(saved)) return saved.trim();
    } catch (_) {}
    try {
      const raw = localStorage.getItem(RECENT_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr[0] && isValidSecid(arr[0].secid)) return arr[0].secid.trim();
      }
    } catch (_) {}
    return "";
  }

  function saveLastSecid(secid) {
    if (!isValidSecid(secid)) return;
    try { localStorage.setItem(LAST_SECID_KEY, secid.trim()); } catch (_) {}
  }

  function toFin(v) {
    if (v === null || v === undefined || typeof v === "boolean") return null;
    if (typeof v === "string" && v.trim() === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function pick(a, b) {
    const x = toFin(a);
    return x !== null ? x : toFin(b);
  }

  function fmtRawAmt(rawAmt, sym) {
    const a = toFin(rawAmt);
    if (a === null || a <= 0) return "--";
    const yi = a / 1e8;
    if (yi >= 10000) return `${sym}${(yi / 10000).toFixed(2)}万亿`;
    if (yi >= 1) return `${sym}${yi.toFixed(2)}亿`;
    if (a >= 1e4) return `${sym}${(a / 1e4).toFixed(a >= 1e6 ? 0 : 1)}万`;
    return `${sym}${a.toFixed(0)}`;
  }

  function fmtCryptoVol(v, coin) {
    const n = toFin(v);
    if (n === null || n <= 0) return "--";
    const u = coin ? ` ${coin}` : "";
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿${u}`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(2)}万${u}`;
    if (n >= 100) return `${n.toFixed(1)}${u}`;
    return `${n.toFixed(n < 1 ? 4 : 2)}${u}`;
  }

  function fmtAdaptivePx(v, sym) {
    const n = toFin(v);
    if (n === null || n <= 0) return "--";
    const dec = n < 0.0001 ? 8 : (n < 0.001 ? 7 : (n < 0.01 ? 6 : (n < 0.1 ? 5 : (n < 1 ? 4 : (n < 100 ? 3 : 2)))));
    return `${sym}${n.toFixed(dec)}`;
  }

  function buildFundBarItems(st, h) {
    const f = (st && st.fundamentals) || {};
    const a = (st && st.analysis) || {};
    const meta = a.meta || {};
    const q = a.quote || {};
    const bars = Array.isArray(a.bars) ? a.bars : [];
    const lastBar = bars.length ? bars[bars.length - 1] : {};
    const sid = String((st && st.secid) || meta.secid || "");
    const at = String(meta.asset_type || "").toLowerCase();
    const isCrypto = /^crypto\./i.test(sid) || at === "crypto" || String(meta.region || "").toUpperCase() === "CRYPTO";
    const isIdx = at === "index";
    if (at === "otc_fund" || /^of\./i.test(sid)) return [];
    const isFundOrBond = at === "fund" || at === "bond";
    const cur = isCrypto ? "$" : (h && typeof h.currencySym === "function" ? h.currencySym(meta.region || q.currency, sid) : "¥");

    const qHi = pick(q.high, lastBar.high);
    const qLo = pick(q.low, lastBar.low);
    const qPrev = pick(q.prev_close, q.open != null ? q.open : lastBar.open);
    const qPx = pick(q.price, lastBar.close);
    const calcAmp = (qHi !== null && qLo !== null && qPrev !== null && qPrev > 0 && qHi >= qLo)
      ? ((qHi - qLo) / qPrev) * 100 : null;
    const amp = pick(f.amplitude, pick(q.amplitude, calcAmp));

    if (isCrypto) {
      const coin = String(meta.code || (sid.includes(".") ? sid.split(".")[1] : "")).toUpperCase();
      const rawAmt = pick(q.amount, f.amount_yi != null ? Number(f.amount_yi) * 1e8 : lastBar.amount);
      const rawVol = pick(q.volume, lastBar.volume);
      const vwap = (rawAmt !== null && rawAmt > 0 && rawVol !== null && rawVol > 0) ? (rawAmt / rawVol) : null;
      const posPct = (qHi !== null && qLo !== null && qPx !== null && qHi > qLo)
        ? Math.max(0, Math.min(100, ((qPx - qLo) / (qHi - qLo)) * 100)) : null;
      const fourth = vwap !== null
        ? { id: "fundAmplitude", k: "24H均价", v: fmtAdaptivePx(vwap, "$") }
        : (posPct !== null ? { id: "fundAmplitude", k: "24H区间位", v: `${posPct.toFixed(0)}%` } : null);
      return [
        { id: "fundTotalCap", k: "24H成交额", v: fmtRawAmt(rawAmt, "$") },
        { id: "fundPeTtm", k: "24H振幅", v: amp !== null ? `${amp.toFixed(2)}%` : "--" },
        { id: "fundTurnover", k: "24H成交量", v: fmtCryptoVol(rawVol, coin) },
        fourth,
      ].filter((it) => it && it.v && it.v !== "--");
    }

    const fmtCapYi = (h && typeof h.fmtCapYi === "function") ? h.fmtCapYi : (() => "--");
    const fmtPeTtm = (h && typeof h.fmtPeTtm === "function") ? h.fmtPeTtm : (() => "--");
    const to = isIdx ? null : pick(f.turnover, f.turnover_rate, q.turnover, q.turnover_rate);

    if (isIdx || isFundOrBond) {
      const rawAmt = f.amount_yi != null && toFin(f.amount_yi) > 0 ? Number(f.amount_yi) * 1e8 : pick(q.amount, lastBar.amount);
      const posPct = (qHi !== null && qLo !== null && qPx !== null && qHi > qLo)
        ? Math.max(0, Math.min(100, ((qPx - qLo) / (qHi - qLo)) * 100)) : null;
      return [
        { id: "fundTotalCap", k: "成交额", v: fmtRawAmt(rawAmt, cur) },
        { id: "fundTurnover", k: "换手率", v: to !== null ? `${to.toFixed(2)}%` : "--" },
        { id: "fundAmplitude", k: "振幅", v: amp !== null ? `${amp.toFixed(2)}%` : "--" },
        posPct !== null ? { id: "fundPeTtm", k: "日内区间", v: `${posPct.toFixed(0)}%` } : null,
      ].filter((it) => it && it.v && it.v !== "--");
    }

    return [
      { id: "fundTotalCap", k: "总市值", v: fmtCapYi(pick(f.total_cap_yi, q.total_cap_yi), cur) },
      { id: "fundPeTtm", k: "市盈率", v: fmtPeTtm(pick(f.pe_ttm, q.pe_ttm)) },
      { id: "fundTurnover", k: "换手率", v: to !== null ? `${to.toFixed(2)}%` : "--" },
      { id: "fundAmplitude", k: "振幅", v: amp !== null ? `${amp.toFixed(2)}%` : "--" },
    ];
  }

  function renderFundBarInner(items, esc) {
    const e = typeof esc === "function" ? esc : (s) => String(s ?? "");
    return items.map((it) => `<div class="fund-item"><div class="fund-k">${e(it.k)}</div><div class="fund-v" id="${e(it.id)}">${e(it.v)}</div></div>`).join("");
  }

  function renderFundBarHtml(st, h) {
    const items = buildFundBarItems(st, h);
    if (!items.length) return `<div class="fund-bar" id="heroFundBar" data-cols="0" hidden></div>`;
    return `<div class="fund-bar" id="heroFundBar" data-cols="${Math.min(4, items.length)}">${renderFundBarInner(items, h && h.escHtml)}</div>`;
  }

  function updateFundBarDom(st, h) {
    const bar = document.getElementById("heroFundBar");
    if (!bar) return;
    const items = buildFundBarItems(st, h);
    if (!items.length) {
      bar.hidden = true;
      bar.setAttribute("data-cols", "0");
      bar.innerHTML = "";
      return;
    }
    bar.hidden = false;
    bar.setAttribute("data-cols", String(Math.min(4, items.length)));
    bar.innerHTML = renderFundBarInner(items, h && h.escHtml);
    try {
      const vals = bar.querySelectorAll(".fund-v");
      vals.forEach((el) => {
        if (el.textContent && el.textContent.trim() !== "--") {
          el.classList.remove("hz-pop");
          void el.offsetWidth;
          el.classList.add("hz-pop");
        }
      });
    } catch (_) {}
  }

  function _orderedWatchlist(liveState) {
    const raw = (liveState && Array.isArray(liveState.watchlist)) ? liveState.watchlist : [];
    const list = raw.filter((x) => x && x.secid);
    const pinned = list.filter((x) => x.pinned);
    const rest = list.filter((x) => !x.pinned);
    return pinned.concat(rest);
  }

  function _secidKey(raw) {
    try {
      if (window.HaoziQuoteStore && typeof window.HaoziQuoteStore.normSecid === "function") {
        return String(window.HaoziQuoteStore.normSecid(raw) || "").toUpperCase();
      }
    } catch (_) {}
    return String(raw || "").trim().toUpperCase();
  }

  function renderWatchStepperHtml(liveState) {
    const list = _orderedWatchlist(liveState);
    if (list.length < 2) return "";
    const cur = _secidKey(liveState && liveState.secid);
    const idx = list.findIndex((x) => _secidKey(x.secid) === cur);
    const posTxt = idx >= 0 ? `${idx + 1}/${list.length}` : `-/${list.length}`;
    return `<div class="hz-wl-stepper" role="group" aria-label="自选股单手切换"><button type="button" class="ios-btn sm hz-wl-step-btn" data-hz-wl-step="-1" aria-label="上一只自选">‹</button><span class="hz-wl-step-pos mono">${posTxt}</span><button type="button" class="ios-btn sm hz-wl-step-btn" data-hz-wl-step="1" aria-label="下一只自选">›</button></div>`;
  }

  function stepWatchlist(dir) {
    const live = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : null;
    const list = _orderedWatchlist(live);
    if (list.length < 2) return;
    const cur = _secidKey(live && live.secid);
    const idx = list.findIndex((x) => _secidKey(x.secid) === cur);
    const delta = Number(dir) < 0 ? -1 : 1;
    const nextIdx = idx < 0 ? (delta < 0 ? list.length - 1 : 0) : (idx + delta + list.length) % list.length;
    const next = list[nextIdx];
    if (!next || !next.secid) return;
    try { if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") window.HaoziNative.haptic("selection"); } catch (_) {}
    if (typeof window.__haoziSelectStock === "function") {
      window.__haoziSelectStock(next.secid, next.name || next.secid);
    }
  }

  if (typeof document !== "undefined" && !window.__hzWlStepperBound) {
    window.__hzWlStepperBound = true;
    document.addEventListener("click", (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest("[data-hz-wl-step]") : null;
      if (!btn) return;
      ev.stopPropagation();
      stepWatchlist(Number(btn.getAttribute("data-hz-wl-step") || 1));
    });
  }

  window.HaoziSmartUx = Object.freeze({
    isValidSecid,
    getLastSecid,
    saveLastSecid,
    buildFundBarItems,
    renderFundBarHtml,
    updateFundBarDom,
    renderWatchStepperHtml,
    stepWatchlist,
  });
})();
/* ---------- Stage A: Unified Plain-Language & Anti-Conflict Adapter ---------- */
(function initHaoziPlainUx() {
  if (typeof window === "undefined" || window.HaoziPlainUx) return;
  const isCrypto = (sid) => /^crypto\./i.test(String(sid || "").trim());
  const isNonCn = (sid) => /^(crypto\.|100\.|105\.|106\.|107\.|116\.|124\.)/i.test(String(sid || "").trim());
  const MA60_CN_RE = /(大盘MA60校验|(沪深300|创业板指)站上MA60)/;
  function isWeakNoBuy(latest, isNoBuy) {
    if (!isNoBuy || !latest) return false;
    const reg = String(latest.regime || "").toUpperCase();
    const px = Number(latest.close || latest.price || 0);
    const ma20 = Number(latest.ma20 || 0);
    return reg === "WEAK" || (px > 0 && ma20 > 0 && px < ma20);
  }
  function consensusBadgeText(res) {
    if (!res || typeof res !== "object") return "";
    if (res.label) return String(res.label);
    if (res.bullish_count != null) return `${Number(res.bullish_count)}/${Number(res.total || (Array.isArray(res.signals) ? res.signals.length : 3) || 3)} 策略看多`;
    return "";
  }
  function sanitizeAlertText(txt) {
    return String(txt || "").replace(/(?:历史)?策略可信度/g, "历史回测把握");
  }
  function sanitizeCheck(c, secid, latest) {
    if (!c || typeof c !== "object") return null;
    let label = sanitizeAlertText(c.label || "");
    let ok = Boolean(c.ok);
    const crypto = isCrypto(secid);
    const nonCn = isNonCn(secid);
    if ((crypto || nonCn) && MA60_CN_RE.test(label)) return null;
    if (crypto && /(10cm主板|20cm双创)防追高/.test(label)) {
      label = label.replace(/(10cm主板|20cm双创)防追高/g, "加密货币防追高");
    } else if (nonCn && /(10cm主板|20cm双创)防追高/.test(label)) {
      label = label.replace(/(10cm主板|20cm双创)防追高/g, "短线防追高");
    }
    const px = Number((latest && (latest.close || latest.price)) || 0);
    const ma20 = Number((latest && latest.ma20) || 0);
    const belowMa20 = (px > 0 && ma20 > 0 && px < ma20) || String((latest && latest.regime) || "").toUpperCase() === "WEAK";
    if (ok && /走势顺畅度达标/.test(label) && belowMa20) {
      ok = false;
      label = "走势顺畅但方向向下（空头趋势，非买点）";
    }
    return { ok, label };
  }
  function sanitizeText(txt, secid, latest) {
    const raw = String(txt || "").trim();
    if (!raw) return "";
    const out = sanitizeCheck({ ok: false, label: raw }, secid, latest);
    if (!out) return "";
    let s = out.label;
    const crypto = isCrypto(secid);
    const nonCn = isNonCn(secid);
    if (crypto) s = s.replace(/10cm主板|20cm双创|主板10%|双创20%/g, "加密货币");
    else if (nonCn) s = s.replace(/10cm主板|20cm双创|主板10%|双创20%/g, "海外市场");
    const px = Number((latest && (latest.close || latest.price)) || 0);
    const ma20 = Number((latest && latest.ma20) || 0);
    const belowMa20 = (px > 0 && ma20 > 0 && px < ma20) || String((latest && latest.regime) || "").toUpperCase() === "WEAK";
    if (belowMa20 && /走势顺畅度达标/.test(s)) {
      s = "走势顺畅但方向向下（空头趋势，非买点）";
    }
    return s;
  }
  function sanitizeBoardLabel(lbl, secid) {
    if (isCrypto(secid)) return "加密货币 7×24";
    if (isNonCn(secid)) return "海外市场";
    return String(lbl || "—");
  }
  function fmtCompactPx(val, dec) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return "--";
    if (n >= 10000) return Math.round(n).toLocaleString("en-US");
    if (n >= 1000) return n.toFixed(1);
    const d = Number.isFinite(Number(dec)) ? Number(dec) : 2;
    const fd = n < 0.0001 ? 8 : (n < 0.001 ? 7 : (n < 0.01 ? 6 : (n < 0.1 ? 5 : (n < 1 ? Math.max(d, 4) : d))));
    return n.toFixed(fd);
  }
  function buildTraffic3(r5d, latest, weakNoBuy) {
    const items = (r5d && Array.isArray(r5d.items)) ? r5d.items : [];
    const byKey = {};
    items.forEach((it) => { if (it && it.key) byKey[it.key] = it; });
    const tr = byKey.trend || null;
    const ch = byKey.chase || null;
    const rr = byKey.rr || null;
    const dd = byKey.drawdown || null;
    const normTone = (t) => (t === "ok" ? "ok" : (t === "warn" ? "warn" : "bad"));
    const px = Number((latest && (latest.close || latest.price)) || 0);
    const ma20 = Number((latest && latest.ma20) || 0);
    const trendTone = tr ? normTone(tr.tone) : (weakNoBuy ? "bad" : (px > 0 && ma20 > 0 && px >= ma20 ? "ok" : "warn"));
    const trendLabel = tr
      ? (tr.tone === "ok" ? "趋势走强" : (tr.tone === "warn" ? "震荡整固" : "空头压制"))
      : (trendTone === "ok" ? "站稳20日线" : "弱势压制");
    const posTone = ch ? normTone(ch.tone) : (weakNoBuy ? "bad" : "warn");
    const posLabel = ch
      ? (ch.tone === "ok" ? "位置安全" : (/过热|追高/.test(String(ch.metric || ch.desc || "")) ? "偏高防追" : "深跌待稳"))
      : (weakNoBuy ? "深跌待稳" : "位置中性");
    const rrTone = weakNoBuy ? "warn" : (rr ? normTone(rr.tone) : (dd ? normTone(dd.tone) : "warn"));
    const rrLabel = weakNoBuy
      ? "暂不评估"
      : (rr && rr.metric ? String(rr.metric).replace(/^([0-9]+(?:\.[0-9]+)?)\s*:\s*1/, "亏1赚$1") : (dd && dd.tone === "ok" ? "风控良好" : "严控仓位"));
    return [
      { key: "trend", title: "趋势", tone: trendTone, label: trendLabel },
      { key: "pos", title: "位置", tone: posTone, label: posLabel },
      { key: "rr", title: "赔率风控", tone: rrTone, label: rrLabel },
    ];
  }


  function _escPlainHtml(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function _normHoldingKey(s) {
    return String(s || "").trim().toLowerCase();
  }

  function _bareCodeOf(s) {
    const raw = _normHoldingKey(s);
    if (!raw) return "";
    const idx = raw.lastIndexOf(".");
    return idx >= 0 ? raw.slice(idx + 1) : raw;
  }

  function findUserHolding(secid, lists) {
    const targetKey = _normHoldingKey(secid);
    if (!targetKey) return null;
    const targetBare = _bareCodeOf(targetKey);
    const arrs = Array.isArray(lists) ? lists : [];
    for (let i = 0; i < arrs.length; i++) {
      const list = arrs[i];
      if (!Array.isArray(list)) continue;
      for (let j = 0; j < list.length; j++) {
        const item = list[j];
        if (!item || typeof item !== "object") continue;
        const itemSid = _normHoldingKey(item.secid || "");
        const itemCode = _bareCodeOf(item.code || item.symbol || itemSid);
        const matched = (itemSid && itemSid === targetKey) || (targetBare && itemCode && itemCode === targetBare && (!itemSid || itemSid.split(".")[0] === targetKey.split(".")[0] || !targetKey.includes(".")));
        if (!matched) continue;
        const qty = Number(item.shares ?? item.qty ?? item.quantity ?? item.amount ?? 0);
        if (!Number.isFinite(qty) || qty <= 0) continue;
        const cost = Number(item.entry_price ?? item.avg_cost ?? item.cost_price ?? item.cost ?? item.buy_price ?? 0);
        const stp = Number(item.stop_price ?? item.stop ?? 0);
        return {
          secid: String(item.secid || secid || ""),
          name: String(item.name || ""),
          qty,
          cost: Number.isFinite(cost) && cost > 0 ? cost : 0,
          stop_price: Number.isFinite(stp) && stp > 0 ? stp : 0,
        };
      }
    }
    return null;
  }

  function buildGuardianHtml(holding, closeV, stopV, cur, dec, esc, isCryptoAsset) {
    if (!holding || !Number.isFinite(holding.qty) || holding.qty <= 0) return "";
    const e = typeof esc === "function" ? esc : _escPlainHtml;
    const c = Number(closeV || 0);
    const s = Number(stopV || 0);
    const cost = Number(holding.cost || 0);
    const unit = isCryptoAsset ? "枚" : "股";
    const qtyStr = isCryptoAsset
      ? (holding.qty < 1 ? holding.qty.toFixed(6).replace(/\.?0+$/, "") : holding.qty.toFixed(2).replace(/\.?0+$/, ""))
      : String(Math.round(holding.qty));
    const pnlPct = (Number.isFinite(cost) && cost > 0 && Number.isFinite(c) && c > 0) ? ((c - cost) / cost) * 100 : null;
    const bufPct = (Number.isFinite(s) && s > 0 && Number.isFinite(c) && c > 0) ? ((c - s) / c) * 100 : null;
    let tone = "ok";
    let cue = "当前处于安全区间，按持仓纪律持有即可。";
    if (bufPct !== null && bufPct < 0) {
      tone = "bad";
      cue = `已跌破参考止损 ${Math.abs(bufPct).toFixed(1)}%，请优先按纪律核对止损或减仓。`;
    } else if (bufPct !== null && bufPct < 3) {
      tone = "warn";
      cue = `距参考止损仅剩 ${bufPct.toFixed(1)}%，建议密切盯防止损位。`;
    } else if (bufPct !== null) {
      cue = `止损安全垫 +${bufPct.toFixed(1)}%，暂无需频繁操作，守好止损即可。`;
    }
    const pnlTxt = pnlPct === null ? "--" : `${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%`;
    const bufTxt = bufPct === null ? "--" : (bufPct < 0 ? `已跌破 ${Math.abs(bufPct).toFixed(1)}%` : `+${bufPct.toFixed(1)}%`);
    const costTxt = cost > 0 ? `${e(cur || "¥")}${e(fmtCompactPx(cost, dec))}` : "--";
    return `<div class="hz-guardian-strip is-${tone}" data-cost="${Number.isFinite(cost) && cost > 0 ? cost : ""}" data-stop="${Number.isFinite(s) && s > 0 ? s : ""}" aria-label="持仓守护模式">`
      + `<div class="hz-gd-head"><span class="hz-gd-badge">🛡 持仓守护中</span><span class="hz-gd-meta mono">${e(qtyStr)}${unit} · 成本 ${costTxt}</span></div>`
      + `<div class="hz-gd-metrics"><span>实时浮盈亏 <b class="mono" data-gd-pnl>${e(pnlTxt)}</b></span><span>止损安全垫 <b class="mono" data-gd-buf>${e(bufTxt)}</b></span></div>`
      + `<div class="hz-gd-cue" data-gd-cue>${e(cue)}</div>`
      + `</div>`;
  }

  const _quickAlertKeys = new Set();
  function _qaKey(secid, target) {
    const s = String(secid || "").trim().toLowerCase();
    const n = Number(target);
    if (!s || !Number.isFinite(n) || n <= 0) return "";
    return `${s}|${n.toFixed(n < 0.01 ? 6 : (n < 1 ? 4 : 2))}`;
  }
  function markQuickAlertSet(secid, target) {
    const k = _qaKey(secid, target);
    if (k) _quickAlertKeys.add(k);
  }
  function hasQuickAlertSet(secid, target) {
    const k = _qaKey(secid, target);
    return Boolean(k && _quickAlertKeys.has(k));
  }
  function clearQuickAlertSet(secid, target) {
    if (!secid) { _quickAlertKeys.clear(); return; }
    const s = String(secid || "").trim().toLowerCase();
    if (target != null && Number(target) > 0) {
      const k = _qaKey(s, target);
      if (k) _quickAlertKeys.delete(k);
      return;
    }
    const prefix = `${s}|`;
    Array.from(_quickAlertKeys).forEach((k) => { if (k.startsWith(prefix)) _quickAlertKeys.delete(k); });
  }
  function syncQuickAlertRules(rules) {
    _quickAlertKeys.clear();
    if (Array.isArray(rules)) {
      rules.forEach((r) => {
        if (!r || r.enabled === false) return;
        const cond = String(r.condition || r.condition_type || "").trim().toLowerCase();
        if (cond === "price_above") markQuickAlertSet(r.secid || r.code, r.threshold);
      });
    }
    try {
      const btn = typeof document !== "undefined" ? document.getElementById("btnIosQuickAlert") : null;
      if (btn && btn.dataset) {
        const sid = btn.dataset.secid || "";
        const tgt = Number(btn.dataset.target || 0);
        const cur = btn.dataset.cur || "¥";
        const dec = Number(btn.dataset.dec || 2);
        const lbl = btn.dataset.label || "突破位";
        if (sid && tgt > 0) {
          const done = hasQuickAlertSet(sid, tgt);
          btn.disabled = done;
          btn.classList.toggle("is-done", done);
          btn.textContent = done ? `✓ 已设 ${cur}${fmtCompactPx(tgt, dec)} 提醒` : `🔔 上破${lbl} ${cur}${fmtCompactPx(tgt, dec)} 时提醒我`;
        }
      }
    } catch (_) {}
  }

  function buildWatchDistHtml(opts) {
    const o = opts || {};
    const e = typeof o.esc === "function" ? o.esc : _escPlainHtml;
    const c = Number(o.closeV || 0);
    const s = Number(o.stopV || 0);
    const m20 = Number(o.ma20V || 0);
    const brk = Number(o.brkV || 0);
    if (!Number.isFinite(c) || c <= 0) return "";
    const parts = [];
    if (Number.isFinite(s) && s > 0) {
      const ds = ((c - s) / c) * 100;
      parts.push(ds < 0 ? `已破止损 ${Math.abs(ds).toFixed(1)}%` : `距止损 -${ds.toFixed(1)}%`);
    }
    if (Number.isFinite(m20) && m20 > 0) {
      const dm = ((c - m20) / m20) * 100;
      parts.push(dm >= 0 ? `站上20日线 +${dm.toFixed(1)}%` : `距20日线 +${(((m20 - c) / c) * 100).toFixed(1)}%`);
    }
    if (Number.isFinite(brk) && brk > 0) {
      const db = ((brk - c) / c) * 100;
      parts.push(db <= 0 ? `已过突破位` : `距突破位 +${db.toFixed(1)}%`);
    }
    if (!parts.length) return "";
    const cur = String(o.cur || "¥");
    const dec = Number.isFinite(Number(o.dec)) ? Number(o.dec) : 2;
    let verdict = "";
    let targetVal = 0;
    let targetLabel = "";
    if (!o.isHolding && o.isWaiting) {
      if (Number.isFinite(brk) && brk > c) {
        targetVal = brk;
        targetLabel = "突破位";
      } else if (Number.isFinite(m20) && m20 > c) {
        targetVal = m20;
        targetLabel = "20日线";
      }
      if (targetVal > c) {
        const distPct = ((targetVal - c) / c) * 100;
        if (distPct > 12) verdict = `离买点较远（还差 +${distPct.toFixed(1)}%），设好提醒即可，近期无需盯盘。`;
        else if (distPct > 3) verdict = `距离触发位还差 +${distPct.toFixed(1)}%，可设提醒耐心等待。`;
        else verdict = `已临近触发位（仅差 +${distPct.toFixed(1)}%），建议设提醒重点留意。`;
      } else if ((Number.isFinite(brk) && brk > 0) || (Number.isFinite(m20) && m20 > 0)) {
        verdict = `价格已过参考位，等待收盘与风控条件同步确认。`;
      }
    }
    const btnId = String(o.btnId || "");
    const tDec = targetVal > 0 ? (targetVal < 0.01 ? 6 : (targetVal < 1 ? Math.max(dec, 4) : dec)) : dec;
    const alreadySet = targetVal > c && hasQuickAlertSet(o.secid, targetVal);
    const btnHtml = (btnId && targetVal > c && !o.isHolding && o.isWaiting)
      ? `<button type="button" class="hz-quick-alert-btn${alreadySet ? " is-done" : ""}" id="${e(btnId)}"${alreadySet ? " disabled" : ""} data-secid="${e(o.secid || "")}" data-name="${e(o.name || "")}" data-target="${e(targetVal.toFixed(tDec))}" data-close="${e(c.toFixed(tDec))}" data-label="${e(targetLabel)}" data-cur="${e(cur)}" data-dec="${e(String(tDec))}">${alreadySet ? `✓ 已设 ${e(cur)}${e(fmtCompactPx(targetVal, tDec))} 提醒` : `🔔 上破${e(targetLabel)} ${e(cur)}${e(fmtCompactPx(targetVal, tDec))} 时提醒我`}</button>`
      : "";
    return `<div class="hz-watch-dist-bar" data-stop="${Number.isFinite(s) && s > 0 ? s : ""}" data-ma20="${Number.isFinite(m20) && m20 > 0 ? m20 : ""}" data-brk="${Number.isFinite(brk) && brk > 0 ? brk : ""}" aria-label="关键价位距离与一键提醒">`
      + `<div class="hz-wd-pills mono">${parts.map((p) => `<span class="hz-wd-pill">${e(p)}</span>`).join("")}</div>`
      + (verdict ? `<div class="hz-wd-verdict">${e(verdict)}</div>` : "")
      + btnHtml
      + `</div>`;
  }

  function buildSmartCockpitModel(opts) {
    const {
      l, closeV, stopPx, ma20V, brkV, cur, dec,
      isNoBuySSOT, isHoldingNow, isIdxOrBoard, weakNoBuy, r5d, posAdv,
      fmtCompactPx, fmtWarnText,
    } = opts;
    const act = String((l && l.action) || "WAIT").toUpperCase();
    const isIndex = Boolean(isIdxOrBoard);
    const holding = !isIndex && Boolean(isHoldingNow);

    const stopStr = (Number.isFinite(stopPx) && stopPx > 0) ? `${cur}${fmtCompactPx(stopPx, dec)}` : "--";
    const ma20Str = (Number.isFinite(ma20V) && ma20V > 0) ? `${cur}${fmtCompactPx(ma20V, dec)}` : "--";
    const brkStr = (Number.isFinite(brkV) && brkV > 0) ? `${cur}${fmtCompactPx(brkV, dec)}` : "--";
    const nowStr = (Number.isFinite(closeV) && closeV > 0) ? `${cur}${fmtCompactPx(closeV, dec)}` : "--";

    const stopDistPct = (closeV > 0 && stopPx > 0) ? (((closeV - stopPx) / closeV) * 100) : null;
    const ma20DistPct = (closeV > 0 && ma20V > 0) ? (((closeV - ma20V) / ma20V) * 100) : null;
    const brkDistPct = (closeV > 0 && brkV > 0) ? (((brkV - closeV) / closeV) * 100) : null;

    let trendScore = 50, trendLabel = "震荡整理", trendTone = "warn";
    if (ma20DistPct !== null) {
      if (ma20DistPct >= 3) { trendScore = 86; trendLabel = "多头向上"; trendTone = "ok"; }
      else if (ma20DistPct >= 0) { trendScore = 68; trendLabel = "站稳均线"; trendTone = "ok"; }
      else if (ma20DistPct >= -4) { trendScore = 40; trendLabel = "略弱震荡"; trendTone = "warn"; }
      else { trendScore = 20; trendLabel = "偏弱下行"; trendTone = "bad"; }
    }
    const rsrsV = l && l.rsrs != null ? Number(l.rsrs) : NaN;
    const resBull = l && l.resonance ? Number(l.resonance.bullish_count || 0) : 0;
    let momScore = 50, momLabel = "动能温和", momTone = "warn";
    if (Number.isFinite(rsrsV)) {
      if (rsrsV >= 0.7 || resBull >= 3) { momScore = 88; momLabel = "买盘活跃"; momTone = "ok"; }
      else if (rsrsV >= 0.1 || resBull >= 2) { momScore = 66; momLabel = "动能平稳"; momTone = "ok"; }
      else if (rsrsV >= -0.4) { momScore = 42; momLabel = "偏淡观望"; momTone = "warn"; }
      else { momScore = 22; momLabel = "买盘偏弱"; momTone = "bad"; }
    } else if (resBull >= 3) {
      momScore = 84; momLabel = "多策略看多"; momTone = "ok";
    } else if (resBull <= 0) {
      momScore = 30; momLabel = "信号偏淡"; momTone = "warn";
    }
    let safeScore = 55, safeLabel = "风险可控", safeTone = "warn";
    if (stopDistPct !== null) {
      if (stopDistPct < 0) { safeScore = 15; safeLabel = "已破防线"; safeTone = "bad"; }
      else if (stopDistPct < 2.5) { safeScore = 36; safeLabel = "贴近防线"; safeTone = "warn"; }
      else if (stopDistPct <= 11) { safeScore = 84; safeLabel = "安全垫足"; safeTone = "ok"; }
      else { safeScore = 64; safeLabel = "远离防线"; safeTone = "warn"; }
    }

    const baseR5 = (r5d && Number.isFinite(Number(r5d.overall_score))) ? Number(r5d.overall_score) : null;
    let totalScore = Math.round(trendScore * 0.4 + momScore * 0.35 + safeScore * 0.25);
    if (baseR5 !== null) totalScore = Math.round(totalScore * 0.65 + baseR5 * 0.35);
    if (!isIndex && (act === "SELL" || (stopDistPct !== null && stopDistPct < 0))) totalScore = Math.min(totalScore, 34);
    else if (weakNoBuy) totalScore = Math.min(totalScore, 48);
    totalScore = Math.max(8, Math.min(98, totalScore));

    const posTxt = (posAdv && fmtWarnText(posAdv.label || posAdv.tier)) ? fmtWarnText(posAdv.label || posAdv.tier) : "分批轻仓";
    const isOverheated = ma20DistPct !== null && ma20DistPct > 12;
    const nearStop = stopDistPct !== null && stopDistPct >= 0 && stopDistPct < 2.5;
    const nearBrk = brkDistPct !== null && brkDistPct > 0 && brkDistPct <= 3.5;

    function brkPxHint() {
      if (brkDistPct !== null && brkDistPct > 0) {
        return `上破 ${brkStr}（还差 +${brkDistPct.toFixed(1)}%）时重点留意启动信号。`;
      }
      if (ma20DistPct !== null && ma20DistPct < 0) {
        return `先看能否重新站稳 20 日均线 ${ma20Str}。`;
      }
      return "继续跟踪每日收盘信号变化。";
    }

    let scenario = "empty_wait_neutral";
    let headline = "趋势平稳，等待买点信号";
    let subline = "当前未触发买卖点，保持耐心即可。";
    let tone = "neutral";
    let stepNow = "暂不操作，耐心等待收盘确认。";
    let stepRisk = stopPx > 0 ? `预设防守线 ${stopStr}（跌破说明短线走弱）。` : "结合自身仓位做好风险控制。";
    let stepNext = brkPxHint();

    if (isIndex) {
      if (act === "SELL" || (ma20DistPct !== null && ma20DistPct < -2) || totalScore < 42) {
        scenario = "index_weak";
        tone = "sell";
        headline = "指数走势偏弱，宜控仓防守";
        subline = ma20V > 0 ? `位于 20 日均线（${ma20Str}）下方，个股操作建议收紧仓位、少追高。` : "大盘整体偏弱，个股介入需更加谨慎。";
        stepNow = "降低整体仓位预期，不轻易追涨弱势品种。";
        stepRisk = stopPx > 0 ? `留意下方支撑参考 ${stopStr}，失守则防守优先。` : "控制总仓位，避免逆势重仓。";
        stepNext = ma20V > 0 ? `等待重新站稳 20 日均线 ${ma20Str} 再提高风险偏好。` : "关注成交量回暖与均线修复。";
      } else if (act === "BUY" || (ma20DistPct !== null && ma20DistPct >= 2 && totalScore >= 65)) {
        scenario = "index_strong";
        tone = "buy";
        headline = "指数走势偏强，多头占优";
        subline = ma20V > 0 ? `站稳 20 日均线（${ma20Str}）上方，可重点留意强势板块与个股机会。` : "市场氛围偏暖，适合顺势关注领涨方向。";
        stepNow = "顺势关注主线板块及趋势走强的优质个股。";
        stepRisk = stopPx > 0 ? `以 ${stopStr} 作为强弱分界参考，不破则维持偏多判断。` : "避免情绪化追高，按个股纪律执行。";
        stepNext = brkDistPct !== null && brkDistPct > 0 ? `关注能否有效突破压力参考 ${brkStr}（+${brkDistPct.toFixed(1)}%）。` : "跟踪领涨主线的持续性与量能配合。";
      } else {
        scenario = "index_range";
        tone = "neutral";
        headline = "指数震荡整理，结构分化";
        subline = ma20V > 0 ? `围绕 20 日均线（${ma20Str}）运行，优先关注走势强于大盘的个股。` : "市场呈箱体震荡格局，精选结构性机会为主。";
        stepNow = "控制节奏，高抛低吸或只做趋势明确的个股。";
        stepRisk = stopPx > 0 ? `下方支撑参考 ${stopStr}，跌破则转入防守节奏。` : "震荡市切忌追涨杀跌。";
        stepNext = brkDistPct !== null && brkDistPct > 0 ? `观察上方压力参考 ${brkStr}（+${brkDistPct.toFixed(1)}%）的突破情况。` : "等待方向选择后再放大仓位。";
      }
    } else if (act === "SELL" || (stopDistPct !== null && stopDistPct < 0)) {
      tone = "sell";
      if (holding) {
        scenario = "hold_stop_breached";
        headline = "已破防守线，建议减仓或离场";
        subline = stopPx > 0 ? `现价 ${nowStr} 跌破防守线 ${stopStr}，先守住本金，等重新站稳再看。` : "当前趋势转弱并触发卖出风控，优先保护本金。";
        stepNow = "按纪律减仓或离场，避免小亏拖成深套。";
        stepRisk = stopPx > 0 ? `防守线 ${stopStr} 已失守，切忌继续硬扛。` : "严格控制回撤，等待重新走稳。";
        stepNext = ma20V > 0 ? `需重新放量站回 ${ma20Str} 上方再考虑重新观察。` : "等待新的明确买点信号出现。";
      } else {
        scenario = "empty_stop_breached";
        headline = "走势破位偏弱，暂不逢低买入";
        subline = stopPx > 0 ? `现价 ${nowStr} 低于防守参考 ${stopStr}，短线风险未释放，保持观望。` : "当前处于走弱阶段，保持空仓更稳妥。";
        stepNow = "保持空仓观望，不急着在下跌途中接盘。";
        stepRisk = stopPx > 0 ? `下方尚未企稳（参考线 ${stopStr}），过早介入容易承压。` : "弱势阶段以保护本金为先。";
        stepNext = ma20V > 0 ? `等股价重新站稳 20 日均线 ${ma20Str} 再纳入观察。` : "等待止跌企稳与新买点信号。";
      }
    } else if (act === "BUY" && !isNoBuySSOT) {
      tone = "buy";
      if (isOverheated) {
        scenario = "buy_overheated";
        headline = "买点有效但短线偏高，注意控仓";
        subline = `现价已高于 20 日均线 +${ma20DistPct.toFixed(1)}%，不建议一次性重仓追高，可小仓试探或等回踩。`;
        stepNow = `可先小仓试探（参考：${posTxt}减半），或等回踩均线再分批加。`;
        stepRisk = stopPx > 0 && stopDistPct !== null ? `防守线设在 ${stopStr}（距现价 -${stopDistPct.toFixed(1)}%），跌破果断止损。` : "短线波动较大，严格设好止损位。";
        stepNext = ma20V > 0 ? `留意回踩 ${ma20Str} 附近的承接力度，不破再顺势持有。` : "入场后每天收盘核对防守线。";
      } else {
        scenario = holding ? "hold_buy_add" : "empty_buy_safe";
        headline = holding ? "趋势走强，可按计划持有或择机加仓" : "买点已触发，可分批关注";
        subline = `趋势与买盘同步走强，建议 ${posTxt}；防守线设在 ${stopStr}。`;
        stepNow = holding ? `继续持有底仓，可按计划择机小幅加仓（参考：${posTxt}）。` : `按计划分批介入（参考仓位：${posTxt}）。`;
        stepRisk = stopPx > 0 && stopDistPct !== null ? `跌破 ${stopStr}（距现价 -${stopDistPct.toFixed(1)}%）果断止损，控制单笔亏损。` : "设置好止损位后再入场。";
        stepNext = "入场后每天收盘看一眼防守线，不破就安心拿着。";
      }
    } else if (act === "HOLD" || holding) {
      tone = "hold";
      if (nearStop) {
        scenario = "hold_near_stop";
        headline = "贴近防守线，收盘重点盯防";
        subline = `现价距防守线 ${stopStr} 仅剩 +${stopDistPct.toFixed(1)}%，收盘不破继续拿着，跌破则果断减仓。`;
        stepNow = "暂不加仓，收盘前重点确认是否守住防守线。";
        stepRisk = `把 ${stopStr} 作为刚性底线：有效跌破即执行减仓或止损。`;
        stepNext = ma20V > 0 ? `若能缩量企稳并重回 ${ma20Str} 上方，再恢复正常持有。` : "守住底线后再观察反弹力度。";
      } else {
        scenario = "hold_healthy";
        headline = "趋势完好，安心持有";
        subline = stopDistPct !== null ? `当前在防守线上方 +${stopDistPct.toFixed(1)}%，收盘不破 ${stopStr} 就稳住仓位，少折腾。` : "目前处于持股区间，按纪律跟踪防守线即可。";
        stepNow = "继续持有现有仓位，减少盘中情绪化操作。";
        stepRisk = stopPx > 0 ? `把 ${stopStr} 当作底线：收盘不破就拿着，跌破就减仓。` : "密切留意跌破均线的风险。";
        stepNext = brkDistPct !== null && brkDistPct > 0 ? `若放量突破 ${brkStr}（+${brkDistPct.toFixed(1)}%），有望打开新一波空间。` : "顺势持有，让利润继续奔跑。";
      }
    } else if (weakNoBuy) {
      scenario = "empty_weak_below_ma20";
      tone = "neutral";
      headline = "均线下方偏弱，继续观望";
      subline = `现价仍在 20 日均线（${ma20Str}）下方，还没走出弱势区间，耐心等站稳。`;
      stepNow = "保持耐心不提前介入，保留现金等待更稳的机会。";
      stepRisk = stopPx > 0 ? `下方防守参考 ${stopStr}，弱势阶段切忌重仓博反弹。` : "弱势震荡期优先保护本金。";
      stepNext = ma20V > 0 ? `等股价重新站稳 ${ma20Str} 上方，或突破 ${brkStr} 再看。` : "等待趋势转强信号。";
    } else if (nearBrk) {
      scenario = "empty_near_breakout";
      tone = "neutral";
      headline = "临近突破位，重点留意启动";
      subline = `距突破位 ${brkStr} 仅差 +${brkDistPct.toFixed(1)}%，设好提醒即可，不用一直盯盘。`;
      stepNow = "放进重点观察，等突破确认再入场，不提前抢跑。";
      stepRisk = stopPx > 0 ? `预设防守线 ${stopStr}，若跌破说明蓄势失败。` : "严格按信号执行，控制节奏。";
      stepNext = `放量站上 ${brkStr} 且收盘确认时，按计划分批介入。`;
    } else if (brkDistPct !== null && brkDistPct <= 0) {
      scenario = "empty_above_brk_pending";
      tone = "neutral";
      headline = "已站上参考位，等待收盘确认";
      subline = `盘中已过参考位 ${brkStr}，但尚未满足全部买入条件，等收盘确认后再动手。`;
      stepNow = "暂不急于追单，等待收盘后策略信号正式确认。";
      stepRisk = stopPx > 0 ? `若冲高回落跌破 ${stopStr} 则放弃本次机会。` : "谨防盘中冲高回落。";
      stepNext = "收盘后若正式触发买点，再按计划分批执行。";
    } else {
      scenario = "empty_wait_neutral";
      tone = "neutral";
      headline = "趋势平稳，等待买点信号";
      subline = (brkDistPct !== null && brkDistPct > 0) ? `距突破位 ${brkStr} 还差 +${brkDistPct.toFixed(1)}%，设好提醒即可，不用一直盯盘。` : "已站上均线但尚未满足全部买入条件，等收盘确认。";
      stepNow = "先放进观察，等触发明确买点再入场，不追高也不抢跑。";
      stepRisk = stopPx > 0 ? `预设防守线 ${stopStr}（跌破说明短线走弱）。` : "控制节奏，严格按信号执行。";
      stepNext = brkPxHint();
    }

    const scoreLabel = totalScore >= 72 ? "状态偏强" : (totalScore >= 50 ? "蓄势观察" : "防守为主");
    const steps = isIndex
      ? [
          { n: "1", k: "应对思路", v: stepNow },
          { n: "2", k: "防守参考", v: stepRisk },
          { n: "3", k: "重点观察", v: stepNext },
        ]
      : [
          { n: "1", k: "现在怎么做", v: stepNow },
          { n: "2", k: "底线在哪儿", v: stepRisk },
          { n: "3", k: "下一步看啥", v: stepNext },
        ];
    return {
      scenario, isIndex, tone, headline, subline, totalScore, scoreLabel,
      stopStr, ma20Str, brkStr, nowStr,
      stopDistPct, ma20DistPct, brkDistPct,
      meters: [
        { k: "趋势方向", v: trendLabel, s: trendScore, tone: trendTone },
        { k: "买盘动能", v: momLabel, s: momScore, tone: momTone },
        { k: "防守安全", v: safeLabel, s: safeScore, tone: safeTone },
      ],
      steps,
    };
  }

  function computeExtraQuantStats(a, l, m) {
    const bars = Array.isArray(a && a.bars) ? a.bars : [];
    const n = bars.length;
    const safeN = (v) => (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))) ? Number(v) : null;

    // 1. ATR(14) & CHOP(14)
    let atr14 = safeN(l && (l.atr ?? l.atr14));
    let chop14 = safeN(l && (l.chop14 ?? l.chop));
    if ((atr14 === null || chop14 === null) && n >= 15) {
      let trSum = 0, hi14 = -Infinity, lo14 = Infinity;
      for (let i = n - 14; i < n; i++) {
        const b = bars[i] || {}, prev = bars[i - 1] || {};
        const h = Number(b.high || b.close || 0), lo = Number(b.low || b.close || 0), pc = Number(prev.close || b.open || b.close || 0);
        const tr = Math.max(h - lo, Math.abs(h - pc), Math.abs(lo - pc));
        if (Number.isFinite(tr)) trSum += tr;
        if (h > hi14) hi14 = h;
        if (lo < lo14) lo14 = lo;
      }
      if (atr14 === null && trSum > 0) atr14 = trSum / 14;
      if (chop14 === null && hi14 > lo14 && trSum > 0) {
        const ratio = trSum / (hi14 - lo14);
        if (ratio > 0) chop14 = Math.max(0, Math.min(100, (100 * Math.log10(ratio)) / Math.log10(14)));
      }
    }

    // 2. 20d Annualized Volatility (%) & 20d Avg Turnover (%)
    let vol20 = safeN(l && l.vol20);
    let vol60 = null;
    if (vol20 === null && n >= 21) {
      const rets = [];
      for (let i = Math.max(1, n - 60); i < n; i++) {
        const c0 = Number(bars[i - 1]?.close || 0), c1 = Number(bars[i]?.close || 0);
        if (c0 > 0 && c1 > 0) rets.push((c1 - c0) / c0);
      }
      const calcAnnVol = (arr) => {
        if (arr.length < 5) return null;
        const mean = arr.reduce((s, x) => s + x, 0) / arr.length;
        const variance = arr.reduce((s, x) => s + (x - mean) * (x - mean), 0) / Math.max(1, arr.length - 1);
        return Math.sqrt(variance) * Math.sqrt(252) * 100;
      };
      vol20 = calcAnnVol(rets.slice(-20));
      vol60 = calcAnnVol(rets);
    }
    let turn20 = safeN(l && l.turn20);
    if (turn20 !== null && !(turn20 > 0)) turn20 = null;
    let turnRatio = null;
    if (n >= 20) {
      const tVals = bars.slice(-20).map((b) => safeN(b && (b.turnover ?? b.turnover_rate ?? b.turn))).filter((v) => v !== null && v > 0);
      if (turn20 === null && tVals.length >= 5) {
        turn20 = tVals.reduce((s, x) => s + x, 0) / tVals.length;
      }
      const v20 = bars.slice(-20).map((b) => Number(b?.volume || 0)).filter((v) => v > 0);
      const v60 = bars.slice(-60).map((b) => Number(b?.volume || 0)).filter((v) => v > 0);
      if (v20.length >= 5 && v60.length >= 15) {
        const avg20 = v20.reduce((s, x) => s + x, 0) / v20.length;
        const avg60 = v60.reduce((s, x) => s + x, 0) / v60.length;
        if (avg60 > 0) turnRatio = avg20 / avg60;
      }
    }
    if (turn20 === null) {
      const qTurn = safeN(a && a.quote && (a.quote.turnover_rate ?? a.quote.turnover ?? a.quote.turn));
      if (qTurn !== null && qTurn > 0) turn20 = qTurn;
    }

    // 3. 4-Quadrant (golden / coiling / expansion / bear)
    const rawQuad = (l && l.quadrant && typeof l.quadrant === "object") ? l.quadrant : null;
    let quadCode = rawQuad && rawQuad.code ? String(rawQuad.code) : "";
    let quadTitle = rawQuad && rawQuad.title ? String(rawQuad.title) : "";
    if (!quadCode) {
      const highVol = (vol20 !== null && vol60 !== null) ? (vol20 >= vol60) : (vol20 !== null ? vol20 >= 45 : false);
      const highTurn = turnRatio !== null ? (turnRatio >= 1.05) : (turn20 !== null ? turn20 >= 3.0 : false);
      if (!highVol && highTurn) { quadCode = "golden"; quadTitle = "黄金反转区"; }
      else if (!highVol && !highTurn) { quadCode = "coiling"; quadTitle = "缩量整固区"; }
      else if (highVol && highTurn) { quadCode = "expansion"; quadTitle = "放量加速区"; }
      else { quadCode = "bear"; quadTitle = "杀跌收缩区"; }
    }
    const quadMap = {
      golden: { key: "golden", title: "黄金反转区", pill: "微风托举 · 黄金反转" },
      coiling: { key: "quiet", title: "缩量整固区", pill: "静默蓄势 · 缩量整固" },
      expansion: { key: "accel", title: "放量加速区", pill: "风大浪急 · 放量加速" },
      bear: { key: "down", title: "杀跌收缩区", pill: "逆风下沉 · 杀跌收缩" },
    };
    const quadInfo = quadMap[quadCode] || { key: "quiet", title: quadTitle || "缩量整固区", pill: "静默蓄势 · 缩量整固" };

    // 4. RSRS R² & 15-day MACD Bullish Divergence
    const rsrsR2 = safeN(l && (l.r2 ?? l.rsrs_r2));
    const rawDiv = (l && l.divergence && typeof l.divergence === "object") ? l.divergence : null;
    const divFound = Boolean(rawDiv && rawDiv.found);
    const divText = (rawDiv && rawDiv.text) ? String(rawDiv.text) : (divFound ? "近15日出现底背离" : "近15日无底背离");

    return { atr14, chop14, vol20, turn20, rsrsR2, quadCode, quadInfo, divFound, divText };
  }

  function renderIosCoreCard(ctx) {
    const {
      a, l, q, state, dec, cur, stopPx,
      allinCalc,
      escHtml,
    } = ctx;
    const closeV = Number(q.price || l.close || 0);

    const userHolding = ctx.userHolding || findUserHolding(state.secid, [
      state.autopilot && state.autopilot.holdings,
      state.autopilot && state.autopilot.hold_plans,
      (state.liveSim && state.liveSim.position) ? [state.liveSim.position] : [],
      (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.getPortfolioPositions === "function") ? window.HaoziIosV15UI.getPortfolioPositions() : [],
    ]);
    const isIdxOrBoard = /^(index|board|fund|otc_fund)$/i.test(String((a && a.meta && a.meta.asset_type) || ""));
    const isHoldingNow = !isIdxOrBoard && Boolean(userHolding && userHolding.qty > 0);
    if (!isHoldingNow) return "";
    const guardianHtml = buildGuardianHtml(userHolding, closeV, stopPx, cur, dec, escHtml, Boolean(allinCalc && allinCalc.isCrypto));
    if (!guardianHtml) return "";

    return `
      <div class="gcard hz-quote-verdict hz-core-card hz-cockpit-card" id="hzQuoteSmartVerdict" style="padding:12px 13px;white-space:normal;word-break:normal;overflow-wrap:anywhere">
        ${guardianHtml}
      </div>
    `;
  }

  function renderIosProCard(ctx) {
    const {
      a, l, m, q, state, dec, cur, stopPx, isNoBuySSOT, r5d, tradesHtml,
      escHtml, fmtWarnText, fmtPx, upDownCls, fmtPct, fmtDrawdown,
    } = ctx;

    const extra = computeExtraQuantStats(a, l, m);
    const sh = m.sharpe_ratio != null ? Number(m.sharpe_ratio) : NaN;
    const so = m.sortino_ratio != null ? Number(m.sortino_ratio) : NaN;
    const ca = m.calmar_ratio != null ? Number(m.calmar_ratio) : NaN;
    const dsrVal = m.dsr_prob_pct != null && Number.isFinite(Number(m.dsr_prob_pct)) ? `${Number(m.dsr_prob_pct).toFixed(0)}%` : "--";
    const shTxt = Number.isFinite(sh) ? sh.toFixed(2) : "--";
    const soTxt = Number.isFinite(so) ? so.toFixed(2) : "--";
    const caTxt = Number.isFinite(ca) ? ca.toFixed(2) : "--";

    const wObj = (l && l.weather && typeof l.weather === "object") ? l.weather : null;
    const wScore = wObj && Number.isFinite(Number(wObj.score)) ? Math.round(Number(wObj.score)) : 50;
    const r5dScore = (r5d && Number.isFinite(Number(r5d.overall_score))) ? Math.round(Number(r5d.overall_score)) : null;
    const closeV = Number((q && q.price) || l.close || 0);
    const ma20V = Number(l.ma20 || 0);
    const brkV = Number((l.pre_levels && l.pre_levels.breakout_20) || 0);
    const isIdxOrBoard = /^(index|board|fund|otc_fund)$/i.test(String((a && a.meta && a.meta.asset_type) || ""));
    const userHolding = ctx.userHolding || null;
    const isHoldingNow = !isIdxOrBoard && Boolean(userHolding && userHolding.qty > 0);
    const ck = buildSmartCockpitModel({
      l, closeV, stopPx, ma20V, brkV, cur, dec,
      isNoBuySSOT, isHoldingNow, isIdxOrBoard, weakNoBuy: isWeakNoBuy(l, isNoBuySSOT), r5d, posAdv: l.position_advice || null,
      fmtCompactPx, fmtWarnText,
    });
    const suggScore = Number.isFinite(Number(l.causal_score)) ? Math.round(Number(l.causal_score)) : ck.totalScore;
    const triSummaryTxt = `三源 ${suggScore}/${wScore}/${r5dScore ?? "--"} · 夏普 ${shTxt}`;

    // v25.3.1: 4-Quadrant mini-map fused directly into #iosAltitudeCard

    // Strictly aligned 2x4 = 8-cell Quant Factor Matrix
    const rsrsTxt = l.rsrs != null && Number.isFinite(Number(l.rsrs)) ? `${Number(l.rsrs) > 0 ? "+" : ""}${Number(l.rsrs).toFixed(2)}` : "--";
    const r2Txt = extra.rsrsR2 !== null ? extra.rsrsR2.toFixed(3) : "--";
    const erTxt = l.er20 != null && Number.isFinite(Number(l.er20)) ? Number(l.er20).toFixed(2) : "--";
    const z20Txt = l.price_z20 != null && Number.isFinite(Number(l.price_z20)) ? `${Number(l.price_z20) > 0 ? "+" : ""}${Number(l.price_z20).toFixed(2)}` : "--";
    const chopTxt = extra.chop14 !== null ? extra.chop14.toFixed(1) : "--";
    const volTxt = extra.vol20 !== null ? `${extra.vol20.toFixed(1)}%` : "--";
    const turnTxt = extra.turn20 !== null ? `${extra.turn20.toFixed(2)}%` : "--";
    const atrTxt = extra.atr14 !== null ? fmtPx(extra.atr14, dec) : "--";
    const winTxt = m.win_rate_pct != null && Number.isFinite(Number(m.win_rate_pct)) ? `${Number(m.win_rate_pct).toFixed(0)}%` : "--";
    const rsiTxt = (l.rsi != null && Number.isFinite(Number(l.rsi))) ? Number(l.rsi).toFixed(1) : "--";
    const proGridHtml = `
      <div class="ios-alt-pro-grid" aria-label="核心量化因子矩阵">
        <div class="ios-pro-cell"><span class="ios-pro-k">RSRS / R²</span><span class="ios-pro-v mono">${escHtml(rsrsTxt)} / ${escHtml(r2Txt)}</span></div>
        <div class="ios-pro-cell"><span class="ios-pro-k">ER20 / Z20</span><span class="ios-pro-v mono">${escHtml(erTxt)} / ${escHtml(z20Txt)}</span></div>
        <div class="ios-pro-cell"><span class="ios-pro-k">CHOP / 20日波动</span><span class="ios-pro-v mono">${escHtml(chopTxt)} / ${escHtml(volTxt)}</span></div>
        <div class="ios-pro-cell"><span class="ios-pro-k">换手热度 / ATR(14)</span><span class="ios-pro-v mono">${escHtml(turnTxt)} / ${escHtml(atrTxt)}</span></div>
        <div class="ios-pro-cell"><span class="ios-pro-k">MACD 底背离</span><span class="ios-pro-v mono${extra.divFound ? " c-up" : ""}">${escHtml(extra.divFound ? "15日有背离" : "15日无背离")}</span></div>
        <div class="ios-pro-cell"><span class="ios-pro-k">夏普 / 索提诺</span><span class="ios-pro-v mono">${escHtml(shTxt)} / ${escHtml(soTxt)}</span></div>
        <div class="ios-pro-cell"><span class="ios-pro-k">卡玛 / DSR 可信度</span><span class="ios-pro-v mono">${escHtml(caTxt)} / ${escHtml(dsrVal)}</span></div>
        <div class="ios-pro-cell"><span class="ios-pro-k">RSI(14) / 样本胜率</span><span class="ios-pro-v mono">${escHtml(rsiTxt)} / ${escHtml(winTxt)}</span></div>
      </div>
    `;

    let r5dCardHtml = "";
    if (r5d && Array.isArray(r5d.items) && r5d.items.length) {
      const ovScore = r5dScore ?? 0;
      const vTone = isNoBuySSOT ? "neutral" : (r5d.verdict_tone === "buy" ? "buy" : (r5d.verdict_tone === "warn" ? "warn" : "bad"));
      const vLabel = isNoBuySSOT ? "当前待触发" : (r5d.verdict_label || (vTone === "buy" ? "适合介入" : (vTone === "warn" ? "轻仓试探" : "暂缓观望")));
      const rowsHtml5d = r5d.items.map((it) => {
        const tCls = it.tone === "ok" ? "ok" : (it.tone === "warn" ? "warn" : "bad");
        const pctW = Math.max(8, Math.min(100, Number(it.score || 0)));
        const qTxt = it.key === "rr" ? "2. 历史赔率划不划算" : (it.question || "");
        const mTxt = it.key === "rr" ? String(it.metric || "--").replace(/^([0-9]+(?:\.[0-9]+)?)\s*:\s*1/, "亏1赚$1") : (it.metric || "--");
        return `
          <div class="v11-r5-row ios-r5d-tile is-${tCls}">
            <div class="v11-r5-top">
              <span class="v11-r5-q">${escHtml(qTxt)}</span>
              <span class="v11-r5-metric is-${tCls} mono">${escHtml(mTxt)}</span>
            </div>
            <div class="v11-r5-track"><div class="v11-r5-fill is-${tCls}" style="width:${pctW}%"></div></div>
            <div class="v11-r5-desc">${escHtml(it.desc || "")}</div>
          </div>
        `;
      }).join("");
      r5dCardHtml = `
        <details class="gcard ios-fold-section ios-fold-card ios-r5d-card" id="hzIosReadiness5dCard" open>
          <summary class="ios-fold-sum ios-r5d-sum">
            <div class="v11-r5-title-wrap">
              <div class="gcard-title">5维体检</div>
              <div class="gcard-sub mono">${isNoBuySSOT ? `策略历史质量 ${ovScore} 分 · 买点由上方海拔仪决定` : `综合体检 ${ovScore} 分${r5d.warn_count > 0 ? ` · ${r5d.warn_count} 项需留意` : " · 全项达标"}`}</div>
            </div>
            <span class="v11-r5-verdict is-${vTone}">${escHtml(vLabel)}</span>
          </summary>
          <div class="ios-fold-body ios-r5d-body">
            <div class="v11-r5-list ios-r5d-grid" aria-label="历史 5 维体检详情">${rowsHtml5d}</div>
          </div>
        </details>
      `;
    }

    return `
      ${r5dCardHtml}
      <details class="gcard ios-fold-section ios-fold-card" id="hzIosProQuantCard">
        <summary class="ios-fold-sum">
          <div style="min-width:0">
            <div class="gcard-title">专业量化参数</div>
            <div class="gcard-sub">核心量化因子与风控指标</div>
          </div>
          <span class="badge neutral mono ios-fold-badge">${escHtml(triSummaryTxt)}</span>
        </summary>
        <div class="ios-fold-body">
          ${proGridHtml}
        </div>
      </details>
    `;
  }

  /* ---------- Stage B: iOS Floating Sticky Live Quote Bar on Scroll ---------- */
  let _iosStickyActive = false;
  let _iosStickyBound = false;
  let _iosStickyRaf = 0;

  function _ensureIosStickyEl() {
    let el = document.getElementById("hzIosStickyQuote");
    if (el) return el;
    const stage = document.getElementById("appStage");
    if (!stage) return null;
    el = document.createElement("div");
    el.id = "hzIosStickyQuote";
    el.className = "hz-sticky-quote";
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute("aria-label", "实时行情悬浮条，点击返回顶部");
    el.hidden = true;
    el.innerHTML = `
      <span class="hz-sq-name" data-sq-name>--</span>
      <span class="hz-sq-code mono" data-sq-code hidden></span>
      <span class="hz-sq-sep" aria-hidden="true"></span>
      <span class="hz-sq-price mono" data-sq-price>--</span>
      <span class="hz-sq-pct mono" data-sq-pct>--</span>
      <span class="hz-sq-act" data-sq-act></span>
    `;
    const scrollToTop = () => {
      const sc = document.getElementById("iosScroll");
      if (sc) sc.scrollTo({ top: 0, behavior: "smooth" });
    };
    el.addEventListener("click", scrollToTop);
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); scrollToTop(); }
    });
    const topbar = document.getElementById("iosTopbar");
    if (topbar && topbar.parentNode === stage) topbar.insertAdjacentElement("afterend", el);
    else stage.appendChild(el);
    return el;
  }

  let _lastStickyShown = null;
  let _lastStickyTop = "";

  function _updateIosStickyVisibility() {
    const el = document.getElementById("hzIosStickyQuote");
    if (!el) return;
    if (!_iosStickyActive || (document.body && document.body.classList.contains("v980-landscape-chart"))) {
      if (_lastStickyShown !== false) {
        _lastStickyShown = false;
        el.classList.remove("is-visible");
        el.hidden = true;
      }
      return;
    }
    const sc = document.getElementById("iosScroll");
    const hero = sc ? sc.querySelector(".ios-hero-card") : null;
    if (!sc || !hero) {
      if (_lastStickyShown !== false) {
        _lastStickyShown = false;
        el.classList.remove("is-visible");
        el.hidden = true;
      }
      return;
    }
    const scRect = sc.getBoundingClientRect();
    const heroRect = hero.getBoundingClientRect();
    // v31.4.0: Hero 卡完全滚出视口后再显示悬浮行情条，避免遮挡下方卡片标题
    const shouldShow = (heroRect.bottom < scRect.top - 8) && (sc.scrollTop > 185);
    if (shouldShow) {
      const nextTop = `${Math.max(56, Math.round(scRect.top) + 4)}px`;
      if (nextTop !== _lastStickyTop) {
        _lastStickyTop = nextTop;
        el.style.top = nextTop;
      }
      if (_lastStickyShown !== true) {
        _lastStickyShown = true;
        el.hidden = false;
        el.classList.add("is-visible");
      }
    } else if (_lastStickyShown !== false) {
      _lastStickyShown = false;
      el.classList.remove("is-visible");
      el.hidden = true;
    }
  }

  function _bindIosStickyScroll() {
    if (_iosStickyBound) return;
    const sc = document.getElementById("iosScroll");
    if (!sc) return;
    _iosStickyBound = true;
    sc.addEventListener("scroll", () => {
      if (_iosStickyRaf) return;
      _iosStickyRaf = requestAnimationFrame(() => {
        _iosStickyRaf = 0;
        _updateIosStickyVisibility();
      });
    }, { passive: true });
  }

  function syncIosStickyQuote(info) {
    const el = _ensureIosStickyEl();
    if (!el) return;
    _bindIosStickyScroll();
    if (!info || !info.active) {
      _iosStickyActive = false;
      _updateIosStickyVisibility();
      return;
    }
    _iosStickyActive = true;
    const nm = el.querySelector("[data-sq-name]");
    const cd = el.querySelector("[data-sq-code]");
    const px = el.querySelector("[data-sq-price]");
    const pc = el.querySelector("[data-sq-pct]");
    const ac = el.querySelector("[data-sq-act]");
    if (nm) nm.textContent = info.name || "--";
    if (cd) cd.textContent = info.code || "";
    if (px) {
      px.textContent = info.priceText || "--";
      px.className = `hz-sq-price mono ${info.dirCls || ""}`;
    }
    if (pc) {
      pc.textContent = info.pctText || "--";
      pc.className = `hz-sq-pct mono ${info.pillCls || "neutral"}`;
    }
    if (ac) {
      ac.textContent = info.actionLabel || "";
      ac.className = `hz-sq-act badge ${info.toneCls || "neutral"}`;
      ac.hidden = !info.actionLabel;
    }
    _updateIosStickyVisibility();
  }

  function patchCoreCardLivePrice(px) {
    const c = Number(px);
    if (!Number.isFinite(c) || c <= 0) return;
    try { window.HaoziAltitudeGauge?.updateLivePrice?.(c); } catch (_) {}
    const root = document.getElementById("hzQuoteSmartVerdict");
    if (!root) return;
    const gd = root.querySelector(".hz-guardian-strip");
    if (gd) {
      const cost = Number(gd.dataset.cost || 0);
      const s = Number(gd.dataset.stop || 0);
      const pnlPct = (Number.isFinite(cost) && cost > 0) ? ((c - cost) / cost) * 100 : null;
      const bufPct = (Number.isFinite(s) && s > 0) ? ((c - s) / c) * 100 : null;
      let tone = "ok";
      let cue = "当前处于安全区间，按持仓纪律持有即可。";
      if (bufPct !== null && bufPct < 0) {
        tone = "bad";
        cue = `已跌破参考止损 ${Math.abs(bufPct).toFixed(1)}%，请优先按纪律核对止损或减仓。`;
      } else if (bufPct !== null && bufPct < 3) {
        tone = "warn";
        cue = `距参考止损仅剩 ${bufPct.toFixed(1)}%，建议密切盯防止损位。`;
      } else if (bufPct !== null) {
        cue = `止损安全垫 +${bufPct.toFixed(1)}%，暂无需频繁操作，守好止损即可。`;
      }
      gd.classList.remove("is-ok", "is-warn", "is-bad");
      gd.classList.add(`is-${tone}`);
      const pnlEl = gd.querySelector("[data-gd-pnl]");
      const bufEl = gd.querySelector("[data-gd-buf]");
      const cueEl = gd.querySelector("[data-gd-cue]");
      if (pnlEl && pnlPct !== null) pnlEl.textContent = `${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}%`;
      if (bufEl && bufPct !== null) bufEl.textContent = bufPct < 0 ? `已跌破 ${Math.abs(bufPct).toFixed(1)}%` : `+${bufPct.toFixed(1)}%`;
      if (cueEl) cueEl.textContent = cue;
    }
    const ruler = root.querySelector(".hz-ios-ruler");
    if (ruler) {
      const minP = Number(ruler.dataset.min);
      const spanP = Number(ruler.dataset.span);
      const nowPin = ruler.querySelector(".hz-rpin.is-now");
      if (nowPin && Number.isFinite(minP) && Number.isFinite(spanP) && spanP > 0) {
        const pct = Math.max(4, Math.min(96, Math.round(((c - minP) / spanP) * 100)));
        nowPin.style.left = `${pct}%`;
      }
    }
    const wd = root.querySelector(".hz-watch-dist-bar");
    if (wd) {
      const s = Number(wd.dataset.stop || 0);
      const m = Number(wd.dataset.ma20 || 0);
      const b = Number(wd.dataset.brk || 0);
      const pillsEl = wd.querySelector(".hz-wd-pills");
      if (pillsEl) {
        const parts = [];
        if (Number.isFinite(s) && s > 0) {
          const dS = ((c - s) / c) * 100;
          parts.push(dS >= 0 ? `距止损 +${dS.toFixed(1)}%` : `低于止损 ${Math.abs(dS).toFixed(1)}%`);
        }
        if (Number.isFinite(m) && m > 0) {
          const dM = ((c - m) / m) * 100;
          parts.push(dM >= 0 ? `站上20日线 +${dM.toFixed(1)}%` : `距20日线还差 ${Math.abs(dM).toFixed(1)}%`);
        }
        if (Number.isFinite(b) && b > 0) {
          const dB = ((b - c) / c) * 100;
          parts.push(dB > 0.2 ? `距突破位还差 +${dB.toFixed(1)}%` : "已触及/越过突破位");
        }
        if (parts.length) {
          pillsEl.textContent = "";
          parts.forEach((p) => {
            const sp = document.createElement("span");
            sp.className = "hz-wd-pill";
            sp.textContent = p;
            pillsEl.appendChild(sp);
          });
        }
      }
      const qaBtn = wd.querySelector("#btnIosQuickAlert");
      if (qaBtn) {
        const dNum = Number(qaBtn.dataset.dec || 2);
        qaBtn.dataset.close = c.toFixed(c < 0.01 ? 6 : (c < 1 ? Math.max(dNum, 4) : dNum));
      }
    }
  }

  function hideIosStickyQuote() {
    _iosStickyActive = false;
    _updateIosStickyVisibility();
  }
  function repositionIosStickyQuote() {
    _updateIosStickyVisibility();
  }
  try {
    if (window.HaoziEventBus && typeof window.HaoziEventBus.on === "function") {
      window.HaoziEventBus.on("sheet:changed", (ev) => {
        if (ev && ev.open) hideIosStickyQuote();
      });
    }
  } catch (_) {}

  window.HaoziPlainUx = Object.freeze({
    isCrypto,
    isNonCn,
    isWeakNoBuy,
    consensusBadgeText,
    sanitizeAlertText,
    sanitizeCheck,
    sanitizeText,
    sanitizeBoardLabel,
    fmtCompactPx,
    buildTraffic3,
    findUserHolding,
    buildGuardianHtml,
    markQuickAlertSet,
    hasQuickAlertSet,
    clearQuickAlertSet,
    syncQuickAlertRules,
    buildWatchDistHtml,
    renderIosCoreCard,
    renderIosProCard,
    computeExtraQuantStats,
    syncIosStickyQuote,
    patchCoreCardLivePrice,
    hideIosStickyQuote,
    repositionIosStickyQuote,
  });
})();
/* ============================================================================
 * v20.5.0 Global 4-Tier Smart Anti-Truncation Engine & Quant Telemetry Micro-Bar
 * Exposed as window.HaoziSmartText (Direct Observer Only MutationObserver)
 * ============================================================================ */
(function () {
  "use strict";
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (window.HaoziSmartText && window.HaoziSmartText.version === "20.5.0") return;

  const TIER1_NUM_SEL = ".well-v, .hz-bg-v, .ios-pr-pop-v, .hz-tf-pill .hz-tf-v, .radar-metric-sub, .ios-hero-card .fund-v, .ios-v15-v, .ios-v15-big, .ios-v15-h-pnl";
  const TIER2_TRUNC_SEL = ".l-pill .pill-name, .lr-name, .wgc-name, .radar-cand-name, .v11-sh-name, .hz-ls-name, .hz-sq-name, .ios-pr-whint, .v11-r5-verdict, .v63-ios-sw-title, .v11-cp-title, [data-v11-cp-title], .ios-isl-prev-name, .ios-isl-item-name, .radar-lamp-pill, .ios-v15-weather, .ios-v14-badge, .ios-v15-tag, .ios-v15-lamp, .hz-wbadge, .badge, .ios-v15-name, .ios-v16-attr-name, .ios-lan-row-name, .v91-studio-name, .v91-motion-tag, .radar-sizing-seg .seg-btn, #recentStockChips .chip-name, .idx-name, .v60-idx-name";
  const TIER3_EXP_SEL = ".ios-v14-reason, .ios-v14-def, .v11-r5-desc, .hz-qv-line, .v63-ios-sw-sub, .ios-v15-smart-sub";
  const INTERACTIVE_PARENT_SEL = 'button, a, [role="button"], .watch-swipe-card';
  const QUOTE_PRICE_SEL = "#quotePrice, .hero-price";
  const COLLAPSE_THRESHOLD_PX = 78;
  const TIP_AUTOHIDE_MS = 3200;
  const LONG_PRESS_MS = 400;
  const LONG_PRESS_MOVE_PX = 10;

  let _tipEl = null;
  let _tipTimer = null;
  let _tipAnchor = null;
  let _tipUid = 0;
  let _lpTimer = null;
  let _lpStartX = 0;
  let _lpStartY = 0;
  let _lpTarget = null;
  let _suppressClickUntil = 0;
  let _scanRaf = 0;
  let _scanDelayTimer = null;
  let _expUid = 0;
  const _lastPriceText = typeof WeakMap === "function" ? new WeakMap() : null;
  const _observedPriceEls = typeof WeakSet === "function" ? new WeakSet() : null;
  const _observedPriceLeaves = typeof WeakSet === "function" ? new WeakSet() : null;
  const _priceObservers = typeof WeakMap === "function" ? new WeakMap() : null;
  const _pulseTimers = typeof WeakMap === "function" ? new WeakMap() : null;

  function _cleanText(el) {
    return String((el && (el.getAttribute("data-hz-full-text") || el.textContent)) || "").replace(/\s+/g, " ").trim();
  }

  function _isInteractiveTrunc(el) {
    return Boolean(el && el.closest && el.closest(INTERACTIVE_PARENT_SEL));
  }

  function _cancelLongPress() {
    if (_lpTimer) {
      clearTimeout(_lpTimer);
      _lpTimer = null;
    }
    _lpTarget = null;
  }

  /* --- Tier 1: Guard against extreme numeric overflow (never below 11px) --- */
  function _scanTier1Numeric(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const nodes = scope.querySelectorAll(TIER1_NUM_SEL);
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!el || el.clientWidth <= 0) continue;
      if (el.dataset.hzNumScaled === "1" || el.style.fontSize) {
        el.style.fontSize = "";
        delete el.dataset.hzNumScaled;
      }
      if (el.scrollWidth > el.clientWidth + 1) {
        const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
        const basePx = cs ? parseFloat(cs.fontSize) : 13;
        if (Number.isFinite(basePx) && basePx > 11) {
          const ratio = el.clientWidth / Math.max(el.scrollWidth, 1);
          const nextPx = Math.max(11, Math.floor(basePx * ratio * 10) / 10);
          el.style.fontSize = nextPx + "px";
          el.dataset.hzNumScaled = "1";
        }
      }
    }
  }

  /* --- Tier 2: Truncated Short Titles Detection & Frosted Popover --- */
  function hideTruncTip() {
    if (_tipTimer) {
      clearTimeout(_tipTimer);
      _tipTimer = null;
    }
    const prevAnchor = _tipAnchor;
    const prevTipId = _tipEl ? _tipEl.id : "";
    _tipAnchor = null;
    if (prevAnchor && prevTipId && prevAnchor.getAttribute && prevAnchor.getAttribute("aria-describedby") === prevTipId) {
      prevAnchor.removeAttribute("aria-describedby");
    }
    if (_tipEl) {
      _tipEl.setAttribute("aria-hidden", "true");
      _tipEl.classList.remove("is-visible");
      if (_tipEl.parentNode) {
        const ref = _tipEl;
        _tipEl = null;
        setTimeout(() => {
          if (ref && ref.parentNode && !ref.classList.contains("is-visible")) {
            ref.parentNode.removeChild(ref);
          }
        }, 200);
      } else {
        _tipEl = null;
      }
    }
  }

  function showTruncTip(el) {
    if (!el || !el.isConnected || !el.getBoundingClientRect) return false;
    const text = _cleanText(el);
    if (!text) return false;

    hideTruncTip();

    _tipUid += 1;
    const tipId = "hzTruncTip_" + _tipUid;
    const tip = document.createElement("div");
    tip.id = tipId;
    tip.className = "hz-trunc-tip";
    tip.setAttribute("role", "tooltip");
    tip.setAttribute("aria-hidden", "false");
    tip.textContent = text;
    tip.style.left = "0px";
    tip.style.top = "0px";
    document.body.appendChild(tip);
    _tipEl = tip;
    _tipAnchor = el;
    el.setAttribute("aria-describedby", tipId);

    const rect = el.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 375;
    const vh = window.innerHeight || document.documentElement.clientHeight || 812;
    const margin = 12;

    let left = rect.left + (rect.width / 2) - (tipRect.width / 2);
    left = Math.max(margin, Math.min(left, vw - tipRect.width - margin));

    let top = rect.top - tipRect.height - 8;
    if (top < margin) {
      top = Math.min(rect.bottom + 8, vh - tipRect.height - margin);
    }

    tip.style.left = Math.round(left) + "px";
    tip.style.top = Math.round(Math.max(margin, top)) + "px";

    requestAnimationFrame(() => {
      if (_tipEl === tip) tip.classList.add("is-visible");
    });

    _tipTimer = setTimeout(() => {
      if (_tipEl === tip) hideTruncTip();
    }, TIP_AUTOHIDE_MS);

    return true;
  }

  function _scanTier2Truncated(root) {
    if (_tipEl && (!_tipAnchor || !_tipAnchor.isConnected)) {
      hideTruncTip();
    }
    const scope = root && root.querySelectorAll ? root : document;
    const nodes = scope.querySelectorAll(TIER2_TRUNC_SEL);
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!el || el.clientWidth <= 0) continue;
      const fullText = _cleanText(el);
      const isTrunc = Boolean(fullText) && el.scrollWidth > el.clientWidth + 1;
      if (isTrunc) {
        if (el.getAttribute("data-hz-truncated") !== "1") {
          el.setAttribute("data-hz-truncated", "1");
        }
        if (el.getAttribute("title") !== fullText) {
          el.setAttribute("title", fullText);
          el.setAttribute("data-hz-auto-title", "1");
        }
      } else {
        if (el.getAttribute("data-hz-truncated") === "1") {
          el.removeAttribute("data-hz-truncated");
        }
        if (el.getAttribute("data-hz-auto-title") === "1") {
          el.removeAttribute("title");
          el.removeAttribute("data-hz-auto-title");
        }
      }
    }
  }

  /* --- Tier 3: Long-Form Collapsible Containers (.hz-expandable) --- */
  function _findToggleBtn(el) {
    const next = el && el.nextElementSibling;
    if (next && next.classList && next.classList.contains("hz-exp-btn")) {
      return next;
    }
    return null;
  }

  function _updateExpBtnState(btn, expanded) {
    if (!btn) return;
    btn.textContent = expanded ? "收起 ▴" : "展开全文 ▾";
    btn.setAttribute("aria-expanded", expanded ? "true" : "false");
  }

  function _scanTier3Expandables(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const nodes = scope.querySelectorAll(TIER3_EXP_SEL);
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!el || el.clientWidth <= 0) continue;
      let btn = _findToggleBtn(el);
      const parentEl = el.parentNode;
      if (parentEl && parentEl.nodeType === 1 && window.getComputedStyle) {
        const pcs = window.getComputedStyle(parentEl);
        if (pcs && (pcs.display === "flex" || pcs.display === "inline-flex") && String(pcs.flexDirection || "row").startsWith("row")) {
          if (el.classList.contains("hz-expandable")) {
            el.classList.remove("hz-expandable", "is-collapsed", "is-expanded");
            delete el.dataset.hzExpManual;
            delete el.dataset.hzExpSig;
          }
          if (btn && btn.parentNode) {
            btn.parentNode.removeChild(btn);
          }
          continue;
        }
      }
      const rawTxt = _cleanText(el);
      const expSig = rawTxt.length + ":" + rawTxt.slice(0, 24) + "|" + rawTxt.slice(-24);
      if (el.dataset.hzExpSig !== expSig) {
        el.dataset.hzExpSig = expSig;
        delete el.dataset.hzExpManual;
      }
      if (el.classList.contains("is-collapsed")) {
        el.classList.remove("is-collapsed");
      }
      const naturalHeight = el.scrollHeight;

      if (naturalHeight > COLLAPSE_THRESHOLD_PX) {
        if (!el.id) {
          _expUid += 1;
          el.id = "hzExpBox_" + _expUid;
        }
        el.classList.add("hz-expandable");
        const isManualOpen = el.dataset.hzExpManual === "1";
        if (isManualOpen) {
          el.classList.remove("is-collapsed");
          el.classList.add("is-expanded");
        } else {
          el.classList.add("is-collapsed");
          el.classList.remove("is-expanded");
        }
        if (!btn && parentEl) {
          btn = document.createElement("button");
          btn.type = "button";
          btn.className = "hz-exp-btn";
          btn.setAttribute("aria-controls", el.id);
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const nowOpen = el.classList.contains("is-collapsed");
            if (nowOpen) {
              el.classList.remove("is-collapsed");
              el.classList.add("is-expanded");
              el.dataset.hzExpManual = "1";
            } else {
              el.classList.remove("is-expanded");
              el.classList.add("is-collapsed");
              el.dataset.hzExpManual = "0";
            }
            _updateExpBtnState(btn, nowOpen);
          });
          parentEl.insertBefore(btn, el.nextSibling);
        }
        _updateExpBtnState(btn, isManualOpen);
      } else {
        if (el.classList.contains("hz-expandable")) {
          el.classList.remove("hz-expandable", "is-collapsed", "is-expanded");
          delete el.dataset.hzExpManual;
        }
        if (btn && btn.parentNode) {
          btn.parentNode.removeChild(btn);
        }
      }
    }
  }

  /* --- System 2.2: Quant Strategy Engine Telemetry Micro-Bar --- */
  function _deriveTelemetryMeta(heroCard) {
    let code = "V19·ALPHA-CN";
    let conf = 78;
    try {
      const live = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : null;
      const sid = live && live.currentStock ? String(live.currentStock.secid || "") : "";
      if (/^crypto\./i.test(sid)) {
        code = "V19·CRYPTO-24H";
      } else if (/^(105|106|107|116)\./.test(sid)) {
        code = "V19·GLOBAL-Q";
      } else if (/^(0\.30|1\.68)/.test(sid)) {
        code = "V19·20CM-MOM";
      } else if (live && live.autopilotMeta && live.autopilotMeta.exec_mode) {
        const mode = String(live.autopilotMeta.exec_mode).toUpperCase().slice(0, 8);
        code = "V19·" + mode;
      }

      const badge = heroCard ? heroCard.querySelector(".hero-top .badge") : null;
      if (badge) {
        const cls = badge.className || "";
        const txt = String(badge.textContent || "");
        if (cls.indexOf("up") >= 0 || cls.indexOf("ok") >= 0 || /买|强|突破|加仓/.test(txt)) {
          conf = 86;
        } else if (cls.indexOf("down") >= 0 || cls.indexOf("bad") >= 0 || /卖|离场|减仓|弱/.test(txt)) {
          conf = 74;
        } else if (cls.indexOf("warn") >= 0 || /观望|等待/.test(txt)) {
          conf = 68;
        }
      }

      if (live && live.currentStock && Number.isFinite(live.currentStock.bufferPct)) {
        const buf = live.currentStock.bufferPct;
        if (buf > 4) conf = Math.min(95, conf + 5);
        else if (buf < 0) conf = Math.max(48, conf - 8);
      }
    } catch (_) {
      // keep safe defaults
    }
    conf = Math.max(35, Math.min(96, Math.round(conf)));
    return { code, conf };
  }

  function mountTelemetry(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const heroes = scope.querySelectorAll(".ios-hero-card");
    for (let i = 0; i < heroes.length; i += 1) {
      const hero = heroes[i];
      const heroTop = hero.querySelector(".hero-top");
      if (!heroTop) continue;
      const meta = _deriveTelemetryMeta(hero);
      let bar = hero.querySelector(".hz-engine-telemetry");
      if (!bar) {
        bar = document.createElement("div");
        bar.className = "hz-engine-telemetry";
        bar.setAttribute("role", "status");
        bar.setAttribute("aria-label", "策略运行状态");

        const left = document.createElement("span");
        left.className = "hz-telemetry-left";

        const dot = document.createElement("span");
        dot.className = "hz-telemetry-dot";
        dot.setAttribute("aria-hidden", "true");

        const label = document.createElement("span");
        label.className = "hz-telemetry-label";
        label.textContent = "行情同步中";

        left.appendChild(dot);
        left.appendChild(label);

        const right = document.createElement("span");
        right.className = "hz-telemetry-meta";
        const codeEl = document.createElement("span");
        codeEl.className = "hz-telemetry-code";
        right.appendChild(codeEl);

        bar.appendChild(left);
        bar.appendChild(right);
        hero.insertBefore(bar, heroTop);
      }
      const lblNode = bar.querySelector(".hz-telemetry-label");
      const dotNode = bar.querySelector(".hz-telemetry-dot");
      const codeNode = bar.querySelector(".hz-telemetry-code");
      const _live = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : null;
      const _cs = (_live && _live.currentStock) || {};
      const _sid = String(_cs.secid || "");
      const _isOtc = /^of\./i.test(_sid) || _cs.asset_type === "otc_fund";
      const _isCry = /^crypto\./i.test(_sid);
      const _bj = new Date(Date.now() + 8 * 3600000), _wk = _bj.getUTCDay(), _hm = _bj.getUTCHours() * 60 + _bj.getUTCMinutes();
      const _inSess = _isCry || (!_isOtc && _wk >= 1 && _wk <= 5 && ((_hm >= 555 && _hm <= 690) || (_hm >= 780 && _hm <= 900)));
      const _stTxt = _isOtc ? "复权净值" : (_isCry ? "24H 实时" : (_inSess ? "盘中实时" : "收盘定稿"));
      const _stMode = _isOtc ? "is-nav" : (_inSess ? "is-live" : "is-closed");
      if (lblNode && lblNode.textContent !== _stTxt) lblNode.textContent = _stTxt;
      if (dotNode) { dotNode.classList.remove("is-live", "is-closed", "is-nav"); dotNode.classList.add(_stMode); }
      const _dtTxt = _cs.date ? String(_cs.date).slice(5) : "";
      if (codeNode && codeNode.textContent !== _dtTxt) codeNode.textContent = _dtTxt;
    }
  }

  /* --- System 2.3: Data Update Micro-Pulse --- */
  function pulse(el) {
    if (!el || !el.classList) return;
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (_pulseTimers && _pulseTimers.has(el)) {
      clearTimeout(_pulseTimers.get(el));
      _pulseTimers.delete(el);
    }
    el.classList.remove("hz-data-pulse");
    // force reflow so repeated pulses replay cleanly
    void el.offsetWidth;
    el.classList.add("hz-data-pulse");
    const timerId = setTimeout(() => {
      if (_pulseTimers && _pulseTimers.get(el) === timerId) {
        _pulseTimers.delete(el);
      }
      el.classList.remove("hz-data-pulse");
    }, 580);
    if (_pulseTimers) _pulseTimers.set(el, timerId);
    const onEnd = () => {
      if (_pulseTimers && _pulseTimers.get(el) !== timerId) return;
      if (_pulseTimers) {
        clearTimeout(timerId);
        _pulseTimers.delete(el);
      }
      el.classList.remove("hz-data-pulse");
    };
    el.addEventListener("animationend", onEnd, { once: true });
  }

  /* --- System 2.3b: Lightweight Quote Price Change Micro-Pulse Wiring (Direct Observer Only) --- */
  function _isPricePlaceholder(txt) {
    if (!txt) return true;
    const compact = txt.replace(/\s+/g, "");
    return !compact || compact === "--" || compact === "—" || /^[-—–·.¥$€£HKUS]+$/.test(compact) || compact === "N/A";
  }

  function _attachPriceLeafObservers(el, obs) {
    if (!el || !obs || !el.querySelectorAll) return;
    const leafSpans = el.querySelectorAll(".hero-int, .hero-dec");
    for (let j = 0; j < leafSpans.length; j += 1) {
      const leaf = leafSpans[j];
      if (!leaf || (_observedPriceLeaves && _observedPriceLeaves.has(leaf))) continue;
      if (_observedPriceLeaves) _observedPriceLeaves.add(leaf);
      obs.observe(leaf, { childList: true, characterData: true, subtree: false });
    }
  }

  function _checkPricePulse(el) {
    if (!el) return;
    if (_priceObservers && _priceObservers.has(el)) {
      _attachPriceLeafObservers(el, _priceObservers.get(el));
    }
    if (!_lastPriceText) return;
    const nextTxt = _cleanText(el);
    if (_isPricePlaceholder(nextTxt)) return;
    const prevTxt = _lastPriceText.get(el);
    _lastPriceText.set(el, nextTxt);
    if (prevTxt !== undefined && prevTxt !== nextTxt) {
      pulse(el);
    }
  }

  function _watchQuotePrices(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const priceEls = scope.querySelectorAll(QUOTE_PRICE_SEL);
    for (let i = 0; i < priceEls.length; i += 1) {
      const el = priceEls[i];
      if (!el) continue;
      if (_observedPriceEls && !_observedPriceEls.has(el) && typeof MutationObserver === "function") {
        _observedPriceEls.add(el);
        const obs = new MutationObserver(() => {
          _checkPricePulse(el);
        });
        if (_priceObservers) _priceObservers.set(el, obs);
        obs.observe(el, { childList: true, characterData: true, subtree: false });
        _attachPriceLeafObservers(el, obs);
      }
      _checkPricePulse(el);
    }
  }

  /* --- Unified Scan & Lightweight Event/Observer Wiring --- */
  function scan(root) {
    const target = root || document;
    if (_tipEl && (!_tipAnchor || !_tipAnchor.isConnected)) {
      hideTruncTip();
    }
    mountTelemetry(target);
    _scanTier1Numeric(target);
    _scanTier2Truncated(target);
    _scanTier3Expandables(target);
    _watchQuotePrices(target);
  }

  function scheduleScan(arg) {
    const delayMs = typeof arg === "number" && Number.isFinite(arg)
      ? Math.max(0, arg)
      : (arg === true ? 0 : 90);
    if (delayMs > 0) {
      if (_scanDelayTimer) clearTimeout(_scanDelayTimer);
      _scanDelayTimer = setTimeout(() => {
        _scanDelayTimer = null;
        scheduleScan(0);
      }, delayMs);
      return;
    }
    if (_scanRaf) return;
    _scanRaf = requestAnimationFrame(() => {
      _scanRaf = 0;
      scan(document);
    });
  }

  function _bindListeners() {
    document.addEventListener("pointerdown", (ev) => {
      _cancelLongPress();
      const target = ev.target;
      const truncEl = target && target.closest ? target.closest('[data-hz-truncated="1"]') : null;
      if (!truncEl || !_isInteractiveTrunc(truncEl)) return;
      _lpTarget = truncEl;
      _lpStartX = typeof ev.clientX === "number" ? ev.clientX : 0;
      _lpStartY = typeof ev.clientY === "number" ? ev.clientY : 0;
      _lpTimer = setTimeout(() => {
        _lpTimer = null;
        const activeTarget = _lpTarget;
        _lpTarget = null;
        if (activeTarget && activeTarget.isConnected) {
          _suppressClickUntil = Date.now() + 500;
          showTruncTip(activeTarget);
        }
      }, LONG_PRESS_MS);
    }, true);

    document.addEventListener("pointermove", (ev) => {
      if (!_lpTimer) return;
      const dx = (typeof ev.clientX === "number" ? ev.clientX : 0) - _lpStartX;
      const dy = (typeof ev.clientY === "number" ? ev.clientY : 0) - _lpStartY;
      if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_PX) {
        _cancelLongPress();
      }
    }, { passive: true, capture: true });

    document.addEventListener("pointerup", _cancelLongPress, { passive: true, capture: true });
    document.addEventListener("pointercancel", _cancelLongPress, { passive: true, capture: true });

    document.addEventListener("click", (ev) => {
      if (Date.now() < _suppressClickUntil) {
        ev.preventDefault();
        ev.stopPropagation();
        _suppressClickUntil = 0;
        return;
      }
      const target = ev.target;
      if (_tipEl && target && _tipEl.contains(target)) {
        return;
      }
      const truncEl = target && target.closest ? target.closest('[data-hz-truncated="1"]') : null;
      if (truncEl) {
        if (_isInteractiveTrunc(truncEl)) {
          if (_tipEl) hideTruncTip();
          return;
        }
        if (_tipEl && _tipAnchor === truncEl) {
          hideTruncTip();
        } else {
          showTruncTip(truncEl);
        }
        return;
      }
      if (_tipEl) {
        hideTruncTip();
      }
      if (target && target.closest && target.closest("#iosTabbar, .seg-btn, #quoteSubSeg, .chip-row")) {
        scheduleScan(90);
      }
    }, true);

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && _tipEl) hideTruncTip();
    });

    document.addEventListener("scroll", () => {
      _cancelLongPress();
      if (_tipEl) hideTruncTip();
    }, { passive: true, capture: true });

    window.addEventListener("resize", () => {
      hideTruncTip();
      scheduleScan(80);
    }, { passive: true });

    window.addEventListener("orientationchange", () => {
      hideTruncTip();
      scheduleScan(120);
    }, { passive: true });

    window.addEventListener("hashchange", hideTruncTip);
    window.addEventListener("popstate", hideTruncTip);

    const scrollEl = document.getElementById("iosScroll");
    if (scrollEl && typeof MutationObserver === "function") {
      const scrollObs = new MutationObserver(() => {
        if (_tipEl && (!_tipAnchor || !_tipAnchor.isConnected)) hideTruncTip();
        scheduleScan(0);
        scheduleScan(140);
      });
      scrollObs.observe(scrollEl, { childList: true, subtree: false });
    }

    const sheetEl = document.getElementById("sheetPanel");
    if (sheetEl && typeof MutationObserver === "function") {
      const sheetObs = new MutationObserver(() => {
        if (_tipEl && (!_tipAnchor || !_tipAnchor.isConnected)) hideTruncTip();
        scheduleScan(60);
      });
      sheetObs.observe(sheetEl, { childList: true, subtree: false });
    }

    try {
      if (window.HaoziEventBus && typeof window.HaoziEventBus.on === "function") {
        ["theme:changed", "watchlist:changed", "portfolio:changed", "alerts:changed", "sheet:changed"].forEach((evt) => {
          window.HaoziEventBus.on(evt, () => {
            hideTruncTip();
            scheduleScan(60);
          });
        });
      }
    } catch (_) {}
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      _bindListeners();
      scheduleScan(0);
      scheduleScan(240);
    }, { once: true });
  } else {
    _bindListeners();
    scheduleScan(0);
    scheduleScan(240);
  }

  window.HaoziSmartText = Object.freeze({
    version: (window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0",
    scan,
    scheduleScan,
    showTruncTip,
    hideTruncTip,
    showTipFor: showTruncTip,
    hideTip: hideTruncTip,
    mountTelemetry,
    pulse,
  });
})();

/* ==================== v20.5.0: HaoziIntradayKit (Unified True Intraday Visuals, 4-State Sparks & TZ Sync) ==================== */
(() => {
  "use strict";
  if (window.HaoziIntradayKit && window.HaoziIntradayKit.version === ((window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0")) return;

  let _sparkSvgUid = 0;

  function _esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function _withAlpha(col, a) {
    const s = String(col || "").trim();
    if (!s) return `rgba(212,180,131,${a})`;
    if (s.startsWith("#")) {
      let hex = s.slice(1);
      if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
      if (hex.length >= 6) {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          return `rgba(${r},${g},${b},${a})`;
        }
      }
    }
    const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(s);
    if (m) return `rgba(${m[1]},${m[2]},${m[3]},${a})`;
    return s;
  }

  function _fmtPx(v, dec) {
    const n = Number(v);
    if (!Number.isFinite(n)) return "--";
    const base = Number.isFinite(Number(dec)) ? Math.max(0, Math.min(8, Number(dec))) : 2;
    const a = Math.abs(n);
    const eff = a > 0 && a < 0.0001 ? Math.max(base, 8)
      : (a > 0 && a < 0.001 ? Math.max(base, 7)
      : (a > 0 && a < 0.01 ? Math.max(base, 6)
      : (a > 0 && a < 0.1 ? Math.max(base, 5)
      : (a > 0 && a < 1 ? Math.max(base, 4) : base))));
    return n.toFixed(Math.min(8, eff));
  }

  function _upDownCls(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || Math.abs(n) < 1e-6) return "";
    return n > 0 ? "c-up" : "c-down";
  }

  function _fmtVolShort(v, opts) {
    if (typeof window !== "undefined" && window.HaoziFmt && typeof window.HaoziFmt.formatVolume === "function") {
      return window.HaoziFmt.formatVolume(v, Object.assign({ compact: true }, opts || {}));
    }
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return "--";
    if (n >= 100000000) return `${(n / 100000000).toFixed(2)}亿`;
    if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
    return String(Math.round(n));
  }

  function _prefersReducedMotion() {
    try {
      return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (_) {
      return false;
    }
  }

  function getMarketNowInfo(region, nowDate) {
    const reg = String(region || "CN").toUpperCase();
    const now = nowDate instanceof Date ? nowDate : new Date();
    const tz = reg === "US" ? "America/New_York" : "Asia/Shanghai";
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
        weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
      }).formatToParts(now);
      const getP = (t) => (parts.find((x) => x.type === t) || {}).value || "";
      const y = getP("year");
      const mo = getP("month");
      const da = getP("day");
      const hhNum = Number(getP("hour") || 0) % 24;
      const rawMm = Number(getP("minute") || 0);
      const mmNum = reg === "CRYPTO" ? Math.floor(rawMm / 5) * 5 : rawMm;
      const wd = getP("weekday");
      return {
        dateStr: `${y}-${mo}-${da}`,
        hhmm: `${String(hhNum).padStart(2, "0")}:${String(mmNum).padStart(2, "0")}`,
        mins: hhNum * 60 + mmNum,
        weekday: wd,
      };
    } catch (_) {
      let offsetH = 8;
      if (reg === "US") {
        const y = now.getUTCFullYear();
        const mar1Dow = new Date(Date.UTC(y, 2, 1)).getUTCDay();
        const dstStartUtc = Date.UTC(y, 2, 1 + ((7 - mar1Dow) % 7) + 7, 7, 0, 0);
        const nov1Dow = new Date(Date.UTC(y, 10, 1)).getUTCDay();
        const dstEndUtc = Date.UTC(y, 10, 1 + ((7 - nov1Dow) % 7), 6, 0, 0);
        offsetH = (now.getTime() >= dstStartUtc && now.getTime() < dstEndUtc) ? -4 : -5;
      }
      const shifted = new Date(now.getTime() + offsetH * 3600000);
      const y = shifted.getUTCFullYear();
      const mo = String(shifted.getUTCMonth() + 1).padStart(2, "0");
      const da = String(shifted.getUTCDate()).padStart(2, "0");
      const hhNum = shifted.getUTCHours();
      const rawMm = shifted.getUTCMinutes();
      const mmNum = reg === "CRYPTO" ? Math.floor(rawMm / 5) * 5 : rawMm;
      const hh = String(hhNum).padStart(2, "0");
      const mm = String(mmNum).padStart(2, "0");
      const wdMap = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      return {
        dateStr: `${y}-${mo}-${da}`,
        hhmm: `${hh}:${mm}`,
        mins: hhNum * 60 + mmNum,
        weekday: wdMap[shifted.getUTCDay()] || "",
      };
    }
  }

  function isIndexAsset(secid, intraday, meta) {
    if (intraday && intraday.is_index === true) return true;
    if (meta && String(meta.asset_type || "").toLowerCase() === "index") return true;
    const s = String(secid || "").trim();
    return /^(1\.000001|1\.000300|1\.000905|1\.000852|1\.000688|0\.399001|0\.399006|0\.399005|0\.399300|100\.HSI|100\.HSTECH|100\.NDX|100\.SPX|100\.DJIA)$/i.test(s);
  }

  function _normMmDd(rawDate) {
    const s = String(rawDate || "").trim();
    if (!s) return "";
    const m = /(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m) return `${m[2]}-${m[3]}`;
    if (/^\d{8}$/.test(s)) return `${s.slice(4, 6)}-${s.slice(6, 8)}`;
    const m2 = /^(\d{2})-(\d{2})$/.exec(s);
    return m2 ? s : "";
  }

  function resolveStatus(intraday, opts) {
    if (opts && opts.loading) return "loading";
    if (!intraday || typeof intraday !== "object") return "unavailable";
    const explicit = String(intraday.status || "").trim().toLowerCase();
    const pts = Array.isArray(intraday.points) ? intraday.points : [];
    const hasValid = pts.some((pt) => pt && pt.p !== null && pt.p !== undefined && pt.p !== "" && Number.isFinite(Number(pt.p)) && Number(pt.p) > 0);
    if (explicit === "loading") return "loading";
    if (explicit === "unavailable" || !hasValid) return "unavailable";
    if (intraday._fromCache) return "cached";
    const td = String(intraday.trade_date || intraday.date || "").slice(0,10);
    if (/^[01]\./.test(String(intraday.secid || "")) && /^\d{4}-\d{2}-\d{2}$/.test(td)
        && td < new Date(Date.now() + 28800000).toISOString().slice(0,10)) return "prev_day";
    if (["auction","post_close","lunch","prev_day"].includes(explicit)) return explicit;
    if (intraday.is_open === false || intraday.stale === true) return "prev_day";
    return "live";
  }

  function saveIntraLkg(secid, data) {
    if (!secid || !data || !Array.isArray(data.points) || !data.points.length) return;
    try {
      const key = "hz_v2024_intra_lkg";
      const map = JSON.parse(localStorage.getItem(key) || "{}");
      map[secid] = { ts: Date.now(), data };
      const ks = Object.keys(map);
      if (ks.length > 12) { ks.sort((a, b) => (map[a].ts || 0) - (map[b].ts || 0)).slice(0, ks.length - 12).forEach((k) => delete map[k]); }
      localStorage.setItem(key, JSON.stringify(map));
    } catch (_) {}
  }
  function loadIntraLkg(secid) {
    if (!secid) return null;
    try {
      const map = JSON.parse(localStorage.getItem("hz_v2024_intra_lkg") || "{}");
      const hit = map && map[secid];
      if (hit && hit.data && Array.isArray(hit.data.points) && hit.data.points.length && (Date.now() - (hit.ts || 0)) < 18 * 3600 * 1000) {
        if (hit.data.secid && hit.data.secid !== secid) return null;
        return { ...hit.data, secid, _fromCache: true, status:"cached" };
      }
    } catch (_) {}
    return null;
  }

  function formatStatusCapsule(status, dateStr) {
    const st = String(status || "unavailable").toLowerCase();
    const mmdd = _normMmDd(dateStr);
    if (st === "cached") return { text: mmdd ? "缓存 " + mmdd : "缓存分时", cls: "hz-intra-pill is-prev" };
    if (st === "us_overnight") return { text: "● 美股夜盘 23/5", cls: "hz-intra-pill is-live" };
    if (st === "us_pre") return { text: "● 美股盘前 23/5", cls: "hz-intra-pill is-live" };
    if (st === "us_post") return { text: "● 美股盘后 23/5", cls: "hz-intra-pill is-live" };
    if (st === "live") return { text: "● 盘中实时", cls: "hz-intra-pill is-live" };
    if (st === "auction") return { text: mmdd ? `◷ 集合竞价 ${mmdd}` : "◷ 集合竞价", cls: "hz-intra-pill is-live" };
    if (st === "lunch") return { text: mmdd ? `☕ 午间休市 · ${mmdd} 早盘` : "☕ 午间休市 · 早盘分时", cls: "hz-intra-pill is-prev" };
    if (st === "post_close") return { text: mmdd ? `◷ 今日已收盘 ${mmdd}` : "◷ 今日已收盘", cls: "hz-intra-pill is-prev" };
    if (st === "prev_day") {
      return { text: mmdd ? `◷ 历史分时 ${mmdd}` : "◷ 历史分时", cls: "hz-intra-pill is-prev" };
    }
    if (st === "loading") return { text: "分时获取中…", cls: "hz-intra-pill is-loading" };
    return { text: "暂无分时", cls: "hz-intra-pill is-unavail" };
  }

  function formatReadoutParts(pt, prevCArg, opts) {
    const o = opts || {};
    const dec = Number.isFinite(Number(o.dec)) ? Number(o.dec) : 2;
    const status = o.status || (pt ? "prev_day" : "unavailable");
    const cap = formatStatusCapsule(status, o.dateStr);
    if (!pt) return [{ t: cap.text, cls: cap.cls }];
    const px = Number(pt.p);
    const pc = Number(prevCArg);
    const diff = (Number.isFinite(px) && Number.isFinite(pc) && pc > 0) ? (px - pc) : null;
    const pct = diff != null ? (diff / pc) * 100 : null;
    const sg = diff != null ? (diff > 0 ? "+" : (diff < 0 ? "-" : "")) : "";
    const chgCls = _upDownCls(pct);
    const avgVal = (!o.isIndex && pt.avg != null && Number.isFinite(Number(pt.avg)) && Number(pt.avg) > 0) ? Number(pt.avg) : null;
    const avgDev = (avgVal != null && Number.isFinite(px)) ? ((px - avgVal) / avgVal) * 100 : null;
    const avgDevSg = avgDev != null ? (avgDev > 0 ? "+" : (avgDev < 0 ? "-" : "")) : "";
    const vv = Number(pt.v ?? pt.vol ?? 0);
    const vFmt = (Number.isFinite(vv) && vv > 0) ? _fmtVolShort(vv, { unit: o.volumeUnit, secid: o.secid, compact: false }) : "--";
    const vTxt = vFmt !== "--" ? `量 ${vFmt}` : "";
    return [
      { t: cap.text, cls: cap.cls },
      pt.t || "",
      { t: `价 ${_fmtPx(pt.p, dec)}`, cls: chgCls },
      pct != null ? { t: `${sg}${Math.abs(pct).toFixed(2)}% (${sg}${Math.abs(diff).toFixed(dec)})`, cls: chgCls } : "",
      avgVal != null ? `均 ${_fmtPx(avgVal, dec)}` : "",
      avgDev != null ? { t: `偏 ${avgDevSg}${Math.abs(avgDev).toFixed(2)}%`, cls: _upDownCls(avgDev) } : "",
      vTxt,
    ].filter(Boolean);
  }

  function formatLandscapeHudRight(pt, prevCArg, opts) {
    const o = opts || {};
    const dec = Number.isFinite(Number(o.dec)) ? Number(o.dec) : 2;
    const status = o.status || (pt ? "prev_day" : "unavailable");
    const cap = formatStatusCapsule(status, o.dateStr);
    const capHtml = `<span class="${_esc(cap.cls)}">${_esc(cap.text)}</span>`;
    if (!pt) return capHtml;
    const pc = Number(prevCArg);
    const px = Number(pt.p);
    const diff = (Number.isFinite(pc) && pc > 0 && Number.isFinite(px)) ? (px - pc) : null;
    const pct = diff != null ? (diff / pc) * 100 : null;
    const sg = diff != null ? (diff > 0 ? "+" : (diff < 0 ? "-" : "")) : "";
    const avgVal = (!o.isIndex && pt.avg != null && Number.isFinite(Number(pt.avg)) && Number(pt.avg) > 0) ? Number(pt.avg) : null;
    const avgDev = (avgVal != null && Number.isFinite(px)) ? ((px - avgVal) / avgVal) * 100 : null;
    const avgDevSg = avgDev != null ? (avgDev > 0 ? "+" : (avgDev < 0 ? "-" : "")) : "";
    return [
      capHtml,
      `<span class="hz-ls-kv">${_esc(pt.t || "")}</span>`,
      `<span class="hz-ls-kv">价<b class="${_upDownCls(pct)}">${_fmtPx(pt.p, dec)}</b></span>`,
      pct != null ? `<span class="hz-ls-kv"><b class="${_upDownCls(pct)}">${sg}${Math.abs(pct).toFixed(2)}% (${sg}${Math.abs(diff).toFixed(dec)})</b></span>` : "",
      avgVal != null ? `<span class="hz-ls-kv">均<b>${_fmtPx(avgVal, dec)}</b></span>` : "",
      avgDev != null ? `<span class="hz-ls-kv">偏<b class="${_upDownCls(avgDev)}">${avgDevSg}${Math.abs(avgDev).toFixed(2)}%</b></span>` : "",
      `<span class="hz-ls-kv">量<b>${_fmtVolShort(pt.v ?? pt.vol, { unit: o.volumeUnit, secid: o.secid, compact: true })}</b></span>`,
    ].filter(Boolean).join("");
  }

  function renderLoadingSkeletonHTML() {
    return `<div class="hz-intra-skel" role="status" aria-live="polite"><div class="hz-intra-skel-wave" aria-hidden="true"></div><span class="hz-intra-skel-txt">分时获取中…</span></div>`;
  }

  function renderUnavailableHTML(titleText) {
    const msg = _esc(titleText || "暂无分时数据");
    return `<div class="empty-box" style="padding:84px 12px"><p style="margin:0 0 10px">${msg}</p><button type="button" class="ios-btn sm primary" id="btnRetryIntra">重新获取分时</button></div>`;
  }

  function buildIntradayChartOption(cfg) {
    const c = cfg || {};
    const intraday = c.intraday || null;
    const quote = c.quote || {};
    const meta = c.meta || {};
    const secid = String(c.secid || (intraday && intraday.secid) || "");
    const pts = (intraday && Array.isArray(intraday.points)) ? intraday.points : [];
    const validPts = pts.filter((pt) => pt && pt.p !== null && pt.p !== undefined && pt.p !== "" && Number.isFinite(Number(pt.p)) && Number(pt.p) > 0);
    const status = resolveStatus(intraday, { loading: false });
    const dateStr = String((intraday && (intraday.trade_date || intraday.date)) || "");
    if (!validPts.length) {
      return { ok: false, status: "unavailable", dateStr, alignedPts: null, prevC: null, lastValidPt: null };
    }

    const firstValidPt = validPts[0];
    const lastValidPt = validPts[validPts.length - 1];
    // Priority: intraday.prev_close -> quote.prev_close -> firstValidPt.p
    const rawIntraPc = Number(intraday && intraday.prev_close);
    const rawQuotePc = Number(quote && quote.prev_close);
    const prevC = (Number.isFinite(rawIntraPc) && rawIntraPc > 0)
      ? rawIntraPc
      : ((Number.isFinite(rawQuotePc) && rawQuotePc > 0) ? rawQuotePc : Number(firstValidPt.p));

    const isIdx = isIndexAsset(secid, intraday, meta);
    const dec = Number.isFinite(Number(c.dec)) ? Number(c.dec) : 2;
    const isLight = Boolean(c.isLight);
    const isLs = Boolean(c.isLs);
    const colors = c.colors || {};
    const colUp = colors.colUp || "#ff6b86";
    const colDown = colors.colDown || "#22dfa4";
    const colAcc = colors.colAcc || "#d4b483";
    const colSub = colors.colSub || "#94a3b8";
    const colGrid = colors.colGrid || (isLight ? "rgba(15,23,42,0.09)" : "rgba(148,163,184,0.12)");
    const colAvg = "#E8C682";
    const calcPad = typeof c.calcChartRightPad === "function"
      ? c.calcChartRightPad
      : ((vals, fn) => {
          let mx = 4;
          for (const v of (vals || [])) mx = Math.max(mx, String(fn(v)).length);
          return Math.max(48, Math.min(82, mx * 7 + 16));
        });

    const isHkMkt = /^(116|124)\./.test(secid);
    const isUsMkt = /^(100|105|106|107)\./.test(secid);
    const isCryptoMkt = /^crypto\./i.test(secid);
    const skelSlots = [];
    const pushMins = (fromM, toM) => {
      for (let m = fromM; m <= toM; m++) {
        skelSlots.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
      }
    };
    // Preserve 13:00 afternoon open point (no longer discarded)
    if (isHkMkt) { pushMins(9 * 60 + 30, 12 * 60); pushMins(13 * 60, 16 * 60); }
    else if (isUsMkt) { pushMins(9 * 60 + 30, 16 * 60); }
    else { pushMins(9 * 60 + 30, 11 * 60 + 30); pushMins(13 * 60, 15 * 60); }

    const skelMap = new Map();
    skelSlots.forEach((t, i) => skelMap.set(t, i));
    let mktHit = 0;
    const slotPts = new Array(skelSlots.length).fill(null);
    pts.forEach((pt) => {
      if (!pt) return;
      const m = /(\d{1,2}):(\d{2})/.exec(String(pt.t || ""));
      if (!m) return;
      const hhmm = `${String(Number(m[1])).padStart(2, "0")}:${m[2]}`;
      const si = skelMap.has(hhmm) ? skelMap.get(hhmm) : -1;
      if (si >= 0) { slotPts[si] = pt; mktHit++; }
    });
    // v31.4.0: 美股若含夜盘/盘前/盘后扩展时段点位（<09:30 或 >16:00），自动切连续全时段轴，不截断夜盘
    const hasUsExtendedPts = isUsMkt && pts.some((pt) => {
      const mm = /(\d{1,2}):(\d{2})/.exec(String((pt && pt.t) || ""));
      if (!mm) return false;
      const hm = Number(mm[1]) * 100 + Number(mm[2]);
      return hm < 930 || hm > 1600;
    });
    const useSkel = !isCryptoMkt && !hasUsExtendedPts && mktHit >= Math.max(1, Math.floor(pts.length * 0.5));
    const times = useSkel ? skelSlots : pts.map((x) => x.t);
    const alignedPts = useSkel ? slotPts : pts;

    let maxDev = 0;
    let hiPx = -Infinity;
    let loPx = Infinity;
    let hiIdx = -1;
    let loIdx = -1;
    let lastValidIdx = -1;
    let lastValidPx = null;
    const priceData = new Array(alignedPts.length).fill(null);
    const avgData = new Array(alignedPts.length).fill(null);
    const vBars = new Array(alignedPts.length).fill(null);
    let prevValidP = prevC;
    let hasAvg = false;

    for (let i = 0; i < alignedPts.length; i++) {
      const pt = alignedPts[i];
      if (!pt || pt.p === null || pt.p === undefined || pt.p === "") continue;
      const px = Number(pt.p);
      if (!Number.isFinite(px) || px <= 0) continue;
      priceData[i] = px;
      lastValidIdx = i;
      lastValidPx = px;
      maxDev = Math.max(maxDev, Math.abs(px - prevC));
      if (px > hiPx) { hiPx = px; hiIdx = i; }
      if (px < loPx) { loPx = px; loIdx = i; }
      if (!isIdx && pt.avg != null && Number.isFinite(Number(pt.avg)) && Number(pt.avg) > 0) {
        const _avgV = Number(pt.avg);
        avgData[i] = _avgV;
        hasAvg = true;
        maxDev = Math.max(maxDev, Math.abs(_avgV - prevC));
      }
      const vv = Number(pt.v ?? pt.vol ?? 0) || 0;
      const up = px >= prevValidP;
      vBars[i] = { value: vv, itemStyle: { color: _withAlpha(up ? colUp : colDown, 0.72) } };
      prevValidP = px;
    }
    for (let i = lastValidIdx + 1; i < alignedPts.length; i++) {
      priceData[i] = null;
      avgData[i] = null;
      vBars[i] = null;
    }

    const padDev = Math.max(maxDev * 1.1, prevC * 0.004, prevC < 0.01 ? Math.max(prevC * 0.002, 1e-8) : (prevC < 1 ? 0.0001 : 0.01));
    const yMin = Math.max(0, prevC - padDev);
    const yMax = prevC + padDev;
    const pctSpan = prevC > 0 ? (padDev / prevC) * 100 : 1;
    const leftPad = dec >= 6
      ? Math.max(66, Math.min(96, calcPad([yMin, prevC, yMax], (v) => _fmtPx(v, dec)) - 6))
      : Math.max(46, Math.min(72, calcPad([yMin, prevC, yMax], (v) => _fmtPx(v, dec)) - 12));
    const rightPad = Math.max(60, Math.min(78, calcPad([-pctSpan, 0, pctSpan], (v) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`) - 2));

    const lastP = Number(lastValidPx);
    const intraColor = Number.isFinite(lastP) ? (lastP > prevC ? colUp : (lastP < prevC ? colDown : colAcc)) : colAcc;
    const zeroRatio = Math.max(0.06, Math.min(0.94, (yMax - prevC) / Math.max(1e-9, yMax - yMin)));
    const areaGrad = (window.echarts && window.echarts.graphic)
      ? new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: _withAlpha(colUp, 0.24) },
          { offset: Math.max(0.02, zeroRatio - 0.01), color: _withAlpha(colUp, 0.03) },
          { offset: zeroRatio, color: _withAlpha(colSub, 0.01) },
          { offset: Math.min(0.98, zeroRatio + 0.01), color: _withAlpha(colDown, 0.03) },
          { offset: 1, color: _withAlpha(colDown, 0.22) },
        ])
      : _withAlpha(intraColor, 0.14);

    const intraMarkPts = [];
    const _v317SkinAcc = (() => {
      try {
        const s = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement).getPropertyValue("--lx").trim() : "";
        return s || colAcc || "#b794f4";
      } catch (_) { return colAcc || "#b794f4"; }
    })();
    const _v317PillBg = isLight ? "rgba(255,255,255,0.92)" : "rgba(11,17,32,0.86)";
    if (hiIdx >= 0 && loIdx >= 0 && hiPx > loPx) {
      intraMarkPts.push(
        {
          name: "日高", silent: true, coord: [hiIdx, hiPx], value: `高 ${_fmtPx(hiPx, dec)}`,
          symbol: "circle", symbolSize: 5, itemStyle: { color: colUp },
          label: { show: true, position: "top", distance: 4, color: colUp, fontSize: 10, fontWeight: 700, backgroundColor: _v317PillBg, borderColor: _withAlpha(colUp, 0.75), borderWidth: 1, padding: [2, 5], borderRadius: 4 },
        },
        {
          name: "日低", silent: true, coord: [loIdx, loPx], value: `低 ${_fmtPx(loPx, dec)}`,
          symbol: "circle", symbolSize: 5, itemStyle: { color: colDown },
          label: { show: true, position: "bottom", distance: 4, color: colDown, fontSize: 10, fontWeight: 700, backgroundColor: _v317PillBg, borderColor: _withAlpha(colDown, 0.75), borderWidth: 1, padding: [2, 5], borderRadius: 4 },
        }
      );
    }

    const markLineData = [
      {
        yAxis: prevC,
        lineStyle: { color: colSub, type: [4, 4], width: 1.1, opacity: 0.72 },
        label: {
          show: prevC > 0,
          position: "insideStartTop",
          distance: 4,
          formatter: () => `昨收 ${_fmtPx(prevC, dec)}`,
          color: colSub,
          backgroundColor: _v317PillBg,
          borderColor: _withAlpha(colSub, 0.35),
          borderWidth: 1,
          borderRadius: 4,
          padding: [1, 5],
          fontSize: 9.5,
          fontWeight: 600,
        },
      },
    ];
    if (lastValidPx != null && Number.isFinite(lastValidPx)) {
      markLineData.push({
        yAxis: lastValidPx,
        lineStyle: { color: _withAlpha(intraColor, 0.52), type: "dotted", width: 1.1 },
        label: {
          show: true,
          position: "end",
          distance: 4,
          formatter: () => _fmtPx(lastValidPx, dec),
          color: "#ffffff",
          backgroundColor: intraColor,
          borderRadius: 4,
          padding: [2, 6],
          fontSize: 10,
          fontWeight: 700,
        },
      });
    }

    const intraSeries = [
      {
        name: "现价",
        type: "line",
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: priceData,
        smooth: 0.14,
        symbol: "circle",
        symbolSize: 6,
        showSymbol: false,
        connectNulls: true,
        lineStyle: maxDev <= Math.max(prevC * 1e-6, 1e-12)
          ? { width: 2.2, color: colAcc, cap: "round", join: "round", shadowBlur: 7, shadowColor: _withAlpha(colAcc, 0.30) }
          : { width: 2.2, cap: "round", join: "round", shadowBlur: 7, shadowColor: _withAlpha(intraColor, 0.30) },
        emphasis: { scale: 1.5, itemStyle: { color: intraColor, borderColor: "#ffffff", borderWidth: 1.5, shadowBlur: 12, shadowColor: _withAlpha(intraColor, 0.72) } },
        areaStyle: { color: areaGrad, origin: prevC > 0 ? prevC : "auto" },
        markLine: { symbol: "none", silent: true, animation: false, data: markLineData },
        markPoint: intraMarkPts.length ? { data: intraMarkPts } : undefined,
      },
    ];

    if (!isIdx && hasAvg) {
      intraSeries.push({
        name: "均价",
        type: "line",
        xAxisIndex: 0,
        yAxisIndex: 0,
        data: avgData,
        smooth: 0.18,
        showSymbol: false,
        connectNulls: true,
        lineStyle: { color: colAvg, width: 1.65, opacity: 0.94, cap: "round" },
      });
    }

    const ma15Intra = priceData.map((_, idx) => {
      if (priceData[idx] == null) return null;
      let sum = 0, cnt = 0;
      for (let j = Math.max(0, idx - 14); j <= idx; j += 1) {
        if (priceData[j] != null) { sum += Number(priceData[j]); cnt += 1; }
      }
      return cnt >= 3 ? Number((sum / cnt).toFixed(4)) : null;
    });
    intraSeries.push({
      name: "分时15均",
      type: "line",
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: ma15Intra,
      smooth: 0.22,
      showSymbol: false,
      connectNulls: true,
      lineStyle: { color: _v317SkinAcc, width: 1.3, type: [4, 3], opacity: 0.80, cap: "round" },
    });
    const _extractHHMM = value => {
      const m = /(\d{1,2}):(\d{2})/.exec(String(value || ""));
      return m ? m[1].padStart(2, "0") + ":" + m[2] : "";
    };
    const benchDate = intraday?.benchmark_intraday?.trade_date || intraday?.benchmark_intraday?.date;
    const benchObj = ((!benchDate || !dateStr || benchDate === dateStr) && !isIdx && intraday && intraday.benchmark_intraday && Array.isArray(intraday.benchmark_intraday.points) && Number(intraday.benchmark_intraday.prev_close) > 0 && prevC > 0)
      ? intraday.benchmark_intraday
      : null;
    if (benchObj) {
      const bMap = new Map();
      const bPrev = Number(benchObj.prev_close);
      for (let i = 0; i < benchObj.points.length; i += 1) {
        const bp = benchObj.points[i];
        const bt = _extractHHMM(bp && bp.t);
        const bv = Number(bp && bp.p);
        if (bt && Number.isFinite(bv) && bv > 0) bMap.set(bt, prevC * (bv / bPrev));
      }
      const bData = times.map((t, idx) => (priceData[idx] != null && bMap.has(_extractHHMM(t)) ? Number(bMap.get(_extractHHMM(t)).toFixed(4)) : null));
      if (bData.some((v) => v != null)) {
        intraSeries.push({
          name: String(benchObj.name || "大盘指数"),
          type: "line",
          xAxisIndex: 0,
          yAxisIndex: 0,
          data: bData,
          showSymbol: false,
          connectNulls: true,
          lineStyle: { color: "#60a5fa", width: 1.15, type: "dashed", opacity: 0.85 },
        });
      }
    }

    if (lastValidIdx >= 0 && lastValidPx != null) {
      if (status === "live" && !_prefersReducedMotion()) {
        intraSeries.push({
          name: "实时脉冲",
          type: "effectScatter",
          xAxisIndex: 0,
          yAxisIndex: 0,
          silent: true,
          z: 8,
          data: [[lastValidIdx, lastValidPx]],
          symbolSize: 6,
          rippleEffect: { brushType: "stroke", scale: 3.2, period: 2.6 },
          itemStyle: { color: intraColor },
          label: {
            show: true,
            position: (times.length > 0 && lastValidIdx > times.length * 0.68) ? "left" : "right",
            distance: 6,
            formatter: () => {
              const pct = prevC > 0 ? ((lastValidPx / prevC) - 1) * 100 : null;
              const arr = pct === null ? "" : (pct >= 0 ? "▲ " : "▼ ");
              return `${arr}${_fmtPx(lastValidPx, dec)}${pct !== null ? ` ${pct > 0 ? "+" : ""}${pct.toFixed(2)}%` : ""}`;
            },
            color: intraColor,
            fontSize: 10,
            fontWeight: 700,
            backgroundColor: isLight ? "rgba(255,255,255,0.90)" : "rgba(11,17,32,0.88)",
            borderColor: intraColor,
            borderWidth: 1,
            borderRadius: 6,
            padding: [2, 6],
          },
        });
      } else {
        intraSeries.push({
          name: "尾点",
          type: "scatter",
          xAxisIndex: 0,
          yAxisIndex: 0,
          silent: true,
          z: 8,
          data: [[lastValidIdx, lastValidPx]],
          symbolSize: 6,
          itemStyle: { color: intraColor, borderColor: isLight ? "#ffffff" : "#0b1120", borderWidth: 1.5 },
        });
      }
    }

    const hasIntraVol = vBars.some((b) => Number((b && typeof b === "object") ? b.value : b) > 0);
    if (hasIntraVol) intraSeries.push({ name: "成交量", type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: vBars, barMaxWidth: 4 });

    const keyTicks = isHkMkt ? new Set(["09:30", "12:00", "16:00"]) : (isUsMkt ? new Set(["09:30", "12:30", "16:00"]) : new Set(["09:30", "11:30", "15:00"]));
    const xLblCfg = useSkel
      ? {
          interval: 0, color: colSub, fontSize: 10, fontWeight: 600,
          alignMinLabel: "left", alignMaxLabel: "right", margin: 6,
          formatter: (val) => (keyTicks.has(val) ? (val === "11:30" && !isHkMkt && !isUsMkt ? "11:30/13:00" : val) : ""),
        }
      : { color: colSub, fontSize: 10, alignMinLabel: "left", alignMaxLabel: "right", margin: 6 };

    const _intraEps = Math.max(prevC * 1e-6, 1e-12);
    const pxColFn = (v) => (v > prevC + _intraEps ? colUp : (v < prevC - _intraEps ? colDown : colSub));
    const pctColFn = (v) => (v > 0.005 ? colUp : (v < -0.005 ? colDown : colSub));
    const intraPtrLbl = {
      backgroundColor: isLight ? "rgba(15,23,42,0.88)" : "rgba(30,41,59,0.94)",
      color: "#f8fafc",
      borderRadius: 6,
      padding: [3, 6],
      shadowBlur: 8,
      shadowColor: "rgba(0,0,0,0.28)",
      fontSize: 10,
      fontWeight: 600,
    };
    const intraPtrStyle = {
      type: "cross",
      lineStyle: { color: _withAlpha(intraColor, 0.72), width: 1, type: "dashed" },
      crossStyle: { color: _withAlpha(intraColor, 0.55), width: 1, type: "dashed" },
      label: intraPtrLbl,
    };

    const option = {
      animation: false,
      visualMap: {
        type: "piecewise",
        show: false,
        seriesIndex: maxDev <= _intraEps ? -1 : 0,
        dimension: 1,
        outOfRange: { color: colUp },
        pieces: [
          { min: 0, lt: prevC - _intraEps, color: colDown },
          { gte: prevC - _intraEps, lte: prevC + _intraEps, color: colAcc },
          { gt: prevC + _intraEps, max: yMax * 2 + 1, color: colUp },
        ],
      },
      axisPointer: { link: [{ xAxisIndex: "all" }], lineStyle: { color: _withAlpha(intraColor, 0.72), width: 1, type: "dashed" }, label: intraPtrLbl },
      grid: hasIntraVol
        ? (isLs
            ? [
                { left: leftPad, right: Math.max(rightPad, 62), top: 8, bottom: "19%" },
                { left: leftPad, right: Math.max(rightPad, 62), top: "83%", bottom: 16 },
              ]
            : [
                { left: leftPad, right: rightPad, top: 8, bottom: "19%" },
                { left: leftPad, right: rightPad, top: "83%", bottom: 16 },
              ])
        : (isLs
            ? [{ left: leftPad, right: Math.max(rightPad, 62), top: 8, bottom: 20 }]
            : [{ left: leftPad, right: rightPad, top: 8, bottom: 20 }]),
      tooltip: { trigger: "axis", hideDelay: 15000, enterable: true, axisPointer: intraPtrStyle, showContent: false },
      xAxis: hasIntraVol ? [
        { type: "category", gridIndex: 0, data: times, boundaryGap: true, axisLabel: { show: false }, axisTick: { show: false }, axisLine: { lineStyle: { color: colGrid } } },
        { type: "category", gridIndex: 1, data: times, boundaryGap: true, axisLabel: xLblCfg, axisTick: { show: false }, axisLine: { lineStyle: { color: colGrid } } },
      ] : [
        { type: "category", gridIndex: 0, data: times, boundaryGap: true, axisLabel: xLblCfg, axisTick: { show: false }, axisLine: { lineStyle: { color: colGrid } } },
      ],
      yAxis: hasIntraVol ? [
        {
          gridIndex: 0, min: yMin, max: yMax, position: "left", splitNumber: 4,
          splitLine: { lineStyle: { color: colGrid, type: "dashed" } },
          axisLabel: { color: pxColFn, fontSize: 10, formatter: (v) => _fmtPx(v, dec) },
          axisPointer: { label: { ...intraPtrLbl, formatter: (p) => _fmtPx(p.value, dec) } },
        },
        { gridIndex: 1, scale: true, position: "right", splitNumber: 2, splitLine: { show: false }, axisLabel: { show: false } },
        {
          gridIndex: 0, min: -pctSpan, max: pctSpan, position: "right", splitNumber: 4, splitLine: { show: false },
          axisLabel: { color: pctColFn, fontSize: 10, formatter: (v) => (Number.isFinite(Number(v)) ? `${Number(v) > 0.005 ? "+" : ""}${Number(v).toFixed(2)}%` : "--") },
          axisPointer: { label: { ...intraPtrLbl, formatter: (p) => (Number.isFinite(Number(p && p.value)) ? `${Number(p.value) > 0.005 ? "+" : ""}${Number(p.value).toFixed(2)}%` : "--") } },
        },
      ] : [
        {
          gridIndex: 0, min: yMin, max: yMax, position: "left", splitNumber: 4,
          splitLine: { lineStyle: { color: colGrid, type: "dashed" } },
          axisLabel: { color: pxColFn, fontSize: 10, formatter: (v) => _fmtPx(v, dec) },
          axisPointer: { label: { ...intraPtrLbl, formatter: (p) => _fmtPx(p.value, dec) } },
        },
        {
          gridIndex: 0, min: -pctSpan, max: pctSpan, position: "right", splitNumber: 4, splitLine: { show: false },
          axisLabel: { color: pctColFn, fontSize: 10, formatter: (v) => (Number.isFinite(Number(v)) ? `${Number(v) > 0.005 ? "+" : ""}${Number(v).toFixed(2)}%` : "--") },
          axisPointer: { label: { ...intraPtrLbl, formatter: (p) => (Number.isFinite(Number(p && p.value)) ? `${Number(p.value) > 0.005 ? "+" : ""}${Number(p.value).toFixed(2)}%` : "--") } },
        },
      ],
      series: intraSeries,
    };

    return { ok: true, option, alignedPts, prevC, lastValidPt, status, dateStr, isIndex: isIdx };
  }

  function renderMiniSparkSVG(chgPct, spark, isWide, opts) {
    const W = isWide ? 124 : 92;
    const H = isWide ? 32 : 30;
    const padX = 2;
    const plotW = W - padX * 2;
    const midY = H / 2;
    const baseCls = isWide ? "spark-svg spark-svg-wide" : "spark-svg";

    const isExplicitLoading = Boolean(
      (opts && opts.loading) ||
      spark === "loading" ||
      (spark && typeof spark === "object" && !Array.isArray(spark) && spark.status === "loading")
    );
    if (isExplicitLoading) {
      const uidL = `spl_${++_sparkSvgUid}`;
      const barY = (midY - 3).toFixed(1);
      return `<svg class="${baseCls} is-loading" viewBox="0 0 ${W} ${H}" fill="none" aria-hidden="true" data-status="loading"><defs><linearGradient id="${uidL}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="var(--text-muted, #94a3b8)" stop-opacity="0.16"/><stop offset="50%" stop-color="var(--accent, #e8c682)" stop-opacity="0.34"/><stop offset="100%" stop-color="var(--text-muted, #94a3b8)" stop-opacity="0.16"/></linearGradient></defs><rect class="hz-spark-shimmer-bar" x="${padX}" y="${barY}" width="${plotW}" height="6" rx="3" fill="url(#${uidL})"/></svg>`;
    }

    let rawPts = null;
    let pc = null;
    let progress = 1;
    let tArr = null;
    let totalSlots = 241;
    let region = "CN";
    let spStatus = "unavailable";

    if (spark && typeof spark === "object" && !Array.isArray(spark)) {
      const explicitSt = String(spark.status || "").trim().toLowerCase();
      if (explicitSt === "unavailable") {
        spStatus = "unavailable";
      } else if (Array.isArray(spark.p) && spark.p.length >= 1) {
        rawPts = spark.p;
        const rawPc = spark.prev_close ?? spark.pc;
        if (rawPc != null && Number.isFinite(Number(rawPc)) && Number(rawPc) > 0) pc = Number(rawPc);
        if (spark.progress != null && Number.isFinite(Number(spark.progress))) {
          progress = Math.max(0, Math.min(1, Number(spark.progress)));
        }
        if (Array.isArray(spark.t) && spark.t.length === spark.p.length) tArr = spark.t;
        if (Number(spark.total_slots) > 1) totalSlots = Number(spark.total_slots);
        if (typeof spark.region === "string" && spark.region) region = spark.region;
        const rawMktOpen = spark.market_open ?? spark.is_open;
        if (explicitSt === "live" || explicitSt === "prev_day") {
          spStatus = explicitSt;
        } else {
          spStatus = (spark.mode === "intraday" && rawMktOpen !== false && !spark.stale && !spark.suspended) ? "live" : "prev_day";
        }
      }
    }

    if (spStatus === "unavailable" || !rawPts || !rawPts.length) {
      return `<svg class="${baseCls} is-unavailable" viewBox="0 0 ${W} ${H}" fill="none" aria-hidden="true" data-status="unavailable"><line x1="${padX}" y1="${midY}" x2="${W - padX}" y2="${midY}" stroke="var(--text-muted, #94a3b8)" stroke-width="1.2" stroke-dasharray="3 3" stroke-linecap="round" opacity="0.46"/></svg>`;
    }

    const nums = rawPts.map(Number).filter((v) => Number.isFinite(v) && v > 0);
    if (!nums.length) {
      return `<svg class="${baseCls} is-unavailable" viewBox="0 0 ${W} ${H}" fill="none" aria-hidden="true" data-status="unavailable"><line x1="${padX}" y1="${midY}" x2="${W - padX}" y2="${midY}" stroke="var(--text-muted, #94a3b8)" stroke-width="1.2" stroke-dasharray="3 3" stroke-linecap="round" opacity="0.46"/></svg>`;
    }

    const isLive = spStatus === "live";
    const hasChg = chgPct != null && chgPct !== "" && Number.isFinite(Number(chgPct));
    const up = (!isLive && pc != null)
      ? (nums[nums.length - 1] >= pc)
      : (hasChg
          ? Number(chgPct) >= 0
          : (pc != null ? nums[nums.length - 1] >= pc : nums[nums.length - 1] >= nums[0]));
    const col = up ? "var(--up, #ff6b86)" : "var(--down, #22dfa4)";
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const uid = `spg_${++_sparkSvgUid}`;
    let baseLineY = midY;
    let coords;
    const effProgress = isLive ? progress : 1;
    const activeW = Math.max(3, plotW * effProgress);

    const _timeToSlot = (reg, ts) => {
      const mm = /(?:^|\s|T)(\d{1,2}):(\d{2})/.exec(String(ts || ""));
      if (!mm) return null;
      const mins = Number(mm[1]) * 60 + Number(mm[2]);
      const maxS = Math.max(1, totalSlots - 1);
      if (reg === "CRYPTO") return Math.max(0, Math.min(maxS, Math.floor(mins / 5)));
      if (reg === "US") return Math.max(0, Math.min(maxS, mins - 570));
      if (reg === "HK") {
        if (mins <= 720) return Math.max(0, Math.min(150, mins - 570));
        if (mins < 780) return 150;
        return Math.max(150, Math.min(maxS, 150 + (mins - 780)));
      }
      if (mins <= 690) return Math.max(0, Math.min(120, mins - 570));
      if (mins < 780) return 120;
      return Math.max(120, Math.min(maxS, 120 + (mins - 780)));
    };

    if (pc != null && pc > 0) {
      const maxDev = Math.max(Math.abs(max - pc), Math.abs(min - pc));
      const halfSpan = Math.max(maxDev, pc * 0.005, 1e-8);
      const amp = (H / 2) - 3;
      baseLineY = midY;
      if (nums.length === 1) {
        const y0 = Math.max(2.5, Math.min(H - 2.5, midY - ((nums[0] - pc) / halfSpan) * amp));
        coords = [[padX, y0], [padX + activeW, y0]];
      } else {
        const isCryptoSp = region === "CRYPTO";
        const effW = (isCryptoSp || !isLive) ? plotW : activeW;
        let useT = isLive && !isCryptoSp && tArr && tArr.length === nums.length && tArr.every((x) => x && x.includes(":"));
        const slArr = useT ? tArr.map((ts) => _timeToSlot(region, ts)) : null;
        if (slArr) {
          for (let k = 0, p = -1; k < slArr.length; k++) {
            if (slArr[k] === null || (p >= 0 && slArr[k] < p - 3)) { useT = false; break; }
            p = slArr[k];
          }
        }
        coords = nums.map((v, i) => {
          const x = (useT && slArr)
            ? (padX + (slArr[i] / Math.max(1, totalSlots - 1)) * plotW)
            : (padX + (i / (nums.length - 1)) * effW);
          const y = Math.max(2.5, Math.min(H - 2.5, midY - ((v - pc) / halfSpan) * amp));
          return [x, y];
        });
        if ((!isLive || progress >= 0.999) && coords.length && coords[coords.length - 1][0] < padX + plotW - 1) {
          coords.push([padX + plotW, coords[coords.length - 1][1]]);
        }
      }
    } else {
      const span = max - min;
      if (nums.length === 1 || span <= Math.max(Math.abs(max) * 1e-6, 1e-12)) {
        baseLineY = midY;
        coords = nums.length === 1
          ? [[padX, midY], [padX + activeW, midY]]
          : nums.map((_, i) => [padX + (i / (nums.length - 1)) * activeW, midY]);
      } else {
        const topPad = 3;
        const botPad = H - 3;
        const usableH = botPad - topPad;
        baseLineY = midY;
        coords = nums.map((v, i) => [padX + (i / (nums.length - 1)) * activeW, botPad - ((v - min) / span) * usableH]);
      }
    }

    const ptsStr = coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const firstX = coords[0][0].toFixed(1);
    const lastCoord = coords[coords.length - 1];
    const lastX = lastCoord[0].toFixed(1);
    const lastY = lastCoord[1].toFixed(1);
    const stateCls = isLive ? "is-live" : "is-prev-day";
    const gradTopOp = isLive ? "0.26" : "0.16";
    const rawOpenFlag = spark ? (spark.market_open ?? spark.is_open) : true;
    const haloHtml = (isLive && spark && rawOpenFlag !== false && !spark.suspended)
      ? `<circle class="spark-live-halo" cx="${lastX}" cy="${lastY}" r="4.2" fill="${col}" opacity="0.28"/>`
      : "";
    const hasWatershed = pc != null && pc > 0;
    const areaBaseY = hasWatershed ? baseLineY : (H - 1);
    const areaPts = `${firstX},${areaBaseY.toFixed(1)} ${ptsStr} ${lastX},${areaBaseY.toFixed(1)}`;
    const splitPct = `${((baseLineY / H) * 100).toFixed(1)}%`;
    const defsHtml = hasWatershed
      ? `<defs><linearGradient id="${uid}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="${H}"><stop offset="0%" stop-color="var(--up, #ff6b86)" stop-opacity="${gradTopOp}"/><stop offset="${splitPct}" stop-color="var(--up, #ff6b86)" stop-opacity="0.02"/><stop offset="${splitPct}" stop-color="var(--down, #22dfa4)" stop-opacity="0.02"/><stop offset="100%" stop-color="var(--down, #22dfa4)" stop-opacity="${gradTopOp}"/></linearGradient><linearGradient id="${uid}_s" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="${H}"><stop offset="0%" stop-color="var(--up, #ff6b86)"/><stop offset="${splitPct}" stop-color="var(--up, #ff6b86)"/><stop offset="${splitPct}" stop-color="var(--down, #22dfa4)"/><stop offset="100%" stop-color="var(--down, #22dfa4)"/></linearGradient></defs>`
      : `<defs><linearGradient id="${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${col}" stop-opacity="${gradTopOp}"/><stop offset="100%" stop-color="${col}" stop-opacity="0.01"/></linearGradient></defs>`;
    const lineStroke = hasWatershed ? `url(#${uid}_s)` : col;

    return `<svg class="${baseCls} ${stateCls}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" fill="none" aria-hidden="true" data-mode="intraday" data-status="${spStatus}">${defsHtml}<line x1="${padX}" y1="${baseLineY.toFixed(1)}" x2="${W - padX}" y2="${baseLineY.toFixed(1)}" stroke="var(--text-muted, #94a3b8)" stroke-width="0.9" stroke-dasharray="2.5 2.5" opacity="0.48"/><polygon points="${areaPts}" fill="url(#${uid})"/><polyline points="${ptsStr}" stroke="${lineStroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>${haloHtml}<circle cx="${lastX}" cy="${lastY}" r="2.1" fill="${col}"/></svg>`;
  }

  window.HaoziIntradayKit = Object.freeze({
    version: (window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0",
    getMarketNowInfo,
    isIndexAsset,
    resolveStatus,
    formatStatusCapsule,
    formatReadoutParts,
    formatLandscapeHudRight,
    renderLoadingSkeletonHTML,
    renderUnavailableHTML,
    buildIntradayChartOption,
    saveIntraLkg,
    loadIntraLkg,
    renderMiniSparkSVG,
  });
})();


/* ============================================================================
 * v20.5.0 — iOS Bottom Tab Double-Tap (Smooth Scroll-To-Top + At-Top Sub-Tab Cycle)
 *         & Unified Strategy × Range × K-Line Buy/Sell Signal Comparison Workbench
 * ========================================================================== */
(function initHaoziIosV194Modules() {
  if (typeof window === "undefined") return;

  /* ---------- 1. Bottom Tab Double-Tap Controller ---------- */
  let _scrollRaf = 0;
  let _cancelScroll = null;

  function smoothScrollToTop(sc, durationMs) {
    if (!sc) return;
    if (_cancelScroll) { _cancelScroll(); _cancelScroll = null; }
    const startY = sc.scrollTop || 0;
    if (startY <= 1) { sc.scrollTop = 0; return; }
    const reduceMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      sc.scrollTop = 0;
      return;
    }
    const dur = Math.max(220, Math.min(460, durationMs || Math.round(240 + Math.min(startY, 2400) * 0.08)));
    const t0 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    let aborted = false;

    const cleanup = () => {
      aborted = true;
      if (_scrollRaf) { cancelAnimationFrame(_scrollRaf); _scrollRaf = 0; }
      sc.removeEventListener("touchstart", cleanup, true);
      sc.removeEventListener("wheel", cleanup, true);
      sc.removeEventListener("pointerdown", cleanup, true);
      if (_cancelScroll === cleanup) _cancelScroll = null;
    };
    _cancelScroll = cleanup;
    sc.addEventListener("touchstart", cleanup, { passive: true, capture: true });
    sc.addEventListener("wheel", cleanup, { passive: true, capture: true });
    sc.addEventListener("pointerdown", cleanup, { passive: true, capture: true });

    const step = (nowTs) => {
      if (aborted) return;
      const now = nowTs || ((typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now());
      const p = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - p, 5);
      sc.scrollTop = Math.max(0, Math.round(startY * (1 - eased)));
      if (p < 1 && sc.scrollTop > 0) {
        _scrollRaf = requestAnimationFrame(step);
      } else {
        sc.scrollTop = 0;
        cleanup();
      }
    };
    _scrollRaf = requestAnimationFrame(step);
  }

  function pulseTabButton(btn, cls) {
    if (!btn || !btn.classList) return;
    btn.classList.remove("ftab-dbl-top", "ftab-dbl-switch");
    void btn.offsetWidth;
    btn.classList.add(cls);
    clearTimeout(btn._hzDblPulseTimer);
    btn._hzDblPulseTimer = setTimeout(() => {
      btn.classList.remove("ftab-dbl-top", "ftab-dbl-switch");
    }, 460);
  }

  function _notifyNativeDblFeedback(tab, kind, label) {
    try {
      const h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.haoziNative;
      if (h && typeof h.postMessage === "function") {
        h.postMessage({ callId: 0, action: "tabDoubleTapFeedback", payload: { tab, kind, label: label || "" } });
      }
    } catch (_) {}
  }

  function _cleanSubLabel(el) {
    if (!el) return "";
    return String(el.textContent || "").replace(/[0-9]+/g, "").replace(/[·•\s]+/g, "").trim().slice(0, 8);
  }

  function cycleButtons(nodeList) {
    const arr = Array.from(nodeList || []).filter((el) => el && !el.hidden && el.offsetParent !== null);
    if (arr.length < 2) return false;
    const curIdx = arr.findIndex((el) => el.classList.contains("active") || el.getAttribute("aria-selected") === "true");
    const nextIdx = curIdx >= 0 ? (curIdx + 1) % arr.length : 1;
    const target = arr[nextIdx];
    target.click();
    return _cleanSubLabel(target) || true;
  }

  function createTabTapHandler(deps) {
    let lastTab = "";
    let lastAt = 0;
    let singleTimer = null;
    const DOUBLE_MS = 420;
    const TOP_THRESHOLD = 12;

    function getScrollTop(sc) {
      const a = sc ? (sc.scrollTop || 0) : 0;
      const b = typeof window !== "undefined" ? (window.scrollY || (document.documentElement && document.documentElement.scrollTop) || 0) : 0;
      return Math.max(a, b);
    }

    function scrollAllToTop(sc) {
      if (sc && (sc.scrollTop || 0) > 0) smoothScrollToTop(sc);
      if (typeof window !== "undefined" && (window.scrollY || 0) > 0) {
        try { window.scrollTo({ top: 0, behavior: "smooth" }); } catch (_) { window.scrollTo(0, 0); }
      }
    }

    return function onTabTap(tab, btn) {
      const now = Date.now();
      const curTab = deps.getActiveTab();
      const sc = document.getElementById("iosScroll");

      if (tab !== curTab) {
        if (singleTimer) { clearTimeout(singleTimer); singleTimer = null; }
        lastTab = tab;
        lastAt = 0;
        deps.switchTab(tab);
        return;
      }

      if (lastTab === tab && lastAt > 0 && (now - lastAt) <= DOUBLE_MS) {
        if (singleTimer) { clearTimeout(singleTimer); singleTimer = null; }
        lastTab = "";
        lastAt = 0;

        const scrollTop = getScrollTop(sc);
        if (scrollTop > TOP_THRESHOLD) {
          scrollAllToTop(sc);
          pulseTabButton(btn, "ftab-dbl-top");
          deps.haptic("light");
          _notifyNativeDblFeedback(tab, "top", "已回到顶部");
          return;
        }

        let cycled = false;
        let nextLbl = "";
        if (tab === "quote") {
          if (typeof deps.cycleQuoteSubTab === "function") {
            const r = deps.cycleQuoteSubTab();
            cycled = Boolean(r);
            if (typeof r === "string") nextLbl = r;
          } else {
            const r = cycleButtons(document.querySelectorAll("#quoteSubSeg .seg-btn"));
            cycled = Boolean(r);
            if (typeof r === "string") nextLbl = r;
          }
          if (!nextLbl) {
            const actEl = document.querySelector("#quoteSubSeg .seg-btn.active");
            nextLbl = _cleanSubLabel(actEl);
          }
        } else if (tab === "pool") {
          const r = cycleButtons(document.querySelectorAll("#iosScroll [data-v15-tsub]"))
            || cycleButtons(document.querySelectorAll("#iosScroll [data-psub]"));
          cycled = Boolean(r);
          if (typeof r === "string") nextLbl = r;
        } else if (tab === "monitor") {
          const r = cycleButtons(document.querySelectorAll("#iosScroll [data-v15-hsub]"))
            || cycleButtons(document.querySelectorAll("#v90RiskSeg [data-rsub]"));
          cycled = Boolean(r);
          if (typeof r === "string") nextLbl = r;
        }
        if (cycled) {
          pulseTabButton(btn, "ftab-dbl-switch");
          deps.haptic("selection");
          _notifyNativeDblFeedback(tab, "switch", nextLbl ? `已切换 · ${nextLbl}` : "已切换视图");
          if (sc) {
            sc.scrollTop = 0;
            if (sc.classList) {
              sc.classList.remove("ios-view-enter");
              void sc.offsetWidth;
              sc.classList.add("ios-view-enter");
            }
            requestAnimationFrame(() => { sc.scrollTop = 0; });
          }
        } else if (scrollTop > 0) {
          scrollAllToTop(sc);
          pulseTabButton(btn, "ftab-dbl-top");
          deps.haptic("light");
          _notifyNativeDblFeedback(tab, "top", "已回到顶部");
        }
        return;
      }

      lastTab = tab;
      lastAt = now;
      if (singleTimer) clearTimeout(singleTimer);
      singleTimer = setTimeout(() => {
        singleTimer = null;
        if (deps.getActiveTab() === tab && typeof deps.onSingleActiveTap === "function") {
          deps.onSingleActiveTap(tab);
        }
      }, DOUBLE_MS + 10);
    };
  }

  window.HaoziIosTabDoubleTap = Object.freeze({
    smoothScrollToTop,
    createTabTapHandler,
  });

  /* ---------- 2. Unified Strategy × Range × K-Line Signal Workbench ---------- */
  const CORE_STRATS = [
    { k: "s1_vol_tgt", l: "双核驭波", tag: "MA50·分板控仓" },
    { k: "d14a", l: "磐石稳趋", tag: "大盘走弱保护" },
    { k: "v3_b", l: "长风捕龙", tag: "双指·翻倍锁利" },
  ];

  function _actShort(act) {
    const s = String(act || "").toUpperCase();
    if (s === "BUY") return { txt: "买", cls: "is-buy" };
    if (s === "HOLD") return { txt: "持", cls: "is-hold" };
    if (s === "SELL" || s === "SELL_HALF") return { txt: "卖", cls: "is-sell" };
    if (s === "WAIT") return { txt: "观", cls: "is-wait" };
    return null;
  }

  function _fmtSignedPct(v, digits) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "--";
    const n = Number(v);
    const d = digits == null ? 2 : digits;
    if (Math.abs(n) < 0.005) return `${(0).toFixed(d)}%`;
    return `${n > 0 ? "+" : ""}${n.toFixed(d)}%`;
  }

  function _countRangeSignals(a) {
    const trades = Array.isArray(a && a.trades) ? a.trades : [];
    let buyCnt = 0;
    let sellCnt = 0;
    let hasForcedEntry = false;
    const seenEntries = new Set();
    for (let i = 0; i < trades.length; i++) {
      const t = trades[i];
      if (!t) continue;
      if (t.entry_date) {
        const eKey = t.entry_idx != null ? `idx:${t.entry_idx}` : (t.entry_id != null ? `id:${t.entry_id}` : `${String(t.entry_date).slice(0, 10)}@${t.entry_price ?? i}`);
        if (!seenEntries.has(eKey)) {
          seenEntries.add(eKey);
          buyCnt++;
        }
        if (t.forced) hasForcedEntry = true;
      }
      if (!t.forced && t.exit_date) sellCnt++;
    }
    const op = a && a.open_position;
    if (!hasForcedEntry && op && op.entry_date) {
      const bars = Array.isArray(a && a.bars) ? a.bars : [];
      const firstDate = bars.length && bars[0] && bars[0].date ? String(bars[0].date).slice(0, 10) : "";
      const opDate = String(op.entry_date).slice(0, 10);
      if (!firstDate || opDate >= firstDate) buyCnt++;
    }
    return { buyCnt, sellCnt };
  }

  function renderIosStrategyWorkbenchHtml(ctx) {
    const { a, state, escHtml, fmtDrawdown, upDownCls } = ctx || {};
    const cmp = (a && a.comparison) || {};
    const m = (a && a.metrics) || {};
    const ab = (a && a.auto_best) || {};
    const rankArr = Array.isArray(ab.ranking) ? ab.ranking : [];
    const rankByMode = {};
    rankArr.forEach((r) => { if (r && r.mode) rankByMode[r.mode] = r; });
    const resArr = Array.isArray(a && a.resonance_signals) ? a.resonance_signals : [];
    const resByMode = {};
    resArr.forEach((r) => { if (r && r.mode) resByMode[r.mode] = r; });

    const reqMode = String((state && state.mode) || (a && a.requested_mode) || "auto_best");
    const effMode = String((a && (a.effective_mode || a.mode)) || (reqMode === "auto_best" ? "s1_vol_tgt" : reqMode));
    const wfMode = String(ab.best_mode || ab.wf_mode || ab.selected_mode || (reqMode === "auto_best" ? effMode : ""));
    const wfMeta = CORE_STRATS.find((s) => s.k === wfMode);

    const bhObj = cmp.buy_hold || {};
    const bhRet = bhObj.total_return_pct != null ? Number(bhObj.total_return_pct) : (m.benchmark_return_pct != null ? Number(m.benchmark_return_pct) : null);

    const items = CORE_STRATS.map((s) => {
      const c = cmp[s.k] || (s.k === "v3_b" ? (cmp.v7_dk_pro || cmp.v7) : (s.k === "s1_vol_tgt" ? (cmp.s1_pure || cmp.dk_swing) : null)) || {};
      const rk = rankByMode[s.k] || {};
      const rs = resByMode[s.k] || {};
      const ret = c.total_return_pct != null ? Number(c.total_return_pct) : (rk.total_return_pct != null ? Number(rk.total_return_pct) : null);
      const dd = c.max_drawdown_pct != null ? Number(c.max_drawdown_pct) : (rk.max_drawdown_pct != null ? Number(rk.max_drawdown_pct) : null);
      const wr = c.win_rate_pct != null ? Number(c.win_rate_pct) : (rk.win_rate_pct != null ? Number(rk.win_rate_pct) : null);
      const tr = c.trade_count != null ? Number(c.trade_count) : (c.trades != null ? Number(c.trades) : (rk.trade_count != null ? Number(rk.trade_count) : null));
      const act = rs.action || rk.action || (s.k === effMode && a && a.latest ? a.latest.action : "");
      return { ...s, ret, dd, wr, tr, act, isWf: Boolean(rk.is_wf_selected || (wfMode && wfMode === s.k)) };
    });

    const finiteRets = items.map((x) => x.ret).filter((v) => v !== null && Number.isFinite(v));
    const maxRet = finiteRets.length ? Math.max(...finiteRets) : null;
    const allSame = finiteRets.length > 1 && finiteRets.every((v) => Math.abs(v - finiteRets[0]) < 1e-6);
    const maxAbs = Math.max(1, ...finiteRets.map((v) => Math.abs(v)), bhRet !== null && Number.isFinite(bhRet) ? Math.abs(bhRet) : 0);

    const sigCounts = _countRangeSignals(a);
    const isAutoActive = reqMode === "auto_best";
    const autoSub = wfMeta ? `→ ${wfMeta.l}` : "自动优选";

    const cardsHtml = items.map((it) => {
      const isDirectActive = reqMode === it.k;
      const isEffActive = effMode === it.k;
      const isBest = !allSame && maxRet !== null && it.ret !== null && Math.abs(it.ret - maxRet) < 1e-6 && (it.tr == null || it.tr > 0 || it.ret !== 0);
      const alpha = (it.ret !== null && bhRet !== null && Number.isFinite(it.ret) && Number.isFinite(bhRet)) ? (it.ret - bhRet) : null;
      const barW = (it.ret !== null && Number.isFinite(it.ret)) ? Math.max(6, Math.min(100, Math.round((Math.abs(it.ret) / maxAbs) * 100))) : 0;
      const barCls = it.ret === null || Math.abs(it.ret) < 0.005 ? "is-flat" : (it.ret > 0 ? "is-up" : "is-down");
      const actObj = _actShort(it.act);
      const activeCls = isDirectActive ? "active is-active" : (isEffActive && isAutoActive ? "is-eff-active" : "");
      // Compact badge priority on 375px so strategy name never clips
      const primaryBadge = isBest
        ? '<span class="hz-sw-pill is-best">最高</span>'
        : (isEffActive ? '<span class="hz-sw-pill is-cur">当前</span>' : (it.isWf ? '<span class="hz-sw-pill is-wf">智选</span>' : ""));

      return `
        <button type="button" class="hz-ios-sw-card ${activeCls}" data-mode="${it.k}" aria-pressed="${isDirectActive ? "true" : "false"}">
          <div class="hz-ios-sw-top">
            <span class="hz-ios-sw-name">${escHtml(it.l)}</span>
            <span class="hz-ios-sw-tags">
              ${primaryBadge}
              ${actObj ? `<span class="hz-sw-sig ${actObj.cls}">${actObj.txt}</span>` : ""}
            </span>
          </div>
          <div class="hz-ios-sw-ret-row">
            <span class="hz-ios-sw-ret mono ${upDownCls(it.ret)}">${_fmtSignedPct(it.ret, 2)}</span>
            ${alpha !== null ? `<span class="hz-ios-sw-alpha mono ${upDownCls(alpha)}">超${_fmtSignedPct(alpha, 1)}</span>` : ""}
          </div>
          <div class="hz-ios-sw-bar"><i class="${barCls}" style="width:${barW}%"></i></div>
          <div class="hz-ios-sw-foot">
            <span>撤${fmtDrawdown(it.dd)}</span>
            <span>${it.wr !== null && Number.isFinite(it.wr) ? `胜${Math.round(it.wr)}%` : "胜--"}</span>
          </div>
        </button>
      `;
    }).join("");

    const effMeta = CORE_STRATS.find((s) => s.k === effMode) || CORE_STRATS[0];
    return `
      <div class="hz-ios-sw-head">
        <button type="button" class="hz-ios-sw-auto ${isAutoActive ? "active" : ""}" data-mode="auto_best" aria-pressed="${isAutoActive ? "true" : "false"}">
          <span class="hz-ios-sw-auto-ico" aria-hidden="true">✦</span>
          <span>智选推荐</span>
          <span class="hz-ios-sw-auto-sub">${escHtml(autoSub)}</span>
        </button>
        <div class="hz-ios-sw-bench">
          <span class="hz-ios-sw-bh">一直持仓基准 <b class="mono ${upDownCls(bhRet)}">${_fmtSignedPct(bhRet, 2)}</b></span>
        </div>
      </div>
      <div class="hz-ios-sw-active-bar">
        <span class="hz-ios-sw-active-lbl">当前策略「<b>${escHtml(effMeta.l)}</b>」</span>
        <button type="button" class="hz-ios-sw-sigsum" data-jump-kline="1" title="点击切回K线查看当前策略买卖点">买 <b>${sigCounts.buyCnt}</b> 次 · 卖 <b>${sigCounts.sellCnt}</b> 次</button>
      </div>
      <div class="hz-ios-sw-grid">${cardsHtml}</div>
    `;
  }

  document.addEventListener("click", (ev) => {
    const jb = ev.target && ev.target.closest ? ev.target.closest("[data-jump-kline]") : null;
    if (!jb) return;
    const kBtn = document.querySelector('#chartSeg .seg-btn[data-cm="kline"]');
    if (kBtn && !kBtn.classList.contains("active")) kBtn.click();
  });

  window.HaoziIosStrategyWorkbench = Object.freeze({
    renderHtml: renderIosStrategyWorkbenchHtml,
  });

  /* ---------- 3. v23.9.1 Universal Viewport Scroll-Anchor (悬停锁位引擎) ---------- */
  if (!window.HaoziScrollAnchor) {
    let _anc = null;
    let _timers = [];
    let _userInteracted = false;

    function _clearTimers() {
      for (let i = 0; i < _timers.length; i++) clearTimeout(_timers[i]);
      _timers = [];
    }
    function _markUserScroll() {
      _userInteracted = true;
      _clearTimers();
    }
    if (typeof window !== "undefined") {
      window.addEventListener("touchstart", _markUserScroll, { passive: true, capture: true });
      window.addEventListener("wheel", _markUserScroll, { passive: true, capture: true });
    }
    function _getScrollEl(id) {
      return document.getElementById(id || "iosScroll");
    }
    function capture(triggerEl, selector, opts) {
      const o = opts || {};
      const scrollEl = _getScrollEl(o.scrollId);
      if (!scrollEl) return;
      _clearTimers();
      _userInteracted = false;
      // Resolve the EXACT element that `selector` will re-find after DOM re-render (zero mismatch!)
      let anchorEl = null;
      if (selector) {
        try {
          if (triggerEl && typeof triggerEl.matches === "function" && triggerEl.matches(selector)) {
            anchorEl = triggerEl;
          } else if (triggerEl && typeof triggerEl.closest === "function") {
            anchorEl = triggerEl.closest(selector) || scrollEl.querySelector(selector);
          } else {
            anchorEl = scrollEl.querySelector(selector);
          }
        } catch (_) {}
      }
      if (!anchorEl) anchorEl = triggerEl || null;
      const scRect = scrollEl.getBoundingClientRect();
      const relTop = anchorEl ? (anchorEl.getBoundingClientRect().top - scRect.top) : null;
      _anc = {
        key: o.key != null ? String(o.key) : "",
        selector: selector || "",
        relTop,
        scrollTop: scrollEl.scrollTop,
        scrollId: o.scrollId || "iosScroll",
        ts: Date.now(),
      };
    }
    function _applyOnce(snap) {
      if (!snap || _userInteracted) return;
      const scrollEl = _getScrollEl(snap.scrollId);
      if (!scrollEl) return;
      let targetEl = null;
      if (snap.selector) {
        try { targetEl = scrollEl.querySelector(snap.selector); } catch (_) {}
      }
      if (targetEl && snap.relTop != null && Number.isFinite(snap.relTop)) {
        const scRect = scrollEl.getBoundingClientRect();
        const curRelTop = targetEl.getBoundingClientRect().top - scRect.top;
        const delta = curRelTop - snap.relTop;
        if (Math.abs(delta) > 0.5) {
          scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
        }
      } else if (Number.isFinite(snap.scrollTop)) {
        scrollEl.scrollTop = Math.max(0, snap.scrollTop);
      }
    }
    function restore(key, opts) {
      if (!_anc) return false;
      const snap = _anc;
      if ((Date.now() - snap.ts) > 15000) { _anc = null; return false; }
      if (key != null && snap.key && String(key) !== snap.key) return false;
      _anc = null;
      _clearTimers();
      _userInteracted = false;
      _applyOnce(snap);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          _applyOnce(snap);
          _timers.push(setTimeout(() => _applyOnce(snap), 60));
          _timers.push(setTimeout(() => _applyOnce(snap), 170));
        });
      }
      return true;
    }
    function clear() { _anc = null; _clearTimers(); }

    // Automatic viewport lock for Today / Pool / Holdings filter chips & sub-tabs
    document.addEventListener("click", (ev) => {
      const t = ev.target && ev.target.closest
        ? ev.target.closest("[data-pfilter],[data-tfilter],[data-filter],[data-rsizing],.v23-fchip,.v23-subtab-btn")
        : null;
      if (!t || !t.closest("#iosScroll")) return;
      let sel = "";
      if (t.dataset.pfilter) sel = `[data-pfilter="${t.dataset.pfilter}"]`;
      else if (t.dataset.tfilter) sel = `[data-tfilter="${t.dataset.tfilter}"]`;
      else if (t.dataset.filter) sel = `[data-filter="${t.dataset.filter}"]`;
      else if (t.dataset.rsizing) sel = `[data-rsizing="${t.dataset.rsizing}"]`;
      else if (t.classList.contains("v23-fchip")) sel = ".v23-fchip";
      else if (t.classList.contains("v23-subtab-btn")) sel = ".v23-subtab-btn";
      if (!sel) return;
      capture(t, sel, { key: "auto_chip" });
      requestAnimationFrame(() => restore("auto_chip"));
    }, true);

    window.HaoziScrollAnchor = Object.freeze({ capture, restore, clear });
  }
})();

/* ==========================================================================
   v20.16.0 Phase B: Unified MarketClock (CN Session & Visibility Scheduler)
   ========================================================================== */
(function () {
  if (window.HaoziMarketClock) return;
  function getBeijingParts(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const bj = new Date(d.getTime() + 8 * 3600000);
    const h = bj.getUTCHours(), m = bj.getUTCMinutes();
    return { day: bj.getUTCDay(), hour: h, min: m, hhmm: h * 100 + m };
  }
  function getSession(dateObj) {
    const p = getBeijingParts(dateObj);
    if (p.day === 0 || p.day === 6) {
      return { phase: "closed", label: "周末休市", active: false, trading: false };
    }
    const t = p.hhmm;
    if (t >= 915 && t < 930) return { phase: "pre_open", label: "盘前竞价", active: true, trading: false };
    if ((t >= 930 && t <= 1130) || (t >= 1300 && t <= 1500)) return { phase: "trading", label: "盘中交易", active: true, trading: true };
    if (t > 1130 && t < 1300) return { phase: "lunch", label: "午间休市", active: false, trading: false };
    if (t > 1500 && t <= 1530) return { phase: "after_close", label: "盘后整理", active: false, trading: false };
    return { phase: "closed", label: "已休市", active: false, trading: false };
  }
  function shouldPoll(kind, dateObj) {
    if (typeof document !== "undefined" && document.hidden) return false;
    const s = getSession(dateObj);
    if (kind === "lan" || kind === "ui") return true;
    if (kind === "radar") return s.active || s.phase === "after_close";
    return s.active;
  }
  function recommendedIntervalMs(baseMs, opts) {
    const o = opts || {};
    const b = Math.max(2000, Number(baseMs) || 15000);
    if (typeof document !== "undefined" && document.hidden) return 0;
    const s = getSession(o.now);
    if (s.active) return b;
    if (s.phase === "lunch" || s.phase === "after_close") return Math.max(b * 3, 60000);
    return o.allowClosed ? Math.max(b * 6, 180000) : 0;
  }
  window.HaoziMarketClock = Object.freeze({
    getSession,
    isActive: (d) => getSession(d).active,
    shouldPoll,
    recommendedIntervalMs,
  });
})();

/* ==========================================================================
   v20.17.0 Phase C: Lightweight DOM Anti-Thrash Patcher & Managed Listeners
   ========================================================================== */
(function () {
  if (window.HaoziDomPatcher) return;
  const _disposers = [];
  function patchText(el, val) {
    if (!el) return false;
    const s = val == null ? "" : String(val);
    if (el.textContent === s) return false;
    el.textContent = s;
    return true;
  }
  function patchAttr(el, attr, val) {
    if (!el || !attr) return false;
    const s = val == null ? "" : String(val);
    if (el.getAttribute(attr) === s) return false;
    el.setAttribute(attr, s);
    return true;
  }
  function onManaged(target, evt, fn, opts) {
    if (!target || typeof target.addEventListener !== "function") return function () {};
    target.addEventListener(evt, fn, opts);
    let active = true;
    const off = function () {
      if (!active) return;
      active = false;
      try { target.removeEventListener(evt, fn, opts); } catch (_) {}
    };
    _disposers.push(off);
    return off;
  }
  function disposeAll() {
    while (_disposers.length) {
      const fn = _disposers.pop();
      try { fn(); } catch (_) {}
    }
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", disposeAll, { once: true });
  }
  window.HaoziDomPatcher = Object.freeze({
    patchText,
    patchAttr,
    onManaged,
    disposeAll,
    managedCount: () => _disposers.length,
  });
})();


/* ==========================================================================
   v23.0 Dynamic Barbell Engine (U1: u1_barbell_v23) — iOS Route & State Bridge
   ========================================================================== */
(function () {
  "use strict";
  if (typeof window === "undefined" || window.HaoziU1Engine) return;

  const EQ_HISTORY_KEY = "hz_v23_portfolio_equity_history";
  const MAX_EQ_DAYS = 60;
  const CACHE_TTL_MS = 90000;
  const INDEX_SECIDS = new Set([
    "1.000001", "1.000016", "1.000300", "1.000688", "1.000852", "1.000905",
    "0.399001", "0.399005", "0.399006", "0.399300", "0.399905",
  ]);
  const _u1Cache = { key: "", ts: 0, data: null };
  // v26.0 Stage 1: Profile-independent RAM Local Lake Snapshot (0 IDB / 0 network on profile switch)
  const _v26U1UniverseSnap = { gen: -1, date: "", ts: 0, targetMap: null, barMap: null, hs300Bars: null, cybzBars: null };
  const _u1WidePoolCache = { ts: 0, list: [] };

  function q5Session(){
      const t=new Date(Date.now()+28800000);
      return beijingDateStr()+(t.getUTCHours()*60+t.getUTCMinutes()>=906?"-close":"-day");
    }
  function beijingDateStr(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const bj = new Date(d.getTime() + 8 * 3600000);
    const y = bj.getUTCFullYear();
    const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
    const day = String(bj.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function normalizeEngine(eng) {
    const raw = String(eng || "").trim().toLowerCase();
    if (raw === "etf_e2a") return "etf_e2a";
    if (!raw || raw === "l2" || raw === "l2_m4_pb2" || raw === "stock_f1" || raw === "f1" || raw === "autopilot" || raw === "u1" || raw === "u1_barbell_v23" || raw === "u1_dual_v25") {
      return "u1_barbell_v23";
    }
    return "u1_barbell_v23";
  }

  function normalizeU1Profile(rawProf) {
    const p = String(rawProf || "").trim().toLowerCase();
    return "elite_4s";
  }

  function resolveU1Profile(backend, qs) {
    const qProf = getQsParam(qs, "profile") || getQsParam(qs, "u1_profile");
    if (qProf) return normalizeU1Profile(qProf);
    const stProf = backend && backend._apState && backend._apState.u1_profile;
    if (stProf) return normalizeU1Profile(stProf);
    try {
      const lsProf = typeof localStorage !== "undefined" ? localStorage.getItem("hz_u1_profile") : "";
      if (lsProf) return normalizeU1Profile(lsProf);
    } catch (_) {}
    return "elite_4s";
  }

  function getQsParam(qs, key) {
    if (!qs) return "";
    if (typeof qs.get === "function") return String(qs.get(key) || "");
    return String(qs[key] || "");
  }

  function parseAShareCandidate(rawId, rawName) {
    const s = String(rawId || "").trim();
    if (!s) return null;
    let secid = "";
    let code = "";
    const mDot = s.match(/^([01])\.(\d{6})$/);
    if (mDot) {
      secid = `${mDot[1]}.${mDot[2]}`;
      code = mDot[2];
    } else if (/^\d{6}$/.test(s)) {
      code = s;
      secid = (/^6/.test(code) ? "1." : "0.") + code;
    } else {
      return null;
    }
    if (INDEX_SECIDS.has(secid)) return null;
    // Strict A-share stock prefixes: 600/601/603/605/688/689 (SH) and 000/001/002/003/300/301 (SZ)
    if (!/^(?:600|601|603|605|688|689|000|001|002|003|300|301)\d{3}$/.test(code)) return null;
    const name = String(rawName || code).trim();
    const isSt = /(?:^|\s|\*)ST|退市/i.test(name);
    return { secid, code, name, isSt };
  }

  function unwrapBars(raw) {
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.bars)) return raw.bars;
    return [];
  }

  function _readStoredEquityEntries() {
    try {
      const raw = localStorage.getItem(EQ_HISTORY_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((x) => x && typeof x.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x.date) && Number.isFinite(Number(x.equity)) && Number(x.equity) > 0)
        .map((x) => ({ date: x.date, equity: Math.round(Number(x.equity) * 100) / 100 }));
    } catch (_) {
      return [];
    }
  }

  function recordEquitySnapshot(dateStr, equity) {
    const eq = Number(equity);
    if (!Number.isFinite(eq) || eq <= 0) return false;
    const dt = (typeof dateStr === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) ? dateStr.trim() : beijingDateStr();
    const rounded = Math.round(eq * 100) / 100;
    try {
      const entries = _readStoredEquityEntries();
      const map = new Map();
      for (const e of entries) map.set(e.date, e.equity);
      map.set(dt, rounded);
      const sorted = Array.from(map.entries())
        .sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)))
        .slice(-MAX_EQ_DAYS)
        .map(([date, val]) => ({ date, equity: val }));
      localStorage.setItem(EQ_HISTORY_KEY, JSON.stringify(sorted));
      return true;
    } catch (_) {
      return false;
    }
  }

  function getEquityHistory60(fallbackNavSeries) {
    const stored = _readStoredEquityEntries();
    const navMap = new Map();
    const eqFallbackMap = new Map();
    if (Array.isArray(fallbackNavSeries)) {
      let idx = 0;
      for (const item of fallbackNavSeries) {
        if (typeof item === "number" && Number.isFinite(item) && item > 0) {
          const key = `0000-00-${String(++idx).padStart(2, "0")}`;
          if (item < 1000) navMap.set(key, Math.round(item * 10000) / 10000);
          else eqFallbackMap.set(key, Math.round(item * 100) / 100);
        } else if (item && typeof item === "object") {
          const d = String(item.date || item.trade_date || "").slice(0, 10);
          if (!d) continue;
          const navRaw = Number(item.nav);
          const navPctRaw = Number(item.nav_pct);
          if (Number.isFinite(navRaw) && navRaw > 0) {
            navMap.set(d, Math.round(navRaw * 10000) / 10000);
          } else if (Number.isFinite(navPctRaw) && (1 + navPctRaw / 100) > 0.05) {
            navMap.set(d, Math.round((1 + navPctRaw / 100) * 10000) / 10000);
          } else {
            const eqRaw = Number(item.equity != null ? item.equity : item.total_equity);
            if (Number.isFinite(eqRaw) && eqRaw > 0) eqFallbackMap.set(d, Math.round(eqRaw * 100) / 100);
          }
        }
      }
    }
    // Strictly separate cashflow-adjusted unit NAV (~1.0) from raw RMB equity (e.g. 200,000)
    if (navMap.size > 0) {
      return Array.from(navMap.entries())
        .sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)))
        .slice(-MAX_EQ_DAYS)
        .map(([, val]) => val);
    }
    const eqMap = new Map(eqFallbackMap);
    for (const e of stored) {
      if (e && e.date && Number.isFinite(e.equity) && e.equity > 0) {
        eqMap.set(e.date, e.equity);
      }
    }
    return Array.from(eqMap.entries())
      .sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)))
      .slice(-MAX_EQ_DAYS)
      .map(([, val]) => val);
  }

  function invalidateCache() {
    _u1Cache.key = "";
    _u1Cache.ts = 0;
    _u1Cache.data = null;
    _v26U1UniverseSnap.gen = -1;
    _v26U1UniverseSnap.barMap = null;
    try {
      if (typeof window !== "undefined") {
        window.__hzLastU1Universe = null;
        window.__hzV26WorkerUniSig = "";
      }
    } catch (_) {}
  }

  function getWarmupProgress() {
    const running = Boolean(typeof window !== "undefined" && window.__hzU1BgWarmupRunning);
    const pr = (typeof window !== "undefined" && window.__hzU1BgWarmupProgress && typeof window.__hzU1BgWarmupProgress === "object")
      ? window.__hzU1BgWarmupProgress
      : null;
    return {
      running,
      done: pr ? Number(pr.done || 0) : 0,
      total: pr ? Number(pr.total || 0) : 0,
      updated: pr ? Number(pr.updated || 0) : 0,
    };
  }

  function _dateGapDays(dA, dB) {
    if (!dA || !dB) return 0;
    const tA = Date.parse(String(dA).slice(0, 10));
    const tB = Date.parse(String(dB).slice(0, 10));
    if (!Number.isFinite(tA) || !Number.isFinite(tB)) return 0;
    return Math.abs(tB - tA) / 86400000;
  }


  const V27_CN_HOLIDAYS = new Set([
    "2025-01-01", "2025-01-28", "2025-01-29", "2025-01-30", "2025-01-31", "2025-02-03", "2025-02-04",
    "2025-04-04", "2025-05-01", "2025-05-02", "2025-05-05", "2025-06-02",
    "2025-10-01", "2025-10-02", "2025-10-03", "2025-10-06", "2025-10-07", "2025-10-08",
    "2026-01-01", "2026-01-02", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-23",
    "2026-04-06", "2026-05-01", "2026-05-04", "2026-05-05", "2026-06-19", "2026-09-25",
    "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07",
    "2027-01-01", "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12",
    "2027-04-05", "2027-05-03", "2027-05-04", "2027-05-05", "2027-06-09", "2027-09-15",
    "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
  ]);

  function evalSignalLockGate(nowDate) {
    const d = nowDate instanceof Date ? nowDate : new Date();
    const utcMs = d.getTime() + d.getTimezoneOffset() * 60000;
    const cn = new Date(utcMs + 8 * 3600000);
    const wd = cn.getDay(); // 0=Sun, 6=Sat
    const ymd = `${cn.getFullYear()}-${String(cn.getMonth() + 1).padStart(2, "0")}-${String(cn.getDate()).padStart(2, "0")}`;
    const hhmm = cn.getHours() * 100 + cn.getMinutes();
    const bt = `${String(cn.getHours()).padStart(2, "0")}:${String(cn.getMinutes()).padStart(2, "0")}`;
    if (typeof V27_CN_HOLIDAYS !== "undefined" && V27_CN_HOLIDAYS.has(ymd)) {
      return { phase: "CLOSE_LOCKED", is_locked: true, can_auto_execute_sim: true, badge: "休市已锁定 · 信号稳定", tone: "ok", beijing_time: bt };
    }
    if (wd >= 1 && wd <= 5 && hhmm >= 930 && hhmm < 1450) {
      return { phase: "INTRADAY_PREVIEW", is_locked: false, can_auto_execute_sim: false, badge: "盘中预演 · 未收盘可能变动", tone: "warn", beijing_time: bt };
    }
    if (wd >= 1 && wd <= 5 && hhmm >= 1450 && hhmm < 1500) {
      return { phase: "LATE_CONFIRM", is_locked: true, can_auto_execute_sim: true, badge: "尾盘确认 · 即将收盘定型", tone: "info", beijing_time: bt };
    }
    return { phase: "CLOSE_LOCKED", is_locked: true, can_auto_execute_sim: true, badge: "收盘已锁定 · 信号稳定", tone: "ok", beijing_time: bt };
  }

  async function handleU1HistReplay(backend, cfg, signal, deps) {
    const { Quant, cnTimeStr, toNumOr } = deps;
    const act = String(cfg.action || "start").trim().toLowerCase();
    if (act === "cancel" || act === "stop") {
      backend._u1HistCancel = true;
      return { ok: true, status: "cancelled", message: "已停止历史推演" };
    }
    const feeBps = toNumOr(backend.store.settings.params && backend.store.settings.params.cost_bps, 15);
    const cap = (cfg.initial_capital !== undefined && Number(cfg.initial_capital) >= 10000 && Number(cfg.initial_capital) <= 1e9)
      ? Number(cfg.initial_capital)
      : (Number(backend.store.settings.params && backend.store.settings.params.initial_capital) || 200000);
    const ms = Math.max(1, Math.min(30, Math.round(Number(cfg.max_slots || 4))));
    const histAllocMode = String(cfg.alloc_mode || (typeof localStorage !== "undefined" ? localStorage.getItem("hz_u1_alloc_mode") : "") || "cash_sweep").trim().toLowerCase() === "barbell_75_25" ? "barbell_75_25" : "cash_sweep";
    let startD = String(cfg.start_date || "").trim().slice(0, 10);
    if (!startD) {
      const rk = String(cfg.range || "").toLowerCase();
      let daysWin = Number(cfg.days_window || 0);
      if (!daysWin) {
        if (rk === "3m") daysWin = 90;
        else if (rk === "6m") daysWin = 180;
        else if (rk === "2y") daysWin = 730;
        else if (rk === "3y") daysWin = 1095;
        else daysWin = 365;
      }
      const dt = new Date(Date.now() - Math.max(30, daysWin) * 86400000);
      startD = dt.toISOString().slice(0, 10);
    }
    backend._u1HistCancel = false;
    const shouldCancel = () => Boolean(backend._u1HistCancel || (signal && signal.aborted));
    const collector = (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine._collectU1UniverseForSim === "function")
      ? window.HaoziU1Engine._collectU1UniverseForSim
      : null;
    const uData = collector ? await collector(backend, signal) : { items: [], hs300_bars: [], cybz_bars: [] };
    if (shouldCancel()) return { ok: true, status: "cancelled", message: "已停止历史推演" };
    const uItems = Array.isArray(uData && uData.items) ? uData.items : [];
    if (!uItems.length) {
      return { ok: false, status: "error", error: "智能选股行情尚未就绪，请先打开「今日」页面等待行情加载后再试" };
    }
    let histBondBars = [], histGoldBars = [];
    if (backend && backend.data && typeof backend.data.getKline === "function") {
      try {
        const [bKr, gKr] = await Promise.all([
          backend.data.getKline("1.511260", null, false, signal).catch(() => null),
          backend.data.getKline("1.518880", null, false, signal).catch(() => null),
        ]);
        if (bKr && Array.isArray(bKr.bars) && bKr.bars.length >= 10) histBondBars = bKr.bars;
        if (gKr && Array.isArray(gKr.bars) && gKr.bars.length >= 10) histGoldBars = gKr.bars;
      } catch (_) {}
    }
    const rep = Quant.runU1PortfolioReplay(uItems, {
      initial_capital: cap,
      start_date: startD,
      max_slots: ms,
      alloc_mode: histAllocMode,
      cost_bps: feeBps,
      hs300_bars: uData.hs300_bars || [],
      cybz_bars: uData.cybz_bars || [],
      bond_bars: histBondBars,
      gold_bars: histGoldBars,
      shouldCancel,
    });
    if (!rep || rep.cancelled || shouldCancel()) {
      return { ok: true, status: "cancelled", message: "已停止历史推演" };
    }
    const eqC = Array.isArray(rep.equity_curve) ? rep.equity_curve : [];
    const bmC = Array.isArray(rep.benchmark_curve) ? rep.benchmark_curve : [];
    const totRet = Number(rep.total_return_pct || 0);
    const tdays = Math.max(1, Number(rep.trading_days || eqC.length || 1));
    const annRet = (1 + totRet / 100) > 0 ? Math.round((Math.pow(1 + totRet / 100, 242 / tdays) - 1) * 10000) / 100 : -100;
    const bmRet = bmC.length ? Math.round((Number(bmC[bmC.length - 1].nav || 1) - 1) * 10000) / 100 : 0;
    const excRet = Math.round((totRet - bmRet) * 100) / 100;
    const perf = Object.assign({}, rep.perf || {}, {
      total_return_pct: totRet, annual_return_pct: annRet, benchmark_return_pct: bmRet, excess_return_pct: excRet,
    });
    return {
      ok: true,
      status: "done",
      engine: "u1_portfolio_v23",
      alloc_mode: rep.alloc_mode || histAllocMode || "legacy",
      defensive_pnl: Number(rep.defensive_pnl || 0),
      defensive_cost_bps: Number(rep.defensive_cost_bps || 0),
      defensive_cost_total: Number(rep.defensive_cost_total || 0),
      defensive_return_source: rep.defensive_return_source || "none",
      defensive_real_days: Number(rep.defensive_real_days || 0),
      defensive_proxy_days: Number(rep.defensive_proxy_days || 0),
      updated_at: cnTimeStr(),
      start_date: rep.start_date || startD,
      end_date: rep.end_date || "",
      trading_days: Number(rep.trading_days || 0),
      universe_count: Number(rep.universe_count || uItems.length),
      initial_capital: cap,
      cash: Number(rep.cash || cap),
      total_equity: Number(rep.total_equity || cap),
      total_return_pct: totRet,
      annual_return_pct: annRet,
      benchmark_return_pct: bmRet,
      excess_return_pct: excRet,
      max_slots: ms,
      perf,
      macro: rep.macro || {},
      holdings: rep.holdings || [],
      trades: rep.trades || [],
      equity_curve: eqC,
      benchmark_curve: bmC,
    };
  }

  async function runU1PortfolioOffMainThread(Q, universeItems, opts) {
    const worker = (typeof window !== "undefined" && (window._v970QuantWorker || window.__v970QuantWorker))
      || (typeof globalThis !== "undefined" && (globalThis._v970QuantWorker || globalThis.__v970QuantWorker))
      || null;
    if (worker && typeof worker.call === "function") {
      try {
        const _n = Array.isArray(universeItems) ? universeItems.length : 0;
        let _uSig = "";
        if (_n > 0) {
          let _h1 = 2166136261 >>> 0, _h2 = 0x9e3779b9 >>> 0;
          for (let _ui = 0; _ui < _n; _ui++) {
            const _it = universeItems[_ui];
            const _bs = _it && Array.isArray(_it.bars) ? _it.bars : null;
            const _bl = _bs && _bs.length ? _bs[_bs.length - 1] : null;
            const _tok = `${_it ? (_it.code || "") : ""}|${_it?.industry || _it?.sector || ""}|${_bl?.open}|${_bl?.high}|${_bl?.low}|${_bs ? _bs.length : 0}|${_bl ? (_bl.date || "") : ""}|${_bl ? (_bl.close || 0) : 0}|${_bl ? (_bl.volume || 0) : 0}`;
            for (let _cj = 0; _cj < _tok.length; _cj++) {
              const _ch = _tok.charCodeAt(_cj);
              _h1 = Math.imul(_h1 ^ _ch, 16777619) >>> 0;
              _h2 = (Math.imul(_h2, 31) + _ch + _ui) >>> 0;
            }
          }
          _uSig = `${_v26U1UniverseSnap.gen}:${_n}:${_h1}:${_h2}`;
        }
        const _canReuse = Boolean(_uSig && typeof window !== "undefined" && window.__hzV26WorkerUniSig === _uSig);
        let wRes = await worker.call(
          "computeDynamicPortfolioU1V25",
          _canReuse ? { useCachedUniverse: true, universeSig: _uSig, opts } : { universeItems, universeSig: _uSig, opts },
          45000
        );
        if (wRes && wRes.__needUniverse) {
          wRes = await worker.call("computeDynamicPortfolioU1V25", { universeItems, universeSig: _uSig, opts }, 45000);
        }
        if (wRes && typeof wRes === "object" && !wRes.__needUniverse) {
          if (_uSig && typeof window !== "undefined") window.__hzV26WorkerUniSig = _uSig;
          return wRes;
        }
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
      }
    }
    return (Q.computeDynamicPortfolioU1V25 || Q.computeDynamicPortfolioU1V23)(universeItems, opts);
  }

  async function handleU1LiveSim(backend, cfg, signal, deps) {
    const { Quant, cnTimeStr, marketDateStr, toNumOr, toPosNum } = deps;
        const act = String(cfg.action || "status").trim().toLowerCase();
        const feeBps = toNumOr(backend.store.settings.params && backend.store.settings.params.cost_bps, 15);
        const buyFeeRate = Math.max(0, Math.min(200, feeBps)) / 10000;

        const mkNewU1Ledger = (capIn, maxSlotsIn) => {
          const cap = (Number.isFinite(Number(capIn)) && Number(capIn) >= 10000 && Number(capIn) <= 1e9) ? Number(capIn) : 200000;
          const ms = Math.max(1, Math.min(30, Math.round(Number(maxSlotsIn || 4))));
          const nowS = cnTimeStr();
          return {
            schema: "u1_live_sim_v23_5",
            engine: "u1_portfolio_v23",
            initial_capital: Math.round(cap * 100) / 100,
            cash: Math.round(cap * 100) / 100,
            max_slots: ms,
            pool_size: 200,
            interval_sec: 180,
            start_date: "",
            auto_running: false,
            scan_count: 0,
            last_scan_at: "",
            last_scan_summary: "模拟盘已就绪，点击「立即同步执行」或「从起始日演练」即可按今日同款组合引擎运行。",
            macro: {},
            holdings: {},
            trades: [],
            equity_curve: [],
            benchmark_curve: [],
            today_signals: [],
            run_logs: [{ time: nowS, event: "初始化", detail: `已建立组合趋势模拟盘，初始本金 ¥${Math.round(cap).toLocaleString("zh-CN")}（与今日选股共用同一引擎）` }],
            perf: { realized_trades: 0, win_rate_pct: 0, max_drawdown_pct: 0, sharpe_ratio: 0, avg_win_pct: 0, avg_loss_pct: 0, payoff_ratio: 0, profit_factor: 0, max_consecutive_losses: 0 },
            updated: new Date().toISOString(),
          };
        };

        const recomputePerf = (led) => {
          const initCap = Math.max(1, Number(led.initial_capital || 200000));
          const eqC = Array.isArray(led.equity_curve) ? led.equity_curve : [];
          const trs = Array.isArray(led.trades) ? led.trades : [];
          let peak = initCap, maxDd = 0;
          for (const pt of eqC) {
            const eq = Number(pt.equity || initCap);
            if (eq > peak) peak = eq;
            const dd = peak > 0 ? ((eq / peak) - 1) * 100 : 0;
            if (dd < maxDd) maxDd = dd;
          }
          const closed = trs.filter((t) => String(t.side || "").toUpperCase() === "SELL" && t.return_pct != null);
          const wins = closed.filter((t) => Number(t.return_pct) > 0).map((t) => Number(t.return_pct));
          const losses = closed.filter((t) => Number(t.return_pct) <= 0).map((t) => Number(t.return_pct));
          const winRate = closed.length ? Math.round((wins.length / closed.length) * 1000) / 10 : 0;
          const avgWin = wins.length ? Math.round((wins.reduce((a, b) => a + b, 0) / wins.length) * 100) / 100 : 0;
          const avgLoss = losses.length ? Math.round((losses.reduce((a, b) => a + b, 0) / losses.length) * 100) / 100 : 0;
          const payoff = (wins.length && losses.length && Math.abs(avgLoss) > 1e-6) ? Math.round((avgWin / Math.abs(avgLoss)) * 100) / 100 : 0;
          const sumWin = closed.filter((t) => Number(t.pnl || 0) > 0).reduce((a, t) => a + Number(t.pnl || 0), 0);
          const sumLoss = Math.abs(closed.filter((t) => Number(t.pnl || 0) <= 0).reduce((a, t) => a + Number(t.pnl || 0), 0));
          const pf = sumLoss > 1e-6 ? Math.round((sumWin / sumLoss) * 100) / 100 : (sumWin > 0 ? 9.99 : 0);
          let sharpe = 0;
          if (eqC.length >= 5) {
            const dR = [];
            for (let i = 1; i < eqC.length; i++) {
              if (Number(eqC[i - 1].equity) > 0) dR.push(Number(eqC[i].equity) / Number(eqC[i - 1].equity) - 1);
            }
            if (dR.length >= 4) {
              const mu = dR.reduce((a, b) => a + b, 0) / dR.length;
              const vari = dR.reduce((a, r) => a + (r - mu) * (r - mu), 0) / dR.length;
              const sdR = Math.sqrt(vari);
              if (sdR > 1e-9) sharpe = Math.round((mu / sdR) * Math.sqrt(242) * 100) / 100;
            }
          }
          let maxCl = 0, curCl = 0;
          for (const t of closed) { if (Number(t.return_pct) <= 0) { curCl++; if (curCl > maxCl) maxCl = curCl; } else { curCl = 0; } }
          led.perf = { realized_trades: closed.length, win_rate_pct: winRate, max_drawdown_pct: Math.round(maxDd * 100) / 100, sharpe_ratio: sharpe, avg_win_pct: avgWin, avg_loss_pct: avgLoss, payoff_ratio: payoff, profit_factor: pf, max_consecutive_losses: maxCl };
        };

        const buildU1SimResp = (led) => {
          const initCap = Math.max(1, Number(led.initial_capital || 200000));
          const cash = Math.round(Number(led.cash || 0) * 100) / 100;
          const hDict = (led.holdings && typeof led.holdings === "object") ? led.holdings : {};
          const heldList = [];
          let heldMv = 0, aShareMv = 0, defMv = 0;
          for (const code of Object.keys(hDict).sort()) {
            const h = hDict[code];
            const sh = Math.round(Number(h && h.shares || 0));
            if (!(sh > 0)) continue;
            const lpx = Number(h.last_price || h.avg_cost || 0);
            const mv = Math.round(sh * lpx * 100) / 100;
            heldMv += mv;
            const _isDefH = code === "511260" || code === "518880";
            if (_isDefH) defMv += mv; else aShareMv += mv;
            const ecost = Number(h.entry_cost || (sh * Number(h.avg_cost || lpx)));
            const upnl = Math.round((mv - ecost) * 100) / 100;
            const upct = ecost > 0 ? Math.round(((mv / ecost) - 1) * 10000) / 100 : 0;
            heldList.push({
              code: String(h.code || code),
              secid: String(h.secid || ((/^[659]/.test(code) ? "1." : "0.") + code)),
              name: String(h.name || code),
              shares: sh, avg_cost: Math.round(Number(h.avg_cost || lpx) * 10000) / 10000,
              last_price: Math.round(lpx * 10000) / 10000, market_value: mv,
              entry_date: String(h.entry_date || ""), entry_cost: Math.round(ecost * 100) / 100,
              unrealized_pnl: upnl, unrealized_pct: upct,
              strategy_name: String(h.strategy_name || "组合引擎"),
              stop_ref: _isDefH ? null : (h.stop_ref || null),
              is_defensive_etf: _isDefH,
            });
          }
          const totEq = Math.round((cash + heldMv) * 100) / 100;
          heldList.forEach((x) => { x.weight_pct = totEq > 0 ? Math.round((x.market_value / totEq) * 1000) / 10 : 0; });
          const totRet = Math.round(((totEq / initCap) - 1) * 10000) / 100;
          const expPct = totEq > 0 ? Math.round((aShareMv / totEq) * 1000) / 10 : 0;
          const defExpPct = totEq > 0 ? Math.round((defMv / totEq) * 1000) / 10 : 0;
          const aShareList = heldList.filter((x) => !x.is_defensive_etf);
          const u1Acc = {
            account_id: "u1_portfolio",
            account_name: "趋势组合模拟盘",
            mode: "u1_portfolio",
            color: "#38bdf8",
            desc: "同步「今日」最新 U1 双核精选（最多4只 · 支持方案1国债泊车 / 方案2稳健杠铃）",
            initial_capital: Math.round(initCap * 100) / 100,
            cash, holdings_mv: Math.round(heldMv * 100) / 100,
            a_share_mv: Math.round(aShareMv * 100) / 100,
            defensive_mv: Math.round(defMv * 100) / 100,
            total_equity: totEq, total_return_pct: totRet, exposure_pct: expPct,
            defensive_exposure_pct: defExpPct,
            a_share_holdings_count: aShareList.length,
            max_slots: Number(led.max_slots || 4),
            holdings: heldList,
            position: aShareList.length === 1 ? aShareList[0] : null,
            trades: (Array.isArray(led.trades) ? led.trades : []).slice(-300),
            equity_curve: (Array.isArray(led.equity_curve) ? led.equity_curve : []).slice(-500),
            perf: led.perf || {},
          };
          return {
            ok: true, engine: "u1_portfolio_v23", schema: "u1_live_sim_v23_5",
            auto_running: Boolean(led.auto_running), scanning: false,
            initial_capital: Math.round(initCap * 100) / 100,
            pool_size: Number(led.pool_size || 200), max_slots: Number(led.max_slots || 4),
            start_date: String(led.start_date || ""), scan_count: Number(led.scan_count || 0),
            last_scan_at: String(led.last_scan_at || ""), last_scan_summary: String(led.last_scan_summary || ""),
            macro: led.macro || {}, accounts: [u1Acc],
            benchmark_curve: (Array.isArray(led.benchmark_curve) ? led.benchmark_curve : []).slice(-500),
            today_signals: (Array.isArray(led.today_signals) ? led.today_signals : []).slice(0, 50),
            run_logs: (Array.isArray(led.run_logs) ? led.run_logs : []).slice(-60),
          };
        };

        // v31.3.0 #31: Never destructively wipe legacy liveSim on read-only status query
        if (!backend.store.liveSim || backend.store.liveSim.schema !== "u1_live_sim_v23_5") {
          const _oldSim = backend.store.liveSim;
          const _hasLegacyData = Boolean(_oldSim && ((_oldSim.holding && _oldSim.holding.secid) || (Array.isArray(_oldSim.history) && _oldSim.history.length > 0) || (Array.isArray(_oldSim.equity_curve) && _oldSim.equity_curve.length > 0)));
          if (act === "status" && _hasLegacyData) {
            const _oldCap = Number(_oldSim.initial_capital || _oldSim.capital || 200000);
            const _oldCash = Number(_oldSim.cash != null ? _oldSim.cash : _oldCap);
            const _oldHoldMv = (_oldSim.holding && Number(_oldSim.holding.shares || 0) > 0 && Number(_oldSim.holding.entry_price || 0) > 0)
              ? Number(_oldSim.holding.shares) * Number(_oldSim.holding.entry_price)
              : 0;
            const _oldEq = Math.round((_oldCash + _oldHoldMv) * 100) / 100;
            return {
              ok: true,
              engine: "legacy_live_sim_readonly",
              legacy_schema: true,
              needs_migration: true,
              initial_capital: _oldCap,
              cash: _oldCash,
              total_equity: _oldEq,
              total_return_pct: _oldCap > 0 ? Math.round(((_oldEq / _oldCap) - 1) * 10000) / 100 : 0,
              holdings: _oldSim.holding ? [_oldSim.holding] : [],
              trades: Array.isArray(_oldSim.history) ? _oldSim.history.slice(-200) : [],
              equity_curve: Array.isArray(_oldSim.equity_curve) ? _oldSim.equity_curve.slice(-500) : [],
              run_logs: Array.isArray(_oldSim.run_logs) ? _oldSim.run_logs.slice(-60) : [],
              message: "检测到旧版单票模拟盘记录，已只读保留（点击「重置/启动」后将自动备份并升级为新版组合账本）",
            };
          }
          const oldCap = _oldSim && (_oldSim.initial_capital || _oldSim.capital);
          const _newLed = mkNewU1Ledger(oldCap || 200000, 4);
          if (_hasLegacyData) _newLed.legacy_backup = JSON.parse(JSON.stringify(_oldSim));
          backend.store.liveSim = _newLed;
          await backend.store.saveLiveSim(true).catch(() => {});
        }
        const led = backend.store.liveSim;

        if (act === "reset") {
          if (backend._simBusy) return { ok: false, error: "模拟盘操作处理中，请稍候" };
          const rawCapIn = cfg.initial_capital !== undefined ? cfg.initial_capital : cfg.capital;
          const cap = (rawCapIn !== undefined && rawCapIn !== null && rawCapIn !== "") ? Number(rawCapIn) : Number(led.initial_capital || 200000);
          if (!Number.isFinite(cap) || cap < 10000 || cap > 1e9) {
            return { ok: false, error: "初始本金必须为 10,000 至 1,000,000,000 之间的有效数字" };
          }
          backend._simBusy = true;
          try {
            const _keepLegacyBk = (led && led.legacy_backup) ? JSON.parse(JSON.stringify(led.legacy_backup)) : null;
            const _freshLed = mkNewU1Ledger(cap, cfg.max_slots || led.max_slots || 4);
            if (_keepLegacyBk) _freshLed.legacy_backup = _keepLegacyBk;
            backend.store.liveSim = _freshLed;
            await backend.store.saveLiveSim(true);
          } finally { backend._simBusy = false; }
          return buildU1SimResp(backend.store.liveSim);
        }

        if (act === "stop") {
          led.auto_running = false;
          await backend.store.saveLiveSim();
          return buildU1SimResp(led);
        }

        if (act === "manual_sell" || act === "sell") {
          const targetCode = String(cfg.code || cfg.expected_secid || cfg.target_secid || "").split(".").pop().trim();
          const hDict = led.holdings || {};
          const h = targetCode ? hDict[targetCode] : null;
          if (!h) return { ok: false, error: "未找到对应的模拟持仓" };
          const todayStr = marketDateStr("CN");
          const _mSellCode = String(h.code || "").trim();
          if (_mSellCode !== "511260" && _mSellCode !== "518880" && h.entry_date && h.entry_date >= todayStr) {
            return { ok: false, error: "A股实行 T+1 交易制度，今日买入的持仓需下一交易日方可卖出" };
          }
          let px = toPosNum(cfg.price, 0);
          if (!px && h.secid) {
            const qm = await backend.data.getQuotes([h.secid], backend.store.settings.data_source, signal, true).catch(() => ({}));
            px = toPosNum(qm[h.secid] && qm[h.secid].price, Number(h.last_price || h.avg_cost || 0));
          }
          if (!(px > 0)) return { ok: false, error: "无法获取有效卖出价格" };
          const isEtf = h.asset_type === "etf" || /^(51|56|58|15|50|16)/.test(targetCode);
          const sellFeeRate = buyFeeRate + (isEtf ? 0 : 0.0005);
          const gross = Math.round(h.shares * px * 100) / 100;
          const fee = Math.round(gross * sellFeeRate * 100) / 100;
          const proceeds = Math.round((gross - fee) * 100) / 100;
          const ecost = Number(h.entry_cost || gross);
          const pnl = Math.round((proceeds - ecost) * 100) / 100;
          const retPct = ecost > 0 ? Math.round(((proceeds / ecost) - 1) * 10000) / 100 : 0;
          const nowS = cnTimeStr();
          led.cash = Math.round((Number(led.cash || 0) + proceeds) * 100) / 100;
          led.trades = Array.isArray(led.trades) ? led.trades : [];
          led.trades.push({
            side: "SELL", date: todayStr, time: nowS, code: targetCode, secid: h.secid || "",
            name: h.name || targetCode, shares: h.shares, price: Math.round(px * 1000) / 1000,
            fee, pnl, return_pct: retPct, strategy_name: h.strategy_name || "组合引擎", reason: "手动平仓",
          });
          led.run_logs = Array.isArray(led.run_logs) ? led.run_logs : [];
          led.run_logs.push({ time: nowS, event: "手动卖出", detail: `手动平仓 ${h.name || targetCode}(${targetCode}) ${h.shares}股 @${px.toFixed(2)}（盈亏 ${retPct >= 0 ? "+" : ""}${retPct.toFixed(2)}%）` });
          delete hDict[targetCode];
          // v31.8.1 Audit Item 32: Recompute exact live equity & upsert today's equity_curve BEFORE recomputePerf
          const _msHoldMv = Object.values(hDict).reduce((acc, x) => acc + Number(x && x.shares || 0) * Number((x && (x.last_price || x.avg_cost)) || 0), 0);
          const _msEqNow = Math.round((Number(led.cash || 0) + _msHoldMv) * 100) / 100;
          const _msInitCap = Math.max(1, Number(led.initial_capital || 200000));
          const _msRetPct = Math.round(((_msEqNow / _msInitCap) - 1) * 10000) / 100;
          led.total_equity = _msEqNow;
          led.equity_curve = Array.isArray(led.equity_curve) ? led.equity_curve : [];
          const _msEqPt = { date: todayStr, equity: _msEqNow, cash: Number(led.cash || 0), return_pct: _msRetPct };
          const _msIdx = led.equity_curve.findIndex((pt) => pt && String(pt.date || "").slice(0, 10) === todayStr);
          if (_msIdx >= 0) led.equity_curve[_msIdx] = Object.assign({}, led.equity_curve[_msIdx], _msEqPt);
          else led.equity_curve.push(_msEqPt);
          recomputePerf(led);
          await backend.store.saveLiveSim(true);
          return buildU1SimResp(led);
        }

        if (act === "run_once" || act === "start" || act === "auto_tick" || act === "replay" || act === "replay_from_date") {
          if (backend._simBusy) return { ok: false, error: "模拟盘正在计算中，请稍候" };
          backend._simBusy = true;
          try {
            const collector = (typeof window !== "undefined" && window.HaoziU1Engine && typeof window.HaoziU1Engine._collectU1UniverseForSim === "function")
              ? window.HaoziU1Engine._collectU1UniverseForSim
              : null;
            const uData = collector ? await collector(backend, signal) : { items: [], hs300_bars: [], cybz_bars: [] };
            const uItems = Array.isArray(uData && uData.items) ? uData.items : [];
            if (!uItems.length) {
              return { ok: false, error: "股票池行情尚未就绪，请先打开「今日」页面等待行情加载完成后再试" };
            }

            if (act === "replay" || act === "replay_from_date") {
              const cap = (cfg.initial_capital !== undefined && Number(cfg.initial_capital) >= 10000) ? Number(cfg.initial_capital) : Number(led.initial_capital || 200000);
              const ms = Math.max(1, Math.min(30, Math.round(Number(cfg.max_slots || led.max_slots || 4))));
              const startD = String(cfg.start_date || "").trim().slice(0, 10);
              const rep = Quant.runU1PortfolioReplay(uItems, {
                initial_capital: cap, start_date: startD, max_slots: ms, cost_bps: feeBps,
                hs300_bars: uData.hs300_bars || [], cybz_bars: uData.cybz_bars || [],
              });
              const nowS = cnTimeStr();
              const newLed = mkNewU1Ledger(cap, ms);
              newLed.cash = rep.cash;
              newLed.start_date = rep.start_date;
              newLed.pool_size = rep.universe_count;
              newLed.macro = rep.macro || {};
              newLed.holdings = {};
              (rep.holdings || []).forEach((h) => { newLed.holdings[h.code] = h; });
              newLed.trades = rep.trades || [];
              newLed.equity_curve = rep.equity_curve || [];
              newLed.benchmark_curve = rep.benchmark_curve || [];
              newLed.perf = rep.perf || {};
              newLed.scan_count = 1;
              newLed.last_scan_at = nowS;
              newLed.last_scan_summary = `已完成 ${rep.start_date} 至 ${rep.end_date} 共 ${rep.trading_days} 个交易日演练（${rep.universe_count} 只股票 · 累计收益 ${rep.total_return_pct >= 0 ? "+" : ""}${rep.total_return_pct.toFixed(2)}% · 最大回撤 ${Number(rep.perf.max_drawdown_pct || 0).toFixed(2)}%）`;
              newLed.run_logs = [{ time: nowS, event: "历史演练", detail: newLed.last_scan_summary }];
              backend.store.liveSim = newLed;
              await backend.store.saveLiveSim(true);
              return buildU1SimResp(newLed);
            }

            // Live U1 scan (run_once / start)
            if (act === "start") led.auto_running = true;
            const nowS = cnTimeStr();
            const todayStr = marketDateStr("CN");
            const hDict = led.holdings || {};
            const _iosSimAm = (() => {
              const r = String(cfg.alloc_mode || led.alloc_mode || (typeof localStorage !== "undefined" ? localStorage.getItem("hz_u1_alloc_mode") : "") || "cash_sweep").trim().toLowerCase();
              return r === "barbell_75_25" ? "barbell_75_25" : "cash_sweep";
            })();
            led.alloc_mode = _iosSimAm;
            // R6-P0-1 & P0-2: Actively fetch live 511260/518880 quotes for MTM & initial defensive ETF build
            const _iosSimDq = {};
            try {
              if (backend && backend.data && typeof backend.data.getQuotes === "function") {
                const _dqm = await backend.data.getQuotes(["1.511260", "1.518880"], backend.store.settings.data_source, signal, false).catch(() => ({}));
                for (const [sid, cd] of [["1.511260", "511260"], ["1.518880", "518880"]]) {
                  const q = (_dqm && (_dqm[sid] || _dqm[cd])) || null;
                  const p = Number((q && (q.price || q.close || q.prev_close)) || 0);
                  if (Number.isFinite(p) && p > 0) {
                    _iosSimDq[cd] = Math.round(p * 10000) / 10000;
                    if (hDict[cd]) hDict[cd].last_price = _iosSimDq[cd];
                  }
                }
              }
            } catch (_) {}
            const curHMap = {};
            let heldMv = 0;
            for (const c of Object.keys(hDict)) {
              const h = hDict[c];
              if (!h || !(h.shares > 0)) continue;
              const px = Number(_iosSimDq[c] || h.last_price || h.avg_cost || 0);
              heldMv += h.shares * px;
              if (c !== "511260" && c !== "518880") {
                curHMap[c] = { shares: h.shares, cost_price: h.avg_cost || px, entry_date: h.entry_date || "", name: h.name || c, secid: h.secid || "" };
              }
            }
            const totEqPre = Number(led.cash || 0) + heldMv;
            const eqHist = (led.equity_curve || []).slice(-25).map((pt) => Number(pt.equity || 0)).filter((x) => x > 0);
            const _simProf = resolveU1Profile(backend, "");
            const _iosSimEqScale = _iosSimAm === "barbell_75_25" ? 0.75 : 1.0;
            const u1Res = await runU1PortfolioOffMainThread(Quant, uItems, {
              profile: _simProf,
              total_capital: totEqPre * _iosSimEqScale,
              current_holdings: curHMap,
              hs300_bars: uData.hs300_bars || null,
              cybz_bars: uData.cybz_bars || null,
              live_calendar: true,
              portfolio_equity_history: eqHist.length >= 21 ? eqHist : [],
            });

            const _toLive = (u1Res && u1Res.today_orders) || {};
            for (const hd of (_toLive.holds || []).concat(_toLive.sells || [])) {
              const hc = String(hd.code || "");
              if (hDict[hc]) {
                if (Number(hd.price) > 0) hDict[hc].last_price = Math.round(Number(hd.price) * 10000) / 10000;
                if (Number(hd.stop_ref) > 0) hDict[hc].stop_ref = Math.round(Number(hd.stop_ref) * 10000) / 10000;
              }
            }
            let cash = Number(led.cash || 0);
            led.trades = Array.isArray(led.trades) ? led.trades : [];
            led.run_logs = Array.isArray(led.run_logs) ? led.run_logs : [];
            const sigsOut = [];
            let execSells = 0, execBuys = 0;

            const _iosSimGate = evalSignalLockGate();
            const _iosNowBj = new Date(Date.now() + 8 * 3600 * 1000);
            const _iosTodayStr = marketDateStr("CN");
            const _iosWd = _iosNowBj.getUTCDay();
            const _iosIsNonTrading = (_iosWd === 0 || _iosWd === 6) || (typeof CN_HOLIDAYS !== "undefined" && CN_HOLIDAYS && typeof CN_HOLIDAYS.has === "function" && CN_HOLIDAYS.has(_iosTodayStr));
            const _iosDeferAuto = (act === "auto_tick" || cfg.auto_loop === true) && (_iosIsNonTrading || !_iosSimGate.can_auto_execute_sim);
            if (_iosDeferAuto) led.run_logs.push({ time: nowS, event: "盘中预演", detail: _iosIsNonTrading ? "周末或节假日休市期，仅更新估值，暂缓自动调仓" : "14:50 前为盘中预演期，仅更新持仓市值，暂缓自动调仓以防信号重绘" });
            for (const sOrd of (_iosDeferAuto ? [] : (_toLive.sells || []))) {
              const sc = String(sOrd.code || "");
              sigsOut.push({ time: nowS, date: todayStr, secid: sOrd.secid || "", code: sc, name: sOrd.name || sc, side: "SELL", strategy_name: "组合风控离场", price: sOrd.price, score: "--" });
              const h = hDict[sc];
              if (!h || (h.entry_date && h.entry_date >= todayStr)) continue;
              const px = Number(sOrd.price || h.last_price || 0);
              if (!(px > 0)) continue;
              const sPc = Number(sOrd.prev_close || h.prev_close || 0);
              const sLim = /^(300|301|688|689)/.test(sc) ? 0.20 : (/^(8|4|92)/.test(sc) ? 0.30 : 0.10);
              if (sPc > 0 && px <= sPc * (1 - sLim) * 1.002) { led.run_logs.push({ time: nowS, event: "跌停顺延", detail: `${h.name || sc}(${sc}) 跌停封板无法卖出，顺延至次日` }); continue; }
              const isEtf = h.asset_type === "etf" || /^(51|56|58|15|50|16)/.test(sc);
              const sellFeeRate = buyFeeRate + (isEtf ? 0 : 0.0005);
              const gross = Math.round(h.shares * px * 100) / 100;
              const fee = Math.round(gross * sellFeeRate * 100) / 100;
              const proceeds = Math.round((gross - fee) * 100) / 100;
              const ecost = Number(h.entry_cost || gross);
              const pnl = Math.round((proceeds - ecost) * 100) / 100;
              const retPct = ecost > 0 ? Math.round(((proceeds / ecost) - 1) * 10000) / 100 : 0;
              cash = Math.round((cash + proceeds) * 100) / 100;
              led.trades.push({ side: "SELL", date: todayStr, time: nowS, code: sc, secid: h.secid || "", name: h.name || sc, shares: h.shares, price: Math.round(px * 1000) / 1000, fee, pnl, return_pct: retPct, strategy_name: h.strategy_name || "组合引擎", reason: String(sOrd.reason || "U1 双核趋势全部离场") });
              led.run_logs.push({ time: nowS, event: "卖出", detail: `卖出 ${h.name || sc}(${sc}) ${h.shares}股 @${px.toFixed(2)}（盈亏 ${retPct >= 0 ? "+" : ""}${retPct.toFixed(2)}%）` });
              delete hDict[sc];
              execSells++;
            }

            const maxSlots = Math.min(4, Math.max(1, Number(led.max_slots || 4)));
            // R5-P0-1: Mode 2 (barbell_75_25) overweight A-share trim before buys & defensive ETF rebalance
            if (!_iosDeferAuto && _iosSimAm === "barbell_75_25") {
              const _eqMid = cash + Object.values(hDict).reduce((s, x) => s + Number(x.shares || 0) * Number(x.last_price || x.avg_cost || 0), 0);
              const _asMvMid = Object.entries(hDict).reduce((s, [k, x]) => (k === "511260" || k === "518880") ? s : s + Number(x.shares || 0) * Number(x.last_price || x.avg_cost || 0), 0);
              if (_eqMid > 0 && _asMvMid > _eqMid * 0.77) {
                const _excessAs = _asMvMid - (_eqMid * 0.75);
                let _remExcess = _excessAs;
                const _asElig = [];
                for (const [_ce, _he] of Object.entries(hDict)) {
                  if (_ce === "511260" || _ce === "518880" || !(Number(_he && _he.shares) > 0)) continue;
                  if (_he.entry_date && _he.entry_date >= todayStr) continue;
                  const _epx = Number(_he.last_price || _he.avg_cost || 0);
                  if (!(_epx > 0)) continue;
                  const _epc = Number(_he.prev_close || 0);
                  const _elim = /^(300|301|688|689)/.test(_ce) ? 0.20 : (/^(8|4|92)/.test(_ce) ? 0.30 : 0.10);
                  if (_epc > 0 && _epx <= _epc * (1 - _elim) * 1.002) { led.run_logs.push({ time: nowS, event: "跌停顺延", detail: `${_he.name || _ce}(${_ce}) 跌停封板无法执行杠铃减仓，顺延至次日` }); continue; }
                  _asElig.push([_ce, _he, _epx]);
                }
                const _trimPlan = {};
                for (const [_tc, _th, _tpx] of _asElig.slice().sort((a, b) => (Number(b[1].shares) * b[2]) - (Number(a[1].shares) * a[2]))) {
                  const _oldSh = Math.round(Number(_th.shares || 0));
                  const _wantV = _excessAs * ((_oldSh * _tpx) / Math.max(_asMvMid, 1e-6));
                  const _isStarT = /^(688|689)/.test(_tc);
                  let _tsh = _isStarT ? Math.min(_oldSh, Math.floor(_wantV / _tpx)) : Math.min(_oldSh, Math.floor(_wantV / (_tpx * 100)) * 100);
                  if (_isStarT && (_oldSh - _tsh) > 0 && (_oldSh - _tsh) < 200) _tsh = _oldSh > 200 ? (_oldSh - 200) : 0;
                  if (_tsh > 0) { _trimPlan[_tc] = _tsh; _remExcess = Math.max(0, _remExcess - _tsh * _tpx); }
                }
                if (_remExcess > _eqMid * 0.02) {
                  for (const [_tc, _th, _tpx] of _asElig.slice().sort((a, b) => (a[2] * (/^(688|689)/.test(a[0]) ? 1 : 100)) - (b[2] * (/^(688|689)/.test(b[0]) ? 1 : 100)))) {
                    if (_remExcess <= _eqMid * 0.01) break;
                    const _oldSh = Math.round(Number(_th.shares || 0));
                    const _already = Number(_trimPlan[_tc] || 0);
                    const _leftSh = _oldSh - _already;
                    if (_leftSh <= 0) continue;
                    const _isStarT = /^(688|689)/.test(_tc);
                    let _addSh = _isStarT ? Math.min(_leftSh, Math.floor(_remExcess / _tpx)) : Math.min(_leftSh, Math.floor(_remExcess / (_tpx * 100)) * 100);
                    if (_isStarT && (_leftSh - _addSh) > 0 && (_leftSh - _addSh) < 200) _addSh = _leftSh > 200 ? (_leftSh - 200) : 0;
                    if (_addSh > 0) { _trimPlan[_tc] = _already + _addSh; _remExcess = Math.max(0, _remExcess - _addSh * _tpx); }
                  }
                }
                for (const [_tc, _th, _tpx] of _asElig) {
                  const _tsh = Number(_trimPlan[_tc] || 0);
                  if (!(_tsh > 0)) continue;
                  const _oldSh = Math.round(Number(_th.shares || 0));
                  const _isEtfT = _th.asset_type === "etf" || /^(51|56|58|15|50|16)/.test(_tc);
                  const _tFeeR = buyFeeRate + (_isEtfT ? 0 : 0.0005);
                  const _tGross = Math.round(_tsh * _tpx * 100) / 100;
                  const _tFee = Math.round(_tGross * _tFeeR * 100) / 100;
                  const _tProc = Math.round((_tGross - _tFee) * 100) / 100;
                  const _tCostPart = Math.round(Number(_th.entry_cost || (_oldSh * Number(_th.avg_cost || _tpx))) * (_tsh / _oldSh) * 100) / 100;
                  const _tPnl = Math.round((_tProc - _tCostPart) * 100) / 100;
                  const _tRet = _tCostPart > 0 ? Math.round(((_tProc / _tCostPart) - 1) * 10000) / 100 : 0;
                  cash = Math.round((cash + _tProc) * 100) / 100;
                  _th.shares = _oldSh - _tsh;
                  if (_th.shares <= 0) delete hDict[_tc];
                  else _th.entry_cost = Math.round(Math.max(0, Number(_th.entry_cost || 0) - _tCostPart) * 100) / 100;
                  led.trades.push({ side: "SELL", date: todayStr, time: nowS, code: _tc, secid: _th.secid || "", name: _th.name || _tc, shares: _tsh, price: Math.round(_tpx * 1000) / 1000, fee: _tFee, pnl: _tPnl, return_pct: _tRet, strategy_name: "75/25杠铃降仓", reason: "模式2（75/25稳健杠铃）A股超配减仓，腾挪25%债金压舱资金" });
                  led.run_logs.push({ time: nowS, event: "杠铃减仓", detail: `模式2减仓 ${_th.name || _tc}(${_tc}) ${_tsh}股 @${_tpx.toFixed(2)}（盈亏 ${_tRet >= 0 ? "+" : ""}${_tRet.toFixed(2)}%）` });
                  execSells++;
                }
              }
            }
            for (const bOrd of (_iosDeferAuto ? [] : (_toLive.buys || []))) {
              const bc = String(bOrd.code || "");
              const sf = bOrd.sig_flags || {};
              const sn = [sf.d15 ? "磐石稳趋" : "", sf.s1 ? "双核驭波" : ""].filter(Boolean).join("+") || "组合引擎";
              const bSecid = String(bOrd.secid || ((/^[659]/.test(bc) ? "1." : "0.") + bc));
              sigsOut.push({ time: nowS, date: todayStr, secid: bSecid, code: bc, name: bOrd.name || bc, side: "BUY", strategy_name: sn, price: bOrd.price, score: bOrd.score });
              const _iosAShareCnt = Object.keys(hDict).filter((k) => k !== "511260" && k !== "518880").length;
              if (_iosAShareCnt >= maxSlots || !bc || hDict[bc]) continue;
              const px = Number(bOrd.price || 0);
              if (!(px > 0)) continue;
              const bPc = Number(bOrd.prev_close || 0);
              const bLim = /^(300|301|688|689)/.test(bc) ? 0.20 : (/^(8|4|92)/.test(bc) ? 0.30 : 0.10);
              if (bPc > 0 && px >= bPc * (1 + bLim) * 0.998) { led.run_logs.push({ time: nowS, event: "涨停跳过", detail: `${bOrd.name || bc}(${bc}) 涨停封板无法买入，放弃` }); continue; }
              const targetSh = Math.round(Number(bOrd.shares || 0));
              const isStar = /^(688|689)/.test(bc);
              const lot = isStar ? 1 : 100;
              const minSh = isStar ? 200 : 100;
              // R2-P1: T+0 auto-redeem 511260 parked bond ETF whenever cash < target A-share order cost (protecting Mode 2 12.5% core)
              const _reqSh = Math.max(minSh, targetSh);
              const _needCash = Math.max(0, _reqSh * px * (1 + buyFeeRate) - cash);
              if (hDict["511260"] && _needCash > 1) {
                const _bh = hDict["511260"];
                const _bpx = Number(_iosSimDq["511260"] || _bh.last_price || _bh.avg_cost || 0);
                const _eqPre = cash + Object.values(hDict).reduce((s, x) => s + Number(x.shares || 0) * Number(x.last_price || x.avg_cost || 0), 0);
                const _permBondSh = (_iosSimAm === "barbell_75_25" && _bpx > 0) ? Math.floor((_eqPre * 0.125) / (_bpx * 100)) * 100 : 0;
                const _availBondSh = Math.max(0, Math.round(Number(_bh.shares || 0)) - _permBondSh);
                if (_bpx > 0 && _availBondSh >= 100) {
                  const _rSh = Math.min(_availBondSh, (Math.floor(_needCash / (_bpx * 100)) + 1) * 100);
                  if (_rSh >= 100) {
                    const _rg = Math.round(_rSh * _bpx * 100) / 100;
                    const _rf = Math.round(_rg * buyFeeRate * 100) / 100;
                    cash = Math.round((cash + _rg - _rf) * 100) / 100;
                    const _oldBsh = Math.round(Number(_bh.shares || 0));
                    const _rProc = Math.round((_rg - _rf) * 100) / 100;
                    const _rCostPart = Math.round(Number(_bh.entry_cost || (_oldBsh * Number(_bh.avg_cost || _bpx))) * (_rSh / Math.max(_oldBsh, 1)) * 100) / 100;
                    const _rPnl = Math.round((_rProc - _rCostPart) * 100) / 100;
                    const _rRet = _rCostPart > 0 ? Math.round(((_rProc / _rCostPart) - 1) * 10000) / 100 : 0;
                    _bh.shares = _oldBsh - _rSh;
                    if (_bh.shares <= 0) delete hDict["511260"];
                    else if (_oldBsh > 0) _bh.entry_cost = Math.round(Math.max(0, Number(_bh.entry_cost || 0) - _rCostPart) * 100) / 100;
                    led.trades.push({ side: "SELL", date: todayStr, time: nowS, code: "511260", secid: "1.511260", name: "十年国债ETF", shares: _rSh, price: Math.round(_bpx * 1000) / 1000, fee: _rf, pnl: _rPnl, return_pct: _rRet, strategy_name: "防御泊车赎回", reason: "T+0 赎回泊车国债腾挪买股资金" });
                    led.run_logs.push({ time: nowS, event: "泊车赎回", detail: `T+0 卖出十年国债ETF(511260) ${_rSh}股 @${_bpx.toFixed(3)} 腾挪买股资金` });
                  }
                }
              }
              const maxAff = Math.floor(cash / (px * (1 + buyFeeRate)));
              let sh = isStar ? Math.min(targetSh, maxAff) : Math.floor(Math.min(targetSh, maxAff) / lot) * lot;
              if (sh < minSh) continue;
              let gross = Math.round(sh * px * 100) / 100;
              let fee = Math.round(gross * buyFeeRate * 100) / 100;
              let cost = Math.round((gross + fee) * 100) / 100;
              while (sh >= minSh && cost > cash + 1e-6) { sh -= lot; gross = Math.round(sh * px * 100) / 100; fee = Math.round(gross * buyFeeRate * 100) / 100; cost = Math.round((gross + fee) * 100) / 100; }
              if (sh < minSh) continue;
              cash = Math.round(Math.max(0, cash - cost) * 100) / 100;
              hDict[bc] = { code: bc, secid: bSecid, name: String(bOrd.name || bc), asset_type: "stock", shares: sh, avg_cost: Math.round(px * 10000) / 10000, entry_date: todayStr, entry_cost: cost, strategy_name: sn, stop_ref: bOrd.stop_ref ? Number(bOrd.stop_ref) : null, last_price: Math.round(px * 10000) / 10000 };
              led.trades.push({ side: "BUY", date: todayStr, time: nowS, code: bc, secid: bSecid, name: String(bOrd.name || bc), shares: sh, price: Math.round(px * 1000) / 1000, fee, pnl: null, return_pct: null, strategy_name: sn, score: bOrd.score, reason: `今日新买点（${sn}，综合分 ${bOrd.score ?? "--"}）` });
              led.run_logs.push({ time: nowS, event: "买入", detail: `买入 ${bOrd.name || bc}(${bc}) ${sh}股 @${px.toFixed(2)}（${sn}）` });
              execBuys++;
            }

            // R2-P1: Mode 1/2 defensive ETF sleeve rebalance (511260 / 518880), strictly gated by 14:50 lock
            const _simEqNow = cash + Object.values(hDict).reduce((s, x) => s + Number(x.shares || 0) * Number(x.last_price || x.avg_cost || 0), 0);
            const _simAShareMv = Object.entries(hDict).reduce((s, [k, x]) => (k === "511260" || k === "518880") ? s : s + Number(x.shares || 0) * Number(x.last_price || x.avg_cost || 0), 0);
            if (!_iosDeferAuto && _simEqNow > 0) {
              const _sScale = _iosSimAm === "barbell_75_25" ? 0.75 : 1.0;
              const _sIdle = Math.max(0, _simEqNow * _sScale - _simAShareMv);
              const _sRawSw = Math.max(0, _sIdle - _simEqNow * 0.03);
              const _sSwBond = _sRawSw >= _simEqNow * 0.05 ? _sRawSw : 0;
              const _sTargets = [
                ["511260", "1.511260", "十年国债ETF", (_iosSimAm === "barbell_75_25" ? _simEqNow * 0.125 : 0) + _sSwBond, true],
                ["518880", "1.518880", "黄金ETF", (_iosSimAm === "barbell_75_25" ? _simEqNow * 0.125 : 0), true],
              ];
              for (const [_ec, _esid, _enm, _etgt, _isT0] of _sTargets) {
                const _eh = hDict[_ec];
                if (!_eh) continue;
                const _epx = Number(_iosSimDq[_ec] || _eh.last_price || _eh.avg_cost || 0);
                if (!(_epx > 0)) continue;
                const _curSh = Math.round(Number(_eh.shares || 0));
                const _excess = _curSh * _epx - _etgt;
                if ((_etgt <= 0 && _curSh >= 100) || _excess > _simEqNow * 0.03) {
                  if (!_isT0 && _eh.entry_date && String(_eh.entry_date) >= todayStr) continue;
                  const _ssh = _etgt <= 0 ? _curSh : Math.min(_curSh, Math.floor(_excess / (_epx * 100)) * 100);
                  if (_ssh >= 100) {
                    const _sg = Math.round(_ssh * _epx * 100) / 100;
                    const _sf = Math.round(_sg * buyFeeRate * 100) / 100;
                    cash = Math.round((cash + _sg - _sf) * 100) / 100;
                    const _sProc = Math.round((_sg - _sf) * 100) / 100;
                    const _sCostPart = Math.round(Number(_eh.entry_cost || (_curSh * Number(_eh.avg_cost || _epx))) * (_ssh / Math.max(_curSh, 1)) * 100) / 100;
                    const _sPnl = Math.round((_sProc - _sCostPart) * 100) / 100;
                    const _sRet = _sCostPart > 0 ? Math.round(((_sProc / _sCostPart) - 1) * 10000) / 100 : 0;
                    _eh.shares = _curSh - _ssh;
                    if (_eh.shares <= 0) delete hDict[_ec];
                    else if (_curSh > 0) _eh.entry_cost = Math.round(Math.max(0, Number(_eh.entry_cost || 0) - _sCostPart) * 100) / 100;
                    led.trades.push({ side: "SELL", date: todayStr, time: nowS, code: _ec, secid: _esid, name: _enm, shares: _ssh, price: Math.round(_epx * 1000) / 1000, fee: _sf, pnl: _sPnl, return_pct: _sRet, strategy_name: "防御配置调仓", reason: "模式切换/超配减仓防守ETF" });
                    led.run_logs.push({ time: nowS, event: "防御调仓", detail: `卖出 ${_enm}(${_ec}) ${_ssh}股 @${_epx.toFixed(3)}` });
                  }
                }
              }
              for (const [_ec, _esid, _enm, _etgt] of _sTargets) {
                if (!(_etgt > 0)) continue;
                const _eh = hDict[_ec];
                const _epx = Number(_iosSimDq[_ec] || (_eh && _eh.last_price) || 0);
                if (!(_epx > 0)) continue;
                const _curMv = _eh ? Math.round(Number(_eh.shares || 0)) * _epx : 0;
                const _diff = _etgt - _curMv;
                if (_diff > _simEqNow * 0.03 && cash >= _epx * 100 * (1 + buyFeeRate)) {
                  const _bsh = Math.min(Math.floor(_diff / (_epx * 100)) * 100, Math.floor(cash / (_epx * 100 * (1 + buyFeeRate))) * 100);
                  if (_bsh >= 100) {
                    const _eg = Math.round(_bsh * _epx * 100) / 100;
                    const _ef = Math.round(_eg * buyFeeRate * 100) / 100;
                    cash = Math.round(Math.max(0, cash - _eg - _ef) * 100) / 100;
                    if (_eh) {
                      _eh.shares = Math.round(Number(_eh.shares || 0)) + _bsh;
                      _eh.last_price = Math.round(_epx * 10000) / 10000;
                      _eh.entry_cost = Math.round((Number(_eh.entry_cost || 0) + _eg + _ef) * 100) / 100;
                      if (_eh.shares > 0) _eh.avg_cost = Math.round((_eh.entry_cost / _eh.shares) * 10000) / 10000;
                    } else {
                      hDict[_ec] = { code: _ec, secid: _esid, name: _enm, asset_type: "etf", shares: _bsh, avg_cost: Math.round(_epx * 10000) / 10000, entry_date: todayStr, entry_cost: Math.round((_eg + _ef) * 100) / 100, strategy_name: "防御泊车/压舱", stop_ref: null, last_price: Math.round(_epx * 10000) / 10000 };
                    }
                    led.trades.push({ side: "BUY", date: todayStr, time: nowS, code: _ec, secid: _esid, name: _enm, shares: _bsh, price: Math.round(_epx * 1000) / 1000, fee: _ef, pnl: null, return_pct: null, strategy_name: "防御配置", reason: "闲置泊车/杠铃压舱买入防守ETF" });
                    led.run_logs.push({ time: nowS, event: "防御配置", detail: `买入 ${_enm}(${_ec}) ${_bsh}股 @${_epx.toFixed(3)}` });
                  }
                }
              }
            }

            led.cash = Math.round(cash * 100) / 100;
            led.holdings = hDict;
            led.macro = (u1Res && u1Res.macro_dashboard) || {};
            led.today_signals = sigsOut;
            led.pool_size = uItems.length;
            led.scan_count = Number(led.scan_count || 0) + 1;
            led.last_scan_at = nowS;
            const _iosAShareEnd = Object.keys(hDict).filter((k) => k !== "511260" && k !== "518880").length;
            const _iosDefEnd = Object.keys(hDict).filter((k) => k === "511260" || k === "518880").length;
            const _iosDefSfx = _iosDefEnd > 0 ? `（另含防守ETF ${_iosDefEnd} 只）` : "";
            led.last_scan_summary = `已按今日同款组合引擎扫描 ${uItems.length} 只股票 · 买入 ${execBuys} 笔 / 卖出 ${execSells} 笔 · A股持仓 ${_iosAShareEnd}/${maxSlots} 只${_iosDefSfx}`;
            if (led.run_logs.length > 80) led.run_logs = led.run_logs.slice(-80);
            let _asMvEnd = 0, _defMvEnd = 0;
            for (const c of Object.keys(hDict)) {
              const mv = hDict[c].shares * Number(hDict[c].last_price || hDict[c].avg_cost || 0);
              if (c === "511260" || c === "518880") _defMvEnd += mv; else _asMvEnd += mv;
            }
            const heldMvNow = _asMvEnd + _defMvEnd;
            const totEq = Math.round((cash + heldMvNow) * 100) / 100;
            const initCap = Math.max(1, Number(led.initial_capital || 200000));
            const nav = Math.round((totEq / initCap) * 10000) / 10000;
            led.equity_curve = Array.isArray(led.equity_curve) ? led.equity_curve : [];
            const pt = { date: todayStr, equity: totEq, nav, return_pct: Math.round((nav - 1) * 10000) / 100, exposure_pct: totEq > 0 ? Math.round((_asMvEnd / totEq) * 1000) / 10 : 0, defensive_exposure_pct: totEq > 0 ? Math.round((_defMvEnd / totEq) * 1000) / 10 : 0, holdings_count: _iosAShareEnd };
            if (led.equity_curve.length && led.equity_curve[led.equity_curve.length - 1].date === todayStr) led.equity_curve[led.equity_curve.length - 1] = pt;
            else led.equity_curve.push(pt);
            if (led.equity_curve.length > 500) led.equity_curve = led.equity_curve.slice(-500);
            recomputePerf(led);
            await backend.store.saveLiveSim(true);
            return buildU1SimResp(led);
          } finally { backend._simBusy = false; }
        }

        // Default status: refresh live quotes for held stocks
        const hDict = led.holdings || {};
        const secids = Object.values(hDict).map((h) => h && h.secid).filter(Boolean);
        if (secids.length) {
          const qm = await backend.data.getQuotes(secids, backend.store.settings.data_source, signal).catch(() => ({}));
          for (const h of Object.values(hDict)) {
            const q = h && h.secid ? qm[h.secid] : null;
            if (q && Number(q.price) > 0) h.last_price = Math.round(Number(q.price) * 10000) / 10000;
          }
        }
        return buildU1SimResp(led);
      
  }

  const _v26IosOverlayState = { ts: 0, date: "", quotes: {}, fetchedEod: false };
  function _v26CnOverlayClock() {
    const bj = new Date(Date.now() + 8 * 3600000);
    const dow = bj.getUTCDay();
    const hh = bj.getUTCHours(), mm = bj.getUTCMinutes();
    const hhmm = hh * 100 + mm;
    const todayIso = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, "0")}-${String(bj.getUTCDate()).padStart(2, "0")}`;
    const isWkday = dow >= 1 && dow <= 5;
    const inSess = isWkday && hhmm >= 925 && hhmm <= 1505;
    const postEod = isWkday && hhmm > 1505;
    return { todayIso, hh, mm, hhmm, inSess, postEod };
  }
  function _v26CnVolProj(hh, mm, hhmm, inSess) {
    if (!inSess || hhmm < 930 || hhmm >= 1500) return 1.0;
    let elap = 120.0;
    if (hhmm <= 1130) elap = Math.max(1.0, (hh - 9) * 60 + (mm - 30));
    else if (hhmm >= 1300) elap = Math.max(120.0, Math.min(240.0, 120 + (hh - 13) * 60 + mm));
    const uPts = [[0, 0.04], [15, 0.14], [30, 0.23], [60, 0.37], [120, 0.54], [150, 0.65], [180, 0.75], [210, 0.86], [240, 1.00]];
    let cumFrac = 1.0;
    for (let i = 0; i < uPts.length - 1; i++) {
      const [t0, f0] = uPts[i], [t1, f1] = uPts[i + 1];
      if (elap <= t1) { cumFrac = f0 + (f1 - f0) * ((elap - t0) / Math.max(1e-6, t1 - t0)); break; }
    }
    return Math.min(6.0, Math.max(1.0, 1.0 / Math.max(0.16, cumFrac)));
  }
  async function _v26FetchIosTencentBatch(codes, timeoutMs = 2500) {
    const out = {};
    if (!codes || !codes.length || typeof window === "undefined" || !window.HaoziNative || typeof window.HaoziNative.httpFetch !== "function") return out;
    const qSyms = [];
    const idxMap = {};
    for (const raw of codes) {
      const s = String(raw || "").trim().toLowerCase();
      if (s === "sh000300" || s === "sz399006") { qSyms.push(s); idxMap[s] = "IDX_" + s.slice(2); continue; }
      const c6 = s.replace(/^[01]\./, "").padStart(6, "0");
      if (!/^\d{6}$/.test(c6)) continue;
      const pref = /^(4|8|92)/.test(c6) ? "bj" : (/^[569]/.test(c6) ? "sh" : "sz");
      qSyms.push(pref + c6);
    }
    if (!qSyms.length) return out;
    try {
      const resp = await window.HaoziNative.httpFetch(`https://qt.gtimg.cn/q=${qSyms.join(",")}`, {
        method: "GET",
        headers: { Referer: "https://gu.qq.com/" },
        timeoutMs,
      });
      if (!resp || !resp.ok || !resp.text) return out;
      for (const line of String(resp.text).split(/\r?\n/)) {
        const eqIdx = line.indexOf('="');
        if (eqIdx < 0) continue;
        const lhs = line.slice(0, eqIdx).trim().toLowerCase();
        const symTok = lhs.includes("v_") ? lhs.split("v_").pop() : "";
        const body = line.slice(eqIdx + 2).replace(/"[;\s]*$/, "");
        const parts = body.split("~");
        if (parts.length < 38) continue;
        const c6 = idxMap[symTok] || String(parts[2] || "").trim().padStart(6, "0");
        const qf = (i) => { const raw = String(parts[i] || "").trim(); const s = raw.includes("/") ? raw.split("/").pop() : raw; const n = Number(s); return Number.isFinite(n) ? n : 0; };
        const closeP = qf(3), openP = qf(5), volHand = qf(6), amtWan = qf(37);
        if (!(closeP > 0 && openP > 0 && volHand > 0)) continue;
        let highP = qf(33), lowP = qf(34);
        if (!(highP > 0)) highP = Math.max(openP, closeP);
        if (!(lowP > 0)) lowP = Math.min(openP, closeP);
        const qtRaw = String(parts[30] || "").trim();
        const qDate = /^\d{8}/.test(qtRaw) ? `${qtRaw.slice(0, 4)}-${qtRaw.slice(4, 6)}-${qtRaw.slice(6, 8)}` : "";
        out[c6] = {
          open: Math.round(openP * 10000) / 10000,
          high: Math.round(Math.max(highP, openP, closeP) * 10000) / 10000,
          low: Math.round(Math.min(lowP, openP, closeP) * 10000) / 10000,
          close: Math.round(closeP * 10000) / 10000,
          volume: Math.round(Math.max(0, volHand) * 100) / 100,
          volume_unit: "lot",
          amount: Math.round(Math.max(0, amtWan > 0 ? amtWan * 10000 : closeP * volHand * 100) * 100) / 100,
          quote_date: qDate,
          quote_time: qtRaw,
        };
      }
    } catch (_) {}
    return out;
  }
  async function _v26ApplyIosIntradayOverlay(universeItems, hs300Bars, cybzBars, forceRefresh) {
    const clk = _v26CnOverlayClock();
    const meta = { mode: "local_daily", as_of_date: "", as_of_time: "", aligned_count: 0, vol_proj_factor: 1.0, hs300Bars, cybzBars };
    if ((!clk.inSess && !clk.postEod) || !Array.isArray(universeItems) || !universeItems.length) return { items: universeItems, meta };
    if (typeof window === "undefined" || !window.HaoziNative || typeof window.HaoziNative.httpFetch !== "function") return { items: universeItems, meta };
    const nowMs = Date.now();
    const ttlMs = clk.postEod ? 3600000 : 1800000;
    let quotes = (_v26IosOverlayState.date === clk.todayIso) ? _v26IosOverlayState.quotes : {};
    let cachedEod = (_v26IosOverlayState.date === clk.todayIso) ? Boolean(_v26IosOverlayState.fetchedEod) : false;
    const stale = !quotes || !Object.keys(quotes).length || (nowMs - _v26IosOverlayState.ts) >= ttlMs || (clk.postEod && !cachedEod);
    if (forceRefresh || stale) {
      const codes = ["sh000300", "sz399006"].concat(universeItems.map((x) => x.code));
      const chunks = [];
      for (let i = 0; i < codes.length; i += 80) chunks.push(codes.slice(i, i + 80));
      const merged = {};
      const t0 = Date.now();
      const maxMs = forceRefresh ? 5500 : 4000;
      for (let i = 0; i < chunks.length; i += 4) {
        if (Date.now() - t0 >= maxMs) break;
        const res = await Promise.all(chunks.slice(i, i + 4).map((ch) => _v26FetchIosTencentBatch(ch, 2200).catch(() => ({}))));
        for (const r of res) Object.assign(merged, r);
      }
      if (Object.keys(merged).length) {
        _v26IosOverlayState.quotes = merged;
        _v26IosOverlayState.date = clk.todayIso;
        _v26IosOverlayState.ts = Date.now();
        _v26IosOverlayState.fetchedEod = Boolean(clk.postEod);
        quotes = merged;
        cachedEod = Boolean(clk.postEod);
      }
    }
    if (clk.postEod && !cachedEod) return { items: universeItems, meta };
    if (!quotes || !Object.keys(quotes).length) return { items: universeItems, meta };
    const volProj = _v26CnVolProj(clk.hh, clk.mm, clk.hhmm, clk.inSess);
    const priorDates = [];
    for (const ib of [hs300Bars, cybzBars]) {
      if (Array.isArray(ib)) {
        for (const b of ib.slice(-5)) {
          const bd = String((b && b.date) || "").slice(0, 10);
          if (bd && bd < clk.todayIso) priorDates.push(bd);
        }
      }
    }
    const stockPriorCnt = {};
    for (const it of universeItems) {
      const bs = it && it.bars;
      if (!Array.isArray(bs) || !bs.length) continue;
      const d1 = String((bs[bs.length - 1] && bs[bs.length - 1].date) || "").slice(0, 10);
      if (d1 && d1 < clk.todayIso) stockPriorCnt[d1] = (stockPriorCnt[d1] || 0) + 1;
      else if (d1 === clk.todayIso && bs.length >= 2) {
        const d2 = String((bs[bs.length - 2] && bs[bs.length - 2].date) || "").slice(0, 10);
        if (d2 && d2 < clk.todayIso) stockPriorCnt[d2] = (stockPriorCnt[d2] || 0) + 1;
      }
    }
    const topPrior = Object.entries(stockPriorCnt).sort((a, b) => (b[1] - a[1]) || b[0].localeCompare(a[0]))[0];
    if (topPrior && topPrior[0]) priorDates.push(topPrior[0]);
    const expectedPrevTd = priorDates.length ? priorDates.sort()[priorDates.length - 1] : "";
    const ovIdx = (ibars, qkey) => {
      const iq = quotes[qkey];
      if (!Array.isArray(ibars) || !ibars.length || !iq) return ibars;
      if (iq.quote_date && iq.quote_date !== clk.todayIso) return ibars;
      const ibar = { date: clk.todayIso, open: iq.open, high: iq.high, low: iq.low, close: iq.close, volume: iq.volume, amount: iq.amount };
      const ilast = String((ibars[ibars.length - 1] && ibars[ibars.length - 1].date) || "").slice(0, 10);
      if (ilast === clk.todayIso) return ibars.slice(0, -1).concat([ibar]);
      if (ilast < clk.todayIso) {
        if (expectedPrevTd && ilast < expectedPrevTd) return ibars;
        return ibars.concat([ibar]);
      }
      return ibars;
    };
    meta.hs300Bars = ovIdx(hs300Bars, "IDX_000300");
    meta.cybzBars = ovIdx(cybzBars, "IDX_399006");
    let aligned = 0, sampleHhmm = "";
    const outItems = universeItems.map((it) => {
      const q = quotes[it.code];
      if (!q || (q.quote_date && q.quote_date !== clk.todayIso)) return it;
      if (!sampleHhmm && q.quote_time && /^\d{12}/.test(q.quote_time)) sampleHhmm = `${q.quote_time.slice(8, 10)}:${q.quote_time.slice(10, 12)}`;
      const bs = it.bars;
      const lastDt = String((bs[bs.length - 1] && bs[bs.length - 1].date) || "").slice(0, 10);
      const liveBar = {
        date: clk.todayIso, open: q.open, high: q.high, low: q.low, close: q.close,
        volume: Math.round(Number(q.volume || 0) * volProj * 100) / 100,
        volume_unit: q.volume_unit || "lot",
        amount: Math.round(Number(q.amount || 0) * volProj * 100) / 100,
      };
      if (lastDt === clk.todayIso) { aligned++; return Object.assign({}, it, { bars: bs.slice(0, -1).concat([liveBar]) }); }
      if (lastDt < clk.todayIso) {
        if (expectedPrevTd && lastDt < expectedPrevTd) return it;
        aligned++;
        return Object.assign({}, it, { bars: bs.concat([liveBar]) });
      }
      return it;
    });
    if (aligned > 0) {
      meta.mode = clk.inSess ? "intraday_live" : "post_close_quote";
      meta.as_of_date = clk.todayIso;
      meta.as_of_time = sampleHhmm || `${String(clk.hh).padStart(2, "0")}:${String(clk.mm).padStart(2, "0")}`;
      meta.aligned_count = aligned;
      meta.vol_proj_factor = Math.round(volProj * 100) / 100;
    }
    return { items: outItems, meta };
  }

  async function handleU1Route(backend, qs, method, body, signal, pcFallbackReason) {
    try {
      const Q = (typeof window !== "undefined" && window.HaoziQuant) ? window.HaoziQuant : null;
      if (!Q || typeof Q.computeDynamicPortfolioU1V23 !== "function") {
        return { ok: false, error: "均衡配置引擎未就绪" };
      }
      if (backend && typeof backend._loadAutopilotState === "function") {
        try { await backend._loadAutopilotState(); } catch (_) {}
      }
      const apSt = (backend && backend._apState && typeof backend._apState === "object") ? backend._apState : {};
      const apHolds = Array.isArray(apSt.holdings) ? apSt.holdings : [];
      const forceRef = getQsParam(qs, "refresh") === "1";
      const capQ = Number(getQsParam(qs, "capital"));
      const apCap = Number(apSt.total_capital || 200000);
      const apCash = Number(apSt.cash !== undefined ? apSt.cash : apCap);

      // Build current_holdings map (6-digit A-share code -> { shares, cost_price, entry_date })
      const currentHoldings = {};
      const heldCodes = new Set();
      const targetMap = new Map();
      let estHoldVal = 0;

      for (const h of apHolds) {
        if (!h) continue;
        const parsed = parseAShareCandidate(h.secid || h.code, h.name);
        const shares = Math.round(Number(h.shares || 0));
        if (!parsed || !(shares > 0)) continue;
        const costPx = Number(h.entry_price != null ? h.entry_price : (h.avg_cost != null ? h.avg_cost : (h.cost_price || 0)));
        const curPx = Number(h.price != null ? h.price : (h.live_price != null ? h.live_price : costPx));
        if (Number.isFinite(curPx) && curPx > 0) estHoldVal += curPx * shares;
        heldCodes.add(parsed.code);
        const _avRaw = h.available_shares !== undefined ? h.available_shares : h.sellable_shares;
        const _avVal = (_avRaw !== undefined && _avRaw !== null && Number.isFinite(Number(_avRaw)) && Number(_avRaw) >= 0)
          ? Math.min(shares, Math.round(Number(_avRaw)))
          : undefined;
        const _lbd = String(h.last_buy_date || h.latest_buy_date || "").slice(0, 10);
        const _chObj = {
          shares,
          cost_price: Number.isFinite(costPx) && costPx > 0 ? costPx : 0,
          entry_date: String(h.entry_date || h.buy_date || ""),
        };
        if (_avVal !== undefined) _chObj.available_shares = _avVal;
        if (_lbd) _chObj.last_buy_date = _lbd;
        currentHoldings[parsed.code] = _chObj;
        targetMap.set(parsed.secid, parsed);
      }

      let estDefVal = 0;
      const defSigParts = [];
      for (const h of apHolds) {
        if (!h) continue;
        const dc = String(h.code || h.secid || "").replace(/^[01]\./, "").trim();
        if (dc === "511260" || dc === "518880") {
          const dsh = Math.round(Number(h.shares || 0));
          const dpx = Number(h.last_price != null ? h.last_price : (h.price != null ? h.price : (h.entry_price || 0)));
          if (dsh > 0) {
            if (Number.isFinite(dpx) && dpx > 0) estDefVal += dsh * dpx;
            defSigParts.push(`${dc}:${dsh}:${Number.isFinite(dpx) ? dpx.toFixed(4) : "0"}`);
          }
        }
      }
      const defHoldSig = defSigParts.sort().join(",");
      const rawEq = (apCash + estHoldVal + estDefVal) > 0 ? (apCash + estHoldVal + estDefVal) : apCap;
      const totalCapital = (Number.isFinite(capQ) && capQ >= 10000 && capQ <= 1e9) ? capQ : rawEq;

      const activeProfile = resolveU1Profile(backend, qs);
      const _iosAllocModeEarly = (() => {
        const raw = String(getQsParam(qs, "alloc_mode") || apSt.alloc_mode || (typeof localStorage !== "undefined" ? localStorage.getItem("hz_u1_alloc_mode") : "") || "cash_sweep").trim().toLowerCase();
        return raw === "barbell_75_25" ? "barbell_75_25" : "cash_sweep";
      })();
      // Cache check (exact capital/cash/cost_price/available_shares/alloc_mode/defensive_holdings)
      const holdSig = Array.from(heldCodes).sort().map((c) => {
        const ch = currentHoldings[c];
        return `${c}:${ch.shares}:${Number(ch.cost_price || 0).toFixed(4)}:${ch.entry_date || ""}:${ch.available_shares !== undefined ? ch.available_shares : ""}:${ch.last_buy_date || ""}`;
      }).join(",");
      const capExact = Math.round(totalCapital * 100) / 100;
      const cashExact = Math.round(apCash * 100) / 100;
      const _curIdbGen = (backend && typeof backend._getIdbWriteGen === "function") ? backend._getIdbWriteGen() : 0;
      const session=q5Session();
      const cacheKey = `${session}|${activeProfile}|${_iosAllocModeEarly}|${capExact}|${cashExact}|${holdSig}|${defHoldSig}|${_curIdbGen}`;
      if (!forceRef && _u1Cache.data && (_u1Cache.key === cacheKey || (window.__hzU1BgWarmupRunning && _u1Cache.key.slice(0,_u1Cache.key.lastIndexOf("|")) === cacheKey.slice(0,cacheKey.lastIndexOf("|")))) && (Date.now() - _u1Cache.ts) < CACHE_TTL_MS) {
        return Object.assign(
          {},
          _u1Cache.data,
          {
            wide_kline_refreshing: !!window.__hzU1BgWarmupRunning,
            wide_kline_progress: window.__hzU1BgWarmupProgress ? Object.assign({}, window.__hzU1BgWarmupProgress) : null,
          },
          pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}
        );
      }

      // v26.0 Stage 1: Fast RAM Local Lake Snapshot hit (0 IDB reads, 0 network calls on profile switch)
      const _todayStrSnap = beijingDateStr();
      const _v26SnapHit = Boolean(
        !forceRef
        && _v26U1UniverseSnap.barMap
        && _v26U1UniverseSnap.barMap.size >= 20
        && _v26U1UniverseSnap.date === session
        && _v26U1UniverseSnap.gen === _curIdbGen
        && (Date.now() - _v26U1UniverseSnap.ts) < 180000
      );

      let hs300Bars = [];
      let cybzBars = [];
      let barMap = new Map();
      let missing = [];
      let staleList = [];
      let refLatestDate = "";
      let staleTargetDate = "";

      if (_v26SnapHit) {
        for (const [k, v] of _v26U1UniverseSnap.targetMap.entries()) {
          if (!targetMap.has(k)) targetMap.set(k, v);
        }
        hs300Bars = _v26U1UniverseSnap.hs300Bars || [];
        cybzBars = _v26U1UniverseSnap.cybzBars || [];
        barMap = new Map(_v26U1UniverseSnap.barMap);
        refLatestDate = hs300Bars.length ? String(hs300Bars[hs300Bars.length - 1].date || "").slice(0, 10) : "";
        for (const hCode of heldCodes) {
          const hSid = (hCode.startsWith("6") || hCode.startsWith("5") || hCode.startsWith("9")) ? `1.${hCode}` : `0.${hCode}`;
          if (!barMap.has(hSid) && targetMap.has(hSid)) missing.push(targetMap.get(hSid));
        }
      } else {
        // Gather wide A-share pool from all local/cached sources (L1 Base Pack in IndexedDB FIRST!)
        const addPoolList = (list) => {
          if (!Array.isArray(list)) return;
          for (const item of list) {
            if (!item || typeof item !== "object") continue;
            const parsed = parseAShareCandidate(item.secid || item.code, item.name);
            if (!parsed || parsed.isSt) continue;
            const indStr = String(item.industry || item.sector || "").trim();
            if (indStr) parsed.industry = indStr;
            if (!targetMap.has(parsed.secid)) {
              targetMap.set(parsed.secid, parsed);
            } else if (indStr && !targetMap.get(parsed.secid).industry) {
              targetMap.get(parsed.secid).industry = indStr;
            }
          }
        };
        if (backend && typeof backend._getV25PoolCacheStocks === "function") {
          try {
            const l1Stocks = await backend._getV25PoolCacheStocks();
            if (Array.isArray(l1Stocks) && l1Stocks.length > 0) addPoolList(l1Stocks);
          } catch (_) {}
        }
        if (backend) {
          addPoolList(backend._lastPoolItems);
          if (backend.store && backend.store.radarCache) {
            addPoolList(backend.store.radarCache.candidates);
            addPoolList(backend.store.radarCache.items);
          }
          if (backend.store && Array.isArray(backend.store.watchlist)) {
            addPoolList(backend.store.watchlist);
          }
        }
        if (typeof window !== "undefined" && window.__hzIosPool) {
          addPoolList(window.__hzIosPool.items);
          addPoolList(window.__hzIosPool.top10);
        }
        // v23.9.0: Expand iOS wide pool via unbiased top-600 turnover A-share universe (cached 6h) whenever local pool < 500
        if (targetMap.size < 500 && backend && typeof backend._fetchDynamicCnPoolUniverse === "function") {
          try {
            if (_u1WidePoolCache.list.length >= 200 && (Date.now() - _u1WidePoolCache.ts) < 6 * 3600 * 1000) {
              addPoolList(_u1WidePoolCache.list);
            } else {
              const dynList = await backend._fetchDynamicCnPoolUniverse(signal).catch(() => []);
              if (Array.isArray(dynList) && dynList.length > 0) {
                _u1WidePoolCache.list = dynList;
                _u1WidePoolCache.ts = Date.now();
                addPoolList(dynList);
              }
            }
          } catch (_) {}
        }
        if (targetMap.size < 60 && typeof window !== "undefined") {
          const seedPool = (backend && Array.isArray(backend.BUILTIN_STOCKS) ? backend.BUILTIN_STOCKS : null)
            || (Array.isArray(window.BUILTIN_STOCKS) ? window.BUILTIN_STOCKS : null);
          if (seedPool) addPoolList(seedPool);
        }

        // Fetch benchmark indices (HS300 & CYBZ)
        if (backend && backend.data && typeof backend.data.getKline === "function") {
          try {
            const [r300, rCyb] = await Promise.all([
              backend.data.getKline("1.000300", null, forceRef, signal).catch(() => null),
              backend.data.getKline("0.399006", null, forceRef, signal).catch(() => null),
            ]);
            hs300Bars = unwrapBars(r300);
            cybzBars = unwrapBars(rCyb);
          } catch (_) {}
        }
        refLatestDate = hs300Bars.length ? String(hs300Bars[hs300Bars.length - 1].date || "").slice(0, 10) : "";
        const refPrevClosedDate = hs300Bars.length >= 2 ? String(hs300Bars[hs300Bars.length - 2].date || "").slice(0, 10) : "";
        const _bjNow = new Date(Date.now() + 8 * 3600 * 1000);
        const _bjDow = _bjNow.getUTCDay();
        const _bjHhmm = _bjNow.getUTCHours() * 100 + _bjNow.getUTCMinutes();
        const _isCnIntraday = (_bjDow >= 1 && _bjDow <= 5 && _bjHhmm >= 925 && _bjHhmm <= 1505);
        // v26.0 Round 1 Bug B Fix: During live intraday session, today's bar is unclosed; require closed bars only through prev_closed_date
        staleTargetDate = (!forceRef && _isCnIntraday && refLatestDate === _todayStrSnap && refPrevClosedDate) ? refPrevClosedDate : refLatestDate;

        // Collect cached klines from RAM + IndexedDB Base Pack in 1 bulk scan
        const _initTargets = Array.from(targetMap.values());
        const targetSecids = _initTargets.map((t) => t.secid);
        const cachedMap = (backend && typeof backend._collectCachedKlinesAsync === "function")
          ? (await backend._collectCachedKlinesAsync(targetSecids) || {})
          : ((backend && typeof backend._collectCachedKlines === "function")
            ? (backend._collectCachedKlines(targetSecids) || {})
            : {});
        const verifiedToday = (!forceRef && staleTargetDate && backend && typeof backend._v26GetVerifiedDates === "function")
          ? backend._v26GetVerifiedDates(staleTargetDate)
          : new Set();
        for (const t of _initTargets) {
          const cb = unwrapBars(cachedMap[t.secid]);
          if (cb.length >= 65) {
            barMap.set(t.secid, cb);
            const cbLast = String((cb[cb.length - 1] && cb[cb.length - 1].date) || "").slice(0, 10);
            if (forceRef || (staleTargetDate && cbLast && cbLast < staleTargetDate && !verifiedToday.has(t.code))) {
              staleList.push(t);
            }
          } else if (cb.length > 0) {
            const cbLast = String((cb[cb.length - 1] && cb[cb.length - 1].date) || "").slice(0, 10);
            if (forceRef || (!verifiedToday.has(t.code) && (!staleTargetDate || !cbLast || cbLast < staleTargetDate))) {
              missing.push(t);
            }
          } else {
            missing.push(t);
          }
        }
      }
      const allTargets = Array.from(targetMap.values());

      // Prioritize held stocks first, then missing klines, then stale klines (cap 120 live fetches per turn)
      const prioSort = (a, b) => (heldCodes.has(b.code) ? 1 : 0) - (heldCodes.has(a.code) ? 1 : 0);
      missing.sort(prioSort);
      staleList.sort(prioSort);
      const heldRefresh = [];
      const otherMissing = [];
      const otherStale = [];
      for (const t of missing) (heldCodes.has(t.code) ? heldRefresh : otherMissing).push(t);
      for (const t of staleList) (heldCodes.has(t.code) ? heldRefresh : otherStale).push(t);
      const allPending = heldRefresh.concat(otherMissing, otherStale);
      // v26.1: When full Base Pack (>=800 stocks) is already in IDB, never block Today/Screener on 180 live fetches
      const _syncCap = (!forceRef && barMap.size >= 800) ? Math.max(heldRefresh.length, Math.min(allPending.length, heldRefresh.length + 16)) : 180;
      const fetchList = allPending.slice(0, _syncCap);
      const bgWarmupList = allPending.slice(_syncCap, _syncCap + 420);
      if (backend && backend.data && typeof backend.data.getKline === "function") {
        for (let i = 0; i < fetchList.length; i += 8) {
          const batch = fetchList.slice(i, i + 8);
          const resBatch = await Promise.all(batch.map(async (t) => {
            try {
              const kr = await backend.data.getKline(t.secid, null, forceRef, signal);
              return { secid: t.secid, bars: unwrapBars(kr), freshNetwork: Boolean(kr && kr._freshNetwork) };
            } catch (_) {
              return { secid: t.secid, bars: [], freshNetwork: false };
            }
          }));
          const _haltedBatch = [];
          for (const r of resBatch) {
            if (r.bars.length) {
              barMap.set(r.secid, r.bars);
              if (r.freshNetwork && staleTargetDate && r.bars.length >= 65) {
                const _ld = String((r.bars[r.bars.length - 1] && r.bars[r.bars.length - 1].date) || "").slice(0, 10);
                if (_ld && _ld < staleTargetDate) {
                  const _c6 = String(r.secid || "").includes(".") ? String(r.secid).split(".")[1] : String(r.secid || "");
                  if (_c6) _haltedBatch.push(_c6);
                }
              }
            }
          }
          if (_haltedBatch.length && staleTargetDate && backend && typeof backend._v26MarkVerifiedDates === "function") {
            backend._v26MarkVerifiedDates(staleTargetDate, _haltedBatch);
          }
        }
        // Save profile-independent RAM Local Lake Snapshot for instant subsequent profile switches
        if (barMap.size >= 20) {
          _v26U1UniverseSnap.gen = (backend && typeof backend._getIdbWriteGen === "function") ? backend._getIdbWriteGen() : 0;
          _v26U1UniverseSnap.date = session;
          _v26U1UniverseSnap.ts = Date.now();
          _v26U1UniverseSnap.targetMap = new Map(targetMap);
          _v26U1UniverseSnap.barMap = new Map(barMap);
          _v26U1UniverseSnap.hs300Bars = hs300Bars;
          _v26U1UniverseSnap.cybzBars = cybzBars;
        }
        // v25.3.1: Non-blocking background warm-up with milestone cache invalidation & bounded auto-continuation
        const _bgHasMorePending = allPending.length > (_syncCap + bgWarmupList.length);
        if (bgWarmupList.length > 0 && !window.__hzU1BgWarmupRunning) {
          window.__hzU1BgWarmupRunning = true;
          window.__hzU1BgWarmupProgress = { done: 0, total: bgWarmupList.length, updated: 0, remaining: Math.max(0, allPending.length - _syncCap) };
          setTimeout(async () => {
            let _lastInvDone = 0;
            let _lastInvAt = Date.now();
            let _totalBgUpdated = 0;
            try {
              for (let i = 0; i < bgWarmupList.length; i += 6) {
                const chunk = bgWarmupList.slice(i, i + 6);
                const chunkRes = await Promise.all(chunk.map((t) => backend.data.getKline(t.secid, null, false).catch(() => null)));
                let gotOk = 0;
                const _bgHalted = [];
                for (let ci = 0; ci < chunkRes.length; ci++) {
                  const cBars = unwrapBars(chunkRes[ci]);
                  if (cBars.length > 0) {
                    gotOk += 1;
                    if (Boolean(chunkRes[ci] && chunkRes[ci]._freshNetwork) && staleTargetDate && cBars.length >= 65) {
                      const _cld = String((cBars[cBars.length - 1] && cBars[cBars.length - 1].date) || "").slice(0, 10);
                      if (_cld && _cld < staleTargetDate && chunk[ci] && chunk[ci].code) _bgHalted.push(chunk[ci].code);
                    }
                  }
                }
                if (_bgHalted.length && staleTargetDate && backend && typeof backend._v26MarkVerifiedDates === "function") {
                  backend._v26MarkVerifiedDates(staleTargetDate, _bgHalted);
                }
                _totalBgUpdated += gotOk;
                if (window.__hzU1BgWarmupProgress) {
                  window.__hzU1BgWarmupProgress.done = Math.min(bgWarmupList.length, window.__hzU1BgWarmupProgress.done + chunk.length);
                  window.__hzU1BgWarmupProgress.updated += gotOk;
                }
                const doneNow = window.__hzU1BgWarmupProgress ? window.__hzU1BgWarmupProgress.done : (i + chunk.length);
                const nowMs = Date.now();
                if ((doneNow - _lastInvDone) >= 120 || (nowMs - _lastInvAt) >= 12000) {
                  _lastInvDone = doneNow;
                  _lastInvAt = nowMs;
                  invalidateCache();
                }
                await new Promise((res) => setTimeout(res, 150));
              }
            } catch (_) {}
            finally {
              window.__hzU1BgWarmupRunning = false;
              invalidateCache();
              const _chain = Number(window.__hzU1BgWarmupChain || 0);
              if (_bgHasMorePending && _totalBgUpdated > 0 && _chain < 6) {
                window.__hzU1BgWarmupChain = _chain + 1;
              } else {
                window.__hzU1BgWarmupChain = 0;
              }
              try {
                if (window.HaoziIosV15UI && typeof window.HaoziIosV15UI.invalidatePoolCacheAndRefresh === "function") {
                  window.HaoziIosV15UI.invalidatePoolCacheAndRefresh(true);
                }
              } catch (_) {}
            }
          }, 300);
        }
      }

      // Build clean universeItems (filtering <65 bars and suspended non-held stocks)
      const universeItems = [];
      for (const t of allTargets) {
        const bars = barMap.get(t.secid) || [];
        if (bars.length < 65) continue;
        const lastBar = bars[bars.length - 1];
        const isHeld = heldCodes.has(t.code);
        const isSuspended = !lastBar || Number(lastBar.volume || 0) <= 0 || (refLatestDate && _dateGapDays(lastBar.date, refLatestDate) > 25);
        if (!isHeld && isSuspended) continue;
        universeItems.push({
          code: t.code,
          secid: t.secid,
          name: t.name,
          asset_type: "stock",
          industry: String(t.industry || "").trim(),
          bars,
        });
      }

      // Re-fetch only broken benchmarks once per 90 seconds, never splice over gaps.
      if (Q.u1CalendarAudit && backend?.data?.getKline && !forceRef && Date.now()-(backend._q5RetryAt||0)>90000) {
        const chk=Q.u1CalendarAudit(universeItems,hs300Bars,cybzBars);
        if(chk.blocked){
          backend._q5RetryAt=Date.now();
          const repair=async(sid,old,key)=>{
            if(!chk[key].length && old.length>=60)return old;
            const r=await backend.data.getKline(sid,null,true,signal).catch(()=>null);
            const xs=r?unwrapBars(r):[];
            return xs?.length>=60 && String(xs.at(-1)?.date)>=String(old.at(-1)?.date||"") ? xs:old;
          };
          [hs300Bars,cybzBars]=await Promise.all([repair("1.000300",hs300Bars,"hs_missing"),repair("0.399006",cybzBars,"cy_missing")]);
          if(!Q.u1CalendarAudit(universeItems,hs300Bars,cybzBars).blocked){
            _v26U1UniverseSnap.hs300Bars=hs300Bars;
            _v26U1UniverseSnap.cybzBars=cybzBars;
          }
        }
      }
      const _ovRes = await _v26ApplyIosIntradayOverlay(universeItems, hs300Bars, cybzBars, forceRef);
      const effUniverseItems = (_ovRes && Array.isArray(_ovRes.items)) ? _ovRes.items : universeItems;
      const _ovMeta = (_ovRes && _ovRes.meta) ? _ovRes.meta : { mode: "local_daily", as_of_date: "", as_of_time: "", aligned_count: 0, vol_proj_factor: 1.0 };
      if (_ovMeta.hs300Bars) hs300Bars = _ovMeta.hs300Bars;
      if (_ovMeta.cybzBars) cybzBars = _ovMeta.cybzBars;
      const equityHistory = getEquityHistory60(apSt.daily_nav_series);
      const apMaxSlots = 4;
      try {
        if (typeof window !== "undefined") {
          window.__hzLastU1Universe = { ts: Date.now(), items: effUniverseItems, hs300_bars: hs300Bars, cybz_bars: cybzBars };
        }
      } catch (_) {}
      const _iosAllocMode = _iosAllocModeEarly;
      const _iosDefQuotes = { "511260": 0, "518880": 0 };
      try {
        if (backend && backend.data && typeof backend.data.getQuotes === "function") {
          const _dqm = await backend.data.getQuotes(["1.511260", "1.518880"], null, signal, false).catch(() => ({}));
          for (const [sid, cd] of [["1.511260", "511260"], ["1.518880", "518880"]]) {
            const q = (_dqm && (_dqm[sid] || _dqm[cd])) || null;
            const p = Number((q && (q.price || q.close || q.prev_close)) || 0);
            if (Number.isFinite(p) && p > 0) _iosDefQuotes[cd] = Math.round(p * 10000) / 10000;
          }
        }
      } catch (_) {}
      let _iosBondMv = 0;
      for (const h of (Array.isArray(apSt.holdings) ? apSt.holdings : [])) {
        const hc = String((h && (h.code || h.secid)) || "").replace(/^[01]\./, "").trim();
        const sh = Math.round(Number((h && h.shares) || 0));
        const px = Number(_iosDefQuotes[hc] || (h && (h.last_price || h.price || h.entry_price)) || 0);
        if (hc === "511260" && sh > 0 && px > 0) _iosBondMv += sh * px;
      }
      const _iosEqScale = _iosAllocMode === "barbell_75_25" ? 0.75 : 1.0;
      const _iosT0Liq = _iosAllocMode === "barbell_75_25" ? Math.max(0, _iosBondMv - totalCapital * 0.125) : _iosBondMv;
      // v31.3.0 #05: Cap equity-sleeve available_cash in 75/25 mode so equity buys + holdings never exceed 75% budget
      let _iosAvailCash = (apCash != null ? Math.round((Number(apCash) + _iosT0Liq) * 100) / 100 : apCash);
      if (_iosAllocMode === "barbell_75_25" && _iosAvailCash != null) {
        const _iosPxMap = new Map();
        for (const _ui of (effUniverseItems || [])) {
          const _uc = String((_ui && _ui.code) || "").trim().padStart(6, "0");
          const _ub = (_ui && Array.isArray(_ui.bars)) ? _ui.bars : [];
          if (_uc && _ub.length) {
            const _lc = Number((_ub[_ub.length - 1] && _ub[_ub.length - 1].close) || 0);
            if (_lc > 0) _iosPxMap.set(_uc, _lc);
          }
        }
        let _iosCurEqMv = 0;
        const _iosChEntries = Array.isArray(currentHoldings)
          ? currentHoldings.map((v, i) => [String((v && v.code) || i), v])
          : Object.entries(currentHoldings || {});
        for (const [_ck, _ch] of _iosChEntries) {
          if (!_ch || typeof _ch !== "object") continue;
          const _cc = String(_ch.code || _ck || "").replace(/^[01]\./, "").trim().padStart(6, "0");
          if (_cc === "511260" || _cc === "518880") continue;
          const _csh = Number(_ch.shares || 0);
          const _cpx = _iosPxMap.get(_cc) || Number(_ch.price || _ch.last_price || _ch.avg_cost || _ch.entry_price || 0);
          if (_csh > 0 && _cpx > 0) _iosCurEqMv += _csh * _cpx;
        }
        const _iosMaxEqCash = Math.max(0, Math.round((totalCapital * 0.75 - _iosCurEqMv) * 100) / 100);
        _iosAvailCash = Math.round(Math.min(Number(_iosAvailCash), _iosMaxEqCash) * 100) / 100;
      }
      const u1Res = await runU1PortfolioOffMainThread(Q, effUniverseItems, {
        live_calendar:true,
        profile: activeProfile,
        total_capital: totalCapital * _iosEqScale,
        available_cash: _iosAvailCash,
        current_holdings: currentHoldings,
        portfolio_equity_history: equityHistory,
        hs300_bars: hs300Bars,
        cybz_bars: cybzBars,
      });

      const _buildIosAllocPlan = (u1R, modeIn, effCapIn, rawCashIn, apHoldsIn, defQIn, todayS) => {
        const mode = modeIn === "barbell_75_25" ? "barbell_75_25" : "cash_sweep";
        const eqScale = mode === "barbell_75_25" ? 0.75 : 1.0;
        const permBondPct = mode === "barbell_75_25" ? 12.5 : 0.0;
        const permGoldPct = mode === "barbell_75_25" ? 12.5 : 0.0;
        const CASH_BUF = 3.0, DEADBAND = 5.0;
        const to = (u1R && u1R.today_orders) || {};
        let heldBondSh = 0, heldGoldSh = 0;
        let bondPx = Number((defQIn && defQIn["511260"]) || 0);
        let goldPx = Number((defQIn && defQIn["518880"]) || 0);
        for (const h of (Array.isArray(apHoldsIn) ? apHoldsIn : [])) {
          const cd = String((h && (h.code || h.secid)) || "").replace(/^[01]\./, "").trim();
          const sh = Math.round(Number((h && h.shares) || 0));
          if (!(sh > 0)) continue;
          const p = Number((defQIn && defQIn[cd]) || (h && (h.last_price || h.price || h.entry_price)) || 0);
          if (cd === "511260") { heldBondSh += sh; if (p > 0) bondPx = p; }
          else if (cd === "518880") { heldGoldSh += sh; if (p > 0) goldPx = p; }
        }
        const bondMv = Math.round(heldBondSh * bondPx * 100) / 100;
        const goldMv = Math.round(heldGoldSh * goldPx * 100) / 100;
        const holds = Array.isArray(to.holds) ? to.holds : [];
        const sells = Array.isArray(to.sells) ? to.sells : [];
        const buys = Array.isArray(to.buys) ? to.buys : [];
        let curAshareMv = 0;
        for (const h of holds.concat(sells)) {
          const sh = Math.round(Number(h.shares || 0));
          const px = Number(h.price || h.last_price || 0);
          if (sh > 0 && px > 0) curAshareMv += sh * px;
        }
        const sellProceeds = sells.reduce((s, x) => s + Math.round(Number(x.shares || 0)) * Number(x.price || 0), 0);
        const buyCost = buys.reduce((s, x) => s + Math.round(Number(x.shares || 0)) * Number(x.price || 0), 0);
        const postAshareMv = holds.reduce((s, x) => s + Math.round(Number(x.shares || 0)) * Number(x.price || x.last_price || 0), 0) + buyCost;
        let cashVal = (rawCashIn != null && Number.isFinite(Number(rawCashIn))) ? Math.max(0, Number(rawCashIn)) : Math.max(0, Number(effCapIn) - curAshareMv - bondMv - goldMv);
        let totalEq = Math.max(1, Math.round((cashVal + curAshareMv + bondMv + goldMv) * 100) / 100);
        if (totalEq < Number(effCapIn) * 0.5 && curAshareMv === 0 && bondMv === 0 && goldMv === 0) {
          totalEq = Math.max(1, Number(effCapIn));
          cashVal = totalEq;
        }
        const offensiveBudget = totalEq * eqScale;
        const permBondTarget = totalEq * (permBondPct / 100);
        const permGoldTarget = totalEq * (permGoldPct / 100);
        const t0BondLiquidMv = mode === "barbell_75_25" ? Math.max(0, bondMv - permBondTarget) : bondMv;
        const barbellTrims = [];
        let trimProceeds = 0, t1DeferredTrimMv = 0;
        if (mode === "barbell_75_25" && postAshareMv > offensiveBudget + totalEq * 0.02 && holds.length) {
          let excessMv = postAshareMv - offensiveBudget;
          const sortedHolds = holds.slice().sort((a, b) => (Number(b.shares || 0) * Number(b.price || 0)) - (Number(a.shares || 0) * Number(a.price || 0)));
          for (const h of sortedHolds) {
            if (excessMv <= totalEq * 0.005) break;
            const hc = String(h.code || "").trim().padStart(6, "0");
            const sh = Math.round(Number(h.shares || 0));
            const px = Number(h.price || h.last_price || 0);
            if (!(sh > 0 && px > 0)) continue;
            const ed = String(h.entry_date || "").slice(0, 10);
            const sellCapSh = (h.sellable_shares !== undefined && h.sellable_shares !== null) ? Math.max(0, Math.min(sh, Math.round(Number(h.sellable_shares)))) : sh;
            // v31.3.0 #10: Honor t1_locked / sellable_shares / entry_date so Barbell TRIM never sells locked shares
            if (Boolean(h.t1_locked) || sellCapSh <= 0 || (todayS && ed && ed >= todayS)) { t1DeferredTrimMv += Math.min(excessMv, sh * px); continue; }
            const isStar = /^(688|689)/.test(hc);
            const lot = isStar ? 1 : 100;
            const rawTrimSh = Math.floor(excessMv / px);
            let trimSh = isStar ? rawTrimSh : Math.floor(rawTrimSh / 100) * 100;
            if (trimSh <= 0) trimSh = (sellCapSh >= lot && lot * px <= excessMv * 1.5) ? lot : 0;
            trimSh = Math.min(sellCapSh, trimSh);
            if (trimSh <= 0) continue;
            const amt = Math.round(trimSh * px * 100) / 100;
            barbellTrims.push({ action: "TRIM", code: hc, secid: h.secid || ((/^[659]/.test(hc) ? "1." : "0.") + hc), name: String(h.name || hc), shares: trimSh, price: Math.round(px * 10000) / 10000, est_amount: amt, reason: "方案2（75/25稳健杠铃）进攻上限75%，按比例减仓腾挪资金至防御压舱" });
            trimProceeds += amt;
            excessMv = Math.max(0, excessMv - amt);
          }
        }
        const actualPostEqMv = Math.max(0, postAshareMv - trimProceeds);
        const cashAfterEq = cashVal + sellProceeds + trimProceeds - buyCost;
        const bondSellForEq = Math.max(0, -cashAfterEq);
        const offensiveIdleMv = Math.max(0, offensiveBudget - actualPostEqMv);
        const rawSweepMv = Math.max(0, offensiveIdleMv - totalEq * (CASH_BUF / 100));
        const sweepActive = rawSweepMv >= totalEq * (DEADBAND / 100);
        const sweepBondMv = sweepActive ? rawSweepMv : 0;
        const estFeeBuf = Math.round((buyCost * 0.002 + totalEq * 0.001) * 100) / 100;
        const maxDefBudget = Math.max(0, totalEq - actualPostEqMv - estFeeBuf);
        const rawTargetBondMv = permBondTarget + sweepBondMv;
        const rawTargetGoldMv = permGoldTarget;
        let targetBondMv = rawTargetBondMv;
        let targetGoldMv = rawTargetGoldMv;
        if (rawTargetBondMv + rawTargetGoldMv > maxDefBudget && (rawTargetBondMv + rawTargetGoldMv) > 0) {
          const scaleD = maxDefBudget / (rawTargetBondMv + rawTargetGoldMv);
          targetBondMv = Math.round(rawTargetBondMv * scaleD * 100) / 100;
          targetGoldMv = Math.round(rawTargetGoldMv * scaleD * 100) / 100;
        }
        const etfs = [];
        const bondDelta = targetBondMv - bondMv;
        let bondAction = bondSellForEq > 100 ? "SELL" : (bondDelta > totalEq * 0.02 ? "BUY" : (bondDelta < -totalEq * 0.02 ? "SELL" : "HOLD"));
        let bondExecSh = 0;
        if (bondAction === "HOLD") {
          bondExecSh = 0;
        } else if (bondSellForEq > 100 && bondPx > 0) {
          bondExecSh = Math.min(heldBondSh, Math.ceil(bondSellForEq / (bondPx * 100)) * 100);
        } else if (bondPx > 0) {
          bondExecSh = Math.floor(Math.abs(bondDelta) / (bondPx * 100)) * 100;
          if (bondAction === "SELL") bondExecSh = Math.min(heldBondSh, bondExecSh);
        }
        // v31.8.0 P0-7: HOLD or sub-lot (<100 shares) adjustment strictly carries 0 executable shares
        if (bondAction === "HOLD" || ((bondAction === "BUY" || bondAction === "SELL") && bondExecSh < 100)) {
          bondAction = "HOLD";
          bondExecSh = 0;
        }
        const bondTargetSh = bondPx > 0 && targetBondMv > 0 ? Math.floor(targetBondMv / (bondPx * 100)) * 100 : 0;
        const bondPctVal = Math.round((targetBondMv / totalEq) * 1000) / 10;
        const bondNote = bondSellForEq > 100
          ? `T+0 先卖出十年国债ETF约 ¥${Math.round(bondSellForEq).toLocaleString("zh-CN")} 回笼现金，再买入A股`
          : (sweepActive ? `进攻闲置自动泊车（扣3%缓冲），T+0 随时切回股票` : (mode === "barbell_75_25" ? "永固压舱底仓，与A股进攻仓负相关（r=-0.14）" : "当前进攻仓接近满载（闲置<5%死区），无需泊车"));
        etfs.push({
          secid: "1.511260", code: "511260", name: "十年国债ETF",
          role: mode === "barbell_75_25" ? (sweepActive ? "永续底仓+闲置泊车" : "12.5%永续压舱") : "闲置现金T+0泊车",
          tag: mode === "barbell_75_25" ? (sweepActive ? "永固12.5% + 泊车" : "永固压舱 12.5%") : (sweepActive ? "闲置泊车 · T+0" : "满仓免泊"),
          pct: bondPctVal, amount: Math.round(targetBondMv), est_yuan: Math.round(targetBondMv),
          held_shares: heldBondSh, held_mv: bondMv, price: Math.round(bondPx * 10000) / 10000,
          shares: bondTargetSh, delta_shares: bondExecSh, action: bondAction, action_shares: bondExecSh,
          action_priority: bondSellForEq > 100 ? 1 : 2, exec_priority: bondAction === "SELL" ? 1 : 2,
          active: bondPctVal >= 1.0 || bondAction === "SELL", tone: "bond", note: bondNote, t0_liquid: true,
        });
        if (mode === "barbell_75_25" || heldGoldSh > 0) {
          const _gIsExit = (mode !== "barbell_75_25" && heldGoldSh > 0);
          const goldDelta = targetGoldMv - goldMv;
          let goldAction = _gIsExit ? "SELL" : (goldDelta > totalEq * 0.02 ? "BUY" : (goldDelta < -totalEq * 0.02 ? "SELL" : "HOLD"));
          let goldExecSh = goldAction === "HOLD" ? 0 : (_gIsExit ? heldGoldSh : (goldPx > 0 ? Math.floor(Math.abs(goldDelta) / (goldPx * 100)) * 100 : 0));
          if (goldAction === "SELL" && !_gIsExit) goldExecSh = Math.min(heldGoldSh, goldExecSh);
          if (goldAction === "HOLD" || (!_gIsExit && (goldAction === "BUY" || goldAction === "SELL") && goldExecSh < 100)) {
            goldAction = "HOLD";
            goldExecSh = 0;
          }
          const goldTargetSh = goldPx > 0 && targetGoldMv > 0 ? Math.floor(targetGoldMv / (goldPx * 100)) * 100 : 0;
          const goldPctVal = Math.round((targetGoldMv / totalEq) * 1000) / 10;
          etfs.push({
            secid: "1.518880", code: "518880", name: "黄金ETF",
            role: mode === "barbell_75_25" ? "12.5%抗通胀压舱" : "模式1清仓回归",
            tag: _gIsExit ? "模式1清仓回归 · T+0" : "永固压舱 12.5% · T+0",
            pct: goldPctVal, amount: Math.round(targetGoldMv), est_yuan: Math.round(targetGoldMv),
            held_shares: heldGoldSh, held_mv: goldMv, price: Math.round(goldPx * 10000) / 10000,
            shares: goldTargetSh, delta_shares: goldExecSh, action: goldAction, action_shares: goldExecSh,
            action_priority: goldAction === "SELL" ? 1 : 2, exec_priority: goldAction === "SELL" ? 1 : 2,
            active: true, tone: "gold",
            note: _gIsExit ? "已切回方案1，场内 T+0 卖出黄金ETF回笼现金" : "低相关抗通胀压舱石（占总资产12.5%），不随大盘宽度清仓",
            t0_liquid: true,
          });
        }
        const curEqPct = Math.min(100, Math.round((curAshareMv / totalEq) * 1000) / 10);
        const effPostEqPct = Math.min(100, Math.round((actualPostEqMv / totalEq) * 1000) / 10);
        const defTotalPct = Math.round(((targetBondMv + targetGoldMv) / totalEq) * 1000) / 10;
        const cashKeepPct = Math.max(0, Math.round((100 - effPostEqPct - defTotalPct) * 10) / 10);
        return { mode, eq_scale: eqScale, total_eq: totalEq, cur_eq_pct: curEqPct, eff_post_eq_pct: effPostEqPct, def_total_pct: defTotalPct, cash_keep_pct: cashKeepPct, t0_bond_liquid_mv: Math.round(t0BondLiquidMv * 100) / 100, bond_sell_for_eq: Math.round(bondSellForEq * 100) / 100, barbell_trims: barbellTrims, t1_deferred_trim_mv: Math.round(t1DeferredTrimMv * 100) / 100, sweep_active: sweepActive, etfs, defensive_quotes: { "511260": Math.round(bondPx * 10000) / 10000, "518880": Math.round(goldPx * 10000) / 10000 } };
      };
      const _iosTodayS = String((u1Res && u1Res.snapshot_date) || new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)).slice(0, 10);
      const _iosAllocPlan = _buildIosAllocPlan(u1Res, _iosAllocMode, totalCapital, apCash, apHolds, _iosDefQuotes, _iosTodayS);
      if (u1Res && u1Res.macro_dashboard && _iosAllocMode === "barbell_75_25") {
        u1Res.macro_dashboard.offensive_budget_utilization_pct = u1Res.macro_dashboard.current_exposure_pct;
        u1Res.macro_dashboard.current_exposure_pct = _iosAllocPlan.cur_eq_pct;
        u1Res.macro_dashboard.post_trade_exposure_pct = _iosAllocPlan.eff_post_eq_pct;
        if (u1Res.macro_dashboard.target_exposure_pct != null) {
          u1Res.macro_dashboard.target_exposure_pct = Math.round(Number(u1Res.macro_dashboard.target_exposure_pct) * 0.75 * 10) / 10;
        }
        u1Res.macro_dashboard.exposure_denominator = "total_equity";
      }
      const out = Object.assign(
        {
          ok: true,
          engine: "u1_dual_v25",
          u1_profile: activeProfile,
          alloc_mode: _iosAllocMode,
          defensive_quotes: _iosDefQuotes,
          alloc_plan: _iosAllocPlan,
          signal_gate: evalSignalLockGate(),
          equity_history_days: equityHistory.length,
          wide_kline_refreshing: !!window.__hzU1BgWarmupRunning,
          wide_kline_progress: window.__hzU1BgWarmupProgress ? Object.assign({}, window.__hzU1BgWarmupProgress) : null,
        },
        u1Res
      );
      const _ovAsOf = _ovMeta.as_of_date || out.snapshot_date || "";
      out.data_baseline = {
        mode: _ovMeta.mode || "local_daily",
        as_of_date: _ovAsOf,
        as_of_time: _ovMeta.as_of_time || "",
        aligned_count: Number(_ovMeta.aligned_count || effUniverseItems.length || 0),
        vol_proj_factor: Number(_ovMeta.vol_proj_factor || 1.0),
        label: _ovMeta.mode === "intraday_live"
          ? `今日盘中（${_ovMeta.as_of_time || "--"} 快照 · 对齐 ${_ovMeta.aligned_count} 只）`
          : (_ovMeta.mode === "post_close_quote"
            ? `今日收盘快照（${_ovAsOf} · 对齐 ${_ovMeta.aligned_count} 只）`
            : ("本机日线 · " + (_ovAsOf || "日期待核"))),
      };
      _u1Cache.key = cacheKey;
      _u1Cache.ts = Date.now();
      _u1Cache.data = out;
      try { if (typeof window !== "undefined") window.__hzLastU1Portfolio = out; } catch (_) {}

      return Object.assign(
        {},
        out,
        pcFallbackReason ? { offline_fallback: true, source_mode: "local_fallback", error_hint: pcFallbackReason } : {}
      );
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
      return { ok: false, engine: "u1_barbell_v23", error: String((err && err.message) || err || "均衡配置引擎计算失败") };
    }
  }

  async function enrichToday(backend, res, qs, signal) {
    if (!res || typeof res !== "object") return res;
    const eng = normalizeEngine(getQsParam(qs, "engine") || getQsParam(qs, "mode"));
    if (eng === "etf_e2a") return res;
    if (res.account && Number(res.account.total_equity) > 0) {
      const td = (res.session_meta && res.session_meta.trading_date) || beijingDateStr();
      recordEquitySnapshot(td, Number(res.account.total_equity));
    }
    const u1 = await handleU1Route(backend, qs, "GET", null, signal, "");
    if (u1 && u1.ok) {
      res.u1_portfolio = u1;
      res.u1_profile = u1.profile || u1.u1_profile || resolveU1Profile(backend, qs);
      res.active_engine = "u1_barbell_v23";
      try {
        const to = (u1.today_orders && typeof u1.today_orders === "object") ? u1.today_orders : {};
        const uSells = Array.isArray(to.sells) ? to.sells : [];
        const uBuys = Array.isArray(to.buys) ? to.buys : [];
        const uHolds = Array.isArray(to.holds) ? to.holds : [];
        const apHolds = (backend && backend._apState && Array.isArray(backend._apState.holdings)) ? backend._apState.holdings : [];
        const totEq = Number((res.account && res.account.total_equity) || (res.account && res.account.total_capital) || 200000);
        const heldCodesSet = new Set();
        const heldIndMv = {};
        for (const h of apHolds) {
          if (!h || !(Number(h.shares) > 0)) continue;
          const hc = String(h.code || h.secid || "").replace(/^[01]\./, "").trim();
          if (hc) heldCodesSet.add(hc);
          const hi = String(h.industry || h.sector || "").trim();
          const hpx = Number(h.price || h.live_price || h.entry_price || 0);
          if (hi && !hi.includes("其他") && hpx > 0) heldIndMv[hi] = (heldIndMv[hi] || 0) + Number(h.shares) * hpx;
        }
        const _toSid = (c) => {
          const s = String(c || "").trim();
          if (!s) return "";
          if (s.includes(".")) return s;
          return (s.startsWith("6") || s.startsWith("5") || s.startsWith("9")) ? `1.${s}` : `0.${s}`;
        };
        for (const b of uBuys) {
          if (!b || typeof b !== "object") continue;
          const bpx = Number(b.price || 0);
          const bc = String(b.code || b.secid || "").replace(/^[01]\./, "").trim();
          if (!b.secid && bc) b.secid = _toSid(bc);
          if (bpx > 0) {
            if (!b.stop_price) b.stop_price = Number(b.stop_ref) > 0 ? Number(b.stop_ref) : Math.round(bpx * 0.93 * 1000) / 1000;
            if (!b.max_chase_price) b.max_chase_price = Math.round(bpx * 1.03 * 1000) / 1000;
          }
          const msgs = [];
          if (bc && heldCodesSet.has(bc)) msgs.push("已持有该标的，注意避免重复加仓");
          const bi = String(b.industry || "").trim();
          if (bi && !bi.includes("其他") && totEq > 0) {
            const afterIndPct = (((heldIndMv[bi] || 0) + Number(b.est_amount || 0)) / totEq) * 100;
            if (afterIndPct >= 35) msgs.push(`同行业(${bi})买入后占比约 ${afterIndPct.toFixed(0)}% ≥ 35%，注意分散风险`);
          }
          b.conflict_warning = msgs.length ? { level: "warn", message: msgs.join("；") } : null;
        }
        if (!res.actions || typeof res.actions !== "object") res.actions = {};
        res.actions.sell = uSells.map((s) => Object.assign({ action: "SELL", secid: _toSid(s.secid || s.code) }, s));
        res.actions.buy = uBuys.map((b) => Object.assign({ action: "BUY", secid: _toSid(b.secid || b.code) }, b));
        res.actions.hold = uHolds.map((h) => Object.assign({ action: "HOLD", secid: _toSid(h.secid || h.code) }, h));
        if (Array.isArray(u1.warnings) && u1.warnings.length) res.actions.skipped_notes = u1.warnings.slice();
        const profLbl = "精选4只";
        const hl = String(to.summary_headline || "今日无调仓指令");
        res.actions.copy_text = [
          `【浩子搞钱助手 ${(window.HAOZI_VERSION && window.HAOZI_VERSION.short) || 'v31.0'} · 精选4只】${hl}`,
          ...uSells.map((s) => `卖出 ${s.name || s.code}(${String(s.code || "").replace(/^[01]\./, "")}) ${Math.round(Number(s.shares || 0))}股 @${Number(s.price || 0) || "--"}`),
          ...uBuys.map((b) => `买入 ${b.name || b.code}(${String(b.code || "").replace(/^[01]\./, "")}) ${Math.round(Number(b.shares || 0))}股 @${Number(b.price || 0) || "--"} 目标${Number(b.target_weight_pct || 0).toFixed(1)}% 止损${Number(b.stop_ref || b.stop_price || 0) || "待同步"}`),
        ].join("\n");
      } catch (_) {}
    } else {
      res.u1_error = true;
      res.degraded_warning = (u1 && u1.error) ? String(u1.error) : "智能趋势组合正在计算，请稍后刷新重试";
    }
    return res;
  }

  async function enrichHoldings(backend, res, qs, signal) {
    if (!res || typeof res !== "object") return res;
    if (res.account && Number(res.account.total_equity) > 0) {
      const td = (res.session_meta && res.session_meta.trading_date) || beijingDateStr();
      recordEquitySnapshot(td, Number(res.account.total_equity));
    }
    // Wave 1: Pure-holdings fast path — never block /api/portfolio/unified on full-market U1 scan.
    // Reuse warm U1 cache (<=10 min) if present; otherwise build instant holdings-only diagnosis in 0ms.
    const posList = Array.isArray(res.positions) ? res.positions : [];
    const _isDefPos = (p) => { const c6 = String((p && (p.code || p.secid)) || "").replace(/^[01]\./, ""); return c6 === "511260" || c6 === "518880"; };
    const stockPosList = posList.filter((p) => p && !_isDefPos(p));
    const totEq = Number((res.account && res.account.total_equity) || 0);
    const stockMktVal = stockPosList.reduce((s, p) => s + Number(p.market_value != null ? p.market_value : (Number(p.shares || 0) * Number(p.price || p.live_price || 0))), 0);
    const curExp = totEq > 0 ? Math.round(Math.max(0, Math.min(100, (stockMktVal / totEq) * 100)) * 10) / 10 : 0;
    const _ehProf = resolveU1Profile(backend, qs);
    res.u1_profile = _ehProf;
    if (_u1Cache.data && _u1Cache.data.ok && _u1Cache.key.startsWith(q5Session()+"|") && ! _u1Cache.data.calendar_audit?.blocked && (Date.now() - _u1Cache.ts) < 600000 && (_u1Cache.data.profile === _ehProf || _u1Cache.data.u1_profile === _ehProf)) {
      const cachedU1 = _u1Cache.data;
      const md = Object.assign({}, cachedU1.macro_dashboard || {}, {
        current_exposure_pct: curExp,
        active_slots: stockPosList.length,
      });
      res.u1_portfolio = Object.assign({}, cachedU1, { macro_dashboard: md });
      res.u1_diagnosis = Array.isArray(cachedU1.holdings_diagnosis) ? cachedU1.holdings_diagnosis : [];
      return res;
    }
    res.u1_diagnosis = posList.map((p) => {
      const lmp = String((p && p.lamp) || "SAFE").toUpperCase();
      const pnlPct = Number((p && p.pnl_pct) || 0);
      const st = lmp === "TRIGGERED" ? "SIGNAL_EXIT" : (lmp === "WARN" ? "MACRO_TRIM" : (pnlPct >= 20 ? "SAFE_PROFIT" : "HOLD_TREND"));
      const act = lmp === "TRIGGERED" ? "SELL" : (lmp === "WARN" ? "TRIM" : "HOLD");
      const _rawBuf = p && p.stop_buffer_pct !== null && p.stop_buffer_pct !== undefined && p.stop_buffer_pct !== "" ? Number(p.stop_buffer_pct) : null;
      return {
        secid: (p && p.secid) || "",
        code: (p && p.code) || "",
        name: (p && p.name) || "",
        action: act,
        status: st,
        stop_ref: Number((p && p.stop_price) || 0),
        dist_stop_pct: Number.isFinite(_rawBuf) ? _rawBuf : null,
        weight_pct: totEq > 0 ? Math.round((Number((p && p.market_value) || 0) / totEq) * 1000) / 10 : 0,
      };
    });
    return res;
  }

  window.HaoziU1Engine = Object.freeze({
    normalizeEngine,
    normalizeU1Profile,
    recordEquitySnapshot,
    getEquityHistory60,
    handleU1Route,
    handleU1LiveSim,
    handleU1HistReplay,
    _collectU1UniverseForSim: async (backend, signal) => { if (typeof window !== 'undefined' && window.__hzLastU1Universe && Array.isArray(window.__hzLastU1Universe.items) && window.__hzLastU1Universe.items.length >= 10 && (Date.now() - window.__hzLastU1Universe.ts) < 600000) return window.__hzLastU1Universe; await handleU1Route(backend, '', 'GET', null, signal); return (typeof window !== 'undefined' && window.__hzLastU1Universe) ? window.__hzLastU1Universe : { items: [], hs300_bars: [], cybz_bars: [] }; },
    enrichToday,
    enrichHoldings,
    invalidateCache,
    getWarmupProgress,
  });
})();

/* v25.3.1 Global Tactile Haptic Delegate (Zero Bloat · Tiered Taptic Engine Feedback) */
(function initHaoziTactileDelegate() {
  if (typeof window === "undefined" || typeof document === "undefined" || window.__hzTactileDelegateReady) return;
  window.__hzTactileDelegateReady = true;
  let lastTs = 0;
  const fire = (style) => {
    const now = Date.now();
    if (now - lastTs < 40) return;
    lastTs = now;
    try {
      if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") {
        window.HaoziNative.haptic(style);
      }
    } catch (_) {}
  };
  document.addEventListener("pointerdown", (e) => {
    const t = e && e.target && typeof e.target.closest === "function" ? e.target : null;
    if (!t) return;
    if (t.closest("#btnRefresh, .btn-pri, .watch-tb-btn.primary, .hero-act-btn")) {
      fire("medium");
    } else if (t.closest(".seg button, .tab-item, .watch-tb-btn, .l-icon, .pill, .chip, .g-chip, .watch-isl-btn")) {
      fire("rigid");
    } else if (t.closest(".watch-swipe-card, .ov-card, .list-row")) {
      fire("soft");
    }
  }, { passive: true, capture: true });
})();
/* ============================================================================
 * @MODULE: HaoziAltitudeGauge — 一图看懂 · 精密起飞海拔仪 (iOS High-DPI Canvas)
 * Zero Tailwind CDN · Zero attribute-only MO · 10 Skins + CN/INTL · Power-Saving RAF
 * ============================================================================ */
(function initHaoziAltitudeGauge() {
  if (typeof window === "undefined") return;
  if (window.HaoziAltitudeGauge) return;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function escH(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function fin(v) {
    if (v === null || v === undefined || v === "") return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  function adaptiveDecimals(baseDec, refPrice) {
    let d = Number.isFinite(baseDec) ? Math.round(baseDec) : 2;
    const p = Math.abs(fin(refPrice));
    if (Number.isFinite(p) && p > 0) {
      if (p < 0.001) d = Math.max(d, 6);
      else if (p < 0.01) d = Math.max(d, 5);
      else if (p < 1) d = Math.max(d, 4);
    }
    return clamp(d, 0, 6);
  }

  function niceStep(span) {
    if (!Number.isFinite(span) || span <= 0) return 1;
    const raw = span / 6;
    if (raw <= 1e-10) return 1e-10;
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const n = raw / pow;
    const mult = n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10;
    return mult * pow;
  }

  function fmtPriceVal(v, dec) {
    if (!Number.isFinite(v)) return "--";
    const d = Number.isFinite(dec) ? clamp(Math.round(dec), 0, 6) : adaptiveDecimals(2, v);
    return v.toFixed(d);
  }

  function fmtTickLabel(val, step) {
    if (!Number.isFinite(val)) return "";
    if (step < 1) {
      const stepDec = step < 0.0001 ? 6 : step < 0.001 ? 5 : step < 0.01 ? 3 : step < 0.1 ? 2 : 1;
      const d = Math.max(stepDec, adaptiveDecimals(0, val));
      return val.toFixed(clamp(d, 0, 6));
    }
    return Math.round(val).toString();
  }

  function isLightThemeActive() {
    if (typeof document === "undefined") return false;
    const de = document.documentElement;
    const dt = (de.getAttribute("data-theme") || "auto").toLowerCase();
    if (dt === "light") return true;
    if (dt === "dark") return false;
    try {
      return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
    } catch (_) {
      return false;
    }
  }

  function isIntlColorMode() {
    if (typeof document === "undefined") return false;
    return (document.documentElement.getAttribute("data-color") || "cn").toLowerCase() === "intl";
  }

  function isReducedMotion() {
    try {
      return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (_) {
      return false;
    }
  }

  function parseCssRgb(str) {
    const s = String(str || "").trim();
    if (!s) return null;
    if (s.startsWith("#")) {
      let h = s.slice(1);
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      if (h.length >= 6) {
        const n = parseInt(h.slice(0, 6), 16);
        if (Number.isFinite(n)) return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      }
      return null;
    }
    const m = s.match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]+(\d+(?:\.\d+)?)\s*[,\s]+(\d+(?:\.\d+)?)/i);
    if (m) return [Math.round(Number(m[1])), Math.round(Number(m[2])), Math.round(Number(m[3]))];
    return null;
  }

  function withAlpha(col, alpha, fb) {
    const rgb = parseCssRgb(col);
    if (!rgb) return fb || col;
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
  }

  function readThemePalette() {
    let light = isLightThemeActive();
    const intl = isIntlColorMode();
    let cs = null;
    try {
      if (typeof getComputedStyle === "function" && typeof document !== "undefined") {
        cs = getComputedStyle(document.documentElement);
      }
    } catch (_) {}
    const cssVar = (names, fb) => {
      if (!cs) return fb;
      const list = Array.isArray(names) ? names : [names];
      for (let i = 0; i < list.length; i++) {
        const v = String(cs.getPropertyValue(list[i]) || "").trim();
        if (v && v !== "none" && v !== "initial" && v !== "inherit") return v;
      }
      return fb;
    };

    const bgCanvas = cssVar(["--lb", "--bg", "--bg-canvas"], light ? "#F3F5FA" : "#0D0C14");
    const bgRgb = parseCssRgb(bgCanvas);
    if (bgRgb) {
      const lum = (0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2]) / 255;
      if (lum > 0.58) light = true;
      else if (lum < 0.35) light = false;
    }

    const panelCol = cssVar(["--lp", "--panel", "--glass-surface-bg"], light ? "#FFFFFF" : "#14121E");
    const panel2Col = cssVar(["--panel-2", "--glass-elevated-bg", "--glass-well-bg"], light ? "#F8FAFC" : "#1C1929");
    const lineCol = cssVar(["--hair", "--line", "--border-subtle"], light ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.10)");
    const textPrimary = cssVar(["--fg", "--text", "--text-primary"], light ? "#0F172A" : "#F4F3F8");
    const textSecondary = cssVar(["--secondary", "--muted", "--text-secondary", "--text-muted"], light ? "#475569" : "#9C96B3");
    const skinPrimary = cssVar(["--lx", "--accent"], light ? "#0369A1" : "#38BDF8");
    const skinSecondary = cssVar(["--ly", "--lx", "--accent"], skinPrimary);
    const accentCol = skinPrimary;

    const upFb = intl ? (light ? "#065F46" : "#10B981") : (light ? "#B91C1C" : "#EF4444");
    const downFb = intl ? (light ? "#B91C1C" : "#EF4444") : (light ? "#065F46" : "#34D399");
    const upCol = cssVar(["--up"], upFb);
    const downCol = cssVar(["--down"], downFb);
    const warnCol = cssVar(["--warn"], light ? "#92400E" : "#E09F3E");
    const orangeCol = light ? "#C2410C" : "#F97316";
    const infoCol = skinSecondary;
    const costCol = skinPrimary;
    const mutedCol = textSecondary;

    const powerColors = [downCol, infoCol, warnCol, orangeCol, upCol];

    return {
      light,
      intl,
      bgCanvas,
      launchTint: withAlpha(upCol, light ? 0.065 : 0.075, light ? "rgba(185, 28, 28, 0.055)" : "rgba(239, 68, 68, 0.065)"),
      trenchTint: withAlpha(panel2Col, light ? 0.55 : 0.62, light ? "rgba(15, 23, 42, 0.055)" : "rgba(28, 25, 41, 0.65)"),
      dotColor: withAlpha(textPrimary, light ? 0.075 : 0.055, light ? "rgba(15, 23, 42, 0.075)" : "rgba(255, 255, 255, 0.055)"),
      axisLine: withAlpha(textPrimary, light ? 0.16 : 0.12, lineCol),
      tickLine: withAlpha(textPrimary, light ? 0.24 : 0.18, lineCol),
      spineLine: withAlpha(textPrimary, light ? 0.10 : 0.08, lineCol),
      scanLine: withAlpha(textPrimary, light ? 0.24 : 0.22, lineCol),
      textPrimary,
      textSecondary,
      textTick: withAlpha(textSecondary, light ? 0.92 : 0.88, textSecondary),
      coreBg: withAlpha(panelCol, 0.98, light ? "#FFFFFF" : "#14121E"),
      coreStroke: textPrimary,
      wingStroke: withAlpha(textPrimary, 0.66, light ? "rgba(15, 23, 42, 0.65)" : "rgba(244, 243, 248, 0.68)"),
      pillBg: withAlpha(panel2Col, light ? 0.96 : 0.94, light ? "rgba(255, 255, 255, 0.96)" : "rgba(20, 18, 30, 0.94)"),
      pillLeader: withAlpha(textPrimary, 0.30, light ? "rgba(15, 23, 42, 0.28)" : "rgba(244, 243, 248, 0.30)"),
      ledOffBg: withAlpha(textPrimary, light ? 0.09 : 0.08, light ? "rgba(15, 23, 42, 0.09)" : "rgba(255, 255, 255, 0.08)"),
      ledOffBorder: withAlpha(textPrimary, light ? 0.15 : 0.13, lineCol),
      up: upCol,
      down: downCol,
      warn: warnCol,
      orange: orangeCol,
      info: infoCol,
      cost: costCol,
      muted: mutedCol,
      powerColors,
    };
  }
  const resolvePalette = readThemePalette;

  function altClassifyBull(v) {
    const n = fin(v);
    if (!Number.isFinite(n)) return { tone: "slate", tag: "--", full: "无数据", red: false, good: false };
    if (n >= 72) return { tone: "emerald", tag: "黄金", full: "黄金大牛胚 (≥72)", red: false, good: true };
    if (n >= 65) return { tone: "cobalt", tag: "优质", full: "优质强势区 (65–72)", red: false, good: true };
    if (n >= 58) return { tone: "sky", tag: "及格", full: "有效及格区 (58–65)", red: false, good: false };
    if (n >= 48) return { tone: "slate", tag: "噪音", full: "边缘噪音区 (48–58)", red: false, good: false };
    return { tone: "red", tag: "禁用", full: "劣质禁用区 (<48)", red: true, good: false };
  }
  function altClassifyFake(v) {
    const n = fin(v);
    if (!Number.isFinite(n)) return { tone: "slate", tag: "--", full: "无数据", red: false, good: false };
    if (n < 25) return { tone: "emerald", tag: "极安", full: "铁板真突破 (<25)", red: false, good: true };
    if (n < 32) return { tone: "cobalt", tag: "优良", full: "安全优良区 (25–32)", red: false, good: true };
    if (n <= 40) return { tone: "amber", tag: "警戒", full: "警戒容忍区 (32–40)", red: false, good: false };
    if (n < 58) return { tone: "orange", tag: "高危", full: "高危假突破 (40–58)", red: false, good: false };
    return { tone: "red", tag: "陷阱", full: "极端诱多陷阱 (≥58)", red: true, good: false };
  }
  function altClassifyRs60(v) {
    const n = fin(v);
    if (!Number.isFinite(n)) return { tone: "slate", tag: "--", full: "无数据", red: false, good: false };
    if (n >= 0 && n <= 20) return { tone: "emerald", tag: "初升", full: "黄金起爆带 (0%~+20%)", red: false, good: true };
    if (n >= -10 && n < 0) return { tone: "cobalt", tag: "首启", full: "底部首启带 (-10%~0%)", red: false, good: true };
    if (n > 20 && n <= 35) return { tone: "amber", tag: "衰减", full: "中后段衰减带 (+20%~+35%)", red: false, good: false };
    if (n >= -20 && n < -10) return { tone: "slate", tag: "弱势", full: "弱势无意义带 (-20%~-10%)", red: false, good: false };
    if (n > 35 && n < 55) return { tone: "orange", tag: "过热", full: "高位过热区 (+35%~+55%)", red: false, good: false };
    if (n >= 55) return { tone: "red", tag: "死区", full: "极端接盘死区 (≥+55%)", red: true, good: false };
    return { tone: "red", tag: "骗线", full: "弱股骗线死区 (<-20%)", red: true, good: false };
  }
  function renderFunnelHeaderHtml(model) {
    if (!model || model.isSpecial) return "";
    const hasBull = Number.isFinite(model.bullScore);
    const hasFake = Number.isFinite(model.fakeRisk);
    const hasRs60 = Number.isFinite(model.rs60Pct);
    if (!hasBull && !hasFake && !hasRs60) return "";
    const cb = altClassifyBull(model.bullScore);
    const cf = altClassifyFake(model.fakeRisk);
    const cr = altClassifyRs60(model.rs60Pct);
    const pill = (lbl, c, valTxt) => `<span class="v25-sem-pill is-${c.tone} ios-alt-fn-pill" title="${escH(c.full)}"><em>${lbl}</em><b>${escH(valTxt)}</b></span>`;
    let verdict = "";
    if (cb.red || cf.red || cr.red) {
      verdict = `<span class="v25-sem-pill is-red ios-alt-fn-verdict" title="三项指标触发红线一票否决">⛔ 否决</span>`;
    } else if (cb.good && cf.good && cr.good) {
      verdict = `<span class="v25-sem-pill is-emerald ios-alt-fn-verdict" title="大牛≥65 · 假突破<32 · RS60在-10%~+20%">★ 优选</span>`;
    }
    const rsTxt = hasRs60 ? `${model.rs60Pct >= 0 ? "+" : ""}${model.rs60Pct.toFixed(1)}%` : "--";
    return `
      <div class="ios-alt-funnel-row" aria-label="三项漏斗核心指标">
        <div class="ios-alt-fn-metrics">
          ${pill("大牛", cb, hasBull ? String(Math.round(model.bullScore)) : "--")}
          ${pill("假破", cf, hasFake ? String(Math.round(model.fakeRisk)) : "--")}
          ${pill("RS60", cr, rsTxt)}
        </div>
        ${verdict}
      </div>`;
  }

  function semToColor(sem, pal) {
    if (sem === "up") return pal.up;
    if (sem === "down") return pal.down;
    if (sem === "orange") return pal.orange;
    if (sem === "info") return pal.info;
    if (sem === "warn") return pal.warn;
    return pal.muted;
  }

  function evaluateState(p, pw, model, palette) {
    const pal = palette || resolvePalette();
    const cur = (model && model.cur) || "¥";
    const price = fin(p);
    if (!Number.isFinite(price) || price <= 0) {
      return {
        code: "wait_quote",
        badge: "等", sem: "muted", color: semToColor("muted", pal),
        title: "等待行情数据",
        plain: "暂未获取到有效实时价格，待行情更新后自动评估。",
        trend: "等待行情", dir: 0,
      };
    }
    const dec = adaptiveDecimals((model && Number.isFinite(model.dec)) ? model.dec : 2, price);
    const power = clamp(Math.round(Number(pw || 3)), 1, 5);
    const ma20 = fin(model && model.ma20);
    const stop = fin(model && model.stop);
    const breakout = fin(model && model.breakout);
    const brkLbl = (model && model.breakoutLabel) || "起飞线";
    const hasMa20 = Number.isFinite(ma20) && ma20 > 0;
    const hasStop = Number.isFinite(stop) && stop > 0;
    const hasBreak = Number.isFinite(breakout) && breakout > 0;

    const bias = hasMa20 ? ((price - ma20) / ma20) * 100 : 0;
    const cushion = hasStop ? ((price - stop) / price) * 100 : 0;
    const gap = hasBreak ? ((breakout - price) / price) * 100 : 0;

    // Special asset simplified trend mode (index / board / OTC fund)
    if (model && model.isSpecial) {
      if (hasStop && price < stop) {
        return {
          id: "special_weak",
          code: "special_weak",
          badge: "警", sem: "warn", color: semToColor("warn", pal),
          title: "跌破参考支撑 · 趋势转弱",
          plain: `当前低于 ${cur}${fmtPriceVal(stop, dec)} 参考位，整体偏弱，宜控仓防守。`,
          trend: "趋势偏弱", dir: -1,
        };
      }
      if (hasMa20 && price < ma20) {
        return {
          id: "special_weak",
          code: "special_weak",
          badge: "看", sem: "orange", color: semToColor("orange", pal),
          title: "位于20日线下方 · 偏弱震荡",
          plain: `低于 20 日均线 ${cur}${fmtPriceVal(ma20, dec)}（${bias.toFixed(1)}%），等站稳均线再提高仓位。`,
          trend: "线下整理", dir: -1,
        };
      }
      if (hasMa20 && bias >= 2.0) {
        return {
          id: "special_strong",
          code: "special_strong",
          badge: "看", sem: "up", color: semToColor("up", pal),
          title: "站稳20日线上方 · 多头占优",
          plain: `高于 20 日均线 +${bias.toFixed(1)}%，市场氛围偏暖，可顺势跟踪主线。`,
          trend: "多头顺风", dir: 1,
        };
      }
      return {
        id: "special_neutral",
        code: "special_neutral",
        badge: "看", sem: "info", color: semToColor("info", pal),
        title: "围绕20日线运行 · 结构分化",
        plain: hasMa20 ? `围绕 ${cur}${fmtPriceVal(ma20, dec)} 整理（${bias >= 0 ? "+" : ""}${bias.toFixed(1)}%），精选强势方向为主。` : "趋势平稳，结合个股强弱精选机会。",
        trend: "趋势平稳", dir: 0,
      };
    }

    // Holdings perspective 7-state engine (1:1 Windows Mode B alignment)
    if (model && (model.isHolding || fin(model.holdingCost) > 0)) {
      const hCost = fin(model.holdingCost);
      const pnlTxt = (Number.isFinite(hCost) && hCost > 0)
        ? `（浮盈${(((price - hCost) / hCost) * 100 >= 0 ? "+" : "")}${(((price - hCost) / hCost) * 100).toFixed(1)}%）`
        : "";
      if (hasStop && price < stop) {
        return {
          code: "hold_breakdown",
          badge: "撤", sem: "warn", color: semToColor("warn", pal),
          title: "跌破安全底线 · 建议减仓离场",
          plain: `已破 ${cur}${fmtPriceVal(stop, dec)} 底线${pnlTxt}，短线走弱，先按纪律保住本金。`,
          trend: "短线破位", dir: -1,
        };
      }
      if (hasMa20 && price < ma20 && power <= 2) {
        return {
          code: "hold_reduce",
          badge: "减", sem: "orange", color: semToColor("orange", pal),
          title: "跌破成本线且买盘弱 · 建议逢高减仓",
          plain: `落至 20 日成本线下方且推力仅 ${power}/5${pnlTxt}，${hasStop ? `距底线剩 +${Math.max(0, cushion).toFixed(1)}% 缓冲，` : ""}优先控仓防守。`,
          trend: "线上转弱", dir: -1,
        };
      }
      if (hasMa20 && price < ma20 && power >= 3) {
        return {
          code: "hold_warn",
          badge: "警", sem: "orange", color: semToColor("orange", pal),
          title: "跌破20日成本线 · 紧贴底线警戒",
          plain: `落至成本线下方但买盘尚存（${power}/5）${pnlTxt}，${hasStop ? `距底线仅剩 +${Math.max(0, cushion).toFixed(1)}% 缓冲，` : ""}收盘严盯。`,
          trend: "线上转弱", dir: -1,
        };
      }
      if (hasMa20 && bias > 12.0 && power <= 2) {
        return {
          code: "hold_overbought_reduce",
          badge: "减", sem: "orange", color: semToColor("orange", pal),
          title: "高位防回 · 偏离过大且买盘转弱",
          plain: `高于 20 日线 +${bias.toFixed(1)}% 但推力降至 ${power}/5${pnlTxt}，注意分批兑现、防范高位回吐。`,
          trend: "高位防回", dir: 0,
        };
      }
      if (hasBreak && price >= breakout && power >= 3) {
        return {
          code: "hold_launch",
          badge: "冲", sem: "up", color: semToColor("up", pal),
          title: `放量冲过${brkLbl} · 顺势持有奔跑`,
          plain: `冲破 ${cur}${fmtPriceVal(breakout, dec)} 且推力充足（${power}/5）${pnlTxt}，让利润继续奔跑。`,
          trend: "多头加速", dir: 1,
        };
      }
      if (hasMa20 && bias <= 4.0 && power >= 3) {
        return {
          code: "hold_add_steady",
          badge: "加", sem: "info", color: semToColor("info", pal),
          title: "回踩成本线企稳 · 可加/稳守仓位",
          plain: `偏离收敛（+${bias.toFixed(1)}%）且买盘稳住（${power}/5）${pnlTxt}，不破底线可逢低小幅加仓或稳守。`,
          trend: "回踩企稳", dir: 1,
        };
      }
      return {
        code: "hold_cruise",
        badge: "持", sem: "info", color: semToColor("info", pal),
        title: "趋势在途 · 守好底线安心持有",
        plain: hasStop ? `安全垫 +${Math.max(0, cushion).toFixed(1)}%${pnlTxt}，收盘不破 ${cur}${fmtPriceVal(stop, dec)} 少折腾。` : `趋势平稳${pnlTxt}，按节奏稳守仓位少折腾。`,
        trend: "向上顺风", dir: 1,
      };
    }

    // Standard (non-holding) 7-state mutually exclusive & exhaustive engine (1:1 Windows alignment)
    if (hasStop && price < stop) {
      return {
        code: "breakdown",
        badge: "撤", sem: "warn", color: semToColor("warn", pal),
        title: "跌破安全底线 · 先撤离避险",
        plain: `已破 ${cur}${fmtPriceVal(stop, dec)} 底线，短线走弱，先保住本金。`,
        trend: "短线破位", dir: -1,
      };
    }
    if (hasMa20 && price < ma20) {
      return {
        code: "below_ma20",
        badge: "警", sem: "orange", color: semToColor("orange", pal),
        title: "跌破成本线 · 紧贴底线警戒",
        plain: hasStop ? `落到成本线下方，距底线仅剩 +${Math.max(0, cushion).toFixed(1)}% 缓冲。` : `落到 20 日成本线下方，短线偏弱，留意企稳信号。`,
        trend: "线上转弱", dir: -1,
      };
    }
    if (hasBreak && price >= breakout && power >= 4) {
      return {
        code: "launch_buy",
        badge: "买", sem: "up", color: semToColor("up", pal),
        title: `满油冲过${brkLbl} · 可以上车`,
        plain: `冲破 ${cur}${fmtPriceVal(breakout, dec)} 且买盘推力拉满（${power}/5），顺势加速。`,
        trend: "多头加速", dir: 1,
      };
    }
    if (hasBreak && price >= breakout) {
      return {
        code: "fake_breakout",
        badge: "等", sem: "orange", color: semToColor("orange", pal),
        title: "过线但推力不够 · 防假突破",
        plain: `虽过 ${cur}${fmtPriceVal(breakout, dec)}，但推力仅 ${power}/5，等资金补量。`,
        trend: "过线缺量", dir: 1,
      };
    }
    if (hasMa20 && bias <= 4.0 && power >= 3) {
      return {
        code: "pullback_buy",
        badge: "接", sem: "info", color: semToColor("info", pal),
        title: "落回成本线附近 · 性价比大增",
        plain: `偏离已收敛（+${bias.toFixed(1)}%），买盘稳住，比追高划算。`,
        trend: "回踩企稳", dir: 1,
      };
    }
    if (hasMa20 && bias <= 4.0) {
      return {
        code: "pullback_weak",
        badge: "看", sem: "muted", color: semToColor("muted", pal),
        title: "贴近成本线但买盘弱 · 等企稳",
        plain: `推力仅 ${power}/5 尚未止跌，等回到 3 档以上再动手。`,
        trend: "回踩偏弱", dir: 0,
      };
    }
    if (power >= 4) {
      const ignParts = [];
      if (hasBreak) ignParts.push(`距突破仅差 +${Math.max(0, gap).toFixed(1)}%`);
      if (hasMa20) ignParts.push(`当前偏离成本线 ${bias >= 0 ? "+" : ""}${bias.toFixed(1)}%`);
      ignParts.push(hasBreak ? "破线再追" : "等放量确认再动手");
      return {
        code: "ignition_wait",
        badge: "等", sem: "orange", color: semToColor("orange", pal),
        title: `买盘已点火 · 等冲过${brkLbl}`,
        plain: `${ignParts.join("，")}。`,
        trend: "向上蓄力", dir: 1,
      };
    }
    const waitLead = hasMa20
      ? `买盘推力不够（${power}/5）且离成本线偏远（${bias >= 0 ? "+" : ""}${bias.toFixed(1)}%）`
      : `买盘推力不够（${power}/5）`;
    const waitTargets = [];
    if (hasBreak) waitTargets.push(`破 ${cur}${fmtPriceVal(breakout, dec)}`);
    if (hasMa20) waitTargets.push(`回踩 ${cur}${fmtPriceVal(ma20, dec)}`);
    const waitTail = waitTargets.length ? `等${waitTargets.join("或")}` : "耐心等待趋势与买盘共振";
    return {
      code: "midair_wait",
      badge: "等", sem: "warn", color: semToColor("warn", pal),
      title: "先等等 · 别急着抢跑",
      plain: `${waitLead}，${waitTail}。`,
      trend: "向上顺风", dir: 1,
    };
  }

  function buildModel(ctx) {
    const a = (ctx && ctx.a) || {};
    const q = (ctx && ctx.q) || a.quote || {};
    const l = (ctx && ctx.l) || a.latest || {};
    const m = (ctx && ctx.m) || a.metrics || {};
    const meta = a.meta || {};
    const bars = Array.isArray(a.bars) ? a.bars : [];
    const cur = (ctx && ctx.cur) || "¥";
    const secid = String((ctx && ctx.secid) || meta.secid || "");
    const assetType = String(meta.asset_type || "").toLowerCase();
    const isSpecial = /^(index|board|fund|otc_fund)$/i.test(assetType)
      || Boolean(a.is_otc_fund)
      || /^(100\.|124\.|90\.|of)/i.test(secid);

    const isReplay = l.is_current === false;
    const qPx = fin(q.price);
    const lClose = fin(l.close);
    const rawPx = isReplay
      ? ((Number.isFinite(lClose) && lClose > 0) ? lClose : qPx)
      : ((Number.isFinite(qPx) && qPx > 0) ? qPx : lClose);
    const price = Number.isFinite(rawPx) && rawPx > 0 ? rawPx : 0;
    const dec = adaptiveDecimals((ctx && Number.isFinite(ctx.dec)) ? ctx.dec : 2, price);

    // MA20 with 20-bar fallback
    let ma20 = Number(l.ma20 || (l.pre_levels && (l.pre_levels.support_ma20 || l.pre_levels.ma20)) || 0);
    if ((!Number.isFinite(ma20) || ma20 <= 0) && bars.length >= 5) {
      const sl = bars.slice(-20).map((b) => Number(b?.close || 0)).filter((v) => v > 0);
      if (sl.length) ma20 = sl.reduce((s, x) => s + x, 0) / sl.length;
    }

    // Breakout with 20-day high fallback
    let breakout = Number((l.pre_levels && l.pre_levels.breakout_20) || 0);
    let breakoutLabel = "起飞线";
    if (!isSpecial && (!Number.isFinite(breakout) || breakout <= 0) && bars.length >= 5) {
      const highs = bars.slice(-20).map((b) => Number(b?.high || b?.close || 0)).filter((v) => v > 0);
      if (highs.length) {
        breakout = Math.max(...highs);
        breakoutLabel = "20日高点";
      }
    }
    if (isSpecial) { breakout = 0; breakoutLabel = ""; }

    // Stop loss
    const stop = Number((ctx && ctx.stopPx) || l.stop_price || (l.pre_levels && (l.pre_levels.stop_ref || l.pre_levels.stop_price)) || 0);

    // Power (1..5)
    const rsrs = (l.rsrs !== null && l.rsrs !== undefined && Number.isFinite(Number(l.rsrs))) ? Number(l.rsrs) : null;
    const buyT = Number((l.thresholds && l.thresholds.buy) || (a.params && a.params.buy_threshold) || 0.7);
    const sellT = Number((l.thresholds && l.thresholds.sell) || (a.params && a.params.sell_threshold) || -0.55);
    const rawPow = Number((l.pre_levels && l.pre_levels.momentum_level) || (rsrs !== null ? (rsrs >= buyT ? 5 : rsrs >= 0.35 ? 4 : rsrs >= 0 ? 3 : rsrs >= sellT ? 2 : 1) : 3));
    const power = clamp(Math.round(Number.isFinite(rawPow) ? rawPow : 3), 1, 5);

    // Regime from 4-quadrant
    const extra = window.HaoziPlainUx?.computeExtraQuantStats
      ? window.HaoziPlainUx.computeExtraQuantStats(a, l, m)
      : { quadCode: "coiling", vol20: null, turn20: null, quadInfo: { key: "quiet", title: "缩量整固区", pill: "静默蓄势 · 缩量整固" } };
    const regime = extra.quadInfo.key || "quiet";
    const regimePill = isSpecial ? "趋势海拔简版" : (extra.quadInfo.pill || "静默蓄势 · 缩量整固");
    const quadCode = extra.quadCode || "coiling";
    const quadTitle = extra.quadInfo.title || "缩量整固区";
    const quadVol20 = (extra.vol20 !== null && extra.vol20 !== undefined && Number.isFinite(Number(extra.vol20))) ? Number(extra.vol20) : null;
    const quadTurn20 = (extra.turn20 !== null && extra.turn20 !== undefined && Number.isFinite(Number(extra.turn20)) && Number(extra.turn20) > 0) ? Number(extra.turn20) : null;

    // 3 Funnel Metrics (from latest, with lightweight fallback if bars >= 61)
    let bullScore = fin(l.bull_score_v2);
    let fakeRisk = fin(l.fake_risk_v2);
    let rs60Pct = fin(l.rs60_pct);
    if (!isSpecial && !Number.isFinite(rs60Pct) && bars.length >= 61) {
      const cNow = fin(bars[bars.length - 1]?.close);
      const c60 = fin(bars[bars.length - 61]?.close);
      if (Number.isFinite(cNow) && Number.isFinite(c60) && cNow > 0 && c60 > 0) {
        rs60Pct = Math.round(((cNow / c60 - 1) * 100) * 10) / 10;
      }
    }

    // Holding info (unified entry: qty > 0 || holdingCost > 0)
    const holding = (ctx && ctx.userHolding) || null;
    const hQty = holding ? fin(holding.qty) : NaN;
    const hCostRaw = holding ? fin(holding.cost) : NaN;
    const holdingCost = (!isSpecial && Number.isFinite(hCostRaw) && hCostRaw > 0) ? hCostRaw : 0;
    const isHolding = !isSpecial && Boolean((Number.isFinite(hQty) && hQty > 0) || holdingCost > 0);

    // Payoff & Edge telemetry (prefer m.payoff_ratio, fallback to l.signal_quality?.rr_ratio)
    const rrPrimary = fin(m.payoff_ratio);
    const rrFallback = fin(l.signal_quality && l.signal_quality.rr_ratio);
    const rrNum = (Number.isFinite(rrPrimary) && rrPrimary > 0)
      ? rrPrimary
      : ((Number.isFinite(rrFallback) && rrFallback > 0) ? rrFallback : 0);
    const payoff = isSpecial ? "趋势跟踪" : (rrNum > 0 ? `亏1赚${rrNum.toFixed(1)}` : "--");
    const excess = Number(m.excess_return_pct);
    const stratDD = Math.abs(Number(m.max_drawdown_pct || 0));
    const benchDD = Math.abs(Number(m.benchmark_max_drawdown_pct || 0));
    const savedDD = (Number.isFinite(benchDD) && Number.isFinite(stratDD) && benchDD > stratDD) ? Math.round(benchDD - stratDD) : null;
    const edgeParts = [];
    if (Number.isFinite(excess)) edgeParts.push(`${excess >= 0 ? "多赚+" : "跑输"}${Math.round(excess)}%`);
    if (savedDD !== null && savedDD > 0) edgeParts.push(`少亏${savedDD}%`);
    const edge = edgeParts.length ? edgeParts.join(" · ") : (Number.isFinite(Number(m.total_return_pct)) ? `策略${Number(m.total_return_pct) >= 0 ? "+" : ""}${Math.round(Number(m.total_return_pct))}%` : "--");

    return {
      secid, cur, dec, price, breakout, breakoutLabel, ma20, stop, power,
      regime, regimePill, quadCode, quadTitle, quadVol20, quadTurn20,
      bullScore, fakeRisk, rs60Pct,
      isSpecial, isHolding, holdingCost, payoff, edge,
    };
  }

  function computeDomain(model) {
    const vals = [model.price, model.ma20, model.stop, model.breakout, model.holdingCost]
      .filter((v) => Number.isFinite(v) && v > 0);
    if (!vals.length) return { pMin: 0, pMax: 100 };
    const hi = Math.max(...vals);
    const lo = Math.min(...vals);
    const span = Math.max(hi - lo, hi * 0.12, 1e-8);
    return { pMin: Math.max(0, lo - span * 0.13), pMax: hi + span * 0.22 };
  }

  function renderCardHtml(ctx) {
    const model = buildModel(ctx);
    const pal = resolvePalette();
    const res = evaluateState(model.price, model.power, model, pal);
    const trendCol = (res.trend === "向上顺风" || res.trend === "多头加速" || res.trend === "向上蓄力" || res.trend === "多头顺风") ? pal.up : res.color;

    return `
      <section class="gcard ios-alt-card" id="iosAltitudeCard" data-secid="${escH(model.secid)}" aria-label="一图看懂精密起飞海拔仪">
        <div class="ios-alt-head">
          <div class="ios-alt-head-main">
            <div class="ios-alt-badge" id="iosAltBadge" style="color:${res.color};border-color:${res.color};background-color:${res.color}20">${escH(res.badge)}</div>
            <div class="ios-alt-head-copy">
              <div class="ios-alt-title-row">
                <h2 class="ios-alt-title" id="iosAltTitle">${escH(res.title)}</h2>
                <span class="ios-alt-live-pill" id="iosAltLivePill">
                  <span class="ios-alt-live-dot" id="iosAltLiveDot" style="background-color:${res.color};box-shadow:0 0 6px ${res.color}88" aria-hidden="true"></span>
                  <span>实时</span>
                </span>
              </div>
              <p class="ios-alt-plain" id="iosAltPlain">${escH(res.plain)}</p>
            </div>
          </div>
          ${renderFunnelHeaderHtml(model)}
        </div>

        <div class="ios-alt-stage${model.isSpecial ? " is-trend-only" : ""}">
          <canvas id="iosAltCanvas" class="ios-alt-canvas" aria-label="一图看懂实时智能指示"></canvas>
          ${model.isSpecial ? "" : `
          <div class="ios-alt-led-dock" aria-label="实时买盘推力">
            <span class="ios-alt-led-lbl">推力</span>
            <div class="ios-alt-led-col" aria-hidden="true">
              <span class="ios-alt-led-seg" data-alt-lv="1"></span>
              <span class="ios-alt-led-seg" data-alt-lv="2"></span>
              <span class="ios-alt-led-seg" data-alt-lv="3"></span>
              <span class="ios-alt-led-seg" data-alt-lv="4"></span>
              <span class="ios-alt-led-seg" data-alt-lv="5"></span>
            </div>
            <span class="ios-alt-led-val mono" id="iosAltThrottleVal">${model.power}/5</span>
          </div>`}
        </div>

        ${model.isSpecial ? "" : (() => {
          const qCells = [
            { key: "golden", k: "波动↓ · 换手↑", v: "黄金反转区", sub: "低波放量 · 资金吸筹" },
            { key: "coiling", k: "波动↓ · 换手↓", v: "缩量整固区", sub: "缩量收敛 · 变盘蓄势" },
            { key: "expansion", k: "波动↑ · 换手↑", v: "放量加速区", sub: "高波放量 · 顺势博弈" },
            { key: "bear", k: "波动↑ · 换手↓", v: "杀跌收缩区", sub: "高波缩量 · 防守观望" },
          ];
          const metaBits = [];
          if (model.quadVol20 !== null) metaBits.push(`波动 ${model.quadVol20.toFixed(1)}%`);
          metaBits.push(model.quadTurn20 !== null ? `换手 ${model.quadTurn20.toFixed(2)}%` : "换手 --");
          return `
        <div class="ios-alt-quad-band hzp-quad-collapsible" data-hzp-quad-open="1" aria-label="波动率与换手率四象限">
          <div class="ios-alt-quad-hd" role="button" tabindex="0" title="点击展开或收起波动/换手四象限">
            <div class="ios-alt-quad-hd-left">
              <span class="ios-alt-quad-title">波动 / 换手四象限</span>
              ${metaBits.length ? `<span class="ios-alt-quad-meta mono">${escH(metaBits.join(" · "))}</span>` : ""}
            </div>
            <span class="ios-alt-quad-active-pill${model.quadCode === "golden" ? " is-golden" : ""}">${escH(model.quadTitle)} <i class="hzp-quad-caret" aria-hidden="true">▾</i></span>
          </div>
          <div class="ios-alt-quad-grid">
            ${qCells.map((c) => {
              const isAct = model.quadCode === c.key;
              return `<div class="ios-alt-quad-cell${isAct ? " is-active" : ""}${c.key === "golden" ? " is-golden" : ""}">
                <div class="ios-alt-quad-top"><span class="ios-alt-quad-k">${c.k}</span>${isAct ? '<span class="ios-alt-quad-dot" aria-hidden="true"></span>' : ""}</div>
                <div class="ios-alt-quad-v">${c.v}</div>
                <div class="ios-alt-quad-sub">${c.sub}</div>
              </div>`;
            }).join("")}
          </div>
        </div>`;
        })()}

        <div class="ios-alt-footer">
          <div class="ios-alt-telemetry">
            <span class="ios-alt-tm-item">方向 <strong id="iosAltTrend" style="color:${trendCol}">${escH(res.trend)}</strong></span>
            <span class="ios-alt-sep" aria-hidden="true">|</span>
            <span class="ios-alt-tm-item">赔率 <strong class="mono" id="iosAltPayoff">${escH(model.payoff)}</strong></span>
            <span class="ios-alt-sep" aria-hidden="true">|</span>
            <span class="ios-alt-tm-item ios-alt-tm-edge"><span class="ios-alt-tm-edge-lbl">战绩 </span><strong class="mono ios-alt-edge" id="iosAltEdge">${escH(model.edge)}</strong></span>
          </div>
          <button type="button" class="ios-alt-pro-btn mono" id="iosAltProBtn">专业参数 ▾</button>
        </div>
      </section>
    `;
  }

  let _activeInst = null;

  function destroy() {
    if (!_activeInst) return;
    const inst = _activeInst;
    _activeInst = null;
    if (inst.rafId !== null) {
      cancelAnimationFrame(inst.rafId);
      inst.rafId = null;
    }
    if (inst.io) { try { inst.io.disconnect(); } catch (_) {} }
    if (inst.ro) { try { inst.ro.disconnect(); } catch (_) {} }
    if (inst.attrMo) { try { inst.attrMo.disconnect(); } catch (_) {} }
    if (inst.bodyMo) { try { inst.bodyMo.disconnect(); } catch (_) {} }
    if (inst.cleanups) {
      inst.cleanups.forEach((fn) => { try { fn(); } catch (_) {} });
    }
  }

  function triggerHaptic(style) {
    try {
      if (window.HaoziBridge && typeof window.HaoziBridge.haptic === "function") {
        window.HaoziBridge.haptic(style);
      } else if (window.HaoziNative && typeof window.HaoziNative.haptic === "function") {
        window.HaoziNative.haptic(style);
      }
    } catch (_) {}
  }

  function mount(container, ctx) {
    destroy();
    const card = container || (typeof document !== "undefined" ? document.getElementById("iosAltitudeCard") : null);
    if (!card) return null;
    const canvas = card.querySelector("#iosAltCanvas");
    if (!canvas || !canvas.getContext) return null;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return null;

    const model = buildModel(ctx);
    let domain = computeDomain(model);
    let pal = resolvePalette();

    const st = {
      livePrice: model.price,
      livePower: model.power,
      price: model.price,
      targetPrice: model.price,
      power: model.power,
      visible: true,
    };

    const badgeEl = card.querySelector("#iosAltBadge");
    const titleEl = card.querySelector("#iosAltTitle");
    const plainEl = card.querySelector("#iosAltPlain");
    const liveDotEl = card.querySelector("#iosAltLiveDot");
    const trendEl = card.querySelector("#iosAltTrend");
    const throttleValEl = card.querySelector("#iosAltThrottleVal");
    const ledBars = Array.from(card.querySelectorAll(".ios-alt-led-seg"));
    const proBtn = card.querySelector("#iosAltProBtn");

    let W = 340, H = 264, dpr = 1;
    const TOP_PAD = 30, BOT_PAD = 24;

    function priceToY(p) {
      return TOP_PAD + ((domain.pMax - clamp(p, domain.pMin, domain.pMax)) / Math.max(1e-9, domain.pMax - domain.pMin)) * (H - TOP_PAD - BOT_PAD);
    }

    function resize() {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = Math.max(280, rect.width || 340);
      H = Math.max(230, rect.height || 264);
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function syncUI() {
      const res = evaluateState(st.targetPrice, st.power, model, pal);
      if (badgeEl) {
        badgeEl.textContent = res.badge;
        badgeEl.style.color = res.color;
        badgeEl.style.borderColor = res.color;
        badgeEl.style.backgroundColor = res.color + "1E";
      }
      if (titleEl) titleEl.textContent = res.title;
      if (plainEl) plainEl.textContent = res.plain;
      if (liveDotEl) {
        liveDotEl.style.backgroundColor = res.color;
        liveDotEl.style.boxShadow = `0 0 6px ${res.color}88`;
      }
      if (trendEl) {
        trendEl.textContent = res.trend;
        trendEl.style.color = (res.trend === "向上顺风" || res.trend === "多头加速" || res.trend === "向上蓄力" || res.trend === "多头顺风") ? pal.up : res.color;
      }

      ledBars.forEach((bar) => {
        const lv = parseInt(bar.dataset.altLv || "0", 10);
        if (lv <= st.power) {
          const c = pal.powerColors[lv - 1] || pal.warn;
          bar.style.backgroundColor = c;
          bar.style.borderColor = c;
          bar.style.boxShadow = pal.light ? `0 0 5px ${c}44` : `0 0 8px ${c}66`;
          bar.style.opacity = "1";
        } else {
          bar.style.backgroundColor = pal.ledOffBg;
          bar.style.borderColor = pal.ledOffBorder;
          bar.style.boxShadow = "none";
          bar.style.opacity = "0.55";
        }
      });
      if (throttleValEl) {
        throttleValEl.textContent = `${st.power}/5`;
        throttleValEl.style.color = pal.powerColors[st.power - 1] || pal.warn;
      }
    }

    function drawRoundedRect(x, y, w, h, r) {
      ctx2d.beginPath();
      ctx2d.moveTo(x + r, y);
      ctx2d.arcTo(x + w, y, x + w, y + h, r);
      ctx2d.arcTo(x + w, y + h, x, y + h, r);
      ctx2d.arcTo(x, y + h, x, y, r);
      ctx2d.arcTo(x, y, x + w, y, r);
      ctx2d.closePath();
    }

    function drawFrame(now) {
      const reduced = isReducedMotion();
      const t = reduced ? 0 : now * 0.001;
      st.price += (st.targetPrice - st.price) * (reduced ? 1 : 0.42);

      const p = st.price;
      const pw = st.power;
      const res = evaluateState(p, pw, model, pal);

      const leftAxisX = 56;
      const isTrendOnly = Boolean(model.isSpecial || model.trendOnly);
      const rightEdge = isTrendOnly ? (W - 12) : (W - 48);
      const cx = isTrendOnly
        ? (leftAxisX + (rightEdge - leftAxisX) * 0.46)
        : (leftAxisX + (rightEdge - leftAxisX) * (W < 380 ? 0.35 : 0.42));

      const hasBreak = !model.isSpecial && model.breakout > 0;
      const hasMa20 = model.ma20 > 0;
      const hasStop = model.stop > 0;
      const hasCost = model.isHolding && model.holdingCost > 0;

      const yBreak = hasBreak ? priceToY(model.breakout) : -1;
      const yMa20 = hasMa20 ? priceToY(model.ma20) : -1;
      const yStop = hasStop ? priceToY(model.stop) : -1;
      const yCost = hasCost ? priceToY(model.holdingCost) : -1;
      const yCraft = priceToY(p);

      const gapBreak = (hasBreak && p > 0) ? ((model.breakout - p) / p) * 100 : 0;
      const biasMa20 = (hasMa20 && model.ma20 > 0) ? ((p - model.ma20) / model.ma20) * 100 : 0;
      const cushionStop = (hasStop && p > 0) ? ((p - model.stop) / p) * 100 : 0;

      // 1. Clean Architectural Canvas Base
      ctx2d.fillStyle = pal.bgCanvas;
      ctx2d.fillRect(0, 0, W, H);

      // Soft vertical atmospheric zone fades
      if (hasBreak && yBreak > 4) {
        const gTop = ctx2d.createLinearGradient(0, 0, 0, yBreak);
        gTop.addColorStop(0, pal.launchTint);
        gTop.addColorStop(1, "rgba(0,0,0,0)");
        ctx2d.fillStyle = gTop;
        ctx2d.fillRect(leftAxisX, 0, rightEdge - leftAxisX, yBreak);
      }
      if (hasStop && H - yStop > 4) {
        const gBot = ctx2d.createLinearGradient(0, yStop, 0, H);
        gBot.addColorStop(0, "rgba(0,0,0,0)");
        gBot.addColorStop(1, pal.trenchTint);
        ctx2d.fillStyle = gBot;
        ctx2d.fillRect(leftAxisX, yStop, rightEdge - leftAxisX, H - yStop);
      }

      // 2. Precision Left Vernier Scale (major + hairline minor ticks)
      ctx2d.strokeStyle = pal.axisLine;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(leftAxisX, 14);
      ctx2d.lineTo(leftAxisX, H - 14);
      ctx2d.stroke();

      const step = niceStep(domain.pMax - domain.pMin);
      const firstTick = Math.ceil(domain.pMin / step) * step;
      ctx2d.font = '500 9.5px "SF Mono", "JetBrains Mono", Menlo, monospace';
      ctx2d.textAlign = "right";
      let guard = 0;
      for (let val = firstTick; val <= domain.pMax + step * 0.01 && guard < 24; val += step, guard++) {
        const ty = priceToY(val);
        if (ty >= 22 && ty <= H - 18) {
          ctx2d.strokeStyle = pal.tickLine;
          ctx2d.lineWidth = 1;
          ctx2d.beginPath();
          ctx2d.moveTo(leftAxisX - 5, ty);
          ctx2d.lineTo(leftAxisX, ty);
          ctx2d.stroke();
          ctx2d.fillStyle = pal.textTick;
          ctx2d.fillText(fmtTickLabel(val, step), leftAxisX - 8, ty + 3);
        }
        const halfY = priceToY(val + step * 0.5);
        if (halfY >= 22 && halfY <= H - 18) {
          ctx2d.strokeStyle = pal.tickLine;
          ctx2d.globalAlpha = 0.42;
          ctx2d.beginPath();
          ctx2d.moveTo(leftAxisX - 2.5, halfY);
          ctx2d.lineTo(leftAxisX, halfY);
          ctx2d.stroke();
          ctx2d.globalAlpha = 1;
        }
      }

      // Subtle vertical gradient center telemetry spine
      const spineGrad = ctx2d.createLinearGradient(0, 18, 0, H - 18);
      spineGrad.addColorStop(0, "rgba(148,163,184,0)");
      spineGrad.addColorStop(0.18, pal.spineLine);
      spineGrad.addColorStop(0.82, pal.spineLine);
      spineGrad.addColorStop(1, "rgba(148,163,184,0)");
      ctx2d.strokeStyle = spineGrad;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(cx, 18);
      ctx2d.lineTo(cx, H - 18);
      ctx2d.stroke();

      // 3. Top-left minimal regime pill
      const regColor = model.regime === "accel" ? pal.orange : (model.regime === "golden" ? pal.info : pal.textSecondary);
      const chipText = `${model.regimePill}`;
      ctx2d.font = '600 9.5px "PingFang SC", -apple-system, sans-serif';
      const chipW = Math.min(rightEdge - leftAxisX - 18, ctx2d.measureText(chipText).width + 18);
      drawRoundedRect(leftAxisX + 10, 6, chipW, 17, 8.5);
      ctx2d.fillStyle = pal.light ? "rgba(15,23,42,0.045)" : "rgba(255,255,255,0.045)";
      ctx2d.fill();
      ctx2d.fillStyle = regColor;
      ctx2d.beginPath();
      ctx2d.arc(leftAxisX + 17.5, 14.5, 2.2, 0, Math.PI * 2);
      ctx2d.fill();
      ctx2d.textAlign = "left";
      ctx2d.fillText(chipText, leftAxisX + 23, 18);

      // 4. Key Level Horizons
      if (hasBreak) {
        ctx2d.save();
        ctx2d.setLineDash([4, 4]);
        ctx2d.strokeStyle = pal.up;
        ctx2d.globalAlpha = p >= model.breakout ? 0.92 : 0.62;
        ctx2d.lineWidth = p >= model.breakout ? 1.4 : 1.05;
        ctx2d.beginPath();
        ctx2d.moveTo(leftAxisX, yBreak);
        ctx2d.lineTo(rightEdge, yBreak);
        ctx2d.stroke();
        ctx2d.restore();

        ctx2d.fillStyle = pal.up;
        ctx2d.globalAlpha = 0.85;
        ctx2d.fillRect(cx - 30, yBreak - 2.5, 1.5, 5);
        ctx2d.fillRect(cx + 28.5, yBreak - 2.5, 1.5, 5);
        ctx2d.globalAlpha = 1;

        ctx2d.textAlign = "left";
        ctx2d.fillStyle = pal.up;
        ctx2d.font = '600 10px "PingFang SC", "SF Mono", sans-serif';
        ctx2d.fillText(`${model.breakoutLabel} ${model.cur}${fmtPriceVal(model.breakout, model.dec)}`, leftAxisX + 10, Math.max(33, yBreak - 5.5));
        ctx2d.textAlign = "right";
        ctx2d.fillStyle = pal.textSecondary;
        ctx2d.font = '500 9.5px "SF Mono", Menlo, monospace';
        ctx2d.fillText(gapBreak > 0 ? `距突破 +${gapBreak.toFixed(1)}%` : `已突破 +${Math.abs(gapBreak).toFixed(1)}%`, rightEdge - 4, Math.max(33, yBreak - 5.5));
      }

      if (hasMa20) {
        ctx2d.strokeStyle = pal.info;
        ctx2d.globalAlpha = pal.light ? 0.62 : 0.48;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        ctx2d.moveTo(leftAxisX, yMa20);
        ctx2d.lineTo(rightEdge, yMa20);
        ctx2d.stroke();
        ctx2d.globalAlpha = 1;
      }

      if (hasStop) {
        ctx2d.strokeStyle = pal.warn;
        ctx2d.globalAlpha = 0.85;
        ctx2d.lineWidth = 1.35;
        ctx2d.beginPath();
        ctx2d.moveTo(leftAxisX, yStop);
        ctx2d.lineTo(rightEdge, yStop);
        ctx2d.stroke();
        ctx2d.globalAlpha = 1;
      }

      const ma20LabelY = (hasMa20 && hasStop && Math.abs(yMa20 - yStop) < 22)
        ? (yMa20 <= yStop ? yMa20 - 6 : yMa20 + 13)
        : (yMa20 - 6);
      const stopLabelY = (hasMa20 && hasStop && Math.abs(yMa20 - yStop) < 22)
        ? (yStop >= yMa20 ? yStop + 13 : yStop - 6)
        : (yStop + 13);

      if (hasMa20) {
        ctx2d.textAlign = "left";
        ctx2d.fillStyle = pal.info;
        ctx2d.globalAlpha = 0.88;
        ctx2d.font = '500 9.5px "PingFang SC", "SF Mono", sans-serif';
        const _maTxt = `20日成本 ${model.cur}${fmtPriceVal(model.ma20, model.dec)}`;
        const _maY = clamp((Math.abs(ma20LabelY - yCraft) < 26 ? (yCraft >= yMa20 ? yMa20 - 12 : yMa20 + 18) : ma20LabelY), 34, H - 14);
        ctx2d.save();
        ctx2d.fillStyle = pal.light ? "rgba(255, 255, 255, 0.88)" : "rgba(15, 17, 26, 0.76)";
        const _maW = ctx2d.measureText(_maTxt).width;
        ctx2d.fillRect(leftAxisX + 7, _maY - 10, _maW + 8, 13);
        ctx2d.restore();
        ctx2d.fillText(_maTxt, leftAxisX + 11, _maY);
        ctx2d.globalAlpha = 1;
      }

      if (hasStop) {
        ctx2d.textAlign = "left";
        ctx2d.fillStyle = pal.warn;
        ctx2d.font = '600 10px "PingFang SC", "SF Mono", sans-serif';
        const stopLbl = model.isSpecial ? "支撑参考" : "安全底线";
        ctx2d.fillText(`${stopLbl} ${model.cur}${fmtPriceVal(model.stop, model.dec)}`, leftAxisX + 10, clamp(stopLabelY, 34, H - 10));
        ctx2d.textAlign = "right";
        ctx2d.fillStyle = pal.textSecondary;
        ctx2d.font = '500 9.5px "SF Mono", Menlo, monospace';
        ctx2d.fillText(cushionStop >= 0 ? `安全垫 +${cushionStop.toFixed(1)}%` : `已破 ${cushionStop.toFixed(1)}%`, rightEdge - 4, clamp(stopLabelY, 34, H - 10));
      }

      if (hasCost) {
        ctx2d.save();
        ctx2d.setLineDash([2, 3]);
        ctx2d.strokeStyle = pal.cost;
        ctx2d.lineWidth = 1.2;
        ctx2d.beginPath();
        ctx2d.moveTo(leftAxisX, yCost);
        ctx2d.lineTo(rightEdge, yCost);
        ctx2d.stroke();
        ctx2d.restore();
        const costPnl = p > 0 ? ((p - model.holdingCost) / model.holdingCost) * 100 : 0;
        const costLblY = (hasMa20 && Math.abs(yCost - yMa20) < 15) ? yCost + 12 : yCost - 5;
        ctx2d.textAlign = "right";
        ctx2d.fillStyle = pal.cost;
        ctx2d.font = '600 9.5px "PingFang SC", "SF Mono", sans-serif';
        ctx2d.fillText(`我的成本 ${model.cur}${fmtPriceVal(model.holdingCost, model.dec)} (${costPnl >= 0 ? "+" : ""}${costPnl.toFixed(1)}%)`, rightEdge - 4, clamp(costLblY, 32, H - 12));
      }

      // 5. Minimal MA20 Tension Caliper
      if (hasMa20 && Math.abs(yMa20 - yCraft) > 26) {
        const above = yCraft < yMa20;
        const tense = Math.abs(biasMa20) > 6.0;
        const col = above ? (tense ? pal.orange : pal.info) : pal.warn;
        const calX = Math.max(leftAxisX + 22, cx - 30);
        ctx2d.strokeStyle = col;
        ctx2d.globalAlpha = 0.62;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        ctx2d.moveTo(calX, yCraft);
        ctx2d.lineTo(calX, yMa20);
        ctx2d.moveTo(calX - 3, yCraft);
        ctx2d.lineTo(calX + 3, yCraft);
        ctx2d.moveTo(calX - 3, yMa20);
        ctx2d.lineTo(calX + 3, yMa20);
        ctx2d.stroke();
        ctx2d.globalAlpha = 1;

        ctx2d.fillStyle = col;
        ctx2d.font = '500 9.5px "PingFang SC", "SF Mono", sans-serif';
        ctx2d.textAlign = "left";
        const midY = (yCraft + yMa20) * 0.5 + 3;
        ctx2d.fillText(
          above ? `${tense ? "偏高" : "偏离"}+${biasMa20.toFixed(1)}%` : `线下${biasMa20.toFixed(1)}%`,
          leftAxisX + 6,
          clamp(midY, 34, H - 18)
        );
      }

      // 6. Horizontal Axis Lock-On Scanline + Left Vernier Pointer
      ctx2d.strokeStyle = pal.scanLine;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(leftAxisX, yCraft);
      ctx2d.lineTo(cx - 20, yCraft);
      ctx2d.stroke();

      ctx2d.fillStyle = res.color;
      ctx2d.beginPath();
      ctx2d.moveTo(leftAxisX + 1, yCraft);
      ctx2d.lineTo(leftAxisX - 5, yCraft - 3.5);
      ctx2d.lineTo(leftAxisX - 5, yCraft + 3.5);
      ctx2d.closePath();
      ctx2d.fill();

      // 7. High-Craft Precision Smart Reticle
      const pulse = reduced ? 0 : Math.sin(t * 2.2);
      ctx2d.save();
      ctx2d.translate(cx, yCraft);

      // Soft breathing radial halo
      const haloR = 23 + pulse * 2.8;
      const haloGrad = ctx2d.createRadialGradient(0, 0, 5, 0, 0, haloR);
      haloGrad.addColorStop(0, pal.light ? `${res.color}28` : `${res.color}30`);
      haloGrad.addColorStop(1, "rgba(0,0,0,0)");
      ctx2d.fillStyle = haloGrad;
      ctx2d.beginPath();
      ctx2d.arc(0, 0, haloR, 0, Math.PI * 2);
      ctx2d.fill();

      // Slow dignified dual-arc precision scanner
      ctx2d.save();
      ctx2d.rotate(reduced ? 0.35 : t * 0.22);
      ctx2d.strokeStyle = res.color;
      ctx2d.globalAlpha = pal.light ? 0.58 : 0.50;
      ctx2d.lineWidth = 1.2;
      for (let aIdx = 0; aIdx < 2; aIdx++) {
        const sA = aIdx * Math.PI + 0.38;
        const eA = sA + Math.PI * 0.42;
        ctx2d.beginPath();
        ctx2d.arc(0, 0, 18.5, sA, eA);
        ctx2d.stroke();
      }
      ctx2d.restore();

      // Crisp architectural hairline outer ring + 4 cardinal ticks
      ctx2d.strokeStyle = pal.wingStroke;
      ctx2d.globalAlpha = 0.65;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.arc(0, 0, 14.5, 0, Math.PI * 2);
      ctx2d.stroke();
      ctx2d.beginPath();
      ctx2d.moveTo(-20, 0); ctx2d.lineTo(-14.5, 0);
      ctx2d.moveTo(14.5, 0); ctx2d.lineTo(20, 0);
      ctx2d.moveTo(0, -17.5); ctx2d.lineTo(0, -14.5);
      ctx2d.moveTo(0, 14.5); ctx2d.lineTo(0, 17.5);
      ctx2d.stroke();
      ctx2d.globalAlpha = 1;

      // Precision Core Lens
      ctx2d.fillStyle = pal.coreBg;
      ctx2d.strokeStyle = res.color;
      ctx2d.lineWidth = 1.5;
      ctx2d.beginPath();
      ctx2d.arc(0, 0, 10, 0, Math.PI * 2);
      ctx2d.fill();
      ctx2d.stroke();

      // Razor-sharp directional chevron
      ctx2d.fillStyle = res.color;
      ctx2d.beginPath();
      if (res.dir > 0) {
        ctx2d.moveTo(0, -4.8); ctx2d.lineTo(4.1, 2.6); ctx2d.lineTo(0, 0.8); ctx2d.lineTo(-4.1, 2.6);
      } else if (res.dir < 0) {
        ctx2d.moveTo(0, 4.8); ctx2d.lineTo(4.1, -2.6); ctx2d.lineTo(0, -0.8); ctx2d.lineTo(-4.1, -2.6);
      } else {
        ctx2d.moveTo(0, -3.2); ctx2d.lineTo(3.2, 0); ctx2d.lineTo(0, 3.2); ctx2d.lineTo(-3.2, 0);
      }
      ctx2d.closePath();
      ctx2d.fill();
      ctx2d.restore();

      // 8. Glassmorphic Live Telemetry Price Capsule
      const pxText = `${model.cur}${fmtPriceVal(p, model.dec)}`;
      const subText = model.isSpecial
        ? (hasMa20 ? `偏离 ${biasMa20 >= 0 ? "+" : ""}${biasMa20.toFixed(1)}%` : "实时趋势")
        : `买盘 ${pw}/5 · ${hasBreak ? (gapBreak > 0 ? "距破+" + gapBreak.toFixed(1) + "%" : "已过线") : "实时追踪"}`;
      const minTagW = W < 380 ? 102 : 118;
      const maxTagW = Math.max(minTagW, rightEdge - (cx + 25) - 4);
      const tagW = clamp(Math.max(minTagW, pxText.length * 9.2 + 24), minTagW, maxTagW);
      const tagH = 36;
      const tagX = Math.max(cx + 24, Math.min(cx + 26, rightEdge - tagW - 4));
      const tagY = clamp(yCraft - 18, 26, H - 50);

      ctx2d.strokeStyle = pal.pillLeader;
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(cx + 20, yCraft);
      ctx2d.lineTo(tagX, tagY + 18);
      ctx2d.stroke();

      drawRoundedRect(tagX, tagY, tagW, tagH, 10);
      ctx2d.fillStyle = pal.pillBg;
      ctx2d.fill();
      ctx2d.strokeStyle = res.color;
      ctx2d.globalAlpha = pal.light ? 0.55 : 0.48;
      ctx2d.lineWidth = 1;
      ctx2d.stroke();
      ctx2d.globalAlpha = 1;

      // Precision left accent bar inside pill
      drawRoundedRect(tagX + 4, tagY + 6.5, 2.5, tagH - 13, 1.25);
      ctx2d.fillStyle = res.color;
      ctx2d.fill();

      ctx2d.textAlign = "left";
      ctx2d.fillStyle = pal.textPrimary;
      ctx2d.font = '700 13px "SF Mono", "JetBrains Mono", Menlo, monospace';
      ctx2d.fillText(pxText, tagX + 12, tagY + 16);

      ctx2d.fillStyle = pal.textSecondary;
      ctx2d.font = '500 9px "PingFang SC", "SF Mono", sans-serif';
      ctx2d.fillText(subText, tagX + 12, tagY + 29);
    }

    const inst = {
      rafId: null,
      io: null,
      ro: null,
      attrMo: null,
      bodyMo: null,
      cleanups: [],
      resume() { startLoop(); },
      updateLivePrice(nextPx, secid) {
        if (secid && model && model.secid && String(secid).trim() !== String(model.secid).trim()) return;
        const v = fin(nextPx);
        if (!Number.isFinite(v) || v <= 0) return;
        if (st.targetPrice === v) return;
        st.livePrice = v;
        model.price = v;
        model.dec = adaptiveDecimals(model.dec, v);
        st.targetPrice = v;
        lastDrawAt = 0;
        domain = computeDomain(model);
        syncUI();
        if (isReducedMotion()) drawFrame(performance.now());
        else startLoop();
      },
    };
    _activeInst = inst;

    function shouldAnimate() {
      if (_activeInst !== inst) return false;
      if (!canvas.isConnected) return false;
      if (typeof document !== "undefined" && document.hidden) return false;
      if (typeof document !== "undefined" && document.body && document.body.classList.contains("v980-landscape-chart")) return false;
      if (!st.visible) return false;
      return true;
    }

    function stopLoop() {
      if (inst.rafId !== null) {
        cancelAnimationFrame(inst.rafId);
        inst.rafId = null;
      }
    }

    let lastDrawAt = 0;
    function startLoop() {
      if (!shouldAnimate()) { stopLoop(); return; }
      if (isReducedMotion()) {
        stopLoop();
        drawFrame(performance.now());
        return;
      }
      if (inst.rafId !== null) return;
      let frames = 0;
      inst.rafId = requestAnimationFrame(function tick(now) {
        if (!shouldAnimate()) { inst.rafId = null; return; }
        inst.rafId = null;
        if (lastDrawAt && now - lastDrawAt < 31 && st.price !== st.targetPrice) {
          inst.rafId = requestAnimationFrame(tick);
          return;
        }
        lastDrawAt = now;
        if (Math.abs(st.targetPrice - st.price) <= 1e-4 || ++frames >= 10) st.price = st.targetPrice;
        drawFrame(now);
        if (st.price !== st.targetPrice) inst.rafId = requestAnimationFrame(tick);
      });
    }

    // Pro params quick jump/expand button + drawer toggle sync
    if (proBtn) {
      const proDrawer = typeof document !== "undefined" ? document.getElementById("hzIosProQuantCard") : null;
      const syncProBtnLabel = () => {
        const d = proDrawer || (typeof document !== "undefined" ? document.getElementById("hzIosProQuantCard") : null);
        proBtn.textContent = (d && d.open) ? "收起参数 ▴" : "专业参数 ▾";
      };
      const onProClick = () => {
        const drawer = proDrawer || document.getElementById("hzIosProQuantCard");
        if (drawer) {
          drawer.open = !drawer.open;
          syncProBtnLabel();
          if (drawer.open) {
            try { drawer.scrollIntoView({ behavior: isReducedMotion() ? "auto" : "smooth", block: "nearest" }); } catch (_) {}
          }
          triggerHaptic("selection");
        }
      };
      proBtn.addEventListener("click", onProClick);
      inst.cleanups.push(() => proBtn.removeEventListener("click", onProClick));
      if (proDrawer) {
        proDrawer.addEventListener("toggle", syncProBtnLabel);
        inst.cleanups.push(() => proDrawer.removeEventListener("toggle", syncProBtnLabel));
        syncProBtnLabel();
      }
    }

    // Power-saving IntersectionObserver + visibilitychange + theme attribute observer (attribute-only MO)
    if (typeof IntersectionObserver !== "undefined") {
      inst.io = new IntersectionObserver((entries) => {
        const ent = entries && entries[0];
        st.visible = ent ? Boolean(ent.isIntersecting) : true;
        if (st.visible) startLoop();
        else stopLoop();
      }, { threshold: 0.05 });
      inst.io.observe(card);
    }

    const onVisChange = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };
    document.addEventListener("visibilitychange", onVisChange);
    inst.cleanups.push(() => document.removeEventListener("visibilitychange", onVisChange));

    const refreshTheme = () => {
      pal = resolvePalette();
      syncUI();
      drawFrame(performance.now());
    };
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      inst.attrMo = new MutationObserver(refreshTheme);
      inst.attrMo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-v91-scheme", "data-color", "class"],
      });
      if (document.body) {
        let wasLandscape = document.body.classList.contains("v980-landscape-chart");
        inst.bodyMo = new MutationObserver(() => {
          const isLandscape = document.body.classList.contains("v980-landscape-chart");
          if (wasLandscape && !isLandscape) {
            startLoop();
          } else if (!wasLandscape && isLandscape) {
            stopLoop();
          }
          wasLandscape = isLandscape;
        });
        inst.bodyMo.observe(document.body, {
          attributes: true,
          attributeFilter: ["class"],
          subtree: false,
        });
      }
    }
    try {
      const mql = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
      if (mql && typeof mql.addEventListener === "function") {
        mql.addEventListener("change", refreshTheme);
        inst.cleanups.push(() => mql.removeEventListener("change", refreshTheme));
      }
    } catch (_) {}

    const onResize = () => { resize(); drawFrame(performance.now()); };
    if (typeof ResizeObserver !== "undefined") {
      inst.ro = new ResizeObserver(onResize);
      inst.ro.observe(card);
    } else {
      window.addEventListener("resize", onResize);
      inst.cleanups.push(() => window.removeEventListener("resize", onResize));
      const onSkinChanged = () => {
        try { syncUI(); drawFrame(performance.now()); } catch (_) {}
      };
      window.addEventListener("haozi:skin-changed", onSkinChanged);
      inst.cleanups.push(() => window.removeEventListener("haozi:skin-changed", onSkinChanged));
    }

    resize();
    syncUI();
    drawFrame(performance.now());
    startLoop();
    return inst;
  }

  function updateLivePrice(px, secid) {
    if (_activeInst && typeof _activeInst.updateLivePrice === "function") {
      _activeInst.updateLivePrice(px, secid);
    }
  }

  function resume() {
    if (_activeInst && typeof _activeInst.resume === "function") {
      _activeInst.resume();
    }
  }

  window.HaoziAltitudeGauge = Object.freeze({
    renderCardHtml,
    mount,
    updateLivePrice,
    resume,
    evaluateState,
    niceStep,
    buildModel,
    readThemePalette,
    destroy,
  });
})();


/* === v25.3.1: Unified iOS Problem Log Export & Settings Mount === */
(function () {
  "use strict";
  if (typeof window === "undefined" || window.HaoziIosDiagExport) return;

  function buildBundle() {
    const ringApi = window.HaoziDiagRing;
    const sum = (ringApi && typeof ringApi.summary === "function") ? ringApi.summary() : { total_events: 0, warn_count: 0, error_count: 0 };
    const logs = (ringApi && typeof ringApi.list === "function") ? ringApi.list(120) : [];
    const live = typeof window.__v1020GetLiveState === "function" ? window.__v1020GetLiveState() : {};
    const st = (live && live.settings && typeof live.settings === "object") ? live.settings : {};
    return {
      schema: "haozi_diag_log_v1",
      platform: "iOS",
      app_version: (window.HAOZI_VERSION && window.HAOZI_VERSION.full) || (window.HaoziChroma && window.HaoziChroma.VERSION) || "31.0.0",
      exported_at: new Date().toISOString(),
      privacy_note: "已自动隐藏持仓金额、密码与推送密钥，可放心发送排查",
      device_env: {
        user_agent: navigator.userAgent,
        viewport: `${window.innerWidth}x${window.innerHeight}`,
        dpr: window.devicePixelRatio || 1,
        online: navigator.onLine,
        scheme: (window.localStorage && window.localStorage.getItem("hz_v91_scheme")) || "",
        theme: (window.localStorage && window.localStorage.getItem("hz_theme")) || "",
        privacy_masked: Boolean(document.body && document.body.classList.contains("v960-privacy-masked")),
        has_native_bridge: Boolean(window.HaoziNative),
      },
      state_counts: {
        watchlist_count: Array.isArray(live.watchlist) ? live.watchlist.length : 0,
        holdings_count: Array.isArray(live.holdings) ? live.holdings.length : 0,
        alerts_count: Array.isArray(live.priceAlerts) ? live.priceAlerts.length : 0,
        has_pc_server: Boolean(st.pc_server_url),
        lan_auto_sync: st.lan_auto_sync !== false,
      },
      diag_summary: sum,
      diag_logs: logs,
    };
  }

  function buildText(b) {
    const s = b.diag_summary || {};
    const c = b.state_counts || {};
    const lines = [
      `【浩子搞钱助手 iPhone 问题摘要】`,
      `版本: v${b.app_version} | 导出时间: ${b.exported_at}`,
      `屏幕尺寸: ${b.device_env.viewport} | 网络在线: ${b.device_env.online ? "是" : "否"} | App 原生模式: ${b.device_env.has_native_bridge ? "是" : "否"}`,
      `数据计数: 自选 ${c.watchlist_count} / 持仓 ${c.holdings_count} / 预警 ${c.alerts_count} | 电脑自动同步: ${c.lan_auto_sync ? "开启" : "关闭"}`,
      `运行记录: ${s.total_events || 0} 条 (异常 ${s.error_count || 0} / 提示 ${s.warn_count || 0})`,
    ];
    const top = (b.diag_logs || []).slice(0, 10);
    if (top.length) {
      lines.push("最近日志:");
      for (const e of top) {
        const tsStr = e.last_ts ? new Date(e.last_ts).toISOString().slice(11, 19) : "";
        lines.push(`- ${tsStr} [${e.level}][${e.scope}/${e.code}] x${e.count} ${e.detail}`);
      }
    }
    return lines.join("\n");
  }

  function notify(msg) {
    if (typeof window.__haoziToast === "function") window.__haoziToast(msg);
    else if (typeof window.toast === "function") window.toast(msg);
  }

  async function exportFile() {
    const bundle = buildBundle();
    const txt = JSON.stringify(bundle, null, 2);
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const fname = `haozi_ios_diag_v${bundle.app_version}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
    if (window.HaoziNative && typeof window.HaoziNative.shareFile === "function") {
      const shareRes = await window.HaoziNative.shareFile(fname, txt);
      if (shareRes && shareRes.ok === false) {
        notify(shareRes.error || "导出问题日志失败，请重试");
      } else {
        notify(`已打开系统分享，导出 ${fname}`);
      }
    } else {
      const blob = new Blob([txt], { type: "application/json;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = fname;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      notify(`已导出 ${fname}`);
    }
    return fname;
  }

  async function copySummary() {
    const txt = buildText(buildBundle());
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(txt);
    } else {
      const ta = document.createElement("textarea");
      ta.value = txt;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    notify("已复制问题摘要，可直接粘贴排查");
    return txt;
  }

  function mount(container) {
    if (!container) return;
    const sum = (window.HaoziDiagRing && typeof window.HaoziDiagRing.summary === "function")
      ? window.HaoziDiagRing.summary()
      : { total_events: 0, error_count: 0 };
    container.innerHTML = `
      <div class="ios-set-hd">问题日志导出</div>
      <div class="ios-set-group">
        <div class="ios-set-row" style="padding:10px 12px;display:grid;gap:8px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span style="font-size:13px;font-weight:600;color:var(--text-primary)">已记录：<span id="v253SetDiagCnt">${sum.total_events || 0} 条（异常 ${sum.error_count || 0}）</span></span>
            <span style="font-size:11px;color:var(--text-muted)">已隐藏金额与密码</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="ios-btn sm primary" id="v253SetExportDiagBtn">导出问题日志</button>
            <button type="button" class="ios-btn sm" id="v253SetCopyDiagBtn">复制问题摘要</button>
            <button type="button" class="ios-btn sm" id="v253SetClearDiagBtn">清空日志</button>
          </div>
        </div>
      </div>
    `;
    const cntEl = container.querySelector("#v253SetDiagCnt");
    const expB = container.querySelector("#v253SetExportDiagBtn");
    const cpyB = container.querySelector("#v253SetCopyDiagBtn");
    const clrB = container.querySelector("#v253SetClearDiagBtn");
    if (expB) expB.onclick = async () => { expB.disabled = true; try { await exportFile(); } catch (e) { notify("导出失败：" + ((e && e.message) || e)); } finally { expB.disabled = false; } };
    if (cpyB) cpyB.onclick = async () => { cpyB.disabled = true; try { await copySummary(); } catch (e) { notify("复制失败：" + ((e && e.message) || e)); } finally { cpyB.disabled = false; } };
    if (clrB) clrB.onclick = () => {
      if (window.HaoziDiagRing && typeof window.HaoziDiagRing.clear === "function") window.HaoziDiagRing.clear();
      if (cntEl) cntEl.textContent = "0 条（异常 0）";
      notify("已清空问题日志");
    };
  }

  window.HaoziIosDiagExport = Object.freeze({ buildBundle, buildText, exportFile, copySummary, mount });
})();
