import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { secrets } from '../sidecar/host'
import { load, save } from './store'
import { home } from './workflows'
import { openActions } from './meetings'
import { gitBase, gitBranches, gitFetch, gitStatus, gitSwitch } from './git'
import { branchFor, fold, type Task, type TaskMark } from '../shared/types'
import { t } from '../shared/i18n'

/**
 * Tasks: every meeting's action items (their actions.json, ticked there too) plus ~/those-guys/tasks.json, which holds the ones made
 * in Tasks and Tasks' marks on any item (seen, snoozed, dismissed, the branch and chat its work started in). Jira and Linear issues
 * assigned to you are read with a personal token, kept sealed in <userData>/jira.json and linear.json; nothing is written to them.
 */

type Own = { id: string; text: string; owner?: string; due?: string; done?: boolean; doneAt?: number; at: number }
type File = { local: Own[]; marks: Record<string, TaskMark> }
const file = () => join(home(), 'tasks.json')
function readFile(): File {
  try {
    const j = JSON.parse(readFileSync(file(), 'utf8'))
    return { local: Array.isArray(j.local) ? j.local.filter((x: any) => typeof x?.text === 'string') : [], marks: j.marks && typeof j.marks === 'object' ? j.marks : {} }
  } catch {
    return { local: [], marks: {} }
  }
}
const write = (f: File) => (mkdirSync(home(), { recursive: true }), writeFileSync(file(), JSON.stringify(f, null, 2) + '\n'))
const WEEK = 7 * 86_400_000
const marked = (marks: File['marks']) => (x: Task): Task => ({ ...x, ...marks[x.key] })

/** Meetings' items (keyed by meeting and text, so a regenerated actions.json keeps its marks) and your own, open or ticked this week; dismissed ones out. */
export function listTasks(): Task[] {
  const { local, marks } = readFile()
  const since = Date.now() - WEEK
  // one carried on by a later related meeting keeps the marks it had under the earlier one (seen, snoozed, its branch and chat)
  // ponytail: matched by text alone, any earlier meeting; walk previous() like setDone if two meetings share an item's words
  const keyOf = (id: string, x: { text: string; earlier?: boolean }) => {
    const k = `m:${id}:${fold(x.text)}`, tail = `:${fold(x.text)}`
    return !x.earlier || marks[k] ? k : (Object.keys(marks).find((m) => m.startsWith('m:') && m.endsWith(tail)) ?? k)
  }
  const from: Task[] = openActions(since).map(({ i, id, ...x }) => ({ ...x, key: keyOf(id, x), source: 'meeting', id, i }))
  const own: Task[] = local.filter((x) => !x.done || (x.doneAt ?? 0) > since).map(({ id, at: _, ...x }) => ({ ...x, key: `l:${id}`, source: 'local', mine: true }))
  return [...from, ...own].map(marked(marks)).filter((x) => !x.gone)
}

export function addTask(text: string, due?: string): Task {
  if (!text.trim()) throw new Error(t('A task needs a name.'))
  const f = readFile()
  const x: Own = { id: randomUUID().slice(0, 8), text: text.trim(), ...(due && { due }), at: Date.now() }
  write({ ...f, local: [...f.local, x] })
  return { text: x.text, due: x.due, key: `l:${x.id}`, source: 'local', mine: true }
}

/** One of your own: its name, owner or due date changed, or ticked. */
export function editTask(key: string, patch: { text?: string; owner?: string; due?: string; done?: boolean }) {
  const f = readFile()
  const x = f.local.find((y) => `l:${y.id}` === key)
  if (!x) throw new Error(t('Only tasks made here can be edited here.'))
  if (patch.text?.trim()) x.text = patch.text.trim()
  for (const k of ['owner', 'due'] as const) if (k in patch) patch[k]?.trim() ? (x[k] = patch[k]!.trim()) : delete x[k]
  if (patch.done !== undefined) patch.done ? Object.assign(x, { done: true, doneAt: Date.now() }) : (delete x.done, delete x.doneAt)
  write(f)
}

/** Sets (null: clears) Tasks' marks on any item. */
export function markTask(key: string, patch: { [K in keyof TaskMark]?: TaskMark[K] | null }) {
  const f = readFile()
  const m: Record<string, unknown> = { ...f.marks[key] }
  for (const [k, v] of Object.entries(patch)) v === null ? delete m[k] : (m[k] = v)
  if (Object.keys(m).length) f.marks[key] = m as TaskMark
  else delete f.marks[key]
  write(f)
}

/** Starts work on a task in a project: its branch made from the default branch (or switched to, if it's there already); none for a folder without git. Refused with uncommitted changes, which would come along. */
export async function startTask(key: string, pid: string, dir: string, text: string, ref?: string): Promise<string | undefined> {
  let branch: string | undefined = branchFor(text, ref)
  if (!existsSync(join(dir, '.git'))) branch = undefined
  else {
    const st = await gitStatus(dir)
    if (st?.branch !== branch) {
      if (!st || st.dirty) throw new Error(t('{branch} has uncommitted changes: commit or stash them first, so the task’s branch starts clean.', { branch: st?.branch ?? dir }))
      await gitFetch(dir) // so the branch starts from today's main; offline it starts from the last fetch
      const there = (await gitBranches(dir)).includes(branch)
      const err = await gitSwitch(dir, branch, !there, there ? undefined : await gitBase(dir))
      if (err) throw new Error(err)
    }
  }
  markTask(key, { pid, branch: branch ?? null, seen: true })
  return branch
}

/* ---------- Jira and Linear, read only ---------- */

type Tracker = 'jira' | 'linear'
type Conn = { token: string; site?: string; email?: string; name: string }
const conn = (k: Tracker) => load<Conn | null>(`${k}.json`, null)
const LINEAR = () => process.env.TG_LINEAR_API ?? 'https://api.linear.app/graphql'

async function linear(token: string, query: string) {
  const r = await fetch(LINEAR(), { method: 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) })
  if (r.status === 401 || r.status === 400) throw new Error(t('Linear refused the key. Connect again with a personal API key.'))
  if (!r.ok) throw new Error(`Linear: HTTP ${r.status}`)
  const j = await r.json()
  if (j.errors?.length) throw new Error(`Linear: ${j.errors[0].message}`)
  return j.data
}
async function jira(c: Pick<Conn, 'site' | 'email' | 'token'>, path: string) {
  const r = await fetch(`${c.site}${path}`, { headers: { Authorization: `Basic ${Buffer.from(`${c.email}:${c.token}`).toString('base64')}`, Accept: 'application/json' } })
  if (r.status === 401 || r.status === 403) throw new Error(t('Jira refused the token. Check the site, your email and the API token.'))
  if (!r.ok) throw new Error(`Jira: HTTP ${r.status}`)
  return r.json()
}

export const trackers = () => ({ jira: conn('jira')?.name ?? null, linear: conn('linear')?.name ?? null })

/** Checks the token (Jira: site, email and API token; Linear: a personal API key) and keeps it sealed; the name it answers to. */
export async function connectTracker(k: Tracker, token: string, site?: string, email?: string): Promise<string> {
  const c = { token: token.trim(), ...(k === 'jira' && { site: `https://${(site ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`, email: email?.trim() }) }
  if (!c.token || (k === 'jira' && (c.site === 'https://' || !c.email))) throw new Error(t('Fill in every field.'))
  if (!(await secrets.available())) throw new Error(t('macOS Keychain isn’t available to keep the token safe.'))
  const name = k === 'linear' ? String((await linear(c.token, '{ viewer { name } }')).viewer.name) : String((await jira(c, '/rest/api/3/myself')).displayName)
  save(`${k}.json`, { ...c, token: await secrets.seal(c.token), name } satisfies Conn)
  return name
}
export const disconnectTracker = (k: Tracker) => save(`${k}.json`, null)

/** Open issues assigned to you in each connected tracker, with Tasks' marks; a tracker that fails says why in `errors`. */
export async function trackerIssues(): Promise<{ tasks: Task[]; errors: Partial<Record<Tracker, string>> }> {
  const errors: Partial<Record<Tracker, string>> = {}
  const get = async (k: Tracker, f: (c: Conn) => Promise<Task[]>) => {
    const c = conn(k)
    if (!c) return []
    try {
      return await f({ ...c, token: await secrets.unseal(c.token) })
    } catch (e: any) {
      errors[k] = e?.message ?? String(e)
      return []
    }
  }
  const [j, l] = await Promise.all([
    get('jira', async (c) => {
      const r = await jira(c, `/rest/api/3/search/jql?jql=${encodeURIComponent('assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC')}&fields=summary,duedate,project&maxResults=50`)
      return (r.issues ?? []).map((x: any): Task => ({ key: `j:${x.key}`, source: 'jira', text: String(x.fields?.summary ?? x.key), due: x.fields?.duedate ?? undefined, label: x.fields?.project?.name, ref: x.key, url: `${c.site}/browse/${x.key}`, mine: true }))
    }),
    get('linear', async (c) => {
      const d = await linear(c.token, '{ viewer { assignedIssues(first: 50, filter: { state: { type: { nin: ["completed", "canceled"] } } }) { nodes { identifier title url dueDate team { name } } } } }')
      return (d.viewer.assignedIssues.nodes ?? []).map((x: any): Task => ({ key: `n:${x.identifier}`, source: 'linear', text: String(x.title), due: x.dueDate ?? undefined, label: x.team?.name, ref: x.identifier, url: x.url, mine: true }))
    }),
  ])
  const { marks } = readFile()
  return { tasks: [...j, ...l].map(marked(marks)).filter((x) => !x.gone), errors }
}
