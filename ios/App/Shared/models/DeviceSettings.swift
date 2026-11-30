//
//  DeviceSettings.swift
//  App
//
//  Created by advplyr on 7/2/22.
//

import Foundation

class DeviceSettings: Object {
    var disableAutoRewind: Bool = false
    var enableAltView: Bool = true
    var allowSeekingOnMediaControls: Bool = false
    var jumpBackwardsTime: Int = 10
    var jumpForwardTime: Int = 10
    var lockOrientation: String = "NONE"
    var hapticFeedback: String = "LIGHT"
    var languageCode: String = "en-us"
    var downloadUsingCellular: String = "ALWAYS"
    var streamingUsingCellular: String = "ALWAYS"
    var disableSleepTimerFadeOut: Bool = false
}

func getDefaultDeviceSettings() -> DeviceSettings {
    return DeviceSettings()
}

func deviceSettingsToJSON(settings: DeviceSettings) -> Dictionary<String, Any> {
    return [
        "disableAutoRewind": settings.disableAutoRewind,
        "enableAltView": settings.enableAltView,
        "allowSeekingOnMediaControls": settings.allowSeekingOnMediaControls,
        "jumpBackwardsTime": settings.jumpBackwardsTime,
        "jumpForwardTime": settings.jumpForwardTime,
        "lockOrientation": settings.lockOrientation,
        "hapticFeedback": settings.hapticFeedback,
        "languageCode": settings.languageCode,
        "downloadUsingCellular": settings.downloadUsingCellular,
        "streamingUsingCellular": settings.streamingUsingCellular,
        "disableSleepTimerFadeOut": settings.disableSleepTimerFadeOut
    ]
}
