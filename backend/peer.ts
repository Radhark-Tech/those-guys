// Who is on the other end of the app's own sockets. They're only open to this user, but a sandboxed agent is this user too:
// Codex in Auto may connect to any socket on a Mac, and through these tools (shell_run, chat_send) it would run commands
// outside its sandbox. The OS says whether a process is sandboxed, so nothing changes for the ones that aren't (Claude
// Code, a terminal, an MCP client an agent's CLI starts).
// ponytail: Windows' named pipe isn't checked; its Codex sandbox runs as another user, which the pipe's default access keeps out of writing.
import type { Socket } from 'node:net'
import { readFileSync } from 'node:fs'
import { dlopen, ptr } from 'bun:ffi'
import { log } from './log'

const I = 'i32' as const, P = 'ptr' as const
let mac: { getsockopt: (...a: any[]) => number; sandbox_check: (...a: any[]) => number } | undefined
let linux: { getsockopt: (...a: any[]) => number } | undefined

function peerPid(fd: number): number {
  const out = new Int32Array(3), len = new Uint32Array([process.platform === 'darwin' ? 4 : 12])
  const lib = process.platform === 'darwin'
    ? (mac ??= dlopen('/usr/lib/libSystem.B.dylib', { getsockopt: { args: [I, I, I, P, P], returns: I }, sandbox_check: { args: [I, P, I], returns: I } }).symbols as any)!
    : (linux ??= dlopen('libc.so.6', { getsockopt: { args: [I, I, I, P, P], returns: I } }).symbols as any)!
  // macOS: SOL_LOCAL, LOCAL_PEERPID; Linux: SOL_SOCKET, SO_PEERCRED (pid, uid, gid)
  const rc = process.platform === 'darwin' ? lib.getsockopt(fd, 0, 2, ptr(out), ptr(len)) : lib.getsockopt(fd, 1, 17, ptr(out), ptr(len))
  if (rc !== 0 || out[0] <= 0) throw new Error('no peer')
  return out[0]
}
/** Linux sandboxes (Codex's, bubblewrap) can't be left because no new privileges can be gained; an ordinary process isn't so. */
const confined = (pid: number | 'self') => /^NoNewPrivs:\s*1/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))

/** Whether the process that connected runs in a sandbox this app isn't in. Not knowing (it's gone already) counts as yes. */
export function sandboxed(sock: Socket): boolean {
  if (process.platform === 'win32') return false
  try {
    const pid = peerPid((sock as any)._handle.fd)
    if (process.platform === 'darwin') return mac!.sandbox_check(pid, null, 0) !== 0 && mac!.sandbox_check(process.pid, null, 0) === 0
    return confined(pid) && !confined('self')
  } catch (e: any) {
    log('mcp', `refused a connection: ${e?.message ?? e}`)
    return true
  }
}
