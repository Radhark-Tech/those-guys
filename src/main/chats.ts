import { randomUUID } from 'node:crypto'
import { BrowserWindow, Notification, type WebContents } from 'electron'
import { SOUNDS, isStage, type Sound } from '../shared/types'
import type { Account, AgentEvent, ChatMeta, LogEntry, ModelChoice, Paste, PermissionDecision, PermissionMode, PlanReply, RateLimit } from '../shared/types'
import { load, save, appendLine, readLines, dataDir } from './store'
import { log } from './log'
import { getAccount } from './accounts'
import { buildPack } from './agents/handoff'
import { runClaude, type Live, type RunOptions } from './agents/claude'
import { runCodex } from './agents/codex'
import { modelsFor } from './agents/models'
import { tmpdir } from 'node:os'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { getPrefs } from './look'
import { commandsFor, expandCodexPrompt } from './agents/commands'

let metas: Record<string, ChatMeta> | null = null

/** First line of the first message, cut at a word boundary. Kept long; the UI ellipsizes to fit. */
export function titleOf(text: string, max = 140): string {
  const line = text.trim().split('\n')[0]
  if (line.length <= max) return line
  const cut = line.slice(0, max)
  return cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : max).replace(/[,.;:\s]+$/, '') + '…'
}
const logs = new Map<string, LogEntry[]>()
const running = new Map<string, AbortController>()
/** switches the permission mode of a chat's running Claude turn */
const liveMode = new Map<string, (m: PermissionMode) => void>()
/** adds a message to a chat's running turn */
const steers = new Map<string, Live['steer']>()
const pendingPerms = new Map<string, (d: PermissionDecision) => void>()
const asks = new Map<string, (reply: any) => void>() // questions and plans waiting on the user
let limits: Record<string, RateLimit> = {}
let wc: WebContents | null = null

export const attach = (w: WebContents) => {
  wc = w
  limits = load('limits.json', {})
}
const send = (ch: string, payload: unknown) => {
  if (ch === 'chat:error') log('chat:error', JSON.stringify(payload))
  return wc && !wc.isDestroyed() && wc.send('tg:event', ch, payload)
}
const all = () => (metas ??= load<Record<string, ChatMeta>>('chats.json', {}))
const persist = () => save('chats.json', all())

export function logOf(id: string): LogEntry[] {
  if (!logs.has(id)) logs.set(id, readLines<LogEntry>(`chats/${id}.jsonl`))
  return logs.get(id)!
}

function append(id: string, entry: LogEntry) {
  logOf(id).push(entry)
  appendLine(`chats/${id}.jsonl`, entry)
  send('chat:entry', { chatId: id, entry })
  const needs = entry.t === 'permission' || entry.t === 'question' || entry.t === 'plan'
  if (needs) notifyNeeded(id, entry)
  if (needs && getPrefs().soundDecision) chime(getPrefs().sound)
}

/**
 * Pasted images live in <repo>/.those-guys/pastes, named `<projectId>/<uuid>.<ext>`; only such names resolve.
 * Bare `<uuid>.<ext>` names are from before, kept in userData/images.
 */
const pastesDir = (projectId: string) => join(projectPathOf(projectId), '.those-guys', 'pastes')
export function imagePath(name: string): string | null {
  const m = /^(?:([\w-]+)\/)?([\w-]+\.(?:png|jpeg|gif|webp))$/.exec(name)
  if (!m) return null
  try {
    return m[1] ? join(pastesDir(m[1]), m[2]) : join(dataDir(), 'images', m[2])
  } catch {
    return null // project closed or gone
  }
}
export function saveImage(projectId: string, data: Uint8Array, ext: string): string {
  const file = `${randomUUID()}.${ext}`
  mkdirSync(pastesDir(projectId), { recursive: true })
  writeFileSync(join(pastesDir(projectId), file), data)
  return `${projectId}/${file}`
}
export function pastes(projectId: string): Paste[] {
  const sent = new Map<string, Paste['sent']>()
  for (const meta of Object.values(all()))
    if (meta.projectId === projectId)
      for (const e of logOf(meta.id)) if (e.t === 'user') for (const n of e.images ?? []) sent.set(n, { chatId: meta.id, title: meta.title, text: e.text })
  let files: string[] = []
  try {
    files = readdirSync(pastesDir(projectId))
  } catch {}
  return files
    .map((f) => `${projectId}/${f}`)
    .filter((n) => imagePath(n))
    .map((name) => ({ name, ts: statSync(imagePath(name)!).mtimeMs, sent: sent.get(name) }))
    .sort((a, b) => b.ts - a.ts)
}

const REVIEW = 'Review mode: review the code for this request (bugs, risks, simplifications) and report findings with file:line. Do not edit any files.'

/** macOS's own alert sounds; no audio files to ship. */
export const chime = (sound?: string) => execFile('afplay', [`/System/Library/Sounds/${SOUNDS[sound as Sound] ?? 'Ping'}.aiff`], () => {})

// Held until clicked or closed: a notification that gets garbage-collected loses its click handler.
const shown = new Set<Notification>()
/** The agent is waiting on the user and the app isn't in front: a macOS notification that opens the pane. */
function notifyNeeded(id: string, e: Extract<LogEntry, { t: 'permission' | 'question' | 'plan' }>) {
  const win = wc && !wc.isDestroyed() ? BrowserWindow.fromWebContents(wc) : null
  if (!win || (win.isFocused() && win.isVisible()) || !Notification.isSupported() || getPrefs().notify === false) return
  const meta = all()[id]
  const body = e.t === 'permission' ? `Wants to run ${e.tool}${e.summary ? `: ${e.summary}` : ''}` : e.t === 'question' ? e.questions[0]?.question ?? 'Has a question for you' : 'The plan is ready for your review'
  const n = new Notification({ title: `${meta?.title ?? 'A chat'} needs you`, body: body.slice(0, 180) })
  shown.add(n)
  n.on('click', () => {
    shown.delete(n)
    if (win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    send('chat:reveal', { chatId: id, projectId: meta?.projectId })
  })
  n.on('close', () => shown.delete(n))
  n.show()
}

const update = (id: string, patch: Partial<ChatMeta>) => {
  all()[id] = { ...all()[id], ...patch }
  persist()
  send('chat:meta', all()[id])
}

export function createChat(projectId: string, model: ModelChoice, mode: PermissionMode = 'default'): ChatMeta {
  const meta: ChatMeta = { id: randomUUID(), projectId, title: 'New chat', model, mode, ctx: 0, sessions: {} }
  all()[meta.id] = meta
  persist()
  return meta
}

/** A finished CLI session brought in by the history import: its prompts and replies, resumable with the CLI's own session. */
export function importChat(projectId: string, title: string, model: ModelChoice, sessionId: string, entries: LogEntry[]): ChatMeta {
  const meta: ChatMeta = { id: randomUUID(), projectId, title, model, mode: 'default', ctx: 0, done: true, sessions: { [model.accountId]: { id: sessionId, seenUpTo: entries.length } } }
  all()[meta.id] = meta
  persist()
  entries.forEach((e) => appendLine(`chats/${meta.id}.jsonl`, e))
  return meta
}

/** Every provider session id some chat already owns. */
export const knownSessions = () => new Set(Object.values(all()).flatMap((m) => Object.values(m.sessions).map((s) => s.id)))

export const getChat = (id: string) => ({ meta: all()[id], entries: logOf(id), busy: running.has(id) })
export const getLimits = () => limits

function saveLimit(r: RateLimit) {
  const k = `${r.accountId}:${r.kind}`
  // a status-only event must not wipe the % a /usage reading left
  limits[k] = { ...limits[k], ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) } as RateLimit
  save('limits.json', limits)
  send('limits', limits)
}

/**
 * Codex /status: its 5h and weekly usage, read from Codex's own log after each run. With nothing fresh
 * (no Codex prompt in the last 5h), a one-word prompt on the cheapest model fetches it first.
 */
async function codexStatus(id: string, account: Account) {
  const now = Date.now() / 1000
  const mine = () => Object.values(limits).filter((l) => l.accountId === account.id)
  if (!mine().some((l) => l.kind === 'five_hour' && (l.resetsAt ?? 0) > now)) {
    const luna = modelsFor(account).find((m) => /luna/.test(m.id))?.id ?? all()[id].model.model
    append(id, { t: 'notice', text: `No Codex usage from the last 5h. Asking ${luna} (low) for a fresh reading…`, ts: Date.now() })
    const ctrl = new AbortController()
    running.set(id, ctrl)
    send('chat:busy', { chatId: id, busy: true })
    const no = () => Promise.reject(new Error('not interactive'))
    try {
      await runCodex({ account, model: luna, effort: 'low', mode: 'plan', cwd: tmpdir(), prompt: 'Reply with just: ok', signal: ctrl.signal, emit: () => {}, onSession: () => {}, onRateLimit: saveLimit, askPermission: no, askQuestions: no, askPlan: no })
    } finally {
      running.delete(id)
      send('chat:busy', { chatId: id, busy: false })
    }
  }
  const at = (t?: number) => (t ? new Date(t * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '?')
  const rows = mine().map((l) => `${l.kind.replace('five_hour', '5h').replace('seven_day', 'week')}: ${Math.round((l.utilization ?? 0) * 100)}% used, resets ${at(l.resetsAt)}`)
  append(id, { t: 'notice', text: rows.length ? `Codex usage · ${account.label}\n${rows.join('\n')}` : 'Codex did not report usage. Try again after a prompt.', ts: Date.now() })
}

export function setModel(id: string, model: ModelChoice) {
  const prev = all()[id].model
  update(id, { model })
  if (prev.accountId !== model.accountId || prev.model !== model.model)
    append(id, { t: 'switch', accountId: model.accountId, model: model.model, ts: Date.now() })
}
export function setMode(id: string, mode: PermissionMode) {
  update(id, isStage(mode) ? { mode } : { mode, work: mode })
  liveMode.get(id)?.(mode)
}
/** How Build edits; in plan/review it only takes effect once that stage is left. */
export const setWork = (id: string, work: PermissionMode) => (isStage(all()[id].mode) ? update(id, { work }) : setMode(id, work))
export const setTitle = (id: string, title: string) => update(id, { title })
/** Done stops the agent too: a chat nobody can see anymore must not keep working or asking for permissions. */
export function markDone(id: string) {
  interrupt(id)
  if (all()[id]) update(id, { done: true })
}

export function answerPermission(reqId: string, decision: PermissionDecision) {
  pendingPerms.get(reqId)?.(decision)
}
export function answerAsk(reqId: string, reply: unknown) {
  asks.get(reqId)?.(reply)
}

export function interrupt(id: string) {
  running.get(id)?.abort()
}

/** A message for the turn that's running: the agent takes it in without stopping. False: no turn to take it, send it next. */
export async function steer(id: string, text: string, images: string[] = []): Promise<boolean> {
  const s = steers.get(id)
  const names = images.filter((n) => imagePath(n))
  if (!s || !(await s(text, names.map((n) => imagePath(n)!)))) return false
  append(id, { t: 'user', text, ...(names.length ? { images: names } : {}), ts: Date.now() })
  return true
}

/** One user turn: route it to the chat's current account, resuming or seeding as needed. */
export async function sendMessage(id: string, text: string, opts: { raw?: boolean; images?: string[] } = {}) {
  const meta = all()[id]
  const account = meta && getAccount(meta.model.accountId)
  if (!meta || !account) return send('chat:error', { chatId: id, text: 'That account no longer exists. Pick another model.' })
  if (running.has(id)) return send('chat:error', { chatId: id, text: 'Still working on the last message. Press esc to interrupt.' })
  let cwd: string
  try {
    cwd = projectPathOf(meta.projectId)
  } catch (err: any) {
    return send('chat:error', { chatId: id, text: err?.message ?? String(err) })
  }

  // Slash commands: /compact is the app's; Claude runs its own; Codex exec has none, so its custom prompts are expanded here.
  const slash = !opts.raw && text.trimStart().startsWith('/')
  if (slash && /^\/compact\b/.test(text.trim())) return compact(id)
  if (slash && /^\/plan\b/.test(text.trim())) {
    setMode(id, meta.mode === 'plan' ? meta.work ?? 'default' : 'plan')
    return append(id, { t: 'notice', text: meta.mode === 'plan' ? 'Left plan mode.' : 'Plan mode: the agent plans and makes no edits. /plan again to leave.', ts: Date.now() })
  }
  let body = text
  if (slash && account.provider === 'codex' && /^\/status\b/.test(text.trim())) return codexStatus(id, account)
  if (slash && account.provider === 'codex') {
    const x = expandCodexPrompt(account, text)
    if (x == null) return send('chat:error', { chatId: id, text: `Codex has no ${text.trim().split(/\s/)[0]} here. /status shows your usage (the first time, it sends a quick prompt to Codex). Custom prompts run as /prompts:<name>.` })
    body = x
  }
  // The CLI only parses a command at the very start of the prompt, so nothing may be packed in front of it.
  const direct = slash && account.provider === 'claude'

  if (meta.done) update(id, { done: false }) // picking a finished chat back up
  const before = logOf(id).slice()
  const images = (opts.images ?? []).filter((n) => imagePath(n))
  if (!opts.raw) append(id, { t: 'user', text, ...(images.length ? { images } : {}), ts: Date.now() })
  if (meta.title === 'New chat' && !opts.raw) update(id, { title: titleOf(text) })

  const sess = meta.sessions[account.id]
  // Resume the account's own session and tell it only what it missed; else seed a new session.
  const pack = opts.raw || direct ? '' : buildPack(before, sess ? sess.seenUpTo : 0)
  const asked = meta.mode === 'review' && !direct ? `${REVIEW}\n\n${body}` : body
  const prompt = pack ? `${pack}\n\n---\n\n${asked}` : asked

  const ctrl = new AbortController()
  let ended = false
  let failed = false
  let handoff: ModelChoice | undefined
  const emit = (e: AgentEvent) => {
    if (e.t === 'turn_end') ended = true
    if (e.t === 'error') failed = true
    append(id, { ...e, ts: Date.now() } as LogEntry)
    if (e.t === 'turn_end' && e.ctx != null) update(id, { ctx: e.ctx })
  }
  /** Show something the agent is waiting on; the user's reply (or `aborted` on stop) resolves it and is logged. */
  const ask = <T,>(show: (reqId: string) => AgentEvent, reply: (reqId: string, v: T) => AgentEvent, aborted: T) =>
    new Promise<T>((resolve) => {
      const reqId = randomUUID()
      const done = (v: T) => {
        asks.delete(reqId)
        resolve(v) // first: a failed log write must not leave the agent waiting
        append(id, { ...reply(reqId, v), ts: Date.now() } as LogEntry)
      }
      asks.set(reqId, done)
      ctrl.signal.addEventListener('abort', () => asks.has(reqId) && done(aborted))
      append(id, { ...show(reqId), ts: Date.now() } as LogEntry)
    })
  const o: RunOptions = {
    account,
    model: meta.model.model,
    effort: meta.model.effort,
    mode: meta.mode,
    cwd,
    prompt,
    images: images.map((n) => imagePath(n)!),
    resume: sess?.id,
    signal: ctrl.signal,
    emit,
    onSession: (sid) => update(id, { sessions: { ...all()[id].sessions, [account.id]: { id: sid, seenUpTo: sess?.seenUpTo ?? 0 } } }),
    onRateLimit: saveLimit,
    onLive: (live) => {
      if (live.setMode) liveMode.set(id, live.setMode)
      steers.set(id, live.steer)
    },
    askPermission: (tool, summary) =>
      new Promise<PermissionDecision>((resolve) => {
        const reqId = randomUUID()
        const done = (d: PermissionDecision) => {
          pendingPerms.delete(reqId)
          resolve(d)
          append(id, { t: 'permission_done', reqId, decision: d, ts: Date.now() })
        }
        pendingPerms.set(reqId, done)
        ctrl.signal.addEventListener('abort', () => pendingPerms.has(reqId) && done('deny'))
        append(id, { t: 'permission', reqId, tool, summary, ts: Date.now() })
      }),
    askQuestions: (questions) =>
      ask((reqId) => ({ t: 'question', reqId, questions }), (reqId, answers) => ({ t: 'question_done', reqId, answers }), null),
    askPlan: (plan) =>
      ask<PlanReply>((reqId) => ({ t: 'plan', reqId, plan }), (reqId, reply) => ({ t: 'plan_done', reqId, reply }), { feedback: '' }).then((r) => {
        // a handoff to an account that's gone falls back to this agent implementing
        if ('mode' in r && r.model && !getAccount(r.model.accountId)) r = { mode: r.mode }
        if ('mode' in r) setMode(id, r.mode) // the chat leaves plan mode with Claude
        if ('mode' in r && r.model) handoff = r.model // another model implements once this turn ends
        return r
      }),
  }
  try {
    running.set(id, ctrl)
    send('chat:busy', { chatId: id, busy: true })
    append(id, { t: 'turn_start', accountId: account.id, model: meta.model.model, ts: Date.now() })
    await (account.provider === 'claude' ? runClaude(o) : runCodex(o))
  } catch (err: any) {
    log('agent:error', `${id} ${account.provider}: ${err?.stack ?? err}`)
    if (!ctrl.signal.aborted) emit({ t: 'error', text: err?.message ?? String(err) })
  } finally {
    running.delete(id)
    liveMode.delete(id)
    steers.delete(id)
    // A failed log or save below must not leave the renderer showing the chat as busy.
    try {
      if (ctrl.signal.aborted) emit({ t: 'notice', text: 'Interrupted.' })
      // Only a clean turn counts as delivered. After an error or interrupt the account keeps its old mark,
      // so the next turn hands it the missed context again (a repeat beats a silent gap). A command turn carried no pack either.
      const s = all()[id].sessions[account.id]
      if (s && ended && !failed && !direct && !ctrl.signal.aborted) update(id, { sessions: { ...all()[id].sessions, [account.id]: { ...s, seenUpTo: logOf(id).length } } })
    } finally {
      send('chat:busy', { chatId: id, busy: false })
    }
  }
  if (handoff && !ctrl.signal.aborted) {
    setModel(id, handoff)
    await sendMessage(id, 'Implement the approved plan above.')
  }
}

/**
 * Compact: Claude compacts its own session (/compact). Codex exec has no compact, so the app
 * drops the thread and the next turn starts fresh with the handoff pack (older turns condensed).
 */
/** For fire-and-forget callers (IPC, MCP): a failure shows in the chat instead of vanishing as an unhandled rejection. */
export const sendSafe = (id: string, text: string, images?: string[]) => void sendMessage(id, text, { images }).catch((err) => send('chat:error', { chatId: id, text: err?.message ?? String(err) }))
export const compactSafe = (id: string) => void compact(id).catch((err) => send('chat:error', { chatId: id, text: err?.message ?? String(err) }))

export async function compact(id: string) {
  const meta = all()[id]
  const account = getAccount(meta.model.accountId)
  if (!account) return
  append(id, { t: 'user', text: '/compact', ts: Date.now() })
  if (account.provider === 'claude' && meta.sessions[account.id]) {
    await sendMessage(id, '/compact', { raw: true })
    append(id, { t: 'notice', text: 'Compacted. Claude kept a summary of the conversation.', ts: Date.now() })
  } else {
    const sessions = { ...meta.sessions }
    delete sessions[account.id]
    update(id, { sessions, ctx: 0 })
    append(id, { t: 'notice', text: 'Compacted. The next turn starts a fresh session with a condensed summary of this chat.', ts: Date.now() })
  }
}

/** The slash commands the chat's current agent understands in this project. */
export function commands(id: string) {
  const meta = all()[id]
  const account = meta && getAccount(meta.model.accountId)
  return account ? commandsFor(account, projectPathOf(meta.projectId)) : []
}

/** The project's latest agent reply, with the prompt it answered. */
export function lastExchange(entries: LogEntry[]): { i: number; ask: string; reply: string } | null {
  const i = entries.findLastIndex((e) => e.t === 'text')
  if (i < 0) return null
  const start = entries.findLastIndex((e, j) => j < i && e.t === 'turn_start')
  const reply = entries.slice(start + 1, i + 1).flatMap((e) => (e.t === 'text' ? [e.text] : [])).join('\n')
  const ask = entries.findLast((e, j) => j < start && e.t === 'user')
  return { i, ask: ask?.t === 'user' ? ask.text : '', reply }
}

/** Pulls a JSON array of up to 3 strings out of an agent's reply. */
export function parseSuggestions(text: string): string[] {
  try {
    const a = JSON.parse(/\[[\s\S]*\]/.exec(text)?.[0] ?? '[]')
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()).slice(0, 3) : []
  } catch {
    return []
  }
}

const suggesting = new Map<string, Promise<string[]>>()
/**
 * Follow-ups for a new chat: the agent behind the project's latest reply suggests three next prompts.
 * Cached in <repo>/.those-guys/suggestions.json against that reply, so opening tabs doesn't re-ask.
 */
export function suggestions(projectId: string): Promise<string[]> {
  if (!suggesting.has(projectId)) suggesting.set(projectId, suggest(projectId).catch(() => []).finally(() => suggesting.delete(projectId)))
  return suggesting.get(projectId)!
}

async function suggest(projectId: string): Promise<string[]> {
  let last: { meta: ChatMeta; ts: number; ask: string; reply: string } | null = null
  for (const meta of Object.values(all())) {
    if (meta.projectId !== projectId) continue
    const log = logOf(meta.id)
    const x = lastExchange(log)
    if (x && log[x.i].ts > (last?.ts ?? -1)) last = { meta, ts: log[x.i].ts, ask: x.ask, reply: x.reply }
  }
  if (!last) return []
  const dir = join(projectPathOf(projectId), '.those-guys')
  const file = join(dir, 'suggestions.json')
  const key = `${last.meta.id}:${last.ts}`
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'))
    if (c.key === key && Array.isArray(c.questions)) return c.questions
  } catch {}

  const account = getAccount(last.meta.model.accountId)
  if (!account) return []
  let out = ''
  const no = () => Promise.reject(new Error('not interactive'))
  const prompt = `You just had this exchange with the user in this repo.\n\nUser: ${last.ask.slice(0, 2000)}\n\nYou: ${last.reply.slice(-4000)}\n\nSuggest exactly 3 short follow-up prompts (under 60 characters each) the user is likely to send you next. Do not use any tools. Reply with only a JSON array of 3 strings.`
  const o: RunOptions = { account, model: last.meta.model.model, effort: 'low', mode: 'review', cwd: projectPathOf(projectId), prompt, signal: new AbortController().signal, emit: (e) => { if (e.t === 'text') out += e.text }, onSession: () => {}, onRateLimit: saveLimit, askPermission: async () => 'deny', askQuestions: no, askPlan: no }
  await (account.provider === 'claude' ? runClaude(o) : runCodex(o))
  const questions = parseSuggestions(out)
  if (!questions.length) return []
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.gitignore'), '*\n') // app state, never committed
  writeFileSync(file, JSON.stringify({ key, questions }, null, 2))
  return questions
}

// Set by index.ts so chats can resolve a project's folder without importing the project store.
let projectPathOf: (projectId: string) => string = () => process.cwd()
export const setProjectResolver = (f: (projectId: string) => string) => (projectPathOf = f)

export const stopAll = () => running.forEach((c) => c.abort())
export const workingCount = () => running.size
export const stopProject = (projectId: string) => running.forEach((c, id) => all()[id]?.projectId === projectId && c.abort())
