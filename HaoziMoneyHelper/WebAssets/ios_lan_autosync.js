/* ============================================================================
 * @MODULE: ios_lan_autosync.js — Haozi Money Helper v25.3.1 局域网自动发现与双端同步引擎
 * @RESPONSIBILITY:
 *   1. 通过原生 Bonjour 发现与局域网探活（discoverOrVerifyPeer）自动连接桌面端主机。
 *   2. 执行 200 只/块可断点续传的 Base Pack 同步（Mode A）及增量自选股/排序静默合并。
 *   3. 携带局域网安全校验头与防打扰抽屉确认，避免输入/拖拽过程中弹窗中断操作。
 * @DO_NOT_DELETE:
 *   - CHUNK_LIM = 200 分块断点续传（hz_v25_sync_cursor_v2）是防止 WKWebView 解析大包 OOM 崩溃的关键防线，
 *     严禁改回单次全量拉取。
 *   - Bonjour 发现冷却节流（75s）与主机绑定校验不可移除，避免局域网广播风暴。
 *   - 与桌面端 /api/lan/* 协议及 CSRF/来源校验策略保持对齐。
 *   - Build Gate 红线：严禁使用全局子树监听。
 * @TROUBLESHOOTING:
 *   - 手机搜不到电脑端：确认 iOS 本地网络权限已开启，检查 HaoziNative.discoverLanPeers 返回值。
 *   - 全量同步中途闪退或卡死：检查 CHUNK_LIM 是否仍为 200 及 hz_v25_sync_cursor_v2 续传游标。
 *   - 电脑端拒绝同步请求：核查桌面端局域网绑定 IP、端口与 CSRF/Origin 校验日志。
 * ============================================================================ */
/* 浩子搞钱助手 v25.3.1 — iOS 局域网自动发现与双端自选股自动同步引擎
 * 策略：
 * 1. 自动发现：启动/回前台/断线重连时自动检测已保存电脑或 Bonjour+/24 局域网秒扫。
 * 2. 排序静默同步：双端自选顺序（含置顶）基于时间戳自动静默同步，零弹窗、不丢单侧标的。
 * 3. 增删弹窗确认：基于上次已同步基线精准区分「电脑新增/电脑删减/手机新增/手机删减」；
 *    电脑端变动在手机端弹出非打扰确认抽屉，手机端变动推送提议到电脑端弹窗确认。
 * 4. 人性化防打扰：输入/拖拽/已有弹窗时不打断；点击「暂不同步」记住指纹不再反复弹窗。
 */
(function () {
  "use strict";

  const LS_BASELINE_KEY = "hz_v2010_lan_baseline_v1";
  const LS_DISMISSED_KEY = "hz_v2010_lan_dismissed_v1";
  const LS_ENABLED_KEY = "hz_v2010_lan_auto_sync";
  const LS_LAST_SYNC_KEY = "hz_v2420_lan_last_sync_v1";
  const LOCAL_SYNC_SCHEMA = 2700;
  const MIN_COMPAT_PEER_SCHEMA = 2500;
  const LOCAL_APP_VERSION = (typeof window !== "undefined" && window.HAOZI_VERSION && window.HAOZI_VERSION.full) || "31.0.0";

  function parseVerTuple(v) {
    const m = String(v || "").match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
    return m ? [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0] : [0, 0, 0];
  }
  function isPeerVersionCompatible(verStr, schemaNum) {
    const s = Number(schemaNum || 0);
    if (s > 0) return s >= MIN_COMPAT_PEER_SCHEMA;
    const [maj, min] = parseVerTuple(verStr);
    if (maj > 25) return true;
    if (maj === 25 && min >= 3) return true;
    return false;
  }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normSecid(item) {
    if (!item) return "";
    if (typeof item === "string") return item.trim();
    return String(item.secid || item.code || "").trim();
  }

  function dedupKey(raw) {
    const s = String(raw || "").trim().toUpperCase();
    if (!s) return "";
    if (/^[01]\.\d{6}$/.test(s)) return s;
    if (/^(?:116|124|128)\.\d{1,5}$/.test(s)) {
      const p = s.split(".");
      return (p[0] === "124" ? "124." : "116.") + p[1].padStart(5, "0");
    }
    if (/^HK\d{1,5}$/.test(s)) return "116." + s.slice(2).padStart(5, "0");
    if (/^\d{5}$/.test(s)) return "116." + s;
    if (/^(?:105|106|107|US)\.[A-Z][A-Z0-9._-]{0,15}$/.test(s)) {
      const sym = s.slice(s.indexOf(".") + 1).replace(/\.US$/, "");
      return "US." + sym;
    }
    if (/^CRYPTO\.[A-Z0-9_-]{2,16}$/.test(s)) return s;
    const m = s.match(/^(SH|SZ|BJ)?(\d{6})$/);
    if (m) {
      if (m[1] === "SH") return "1." + m[2];
      if (m[1] === "SZ" || m[1] === "BJ") return "0." + m[2];
      return (m[2].startsWith("6") || m[2].startsWith("5") || m[2].startsWith("11") || m[2].startsWith("900") || m[2].startsWith("930") ? "1." : "0.") + m[2];
    }
    if (/^[A-Z][A-Z0-9._-]{0,15}\.US$/.test(s)) return "US." + s.slice(0, -3);
    if (/^[A-Z][A-Z0-9._-]{0,15}$/.test(s)) return "US." + s;
    return s;
  }

  function readJsonLS(key, fallback) {
    try {
      const raw = window.localStorage && window.localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writeJsonLS(key, val) {
    try {
      if (window.localStorage) window.localStorage.setItem(key, JSON.stringify(val));
    } catch (_) {}
  }

  function resolvePeerKey(peerId, fallbackUrl) {
    const raw = String(peerId || "").trim();
    if (raw && raw !== "电脑端" && raw !== "PC" && raw !== "localhost") {
      return "peer:" + raw.toLowerCase();
    }
    return String(fallbackUrl || "").trim();
  }

  function getBaseline(peerKey, legacyPcBase) {
    const all = readJsonLS(LS_BASELINE_KEY, {});
    let arr = Array.isArray(all[peerKey]) ? all[peerKey] : null;
    if (!arr && legacyPcBase && legacyPcBase !== peerKey && Array.isArray(all[legacyPcBase])) {
      arr = all[legacyPcBase];
      if (peerKey) {
        all[peerKey] = arr;
        writeJsonLS(LS_BASELINE_KEY, all);
      }
    }
    return (arr || []).map((x) => dedupKey(x)).filter(Boolean);
  }

  function saveBaseline(peerKey, itemsOrSecids) {
    if (!peerKey) return;
    const all = readJsonLS(LS_BASELINE_KEY, {});
    const keys = [];
    const seen = new Set();
    for (const it of (itemsOrSecids || [])) {
      const k = dedupKey(normSecid(it));
      if (k && !seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
    all[peerKey] = keys;
    writeJsonLS(LS_BASELINE_KEY, all);
  }

  function getDismissedSet(peerKey, legacyPcBase) {
    const all = readJsonLS(LS_DISMISSED_KEY, {});
    let arr = Array.isArray(all[peerKey]) ? all[peerKey] : null;
    if (!arr && legacyPcBase && legacyPcBase !== peerKey && Array.isArray(all[legacyPcBase])) {
      arr = all[legacyPcBase];
      if (peerKey) {
        all[peerKey] = arr;
        writeJsonLS(LS_DISMISSED_KEY, all);
      }
    }
    return new Set(arr || []);
  }

  function addDismissedFp(peerKey, fp) {
    if (!peerKey || !fp) return;
    const all = readJsonLS(LS_DISMISSED_KEY, {});
    const arr = Array.isArray(all[peerKey]) ? all[peerKey] : [];
    if (!arr.includes(fp)) arr.push(fp);
    all[peerKey] = arr.slice(-40);
    writeJsonLS(LS_DISMISSED_KEY, all);
  }

  const TOMB_KEY = "haozi_v2022_ios_wl_tombstones";
  const SKIN_META_KEY = "hz_v2022_skin_meta";
  const SKIN_PROMPT_DISMISS_KEY = "hz_v2022_skin_prompt_dismiss";

  function getIosTombstones() {
    const raw = readJsonLS(TOMB_KEY, {});
    const now = Date.now();
    const cutoff = now - 30 * 86400 * 1000;
    const out = {};
    if (raw && typeof raw === "object") {
      Object.keys(raw).forEach((k) => {
        const ts = Number(raw[k] || 0);
        if (ts >= cutoff) out[k] = ts;
      });
    }
    return out;
  }

  function recordIosTombstone(secid) {
    const k = dedupKey(normSecid(secid));
    if (!k) return;
    const map = getIosTombstones();
    map[k] = Date.now();
    writeJsonLS(TOMB_KEY, map);
  }

  function clearIosTombstone(secid) {
    const k = dedupKey(normSecid(secid));
    if (!k) return;
    const map = getIosTombstones();
    if (Object.prototype.hasOwnProperty.call(map, k)) {
      delete map[k];
      writeJsonLS(TOMB_KEY, map);
    }
  }

  function getLocalSkinMeta() {
    const curScheme = (typeof localStorage !== "undefined" && window.localStorage.getItem("hz_v91_scheme")) || "obsidian_glass";
    const liveTheme = (typeof localStorage !== "undefined" && window.localStorage.getItem("hz_theme")) || "";
    const curTheme = liveTheme || "auto";
    const saved = readJsonLS(SKIN_META_KEY, null);
    if (saved && typeof saved === "object" && saved.scheme) {
      return Object.assign({ scheme: curScheme, theme: curTheme, updated_at: 0, explicit: false, source: "iPhone" }, saved, liveTheme ? { theme: liveTheme } : null);
    }
    return { scheme: curScheme, theme: curTheme, updated_at: 0, explicit: false, source: "iPhone" };
  }

  /**
   * Pure diff engine (exported for deterministic regression tests).
   * Distinguishes additions vs deletions on both ends using baselineSecids + active-delete tombstones.
   */
  function computeWatchlistSyncDiff(pcList, iosList, baselineSecids, opts) {
    const _o = (opts && typeof opts === "object") ? opts : {};
    const _parseTsMs = (val) => {
      if (val === null || val === undefined || val === "" || typeof val === "boolean") return 0;
      if (typeof val === "number") {
        if (!Number.isFinite(val) || val <= 0) return 0;
        return val < 1e11 ? Math.round(val * 1000) : Math.round(val);
      }
      const s = String(val).trim();
      if (!s) return 0;
      if (/^\d+(\.\d+)?$/.test(s)) {
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
      }
      const parsed = Date.parse(s);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    };
    const _normTombMap = (obj) => {
      const m = new Map();
      if (obj && typeof obj === "object") {
        Object.keys(obj).forEach((rawK) => {
          const rawV = obj[rawK];
          if (!rawV) return;
          const delTs = rawV === true ? 1 : _parseTsMs(rawV);
          if (delTs <= 0) return;
          const u = String(rawK || "").trim().toUpperCase();
          const dk = dedupKey(u);
          const canon = dk || u;
          if (canon) m.set(canon, Math.max(m.get(canon) || 0, delTs));
          if (u && u !== canon) m.set(u, Math.max(m.get(u) || 0, delTs));
        });
      }
      return m;
    };
    const pcTombMap = _normTombMap(_o.pcTombstones);
    const iosTombMap = _normTombMap(_o.iosTombstones);
    const _getTombTs = (tMap, k, sid) => {
      let best = tMap.get(k) || 0;
      const u = String(sid || "").trim().toUpperCase();
      if (u) best = Math.max(best, tMap.get(u) || 0);
      const dk = dedupKey(u);
      if (dk) best = Math.max(best, tMap.get(dk) || 0);
      return best;
    };
    const _itemTsMs = (item) => {
      if (!item || typeof item !== "object") return 0;
      return Math.max(
        _parseTsMs(item.updated_at),
        _parseTsMs(item.updatedAt),
        _parseTsMs(item.added_at),
        _parseTsMs(item.addedAt)
      );
    };
    const pcArr = Array.isArray(pcList) ? pcList : [];
    const iosArr = Array.isArray(iosList) ? iosList : [];
    const baseSet = new Set((Array.isArray(baselineSecids) ? baselineSecids : []).map(dedupKey).filter(Boolean));
    const isFirstSync = baseSet.size === 0;

    const pcMap = new Map();
    const pcOrderedKeys = [];
    for (const it of pcArr) {
      const sid = normSecid(it);
      const k = dedupKey(sid);
      if (!k || pcMap.has(k)) continue;
      pcMap.set(k, Object.assign({}, typeof it === "object" ? it : { secid: sid }, { secid: sid || k }));
      pcOrderedKeys.push(k);
    }

    const iosMap = new Map();
    const iosOrderedKeys = [];
    for (const it of iosArr) {
      const sid = normSecid(it);
      const k = dedupKey(sid);
      if (!k || iosMap.has(k)) continue;
      iosMap.set(k, Object.assign({}, typeof it === "object" ? it : { secid: sid }, { secid: sid || k }));
      iosOrderedKeys.push(k);
    }

    const toAddOnIos = [];
    const toRemoveOnPc = [];
    for (const k of pcOrderedKeys) {
      if (!iosMap.has(k)) {
        const item = pcMap.get(k);
        const iosDelTs = _getTombTs(iosTombMap, k, item && item.secid);
        const pcItemTs = _itemTsMs(item);
        const reAddedAfterDel = iosDelTs > 0 && pcItemTs > iosDelTs;
        const iosActDel = iosDelTs > 0 && !reAddedAfterDel;
        if (iosActDel || (!reAddedAfterDel && !isFirstSync && baseSet.has(k))) {
          toRemoveOnPc.push(Object.assign({}, item, { active_deleted: iosActDel }));
        } else {
          toAddOnIos.push(Object.assign({}, item));
        }
      }
    }

    const toRemoveOnIos = [];
    const toAddOnPc = [];
    for (const k of iosOrderedKeys) {
      if (!pcMap.has(k)) {
        const item = iosMap.get(k);
        const pcDelTs = _getTombTs(pcTombMap, k, item && item.secid);
        const iosItemTs = _itemTsMs(item);
        const reAddedAfterDel = pcDelTs > 0 && iosItemTs > pcDelTs;
        const pcActDel = pcDelTs > 0 && !reAddedAfterDel;
        if (pcActDel || (!reAddedAfterDel && !isFirstSync && baseSet.has(k))) {
          toRemoveOnIos.push(Object.assign({}, item, { active_deleted: pcActDel }));
        } else {
          toAddOnPc.push(Object.assign({}, item));
        }
      }
    }

    // Compare relative order + pinned state of common stocks
    const pcCommon = [];
    for (const k of pcOrderedKeys) {
      if (iosMap.has(k)) {
        const it = pcMap.get(k);
        pcCommon.push(`${k}:${it && it.pinned ? 1 : 0}`);
      }
    }
    const iosCommon = [];
    for (const k of iosOrderedKeys) {
      if (pcMap.has(k)) {
        const it = iosMap.get(k);
        iosCommon.push(`${k}:${it && it.pinned ? 1 : 0}`);
      }
    }
    const orderDiff = pcCommon.length >= 2 && pcCommon.join(",") !== iosCommon.join(",");

    const addIosIds = toAddOnIos.map((x) => dedupKey(normSecid(x))).sort();
    const remIosIds = toRemoveOnIos.map((x) => dedupKey(normSecid(x))).sort();
    const fingerprint = (addIosIds.length || remIosIds.length)
      ? `ios_in:+${addIosIds.join(",")}|-${remIosIds.join(",")}`
      : "";

    const addPcIds = toAddOnPc.map((x) => dedupKey(normSecid(x))).sort();
    const remPcIds = toRemoveOnPc.map((x) => dedupKey(normSecid(x))).sort();
    const pcProposalFingerprint = (addPcIds.length || remPcIds.length)
      ? `pc_prop:+${addPcIds.join(",")}|-${remPcIds.join(",")}`
      : "";

    return {
      isFirstSync,
      toAddOnIos,
      toRemoveOnIos,
      toAddOnPc,
      toRemoveOnPc,
      orderDiff,
      pcCommonOrder: pcOrderedKeys.filter((k) => iosMap.has(k)).map((k) => {
        const p = pcMap.get(k);
        const l = iosMap.get(k);
        return { secid: (l && l.secid) || p.secid, pinned: Boolean(p && p.pinned) };
      }),
      fingerprint,
      pcProposalFingerprint,
    };
  }

  // Runtime state
  const rt = {
    connectedUrl: "",
    connectedName: "",
    connectedPeerId: "",
    lastServerBootId: "",
    lastPcRev: 0,
    lastDiscoveryTs: 0,
    lastOrderToastTs: 0,
    lastSentProposalFp: "",
    busy: false,
    internalApiDepth: 0,
    pendingConfirm: null,
    poolCacheSyncPromise: null,
    pollTimer: null,
    deferTimer: null,
    editDebounceTimer: null,
    orderDebounceTimer: null,
    sheetActive: false,
    statusText: "等待连接 Wi-Fi 后自动同步",
    wifiDebounceTimer: null,
    failStreak: 0,
    nextPollAt: 0,
    lastSyncInfo: null,
  };

  function formatSyncClock(ts) {
    if (!ts) return "";
    try {
      const d = new Date(Number(ts));
      if (Number.isNaN(d.getTime())) return "";
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    } catch (_) { return ""; }
  }

  function getLastSyncInfo() {
    if (rt.lastSyncInfo) return rt.lastSyncInfo;
    const saved = readJsonLS(LS_LAST_SYNC_KEY, null);
    if (saved && saved.ts) rt.lastSyncInfo = saved;
    return rt.lastSyncInfo;
  }

  function saveLastSyncInfo(pcName, summary) {
    const info = { ts: Date.now(), pcName: pcName || rt.connectedName || "电脑端", summary: summary || "已同步" };
    rt.lastSyncInfo = info;
    writeJsonLS(LS_LAST_SYNC_KEY, info);
    try {
      if (rt.connectedUrl && window.HaoziNative && typeof window.HaoziNative.storageSet === "function") {
        window.HaoziNative.storageSet("haozi_v3110_lan_pc_base_url", String(rt.connectedUrl)).catch(() => {});
      }
    } catch (_) {}
    return info;
  }

  function isOnWiFi() {
    try {
      const ns = window.__hzNetState;
      if (ns && typeof ns === "object") {
        if (ns.status === "unsatisfied") return false;
        if (ns.interfaceType === "wifi" || ns.interfaceType === "ethernet" || ns.isWifi === true) return true;
        if (ns.interfaceType === "cellular") return false;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    } catch (_) {}
    return true;
  }

  function getLiveState() {
    return typeof window.__v1020GetLiveState === "function" ? (window.__v1020GetLiveState() || {}) : {};
  }

  function isAutoSyncEnabled() {
    const st = getLiveState();
    if (st && st.settings && typeof st.settings.lan_auto_sync === "boolean") {
      return st.settings.lan_auto_sync;
    }
    try {
      const v = window.localStorage && window.localStorage.getItem(LS_ENABLED_KEY);
      if (v === "0" || v === "false") return false;
    } catch (_) {}
    return true;
  }

  function isUserBusy() {
    if (typeof document === "undefined") return false;
    if (document.hidden) return true;
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/i.test(ae.tagName || "")) return true;
    const bd = document.getElementById("sheetBackdrop");
    if (bd && (bd.classList.contains("open") || bd.classList.contains("show") || bd.getAttribute("aria-hidden") === "false")) {
      return true;
    }
    const fbd = document.getElementById("iosV1950FreshBackdrop");
    if (fbd && !fbd.hidden && fbd.style.display !== "none") {
      return true;
    }
    if (document.body && (document.body.classList.contains("dragging") || document.body.classList.contains("wl-dragging"))) {
      return true;
    }
    return false;
  }

  function notifyQuiet(msg) {
    if (!msg) return;
    if (typeof window.__haoziShowToast === "function") {
      window.__haoziShowToast(msg);
    } else if (typeof window.__haoziToast === "function") {
      window.__haoziToast(msg);
    } else if (typeof window.showToast === "function") {
      window.showToast(msg);
    }
  }

  function updateStatusBadge(text, connected) {
    rt.statusText = text;
    const el = document.getElementById("hzAutoLanStatusPill");
    if (el) {
      el.textContent = text;
      el.dataset.connected = connected ? "1" : "0";
    }
    try {
      window.dispatchEvent(new CustomEvent("haozi:lan-sync-status", {
        detail: {
          text,
          connected: Boolean(connected),
          isWifi: isOnWiFi(),
          connectedUrl: rt.connectedUrl || "",
          lastSync: getLastSyncInfo(),
        },
      }));
    } catch (_) {}
  }

  async function callApiInternal(path, opts) {
    const fn = window.__haoziRawApi || window.__haoziApi;
    if (typeof fn !== "function") return null;
    rt.internalApiDepth++;
    try {
      return await fn(path, opts);
    } finally {
      rt.internalApiDepth = Math.max(0, rt.internalApiDepth - 1);
    }
  }

  function normalizeLanUrl(raw) {
    const s = String(raw || "").trim().replace(/\/+$/, "");
    if (!s) return "";
    if (/^https?:\/\//i.test(s)) return s;
    return "http://" + s;
  }

  async function probePeerFast(pcBase) {
    if (!pcBase || !window.HaoziNative || typeof window.HaoziNative.httpFetch !== "function") return false;
    try {
      // [CONTRACT] 局域网主机探活契约：校验桌面端 /api/lan/discovery 响应与安全头（CSRF/局域网来源校验由桌面端协同守卫）
      const r = await window.HaoziNative.httpFetch(pcBase + "/api/lan/discovery", {
        method: "GET",
        headers: { Accept: "application/json", Origin: "haozi://app" },
        timeoutMs: 1800,
        allowLanSync: true,
      });
      if (r && r.ok) {
        const j = JSON.parse(r.text || "{}");
        if (j && j.ok) {
          if (!isPeerVersionCompatible(j.version, j.sync_schema_version)) {
            rt.stalePeerVersion = String(j.version || "旧版");
            updateStatusBadge(`发现旧版电脑端(v${rt.stalePeerVersion})，已跳过同步以防数据污染`, false);
            return false;
          }
          rt.stalePeerVersion = "";
          const pid = j.device_id || j.hostname || j.service_name || "";
          if (pid) rt.connectedPeerId = String(pid);
          if (j.hostname) rt.connectedName = String(j.hostname);
          if (j.server_boot_id && rt.lastServerBootId && rt.lastServerBootId !== String(j.server_boot_id)) {
            rt.lastSentProposalFp = "";
          }
          if (j.server_boot_id) rt.lastServerBootId = String(j.server_boot_id);
          return true;
        }
        return false;
      }
    } catch (_) {}
    return false;
  }

  // [DO_NOT_DELETE] Bonjour + /24 局域网自动发现与已绑定主机快速探活（75s 扫描冷却防风暴）
  // [TROUBLESHOOTING] 无法发现桌面端时，先确认 iOS 本地网络权限与 Bonjour 服务广播状态
  async function discoverOrVerifyPeer(forceScan) {
    const st = getLiveState();
    const saved = normalizeLanUrl(rt.connectedUrl || (st.settings && st.settings.pc_server_url) || "");
    if (saved && !forceScan) {
      if (await probePeerFast(saved)) {
        rt.connectedUrl = saved;
        updateStatusBadge(`已连电脑 ${saved.replace(/^https?:\/\//, "")}`, true);
        return saved;
      }
    }
    const now = Date.now();
    if (!forceScan && now - rt.lastDiscoveryTs < 75000) {
      return "";
    }
    rt.lastDiscoveryTs = now;
    if (!window.HaoziNative || typeof window.HaoziNative.discoverLanPeers !== "function") {
      return saved || "";
    }
    updateStatusBadge("正在自动扫描局域网电脑…", false);
    try {
      const res = await window.HaoziNative.discoverLanPeers(2600);
      if (res && (res.localNetworkDenied || res.permissionPending)) {
        rt.awaitingLocalNetPerm = true;
        rt.connectedUrl = "";
        updateStatusBadge("等待本地网络权限授权 · 允许后自动同步", false);
        return "";
      }
      rt.awaitingLocalNetPerm = false;
      const peers = (res && Array.isArray(res.peers)) ? res.peers : [];
      if (!peers.length) {
        rt.connectedUrl = "";
        updateStatusBadge("未发现同 Wi-Fi 电脑端", false);
        return "";
      }
      // Prefer previously bound host if present, otherwise pick the first discovered peer
      let chosen = peers[0];
      if (saved) {
        const match = peers.find((p) => normalizeLanUrl(p.lan_url || p.url || "") === saved);
        if (match) chosen = match;
      }
      const bestUrl = normalizeLanUrl(chosen.lan_url || chosen.url || (chosen.ip ? `http://${chosen.ip}:${chosen.port || 8765}` : ""));
      if (!bestUrl) return "";
      rt.connectedUrl = bestUrl;
      rt.connectedName = chosen.hostname || chosen.name || "电脑端";
      rt.connectedPeerId = chosen.device_id || chosen.hostname || chosen.service_name || chosen.name || "";
      if (bestUrl !== saved && typeof window.__v1020SetLanSyncUrl === "function") {
        await window.__v1020SetLanSyncUrl(bestUrl, { enableProxy: false }).catch(() => {});
      }
      updateStatusBadge(`已自动配对 ${bestUrl.replace(/^https?:\/\//, "")}`, true);
      return bestUrl;
    } catch (_) {
      updateStatusBadge("局域网扫描暂不可用", false);
      return "";
    }
  }

  function showConfirmSheet(pcBase, pcName, diff, peerKey) {
    const _peerK = peerKey || resolvePeerKey(rt.connectedPeerId || pcName, pcBase);
    if (rt.sheetActive || typeof window.__haoziOpenSheet !== "function") return;
    if (isUserBusy()) {
      rt.pendingConfirm = { pcBase, pcName, diff, peerKey: _peerK };
      scheduleDeferCheck();
      return;
    }
    rt.sheetActive = true;
    rt.pendingConfirm = null;

    const addSelected = new Set(diff.toAddOnIos.map((x) => normSecid(x)).filter(Boolean));
    const remSelected = new Set(diff.toRemoveOnIos.filter((x) => Boolean(x.active_deleted)).map((x) => normSecid(x)).filter(Boolean));
    if (addSelected.size === 0 && remSelected.size === 0) { rt.sheetActive = false; return; }

    const renderList = () => {
      const root = document.getElementById("hzAutoSyncConfirmBody");
      if (!root) return;
      const totalSel = addSelected.size + remSelected.size;
      const addHtml = diff.toAddOnIos.length
        ? `<div class="hz-lan-sec-title" style="font-size:12px;font-weight:700;color:var(--accent-gold,#d4af37);margin:8px 0 6px;">${diff.isFirstSync ? "电脑端独有（勾选后加入手机自选）" : "电脑端新增（勾选后加入手机自选）"} · ${diff.toAddOnIos.length} 只</div>
           <div class="ios-lan-list">${diff.toAddOnIos.map((it) => {
             const sid = normSecid(it);
             const chk = addSelected.has(sid) ? "checked" : "";
             return `<label class="ios-lan-row"><input type="checkbox" class="ios-lan-chk" data-as-add="${escHtml(sid)}" ${chk}><span class="ios-lan-row-main"><span class="ios-lan-row-name">${escHtml(it.name || sid)}</span><span class="mono ios-lan-row-code">${escHtml(sid)}</span></span><span class="badge buy">新增</span></label>`;
           }).join("")}</div>`
        : "";
      const remHtml = diff.toRemoveOnIos.length
        ? `<div class="hz-lan-sec-title" style="font-size:12px;font-weight:700;color:var(--down,#e05252);margin:10px 0 6px;">电脑端已删减（勾选后从手机移除）· ${diff.toRemoveOnIos.length} 只</div>
           <div class="ios-lan-list">${diff.toRemoveOnIos.map((it) => {
             const sid = normSecid(it);
             const chk = remSelected.has(sid) ? "checked" : "";
             return `<label class="ios-lan-row"><input type="checkbox" class="ios-lan-chk" data-as-rem="${escHtml(sid)}" ${chk}><span class="ios-lan-row-main"><span class="ios-lan-row-name">${escHtml(it.name || sid)}</span><span class="mono ios-lan-row-code">${escHtml(sid)}</span></span>${it.active_deleted ? `<span class="badge sell">对方主动删除</span>` : `<span class="badge" style="opacity:.75;">对方未收录·默认保留</span>`}</label>`;
           }).join("")}</div>`
        : "";

      root.innerHTML = `
        <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.5;margin-bottom:6px;">
          检测到 <b>${escHtml(pcName || "电脑端")}</b> 自选股有变动（自选排序已自动静默同步），请确认需要同步的股票：
        </div>
        ${addHtml}
        ${remHtml}
        <div style="display:flex;gap:8px;margin-top:12px;">
          <button type="button" class="ios-btn" id="hzAsSkipBtn" style="flex:1">暂不同步</button>
          <button type="button" class="ios-btn primary" id="hzAsApplyBtn" style="flex:1.4" ${totalSel === 0 ? "disabled" : ""}>确认同步 (${totalSel})</button>
        </div>
      `;

      root.querySelectorAll("[data-as-add]").forEach((el) => {
        el.onchange = () => {
          const sid = el.dataset.asAdd || "";
          if (el.checked) addSelected.add(sid);
          else addSelected.delete(sid);
          renderList();
        };
      });
      root.querySelectorAll("[data-as-rem]").forEach((el) => {
        el.onchange = () => {
          const sid = el.dataset.asRem || "";
          if (el.checked) remSelected.add(sid);
          else remSelected.delete(sid);
          renderList();
        };
      });

      const skipBtn = document.getElementById("hzAsSkipBtn");
      if (skipBtn) {
        skipBtn.onclick = () => {
          addDismissedFp(_peerK, diff.fingerprint);
          rt.sheetActive = false;
          if (typeof window.__haoziCloseSheet === "function") window.__haoziCloseSheet();
        };
      }
      const applyBtn = document.getElementById("hzAsApplyBtn");
      if (applyBtn) {
        applyBtn.onclick = async () => {
          applyBtn.disabled = true;
          applyBtn.textContent = "同步中…";
          try {
            const chosenAdds = diff.toAddOnIos.filter((x) => addSelected.has(normSecid(x)));
            const chosenRems = diff.toRemoveOnIos.filter((x) => remSelected.has(normSecid(x))).map((x) => normSecid(x));
            const res = await callApiInternal("/api/lan/watchlist_sync", {
              method: "POST",
              body: JSON.stringify({
                direction: "pc_to_ios",
                pc_server_url: pcBase,
                items: chosenAdds,
                remove_secids: chosenRems,
              }),
            });
            if (!res || res.ok === false) {
              throw new Error((res && res.error) || "同步失败");
            }
            // Update local iOS tombstones for confirmed additions/removals instead of bypassing
            for (const addIt of chosenAdds) {
              clearIosTombstone(normSecid(addIt));
            }
            for (const remSid of chosenRems) {
              recordIosTombstone(remSid);
            }
            if (Array.isArray(res.watchlist)) {
              saveBaseline(_peerK, res.watchlist);
            }
            const remAddIds = diff.toAddOnIos.filter((x) => !addSelected.has(normSecid(x))).map((x) => dedupKey(normSecid(x))).sort();
            const remDelIds = diff.toRemoveOnIos.filter((x) => !remSelected.has(normSecid(x))).map((x) => dedupKey(normSecid(x))).sort();
            if (remAddIds.length || remDelIds.length) {
              addDismissedFp(_peerK, `ios_in:+${remAddIds.join(",")}|-${remDelIds.join(",")}`);
            }
            if (typeof window.__haoziRefreshAfterLanSync === "function") {
              await window.__haoziRefreshAfterLanSync({ forceDefaultSort: true });
            }
            const parts = [];
            if (chosenAdds.length) parts.push(`新增 ${chosenAdds.length} 只`);
            if (chosenRems.length) parts.push(`删减 ${chosenRems.length} 只`);
            notifyQuiet(`已同步电脑端自选变更（${parts.join("，")}）`);
            rt.sheetActive = false;
            if (typeof window.__haoziCloseSheet === "function") window.__haoziCloseSheet();
          } catch (err) {
            applyBtn.disabled = false;
            applyBtn.textContent = "重试同步";
            notifyQuiet((err && err.message) || "同步失败，请稍后重试");
          }
        };
      }
    };

    window.__haoziOpenSheet("局域网自选变更确认", `<div id="hzAutoSyncConfirmBody"></div>`);
    renderList();

    // Observe sheet close so rt.sheetActive always resets cleanly
    if (rt.sheetObserver) {
      try { rt.sheetObserver.disconnect(); } catch (_) {}
      rt.sheetObserver = null;
    }
    const bd = document.getElementById("sheetBackdrop");
    if (bd && typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver(() => {
        if (bd.getAttribute("aria-hidden") === "true" && !bd.classList.contains("open")) {
          rt.sheetActive = false;
          obs.disconnect();
          if (rt.sheetObserver === obs) rt.sheetObserver = null;
        }
      });
      rt.sheetObserver = obs;
      obs.observe(bd, { attributes: true, attributeFilter: ["aria-hidden", "class"] });
    }
  }

  function scheduleDeferCheck() {
    if (rt.deferTimer) return;
    rt.deferTimer = setTimeout(() => {
      rt.deferTimer = null;
      if (!rt.pendingConfirm) return;
      if (isUserBusy()) {
        scheduleDeferCheck();
        return;
      }
      const p = rt.pendingConfirm;
      rt.pendingConfirm = null;
      showConfirmSheet(p.pcBase, p.pcName, p.diff, p.peerKey);
    }, 3500);
  }

  async function pushOrderSilently(pcBase) {
    if (!pcBase || !isAutoSyncEnabled()) return;
    const st = getLiveState();
    const orderTs = Number((st.settings && st.settings.watchlist_order_ts) || Date.now()) || Date.now();
    await callApiInternal("/api/lan/push_order", {
      method: "POST",
      body: JSON.stringify({ pc_server_url: pcBase, order_ts: orderTs }),
    }).catch(() => {});
  }

  const SKIN_LABELS = { obsidian_glass: "黑曜钛蓝", cyber_monolith: "赤金鸿运", carbon_telemetry: "碳纤赤铜", titanium_synth: "拉丝钛橙", neon_biosphere: "深海铜曜", aurora_neural: "星曜紫金", nothing_mono: "极简光刻", nordic_frost: "北欧冰岩", midnight_indigo: "午夜铂蓝", graphite_amber: "黑金爵士" };
  function skinLabelOf(id) { return SKIN_LABELS[String(id || "").trim()] || "专属皮肤"; }

  function showIosSkinPromptBanner(pcName, peerSkin) {
    if (document.getElementById("hzIosSkinPromptBar") || isUserBusy()) return;
    const fp = `${peerSkin.scheme}|${peerSkin.theme || ""}`;
    const dismissed = readJsonLS(SKIN_PROMPT_DISMISS_KEY, []);
    if (Array.isArray(dismissed) && dismissed.includes(fp)) return;
    const skLabel = skinLabelOf(peerSkin.scheme);
    const bar = document.createElement("div");
    bar.id = "hzIosSkinPromptBar";
    bar.style.cssText = "position:fixed;left:12px;right:12px;bottom:calc(74px + env(safe-area-inset-bottom,0px));z-index:9990;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-radius:14px;background:var(--glass-elevated-bg,rgba(14,20,34,0.95));color:var(--text-primary,#f5f7fa);border:1px solid var(--glass-border-strong,rgba(255,255,255,0.16));box-shadow:0 12px 30px rgba(0,0,0,0.42);backdrop-filter:blur(16px);font-size:12.5px;";
    bar.innerHTML = `<span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">检测到${escHtml(pcName || "电脑端")}使用「${escHtml(skLabel)}」皮肤，是否同步？</span><span style="display:inline-flex;gap:6px;flex-shrink:0;"><button type="button" class="ios-btn sm primary" id="hzIspYes">同步</button><button type="button" class="ios-btn sm" id="hzIspNo">保持</button></span>`;
    document.body.appendChild(bar);
    const rememberDismiss = () => {
      const arr = Array.isArray(dismissed) ? dismissed.slice(-20) : [];
      if (!arr.includes(fp)) arr.push(fp);
      writeJsonLS(SKIN_PROMPT_DISMISS_KEY, arr);
    };
    bar.querySelector("#hzIspYes").onclick = () => {
      rememberDismiss();
      if (typeof window.__hzApplyIosSkin === "function") {
        window.__hzApplyIosSkin(peerSkin.scheme, peerSkin.theme || undefined, { fromSync: true });
      }
      writeJsonLS(SKIN_META_KEY, { scheme: peerSkin.scheme, theme: peerSkin.theme || "auto", updated_at: Date.now(), explicit: true, source: "iPhone" });
      notifyQuiet("已同步电脑端皮肤设置");
      bar.remove();
    };
    bar.querySelector("#hzIspNo").onclick = () => {
      rememberDismiss();
      bar.remove();
    };
    clearTimeout(rt.skinBannerTimer);
    rt.skinBannerTimer = setTimeout(() => {
      rt.skinBannerTimer = null;
      try { bar.remove(); } catch (_) {}
    }, 16000);
  }

  async function syncSkinAndPrefsWithPeer(pcBase, snap, opts) {
    if (!pcBase) return;
    const _o = (opts && typeof opts === "object") ? opts : {};
    const localSk = getLocalSkinMeta();
    const peerSk = (snap && snap.skin_state && typeof snap.skin_state === "object") ? snap.skin_state : null;
    const localMa = readJsonLS("hz_kline_ma_prefs", null);
    const localPrefsTs = Number((typeof localStorage !== "undefined" && window.localStorage.getItem("hz_v2022_prefs_ts")) || 0);
    let skipSkinPush = Boolean(_o.prefsOnly);
    if (!_o.prefsOnly && peerSk && peerSk.scheme && peerSk.source && peerSk.source !== "iPhone") {
      const diffSkin = peerSk.scheme !== localSk.scheme || (Boolean(peerSk.theme) && peerSk.theme !== localSk.theme);
      if (diffSkin) {
        if (peerSk.explicit && Number(peerSk.updated_at || 0) > Number(localSk.updated_at || 0)) {
          const appliedFp = `${peerSk.scheme}|${peerSk.theme || ""}|${peerSk.updated_at}`;
          if (rt._lastAutoSkinFp !== appliedFp) {
            rt._lastAutoSkinFp = appliedFp;
            clearTimeout(rt._skinTimer);
            rt._skinTimer = setTimeout(() => {
              if (typeof window.__hzApplyIosSkin === "function") {
                window.__hzApplyIosSkin(peerSk.scheme, peerSk.theme || undefined, { fromSync: true });
              }
              writeJsonLS(SKIN_META_KEY, { scheme: peerSk.scheme, theme: peerSk.theme || localSk.theme, updated_at: peerSk.updated_at, explicit: true, source: peerSk.source });
              notifyQuiet(`已自动同步电脑端「${skinLabelOf(peerSk.scheme)}」皮肤`);
            }, 2500);
          }
          skipSkinPush = true;
        } else if (!peerSk.explicit && !localSk.explicit) {
          showIosSkinPromptBanner(rt.connectedName || "电脑端", peerSk);
        }
      }
    }
    const needSkinPush = !skipSkinPush && Boolean(localSk.scheme && (!peerSk || !peerSk.scheme || (localSk.explicit && Number(localSk.updated_at || 0) > Number(peerSk.updated_at || 0))));
    const peerPfTs = Number((snap && snap.prefs_state && snap.prefs_state.updated_at) || 0);
    const localU1Prof = "elite_4s";
    let localAllocMode = "";
    try {
      const _rawLam = String(window.localStorage.getItem("hz_u1_alloc_mode") || "").trim().toLowerCase();
      if (_rawLam === "cash_sweep" || _rawLam === "barbell_75_25") localAllocMode = _rawLam;
    } catch (_) {}
    const peerU1Prof = String((snap && (snap.u1_profile || (snap.prefs_state && snap.prefs_state.u1_profile))) || "").trim().toLowerCase();
    const peerAllocMode = String((snap && (snap.alloc_mode || (snap.prefs_state && snap.prefs_state.alloc_mode))) || "").trim().toLowerCase();
    const needPrefsPush = !_o.skinOnly && Boolean((localMa || (localU1Prof !== peerU1Prof) || (localAllocMode && localAllocMode !== peerAllocMode)) && localPrefsTs > peerPfTs);
    if (needSkinPush || needPrefsPush) {
      let _pfPayload;
      if (needPrefsPush) {
        _pfPayload = { updated_at: localPrefsTs || Date.now(), source: "iPhone" };
        if (localMa) _pfPayload.kline_ma_prefs = localMa;
        _pfPayload.u1_profile = "elite_4s";
        if (localAllocMode) _pfPayload.alloc_mode = localAllocMode;
      }
      await callApiInternal("/api/lan/push_prefs", {
        method: "POST",
        body: JSON.stringify({
          pc_server_url: pcBase,
          source: "iPhone",
          skin_meta: needSkinPush ? localSk : undefined,
          prefs_meta: needPrefsPush ? _pfPayload : undefined,
        }),
      }).catch(() => {});
    }
    const peerPf = snap && snap.prefs_state;
    if (peerPf && peerPf.updated_at && peerPf.source !== "iPhone" && Number(peerPf.updated_at) > localPrefsTs) {
      try { window.localStorage.setItem("hz_v2022_prefs_ts", String(peerPf.updated_at)); } catch (_) {}
      if (peerPf.kline_ma_prefs && window.__v1100LandscapeApi && typeof window.__v1100LandscapeApi.setMaPrefs === "function") {
        window.__v1100LandscapeApi.setMaPrefs(peerPf.kline_ma_prefs, { fromSync: true });
      }
      if (peerPf.u1_profile) {
        try { window.localStorage.setItem("hz_u1_profile", "elite_4s"); } catch (_) {}
      }
      if (peerPf.alloc_mode) {
        const _pAm = String(peerPf.alloc_mode || "").trim().toLowerCase();
        if (_pAm === "cash_sweep" || _pAm === "barbell_75_25") {
          try { window.localStorage.setItem("hz_u1_alloc_mode", _pAm); } catch (_) {}
        }
      }
    }
  }

  async function syncPoolAndDictWithPeer(pcBase, prev, forceSync) {
    if (!pcBase || !window.HaoziNative || typeof window.HaoziNative.httpFetch !== "function") return null;
    try {
      const pMeta = prev && prev.pool_meta;
      const dMeta = prev && prev.dict_meta;
      let needPool = Boolean(forceSync);
      let needDict = Boolean(forceSync);
      try {
        const rawP = window.localStorage.getItem("hz_ios_proven_pool_v4_win55");
        const curP = rawP ? JSON.parse(rawP) : null;
        if (pMeta && Number(pMeta.count || 0) > 0 && (!curP || !Array.isArray(curP.items) || !curP.items.length || (pMeta.scan_date && curP.scan_date !== pMeta.scan_date) || (pMeta.post_close_settled && !curP.post_close_settled) || (pMeta.updated_at && curP.updated_at !== pMeta.updated_at))) {
          needPool = true;
        }
        const rawD = window.localStorage.getItem("hz_otc_fund_dir_v1");
        const curD = rawD ? JSON.parse(rawD) : null;
        if (!curD || !Array.isArray(curD.rows) || curD.rows.length < 500 || (dMeta && Number(dMeta.otc_fund_count || 0) > curD.rows.length + 50)) {
          needDict = true;
        }
      } catch (_) { needPool = true; needDict = true; }
      if (!needPool && !needDict) {
        const poolCache = await syncV25PoolCacheWithPeer(pcBase, Boolean(forceSync)).catch(() => null);
        return { ok: true, skipped: true, poolCache };
      }
      const r = await window.HaoziNative.httpFetch(`${pcBase}/api/lan/sync_bundle?include_dict=${needDict ? "1" : "0"}`, {
        method: "GET", headers: { Accept: "application/json", Origin: "haozi://app" }, timeoutMs: 8000, allowLanSync: true,
      });
      if (!r || !r.ok) {
        const poolCache = await syncV25PoolCacheWithPeer(pcBase, Boolean(forceSync)).catch(() => null);
        return { ok: Boolean(poolCache && poolCache.ok), dictSyncFailed: true, poolCache };
      }
      const b = JSON.parse(r.text || "{}");
      if (!b || !b.ok) {
        const poolCache = await syncV25PoolCacheWithPeer(pcBase, Boolean(forceSync)).catch(() => null);
        return { ok: Boolean(poolCache && poolCache.ok), dictSyncFailed: true, poolCache };
      }
      const _localResetEp = Number((typeof localStorage !== "undefined" && localStorage.getItem("hz_reset_epoch")) || 0) || 0;
      const _peerResetEp = Number(b.reset_epoch || 0) || 0;
      if (_localResetEp > 0 && _localResetEp > _peerResetEp) {
        return { ok: true, skipped: true, reason: "local_reset_epoch_newer", localResetEpoch: _localResetEp, peerResetEpoch: _peerResetEp };
      }
      let syncedDict = 0, syncedPool = 0;
      if (Array.isArray(b.otc_fund_dir) && b.otc_fund_dir.length > 500) {
        try {
          window.localStorage.setItem("hz_otc_fund_dir_v1", JSON.stringify({ ts: Date.now(), rows: b.otc_fund_dir }));
          try { window.HaoziOtcFundKit?.clearDirCache?.(); } catch (_) {}
          syncedDict = b.otc_fund_dir.length;
        } catch (_) {}
      }
      const qp = b.quality_pool && typeof b.quality_pool === "object" ? b.quality_pool : null;
      const qpItems = qp && Array.isArray(qp.items) ? qp.items : [];
      if (qpItems.length) {
        try {
          window.localStorage.setItem("hz_ios_proven_pool_v4_win55", JSON.stringify({
            ts: Date.now(),
            scan_date: qp.scan_date || "",
            updated_at: qp.updated_at || "",
            post_close_settled: Boolean(qp.post_close_settled),
            items: qpItems,
            rej: (qp.rej && typeof qp.rej === "object") ? qp.rej : {},
          }));
          if (window.HaoziBackend) {
            window.HaoziBackend._lastPoolItems = null;
            window.HaoziBackend._lastPoolMeta = null;
            window.HaoziBackend._lastPoolPayload = null;
            if (typeof window.HaoziBackend._hydrateProvenPool === "function") window.HaoziBackend._hydrateProvenPool();
          }
          syncedPool = qpItems.length;
        } catch (_) {}
      }
      if (syncedPool > 0) notifyQuiet(`已从电脑端同步 ${syncedPool} 只精选股票池`);
      const poolCache = await syncV25PoolCacheWithPeer(pcBase, Boolean(forceSync)).catch(() => null);
      return { ok: true, syncedDict, syncedPool, poolCache, fromPc: true };
    } catch (_) {
      return { ok: false };
    }
  }

  async function syncV25PoolCacheWithPeer(pcBase, force) {
    if (rt.poolCacheSyncPromise) {
      return rt.poolCacheSyncPromise;
    }
    const run = (async () => {
      try {
        if (!pcBase || !window.HaoziNative || typeof window.HaoziNative.httpFetch !== "function") return { ok: false, skipped: true };
        const localApi = typeof window.__haoziApi === "function" ? window.__haoziApi : null;
        if (!localApi) return { ok: false, skipped: true };
        for (let revAttempt = 0; revAttempt < 2; revAttempt++) {
          let retryForRevChange = false;
          const localSt = await localApi("/api/pool_cache/status").catch(() => null);
          const localRev = String((localSt && localSt.cache_rev) || "");
          const localCnt = Number((localSt && localSt.l1_count) || 0);
          const localKlines = Number((localSt && localSt.kline_cached_count) || 0);
          const localKDate = String((localSt && localSt.kline_latest_date) || "").slice(0, 10);
          const localIdxDate = String((localSt && localSt.idx_latest_date) || "").slice(0, 10);
          const localTs = Number((localSt && localSt.updated_ts) || 0);
          const rSt = await window.HaoziNative.httpFetch(`${pcBase}/api/pool_cache/status`, {
            method: "GET", headers: { Accept: "application/json", Origin: "haozi://app" }, timeoutMs: 6000, allowLanSync: true,
          });
          if (!rSt || !rSt.ok) return { ok: false };
          const pcSt = JSON.parse(rSt.text || "{}");
          if (!pcSt || !pcSt.ok || Number(pcSt.l1_count || 0) < 50) return { ok: true, skipped: true };
          const pcKlines = Number(pcSt.kline_cached_count || 0);
          const pcKDate = String(pcSt.kline_latest_date || "").slice(0, 10);
          const pcIdxDate = String(pcSt.idx_latest_date || "").slice(0, 10);
          const pcRev = String(pcSt.cache_rev || "");
          const pcSymbolsHash = String(pcSt.symbols_hash || "").trim();
          let savedSymbolsHash = String((localSt && localSt.symbols_hash) || "").trim();
          if (!savedSymbolsHash) {
            try { savedSymbolsHash = String(window.localStorage.getItem("hz_v25_pool_symbols_hash_v1") || "").trim(); } catch (_) {}
          }
          const symbolsHashChanged = Boolean(pcSymbolsHash && savedSymbolsHash && pcSymbolsHash !== savedSymbolsHash);
          let savedCur = null;
          try {
            savedCur = JSON.parse(window.localStorage.getItem("hz_v25_sync_cursor_v2") || "null");
          } catch (_) { savedCur = null; }
          const savedCurRev = savedCur ? String(savedCur.cache_rev || savedCur.rev || "") : "";
          const cursorRevChanged = Boolean(savedCur && pcRev && savedCurRev !== pcRev);
          if (cursorRevChanged) {
            try { window.localStorage.removeItem("hz_v25_sync_cursor_v2"); } catch (_) {}
            savedCur = null;
          }
          const hasPendingCursor = Boolean(savedCur && savedCurRev === pcRev && Number(savedCur.offset) > 0 && Number(savedCur.offset) < pcKlines);
          const baseComplete = (pcKlines <= 0) || (localKlines >= pcKlines - 20);
          const needFullBase = cursorRevChanged || hasPendingCursor || (localKlines < 50 && pcKlines >= 50) || (pcKlines > localKlines + 150) || (!baseComplete && pcKlines > 0);
          const needDelta = baseComplete && ((pcKDate && (!localKDate || pcKDate > localKDate)) || (pcIdxDate && (!localIdxDate || pcIdxDate > localIdxDate)) || (pcKlines > localKlines) || symbolsHashChanged);
          const needPull = Boolean(force) || needFullBase || needDelta || (pcRev && pcRev !== localRev && (Number(pcSt.updated_ts || 0) >= localTs || Number(pcSt.l1_count || 0) > localCnt + 50));
          if (!needPull) return { ok: true, unchanged: true };

          // [DO_NOT_DELETE] 200 只/块可断点续传局域网同步（hz_v25_sync_cursor_v2），彻底杜绝 WKWebView 全量反序列化 OOM
          // [CONTRACT] 单块约 600KB gzip，切后台中断后下次同步自动从已保存 offset 续传
          // Mode A: Chunked resumable Base Pack transfer (200 stocks/chunk -> ~600KB gzip/req, 0 WKWebView OOM!)
          if (needFullBase || !baseComplete) {
            const CHUNK_LIM = 200;
            let offset = hasPendingCursor ? Number(savedCur.offset) : 0;
            let totalImpStocks = 0, totalImpKlines = 0, lastRes = null, hasMore = false;
            for (let guard = 0; guard < 40; guard++) {
              const url = `${pcBase}/api/pool_cache/bundle?include_klines=1&offset=${offset}&limit=${CHUNK_LIM}`;
              const rC = await window.HaoziNative.httpFetch(url, {
                method: "GET",
                headers: { Accept: "application/json", "Accept-Encoding": "gzip", Origin: "haozi://app" },
                timeoutMs: 20000,
                allowLanSync: true,
              });
              if (!rC || !rC.ok) return { ok: false, partial_offset: offset, imported_klines: totalImpKlines };
              const pack = JSON.parse(rC.text || "{}");
              if (!pack || !pack.ok) return { ok: false, partial_offset: offset };
              if (pack.cache_rev && pcRev && pack.cache_rev !== pcRev) {
                offset = 0;
                try { window.localStorage.removeItem("hz_v25_sync_cursor_v2"); } catch (_) {}
                if (revAttempt === 0) {
                  retryForRevChange = true;
                  break;
                }
                return { ok: false, error: "cache_rev_changed", partial_offset: 0, restarted: true };
              }
              const imp = await localApi("/api/pool_cache/import", { method: "POST", body: JSON.stringify(pack) });
              if (imp && imp.ok && Number(imp.imported_klines || 0) > 0) {
                try { if (window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
              }
              lastRes = imp;
              if (!imp || !imp.ok) {
                return { ok: false, error: (imp && imp.error) || "chunk_import_failed", partial_offset: offset };
              }
              totalImpStocks = Math.max(totalImpStocks, Number(imp.imported_stocks || 0));
              totalImpKlines += Number(imp.imported_klines || 0);
              const cm = pack.chunk || {};
              hasMore = Boolean(cm.has_more);
              if (!hasMore) {
                try { window.localStorage.removeItem("hz_v25_sync_cursor_v2"); } catch (_) {}
                break;
              }
              if (cm.next_offset != null) {
                const nextOff = Number(cm.next_offset);
                if (!Number.isFinite(nextOff) || nextOff <= offset) {
                  return { ok: false, error: "non_monotonic_offset", partial_offset: offset, mode: "chunked_base" };
                }
                offset = nextOff;
              } else {
                offset = offset + CHUNK_LIM;
              }
              try { window.localStorage.setItem("hz_v25_sync_cursor_v2", JSON.stringify({ cache_rev: pcRev, rev: pcRev, offset, ts: Date.now() })); } catch (_) {}
            }
            if (retryForRevChange) continue;
            if (hasMore) {
              return { ok: false, partial_offset: offset, incomplete: true, imported_stocks: totalImpStocks, imported_klines: totalImpKlines, mode: "chunked_base" };
            }
            if (pcSymbolsHash) {
              try { window.localStorage.setItem("hz_v25_pool_symbols_hash_v1", pcSymbolsHash); } catch (_) {}
            }
            if (totalImpKlines <= 0 && Number(pcSt.kline_cached_count || 0) > 0) {
              return { ok: false, error: "kline_import_zero", imported_stocks: totalImpStocks, imported_klines: 0, mode: "chunked_base" };
            }
            if (totalImpStocks > 0 || totalImpKlines > 0) {
              notifyQuiet(`已分片同步电脑端全市场基础包（${totalImpStocks} 股 / ${totalImpKlines} 份K线）`);
            }
            return Object.assign({}, lastRes || { ok: true }, { ok: true, imported_stocks: totalImpStocks, imported_klines: totalImpKlines, mode: "chunked_base" });
          }

          // Mode B: Bounded daily delta sync (prioritize symbols_hash diff; omit since_date when constituent set changed so full history is backfilled)
          const hasNewSymbols = pcSymbolsHash ? (symbolsHashChanged || (!savedSymbolsHash && pcKlines > localKlines)) : (pcKlines > localKlines);
          const DELTA_LIM = hasNewSymbols ? 200 : 500;
          const sinceDateParam = (!hasNewSymbols && localKDate) ? `&since_date=${encodeURIComponent(localKDate)}` : "";
          let dOffset = 0;
          let totalDeltaStocks = 0, totalDeltaKlines = 0, lastDeltaRes = null, deltaHasMore = false;
          const deltaExdivConflicts = [];
          for (let dGuard = 0; dGuard < 40; dGuard++) {
            const sinceRevParam = dOffset === 0 ? `&since_rev=${encodeURIComponent((force || hasNewSymbols) ? "" : localRev)}` : "";
            const url = `${pcBase}/api/pool_cache/bundle?include_klines=1${sinceRevParam}${sinceDateParam}&offset=${dOffset}&limit=${DELTA_LIM}`;
            const rB = await window.HaoziNative.httpFetch(url, {
              method: "GET",
              headers: { Accept: "application/json", "Accept-Encoding": "gzip", Origin: "haozi://app" },
              timeoutMs: 18000,
              allowLanSync: true,
            });
            if (!rB || !rB.ok) return { ok: false };
            const bundle = JSON.parse(rB.text || "{}");
            if (!bundle || !bundle.ok) {
              return { ok: false, error: (bundle && bundle.error) || "delta_export_failed", mode: "delta" };
            }
            if (bundle.unchanged) {
              if (dOffset === 0) return { ok: true, unchanged: true, mode: "delta" };
              break;
            }
            if (bundle.cache_rev && pcRev && bundle.cache_rev !== pcRev) {
              try { window.localStorage.removeItem("hz_v25_sync_cursor_v2"); } catch (_) {}
              if (revAttempt === 0) {
                retryForRevChange = true;
                break;
              }
              return { ok: false, error: "cache_rev_changed", partial_offset: dOffset, restarted: true, mode: "delta" };
            }
            const impRes = await localApi("/api/pool_cache/import", { method: "POST", body: JSON.stringify(bundle) });
            if (impRes && impRes.ok && Number(impRes.imported_klines || 0) > 0) {
              try { if (window.HaoziU1Engine && typeof window.HaoziU1Engine.invalidateCache === "function") window.HaoziU1Engine.invalidateCache(); } catch (_) {}
            }
            lastDeltaRes = impRes;
            if (!impRes || !impRes.ok) return impRes || { ok: false };
            totalDeltaStocks = Math.max(totalDeltaStocks, Number(impRes.imported_stocks || 0));
            totalDeltaKlines += Number(impRes.imported_klines || 0);
            if (Array.isArray(impRes.exdiv_conflicts) && impRes.exdiv_conflicts.length) {
              for (const cf of impRes.exdiv_conflicts) {
                if (cf && cf.secid && !deltaExdivConflicts.includes(cf.secid)) deltaExdivConflicts.push(cf.secid);
              }
            }
            const cm = bundle.chunk || {};
            deltaHasMore = Boolean(cm.has_more);
            if (!deltaHasMore) break;
            if (cm.next_offset != null) {
              const nextDeltaOff = Number(cm.next_offset);
              if (!Number.isFinite(nextDeltaOff) || nextDeltaOff <= dOffset) {
                return { ok: false, error: "non_monotonic_offset", partial_offset: dOffset, mode: "delta" };
              }
              dOffset = nextDeltaOff;
            } else {
              dOffset = dOffset + DELTA_LIM;
            }
          }
          if (retryForRevChange) continue;
          if (deltaHasMore) {
            return { ok: false, error: "delta_truncated", partial_offset: dOffset, incomplete: true, imported_stocks: totalDeltaStocks, imported_klines: totalDeltaKlines, mode: "delta" };
          }
          if (deltaExdivConflicts.length && window.HaoziBackend && window.HaoziBackend.data && typeof window.HaoziBackend.data.getKline === "function") {
            const _healList = deltaExdivConflicts.slice(0, 30);
            for (const _hSid of _healList) {
              try { await window.HaoziBackend.data.getKline(_hSid, null, true); } catch (_) {}
            }
          }
          if (pcSymbolsHash) {
            try { window.localStorage.setItem("hz_v25_pool_symbols_hash_v1", pcSymbolsHash); } catch (_) {}
          }
          if (totalDeltaStocks > 0 || totalDeltaKlines > 0) {
            notifyQuiet(`已从电脑端增量同步（${totalDeltaStocks} 股 / ${totalDeltaKlines} 份最新K线）`);
          }
          return Object.assign({}, lastDeltaRes || { ok: true }, { ok: true, imported_stocks: totalDeltaStocks, imported_klines: totalDeltaKlines, mode: "delta" });
        }
        return { ok: false, error: "cache_rev_changed", restarted: true };
      } catch (_) {
        return { ok: false };
      }
    })();
    rt.poolCacheSyncPromise = run;
    try {
      return await run;
    } finally {
      if (rt.poolCacheSyncPromise === run) rt.poolCacheSyncPromise = null;
    }
  }

  async function syncPoolCacheNow() {
    const pcBase = await discoverOrVerifyPeer(false);
    if (!pcBase) return { ok: false, error: "未发现局域网电脑端，请确认电脑已打开浩子搞钱助手" };
    return await syncV25PoolCacheWithPeer(pcBase, true);
  }

  async function syncAllDictAndPoolNow() {
    const pcBase = await discoverOrVerifyPeer(false);
    if (pcBase) {
      const r = await syncPoolAndDictWithPeer(pcBase, null, true);
      if (r && r.ok) return r;
    }
    if (window.HaoziOtcFundKit && typeof window.HaoziOtcFundKit.loadOtcFundDirectory === "function") {
      try { window.localStorage.removeItem("hz_otc_fund_dir_v1"); } catch (_) {}
      const rows = await window.HaoziOtcFundKit.loadOtcFundDirectory(true);
      return { ok: true, syncedDict: Array.isArray(rows) ? rows.length : 0, syncedPool: 0, fromPc: false };
    }
    return { ok: false };
  }

  async function runSyncCycle(opts) {
    const o = opts || {};
    if (!o.manual && !isAutoSyncEnabled()) {
      updateStatusBadge("后台自动同步已关闭", false);
      return { ok: false, reason: "disabled" };
    }
    if (!o.manual && !isOnWiFi()) {
      rt.connectedUrl = "";
      updateStatusBadge("当前非 Wi-Fi · 连接 Wi-Fi 后自动同步", false);
      return { ok: false, reason: "not_wifi" };
    }
    if (rt.busy) return { ok: false, reason: "busy" };
    rt.busy = true;
    try {
      if (o.reason === "wifi_connected") {
        updateStatusBadge("Wi-Fi 已连接 · 正在自动同步…", false);
      }
      const pcBase = await discoverOrVerifyPeer(Boolean(o.forceScan));
      if (!pcBase) {
        rt.failStreak = Math.min(4, (rt.failStreak || 0) + 1);
        const backoffMs = [25000, 45000, 90000, 150000, 180000][rt.failStreak] || 180000;
        rt.nextPollAt = Date.now() + backoffMs;
        updateStatusBadge(isOnWiFi() ? "Wi-Fi 已就绪 · 未发现电脑端（稍后自动重试）" : "当前非 Wi-Fi · 连接 Wi-Fi 后自动同步", false);
        return { ok: false, reason: "no_peer" };
      }
      rt.failStreak = 0;
      rt.nextPollAt = Date.now() + 25000;

      const prev = await callApiInternal("/api/lan/watchlist_preview", {
        method: "POST",
        body: JSON.stringify({ pc_server_url: pcBase }),
      });
      if (!prev || !prev.ok) {
        rt.connectedUrl = "";
        rt.lastSentProposalFp = "";
        updateStatusBadge("电脑端暂不可达，稍后重试", false);
        return { ok: false, reason: "preview_failed" };
      }
      if (!isPeerVersionCompatible(prev.pc_version, prev.pc_sync_schema_version)) {
        const oldVer = String(prev.pc_version || "旧版");
        rt.connectedUrl = "";
        updateStatusBadge(`发现旧版电脑端(v${oldVer})，已拦截同步以防数据污染`, false);
        return { ok: false, reason: "stale_peer_version", pc_version: oldVer };
      }
      if (prev.pc_lan_auto_sync === false) {
        updateStatusBadge("电脑端已关闭自动同步", true);
        return { ok: true, reason: "pc_disabled" };
      }

      const pcName = prev.pc_name || prev.hostname || rt.connectedName || "电脑端";
      const rawPeerId = prev.device_id || prev.pc_device_id || prev.hostname || (pcName !== "电脑端" ? pcName : "") || rt.connectedPeerId;
      if (rawPeerId) rt.connectedPeerId = String(rawPeerId);
      const peerKey = resolvePeerKey(rawPeerId, pcBase);
      const bootId = String(prev.server_boot_id || "");
      const pcRevNum = Number(prev.watchlist_rev || 0) || 0;
      if ((bootId && rt.lastServerBootId && bootId !== rt.lastServerBootId) || (pcRevNum > 0 && rt.lastPcRev > 0 && pcRevNum < rt.lastPcRev)) {
        rt.lastSentProposalFp = "";
      }
      if (bootId) rt.lastServerBootId = bootId;
      if (pcRevNum > 0) rt.lastPcRev = pcRevNum;

      const pcList = Array.isArray(prev.pc_watchlist) ? prev.pc_watchlist : [];
      const iosList = Array.isArray(prev.ios_watchlist) ? prev.ios_watchlist : [];
      const pcOrderTs = Number(prev.pc_order_ts || 0) || 0;
      const iosOrderTs = Number(prev.ios_order_ts || 0) || 0;

      const baseline = getBaseline(peerKey, pcBase);
      const pcTombs = (prev && prev.watchlist_tombstones && typeof prev.watchlist_tombstones === "object") ? prev.watchlist_tombstones : {};
      const iosTombs = getIosTombstones();
      const diff = computeWatchlistSyncDiff(pcList, iosList, baseline, { pcTombstones: pcTombs, iosTombstones: iosTombs });
      syncSkinAndPrefsWithPeer(pcBase, prev).catch(() => {});
      if (!o.skipPoolAndDict) syncPoolAndDictWithPeer(pcBase, prev, false).catch(() => {});

      // Step 1: Silent Automatic Watchlist Order Sync (ZERO POPUP!)
      if (diff.orderDiff) {
        if (iosOrderTs > pcOrderTs) {
          await pushOrderSilently(pcBase);
        } else if (diff.pcCommonOrder.length >= 2) {
          const rOrd = await callApiInternal("/api/watchlist/reorder", {
            method: "POST",
            body: JSON.stringify({
              items: diff.pcCommonOrder.map((x, idx) => ({ secid: x.secid, pinned: x.pinned, sort_order: idx })),
              silent_order_ts: pcOrderTs || Date.now(),
            }),
          });
          if (rOrd && rOrd.ok) {
            if (typeof window.__haoziRefreshAfterLanSync === "function") {
              await window.__haoziRefreshAfterLanSync({
                orderOnly: true,
                forceDefaultSort: true,
                watchlist: Array.isArray(rOrd.watchlist) ? rOrd.watchlist : null,
              });
            }
            const now = Date.now();
            if (now - rt.lastOrderToastTs > 15000) {
              rt.lastOrderToastTs = now;
              notifyQuiet("已自动同步自选排序");
            }
          }
        }
      }

      // If membership already matches identically, keep baseline fresh automatically!
      if (!diff.toAddOnIos.length && !diff.toRemoveOnIos.length && !diff.toAddOnPc.length && !diff.toRemoveOnPc.length) {
        saveBaseline(peerKey, iosList);
        const lsi = saveLastSyncInfo(pcName, "双端一致");
        updateStatusBadge(`Wi-Fi 已同步 · ${pcName} (${formatSyncClock(lsi.ts)})`, true);
        return { ok: true, synced: true, pcName, pcBase, diff, lastSync: lsi };
      }

      // Step 2: Smart Zero-Click Auto-Sync (PC -> iOS silent apply, no manual selection popup!)
      let autoAddedIos = 0;
      let autoRemovedIos = 0;
      let autoPushedPc = 0;
      let latestIosList = iosList;
      if (diff.toAddOnIos.length || diff.toRemoveOnIos.length) {
        const addItemsIos = diff.toAddOnIos.map((x) => ({
          secid: normSecid(x),
          name: x.name || normSecid(x),
          group: x.group || "观察池",
          pinned: Boolean(x.pinned),
        }));
        const remSecidsIos = diff.toRemoveOnIos.map((x) => normSecid(x)).filter(Boolean);
        const rPull = await callApiInternal("/api/lan/watchlist_sync", {
          method: "POST",
          body: JSON.stringify({
            pc_server_url: pcBase,
            direction: "pc_to_ios",
            mode: "merge",
            items: addItemsIos,
            remove_secids: remSecidsIos,
            sync_schema_version: LOCAL_SYNC_SCHEMA,
          }),
        });
        if (rPull && rPull.ok) {
          autoAddedIos = addItemsIos.length;
          autoRemovedIos = remSecidsIos.length;
          for (const it of addItemsIos) clearIosTombstone(it.secid);
          if (Array.isArray(rPull.watchlist)) latestIosList = rPull.watchlist;
          if (typeof window.__haoziRefreshAfterLanSync === "function") {
            await window.__haoziRefreshAfterLanSync({ watchlist: Array.isArray(rPull.watchlist) ? rPull.watchlist : null });
          }
        }
      }
      const _needPull = Boolean(diff.toAddOnIos.length || diff.toRemoveOnIos.length);
      const _pullOk = !_needPull || Boolean(autoAddedIos || autoRemovedIos);

      // Step 3: Smart Zero-Click Auto-Sync (iOS -> PC silent merge, no manual selection popup!)
      const _needPush = Boolean(diff.toAddOnPc.length || diff.toRemoveOnPc.length);
      let _pushOk = !_needPush;
      if (_needPush) {
        const addItemsPc = diff.toAddOnPc.map((x) => ({
          secid: normSecid(x),
          name: x.name || normSecid(x),
          group: x.group || "观察池",
          pinned: Boolean(x.pinned),
        }));
        const remSecidsPc = diff.toRemoveOnPc.map((x) => normSecid(x)).filter(Boolean);
        const rPush = await callApiInternal("/api/lan/watchlist_sync", {
          method: "POST",
          body: JSON.stringify({
            pc_server_url: pcBase,
            direction: "ios_to_pc",
            mode: "merge",
            items: addItemsPc,
            remove_secids: remSecidsPc,
            sync_schema_version: LOCAL_SYNC_SCHEMA,
          }),
        });
        if (rPush && rPush.ok) {
          autoPushedPc = addItemsPc.length + remSecidsPc.length;
          _pushOk = true;
        }
      }

      if ((autoAddedIos || autoRemovedIos || autoPushedPc) && _pullOk && _pushOk) {
        saveBaseline(peerKey, latestIosList);
        const parts = [];
        if (autoAddedIos) parts.push(`同步+${autoAddedIos}`);
        if (autoRemovedIos) parts.push(`同步-${autoRemovedIos}`);
        if (autoPushedPc) parts.push(`推送${autoPushedPc}`);
        notifyQuiet(`已智能自动同步自选股（${parts.join(" · ")}）`);
      }

      if (!_pullOk || !_pushOk) {
        rt.failStreak = (rt.failStreak || 0) + 1;
        updateStatusBadge(`Wi-Fi 部分同步待重试 (${pcName})`, false);
        return { ok: false, partial: true, pcName, pcBase, diff };
      }
      rt.failStreak = 0;
      const lsi = saveLastSyncInfo(pcName, "已同步排序与配置");
      updateStatusBadge(`Wi-Fi 已连 ${pcName} (${formatSyncClock(lsi.ts)})`, true);
      return { ok: true, pcName, pcBase, diff, lastSync: lsi };
    } catch (err) {
      updateStatusBadge("同步异常", false);
      return { ok: false, error: err && err.message ? err.message : String(err) };
    } finally {
      rt.busy = false;
    }
  }

  function hookApiAndLifecycle() {
    // 1. Gently wrap window.__haoziApi to detect local watchlist add/remove/reorder
    if (typeof window.__haoziApi === "function" && !window.__haoziApi._v2010LanWrapped) {
      const origApi = window.__haoziApi;
      window.__haoziRawApi = origApi;
      const wrapped = async function (path, opts) {
        const res = await origApi.apply(this, arguments);
        try {
          if (rt.internalApiDepth === 0 && isAutoSyncEnabled() && res && res.ok !== false) {
            const p = String(path || "");
            const m = String((opts && opts.method) || "GET").toUpperCase();
            if (m === "POST" && (p === "/api/watchlist/reorder" || p.startsWith("/api/watchlist/reorder?"))) {
              clearTimeout(rt.orderDebounceTimer);
              rt.orderDebounceTimer = setTimeout(() => {
                const targetUrl = rt.connectedUrl || normalizeLanUrl((getLiveState().settings || {}).pc_server_url || "");
                if (targetUrl) pushOrderSilently(targetUrl);
                else runSyncCycle({});
              }, 800);
            } else if (m === "POST" && (p === "/api/watchlist" || p.startsWith("/api/watchlist?"))) {
              clearTimeout(rt.editDebounceTimer);
              rt.editDebounceTimer = setTimeout(() => {
                runSyncCycle({ preferPushProposal: true });
              }, 600);
            }
          }
        } catch (_) {}
        return res;
      };
      wrapped._v2010LanWrapped = true;
      window.__haoziApi = wrapped;
    }

    // 2. Wrap window.__haoziOnForeground to auto-sync when returning to app
    const prevFg = window.__haoziOnForeground;
    if (!prevFg || !prevFg._v2010LanWrapped) {
      const nextFg = function () {
        const r = typeof prevFg === "function" ? prevFg.apply(this, arguments) : undefined;
        clearTimeout(rt.fgSyncTimer);
        rt.fgSyncTimer = setTimeout(() => {
          rt.fgSyncTimer = null;
          if (isAutoSyncEnabled() && !document.hidden) runSyncCycle({});
        }, 1200);
        return r;
      };
      nextFg._v2010LanWrapped = true;
      window.__haoziOnForeground = nextFg;
    }

    // 2b. Listen to engine-level watchlist mutations (catches all internal ios_app.js add/remove/reorder calls!)
    if (typeof window.addEventListener === "function" && !window._v2010WlMutListener) {
      window._v2010WlMutListener = true;
      window.addEventListener("haozi:watchlist-mutated", (ev) => {
        const d = (ev && ev.detail) || {};
        if (d.silent || rt.internalApiDepth > 0) return;
        if (d.kind === "remove" && d.secid) recordIosTombstone(d.secid);
        if (d.kind === "add" && d.secid) clearIosTombstone(d.secid);
        if (!isAutoSyncEnabled()) return;
        if (d.kind === "reorder") {
          clearTimeout(rt.orderDebounceTimer);
          rt.orderDebounceTimer = setTimeout(() => {
            const targetUrl = rt.connectedUrl || normalizeLanUrl((getLiveState().settings || {}).pc_server_url || "");
            if (targetUrl) pushOrderSilently(targetUrl);
            else runSyncCycle({});
          }, 800);
        } else if (d.kind === "add" || d.kind === "remove") {
          clearTimeout(rt.editDebounceTimer);
          rt.editDebounceTimer = setTimeout(() => {
            runSyncCycle({ preferPushProposal: true });
          }, 600);
        }
      });
    }

    // 2c. Wi-Fi Connection Auto-Sync Listener (triggers immediately when connecting to Wi-Fi)
    if (typeof window.addEventListener === "function" && !window._v2420WifiSyncListener) {
      window._v2420WifiSyncListener = true;
      const handleNet = (info) => {
        const d = info || {};
        const wifiNow = d.isWifi === true || (d.status === "satisfied" && (d.interfaceType === "wifi" || d.interfaceType === "ethernet"));
        if (!wifiNow) {
          rt.connectedUrl = "";
          if (isAutoSyncEnabled()) updateStatusBadge("当前非 Wi-Fi · 连接 Wi-Fi 后自动同步", false);
          return;
        }
        if (!isAutoSyncEnabled()) return;
        rt.failStreak = 0;
        rt.nextPollAt = 0;
        clearTimeout(rt.wifiDebounceTimer);
        rt.wifiDebounceTimer = setTimeout(() => {
          if (isAutoSyncEnabled() && isOnWiFi()) {
            runSyncCycle({ forceScan: true, reason: "wifi_connected", includeDictPool: true });
          }
        }, d.becameWifi ? 900 : 1400);
      };
      window.addEventListener("haozi:network-changed", (ev) => handleNet(ev && ev.detail));
      window.addEventListener("online", () => {
        if (isAutoSyncEnabled() && isOnWiFi()) handleNet({ isWifi: true, becameWifi: true });
      });
      window.addEventListener("haozi:app-became-active", (ev) => {
        const d = (ev && ev.detail) || {};
        if (!isAutoSyncEnabled()) return;
        const wifiReady = d.isWifi === true || isOnWiFi();
        if (wifiReady && (rt.awaitingLocalNetPerm || !rt.connectedUrl || rt.failStreak > 0)) {
          rt.awaitingLocalNetPerm = false;
          rt.failStreak = 0;
          rt.lastDiscoveryTs = 0;
          rt.nextPollAt = 0;
          clearTimeout(rt.wifiDebounceTimer);
          rt.wifiDebounceTimer = setTimeout(() => {
            if (isAutoSyncEnabled() && isOnWiFi()) {
              runSyncCycle({ forceScan: true, reason: "permission_ready", includeDictPool: true });
            }
          }, 800);
        }
      });
    }

    // 3. Smart periodic background check (only when on Wi-Fi, with exponential backoff when PC offline)
    if (!rt.pollTimer) {
      rt.pollTimer = setInterval(() => {
        if (document.hidden || !isAutoSyncEnabled()) return;
        if (!isOnWiFi()) {
          updateStatusBadge("当前非 Wi-Fi · 连接 Wi-Fi 后自动同步", false);
          return;
        }
        if (rt.nextPollAt && Date.now() < rt.nextPollAt) return;
        runSyncCycle({});
      }, 25000);
    }
  }

  function stop() {
    if (rt.pollTimer) { clearInterval(rt.pollTimer); rt.pollTimer = null; }
    if (rt.wifiDebounceTimer) { clearTimeout(rt.wifiDebounceTimer); rt.wifiDebounceTimer = null; }
    if (rt.deferTimer) { clearTimeout(rt.deferTimer); rt.deferTimer = null; }
    if (rt.editDebounceTimer) { clearTimeout(rt.editDebounceTimer); rt.editDebounceTimer = null; }
    if (rt.orderDebounceTimer) { clearTimeout(rt.orderDebounceTimer); rt.orderDebounceTimer = null; }
    if (rt._skinTimer) { clearTimeout(rt._skinTimer); rt._skinTimer = null; }
    if (rt._pushSkinTimer) { clearTimeout(rt._pushSkinTimer); rt._pushSkinTimer = null; }
    if (rt.skinBannerTimer) { clearTimeout(rt.skinBannerTimer); rt.skinBannerTimer = null; }
    if (rt.fgSyncTimer) { clearTimeout(rt.fgSyncTimer); rt.fgSyncTimer = null; }
    if (rt.bootWarmupTimer) { clearTimeout(rt.bootWarmupTimer); rt.bootWarmupTimer = null; }
    if (rt.sheetObserver) {
      try { rt.sheetObserver.disconnect(); } catch (_) {}
      rt.sheetObserver = null;
    }
    rt.sheetActive = false;
    rt.pendingConfirm = null;
  }
  try { window.addEventListener("pagehide", stop); } catch (_) {}
  try {
    window.addEventListener("pageshow", (ev) => {
      if (!(ev && ev.persisted)) return;
      hookApiAndLifecycle();
      if (isAutoSyncEnabled() && !document.hidden) {
        runSyncCycle({});
      }
    });
  } catch (_) {}

  async function syncAllNow(opts) {
    const o = opts || {};
    rt.failStreak = 0;
    rt.nextPollAt = 0;
    if (!isOnWiFi() && !o.ignoreWifiCheck) {
      updateStatusBadge("请先连接与电脑同一 Wi-Fi 后再同步", false);
      return { ok: false, reason: "not_wifi", error: "当前未连接 Wi-Fi，请连接与电脑同一 Wi-Fi 后重试" };
    }
    updateStatusBadge("正在一键全面同步…", Boolean(rt.connectedUrl));
    // Wait up to 5s if a background sync cycle is already in progress instead of failing with 'busy'
    for (let w = 0; w < 28 && rt.busy; w++) {
      await new Promise((res) => setTimeout(res, 180));
    }
    const cyc = await runSyncCycle({ forceScan: !rt.connectedUrl || Boolean(o.forceScan), manual: true, preferPushProposal: true, skipPoolAndDict: true });
    let dpRes = null;
    if (rt.connectedUrl) {
      dpRes = await syncPoolAndDictWithPeer(rt.connectedUrl, null, true);
    } else if (o.fallbackPublicDict) {
      dpRes = await syncAllDictAndPoolNow();
    }
    if (cyc && cyc.ok) {
      const pcName = cyc.pcName || rt.connectedName || "电脑端";
      const syncedDict = (dpRes && dpRes.syncedDict) || 0;
      const syncedPool = (dpRes && dpRes.syncedPool) || 0;
      const dpFailed = Boolean(dpRes && dpRes.ok === false);
      if (dpFailed) {
        updateStatusBadge(`部分同步失败 · ${pcName}（选股池/基础包未完成）`, false);
        return {
          ok: false,
          partial_failed: true,
          error: (dpRes && dpRes.error) || "选股池或基础包同步未完成，请重试",
          pcName,
          pcBase: rt.connectedUrl,
          syncedDict,
          syncedPool,
          diff: cyc.diff || null,
        };
      }
      const parts = ["自选与排序"];
      if (syncedPool > 0) parts.push(`选股池 ${syncedPool} 只`);
      if (syncedDict > 0) parts.push(`字典 ${syncedDict} 条`);
      const lsi = saveLastSyncInfo(pcName, parts.join(" · "));
      updateStatusBadge(`已一键同步 · ${pcName} (${formatSyncClock(lsi.ts)})`, true);
      return { ok: true, pcName, pcBase: rt.connectedUrl, syncedDict, syncedPool, diff: cyc.diff || null, lastSync: lsi };
    }
    const errMsg = (cyc && cyc.reason === "no_peer")
      ? "未发现同一 Wi-Fi 下的电脑端，请确认电脑端已开启"
      : ((cyc && cyc.error) || "同步未完成，请稍后重试");
    return { ok: false, reason: (cyc && cyc.reason) || "failed", error: errMsg };
  }

  function bindSkinAndPrefsListeners() {
    if (typeof window.addEventListener !== "function" || window._v2022SkinSyncBound) return;
    window._v2022SkinSyncBound = true;
    let pendingSkin = false;
    let pendingPrefs = false;
    const pushFast = (kind) => {
      if (kind === "skin") pendingSkin = true;
      else if (kind === "prefs") pendingPrefs = true;
      if (!isAutoSyncEnabled() || !rt.connectedUrl) return;
      clearTimeout(rt._pushSkinTimer);
      rt._pushSkinTimer = setTimeout(() => {
        const doSkin = pendingSkin;
        const doPrefs = pendingPrefs;
        pendingSkin = false;
        pendingPrefs = false;
        if (!doSkin && !doPrefs) return;
        const opts = doSkin && doPrefs ? {} : (doSkin ? { skinOnly: true } : { prefsOnly: true });
        syncSkinAndPrefsWithPeer(rt.connectedUrl, null, opts).catch(() => {});
      }, 1500);
    };
    window.addEventListener("haozi:skin-changed", () => {
      if (rt._skinTimer) {
        clearTimeout(rt._skinTimer);
        rt._skinTimer = null;
      }
      pushFast("skin");
    });
    window.addEventListener("haozi:prefs-changed", () => {
      try { window.localStorage.setItem("hz_v2022_prefs_ts", String(Date.now())); } catch (_) {}
      pushFast("prefs");
    });
  }

  function boot() {
    bindSkinAndPrefsListeners();
    hookApiAndLifecycle();
    // Initial warm-up scan: wait for iOS network permission readiness if unsatisfied at launch
    clearTimeout(rt.bootWarmupTimer);
    rt.bootWarmupTimer = setTimeout(() => {
      rt.bootWarmupTimer = null;
      if (!isAutoSyncEnabled() || document.hidden) return;
      const ns = window.__hzNetState || null;
      if (ns && ns.status === "unsatisfied") {
        rt.awaitingLocalNetPerm = true;
        updateStatusBadge("等待网络连接与本地网络授权…", false);
        return;
      }
      if (!isOnWiFi()) {
        updateStatusBadge("当前非 Wi-Fi · 连接 Wi-Fi 后自动同步", false);
        return;
      }
      runSyncCycle({});
    }, 2500);
  }

  window.HaoziLanAutoSync = {
    syncPoolCacheNow,
    syncV25PoolCacheWithPeer,
    computeWatchlistSyncDiff,
    runSyncCycle,
    syncAllNow,
    stop,
    discoverOrVerifyPeer,
    syncAllDictAndPoolNow,
    isAutoSyncEnabled,
    isOnWiFi,
    getLastSyncInfo,
    getStatusText: () => rt.statusText,
    getConnectedUrl: () => rt.connectedUrl,
    setEnabledLocal: (val) => {
      try { if (window.localStorage) window.localStorage.setItem(LS_ENABLED_KEY, val ? "1" : "0"); } catch (_) {}
      if (val) {
        rt.failStreak = 0;
        rt.nextPollAt = 0;
        runSyncCycle({ forceScan: true, reason: "wifi_connected" });
      } else {
        updateStatusBadge("后台自动同步已关闭", false);
      }
    },
  };

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => setTimeout(boot, 500));
    } else {
      setTimeout(boot, 500);
    }
  }
})();
