//
//  ServerConnectionConfig.swift
//  App
//
//  Created by Rasmus Krämer on 11.04.22.
//

import Foundation

class ServerConnectionConfig: Object {
    var id: String = UUID().uuidString
    var index: Int = 1
    var name: String = ""
    var address: String = ""
    var version: String = ""
    var userId: String = ""
    var username: String = ""
    var token: String = ""
}

class ServerConnectionConfigActiveIndex: Object {
    // This could overflow, but you really would have to try
    var index: Int?
}

func convertServerConnectionConfigToJSON(config: ServerConnectionConfig) -> Dictionary<String, Any> {
    return [
        "id": config.id,
        "name": config.name,
        "index": config.index,
        "address": config.address,
        "version": config.version,
        "userId": config.userId,
        "username": config.username,
        "token": config.token,
    ]
}
