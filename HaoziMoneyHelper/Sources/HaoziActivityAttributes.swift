// =============================================================================
// @MODULE: HaoziActivityAttributes (跨 Target 共享模型：多市场交易日历、灵动岛属性与轻量行情引擎)
// @RESPONSIBILITY: 同时编译进主 App 与 HaoziWidgetExtension，提供 2025-2027 跨市场(A/港/美/加密 .crypto 24/7)节假日与半日市日历、App Group 共享偏好 (HaoziSharedPrefs)、股票 3 源降级 + 加密多源并发行情聚合 (HaoziSharedQuoteEngine) 及 ActivityKit 4KB 安全契约模型 (HaoziHoldingActivityAttributes)。
// @DO_NOT_DELETE: 严禁破坏 HaoziHoldingActivityAttributes.ContentState 的 Codable 字段名或超出 ActivityKit 4KB 载荷上限；严禁移除 sanitizedForActivity() 截断与 App Group ID (group.com.haozi.moneyhelper)。
// @TROUBLESHOOTING: 若灵动岛无法启动或更新静默失败，优先核查 ContentState 序列化体积是否超 4KB、items 是否截断至 3 只以内，以及主 App 与 WidgetExtension 的 App Group 配置是否一致。
// =============================================================================

import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif
#if canImport(ActivityKit)
import ActivityKit
#endif
#if canImport(AppIntents)
import AppIntents
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif

// MARK: - Shared Cross-Target Currency Helper (iOS 16.0+, Main App + HaoziWidgetExtension)

// MARK: - Shared Cross-Market Trading Calendar (CN / HK / US / Crypto, 2025–2027)

public enum HaoziMarket: String, Hashable, Sendable, CaseIterable {
    case cn
    case hk
    case us
    case crypto

    /// Official 2025–2027 A-share market holidays (yyyy-MM-dd, Beijing time).
    // [CONTRACT] 2025-2027 跨市场官方休市日历，驱动灵动岛与后台巡检的零网络休市短路逻辑
    public static let cnMarketHolidays: Set<String> = [
        // 2025: New Year, Spring Festival, Qingming, Labor Day, Dragon Boat, National Day & Mid-Autumn
        "2025-01-01",
        "2025-01-28", "2025-01-29", "2025-01-30", "2025-01-31", "2025-02-03", "2025-02-04",
        "2025-04-04",
        "2025-05-01", "2025-05-02", "2025-05-05",
        "2025-06-02",
        "2025-10-01", "2025-10-02", "2025-10-03", "2025-10-06", "2025-10-07", "2025-10-08",
        // 2026: New Year, Spring Festival, Qingming, Labor Day, Dragon Boat, Mid-Autumn, National Day
        "2026-01-01", "2026-01-02",
        "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-23",
        "2026-04-06",
        "2026-05-01", "2026-05-04", "2026-05-05",
        "2026-06-19",
        "2026-09-25",
        "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07",
        // 2027
        "2027-01-01",
        "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12",
        "2027-04-05",
        "2027-05-03", "2027-05-04", "2027-05-05",
        "2027-06-09",
        "2027-09-15",
        "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07"
    ]

    /// Official 2025–2027 HKEX market holidays (yyyy-MM-dd, Hong Kong time).
    public static let hkMarketHolidays: Set<String> = [
        // 2025
        "2025-01-01",
        "2025-01-29", "2025-01-30", "2025-01-31",
        "2025-04-04", "2025-04-18", "2025-04-21",
        "2025-05-01", "2025-05-05",
        "2025-07-01",
        "2025-10-01", "2025-10-07", "2025-10-29",
        "2025-12-25", "2025-12-26",
        // 2026
        "2026-01-01",
        "2026-02-17", "2026-02-18", "2026-02-19",
        "2026-04-03", "2026-04-06", "2026-04-07",
        "2026-05-01", "2026-05-25",
        "2026-06-19",
        "2026-07-01",
        "2026-10-01", "2026-10-19",
        "2026-12-25",
        // 2027
        "2027-01-01",
        "2027-02-08", "2027-02-09",
        "2027-03-26", "2027-03-29",
        "2027-04-05",
        "2027-05-13",
        "2027-06-09",
        "2027-07-01",
        "2027-09-16",
        "2027-10-01", "2027-10-08",
        "2027-12-27"
    ]

    /// Official 2025–2027 NYSE/NASDAQ market holidays (yyyy-MM-dd, US Eastern time).
    public static let usMarketHolidays: Set<String> = [
        // 2025
        "2025-01-01", "2025-01-09", "2025-01-20",
        "2025-02-17",
        "2025-04-18",
        "2025-05-26",
        "2025-06-19",
        "2025-07-04",
        "2025-09-01",
        "2025-11-27",
        "2025-12-25",
        // 2026
        "2026-01-01", "2026-01-19",
        "2026-02-16",
        "2026-04-03",
        "2026-05-25",
        "2026-06-19",
        "2026-07-03",
        "2026-09-07",
        "2026-11-26",
        "2026-12-25",
        // 2027
        "2027-01-01", "2027-01-18",
        "2027-02-15",
        "2027-03-26",
        "2027-05-31",
        "2027-06-18",
        "2027-07-05",
        "2027-09-06",
        "2027-11-25",
        "2027-12-24"
    ]

    /// Official 2025–2027 HKEX half-day trading sessions (morning 09:15–12:02 HKT only; no afternoon session).
    public static let hkHalfDays: Set<String> = [
        "2025-01-28", "2025-12-24", "2025-12-31",
        "2026-02-16", "2026-12-24", "2026-12-31",
        "2027-02-05", "2027-12-24", "2027-12-31"
    ]

    /// Official 2025–2027 NYSE/NASDAQ early-close half-day sessions (close 13:05 ET).
    public static let usHalfDays: Set<String> = [
        "2025-07-03", "2025-11-28", "2025-12-24",
        "2026-11-27", "2026-12-24",
        "2027-11-26"
    ]

    public var holidays: Set<String> {
        switch self {
        case .cn: return Self.cnMarketHolidays
        case .hk: return Self.hkMarketHolidays
        case .us: return Self.usMarketHolidays
        case .crypto: return []
        }
    }

    public var timeZone: TimeZone {
        switch self {
        case .cn:
            return TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        case .hk:
            return TimeZone(identifier: "Asia/Hong_Kong") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        case .us:
            return TimeZone(identifier: "America/New_York") ?? TimeZone(secondsFromGMT: -5 * 3600) ?? .gmt
        case .crypto:
            return .gmt
        }
    }

    public static func detect(from secid: String) -> HaoziMarket {
        let trimmed = secid.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower.hasPrefix("crypto.") {
            return .crypto
        }
        if lower.hasPrefix("116.") || lower.hasPrefix("124.") {
            return .hk
        }
        if lower.hasPrefix("hk") {
            let digits = lower.dropFirst(2)
            if !digits.isEmpty && digits.count <= 5 && digits.allSatisfy({ $0.isNumber }) {
                return .hk
            }
        }
        if lower.hasPrefix("105.") || lower.hasPrefix("106.") || lower.hasPrefix("107.") || lower.hasPrefix("us.") {
            return .us
        }
        if lower.hasPrefix("0.") || lower.hasPrefix("1.") {
            return .cn
        }
        if (lower.hasPrefix("sh") || lower.hasPrefix("sz") || lower.hasPrefix("bj")),
           lower.count == 8,
           lower.dropFirst(2).allSatisfy({ $0.isNumber }) {
            return .cn
        }
        if (lower.hasSuffix("usdt") && lower.count > 4)
            || (lower.hasSuffix("-usd") && lower.count > 4)
            || (lower.hasSuffix("/usd") && lower.count > 4) {
            return .crypto
        }
        if trimmed.count == 5, trimmed.allSatisfy({ $0.isNumber }) {
            return .hk
        }
        if trimmed.count == 6, trimmed.allSatisfy({ $0.isNumber }) {
            return .cn
        }
        if !trimmed.isEmpty, trimmed.contains(where: { $0.isLetter }) {
            return .us
        }
        return .cn
    }

    public func isOpen(at now: Date = Date()) -> Bool {
        if self == .crypto { return true }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let comps = cal.dateComponents([.year, .month, .day, .weekday, .hour, .minute], from: now)
        guard let year = comps.year, let month = comps.month, let day = comps.day,
              let weekday = comps.weekday, let hour = comps.hour, let minute = comps.minute else {
            return false
        }
        // Sunday = 1, Saturday = 7
        guard weekday >= 2 && weekday <= 6 else { return false }
        let dayKey = String(format: "%04d-%02d-%02d", year, month, day)
        if holidays.contains(dayKey) { return false }
        let mins = hour * 60 + minute
        switch self {
        case .cn:
            let inMorning = mins >= (9 * 60 + 15) && mins <= (11 * 60 + 32)
            let inAfternoon = mins >= (13 * 60) && mins <= (15 * 60 + 5)
            return inMorning || inAfternoon
        case .hk:
            let inMorning = mins >= (9 * 60 + 15) && mins <= (12 * 60 + 2)
            if Self.hkHalfDays.contains(dayKey) { return inMorning }
            let inAfternoon = mins >= (13 * 60) && mins <= (16 * 60 + 10)
            return inMorning || inAfternoon
        case .us:
            let closeMins = Self.usHalfDays.contains(dayKey) ? (13 * 60 + 5) : (16 * 60 + 5)
            return mins >= (9 * 60 + 25) && mins <= closeMins
        case .crypto:
            return true
        }
    }

    public func nextOpenDate(after now: Date = Date()) -> Date {
        if self == .crypto { return now }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let sessionStarts: [(hour: Int, minute: Int)]
        switch self {
        case .cn, .hk:
            sessionStarts = [(9, 15), (13, 0)]
        case .us:
            sessionStarts = [(9, 25)]
        case .crypto:
            return now
        }

        for dayOffset in 0..<15 {
            guard let targetDay = cal.date(byAdding: .day, value: dayOffset, to: now) else { continue }
            let dayComps = cal.dateComponents([.year, .month, .day, .weekday], from: targetDay)
            guard let year = dayComps.year, let month = dayComps.month, let day = dayComps.day,
                  let weekday = dayComps.weekday else { continue }
            guard weekday >= 2 && weekday <= 6 else { continue }
            let dayKey = String(format: "%04d-%02d-%02d", year, month, day)
            if holidays.contains(dayKey) { continue }
            let dayStarts = (self == .hk && Self.hkHalfDays.contains(dayKey)) ? [(9, 15)] : sessionStarts
            for start in dayStarts {
                var openComps = DateComponents()
                openComps.year = year
                openComps.month = month
                openComps.day = day
                openComps.hour = start.hour
                openComps.minute = start.minute
                openComps.second = 0
                if let candidate = cal.date(from: openComps), candidate > now {
                    return candidate
                }
            }
        }
        return now.addingTimeInterval(6 * 3600)
    }
}

public func haoziCurrencySymbol(for secid: String) -> String {
    switch HaoziMarket.detect(from: secid) {
    case .hk: return "HK$"
    case .us, .crypto: return "$"
    case .cn: return "¥"
    }
}

public func haoziFormatPrice(_ val: Double, secid: String, includeSymbol: Bool = true) -> String {
    guard val.isFinite, val > 0 else { return "--" }
    let prefix = includeSymbol ? haoziCurrencySymbol(for: secid) : ""
    if HaoziMarket.detect(from: secid) == .crypto {
        if val < 0.0001 { return String(format: "%@%.8f", prefix, val) }
        if val < 0.01 { return String(format: "%@%.6f", prefix, val) }
        if val < 1.0 { return String(format: "%@%.4f", prefix, val) }
        if val < 100.0 { return String(format: "%@%.3f", prefix, val) }
    } else {
        if val < 0.01 { return String(format: "%@%.4f", prefix, val) }
        if val < 1.0 { return String(format: "%@%.3f", prefix, val) }
    }
    return String(format: "%@%.2f", prefix, val)
}

// MARK: - Shared Live Activity Models (Main App + HaoziWidgetExtension)

public struct HaoziIslandStockItem: Codable, Hashable, Sendable, Identifiable {
    public var id: String { secid }
    public var secid: String
    public var name: String
    public var price: Double
    public var changePct: Double
    public var stopPrice: Double
    public var bufferPct: Double
    public var signalAction: String
    public var signalLabel: String
    public var targetPrice: Double

    private enum CodingKeys: String, CodingKey {
        case secid, name, price, changePct, stopPrice, bufferPct
        case signalAction, signalLabel, targetPrice
    }

    public init(
        secid: String,
        name: String,
        price: Double,
        changePct: Double,
        stopPrice: Double,
        bufferPct: Double,
        signalAction: String = "",
        signalLabel: String = "",
        targetPrice: Double = 0
    ) {
        self.secid = secid
        self.name = name
        self.price = price
        self.changePct = changePct
        self.stopPrice = stopPrice
        self.bufferPct = bufferPct
        self.signalAction = signalAction
        self.signalLabel = signalLabel
        self.targetPrice = targetPrice.isFinite && targetPrice > 0 ? targetPrice : 0
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.secid = (try c.decodeIfPresent(String.self, forKey: .secid)) ?? ""
        self.name = (try c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        let rawPrice = (try c.decodeIfPresent(Double.self, forKey: .price)) ?? 0
        self.price = rawPrice.isFinite ? rawPrice : 0
        let rawChange = (try c.decodeIfPresent(Double.self, forKey: .changePct)) ?? 0
        self.changePct = rawChange.isFinite ? rawChange : 0
        let rawStop = (try c.decodeIfPresent(Double.self, forKey: .stopPrice)) ?? 0
        self.stopPrice = rawStop.isFinite ? rawStop : 0
        // v31.3.0 #27: When bufferPct is absent in JSON, compute from price/stopPrice or default to safe sentinel (999) instead of 0
        if let rawBuf = try c.decodeIfPresent(Double.self, forKey: .bufferPct), rawBuf.isFinite {
            self.bufferPct = rawBuf
        } else if self.price > 0 && self.stopPrice > 0 {
            self.bufferPct = ((self.price - self.stopPrice) / self.price) * 100.0
        } else {
            self.bufferPct = 999.0
        }
        self.signalAction = (try c.decodeIfPresent(String.self, forKey: .signalAction)) ?? ""
        self.signalLabel = (try c.decodeIfPresent(String.self, forKey: .signalLabel)) ?? ""
        let rawTarget = (try c.decodeIfPresent(Double.self, forKey: .targetPrice)) ?? 0
        self.targetPrice = (rawTarget.isFinite && rawTarget > 0) ? rawTarget : 0
    }

    public var riskPriority: Int {
        guard stopPrice > 0 else { return 0 }
        if bufferPct <= 0 { return 2 }
        if bufferPct < 2.0 { return 1 }
        return 0
    }

    /// Canonical explicit trading action: SELL / BUY / WARN / HOLD / WAIT
    public var resolvedSignalAction: String {
        if stopPrice > 0 && bufferPct <= 0 { return "SELL" }
        let norm = signalAction.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if norm == "BUY" || norm == "ADD" { return "BUY" }
        if norm == "SELL" || norm == "EXIT" || norm == "STOP" || norm == "REDUCE" { return "SELL" }
        if stopPrice > 0 && bufferPct < 2.0 { return "WARN" }
        if norm == "HOLD" { return "HOLD" }
        if norm == "WAIT" { return "WAIT" }
        return stopPrice > 0 ? "HOLD" : "WAIT"
    }

    /// Concise 2-3 char Chinese action badge for Dynamic Island & Widgets
    public var resolvedSignalBadge: String {
        if stopPrice > 0 && bufferPct <= 0 { return "破位卖" }
        let trimmed = signalLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && trimmed.count <= 4 { return trimmed }
        switch resolvedSignalAction {
        case "BUY": return "买点"
        case "SELL": return "卖点"
        case "WARN": return "近止损"
        case "HOLD": return "持有"
        default: return "观望"
        }
    }

    /// Ultra-compact 1-char tag for Dynamic Island compact trailing / list row
    public var compactSignalChar: String {
        switch resolvedSignalAction {
        case "BUY": return "买"
        case "SELL": return "卖"
        case "WARN": return "警"
        case "HOLD": return "持"
        default: return "观"
        }
    }

    public static func truncate(_ raw: String, maxLength: Int) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard maxLength > 0, trimmed.count > maxLength else { return trimmed }
        return String(trimmed.prefix(maxLength))
    }

    /// Enforce strict ActivityKit payload bounds so ContentState stays well under the 4KB limit.
    // [DO_NOT_DELETE] 严格裁剪字符串长度与非有限浮点数，确保 ActivityKit ContentState 远低于 4KB 硬上限
    public func sanitizedForActivity() -> HaoziIslandStockItem {
        let safeSecid = Self.truncate(secid, maxLength: 32)
        let trimmedName = Self.truncate(name, maxLength: 32)
        let safeName = trimmedName.isEmpty ? safeSecid : trimmedName
        let safeAction = Self.truncate(signalAction, maxLength: 16)
        let safeLabel = Self.truncate(signalLabel, maxLength: 16)
        return HaoziIslandStockItem(
            secid: safeSecid,
            name: safeName,
            price: price.isFinite ? price : 0,
            changePct: changePct.isFinite ? changePct : 0,
            stopPrice: (stopPrice.isFinite && stopPrice > 0) ? stopPrice : 0,
            bufferPct: bufferPct.isFinite ? bufferPct : 0,
            signalAction: safeAction,
            signalLabel: safeLabel,
            targetPrice: (targetPrice.isFinite && targetPrice > 0) ? targetPrice : 0
        )
    }
}

// MARK: - Shared Cross-Target Preferences & App Group Persistence (v18.5.0)

public enum HaoziSharedPrefs: Sendable {
    // [CONTRACT] 主 App 与 HaoziWidgetExtension 共享的 App Group 标识：
    // 优先读取 P12 签名注入的 Info.plist `HaoziAppGroupIdentifier`，
    // 其次自动探测 `group.<主AppBundleID>` 与默认 `group.com.haozi.moneyhelper`，
    // 兼容任意 P12 证书（自带 App Group / 通配符无 App Group / 自定义包名）。
    public static let defaultAppGroupId = "group.com.haozi.moneyhelper"

    private static func resolveAppGroupId() -> String {
        var candidates: [String] = []
        if let plistGroup = Bundle.main.object(forInfoDictionaryKey: "HaoziAppGroupIdentifier") as? String {
            let trimmed = plistGroup.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                candidates.append(trimmed)
            }
        }
        if let bundleId = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
           !bundleId.isEmpty {
            let mainBundleId: String
            if Bundle.main.bundleURL.pathExtension.lowercased() == "appex",
               let dotRange = bundleId.range(of: ".", options: .backwards) {
                mainBundleId = String(bundleId[..<dotRange.lowerBound])
            } else {
                mainBundleId = bundleId
            }
            if !mainBundleId.isEmpty {
                let derived = "group.\(mainBundleId)"
                if !candidates.contains(derived) {
                    candidates.append(derived)
                }
            }
        }
        if !candidates.contains(defaultAppGroupId) {
            candidates.append(defaultAppGroupId)
        }
        for gid in candidates {
            if FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: gid) != nil {
                return gid
            }
        }
        return candidates.first ?? defaultAppGroupId
    }

    public static let appGroupId: String = resolveAppGroupId()
    public static let islandItemsKey = "haozi_v1760_island_watchlist"
    public static let widgetWatchlistKey = "haozi_v1840_widget_watchlist"
    public static let islandActiveIndexKey = "haozi_v1760_island_active_index"
    public static let widgetSnapshotKey = "haozi_v1000_widget_snapshot"
    public static let privacyMaskKey = "haozi_v1760_privacy_mask_enabled"
    public static let colorModeKey = "haozi_v1810_color_mode"
    public static let lastWidgetFetchTimestampKey = "haozi_v1841_last_widget_fetch_ts"

    private final class DefaultsBox: @unchecked Sendable {
        let isAppGroupAvailable: Bool
        let group: UserDefaults?
        let resolved: UserDefaults
        init(suiteName: String) {
            let containerAvailable = FileManager.default.containerURL(
                forSecurityApplicationGroupIdentifier: suiteName
            ) != nil
            self.isAppGroupAvailable = containerAvailable
            let g = containerAvailable ? UserDefaults(suiteName: suiteName) : nil
            self.group = g
            self.resolved = g ?? .standard
        }
    }

    private static let cachedDefaultsBox = DefaultsBox(suiteName: appGroupId)

    public static var isAppGroupAvailable: Bool {
        cachedDefaultsBox.isAppGroupAvailable
    }

    public static var groupDefaults: UserDefaults? {
        cachedDefaultsBox.group
    }

    public static func sharedDefaults() -> UserDefaults {
        cachedDefaultsBox.resolved
    }

    public static func isPrivacyMaskEnabled() -> Bool {
        sharedDefaults().bool(forKey: privacyMaskKey)
    }

    public static func isIntlColorMode() -> Bool {
        let raw = sharedDefaults().string(forKey: colorModeKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        return raw == "intl"
    }

    public static func loadPersistedIslandItems() -> [HaoziIslandStockItem] {
        let defaults = sharedDefaults()
        let decoder = JSONDecoder()
        if let data = defaults.data(forKey: islandItemsKey),
           let decoded = try? decoder.decode([HaoziIslandStockItem].self, from: data) {
            return decoded
        }
        if let jsonString = defaults.string(forKey: islandItemsKey),
           let data = jsonString.data(using: .utf8),
           let decoded = try? decoder.decode([HaoziIslandStockItem].self, from: data) {
            return decoded
        }
        return []
    }

    public static func savePersistedIslandItems(_ items: [HaoziIslandStockItem]) {
        guard let data = try? JSONEncoder().encode(items) else { return }
        sharedDefaults().set(data, forKey: islandItemsKey)
    }

    public static func loadWidgetWatchlistItems() -> [HaoziIslandStockItem] {
        let defaults = sharedDefaults()
        let decoder = JSONDecoder()
        if let data = defaults.data(forKey: widgetWatchlistKey),
           let decoded = try? decoder.decode([HaoziIslandStockItem].self, from: data) {
            return Array(decoded.prefix(6))
        }
        if let jsonString = defaults.string(forKey: widgetWatchlistKey),
           let data = jsonString.data(using: .utf8),
           let decoded = try? decoder.decode([HaoziIslandStockItem].self, from: data) {
            return Array(decoded.prefix(6))
        }
        return []
    }

    public static func saveWidgetWatchlistItems(_ items: [HaoziIslandStockItem]) {
        let trimmed = Array(items.prefix(6))
        guard let data = try? JSONEncoder().encode(trimmed) else { return }
        sharedDefaults().set(data, forKey: widgetWatchlistKey)
    }

    public static func loadPersistedActiveIndex() -> Int {
        max(0, sharedDefaults().integer(forKey: islandActiveIndexKey))
    }

    public static func savePersistedActiveIndex(_ idx: Int) {
        sharedDefaults().set(max(0, idx), forKey: islandActiveIndexKey)
    }

    public static let widgetRotationOffsetKey = "haozi_v1860_widget_rotation_offset"

    public static var widgetRotationOffset: Int {
        get { sharedDefaults().integer(forKey: widgetRotationOffsetKey) }
        set { sharedDefaults().set(max(0, newValue), forKey: widgetRotationOffsetKey) }
    }

    public static var lastWidgetFetchTimestamp: TimeInterval {
        get { sharedDefaults().double(forKey: lastWidgetFetchTimestampKey) }
        set { sharedDefaults().set(newValue, forKey: lastWidgetFetchTimestampKey) }
    }

    public static let islandAutoRenewKey = "haozi_v3110_island_auto_renew"
    public static let lastBgRefreshTimestampKey = "haozi_v3110_last_bg_refresh_ts"
    public static let lastWidgetTimelineTimestampKey = "haozi_v3110_last_widget_timeline_ts"
    public static let lastIslandUpdateTimestampKey = "haozi_v3110_last_island_update_ts"
    public static let lastPostCloseSettledDayKey = "haozi_v3110_last_post_close_day"
    public static let lanPcBaseUrlKey = "haozi_v3110_lan_pc_base_url"

    public static var islandAutoRenewEnabled: Bool {
        get { sharedDefaults().bool(forKey: islandAutoRenewKey) }
        set { sharedDefaults().set(newValue, forKey: islandAutoRenewKey) }
    }

    public static var lastBgRefreshTimestamp: TimeInterval {
        get { sharedDefaults().double(forKey: lastBgRefreshTimestampKey) }
        set { sharedDefaults().set(newValue, forKey: lastBgRefreshTimestampKey) }
    }

    public static var lastWidgetTimelineTimestamp: TimeInterval {
        get { sharedDefaults().double(forKey: lastWidgetTimelineTimestampKey) }
        set { sharedDefaults().set(newValue, forKey: lastWidgetTimelineTimestampKey) }
    }

    public static var lastIslandUpdateTimestamp: TimeInterval {
        get { sharedDefaults().double(forKey: lastIslandUpdateTimestampKey) }
        set { sharedDefaults().set(newValue, forKey: lastIslandUpdateTimestampKey) }
    }

    public static var lastPostCloseSettledDay: String {
        get { sharedDefaults().string(forKey: lastPostCloseSettledDayKey) ?? "" }
        set { sharedDefaults().set(newValue, forKey: lastPostCloseSettledDayKey) }
    }

    public static var lanPcBaseUrl: String {
        get { (sharedDefaults().string(forKey: lanPcBaseUrlKey) ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
        set { sharedDefaults().set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: lanPcBaseUrlKey) }
    }

    public static func beijingDayKey(for date: Date = Date()) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        let c = cal.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 2026, c.month ?? 1, c.day ?? 1)
    }

    public static func isAfterCnPostClose(for date: Date = Date()) -> Bool {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        let c = cal.dateComponents([.weekday, .hour, .minute], from: date)
        let wk = c.weekday ?? 2
        if wk == 1 || wk == 7 { return true }
        let mins = (c.hour ?? 0) * 60 + (c.minute ?? 0)
        return mins >= (15 * 60 + 5)
    }

    /// Market-aware post-close settlement token (supports CN / HK / US EST+EDT / half-days / mixed portfolios).
    /// Returns nil during trading hours, holidays, or pre-market windows so pre-market never poisons today's token.
    public static func postCloseSettlementToken(for secids: [String], at date: Date = Date()) -> String? {
        let detected = Set(secids.map { HaoziMarket.detect(from: $0) })
        let markets: Set<HaoziMarket> = detected.isEmpty ? [.cn] : detected
        if markets.contains(.crypto) { return nil }

        func dayComps(in tz: TimeZone) -> (dayKey: String, weekday: Int, mins: Int) {
            var cal = Calendar(identifier: .gregorian)
            cal.timeZone = tz
            let c = cal.dateComponents([.year, .month, .day, .weekday, .hour, .minute], from: date)
            let dk = String(format: "%04d-%02d-%02d", c.year ?? 2026, c.month ?? 1, c.day ?? 1)
            return (dk, c.weekday ?? 2, (c.hour ?? 0) * 60 + (c.minute ?? 0))
        }

        let usInfo = dayComps(in: HaoziMarket.us.timeZone)
        let usCloseMins = HaoziMarket.usHalfDays.contains(usInfo.dayKey) ? (13 * 60 + 5) : (16 * 60 + 5)
        let usIsWeekend = (usInfo.weekday == 1 || usInfo.weekday == 7)
        let usAfterClose = usIsWeekend || (!HaoziMarket.usMarketHolidays.contains(usInfo.dayKey) && usInfo.mins > usCloseMins)

        let cnInfo = dayComps(in: HaoziMarket.cn.timeZone)
        let cnIsWeekend = (cnInfo.weekday == 1 || cnInfo.weekday == 7)
        let cnAfterClose = cnIsWeekend || (!HaoziMarket.cnMarketHolidays.contains(cnInfo.dayKey) && cnInfo.mins > (15 * 60 + 5))

        let hkInfo = dayComps(in: HaoziMarket.hk.timeZone)
        let hkCloseMins = HaoziMarket.hkHalfDays.contains(hkInfo.dayKey) ? (12 * 60 + 2) : (16 * 60 + 10)
        let hkIsWeekend = (hkInfo.weekday == 1 || hkInfo.weekday == 7)
        let hkAfterClose = hkIsWeekend || (!HaoziMarket.hkMarketHolidays.contains(hkInfo.dayKey) && hkInfo.mins > hkCloseMins)

        if markets == [.us] {
            return usAfterClose ? "us:\(usInfo.dayKey)" : nil
        }
        if markets == [.hk] {
            return hkAfterClose ? "hk:\(hkInfo.dayKey)" : nil
        }
        if markets == [.cn] {
            return cnAfterClose ? "cn:\(cnInfo.dayKey)" : nil
        }

        if !markets.contains(.us) {
            if hkAfterClose { return "cnhk:\(hkInfo.dayKey)" }
            if cnAfterClose && !HaoziMarket.hk.isOpen(at: date) { return "cn:\(cnInfo.dayKey)" }
            return nil
        }

        let asiaHasHk = markets.contains(.hk)
        let asiaAfterClose = asiaHasHk ? hkAfterClose : cnAfterClose
        let asiaToken = asiaHasHk ? "cnhk:\(hkInfo.dayKey)" : "cn:\(cnInfo.dayKey)"
        let asiaOpen = (markets.contains(.cn) && HaoziMarket.cn.isOpen(at: date))
            || (markets.contains(.hk) && HaoziMarket.hk.isOpen(at: date))
        if usAfterClose && !asiaOpen && !asiaAfterClose {
            return "us:\(usInfo.dayKey)"
        }
        if asiaAfterClose && !HaoziMarket.us.isOpen(at: date) {
            return asiaToken
        }
        if usAfterClose && !asiaOpen {
            return "us:\(usInfo.dayKey)"
        }
        return nil
    }
}

// MARK: - Shared Lightweight Cross-Target Real-Time Quote Engine (v18.5.0)

public enum HaoziSharedQuoteEngine: Sendable {
    private struct QuoteSnapshot: Sendable {
        let price: Double
        let changePct: Double?
    }

    private actor QuoteFetchCoordinator {
        private struct CacheEntry: Sendable {
            let quotes: [String: QuoteSnapshot]
            let timestamp: Date
        }

        private struct InFlightEntry {
            let id: UUID
            let task: Task<[String: QuoteSnapshot], Never>
            var waiters: Set<UUID>
        }

        private let cacheTTL: TimeInterval = 2.5
        private var cache: [String: CacheEntry] = [:]
        private var inFlight: [String: InFlightEntry] = [:]

        private func removeWaiter(_ waiterID: UUID, forKey key: String, entryID: UUID) {
            guard var entry = inFlight[key], entry.id == entryID else { return }
            entry.waiters.remove(waiterID)
            if entry.waiters.isEmpty {
                inFlight.removeValue(forKey: key)
                entry.task.cancel()
            } else {
                inFlight[key] = entry
            }
        }

        private func completeFlight(
            forKey key: String,
            entryID: UUID,
            result: [String: QuoteSnapshot],
            expectedCount: Int
        ) {
            if inFlight[key]?.id == entryID {
                inFlight.removeValue(forKey: key)
            }
            if expectedCount > 0, result.count >= expectedCount {
                let finishedAt = Date()
                if cache.count >= 16 {
                    cache = cache.filter { finishedAt.timeIntervalSince($0.value.timestamp) < cacheTTL }
                }
                cache[key] = CacheEntry(quotes: result, timestamp: finishedAt)
            }
        }

        func fetch(
            secids: [String],
            fetcher: @escaping @Sendable ([String]) async -> [String: QuoteSnapshot]
        ) async -> [String: QuoteSnapshot] {
            guard !Task.isCancelled else { return [:] }
            let key = secids.sorted().joined(separator: ",")
            let now = Date()
            if let entry = cache[key],
               now.timeIntervalSince(entry.timestamp) < cacheTTL,
               !entry.quotes.isEmpty {
                return entry.quotes
            }

            let waiterID = UUID()
            let entryID: UUID
            let task: Task<[String: QuoteSnapshot], Never>
            if var existing = inFlight[key] {
                existing.waiters.insert(waiterID)
                inFlight[key] = existing
                entryID = existing.id
                task = existing.task
            } else {
                let newEntryID = UUID()
                let newTask = Task<[String: QuoteSnapshot], Never> {
                    await fetcher(secids)
                }
                inFlight[key] = InFlightEntry(id: newEntryID, task: newTask, waiters: [waiterID])
                entryID = newEntryID
                task = newTask
            }

            let result = await withTaskCancellationHandler {
                await task.value
            } onCancel: {
                Task {
                    await self.removeWaiter(waiterID, forKey: key, entryID: entryID)
                }
            }

            if Task.isCancelled {
                removeWaiter(waiterID, forKey: key, entryID: entryID)
                return [:]
            }

            completeFlight(
                forKey: key,
                entryID: entryID,
                result: result,
                expectedCount: Set(secids).count
            )
            return result
        }
    }

    private static let coordinator = QuoteFetchCoordinator()

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 4.0
        config.timeoutIntervalForResource = 7.0
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.waitsForConnectivity = false
        return URLSession(configuration: config)
    }()

    private static func fetchAllQuotes(for uniqueSecids: [String]) async -> [String: QuoteSnapshot] {
        guard !Task.isCancelled else { return [:] }
        let cryptoSecids = uniqueSecids.filter { HaoziMarket.detect(from: $0) == .crypto }
        let stockSecids = uniqueSecids.filter { HaoziMarket.detect(from: $0) != .crypto }
        async let cryptoTask: [String: QuoteSnapshot] = cryptoSecids.isEmpty
            ? [:]
            : fetchCryptoQuotes(for: cryptoSecids)
        async let tencentTask: [String: QuoteSnapshot] = stockSecids.isEmpty
            ? [:]
            : fetchTencentQuotes(for: stockSecids)
        let (cryptoQuotes, tencentQuotes) = await (cryptoTask, tencentTask)

        var quotes: [String: QuoteSnapshot] = [:]
        for (secid, snapshot) in cryptoQuotes where snapshot.price.isFinite && snapshot.price > 0 {
            quotes[secid] = snapshot
        }
        for (secid, snapshot) in tencentQuotes where snapshot.price.isFinite && snapshot.price > 0 {
            quotes[secid] = snapshot
        }
        let missingSecids = stockSecids.filter { secid in
            guard let quote = quotes[secid] else { return true }
            return !quote.price.isFinite || quote.price <= 0
        }
        guard !Task.isCancelled else { return quotes }
        if !missingSecids.isEmpty {
            let fallbackQuotes = await fetchEastmoneyQuotes(for: missingSecids)
            for (secid, snapshot) in fallbackQuotes where snapshot.price.isFinite && snapshot.price > 0 {
                let existingValid = quotes[secid].map { $0.price.isFinite && $0.price > 0 } ?? false
                if !existingValid {
                    quotes[secid] = snapshot
                }
            }
        }
        let stillMissing = stockSecids.filter { secid in
            guard let quote = quotes[secid] else { return true }
            return !quote.price.isFinite || quote.price <= 0
        }
        guard !Task.isCancelled else { return quotes }
        if !stillMissing.isEmpty {
            let sinaQuotes = await fetchSinaQuotes(for: stillMissing)
            for (secid, snapshot) in sinaQuotes where snapshot.price.isFinite && snapshot.price > 0 {
                let existingValid = quotes[secid].map { $0.price.isFinite && $0.price > 0 } ?? false
                if !existingValid {
                    quotes[secid] = snapshot
                }
            }
        }
        return quotes
    }

    public static func refreshItems(
        _ items: [HaoziIslandStockItem]
    ) async -> (items: [HaoziIslandStockItem], didFetch: Bool, updatedAt: String) {
        guard !items.isEmpty else {
            return (items: [], didFetch: false, updatedAt: formatHHMM())
        }

        var uniqueSecids: [String] = []
        var seenSecids = Set<String>()
        for item in items {
            let trimmed = item.secid.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if seenSecids.insert(trimmed).inserted {
                uniqueSecids.append(trimmed)
            }
        }

        guard !uniqueSecids.isEmpty else {
            return (items: items, didFetch: false, updatedAt: formatHHMM())
        }

        let quotes = await coordinator.fetch(secids: uniqueSecids) { secids in
            await fetchAllQuotes(for: secids)
        }

        var didFetch = false
        let updatedItems: [HaoziIslandStockItem] = items.map { item in
            let key = item.secid.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let quote = quotes[key], quote.price.isFinite, quote.price > 0 else {
                return item
            }
            didFetch = true
            let newPrice = quote.price
            let newChangePct: Double
            if let pct = quote.changePct, pct.isFinite {
                newChangePct = pct
            } else {
                newChangePct = item.changePct
            }
            let newBufferPct: Double
            if item.stopPrice > 0 {
                newBufferPct = ((newPrice - item.stopPrice) / newPrice) * 100.0
            } else {
                newBufferPct = item.bufferPct
            }
            return HaoziIslandStockItem(
                secid: item.secid,
                name: item.name,
                price: newPrice,
                changePct: newChangePct,
                stopPrice: item.stopPrice,
                bufferPct: newBufferPct,
                signalAction: item.signalAction,
                signalLabel: item.signalLabel,
                targetPrice: item.targetPrice
            )
        }

        return (items: updatedItems, didFetch: didFetch, updatedAt: formatHHMM())
    }

    private static func cryptoBaseSymbol(from secid: String) -> String {
        var upper = secid.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        if upper.hasPrefix("CRYPTO.") {
            upper = String(upper.dropFirst(7))
        }
        for suf in ["/USDT", "-USDT", "USDT", "/USD", "-USD"] {
            if upper.hasSuffix(suf) && upper.count > suf.count {
                upper = String(upper.dropLast(suf.count))
                break
            }
        }
        let clean = upper.filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        return clean
    }

    private static func fetchSingleBinanceCrypto(sym: String) async -> QuoteSnapshot? {
        var comps = URLComponents()
        comps.scheme = "https"
        comps.host = "data-api.binance.vision"
        comps.path = "/api/v3/ticker/24hr"
        comps.queryItems = [URLQueryItem(name: "symbol", value: "\(sym)USDT")]
        guard let url = comps.url else { return nil }
        var req = URLRequest(url: url)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, resp) = try? await session.data(for: req),
              let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let row = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let pxStr = row["lastPrice"] as? String, let px = Double(pxStr), px.isFinite, px > 0 else {
            return nil
        }
        let pct = (row["priceChangePercent"] as? String).flatMap { Double($0) }.flatMap { $0.isFinite ? $0 : nil }
        return QuoteSnapshot(price: px, changePct: pct)
    }

    private static func fetchSingleOkxCrypto(sym: String) async -> QuoteSnapshot? {
        var comps = URLComponents()
        comps.scheme = "https"
        comps.host = "www.okx.com"
        comps.path = "/api/v5/market/ticker"
        comps.queryItems = [URLQueryItem(name: "instId", value: "\(sym)-USDT")]
        guard let url = comps.url else { return nil }
        guard let (data, resp) = try? await session.data(from: url),
              let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rows = obj["data"] as? [[String: Any]],
              let row = rows.first,
              let pxStr = row["last"] as? String, let px = Double(pxStr), px.isFinite, px > 0 else {
            return nil
        }
        let open24 = (row["open24h"] as? String).flatMap { Double($0) }
        let pct: Double?
        if let o = open24, o.isFinite, o > 0 {
            pct = ((px - o) / o) * 100.0
        } else {
            pct = nil
        }
        return QuoteSnapshot(price: px, changePct: pct)
    }

    private static func fetchSingleGateCrypto(sym: String) async -> QuoteSnapshot? {
        var comps = URLComponents()
        comps.scheme = "https"
        comps.host = "api.gateio.ws"
        comps.path = "/api/v4/spot/tickers"
        comps.queryItems = [URLQueryItem(name: "currency_pair", value: "\(sym)_USDT")]
        guard let url = comps.url else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 3.5)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, resp) = try? await session.data(for: req),
              let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
              let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]],
              let it = arr.first,
              let px = Double("\(it["last"] ?? "")"), px.isFinite, px > 0 else { return nil }
        let pctRaw: Double?
        if let num = it["change_percentage"] as? Double {
            pctRaw = num
        } else if let str = it["change_percentage"] as? String {
            pctRaw = Double(str.trimmingCharacters(in: .whitespacesAndNewlines))
        } else {
            pctRaw = nil
        }
        let pct = pctRaw.flatMap { $0.isFinite ? $0 : nil }
        return QuoteSnapshot(price: px, changePct: pct)
    }

    private static func fetchCryptoQuotes(for secids: [String]) async -> [String: QuoteSnapshot] {
        guard !Task.isCancelled else { return [:] }
        var symToSecids: [String: [String]] = [:]
        var syms: [String] = []
        for s in secids {
            let sym = cryptoBaseSymbol(from: s)
            guard sym.count >= 2 && sym.count <= 12 else { continue }
            if symToSecids[sym] == nil { syms.append(sym) }
            symToSecids[sym, default: []].append(s)
        }
        guard !syms.isEmpty else { return [:] }
        var out: [String: QuoteSnapshot] = [:]

        // Source 0 (CN-friendly): Sina Finance domestic crypto direct feed (hq.sinajs.cn)
        let sinaCodes = syms.map { "btc_btc\($0.lowercased())usd" }.joined(separator: ",")
        if let sinaUrl = URL(string: "https://hq.sinajs.cn/list=\(sinaCodes)") {
            var sReq = URLRequest(url: sinaUrl, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 2.8)
            sReq.setValue("https://finance.sina.com.cn", forHTTPHeaderField: "Referer")
            if let (sData, sResp) = try? await session.data(for: sReq),
               let sHttp = sResp as? HTTPURLResponse, (200..<300).contains(sHttp.statusCode),
               let sTxt = decodeTencentPayload(sData), !sTxt.isEmpty {
                for line in sTxt.components(separatedBy: .newlines) {
                    guard let eqRange = line.range(of: "=\"") else { continue }
                    let head = String(line[..<eqRange.lowerBound])
                    let body = String(line[eqRange.upperBound...]).components(separatedBy: "\"").first ?? ""
                    let key = (head.components(separatedBy: "hq_str_").last ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    guard key.hasPrefix("btc_btc"), key.hasSuffix("usd") else { continue }
                    let sym = String(key.dropFirst(7).dropLast(3)).uppercased()
                    guard let targets = symToSecids[sym], !body.isEmpty else { continue }
                    let parts = body.components(separatedBy: ",")
                    guard parts.count >= 9 else { continue }
                    let px = Double(parts[8]).flatMap { ($0.isFinite && $0 > 0) ? $0 : nil } ?? Double(parts[1]).flatMap { ($0.isFinite && $0 > 0) ? $0 : nil }
                    guard let validPx = px else { continue }
                    let prev = Double(parts[3]).flatMap { ($0.isFinite && $0 > 0) ? $0 : nil } ?? Double(parts[5]).flatMap { ($0.isFinite && $0 > 0) ? $0 : nil } ?? validPx
                    guard abs((validPx - prev) / max(prev, 1e-9)) <= 0.95 else { continue }
                    let pct: Double? = (parts.count > 10 ? Double(parts[10]) : nil).flatMap { ($0.isFinite && abs($0) <= 500) ? $0 : nil } ?? (prev > 0 ? ((validPx - prev) / prev) * 100.0 : nil)
                    let snap = QuoteSnapshot(price: validPx, changePct: pct)
                    for sid in targets { out[sid] = snap }
                }
            }
        }
        if out.count >= secids.count { return out }

        // Source 0b (CN-friendly): HTX AWS Asia-Pacific ticker for missing symbols
        let missAfterSina = syms.filter { sym in (symToSecids[sym] ?? []).contains { out[$0] == nil } }
        for sym in missAfterSina.prefix(4) {
            if let hUrl = URL(string: "https://api-aws.huobi.pro/market/detail/merged?symbol=\(sym.lowercased())usdt") {
                var hReq = URLRequest(url: hUrl, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 2.8)
                hReq.setValue("application/json", forHTTPHeaderField: "Accept")
                if let (hData, hResp) = try? await session.data(for: hReq),
                   let hHttp = hResp as? HTTPURLResponse, (200..<300).contains(hHttp.statusCode),
                   let obj = try? JSONSerialization.jsonObject(with: hData) as? [String: Any],
                   let tick = obj["tick"] as? [String: Any],
                   let px = (tick["close"] as? Double) ?? Double("\(tick["close"] ?? "")"),
                   px.isFinite, px > 0 {
                    let op = (tick["open"] as? Double) ?? Double("\(tick["open"] ?? "")") ?? px
                    let pct = (op.isFinite && op > 0) ? ((px - op) / op) * 100.0 : nil
                    let snap = QuoteSnapshot(price: px, changePct: pct)
                    for sid in (symToSecids[sym] ?? []) { out[sid] = snap }
                }
            }
        }
        if out.count >= secids.count { return out }

        // Source 1: Binance Vision 24hr batch ticker (only for still-missing symbols)
        let missAfterHtx = syms.filter { sym in
            guard let targets = symToSecids[sym] else { return false }
            return targets.contains { out[$0] == nil }
        }
        if !missAfterHtx.isEmpty {
            let pairList = "[" + missAfterHtx.map { "\"\($0)USDT\"" }.joined(separator: ",") + "]"
            var comps = URLComponents()
            comps.scheme = "https"
            comps.host = "data-api.binance.vision"
            comps.path = "/api/v3/ticker/24hr"
            comps.queryItems = [URLQueryItem(name: "symbols", value: pairList)]
            var batchOk = false
            if let url = comps.url {
                var req = URLRequest(url: url)
                req.setValue("application/json", forHTTPHeaderField: "Accept")
                if let (data, resp) = try? await session.data(for: req),
                   let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                   let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
                    batchOk = true
                    for row in arr {
                        guard let pair = (row["symbol"] as? String)?.uppercased(), pair.hasSuffix("USDT") else { continue }
                        let sym = String(pair.dropLast(4))
                        guard let targets = symToSecids[sym] else { continue }
                        guard let pxStr = row["lastPrice"] as? String, let px = Double(pxStr), px.isFinite, px > 0 else { continue }
                        let pct = (row["priceChangePercent"] as? String).flatMap { Double($0) }.flatMap { $0.isFinite ? $0 : nil }
                        let snap = QuoteSnapshot(price: px, changePct: pct)
                        for sid in targets where out[sid] == nil { out[sid] = snap }
                    }
                }
            }

            guard !Task.isCancelled else { return out }
            // Source 1b: If batch returned non-2xx (e.g. one unlisted coin caused HTTP 400), fetch per-symbol concurrently (cap 6)
            if !batchOk {
                let capped = Array(missAfterHtx.prefix(6))
                await withTaskGroup(of: (String, QuoteSnapshot?).self) { group in
                    for sym in capped {
                        group.addTask { (sym, await fetchSingleBinanceCrypto(sym: sym)) }
                    }
                    for await (sym, snap) in group {
                        if let snap = snap, let targets = symToSecids[sym] {
                            for sid in targets where out[sid] == nil { out[sid] = snap }
                        }
                    }
                }
            }
        }

        guard !Task.isCancelled else { return out }
        // Source 2: OKX per-symbol single ticker fallback (lightweight <1KB per coin, safe for 30MB Widget extension)
        let missingSyms = syms.filter { sym in
            guard let targets = symToSecids[sym] else { return false }
            return targets.contains { out[$0] == nil }
        }
        if !missingSyms.isEmpty {
            let cappedMiss = Array(missingSyms.prefix(6))
            await withTaskGroup(of: (String, QuoteSnapshot?).self) { group in
                for sym in cappedMiss {
                    group.addTask { (sym, await fetchSingleOkxCrypto(sym: sym)) }
                }
                for await (sym, snap) in group {
                    if let snap = snap, let targets = symToSecids[sym] {
                        for sid in targets where out[sid] == nil { out[sid] = snap }
                    }
                }
            }
        }
        guard !Task.isCancelled else { return out }
        // Source 3: Gate.io per-symbol single ticker fallback (lightweight <1KB per coin, safe for 30MB Widget extension)
        let missingSyms2 = syms.filter { sym in
            guard let targets = symToSecids[sym] else { return false }
            return targets.contains { out[$0] == nil }
        }
        if !missingSyms2.isEmpty {
            let cappedMiss2 = Array(missingSyms2.prefix(6))
            await withTaskGroup(of: (String, QuoteSnapshot?).self) { group in
                for sym in cappedMiss2 {
                    group.addTask { (sym, await fetchSingleGateCrypto(sym: sym)) }
                }
                for await (sym, snap) in group {
                    if let snap = snap, let targets = symToSecids[sym] {
                        for sid in targets where out[sid] == nil { out[sid] = snap }
                    }
                }
            }
        }
        guard !Task.isCancelled else { return out }
        // Source 4: CryptoCompare batch fallback (matches Web 4-tier crypto resilience)
        let missingSyms3 = Array(symToSecids.keys).filter { sym in
            guard let targets = symToSecids[sym] else { return false }
            return targets.contains { out[$0] == nil }
        }
        if !missingSyms3.isEmpty {
            let fsyms = missingSyms3.prefix(12).joined(separator: ",")
            if let ccUrl = URL(string: "https://min-api.cryptocompare.com/data/pricemultifull?fsyms=\(fsyms)&tsyms=USDT") {
                var ccReq = URLRequest(url: ccUrl, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 4.5)
                ccReq.setValue("application/json", forHTTPHeaderField: "Accept")
                if let (data, resp) = try? await session.data(for: ccReq),
                   let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode),
                   let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let raw = root["RAW"] as? [String: Any] {
                    for sym in missingSyms3 {
                        if let entry = raw[sym] as? [String: Any],
                           let usd = (entry["USDT"] ?? entry["USD"]) as? [String: Any],
                           let price = usd["PRICE"] as? Double, price.isFinite, price > 0 {
                            let pctRaw: Double?
                            if let num = usd["CHANGEPCT24HOUR"] as? Double {
                                pctRaw = num
                            } else if let str = usd["CHANGEPCT24HOUR"] as? String {
                                pctRaw = Double(str.trimmingCharacters(in: .whitespacesAndNewlines))
                            } else {
                                pctRaw = nil
                            }
                            let pct = pctRaw.flatMap { $0.isFinite ? $0 : nil }
                            let snap = QuoteSnapshot(price: price, changePct: pct)
                            if let targets = symToSecids[sym] {
                                for sid in targets where out[sid] == nil { out[sid] = snap }
                            }
                        }
                    }
                }
            }
        }
        return out
    }

    /// Merge only freshly fetched quote fields (price, changePct, recalculated bufferPct) by `secid`
    /// into the latest persisted/live item list without overwriting metadata or resurrecting removed items.
    public static func mergeQuoteFields(
        from refreshedItems: [HaoziIslandStockItem],
        into latestItems: [HaoziIslandStockItem]
    ) -> [HaoziIslandStockItem] {
        var quoteBySecid: [String: HaoziIslandStockItem] = [:]
        for item in refreshedItems {
            let key = item.secid.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty, item.price.isFinite, item.price > 0 else { continue }
            quoteBySecid[key] = item
        }
        guard !quoteBySecid.isEmpty else { return latestItems }
        return latestItems.map { latest in
            let key = latest.secid.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let fresh = quoteBySecid[key] else { return latest }
            let newPrice = fresh.price
            let newChangePct = fresh.changePct.isFinite ? fresh.changePct : latest.changePct
            let newBufferPct: Double
            if latest.stopPrice > 0 {
                newBufferPct = ((newPrice - latest.stopPrice) / newPrice) * 100.0
            } else {
                newBufferPct = latest.bufferPct
            }
            return HaoziIslandStockItem(
                secid: latest.secid,
                name: latest.name,
                price: newPrice,
                changePct: newChangePct,
                stopPrice: latest.stopPrice,
                bufferPct: newBufferPct,
                signalAction: latest.signalAction,
                signalLabel: latest.signalLabel,
                targetPrice: latest.targetPrice
            )
        }
    }

    public static func fetchQuoteMap(for secids: [String]) async -> [String: (price: Double, changePct: Double)] {
        let placeholders = secids.map { sid in
            HaoziIslandStockItem(secid: sid, name: sid, price: 0, changePct: 0, stopPrice: 0, bufferPct: 0)
        }
        let refreshed = await refreshItems(placeholders)
        var out: [String: (price: Double, changePct: Double)] = [:]
        for item in refreshed.items where item.price.isFinite && item.price > 0 {
            out[item.secid] = (price: item.price, changePct: item.changePct.isFinite ? item.changePct : 0.0)
        }
        return out
    }

    public static func isAnyMarketLikelyOpen(for secids: [String], now: Date = Date()) -> Bool {
        let markets = Set(
            secids
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .map { HaoziMarket.detect(from: $0) }
        )
        let targetMarkets: Set<HaoziMarket> = markets.isEmpty ? [.cn] : markets
        return targetMarkets.contains { $0.isOpen(at: now) }
    }

    public static func formatHHMM(_ date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600) ?? .gmt
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    /// v31.1.0 Dual-Engine Booster: Piggyback fresh WidgetKit timeline quotes directly onto active/stale Dynamic Island
    public static func syncActiveLiveActivitiesFromExtension(
        items: [HaoziIslandStockItem],
        isMarketClosed: Bool,
        rotate: Bool = false
    ) async {
        #if canImport(ActivityKit)
        if #available(iOS 16.2, *) {
            let clean = Array(items.prefix(3)).map { $0.sanitizedForActivity() }
            guard !clean.isEmpty else { return }
            let acts = Activity<HaoziHoldingActivityAttributes>.activities.filter {
                $0.activityState == .active || $0.activityState == .stale
            }
            guard let act = acts.first(where: { $0.activityState == .active }) ?? acts.first else { return }
            let prev = act.content.state
            let baseIdx = ((prev.activeIndex % clean.count) + clean.count) % clean.count
            let idx = (rotate && clean.count >= 2) ? ((baseIdx + 1) % clean.count) : baseIdx
            let primary = clean[idx]
            let nowText = formatHHMM()
            let nextState = HaoziHoldingActivityAttributes.ContentState(
                price: primary.price,
                changePct: primary.changePct,
                stopPrice: primary.stopPrice,
                bufferPct: primary.bufferPct,
                updatedAt: nowText,
                items: clean,
                updatedAtText: nowText,
                isMarketClosed: isMarketClosed,
                activeIndex: idx,
                isPrivacyMasked: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isPrivacyMaskEnabled() : prev.isPrivacyMasked,
                isIntlColorMode: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isIntlColorMode() : prev.isIntlColorMode
            )
            let staleSecs: TimeInterval = isMarketClosed ? 14400 : 2700
            let content = ActivityContent(state: nextState, staleDate: Date().addingTimeInterval(staleSecs))
            await act.update(content)
            HaoziSharedPrefs.savePersistedActiveIndex(idx)
            HaoziSharedPrefs.lastIslandUpdateTimestamp = Date().timeIntervalSince1970
        }
        #endif
    }

    // MARK: Fallback Source (Eastmoney HTTPS)

    private static func normalizeEastmoneySecid(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return trimmed }
        let lower = trimmed.lowercased()

        if lower.hasPrefix("sh"), lower.count == 8, lower.dropFirst(2).allSatisfy({ $0.isNumber }) {
            return "1.\(lower.dropFirst(2))"
        }
        if (lower.hasPrefix("sz") || lower.hasPrefix("bj")),
           lower.count == 8,
           lower.dropFirst(2).allSatisfy({ $0.isNumber }) {
            return "0.\(lower.dropFirst(2))"
        }
        if lower.hasPrefix("hk") {
            let digits = String(lower.dropFirst(2))
            if !digits.isEmpty, digits.count <= 5, digits.allSatisfy({ $0.isNumber }) {
                let padded = String(repeating: "0", count: max(0, 5 - digits.count)) + digits
                return "116.\(padded)"
            }
        }
        if let dotIdx = trimmed.firstIndex(of: ".") {
            let market = String(trimmed[..<dotIdx])
            let code = String(trimmed[trimmed.index(after: dotIdx)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            if (market == "116" || market == "124"), !code.isEmpty, code.count <= 5, code.allSatisfy({ $0.isNumber }) {
                let padded = String(repeating: "0", count: max(0, 5 - code.count)) + code
                return "\(market).\(padded)"
            }
            if (market == "105" || market == "106" || market == "107"), code.contains(".") {
                return "\(market).\(code.replacingOccurrences(of: ".", with: "_"))"
            }
            return trimmed
        }
        if trimmed.count == 6, trimmed.allSatisfy({ $0.isNumber }) {
            if trimmed.hasPrefix("6") || trimmed.hasPrefix("5") || trimmed.hasPrefix("11") {
                return "1.\(trimmed)"
            }
            return "0.\(trimmed)"
        }
        if trimmed.count == 5, trimmed.allSatisfy({ $0.isNumber }) {
            return "116.\(trimmed)"
        }
        return trimmed
    }

    private static func fetchEastmoneyQuotes(for secids: [String]) async -> [String: QuoteSnapshot] {
        var normToOrig: [String: String] = [:]
        var normalizedSecids: [String] = []
        for orig in secids {
            let norm = normalizeEastmoneySecid(orig)
            guard !norm.isEmpty else { continue }
            let normLower = norm.lowercased()
            if normToOrig[normLower] == nil {
                normToOrig[normLower] = orig
                normalizedSecids.append(norm)
            }
            if normToOrig[orig.lowercased()] == nil {
                normToOrig[orig.lowercased()] = orig
            }
        }
        guard !normalizedSecids.isEmpty else { return [:] }

        var components = URLComponents()
        components.scheme = "https"
        components.host = "push2.eastmoney.com"
        components.path = "/api/qt/ulist.np/get"
        components.queryItems = [
            URLQueryItem(name: "fltt", value: "2"),
            URLQueryItem(name: "invt", value: "2"),
            URLQueryItem(name: "fields", value: "f12,f13,f14,f2,f3,f18"),
            URLQueryItem(name: "secids", value: normalizedSecids.joined(separator: ","))
        ]
        guard let url = components.url else { return [:] }

        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        request.timeoutInterval = 4.0
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("https://quote.eastmoney.com/", forHTTPHeaderField: "Referer")
        request.setValue(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
            forHTTPHeaderField: "User-Agent"
        )

        do {
            let (data, response) = try await session.data(for: request)
            if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                return [:]
            }
            guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let dataObj = root["data"] as? [String: Any] else {
                return [:]
            }

            let rows: [[String: Any]]
            if let arrayDiff = dataObj["diff"] as? [[String: Any]] {
                rows = arrayDiff
            } else if let dictDiff = dataObj["diff"] as? [String: Any] {
                rows = dictDiff.values.compactMap { $0 as? [String: Any] }
            } else {
                return [:]
            }

            var results: [String: QuoteSnapshot] = [:]
            for row in rows {
                guard let code = parseStringField(row["f12"]),
                      let market = parseStringField(row["f13"]),
                      !code.isEmpty, !market.isEmpty else {
                    continue
                }
                let rawKey = "\(market).\(code)"
                let matchedSecid = normToOrig[rawKey.lowercased()] ?? rawKey

                let rawPrice = parseFiniteDouble(row["f2"])
                let prevClose = parseFiniteDouble(row["f18"])
                let price: Double
                var changePct: Double?
                if let p = rawPrice, p > 0 {
                    price = p
                    changePct = parseFiniteDouble(row["f3"])
                    if changePct == nil, let prev = prevClose, prev > 0 {
                        changePct = ((price - prev) / prev) * 100.0
                    }
                } else if let prev = prevClose, prev > 0 {
                    // 停牌股兼容：f2 非正数时回退昨收 f18 与 0.0% 涨跌幅
                    price = prev
                    changePct = 0.0
                } else {
                    continue
                }

                results[matchedSecid] = QuoteSnapshot(price: price, changePct: changePct)
            }
            return results
        } catch {
            return [:]
        }
    }

    // MARK: Primary Source (Tencent HTTPS)

    private static func fetchTencentQuotes(for secids: [String]) async -> [String: QuoteSnapshot] {
        var symbolToSecid: [String: String] = [:]
        var tencentSymbols: [String] = []
        for secid in secids {
            guard let symbol = toTencentSymbol(for: secid) else { continue }
            let lowerSym = symbol.lowercased()
            if symbolToSecid[lowerSym] == nil {
                symbolToSecid[lowerSym] = secid
                tencentSymbols.append(symbol)
            }
        }
        guard !tencentSymbols.isEmpty else { return [:] }

        var components = URLComponents()
        components.scheme = "https"
        components.host = "qt.gtimg.cn"
        components.path = "/q=\(tencentSymbols.joined(separator: ","))"
        guard let url = components.url else { return [:] }

        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        request.timeoutInterval = 4.0
        request.setValue("https://gu.qq.com/", forHTTPHeaderField: "Referer")
        request.setValue(
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
            forHTTPHeaderField: "User-Agent"
        )

        do {
            let (data, response) = try await session.data(for: request)
            if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                return [:]
            }
            guard let body = decodeTencentPayload(data), !body.isEmpty else {
                return [:]
            }

            var results: [String: QuoteSnapshot] = [:]
            let statements = body.components(separatedBy: ";")
            for statement in statements {
                let line = statement.trimmingCharacters(in: .whitespacesAndNewlines)
                guard line.hasPrefix("v_"),
                      let eqIndex = line.firstIndex(of: "="),
                      let firstQuote = line.firstIndex(of: "\""),
                      let lastQuote = line.lastIndex(of: "\""),
                      firstQuote < lastQuote else {
                    continue
                }

                let varStart = line.index(line.startIndex, offsetBy: 2)
                let symbolKey = String(line[varStart..<eqIndex]).lowercased()
                let strippedKey: String
                if let dotIdx = symbolKey.lastIndex(of: "."),
                   symbolKey[symbolKey.index(after: dotIdx)...].allSatisfy({ $0.isLetter }) {
                    strippedKey = String(symbolKey[..<dotIdx])
                } else {
                    strippedKey = symbolKey
                }
                guard let secid = symbolToSecid[symbolKey] ?? symbolToSecid[strippedKey] else { continue }

                let payloadStart = line.index(after: firstQuote)
                let payload = String(line[payloadStart..<lastQuote])
                let fields = payload.components(separatedBy: "~")
                guard fields.count > 4 else { continue }

                let rawPrice = parseFiniteDouble(fields[3])
                let prevClose = parseFiniteDouble(fields[4])
                let price: Double
                var changePct: Double?
                if let p = rawPrice, p > 0 {
                    price = p
                    changePct = fields.count > 32 ? parseFiniteDouble(fields[32]) : nil
                    if changePct == nil, let prev = prevClose, prev > 0 {
                        changePct = ((price - prev) / prev) * 100.0
                    }
                } else if let prev = prevClose, prev > 0 {
                    // 停牌股兼容：现价 <= 0 时回退昨收价与 0.0% 涨跌幅
                    price = prev
                    changePct = 0.0
                } else {
                    continue
                }

                results[secid] = QuoteSnapshot(price: price, changePct: changePct)
            }
            return results
        } catch {
            return [:]
        }
    }

    private static func isValidAsciiUsTicker(_ ticker: String) -> Bool {
        guard !ticker.isEmpty else { return false }
        return ticker.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") })
            && ticker.contains(where: { $0.isASCII && $0.isLetter })
    }

    public static func toTencentSymbol(for secid: String) -> String? {
        let trimmed = secid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if HaoziMarket.detect(from: trimmed) == .crypto { return nil }
        let lower = trimmed.lowercased()

        if (lower.hasPrefix("sh") || lower.hasPrefix("sz") || lower.hasPrefix("bj")),
           lower.count == 8,
           lower.dropFirst(2).allSatisfy({ $0.isASCII && $0.isNumber }) {
            return lower
        }
        if lower.hasPrefix("hk") {
            let digits = String(lower.dropFirst(2))
            if !digits.isEmpty, digits.count <= 5, digits.allSatisfy({ $0.isASCII && $0.isNumber }) {
                let padded = String(repeating: "0", count: max(0, 5 - digits.count)) + digits
                return "hk\(padded)"
            }
        }
        if lower.hasPrefix("us.") {
            let ticker = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            return isValidAsciiUsTicker(ticker) ? "us\(ticker)" : nil
        }
        if trimmed.hasPrefix("us"), trimmed.count > 2 {
            let thirdIdx = trimmed.index(trimmed.startIndex, offsetBy: 2)
            let thirdChar = trimmed[thirdIdx]
            if thirdChar.isASCII && (thirdChar.isUppercase || thirdChar.isNumber) {
                let ticker = String(trimmed.dropFirst(2)).uppercased()
                return isValidAsciiUsTicker(ticker) ? "us\(ticker)" : nil
            }
        }

        let parts = trimmed.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
        if parts.count == 2 {
            let market = String(parts[0])
            let code = String(parts[1])
            guard !code.isEmpty else { return nil }
            switch market {
            case "1":
                guard code.count == 6, code.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
                return "sh\(code)"
            case "0":
                guard code.count == 6, code.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
                if code.hasPrefix("4") || code.hasPrefix("8") || code.hasPrefix("92") {
                    return "bj\(code)"
                }
                return "sz\(code)"
            case "116", "124":
                guard code.count <= 5, code.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
                let padded = String(repeating: "0", count: max(0, 5 - code.count)) + code
                return "hk\(padded)"
            case "105", "106", "107":
                guard code.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") }),
                      code.contains(where: { $0.isASCII && $0.isLetter }) else { return nil }
                return "us\(code.uppercased())"
            default:
                break
            }
        }

        if trimmed.count == 5, trimmed.allSatisfy({ $0.isASCII && $0.isNumber }) {
            return "hk\(trimmed)"
        }
        if trimmed.count == 6, trimmed.allSatisfy({ $0.isASCII && $0.isNumber }) {
            if trimmed.hasPrefix("6") || trimmed.hasPrefix("5") || trimmed.hasPrefix("11") {
                return "sh\(trimmed)"
            }
            if trimmed.hasPrefix("4") || trimmed.hasPrefix("8") || trimmed.hasPrefix("92") {
                return "bj\(trimmed)"
            }
            return "sz\(trimmed)"
        }
        if trimmed.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "." || $0 == "-") }),
           trimmed.contains(where: { $0.isASCII && $0.isLetter }) {
            return "us\(trimmed.uppercased())"
        }
        return nil
    }

    // MARK: Tertiary Fallback Source (Sina HTTPS)

    private static func toSinaSymbol(for secid: String) -> String? {
        guard let tSym = toTencentSymbol(for: secid) else { return nil }
        if tSym.hasPrefix("sh") || tSym.hasPrefix("sz") || tSym.hasPrefix("bj") {
            return tSym
        }
        if tSym.hasPrefix("hk") {
            return "rt_\(tSym)"
        }
        if tSym.hasPrefix("us") {
            let ticker = String(tSym.dropFirst(2)).lowercased().replacingOccurrences(of: ".", with: "$")
            return ticker.isEmpty ? nil : "gb_\(ticker)"
        }
        return nil
    }

    private static func fetchSinaQuotes(for secids: [String]) async -> [String: QuoteSnapshot] {
        var symToSecid: [String: String] = [:]
        var sinaSyms: [String] = []
        for secid in secids {
            guard let sym = toSinaSymbol(for: secid) else { continue }
            let low = sym.lowercased()
            if symToSecid[low] == nil {
                symToSecid[low] = secid
                sinaSyms.append(sym)
            }
        }
        guard !sinaSyms.isEmpty else { return [:] }
        guard let url = URL(string: "https://hq.sinajs.cn/list=\(sinaSyms.joined(separator: ","))") else { return [:] }
        var req = URLRequest(url: url)
        req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        req.timeoutInterval = 4.0
        req.setValue("https://finance.sina.com.cn/", forHTTPHeaderField: "Referer")
        req.setValue("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", forHTTPHeaderField: "User-Agent")
        do {
            let (data, resp) = try await session.data(for: req)
            if let http = resp as? HTTPURLResponse, !(200...299).contains(http.statusCode) { return [:] }
            guard let body = decodeTencentPayload(data), !body.isEmpty else { return [:] }
            var results: [String: QuoteSnapshot] = [:]
            for rawLine in body.components(separatedBy: ";") {
                let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                guard let eq = line.firstIndex(of: "="),
                      let q1 = line.firstIndex(of: "\""),
                      let q2 = line.lastIndex(of: "\""),
                      q1 < q2 else { continue }
                let lhs = String(line[..<eq])
                guard let hqRange = lhs.range(of: "hq_str_") else { continue }
                let key = String(lhs[hqRange.upperBound...]).lowercased()
                guard let secid = symToSecid[key] else { continue }
                let fields = String(line[line.index(after: q1)..<q2]).components(separatedBy: ",")
                var price: Double?
                var prevClose: Double?
                var pct: Double?
                if key.hasPrefix("rt_hk"), fields.count > 8 {
                    price = parseFiniteDouble(fields[6])
                    prevClose = parseFiniteDouble(fields[3])
                    pct = parseFiniteDouble(fields[8])
                } else if key.hasPrefix("gb_"), fields.count > 26 {
                    var aligned = fields
                    var dtIdx: Int? = nil
                    let upperScan = min(aligned.count, 8)
                    if upperScan > 2 {
                        for idx in 2..<upperScan {
                            let tok = aligned[idx].trimmingCharacters(in: .whitespacesAndNewlines)
                            if tok.count >= 10, tok.prefix(4).allSatisfy({ $0.isNumber }),
                               tok[tok.index(tok.startIndex, offsetBy: 4)] == "-" {
                                dtIdx = idx
                                break
                            }
                        }
                    }
                    if let dIdx = dtIdx, dIdx > 3 {
                        let mergedName = aligned[0..<(dIdx - 2)].joined(separator: ",")
                        aligned = [mergedName] + Array(aligned[(dIdx - 2)...])
                    }
                    if aligned.count > 26 {
                        price = parseFiniteDouble(aligned[1])
                        pct = parseFiniteDouble(aligned[2])
                        prevClose = parseFiniteDouble(aligned[26])
                    }
                } else if fields.count > 4 {
                    price = parseFiniteDouble(fields[3])
                    prevClose = parseFiniteDouble(fields[2])
                }
                let finalPrice: Double
                var finalPct = pct
                if let p = price, p > 0 {
                    finalPrice = p
                    if finalPct == nil, let prev = prevClose, prev > 0 {
                        finalPct = ((p - prev) / prev) * 100.0
                    }
                } else if let prev = prevClose, prev > 0 {
                    finalPrice = prev
                    finalPct = 0.0
                } else {
                    continue
                }
                results[secid] = QuoteSnapshot(price: finalPrice, changePct: finalPct)
            }
            return results
        } catch {
            return [:]
        }
    }

    private static func decodeTencentPayload(_ data: Data) -> String? {
        #if canImport(CoreFoundation)
        let gbEncodingRaw = CFStringConvertEncodingToNSStringEncoding(
            CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)
        )
        let gbEncoding = String.Encoding(rawValue: gbEncodingRaw)
        if let decoded = String(data: data, encoding: gbEncoding) {
            return decoded
        }
        let lossyOpts: [StringEncodingDetectionOptionsKey: Any] = [
            .suggestedEncodingsKey: [gbEncodingRaw],
            .useOnlySuggestedEncodingsKey: true,
            .allowLossyKey: true
        ]
        let chunks = data.split(separator: 0x0A, omittingEmptySubsequences: false)
        let decodedLines = chunks.map { slice -> String in
            let lineData = Data(slice)
            if let exact = String(data: lineData, encoding: gbEncoding) {
                return exact
            }
            var converted: NSString?
            let detected = NSString.stringEncoding(
                for: lineData,
                encodingOptions: lossyOpts,
                convertedString: &converted,
                usedLossyConversion: nil
            )
            if detected != 0, let str = converted as String? {
                return str
            }
            return String(decoding: lineData, as: UTF8.self)
        }
        return decodedLines.joined(separator: "\n")
        #else
        if let utf8 = String(data: data, encoding: .utf8) {
            return utf8
        }
        return String(data: data, encoding: .isoLatin1)
        #endif
    }

    private static func parseStringField(_ raw: Any?) -> String? {
        if let str = raw as? String {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if let intVal = raw as? Int {
            return String(intVal)
        }
        if let num = raw as? NSNumber {
            return num.stringValue
        }
        return nil
    }

    private static func parseFiniteDouble(_ raw: Any?) -> Double? {
        if let doubleVal = raw as? Double {
            return doubleVal.isFinite ? doubleVal : nil
        }
        if let intVal = raw as? Int {
            return Double(intVal)
        }
        if let num = raw as? NSNumber {
            let doubleVal = num.doubleValue
            return doubleVal.isFinite ? doubleVal : nil
        }
        if let str = raw as? String {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed != "-", let doubleVal = Double(trimmed), doubleVal.isFinite else {
                return nil
            }
            return doubleVal
        }
        return nil
    }
}

#if canImport(ActivityKit)
@available(iOS 16.1, *)
// [CONTRACT] 灵动岛实时活动状态契约：items 强制上限 3 只标的，字段名改动将破坏已运行实时活动的解码兼容
public struct HaoziHoldingActivityAttributes: ActivityAttributes, Sendable {
    public struct ContentState: Codable, Hashable, Sendable {
        public var price: Double
        public var changePct: Double
        public var stopPrice: Double
        public var bufferPct: Double
        public var updatedAt: String
        public var items: [HaoziIslandStockItem]
        public var updatedAtText: String
        public var isMarketClosed: Bool
        public var activeIndex: Int
        public var isPrivacyMasked: Bool = false
        public var isIntlColorMode: Bool = false

        private enum CodingKeys: String, CodingKey {
            case price
            case changePct
            case stopPrice
            case bufferPct
            case updatedAt
            case items
            case updatedAtText
            case isMarketClosed
            case activeIndex
            case isPrivacyMasked
            case isIntlColorMode
        }

        public init(
            price: Double,
            changePct: Double,
            stopPrice: Double,
            bufferPct: Double,
            updatedAt: String,
            items: [HaoziIslandStockItem] = [],
            updatedAtText: String? = nil,
            isMarketClosed: Bool = false,
            activeIndex: Int = 0,
            isPrivacyMasked: Bool = HaoziSharedPrefs.isPrivacyMaskEnabled(),
            isIntlColorMode: Bool = HaoziSharedPrefs.isIntlColorMode()
        ) {
            self.price = price
            self.changePct = changePct
            self.stopPrice = stopPrice
            self.bufferPct = bufferPct
            self.updatedAt = HaoziIslandStockItem.truncate(updatedAt, maxLength: 32)
            self.items = Array(items.prefix(3)).map { $0.sanitizedForActivity() }
            if let explicitText = updatedAtText, !explicitText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                self.updatedAtText = HaoziIslandStockItem.truncate(Self.normalizeHHMM(explicitText), maxLength: 32)
            } else {
                self.updatedAtText = HaoziIslandStockItem.truncate(Self.normalizeHHMM(self.updatedAt), maxLength: 32)
            }
            self.isMarketClosed = isMarketClosed
            self.activeIndex = max(0, activeIndex)
            self.isPrivacyMasked = isPrivacyMasked
            self.isIntlColorMode = isIntlColorMode
        }

        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            let rawPrice = (try container.decodeIfPresent(Double.self, forKey: .price)) ?? 0
            self.price = rawPrice.isFinite ? rawPrice : 0
            let rawChange = (try container.decodeIfPresent(Double.self, forKey: .changePct)) ?? 0
            self.changePct = rawChange.isFinite ? rawChange : 0
            let rawStop = (try container.decodeIfPresent(Double.self, forKey: .stopPrice)) ?? 0
            self.stopPrice = rawStop.isFinite ? rawStop : 0
            let rawBuf = (try container.decodeIfPresent(Double.self, forKey: .bufferPct)) ?? 0
            self.bufferPct = rawBuf.isFinite ? rawBuf : 0
            let rawUpdatedAt = (try container.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
            self.updatedAt = HaoziIslandStockItem.truncate(rawUpdatedAt, maxLength: 32)

            let decodedItems = try container.decodeIfPresent([HaoziIslandStockItem].self, forKey: .items) ?? []
            self.items = Array(decodedItems.prefix(3)).map { $0.sanitizedForActivity() }

            if let decodedText = try container.decodeIfPresent(String.self, forKey: .updatedAtText),
               !decodedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                self.updatedAtText = HaoziIslandStockItem.truncate(Self.normalizeHHMM(decodedText), maxLength: 32)
            } else {
                self.updatedAtText = HaoziIslandStockItem.truncate(Self.normalizeHHMM(self.updatedAt), maxLength: 32)
            }

            self.isMarketClosed = try container.decodeIfPresent(Bool.self, forKey: .isMarketClosed) ?? false
            self.activeIndex = max(0, (try container.decodeIfPresent(Int.self, forKey: .activeIndex)) ?? 0)
            self.isPrivacyMasked = try container.decodeIfPresent(Bool.self, forKey: .isPrivacyMasked) ?? false
            self.isIntlColorMode = try container.decodeIfPresent(Bool.self, forKey: .isIntlColorMode) ?? false
        }

        public func resolvedItems(fallbackSecid: String, fallbackName: String) -> [HaoziIslandStockItem] {
            if !items.isEmpty {
                return Array(items.prefix(3))
            }
            return [
                HaoziIslandStockItem(
                    secid: fallbackSecid,
                    name: fallbackName,
                    price: price,
                    changePct: changePct,
                    stopPrice: stopPrice,
                    bufferPct: bufferPct
                )
            ]
        }

        public func mostUrgentItem(fallbackSecid: String, fallbackName: String) -> HaoziIslandStockItem {
            let resolved = resolvedItems(fallbackSecid: fallbackSecid, fallbackName: fallbackName)
            guard let first = resolved.first else {
                return HaoziIslandStockItem(
                    secid: fallbackSecid,
                    name: fallbackName,
                    price: price,
                    changePct: changePct,
                    stopPrice: stopPrice,
                    bufferPct: bufferPct
                )
            }
            var best = first
            for item in resolved.dropFirst() {
                if item.riskPriority > best.riskPriority {
                    best = item
                } else if item.riskPriority == best.riskPriority && item.riskPriority > 0 && item.bufferPct < best.bufferPct {
                    best = item
                }
            }
            return best
        }

        public func displayedItem(
            fallbackSecid: String,
            fallbackName: String
        ) -> (item: HaoziIslandStockItem, index: Int, total: Int, isUrgentLocked: Bool) {
            let resolved = resolvedItems(fallbackSecid: fallbackSecid, fallbackName: fallbackName)
            let total = resolved.count
            guard total > 0 else {
                let fallback = HaoziIslandStockItem(
                    secid: fallbackSecid,
                    name: fallbackName,
                    price: price,
                    changePct: changePct,
                    stopPrice: stopPrice,
                    bufferPct: bufferPct
                )
                return (item: fallback, index: 0, total: 1, isUrgentLocked: fallback.riskPriority >= 2)
            }

            var urgentIndex: Int? = nil
            for (idx, candidate) in resolved.enumerated() where candidate.riskPriority >= 2 {
                if let currentIdx = urgentIndex {
                    if candidate.bufferPct < resolved[currentIdx].bufferPct {
                        urgentIndex = idx
                    }
                } else {
                    urgentIndex = idx
                }
            }
            if let lockedIdx = urgentIndex {
                return (item: resolved[lockedIdx], index: lockedIdx, total: total, isUrgentLocked: true)
            }

            let safeIdx = ((activeIndex % total) + total) % total
            return (item: resolved[safeIdx], index: safeIdx, total: total, isUrgentLocked: false)
        }

        private static func normalizeHHMM(_ raw: String) -> String {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return "" }
            let token: String
            if let spaceSplit = trimmed.split(whereSeparator: { $0 == " " || $0 == "T" }).last {
                token = String(spaceSplit)
            } else {
                token = trimmed
            }
            let parts = token.split(separator: ":")
            if parts.count >= 2 {
                return "\(parts[0]):\(parts[1])"
            }
            return trimmed
        }
    }

    public var secid: String
    public var name: String

    public init(secid: String, name: String) {
        self.secid = HaoziIslandStockItem.truncate(secid, maxLength: 32)
        let safeName = HaoziIslandStockItem.truncate(name, maxLength: 32)
        self.name = safeName.isEmpty ? self.secid : safeName
    }
}
#endif

// MARK: - Live Activity & Widget App Intents (iOS 17.0+, In-Place Refresh & Rotation)

#if canImport(ActivityKit) && canImport(AppIntents)
@available(iOS 17.0, *)
public struct HaoziNextIslandStockIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "切换灵动岛下一只标的"
    public static let description = IntentDescription("在灵动岛和锁屏实时活动中原地切换展示下一只盯盘标的，并后台拉取最新实时行情。")
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        let candidates = Activity<HaoziHoldingActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
        guard let activity = candidates.first(where: { $0.activityState == .active }) ?? candidates.first else {
            return .result()
        }

        let state = activity.content.state
        let resolved = state.resolvedItems(
            fallbackSecid: activity.attributes.secid,
            fallbackName: activity.attributes.name
        )
        guard !resolved.isEmpty else {
            return .result()
        }

        let nextIndex: Int
        if resolved.count >= 2 {
            nextIndex = ((state.activeIndex + 1) % resolved.count + resolved.count) % resolved.count
        } else {
            nextIndex = 0
        }

        // Step 1: Instant 0ms visual switch + persist activeIndex
        let isMarketClosed = !HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: resolved.map(\.secid))
        let immediateItem = resolved[nextIndex]
        let immediateState = HaoziHoldingActivityAttributes.ContentState(
            price: immediateItem.price,
            changePct: immediateItem.changePct,
            stopPrice: immediateItem.stopPrice,
            bufferPct: immediateItem.bufferPct,
            updatedAt: state.updatedAt,
            items: resolved,
            updatedAtText: state.updatedAtText,
            isMarketClosed: isMarketClosed,
            activeIndex: nextIndex,
            isPrivacyMasked: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isPrivacyMaskEnabled() : state.isPrivacyMasked,
            isIntlColorMode: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isIntlColorMode() : state.isIntlColorMode
        )
        let immediateContent = ActivityContent(state: immediateState, staleDate: activity.content.staleDate)
        await activity.update(immediateContent)
        HaoziSharedPrefs.savePersistedActiveIndex(nextIndex)

        // Step 2: During market-closed hours, prefer local cached snapshot without forcing network traffic
        // (explicit manual refresh via HaoziRefreshIslandIntent remains available on demand).
        if isMarketClosed && resolved.allSatisfy({ $0.price.isFinite && $0.price > 0 }) {
            return .result()
        }

        // Fetch fresh quotes in place during open market hours, then re-read latest state before updating
        let refresh = await HaoziSharedQuoteEngine.refreshItems(resolved)
        if refresh.didFetch, !refresh.items.isEmpty {
            let latestCandidates = Activity<HaoziHoldingActivityAttributes>.activities.filter {
                $0.activityState == .active || $0.activityState == .stale
            }
            guard let latestActivity = latestCandidates.first(where: { $0.activityState == .active }) ?? latestCandidates.first else {
                return .result()
            }
            let latestState = latestActivity.content.state
            let latestResolved = latestState.resolvedItems(
                fallbackSecid: latestActivity.attributes.secid,
                fallbackName: latestActivity.attributes.name
            )
            guard !latestResolved.isEmpty else {
                return .result()
            }
            let mergedItems = Array(
                HaoziSharedQuoteEngine.mergeQuoteFields(from: refresh.items, into: latestResolved).prefix(3)
            )
            let safeIdx = ((latestState.activeIndex % mergedItems.count) + mergedItems.count) % mergedItems.count
            let primary = mergedItems[safeIdx]
            let isClosed = !HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: mergedItems.map(\.secid))
            let freshState = HaoziHoldingActivityAttributes.ContentState(
                price: primary.price,
                changePct: primary.changePct,
                stopPrice: primary.stopPrice,
                bufferPct: primary.bufferPct,
                updatedAt: refresh.updatedAt,
                items: mergedItems,
                updatedAtText: refresh.updatedAt,
                isMarketClosed: isClosed,
                activeIndex: safeIdx,
                isPrivacyMasked: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isPrivacyMaskEnabled() : latestState.isPrivacyMasked,
                isIntlColorMode: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isIntlColorMode() : latestState.isIntlColorMode
            )
            let freshContent = ActivityContent(
                state: freshState,
                staleDate: Date().addingTimeInterval(45 * 60)
            )
            await latestActivity.update(freshContent)
            let latestPersisted = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
            if !latestPersisted.isEmpty {
                let mergedPersisted = Array(
                    HaoziSharedQuoteEngine.mergeQuoteFields(from: refresh.items, into: latestPersisted).prefix(3)
                )
                HaoziSharedPrefs.savePersistedIslandItems(mergedPersisted)
            }
        }

        return .result()
    }
}

@available(iOS 17.0, *)
public struct HaoziRefreshIslandIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "刷新灵动岛实时行情"
    public static let description = IntentDescription("原地拉取灵动岛全部盯盘标的的最新实时报价，并同步刷新小组件。")
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        let candidates = Activity<HaoziHoldingActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }
        if let activity = candidates.first(where: { $0.activityState == .active }) ?? candidates.first {
            let state = activity.content.state
            let resolved = state.resolvedItems(
                fallbackSecid: activity.attributes.secid,
                fallbackName: activity.attributes.name
            )
            if !resolved.isEmpty {
                let refresh = await HaoziSharedQuoteEngine.refreshItems(resolved)
                let latestCandidates = Activity<HaoziHoldingActivityAttributes>.activities.filter {
                    $0.activityState == .active || $0.activityState == .stale
                }
                if let latestActivity = latestCandidates.first(where: { $0.activityState == .active }) ?? latestCandidates.first {
                    let latestState = latestActivity.content.state
                    let latestResolved = latestState.resolvedItems(
                        fallbackSecid: latestActivity.attributes.secid,
                        fallbackName: latestActivity.attributes.name
                    )
                    if !latestResolved.isEmpty {
                        let finalItems = refresh.didFetch
                            ? Array(HaoziSharedQuoteEngine.mergeQuoteFields(from: refresh.items, into: latestResolved).prefix(3))
                            : latestResolved
                        let safeIdx = ((latestState.activeIndex % finalItems.count) + finalItems.count) % finalItems.count
                        let primary = finalItems[safeIdx]
                        let isClosed = !HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: finalItems.map(\.secid))
                        let updatedAtText = refresh.didFetch ? refresh.updatedAt : latestState.updatedAtText
                        let updatedAtRaw = refresh.didFetch ? refresh.updatedAt : latestState.updatedAt

                        let freshState = HaoziHoldingActivityAttributes.ContentState(
                            price: primary.price,
                            changePct: primary.changePct,
                            stopPrice: primary.stopPrice,
                            bufferPct: primary.bufferPct,
                            updatedAt: updatedAtRaw,
                            items: finalItems,
                            updatedAtText: updatedAtText,
                            isMarketClosed: isClosed,
                            activeIndex: safeIdx,
                            isPrivacyMasked: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isPrivacyMaskEnabled() : latestState.isPrivacyMasked,
                            isIntlColorMode: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isIntlColorMode() : latestState.isIntlColorMode
                        )
                        let nextStaleDate: Date? = refresh.didFetch
                            ? Date().addingTimeInterval(15 * 60)
                            : latestActivity.content.staleDate
                        let freshContent = ActivityContent(
                            state: freshState,
                            staleDate: nextStaleDate
                        )
                        await latestActivity.update(freshContent)
                        if refresh.didFetch {
                            let latestPersisted = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
                            if !latestPersisted.isEmpty {
                                let mergedPersisted = Array(
                                    HaoziSharedQuoteEngine.mergeQuoteFields(from: refresh.items, into: latestPersisted).prefix(3)
                                )
                                HaoziSharedPrefs.savePersistedIslandItems(mergedPersisted)
                            }
                            HaoziSharedPrefs.lastWidgetFetchTimestamp = Date().timeIntervalSince1970
                        }
                    }
                }
            }
        }

        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif

        return .result()
    }
}
#endif

#if canImport(AppIntents)
@available(iOS 17.0, *)
public struct HaoziNextWidgetStockIntent: AppIntent {
    public static let title: LocalizedStringResource = "轮换下一个盯盘标的"
    public static let description = IntentDescription("手动轮换浩子领航桌面小组件展示的标的顺序")
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        HaoziSharedPrefs.widgetRotationOffset = (HaoziSharedPrefs.widgetRotationOffset + 1) % 60
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
        return .result()
    }
}

#if canImport(ActivityKit)
@available(iOS 17.0, *)
public struct HaoziRefreshWidgetIntent: LiveActivityIntent {
    public static let title: LocalizedStringResource = "刷新浩子小组件行情"
    public static let description = IntentDescription("原地触发浩子小组件重新联网拉取最新实时行情。")
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult {
        let islandItems = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
        let islandSecids = Set(islandItems.map { $0.secid })
        var targetItems = islandItems
        var seenTargets = islandSecids
        for item in HaoziSharedPrefs.loadWidgetWatchlistItems() where targetItems.count < 6 {
            if seenTargets.insert(item.secid).inserted {
                targetItems.append(item)
            }
        }

        var didRefreshQuotes = false
        if !targetItems.isEmpty {
            let refresh = await HaoziSharedQuoteEngine.refreshItems(targetItems)
            if refresh.didFetch, !refresh.items.isEmpty {
                didRefreshQuotes = true
                let latestIsland = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
                let latestWatchlist = Array(HaoziSharedPrefs.loadWidgetWatchlistItems().prefix(6))
                let mergedIsland: [HaoziIslandStockItem]
                if !latestIsland.isEmpty {
                    mergedIsland = Array(HaoziSharedQuoteEngine.mergeQuoteFields(from: refresh.items, into: latestIsland).prefix(3))
                    HaoziSharedPrefs.savePersistedIslandItems(mergedIsland)
                } else {
                    mergedIsland = []
                }
                let mergedWatchlist: [HaoziIslandStockItem]
                if !latestWatchlist.isEmpty {
                    mergedWatchlist = Array(HaoziSharedQuoteEngine.mergeQuoteFields(from: refresh.items, into: latestWatchlist).prefix(6))
                    HaoziSharedPrefs.saveWidgetWatchlistItems(mergedWatchlist)
                } else {
                    mergedWatchlist = []
                }
                HaoziSharedPrefs.lastWidgetFetchTimestamp = Date().timeIntervalSince1970

                var freshItems = mergedIsland
                var seenFresh = Set(mergedIsland.map { $0.secid })
                for item in mergedWatchlist where freshItems.count < 6 {
                    if seenFresh.insert(item.secid).inserted {
                        freshItems.append(item)
                    }
                }
                guard !freshItems.isEmpty else {
                    #if canImport(WidgetKit)
                    WidgetCenter.shared.reloadAllTimelines()
                    #endif
                    return .result()
                }

                let defaults = HaoziSharedPrefs.sharedDefaults()
                var snapshotDict: [String: Any] = [:]
                if let data = defaults.data(forKey: HaoziSharedPrefs.widgetSnapshotKey),
                   let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    snapshotDict = parsed
                }

                let isPrivacy = HaoziSharedPrefs.isPrivacyMaskEnabled()
                let previousRiskLevel = (snapshotDict["riskLevel"] as? String) ?? "safe"
                let existingTodoCount = (snapshotDict["todoCount"] as? Int) ?? (snapshotDict["todoCount"] as? NSNumber)?.intValue ?? 0
                let wasAlertState = (previousRiskLevel == "danger" || previousRiskLevel == "warn")
                let narrowestStop = freshItems.filter({ $0.stopPrice > 0 }).min(by: { $0.bufferPct < $1.bufferPct })
                let hasStopTrackedItems = (narrowestStop != nil)

                let riskLevel: String
                if freshItems.contains(where: { $0.riskPriority >= 2 }) {
                    riskLevel = "danger"
                } else if freshItems.contains(where: { $0.riskPriority == 1 }) {
                    riskLevel = "warn"
                } else if !hasStopTrackedItems && (wasAlertState || existingTodoCount > 0) {
                    riskLevel = previousRiskLevel
                } else {
                    riskLevel = "safe"
                }

                if hasStopTrackedItems && previousRiskLevel == "danger" && riskLevel == "safe" {
                    snapshotDict["todoCount"] = 0
                }
                snapshotDict["updatedAt"] = refresh.updatedAt
                snapshotDict["riskLevel"] = riskLevel
                snapshotDict["isOffline"] = false
                if (snapshotDict["marketHeadline"] as? String) == nil || (snapshotDict["marketHeadline"] as? String) == "等待同步" {
                    snapshotDict["marketHeadline"] = "实时盯盘"
                }

                if !isPrivacy {
                    if let lead = freshItems.first {
                        let pxFmt = haoziFormatPrice(lead.price, secid: lead.secid)
                        let pct = abs(lead.changePct) < 0.005 ? 0.0 : lead.changePct
                        let sign = pct >= 0 ? "+" : ""
                        snapshotDict["topHoldingSummary"] = String(
                            format: "%@ %@ %@%.2f%%",
                            lead.name, pxFmt, sign, pct
                        )
                    }
                    if let narrowest = narrowestStop {
                        let buf = abs(narrowest.bufferPct) < 0.05 ? 0.0 : narrowest.bufferPct
                        let bufSign = buf >= 0 ? "+" : ""
                        let bufText = String(format: "%@%.1f%%", bufSign, buf)
                        if narrowest.riskPriority >= 2 {
                            snapshotDict["stopLineSummary"] = "🚨 破止损：\(narrowest.name) \(bufText)"
                            snapshotDict["primaryAction"] = "\(narrowest.name) 跌破防守止损线，请立即核查"
                        } else if narrowest.riskPriority == 1 {
                            snapshotDict["stopLineSummary"] = "🛡 最窄止损距：\(narrowest.name) \(bufText)"
                            snapshotDict["primaryAction"] = "\(narrowest.name) 接近止损线，注意盯盘"
                        } else {
                            snapshotDict["stopLineSummary"] = "🛡 最窄止损距：\(narrowest.name) \(bufText)"
                            let existingAction = (snapshotDict["primaryAction"] as? String) ?? ""
                            if wasAlertState
                                || existingAction.isEmpty
                                || existingAction.contains("跌破防守止损线")
                                || existingAction.contains("破止损卖出")
                                || existingAction.hasPrefix("🚨")
                                || existingAction.hasPrefix("盯紧 ")
                                || existingAction.contains("接近止损线")
                                || existingAction.contains("高危风控信号")
                                || existingAction.contains("核对止损防线")
                                || existingAction.contains("隐私模式")
                                || existingAction.contains("优先清仓止损")
                                || existingAction.contains("破位预警")
                                || existingAction.contains("止损警戒")
                                || existingAction.contains("已跌破止损线") {
                                snapshotDict["primaryAction"] = "持仓安全 · 按策略纪律持有"
                            }
                        }
                    } else if !wasAlertState && existingTodoCount == 0 {
                        let existingStop = (snapshotDict["stopLineSummary"] as? String) ?? ""
                        if existingStop.isEmpty
                            || existingStop.contains("破止损")
                            || existingStop.contains("最窄止损距")
                            || existingStop.contains("隐私")
                            || existingStop.contains("破位")
                            || existingStop.contains("接近止损")
                            || existingStop.contains("距止损")
                            || existingStop.hasPrefix("⚠") {
                            snapshotDict["stopLineSummary"] = "🛡 暂未设防守止损线"
                        }
                        let existingAction = (snapshotDict["primaryAction"] as? String) ?? ""
                        if existingAction.contains("跌破防守止损线")
                            || existingAction.contains("破止损卖出")
                            || existingAction.hasPrefix("🚨")
                            || existingAction.hasPrefix("盯紧 ")
                            || existingAction.contains("接近止损线")
                            || existingAction.contains("高危风控信号")
                            || existingAction.contains("核对止损防线")
                            || existingAction.contains("隐私模式")
                            || existingAction.contains("优先清仓止损")
                            || existingAction.contains("破位预警")
                            || existingAction.contains("止损警戒")
                            || existingAction.contains("已跌破止损线") {
                            snapshotDict["primaryAction"] = "持仓安全 · 按策略纪律持有"
                        }
                    }
                } else {
                    snapshotDict["topHoldingSummary"] = "隐私保护已开启"
                    if riskLevel == "danger" {
                        snapshotDict["stopLineSummary"] = "🛡 风控提示：存在破位标的"
                        snapshotDict["primaryAction"] = "检测到高危风控信号，请打开 App 查看"
                    } else if riskLevel == "warn" {
                        snapshotDict["stopLineSummary"] = "🛡 风控提示：存在接近止损标的"
                        snapshotDict["primaryAction"] = "请打开 App 核对止损防线"
                    } else {
                        snapshotDict["stopLineSummary"] = "🛡 隐私遮罩已开启 · 持仓正常"
                        snapshotDict["primaryAction"] = "隐私模式已开启 · 持仓防线正常"
                    }
                }

                if let encoded = try? JSONSerialization.data(withJSONObject: snapshotDict) {
                    defaults.set(encoded, forKey: HaoziSharedPrefs.widgetSnapshotKey)
                }
            }
        }

        #if canImport(ActivityKit)
        if didRefreshQuotes, #available(iOS 17.0, *) {
            let freshIsland = Array(HaoziSharedPrefs.loadPersistedIslandItems().prefix(3))
            if !freshIsland.isEmpty {
                let acts = Activity<HaoziHoldingActivityAttributes>.activities.filter {
                    $0.activityState == .active || $0.activityState == .stale
                }
                if let act = acts.first(where: { $0.activityState == .active }) ?? acts.first {
                    let prev = act.content.state
                    let idx = ((prev.activeIndex % freshIsland.count) + freshIsland.count) % freshIsland.count
                    let primary = freshIsland[idx]
                    let nowText = HaoziSharedQuoteEngine.formatHHMM()
                    let isClosed = !HaoziSharedQuoteEngine.isAnyMarketLikelyOpen(for: freshIsland.map(\.secid))
                    let nextState = HaoziHoldingActivityAttributes.ContentState(
                        price: primary.price,
                        changePct: primary.changePct,
                        stopPrice: primary.stopPrice,
                        bufferPct: primary.bufferPct,
                        updatedAt: nowText,
                        items: freshIsland,
                        updatedAtText: nowText,
                        isMarketClosed: isClosed,
                        activeIndex: idx,
                        isPrivacyMasked: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isPrivacyMaskEnabled() : prev.isPrivacyMasked,
                        isIntlColorMode: HaoziSharedPrefs.isAppGroupAvailable ? HaoziSharedPrefs.isIntlColorMode() : prev.isIntlColorMode
                    )
                    let content = ActivityContent(state: nextState, staleDate: Date().addingTimeInterval(45 * 60))
                    await act.update(content)
                }
            }
        }
        #endif

        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
        return .result()
    }
}
#endif
#endif
