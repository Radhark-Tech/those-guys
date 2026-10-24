// `window.tg` for a browser: the page is served by the running app (src-tauri/src/web.rs) through HostApp, so a call is a POST
// and the shell's events arrive as server-sent events. Every address is relative to the page, which lives under a prefix
// HostApp chooses (`/__hostapp/web/those-guys/`), never at the root. What only a desktop window has (a dropped file's path,
// the native caption) is simply absent here.
import { fromWire, toWire } from '../../shared/wire'

type Listener = (channel: string, payload: unknown) => void

/** `tg-asset://host/path` is the shell's own scheme; a browser reaches the same files through the page's `__tg/asset/`. */
export const webAsset = (url: string) => url.replace(/^tg-asset:\/\//, '__tg/asset/')

async function asJson(response: Response) {
  const body = (await response.json().catch(() => ({}))) as { result?: unknown; error?: string; platform?: string; lang?: string }
  if (!response.ok) throw new Error(body.error ?? `O Those guys respondeu ${response.status}.`)
  return body
}

export async function installBridge() {
  const boot = await asJson(await fetch('__tg/boot'))
  const listeners = new Set<Listener>()
  const hear = new EventSource('__tg/events')
  hear.onmessage = ({ data }) => {
    try {
      const [channel, payload] = JSON.parse(data) as [string, unknown]
      const value = fromWire(payload) // bytes come as `{ $bytes }`, as in the window (bridge/tauri.ts)
      listeners.forEach((fn) => fn(channel, value))
    } catch { /* not an event of the app */ }
  }
  // Fell behind (a phone asleep for a while): the state it holds is stale, so start over.
  hear.addEventListener('resync', () => window.location.reload())

  const call = async (name: string, ...args: unknown[]) => {
    // the same `tg_call` as the window: bytes cross as `{ $bytes }` both ways (a Uint8Array would stringify as {"0":…})
    const response = await fetch('__tg/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args: toWire(args) }) })
    return fromWire((await asJson(response)).result)
  }

  // The page's own warnings and errors go to the app's debug log, as they do in the window.
  // Safari's stack has no message line (Chromium's starts with one)
  const errorText = (e: Error) => (e.stack?.includes(e.message) ? e.stack : `${e.name}: ${e.message}${e.stack ? `\n${e.stack}` : ''}`)
  const toLog = (level: string, ...parts: unknown[]) => void call('log:renderer', level, parts.map((p) => (p instanceof Error ? errorText(p) : typeof p === 'string' ? p : JSON.stringify(p))).join(' ')).catch(() => {})
  for (const level of ['warn', 'error'] as const) {
    const original = console[level].bind(console)
    console[level] = (...parts: unknown[]) => (original(...parts), toLog(level, ...parts))
  }

  // Images the app shows come from its `tg-asset://` scheme; a browser has no such scheme, so point them at the page's route.
  const rewrite = (value: unknown) => (typeof value === 'string' && value.startsWith('tg-asset://') ? webAsset(value) : value)
  const setAttribute = Element.prototype.setAttribute
  Element.prototype.setAttribute = function (name: string, value: string) {
    return setAttribute.call(this, name, (name === 'src' || name === 'href' ? rewrite(value) : value) as string)
  }
  const source = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')
  if (source?.set) Object.defineProperty(HTMLImageElement.prototype, 'src', { ...source, set(value: string) { source.set!.call(this, rewrite(value)) } })
  const nativeFetch = window.fetch.bind(window)
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => nativeFetch(typeof input === 'string' || input instanceof URL ? (rewrite(String(input)) as string) : input, init)) as typeof fetch

  window.tg = {
    platform: boot.platform ?? 'darwin',
    lang: (boot.lang ?? 'en') as Window['tg']['lang'],
    pathOf: async () => '',
    call: call as Window['tg']['call'],
    on: (cb: Listener) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  }
}
