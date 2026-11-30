//
//  StoreDatabase.swift
//  App
//
//  The app's one database (decided 2026-11-26): the JS core's store (utils/core/modules/db.js), the same rows on iOS and Android.
//  Native reads and writes those rows here, the way Android's DbManager reads the core's Store. Records use the core's shapes: paths
//  relative to the downloads folder (`_contentUrl`), the access token in Keychain under `access:<id>` and the refresh token under
//  `<id>` (the core's Keychain service), never in a record or a log.
//
//  The models are plain objects (Model.swift); RealmSwift is no longer used.
//  No app rule lives here: this is reading and writing only.
//

import Foundation

/// Record <-> model: the shapes the JS core reads and writes (utils/core/modules/db.js, dbRules.js). Written out field by field:
/// the models' Codable is the UI and server shape, which leaves out stored fields (relative paths, download URIs).
enum StoreRecords {
    // MARK: value helpers
    static func str(_ v: Any?) -> String? { v as? String }
    static func num(_ v: Any?) -> Double? { (v as? NSNumber).map { $0.doubleValue }.flatMap { $0.isFinite ? $0 : nil } }
    static func int(_ v: Any?) -> Int? { (v as? NSNumber)?.intValue }
    static func bool(_ v: Any?) -> Bool? { (v as? NSNumber)?.boolValue }
    static func any(_ v: Any?) -> Any { v ?? NSNull() }
    static func fin(_ d: Double?) -> Any { d.flatMap { $0.isFinite ? $0 : nil } ?? NSNull() }

    static func json<T: Encodable>(_ v: T?) -> Any {
        guard let v = v, let data = try? JSONEncoder().encode(v),
              let obj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else { return NSNull() }
        return obj
    }

    static func decode<T: Decodable>(_ type: T.Type, _ any: Any?) -> T? {
        guard let any = any, !(any is NSNull), JSONSerialization.isValidJSONObject(any),
              let data = try? JSONSerialization.data(withJSONObject: any) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    // MARK: server connections (never the token: it is in Keychain)

    static func configRecord(_ c: ServerConnectionConfig) -> [String: Any] {
        ["id": c.id, "index": c.index, "name": c.name, "address": c.address, "version": c.version, "userId": c.userId, "username": c.username]
    }

    static func config(_ r: [String: Any]) -> ServerConnectionConfig {
        let c = ServerConnectionConfig()
        c.id = str(r["id"]) ?? c.id
        c.index = int(r["index"]) ?? c.index
        c.name = str(r["name"]) ?? ""
        c.address = str(r["address"]) ?? ""
        c.version = str(r["version"]) ?? ""
        c.userId = str(r["userId"]) ?? ""
        c.username = str(r["username"]) ?? ""
        return c
    }

    // MARK: device settings (the core keeps more settings than native knows; those are kept by StoreDatabase)

    static func settings(_ r: [String: Any]?) -> DeviceSettings {
        let s = getDefaultDeviceSettings()
        guard let r = r else { return s }
        if let v = bool(r["disableAutoRewind"]) { s.disableAutoRewind = v }
        if let v = bool(r["enableAltView"]) { s.enableAltView = v }
        if let v = bool(r["allowSeekingOnMediaControls"]) { s.allowSeekingOnMediaControls = v }
        if let v = int(r["jumpBackwardsTime"]) { s.jumpBackwardsTime = v }
        if let v = int(r["jumpForwardTime"]) { s.jumpForwardTime = v }
        if let v = str(r["lockOrientation"]) { s.lockOrientation = v }
        if let v = str(r["hapticFeedback"]) { s.hapticFeedback = v }
        if let v = str(r["languageCode"]) { s.languageCode = v }
        if let v = str(r["downloadUsingCellular"]) { s.downloadUsingCellular = v }
        if let v = str(r["streamingUsingCellular"]) { s.streamingUsingCellular = v }
        if let v = bool(r["disableSleepTimerFadeOut"]) { s.disableSleepTimerFadeOut = v }
        return s
    }

    // MARK: local library items and files

    /// Media as its JSON (the UI shape), with the ebook's relative path kept as `_contentUrl` and no absolute path
    static func media(_ m: MediaType?) -> Any {
        guard var media = json(m) as? [String: Any] else { return NSNull() }
        if var ebook = media["ebookFile"] as? [String: Any] {
            ebook.removeValue(forKey: "contentUrl")
            ebook["_contentUrl"] = any(m?.ebookFile?._contentUrl)
            media["ebookFile"] = ebook
        }
        return media
    }

    static func media(from any: Any?) -> MediaType? {
        guard let m = any as? [String: Any], let media = decode(MediaType.self, m) else { return nil }
        if let ebook = m["ebookFile"] as? [String: Any], let path = ebook["_contentUrl"] as? String { media.ebookFile?._contentUrl = path }
        return media
    }

    static func fileRecord(_ f: LocalFile) -> [String: Any] {
        ["id": f.id, "filename": any(f.filename), "_contentUrl": f._contentUrl, "mimeType": any(f.mimeType), "size": f.size]
    }

    static func file(_ r: [String: Any]) -> LocalFile {
        let f = LocalFile()
        f.id = str(r["id"]) ?? f.id
        f.filename = str(r["filename"])
        f._contentUrl = str(r["_contentUrl"]) ?? ""
        f.mimeType = str(r["mimeType"])
        f.size = int(r["size"]) ?? 0
        return f
    }

    static func itemRecord(_ i: LocalLibraryItem) -> [String: Any] {
        ["id": i.id, "basePath": i.basePath, "_contentUrl": any(i._contentUrl), "isInvalid": i.isInvalid, "mediaType": i.mediaType,
         "media": media(i.media), "localFiles": i.localFiles.map { fileRecord($0) } as [[String: Any]],
         "_coverContentUrl": any(i._coverContentUrl), "isLocal": i.isLocal, "serverConnectionConfigId": any(i.serverConnectionConfigId),
         "serverAddress": any(i.serverAddress), "serverUserId": any(i.serverUserId), "libraryItemId": any(i.libraryItemId)]
    }

    static func item(_ r: [String: Any]) -> LocalLibraryItem {
        let i = LocalLibraryItem()
        i.id = str(r["id"]) ?? i.id
        i.basePath = str(r["basePath"]) ?? ""
        i._contentUrl = str(r["_contentUrl"])
        i.isInvalid = bool(r["isInvalid"]) ?? false
        i.mediaType = str(r["mediaType"]) ?? ""
        i.media = media(from: r["media"])
        i.localFiles = ((r["localFiles"] as? [[String: Any]]) ?? []).map(file)
        i._coverContentUrl = str(r["_coverContentUrl"])
        i.isLocal = bool(r["isLocal"]) ?? true
        i.serverConnectionConfigId = str(r["serverConnectionConfigId"])
        i.serverAddress = str(r["serverAddress"])
        i.serverUserId = str(r["serverUserId"])
        i.libraryItemId = str(r["libraryItemId"])
        return i
    }

    // MARK: progress

    static func progressRecord(_ p: LocalMediaProgress) -> [String: Any] {
        ["id": p.id, "localLibraryItemId": p.localLibraryItemId, "localEpisodeId": any(p.localEpisodeId), "duration": fin(p.duration),
         "progress": fin(p.progress), "currentTime": fin(p.currentTime), "isFinished": p.isFinished, "ebookLocation": any(p.ebookLocation),
         "ebookProgress": fin(p.ebookProgress), "lastUpdate": fin(p.lastUpdate), "startedAt": fin(p.startedAt), "finishedAt": fin(p.finishedAt),
         "serverConnectionConfigId": any(p.serverConnectionConfigId), "serverAddress": any(p.serverAddress), "serverUserId": any(p.serverUserId),
         "libraryItemId": any(p.libraryItemId), "episodeId": any(p.episodeId)]
    }

    static func progress(_ r: [String: Any]) -> LocalMediaProgress {
        let p = LocalMediaProgress()
        p.id = str(r["id"]) ?? ""
        p.localLibraryItemId = str(r["localLibraryItemId"]) ?? ""
        p.localEpisodeId = str(r["localEpisodeId"])
        p.duration = num(r["duration"]) ?? 0
        p.progress = num(r["progress"]) ?? 0
        p.currentTime = num(r["currentTime"]) ?? 0
        p.isFinished = bool(r["isFinished"]) ?? false
        p.ebookLocation = str(r["ebookLocation"])
        p.ebookProgress = num(r["ebookProgress"])
        p.lastUpdate = num(r["lastUpdate"]) ?? 0
        p.startedAt = num(r["startedAt"]) ?? 0
        p.finishedAt = num(r["finishedAt"])
        p.serverConnectionConfigId = str(r["serverConnectionConfigId"])
        p.serverAddress = str(r["serverAddress"])
        p.serverUserId = str(r["serverUserId"])
        p.libraryItemId = str(r["libraryItemId"])
        p.episodeId = str(r["episodeId"])
        return p
    }

    // MARK: download queue

    static func partRecord(_ p: DownloadItemPart) -> [String: Any] {
        var ebook = json(p.ebookFile)
        if var e = ebook as? [String: Any] {
            e.removeValue(forKey: "contentUrl")
            e["_contentUrl"] = any(p.ebookFile?._contentUrl)
            ebook = e
        }
        return ["id": p.id, "downloadItemId": any(p.downloadItemId), "filename": any(p.filename), "fileSize": fin(p.fileSize),
                "itemTitle": any(p.itemTitle), "serverPath": any(p.serverPath), "audioTrack": json(p.audioTrack), "episode": json(p.episode),
                "ebookFile": ebook, "completed": p.completed, "moved": p.moved, "failed": p.failed, "uri": any(p.uri),
                "destinationUri": any(p.destinationUri), "progress": fin(p.progress), "bytesDownloaded": fin(p.bytesDownloaded)]
    }

    static func part(_ r: [String: Any]) -> DownloadItemPart {
        let p = DownloadItemPart()
        p.id = str(r["id"]) ?? ""
        p.downloadItemId = str(r["downloadItemId"])
        p.filename = str(r["filename"])
        p.fileSize = num(r["fileSize"]) ?? 0
        p.itemTitle = str(r["itemTitle"])
        p.serverPath = str(r["serverPath"])
        p.audioTrack = decode(AudioTrack.self, r["audioTrack"])
        p.episode = decode(PodcastEpisode.self, r["episode"])
        p.ebookFile = decode(EBookFile.self, r["ebookFile"])
        if let e = r["ebookFile"] as? [String: Any], let path = e["_contentUrl"] as? String { p.ebookFile?._contentUrl = path }
        p.completed = bool(r["completed"]) ?? false
        p.moved = bool(r["moved"]) ?? false
        p.failed = bool(r["failed"]) ?? false
        p.uri = str(r["uri"])
        p.destinationUri = str(r["destinationUri"])
        p.progress = num(r["progress"]) ?? 0
        p.bytesDownloaded = num(r["bytesDownloaded"]) ?? 0
        return p
    }

    static func downloadRecord(_ d: DownloadItem) -> [String: Any] {
        ["id": any(d.id), "libraryItemId": any(d.libraryItemId), "episodeId": any(d.episodeId), "userMediaProgress": json(d.userMediaProgress),
         "serverConnectionConfigId": any(d.serverConnectionConfigId), "serverAddress": any(d.serverAddress), "serverUserId": any(d.serverUserId),
         "mediaType": any(d.mediaType), "itemTitle": any(d.itemTitle), "media": media(d.media),
         "downloadItemParts": d.downloadItemParts.map { partRecord($0) } as [[String: Any]]]
    }

    static func download(_ r: [String: Any]) -> DownloadItem {
        let d = DownloadItem()
        d.id = str(r["id"])
        d.libraryItemId = str(r["libraryItemId"])
        d.episodeId = str(r["episodeId"])
        d.userMediaProgress = decode(MediaProgress.self, r["userMediaProgress"])
        d.serverConnectionConfigId = str(r["serverConnectionConfigId"])
        d.serverAddress = str(r["serverAddress"])
        d.serverUserId = str(r["serverUserId"])
        d.mediaType = str(r["mediaType"])
        d.itemTitle = str(r["itemTitle"])
        d.media = media(from: r["media"])
        d.downloadItemParts = ((r["downloadItemParts"] as? [[String: Any]]) ?? []).map(part)
        return d
    }

    // MARK: player settings and logs

    static func playerRecord(_ p: PlayerSettings) -> [String: Any] { ["playbackRate": Double(p.playbackRate), "chapterTrack": p.chapterTrack] }

    static func player(_ r: [String: Any]) -> PlayerSettings {
        let p = PlayerSettings()
        if let v = num(r["playbackRate"]) { p.playbackRate = Float(v) }
        if let v = bool(r["chapterTrack"]) { p.chapterTrack = v }
        return p
    }

    static func logRecord(_ l: LogEntry) -> [String: Any] {
        ["id": l.id, "tag": l.tag, "level": l.level, "message": l.message, "timestamp": l.timestamp]
    }

    static func log(_ r: [String: Any]) -> LogEntry {
        let l = LogEntry()
        l.id = str(r["id"]) ?? l.id
        l.tag = str(r["tag"]) ?? ""
        l.level = str(r["level"]) ?? ""
        l.message = str(r["message"]) ?? ""
        l.timestamp = int(r["timestamp"]) ?? 0
        return l
    }
}

/// The store-backed database behind Database (same methods, same answers).
final class StoreDatabase {
    static let shared = StoreDatabase()
    private let store = StoreConnector.shared
    private let lock = NSLock()
    /// The open sessions as live objects for the app's player (memory only: the playbackSession rows are the core's)
    private var sessions: [String: PlaybackSession] = [:]

    private enum C {
        static let device = "device", items = "localLibraryItems", progress = "localMediaProgress", sessions = "playbackSession"
        static let downloads = "downloadItems", log = "log", player = "playerSettings"
    }

    private func get(_ c: String, _ k: String) -> [String: Any]? {
        guard let text = store.getSync(c, k) else { return nil }
        return CoreHost.parse(text).isEmpty ? nil : CoreHost.parse(text)
    }

    private func list(_ c: String) -> [[String: Any]] {
        store.listSync(c).values.map { CoreHost.parse($0) }.filter { !$0.isEmpty }
    }

    @discardableResult
    private func put(_ c: String, _ k: String, _ v: [String: Any]) -> Bool {
        // Never store a record JSON cannot encode (CoreHost.json would give "{}", which loses the record)
        guard JSONSerialization.isValidJSONObject(v) else {
            let bad = v.filter { !JSONSerialization.isValidJSONObject(["x": $0.value]) }.map { $0.key }.sorted()
            NSLog("[store db] %@/%@ not written: not JSON (%@)", c, k, bad.joined(separator: ","))
            return false
        }
        let ok = store.putSync(c, k, CoreHost.json(v))
        if !ok { NSLog("[store db] %@/%@ write failed", c, k) }
        return ok
    }

    // MARK: device data

    private func device() -> [String: Any] {
        var d = get(C.device, "data") ?? [:]
        if d["serverConnectionConfigs"] == nil { d["serverConnectionConfigs"] = [] }
        return d
    }

    private func configRecords() -> [[String: Any]] { (device()["serverConnectionConfigs"] as? [[String: Any]]) ?? [] }

    private func config(_ r: [String: Any]) -> ServerConnectionConfig {
        let c = StoreRecords.config(r)
        c.token = SecureConnector.value(TokenKeys.access(c.id)) ?? ""
        return c
    }

    func getServerConnectionConfigs() -> [ServerConnectionConfig] { configRecords().map(config) }

    func currentServerConfig() -> ServerConnectionConfig? {
        guard let id = device()["lastServerConnectionConfigId"] as? String else { return nil }
        return configRecords().first(where: { ($0["id"] as? String) == id }).map(config)
    }

    func getLastActiveConfigIndex() -> Int? { currentServerConfig()?.index }

    /// Database.setServerConnectionConfig: update the connection with this id (or add it) and make it the current one
    func setServerConnectionConfig(config c: ServerConnectionConfig) {
        lock.lock(); defer { lock.unlock() }
        var d = device()
        var configs = (d["serverConnectionConfigs"] as? [[String: Any]]) ?? []
        if !c.token.isEmpty { SecureConnector.setValue(TokenKeys.access(c.id), c.token) }
        var record = StoreRecords.configRecord(c)
        record["tokenInSecure"] = true
        if let i = configs.firstIndex(where: { ($0["id"] as? String) == c.id }) {
            record["index"] = configs[i]["index"] ?? c.index
            configs[i] = configs[i].merging(record) { _, new in new }
        } else {
            if c.index == 0 { record["index"] = ((configs.compactMap { ($0["index"] as? NSNumber)?.intValue }.max()) ?? 0) + 1 }
            configs.append(record)
        }
        d["serverConnectionConfigs"] = configs
        d["lastServerConnectionConfigId"] = c.id
        put(C.device, "data", d)
    }

    func updateCurrentToken(_ token: String) {
        guard let id = device()["lastServerConnectionConfigId"] as? String else { return }
        SecureConnector.setValue(TokenKeys.access(id), token)
    }

    func deleteServerConnectionConfig(id: String) {
        lock.lock(); defer { lock.unlock() }
        var d = device()
        d["serverConnectionConfigs"] = configRecords().filter { ($0["id"] as? String) != id }
        if (d["lastServerConnectionConfigId"] as? String) == id { d["lastServerConnectionConfigId"] = NSNull() }
        SecureConnector.remove(TokenKeys.access(id))
        put(C.device, "data", d)
    }

    func setLastActiveConfigIndexToNil() {
        lock.lock(); defer { lock.unlock() }
        var d = device()
        d["lastServerConnectionConfigId"] = NSNull()
        put(C.device, "data", d)
    }

    func getDeviceSettings() -> DeviceSettings { StoreRecords.settings(device()["deviceSettings"] as? [String: Any]) }

    /// The settings native knows are written over the stored ones; settings only the core knows are kept
    func setDeviceSettings(deviceSettings: DeviceSettings) {
        lock.lock(); defer { lock.unlock() }
        var d = device()
        var s = (d["deviceSettings"] as? [String: Any]) ?? [:]
        for (k, v) in deviceSettingsToJSON(settings: deviceSettings) { s[k] = v }
        d["deviceSettings"] = s
        put(C.device, "data", d)
    }

    // MARK: local library items and files

    func getLocalLibraryItems() -> [LocalLibraryItem] { list(C.items).map(StoreRecords.item) }

    func getLocalLibraryItem(localLibraryItemId: String) -> LocalLibraryItem? { get(C.items, localLibraryItemId).map(StoreRecords.item) }

    func getLocalLibraryItem(byServerLibraryItemId id: String) -> LocalLibraryItem? {
        list(C.items).first(where: { ($0["libraryItemId"] as? String) == id }).map(StoreRecords.item)
    }

    func saveLocalLibraryItem(localLibraryItem: LocalLibraryItem) throws {
        guard put(C.items, localLibraryItem.id, StoreRecords.itemRecord(localLibraryItem)) else { throw StoreDatabaseError.writeFailed }
    }

    func deleteLocalLibraryItem(id: String) throws {
        guard store.deleteSync(C.items, id) else { throw StoreDatabaseError.writeFailed }
    }

    func getLocalFile(localFileId: String) -> LocalFile? {
        for r in list(C.items) {
            if let f = ((r["localFiles"] as? [[String: Any]]) ?? []).first(where: { ($0["id"] as? String) == localFileId }) {
                return StoreRecords.file(f)
            }
        }
        return nil
    }

    // MARK: local media progress

    func getAllLocalMediaProgress() -> [LocalMediaProgress] { list(C.progress).map(StoreRecords.progress) }

    func getLocalMediaProgress(localMediaProgressId: String) -> LocalMediaProgress? { get(C.progress, localMediaProgressId).map(StoreRecords.progress) }

    func saveLocalMediaProgress(_ p: LocalMediaProgress) throws {
        guard put(C.progress, p.id, StoreRecords.progressRecord(p)) else { throw StoreDatabaseError.writeFailed }
    }

    func removeLocalMediaProgress(localMediaProgressId: String) throws {
        guard store.deleteSync(C.progress, localMediaProgressId) else { throw StoreDatabaseError.writeFailed }
    }

    // MARK: playback sessions

    func getPlaybackSession(id: String) -> PlaybackSession? {
        lock.lock(); defer { lock.unlock() }
        return sessions[id]
    }

    /// The live sessions of this process (records from earlier launches are sent by the core's sync)
    func getAllPlaybackSessions() -> [PlaybackSession] {
        lock.lock(); defer { lock.unlock() }
        return Array(sessions.values)
    }

    /// Keeps the session for the app's player, in memory only. The `playbackSession` rows are the core's: its saver (saver.js) writes
    /// them while the session plays and its sync sends and removes them, so native never writes one (one owner).
    func savePlaybackSession(_ s: PlaybackSession) throws {
        lock.lock()
        sessions[s.id] = s
        lock.unlock()
    }

    func deletePlaybackSession(id: String) throws {
        lock.lock()
        sessions.removeValue(forKey: id)
        lock.unlock()
        guard store.deleteSync(C.sessions, id) else { throw StoreDatabaseError.writeFailed }
    }

    // MARK: download queue (native working state for URLSession transfers; one record per item, parts inside)

    func getDownloadItems() -> [DownloadItem] { list(C.downloads).map (StoreRecords.download) }

    func getDownloadItem(id: String) -> DownloadItem? { get(C.downloads, id).map (StoreRecords.download) }

    func saveDownloadItem(_ d: DownloadItem) throws {
        guard let id = d.id, put(C.downloads, id, StoreRecords.downloadRecord(d)) else { throw StoreDatabaseError.writeFailed }
    }

    func deleteDownloadItem(id: String) throws {
        guard store.deleteSync(C.downloads, id) else { throw StoreDatabaseError.writeFailed }
    }

    // MARK: player settings (speed and chapter track the native player keeps for itself)

    func playerSettings() -> PlayerSettings { get(C.player, "main").map(StoreRecords.player) ?? PlayerSettings() }

    func savePlayerSettings(_ p: PlayerSettings) throws {
        guard put(C.player, "main", StoreRecords.playerRecord(p)) else { throw StoreDatabaseError.writeFailed }
    }

    // MARK: logs: kept in memory and written to the core's `log` collection in one write every few seconds, so a log line does
    // not rewrite the collection file each time

    private var pendingLogs: [LogEntry] = []
    private var flushScheduled = false
    private let logQueue = DispatchQueue(label: "abs.store.log")

    func saveLog(_ entry: LogEntry) {
        logQueue.async {
            self.pendingLogs.append(entry)
            if self.flushScheduled { return }
            self.flushScheduled = true
            self.logQueue.asyncAfter(deadline: .now() + 5) { self.flushLogs() }
        }
    }

    private func flushLogs() {
        let batch = pendingLogs
        pendingLogs = []
        flushScheduled = false
        guard !batch.isEmpty else { return }
        let items: [[String: Any]] = batch.map { ["key": $0.id, "value": CoreHost.json(StoreRecords.logRecord($0))] }
        store.call("putMany", ["collection": C.log, "items": items]) { ok, _ in
            if !ok { NSLog("[store db] log write failed (%d lines)", batch.count) }
        }
    }

    func getAllLogs() -> [LogEntry] {
        let pending = logQueue.sync { pendingLogs }
        return (list(C.log).map(StoreRecords.log) + pending).sorted { $0.timestamp < $1.timestamp }
    }

    func clearLogs() throws {
        logQueue.sync { pendingLogs = [] }
        let ok = store.clearSync(C.log)
        if !ok { throw StoreDatabaseError.writeFailed }
    }

    /// Saves an object of a kind this database keeps (used by Object.save() and update())
    @discardableResult
    func saveOwned(_ obj: Object) throws -> Bool {
        switch obj {
        case let s as PlaybackSession: try savePlaybackSession(s)
        case let p as LocalMediaProgress: try saveLocalMediaProgress(p)
        case let i as LocalLibraryItem: try saveLocalLibraryItem(localLibraryItem: i)
        case let d as DownloadItem: try saveDownloadItem(d)
        case let p as PlayerSettings: try savePlayerSettings(p)
        default: return false
        }
        return true
    }

}

enum StoreDatabaseError: Error {
    case writeFailed
    case notStored // a kind of object the database does not keep
}

/// Keychain keys of the core (SecureConnector's service): the refresh token under the connection id, the access token under access:<id>
enum TokenKeys {
    static func access(_ id: String) -> String { "access:\(id)" }
    static func refresh(_ id: String) -> String { id }
}
