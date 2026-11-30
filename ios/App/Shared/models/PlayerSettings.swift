//
//  PlayerSettings.swift
//  App
//
//  Created by Ron Heft on 8/18/22.
//

import Foundation

class PlayerSettings: Object {
    // The webapp has a persisted setting for playback speed, but it's not always available to the native code
    // Lets track it natively as well, so we never have a situation where the UI and native player are out of sync
    var playbackRate: Float = 1.0
    var chapterTrack: Bool = true

    
    // One record in the core store (collection playerSettings); change it with update { } to save it
    static func main() -> PlayerSettings {
        StoreDatabase.shared.playerSettings()
    }
}
