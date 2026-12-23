# 浩子搞钱助手 iOS 版（v31.0）安装与编译指南

本工程为原生 **SwiftUI + WKWebView + 原生 URLSession/GBK 桥接 + 全量本地量化引擎** 的 iPhone 应用，专为 **iPhone 13 / 13 Pro / 13 Pro Max / 14 / 14 Pro / 14 Pro Max / 15 / 15 Pro / 15 Pro Max（支持 iOS 16+）** 适配。

## 核心特性（与 Windows v31.0 保持 1:1 一致）
- **完全独立本地运行 + PC 局域网联动**：无需连接电脑即可通过原生 `URLSession` 直连 5 大行情源（腾讯、东财批量接口、新浪+新浪美股、Yahoo Finance、Stooq），无跨域限制，内置 GBK/UTF-8 自动解码与防封限速；也可在设置页填写 **PC 局域网联动地址**，与桌面端共享行情与配置。
- **U1 双核精选引擎 + 双轨资金配置 + 14:50 防重绘门控**：组合引擎全面升级为 **v27.0 U1 双核精选（`双核驭波 s1_vol_tgt` + `磐石稳趋 d14a` · 最多 4 只）**，支持 **全仓国债泊车（511260 T+0）** 与 **75/25 稳健杠铃（国债+黄金防守）** 一键切换并与 Windows 局域网双向同步；配套 14:50 尾盘防重绘门控、U1 最高权威仲裁、20 万默认本金模拟演练、智能选股雷达与盘中风控监控（原生 iOS 通知 + 微信推送）。
- **iPhone 灵动岛与 iOS 16+ 液态毛玻璃交互适配**：内置 **10 套高定极客皮肤**，全面支持暗夜曜石 / 浅色霜钛 / 跟随系统；采用底部悬浮毛玻璃 **3 主标签（今日 / 行情 / 持仓）+ 二级子视图**、安全区防遮挡、触感反馈（Taptic Engine），K 线与资金曲线支持双指捏合缩放与长按锁定查价。

## 方式一：如果你有 Mac 电脑（最简单，约 2 分钟）
1. 解压本压缩包，双击打开 `HaoziMoneyHelper.xcodeproj`（使用 Xcode 15 / 16+）。
2. 在左侧点击 `HaoziMoneyHelper` → `Signing & Capabilities`：
   - 勾选 `Automatically manage signing`
   - 在 `Team` 中选择你自己的 Apple ID（**免费 Personal Team 开箱即签**：工程默认已在双端 `.entitlements` 中留空 App Groups，无需任何手动删除即可直接签名运行主 App；若使用付费 Apple 开发者账号并需启用桌面小组件/灵动岛跨进程共享，见下方一键开启步骤）
   - 将 `Bundle Identifier` 改为唯一值（例如 `com.yourname.haozi.ios`）
3. 用数据线连接你的 iPhone 13–15 Pro / Pro Max，顶部设备栏选中你的 iPhone，点击左上角 ▶ 运行按钮即可直接安装到手机。
4. 首次在手机上打开前，进入 **设置 → 通用 → VPN与设备管理**，信任你的开发者证书即可使用。

## 方式二：如果你只有 Windows 电脑，没有 Mac（云端免费编译 .ipa）
1. 在 GitHub 创建一个**私有仓库（Private Repository）**，把解压后的全部文件（包含 `.github/workflows/build-ios-ipa.yml`）上传上去。
2. 打开仓库顶部的 **Actions** 页面，点击 `Build HaoziMoneyHelper iOS IPA` → `Run workflow`，等待约 3 分钟，GitHub 的云端 macOS 机器会自动编译出 `HaoziMoneyHelper_v31.0_iOS.ipa` 供下载。
3. 在 Windows 上用 **Sideloadly** 或 **AltStore / SideStore**（或支持 TrollStore 的设备）将下载好的 `.ipa` 安装到 iPhone 即可。

## 数据备份与迁移
应用的所有自选股、设置、模拟盘和实盘记录都保存在应用专属的 `Application Support/HaoziData` 安全目录（已排除异常同步冲突），并支持随时导出 CSV / 简报并通过 iOS 原生分享面板备份。


## 桌面小组件与灵动岛接入指南（已内置 `HaoziWidgetExtension` Target）
**工程已内置 `HaoziWidgetExtension` target（源码位于 `HaoziWidgetExtension/HaoziWidgets.swift`），无需手动新建；在 Xcode 为主 App 与小组件选择你的 Team 即可**。

> **免费 Personal Team 开箱即签 vs 付费开发者账号开启 App Groups**：
> - **免费个人 Apple ID（Personal Team）**：双端 `.entitlements` 默认已移除 `com.apple.security.application-groups` 与 `time-sensitive`，**无需手动删改任何 Capability**，只需为主 App 与 `HaoziWidgetExtension` 分别选择你的 Team 并修改唯一的 `Bundle Identifier` 即可直接编译安装主 App。
> - **付费 Apple 开发者账号（$99/年）开启桌面小组件跨进程共享**：按下方 2 步一键恢复 `group.com.haozi.moneyhelper` 即可解锁桌面小组件与灵动岛跨进程实时联动。

1. **配置主应用 `HaoziMoneyHelper` 签名与 App Group（付费账号可选）**：
   - 在 Xcode 左侧选中主 Target `HaoziMoneyHelper` → `Signing & Capabilities`，勾选 `Automatically manage signing`，选择你的 `Team` 并设置唯一的 `Bundle Identifier`（例如 `com.yourname.haozi.ios`）。
   - **付费账号开启跨进程共享**：取消 `HaoziMoneyHelper/HaoziMoneyHelper.entitlements` 中 `com.apple.security.application-groups` 段的注释（或在 Xcode 点击 `+ Capability` → `App Groups` 并勾选 `group.com.haozi.moneyhelper`）；`Info.plist` 中 `NSSupportsLiveActivities` 已默认内置为 `YES`。
2. **同步内置 `HaoziWidgetExtension` Target 签名与 App Group（付费账号可选）**：
   - 直接选中工程中已内置的 `HaoziWidgetExtension` Target（无需通过 `File → New → Target...` 重复创建）→ `Signing & Capabilities`：选择与主应用相同的 `Team`，将 `Bundle Identifier` 设为主应用的子域名（例如 `com.yourname.haozi.ios.widget`）。
   - **付费账号开启跨进程共享**：同步取消 `HaoziWidgetExtension/HaoziWidgetExtension.entitlements` 中 `com.apple.security.application-groups` 段的注释（或在 Xcode 添加 `App Groups` 并勾选同一个 `group.com.haozi.moneyhelper`）。
3. **编译运行并启用小组件与灵动岛**：
   - 点击 ▶ 重新运行到 iPhone，在桌面长按添加「浩子搞钱助手」小组件，或在 App 顶栏 `⚙️ 快捷工具箱` 中点击「当前标的钉到灵动岛」即可实时联动。

## 免费个人 Apple ID vs 付费开发者账号 / TestFlight 差异对比

| 对比维度 | 免费个人 Apple ID（$0） | 付费 Apple 开发者账号（$99/年） / TestFlight |
| :--- | :--- | :--- |
| **签名有效期与续签** | **7 天有效**，到期需用 Xcode 重新运行或通过 AltStore / SideStore 自动续签（本地数据保留） | **1 年有效期**（真机直装）/ **90 天有效**（TestFlight 分发，支持免数据线 OTA 更新） |
| **App Groups（桌面小组件 / 灵动岛）** | **默认已禁用，开箱即签**（无需手动删除 Capability，直接编译运行主 App；不支持跨进程共享） | **一键恢复支持**：在双端 `.entitlements` 取消注释或在 Xcode 添加 `group.com.haozi.moneyhelper`，解锁桌面小组件与灵动岛跨进程共享 |
| **时效性通知（Time Sensitive）** | **不支持**；使用默认标准推送通知 | **可选开启**，可在专注模式下穿透接收高危止损/异动预警 |
| **安装与分发方式** | 仅限本人设备通过 Xcode 数据线直装，或 Windows 配合 Sideloadly / AltStore / SideStore 侧载 | 支持 Xcode 直装、TestFlight 内部/外部测试分发及多台自有设备长期免续签安装 |

## 可选高阶能力与真机签名提示（T5-10 / T5-12）
- **可选开启「时效性通知（Time Sensitive Notifications）」**：为保证免费个人 Apple ID 能够顺利签名安装，工程默认不在 `HaoziMoneyHelper.entitlements` 中强制写入 `com.apple.developer.usernotifications.time-sensitive`。如果你使用**付费 Apple 开发者账号（$99/年）**，并希望在专注模式下穿透接收高危止损预警，可在 Xcode 选中 `HaoziMoneyHelper` → `Signing & Capabilities` → `+ Capability` 中手动添加 **Time Sensitive Notifications**，并在手机「设置 → 通知 → 浩子搞钱助手」中开启「时效性通知」。
- **免费 Apple ID 真机签名须知**：
  1. 免费个人 Apple ID 签名的应用有效期为 **7 天**，到期后重新在 Xcode 点击 ▶ 运行或通过 AltStore / SideStore 自动续签即可（本地数据不会丢失）。
  2. 工程默认已在双端 `.entitlements` 留空 App Groups 与 Time Sensitive Notifications，免费 Personal Team 账号开箱即签；编译前只需在 Xcode 的 `Signing & Capabilities` 中分别将主 App 与 `HaoziWidgetExtension` 的 `Bundle Identifier` 改为你自己的唯一前缀（如 `com.yourname.haozi.ios` 与 `com.yourname.haozi.ios.widget`）即可直接安装运行。
## 自动化云端编译验证（GitHub Actions CI）

本源码包已内置 `.github/workflows/ios-ci.yml`。将解压后的 iOS 工程目录推送至 GitHub 仓库后，会自动在 `macos-15`（Xcode 16 / Swift 5 并发检查）云端环境执行：
1. 全量 `WebAssets/*.js` 语法检查（`node --check`）。
2. 无签名 `xcodebuild` 模拟器编译（含 `@MainActor` / `@Sendable` 并发安全与 WidgetKit 扩展检查）。
## 方式三：使用苹果 P12 证书签名（推荐，1 年免掉签 / 免电脑续签）

本工程已完成 **P12 证书全自动适配改造**：
- **动态 App Group 自适应**：`HaoziSharedPrefs` 自动读取签名注入的 `HaoziAppGroupIdentifier`，并自动探测 `group.<主AppBundleID>` 与默认 `group.com.haozi.moneyhelper`；无论你的 P12 描述文件带自定义 App Group 还是无 App Group（通配符 `*`），都不会安装报错或闪退。
- **单描述文件智能防报错**：针对绝大多数个人定制 P12 只有 1 个描述文件的情况，签名引擎会自动识别通配符 `*`（自动双签主 App + 小组件）还是显式单 AppID（自动剥离小组件防止 `0xe8008016` / `ApplicationVerificationFailed` 安装失败）。

### 方案 A：GitHub Actions 云端一键编译出「已签好名」的 .ipa（无需 Mac）
1. 将你的 `.p12` 和 `.mobileprovision` 转为单行 Base64 字符串：
   - **Windows PowerShell**：
     ```powershell
     [Convert]::ToBase64String([IO.File]::ReadAllBytes("cert.p12")) | Set-Clipboard
     [Convert]::ToBase64String([IO.File]::ReadAllBytes("profile.mobileprovision")) | Set-Clipboard
     ```
   - **macOS / Linux**：
     ```bash
     base64 -i cert.p12 | tr -d '\n' | pbcopy
     base64 -i profile.mobileprovision | tr -d '\n' | pbcopy
     ```
2. 在你的私有 GitHub 仓库进入 **Settings → Secrets and variables → Actions → New repository secret**，添加以下 Secrets：
   - `APPLE_P12_BASE64`：`.p12` 文件的 Base64 内容
   - `APPLE_P12_PASSWORD`：`.p12` 证书密码
   - `APPLE_PROVISION_PROFILE_BASE64`：主描述文件 `.mobileprovision` 的 Base64 内容
   - `APPLE_WIDGET_PROVISION_PROFILE_BASE64`（**可选**）：如果你有单独给小组件准备的第二个描述文件再填，通配符证书无需填写
3. 打开 **Actions → Build HaoziMoneyHelper iOS IPA → Run workflow**，保持默认 `signing_mode: auto`、`widget_mode: auto` 运行约 3 分钟，直接下载 `HaoziMoneyHelper_v27.0_iOS_P12_Signed.ipa`，用爱思助手 / 轻松签 / 全能签 / TrollStore / Apple Configurator 直接安装即可。

### 方案 B：已有未签名 .ipa，在 Mac 上本地一键 P12 重签
```bash
bash scripts/sign_ipa_p12.sh \
  --ipa HaoziMoneyHelper_v31.0_iOS.ipa \
  --p12 /path/to/cert.p12 \
  --password "你的P12密码" \
  --profile /path/to/profile.mobileprovision \
  --output HaoziMoneyHelper_P12_Signed.ipa
```
> 若你的 P12 为通配符 `*` 证书且想自定义包名多开，追加 `--bundle-id com.yourname.haozi`；若想彻底剥离小组件，追加 `--widget-mode strip`。脚本使用临时隔离钥匙串，签完自动清理，不污染系统钥匙串。

### 方案 C：手机端轻松签（ESign）/ 全能签 / GBox 直接签名
1. 在 GitHub Actions 运行 `Build HaoziMoneyHelper iOS IPA` 时选择 `signing_mode: unsigned`。
   - 如果你的 P12 是**单 AppID 证书**或手机端签名工具提示扩展包冲突，建议同时选择 `widget_mode: strip` 生成极简纯净包，100% 一次装上。
2. 将下载的 `.ipa` 与你的 `.p12`、`.mobileprovision` 导入轻松签/全能签签名安装即可（iOS 16+ 首次安装需在「设置 → 隐私与安全性 → 开发者模式」中开启开发者模式）。
