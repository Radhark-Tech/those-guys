// What only the OS can give, asked of the shell (src-tauri) over `../rpc`: dialogs, the desktop, the clipboard,
// notifications, pictures, power, permissions, screens, secrets and the asset protocol.
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { host, onNotice, tell } from '../rpc'
import type { Rectangle } from './window'

// ---- dialogs ------------------------------------------------------------------------------------------------------

export const dialog = {
  /** A folder the person picks, or null. */
  folder: async (options: { title?: string; start?: string }): Promise<string | null> => {
    const r = await host<{ canceled: boolean; filePaths: string[] }>('dialog.open', { options: { properties: ['openDirectory', 'createDirectory'], defaultPath: options.start, message: options.title } })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  },
  /** Files the person picks (not folders), or none. */
  files: async (options: { title?: string; start?: string }): Promise<string[]> => {
    const r = await host<{ canceled: boolean; filePaths: string[] }>('dialog.open', { options: { properties: ['openFile', 'multiSelections'], defaultPath: options.start, message: options.title } })
    return r.canceled ? [] : r.filePaths
  },
  /** A question with buttons; the index of the one pressed. (The system's dialog takes up to three.) */
  ask: async (options: { kind?: 'info' | 'warning' | 'error'; title: string; detail?: string; buttons?: string[]; cancel?: number }): Promise<number> => {
    const buttons = options.buttons ?? ['OK']
    const r = await host<{ response: number }>('dialog.message', { options: { type: options.kind ?? 'info', message: options.title, detail: options.detail ?? '', buttons, cancelId: options.cancel ?? buttons.length - 1 } })
    return r.response
  },
}

// ---- the desktop ----------------------------------------------------------------------------------------------------

export const desktop = {
  /** A web link, or a page of the system's settings, in the browser or the settings app. */
  open: (url: string) => host<void>('shell.openExternal', { url }),
  openPath: (path: string) => host<string>('shell.openPath', { path }),
  /** Shows the file in Finder or Explorer. */
  reveal: (path: string) => void tell('shell.showItemInFolder', { path }),
  /** To the trash, not deleted. */
  trash: (path: string) => host<void>('shell.trashItem', { path }),
}

export const clipboard = {
  text: (text: string) => void tell('clipboard.writeText', { text }),
  /** A PNG. */
  image: (png: Buffer) => void tell('clipboard.writeImage', { png: png.toString('base64') }),
}

// ---- notifications --------------------------------------------------------------------------------------------------

let nextNotification = 1
const clicks = new Map<number, () => void>()
/** A system notification; `onClick` runs if it is clicked. */
export function notify(options: { title: string; body?: string; silent?: boolean }, onClick?: () => void) {
  const id = nextNotification++
  if (onClick) clicks.set(id, onClick)
  tell('notify.show', { id, ...options })
}
onNotice('notify.click', ({ id }: { id: number }) => { clicks.get(id)?.(); clicks.delete(id) })

// ---- pictures -------------------------------------------------------------------------------------------------------

/** Pictures are converted by the shell, which has an image library. */
export const image = {
  /** Any picture on disk, as a PNG. */
  png: async (path: string) => Buffer.from(await host<string>('image.convert', { path, format: 'png' }), 'base64'),
  /** A PNG as a JPEG of the given quality (1–100). */
  jpeg: async (png: Buffer, quality: number) => Buffer.from(await host<string>('image.convert', { data: png.toString('base64'), format: 'jpeg', quality }), 'base64'),
}

// ---- power, permissions, screens -------------------------------------------------------------------------------------

let nextBlock = 1
const resumes = new Set<() => void>()
let last = Date.now()
// there is no wake event: a timer that was away for long was asleep
setInterval(() => {
  const now = Date.now()
  if (now - last > 30_000) resumes.forEach((fn) => fn())
  last = now
}, 5_000).unref()

export const power = {
  /** No idle sleep, no App Nap; returns what lets go. */
  keepAwake: () => {
    const id = nextBlock++
    tell('power.block', { id })
    return () => void tell('power.unblock', { id })
  },
  onResume: (fn: () => void) => void resumes.add(fn),
}

type Access = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown'
const access: Record<string, Access> = { screen: 'unknown', microphone: 'unknown' }
const refreshAccess = () => host<Record<string, Access>>('perm.get').then((s) => Object.assign(access, s)).catch(() => {})
if (process.platform === 'darwin') { void refreshAccess(); setInterval(() => void refreshAccess(), 10_000).unref() }
export const permissions = {
  /** The last answer the shell gave (kept fresh every few seconds): the callers are synchronous. */
  status: (kind: 'screen' | 'microphone'): Access => access[kind] ?? 'unknown',
  /** Asks once; the app then shows in the system's list, where the person turns it on. */
  ask: async (kind: 'screen' | 'microphone') => { const ok = await host<boolean>('perm.ask', { kind }); await refreshAccess(); return ok },
}

export interface Display { bounds: Rectangle; workArea: Rectangle }
let displays: Display[] = JSON.parse(process.env.TG_DISPLAYS ?? '[]')
onNotice('displays', (list: Display[]) => { displays = list })
/** How far `p` is from `r` (0 inside), squared. */
const away = (r: Rectangle, p: { x: number; y: number }) => Math.max(r.x - p.x, 0, p.x - (r.x + r.width - 1)) ** 2 + Math.max(r.y - p.y, 0, p.y - (r.y + r.height - 1)) ** 2
const fallback: Display = { bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
export const screens = {
  all: () => (displays.length ? displays : [fallback]),
  primary: () => displays[0] ?? fallback,
  /** The screen the point is on, else the closest one (as Electron's getDisplayNearestPoint). */
  nearest: (p: { x: number; y: number }) => displays.reduce<Display | undefined>((a, d) => (!a || away(d.bounds, p) < away(a.bounds, p) ? d : a), undefined) ?? fallback,
  /** Where the pointer is now: asked, not remembered. */
  cursor: () => host<{ x: number; y: number }>('screen.cursor'),
}

// ---- secrets --------------------------------------------------------------------------------------------------------

/**
 * Tokens kept on disk are sealed (AES-256-GCM) with a key that lives in the system keychain. The keychain is asked the
 * first time a token is sealed or read, never at start: someone who does not use Slack or Calendar is never asked, and a
 * prompt that is declined fails that one use, which tries again the next time.
 */
let key: Buffer | null = null
let loading: Promise<Buffer> | null = null
const keyOf = (): Promise<Buffer> =>
  key ? Promise.resolve(key) : (loading ??= host<string>('secret.key').then(
    (k) => (key = Buffer.from(k, 'base64')),
    (error) => { loading = null; throw error },
  ))

const run = promisify(execFile)
// Async: the keychain may ask the person first, and a sync call would stop the whole sidecar until they answer.
const legacySafeStorage = async (sealed: string): Promise<string | null> => {
  if (process.platform !== 'darwin') return null
  const data = Buffer.from(sealed, 'base64')
  if (data.subarray(0, 3).toString() !== 'v10') return null
  // Electron named its key after package.json `name`: "those-guys Safe Storage"
  for (const service of ['those-guys Safe Storage', 'Those guys Safe Storage', 'Electron Safe Storage', 'Chromium Safe Storage']) {
    try {
      const password = (await run('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], { encoding: 'utf8' })).stdout.trim()
      if (!password) continue
      const cipherKey = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
      const decipher = createDecipheriv('aes-128-cbc', cipherKey, Buffer.alloc(16, 0x20))
      return Buffer.concat([decipher.update(data.subarray(3)), decipher.final()]).toString('utf8')
    } catch {}
  }
  return null
}

const legacy = (sealed: string) => Buffer.from(sealed, 'base64').subarray(0, 3).toString() === 'v10'
export const secrets = {
  isLegacy: legacy,
  /** Whether the keychain answers (in `ms`), for a message that says why signing in cannot go on. */
  available: (ms = 60_000) => Promise.race([keyOf().then(() => true, () => false), new Promise<boolean>((ok) => setTimeout(() => ok(false), ms).unref())]),
  seal: async (text: string): Promise<string> => {
    const k = await keyOf()
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', k, iv)
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
  },
  unseal: async (sealed: string): Promise<string> => {
    try {
      const k = await keyOf()
      const data = Buffer.from(sealed, 'base64')
      const decipher = createDecipheriv('aes-256-gcm', k, data.subarray(0, 12), { authTagLength: 16 })
      decipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
    } catch (error) {
      const migrated = await legacySafeStorage(sealed)
      if (migrated != null) return migrated
      if (legacy(sealed)) throw new Error('This sign-in was saved by an older version and could not be migrated. Connect again.')
      throw error
    }
  },
}

// ---- the asset protocol -----------------------------------------------------------------------------------------------

let assetHandler: ((url: URL) => Response | Promise<Response>) | null = null
export const assets = {
  /** `tg-asset://<kind>/<path>`: read-only files the page shows. The handler answers each request with a Response. */
  serve: (fn: (url: URL) => Response | Promise<Response>) => void (assetHandler = fn),
}
/** The shell asks for a `tg-asset://` URL; the answer is the file or a 404. */
export async function asset(url: string): Promise<{ status: number; type: string; body: string }> {
  if (!assetHandler) return { status: 404, type: 'text/plain', body: '' }
  try {
    const res = await assetHandler(new URL(url))
    // bun reads a file: URL lazily, so a missing file shows up here, not in `fetch`
    return { status: res.status, type: res.headers.get('content-type') ?? 'application/octet-stream', body: Buffer.from(await res.arrayBuffer()).toString('base64') }
  } catch {
    return { status: 404, type: 'text/plain', body: '' }
  }
}
