import * as pty from 'node-pty'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { isWin, which, wslOf } from './platform'
import type { WebContents } from 'electron'

interface Shell {
  proc: pty.IPty
  owner: string // the project it runs for; closing the project kills it
  cmd?: string
  buf: string // recent output, replayed when a pane re-attaches
}

const shells = new Map<string, Shell>()
const MAX_BUF = 200_000
/** PowerShell 7 when installed, else the one Windows ships. */
let pwsh: string | undefined
const winShell = () => (pwsh ??= which('pwsh.exe') ? 'pwsh.exe' : 'powershell.exe')

export function createShell(wc: WebContents, owner: string, cwd: string, cmd?: string): string {
  // Unique across restarts: saved panes keep their old id, which must never match a new shell.
  const id = `pty-${randomUUID()}`
  const w = wslOf(cwd)
  const shell = w ? 'wsl.exe' : isWin ? winShell() : process.env.SHELL || '/bin/zsh'
  // A command pane runs the command inside a login shell, and stays a shell after it exits.
  // A folder inside WSL gets that Linux's own login shell (wsl.exe starts it when there's no command).
  const args = w
    ? ['-d', w.distro, '--cd', w.linux, ...(cmd ? ['--exec', 'bash', '-lc', `${cmd}; exec "\${SHELL:-bash}" -l`] : [])]
    : isWin ? ['-NoLogo', ...(cmd ? ['-NoExit', '-Command', cmd] : [])] : cmd ? ['-l', '-c', `${cmd}; exec ${shell} -l`] : ['-l']
  const proc = pty.spawn(shell, args, {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    cwd: w ? homedir() : cwd,
    env: { ...process.env, TERM_PROGRAM: 'those-guys', COLORTERM: 'truecolor' } as Record<string, string>,
  })
  const s: Shell = { proc, owner, cmd, buf: '' }
  shells.set(id, s)
  proc.onData((data) => {
    s.buf = (s.buf + data).slice(-MAX_BUF)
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
export function tailOf(id: string, lines = 40): string {
  // eslint-disable-next-line no-control-regex
  const plain = bufferOf(id).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r/g, '')
  return plain.split('\n').slice(-lines).join('\n')
}
