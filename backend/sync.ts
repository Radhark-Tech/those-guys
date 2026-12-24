// Sync: a repo's chats, the workflows, the meetings and your settings follow you to your other computers (a Mac and a Windows PC).
// ~/those-guys is the synced folder: recipes/ and meetings/ already live there, and chats are mirrored into
// chats/<remote>/ as their log plus the meta that isn't tied to one computer (no CLI sessions, folders or project ids).
// Another computer continues a chat from its log: its agent has no session there, so it gets the handoff pack.
// The backend is a private git repo the user owns; its .git lives in userData so agents working in a meeting folder
// don't find a repo around them. ponytail: git only; another backend (a bucket, a drive) would move this same folder.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { appendFileSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { ChatMeta, LogEntry, PermissionMode, Project, Provider, SyncStatus } from '../shared/types'
import { ARRIVED, deletedSessions, withoutDeletedLinks } from './sessionDelete'
import { dataDir, load, save } from './store'
import { getPrefs, setPrefs, type Prefs } from './look'
import { beforeMerge, holdSynced, home } from './workflows'
import { remoteKey } from './git'
import { listAccounts, localAccountId } from './accounts'
import * as chats from './chats'
import { log } from './log'
import { which, freshPath, isWin } from './platform'
import { PrefsPatchSchema } from '../shared/api'
import { t } from '../shared/i18n'

const run = promisify(execFile)
const MEETINGS = '_meetings' // meeting chats belong to no project
const gitDir = () => join(dataDir(), 'sync.git')
// symlinks: as plain files, or one in the repo would make this computer read (and push) or overwrite any file it points at
// postBuffer: at git's default 1MB, an HTTPS push of the first sync (all chats) fails with HTTP 400 "remote end hung up"
const git = async (...args: string[]) =>
  (await run('git', ['--git-dir', gitDir(), '--work-tree', home(), '-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', '-c', 'http.postBuffer=524288000', '-c', `user.name=${hostname()}`, '-c', 'user.email=sync@those-guys.app', ...args],
    { cwd: home(), timeout: 120_000, maxBuffer: 64 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true })).stdout
const errText = (e: any) => String(e?.stderr || e?.message || e).trim().split('\n').filter(Boolean).pop() ?? t('Sync failed')
const readOr = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : null)

/** This computer, as it signs its commits and its file in machines/. */
const machineId = (): string => load<{ id: string } | null>('machine.json', null)?.id ?? (save('machine.json', { id: randomUUID().slice(0, 8) }), machineId())

// Set by index.ts: the projects, with their remotes.
let projects: () => Project[] = () => []
export const setProjects = (f: typeof projects) => (projects = f)

/* ---------- status ---------- */

let last: number | undefined
let error: string | undefined
let running: Promise<void> | null = null
let busy = false
export const syncStatus = (): SyncStatus => ({ url: getPrefs().sync?.url, busy, last, error })
const publish = () => chats.send('sync:status', syncStatus())

/* ---------- chats: the folder ↔ this computer ---------- */

/** What to do with a chat: its log here (null: there's none) against the synced one. */
export function decide(here: string | null, there: string): 'import' | 'take' | 'keep' | 'fork' {
  if (here === null) return 'import'
  if (here.startsWith(there)) return 'keep' // the same, or this computer is ahead: the export sends it
  if (there.startsWith(here)) return 'take' // the other computer went on; this one's sessions saw a prefix, still valid
  return 'fork' // both went on: the synced one keeps the id, this computer's turns become a chat of their own
}

/** `rewrite`: a token chats.ts editMessage sets when it cuts the log. ponytail: belongs on ChatMeta in shared/types.ts */
type Meta = ChatMeta & { rewrite?: string }
const PORTABLE = ['id', 'title', 'titlePinned', 'model', 'mode', 'work', 'done', 'workflowId', 'meetingId', 'team', 'lead', 'rewrite'] as const
const portable = (m: Meta) => Object.fromEntries(PORTABLE.filter((k) => m[k] !== undefined).map((k) => [k, m[k]]))
const lastTs = (log: string) => {
  try {
    return (JSON.parse(log.trimEnd().split('\n').pop()!) as LogEntry).ts
  } catch {
    return Date.now()
  }
}

/** Chats that came from another computer, waiting for their project's sidebar (history:sync hands them over); kept across restarts. */
const arrived = () => load<Record<string, { meta: ChatMeta; updatedAt: number }[]>>(ARRIVED, {})
export function takeArrived(projectId: string) {
  const all = arrived()
  const a = all[projectId] ?? []
  if (a.length) (delete all[projectId], save(ARRIVED, all))
  if (!a.length) return []
  const deleted = new Set(deletedSessions().chats)
  for (const m of chats.allChats()) deleted.delete(m.id)
  return a.filter(({ meta }) => !deleted.has(meta.id)).map((entry) => ({ ...entry, meta: withoutDeletedLinks(entry.meta, deleted) }))
}
function arrive(meta: ChatMeta, log: string) {
  if (!meta.projectId) return
  const all = arrived()
  ;(all[meta.projectId] ??= []).push({ meta, updatedAt: lastTs(log) })
  save(ARRIVED, all)
}

/** The synced chats' meta files by path, and their logs' sizes: read before a merge, what this computer last agreed on. */
function metaFiles(): Map<string, string> {
  const root = join(home(), 'chats')
  if (!existsSync(root)) return new Map()
  return new Map((readdirSync(root, { recursive: true }) as string[]).flatMap((r): [string, string][] =>
    r.endsWith('.json') ? [[r, readFileSync(join(root, r), 'utf8')]] : r.endsWith('.jsonl') ? [[r, String(statSync(join(root, r)).size)]] : []))
}

// ponytail: the model's account id differs per computer, so a model change comes over with the chat's next turn (take)
// how much a chat may do (mode, work) is each computer's own
const META = ['title', 'titlePinned', 'done'] as const
/** A chat from another computer never starts out running without asking. */
const calm = (m?: PermissionMode) => (m === 'bypassPermissions' || m === 'dontAsk' ? 'auto' : m)

/** A file's last 4KB. */
function tail(file: string, size: number) {
  const fd = openSync(file, 'r'), buf = Buffer.alloc(Math.min(size, 4096))
  try {
    readSync(fd, buf, 0, buf.length, size - buf.length)
  } finally {
    closeSync(fd)
  }
  return buf
}

/** Synced chats into this computer, for the repos it has open (several clones of one repo: the open one); `base`: metaFiles() before the merge. */
function reconcile(base: Map<string, string>, remoteLinks: Map<string, ChatMeta>) {
  const root = join(home(), 'chats')
  if (!existsSync(root)) return
  const byRemote = new Map<string, Project>()
  for (const p of projects()) if (p.remote && (!byRemote.has(p.remote) || byRemote.get(p.remote)!.closed)) byRemote.set(p.remote, p)
  const local = new Map(chats.allChats().map((m) => [m.id, m]))
  const deleted = new Set(deletedSessions().chats.filter((id) => !local.has(id)))
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    if (!rel.endsWith('.json')) continue
    const key = dirname(rel).replace(/\\/g, '/')
    const project = byRemote.get(key)
    if (key !== MEETINGS && !project) continue // a repo that isn't open on this computer
    const thereFile = join(root, rel.slice(0, -5) + '.jsonl')
    let meta: Meta, size: number
    try {
      if (![join(root, rel), thereFile].every((f) => lstatSync(f).isFile())) continue // a link, from before links came as plain files
      meta = JSON.parse(readFileSync(join(root, rel), 'utf8'))
      size = statSync(thereFile).size
    } catch {
      continue
    }
    // ids and meeting ids become file names here
    if (!/^[\w-]+$/.test(meta.id) || basename(rel, '.json') !== meta.id || typeof meta.title !== 'string' || typeof meta.model?.accountId !== 'string' || (meta.meetingId && !/^[\w-][\w.-]*$/.test(meta.meetingId))) continue
    if (deleted.has(meta.id)) continue
    const detached = withoutDeletedLinks(meta, deleted)
    if (detached !== meta) remoteLinks.set(meta.id, meta)
    meta = detached
    const mine: Meta | undefined = local.get(meta.id)
    if (mine && chats.isBusy(mine.id)) continue // a turn is writing it; next time
    // an edited message cut the log on a side (a new rewrite token): it no longer only grows
    const rewritten = !!mine && mine.rewrite !== meta.rewrite
    // logs only grow: the same size and the same tail is the same log, neither needs reading in full (two computers can append different lines of one length)
    const same = !rewritten && !!mine && statSync(chats.chatLogFile(mine.id), { throwIfNoEntry: false })?.size === size && tail(chats.chatLogFile(mine.id), size).equals(tail(thereFile, size))
    let here: string | null = null, there = ''
    if (!same)
      try {
        here = mine ? readOr(chats.chatLogFile(mine.id)) : null
        there = readFileSync(thereFile, 'utf8')
      } catch {
        continue
      }
    // rewrite even when theirs has none (an older version drops it): a stale token here would count as a new edit every time
    const synced = { ...portable(meta), rewrite: meta.rewrite, model: { ...meta.model, accountId: localAccountId(meta.model.accountId) }, mode: mine?.mode ?? calm(meta.mode) ?? 'auto', work: mine ? mine.work : calm(meta.work) } as Partial<ChatMeta>
    // meta the other computer changed since the last sync (a rename, done), its log changed or not: theirs wins
    let was: Partial<Meta> | null = null
    try {
      was = JSON.parse(base.get(rel)!)
    } catch {}
    let how = same ? 'keep' : decide(here, there)
    if (rewritten && here !== null) {
      // the side that cut it wins if the other didn't go on since the last sync; both did: a fork, as always
      const baseSize = base.get(rel.slice(0, -5) + '.jsonl')
      const theirsMoved = meta.rewrite !== was?.rewrite || String(size) !== baseSize
      const mineMoved = mine!.rewrite !== was?.rewrite || String(Buffer.byteLength(here ?? '')) !== baseSize
      how = !theirsMoved ? 'keep' : !mineMoved ? 'take' : 'fork'
    }
    const changed = was ? Object.fromEntries(META.filter((k) => JSON.stringify(meta[k]) !== JSON.stringify(was![k])).map((k) => [k, meta[k]])) : {}
    if (how === 'import') {
      const m = { ...synced, projectId: project?.id ?? '', ctx: 0, sessions: {}, ...(project ? {} : { cwd: join(home(), 'meetings', meta.meetingId ?? '') }) } as ChatMeta
      chats.putSynced(m, there)
      arrive(m, there)
    } else if (how === 'take') chats.putSynced({ ...mine!, ...synced, ...(rewritten && { sessions: {}, ctx: 0 }) }, there) // cut: this computer's sessions saw turns it no longer has
    else if (how === 'keep' && Object.keys(changed).length) chats.update(mine!.id, changed)
    else if (how === 'fork') {
      const copy = { ...mine!, id: randomUUID(), title: `${mine!.title} (${hostname()})` }
      // a forked orchestrator starts its workers afresh: the ones it names are the original's, and their prompts go there
      delete copy.pastTeam
      if (copy.team) copy.team = { ...copy.team, chats: {} }
      chats.putSynced(copy, here!)
      arrive(copy, here!)
      chats.putSynced({ ...mine!, ...synced, sessions: {} }, there)
    }
  }
}

function writeIfChanged(file: string, text: string) {
  if (readOr(file) === text) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

/** This computer's chats into the folder: every chat of a project with a remote, and meeting chats. */
function exportChats(remoteLinks: Map<string, ChatMeta>) {
  const byId = new Map(projects().map((p) => [p.id, p]))
  for (const m of chats.allChats()) {
    const key = m.meetingId && !m.projectId ? MEETINGS : byId.get(m.projectId)?.remote
    if (!key || m.pr || m.ask || chats.isBusy(m.id) || !existsSync(chats.chatLogFile(m.id))) continue // a PR's test and Ask chats work in this computer's checkout
    const dir = join(home(), 'chats', ...key.split('/'))
    // This computer detached these links. Keep the other computers' team intact.
    const remote = remoteLinks.get(m.id)
    const out = portable(m)
    if (remote?.lead && !m.lead) out.lead = remote.lead
    if (remote?.team && m.team && m.team.id === remote.team.id)
      out.team = { ...remote.team, ...m.team, from: m.team.from ?? remote.team.from, chats: { ...remote.team.chats, ...m.team.chats } }
    const log = join(dir, `${m.id}.jsonl`), metaFile = join(dir, `${m.id}.json`), metaText = JSON.stringify(out, null, 2) + '\n'
    // logs only grow, so an unchanged size is an unchanged log; one cut by an edit comes with a new rewrite token in its meta
    if (!existsSync(log) || statSync(log).size !== statSync(chats.chatLogFile(m.id)).size || readOr(metaFile) !== metaText) {
      mkdirSync(dir, { recursive: true })
      copyFileSync(chats.chatLogFile(m.id), log)
    }
    writeIfChanged(metaFile, metaText)
  }
}

/** Which agents this computer has, so another one can offer to set up what it lacks. */
function writeMachine() {
  const has = (p: string) => listAccounts().some((a) => a.provider === p)
  writeIfChanged(join(home(), 'machines', `${machineId()}.json`), JSON.stringify({ name: hostname(), os: process.platform, providers: { claude: has('claude'), codex: has('codex'), opencode: has('opencode'), antigravity: has('antigravity') } }, null, 2) + '\n')
}

/** Agents another computer has and this one doesn't, with that computer's name (its first one). */
export function missingHere(): { provider: Provider; on: string }[] {
  const dir = join(home(), 'machines')
  if (!getPrefs().sync || !existsSync(dir)) return []
  const mine = new Set(listAccounts().map((a) => a.provider))
  const out: { provider: Provider; on: string }[] = []
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json') || f === `${machineId()}.json`) continue
    try {
      const m = JSON.parse(readFileSync(join(dir, f), 'utf8'))
      for (const p of ['claude', 'codex', 'opencode', 'antigravity'] as const) if (m.providers?.[p] && !mine.has(p) && !out.some((x) => x.provider === p)) out.push({ provider: p, on: String(m.name).replace(/\.local$/, '') })
    } catch {}
  }
  return out
}

/* ---------- settings: the folder's settings.json ↔ prefs ---------- */

// What follows you; the rest (sync itself, onboarding, offers answered, mcp, awake) is this computer's.
const SETTINGS = ['name', 'photo', 'theme', 'darkTheme', 'lightTheme', 'monoFont', 'notify', 'doneTab', 'notifyDone', 'soundDecision', 'sound', 'lang'] as const
const settingsFile = () => join(home(), 'settings.json')
// Set by index.ts: what a pref change does in main, and telling the window.
let settingsChanged: (p: Partial<Prefs>) => void = () => {}
export const onSettings = (f: typeof settingsChanged) => (settingsChanged = f)

/** The settings another computer changed since `was` (settings.json before the merge, what this one last agreed on): theirs win. */
export function theirSettings(was: string | null, now: string | null): Partial<Prefs> {
  if (!now || now === was) return {}
  try {
    const theirs = JSON.parse(now)
    const base = was ? JSON.parse(was) : {}
    return Object.fromEntries(SETTINGS.filter((k) => theirs[k] !== undefined && JSON.stringify(theirs[k]) !== JSON.stringify(base[k]) && PrefsPatchSchema.safeParse({ [k]: theirs[k] }).success).map((k) => [k, theirs[k]]))
  } catch {
    return {}
  }
}

function syncSettings(was: string | null) {
  const changed = theirSettings(was, readOr(settingsFile()))
  if (Object.keys(changed).length) (setPrefs(changed), settingsChanged(changed))
  const p = getPrefs()
  writeIfChanged(settingsFile(), JSON.stringify(Object.fromEntries(SETTINGS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]])), null, 2) + '\n')
}

/* ---------- git ---------- */

async function ensureRepo(url: string) {
  mkdirSync(home(), { recursive: true })
  if (!existsSync(join(gitDir(), 'HEAD'))) await git('init', '-q', '-b', 'main')
  const cur = (await git('remote', 'get-url', 'origin').catch(() => '')).trim()
  if (cur !== url) await git('remote', cur ? 'set-url' : 'add', 'origin', url)
  // never convert line endings: a log must stay byte-identical for decide()
  writeIfChanged(join(home(), '.gitattributes'), '* -text\n')
  // this computer's only: PR checkouts (Review) and chats' worktrees, each with a .git that breaks `git add`; and meetings' audio
  // with its index (audio.m4a, audio.json): voices don't go into a git history, where deleting them after a week wouldn't delete them
  // and the meetings' INDEX.md: each computer writes its own from the meetings it has, so two of them never merge
  const ignore = join(home(), '.gitignore')
  const had = readOr(ignore) ?? ''
  const lines = had.split('\n')
  const missing = ['workspaces/', 'reviews/', 'worktrees/', 'meetings/*/audio*', 'meetings/INDEX.md', '*.tmp', '.DS_Store', 'Thumbs.db'].filter((l) => !lines.includes(l))
  if (missing.length) appendFileSync(ignore, `${had && !had.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`)
  // Older versions committed gitlinks. --force skips checking broken .git pointers, --cached leaves checkouts on disk.
  if ((await git('ls-files', '--', 'worktrees', 'reviews', 'workspaces')).trim()) await git('rm', '-r', '-q', '--force', '--cached', '--ignore-unmatch', '--', 'worktrees', 'reviews', 'workspaces')
}

async function commit(msg: string) {
  await git('add', '-A')
  // the recordings stay out whatever a .gitignore from the repo says
  await git('rm', '-r', '-q', '--force', '--cached', '--ignore-unmatch', '--', ':(glob)meetings/*/audio*')
  const own = (await git('ls-files', '-z')).split('\0').filter((f) => f && refused(f))
  for (let i = 0; i < own.length; i += 200) await git('rm', '-q', '--force', '--cached', '--ignore-unmatch', '--', ...own.slice(i, i + 200).map((f) => `:(literal)${f}`))
  if (await git('diff', '--cached', '--quiet').then(() => true, () => false)) return
  await git('commit', '-q', '-m', msg)
}

/** tasks.json changed on both: every task and mark from either side, theirs where both have one. */
async function mergeTasks() {
  const [ours, theirs] = await Promise.all([':2:tasks.json', ':3:tasks.json'].map(async (r) => JSON.parse(await git('show', r))))
  const local = new Map([...(ours.local ?? []), ...(theirs.local ?? [])].map((x: { id: string }) => [x.id, x]))
  writeFileSync(join(home(), 'tasks.json'), JSON.stringify({ local: [...local.values()], marks: { ...ours.marks, ...theirs.marks } }, null, 2) + '\n')
  await git('add', '--', 'tasks.json')
}

/** A folder's name as a disk may read it: `Worktrees`, or Windows' `worktrees.` and `WORKTR~1`, is `worktrees` too. */
const fold = (s: string) => s.normalize('NFKC').replace(/\p{Cf}/gu, '').toUpperCase().toLowerCase()
/**
 * What sync neither sends nor takes: folders with code this computer works on, and settings of agents and tools, which run
 * programs and which Claude Code reads from every folder above the one it's in. Hidden files are all left out but the
 * app's and git's own; what Desk made (quick/.those-guys) and chats are only files to look at.
 */
export function refused(path: string): boolean {
  const names = path.split('/').map((s) => fold(s).replace(/[. ]+$/, ''))
  if (/^(worktrees|reviews|workspaces)$|~\d/.test(names[0])) return true
  if (names[0] === 'chats' || (names[0] === 'quick' && names[1] === '.those-guys')) return false // a chat's folder is its repo's name, maybe .github
  return names.some((n) => (n.startsWith('.') && !/^\.(gitignore|gitattributes|ds_store|those-guys)$/.test(n)) || /^(opencode\.jsonc?|_agents?|[^.]{1,6}~\d+(\..{1,3})?)$/.test(n))
}
/** The other computers' commits. Both changed one file: theirs wins, ours stays beside it as <file>.<computer>.conflict (a chat's, as a fork). */
async function merge() {
  await git('fetch', '-q', 'origin')
  if (!(await git('rev-parse', '--verify', '-q', 'origin/main').catch(() => ''))) return // an empty repo
  // refused files could only be planted, unless an older version sent them (gitlinks, mode 160000, or as both sides had them:
  // commit() took them out here, so the merge does too)
  const suspects = async (ref: string) => (await git('ls-tree', '-r', '-z', ref)).split('\0').filter((l) => l && !l.startsWith('160000') && refused(l.slice(l.indexOf('\t') + 1)))
  const theirs = await suspects('origin/main')
  const base = theirs.length ? await git('merge-base', 'HEAD', 'origin/main').then((x) => suspects(x.trim()), () => []) : []
  const planted = theirs.find((l) => !base.includes(l))
  if (planted) throw new Error(t('The sync repo has {file}, which this app never puts there. Remove it from the repo to sync again.', { file: planted.slice(planted.indexOf('\t') + 1) }))
  try {
    await git('merge', '-q', '--no-edit', '--allow-unrelated-histories', 'origin/main')
  } catch {
    const both = (await git('diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean)
    if (!both.length) throw new Error(t('git merge failed'))
    for (const f of both) {
      if (f === 'tasks.json' && (await mergeTasks().then(() => true, () => false))) continue
      if (!f.startsWith('chats/')) await git('checkout', '--ours', '--', f).then(() => copyFileSync(join(home(), f), join(home(), `${f}.${hostname()}.conflict`)), () => {})
      await git('checkout', '--theirs', '--', f).catch(() => git('rm', '-q', '--', f))
    }
    await commit(`${hostname()}: merge`)
  }
}

/** Commits the other side hasn't got. */
const ahead = () => git('rev-list', '--count', 'HEAD', '--not', '--remotes=origin').then((n) => +n.trim(), () => 0)

let synced = () => {}
/** Run after every round (set by index.ts, which knows what reads the synced folder). */
export const onSynced = (f: () => void) => void (synced = f)
/** One round: this computer's changes in, the others' changes out, both ways; a race with another push merges again. */
export function syncNow(): Promise<void> {
  const cfg = getPrefs().sync
  if (!cfg) return Promise.resolve()
  return (running ??= (async () => {
    busy = true
    error = undefined
    publish()
    try {
      await ensureRepo(cfg.url)
      await commit(`${hostname()}: local changes`)
      for (let i = 0; ; i++) {
        const base = metaFiles()
        const was = readOr(settingsFile())
        beforeMerge()
        await merge().finally(holdSynced) // also when it stops halfway: they're on disk
        const remoteLinks = new Map<string, ChatMeta>()
        reconcile(base, remoteLinks)
        syncSettings(was)
        exportChats(remoteLinks)
        writeMachine()
        await commit(`${hostname()} ${new Date().toISOString().slice(0, 16)}`)
        if (!(await ahead())) break
        await stillPrivate(remoteKey(cfg.url))
        try {
          await git('push', '-q', 'origin', 'HEAD:main')
          break
        } catch (e) {
          if (i >= 2) throw e
        }
      }
      last = Date.now()
    } catch (e) {
      error = errText(e)
      log('sync', error)
    } finally {
      running = null
      busy = false
      publish()
      synced() // meetings from another computer may have arrived
      const waiting = Object.keys(arrived())
      if (waiting.length) chats.send('sync:arrived', waiting)
    }
  })())
}

/** On focus: at most once a minute. */
export const syncSoon = () => (!last || Date.now() - last > 60_000) && void syncNow()
let timer: ReturnType<typeof setTimeout> | undefined
/** After a turn: once things settle. */
export const syncLater = () => {
  clearTimeout(timer)
  timer = setTimeout(() => void syncNow(), 20_000)
}

/* ---------- setup ---------- */

/**
 * gh's output as it printed it, also when installed after the app started: not on PATH, PATH is read again. It fails
 * with what gh said and its code, never execFile's error: that one quotes the command, a review's text and all.
 */
export const ghRaw = (...args: string[]) => {
  if (!which('gh')) freshPath()
  return run('gh', args, { timeout: 60_000, maxBuffer: 64 << 20, windowsHide: true }).then( // a PR's diff can be big
    (r) => r.stdout,
    (e) => {
      throw Object.assign(new Error(String(e?.stderr ?? '').trim() || t('The GitHub CLI failed.')), { code: e?.code, stderr: e?.stderr })
    },
  )
}
export const gh = (...args: string[]) => ghRaw(...args).then((s) => s.trim())
/** Whether sync with GitHub can go: gh installed, then logged in. */
export const ghStatus = () => gh('auth', 'status').then(() => 'ready' as const, (e) => (e?.code === 'ENOENT' ? 'missing' as const : 'login' as const))

const INSTALLER = isWin ? 'winget' : 'brew'
/** Whether the app can install gh itself: Homebrew is there (winget on Windows). */
export function canInstallGh() {
  if (!which(INSTALLER)) freshPath()
  return !!which(INSTALLER)
}
/** Installs gh with Homebrew (winget on Windows); it fails with the installer's last lines. */
export async function installGh() {
  if (!canInstallGh()) throw new Error(t('{tool} isn’t installed.', { tool: isWin ? 'winget' : 'Homebrew' }))
  const args = isWin ? ['install', '--id', 'GitHub.cli', '-e', '--accept-source-agreements', '--accept-package-agreements'] : ['install', 'gh']
  await run(INSTALLER, args, { timeout: 15 * 60_000, maxBuffer: 16 << 20, windowsHide: true }).catch((e) => {
    throw new Error(String(e?.stderr || e?.stdout || '').trim().split('\n').slice(-3).join('\n') || t('The install failed.'))
  })
  freshPath() // gh is on the PATH a new terminal gets
  if (!which('gh')) throw new Error(t('It installed, but gh isn’t on your PATH yet. Open a new terminal and check gh --version.'))
}

let signing: ChildProcess | undefined
/**
 * Starts gh's sign-in in the browser: its one-time code and the page to enter it on. gh waits for the
 * approval in the background; gh:status says when it's in. Starting again drops the one before.
 */
export function loginGh(): Promise<{ code: string; url: string }> {
  signing?.kill()
  if (!which('gh')) freshPath()
  const p = (signing = spawn('gh', ['auth', 'login', '--web', '-h', 'github.com', '-p', 'https'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }))
  setTimeout(() => p.kill(), 15 * 60_000).unref() // the code expires
  return new Promise((resolve, reject) => {
    let out = ''
    const read = (d: Buffer) => {
      out += d
      const code = /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(out)?.[0]
      const url = /https:\/\/\S+\/login\/device\S*/.exec(out)?.[0]
      if (code && url) resolve({ code, url })
    }
    p.stdout!.on('data', read)
    p.stderr!.on('data', read)
    p.on('error', (e: any) => reject(new Error(e?.code === 'ENOENT' ? t('The GitHub CLI isn’t installed.') : String(e?.message ?? e))))
    p.on('close', () => reject(new Error(out.trim().split('\n').pop() || t('The GitHub CLI failed.')))) // before a code: gh said why (a token in the environment…)
  })
}

/** Chats can hold secrets: a GitHub repo must be private, as gh confirms (no answer: no sync). ponytail: other hosts aren't checked */
async function assertPrivate(key: string) {
  if (!key.startsWith('github.com/')) return
  const repo = key.split('/').slice(1, 3).join('/')
  const priv = await gh('repo', 'view', repo, '--json', 'isPrivate', '-q', '.isPrivate').catch((e) => {
    throw new Error(e?.code === 'ENOENT' ? t('Needs the GitHub CLI to check the repo is private: install gh and run gh auth login.') : t("Can't check that {repo} is private: {error}", { repo, error: errText(e) }))
  })
  if (priv !== 'true') throw new Error(t('{repo} is public. Chats can hold secrets: use a private repo.', { repo }))
}

let checked = 0
/** Before a push, hourly: a repo made public since. Only a clear answer stops it, as it was private when it was picked; no answer (gh signed out, offline) is asked again at the next push. */
async function stillPrivate(key: string | null) {
  if (!key?.startsWith('github.com/') || Date.now() - checked < 3600_000) return
  const repo = key.split('/').slice(1, 3).join('/')
  const priv = await gh('repo', 'view', repo, '--json', 'isPrivate', '-q', '.isPrivate').catch(() => '')
  if (priv === 'false') throw new Error(t('{repo} is public. Chats can hold secrets: use a private repo.', { repo }))
  if (priv === 'true') checked = Date.now()
}

/** Sync on, with this repo (it must answer), or off with ''. The synced folder stays either way. */
export async function setSync(url: string): Promise<SyncStatus> {
  url = url.trim()
  if (!url) {
    setPrefs({ sync: undefined })
    publish()
    return syncStatus()
  }
  const key = remoteKey(url)
  if (!key) throw new Error(t("That isn't a git remote URL, like git@github.com:you/those-guys-sync.git."))
  await assertPrivate(key)
  await run('git', ['ls-remote', url], { timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true }).catch((e) => {
    throw new Error(t("Can't reach that repo: {error}", { error: errText(e) }))
  })
  setPrefs({ sync: { backend: 'git', url } })
  void syncNow()
  return syncStatus()
}

/** A private GitHub repo for it, through gh; its URL the way gh clones (ssh or https). */
export async function createRepo(): Promise<string> {
  await gh('repo', 'create', 'those-guys-sync', '--private', '--description', 'Chats, workflows and meetings synced by those guys').catch((e) => {
    if (e?.code === 'ENOENT') throw new Error(t('Needs the GitHub CLI: install gh and run gh auth login, or paste a repo URL.'))
    if (!/already exists/i.test(String(e?.stderr))) throw new Error(errText(e))
  })
  const ssh = (await gh('config', 'get', 'git_protocol').catch(() => '')) === 'ssh'
  return gh('repo', 'view', 'those-guys-sync', '--json', 'sshUrl,url', '-q', ssh ? '.sshUrl' : '.url')
}
