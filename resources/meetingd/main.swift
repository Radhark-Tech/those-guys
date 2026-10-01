// meetingd: the Meetings helper. System audio ("them") and the mic ("me") go through macOS on-device
// speech (SpeechAnalyzer), one JSON object per stdout line. Audio is never written to disk.
//
//   meetingd record <pt-BR|en-US>     until "stop" on stdin, stdin EOF or SIGTERM
//   meetingd watch                    {"t":"mic","on":bool} when the default mic starts/stops being used
//   meetingd file <locale> <path>     transcribe an audio file (self-check of the speech pipeline)
//
// Events: {"t":"status","s":"installing"|"recording"|"stopped"}, {"t":"seg","who":"me"|"them","text","final","at"},
//         {"t":"warn","text"}, {"t":"error","text"} (then exit 1), {"t":"mic","on"}.
import AVFoundation
import CoreAudio
import Foundation
import Speech

setvbuf(stdout, nil, _IOLBF, 0)
let outLock = NSLock()
func emit(_ d: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: d), let s = String(data: data, encoding: .utf8) else { return }
  outLock.lock(); print(s); outLock.unlock()
}
func fail(_ text: String) -> Never { emit(["t": "error", "text": text]); exit(1) }
struct Failure: Error, CustomStringConvertible { let description: String }
func check(_ status: OSStatus, _ what: String) throws {
  if status != noErr { throw Failure(description: "Couldn't \(what) (OSStatus \(status)).") }
}

/** One audio source → one transcriber. feed() is called from that source's audio thread only. */
final class Stream: @unchecked Sendable {
  let who: String
  let transcriber: SpeechTranscriber
  let analyzer: SpeechAnalyzer
  let (input, cont) = AsyncStream.makeStream(of: AnalyzerInput.self)
  var format: AVAudioFormat?
  var converter: AVAudioConverter?
  var reader: Task<Void, Never>?

  init(_ who: String, _ locale: Locale) {
    self.who = who
    transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [.audioTimeRange])
    analyzer = SpeechAnalyzer(modules: [transcriber])
  }

  func start() async throws {
    guard let f = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else { throw Failure(description: "No audio format for the speech model.") }
    format = f
    reader = Task { [who, transcriber] in
      do {
        for try await r in transcriber.results {
          let text = String(r.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
          if !text.isEmpty || !r.isFinal { emit(["t": "seg", "who": who, "text": text, "final": r.isFinal, "at": r.range.start.seconds]) }
        }
      } catch { emit(["t": "warn", "text": "\(who): \(error.localizedDescription)"]) }
    }
    try await analyzer.start(inputSequence: input)
  }

  func feed(_ buf: AVAudioPCMBuffer) {
    guard let format, buf.frameLength > 0 else { return }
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
    if status != .error, out.frameLength > 0 { cont.yield(AnalyzerInput(buffer: out)) }
  }

  func finish() async {
    cont.finish()
    try? await analyzer.finalizeAndFinishThroughEndOfInput()
    await reader?.value
  }
}

/** Everything the Mac plays, via a Core Audio process tap on a private tap-only aggregate device. */
final class SystemTap {
  var tap = AudioObjectID(kAudioObjectUnknown)
  var agg = AudioObjectID(kAudioObjectUnknown)
  var proc: AudioDeviceIOProcID?
  let queue = DispatchQueue(label: "meetingd.tap")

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
    try check(AudioDeviceCreateIOProcIDWithBlock(&proc, agg, queue) { _, input, _, _, _ in
      if let b = AVAudioPCMBuffer(pcmFormat: fmt, bufferListNoCopy: input, deallocator: nil) { onBuffer(b) }
    }, "listen to system audio")
    try check(AudioDeviceStart(agg, proc), "start system audio capture")
  }

  func stop() {
    if let proc {
      AudioDeviceStop(agg, proc)
      AudioDeviceDestroyIOProcID(agg, proc)
    }
    if agg != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(agg) }
    if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap) }
    proc = nil; agg = kAudioObjectUnknown; tap = kAudioObjectUnknown
  }
}

func locale(_ lang: String) async -> Locale {
  let l = Locale(identifier: lang)
  guard await SpeechTranscriber.supportedLocales.contains(where: { $0.identifier(.bcp47) == l.identifier(.bcp47) }) else {
    fail("macOS on-device speech doesn't support \(lang).")
  }
  return l
}

func ensureModel(_ s: Stream, _ lang: String) async {
  do {
    if let req = try await AssetInventory.assetInstallationRequest(supporting: [s.transcriber]) {
      emit(["t": "status", "s": "installing"])
      try await req.downloadAndInstall()
    }
  } catch { fail("Couldn't download the \(lang) speech model: \(error.localizedDescription)") }
}

/** Resolves on "stop", stdin EOF, SIGTERM or SIGINT. */
func stopRequested() async {
  let (stream, cont) = AsyncStream.makeStream(of: Void.self)
  Thread {
    while let line = readLine() { if line.trimmingCharacters(in: .whitespaces) == "stop" { break } }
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

func record(_ lang: String) async {
  let loc = await locale(lang)
  let me = Stream("me", loc), them = Stream("them", loc)
  await ensureModel(them, lang)
  do {
    try await me.start()
    try await them.start()
  } catch { fail("Couldn't start transcription: \(error)") }

  let sys: SystemTap
  do { sys = try SystemTap { them.feed($0) } } catch { fail("\(error) Allow System Audio Recording for Those guys in System Settings → Privacy & Security.") }

  let engine = AVAudioEngine()
  if await AVAudioApplication.requestRecordPermission() {
    // Echo cancellation: without headphones the mic hears the speakers, and "me" would repeat "them".
    try? engine.inputNode.setVoiceProcessingEnabled(ProcessInfo.processInfo.environment["MEETINGD_NO_AEC"] == nil)
    engine.inputNode.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
    let fmt = engine.inputNode.outputFormat(forBus: 0)
    if fmt.channelCount > 0 {
      engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: fmt) { b, _ in me.feed(b) }
      do { try engine.start() } catch { emit(["t": "warn", "text": "Microphone didn't start: \(error.localizedDescription). Recording the others only."]) }
    } else { emit(["t": "warn", "text": "No microphone found. Recording the others only."]) }
  } else { emit(["t": "warn", "text": "Microphone access is off for Those guys (System Settings → Privacy & Security → Microphone). Recording the others only."]) }

  emit(["t": "status", "s": "recording"])
  await stopRequested()

  sys.stop()
  engine.inputNode.removeTap(onBus: 0)
  engine.stop()
  await me.finish()
  await them.finish()
  emit(["t": "status", "s": "stopped"])
  exit(0)
}

func transcribeFile(_ lang: String, _ path: String) async {
  let s = Stream("them", await locale(lang))
  await ensureModel(s, lang)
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

func micInUse() -> Bool {
  var dev = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  var a = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &dev) == noErr else { return false }
  var running: UInt32 = 0
  size = UInt32(MemoryLayout<UInt32>.size)
  a.mSelector = kAudioDevicePropertyDeviceIsRunningSomewhere
  guard AudioObjectGetPropertyData(dev, &a, 0, nil, &size, &running) == noErr else { return false }
  return running != 0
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

let args = CommandLine.arguments
Task {
  switch (args.count > 1 ? args[1] : "", args.count) {
  case ("record", 3): await record(args[2])
  case ("file", 4): await transcribeFile(args[2], args[3])
  case ("watch", _): watch()
  default: fail("usage: meetingd record <pt-BR|en-US> | watch | file <locale> <path>")
  }
}
dispatchMain()
