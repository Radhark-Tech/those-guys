// Shells for the panes. The PTYs live in the Rust shell (portable-pty): node-pty's addon does not deliver data on bun.
// Output goes from the shell straight to the window that owns the shell (`pty:data`, `pty:exit` on `tg:event`); this
// side keeps what it needs to answer synchronously, which shells are alive.
import { homedir } from 'node:os'
import { host, onNotice } from '../sidecar/rpc'
import { isWin, which, wslOf } from './platform'
import type { Page } from '../sidecar/host'

const live = new Map<string, string>() // shell id → the project it runs for; closing the project kills it
/** PowerShell 7 when installed, else the one Windows ships. */
let pwsh: string | undefined
const winShell = () => (pwsh ??= which('pwsh.exe') ? 'pwsh.exe' : 'powershell.exe')

// a shell that dies at once says so before pty.create answers: kept here until it does
const early = new Set<string>()
let creating = 0
onNotice('pty.exit', ({ id }: { id: string }) => void (!live.delete(id) && creating && early.add(id)))
// made by the shell itself (the page's pty:create goes straight to it)
onNotice('pty.created', ({ id, owner }: { id: string; owner: string }) => void (!early.delete(id) && live.set(id, owner)))

const queues = new Map<string, Promise<unknown>>()
/** One shell's writes, resizes and kill go in the order made, each after the last is done: the shell runs requests concurrently. */
function inOrder(id: string, method: string, params: object) {
  const prev = queues.get(id)
  const next = (prev ? prev.then(() => host(method, params)) : host(method, params)).catch(() => {})
  queues.set(id, next)
  void next.then(() => queues.get(id) === next && queues.delete(id))
}

export async function createShell(wc: Page, owner: string, cwd: string, cmd?: string): Promise<string> {
  const w = wslOf(cwd)
  const shell = w ? 'wsl.exe' : isWin ? winShell() : process.env.SHELL || '/bin/zsh'
  // A command pane runs the command inside a login shell, and stays a shell after it exits.
  // A folder inside WSL gets that Linux's own login shell (wsl.exe starts it when there's no command).
  const args = w
    ? ['-d', w.distro, '--cd', w.linux, ...(cmd ? ['--exec', 'bash', '-lc', `${cmd}; exec "\${SHELL:-bash}" -l`] : [])]
    : isWin ? ['-NoLogo', ...(cmd ? ['-NoExit', '-Command', cmd] : [])] : cmd ? ['-l', '-c', `${cmd}; exec ${shell} -l`] : ['-l']
  const env = { ...process.env, TERM_PROGRAM: 'those-guys', COLORTERM: 'truecolor', TERM: 'xterm-256color' } as Record<string, string>
  // Unique across restarts: the shell makes ids that saved panes can never match.
  creating++
  const id = await host<string>('pty.create', { window: wc.id, shell, args, cwd: w ? homedir() : cwd, env, cmd: cmd ?? null }).finally(() => creating--)
  if (!early.delete(id)) live.set(id, owner)
  if (!creating) early.clear()
  return id
}

export const writeShell = (id: string, data: string) => void (live.has(id) && inOrder(id, 'pty.write', { id, data }))
export const resizeShell = (id: string, cols: number, rows: number) => {
  const ok = (n: number) => Number.isInteger(n) && n > 0 && n <= 1000
  if (ok(cols) && ok(rows) && live.has(id)) inOrder(id, 'pty.resize', { id, cols, rows })
}
export const bufferOf = (id: string): Promise<string> => (live.has(id) ? host<string>('pty.buffer', { id }) : Promise.resolve(''))
export const alive = (id: string) => live.has(id)

export function killShell(id: string): void {
  if (!live.delete(id)) return
  inOrder(id, 'pty.kill', { id })
}

/** Shells with something running, not just a prompt: a command pane still in its `sh -c <cmd>` phase, or a foreground job. */
// ponytail: Windows' pty only reports the shell itself, so running servers aren't flagged at quit
export const busyShells = async (): Promise<string[]> => (isWin || !live.size ? [] : host<string[]>('pty.busy', { ids: [...live.keys()] }).catch(() => []))

/** Quit: hang up every shell, then SIGKILL any process group that ignored it (servers that trap SIGHUP). */
export async function killAll() {
  live.clear()
  await host('pty.killAll').catch(() => {})
}
export const killOwnedBy = (owner: string) => [...live].forEach(([id, o]) => o === owner && killShell(id))

/** Last lines of a shell, ANSI stripped, for sending to a chat. */
export async function tailOf(id: string, lines = 40): Promise<string> {
  // eslint-disable-next-line no-control-regex
  const plain = (await bufferOf(id)).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r/g, '')
  return plain.split('\n').slice(-lines).join('\n')
}
