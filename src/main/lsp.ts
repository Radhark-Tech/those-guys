import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app, type WebContents } from 'electron'
import { StreamMessageReader, StreamMessageWriter, type Message } from 'vscode-jsonrpc/node'
import { isWin, killTree, viaShell, which, wslOf } from './platform'

/**
 * Language servers run here, as real processes with real node_modules resolution (like desktop VS Code).
 * The renderer's language client talks to them through IPC; this file only relays JSON-RPC messages.
 */

export interface ServerSpec {
  id: string
  languages: string[]
  command: () => string[] | null
}

// TypeScript 7 is native and ships its own LSP server: `tsc --lsp --stdio`. We bundle it, so every project gets it.
const TSC = isWin ? 'tsc.exe' : 'tsc'
const tsExe = () => {
  // packaged, scripts/bundle-tsc.mjs put it (and the lib.*.d.ts it reads beside itself) in Resources/tsc
  if (app.isPackaged) return join(process.resourcesPath, 'tsc', TSC)
  try {
    // the native binary lives in a per-platform package that typescript depends on
    const fromTs = createRequire(createRequire(import.meta.url).resolve('typescript/package.json'))
    const pkg = fromTs.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`)
    return pkg.replace(/package\.json$/, `lib/${TSC}`)
  } catch {
    return null
  }
}

// ponytail: other languages use whatever server is on PATH; an installer UI can come later
export const SERVERS: ServerSpec[] = [
  { id: 'typescript', languages: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'], command: () => { const exe = tsExe(); return exe ? [exe, '--lsp', '--stdio'] : null } },
  { id: 'python', languages: ['python'], command: () => { const b = which('pyright-langserver') ?? which('basedpyright-langserver'); return b ? [b, '--stdio'] : null } },
  { id: 'go', languages: ['go'], command: () => { const b = which('gopls'); return b ? [b] : null } },
  { id: 'rust', languages: ['rust'], command: () => { const b = which('rust-analyzer'); return b ? [b] : null } },
]

interface Running {
  proc: ChildProcess
  writer: StreamMessageWriter
}
const running = new Map<string, Running>() // key: `${projectId}:${serverId}`
const commands = new Map<string, string[] | null>()

export function serverFor(language: string) {
  return SERVERS.find((s) => s.languages.includes(language)) ?? null
}

/** Start (or reuse) a server for a project. Returns false when it isn't installed. */
export function startServer(wc: WebContents, projectId: string, root: string, serverId: string): boolean {
  const key = `${projectId}:${serverId}`
  // A client asking again means the renderer reloaded; its new client must initialize a fresh server.
  if (running.has(key)) stopServer(key)
  const spec = SERVERS.find((s) => s.id === serverId)
  // ponytail: no language servers for a project inside WSL yet (they'd have to run in that Linux)
  if (!spec || wslOf(root)) return false
  if (!commands.has(serverId)) commands.set(serverId, spec.command())
  const cmd = commands.get(serverId)
  if (!cmd) return false

  const shell = viaShell(cmd[0])
  const proc = spawn(shell ? `"${cmd[0]}"` : cmd[0], cmd.slice(1), { cwd: root, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], shell, windowsHide: true })
  const reader = new StreamMessageReader(proc.stdout!)
  const writer = new StreamMessageWriter(proc.stdin!)
  reader.listen((msg: Message) => {
    if (!wc.isDestroyed()) wc.send('tg:event', 'lsp:msg', { key, msg })
  })
  proc.stderr?.on('data', () => {}) // servers log a lot to stderr; drain it so they never block
  // A restarted server's old process exits late; it must not unregister its replacement.
  const mine = () => running.get(key)?.proc === proc
  proc.on('exit', (code) => {
    if (!mine()) return
    running.delete(key)
    if (!wc.isDestroyed()) wc.send('tg:event', 'lsp:exit', { key, code })
  })
  // e.g. the binary can't be spawned: the client must stop waiting for it
  proc.on('error', (err) => {
    if (!mine()) return
    running.delete(key)
    if (!wc.isDestroyed()) wc.send('tg:event', 'lsp:exit', { key, code: null, error: err.message })
  })
  running.set(key, { proc, writer })
  return true
}

export function sendToServer(key: string, msg: Message) {
  running.get(key)?.writer.write(msg)
}

export function stopServer(key: string) {
  const r = running.get(key)
  if (r) killTree(r.proc)
  running.delete(key)
}

export function stopProject(projectId: string) {
  for (const key of [...running.keys()]) if (key.startsWith(projectId + ':')) stopServer(key)
}

export const stopAllServers = () => [...running.keys()].forEach(stopServer)
