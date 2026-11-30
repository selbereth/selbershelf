//
//  Model.swift
//  App
//
//  The model classes were RealmSwift objects. The app's one database is now the core store (StoreDatabase.swift), so they are plain
//  Swift objects: these bases keep the class declarations and list types the models were written with (decided 2026-11-26: no Realm).
//  Saving is StoreRecords + StoreDatabase; JSON for the UI and the server is each model's Codable.
//

import Foundation

/// Base of a stored model (formerly a Realm Object): a plain object
class Object: NSObject {}

/// Base of a model nested in another one (formerly a Realm EmbeddedObject): a plain object
class EmbeddedObject: NSObject {}

/// Formerly Realm's List: an array
typealias List<Element> = [Element]

extension Array {
    /// Realm List's name for append(contentsOf:)
    mutating func append<S: Sequence>(objectsIn items: S) where S.Element == Element {
        append(contentsOf: items)
    }
}
