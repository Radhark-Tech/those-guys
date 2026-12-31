import { turnFacts, type WorkflowFacts } from './eventRuns'
import { codexFast } from './agents/fast'
import { createHash, randomUUID } from 'node:crypto'
import { desktop, dialog, notify, Window, type Page } from '../sidecar/host'
import { closeOrphanQuestions, CLI_NAME, QUICK, REACTIONS, SHIP_TURN, SOUNDS, isStage, pastTeams, reactionOf, type Sound, MEETING_FILES, MEETINGS_INDEX } from '../shared/types'
import type { Recap } from '../shared/contracts'
import { answerAsync, openAsync } from './agents/asyncQuestions'
import type { Account, AgentEvent, ChatMeta, ChromeStatus, DeskCollection, DeskSource, LogEntry, ModelChoice, Paste, PermissionDecision, PermissionMode, PlanReply, Question, RateLimit, WorkflowRun } from '../shared/types'
import { deletedSessions, ownedChats, rememberDetached, removeLocal, retryCleanup } from './sessionDelete'
import { load, save, appendLine, appendLineAsync, appending, flushAppends, readLines, dataDir, replaceFile } from './store'
import { log } from './log'
import { getAccount, listAccounts } from './accounts'
import { packFor, toTurns } from './agents/handoff'
import { checkChrome, chromeEnabled, claudeOnce, claudeUsage, type Live, type RunOptions } from './agents/claude'
import { codexOnce, codexUsage, expandCodexSkill } from './agents/codex'
import { agyOnce, agyUsage } from './agents/antigravity'
import { runAgent } from './agents/turn'
import { codexHome, modelsFor } from './agents/models'
import { outdated, outdatedNow } from './agents/versions'
import { homedir } from 'node:os'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { getPrefs } from './look'
import { distrusted, strange } from './trust'
import { commandsFor, expandCodexPrompt } from './agents/commands'
import { execIn, freshPath, pathFor, which, wslOf } from './platform'
import { dateLocale, limitLabel, t } from '../shared/i18n'
import { brief, getBrain } from './brain'
import { snapshot } from './deskVersions'
import * as outIndex from './outIndex'
import * as sessionLoops from './sessionLoops'
import * as shipping from './ship'

let metas: Record<string, ChatMeta> | null = null

/** First line of the first message, cut at a word boundary. Kept long; the UI ellipsizes to fit. */
export function titleOf(text: string, max = 140): string {
  const line = text.trim().split('\n')[0]
  if (line.length <= max) return line
  const cut = line.slice(0, max)
  return cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : max).replace(/[,.;:\s]+$/, '') + '…'
}
const logs = new Map<string, LogEntry[]>()
const MAX_LOG_CACHE = 16
const logWriteFailures = new Set<string>()
type Running = { ctrl: AbortController; busy: boolean; done: Promise<void>; finish: () => void; next?: (text: string, images: string[], typed: boolean) => Promise<boolean> }
const deleting = new Map<string, Promise<void>>()
const running = new Map<string, Running>()
/** Messages restarting an idle-kept connection: busy while the old one exits, so a wait doesn't take the last reply as this one's. */
const starting = new Set<string>()
function startRunning(id: string, ctrl: AbortController): Running {
  let finish!: () => void
  const run = { ctrl, busy: true, done: new Promise<void>((r) => (finish = r)), finish: () => finish() }
  running.set(id, run)
  send('chat:busy', { chatId: id, busy: true })
  return run
}
/** switches the permission mode of a chat's running Claude turn */
const liveMode = new Map<string, (m: PermissionMode) => void>()
/** adds a message to a chat's running turn */
const steers = new Map<string, (text: string, images: string[], show: () => void, typed: boolean) => Promise<boolean | 'later'>>()
const stoppers = new Map<string, NonNullable<Live['stopTask']>>()
/** Stops a background task (a workflow) of the chat's running turn. */
const goals = new Map<string, NonNullable<Live['setGoal']>>()
/** Sets or changes the chat's /goal, '' ends it: in the running session when there is one, else in a turn of its own. */
export function setGoal(id: string, text: string) {
  const g = all()[id]?.goal
  if (!text && g?.met) return update(id, { goal: undefined }) // over already: only its line goes
  if (goals.get(id)?.(text)) {
    if (text) append(id, { t: 'user', text: `/goal ${text}`, ts: Date.now() })
    else if (g) update(id, { goal: { ...g, ending: true } })
    return
  }
  void sendMessage(id, text ? `/goal ${text}` : '/goal clear', { quiet: !text }).catch((err) => send('chat:error', { chatId: id, text: err?.message ?? String(err) }))
}
export const stopTask = (id: string, taskId: string) => stoppers.get(id)?.(taskId)
const mcps = new Map<string, { accountId: string; cwd: string; mcp: NonNullable<Live['mcp']> }>()
/** The MCP controls of the running Claude turns of this account in this folder. */
export const liveMcp = (accountId: string, cwd: string) => [...mcps.values()].filter((m) => m.accountId === accountId && m.cwd === cwd).map((m) => m.mcp)
const pendingPerms = new Map<string, { where: string; done: (d: PermissionDecision, cancelled?: boolean) => void }>()
const asks = new Map<string, (reply: any) => void>() // questions and plans waiting on the user
let limits: Record<string, RateLimit> = {}
let wc: Page | null = null
let quickWc: Page | null = null // the quick bar (quick.ts): it hears every event and takes the ones it shows

export const attach = (w: Page) => {
  wc = w
  limits = load('limits.json', {})
}
export const attachQuick = (w: Page | null) => (quickWc = w)
const live = (w: Page | null) => (w && !w.destroyed ? w : null)
let tap: ((ch: string, payload: unknown) => void) | null = null
/** Hears every event the windows get (Phone access forwards some to paired phones). */
export const onSend = (f: typeof tap) => (tap = f)
export const send = (ch: string, payload: unknown) => {
  if (ch === 'chat:error') log('chat:error', JSON.stringify(payload))
  try { tap?.(ch, payload) } catch (err) { log('error', `send tap: ${String(err)}`) }
  live(quickWc)?.send(ch, payload)
  return live(wc)?.send(ch, payload)
}
/** To one window only. */
export const sendTo = (to: 'app' | 'quick', ch: string, payload: unknown) => live(to === 'app' ? wc : quickWc)?.send(ch, payload)
/** The app's window (not the quick bar floating beside it). */
export const appWindow = () => (wc && !wc.destroyed ? Window.ofPage(wc) : null)
/** Bring the app's window to the front; false when there's none. */
export function showApp(): boolean {
  const win = appWindow()
  if (!win || win.destroyed) return false
  if (win.minimized) win.restore()
  win.show()
  win.focus()
  return true
}
const all = () => (metas ??= load<Record<string, ChatMeta>>('chats.json', {}))
const persist = () => save('chats.json', all())

export function logOf(id: string): LogEntry[] {
  const cached = logs.get(id)
  if (cached) {
    logs.delete(id)
    logs.set(id, cached)
    return cached
  }
  const entries = closeOrphanQuestions(readLines<LogEntry>(`chats/${id}.jsonl`))
  logs.set(id, entries)
  for (const old of logs.keys()) {
    if (logs.size <= MAX_LOG_CACHE) break
    if (old === id || running.has(old) || appending(`chats/${old}.jsonl`)) continue // re-read with writes still queued, it would miss them
    logs.delete(old)
  }
  return entries
}

/** A line from the app in the chat (a loop's verdicts). */
export const noteIn = (id: string, text: string) => append(id, { t: 'notice', text, ts: Date.now() })
/** A review the app ran, as the chat's review card (what Claude's ReportFindings shows). */
export function findingsIn(id: string, input: object) {
  const tid = randomUUID()
  append(id, { t: 'tool_start', id: tid, name: 'ReportFindings', summary: '', input, ts: Date.now() } as LogEntry)
  append(id, { t: 'tool_result', id: tid, ok: true, summary: '', ts: Date.now() })
}
/** /ship's pull request merged: the line, and under it the offer to mark the chat done and start fresh. */
export const shippedIn = (id: string, text: string, shipped: { pr: number; url: string; base?: string }) => append(id, { t: 'notice', text, shipped, ts: Date.now() })
/** The agent's emoji under your last message (its React tool). */
export function react(id: string, emoji: string) {
  const log = logOf(id)
  if (log.slice(log.findLastIndex((e) => e.t === 'user') + 1).some((e) => e.t === 'react')) return // one per message: the tool and a typed emoji don't both count
  append(id, { t: 'react', emoji, ...(Math.random() < 1 / 3 && { say: true as const }), ts: Date.now() }) // one in three says a few words too
}

function append(id: string, entry: LogEntry) {
  if (!all()[id] || deleting.has(id)) return
  logOf(id).push(entry)
  void appendLineAsync(`chats/${id}.jsonl`, entry).then(() => logWriteFailures.delete(id)).catch((err) => {
    log('chat:write', `${id}: ${err?.message ?? err}`)
    if (!logWriteFailures.has(id)) {
      logWriteFailures.add(id)
      send('chat:error', { chatId: id, text: t('Could not save this chat: {error}', { error: String(err?.message ?? err) }) })
    }
  })
  send('chat:entry', { chatId: id, entry })
  if (entry.t === 'user' && !isCmd(entry.text) && !SHIP_TURN.test(entry.text)) (retitleSoon(id), void describe(id, entry.text))
  if (entry.t === 'turn_end') {
    void flushAppends().catch(() => {})
    turnEnded(id)
  }
  const needs = entry.t === 'permission' || entry.t === 'question' || entry.t === 'plan'
  if (needs) notifyNeeded(id, entry)
  if (needs && getPrefs().soundDecision) chime(getPrefs().sound)
}

/**
 * Pasted images live in <repo>/.those-guys/pastes, named `<projectId>/<uuid>.<ext>`; only such names resolve.
 * Bare `<uuid>.<ext>` names are from before, kept in userData/images.
 */
const pastesDir = (projectId: string) => join(projectPathOf(projectId), '.those-guys', 'pastes')
/** Where agents save files meant for the user; listed in the Artifacts view. */
const outDir = (projectId: string) => join(projectPathOf(projectId), '.those-guys', 'out')
/** A Desk chat's own folder in Desk's out, so each chat's files stay together in Artifacts. */
export const deskOut = (chatId: string) => join(outDir(QUICK), chatId.slice(0, 8))
export const outDirMade = (projectId: string) => (mkdirSync(outDir(projectId), { recursive: true }), outDir(projectId))
export function imagePath(name: string): string | null {
  // an agent's screenshot in Artifacts, attached where it is: `<projectId>/out/<name>`
  const o = /^([\w-]+)\/out\/(.+\.(?:png|jpe?g|gif|webp))$/i.exec(name)
  if (o) return outPath(o[1], o[2])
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
/** A dropped file, in its own folder so the name stays as it was; agents only get to read inside the project. */
export function saveFile(projectId: string, name: string, data: Uint8Array): string {
  const id = randomUUID().slice(0, 8)
  const file = basename(name.replace(/\\/g, '/')).replace(/^\.+$/, '') || 'file'
  mkdirSync(join(pastesDir(projectId), id), { recursive: true })
  writeFileSync(join(pastesDir(projectId), id, file), data)
  return `.those-guys/pastes/${id}/${file}`
}
const IMAGE = /\.(png|jpe?g|gif|webp)$/i
/** The composer's +: the system's picker for files only (macOS has no way to open it on Recents). Images come back as pastes; a file in the project as its path there, any other copied in. */
export async function pickFiles(projectId: string): Promise<{ images: string[]; paths: string[]; big: string[] }> {
  const picked = await dialog.files({})
  const root = projectPathOf(projectId).replace(/\\/g, '/').replace(/\/$/, '')
  const out = { images: [] as string[], paths: [] as string[], big: [] as string[] }
  for (const f of picked) {
    const p = f.replace(/\\/g, '/')
    if (IMAGE.test(p)) out.images.push(saveImage(projectId, readFileSync(f), p.split('.').pop()!.toLowerCase().replace('jpg', 'jpeg')))
    else if (p.startsWith(root + '/')) out.paths.push(p.slice(root.length + 1))
    else if (statSync(f).size > 50 * 1024 * 1024) out.big.push(basename(p))
    else out.paths.push(saveFile(projectId, basename(p), readFileSync(f)))
  }
  return out
}
/** What was dropped on the window: the shell hands the page paths only, and the page's own drop event never comes (see src/bridge/tauri.ts). */
export const droppedFiles = (paths: string[]) => paths.map((p) => {
  const st = statSync(p)
  const dir = st.isDirectory()
  return { size: st.size, dir, data: dir || st.size > 50 * 1024 * 1024 ? undefined : new Uint8Array(readFileSync(p)) }
})
/** A dropped file, `<projectId>/<8 hex>/<name>`: its copy in the pastes folder. */
export function droppedPath(name: string): string | null {
  const m = /^([\w-]+)\/([0-9a-f]{8})\/([^/\\]+)$/.exec(name)
  if (!m || /^\.+$/.test(m[3])) return null
  try {
    return join(pastesDir(m[1]), m[2], m[3])
  } catch {
    return null
  }
}
/** Any of a project's pastes: an image or a dropped file. */
export const pastePath = (name: string) => imagePath(name) ?? droppedPath(name)
export function pastes(projectId: string): Paste[] {
  const sent = new Map<string, Paste['sent']>()
  const said: { text: string; sent: NonNullable<Paste['sent']> }[] = [] // dropped files go by their path in the text
  for (const meta of Object.values(all()))
    if (meta.projectId === projectId)
      for (const e of logs.get(meta.id) ?? readLines<LogEntry>(`chats/${meta.id}.jsonl`)) // not logOf: it would flush the cache
        if (e.t === 'user') {
          const s = { chatId: meta.id, title: meta.title, text: e.text }
          for (const n of e.images ?? []) sent.set(n, s)
          if (e.text.includes('.those-guys/pastes/')) said.push({ text: e.text, sent: s })
        }
  let files: string[] = []
  try {
    for (const d of readdirSync(pastesDir(projectId), { withFileTypes: true }))
      if (!d.isDirectory()) files.push(d.name)
      else if (/^[0-9a-f]{8}$/.test(d.name)) files.push(...readdirSync(join(pastesDir(projectId), d.name)).map((f) => `${d.name}/${f}`))
  } catch {}
  return files
    .map((f) => `${projectId}/${f}`)
    .filter((n) => pastePath(n))
    .map((name) => ({ name, st: statSync(pastePath(name)!) }))
    .filter(({ st }) => st.isFile())
    .map(({ name, st }) => {
      const rel = `.those-guys/pastes/${name.slice(projectId.length + 1)}`
      return { name, ts: st.mtimeMs, size: st.size, sent: sent.get(name) ?? said.findLast((x) => x.text.includes(rel))?.sent }
    })
    .sort((a, b) => b.ts - a.ts)
}
/** What an agent's project in the out folder brings along (installed packages, caches, builds): thousands of files that aren't artifacts. Keep in sync with walk_out in core.rs. */
const NOT_ARTIFACTS = new Set(['node_modules', 'bower_components', '__pycache__', 'venv', 'env', 'site-packages', 'dist-packages', 'vendor', 'target'])
/** Package files, never something made for the user. */
const NOT_ARTIFACT_FILE = /\.(whl|pyc|pyo)$/
/** ponytail: whatever the next language's dependency folder is called, the view never lists more than this; a new name goes in NOT_ARTIFACTS. */
const MAX_OUT = 1000
/** Every file in the out folder, subfolders included (agents group files per task), as `sub/name` paths. Hidden, NOT_ARTIFACTS and virtualenv (any name: it holds pyvenv.cfg) folders aren't even read. */
/** `max`: the view's limit; the index and Clean up read them all (the walk stops where it is, before the newest are sorted first). */
export function outFiles(projectId: string, max = MAX_OUT): { name: string; ts: number; size: number }[] {
  const root = outDir(projectId)
  const files: { name: string; ts: number; size: number }[] = []
  const walk = (rel: string) => {
    let ents: Dirent[] = []
    try {
      ents = readdirSync(join(root, rel), { withFileTypes: true })
    } catch {}
    if (rel && ents.some((d) => d.name === 'pyvenv.cfg')) return
    for (const d of ents) {
      if (files.length >= max) return
      if (d.name.startsWith('.') || d.name.includes('\\') || NOT_ARTIFACTS.has(d.name)) continue // what outPath wouldn't resolve
      const name = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) walk(name)
      else if (!NOT_ARTIFACT_FILE.test(d.name))
        try {
          const st = statSync(join(root, name))
          if (st.isFile()) files.push({ name, ts: st.mtimeMs, size: st.size })
        } catch {}
    }
  }
  walk('')
  return files.sort((a, b) => b.ts - a.ts)
}
/** A project's INDEX.md of its artifacts, as the folder stands now; with `turn`, the files written since it started go down as its chat's first. */
function indexOut(projectId: string, turn?: { since: number; chatId: string }) {
  try {
    // ponytail: more than the view's thousand (its walk stops where it is, so the newest can be past it), still bounded: this runs around every turn
    const dir = outDir(projectId), files = outFiles(projectId, 5000)
    if (turn) outIndex.claim(dir, files, turn.since, { id: turn.chatId, title: all()[turn.chatId]?.title ?? '' })
    outIndex.write(dir, files, (id) => all()[id]?.title)
  } catch (err: any) {
    log('artifacts', `index ${projectId}: ${err?.message ?? err}`) // a project whose folder is gone
  }
}
/** A file in a project's out folder, maybe in a subfolder; no `..` or hidden parts, so nothing outside it resolves. */
export function outPath(projectId: string, name: string): string | null {
  if (!name || name.includes('\\') || name.split('/').some((s) => !s || s.startsWith('.'))) return null
  try {
    return join(outDir(projectId), name)
  } catch {
    return null
  }
}
/** A file the Artifacts view lists: one of the project's pastes, or an out file. */
export const artifactPath = (projectId: string, name: string) =>
  name.startsWith(`${projectId}/`) ? pastePath(name) : outPath(projectId, name)

const REVIEW = 'Review mode: review the code for this request (bugs, risks, simplifications) and report findings with file:line. Do not edit any files.'

/** macOS's own alert sounds; no audio files to ship. ponytail: silent on Windows, where the notification itself chimes */
export const chime = (sound?: string) => process.platform === 'darwin' && execFile('afplay', [`/System/Library/Sounds/${SOUNDS[sound as Sound] ?? 'Ping'}.aiff`], () => {})

// Set by index.ts: a loop's run waiting on you goes in the bell (loops.ts).
let loopNeeds: (id: string, what: string) => void = () => {}
export const onLoopNeeds = (f: typeof loopNeeds) => (loopNeeds = f)

/** The agent is waiting on the user and the app isn't in front: a macOS notification that opens the pane. */
function notifyNeeded(id: string, e: Extract<LogEntry, { t: 'permission' | 'question' | 'plan' }>) {
  if (all()[id]?.loop) loopNeeds(id, e.t === 'permission' ? (e.summary ? t('Wants to run {tool}: {summary}', { tool: e.tool, summary: e.summary }) : t('Wants to run {tool}', { tool: e.tool })) : e.t === 'question' ? e.questions[0]?.question ?? t('Has a question for you') : t('The plan is ready for your review'))
  const win = appWindow()
  if (!win || (win.focused && win.visible) || getPrefs().notify === false) return
  const meta = all()[id]
  const body = e.t === 'permission' ? (e.summary ? t('Wants to run {tool}: {summary}', { tool: e.tool, summary: e.summary }) : t('Wants to run {tool}', { tool: e.tool })) : e.t === 'question' ? e.questions[0]?.question ?? t('Has a question for you') : t('The plan is ready for your review')
  notify({ title: t('{title} needs you', { title: meta?.title ?? t('A chat') }), body: body.slice(0, 180) }, () => {
    if (showApp()) send('chat:reveal', { chatId: id, projectId: meta?.projectId })
  })
}

/** A reply finished and the app isn't in front: a macOS notification with its last words that opens the pane. */
function notifyDone(id: string) {
  const win = appWindow()
  if (!win || (win.focused && win.visible)) return
  const meta = all()[id]
  const last = logOf(id).findLast((e) => e.t === 'text')
  notify({ title: t('{title} is done', { title: meta?.title ?? t('A chat') }), body: last?.t === 'text' ? last.text.slice(0, 180) : '' }, () => {
    if (showApp()) send('chat:reveal', { chatId: id, projectId: meta?.projectId })
  })
}

export const update = (id: string, patch: Partial<ChatMeta>) => {
  if (!Object.hasOwn(all(), id)) return
  if (patch.sessions) rememberDetached(all()[id].sessions, patch.sessions)
  all()[id] = { ...all()[id], ...patch }
  persist()
  send('chat:meta', all()[id])
}

/** A chat in files someone else may have written (a PR's checkout, a synced meeting, Desk's folder, which may be synced, a project you don't trust): agent settings found there aren't loaded, whatever its mode. */
export const untrustedIn = (m: ChatMeta) => !!(m.untrusted || m.ask || m.pr || m.meetingId || m.meetingsAsk || m.projectId === QUICK || distrusted(m.projectId) || (m.cwd && strange(m.cwd)))

export function createChat(projectId: string, model: ModelChoice, mode: PermissionMode = 'auto', extra: Pick<ChatMeta, 'title' | 'workflowId' | 'cwd' | 'meetingId' | 'team' | 'lead' | 'pr' | 'ask' | 'dirs' | 'meetingsAsk' | 'loop' | 'followUp' | 'untrusted'> = { title: 'New chat' }): ChatMeta {
  const meta: ChatMeta = { id: randomUUID(), projectId, model, mode, ctx: 0, sessions: {}, ...extra }
  all()[meta.id] = meta
  persist()
  return meta
}

/** A finished CLI session brought in by the history import: its prompts and replies, resumable with the CLI's own session. */
export function importChat(projectId: string, title: string, model: ModelChoice, sessionId: string, entries: LogEntry[]): ChatMeta {
  const meta: ChatMeta = { id: randomUUID(), projectId, title, model, mode: 'auto', ctx: 0, done: true, sessions: { [model.accountId]: { id: sessionId, seenUpTo: entries.length } } }
  all()[meta.id] = meta
  persist()
  entries.forEach((e) => appendLine(`chats/${meta.id}.jsonl`, e))
  return meta
}

/**
 * A copy of the chat to take another way from here: its log up to the last finished turn and a session of its own.
 * Claude and Codex branch their session off on the copy's first turn; the other agents start afresh, handed the log as a pack.
 */
export function forkChat(id: string, note?: string): ChatMeta {
  const src = all()[id]
  if (!src) throw new Error(t('That chat no longer exists.'))
  const log = logOf(id)
  // ponytail: a working chat's Claude/Codex session already holds part of the unfinished turn the copy leaves out; cut at Codex's lastTurnId if that confuses
  const end = isBusy(id) ? log.findLastIndex((e) => e.t === 'turn_end') + 1 : log.length
  const sessions: ChatMeta['sessions'] = {}
  for (const [acct, s] of Object.entries(src.sessions)) {
    const p = getAccount(acct)?.provider
    if (p === 'claude' || p === 'codex') sessions[acct] = { ...s, seenUpTo: Math.min(s.seenUpTo, end), fork: true }
  }
  const { scheduled, queue, held, done, lead, pastTeam, ...rest } = src // a worker's copy is a chat of its own
  const meta: ChatMeta = { ...rest, id: randomUUID(), title: t('{title} (fork)', { title: src.title }), sessions }
  if (meta.team) meta.team = { ...meta.team, chats: {} } // its workers start afresh: the ones it names are the original's
  all()[meta.id] = meta
  persist()
  const copied = log.slice(0, end)
  copied.forEach((e) => appendLine(`chats/${meta.id}.jsonl`, e))
  logs.set(meta.id, copied)
  append(meta.id, { t: 'notice', text: note ?? t('Forked from “{title}”.', { title: src.title }), ts: Date.now() })
  return meta
}

/**
 * Editing user message `index`: the log is cut just before it and each agent session that took part from there on is
 * dropped, so the resent message (the renderer sends it next) starts that agent afresh with the kept log as its handoff
 * pack; the others are told only what they missed, as always. Files the dropped turns changed stay as they are.
 * ponytail: Claude could resume at the kept turn's last chain entry (resumeSessionAt) and keep its tool results; worth it if the pack loses too much
 */
export async function editMessage(id: string, index: number) {
  const meta = all()[id]
  if (!meta) throw new Error(t('That chat no longer exists.'))
  if (isBusy(id)) throw new Error(t('Stop the chat first (esc), then edit.'))
  const log = logOf(id)
  if (log[index]?.t !== 'user') throw new Error(t('That message is no longer in the chat.'))
  await flushAppends()
  if (!all()[id] || deleting.has(id)) throw new Error(t('That chat no longer exists.'))
  const kept = closeOrphanQuestions(log.slice(0, index))
  const took = new Set(log.slice(index).flatMap((e) => (e.t === 'turn_start' ? [e.accountId] : [])))
  mkdirSync(join(dataDir(), 'chats'), { recursive: true })
  writeFileSync(chatLogFile(id) + '.tmp', kept.map((e) => JSON.stringify(e) + '\n').join(''))
  replaceFile(chatLogFile(id) + '.tmp', chatLogFile(id))
  logs.set(id, kept)
  const sessions = Object.fromEntries(Object.entries(meta.sessions).filter(([acct, s]) => !took.has(acct) && s.seenUpTo <= index))
  update(id, { sessions, rewrite: randomUUID().slice(0, 8), ...(took.size && { ctx: 0 }) } as Partial<ChatMeta>) // rewrite: sync.ts takes the cut log over the longer synced one
}

const RECAP = 'You remind a developer what a chat with their coding agent was about, now that they come back to it after a while. ' +
  'Reply with exactly these four lines and nothing else, written in the language the user wrote in (keep the words Goal, Done, Waiting and Next as they are):\n' +
  'Goal: <one sentence: what they are doing, naming the concrete thing>\n' +
  'Done: <what got done so far, short, comma-separated>\n' +
  'Waiting: <what is still open: a question the agent asked them, a failing check, an unanswered review; none if nothing is>\n' +
  'Next: <the prompt they would most likely send next, under 12 words, in their own voice; none if the work is finished>'
/** The branch's PR, as one line for the recap: its checks and the reviews and comments on it. '' with none (or no gh). */
async function prLine(cwd: string): Promise<string> {
  if (!which('gh')) freshPath()
  const r = await execIn('gh', ['pr', 'view', '--json', 'number,state,statusCheckRollup,reviews,comments'], { cwd, timeout: 15_000 }).catch(() => null)
  if (!r) return ''
  try {
    const pr = JSON.parse(r.stdout)
    const checks: any[] = pr.statusCheckRollup ?? []
    const state = (c: any) => String(c.conclusion || c.state || c.status || '').toUpperCase()
    const ci = !checks.length ? '' : checks.some((c) => /FAIL|ERROR|CANCEL|TIMED/.test(state(c))) ? 'checks failing' : checks.some((c) => /PENDING|QUEUED|IN_PROGRESS|EXPECTED/.test(state(c))) ? 'checks running' : 'checks passed'
    const notes = [...(pr.reviews ?? []), ...(pr.comments ?? [])].filter((x: any) => x.body?.trim() || x.state === 'CHANGES_REQUESTED')
    const who = [...new Set(notes.map((x: any) => `@${x.author?.login ?? '?'}`))].join(', ')
    return [`#${pr.number} ${String(pr.state).toLowerCase()}`, ci, notes.length ? `${notes.length} review comment${notes.length > 1 ? 's' : ''} from ${who}` : ''].filter(Boolean).join(', ')
  } catch {
    return ''
  }
}
/** A chat picked back up: what it's about, done and waiting, written by the cheapest model there is. null with none. */
export async function recap(id: string): Promise<Recap | null> {
  const meta = all()[id]
  if (!meta) return null
  const said = logOf(id).flatMap((e) => (e.t === 'user' ? [`User: ${e.text}`] : e.t === 'text' ? [`Agent: ${e.text}`] : e.t === 'tool_start' && /^(Edit|Write|MultiEdit)$/.test(e.name) ? [`(edited ${e.summary})`] : [])).slice(-40).map((s) => s.slice(0, 800))
  if (!said.some((s) => s.startsWith('Agent:'))) return null
  const pr = meta.projectId && meta.projectId !== QUICK ? await prLine(cwdOf(meta)) : ''
  const out = await cheapOnce(RECAP, `${pr ? `The pull request of the branch the chat works on: ${pr}\n\n` : ''}The chat:\n${said.join('\n')}`).catch((err) => (log('chats', `recap ${id}: ${err?.message ?? err}`), ''))
  const line = (k: string) => new RegExp(`^\\W*${k}\\W*:\\s*(.+)$`, 'mi').exec(out)?.[1].trim()
  const none = (s?: string) => (!s || /^(none|nada|nenhum[a]?|-)\.?$/i.test(s) ? undefined : s)
  const goal = line('Goal')
  if (!goal) return null
  return { goal, done: line('Done') ?? '', waiting: none(line('Waiting')), next: none(line('Next'))?.replace(/^["'“]|["'”]$/g, '') }
}

/* ---------- sync (sync.ts): a chat travels as its log plus the meta that isn't tied to this computer ---------- */

let turnEnded = (_id: string) => {}
export const onTurnEnd = (f: (id: string) => void) => (turnEnded = f)
export const allChats = () => Object.values(all())
/** Its turn is running, so `sendMessage` would refuse another; one sent during a hand-off waits for it instead. */
export const midTurn = (id: string) => !handing.has(id) && !!running.get(id)?.busy
export const isBusy = (id: string) => deleting.has(id) || !!running.get(id)?.busy || starting.has(id) || handing.has(id)
export const flushLogs = () => flushAppends()
export const chatLogFile = (id: string) => join(dataDir(), 'chats', `${id}.jsonl`)
/** A chat from another computer, or this one's copy replaced by a longer one from there; an open pane reloads it. */
export function putSynced(meta: ChatMeta, log: string) {
  const had = all()[meta.id]
  if (had) rememberDetached(had.sessions, meta.sessions)
  mkdirSync(join(dataDir(), 'chats'), { recursive: true })
  writeFileSync(chatLogFile(meta.id) + '.tmp', log)
  replaceFile(chatLogFile(meta.id) + '.tmp', chatLogFile(meta.id))
  logs.delete(meta.id)
  // an idle connection (kept for background shells) never saw the new turns: the next message starts a fresh one, which gets them
  const r = running.get(meta.id)
  if (r) r.next = async () => (r.ctrl.abort(), false)
  all()[meta.id] = meta
  persist()
  if (had) send('chat:reload', { chatId: meta.id })
}

/** Every provider session id some chat already owns. */
export const knownSessions = () => new Set([...deletedSessions().cli, ...allChats().flatMap((m) => Object.values(m.sessions).map((s) => s.id))])

export const getChat = (id: string) => ({ meta: all()[id], entries: logOf(id), busy: isBusy(id) })

type RunLog = { at: number; needs: boolean; end?: LogEntry['t'] }
function runLog(log: LogEntry[]): RunLog {
  const answered = new Set(log.flatMap((e) => (e.t === 'permission_done' || e.t === 'question_done' || e.t === 'plan_done' ? [e.reqId] : [])))
  const needs = log.some((e) => (e.t === 'permission' || e.t === 'question' || e.t === 'plan') && !answered.has(e.reqId))
  const end = log.findLast((e) => e.t === 'turn_end' || e.t === 'error' || (e.t === 'notice' && e.text === 'Interrupted.'))
  return { at: log[0]?.ts ?? 0, needs, end: end?.t }
}
/** A running chat waits on the user: a permission, a question or a plan not answered yet. */
export const needsYou = (id: string) => isBusy(id) && runLog(logOf(id)).needs
/** What runsOf read from a log file, by chat, with the file's size and time it read: the scheduler asks every minute and most runs are long over. */
const runLogs = new Map<string, RunLog & { key: string }>()
/** A workflow's runs, newest first: how each one ended, read from its log. */
export function runsOf(workflowId: string, max = 20): WorkflowRun[] {
  const metas = Object.values(all()).filter((m) => m.workflowId === workflowId)
  // a loop's agent step (Then) is its own chat in the run's folder, named after the run's ticket: it goes under that run
  const parent = (m: ChatMeta) => !m.loop && metas.find((p) => p.loop && cwdOf(p) === cwdOf(m) && (!p.loop.item || m.title.startsWith(`${p.loop.item.ref} · `)))
  const steps = new Map<string, string[]>()
  for (const m of metas) {
    const p = parent(m)
    if (p) steps.set(p.id, [...(steps.get(p.id) ?? []), m.id])
  }
  const stepIds = new Set([...steps.values()].flat())
  const byId = new Map(runsWhere((m) => stepIds.has(m.id), Infinity).map((r) => [r.chatId, r]))
  return runsWhere((m) => m.workflowId === workflowId && !stepIds.has(m.id), max)
    .map((r) => (steps.has(r.chatId) ? { ...r, steps: steps.get(r.chatId)!.map((id) => byId.get(id)!).filter(Boolean).map(({ chatId, status, at }) => ({ chatId, status, at })) } : r))
}
/** The sessions that follow up on a loop's runs, newest first, read like its runs. */
export const followUpsOf = (loopId: string) => runsWhere((m) => m.followUp?.loopId === loopId, 20)
function runsWhere(pick: (m: ChatMeta) => boolean, max: number): WorkflowRun[] {
  return Object.values(all())
    .filter(pick)
    .map((m) => {
      const cached = logs.get(m.id) // a log in memory is current (writes may still be queued); not logOf: reading every run would flush the cache
      let r: RunLog
      if (cached) r = runLog(cached)
      else {
        const st = statSync(chatLogFile(m.id), { throwIfNoEntry: false })
        const key = `${st?.size}:${st?.mtimeMs}`
        let had = runLogs.get(m.id)
        if (had?.key !== key) runLogs.set(m.id, (had = { ...runLog(readLines<LogEntry>(`chats/${m.id}.jsonl`)), key }))
        r = had
      }
      const status: WorkflowRun['status'] = running.get(m.id)?.busy ? (r.needs ? 'needs' : 'running') : r.end === 'turn_end' ? 'ok' : r.end === 'error' ? 'error' : 'stopped'
      return { chatId: m.id, cwd: cwdOf(m), projectId: m.projectId, at: r.at, status, ...(m.loop ? { loop: m.loop } : {}), ...(m.followUp ? { followUp: { title: m.title, runs: m.followUp.runs } } : {}) }
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, max)
}
export const getLimits = () => limits

function saveLimit(r: RateLimit) {
  const k = `${r.accountId}:${r.kind}`
  // a status-only event must not wipe the % a /usage reading left
  limits[k] = { ...limits[k], ...Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) } as RateLimit
  save('limits.json', limits)
  send('limits', limits)
  fresh = Date.now()
}

const usageFor = (a: Account) => (a.provider === 'codex' ? codexUsage(a) : a.provider === 'antigravity' ? agyUsage(a) : claudeUsage(a))

/** Every account's usage, asked of its CLI (no prompt is sent); a refresh already under way is shared. */
let refreshing: Promise<void> | null = null
let fresh = 0 // when usage last came in, from a chat turn or a refresh
export function refreshLimits(): Promise<void> {
  return (refreshing ??= Promise.all(listAccounts().filter((a) => a.provider !== 'opencode').map((a) => // OpenCode reports no plan limits
    usageFor(a).then((rows) => rows.forEach(saveLimit), (e) => log('limits', `${a.id}: ${e.message}`)),
  )).then(() => {
    fresh = Date.now()
    refreshing = null
  }))
}
// with no chat turn or popup reading in the last 30 minutes, the bar refreshes itself
setInterval(() => Date.now() - fresh >= 30 * 60_000 && void refreshLimits(), 60_000).unref()

/** /status: the chat's model and mode, and the account's 5h and weekly usage, read fresh (neither CLI runs its own outside the terminal). */
async function status(id: string, account: Account) {
  const meta = all()[id]
  append(id, { t: 'user', text: '/status', ts: Date.now() })
  const rows = account.provider === 'opencode' ? [] : await usageFor(account).catch((e) => (log('limits', `${account.id}: ${e.message}`), []))
  rows.forEach(saveLimit)
  const at = (t?: number) => (t ? new Date(t * 1000).toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '?')
  const text = rows.map((l) => t('{kind}: {pct}% used, resets {at}', { kind: limitLabel(l.kind), pct: Math.round((l.utilization ?? 0) * 100), at: at(l.resetsAt) }))
  append(id, { t: 'notice', text: [`${account.label} · ${[meta.model.model, meta.model.effort, meta.mode].filter(Boolean).join(' · ')}`, ...(text.length ? text : [t('No plan usage reported.')])].join('\n'), ts: Date.now() })
}

/** /help, /memory, /export, /add-dir: the CLI only has these in its terminal UI (Codex exec has none), so the app answers them. */
async function appCommand(id: string, meta: ChatMeta, account: Account, cwd: string, cmd: string, arg: string) {
  append(id, { t: 'user', text: `/${cmd}${arg ? ' ' + arg : ''}`, ts: Date.now() })
  const say = (text: string) => append(id, { t: 'notice', text, ts: Date.now() })
  const claude = account.provider === 'claude'
  if (cmd === 'help') {
    const cs = await commandsFor(account, cwd, untrustedIn(meta))
    return say(`${cs.map((c) => `/${c.name}${c.argumentHint ? ' ' + c.argumentHint : ''}  ${c.description.split('\n')[0].slice(0, 90)}`).join('\n')}\n\n${t('Commands only the terminal runs (/permissions, /hooks, /plugin…) offer to open in a shell pane.')}`)
  }
  if (cmd === 'memory') {
    const file = claude ? 'CLAUDE.md' : 'AGENTS.md'
    const home = { claude: account.configDir ?? join(homedir(), '.claude'), codex: codexHome(account), opencode: join(homedir(), '.config', 'opencode'), antigravity: join(homedir(), '.gemini') }[account.provider]
    const user = join(home, account.provider === 'antigravity' ? 'GEMINI.md' : file) // agy's own is ~/.gemini/GEMINI.md
    const path = arg === 'user' ? user : join(cwd, file)
    if (!existsSync(path)) writeFileSync(path, '')
    // the Code view only opens project files; the user's own memory opens in the default editor
    if (arg !== 'user' && meta.projectId) send('code:open', { projectId: meta.projectId, path })
    else void desktop.openPath(path)
    return say(arg === 'user' ? t('Opened {path}.', { path }) : t('Opened {path}. Your memory for every project: /memory user ({user}).', { path, user }))
  }
  if (cmd === 'export') {
    const dir = meta.projectId ? outDir(meta.projectId) : cwd
    mkdirSync(dir, { recursive: true })
    const slug = meta.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'chat'
    const path = join(dir, `chat-${new Date().toISOString().slice(0, 10)}-${slug}.md`)
    // what was said and done up to the /export line itself
    const md = toTurns(logOf(id).slice(0, -1)).map((t) => `## ${t.who}\n\n${t.lines.map((l) => l.text).join('\n\n')}`).join('\n\n')
    writeFileSync(path, `# ${meta.title}\n\n${md}\n`)
    return say(meta.projectId ? t('Exported to {path} (in Artifacts).', { path }) : t('Exported to {path}.', { path }))
  }
  // the picker owns these: run in the session they'd change it behind the picker's back
  if (cmd === 'model' || cmd === 'effort') return say(t('Pick the model and effort in the model picker under the message box.'))
  if (cmd === 'rename') return arg ? setTitle(id, arg.slice(0, 140), true) : say(t('Usage: /rename <name>. Names this chat.'))
  if (cmd === 'permissions' || cmd === 'hooks') {
    // ponytail: the settings file itself, no rules editor; build one if editing JSON by hand gets old
    if (account.provider !== 'claude' && account.provider !== 'codex') return say(t('/{cmd} is for Claude and Codex chats.', { cmd }))
    const mine = claude ? join(account.configDir ?? join(homedir(), '.claude'), 'settings.json') : join(codexHome(account), 'config.toml')
    const path = claude && arg === 'project' ? join(cwd, '.claude', 'settings.json') : mine
    if (!existsSync(path)) (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, claude ? '{}\n' : ''))
    if (path !== mine && meta.projectId) send('code:open', { projectId: meta.projectId, path })
    else void desktop.openPath(path)
    const where = claude ? (cmd === 'hooks' ? t('Hooks are under "hooks".') : t('Allow, ask and deny rules are under "permissions".')) : cmd === 'hooks' ? t('Hooks are under [hooks].') : t('What Codex may do is approval_policy and sandbox_mode.')
    return say(`${t('Opened {path}.', { path })} ${where}${claude && arg !== 'project' ? ' ' + t("This project's own: /{cmd} project.", { cmd }) : ''}`)
  }
  if (cmd === 'chrome') {
    if (!claude) return say(t('/chrome is for Claude chats.'))
    const status = await chrome(id, arg === 'off' ? 'off' : 'connect')
    if (status === 'unavailable') return say(t('Claude in Chrome is unavailable for this chat.'))
    return say(status === 'off' ? t('Chrome is off for this chat from the next message.') : t('Chrome is on for this chat. Finish connecting in Chrome, then return here.'))
  }
  // add-dir
  if (account.provider === 'codex') return say(t('Codex works in the project folder only; /add-dir is for the other agents.'))
  if (!arg) return say(meta.dirs?.length ? `${t('Extra folders:')}\n${meta.dirs.join('\n')}` : t('Usage: /add-dir <folder>. Lets the agent read and edit a folder outside this project.'))
  const dir = resolve(cwd, arg.replace(/^~(?=\/|$)/, homedir()))
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return say(t('No folder at {dir}.', { dir }))
  if (!meta.dirs?.includes(dir)) update(id, { dirs: [...(meta.dirs ?? []), dir] })
  say(t('Added {dir}. The agent can use it from the next message.', { dir }))
}

/** Each check starts a Claude CLI: a recent or running one answers again, per chat, unless it's asked for afresh. */
const chromeChecks = new Map<string, { key: string; at: number; done: boolean; status: Promise<ChromeStatus> }>()
const CHROME_CHECK_TTL = 60_000

/** Claude in Chrome for a chat: connect (opens the extension's reconnect page), off, or its status (`check`: not a cached one). */
export async function chrome(id: string, action?: 'connect' | 'off' | 'check'): Promise<ChromeStatus> {
  const meta = all()[id]
  const account = meta && getAccount(meta.model.accountId)
  if (account?.provider !== 'claude') return 'unavailable'
  if (action === 'off') {
    chromeChecks.delete(id)
    update(id, { chrome: false })
    return 'off'
  }
  const cwd = cwdOf(meta)
  if (wslOf(cwd)) return 'unavailable'
  if (action === 'connect') {
    chromeChecks.delete(id)
    update(id, { chrome: true }) // on from the next message, whichever browser the extension lives in
    const url = 'https://clau.de/chrome/reconnect'
    // Google Chrome first: the extension picks this page up there. Another build or browser (Beta, Canary, Edge…): the default browser.
    const chromeApp = process.platform === 'win32' ? execIn('cmd.exe', ['/d', '/c', 'start', 'chrome.exe', url], { timeout: 8000 })
      : process.platform === 'darwin' ? execIn('/usr/bin/open', ['-b', 'com.google.Chrome', url], { timeout: 8000 })
      : Promise.reject(new Error('no Chrome lookup here'))
    const opened = await chromeApp.then(() => true, () => desktop.open(url).then(() => true, () => false))
    if (!opened) throw new Error(t('Chrome is on for this chat, but no browser opened. Open {url} in the browser with the Claude extension.', { url }))
    return 'unknown' // the browser is now open for the user to connect
  }
  if (!chromeEnabled(account, meta.chrome)) return 'off'
  const key = `${account.id}\n${cwd}\n${untrustedIn(meta)}`
  const last = chromeChecks.get(id)
  if (last?.key === key && (!last.done || (action !== 'check' && Date.now() - last.at < CHROME_CHECK_TTL))) return last.status
  const check = { key, at: Date.now(), done: false, status: checkChrome(account, cwd, untrustedIn(meta)) }
  void check.status.finally(() => ((check.at = Date.now()), (check.done = true)))
  chromeChecks.set(id, check)
  return check.status
}

/** /mcp: the CLIs only run it in their terminal UI, so the chat shows a card of the servers to reconnect, sign in or switch. Never stops a running turn. */
function mcpCommand(id: string, account: Account) {
  append(id, { t: 'user', text: '/mcp', ts: Date.now() })
  append(id, { t: 'mcp', accountId: account.id, ts: Date.now() })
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
/** `pinned`: the user named it, so it stops following the conversation. */
export const setTitle = (id: string, title: string, pinned = false) => update(id, pinned ? { title, titlePinned: true } : { title })

const TITLE = 'You name chats between a developer and a coding agent. Given the current title and the user\'s messages (oldest first), reply with a title for what the user is trying to get done right now: judge mostly by the latest messages, earlier ones are context. ' +
  '3 to 7 words, sentence case, no quotes, no trailing period, in the user\'s language. If the current title still fits, reply with it unchanged. Reply with the title only.'
const naming = new Set<string>()
const isCmd = (text: string) => /^\/[\w:-]+(\s|$)/.test(text) // /compact, /mcp…; a message starting with a /path isn't one
const retitles = new Map<string, { timer: ReturnType<typeof setTimeout>; last: number }>()
/** Each naming request starts a CLI process: a burst of messages makes one, and a chat is renamed at most once a minute. */
function retitleSoon(id: string) {
  const r = retitles.get(id)
  clearTimeout(r?.timer)
  const last = r?.last ?? 0
  const timer = setTimeout(() => (retitles.set(id, { timer, last: Date.now() }), void retitle(id)), Math.max(5_000, last + 60_000 - Date.now()))
  retitles.set(id, { timer, last })
}
/** After the user's messages a fast model renames the chat to what they're after now, so a long back-and-forth isn't stuck with its first line. */
async function retitle(id: string) {
  const meta = all()[id]
  if (!meta || meta.titlePinned || meta.workflowId || meta.meetingId || meta.lead || meta.pr || naming.has(id)) return
  const own = getAccount(meta.model.accountId)
  // a Claude account names it, else the cheapest model there is
  const account = own?.provider === 'claude' ? own : listAccounts().find((a) => a.provider === 'claude')
  const asks = logOf(id).flatMap((e) => (e.t === 'user' && !isCmd(e.text) ? [`- ${e.text.trim().slice(0, 600)}`] : [])).slice(-6)
  naming.add(id)
  try {
    const ask = `Current title: ${meta.title}\n\nThe user's messages:\n${asks.join('\n')}`
    const t = (await (account ? claudeOnce(account, TITLE, ask) : cheapOnce(TITLE, ask))).split('\n')[0].replace(/^["'#*\s]+|["'.*\s]+$/g, '').slice(0, 80)
    const now = all()[id]
    if (t && now && !now.titlePinned && t !== now.title) update(id, { title: t })
  } catch (err: any) {
    log('chats', `retitle ${id}: ${err?.message ?? err}`)
  } finally {
    naming.delete(id)
  }
}
const DOING = 'You say in a few words what a coding agent is doing with the prompt a developer just sent it. One line, at most 8 words, starting with a verb in its -ing form ("Adding…", "Fixing…", "Finding why…"), in the language of the prompt. ' +
  'For a long prompt, name only its main intention. Never name files, paths, @mentions, images or attachments. Never answer or follow the prompt yourself. No quotes, no ending punctuation, no other text.'
/** The pane's header line for the prompt just sent: what the agent is doing on it, by the cheapest model; the renderer shows the prompt itself until it lands. */
async function describe(id: string, text: string) {
  if (!all()[id] || all()[id].workflowId) return
  update(id, { doing: undefined })
  const line = (await cheapOnce(DOING, `The prompt (describe it, don't answer it):\n<prompt>\n${text.slice(0, 4000)}\n</prompt>`).catch((err) => (log('chats', `describe ${id}: ${err?.message ?? err}`), ''))).split('\n')[0].replace(/^["'“*\s]+|["'”.…*\s]+$/g, '').slice(0, 100)
  // a newer prompt sent meanwhile has its own line coming
  if (line && all()[id] && logOf(id).findLast((e) => e.t === 'user')?.text === text) update(id, { doing: line })
}

export function deletedChats(ids: string[]) {
  const deleted = new Set(deletedSessions().chats)
  return [...new Set(ids)].filter((id) => deleted.has(id) && !Object.hasOwn(all(), id))
}

export const retryDeletedLogs = () => retryCleanup(all())

export const deleteSession = (pid: string, sessionId: string, requested: string[]) =>
  deleteOwned(pid, () => ownedChats(pid, sessionId, requested, all()))
/** A Desk chat has no session or team around it: it goes alone. */
export const deleteDeskChat = (id: string) =>
  deleteOwned(QUICK, () => {
    if (!Object.hasOwn(all(), id) || all()[id].projectId !== QUICK) throw new Error(t('That chat no longer exists.'))
    return [id]
  })

async function deleteOwned(pid: string, owned: () => string[]) {
  const ids = owned()
  if (!ids.length) return { removed: [] }
  if (ids.some((id) => deleting.has(id))) throw new Error(t('That chat no longer exists.'))
  let finish!: () => void
  const settled = new Promise<void>((resolve) => { finish = resolve })
  ids.forEach((id) => deleting.set(id, settled))
  try {
    const stopped = ids.map((id) => {
      const run = running.get(id)
      interrupt(id)
      completing.get(id)?.abort()
      clearTimeout(timers.get(id))
      timers.delete(id)
      clearTimeout(retitles.get(id)?.timer)
      retitles.delete(id)
      if (all()[id]?.team) crew.stop(id)
      return run?.done
    })
    await Promise.all(stopped)
    await flushAppends()
    // A pane or a team may have changed while its agent was stopping.
    const now = owned()
    if (now.length !== ids.length || now.some((id) => !ids.includes(id))) throw new Error(t('The session changed. Please try again.'))
    return removeLocal(pid, ids, all(), () => {
      // A surviving worker can still be waiting on a prompt displayed in the deleted lead.
      for (const { where, done } of pendingPerms.values()) if (ids.includes(where)) done('deny', true)
    }, (m) => send('chat:meta', m))
  } finally {
    finish()
    for (const id of ids) {
      deleting.delete(id)
      if (all()[id]) (arm(id), hold(id))
      else {
        logs.delete(id)
        runLogs.delete(id)
        logWriteFailures.delete(id)
        toldOutdated.delete(id)
      }
    }
  }
}

/** The user ending chats (closing their panes or session): a worker is its orchestrator's to stop, so it keeps going. */
export function endChats(ids: string[]) {
  for (const id of ids) {
    const lead = all()[id]?.lead
    if (!lead || !all()[lead.chatId]) markDone(id) // in the same batch as its orchestrator, that one's markDone stops it
  }
}

/** Done stops the agent too: a chat nobody can see anymore must not keep working or asking for permissions. */
export function markDone(id: string) {
  interrupt(id)
  clearTimeout(timers.get(id)) // a prompt set for later must not bring it back, nor a queued one
  timers.delete(id)
  if (all()[id]) update(id, { done: true, scheduled: undefined, queue: undefined, held: undefined })
  const team = all()[id]?.team
  if (!team) return
  Object.values(team.chats).forEach(markDone) // an orchestrator's workers go with it
  crew.stop(id)
}

/** Stop now, pick this up later: the orchestrator and its workers stop where they are, every chat and session kept. Resume tells it to carry on. */
export async function pauseTeam(id: string, on: boolean) {
  const m = all()[id]
  if (!m?.team) return
  update(id, { team: { ...m.team, paused: on } })
  if (!on) {
    const r = running.get(id)
    if (r?.busy) await r.done // a pause still stopping would turn the message away as still working
    return sendSafe(id, 'Pick up where you left off: check where each worker was (team, worker_read), then carry on.')
  }
  interrupt(id)
  Object.values(m.team.chats).forEach(interrupt)
  append(id, { t: 'notice', text: t('Paused. Every chat is kept; Resume picks it up.'), ts: Date.now() })
}

/** Continue alone: the workers stop for good, the orchestrator keeps its chat and session as a plain chat that edits again. */
export function leaveTeam(id: string) {
  const m = all()[id]
  if (!m?.team) return
  interrupt(id)
  Object.values(m.team.chats).forEach(markDone)
  crew.stop(id)
  const earlier = pastTeams(m).map(({ name, chats }) => ({ name, chats })) // still this chat's to show and delete
  update(id, { team: undefined, pastTeam: { name: m.team.name, chats: m.team.chats, ...(earlier.length && { earlier }) } })
  append(id, { t: 'notice', text: t('Left the team · continuing alone'), team: true, ts: Date.now() })
}

/** Show something a chat is waiting on; the user's reply (or `aborted` on stop) resolves it and is logged. */
function askIn<T>(id: string, signal: AbortSignal, show: (reqId: string) => AgentEvent, reply: (reqId: string, v: T) => AgentEvent, aborted: T, facts?: ReturnType<typeof turnFacts>) {
  return new Promise<T>((resolve) => {
    const reqId = randomUUID()
    const done = (v: T) => {
      asks.delete(reqId)
      resolve(v) // first: a failed log write must not leave the agent waiting
      const response = reply(reqId, v)
      facts?.observe(response, signal.aborted)
      append(id, { ...response, ts: Date.now() } as LogEntry)
    }
    asks.set(reqId, done)
    signal.addEventListener('abort', () => asks.has(reqId) && done(aborted))
    const request = show(reqId)
    facts?.observe(request, signal.aborted)
    append(id, { ...request, ts: Date.now() } as LogEntry)
  })
}

export interface Task {
  cwd: string
  meta: ChatMeta
  signal: AbortSignal
  say: (text: string) => void
  /** One question in the chat's question box; the answer, or null when dismissed or stopped. */
  ask: (q: Question) => Promise<string | null>
  /** A command line in the chat, done or failed with its message. */
  run: <T>(summary: string, f: () => Promise<T>) => Promise<T>
}
/**
 * Work the app does in a chat (Ship): it holds the chat like a turn (busy, esc stops it, no message starts meanwhile),
 * says what happens, asks in the question box and shows its commands. Resolves when it's over.
 */
export async function chatTask(id: string, f: (k: Task) => Promise<void>) {
  if (deleting.has(id)) return
  const meta = all()[id]
  if (!meta) return
  if (running.has(id)) return send('chat:error', { chatId: id, text: t('Still working on the last message. Press esc to interrupt.') })
  const ctrl = new AbortController()
  const run = startRunning(id, ctrl)
  const say = (text: string) => append(id, { t: 'notice', text, ts: Date.now() })
  try {
    if (meta.done) update(id, { done: false })
    await f({
      cwd: cwdOf(meta),
      meta,
      signal: ctrl.signal,
      say,
      ask: (q) => askIn<Record<string, string> | null>(id, ctrl.signal, (reqId) => ({ t: 'question', reqId, questions: [q], ship: true }), (reqId, answers) => ({ t: 'question_done', reqId, answers }), null).then((a) => a?.[q.question] ?? null),
      run: async (summary, g) => {
        const tid = randomUUID()
        append(id, { t: 'tool_start', id: tid, name: 'Bash', summary, ts: Date.now() })
        try {
          const v = await g()
          append(id, { t: 'tool_result', id: tid, ok: true, summary: '', ts: Date.now() })
          return v
        } catch (err: any) {
          append(id, { t: 'tool_result', id: tid, ok: false, summary: String(err?.stderr || err?.message || err).trim().split('\n').slice(0, 6).join('\n'), ts: Date.now() })
          throw err
        }
      },
    })
  } catch (err: any) {
    if (!ctrl.signal.aborted) append(id, { t: 'error', text: String(err?.stderr || err?.message || err).trim(), ts: Date.now() })
  } finally {
    running.delete(id)
    try {
      if (ctrl.signal.aborted) say('Interrupted.')
    } finally {
      try { idle(id) } finally { run.finish() }
    }
  }
}

export function answerPermission(reqId: string, decision: PermissionDecision) {
  pendingPerms.get(reqId)?.done(decision)
}
export function answerAsk(reqId: string, reply: unknown) {
  const ask = asks.get(reqId)
  if (!ask) return answerAsync(reqId, reply)
  ask(reply)
  return true
}

export function interrupt(id: string) {
  running.get(id)?.ctrl.abort()
}

/* ---------- where the user is: sent to a terminal, someone on their phone is stuck ---------- */

let onPhone: boolean | undefined // by what they last did in any chat; undefined: nothing since launch
/** The user just wrote in a chat, or answered one, from their phone or from this computer. */
export const seen = (phone: boolean) => void (onPhone = phone)
const note = (text: string) => `<app-note>From the app, not the user: ${text}</app-note>`
const ON_PHONE = note(
  "they are on their phone, away from this computer. They can't type in a terminal here, or see or click what opens on this screen. " +
  "On the phone they can reply, open web links, read the files you make for them (the phone app lists those under Files) and open the web apps their projects are running (from the phone app; a localhost link won't open). " +
  "So don't hand them commands: run them yourself where you're allowed to. For a sign-in, start a flow that can be finished on another device, keep it waiting in the background and send them the link. " +
  'Prefer one where they only approve on the page, or type there a code you show them. When the flow wants a code back instead (gcloud auth login --no-launch-browser does), a single-use code is the only thing to ask for: ' +
  'never a password, key, token or recovery code, because what they write in this chat is kept in its log. If a step really needs the computer, say so and do the rest.')
const BACK = note('they are back at this computer, no longer on their phone.')
/**
 * What the agent is told of it along with the user's message; the log keeps only what they wrote, and history.ts takes it
 * back out of the CLIs' own logs. `told`: its session was last told they're on their phone. Not with a command: the CLIs would take it as its arguments.
 */
const whereNote = (text: string, told: boolean) => text.trimStart().startsWith('/') ? '' : onPhone ? ON_PHONE : onPhone === false && told ? BACK : ''
/** Its part in a team, as a session has to be told it: a resumed one keeps the system prompt it started with. Undefined: it leads none. */
const roleOf = (m: ChatMeta) => (m.team ? createHash('sha1').update(teamNote(m)).digest('hex').slice(0, 12) : undefined)
const roleNote = (m: ChatMeta) => note(m.team
  ? `your part in this chat is now this one, whatever you were told before about leading a team or making the changes yourself.\n${teamNote(m)}`
  : 'you no longer lead a team in this chat, whatever you were told before: its workers stopped. You work alone now, so make the changes yourself.')
const withNote = (text: string, where: string) => (where ? `${text}\n\n${where}`.trimStart() : text)

/**
 * A message for the turn that's running: the agent takes it in without stopping. False: no turn to take it, send it next.
 * Shown where the agent took it in when it says (Claude finishes what it was writing first); `fresh`: it starts a turn, shown now.
 * `typed`: as in sendMessage.
 */
export async function steer(id: string, text: string, images: string[] = [], fresh = false, typed = true): Promise<boolean | 'later'> {
  const s = steers.get(id)
  const names = images.filter((n) => imagePath(n))
  let shown = false
  const show = () => shown || ((shown = true), append(id, { t: 'user', text, ...(names.length ? { images: names } : {}), ts: Date.now() }))
  const took = s && (await s(text, names.map((n) => imagePath(n)!), show, typed))
  if (!took) return false
  if (took !== 'later' || fresh) show()
  return shown || 'later'
}

const toldOutdated = new Set<string>() // chat:version, said once per launch

/** The CLI this chat runs is behind what's out: said once, offering the update. Known by now unless it's the first turn since launch. */
function tellOutdated(id: string, account: Account, cwd: string) {
  void outdated(account.provider, cwd)
  const o = outdatedNow(account.provider, cwd)
  if (!o || toldOutdated.has(`${id}:${o.latest}`)) return
  toldOutdated.add(`${id}:${o.latest}`)
  const agent = CLI_NAME[o.provider]
  append(id, { t: 'notice', text: t('{agent} {latest} is out; this chat runs {have}. Newer models need the update.', { agent, latest: o.latest, have: o.have }), update: o.provider, ts: Date.now() })
}

/** One user turn: route it to the chat's current account, resuming or seeding as needed. */
/** `quiet`: a command the app sends for a button: no message of yours, no notification. */
/** `typed`: the user typed it (the composer, the phone, a send they scheduled), which /ship asks for, and the agent is told where from (whereNote). */
export async function sendMessage(id: string, text: string, opts: { raw?: boolean; quiet?: boolean; images?: string[]; typed?: boolean; workflow?: WorkflowFacts; parentRun?: string } = {}): Promise<void> {
  if (deleting.has(id)) return
  const meta = all()[id]
  const account = meta && getAccount(meta.model.accountId)
  if (!meta || !account) return send('chat:error', { chatId: id, text: t('That account no longer exists. Pick another model.') })
  if (meta.held && !opts.raw) update(id, { held: undefined }) // answered: the queue goes on once this turn is done
  if (account.provider === 'antigravity' && (meta.pr || meta.ask)) return send('chat:error', { chatId: id, text: t("Antigravity isn't available in Review. Pick another agent.") }) // a Review chat switched to agy, or made on it before
  if (!opts.raw && (account.provider === 'claude' || account.provider === 'codex') && /^\/mcp\b/.test(text.trim())) return mcpCommand(id, account)
  // Claude Code's /autofix-pr is the app's /ship:steward
  if (!opts.raw && /^\/autofix-pr(?=\s|$)/.test(text.trim())) return sendMessage(id, text.trim().replace(/^\/autofix-pr/, '/ship:steward'), opts)
  const h = handing.get(id)
  if (h) return h.catch(() => {}).then((): Promise<void> => sendMessage(id, text, opts)) // it starts on the fresh session
  const active = running.get(id)
  if (active) {
    if (active.busy) return send('chat:error', { chatId: id, text: t('Still working on the last message. Press esc to interrupt.') })
    starting.add(id)
    try {
      if (await active.next?.(text, opts.images ?? [], !!opts.typed)) return
      await active.done
      return await sendMessage(id, text, opts) // starts its run before the finally below: busy never drops in between
    } finally {
      starting.delete(id)
      if (!running.has(id)) idle(id) // it never started a run: the next may go
    }
  }
  let cwd: string
  try {
    cwd = cwdOf(meta)
  } catch (err: any) {
    return send('chat:error', { chatId: id, text: err?.message ?? String(err) })
  }

  // The app owns its commands; Claude runs its own; Codex prompts and skills are expanded here.
  const slash = !opts.raw && text.trimStart().startsWith('/')
  if (slash && /^\/compact(?:\s|$)/.test(text.trim())) return compact(id)
  if (slash && /^\/plan(?:\s|$)/.test(text.trim())) {
    setMode(id, meta.mode === 'plan' ? meta.work ?? 'auto' : 'plan')
    return append(id, { t: 'notice', text: meta.mode === 'plan' ? t('Left plan mode.') : t('Plan mode: the agent plans and makes no edits. /plan again to leave.'), ts: Date.now() })
  }
  // /ship: the app ships, then the chat reviews the pull request and looks after it; /ship stop ends that
  const [, shipCmd, steward] = (slash && /^\/(ship(:steward)?)(?:\s|$)/.exec(text.trim())) || []
  const shipArg = shipCmd ? shipping.shipArgs(text.trim().slice(shipCmd.length + 1), !!steward) : undefined
  if (shipArg !== undefined) {
    append(id, { t: 'user', text: text.trim(), ts: Date.now() })
    if (!shipArg) return noteIn(id, steward ? t('Usage: /ship:steward [pull request number or URL] [+bot ...] | stop | terms. Watches the pull request without reviewing it first.') : t('Usage: /ship [low|medium|high|xhigh|max] [pull request number or URL] [+bot ...] | stop | terms. +bot also reads that bot’s comments.'))
    if (shipArg.terms) return noteIn(id, shipping.TERMS())
    if (shipArg.stop) {
      const n = sessionLoops.unwatch(id)
      return noteIn(id, n ? t('Stopped watching #{n}. /ship watches it again.', { n }) : t('No pull request is being watched here.'))
    }
    // it commits and pushes as you: only from a line you typed, never from a loop, a schedule, a workflow or an agent
    if (!opts.typed) return noteIn(id, t('Nothing started: /ship runs only from a message you type yourself.'))
    if (shipArg.review) {
      // /ship review [level] [+agent ...]: this chat's agent and the ones named read it again
      const named = shipArg.bots.map((b) => [b, shipping.reviewerOf(b, shipArg.level)] as const)
      const gone = named.filter(([, m]) => !m).map(([b]) => b)
      if (gone.length) return noteIn(id, t('No agent account named {names}. Name one by its agent (codex, claude) or its label.', { names: gone.join(', ') }))
      return void shipping.reviewAgain(id, [meta.model, ...named.map(([, m]) => m!)], shipArg.level)
    }
    if (Math.random() < 1 / 3) append(id, { t: 'react', emoji: '🫡', say: true, ts: Date.now() }) // now and then, a salute under /ship
    return void shipping.shipAndWatch(id, shipArg, !!steward)
  }
  const [, cmd, arg = ''] = text.trim().match(/^\/(help|memory|export|add-dir|chrome|rename|model|effort|permissions|hooks)(?:\s+([\s\S]*))?$/) ?? []
  if (slash && cmd) return appCommand(id, meta, account, cwd, cmd, arg.trim())
  let body = text
  let skill: RunOptions['skill']
  if (slash && (account.provider === 'codex' || account.provider === 'claude') && /^\/status(?:\s|$)/.test(text.trim())) return status(id, account)
  if (slash && account.provider === 'codex') {
    if (/^\/goal\s*$/.test(text.trim())) return append(id, { t: 'user', text: text.trim(), ts: Date.now() }), noteIn(id, t('Usage: /goal <condition>. Codex keeps working until it is met.'))
    const x = expandCodexPrompt(account, text)
    const was = all()[id]
    const s = x == null ? await expandCodexSkill(account, cwd, text) : null
    if (x == null && !s) return send('chat:error', { chatId: id, text: t('Codex has no {cmd} here. /help lists commands and skills. Custom prompts run as /prompts:<name>.', { cmd: text.trim().split(/\s/)[0] }) })
    body = x ?? s!.text
    skill = s?.skill
    // while the skill was looked up another message started a run (this one is told it's busy, or queued), or the chat changed (a team, its model or mode): start over from how it is now
    if (running.has(id) || (all()[id] && all()[id] !== was)) return sendMessage(id, text, opts)
  }
  // Claude's, OpenCode's and agy's CLIs only parse a command at the very start of the prompt, so nothing may be packed in front of it.
  const direct = slash && account.provider !== 'codex'

  if (!all()[id] || deleting.has(id)) return
  if (meta.done) update(id, { done: false }) // picking a finished chat back up
  if (meta.desk?.archived) update(id, { desk: { ...all()[id].desk, archived: false } }) // writing in an archived Desk chat brings it back
  const desk = meta.projectId === QUICK
  if (desk) try { snapshot(id, deskOut(id)) } catch (err: any) { log('desk', `versions ${id}: ${err?.message ?? err}`) } // the version this turn may change
  else if (meta.projectId) indexOut(meta.projectId) // what's there now, the user's own files too, for the agent to read
  if (meta.team?.paused) update(id, { team: { ...meta.team, paused: false } }) // talking to a paused orchestrator picks it back up
  const before = logOf(id).slice()
  const images = (opts.images ?? []).filter((n) => imagePath(n))
  if (meta.goal?.met) update(id, { goal: undefined })
  if (!opts.raw && !opts.quiet) append(id, { t: 'user', text, ...(images.length ? { images } : {}), ts: Date.now() })
  if (meta.title === 'New chat' && !opts.raw && !opts.quiet && text.trim()) update(id, { title: titleOf(text) })
  tellOutdated(id, account, cwd)

  const sess = meta.sessions[account.id]
  // Resume the account's own session and tell it only what it missed; else seed a new session.
  const pack = opts.raw || direct ? '' : packFor(before, sess ? sess.seenUpTo : 0)
  const asked = meta.mode === 'review' && !direct && !meta.ask && !meta.meetingsAsk ? `${REVIEW}\n\n${body}` : body // a question about a PR or meetings is answered, not reviewed
  // Where the user is, as this account's session knows it (each agent of the chat has its own). On their phone counts as told
  // once sent; back at the computer only once the turn that said it ends well, so one that failed or was stopped says it again.
  let phone = !!sess?.phone, back = false
  const noted = (where: string) => {
    if (where === BACK) back = true
    if (where !== ON_PHONE) return
    ;(phone = true), (back = false)
    const s = all()[id]?.sessions[account.id]
    if (s && !s.phone) update(id, { sessions: { ...all()[id].sessions, [account.id]: { ...s, phone: true } } })
  }
  const where = opts.typed ? whereNote(text, phone) : ''
  // A session that started before the chat took its team on, or left it, is told with the message; a new one has it in its instructions.
  const tell = !!sess && !opts.raw && !direct && sess.led !== roleOf(meta)
  const led = !sess || tell ? roleOf(meta) : sess.led
  const prompt = withNote(withNote(pack ? `${pack}\n\n---\n\n${asked}` : asked, tell ? roleNote(meta) : ''), where)
  noted(where)

  const ctrl = new AbortController()
  let facts: ReturnType<typeof turnFacts>
  ctrl.signal.addEventListener('abort', () => facts?.interrupt('user_cancelled'))
  let ended = false
  let failed = false
  let why: string | undefined, cost: number | undefined // for the turn's debug log line
  let handoff: ModelChoice | undefined
  let implement = false // Codex ends its plan turn on approval; the chat sends the implement turn
  let run: Running | undefined
  const delivered = () => {
    const ok = ended && !failed && !direct && !ctrl.signal.aborted
    if (ok && back) phone = false
    back = false
    const s = all()[id]?.sessions[account.id]
    if (s && ok) update(id, { sessions: { ...all()[id].sessions, [account.id]: { ...s, seenUpTo: logOf(id).length, phone: phone || undefined, led } } })
  }
  const busy = (value: boolean) => {
    if (!run || run.busy === value) return
    run.busy = value
    if (value) send('chat:busy', { chatId: id, busy: true })
    else idle(id)
    if (meta.workflowId || meta.followUp) send('workflows:changed', null)
  }
  const emit = (e: AgentEvent) => {
    facts?.observe(e, ctrl.signal.aborted)
    if (!all()[id] || deleting.has(id)) return
    // a running workflow reports many times a second: only its final state is kept in the log
    if (e.t === 'workflow' && e.wf.status === 'running') return send('chat:workflow', { chatId: id, wf: e.wf })
    if (e.t === 'bg' && e.bg.status === 'running') return send('chat:bg', { chatId: id, bg: e.bg })
    if (e.t === 'turn_end') (ended = true), (cost = e.costUsd)
    if (e.t === 'error') (failed = true), (why = e.text)
    // a reply that is just a reaction is one: how the agents without the React tool react (and Claude, when it types it)
    const emoji = e.t === 'text' ? reactionOf(e.text) : undefined
    if (emoji) return react(id, emoji)
    append(id, { ...e, ts: Date.now() } as LogEntry)
    if (e.t === 'turn_end' && e.ctx != null) update(id, { ctx: e.ctx })
  }
  const ask = <T,>(show: (reqId: string) => AgentEvent, reply: (reqId: string, v: T) => AgentEvent, aborted: T) => askIn(id, ctrl.signal, show, reply, aborted, facts)
  // A worker's prompt (its mode didn't cover it) is asked in its orchestrator's chat: the user only talks to the orchestrator.
  const whereAsked = () => meta.lead && all()[meta.lead.chatId] ? meta.lead.chatId : id
  const o: RunOptions = {
    account,
    model: meta.model.model,
    effort: meta.model.effort,
    fast: codexFast(account, meta.model.model),
    ultracode: account.provider === 'claude' && !!meta.model.ultracode,
    mode: meta.mode,
    cwd,
    untrusted: untrustedIn(meta),
    prompt,
    skill,
    instructions: [
      // a chat outside any project (global workflow runs, meeting chats) has no Artifacts folder
      'Text the user will paste into a document, email or message (a section, a draft, a write-up) goes in a ```markdown code block: the app shows it formatted and copies it so it pastes formatted.',
      meta.projectId ? artifactsNote(pathFor(cwd, desk ? deskOut(meta.id) : outDir(meta.projectId)), desk ? undefined : pathFor(cwd, outIndex.indexPath(outDir(meta.projectId)))) : '',
      // an agent inside WSL has its own ~: the meetings are on the Windows side
      wslOf(cwd) ? MEETINGS_NOTE.replace('~/those-guys/meetings', pathFor(cwd, join(homedir(), 'those-guys', 'meetings'))) : MEETINGS_NOTE,
      meta.projectId === QUICK ? 'This chat is on Desk, outside any project: no repo is open here unless the user points at one. Answer the way the question needs; short questions get short answers.' : '',
      meta.meetingId ? `This chat is about the meeting recorded in ${cwd}, a folder with ${MEETING_FILES} Its transcript.md is appended live while the meeting is recorded: re-read it before every answer.` : '',
      meta.team ? teamNote(meta) : '',
      meta.lead ? workerNote(meta) : '',
      meta.pr ? `This chat tests GitHub PR #${meta.pr.number} of ${meta.pr.repo}, checked out in ${pathFor(cwd, cwd)}. Build, run and use it from there to check the PR does what it says, then report what passed, what failed with steps to reproduce, and what you couldn't check. Don't change the PR's code, commit or push; scratch files go in the Artifacts folder.` : '',
      meta.ask ? askNote(meta, cwd) : '',
      meta.meetingsAsk ? meetingsNote(meta.meetingsAsk) : '',
      meta.pastTeam && !meta.team ? `Earlier in this chat you led the team "${meta.pastTeam.name}"; that is over. You now work alone: make the changes yourself.` : '',
      desk && meta.desk?.sources?.length ? sourcesNote(meta.desk.sources) : '',
      opts.typed && !direct ? 'On longer interactive work, briefly tell the user what you are about to check, then share a concrete finding or change of direction as it happens. Keep quick replies and exact-format responses to the requested output.' : '',
      !meta.loop && !meta.lead ? `When a message of the user's needs no answer (an ok, a thanks, good news, a joke), react instead of answering: reply with exactly one of ${REACTIONS.join(' ')} and nothing else, and the app shows it under their message.${account.provider === 'claude' ? ' To react and also say something, call the mcp__loop__React tool, then write the reply.' : ''}` : '',
      !meta.loop?.item?.others && (meta.loop || meta.projectId === QUICK || getBrain().chats) ? brief() : '', // not when the reply goes to whoever wrote on Slack
      // what You knows: always for loops and Desk, for other chats when the user lets them
    ].filter(Boolean).join('\n'),
    // an orchestrator gets its team's tools and never edits; a worker can't ask the user anything
    ...(meta.team ? { mcp: crew.serve(id), disallow: ['Edit', 'Write', 'NotebookEdit'] } : meta.lead ? { disallow: ['AskUserQuestion'] } : {}),
    // /loop: its jobs live on the chat and the app sends them (a loop's own run or a worker has no one to loop for)
    ...(account.provider === 'claude' && !meta.loop && !meta.lead && { loop: sessionLoops.serverFor(id) }),
    images: images.map((n) => imagePath(n)!),
    resume: sess?.id,
    fork: sess?.fork,
    chrome: meta.chrome,
    dirs: desk ? [...new Set([...(meta.dirs ?? []), ...(meta.desk?.sources ?? []).flatMap((x) => x.dir && existsSync(x.dir) ? [x.dir] : [])])] : meta.dirs,
    signal: ctrl.signal,
    emit,
    onTextDelta: (text, reset) => { if ((text || reset) && !ctrl.signal.aborted) send('chat:delta', { chatId: id, text, ...(reset && { reset: true }) }) },
    onSession: (sid) => all()[id] && update(id, { sessions: { ...all()[id].sessions, [account.id]: { id: sid, seenUpTo: sess?.seenUpTo ?? 0, ...(phone && { phone: true as const }), ...(sess?.led && { led: sess.led }) } } }),
    goal: ((g) => (g?.met || g?.sid !== sess?.id ? undefined : g))(meta.goal),
    onGoal: (goal) => all()[id] && update(id, { goal }),
    onRateLimit: saveLimit,
    onMcp: (servers) => void send('mcpsrv:status', { projectId: meta.cwd ? id : meta.projectId, accountId: account.id, servers }), // a chat in its own folder lists under its id
    onInterrupted: (reason) => facts?.interrupt(reason),
    onFailure: () => facts?.fail(),
    onBusy: (value) => {
      if (!value) facts?.finish(!!handoff || implement)
      if (!value && handoff) return false // close this agent's connection before handing the plan off
      try { if (!value) delivered() } finally { busy(value) }
      return true
    },
    onLive: (live) => {
      if (live.setMode) liveMode.set(id, live.setMode)
      steers.set(id, async (text, images, show, typed) => {
        const where = typed ? whereNote(text, phone) : ''
        const took = await live.steer(withNote(text, where), images, show)
        if (took) noted(where)
        return took
      })
      if (live.stopTask) stoppers.set(id, live.stopTask)
      if (live.setGoal) goals.set(id, live.setGoal)
      if (live.mcp) mcps.set(id, { accountId: account.id, cwd, mcp: live.mcp })
      if (run) run.next = async (text, images, typed) => {
        const current = all()[id]
        if (ctrl.signal.aborted || direct || text.trimStart().startsWith('/') || current.mode !== o.mode || current.chrome !== o.chrome ||
          current.model.accountId !== account.id || current.model.model !== o.model || current.model.effort !== o.effort ||
          codexFast(account, current.model.model) !== o.fast || !!current.model.ultracode !== !!o.ultracode) {
          ctrl.abort() // settings/commands need a fresh query, not a steer into the old one
          return false
        }
        ended = failed = false
        busy(true) // reserve the turn before another queued message can arrive
        if (!(await steer(id, text, images, true, typed))) return false
        facts = turnFacts(current, account.provider)
        append(id, { t: 'turn_start', accountId: account.id, model: o.model, effort: o.effort, ...(o.ultracode && { ultracode: true }), ...(o.fast && { fast: true }), ts: Date.now() })
        return true
      }
    },
    askPermission: (tool, summary) =>
      new Promise<PermissionDecision>((resolve) => {
        if (deleting.has(id) || ctrl.signal.aborted) return resolve('deny')
        const where = whereAsked()
        const pending = deleting.get(where)
        // A surviving worker asks in the lead on rollback, or in its own chat after commit.
        if (pending) {
          const abort = () => resolve('deny')
          ctrl.signal.addEventListener('abort', abort, { once: true })
          void pending.then(() => {
            ctrl.signal.removeEventListener('abort', abort)
            if (!ctrl.signal.aborted) resolve(o.askPermission(tool, summary))
          })
          return
        }
        // "Don't ask again" for an MCP tool is kept in the chat's log: the agent's own grant is lost with its process (a new
        // turn after a while, a restart), or never made (Claude suggests no rule for some plugins' tools; Codex's MCP
        // elicitations have no session grant, and their consent is for that exact request).
        if (tool.startsWith('mcp__')) {
          const entries = logOf(where)
          const role = where !== id ? meta.lead!.role : undefined
          const requests = new Set(entries.flatMap((e) => e.t === 'permission' && e.tool === tool && (account.provider !== 'codex' || e.summary === summary) && e.role === role ? [e.reqId] : []))
          if (entries.some((e) => e.t === 'permission_done' && (e.decision === 'always' || e.decision === 'forever') && requests.has(e.reqId))) {
            resolve('always')
            return
          }
        }
        const reqId = randomUUID()
        const owner = facts
        const done = (d: PermissionDecision, cancelled = false) => {
          owner?.observe({ t: 'permission_done', reqId, decision: d }, cancelled || ctrl.signal.aborted)
          pendingPerms.delete(reqId)
          resolve(d)
          append(where, { t: 'permission_done', reqId, decision: d, ts: Date.now() })
        }
        owner?.observe({ t: 'permission', reqId, tool, summary })
        pendingPerms.set(reqId, { where, done })
        ctrl.signal.addEventListener('abort', () => pendingPerms.has(reqId) && done('deny'))
        // an MCP tool asked about in chat after chat: Claude can allow it for good (its user settings), so the prompt offers that
        append(where, { t: 'permission', reqId, tool, summary, ...(where !== id ? { role: meta.lead!.role } : account.provider === 'claude' && tool.startsWith('mcp__') && { forever: true as const }), ts: Date.now() })
      }),
    onAsyncQuestion: (q, itemId, send) => openAsync(emit, q, itemId, send),
    askQuestions: (questions) =>
      ask((reqId) => ({ t: 'question', reqId, questions }), (reqId, answers) => ({ t: 'question_done', reqId, answers }), null),
    askPlan: (plan) =>
      ask<PlanReply>((reqId) => ({ t: 'plan', reqId, plan }), (reqId, reply) => ({ t: 'plan_done', reqId, reply }), { feedback: '' }).then((r) => {
        // a handoff to an account that's gone falls back to this agent implementing
        if ('feedback' in r) return r
        if (r.team) {
          const mode = all()[id].work ?? 'auto'
          setMode(id, mode)
          return { mode, team: r.team } // the renderer opens the team's orchestrator with this plan
        }
        if (r.model && getAccount(r.model.accountId)) handoff = r.model // another model implements once this turn ends
        else implement = account.provider !== 'claude'
        const mode = all()[id].work ?? 'auto' // back to the chat's own Build mode
        setMode(id, mode) // the chat leaves plan mode with Claude
        return { mode, model: handoff }
      }),
  }
  const t0 = Date.now()
  try {
    run = startRunning(id, ctrl)
    facts = turnFacts(meta, account.provider, opts.workflow, opts.parentRun)
    append(id, { t: 'turn_start', accountId: account.id, model: meta.model.model, effort: meta.model.effort, ...(o.ultracode && { ultracode: true }), ...(o.fast && { fast: true }), ts: Date.now() })
    await runAgent(o)
  } catch (err: any) {
    if (!ctrl.signal.aborted) log('agent:error', `${id} ${account.provider}: ${err?.stack ?? err}`) // a stop throws too: not an error
    // an agent started in a folder that's gone (a removed worktree) fails with whatever its CLI says about the spawn: name the folder instead
    if (!ctrl.signal.aborted) emit({ t: 'error', text: existsSync(o.cwd) ? err?.message ?? String(err) : t('Its folder is gone: {path}', { path: o.cwd }) })
  } finally {
    facts?.finish(!!(handoff || implement) && !ctrl.signal.aborted)
    const how = ctrl.signal.aborted ? 'interrupted' : failed ? `failed: ${why}` : ended ? 'done' : 'no end'
    log('turn', `${id} ${account.provider} ${o.model ?? ''} ${o.effort ?? ''} ${o.mode} ${((Date.now() - t0) / 1000).toFixed(1)}s ${cost != null ? `$${cost.toFixed(3)} ` : ''}${how}`)
    running.delete(id)
    if (desk) try { snapshot(id, deskOut(id)) } catch (err: any) { log('desk', `versions ${id}: ${err?.message ?? err}`) }
    else if (meta.projectId && !deleting.has(id)) indexOut(meta.projectId, { since: t0, chatId: id })
    liveMode.delete(id)
    steers.delete(id)
    stoppers.delete(id)
    goals.delete(id)
    mcps.delete(id)
    // A failed log or save below must not leave the renderer showing the chat as busy.
    try {
      if (ctrl.signal.aborted && run?.busy) emit({ t: 'notice', text: 'Interrupted.' })
      // Only a clean turn counts as delivered. After an error or interrupt the account keeps its old mark,
      // so the next turn hands it the missed context again (a repeat beats a silent gap). A command turn carried no pack either.
      delivered()
    } finally {
      // An implement turn follows: stay busy so the queue waits until that turn ends (else a queued message races it and is lost)
      // nor while a message restarts the connection: the next one would go into this one's turn, and be lost
      try { if (!((handoff || implement) && !ctrl.signal.aborted) && !starting.has(id)) idle(id) } finally { run?.finish() }
    }
  }
  if ((handoff || implement) && !ctrl.signal.aborted) {
    try {
      if (handoff) setModel(id, handoff)
      await sendMessage(id, 'Implement the approved plan above.', { parentRun: facts?.id, workflow: opts.workflow })
    } finally {
      if (!running.has(id)) idle(id) // the turn never started, or it's over
    }
    return
  }
  if (all()[id]?.goal?.ending && !opts.quiet) setGoal(id, '') // the turn it was to end with was interrupted first
  const p = getPrefs()
  const now = all()[id]
  if (p.notifyDone && !opts.quiet && ended && !failed && !ctrl.signal.aborted && now && !now.loop) notifyDone(id)
  if (p.autoHandoff && ended && !failed && !ctrl.signal.aborted && !direct && now && !now.team && !now.lead && now.ctx >= (p.handoffAt ?? 80))
    await handoffChat(id, true).catch((err) => send('chat:error', { chatId: id, text: err?.message ?? String(err) }))
}

/**
 * Compact: Claude compacts its own session (/compact). Codex exec has no compact, so the app
 * drops the thread and the next turn starts fresh with the handoff pack (older turns condensed).
 */
/** For fire-and-forget callers (IPC, MCP): a failure shows in the chat instead of vanishing as an unhandled rejection. */
export const sendSafe = (id: string, text: string, images?: string[], typed?: boolean) => void sendMessage(id, text, { images, typed }).catch((err) => send('chat:error', { chatId: id, text: err?.message ?? String(err) }))
  .then(() => isCmd(text) && drain(id)) // a command may start no turn, whose end would send the next in the queue
const timers = new Map<string, ReturnType<typeof setTimeout>>()
/** Send later: keeps the prompt on the chat (so it outlives a restart) and sends it at `at`; `at` 0 cancels. */
export function schedule(id: string, at: number, text = '', images?: string[]) {
  clearTimeout(timers.get(id))
  timers.delete(id)
  if (!all()[id]) return
  update(id, { scheduled: at && text.trim() ? { text, ...(images?.length && { images }), at } : undefined })
  arm(id)
}
function arm(id: string) {
  if (deleting.has(id)) return
  const s = all()[id]?.scheduled
  if (!s) return
  // setTimeout tops out at ~24.8 days; a farther one re-arms on the way
  timers.set(id, setTimeout(() => {
    const now = all()[id]?.scheduled
    if (!now || now.at !== s.at) return
    if (Date.now() < s.at) return arm(id)
    if (isBusy(id)) return timers.set(id, setTimeout(() => arm(id), 30_000)) // the turn running goes first
    update(id, { scheduled: undefined })
    sendSafe(id, s.text, s.images, true) // the user wrote it, to go later
  }, Math.min(Math.max(0, s.at - Date.now()), 2 ** 31 - 1)))
}
/** At launch: each chat's prompt set for later, one that came due while the app was closed goes now. A queue the app closed on waits for the user. */
export const armSchedules = () => Object.keys(all()).forEach((id) => (arm(id), hold(id)))

/* ---------- the queue: messages that wait for the agent to be done ---------- */

/** How a queued message goes in, as if typed now. index.ts sets it: a loop's run and the window's own commands take some. */
let typed = (id: string, text: string, images?: string[]) => sendSafe(id, text, images, true)
export const onTyped = (f: typeof typed) => void (typed = f)

/** Ends in a question: its last line does, or the one over the options it lists last (a heading there, "What changed?", asks nothing). */
export function asksYou(text: string) {
  const lines = text.trim().split('\n').filter((l) => l.trim())
  const q = (l = '') => /[?？][\s"'”’»)\]*_`]*$/.test(l)
  const over = lines.findLast((l) => !/^\s*([-*•]|\d{1,2}[.)]|[a-z][.)])\s/i.test(l))
  return q(lines.at(-1)) || (q(over) && !/^\s*(#|\*\*)/.test(over!))
}
/** Why the queue waits though the turn is over, read off the log's end. */
export function heldBy(log: LogEntry[]): ChatMeta['held'] {
  const answered = new Set<string>()
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]
    if (e.t === 'text') return asksYou(e.text) ? 'ask' : undefined
    if (e.t === 'error') return 'error'
    if (e.t === 'notice' && e.text === 'Interrupted.') return 'stop'
    if (e.t === 'question' && !answered.has(e.reqId)) return 'ask'
    if (e.t === 'question_done' && (e.answers || e.discarded)) answered.add(e.reqId) // null and not discarded: the turn ended on it
    if (e.t === 'user' && !isCmd(e.text)) return // a command answers nothing
  }
}
const hold = (id: string) => { if (all()[id]?.queue?.length && !all()[id].held) update(id, { held: 'stop' }) }

/** The chat's turn is over: says so, and the next queued message goes once what follows a turn (a hand-off) has had its go. */
function idle(id: string) {
  send('chat:busy', { chatId: id, busy: false })
  if (all()[id]?.queue?.length) setTimeout(() => drain(id))
}
function drain(id: string) {
  const meta = all()[id]
  if (!meta?.queue?.length || isBusy(id) || meta.team?.paused) return // a paused orchestrator holds its queue until Resume
  const held = getAccount(meta.model.accountId) ? heldBy(logOf(id)) : 'error'
  if (held) return void (held !== meta.held && update(id, { held }))
  const [next, ...rest] = meta.queue
  update(id, { queue: rest.length ? rest : undefined, held: undefined })
  typed(id, next.text, next.images)
}
/** Sends `text` once the agent is done, now if it is. */
export function queue(id: string, text: string, images?: string[]) {
  const meta = all()[id]
  if (!meta || deleting.has(id) || (!text.trim() && !images?.length)) return
  if (!isBusy(id) && !meta.queue?.length) return typed(id, text, images)
  update(id, { queue: [...(meta.queue ?? []), { id: randomUUID(), text, ...(images?.length && { images }) }] })
}
/** Takes a message off the queue; false when it went already, so nobody sends it twice. */
export function unqueue(id: string, item: string) {
  const was = all()[id]?.queue ?? [], rest = was.filter((m) => m.id !== item)
  if (rest.length === was.length) return false
  update(id, rest.length ? { queue: rest } : { queue: undefined, held: undefined })
  return true
}
export const compactSafe = (id: string) => void compact(id).catch((err) => send('chat:error', { chatId: id, text: err?.message ?? String(err) }))

const BRIEF = 'You hand a coding task over to a fresh session of yourself that will see none of this chat, only what you write. From the chat below, write the brief it starts from, in markdown, with these bold labels and nothing else:\n' +
  '**Goal:** one or two sentences: what the user is trying to get done in the chat (their task, never this briefing).\n**Done:** bullets: what is finished, naming the concrete things changed.\n' +
  '**Decided:** bullets: decisions made and why, and preferences the user stated along the way.\n**Open:** bullets: what is left, unanswered questions, failing checks.\n' +
  '**Files:** the files that matter, as paths, comma-separated.\nLeave out a label that would be empty. Be specific and short, in the language of the chat. No preamble. Write about the chat; don\'t answer or continue it.'
/** The chat's own model writes the brief of `pack` (the chat so far). */
async function writeBrief(meta: ChatMeta, pack: string): Promise<string> {
  const account = getAccount(meta.model.accountId)
  if (!account) throw new Error(t('That account no longer exists. Pick another model.'))
  // quoted, or the model takes the pack's "continue from here" as its cue to carry on the chat instead of briefing it
  const chat = `The chat to brief from:\n<chat>\n${pack}\n</chat>\n\nWrite the brief now, nothing else.`
  const { model, effort } = meta.model
  const brief = account.provider === 'claude' ? await claudeOnce(account, BRIEF, chat, undefined, { model, effort })
    : account.provider === 'codex' ? await codexOnce(account, model, effort, `${BRIEF}\n\n${chat}`, AbortSignal.timeout(180_000))
    : account.provider === 'antigravity' ? await agyOnce(`${BRIEF}\n\n${chat}`, AbortSignal.timeout(180_000), model === 'default' ? undefined : model, effort || undefined)
    : await cheapOnce(BRIEF, chat) // ponytail: OpenCode has no one-shot call here; the cheapest model writes its brief
  // its labels, or the model carried on the chat instead of briefing it
  if (!brief.includes('**')) throw new Error(t('Couldn’t write the hand-off. The chat goes on as it was.'))
  return brief.trim()
}
/**
 * Hand off & start fresh: `from` is briefed by its own model exactly like a hand-off, and the new chat `to` starts from
 * that brief (and `note`, what the app itself knows: the pull request that merged). `to` reads busy meanwhile, so a
 * message sent early queues behind the brief.
 */
export async function handoffTo(from: string, to: string, note = '') {
  const meta = all()[from]
  if (!meta || !all()[to]) return
  const job = (async () => {
    send('chat:busy', { chatId: to, busy: true })
    await null // `handing` is set before this can end
    try {
      const pack = packFor(logOf(from))
      if (!pack) return
      const brief = await writeBrief(meta, pack)
      append(to, { t: 'handoff', brief: [brief, note.trim()].filter(Boolean).join('\n\n'), ctx: meta.ctx, from: meta.title, ts: Date.now() })
    } finally {
      handing.delete(to)
      if (!running.has(to)) idle(to)
    }
  })()
  handing.set(to, job)
  return job
}
export const handoffToSafe = (from: string, to: string, note?: string) => void handoffTo(from, to, note).catch((err) => send('chat:error', { chatId: to, text: err?.message ?? String(err) }))
const handing = new Map<string, Promise<void>>()
export const handoffSafe = (id: string) => void handoffChat(id).catch((err) => send('chat:error', { chatId: id, text: err?.message ?? String(err) }))
/**
 * Hand off: the chat's own model writes a brief of the chat so far, every agent session is dropped, and the next turn starts
 * a fresh one from the brief (packFor). The chat, its pane and its log stay; the log marks where it happened.
 * `auto`: at the threshold in Settings, after a turn.
 */
export function handoffChat(id: string, auto = false): Promise<void> {
  const meta = all()[id]
  if (!meta) return Promise.reject(new Error(t('That chat no longer exists.')))
  if (handing.has(id)) return handing.get(id)!
  if (running.get(id)?.busy || starting.has(id)) return Promise.reject(new Error(t('Wait for the turn to end, then hand off.')))
  const account = getAccount(meta.model.accountId)
  if (!account) return Promise.reject(new Error(t('That account no longer exists. Pick another model.')))
  const job = (async () => {
    send('chat:busy', { chatId: id, busy: true }) // what you send meanwhile is queued
    await null // `handing` is set before this can end
    try {
      const log = logOf(id)
      if (log.findLastIndex((e) => e.t === 'handoff') > log.findLastIndex((e) => e.t === 'user')) return // nothing said since the last one
      const pack = packFor(log)
      if (!pack) return
      append(id, { t: 'handoff', brief: await writeBrief(meta, pack), ctx: meta.ctx, ...(auto && { auto: true as const }), ts: Date.now() })
      update(id, { sessions: {}, ctx: 0 })
    } finally {
      handing.delete(id)
      if (!running.has(id)) idle(id)
    }
  })()
  handing.set(id, job)
  return job
}

export async function compact(id: string) {
  const meta = all()[id]
  const account = getAccount(meta.model.accountId)
  if (!account) return
  append(id, { t: 'user', text: '/compact', ts: Date.now() })
  // Claude and agy compact their own session; the others start over from a condensed pack
  if ((account.provider === 'claude' || account.provider === 'antigravity') && meta.sessions[account.id]) {
    await sendMessage(id, '/compact', { raw: true })
    append(id, { t: 'notice', text: t('Compacted. {agent} kept a summary of the conversation.', { agent: account.provider === 'claude' ? 'Claude' : 'Antigravity' }), ts: Date.now() })
  } else {
    const sessions = { ...meta.sessions }
    delete sessions[account.id]
    update(id, { sessions, ctx: 0 })
    append(id, { t: 'notice', text: t('Compacted. The next turn starts a fresh session with a condensed summary of this chat.'), ts: Date.now() })
  }
}

/** The slash commands the chat's current agent understands in this project. */
export function commands(id: string) {
  const meta = all()[id]
  const account = meta && getAccount(meta.model.accountId)
  return account ? commandsFor(account, cwdOf(meta), untrustedIn(meta)) : []
}

const COMPLETE = "You autocomplete a developer's prompt to a coding agent while they type it, like a code editor's ghost text. " +
  'Given the repo, the chat so far and the line being typed, reply with that line exactly as given followed by its most likely continuation: a few words, at most the rest of the sentence. ' +
  'Finish a half-typed word first. Use the repo\'s real names (files, folders, terms). No quotes, no explanation, no tools; reply with the line unchanged if nothing fits.'
/**
 * Ghost text for the composer: how the chat's agent's smallest model (Haiku; Codex's Luna), at its lowest effort, would go on from `line`, the
 * line being typed, given the repo's top level and the chat so far. '' when it has nothing.
 */
/** The ghost text being worked out per chat, aborted by the next one. */
const completing = new Map<string, AbortController>()
export async function complete(id: string, text: string): Promise<string> {
  const meta = all()[id]
  const account = meta && getAccount(meta.model.accountId)
  const line = text.split('\n').at(-1) ?? ''
  if (!account || line.trim().length < 3 || getPrefs().autocomplete === false) return ''
  // Codex: only its Luna (its smallest), newest first, at its lowest effort; no Luna, no ghost text
  const luna = account.provider === 'codex' ? modelsFor(account).find((m) => /luna/i.test(m.id)) : undefined
  if ((account.provider === 'codex' && !luna) || account.provider === 'opencode' || account.provider === 'antigravity') return '' // ponytail: no ghost text on OpenCode or Antigravity yet
  const cwd = cwdOf(meta)
  let files: string[] = []
  try {
    files = readdirSync(cwd).filter((f) => !f.startsWith('.')).slice(0, 80)
  } catch {}
  const said = logOf(id).flatMap((e) => (e.t === 'user' ? [`User: ${e.text}`] : e.t === 'text' ? [`Agent: ${e.text}`] : [])).slice(-6).map((s) => s.slice(0, 500))
  const prompt = `Repo: ${basename(cwd)}\nTop level: ${files.join(', ')}\n\nChat so far:\n${said.join('\n') || '(new chat)'}\n\nThe prompt so far:\n${text}\n\nThe line to complete:\n${line}`
  completing.get(id)?.abort() // a newer keystroke: the last guess is stale
  const ac = new AbortController()
  completing.set(id, ac)
  const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(20_000)])
  try {
    let out = luna
      ? await codexOnce(account, luna.id, luna.efforts[0] ?? 'low', `${COMPLETE}\n\n${prompt}`, signal)
      : await claudeOnce(account, COMPLETE, prompt, signal)
    out = out.trim().split('\n')[0]
    if (out.startsWith(`"${line}"`)) out = line + out.slice(line.length + 2) // Luna sometimes quotes the line
    // the model repeats the line, so a space it starts the continuation with survives the trim
    return out.toLowerCase().startsWith(line.toLowerCase()) ? out.slice(line.length, line.length + 160) : ''
  } catch (err: any) {
    if (!ac.signal.aborted) log('chats', `complete ${id}: ${err?.message ?? err}`)
    return ''
  } finally {
    if (completing.get(id) === ac) completing.delete(id)
  }
}

/** One answer from the cheapest model there is (Haiku, else Codex's Luna) at its lowest effort; '' with no account that can. */
export async function cheapOnce(system: string, prompt: string, opts?: { noAgy?: boolean }): Promise<string> {
  const claude = listAccounts().find((a) => a.provider === 'claude')
  const codex = claude ? undefined : listAccounts().find((a) => a.provider === 'codex')
  const luna = codex && modelsFor(codex).find((m) => /luna/i.test(m.id))
  if (claude) return claudeOnce(claude, system, prompt)
  if (luna) return codexOnce(codex!, luna.id, luna.efforts[0] ?? 'low', `${system}\n\n${prompt}`, AbortSignal.timeout(30_000))
  if (opts?.noAgy) return ''
  // agy's fastest model: its Flash
  const agy = listAccounts().find((a) => a.provider === 'antigravity')
  const flash = agy && modelsFor(agy).find((m) => /flash/i.test(m.id))
  return flash ? agyOnce(`${system}\n\n${prompt}`, AbortSignal.timeout(60_000), flash.id, flash.efforts[0]) : ''
}

const FIND = "You find a developer's past sessions with coding agents. Given what they're looking for and a numbered list of sessions (title, what they asked, files changed), " +
  'pick the ones that fit what they mean, not just their words, best first, at most 6. One per line as: <number> | <why it fits, under 12 words, naming the concrete thing>. ' +
  'Reply none when nothing fits. No other text.'
/**
 * Search by meaning: the cheapest model there is (Haiku, else Codex's Luna) reads each session's title, first prompts and changed files and
 * picks the ones `query` describes. [] with no account that can.
 */
export async function findSessions(query: string, sessions: { id: string; name: string; chats: string[] }[]): Promise<{ id: string; why: string }[]> {
  // ponytail: reads every log on each search; keep a per-chat digest if it gets slow
  const list = sessions.slice(0, 400).map((s, i) => {
    const log = s.chats.flatMap((c) => (all()[c] ? logOf(c) : []))
    const asks = log.flatMap((e) => (e.t === 'user' ? [e.text.replace(/\s+/g, ' ').slice(0, 160)] : [])).slice(0, 4)
    const files = [...new Set(log.flatMap((e) => (e.t === 'tool_start' && /edit|write|patch/i.test(e.name) ? [e.summary.slice(0, 80)] : [])))].slice(0, 6)
    return `${i + 1}. ${s.name}\n   asked: ${asks.join(' / ') || '(nothing yet)'}${files.length ? `\n   changed: ${files.join(', ')}` : ''}`
  })
  const out = await cheapOnce(FIND, `Looking for: ${query}\n\nSessions:\n${list.join('\n')}`)
  return out.split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s*\|\s*(.+)$/.exec(l)
    const s = m && sessions[Number(m[1]) - 1]
    return s ? [{ id: s.id, why: m[2].trim() }] : []
  })
}

// Set by index.ts so chats can resolve a project's folder without importing the project store.
/** Where a chat's files for the user go, and (a project's) the `index` of the ones made before: without it an agent only ever writes there. */
const artifactsNote = (dir: string, index?: string) =>
  `Files made for the user (images, docs, exports, prototypes) go in ${dir}: they show in the app's Artifacts view, so when you hand the user one, tell them it's in Artifacts. ` +
  (index ? `What was made there before is listed in ${index}, a line per file (when, its path, what it is, the chat that made it): read it when the user refers to something made earlier, and before making what may already be there. ` +
    "Change a file in place when the user asks for changes to it, rather than leaving a second copy beside it. " : '') +
  "Give a file a name that says what it is, put a task's several files in a folder of their own, and keep what isn't for the user (test screenshots, logs, builds, downloads you only read) out of it, in a temp folder."
/** Lets any chat find the user's meetings when they mention one ("the meeting earlier about this project"). */
const MEETINGS_NOTE =
  `The user's recorded meetings are in ~/those-guys/meetings: ${MEETINGS_INDEX} there lists every one on a line (when, its name, label, who was there, its folder), newest first. ` +
  `Each is a folder, <YYYY-MM-DD-HHmm-title>/, with ${MEETING_FILES} ` +
  `When the user refers to a meeting (by topic, date, company or person), find it in ${MEETINGS_INDEX} (a folder's name can be from before the meeting had its name) and read it.`

/** What an orchestrator chat needs from crew.ts (set by index.ts; crew.ts imports this file). */
type McpStdio = { command: string; args: string[]; env?: Record<string, string> }
let crew: { serve: (leadId: string) => McpStdio; stop: (leadId: string) => void } = { serve: () => ({ command: '', args: [] }), stop: () => {} }
export const setCrew = (c: typeof crew) => (crew = c)

/** What an orchestrator is told about its team and how to run it; the team's own instructions go last. */
function teamNote(m: ChatMeta) {
  const team = m.team!
  const mode = isStage(m.mode) ? m.work ?? 'auto' : m.mode
  return [
    `You lead the team "${team.name}" in the app "those guys": you orchestrate and validate, your workers do the work. Never edit files yourself.`,
    'Your workers, through your crew tools (team, worker_send, worker_wait, worker_read, worker_stop). Each role keeps its own chat, so a follow-up to the same role remembers its earlier work:',
    ...team.workers.map((w) => `- ${w.role} (${w.model.model}, ${w.mode === 'review' ? 'read only' : `works in your permission mode, ${mode}`}${w.many ? (w.max ? `; runs in up to ${w.max} copies at once: "${w.role} 2"…"${w.role} ${w.max}"` : `; runs in as many copies as you see fit: "${w.role} 2", "${w.role} 3"…`) : ''})${w.brief ? `: ${w.brief}` : ''}`),
    'Split the task into steps. Give each step to the right worker with worker_send, with complete instructions (what to do, which files, what done looks like), then worker_wait.',
    'Workers share this folder: run workers that edit at the same time only on separate files, and tell each one which files are its own and which to leave alone. Overlapping work goes to one worker.',
    'Check every result yourself (read the diff, run the checks) before the next step, and send fixes back to whoever made the change. After each step, tell the user in one or two lines where things stand.',
    "Workers can't ask the user anything: answer their questions yourself, or ask the user. When a worker waits on the user to allow something your mode doesn't cover, tell the user what it needs and never work around it.",
    'The user talks only to you. When they ask for status or feedback, answer from what your workers report (team, worker_read).',
    team.instructions.trim() ? `This team's own instructions:\n${team.instructions.trim()}` : '',
  ].filter(Boolean).join('\n')
}

function workerNote(m: ChatMeta) {
  const team = all()[m.lead!.chatId]?.team
  const role = m.lead!.role // a copy is "<role> 2"
  const brief = team?.workers.find((w) => w.role === role || (w.many && role.startsWith(`${w.role} `)))?.brief
  return `You are the ${m.lead!.role} on the team "${team?.name ?? ''}" in the app "those guys".${brief ? ` ${brief}` : ''} Your messages come from the team's orchestrator, not the user. ` +
    "Do the work you're given, then end with a short report: what you changed and what you checked. If you need a decision, end your turn with the question; the orchestrator answers it. You can't ask the user yourself."
}

/** An Ask chat (Review): the PR's files beside its checkout (meta.dirs[0], see prs.askChat), and the whole PR as the context. */
function askNote(m: ChatMeta, cwd: string) {
  const { repo, number: n } = m.ask!
  const dir = m.dirs?.[0] ?? cwd
  return `This chat answers the user's questions about GitHub PR #${n} of ${repo} while they review it in the app. In ${pathFor(cwd, dir)}: pr-${n}.md has its title and description, pr-${n}.diff its full diff, and pr-${n}.json the review guide they read (steps and spot-checks) with their pending line comments. ` +
    (resolve(cwd) === resolve(dir) ? "There's no checkout of it here: answer from the diff. " : `You're in its checkout (${pathFor(cwd, cwd)}): read the code around the change here. `) +
    'A question is about the whole PR unless the user quotes lines. Read what you need first, then answer briefly, citing code as path:line from the repo root.' +
    (m.mode === 'review' ? " Don't change any files, commit or push." : '')
}

/** A Desk chat's sources, offered on every turn: the agent reads them when the question needs them. */
function sourcesNote(sources: DeskSource[]) {
  return `The user attached these to this chat. They are available to you, not read yet: read one when the question needs it (files and folders may have changed since the last turn).\n${sources.map((x) => `- ${x.text}${x.path && !x.text.includes(x.path) ? ` (${x.path})` : ''}`).join('\n')}`
}
const DESK_KEY = /^[mtpfi]:/
/** Pin, archive or file a Desk chat. */
export function organize(id: string, patch: { pinned?: boolean; archived?: boolean; collection?: string }) {
  const m = all()[id]
  if (m?.projectId !== QUICK) throw new Error('Not a Desk chat')
  const desk = { ...m.desk }
  if (typeof patch.pinned === 'boolean') desk.pinned = patch.pinned
  if (typeof patch.archived === 'boolean') desk.archived = patch.archived
  if (typeof patch.collection === 'string') desk.collection = patch.collection || undefined
  update(id, { desk, ...(patch.archived === false && m.done ? { done: false } : {}) }) // a Done chat from before archiving counts as archived
}
/** The sources a Desk chat's next turns get; images are named by chats:image and found here. */
export function setSources(id: string, sources: DeskSource[]) {
  const m = all()[id]
  if (m?.projectId !== QUICK) throw new Error('Not a Desk chat')
  if (isBusy(id)) throw new Error(t('Wait until it’s done working to change its sources.'))
  const clean = sources.filter((x) => x && typeof x.key === 'string' && DESK_KEY.test(x.key) && typeof x.label === 'string' && typeof x.text === 'string').slice(0, 50).map((x): DeskSource => {
    const path = x.key.startsWith('i:') ? imagePath(x.key.slice(2)) ?? undefined : typeof x.path === 'string' ? x.path : undefined
    const dir = typeof x.dir === 'string' ? x.dir.replace(/^~(?=\/|$)/, homedir()) : undefined
    return { key: x.key, label: x.label.slice(0, 300), text: x.text.slice(0, 4000), ...(dir ? { dir } : {}), ...(path ? { path } : {}) }
  })
  update(id, { desk: { ...m.desk, sources: clean } })
}
/** Desk collections: names only; saving the list unfiles the chats of one taken out. */
export const collections = () => load<DeskCollection[]>('desk-collections.json', [])
export function setCollections(list: DeskCollection[]) {
  const clean = list.filter((c) => c && typeof c.id === 'string' && c.id && typeof c.name === 'string' && c.name.trim()).map((c) => ({ id: c.id.slice(0, 64), name: c.name.trim().slice(0, 80) }))
  save('desk-collections.json', clean)
  const ids = new Set(clean.map((c) => c.id))
  for (const m of allChats()) if (m.desk?.collection && !ids.has(m.desk.collection)) update(m.id, { desk: { ...m.desk, collection: undefined } })
  return clean
}

function meetingsNote({ ids, scope, all }: NonNullable<ChatMeta['meetingsAsk']>) {
  // chats asked before `all` existed: "All meetings" was an empty list
  const every = all || (!ids.length && scope === t('All meetings'))
  return "This chat answers the user's questions across their recorded meetings, from the folders in this one: " +
    (every ? 'all of them. ' : ids.length ? `only these meetings: ${ids.join(', ')}. ` : `none: there are no meetings in this scope (${scope}), so say so instead of reading the others. `) +
    `${MEETINGS_INDEX} lists every meeting on a line (when, its name, label, who was there, its folder). Each folder has ${MEETING_FILES} ` +
    'Answer briefly. After each point, cite where it was said as a markdown link, [Meeting name · 7 Oct · 31:12](meeting:<folder name>#00:31:12), with the time of the transcript line (leave out the # part when it is only in the summary). ' +
    "Don't change any files."
}

let projectPathOf: (projectId: string) => string = () => process.cwd()
export const setProjectResolver = (f: (projectId: string) => string) => (projectPathOf = f)
/** Workflow runs carry their own folder (a project that isn't open, or the workflow's workspace). */
const cwdOf = (m: ChatMeta) => m.cwd ?? projectPathOf(m.projectId)
export function cwdOfChat(id: string) {
  const m = all()[id]
  if (!m) throw new Error(t('That chat no longer exists.'))
  return cwdOf(m)
}

export async function stopAll() {
  // Abort is synchronous, but providers publish terminal facts from the turn's finally.
  const runs = [...running.values()]
  for (const run of runs) run.ctrl.abort()
  if (!runs.length) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled(runs.map((run) => run.done)),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 750) }),
    ])
  } finally { clearTimeout(timer) }
}

export const workingCount = () => [...running.values()].filter((r) => r.busy).length
export function stopProject(projectId: string) {
  running.forEach((r, id) => all()[id]?.projectId === projectId && r.ctrl.abort())
  retitles.forEach((r, id) => all()[id]?.projectId === projectId && clearTimeout(r.timer))
}
