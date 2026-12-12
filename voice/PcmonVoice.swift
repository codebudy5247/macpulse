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
    static var wakeName = "Jarvis"
    static var onWake: [String] = []
    static var debug = false
    static var sayVoice = ""   // --voice: the voice for "Yes?", to match the replies
    // words the recognizer should expect (boosts names it would otherwise mishear)
    static var hints = ["Jarvis", "hey Jarvis", "pcmon", "Docker", "PM2", "YouTube", "Spotify", "Downloads", "Desktop", "Finder",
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
    case "--voice": Opt.sayVoice = argIter.next() ?? ""
    case "--hints": Opt.hints += (argIter.next() ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    case "--": while let r = argIter.next() { Opt.onWake.append(r) }
    default: break
    }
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

    init(name: String) {
        // "hey jarvis", "hi jarvis", "ok jarvis", or the bare name; plus a few common mishearings of the name
        var names = [NSRegularExpression.escapedPattern(for: name.lowercased())]
        if name.lowercased() == "jarvis" { names += ["jarvi", "jervis", "jarvus", "service"] }
        wakeRe = try! NSRegularExpression(pattern: "\\b(?:hey|hi|ok|okay|hay|a)?[\\s,.!]*(?:\(names.joined(separator: "|")))\\b[\\s,.!?]*", options: [.caseInsensitive])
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
        // always-on listening must never send audio off the Mac
        guard rec.supportsOnDeviceRecognition else { wlog("on-device speech recognition is not available for \(rec.locale.identifier); stopping"); exit(0) }
        recognizer = rec
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { wlog("no microphone input; retrying later"); exit(1) }
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
            self.lock.lock(); let r = self.request; self.lock.unlock()
            r?.append(buffer)
        }
        engine.prepare()
        do { try engine.start() } catch { wlog("could not start the microphone: \(error.localizedDescription)"); exit(1) }
        wlog("listening for \"hey \(Opt.wakeName)\" (\(rec.locale.identifier), on-device)")
        newTask()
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
                    // back off if the recognizer keeps failing right away
                    if Date().timeIntervalSince(self.taskStarted) < 2 { self.quickFailures += 1 } else { self.quickFailures = 0 }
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
            guard let rest = afterWake(t) else { return }
            // a bare name only counts with "hey/hi/ok" or at the very start, so "I told Jarvis" in a conversation does not wake it
            let ns = t as NSString
            let m = wakeRe.matches(in: t, range: NSRange(location: 0, length: ns.length)).last!
            let phrase = ns.substring(with: m.range).lowercased()
            let greeted = phrase.range(of: "^\\s*(hey|hi|ok|okay|hay|a)\\b", options: .regularExpression) != nil
            if !greeted && m.range.location > 2 { return }
            awake = true
            acked = false
            wakeAt = Date()
            command = rest
            cue()
            notify("--woke")   // an open dashboard shows that it is listening
            wlog("woke")
        } else if let rest = afterWake(t) {
            command = rest
        } else if !t.lowercased().contains(Opt.wakeName.lowercased()) {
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
            else if cmd.isEmpty && !acked && now.timeIntervalSince(wakeAt) > 1.3 { ack() }   // "hey Jarvis" … pause
            else if cmd.isEmpty && now.timeIntervalSince(wakeAt) > 8 {
                awake = false
                wlog(followUp ? "no follow-up question" : "no request after the wake word")
                followUp = false
                sound("Pop", volume: 0.6)
                notify("--idle")
                newTask()
            }
            else if now.timeIntervalSince(wakeAt) > 30 { finish() }
        } else if checkFollowUp(now) {
            return
        } else {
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
              cmd.lowercased().range(of: Opt.wakeName.lowercased()).map({ cmd.distance(from: cmd.startIndex, to: $0.lowerBound) < 12 }) == true {
            cmd = rest
        }
        cmd = cmd.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        if let f = cmd.first { cmd = f.uppercased() + cmd.dropFirst() }
        command = ""
        if cmd.isEmpty { wlog("no request after the wake word"); newTask(); return }
        dispatch(cmd)
        newTask()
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
    w.start()
    withExtendedLifetime(w) { RunLoop.main.run() }
    exit(0)
}
