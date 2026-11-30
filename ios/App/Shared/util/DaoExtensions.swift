//
//  DaoExtensions.swift
//  App
//
//  Created by Ron Heft on 8/16/22.
//

import Foundation

/// Saving goes to the app's one database, the core store (StoreDatabase.swift). The model classes are plain objects: no Realm is opened.
extension Object {
    func save() throws {
        guard try StoreDatabase.shared.saveOwned(self) else { throw StoreDatabaseError.notStored }
    }

    /// Changes the object, then saves it (the name is kept from the Realm days, when this was a write transaction)
    func update(handler: () -> Void) throws {
        handler()
        try StoreDatabase.shared.saveOwned(self)
    }

    /// Kept for the callers written for Realm: an object that is not in a Realm is its own frozen and thawed copy
    func freezeIfManaged() -> Self { self }
    func thawIfManaged() -> Self? { self }
}

extension EmbeddedObject {
    // Required to disassociate from Realm when copying into local objects
    static func detachCopy<T:Codable>(of object: T?) -> T? {
        guard let object = object else { return nil }
        let json = try! JSONEncoder().encode(object)
        return try! JSONDecoder().decode(T.self, from: json)
    }
}

protocol Deletable {
    func delete() throws
}

extension Deletable where Self: Object {
    func delete() throws {
        if let session = self as? PlaybackSession { return try StoreDatabase.shared.deletePlaybackSession(id: session.id) }
        throw StoreDatabaseError.notStored
    }
}
