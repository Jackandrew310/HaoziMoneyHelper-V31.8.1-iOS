// =============================================================================
// @MODULE: HaoziWidgets (iOS 桌面小组件、锁屏组件与灵动岛 UI 扩展 v25.3.1)
// @RESPONSIBILITY: 提供桌面小组件 (Small/Medium/Large)、锁屏组件及灵动岛 (Dynamic Island) 实时持仓与大盘状态渲染，通过 App Group 读取共享快照并在盘中按需刷新。
// @DO_NOT_DELETE: 严禁移除 App Group 共享快照兼容解析（含 NSNumber -> Int 兼容）、休市零网络短路守卫及隐私遮罩脱敏逻辑。
// @TROUBLESHOOTING: 若小组件数值全为 0 或不刷新，核对 App Group group.com.haozi.moneyhelper 签名、JSON 数字类型解析及 HaoziSharedQuoteEngine 盘中时段判定。
// =============================================================================

import SwiftUI
import WidgetKit
#if canImport(ActivityKit)
import ActivityKit
#endif
#if canImport(AppIntents)
import AppIntents
#endif

// MARK: - Flagship Terminal Palette (Apple Pro / Linear Private Quant Aesthetic)

private enum HaoziTerminalPalette {
    // Pure Carbon Obsidian Base (#07090E -> #0F141D, synced with obsidian_glass v25.3.1)
    static let obsidianTop = Color(red: 7.0 / 255.0, green: 9.0 / 255.0, blue: 14.0 / 255.0)
    static let obsidianBottom = Color(red: 15.0 / 255.0, green: 20.0 / 255.0, blue: 29.0 / 255.0)
    static let cardSurface = Color.white.opacity(0.042)
    static let cardBorder = Color.white.opacity(0.068)
    static let dividerHairline = Color.white.opacity(0.062)

    // Restrained Luxury Semantic Accents (Synced with Masculine Luxury 10-Skin v25.3.1 Palette)
    static let emerald = Color(red: 94.0 / 255.0, green: 170.0 / 255.0, blue: 209.0 / 255.0)       // #5EAAD1 Deep Sea Teal-Blue
    static let coral = Color(red: 222.0 / 255.0, green: 107.0 / 255.0, blue: 120.0 / 255.0)        // #DE6B78 Crimson Gold Accent
    static let amber = Color(red: 223.0 / 255.0, green: 179.0 / 255.0, blue: 98.0 / 255.0)         // #DFB362 Graphite Amber Gold
    static let champagneGold = Color(red: 216.0 / 255.0, green: 183.0 / 255.0, blue: 116.0 / 255.0)// #D8B774 Brushed Champagne Gold
    static let platinum = Color(red: 196.0 / 255.0, green: 207.0 / 255.0, blue: 220.0 / 255.0)     // #C4CFDC Brushed Titanium Platinum
    static let iceCyan = Color(red: 108.0 / 255.0, green: 166.0 / 255.0, blue: 223.0 / 255.0)      // #6CA6DF Obsidian Titanium Blue

    static let obsidianGradient = LinearGradient(
        colors: [obsidianTop, obsidianBottom],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )

    static func topShimmerBorder(isDanger: Bool = false) -> LinearGradient {
        if isDanger {
            return LinearGradient(
                colors: [coral.opacity(0.55), coral.opacity(0.18), Color.white.opacity(0.03)],
                startPoint: .top,
                endPoint: .bottom
            )
        }
        return LinearGradient(
            colors: [champagneGold.opacity(0.16), Color.white.opacity(0.08), Color.white.opacity(0.02)],
            startPoint: .top,
            endPoint: .bottom
        )
    }

    static func priceColor(_ changePct: Double, isIntl: Bool) -> Color {
        let v = abs(changePct) < 0.005 ? 0.0 : changePct
        let upColor = isIntl ? emerald : coral
        let downColor = isIntl ? coral : emerald
        if v > 0 { return upColor }
        if v < 0 { return downColor }
        return Color.white.opacity(0.78)
    }

    static func directionArrow(_ changePct: Double) -> String {
        let v = abs(changePct) < 0.005 ? 0.0 : changePct
        if v > 0 { return "▲" }
        if v < 0 { return "▼" }
        return "–"
    }

    static func bufferColor(_ bufferPct: Double) -> Color {
        if bufferPct <= 0 { return coral }
        if bufferPct < 2.0 { return amber }
        return champagneGold
    }

    static func riskAccentColor(_ item: HaoziIslandStockItem) -> Color {
        switch item.resolvedSignalAction {
        case "SELL": return coral
        case "BUY": return champagneGold
        case "WARN": return amber
        case "HOLD": return platinum
        default:
            guard item.stopPrice > 0 else { return Color.white.opacity(0.42) }
            return bufferColor(item.bufferPct)
        }
    }

    static func signalBadgeColors(_ item: HaoziIslandStockItem) -> (fg: Color, bg: Color, icon: String) {
        switch item.resolvedSignalAction {
        case "SELL":
            return (.white, coral, "exclamationmark.triangle.fill")
        case "BUY":
            return (Color(red: 0.09, green: 0.07, blue: 0.03), champagneGold, "arrow.up.right.circle.fill")
        case "WARN":
            return (amber, amber.opacity(0.16), "exclamationmark.circle.fill")
        case "HOLD":
            return (platinum, platinum.opacity(0.14), "checkmark.shield.fill")
        default:
            return (Color.white.opacity(0.60), Color.white.opacity(0.075), "eye.fill")
        }
    }
}

// MARK: - Shared Formatting Helpers

private func shanghaiCalendar() -> Calendar {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
    return cal
}

private func currentDateTime(_ date: Date = Date()) -> String {
    let c = shanghaiCalendar().dateComponents([.year, .month, .day, .hour, .minute], from: date)
    return String(format: "%04d-%02d-%02d %02d:%02d", c.year ?? 2026, c.month ?? 1, c.day ?? 1, c.hour ?? 0, c.minute ?? 0)
}

private func currentHHMM(_ date: Date = Date()) -> String {
    let c = shanghaiCalendar().dateComponents([.hour, .minute], from: date)
    return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
}

private func normalizeUpdatedDateTime(_ raw: String, fallbackDate: Date = Date()) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return currentDateTime(fallbackDate) }
    if trimmed.contains("T") && (trimmed.hasSuffix("Z") || trimmed.contains("+")) {
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = iso.date(from: trimmed) { return currentDateTime(d) }
        iso.formatOptions = [.withInternetDateTime]
        if let d = iso.date(from: trimmed) { return currentDateTime(d) }
    }
    let pieces = trimmed.split(whereSeparator: { $0 == " " || $0 == "T" })
    if pieces.count >= 2 && pieces[0].count >= 10 {
        let dPart = String(pieces[0].prefix(10))
        let tParts = String(pieces[1]).split(separator: ":")
        let hhmm = (tParts.count >= 2) ? "\(tParts[0]):\(tParts[1])" : String(pieces[1])
        return "\(dPart) \(hhmm)"
    }
    let tParts = trimmed.split(separator: ":")
    if tParts.count >= 2 {
        let c = shanghaiCalendar().dateComponents([.year, .month, .day], from: fallbackDate)
        let dStr = String(format: "%04d-%02d-%02d", c.year ?? 2026, c.month ?? 1, c.day ?? 1)
        return "\(dStr) \(tParts[0]):\(tParts[1])"
    }
    return trimmed
}

private func shortHHMM(_ raw: String, includeCrossDayDate: Bool = true) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let normalized: String
    if trimmed.contains("T") && (trimmed.hasSuffix("Z") || trimmed.contains("+")) {
        normalized = normalizeUpdatedDateTime(trimmed)
    } else {
        normalized = trimmed
    }
    let pieces = normalized.split(whereSeparator: { $0 == " " || $0 == "T" })
    let timeToken = String(pieces.last ?? Substring(normalized))
    let tParts = timeToken.split(separator: ":")
    let hhmm = (tParts.count >= 2) ? "\(tParts[0]):\(tParts[1])" : normalized
    if includeCrossDayDate, pieces.count >= 2 {
        let dateToken = String(pieces[0])
        if dateToken.count == 5 && dateToken.contains("-") {
            return "\(dateToken) \(hhmm)"
        }
        if dateToken.count >= 10 {
            let c = shanghaiCalendar().dateComponents([.year, .month, .day], from: Date())
            let todayStr = String(format: "%04d-%02d-%02d", c.year ?? 2026, c.month ?? 1, c.day ?? 1)
            if String(dateToken.prefix(10)) != todayStr {
                let md = String(dateToken.dropFirst(5).prefix(5))
                return "\(md) \(hhmm)"
            }
        }
    }
    return hhmm
}

private func cleanStockCode(_ secid: String) -> String {
    let trimmed = secid.trimmingCharacters(in: .whitespacesAndNewlines)
    if let dotIdx = trimmed.firstIndex(of: ".") {
        let prefix = String(trimmed[..<dotIdx]).lowercased()
        let suffix = String(trimmed[trimmed.index(after: dotIdx)...])
        let knownMarkets: Set<String> = ["0", "1", "105", "106", "107", "116", "124", "us", "hk", "sh", "sz", "bj", "crypto"]
        if knownMarkets.contains(prefix), !suffix.isEmpty { return suffix }
    }
    return trimmed
}

private func haoziStockDeepLinkURL(_ secid: String, isPrivacyMasked: Bool) -> URL? {
    if isPrivacyMasked {
        return URL(string: "haozi://autopilot")
    }
    var comps = URLComponents()
    comps.scheme = "haozi"
    comps.host = "quote"
    comps.queryItems = [URLQueryItem(name: "secid", value: secid)]
    return comps.url ?? URL(string: "haozi://autopilot")
}

private func formatStockPrice(_ val: Double, secid: String) -> String {
    haoziFormatPrice(val, secid: secid)
}

private func formatSignedPct(_ val: Double) -> String {
    let v = abs(val) < 0.005 ? 0.0 : val
    return String(format: "%@%.2f%%", v >= 0 ? "+" : "", v)
}

private func formatArrowPct(_ val: Double) -> String {
    let arrow = HaoziTerminalPalette.directionArrow(val)
    return "\(arrow) \(formatSignedPct(val))"
}

private func formatBufferSigned(_ val: Double) -> String {
    let v = abs(val) < 0.005 ? 0.0 : val
    let rounded = abs(v) < 0.05 ? 0.0 : v
    return String(format: "%@%.1f%%", rounded >= 0 ? "+" : "", rounded)
}

private func formatCompactIntPct(_ val: Double) -> String {
    let rounded = Int(val.rounded())
    if rounded == 0 { return "+0%" }
    return rounded > 0 ? "+\(rounded)%" : "\(rounded)%"
}

private func cleanedStopSummary(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let prefixes = [
        "🛡 最窄止损距：",
        "🛡最窄止损距：",
        "🛡 最窄止损距:",
        "🛡最窄止损距:",
        "🛡️ 最窄止损距：",
        "🛡️最窄止损距：",
        "最窄止损距：",
        "最窄止损距:",
        "🛡 ",
        "🛡️ ",
        "🚨 ",
        "🚨",
        "⚠️ ",
        "⚠️",
        "⚠ ",
        "⚠"
    ]
    for prefix in prefixes {
        if trimmed.hasPrefix(prefix) {
            let rest = String(trimmed.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
            if rest.isEmpty { return "止损" }
            return rest.hasPrefix("止损") ? rest : "止损 \(rest)"
        }
    }
    return trimmed
}

// WidgetConfiguration.contentMarginsDisabled() is back-deployed to iOS 15+ in Xcode 15+ (no-op on iOS 16) and applied directly on HaoziMarketWidget

// MARK: - Stop-Loss Buffer Progress Bar (3pt Brushed Champagne-Gold Track)

private struct StopBufferProgressBar: View {
    let bufferPct: Double
    var hasStopLine: Bool = true
    var height: CGFloat = 3.0

    private var fillRatio: CGFloat {
        guard hasStopLine else { return 0.0 }
        if bufferPct <= 0 { return 1.0 }
        let clamped = min(max(bufferPct / 10.0, 0.08), 1.0)
        return CGFloat(clamped)
    }

    private var barGradient: LinearGradient {
        if !hasStopLine {
            return LinearGradient(
                colors: [Color.white.opacity(0.16), Color.white.opacity(0.08)],
                startPoint: .leading,
                endPoint: .trailing
            )
        }
        if bufferPct <= 0 {
            return LinearGradient(
                colors: [HaoziTerminalPalette.coral.opacity(0.80), HaoziTerminalPalette.coral],
                startPoint: .leading,
                endPoint: .trailing
            )
        }
        if bufferPct < 2.0 {
            return LinearGradient(
                colors: [HaoziTerminalPalette.amber.opacity(0.75), HaoziTerminalPalette.amber],
                startPoint: .leading,
                endPoint: .trailing
            )
        }
        return LinearGradient(
            colors: [HaoziTerminalPalette.champagneGold.opacity(0.75), HaoziTerminalPalette.champagneGold],
            startPoint: .leading,
            endPoint: .trailing
        )
    }

    var body: some View {
        GeometryReader { geo in
            let width = max(geo.size.width, 1)
            ZStack(alignment: .leading) {
                Capsule(style: .continuous)
                    .fill(Color.white.opacity(0.08))
                if hasStopLine {
                    Capsule(style: .continuous)
                        .fill(barGradient)
                        .frame(width: max(width * fillRatio, height))
                }
            }
        }
        .frame(height: height)
    }
}

// MARK: - Multi-Stock Rotation Dots Indicator (● ○ ○)

private struct RotationDotsIndicator: View {
    let total: Int
    let activeIndex: Int
    var isUrgentLocked: Bool = false

    var body: some View {
        if total >= 2 {
            HStack(spacing: 3) {
                ForEach(0..<total, id: \.self) { idx in
                    let isActive = idx == activeIndex
                    Capsule(style: .continuous)
                        .fill(
                            isActive
                            ? (isUrgentLocked ? HaoziTerminalPalette.coral : HaoziTerminalPalette.champagneGold)
                            : Color.white.opacity(0.22)
                        )
                        .frame(width: isActive ? 9 : 3.5, height: 3.5)
                }
            }
            .accessibilityHidden(true)
        }
    }
}

// MARK: - v18.5.0 WidgetKit Timeline Entry & Independent Network-Refreshing Provider

struct HaoziWidgetEntry: TimelineEntry {
    let date: Date
    let headline: String
    let score: Int
    let targetSlots: Int
    let todoCount: Int
    let stopLineSummary: String
    let topHoldingSummary: String
    let updatedAt: String
    let primaryAction: String
    let riskLevel: String
    let isOffline: Bool
    let topItems: [HaoziIslandStockItem]
    let isPrivacyMasked: Bool
    let isIntlColorMode: Bool
    let narrowestBufferPct: Double?
}

struct HaoziMarketProvider: TimelineProvider {
    private static var appGroupSuite: String { HaoziSharedPrefs.appGroupId }
    private static let snapshotKey = "haozi_v1000_widget_snapshot"

    func placeholder(in context: Context) -> HaoziWidgetEntry {
        let sampleItems: [HaoziIslandStockItem] = [
            HaoziIslandStockItem(
                secid: "1.688017",
                name: "绿的谐波",
                price: 128.40,
                changePct: 3.42,
                stopPrice: 121.60,
                bufferPct: 5.3
            ),
            HaoziIslandStockItem(
                secid: "0.300308",
                name: "中际旭创",
                price: 146.80,
                changePct: 1.85,
                stopPrice: 143.20,
                bufferPct: 2.5
            ),
            HaoziIslandStockItem(
                secid: "1.600519",
                name: "贵州茅台",
                price: 1582.00,
                changePct: -0.64,
                stopPrice: 1500.00,
                bufferPct: 5.2
            )
        ]
        return HaoziWidgetEntry(
            date: Date(),
            headline: "趋势偏暖",
            score: 5,
            targetSlots: 3,
            todoCount: 1,
            stopLineSummary: "🛡 最窄止损距：中际旭创 +2.5%",
            topHoldingSummary: "绿的谐波 ¥128.40 +3.42%",
            updatedAt: "14:30",
            primaryAction: "核心标的趋势完好，沿防守线持有",
            riskLevel: "safe",
            isOffline: false,
            topItems: sampleItems,
            isPrivacyMasked: false,
            isIntlColorMode: HaoziSharedPrefs.isIntlColorMode(),
            narrowestBufferPct: 2.5
        )
    }

    func getSnapshot(in context: Context, completion: @escaping (HaoziWidgetEntry) -> Void) {
        completion(loadCachedEntry())
    }

    private final class TimelineCompletionBox: @unchecked Sendable {
        let completion: (Timeline<HaoziWidgetEntry>) -> Void
        init(_ completion: @escaping (Timeline<HaoziWidgetEntry>) -> Void) {
            self.completion = completion
        }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<HaoziWidgetEntry>) -> Void) {
        let completionBox = TimelineCompletionBox(completion)
        let finish: @Sendable (Timeline<HaoziWidgetEntry>) -> Void = { timeline in
            completionBox.completion(timeline)
        }
        Task {
            let now = Date()
            guard HaoziSharedPrefs.isAppGroupAvailable, let defaults = HaoziSharedPrefs.groupDefaults else {
                let degraded = Self.appGroupUnavailableEntry(date: now)
                finish(Timeline(entries: [degraded], policy: .after(now.addingTimeInterval(3600))))
                return
            }
            var isPrivacy = HaoziSharedPrefs.isPrivacyMaskEnabled()
            var isIntl = HaoziSharedPrefs.isIntlColorMode()

            var snapshotDict: [String: Any] = [:]
            if let data = defaults.data(forKey: Self.snapshotKey),
               let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                snapshotDict = parsed
            }

            var headline = (snapshotDict["marketHeadline"] as? String) ?? "等待同步"
            var score = (snapshotDict["marketScore"] as? Int) ?? (snapshotDict["marketScore"] as? NSNumber)?.intValue ?? 0
            var targetSlots = (snapshotDict["targetSlots"] as? Int) ?? (snapshotDict["targetSlots"] as? NSNumber)?.intValue ?? 3
            var todoCount = (snapshotDict["todoCount"] as? Int) ?? (snapshotDict["todoCount"] as? NSNumber)?.intValue ?? 0
            var stopLineSummary = (snapshotDict["stopLineSummary"] as? String) ?? "打开 App 刷新今日决策"
            var topHoldingSummary = (snapshotDict["topHoldingSummary"] as? String) ?? ""
            var updatedAt = (snapshotDict["updatedAt"] as? String) ?? ""
            var primaryAction = (snapshotDict["primaryAction"] as? String) ?? ""
            var riskLevel = (snapshotDict["riskLevel"] as? String) ?? "safe"
            var isOffline = (snapshotDict["isOffline"] as? Bool) ?? false

            let islandItems = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
            let islandSecids = Set(islandItems.map { $0.secid })
            var persistedItems = islandItems
            var seenPersisted = islandSecids
            for item in HaoziSharedPrefs.loadWidgetWatchlistItems() where persistedItems.count < 6 {
                if seenPersisted.insert(item.secid).inserted {
                    persistedItems.append(item)
                }
            }
            var activeItems = persistedItems

            let lastFetchTs = HaoziSharedPrefs.lastWidgetFetchTimestamp
            let nowTs = now.timeIntervalSince1970
            HaoziSharedPrefs.lastWidgetTimelineTimestamp = nowTs
            let isRecentlyFetched = lastFetchTs > 0 && nowTs >= lastFetchTs && (nowTs - lastFetchTs) < 45.0
            let isTrackedMarketOpen = HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(
                for: persistedItems.map { $0.secid },
                now: now
            )
            let hasValidCachedQuotes = persistedItems.contains { $0.price.isFinite && $0.price > 0 }
            let postCloseToken = HaoziSharedPrefs.postCloseSettlementToken(
                for: persistedItems.map { $0.secid },
                at: now
            )
            let needsPostCloseSettlement = !isTrackedMarketOpen
                && hasValidCachedQuotes
                && postCloseToken != nil
                && (HaoziSharedPrefs.lastPostCloseSettledDay != postCloseToken)
                && (lastFetchTs <= 0 || (nowTs - lastFetchTs) > 300.0)
            var didAttemptFetch = false
            var didFetchSucceed = false

            // Reuse local App Group cache without network traffic when recently fetched or already post-close settled
            if !persistedItems.isEmpty && !isRecentlyFetched && (isTrackedMarketOpen || !hasValidCachedQuotes || needsPostCloseSettlement) {
                didAttemptFetch = true
                let refreshResult = await HaoziSharedQuoteEngine.refreshItems(persistedItems)
                // Re-read latest App Group prefs & snapshot after async network I/O to avoid cross-process RMW race
                isPrivacy = HaoziSharedPrefs.isPrivacyMaskEnabled()
                isIntl = HaoziSharedPrefs.isIntlColorMode()
                if let latestData = defaults.data(forKey: Self.snapshotKey),
                   let latestParsed = try? JSONSerialization.jsonObject(with: latestData) as? [String: Any] {
                    snapshotDict = latestParsed
                    headline = (snapshotDict["marketHeadline"] as? String) ?? "等待同步"
                    score = (snapshotDict["marketScore"] as? Int) ?? (snapshotDict["marketScore"] as? NSNumber)?.intValue ?? 0
                    targetSlots = (snapshotDict["targetSlots"] as? Int) ?? (snapshotDict["targetSlots"] as? NSNumber)?.intValue ?? 3
                    todoCount = (snapshotDict["todoCount"] as? Int) ?? (snapshotDict["todoCount"] as? NSNumber)?.intValue ?? 0
                    stopLineSummary = (snapshotDict["stopLineSummary"] as? String) ?? "打开 App 刷新今日决策"
                    topHoldingSummary = (snapshotDict["topHoldingSummary"] as? String) ?? ""
                    updatedAt = (snapshotDict["updatedAt"] as? String) ?? ""
                    primaryAction = (snapshotDict["primaryAction"] as? String) ?? ""
                    riskLevel = (snapshotDict["riskLevel"] as? String) ?? "safe"
                    isOffline = (snapshotDict["isOffline"] as? Bool) ?? false
                }
                if refreshResult.didFetch {
                    let latestIsland = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
                    let latestWatchlist = Array(HaoziSharedPrefs.loadWidgetWatchlistItems().prefix(6))
                    let mergedIsland: [HaoziIslandStockItem]
                    if !latestIsland.isEmpty {
                        mergedIsland = Array(HaoziSharedQuoteEngine.mergeQuoteFields(from: refreshResult.items, into: latestIsland).prefix(3))
                        HaoziSharedPrefs.savePersistedIslandItems(mergedIsland)
                    } else {
                        mergedIsland = []
                    }
                    let mergedWatchlist: [HaoziIslandStockItem]
                    if !latestWatchlist.isEmpty {
                        mergedWatchlist = Array(HaoziSharedQuoteEngine.mergeQuoteFields(from: refreshResult.items, into: latestWatchlist).prefix(6))
                        HaoziSharedPrefs.saveWidgetWatchlistItems(mergedWatchlist)
                    } else {
                        mergedWatchlist = []
                    }
                    didFetchSucceed = true
                    HaoziSharedPrefs.lastWidgetFetchTimestamp = Date().timeIntervalSince1970
                    if !isTrackedMarketOpen, let settledToken = postCloseToken {
                        HaoziSharedPrefs.lastPostCloseSettledDay = settledToken
                    }
                    // v31.1.0 Dual-Engine Booster: Piggyback fresh WidgetKit quotes onto active/stale Dynamic Island
                    let islandSyncSource = mergedIsland.isEmpty ? Array(mergedWatchlist.prefix(3)) : mergedIsland
                    if !islandSyncSource.isEmpty {
                        await HaoziSharedQuoteEngine.syncActiveLiveActivitiesFromExtension(
                            items: islandSyncSource,
                            isMarketClosed: !isTrackedMarketOpen,
                            rotate: islandSyncSource.count >= 2
                        )
                    }

                    var freshItems = mergedIsland
                    var seenFresh = Set(mergedIsland.map { $0.secid })
                    for item in mergedWatchlist where freshItems.count < 6 {
                        if seenFresh.insert(item.secid).inserted {
                            freshItems.append(item)
                        }
                    }
                    activeItems = freshItems

                    if !freshItems.isEmpty {
                    updatedAt = normalizeUpdatedDateTime(refreshResult.updatedAt, fallbackDate: now)
                    isOffline = false

                    let previousRiskLevel = riskLevel
                    let wasAlertState = (previousRiskLevel == "danger" || previousRiskLevel == "warn")
                    let narrowest = Self.narrowestStopItem(in: freshItems)
                    let hasStopTrackedItems = (narrowest != nil)
                    if freshItems.contains(where: { $0.riskPriority >= 2 }) {
                        riskLevel = "danger"
                    } else if freshItems.contains(where: { $0.riskPriority == 1 }) {
                        riskLevel = "warn"
                    } else if !hasStopTrackedItems && (wasAlertState || todoCount > 0) {
                        // Do not downgrade an existing portfolio alert/todo when refreshed items have no stop-loss lines
                        riskLevel = previousRiskLevel
                    } else {
                        riskLevel = "safe"
                    }
                    if hasStopTrackedItems && previousRiskLevel == "danger" && riskLevel == "safe" {
                        todoCount = 0
                        snapshotDict["todoCount"] = 0
                    }

                    if !isPrivacy {
                        if let lead = freshItems.first {
                            topHoldingSummary = "\(lead.name) \(formatStockPrice(lead.price, secid: lead.secid)) \(formatSignedPct(lead.changePct))"
                        }
                        if let narrowest = narrowest {
                            if narrowest.riskPriority >= 2 {
                                stopLineSummary = "🚨 破止损：\(narrowest.name) \(formatBufferSigned(narrowest.bufferPct))"
                                primaryAction = "\(narrowest.name) 跌破防守止损线，请立即核查"
                            } else if narrowest.riskPriority == 1 {
                                stopLineSummary = "🛡 最窄止损距：\(narrowest.name) \(formatBufferSigned(narrowest.bufferPct))"
                                primaryAction = "\(narrowest.name) 接近止损线，注意盯盘"
                            } else {
                                stopLineSummary = "🛡 最窄止损距：\(narrowest.name) \(formatBufferSigned(narrowest.bufferPct))"
                                if wasAlertState
                                    || primaryAction.isEmpty
                                    || primaryAction.contains("跌破防守止损线")
                                    || primaryAction.contains("破止损卖出")
                                    || primaryAction.hasPrefix("🚨")
                                    || primaryAction.hasPrefix("盯紧 ")
                                    || primaryAction.contains("接近止损线")
                                    || primaryAction.contains("高危风控信号")
                                    || primaryAction.contains("核对止损防线")
                                    || primaryAction.contains("隐私模式")
                                    || primaryAction.contains("优先清仓止损")
                                    || primaryAction.contains("破位预警")
                                    || primaryAction.contains("止损警戒")
                                    || primaryAction.contains("已跌破止损线") {
                                    primaryAction = "持仓安全 · 按策略纪律持有"
                                }
                            }
                        } else if !wasAlertState && todoCount == 0 {
                            if stopLineSummary.isEmpty
                                || stopLineSummary.contains("破止损")
                                || stopLineSummary.contains("最窄止损距")
                                || stopLineSummary.contains("隐私")
                                || stopLineSummary.contains("破位")
                                || stopLineSummary.contains("接近止损")
                                || stopLineSummary.contains("距止损")
                                || stopLineSummary.hasPrefix("⚠") {
                                stopLineSummary = "🛡 暂未设防守止损线"
                            }
                            if primaryAction.contains("跌破防守止损线")
                                || primaryAction.contains("破止损卖出")
                                || primaryAction.hasPrefix("🚨")
                                || primaryAction.hasPrefix("盯紧 ")
                                || primaryAction.contains("接近止损线")
                                || primaryAction.contains("高危风控信号")
                                || primaryAction.contains("核对止损防线")
                                || primaryAction.contains("隐私模式")
                                || primaryAction.contains("优先清仓止损")
                                || primaryAction.contains("破位预警")
                                || primaryAction.contains("止损警戒")
                                || primaryAction.contains("已跌破止损线") {
                                primaryAction = "持仓安全 · 按策略纪律持有"
                            }
                        }
                        if headline == "等待同步" {
                            headline = "实时盯盘"
                        }
                    } else {
                        topHoldingSummary = "隐私保护已开启"
                        if riskLevel == "danger" {
                            stopLineSummary = "🛡 风控提示：存在破位标的"
                            primaryAction = "检测到高危风控信号，请打开 App 查看"
                        } else if riskLevel == "warn" {
                            stopLineSummary = "🛡 风控提示：存在接近止损标的"
                            primaryAction = "请打开 App 核对止损防线"
                        } else {
                            stopLineSummary = "🛡 隐私遮罩已开启 · 持仓正常"
                            primaryAction = "隐私模式已开启 · 持仓防线正常"
                        }
                    }

                    // Sync updated snapshot back to App Group JSON (including masked summaries in privacy mode)
                    snapshotDict["updatedAt"] = updatedAt
                    snapshotDict["riskLevel"] = riskLevel
                    snapshotDict["isOffline"] = false
                    snapshotDict["marketHeadline"] = headline
                    snapshotDict["stopLineSummary"] = stopLineSummary
                    snapshotDict["topHoldingSummary"] = topHoldingSummary
                    if !primaryAction.isEmpty {
                        snapshotDict["primaryAction"] = primaryAction
                    }
                    if let encoded = try? JSONSerialization.data(withJSONObject: snapshotDict) {
                        defaults.set(encoded, forKey: Self.snapshotKey)
                    }
                    }
                }
            }

            if !didFetchSucceed && isRecentlyFetched && !activeItems.isEmpty {
                await HaoziSharedQuoteEngine.syncActiveLiveActivitiesFromExtension(
                    items: Array(activeItems.prefix(3)),
                    isMarketClosed: !isTrackedMarketOpen,
                    rotate: false
                )
            }
            let narrowestPct = Self.narrowestStopItem(in: activeItems)?.bufferPct
            let secids = activeItems.map { $0.secid }
            let trackedMarkets = Set(
                secids
                    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                    .map { HaoziMarket.detect(from: $0) }
            )
            let isTraditionalMarketOpen: Bool = trackedMarkets.isEmpty
                ? HaoziMarket.cn.isOpen(at: now)
                : trackedMarkets.contains { $0 != .crypto && $0.isOpen(at: now) }
            let isOpen = HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: secids, now: now)
            // Respect iOS WidgetKit daily budget (~40-70/day): 15m when CN/HK/US equities are open,
            // 30m when only 24/7 crypto is open or all markets are closed, while pre-generating
            // rotating timeline entries for smooth zero-budget rotation!
            let refreshIntervalMinutes = isTraditionalMarketOpen ? 15 : 30
            let baseOffset = HaoziSharedPrefs.widgetRotationOffset
            let entryCount = (!isPrivacy && activeItems.count > 1) ? (isTraditionalMarketOpen ? 5 : 3) : 1
            let stepMinutes = isTraditionalMarketOpen ? 3 : 10
            var entries: [HaoziWidgetEntry] = []
            entries.reserveCapacity(entryCount)

            for step in 0..<entryCount {
                let entryDate = Calendar.current.date(byAdding: .minute, value: step * stepMinutes, to: now)
                    ?? now.addingTimeInterval(Double(step * stepMinutes * 60))
                let rotatedAll: [HaoziIslandStockItem]
                if activeItems.count > 1 {
                    let shift = (baseOffset + step) % activeItems.count
                    rotatedAll = Array(activeItems[shift...]) + Array(activeItems[..<shift])
                } else {
                    rotatedAll = activeItems
                }
                let displayItems = Array(rotatedAll.prefix(3))
                var stepTopSummary = topHoldingSummary
                if !isPrivacy, let lead = displayItems.first {
                    stepTopSummary = "\(lead.name) \(formatStockPrice(lead.price, secid: lead.secid)) \(formatSignedPct(lead.changePct))"
                }
                entries.append(HaoziWidgetEntry(
                    date: entryDate,
                    headline: headline,
                    score: score,
                    targetSlots: targetSlots,
                    todoCount: todoCount,
                    stopLineSummary: stopLineSummary,
                    topHoldingSummary: stepTopSummary,
                    updatedAt: updatedAt,
                    primaryAction: primaryAction,
                    riskLevel: riskLevel,
                    isOffline: isOffline,
                    topItems: isPrivacy ? [] : displayItems,
                    isPrivacyMasked: isPrivacy,
                    isIntlColorMode: isIntl,
                    narrowestBufferPct: narrowestPct
                ))
            }

            let nextRefresh: Date
            if didAttemptFetch && !didFetchSucceed && isOpen {
                // Fast 4-minute retry on transient WidgetKit network failure during open market
                nextRefresh = now.addingTimeInterval(4 * 60)
            } else if isOpen {
                nextRefresh = Calendar.current.date(byAdding: .minute, value: refreshIntervalMinutes, to: now)
                    ?? now.addingTimeInterval(Double(refreshIntervalMinutes * 60))
            } else {
                let targetMarkets: Set<HaoziMarket> = trackedMarkets.isEmpty ? [.cn] : trackedMarkets
                let nearestOpen = targetMarkets
                    .map { $0.nextOpenDate(after: now) }
                    .min() ?? now.addingTimeInterval(2 * 3600)
                let capped = min(nearestOpen, now.addingTimeInterval(2 * 3600))
                nextRefresh = max(capped, now.addingTimeInterval(60))
            }

            finish(Timeline(entries: entries, policy: .after(nextRefresh)))
        }
    }

    private static func appGroupUnavailableEntry(date: Date = Date()) -> HaoziWidgetEntry {
        HaoziWidgetEntry(
            date: date,
            headline: "未开启共享",
            score: 0,
            targetSlots: 3,
            todoCount: 0,
            stopLineSummary: "需开启 App Group 跨进程共享",
            topHoldingSummary: "主 App 与小组件当前处于进程隔离模式",
            updatedAt: "",
            primaryAction: "付费开发者账号请在双端开启 App Groups",
            riskLevel: "safe",
            isOffline: true,
            topItems: [],
            isPrivacyMasked: false,
            isIntlColorMode: false,
            narrowestBufferPct: nil
        )
    }

    private func loadCachedEntry() -> HaoziWidgetEntry {
        guard HaoziSharedPrefs.isAppGroupAvailable, let defaults = HaoziSharedPrefs.groupDefaults else {
            return Self.appGroupUnavailableEntry()
        }
        let isPrivacy = HaoziSharedPrefs.isPrivacyMaskEnabled()
        let isIntl = HaoziSharedPrefs.isIntlColorMode()
        let islandItems = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
        var persistedItems = islandItems
        var seenCached = Set(islandItems.map { $0.secid })
        for item in HaoziSharedPrefs.loadWidgetWatchlistItems() where persistedItems.count < 6 {
            if seenCached.insert(item.secid).inserted {
                persistedItems.append(item)
            }
        }
        let narrowestPct = Self.narrowestStopItem(in: persistedItems)?.bufferPct
        let displayItems = Array(persistedItems.prefix(3))

        if let data = defaults.data(forKey: Self.snapshotKey),
           let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            return HaoziWidgetEntry(
                date: Date(),
                headline: (dict["marketHeadline"] as? String) ?? "平稳",
                score: (dict["marketScore"] as? Int) ?? (dict["marketScore"] as? NSNumber)?.intValue ?? 0,
                targetSlots: (dict["targetSlots"] as? Int) ?? (dict["targetSlots"] as? NSNumber)?.intValue ?? 3,
                todoCount: (dict["todoCount"] as? Int) ?? (dict["todoCount"] as? NSNumber)?.intValue ?? 0,
                stopLineSummary: (dict["stopLineSummary"] as? String) ?? "打开 App 刷新今日决策",
                topHoldingSummary: (dict["topHoldingSummary"] as? String) ?? "",
                updatedAt: (dict["updatedAt"] as? String) ?? "",
                primaryAction: (dict["primaryAction"] as? String) ?? "",
                riskLevel: (dict["riskLevel"] as? String) ?? "safe",
                isOffline: (dict["isOffline"] as? Bool) ?? false,
                topItems: isPrivacy ? [] : displayItems,
                isPrivacyMasked: isPrivacy,
                isIntlColorMode: isIntl,
                narrowestBufferPct: narrowestPct
            )
        }
        return HaoziWidgetEntry(
            date: Date(),
            headline: "等待同步",
            score: 0,
            targetSlots: 3,
            todoCount: 0,
            stopLineSummary: "打开 App 刷新今日决策",
            topHoldingSummary: "暂无持仓快照",
            updatedAt: "",
            primaryAction: "打开 App 同步今日领航计划",
            riskLevel: "safe",
            isOffline: false,
            topItems: isPrivacy ? [] : displayItems,
            isPrivacyMasked: isPrivacy,
            isIntlColorMode: isIntl,
            narrowestBufferPct: narrowestPct
        )
    }

    private static func narrowestStopItem(in items: [HaoziIslandStockItem]) -> HaoziIslandStockItem? {
        let withStop = items.filter { $0.stopPrice > 0 }
        return withStop.min(by: { $0.bufferPct < $1.bufferPct })
    }
}

// MARK: - Obsidian Container Background Modifier

private struct HaoziWidgetBackgroundModifier: ViewModifier {
    let family: WidgetFamily
    let isDanger: Bool

    private var isAccessoryFamily: Bool {
        switch family {
        case .accessoryRectangular, .accessoryInline, .accessoryCircular:
            return true
        default:
            return false
        }
    }

    @ViewBuilder
    private var obsidianBackdrop: some View {
        ZStack {
            HaoziTerminalPalette.obsidianGradient
            RadialGradient(
                colors: [
                    (isDanger ? HaoziTerminalPalette.coral : HaoziTerminalPalette.champagneGold).opacity(0.06),
                    Color.clear
                ],
                center: .topTrailing,
                startRadius: 6,
                endRadius: 155
            )
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .strokeBorder(HaoziTerminalPalette.topShimmerBorder(isDanger: isDanger), lineWidth: 0.5)
        }
    }

    func body(content: Content) -> some View {
        if #available(iOS 17.0, *) {
            if isAccessoryFamily {
                content.containerBackground(.clear, for: .widget)
            } else {
                content
                    .padding(14)
                    .containerBackground(for: .widget) {
                        obsidianBackdrop
                    }
            }
        } else {
            if isAccessoryFamily {
                content
            } else {
                content
                    .padding(14)
                    .background(obsidianBackdrop)
            }
        }
    }
}

// MARK: - Desktop & Lock Screen Market Widget View

struct HaoziMarketWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: HaoziMarketProvider.Entry

    private var riskAccentColor: Color {
        switch entry.riskLevel {
        case "danger": return HaoziTerminalPalette.coral
        case "warn": return HaoziTerminalPalette.amber
        default: return entry.score >= 4 ? HaoziTerminalPalette.champagneGold : HaoziTerminalPalette.iceCyan
        }
    }

    private var primaryHeadline: String {
        if entry.isPrivacyMasked {
            if entry.riskLevel == "danger" { return "检测到高危风控信号" }
            if entry.riskLevel == "warn" { return "存在接近止损标的" }
            return "隐私保护已开启"
        }
        return entry.primaryAction.isEmpty ? entry.headline : entry.primaryAction
    }

    private var formattedTime: String {
        shortHHMM(entry.updatedAt)
    }

    private var compactFormattedTime: String {
        shortHHMM(entry.updatedAt, includeCrossDayDate: false)
    }

    private var accessibilitySummary: String {
        if entry.isPrivacyMasked {
            return "浩子领航，隐私遮罩已开启，大盘强度 \(entry.score) 分，满分 6 分，待办 \(entry.todoCount) 笔"
        }
        let offlinePrefix = entry.isOffline ? "离线缓存，" : ""
        let riskDesc = entry.riskLevel == "danger" ? "高危预警，" : (entry.riskLevel == "warn" ? "警戒提示，" : "")
        if let lead = entry.topItems.first {
            return "浩子领航，\(offlinePrefix)\(riskDesc)\(lead.name) 现价 \(formatStockPrice(lead.price, secid: lead.secid))，涨跌幅 \(formatSignedPct(lead.changePct))，大盘强度 \(entry.score) 分，满分 6 分"
        }
        return "浩子领航，\(offlinePrefix)\(riskDesc)\(primaryHeadline)，\(entry.stopLineSummary)，大盘强度 \(entry.score) 分，满分 6 分，待办 \(entry.todoCount) 笔"
    }

    @ViewBuilder
    private func widgetRefreshButton(compact: Bool = false) -> some View {
        if #available(iOS 17.0, *) {
            #if canImport(AppIntents)
            let btnSize: CGFloat = compact ? 18 : 20
            let iconSize: CGFloat = compact ? 8.5 : 9.2
            HStack(spacing: compact ? 3 : 4) {
                if !entry.isPrivacyMasked && entry.topItems.count > 1 {
                    Button(intent: HaoziNextWidgetStockIntent()) {
                        Image(systemName: "arrow.2.squarepath")
                            .font(.system(size: iconSize, weight: .bold))
                            .foregroundColor(HaoziTerminalPalette.champagneGold)
                            .frame(width: btnSize, height: btnSize)
                            .background(Color.white.opacity(0.08), in: Circle())
                            .overlay(
                                Circle()
                                    .strokeBorder(Color.white.opacity(0.14), lineWidth: 0.6)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("轮换下一个盯盘标的")
                }
                #if canImport(ActivityKit)
                Button(intent: HaoziRefreshWidgetIntent()) {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: iconSize, weight: .bold))
                        .foregroundColor(HaoziTerminalPalette.iceCyan)
                        .frame(width: btnSize, height: btnSize)
                        .background(Color.white.opacity(0.09), in: Circle())
                        .overlay(
                            Circle()
                                .strokeBorder(Color.white.opacity(0.14), lineWidth: 0.6)
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel("刷新实时行情")
                #endif
            }
            #endif
        }
    }

    @ViewBuilder
    private func desktopTopStatusBar(showHeadline: Bool) -> some View {
        HStack(spacing: 5) {
            // Restrained weather dot + optional headline
            HStack(spacing: 4) {
                Circle()
                    .fill(riskAccentColor)
                    .frame(width: 5.5, height: 5.5)
                if showHeadline {
                    Text(entry.headline)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.white.opacity(0.92))
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
            }

            // Market temperature score capsule
            Text(showHeadline ? "温度 \(entry.score)/6" : "\(entry.score)/6")
                .font(.system(size: 9.5, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundColor(riskAccentColor)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(riskAccentColor.opacity(0.15), in: Capsule())
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)

            if showHeadline && entry.todoCount > 0 && !entry.isPrivacyMasked {
                Text("待办 \(entry.todoCount)")
                    .font(.system(size: 9.5, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundColor(Color.white.opacity(0.72))
                    .padding(.horizontal, 5.5)
                    .padding(.vertical, 2)
                    .background(Color.white.opacity(0.08), in: Capsule())
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }

            Spacer(minLength: 2)

            let displayTime = showHeadline ? formattedTime : compactFormattedTime
            if !displayTime.isEmpty {
                Text(showHeadline ? "↻ \(displayTime)" : displayTime)
                    .font(.system(size: showHeadline ? 9.5 : 9.0, weight: .medium, design: .rounded))
                    .monospacedDigit()
                    .foregroundColor(Color.white.opacity(0.52))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }

            widgetRefreshButton(compact: !showHeadline)
        }
    }

    @ViewBuilder
    private func privacyShieldBody(compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: compact ? 6 : 8) {
            HStack(spacing: 7) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(riskAccentColor.opacity(0.16))
                        .frame(width: compact ? 26 : 30, height: compact ? 26 : 30)
                    Image(systemName: "lock.shield.fill")
                        .font(.system(size: compact ? 13 : 15, weight: .semibold))
                        .foregroundColor(riskAccentColor)
                }
                VStack(alignment: .leading, spacing: 1.5) {
                    Text("隐私遮罩已开启")
                        .font(.system(size: compact ? 12.5 : 14, weight: .bold))
                        .foregroundColor(.white)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                    Text(entry.riskLevel == "danger" ? "风控告警：请解锁查看" : (entry.riskLevel == "warn" ? "风控警戒：建议核查" : "标的与价格已脱敏隐藏"))
                        .font(.system(size: compact ? 10 : 11, weight: .medium))
                        .foregroundColor(entry.riskLevel == "safe" ? Color.white.opacity(0.56) : riskAccentColor)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
                Spacer(minLength: 0)
            }
            if !compact {
                HStack(spacing: 8) {
                    Text("仓位上限 \(entry.targetSlots) 席")
                        .font(.system(size: 10.5, weight: .medium, design: .rounded))
                        .monospacedDigit()
                        .foregroundColor(Color.white.opacity(0.68))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(HaoziTerminalPalette.cardSurface, in: Capsule())
                    Text("待办 \(entry.todoCount) 笔")
                        .font(.system(size: 10.5, weight: .medium, design: .rounded))
                        .monospacedDigit()
                        .foregroundColor(Color.white.opacity(0.68))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(HaoziTerminalPalette.cardSurface, in: Capsule())
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(compact ? 8 : 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(HaoziTerminalPalette.cardSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(HaoziTerminalPalette.cardBorder, lineWidth: 0.6)
                )
        )
    }

    @ViewBuilder
    private func smallStockContent(_ item: HaoziIslandStockItem) -> some View {
        let pColor = HaoziTerminalPalette.priceColor(item.changePct, isIntl: entry.isIntlColorMode)
        let bufColor = HaoziTerminalPalette.riskAccentColor(item)

        VStack(alignment: .leading, spacing: 3.5) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(item.name)
                    .font(.system(size: 13.5, weight: .bold))
                    .foregroundColor(.white)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                Spacer(minLength: 2)
                Text(cleanStockCode(item.secid))
                    .font(.system(size: 9, weight: .medium, design: .monospaced))
                    .foregroundColor(Color.white.opacity(0.42))
                    .lineLimit(1)
            }

            Text(formatStockPrice(item.price, secid: item.secid))
                .font(.system(size: 20.5, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundColor(.white)
                .lineLimit(1)
                .minimumScaleFactor(0.68)

            let sigStyle = HaoziTerminalPalette.signalBadgeColors(item)
            HStack(spacing: 4) {
                Text(formatArrowPct(item.changePct))
                    .font(.system(size: 10, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundColor(pColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(pColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 5.5, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                            .strokeBorder(pColor.opacity(0.24), lineWidth: 0.5)
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.72)
                Text(item.resolvedSignalBadge)
                    .font(.system(size: 9.5, weight: .heavy))
                    .foregroundColor(sigStyle.fg)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(sigStyle.bg, in: Capsule())
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 0)
            }

            Spacer(minLength: 2)

            if item.stopPrice > 0 {
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(item.bufferPct <= 0 ? "破位卖出" : "止损 \(formatStockPrice(item.stopPrice, secid: item.secid))")
                            .font(.system(size: 9, weight: .semibold, design: .rounded))
                            .monospacedDigit()
                            .foregroundColor(item.bufferPct <= 0 ? HaoziTerminalPalette.coral : Color.white.opacity(0.62))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                        Spacer(minLength: 2)
                        Text(formatBufferSigned(item.bufferPct))
                            .font(.system(size: 9.5, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .foregroundColor(bufColor)
                    }
                    StopBufferProgressBar(bufferPct: item.bufferPct, hasStopLine: true, height: 3.5)
                }
            } else {
                Text(cleanedStopSummary(entry.stopLineSummary))
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundColor(Color.white.opacity(0.56))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
        }
    }

    @ViewBuilder
    private func mediumStockCard(_ item: HaoziIslandStockItem, isThreeColumn: Bool) -> some View {
        let pColor = HaoziTerminalPalette.priceColor(item.changePct, isIntl: entry.isIntlColorMode)
        let bufColor = HaoziTerminalPalette.riskAccentColor(item)
        let cardBorderColor: Color = item.riskPriority >= 2
            ? HaoziTerminalPalette.coral.opacity(0.52)
            : (item.riskPriority == 1 ? HaoziTerminalPalette.amber.opacity(0.36) : HaoziTerminalPalette.cardBorder)

        VStack(alignment: .leading, spacing: 4) {
            let sigStyle = HaoziTerminalPalette.signalBadgeColors(item)
            HStack(spacing: 3) {
                Text(item.name)
                    .font(.system(size: isThreeColumn ? 11 : 12.5, weight: .bold))
                    .foregroundColor(.white)
                    .lineLimit(1)
                    .minimumScaleFactor(0.72)
                Spacer(minLength: 2)
                Text(isThreeColumn ? item.compactSignalChar : item.resolvedSignalBadge)
                    .font(.system(size: isThreeColumn ? 8.5 : 9, weight: .heavy))
                    .foregroundColor(sigStyle.fg)
                    .padding(.horizontal, isThreeColumn ? 4.5 : 5.5)
                    .padding(.vertical, 1.5)
                    .background(sigStyle.bg, in: Capsule())
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }

            Text(formatStockPrice(item.price, secid: item.secid))
                .font(.system(size: isThreeColumn ? 14.5 : 17.5, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundColor(.white)
                .lineLimit(1)
                .minimumScaleFactor(0.68)

            Text(formatArrowPct(item.changePct))
                .font(.system(size: isThreeColumn ? 9.5 : 10.5, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .foregroundColor(pColor)
                .padding(.horizontal, 5.5)
                .padding(.vertical, 1.5)
                .background(pColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 5.5, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                        .strokeBorder(pColor.opacity(0.24), lineWidth: 0.5)
                )
                .lineLimit(1)
                .minimumScaleFactor(0.72)

            Spacer(minLength: 1)

            VStack(alignment: .leading, spacing: 2.5) {
                HStack(spacing: 2) {
                    if !isThreeColumn || item.stopPrice <= 0 {
                        Text(item.stopPrice <= 0 ? "未设止损" : (item.bufferPct <= 0 ? "破位" : "安全垫"))
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundColor(Color.white.opacity(0.52))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                    }
                    Spacer(minLength: 1)
                    if item.stopPrice > 0 {
                        Text(formatBufferSigned(item.bufferPct))
                            .font(.system(size: 9.5, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .foregroundColor(bufColor)
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                    }
                }
                StopBufferProgressBar(bufferPct: item.bufferPct, hasStopLine: item.stopPrice > 0, height: 3.5)
            }
        }
        .padding(.horizontal, isThreeColumn ? 7 : 9)
        .padding(.vertical, isThreeColumn ? 5.5 : 7)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(HaoziTerminalPalette.cardSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .strokeBorder(cardBorderColor, lineWidth: 0.7)
                )
        )
    }

    @ViewBuilder
    private func fallbackDesktopBody(isMedium: Bool) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(primaryHeadline)
                .font(.system(size: isMedium ? 15 : 13.5, weight: .bold))
                .foregroundColor(entry.riskLevel == "danger" ? HaoziTerminalPalette.coral : .white)
                .lineLimit(2)
                .minimumScaleFactor(0.8)

            if !entry.topHoldingSummary.isEmpty {
                Text(entry.topHoldingSummary)
                    .font(.system(size: 11.5, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundColor(HaoziTerminalPalette.iceCyan.opacity(0.92))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }

            Spacer(minLength: 2)

            if let buf = entry.narrowestBufferPct {
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(cleanedStopSummary(entry.stopLineSummary))
                            .font(.system(size: 10, weight: .medium))
                            .foregroundColor(Color.white.opacity(0.68))
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                        Spacer(minLength: 4)
                        Text(formatBufferSigned(buf))
                            .font(.system(size: 10, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .foregroundColor(HaoziTerminalPalette.bufferColor(buf))
                    }
                    StopBufferProgressBar(bufferPct: buf, hasStopLine: true, height: 3.5)
                }
            } else {
                Text(cleanedStopSummary(entry.stopLineSummary))
                    .font(.system(size: 10.5, weight: .medium))
                    .monospacedDigit()
                    .foregroundColor(Color.white.opacity(0.60))
                    .lineLimit(2)
                    .minimumScaleFactor(0.78)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    var body: some View {
        Group {
            switch family {
            case .accessoryCircular:
                let clampedScore = min(max(Double(entry.score), 0.0), 6.0)
                Gauge(value: clampedScore, in: 0...6) {
                    Text("大盘")
                        .font(.system(size: 8, weight: .semibold))
                } currentValueLabel: {
                    Text("\(entry.score)")
                        .font(.system(size: 16, weight: .bold, design: .rounded))
                        .monospacedDigit()
                }
                .gaugeStyle(.accessoryCircular)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(accessibilitySummary)

            case .accessoryInline:
                HStack(spacing: 4) {
                    Image(systemName: entry.riskLevel == "danger" ? "exclamationmark.triangle.fill" : "chart.line.uptrend.xyaxis")
                    Text(entry.riskLevel == "danger"
                         ? primaryHeadline
                         : "浩子 \(entry.headline) · \(entry.score)/6")
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .monospacedDigit()
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(accessibilitySummary)

            case .accessoryRectangular:
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 4) {
                        HStack(spacing: 3) {
                            Image(systemName: entry.riskLevel == "danger" ? "exclamationmark.triangle.fill" : "chart.line.uptrend.xyaxis")
                                .font(.system(size: 9, weight: .bold))
                            Text(entry.riskLevel == "danger" ? "高危预警" : "浩子领航")
                                .font(.system(size: 11, weight: .semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                        }
                        Spacer(minLength: 4)
                        Text(formattedTime.isEmpty ? "\(entry.score)/6" : formattedTime)
                            .font(.system(size: 10, weight: .medium, design: .rounded))
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .layoutPriority(2)
                    }
                    Text(primaryHeadline)
                        .font(.system(size: 13, weight: .bold))
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.72)
                        .allowsTightening(true)
                    Text(entry.isPrivacyMasked ? "隐私遮罩已开启" : cleanedStopSummary(entry.stopLineSummary))
                        .font(.system(size: 11, weight: .regular))
                        .foregroundStyle(.secondary)
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.72)
                        .allowsTightening(true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(accessibilitySummary)

            case .systemMedium:
                VStack(alignment: .leading, spacing: 8) {
                    desktopTopStatusBar(showHeadline: true)
                    if entry.isPrivacyMasked {
                        privacyShieldBody(compact: false)
                    } else if entry.topItems.count >= 2 {
                        let shownItems = Array(entry.topItems.prefix(3))
                        HStack(spacing: 7) {
                            ForEach(shownItems) { item in
                                if let dest = haoziStockDeepLinkURL(item.secid, isPrivacyMasked: entry.isPrivacyMasked) {
                                    Link(destination: dest) {
                                        mediumStockCard(item, isThreeColumn: shownItems.count >= 3)
                                    }
                                } else {
                                    mediumStockCard(item, isThreeColumn: shownItems.count >= 3)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if let lead = entry.topItems.first {
                        HStack(spacing: 10) {
                            if let dest = haoziStockDeepLinkURL(lead.secid, isPrivacyMasked: entry.isPrivacyMasked) {
                                Link(destination: dest) {
                                    mediumStockCard(lead, isThreeColumn: false)
                                }
                            } else {
                                mediumStockCard(lead, isThreeColumn: false)
                            }
                            fallbackDesktopBody(isMedium: true)
                                .padding(.vertical, 2)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        fallbackDesktopBody(isMedium: true)
                    }
                }
                .accessibilityElement(children: .contain)

            default:
                // .systemSmall and fallback
                VStack(alignment: .leading, spacing: 5) {
                    desktopTopStatusBar(showHeadline: false)
                    if entry.isPrivacyMasked {
                        privacyShieldBody(compact: true)
                    } else if let lead = entry.topItems.first {
                        smallStockContent(lead)
                    } else {
                        fallbackDesktopBody(isMedium: false)
                    }
                }
                .accessibilityElement(children: .contain)
            }
        }
        .widgetURL((!entry.isPrivacyMasked ? entry.topItems.first.flatMap { haoziStockDeepLinkURL($0.secid, isPrivacyMasked: entry.isPrivacyMasked) } : nil) ?? URL(string: "haozi://autopilot?focus=action"))
        .modifier(HaoziWidgetBackgroundModifier(family: family, isDanger: entry.riskLevel == "danger"))
    }
}

struct HaoziMarketWidget: Widget {
    let kind: String = "HaoziMarketWidget"
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: HaoziMarketProvider()) { entry in
            HaoziMarketWidgetView(entry: entry)
        }
        .configurationDisplayName("浩子搞钱助手 · 实时盯盘与大盘")
        .description("锁屏与主屏独立联网刷新，实时掌握核心标的现价、止损安全垫与大盘温度。")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryInline, .accessoryRectangular])
        .contentMarginsDisabled()
    }
}

// MARK: - Flagship Dynamic Island & Lock Screen Live Activity

#if canImport(ActivityKit)
@available(iOS 16.1, *)
struct HaoziHoldingLiveActivity: Widget {
    private let obsidianTint = HaoziTerminalPalette.obsidianTop.opacity(0.95)

    private func resolvedIntlColorMode(_ state: HaoziHoldingActivityAttributes.ContentState) -> Bool {
        if state.isIntlColorMode {
            return true
        }
        return HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isIntlColorMode() : false
    }

    private func resolvedPrivacyMasked(_ state: HaoziHoldingActivityAttributes.ContentState) -> Bool {
        if state.isPrivacyMasked {
            return true
        }
        return HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isPrivacyMaskEnabled() : false
    }

    private func stockDeepLinkURL(_ secid: String, isPrivacyMasked: Bool) -> URL? {
        haoziStockDeepLinkURL(secid, isPrivacyMasked: isPrivacyMasked)
    }

    private func currencySpoken(_ secid: String) -> String {
        switch haoziCurrencySymbol(for: secid) {
        case "HK$": return "港元"
        case "$": return "美元"
        default: return "元"
        }
    }

    private func priceColor(_ changePct: Double, isIntl: Bool) -> Color {
        HaoziTerminalPalette.priceColor(changePct, isIntl: isIntl)
    }

    private func riskAccentColor(_ item: HaoziIslandStockItem) -> Color {
        HaoziTerminalPalette.riskAccentColor(item)
    }

    private func resolvedTimeText(_ state: HaoziHoldingActivityAttributes.ContentState) -> String {
        let preferred = shortHHMM(state.updatedAtText)
        if !preferred.isEmpty { return preferred }
        return shortHHMM(state.updatedAt)
    }

    private func isItemMarketClosed(_ item: HaoziIslandStockItem?, state: HaoziHoldingActivityAttributes.ContentState) -> Bool {
        guard let secid = item?.secid.trimmingCharacters(in: .whitespacesAndNewlines), !secid.isEmpty else {
            return state.isMarketClosed
        }
        let mkt = HaoziMarket.detect(from: secid)
        if mkt == .crypto { return false }
        return !mkt.isOpen(at: Date())
    }

    @ViewBuilder
    private func riskCapsuleBadge(_ item: HaoziIslandStockItem) -> some View {
        let style = HaoziTerminalPalette.signalBadgeColors(item)
        HStack(spacing: 3) {
            Image(systemName: style.icon)
                .font(.system(size: 8.5, weight: .bold))
            Text(item.resolvedSignalBadge)
                .font(.system(size: 9.5, weight: .heavy))
                .lineLimit(1)
        }
        .foregroundColor(style.fg)
        .padding(.horizontal, 6.5)
        .padding(.vertical, 2)
        .background(style.bg, in: Capsule())
        .fixedSize(horizontal: true, vertical: false)
    }

    @ViewBuilder
    private func compactBufferTag(_ item: HaoziIslandStockItem) -> some View {
        let style = HaoziTerminalPalette.signalBadgeColors(item)
        Text(item.resolvedSignalBadge)
            .font(.system(size: 8.5, weight: .semibold))
            .foregroundColor(style.fg)
            .padding(.horizontal, 4.5)
            .padding(.vertical, 1)
            .background(style.bg, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
    }

    // Precision 22x22pt Frosted Titanium Glass Icon Buttons for Lock Screen Top Bar
    @ViewBuilder
    private func topBarRefreshIconButton() -> some View {
        let iconView = Image(systemName: "arrow.clockwise")
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundColor(HaoziTerminalPalette.platinum)
            .frame(width: 22, height: 22)
            .background(Color.white.opacity(0.075), in: Circle())
            .overlay(
                Circle()
                    .strokeBorder(Color.white.opacity(0.14), lineWidth: 0.5)
            )

        if #available(iOS 17.0, *) {
            #if canImport(AppIntents)
            Button(intent: HaoziRefreshIslandIntent()) {
                iconView
            }
            .buttonStyle(.plain)
            .accessibilityLabel("立即刷新实时行情")
            #else
            if let refreshURL = URL(string: "haozi://island-refresh") {
                Link(destination: refreshURL) {
                    iconView
                }
                .accessibilityLabel("立即刷新实时行情")
            }
            #endif
        } else if let refreshURL = URL(string: "haozi://island-refresh") {
            Link(destination: refreshURL) {
                iconView
            }
            .accessibilityLabel("立即刷新实时行情")
        }
    }

    @ViewBuilder
    private func topBarNextIconButton() -> some View {
        let iconView = Image(systemName: "arrow.2.squarepath")
            .font(.system(size: 9.5, weight: .semibold))
            .foregroundColor(HaoziTerminalPalette.champagneGold)
            .frame(width: 22, height: 22)
            .background(HaoziTerminalPalette.champagneGold.opacity(0.10), in: Circle())
            .overlay(
                Circle()
                    .strokeBorder(HaoziTerminalPalette.champagneGold.opacity(0.24), lineWidth: 0.5)
            )

        if #available(iOS 17.0, *) {
            #if canImport(AppIntents)
            Button(intent: HaoziNextIslandStockIntent()) {
                iconView
            }
            .buttonStyle(.plain)
            .accessibilityLabel("切换下一只盯盘标的")
            #else
            if let nextURL = URL(string: "haozi://island-next") {
                Link(destination: nextURL) {
                    iconView
                }
                .accessibilityLabel("切换下一只盯盘标的")
            }
            #endif
        } else if let nextURL = URL(string: "haozi://island-next") {
            Link(destination: nextURL) {
                iconView
            }
            .accessibilityLabel("切换下一只盯盘标的")
        }
    }

    @ViewBuilder
    private func topBarLockedIconBadge() -> some View {
        Image(systemName: "lock.fill")
            .font(.system(size: 9, weight: .bold))
            .foregroundColor(HaoziTerminalPalette.coral)
            .frame(width: 22, height: 22)
            .background(HaoziTerminalPalette.coral.opacity(0.16), in: Circle())
            .overlay(
                Circle()
                    .strokeBorder(HaoziTerminalPalette.coral.opacity(0.32), lineWidth: 0.5)
            )
            .accessibilityLabel("高危锁定，当前固定显示破止损标的")
    }

    @ViewBuilder
    private func multiStockRow(
        _ item: HaoziIslandStockItem,
        compact: Bool,
        isFocused: Bool,
        isIntl: Bool,
        isPrivacyMasked: Bool
    ) -> some View {
        let pColor = priceColor(item.changePct, isIntl: isIntl)
        let focusIndicatorColor: Color = item.riskPriority >= 2
            ? HaoziTerminalPalette.coral
            : HaoziTerminalPalette.champagneGold

        Link(destination: stockDeepLinkURL(item.secid, isPrivacyMasked: isPrivacyMasked) ?? URL(fileURLWithPath: "/")) {
            HStack(spacing: 6) {
                ZStack {
                    if isFocused {
                        RoundedRectangle(cornerRadius: 1, style: .continuous)
                            .fill(focusIndicatorColor)
                            .frame(width: 2, height: 11)
                    } else {
                        Circle()
                            .fill(item.riskPriority >= 2 ? HaoziTerminalPalette.coral.opacity(0.78) : Color.white.opacity(0.24))
                            .frame(width: 3.5, height: 3.5)
                    }
                }
                .frame(width: 4)

                Text(item.name)
                    .font(.system(size: compact ? 11 : 11.5, weight: isFocused ? .semibold : .medium))
                    .foregroundColor(isFocused ? .white : Color.white.opacity(0.76))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .allowsTightening(true)
                    .layoutPriority(1)

                compactBufferTag(item)

                Spacer(minLength: 4)

                Text(formatStockPrice(item.price, secid: item.secid))
                    .font(.system(size: compact ? 11 : 11.5, weight: isFocused ? .semibold : .medium, design: .rounded))
                    .monospacedDigit()
                    .foregroundColor(isFocused ? .white : Color.white.opacity(0.86))
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)

                Text(formatArrowPct(item.changePct))
                    .font(.system(size: compact ? 9 : 9.5, weight: .semibold, design: .rounded))
                    .monospacedDigit()
                    .foregroundColor(pColor)
                    .frame(minWidth: compact ? 52 : 56, alignment: .trailing)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(pColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .strokeBorder(pColor.opacity(0.24), lineWidth: 0.5)
                    )
                    .lineLimit(1)
                    .minimumScaleFactor(0.72)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, compact ? 2.0 : 2.5)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isFocused ? Color.white.opacity(0.065) : Color.clear)
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(
                                isFocused
                                ? (item.riskPriority >= 2 ? HaoziTerminalPalette.coral.opacity(0.28) : Color.white.opacity(0.07))
                                : Color.clear,
                                lineWidth: 0.5
                            )
                    )
            )
            .contentShape(Rectangle())
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(item.name)，现价 \(formatStockPrice(item.price, secid: item.secid))，涨跌幅 \(formatSignedPct(item.changePct))")
    }

    private func liveAccessibilityLabel(items: [HaoziIslandStockItem], isMarketClosed: Bool, timeText: String) -> String {
        let prefix = isMarketClosed ? "休市，" : ""
        let timeDesc = timeText.isEmpty ? "" : "，更新时间 \(timeText)"
        if items.count == 1, let item = items.first {
            let unit = currencySpoken(item.secid)
            if item.stopPrice <= 0 {
                return String(
                    format: "%@%@，现价 %@ %@，涨跌幅 %@，状态：未设止损%@",
                    prefix, item.name, haoziFormatPrice(item.price, secid: item.secid, includeSymbol: false), unit, formatSignedPct(item.changePct), timeDesc
                )
            }
            let statusText = item.riskPriority >= 2 ? "已跌破止损线" : (item.riskPriority == 1 ? "接近止损警戒" : "持仓安全")
            let safeBuf = abs(item.bufferPct) < 0.05 ? 0.0 : item.bufferPct
            return String(
                format: "%@%@，现价 %@ %@，涨跌幅 %@，防守止损 %@ %@，距止损 %.1f%%，状态：%@%@",
                prefix, item.name, haoziFormatPrice(item.price, secid: item.secid, includeSymbol: false), unit, formatSignedPct(item.changePct), haoziFormatPrice(item.stopPrice, secid: item.secid, includeSymbol: false), unit, safeBuf, statusText, timeDesc
            )
        }
        let joined = items.map { item in
            let status = item.riskPriority >= 2 ? "破止损" : (item.riskPriority == 1 ? "警戒" : "正常")
            return "\(item.name) \(formatStockPrice(item.price, secid: item.secid)) \(formatSignedPct(item.changePct)) \(status)"
        }.joined(separator: "；")
        return "浩子多票盯盘，共 \(items.count) 只，\(prefix)\(joined)\(timeDesc)"
    }

    private func quietFreshnessText(_ state: HaoziHoldingActivityAttributes.ContentState, activeItem: HaoziIslandStockItem? = nil) -> String {
        let t = resolvedTimeText(state)
        if isItemMarketClosed(activeItem, state: state) {
            return t.isEmpty ? "休市" : "休市 \(t)"
        }
        return t.isEmpty ? "实时" : t
    }

    @ViewBuilder
    private func lockScreenBanner(
        attributes: HaoziHoldingActivityAttributes,
        state: HaoziHoldingActivityAttributes.ContentState
    ) -> some View {
        let resolved = state.resolvedItems(fallbackSecid: attributes.secid, fallbackName: attributes.name)
        let displayed = state.displayedItem(fallbackSecid: attributes.secid, fallbackName: attributes.name)
        let shown = displayed.item
        let isMulti = resolved.count >= 2
        let hasDanger = resolved.contains { $0.riskPriority >= 2 }
        let hasWarn = resolved.contains { $0.riskPriority == 1 }
        let timeText = resolvedTimeText(state)
        let privacyOn = resolvedPrivacyMasked(state)
        let intlOn = resolvedIntlColorMode(state)
        let bannerBackdrop = ZStack {
            HaoziTerminalPalette.obsidianGradient
            RadialGradient(
                colors: [
                    (hasDanger ? HaoziTerminalPalette.coral : HaoziTerminalPalette.champagneGold).opacity(hasDanger ? 0.09 : 0.055),
                    Color.clear
                ],
                center: .topTrailing,
                startRadius: 4,
                endRadius: 170
            )
        }

        Group {
            if privacyOn {
                HStack(spacing: 10) {
                    let shieldColor = hasDanger ? HaoziTerminalPalette.coral : (hasWarn ? HaoziTerminalPalette.amber : HaoziTerminalPalette.champagneGold)
                    ZStack {
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(shieldColor.opacity(0.14))
                            .frame(width: 32, height: 32)
                            .overlay(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .strokeBorder(shieldColor.opacity(0.24), lineWidth: 0.5)
                            )
                        Image(systemName: hasDanger ? "exclamationmark.shield.fill" : "lock.shield.fill")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundColor(shieldColor)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(hasDanger ? "高危风控提醒 · 请解锁查看" : (hasWarn ? "止损警戒 · 建议核查" : "浩子隐私盯盘中"))
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundColor(.white)
                            .lineLimit(1)
                        Text("标的与价格已脱敏保护 · \(quietFreshnessText(state, activeItem: shown))")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundColor(Color.white.opacity(0.50))
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    topBarRefreshIconButton()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 13)
                .background(bannerBackdrop)
                .widgetURL(URL(string: "haozi://autopilot"))
                .accessibilityElement(children: .combine)
                .accessibilityLabel(hasDanger ? "高危风控提醒，隐私遮罩已开启，请打开 App 查看" : "浩子隐私盯盘中，标的与价格已隐藏")
            } else {
                VStack(alignment: .leading, spacing: isMulti ? 3.5 : 8) {
                    // 1. Top Bar (~22pt): 5pt Status Dot + Name + Code + Champagne Dots | Quiet Time + 22x22 Glass Icon Buttons
                    HStack(spacing: 6) {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(riskAccentColor(shown))
                                .frame(width: 5, height: 5)
                            Text(shown.name)
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundColor(.white)
                                .lineLimit(1)
                                .minimumScaleFactor(0.76)
                                .allowsTightening(true)
                                .layoutPriority(1)
                            Text(cleanStockCode(shown.secid))
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundColor(Color.white.opacity(0.45))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }

                        if isMulti {
                            RotationDotsIndicator(
                                total: displayed.total,
                                activeIndex: displayed.index,
                                isUrgentLocked: displayed.isUrgentLocked
                            )
                        } else {
                            riskCapsuleBadge(shown)
                        }

                        Spacer(minLength: 4)

                        HStack(spacing: 5) {
                            Text(quietFreshnessText(state, activeItem: shown))
                                .font(.system(size: 10, weight: .medium, design: .rounded))
                                .monospacedDigit()
                                .foregroundColor(Color.white.opacity(0.46))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)

                            topBarRefreshIconButton()

                            if isMulti {
                                if displayed.isUrgentLocked {
                                    topBarLockedIconBadge()
                                } else {
                                    topBarNextIconButton()
                                }
                            }
                        }
                    }

                    // 2. Unified Price & Stop-Loss Buffer Gauge Row (~26pt): Single-line Dual-Column Precision Layout
                    HStack(alignment: .center, spacing: 8) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(formatStockPrice(shown.price, secid: shown.secid))
                                .font(.system(size: isMulti ? 22 : 24, weight: .bold, design: .rounded))
                                .monospacedDigit()
                                .foregroundColor(.white)
                                .lineLimit(1)
                                .minimumScaleFactor(0.70)

                            let pColor = priceColor(shown.changePct, isIntl: intlOn)
                            Text(formatArrowPct(shown.changePct))
                                .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                                .monospacedDigit()
                                .foregroundColor(pColor)
                                .padding(.horizontal, 6.5)
                                .padding(.vertical, 2)
                                .background(pColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(pColor.opacity(0.24), lineWidth: 0.5)
                                )
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }

                        Spacer(minLength: 4)

                        if shown.stopPrice > 0 {
                            VStack(alignment: .trailing, spacing: 4) {
                                HStack(spacing: 4) {
                                    Text("止损 \(formatStockPrice(shown.stopPrice, secid: shown.secid))")
                                        .font(.system(size: 9.5, weight: .medium, design: .rounded))
                                        .monospacedDigit()
                                        .foregroundColor(Color.white.opacity(0.54))
                                    Text(shown.bufferPct <= 0
                                         ? "破位 \(formatBufferSigned(shown.bufferPct))"
                                         : "安全垫 \(formatBufferSigned(shown.bufferPct))")
                                        .font(.system(size: 9.5, weight: .semibold, design: .rounded))
                                        .monospacedDigit()
                                        .foregroundColor(HaoziTerminalPalette.bufferColor(shown.bufferPct))
                                }
                                .lineLimit(1)
                                .minimumScaleFactor(0.76)

                                StopBufferProgressBar(bufferPct: shown.bufferPct, hasStopLine: true, height: 3.0)
                                    .frame(width: 98)
                            }
                        } else {
                            Text("未设止损线")
                                .font(.system(size: 10, weight: .medium))
                                .foregroundColor(Color.white.opacity(0.42))
                                .lineLimit(1)
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(liveAccessibilityLabel(items: [shown], isMarketClosed: isItemMarketClosed(shown, state: state), timeText: timeText))

                    // 3. 0.5pt Hairline Divider + Compact Precision 2-3 Stock Watchlist (~65pt)
                    if isMulti {
                        Rectangle()
                            .fill(HaoziTerminalPalette.dividerHairline)
                            .frame(height: 0.5)

                        VStack(spacing: 1) {
                            ForEach(Array(resolved.enumerated()), id: \.element.id) { idx, item in
                                multiStockRow(item, compact: false, isFocused: idx == displayed.index, isIntl: intlOn, isPrivacyMasked: privacyOn)
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, isMulti ? 10 : 13)
                .background(bannerBackdrop)
                .widgetURL(stockDeepLinkURL(shown.secid, isPrivacyMasked: privacyOn))
            }
        }
        // Outer Group preserves VoiceOver focus for interactive buttons & row links
        .accessibilityElement(children: .contain)
        .activityBackgroundTint(obsidianTint)
        .activitySystemActionForegroundColor(.white)
    }

    var body: some WidgetConfiguration {
        ActivityConfiguration(for: HaoziHoldingActivityAttributes.self) { context in
            lockScreenBanner(attributes: context.attributes, state: context.state)
        } dynamicIsland: { context in
            let resolved = context.state.resolvedItems(fallbackSecid: context.attributes.secid, fallbackName: context.attributes.name)
            let displayed = context.state.displayedItem(fallbackSecid: context.attributes.secid, fallbackName: context.attributes.name)
            let shown = displayed.item
            let isMulti = resolved.count >= 2
            let timeText = resolvedTimeText(context.state)
            let privacyOn = resolvedPrivacyMasked(context.state)
            let intlOn = resolvedIntlColorMode(context.state)
            let hasDanger = resolved.contains { $0.riskPriority >= 2 }
            let hasWarn = resolved.contains { $0.riskPriority == 1 }

            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading, priority: 1) {
                    if privacyOn {
                        HStack(spacing: 5) {
                            Image(systemName: "lock.shield.fill")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundColor(hasDanger ? HaoziTerminalPalette.coral : HaoziTerminalPalette.iceCyan)
                            Text("隐私盯盘")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundColor(.white)
                                .lineLimit(1)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("浩子隐私盯盘已开启")
                    } else {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(riskAccentColor(shown))
                            .frame(width: 5.5, height: 5.5)
                        VStack(alignment: .leading, spacing: 1.5) {
                            Text(shown.name)
                                .font(.system(size: 13.5, weight: .bold))
                                .foregroundColor(.white)
                                .lineLimit(1)
                                .minimumScaleFactor(0.70)
                                .allowsTightening(true)
                                .layoutPriority(1)
                            HStack(spacing: 4) {
                                Text(cleanStockCode(shown.secid))
                                    .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                                    .foregroundColor(Color.white.opacity(0.46))
                                    .lineLimit(1)
                                if isMulti {
                                    RotationDotsIndicator(
                                        total: displayed.total,
                                        activeIndex: displayed.index,
                                        isUrgentLocked: displayed.isUrgentLocked
                                    )
                                }
                            }
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(shown.name)，代码 \(cleanStockCode(shown.secid))")
                    }
                }

                DynamicIslandExpandedRegion(.trailing) {
                    VStack(alignment: .trailing, spacing: 2.5) {
                        Text(quietFreshnessText(context.state, activeItem: shown))
                            .font(.system(size: 9.5, weight: .medium, design: .rounded))
                            .monospacedDigit()
                            .foregroundColor(Color.white.opacity(0.48))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                        if privacyOn {
                            Text(hasDanger ? "高危预警" : (hasWarn ? "风控警戒" : "持仓安全"))
                                .font(.system(size: 9.5, weight: .bold))
                                .foregroundColor(hasDanger ? .white : (hasWarn ? HaoziTerminalPalette.amber : HaoziTerminalPalette.iceCyan))
                                .padding(.horizontal, 6.5)
                                .padding(.vertical, 2)
                                .background(hasDanger ? HaoziTerminalPalette.coral : (hasWarn ? HaoziTerminalPalette.amber.opacity(0.20) : HaoziTerminalPalette.iceCyan.opacity(0.18)), in: Capsule())
                        } else {
                            HStack(spacing: 5) {
                                if !isMulti {
                                    riskCapsuleBadge(shown)
                                }
                                topBarRefreshIconButton()
                                if isMulti {
                                    if displayed.isUrgentLocked {
                                        topBarLockedIconBadge()
                                    } else {
                                        topBarNextIconButton()
                                    }
                                }
                            }
                        }
                    }
                }

                DynamicIslandExpandedRegion(.bottom) {
                    if privacyOn {
                        HStack(spacing: 8) {
                            Text(hasDanger ? "检测到破位止损信号，请打开 App 核查" : "标的与价格已脱敏保护，点击卡片进入 App")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundColor(Color.white.opacity(0.78))
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            topBarRefreshIconButton()
                        }
                        .padding(.top, 4)
                    } else {
                    VStack(alignment: .leading, spacing: isMulti ? 3.5 : 6) {
                        // Unified Single-Line Dual-Column Telemetry (matches lockScreenBanner)
                        HStack(alignment: .center, spacing: 8) {
                            HStack(alignment: .firstTextBaseline, spacing: 5.5) {
                                Text(formatStockPrice(shown.price, secid: shown.secid))
                                    .font(.system(size: isMulti ? 20 : 22, weight: .bold, design: .rounded))
                                    .monospacedDigit()
                                    .foregroundColor(.white)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.68)

                                let pColor = priceColor(shown.changePct, isIntl: intlOn)
                                Text(formatArrowPct(shown.changePct))
                                    .font(.system(size: 10, weight: .semibold, design: .rounded))
                                    .monospacedDigit()
                                    .foregroundColor(pColor)
                                    .padding(.horizontal, 5.5)
                                    .padding(.vertical, 2)
                                    .background(pColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 5.5, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                                            .strokeBorder(pColor.opacity(0.24), lineWidth: 0.5)
                                    )
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }

                            Spacer(minLength: 4)

                            if shown.stopPrice > 0 {
                                VStack(alignment: .trailing, spacing: 3.5) {
                                    HStack(spacing: 4) {
                                        Text("止损 \(formatStockPrice(shown.stopPrice, secid: shown.secid))")
                                            .font(.system(size: 9.5, weight: .medium, design: .rounded))
                                            .monospacedDigit()
                                            .foregroundColor(Color.white.opacity(0.54))
                                        Text(shown.bufferPct <= 0
                                             ? "破位 \(formatBufferSigned(shown.bufferPct))"
                                             : "安全垫 \(formatBufferSigned(shown.bufferPct))")
                                            .font(.system(size: 9.5, weight: .semibold, design: .rounded))
                                            .monospacedDigit()
                                            .foregroundColor(HaoziTerminalPalette.bufferColor(shown.bufferPct))
                                    }
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.76)

                                    StopBufferProgressBar(bufferPct: shown.bufferPct, hasStopLine: true, height: 3.0)
                                        .frame(width: 96)
                                }
                            } else {
                                Text("未设止损线")
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundColor(Color.white.opacity(0.42))
                                    .lineLimit(1)
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(liveAccessibilityLabel(items: [shown], isMarketClosed: isItemMarketClosed(shown, state: context.state), timeText: timeText))

                        // 0.5pt Hairline Divider + Multi-Stock Interactive Switch List (2-3 stocks)
                        if isMulti {
                            Rectangle()
                                .fill(HaoziTerminalPalette.dividerHairline)
                                .frame(height: 0.5)

                            VStack(spacing: 1) {
                                ForEach(Array(resolved.enumerated()), id: \.element.id) { idx, item in
                                    multiStockRow(item, compact: true, isFocused: idx == displayed.index, isIntl: intlOn, isPrivacyMasked: privacyOn)
                                }
                            }
                        }
                    }
                    .padding(.top, 2)
                    .accessibilityElement(children: .contain)
                    }
                }
            } compactLeading: {
                if privacyOn {
                    HStack(spacing: 3) {
                        Image(systemName: "lock.shield.fill")
                            .font(.system(size: 9.5, weight: .bold))
                            .foregroundColor(hasDanger ? HaoziTerminalPalette.coral : HaoziTerminalPalette.iceCyan)
                        Text("隐私")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundColor(.white)
                    }
                    .accessibilityLabel("浩子隐私盯盘")
                } else {
                let dotColor = riskAccentColor(shown)

                HStack(spacing: 3.5) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 5, height: 5)
                    Text(shown.name)
                        .font(.system(size: isMulti ? 10 : 10.5, weight: .semibold))
                        .foregroundColor(shown.riskPriority >= 2 ? HaoziTerminalPalette.coral : .white)
                        .lineLimit(1)
                        .minimumScaleFactor(0.62)
                        .allowsTightening(true)
                        .layoutPriority(1)
                }
                .accessibilityElement(children: .combine)
                .accessibilityLabel(isMulti ? "\(shown.name)，第 \(displayed.index + 1) 只，共 \(displayed.total) 只" : shown.name)
                }
            } compactTrailing: {
                if privacyOn {
                    Text(hasDanger ? "预警" : (hasWarn ? "警戒" : "安全"))
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(hasDanger ? HaoziTerminalPalette.coral : (hasWarn ? HaoziTerminalPalette.amber : HaoziTerminalPalette.iceCyan))
                        .accessibilityLabel(hasDanger ? "高危预警" : (hasWarn ? "止损警戒" : "持仓安全"))
                } else {
                let sig = shown.resolvedSignalAction
                if sig == "SELL" {
                    HStack(spacing: 2) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 8, weight: .bold))
                        Text(shown.resolvedSignalBadge)
                            .font(.system(size: 10, weight: .heavy))
                            .lineLimit(1)
                            .minimumScaleFactor(0.72)
                    }
                    .foregroundColor(.white)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(HaoziTerminalPalette.coral, in: Capsule())
                    .accessibilityLabel("卖出信号 \(shown.resolvedSignalBadge)")
                } else if sig == "BUY" {
                    Text("买\(formatCompactIntPct(shown.changePct))")
                        .font(.system(size: 10, weight: .heavy, design: .rounded))
                        .monospacedDigit()
                        .foregroundColor(Color(red: 0.10, green: 0.06, blue: 0.01))
                        .padding(.horizontal, 4)
                        .padding(.vertical, 1.5)
                        .background(HaoziTerminalPalette.champagneGold, in: Capsule())
                        .lineLimit(1)
                        .minimumScaleFactor(0.72)
                        .accessibilityLabel("买入信号，涨跌幅 \(formatSignedPct(shown.changePct))")
                } else if sig == "WARN" {
                    HStack(spacing: 2) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .font(.system(size: 8.5, weight: .bold))
                        Text("警\(formatBufferSigned(shown.bufferPct))")
                            .font(.system(size: 10, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .lineLimit(1)
                            .minimumScaleFactor(0.72)
                    }
                    .foregroundColor(HaoziTerminalPalette.amber)
                    .accessibilityLabel("止损警戒，距止损 \(formatBufferSigned(shown.bufferPct))")
                } else {
                    Text(formatSignedPct(shown.changePct))
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.72)
                        .allowsTightening(true)
                        .foregroundColor(priceColor(shown.changePct, isIntl: intlOn))
                        .accessibilityLabel("涨跌幅 \(formatSignedPct(shown.changePct))")
                }
                }
            } minimal: {
                if privacyOn {
                    Image(systemName: hasDanger ? "exclamationmark.shield.fill" : "lock.shield.fill")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(hasDanger ? HaoziTerminalPalette.coral : HaoziTerminalPalette.iceCyan)
                        .accessibilityLabel(hasDanger ? "高危预警" : "隐私盯盘")
                } else {
                if shown.riskPriority >= 2 {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(HaoziTerminalPalette.coral)
                        .accessibilityLabel("高危破止损")
                } else if shown.riskPriority == 1 {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(HaoziTerminalPalette.amber)
                        .accessibilityLabel("止损警戒")
                } else if abs(shown.changePct) < 0.005 {
                    Image(systemName: "minus")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(.white)
                        .accessibilityLabel("平盘")
                } else {
                    Image(systemName: shown.changePct > 0 ? "arrowtriangle.up.fill" : "arrowtriangle.down.fill")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundColor(priceColor(shown.changePct, isIntl: intlOn))
                        .accessibilityLabel(shown.changePct > 0 ? "上涨" : "下跌")
                }
                }
            }
            .widgetURL(stockDeepLinkURL(shown.secid, isPrivacyMasked: privacyOn))
        }
    }
}
#endif

@main
struct HaoziWidgetBundle: WidgetBundle {
    var body: some Widget {
        HaoziMarketWidget()
        #if canImport(ActivityKit)
        if #available(iOS 16.1, *) {
            HaoziHoldingLiveActivity()
        }
        #endif
    }
}
