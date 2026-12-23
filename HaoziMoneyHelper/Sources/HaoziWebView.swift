// =============================================================================
// @MODULE: HaoziWebView (WKWebView 生命周期封装、haozi:// 离线资源协议与崩溃自愈熔断器)
// @RESPONSIBILITY: 注册 WeakScriptMessageHandler 打破循环引用、通过 HaoziBundleSchemeHandler 以 haozi://app/ 协议零拷贝(mappedIfSafe)托管 WebAssets、提供 WKUIDelegate 一次性弹窗守卫及 WebContent 进程被杀后的 30s/2 次熔断自愈。
// @DO_NOT_DELETE: 严禁直接向 WKUserContentController 注册强引用 bridge（必须经 WeakScriptMessageHandler 转发并在 dismantleUIView 中 removeScriptMessageHandler）；严禁移除 resolvedWebRootPrefix 符号链接防穿越校验与 OneShotCompletion 防崩溃守卫。
// @TROUBLESHOOTING: 若出现白屏或 WebAssets 404，检查 Bundle.main 中 WebAssets 目录是否完整打包；若频繁提示内存紧张中断，检查 webViewWebContentProcessDidTerminate 30s 内 2 次自动重载熔断是否触发。
// =============================================================================

import SwiftUI
import WebKit

/// Weak forwarding proxy so WKUserContentController never retains the bridge strongly.
@MainActor
// [DO_NOT_DELETE] 弱引用消息转发代理：彻底打破 WKUserContentController -> HaoziNativeBridge 循环引用导致的内存泄漏
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// Non-isolated Sendable lock-guarded registry tracking stopped WKURLSchemeTasks
/// so HaoziBundleSchemeHandler avoids MainActor isolation errors on background queues in Swift 6.
private final class SchemeTaskStopRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var stoppedTokens: Set<UInt64> = []

    func markStopped(_ token: UInt64) {
        lock.lock()
        stoppedTokens.insert(token)
        lock.unlock()
    }

    func isStopped(_ token: UInt64) -> Bool {
        lock.lock()
        let stopped = stoppedTokens.contains(token)
        lock.unlock()
        return stopped
    }

    func clear(_ token: UInt64) {
        lock.lock()
        stoppedTokens.remove(token)
        lock.unlock()
    }

    func consume(_ token: UInt64) -> Bool {
        lock.lock()
        let wasStopped = (stoppedTokens.remove(token) != nil)
        lock.unlock()
        return wasStopped
    }
}

/// Serves bundled WebAssets via custom scheme `haozi://app/...` on a background queue
/// with strict host & symlink-resolved path-prefix boundary, `mappedIfSafe` reads,
/// monotonic UInt64 tokens (eliminating ObjectIdentifier ABA races), and Swift 6 isolation.
@MainActor
final class HaoziBundleSchemeHandler: NSObject, WKURLSchemeHandler {
    private let resolvedWebRootURL: URL?
    private let resolvedWebRootPrefix: String
    private let ioQueue = DispatchQueue(label: "com.haozi.moneyhelper.bundleScheme", qos: .userInitiated, attributes: .concurrent)
    private let stopRegistry = SchemeTaskStopRegistry()
    private var nextToken: UInt64 = 0
    private var activeTasks: [UInt64: WKURLSchemeTask] = [:]
    private var taskTokens: [ObjectIdentifier: UInt64] = [:]

    override init() {
        if let rawRoot = Bundle.main.url(forResource: "WebAssets", withExtension: nil) {
            let resolved = rawRoot.resolvingSymlinksInPath().standardizedFileURL
            self.resolvedWebRootURL = resolved
            let rootPath = resolved.path
            self.resolvedWebRootPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"
        } else {
            self.resolvedWebRootURL = nil
            self.resolvedWebRootPrefix = ""
        }
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              url.host?.lowercased() == "app",
              let resolvedRoot = resolvedWebRootURL else {
            urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
            return
        }

        let trimmedPath = String(url.path.drop(while: { $0 == "/" }))
        let relPath = trimmedPath.isEmpty ? "index.html" : trimmedPath
        let isHead = (urlSchemeTask.request.httpMethod?.uppercased() == "HEAD")
        nextToken &+= 1
        let token = nextToken
        let objID = ObjectIdentifier(urlSchemeTask)
        let registry = self.stopRegistry
        let rootPrefix = self.resolvedWebRootPrefix

        if let prevToken = taskTokens[objID] {
            activeTasks.removeValue(forKey: prevToken)
            registry.markStopped(prevToken)
        }
        activeTasks[token] = urlSchemeTask
        taskTokens[objID] = token

        ioQueue.async { [weak self] in
            if registry.isStopped(token) {
                registry.clear(token)
                Task { @MainActor [weak self] in
                    guard let self = self else { return }
                    if let task = self.activeTasks.removeValue(forKey: token) {
                        let oid = ObjectIdentifier(task)
                        if self.taskTokens[oid] == token {
                            self.taskTokens.removeValue(forKey: oid)
                        }
                    }
                }
                return
            }

            let fileURL = resolvedRoot.appendingPathComponent(relPath).resolvingSymlinksInPath().standardizedFileURL
            // [DO_NOT_DELETE] 符号链接解析后的根目录前缀校验，防止 ../ 路径穿越读取 App 沙盒外文件
            let isInsideRoot = fileURL.path.hasPrefix(rootPrefix)
            let normalizedRelPath = isInsideRoot ? String(fileURL.path.dropFirst(rootPrefix.count)) : ""
            let isVendor = normalizedRelPath.hasPrefix("vendor/")
            let ext = fileURL.pathExtension.lowercased()

            let fileData: Data?
            if isInsideRoot {
                fileData = try? Data(contentsOf: fileURL, options: .mappedIfSafe)
            } else {
                fileData = nil
            }

            let mime = Self.mimeType(for: ext)
            let cacheControl: String
            if isVendor {
                cacheControl = "public, max-age=31536000, immutable"
            } else {
                cacheControl = "no-cache"
            }

            Task { @MainActor [weak self] in
                guard let self = self else {
                    registry.clear(token)
                    return
                }
                let task = self.activeTasks[token]
                defer {
                    if let t = self.activeTasks.removeValue(forKey: token) {
                        let oid = ObjectIdentifier(t)
                        if self.taskTokens[oid] == token {
                            self.taskTokens.removeValue(forKey: oid)
                        }
                    }
                    registry.clear(token)
                }
                if registry.isStopped(token) {
                    return
                }
                guard let urlSchemeTask = task else { return }

                guard let data = fileData else {
                    let notFoundBody = Data("Not Found".utf8)
                    if let response = HTTPURLResponse(
                        url: url,
                        statusCode: 404,
                        httpVersion: "HTTP/1.1",
                        headerFields: [
                            "Content-Type": "text/plain; charset=utf-8",
                            "Content-Length": String(notFoundBody.count),
                            "Cache-Control": "no-store"
                        ]
                    ) {
                        urlSchemeTask.didReceive(response)
                        if !isHead && !registry.isStopped(token) {
                            urlSchemeTask.didReceive(notFoundBody)
                        }
                        if !registry.isStopped(token) {
                            urlSchemeTask.didFinish()
                        }
                    } else if !registry.isStopped(token) {
                        urlSchemeTask.didFailWithError(URLError(.fileDoesNotExist))
                    }
                    return
                }

                guard let response = HTTPURLResponse(
                    url: url,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: [
                        "Content-Type": mime,
                        "Content-Length": String(data.count),
                        "Cache-Control": cacheControl
                    ]
                ) else {
                    if !registry.isStopped(token) {
                        urlSchemeTask.didFailWithError(URLError(.badURL))
                    }
                    return
                }
                urlSchemeTask.didReceive(response)
                if !isHead && !registry.isStopped(token) {
                    urlSchemeTask.didReceive(data)
                }
                if !registry.isStopped(token) {
                    urlSchemeTask.didFinish()
                }
            }
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let objID = ObjectIdentifier(urlSchemeTask)
        if let token = taskTokens.removeValue(forKey: objID) {
            activeTasks.removeValue(forKey: token)
            stopRegistry.markStopped(token)
        }
    }

    private nonisolated static func mimeType(for ext: String) -> String {
        switch ext {
        case "html", "htm": return "text/html; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "svg": return "image/svg+xml"
        case "ico": return "image/x-icon"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "ttf": return "font/ttf"
        case "otf": return "font/otf"
        case "wasm": return "application/wasm"
        case "txt": return "text/plain; charset=utf-8"
        case "csv": return "text/csv; charset=utf-8"
        default: return "application/octet-stream"
        }
    }
}

/// Guarantees WKUIDelegate JS panel completionHandlers are invoked exactly once on the main thread,
/// even if presentation fails, the view reloads/dismantles, or the alert is deallocated off-main.
private final class MainActorClosureBox<T: Sendable>: @unchecked Sendable {
    let run: @MainActor (T) -> Void
    init(_ run: @escaping @MainActor (T) -> Void) { self.run = run }
}

private final class OneShotCompletion<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var handlerBox: MainActorClosureBox<T>?
    private let fallback: T

    init(fallback: T, handler: @escaping @MainActor (T) -> Void) {
        self.fallback = fallback
        self.handlerBox = MainActorClosureBox(handler)
    }

    func call(_ value: T) {
        lock.lock()
        let box = handlerBox
        handlerBox = nil
        lock.unlock()
        guard let box = box else { return }
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                box.run(value)
            }
        } else {
            Task { @MainActor in
                box.run(value)
            }
        }
    }

    func cancelWithFallback() {
        call(fallback)
    }

    deinit {
        cancelWithFallback()
    }
}

/// Thread-safe holder for pending alert dismissers so Coordinator.deinit remains Swift 6 safe.
private final class PendingAlertStore: @unchecked Sendable {
    private let lock = NSLock()
    private var dismissers: [UUID: @MainActor @Sendable () -> Void] = [:]

    func set(_ id: UUID, dismisser: @escaping @MainActor @Sendable () -> Void) {
        lock.lock()
        dismissers[id] = dismisser
        lock.unlock()
    }

    func remove(_ id: UUID) {
        lock.lock()
        dismissers.removeValue(forKey: id)
        lock.unlock()
    }

    func dismissAll() {
        lock.lock()
        let list = Array(dismissers.values)
        dismissers.removeAll()
        lock.unlock()
        guard !list.isEmpty else { return }
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                for fn in list { fn() }
            }
        } else {
            Task { @MainActor in
                for fn in list { fn() }
            }
        }
    }
}

struct HaoziWebView: UIViewRepresentable {
    let bridge: HaoziNativeBridge
    let colorScheme: ColorScheme?
    let canvasBgUIColor: UIColor?
    @Binding var isReady: Bool
    @Binding var loadError: String?

    func makeCoordinator() -> Coordinator {
        Coordinator(isReady: $isReady, loadError: $loadError, bridge: bridge)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.setURLSchemeHandler(HaoziBundleSchemeHandler(), forURLScheme: "haozi")

        let contentController = WKUserContentController()
        // [CONTRACT] 注册 JS 桥接通道名 haoziNative（与 ios_bridge.js 严格一致），销毁时须在 dismantleUIView 成对移除
        contentController.add(WeakScriptMessageHandler(target: bridge), name: "haoziNative")
        config.userContentController = contentController

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = true
        let bg = canvasBgUIColor ?? Self.backgroundColor(for: colorScheme)
        webView.overrideUserInterfaceStyle = Self.interfaceStyle(for: colorScheme)
        webView.backgroundColor = bg
        webView.scrollView.backgroundColor = bg
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.keyboardDismissMode = .onDrag
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        webView.scrollView.delegate = context.coordinator

        #if DEBUG
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        #endif

        context.coordinator.webView = webView
        bridge.attach(webView: webView)
        bridge.onReloadRequested = { [weak coordinator = context.coordinator] in
            coordinator?.manualReload()
        }
        bridge.onForegroundRecoveryNeeded = { [weak coordinator = context.coordinator] in
            coordinator?.recoverFromForegroundError()
        }
        bridge.onWillNotifyForeground = { [weak coordinator = context.coordinator] in
            coordinator?.consumePendingForegroundReload() ?? false
        }

        let epochKey = "hz_native_web_cache_epoch"
        let currentEpoch = "27.0.0-r9"
        let needsCachePurge = UserDefaults.standard.string(forKey: epochKey) != currentEpoch
        if needsCachePurge {
            URLCache.shared.removeAllCachedResponses()
            UserDefaults.standard.set(currentEpoch, forKey: epochKey)
            let purgeTypes: Set<String> = [
                WKWebsiteDataTypeDiskCache,
                WKWebsiteDataTypeMemoryCache,
                WKWebsiteDataTypeOfflineWebApplicationCache,
            ]
            WKWebsiteDataStore.default().removeData(ofTypes: purgeTypes, modifiedSince: .distantPast) {
                if let startURL = URL(string: "haozi://app/index.html") {
                    let req = URLRequest(url: startURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
                    webView.load(req)
                }
            }
        } else if let startURL = URL(string: "haozi://app/index.html") {
            let req = URLRequest(url: startURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            webView.load(req)
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        let targetStyle = Self.interfaceStyle(for: colorScheme)
        if uiView.overrideUserInterfaceStyle != targetStyle {
            uiView.overrideUserInterfaceStyle = targetStyle
        }
        let bg = canvasBgUIColor ?? Self.backgroundColor(for: colorScheme)
        if uiView.backgroundColor != bg {
            uiView.backgroundColor = bg
        }
        if uiView.scrollView.backgroundColor != bg {
            uiView.scrollView.backgroundColor = bg
        }
    }

    // [DO_NOT_DELETE] WebView 卸载生命周期清理：取消任务、解绑代理并移除 haoziNative 处理器，防止悬空回调崩溃
    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        coordinator.dismissPendingAlerts()
        coordinator.readyTask?.cancel()
        coordinator.deferredRecoveryTask?.cancel()
        coordinator.deferredRecoveryTask = nil
        coordinator.bridge?.onReloadRequested = nil
        coordinator.bridge?.onForegroundRecoveryNeeded = nil
        coordinator.bridge?.onWillNotifyForeground = nil
        coordinator.bridge?.cancelAllTasks()
        coordinator.bridge?.detach(webView: uiView)
        uiView.navigationDelegate = nil
        uiView.uiDelegate = nil
        uiView.scrollView.delegate = nil
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "haoziNative")
        uiView.stopLoading()
    }

    private static func interfaceStyle(for scheme: ColorScheme?) -> UIUserInterfaceStyle {
        switch scheme {
        case .light: return .light
        case .dark: return .dark
        case .none: return .unspecified
        @unknown default: return .unspecified
        }
    }

    private static func backgroundColor(for scheme: ColorScheme?) -> UIColor {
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

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, UIScrollViewDelegate {
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { nil }

        @Binding var isReady: Bool
        @Binding var loadError: String?
        weak var bridge: HaoziNativeBridge?
        weak var webView: WKWebView?
        var readyTask: Task<Void, Never>?
        var deferredRecoveryTask: Task<Void, Never>?

        private var terminationTimestamps: [TimeInterval] = []
        private var lastRecoveryAttemptAt: TimeInterval?
        private var needsReloadOnForeground = false
        private let maxAutoReloadsPerWindow = 2
        private let reloadWindowSeconds: TimeInterval = 30.0
        private let recoveryDebounceSeconds: TimeInterval = 2.0
        private let pendingAlertStore = PendingAlertStore()

        init(isReady: Binding<Bool>, loadError: Binding<String?>, bridge: HaoziNativeBridge) {
            _isReady = isReady
            _loadError = loadError
            self.bridge = bridge
        }

        deinit {
            pendingAlertStore.dismissAll()
        }

        func dismissPendingAlerts() {
            pendingAlertStore.dismissAll()
        }

        func manualReload() {
            dismissPendingAlerts()
            readyTask?.cancel()
            deferredRecoveryTask?.cancel()
            deferredRecoveryTask = nil
            needsReloadOnForeground = false
            terminationTimestamps.removeAll()
            lastRecoveryAttemptAt = nil
            loadError = nil
            isReady = false
            bridge?.setWebViewReady(false)
            bridge?.cancelAllTasks()
            guard let webView = webView else { return }
            webView.endEditing(true)
            if let startURL = URL(string: "haozi://app/index.html") {
                webView.load(URLRequest(url: startURL))
            } else {
                webView.reload()
            }
        }

        func consumePendingForegroundReload() -> Bool {
            guard needsReloadOnForeground else { return false }
            needsReloadOnForeground = false
            lastRecoveryAttemptAt = nil
            dismissPendingAlerts()
            readyTask?.cancel()
            deferredRecoveryTask?.cancel()
            deferredRecoveryTask = nil
            loadError = nil
            isReady = false
            bridge?.setWebViewReady(false)
            bridge?.cancelAllTasks()
            guard let webView = webView else { return true }
            webView.endEditing(true)
            if let startURL = URL(string: "haozi://app/index.html") {
                webView.load(URLRequest(url: startURL))
            } else {
                webView.reload()
            }
            return true
        }

        func recoverFromForegroundError() {
            if consumePendingForegroundReload() {
                return
            }
            guard let webView = webView else { return }
            attemptAutoRecovery(webView: webView, reason: "返回应用时页面加载出现异常，请点击下方按钮重新加载。")
        }

        private func attemptAutoRecovery(webView: WKWebView, reason: String) {
            let now = ProcessInfo.processInfo.systemUptime
            terminationTimestamps = terminationTimestamps.filter { (now - $0) < reloadWindowSeconds }

            // If circuit breaker is already tripped, surface error immediately even inside debounce window.
            if terminationTimestamps.count >= maxAutoReloadsPerWindow {
                deferredRecoveryTask?.cancel()
                deferredRecoveryTask = nil
                dismissPendingAlerts()
                webView.endEditing(true)
                readyTask?.cancel()
                bridge?.setWebViewReady(false)
                bridge?.cancelAllTasks()
                webView.evaluateJavaScript("window.__haoziResetBridge && window.__haoziResetBridge(); true;", completionHandler: nil)
                loadError = reason
                isReady = true
                return
            }

            if let last = lastRecoveryAttemptAt, (now - last) < recoveryDebounceSeconds {
                let remainingSec = max(0.05, recoveryDebounceSeconds - (now - last))
                deferredRecoveryTask?.cancel()
                deferredRecoveryTask = Task { @MainActor [weak self, weak webView] in
                    let ns = UInt64(remainingSec * 1_000_000_000)
                    try? await Task.sleep(nanoseconds: ns)
                    guard !Task.isCancelled, let self = self, let wv = webView else { return }
                    self.deferredRecoveryTask = nil
                    if UIApplication.shared.applicationState != .active {
                        self.needsReloadOnForeground = true
                        return
                    }
                    self.attemptAutoRecovery(webView: wv, reason: reason)
                }
                return
            }

            deferredRecoveryTask?.cancel()
            deferredRecoveryTask = nil
            lastRecoveryAttemptAt = now

            dismissPendingAlerts()
            webView.endEditing(true)
            readyTask?.cancel()
            bridge?.setWebViewReady(false)
            bridge?.cancelAllTasks()

            terminationTimestamps.append(now)
            loadError = nil
            isReady = false
            if let startURL = URL(string: "haozi://app/index.html") {
                let req = URLRequest(url: startURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
                webView.load(req)
            } else {
                webView.reload()
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            needsReloadOnForeground = false
            deferredRecoveryTask?.cancel()
            deferredRecoveryTask = nil
            readyTask?.cancel()
            readyTask = nil
            loadError = nil
            isReady = true
            bridge?.setWebViewReady(true)
            readyTask = Task { @MainActor [weak self] in
                if self?.loadError == nil {
                    self?.bridge?.setWebViewReady(true)
                }
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            let nsErr = error as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return
            }
            webView.endEditing(true)
            readyTask?.cancel()
            deferredRecoveryTask?.cancel()
            deferredRecoveryTask = nil
            bridge?.setWebViewReady(false)
            loadError = "页面加载未完成，请检查网络或点击下方按钮重试。"
            isReady = true
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let nsErr = error as NSError
            if (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled)
                || (nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102) {
                return
            }
            webView.endEditing(true)
            readyTask?.cancel()
            deferredRecoveryTask?.cancel()
            deferredRecoveryTask = nil
            bridge?.setWebViewReady(false)
            loadError = "页面启动遇到异常，请点击下方按钮重新加载。"
            isReady = true
        }

        // [TROUBLESHOOTING] WebContent 进程被 iOS 内存回收时：后台仅置标记推迟到回前台重载；前台走 30s/2 次自动重载熔断
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            webView.endEditing(true)
            bridge?.setWebViewReady(false)
            // Do not burn reload quota while backgrounded/inactive; cleanly reload when returning to foreground.
            if UIApplication.shared.applicationState != .active {
                needsReloadOnForeground = true
                readyTask?.cancel()
                deferredRecoveryTask?.cancel()
                deferredRecoveryTask = nil
                bridge?.cancelAllTasks()
                return
            }
            attemptAutoRecovery(
                webView: webView,
                reason: "页面因系统内存紧张多次中断，请点击下方按钮重新加载。"
            )
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = navigationAction.request.url else {
                return .cancel
            }
            let scheme = url.scheme?.lowercased() ?? ""
            if scheme == "haozi" {
                if url.host?.lowercased() == "app" {
                    return .allow
                }
                Task { @MainActor in
                    self.bridge?.handleIncomingURL(url)
                }
                return .cancel
            }
            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
            if !isMainFrame && url.absoluteString.lowercased() == "about:blank" {
                return .allow
            }
            if isMainFrame,
               navigationAction.navigationType == .linkActivated,
               (scheme == "http" || scheme == "https"),
               let host = url.host, !host.isEmpty {
                Task { @MainActor in
                    _ = await UIApplication.shared.open(url)
                }
                return .cancel
            }
            return .cancel
        }

        // MARK: - WKUIDelegate

        private func activePresenter() -> UIViewController? {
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

        private func presentGuardedAlert<T: Sendable>(
            _ alert: UIAlertController,
            guardCompletion: OneShotCompletion<T>,
            token: UUID
        ) {
            guard let presenter = activePresenter(),
                  presenter.viewIfLoaded?.window != nil,
                  presenter.presentedViewController == nil,
                  !presenter.isBeingPresented,
                  !presenter.isBeingDismissed else {
                pendingAlertStore.remove(token)
                guardCompletion.cancelWithFallback()
                return
            }
            pendingAlertStore.set(token) { [weak alert] in
                guardCompletion.cancelWithFallback()
                if let alert = alert, alert.presentingViewController != nil {
                    alert.dismiss(animated: false)
                }
            }
            presenter.present(alert, animated: true) { [weak self, weak alert] in
                if alert?.presentingViewController == nil {
                    self?.pendingAlertStore.remove(token)
                    guardCompletion.cancelWithFallback()
                }
            }
            // Fallback when UIKit synchronously refuses presentation without invoking completion
            if alert.presentingViewController == nil && !alert.isBeingPresented {
                pendingAlertStore.remove(token)
                guardCompletion.cancelWithFallback()
                return
            }
            // 0.6s async watchdog catching UIKit asynchronous presentation rejection (and early alert deallocation)
            Task { @MainActor [weak self, weak alert] in
                try? await Task.sleep(nanoseconds: 600_000_000)
                if let alert = alert, (alert.presentingViewController != nil || alert.isBeingPresented) {
                    return
                }
                self?.pendingAlertStore.remove(token)
                guardCompletion.cancelWithFallback()
            }
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            guard navigationAction.targetFrame == nil,
                  let url = navigationAction.request.url,
                  let scheme = url.scheme?.lowercased() else {
                return nil
            }
            if scheme == "haozi" {
                if url.host?.lowercased() != "app" {
                    bridge?.handleIncomingURL(url)
                }
                return nil
            }
            if (scheme == "http" || scheme == "https"),
               let host = url.host, !host.isEmpty {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
            return nil
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping () -> Void
        ) {
            let token = UUID()
            let guardCompletion = OneShotCompletion<Void>(fallback: (), handler: completionHandler)
            let alert = UIAlertController(title: "提示", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "确定", style: .default) { [weak self] _ in
                self?.pendingAlertStore.remove(token)
                guardCompletion.call(())
            })
            presentGuardedAlert(alert, guardCompletion: guardCompletion, token: token)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (Bool) -> Void
        ) {
            let token = UUID()
            let guardCompletion = OneShotCompletion<Bool>(fallback: false, handler: completionHandler)
            let alert = UIAlertController(title: "确认", message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { [weak self] _ in
                self?.pendingAlertStore.remove(token)
                guardCompletion.call(false)
            })
            alert.addAction(UIAlertAction(title: "确定", style: .default) { [weak self] _ in
                self?.pendingAlertStore.remove(token)
                guardCompletion.call(true)
            })
            presentGuardedAlert(alert, guardCompletion: guardCompletion, token: token)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping (String?) -> Void
        ) {
            let token = UUID()
            let guardCompletion = OneShotCompletion<String?>(fallback: nil, handler: completionHandler)
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { textField in
                textField.text = defaultText
            }
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { [weak self] _ in
                self?.pendingAlertStore.remove(token)
                guardCompletion.call(nil)
            })
            alert.addAction(UIAlertAction(title: "确定", style: .default) { [weak self, weak alert] _ in
                self?.pendingAlertStore.remove(token)
                guardCompletion.call(alert?.textFields?.first?.text)
            })
            presentGuardedAlert(alert, guardCompletion: guardCompletion, token: token)
        }
    }
}
