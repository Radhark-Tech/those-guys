// The macOS widgets: Up next, Review, Usage and Today. They draw <userData>/widgets.json, which the app keeps current
// (backend/widgets.ts) and tells WidgetKit to redraw from; a tap opens the app through a thoseguys:// link.
import SwiftUI
import WidgetKit

/* ---------- the data ---------- */

struct Snap: Codable {
  var calendar = false
  var meetings: [Meet] = []
  var prs: PRs?
  var usage: [Acc] = []
}
struct Meet: Codable {
  var key, title, who: String
  var start, end: Double
  var label: String?
  var brief: Brief?
}
struct Brief: Codable { var id, title: String; var known: Bool; var items: [String] }
struct PRs: Codable { var count: Int; var list: [PR] }
struct PR: Codable { var repo, title, author: String; var number: Int; var at: Double }
struct Acc: Codable { var provider, name: String; var windows: [Win] }
struct Win: Codable { var kind: String; var left: Int; var reset: Double? }

let ms = { (v: Double) in Date(timeIntervalSince1970: v / 1000) }
extension Meet {
  var from: Date { ms(start) }
  var to: Date { ms(end) }
}

/// The sandbox's home is its container: the file is under the real one (an entitlement lets it be read).
func readSnap() -> Snap? {
  guard let pw = getpwuid(getuid()) else { return nil }
  let url = URL(fileURLWithPath: String(cString: pw.pointee.pw_dir)).appendingPathComponent("Library/Application Support/those-guys/widgets.json")
  return (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode(Snap.self, from: $0) }
}

func link(_ path: String) -> URL {
  URL(string: "thoseguys://" + path.split(separator: "/", omittingEmptySubsequences: false).map { String($0).addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }.joined(separator: "/"))!
}

/* ---------- the timeline ---------- */

struct Entry: TimelineEntry {
  let date: Date
  let snap: Snap?
  /// The meeting the widget is about at `date`: on now, else the next.
  var next: Meet? { snap?.meetings.first { $0.to > date } }
  var after: Meet? { snap?.meetings.first { $0.from > (next?.from ?? date) } }
}

struct Provider: TimelineProvider {
  func placeholder(in context: Context) -> Entry { Entry(date: .now, snap: sample) }
  func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
    completion(Entry(date: .now, snap: context.isPreview ? (readSnap().flatMap { $0.meetings.isEmpty && $0.usage.isEmpty ? nil : $0 } ?? sample) : readSnap()))
  }
  /// One entry now and one at each moment the meeting shown changes (its countdown starts, it starts, it ends); the
  /// countdown itself ticks on its own. The app asks for a reload when the file changes, this is the fallback.
  func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
    let snap = readSnap(), now = Date.now
    let marks = (snap?.meetings ?? []).flatMap { [$0.from.addingTimeInterval(-300), $0.from, $0.to] }.filter { $0 > now && $0 < now.addingTimeInterval(6 * 3600) }
    let entries = ([now] + marks.sorted()).map { Entry(date: $0, snap: snap) }
    completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(15 * 60))))
  }
}

/* ---------- looks ---------- */

func tone(_ light: UInt32, _ dark: UInt32) -> Color {
  func c(_ v: UInt32) -> NSColor { NSColor(srgbRed: CGFloat(v >> 16 & 255) / 255, green: CGFloat(v >> 8 & 255) / 255, blue: CGFloat(v & 255) / 255, alpha: 1) }
  return Color(nsColor: NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? c(dark) : c(light) })
}
enum Palette {
  static let brand = tone(0xE0217A, 0xFF3D8B), rec = tone(0xE5484D, 0xFF5A5F)
  static let ok = tone(0x16A34A, 0x4ADE80), warn = tone(0xC27A00, 0xFFC53D), err = tone(0xE11D48, 0xFF5C7A)
  static let tg = tone(0x1F2245, 0x2B2E57)
  static func agent(_ p: String) -> Color {
    switch p {
    case "codex": tone(0x3A4FE0, 0x4F86FF)
    case "opencode": tone(0x4D7C0F, 0xB8F03F)
    case "antigravity": tone(0xE8127C, 0xFF55AA)
    default: tone(0xE4572E, 0xFF7A45)
    }
  }
  static func left(_ n: Int) -> Color { n < 10 ? err : n < 25 ? warn : ok }
  static let people = [0x7C5CFF, 0x0A84D6, 0x12A150, 0xC026D3, 0xE4572E, 0x0F9488].map { tone(UInt32($0), UInt32($0)) }
}

let mono = Font.system(size: 10, weight: .medium, design: .monospaced)

struct Header: View {
  let title: String
  var trailing: String? = nil
  var body: some View {
    HStack(spacing: 6) {
      Text("tg").font(.system(size: 8, weight: .bold, design: .monospaced)).foregroundStyle(.white)
        .frame(width: 16, height: 16).background(Palette.tg, in: RoundedRectangle(cornerRadius: 4))
      Text(title).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
      Spacer(minLength: 4)
      if let trailing { Text(trailing).font(.system(size: 11)).foregroundStyle(.tertiary).lineLimit(1) }
    }
  }
}

struct SectionTitle: View {
  let title: String
  var body: some View { Text(title.uppercased()).font(.system(size: 9.5, weight: .semibold)).tracking(0.6).foregroundStyle(.tertiary) }
}

struct Bar: View {
  let left: Int
  var body: some View {
    GeometryReader { g in
      ZStack(alignment: .leading) {
        Capsule().fill(.quaternary)
        Capsule().fill(Palette.left(left)).frame(width: max(3, g.size.width * CGFloat(left) / 100))
      }
    }.frame(height: 5)
  }
}

func age(_ at: Double, _ now: Date) -> (String, Bool) {
  let s = max(0, now.timeIntervalSince(ms(at)))
  let text = s < 3600 ? "\(Int(s / 60))m" : s < 86400 ? "\(Int(s / 3600))h" : "\(Int(s / 86400))d"
  return (text, s >= 2 * 86400)
}
func clock(_ d: Date) -> String { d.formatted(date: .omitted, time: .shortened) }
func resetText(_ v: Double?, _ now: Date) -> String {
  guard let v else { return "" }
  let d = ms(v)
  return Calendar.current.isDate(d, inSameDayAs: now) ? clock(d) : d.formatted(.dateTime.weekday(.abbreviated).hour().minute())
}

/// A link; drawn as plain content outside a widget (the render check), which can't draw links.
struct Tap<V: View>: View {
  let url: URL
  @ViewBuilder let content: () -> V
  init(_ url: URL, @ViewBuilder _ content: @escaping () -> V) { (self.url, self.content) = (url, content) }
  #if RENDER
  var body: some View { content() }
  #else
  var body: some View { Link(destination: url, label: content) }
  #endif
}

/* ---------- up next ---------- */

/// The last five minutes count down around the ring; on now it's full; before that it shows the start time.
struct Ring: View {
  let m: Meet
  let now: Date
  var size: CGFloat = 54
  var body: some View {
    let soon = m.from.timeIntervalSince(now) <= 300
    ZStack {
      Circle().stroke(.quaternary, lineWidth: 5)
      if m.from <= now {
        Circle().stroke(Palette.brand, lineWidth: 5)
        Text("now").font(.system(size: 11, weight: .semibold, design: .monospaced))
      } else if soon {
        #if RENDER
        Circle().trim(from: 0, to: 1 - m.from.timeIntervalSince(now) / 300).stroke(Palette.brand, style: .init(lineWidth: 5, lineCap: .round)).rotationEffect(.degrees(-90))
        let count = Text("4:12")
        #else
        ProgressView(timerInterval: m.from.addingTimeInterval(-300)...m.from, countsDown: false) { EmptyView() } currentValueLabel: { EmptyView() }
          .progressViewStyle(.circular).tint(Palette.brand).frame(width: size, height: size)
        let count = Text(timerInterval: now...m.from, countsDown: true)
        #endif
        count.font(.system(size: 11, weight: .semibold, design: .monospaced)).multilineTextAlignment(.center).frame(width: size - 12)
      } else {
        Text(clock(m.from)).font(.system(size: 10.5, weight: .semibold, design: .monospaced)).minimumScaleFactor(0.7).frame(width: size - 12)
      }
    }.frame(width: size, height: size)
  }
}

struct RecordButton: View {
  let m: Meet
  var body: some View {
    Tap(link("record/\(m.key)")) {
      HStack(spacing: 5) { Circle().frame(width: 8, height: 8); Text("Record").font(.system(size: 11.5, weight: .semibold)) }
        .foregroundStyle(.white).padding(.horizontal, 11).padding(.vertical, 6).background(Palette.rec, in: Capsule())
    }
  }
}

func briefLine(_ b: Brief) -> String {
  "\(b.known ? "Still open" : "From last time"): \(b.items.count) item\(b.items.count == 1 ? "" : "s"). \(b.items.prefix(2).joined(separator: "; "))"
}

struct NoMeeting: View {
  let snap: Snap?
  var body: some View {
    Text(snap?.calendar == true ? "Nothing else on the calendar today." : "Connect Google Calendar in Meetings to see what's next.")
      .font(.system(size: 12)).foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
  }
}

struct UpNextView: View {
  let e: Entry
  let family: WidgetFamily
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Header(title: "Up next", trailing: family == .systemSmall ? nil : e.after.map { "then \(clock($0.from)) \($0.title)" })
      if let m = e.next {
        if family == .systemSmall {
          Ring(m: m, now: e.date)
          Spacer(minLength: 0)
          VStack(alignment: .leading, spacing: 1) {
            Text(m.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
            Text("\(clock(m.from)) – \(clock(m.to))").font(.system(size: 11)).foregroundStyle(.secondary)
          }
          RecordButton(m: m)
        } else {
          HStack(alignment: .top, spacing: 12) {
            Ring(m: m, now: e.date)
            VStack(alignment: .leading, spacing: 1) {
              if let l = m.label { Text(l.uppercased()).font(.system(size: 9.5, weight: .semibold)).tracking(0.6).foregroundStyle(Palette.brand) }
              Text(m.title).font(.system(size: 14, weight: .semibold)).lineLimit(1)
              Text([("\(clock(m.from)) – \(clock(m.to))"), m.who].filter { !$0.isEmpty }.joined(separator: " · ")).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
              if let b = m.brief {
                Text(briefLine(b)).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(2)
                  .padding(.leading, 7).overlay(alignment: .leading) { Rectangle().fill(Palette.brand).frame(width: 2) }.padding(.top, 5)
              }
            }
          }
          Spacer(minLength: 0)
          HStack(spacing: 6) {
            Spacer()
            if let b = m.brief {
              Tap(link("meeting/\(b.id)")) {
                Text("Last notes").font(.system(size: 11.5, weight: .semibold)).padding(.horizontal, 11).padding(.vertical, 6).background(.quaternary, in: Capsule())
              }
            }
            RecordButton(m: m)
          }
        }
      } else {
        NoMeeting(snap: e.snap)
      }
    }
  }
}

/* ---------- review ---------- */

struct PRRow: View {
  let p: PR
  let now: Date
  var body: some View {
    let (a, old) = age(p.at, now)
    Tap(link("review/\(p.repo)/\(p.number)")) {
      HStack(spacing: 8) {
        Text(String(p.author.prefix(2)).uppercased()).font(.system(size: 8.5, weight: .semibold)).foregroundStyle(.white)
          .frame(width: 18, height: 18).background(Palette.people[p.author.unicodeScalars.reduce(0) { $0 + Int($1.value) } % Palette.people.count], in: Circle())
        Text("#\(p.number) \(p.title)").font(.system(size: 12, weight: .medium)).lineLimit(1)
        Spacer(minLength: 4)
        Text(p.repo.split(separator: "/").last.map(String.init) ?? p.repo).font(mono).foregroundStyle(.secondary)
          .padding(.horizontal, 5).padding(.vertical, 2).background(.quaternary, in: RoundedRectangle(cornerRadius: 4)).lineLimit(1)
        Text(a).font(mono).foregroundStyle(old ? Palette.err : .secondary).frame(minWidth: 22, alignment: .trailing)
      }.frame(height: 26)
    }
  }
}

struct NoPRs: View {
  let prs: PRs?
  var body: some View {
    Text(prs == nil ? "Open Review once to sign in with gh." : "Nothing waiting on you.").font(.system(size: 12)).foregroundStyle(.secondary)
  }
}

struct ReviewView: View {
  let e: Entry
  let family: WidgetFamily
  var body: some View {
    let prs = e.snap?.prs
    VStack(alignment: .leading, spacing: 6) {
      Header(title: "Review", trailing: family == .systemSmall || prs == nil ? nil : "\(prs!.count) waiting")
      if family == .systemSmall {
        Text("\(prs?.count ?? 0)").font(.system(size: 34, weight: .bold)).padding(.top, 2)
        Text("PRs waiting").font(.system(size: 11)).foregroundStyle(.secondary)
        Spacer(minLength: 0)
        if let p = prs?.list.first {
          let (a, old) = age(p.at, e.date)
          Text("#\(p.number) \(p.title)").font(.system(size: 11.5, weight: .medium)).lineLimit(1)
          (Text(a).foregroundColor(old ? Palette.err : nil) + Text(" · \(p.repo.split(separator: "/").last ?? "")")).font(.system(size: 11)).foregroundStyle(.secondary)
        }
      } else if let prs, !prs.list.isEmpty {
        VStack(spacing: 2) { ForEach(prs.list.prefix(4), id: \.number) { PRRow(p: $0, now: e.date) } }
        Spacer(minLength: 0)
      } else {
        NoPRs(prs: prs)
        Spacer(minLength: 0)
      }
    }
  }
}

/* ---------- usage ---------- */

/// Each account's tightest window first: that's the one that runs out.
func tightest(_ usage: [Acc]) -> [(Acc, Win)] {
  usage.compactMap { a in a.windows.min { $0.left < $1.left }.map { (a, $0) } }.sorted { $0.1.left < $1.1.left }
}

struct UsageRow: View {
  let a: Acc
  let w: Win
  let now: Date
  var name = true
  var body: some View {
    VStack(spacing: 3) {
      HStack(spacing: 8) {
        if name {
          RoundedRectangle(cornerRadius: 3).fill(Palette.agent(a.provider)).frame(width: 10, height: 10)
          (Text(a.name) + Text(" \(w.kind)").foregroundColor(.secondary)).font(.system(size: 12, weight: .medium)).lineLimit(1)
        } else {
          Text(w.kind).font(.system(size: 10.5)).foregroundStyle(.secondary).frame(width: 34, alignment: .leading)
          Bar(left: w.left)
        }
        Spacer(minLength: 4)
        Text("\(w.left)%").font(.system(size: 11, weight: .semibold, design: .monospaced)).foregroundStyle(Palette.left(w.left)).frame(width: 36, alignment: .trailing)
        Text(resetText(w.reset, now)).font(mono).foregroundStyle(.tertiary).frame(width: 74, alignment: .trailing).lineLimit(1)
      }
      if name { Bar(left: w.left).padding(.leading, 18) }
    }
  }
}

struct NoUsage: View {
  var body: some View { Text("Usage shows up after a chat or once the app reads it.").font(.system(size: 12)).foregroundStyle(.secondary) }
}

struct UsageView: View {
  let e: Entry
  let family: WidgetFamily
  var body: some View {
    let usage = e.snap?.usage ?? []
    VStack(alignment: .leading, spacing: family == .systemLarge ? 4 : 6) {
      Header(title: "Usage", trailing: family == .systemSmall ? nil : "left · resets")
      if usage.isEmpty {
        NoUsage()
      } else if family == .systemSmall, let t = tightest(usage).first {
        Text("Tightest").font(.system(size: 11)).foregroundStyle(.secondary)
        Text(t.0.name).font(.system(size: 13, weight: .semibold)).lineLimit(1)
        Text("\(t.1.left)%").font(.system(size: 30, weight: .bold)).foregroundStyle(Palette.left(t.1.left))
        Text(t.1.kind == "5h" ? "left in this 5h" : "left this \(t.1.kind)").font(.system(size: 11)).foregroundStyle(.secondary)
        Bar(left: t.1.left)
        Text("resets \(resetText(t.1.reset, e.date))").font(.system(size: 10.5)).foregroundStyle(.tertiary)
      } else if family == .systemLarge {
        ForEach(usage.prefix(5), id: \.name) { a in
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
              RoundedRectangle(cornerRadius: 3).fill(Palette.agent(a.provider)).frame(width: 10, height: 10)
              Text(a.name).font(.system(size: 12, weight: .medium)).lineLimit(1)
            }
            ForEach(a.windows, id: \.kind) { UsageRow(a: a, w: $0, now: e.date, name: false).padding(.leading, 18) }
          }.padding(.vertical, 4)
        }
      } else {
        ForEach(tightest(usage).prefix(3), id: \.0.name) { UsageRow(a: $0.0, w: $0.1, now: e.date) }
      }
      Spacer(minLength: 0)
    }
  }
}

/* ---------- today ---------- */

struct TodayView: View {
  let e: Entry
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Header(title: "Today", trailing: e.date.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated)))
      if let m = e.next {
        HStack(spacing: 12) {
          Ring(m: m, now: e.date)
          VStack(alignment: .leading, spacing: 1) {
            Text(m.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
            Text([clock(m.from), m.brief.map { "\($0.items.count) open item\($0.items.count == 1 ? "" : "s")" } ?? m.who].filter { !$0.isEmpty }.joined(separator: " · "))
              .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
          }
          Spacer(minLength: 4)
          RecordButton(m: m)
        }
      } else {
        NoMeeting(snap: e.snap).frame(height: 54)
      }
      SectionTitle(title: "Review").padding(.top, 6)
      if let prs = e.snap?.prs, !prs.list.isEmpty {
        VStack(spacing: 2) { ForEach(prs.list.prefix(4), id: \.number) { PRRow(p: $0, now: e.date) } }
      } else {
        NoPRs(prs: e.snap?.prs)
      }
      SectionTitle(title: "Usage").padding(.top, 6)
      if let usage = e.snap?.usage, !usage.isEmpty {
        ForEach(tightest(usage).prefix(3), id: \.0.name) { UsageRow(a: $0.0, w: $0.1, now: e.date) }
      } else {
        NoUsage()
      }
      Spacer(minLength: 0)
    }
  }
}

/* ---------- the widgets ---------- */

/// The views are told their size (the environment's can't be set, so they couldn't be drawn outside a widget).
struct Sized<V: View>: View {
  @Environment(\.widgetFamily) var family
  let view: (WidgetFamily) -> V
  var body: some View { view(family) }
}

func widget<V: View>(_ kind: String, _ name: String, _ about: String, _ families: [WidgetFamily], url: String, _ view: @escaping (Entry, WidgetFamily) -> V) -> some WidgetConfiguration {
  StaticConfiguration(kind: kind, provider: Provider()) { e in
    Sized { view(e, $0) }.containerBackground(.background, for: .widget).widgetURL(link(url))
  }
  .configurationDisplayName(name).description(about).supportedFamilies(families)
}

struct UpNext: Widget {
  var body: some WidgetConfiguration {
    widget("upnext", "Up next", "Your next meeting, its brief, and Record.", [.systemSmall, .systemMedium], url: "meetings") { UpNextView(e: $0, family: $1) }
  }
}
struct Review: Widget {
  var body: some WidgetConfiguration {
    widget("review", "Review", "PRs asked of you or assigned to you.", [.systemSmall, .systemMedium], url: "review") { ReviewView(e: $0, family: $1) }
  }
}
struct Usage: Widget {
  var body: some WidgetConfiguration {
    widget("usage", "Usage", "What's left on each account's limits.", [.systemSmall, .systemMedium, .systemLarge], url: "usage") { UsageView(e: $0, family: $1) }
  }
}
struct Today: Widget {
  var body: some WidgetConfiguration {
    widget("today", "Today", "Up next, PRs waiting and usage in one.", [.systemLarge], url: "meetings") { e, _ in TodayView(e: e) }
  }
}

#if !RENDER
@main
struct Widgets: WidgetBundle {
  var body: some Widget { UpNext(); Review(); Usage(); Today() }
}
#endif

/* ---------- the gallery's preview ---------- */

let sample: Snap = {
  let now = Date.now.timeIntervalSince1970 * 1000
  return Snap(
    calendar: true,
    meetings: [
      Meet(key: "a", title: "Acme weekly sync", who: "Ana, Bruno +3", start: now + 252_000, end: now + 2_052_000, label: "Acme",
           brief: Brief(id: "x", title: "Acme weekly sync", known: true, items: ["Bruno: send the API contract", "Review the rollout plan", "Share staging creds"])),
      Meet(key: "b", title: "Design crit", who: "Carla", start: now + 12_600_000, end: now + 14_400_000),
    ],
    prs: PRs(count: 5, list: [
      PR(repo: "radhark/api", title: "Rate limit the webhooks", author: "ana", number: 142, at: now - 259_200_000),
      PR(repo: "radhark/those-guys", title: "Calendar sync backoff", author: "bruno", number: 88, at: now - 172_800_000),
      PR(repo: "radhark/billing", title: "Checkout: new tax table", author: "carla", number: 311, at: now - 32_400_000),
      PR(repo: "radhark/site", title: "Docs: deploy guide", author: "dani", number: 57, at: now - 14_400_000),
    ]),
    usage: [
      Acc(provider: "claude", name: "Claude Code · work", windows: [Win(kind: "5h", left: 41, reset: now + 9_000_000), Win(kind: "week", left: 8, reset: now + 259_200_000)]),
      Acc(provider: "claude", name: "Claude Code · personal", windows: [Win(kind: "5h", left: 92, reset: now + 12_000_000), Win(kind: "week", left: 67, reset: now + 400_000_000)]),
      Acc(provider: "codex", name: "Codex", windows: [Win(kind: "5h", left: 23, reset: now + 6_000_000), Win(kind: "week", left: 55, reset: now + 180_000_000)]),
    ])
}()
