import Foundation

/// The `tts` connector on iOS, the part the core still uses (counterpart of the Android TtsConnector.kt `pause`).
/// - `pause {reason}`: the sleep timer's pause when the core does not hold the read-aloud (tts.js falls back to it). Pauses the running
///   read-aloud session, if any.
/// Everything else is not on iOS yet and says so: the old native snapshot and rate (tts.getSnapshot, tts.getRate) are not read here, so
/// the core's one-time import (readAloud.js importNative) waits and marks nothing done; chapter sleep and media keys of the old path
/// stay on the old path (tts.mediaKey would only send the key back to the core, so it is refused rather than relayed).
final class TtsConnector: CoreConnector {
    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        guard method == "pause" else { return reply(false, "tts.\(method) not on iOS yet") }
        let reason = ReadAloudConnector.string(args["reason"])
        DispatchQueue.main.async { ReadAloudConnector.shared.pauseSpeech(reason: reason) }
        reply(true, "")
    }
}
