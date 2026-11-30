//
//  LogEntry.swift
//  Audiobookshelf
//
//  Created by Christopher Jensen-Reimann on 9/3/25.
//

import Foundation

class LogEntry: Object, Codable {
  var id: String = UUID().uuidString
  var tag: String = ""
  var level: String = ""
  var message: String = ""
  var timestamp: Int = 0
}
