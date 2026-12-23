// =============================================================================
// @MODULE: HaoziEcosystemExtensions (灵动岛双守护进程、小组件快照存储与 Siri 深度链接路由)
// @RESPONSIBILITY: 实现 HaoziDeepLinkRouter 线程安全深度链接接力、HaoziWidgetSnapshotStore App Group 语义去重与 30s 节流刷新，以及 HaoziLiveActivityManager (@MainActor FIFO 互斥、最多 3 只标的、6s 轮播 + 10s 盘中/60s 休市双守护)。
// @DO_NOT_DELETE: 严禁移除 enqueueSerialized 串行互斥队列（防并发更新竞态）与休市零网络短路守卫；严禁绕过 reloadWidgetsThrottled 节流导致 WidgetKit 预算耗尽。
// @TROUBLESHOOTING: 若灵动岛卡在旧价格或停止轮播，排查 isAnyMarketLikelyOpen 是否误判休市、系统实时活动权限是否开启，或 activeIslandItemCount() 是否因系统回收归零。
// =============================================================================

import Foundation
import SwiftUI
import UIKit
#if canImport(WidgetKit)
import WidgetKit
#endif
#if canImport(ActivityKit)
import ActivityKit
#endif
#if canImport(AppIntents)
import AppIntents
#endif

extension Notification.Name {
    static let haoziDeepLinkEnqueued = Notification.Name("com.haozi.moneyhelper.deepLinkEnqueued")
}

/// Thread-safe pending deep link handoff between Siri AppIntents (openAppWhenRun) and SwiftUI scene activation.
// [CONTRACT] Siri AppIntents 与主 App 场景激活之间的线程安全深度链接接力队列
enum HaoziDeepLinkRouter {
    private final class PendingURLBox: @unchecked Sendable {
        private let lock = NSLock()
        private var url: URL?

        func set(_ newURL: URL?) {
            lock.lock()
            url = newURL
            lock.unlock()
        }

        func consume() -> URL? {
            lock.lock()
            let current = url
            url = nil
            lock.unlock()
            return current
        }
    }

    private static let box = PendingURLBox()

    static func enqueue(_ url: URL) {
        box.set(url)
        NotificationCenter.default.post(name: .haoziDeepLinkEnqueued, object: url)
    }

    static func consumePendingURL() -> URL? {
        box.consume()
    }
}

// MARK: - v13.2.0 Shared App Group Snapshot Store for WidgetKit & Siri
struct HaoziWidgetSnapshot: Codable, Equatable {
    var updatedAt: String
    var marketHeadline: String
    var marketScore: Int
    var targetSlots: Int
    var todoCount: Int
    var topHoldingSummary: String
    var stopLineSummary: String
    var primaryAction: String = ""
    var riskLevel: String = "safe"
    var isOffline: Bool = false

    init(
        updatedAt: String,
        marketHeadline: String,
        marketScore: Int,
        targetSlots: Int,
        todoCount: Int,
        topHoldingSummary: String,
        stopLineSummary: String,
        primaryAction: String = "",
        riskLevel: String = "safe",
        isOffline: Bool = false
    ) {
        self.updatedAt = updatedAt
        self.marketHeadline = marketHeadline
        self.marketScore = marketScore
        self.targetSlots = targetSlots
        self.todoCount = todoCount
        self.topHoldingSummary = topHoldingSummary
        self.stopLineSummary = stopLineSummary
        self.primaryAction = primaryAction
        self.riskLevel = riskLevel
        self.isOffline = isOffline
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        marketHeadline = try c.decodeIfPresent(String.self, forKey: .marketHeadline) ?? "平稳"
        marketScore = try c.decodeIfPresent(Int.self, forKey: .marketScore) ?? 0
        targetSlots = try c.decodeIfPresent(Int.self, forKey: .targetSlots) ?? 3
        todoCount = try c.decodeIfPresent(Int.self, forKey: .todoCount) ?? 0
        topHoldingSummary = try c.decodeIfPresent(String.self, forKey: .topHoldingSummary) ?? ""
        stopLineSummary = try c.decodeIfPresent(String.self, forKey: .stopLineSummary) ?? ""
        primaryAction = try c.decodeIfPresent(String.self, forKey: .primaryAction) ?? ""
        riskLevel = try c.decodeIfPresent(String.self, forKey: .riskLevel) ?? "safe"
        isOffline = try c.decodeIfPresent(Bool.self, forKey: .isOffline) ?? false
    }

    /// Semantic equality ignoring pure timestamp updates for WidgetKit reload deduplication.
    func hasSameContent(as other: HaoziWidgetSnapshot) -> Bool {
        marketHeadline == other.marketHeadline
            && marketScore == other.marketScore
            && targetSlots == other.targetSlots
            && todoCount == other.todoCount
            && topHoldingSummary == other.topHoldingSummary
            && stopLineSummary == other.stopLineSummary
            && primaryAction == other.primaryAction
            && riskLevel == other.riskLevel
            && isOffline == other.isOffline
    }
}

enum HaoziWidgetSnapshotStore {
    static var suiteName: String { HaoziSharedPrefs.appGroupId }
    static let storageKey = "haozi_v1000_widget_snapshot"
    static let colorModeKey = "haozi_color_mode"
    static let privacyMaskKey = "haozi_v1760_privacy_mask_enabled"
    private static let lastReloadTsKey = "haozi_v1021_widget_last_reload_ts"
    private static let minReloadInterval: TimeInterval = 30

    private static var defaults: UserDefaults {
        HaoziSharedPrefs.sharedDefaults()
    }

    static func saveColorMode(_ mode: String) {
        let norm = (mode.lowercased() == "intl") ? "intl" : "cn"
        let shared = HaoziSharedPrefs.sharedDefaults()
        let previous = shared.string(forKey: HaoziSharedPrefs.colorModeKey) ?? defaults.string(forKey: colorModeKey)
        defaults.set(norm, forKey: colorModeKey)
        shared.set(norm, forKey: HaoziSharedPrefs.colorModeKey)
        if previous != norm {
            #if canImport(WidgetKit)
            if #available(iOS 14.0, *) {
                defaults.set(Date().timeIntervalSince1970, forKey: lastReloadTsKey)
                WidgetCenter.shared.reloadAllTimelines()
            }
            #endif
            Task { @MainActor in
                await HaoziLiveActivityManager.forceRedrawActiveIslandNow()
            }
        }
    }

    // [DO_NOT_DELETE] 小组件快照语义去重 + 30s 刷新节流，避免频繁调用 reloadAllTimelines 触发系统限流
    static func save(_ snapshot: HaoziWidgetSnapshot, forceContentChanged: Bool = false) {
        let previous = load()
        if let data = try? JSONEncoder().encode(snapshot) {
            defaults.set(data, forKey: storageKey)
        }
        if !forceContentChanged, let prev = previous, prev.hasSameContent(as: snapshot) {
            return
        }

        let criticalChanged = forceContentChanged
            || (previous == nil)
            || (previous?.todoCount != snapshot.todoCount)
            || (previous?.marketHeadline != snapshot.marketHeadline)
            || (previous?.riskLevel != snapshot.riskLevel)
            || (previous?.primaryAction != snapshot.primaryAction)
            || (previous?.isOffline != snapshot.isOffline)
        let now = Date().timeIntervalSince1970
        let lastReloadTs = defaults.double(forKey: lastReloadTsKey)
        let shouldReload = criticalChanged || (now < lastReloadTs) || (now - lastReloadTs >= minReloadInterval)

        #if canImport(WidgetKit)
        if shouldReload, #available(iOS 14.0, *) {
            defaults.set(now, forKey: lastReloadTsKey)
            WidgetCenter.shared.reloadAllTimelines()
        }
        #endif
    }

    static func savePrivacyMask(_ enabled: Bool) {
        let previous = defaults.bool(forKey: privacyMaskKey)
        defaults.set(enabled, forKey: privacyMaskKey)
        if previous != enabled {
            #if canImport(WidgetKit)
            if #available(iOS 14.0, *) {
                defaults.set(Date().timeIntervalSince1970, forKey: lastReloadTsKey)
                WidgetCenter.shared.reloadAllTimelines()
            }
            #endif
            Task { @MainActor in
                await HaoziLiveActivityManager.forceRedrawActiveIslandNow()
            }
        }
    }

    static func isPrivacyMaskEnabled() -> Bool {
        defaults.bool(forKey: privacyMaskKey)
    }

    static func load() -> HaoziWidgetSnapshot? {
        guard let data = defaults.data(forKey: storageKey) else { return nil }
        return try? JSONDecoder().decode(HaoziWidgetSnapshot.self, from: data)
    }
}

// MARK: - v18.5.0 Live Activities (Dynamic Island) Multi-Stock Monitor & Native Dual Daemon (Up to 3 Stocks)
@MainActor
public enum HaoziLiveActivityManager {
    static let maxCount = 3
    static let watchlistStorageKey = "haozi_v1760_island_watchlist"
    static let activeIndexStorageKey = "haozi_v1760_island_active_index"
    private static let tradingStaleSeconds: TimeInterval = 2700
    private static let closedStaleSeconds: TimeInterval = 14400
    private static let rotationIntervalNanoseconds: UInt64 = 6_000_000_000
    private static let liveRefreshIntervalNanoseconds: UInt64 = 10_000_000_000
    private static let closedRefreshIntervalNanoseconds: UInt64 = 60_000_000_000
    private static let widgetReloadThrottleSeconds: TimeInterval = 180
    private static let daemonRetryDelayNanoseconds: UInt64 = 350_000_000

    // MARK: - Native Auto-Rotation + Live Quote Dual Daemon
    private static var rotationTask: Task<Void, Never>?
    private static var liveRefreshTask: Task<Void, Never>?
    private static var daemonRetryTask: Task<Void, Never>?
    private static var liveRefreshSleepingClosed: Bool = false
    private static var lastWidgetReloadDate: Date = .distantPast

    private static let timeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        formatter.dateFormat = "HH:mm"
        return formatter
    }()

    // MARK: - Serialized Anti-Race Queue (@MainActor FIFO Mutex)
    private static var isSerialBusy = false
    private static var serialWaiters: [CheckedContinuation<Void, Never>] = []

    // [DO_NOT_DELETE] @MainActor FIFO 串行互斥锁，防止并发轮播、前后台刷新与手动切换造成灵动岛状态撕裂
    private static func enqueueSerialized<T>(
        _ operation: @MainActor () async -> T
    ) async -> T {
        if isSerialBusy {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                serialWaiters.append(continuation)
            }
        } else {
            isSerialBusy = true
        }
        defer {
            if !serialWaiters.isEmpty {
                let next = serialWaiters.removeFirst()
                next.resume()
            } else {
                isSerialBusy = false
            }
        }
        return await operation()
    }

    // MARK: - App Group Multi-Stock Persistence
    private nonisolated static var sharedDefaults: UserDefaults {
        HaoziSharedPrefs.sharedDefaults()
    }

    nonisolated static func sanitizeItems(_ rawItems: [HaoziIslandStockItem]) -> [HaoziIslandStockItem] {
        var seen = Set<String>()
        var out: [HaoziIslandStockItem] = []
        for raw in rawItems {
            let cleanSecid = HaoziIslandStockItem.truncate(raw.secid, maxLength: 32)
            guard !cleanSecid.isEmpty, raw.price.isFinite, raw.price > 0 else { continue }
            guard !seen.contains(cleanSecid) else { continue }
            seen.insert(cleanSecid)
            let cleanName = HaoziIslandStockItem.truncate(raw.name, maxLength: 32)
            let displayName = cleanName.isEmpty ? cleanSecid : cleanName
            let safeChangePct = raw.changePct.isFinite ? raw.changePct : 0
            let safeStopPrice = (raw.stopPrice.isFinite && raw.stopPrice > 0) ? raw.stopPrice : 0
            let safeBufferPct: Double
            if raw.bufferPct.isFinite {
                safeBufferPct = raw.bufferPct
            } else if safeStopPrice > 0 {
                safeBufferPct = ((raw.price - safeStopPrice) / raw.price) * 100.0
            } else {
                safeBufferPct = 0
            }
            let safeSignalAction = HaoziIslandStockItem.truncate(raw.signalAction, maxLength: 16)
            let safeSignalLabel = HaoziIslandStockItem.truncate(raw.signalLabel, maxLength: 16)
            out.append(HaoziIslandStockItem(
                secid: cleanSecid,
                name: displayName,
                price: raw.price,
                changePct: safeChangePct,
                stopPrice: safeStopPrice,
                bufferPct: safeBufferPct,
                signalAction: safeSignalAction,
                signalLabel: safeSignalLabel,
                targetPrice: raw.targetPrice
            ))
            if out.count >= maxCount { break }
        }
        return out
    }

    nonisolated static func loadPersistedItems() -> [HaoziIslandStockItem] {
        guard let data = sharedDefaults.data(forKey: watchlistStorageKey),
              let decoded = try? JSONDecoder().decode([HaoziIslandStockItem].self, from: data) else {
            return []
        }
        return sanitizeItems(decoded)
    }

    nonisolated static func savePersistedItems(_ items: [HaoziIslandStockItem]) {
        let sanitized = sanitizeItems(items)
        if sanitized.isEmpty {
            sharedDefaults.removeObject(forKey: watchlistStorageKey)
            return
        }
        if let data = try? JSONEncoder().encode(sanitized) {
            sharedDefaults.set(data, forKey: watchlistStorageKey)
        }
        var mergedWidget = sanitized
        var seenSecids = Set(sanitized.map { $0.secid })
        for existing in HaoziSharedPrefs.loadWidgetWatchlistItems() where mergedWidget.count < 6 {
            if seenSecids.insert(existing.secid).inserted {
                mergedWidget.append(existing)
            }
        }
        HaoziSharedPrefs.saveWidgetWatchlistItems(mergedWidget)
    }

    nonisolated static func loadPersistedActiveIndex() -> Int {
        max(0, sharedDefaults.integer(forKey: activeIndexStorageKey))
    }

    nonisolated static func savePersistedActiveIndex(_ index: Int) {
        let safeIndex = max(0, index)
        sharedDefaults.set(safeIndex, forKey: activeIndexStorageKey)
        HaoziSharedPrefs.savePersistedActiveIndex(safeIndex)
    }

    nonisolated static func clearPersistedItems() {
        sharedDefaults.removeObject(forKey: watchlistStorageKey)
        sharedDefaults.removeObject(forKey: activeIndexStorageKey)
    }

    // MARK: - ActivityKit Helpers
    #if canImport(ActivityKit)
    @available(iOS 16.1, *)
    private static func reusableActivities() -> [Activity<HaoziHoldingActivityAttributes>] {
        let candidates = Activity<HaoziHoldingActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
        return candidates.sorted { lhs, rhs in
            if lhs.activityState == rhs.activityState { return false }
            return lhs.activityState == .active
        }
    }

    @available(iOS 16.1, *)
    private static func readState(from activity: Activity<HaoziHoldingActivityAttributes>) -> HaoziHoldingActivityAttributes.ContentState {
        if #available(iOS 16.2, *) {
            return activity.content.state
        } else {
            return activity.contentState
        }
    }

    @available(iOS 16.1, *)
    private static func endActivityImmediately(_ activity: Activity<HaoziHoldingActivityAttributes>) async {
        if #available(iOS 16.2, *) {
            await activity.end(nil, dismissalPolicy: .immediate)
        } else {
            await activity.end(dismissalPolicy: .immediate)
        }
    }
    #endif

    // MARK: - Native Live Daemon Helpers
    static func activeIslandItemCount() -> Int {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            guard ActivityAuthorizationInfo().areActivitiesEnabled,
                  let existing = reusableActivities().first else {
                return 0
            }
            let state = readState(from: existing)
            let resolved = sanitizeItems(
                state.resolvedItems(fallbackSecid: existing.attributes.secid, fallbackName: existing.attributes.name)
            )
            return resolved.isEmpty ? loadPersistedItems().count : resolved.count
        }
        #endif
        return 0
    }

    static func reloadWidgetsThrottled(force: Bool = false) {
        #if canImport(WidgetKit)
        if #available(iOS 14.0, *) {
            let now = Date()
            if force || now.timeIntervalSince(lastWidgetReloadDate) >= widgetReloadThrottleSeconds {
                lastWidgetReloadDate = now
                WidgetCenter.shared.reloadAllTimelines()
            }
        }
        #endif
    }

    public static func startLiveDaemonIfNeeded(allowRetry: Bool = true) {
        guard UIApplication.shared.applicationState == .active else {
            stopLiveDaemon()
            return
        }
        let count = activeIslandItemCount()
        guard count >= 1 else {
            rotationTask?.cancel()
            rotationTask = nil
            liveRefreshTask?.cancel()
            liveRefreshTask = nil
            liveRefreshSleepingClosed = false
            // Anti-race guard: ActivityKit's Activity.activities can transiently be empty right after request/resume
            if allowRetry && !loadPersistedItems().isEmpty {
                daemonRetryTask?.cancel()
                daemonRetryTask = Task { @MainActor in
                    do {
                        try await Task.sleep(nanoseconds: daemonRetryDelayNanoseconds)
                    } catch {
                        return
                    }
                    guard !Task.isCancelled else { return }
                    daemonRetryTask = nil
                    startLiveDaemonIfNeeded(allowRetry: false)
                }
            } else {
                daemonRetryTask?.cancel()
                daemonRetryTask = nil
            }
            return
        }
        daemonRetryTask?.cancel()
        daemonRetryTask = nil

        // 1. 6s Native Auto-Rotation Loop (active only when >= 2 stocks, zero idle drain)
        if count >= 2 {
            if rotationTask == nil || rotationTask?.isCancelled == true {
                rotationTask = Task { @MainActor in
                    while !Task.isCancelled {
                        do {
                            try await Task.sleep(nanoseconds: rotationIntervalNanoseconds)
                        } catch {
                            break
                        }
                        guard !Task.isCancelled else { break }
                        guard activeIslandItemCount() >= 2 else { break }
                        _ = await advanceActiveIndexIfMulti()
                    }
                    if !Task.isCancelled {
                        rotationTask = nil
                    }
                }
            }
        } else {
            rotationTask?.cancel()
            rotationTask = nil
        }

        // 2. 10s Trading / 60s Market-Closed Native Live Quote Refresh Loop (180s throttled WidgetKit reload)
        if liveRefreshTask == nil || liveRefreshTask?.isCancelled == true {
            liveRefreshTask = Task { @MainActor in
                while !Task.isCancelled {
                    let isClosedSleep = isIslandFullyClosedAndMarked()
                    liveRefreshSleepingClosed = isClosedSleep
                    let sleepNs = isClosedSleep
                        ? closedSleepNanoseconds()
                        : liveRefreshIntervalNanoseconds
                    do {
                        try await Task.sleep(nanoseconds: sleepNs)
                    } catch {
                        break
                    }
                    guard !Task.isCancelled else { break }
                    guard activeIslandItemCount() >= 1 else { break }
                    await refreshActiveIslandQuotesNow(advanceIndex: false)
                }
                if !Task.isCancelled {
                    liveRefreshSleepingClosed = false
                    liveRefreshTask = nil
                }
            }
        }
    }

    private static func closedSleepNanoseconds(now: Date = Date()) -> UInt64 {
        var items: [HaoziIslandStockItem] = []
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *),
           ActivityAuthorizationInfo().areActivitiesEnabled,
           let existing = reusableActivities().first {
            let state = readState(from: existing)
            items = sanitizeItems(
                state.resolvedItems(
                    fallbackSecid: existing.attributes.secid,
                    fallbackName: existing.attributes.name
                )
            )
        }
        #endif
        if items.isEmpty {
            items = loadPersistedItems()
        }
        guard !items.isEmpty else {
            return closedRefreshIntervalNanoseconds
        }
        let earliestOpen = items
            .map { HaoziMarket.detect(from: $0.secid).nextOpenDate(after: now) }
            .min()
        guard let earliest = earliestOpen else {
            return closedRefreshIntervalNanoseconds
        }
        let secondsToOpen = earliest.timeIntervalSince(now)
        let boundedSeconds = min(60.0, max(5.0, secondsToOpen))
        return UInt64(boundedSeconds * 1_000_000_000)
    }

    private static func isIslandFullyClosedAndMarked() -> Bool {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            guard ActivityAuthorizationInfo().areActivitiesEnabled,
                  let existing = reusableActivities().first else {
                return false
            }
            let state = readState(from: existing)
            guard state.isMarketClosed else { return false }
            var items = sanitizeItems(
                state.resolvedItems(
                    fallbackSecid: existing.attributes.secid,
                    fallbackName: existing.attributes.name
                )
            )
            if items.isEmpty {
                items = loadPersistedItems()
            }
            guard !items.isEmpty else { return false }
            return !HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: items.map(\.secid), now: Date())
        }
        #endif
        return false
    }

    /// Zero-network immediate redraw of active Dynamic Island (e.g., when privacy mask toggles offline)
    public static func forceRedrawActiveIslandNow() async {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            _ = await enqueueSerialized {
                guard ActivityAuthorizationInfo().areActivitiesEnabled,
                      let existing = reusableActivities().first else {
                    return false
                }
                let latestState = readState(from: existing)
                var items = sanitizeItems(
                    latestState.resolvedItems(
                        fallbackSecid: existing.attributes.secid,
                        fallbackName: existing.attributes.name
                    )
                )
                if items.isEmpty {
                    items = loadPersistedItems()
                }
                guard !items.isEmpty else { return false }
                _ = await _updateIfActiveMultiLocked(
                    items: items,
                    isMarketClosed: latestState.isMarketClosed,
                    activeIndex: latestState.activeIndex,
                    updatedAtOverride: latestState.updatedAtText.isEmpty ? nil : latestState.updatedAtText,
                    forceRedraw: true,
                    persistItems: false
                )
                return true
            }
        }
        #endif
    }

    public static func stopLiveDaemon() {
        daemonRetryTask?.cancel()
        daemonRetryTask = nil
        rotationTask?.cancel()
        rotationTask = nil
        liveRefreshTask?.cancel()
        liveRefreshTask = nil
        liveRefreshSleepingClosed = false
    }

    public static func refreshActiveIslandQuotesNow(advanceIndex: Bool = false) async {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            guard ActivityAuthorizationInfo().areActivitiesEnabled,
                  let initialActivity = reusableActivities().first else {
                stopLiveDaemon()
                return
            }

            let initialState = readState(from: initialActivity)
            var currentItems = sanitizeItems(
                initialState.resolvedItems(
                    fallbackSecid: initialActivity.attributes.secid,
                    fallbackName: initialActivity.attributes.name
                )
            )
            if currentItems.isEmpty {
                currentItems = loadPersistedItems()
            }
            guard !currentItems.isEmpty else {
                stopLiveDaemon()
                return
            }

            let isAnyMarketOpen = HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(
                for: currentItems.map(\.secid),
                now: Date()
            )
            // [CONTRACT] 全市场休市零网络短路门禁：已标记休市且无需轮播/恢复时直接返回，零电量与流量消耗
            if !isAnyMarketOpen {
                // Zero-network market-closed gate: already closed and no rotation/stale recovery needed -> return immediately
                if initialState.isMarketClosed
                    && !(advanceIndex && currentItems.count >= 2)
                    && initialActivity.activityState != .stale {
                    return
                }
                // Market just closed (or explicit rotation/stale recovery): update local state once without network traffic
                _ = await enqueueSerialized {
                    guard ActivityAuthorizationInfo().areActivitiesEnabled,
                          let existing = reusableActivities().first else {
                        stopLiveDaemon()
                        return false
                    }
                    let latestState = readState(from: existing)
                    var latestItems = sanitizeItems(
                        latestState.resolvedItems(
                            fallbackSecid: existing.attributes.secid,
                            fallbackName: existing.attributes.name
                        )
                    )
                    if latestItems.isEmpty {
                        latestItems = loadPersistedItems()
                    }
                    guard !latestItems.isEmpty else {
                        stopLiveDaemon()
                        return false
                    }
                    let rawIndex = (advanceIndex && latestItems.count >= 2)
                        ? (latestState.activeIndex + 1)
                        : latestState.activeIndex
                    let resolvedIndex = ((rawIndex % latestItems.count) + latestItems.count) % latestItems.count
                    _ = await _updateIfActiveMultiLocked(
                        items: latestItems,
                        isMarketClosed: true,
                        activeIndex: resolvedIndex,
                        updatedAtOverride: latestState.updatedAtText.isEmpty ? latestState.updatedAt : latestState.updatedAtText,
                        persistItems: false
                    )
                    return true
                }
                return
            }

            // Perform network fetch outside serialized mutex so manual taps/rotations never block
            let quoteResult = await HaoziSharedQuoteEngine.refreshItems(currentItems)
            guard !Task.isCancelled else { return }
            if quoteResult.didFetch {
                HaoziSharedPrefs.lastWidgetFetchTimestamp = Date().timeIntervalSince1970
            }

            var quoteBySecid: [String: HaoziIslandStockItem] = [:]
            var quoteByCode: [String: HaoziIslandStockItem] = [:]
            for item in quoteResult.items {
                quoteBySecid[item.secid] = item
                quoteByCode[normalizedCode(from: item.secid)] = item
            }

            let didUpdate: Bool = await enqueueSerialized {
                guard ActivityAuthorizationInfo().areActivitiesEnabled,
                      let existing = reusableActivities().first else {
                    stopLiveDaemon()
                    return false
                }
                let latestState = readState(from: existing)
                var latestItems = sanitizeItems(
                    latestState.resolvedItems(
                        fallbackSecid: existing.attributes.secid,
                        fallbackName: existing.attributes.name
                    )
                )
                if latestItems.isEmpty {
                    latestItems = loadPersistedItems()
                }
                guard !latestItems.isEmpty else {
                    stopLiveDaemon()
                    return false
                }

                let mergedItems: [HaoziIslandStockItem] = latestItems.map { item in
                    guard quoteResult.didFetch,
                          let refreshed = quoteBySecid[item.secid] ?? quoteByCode[normalizedCode(from: item.secid)],
                          refreshed.price.isFinite, refreshed.price > 0 else {
                        return item
                    }
                    let safeChange = refreshed.changePct.isFinite ? refreshed.changePct : item.changePct
                    let safeBuffer = item.stopPrice > 0
                        ? ((refreshed.price - item.stopPrice) / refreshed.price) * 100.0
                        : refreshed.bufferPct
                    return HaoziIslandStockItem(
                        secid: item.secid,
                        name: item.name,
                        price: refreshed.price,
                        changePct: safeChange,
                        stopPrice: item.stopPrice,
                        bufferPct: safeBuffer.isFinite ? safeBuffer : 0.0,
                        signalAction: item.signalAction,
                        signalLabel: item.signalLabel,
                        targetPrice: item.targetPrice
                    )
                }

                let isMarketOpen = HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(
                    for: mergedItems.map(\.secid),
                    now: Date()
                )
                let isMarketClosed = !isMarketOpen
                let rawIndex: Int
                if advanceIndex && mergedItems.count >= 2 {
                    rawIndex = latestState.activeIndex + 1
                } else {
                    rawIndex = latestState.activeIndex
                }
                let resolvedIndex = ((rawIndex % mergedItems.count) + mergedItems.count) % mergedItems.count

                let shouldPush = quoteResult.didFetch
                    || (advanceIndex && mergedItems.count >= 2)
                    || existing.activityState == .stale
                    || latestState.isMarketClosed != isMarketClosed
                guard shouldPush else {
                    return false
                }

                let updatedAtOverride = quoteResult.updatedAt.trimmingCharacters(in: .whitespacesAndNewlines)
                _ = await _updateIfActiveMultiLocked(
                    items: mergedItems,
                    isMarketClosed: isMarketClosed,
                    activeIndex: resolvedIndex,
                    updatedAtOverride: updatedAtOverride.isEmpty ? nil : updatedAtOverride
                )
                return true
            }

            if didUpdate || quoteResult.didFetch {
                reloadWidgetsThrottled(force: false)
            }
        }
        #endif
    }

    private static func itemToDict(_ item: HaoziIslandStockItem, updatedAt: String? = nil) -> [String: Any] {
        var dict: [String: Any] = [
            "secid": item.secid,
            "name": item.name,
            "price": item.price,
            "changePct": item.changePct,
            "stopPrice": item.stopPrice,
            "bufferPct": item.bufferPct,
            "signalAction": item.signalAction,
            "signalLabel": item.signalLabel,
            "targetPrice": item.targetPrice
        ]
        if let updatedAt = updatedAt {
            dict["updatedAt"] = updatedAt
        }
        return dict
    }

    private static func normalizedCode(from secid: String) -> String {
        let trimmed = secid.trimmingCharacters(in: .whitespacesAndNewlines)
        let mkt = HaoziMarket.detect(from: trimmed).rawValue
        if let dotIdx = trimmed.firstIndex(of: ".") {
            let prefix = String(trimmed[..<dotIdx]).lowercased()
            let suffix = String(trimmed[trimmed.index(after: dotIdx)...])
            let knownMarkets: Set<String> = ["0", "1", "105", "106", "107", "116", "124", "us", "hk", "sh", "sz", "bj", "crypto"]
            if knownMarkets.contains(prefix), !suffix.isEmpty {
                return "\(mkt):\(suffix.uppercased())"
            }
        }
        return "\(mkt):\(trimmed.uppercased())"
    }

    private static func classifyActivityError(_ error: Error) -> (code: String, message: String) {
        let desc = String(describing: error).lowercased()
        if desc.contains("denied") || desc.contains("disabled") || desc.contains("notenabled") || desc.contains("visibility") {
            return ("PERMISSION_DENIED", "系统未开启实时活动权限，请在 iOS 设置中开启「实时活动」")
        }
        if desc.contains("unsupported") {
            return ("UNSUPPORTED_OS", "当前系统版本或设备不支持灵动岛实时活动")
        }
        if desc.contains("maximum") || desc.contains("limit") || desc.contains("exceeded") {
            return ("LIMIT_EXCEEDED", "当前灵动岛实时活动数量已达系统上限，请先关闭其他实时活动后重试")
        }
        return ("LIMIT_EXCEEDED", "开启灵动岛实时盯盘失败，请检查实时活动数量或稍后重试")
    }

    // MARK: - Multi-Stock Core APIs (Serialized)
    static func startOrUpdateMulti(
        items: [HaoziIslandStockItem],
        isMarketClosed: Bool = false,
        activeIndex: Int? = nil
    ) async -> [String: Any] {
        await enqueueSerialized {
            await _startOrUpdateMultiLocked(items: items, isMarketClosed: isMarketClosed, activeIndex: activeIndex)
        }
    }

    private static func _startOrUpdateMultiLocked(
        items: [HaoziIslandStockItem],
        isMarketClosed: Bool,
        activeIndex: Int? = nil
    ) async -> [String: Any] {
        let sanitized = sanitizeItems(items)
        if sanitized.isEmpty {
            return await _endAllActivitiesLocked()
        }
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            guard ActivityAuthorizationInfo().areActivitiesEnabled else {
                return ["ok": false, "code": "PERMISSION_DENIED", "error": "系统未开启实时活动权限，请在 iOS 设置中开启「实时活动」"]
            }

            let reusable = reusableActivities()
            let existingActiveIdx = reusable.first.map { readState(from: $0).activeIndex }
            let rawIdx = activeIndex ?? existingActiveIdx ?? loadPersistedActiveIndex()
            let resolvedIndex = ((rawIdx % sanitized.count) + sanitized.count) % sanitized.count

            savePersistedItems(sanitized)
            savePersistedActiveIndex(resolvedIndex)

            let primary = sanitized[0]
            let updatedAt = timeFormatter.string(from: Date())
            let state = HaoziHoldingActivityAttributes.ContentState(
                price: primary.price,
                changePct: primary.changePct,
                stopPrice: primary.stopPrice,
                bufferPct: primary.bufferPct,
                updatedAt: updatedAt,
                items: sanitized,
                updatedAtText: updatedAt,
                isMarketClosed: isMarketClosed,
                activeIndex: resolvedIndex
            )
            let staleDate = Date().addingTimeInterval(isMarketClosed ? closedStaleSeconds : tradingStaleSeconds)

            if let existing = reusable.first {
                for extra in Activity<HaoziHoldingActivityAttributes>.activities where extra.id != existing.id {
                    await endActivityImmediately(extra)
                }
                if #available(iOS 16.2, *) {
                    let content = ActivityContent(state: state, staleDate: staleDate)
                    await existing.update(content)
                } else {
                    await existing.update(using: state)
                }
                HaoziSharedPrefs.islandAutoRenewEnabled = true
                HaoziSharedPrefs.lastIslandUpdateTimestamp = Date().timeIntervalSince1970
                if liveRefreshTask != nil,
                   liveRefreshSleepingClosed,
                   (!isMarketClosed || HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: sanitized.map(\.secid), now: Date())) {
                    liveRefreshTask?.cancel()
                    liveRefreshTask = nil
                    liveRefreshSleepingClosed = false
                }
                startLiveDaemonIfNeeded()
                return [
                    "ok": true,
                    "mode": "updated",
                    "count": sanitized.count,
                    "maxCount": maxCount,
                    "activeIndex": resolvedIndex,
                    "secids": sanitized.map(\.secid),
                    "items": sanitized.map { itemToDict($0) },
                    "secid": primary.secid,
                    "name": primary.name,
                    "updatedAt": updatedAt,
                    "isMarketClosed": isMarketClosed
                ]
            }

            for old in Activity<HaoziHoldingActivityAttributes>.activities {
                await endActivityImmediately(old)
            }

            let attrs = HaoziHoldingActivityAttributes(secid: primary.secid, name: primary.name)
            do {
                if #available(iOS 16.2, *) {
                    let content = ActivityContent(state: state, staleDate: staleDate)
                    _ = try Activity<HaoziHoldingActivityAttributes>.request(attributes: attrs, content: content, pushType: nil)
                } else {
                    _ = try Activity<HaoziHoldingActivityAttributes>.request(attributes: attrs, contentState: state, pushType: nil)
                }
                HaoziSharedPrefs.islandAutoRenewEnabled = true
                HaoziSharedPrefs.lastIslandUpdateTimestamp = Date().timeIntervalSince1970
                startLiveDaemonIfNeeded()
                return [
                    "ok": true,
                    "mode": "started",
                    "count": sanitized.count,
                    "maxCount": maxCount,
                    "activeIndex": resolvedIndex,
                    "secids": sanitized.map(\.secid),
                    "items": sanitized.map { itemToDict($0) },
                    "secid": primary.secid,
                    "name": primary.name,
                    "updatedAt": updatedAt,
                    "isMarketClosed": isMarketClosed
                ]
            } catch {
                let classified = classifyActivityError(error)
                return ["ok": false, "code": classified.code, "error": classified.message]
            }
        }
        #endif
        return ["ok": false, "code": "UNSUPPORTED_OS", "error": "当前系统版本不支持灵动岛实时活动"]
    }

    static func updateIfActiveMulti(
        items: [HaoziIslandStockItem],
        isMarketClosed: Bool = false,
        activeIndex: Int? = nil
    ) async -> [String: Any] {
        await enqueueSerialized {
            let result = await _updateIfActiveMultiLocked(items: items, isMarketClosed: isMarketClosed, activeIndex: activeIndex)
            if (result["ok"] as? Bool) == true,
               let mode = result["mode"] as? String,
               mode != "none" {
                if liveRefreshTask != nil,
                   liveRefreshSleepingClosed,
                   (!isMarketClosed || HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: items.map(\.secid), now: Date())) {
                    liveRefreshTask?.cancel()
                    liveRefreshTask = nil
                    liveRefreshSleepingClosed = false
                }
                startLiveDaemonIfNeeded()
            }
            return result
        }
    }

    private static func areItemsVisuallyEqual(
        _ lhs: [HaoziIslandStockItem],
        _ rhs: [HaoziIslandStockItem]
    ) -> Bool {
        guard lhs.count == rhs.count else { return false }
        for (a, b) in zip(lhs, rhs) {
            if a.secid != b.secid
                || a.name != b.name
                || a.price != b.price
                || a.changePct != b.changePct
                || a.stopPrice != b.stopPrice
                || a.bufferPct != b.bufferPct
                || a.signalAction != b.signalAction
                || a.signalLabel != b.signalLabel
                || a.targetPrice != b.targetPrice
                || a.resolvedSignalAction != b.resolvedSignalAction
                || a.riskPriority != b.riskPriority {
                return false
            }
        }
        return true
    }

    private static func _updateIfActiveMultiLocked(
        items: [HaoziIslandStockItem],
        isMarketClosed: Bool,
        activeIndex: Int? = nil,
        updatedAtOverride: String? = nil,
        forceRedraw: Bool = false,
        persistItems: Bool = true
    ) async -> [String: Any] {
        let sanitized = sanitizeItems(items)
        guard !sanitized.isEmpty else {
            return ["ok": false, "code": "INVALID_PARAMS", "error": "缺少有效标的代码或实时价格"]
        }
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            guard ActivityAuthorizationInfo().areActivitiesEnabled else {
                return ["ok": false, "code": "PERMISSION_DENIED", "error": "系统未开启实时活动权限"]
            }
            let reusable = reusableActivities()
            guard let existing = reusable.first else {
                return ["ok": false, "code": "NOT_ACTIVE", "error": "当前未处于活跃灵动岛盯盘状态"]
            }
            for extra in Activity<HaoziHoldingActivityAttributes>.activities where extra.id != existing.id {
                await endActivityImmediately(extra)
            }

            let prevState = readState(from: existing)
            let prevItems = sanitizeItems(
                prevState.resolvedItems(
                    fallbackSecid: existing.attributes.secid,
                    fallbackName: existing.attributes.name
                )
            )
            let rawIdx = activeIndex ?? prevState.activeIndex
            let resolvedIndex = ((rawIdx % sanitized.count) + sanitized.count) % sanitized.count
            let itemsUnchanged = areItemsVisuallyEqual(prevItems, sanitized)
            let isStale = (existing.activityState == .stale)

            let primary = sanitized[0]
            if !forceRedraw
                && !isStale
                && itemsUnchanged
                && prevState.activeIndex == resolvedIndex
                && prevState.isMarketClosed == isMarketClosed
                && prevState.isPrivacyMasked == HaoziSharedPrefs.isPrivacyMaskEnabled()
                && prevState.isIntlColorMode == HaoziSharedPrefs.isIntlColorMode() {
                let keptUpdatedAt = prevState.updatedAtText.isEmpty ? prevState.updatedAt : prevState.updatedAtText
                return [
                    "ok": true,
                    "mode": "unchanged",
                    "count": sanitized.count,
                    "maxCount": maxCount,
                    "activeIndex": resolvedIndex,
                    "secids": sanitized.map(\.secid),
                    "items": sanitized.map { itemToDict($0) },
                    "secid": primary.secid,
                    "name": primary.name,
                    "updatedAt": keptUpdatedAt,
                    "isMarketClosed": isMarketClosed
                ]
            }

            if persistItems && !itemsUnchanged {
                savePersistedItems(sanitized)
            }
            if prevState.activeIndex != resolvedIndex || loadPersistedActiveIndex() != resolvedIndex {
                savePersistedActiveIndex(resolvedIndex)
            }

            let updatedAt = updatedAtOverride ?? timeFormatter.string(from: Date())
            let state = HaoziHoldingActivityAttributes.ContentState(
                price: primary.price,
                changePct: primary.changePct,
                stopPrice: primary.stopPrice,
                bufferPct: primary.bufferPct,
                updatedAt: updatedAt,
                items: sanitized,
                updatedAtText: updatedAt,
                isMarketClosed: isMarketClosed,
                activeIndex: resolvedIndex
            )
            let staleDate = Date().addingTimeInterval(isMarketClosed ? closedStaleSeconds : tradingStaleSeconds)
            if #available(iOS 16.2, *) {
                let content = ActivityContent(state: state, staleDate: staleDate)
                await existing.update(content)
            } else {
                await existing.update(using: state)
            }
            return [
                "ok": true,
                "mode": "updated",
                "count": sanitized.count,
                "maxCount": maxCount,
                "activeIndex": resolvedIndex,
                "secids": sanitized.map(\.secid),
                "items": sanitized.map { itemToDict($0) },
                "secid": primary.secid,
                "name": primary.name,
                "updatedAt": updatedAt,
                "isMarketClosed": isMarketClosed
            ]
        }
        #endif
        return ["ok": false, "code": "UNSUPPORTED_OS", "error": "当前系统版本不支持灵动岛实时活动"]
    }

    @discardableResult
    static func advanceActiveIndexIfMulti() async -> [String: Any] {
        await enqueueSerialized {
            #if canImport(ActivityKit)
            if #available(iOS 16.1, *) {
                guard ActivityAuthorizationInfo().areActivitiesEnabled else {
                    return ["ok": false, "code": "PERMISSION_DENIED", "error": "系统未开启实时活动权限"]
                }
                guard let existing = reusableActivities().first else {
                    return ["ok": false, "code": "NOT_ACTIVE", "error": "当前未处于活跃灵动岛盯盘状态"]
                }
                let prevState = readState(from: existing)
                var items = sanitizeItems(
                    prevState.resolvedItems(fallbackSecid: existing.attributes.secid, fallbackName: existing.attributes.name)
                )
                if items.isEmpty {
                    items = loadPersistedItems()
                }
                guard items.count >= 2 else {
                    return [
                        "ok": true,
                        "mode": "noop",
                        "count": items.count,
                        "maxCount": maxCount,
                        "activeIndex": 0,
                        "secids": items.map(\.secid),
                        "items": items.map { itemToDict($0) }
                    ]
                }
                let nextIndex = ((prevState.activeIndex + 1) % items.count + items.count) % items.count
                let keptUpdatedAt = prevState.updatedAtText.isEmpty ? prevState.updatedAt : prevState.updatedAtText
                return await _updateIfActiveMultiLocked(
                    items: items,
                    isMarketClosed: prevState.isMarketClosed,
                    activeIndex: nextIndex,
                    updatedAtOverride: keptUpdatedAt.isEmpty ? nil : keptUpdatedAt,
                    persistItems: false
                )
            }
            #endif
            return ["ok": false, "code": "UNSUPPORTED_OS", "error": "当前系统版本不支持灵动岛实时活动"]
        }
    }

    static func removeStock(secid: String) async -> [String: Any] {
        await enqueueSerialized {
            await _removeStockLocked(secid: secid)
        }
    }

    private static func _removeStockLocked(secid: String) async -> [String: Any] {
        let cleanSecid = secid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanSecid.isEmpty else {
            return await _endAllActivitiesLocked()
        }

        var currentItems = loadPersistedItems()
        #if canImport(ActivityKit)
        if currentItems.isEmpty, #available(iOS 16.1, *), let act = reusableActivities().first {
            let state = readState(from: act)
            currentItems = sanitizeItems(state.resolvedItems(fallbackSecid: act.attributes.secid, fallbackName: act.attributes.name))
        }
        #endif

        var remaining = currentItems.filter { $0.secid != cleanSecid }
        if remaining.count == currentItems.count {
            let targetCode = normalizedCode(from: cleanSecid)
            remaining = currentItems.filter { normalizedCode(from: $0.secid) != targetCode }
        }

        if remaining.isEmpty {
            var res = await _endAllActivitiesLocked()
            res["mode"] = "ended"
            res["removedSecid"] = cleanSecid
            return res
        }

        savePersistedItems(remaining)

        #if canImport(ActivityKit)
        if #available(iOS 16.1, *), !reusableActivities().isEmpty {
            let isClosed = !HaoziBackgroundStopRefresh.isAnyTrackedMarketOpen(secids: remaining.map(\.secid))
            var res = await _updateIfActiveMultiLocked(items: remaining, isMarketClosed: isClosed)
            startLiveDaemonIfNeeded()
            res["removedSecid"] = cleanSecid
            return res
        }
        #endif

        return [
            "ok": true,
            "mode": "updated",
            "removedSecid": cleanSecid,
            "count": remaining.count,
            "maxCount": maxCount,
            "secids": remaining.map(\.secid),
            "items": remaining.map { itemToDict($0) }
        ]
    }

    static func endAllActivities() async -> [String: Any] {
        await enqueueSerialized {
            await _endAllActivitiesLocked()
        }
    }

    private static func _endAllActivitiesLocked() async -> [String: Any] {
        stopLiveDaemon()
        HaoziSharedPrefs.islandAutoRenewEnabled = false
        clearPersistedItems()
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            let all = Activity<HaoziHoldingActivityAttributes>.activities
            let count = all.count
            for activity in all {
                await endActivityImmediately(activity)
            }
            return [
                "ok": true,
                "endedCount": count,
                "count": 0,
                "maxCount": maxCount,
                "secids": [String](),
                "items": [[String: Any]]()
            ]
        }
        #endif
        return ["ok": false, "code": "UNSUPPORTED_OS", "error": "当前系统版本不支持灵动岛实时活动"]
    }

    /// Zero-network transition to market-closed state when all tracked markets have just closed.
    /// v31.1.0 Seamless 8-Hour Auto-Renewal: Re-creates Dynamic Island on foreground resume if iOS ended it after 8h
    static func renewExpiredIslandIfNeeded() async {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            guard UIApplication.shared.applicationState == .active else { return }
            guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
            guard HaoziSharedPrefs.islandAutoRenewEnabled else { return }
            guard reusableActivities().isEmpty else { return }
            let persisted = sanitizeItems(loadPersistedItems())
            guard !persisted.isEmpty else { return }
            let isClosed = !HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: persisted.map(\.secid), now: Date())
            _ = await startOrUpdateMulti(
                items: persisted,
                isMarketClosed: isClosed,
                activeIndex: loadPersistedActiveIndex()
            )
            if !isClosed {
                await refreshActiveIslandQuotesNow(advanceIndex: false)
            }
        }
        #endif
    }

    static func markMarketClosedIfNeeded() async {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            await enqueueSerialized {
                guard let act = reusableActivities().first else {
                    // v31.1.0 P0 Fix: Do NOT wipe persisted Island items when iOS ends an activity after 8h!
                    return
                }
                let state = readState(from: act)
                guard !state.isMarketClosed else { return }
                let resolved = sanitizeItems(
                    state.resolvedItems(fallbackSecid: act.attributes.secid, fallbackName: act.attributes.name)
                )
                guard !resolved.isEmpty else { return }
                _ = await _updateIfActiveMultiLocked(items: resolved, isMarketClosed: true)
            }
        }
        #endif
    }

    static func currentStatus() -> [String: Any] {
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            let enabled = ActivityAuthorizationInfo().areActivitiesEnabled
            if let act = reusableActivities().first {
                let state = readState(from: act)
                let isStale = (act.activityState == .stale)
                let resolved = sanitizeItems(
                    state.resolvedItems(fallbackSecid: act.attributes.secid, fallbackName: act.attributes.name)
                )
                let items = resolved.isEmpty ? loadPersistedItems() : resolved
                let updatedAt = state.updatedAtText.isEmpty ? state.updatedAt : state.updatedAtText
                let activeInfo: Any
                if let first = items.first {
                    activeInfo = itemToDict(first, updatedAt: updatedAt)
                } else {
                    activeInfo = NSNull()
                }
                let resolvedActiveIdx = items.isEmpty ? 0 : (((state.activeIndex % items.count) + items.count) % items.count)
                return [
                    "ok": true,
                    "supported": true,
                    "enabled": enabled,
                    "count": items.count,
                    "maxCount": maxCount,
                    "activeIndex": resolvedActiveIdx,
                    "isStale": isStale,
                    "isMarketClosed": state.isMarketClosed,
                    "updatedAt": updatedAt,
                    "secids": items.map(\.secid),
                    "items": items.map { itemToDict($0) },
                    "active": activeInfo
                ]
            }
            // v31.1.0 P0 Fix: Preserve persisted Island items if auto-renew is active so 8h expiry can seamlessly recover
            if !HaoziSharedPrefs.islandAutoRenewEnabled && !loadPersistedItems().isEmpty {
                clearPersistedItems()
            }
            return [
                "ok": true,
                "supported": true,
                "enabled": enabled,
                "count": 0,
                "maxCount": maxCount,
                "activeIndex": 0,
                "isStale": false,
                "secids": [String](),
                "items": [[String: Any]](),
                "active": NSNull(),
                "bgDiagnostics": [
                    "islandAutoRenewEnabled": HaoziSharedPrefs.islandAutoRenewEnabled,
                    "lastBgRefreshTs": HaoziSharedPrefs.lastBgRefreshTimestamp,
                    "lastWidgetTimelineTs": HaoziSharedPrefs.lastWidgetTimelineTimestamp,
                    "lastIslandUpdateTs": HaoziSharedPrefs.lastIslandUpdateTimestamp
                ]
            ]
        }
        #endif
        return [
            "ok": true,
            "supported": false,
            "enabled": false,
            "count": 0,
            "maxCount": maxCount,
            "activeIndex": 0,
            "isStale": false,
            "secids": [String](),
            "items": [[String: Any]](),
            "active": NSNull()
        ]
    }

    // MARK: - Legacy Single-Stock Compatibility Bridges
    static func startOrUpdate(
        secid: String,
        name: String,
        price: Double,
        changePct: Double,
        stopPrice: Double,
        bufferPct: Double,
        replaceExisting: Bool = true,
        signalAction: String = "",
        signalLabel: String = "",
        targetPrice: Double = 0
    ) async -> [String: Any] {
        let cleanSecid = secid.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanSecid.isEmpty, price.isFinite, price > 0 else {
            return ["ok": false, "code": "INVALID_PARAMS", "error": "缺少有效标的代码或实时价格，无法开启灵动岛盯盘"]
        }
        let item = HaoziIslandStockItem(
            secid: cleanSecid,
            name: cleanName.isEmpty ? cleanSecid : cleanName,
            price: price,
            changePct: changePct.isFinite ? changePct : 0,
            stopPrice: (stopPrice.isFinite && stopPrice > 0) ? stopPrice : 0,
            bufferPct: bufferPct.isFinite ? bufferPct : 0,
            signalAction: signalAction,
            signalLabel: signalLabel,
            targetPrice: (targetPrice.isFinite && targetPrice > 0) ? targetPrice : 0
        )
        return await enqueueSerialized {
            var targetItems: [HaoziIslandStockItem]
            if replaceExisting {
                targetItems = [item]
            } else {
                #if canImport(ActivityKit)
                let hasLiveAct: Bool = {
                    if #available(iOS 16.1, *) { return !reusableActivities().isEmpty }
                    return false
                }()
                #else
                let hasLiveAct = false
                #endif
                var existing = hasLiveAct ? loadPersistedItems() : []
                if let idx = existing.firstIndex(where: { $0.secid == cleanSecid }) {
                    existing[idx] = item
                } else {
                    existing.append(item)
                    if existing.count > maxCount {
                        existing = Array(existing.suffix(maxCount))
                    }
                }
                targetItems = existing
            }
            let isClosed = !HaoziBackgroundStopRefresh.isAnyTrackedMarketOpen(secids: targetItems.map(\.secid))
            return await _startOrUpdateMultiLocked(items: targetItems, isMarketClosed: isClosed)
        }
    }

    static func updateIfActive(
        secid: String,
        price: Double,
        changePct: Double,
        stopPrice: Double? = nil,
        bufferPct: Double? = nil,
        signalAction: String? = nil,
        signalLabel: String? = nil,
        targetPrice: Double? = nil
    ) async -> [String: Any] {
        let cleanSecid = secid.trimmingCharacters(in: .whitespacesAndNewlines)
        let safeChangePct = changePct.isFinite ? changePct : 0
        guard !cleanSecid.isEmpty, price.isFinite, price > 0 else {
            return ["ok": false, "code": "INVALID_PARAMS", "error": "缺少有效标的代码或实时价格"]
        }
        return await enqueueSerialized {
            #if canImport(ActivityKit)
            if #available(iOS 16.1, *) {
                guard let existing = reusableActivities().first else {
                    return ["ok": false, "code": "NOT_ACTIVE", "error": "当前标的未处于活跃灵动岛盯盘状态"]
                }
                let prevState = readState(from: existing)
                var items = sanitizeItems(
                    prevState.resolvedItems(fallbackSecid: existing.attributes.secid, fallbackName: existing.attributes.name)
                )
                if items.isEmpty {
                    items = loadPersistedItems()
                }
                guard let idx = items.firstIndex(where: {
                    $0.secid == cleanSecid || normalizedCode(from: $0.secid) == normalizedCode(from: cleanSecid)
                }) else {
                    return ["ok": false, "code": "NOT_ACTIVE", "error": "当前标的未处于活跃灵动岛盯盘状态"]
                }
                let oldItem = items[idx]
                let resolvedStop: Double
                if let sp = stopPrice, sp.isFinite, sp >= 0 {
                    resolvedStop = sp
                } else {
                    resolvedStop = oldItem.stopPrice
                }
                let resolvedBuffer: Double
                if let bp = bufferPct, bp.isFinite {
                    resolvedBuffer = bp
                } else if resolvedStop > 0 {
                    resolvedBuffer = ((price - resolvedStop) / price) * 100.0
                } else {
                    resolvedBuffer = oldItem.bufferPct
                }
                items[idx] = HaoziIslandStockItem(
                    secid: oldItem.secid,
                    name: oldItem.name,
                    price: price,
                    changePct: safeChangePct,
                    stopPrice: resolvedStop,
                    bufferPct: resolvedBuffer,
                    signalAction: (signalAction.flatMap { $0.isEmpty ? nil : $0 }) ?? oldItem.signalAction,
                    signalLabel: (signalLabel.flatMap { $0.isEmpty ? nil : $0 }) ?? oldItem.signalLabel,
                    targetPrice: (targetPrice.flatMap { $0.isFinite && $0 > 0 ? $0 : nil }) ?? oldItem.targetPrice
                )
                let isClosed = !HaoziBackgroundStopRefresh.isAnyTrackedMarketOpen(secids: items.map(\.secid))
                return await _updateIfActiveMultiLocked(items: items, isMarketClosed: isClosed)
            }
            #endif
            return ["ok": false, "code": "UNSUPPORTED_OS", "error": "当前系统版本不支持灵动岛实时活动"]
        }
    }

    // MARK: - Background Batch Sync (1-3 Stocks)
    static func syncFromBackground(
        quoteMap: [String: (price: Double, changePct: Double)],
        isMarketClosed: Bool
    ) async {
        await enqueueSerialized {
            #if canImport(ActivityKit)
            if #available(iOS 16.1, *) {
                guard ActivityAuthorizationInfo().areActivitiesEnabled,
                      let existing = reusableActivities().first else {
                    return
                }
                var items = loadPersistedItems()
                if items.isEmpty {
                    let prevState = readState(from: existing)
                    items = sanitizeItems(
                        prevState.resolvedItems(fallbackSecid: existing.attributes.secid, fallbackName: existing.attributes.name)
                    )
                }
                guard !items.isEmpty else { return }

                var changed = false
                let updated: [HaoziIslandStockItem] = items.map { item in
                    let matchedQuote = quoteMap[item.secid]
                        ?? quoteMap[normalizedCode(from: item.secid)]
                    guard let q = matchedQuote, q.price.isFinite, q.price > 0 else {
                        return item
                    }
                    changed = true
                    let safeChange = q.changePct.isFinite ? q.changePct : item.changePct
                    let newBuffer = item.stopPrice > 0
                        ? ((q.price - item.stopPrice) / q.price) * 100.0
                        : 0.0
                    return HaoziIslandStockItem(
                        secid: item.secid,
                        name: item.name,
                        price: q.price,
                        changePct: safeChange,
                        stopPrice: item.stopPrice,
                        bufferPct: newBuffer,
                        signalAction: item.signalAction,
                        signalLabel: item.signalLabel,
                        targetPrice: item.targetPrice
                    )
                }

                let prevState = readState(from: existing)
                let nextIndex: Int? = updated.count >= 2
                    ? (((prevState.activeIndex + 1) % updated.count) + updated.count) % updated.count
                    : 0
                if changed {
                    let nowTs = Date().timeIntervalSince1970
                    HaoziSharedPrefs.lastWidgetFetchTimestamp = nowTs
                    HaoziSharedPrefs.lastIslandUpdateTimestamp = nowTs
                }
                if changed || existing.activityState == .stale || updated.count >= 2 {
                    _ = await _updateIfActiveMultiLocked(
                        items: updated,
                        isMarketClosed: isMarketClosed,
                        activeIndex: nextIndex,
                        persistItems: changed
                    )
                    if changed {
                        reloadWidgetsThrottled(force: true)
                    }
                }
            }
            #endif
        }
    }
}

// MARK: - v13.2.0 AppIntents / Siri Shortcuts Voice Briefing + One-Tap Open App for High-Risk Alerts
#if canImport(AppIntents)
@available(iOS 16.0, *)
struct HaoziOpenRiskActionIntent: AppIntent {
    static let title: LocalizedStringResource = "打开浩子处理止损"
    static let description = IntentDescription("立即打开浩子搞钱助手并直达今日高危止损主行动卡片。")
    static let openAppWhenRun: Bool = true

    func perform() async throws -> some IntentResult {
        if let url = URL(string: "haozi://autopilot?focus=action") {
            HaoziDeepLinkRouter.enqueue(url)
        }
        return .result()
    }
}

@available(iOS 16.0, *)
private struct HaoziSiriRiskSnippetView: View {
    let snap: HaoziWidgetSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(snap.riskLevel == "danger" ? "🚨 高危止损预警" : (snap.riskLevel == "warn" ? "⚠ 持仓警戒" : "浩子今日领航"))
                    .font(.headline)
                    .foregroundColor(snap.riskLevel == "danger" ? .red : (snap.riskLevel == "warn" ? .orange : .primary))
                Spacer()
                if snap.isOffline {
                    Text("离线缓存")
                        .font(.caption2.bold())
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.orange.opacity(0.18))
                        .cornerRadius(6)
                }
            }
            if !snap.primaryAction.isEmpty {
                Text(snap.primaryAction)
                    .font(.subheadline.bold())
                    .lineLimit(2)
            }
            if !snap.stopLineSummary.isEmpty {
                Text(snap.stopLineSummary)
                    .font(.caption)
                    .foregroundColor(.secondary)
                    .lineLimit(2)
            }
            if snap.riskLevel == "danger" || snap.riskLevel == "warn" {
                if #available(iOS 17.0, *) {
                    Button(intent: HaoziOpenRiskActionIntent()) {
                        Label("立即打开浩子核对止损", systemImage: "arrow.up.forward.app.fill")
                            .font(.subheadline.bold())
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(snap.riskLevel == "danger" ? .red : .orange)
                } else if let url = URL(string: "haozi://autopilot?focus=action") {
                    Link(destination: url) {
                        Label("立即打开浩子核对止损", systemImage: "arrow.up.forward.app.fill")
                            .font(.subheadline.bold())
                            .frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .padding(12)
    }
}

@available(iOS 16.0, *)
struct HaoziTodayDecisionIntent: AppIntent {
    static let title: LocalizedStringResource = "浩子今日指令"
    static let description = IntentDescription("风险前置播报浩子搞钱助手截至时间、今日唯一主行动、止损摘要与大盘天气。")

    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
        guard let snap = HaoziWidgetSnapshotStore.load() else {
            let emptySnap = HaoziWidgetSnapshot(
                updatedAt: "",
                marketHeadline: "等待同步",
                marketScore: 0,
                targetSlots: 3,
                todoCount: 0,
                topHoldingSummary: "",
                stopLineSummary: "请先打开浩子搞钱助手刷新行情",
                primaryAction: "打开浩子同步今日领航计划",
                riskLevel: "safe",
                isOffline: false
            )
            return .result(dialog: "暂未同步今日决策，请先打开浩子搞钱助手刷新行情。", view: HaoziSiriRiskSnippetView(snap: emptySnap))
        }
        let timePrefix = snap.updatedAt.isEmpty ? "最新快照" : "截至 \(snap.updatedAt)"
        let offlineTag = snap.isOffline ? "（当前为离线缓存）" : ""
        let riskPrefix = snap.riskLevel == "danger" ? "高危止损预警！" : (snap.riskLevel == "warn" ? "持仓警戒提示：" : "")
        if HaoziWidgetSnapshotStore.isPrivacyMaskEnabled() {
            let maskedStop: String
            switch snap.riskLevel {
            case "danger": maskedStop = "存在破止损高危预警（隐私遮罩已隐藏标的与价格）"
            case "warn": maskedStop = "存在止损警戒标的（隐私遮罩已隐藏标的与价格）"
            default: maskedStop = "持仓防线正常（隐私遮罩已隐藏标的与价格）"
            }
            let maskedSnap = HaoziWidgetSnapshot(
                updatedAt: snap.updatedAt,
                marketHeadline: snap.marketHeadline,
                marketScore: snap.marketScore,
                targetSlots: snap.targetSlots,
                todoCount: snap.todoCount,
                topHoldingSummary: "已开启隐私遮罩",
                stopLineSummary: maskedStop,
                primaryAction: snap.todoCount > 0 ? "今日有 \(snap.todoCount) 笔待办指令（打开 App 查看）" : "打开 App 查看今日领航",
                riskLevel: snap.riskLevel,
                isOffline: snap.isOffline
            )
            let spoken = "\(riskPrefix)\(timePrefix)\(offlineTag)，大盘天气：\(snap.marketHeadline)，强度 \(snap.marketScore)/6 分，待办 \(snap.todoCount) 笔。当前已开启隐私遮罩，具体标的与价格已隐藏，请打开浩子搞钱助手查看。"
            return .result(dialog: IntentDialog(stringLiteral: spoken), view: HaoziSiriRiskSnippetView(snap: maskedSnap))
        }
        let actionPart = snap.primaryAction.isEmpty ? "今日待办 \(snap.todoCount) 笔" : "优先行动：\(snap.primaryAction)"
        let spoken = "\(riskPrefix)\(timePrefix)\(offlineTag)，\(actionPart)。\(snap.stopLineSummary)。大盘天气：\(snap.marketHeadline)，强度 \(snap.marketScore)/6 分，待办 \(snap.todoCount) 笔。"
        return .result(dialog: IntentDialog(stringLiteral: spoken), view: HaoziSiriRiskSnippetView(snap: snap))
    }
}

@available(iOS 16.0, *)
struct HaoziHoldingRiskIntent: AppIntent {
    static let title: LocalizedStringResource = "浩子持仓止损风险"
    static let description = IntentDescription("快速播报当前核心持仓的止损缓冲距离、风险等级与最紧迫防守防线。")

    func perform() async throws -> some IntentResult & ProvidesDialog & ShowsSnippetView {
        guard let snap = HaoziWidgetSnapshotStore.load() else {
            let emptySnap = HaoziWidgetSnapshot(
                updatedAt: "",
                marketHeadline: "等待同步",
                marketScore: 0,
                targetSlots: 3,
                todoCount: 0,
                topHoldingSummary: "",
                stopLineSummary: "请先打开浩子搞钱助手同步持仓",
                primaryAction: "打开浩子同步持仓快照",
                riskLevel: "safe",
                isOffline: false
            )
            return .result(dialog: "暂未读取到持仓快照，请先打开浩子搞钱助手同步持仓。", view: HaoziSiriRiskSnippetView(snap: emptySnap))
        }
        let timeTag = snap.updatedAt.isEmpty ? "" : "截至 \(snap.updatedAt)"
        let offlineTag = snap.isOffline ? "（当前为离线缓存）" : ""
        let leadPrefix = (timeTag.isEmpty && offlineTag.isEmpty) ? "" : "\(timeTag)\(offlineTag)，"
        let levelText: String
        switch snap.riskLevel {
        case "danger":
            levelText = "当前处于高危破位状态，请立即核对卖出"
        case "warn":
            levelText = "当前处于止损警戒状态，请紧盯防线"
        default:
            levelText = "当前持仓整体安全"
        }
        if HaoziWidgetSnapshotStore.isPrivacyMaskEnabled() {
            let maskedSnap = HaoziWidgetSnapshot(
                updatedAt: snap.updatedAt,
                marketHeadline: snap.marketHeadline,
                marketScore: snap.marketScore,
                targetSlots: snap.targetSlots,
                todoCount: snap.todoCount,
                topHoldingSummary: "已开启隐私遮罩",
                stopLineSummary: "隐私遮罩已开启，具体标的与止损价已隐藏",
                primaryAction: snap.riskLevel == "danger" ? "存在高危破位预警，请打开 App 核对" : (snap.riskLevel == "warn" ? "存在警戒标的，请打开 App 核对" : "持仓整体安全"),
                riskLevel: snap.riskLevel,
                isOffline: snap.isOffline
            )
            let spoken = "\(leadPrefix)\(levelText)。当前已开启隐私遮罩，已隐藏具体标的与价格，请打开浩子搞钱助手查看详情。"
            return .result(dialog: IntentDialog(stringLiteral: spoken), view: HaoziSiriRiskSnippetView(snap: maskedSnap))
        }
        let topText = snap.topHoldingSummary.isEmpty ? "" : "重点持仓：\(snap.topHoldingSummary)。"
        let spoken = "\(leadPrefix)\(levelText)。\(snap.stopLineSummary)。\(topText)"
        return .result(dialog: IntentDialog(stringLiteral: spoken), view: HaoziSiriRiskSnippetView(snap: snap))
    }
}

@available(iOS 17.0, *)
struct HaoziAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: HaoziTodayDecisionIntent(),
            phrases: ["用\(.applicationName)查看今日指令", "\(.applicationName)今日持仓止损线"],
            shortTitle: "今日领航指令",
            systemImageName: "chart.line.uptrend.xyaxis"
        )
        AppShortcut(
            intent: HaoziHoldingRiskIntent(),
            phrases: ["查一下\(.applicationName)持仓止损风险", "用\(.applicationName)查持仓止损风险"],
            shortTitle: "持仓止损风险",
            systemImageName: "shield.lefthalf.filled"
        )
        AppShortcut(
            intent: HaoziOpenRiskActionIntent(),
            phrases: ["打开\(.applicationName)处理止损", "用\(.applicationName)立即核对止损"],
            shortTitle: "立即核对止损",
            systemImageName: "exclamationmark.shield.fill"
        )
    }
}
#endif
