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

  // Files dragged in from outside reach the shell only: with Tauri's drop handler on, the webview never gets dragover or drop
  // (wry answers the drag itself). So the page's events are made here from the shell's, at the element under the pointer,
  // carrying real Files read from disk. `pathOf` gives a dropped File its path back, by name.
  const dropped = new Map<string, string>()
  const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
  let ready: Promise<unknown> = Promise.resolve()
  let last: Element | null = null
  let real = 0 // when the webview's own drop last came, should a platform deliver it after all: then none is made
  window.addEventListener('drop', (e) => { if (e.isTrusted && e.dataTransfer?.types.includes('Files')) real = Date.now() }, true)
  const send = (type: string, at: { x: number; y: number } | null, files: File[]) => {
    // macOS reports points, Windows pixels
    const k = platform === 'darwin' ? 1 : window.devicePixelRatio || 1
    const [clientX, clientY] = at ? [at.x / k, at.y / k] : [0, 0]
    const target = (at ? document.elementFromPoint(clientX, clientY) : last) ?? document.body
    last = type === 'dragover' ? target : null
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY })
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, items: [], dropEffect: 'copy', effectAllowed: 'all', getData: () => '', setData: () => {} } })
    target.dispatchEvent(event)
  }
  void getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === 'enter' || payload.type === 'over') return send('dragover', payload.position, [])
    if (payload.type === 'leave') return send('dragleave', null, [])
    const { paths, position } = payload
    dropped.clear()
    const name = (path: string) => path.split(/[\\/]/).pop() ?? path
    for (const path of paths) dropped.set(name(path), path)
    ready = (invoke('tg_call', { name: 'files:dropped', args: [paths] }).then(fromWire) as Promise<{ size: number; dir: boolean; data?: Uint8Array }[]>).then((infos) => {
      if (Date.now() - real < 1000) return
      send('drop', position, paths.map((path, i) => {
        const { size, dir, data } = infos[i]
        const file = new File(data ? [data as BlobPart] : [], name(path), { type: TYPES[name(path).split('.').pop()!.toLowerCase()] ?? '' })
        // a folder has no bytes to read, a file over 50 MB keeps its size so it can be turned away
        if (dir) Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.reject(new Error('a folder')) })
        else if (!data) Object.defineProperty(file, 'size', { value: size })
        return file
      }))
    }).catch((err) => console.error('drop:', err))
  })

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
    pathOf: (file: File) => ready.then(() => dropped.get(file.name) ?? ''),
    call: ((name: string, ...args: unknown[]) => invoke('tg_call', { name, args: toWire(args) }).then(fromWire, (e) => Promise.reject(e instanceof Error ? e : new Error(String(e))))) as Window['tg']['call'],
    // each `on` is its own subscription, even of the same function
    on: (cb: Listener) => {
      const own: Listener = (channel, payload) => cb(channel, payload)
      listeners.add(own)
      return () => void listeners.delete(own)
    },
  }
}
