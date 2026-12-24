// Lets an outside agent (Claude Code in a terminal) drive the app over MCP.
// Main listens on a Unix socket in userData; the client connects through `nc -U`, so there's no bridge to ship.
// Windows has no `nc -U`: a named pipe, and the sidecar's own exe (`--relay <pipe>`, see sidecar/main.ts) relays stdio to it.
// An agent in a sandbox can't connect: these tools would run its commands outside it (peer.ts).
// Answering permission prompts is deliberately not a tool: an agent must never approve another agent's actions.
// Turning control off drops every connected client; a tool call already running finishes, nothing new starts.
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Page } from '../sidecar/host'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import type { LogEntry, Project } from '../shared/types'
import { dataDir } from './store'
import * as pty from './pty'
import * as ports from './ports'
import * as chats from './chats'
import * as meetings from './meetings'
import { listTasks } from './tasks'
import * as workflows from './workflows'
import { accountsWithModels, getAccount } from './accounts'
import { isWin } from './platform'
import { sandboxed } from './peer'
import { shq } from '../shared/os'

// one pipe per data folder, so a second instance (TG_USER_DATA) doesn't collide
export const socketPath = () => (isWin ? `\\\\.\\pipe\\those-guys-${createHash('sha1').update(dataDir()).digest('hex').slice(0, 12)}` : join(dataDir(), 'mcp.sock'))
/** How an agent CLI starts a stdio MCP client for a socket (a named pipe on Windows) here: nc, or the sidecar's own exe as a relay. */
export const stdioFor = (path: string): { command: string; args: string[]; env?: Record<string, string> } =>
  isWin ? { command: process.execPath, args: ['--relay', path] } : { command: 'nc', args: ['-U', path] }
/** The line that connects Claude Code or Codex to this app (`claude mcp add` and `codex mcp add` take the same shape). */
export const setupCommand = (cli: 'claude' | 'codex' = 'claude') =>
  isWin
    ? `${cli} mcp add those-guys -- ${[process.execPath, '--relay', socketPath()].map((a) => shq(a, true)).join(' ')}`
    : `${cli} mcp add those-guys -- nc -U ${JSON.stringify(socketPath())}`
/** The app run from source (bun run dev): its MCP server is always on and also drives the UI (ui_* tools). */
export const devBuild = process.env.TG_PACKAGED === '0'

interface Deps {
  projects: () => Project[]
  openPath: (path: string) => Project
  window: () => Page | undefined
}

const real = (p: string) => { try { return realpathSync(p) } catch { return p } }

/** The open project a file belongs to, by real path (so /private/tmp/x matches project /tmp/x), and the path spelled under the project's own path. */
export function openTarget(projects: Project[], path: string): { projectId?: string; path: string } {
  const under = (dir: string, f: string) => (f + '/').startsWith(dir.replace(/\/?$/, '/'))
  const rp = real(path)
  const p = projects.filter((x) => !x.closed && (under(x.path, path) || under(real(x.path), rp))).sort((a, b) => b.path.length - a.path.length)[0]
  return !p || under(p.path, path) ? { projectId: p?.id, path } : { projectId: p.id, path: join(p.path, relative(real(p.path), rp)) }
}

/* ---------- renderer round trip: the pane layout lives there, so layout tools run its own actions ---------- */

const waiting = new Map<string, { ok: (v: unknown) => void; fail: (e: Error) => void }>()

export function askRenderer(wc: Page | undefined, name: string, args: object): Promise<any> {
  if (!wc || wc.destroyed) return Promise.reject(new Error('The app window is closed. Open it and try again.'))
  const reqId = randomUUID()
  return new Promise((ok, fail) => {
    const t = setTimeout(() => (waiting.delete(reqId), fail(new Error(`${name} timed out in the app window`))), 30_000)
    waiting.set(reqId, { ok: (v) => (clearTimeout(t), ok(v)), fail: (e) => (clearTimeout(t), fail(e)) })
    wc.send('mcp:call', { reqId, name, args })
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

/** Only this turn's: one left unanswered by a quit or crash is dead, not waiting. */
export function pendingPermission(entries: LogEntry[]) {
  const turn = entries.slice(entries.findLastIndex((e) => e.t === 'turn_start') + 1)
  const done = new Set(turn.flatMap((e) => (e.t === 'permission_done' ? [e.reqId] : [])))
  const p = turn.findLast((e) => e.t === 'permission' && !done.has(e.reqId))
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

/** cli: the tg socket, where the user is typing; it alone can run workflows. */
function build(d: Deps, live: () => boolean, cli: boolean): McpServer {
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

  tool('file_open', 'Open a file in the app: in the Code tab of the open project it belongs to, else in the Files view.', {
    path: z.string().describe('Absolute file path'),
    line: z.number().int().min(1).optional(),
  }, ({ path, line }) => {
    if (!isAbsolute(path)) throw new Error('The path must be absolute.')
    return ui('file_open', { ...openTarget(d.projects(), path), line })
  })

  tool('meetings_list', 'Recorded meetings, newest first.', { limit: z.number().int().min(1).max(200).optional() }, ({ limit }) =>
    meetings.listMeetings().slice(0, limit ?? 20).map((m) => ({ id: m.id, title: m.title, label: m.label, startedAt: new Date(m.startedAt).toISOString(), endedAt: m.endedAt && new Date(m.endedAt).toISOString() })))

  tool('meeting_read', "A recorded meeting's summary, transcript or the user's notes (markdown). `latest` is the newest meeting.", {
    id: z.string().describe('Meeting id from meetings_list, or latest'),
    part: z.enum(['summary', 'transcript', 'notes']).optional().describe('Default: the summary, else the transcript'),
  }, ({ id, part }) => {
    const mid = id === 'latest' ? meetings.listMeetings()[0]?.id : id
    if (!mid) throw new Error('No meetings recorded yet.')
    const m = meetings.getMeeting(mid)
    const text = part ? m[part] : m.summary || m.transcript
    return { id: mid, title: m.meta.title, startedAt: new Date(m.meta.startedAt).toISOString(), part: part ?? (m.summary ? 'summary' : 'transcript'), text: text ?? '' }
  })

  tool('tasks_list', "The user's open tasks: action items from meetings and ones made in Tasks (Jira and Linear issues aren't listed here).", { mine: z.boolean().optional().describe('Only the user’s own') }, ({ mine }) => {
    const list = meetings.listMeetings()
    return listTasks().filter((x) => !x.done && (!mine || x.mine)).map((x) => {
      const m = x.id ? list.find((y) => y.id === x.id) : undefined
      return { text: x.text, owner: x.owner, due: x.due, label: m?.label, meeting: m?.title, meetingId: x.id, at: x.at, branch: x.branch, source: x.source }
    })
  })

  const workflow = (ref: string) => {
    const ws = workflows.listWorkflows()
    const w = ws.find((x) => x.id === ref) ?? ws.find((x) => x.name.toLowerCase() === ref.toLowerCase())
    if (!w) throw new Error(`No workflow ${ref}. See workflows_list.`)
    return w
  }
  const iso = (at: number) => new Date(at).toISOString()

  tool('workflows_list', 'Workflows: saved prompts an agent runs unattended, on demand, on a schedule (cron) or after a meeting.', {}, () =>
    workflows.listWorkflows().map(({ id, name, schedule, on, enabled, projects, error, runs }) => ({
      id, name, schedule, on, enabled, projects, error, lastRun: runs?.[0] && { status: runs[0].status, at: iso(runs[0].at), chatId: runs[0].chatId },
    })))

  tool('workflow_read', "A workflow's settings, prompt, recent runs and the recipe file it's saved in.", { id: z.string().describe('Workflow id or name from workflows_list') }, ({ id }) => {
    const { runs, ...w } = workflow(id)
    return { ...w, file: workflows.recipeFile(w.id), runs: (runs ?? []).slice(0, 5).map((r) => ({ ...r, at: iso(r.at) })) }
  })

  // Not for agents: a workflow runs unattended in its own permission mode.
  if (cli)
    tool('workflow_run', 'Run a workflow now: one chat per project it works in. A project whose last run is still going is skipped.', { id: z.string().describe('Workflow id or name') }, ({ id }) =>
      ({ chatIds: workflows.runWorkflow(workflow(id).id) }))

  tool('pane_close',
 'Close a pane, the same as in the app: a chat is stopped and saved; a shell is killed.', { projectId: pid, paneId: z.number().int() }, (a) => ui('pane_close', a))

  if (devBuild) {
    // Drive the page like a user, for checking a change in the running app. Prompts for other agents (permissions, plans, questions) stay the user's: those clicks are refused.
    const ref = z.string().describe('A ref like r12 from the latest ui_snapshot')
    const after = ' Returns a fresh ui_snapshot.'
    tool('ui_snapshot', "What's on screen in the app window: each button, link, field, select, tab and dialog with a ref to act on, its label and state; plus the open dialog's text and the toast. Refs change with every snapshot.", { within: z.string().optional().describe('CSS selector to look inside, e.g. ".dlg"') }, (a) => ui('ui_snapshot', a))
    tool('ui_click', 'Click an element.' + after, { ref }, (a) => ui('ui_click', a))
    tool('ui_type', "Replace a field's text (input, textarea, contenteditable), optionally pressing Enter." + after, { ref, text: z.string(), enter: z.boolean().optional() }, (a) => ui('ui_type', a))
    tool('ui_key', 'Press a key on the focused element, e.g. Escape, Enter, or s with meta for ⌘S.' + after, { key: z.string(), meta: z.boolean().optional(), shift: z.boolean().optional(), alt: z.boolean().optional(), ctrl: z.boolean().optional() }, (a) => ui('ui_key', a))
    tool('ui_file', 'Give a file input a file from disk, as if picked in the Open dialog (which tools cannot reach).' + after, { ref, path: z.string().describe('Absolute path of the file') }, ({ ref, path }) =>
      ui('ui_file', { ref, name: basename(path), b64: readFileSync(path).toString('base64') }))
    tool('ui_eval', "Run a JavaScript expression in the page (await allowed) and return its JSON value. For what the other ui_* tools can't see; never use it to answer an agent's prompt.", { code: z.string() }, (a) => ui('ui_eval', a))
  }

  return s
}

let server: Server | null = null
const socks = new Set<Socket>()

/** The same tools on a socket at path; a client stays live while it's in socks. */
function serve(path: string, d: Deps, socks: Set<Socket>, cli = false) {
  if (!isWin) rmSync(path, { force: true }) // left over from a crash
  const srv = createServer((sock) => {
    if (sandboxed(sock)) return void sock.destroy()
    socks.add(sock)
    const mcp = build(d, () => socks.has(sock), cli)
    mcp.connect(new StdioServerTransport(sock, sock)).catch(() => sock.destroy())
    sock.on('close', () => (socks.delete(sock), void mcp.close()))
    sock.on('error', () => sock.destroy())
  })
  srv.listen(path, () => !isWin && chmodSync(path, 0o600)) // only this user can connect (a pipe is the user's by default)
  return srv
}

export function startMcp(d: Deps) {
  if (!server) server = serve(socketPath(), d, socks)
}

/** The `tg` command's socket (sidecar/cli.ts): always on, since it's the user typing, not an agent asking. */
export const cliSocketPath = () => join(dataDir(), 'cli.sock')
export function startCli(d: Deps) {
  if (!isWin) serve(cliSocketPath(), d, new Set(), true)
}

export function stopMcp() {
  server?.close()
  server = null
  for (const sock of socks) sock.destroy()
  socks.clear()
}
