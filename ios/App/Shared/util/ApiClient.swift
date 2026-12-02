//
//  ApiClient.swift
//  App
//
//  Created by Rasmus Krämer on 13.04.22.
//

import Foundation
import Alamofire

class ApiClient {
    private static let secureStorage = SecureStorage()
    
    public static func getData(from url: URL, completion: @escaping (UIImage?) -> Void) {
        URLSession.shared.dataTask(with: url, completionHandler: {(data, response, error) in
            if let data = data {
                completion(UIImage(data:data))
            }
        }).resume()
    }
    
    public static func postResource<T: Decodable>(endpoint: String, parameters: [String: Any], decodable: T.Type = T.self, callback: ((_ param: T) -> Void)?) {
        if (Store.serverConfig == nil) {
            AbsLogger.error(message: "Server config not set")
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(Store.serverConfig!.token)"
        ]
        
        AF.request("\(Store.serverConfig!.address)/\(endpoint)", method: .post, parameters: parameters, encoding: JSONEncoding.default, headers: headers).responseDecodable(of: decodable) { response in
            switch response.result {
            case .success(let obj):
                callback?(obj)
            case .failure(let error):
                AbsLogger.error(message: "api request to \(endpoint) failed")
                print(error)
            }
        }
    }
    
    public static func postResource<T: Encodable, U: Decodable>(endpoint: String, parameters: T, decodable: U.Type = U.self, callback: ((_ param: U) -> Void)?) {
        if (Store.serverConfig == nil) {
            AbsLogger.error(message: "Server config not set")
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(Store.serverConfig!.token)"
        ]
        
        AF.request("\(Store.serverConfig!.address)/\(endpoint)", method: .post, parameters: parameters, encoder: JSONParameterEncoder.default, headers: headers).responseDecodable(of: decodable) { response in
            switch response.result {
            case .success(let obj):
                callback?(obj)
            case .failure(let error):
                AbsLogger.error(message: "api request to \(endpoint) failed")
                print(error)
            }
        }
    }
    
    public static func postResource<T:Encodable>(endpoint: String, parameters: T) async -> Bool {
        return await withCheckedContinuation { continuation in
            postResource(endpoint: endpoint, parameters: parameters) { success in
                continuation.resume(returning: success)
            }
        }
    }
    
    public static func postResource<T:Encodable>(endpoint: String, parameters: T, callback: ((_ success: Bool) -> Void)?) {
        if (Store.serverConfig == nil) {
            AbsLogger.error(message: "Server config not set")
            callback?(false)
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(Store.serverConfig!.token)"
        ]
        
        AF.request("\(Store.serverConfig!.address)/\(endpoint)", method: .post, parameters: parameters, encoder: JSONParameterEncoder.default, headers: headers).response { response in
            switch response.result {
            case .success(_):
                callback?(true)
            case .failure(let error):
                AbsLogger.error(message: "api request to \(endpoint) failed")
                print(error)
                
                callback?(false)
            }
        }
    }
    
    public static func patchResource<T: Encodable>(endpoint: String, parameters: T, callback: ((_ success: Bool) -> Void)?) {
        if (Store.serverConfig == nil) {
            AbsLogger.error(message: "Server config not set")
            callback?(false)
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(Store.serverConfig!.token)"
        ]
        
        AF.request("\(Store.serverConfig!.address)/\(endpoint)", method: .patch, parameters: parameters, encoder: JSONParameterEncoder.default, headers: headers).response { response in
            switch response.result {
            case .success(_):
                callback?(true)
            case .failure(let error):
                AbsLogger.error(message: "api request to \(endpoint) failed")
                print(error)
                callback?(false)
            }
        }
    }
    
    public static func getResource<T: Decodable>(endpoint: String, decodable: T.Type = T.self) async -> T? {
        return await withCheckedContinuation { continuation in
            getResource(endpoint: endpoint, decodable: decodable) { result in
                continuation.resume(returning: result)
            }
        }
    }
    
    public static func getResource<T: Decodable>(endpoint: String, decodable: T.Type = T.self, callback: ((_ param: T?) -> Void)?) {
        if (Store.serverConfig == nil) {
            AbsLogger.error(message: "Server config not set")
            callback?(nil)
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(Store.serverConfig!.token)"
        ]
        
        AF.request("\(Store.serverConfig!.address)/\(endpoint)", method: .get, encoding: JSONEncoding.default, headers: headers).responseDecodable(of: decodable) { response in
            switch response.result {
                case .success(let obj):
                    callback?(obj)
                case .failure(let error):
                    AbsLogger.error(message: "api request to \(endpoint) failed")
                    print(error)
            }
        }
    }
    
    // MARK: - Token Refresh Handling

    // The JS core alone refreshes tokens and signs out: it single-flights a refresh per server (api.js refreshAuthTokens) and a refresh
    // token works once. On a 401 native asks the core to refresh, waits for the answer (with a timeout) and sends the request once more
    // with the access token the core stored in the shared secure store. Native does not call /auth/refresh, does not write tokens and
    // does not sign out: the core does all three (updateTokens and clearSession in db.js) and tells the UI.

    /// The same wait as Android's ApiHandler. The core queues the call until it is ready, so this also covers a core that is still starting.
    static let refreshTimeoutMs = 150000

    /// Asks the core to refresh a connection (`api.refreshAuthTokens`). A static var so the unit tests can answer without a core.
    static var askCoreToRefresh: (_ serverConnectionConfigId: String, _ reply: @escaping (_ ok: Bool, _ json: String) -> Void) -> Void = { serverConnectionConfigId, reply in
        CoreHost.shared.callUp("core", "api.refreshAuthTokens", ["serverConnectionConfigId": serverConnectionConfigId], timeoutMs: refreshTimeoutMs, callback: reply)
    }

    /// Calls back on the main queue with the access token the core stored, or nil when the core refused the login (it has signed out
    /// already), could not finish the refresh, or did not answer in time. Native does not refresh on its own in any of these cases.
    static func refreshedAccessToken(serverConnectionConfigId: String, completion: @escaping (_ accessToken: String?) -> Void) {
        askCoreToRefresh(serverConnectionConfigId) { ok, json in
            let result = ok ? CoreHost.parse(json)["result"] as? String : nil
            var accessToken: String? = nil
            if result == "success" {
                accessToken = SecureConnector.value(TokenKeys.access(serverConnectionConfigId))
            } else {
                AbsLogger.error(message: "refreshedAccessToken: the core did not refresh (\(result ?? (ok ? "no result" : json)))")
            }
            DispatchQueue.main.async {
                completion(accessToken?.isEmpty == false ? accessToken : nil)
            }
        }
    }

    /// The one retry after a 401: refresh through the core, then send the request again with the stored access token. No second refresh.
    private static func retryAfterUnauthorized<T: Decodable>(serverConfig: ServerConnectionConfig, endpoint: String, method: HTTPMethod, parameters: Any?, decodable: T.Type, completion: @escaping (_ ok: Bool, _ value: T?) -> Void) {
        refreshedAccessToken(serverConnectionConfigId: serverConfig.id) { accessToken in
            guard let accessToken = accessToken else {
                AbsLogger.error(message: "retryAfterUnauthorized: no new access token for \(endpoint), not retried")
                completion(false, nil)
                return
            }
            AbsLogger.info(message: "retryAfterUnauthorized: retrying \(endpoint) once with the refreshed token")
            retryOriginalRequest(address: serverConfig.address, endpoint: endpoint, method: method, parameters: parameters, decodable: decodable, accessToken: accessToken, completion: completion)
        }
    }

    /// Sends the request once more. `ok` is true for any 2xx answer, `value` is the decoded body when there is one.
    private static func retryOriginalRequest<T: Decodable>(address: String, endpoint: String, method: HTTPMethod, parameters: Any?, decodable: T.Type, accessToken: String, completion: @escaping (_ ok: Bool, _ value: T?) -> Void) {
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(accessToken)"
        ]
        
        let retryRequest: DataRequest
        
        switch method {
        case .get:
            retryRequest = AF.request("\(address)/\(endpoint)", method: .get, headers: headers)
        case .post:
            if let parameters = parameters as? [String: Any] {
                retryRequest = AF.request("\(address)/\(endpoint)", method: .post, parameters: parameters, encoding: JSONEncoding.default, headers: headers)
            } else if let encodableParams = parameters as? Encodable {
                retryRequest = AF.request("\(address)/\(endpoint)", method: .post, parameters: encodableParams, encoder: JSONParameterEncoder.default, headers: headers)
            } else {
                retryRequest = AF.request("\(address)/\(endpoint)", method: .post, headers: headers)
            }
        case .patch:
            if let encodableParams = parameters as? Encodable {
                retryRequest = AF.request("\(address)/\(endpoint)", method: .patch, parameters: encodableParams, encoder: JSONParameterEncoder.default, headers: headers)
            } else {
                retryRequest = AF.request("\(address)/\(endpoint)", method: .patch, headers: headers)
            }
        default:
            AbsLogger.error(message: "retryOriginalRequest: Unsupported method \(method)")
            completion(false, nil)
            return
        }
        
        retryRequest.response { response in
            guard let statusCode = response.response?.statusCode, (200...299).contains(statusCode) else {
                AbsLogger.error(message: "retryOriginalRequest: Request failed with status \(response.response?.statusCode ?? 0)")
                completion(false, nil)
                return
            }
            // An empty body or a plain "OK" (express) is a success without an object
            guard let data = response.data, !data.isEmpty else {
                completion(true, nil)
                return
            }
            if let value = try? JSONDecoder().decode(decodable, from: data) {
                completion(true, value)
            } else {
                AbsLogger.info(message: "retryOriginalRequest: body of \(endpoint) is not the expected JSON, returned without an object")
                completion(true, nil)
            }
        }
    }
    
    // MARK: - Enhanced API Methods with Token Refresh
    
    public static func getResourceWithTokenRefresh<T: Decodable>(endpoint: String, decodable: T.Type = T.self, callback: ((_ param: T?) -> Void)?) {
        guard let serverConfig = Store.serverConfig else {
            AbsLogger.error(message: "Server config not set")
            callback?(nil)
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(serverConfig.token)"
        ]
        
        let request = AF.request("\(serverConfig.address)/\(endpoint)", method: .get, headers: headers)
        
        request.responseDecodable(of: decodable) { response in
            if let statusCode = response.response?.statusCode, statusCode == 401 {
                AbsLogger.info(message: "getResourceWithTokenRefresh: 401 Unauthorized for request to \(endpoint) - asking the core to refresh")
                retryAfterUnauthorized(serverConfig: serverConfig, endpoint: endpoint, method: .get, parameters: nil, decodable: decodable) { _, value in
                    callback?(value)
                }
            } else {
                switch response.result {
                case .success(let obj):
                    callback?(obj)
                case .failure(let error):
                    AbsLogger.error(message: "api request to \(endpoint) failed")
                    print(error)
                    callback?(nil)
                }
            }
        }
    }
    
    public static func postResourceWithTokenRefresh<T: Encodable, U: Decodable>(endpoint: String, parameters: T, decodable: U.Type = U.self, callback: ((_ param: U?) -> Void)?) {
        guard let serverConfig = Store.serverConfig else {
            AbsLogger.error(message: "Server config not set")
            callback?(nil)
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(serverConfig.token)"
        ]
        
        let request = AF.request("\(serverConfig.address)/\(endpoint)", method: .post, parameters: parameters, encoder: JSONParameterEncoder.default, headers: headers)
        
        request.responseDecodable(of: decodable) { response in
            if let statusCode = response.response?.statusCode, statusCode == 401 {
                AbsLogger.info(message: "postResourceWithTokenRefresh: 401 Unauthorized for request to \(endpoint) - asking the core to refresh")
                retryAfterUnauthorized(serverConfig: serverConfig, endpoint: endpoint, method: .post, parameters: parameters, decodable: decodable) { _, value in
                    callback?(value)
                }
            } else {
                switch response.result {
                case .success(let obj):
                    callback?(obj)
                case .failure(let error):
                    AbsLogger.error(message: "api request to \(endpoint) failed")
                    print(error)
                    callback?(nil)
                }
            }
        }
    }

    /**
     * POST request for endpoints that only return success/failure
     */
    public static func postResourceWithTokenRefresh<T: Encodable>(endpoint: String, parameters: T, callback: ((_ success: Bool) -> Void)?) {
        guard let serverConfig = Store.serverConfig else {
            AbsLogger.error(message: "Server config not set")
            callback?(false)
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(serverConfig.token)"
        ]
        
        let request = AF.request("\(serverConfig.address)/\(endpoint)", method: .post, parameters: parameters, encoder: JSONParameterEncoder.default, headers: headers)
        
        request.response { response in
            if let statusCode = response.response?.statusCode, statusCode == 401 {
                AbsLogger.info(message: "postResourceWithTokenRefresh: 401 Unauthorized for request to \(endpoint) - asking the core to refresh")
                retryAfterUnauthorized(serverConfig: serverConfig, endpoint: endpoint, method: .post, parameters: parameters, decodable: EmptyResponse.self) { ok, _ in
                    callback?(ok)
                }
            } else {
                switch response.result {
                case .success(_):
                    callback?(true)
                case .failure(let error):
                    AbsLogger.error(message: "api request to \(endpoint) failed")
                    print(error)
                    callback?(false)
                }
            }
        }
    }
    
    public static func patchResourceWithTokenRefresh<T: Encodable>(endpoint: String, parameters: T, callback: ((_ success: Bool) -> Void)?) {
        guard let serverConfig = Store.serverConfig else {
            AbsLogger.error(message: "Server config not set")
            callback?(false)
            return
        }
        
        let headers: HTTPHeaders = [
            "Authorization": "Bearer \(serverConfig.token)"
        ]
        
        let request = AF.request("\(serverConfig.address)/\(endpoint)", method: .patch, parameters: parameters, encoder: JSONParameterEncoder.default, headers: headers)
        
        request.response { response in
            if let statusCode = response.response?.statusCode, statusCode == 401 {
                AbsLogger.info(message: "patchResourceWithTokenRefresh: 401 Unauthorized for request to \(endpoint) - asking the core to refresh")
                retryAfterUnauthorized(serverConfig: serverConfig, endpoint: endpoint, method: .patch, parameters: parameters, decodable: EmptyResponse.self) { ok, _ in
                    callback?(ok)
                }
            } else {
                switch response.result {
                case .success(_):
                    callback?(true)
                case .failure(let error):
                    AbsLogger.error(message: "api request to \(endpoint) failed")
                    print(error)
                    callback?(false)
                }
            }
        }
    }
    
    // MARK: - API Functions
    
    public static func startPlaybackSession(libraryItemId: String, episodeId: String?, forceTranscode:Bool, callback: @escaping (_ param: PlaybackSession) -> Void) {
        var endpoint = "api/items/\(libraryItemId)/play"
        if episodeId != nil {
            endpoint += "/\(episodeId!)"
        }
        
        var systemInfo = utsname()
        uname(&systemInfo)
        let modelCode = withUnsafePointer(to: &systemInfo.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) {
                ptr in String.init(validatingUTF8: ptr)
            }
        }
        
        // Create an Encodable struct for the parameters
        let parameters = PlaybackSessionRequest(
            forceDirectPlay: !forceTranscode ? "1" : "",
            forceTranscode: forceTranscode ? "1" : "",
            mediaPlayer: "AVPlayer",
            deviceInfo: DeviceInfo(
                deviceId: UIDevice.current.identifierForVendor?.uuidString,
                manufacturer: "Apple",
                model: modelCode,
                clientVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
            )
        )
        
        // Use the new token refresh-enabled method
        postResourceWithTokenRefresh(endpoint: endpoint, parameters: parameters, decodable: PlaybackSession.self) { session in
            guard let session = session else {
                AbsLogger.error(message: "startPlaybackSession: Failed to create playback session")
                callback(PlaybackSession()) // Return empty session on failure
                return
            }
            
            // Set server connection info on the session
            session.serverConnectionConfigId = Store.serverConfig!.id
            session.serverAddress = Store.serverConfig!.address
            
            callback(session)
        }
    }
    
    // Progress reports (api/session/<id>/sync, api/session/local) and the upload of saved sessions (api/session/local-all) are
    // sent by the JS core: utils/core/modules/saver.js, progress.js and sync.js. The native copies were removed (2026-11-26).

    public static func updateMediaProgress<T:Encodable>(libraryItemId: String, episodeId: String?, payload: T, callback: @escaping () -> Void) {
        AbsLogger.info(message: "updateMediaProgress \(libraryItemId) \(episodeId ?? "NIL") \(payload)")
        let endpoint = episodeId?.isEmpty ?? true ? "api/me/progress/\(libraryItemId)" : "api/me/progress/\(libraryItemId)/\(episodeId ?? "")"
        patchResourceWithTokenRefresh(endpoint: endpoint, parameters: payload) { _ in
            callback()
        }
    }
    
    public static func getMediaProgress(libraryItemId: String, episodeId: String?) async -> MediaProgress? {
        AbsLogger.info(message: "getMediaProgress \(libraryItemId) \(episodeId ?? "NIL")")
        let endpoint = episodeId?.isEmpty ?? true ? "api/me/progress/\(libraryItemId)" : "api/me/progress/\(libraryItemId)/\(episodeId ?? "")"
        return await withCheckedContinuation { continuation in
            getResourceWithTokenRefresh(endpoint: endpoint, decodable: MediaProgress.self) { result in
                continuation.resume(returning: result)
            }
        }
    }
    
    public static func getCurrentUser() async -> User? {
        AbsLogger.info(message: "getCurrentUser")
        return await withCheckedContinuation { continuation in
            getResourceWithTokenRefresh(endpoint: "api/me", decodable: User.self) { result in
                continuation.resume(returning: result)
            }
        }
    }
    
    public static func getLibraryItemWithProgress(libraryItemId: String, episodeId: String?, callback: @escaping (_ param: LibraryItem?) -> Void) {
        var endpoint = "api/items/\(libraryItemId)?expanded=1&include=progress"
        if episodeId != nil {
            endpoint += "&episodeId=\(episodeId!)"
        }

        getResourceWithTokenRefresh(endpoint: endpoint, decodable: LibraryItem.self) { obj in
            callback(obj)
        }
    }
    
    public static func pingServer() async -> Bool {
        var status = true
        AF.request("\(Store.serverConfig!.address)/ping", method: .get).responseDecodable(of: PingResponsePayload.self) { response in
            switch response.result {
                case .success:
                    status = true
                case .failure:
                    status = false
            }
        }
        return status
    }
}

struct LocalMediaProgressSyncPayload: Codable {
    var localMediaProgress: [LocalMediaProgress]
}

struct PingResponsePayload: Codable {
    var success: Bool
}

struct MediaProgressSyncResponsePayload: Decodable {
    var numServerProgressUpdates: Int?
    var localProgressUpdates: [LocalMediaProgress]?
    
    private enum CodingKeys : String, CodingKey {
        case numServerProgressUpdates, localProgressUpdates
    }
    
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        numServerProgressUpdates = try? values.intOrStringDecoder(key: .numServerProgressUpdates)
        localProgressUpdates = try? values.decode([LocalMediaProgress].self, forKey: .localProgressUpdates)
    }
}

struct LocalMediaProgressSyncResultsPayload: Codable {
    var numLocalMediaProgressForServer: Int?
    var numServerProgressUpdates: Int?
    var numLocalProgressUpdates: Int?
}

struct PartialPlaybackSessionSyncPayload: Encodable {
    let id: String
    let userId: String?
    let libraryItemId: String?
    let episodeId: String?
    let mediaType: String
    let displayTitle: String?
    let displayAuthor: String?
    let duration: Double
    let playMethod: Int
    let startedAt: Double?
    let updatedAt: Double?
    let timeListening: Double
    let currentTime: Double
    let mediaPlayer: String
    let deviceInfo: [String: String?]?

    init(from session: PlaybackSession, includeDeviceInfo: Bool) {
        id = session.id
        userId = session.userId
        libraryItemId = session.libraryItemId
        episodeId = session.episodeId
        mediaType = session.mediaType
        displayTitle = session.displayTitle
        displayAuthor = session.displayAuthor
        duration = session.duration
        playMethod = session.playMethod
        startedAt = session.startedAt
        updatedAt = session.updatedAt
        timeListening = session.timeListening
        currentTime = session.currentTime
        mediaPlayer = session.mediaPlayer
        deviceInfo = includeDeviceInfo ? session.deviceInfo : nil
    }
}

struct LocalPlaybackSessionSyncAllPayload: Encodable {
    var sessions: [PartialPlaybackSessionSyncPayload]
    var deviceInfo: [String: String?]?
}

struct Connectivity {
  static private let sharedInstance = NetworkReachabilityManager()!
  static var isConnectedToInternet:Bool {
      return self.sharedInstance.isReachable
    }
}

// MARK: - Response Models

struct EmptyResponse: Decodable {}

struct PlaybackSessionRequest: Encodable {
    let forceDirectPlay: String
    let forceTranscode: String
    let mediaPlayer: String
    let deviceInfo: DeviceInfo
}

struct DeviceInfo: Encodable {
    let deviceId: String?
    let manufacturer: String
    let model: String?
    let clientVersion: String?
}
