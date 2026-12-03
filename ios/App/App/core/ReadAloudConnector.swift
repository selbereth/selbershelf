import AVFoundation
import Foundation
import MediaPlayer

/// The `readAloud` connector on iOS: the counterpart of android/.../core/ReadAloudConnector.kt. The contract is the header of
/// utils/core/modules/readAloud.js. Native only speaks and reports: the calls go to the speech queue (ReadAloudQueue.swift), its facts
/// go up as events. The audio session, interruptions, the lock screen and the remote commands are platform API; what they mean is
/// the core's (a media button is sent as `mediaKey` with its Android key code, and the core decides what it does).
///
/// Runs only while the core switch `coreRead` is on (CoreSwitch, UserDefaults `core.coreRead`); otherwise every call is refused.
final class ReadAloudConnector: CoreConnector, ReadAloudQueueListener {
    static let shared = ReadAloudConnector()

    /// Android key codes of the media buttons (readAloud.js KC): the core reads these, so native sends the same numbers.
    enum Key {
        static let play = 126
        static let pause = 127
        static let playPause = 85
        static let stop = 86
        static let next = 87
        static let previous = 88
    }

    private let engine = AVSpeechReadAloudEngine()
    private lazy var queue: ReadAloudQueue = {
        let q = ReadAloudQueue(engine: engine, listener: self)
        engine.callbacks = q
        q.engineDidBecomeReady()
        return q
    }()

    /// A session is running natively (restart done, not stopped). Calls that need one answer 'no read-aloud session' otherwise.
    private var started = false
    /// The pause came from a temporary audio-focus loss; focusGained is sent when the focus is back
    private var pausedForFocus = false
    private var title = ""
    private var author = ""
    private var observers: [NSObjectProtocol] = []
    private var commandTargets: [(MPRemoteCommand, Any)] = []

    private init() {}

    // MARK: - CoreConnector

    func call(_ method: String, _ args: [String: Any], reply: @escaping (Bool, String) -> Void) {
        guard CoreSwitch.all()["coreRead"] == true else { return reply(false, "readAloud is off (coreRead)") }
        DispatchQueue.main.async {
            switch method {
            case "restart":
                let sentences = ReadAloudConnector.sentences(args["sentences"])
                let startId = ReadAloudConnector.int(args["startId"])
                let done = (args["done"] as? Bool) ?? false
                let rate = Float(ReadAloudConnector.double(args["rate"]) ?? 1)
                self.title = ReadAloudConnector.string(args["title"]) ?? ""
                self.author = ReadAloudConnector.string(args["author"]) ?? ""
                do { try self.startAudio() } catch { return reply(false, "read-aloud audio session: \(error.localizedDescription)") }
                self.started = true
                self.registerRemoteCommands()
                self.queue.restart(rate: rate,
                                   voiceId: ReadAloudConnector.string(args["voiceId"]),
                                   lang: ReadAloudConnector.string(args["lang"]),
                                   sentences: sentences,
                                   startId: startId,
                                   done: done,
                                   words: (args["words"] as? Bool) ?? false)
                self.updateNowPlaying()
                reply(true, "")
            case "speak":
                guard self.started else { return reply(false, "no read-aloud session") }
                self.queue.speak(ReadAloudConnector.sentences(args["sentences"]), done: (args["done"] as? Bool) ?? false)
                reply(true, "")
            case "play":
                guard self.started else { return reply(false, "no read-aloud session") }
                do { try self.startAudio() } catch { return reply(false, "read-aloud audio session: \(error.localizedDescription)") }
                self.queue.play(rate: Float(ReadAloudConnector.double(args["rate"]) ?? 1))
                self.updateNowPlaying()
                reply(true, "")
            case "pauseBefore":
                // nil cancels; a pause for a sentence of a session that is not running is an error (the core logs it)
                guard let id = ReadAloudConnector.int(args["id"]) else {
                    self.queue.pauseBefore(nil)
                    return reply(true, "")
                }
                guard self.started else { return reply(false, "no read-aloud session") }
                self.queue.pauseBefore(id)
                reply(true, "")
            case "words":
                self.queue.setWords((args["on"] as? Bool) ?? false)
                reply(true, "")
            case "pause":
                if self.started { self.queue.pause(reason: nil) }
                self.updateNowPlaying()
                reply(true, "")
            case "stop":
                self.stopSession()
                reply(true, "")
            default:
                reply(false, "unknown readAloud.\(method)")
            }
        }
    }

    // MARK: - Used by TtsConnector (tts.pause, the sleep timer's fallback)

    /// Pauses the running speech with the reason (a no-op when no session runs). Runs on the main thread.
    func pauseSpeech(reason: String?) {
        guard started else { return }
        queue.pause(reason: reason)
        updateNowPlaying()
    }

    // MARK: - ReadAloudQueueListener (events up, through CoreHost)

    func onSentenceStart(id: Int, queued: Int) {
        CoreHost.shared.emit("readAloud", "sentenceStart", ["id": id, "queued": queued])
    }

    func onSentenceDone(id: Int, queued: Int) {
        CoreHost.shared.emit("readAloud", "sentenceDone", ["id": id, "queued": queued])
    }

    func onState(playing: Bool, reason: String?) {
        CoreHost.shared.emit("readAloud", "state", ["playing": playing, "reason": (reason as Any?) ?? NSNull()])
        updateNowPlaying()
    }

    func onError(message: String) {
        CoreHost.shared.emit("readAloud", "error", ["message": message])
    }

    func onEnded() {
        CoreHost.shared.emit("readAloud", "ended", [:])
        updateNowPlaying()
    }

    func onWord(id: Int, start: Int, end: Int) {
        CoreHost.shared.emit("readAloud", "word", ["id": id, "start": start, "end": end])
    }

    // MARK: - Session

    /// Playback category for speech with the screen locked, and the session active. Observers are added once.
    private func startAudio() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio, options: [])
        try session.setActive(true)
        observeAudioSession()
    }

    private func stopSession() {
        queue.stop()
        started = false
        pausedForFocus = false
        unregisterRemoteCommands()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // MARK: - Interruptions and route (native facts; the queue decides the pause, the core the rest)

    private func observeAudioSession() {
        if !observers.isEmpty { return }
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
            self?.handleInterruption(n)
        })
        observers.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] n in
            self?.handleRouteChange(n)
        })
    }

    private func handleInterruption(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            if started && queue.playing {
                pausedForFocus = true
                queue.pause(reason: readAloudFocusReason)
            }
            return
        }
        // The contract: native does not resume by itself. It reports the focus back once, and the core decides
        let optionRaw = (n.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
        let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optionRaw).contains(.shouldResume)
        let wasPausedForFocus = pausedForFocus
        pausedForFocus = false
        if started && wasPausedForFocus && shouldResume {
            CoreHost.shared.emit("readAloud", "focusGained", [:])
        }
    }

    private func handleRouteChange(_ n: Notification) {
        guard let raw = n.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        // Headphones unplugged: a plain pause (the core saves it as a stop)
        if reason == .oldDeviceUnavailable && started && queue.playing {
            queue.pause(reason: nil)
        }
    }

    // MARK: - Lock screen

    private func registerRemoteCommands() {
        unregisterRemoteCommands()
        let center = MPRemoteCommandCenter.shared()
        func add(_ command: MPRemoteCommand, _ keyCode: Int) {
            command.isEnabled = true
            let target = command.addTarget { [weak self] _ in
                self?.mediaKey(keyCode)
                return .success
            }
            commandTargets.append((command, target))
        }
        add(center.playCommand, Key.play)
        add(center.pauseCommand, Key.pause)
        add(center.togglePlayPauseCommand, Key.playPause)
        add(center.stopCommand, Key.stop)
        add(center.nextTrackCommand, Key.next)
        add(center.previousTrackCommand, Key.previous)
    }

    private func unregisterRemoteCommands() {
        for (command, target) in commandTargets { command.removeTarget(target) }
        commandTargets.removeAll()
    }

    /// A media button while read aloud runs: the core decides what it does (readAloud.js onMediaKey)
    private func mediaKey(_ keyCode: Int) {
        CoreHost.shared.emit("readAloud", "mediaKey", ["keyCode": keyCode])
    }

    private func updateNowPlaying() {
        guard started else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: author,
            MPNowPlayingInfoPropertyPlaybackRate: queue.playing ? 1.0 : 0.0
        ]
    }

    // MARK: - JSON helpers (JSON numbers come as NSNumber, null as NSNull)

    static func int(_ value: Any?) -> Int? { (value as? NSNumber)?.intValue }

    static func double(_ value: Any?) -> Double? { (value as? NSNumber)?.doubleValue }

    /// A non-empty string, else nil (voiceId and lang are nil for the engine's default)
    static func string(_ value: Any?) -> String? {
        guard let s = value as? String, !s.isEmpty else { return nil }
        return s
    }

    static func sentences(_ value: Any?) -> [ReadAloudSentence] {
        guard let list = value as? [Any] else { return [] }
        return list.compactMap { item in
            guard let o = item as? [String: Any], let id = int(o["id"]), let text = o["text"] as? String else { return nil }
            return ReadAloudSentence(id: id, text: text)
        }
    }
}
