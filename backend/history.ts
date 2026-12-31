import { open, readFile, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, basename, relative, isAbsolute } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import type { Account, LogEntry, Provider } from '../shared/types'
import type { FoundProject, HistoryFound, PastPrompt } from '../shared/contracts'
export type { FoundProject, HistoryFound, PastPrompt } from '../shared/contracts'
import { listAccounts } from './accounts'
import { titleOf } from './chats'
import { samePath, slash, wslOf } from './platform'
import { opencodeOut } from './agents/opencode'

/**
 * Past sessions from the CLIs themselves (~/.claude/projects, ~/.codex/sessions, OpenCode's session list), offered once
 * after onboarding so the user's projects and prompts show up here as done sessions to pick back up.
 */

type Found = HistoryFound
export interface Parsed {
  cwd: string
  sessionId: string
  title: string
  model?: string
  entries: LogEntry[]
}

const DAYS = 30
const PER_PROJECT = 20
const HEAD = 512 * 1024 // enough for cwd, id and first prompt; the whole file is read only on import

const json = (l: string) => {
  try {
    return JSON.parse(l)
  } catch {
    return null // a torn line
  }
}
// Hooks, slash commands and system reminders the CLIs log as user lines.
const noise = (t: string) => !t.trim() || t.trimStart().startsWith('<') || t.startsWith('[Request interrupted')
// The app's notes that went to the agent after a message (chats.ts, whereNote and roleNote): the user didn't write it.
const own = (t: string) => t.replace(/(?:\s*<app-note>(?:(?!<app-note>)[\s\S])*?<\/app-note>)+\s*$/, '')

function turn(out: LogEntry[], accountId: string, model: string, ts: number) {
  if (out.at(-1)?.t === 'user') out.push({ t: 'turn_start', accountId, model, ts })
}
function close(out: LogEntry[], ts: number) {
  if (out.length && out.at(-1)!.t !== 'user' && out.at(-1)!.t !== 'turn_end') out.push({ t: 'turn_end', ts })
}

/** Claude Code's session log: user prompts and the assistant's text, no tool calls. */
export function parseClaude(lines: string[], accountId: string): Parsed | null {
  const out: LogEntry[] = []
  let cwd = '', sessionId = '', model: string | undefined
  for (const l of lines) {
    const o = json(l)
    if (!o || o.isSidechain || o.isMeta) continue
    cwd ||= o.cwd ?? ''
    sessionId ||= o.sessionId ?? ''
    const ts = Date.parse(o.timestamp) || 0
    const c = o.message?.content
    const texts: string[] = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((p: any) => p?.type === 'text').map((p: any) => p.text) : []
    if (o.type === 'user') {
      const t = texts.filter((x) => !noise(x)).map(own).join('\n')
      if (!t) continue
      close(out, ts)
      out.push({ t: 'user', text: t, ts })
    } else if (o.type === 'assistant') {
      model = o.message?.model && o.message.model !== '<synthetic>' ? o.message.model : model
      if (!out.length) continue // an answer with no prompt before it
      for (const t of texts.filter((x) => x.trim())) {
        turn(out, accountId, model ?? 'claude', ts)
        out.push({ t: 'text', text: t, ts })
      }
    }
  }
  close(out, out.at(-1)?.ts ?? 0)
  const first = out.find((e) => e.t === 'user')
  if (!cwd || !sessionId || !first) return null
  return { cwd, sessionId, model, title: titleOf(first.text), entries: out }
}

/** Codex's rollout file: the session_meta line, then user and agent messages as they completed. */
export function parseCodex(lines: string[], accountId: string): Parsed | null {
  const out: LogEntry[] = []
  let cwd = '', sessionId = '', model: string | undefined
  for (const l of lines) {
    const o = json(l)
    if (!o) continue
    const p = o.payload ?? {}
    const ts = Date.parse(o.timestamp) || 0
    if (o.type === 'session_meta') ((cwd = p.cwd ?? ''), (sessionId = p.id ?? ''))
    else if (o.type === 'turn_context') model = p.model ?? model
    else if (o.type === 'event_msg') {
      const item = p.type === 'item_completed' ? p.item : null
      const text = (item?.content ?? []).map((x: any) => x?.text ?? '').join('\n') || p.message || ''
      const who = item?.type === 'UserMessage' || p.type === 'user_message' ? 'user' : item?.type === 'AgentMessage' || p.type === 'agent_message' ? 'agent' : null
      if (!who || noise(text)) continue
      if (who === 'user') {
        close(out, ts)
        out.push({ t: 'user', text: own(text), ts })
      } else if (out.length) {
        turn(out, accountId, model ?? 'codex', ts)
        out.push({ t: 'text', text, ts })
      }
    }
  }
  close(out, out.at(-1)?.ts ?? 0)
  const first = out.find((e) => e.t === 'user')
  if (!cwd || !sessionId || !first) return null
  return { cwd, sessionId, model, title: titleOf(first.text), entries: out }
}

/** `opencode export <id>`: the session's info, then its messages with their parts. */
export function parseOpencode(x: any, accountId: string): Parsed | null {
  const out: LogEntry[] = []
  let model: string | undefined
  for (const m of x?.messages ?? []) {
    const ts = m.info?.time?.created ?? 0
    const text = (m.parts ?? []).filter((p: any) => p?.type === 'text' && !p.synthetic).map((p: any) => p.text).join('\n').trim()
    if (m.info?.role === 'assistant' && m.info.modelID) model = m.info.providerID ? `${m.info.providerID}/${m.info.modelID}` : m.info.modelID
    if (!text || noise(text)) continue
    if (m.info?.role === 'user') {
      close(out, ts)
      out.push({ t: 'user', text: own(text), ts })
    } else if (out.length) {
      turn(out, accountId, model ?? 'opencode', ts)
      out.push({ t: 'text', text, ts })
    }
  }
  close(out, out.at(-1)?.ts ?? 0)
  const first = out.find((e) => e.t === 'user')
  if (!x?.info?.directory || !x.info.id || !first) return null
  return { cwd: x.info.directory, sessionId: x.info.id, model, title: titleOf(first.text), entries: out }
}

/** OpenCode keeps its sessions in a database: its CLI lists them (newest first) and exports one. */
async function opencodeSessions(a: Account): Promise<{ id: string; title: string; updated: number; directory: string }[]> {
  if (a.wsl) return []
  return JSON.parse((await opencodeOut(a, ['session', 'list', '--format', 'json']).catch(() => '')) || '[]')
}
const opencodeExport = async (a: Account, id: string) => {
  const out = await opencodeOut(a, ['export', id])
  return JSON.parse(out.slice(out.indexOf('{'))) // it prints a progress line first
}

async function head(file: string): Promise<string[]> {
  const f = await open(file, 'r')
  try {
    const buf = Buffer.alloc(HEAD)
    const { bytesRead } = await f.read(buf, 0, HEAD, 0)
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n')
    return bytesRead === HEAD ? lines.slice(0, -1) : lines // the last line may be cut
  } finally {
    await f.close()
  }
}

const home = (a: Account) => a.configDir ?? join(homedir(), a.provider === 'claude' ? '.claude' : '.codex')

/** Claude Code names a project's folder after its path with every non-alphanumeric turned into '-'. */
export const claudeDir = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-')

async function files(a: Account, only?: string): Promise<string[]> {
  if (a.provider === 'claude') {
    const root = join(home(a), 'projects')
    if (!existsSync(root)) return []
    const dirs = await readdir(root, { withFileTypes: true })
    // a WSL home's Claude Code named the folder after its Linux path
    const want = only && claudeDir(a.wsl ? (wslOf(only)?.linux ?? only) : only)
    const all = await Promise.all(dirs.filter((d) => d.isDirectory() && (!want || d.name === want)).map(async (d) => (await readdir(join(root, d.name))).filter((f) => f.endsWith('.jsonl')).map((f) => join(root, d.name, f))))
    return all.flat()
  }
  const root = join(home(a), 'sessions')
  if (!existsSync(root)) return []
  return (await readdir(root, { recursive: true })).filter((f) => /rollout-.*\.jsonl$/.test(basename(f))).map((f) => join(root, f))
}

/** Codex keeps the thread names it generated in session_index.jsonl. */
async function codexNames(a: Account): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  try {
    for (const l of (await readFile(join(home(a), 'session_index.jsonl'), 'utf8')).split('\n')) {
      const o = json(l)
      if (o?.id && o.thread_name) names.set(o.id, o.thread_name)
    }
  } catch {}
  return names
}

/** Files, by mtime, that offered nothing to import: unchanged since, they still don't (the seen set only grows). */
const skipped = new Map<string, number>()
/** A session file's folder, by mtime: syncing one project (on every focus) then costs other projects' files only a stat. */
const where = new Map<string, { mtime: number; cwd: string }>()

// Sessions left behind by the app's old follow-up-suggestion runs; they aren't the user's.
// ponytail: that feature is gone, drop its prefix once those sessions age out of the 30-day window.
// And /ship's reviewers (ship.ts REVIEWER): read-only runs in the project folder, not chats.
const ours = (title: string) => title.startsWith('You just had this exchange with the user') || title.startsWith('You review pull request #')
const within = (dir: string, p: string) => {
  const r = relative(dir, p)
  return !r.startsWith('..') && !isAbsolute(r)
}
const scratch = (p: string) => [tmpdir(), '/tmp', '/private/tmp', '/private/var/folders'].some((t) => within(t, p))

/**
 * Projects with CLI sessions from the last 30 days. `seen` holds session ids the app already has
 * (its own runs, or earlier imports), so those are left out. `only` limits it to one project folder.
 */
export async function scan(seen: Set<string>, knownPaths: Set<string>, userData: string, only?: string, more: Account[] = []): Promise<FoundProject[]> {
  const since = Date.now() - DAYS * 864e5
  const byPath = new Map<string, Found[]>()
  for (const a of [...listAccounts(), ...more]) {
    // ponytail: agy's sessions aren't offered; its brain/<id>/.system_generated/logs/transcript.jsonl is the way in when wanted
    if (a.provider === 'antigravity') continue
    if (a.provider === 'opencode') {
      for (const s of await opencodeSessions(a)) {
        const cwd = slash(s.directory ?? '')
        if (s.updated < since || seen.has(s.id) || !cwd || scratch(cwd) || within(userData, cwd) || !existsSync(cwd) || (only && !samePath(cwd, only))) continue
        byPath.set(cwd, [...(byPath.get(cwd) ?? []), { provider: a.provider, accountId: a.id, sessionId: s.id, title: titleOf(s.title), updatedAt: s.updated, file: s.id }])
      }
      continue
    }
    const names = a.provider === 'codex' ? await codexNames(a) : new Map<string, string>()
    for (const file of await files(a, only)) {
      const mtime = (await stat(file).catch(() => null))?.mtimeMs ?? 0
      const w = where.get(file)
      if (mtime < since || skipped.get(file) === mtime || (only && w?.mtime === mtime && !samePath(w.cwd, only))) continue
      const p = (a.provider === 'claude' ? parseClaude : parseCodex)(await head(file).catch(() => []), a.id)
      if (p) p.cwd = a.wsl && p.cwd.startsWith('/') ? `//wsl.localhost/${a.wsl}${p.cwd}` : slash(p.cwd) // a WSL session's folder, as Windows reaches it
      if (!p || seen.has(p.sessionId) || ours(p.title) || scratch(p.cwd) || within(userData, p.cwd) || !existsSync(p.cwd)) {
        skipped.set(file, mtime)
        continue
      }
      if (only && !samePath(p.cwd, only)) {
        where.set(file, { mtime, cwd: p.cwd })
        continue
      }
      const title = names.has(p.sessionId) ? titleOf(names.get(p.sessionId)!) : p.title
      byPath.set(p.cwd, [...(byPath.get(p.cwd) ?? []), { provider: a.provider, accountId: a.id, sessionId: p.sessionId, title, model: p.model, updatedAt: mtime, file }])
    }
  }
  return [...byPath]
    .map(([path, s]) => ({ path, name: basename(path), known: [...knownPaths].some((k) => samePath(k, path)), sessions: s.sort((x, y) => y.updatedAt - x.updatedAt).slice(0, PER_PROJECT) }))
    .sort((x, y) => y.sessions[0].updatedAt - x.sessions[0].updatedAt)
}

/**
 * Claude Code and Codex sessions from the last 30 days in this folder on this git branch, newest first: a PR's review reads
 * the prompts of the sessions that made it. ponytail: Codex's are all read to find the folder's; an index by cwd if that's slow
 */
export async function branchSessions(path: string, branch: string, max = 3): Promise<{ sessionId: string; provider: Provider; title: string; at: number; prompts: string[] }[]> {
  const since = Date.now() - DAYS * 864e5
  const out: { sessionId: string; provider: Provider; title: string; at: number; prompts: string[] }[] = []
  for (const a of listAccounts()) {
    if (a.provider !== 'claude' && a.provider !== 'codex') continue
    for (const file of await files(a, a.provider === 'claude' ? path : undefined)) {
      const at = (await stat(file).catch(() => null))?.mtimeMs ?? 0
      if (at < since) continue
      const lines = await head(file).catch(() => [] as string[])
      const meta = lines.slice(0, 40).map(json).find((o) => o && (o.gitBranch || o.type === 'session_meta'))
      const on = a.provider === 'claude' ? meta?.gitBranch : meta?.payload?.git?.branch
      if (on !== branch || (a.provider === 'codex' && !samePath(slash(meta?.payload?.cwd ?? ''), path))) continue
      const p = (a.provider === 'claude' ? parseClaude : parseCodex)(lines, a.id)
      if (!p || out.some((x) => x.sessionId === p.sessionId)) continue
      out.push({ sessionId: p.sessionId, provider: a.provider, title: p.title, at, prompts: p.entries.flatMap((e) => (e.t === 'user' ? [e.text] : [])) })
    }
  }
  return out.sort((x, y) => y.at - x.at).slice(0, max)
}

/** The whole session, for importing. */
export async function readSession(s: Found): Promise<Parsed | null> {
  if (s.provider === 'opencode') {
    const a = listAccounts().find((x) => x.id === s.accountId)
    return a ? parseOpencode(await opencodeExport(a, s.sessionId), s.accountId) : null
  }
  const lines = (await readFile(s.file, 'utf8')).split('\n')
  return (s.provider === 'claude' ? parseClaude : parseCodex)(lines, s.accountId)
}


/** Every prompt typed into the CLIs (history.jsonl), newest first, for ↑ and ctrl+r in the composer. */
export async function prompts(): Promise<PastPrompt[]> {
  const dirs = new Map<string, Provider>([[join(homedir(), '.claude'), 'claude'], [join(homedir(), '.codex'), 'codex']])
  for (const a of listAccounts()) if (a.provider !== 'opencode' && a.provider !== 'antigravity') dirs.set(home(a), a.provider) // agy's history.jsonl only has its terminal's slash commands
  const out: PastPrompt[] = []
  for (const [dir, provider] of dirs) {
    const lines = await readFile(join(dir, 'history.jsonl'), 'utf8').then((s) => s.split('\n'), () => [])
    for (const l of lines) {
      const o = json(l)
      const text = provider === 'claude' ? o?.display : o?.text
      if (typeof text !== 'string' || noise(text)) continue
      out.push(provider === 'claude' ? { text, ts: o.timestamp ?? 0, project: o.project } : { text, ts: (o.ts ?? 0) * 1000 })
    }
  }
  // OpenCode's prompt history has no times: oldest first, so each line gets a moment before the file's last change
  const f = join(homedir(), '.local', 'state', 'opencode', 'prompt-history.jsonl')
  const at = (await stat(f).catch(() => null))?.mtimeMs ?? 0
  const lines = await readFile(f, 'utf8').then((s) => s.split('\n').filter(Boolean), () => [])
  lines.forEach((l, i) => {
    const text = json(l)?.input
    if (typeof text === 'string' && !noise(text)) out.push({ text, ts: at - (lines.length - i) })
  })
  return out.sort((x, y) => y.ts - x.ts)
}
