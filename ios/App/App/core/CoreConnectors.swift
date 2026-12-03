import CryptoKit
import Foundation
import Network
import Security
import UIKit

/// The iOS connectors for the JS core. Same names and shapes as android/.../core/*Connector.kt. Each one calls the iOS API and
/// returns the facts as JSON; none of them decides anything.

/// `http.request({method, url, headers, body, contentType, timeoutMs}) -> {status, headers, body}`
final class HttpConnector: CoreConnector {
    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        guard method == "request" else { return reply(false, "unknown http.\(method)") }
        guard let urlText = args["url"] as? String, let url = URL(string: urlText) else { return reply(false, "bad url") }
        var request = URLRequest(url: url)
        let verb = ((args["method"] as? String) ?? "GET").uppercased()
        request.httpMethod = verb
        request.timeoutInterval = TimeInterval(((args["timeoutMs"] as? NSNumber)?.doubleValue ?? 30000) / 1000)
        if let headers = args["headers"] as? [String: Any] {
            for (k, v) in headers { request.setValue("\(v)", forHTTPHeaderField: k) }
        }
        if let body = args["body"], !(body is NSNull) {
            if let text = body as? String {
                request.httpBody = text.data(using: .utf8)
            } else {
                request.httpBody = try? JSONSerialization.data(withJSONObject: body, options: [.fragmentsAllowed])
            }
            if request.value(forHTTPHeaderField: "Content-Type") == nil {
                request.setValue((args["contentType"] as? String) ?? "application/json", forHTTPHeaderField: "Content-Type")
            }
        } else if verb == "POST" || verb == "PUT" || verb == "PATCH" {
            request.httpBody = Data()
        }
        // A save sent on pause must reach the server even when the app goes to the background meanwhile (iOS suspends it within
        // seconds): the request holds a background task until it answers
        let background = BackgroundGrace.begin("core.http")
        URLSession.shared.dataTask(with: request) { data, response, error in
            BackgroundGrace.end(background)
            if let error = error {
                return reply(false, error.localizedDescription)
            }
            guard let http = response as? HTTPURLResponse else { return reply(false, "no response") }
            var headers: [String: String] = [:]
            for (k, v) in http.allHeaderFields { headers["\(k)"] = "\(v)" }
            let text = String(data: data ?? Data(), encoding: .utf8) ?? ""
            reply(true, CoreHost.json(["status": http.statusCode, "headers": headers, "body": text]))
        }.resume()
    }
}

/// `store`: key-value, JSON strings in and out (get, put, putMany, delete, clear, list). One JSON file per collection in
/// Application Support/core-store, written on every change. Serial queue: the core may call from any thread.
final class StoreConnector: CoreConnector {
    static let shared = StoreConnector()
    private let queue = DispatchQueue(label: "abs.core.store")
    private var cache: [String: [String: String]] = [:]

    private func directory() -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let dir = base.appendingPathComponent("core-store", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func load(_ collection: String) -> [String: String] {
        if let c = cache[collection] { return c }
        let file = directory().appendingPathComponent("\(collection).json")
        let data = (try? Data(contentsOf: file)) ?? Data()
        let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: String] ?? [:]
        cache[collection] = dict
        return dict
    }

    /// Changes the cached collection in place and writes it to disk. False when the write failed (the cache is then dropped, so
    /// the next read comes from the file that is still on disk, which `.atomic` leaves whole).
    @discardableResult
    private func mutate(_ collection: String, _ change: (inout [String: String]) -> Void) -> Bool {
        var c = load(collection)
        change(&c)
        cache[collection] = c
        return save(collection)
    }

    @discardableResult
    private func save(_ collection: String) -> Bool {
        let file = directory().appendingPathComponent("\(collection).json")
        guard let data = try? JSONSerialization.data(withJSONObject: cache[collection] ?? [:]) else {
            cache[collection] = nil
            NSLog("[core store] %@: could not encode the collection", collection)
            return false
        }
        do {
            try data.write(to: file, options: .atomic)
            return true
        } catch {
            cache[collection] = nil
            NSLog("[core store] %@: write failed %@", collection, error.localizedDescription)
            return false
        }
    }

    /// Synchronous access for native code that reads the same rows as the core (StoreDatabase). Never call from the store queue.
    func getSync(_ collection: String, _ key: String) -> String? { queue.sync { self.load(collection)[key] } }
    func listSync(_ collection: String) -> [String: String] { queue.sync { self.load(collection) } }
    @discardableResult
    func putSync(_ collection: String, _ key: String, _ value: String) -> Bool { queue.sync { self.mutate(collection) { $0[key] = value } } }
    @discardableResult
    func deleteSync(_ collection: String, _ key: String) -> Bool { queue.sync { self.mutate(collection) { $0.removeValue(forKey: key) } } }
    @discardableResult
    func clearSync(_ collection: String) -> Bool { queue.sync { self.mutate(collection) { $0 = [:] } } }

    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        guard let collection = args["collection"] as? String else { return reply(false, "no collection") }
        queue.async {
            switch method {
            case "get":
                let key = args["key"] as? String ?? ""
                let value: Any = self.load(collection)[key] ?? NSNull()
                reply(true, CoreHost.json(["value": value]))
            case "put":
                let key = args["key"] as? String ?? ""
                let ok = self.mutate(collection) { $0[key] = args["value"] as? String ?? "" }
                reply(ok, ok ? "" : "store write failed")
            case "putMany":
                let items = (args["items"] as? [[String: Any]]) ?? []
                let ok = self.mutate(collection) { c in
                    for item in items { c[item["key"] as? String ?? ""] = item["value"] as? String ?? "" }
                }
                reply(ok, ok ? "" : "store write failed")
            case "delete":
                let key = args["key"] as? String ?? ""
                let ok = self.mutate(collection) { $0.removeValue(forKey: key) }
                reply(ok, ok ? "" : "store write failed")
            case "clear":
                self.cache[collection] = [:]
                let ok = self.save(collection)
                reply(ok, ok ? "" : "store write failed")
            case "list":
                let items = self.load(collection).map { ["key": $0.key, "value": $0.value] }
                reply(true, CoreHost.json(["items": items]))
            default:
                reply(false, "unknown store.\(method)")
            }
        }
    }
}

/// `secure`: the Keychain. get({key}) -> {value}, put({key, value}) -> {stored}, delete({key}) -> {removed}.
final class SecureConnector: CoreConnector {
    private static let service = "com.selbereth.audiobookshelf.core"
    private var service: String { SecureConnector.service }

    private static func query(_ key: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key]
    }
    private func query(_ key: String) -> [String: Any] { SecureConnector.query(key) }

    /// The same Keychain items, for native code (StoreDatabase, ApiClient while the store owns the data)
    static func value(_ key: String) -> String? {
        var q = query(key)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    static func setValue(_ key: String, _ value: String) -> Bool {
        SecItemDelete(query(key) as CFDictionary)
        var q = query(key)
        q[kSecValueData as String] = value.data(using: .utf8) ?? Data()
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    @discardableResult
    static func remove(_ key: String) -> Bool { SecItemDelete(query(key) as CFDictionary) == errSecSuccess }

    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        let key = args["key"] as? String ?? ""
        switch method {
        case "get":
            var q = query(key)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: AnyObject?
            let status = SecItemCopyMatching(q as CFDictionary, &result)
            if status == errSecSuccess, let data = result as? Data, let text = String(data: data, encoding: .utf8) {
                reply(true, CoreHost.json(["value": text]))
            } else if status == errSecItemNotFound {
                reply(true, CoreHost.json(["value": NSNull()]))
            } else {
                reply(false, "keychain get failed \(status)")
            }
        case "put":
            let value = (args["value"] as? String ?? "").data(using: .utf8) ?? Data()
            SecItemDelete(query(key) as CFDictionary)
            var q = query(key)
            q[kSecValueData as String] = value
            q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
            let status = SecItemAdd(q as CFDictionary, nil)
            reply(status == errSecSuccess, CoreHost.json(["stored": status == errSecSuccess]))
        case "delete":
            let status = SecItemDelete(query(key) as CFDictionary)
            reply(true, CoreHost.json(["removed": status == errSecSuccess]))
        default:
            reply(false, "unknown secure.\(method)")
        }
    }
}

/// `system.deviceInfo`, `system.appVersion`, `system.network`, `system.flags`: facts from iOS, nothing decided here.
/// Network changes go up as the event `system network` (the same as Android's watchNetwork).
final class SystemConnector: CoreConnector {
    private let monitor = NWPathMonitor()
    private var path: NWPath?

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            self?.path = path
            CoreHost.shared.emit("system", "network", SystemConnector.facts(path))
        }
        monitor.start(queue: DispatchQueue(label: "abs.core.network"))
    }

    /// The Android rule for `connected` (DeviceManager.checkConnectivity): any cellular, wifi or ethernet transport.
    /// `validated` is the path being satisfied (no NET_CAPABILITY_VALIDATED on iOS).
    static func facts(_ path: NWPath) -> [String: Any] {
        let transport = path.usesInterfaceType(.cellular) || path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet)
        return [
            "connected": path.status == .satisfied && transport,
            "metered": path.isExpensive,
            "wifi": path.usesInterfaceType(.wifi),
            "validated": path.status == .satisfied
        ]
    }

    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        let info = Bundle.main.infoDictionary ?? [:]
        switch method {
        case "deviceInfo":
            let device = UIDevice.current
            reply(true, CoreHost.json([
                "platform": "ios",
                "sdk": ProcessInfo.processInfo.operatingSystemVersionString,
                "manufacturer": "Apple",
                "model": device.model,
                "deviceId": device.identifierForVendor?.uuidString ?? "",
                "versionName": info["CFBundleShortVersionString"] as? String ?? ""
            ]))
        case "appVersion":
            reply(true, CoreHost.json([
                "versionName": info["CFBundleShortVersionString"] as? String ?? "",
                "versionCode": Int(info["CFBundleVersion"] as? String ?? "") ?? 0,
                "packageName": Bundle.main.bundleIdentifier ?? ""
            ]))
        case "network":
            let current = path ?? monitor.currentPath
            reply(true, CoreHost.json(SystemConnector.facts(current)))
        case "saverActive":
            // The core's saver is running (saver.js). Android's native health check waits for this; iOS has no such check, so it only acknowledges
            reply(true, "")
        case "flags":
            var flags: [String: Any] = CoreSwitch.all()
            // Not a switch: on iOS the core store is the only database, so access tokens always live in Keychain (db.js tokenStore)
            flags["coreStore"] = true
            for name in CoreSwitch.alwaysOn { flags[name] = true }
            reply(true, CoreHost.json(flags))
        default:
            reply(false, "unknown system.\(method)")
        }
    }
}

/// The core switches (the iOS counterpart of CoreSwitch.kt). Default off, except `alwaysOn`. Keys `core.<name>` in UserDefaults; set with
/// `-core.coreSaver YES` at launch or `defaults write`. Read once per process: freeze() at core start, like Android's load().
enum CoreSwitch {
    // coreTts is not here yet. coreRead (read-aloud in the core, ReadAloudConnector.swift) is off by default; the screen also has
    // its own constant (utils/tts/readAloudSession.js IOS_USES_CORE_READ_ALOUD) that must be on before the core is used on iOS
    static let names = ["coreSleep", "coreUi", "corePebble", "coreDownload", "coreCast", "coreRead"]
    /// Not switches on iOS: the core is the only owner of these rules (progress saving, session sync and listening time: saver.js;
    /// resume rewind: player.js). The native copies were removed (2026-11-26), so turning one off would leave no owner.
    static let alwaysOn = ["coreSaver", "corePlayer"]
    private static var frozen: [String: Bool]?

    static func isOn(_ name: String) -> Bool {
        UserDefaults.standard.bool(forKey: "core.\(name)")
    }

    /// The values the core sees for this process (read at first use, then kept)
    private static let freezeLock = NSLock()

    static func freeze() {
        freezeLock.lock(); defer { freezeLock.unlock() }
        if frozen == nil {
            frozen = Dictionary(uniqueKeysWithValues: names.map { ($0, isOn($0)) })
        }
    }

    static func all() -> [String: Bool] {
        freeze()
        freezeLock.lock(); defer { freezeLock.unlock() }
        return frozen ?? [:]
    }
}

/// `timer.schedule({id, atMs})` fires once at the wall-clock time the core names; `timer.cancel({id})` removes it. A tick goes up as
/// the event `timer tick {id, atMs}`. Same rule as TimerConnector.kt: scheduling an id again replaces the pending tick.
final class TimerConnector: CoreConnector {
    private let queue = DispatchQueue(label: "abs.core.timer")
    private var pending: [String: DispatchWorkItem] = [:]

    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        let id = args["id"] as? String ?? ""
        switch method {
        case "schedule":
            let atMs = (args["atMs"] as? NSNumber)?.doubleValue ?? 0
            queue.async {
                self.pending.removeValue(forKey: id)?.cancel()
                let item = DispatchWorkItem { [weak self] in
                    self?.queue.async { self?.pending[id] = nil }
                    CoreHost.shared.emit("timer", "tick", ["id": id, "atMs": atMs])
                }
                self.pending[id] = item
                let delay = max(0, atMs - Date().timeIntervalSince1970 * 1000) / 1000
                self.queue.asyncAfter(deadline: .now() + delay, execute: item)
                reply(true, "")
            }
        case "cancel":
            queue.async {
                self.pending.removeValue(forKey: id)?.cancel()
                reply(true, "")
            }
        default:
            reply(false, "unknown timer.\(method)")
        }
    }
}

/// `ui.emit({event, data})`: hands an event to the visible web view (AbsCorePlugin). Dropped when no UI is open.
final class UiConnector: CoreConnector {
    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        guard method == "emit" else { return reply(false, "unknown ui.\(method)") }
        let event = (args["event"] as? String) ?? "?"
        let data = (args["data"] as? [String: Any]) ?? [:]
        let delivered = AbsCorePlugin.send(event, data)
        #if DEBUG
        NSLog("[core] ui.emit %@ delivered=%@", event, delivered ? "true" : "false")
        #endif
        reply(true, CoreHost.json(["delivered": delivered]))
    }
}

/// `files.exists({path}) -> {exists}`. content: URLs have no iOS counterpart yet and report false.
final class FilesConnector: CoreConnector {
    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        if method == "base" {
            // The downloads folder (Documents): records hold paths relative to it, the core makes the UI's absolute ones from this
            let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            return reply(true, CoreHost.json(["url": docs.absoluteString, "path": docs.path]))
        }
        if method == "listDocuments" {
            // Facts only, for the core's old-data rules (oldData.js): the top level of Documents, each entry with its type, total size,
            // newest change and what is inside. Off the core's thread: a big folder takes a moment
            return DispatchQueue.global(qos: .utility).async { reply(true, CoreHost.json(["entries": FilesConnector.listDocuments()])) }
        }
        if method == "removeFromDocuments" {
            // Removes one entry of the top level of Documents, named by the core after the user confirmed. Only a plain name is taken
            return DispatchQueue.global(qos: .utility).async { reply(true, CoreHost.json(FilesConnector.removeFromDocuments(args["name"] as? String))) }
        }
        guard method == "exists" else { return reply(false, "unknown files.\(method)") }
        if let path = args["path"] as? String {
            reply(true, CoreHost.json(["exists": FileManager.default.fileExists(atPath: path)]))
        } else {
            reply(true, CoreHost.json(["exists": false]))
        }
    }

    static var documents: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0] }

    /// `[{name, type: file|dir|link|other, bytes, newestMs, links, others, excludedFromBackup}]`. Symbolic links are never followed:
    /// a link at the top is reported as `link`, one inside a folder is counted in `links`. `bytes` is the sum of the regular files,
    /// `newestMs` the newest modification time of the entry and everything inside it.
    static func listDocuments() -> [[String: Any]] {
        let fm = FileManager.default
        let keys: [URLResourceKey] = [.isSymbolicLinkKey, .isRegularFileKey, .isDirectoryKey, .contentModificationDateKey, .fileSizeKey, .isExcludedFromBackupKey]
        let names = (try? fm.contentsOfDirectory(atPath: documents.path)) ?? []
        return names.sorted().map { name in
            let url = documents.appendingPathComponent(name)
            let v = try? url.resourceValues(forKeys: Set(keys))
            let ms = { (d: Date?) -> Double in (d?.timeIntervalSince1970 ?? 0) * 1000 }
            var entry: [String: Any] = ["name": name, "excludedFromBackup": v?.isExcludedFromBackup ?? false]
            var newest = ms(v?.contentModificationDate)
            if v?.isSymbolicLink == true {
                entry["type"] = "link"
                entry["bytes"] = 0
            } else if v?.isRegularFile == true {
                entry["type"] = "file"
                entry["bytes"] = v?.fileSize ?? 0
            } else if v?.isDirectory == true {
                entry["type"] = "dir"
                var bytes = 0, links = 0, others = 0
                // The enumerator does not descend into a linked folder; every item inside is looked at, hidden ones too
                if let e = fm.enumerator(at: url, includingPropertiesForKeys: keys, options: []) {
                    for case let inner as URL in e {
                        let iv = try? inner.resourceValues(forKeys: Set(keys))
                        newest = max(newest, ms(iv?.contentModificationDate))
                        if iv?.isSymbolicLink == true { links += 1 }
                        else if iv?.isRegularFile == true { bytes += iv?.fileSize ?? 0 }
                        else if iv?.isDirectory != true { others += 1 }
                    }
                }
                entry["bytes"] = bytes
                entry["links"] = links
                entry["others"] = others
            } else {
                entry["type"] = "other"
                entry["bytes"] = 0
            }
            entry["newestMs"] = newest
            return entry
        }
    }

    /// `{removed, missing?, error?}`. A name with a path separator, `.` or `..` is refused, so nothing outside Documents' top level is reached.
    static func removeFromDocuments(_ name: String?) -> [String: Any] {
        guard let name = name, !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\0") else {
            return ["removed": false, "error": "bad name"]
        }
        let url = documents.appendingPathComponent(name)
        guard url.deletingLastPathComponent().standardizedFileURL.path == documents.standardizedFileURL.path else {
            return ["removed": false, "error": "outside Documents"]
        }
        if (try? FileManager.default.attributesOfItem(atPath: url.path)) == nil {
            return ["removed": true, "missing": true]
        }
        do {
            try FileManager.default.removeItem(at: url)
            return ["removed": true]
        } catch {
            return ["removed": false, "error": error.localizedDescription]
        }
    }
}

/// `device.sync(...)`: the transitional mirror of Android's DeviceManager. There is no native copy on iOS, so it only acknowledges.
final class DeviceConnector: CoreConnector {
    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        guard method == "sync" else { return reply(false, "unknown device.\(method)") }
        reply(true, "")
    }
}

/// `book.open {localLibraryItemId} | {libraryItemId, serverConnectionConfigId} -> {size, handle}`, `book.read {handle, offset, length}
/// -> {base64}`, `book.release {handle}`: the bytes of an EPUB for the core's read-aloud (the counterpart of
/// android/.../core/BookConnector.kt).
/// - A downloaded book is copied to the caches folder; the copy is deleted at release.
/// - A server book is downloaded into the caches folder as a read-aloud cache (never the user's downloads). The next open asks the
///   server with the stored ETag / Last-Modified (a 304 keeps the copy); a changed book replaces it. A download is written to a
///   `.part` file and moved in only when it is complete. The newest `cacheLimit` books are kept; a book that is open is never removed.
///   With no network the cached copy is used; without one the open fails with `offlineMessage`.
/// - The server address and access token come from the native store (`Database`, secure storage); they are sent only in the
///   Authorization header and are never written to a log or a URL. A 401 answers "unauthorized": the core refreshes the login (book.js)
///   and asks again.
final class BookConnector: CoreConnector {
    static let pieceBytes = 512 * 1024
    /// The most server books kept in the cache (the newest are kept)
    static var cacheLimit = 5
    static let offlineMessage = "The book is not saved on this device for reading, and the server cannot be reached"
    /// Where the server books are cached (caches/book-server; tests replace it)
    static var cacheDirectory: URL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("book-server", isDirectory: true)
    /// The session the server is asked with (tests replace it with a stubbed one)
    static var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 60
        return URLSession(configuration: config)
    }()
    /// The address and the access token of a server connection, from the native store (nil when the device has no such connection)
    static var serverConnection: (String) -> (address: String, token: String)? = { id in
        guard let config = Database.shared.getServerConnectionConfigs().first(where: { $0.id == id }), !config.address.isEmpty else { return nil }
        return (config.address, config.token)
    }

    private struct BookError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// A file of the cache and what the server said about it
    private struct Cached: Codable {
        var etag: String?
        var lastModified: String?
    }

    private struct Handle {
        let file: URL
        /// A server book stays in the cache; a downloaded book's copy is deleted at release
        let keep: Bool
    }

    private let queue = DispatchQueue(label: "abs.core.book")
    private var handles: [String: Handle] = [:]
    /// One server download at a time: two opens of the same book must not write the same file
    private static let serverLock = NSLock()

    /// How many bytes a read returns: the request capped at `pieceBytes` and at the end of the book. Never negative.
    static func pieceLength(requested: Int, offset: Int, size: Int) -> Int {
        let wanted = min(max(requested, 0), pieceBytes)
        return min(wanted, max(size - offset, 0))
    }

    /// One piece of the file from `offset`, bounded by `pieceLength`. An offset outside the file is an error.
    static func readPiece(file: URL, offset: Int, requested: Int) throws -> Data {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        let size = Int(try handle.seekToEnd())
        guard offset >= 0 && offset <= size else { throw BookError(message: "The offset is outside the book") }
        try handle.seek(toOffset: UInt64(offset))
        return try handle.read(upToCount: pieceLength(requested: requested, offset: offset, size: size)) ?? Data()
    }

    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        switch method {
        case "open":
            DispatchQueue.global(qos: .utility).async {
                do {
                    let book: Handle
                    if let id = args["localLibraryItemId"] as? String, !id.isEmpty {
                        book = Handle(file: try self.copyLocal(id), keep: false)
                    } else if let id = args["libraryItemId"] as? String, let config = args["serverConnectionConfigId"] as? String {
                        let inUse = self.queue.sync { self.handles.values.map { $0.file } }
                        book = Handle(file: try BookConnector.serverBook(libraryItemId: id, serverConnectionConfigId: config, inUse: inUse), keep: true)
                    } else {
                        throw BookError(message: "book.open needs a downloaded book or a server book")
                    }
                    let size = ((try FileManager.default.attributesOfItem(atPath: book.file.path)[.size]) as? NSNumber)?.intValue ?? 0
                    let handle = UUID().uuidString
                    self.queue.sync { self.handles[handle] = book }
                    reply(true, CoreHost.json(["size": size, "handle": handle]))
                } catch {
                    reply(false, error.localizedDescription)
                }
            }
        case "read":
            let handle = (args["handle"] as? String) ?? ""
            let offset = (args["offset"] as? NSNumber)?.intValue ?? -1
            let length = (args["length"] as? NSNumber)?.intValue ?? 0
            guard let file = queue.sync(execute: { handles[handle]?.file }) else { return reply(false, "No such book handle") }
            DispatchQueue.global(qos: .utility).async {
                do {
                    let piece = try BookConnector.readPiece(file: file, offset: offset, requested: length)
                    reply(true, CoreHost.json(["base64": piece.base64EncodedString()]))
                } catch {
                    reply(false, error.localizedDescription)
                }
            }
        case "release":
            let handle = (args["handle"] as? String) ?? ""
            if let book = queue.sync(execute: { handles.removeValue(forKey: handle) }), !book.keep {
                try? FileManager.default.removeItem(at: book.file)
            }
            reply(true, "")
        default:
            reply(false, "unknown book.\(method)")
        }
    }

    /// The downloaded EPUB of a local item, copied to the caches folder (the file the core reads in pieces)
    private func copyLocal(_ localLibraryItemId: String) throws -> URL {
        guard let item = Database.shared.getLocalLibraryItem(localLibraryItemId: localLibraryItemId) else {
            throw BookError(message: "The downloaded book is gone")
        }
        guard let epub = item.localFiles.first(where: { $0.mimeType == "application/epub+zip" }) else {
            throw BookError(message: "The downloaded EPUB is gone")
        }
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let target = caches.appendingPathComponent("book-\(UUID().uuidString).epub")
        try FileManager.default.copyItem(at: epub.contentPath, to: target)
        return target
    }

    // MARK: - Server books (the read-aloud cache)

    /// The cached copy of a server book, downloaded or refreshed first when the server has a newer one. Returns the file to read.
    static func serverBook(libraryItemId: String, serverConnectionConfigId: String, inUse: [URL] = []) throws -> URL {
        guard libraryItemId.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else {
            throw BookError(message: "Not a library item id")
        }
        serverLock.lock()
        defer { serverLock.unlock() }
        let dir = cacheDirectory
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let name = cacheName(serverConnectionConfigId: serverConnectionConfigId, libraryItemId: libraryItemId)
        let file = dir.appendingPathComponent(name + ".epub")
        let part = dir.appendingPathComponent(name + ".epub.part")
        let meta = dir.appendingPathComponent(name + ".json")
        let haveCopy = FileManager.default.fileExists(atPath: file.path)
        let cached = haveCopy ? (try? JSONDecoder().decode(Cached.self, from: Data(contentsOf: meta))) : nil
        try? FileManager.default.removeItem(at: part)

        guard let server = serverConnection(serverConnectionConfigId) else { throw BookError(message: "No server connection") }
        guard !server.token.isEmpty else { throw BookError(message: "No access token for this server") }
        guard let url = URL(string: server.address + "/api/items/\(libraryItemId)/ebook") else { throw BookError(message: "Bad server address") }
        var request = URLRequest(url: url)
        request.setValue("Bearer \(server.token)", forHTTPHeaderField: "Authorization")
        if haveCopy, let cached = cached {
            if let etag = cached.etag { request.setValue(etag, forHTTPHeaderField: "If-None-Match") }
            else if let modified = cached.lastModified { request.setValue(modified, forHTTPHeaderField: "If-Modified-Since") }
        }

        // The answer comes back on the session's own queue; this thread waits for it (the caller is a utility queue)
        var outcome: (status: Int, headers: [String: String], expected: Int64, error: Error?) = (0, [:], -1, nil)
        let wait = DispatchSemaphore(value: 0)
        session.downloadTask(with: request) { tempURL, response, error in
            defer { wait.signal() }
            guard let http = response as? HTTPURLResponse else {
                outcome.error = error ?? URLError(.badServerResponse)
                return
            }
            var headers: [String: String] = [:]
            for (k, v) in http.allHeaderFields { headers["\(k)".lowercased()] = "\(v)" }
            outcome = (http.statusCode, headers, http.expectedContentLength, error)
            // Written to .part here: the system deletes its temporary file when this closure returns
            if (200..<300).contains(http.statusCode), let tempURL = tempURL {
                try? FileManager.default.removeItem(at: part)
                try? FileManager.default.moveItem(at: tempURL, to: part)
            }
        }.resume()
        wait.wait()

        if let error = outcome.error {
            // No network: the copy on the device is used when there is one. Otherwise the core gets the reason
            if haveCopy { touch(file); return file }
            if (error as NSError).domain == NSURLErrorDomain { throw BookError(message: offlineMessage) }
            throw BookError(message: "The book could not be downloaded")
        }
        switch outcome.status {
        case 304 where haveCopy:
            touch(file)
            return file
        case 401:
            throw BookError(message: "unauthorized")
        case 200..<300:
            let size = ((try? FileManager.default.attributesOfItem(atPath: part.path))?[.size] as? NSNumber)?.int64Value ?? -1
            guard size > 0, outcome.expected < 0 || size == outcome.expected else {
                try? FileManager.default.removeItem(at: part)
                throw BookError(message: "The download was incomplete")
            }
            // Replace the copy only now that the new one is whole. The metadata follows it
            try? FileManager.default.removeItem(at: file)
            try FileManager.default.moveItem(at: part, to: file)
            let fresh = Cached(etag: outcome.headers["etag"], lastModified: outcome.headers["last-modified"])
            try? JSONEncoder().encode(fresh).write(to: meta, options: .atomic)
            evict(keeping: file, inUse: inUse)
            return file
        default:
            throw BookError(message: "The server answered \(outcome.status)")
        }
    }

    /// The cache file name of a server book: a hash of the connection and the item (the ids are not written as file names)
    static func cacheName(serverConnectionConfigId: String, libraryItemId: String) -> String {
        let digest = SHA256.hash(data: Data("\(serverConnectionConfigId)\n\(libraryItemId)".utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Marks a copy as used now, so the newest-used copies are the ones kept
    private static func touch(_ file: URL) {
        try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
    }

    /// Keeps the newest `cacheLimit` server books. Never removes `keeping`, nor a book in `inUse` (open now)
    private static func evict(keeping: URL, inUse: [URL]) {
        let dir = cacheDirectory
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        let books = names.filter { $0.hasSuffix(".epub") }.map { dir.appendingPathComponent($0) }
        let newestFirst = books.sorted { a, b in
            let ma = (try? a.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            let mb = (try? b.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            return ma > mb
        }
        var kept = 0
        for book in newestFirst {
            if book == keeping || inUse.contains(book) || kept < cacheLimit { kept += 1; continue }
            try? FileManager.default.removeItem(at: book)
            try? FileManager.default.removeItem(at: book.deletingPathExtension().appendingPathExtension("json"))
        }
    }
}

/// `wake` (alarms) is not on iOS yet: it answers as a failure so the core knows.
final class UnsupportedConnector: CoreConnector {
    let name: String
    init(_ name: String) { self.name = name }
    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        reply(false, "\(name).\(method) not on iOS yet")
    }
}

enum CoreConnectors {
    /// Registers every connector the iOS side has (the names match CoreHost.registerDefaults on Android).
    static func registerDefaults() {
        let host = CoreHost.shared
        host.register("http", HttpConnector())
        host.register("store", StoreConnector.shared)
        host.register("secure", SecureConnector())
        host.register("system", SystemConnector())
        host.register("timer", TimerConnector())
        host.register("ui", UiConnector())
        host.register("files", FilesConnector())
        host.register("device", DeviceConnector())
        host.register("wake", UnsupportedConnector("wake"))
        host.register("player", PlayerConnector.shared)
        host.register("sensor", SensorConnector.shared)
        host.register("feedback", FeedbackConnector())
        host.register("readAloud", ReadAloudConnector.shared)
        host.register("tts", TtsConnector())
        host.register("book", BookConnector())
    }
}
