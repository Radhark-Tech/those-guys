// meetingd: the Meetings helper. System audio ("them") and the mic ("me") go through macOS on-device
// speech (SpeechAnalyzer), one JSON object per stdout line. Audio is only written to disk when asked for (--audio).
//
//   meetingd record <pt-BR|en-US> [mic-uid] [--mic-muted | --room] [--audio <file.m4a>]
//                                     until "stop" on stdin, stdin EOF or SIGTERM; no uid = system default mic;
//                                     --audio: both sides mixed into that file, {"t":"audio","file","began"} once it's being
//                                     written; "audio <file.m4a>" on stdin starts one mid-meeting, "audio off" stops it
//                                     ({"t":"audio","file","off":true}; the file stays, for whoever asked to delete);
//                                     the other language listens too until it's clear which one the meeting is in
//                                     (lines come out once it is), and takes over if it's that one;
//                                     "lang <pt-BR|en-US>" on stdin switches the language without a gap;
//                                     "pause" / "resume" stop and restart transcribing (the devices stay open);
//                                     "mic <uid>" / "mic default" switches the microphone; "micMuted 1|0" releases/reopens it (reply: {"t":"micMuted","muted":bool,"seq":number})
//   meetingd dictate <pt-BR|en-US>    the default mic alone, as "me" segs and {"t":"level","me"} 10×/s, until "stop" / EOF / SIGTERM;
//                                     the other language listens too until it's clear which one is spoken: if it's that one,
//                                     {"t":"redo","text"} (what was said so far, in it) and {"t":"lang","lang","auto":true}
//   meetingd mics                     {"t":"mics","default":uid,"list":[{"uid","name"}]}: the microphones
//   meetingd watch                    {"t":"mic","on":bool} when the default mic starts/stops being used
//   meetingd file <locale> <path> [--whisper]  transcribe an audio file (self-check of the speech pipeline)
//   meetingd tape <file.m4a>          two seconds of a tone through the meeting's audio file (self-check of keeping audio)
//   meetingd dictate <locale> --file <path>   dictate an audio file instead of the mic (self-check of telling the language)
//   meetingd windows                  {"t":"windows","list":[{"title","app"}]}: the windows on screen, to pick ones to snapshot
//   meetingd screens <dir> <started-ms> [--debug] [window-name…]
//                                     until stdin EOF: every 3s, the call windows (Gather, Meet, Teams, Zoom); one showing
//                                     a screen someone else shares that settled on something new goes into <dir> as
//                                     <hh-mm-ss>.jpg, {"t":"shot","file"} (needs Screen Recording); --debug: {"t":"debug",…} per look;
//                                     {"t":"gone"} once the call's window (or tab) was there and isn't for two looks, {"t":"back"} if it returns
//
// Events: {"t":"status","s":"installing"|"recording"|"paused"|"stopped"}, {"t":"seg","who":"me"|"them","text","final","began"}
//         (began: epoch ms the utterance was first heard),
//         {"t":"level","me","them"} (peaks, 4×/s), {"t":"warn","text"}, {"t":"error","text"} (then exit 1), {"t":"mic","on"},
//         {"t":"lang","lang","auto"?} once a switch took over (auto: the meeting sounded like it).
import AppKit
import AVFoundation
import CoreAudio
import CryptoKit
import Foundation
import NaturalLanguage
import ScreenCaptureKit
import Speech
import Vision

setvbuf(stdout, nil, _IOLBF, 0)
let outLock = NSLock()
func emit(_ d: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: d), let s = String(data: data, encoding: .utf8) else { return }
  outLock.lock(); print(s); outLock.unlock()
}
func fail(_ text: String) -> Never { emit(["t": "error", "text": text]); exit(1) }
struct Failure: Error, CustomStringConvertible { let description: String }
/** An error in a line: macOS's speech errors carry a whole stack trace ("Espresso V2 failure: … [stack trace: ] 0 …"). */
func brief(_ e: Error) -> String {
  let d = e.localizedDescription
  let cut = d.range(of: "[stack trace")?.lowerBound ?? d.endIndex
  let line = d[..<cut].split(separator: "\n").first.map(String.init) ?? ""
  let t = line.trimmingCharacters(in: .whitespacesAndNewlines)
  return t.count > 160 ? String(t.prefix(160)) + "…" : t
}
/** Set while recording a meeting: a transcriber whose results broke off (the model failed to load) goes here to be replaced. */
nonisolated(unsafe) var onBroken: (@Sendable (Stream, String) -> Void)?
func check(_ status: OSStatus, _ what: String) throws {
  if status != noErr { throw Failure(description: "Couldn't \(what) (OSStatus \(status)).") }
}

/** When Espresso fails even on a fresh analyzer, use the local whisper.cpp CLI without Metal.
 *  Same multilingual weights as meetingd-win. Only the weights go to disk. */
final class LocalSpeech: @unchecked Sendable {
  static let executable = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().deletingLastPathComponent().appendingPathComponent("whisper-cli").path
  private static let modelPath = ProcessInfo.processInfo.environment["TG_WHISPER_MODEL"]
  static let available = FileManager.default.isExecutableFile(atPath: executable) && modelPath != nil
  static let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false)!
  private static let model = Task.detached { () throws -> String in
    guard let modelPath else { throw Failure(description: "Missing local model path.") }
    let file = URL(fileURLWithPath: modelPath)
    let fm = FileManager.default
    func verified(_ url: URL) throws -> Bool {
      let digest = SHA256.hash(data: try Data(contentsOf: url, options: .mappedIfSafe))
      return digest.map({ String(format: "%02x", $0) }).joined() == "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb"
    }
    if (try? verified(file)) != true {
      emit(["t": "whisper", "s": "downloading"])
      let url = URL(string: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin")!
      let (tmp, _) = try await URLSession.shared.download(from: url)
      guard try verified(tmp) else {
        throw Failure(description: "Whisper download failed verification.")
      }
      try fm.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
      if fm.fileExists(atPath: file.path) { _ = try fm.replaceItemAt(file, withItemAt: tmp) }
      else { try fm.moveItem(at: tmp, to: file) }
    }
    emit(["t": "whisper", "s": "ready"])
    return file.path
  }

  private struct Clip: Sendable {
    let began: Double
    let samples: [Int16]
  }
  private let clips: AsyncStream<Clip>.Continuation
  private let worker: Task<Void, Never>
  // One producer, the source's audio thread. The worker can lag during the first download.
  private var samples = [Int16]()
  private var voiced = 0, quiet = 0
  private var began = 0.0
  private var overflow = false

  init(_ who: String, _ lang: String) {
    let (stream, continuation) = AsyncStream.makeStream(of: Clip.self, bufferingPolicy: .bufferingNewest(12))
    clips = continuation
    worker = Task.detached {
      do {
        let path = try await LocalSpeech.model.value
        for await clip in stream {
          let text = try LocalSpeech.transcribe(clip.samples, path, lang)
          if !text.isEmpty {
            emit(["t": "seg", "who": who, "began": clip.began, "text": text, "final": true])
          }
        }
      } catch {
        continuation.finish()
        emit(["t": "whisper", "s": "failed", "who": who, "error": brief(error)])
      }
    }
  }

  private let lock = NSLock()
  func feed(_ buffer: AVAudioPCMBuffer, end: Double) {
    lock.lock()
    defer { lock.unlock() }
    guard let data = buffer.int16ChannelData?[0] else { return }
    let n = Int(buffer.frameLength)
    for i in 0..<n {
      samples.append(data[i])
      if samples.count % 480 != 0 { continue }
      // 30 ms frames, 300 ms of pre-roll. Batch short pauses to amortize CPU inference.
      let loud = samples.suffix(480).reduce(0.0) { $0 + Double($1) * Double($1) } > 480 * 130 * 130
      if loud {
        if voiced == 0 { began = end - Double(n - i - 1 + samples.count) / 16 }
        voiced += 1
        quiet = 0
      } else if voiced == 0 {
        if samples.count > 4800 { samples.removeFirst(480) }
      } else { quiet += 1 }
      if samples.count >= 240000 || quiet >= 50 || (quiet >= 20 && samples.count >= 80000) { cut() }
    }
  }

  private func cut() {
    if voiced >= 8, case .dropped = clips.yield(Clip(began: began, samples: samples)), !overflow {
      overflow = true
      emit(["t": "warn", "text": "Local transcription fell behind. Some speech was skipped."])
    }
    samples = []
    voiced = 0
    quiet = 0
  }

  // End the utterance without ending the worker. The next frame starts a new timeline.
  func flush() { lock.withLock { cut() } }

  func finish() async {
    lock.withLock { cut(); clips.finish() }
    await worker.value
  }

  private static func transcribe(_ samples: [Int16], _ path: String, _ lang: String) throws -> String {
    // PCM WAV on stdin. An explicit output prefix keeps whisper-cli from suppressing stdout for "-".
    var wav = Data("RIFF".utf8)
    func word(_ value: Int) {
      var v = UInt32(value).littleEndian
      withUnsafeBytes(of: &v) { wav.append(contentsOf: $0) }
    }
    let size = max(samples.count, 17600) * 2
    word(36 + size)
    wav.append(contentsOf: "WAVEfmt ".utf8)
    word(16); word(0x00010001); word(16000); word(32000); word(0x00100002)
    wav.append(contentsOf: "data".utf8)
    word(size)
    samples.withUnsafeBytes { wav.append(contentsOf: $0) }
    wav.append(Data(count: size - samples.count * 2))

    let proc = Process(), input = Pipe(), output = Pipe()
    proc.executableURL = URL(fileURLWithPath: executable)
    proc.arguments = ["-ng", "-np", "-nt", "-l", String(lang.prefix(2)), "-m", path, "-of", "/dev/null", "-"]
    proc.standardInput = input
    proc.standardOutput = output
    proc.standardError = FileHandle.nullDevice
    // A failed child must not take the recorder down with SIGPIPE.
    _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
    try proc.run()
    do {
      defer { try? input.fileHandleForWriting.close() }
      try input.fileHandleForWriting.write(contentsOf: wav)
    }
    let result = output.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    guard proc.terminationStatus == 0 else { throw Failure(description: "whisper-cli exited with \(proc.terminationStatus)") }
    return String(decoding: result, as: UTF8.self).split(whereSeparator: { $0.isNewline }).joined(separator: " ").trimmingCharacters(in: .whitespaces)
  }
}

/** One audio source → one transcriber. feed() is called from that source's audio thread only. */
final class Stream: @unchecked Sendable {
  let who: String
  let locale: Locale
  let lang: String
  let nl: NLLanguage
  let local: LocalSpeech?
  let transcriber: SpeechTranscriber
  let analyzer: SpeechAnalyzer
  let (input, cont) = AsyncStream.makeStream(of: AnalyzerInput.self)
  var format: AVAudioFormat?
  var converter: AVAudioConverter?
  var reader: Task<Void, Never>?
  private var peak: Float = 0 // loudest sample since the last level report
  // While the meeting's language is being worked out: finished lines wait in `held` (nil: straight out), with their
  // text and summed word confidence; `muted` drops everything else.
  private let gate = NSLock()
  // Retain only unfinalized speech, at most eight seconds per listener. These are our own
  // converted buffers. The model's timeline excludes pauses, so count frames, not wall time.
  private var pending: [(buffer: AVAudioPCMBuffer, end: Double, through: Int, flushAfter: Bool)]?
  private var submitted = 0
  private var held: [[String: Any]]?
  private var muted = false
  private var said = "", sure = 0.0

  init(_ who: String, _ locale: Locale, fallback: Bool = false) {
    self.who = who
    self.locale = locale
    lang = locale.identifier(.bcp47)
    nl = NLLanguage(locale.language.languageCode?.identifier ?? lang)
    local = fallback ? LocalSpeech(who, lang) : nil
    if fallback { format = LocalSpeech.format }
    transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [.audioTimeRange, .transcriptionConfidence])
    analyzer = SpeechAnalyzer(modules: [transcriber])
  }

  func start() async throws {
    if local != nil { return }
    guard let f = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else { throw Failure(description: "No audio format for the speech model.") }
    format = f
    if onBroken != nil && LocalSpeech.available { pending = [] }
    reader = Task { [who, transcriber] in
      var began: Date? // the utterance's first result
      do {
        for try await r in transcriber.results {
          let text = String(r.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
          let at = began ?? Date()
          began = r.isFinal ? nil : at
          if !text.isEmpty || !r.isFinal { self.out(["t": "seg", "who": who, "text": text, "final": r.isFinal, "began": at.timeIntervalSince1970 * 1000], r.isFinal ? r.text : nil, through: r.range.end.seconds) }
        }
      } catch {
        if let broken = onBroken { broken(self, brief(error)) } else { emit(["t": "warn", "text": "\(who): \(brief(error))"]) }
      }
    }
    try await analyzer.start(inputSequence: input)
  }

  private func out(_ seg: [String: Any], _ final: AttributedString?, through: Double) {
    gate.withLock {
      if let final {
        if let format, through.isFinite, pending != nil {
          let frame = through * format.sampleRate
          while let first = pending?.first, Double(first.through) <= frame { pending!.removeFirst() }
        }
        said += String(final.characters) + " "
        sure += final.runs.reduce(0) { $0 + ($1.transcriptionConfidence ?? 0) }
      }
      if final != nil, held != nil { held!.append(seg) } else if !muted { emit(seg) }
    }
  }
  /** Taking over from `o` (broken): holding, muted and what it heard so far as `o` was. */
  func adopt(_ o: Stream) {
    let (h, m, sd, su) = o.gate.withLock { (o.held, o.muted, o.said, o.sure) }
    gate.withLock { held = h; muted = m; said = sd; sure = su }
  }
  /** Everything it heard to the end so far, as one text. */
  var heardText: String { gate.withLock { said.trimmingCharacters(in: .whitespaces) } }
  /** Until settled: lines wait; `muted`, nothing else comes out either. */
  func hold(muted: Bool = false) { gate.withLock { held = []; self.muted = muted } }
  /** Settled: what it held comes out (unless `flush` is off: it was said another way) and it carries on (`keep`), or it goes quiet for good. */
  func settle(keep: Bool, flush: Bool = true) {
    gate.withLock {
      if keep && flush { held?.forEach(emit) }
      held = nil
      muted = !keep
    }
  }
  /** How sure it is the meeting is in its language: the confidence of the words it held, if they read as that language
   *  (the other model makes them up: pt-BR hears English as "Good more to everyone", en-US Portuguese as nothing at all). */
  func score(_ langs: [NLLanguage]) -> Double {
    gate.withLock {
      let r = NLLanguageRecognizer()
      r.languageConstraints = langs
      r.processString(said)
      return sure * (r.languageHypotheses(withMaximum: langs.count)[nl] ?? 0)
    }
  }

  func takePeak() -> Float {
    gate.withLock { defer { peak = 0 }; return peak }
  }

  func endMicInput() {
    gate.withLock {
      peak = 0
      // Replay must respect the same cut, even if Speech fails while the mic is off.
      if let last = pending?.indices.last { pending?[last].flushAfter = true }
    }
    local?.flush()
  }

  func replayPending(into next: Stream) {
    let buffered = gate.withLock {
      defer { pending = nil }
      if pending != nil { muted = true }
      return pending ?? []
    }
    for item in buffered {
      next.feed(item.buffer, at: item.end)
      if item.flushAfter { next.local?.flush() }
    }
  }

  func feed(_ input: AVAudioPCMBuffer, at end: Double = Date().timeIntervalSince1970 * 1000) {
    guard let format, input.frameLength > 0 else { return }
    // Several channels in (echo cancellation gives 3 on AirPods, 9 on the built-in mic): the converter's downmix to
    // the model's mono comes out silent, so keep channel 0, the voice, ourselves.
    let buf = mono(input) ?? input
    if let d = buf.floatChannelData {
      var p: Float = 0
      for i in 0..<Int(buf.frameLength) { p = max(p, abs(d[0][i])) }
      gate.withLock { peak = max(peak, p) }
    }
    if converter == nil || converter!.inputFormat != buf.format { converter = AVAudioConverter(from: buf.format, to: format) }
    guard let converter,
          let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(buf.frameLength) * format.sampleRate / buf.format.sampleRate) + 1024)
    else { return }
    var given = false
    let status = converter.convert(to: out, error: nil) { _, st in
      if given { st.pointee = .noDataNow; return nil }
      given = true
      st.pointee = .haveData
      return buf
    }
    if status != .error, out.frameLength > 0 {
      if let local { local.feed(out, end: end); return }
      gate.withLock {
        submitted += Int(out.frameLength)
        guard pending != nil else { return }
        pending!.append((out, end, submitted, false))
        let cutoff = submitted - Int(format.sampleRate) * 8
        while let first = pending?.first, first.through <= cutoff { pending!.removeFirst() }
      }
      cont.yield(AnalyzerInput(buffer: out))
    }
  }

  var monoFormat: AVAudioFormat?
  func mono(_ b: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
    guard b.format.channelCount > 1, let src = b.floatChannelData else { return nil }
    if monoFormat?.sampleRate != b.format.sampleRate {
      monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: b.format.sampleRate, channels: 1, interleaved: false)
    }
    guard let monoFormat, let out = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: b.frameLength) else { return nil }
    out.frameLength = b.frameLength
    let stride = b.format.isInterleaved ? Int(b.format.channelCount) : 1 // interleaved: every Nth sample is channel 0
    for i in 0..<Int(b.frameLength) { out.floatChannelData![0][i] = src[0][i * stride] }
    return out
  }

  func finish() async {
    if let local { await local.finish(); return }
    cont.finish()
    // A mic that never opened has no last frame for Speech to finalize.
    if gate.withLock({ submitted == 0 }) {
      reader?.cancel()
      await analyzer.cancelAndFinishNow()
      return
    } else {
      try? await analyzer.finalizeAndFinishThroughEndOfInput()
    }
    await reader?.value
  }
}

/**
 * A meeting's audio, kept when asked for: "me" and "them" mixed into one mono AAC file on the wall clock, so a second
 * into the file is a second after `began` whatever the devices did (a pause, or a mic that started late, is silence).
 * add() is called from each source's audio thread; a timer writes what the clock says is due.
 */
// ponytail: an .m4a only plays once closed, so a recorder that's killed (not stopped) loses this file; write CAF and convert on stop if that bites
final class Tape: @unchecked Sendable {
  static let rate = 24_000.0
  /** One source: only its own audio thread touches the converter; the queue is shared with the timer, under `lock`. */
  final class Side {
    var converter: AVAudioConverter?
    var mono: AVAudioFormat?
    var queue: [Float] = [] // waits here ~0.3s (`primed` once it has that much), so the timer never runs dry between a device's chunks
    var primed = false
  }
  let url: URL
  let began = Date()
  private let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Tape.rate, channels: 1, interleaved: false)!
  private var file: AVAudioFile?
  private let lock = NSLock()
  private let sides = ["me": Side(), "them": Side()]
  private var written = 0
  private let q = DispatchQueue(label: "meetingd.tape")
  private let timer: DispatchSourceTimer

  init(_ path: String) throws {
    url = URL(fileURLWithPath: path)
    file = try AVAudioFile(forWriting: url, settings: [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: Tape.rate, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 40_000], commonFormat: .pcmFormatFloat32, interleaved: false)
    timer = DispatchSource.makeTimerSource(queue: q)
    timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
    timer.setEventHandler { [weak self] in self?.write() }
    timer.resume()
  }

  func add(_ who: String, _ input: AVAudioPCMBuffer) {
    guard let side = sides[who], input.frameLength > 0 else { return }
    // several channels in: channel 0 is the voice (see Stream.feed)
    var buf = input
    if input.format.channelCount > 1, let src = input.floatChannelData {
      if side.mono?.sampleRate != input.format.sampleRate { side.mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: input.format.sampleRate, channels: 1, interleaved: false) }
      guard let m = side.mono, let one = AVAudioPCMBuffer(pcmFormat: m, frameCapacity: input.frameLength) else { return }
      one.frameLength = input.frameLength
      let stride = input.format.isInterleaved ? Int(input.format.channelCount) : 1
      for i in 0..<Int(input.frameLength) { one.floatChannelData![0][i] = src[0][i * stride] }
      buf = one
    }
    if side.converter == nil || side.converter!.inputFormat != buf.format { side.converter = AVAudioConverter(from: buf.format, to: fmt) }
    guard let converter = side.converter,
          let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(Double(buf.frameLength) * Tape.rate / buf.format.sampleRate) + 1024)
    else { return }
    var given = false
    let status = converter.convert(to: out, error: nil) { _, st in
      if given { st.pointee = .noDataNow; return nil }
      given = true
      st.pointee = .haveData
      return buf
    }
    guard status != .error, out.frameLength > 0, let d = out.floatChannelData else { return }
    lock.withLock {
      side.queue.append(contentsOf: UnsafeBufferPointer(start: d[0], count: Int(out.frameLength)))
      // the timer stalled, or the device runs fast: the oldest goes, so the file stays on the clock
      let over = side.queue.count - Int(Tape.rate * 2)
      if over > 0 { side.queue.removeFirst(over + Int(Tape.rate * 0.3)) }
    }
  }

  /** On the timer's queue: what the clock says is due since the last time, each side's samples summed, silence where one has none. */
  private func write() {
    // a second at most at a time: after the Mac slept an hour, what's due is an hour, not one buffer of it
    var due = Int(Date().timeIntervalSince(began) * Tape.rate) - written
    while due > 0, file != nil { let n = min(due, Int(Tape.rate)); write(n); due -= n }
  }
  private func write(_ n: Int) {
    guard let file, let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(n)) else { return }
    out.frameLength = AVAudioFrameCount(n)
    let d = out.floatChannelData![0]
    for i in 0..<n { d[i] = 0 }
    lock.withLock {
      for side in sides.values {
        if !side.primed, side.queue.count < Int(Tape.rate * 0.3) { continue }
        let take = min(n, side.queue.count)
        for i in 0..<take { d[i] = max(-1, min(1, d[i] + side.queue[i])) }
        side.queue.removeFirst(take)
        side.primed = take == n // ran dry: silence until it has its ~0.3s again
      }
    }
    do { try file.write(from: out) } catch {
      emit(["t": "warn", "text": "Couldn't keep the audio: \(error.localizedDescription)"])
      self.file = nil
    }
    written += n
  }

  /** What's due is written and the file closed: playable from here on. */
  func stop() {
    timer.cancel()
    q.sync {
      for side in sides.values { side.primed = true } // the last of it goes in, however little
      write()
      file = nil
    }
  }
}

typealias Pair = (me: Stream, them: Stream)
/** "me" and "them", swapped as a pair when the language changes mid-meeting; the audio threads feed whichever is current. */
final class Ears: @unchecked Sendable {
  private let lock = NSLock()
  private var pair: Pair
  private var other: Pair? // the other language, listening too until it's clear which one the meeting is in
  private var _paused = false
  private var _tape: Tape?
  init(_ me: Stream, _ them: Stream) { pair = (me, them) }
  /** The audio file both sides also go into, while one is being kept. */
  var tape: Tape? {
    get { lock.withLock { _tape } }
    set { lock.withLock { _tape = newValue } }
  }
  var me: Stream { lock.withLock { pair.me } }
  var them: Stream { lock.withLock { pair.them } }
  /** While paused the audio threads drop what they hear: nothing reaches the transcriber. */
  var paused: Bool {
    get { lock.withLock { _paused } }
    set { lock.withLock { _paused = newValue } }
  }
  // A handoff must wait for buffers already routed to the old streams before replaying
  // their pending audio. The two device callbacks still run independently.
  private let meLock = NSLock(), themLock = NSLock()
  func feedMe(_ b: AVAudioPCMBuffer) {
    meLock.lock()
    defer { meLock.unlock() }
    if paused { return }
    let (s, o, t) = lock.withLock { (pair.me, other?.me, _tape) }
    t?.add("me", b)
    s.feed(b); o?.feed(b)
  }
  func retireMic() {
    meLock.withLock {
      for s in all where s.who == "me" { s.endMicInput() }
    }
  }
  func feedThem(_ b: AVAudioPCMBuffer) {
    themLock.lock()
    defer { themLock.unlock() }
    if paused { return }
    let (s, o, t) = lock.withLock { (pair.them, other?.them, _tape) }
    t?.add("them", b)
    s.feed(b); o?.feed(b)
  }
  var all: [Stream] { lock.withLock { [pair.me, pair.them] + (other.map { [$0.me, $0.them] } ?? []) } }
  private var stopping = false
  func stopHealing() { lock.withLock { stopping = true } }

  // Only one listener should trigger the handoff, even when both languages fail together.
  func fallback(_ broken: Stream) -> [Stream] {
    meLock.lock()
    themLock.lock()
    defer { themLock.unlock(); meLock.unlock() }
    return lock.withLock {
      guard !stopping, pair.me.local == nil,
            pair.me === broken || pair.them === broken || other?.me === broken || other?.them === broken else { return [] }
      let old = [pair.me, pair.them] + (other.map { [$0.me, $0.them] } ?? [])
      pair.me.settle(keep: true); pair.them.settle(keep: true)
      other?.me.settle(keep: false); other?.them.settle(keep: false)
      other = nil
      let me = Stream("me", pair.me.locale, fallback: true)
      let them = Stream("them", pair.me.locale, fallback: true)
      pair.me.replayPending(into: me)
      pair.them.replayPending(into: them)
      pair = (me, them)
      return old
    }
  }
  /** In with the new pair; returns the old one, to finish. */
  func swap(_ me: Stream, _ them: Stream) -> Pair {
    lock.withLock { defer { pair = (me, them) }; return pair }
  }
  /** `old` broke: `new` takes its place, wherever it is. False when it's no longer here (settled or switched away). */
  func replace(_ old: Stream, _ new: Stream) -> Bool {
    lock.withLock {
      guard !stopping else { return false }
      if pair.me === old { pair.me = new } else if pair.them === old { pair.them = new }
      else if other?.me === old { other!.me = new } else if other?.them === old { other!.them = new }
      else { return false }
      new.adopt(old)
      return true
    }
  }
  /** Whether `s` is what's being transcribed (not the other language, listening in). */
  func current(_ s: Stream) -> Bool { lock.withLock { pair.me === s || pair.them === s } }
  private var heals: [String: Int] = [:]
  /** Counts a restart of `who` in `lang`; false past `max`, so a model that keeps breaking isn't restarted forever. */
  func heal(_ s: Stream, max: Int) -> Bool {
    lock.withLock {
      guard !stopping, pair.me === s || pair.them === s || other?.me === s || other?.them === s else { return false }
      let k = "\(s.who) \(s.lang)"
      heals[k, default: 0] += 1
      return heals[k]! <= max
    }
  }
  /** Before any audio: `o` listens too, and both hold their lines until settle. */
  func listen(_ o: Pair) {
    lock.withLock {
      guard pair.me.local == nil else {
        Task { await o.me.finish(); await o.them.finish() }
        return
      }
      pair.me.hold(); pair.them.hold()
      o.me.hold(muted: true); o.them.hold(muted: true)
      other = o
    }
  }
  /** The language the meeting sounds like once one pair is `enough` sure of it (0: whichever leads); nil while neither is,
   *  or when nothing's being worked out. */
  func verdict(_ enough: Double) -> String? {
    guard let (p, o) = lock.withLock({ other.map { (pair, $0) } }) else { return nil }
    let langs = [p.me.nl, o.me.nl]
    let mine = p.me.score(langs) + p.them.score(langs), theirs = o.me.score(langs) + o.them.score(langs)
    return max(mine, theirs) < enough ? nil : theirs > mine ? o.me.lang : p.me.lang
  }
  /** Worked out (or picked): `lang`'s pair carries on with what it held, the other goes quiet; returns that one, to
   *  finish, and whether the language changed. Nil: nothing was being worked out. */
  func settle(_ lang: String) -> (drop: Pair, switched: Bool)? {
    lock.withLock {
      guard let o = other else { return nil }
      let switched = o.me.lang == lang
      let (keep, drop) = switched ? (o, pair) : (pair, o)
      pair = keep; other = nil
      keep.me.settle(keep: true); keep.them.settle(keep: true)
      drop.me.settle(keep: false); drop.them.settle(keep: false)
      return (drop, switched)
    }
  }
}

/** Raw input from one Core Audio device, straight from its IO proc. */
final class Capture {
  let device: AudioObjectID
  var proc: AudioDeviceIOProcID?
  let queue = DispatchQueue(label: "meetingd.capture")

  init(_ device: AudioObjectID, _ fmt: AVAudioFormat, _ onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws {
    self.device = device
    // ponytail: first input stream only; a device with several input streams yields nothing (and the silence warning says so)
    try check(AudioDeviceCreateIOProcIDWithBlock(&proc, device, queue) { _, input, _, _, _ in
      if let b = AVAudioPCMBuffer(pcmFormat: fmt, bufferListNoCopy: input, deallocator: nil) { onBuffer(b) }
    }, "listen to the device")
    do { try check(AudioDeviceStart(device, proc), "start capturing") } catch { stop(); throw error }
  }

  func stop() {
    if let proc {
      AudioDeviceStop(device, proc)
      AudioDeviceDestroyIOProcID(device, proc)
    }
    proc = nil
  }
}

/** Everything the Mac plays, via a Core Audio process tap on a private tap-only aggregate device. */
final class SystemTap {
  var tap = AudioObjectID(kAudioObjectUnknown)
  var agg = AudioObjectID(kAudioObjectUnknown)
  var capture: Capture?

  init(_ onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws {
    // ponytail: global mixdown, so music in another app lands in "them" too; tap only the browser pid if that bites.
    let desc = CATapDescription(monoGlobalTapButExcludeProcesses: [])
    desc.name = "those guys meeting"
    desc.isPrivate = true
    desc.muteBehavior = .unmuted
    try check(AudioHardwareCreateProcessTap(desc, &tap), "create the system audio tap")
    let dict: [String: Any] = [
      kAudioAggregateDeviceNameKey: "those guys meeting",
      kAudioAggregateDeviceUIDKey: UUID().uuidString,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: desc.uuid.uuidString, kAudioSubTapDriftCompensationKey: true]],
    ]
    try check(AudioHardwareCreateAggregateDevice(dict as CFDictionary, &agg), "create the capture device")
    var asbd = AudioStreamBasicDescription()
    var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    var addr = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    try check(AudioObjectGetPropertyData(tap, &addr, 0, nil, &size, &asbd), "read the system audio format")
    guard let fmt = AVAudioFormat(streamDescription: &asbd) else { throw Failure(description: "Unsupported system audio format.") }
    capture = try Capture(agg, fmt, onBuffer)
  }

  func stop() {
    capture?.stop()
    if agg != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(agg) }
    if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
    capture = nil; agg = kAudioObjectUnknown; tap = kAudioObjectUnknown
  }
}

/* ---------- microphones ---------- */

func addr(_ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}
func text(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
  var a = addr(sel)
  var v: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &v) == noErr, let s = v?.takeRetainedValue() else { return nil }
  return s as String
}
struct Mic { let id: AudioObjectID; let uid: String; let name: String }

/** Every device with an input stream: built-in, headsets, iPhone, virtual ones. */
func mics() -> [Mic] {
  var a = addr(kAudioHardwarePropertyDevices)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids) == noErr else { return [] }
  return ids.compactMap { id in
    var s = addr(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput)
    var n: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(id, &s, 0, nil, &n) == noErr, n > 0, let uid = text(id, kAudioDevicePropertyDeviceUID) else { return nil }
    return Mic(id: id, uid: uid, name: text(id, kAudioObjectPropertyName) ?? uid)
  }
}

func defaultMic() -> AudioObjectID? {
  var a = addr(kAudioHardwarePropertyDefaultInputDevice)
  var dev = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &dev) == noErr, dev != kAudioObjectUnknown else { return nil }
  return dev
}

func bluetooth(_ id: AudioObjectID) -> Bool {
  var a = addr(kAudioDevicePropertyTransportType)
  var t: UInt32 = 0
  var size = UInt32(MemoryLayout<UInt32>.size)
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &t) == noErr else { return false }
  return t == kAudioDeviceTransportTypeBluetooth || t == kAudioDeviceTransportTypeBluetoothLE
}

func inputFormat(_ id: AudioObjectID) -> AVAudioFormat? {
  var a = addr(kAudioDevicePropertyStreamFormat, kAudioObjectPropertyScopeInput)
  var asbd = AudioStreamBasicDescription()
  var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &asbd) == noErr else { return nil }
  return AVAudioFormat(streamDescription: &asbd)
}

func listMics() -> Never {
  emit(["t": "mics", "default": defaultMic().flatMap { text($0, kAudioDevicePropertyDeviceUID) } ?? NSNull(), "list": mics().map { ["uid": $0.uid, "name": $0.name] }])
  exit(0)
}

func supported(_ lang: String) async -> Locale? {
  let l = Locale(identifier: lang)
  return await SpeechTranscriber.supportedLocales.contains(where: { $0.identifier(.bcp47) == l.identifier(.bcp47) }) ? l : nil
}
func locale(_ lang: String) async -> Locale {
  guard let l = await supported(lang) else { fail("macOS on-device speech doesn't support \(lang).") }
  return l
}

func install(_ s: Stream) async throws {
  if let req = try await AssetInventory.assetInstallationRequest(supporting: [s.transcriber]) {
    emit(["t": "status", "s": "installing"])
    try await req.downloadAndInstall()
  }
}
func ensureModel(_ s: Stream, _ lang: String) async {
  do { try await install(s) } catch { fail("Couldn't download the \(lang) speech model: \(error.localizedDescription)") }
}

let LANGS = ["pt-BR", "en-US"]
/** The meeting's language is clear, or was picked while it wasn't yet: false when it already was. */
func settle(_ ears: Ears, _ lang: String, auto: Bool) async -> Bool {
  guard let (drop, switched) = ears.settle(lang) else { return false }
  if switched { emit(["t": "lang", "lang": lang, "auto": auto]) }
  await drop.me.finish()
  await drop.them.finish()
  return true
}

/** Mid-meeting: a pair in the new language takes over the audio, then the old pair flushes what it was still hearing. */
func relang(_ ears: Ears, _ lang: String) async {
  if await settle(ears, lang, auto: false), ears.me.lang == Locale(identifier: lang).identifier(.bcp47) { return }
  guard let loc = await supported(lang) else { return emit(["t": "warn", "text": "macOS on-device speech doesn't support \(lang)."]) }
  let fallback = ears.me.local != nil
  let me = Stream("me", loc, fallback: fallback), them = Stream("them", loc, fallback: fallback)
  do {
    if !fallback { try await install(them) }
    try await me.start()
    try await them.start()
  } catch {
    emit(["t": "status", "s": ears.paused ? "paused" : "recording"])
    return emit(["t": "warn", "text": "Couldn't switch to \(lang): \(error.localizedDescription). Still transcribing in the language before."])
  }
  let old = ears.swap(me, them)
  emit(["t": "status", "s": ears.paused ? "paused" : "recording"])
  emit(["t": "lang", "lang": lang])
  await old.me.finish()
  await old.them.finish()
}

/** A transcriber's results broke off (macOS's speech model failed to load or crashed): a fresh one takes its place,
 *  after a short wait, a few times. Only one being transcribed says so when it can't come back; the other language's
 *  listener just goes quiet. */
func heal(_ ears: Ears, _ s: Stream, _ why: String) async {
  if why.contains("IOSurfaceSharedEvent"), LocalSpeech.available {
    for old in ears.fallback(s) { await old.finish() }
    return
  }
  for attempt in 1...3 {
    guard ears.heal(s, max: 6) else { break }
    try? await Task.sleep(for: .seconds(2 * attempt))
    let n = Stream(s.who, s.locale)
    do {
      try await n.start()
      if !ears.replace(s, n) { await n.finish() }
      Task { await s.finish() }
      return
    } catch { continue }
  }
  if LocalSpeech.available, ears.current(s) {
    for old in ears.fallback(s) { await old.finish() }
  } else if ears.current(s) {
    emit(["t": "warn", "text": "macOS speech stopped transcribing \(s.who == "me" ? "you" : "the others") (\(why)). Stop and start the recording to try again."])
  }
}

/** Resolves on "stop", stdin EOF, SIGTERM or SIGINT; "lang <code>" lines go to onLang, "pause"/"resume" to onPause. */
func stopRequested(onLang: @escaping @Sendable (String) -> Void, onMic: @escaping @Sendable (String?) -> Void, onPause: @escaping @Sendable (Bool) -> Void, onMute: @escaping @Sendable (Bool) -> Void = { _ in }, onAudio: @escaping @Sendable (String?) -> Void = { _ in }) async {
  let (stream, cont) = AsyncStream.makeStream(of: Void.self)
  Thread {
    while let line = readLine() {
      let l = line.trimmingCharacters(in: .whitespaces)
      if l == "stop" { break }
      if l.hasPrefix("lang ") { onLang(String(l.dropFirst(5))) }
      if l == "micMuted 1" || l == "micMuted 0" { onMute(l == "micMuted 1") }
      if l.hasPrefix("mic ") { onMic(l == "mic default" ? nil : String(l.dropFirst(4))) }
      if l == "pause" || l == "resume" { onPause(l == "pause") }
      if l.hasPrefix("audio ") { onAudio(l == "audio off" ? nil : String(l.dropFirst(6))) }
    }
    cont.yield()
  }.start()
  var sources: [DispatchSourceSignal] = []
  for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .global())
    src.setEventHandler { cont.yield() }
    src.resume()
    sources.append(src)
  }
  for await _ in stream { break }
  withExtendedLifetime(sources) {}
}

// A fresh gate for every opening. Do not route early buffers from a failed start,
// and wait for any in-flight delivery before acknowledging retirement.
final class MicGate: @unchecked Sendable {
  private let lock = NSLock()
  private var active = false
  func set(_ value: Bool) { lock.withLock { active = value } }
  func deliver(_ buffer: AVAudioPCMBuffer, to feed: (AVAudioPCMBuffer) -> Void) {
    lock.withLock { if active { feed(buffer) } }
  }
}

/**
 * "Me": the system default through the engine, with echo cancellation, or a picked or Bluetooth mic read straight from
 * its device. Switchable mid-meeting (`use`, on the main queue). The default's input changing under the engine stops it
 * for good (another default mic): it's picked again.
 */
final class MicInput: @unchecked Sendable {
  let engine = AVAudioEngine()
  let feed: (AVAudioPCMBuffer) -> Void
  private var gate = MicGate()
  private var observer: NSObjectProtocol?
  var restarted: (() -> Void)?
  var retired: (() -> Void)?
  private var uid: String?
  var device: Capture?
  var name = defaultMic().flatMap { text($0, kAudioObjectPropertyName) } ?? "The microphone"
  var on = false
  private var since = Date()
  private var heard = false
  private var warned = false

  func checkSilence(_ peak: Float, paused: Bool) {
    guard on, !paused else { return }
    if peak > 0 { heard = true }
    if !warned, !heard, Date().timeIntervalSince(since) > 6 {
      warned = true
      emit(["t": "warn", "source": "mic", "text": "\(name) is sending only silence (a closed MacBook lid turns its mic off). Pick another microphone above."])
    } else if warned, heard {
      warned = false
      emit(["t": "warn", "source": "mic", "text": ""])
    }
  }

  init(_ feed: @escaping (AVAudioPCMBuffer) -> Void) {
    self.feed = feed
    observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
      guard let self, self.device == nil, self.on else { return }
      self.use(self.uid)
      self.restarted?() // picked again: headphones plugged in mid-meeting are read straight
    }
  }

  deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }

  /** nil: the system default. */
  func use(_ uid: String?) {
    stop()
    self.uid = uid
    gate = MicGate()
    let deliver: (AVAudioPCMBuffer) -> Void = { [gate, feed] in gate.deliver($0, to: feed) }
    let picked = uid.flatMap { uid in mics().first { $0.uid == uid } }
    name = defaultMic().flatMap { text($0, kAudioObjectPropertyName) } ?? "The microphone"
    if uid != nil, picked == nil {
      emit(["t": "warn", "source": "mic", "text": "The microphone you picked isn't connected. Microphone audio is off."])
      return
    }
    // Bluetooth headphones can't echo the speakers, and echo cancellation would route the output through itself:
    // restarted while AirPods switch to call mode, it sent the sound to the MacBook's speakers. Read them straight.
    let chosen = picked ?? defaultMic().flatMap { id in bluetooth(id) ? mics().first { $0.id == id } : nil }
    if let chosen {
      guard let fmt = inputFormat(chosen.id) else {
        emit(["t": "warn", "source": "mic", "text": "Couldn't read \(chosen.name). Microphone audio is off."])
        return
      }
      name = chosen.name
      if engine.inputNode.isVoiceProcessingEnabled { try? engine.inputNode.setVoiceProcessingEnabled(false) }
      do {
        device = try Capture(chosen.id, fmt, deliver)
        on = true
      } catch { emit(["t": "warn", "source": "mic", "text": "\(chosen.name) didn't start: \(error). Microphone audio is off."]) }
    } else {
      // Echo cancellation: without headphones the mic hears the speakers, and "me" would repeat "them".
      try? engine.inputNode.setVoiceProcessingEnabled(ProcessInfo.processInfo.environment["MEETINGD_NO_AEC"] == nil)
      engine.inputNode.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
      on = tapDefault(deliver)
      if !on { stop() }
    }
    since = Date()
    heard = false
    gate.set(on)
  }

  private func tapDefault(_ feed: @escaping (AVAudioPCMBuffer) -> Void) -> Bool {
    engine.inputNode.removeTap(onBus: 0)
    let fmt = engine.inputNode.outputFormat(forBus: 0)
    guard fmt.channelCount > 0 else {
      emit(["t": "warn", "source": "mic", "text": "No microphone found. Microphone audio is off."])
      return false
    }
    engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: fmt) { [feed] b, _ in feed(b) }
    do {
      try engine.start()
      return true
    } catch {
      emit(["t": "warn", "source": "mic", "text": "\(name) didn't start: \(error.localizedDescription). Microphone audio is off."])
      return false
    }
  }

  func stop() {
    gate.set(false)
    if on { retired?() }
    on = false
    if warned {
      warned = false
      emit(["t": "warn", "source": "mic", "text": ""])
    }
    device?.stop()
    device = nil
    engine.inputNode.removeTap(onBus: 0)
    engine.stop()
  }
}

/** Starts (a path) or stops (nil) keeping the meeting's audio; one file at a time. */
func keepAudio(_ ears: Ears, _ path: String?) {
  if let old = ears.tape {
    ears.tape = nil
    old.stop()
    emit(["t": "audio", "file": old.url.lastPathComponent, "off": true])
  }
  guard let path else { return }
  do {
    let t = try Tape(path)
    ears.tape = t
    emit(["t": "audio", "file": t.url.lastPathComponent, "began": t.began.timeIntervalSince1970 * 1000])
  } catch { emit(["t": "warn", "text": "Couldn't keep the audio: \(error.localizedDescription)"]) }
}

// Main queue owns device selection, configuration changes and permission completions.
@MainActor
final class MeetingMic {
  let ears: Ears
  var uid: String?
  private(set) var input: MicInput?
  private var request = 0
  private var sequence = 0
  let room: Bool
  init(_ ears: Ears, _ uid: String?, room: Bool) { self.ears = ears; self.uid = uid; self.room = room }

  func report() {
    let muted = input?.on != true
    if muted { input = nil }
    emit(["t": "micMuted", "muted": muted, "seq": sequence])
  }

  func command(_ muted: Bool) {
    sequence += 1 // count stdin commands only, not startup or device restarts
    mute(muted)
  }

  func select(_ uid: String?) {
    self.uid = uid
    guard let input else {
      if room { mute(false) } // a room cannot be manually muted: retry the selected device
      return
    }
    input.use(uid)
    report()
  }

  func mute(_ muted: Bool) {
    request += 1
    if muted {
      input?.stop()
      input = nil
      report()
      return
    }
    if input != nil { report(); return }
    let token = request
    Task { [self] in
      let allowed = await AVAudioApplication.requestRecordPermission()
      guard token == request else { return }
      if allowed {
        let mic = MicInput { [ears] in ears.feedMe($0) }
        mic.retired = { [ears] in ears.retireMic() }
        mic.restarted = { [weak self] in self?.report() }
        input = mic
        mic.use(uid)
      } else {
        emit(["t": "warn", "source": "mic", "text": "Microphone access is off for Those guys (System Settings → Privacy & Security → Microphone). Microphone audio is off."])
      }
      report()
    }
  }
}

@MainActor
func record(_ lang: String, _ micUID: String?, muted: Bool, room: Bool, audio: String? = nil) async {
  let loc = await locale(lang)
  let ears = Ears(Stream("me", loc), Stream("them", loc))
  onBroken = { s, why in Task { await heal(ears, s, why) } }
  await ensureModel(ears.them, lang)
  do {
    try await ears.me.start()
    try await ears.them.start()
  } catch {
    guard brief(error).contains("IOSurfaceSharedEvent"), LocalSpeech.available else { fail("Couldn't start transcription: \(error)") }
    let old = ears.fallback(ears.me)
    Task { for s in old { await s.finish() } }
  }
  // A meeting picked in the wrong language would come out wrong, or (en-US hearing Portuguese) empty.
  if ears.me.local == nil, let alt = LANGS.first(where: { $0 != lang }), let altLoc = await supported(alt) {
    let o = (me: Stream("me", altLoc), them: Stream("them", altLoc))
    do {
      try await install(o.them)
      try await o.me.start()
      try await o.them.start()
      ears.listen(o)
    } catch {} // offline on the first meeting: no other model, so the picked language it is
  }

  let sys: SystemTap
  do { sys = try SystemTap { ears.feedThem($0) } } catch { fail("\(error) Allow System Audio Recording for Those guys in System Settings → Privacy & Security.") }

  let control = MeetingMic(ears, micUID, room: room)
  control.mute(muted && !room)
  emit(["t": "status", "s": "recording"])
  if let audio { keepAudio(ears, audio) }
  let meter = Task {
    while !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(250))
      let me = ears.me.takePeak(), them = ears.them.takePeak()
      emit(["t": "level", "me": control.input == nil || ears.paused ? 0 : me, "them": ears.paused ? 0 : them])
      // ~10s of clear speech decides it; a "can you hear me?" in the other language isn't enough.
      // ponytail: decided once, early; a meeting that changes language halfway still needs the switch by hand
      if let l = ears.verdict(30) { Task { _ = await settle(ears, l, auto: true) } }
      control.input?.checkSilence(me, paused: ears.paused)
    }
  }
  let (langs, next) = AsyncStream.makeStream(of: String.self)
  let switcher = Task { for await l in langs { await relang(ears, l) } } // one switch at a time, in order
  await stopRequested(onLang: { next.yield($0) }, onMic: { uid in DispatchQueue.main.sync { control.select(uid) } }, onPause: { p in
    // ponytail: devices stay open (mic indicator stays on) so resuming has no gap; close them if users want the dot off
    ears.paused = p
    if p { for s in ears.all { _ = s.takePeak() } }
    emit(["t": "status", "s": p ? "paused" : "recording"])
  }, onMute: { muted in if !room { DispatchQueue.main.sync { control.command(muted) } } }, onAudio: { path in DispatchQueue.main.sync { keepAudio(ears, path) } })

  ears.stopHealing()
  switcher.cancel()
  meter.cancel()
  control.mute(true)
  sys.stop()
  if let t = ears.tape { ears.tape = nil; t.stop() } // closed first: finishing the transcript can take a while, and a quit doesn't wait
  await switcher.value
  for s in ears.all { await s.finish() }
  // still working it out (a short meeting, or one long monologue): whichever it sounded more like, now that both heard it all
  if let l = ears.verdict(0) { _ = await settle(ears, l, auto: true) }
  emit(["t": "status", "s": "stopped"])
  exit(0)
}

/** What's dictated: `lang` types as it's heard, the other language listens too (muted) until one is clearly what's spoken. */
final class Tongues: @unchecked Sendable {
  private let lock = NSLock()
  private var cur: Stream
  private var alt: Stream?
  init(_ s: Stream) { cur = s }
  var me: Stream { lock.withLock { cur } }
  func feed(_ b: AVAudioPCMBuffer) {
    let (s, o) = lock.withLock { (cur, alt) }
    s.feed(b); o?.feed(b)
  }
  func listen(_ o: Stream) {
    o.hold(muted: true)
    lock.withLock { alt = o }
  }
  /** Once either is `enough` sure (0: whichever leads): the other one finishes. If it was the other language, what was
   *  said so far is said again in it and it carries on. */
  func decide(_ enough: Double) async {
    guard let (s, o) = lock.withLock({ alt.map { (cur, $0) } }) else { return }
    let langs = [s.nl, o.nl]
    let mine = s.score(langs), theirs = o.score(langs)
    guard max(mine, theirs) >= enough, max(mine, theirs) > 0 else { return }
    let switched = theirs > mine
    lock.withLock { alt = nil; if switched { cur = o } }
    if switched {
      o.settle(keep: true, flush: false)
      emit(["t": "redo", "text": o.heardText])
      emit(["t": "lang", "lang": o.lang, "auto": true])
      s.settle(keep: false)
      await s.finish()
    } else {
      o.settle(keep: false)
      await o.finish()
    }
  }
  var all: [Stream] { lock.withLock { [cur] + (alt.map { [$0] } ?? []) } }
}

/** Dictation: the system default mic only, no meeting bookkeeping; until "stop", stdin EOF or SIGTERM. `file`: that instead of the mic, to the end. */
func dictate(_ lang: String, file: String? = nil) async {
  let tongues = Tongues(Stream("me", await locale(lang)))
  await ensureModel(tongues.me, lang)
  do { try await tongues.me.start() } catch { fail("Couldn't start transcription: \(error)") }
  // The other language too, if its model is here (downloaded for next time if not: dictation doesn't wait for it)
  if let other = LANGS.first(where: { $0 != lang }), let loc = await supported(other) {
    let o = Stream("me", loc)
    if let req = try? await AssetInventory.assetInstallationRequest(supporting: [o.transcriber]) {
      Task { try? await req.downloadAndInstall() }
    } else if (try? await o.start()) != nil { tongues.listen(o) }
  }
  if let file {
    do {
      let f = try AVAudioFile(forReading: URL(fileURLWithPath: file))
      guard let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: 8192) else { fail("Can't read \(file).") }
      while f.framePosition < f.length {
        try f.read(into: buf)
        tongues.feed(buf)
      }
    } catch { fail("\(error)") }
    for s in tongues.all { await s.finish() }
    await tongues.decide(0)
    emit(["t": "status", "s": "stopped"])
    exit(0)
  }
  guard await AVAudioApplication.requestRecordPermission() else { fail("Microphone access is off for Those guys (System Settings → Privacy & Security → Microphone).") }
  let mic = MicInput { tongues.feed($0) }
  mic.use(nil)
  guard mic.on else { fail("\(mic.name) didn't start.") }
  emit(["t": "status", "s": "recording"])
  let meter = Task {
    var n = 0
    while !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(100))
      emit(["t": "level", "me": tongues.me.takePeak()])
      n += 1
      // a few clear words decide it; a stray "ok" in the other language doesn't
      if n % 5 == 0 { await tongues.decide(6) }
    }
  }
  await stopRequested(onLang: { _ in }, onMic: { _ in }, onPause: { _ in })
  meter.cancel()
  mic.stop()
  for s in tongues.all { await s.finish() }
  await tongues.decide(0) // too short to tell while it listened: whichever it sounded more like
  emit(["t": "status", "s": "stopped"])
  exit(0)
}

func transcribeFile(_ lang: String, _ path: String, whisper: Bool = false) async {
  if whisper && !LocalSpeech.available { fail("Whisper needs the bundled helper and TG_WHISPER_MODEL.") }
  let s = Stream("them", await locale(lang), fallback: whisper)
  if !whisper { await ensureModel(s, lang) }
  do {
    try await s.start()
    let f = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    guard let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: 8192) else { fail("Can't read \(path).") }
    while f.framePosition < f.length {
      try f.read(into: buf)
      s.feed(buf)
    }
  } catch { fail("\(error)") }
  await s.finish()
  emit(["t": "status", "s": "stopped"])
  exit(0)
}

/** Self-check of keeping audio: a 440 Hz tone as "me" (48 kHz stereo, in 100 ms chunks like a device's), then the file read back. */
func tapeCheck(_ path: String) async {
  do {
    let tape = try Tape(path)
    let fmt = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    for k in 0..<20 {
      let b = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4800)!
      b.frameLength = 4800
      for i in 0..<4800 { b.floatChannelData![0][i] = 0.5 * sin(Float(k * 4800 + i) * 2 * .pi * 440 / 48_000) }
      tape.add("me", b)
      try await Task.sleep(for: .milliseconds(100))
    }
    try await Task.sleep(for: .milliseconds(600))
    tape.stop()
    let f = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    let all = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length))!
    try f.read(into: all)
    var peak: Float = 0
    for i in 0..<Int(all.frameLength) { peak = max(peak, abs(all.floatChannelData![0][i])) }
    let secs = Double(f.length) / f.processingFormat.sampleRate
    emit(["t": "tape", "secs": secs, "peak": peak])
    exit(secs > 2 && secs < 3.2 && peak > 0.3 ? 0 : 1)
  } catch { fail("\(error)") }
}

func micInUse() -> Bool {
  guard let dev = defaultMic() else { return false }
  var a = addr(kAudioDevicePropertyDeviceIsRunningSomewhere)
  var running: UInt32 = 0
  var size = UInt32(MemoryLayout<UInt32>.size)
  return AudioObjectGetPropertyData(dev, &a, 0, nil, &size, &running) == noErr && running != 0
}

func watch() -> Never {
  Thread { while readLine() != nil {}; exit(0) }.start() // the app went away
  var last: Bool?
  while true {
    let on = micInUse()
    if on != last { emit(["t": "mic", "on": on]); last = on }
    sleep(2)
  }
}

/* ---------- screens: a picture of each new screen someone else shares in a call ---------- */

/// Gather, Zoom and Teams by app; Meet, Teams and Gather in a browser by the window's title (its front tab's).
func isCall(_ w: SCWindow) -> Bool {
  // untitled: Gather's and Zoom's helper windows (its menus, toolbars)
  guard w.windowLayer == 0, w.frame.width > 400, let title = w.title, !title.isEmpty, let app = w.owningApplication?.bundleIdentifier else { return false }
  switch app {
  case "com.gather.GatherV2", "com.microsoft.teams2": return true
  case "us.zoom.xos": return !["Zoom", "Zoom Workplace"].contains(title) // not its home window
  default: return title.hasPrefix("Meet - ") || title.hasPrefix("Meet – ") || title.contains("Microsoft Teams") || title.contains("Gather")
  }
}
/// A window the user named in Settings (part of its title or its app's name, folded): a class, a webinar, a stream.
func isAlso(_ w: SCWindow, _ names: [String]) -> Bool {
  guard !names.isEmpty, w.windowLayer == 0, w.frame.width > 400, let title = w.title, !title.isEmpty else { return false }
  let hay = fold(title + "\n" + (w.owningApplication?.applicationName ?? ""))
  return names.contains { hay.contains($0) }
}
// Someone shares: a block of text at least 4 tenths of the window wide and 3 tall (a page, a board, a slide's bullets).
// Measured on a 10×10 grid: a Gather share of Jira 7×7, a slide 4×5; its chat panel 2×4, live captions 7×2, name tags less.
// Gather labels a share with an icon only; Meet's and Zoom's labels also catch a share with little text.
let SHARING = ["(presentation)", "(apresentacao)", "is presenting", "esta apresentando", "you are viewing", "voce esta visualizando"]
let MINE = ["you are presenting", "you're presenting", "voce esta apresentando"] // Meet and Zoom on your own share; Gather doesn't say
// Picture distances (Vision feature prints): the same Jira board 3s apart ~0.08, camera tiles moving ~0.13, a bullet
// added ~0.17, a scroll ~0.36, the next slide ~0.49. OCR words are too noisy on small text to compare frames with.
let SAME: Float = 0.2, CHANGED: Float = 0.3
let GAP = 15.0, MAX_SHOTS = 120 // ponytail: an hour of live demo hits the cap; dedupe when summarizing if that matters

func fold(_ s: String) -> String { s.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).replacingOccurrences(of: "’", with: "'") }
func distance(_ a: VNFeaturePrintObservation?, _ b: VNFeaturePrintObservation?) -> Float {
  var d = Float.infinity
  if let a, let b { try? a.computeDistance(&d, to: b) }
  return d
}
/// The biggest block of text, in tenths of the window from its top left: the bounds of the largest connected area of grid
/// cells at least 8% covered by text.
func textBlock(_ obs: [VNRecognizedTextObservation]) -> CGRect {
  let N = 10
  var cov = [Double](repeating: 0, count: N * N) // row-major, row 0 at the top
  for o in obs {
    let b = o.boundingBox // normalized, origin at the bottom left
    for i in 0..<(N * N) {
      let cell = CGRect(x: Double(i % N) / Double(N), y: 1 - Double(i / N + 1) / Double(N), width: 1 / Double(N), height: 1 / Double(N)).intersection(b)
      if !cell.isNull { cov[i] += cell.width * cell.height * Double(N * N) }
    }
  }
  var seen = Set<Int>(), best = CGRect.zero
  for start in 0..<(N * N) where cov[start] >= 0.08 && !seen.contains(start) {
    var todo = [start], cols = Set<Int>(), rows = Set<Int>()
    seen.insert(start)
    while let i = todo.popLast() {
      cols.insert(i % N); rows.insert(i / N)
      for dr in -1...1 { for dc in -1...1 {
        let r = i / N + dr, c = i % N + dc
        if r >= 0, r < N, c >= 0, c < N, cov[r * N + c] >= 0.08, seen.insert(r * N + c).inserted { todo.append(r * N + c) }
      } }
    }
    let b = CGRect(x: cols.min()!, y: rows.min()!, width: cols.max()! - cols.min()! + 1, height: rows.max()! - rows.min()! + 1)
    if b.width * b.height > best.width * best.height { best = b }
  }
  return best
}

/// Spans of 0..<n whose lines aren't `gap`.
func runs(_ n: Int, _ gap: (Int) -> Bool) -> [Range<Int>] {
  var out: [Range<Int>] = [], start: Int?
  for i in 0...n {
    if i < n && !gap(i) { start = start ?? i } else if let s = start { out.append(s..<i); start = nil }
  }
  return out
}
/// The window in gray at half size, row 0 at the top: enough to see the call's layout, and what changed since the last look.
struct Gray { var px: [UInt8]; let w: Int, h: Int }
func gray(_ img: CGImage) -> Gray? {
  var g = Gray(px: [UInt8](repeating: 0, count: img.width / 2 * (img.height / 2)), w: img.width / 2, h: img.height / 2)
  let ok = g.px.withUnsafeMutableBytes { buf in
    guard let ctx = CGContext(data: buf.baseAddress, width: g.w, height: g.h, bitsPerComponent: 8, bytesPerRow: g.w, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0) else { return false }
    ctx.interpolationQuality = .none // a blend would smear the 4-pixel gutters
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: g.w, height: g.h))
    return true
  }
  return ok ? g : nil
}
/// Just the shared screen, without the camera tiles and side panels around it. The call app lays them out on its stage,
/// with solid lines of the stage's color between: the window is cut along those, columns first, keeping the piece with
/// the most text. Rows only split at the stage's own color, so a dark page's own lines don't cut it. Nil: no cut found.
func shareRect(_ img: CGImage, _ obs: [VNRecognizedTextObservation], _ block: CGRect) -> CGRect? {
  guard let g = gray(img) else { return nil }
  let (px, w, h) = (g.px, g.w, g.h)
  let boxes = obs.map { o in CGRect(x: o.boundingBox.minX * Double(w), y: (1 - o.boundingBox.maxY) * Double(h), width: o.boundingBox.width * Double(w), height: o.boundingBox.height * Double(h)) }
  let text = { (r: CGRect) in boxes.reduce(0.0) { let i = $1.intersection(r); return $0 + (i.isNull ? 0 : i.width * i.height) } }
  // columns are judged over the text block's height only: above and below it run the app's own bars
  let ys = Int(block.minY / 10 * Double(h))..<min(h, Int(block.maxY / 10 * Double(h)))
  guard !ys.isEmpty else { return nil }
  // one solid dark gray along the whole line (`stage`: that gray)
  func solid(_ vals: [UInt8], _ stage: UInt8?) -> Bool {
    let lo = vals.min() ?? 0, hi = vals.max() ?? 255
    return hi - lo <= 3 && (stage.map { abs(Int(hi) - Int($0)) <= 3 } ?? (hi < 70))
  }
  guard let col = runs(w, { x in solid(ys.map { px[$0 * w + x] }, nil) })
    .max(by: { text(CGRect(x: $0.lowerBound, y: 0, width: $0.count, height: h)) < text(CGRect(x: $1.lowerBound, y: 0, width: $1.count, height: h)) })
  else { return nil }
  let stage: UInt8? = col.lowerBound > 0 ? px[ys.lowerBound * w + col.lowerBound - 1] : col.upperBound < w ? px[ys.lowerBound * w + col.upperBound] : nil
  guard let row = runs(h, { y in solid(col.map { px[y * w + $0] }, stage) })
    .max(by: { text(CGRect(x: col.lowerBound, y: $0.lowerBound, width: col.count, height: $0.count)) < text(CGRect(x: col.lowerBound, y: $1.lowerBound, width: col.count, height: $1.count)) })
  else { return nil }
  // a sliver isn't the share: keep the whole window then
  guard col.count * 10 >= w * 3, row.count * 10 >= h * 2, col.count < w || row.count < h else { return nil }
  return CGRect(x: col.lowerBound * 2, y: row.lowerBound * 2, width: col.count * 2, height: row.count * 2)
}

/// Gather's share of a whole screen, which only an icon tells and whose text is shrunk too small to read: a still picture
/// boxed on the stage. Looked for between each two of the window's solid dark columns (the gutters between the call's
/// tiles, and a dark page's own empty ones), widest first. In `g`'s pixels; nil: none.
func onStage(_ g: Gray, _ prev: Gray?) -> CGRect? {
  let ys = g.h / 4..<g.h * 3 / 4 // above and below run the app's own bars
  let cuts = runs(g.w) { x in
    let v = ys.map { g.px[$0 * g.w + x] }, lo = v.min() ?? 0, hi = v.max() ?? 255
    return hi - lo <= 3 && hi < 70
  }
  // ponytail: every span between two cuts, ~0.1s a look on a dark page's many; prune if meetingd's CPU shows
  let spans = cuts.indices.flatMap { i in cuts[i...].map { cuts[i].lowerBound..<$0.upperBound } }.filter { $0.count * 10 >= g.w * 3 }
  return spans.sorted { $0.count > $1.count }.lazy.compactMap { boxed(g, $0, prev) }.first
}
/// The screen in columns `cols`, shrunk to fit the call's stage: between solid bands at least a twentieth of the window thick
/// on two opposite sides (Gather letterboxes a share inside its tile; its map fills the stage, a page's blank lines are
/// thinner), and 9 in 10 of its pixels the same as at the last look (camera tiles measured 1–86%, their noise never rests;
/// a shared screen that settled 95–100%). Nil: not one.
func boxed(_ g: Gray, _ cols: Range<Int>, _ prev: Gray?) -> CGRect? {
  guard let prev, prev.w == g.w, prev.h == g.h else { return nil }
  let flat = { (vals: [UInt8]) in Int(vals.max() ?? 0) - Int(vals.min() ?? 0) <= 3 }
  var xs = cols, ys = 0..<g.h
  let row = { (y: Int) in flat(xs.map { g.px[y * g.w + $0] }) }, col = { (x: Int) in flat(ys.map { g.px[$0 * g.w + x] }) }
  // the longest stretch of `span` out of those bands (Gather's name tag and zoom slider sit in the one below), and whether
  // it has one on both sides
  func between(_ span: Range<Int>, _ n: Int, _ solid: (Int) -> Bool) -> (Range<Int>, Bool)? {
    let bands = runs(n) { !solid($0) }.filter { $0.count * 20 >= n }
    guard let mid = runs(n, { i in !span.contains(i) || bands.contains { $0.contains(i) } }).max(by: { $0.count < $1.count }) else { return nil }
    return (mid, bands.contains { $0.upperBound == mid.lowerBound } && bands.contains { $0.lowerBound == mid.upperBound })
  }
  guard let (rows, letterbox) = between(ys, g.h, row) else { return nil }
  ys = rows
  guard let (inner, pillarbox) = between(xs, g.w, col) else { return nil }
  xs = inner
  guard letterbox || pillarbox, xs.count * 10 >= g.w * 3, ys.count * 10 >= g.h * 2 else { return nil }
  let same = ys.reduce(0) { n, y in n + xs.filter { g.px[y * g.w + $0] == prev.px[y * g.w + $0] }.count }
  return same * 10 >= xs.count * ys.count * 9 ? CGRect(x: xs.lowerBound, y: ys.lowerBound, width: xs.count, height: ys.count) : nil
}

/// The windows on screen, for Settings to offer as ones to snapshot; empty without Screen Recording.
func listWindows() async -> Never {
  _ = CGMainDisplayID()
  var mine = Set<pid_t>(), pid = getppid() // the app this runs under: its own windows aren't offered
  while pid > 1 {
    mine.insert(pid)
    var info = proc_bsdinfo()
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, Int32(MemoryLayout<proc_bsdinfo>.size)) > 0 else { break }
    pid = pid_t(info.pbi_ppid)
  }
  let wins = (try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true).windows) ?? []
  var seen = Set<String>()
  let list: [[String: String]] = wins.compactMap { w in
    guard w.windowLayer == 0, w.frame.width > 400, let title = w.title, !title.isEmpty, !isCall(w), let app = w.owningApplication,
          !mine.contains(app.processID), seen.insert(title).inserted else { return nil }
    return ["title": title, "app": app.applicationName]
  }
  emit(["t": "windows", "list": list])
  exit(0)
}

/// `also`: names of other windows to snapshot, which have no call around what they show: the whole window, each time it settles on something new.
func screens(_ dir: String, _ startedAt: Double, _ debug: Bool, _ also: [String]) async -> Never {
  Thread { while readLine() != nil {}; exit(0) }.start() // the recording ended, or the app went away
  _ = CGMainDisplayID() // connects to the window server, which ScreenCaptureKit needs and a command-line tool lacks
  var last: [CGWindowID: VNFeaturePrintObservation] = [:] // each call window's previous frame
  var kept: [CGWindowID: VNFeaturePrintObservation] = [:] // and the last one kept
  var grays: [CGWindowID: Gray] = [:] // each call window's previous frame's pixels
  var keptAt = -GAP, shots = 0
  var seen = false, missing = 0 // a call window was there; looks since there was none
  while true {
    let wins: [SCWindow]
    do { wins = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false).windows.filter { isCall($0) || isAlso($0, also) } }
    catch { fail("Couldn't see the call's window: \(error.localizedDescription)") }
    if !wins.isEmpty {
      if missing >= 2 { emit(["t": "back"]) }
      seen = true
      missing = 0
    } else if seen {
      missing += 1
      if missing == 2 { emit(["t": "gone"]) }
    }
    for w in wins where shots < MAX_SHOTS {
      let filter = SCContentFilter(desktopIndependentWindow: w)
      let cfg = SCStreamConfiguration()
      cfg.width = Int(w.frame.width * CGFloat(filter.pointPixelScale))
      cfg.height = Int(w.frame.height * CGFloat(filter.pointPixelScale))
      cfg.showsCursor = false
      guard let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else { continue } // closed, minimized
      let text = VNRecognizeTextRequest()
      text.recognitionLevel = .fast
      text.recognitionLanguages = ["pt-BR", "en-US"]
      text.usesLanguageCorrection = false
      let printReq = VNGenerateImageFeaturePrintRequest()
      try? VNImageRequestHandler(cgImage: img).perform([text, printReq])
      let obs = text.results ?? []
      let all = fold(obs.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n"))
      let mine = MINE.contains { all.contains($0) }
      let label = SHARING.first { all.contains($0) }
      let block = textBlock(obs)
      let g = gray(img), was = grays[w.windowID]
      grays[w.windowID] = g
      let byText = label != nil || (block.width >= 4 && block.height >= 3)
      let boxedIn = mine || byText ? nil : g.flatMap { onStage($0, was) }
      let call = isCall(w)
      let shared = !call || (!mine && (byText || boxedIn != nil))
      let f = printReq.results?.first
      let prev = last[w.windowID], had = kept[w.windowID]
      last[w.windowID] = f
      // settled: no scrolling, animation or video since the last look; new: not what was kept from this window
      let settled = prev != nil && distance(f, prev) < SAME
      let new = had == nil || distance(f, had) > CHANGED
      let now = ProcessInfo.processInfo.systemUptime
      let keep = shared && settled && new && now - keptAt >= GAP
      if debug {
        emit(["t": "debug", "app": w.owningApplication?.bundleIdentifier ?? "", "title": w.title ?? "", "label": label ?? (mine ? "mine" : ""),
              "block": [block.width, block.height], "shared": shared, "print": prev == nil ? -1 : Double(distance(f, prev)),
              "vsKept": had == nil ? -1 : Double(distance(f, had)), "keep": keep, "lines": obs.count, "onStage": boxedIn != nil])
      }
      guard keep else { continue }
      let crop = !call ? nil : boxedIn?.applying(CGAffineTransform(scaleX: 2, y: 2)) ?? shareRect(img, obs, block)
      if debug { emit(["t": "debug", "crop": crop.map { [$0.minX, $0.minY, $0.width, $0.height] } ?? [], "of": [img.width, img.height]]) }
      guard let jpg = NSBitmapImageRep(cgImage: crop.flatMap { img.cropping(to: $0) } ?? img).representation(using: .jpeg, properties: [.compressionFactor: 0.55]) else { continue }
      let s = max(0, Int((Date().timeIntervalSince1970 * 1000 - startedAt) / 1000))
      let file = String(format: "%02d-%02d-%02d.jpg", s / 3600, s / 60 % 60, s % 60) // the transcript's clock
      do {
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try jpg.write(to: URL(fileURLWithPath: dir).appendingPathComponent(file))
      } catch { emit(["t": "warn", "text": "Couldn't save a snapshot: \(error.localizedDescription)"]); continue }
      kept[w.windowID] = f
      keptAt = now
      shots += 1
      emit(["t": "shot", "file": file])
    }
    try? await Task.sleep(for: .seconds(3))
  }
}

var args = CommandLine.arguments
var audioPath: String? // record's --audio <file>, wherever it is
if let i = args.firstIndex(of: "--audio"), i + 1 < args.count, args.count > 1, args[1] == "record" {
  audioPath = args[i + 1]
  args.removeSubrange(i...i + 1)
}
let roomRecording = args.dropFirst().first == "record" && args.contains("--room")
if roomRecording { args.removeAll { $0 == "--room" } }
let startMuted = args.dropFirst().first == "record" && args.contains("--mic-muted")
if startMuted { args.removeAll { $0 == "--mic-muted" } }
Task {
  switch (args.count > 1 ? args[1] : "", args.count) {
  case ("record", 3), ("record", 4): await record(args[2], args.count > 3 ? args[3] : nil, muted: startMuted, room: roomRecording, audio: audioPath)
  case ("mics", _): listMics()
  case ("dictate", 3): await dictate(args[2])
  case ("dictate", 5) where args[3] == "--file": await dictate(args[2], file: args[4])
  case ("file", 5) where args[4] == "--whisper": await transcribeFile(args[2], args[3], whisper: true)
  case ("file", 4): await transcribeFile(args[2], args[3])
  case ("tape", 3): await tapeCheck(args[2])
  case ("watch", _): watch()
  case ("screens", 4...):
    let rest = args.dropFirst(4)
    await screens(args[2], Double(args[3]) ?? 0, rest.first == "--debug", rest.filter { $0 != "--debug" }.map(fold))
  case ("windows", _): await listWindows()
  default: fail("usage: meetingd record <pt-BR|en-US> [mic-uid] [--mic-muted | --room] [--audio <file.m4a>] | tape <file.m4a> | dictate <pt-BR|en-US> | mics | watch | file <locale> <path> | screens <dir> <started-ms> [--debug] [window-name…] | windows")
  }
}
dispatchMain()
