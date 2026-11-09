// Shells for the panes. The PTYs live in the Rust shell (portable-pty): node-pty's addon does not deliver data on bun.
// Output goes from the shell straight to the window that owns the shell (`pty:data`, `pty:exit` on `tg:event`); this
// side keeps what it needs to answer synchronously, which shells are alive.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { host, onNotice } from '../sidecar/rpc'
import { isWin, which, wslOf } from './platform'
import type { Page } from '../sidecar/host'
import { conflictPort } from './portfix'
import { dataDir } from './store'
import { typedCommands, writeHooks } from './shellhook'

const live = new Map<string, string>() // shell id → the project it runs for; closing the project kills it
// typed: the last command typed at its prompt (shellhook.ts); pend: a hook sequence split across chunks
const shellInfo = new Map<string, { owner: string; cmd?: string; typed?: string; pend?: string }>()

/** The hook files the Rust shell starts zsh and bash with when they're there (lib.rs pty:create), rewritten every launch. */
export function writeShellHooks() {
  try {
    if (!isWin) writeHooks(join(dataDir(), 'shell-hook'))
  } catch {} // a shell without the hook still works; only the free-port rerun needs it
}
const flagged = new Map<string, Map<number, number>>()
const lines = new Map<string, string>()
/** PowerShell 7 when installed, else the one Windows ships. */
let pwsh: string | undefined
const winShell = () => (pwsh ??= which('pwsh.exe') ? 'pwsh.exe' : 'powershell.exe')
// PowerShell's cd doesn't move the process's own folder: its prompt says where it is (OSC 9;9, Windows Terminal's), which
// the Rust shell reads back at quit to reopen the pane there. Wraps the prompt the user's profile set.
const PS_HOOK = `$__tg = $function:prompt; function global:prompt { $l = $executionContext.SessionState.Path.CurrentLocation; if ($l.Provider.Name -eq 'FileSystem') { [Console]::Write(('{0}]9;9;"{1}"{2}' -f [char]27, $l.ProviderPath, [char]7)) }; & $__tg }`

/** Escape sequences and carriage returns out of terminal output. */
// eslint-disable-next-line no-control-regex
export const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[=>78]|\r/g, '')

let conflictFn: ((id: string, port: number) => void) | null = null
/** Called when a shell's output says a port is taken (-1: without naming it). */
export const onConflict = (fn: typeof conflictFn) => void (conflictFn = fn)
let cwdFn: ((id: string, owner: string, cwd: string) => void) | null = null
/** Called at each prompt of a hooked shell with the folder it's in. */
export const onCwd = (fn: typeof cwdFn) => void (cwdFn = fn)

// a shell that dies at once says so before pty.create answers: kept here until it does
const early = new Set<string>()
let creating = 0
onNotice('pty.exit', ({ id }: { id: string }) => {
  const wasLive = live.delete(id)
  shellInfo.delete(id)
  flagged.delete(id)
  lines.delete(id)
  if (!wasLive && creating) early.add(id)
})
onNotice('pty.data', ({ id, data }: { id: string; data: string }) => {
  const info = shellInfo.get(id)
  if (info && (data.includes('\x1b]633;') || info.pend)) {
    const t = typedCommands(info.pend ?? '', data)
    info.pend = t.pend
    if (t.cmds.length) (info.typed = t.cmds.at(-1)!.trim() || info.typed, flagged.get(id)?.clear())
    if (t.cwd) cwdFn?.(id, info.owner, t.cwd)
  }
  const chunks = ((lines.get(id) ?? '') + plain(data)).split('\n')
  lines.set(id, chunks.pop()!.slice(-2000))
  const seen = flagged.get(id) ?? new Map<number, number>()
  flagged.set(id, seen)
  for (const line of chunks) {
    const port = conflictPort(line)
    if (port === null || Date.now() - (seen.get(port) ?? 0) < 5000) continue
    seen.set(port, Date.now())
    conflictFn?.(id, port)
  }
})
// made by the shell itself (the page's pty:create goes straight to it)
onNotice('pty.created', ({ id, owner, cmd }: { id: string; owner: string; cmd?: string | null }) => {
  if (early.delete(id)) return
  live.set(id, owner)
  shellInfo.set(id, { owner, cmd: cmd ?? undefined })
})

const queues = new Map<string, Promise<unknown>>()
/** One shell's writes, resizes and kill go in the order made, each after the last is done: the shell runs requests concurrently. */
function inOrder(id: string, method: string, params: object) {
  const prev = queues.get(id)
  const next = (prev ? prev.then(() => host(method, params)) : host(method, params)).catch(() => {})
  queues.set(id, next)
  void next.then(() => queues.get(id) === next && queues.delete(id))
}

export async function createShell(wc: Page, owner: string, cwd: string, cmd?: string, from?: string): Promise<string> {
  const w = wslOf(cwd)
  const shell = w ? 'wsl.exe' : isWin ? winShell() : process.env.SHELL || '/bin/zsh'
  // A command pane runs the command inside a login shell, and stays a shell after it exits.
  // A folder inside WSL gets that Linux's own login shell (wsl.exe starts it when there's no command).
  const args = w
    ? ['-d', w.distro, '--cd', w.linux, ...(cmd ? ['--exec', 'bash', '-lc', `${cmd}; exec "\${SHELL:-bash}" -l`] : [])]
    : isWin ? ['-NoLogo', '-NoExit', '-Command', cmd ? `${PS_HOOK}; ${cmd}` : PS_HOOK] : cmd ? ['-l', '-c', `${cmd}; exec ${shell} -l`] : ['-l']
  const env = { ...process.env, TERM_PROGRAM: 'those-guys', COLORTERM: 'truecolor', TERM: 'xterm-256color' } as Record<string, string>
  // Unique across restarts: the shell makes ids that saved panes can never match.
  creating++
  const id = await host<string>('pty.create', { window: wc.id, shell, args, cwd: w ? homedir() : cwd, env, cmd: cmd ?? null, from: w ? null : (from ?? null) }).finally(() => creating--)
  if (!early.delete(id)) {
    live.set(id, owner)
    shellInfo.set(id, { owner, cmd })
  }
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
/** The app's shells: Rust owns the process, so the metadata comes from its PTY registry. */
export async function shellList() {
  const shells = await host<{ id: string; pid: number }[]>('pty.list').catch(() => [])
  return shells.flatMap((shell) => {
    const info = shellInfo.get(shell.id)
    return info ? [{ ...shell, owner: info.owner, cmd: info.typed ?? info.cmd }] : []
  })
}
/** Whether a shell is at its prompt or still running its pane's command. */
export async function shellState(id: string): Promise<'idle' | 'job' | 'cmd' | null> {
  if (!live.has(id)) return null
  const busy = await host<string[]>('pty.busy', { ids: [id] }).catch(() => [])
  return busy.length ? 'job' : 'idle'
}
/** Forget the ports this shell reported, so a rerun that hits the same one is reported again. */
export const clearFlags = (id: string) => flagged.get(id)?.clear()

export function killShell(id: string): void {
  if (!live.delete(id)) return
  shellInfo.delete(id)
  flagged.delete(id)
  lines.delete(id)
  inOrder(id, 'pty.kill', { id })
}

/** Shells with something running, not just a prompt: a command pane still in its `sh -c <cmd>` phase, or a foreground job (Windows: any child process). */
export const busyShells = async (): Promise<string[]> => (!live.size ? [] : host<string[]>('pty.busy', { ids: [...live.keys()] }).catch(() => []))

/** Quit: hang up every shell, then SIGKILL any process group that ignored it (servers that trap SIGHUP). */
export async function killAll() {
  live.clear()
  shellInfo.clear()
  flagged.clear()
  lines.clear()
  await host('pty.killAll').catch(() => {})
}
export const killOwnedBy = (owner: string) => [...live].forEach(([id, o]) => o === owner && killShell(id))

/** Last lines of a shell, ANSI stripped, for sending to a chat. */
export async function tailOf(id: string, lines = 40): Promise<string> {
  return plain(await bufferOf(id)).split('\n').slice(-lines).join('\n')
}
