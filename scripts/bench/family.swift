// Memory of an app and everything that works for it: its child processes plus the helpers macOS runs on its behalf
// (WKWebView's WebContent/Networking/GPU processes are not children of the app, they are "responsible"-attributed to it).
// Usage: swift family.swift <pid>   → JSON { processes: [{ pid, name, footprint, rss }], footprint, rss } (bytes)
import Darwin
import Foundation

@_silgen_name("responsibility_get_pid_responsible_for_pid") func responsiblePid(_ pid: pid_t) -> pid_t

func allPids() -> [pid_t] {
    var count = proc_listallpids(nil, 0)
    var pids = [pid_t](repeating: 0, count: Int(count) + 128)
    count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    return Array(pids.prefix(Int(count))).filter { $0 > 0 }
}

func parent(_ pid: pid_t) -> pid_t {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size ? pid_t(info.pbi_ppid) : 0
}

func name(_ pid: pid_t) -> String {
    var buffer = [CChar](repeating: 0, count: 256)
    proc_name(pid, &buffer, UInt32(buffer.count))
    return String(cString: buffer)
}

func footprint(_ pid: pid_t) -> UInt64 {
    var usage = rusage_info_v4()
    let status = withUnsafeMutablePointer(to: &usage) {
        $0.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(pid, RUSAGE_INFO_V4, $0) }
    }
    return status == 0 ? usage.ri_phys_footprint : 0
}

func resident(_ pid: pid_t) -> UInt64 {
    var info = proc_taskinfo()
    let size = Int32(MemoryLayout<proc_taskinfo>.size)
    return proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &info, size) == size ? info.pti_resident_size : 0
}

guard CommandLine.arguments.count > 1, let root = pid_t(CommandLine.arguments[1]) else {
    FileHandle.standardError.write("usage: swift family.swift <pid>\n".data(using: .utf8)!)
    exit(2)
}

func descends(_ pid: pid_t) -> Bool {
    var current = pid
    for _ in 0..<64 {
        if current == root { return true }
        if current <= 1 { return false }
        current = parent(current)
    }
    return false
}

var rows: [[String: Any]] = []
var totalFootprint: UInt64 = 0, totalResident: UInt64 = 0
for pid in allPids() where pid == root || descends(pid) || responsiblePid(pid) == root {
    let f = footprint(pid), r = resident(pid)
    rows.append(["pid": Int(pid), "name": name(pid), "footprint": f, "rss": r])
    totalFootprint += f
    totalResident += r
}
let out: [String: Any] = ["processes": rows, "footprint": totalFootprint, "rss": totalResident]
print(String(data: try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]), encoding: .utf8)!)
