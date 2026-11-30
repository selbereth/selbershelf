//
//  Database.swift
//  App
//
//  Created by Rasmus Krämer on 11.04.22.
//

import Foundation

/// The app's one database is the JS core's store (one database for iOS and Android, decided 2026-11-26). This class keeps the method
/// names the native code has always called and hands each one to StoreDatabase, which reads and writes the same rows as the core.
class Database {
    public static var shared = {
        return Database()
    }()

    private let store = StoreDatabase.shared

    private init() {}

    // MARK: server connections

    public func setServerConnectionConfig(config: ServerConnectionConfig) { store.setServerConnectionConfig(config: config) }
    public func updateServerConnectionConfigToken(newToken: String) { store.updateCurrentToken(newToken) }
    public func deleteServerConnectionConfig(id: String) { store.deleteServerConnectionConfig(id: id) }
    public func getServerConnectionConfigs() -> [ServerConnectionConfig] { store.getServerConnectionConfigs() }
    public func setLastActiveConfigIndexToNil() { store.setLastActiveConfigIndexToNil() }
    public func getLastActiveConfigIndex() -> Int? { store.getLastActiveConfigIndex() }

    // MARK: settings

    public func setDeviceSettings(deviceSettings: DeviceSettings) { store.setDeviceSettings(deviceSettings: deviceSettings) }
    public func getDeviceSettings() -> DeviceSettings { store.getDeviceSettings() }

    // MARK: local library items and files

    public func getLocalLibraryItems(mediaType: MediaType? = nil) -> [LocalLibraryItem] { store.getLocalLibraryItems() }
    public func getLocalLibraryItem(byServerLibraryItemId: String) -> LocalLibraryItem? { store.getLocalLibraryItem(byServerLibraryItemId: byServerLibraryItemId) }
    public func getLocalLibraryItem(localLibraryItemId: String) -> LocalLibraryItem? { store.getLocalLibraryItem(localLibraryItemId: localLibraryItemId) }
    public func saveLocalLibraryItem(localLibraryItem: LocalLibraryItem) throws { try store.saveLocalLibraryItem(localLibraryItem: localLibraryItem) }
    public func getLocalFile(localFileId: String) -> LocalFile? { store.getLocalFile(localFileId: localFileId) }

    // MARK: download queue

    public func getDownloadItem(downloadItemId: String) -> DownloadItem? { store.getDownloadItem(id: downloadItemId) }
    public func getDownloadItem(libraryItemId: String) -> DownloadItem? { store.getDownloadItems().first(where: { $0.libraryItemId == libraryItemId }) }
    public func getDownloadItem(downloadItemPartId: String) -> DownloadItem? {
        store.getDownloadItems().first(where: { $0.downloadItemParts.contains(where: { $0.id == downloadItemPartId }) })
    }
    public func saveDownloadItem(_ downloadItem: DownloadItem) throws { try store.saveDownloadItem(downloadItem) }

    // MARK: local media progress

    public func getAllLocalMediaProgress() -> [LocalMediaProgress] { store.getAllLocalMediaProgress() }
    // For books this will just be the localLibraryItemId for podcast episodes this will be "{localLibraryItemId}-{episodeId}"
    public func getLocalMediaProgress(localMediaProgressId: String) -> LocalMediaProgress? { store.getLocalMediaProgress(localMediaProgressId: localMediaProgressId) }
    public func removeLocalMediaProgress(localMediaProgressId: String) throws { try store.removeLocalMediaProgress(localMediaProgressId: localMediaProgressId) }

    // MARK: playback sessions

    public func getAllPlaybackSessions() -> [PlaybackSession] { store.getAllPlaybackSessions() }
    public func getPlaybackSession(id: String) -> PlaybackSession? { store.getPlaybackSession(id: id) }

    // MARK: logs (the core's `log` collection; the core removes entries older than 48 hours when the UI opens)

    public func saveLog(_ log: LogEntry) throws { store.saveLog(log) }
    public func getAllLogs() -> [LogEntry] { store.getAllLogs() }
    public func clearLogs() throws { try store.clearLogs() }
}
