// Lets an outside agent (Claude Code in a terminal) drive the app over MCP.
// Main listens on a Unix socket in userData; the client connects through `nc -U`, so there's no bridge to ship.
// Windows has no `nc -U`: a named pipe, and the app's own exe running as plain Node relays stdio to it.
// Answering permission prompts is deliberately not a tool: an agent must never approve another agent's actions.
// Turning control off drops every connected client; a tool call already running finishes, nothing new starts.
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import type { LogEntry, Project } from '../shared/types'
import { dataDir } from './store'
import * as pty from './pty'
import * as ports from './ports'
import * as chats from './chats'
import { accountsWithModels, getAccount } from './accounts'
import { isWin } from './platform'
import { shq } from '../shared/os'

// one pipe per data folder, so a second instance (TG_USER_DATA) doesn't collide
export const socketPath = () => (isWin ? `\\\\.\\pipe\\those-guys-${createHash('sha1').update(dataDir()).digest('hex').slice(0, 12)}` : join(dataDir(), 'mcp.sock'))
const RELAY = 'const s=require(`net`).connect(process.argv[1]);process.stdin.pipe(s).pipe(process.stdout)'
/** How an agent CLI starts a stdio MCP client for a socket (a named pipe on Windows) here: nc, or the app's own exe as plain Node. */
export const stdioFor = (path: string): { command: string; args: string[]; env?: Record<string, string> } =>
  isWin ? { command: process.execPath, args: ['-e', RELAY, path], env: { ELECTRON_RUN_AS_NODE: '1' } } : { command: 'nc', args: ['-U', path] }
export const setupCommand = () =>
  isWin
    ? `claude mcp add those-guys -e ELECTRON_RUN_AS_NODE=1 -- ${[process.execPath, '-e', RELAY, socketPath()].map((a) => shq(a, true)).join(' ')}`
    : `claude mcp add those-guys -- nc -U ${JSON.stringify(socketPath())}`

interface Deps {
  projects: () => Project[]
  openPath: (path: string) => Project
  window: () => WebContents | undefined
}

/* ---------- renderer round trip: the pane layout lives there, so layout tools run its own actions ---------- */

const waiting = new Map<string, { ok: (v: unknown) => void; fail: (e: Error) => void }>()

export function askRenderer(wc: WebContents | undefined, name: string, args: object): Promise<any> {
  if (!wc || wc.isDestroyed()) return Promise.reject(new Error('The app window is closed. Open it and try again.'))
  const reqId = randomUUID()
  return new Promise((ok, fail) => {
    const t = setTimeout(() => (waiting.delete(reqId), fail(new Error(`${name} timed out in the app window`))), 30_000)
    waiting.set(reqId, { ok: (v) => (clearTimeout(t), ok(v)), fail: (e) => (clearTimeout(t), fail(e)) })
    wc.send('tg:event', 'mcp:call', { reqId, name, args })
  })
}

export function reply(reqId: string, r: { value?: unknown; error?: string }) {
  const w = waiting.get(reqId)
  waiting.delete(reqId)
  if (r.error != null) w?.fail(new Error(r.error))
  else w?.ok(r.value)
}

/* ---------- chat views ---------- */

/** Log entries without timestamps and raw tool input: what an agent reading the chat needs. */
const slim = (e: LogEntry) => {
  const { ts: _ts, ...rest } = e as LogEntry & { input?: unknown }
  delete rest.input
  return rest
}

export function pendingPermission(entries: LogEntry[]) {
  const done = new Set(entries.flatMap((e) => (e.t === 'permission_done' ? [e.reqId] : [])))
  const p = entries.findLast((e) => e.t === 'permission' && !done.has(e.reqId))
  return p?.t === 'permission' ? { tool: p.tool, summary: p.summary } : null
}

export function chatView(id: string, since?: number) {
  const c = chats.getChat(id)
  if (!c.meta) throw new Error(`No chat ${id}`)
  // Default: from the last message sent, which is what a caller waiting on a reply wants.
  const from = since ?? Math.max(0, c.entries.findLastIndex((e) => e.t === 'user'))
  return {
    chatId: id,
    title: c.meta.title,
    model: c.meta.model,
    busy: c.busy,
    done: !!c.meta.done,
    waitingForPermission: c.busy ? pendingPermission(c.entries) : null,
    next: c.entries.length,
    entries: c.entries.slice(from).map(slim),
  }
}

/* ---------- tools ---------- */

const out = (v: unknown) => ({ content: [{ type: 'text' as const, text: v === undefined ? 'ok' : JSON.stringify(v, null, 2) }] })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function build(d: Deps, live: () => boolean): McpServer {
  const s = new McpServer({ name: 'those-guys', version: '0.1.0' })
  const tool = <T extends z.ZodRawShape>(name: string, description: string, inputSchema: T, fn: (a: z.infer<z.ZodObject<T>>, signal: AbortSignal) => unknown) =>
    // the SDK's callback type doesn't follow a generic shape through, hence the cast
    s.registerTool(name, { description, inputSchema }, (async (a: any, extra: { signal: AbortSignal }) => {
      if (!live()) throw new Error('Agent control is off in the app.')
      return out(await fn(a, extra.signal))
    }) as any)
  const pid = z.string().describe('Project id from projects_list')
  const ui = (name: string, args: object) => askRenderer(d.window(), name, args)
  const liveChat = (chatId: string) => {
    const c = chats.getChat(chatId)
    if (!c.meta) throw new Error(`No chat ${chatId}`)
    if (c.meta.done) throw new Error('That chat is done. Start a new one with chat_start.')
    return c
  }

  tool('projects_list', 'Open projects (folders) in the app.', {}, () => d.projects().filter((p) => !p.closed).map(({ id, name, path }) => ({ id, name, path })))

  tool('project_open', 'Open a folder as a project (or reopen a closed one) and show it in the app.', { path: z.string().describe('Absolute folder path') }, async ({ path }) => {
    const p = d.openPath(path)
    await ui('project_open', p)
    return { id: p.id, name: p.name, path: p.path }
  })

  tool('models_list', 'Accounts and their models, for chat_start.', {}, () =>
    accountsWithModels().map(({ account, models }) => ({ accountId: account.id, provider: account.provider, label: account.label, models: models.map((m) => ({ id: m.id, label: m.label, efforts: m.efforts })) })))

  tool('workspace_get', "A project's sessions and panes: shells (ptyId, alive) and chats (chatId, busy). `visible` panes are on screen; others run in the background.", { projectId: pid }, async ({ projectId }) => {
    const ws = await ui('workspace_get', { projectId })
    for (const sess of ws.sessions) for (const p of sess.panes) if (p.ptyId) p.alive = pty.alive(p.ptyId)
    return ws
  })

  tool('shell_run', 'Open a shell pane in the current session, optionally running a command (e.g. a dev server). Returns its ptyId.', {
    projectId: pid,
    cmd: z.string().optional().describe('Command to run; the pane stays a shell after it exits'),
    name: z.string().optional().describe('Pane title'),
  }, (a) => ui('shell_run', a))

  tool('shell_tail', 'Recent output of a shell, ANSI stripped.', { ptyId: z.string(), lines: z.number().int().min(1).max(2000).optional() }, ({ ptyId, lines }) => {
    if (!pty.alive(ptyId)) throw new Error(`Shell ${ptyId} isn't running`)
    return pty.tailOf(ptyId, lines ?? 60)
  })

  tool('shell_send', 'Type into a shell. Presses Enter after the text unless enter is false.', { ptyId: z.string(), text: z.string(), enter: z.boolean().optional() }, ({ ptyId, text, enter }) => {
    if (!pty.alive(ptyId)) throw new Error(`Shell ${ptyId} isn't running`)
    pty.writeShell(ptyId, enter === false ? text : text + '\r')
  })

  tool('shell_kill', "Kill a shell and everything it started. Its pane stays, showing that it isn't running.", { ptyId: z.string() }, ({ ptyId }) => pty.killShell(ptyId))

  tool('chat_start', 'Open a chat pane with an agent and send it a first message. Uses the default model unless model is given (see models_list). Follow with chat_wait.', {
    projectId: pid,
    prompt: z.string(),
    model: z.object({ accountId: z.string(), model: z.string(), effort: z.string().optional() }).optional(),
  }, ({ projectId, prompt, model }) => {
    let choice
    if (model) {
      const m = getAccount(model.accountId) && accountsWithModels().find((a) => a.account.id === model.accountId)!.models.find((x) => x.id === model.model)
      if (!m) throw new Error(`Unknown model ${model.accountId}/${model.model}. See models_list.`)
      choice = { ...model, effort: model.effort ?? (m.efforts.includes('high') ? 'high' : m.efforts[0] ?? 'medium') }
    }
    return ui('chat_start', { projectId, prompt, model: choice })
  })

  tool('chat_send', 'Send a follow-up message to a chat that is not busy. Follow with chat_wait.', { chatId: z.string(), text: z.string() }, ({ chatId, text }) => {
    if (liveChat(chatId).busy) throw new Error('The chat is still working. chat_wait, or chat_interrupt first.')
    chats.sendSafe(chatId, text)
    return { sent: true }
  })

  tool('chat_wait', 'Wait until the chat finishes its turn (or stops on a permission prompt, which only the user can answer in the app). Returns entries since the last message sent.', {
    chatId: z.string(),
    timeoutSec: z.number().min(1).max(1800).optional(),
  }, async ({ chatId, timeoutSec }, signal) => {
    const until = Date.now() + (timeoutSec ?? 300) * 1000
    while (Date.now() < until && !signal.aborted) {
      const c = chats.getChat(chatId)
      if (!c.meta || !c.busy || pendingPermission(c.entries)) break
      await sleep(300)
    }
    return chatView(chatId)
  })

  tool('chat_read', "Read a chat's log. `since` is an entry index (use `next` from an earlier read); default is from the last message sent.", { chatId: z.string(), since: z.number().int().min(0).optional() }, ({ chatId, since }) => chatView(chatId, since))

  tool('chat_interrupt', "Stop the chat's current turn.", { chatId: z.string() }, ({ chatId }) => chats.interrupt(chatId))

  tool('ports_list', 'Listening TCP ports on this computer: the project and process of each (the app\'s shells, else the folder it runs in), Docker mappings and shared URLs. Check it before picking a port for a dev server.', {}, async () =>
    (await ports.list()).list.map((l) => ({ port: l.port, url: `http://localhost:${l.port}`, project: l.project, process: l.process, bind: l.bind, ...(l.docker && { docker: l.docker.name }), ...(l.share && { shared: l.share }), ...(l.dead && { leftBehind: true }) })))

  tool('pane_close', 'Close a pane, the same as in the app: a chat is stopped and saved; a shell keeps running in the background (shell_kill it first to stop it).', { projectId: pid, paneId: z.number().int() }, (a) => ui('pane_close', a))

  return s
}

let server: Server | null = null
const socks = new Set<Socket>()

export function startMcp(d: Deps) {
  if (server) return
  const path = socketPath()
  if (!isWin) rmSync(path, { force: true }) // left over from a crash
  server = createServer((sock) => {
    socks.add(sock)
    const mcp = build(d, () => socks.has(sock))
    mcp.connect(new StdioServerTransport(sock, sock)).catch(() => sock.destroy())
    sock.on('close', () => (socks.delete(sock), void mcp.close()))
    sock.on('error', () => sock.destroy())
  })
  server.listen(path, () => !isWin && chmodSync(path, 0o600)) // only this user can connect (a pipe is the user's by default)
}

export function stopMcp() {
  server?.close()
  server = null
  for (const sock of socks) sock.destroy()
  socks.clear()
}
