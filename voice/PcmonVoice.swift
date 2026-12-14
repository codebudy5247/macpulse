// PcmonVoice: listens to the microphone once and transcribes with Apple's speech recognizer
// (on-device when the Mac supports it). Writes JSON lines to the file given by --out:
//   {"type":"pid","pid":123}            first line, so the caller can signal us
//   {"type":"ready","onDevice":true}    microphone is live
//   {"type":"level","value":0.42}       input level 0…1, ~12 times a second
//   {"type":"partial","text":"…"}       running transcript
//   {"type":"final","text":"…"}         last line on success
//   {"type":"error","message":"…"}      last line on failure
// Stops by itself after a pause in speech, or on SIGINT (finish now) / SIGTERM (cancel).
// It is an app bundle (not a bare binary) so macOS asks for microphone and speech permission for it.
//
// Wake mode (--wake, run by launchd): listens continuously, on-device only, for "hey <name>". After the
// wake phrase it plays a cue, takes the request up to the next pause, and runs the command given after
// "--" with the request as the last argument. Nothing is recorded or logged except that it woke.
import AVFoundation
import Foundation
import Speech

// ---------- arguments & output ----------
enum Opt {
    static var outPath = ""
    static var localeId = Locale.current.identifier
    static var silenceSeconds = 1.6
    static var maxSeconds = 45.0
    static var handle: FileHandle?
    static let writeQueue = DispatchQueue(label: "out")
    static var wake = false
    static var wakeName = "Atlas"
    static var onWake: [String] = []
    static var debug = false
    static var aliases: [String] = []   // --aliases: more ways the recognizer mishears the name
    static var detector: [String] = []  // --detector-arg (repeated): a wake word detector to pipe 16 kHz audio to
    static var phrase = ""              // --phrase: the wake phrase, for the log ("hey Jarvis")
    static var sayVoice = ""   // --voice: the voice for "Yes?", to match the replies
    // words the recognizer should expect (boosts names it would otherwise mishear)
    static var hints = ["pcmon", "Docker", "PM2", "YouTube", "Spotify", "Downloads", "Desktop", "Finder",
                        "Safari", "Chrome", "Wi-Fi", "dark mode", "Claude", "container", "lofi", "Netflix", "skip intro", "next episode", "Prime Video", "Hotstar"]
}
var argIter = CommandLine.arguments.dropFirst().makeIterator()
while let a = argIter.next() {
    switch a {
    case "--out": Opt.outPath = argIter.next() ?? ""
    case "--locale": Opt.localeId = argIter.next() ?? Opt.localeId
    case "--silence": Opt.silenceSeconds = Double(argIter.next() ?? "") ?? Opt.silenceSeconds
    case "--max": Opt.maxSeconds = Double(argIter.next() ?? "") ?? Opt.maxSeconds
    case "--wake": Opt.wake = true
    case "--debug": Opt.debug = true   // logs transcripts: testing only
    case "--name": Opt.wakeName = argIter.next() ?? Opt.wakeName
    case "--detector-arg": if let v = argIter.next() { Opt.detector.append(v) }
    case "--phrase": Opt.phrase = argIter.next() ?? ""
    case "--aliases": Opt.aliases += (argIter.next() ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    case "--voice": Opt.sayVoice = argIter.next() ?? ""
    case "--hints": Opt.hints += (argIter.next() ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    case "--": while let r = argIter.next() { Opt.onWake.append(r) }
    default: break
    }
}
// with a wake word model the name to listen for (and strip from the request) is the one in its phrase
if !Opt.detector.isEmpty, !Opt.phrase.isEmpty {
    let spoken = Opt.phrase.replacingOccurrences(of: "^\\s*(hey|hi|ok|okay)\\s+", with: "", options: [.regularExpression, .caseInsensitive])
    if !spoken.isEmpty { Opt.wakeName = spoken }
}
if Opt.wake { runWakeMode() }
if Opt.outPath.isEmpty { exit(2) }
FileManager.default.createFile(atPath: Opt.outPath, contents: nil)
Opt.handle = FileHandle(forWritingAtPath: Opt.outPath)
if Opt.handle == nil { exit(2) }

func emit(_ obj: [String: Any]) {
    Opt.writeQueue.sync {
        if let data = try? JSONSerialization.data(withJSONObject: obj), var line = String(data: data, encoding: .utf8) {
            line += "\n"
            Opt.handle?.write(line.data(using: .utf8)!)
        }
    }
}
func fail(_ message: String) -> Never {
    emit(["type": "error", "message": message])
    exit(1)
}

emit(["type": "pid", "pid": Int(ProcessInfo.processInfo.processIdentifier)])

// ---------- listener ----------
final class Listener {
    let engine = AVAudioEngine()
    var recognizer: SFSpeechRecognizer?
    var request = SFSpeechAudioBufferRecognitionRequest()
    var task: SFSpeechRecognitionTask?
    var committed = ""   // finished segments (the recognizer resets after a pause)
    var segment = ""     // the segment being recognized now
    var text: String { [committed, segment].filter { !$0.isEmpty }.joined(separator: " ") }
    var lastChange = Date()
    var started = Date()
    var stopping = false
    var finished = false
    var lastLevel = Date.distantPast
    var peakDb: Float = -160
    var onDevice = false
    var retried = false
    var lastError = ""

    func authorize() {
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard status == .authorized else {
                    fail("Speech recognition is not allowed. Turn on \"pcmon voice\" in System Settings → Privacy & Security → Speech Recognition.")
                }
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    DispatchQueue.main.async {
                        if granted { self.begin() } else {
                            fail("Microphone access is not allowed. Turn on \"pcmon voice\" in System Settings → Privacy & Security → Microphone.")
                        }
                    }
                }
            }
        }
    }

    func begin() {
        guard let rec = SFSpeechRecognizer(locale: Locale(identifier: Opt.localeId)) else {
            fail("Speech recognition does not support the language \(Opt.localeId).")
        }
        guard rec.isAvailable else { fail("Speech recognition is not available right now (is Siri / Dictation turned off?).") }
        recognizer = rec
        onDevice = rec.supportsOnDeviceRecognition

        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { fail("No microphone input found.") }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            self.request.append(buffer)
            self.measure(buffer)
        }
        engine.prepare()
        do { try engine.start() } catch { fail("Could not start the microphone: \(error.localizedDescription)") }
        started = Date()
        lastChange = Date()
        emit(["type": "info", "device": AVCaptureDevice.default(for: .audio)?.localizedName ?? "unknown",
              "sampleRate": format.sampleRate, "channels": Int(format.channelCount),
              "locale": rec.locale.identifier, "onDevice": onDevice])
        startTask()
        emit(["type": "ready", "onDevice": onDevice])

        Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { _ in
            let now = Date()
            let heard = !self.text.isEmpty
            if heard && now.timeIntervalSince(self.lastChange) > Opt.silenceSeconds { self.stop("pause") }
            if !heard && now.timeIntervalSince(self.started) > 10 { self.stop("nothing heard") }
            if now.timeIntervalSince(self.started) > Opt.maxSeconds { self.stop("time limit") }
        }
    }

    func startTask() {
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        request.requiresOnDeviceRecognition = onDevice // audio stays on this Mac when supported
        request.contextualStrings = Opt.hints + [Opt.wakeName]
        task = recognizer!.recognitionTask(with: request) { result, error in
            DispatchQueue.main.async { self.handle(result, error) }
        }
    }

    func handle(_ result: SFSpeechRecognitionResult?, _ error: Error?) {
        if let r = result {
            let t = r.bestTranscription.formattedString
            if t.isEmpty {
                // recognizer reset after a pause: keep what we have and start a new segment
                if !segment.isEmpty { committed = text; segment = "" }
            } else if t != segment {
                segment = t
                lastChange = Date()
                emit(["type": "partial", "text": text])
            }
            if r.isFinal { finish(); return }
        }
        guard let e = error as NSError? else { return }
        lastError = "\(e.localizedDescription) [\(e.domain) \(e.code)]"
        emit(["type": "diag", "error": lastError, "onDevice": onDevice])
        // on-device model missing or broken: try Apple's server recognizer once, keeping the mic running
        if onDevice && !retried && text.isEmpty && !stopping {
            retried = true
            onDevice = false
            request = SFSpeechAudioBufferRecognitionRequest()
            startTask()
            return
        }
        finish()
    }

    func measure(_ buffer: AVAudioPCMBuffer) {
        guard let data = buffer.floatChannelData?[0] else { return }
        let n = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0..<n { sum += data[i] * data[i] }
        let db = 20 * log10(max(sqrt(sum / Float(max(n, 1))), 1e-7))
        if db > peakDb { peakDb = db }
        let now = Date()
        if now.timeIntervalSince(lastLevel) > 0.08 {
            lastLevel = now
            emit(["type": "level", "value": Double(max(0, min(1, (db + 55) / 45)))])
        }
    }

    // stop listening; the recognizer then delivers its final result
    func stop(_ reason: String = "requested") {
        guard !stopping else { return }
        stopping = true
        emit(["type": "diag", "stop": reason])
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        request.endAudio()
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { self.finish() }
    }

    func finish() {
        guard !finished else { return }
        finished = true
        if !stopping { engine.stop() }
        emit(["type": "final", "text": text, "peakDb": Double(peakDb), "error": lastError, "onDevice": onDevice])
        exit(0)
    }
}

let listener = Listener()

signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigint.setEventHandler { listener.stop("requested") }
sigint.resume()
let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigterm.setEventHandler { emit(["type": "error", "message": "cancelled"]); exit(0) }
sigterm.resume()

listener.authorize()
RunLoop.main.run()

// ---------- wake mode ----------
func wlog(_ msg: String) {
    let ts = ISO8601DateFormatter().string(from: Date())
    FileHandle.standardOutput.write("\(ts) \(msg)\n".data(using: .utf8)!)
}

final class WakeListener {
    let engine = AVAudioEngine()
    var recognizer: SFSpeechRecognizer!
    let lock = NSLock()
    var request: SFSpeechAudioBufferRecognitionRequest?
    var task: SFSpeechRecognitionTask?
    var generation = 0
    let wakeRe: NSRegularExpression
    var transcript = ""
    var taskStarted = Date()
    var lastChange = Date()
    var awake = false
    var wakeAt = Date()
    var command = ""
    var quickFailures = 0
    var acked = false      // said "Yes?" after a bare wake word
    var ackPlaying = false
    var followUp = false   // listening for a follow-up question, no wake word needed
    var followSeen: Date? = nil
    let followFile = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/pcmon/followup").path

    let nameRe: NSRegularExpression   // the real name only
    // With a wake word detector (--detector-arg), the recognizer only runs after the wake word: the detector
    // gets 16 kHz audio all the time, and the last 1.5 s is replayed into the recognizer when it fires.
    var oww: Bool { !Opt.detector.isEmpty }
    var detector: Process?
    var detectorIn: FileHandle?
    let audioQ = DispatchQueue(label: "wake.audio")
    var converter: AVAudioConverter?
    let detectorFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    var recent: [AVAudioPCMBuffer] = []   // the last ~1.5 s of microphone audio (audioQ only)
    var recentFrames: AVAudioFrameCount = 0
    var waitingLogged = false
    var failStreakLogged = false

    init(name: String) {
        // "hey atlas", "hi atlas", "ok atlas", or the bare name; plus common mishearings of the name
        // (built in for the default names, more with --aliases). A misheard form only wakes after hey/hi/ok.
        let lower = name.lowercased()
        var aliases: [String] = Opt.aliases
        if lower == "jarvis" { aliases += ["jarvi", "jervis", "jarvus", "service"] }
        if lower == "atlas" { aliases += ["at last", "atlast", "atlus", "atlis", "atlass", "atlases", "at las", "outlast", "at less", "adlas", "hatless"] }
        let esc = { (s: String) in NSRegularExpression.escapedPattern(for: s.lowercased()).replacingOccurrences(of: " ", with: "[\\s,.]+") }
        let names = [esc(name)] + aliases.filter { $0.lowercased() != lower }.map(esc)
        wakeRe = try! NSRegularExpression(pattern: "\\b(?:hey|hi|hai|ok|okay|hay|a)?[\\s,.!]*(?:\(names.joined(separator: "|")))\\b[\\s,.!?]*", options: [.caseInsensitive])
        nameRe = try! NSRegularExpression(pattern: "\\b\(esc(name))\\b", options: [.caseInsensitive])
    }

    func hasName(_ t: String) -> Bool {
        nameRe.firstMatch(in: t, range: NSRange(location: 0, length: (t as NSString).length)) != nil
    }

    func start() {
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard status == .authorized else { wlog("speech recognition not allowed for pcmon voice; stopping"); exit(0) }
                AVCaptureDevice.requestAccess(for: .audio) { ok in
                    DispatchQueue.main.async {
                        if ok { self.begin() } else { wlog("microphone not allowed for pcmon voice; stopping"); exit(0) }
                    }
                }
            }
        }
    }

    func begin() {
        guard let rec = SFSpeechRecognizer(locale: Locale(identifier: Opt.localeId)) else { wlog("language \(Opt.localeId) not supported; stopping"); exit(0) }
        // always-on listening must never send audio off the Mac. macOS sometimes removes its speech model
        // for a while (while it swaps in an update): wait for it to come back instead of quitting.
        guard rec.supportsOnDeviceRecognition else {
            if !waitingLogged {
                wlog("the on-device speech model for \(rec.locale.identifier) is not on this Mac right now (macOS may be updating it); checking every 30 s")
                waitingLogged = true
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 30) { self.begin() }
            return
        }
        if waitingLogged { wlog("the on-device speech model is back"); waitingLogged = false }
        recognizer = rec
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { wlog("no microphone input; retrying later"); exit(1) }
        if oww {
            converter = AVAudioConverter(from: format, to: detectorFormat)
            startDetector()
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
            self.lock.lock(); let r = self.request; self.lock.unlock()
            r?.append(buffer)
            if self.oww, let copy = self.copy(buffer) { self.audioQ.async { self.feed(copy) } }
        }
        engine.prepare()
        do { try engine.start() } catch { wlog("could not start the microphone: \(error.localizedDescription)"); exit(1) }
        let phrase = Opt.phrase.isEmpty ? "hey \(Opt.wakeName)" : Opt.phrase
        wlog("listening for \"\(phrase)\" (\(oww ? "wake word model" : "speech recognizer"), \(rec.locale.identifier), on-device)")
        if !oww { newTask() }
        Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in self.tick() }
        // the input device can change (headphones, display mic): restart cleanly
        NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { _ in
            wlog("audio device changed; restarting"); exit(1)
        }
    }

    func newTask() {
        generation += 1
        let gen = generation
        task?.cancel()
        request?.endAudio()
        let r = SFSpeechAudioBufferRecognitionRequest()
        r.shouldReportPartialResults = true
        r.requiresOnDeviceRecognition = true
        r.addsPunctuation = true
        r.contextualStrings = Opt.hints + [Opt.wakeName, "hey \(Opt.wakeName)", "ok \(Opt.wakeName)"]
        lock.lock(); request = r; lock.unlock()
        transcript = ""
        taskStarted = Date()
        lastChange = Date()
        task = recognizer.recognitionTask(with: r) { result, error in
            DispatchQueue.main.async {
                guard gen == self.generation else { return }
                if let t = result?.bestTranscription.formattedString {
                    if t.isEmpty {
                        // the recognizer resets after a pause: a request in progress is complete
                        if self.awake && !self.command.isEmpty { self.finish() }
                    } else if t != self.transcript {
                        self.transcript = t
                        self.lastChange = Date()
                        self.heard(t)
                    }
                }
                if error != nil || result?.isFinal == true {
                    if self.awake {
                        // the segment ended right after "hey Jarvis": keep listening for the request in a new one
                        if self.command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { self.newTask(); return }
                        self.finish(); return
                    }
                    if self.oww { self.idle(); return }   // the detector listens while idle
                    // back off if the recognizer keeps failing right away
                    if Date().timeIntervalSince(self.taskStarted) < 2 { self.quickFailures += 1 } else { self.quickFailures = 0; self.failStreakLogged = false }
                    if self.quickFailures > 3 && !self.failStreakLogged {
                        self.failStreakLogged = true
                        wlog("speech recognition keeps failing: \(error?.localizedDescription ?? "no detail")")
                        // the speech model went away: restart (launchd) and wait for it in begin()
                        if SFSpeechRecognizer(locale: self.recognizer.locale)?.supportsOnDeviceRecognition != true {
                            wlog("the on-device speech model went away; restarting"); exit(1)
                        }
                    }
                    let delay = self.quickFailures > 3 ? 5.0 : 0.0
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { if gen == self.generation { self.newTask() } }
                }
            }
        }
    }

    // text after the last wake phrase in the transcript, or nil if there is none
    func afterWake(_ t: String) -> String? {
        let ns = t as NSString
        guard let m = wakeRe.matches(in: t, range: NSRange(location: 0, length: ns.length)).last else { return nil }
        return ns.substring(from: m.range.location + m.range.length)
    }

    func heard(_ t: String) {
        if Opt.debug { wlog("heard: \(t)") }
        if ackPlaying { return } // that's our own "Yes?" 
        if !awake {
            if oww { return }   // the detector decides when to wake
            guard let rest = afterWake(t) else { return }
            // a bare name only counts with "hey/hi/ok" or at the very start, so "I told Jarvis" in a conversation does not wake it
            let ns = t as NSString
            let m = wakeRe.matches(in: t, range: NSRange(location: 0, length: ns.length)).last!
            let phrase = ns.substring(with: m.range).lowercased()
            let greeted = phrase.range(of: "^\\s*(hey|hi|hai|ok|okay|hay|a)\\b", options: .regularExpression) != nil
            if !greeted && m.range.location > 2 { return }
            // a misheard form ("at last") only counts after hey/hi/ok: "At last, it works" must not wake it
            if !greeted && !hasName(phrase) { if Opt.debug { wlog("ignored: no greeting before \(phrase)") }; return }
            awake = true
            acked = false
            wakeAt = Date()
            command = rest
            cue()
            notify("--woke")   // an open dashboard shows that it is listening
            wlog("woke")
        } else if let rest = afterWake(t) {
            command = rest
        } else if !hasName(t) {
            // a new segment (after a pause) holds only the request
            command = t
        }
        // otherwise the transcript was revised into something odd: keep the request we have
    }

    func tick() {
        let now = Date()
        if awake {
            let cmd = command.trimmingCharacters(in: .whitespacesAndNewlines)
            if ackPlaying && now.timeIntervalSince(wakeAt) > 8 { ackPlaying = false } // last resort, if "Yes?" never ended
            if ackPlaying { return }
            if !cmd.isEmpty && now.timeIntervalSince(lastChange) > endSilence(cmd) { finish() }
            // "hey Jarvis" … pause: answer "Yes?", but not while words are still coming in (the request may be starting)
            else if cmd.isEmpty && !acked && now.timeIntervalSince(wakeAt) > 1.3 && now.timeIntervalSince(lastChange) > 1.0 { ack() }
            else if cmd.isEmpty && now.timeIntervalSince(wakeAt) > 8 {
                awake = false
                wlog(followUp ? "no follow-up question" : "no request after the wake word")
                followUp = false
                sound("Pop", volume: 0.6)
                notify("--idle")
                idle()
            }
            else if now.timeIntervalSince(wakeAt) > 30 { finish() }
        } else if checkFollowUp(now) {
            return
        } else if !oww {
            // start a fresh transcript now and then, during a quiet moment
            let age = now.timeIntervalSince(taskStarted)
            if (age > 50 && now.timeIntervalSince(lastChange) > 1.2) || age > 120 { newTask() }
        }
    }

    // How long a pause ends the request: short when it already sounds complete ("how much battery do I have"),
    // the full --silence when it trails off on a word that needs more ("open the", "play some songs by").
    func endSilence(_ cmd: String) -> Double {
        let words = cmd.lowercased().split { !$0.isLetter && !$0.isNumber && $0 != "'" }
        guard let last = words.last else { return Opt.silenceSeconds }
        let dangling: Set<String> = ["a", "an", "the", "to", "of", "in", "on", "at", "for", "with", "by", "from", "and", "or", "but",
            "my", "your", "his", "her", "its", "our", "their", "this", "that", "these", "those", "is", "are", "was", "were", "be",
            "what", "which", "who", "how", "when", "where", "why", "if", "about", "into", "like", "some", "any", "can", "could",
            "would", "should", "will", "do", "does", "did", "i", "i'm", "um", "uh", "so", "then", "also", "please", "open", "play",
            "search", "find", "show", "tell", "set", "turn", "put", "go", "check", "me"]
        if cmd.hasSuffix("?") || (words.count >= 2 && !dangling.contains(String(last))) { return min(0.6, Opt.silenceSeconds) }
        return Opt.silenceSeconds
    }

    func finish() {
        guard awake, !ackPlaying else { return }
        awake = false
        followUp = false
        var cmd = command
        // never send the wake words themselves
        while let rest = afterWake(cmd), (cmd as NSString).length - (rest as NSString).length <= 20 + Opt.wakeName.count,
              let m = wakeRe.firstMatch(in: cmd, range: NSRange(location: 0, length: (cmd as NSString).length)), m.range.location < 12 {
            cmd = rest
        }
        // the replayed audio can hold the wake phrase as the recognizer misheard it: "Hey, what time is it"
        if oww { cmd = cmd.replacingOccurrences(of: "^\\s*(hey|hi|hai|hay|ok|okay)\\b[\\s,.!]*", with: "", options: [.regularExpression, .caseInsensitive]) }
        cmd = cmd.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        if let f = cmd.first { cmd = f.uppercased() + cmd.dropFirst() }
        command = ""
        if cmd.isEmpty { wlog("no request after the wake word"); idle(); return }
        dispatch(cmd)
        idle()
    }

    // back to waiting for the wake word: a fresh transcript, or (with a detector) no recognizer at all
    func idle() {
        guard oww else { newTask(); return }
        generation += 1
        task?.cancel(); task = nil
        request?.endAudio()
        lock.lock(); request = nil; lock.unlock()
        transcript = ""
    }

    // ---------- wake word detector ----------
    func startDetector() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: Opt.detector[0])
        p.arguments = Array(Opt.detector.dropFirst())
        let inPipe = Pipe(), outPipe = Pipe()
        p.standardInput = inPipe
        p.standardOutput = outPipe   // stderr goes to our log
        var partial = ""
        outPipe.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            guard !d.isEmpty, let s = String(data: d, encoding: .utf8) else { return }
            partial += s
            while let nl = partial.firstIndex(of: "\n") {
                let line = String(partial[..<nl]).trimmingCharacters(in: .whitespaces)
                partial = String(partial[partial.index(after: nl)...])
                DispatchQueue.main.async { self.detectorSaid(line) }
            }
        }
        p.terminationHandler = { proc in
            DispatchQueue.main.async { wlog("the wake word detector stopped (status \(proc.terminationStatus)); restarting"); exit(1) }
        }
        do { try p.run() } catch { wlog("could not start the wake word detector: \(error.localizedDescription)"); exit(1) }
        detector = p
        detectorIn = inPipe.fileHandleForWriting
    }

    func detectorSaid(_ line: String) {
        if line == "ready" { if Opt.debug { wlog("wake word detector ready") }; return }
        guard line.hasPrefix("wake") else { return }
        let score = line.split(separator: " ").dropFirst().first.map(String.init) ?? "?"
        guard !awake, !ackPlaying else { return }
        awake = true
        acked = true      // no spoken "Yes?": the chime says it is listening, and "Yes?" would talk over the request
        followUp = false
        wakeAt = Date()
        lastChange = Date()
        command = ""
        cue()
        notify("--woke")
        wlog("woke (score \(score))")
        newTask()
        // replay the last 1.5 s so a request said in the same breath ("hey Jarvis what time is it") is not cut
        let replay = audioQ.sync { recent }
        lock.lock(); let r = request; lock.unlock()
        for b in replay { r?.append(b) }
    }

    func copy(_ b: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let c = AVAudioPCMBuffer(pcmFormat: b.format, frameCapacity: b.frameLength) else { return nil }
        c.frameLength = b.frameLength
        let n = Int(b.frameLength)
        if let s = b.floatChannelData, let d = c.floatChannelData {
            for ch in 0..<Int(b.format.channelCount) { d[ch].update(from: s[ch], count: n) }
        } else if let s = b.int16ChannelData, let d = c.int16ChannelData {
            for ch in 0..<Int(b.format.channelCount) { d[ch].update(from: s[ch], count: n) }
        } else { return nil }
        return c
    }

    // audioQ: keep the recent audio, convert to 16 kHz mono 16-bit, and pipe it to the detector
    func feed(_ b: AVAudioPCMBuffer) {
        recent.append(b); recentFrames += b.frameLength
        let keep = AVAudioFrameCount(b.format.sampleRate * 1.5)
        while recentFrames - recent[0].frameLength >= keep { recentFrames -= recent.removeFirst().frameLength }
        guard let conv = converter, let fh = detectorIn else { return }
        let cap = AVAudioFrameCount(Double(b.frameLength) * 16000 / b.format.sampleRate) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: detectorFormat, frameCapacity: cap) else { return }
        var given = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true; status.pointee = .haveData; return b
        }
        guard err == nil, out.frameLength > 0, let p = out.int16ChannelData else { return }
        let data = Data(bytes: p[0], count: Int(out.frameLength) * 2)
        do { try fh.write(contentsOf: data) } catch { detectorIn = nil }   // the termination handler restarts us
    }

    func dispatch(_ cmd: String) {
        guard let exe = Opt.onWake.first else { wlog("no command to run"); return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = Array(Opt.onWake.dropFirst()) + [cmd]
        do { try p.run(); wlog("sent request (\(cmd.count) chars)") } catch { wlog("could not run \(exe): \(error.localizedDescription)") }
    }

    func cue() { sound("Tink", volume: 1.0) }

    // The answering side (dashboard or background answer) writes the time until which a follow-up is welcome
    // into ~/Library/Application Support/pcmon/followup once it has finished speaking.
    func checkFollowUp(_ now: Date) -> Bool {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: followFile),
              let mtime = attrs[.modificationDate] as? Date, mtime != followSeen else { return false }
        followSeen = mtime
        guard let s = try? String(contentsOfFile: followFile, encoding: .utf8),
              let until = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)),
              now.timeIntervalSince1970 * 1000 < until else { return false }
        awake = true
        followUp = true
        acked = true           // no "Yes?": the reply just ended, the user knows it is listening
        command = ""
        wakeAt = now
        newTask()              // drop whatever was heard while the reply was being spoken
        sound("Tink", volume: 0.4)
        notify("--woke")
        wlog("listening for a follow-up")
        return true
    }

    func sound(_ name: String, volume: Double) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/afplay")
        p.arguments = ["-v", String(volume), "/System/Library/Sounds/\(name).aiff"]
        try? p.run()
    }

    // Answer a bare "hey Jarvis" out loud, then listen afresh so the reply isn't heard as the request.
    func ack() {
        acked = true
        ackPlaying = true
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        p.arguments = (Opt.sayVoice.isEmpty ? [] : ["-v", Opt.sayVoice]) + ["Yes?"]
        p.terminationHandler = { _ in
            DispatchQueue.main.async {
                self.ackPlaying = false
                guard self.awake else { return }
                self.command = ""
                self.wakeAt = Date()   // a fresh 8 s to say the request
                self.newTask()
            }
        }
        do { try p.run() } catch { ackPlaying = false; return }
        // a stuck audio device can hang `say`: never wait on it for more than 4 s
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
            guard p.isRunning else { return }
            wlog("\"Yes?\" hung; stopped it")
            p.terminate()
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { if p.isRunning { kill(p.processIdentifier, SIGKILL) } }
        }
    }

    // run the on-wake command with a status flag instead of a request (--woke / --idle)
    func notify(_ flag: String) {
        guard let exe = Opt.onWake.first else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = Array(Opt.onWake.dropFirst()) + [flag]
        try? p.run()
    }
}

func runWakeMode() -> Never {
    setvbuf(stdout, nil, _IOLBF, 0)
    let w = WakeListener(name: Opt.wakeName)
    signal(SIGTERM, SIG_DFL)
    signal(SIGPIPE, SIG_IGN)   // a dead detector must not kill the listener mid-write
    w.start()
    withExtendedLifetime(w) { RunLoop.main.run() }
    exit(0)
}
