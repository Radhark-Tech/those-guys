import * as pty from 'node-pty'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isWin, which, wslOf } from './platform'
import { dataDir } from './store'
import { writeHooks, typedCommands } from './shellhook'
import { conflictPort } from './portfix'
import type { WebContents } from 'electron'

interface Shell {
  proc: pty.IPty
  owner: string // the project it runs for; closing the project kills it
  cmd?: string
  buf: string // recent output, replayed when a pane re-attaches
  typed?: string // the last command typed at its prompt (shellhook.ts)
  pend: string // a hook sequence split across chunks
  line: string // the output's unfinished last line, plain text
  flagged: Map<number, number> // ports reported in use, and when: a stack trace names the port on several lines
}

const shells = new Map<string, Shell>()
const MAX_BUF = 200_000
/** PowerShell 7 when installed, else the one Windows ships. */
let pwsh: string | undefined
const winShell = () => (pwsh ??= which('pwsh.exe') ? 'pwsh.exe' : 'powershell.exe')
let hooks: { zdotdir: string; bashrc: string } | null | undefined
const hookFiles = () => {
  if (hooks === undefined)
    try {
      hooks = writeHooks(join(dataDir(), 'shell-hook'))
    } catch {
      hooks = null // a shell without the hook still works; only the free-port rerun needs it
    }
  return hooks
}
/** zsh and bash get the hook: zsh through ZDOTDIR, bash through --rcfile (so it starts interactive, not login). */
function hooked(shell: string): { env: Record<string, string>; login: string[] } {
  const h = !isWin && hookFiles()
  if (h && /(^|\/)zsh$/.test(shell)) return { env: { ZDOTDIR: h.zdotdir, TG_ZDOTDIR: h.zdotdir, TG_USER_ZDOTDIR: process.env.ZDOTDIR || homedir() }, login: ['-l'] }
  if (h && /(^|\/)bash$/.test(shell)) return { env: {}, login: ['--rcfile', h.bashrc, '-i'] }
  return { env: {}, login: ['-l'] }
}

/** Escape sequences and carriage returns out of terminal output. */
// eslint-disable-next-line no-control-regex
export const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r/g, '')

let conflictFn: ((id: string, port: number) => void) | null = null
/** Called when a shell's output says a port is taken (-1: without naming it). */
export const onConflict = (fn: typeof conflictFn) => void (conflictFn = fn)

export function createShell(wc: WebContents, owner: string, cwd: string, cmd?: string): string {
  // Unique across restarts: saved panes keep their old id, which must never match a new shell.
  const id = `pty-${randomUUID()}`
  const w = wslOf(cwd)
  const shell = w ? 'wsl.exe' : isWin ? winShell() : process.env.SHELL || '/bin/zsh'
  const hook = w ? { env: {}, login: ['-l'] } : hooked(shell)
  // A command pane runs the command inside a login shell, and stays a shell after it exits.
  // A folder inside WSL gets that Linux's own login shell (wsl.exe starts it when there's no command).
  const args = w
    ? ['-d', w.distro, '--cd', w.linux, ...(cmd ? ['--exec', 'bash', '-lc', `${cmd}; exec "\${SHELL:-bash}" -l`] : [])]
    : isWin ? ['-NoLogo', ...(cmd ? ['-NoExit', '-Command', cmd] : [])] : cmd ? ['-l', '-c', `${cmd}; exec ${[shell, ...hook.login].map(q).join(' ')}`] : hook.login
  const proc = pty.spawn(shell, args, {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    cwd: w ? homedir() : cwd,
    env: { ...process.env, TERM_PROGRAM: 'those-guys', COLORTERM: 'truecolor', ...hook.env } as Record<string, string>,
  })
  const s: Shell = { proc, owner, cmd, buf: '', pend: '', line: '', flagged: new Map() }
  shells.set(id, s)
  proc.onData((data) => {
    s.buf = (s.buf + data).slice(-MAX_BUF)
    if (data.includes('\x1b]633;') || s.pend) {
      const t = typedCommands(s.pend, data)
      s.pend = t.pend
      if (t.cmds.length) (s.typed = t.cmds.at(-1)!.trim() || s.typed, s.flagged.clear())
    }
    // each finished line is read once for "port in use"
    const lines = (s.line + plain(data)).split('\n')
    s.line = lines.pop()!.slice(-2000)
    for (const l of lines) {
      const port = conflictPort(l)
      if (port === null || Date.now() - (s.flagged.get(port) ?? 0) < 5000) continue
      s.flagged.set(port, Date.now())
      conflictFn?.(id, port)
    }
    if (!wc.isDestroyed()) wc.send('tg:event', 'pty:data', { id, data })
  })
  proc.onExit(({ exitCode }) => {
    shells.delete(id)
    if (!wc.isDestroyed()) wc.send('tg:event', 'pty:exit', { id, exitCode })
  })
  return id
}

export const writeShell = (id: string, data: string) => shells.get(id)?.proc.write(data)
export const resizeShell = (id: string, cols: number, rows: number) => {
  const ok = (n: number) => Number.isInteger(n) && n > 0 && n <= 1000
  if (ok(cols) && ok(rows)) shells.get(id)?.proc.resize(cols, rows)
}
export const bufferOf = (id: string) => shells.get(id)?.buf ?? ''
export const alive = (id: string) => shells.has(id)
const q = (a: string) => (/^[\w./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)

/** The app's shells: their process ids (for telling which ports they started), projects and last command. */
export const shellList = () => [...shells].map(([id, s]) => ({ id, pid: s.proc.pid, owner: s.owner, cmd: s.typed ?? s.cmd }))
/** What the shell is doing: at its prompt, running something typed there, or still running its pane's command. */
export function shellState(id: string): 'idle' | 'job' | 'cmd' | null {
  const s = shells.get(id)
  if (!s) return null
  const fg = s.proc.process
  if (fg && !SHELL.test(fg)) return 'job'
  if (!s.cmd || isWin) return 'idle'
  try {
    return / -c /.test(execFileSync('ps', ['-o', 'args=', '-p', String(s.proc.pid)], { encoding: 'utf8' })) ? 'cmd' : 'idle'
  } catch {
    return 'idle'
  }
}
/** Forget the ports this shell reported, so a rerun that hits the same one is reported again. */
export const clearFlags = (id: string) => shells.get(id)?.flagged.clear()

export function killShell(id: string): void {
  const s = shells.get(id)
  if (!s) return
  try {
    // Kill the whole process group so `make dev` children die with it.
    process.kill(-s.proc.pid, 'SIGHUP')
  } catch {
    s.proc.kill()
  }
  shells.delete(id)
}

const SHELL = /(^|\/)-?(zsh|bash|fish|sh)$/
/** Shells with something running, not just a prompt: a command pane still in its `sh -c <cmd>` phase, or a foreground job. */
export const busyShells = () =>
  // ponytail: Windows' pty only reports the shell itself, so running servers aren't flagged at quit
  isWin ? [] : [...shells.values()].flatMap((s) => {
    const fg = s.proc.process
    if (fg && !SHELL.test(fg)) return [s.cmd ?? fg] // a job typed at the prompt (job control makes it the foreground)
    if (!s.cmd) return []
    try {
      // `-c` runs the command without job control, so the foreground stays the shell; its args still show `-c` until the command ends
      return / -c /.test(execFileSync('ps', ['-o', 'args=', '-p', String(s.proc.pid)], { encoding: 'utf8' })) ? [s.cmd] : []
    } catch {
      return []
    }
  })

/** Quit: hang up every shell, then SIGKILL any process group that ignored it (servers that trap SIGHUP). */
export async function killAll() {
  const pgids = [...shells.values()].map((s) => s.proc.pid)
  ;[...shells.keys()].forEach(killShell)
  await new Promise((r) => setTimeout(r, 400))
  for (const g of pgids)
    try {
      process.kill(-g, 'SIGKILL')
    } catch {} // already gone
}
export const killOwnedBy = (owner: string) => [...shells].forEach(([id, s]) => s.owner === owner && killShell(id))

/** Last lines of a shell, ANSI stripped, for sending to a chat. */
export const tailOf = (id: string, lines = 40) => plain(bufferOf(id)).split('\n').slice(-lines).join('\n')
