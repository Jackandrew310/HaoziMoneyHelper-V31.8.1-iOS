// =============================================================================
// @MODULE: HaoziBridgeNetworking (SSRF 防护代理、双会话网络池与 Bonjour/子网局域网发现)
// @RESPONSIBILITY: 实现 SafeRedirectDelegate (防 SSRF/私网重定向/凭证泄露/HTTPS 降级)、实时/批处理双 ephemeral URLSession 池、ATS 兼容局域网白名单校验，以及基于 NWBrowser (_haozi._tcp) + 子网并发探测的 PC 端自动发现。
// @DO_NOT_DELETE: 严禁放宽 isLinkLocalOrMetadataHost (169.254/16, fe80::/10) 拦截、严禁移除重定向跨站剥离 Authorization/Cookie/X-Haozi-CSRF 头逻辑，严禁删除 LAN 同步白名单路由列表。
// @TROUBLESHOOTING: 若局域网同步报 SSRF_BLOCKED，检查 pc_server_url 是否已写入 settings 或请求路径是否在 allowLanSync 白名单内；若报 ATS_BLOCKED 或发现不到电脑端，核对 Info.plist ATS/Bonjour 配置及 iOS「本地网络」权限。
// =============================================================================

import Darwin
import Foundation
import Network

/// Independent URLSessionTaskDelegate preventing SSRF, private/loopback/link-local IP redirects,
/// URL credentials, and HTTPS->HTTP downgrades while permitting safe public HTTPS->HTTPS cross-host
/// redirects (e.g. GitHub release assets) and capping redirects to at most 5 per task.
// [DO_NOT_DELETE] 全局 SSRF 与重定向安全网关：拦截私网/回环/169.254 云元数据地址、URL 凭证及 HTTPS->HTTP 降级
final class SafeRedirectDelegate: NSObject, URLSessionTaskDelegate, URLSessionDataDelegate, @unchecked Sendable {
    private struct LanOrigin: Hashable {
        let scheme: String
        let host: String
        let port: Int
    }

    private final class StreamTaskState: @unchecked Sendable {
        private let stateLock = NSLock()
        private var buffer = Data()
        private var response: URLResponse?
        let maxBytes: Int
        private var exceededLimit = false
        let completion: @Sendable (Data, URLResponse?, Error?, Bool) -> Void

        init(maxBytes: Int, completion: @escaping @Sendable (Data, URLResponse?, Error?, Bool) -> Void) {
            self.maxBytes = maxBytes
            self.completion = completion
        }

        func handleResponse(_ response: URLResponse) -> Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            self.response = response
            if response.expectedContentLength > Int64(maxBytes) {
                exceededLimit = true
                buffer.removeAll(keepingCapacity: false)
                return true
            }
            return false
        }

        func appendData(_ data: Data) -> Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            if exceededLimit || (buffer.count + data.count > maxBytes) {
                exceededLimit = true
                buffer.removeAll(keepingCapacity: false)
                return true
            }
            buffer.append(data)
            return false
        }

        func takeSnapshot() -> (Data, URLResponse?, Bool) {
            stateLock.lock()
            defer { stateLock.unlock() }
            let data = buffer
            let resp = response
            let exceeded = exceededLimit
            buffer.removeAll(keepingCapacity: false)
            return (data, resp, exceeded)
        }
    }

    private struct TaskKey: Hashable {
        let sessionId: ObjectIdentifier
        let taskIdentifier: Int

        init(session: URLSession, taskIdentifier: Int) {
            self.sessionId = ObjectIdentifier(session)
            self.taskIdentifier = taskIdentifier
        }
    }

    private let lock = NSLock()
    private var redirectCounts: [TaskKey: Int] = [:]
    private var lanAuthorizedTasks: Set<TaskKey> = []
    private var blockedRedirectTasks: Set<TaskKey> = []
    private var configuredLanOrigins: Set<LanOrigin> = []
    private var streamTasks: [TaskKey: StreamTaskState] = [:]
    private let maxRedirects = 5

    func registerStreamTask(
        session: URLSession,
        taskIdentifier: Int,
        maxBytes: Int,
        completion: @escaping @Sendable (Data, URLResponse?, Error?, Bool) -> Void
    ) {
        let key = TaskKey(session: session, taskIdentifier: taskIdentifier)
        lock.lock()
        streamTasks[key] = StreamTaskState(maxBytes: maxBytes, completion: completion)
        lock.unlock()
    }

    func cancelStreamTask(session: URLSession, taskIdentifier: Int) {
        let key = TaskKey(session: session, taskIdentifier: taskIdentifier)
        lock.lock()
        streamTasks.removeValue(forKey: key)
        redirectCounts.removeValue(forKey: key)
        lanAuthorizedTasks.remove(key)
        blockedRedirectTasks.remove(key)
        lock.unlock()
    }

    func markRedirectBlocked(session: URLSession, taskIdentifier: Int) {
        let key = TaskKey(session: session, taskIdentifier: taskIdentifier)
        lock.lock()
        blockedRedirectTasks.insert(key)
        lock.unlock()
    }

    func consumeRedirectBlocked(session: URLSession, for taskIdentifier: Int) -> Bool {
        let key = TaskKey(session: session, taskIdentifier: taskIdentifier)
        lock.lock()
        let wasBlocked = blockedRedirectTasks.remove(key) != nil
        redirectCounts.removeValue(forKey: key)
        lanAuthorizedTasks.remove(key)
        lock.unlock()
        return wasBlocked
    }

    func clearRedirectCount(session: URLSession, for taskIdentifier: Int) {
        let key = TaskKey(session: session, taskIdentifier: taskIdentifier)
        lock.lock()
        redirectCounts.removeValue(forKey: key)
        lanAuthorizedTasks.remove(key)
        blockedRedirectTasks.remove(key)
        lock.unlock()
    }

    func markLanAuthorized(session: URLSession, taskIdentifier: Int) {
        let key = TaskKey(session: session, taskIdentifier: taskIdentifier)
        lock.lock()
        lanAuthorizedTasks.insert(key)
        lock.unlock()
    }

    private static func parseLanOrigin(_ rawUrl: String?, requireRFC1918: Bool) -> LanOrigin? {
        guard let raw = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty,
              let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              url.user == nil && url.password == nil,
              let host = url.host, !host.isEmpty,
              let port = Self.effectivePort(for: url),
              !Self.isLinkLocalOrMetadataHost(host) else {
            return nil
        }
        let normHost = Self.normalizeHost(host)
        if requireRFC1918 && !Self.isRFC1918OrLocalLanHost(normHost) {
            return nil
        }
        return LanOrigin(scheme: scheme, host: normHost, port: port)
    }

    func setConfiguredLanUrls(pcServerUrl: String?, radarUrl: String?) {
        var origins: Set<LanOrigin> = []
        if let pcOrigin = Self.parseLanOrigin(pcServerUrl, requireRFC1918: false) {
            origins.insert(pcOrigin)
        }
        // Only add RFC1918/local LAN radar_url to LAN allowlist; public HTTPS radar URLs already pass public host checks.
        if let radarOrigin = Self.parseLanOrigin(radarUrl, requireRFC1918: true) {
            origins.insert(radarOrigin)
        }
        lock.lock()
        configuredLanOrigins = origins
        lock.unlock()
    }

    func setConfiguredPcServerUrl(_ rawUrl: String?) {
        setConfiguredLanUrls(pcServerUrl: rawUrl, radarUrl: nil)
    }

    private static func normalizeHost(_ rawHost: String) -> String {
        var host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while host.hasSuffix(".") {
            host.removeLast()
        }
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if let pctIdx = host.firstIndex(of: "%") {
            host = String(host[..<pctIdx])
        }
        return host
    }

    private static func effectivePort(for url: URL) -> Int? {
        if let port = url.port { return port }
        switch url.scheme?.lowercased() {
        case "https": return 443
        case "http": return 80
        default: return nil
        }
    }

    /// Parses standard dotted-quad as well as non-standard IPv4 forms (decimal integer, octal, hex, shorthand) via inet_pton + inet_aton.
    private static func parseIPv4Octets(_ host: String) -> (UInt8, UInt8, UInt8, UInt8)? {
        var v4 = in_addr()
        if host.withCString({ inet_pton(AF_INET, $0, &v4) }) == 1 {
            let ip = UInt32(bigEndian: v4.s_addr)
            return (
                UInt8((ip >> 24) & 0xFF),
                UInt8((ip >> 16) & 0xFF),
                UInt8((ip >> 8) & 0xFF),
                UInt8(ip & 0xFF)
            )
        }
        // Fallback inet_aton catches decimal (2130706433), octal (0177.0.0.1), hex (0x7f000001), shorthand (127.1)
        if !host.isEmpty,
           host.allSatisfy({ $0.isASCII && ($0.isHexDigit || $0 == "." || $0 == "x" || $0 == "X") }),
           host.withCString({ inet_aton($0, &v4) }) != 0 {
            let ip = UInt32(bigEndian: v4.s_addr)
            return (
                UInt8((ip >> 24) & 0xFF),
                UInt8((ip >> 16) & 0xFF),
                UInt8((ip >> 8) & 0xFF),
                UInt8(ip & 0xFF)
            )
        }
        return nil
    }

    private static func isLinkLocalOrMetadataIPv4(_ b0: UInt8, _ b1: UInt8) -> Bool {
        if b0 == 169 && b1 == 254 { return true }            // 169.254.0.0/16 link-local / cloud metadata
        if b0 == 0 { return true }                           // 0.0.0.0/8 unspecified
        if b0 >= 224 { return true }                         // 224.0.0.0/4 multicast & reserved & broadcast
        return false
    }

    private static func isRFC1918IPv4(_ b0: UInt8, _ b1: UInt8) -> Bool {
        if b0 == 10 { return true }                          // 10.0.0.0/8
        if b0 == 172 && (b1 & 0xF0) == 16 { return true }    // 172.16.0.0/12
        if b0 == 192 && b1 == 168 { return true }            // 192.168.0.0/16
        return false
    }

    private static func isPrivateOrLocalIPv4(_ b0: UInt8, _ b1: UInt8, _ b2: UInt8 = 0, _ b3: UInt8 = 0) -> Bool {
        if b0 == 127 { return true }                         // 127.0.0.0/8 loopback
        if isRFC1918IPv4(b0, b1) { return true }             // RFC1918 private
        if isLinkLocalOrMetadataIPv4(b0, b1) { return true } // 169.254/16, 0/8, 224+/4
        if b0 == 100 && (b1 & 0xC0) == 64 { return true }    // 100.64.0.0/10 CGNAT
        if b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2) { return true } // 192.0.0.0/24, 192.0.2.0/24
        if b0 == 198 && (b1 == 18 || b1 == 19) { return true }          // 198.18.0.0/15 benchmarking
        if b0 == 198 && b1 == 51 && b2 == 100 { return true }           // 198.51.100.0/24 TEST-NET-2
        if b0 == 203 && b1 == 0 && b2 == 113 { return true }            // 203.0.113.0/24 TEST-NET-3
        _ = b3
        return false
    }

    static func isLinkLocalOrMetadataHost(_ rawHost: String) -> Bool {
        let host = normalizeHost(rawHost)
        if host.isEmpty { return true }
        if let (b0, b1, _, _) = parseIPv4Octets(host) {
            return isLinkLocalOrMetadataIPv4(b0, b1)
        }
        var v6 = in6_addr()
        if host.withCString({ inet_pton(AF_INET6, $0, &v6) }) == 1 {
            let bytes: [UInt8] = withUnsafeBytes(of: &v6) { Array($0) }
            if bytes.count == 16 {
                let isUnspecified = bytes.allSatisfy({ $0 == 0 })
                let isLinkLocal = bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80 // fe80::/10
                let isMulticast = bytes[0] == 0xFF                              // ff00::/8
                if isUnspecified || isLinkLocal || isMulticast { return true }
                let isV4Mapped = bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xFF && bytes[11] == 0xFF
                if isV4Mapped { return isLinkLocalOrMetadataIPv4(bytes[12], bytes[13]) }
                let isNat64WellKnown = bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B
                    && bytes[4..<12].allSatisfy({ $0 == 0 })
                if isNat64WellKnown { return isLinkLocalOrMetadataIPv4(bytes[12], bytes[13]) }
                let is6to4 = bytes[0] == 0x20 && bytes[1] == 0x02
                if is6to4 { return isLinkLocalOrMetadataIPv4(bytes[2], bytes[3]) }
                let isV4Compat = bytes[0..<12].allSatisfy({ $0 == 0 }) && !(bytes[12] == 0 && bytes[13] == 0 && bytes[14] == 0 && bytes[15] <= 1)
                if isV4Compat { return isLinkLocalOrMetadataIPv4(bytes[12], bytes[13]) }
            }
        }
        return false
    }

    /// Validates strict RFC 1123 ASCII hostname syntax (rejecting @, /, whitespace, empty labels, leading/trailing hyphens).
    static func isValidRFC1123Hostname(_ host: String) -> Bool {
        guard !host.isEmpty, host.count <= 253 else { return false }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard !labels.isEmpty else { return false }
        for label in labels {
            guard !label.isEmpty, label.count <= 63 else { return false }
            guard let first = label.first, let last = label.last,
                  first.isASCII && (first.isLetter || first.isNumber),
                  last.isASCII && (last.isLetter || last.isNumber) else {
                return false
            }
            if !label.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }) {
                return false
            }
        }
        return true
    }

    /// Strict literal RFC1918 IPv4 or IPv6 ULA (fc00::/7) check via inet_pton only.
    /// Rejects loopback (127.0.0.1 / ::1), link-local, domains, and any host containing @ or /.
    static func isLiteralRFC1918OrULAIP(_ rawHost: String) -> Bool {
        let trimmed = rawHost.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("@"),
              !trimmed.contains("/"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              !trimmed.contains(where: { $0.isWhitespace }) else {
            return false
        }
        let host: String
        if trimmed.hasPrefix("[") && trimmed.hasSuffix("]") {
            host = String(trimmed.dropFirst().dropLast())
        } else {
            host = trimmed
        }
        guard !host.isEmpty, !host.contains("%") else { return false }
        var v4 = in_addr()
        if host.withCString({ inet_pton(AF_INET, $0, &v4) }) == 1 {
            let ip = UInt32(bigEndian: v4.s_addr)
            let b0 = UInt8((ip >> 24) & 0xFF)
            let b1 = UInt8((ip >> 16) & 0xFF)
            return isRFC1918IPv4(b0, b1)
        }
        var v6 = in6_addr()
        if host.withCString({ inet_pton(AF_INET6, $0, &v6) }) == 1 {
            let bytes: [UInt8] = withUnsafeBytes(of: &v6) { Array($0) }
            if bytes.count == 16 {
                return (bytes[0] & 0xFE) == 0xFC // fc00::/7 ULA only
            }
        }
        return false
    }

    static func isRFC1918OrLocalLanHost(_ rawHost: String) -> Bool {
        let host = normalizeHost(rawHost)
        if host.isEmpty || isLinkLocalOrMetadataHost(host) { return false }
        if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") || host.hasSuffix(".lan") || host.hasSuffix(".home") {
            return isValidRFC1123Hostname(host)
        }
        if let (b0, b1, _, _) = parseIPv4Octets(host) {
            return isRFC1918IPv4(b0, b1) || b0 == 127
        }
        var v6 = in6_addr()
        if host.withCString({ inet_pton(AF_INET6, $0, &v6) }) == 1 {
            let bytes: [UInt8] = withUnsafeBytes(of: &v6) { Array($0) }
            if bytes.count == 16 {
                let isLoopback = bytes[0..<15].allSatisfy({ $0 == 0 }) && bytes[15] == 1
                let isUniqueLocal = (bytes[0] & 0xFE) == 0xFC // fc00::/7
                return isLoopback || isUniqueLocal
            }
        }
        return false
    }

    static func isAllowedExternalHost(_ rawHost: String) -> Bool {
        !isPrivateOrLocalHost(rawHost)
    }

    func isAllowedRequestURL(_ url: URL, allowLanSync: Bool = false) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let rawHost = url.host, !rawHost.isEmpty,
              let port = Self.effectivePort(for: url) else {
            return false
        }
        let normHost = Self.normalizeHost(rawHost)
        if Self.isAllowedExternalHost(normHost) {
            return true
        }
        // Strictly block 169.254/16 link-local / cloud metadata, fe80::/10, multicast, unspecified even for LAN sync
        if Self.isLinkLocalOrMetadataHost(normHost) {
            return false
        }
        lock.lock()
        let savedOrigins = configuredLanOrigins
        lock.unlock()
        if savedOrigins.contains(LanOrigin(scheme: scheme, host: normHost, port: port)) {
            return true
        }
        if allowLanSync && Self.isRFC1918OrLocalLanHost(normHost) {
            let normPath = url.path.lowercased()
            // [CONTRACT] 局域网自动同步允许访问的 RFC1918 白名单路径（与 Windows 端局域网路由严格对齐）
            if normPath == "/api/health" || normPath == "/api/lan/discovery" || normPath == "/api/lan/csrf" || normPath == "/api/lan/snapshot" || normPath == "/api/lan/watchlist_sync" || normPath == "/api/lan/watchlist_order" || normPath == "/api/lan/watchlist_proposal" || normPath == "/api/lan/sync_bundle" || normPath == "/api/lan/prefs_sync" || normPath == "/api/pool_cache/status" || normPath == "/api/pool_cache/bundle" || normPath == "/api/radar/latest" {
                return true
            }
        }
        return false
    }

    private static func isPrivateOrLocalHost(_ rawHost: String) -> Bool {
        let host = normalizeHost(rawHost)
        if host.isEmpty
            || host == "localhost"
            || host.hasSuffix(".localhost")
            || host.hasSuffix(".local")
            || host.hasSuffix(".lan")
            || host.hasSuffix(".home")
            || host.hasSuffix(".internal")
            || host.hasSuffix(".corp")
            || host.hasSuffix(".arpa") {
            return true
        }

        // IPv4 literal check (standard dotted-quad + non-standard decimal/octal/hex/shorthand via inet_aton)
        if let (b0, b1, b2, b3) = parseIPv4Octets(host) {
            return isPrivateOrLocalIPv4(b0, b1, b2, b3)
        }

        // IPv6 literal check (::1, ::, fc00::/7, fe80::/10, fec0::/10, ff00::/8 multicast,
        // IPv4-mapped ::ffff:0:0/96, IPv4-compatible ::/96, NAT64 64:ff9b::/96 & 64:ff9b:1::/48,
        // 6to4 2002::/16, Teredo 2001::/32, documentation 2001:db8::/32)
        var v6 = in6_addr()
        if host.withCString({ inet_pton(AF_INET6, $0, &v6) }) == 1 {
            let bytes: [UInt8] = withUnsafeBytes(of: &v6) { Array($0) }
            if bytes.count == 16 {
                let isLoopback = bytes[0..<15].allSatisfy({ $0 == 0 }) && bytes[15] == 1
                let isUnspecified = bytes.allSatisfy({ $0 == 0 })
                let isUniqueLocal = (bytes[0] & 0xFE) == 0xFC                       // fc00::/7
                let isLinkLocal = bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80     // fe80::/10
                let isSiteLocal = bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0xC0     // fec0::/10
                let isMulticast = bytes[0] == 0xFF                                  // ff00::/8
                let isNat64WellKnown = bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B
                    && bytes[4..<12].allSatisfy({ $0 == 0 })
                let isNat64Local = bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B
                    && bytes[4] == 0x00 && bytes[5] == 0x01
                let is6to4 = bytes[0] == 0x20 && bytes[1] == 0x02                   // 2002::/16
                let isTeredo = bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] == 0x00 && bytes[3] == 0x00 // 2001::/32
                let isDoc = bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] == 0x0D && bytes[3] == 0xB8    // 2001:db8::/32
                let isV4Compat = bytes[0..<12].allSatisfy({ $0 == 0 })              // ::/96 IPv4-compatible
                if isLoopback || isUnspecified || isUniqueLocal || isLinkLocal || isSiteLocal
                    || isMulticast || isNat64WellKnown || isNat64Local || is6to4 || isTeredo || isDoc || isV4Compat {
                    return true
                }
                let isV4Mapped = bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xFF && bytes[11] == 0xFF
                if isV4Mapped {
                    return isPrivateOrLocalIPv4(bytes[12], bytes[13], bytes[14], bytes[15])
                }
            }
        }
        return false
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        let taskKey = TaskKey(session: session, taskIdentifier: task.taskIdentifier)
        guard let nextURL = request.url,
              let nextScheme = nextURL.scheme?.lowercased(),
              nextScheme == "http" || nextScheme == "https",
              let nextHost = nextURL.host?.lowercased(),
              !nextHost.isEmpty else {
            markRedirectBlocked(session: session, taskIdentifier: task.taskIdentifier)
            completionHandler(nil)
            return
        }

        // Block credentials embedded in redirected URL
        if nextURL.user != nil || nextURL.password != nil {
            markRedirectBlocked(session: session, taskIdentifier: task.taskIdentifier)
            completionHandler(nil)
            return
        }

        lock.lock()
        let isLanTask = lanAuthorizedTasks.contains(taskKey)
        lock.unlock()

        // Block redirects to disallowed private, loopback, or link-local IP addresses (SSRF protection)
        if !isAllowedRequestURL(nextURL, allowLanSync: isLanTask) {
            markRedirectBlocked(session: session, taskIdentifier: task.taskIdentifier)
            completionHandler(nil)
            return
        }

        let origURL = task.originalRequest?.url
        let prevURL = response.url ?? origURL
        let origScheme = origURL?.scheme?.lowercased()
        let prevScheme = prevURL?.scheme?.lowercased() ?? origScheme

        // Block HTTPS -> HTTP downgrade
        if (prevScheme == "https" || origScheme == "https") && nextScheme == "http" {
            markRedirectBlocked(session: session, taskIdentifier: task.taskIdentifier)
            completionHandler(nil)
            return
        }

        // Allow safe public HTTPS -> HTTPS cross-host redirects (e.g. github.com -> objects.githubusercontent.com)
        // while keeping strict same-host / same-origin checks for HTTP or LAN requests.
        let isSafePublicHttpsCrossHost = (
            origScheme == "https" &&
            prevScheme == "https" &&
            nextScheme == "https" &&
            Self.isAllowedExternalHost(nextHost) &&
            Self.effectivePort(for: nextURL) == 443
        )
        let origHostLower = origURL?.host?.lowercased()
        let prevHostLower = prevURL?.host?.lowercased()
        let isCrossHost = (origHostLower != nextHost) || (prevHostLower != nextHost)

        if !isSafePublicHttpsCrossHost {
            // Block cross-host / cross-origin redirects for non-public-HTTPS flows
            guard let origHost = origHostLower,
                  let prevHost = prevHostLower,
                  nextHost == origHost && nextHost == prevHost else {
                markRedirectBlocked(session: session, taskIdentifier: task.taskIdentifier)
                completionHandler(nil)
                return
            }
            if let prevU = prevURL {
                let sameScheme = (prevScheme == nextScheme)
                let isHttpToHttpsDefaultUpgrade = (prevScheme == "http" && nextScheme == "https"
                    && Self.effectivePort(for: prevU) == 80 && Self.effectivePort(for: nextURL) == 443)
                if !isHttpToHttpsDefaultUpgrade {
                    if !sameScheme || Self.effectivePort(for: prevU) != Self.effectivePort(for: nextURL) {
                        markRedirectBlocked(session: session, taskIdentifier: task.taskIdentifier)
                        completionHandler(nil)
                        return
                    }
                }
            }
        }

        lock.lock()
        let nextCount = (redirectCounts[taskKey] ?? 0) + 1
        redirectCounts[taskKey] = nextCount
        lock.unlock()

        if nextCount > maxRedirects {
            markRedirectBlocked(session: session, taskIdentifier: task.taskIdentifier)
            completionHandler(nil)
            return
        }
        if isCrossHost {
            var sanitizedRequest = request
            sanitizedRequest.setValue(nil, forHTTPHeaderField: "Authorization")
            sanitizedRequest.setValue(nil, forHTTPHeaderField: "Cookie")
            sanitizedRequest.setValue(nil, forHTTPHeaderField: "X-Haozi-CSRF")
            completionHandler(sanitizedRequest)
        } else {
            completionHandler(request)
        }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        let taskKey = TaskKey(session: session, taskIdentifier: dataTask.taskIdentifier)
        lock.lock()
        let state = streamTasks[taskKey]
        lock.unlock()
        let shouldCancel = state?.handleResponse(response) ?? false
        if shouldCancel {
            completionHandler(.cancel)
        } else {
            completionHandler(.allow)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let taskKey = TaskKey(session: session, taskIdentifier: dataTask.taskIdentifier)
        lock.lock()
        let state = streamTasks[taskKey]
        lock.unlock()
        if state?.appendData(data) == true {
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let taskKey = TaskKey(session: session, taskIdentifier: task.taskIdentifier)
        lock.lock()
        let state = streamTasks.removeValue(forKey: taskKey)
        lock.unlock()
        if let state = state {
            let (data, response, exceededLimit) = state.takeSnapshot()
            state.completion(data, response, error, exceededLimit)
        } else {
            clearRedirectCount(session: session, for: task.taskIdentifier)
        }
    }
}

/// Thread-safe weak box for URLSessionDataTask identity checks inside completion callbacks.
private final class WeakTaskBox: @unchecked Sendable {
    private let lock = NSLock()
    private weak var _task: URLSessionDataTask?

    var task: URLSessionDataTask? {
        get {
            lock.lock()
            defer { lock.unlock() }
            return _task
        }
        set {
            lock.lock()
            _task = newValue
            lock.unlock()
        }
    }
}

// MARK: - HaoziNativeBridge + Networking, Multi-Session Pool & Bonjour LAN Discovery
extension HaoziNativeBridge {
    struct ActiveHttpTask {
        let session: URLSession
        let task: URLSessionDataTask
        let isRealtime: Bool
    }
    struct PendingBatchFetch {
        let callId: Int
        let req: URLRequest
        let url: URL
        let method: String
        let allowLanSync: Bool
        let encodingHint: String
        let reqGen: Int
    }

    final class ActiveBrowserRegistry: @unchecked Sendable {
        private let lock = NSLock()
        private var cancellers: [UUID: @Sendable () -> Void] = [:]
        func add(cancel: @escaping @Sendable () -> Void) -> UUID {
            let id = UUID()
            lock.lock()
            cancellers[id] = cancel
            lock.unlock()
            return id
        }
        func remove(_ id: UUID) {
            lock.lock()
            cancellers.removeValue(forKey: id)
            lock.unlock()
        }
        func cancelAll() {
            lock.lock()
            let all = Array(cancellers.values)
            cancellers.removeAll()
            lock.unlock()
            for cancel in all { cancel() }
        }
    }

    // MARK: - Multi-Session Pool Factory (Realtime + Batch)
    // [CONTRACT] 实时行情池 (6s/10s, userInteractive) 与批处理池 (25s/125s, utility) 物理隔离，防止慢请求阻塞行情
    nonisolated static func makeSessionPool(
        delegate: SafeRedirectDelegate
    ) -> (
        realtimeQueue: OperationQueue,
        batchQueue: OperationQueue,
        realtimeSession: URLSession,
        batchSession: URLSession
    ) {
        let rtQueue = OperationQueue()
        rtQueue.name = "com.haozi.moneyhelper.urlsession.realtime"
        rtQueue.qualityOfService = .userInteractive
        rtQueue.maxConcurrentOperationCount = 1

        let batchQueue = OperationQueue()
        batchQueue.name = "com.haozi.moneyhelper.urlsession.batch"
        batchQueue.qualityOfService = .utility
        batchQueue.maxConcurrentOperationCount = 1

        let rtCfg = URLSessionConfiguration.ephemeral
        rtCfg.waitsForConnectivity = false
        rtCfg.timeoutIntervalForRequest = 6
        rtCfg.timeoutIntervalForResource = 10
        rtCfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        rtCfg.httpMaximumConnectionsPerHost = 6
        rtCfg.urlCache = nil
        rtCfg.httpCookieStorage = nil

        let batchCfg = URLSessionConfiguration.ephemeral
        batchCfg.waitsForConnectivity = false
        batchCfg.timeoutIntervalForRequest = 25
        batchCfg.timeoutIntervalForResource = 125.0
        batchCfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        batchCfg.httpMaximumConnectionsPerHost = 4
        batchCfg.urlCache = nil
        batchCfg.httpCookieStorage = nil

        let rtSession = URLSession(configuration: rtCfg, delegate: delegate, delegateQueue: rtQueue)
        let bSession = URLSession(configuration: batchCfg, delegate: delegate, delegateQueue: batchQueue)
        return (rtQueue, batchQueue, rtSession, bSession)
    }

    func handleHttpCancel(payload: [String: Any]) {
        let parsedTargetId: Int?
        if let intId = payload["targetCallId"] as? Int {
            parsedTargetId = intId
        } else if let numId = payload["targetCallId"] as? NSNumber {
            parsedTargetId = numId.intValue
        } else if let strId = payload["targetCallId"] as? String {
            parsedTargetId = Int(strId.trimmingCharacters(in: .whitespacesAndNewlines))
        } else {
            parsedTargetId = nil
        }
        if let targetId = parsedTargetId, targetId > 0 {
            pendingBatchFetches.removeAll { $0.callId == targetId }
            pendingRealtimeFetches.removeAll { $0.callId == targetId }
            activeYahooTasks.removeValue(forKey: targetId)?.cancel()
            if let entry = activeTasks.removeValue(forKey: targetId) {
                sessionDelegate.cancelStreamTask(session: entry.session, taskIdentifier: entry.task.taskIdentifier)
                entry.task.cancel()
                if entry.isRealtime {
                    drainPendingRealtimeFetches()
                } else {
                    drainPendingBatchFetches()
                }
            }
        }
    }

    private nonisolated static func redactSensitiveText(_ raw: String) -> String {
        raw.replacingOccurrences(
            of: "([?&](?:token|key|sendkey|secret|password|apikey|access_token)=)[^&\\s]+",
            with: "$1***",
            options: [.regularExpression, .caseInsensitive]
        )
    }

    nonisolated static func extractConfiguredLanUrls(fromSettingsJSON jsonStr: String) -> (pcServerUrl: String?, radarUrl: String?) {
        guard let data = jsonStr.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return (nil, nil)
        }
        let pcRaw = (obj["pc_server_url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let radarRaw = (obj["radar_url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (
            pcServerUrl: (pcRaw?.isEmpty == false) ? pcRaw : nil,
            radarUrl: (radarRaw?.isEmpty == false) ? radarRaw : nil
        )
    }

    private nonisolated static func classifyNetworkError(_ error: Error) -> String {
        var current: NSError? = error as NSError
        var depth = 0
        while let nsErr = current, depth < 6 {
            if nsErr.domain == NSURLErrorDomain {
                switch nsErr.code {
                case NSURLErrorTimedOut:
                    return "HTTP_TIMEOUT"
                case NSURLErrorNotConnectedToInternet,
                     NSURLErrorNetworkConnectionLost,
                     NSURLErrorDataNotAllowed,
                     NSURLErrorInternationalRoamingOff,
                     NSURLErrorCallIsActive:
                    return "NETWORK_OFFLINE"
                case NSURLErrorAppTransportSecurityRequiresSecureConnection:
                    return "ATS_BLOCKED"
                case NSURLErrorCancelled:
                    return "HTTP_CANCELLED"
                case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed:
                    return "DNS_FAILED"
                case NSURLErrorCannotConnectToHost:
                    return "CONNECT_FAILED"
                case NSURLErrorSecureConnectionFailed,
                     NSURLErrorServerCertificateHasBadDate,
                     NSURLErrorServerCertificateUntrusted,
                     NSURLErrorServerCertificateHasUnknownRoot,
                     NSURLErrorServerCertificateNotYetValid:
                    return "TLS_ERROR"
                default:
                    break
                }
            }
            current = nsErr.userInfo[NSUnderlyingErrorKey] as? NSError
            depth += 1
        }
        return "NETWORK_ERROR"
    }

    func handleHttpFetch(callId: Int, payload: [String: Any]) {
        guard callId > 0 else { return }

        guard let urlStr = payload["url"] as? String,
              let url = URL(string: urlStr),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty else {
            resolve(callId: callId, result: ["__bridgeError": "网址格式不正确或暂不支持访问", "__bridgeCode": "INVALID_URL"])
            return
        }

        let urlComps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        if url.user != nil || url.password != nil || urlComps?.user != nil || urlComps?.password != nil {
            resolve(callId: callId, result: ["__bridgeError": "为了安全，网址中不能包含账号或密码", "__bridgeCode": "SSRF_BLOCKED"])
            return
        }

        let allowLanSync = (payload["allowLanSync"] as? Bool) ?? false
        // [TROUBLESHOOTING] 未登记的私网 IP 会返回 SSRF_BLOCKED；请先在设置中保存 pc_server_url 或启用 allowLanSync 白名单路径
        guard sessionDelegate.isAllowedRequestURL(url, allowLanSync: allowLanSync) else {
            resolve(callId: callId, result: ["__bridgeError": "当前局域网地址未在同步设置中登记，已被安全拦截", "__bridgeCode": "SSRF_BLOCKED"])
            return
        }

        let method = (payload["method"] as? String ?? "GET").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard Self.allowedHttpMethods.contains(method) else {
            resolve(callId: callId, result: ["__bridgeError": "不支持的网络请求方式", "__bridgeCode": "INVALID_METHOD"])
            return
        }

        let priority = (payload["priority"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let explicitTimeoutMs: Double? = {
            if let d = payload["timeoutMs"] as? Double, d.isFinite, d > 0 { return d }
            if let i = payload["timeoutMs"] as? Int, i > 0 { return Double(i) }
            if let n = payload["timeoutMs"] as? NSNumber, n.doubleValue.isFinite, n.doubleValue > 0 { return n.doubleValue }
            return nil
        }()
        let prelimTimeoutMs = explicitTimeoutMs ?? 10000.0
        let isRealtime = Self.isRealtimeRequest(
            url: url,
            priority: priority,
            allowLanSync: allowLanSync,
            safeTimeoutMs: prelimTimeoutMs
        )
        let targetSession = isRealtime ? realtimeSession : batchSession

        let safeTimeoutMs = explicitTimeoutMs ?? (isRealtime ? 6000.0 : 10000.0)
        let minTimeoutSec: Double = allowLanSync ? 0.8 : 2.0
        let maxTimeoutSec: Double = isRealtime ? 10.0 : 125.0
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: max(minTimeoutSec, min(maxTimeoutSec, safeTimeoutMs / 1000.0)))
        req.httpMethod = method
        req.setValue("no-cache, no-store, must-revalidate", forHTTPHeaderField: "Cache-Control")
        req.setValue("no-cache", forHTTPHeaderField: "Pragma")

        if let headers = payload["headers"] as? [String: Any] {
            let forbiddenHeaders: Set<String> = ["connection", "host", "content-length", "transfer-encoding"]
            for (k, v) in headers {
                let trimmedKey = k.trimmingCharacters(in: .whitespacesAndNewlines)
                let lowerKey = trimmedKey.lowercased()
                if trimmedKey.isEmpty || forbiddenHeaders.contains(lowerKey) || v is NSNull { continue }
                let cleanVal = String(describing: v)
                    .replacingOccurrences(of: "[\r\n]+", with: " ", options: .regularExpression)
                req.setValue(cleanVal, forHTTPHeaderField: trimmedKey)
            }
        }
        if method == "POST", let bodyStr = payload["body"] as? String {
            let bodyData = bodyStr.data(using: .utf8)
            if let bd = bodyData, bd.count > Self.maxRequestBodyBytes {
                resolve(callId: callId, result: ["__bridgeError": "请求体超过 2MB 安全上限"])
                return
            }
            req.httpBody = bodyData
        }

        pendingBatchFetches.removeAll { $0.callId == callId }
        pendingRealtimeFetches.removeAll { $0.callId == callId }
        if let existingEntry = activeTasks.removeValue(forKey: callId) {
            sessionDelegate.cancelStreamTask(session: existingEntry.session, taskIdentifier: existingEntry.task.taskIdentifier)
            existingEntry.task.cancel()
            if existingEntry.isRealtime {
                drainPendingRealtimeFetches()
            } else {
                drainPendingBatchFetches()
            }
        }

        let encodingHint = (payload["encoding"] as? String ?? "auto").lowercased()
        let reqGen = generation
        if isRealtime {
            let activeRealtimeCount = activeTasks.values.reduce(0) { $0 + ($1.isRealtime ? 1 : 0) }
            if activeRealtimeCount >= Self.maxConcurrentRealtimeFetches {
                pendingRealtimeFetches.append(PendingBatchFetch(
                    callId: callId,
                    req: req,
                    url: url,
                    method: method,
                    allowLanSync: allowLanSync,
                    encodingHint: encodingHint,
                    reqGen: reqGen
                ))
                return
            }
        } else {
            let activeBatchCount = activeTasks.values.reduce(0) { $0 + ($1.isRealtime ? 0 : 1) }
            if activeBatchCount >= Self.maxConcurrentHttpFetches {
                pendingBatchFetches.append(PendingBatchFetch(
                    callId: callId,
                    req: req,
                    url: url,
                    method: method,
                    allowLanSync: allowLanSync,
                    encodingHint: encodingHint,
                    reqGen: reqGen
                ))
                return
            }
        }
        startHttpDataTask(
            callId: callId,
            session: targetSession,
            isRealtime: isRealtime,
            req: req,
            url: url,
            method: method,
            allowLanSync: allowLanSync,
            encodingHint: encodingHint,
            reqGen: reqGen,
            attempt: 0
        )
    }

    func drainPendingBatchFetches() {
        while !pendingBatchFetches.isEmpty {
            let activeBatchCount = activeTasks.values.reduce(0) { $0 + ($1.isRealtime ? 0 : 1) }
            if activeBatchCount >= Self.maxConcurrentHttpFetches {
                break
            }
            let next = pendingBatchFetches.removeFirst()
            if next.reqGen != generation {
                continue
            }
            startHttpDataTask(
                callId: next.callId,
                session: batchSession,
                isRealtime: false,
                req: next.req,
                url: next.url,
                method: next.method,
                allowLanSync: next.allowLanSync,
                encodingHint: next.encodingHint,
                reqGen: next.reqGen,
                attempt: 0
            )
        }
    }

    func drainPendingRealtimeFetches() {
        while !pendingRealtimeFetches.isEmpty {
            let activeRealtimeCount = activeTasks.values.reduce(0) { $0 + ($1.isRealtime ? 1 : 0) }
            if activeRealtimeCount >= Self.maxConcurrentRealtimeFetches {
                break
            }
            let next = pendingRealtimeFetches.removeFirst()
            if next.reqGen != generation {
                continue
            }
            startHttpDataTask(
                callId: next.callId,
                session: realtimeSession,
                isRealtime: true,
                req: next.req,
                url: next.url,
                method: next.method,
                allowLanSync: next.allowLanSync,
                encodingHint: next.encodingHint,
                reqGen: next.reqGen,
                attempt: 0
            )
        }
    }

    private nonisolated static func isRealtimeRequest(
        url: URL,
        priority: String?,
        allowLanSync: Bool = false,
        safeTimeoutMs: Double = 6000
    ) -> Bool {
        guard safeTimeoutMs <= 10000 else {
            return false
        }
        if priority == "realtime" {
            return true
        }
        let normPath = url.path.lowercased()
        let lightProbePaths: Set<String> = [
            "/api/health",
            "/api/lan/discovery",
            "/api/lan/csrf"
        ]
        if lightProbePaths.contains(normPath) {
            return true
        }
        if allowLanSync, let host = url.host, SafeRedirectDelegate.isRFC1918OrLocalLanHost(host) {
            return false
        }
        if let host = url.host?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           Self.realtimeHosts.contains(host) {
            return true
        }
        return false
    }

    private nonisolated static func isNetworkConnectionLostError(_ error: Error) -> Bool {
        var current: NSError? = error as NSError
        var depth = 0
        while let nsErr = current, depth < 6 {
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorNetworkConnectionLost {
                return true
            }
            current = nsErr.userInfo[NSUnderlyingErrorKey] as? NSError
            depth += 1
        }
        return false
    }

    private func startHttpDataTask(
        callId: Int,
        session targetSession: URLSession,
        isRealtime: Bool,
        req: URLRequest,
        url: URL,
        method: String,
        allowLanSync: Bool,
        encodingHint: String,
        reqGen: Int,
        attempt: Int
    ) {
        let taskBox = WeakTaskBox()
        let delegate = self.sessionDelegate

        let task = targetSession.dataTask(with: req)
        taskBox.task = task
        let taskId = task.taskIdentifier
        delegate.registerStreamTask(session: targetSession, taskIdentifier: taskId, maxBytes: Self.maxResponseBytes) { [weak self] rawData, response, error, exceededLimit in
            let wasRedirectBlocked = delegate.consumeRedirectBlocked(session: targetSession, for: taskId)
            if exceededLimit || rawData.count > Self.maxResponseBytes {
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    guard let expectedTask = taskBox.task, self.activeTasks[callId]?.task === expectedTask else { return }
                    self.activeTasks.removeValue(forKey: callId)
                    if isRealtime { self.drainPendingRealtimeFetches() } else { self.drainPendingBatchFetches() }
                    self.resolve(callId: callId, result: ["__bridgeError": "返回的数据体积过大（超过 10MB），已取消读取", "__bridgeCode": "RESPONSE_TOO_LARGE"])
                }
                return
            }

            if let error = error {
                if method == "GET" && attempt == 0 && Self.isNetworkConnectionLostError(error) {
                    Task { @MainActor [weak self] in
                        guard let self = self, self.generation == reqGen else { return }
                        guard let expectedTask = taskBox.task, self.activeTasks[callId]?.task === expectedTask else { return }
                        try? await Task.sleep(nanoseconds: 150_000_000)
                        guard !Task.isCancelled, self.generation == reqGen else { return }
                        guard self.activeTasks[callId]?.task === expectedTask else { return }
                        self.startHttpDataTask(
                            callId: callId,
                            session: targetSession,
                            isRealtime: isRealtime,
                            req: req,
                            url: url,
                            method: method,
                            allowLanSync: allowLanSync,
                            encodingHint: encodingHint,
                            reqGen: reqGen,
                            attempt: 1
                        )
                    }
                    return
                }
                let errCode = Self.classifyNetworkError(error)
                let errMsg: String
                switch errCode {
                case "HTTP_TIMEOUT": errMsg = "网络请求超时，请检查网络后重试"
                case "NETWORK_OFFLINE": errMsg = "当前网络未连接，请检查 Wi-Fi 或移动数据"
                case "HTTP_CANCELLED": errMsg = "请求已取消"
                default: errMsg = "网络连接异常，请稍后重试"
                }
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    guard let expectedTask = taskBox.task, self.activeTasks[callId]?.task === expectedTask else { return }
                    self.activeTasks.removeValue(forKey: callId)
                    if isRealtime { self.drainPendingRealtimeFetches() } else { self.drainPendingBatchFetches() }
                    self.resolve(callId: callId, result: ["__bridgeError": errMsg, "__bridgeCode": errCode])
                }
                return
            }

            let httpRes = response as? HTTPURLResponse
            let status = httpRes?.statusCode ?? 0
            if wasRedirectBlocked && (300...399).contains(status) {
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    guard let expectedTask = taskBox.task, self.activeTasks[callId]?.task === expectedTask else { return }
                    self.activeTasks.removeValue(forKey: callId)
                    if isRealtime { self.drainPendingRealtimeFetches() } else { self.drainPendingBatchFetches() }
                    self.resolve(callId: callId, result: ["__bridgeError": "重定向目标不安全或超限，已拦截", "__bridgeCode": "REDIRECT_BLOCKED"])
                }
                return
            }
            let rawFinalUrl = httpRes?.url?.absoluteString ?? response?.url?.absoluteString ?? url.absoluteString
            let finalUrl = Self.redactSensitiveText(rawFinalUrl)
            let sensitiveRespHeaders: Set<String> = ["set-cookie", "authorization", "proxy-authenticate", "www-authenticate"]
            var respHeaders: [String: String] = [:]
            if let all = httpRes?.allHeaderFields {
                for (k, v) in all {
                    let lk = String(describing: k).lowercased()
                    if sensitiveRespHeaders.contains(lk) { continue }
                    respHeaders[lk] = String(describing: v)
                }
            }
            let ct = respHeaders["content-type"]?.lowercased() ?? ""
            let decoded = Self.decodeText(data: rawData, hint: encodingHint, contentType: ct)
            let ok = (200...299).contains(status)
            let headersCopy = respHeaders

            Task { @MainActor [weak self] in
                guard let self = self, self.generation == reqGen else { return }
                guard let expectedTask = taskBox.task, self.activeTasks[callId]?.task === expectedTask else { return }
                self.activeTasks.removeValue(forKey: callId)
                if isRealtime { self.drainPendingRealtimeFetches() } else { self.drainPendingBatchFetches() }
                self.resolve(callId: callId, result: [
                    "ok": ok,
                    "status": status,
                    "text": decoded,
                    "headers": headersCopy,
                    "finalUrl": finalUrl
                ])
            }
        }
        if allowLanSync {
            sessionDelegate.markLanAuthorized(session: targetSession, taskIdentifier: taskId)
        }
        activeTasks[callId] = ActiveHttpTask(session: targetSession, task: task, isRealtime: isRealtime)
        task.resume()
    }

    private nonisolated static func stripBOM(_ str: String) -> String {
        str.hasPrefix("\u{FEFF}") ? String(str.dropFirst()) : str
    }

    private nonisolated static func decodeGB18030ByteSafe(_ data: Data) -> String {
        let cfEnc = CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)
        let nsEnc = CFStringConvertEncodingToNSStringEncoding(cfEnc)
        let gbkEnc = String.Encoding(rawValue: nsEnc)
        return decodeGB18030LossyByLine(data, nsEnc: nsEnc, gbkEnc: gbkEnc)
    }
    private nonisolated static func decodeGB18030LossyByLine(
        _ data: Data,
        nsEnc: UInt,
        gbkEnc: String.Encoding
    ) -> String {
        let lossyOpts: [StringEncodingDetectionOptionsKey: Any] = [
            .suggestedEncodingsKey: [nsEnc],
            .useOnlySuggestedEncodingsKey: true,
            .allowLossyKey: true
        ]
        let chunks = data.split(separator: 0x0A, omittingEmptySubsequences: false)
        let decodedLines = chunks.map { slice -> String in
            let d = Data(slice)
            if let exact = String(data: d, encoding: gbkEnc) {
                return exact
            }
            var converted: NSString?
            let detected = NSString.stringEncoding(
                for: d,
                encodingOptions: lossyOpts,
                convertedString: &converted,
                usedLossyConversion: nil
            )
            if detected != 0, let str = converted as String? {
                return str
            }
            return String(decoding: d, as: UTF8.self)
        }
        return decodedLines.joined(separator: "\n")
    }

    private nonisolated static func decodeText(data: Data, hint: String, contentType: String) -> String {
        let wantGBK = hint.contains("gb") || (hint == "auto" && (contentType.contains("gbk") || contentType.contains("gb2312") || contentType.contains("gb18030")))
        if wantGBK {
            let cfEnc = CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)
            let nsEnc = CFStringConvertEncodingToNSStringEncoding(cfEnc)
            let gbkEnc = String.Encoding(rawValue: nsEnc)
            if let s = String(data: data, encoding: gbkEnc) {
                return stripBOM(s)
            }
            return stripBOM(decodeGB18030LossyByLine(data, nsEnc: nsEnc, gbkEnc: gbkEnc))
        }
        if let utf8 = String(data: data, encoding: .utf8) {
            return stripBOM(utf8)
        }
        let explicitUTF8 = (hint == "utf-8" || hint == "utf8")
        if !explicitUTF8 {
            let cfEnc = CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue)
            let nsEnc = CFStringConvertEncodingToNSStringEncoding(cfEnc)
            let gbkEnc = String.Encoding(rawValue: nsEnc)
            if let gbk = String(data: data, encoding: gbkEnc) {
                return stripBOM(gbk)
            }
            return stripBOM(decodeGB18030LossyByLine(data, nsEnc: nsEnc, gbkEnc: gbkEnc))
        }
        return stripBOM(String(decoding: data, as: UTF8.self))
    }

    // MARK: - v18.5.0 Dual-Track LAN Desktop Auto-Discovery (Bonjour _haozi._tcp + Concurrent /24 Subnet Probe)
    nonisolated static func localWiFiIPv4Info() -> (ip: String, prefix: String)? {
        var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddrPtr) == 0, let firstAddr = ifaddrPtr else {
            return nil
        }
        defer { freeifaddrs(ifaddrPtr) }

        var fallback: (ip: String, prefix: String)? = nil
        var ptr: UnsafeMutablePointer<ifaddrs>? = firstAddr
        while let current = ptr {
            let iface = current.pointee
            ptr = iface.ifa_next

            guard let namePtr = iface.ifa_name else { continue }
            let ifName = String(cString: namePtr)
            guard ifName.hasPrefix("en") else { continue }
            let flags = Int32(iface.ifa_flags)
            let isUpAndRunning = (flags & IFF_UP) != 0 && (flags & IFF_RUNNING) != 0 && (flags & IFF_LOOPBACK) == 0
            guard isUpAndRunning,
                  let addrPtr = iface.ifa_addr,
                  addrPtr.pointee.sa_family == UInt8(AF_INET) else {
                continue
            }

            var hostBuf = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            let status = getnameinfo(
                addrPtr,
                socklen_t(addrPtr.pointee.sa_len),
                &hostBuf,
                socklen_t(hostBuf.count),
                nil,
                0,
                NI_NUMERICHOST
            )
            guard status == 0 else { continue }
            let ip = String(cString: hostBuf)
            let parts = ip.split(separator: ".").compactMap { UInt8($0) }
            guard parts.count == 4 else { continue }
            let b0 = parts[0]
            let b1 = parts[1]
            let b2 = parts[2]
            let isRFC1918 = (b0 == 10)
                || (b0 == 172 && (b1 & 0xF0) == 16)
                || (b0 == 192 && b1 == 168)
            guard isRFC1918 else { continue }
            let info = (ip: ip, prefix: "\(b0).\(b1).\(b2).")
            if ifName == "en0" {
                return info
            }
            if fallback == nil {
                fallback = info
            }
        }
        return fallback
    }

    private struct DiscoveredLanPeer: Sendable {
        var name: String
        var ip: String
        var port: Int
        var url: String
        var version: String
        var via: String

        func toDictionary() -> [String: Any] {
            [
                "name": name,
                "ip": ip,
                "port": port,
                "url": url,
                "version": version,
                "via": via
            ]
        }
    }

    private final class LanDiscoveryStateBox: @unchecked Sendable {
        private let lock = NSLock()
        private var peersByUrl: [String: DiscoveredLanPeer] = [:]
        private var peerOrder: [String] = []
        private var hasError = false
        private var finished = false
        private var earlyFinishScheduled = false
        private var browser: NWBrowser?
        private var scanTask: Task<Void, Never>?
        private var scanSession: URLSession?

        func attachBrowser(_ newBrowser: NWBrowser) {
            lock.lock()
            let alreadyFinished = finished
            if !alreadyFinished {
                browser = newBrowser
            }
            lock.unlock()
            if alreadyFinished {
                newBrowser.cancel()
            }
        }

        func attachScan(task: Task<Void, Never>, session: URLSession) {
            lock.lock()
            let alreadyFinished = finished
            if !alreadyFinished {
                scanTask = task
                scanSession = session
            }
            lock.unlock()
            if alreadyFinished {
                task.cancel()
                session.invalidateAndCancel()
            }
        }

        /// Merges a discovered peer deduplicated by `url`. Returns true if this is the first peer discovered and early-finish should be scheduled.
        func mergePeer(_ peer: DiscoveredLanPeer) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard !finished, !peer.url.isEmpty else { return false }
            if var existing = peersByUrl[peer.url] {
                if existing.name.isEmpty && !peer.name.isEmpty {
                    existing.name = peer.name
                }
                if existing.version.isEmpty && !peer.version.isEmpty {
                    existing.version = peer.version
                }
                if !existing.via.contains(peer.via) {
                    existing.via = "\(existing.via)+\(peer.via)"
                }
                peersByUrl[peer.url] = existing
                return false
            } else {
                peersByUrl[peer.url] = peer
                peerOrder.append(peer.url)
                if !earlyFinishScheduled {
                    earlyFinishScheduled = true
                    return true
                }
                return false
            }
        }

        func markError() {
            lock.lock()
            hasError = true
            lock.unlock()
        }

        func isFinished() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return finished
        }

        func hasAnyPeer() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return !peerOrder.isEmpty
        }

        func finishOnce() -> ([DiscoveredLanPeer], Bool, NWBrowser?, Task<Void, Never>?, URLSession?)? {
            lock.lock()
            defer { lock.unlock() }
            if finished { return nil }
            finished = true
            let ordered = peerOrder.compactMap { peersByUrl[$0] }
            let activeBrowser = browser
            let task = scanTask
            let session = scanSession
            browser = nil
            scanTask = nil
            scanSession = nil
            return (ordered, hasError, activeBrowser, task, session)
        }
    }

    private nonisolated static func probeLanPeer(
        session: URLSession,
        ip: String,
        port: Int
    ) async -> DiscoveredLanPeer? {
        guard !Task.isCancelled,
              let url = URL(string: "http://\(ip):\(port)/api/lan/discovery") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 0.45)
        req.httpMethod = "GET"
        req.setValue("no-cache, no-store, must-revalidate", forHTTPHeaderField: "Cache-Control")
        req.setValue("no-cache", forHTTPHeaderField: "Pragma")

        do {
            let (asyncBytes, response) = try await session.bytes(for: req)
            guard let httpRes = response as? HTTPURLResponse,
                  (200...299).contains(httpRes.statusCode) else {
                return nil
            }
            let maxProbeBytes = 16384
            if httpRes.expectedContentLength > Int64(maxProbeBytes) {
                return nil
            }
            var data = Data()
            data.reserveCapacity(min(maxProbeBytes, max(256, Int(httpRes.expectedContentLength))))
            for try await byte in asyncBytes {
                if Task.isCancelled || data.count >= maxProbeBytes {
                    return nil
                }
                data.append(byte)
            }
            guard !data.isEmpty,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return nil
            }
            let okFlag = (obj["ok"] as? Bool) ?? ((obj["ok"] as? NSNumber)?.boolValue ?? false)
            let serviceType = (obj["service_type"] as? String) ?? ""
            guard okFlag, serviceType == "_haozi._tcp" else {
                return nil
            }
            let rawName = ((obj["name"] as? String) ?? (obj["hostname"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let name = rawName.isEmpty ? "浩子桌面端 (\(ip))" : rawName
            let version = ((obj["version"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedPort: Int
            if let p = obj["port"] as? Int, (1...65535).contains(p) {
                resolvedPort = p
            } else {
                resolvedPort = port
            }
            return DiscoveredLanPeer(
                name: name,
                ip: ip,
                port: resolvedPort,
                url: "http://\(ip):\(resolvedPort)",
                version: version,
                via: "subnet"
            )
        } catch {
            return nil
        }
    }

    func handleDiscoverLanPeers(callId: Int, payload: [String: Any]) {
        let timeoutMs = Self.safeInt(from: payload["timeoutMs"], default: 3600, min: 800, max: 6000)
        let reqGen = generation
        let wifiInfo = Self.localWiFiIPv4Info()
        let localIp = wifiInfo?.ip ?? ""

        let params = NWParameters()
        params.includePeerToPeer = true
        // [CONTRACT] Track A Bonjour 服务发现 (_haozi._tcp)，需与 Info.plist NSBonjourServices 及电脑端广播类型一致
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_haozi._tcp", domain: nil), using: params)
        let registry = activeBrowsers
        let queue = DispatchQueue(label: "com.haozi.bonjour.discover")
        let stateBox = LanDiscoveryStateBox()
        stateBox.attachBrowser(browser)
        let browserToken = activeBrowsers.add {
            if let (_, _, activeBrowser, scanTask, scanSession) = stateBox.finishOnce() {
                activeBrowser?.cancel()
                scanTask?.cancel()
                scanSession?.invalidateAndCancel()
            }
        }

        let finish: @Sendable () -> Void = { [weak self] in
            guard let (snapshot, failedWithError, activeBrowser, scanTask, scanSession) = stateBox.finishOnce() else { return }
            activeBrowser?.cancel()
            registry.remove(browserToken)
            scanTask?.cancel()
            scanSession?.invalidateAndCancel()
            Task { @MainActor [weak self] in
                guard let self = self, self.generation == reqGen else { return }
                let peerDicts = snapshot.map { $0.toDictionary() }
                if peerDicts.isEmpty && failedWithError {
                    self.resolve(callId: callId, result: [
                        "ok": false,
                        "serviceType": "_haozi._tcp",
                        "peers": [],
                        "localIp": localIp,
                        "localNetworkDenied": true,
                        "permissionPending": true,
                        "error": "等待或未获本地网络权限，请在弹窗允许访问本地网络后自动重试"
                    ])
                } else {
                    self.resolve(callId: callId, result: [
                        "ok": true,
                        "serviceType": "_haozi._tcp",
                        "peers": peerDicts,
                        "localIp": localIp
                    ])
                }
            }
        }

        let scheduleEarlyFinish: @Sendable () -> Void = {
            queue.asyncAfter(deadline: .now() + .milliseconds(300)) {
                finish()
            }
        }

        // Track A: Bonjour (_haozi._tcp)
        browser.browseResultsChangedHandler = { results, _ in
            for r in results {
                if case let .service(name: name, type: _, domain: _, interface: _) = r.endpoint,
                   case let .bonjour(txt) = r.metadata {
                    let ver = (txt["v"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if let rawIp = txt["ip"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                       SafeRedirectDelegate.isLiteralRFC1918OrULAIP(rawIp),
                       let pt = txt["port"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                       let ptNum = Int(pt), (1...65535).contains(ptNum) {
                        let cleanIp = (rawIp.hasPrefix("[") && rawIp.hasSuffix("]"))
                            ? String(rawIp.dropFirst().dropLast())
                            : rawIp
                        let hostFmt = cleanIp.contains(":") ? "[\(cleanIp)]" : cleanIp
                        let peer = DiscoveredLanPeer(
                            name: name,
                            ip: cleanIp,
                            port: ptNum,
                            url: "http://\(hostFmt):\(ptNum)",
                            version: ver,
                            via: "bonjour"
                        )
                        if stateBox.mergePeer(peer) {
                            scheduleEarlyFinish()
                        }
                    }
                }
            }
        }

        browser.stateUpdateHandler = { state in
            switch state {
            case .failed, .waiting:
                stateBox.markError()
                if localIp.isEmpty {
                    finish()
                }
            default:
                break
            }
        }

        browser.start(queue: queue)

        // Track B: Concurrent /24 Wi-Fi subnet probe (max 48 concurrent, proximity-sorted octets, ports [8765, 8766])
        if let wifi = wifiInfo {
            let scanCfg = URLSessionConfiguration.ephemeral
            scanCfg.waitsForConnectivity = false
            scanCfg.timeoutIntervalForRequest = 0.45
            scanCfg.timeoutIntervalForResource = 0.65
            scanCfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            scanCfg.urlCache = nil
            scanCfg.httpCookieStorage = nil
            scanCfg.httpMaximumConnectionsPerHost = 2
            final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
                func urlSession(
                    _ session: URLSession,
                    task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void
                ) {
                    completionHandler(nil)
                }
            }
            let scanSession = URLSession(configuration: scanCfg, delegate: NoRedirectDelegate(), delegateQueue: nil)

            let scanTask = Task.detached(priority: .userInitiated) {
                let localOctet = Int(wifi.ip.split(separator: ".").last.flatMap { UInt8($0) } ?? 1)
                let sortedOctets = (1...254).sorted { lhs, rhs in
                    let dl = abs(lhs - localOctet)
                    let dr = abs(rhs - localOctet)
                    return dl != dr ? dl < dr : lhs < rhs
                }
                var targets: [(ip: String, port: Int)] = []
                targets.reserveCapacity(508)
                for octet in sortedOctets {
                    let candidateIP = "\(wifi.prefix)\(octet)"
                    if candidateIP == wifi.ip { continue }
                    for port in [8765, 8766] {
                        targets.append((ip: candidateIP, port: port))
                    }
                }

                await withTaskGroup(of: DiscoveredLanPeer?.self) { group in
                    let maxConcurrency = 48
                    var nextIndex = 0
                    while nextIndex < targets.count && nextIndex < maxConcurrency {
                        let target = targets[nextIndex]
                        nextIndex += 1
                        group.addTask {
                            await Self.probeLanPeer(session: scanSession, ip: target.ip, port: target.port)
                        }
                    }
                    while let maybePeer = await group.next() {
                        if let peer = maybePeer {
                            if stateBox.mergePeer(peer) {
                                scheduleEarlyFinish()
                            }
                        }
                        if stateBox.isFinished() || Task.isCancelled {
                            group.cancelAll()
                            break
                        }
                        if nextIndex < targets.count {
                            let target = targets[nextIndex]
                            nextIndex += 1
                            group.addTask {
                                await Self.probeLanPeer(session: scanSession, ip: target.ip, port: target.port)
                            }
                        }
                    }
                }

                if !stateBox.isFinished() {
                    if stateBox.hasAnyPeer() {
                        finish()
                    } else {
                        queue.asyncAfter(deadline: .now() + .milliseconds(200)) {
                            finish()
                        }
                    }
                }
            }
            stateBox.attachScan(task: scanTask, session: scanSession)
        }

        queue.asyncAfter(deadline: .now() + .milliseconds(timeoutMs)) {
            finish()
        }
    }
}

/// v25.3.1 QuoteGuardian: Isolated ephemeral URLSession with in-memory cookie jar
/// strictly scoped to Yahoo Finance cookie+crumb handshake (fc.yahoo.com -> getcrumb -> v7/finance/quote).
private actor YahooCrumbSession {
    static let shared = YahooCrumbSession()

    private let session: URLSession
    private var cachedCrumb: String = ""
    private var crumbFetchedAt: Date = .distantPast
    private var inFlightCrumbTask: Task<String, Never>?
    private let ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1"
    private static let queryValueAllowed: CharacterSet = {
        var cs = CharacterSet.urlQueryAllowed
        cs.remove(charactersIn: "+/&=?#%")
        return cs
    }()

    init() {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.waitsForConnectivity = false
        cfg.timeoutIntervalForRequest = 6
        cfg.timeoutIntervalForResource = 10
        cfg.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        cfg.urlCache = nil
        cfg.httpCookieAcceptPolicy = .always
        cfg.httpShouldSetCookies = true
        self.session = URLSession(configuration: cfg)
    }

    private nonisolated static func readBoundedResponse(
        session: URLSession,
        request: URLRequest,
        maxBytes: Int
    ) async throws -> (data: Data, response: HTTPURLResponse, exceeded: Bool)? {
        let (asyncBytes, resp) = try await session.bytes(for: request)
        guard let http = resp as? HTTPURLResponse else {
            return nil
        }
        if http.expectedContentLength > Int64(maxBytes) {
            return (Data(), http, true)
        }
        var buffer = Data()
        let initialCap = http.expectedContentLength > 0
            ? min(Int(http.expectedContentLength), maxBytes)
            : min(16384, maxBytes)
        if initialCap > 0 {
            buffer.reserveCapacity(initialCap)
        }
        for try await byte in asyncBytes {
            if Task.isCancelled {
                throw CancellationError()
            }
            if buffer.count >= maxBytes {
                return (buffer, http, true)
            }
            buffer.append(byte)
        }
        return (buffer, http, false)
    }

    private nonisolated static func performCrumbFetch(session: URLSession, ua: String) async -> String {
        if Task.isCancelled { return "" }
        if let fcUrl = URL(string: "https://fc.yahoo.com") {
            var fcReq = URLRequest(url: fcUrl, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 4.5)
            fcReq.setValue(ua, forHTTPHeaderField: "User-Agent")
            fcReq.setValue("text/html,application/xhtml+xml,*/*;q=0.8", forHTTPHeaderField: "Accept")
            _ = try? await readBoundedResponse(session: session, request: fcReq, maxBytes: 16384)
        }
        for host in ["query1.finance.yahoo.com", "query2.finance.yahoo.com"] {
            if Task.isCancelled { return "" }
            guard let crumbUrl = URL(string: "https://\(host)/v1/test/getcrumb") else { continue }
            var req = URLRequest(url: crumbUrl, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 4.5)
            req.setValue(ua, forHTTPHeaderField: "User-Agent")
            req.setValue("*/*", forHTTPHeaderField: "Accept")
            if let res = try? await readBoundedResponse(session: session, request: req, maxBytes: 4096),
               !res.exceeded,
               res.response.statusCode == 200,
               let txt = String(data: res.data, encoding: .utf8) {
                let c = txt.trimmingCharacters(in: .whitespacesAndNewlines)
                if !c.isEmpty && c.count <= 64 && !c.contains("<") {
                    return c
                }
            }
        }
        return ""
    }

    private final class CrumbWaitBox: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<String, Never>?
        private var finished = false

        func store(_ cont: CheckedContinuation<String, Never>) {
            lock.lock()
            if finished {
                lock.unlock()
                cont.resume(returning: "")
                return
            }
            continuation = cont
            lock.unlock()
        }

        func resumeOnce(_ value: String) {
            lock.lock()
            guard !finished else {
                lock.unlock()
                return
            }
            finished = true
            let cont = continuation
            continuation = nil
            lock.unlock()
            cont?.resume(returning: value)
        }
    }

    private func finishCrumbFetch(task: Task<String, Never>, crumb: String) {
        if inFlightCrumbTask == task {
            inFlightCrumbTask = nil
        }
        if !crumb.isEmpty {
            cachedCrumb = crumb
            crumbFetchedAt = Date()
        }
    }

    private func awaitCrumbTask(_ task: Task<String, Never>) async -> String {
        if Task.isCancelled { return "" }
        let box = CrumbWaitBox()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { cont in
                box.store(cont)
                Task {
                    let value = await task.value
                    box.resumeOnce(value)
                }
            }
        } onCancel: {
            box.resumeOnce("")
        }
    }

    private func refreshCrumb() async -> String {
        if Task.isCancelled { return "" }
        let task: Task<String, Never>
        if let existing = inFlightCrumbTask {
            task = existing
        } else {
            let newTask = Task<String, Never> { [session, ua] in
                await Self.performCrumbFetch(session: session, ua: ua)
            }
            inFlightCrumbTask = newTask
            task = newTask
            Task { [weak self] in
                let fetched = await newTask.value
                await self?.finishCrumbFetch(task: newTask, crumb: fetched)
            }
        }
        return await awaitCrumbTask(task)
    }

    private func getValidCrumb(forceRefresh: Bool) async -> String {
        if !forceRefresh && !cachedCrumb.isEmpty && Date().timeIntervalSince(crumbFetchedAt) < 1500 {
            return cachedCrumb
        }
        return await refreshCrumb()
    }

    func fetchQuote(symbol: String, maxBytes: Int = HaoziNativeBridge.maxResponseBytes) async -> (ok: Bool, status: Int, text: String) {
        let trimmedSym = symbol.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedSym.isEmpty else {
            return (false, 400, "")
        }
        var lastStatus = 502
        var crumb = await getValidCrumb(forceRefresh: false)
        for attempt in 0..<2 {
            if Task.isCancelled {
                return (false, 499, "")
            }
            if crumb.isEmpty {
                crumb = await getValidCrumb(forceRefresh: true)
            }
            guard !crumb.isEmpty else {
                return (false, 401, "")
            }
            for host in ["query1.finance.yahoo.com", "query2.finance.yahoo.com"] {
                if Task.isCancelled {
                    return (false, 499, "")
                }
                guard let encSym = trimmedSym.addingPercentEncoding(withAllowedCharacters: Self.queryValueAllowed),
                      let encCrumb = crumb.addingPercentEncoding(withAllowedCharacters: Self.queryValueAllowed) else {
                    continue
                }
                var components = URLComponents()
                components.scheme = "https"
                components.host = host
                components.path = "/v7/finance/quote"
                components.percentEncodedQuery = "symbols=\(encSym)&crumb=\(encCrumb)"
                guard let url = components.url else { continue }
                var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 5.5)
                req.setValue(ua, forHTTPHeaderField: "User-Agent")
                req.setValue("application/json", forHTTPHeaderField: "Accept")
                if let res = try? await Self.readBoundedResponse(session: session, request: req, maxBytes: maxBytes) {
                    lastStatus = res.response.statusCode
                    if res.exceeded {
                        return (false, 413, "")
                    }
                    let body = String(data: res.data, encoding: .utf8) ?? ""
                    if res.response.statusCode == 200 && body.contains("quoteResponse") {
                        return (true, 200, body)
                    }
                    if (res.response.statusCode == 401 || res.response.statusCode == 403) && attempt == 0 {
                        crumb = ""
                        break
                    }
                }
            }
        }
        return (false, lastStatus, "")
    }
}

extension HaoziNativeBridge {
    func handleYahooQuote(callId: Int, payload: [String: Any]) {
        guard callId > 0 else { return }
        let rawSym = (payload["symbol"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let allowedChars = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-^=")
        guard !rawSym.isEmpty, rawSym.count <= 24, rawSym.unicodeScalars.allSatisfy({ allowedChars.contains($0) }) else {
            resolve(callId: callId, result: ["ok": false, "status": 400, "text": ""])
            return
        }
        activeYahooTasks.removeValue(forKey: callId)?.cancel()
        let reqGen = generation
        let maxBytes = Self.maxResponseBytes
        let task = Task { [weak self] in
            let res = await YahooCrumbSession.shared.fetchQuote(symbol: rawSym, maxBytes: maxBytes)
            await MainActor.run {
                guard let self else { return }
                guard !Task.isCancelled, self.generation == reqGen else { return }
                self.activeYahooTasks.removeValue(forKey: callId)
                self.resolve(callId: callId, result: [
                    "ok": res.ok,
                    "status": res.status,
                    "text": res.text
                ])
            }
        }
        activeYahooTasks[callId] = task
    }
}

