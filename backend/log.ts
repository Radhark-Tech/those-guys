// Debug log for beta testers: a background-written trail of what the user did and what broke,
// at ~/Library/Logs/those-guys/debug.log (Help → Reveal Debug Log).
import { app } from '../sidecar/host'
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import { release, totalmem } from 'node:os'

const MAX = 5 * 1024 * 1024 // ponytail: one rotated file (debug.old.log), checked at launch only
let out: WriteStream | null = null

export const logFile = () => join(app.path('logs'), 'debug.log')

export function startLog(): void {
  const file = logFile()
  mkdirSync(app.path('logs'), { recursive: true })
  if (existsSync(file) && statSync(file).size > MAX) renameSync(file, file.replace(/\.log$/, '.old.log'))
  out = createWriteStream(file, { flags: 'a' })
  out.on('error', () => (out = null)) // a full disk must not take the app down
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions()
  log('app', `start v${app.version} tauri shell, bun ${process.versions.bun} ${process.platform} ${release()} ${process.arch}, ${Math.round(totalmem() / 2 ** 30)}GB, ${locale} ${timeZone}`)
  process.on('uncaughtException', (e) => log('crash', e.stack ?? String(e)))
  process.on('unhandledRejection', (e) => log('crash', e instanceof Error ? (e.stack ?? e.message) : String(e)))
}

export function log(tag: string, msg: string): void {
  out?.write(`${new Date().toISOString()} [${tag}] ${msg}\n`)
}

/** Enough of an argument to follow the steps, without chat text, file contents or keystrokes. */
export function brief(a: unknown): string {
  if (typeof a === 'string') return a.length > 80 ? `<${a.length} chars>` : JSON.stringify(a)
  if (a instanceof Uint8Array) return `<${a.length} bytes>`
  if (Array.isArray(a)) return `[${a.length}]`
  if (a && typeof a === 'object') return `{${Object.keys(a).join(',')}}`
  return String(a)
}
