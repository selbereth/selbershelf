import AVFoundation

/// The AVSpeechSynthesizer behind the read-aloud queue (ReadAloudQueue.swift). The rate and voice mapping is the one AbsTts.swift
/// uses. The synthesizer reports on the main thread, as the queue runs there.
final class AVSpeechReadAloudEngine: NSObject, ReadAloudSpeechEngine, AVSpeechSynthesizerDelegate {
    weak var callbacks: ReadAloudEngineCallbacks?

    private lazy var synth: AVSpeechSynthesizer = {
        let s = AVSpeechSynthesizer()
        s.delegate = self
        s.usesApplicationAudioSession = true
        return s
    }()
    private var rate: Float = 1
    private var voice: AVSpeechSynthesisVoice?
    /// The utterances the synthesizer holds, by object identity, with the queue's id. The utterance is kept so its identity stays.
    private var inFlight: [ObjectIdentifier: (utterance: AVSpeechUtterance, id: String)] = [:]

    func configure(rate: Float, voiceId: String?, lang: String?) -> Bool {
        self.rate = rate
        var found: AVSpeechSynthesisVoice?
        if let id = voiceId, let v = AVSpeechSynthesisVoice(identifier: id) {
            found = v
        } else if let lang = lang, !lang.isEmpty {
            found = AVSpeechSynthesisVoice(language: lang)
        }
        voice = found
        // AVSpeech falls back to the default voice when no language is named; a named language without a voice is missing
        return found == nil && (lang.map { !$0.isEmpty } ?? false)
    }

    func speak(_ utteranceId: String, _ text: String) {
        let u = AVSpeechUtterance(string: text)
        // AVSpeechUtteranceDefaultSpeechRate is about 0.5 and maps to normal speed
        let def = AVSpeechUtteranceDefaultSpeechRate
        u.rate = min(max(def * rate, AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)
        u.voice = voice
        inFlight[ObjectIdentifier(u)] = (u, utteranceId)
        synth.speak(u)
    }

    func stop() {
        // Callbacks of the dropped utterances find nothing here and are ignored
        inFlight.removeAll()
        synth.stopSpeaking(at: .immediate)
    }

    // MARK: - AVSpeechSynthesizerDelegate

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        callbacks?.engineDidStart(inFlight[ObjectIdentifier(utterance)]?.id)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString characterRange: NSRange, utterance: AVSpeechUtterance) {
        guard let id = inFlight[ObjectIdentifier(utterance)]?.id else { return }
        callbacks?.engineWillSpeakRange(id, start: characterRange.location, end: characterRange.location + characterRange.length)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = inFlight.removeValue(forKey: ObjectIdentifier(utterance))?.id
        callbacks?.engineDidFinish(id)
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        // Cancelled by stop(): the queue has already moved to a new generation, so nothing is reported
        inFlight.removeValue(forKey: ObjectIdentifier(utterance))
    }
}
