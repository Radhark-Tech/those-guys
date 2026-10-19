// The app's own side of the widgets, loaded into it by src-tauri/src/native.rs: WidgetKit only takes these calls from
// the process of the app the widgets belong to.
import Foundation
import WidgetKit

@_cdecl("tg_widgets_reload")
public func reload() -> Int32 {
  WidgetCenter.shared.reloadAllTimelines()
  return 0
}

/// How many of the app's widgets are on screen; -1 when WidgetKit didn't say within 3s.
@_cdecl("tg_widgets_installed")
public func installed() -> Int32 {
  let done = DispatchSemaphore(value: 0)
  var n: Int32 = -1
  WidgetCenter.shared.getCurrentConfigurations { result in
    if case .success(let list) = result { n = Int32(list.count) }
    done.signal()
  }
  _ = done.wait(timeout: .now() + 3)
  return n
}
