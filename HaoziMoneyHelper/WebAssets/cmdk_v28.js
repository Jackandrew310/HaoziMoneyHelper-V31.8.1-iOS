/* ============================================================================
 * @MODULE: cmdk_v28.js — Haozi Money Helper v28.0 Intelligent Command Palette
 * @RESPONSIBILITY:
 *   Global Cmd+K / Ctrl+K keyboard & touch command palette unifying Windows &
 *   iOS with:
 *     - Live /api/watchlist hydration + DOM fallback (real saved watchlist)
 *     - Full-market 5,000+ A-share/ETF live search via /api/search?q=...
 *     - Smart recent-5 stocks memory (hz_cmdk_recent)
 *     - Direct 6-digit code secid normalization
 *     - Dual-platform navigation, 10-skin switching, Dark/Light/OLED/CN-INTL
 *       sync, and live 60-state APCA contrast diagnostics.
 * @CONSTRAINTS:
 *   - Zero DOM-observer loops (Track 9 Build Gate compliant)
 *   - Zero external build dependencies (pure offline Vanilla JS)
 *   - Byte-identical across Windows (_internal/static/) and iOS (WebAssets/)
 * ============================================================================ */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.HaoziCmdK = factory();
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  var RECENT_KEY = "hz_cmdk_recent";
  var CORE_ETFS = [
    { code: "511260", name: "十年国债ETF", secid: "1.511260", tag: "防御国债" },
    { code: "518880", name: "黄金ETF",     secid: "1.518880", tag: "防御黄金" },
    { code: "510300", name: "沪深300ETF",  secid: "1.510300", tag: "宽基指数" },
    { code: "159915", name: "创业板ETF",   secid: "0.159915", tag: "成长宽基" }
  ];

  var SKIN_LIST = [
    { id: "obsidian_glass",   name: "黑曜琉璃",   en: "Obsidian Glass" },
    { id: "carbon_telemetry", name: "碳纤遥测",   en: "Carbon Telemetry" },
    { id: "titanium_synth",   name: "钛金合成",   en: "Titanium Synth" },
    { id: "neon_biosphere",   name: "霓虹生态",   en: "Neon Biosphere" },
    { id: "aurora_neural",    name: "极光神经",   en: "Aurora Neural" },
    { id: "cyber_monolith",   name: "赛博巨石",   en: "Cyber Monolith" },
    { id: "graphite_amber",   name: "石墨琥珀",   en: "Graphite Amber" },
    { id: "midnight_indigo",  name: "午夜靛蓝",   en: "Midnight Indigo" },
    { id: "nordic_frost",     name: "北欧冰霜",   en: "Nordic Frost" },
    { id: "nothing_mono",     name: "极简黑白",   en: "Nothing Mono" }
  ];

  var _overlay = null;
  var _input = null;
  var _list = null;
  var _isOpen = false;
  var _activeIdx = 0;
  var _filtered = [];
  var _lastFocus = null;

  // Live backend hydration & full-market search state
  var _liveWatchlist = [];
  var _liveWatchlistTs = 0;
  var _remoteResults = [];
  var _remoteQuery = "";
  var _searchTimer = null;
  var _searchAbort = null;

  /**
   * Normalizes a 6-digit A-share / ETF code into EastMoney secid ("1.600519", "0.300750").
   */
  function toSecid(raw) {
    var s = String(raw || "").trim();
    if (/^[01]\.\d{6}$/.test(s)) return s;
    var m = s.match(/(\d{6})/);
    if (!m) return "";
    var code = m[1];
    var isSh = code.charAt(0) === "6" || code.charAt(0) === "5" || code.indexOf("900") === 0;
    return (isSh ? "1." : "0.") + code;
  }

  function escHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function clickSelector(sel) {
    if (typeof document === "undefined") return false;
    var el = document.querySelector(sel);
    if (el && typeof el.click === "function") {
      el.click();
      return true;
    }
    return false;
  }

  function readRecentStocks() {
    if (typeof localStorage === "undefined") return [];
    try {
      var raw = localStorage.getItem(RECENT_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.slice(0, 5) : [];
    } catch (_) {
      return [];
    }
  }

  function recordRecentStock(secid, name) {
    var norm = toSecid(secid);
    if (!norm || typeof localStorage === "undefined") return;
    var code = norm.split(".")[1] || norm;
    var label = String(name || "").trim() || code;
    var list = readRecentStocks().filter(function (x) { return x && x.secid !== norm; });
    list.unshift({ secid: norm, code: code, name: label });
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 5))); } catch (_) {}
  }

  function openStock(secid, name) {
    var norm = toSecid(secid);
    if (!norm || typeof window === "undefined") return false;
    recordRecentStock(norm, name);
    if (typeof window.__haoziSelectSymbol === "function") {
      clickSelector('button[data-page="analysis"]');
      window.__haoziSelectSymbol(norm);
      return true;
    }
    if (typeof window.__haoziOpenStockInQuote === "function") {
      window.__haoziOpenStockInQuote(norm);
      return true;
    }
    if (typeof window.__haoziSelectStock === "function") {
      clickSelector('#iosTabbar button[data-tab="quote"]');
      window.__haoziSelectStock(norm);
      return true;
    }
    return false;
  }

  function switchThemeMode(target) {
    if (typeof document === "undefined") return;
    var de = document.documentElement;
    var cur = de.getAttribute("data-theme") === "light" ? "light" : "dark";
    var next = target || (cur === "light" ? "dark" : "light");
    if (typeof window.__hzAppBridge === "object" && window.__hzAppBridge && typeof window.__hzAppBridge.applyTheme === "function") {
      window.__hzAppBridge.applyTheme(next, true, true);
    } else if (typeof window.applyTheme === "function") {
      window.applyTheme(next, true, true);
    } else {
      de.setAttribute("data-theme", next);
      try { localStorage.setItem("hz_theme", next); } catch (_) {}
      if (typeof window.__haoziSyncThemeState === "function") window.__haoziSyncThemeState(next);
    }
    if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") {
      window.HaoziChroma.syncFromDom(true);
    }
  }

  function toggleOledMode() {
    if (typeof document === "undefined") return;
    if (typeof window.__v1020ToggleOledBlack === "function") {
      var isOn = document.documentElement.classList.contains("v1020-oled-black");
      window.__v1020ToggleOledBlack(!isOn);
    } else if (!clickSelector("#v91OledToggleBtn")) {
      var next = !document.documentElement.classList.contains("v1020-oled-black");
      document.documentElement.classList.toggle("v1020-oled-black", next);
      document.documentElement.setAttribute("data-oled", next ? "1" : "0");
    }
    if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") {
      window.HaoziChroma.syncFromDom(true);
    }
  }

  function toggleColorMode() {
    if (typeof document === "undefined") return;
    if (clickSelector("#colorModeBtn")) {
      if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") {
        setTimeout(function () { window.HaoziChroma.syncFromDom(true); }, 0);
      }
      return;
    }
    var de = document.documentElement;
    var cur = de.getAttribute("data-color") || de.getAttribute("data-color-mode") || "cn";
    var next = cur === "intl" ? "cn" : "intl";
    de.setAttribute("data-color", next);
    de.setAttribute("data-color-mode", next);
    try {
      localStorage.setItem("hz_color", next);
      localStorage.setItem("hz_color_mode", next);
      localStorage.setItem("tp.colorMode", next);
    } catch (_) {}
    if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") {
      window.HaoziChroma.syncFromDom(true);
    }
    if (typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event("lens-palette"));
    }
  }

  function applySkinById(skinId) {
    if (typeof window !== "undefined") {
      if (typeof window.applyV91Scheme === "function") {
        window.applyV91Scheme(skinId, false);
      } else if (typeof window.__hzApplyIosSkin === "function") {
        window.__hzApplyIosSkin(skinId);
      } else if (typeof document !== "undefined") {
        document.documentElement.setAttribute("data-v91-scheme", skinId);
        try { localStorage.setItem("hz_v91_scheme", skinId); } catch (_) {}
      }
      if (window.HaoziChroma && typeof window.HaoziChroma.syncFromDom === "function") {
        window.HaoziChroma.syncFromDom(true);
      }
    }
  }

  function normalizeStockList(arr) {
    var out = [];
    var seen = {};
    if (!Array.isArray(arr)) return out;
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i];
      var secid = toSecid(typeof it === "string" ? it : (it && (it.secid || it.code || it.symbol)));
      if (!secid || seen[secid]) continue;
      seen[secid] = true;
      var code = secid.split(".")[1] || secid;
      var name = (it && typeof it === "object" && (it.name || it.title)) ? String(it.name || it.title) : code;
      var tag = (it && typeof it === "object" && (it.market || it.board || it.sector)) ? String(it.market || it.board || it.sector) : "";
      out.push({ code: code, name: name, secid: secid, tag: tag });
    }
    return out;
  }

  function readWatchlistItems() {
    var combined = [];
    var seen = {};
    function pushItem(it) {
      if (!it || !it.secid || seen[it.secid]) return;
      seen[it.secid] = true;
      combined.push(it);
    }

    // 1. Live hydrated /api/watchlist items (authoritative on both Win & iOS)
    for (var a = 0; a < _liveWatchlist.length; a++) pushItem(_liveWatchlist[a]);

    // 2. Fallback: localStorage keys if present
    if (typeof localStorage !== "undefined") {
      var keys = ["hz_watchlist", "haozi_watchlist", "ios_watchlist", "watchlist"];
      for (var k = 0; k < keys.length; k++) {
        try {
          var raw = localStorage.getItem(keys[k]);
          if (!raw) continue;
          var parsed = JSON.parse(raw);
          var arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : []);
          var norm = normalizeStockList(arr);
          for (var i = 0; i < norm.length; i++) pushItem(norm[i]);
        } catch (_) {}
      }
    }

    // 3. Fallback: live DOM watchlist nodes ([data-secid])
    if (combined.length === 0 && typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      try {
        var nodes = document.querySelectorAll("[data-secid]");
        for (var n = 0; n < nodes.length && combined.length < 40; n++) {
          var sid = toSecid(nodes[n].getAttribute("data-secid"));
          if (!sid || seen[sid]) continue;
          var nameEl = nodes[n].querySelector(".wl-name, .wgc-name, .lr-name, .name");
          var nm = nameEl ? String(nameEl.textContent || "").trim() : "";
          pushItem({ secid: sid, code: sid.split(".")[1] || sid, name: nm || (sid.split(".")[1] || sid), tag: "" });
        }
      } catch (_) {}
    }

    return combined;
  }

  function hydrateWatchlistFromApi() {
    if (typeof fetch !== "function") return;
    var now = Date.now();
    if (_liveWatchlist.length > 0 && now - _liveWatchlistTs < 15000) return;
    fetch("/api/watchlist", { method: "GET", headers: { Accept: "application/json" } })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data) return;
        var arr = Array.isArray(data) ? data : (data.items || data.watchlist || data.data || []);
        var norm = normalizeStockList(arr);
        if (norm.length > 0) {
          _liveWatchlist = norm;
          _liveWatchlistTs = Date.now();
          if (_isOpen && _input) renderList(_input.value);
        }
      })
      .catch(function () {});
  }

  function scheduleRemoteSearch(query) {
    clearTimeout(_searchTimer);
    if (_searchAbort && typeof _searchAbort.abort === "function") {
      try { _searchAbort.abort(); } catch (_) {}
      _searchAbort = null;
    }
    var q = String(query || "").trim();
    if (q.length < 2 || typeof fetch !== "function") {
      _remoteResults = [];
      _remoteQuery = "";
      return;
    }
    _searchTimer = setTimeout(function () {
      var ctrl = typeof AbortController === "function" ? new AbortController() : null;
      _searchAbort = ctrl;
      var opts = { method: "GET", headers: { Accept: "application/json" } };
      if (ctrl) opts.signal = ctrl.signal;
      fetch("/api/search?q=" + encodeURIComponent(q), opts)
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || !_isOpen || !_input || String(_input.value || "").trim() !== q) return;
          var arr = Array.isArray(data) ? data : (data.items || data.results || []);
          _remoteResults = normalizeStockList(arr).slice(0, 8);
          _remoteQuery = q;
          renderList(q);
        })
        .catch(function () {});
    }, 160);
  }

  function showToast(msg) {
    if (typeof document === "undefined" || !document.body) return;
    var el = document.getElementById("hzCmdkToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "hzCmdkToast";
      el.className = "hz-cmdk-toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    el.textContent = String(msg || "");
    el.classList.add("is-show");
    clearTimeout(el.__t);
    el.__t = setTimeout(function () { el.classList.remove("is-show"); }, 3600);
  }

  function runApcaDiagnostic() {
    if (typeof window === "undefined" || !window.HaoziChroma || typeof window.HaoziChroma.auditAllSkins !== "function") {
      showToast("OKLCH 引擎未加载");
      return null;
    }
    var rep = window.HaoziChroma.auditAllSkins();
    var msg = rep.ok
      ? ("APCA 门禁全部通过：" + rep.passed + "/" + rep.total + " 种皮肤与明暗组合达标")
      : ("APCA 检出 " + rep.failed + " 项未达标（共 " + rep.total + " 项）");
    showToast(msg);
    return rep;
  }

  function buildCommands(query) {
    var cmds = [];
    var q = String(query || "").trim();
    var seenStock = {};

    // 1. Direct 6-digit A-share / ETF instant jump
    var codeMatch = q.match(/^([01]\.)?(\d{6})$/);
    if (codeMatch) {
      var normSecid = toSecid(q);
      var pureCode = codeMatch[2];
      seenStock[normSecid] = true;
      cmds.push({
        id: "stock:direct:" + normSecid,
        group: "直达行情",
        title: "查看 " + pureCode + " K线与筹码峰",
        sub: "标的代码 " + normSecid + " · 按 Enter 立即跳转",
        kbd: "Enter",
        keywords: pureCode + " " + normSecid + " stock kline",
        run: function () { openStock(normSecid, pureCode); }
      });
    }

    // 2. Full-market live /api/search results when user typed a stock name/keyword
    if (q && _remoteQuery === q && _remoteResults.length > 0) {
      for (var r = 0; r < _remoteResults.length; r++) {
        (function (item) {
          if (seenStock[item.secid]) return;
          seenStock[item.secid] = true;
          cmds.push({
            id: "remote:" + item.secid,
            group: "全市场匹配",
            title: item.name + " (" + item.code + ")",
            sub: (item.tag ? item.tag + " · " : "") + "点击跳转 K 线与 CYQ 筹码峰",
            kbd: item.code,
            keywords: q + " " + item.code + " " + item.name + " " + item.secid,
            run: function () { openStock(item.secid, item.name); }
          });
        })(_remoteResults[r]);
      }
    }

    // 3. Recent opened stocks (shown at top when query is empty)
    if (!q) {
      var recents = readRecentStocks();
      for (var rc = 0; rc < recents.length; rc++) {
        (function (item) {
          if (!item || !item.secid || seenStock[item.secid]) return;
          seenStock[item.secid] = true;
          cmds.push({
            id: "recent:" + item.secid,
            group: "最近查看",
            title: item.name + " (" + item.code + ")",
            sub: "最近打开 · 立即回到 K 线与筹码峰",
            kbd: item.code,
            keywords: item.code + " " + item.name + " " + item.secid + " 最近",
            run: function () { openStock(item.secid, item.name); }
          });
        })(recents[rc]);
      }
    }

    // 4. Navigation commands (Windows & iOS unified)
    cmds.push(
      {
        id: "nav:quote",
        group: "页面导航",
        title: "行情与自选股",
        sub: "查看 K 线、CYQ 筹码峰与自选股列表",
        kbd: "行情",
        keywords: "quote analysis market 行情 自选 k线 筹码",
        run: function () { clickSelector('button[data-page="analysis"]') || clickSelector('#iosTabbar button[data-tab="quote"]'); }
      },
      {
        id: "nav:today",
        group: "页面导航",
        title: "今日建议 / 决策中心",
        sub: "U1 双核今日交易决策与信号闸门",
        kbd: "决策",
        keywords: "today autopilot pool 今日 决策 建议 漏斗",
        run: function () { clickSelector('button[data-page="autopilot"]') || clickSelector('button[data-hub-page="autopilot"]') || clickSelector('#iosTabbar button[data-tab="pool"]'); }
      },
      {
        id: "nav:pool",
        group: "页面导航",
        title: "选股漏斗",
        sub: "全市场 4 层筛选漏斗与候选池",
        kbd: "漏斗",
        keywords: "pool funnel 选股 漏斗 候选",
        run: function () { clickSelector('button[data-hub-page="pool"]') || clickSelector('#iosTabbar button[data-tab="pool"]'); }
      },
      {
        id: "nav:aisim",
        group: "页面导航",
        title: "模拟演练",
        sub: "20 万模拟组合与策略回演",
        kbd: "模拟",
        keywords: "sim aisim 模拟 演练 回测",
        run: function () {
          if (typeof window.__haoziSwitchIosTodaySim === "function") {
            window.__haoziSwitchIosTodaySim("sim");
          } else {
            clickSelector('button[data-hub-page="aisim"]') || clickSelector('button[data-page="autopilot"]');
          }
        }
      },
      {
        id: "nav:monitor",
        group: "页面导航",
        title: "我的持仓 / 实盘监控",
        sub: "持仓盈亏、4 槽风控与止损预警",
        kbd: "持仓",
        keywords: "monitor portfolio 持仓 实盘 监控 盯盘",
        run: function () { clickSelector('button[data-page="monitor"]') || clickSelector('#iosTabbar button[data-tab="monitor"]'); }
      }
    );

    // 5. Appearance & mode commands
    cmds.push(
      {
        id: "ui:toggle-theme",
        group: "外观与色彩",
        title: "切换深色 / 浅色模式",
        sub: "同步触发 OKLCH 色阶与 APCA 对比度门禁",
        kbd: "Theme",
        keywords: "theme dark light 主题 深色 浅色 明暗",
        run: function () { switchThemeMode(); }
      },
      {
        id: "ui:toggle-oled",
        group: "外观与色彩",
        title: "切换 OLED 纯黑模式",
        sub: "暗色模式下启用 #000000 纯黑背景",
        kbd: "OLED",
        keywords: "oled black 纯黑 省电 暗黑",
        run: function () { toggleOledMode(); }
      },
      {
        id: "ui:toggle-color",
        group: "外观与色彩",
        title: "切换红涨绿跌 / 绿涨红跌",
        sub: "切换 A 股红涨与国际绿涨语义（含 CYQ 筹码峰）",
        kbd: "CN/INTL",
        keywords: "color cn intl 红涨 绿涨 国际 涨跌色",
        run: function () { toggleColorMode(); }
      },
      {
        id: "ui:apca-audit",
        group: "外观与色彩",
        title: "检测 4 套皮肤对比度健康度",
        sub: "实时校验 60 种皮肤/明暗/OLED 组合的可读性门禁",
        kbd: "APCA",
        keywords: "apca contrast oklch 对比度 体检 健康 可读性",
        run: function () { runApcaDiagnostic(); }
      }
    );

    // 6. Live watchlist items + core defensive/index ETFs
    var wl = readWatchlistItems();
    for (var w = 0; w < wl.length; w++) {
      (function (item) {
        if (seenStock[item.secid]) return;
        seenStock[item.secid] = true;
        cmds.push({
          id: "wl:" + item.secid,
          group: "自选与核心标的",
          title: item.name + " (" + item.code + ")",
          sub: "我的自选 · 跳转 K 线与 CYQ 筹码峰",
          kbd: item.code,
          keywords: item.code + " " + item.name + " " + item.secid + " 自选",
          run: function () { openStock(item.secid, item.name); }
        });
      })(wl[w]);
    }
    for (var e = 0; e < CORE_ETFS.length; e++) {
      (function (etf) {
        if (seenStock[etf.secid]) return;
        seenStock[etf.secid] = true;
        cmds.push({
          id: "etf:" + etf.secid,
          group: "自选与核心标的",
          title: etf.name + " (" + etf.code + ")",
          sub: etf.tag + " · " + etf.secid,
          kbd: etf.code,
          keywords: etf.code + " " + etf.name + " " + etf.tag + " etf",
          run: function () { openStock(etf.secid, etf.name); }
        });
      })(CORE_ETFS[e]);
    }

    // 7. All 10 flagship skins
    for (var s = 0; s < SKIN_LIST.length; s++) {
      (function (sk) {
        cmds.push({
          id: "skin:" + sk.id,
          group: "精选皮肤（4 套）",
          title: "皮肤：" + sk.name,
          sub: sk.en + " · OKLCH 感知色阶",
          kbd: "Skin",
          keywords: "skin 皮肤 " + sk.id + " " + sk.name + " " + sk.en,
          run: function () { applySkinById(sk.id); }
        });
      })(SKIN_LIST[s]);
    }

    return cmds;
  }

  function filterCommands(query) {
    var all = buildCommands(query);
    var q = String(query || "").trim().toLowerCase();
    if (!q) return all;
    var terms = q.split(/\s+/).filter(Boolean);
    return all.filter(function (cmd) {
      var hay = (cmd.title + " " + cmd.sub + " " + cmd.group + " " + cmd.keywords).toLowerCase();
      for (var i = 0; i < terms.length; i++) {
        if (hay.indexOf(terms[i]) === -1) return false;
      }
      return true;
    });
  }

  function ensureDom() {
    if (_overlay || typeof document === "undefined" || !document.body) return;
    var el = document.createElement("div");
    el.id = "hzCmdkOverlay";
    el.className = "hz-cmdk-overlay";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", "全局快捷命令面板");
    el.innerHTML =
      '<div class="hz-cmdk-dialog">' +
      '  <div class="hz-cmdk-head">' +
      '    <svg class="hz-cmdk-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
      '      <circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>' +
      '    </svg>' +
      '    <input type="text" class="hz-cmdk-input" id="hzCmdkInput" autocomplete="off" spellcheck="false" placeholder="输入股票名称、6 位代码、页面或皮肤..." aria-label="搜索命令或股票">' +
      '    <button type="button" class="hz-cmdk-esc" id="hzCmdkEscBtn" aria-label="关闭命令面板">ESC</button>' +
      '  </div>' +
      '  <div class="hz-cmdk-list" id="hzCmdkList" role="listbox" aria-label="命令结果"></div>' +
      '  <div class="hz-cmdk-foot">' +
      '    <div class="hz-cmdk-hints"><span>↑↓ 选择</span><span>↵ 执行</span><span>Esc 关闭</span></div>' +
      '    <span>浩子搞钱助手 · 全市场直达</span>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(el);
    _overlay = el;
    _input = el.querySelector("#hzCmdkInput");
    _list = el.querySelector("#hzCmdkList");

    el.addEventListener("click", function (ev) {
      if (ev.target === _overlay) close();
    });
    var escBtn = el.querySelector("#hzCmdkEscBtn");
    if (escBtn) escBtn.addEventListener("click", close);

    _input.addEventListener("input", function () {
      _activeIdx = 0;
      renderList(_input.value);
      scheduleRemoteSearch(_input.value);
    });
    _input.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (_filtered.length > 0) {
          _activeIdx = (_activeIdx + 1) % _filtered.length;
          updateActiveDom();
        }
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        if (_filtered.length > 0) {
          _activeIdx = (_activeIdx - 1 + _filtered.length) % _filtered.length;
          updateActiveDom();
        }
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        executeAt(_activeIdx);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        close();
      }
    });
  }

  function updateActiveDom() {
    if (!_list) return;
    var items = _list.querySelectorAll(".hz-cmdk-item");
    for (var i = 0; i < items.length; i++) {
      var active = i === _activeIdx;
      items[i].classList.toggle("is-active", active);
      items[i].setAttribute("aria-selected", active ? "true" : "false");
      if (active && typeof items[i].scrollIntoView === "function") {
        items[i].scrollIntoView({ block: "nearest" });
      }
    }
  }

  function executeAt(idx) {
    var cmd = _filtered[idx];
    if (!cmd) return;
    close();
    try { cmd.run(); } catch (_) {}
  }

  function renderList(query) {
    if (!_list) return;
    _filtered = filterCommands(query);
    if (_filtered.length === 0) {
      _list.innerHTML = '<div class="hz-cmdk-empty">正在检索或暂无匹配项，可直接输入 6 位代码直达行情</div>';
      return;
    }
    var html = [];
    var lastGroup = "";
    for (var i = 0; i < _filtered.length; i++) {
      var c = _filtered[i];
      if (c.group !== lastGroup) {
        lastGroup = c.group;
        html.push('<div class="hz-cmdk-group">' + escHtml(c.group) + "</div>");
      }
      var act = i === _activeIdx;
      html.push(
        '<button type="button" class="hz-cmdk-item' + (act ? " is-active" : "") + '" role="option" aria-selected="' + (act ? "true" : "false") + '" data-cmdk-idx="' + i + '">' +
        '  <span class="hz-cmdk-item-main">' +
        '    <span class="hz-cmdk-item-title">' + escHtml(c.title) + "</span>" +
        '    <span class="hz-cmdk-item-sub">' + escHtml(c.sub) + "</span>" +
        "  </span>" +
        '  <span class="hz-cmdk-kbd">' + escHtml(c.kbd) + "</span>" +
        "</button>"
      );
    }
    _list.innerHTML = html.join("");
    var btns = _list.querySelectorAll(".hz-cmdk-item");
    for (var j = 0; j < btns.length; j++) {
      (function (idx) {
        btns[idx].addEventListener("mouseenter", function () {
          _activeIdx = idx;
          updateActiveDom();
        });
        btns[idx].addEventListener("click", function () {
          executeAt(idx);
        });
      })(j);
    }
  }

  function open(initialQuery) {
    ensureDom();
    if (!_overlay) return;
    _lastFocus = typeof document !== "undefined" ? document.activeElement : null;
    _isOpen = true;
    _activeIdx = 0;
    _remoteResults = [];
    _remoteQuery = "";
    _overlay.classList.add("is-open");
    hydrateWatchlistFromApi();
    if (_input) {
      _input.value = typeof initialQuery === "string" ? initialQuery : "";
      renderList(_input.value);
      if (_input.value.trim().length >= 2) scheduleRemoteSearch(_input.value);
      setTimeout(function () { try { _input.focus(); } catch (_) {} }, 10);
    }
  }

  function close() {
    if (!_overlay || !_isOpen) return;
    _isOpen = false;
    clearTimeout(_searchTimer);
    if (_searchAbort && typeof _searchAbort.abort === "function") {
      try { _searchAbort.abort(); } catch (_) {}
      _searchAbort = null;
    }
    _overlay.classList.remove("is-open");
    if (_lastFocus && typeof _lastFocus.focus === "function") {
      try { _lastFocus.focus(); } catch (_) {}
    }
    _lastFocus = null;
  }

  function toggle() {
    if (_isOpen) close();
    else open();
  }

  if (typeof window !== "undefined" && typeof document !== "undefined") {
    document.addEventListener("keydown", function (ev) {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && String(ev.key || "").toLowerCase() === "k") {
        ev.preventDefault();
        toggle();
      } else if (_isOpen && ev.key === "Escape") {
        ev.preventDefault();
        close();
      }
    });
    // Platform-smart shortcut badge on Windows sidebar trigger (⌘K on macOS, Ctrl K on Win/Linux)
    if (typeof window.addEventListener === "function") window.addEventListener("DOMContentLoaded", function () {
      var kbd = document.querySelector("#hzCmdkTriggerBtn kbd");
      if (kbd && typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "")) {
        kbd.textContent = "⌘K";
      }
    });
  }

  return {
    VERSION: "28.0.0-p4",
    open: open,
    close: close,
    toggle: toggle,
    isOpen: function () { return _isOpen; },
    toSecid: toSecid,
    search: filterCommands,
    getCommands: function () { return buildCommands(""); },
    runApcaDiagnostic: runApcaDiagnostic,
    hydrateWatchlistFromApi: hydrateWatchlistFromApi,
    readRecentStocks: readRecentStocks
  };
});
