// `window.tg`, the page's whole line to the rest of the app: call a `tg:` handler, hear `tg:event`, the OS, the UI
// language, and a dropped file's path. Behind it are the Rust shell (src-tauri) and the sidecar. Installed before any other
// module of the page loads (see ../boot.ts), because they read it as they load.
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { fromWire, toWire } from '../../shared/wire'

type Listener = (channel: string, payload: unknown) => void

export async function installBridge() {
  const { platform, lang } = await invoke<{ platform: string; lang: string }>('tg_boot')
  const listeners = new Set<Listener>()
  // only this window's: Tauri's default target (Any) also hears what main sends the other window (the quick bar), twice over
  await listen<[string, unknown]>('tg:event', ({ payload }) => {
    const [channel, data] = payload
    const value = fromWire(data)
    // each on its own, as ipcRenderer.on listeners were: one that throws does not starve the rest
    listeners.forEach((fn) => {
      try {
        fn(channel, value)
      } catch (err) {
        console.error(`tg.on ${channel}:`, err)
      }
    })
  }, { target: { kind: 'WebviewWindow', label: getCurrentWebview().label } })

  // A dropped file arrives as a path in the shell's own drop event; the page's File has only a name. Match them by name.
  // That event usually lands after the page's drop, so a drop waits for it (briefly: a drop from another page has none).
  const dropped = new Map<string, string>()
  let landed = false
  let arrive = () => {}
  let next = Promise.resolve()
  void getCurrentWebview().onDragDropEvent((event) => {
    if (event.payload.type !== 'drop') return
    dropped.clear()
    for (const path of event.payload.paths) dropped.set(path.split(/[\\/]/).pop() ?? path, path)
    landed = true
    arrive()
  })
  window.addEventListener('drop', () => {
    next = landed ? Promise.resolve() : new Promise((r) => ((arrive = r), setTimeout(r, 500)))
    landed = false
  }, true)

  // WebView2 serves the shell's `tg-asset://` scheme only as http://tg-asset.localhost/ (a `tg-asset://` image is a broken one), so point the page's there.
  if (platform === 'win32') {
    const rewrite = (value: unknown) => (typeof value === 'string' && value.startsWith('tg-asset://') ? value.replace('tg-asset://', 'http://tg-asset.localhost/') : value)
    const setAttribute = Element.prototype.setAttribute
    Element.prototype.setAttribute = function (name: string, value: string) {
      return setAttribute.call(this, name, (name === 'src' || name === 'href' ? rewrite(value) : value) as string)
    }
    const source = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')
    if (source?.set) Object.defineProperty(HTMLImageElement.prototype, 'src', { ...source, set(value: string) { source.set!.call(this, rewrite(value)) } })
    const nativeFetch = window.fetch.bind(window)
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => nativeFetch(typeof input === 'string' || input instanceof URL ? (rewrite(String(input)) as string) : input, init)) as typeof fetch
  }

  // Links the page opens go to the real browser, never into the app's window.
  window.open = (url?: string | URL) => {
    if (url) void invoke('open_external', { url: String(url) }).catch(() => {})
    return null
  }

  // The page's own warnings, errors and crashes go to the app's debug log, which a webview has no console window for.
  const text = (p: unknown) => {
    try {
      return JSON.stringify(p)
    } catch {
      return String(p) // circular, BigInt
    }
  }
  // WebKit's stack has no message line (Chromium's starts with one): the log would say where, not what
  const errorText = (e: Error) => (e.stack?.includes(e.message) ? e.stack : `${e.name}: ${e.message}${e.stack ? `\n${e.stack}` : ''}`)
  const toLog = (level: string, ...parts: unknown[]) => void invoke('tg_call', { name: 'log:renderer', args: [level, parts.map((p) => (p instanceof Error ? errorText(p) : typeof p === 'string' ? p : text(p))).join(' ')] }).catch(() => {})
  for (const level of ['warn', 'error'] as const) {
    const original = console[level].bind(console)
    console[level] = (...parts: unknown[]) => (original(...parts), toLog(level, ...parts))
  }
  window.addEventListener('error', (e) => toLog('error', e.message, `${e.filename}:${e.lineno}`))
  window.addEventListener('unhandledrejection', (e) => toLog('error', 'unhandled rejection', e.reason))

  window.tg = {
    platform,
    lang: lang as Window['tg']['lang'],
    pathOf: (file: File) => next.then(() => dropped.get(file.name) ?? ''),
    call: ((name: string, ...args: unknown[]) => invoke('tg_call', { name, args: toWire(args) }).then(fromWire, (e) => Promise.reject(e instanceof Error ? e : new Error(String(e))))) as Window['tg']['call'],
    // each `on` is its own subscription, even of the same function
    on: (cb: Listener) => {
      const own: Listener = (channel, payload) => cb(channel, payload)
      listeners.add(own)
      return () => void listeners.delete(own)
    },
  }
}
