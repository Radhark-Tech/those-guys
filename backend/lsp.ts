import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app, type Page } from '../sidecar/host'
import { StreamMessageReader, StreamMessageWriter, type Message } from 'vscode-jsonrpc/node'
import { isWin, killTree, viaShell, which, wslOf } from './platform'

/**
 * Fallback for language servers that cannot run in the Rust shell (WSL/PR checkouts or an unavailable local binary).
 * The renderer's language client still talks to them through IPC; the normal local path is in src-tauri/src/lsp.rs.
 */

// TypeScript 7 is native and ships its own LSP server: `tsc --lsp --stdio`. We bundle it, so every project gets it.
const TSC = isWin ? 'tsc.exe' : 'tsc'
const tsExe = () => {
  // packaged, scripts/bundle-tsc.mjs put it (and the lib.*.d.ts it reads beside itself) in Resources/tsc
  if (app.packaged) return join(app.resources, 'tsc', TSC)
  try {
    // the native binary lives in a per-platform package that typescript depends on
    const fromTs = createRequire(createRequire(import.meta.url).resolve('typescript/package.json'))
    const pkg = fromTs.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`)
    return pkg.replace(/package\.json$/, `lib/${TSC}`)
  } catch {
    return null
  }
}

// id → the command line, or null when it isn't installed; the languages each serves and how to install it are in src-tauri/src/lsp.rs
const onPath = (programs: string[], args: string[]) => () => {
  for (const p of programs) { const b = which(p); if (b) return [b, ...args] }
  return null
}
export const SERVERS: Record<string, () => string[] | null> = {
  typescript: () => { const exe = tsExe(); return exe ? [exe, '--lsp', '--stdio'] : null },
  eslint: onPath(['vscode-eslint-language-server'], ['--stdio']),
  python: () => onPath(['ty'], ['server'])() ?? onPath(['pyright-langserver', 'basedpyright-langserver'], ['--stdio'])(),
  go: onPath(['gopls'], []),
  rust: onPath(['rust-analyzer'], []),
  terraform: onPath(['terraform-ls'], ['serve']),
  yaml: onPath(['yaml-language-server'], ['--stdio']),
  bash: onPath(['bash-language-server'], ['start']),
  docker: onPath(['docker-langserver'], ['--stdio']),
  json: onPath(['vscode-json-language-server'], ['--stdio']),
  css: onPath(['vscode-css-language-server'], ['--stdio']),
  html: onPath(['vscode-html-language-server'], ['--stdio']),
  lua: onPath(['lua-language-server'], []),
  clangd: onPath(['clangd'], []),
  ruby: onPath(['ruby-lsp'], []),
  swift: onPath(['sourcekit-lsp'], []),
  java: onPath(['jdtls'], []),
  toml: onPath(['taplo'], ['lsp', 'stdio']),
  markdown: onPath(['marksman'], ['server']),
}

interface Running {
  proc: ChildProcess
  writer: StreamMessageWriter
}
const running = new Map<string, Running>() // key: `${projectId}:${serverId}`

/** Servers that only read the files: the others run the project's own code, a pull request's or one you don't trust (rust-analyzer its build.rs, ruby-lsp its Gemfile). The same list is in src-tauri/src/lsp.rs. */
const READS = ['typescript', 'json', 'css', 'html', 'yaml', 'docker', 'toml', 'markdown']
/** Start (or reuse) a server for a project. Returns false when it isn't installed. */
export function startServer(wc: Page, projectId: string, root: string, serverId: string, trusted = true): boolean {
  if (!trusted && !READS.includes(serverId)) return false
  const key = `${projectId}:${serverId}`
  // A client asking again means the renderer reloaded; its new client must initialize a fresh server.
  if (running.has(key)) stopServer(key)
  // ponytail: no language servers for a project inside WSL yet (they'd have to run in that Linux)
  if (wslOf(root)) return false
  const cmd = SERVERS[serverId]?.() // not cached: a server installed since must be found
  if (!cmd) return false

  const shell = viaShell(cmd[0])
  const proc = spawn(shell ? `"${cmd[0]}"` : cmd[0], cmd.slice(1), { cwd: root, env: process.env, stdio: ['pipe', 'pipe', 'pipe'], shell, windowsHide: true })
  const reader = new StreamMessageReader(proc.stdout!)
  const writer = new StreamMessageWriter(proc.stdin!)
  reader.listen((msg: Message) => {
    if (!wc.destroyed) wc.send('lsp:msg', { key, msg })
  })
  proc.stderr?.on('data', () => {}) // servers log a lot to stderr; drain it so they never block
  // A restarted server's old process exits late; it must not unregister its replacement.
  const mine = () => running.get(key)?.proc === proc
  proc.on('exit', (code) => {
    if (!mine()) return
    running.delete(key)
    if (!wc.destroyed) wc.send('lsp:exit', { key, code })
  })
  // e.g. the binary can't be spawned: the client must stop waiting for it
  proc.on('error', (err) => {
    if (!mine()) return
    running.delete(key)
    if (!wc.destroyed) wc.send('lsp:exit', { key, code: null, error: err.message })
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
