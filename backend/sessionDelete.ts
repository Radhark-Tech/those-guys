import { lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pastTeams, QUICK, type ChatMeta } from '../shared/types'
import { t } from '../shared/i18n'
import { log } from './log'
import { dataDir, load, save } from './store'

type Workspace = {
  sessions: { id: string; panes: number[] }[]
  panes: Record<number, { sid: number; kind: string; chatId?: string; ptyId?: string }>
}
const invalid = () => new Error(t('The session changed. Please try again.'))
// Trying again won't help here: say what will.
const usedElsewhere = () => new Error(t('This session’s chat is also used elsewhere in the app. Close the session instead.'))
const validId = (id: string) => typeof id === 'string' && /^[\w-]+$/.test(id) && !Object.hasOwn(Object.prototype, id)
// Older forks copied pastTeam, but the workers still belong to the original lead.
function workers(m: ChatMeta, metas: Record<string, ChatMeta>) {
  const past = pastTeams(m).flatMap((x) => Object.values(x.chats)).filter((id) => {
    const child = metas[id]
    return child && (!child.lead || child.lead.chatId === m.id)
  })
  return [...Object.values(m.team?.chats ?? {}), ...past]
}

// Read strictly: a damaged workspace must never be replaced with an empty one during deletion.
export function ownedChats(pid: string, sessionId: string, requested: string[], metas: Record<string, ChatMeta>) {
  if (!validId(pid) || !/^\w+$/.test(pid) || pid === QUICK || !validId(sessionId) || !requested.every(validId)) throw invalid()
  const dir = join(dataDir(), 'ws')
  const file = join(dir, pid + '.json')
  if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) throw invalid()
  const ws: Workspace = JSON.parse(readFileSync(file, 'utf8'))
  const matches = ws.sessions.filter((s) => s.id === sessionId)
  if (matches.length !== 1) throw invalid()
  const target = matches[0]
  const panes = new Set(target.panes)
  if (panes.size !== target.panes.length || ws.sessions.some((s) => s !== target && s.panes.some((sid) => panes.has(sid)))) throw invalid()
  const ids = new Set<string>()
  const shells = new Set<string>()
  for (const sid of panes) {
    const p = ws.panes[sid]
    if (!Number.isSafeInteger(sid) || p?.sid !== sid) throw invalid()
    if (p.kind === 'shell' && !p.chatId) {
      if (p.ptyId) shells.add(p.ptyId)
    } else if (p.kind === 'chat' && p.chatId && !p.ptyId) ids.add(p.chatId)
    else throw invalid()
  }
  if (requested.length !== ids.size || new Set(requested).size !== ids.size || requested.some((id) => !ids.has(id))) throw invalid()

  // A synced worker can have a session of its own. An orphan pane is not a session.
  const visible = new Set(ws.sessions.filter((s) => s !== target).flatMap((s) => s.panes.map((sid) => ws.panes[sid]?.chatId)))
  for (const id of ids) {
    const m = metas[id]
    if (!validId(id)) throw invalid()
    if (!m) continue // its metadata was lost: only the log is left to delete
    if (m.id !== id || m.projectId !== pid) throw invalid()
    if (m.workflowId || m.pr || m.meetingId || m.loop) throw usedElsewhere()
    for (const child of workers(m, metas)) {
      if (!validId(child) || metas[child]?.lead?.chatId !== id || metas[child].projectId !== pid) throw invalid()
      if (!visible.has(child)) ids.add(child)
    }
  }
  const names = new Set([...ids].map((id) => id.toLowerCase()))
  for (const m of Object.values(metas)) {
    if (ids.has(m.id)) continue
    if (names.has(m.id.toLowerCase())) throw invalid()
    if (m.lead && ids.has(m.lead.chatId) && (!visible.has(m.id) || m.projectId !== pid)) throw invalid()
    if (m.team?.from && ids.has(m.team.from) && m.projectId !== pid) throw invalid()
    for (const child of workers(m, metas)) {
      if (ids.has(child) && (m.projectId !== pid || metas[child].lead?.chatId !== m.id)) throw invalid()
    }
  }
  const shared = (p?: Workspace['panes'][number]) => (p?.chatId && ids.has(p.chatId)) || (p?.ptyId && shells.has(p.ptyId))
  const references = (w: Workspace) => w.sessions.some((s) => s !== target && s.panes.some((sid) => shared(w.panes[sid])))
  if (references(ws)) throw usedElsewhere()
  // A move between projects can leave the old pane on disk until its next workspace save.
  for (const name of readdirSync(dir)) {
    if (name === pid + '.json' || !/^\w+\.json$/.test(name)) continue
    const path = join(dir, name)
    if (!lstatSync(path).isFile()) throw invalid()
    const other: Workspace = JSON.parse(readFileSync(path, 'utf8'))
    if (references(other)) throw usedElsewhere()
  }
  return [...ids]
}

export const ARRIVED = 'sync-arrived.json'
const DELETED = 'deleted-sessions.json'
export const deletedSessions = () => load<{ chats: string[]; cli: string[] }>(DELETED, { chats: [], cli: [] })

// A provider id that the app has stopped resuming must still be skipped by history:scan.
// Store just the id locally, so neither Sync nor a fork inherits this history.
export function rememberDetached(previous: ChatMeta['sessions'], next: ChatMeta['sessions']) {
  const detached = Object.entries(previous).flatMap(([account, s]) => !s.fork && next[account]?.id !== s.id ? [s.id] : [])
  if (!detached.length) return
  const before = deletedSessions()
  save(DELETED, { ...before, cli: [...new Set([...before.cli, ...detached])] })
}

// Local deletions sever links, never the surviving chat or its history.
export function withoutDeletedLinks(m: ChatMeta, deleted: Set<string>): ChatMeta {
  let next = m
  if (m.lead && deleted.has(m.lead.chatId)) next = { ...next, lead: undefined }
  if (m.team?.from && deleted.has(m.team.from)) next = { ...next, team: { ...m.team, from: undefined } }
  const gone = (x?: { chats: Record<string, string> }) => !!x && Object.values(x.chats).some((id) => deleted.has(id))
  const without = <T extends { chats: Record<string, string> }>(x: T): T => ({ ...x, chats: Object.fromEntries(Object.entries(x.chats).filter(([, id]) => !deleted.has(id))) })
  if (gone(next.team)) next = { ...next, team: without(next.team!) }
  if (pastTeams(next).some(gone)) {
    const { earlier, ...last } = next.pastTeam!
    next = { ...next, pastTeam: { ...without(last), ...(earlier && { earlier: earlier.map(without) }) } }
  }
  return next
}

function logFile(id: string) {
  if (!validId(id)) throw invalid()
  const dir = join(dataDir(), 'chats')
  const info = lstatSync(dir, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isDirectory()) throw invalid()
  const file = join(dir, id + '.jsonl')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw invalid()
  return stat && file
}

// A marker can precede the metadata commit. A live chat must keep its original file.
export function retryCleanup(metas: Record<string, ChatMeta>, ids = deletedSessions().chats) {
  const live = new Set(Object.keys(metas).map((id) => id.toLowerCase()))
  let pending = false
  for (const id of ids) {
    if (!validId(id) || live.has(id.toLowerCase())) continue
    try {
      const file = logFile(id)
      if (file) unlinkSync(file)
    } catch (err) {
      log('session:cleanup', String(err))
      pending = true
    }
  }
  return pending
}

// takeArrived also filters deleted ids and links if this post-commit cleanup fails.
function pruneArrived(projectId: string, deleted: Set<string>) {
  const queue = load<Record<string, { meta: ChatMeta; updatedAt: number }[]>>(ARRIVED, {})
  const entries = queue[projectId]
  if (!entries) return
  const kept = entries.filter(({ meta }) => !deleted.has(meta.id)).map((entry) => {
    const meta = withoutDeletedLinks(entry.meta, deleted)
    return meta === entry.meta ? entry : { ...entry, meta }
  })
  if (entries.length === kept.length && kept.every((e, i) => e === entries[i])) return
  if (kept.length) queue[projectId] = kept
  else delete queue[projectId]
  save(ARRIVED, queue)
}

// Local only. Never walk a project's cwd, worktrees, provider histories or the Sync mirror.
export function removeLocal(projectId: string, ids: string[], metas: Record<string, ChatMeta>, onCommitted: () => void, notify: (m: ChatMeta) => void) {
  ids.forEach(logFile)
  const deleted = new Set(ids)
  const remaining = { ...metas }
  const updated: ChatMeta[] = []
  for (const m of Object.values(metas)) {
    if (deleted.has(m.id)) delete remaining[m.id]
    else if (m.projectId === projectId) {
      const next = withoutDeletedLinks(m, deleted)
      if (next !== m) {
        remaining[m.id] = next
        updated.push(next)
      }
    }
  }
  const before = deletedSessions()
  const cli = ids.flatMap((id) => Object.values(metas[id]?.sessions ?? {}).filter((s) => !s.fork).map((s) => s.id))
  save(DELETED, { chats: [...new Set([...before.chats, ...ids])], cli: [...new Set([...before.cli, ...cli])] })
  try {
    save('chats.json', remaining)
  } catch (err) {
    try { save(DELETED, before) } catch (failure) {
      throw new AggregateError([err, failure], `${err} / ${failure}`)
    }
    throw err
  }
  for (const id of ids) delete metas[id]
  onCommitted()
  for (const m of updated) metas[m.id] = m
  try { pruneArrived(projectId, deleted) } catch (err) { log('session:arrived', String(err)) }
  const pendingLogs = retryCleanup(metas, ids)
  for (const m of updated) {
    try { notify(m) } catch (err) { log('session:notify', String(err)) }
  }
  return { removed: ids, ...(pendingLogs && { cleanupPending: true }) }
}
