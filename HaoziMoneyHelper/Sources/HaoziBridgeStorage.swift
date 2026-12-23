// =============================================================================
// @MODULE: HaoziBridgeStorage (本地 JSON 原子持久化、存储配额守卫与原生 64MB 文件导出)
// @RESPONSIBILITY: 负责 Application Support/HaoziData 串行原子读写、旧目录无损迁移、32MB 总配额(含 4MB 核心预留)治理、WidgetKit 节流快照同步，以及基于 UIActivityViewController 的大体积缓存包(最大 64MB)原生导出。
// @DO_NOT_DELETE: 严禁删除 maxShareBytes (64MB) 与 maxStorageFileBytes (2MB) 边界检查、严禁移除 isExcludedFromBackup = true 及 completeFileProtectionUntilFirstUserAuthentication 保护属性，严禁缩短分享临时目录 45s 延迟清理。
// @TROUBLESHOOTING: 若大缓存包导出失败，检查 payload UTF-8 字节数是否超过 64MB 或当前 topViewController 是否正被占用；若报 STORAGE_QUOTA_EXCEEDED，在快捷工具箱清理非核心离线缓存释放 28MB 软配额。
// =============================================================================

import CryptoKit
import Darwin
import Foundation
import UIKit
import WebKit
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Thread-safe waiter queue so all concurrent `flushStorage` callers are resumed even if the bridge deallocates mid-flush.
final class HaoziFlushWaiterBox: @unchecked Sendable {
    private let lock = NSLock()
    private var waiters: [@MainActor @Sendable () -> Void] = []

    var isEmpty: Bool {
        lock.lock()
        defer { lock.unlock() }
        return waiters.isEmpty
    }

    func append(_ waiter: @escaping @MainActor @Sendable () -> Void) {
        lock.lock()
        waiters.append(waiter)
        lock.unlock()
    }

    func drain() -> [@MainActor @Sendable () -> Void] {
        lock.lock()
        let out = waiters
        waiters.removeAll()
        lock.unlock()
        return out
    }
}

// MARK: - HaoziNativeBridge + Local Storage, Snapshot Persistence, Cache Cleanup & File Sharing
extension HaoziNativeBridge {
    final class AtomicBoolBox: @unchecked Sendable {
        private let lock = NSLock()
        private var flag: Bool

        init(_ initial: Bool = false) {
            self.flag = initial
        }

        func get() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return flag
        }

        func set(_ newValue: Bool) {
            lock.lock()
            flag = newValue
            lock.unlock()
        }
    }
    final class StorageBytesCache: @unchecked Sendable {
        private let lock = NSLock()
        private var cachedTotalStorageBytes: Int?

        func set(_ totalBytes: Int) {
            lock.lock()
            cachedTotalStorageBytes = max(0, totalBytes)
            lock.unlock()
        }

        func getOrCompute(_ compute: () -> Int) -> Int {
            lock.lock()
            if let existing = cachedTotalStorageBytes {
                lock.unlock()
                return existing
            }
            lock.unlock()
            let computed = max(0, compute())
            lock.lock()
            if cachedTotalStorageBytes == nil {
                cachedTotalStorageBytes = computed
            }
            let result = cachedTotalStorageBytes ?? computed
            lock.unlock()
            return result
        }

        func adjust(by delta: Int) {
            lock.lock()
            if let current = cachedTotalStorageBytes {
                cachedTotalStorageBytes = max(0, current + delta)
            }
            lock.unlock()
        }
    }

    func flushStorage(completion: @escaping @MainActor @Sendable () -> Void) {
        if !activeFlushWaiters.isEmpty {
            activeFlushWaiters.append(completion)
            return
        }
        let targetGen = storageWriteGeneration
        let now = ProcessInfo.processInfo.systemUptime
        if targetGen == lastFlushedGeneration,
           lastStorageFlushCompletedUptime > 0,
           (now - lastStorageFlushCompletedUptime) < 1.0 {
            completion()
            return
        }
        activeFlushWaiters.append(completion)
        enqueueFlushBarrier(targetGen: targetGen, waiterBox: activeFlushWaiters)
    }

    private func enqueueFlushBarrier(
        targetGen: UInt64,
        waiterBox: HaoziFlushWaiterBox
    ) {
        let group = DispatchGroup()
        group.enter()
        storageQueue.async(flags: .barrier) {
            group.leave()
        }
        group.enter()
        widgetSyncQueue.async(flags: .barrier) {
            group.leave()
        }
        group.notify(queue: DispatchQueue.main) { [weak self] in
            Task { @MainActor [weak self] in
                guard let self = self else {
                    for waiter in waiterBox.drain() {
                        waiter()
                    }
                    return
                }
                self.lastFlushedGeneration = targetGen
                if self.storageWriteGeneration != targetGen {
                    let nextGen = self.storageWriteGeneration
                    self.enqueueFlushBarrier(targetGen: nextGen, waiterBox: waiterBox)
                    return
                }
                self.lastStorageFlushCompletedUptime = ProcessInfo.processInfo.systemUptime
                for waiter in waiterBox.drain() {
                    waiter()
                }
            }
        }
    }

    func flushStorageSync(timeoutSeconds: TimeInterval = 1.5) {
        let targetGen = storageWriteGeneration
        let boundedTimeout = max(0.1, min(timeoutSeconds, 2.0))
        let group = DispatchGroup()
        group.enter()
        storageQueue.async(flags: .barrier) {
            group.leave()
        }
        group.enter()
        widgetSyncQueue.async(flags: .barrier) {
            group.leave()
        }
        if group.wait(timeout: .now() + boundedTimeout) == .success {
            lastFlushedGeneration = targetGen
            lastStorageFlushCompletedUptime = ProcessInfo.processInfo.systemUptime
        }
    }

    /// Unified out-of-space detector covering Cocoa, POSIX (ENOSPC/EDQUOT), and NSUnderlyingErrorKey chain.
    private nonisolated static func isOutOfSpaceError(_ error: Error) -> Bool {
        var current: NSError? = error as NSError
        var depth = 0
        while let nsErr = current, depth < 6 {
            if nsErr.domain == NSCocoaErrorDomain && nsErr.code == NSFileWriteOutOfSpaceError {
                return true
            }
            if nsErr.domain == NSPOSIXErrorDomain && (nsErr.code == Int(ENOSPC) || nsErr.code == Int(EDQUOT)) {
                return true
            }
            current = nsErr.userInfo[NSUnderlyingErrorKey] as? NSError
            depth += 1
        }
        return false
    }

    private nonisolated static func isNoSuchFileError(_ error: Error) -> Bool {
        var current: NSError? = error as NSError
        var depth = 0
        while let nsErr = current, depth < 6 {
            if nsErr.domain == NSCocoaErrorDomain && (nsErr.code == NSFileReadNoSuchFileError || nsErr.code == NSFileNoSuchFileError) {
                return true
            }
            if nsErr.domain == NSPOSIXErrorDomain && nsErr.code == Int(ENOENT) {
                return true
            }
            current = nsErr.userInfo[NSUnderlyingErrorKey] as? NSError
            depth += 1
        }
        return false
    }

    // [DO_NOT_DELETE] 启用首次解锁后可用保护并排除 iCloud 备份，避免大型行情/缓存文件撑爆用户 iCloud 空间
    nonisolated static func ensureDataDirectory(at dir: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(
            at: dir,
            withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        var mutableDir = dir
        try? mutableDir.setResourceValues(rv)
    }

    nonisolated static func migrateLegacyDataIfNeeded(from legacyDir: URL, to newDir: URL) {
        if UserDefaults.standard.bool(forKey: legacyMigrationDoneKey) {
            return
        }
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: legacyDir.path, isDirectory: &isDir), isDir.boolValue else {
            UserDefaults.standard.set(true, forKey: legacyMigrationDoneKey)
            return
        }
        try? ensureDataDirectory(at: newDir)
        guard let items = try? fm.contentsOfDirectory(
            at: legacyDir,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        var allMigrated = true
        for item in items {
            if item.lastPathComponent.hasPrefix(".") { continue }
            let dest = newDir.appendingPathComponent(item.lastPathComponent)
            if !fm.fileExists(atPath: dest.path) {
                do {
                    try fm.moveItem(at: item, to: dest)
                    try? fm.setAttributes(
                        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                        ofItemAtPath: dest.path
                    )
                } catch {
                    // Fallback: copy to hidden temp file, then atomically move/replace into destination
                    let tmpDest = newDir.appendingPathComponent(".\(item.lastPathComponent).migtmp.\(UUID().uuidString)")
                    do {
                        try fm.copyItem(at: item, to: tmpDest)
                        try fm.moveItem(at: tmpDest, to: dest)
                        try? fm.setAttributes(
                            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                            ofItemAtPath: dest.path
                        )
                        try? fm.removeItem(at: item)
                    } catch {
                        try? fm.removeItem(at: tmpDest)
                        allMigrated = false
                    }
                }
            }
        }
        if let remaining = try? fm.contentsOfDirectory(
            at: legacyDir,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ), remaining.isEmpty {
            try? fm.removeItem(at: legacyDir)
        }
        if allMigrated {
            UserDefaults.standard.set(true, forKey: legacyMigrationDoneKey)
        }
    }

    nonisolated static func cleanupOldShareDirectories() {
        let fm = FileManager.default
        let tmpDir = fm.temporaryDirectory
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        guard let items = try? fm.contentsOfDirectory(
            at: tmpDir,
            includingPropertiesForKeys: keys,
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        let now = Date()
        let staleThreshold: TimeInterval = 10 * 60
        for url in items where url.lastPathComponent.hasPrefix("haozi_share_") {
            guard let values = try? url.resourceValues(forKeys: Set(keys)),
                  let modDate = values.contentModificationDate,
                  now.timeIntervalSince(modDate) >= staleThreshold else {
                continue
            }
            try? fm.removeItem(at: url)
        }
    }

    private nonisolated static func parsePrivacyMaskBool(_ raw: Any?) -> Bool? {
        if let b = raw as? Bool { return b }
        if let n = raw as? NSNumber { return n.boolValue }
        if let s = raw as? String {
            let low = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if ["1", "true", "yes", "on"].contains(low) { return true }
            if ["0", "false", "no", "off", ""].contains(low) { return false }
        }
        return nil
    }

    nonisolated static func syncPrivacyMaskIfRelevant(forKey key: String, rawValue: String) {
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedKey == "haozi_v960_privacy_mask" {
            if let flag = parsePrivacyMaskBool(rawValue) {
                HaoziWidgetSnapshotStore.savePrivacyMask(flag)
            } else if let data = rawValue.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: data),
                      let flag = parsePrivacyMaskBool(obj) {
                HaoziWidgetSnapshotStore.savePrivacyMask(flag)
            }
            return
        }
        if trimmedKey == "managed_prefs" || trimmedKey == "ios_ui_prefs" || trimmedKey == "settings" {
            guard let data = rawValue.data(using: .utf8),
                  let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return
            }
            for field in ["haozi_v960_privacy_mask", "privacy_mask", "privacyMask", "privacyMode"] {
                if let flag = parsePrivacyMaskBool(dict[field]) {
                    HaoziWidgetSnapshotStore.savePrivacyMask(flag)
                    return
                }
            }
        }
    }

    private nonisolated static func parseColorMode(_ raw: Any?) -> String? {
        guard let str = raw as? String else { return nil }
        let cleaned = str
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
            .lowercased()
        switch cleaned {
        case "intl", "international", "green_up", "us":
            return "intl"
        case "cn", "china", "red_up", "default":
            return "cn"
        default:
            return nil
        }
    }

    nonisolated static func syncColorModeIfRelevant(forKey key: String, rawValue: String) {
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        var resolvedMode: String?

        if trimmedKey == "hz_color" || trimmedKey == "color_mode" || trimmedKey == "colorMode" || trimmedKey == "haozi_color_mode" {
            if let mode = parseColorMode(rawValue) {
                resolvedMode = mode
            } else if let data = rawValue.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: data) {
                if let mode = parseColorMode(obj) {
                    resolvedMode = mode
                } else if let dict = obj as? [String: Any] {
                    for field in ["hz_color", "color_mode", "colorMode", "haozi_color_mode"] {
                        if let mode = parseColorMode(dict[field]) {
                            resolvedMode = mode
                            break
                        }
                    }
                }
            }
        } else if trimmedKey == "managed_prefs" || trimmedKey == "ios_ui_prefs" || trimmedKey == "settings" {
            if let data = rawValue.data(using: .utf8),
               let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                for field in ["hz_color", "color_mode", "colorMode", "haozi_color_mode"] {
                    if let mode = parseColorMode(dict[field]) {
                        resolvedMode = mode
                        break
                    }
                }
            }
        }

        guard let mode = resolvedMode else { return }
        HaoziWidgetSnapshotStore.saveColorMode(mode)
    }

    private nonisolated static func hasAnyRemainingPrivacyMaskEnabled(in dir: URL) -> Bool {
        if let maskURL = fileURL(in: dir, for: "haozi_v960_privacy_mask"),
           let raw = try? String(contentsOf: maskURL, encoding: .utf8) {
            if let flag = parsePrivacyMaskBool(raw), flag {
                return true
            }
            if let data = raw.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data),
               let flag = parsePrivacyMaskBool(obj), flag {
                return true
            }
        }
        for containerKey in ["managed_prefs", "ios_ui_prefs", "settings"] {
            guard let keyURL = fileURL(in: dir, for: containerKey),
                  let raw = try? String(contentsOf: keyURL, encoding: .utf8),
                  let data = raw.data(using: .utf8),
                  let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                continue
            }
            for field in ["haozi_v960_privacy_mask", "privacy_mask", "privacyMask", "privacyMode"] {
                if let flag = parsePrivacyMaskBool(dict[field]), flag {
                    return true
                }
            }
        }
        return false
    }

    private nonisolated static func isCorruptedUTF8Error(_ error: Error) -> Bool {
        var current: NSError? = error as NSError
        var depth = 0
        while let nsErr = current, depth < 6 {
            if nsErr.domain == NSCocoaErrorDomain && nsErr.code == NSFileReadInapplicableStringEncodingError {
                return true
            }
            current = nsErr.userInfo[NSUnderlyingErrorKey] as? NSError
            depth += 1
        }
        return false
    }

    nonisolated static func fileURL(in dir: URL, for key: String) -> URL? {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let isSimple = trimmed.utf8.count <= 180
            && trimmed.range(of: "^[a-zA-Z0-9_\\-]+$", options: .regularExpression) != nil
        let fname: String
        if isSimple {
            fname = "\(trimmed).json"
        } else {
            let digest = SHA256.hash(data: Data(trimmed.utf8))
            let hex = digest.map { String(format: "%02x", $0) }.joined()
            fname = "h_\(hex).json"
        }
        return dir.appendingPathComponent(fname)
    }

    func handleStorageGet(callId: Int, payload: [String: Any]) {
        guard let key = payload["key"] as? String,
              let url = Self.fileURL(in: dataDir, for: key) else {
            resolve(callId: callId, result: ["value": NSNull()])
            return
        }
        let reqGen = generation
        let bytesCache = self.storageBytesCache
        storageQueue.async { [weak self] in
            do {
                let str = try String(contentsOf: url, encoding: .utf8)
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: ["value": str])
                }
            } catch {
                if Self.isNoSuchFileError(error) {
                    Task { @MainActor [weak self] in
                        guard let self = self, self.generation == reqGen else { return }
                        self.resolve(callId: callId, result: ["value": NSNull()])
                    }
                } else if Self.isCorruptedUTF8Error(error)
                    || ((try? Data(contentsOf: url)).map({ String(data: $0, encoding: .utf8) == nil }) ?? false) {
                    let fm = FileManager.default
                    let corruptBytes = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
                    let ts = Int(Date().timeIntervalSince1970)
                    let corruptURL = url.appendingPathExtension("corrupt.\(ts)")
                    do {
                        try fm.moveItem(at: url, to: corruptURL)
                    } catch {
                        try? fm.removeItem(at: url)
                    }
                    if corruptBytes > 0 {
                        bytesCache.adjust(by: -corruptBytes)
                    }
                    Task { @MainActor [weak self] in
                        guard let self = self, self.generation == reqGen else { return }
                        self.resolve(callId: callId, result: ["value": NSNull()])
                    }
                } else {
                    Task { @MainActor [weak self] in
                        guard let self = self, self.generation == reqGen else { return }
                        self.resolve(callId: callId, result: ["__bridgeError": "读取本地保存的数据失败，请稍后重试"])
                    }
                }
            }
        }
    }

    nonisolated static func computeTotalStorageBytes(in dir: URL) -> Int {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.fileSizeKey],
            options: [.skipsHiddenFiles]
        ) else {
            return 0
        }
        var total = 0
        for item in items {
            if item.lastPathComponent.contains(".corrupt.") { continue }
            if let sz = (try? item.resourceValues(forKeys: [.fileSizeKey]))?.fileSize {
                total += sz
            }
        }
        return total
    }

    func handleStorageSet(callId: Int, payload: [String: Any]) {
        guard let key = payload["key"] as? String,
              let val = payload["value"] as? String,
              let url = Self.fileURL(in: dataDir, for: key) else {
            resolve(callId: callId, result: ["__bridgeError": "本地数据保存参数异常"])
            return
        }
        let reqGen = generation
        let dirRef = dataDir
        let data = Data(val.utf8)
        // [CONTRACT] 单键本地存储上限 2MB，总配额 32MB（其中为 coreStorageKeys 预留 4MB 专属空间，非核心上限 28MB）
        if data.count > Self.maxStorageFileBytes {
            resolve(callId: callId, result: ["__bridgeError": "单条本地数据超过 2MB 上限"])
            return
        }
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        let isSettingsKey = (trimmedKey == "settings")
        let isCoreKey = Self.coreStorageKeys.contains(trimmedKey)
        let effectiveQuotaBytes = isCoreKey ? Self.maxStorageQuotaBytes : Self.nonCoreStorageSoftQuotaBytes
        let delegateRef = self.sessionDelegate
        let bytesCache = self.storageBytesCache
        let dirFlag = self.dataDirVerified
        storageWriteGeneration &+= 1
        storageQueue.async { [weak self] in
            do {
                if !dirFlag.get() {
                    try Self.ensureDataDirectory(at: dirRef)
                    dirFlag.set(true)
                }
                let fm = FileManager.default
                let existingBytes = fm.fileExists(atPath: url.path)
                    ? ((try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0)
                    : 0
                let currentTotal = bytesCache.getOrCompute {
                    Self.computeTotalStorageBytes(in: dirRef)
                }
                let projectedTotal = max(0, currentTotal - existingBytes) + data.count
                if projectedTotal > effectiveQuotaBytes {
                    let errMsg = isCoreKey
                        ? "本地保存的数据已满（超过 32MB），请先在快捷工具箱清理离线缓存"
                        : "非核心离线缓存已达 28MB 上限（已为持仓/设置预留 4MB 专属空间），请先清理离线缓存"
                    Task { @MainActor [weak self] in
                        guard let self = self, self.generation == reqGen else { return }
                        self.resolve(callId: callId, result: ["__bridgeError": errMsg, "__bridgeCode": "STORAGE_QUOTA_EXCEEDED"])
                    }
                    return
                }
                do {
                    try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                } catch {
                    if Self.isNoSuchFileError(error) {
                        dirFlag.set(false)
                        try Self.ensureDataDirectory(at: dirRef)
                        dirFlag.set(true)
                        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                    } else {
                        throw error
                    }
                }
                bytesCache.set(projectedTotal)
                if isSettingsKey {
                    let urls = Self.extractConfiguredLanUrls(fromSettingsJSON: val)
                    delegateRef.setConfiguredLanUrls(pcServerUrl: urls.pcServerUrl, radarUrl: urls.radarUrl)
                    if let pcUrl = urls.pcServerUrl, !pcUrl.isEmpty {
                        HaoziSharedPrefs.lanPcBaseUrl = pcUrl
                    }
                } else if trimmedKey == "haozi_v3110_lan_pc_base_url" {
                    HaoziSharedPrefs.lanPcBaseUrl = val
                }
                Self.syncPrivacyMaskIfRelevant(forKey: trimmedKey, rawValue: val)
                Self.syncColorModeIfRelevant(forKey: trimmedKey, rawValue: val)
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: ["ok": true])
                }
            } catch {
                let errMsg = Self.isOutOfSpaceError(error)
                    ? "手机存储空间不足，无法保存数据，请清理空间后重试"
                    : "保存本地数据失败，请稍后重试"
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: ["__bridgeError": errMsg])
                }
            }
        }
    }

    func handleStorageRemove(callId: Int, payload: [String: Any]) {
        guard let key = payload["key"] as? String,
              let url = Self.fileURL(in: dataDir, for: key) else {
            resolve(callId: callId, result: ["ok": true])
            return
        }
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        let isSettingsKey = (trimmedKey == "settings")
        let reqGen = generation
        let dirRef = dataDir
        let delegateRef = sessionDelegate
        let bytesCache = self.storageBytesCache
        storageWriteGeneration &+= 1
        storageQueue.async { [weak self] in
            do {
                let existingBytes = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
                try FileManager.default.removeItem(at: url)
                if existingBytes > 0 {
                    bytesCache.adjust(by: -existingBytes)
                }
                if isSettingsKey {
                    delegateRef.setConfiguredLanUrls(pcServerUrl: nil, radarUrl: nil)
                }
                if trimmedKey == "haozi_v960_privacy_mask" || trimmedKey == "managed_prefs" || trimmedKey == "ios_ui_prefs" || isSettingsKey {
                    if !Self.hasAnyRemainingPrivacyMaskEnabled(in: dirRef) {
                        HaoziWidgetSnapshotStore.savePrivacyMask(false)
                    }
                }
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: ["ok": true])
                }
            } catch {
                if Self.isNoSuchFileError(error) {
                    Task { @MainActor [weak self] in
                        guard let self = self, self.generation == reqGen else { return }
                        self.resolve(callId: callId, result: ["ok": true])
                    }
                } else {
                    Task { @MainActor [weak self] in
                        guard let self = self, self.generation == reqGen else { return }
                        self.resolve(callId: callId, result: ["__bridgeError": "删除本地数据失败，请稍后重试"])
                    }
                }
            }
        }
    }

    // MARK: - Widget Snapshot Persistence
    private nonisolated static func parseFiniteDouble(_ raw: Any?) -> Double? {
        if let d = raw as? Double { return d.isFinite ? d : nil }
        if let i = raw as? Int { return Double(i) }
        if let n = raw as? NSNumber {
            let d = n.doubleValue
            return d.isFinite ? d : nil
        }
        if let s = raw as? String {
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty, let d = Double(t), d.isFinite else { return nil }
            return d
        }
        return nil
    }

    private nonisolated static func parseWidgetStockItem(from dict: [String: Any]) -> HaoziIslandStockItem? {
        let rawSecid = ((dict["secid"] as? String) ?? (dict["code"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawSecid.isEmpty else { return nil }
        guard let price = parseFiniteDouble(dict["price"] ?? dict["lastPrice"] ?? dict["currentPrice"]),
              price > 0 else {
            return nil
        }
        let rawName = ((dict["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let name = rawName.isEmpty ? rawSecid : rawName
        let changePct = parseFiniteDouble(dict["changePct"] ?? dict["change_pct"] ?? dict["pct"]) ?? 0.0
        let rawStop = parseFiniteDouble(dict["stopPrice"] ?? dict["stop_price"]) ?? 0.0
        let stopPrice = rawStop > 0 ? rawStop : 0.0
        let bufferPct: Double
        if stopPrice > 0 && price > 0 {
            bufferPct = ((price - stopPrice) / price) * 100.0
        } else if let explicitBuf = parseFiniteDouble(dict["bufferPct"] ?? dict["buffer_pct"]) {
            bufferPct = explicitBuf
        } else {
            bufferPct = 0.0
        }
        let signalAction = ((dict["signalAction"] as? String) ?? (dict["signal_action"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let signalLabel = ((dict["signalLabel"] as? String) ?? (dict["signal_label"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let targetPrice = parseFiniteDouble(dict["targetPrice"] ?? dict["target_price"]) ?? 0.0
        return HaoziIslandStockItem(
            secid: rawSecid,
            name: name,
            price: price,
            changePct: changePct,
            stopPrice: stopPrice,
            bufferPct: bufferPct,
            signalAction: signalAction,
            signalLabel: signalLabel,
            targetPrice: targetPrice > 0 ? targetPrice : 0.0
        )
    }

    private nonisolated static func extractWidgetWatchlistItems(from payload: [String: Any]) -> [HaoziIslandStockItem] {
        var collected: [HaoziIslandStockItem] = []
        var seen = Set<String>()

        for arrayKey in ["items", "holdings", "watchlist"] {
            guard let rawList = payload[arrayKey] as? [[String: Any]] else { continue }
            for entry in rawList {
                guard let item = parseWidgetStockItem(from: entry) else { continue }
                if seen.insert(item.secid).inserted {
                    collected.append(item)
                    if collected.count >= 6 {
                        return collected
                    }
                }
            }
            if !collected.isEmpty {
                return collected
            }
        }

        for singleKey in ["topHolding", "primaryItem", "primaryStock", "primary"] {
            if let dict = payload[singleKey] as? [String: Any],
               let item = parseWidgetStockItem(from: dict) {
                return [item]
            }
        }

        let flatSecid = ((payload["secid"] as? String)
            ?? (payload["topSecid"] as? String)
            ?? (payload["primarySecid"] as? String)
            ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !flatSecid.isEmpty,
           let flatPrice = parseFiniteDouble(payload["price"] ?? payload["topPrice"] ?? payload["primaryPrice"]),
           flatPrice > 0 {
            let flatName = ((payload["name"] as? String)
                ?? (payload["topName"] as? String)
                ?? (payload["primaryName"] as? String)
                ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let flatChange = parseFiniteDouble(payload["changePct"] ?? payload["topChangePct"] ?? payload["primaryChangePct"]) ?? 0.0
            let rawStop = parseFiniteDouble(payload["stopPrice"] ?? payload["topStopPrice"] ?? payload["primaryStopPrice"]) ?? 0.0
            let stopPrice = rawStop > 0 ? rawStop : 0.0
            let bufferPct = parseFiniteDouble(payload["bufferPct"] ?? payload["topBufferPct"])
                ?? (stopPrice > 0 ? ((flatPrice - stopPrice) / flatPrice) * 100.0 : 0.0)
            return [
                HaoziIslandStockItem(
                    secid: flatSecid,
                    name: flatName.isEmpty ? flatSecid : flatName,
                    price: flatPrice,
                    changePct: flatChange,
                    stopPrice: stopPrice,
                    bufferPct: bufferPct,
                    signalAction: ((payload["signalAction"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                    signalLabel: ((payload["signalLabel"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                    targetPrice: parseFiniteDouble(payload["targetPrice"]) ?? 0.0
                )
            ]
        }

        return []
    }

    private final class UnsafePayloadBox: @unchecked Sendable {
        let value: [String: Any]
        init(_ value: [String: Any]) {
            self.value = value
        }
    }

    func handleSyncWidgetSnapshot(callId: Int, payload: [String: Any]) {
        let snap = HaoziWidgetSnapshot(
            updatedAt: (payload["updatedAt"] as? String) ?? "",
            marketHeadline: (payload["marketHeadline"] as? String) ?? "平稳",
            marketScore: Self.safeInt(from: payload["marketScore"], default: 0, min: 0, max: 6),
            targetSlots: Self.safeInt(from: payload["targetSlots"], default: 3, min: 0, max: 20),
            todoCount: Self.safeInt(from: payload["todoCount"], default: 0, min: 0, max: 999),
            topHoldingSummary: (payload["topHoldingSummary"] as? String) ?? "",
            stopLineSummary: (payload["stopLineSummary"] as? String) ?? "",
            primaryAction: (payload["primaryAction"] as? String) ?? "",
            riskLevel: (payload["riskLevel"] as? String) ?? "safe",
            isOffline: (payload["isOffline"] as? Bool) ?? false
        )
        let colorMode = (payload["colorMode"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let privacyMaskFlag = Self.parsePrivacyMaskBool(payload["privacyMask"] ?? payload["privacy_mask"])
        let payloadBox = UnsafePayloadBox(payload)
        let reqGen = generation
        storageWriteGeneration &+= 1
        widgetSyncQueue.async { [weak self] in
            if let cm = colorMode, !cm.isEmpty {
                let parsed = Self.parseColorMode(cm) ?? cm
                HaoziWidgetSnapshotStore.saveColorMode(parsed)
            }
            if let pm = privacyMaskFlag {
                HaoziWidgetSnapshotStore.savePrivacyMask(pm)
            }
            let widgetWatchlistItems = Self.extractWidgetWatchlistItems(from: payloadBox.value)
            let prevWidgetItems = HaoziSharedPrefs.loadWidgetWatchlistItems()
            let rawItemsArray = payloadBox.value["items"] as? [Any]
            let isExplicitEmptyItems = (rawItemsArray?.isEmpty == true)
            var widgetItemsChanged = false
            if !widgetWatchlistItems.isEmpty {
                widgetItemsChanged = (prevWidgetItems != widgetWatchlistItems)
                HaoziSharedPrefs.saveWidgetWatchlistItems(widgetWatchlistItems)
                HaoziSharedPrefs.lastWidgetFetchTimestamp = Date().timeIntervalSince1970
            } else if isExplicitEmptyItems && !prevWidgetItems.isEmpty {
                widgetItemsChanged = true
                HaoziSharedPrefs.saveWidgetWatchlistItems([])
            }
            // Route all WidgetKit reloads through HaoziWidgetSnapshotStore throttle (no unthrottled bypass)
            HaoziWidgetSnapshotStore.save(snap, forceContentChanged: widgetItemsChanged)
            Task { @MainActor [weak self] in
                guard let self = self, self.generation == reqGen else { return }
                self.resolve(callId: callId, result: ["ok": true])
            }
        }
    }

    // MARK: - Native Control Center Web JS Evaluation Helper
    @MainActor
    func evaluateWebJS(_ script: String) {
        let trimmed = script.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let wrapped = "try { \(trimmed); } catch (_) {} true;"
        self.webView?.evaluateJavaScript(wrapped, completionHandler: nil)
    }

    private nonisolated static func sanitizeShareFilename(_ rawName: String) -> String {
        let lastComponent = (rawName as NSString).lastPathComponent as NSString
        let rawBase = lastComponent.deletingPathExtension
        let rawExt = lastComponent.pathExtension

        let cleanBase = rawBase
            .replacingOccurrences(of: "[^a-zA-Z0-9_\\-\\u4e00-\\u9fa5]", with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "._ "))
        let cleanExt = rawExt
            .replacingOccurrences(of: "[^a-zA-Z0-9]", with: "", options: .regularExpression)
            .lowercased()

        let finalBase = cleanBase.isEmpty ? "haozi_export" : String(cleanBase.prefix(80))
        let finalExt = cleanExt.isEmpty ? "txt" : String(cleanExt.prefix(12))
        return "\(finalBase).\(finalExt)"
    }

    func handleShareFile(callId: Int, payload: [String: Any]) {
        guard let rawName = payload["filename"] as? String,
              let content = payload["content"] as? String else {
            resolve(callId: callId, result: ["__bridgeError": "缺少要分享的文件名或内容"])
            return
        }

        // [DO_NOT_DELETE] 64MB 导出上限契约（对齐全市场缓存包导出），防止 OOM 并保证原生分享表流畅弹出
        if content.utf8.count > Self.maxShareBytes {
            resolve(callId: callId, result: ["__bridgeError": "分享文件内容超过 64MB 上限"])
            return
        }

        let safeName = Self.sanitizeShareFilename(rawName)
        let reqGen = generation
        let shareDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("haozi_share_\(UUID().uuidString)", isDirectory: true)
        let tmpURL = shareDir.appendingPathComponent(safeName)
        let cleanupQueue = shareQueue

        shareQueue.async { [weak self] in
            do {
                try FileManager.default.createDirectory(
                    at: shareDir,
                    withIntermediateDirectories: true,
                    attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
                )
                try Data(content.utf8).write(
                    to: tmpURL,
                    options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
                )
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else {
                        cleanupQueue.async { try? FileManager.default.removeItem(at: shareDir) }
                        return
                    }
                    guard let presenter = self.topViewController(),
                          presenter.viewIfLoaded?.window != nil,
                          presenter.presentedViewController == nil,
                          !presenter.isBeingPresented,
                          !presenter.isBeingDismissed,
                          !(presenter is UIActivityViewController) else {
                        cleanupQueue.async { try? FileManager.default.removeItem(at: shareDir) }
                        self.resolve(callId: callId, result: ["__bridgeError": "分享窗口正忙，请稍后再试"])
                        return
                    }
                    // [CONTRACT] 通过原生 UIActivityViewController 分享沙盒临时文件，关闭后延迟 45s 异步清理避免 AirDrop/隔空投送读空
                    let ac = UIActivityViewController(activityItems: [tmpURL], applicationActivities: nil)
                    ac.popoverPresentationController?.sourceView = presenter.view
                    ac.popoverPresentationController?.sourceRect = CGRect(
                        x: presenter.view.bounds.midX,
                        y: presenter.view.bounds.midY,
                        width: 1,
                        height: 1
                    )
                    ac.popoverPresentationController?.permittedArrowDirections = []
                    ac.completionWithItemsHandler = { _, _, _, _ in
                        cleanupQueue.asyncAfter(deadline: .now() + 45.0) {
                            try? FileManager.default.removeItem(at: shareDir)
                        }
                    }
                    let resolveOnce = OneShotFlag()
                    presenter.present(ac, animated: true) { [weak self, weak ac] in
                        guard resolveOnce.claim() else { return }
                        if ac?.presentingViewController == nil {
                            cleanupQueue.async { try? FileManager.default.removeItem(at: shareDir) }
                            guard let self = self, self.generation == reqGen else { return }
                            self.resolve(callId: callId, result: ["__bridgeError": "分享窗口弹出被系统拒绝，请稍后重试"])
                        } else {
                            guard let self = self, self.generation == reqGen else { return }
                            self.resolve(callId: callId, result: ["ok": true])
                        }
                    }
                    if ac.presentingViewController == nil && !ac.isBeingPresented {
                        if resolveOnce.claim() {
                            cleanupQueue.async { try? FileManager.default.removeItem(at: shareDir) }
                            self.resolve(callId: callId, result: ["__bridgeError": "分享窗口弹出失败，请稍后重试"])
                        }
                        return
                    }
                    // 0.6s async watchdog catching UIKit asynchronous presentation rejection (and early controller deallocation)
                    Task { @MainActor [weak self, weak ac] in
                        try? await Task.sleep(nanoseconds: 600_000_000)
                        if let ac = ac, (ac.presentingViewController != nil || ac.isBeingPresented) {
                            return
                        }
                        guard resolveOnce.claim() else { return }
                        cleanupQueue.async { try? FileManager.default.removeItem(at: shareDir) }
                        guard let self = self, self.generation == reqGen else { return }
                        self.resolve(callId: callId, result: ["__bridgeError": "分享窗口弹出超时或被系统拒绝，请稍后重试"])
                    }
                }
            } catch {
                try? FileManager.default.removeItem(at: shareDir)
                let errMsg = Self.isOutOfSpaceError(error)
                    ? "手机存储空间不足，无法生成分享文件，请清理空间后重试"
                    : "生成分享文件失败，请稍后重试"
                Task { @MainActor [weak self] in
                    guard let self = self, self.generation == reqGen else { return }
                    self.resolve(callId: callId, result: ["__bridgeError": errMsg])
                }
            }
        }
    }
}
