# 浩子搞钱助手 v31.0 架构与故障排查手册

本文档面向 Windows 端与 iOS 端维护开发者，沉淀 **v25.3.1** 的双端整体架构、数据与存储协议、GATE 0–GATE 42 自动化门禁红线（含 2.5、40G、40H）、高频问题排查路径，以及 Windows 本机无覆层纯净编译独立 EXE 的标准配方。

---

## 1. 双端整体架构图与模块职责清单

### 1.1 双端协同拓扑

```mermaid
flowchart TB
    subgraph WIN["Windows 端 (Python 3.12 + 本地 HTTP/LAN 服务 + Web UI)"]
        WUI["Web 前端: index.html + boot_theme.js + app.js + app_modules.js + styles.css + theme_v114.css"]
        WAPI["路由与服务层: core_util.py (HTTP/LAN/CSRF/诊断环/静态资源)"]
        WQ["行情与反封禁层: core_quotes.py + core_provider.py"]
        WQUANT["量化内核层: core_indicators.py + core_strategy.py + core_analyzer.py"]
        WPORT["组合与风控层: core_v6_portfolio.py + core_monitor.py + core_store.py"]
        WDB[("双存储引擎: SQLite WAL (主) / 32分片 zlib (降级)")]
        WUI <--> WAPI
        WAPI --> WQ & WQUANT & WPORT
        WPORT <--> WDB
    end

    subgraph IOS["iOS 端 (SwiftUI + WKWebView + 原生桥接 + 本地离线引擎)"]
        ISWIFT["Swift 原生层: 9 个核心文件 (WKWebView / Bridge / Storage / Networking / LiveActivity / BGTask / Widget)"]
        IBRG["JS 桥接层: ios_bridge.js (haoziNative <-> WKScriptMessageHandler)"]
        IUI["移动 UI 层: ios_app.js + ios_modules.js + ios_v15_ui.js + ios_glass.css + ios_theme_v114.css"]
        IENG["本地引擎层: ios_engine.js + ios_quant.js + ios_quant_worker.js + ios_quote_hub.js + ios_portfolio_kit.js"]
        ISYNC["同步与诊断层: ios_lan_autosync.js + ios_sync_kit.js + ios_diag_ring.js"]
        IDB[("存储隔离: IndexedDB (行情/池缓存) + Application Support/HaoziData (32MB JSON)")]
        ISWIFT <--> IBRG <--> IUI
        IUI <--> IENG <--> ISYNC
        IENG <--> IDB
    end

    WAPI <== "Bonjour (_haozi._tcp) + 200股断点分块同步 + CSRF校验" ==> ISYNC
```

### 1.2 Windows 端 9 大 Python 核心与前端清单

| 模块文件 | 职责边界 | 核心能力与对外契约 |
|---|---|---|
| `core_util.py` | HTTP/LAN 服务总入口、路由分发、安全与观测 | 注册 `/api/*` 与 `/api/lan/*`、`/api/pool_cache/*` 路由；CSRF 校验、局域网 `0.0.0.0` 发现广播、轻量内存软错误观测环 |
| `core_provider.py` | 统一反封禁传输层 | 每主机令牌桶限流、并发门控、随机抖动、浏览器请求头轮换、指数冷却与多镜像故障转移 |
| `core_quotes.py` | 5 源跨市场行情与日 K 引擎 | 整合腾讯、东方财富、新浪、Yahoo Finance、Stooq、加密源；断路器 `is_open()` 保护、名称回填与 `1.000300` 交易日历锚定 |
| `core_indicators.py` | 因果技术指标与 L1 大盘状态 | 因果 MA120/ATR/RSI/MACD 等零未来函数计算；`IND_CACHE` 绑定 `mkt_cyb_above_ma60` L1 键 |
| `core_strategy.py` | 3 核统一量化策略引擎 | 铁三角策略：`s1_vol_tgt`（双核驭波）、`d14a`（磐石稳趋）、`v3_b`（长风捕龙）；20cm 创业板/科创板自适应、`_v1314_round_js` 0-Diff 舍入、`compute_range_stats` |
| `core_analyzer.py` | 单股诊断与 Walk-Forward 智选 | `Analyzer.analyze`、`_chart_bars`、`_v139_get_l1_bars_fast` 并发池自动挂载 L1 大盘四态与 12 态白话风控翻译 |
| `core_v6_portfolio.py` | 全市场选股池、U1 组合引擎、双核轮动与缓存包中心 | L1 宽基全市场池、默认组合引擎 `u1_dual_v25`（v25.1 双指数自适应龙头引擎 (U1)）及 `etf_e2a` / `stock_f1` 整手调仓、历史回放与模拟盘；`v25_pool_cache_v1` 状态/导出/导入/清理/3 阶段 GC 与 `diag_summary`、`ex_dividend_alerts` |
| `core_monitor.py` | 持仓风控监控与告警服务 | `MonitorService.status` 统一止损线、风险等级、盘中待办与复盘告警计算 |
| `core_store.py` | 持仓/自选/设置持久化与全局缓存注册表 | 交易账本、自选批同步、消费 `core.strategy` 单一事实源、`_V1140_REPLAY_CACHE` 统一失效 |
| 前端 6 件套 | `index.html`, `boot_theme.js`, `app.js`, `app_modules.js`, `styles.css`, `theme_v114.css` | 3-Tab 极简工作台、10 套极客皮肤、零 `!important` 级联主题、无闪烁首屏皮肤注入、K 线区间收益拖拽测算 |
| 精密起飞海拔仪 | `HaoziAltitudeGauge`（Windows: `app_modules.js` / iOS: `ios_modules.js`） | 零依赖 High-DPI Canvas 股价/止损/目标位可视化仪表；Windows 由 `app.js` 挂载及 `pause/resume`、`app_modules.js` 调用 `updateLivePrice`，iOS 由 `ios_app.js` 调用 `renderCardHtml`/`mount`/`destroy`、`ios_modules.js` 驱动实时价更新 |
| 契约与清单 | `api_contract.json`, `quant_golden_cases.json`, `sources_manifest.json`, `PATCH_MANIFEST.json` | 双端 API 路由契约（含共享路由、32 条仅 Windows 路由与 iOS 本地路由）、随包 12 组 `quant_golden_cases.json` 合成黄金用例（区别于构建门禁使用的外置 390 例全量回归集）、数据源清单与版本摘要 |

### 1.3 iOS 端 9 大 Swift 原生与小组件文件

| Swift 文件 | 模块角色 | 关键原生机制 |
|---|---|---|
| `HaoziMoneyHelperApp.swift` | 应用入口与后台巡检 | `HaoziAppDelegate` 方向锁/通知点击路由、`scenePhase` 22s 后台宽限刷新（先 `flushStorage` 再休市短路）、`BGAppRefreshTask` (`com.haozi.moneyhelper.stoprefresh`) 同日指纹去重止损巡检 |
| `ContentView.swift` | SwiftUI 主容器与原生控件 | 全屏 `HaoziWebView`（忽略容器安全区但保留键盘避让）、原生悬浮底栏、快捷搜索与控制中心 Sheet、切后台隐私防窥模糊遮罩、FaceID 解除隐私遮罩、10s 启动超时兜底 |
| `HaoziWebView.swift` | WKWebView 托管与崩溃自愈 | `WeakScriptMessageHandler` 防循环引用、`HaoziBundleSchemeHandler` (`haozi://app/...` + 符号链接防穿越 + `mappedIfSafe`)、`OneShotCompletion` 弹窗防崩溃、30s/2 次 WebContent 崩溃熔断 |
| `HaoziNativeBridge.swift` | JS <-> Swift 消息总控 | `haoziNative` 主 Frame + `haozi://app` 严苛来源校验、全端硬配额常量（10MB HTTP / 2MB 单键 / 32MB 总存储 / 64MB 分享）、`NWPathMonitor` 切网清僵尸套接字、系统内存告警与生命周期通知 |
| `HaoziBridgeNetworking.swift` | 安全网络代理与局域网发现 | `SafeRedirectDelegate` 防 SSRF/私网重定向/凭证泄露/HTTPS 降级（最多 5 跳）、实时(6s/10s)与批处理(25s/125s)双 ephemeral `URLSession`、`NWBrowser` (`_haozi._tcp`) + 子网扫描发现 PC 端 |
| `HaoziBridgeStorage.swift` | 本地持久化与 64MB 文件导出 | `Application Support/HaoziData` 串行原子写入与旧目录无损迁移、32MB 总配额（含 4MB 核心键预留）、WidgetKit 节流同步、`UIActivityViewController` 最大 64MB 缓存包导出与 45s 延迟清理 |
| `HaoziActivityAttributes.swift` | 跨 Target 共享模型 | 同时编入主 App 与 WidgetExtension：2025-2027 A/港/美/加密交易日历与半日市、`HaoziSharedPrefs` App Group (`group.com.haozi.moneyhelper`)、3 源并发行情引擎、`HaoziHoldingActivityAttributes`（<=3 股 + 4KB 载荷裁切） |
| `HaoziEcosystemExtensions.swift` | 灵动岛与小组件守护 | `HaoziDeepLinkRouter` Siri 接力、`HaoziWidgetSnapshotStore` 语义去重与 30s 节流、`HaoziLiveActivityManager` (`@MainActor` FIFO 互斥、6s 轮播 + 10s 盘中/60s 休市双守护、休市零网络短路) |
| `HaoziWidgetExtension/HaoziWidgets.swift` | 桌面/锁屏小组件与灵动岛视图 | 位于 `HaoziWidgetExtension` Target，提供小/中/大尺寸桌面小组件、锁屏组件、灵动岛展开/紧凑态渲染及 `loadCachedEntry` / `HaoziRefreshWidgetIntent` 刷新入口（已纳入 **GATE 42** 进行 `{}` 括号平衡与工程注释校验） |

### 1.4 iOS 端 12 大 WebAssets JS 引擎清单

| WebAssets JS 文件 | 职责说明 |
|---|---|
| `ios_bridge.js` | 封装 `window.HaoziNative` Promise 桥接，对接 `webkit.messageHandlers.haoziNative`，提供 HTTP/存储/触感/分享/Bonjour/灵动岛 API |
| `ios_engine.js` | iOS 本地后端路由器（`HaoziLocalBackend`），在移动端无 Python 环境下完整承接 `/api/*`、`/api/pool_cache/*`、`/api/rotation_plan` 等本地接口 |
| `ios_quant.js` | 与 Windows `core_strategy.py` / `core_indicators.py` 保持 0-Diff 数值对齐的纯 JS 量化计算引擎（铁三角策略、20cm 适配、L1/L2 轮动、止损线） |
| `ios_quant_worker.js` | Web Worker 后台量化计算线程，卸载重型回测与全市场扫描计算，避免阻塞主线程掉帧 |
| `ios_quote_hub.js` | 移动端 5 源行情调度中心，支持增量轮询、名称回填、断路器与切网自愈重连 |
| `ios_portfolio_kit.js` | 持仓账本、止损缓冲、风险等级与收益归因计算工具集 |
| `ios_lan_autosync.js` | 局域网自动同步引擎：Bonjour/IP 发现、CSRF 握手、200 股断点分块拉取 `/api/pool_cache/bundle` 与增量合并 |
| `ios_sync_kit.js` | 跨端导入/导出、备份校验、偏好与自选双向合并工具集 |
| `ios_app.js` | 移动端主应用状态机、3-Tab 交互控制与视图调度（严格受控 <8350 行） |
| `ios_modules.js` | 拆分后的功能视图模块（含 `HaoziAltitudeGauge` 精密起飞海拔仪、选股池、回测对比、区间测算、设置与快捷工具箱等） |
| `ios_v15_ui.js` | 现代化交互组件、12 态白话风控横幅、骨架屏与 10 套极客皮肤渲染逻辑 |
| `ios_diag_ring.js` | 移动端轻量级内存环形诊断日志缓冲，用于低开销记录软错误与同步异常 |

---

## 2. 核心数据流与存储协议

### 2.1 Windows 双存储引擎：`SQLite WAL`（主）与 `32 分片 zlib`（降级）

1. **首选引擎 — 原生 `SQLite WAL`**：当 Python 运行时包含原生 `sqlite3` / `_sqlite3` 动态库时，`core_v6_portfolio.py` 自动启用 SQLite Write-Ahead Logging（WAL）模式存储全市场 K 线与选股池缓存（`v25_pool_cache_v1`），读写并发不互锁、崩溃可原子恢复、单股增量更新为 $O(1)$。
2. **自动降级引擎 — `32 分片 zlib`**：在缺少 `_sqlite3.pyd` 的精简旧壳覆层环境中，自动无缝降级为 32 个按股票代码哈希分片的 `zlib` 压缩文件，避免单文件全量重写带来的磁盘抖动；采用本手册第 5 节的纯净重构配方后，将 100% 原生激活 `SQLite WAL`。

### 2.2 iOS 存储双隔离架构

- **`IndexedDB`（大容量行情与选股池缓存）**：`ios_engine.js` 将全市场 K 线、选股池快照及历史回放缓存隔离存放在 WKWebView 托管的 IndexedDB 中，不占用原生 JSON 配额。
- **`Application Support/HaoziData`（高可靠核心 JSON 持久化）**：由 `HaoziBridgeStorage.swift` 串行队列原子写入，开启 `.completeFileProtectionUntilFirstUserAuthentication` 且设置 `isExcludedFromBackup = true`（不污染 iCloud 备份）。
  - 单文件上限：**2 MB**（`maxStorageFileBytes`）。
  - 总配额上限：**32 MB**（`maxStorageQuotaBytes`），其中为 `coreStorageKeys`（`settings`, `autopilot_state`, `watchlist`, `my_trades`）硬性预留 **4 MB** 专属空间，非核心缓存软上限 **28 MB**。

### 2.3 50 MB 3 阶段 GC 治理协议

为防止长期运行后全市场 K 线与选股池缓存无限膨胀，`_v25_pool_cache_gc`（以及 iOS 侧对应清理流程）实施双端一致的 **3-Pass 渐进式 GC（45 MB 软上限 / 50 MB 硬上限）**：

1. **Pass 1（45 天孤儿清理）**：优先清理超过 45 天未活跃的孤儿 K 线与过期快照，释放长期沉睡的历史碎片数据（全程豁免 `protected_codes`）。
2. **Pass 2（超 45 MB 压紧至 260 根）**：若总占用仍超过 45 MB 软上限，将非保护标的的历史日 K 序列统一压紧裁剪至最近 **260 根**有效 Bar，兼顾年线/回测窗口与存储体积。
3. **Pass 3（超 50 MB 按流动性淘汰回落至 45 MB）**：若压紧后仍超过 50 MB 硬上限，按成交额/流动性从低到高依次淘汰非保护标的，直至总占用安全回落至 **45 MB** 以下；全程严格豁免 `protected_codes`（当前持仓、自选与核心指数如 `1.000300`、`0.399006`），严禁误删用户核心资产数据。

### 2.4 200 股断点分块局域网同步协议

1. **服务发现**：iOS 端 `HaoziBridgeNetworking.swift` 并行启动 Track A（`NWBrowser` 扫描 Bonjour `_haozi._tcp`）与 Track B（同网段子网探测），定位 Windows 端 `http://<RFC1918_IP>:<port>`。
2. **安全握手**：先请求 `/api/lan/csrf`（或 `/api/system/csrf`）获取会话令牌并在写请求头携带 `X-Haozi-CSRF`，同时 `SafeRedirectDelegate` 严格放行已登记的 `pc_server_url` 或 `allowLanSync` 路径白名单。
3. **状态比对与 200 股分块拉取**：
   - 先比对本地与 PC 端 `/api/pool_cache/status` 的 `cache_rev` 与时间水位。
   - 全量或大增量同步时，`ios_lan_autosync.js` 按 `CHUNK_LIM = 200` 发起分页请求：`GET /api/pool_cache/bundle?include_klines=1&offset=<N>&limit=200`。
   - 每完成一个 200 股分块即写入本地 `/api/pool_cache/import` 并持久化断点进度，弱网中断后可从上次 `offset` 继续续传，避免单次大 JSON 触发 10 MB `maxResponseBytes` 或 OOM。
4. **离线文件包导入/导出**：脱离局域网时，可通过 `shareFile` 导出完整 `v25_pool_pack_v2` / `v25_pool_cache_v1` 缓存包，原生分享通道上限放宽至 **64 MB**（`maxShareBytes`）。

### 2.5 `1.000300` 动态交易日历锚定

- Windows 与 iOS 均以沪深 300 指数（`1.000300`）真实日 K 序列作为 A 股动态交易日历锚点，结合 `HaoziMarket`（2025–2027 跨市场官方休市与半日市表）：
  - 精确判定最新有效交易日，避免节假日或盘前误判“缓存过期”引发无效全市场重刷；
  - 对齐回测窗口、轮动调仓日及大盘 L1 趋势状态（`1.000300` + `0.399006` 创业板指）。

---

## 3. 绝对不可破坏的红线与防误删清单（GATE 0–GATE 42 门禁速查）

构建脚本 `build_v1140_dual.py` 内置 **GATE 0 至 GATE 42 自动化门禁（含 GATE 2.5、GATE 40G、GATE 40H）**。任何代码改动必须守住以下核心红线：

| 红线类别 | 对应门禁 | 绝对不可破坏的工程不变量 |
|---|---|---|
| **编译、符号与签名锁** | GATE 0, 1, 2, 2.5, 3, 5, 10, 11 | 0 缺失冻结模块、0 未定义全局符号、0 跨模块导入断链；锁定 `Analyzer._chart_bars` / `Analyzer.analyze` / `MonitorService.status` 参数签名；JS 全部通过 `node --check`；Windows PE CheckSum 与 MEI Cookie 完整 |
| **0-Diff 双端策略对齐** | GATE 9, 15, 19, 20, 22, 23, 25, 39, 40, 40G, 40H | Python (`core_strategy.py`) 与 JS (`ios_quant.js`) 必须在 **外置 390 例全量回归集（`golden_parity_harness.py`）** + **随包 12 组 `quant_golden_cases.json` 合成黄金用例** + **136/136 真实标的** + **7 板块（含 20cm 300/688）** 达成严格 0-Diff；严禁改动 `_v1314_round_js` 银行家/JS 舍入对齐与 `d14a_atr_mult` / `-7%` 硬底契约 |
| **零未来函数（防偷看）** | GATE 22, 39, 40 | 指标计算（含因果 MA120）、单股回测、`etf_e2a`、`stock_f1` 均通过截断测试（Truncation Test）：第 $t$ 日信号严禁引用 $t+1$ 及以后任何高低收量数据 |
| **64 MB 导出导入与配额上限** | Swift 契约 & 存储网关 | `HaoziNativeBridge.maxShareBytes = 64 * 1024 * 1024`（`HaoziBridgeStorage.handleShareFile` 同步校验）；单键存储 2 MB、总存储 32 MB（核心预留 4 MB）；单次 HTTP 响应 10 MB、请求体 2 MB；ActivityKit `ContentState` 严控 <=3 股且 <4 KB |
| **0 强制样式权重 & 响应式** | GATE 8, 12, 13, 21, 26, 38 | `theme_v114.css` 与 `ios_theme_v114.css` **严禁出现 `!important` 和 `@layer`**；`styles.css` 严禁 `padding` 类 `!important`；必须保留 `html[data-v114="1"]`、375px 小屏适配与 10 套皮肤 `bgLight`/`svgLight` 对齐 |
| **零全局子树监听 & 性能红线** | GATE 16, 17, 18, 28, 38, 40 | **严禁添加全局 `MutationObserver(..., { subtree: true })`**；严禁回归多层热补丁链（必须单层清晰注册）；保持 `ios_app.js < 8350` 行与 GPU 合成层动效 |
| **Swift 括号平衡与内存安全** | GATE 12, 26, 28, 37, 42 | **GATE 26 / 28 / 42 逐字符校验 9 个 `.swift` 文件（含 WidgetExtension）`{` 与 `}` 数量严格相等（含注释内字符！）**；严禁移除 `WeakScriptMessageHandler`、`dismantleUIView` 解绑与 `OneShotCompletion` 一次性弹窗守卫 |
| **CSRF / SSRF / LAN 安全契约** | GATE 36, 37 | `SafeRedirectDelegate` 严禁放行 `169.254.0.0/16`、`fe80::/10`、URL 凭证或 HTTPS->HTTP 降级；跨站重定向必须剥离 `Authorization`/`Cookie`/`X-Haozi-CSRF`；`WKScriptMessageHandler` 必须校验 `isMainFrame && haozi://app`；LAN 写接口必须验 CSRF |
| **版本、品牌与去浮夸文案** | GATE 6, 7, 14, 24, 26, 27, 41, 42 | 双端版本号一致、0 遗留旧品牌词、0 过期 UI 文案（如“D14a 冠军”、“-8%硬底”）、保留 3-Tab 极简架构与 12 态白话风控翻译 |

---

## 4. 常见问题排查手册

> 排查第一原则：先查诊断接口，再看模块代码，切勿盲改策略参数或绕过安全网关。

| 常见症状 | 优先定位文件 | 排查接口 / 诊断缓冲 | 标准修复步骤 |
|---|---|---|---|
| **全市场选股池数据陈旧、缺股或同步异常** | `core_v6_portfolio.py`、`ios_lan_autosync.js`、`ios_engine.js` | `GET /api/pool_cache/status`（重点检查 `diag_summary` 的 `count` 与 `recent` 最近软错误栈、`storage_engine` 字段是 `sqlite_wal` 还是 `zlib_32shard`、`cache_rev` 与 `pack_size_mb`） | 1. 查看 `diag_summary.recent` 定位具体失败标的或网络错误码；<br>2. 若 `pack_size_mb` 逼近 50 MB，调用 `POST /api/pool_cache/gc` 触发 3 阶段清理；<br>3. 若局域网同步中途断开，重新点击同步将按 200 股断点续传 |
| **个股价格跳变 / 疑似除权除息未复权导致误触发止损** | `core_v6_portfolio.py`、`core_quotes.py`、`core_indicators.py` | `GET /api/pool_cache/status` 中的 `ex_dividend_alerts` 列表 + `/api/system/integrity` | 1. 在 `ex_dividend_alerts` 核对触发跳空检测的股票代码与日期；<br>2. 对受影响标的强制刷新前复权日 K，避免误用未复权价格计算止损线；<br>3. 如属数据源临时污染，执行局部刷新或 `POST /api/pool_cache/clear` 后重拉 |
| **iOS 局域网同步报 `SSRF_BLOCKED` 或搜不到电脑端** | `HaoziBridgeNetworking.swift`、`core_util.py`、`Info.plist` | `GET /api/lan/discovery`、`GET /api/health`、`HaoziNativeBridge` 返回的 `__bridgeCode` | 1. 确认 Windows 端已开启局域网监听（`0.0.0.0`）且防火墙放行端口；<br>2. 确认 iOS「设置 → 隐私与安全性 → 本地网络」已授权，且两台设备在同一 RFC1918 Wi-Fi 子网；<br>3. 检查 `settings` 中已保存正确 `pc_server_url`，避免未登记私网 IP 触发 `SSRF_BLOCKED` |
| **iOS 导出缓存包失败或提示存储已满** | `HaoziBridgeStorage.swift`、`HaoziNativeBridge.swift` | 桥接返回 `__bridgeError` / `__bridgeCode`（`STORAGE_QUOTA_EXCEEDED`） | 1. 导出超 64 MB 需先执行 GC 裁剪后再导出；<br>2. 报 `STORAGE_QUOTA_EXCEEDED` 说明非核心 JSON 触及 28 MB 软上限（核心 4 MB 仍受保护），在快捷工具箱清理离线缓存即可恢复 |
| **iOS 启动卡在加载页 >10s 或出现内存紧张白屏** | `ContentView.swift`、`HaoziWebView.swift` | 观察 `loadError` 文案与 Safari Web Inspector（Debug 模式 `isInspectable = true`） | 1. 检查 `Bundle.main` 中 `WebAssets/index.html` 与 12 个 JS 文件是否完整拷贝；<br>2. 若因系统内存紧张触发 `webViewWebContentProcessDidTerminate` 30s/2 次熔断，点击「重新加载」重置熔断计数并清理浏览器缓存 |
| **灵动岛不刷新、不轮播或后台止损未推送** | `HaoziEcosystemExtensions.swift`、`HaoziActivityAttributes.swift`、`HaoziMoneyHelperApp.swift` | 核对 App Group `group.com.haozi.moneyhelper` 持久化键值与系统实时活动/通知权限 | 1. 休市时段为省电零网络短路（`isAnyMarketLikelyOpen == false`），属正常行为；<br>2. 盘中不刷需检查 `HaoziHoldingActivityAttributes.ContentState` 是否超 4 KB 或系统实时活动权限被关；<br>3. 后台止损同一交易日同指纹仅推送 1 次（防骚扰），核对 `BGTaskSchedulerPermittedIdentifiers` 包含 `com.haozi.moneyhelper.stoprefresh` |
| **Windows 端运行仍提示降级为 32 分片 zlib（未启用 SQLite WAL）** | `core_v6_portfolio.py`、旧壳打包 EXE | `GET /api/pool_cache/status` 查看 `storage_engine` 字段（`sqlite_wal` / `zlib_32shard`） | 旧版运行时覆层外壳缺少 `_sqlite3.pyd`。请按第 5 节先合并 `app.py` 与基础 `core/` 模块，再使用 `build_clean_windows_exe.spec` 与 `build_clean_exe.bat` 在 Windows 本机重新编译无覆层纯净 EXE |

---

## 5. Windows 无覆层纯净重构指南

历史上为了在无 Windows 编译机环境下快速迭代，Windows EXE 曾通过运行时覆层（Runtime Overlay）加载补丁，这导致旧壳缺失原生 `_sqlite3.pyd` 动态库。自 **v25.3.1** 起，源码目录 `src_windows\`（静态资源缺失时自动回退至 `../_internal/static/`）已提供标准纯净 PyInstaller 编译配方；在合并原始独立主入口 `app.py` 与基础 `core/` 模块（含 `core/sectors.py`）后，即可在任意 Windows 10/11 机器上一键生成**无覆层、原生内置 `SQLite WAL`** 的独立 EXE。

### 5.1 前置环境要求

- **操作系统**：Windows 10 / 11 (x64)
- **Python 版本**：官方 **Python 3.12 (64-bit)**（安装时务必勾选 *Add python.exe to PATH*，确保内置 `sqlite3` 与 `sqlite3.dll` 完整）
- **构建工具**：`pyinstaller >= 6.0`（脚本会自动检测并可按提示安装）

### 5.2 一键编译步骤

1. 进入 `src_windows\` 目录，**先合并原始独立主入口 `app.py` 及基础 `core\` 模块（含 `core\sectors.py`）**（随包附带的 9 个 `core_*.py` 为运行时覆层源码，不能脱离原始 `app.py` 单独编译）；并确认同目录或 `../_internal/static/` 下包含前端资源、`vendor/echarts.min.js`、契约 JSON、`app_icon_dark.ico`、`build_clean_windows_exe.spec` 及 `build_clean_exe.bat`。
2. 双击运行或以命令行执行：
   ```bat
   cd src_windows
   build_clean_exe.bat
   ```
3. 脚本将自动完成以下动作：
   - 预检 `app.py`（若仅有 9 个覆层 `core_*.py` 而缺少 `app.py`，会直接给出中文提示并安全退出，避免产出不可运行包）；
   - 校验本机 Python 版本及原生 `sqlite3` / `_sqlite3` 可用性；
   - 将基础 `core\` 与 9 个 `core_*.py` 合并为标准原生 `core` 包结构（彻底告别运行时覆层补丁）；
   - 调用 `pyinstaller --clean --noconfirm build_clean_windows_exe.spec` 打包 `app.py`、全部后端模块、原生 `sqlite3` 二进制库、前端静态文件（`index.html`, `app.js`, `app_modules.js`, `styles.css`, `theme_v114.css`, `boot_theme.js`, `vendor/echarts.min.js`）及三大契约 JSON（`api_contract.json`, `quant_golden_cases.json`, `sources_manifest.json`）；
   - 验证产物目录 `dist\浩子搞钱助手_v25.3.1\浩子搞钱助手.exe` 及 `dist\浩子搞钱助手_v25.3.1\_internal\_sqlite3.pyd` 存在。

### 5.3 编译后验收清单

1. 启动 `dist\浩子搞钱助手_v25.3.1\浩子搞钱助手.exe`，确认无黑色控制台窗口弹出且托盘/浏览器自动打开工作台。
2. 访问 `http://127.0.0.1:<port>/api/pool_cache/status`，确认 `storage_engine` 已自动激活为 **`sqlite_wal`**，且 `diag_summary.count == 0`。
3. 访问 `http://127.0.0.1:<port>/api/system/integrity`，确认版本号为 `25.3.1` 且所有静态资源摘要校验通过。
