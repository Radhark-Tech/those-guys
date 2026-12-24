// The tools an orchestrator chat gets for its team: hand work to a worker, wait for it, read it, stop it.
// One MCP server per orchestrator, on its own socket (a named pipe on Windows), so its tools only ever reach its team.
// Answering a worker's permission prompt is not a tool: the worker runs in the orchestrator's permission mode, and
// what that mode doesn't cover is the user's call, asked in the orchestrator's chat (chats.ts).
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { isStage, type ChatMeta, type LogEntry } from '../shared/types'
import * as chats from './chats'
import { chatView, stdioFor } from './mcp'
import { getAccount, localAccountId } from './accounts'
import { resolveModel } from './agents/models'
import { dataDir } from './store'
import { isWin } from './platform'
import { sandboxed } from './peer'

type Lead = ChatMeta & { team: NonNullable<ChatMeta['team']> }
export type WorkerStatus = 'idle' | 'working' | 'blocked' | 'done' | 'failed' | 'stopped'

function lead(leadId: string): Lead {
  const m = chats.getChat(leadId).meta
  if (!m?.team) throw new Error('This team is gone.')
  return m as Lead
}

/**
 * A worker by name: its role, or a copy of a worker that may run several ("implementer 2"). `key` names its chat
 * in the team (the role itself for the first one).
 */
function worker(leadId: string, name: string) {
  const m = lead(leadId)
  const n = name.trim().toLowerCase()
  const roles = m.team.workers.map((x) => x.role).join(', ')
  const at = (w: (typeof m.team.workers)[number], key: string) => ({ m, w, key, chatId: m.team.chats[key] as string | undefined })
  const exact = m.team.workers.find((x) => x.role.toLowerCase() === n)
  if (exact) return at(exact, exact.role)
  const [, base, nth] = /^(.*?)\s*#?\s*(\d+)$/.exec(n) ?? []
  const w = base != null ? m.team.workers.find((x) => x.role.toLowerCase() === base) : undefined
  if (!w) throw new Error(`No worker "${name}" on this team. It has: ${roles}.`)
  if (+nth <= 1) return at(w, w.role)
  if (!w.many) throw new Error(`The ${w.role} runs as one worker, without copies.`)
  if (w.max && +nth > w.max) throw new Error(`The ${w.role} runs at most ${w.max} at once: "${w.role}" to "${w.role} ${w.max}". Reuse one of those.`)
  return at(w, `${w.role} ${+nth}`)
}

/** The mode workers follow: the orchestrator's own way of building (plan mode on the orchestrator doesn't stop them). */
const leadMode = (m: ChatMeta) => (isStage(m.mode) ? m.work ?? 'auto' : m.mode)

/** A prompt of this worker's that waits on the user in the orchestrator's chat. */
function waitingOnUser(leadId: string, key: string) {
  const entries = chats.getChat(leadId).entries
  const done = new Set(entries.flatMap((e) => (e.t === 'permission_done' ? [e.reqId] : [])))
  const p = entries.findLast((e) => e.t === 'permission' && e.role === key && !done.has(e.reqId))
  return p?.t === 'permission' ? { tool: p.tool, summary: p.summary } : null
}

export function status(leadId: string, name: string): WorkerStatus {
  const { key, chatId } = worker(leadId, name)
  if (!chatId || !chats.getChat(chatId).meta) return 'idle'
  const c = chats.getChat(chatId)
  if (c.busy) return waitingOnUser(leadId, key) ? 'blocked' : 'working'
  const end = c.entries.findLast((e) => e.t === 'turn_end' || e.t === 'error' || (e.t === 'notice' && e.text === 'Interrupted.'))
  return !end ? 'idle' : end.t === 'turn_end' ? 'done' : end.t === 'error' ? 'failed' : 'stopped'
}

/** What the worker said since the orchestrator's last message to it. */
const replyOf = (entries: LogEntry[]) => {
  const from = entries.findLastIndex((e) => e.t === 'user')
  return entries.slice(from + 1).flatMap((e) => (e.t === 'text' ? [e.text] : e.t === 'error' ? [`Error: ${e.text}`] : [])).join('\n\n').slice(-6000)
}

function view(leadId: string, name: string) {
  const { key, chatId } = worker(leadId, name)
  const st = status(leadId, key)
  const blocked = waitingOnUser(leadId, key)
  return {
    role: key,
    status: st,
    ...(blocked && { waitingForUser: `${blocked.tool} ${blocked.summary}`.trim() }),
    ...(chatId && (st === 'done' || st === 'failed' || st === 'stopped') && { reply: replyOf(chats.getChat(chatId).entries) }),
  }
}

export function roster(leadId: string) {
  const m = lead(leadId)
  return {
    team: m.team.name,
    yourMode: leadMode(m),
    workers: m.team.workers.map((w) => ({
      role: w.role,
      model: w.model.model,
      permissions: w.mode === 'review' ? 'read only' : `your mode (${leadMode(m)})`,
      brief: w.brief,
      status: status(leadId, w.role),
      ...(w.many && { copies: w.max ? `up to ${w.max} in all: "${w.role} 2"…"${w.role} ${w.max}"` : `as many as you see fit: "${w.role} 2", "${w.role} 3"…`, running: copiesOf(m, w.role).map((k) => ({ name: k, status: status(leadId, k) })) }),
    })),
  }
}

/** The first message makes the worker's chat (in the orchestrator's folder); later ones continue it, so it remembers. */
/** The copies of a worker started so far, beyond the first ("implementer 2"…). */
const copiesOf = (m: Lead, role: string) => Object.keys(m.team.chats).filter((k) => k.startsWith(`${role} `) && /^\d+$/.test(k.slice(role.length + 1)))

export function sendTo(leadId: string, name: string, text: string) {
  const { m, w, key, chatId } = worker(leadId, name)
  const mode = w.mode === 'review' ? 'review' : leadMode(m)
  if (chatId && chats.getChat(chatId).meta) {
    if (chats.isBusy(chatId)) throw new Error(`The ${key} is still working. worker_wait for it, or worker_stop it first.${w.many && (!w.max || copiesOf(m, w.role).length + 2 <= w.max) ? ` Or start another copy, like "${w.role} ${copiesOf(m, w.role).length + 2}".` : ''}`)
    if (chats.getChat(chatId).meta.mode !== mode) chats.setMode(chatId, mode) // the orchestrator's mode changed since
    chats.sendSafe(chatId, text)
    return { sent: true, role: key }
  }
  const account = getAccount(localAccountId(w.model.accountId)) // a team synced from another computer names that one's accounts
  if (!account) throw new Error(`The ${w.role}'s account is gone from this computer. Tell the user to pick another model for it in Workflows → Teams.`)
  const meta = chats.createChat(m.projectId, { ...w.model, accountId: account.id, model: resolveModel(account, w.model.model).model }, mode, {
    title: `${key} · ${m.team.name}`,
    ...(m.cwd ? { cwd: m.cwd } : {}),
    ...(chats.untrustedIn(m) ? { untrusted: true as const } : {}),
    lead: { chatId: leadId, role: key },
  })
  chats.update(leadId, { team: { ...m.team, chats: { ...m.team.chats, [key]: meta.id } } })
  chats.sendSafe(meta.id, text)
  return { sent: true, role: key }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Until the named workers (default: every one given work) are all done, one waits on the user, the user writes to
 * the orchestrator (so "status?" isn't stuck behind a long wait), or the time is up.
 */
export async function waitFor(leadId: string, roles: string[] | undefined, timeoutSec: number, signal?: AbortSignal) {
  const m = lead(leadId)
  const named = roles?.length ? roles.map((r) => worker(leadId, r).key) : Object.keys(m.team.chats)
  if (!named.length) return { note: 'No worker has been given work yet. Use worker_send first.', workers: [] }
  const seen = chats.getChat(leadId).entries.length
  const until = Date.now() + timeoutSec * 1000
  let why: 'done' | 'blocked' | 'user' | 'timeout' = 'timeout'
  while (!signal?.aborted) {
    const st = named.map((r) => status(leadId, r))
    if (st.includes('blocked')) { why = 'blocked'; break }
    if (!st.includes('working')) { why = 'done'; break }
    if (chats.getChat(leadId).entries.slice(seen).some((e) => e.t === 'user')) { why = 'user'; break }
    if (Date.now() >= until) break
    await sleep(500)
  }
  const note = {
    done: undefined,
    blocked: "A worker waits on the user to allow something your permission mode doesn't cover; the request is in your chat. Tell the user what it needs, then wait again.",
    user: 'The user wrote to you. Answer them, then wait again.',
    timeout: 'Still working. Wait again, or tell the user where things stand.',
  }[why]
  return { ...(note && { note }), workers: named.map((r) => view(leadId, r)) }
}

/* ---------- the server ---------- */

const out = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v ?? { ok: true }, null, 2) }] }) // undefined would be a block without text

function build(leadId: string): McpServer {
  const s = new McpServer({ name: 'crew', version: '1.0.0' })
  const tool = <T extends z.ZodRawShape>(name: string, description: string, inputSchema: T, fn: (a: z.infer<z.ZodObject<T>>, signal: AbortSignal) => unknown) =>
    // the SDK's callback type doesn't follow a generic shape through, hence the cast
    s.registerTool(name, { description, inputSchema }, (async (a: any, extra: { signal: AbortSignal }) => out(await fn(a, extra.signal))) as any)
  const role = z.string().describe('The worker\'s role as listed by `team`, or a copy of one that may run several: "implementer 2", "implementer 3"…')

  tool('team', 'Your team: each worker\'s role, model, permissions, brief and status (idle, working, blocked on the user, done, failed, stopped).', {}, () => roster(leadId))
  tool('worker_send', 'Give a worker work, or follow up with it. Its first message starts its own chat in this folder; later ones continue it, so it remembers. A worker that may run several starts a new copy when you name one ("implementer 2"). Write complete instructions: what to do, which files, what done looks like. Follow with worker_wait.', {
    role,
    text: z.string().min(1),
  }, ({ role, text }) => sendTo(leadId, role, text))
  tool('worker_wait', 'Wait for workers to finish their turn. Returns early when one waits on the user\'s OK, or when the user writes to you. Each finished worker comes back with its reply.', {
    roles: z.array(z.string()).optional().describe('Default: every worker given work'),
    timeoutSec: z.number().min(1).max(1800).optional().describe('Default 120'),
  }, ({ roles, timeoutSec }, signal) => waitFor(leadId, roles, timeoutSec ?? 120, signal))
  tool('worker_read', 'A worker\'s whole chat, or from `since` (an entry index; use `next` from an earlier read). Default: since your last message to it.', {
    role,
    since: z.number().int().min(0).optional(),
  }, ({ role, since }) => {
    const { key, chatId } = worker(leadId, role)
    if (!chatId) throw new Error(`The ${key} hasn't been given work yet.`)
    return chatView(chatId, since)
  })
  tool('worker_stop', 'Stop a worker\'s current turn. Its chat stays; worker_send continues it.', { role }, ({ role }) => {
    const { chatId } = worker(leadId, role)
    if (chatId) chats.interrupt(chatId)
  })
  return s
}

const servers = new Map<string, { server: Server; socks: Set<Socket> }>()
const sockPath = (leadId: string) =>
  isWin ? `\\\\.\\pipe\\those-guys-crew-${createHash('sha1').update(dataDir() + leadId).digest('hex').slice(0, 16)}` : join(dataDir(), `crew-${leadId.slice(0, 8)}.sock`)

/** The orchestrator's server, started on its first turn; how its CLI connects to it. */
export function serve(leadId: string) {
  const path = sockPath(leadId)
  if (!servers.has(leadId)) {
    if (!isWin) rmSync(path, { force: true }) // left over from a crash
    const socks = new Set<Socket>()
    const server = createServer((sock) => {
      if (sandboxed(sock)) return void sock.destroy()
      socks.add(sock)
      const mcp = build(leadId)
      mcp.connect(new StdioServerTransport(sock, sock)).catch(() => sock.destroy())
      sock.on('close', () => (socks.delete(sock), void mcp.close()))
      sock.on('error', () => sock.destroy())
    })
    server.listen(path, () => !isWin && chmodSync(path, 0o600)) // only this user can connect
    servers.set(leadId, { server, socks })
  }
  return stdioFor(path)
}

export function stop(leadId: string) {
  const s = servers.get(leadId)
  if (!s) return
  s.server.close()
  s.socks.forEach((x) => x.destroy())
  servers.delete(leadId)
}
export const stopAll = () => [...servers.keys()].forEach(stop)
