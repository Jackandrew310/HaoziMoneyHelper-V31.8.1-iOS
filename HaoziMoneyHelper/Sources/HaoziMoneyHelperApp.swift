// =============================================================================
// @MODULE: HaoziMoneyHelperApp (App 生命周期入口、后台宽限刷新与 BGAppRefreshTask 风控巡检)
// @RESPONSIBILITY: 协调 HaoziAppDelegate 横竖屏方向锁与本地通知点击路由、SwiftUI scenePhase 前后台切换（22s 后台宽限期先落盘再刷灵动岛），以及 com.haozi.moneyhelper.stoprefresh 多市场省电止损巡检任务。
// @DO_NOT_DELETE: 严禁移除后台切换时的 flushStorage 落盘屏障与 BackgroundTaskGuard 一次性 endBackgroundTask 守卫（防系统 Watchdog 0x8badf00d 强杀）；严禁取消同交易日止损指纹去重。
// @TROUBLESHOOTING: 若后台止损通知未触发，检查 Info.plist BGTaskSchedulerPermittedIdentifiers 是否包含 com.haozi.moneyhelper.stoprefresh、用户通知授权状态以及是否处于非交易时段零耗电短路。
// =============================================================================

import BackgroundTasks
import SwiftUI
@preconcurrency import UserNotifications
import UIKit
#if canImport(WidgetKit)
import WidgetKit
#endif

/// UIApplicationDelegate adapter coordinating dynamic interface orientation locks
/// requested by the WebView bridge (e.g., landscape K-line chart mode).
final class HaoziAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    // [CONTRACT] 供 WebView 桥接动态切换横屏 K 线与默认竖屏的方向锁
    @MainActor static var orientationLock: UIInterfaceOrientationMask = .allButUpsideDown

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        Self.orientationLock
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let deepLinkRaw = (response.notification.request.content.userInfo["deepLink"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let deepLinkRaw = deepLinkRaw,
           !deepLinkRaw.isEmpty,
           let url = URL(string: deepLinkRaw) {
            HaoziDeepLinkRouter.enqueue(url)
        }
        completionHandler()
    }
}

/// Thread-safe box holding a UIBackgroundTaskIdentifier so expiration closures
/// can pass the exact expected ID without capturing mutable vars in Swift 6.
private final class BackgroundTaskIDBox: @unchecked Sendable {
    private let lock = NSLock()
    private var id: UIBackgroundTaskIdentifier = .invalid

    func set(_ newValue: UIBackgroundTaskIdentifier) {
        lock.lock()
        id = newValue
        lock.unlock()
    }

    func get() -> UIBackgroundTaskIdentifier {
        lock.lock()
        let val = id
        lock.unlock()
        return val
    }
}

/// Thread-safe one-shot guard ensuring UIApplication.endBackgroundTask is always
/// called at most once per task ID and always on the main thread.
private final class BackgroundTaskGuard: @unchecked Sendable {
    private let lock = NSLock()
    private var taskID: UIBackgroundTaskIdentifier = .invalid

    func replace(with id: UIBackgroundTaskIdentifier) {
        lock.lock()
        let old = taskID
        taskID = id
        lock.unlock()
        if old != .invalid && old != id {
            Self.endTaskID(old)
        }
    }

    func end(expectedID: UIBackgroundTaskIdentifier? = nil) {
        lock.lock()
        if let expected = expectedID {
            guard expected != .invalid, taskID == expected else {
                lock.unlock()
                return
            }
        }
        let id = taskID
        taskID = .invalid
        lock.unlock()
        guard id != .invalid else { return }
        Self.endTaskID(id)
    }

    private static func endTaskID(_ id: UIBackgroundTaskIdentifier) {
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                UIApplication.shared.endBackgroundTask(id)
            }
        } else {
            Task { @MainActor in
                UIApplication.shared.endBackgroundTask(id)
            }
        }
    }
}

private struct ScenePhaseModifier: ViewModifier {
    let phase: ScenePhase
    let onAppearPhase: (@MainActor (ScenePhase) -> Void)?
    let onChangePhase: @MainActor (ScenePhase) -> Void

    init(
        phase: ScenePhase,
        onAppearPhase: (@MainActor (ScenePhase) -> Void)? = nil,
        onChangePhase: @escaping @MainActor (ScenePhase) -> Void
    ) {
        self.phase = phase
        self.onAppearPhase = onAppearPhase
        self.onChangePhase = onChangePhase
    }

    func body(content: Content) -> some View {
        if #available(iOS 17.0, *) {
            content
                .onAppear {
                    onAppearPhase?(phase)
                }
                .onChange(of: phase) { _, newPhase in
                    onChangePhase(newPhase)
                }
        } else {
            content
                .onAppear {
                    onAppearPhase?(phase)
                }
                .onChange(of: phase) { newPhase in
                    onChangePhase(newPhase)
                }
        }
    }
}

/// Thread-safe handle for cancelling the short-lived background grace refresh task from expirationHandler.
private final class GraceAsyncTaskBox: @unchecked Sendable {
    private let lock = NSLock()
    private var task: Task<Void, Never>?

    func replace(with newTask: Task<Void, Never>?) {
        lock.lock()
        let old = task
        task = newTask
        lock.unlock()
        old?.cancel()
    }

    func cancel() {
        replace(with: nil)
    }
}

@main
struct HaoziMoneyHelperApp: App {
    @UIApplicationDelegateAdaptor(HaoziAppDelegate.self) private var appDelegate

    init() {
        HaoziBackgroundStopRefresh.register()
        _ = HaoziBackgroundStopRefresh.scheduleNext()
    }

    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var bridge = HaoziNativeBridge()
    @State private var lastPhase: ScenePhase = .active
    @State private var wasInBackground: Bool = false
    @State private var wasInactive: Bool = false
    @State private var hasActivatedOnce: Bool = false
    private let activeBgTaskGuard = BackgroundTaskGuard()
    private let graceTaskBox = GraceAsyncTaskBox()

    var body: some Scene {
        WindowGroup {
            ContentView(bridge: bridge)
                .preferredColorScheme(bridge.colorScheme)
                .onOpenURL { url in
                    bridge.handleIncomingURL(url)
                }
                .onReceive(NotificationCenter.default.publisher(for: .haoziDeepLinkEnqueued).receive(on: DispatchQueue.main)) { _ in
                    if let pendingURL = HaoziDeepLinkRouter.consumePendingURL() {
                        bridge.handleIncomingURL(pendingURL)
                    }
                }
                .modifier(ScenePhaseModifier(
                    phase: scenePhase,
                    onAppearPhase: { initialPhase in
                        if initialPhase == .active && !hasActivatedOnce {
                            hasActivatedOnce = true
                            Task { @MainActor in
                                await HaoziLiveActivityManager.renewExpiredIslandIfNeeded()
                                HaoziLiveActivityManager.startLiveDaemonIfNeeded()
                            }
                            HaoziBackgroundStopRefresh.requestNotificationAuthIfMonitoringEnabled()
                        }
                    },
                    onChangePhase: { newPhase in
                    switch newPhase {
                    case .active:
                        graceTaskBox.cancel()
                        activeBgTaskGuard.end()
                        bridge.replayPendingAppIconIfNeeded()
                        if let pendingIntentURL = HaoziDeepLinkRouter.consumePendingURL() {
                            bridge.handleIncomingURL(pendingIntentURL)
                        }
                        let returningFromBackground = (wasInBackground || lastPhase == .background)
                        let returningFromInactive = (wasInactive || lastPhase == .inactive)
                        wasInactive = false
                        if returningFromBackground {
                            wasInBackground = false
                            bridge.notifyForeground()
                            Task { @MainActor in
                                await HaoziLiveActivityManager.renewExpiredIslandIfNeeded()
                                HaoziLiveActivityManager.startLiveDaemonIfNeeded()
                                await HaoziLiveActivityManager.refreshActiveIslandQuotesNow(advanceIndex: false)
                                HaoziLiveActivityManager.reloadWidgetsThrottled(force: false)
                            }
                        } else if returningFromInactive {
                            bridge.notifySystemDialogDismissed()
                        } else if !hasActivatedOnce {
                            hasActivatedOnce = true
                            HaoziLiveActivityManager.startLiveDaemonIfNeeded()
                        }
                        lastPhase = .active
                    case .background:
                        wasInBackground = true
                        lastPhase = .background
                        HaoziLiveActivityManager.stopLiveDaemon()
                        performBackgroundGraceRefresh()
                    case .inactive:
                        wasInactive = true
                        lastPhase = .inactive
                    @unknown default:
                        break
                    }
                }))
        }
    }

    @MainActor
    // [DO_NOT_DELETE] 退后台 22s 宽限期：必须先完成 WebView 通知与 flushStorage 落盘，再按需执行休市短路或至多 2 轮灵动岛刷新
    private func performBackgroundGraceRefresh() {
        let taskGuard = activeBgTaskGuard
        let asyncBox = graceTaskBox
        asyncBox.cancel()

        let idBox = BackgroundTaskIDBox()
        let id = UIApplication.shared.beginBackgroundTask(withName: "HaoziIslandGraceRefresh") {
            asyncBox.cancel()
            let expiredID = idBox.get()
            taskGuard.end(expectedID: expiredID)
        }
        idBox.set(id)
        taskGuard.replace(with: id)

        let currentBridge = bridge
        let deadline = Date().addingTimeInterval(22.0)

        let work = Task { @MainActor in
            defer {
                _ = HaoziBackgroundStopRefresh.scheduleNext()
                taskGuard.end(expectedID: id)
            }

            // 1. Drain pending WebView & native storage writes safely first
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                currentBridge.notifyBackground {
                    currentBridge.flushStorage {
                        continuation.resume()
                    }
                }
            }
            guard !Task.isCancelled, Date() < deadline else { return }

            // 2. Market-closed short-circuit: release radio & background task immediately (<0.3s) when all markets are closed
            let initialCount = HaoziLiveActivityManager.activeIslandItemCount()
            guard initialCount >= 1 else { return }
            let trackedItems = HaoziLiveActivityManager.loadPersistedItems()
            let trackedSecids = trackedItems.map(\.secid)
            if !trackedSecids.isEmpty
                && !HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: trackedSecids, now: Date()) {
                await HaoziLiveActivityManager.markMarketClosedIfNeeded()
                return
            }

            // 3. Trading hours: immediate 1x live quote refresh (+ rotation step when multi-stock)
            await HaoziLiveActivityManager.refreshActiveIslandQuotesNow(advanceIndex: initialCount >= 2)
            guard !Task.isCancelled, Date() < deadline else { return }

            // 4. At most 1 additional 8s grace refresh round within the background budget
            let currentCount = HaoziLiveActivityManager.activeIslandItemCount()
            guard currentCount >= 1 else { return }
            let remaining = deadline.timeIntervalSinceNow
            guard remaining > 2.5 else { return }
            let sleepSeconds = min(8.0, remaining - 1.5)
            guard sleepSeconds > 0 else { return }
            do {
                try await Task.sleep(nanoseconds: UInt64(sleepSeconds * 1_000_000_000))
            } catch {
                return
            }
            guard !Task.isCancelled, Date() < deadline else { return }
            let latestCount = HaoziLiveActivityManager.activeIslandItemCount()
            guard latestCount >= 1 else { return }
            await HaoziLiveActivityManager.refreshActiveIslandQuotesNow(advanceIndex: latestCount >= 2)
        }
        asyncBox.replace(with: work)
    }
}

// HaoziMarket 2025–2027 跨市场节假日与精确收盘时段已统一内聚至共享文件 HaoziActivityAttributes.swift

// MARK: - v18.5.0 Native BGAppRefreshTask Multi-Market Power-Saving Stop-Loss & Live Activity Refresh
enum HaoziBackgroundStopRefresh {
    // [CONTRACT] BGAppRefreshTask & BGProcessingTask 标识符，必须与 Info.plist 中的 BGTaskSchedulerPermittedIdentifiers 逐字一致
    static let taskIdentifier = "com.haozi.moneyhelper.stoprefresh"
    static let processingTaskIdentifier = "com.haozi.moneyhelper.bgprocessing"
    static let bgMonitorEnabledKey = "haozi_bg_monitor_enabled"
    private static let lastFingerprintKey = "haozi_v1021_bg_last_notify_fp"
    private static let lastNotifyTsKey = "haozi_v1021_bg_last_notify_ts"

    private struct CachedHoldingStop: Sendable {
        let secid: String
        let tencentSymbol: String
        let name: String
        let stopPrice: Double
        let market: HaoziMarket
        let isHolding: Bool
    }

    private struct TencentQuote: Sendable {
        let price: Double
        let changePct: Double
    }

    private final class RefreshTaskBox: @unchecked Sendable {
        let task: BGAppRefreshTask
        init(_ task: BGAppRefreshTask) {
            self.task = task
        }
    }

    /// Thread-safe box holding the active async Task<Void, Never>
    /// so expirationHandler cancels in-flight async refresh work immediately (Swift 6 Sendable).
    private final class TaskBox: @unchecked Sendable {
        private let lock = NSLock()
        private var isCancelled = false
        private var asyncTask: Task<Void, Never>?

        func setAsyncTask(_ t: Task<Void, Never>?) {
            lock.lock()
            let alreadyCancelled = isCancelled
            let old = asyncTask
            if !alreadyCancelled {
                asyncTask = t
            }
            lock.unlock()
            old?.cancel()
            if alreadyCancelled {
                t?.cancel()
            }
        }

        func cancel() {
            lock.lock()
            isCancelled = true
            let a = asyncTask
            asyncTask = nil
            lock.unlock()
            a?.cancel()
        }
    }

    /// Backward-compatible A-share session helper.
    static func isTradingSession(now: Date = Date()) -> Bool {
        HaoziMarket.cn.isOpen(at: now)
    }

    /// Check whether ANY market among the tracked secids (CN / HK / US / .crypto) is currently open.
    static func isAnyTrackedMarketOpen(secids: [String], now: Date = Date()) -> Bool {
        let markets = Set(
            secids
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .map { HaoziMarket.detect(from: $0) }
        )
        guard !markets.isEmpty else { return false }
        return markets.contains { $0.isOpen(at: now) }
    }

    private static func isBgMonitorEnabled() -> Bool {
        let groupDefaults = HaoziSharedPrefs.groupDefaults
        if let val = groupDefaults?.object(forKey: bgMonitorEnabledKey) as? Bool {
            return val
        }
        if let val = UserDefaults.standard.object(forKey: bgMonitorEnabledKey) as? Bool {
            return val
        }
        return true
    }

    /// Convert EastMoney secid / raw code to Tencent qt.gtimg.cn symbol via shared HaoziSharedQuoteEngine.
    static func toTencentSymbol(_ secid: String, code: String = "") -> String? {
        if let sym = HaoziSharedQuoteEngine.toTencentSymbol(for: secid) {
            return sym
        }
        let trimmedCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedCode.isEmpty {
            return HaoziSharedQuoteEngine.toTencentSymbol(for: trimmedCode)
        }
        return nil
    }

    private static func loadCachedHoldings(limit: Int = 50) -> [CachedHoldingStop] {
        let fm = FileManager.default
        guard let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return []
        }
        let stateURL = appSupport
            .appendingPathComponent("HaoziData", isDirectory: true)
            .appendingPathComponent("autopilot_state.json")
        guard let data = try? Data(contentsOf: stateURL),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let holdings = root["holdings"] as? [[String: Any]] else {
            return []
        }
        var out: [CachedHoldingStop] = []
        for item in holdings {
            let shares: Double = {
                if let d = item["shares"] as? Double { return d }
                if let i = item["shares"] as? Int { return Double(i) }
                if let n = item["shares"] as? NSNumber { return n.doubleValue }
                if let s = item["shares"] as? String,
                   let d = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    return d
                }
                return 0
            }()
            if !shares.isFinite || shares <= 0 { continue }
            let secid = ((item["secid"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let code = ((item["code"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawName = ((item["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let effectiveSecid = secid.isEmpty ? code : secid
            guard !effectiveSecid.isEmpty else { continue }
            let detectedMkt = HaoziMarket.detect(from: effectiveSecid)
            guard let sym = (detectedMkt == .crypto ? effectiveSecid.lowercased() : toTencentSymbol(effectiveSecid, code: code)) else { continue }
            let name = rawName.isEmpty ? effectiveSecid : rawName
            let stopPrice = (item["stop_price"] as? Double)
                ?? (item["stopPrice"] as? Double)
                ?? Double((item["stop_price"] as? String) ?? "")
                ?? Double((item["stopPrice"] as? String) ?? "")
                ?? 0
            let safeStop = (stopPrice.isFinite && stopPrice > 0) ? stopPrice : 0
            out.append(CachedHoldingStop(
                secid: effectiveSecid,
                tencentSymbol: sym,
                name: name,
                stopPrice: safeStop,
                market: HaoziMarket.detect(from: effectiveSecid),
                isHolding: true
            ))
            if out.count >= limit { break }
        }
        return out
    }

    /// Merge App Group multi-stock Dynamic Island watchlist (1–3 stocks, including watchlist & no-stop stocks)
    /// with all active holdings from autopilot_state.json (deduplicated).
    private static func loadMergedTrackedTargets() -> [CachedHoldingStop] {
        var merged: [CachedHoldingStop] = []
        var indexBySymbol: [String: Int] = [:]

        // 1. Dynamic Island persisted watchlist (priority)
        let islandItems = HaoziLiveActivityManager.loadPersistedItems()
        for item in islandItems {
            let itemMkt = HaoziMarket.detect(from: item.secid)
            guard let sym = (itemMkt == .crypto ? item.secid.lowercased() : toTencentSymbol(item.secid)) else { continue }
            if indexBySymbol[sym] == nil {
                indexBySymbol[sym] = merged.count
                merged.append(CachedHoldingStop(
                    secid: item.secid,
                    tencentSymbol: sym,
                    name: item.name,
                    stopPrice: item.stopPrice > 0 ? item.stopPrice : 0,
                    market: HaoziMarket.detect(from: item.secid),
                    isHolding: false
                ))
            }
        }

        // 2. Autopilot holdings (upgrade isHolding & stopPrice if already present)
        let holdings = loadCachedHoldings(limit: 50)
        for h in holdings {
            if let idx = indexBySymbol[h.tencentSymbol] {
                let prev = merged[idx]
                merged[idx] = CachedHoldingStop(
                    secid: prev.secid,
                    tencentSymbol: prev.tencentSymbol,
                    name: prev.name.isEmpty ? h.name : prev.name,
                    stopPrice: h.stopPrice > 0 ? h.stopPrice : prev.stopPrice,
                    market: prev.market,
                    isHolding: true
                )
            } else {
                indexBySymbol[h.tencentSymbol] = merged.count
                merged.append(h)
            }
        }
        return merged
    }

    private static func parseTencentQuotes(from text: String) -> [String: TencentQuote] {
        var quotes: [String: TencentQuote] = [:]
        for line in text.components(separatedBy: "\n") {
            guard let eqRange = line.range(of: "=") else { continue }
            let lhs = line[..<eqRange.lowerBound]
            guard let vRange = lhs.range(of: "v_") else { continue }
            let _raw_sym = String(lhs[vRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let sym: String = {
                if let dIdx = _raw_sym.lastIndex(of: "."),
                   _raw_sym[_raw_sym.index(after: dIdx)...].allSatisfy({ $0.isLetter }) {
                    return String(_raw_sym[..<dIdx])
                }
                return _raw_sym
            }()
            let rhs = String(line[eqRange.upperBound...])
            guard let firstQ = rhs.firstIndex(of: "\""),
                  let lastQ = rhs.lastIndex(of: "\""),
                  firstQ < lastQ else { continue }
            let body = String(rhs[rhs.index(after: firstQ)..<lastQ])
            let parts = body.components(separatedBy: "~")
            let rawPx = parts.count > 3 ? (Double(parts[3]) ?? 0.0) : 0.0
            let prevClose = parts.count > 4 ? (Double(parts[4]) ?? 0.0) : 0.0
            let isSuspended = !(rawPx > 0 && rawPx.isFinite) && (prevClose > 0 && prevClose.isFinite)
            let px = isSuspended ? prevClose : rawPx
            if px > 0, px.isFinite {
                let changePct: Double
                if isSuspended {
                    changePct = 0.0
                } else if parts.count > 32, let pct = Double(parts[32]), pct.isFinite {
                    changePct = pct
                } else if prevClose > 0, prevClose.isFinite {
                    changePct = ((px - prevClose) / prevClose) * 100.0
                } else {
                    changePct = 0.0
                }
                quotes[sym] = TencentQuote(price: px, changePct: changePct)
            }
        }
        return quotes
    }

    private static func formatHHmm(_ date: Date = Date()) -> String {
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        df.dateFormat = "HH:mm"
        return df.string(from: date)
    }

    private static func formatTradingDay(_ date: Date = Date()) -> String {
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        df.dateFormat = "yyyy-MM-dd"
        return df.string(from: date)
    }

    private static func currencySymbol(for market: HaoziMarket) -> String {
        switch market {
        case .cn: return "¥"
        case .hk: return "HK$"
        case .us, .crypto: return "$"
        }
    }

    private static func buildNotifyFingerprint(
        snap: HaoziWidgetSnapshot,
        holdings: [CachedHoldingStop]
    ) -> String {
        let tradingDay = formatTradingDay()
        let sorted = holdings.sorted { $0.secid < $1.secid }
        let secidSet = sorted.map(\.secid).joined(separator: ",")
        let stopSet = sorted.map { haoziFormatPrice($0.stopPrice, secid: $0.secid, includeSymbol: false) }.joined(separator: ",")
        return "\(tradingDay)|\(secidSet)|\(snap.riskLevel)|\(stopSet)"
    }

    private static func deliverSnapshotNotificationIfNeeded(
        snap: HaoziWidgetSnapshot,
        holdings: [CachedHoldingStop] = [],
        completeOnce: @escaping @Sendable (Bool) -> Void
    ) {
        // v20.5.0: 后台仅在存在实际买卖待办或高危破止损时提醒，不对一般波动/提示性 warn 打扰
        let hasStopDanger = (snap.riskLevel == "danger") || snap.stopLineSummary.contains("破止损")
        guard snap.todoCount > 0 || hasStopDanger else {
            completeOnce(true)
            return
        }
        let fingerprint = buildNotifyFingerprint(snap: snap, holdings: holdings)
        let initialDefaults = HaoziSharedPrefs.sharedDefaults()
        let lastFp = initialDefaults.string(forKey: lastFingerprintKey)
        // v20.5.0: 同一交易日内同一持仓止损指纹仅提醒一次，彻底杜绝每 15 分钟 BGTask 巡检重复弹窗
        // [DO_NOT_DELETE] 同交易日同持仓止损指纹去重，防止后台每 15 分钟 BGTask 巡检重复弹出同一破位告警
        if lastFp == fingerprint {
            completeOnce(true)
            return
        }

        let isHighRisk = (snap.riskLevel == "danger")
            || snap.stopLineSummary.contains("破止损")
            || snap.stopLineSummary.contains("🚨")
        let privacyMasked = HaoziWidgetSnapshotStore.isPrivacyMaskEnabled()
        let content = UNMutableNotificationContent()
        if privacyMasked {
            content.title = isHighRisk ? "🚨 浩子搞钱助手 · 高危风控提醒" : "浩子搞钱助手 · 盘中风控巡检"
            content.body = isHighRisk
                ? "隐私模式已开启 · 检测到持仓触发高危风控提醒，请打开 App 查看"
                : "隐私模式已开启 · 检测到持仓触发风控提醒，请打开 App 查看"
        } else {
            content.title = isHighRisk ? "🚨 浩子搞钱助手 · 高危止损预警" : "浩子搞钱助手 · 盘中风控巡检"
            let actionLead = snap.primaryAction.isEmpty ? "今日待办 \(snap.todoCount) 笔" : snap.primaryAction
            content.body = "\(actionLead) · \(snap.stopLineSummary)（大盘：\(snap.marketHeadline)）"
        }
        content.sound = .default
        if privacyMasked {
            content.userInfo["deepLink"] = "haozi://autopilot"
        } else if let primarySecid = holdings.first?.secid.trimmingCharacters(in: .whitespacesAndNewlines),
                  !primarySecid.isEmpty {
            var comps = URLComponents()
            comps.scheme = "haozi"
            comps.host = "stock"
            comps.queryItems = [URLQueryItem(name: "secid", value: primarySecid)]
            if let deepLinkStr = comps.url?.absoluteString {
                content.userInfo["deepLink"] = deepLinkStr
            }
        }
        if isHighRisk, #available(iOS 15.0, *) {
            content.interruptionLevel = .active
        }
        let req = UNNotificationRequest(
            identifier: "haozi_bg_\(formatTradingDay())_\(snap.riskLevel)",
            content: content,
            trigger: nil
        )
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            let allowed: Bool
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                allowed = true
            default:
                allowed = false
            }
            guard allowed else {
                completeOnce(true)
                return
            }
            center.add(req) { error in
                if error == nil {
                    let cbDefaults = HaoziSharedPrefs.sharedDefaults()
                    cbDefaults.set(fingerprint, forKey: lastFingerprintKey)
                    cbDefaults.set(Date().timeIntervalSince1970, forKey: lastNotifyTsKey)
                }
                completeOnce(error == nil)
            }
        }
    }

    static func ensureNotificationAuthIfNeeded() {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            if settings.authorizationStatus == .notDetermined {
                center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
            }
        }
    }

    static func hasExplicitBgMonitorOptIn() -> Bool {
        let groupDefaults = HaoziSharedPrefs.groupDefaults
        if let val = groupDefaults?.object(forKey: bgMonitorEnabledKey) as? Bool {
            return val
        }
        if let val = UserDefaults.standard.object(forKey: bgMonitorEnabledKey) as? Bool {
            return val
        }
        return false
    }

    static func requestNotificationAuthIfMonitoringEnabled() {
        if hasExplicitBgMonitorOptIn() {
            ensureNotificationAuthIfNeeded()
        }
    }

    private static func fetchLanPcSignalOverlayIfAvailable() async -> [String: (stopPrice: Double, signalAction: String, signalLabel: String)] {
        let base = HaoziSharedPrefs.lanPcBaseUrl
        guard !base.isEmpty,
              let url = URL(string: base.hasSuffix("/") ? "\(base)api/monitor/status?include_events=0" : "\(base)/api/monitor/status?include_events=0") else {
            return [:]
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2.5
        req.cachePolicy = .reloadIgnoringLocalCacheData
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
                  let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let shield = obj["holdings_shield"] as? [[String: Any]] else {
                return [:]
            }
            var out: [String: (stopPrice: Double, signalAction: String, signalLabel: String)] = [:]
            for row in shield {
                guard let secid = row["secid"] as? String, !secid.isEmpty else { continue }
                let sp = (row["stop_price"] as? Double) ?? (row["stop_price"] as? NSNumber)?.doubleValue ?? 0.0
                let act = (row["action"] as? String) ?? ""
                let lbl = (row["action_label"] as? String) ?? ""
                out[secid] = (stopPrice: sp > 0 ? sp : 0.0, signalAction: act, signalLabel: lbl)
            }
            return out
        } catch {
            return [:]
        }
    }

    private final class ProcessingTaskBox: @unchecked Sendable {
        let task: BGProcessingTask
        init(_ task: BGProcessingTask) { self.task = task }
    }

    static func register() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: processingTaskIdentifier, using: nil) { task in
            guard let procTask = task as? BGProcessingTask else {
                task.setTaskCompleted(success: false)
                return
            }
            let procTaskBox = ProcessingTaskBox(procTask)
            _ = scheduleNext()
            guard isBgMonitorEnabled() else {
                procTaskBox.task.setTaskCompleted(success: true)
                return
            }
            let doneFlag = OneShotFlag()
            let taskBox = TaskBox()
            let completeOnce: @Sendable (Bool) -> Void = { ok in
                guard doneFlag.claim() else { return }
                taskBox.cancel()
                procTaskBox.task.setTaskCompleted(success: ok)
            }
            procTaskBox.task.expirationHandler = { completeOnce(false) }
            let work = Task {
                let allTargets = loadMergedTrackedTargets()
                guard !allTargets.isEmpty else {
                    completeOnce(true)
                    return
                }
                let qMap = await HaoziSharedQuoteEngine.fetchQuoteMap(for: allTargets.map(\.secid))
                guard !Task.isCancelled, !qMap.isEmpty else {
                    completeOnce(false)
                    return
                }
                let nowDone = Date()
                let isClosed = !isAnyTrackedMarketOpen(secids: allTargets.map(\.secid), now: nowDone)
                // Always persist fresh quotes for Widget-only users (even if Dynamic Island is off)
                var mergedWidget = HaoziSharedPrefs.loadWidgetWatchlistItems()
                if !mergedWidget.isEmpty {
                    mergedWidget = mergedWidget.map { item in
                        guard let q = qMap[item.secid], q.price.isFinite, q.price > 0 else { return item }
                        let buf = item.stopPrice > 0 ? ((q.price - item.stopPrice) / q.price) * 100.0 : item.bufferPct
                        return HaoziIslandStockItem(
                            secid: item.secid, name: item.name, price: q.price, changePct: q.changePct.isFinite ? q.changePct : item.changePct,
                            stopPrice: item.stopPrice, bufferPct: buf, signalAction: item.signalAction, signalLabel: item.signalLabel, targetPrice: item.targetPrice
                        )
                    }
                    HaoziSharedPrefs.saveWidgetWatchlistItems(mergedWidget)
                }
                HaoziSharedPrefs.lastWidgetFetchTimestamp = nowDone.timeIntervalSince1970
                await HaoziLiveActivityManager.syncFromBackground(quoteMap: qMap, isMarketClosed: isClosed)
                HaoziSharedPrefs.lastBgRefreshTimestamp = nowDone.timeIntervalSince1970
                if isClosed, let settledToken = HaoziSharedPrefs.postCloseSettlementToken(for: allTargets.map(\.secid), at: nowDone) {
                    HaoziSharedPrefs.lastPostCloseSettledDay = settledToken
                }
                await MainActor.run {
                    HaoziLiveActivityManager.reloadWidgetsThrottled(force: true)
                }
                completeOnce(true)
            }
            taskBox.setAsyncTask(work)
        }

        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: nil) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            let refreshTaskBox = RefreshTaskBox(refreshTask)
            _ = scheduleNext()
            let doneFlag = OneShotFlag()
            let taskBox = TaskBox()
            let completeOnce: @Sendable (Bool) -> Void = { success in
                guard doneFlag.claim() else { return }
                taskBox.cancel()
                refreshTaskBox.task.setTaskCompleted(success: success)
            }

            refreshTaskBox.task.expirationHandler = {
                completeOnce(false)
            }

            // Respect user disable toggle even if an already-queued BG task wakes up
            guard isBgMonitorEnabled() else {
                completeOnce(true)
                return
            }

            let now = Date()
            let allTargets = loadMergedTrackedTargets()
            let openTargets = allTargets.filter { $0.market.isOpen(at: now) }

            // Market-aware post-close settlement guard (CN / HK / US EST+EDT / mixed): do 1 final fetch per market close
            let postCloseTokenBg = HaoziSharedPrefs.postCloseSettlementToken(
                for: allTargets.map(\.secid),
                at: now
            )
            let needsPostCloseBg = openTargets.isEmpty
                && !allTargets.isEmpty
                && postCloseTokenBg != nil
                && HaoziSharedPrefs.lastPostCloseSettledDay != postCloseTokenBg
            if openTargets.isEmpty && !needsPostCloseBg {
                let closeWork = Task { @MainActor in
                    await HaoziLiveActivityManager.markMarketClosedIfNeeded()
                    completeOnce(true)
                }
                taskBox.setAsyncTask(closeWork)
                return
            }
            let effectiveTargets = openTargets.isEmpty ? allTargets : openTargets

            let baseSnap = HaoziWidgetSnapshotStore.load()
            let bgFetchTask = Task {
                async let _lanOverlayTask = fetchLanPcSignalOverlayIfAvailable()
                let quoteMap = await HaoziSharedQuoteEngine.fetchQuoteMap(for: effectiveTargets.map(\.secid))
                let lanOverlay = await _lanOverlayTask
                guard !Task.isCancelled else {
                    completeOnce(false)
                    return
                }
                guard !quoteMap.isEmpty else {
                    completeOnce(false)
                    return
                }

                // Evaluate stop-loss breach / warning on active holdings with stopPrice > 0
                let openHoldingTargets = openTargets.filter(\.isHolding)
                let openStopHoldingTargets = openHoldingTargets.filter { $0.stopPrice > 0 }
                var fetchedOpenHoldingCount = 0
                var fetchedOpenStopHoldingCount = 0
                var breached: [(CachedHoldingStop, Double, Double)] = []
                var minBufItem: (CachedHoldingStop, Double, Double)? = nil
                var topPricedItem: (CachedHoldingStop, Double, Double)? = nil
                var islandQuoteMap: [String: (price: Double, changePct: Double)] = [:]
                var freshHoldingWidgetItems: [HaoziIslandStockItem] = []
                let existingCombined = HaoziSharedPrefs.loadWidgetWatchlistItems() + HaoziSharedPrefs.loadPersistedIslandItems()
                let existingMap = Dictionary(existingCombined.map { ($0.secid, $0) }, uniquingKeysWith: { first, _ in first })
                for target in effectiveTargets {
                    guard let q = quoteMap[target.secid], q.price > 0 else { continue }
                    let px = q.price
                    if target.isHolding {
                        fetchedOpenHoldingCount += 1
                        if target.stopPrice > 0 {
                            fetchedOpenStopHoldingCount += 1
                        }
                    }
                    islandQuoteMap[target.secid] = (price: px, changePct: q.changePct)
                    if topPricedItem == nil {
                        topPricedItem = (target, px, q.changePct)
                    }
                    let bufPct: Double = target.stopPrice > 0
                        ? ((px - target.stopPrice) / px) * 100.0
                        : 99.0
                    if target.isHolding && freshHoldingWidgetItems.count < 6 {
                        let prevItem = existingMap[target.secid]
                        let lanItem = lanOverlay[target.secid]
                        let effStop = (lanItem?.stopPrice ?? 0) > 0 ? (lanItem?.stopPrice ?? target.stopPrice) : target.stopPrice
                        let effBuf = effStop > 0 ? ((px - effStop) / px) * 100.0 : bufPct
                        let lanAction = (lanItem?.signalAction).flatMap { $0.isEmpty ? nil : $0 }
                        let lanLabel = (lanItem?.signalLabel).flatMap { $0.isEmpty ? nil : $0 }
                        freshHoldingWidgetItems.append(HaoziIslandStockItem(
                            secid: target.secid,
                            name: target.name,
                            price: px,
                            changePct: q.changePct,
                            stopPrice: effStop,
                            bufferPct: effBuf,
                            signalAction: lanAction ?? (prevItem?.signalAction ?? ""),
                            signalLabel: lanLabel ?? (prevItem?.signalLabel ?? ""),
                            targetPrice: prevItem?.targetPrice ?? 0
                        ))
                    }
                    guard target.isHolding, target.stopPrice > 0 else { continue }
                    if let curMin = minBufItem {
                        if bufPct < curMin.2 {
                            minBufItem = (target, px, bufPct)
                        }
                    } else {
                        minBufItem = (target, px, bufPct)
                    }
                    if px <= target.stopPrice {
                        breached.append((target, px, bufPct))
                    }
                }

                let breachedSnapshot = breached
                let minBufSnapshot = minBufItem
                let topPricedSnapshot = topPricedItem
                let islandQuoteSnapshot = islandQuoteMap
                let widgetHoldingsSnapshot = freshHoldingWidgetItems

                guard !Task.isCancelled else {
                    completeOnce(false)
                    return
                }

                // 1. Reuse fetched quotes to sync Dynamic Island (1–3 stocks) without duplicate network call
                let bgIsClosed = openTargets.isEmpty
                await HaoziLiveActivityManager.syncFromBackground(
                    quoteMap: islandQuoteSnapshot,
                    isMarketClosed: bgIsClosed
                )
                HaoziSharedPrefs.lastBgRefreshTimestamp = Date().timeIntervalSince1970
                if bgIsClosed, let settledToken = postCloseTokenBg {
                    HaoziSharedPrefs.lastPostCloseSettledDay = settledToken
                }
                guard !Task.isCancelled else {
                    completeOnce(false)
                    return
                }

                    // 1b. P1-5: Sync top-3 active holdings into widgetWatchlistKey even when Dynamic Island is off
                    if !widgetHoldingsSnapshot.isEmpty {
                        var mergedWidget = HaoziSharedPrefs.loadWidgetWatchlistItems()
                        for fresh in widgetHoldingsSnapshot {
                            if let idx = mergedWidget.firstIndex(where: { $0.secid == fresh.secid }) {
                                mergedWidget[idx] = fresh
                            } else if mergedWidget.count < 6 {
                                mergedWidget.append(fresh)
                            }
                        }
                        HaoziSharedPrefs.saveWidgetWatchlistItems(mergedWidget.isEmpty ? widgetHoldingsSnapshot : mergedWidget)
                        HaoziSharedPrefs.lastWidgetFetchTimestamp = Date().timeIntervalSince1970
                    }

                    // 2 & 3. Update WidgetKit snapshot + trigger stop-loss notification if needed
                    let privacyMasked = HaoziWidgetSnapshotStore.isPrivacyMaskEnabled()
                    let hasClosedMarketTargets = openTargets.count < allTargets.count
                    let hasIncompleteHoldingFetch = (fetchedOpenHoldingCount == 0)
                        || (fetchedOpenHoldingCount < openHoldingTargets.count)
                        || (fetchedOpenStopHoldingCount < openStopHoldingTargets.count)
                    let hasUnverifiedHoldings = hasClosedMarketTargets || hasIncompleteHoldingFetch
                    let baseRiskLower = (baseSnap?.riskLevel ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    let baseIsDanger = (baseRiskLower == "danger")
                    let baseIsWarn = (baseRiskLower == "warn" || baseRiskLower == "warning")
                    let baseHasAlertOrTodo = baseIsDanger || baseIsWarn || ((baseSnap?.todoCount ?? 0) > 0)
                    if let firstBreach = breachedSnapshot.first {
                        let h = firstBreach.0
                        let px = firstBreach.1
                        let topSummary = privacyMasked
                            ? "持仓已隐藏 · ****"
                            : "\(h.name) \(haoziFormatPrice(px, secid: h.secid))"
                        let summary = privacyMasked
                            ? "🚨 隐私模式已开启 · 检测到 \(breachedSnapshot.count) 笔持仓触发高危风控提醒"
                            : "🚨 \(h.name) 现价 \(haoziFormatPrice(px, secid: h.secid)) 已破止损 \(haoziFormatPrice(h.stopPrice, secid: h.secid))"
                        let actionText = privacyMasked
                            ? "🚨 请打开 App 核对高危风控提醒"
                            : "🚨 立即核对 \(h.name) 破止损卖出"
                        let updated = HaoziWidgetSnapshot(
                            updatedAt: formatHHmm(),
                            marketHeadline: baseSnap?.marketHeadline ?? "盘中监控",
                            marketScore: baseSnap?.marketScore ?? 0,
                            targetSlots: baseSnap?.targetSlots ?? 3,
                            todoCount: max(baseSnap?.todoCount ?? 0, breachedSnapshot.count),
                            topHoldingSummary: topSummary,
                            stopLineSummary: summary,
                            primaryAction: actionText,
                            riskLevel: "danger",
                            isOffline: false
                        )
                        HaoziWidgetSnapshotStore.save(updated)
                        deliverSnapshotNotificationIfNeeded(snap: updated, holdings: breachedSnapshot.map(\.0), completeOnce: completeOnce)
                        return
                    }

                    if let minItem = minBufSnapshot, minItem.2 < 2.0 {
                        let h = minItem.0
                        let px = minItem.1
                        let preserveClosedDanger = hasUnverifiedHoldings && baseIsDanger
                        let topSummary = privacyMasked
                            ? "持仓已隐藏 · ****"
                            : "\(h.name) \(haoziFormatPrice(px, secid: h.secid))"
                        let stopSummary: String
                        let actionText: String
                        if preserveClosedDanger {
                            stopSummary = privacyMasked
                                ? "🚨 隐私模式已开启 · 检测到持仓触发高危风控提醒"
                                : (baseSnap?.stopLineSummary ?? String(format: "⚠ %@ 距止损仅 %.1f%%（%@）", h.name, minItem.2, haoziFormatPrice(h.stopPrice, secid: h.secid)))
                            actionText = privacyMasked
                                ? "🚨 请打开 App 核对高危风控提醒"
                                : (baseSnap?.primaryAction ?? "盯紧 \(h.name) 止损防线")
                        } else {
                            stopSummary = privacyMasked
                                ? "⚠ 隐私模式已开启 · 有持仓接近止损防线，请打开 App 查看"
                                : String(format: "⚠ %@ 距止损仅 %.1f%%（%@）", h.name, minItem.2, haoziFormatPrice(h.stopPrice, secid: h.secid))
                            actionText = privacyMasked
                                ? "请打开 App 核对止损防线"
                                : "盯紧 \(h.name) 止损防线"
                        }
                        let updated = HaoziWidgetSnapshot(
                            updatedAt: formatHHmm(),
                            marketHeadline: baseSnap?.marketHeadline ?? "盘中监控",
                            marketScore: baseSnap?.marketScore ?? 0,
                            targetSlots: baseSnap?.targetSlots ?? 3,
                            todoCount: baseSnap?.todoCount ?? 0,
                            topHoldingSummary: topSummary,
                            stopLineSummary: stopSummary,
                            primaryAction: actionText,
                            riskLevel: preserveClosedDanger ? "danger" : "warn",
                            isOffline: false
                        )
                        HaoziWidgetSnapshotStore.save(updated)
                        deliverSnapshotNotificationIfNeeded(snap: updated, holdings: [h], completeOnce: completeOnce)
                        return
                    }

                    // Even when fetched holdings are healthy, never downgrade "danger"/alert or clear todoCount
                    // when any holding market is closed OR any open holding failed to fetch quotes.
                    if let existing = baseSnap {
                        var refreshed = existing
                        refreshed.updatedAt = formatHHmm()
                        refreshed.isOffline = false
                        let existingRiskLower = existing.riskLevel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        let wasAlertState = (existingRiskLower == "danger" || existingRiskLower == "warn" || existingRiskLower == "warning")
                        let preserveUnverifiedAlert = hasUnverifiedHoldings && baseHasAlertOrTodo
                        if preserveUnverifiedAlert {
                            // Preserve existing riskLevel, todoCount, stopLineSummary, and primaryAction for closed markets
                            if privacyMasked {
                                refreshed.topHoldingSummary = "持仓已隐藏 · ****"
                                if existingRiskLower == "danger" {
                                    refreshed.stopLineSummary = "🚨 隐私模式已开启 · 检测到持仓触发高危风控提醒"
                                    refreshed.primaryAction = "🚨 请打开 App 核对高危风控提醒"
                                } else if existingRiskLower == "warn" || existingRiskLower == "warning" {
                                    refreshed.stopLineSummary = "⚠ 隐私模式已开启 · 有持仓接近止损防线，请打开 App 查看"
                                    refreshed.primaryAction = "请打开 App 核对止损防线"
                                } else {
                                    refreshed.stopLineSummary = "隐私模式已开启 · 请打开 App 查看待办"
                                    refreshed.primaryAction = "隐私模式已开启 · 请打开 App 查看"
                                }
                            } else if let top = topPricedSnapshot {
                                let pct = abs(top.2) < 0.005 ? 0.0 : top.2
                                let sign = pct >= 0 ? "+" : ""
                                refreshed.topHoldingSummary = String(format: "%@ %@ (%@%.2f%%)", top.0.name, haoziFormatPrice(top.1, secid: top.0.secid), sign, pct)
                            }
                        } else {
                            if existingRiskLower == "danger" {
                                refreshed.todoCount = 0
                            }
                            if privacyMasked {
                                refreshed.riskLevel = "safe"
                                refreshed.topHoldingSummary = "持仓已隐藏 · ****"
                                refreshed.stopLineSummary = "隐私模式已开启 · 持仓防线正常"
                                let hasStaleAlert = refreshed.primaryAction.hasPrefix("🚨")
                                    || refreshed.primaryAction.hasPrefix("盯紧 ")
                                    || refreshed.primaryAction.contains("跌破防守止损线")
                                    || refreshed.primaryAction.contains("破止损卖出")
                                    || refreshed.primaryAction.contains("接近止损线")
                                    || refreshed.primaryAction.contains("高危风控信号")
                                    || refreshed.primaryAction.contains("核对止损防线")
                                    || refreshed.primaryAction.contains("优先清仓止损")
                                    || refreshed.primaryAction.contains("破位预警")
                                    || refreshed.primaryAction.contains("止损警戒")
                                    || refreshed.primaryAction.contains("已跌破止损线")
                                if wasAlertState || hasStaleAlert {
                                    refreshed.primaryAction = "持仓防线已恢复安全"
                                } else if !refreshed.primaryAction.isEmpty {
                                    refreshed.primaryAction = "隐私模式已开启 · 请打开 App 查看"
                                }
                            } else {
                                let hasStaleAlert = refreshed.primaryAction.hasPrefix("🚨")
                                    || refreshed.primaryAction.hasPrefix("盯紧 ")
                                    || refreshed.primaryAction.contains("跌破防守止损线")
                                    || refreshed.primaryAction.contains("破止损卖出")
                                    || refreshed.primaryAction.contains("接近止损线")
                                    || refreshed.primaryAction.contains("高危风控信号")
                                    || refreshed.primaryAction.contains("核对止损防线")
                                    || refreshed.primaryAction.contains("隐私模式")
                                    || refreshed.primaryAction.contains("优先清仓止损")
                                    || refreshed.primaryAction.contains("破位预警")
                                    || refreshed.primaryAction.contains("止损警戒")
                                    || refreshed.primaryAction.contains("已跌破止损线")
                                refreshed.riskLevel = "safe"
                                if let minItem = minBufSnapshot {
                                    refreshed.stopLineSummary = String(
                                        format: "🛡 最窄止损距：%@ +%.1f%%",
                                        minItem.0.name,
                                        max(0.0, minItem.2)
                                    )
                                } else if wasAlertState
                                    || refreshed.stopLineSummary.isEmpty
                                    || refreshed.stopLineSummary.contains("破止损")
                                    || refreshed.stopLineSummary.contains("最窄止损距")
                                    || refreshed.stopLineSummary.contains("隐私")
                                    || refreshed.stopLineSummary.contains("破位")
                                    || refreshed.stopLineSummary.contains("接近止损")
                                    || refreshed.stopLineSummary.contains("距止损")
                                    || refreshed.stopLineSummary.hasPrefix("⚠") {
                                    refreshed.stopLineSummary = "持仓防线正常"
                                }
                                if wasAlertState || hasStaleAlert {
                                    refreshed.primaryAction = "持仓防线已恢复安全"
                                }
                                if let top = topPricedSnapshot {
                                    let pct = abs(top.2) < 0.005 ? 0.0 : top.2
                                    let sign = pct >= 0 ? "+" : ""
                                    refreshed.topHoldingSummary = String(format: "%@ %@ (%@%.2f%%)", top.0.name, haoziFormatPrice(top.1, secid: top.0.secid), sign, pct)
                                }
                            }
                        }
                        HaoziWidgetSnapshotStore.save(refreshed, forceContentChanged: !widgetHoldingsSnapshot.isEmpty)
                        completeOnce(true)
                    } else if let top = topPricedSnapshot {
                        let pct = abs(top.2) < 0.005 ? 0.0 : top.2
                        let sign = pct >= 0 ? "+" : ""
                        let topSummary = privacyMasked
                            ? "持仓已隐藏 · ****"
                            : String(format: "%@ %@ (%@%.2f%%)", top.0.name, haoziFormatPrice(top.1, secid: top.0.secid), sign, pct)
                        let freshSnap = HaoziWidgetSnapshot(
                            updatedAt: formatHHmm(),
                            marketHeadline: "盘中监控",
                            marketScore: 0,
                            targetSlots: 3,
                            todoCount: 0,
                            topHoldingSummary: topSummary,
                            stopLineSummary: privacyMasked ? "隐私模式已开启 · 持仓防线正常" : "持仓防线正常",
                            primaryAction: "",
                            riskLevel: "safe",
                            isOffline: false
                        )
                        HaoziWidgetSnapshotStore.save(freshSnap)
                        completeOnce(true)
                    } else {
                        completeOnce(true)
                    }
            }
            taskBox.setAsyncTask(bgFetchTask)
        }
    }

    static func cancelAll() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier)
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: processingTaskIdentifier)
    }

    @discardableResult
    static func scheduleNext() -> Result<Void, Error> {
        guard isBgMonitorEnabled() else {
            cancelAll()
            return .success(())
        }

        let now = Date()
        let targets = loadMergedTrackedTargets()
        let trackedMarkets: Set<HaoziMarket> = targets.isEmpty
            ? [.cn]
            : Set(targets.map(\.market))
        let hasActiveIsland = HaoziSharedPrefs.islandAutoRenewEnabled || !HaoziSharedPrefs.loadPersistedIslandItems().isEmpty
        let anyOpen = trackedMarkets.contains(where: { $0.isOpen(at: now) })

        let earliestDate: Date
        if anyOpen {
            // Request 8m when Live Activity is active so DASD wakes closer to iOS's ~10-15m floor
            earliestDate = now.addingTimeInterval(hasActiveIsland ? 8 * 60 : 15 * 60)
        } else {
            let nextOpen = trackedMarkets
                .map { $0.nextOpenDate(after: now) }
                .min() ?? now.addingTimeInterval(6 * 3600)
            earliestDate = max(nextOpen, now.addingTimeInterval(15 * 60))
        }

        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: taskIdentifier)
        let req = BGAppRefreshTaskRequest(identifier: taskIdentifier)
        req.earliestBeginDate = earliestDate

        // Dual-lane: also schedule BGProcessingTask (30m trading / nextOpen closed) for deeper background sync
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: processingTaskIdentifier)
        let procReq = BGProcessingTaskRequest(identifier: processingTaskIdentifier)
        procReq.requiresNetworkConnectivity = true
        procReq.requiresExternalPower = false
        procReq.earliestBeginDate = anyOpen ? now.addingTimeInterval(30 * 60) : earliestDate
        try? BGTaskScheduler.shared.submit(procReq)

        do {
            try BGTaskScheduler.shared.submit(req)
            return .success(())
        } catch {
            return .failure(error)
        }
    }
}
