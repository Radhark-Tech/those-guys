import { EventEmitter } from 'node:events'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { host, onNotice, tell } from '../rpc'

export { type Rectangle } from './window'
import type { Rectangle } from './window'

// ---- dialogs, the browser, the file manager ------------------------------------------------------------------------

type Win = { id: number } | undefined | null
const split = <T extends object>(a: Win | T, b?: T): [number | undefined, T] =>
  b !== undefined || (a && 'id' in (a as object) && typeof (a as any).id === 'number' && !('type' in (a as object)) && !('properties' in (a as object))) ? [(a as any)?.id, (b ?? {}) as T] : [undefined, (a ?? {}) as T]

export const dialog = {
  /** `showOpenDialog(window?, options)`: folders or files. */
  showOpenDialog: (a: any, b?: any): Promise<{ canceled: boolean; filePaths: string[] }> => { const [window, options] = split(a, b); return host('dialog.open', { window, options }) },
  /** `showMessageBox(window?, options)`: `response` is the index of the button. */
  showMessageBox: (a: any, b?: any): Promise<{ response: number }> => { const [window, options] = split(a, b); return host('dialog.message', { window, options }) },
}

export const shell = {
  openExternal: (url: string) => host<void>('shell.openExternal', { url }),
  openPath: (path: string) => host<string>('shell.openPath', { path }),
  showItemInFolder: (path: string) => void tell('shell.showItemInFolder', { path }),
  trashItem: (path: string) => host<void>('shell.trashItem', { path }),
}

export const clipboard = {
  writeText: (text: string) => void tell('clipboard.writeText', { text }),
  /** A PNG. */
  writeImage: (png: Buffer) => void tell('clipboard.writeImage', { png: png.toString('base64') }),
}

// ---- notifications ------------------------------------------------------------------------------------------------

let nextNotification = 1
const notifications = new Map<number, Notification>()
export class Notification extends EventEmitter {
  private id = nextNotification++
  constructor(private options: { title: string; body?: string; silent?: boolean }) { super() }
  static isSupported() { return true }
  show() { notifications.set(this.id, this); tell('notify.show', { id: this.id, ...this.options }) }
  close() { notifications.delete(this.id); tell('notify.close', { id: this.id }) }
}
onNotice('notify.click', ({ id }: { id: number }) => { const n = notifications.get(id); if (n) { n.emit('click'); notifications.delete(id) } })

// ---- images -------------------------------------------------------------------------------------------------------

/** Pictures are converted by the shell (it has an image library; the sidecar has none). */
export const nativeImage = {
  createFromPath: (path: string) => ({ toPNG: async (): Promise<Buffer> => Buffer.from(await host<string>('image.convert', { path, format: 'png' }), 'base64') }),
  createFromBuffer: (buf: Buffer) => ({ toJPEG: async (quality: number): Promise<Buffer> => Buffer.from(await host<string>('image.convert', { data: buf.toString('base64'), format: 'jpeg', quality }), 'base64') }),
}

// ---- power, theme, permissions, displays ---------------------------------------------------------------------------

let nextBlock = 1
export const powerSaveBlocker = {
  start: (kind: string) => { const id = nextBlock++; tell('power.block', { id, kind }); return id },
  stop: (id: number) => void tell('power.unblock', { id }),
}

/** There is no wake event off the shell's side: a timer that was away for long was asleep. */
export const powerMonitor = (() => {
  const monitor = new EventEmitter()
  let last = Date.now()
  setInterval(() => {
    const now = Date.now()
    if (now - last > 30_000) monitor.emit('resume')
    last = now
  }, 5_000).unref()
  return monitor
})()

class Theme extends EventEmitter { shouldUseDarkColors = process.env.TG_DARK === '1' }
export const nativeTheme = new Theme()
onNotice('theme.updated', ({ dark }: { dark: boolean }) => { nativeTheme.shouldUseDarkColors = dark; nativeTheme.emit('updated') })

type Access = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown'
const access: Record<string, Access> = { screen: 'unknown', microphone: 'unknown' }
const refreshAccess = () => host<Record<string, Access>>('perm.get').then((s) => Object.assign(access, s)).catch(() => {})
if (process.platform === 'darwin') { void refreshAccess(); setInterval(() => void refreshAccess(), 10_000).unref() }
export const systemPreferences = {
  /** The last answer the shell gave (kept fresh every few seconds): the callers are synchronous. */
  getMediaAccessStatus: (kind: 'screen' | 'microphone'): Access => access[kind] ?? 'unknown',
  askForMediaAccess: async (kind: 'microphone') => { const ok = await host<boolean>('perm.ask', { kind }); void refreshAccess(); return ok },
}
export const desktopCapturer = { getSources: async (_: object) => { await host('perm.ask', { kind: 'screen' }); void refreshAccess(); return [] } }

export interface Display { bounds: Rectangle; workArea: Rectangle }
let displays: Display[] = JSON.parse(process.env.TG_DISPLAYS ?? '[]')
onNotice('displays', (list: Display[]) => { displays = list })
const inside = (r: Rectangle, p: { x: number; y: number }) => p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height
const fallback: Display = { bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
export const screen = {
  getAllDisplays: () => (displays.length ? displays : [fallback]),
  getPrimaryDisplay: () => displays[0] ?? fallback,
  getDisplayNearestPoint: (p: { x: number; y: number }) => displays.find((d) => inside(d.bounds, p)) ?? displays[0] ?? fallback,
  /** Where the pointer is now: asked, not cached. */
  getCursorScreenPoint: () => host<{ x: number; y: number }>('screen.cursor'),
}

// ---- secrets ------------------------------------------------------------------------------------------------------

/**
 * Tokens kept on disk are sealed with a key that lives in the system keychain (the shell reads it before the app is
 * ready). Not Electron's safeStorage format: a token saved by the old app is read as unreadable, and the person signs in again.
 */
let key: Buffer | null = null
const loadKey = async () => { key = Buffer.from(await host<string>('secret.key'), 'base64') }
/**
 * The first read of the keychain may wait on a prompt (an unsigned build is asked about each time): the app starts without
 * the key after a few seconds, and keeps asking in the background. Until it arrives, tokens read as not available.
 */
export const initSecrets = async () => {
  const again = () => void loadKey().catch(() => setTimeout(again, 15_000).unref())
  await Promise.race([loadKey(), new Promise((ok) => setTimeout(ok, 4_000))]).catch(again)
  if (!key) again()
}
export const safeStorage = {
  isEncryptionAvailable: () => key !== null,
  encryptString: (text: string): Buffer => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key!, iv)
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  },
  decryptString: (data: Buffer): string => {
    const decipher = createDecipheriv('aes-256-gcm', key!, data.subarray(0, 12))
    decipher.setAuthTag(data.subarray(12, 28))
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
  },
}

// ---- the asset protocol -------------------------------------------------------------------------------------------

export const net = { fetch: (url: string) => fetch(url) }
let assetHandler: ((req: { url: string }) => Response | Promise<Response>) | null = null
export const protocol = {
  registerSchemesAsPrivileged: (_: unknown) => {},
  handle: (_scheme: string, fn: (req: { url: string }) => Response | Promise<Response>) => { assetHandler = fn },
}
/** The shell asks for a `tg-asset://` URL; the answer is the file or a 404. */
export async function asset(url: string): Promise<{ status: number; type: string; body: string }> {
  if (!assetHandler) return { status: 404, type: 'text/plain', body: '' }
  try {
    const res = await assetHandler({ url })
    // bun reads a file: URL lazily, so a missing file shows up here, not in `fetch`
    return { status: res.status, type: res.headers.get('content-type') ?? 'application/octet-stream', body: Buffer.from(await res.arrayBuffer()).toString('base64') }
  } catch {
    return { status: 404, type: 'text/plain', body: '' }
  }
}
