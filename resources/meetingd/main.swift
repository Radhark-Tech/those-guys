// meetingd: the Meetings helper. System audio ("them") and the mic ("me") go through macOS on-device
// speech (SpeechAnalyzer), one JSON object per stdout line. Audio is never written to disk.
//
//   meetingd record <pt-BR|en-US> [mic-uid]   until "stop" on stdin, stdin EOF or SIGTERM; no uid = system default mic;
//                                     "lang <pt-BR|en-US>" on stdin switches the language without a gap
//   meetingd mics                     {"t":"mics","default":uid,"list":[{"uid","name"}]}: the microphones
//   meetingd watch                    {"t":"mic","on":bool} when the default mic starts/stops being used
//   meetingd file <locale> <path>     transcribe an audio file (self-check of the speech pipeline)
//   meetingd keys                     {"t":"snap","app":bundleId,"win":id} when both ⌘ keys go down together (win: the
//                                     front app's front window, when it has one), {"t":"quick"} on a
//                                     double tap of left ⌘ alone (needs Input Monitoring)
//
// Events: {"t":"status","s":"installing"|"recording"|"stopped"}, {"t":"seg","who":"me"|"them","text","final","at"},
//         {"t":"level","me","them"} (peaks, 4×/s), {"t":"warn","text"}, {"t":"error","text"} (then exit 1), {"t":"mic","on"},
//         {"t":"lang","lang"} once a switch took over.
import AppKit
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
  var peak: Float = 0 // loudest sample since the last level report
  var heard = false // any sample that isn't digital silence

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

  func takePeak() -> Float {
    defer { peak = 0 }
    return peak
  }

  func feed(_ input: AVAudioPCMBuffer) {
    guard let format, input.frameLength > 0 else { return }
    // Several channels in (echo cancellation gives 3 on AirPods, 9 on the built-in mic): the converter's downmix to
    // the model's mono comes out silent, so keep channel 0, the voice, ourselves.
    let buf = mono(input) ?? input
    if let d = buf.floatChannelData {
      var p: Float = 0
      for i in 0..<Int(buf.frameLength) { p = max(p, abs(d[0][i])) }
      peak = max(peak, p)
      if p > 0 { heard = true }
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
    if status != .error, out.frameLength > 0 { cont.yield(AnalyzerInput(buffer: out)) }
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
    cont.finish()
    try? await analyzer.finalizeAndFinishThroughEndOfInput()
    await reader?.value
  }
}

/** "me" and "them", swapped as a pair when the language changes mid-meeting; the audio threads feed whichever is current. */
final class Ears: @unchecked Sendable {
  private let lock = NSLock()
  private var pair: (me: Stream, them: Stream)
  init(_ me: Stream, _ them: Stream) { pair = (me, them) }
  var me: Stream { lock.withLock { pair.me } }
  var them: Stream { lock.withLock { pair.them } }
  /** In with the new pair; returns the old one, to finish. */
  func swap(_ me: Stream, _ them: Stream) -> (me: Stream, them: Stream) {
    lock.withLock { defer { pair = (me, them) }; return pair }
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
    try check(AudioDeviceStart(device, proc), "start capturing")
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

/** Mid-meeting: a pair in the new language takes over the audio, then the old pair flushes what it was still hearing. */
func relang(_ ears: Ears, _ lang: String) async {
  guard let loc = await supported(lang) else { return emit(["t": "warn", "text": "macOS on-device speech doesn't support \(lang)."]) }
  let me = Stream("me", loc), them = Stream("them", loc)
  do {
    try await install(them)
    try await me.start()
    try await them.start()
  } catch {
    emit(["t": "status", "s": "recording"])
    return emit(["t": "warn", "text": "Couldn't switch to \(lang): \(error.localizedDescription). Still transcribing in the language before."])
  }
  let old = ears.swap(me, them)
  me.heard = old.me.heard
  emit(["t": "status", "s": "recording"])
  emit(["t": "lang", "lang": lang])
  await old.me.finish()
  await old.them.finish()
}

/** Resolves on "stop", stdin EOF, SIGTERM or SIGINT; "lang <code>" lines go to onLang. */
func stopRequested(onLang: @escaping @Sendable (String) -> Void) async {
  let (stream, cont) = AsyncStream.makeStream(of: Void.self)
  Thread {
    while let line = readLine() {
      let l = line.trimmingCharacters(in: .whitespaces)
      if l == "stop" { break }
      if l.hasPrefix("lang ") { onLang(String(l.dropFirst(5))) }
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

func record(_ lang: String, _ micUID: String?) async {
  let loc = await locale(lang)
  let ears = Ears(Stream("me", loc), Stream("them", loc))
  await ensureModel(ears.them, lang)
  do {
    try await ears.me.start()
    try await ears.them.start()
  } catch { fail("Couldn't start transcription: \(error)") }

  let sys: SystemTap
  do { sys = try SystemTap { ears.them.feed($0) } } catch { fail("\(error) Allow System Audio Recording for Those guys in System Settings → Privacy & Security.") }

  let engine = AVAudioEngine()
  var mic: Capture?
  var micName = defaultMic().flatMap { text($0, kAudioObjectPropertyName) } ?? "The microphone"
  var micOn = false
  if await AVAudioApplication.requestRecordPermission() {
    let chosen = micUID.flatMap { uid in mics().first { $0.uid == uid } }
    if micUID != nil, chosen == nil { emit(["t": "warn", "text": "The microphone you picked isn't connected. Using the system default (\(micName))."]) }
    if let chosen, let fmt = inputFormat(chosen.id) {
      // A picked mic is read straight from its device: voice processing only follows the system default.
      micName = chosen.name
      do {
        mic = try Capture(chosen.id, fmt) { ears.me.feed($0) }
        micOn = true
      } catch { emit(["t": "warn", "text": "\(chosen.name) didn't start: \(error). Recording the others only."]) }
    } else {
      // Echo cancellation: without headphones the mic hears the speakers, and "me" would repeat "them".
      try? engine.inputNode.setVoiceProcessingEnabled(ProcessInfo.processInfo.environment["MEETINGD_NO_AEC"] == nil)
      engine.inputNode.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
      let fmt = engine.inputNode.outputFormat(forBus: 0)
      if fmt.channelCount > 0 {
        engine.inputNode.installTap(onBus: 0, bufferSize: 4096, format: fmt) { b, _ in ears.me.feed(b) }
        do {
          try engine.start()
          micOn = true
        } catch { emit(["t": "warn", "text": "\(micName) didn't start: \(error.localizedDescription). Recording the others only."]) }
      } else { emit(["t": "warn", "text": "No microphone found. Recording the others only."]) }
    }
  } else { emit(["t": "warn", "text": "Microphone access is off for Those guys (System Settings → Privacy & Security → Microphone). Recording the others only."]) }

  emit(["t": "status", "s": "recording"])
  let began = Date()
  let meter = Task {
    var warned = !micOn
    while !Task.isCancelled {
      try? await Task.sleep(for: .milliseconds(250))
      emit(["t": "level", "me": ears.me.takePeak(), "them": ears.them.takePeak()])
      // pure zeros, not a quiet room: a closed MacBook lid, a muted interface, a device that delivers nothing
      if !warned, !ears.me.heard, Date().timeIntervalSince(began) > 6 {
        warned = true
        emit(["t": "warn", "text": "\(micName) is sending only silence (a closed MacBook lid turns its mic off). Stop and pick another microphone."])
      }
    }
  }
  let (langs, next) = AsyncStream.makeStream(of: String.self)
  let switcher = Task { for await l in langs { await relang(ears, l) } } // one switch at a time, in order
  await stopRequested { next.yield($0) }

  switcher.cancel()
  meter.cancel()
  sys.stop()
  mic?.stop()
  engine.inputNode.removeTap(onBus: 0)
  engine.stop()
  await ears.me.finish()
  await ears.them.finish()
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

// Device-dependent bits of the flags: left ⌘ 0x08, right ⌘ 0x10.
var bothCmd = false
// A tap: left ⌘ down and up within 0.3s with nothing else held or typed; two taps within 0.45s are a double tap.
var leftDown = false, leftAt = 0.0, leftClean = false, lastTap = 0.0
var keyTap: CFMachPort?
/// The app's frontmost window on the normal layer (not its menus or panels): what the both-⌘ shot takes.
func frontWindow(_ pid: pid_t) -> Int? {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  return list.first { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }?[kCGWindowNumber as String] as? Int
}
func keys() -> Never {
  Thread { while readLine() != nil {}; exit(0) }.start() // the app went away
  if !CGPreflightListenEventAccess() { CGRequestListenEventAccess() }
  let mask = CGEventMask(1 << CGEventType.flagsChanged.rawValue | 1 << CGEventType.keyDown.rawValue)
  keyTap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                             eventsOfInterest: mask, callback: { _, type, ev, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput, let t = keyTap { CGEvent.tapEnable(tap: t, enable: true) }
    if type == .keyDown { leftClean = false; lastTap = 0 } // ⌘C and the like, or typing between the taps
    if type == .flagsChanged {
      let f = ev.flags.rawValue
      let now = f & 0x18 == 0x18
      if now && !bothCmd {
        let app = NSWorkspace.shared.frontmostApplication
        var snap: [String: Any] = ["t": "snap", "app": app?.bundleIdentifier ?? ""]
        if let pid = app?.processIdentifier, let win = frontWindow(pid) { snap["win"] = win }
        emit(snap)
      }
      bothCmd = now
      let others = f & 0x10 != 0 || !ev.flags.intersection([.maskShift, .maskControl, .maskAlternate, .maskSecondaryFn]).isEmpty
      let t = ProcessInfo.processInfo.systemUptime
      if f & 0x08 != 0 && !leftDown {
        leftDown = true; leftAt = t; leftClean = !others
      } else if f & 0x08 == 0 && leftDown {
        leftDown = false
        if leftClean && !others && t - leftAt < 0.3 {
          if t - lastTap < 0.45 { emit(["t": "quick"]); lastTap = 0 } else { lastTap = t }
        } else { lastTap = 0 }
      } else if others { leftClean = false; lastTap = 0 }
    }
    return Unmanaged.passUnretained(ev)
  }, userInfo: nil)
  guard let tap = keyTap else { fail("Input Monitoring isn't allowed.") }
  CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
  CFRunLoopRun()
  exit(0)
}

let args = CommandLine.arguments
if args.count > 1, args[1] == "keys" { keys() } // a run loop on the main thread, not a Task
Task {
  switch (args.count > 1 ? args[1] : "", args.count) {
  case ("record", 3), ("record", 4): await record(args[2], args.count > 3 ? args[3] : nil)
  case ("mics", _): listMics()
  case ("file", 4): await transcribeFile(args[2], args[3])
  case ("watch", _): watch()
  default: fail("usage: meetingd record <pt-BR|en-US> [mic-uid] | mics | watch | keys | file <locale> <path>")
  }
}
dispatchMain()
