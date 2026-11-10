import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { desktop, secrets } from '../sidecar/host'
import { load, replaceFile, save } from './store'
import { home } from './workflows'
import { openActions } from './meetings'
import { gitBase, gitBranches, gitFetch, gitStatus, gitSwitch } from './git'
import { branchFor, fold, type Task, type TaskMark } from '../shared/types'
import { t } from '../shared/i18n'
import { KEYCHAIN } from './platform'

/**
 * Tasks: every meeting's action items (their actions.json, ticked there too) plus ~/those-guys/tasks.json, which holds the ones made
 * in Tasks and Tasks' marks on any item (seen, snoozed, dismissed, the branch and chat its work started in). Jira and Linear issues
 * assigned to you are read, nothing written to them: Jira through Atlassian sign-ins (any number of accounts and sites, in
 * <userData>/jira.json, each account's tokens sealed in atlassian.json) or, in a build without one, API tokens; Linear with a personal key.
 */

type Own = { id: string; text: string; owner?: string; due?: string; done?: boolean; doneAt?: number; at: number }
type File = { local: Own[]; marks: Record<string, TaskMark> }
const file = () => join(home(), 'tasks.json')
function readFile(): File {
  try {
    const j = JSON.parse(readFileSync(file(), 'utf8'))
    return { local: Array.isArray(j.local) ? j.local.filter((x: any) => typeof x?.text === 'string') : [], marks: j.marks && typeof j.marks === 'object' ? j.marks : {} }
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { local: [], marks: {} }
    if (!(e instanceof SyntaxError)) throw e // unreadable isn't empty: saving over it would wipe it
    renameSync(file(), `${file()}.corrupt-${Date.now()}`) // torn: kept aside, like store.load, and the list starts over
    return { local: [], marks: {} }
  }
}
const write = (f: File) => (mkdirSync(home(), { recursive: true }), writeFileSync(file() + '.tmp', JSON.stringify(f, null, 2) + '\n'), replaceFile(file() + '.tmp', file()))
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
type Conn = { token: string; name: string }
/** A Jira site: through an Atlassian sign-in (its cloud id and the account whose tokens it reads with), or, in a build without the sign-in, by API token. */
type Jira = { site: string; name: string; who: string; cloud?: string; account?: string; email?: string; token?: string }
/** An Atlassian account signed in: its refresh token, sealed; every site picked from it reads with it. */
type Acct = { id: string; who: string; token: string }
type Site = { id: string; url: string; name: string }
type Grant = { access_token: string; refresh_token: string; expires_in: number }
const conn = (k: Tracker) => load<Conn | null>(`${k}.json`, null)
const jiras = (): Jira[] => [load<Jira[]>('jira.json', [])].flat().filter((c) => c?.who) // one from before several: connect again
const accts = () => load<Acct[]>('atlassian.json', [])
const LINEAR = () => process.env.TG_LINEAR_API ?? 'https://api.linear.app/graphql'
const AUTH = () => process.env.TG_ATLASSIAN_API ?? 'https://auth.atlassian.com' // a local fake Atlassian in tests
const API = () => process.env.TG_ATLASSIAN_API ?? 'https://api.atlassian.com'
// the Atlassian OAuth 2.0 (3LO) app, from .env.local at build time; without it Jira connects by API token
const ID = (): string | undefined => import.meta.env.MAIN_VITE_ATLASSIAN_CLIENT_ID
const SECRET = (): string | undefined => import.meta.env.MAIN_VITE_ATLASSIAN_CLIENT_SECRET
const PORT = 47815
const REDIRECT = `http://localhost:${PORT}/callback` // as registered with the app: exactly this

async function linear(token: string, query: string) {
  const r = await fetch(LINEAR(), { method: 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) })
  if (r.status === 401 || r.status === 400) throw new Error(t('Linear refused the key. Connect again with a personal API key.'))
  if (!r.ok) throw new Error(`Linear: HTTP ${r.status}`)
  const j = await r.json()
  if (j.errors?.length) throw new Error(`Linear: ${j.errors[0].message}`)
  return j.data
}
async function getJson(url: string, auth: string, refused: string) {
  const r = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' } })
  if (r.status === 401 || r.status === 403) throw new Error(refused)
  if (!r.ok) throw new Error(`Jira: HTTP ${r.status}`)
  return r.json()
}
/** A Jira API path on a site (its token unsealed, if it has one). */
const jira = async (c: Jira, path: string) => c.account
  ? getJson(`${API()}/ex/jira/${c.cloud}${path}`, `Bearer ${await accessFor(c.account)}`, t('Jira refused the sign-in: sign in with Atlassian again.'))
  : getJson(`${c.site}${path}`, `Basic ${Buffer.from(`${c.email}:${c.token}`).toString('base64')}`, t('Jira refused the token. Check the site, your email and the API token.'))

async function grant(body: Record<string, string>): Promise<Grant> {
  const r = await fetch(`${AUTH()}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: ID(), client_secret: SECRET(), ...body }) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error === 'invalid_grant' ? t('Signed out of Atlassian: sign in with Atlassian again.') : (j.error_description ?? `Atlassian: HTTP ${r.status}`))
  return j
}
const access = new Map<string, { token: string; exp: number }>()
const refreshing = new Map<string, Promise<string>>()
const keepGrant = async (id: string, who: string, r: Grant) => {
  const token = await secrets.seal(r.refresh_token)
  save('atlassian.json', [...accts().filter((a) => a.id !== id), { id, who, token }])
  access.set(id, { token: r.access_token, exp: Date.now() + r.expires_in * 1000 })
}
/** An account's access token, refreshed when it runs out. Each refresh hands back a new refresh token that replaces the old (which then stops working), so one at a time per account. */
function accessFor(id: string): Promise<string> {
  const a = access.get(id)
  if (a && a.exp > Date.now() + 60_000) return Promise.resolve(a.token)
  let p = refreshing.get(id)
  if (!p) {
    p = (async () => {
      const acc = accts().find((x) => x.id === id)
      if (!acc) throw new Error(t('Signed out of Atlassian: sign in with Atlassian again.'))
      const r = await grant({ grant_type: 'refresh_token', refresh_token: await secrets.unseal(acc.token) })
      if (accts().some((x) => x.id === id)) await keepGrant(id, acc.who, r) // not if disconnected meanwhile
      return r.access_token
    })().finally(() => refreshing.delete(id))
    refreshing.set(id, p)
  }
  return p
}

export const trackers = () => ({ jira: jiras().map(({ site, name, who }) => ({ site, name, who })), linear: conn('linear')?.name ?? null, atlassian: !!(ID() && SECRET()) })

const page = (text: string) => `<!doctype html><meta charset="utf-8"><title>Those guys</title><body style="font:16px system-ui;display:grid;place-items:center;height:90vh;margin:0"><p>${text}</p>`
let pending: { r: Grant; sites: Site[] } | null = null
let cancel: (() => void) | null = null
/** Stops a sign-in waiting on the browser. */
export const cancelJira = () => cancel?.()

/** Signs an Atlassian account in through the browser (any number of them, each its own tokens); the Jira sites it can read, to pick from with addJiraSites. */
export async function signInJira(): Promise<Site[]> {
  if (!ID() || !SECRET()) throw new Error(t('The Atlassian sign-in isn’t set up in this build.'))
  if (!(await secrets.available())) throw new Error(t('{keychain} isn’t available to keep the sign-in safe.', { keychain: KEYCHAIN }))
  cancel?.()
  const state = randomBytes(16).toString('base64url'), verifier = randomBytes(32).toString('base64url')
  const code = await new Promise<string>((resolve, reject) => {
    const servers = ['127.0.0.1', '::1'].map(() => createServer((req, res) => {
      const u = new URL(req.url ?? '/', REDIRECT)
      if (u.pathname !== '/callback') return void res.writeHead(404).end()
      const got = u.searchParams.get('state') === state ? u.searchParams.get('code') : null
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(page(got ? t('Connected. You can close this tab and go back to Those guys.') : t('Atlassian didn’t connect. You can close this tab and try again.')))
      done()
      if (got) resolve(got)
      else reject(new Error(u.searchParams.get('error') === 'access_denied' ? t('Atlassian sign-in was cancelled.') : t('Atlassian sign-in failed.')))
    }))
    const timer = setTimeout(() => (done(), reject(new Error(t('Atlassian sign-in timed out.')))), 5 * 60_000)
    const done = () => (clearTimeout(timer), (cancel = null), servers.forEach((s) => s.close()))
    cancel = () => (done(), reject(new Error(t('Atlassian sign-in was cancelled.'))))
    // localhost is 127.0.0.1 or ::1, whichever the browser tries: both listen (::1 only where there's IPv6)
    servers.forEach((s, i) => s.on('error', (err: NodeJS.ErrnoException) => {
      if (i && err.code !== 'EADDRINUSE') return
      done()
      reject(err.code === 'EADDRINUSE' ? new Error(t('Port {port} is in use and the Atlassian sign-in needs it: quit what uses it and try again.', { port: PORT })) : err)
    }))
    servers[1].listen(PORT, '::1')
    servers[0].listen(PORT, '127.0.0.1', () => {
      const q = new URLSearchParams({
        audience: 'api.atlassian.com', client_id: ID()!, scope: 'read:jira-work read:jira-user offline_access', redirect_uri: REDIRECT, state, response_type: 'code', prompt: 'consent',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      })
      void desktop.open(`${AUTH()}/authorize?${q}`)
    })
  })
  const r = await grant({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier })
  const sites = (await getJson(`${API()}/oauth/token/accessible-resources`, `Bearer ${r.access_token}`, t('Atlassian sign-in failed.')) as Site[]).map(({ id, url, name }) => ({ id, url, name }))
  if (!sites.length) throw new Error(t('That Atlassian account has no Jira site.'))
  pending = { r, sites }
  return sites
}

/** The sites picked from the last sign-in, each kept as its own connection; the account they're read as. */
export async function addJiraSites(ids: string[]): Promise<string> {
  const p = pending, picked = p?.sites.filter((s) => ids.includes(s.id)) ?? []
  if (!p || !picked.length) throw new Error(t('Sign in with Atlassian again.'))
  const me = await getJson(`${API()}/ex/jira/${picked[0].id}/rest/api/3/myself`, `Bearer ${p.r.access_token}`, t('Atlassian sign-in failed.'))
  const id = String(me.accountId), who = String(me.emailAddress || me.displayName)
  pending = null
  await keepGrant(id, who, p.r) // signed in again: its new tokens for all its sites
  save('jira.json', [...jiras().filter((c) => !picked.some((s) => s.url === c.site)), ...picked.map((s): Jira => ({ site: s.url, name: s.name, who, cloud: s.id, account: id }))])
  return who
}

/** Checks the token (Jira: site, email and API token; Linear: a personal API key) and keeps it sealed; the name it answers to. */
export async function connectTracker(k: Tracker, token: string, site?: string, email?: string): Promise<string> {
  const c = { token: token.trim(), site: `https://${(site ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`, email: email?.trim() }
  if (!c.token || (k === 'jira' && (c.site === 'https://' || !c.email))) throw new Error(t('Fill in every field.'))
  if (!(await secrets.available())) throw new Error(t('{keychain} isn’t available to keep the token safe.', { keychain: KEYCHAIN }))
  if (k === 'linear') {
    const name = String((await linear(c.token, '{ viewer { name } }')).viewer.name)
    save('linear.json', { token: await secrets.seal(c.token), name } satisfies Conn)
    return name
  }
  const name = String((await jira({ ...c, name: '', who: '' }, '/rest/api/3/myself')).displayName)
  save('jira.json', [...jiras().filter((x) => x.site !== c.site), { ...c, name: new URL(c.site).host.split('.')[0], who: name, token: await secrets.seal(c.token) }])
  return name
}
/** Linear, or one Jira site; an account's tokens go with its last site. */
export function disconnectTracker(k: Tracker, site?: string) {
  if (k === 'linear') return save('linear.json', null)
  const left = jiras().filter((c) => c.site !== site)
  save('jira.json', left)
  for (const a of accts()) if (!left.some((c) => c.account === a.id)) access.delete(a.id)
  save('atlassian.json', accts().filter((a) => left.some((c) => c.account === a.id)))
}

/** What a Jira loop's When can pick from, across every site: issue types, statuses and project keys, and who reported your recent tickets. */
export async function jiraFields(): Promise<{ types: string[]; statuses: string[]; projects: string[]; reporters: string[] }> {
  const names = (xs: unknown) => [...new Set((Array.isArray(xs) ? xs : []).map((x: any) => String(x?.name ?? '')).filter(Boolean))]
  const per = await Promise.all(jiras().map(async (c) => {
    const k = { ...c, token: c.token && (await secrets.unseal(c.token)) }
    const get = (path: string) => jira(k, path).catch(() => null)
    const [types, statuses, projects, mine] = await Promise.all([get('/rest/api/3/issuetype'), get('/rest/api/3/status'), get('/rest/api/3/project/search?maxResults=100'),
      get(`/rest/api/3/search/jql?jql=${encodeURIComponent('assignee = currentUser() ORDER BY updated DESC')}&fields=reporter&maxResults=100`)])
    return { types: names(types), statuses: names(statuses), projects: (projects?.values ?? []).map((p: any) => String(p.key)), reporters: (mine?.issues ?? []).map((x: any) => String(x.fields?.reporter?.displayName ?? '')).filter(Boolean) }
  }))
  const all = (k: 'types' | 'statuses' | 'projects' | 'reporters') => [...new Set(per.flatMap((x) => x[k]))].sort((a, b) => a.localeCompare(b))
  return { types: all('types'), statuses: all('statuses'), projects: all('projects'), reporters: all('reporters') }
}

/** Whether Jira or Linear is connected: either is enough for a review to read the issue a PR names. */
export const trackerConnected = () => jiras().length > 0 || !!conn('linear')

/**
 * One issue by its key (BILL-212), for a PR's review: its title, link and text (description and its last comments), from the
 * first connected tracker that has it; null when none does or none is connected. Read only, like the rest.
 */
export async function trackerIssue(ref: string): Promise<{ source: 'jira' | 'linear'; ref: string; title: string; url: string; text: string; meta?: string } | null> {
  if (!/^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/.test(ref)) return null
  for (const c of jiras()) {
    try {
      const r = await jira({ ...c, token: c.token && (await secrets.unseal(c.token)) }, `/rest/api/2/issue/${ref}?fields=summary,description,comment,issuetype,reporter,assignee,status`) // v2: the description as text, not Atlassian's document JSON
      const comments = (r.fields?.comment?.comments ?? []).slice(-5).map((x: any) => `${x.author?.displayName ?? 'someone'}: ${String(x.body ?? '').trim()}`)
      return { source: 'jira', ref, title: String(r.fields?.summary ?? ref), url: `${c.site}/browse/${ref}`, text: [String(r.fields?.description ?? '').trim(), ...(comments.length ? ['Comments:', ...comments] : [])].filter(Boolean).join('\n\n'),
        meta: [`Type: ${r.fields?.issuetype?.name ?? '?'}`, `Status: ${r.fields?.status?.name ?? '?'}`, `Reporter: ${r.fields?.reporter?.displayName ?? '?'}`, `Assignee: ${r.fields?.assignee?.displayName ?? 'nobody'}`].join('\n') }
    } catch {} // not on this site, or it refused: the next one
  }
  const lin = conn('linear')
  if (!lin) return null
  try {
    const d = await linear(await secrets.unseal(lin.token), `{ issue(id: "${ref}") { identifier title description url comments(first: 5) { nodes { body user { name } } } } }`)
    const x = d?.issue
    if (!x) return null
    const comments = (x.comments?.nodes ?? []).map((c: any) => `${c.user?.name ?? 'someone'}: ${String(c.body ?? '').trim()}`)
    return { source: 'linear', ref: x.identifier, title: String(x.title), url: x.url, text: [String(x.description ?? '').trim(), ...(comments.length ? ['Comments:', ...comments] : [])].filter(Boolean).join('\n\n') }
  } catch {
    return null
  }
}

/**
 * Open issues assigned to you in each connected tracker (every Jira site), with Tasks' marks; one that fails says why in `errors`, by site for Jira.
 * `statuses`: on Jira, also the resolved ones in these (a loop on Done tickets).
 */
export async function trackerIssues(statuses: string[] = []): Promise<{ tasks: Task[]; errors: Record<string, string> }> {
  const errors: Record<string, string> = {}
  const get = async (k: string, f: () => Promise<Task[]>) => {
    try {
      return await f()
    } catch (e: any) {
      errors[k] = e?.message ?? String(e)
      return []
    }
  }
  const lin = conn('linear')
  const all = await Promise.all([
    ...jiras().map((c) => get(c.site, async () => {
      const host = new URL(c.site).host
      const r = await jira({ ...c, token: c.token && (await secrets.unseal(c.token)) }, `/rest/api/3/search/jql?jql=${encodeURIComponent(`assignee = currentUser() AND ${statuses.length ? `(resolution = Unresolved OR status in (${statuses.map((x) => JSON.stringify(x)).join(', ')}))` : 'resolution = Unresolved'} ORDER BY updated DESC`)}&fields=summary,duedate,project,status,priority,issuetype,reporter&maxResults=50`)
      return (r.issues ?? []).map(({ key, fields: f }: any): Task => ({
        key: `j:${host}:${key}`, source: 'jira', text: String(f?.summary ?? key), due: f?.duedate ?? undefined, label: f?.project?.name, ref: key, url: `${c.site}/browse/${key}`, mine: true,
        status: f?.status?.name, priority: f?.priority?.name, kind: f?.issuetype?.name, reporter: f?.reporter?.displayName, doing: f?.status?.statusCategory?.key === 'indeterminate',
      }))
    })),
    lin ? get('linear', async () => {
      const d = await linear(await secrets.unseal(lin.token), '{ viewer { assignedIssues(first: 50, filter: { state: { type: { nin: ["completed", "canceled"] } } }) { nodes { identifier title url dueDate team { name } } } } }')
      return (d.viewer.assignedIssues.nodes ?? []).map((x: any): Task => ({ key: `n:${x.identifier}`, source: 'linear', text: String(x.title), due: x.dueDate ?? undefined, label: x.team?.name, ref: x.identifier, url: x.url, mine: true }))
    }) : [],
  ])
  const { marks } = readFile()
  return { tasks: all.flat().map(marked(marks)).filter((x) => !x.gone), errors }
}
