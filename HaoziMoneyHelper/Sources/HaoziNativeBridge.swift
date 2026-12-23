// =============================================================================
// @MODULE: HaoziNativeBridge (iOS 原生桥接中枢：WKScriptMessageHandler 分发、配额常量与系统事件总线)
// @RESPONSIBILITY: 作为 JS <-> Swift 唯一消息总入口 (haoziNative)，定义全端硬性配额常量 (10MB HTTP / 2MB 单键存储 / 32MB 存储总配额 / 64MB 文件分享)、监听 NWPathMonitor 切网自愈、处理内存告警/前后台落盘/FaceID/触感/主题与深度链接分发。
// @DO_NOT_DELETE: 严禁删改 maxShareBytes (64MB)、maxStorageQuotaBytes (32MB) 及 coreStorageKeys 核心白名单；严禁放宽 userContentController 中 isMainFrame 与 haozi://app 来源校验；严禁移除 deinit 中的会话与观察者销毁逻辑。
// @TROUBLESHOOTING: 若 JS 调用桥接无响应，核查页面 origin 是否为 haozi://app 且位于主 Frame、generation 是否因重载递增丢弃了旧回调；若切 Wi-Fi/5G 后接口超时，检查 netPathMonitor 是否触发了 realtimeSession.flush / batchSession.flush。
// =============================================================================

import Foundation
import Network
import LocalAuthentication
import SwiftUI
import UIKit
@preconcurrency import UserNotifications
import WebKit

/// Thread-safe box for NotificationCenter observer token so deinit is Swift 6 strict-concurrency safe.
private final class ObserverTokenBox: @unchecked Sendable {
    private let lock = NSLock()
    private var token: NSObjectProtocol?

    func set(_ observer: NSObjectProtocol?) {
        lock.lock()
        let old = token
        token = observer
        lock.unlock()
        if let old = old {
            NotificationCenter.default.removeObserver(old)
        }
    }

    func clear() {
        set(nil)
    }

    deinit {
        clear()
    }
}

/// Thread-safe one-shot claim flag so closures stay Swift 6 @Sendable without mutable var captures.
final class OneShotFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if claimed { return false }
        claimed = true
        return true
    }
}

/// Thread-safe holder for in-flight LAContext so re-entry is blocked and deinit/cancelAllTasks can invalidate safely.
private final class BiometricContextBox: @unchecked Sendable {
    private let lock = NSLock()
    private var current: LAContext?
    private var currentToken: UUID?

    func tryAcquire(_ ctx: LAContext) -> UUID? {
        lock.lock()
        defer { lock.unlock() }
        if current != nil { return nil }
        let token = UUID()
        current = ctx
        currentToken = token
        return token
    }

    func release(token: UUID) {
        lock.lock()
        if currentToken == token {
            current = nil
            currentToken = nil
        }
        lock.unlock()
    }

    func invalidateCurrent() {
        lock.lock()
        let ctx = current
        current = nil
        currentToken = nil
        lock.unlock()
        ctx?.invalidate()
    }
}

/// Thread-safe box holding a UIBackgroundTaskIdentifier so expiration closures stay Swift 6 @Sendable.
private final class ResignBackgroundTaskIDBox: @unchecked Sendable {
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

/// Thread-safe one-shot background task guard for short willResignActive flush protection.
private final class ResignBackgroundTaskGuard: @unchecked Sendable {
    private let lock = NSLock()
    private var taskID: UIBackgroundTaskIdentifier = .invalid

    func replace(with newID: UIBackgroundTaskIdentifier) {
        lock.lock()
        let old = taskID
        taskID = newID
        lock.unlock()
        if old != .invalid && old != newID {
            Self.endID(old)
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
        let current = taskID
        taskID = .invalid
        lock.unlock()
        guard current != .invalid else { return }
        Self.endID(current)
    }

    private static func endID(_ id: UIBackgroundTaskIdentifier) {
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

/// Native iOS bridge exposing CORS-free URLSession (ephemeral, 6s/10s realtime & 25s/125s batch timeout, GB18030/UTF-8,
/// safe redirect delegate, 10MB response cap, generation-isolated cancellable tasks), background serial
/// Application Support/HaoziData JSON storage with lossless atomic migration, persistent light/dark theme sync,
/// on-demand notification authorization, async native share sheet, and Taptic haptics.
@MainActor
final class HaoziNativeBridge: NSObject, ObservableObject, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private static let themeDefaultsKey = "haozi_app_theme"
    private static let themeSchemeDefaultsKey = "haozi_app_scheme"
    private static let themeBgHexDefaultsKey = "haozi_app_bg_hex"
    private static let themeAccentHexDefaultsKey = "haozi_app_accent_hex"
    private static let themeOledDefaultsKey = "haozi_app_oled"
    static let legacyMigrationDoneKey = "haozi_legacy_data_migrated_v1"
    static let maxResponseBytes = 10 * 1024 * 1024
    static let maxRequestBodyBytes = 2 * 1024 * 1024
    static let maxConcurrentHttpFetches = 16
    static let maxConcurrentRealtimeFetches = 8
    static let maxStorageFileBytes = 2 * 1024 * 1024
    static let maxStorageQuotaBytes = 32 * 1024 * 1024
    static let coreReservedQuotaBytes = 4 * 1024 * 1024
    static let nonCoreStorageSoftQuotaBytes = 28 * 1024 * 1024
    static let coreStorageKeys: Set<String> = ["settings", "autopilot_state", "watchlist", "my_trades"]
    // [DO_NOT_DELETE] 64MB 原生文件分享硬上限（与 HaoziBridgeStorage.handleShareFile 及全市场缓存包导出契约对齐）
    static let maxShareBytes = 64 * 1024 * 1024
    static let maxDeepLinkBytes = 512
    static let allowedDeepLinkHosts: Set<String> = [
        "autopilot", "decision", "today",
        "radar", "pool",
        "risk", "monitor", "holdings",
        "stock", "quote",
        "island-next", "island-refresh"
    ]
    static let allowedHttpMethods: Set<String> = ["GET", "POST", "HEAD"]
    static let realtimeHosts: Set<String> = [
        "qt.gtimg.cn",
        "sqt.gtimg.cn",
        "hq.sinajs.cn",
        "web.ifzq.gtimg.cn",
        "ifzq.gtimg.cn",
        "push2his.eastmoney.com",
        "push2.eastmoney.com",
        "data-api.binance.vision",
        "api.binance.com",
        "www.okx.com",
        "aws.okx.com",
        "api-aws.huobi.pro",
        "api.huobi.pro"
    ]

    @Published var colorScheme: ColorScheme?
    @Published var canvasBgColor: Color?
    @Published var accentColor: Color?
    @Published var activeTab: String = "quote"
    @Published var isLandscapeMode: Bool = false
    @Published var isWebSheetOpen: Bool = false
    @Published var activeSkinId: String = "obsidian_glass"
    @Published var activeThemeMode: String = "dark"
    @Published var isOledEnabled: Bool = false
    @Published var isPrivacyEnabled: Bool = false
    @Published var nativeToastText: String? = nil
    @Published var tabDoubleTapPulseId: String = ""
    @Published var tabDoubleTapPulseKind: String = ""
    @Published var tabDoubleTapPulseSeq: Int = 0
    private var tabPulseResetTask: Task<Void, Never>?
    private(set) var canvasBgUIColor: UIColor?
    private var canvasBgResolvedScheme: ColorScheme?
    private var lastObservedSystemColorScheme: ColorScheme?
    private var pendingDeepLinkURL: String?
    private var inFlightDeepLinkURL: String?
    private var isWebViewReady: Bool = false
    private var deepLinkFlushTask: Task<Void, Never>?
    private var nativeToastTask: Task<Void, Never>?

    var onReloadRequested: (() -> Void)?
    var onForegroundRecoveryNeeded: (() -> Void)?
    var onWillNotifyForeground: (() -> Bool)?

    weak var webView: WKWebView?
    private let realtimeDelegateQueue: OperationQueue
    private let batchDelegateQueue: OperationQueue
    let realtimeSession: URLSession
    let batchSession: URLSession
    let sessionDelegate: SafeRedirectDelegate
    private let netPathMonitor = NWPathMonitor()
    private let netPathQueue = DispatchQueue(label: "com.haozi.moneyhelper.netpath", qos: .utility)
    private var lastNetPathSignature: String = ""
    private var currentNetStatus: String = "unknown"
    private var currentNetInterface: String = "unknown"
    private var currentNetIsWifi: Bool = false

    let dataDir: URL
    let dataDirVerified = AtomicBoolBox(false)
    let storageQueue = DispatchQueue(label: "com.haozi.moneyhelper.storage", qos: .userInitiated)
    let shareQueue = DispatchQueue(label: "com.haozi.moneyhelper.share", qos: .userInitiated)
    let widgetSyncQueue = DispatchQueue(label: "com.haozi.moneyhelper.widget", qos: .utility)
    let storageBytesCache = StorageBytesCache()
    var storageWriteGeneration: UInt64 = 0
    var lastFlushedGeneration: UInt64 = 0
    var lastStorageFlushCompletedUptime: TimeInterval = 0
    var activeFlushWaiters = HaoziFlushWaiterBox()
    private var lifecycleGeneration: UInt64 = 0
    private var lastBackgroundAt: Date?
    private var lastBackgroundCnDate: String?

    private static func currentCnDateString() -> String {
        let fmt = DateFormatter()
        fmt.calendar = Calendar(identifier: .gregorian)
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone(identifier: "Asia/Shanghai") ?? TimeZone(secondsFromGMT: 8 * 3600)
        fmt.dateFormat = "yyyy-MM-dd"
        return fmt.string(from: Date())
    }
    var activeTasks: [Int: ActiveHttpTask] = [:]
    var activeYahooTasks: [Int: Task<Void, Never>] = [:]
    var pendingBatchFetches: [PendingBatchFetch] = []
    var pendingRealtimeFetches: [PendingBatchFetch] = []
    let activeBrowsers = ActiveBrowserRegistry()
    var generation: Int = 0
    private var orientationToken: UInt64 = 0
    private var orientationRestoreTask: Task<Void, Never>?
    private let activeLAContextBox = BiometricContextBox()
    private let resignBgTaskGuard = ResignBackgroundTaskGuard()
    private let memoryWarningObserverBox = ObserverTokenBox()
    private let willResignActiveObserverBox = ObserverTokenBox()
    private let willTerminateObserverBox = ObserverTokenBox()
    private let contentSizeCategoryObserverBox = ObserverTokenBox()
    private var isRequestingNotifyAuth = false
    private var pendingNotifyAuthWaiters: [@MainActor (Bool, String?) -> Void] = []
    private var inFlightSignalIds: Set<String> = []
    private lazy var lightImpactGen = UIImpactFeedbackGenerator(style: .light)
    private lazy var mediumImpactGen = UIImpactFeedbackGenerator(style: .medium)
    private lazy var heavyImpactGen = UIImpactFeedbackGenerator(style: .heavy)
    private lazy var rigidImpactGen = UIImpactFeedbackGenerator(style: .rigid)
    private lazy var softImpactGen = UIImpactFeedbackGenerator(style: .soft)
    private lazy var notificationGen = UINotificationFeedbackGenerator()
    private lazy var selectionGen = UISelectionFeedbackGenerator()

    private static let validSkinIds: Set<String> = [
        "obsidian_glass", "cyber_monolith", "carbon_telemetry", "titanium_synth", "neon_biosphere",
        "aurora_neural", "nothing_mono", "nordic_frost", "midnight_indigo", "graphite_amber"
    ]

    private static let legacySkinMap: [String: String] = [
        "swiss_bauhaus": "carbon_telemetry",
        "champagne_horology": "titanium_synth",
        "jade_porcelain": "neon_biosphere"
    ]

    private static let skinDefaultBgHexMap: [String: (dark: String, light: String)] = [
        "obsidian_glass": ("#07090E", "#F3F5F9"),
        "cyber_monolith": ("#0A0708", "#F8F5F5"),
        "carbon_telemetry": ("#09090B", "#F5F4F2"),
        "titanium_synth": ("#0A0B0E", "#F2F4F7"),
        "neon_biosphere": ("#060A10", "#F2F6FA"),
        "aurora_neural": ("#08070E", "#F5F4FA"),
        "nothing_mono": ("#070707", "#F4F4F2"),
        "nordic_frost": ("#080B10", "#F3F6FA"),
        "midnight_indigo": ("#070914", "#F3F5FB"),
        "graphite_amber": ("#0A0907", "#F8F6F1")
    ]

    private static func normalizeSkinId(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if let mapped = legacySkinMap[trimmed] {
            return mapped
        }
        return validSkinIds.contains(trimmed) ? trimmed : "obsidian_glass"
    }

    private nonisolated static func uiColor(fromHex rawHex: String?) -> UIColor? {
        guard var hex = rawHex?.trimmingCharacters(in: .whitespacesAndNewlines), !hex.isEmpty else {
            return nil
        }
        if hex.hasPrefix("#") { hex.removeFirst() }
        guard hex.count == 6, let rgb = UInt64(hex, radix: 16) else { return nil }
        let r = CGFloat((rgb >> 16) & 0xFF) / 255.0
        let g = CGFloat((rgb >> 8) & 0xFF) / 255.0
        let b = CGFloat(rgb & 0xFF) / 255.0
        return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    }


    override init() {
        let savedTheme = (UserDefaults.standard.string(forKey: Self.themeDefaultsKey) ?? "auto").lowercased()
        let savedOled = UserDefaults.standard.bool(forKey: Self.themeOledDefaultsKey)
        let savedSchemeRaw = UserDefaults.standard.string(forKey: Self.themeSchemeDefaultsKey) ?? ""
        let isRetiredSkin = Self.legacySkinMap[savedSchemeRaw] != nil
        let normalizedSchemeInit = Self.normalizeSkinId(savedSchemeRaw)
        let savedBgHex: String?
        if isRetiredSkin || (savedTheme == "auto" && !savedOled) {
            savedBgHex = nil
        } else if let persistedBg = UserDefaults.standard.string(forKey: Self.themeBgHexDefaultsKey), !persistedBg.isEmpty {
            savedBgHex = persistedBg
        } else if let pair = Self.skinDefaultBgHexMap[normalizedSchemeInit] {
            savedBgHex = (savedTheme == "light") ? pair.light : pair.dark
        } else {
            savedBgHex = nil
        }
        if savedOled || savedTheme == "dark" {
            self.colorScheme = .dark
        } else if savedTheme == "light" {
            self.colorScheme = .light
        } else {
            self.colorScheme = nil
        }
        let resolvedBg = savedOled ? UIColor.black : Self.uiColor(fromHex: savedBgHex)
        self.canvasBgUIColor = resolvedBg
        self.canvasBgColor = resolvedBg.map { Color($0) }
        let savedAccentHex = (isRetiredSkin || (savedTheme == "auto" && !savedOled)) ? nil : UserDefaults.standard.string(forKey: Self.themeAccentHexDefaultsKey)
        self.accentColor = Self.uiColor(fromHex: savedAccentHex).map { Color($0) }
        if let storedTheme = UserDefaults.standard.string(forKey: Self.themeDefaultsKey)?.lowercased(),
           ["dark", "light", "auto"].contains(storedTheme) {
            self.activeThemeMode = storedTheme
        } else {
            self.activeThemeMode = "auto"
        }
        self.isOledEnabled = savedOled
        self.isPrivacyEnabled = HaoziWidgetSnapshotStore.isPrivacyMaskEnabled()
        self.activeSkinId = normalizedSchemeInit
        if isRetiredSkin {
            UserDefaults.standard.set(normalizedSchemeInit, forKey: Self.themeSchemeDefaultsKey)
        }


        let delegate = SafeRedirectDelegate()
        let pool = Self.makeSessionPool(delegate: delegate)
        self.realtimeDelegateQueue = pool.realtimeQueue
        self.batchDelegateQueue = pool.batchQueue
        self.sessionDelegate = delegate
        self.realtimeSession = pool.realtimeSession
        self.batchSession = pool.batchSession

        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        let newDir = appSupport.appendingPathComponent("HaoziData", isDirectory: true)
        if (try? Self.ensureDataDirectory(at: newDir)) != nil {
            self.dataDirVerified.set(true)
        }
        self.dataDir = newDir

        let legacyDir = fm.urls(for: .documentDirectory, in: .userDomainMask).first?
            .appendingPathComponent("HaoziData", isDirectory: true)

        // Synchronously load configured LAN allowlist before init completes to prevent cold-start SSRF_BLOCKED
        if let settingsURL = Self.fileURL(in: newDir, for: "settings"),
           let rawSettings = try? String(contentsOf: settingsURL, encoding: .utf8) {
            let urls = Self.extractConfiguredLanUrls(fromSettingsJSON: rawSettings)
            delegate.setConfiguredLanUrls(pcServerUrl: urls.pcServerUrl, radarUrl: urls.radarUrl)
        } else if let legacyDir = legacyDir,
                  let legacySettingsURL = Self.fileURL(in: legacyDir, for: "settings"),
                  let rawLegacySettings = try? String(contentsOf: legacySettingsURL, encoding: .utf8) {
            let urls = Self.extractConfiguredLanUrls(fromSettingsJSON: rawLegacySettings)
            delegate.setConfiguredLanUrls(pcServerUrl: urls.pcServerUrl, radarUrl: urls.radarUrl)
        }

        super.init()

        // v23.0.0: OS 级网络切换自愈（Wi-Fi <-> 5G / 弱网恢复时立即清理僵尸连接池并通知行情中枢）
        netPathMonitor.pathUpdateHandler = { [weak self] path in
            let statusStr: String = (path.status == .satisfied) ? "satisfied" : (path.status == .requiresConnection ? "requires_connection" : "unsatisfied")
            let iface: String
            if path.usesInterfaceType(.wifi) { iface = "wifi" }
            else if path.usesInterfaceType(.cellular) { iface = "cellular" }
            else if path.usesInterfaceType(.wiredEthernet) { iface = "ethernet" }
            else { iface = "other" }
            let sig = "\(statusStr)|\(iface)|\(path.isExpensive ? 1 : 0)"
            Task { @MainActor [weak self] in
                self?.handleNetworkPathChanged(status: statusStr, interfaceType: iface, signature: sig)
            }
        }
        netPathMonitor.start(queue: netPathQueue)

        if UNUserNotificationCenter.current().delegate == nil {
            UNUserNotificationCenter.current().delegate = self
        }

        let observer = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.notifyMemoryWarning()
            }
        }
        memoryWarningObserverBox.set(observer)

        let resignObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self = self else { return }
                let bgGuard = self.resignBgTaskGuard
                let idBox = ResignBackgroundTaskIDBox()
                let bgID = UIApplication.shared.beginBackgroundTask(withName: "HaoziResignFlush") {
                    bgGuard.end(expectedID: idBox.get())
                }
                idBox.set(bgID)
                bgGuard.replace(with: bgID)
                self.flushStorage {
                    bgGuard.end(expectedID: bgID)
                }
            }
        }
        willResignActiveObserverBox.set(resignObserver)

        let termObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.willTerminateNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.flushStorageSync(timeoutSeconds: 1.5)
            }
        }
        willTerminateObserverBox.set(termObserver)

        let contentSizeObserver = NotificationCenter.default.addObserver(
            forName: UIContentSizeCategory.didChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.syncDynamicTypeScale()
            }
        }
        contentSizeCategoryObserverBox.set(contentSizeObserver)

        // Queue lossless migration, async LAN settings load, cold-start storage byte count, and stale share cleanup
        let bytesCache = self.storageBytesCache
        storageQueue.async {
            if let legacyDir = legacyDir {
                Self.migrateLegacyDataIfNeeded(from: legacyDir, to: newDir)
            }
            bytesCache.set(Self.computeTotalStorageBytes(in: newDir))
            if let settingsURL = Self.fileURL(in: newDir, for: "settings"),
               let rawSettings = try? String(contentsOf: settingsURL, encoding: .utf8) {
                let urls = Self.extractConfiguredLanUrls(fromSettingsJSON: rawSettings)
                delegate.setConfiguredLanUrls(pcServerUrl: urls.pcServerUrl, radarUrl: urls.radarUrl)
                Self.syncPrivacyMaskIfRelevant(forKey: "settings", rawValue: rawSettings)
                Self.syncColorModeIfRelevant(forKey: "settings", rawValue: rawSettings)
            }
            for prefKey in ["haozi_v960_privacy_mask", "managed_prefs", "ios_ui_prefs", "hz_color", "color_mode", "colorMode", "haozi_color_mode"] {
                if let pURL = Self.fileURL(in: newDir, for: prefKey),
                   let rawPref = try? String(contentsOf: pURL, encoding: .utf8) {
                    Self.syncPrivacyMaskIfRelevant(forKey: prefKey, rawValue: rawPref)
                    Self.syncColorModeIfRelevant(forKey: prefKey, rawValue: rawPref)
                }
            }
            let syncedPrivacy = HaoziWidgetSnapshotStore.isPrivacyMaskEnabled()
            Task { @MainActor [weak self] in
                guard let self = self else { return }
                if self.isPrivacyEnabled != syncedPrivacy {
                    self.isPrivacyEnabled = syncedPrivacy
                }
            }
        }
        shareQueue.async {
            Self.cleanupOldShareDirectories()
        }
    }

    // [DO_NOT_DELETE] 桥接销毁时必须释放全部观察者、生物识别上下文、NWPathMonitor、Bonjour 浏览器与 URLSession
    deinit {
        memoryWarningObserverBox.clear()
        willResignActiveObserverBox.clear()
        willTerminateObserverBox.clear()
        contentSizeCategoryObserverBox.clear()
        activeLAContextBox.invalidateCurrent()
        resignBgTaskGuard.end()
        netPathMonitor.cancel()
        activeBrowsers.cancelAll()
        realtimeSession.invalidateAndCancel()
        batchSession.invalidateAndCancel()
        realtimeDelegateQueue.cancelAllOperations()
        batchDelegateQueue.cancelAllOperations()
    }

    private func pushNetworkStateToWebView(status: String, interfaceType: String, isWifi: Bool, becameWifi: Bool, isInitial: Bool) {
        guard let wv = webView else { return }
        let wifiStr = isWifi ? "true" : "false"
        let becameStr = becameWifi ? "true" : "false"
        let initStr = isInitial ? "true" : "false"
        let js = "(function(){var info={status:'\(status)',interfaceType:'\(interfaceType)',isWifi:\(wifiStr),becameWifi:\(becameStr),isInitial:\(initStr),ts:Date.now()};window.__hzNetState=info;try{window.dispatchEvent(new CustomEvent('haozi:network-changed',{detail:info}));}catch(_){}if(!\(initStr)&&window.__hzOnNetworkPathChanged){try{window.__hzOnNetworkPathChanged(info);}catch(_){}}})(); true;"
        wv.evaluateJavaScript(js, completionHandler: nil)
    }

    private func handleNetworkPathChanged(status: String, interfaceType: String, signature: String) {
        let prev = lastNetPathSignature
        let prevWasWifi = currentNetIsWifi
        let isWifi = (status == "satisfied" && interfaceType == "wifi")
        let becameWifi = isWifi && !prevWasWifi
        lastNetPathSignature = signature
        currentNetStatus = status
        currentNetInterface = interfaceType
        currentNetIsWifi = isWifi
        if prev.isEmpty {
            pushNetworkStateToWebView(status: status, interfaceType: interfaceType, isWifi: isWifi, becameWifi: isWifi, isInitial: true)
            return
        }
        guard prev != signature else { return }
        // [TROUBLESHOOTING] 清理僵尸 Keep-Alive TCP/TLS 套接字，防止切网后挂起等待 6~10s 超时
        realtimeSession.flush {}
        batchSession.flush {}
        pushNetworkStateToWebView(status: status, interfaceType: interfaceType, isWifi: isWifi, becameWifi: becameWifi, isInitial: false)
    }

    private func notifyMemoryWarning() {
        URLCache.shared.removeAllCachedResponses()
        guard let wv = webView else { return }
        wv.evaluateJavaScript("window.__haoziOnMemoryWarning && window.__haoziOnMemoryWarning(); true;", completionHandler: nil)
    }

    private static func defaultCanvasBackgroundColor(for scheme: ColorScheme?) -> UIColor {
        let lightBg = UIColor(red: 243.0 / 255.0, green: 245.0 / 255.0, blue: 249.0 / 255.0, alpha: 1.0) // #F3F5F9
        let darkBg = UIColor(red: 7.0 / 255.0, green: 9.0 / 255.0, blue: 14.0 / 255.0, alpha: 1.0)       // #07090E
        switch scheme {
        case .light: return lightBg
        case .dark: return darkBg
        case .none:
            return UIColor { traits in
                traits.userInterfaceStyle == .light ? lightBg : darkBg
            }
        @unknown default: return darkBg
        }
    }

    private func applyWebViewInterfaceStyle() {
        guard let wv = webView else { return }
        let targetStyle: UIUserInterfaceStyle
        switch colorScheme {
        case .light: targetStyle = .light
        case .dark: targetStyle = .dark
        case .none: targetStyle = .unspecified
        @unknown default: targetStyle = .unspecified
        }
        if wv.overrideUserInterfaceStyle != targetStyle {
            wv.overrideUserInterfaceStyle = targetStyle
        }
        let bg = canvasBgUIColor ?? Self.defaultCanvasBackgroundColor(for: colorScheme)
        if wv.backgroundColor != bg {
            wv.backgroundColor = bg
        }
        if wv.scrollView.backgroundColor != bg {
            wv.scrollView.backgroundColor = bg
        }
    }

    /// Maps iOS Dynamic Type preferredContentSizeCategory to a smooth CSS scale factor for `--v1020-font-scale`.
    private nonisolated static func dynamicTypeScale(for category: UIContentSizeCategory) -> Double {
        switch category {
        case .extraSmall, .small:
            return 0.92
        case .medium:
            return 0.96
        case .large:
            return 1.00
        case .extraLarge:
            return 1.06
        case .extraExtraLarge:
            return 1.12
        case .extraExtraExtraLarge:
            return 1.18
        case .accessibilityMedium:
            return 1.24
        case .accessibilityLarge:
            return 1.26
        case .accessibilityExtraLarge:
            return 1.28
        case .accessibilityExtraExtraLarge:
            return 1.29
        case .accessibilityExtraExtraExtraLarge:
            return 1.30
        default:
            return 1.00
        }
    }

    func syncDynamicTypeScale() {
        guard let wv = webView else { return }
        let scale = Self.dynamicTypeScale(for: UIApplication.shared.preferredContentSizeCategory)
        let scaleStr = String(format: "%.2f", scale)
        let js = "try { if (document && document.documentElement && document.documentElement.style) { document.documentElement.style.setProperty('--v1020-font-scale', '\(scaleStr)'); } } catch (_) {} true;"
        wv.evaluateJavaScript(js, completionHandler: nil)
    }

    func setWebViewReady(_ ready: Bool) {
        if isWebViewReady == ready { return }
        isWebViewReady = ready
        if ready {
            if !lastNetPathSignature.isEmpty { pushNetworkStateToWebView(status: currentNetStatus, interfaceType: currentNetInterface, isWifi: currentNetIsWifi, becameWifi: false, isInitial: true) }
            webView?.evaluateJavaScript(
                "try { document.documentElement.classList.add('hz-native-chrome'); window.__haoziNativeChrome = true; if (window.__haoziNativeUI && window.__haoziNativeUI.pushState) window.__haoziNativeUI.pushState(); } catch (_) {} true;",
                completionHandler: nil
            )
            syncDynamicTypeScale()
            if let queuedURL = HaoziDeepLinkRouter.consumePendingURL() {
                handleIncomingURL(queuedURL)
            } else {
                flushPendingDeepLinkIfNeeded()
            }
        } else {
            isWebSheetOpen = false
            isLandscapeMode = false
            deepLinkFlushTask?.cancel()
            deepLinkFlushTask = nil
            inFlightDeepLinkURL = nil
            if HaoziAppDelegate.orientationLock == .landscape {
                resetOrientationLockToDefault(forcePortrait: true)
            }
        }
    }

    func handleIncomingURL(_ url: URL) {
        guard url.scheme?.lowercased() == "haozi" else { return }
        let rawStr = url.absoluteString
        guard rawStr.utf8.count <= Self.maxDeepLinkBytes else { return }
        guard let host = url.host?.lowercased(), !host.isEmpty else { return }
        if host == "app" { return }
        guard Self.allowedDeepLinkHosts.contains(host) else { return }
        if host == "island-refresh" {
            Task { @MainActor in
                await HaoziLiveActivityManager.refreshActiveIslandQuotesNow(advanceIndex: false)
            }
            return
        }
        if host == "island-next" {
            Task { @MainActor in
                _ = await HaoziLiveActivityManager.advanceActiveIndexIfMulti()
            }
            return
        }
        deepLinkFlushTask?.cancel()
        deepLinkFlushTask = nil
        pendingDeepLinkURL = rawStr
        if isWebViewReady {
            flushPendingDeepLinkIfNeeded()
        }
    }

    func flushPendingDeepLinkIfNeeded(retryCount: Int = 0) {
        deepLinkFlushTask?.cancel()
        deepLinkFlushTask = nil
        guard isWebViewReady, let rawUrl = pendingDeepLinkURL, let wv = webView else { return }
        if inFlightDeepLinkURL != nil { return }
        inFlightDeepLinkURL = rawUrl
        let reqGen = generation
        let handleResult: @MainActor @Sendable (Bool) -> Void = { [weak self] handled in
            guard let self = self, self.generation == reqGen else { return }
            if self.inFlightDeepLinkURL == rawUrl {
                self.inFlightDeepLinkURL = nil
            }
            if self.pendingDeepLinkURL != rawUrl {
                if self.pendingDeepLinkURL != nil {
                    self.flushPendingDeepLinkIfNeeded(retryCount: 0)
                }
                return
            }
            if handled {
                self.pendingDeepLinkURL = nil
                self.deepLinkFlushTask?.cancel()
                self.deepLinkFlushTask = nil
            } else if retryCount < 12 {
                self.deepLinkFlushTask?.cancel()
                self.deepLinkFlushTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 300_000_000)
                    guard !Task.isCancelled, let self = self, self.generation == reqGen, self.pendingDeepLinkURL == rawUrl else { return }
                    self.flushPendingDeepLinkIfNeeded(retryCount: retryCount + 1)
                }
            } else {
                self.pendingDeepLinkURL = nil
                self.deepLinkFlushTask?.cancel()
                self.deepLinkFlushTask = nil
            }
        }
        if #available(iOS 16.0, *) {
            let body = "if (typeof window.__haoziHandleDeepLink === 'function') { return Boolean(window.__haoziHandleDeepLink(url)); } return false;"
            wv.callAsyncJavaScript(body, arguments: ["url": rawUrl], in: nil, in: .page) { result in
                let handled: Bool
                if case .success(let val) = result, (val as? Bool) == true {
                    handled = true
                } else {
                    handled = false
                }
                Task { @MainActor in
                    handleResult(handled)
                }
            }
        } else {
            let urlJson = Self.safeJSONLiteral(["url": rawUrl])
            let js = "(function(p){ if (typeof window.__haoziHandleDeepLink === 'function') { return Boolean(window.__haoziHandleDeepLink(p.url)); } return false; })(\(urlJson));"
            wv.evaluateJavaScript(js) { val, _ in
                let handled = (val as? Bool) == true
                Task { @MainActor in
                    handleResult(handled)
                }
            }
        }
    }

    /// Automatically sync iOS Home Screen App Icon with Light/Dark/Auto theme.
    /// - "auto": resets to primary `AppIcon` (iOS 18 native Light/Dark appearance).
    /// - "light": switches to `AppIconLight`.
    /// - "dark": switches to `AppIconDark`.
    private var pendingAppIconTheme: String?

    private func applyAppIcon(forTheme theme: String) {
        let app = UIApplication.shared
        guard app.supportsAlternateIcons else { return }
        guard app.applicationState == .active else {
            pendingAppIconTheme = theme
            return
        }
        pendingAppIconTheme = nil
        let targetName: String?
        switch theme {
        case "light":
            targetName = "AppIconLight"
        case "dark":
            targetName = "AppIconDark"
        default:
            targetName = nil
        }
        if app.alternateIconName == targetName { return }
        app.setAlternateIconName(targetName) { error in
            if let error = error {
                #if DEBUG
                print("[HaoziAppIcon] setAlternateIconName(\(targetName ?? "primary")) skipped: \(error.localizedDescription)")
                #endif
            }
        }
    }

    func attach(webView: WKWebView) {
        self.webView = webView
        applyWebViewInterfaceStyle()
        if !lastNetPathSignature.isEmpty {
            pushNetworkStateToWebView(status: currentNetStatus, interfaceType: currentNetInterface, isWifi: currentNetIsWifi, becameWifi: currentNetIsWifi, isInitial: true)
        }
    }

    func detach(webView: WKWebView) {
        if self.webView === webView {
            self.webView = nil
        }
    }

    func requestManualReload() {
        onReloadRequested?()
    }

    func stopWebViewLoading() {
        webView?.stopLoading()
    }

    func cancelAllTasks() {
        generation &+= 1
        for (_, entry) in activeTasks {
            sessionDelegate.cancelStreamTask(session: entry.session, taskIdentifier: entry.task.taskIdentifier)
            entry.task.cancel()
        }
        activeTasks.removeAll()
        for (_, yTask) in activeYahooTasks {
            yTask.cancel()
        }
        activeYahooTasks.removeAll()
        pendingBatchFetches.removeAll()
        pendingRealtimeFetches.removeAll()
        deepLinkFlushTask?.cancel()
        deepLinkFlushTask = nil
        inFlightDeepLinkURL = nil
        let hadPendingOrientationRestore = (orientationRestoreTask != nil)
        orientationRestoreTask?.cancel()
        orientationRestoreTask = nil
        if hadPendingOrientationRestore && HaoziAppDelegate.orientationLock == .portrait {
            resetOrientationLockToDefault(forcePortrait: false)
        }
        nativeToastTask?.cancel()
        nativeToastTask = nil
        activeLAContextBox.invalidateCurrent()
        activeBrowsers.cancelAll()
        pendingNotifyAuthWaiters.removeAll()
        inFlightSignalIds.removeAll()
        isRequestingNotifyAuth = false
    }

    func recoverPendingReloadIfNeeded() {
        _ = onWillNotifyForeground?()
    }

    func replayPendingAppIconIfNeeded(allowRetry: Bool = true) {
        guard let pending = pendingAppIconTheme else { return }
        if UIApplication.shared.applicationState != .active {
            if allowRetry {
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    self?.replayPendingAppIconIfNeeded(allowRetry: false)
                }
            }
            return
        }
        pendingAppIconTheme = nil
        applyAppIcon(forTheme: pending)
    }

    func notifySystemDialogDismissed() {
        let path = netPathMonitor.currentPath
        let status: String
        switch path.status {
        case .satisfied: status = "satisfied"
        case .requiresConnection: status = "requiresConnection"
        default: status = "unsatisfied"
        }
        let iface: String
        if path.usesInterfaceType(.wifi) { iface = "wifi" }
        else if path.usesInterfaceType(.wiredEthernet) { iface = "ethernet" }
        else if path.usesInterfaceType(.cellular) { iface = "cellular" }
        else { iface = "other" }
        let isWifi = (status == "satisfied" && (iface == "wifi" || iface == "ethernet"))
        let prevWasWifi = currentNetIsWifi
        currentNetStatus = status
        currentNetInterface = iface
        currentNetIsWifi = isWifi
        let becameWifi = isWifi && !prevWasWifi
        if status == "satisfied" {
            realtimeSession.flush {}
            batchSession.flush {}
        }
        pushNetworkStateToWebView(status: status, interfaceType: iface, isWifi: isWifi, becameWifi: becameWifi, isInitial: false)
        guard let wv = webView, isWebViewReady, !wv.isLoading else { return }
        let wifiStr = isWifi ? "true" : "false"
        let js = "try { window.dispatchEvent(new CustomEvent('haozi:app-became-active', { detail: { fromSystemDialog: true, status: '\(status)', interfaceType: '\(iface)', isWifi: \(wifiStr), ts: Date.now() } })); } catch (_) {} true;"
        wv.evaluateJavaScript(js, completionHandler: nil)
    }

    func notifyForeground() {
        lifecycleGeneration &+= 1
        let fgGen = lifecycleGeneration
        replayPendingAppIconIfNeeded()
        if onWillNotifyForeground?() == true {
            return
        }
        guard let wv = webView, isWebViewReady, !wv.isLoading else { return }
        if wv.url?.scheme?.lowercased() != "haozi" {
            onForegroundRecoveryNeeded?()
            return
        }
        let healthProbe = "Boolean(document.getElementById('appRoot') && document.body && document.body.children.length > 0);"
        wv.evaluateJavaScript(healthProbe) { [weak self] result, error in
            let domAlive = (error == nil) && ((result as? Bool) == true)
            Task { @MainActor [weak self] in
                guard let self = self, self.lifecycleGeneration == fgGen else { return }
                if !domAlive {
                    self.onForegroundRecoveryNeeded?()
                } else {
                    self.syncDynamicTypeScale()
                    let nowDate = Date()
                    let cnToday = Self.currentCnDateString()
                    let awaySec = max(0, Int(round(nowDate.timeIntervalSince(self.lastBackgroundAt ?? nowDate))))
                    let crossedDay = (self.lastBackgroundCnDate != nil && self.lastBackgroundCnDate != cnToday)
                    self.lastBackgroundAt = nil
                    self.lastBackgroundCnDate = cnToday
                    let resumeScript = "try { if (typeof window.__haoziOnForeground === 'function') window.__haoziOnForeground(); window.dispatchEvent(new CustomEvent('hz:foreground-resume', { detail: { awaySeconds: \(awaySec), crossedDay: \(crossedDay ? "true" : "false"), cnDate: '\(cnToday)' } })); } catch (_) {} true;"
                    self.webView?.evaluateJavaScript(resumeScript, completionHandler: nil)
                }
            }
        }
    }

    private final class TimeoutTaskBox: @unchecked Sendable {
        private let lock = NSLock()
        private var task: Task<Void, Never>?

        func set(_ newTask: Task<Void, Never>?) {
            lock.lock()
            task = newTask
            lock.unlock()
        }

        func cancel() {
            lock.lock()
            let t = task
            task = nil
            lock.unlock()
            t?.cancel()
        }
    }

    func notifyBackground(completion: (@MainActor @Sendable () -> Void)? = nil) {
        lastBackgroundAt = Date()
        lastBackgroundCnDate = Self.currentCnDateString()
        lifecycleGeneration &+= 1
        let bgGen = lifecycleGeneration
        guard let wv = webView else {
            completion?()
            return
        }
        let finishFlag = OneShotFlag()
        let timeoutBox = TimeoutTaskBox()
        let finishOnce: @MainActor @Sendable () -> Void = {
            guard finishFlag.claim() else { return }
            timeoutBox.cancel()
            completion?()
        }
        timeoutBox.set(Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
            finishOnce()
        })
        let flushScript = """
        try {
            if (typeof window.__haoziFlushPendingWrites === 'function') {
                await Promise.resolve(window.__haoziFlushPendingWrites());
            }
        } catch (_) {}
        return true;
        """
        let onBackgroundScript = "try { if (document.hidden && typeof window.__haoziOnBackground === 'function') window.__haoziOnBackground(); } catch (_) {} true;"
        if #available(iOS 15.0, *) {
            wv.callAsyncJavaScript(flushScript, arguments: [:], in: nil, in: .page) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self = self, self.lifecycleGeneration == bgGen, let currentWV = self.webView else {
                        finishOnce()
                        return
                    }
                    currentWV.evaluateJavaScript(onBackgroundScript) { _, _ in
                        Task { @MainActor in
                            finishOnce()
                        }
                    }
                }
            }
        } else {
            wv.evaluateJavaScript("try { if (typeof window.__haoziFlushPendingWrites === 'function') window.__haoziFlushPendingWrites(); } catch (_) {} true;") { [weak self] _, _ in
                Task { @MainActor [weak self] in
                    guard let self = self, self.lifecycleGeneration == bgGen, let currentWV = self.webView else {
                        finishOnce()
                        return
                    }
                    currentWV.evaluateJavaScript(onBackgroundScript) { _, _ in
                        Task { @MainActor in
                            finishOnce()
                        }
                    }
                }
            }
        }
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
            Task { @MainActor [weak self] in
                self?.handleIncomingURL(url)
            }
        }
        completionHandler()
    }

    // [DO_NOT_DELETE] WKWebView JS->Swift 唯一安全入口：强制校验 isMainFrame 与 haozi://app 来源，阻断第三方页面越权调用
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              message.frameInfo.securityOrigin.protocol == "haozi",
              message.frameInfo.securityOrigin.host == "app",
              message.name == "haoziNative",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }
        let callId = (body["callId"] as? Int) ?? (body["callId"] as? NSNumber)?.intValue ?? 0
        let payload = body["payload"] as? [String: Any] ?? [:]

        switch action {
        case "httpFetch":
            handleHttpFetch(callId: callId, payload: payload)
        case "yahooQuote":
            handleYahooQuote(callId: callId, payload: payload)
        case "httpCancel":
            handleHttpCancel(payload: payload)
        case "storageGet":
            handleStorageGet(callId: callId, payload: payload)
        case "storageSet":
            handleStorageSet(callId: callId, payload: payload)
        case "storageRemove":
            handleStorageRemove(callId: callId, payload: payload)
        case "notify":
            handleNotify(callId: callId, payload: payload)
        case "haptic":
            handleHaptic(payload: payload)
        case "setTheme":
            let rawTheme = (payload["theme"] as? String ?? "auto").lowercased()
            let rawScheme = (payload["scheme"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let scheme = rawScheme.isEmpty ? "" : Self.normalizeSkinId(rawScheme)
            let oled = (payload["oled"] as? Bool) ?? false
            let rawBgHex = (payload["bgHex"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawAccentHex = (payload["accentHex"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let persistedTheme: String
            if rawTheme == "dark" || rawTheme == "light" || rawTheme == "auto" {
                persistedTheme = rawTheme
            } else {
                persistedTheme = "auto"
            }
            let effectiveTheme: String
            let targetScheme: ColorScheme?
            if oled || persistedTheme == "dark" {
                effectiveTheme = "dark"
                targetScheme = .dark
            } else if persistedTheme == "light" {
                effectiveTheme = "light"
                targetScheme = .light
            } else {
                effectiveTheme = "auto"
                targetScheme = nil
            }
            var webStyleChanged = false
            if colorScheme != targetScheme {
                colorScheme = targetScheme
                webStyleChanged = true
            }
            let effectiveBgHex = oled ? "#000000" : rawBgHex
            let parsedBg = oled ? UIColor.black : Self.uiColor(fromHex: effectiveBgHex)
            if canvasBgUIColor != parsedBg {
                canvasBgUIColor = parsedBg
                webStyleChanged = true
            }
            let parsedBgColor = parsedBg.map { Color($0) }
            if canvasBgColor != parsedBgColor {
                canvasBgColor = parsedBgColor
            }
            canvasBgResolvedScheme = parsedBg == nil ? nil : (targetScheme ?? lastObservedSystemColorScheme)
            if activeThemeMode != persistedTheme {
                activeThemeMode = persistedTheme
            }
            if let parsedAccent = Self.uiColor(fromHex: rawAccentHex) {
                let nextAccent = Color(parsedAccent)
                if accentColor != nextAccent {
                    accentColor = nextAccent
                }
                if let aHex = rawAccentHex, !aHex.isEmpty,
                   UserDefaults.standard.string(forKey: Self.themeAccentHexDefaultsKey) != aHex {
                    UserDefaults.standard.set(aHex, forKey: Self.themeAccentHexDefaultsKey)
                }
            } else if rawAccentHex != nil {
                if accentColor != nil {
                    accentColor = nil
                }
                if UserDefaults.standard.object(forKey: Self.themeAccentHexDefaultsKey) != nil {
                    UserDefaults.standard.removeObject(forKey: Self.themeAccentHexDefaultsKey)
                }
            }
            if UserDefaults.standard.string(forKey: Self.themeDefaultsKey) != persistedTheme {
                UserDefaults.standard.set(persistedTheme, forKey: Self.themeDefaultsKey)
            }
            if !scheme.isEmpty, UserDefaults.standard.string(forKey: Self.themeSchemeDefaultsKey) != scheme {
                UserDefaults.standard.set(scheme, forKey: Self.themeSchemeDefaultsKey)
            }
            if let hex = effectiveBgHex, !hex.isEmpty {
                if UserDefaults.standard.string(forKey: Self.themeBgHexDefaultsKey) != hex {
                    UserDefaults.standard.set(hex, forKey: Self.themeBgHexDefaultsKey)
                }
            } else if UserDefaults.standard.object(forKey: Self.themeBgHexDefaultsKey) != nil {
                UserDefaults.standard.removeObject(forKey: Self.themeBgHexDefaultsKey)
            }
            if UserDefaults.standard.object(forKey: Self.themeOledDefaultsKey) == nil
                || UserDefaults.standard.bool(forKey: Self.themeOledDefaultsKey) != oled {
                UserDefaults.standard.set(oled, forKey: Self.themeOledDefaultsKey)
            }
            if activeThemeMode != persistedTheme {
                activeThemeMode = persistedTheme
            }
            if isOledEnabled != oled {
                isOledEnabled = oled
            }
            if !scheme.isEmpty && activeSkinId != scheme {
                activeSkinId = scheme
            }
            if webStyleChanged {
                applyWebViewInterfaceStyle()
            }
            applyAppIcon(forTheme: effectiveTheme)
            resolve(callId: callId, result: ["ok": true, "theme": persistedTheme, "effectiveTheme": effectiveTheme, "scheme": scheme, "oled": oled])
        case "shareFile":
            handleShareFile(callId: callId, payload: payload)
        case "biometricAuth":
            handleBiometricAuth(callId: callId, payload: payload)
        case "discoverLanPeers":
            handleDiscoverLanPeers(callId: callId, payload: payload)
        case "syncNativeChrome":
            handleSyncNativeChrome(callId: callId, payload: payload)
        case "tabDoubleTapFeedback":
            let tab = (payload["tab"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let kind = (payload["kind"] as? String ?? "top").trimmingCharacters(in: .whitespacesAndNewlines)
            let label = (payload["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            triggerTabDoubleTapFeedback(tab: tab, kind: kind, label: label)
            resolve(callId: callId, result: ["ok": true])
        case "setOrientation":
            handleSetOrientation(callId: callId, payload: payload)
        case "syncWidgetSnapshot":
            handleSyncWidgetSnapshot(callId: callId, payload: payload)
        case "startLiveActivity":
            let reqGen = generation
            let activeIndexParam: Int? = (payload["activeIndex"] != nil && !(payload["activeIndex"] is NSNull))
                ? Self.safeInt(from: payload["activeIndex"], default: 0, min: 0, max: 10)
                : nil
            if let rawItems = payload["items"] as? [[String: Any]] {
                let items = Self.parseIslandStockItems(from: rawItems)
                let isClosed = !HaoziBackgroundStopRefresh.isAnyTrackedMarketOpen(secids: items.map(\.secid))
                Task { @MainActor [weak self] in
                    let res = await HaoziLiveActivityManager.startOrUpdateMulti(
                        items: items,
                        isMarketClosed: isClosed,
                        activeIndex: activeIndexParam
                    )
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: res)
                }
            } else {
                let secid = (payload["secid"] as? String) ?? ""
                let name = (payload["name"] as? String) ?? ""
                let price = Self.safeDouble(from: payload["price"], default: 0)
                let changePct = Self.safeDouble(from: payload["changePct"], default: 0)
                let stopPrice = Self.safeDouble(from: payload["stopPrice"], default: 0)
                let hasExplicitBuffer = (payload["bufferPct"] != nil && !(payload["bufferPct"] is NSNull))
                let bufferPct: Double = hasExplicitBuffer
                    ? Self.safeDouble(from: payload["bufferPct"], default: 0)
                    : ((stopPrice > 0 && price > 0) ? ((price - stopPrice) / price) * 100.0 : 0)
                let replaceExisting = Self.safeBool(from: payload["replaceExisting"], default: true)
                let signalAction = ((payload["signalAction"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let signalLabel = ((payload["signalLabel"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let targetPrice = Self.safeDouble(from: payload["targetPrice"], default: 0)
                Task { @MainActor [weak self] in
                    let res = await HaoziLiveActivityManager.startOrUpdate(
                        secid: secid,
                        name: name,
                        price: price,
                        changePct: changePct,
                        stopPrice: stopPrice,
                        bufferPct: bufferPct,
                        replaceExisting: replaceExisting,
                        signalAction: signalAction,
                        signalLabel: signalLabel,
                        targetPrice: targetPrice
                    )
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: res)
                }
            }
        case "updateLiveActivity":
            let reqGen = generation
            let activeIndexParam: Int? = (payload["activeIndex"] != nil && !(payload["activeIndex"] is NSNull))
                ? Self.safeInt(from: payload["activeIndex"], default: 0, min: 0, max: 10)
                : nil
            if let rawItems = payload["items"] as? [[String: Any]] {
                let items = Self.parseIslandStockItems(from: rawItems)
                let isClosed = !HaoziBackgroundStopRefresh.isAnyTrackedMarketOpen(secids: items.map(\.secid))
                Task { @MainActor [weak self] in
                    let res = await HaoziLiveActivityManager.updateIfActiveMulti(
                        items: items,
                        isMarketClosed: isClosed,
                        activeIndex: activeIndexParam
                    )
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: res)
                }
            } else {
                let secid = (payload["secid"] as? String) ?? ""
                let price = Self.safeDouble(from: payload["price"], default: 0)
                let changePct = Self.safeDouble(from: payload["changePct"], default: 0)
                let stopPrice: Double? = (payload["stopPrice"] != nil && !(payload["stopPrice"] is NSNull))
                    ? Self.safeDouble(from: payload["stopPrice"], default: 0)
                    : nil
                let bufferPct: Double? = (payload["bufferPct"] != nil && !(payload["bufferPct"] is NSNull))
                    ? Self.safeDouble(from: payload["bufferPct"], default: 0)
                    : nil
                let signalAction = (payload["signalAction"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let signalLabel = (payload["signalLabel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let targetPrice: Double? = (payload["targetPrice"] != nil && !(payload["targetPrice"] is NSNull))
                    ? Self.safeDouble(from: payload["targetPrice"], default: 0)
                    : nil
                Task { @MainActor [weak self] in
                    let res = await HaoziLiveActivityManager.updateIfActive(
                        secid: secid,
                        price: price,
                        changePct: changePct,
                        stopPrice: stopPrice,
                        bufferPct: bufferPct,
                        signalAction: signalAction,
                        signalLabel: signalLabel,
                        targetPrice: targetPrice
                    )
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: res)
                }
            }
        case "getLiveActivityStatus":
            let res = HaoziLiveActivityManager.currentStatus()
            resolve(callId: callId, result: res)
        case "nextLiveActivityStock":
            let reqGen = generation
            Task { @MainActor [weak self] in
                let res = await HaoziLiveActivityManager.advanceActiveIndexIfMulti()
                guard let self = self, self.generation == reqGen else { return }
                self.resolve(callId: callId, result: res)
            }
        case "endLiveActivity":
            let reqGen = generation
            let targetSecid = ((payload["secid"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            Task { @MainActor [weak self] in
                let res: [String: Any]
                if !targetSecid.isEmpty {
                    res = await HaoziLiveActivityManager.removeStock(secid: targetSecid)
                } else {
                    res = await HaoziLiveActivityManager.endAllActivities()
                }
                guard let self = self, self.generation == reqGen else { return }
                self.resolve(callId: callId, result: res)
            }
        case "openAppSettings":
            let reqGen = generation
            guard let settingsURL = URL(string: UIApplication.openSettingsURLString) else {
                resolve(callId: callId, result: ["ok": false, "error": "无法打开系统设置"])
                break
            }
            UIApplication.shared.open(settingsURL, options: [:]) { [weak self] opened in
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: ["ok": opened])
                }
            }
        case "scheduleBgRefresh":
            let bgEnabled = Self.safeBool(from: payload["enabled"], default: true)
            UserDefaults.standard.set(bgEnabled, forKey: "haozi_bg_monitor_enabled")
            HaoziSharedPrefs.groupDefaults?.set(bgEnabled, forKey: "haozi_bg_monitor_enabled")
            if !bgEnabled {
                HaoziBackgroundStopRefresh.cancelAll()
                resolve(callId: callId, result: ["ok": true, "enabled": false])
            } else {
                HaoziBackgroundStopRefresh.ensureNotificationAuthIfNeeded()
                switch HaoziBackgroundStopRefresh.scheduleNext() {
                case .success:
                    resolve(callId: callId, result: ["ok": true, "enabled": true])
                case .failure:
                    resolve(callId: callId, result: ["ok": false, "enabled": false, "error": "预约后台止损提醒失败，请在系统设置中开启后台 App 刷新"])
                }
            }
        case "flushHttpPool":
            realtimeSession.flush {}
            batchSession.flush {}
            resolve(callId: callId, result: ["ok": true])
        case "appInfo":
            let info: [String: Any] = [
                "platform": "ios",
                "model": UIDevice.current.model,
                "systemName": UIDevice.current.systemName,
                "systemVersion": UIDevice.current.systemVersion,
                "appVersion": "\(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "31.0.0")-iOS"
            ]
            resolve(callId: callId, result: info)
        default:
            resolve(callId: callId, result: ["__bridgeError": "暂不支持该原生操作"])
        }
    }

    private func handleNotify(callId: Int, payload: [String: Any]) {
        let content = UNMutableNotificationContent()
        let urgent = (payload["urgent"] as? Bool) ?? false
        let isPrivacy = HaoziWidgetSnapshotStore.isPrivacyMaskEnabled()
        if isPrivacy {
            content.title = urgent ? "🚨 浩子搞钱助手 · 高危风控提醒" : "浩子搞钱助手 · 盘中风控提醒"
            content.body = "隐私模式已开启 · 检测到持仓触发风控提醒，请打开 App 查看"
        } else {
            content.title = payload["title"] as? String ?? "浩子搞钱助手"
            content.body = payload["body"] as? String ?? ""
        }
        content.sound = .default
        if urgent, #available(iOS 15.0, *) {
            content.interruptionLevel = .active
        }
        let rawId = (payload["identifier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let isSignalId = rawId.hasPrefix("hz_sig_")
        let dedupePrefsKey = "haozi_v1980_delivered_sig_ids"
        let nowEpoch = Date().timeIntervalSince1970
        if isSignalId {
            if inFlightSignalIds.contains(rawId) {
                resolve(callId: callId, result: ["ok": true, "deduped": true])
                return
            }
            let defaults = HaoziSharedPrefs.sharedDefaults()
            var delivered = (defaults.dictionary(forKey: dedupePrefsKey) as? [String: Double]) ?? [:]
            delivered = delivered.filter { (nowEpoch - $0.value) < 7 * 86400 }
            if delivered[rawId] != nil {
                resolve(callId: callId, result: ["ok": true, "deduped": true])
                return
            }
            inFlightSignalIds.insert(rawId)
        }
        let reqIdentifier = rawId.isEmpty ? UUID().uuidString : rawId
        let req = UNNotificationRequest(identifier: reqIdentifier, content: content, trigger: nil)
        let reqGen = generation
        let center = UNUserNotificationCenter.current()

        let deliver: @Sendable () -> Void = { [weak self] in
            center.add(req) { [weak self] error in
                let hasErr = (error != nil)
                Task { @MainActor [weak self] in
                    if !hasErr && isSignalId {
                        let defaults = HaoziSharedPrefs.sharedDefaults()
                        var delivered = (defaults.dictionary(forKey: dedupePrefsKey) as? [String: Double]) ?? [:]
                        let ts = Date().timeIntervalSince1970
                        delivered = delivered.filter { (ts - $0.value) < 7 * 86400 }
                        delivered[rawId] = ts
                        defaults.set(delivered, forKey: dedupePrefsKey)
                    }
                    guard let self = self else { return }
                    if isSignalId { self.inFlightSignalIds.remove(rawId) }
                    guard self.generation == reqGen else { return }
                    if hasErr {
                        self.resolve(callId: callId, result: ["__bridgeError": "发送系统通知失败，请检查通知权限"])
                    } else {
                        self.resolve(callId: callId, result: ["ok": true])
                    }
                }
            }
        }

        center.getNotificationSettings { [weak self] settings in
            switch settings.authorizationStatus {
            case .denied:
                Task { @MainActor [weak self] in
                    guard let self = self else { return }
                    if isSignalId { self.inFlightSignalIds.remove(rawId) }
                    guard self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: ["ok": false, "denied": true, "error": "系统通知权限已关闭，请在 iOS 设置中开启"])
                }
            case .notDetermined:
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    self.pendingNotifyAuthWaiters.append { [weak self] granted, errMsg in
                        guard let self = self else { return }
                        if !granted && isSignalId { self.inFlightSignalIds.remove(rawId) }
                        guard self.generation == reqGen else { return }
                        if granted {
                            deliver()
                        } else {
                            self.resolve(callId: callId, result: ["ok": false, "denied": (errMsg == nil), "error": errMsg ?? "未授予系统通知权限"])
                        }
                    }
                    guard !self.isRequestingNotifyAuth else { return }
                    self.isRequestingNotifyAuth = true
                    let authGen = self.generation
                    center.requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] granted, error in
                        let errMsg: String? = (error != nil) ? "申请系统通知权限失败，请在系统设置中手动开启" : nil
                        Task { @MainActor [weak self] in
                            guard let self = self, self.generation == authGen else { return }
                            self.isRequestingNotifyAuth = false
                            let waiters = self.pendingNotifyAuthWaiters
                            self.pendingNotifyAuthWaiters.removeAll()
                            for waiter in waiters {
                                waiter(granted, errMsg)
                            }
                        }
                    }
                }
            default:
                deliver()
            }
        }
    }

    func triggerLightHaptic() {
        lightImpactGen.prepare()
        lightImpactGen.impactOccurred()
    }

    func triggerMediumHaptic() {
        mediumImpactGen.prepare()
        mediumImpactGen.impactOccurred()
    }

    func triggerSelectionHaptic() {
        selectionGen.prepare()
        selectionGen.selectionChanged()
    }

    private func handleHaptic(payload: [String: Any]) {
        let style = (payload["style"] as? String ?? "light").lowercased()
        switch style {
        case "rigid":
            rigidImpactGen.prepare()
            rigidImpactGen.impactOccurred(intensity: 0.88)
        case "soft":
            softImpactGen.prepare()
            softImpactGen.impactOccurred(intensity: 0.82)
        case "confirm":
            rigidImpactGen.prepare()
            rigidImpactGen.impactOccurred(intensity: 0.78)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.055) { [weak self] in
                self?.mediumImpactGen.prepare()
                self?.mediumImpactGen.impactOccurred(intensity: 0.96)
            }
        case "medium":
            mediumImpactGen.prepare()
            mediumImpactGen.impactOccurred(intensity: 0.90)
        case "heavy":
            heavyImpactGen.prepare()
            heavyImpactGen.impactOccurred(intensity: 1.0)
        case "success":
            notificationGen.prepare()
            notificationGen.notificationOccurred(.success)
        case "warning":
            notificationGen.prepare()
            notificationGen.notificationOccurred(.warning)
        case "error":
            notificationGen.prepare()
            notificationGen.notificationOccurred(.error)
        case "selection":
            rigidImpactGen.prepare()
            rigidImpactGen.impactOccurred(intensity: 0.62)
        default:
            lightImpactGen.prepare()
            lightImpactGen.impactOccurred(intensity: 0.78)
        }
    }

    func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let targetScene = scenes.first { $0.activationState == .foregroundActive }
            ?? scenes.first { $0.activationState == .foregroundInactive }
        let window = targetScene?.windows.first(where: { $0.isKeyWindow })
            ?? targetScene?.windows.first(where: { !$0.isHidden && $0.rootViewController != nil })
        guard var vc = window?.rootViewController else {
            return nil
        }
        while let presented = vc.presentedViewController, !presented.isBeingDismissed {
            vc = presented
        }
        return vc
    }

    private nonisolated static func safeJSONLiteral(_ obj: [String: Any]) -> String {
        guard JSONSerialization.isValidJSONObject(obj),
              let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
              let str = String(data: data, encoding: .utf8) else {
            return "{\"__bridgeError\":\"数据整理失败，请稍后重试\"}"
        }
        return str
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }

    func resolve(callId: Int, result: [String: Any]) {
        guard callId > 0, let wv = webView else { return }
        let payloadDict: [String: Any]
        if JSONSerialization.isValidJSONObject(result) {
            payloadDict = result
        } else {
            payloadDict = ["__bridgeError": "数据整理失败，请稍后重试"]
        }

        let reqGen = generation
        if #available(iOS 16.0, *) {
            let body = "window.__haoziResolve && window.__haoziResolve(callId, payload); return true;"
            wv.callAsyncJavaScript(
                body,
                arguments: ["callId": callId, "payload": payloadDict],
                in: nil,
                in: .page
            ) { [weak self, weak wv] evalResult in
                if case .failure = evalResult {
                    let errMsg = "原生数据回传失败，请稍后重试"
                    Task { @MainActor [weak self, weak wv] in
                        guard let self = self, self.generation == reqGen, let wv = wv else { return }
                        let fallbackBody = "window.__haoziResolve && window.__haoziResolve(callId, { __bridgeError: errMsg }); return true;"
                        wv.callAsyncJavaScript(
                            fallbackBody,
                            arguments: ["callId": callId, "errMsg": errMsg],
                            in: nil,
                            in: .page,
                            completionHandler: nil
                        )
                    }
                }
            }
        } else {
            let jsonStr = Self.safeJSONLiteral(payloadDict)
            let js = "window.__haoziResolve && window.__haoziResolve(\(callId), \(jsonStr)); true;"
            wv.evaluateJavaScript(js) { [weak self, weak wv] _, error in
                if error != nil {
                    let errJson = Self.safeJSONLiteral(["__bridgeError": "原生数据回传失败，请稍后重试"])
                    Task { @MainActor [weak self, weak wv] in
                        guard let self = self, self.generation == reqGen, let wv = wv else { return }
                        let fallbackJs = "window.__haoziResolve && window.__haoziResolve(\(callId), \(errJson)); true;"
                        wv.evaluateJavaScript(fallbackJs, completionHandler: nil)
                    }
                }
            }
        }
    }

    private nonisolated static func safeBool(from raw: Any?, default def: Bool) -> Bool {
        if let b = raw as? Bool { return b }
        if let n = raw as? NSNumber { return n.boolValue }
        if let s = raw as? String {
            let low = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if ["1", "true", "yes", "on"].contains(low) { return true }
            if ["0", "false", "no", "off"].contains(low) { return false }
        }
        return def
    }

    private nonisolated static func parseIslandStockItems(from rawItems: [[String: Any]]) -> [HaoziIslandStockItem] {
        var parsed: [HaoziIslandStockItem] = []
        for entry in rawItems {
            let secid = ((entry["secid"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let name = ((entry["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let price = safeDouble(from: entry["price"], default: 0)
            guard !secid.isEmpty, price.isFinite, price > 0 else { continue }
            let changePct = safeDouble(from: entry["changePct"], default: 0)
            let stopPrice = safeDouble(from: entry["stopPrice"], default: 0)
            let safeStop = stopPrice > 0 ? stopPrice : 0
            let rawBuf = entry["bufferPct"]
            let bufferPct: Double
            if safeStop > 0 && price > 0 {
                bufferPct = ((price - safeStop) / price) * 100.0
            } else if rawBuf != nil && !(rawBuf is NSNull) {
                bufferPct = safeDouble(from: rawBuf, default: 0)
            } else {
                bufferPct = 0
            }
            let signalAction = ((entry["signalAction"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let signalLabel = ((entry["signalLabel"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let targetPrice = safeDouble(from: entry["targetPrice"], default: 0)
            parsed.append(HaoziIslandStockItem(
                secid: secid,
                name: name.isEmpty ? secid : name,
                price: price,
                changePct: changePct,
                stopPrice: safeStop,
                bufferPct: bufferPct,
                signalAction: signalAction,
                signalLabel: signalLabel,
                targetPrice: targetPrice > 0 ? targetPrice : 0
            ))
            if parsed.count >= HaoziLiveActivityManager.maxCount { break }
        }
        return parsed
    }

    private nonisolated static func safeDouble(from raw: Any?, default def: Double) -> Double {
        let val: Double?
        if let d = raw as? Double {
            val = d
        } else if let i = raw as? Int {
            val = Double(i)
        } else if let n = raw as? NSNumber {
            val = n.doubleValue
        } else if let s = raw as? String {
            val = Double(s.trimmingCharacters(in: .whitespacesAndNewlines))
        } else {
            val = nil
        }
        guard let v = val, v.isFinite else { return def }
        return v
    }

    nonisolated static func safeInt(
        from raw: Any?,
        default def: Int,
        min lo: Int = Int.min,
        max hi: Int = Int.max
    ) -> Int {
        let clampedDef = Swift.min(Swift.max(def, lo), hi)
        if let i = raw as? Int {
            return Swift.min(Swift.max(i, lo), hi)
        }
        let d = safeDouble(from: raw, default: Double(clampedDef))
        guard d.isFinite, d >= Double(Int.min), d < Double(Int.max) else {
            return clampedDef
        }
        let rounded = Int(d.rounded())
        return Swift.min(Swift.max(rounded, lo), hi)
    }

    // MARK: - v13.5.0 Wave 1 (I6): Native FaceID / TouchID / OpticID Biometric Auth
    private nonisolated static func friendlyLAError(_ err: Error?) -> String {
        guard let nsErr = err as NSError? else { return "身份验证已取消" }
        if nsErr.domain == LAError.errorDomain, let code = LAError.Code(rawValue: nsErr.code) {
            switch code {
            case .userCancel, .appCancel, .systemCancel:
                return "已取消身份验证"
            case .authenticationFailed:
                return "身份验证未通过，请重试"
            case .biometryNotAvailable:
                return "当前设备不支持面容 ID 或触控 ID"
            case .biometryNotEnrolled:
                return "尚未设置面容 ID 或触控 ID，请先在系统设置中开启"
            case .biometryLockout:
                return "验证失败次数过多，请先输入锁屏密码解锁"
            case .passcodeNotSet:
                return "设备尚未设置锁屏密码，请先在系统设置中开启"
            default:
                return "身份验证失败，请稍后重试"
            }
        }
        return "身份验证未通过，请稍后重试"
    }

    struct BiometricAuthOutcome: Sendable {
        let ok: Bool
        let biometryType: String
        let errorMessage: String
        let isUserCancelled: Bool
    }

    private nonisolated static func isLACancelledError(_ err: Error?) -> Bool {
        guard let nsErr = err as NSError?,
              nsErr.domain == LAError.errorDomain,
              let code = LAError.Code(rawValue: nsErr.code) else {
            return false
        }
        return code == .userCancel || code == .appCancel || code == .systemCancel
    }

    func cancelActiveBiometricAuth() {
        activeLAContextBox.invalidateCurrent()
    }

    func authenticateDeviceOwner(
        reason: String,
        completion: @escaping @MainActor (BiometricAuthOutcome) -> Void
    ) {
        guard UIApplication.shared.applicationState == .active else {
            completion(BiometricAuthOutcome(
                ok: false,
                biometryType: "passcode",
                errorMessage: "请在应用处于前台时进行身份验证",
                isUserCancelled: false
            ))
            return
        }
        let trimmedReason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let prompt = trimmedReason.isEmpty ? "验证身份以查看浩子搞钱助手账本资产" : trimmedReason
        let ctx = LAContext()
        guard let bioToken = activeLAContextBox.tryAcquire(ctx) else {
            completion(BiometricAuthOutcome(
                ok: false,
                biometryType: "passcode",
                errorMessage: "身份验证正在进行中，请稍候",
                isUserCancelled: false
            ))
            return
        }
        var authErr: NSError?
        let canEval = ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authErr)
        let bioType: String
        if #available(iOS 17.0, *), ctx.biometryType == .opticID {
            bioType = "opticID"
        } else {
            switch ctx.biometryType {
            case .faceID: bioType = "faceID"
            case .touchID: bioType = "touchID"
            default: bioType = "passcode"
            }
        }
        guard canEval else {
            activeLAContextBox.release(token: bioToken)
            let msg = authErr != nil ? Self.friendlyLAError(authErr) : "设备未启用面容 ID、触控 ID 或锁屏密码"
            completion(BiometricAuthOutcome(
                ok: false,
                biometryType: bioType,
                errorMessage: msg,
                isUserCancelled: false
            ))
            return
        }
        let boxRef = self.activeLAContextBox
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: prompt) { [weak self] success, err in
            boxRef.release(token: bioToken)
            let cancelled = !success && Self.isLACancelledError(err)
            let errMsg = success ? "" : Self.friendlyLAError(err)
            Task { @MainActor [weak self] in
                guard self != nil else { return }
                completion(BiometricAuthOutcome(
                    ok: success,
                    biometryType: bioType,
                    errorMessage: errMsg,
                    isUserCancelled: cancelled
                ))
            }
        }
    }

    private func handleBiometricAuth(callId: Int, payload: [String: Any]) {
        let trimmedReason = (payload["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let prompt = (trimmedReason?.isEmpty == false ? trimmedReason : nil) ?? "验证身份以查看浩子搞钱助手账本资产"
        let reqGen = generation
        authenticateDeviceOwner(reason: prompt) { [weak self] outcome in
            guard let self = self, self.generation == reqGen else { return }
            self.resolve(callId: callId, result: [
                "ok": outcome.ok,
                "biometryType": outcome.biometryType,
                "error": outcome.errorMessage
            ])
        }
    }

    // MARK: - v13.5.0 Wave 3 (I5): Native Landscape / Portrait Chart Orientation Lock
    private func activeWindowSceneForOrientation() -> UIWindowScene? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first { $0.activationState == .foregroundActive }
            ?? scenes.first { $0.activationState == .foregroundInactive }
            ?? scenes.first
    }

    func resetOrientationLockToDefault(forcePortrait: Bool) {
        orientationToken &+= 1
        orientationRestoreTask?.cancel()
        orientationRestoreTask = nil
        isLandscapeMode = false
        HaoziAppDelegate.orientationLock = .allButUpsideDown
        let activeScene = activeWindowSceneForOrientation()
        activeScene?.windows.forEach { $0.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations() }
        if forcePortrait, let scene = activeScene {
            if #available(iOS 16.0, *) {
                let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: .portrait)
                scene.requestGeometryUpdate(prefs) { _ in }
            }
        }
    }
    private func handleSetOrientation(callId: Int, payload: [String: Any]) {
        let mode = (payload["mode"] as? String ?? "auto").lowercased()
        let reqGen = generation
        orientationToken &+= 1
        let myToken = orientationToken
        orientationRestoreTask?.cancel()
        orientationRestoreTask = nil

        Task { @MainActor [weak self] in
            guard let self = self, self.generation == reqGen, self.orientationToken == myToken else { return }
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            let activeScene = scenes.first { $0.activationState == .foregroundActive }
                ?? scenes.first { $0.activationState == .foregroundInactive }
                ?? scenes.first

            switch mode {
            case "landscape":
                self.isLandscapeMode = true
                HaoziAppDelegate.orientationLock = .landscape
                activeScene?.windows.forEach { $0.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations() }
                if let scene = activeScene {
                    let targetMask: UIInterfaceOrientationMask = (scene.interfaceOrientation == .landscapeLeft) ? .landscapeLeft : .landscapeRight
                    let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: targetMask)
                    scene.requestGeometryUpdate(prefs) { _ in }
                }
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 450_000_000)
                    guard let self = self, self.generation == reqGen, self.orientationToken == myToken else { return }
                    self.webView?.evaluateJavaScript("window.dispatchEvent(new Event('resize'));", completionHandler: nil)
                }
            case "portrait":
                self.isLandscapeMode = false
                HaoziAppDelegate.orientationLock = .portrait
                activeScene?.windows.forEach { $0.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations() }
                if let scene = activeScene {
                    let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: .portrait)
                    scene.requestGeometryUpdate(prefs) { _ in }
                }
            default:
                self.isLandscapeMode = false
                HaoziAppDelegate.orientationLock = .portrait
                activeScene?.windows.forEach { $0.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations() }
                if let scene = activeScene {
                    let prefs = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: .portrait)
                    scene.requestGeometryUpdate(prefs) { _ in }
                }
                self.orientationRestoreTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 550_000_000)
                    guard !Task.isCancelled,
                          let self = self,
                          self.generation == reqGen,
                          self.orientationToken == myToken,
                          HaoziAppDelegate.orientationLock == .portrait else { return }
                    self.orientationRestoreTask = nil
                    HaoziAppDelegate.orientationLock = .allButUpsideDown
                    activeScene?.windows.forEach { $0.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations() }
                }
            }
            self.resolve(callId: callId, result: ["ok": true, "mode": mode])
        }
    }


    // MARK: - v18.5.0 Native SwiftUI Chrome Bidirectional Channel
    private nonisolated static func safeJSONStringLiteral(_ value: String) -> String {
        guard let data = try? JSONEncoder().encode(value),
              let str = String(data: data, encoding: .utf8) else {
            return "\"\""
        }
        return str
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }

    private func handleSyncNativeChrome(callId: Int, payload: [String: Any]) {
        if let rawTab = (payload["tab"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           ["pool", "quote", "monitor"].contains(rawTab),
           activeTab != rawTab {
            activeTab = rawTab
        }
        if payload["landscape"] != nil && !(payload["landscape"] is NSNull) {
            let landscape = Self.safeBool(from: payload["landscape"], default: isLandscapeMode)
            if isLandscapeMode != landscape {
                isLandscapeMode = landscape
            }
        }
        if payload["sheetOpen"] != nil && !(payload["sheetOpen"] is NSNull) {
            let sheetOpen = Self.safeBool(from: payload["sheetOpen"], default: isWebSheetOpen)
            if isWebSheetOpen != sheetOpen {
                isWebSheetOpen = sheetOpen
            }
        }
        if let rawSkin = (payload["skin"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawSkin.isEmpty {
            let normSkin = Self.normalizeSkinId(rawSkin)
            if activeSkinId != normSkin {
                activeSkinId = normSkin
            }
        }
        if let rawTheme = (payload["theme"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           ["dark", "light", "auto"].contains(rawTheme),
           activeThemeMode != rawTheme {
            activeThemeMode = rawTheme
        }
        if payload["oled"] != nil && !(payload["oled"] is NSNull) {
            let oled = Self.safeBool(from: payload["oled"], default: isOledEnabled)
            if isOledEnabled != oled {
                isOledEnabled = oled
            }
        }
        if payload["privacy"] != nil && !(payload["privacy"] is NSNull) {
            let privacy = Self.safeBool(from: payload["privacy"], default: isPrivacyEnabled)
            if isPrivacyEnabled != privacy {
                isPrivacyEnabled = privacy
            }
            HaoziWidgetSnapshotStore.savePrivacyMask(privacy)
        }
        resolve(callId: callId, result: ["ok": true])
    }

    func selectNativeTab(_ tab: String) {
        let normalized = tab.trimmingCharacters(in: .whitespacesAndNewlines)
        guard ["pool", "quote", "monitor"].contains(normalized) else { return }
        triggerSelectionHaptic()
        if activeTab != normalized {
            activeTab = normalized
        }
        let tabLiteral = Self.safeJSONStringLiteral(normalized)
        let js = "try { window.__haoziNativeUI && window.__haoziNativeUI.selectTab(\(tabLiteral)); } catch (_) {} true;"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func selectStockFromNative(_ queryOrSecid: String) {
        let trimmed = queryOrSecid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if activeTab != "quote" {
            activeTab = "quote"
        }
        let queryLiteral = Self.safeJSONStringLiteral(trimmed)
        let js = "try { window.__haoziNativeUI && window.__haoziNativeUI.searchOrOpen(\(queryLiteral)); } catch (_) {} true;"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func applyNativeAppearance(
        skin: String? = nil,
        theme: String? = nil,
        oled: Bool? = nil,
        privacy: Bool? = nil
    ) {
        var payload: [String: Any] = [:]
        var webStyleChanged = false
        if let rawSkin = skin?.trimmingCharacters(in: .whitespacesAndNewlines), !rawSkin.isEmpty {
            let normSkin = Self.normalizeSkinId(rawSkin)
            if activeSkinId != normSkin {
                activeSkinId = normSkin
            }
            payload["skin"] = normSkin
        }
        if let rawTheme = theme?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           ["dark", "light", "auto"].contains(rawTheme) {
            if activeThemeMode != rawTheme {
                activeThemeMode = rawTheme
            }
            if rawTheme == "light" && oled == nil && isOledEnabled {
                isOledEnabled = false
                payload["oled"] = false
            }
            payload["theme"] = rawTheme
            let targetScheme: ColorScheme?
            if isOledEnabled || rawTheme == "dark" {
                targetScheme = .dark
            } else if rawTheme == "light" {
                targetScheme = .light
            } else {
                targetScheme = nil
            }
            if colorScheme != targetScheme {
                colorScheme = targetScheme
                webStyleChanged = true
            }
            if isOledEnabled && targetScheme == .dark {
                if canvasBgUIColor != .black {
                    canvasBgUIColor = .black
                    webStyleChanged = true
                }
                if canvasBgColor != .black {
                    canvasBgColor = .black
                }
                canvasBgResolvedScheme = .dark
            } else if let explicitScheme = targetScheme {
                let defaultBg = Self.defaultCanvasBackgroundColor(for: explicitScheme)
                if canvasBgUIColor != defaultBg {
                    canvasBgUIColor = defaultBg
                    webStyleChanged = true
                }
                let defaultBgColor = Color(defaultBg)
                if canvasBgColor != defaultBgColor {
                    canvasBgColor = defaultBgColor
                }
                canvasBgResolvedScheme = explicitScheme
            } else {
                if canvasBgUIColor != nil {
                    canvasBgUIColor = nil
                    webStyleChanged = true
                }
                if canvasBgColor != nil {
                    canvasBgColor = nil
                }
                canvasBgResolvedScheme = nil
            }
        }
        if let oled = oled {
            if isOledEnabled != oled {
                isOledEnabled = oled
            }
            payload["oled"] = oled
            let targetScheme: ColorScheme?
            if oled {
                targetScheme = .dark
                if canvasBgUIColor != .black {
                    canvasBgUIColor = .black
                    webStyleChanged = true
                }
                if canvasBgColor != .black {
                    canvasBgColor = .black
                }
                canvasBgResolvedScheme = .dark
            } else {
                if activeThemeMode == "light" {
                    targetScheme = .light
                } else if activeThemeMode == "dark" {
                    targetScheme = .dark
                } else {
                    targetScheme = nil
                }
                let nextBg: UIColor? = (targetScheme == nil) ? nil : Self.defaultCanvasBackgroundColor(for: targetScheme)
                if canvasBgUIColor != nextBg {
                    canvasBgUIColor = nextBg
                    webStyleChanged = true
                }
                let nextBgColor = nextBg.map { Color($0) }
                if canvasBgColor != nextBgColor {
                    canvasBgColor = nextBgColor
                }
                canvasBgResolvedScheme = targetScheme
            }
            if colorScheme != targetScheme {
                colorScheme = targetScheme
                webStyleChanged = true
            }
        }
        if webStyleChanged {
            applyWebViewInterfaceStyle()
        }
        if let privacy = privacy {
            if isPrivacyEnabled != privacy {
                isPrivacyEnabled = privacy
            }
            HaoziWidgetSnapshotStore.savePrivacyMask(privacy)
            payload["privacy"] = privacy
        }
        guard !payload.isEmpty else { return }
        let jsonStr = Self.safeJSONLiteral(payload)
        let js = "try { window.__haoziNativeUI && window.__haoziNativeUI.applyAppearance(\(jsonStr)); } catch (_) {} true;"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func isCanvasBgValid(for effectiveScheme: ColorScheme) -> Bool {
        guard canvasBgColor != nil else { return false }
        if isOledEnabled && effectiveScheme == .dark {
            return true
        }
        if let resolved = canvasBgResolvedScheme, resolved != effectiveScheme {
            return false
        }
        return true
    }

    func handleSystemColorSchemeChange(_ newScheme: ColorScheme) {
        let previous = lastObservedSystemColorScheme
        lastObservedSystemColorScheme = newScheme
        guard previous != nil, previous != newScheme else { return }
        guard colorScheme == nil, !isOledEnabled else { return }
        if canvasBgUIColor != nil || canvasBgColor != nil {
            canvasBgUIColor = nil
            canvasBgColor = nil
            canvasBgResolvedScheme = nil
            if UserDefaults.standard.object(forKey: Self.themeBgHexDefaultsKey) != nil {
                UserDefaults.standard.removeObject(forKey: Self.themeBgHexDefaultsKey)
            }
            applyWebViewInterfaceStyle()
        }
    }

    func triggerNativeRefresh() {
        triggerMediumHaptic()
        let js = "try { window.__haoziNativeUI && window.__haoziNativeUI.refreshCurrent(); } catch (_) {} true;"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func openNativeIslandManager() {
        triggerLightHaptic()
        let js = "try { window.__haoziNativeUI && window.__haoziNativeUI.openIslandSheet(); } catch (_) {} true;"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    func triggerTabDoubleTapFeedback(tab: String, kind: String, label: String) {
        let targetTab = ["pool", "quote", "monitor"].contains(tab) ? tab : activeTab
        tabPulseResetTask?.cancel()
        tabDoubleTapPulseKind = (kind == "switch") ? "switch" : "top"
        tabDoubleTapPulseId = targetTab
        tabDoubleTapPulseSeq &+= 1
        if !label.isEmpty {
            showNativeToast(label, durationSeconds: 1.15)
        }
        tabPulseResetTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 260_000_000)
            guard !Task.isCancelled, let self = self else { return }
            self.tabDoubleTapPulseId = ""
            self.tabPulseResetTask = nil
        }
    }

    func showNativeToast(_ text: String, durationSeconds: Double = 1.8) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        nativeToastTask?.cancel()
        nativeToastText = trimmed
        let ns = UInt64(max(0.6, durationSeconds) * 1_000_000_000.0)
        nativeToastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: ns)
            guard !Task.isCancelled, let self = self else { return }
            if self.nativeToastText == trimmed {
                self.nativeToastText = nil
            }
            self.nativeToastTask = nil
        }
    }
}
