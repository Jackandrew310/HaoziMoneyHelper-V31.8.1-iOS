# DESIGN.md — 浩子搞钱助手 v31.0 双端视觉单一真相源（Visual SSOT）

> 本规范基于 `VoltAgent/awesome-design-md` 9 章节标准制定，融合 **Linear**（克制暗夜表面阶梯与 1px hairline 边界）、**Binance Pro**（金融双字体栈与等宽零抖动数字）与 **Apple / Mercury**（移动端单手呼吸感与 60fps 滚动流畅度），同时严格兼容 Windows 本地服务与 iOS WKWebView 零构建离线架构。

## 1. Visual Theme & Atmosphere
- **核心气质**：克制、精密、机构级 A 股量化决策终端（Institutional Precision）。拒绝过度霓虹发光、重阴影堆砌与多层嵌套毛玻璃。
- **双端一致原则**：Windows 桌面端与 iOS 移动端共享同一套 `tokens_v28.css`（28 个核心语义 Token）与 10 套旗舰皮肤映射，不允许单端私自硬编码色值或圆角。
- **信息密度**：桌面端高密度 8:4 非对称分屏（左侧 K 线与 OKLCH 筹码峰，右侧 U1 双核仓位决策）；移动端每屏仅保留一个视觉锚点（今日总览 / K 线+海拔仪 / 自选走势）。

## 2. Color Palette & Semantic Roles
所有样式必须通过 `tokens_v28.css` 的 `--hz-*` 语义变量消费，严禁在业务组件中写死 hex/rgba：
- **表面阶梯（Surface Ladder）**：`--hz-bg`（画布底色）→ `--hz-surface`（主面板）→ `--hz-surface-elevated`（悬浮层/弹窗/表头）。
- **文字层级（Ink Ladder）**：`--hz-fg`（主文与核心数字，目标 APCA Lc ≥ 80）→ `--hz-fg-muted`（次级标签与单位，目标 APCA Lc ≥ 60）。
- **边框与聚焦（Hairline & Ring）**：`--hz-border`（1px 极细边界）、`--hz-border-strong`（悬停/激活边界）、`--hz-ring`（统一 2px 聚焦环）。
- **品牌动作色（Single Action Voltage）**：`--hz-primary` / `--hz-primary-fg` 仅用于当前视图唯一主操作 CTA（如「执行组合再平衡」「一键同步」），避免满屏高饱和色块争抢焦点。
- **金融涨跌语义隔离（严格独立）**：`--hz-trade-up`（默认 A 股红 `#EF4444`）、`--hz-trade-down`（默认 A 股绿 `#10B981`）、`--hz-trade-flat`（平盘中性灰）；当 `html[data-color="intl"]` 激活时自动切换为国际绿涨红跌。
- **10 套旗舰皮肤全覆盖**：`obsidian_glass`（默认）、`carbon_telemetry`、`titanium_synth`、`neon_biosphere`、`aurora_neural`、`cyber_monolith`、`graphite_amber`、`midnight_indigo`、`nordic_frost`、`nothing_mono`，外加 `[data-theme="light"]` 浅色与 `.v1020-oled-black` 纯黑模式。

## 3. Typography Rules
- **正文字体栈（`--hz-font-sans`）**：`"Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`。
- **金融数字字体栈（`--hz-font-mono`）**：`"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`。
- **零抖动铁律**：所有价格、涨跌幅、股数、仓位百分比、KPI 数值与数据表单元格**必须**启用 `font-variant-numeric: tabular-nums;`，确保实时行情跳动时小数点绝对对齐、不发生横向抖动。
- **字号下限**：正文 14–16px，表格与次级指标 ≥ 12px，杜绝不可读的 9–10px 极小灰字。

## 4. Component Stylings
- **统一 4 阶圆角（借鉴 shadcn/ui）**：
  - `--hz-radius-sm: 6px`（标签、快捷键徽章、紧凑状态丸）
  - `--hz-radius-md: 8px`（按钮、输入框、分段控件项）
  - `--hz-radius-lg: 12px`（业务面板、表格容器、底部 Sheet）
  - `--hz-radius-full: 999px`（搜索命令条、筛选胶囊、开关）
- **表格与列表**：采用 1px `--hz-border` 横向分割线，拒绝斑马纹重背景；数值列右对齐且 `white-space: nowrap`。
- **交互状态**：所有可交互元素必须提供清晰 `:hover` 边框提亮与 `:focus-visible` 2px `--hz-ring` 聚焦环。

## 5. Layout Principles
- **4px 基准间距阶梯**：`--hz-space-1` (4px) 至 `--hz-space-6` (24px)，杜绝 7px/13px/19px 等随意间距。
- **Windows 桌面端**：主分析工作台遵循 8:4 非对称比例；5 大 ECharts 画布 ID（`#klineChart`、`#equityChart`、`#intradayChart`、`#liveSimNavChart`、`#aiSimNavChart`）契约不可变更。
- **iOS 移动端**：底部悬浮导航栏与弹窗保留适度安全区（`env(safe-area-inset-bottom)`），单屏信息分层清晰。

## 6. Depth & Elevation
- **克制深度**：默认卡片与列表使用 1px `--hz-border` 与表面阶梯区分层级，**不使用重投影**。
- **毛玻璃限用**：`backdrop-filter: blur(...)` 仅允许用于悬浮导航栏、顶栏与弹窗遮罩，严禁在滚动列表内的业务卡片上叠加多层毛玻璃以保障 WKWebView 60fps 帧率。

## 7. Do's & Don'ts（工程红线）
- **DO**：优先复用 `--hz-*` 语义 Token；优先使用纯原生 CSS 与零依赖小库（如 `chroma.js` 13.5 KB）。
- **DON'T**：严禁引入 React/Tailwind/Vite 构建链；严禁滥用 `!important` 与 `@layer`（Track 9 Build Gate 红线）；严禁新增全局子树 `MutationObserver`；严禁让 `ios_app.js` 触发行数红线。

## 8. Responsive Behavior
- **触控热区**：iOS 端所有可点击按钮、列表项与关闭图标最小热区 ≥ 40–44px。
- **窄屏折叠**：桌面端 `< 960px` 自动从 8:4 双栏降级为单栏流式排布；宽表格外层包裹 `overflow-x: auto` 防止水平撑破视口。

## 9. Agent Prompt Guide
在后续任何前端 UI 重构或新增功能时，请遵循以下快捷约束：
1. 读取根目录 `DESIGN.md` 与 `tokens_v28.css`，所有颜色/圆角/间距均引用 `--hz-*` 变量。
2. 数值与表格列强制附加 `font-variant-numeric: tabular-nums`。
3. 改动后同步检查 Windows 与 iOS 双端 1:1 一致性，并运行全量回归测试与 9 线程审计。
