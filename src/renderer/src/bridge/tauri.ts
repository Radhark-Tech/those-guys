// `window.tg`, the page's whole line to the rest of the app: call a `tg:` handler, hear `tg:event`, the OS, the UI
// language, and a dropped file's path. It was Electron's preload; now it is the Rust shell (src-tauri) and, behind it,
// the sidecar. Installed before any other module of the page loads (see ../boot.ts), because they read it as they load.
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'

type Listener = (channel: string, payload: unknown) => void

export async function installBridge() {
  const { platform, lang } = await invoke<{ platform: string; lang: string }>('tg_boot')
  const listeners = new Set<Listener>()
  await listen<[string, unknown]>('tg:event', ({ payload }) => {
    const [channel, data] = payload
    listeners.forEach((fn) => fn(channel, data))
  })

  // A dropped file arrives as a path in the shell's own drop event; the page's File has only a name. Match them by name.
  const dropped = new Map<string, string>()
  void getCurrentWebview().onDragDropEvent((event) => {
    if (event.payload.type !== 'drop') return
    dropped.clear()
    for (const path of event.payload.paths) dropped.set(path.split(/[\\/]/).pop() ?? path, path)
  })

  // Links the page opens go to the real browser, never into the app's window.
  window.open = (url?: string | URL) => {
    if (url) void invoke('open_external', { url: String(url) }).catch(() => {})
    return null
  }

  window.tg = {
    platform,
    lang: lang as Window['tg']['lang'],
    pathOf: (file: File) => dropped.get(file.name) ?? '',
    call: ((name: string, ...args: unknown[]) => invoke('tg_call', { name, args })) as Window['tg']['call'],
    on: (cb: Listener) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  }
}
