import { workflowFacts } from './eventRuns'
import { desktop, notify as systemNotify } from '../sidecar/host'
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { MeetingEvent, ModelChoice, PermissionMode, Workflow, WorkflowDraft } from '../shared/types'
import { WorkflowDraftSchema, WorkflowSchema } from '../shared/api'
import { getAccount, localAccountId } from './accounts'
import { resolveModel } from './agents/models'
import { oneTurn } from './agents/turn'
import { createChat, followUpsOf, getChat, runsOf, send, sendMessage, showApp } from './chats'
import { getPrefs } from './look'
import { log } from './log'
import { load, replaceFile, save } from './store'
import { gitRemote } from './git'
import { dateLocale, t } from '../shared/i18n'
import { brief } from './brain'

/** ~/those-guys: recipes/ holds one <id>.md per workflow, workspaces/<id>/ is where a global one works. */
export const home = () => join(homedir(), 'those-guys')
export const recipesDir = () => join(home(), 'recipes')
export const recipeFile = (id: string) => join(recipesDir(), `${id}.md`)
export const workspaceOf = (id: string) => join(home(), 'workspaces', id)

/* ---------- recipes: a flat key: value header (plus `- item` lists) and the prompt below it ---------- */

const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2')

/** The header's keys (a list for `key:` followed by `- item` lines) and the body below it. Teams use the same format. */
export function parseHeader(text: string): { f: Record<string, string | string[]>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'))
  if (!m) throw new Error(t('The recipe needs a header between two --- lines'))
  const f: Record<string, string | string[]> = {}
  let list: string[] | null = null
  for (const line of m[1].split('\n')) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item && list) {
      list.push(unquote(item[1]))
      continue
    }
    const kv = /^([\w-]+):\s*(.*)$/.exec(line)
    if (!kv) throw new Error(t("Can't read this line: {line}", { line: line.trim() }))
    // an empty value opens a list (projects:), else it's a plain value
    list = kv[2].trim() ? null : []
    f[kv[1]] = list ?? (kv[2].trim() === '[]' ? [] : unquote(kv[2]))
  }
  return { f, body: m[2] }
}

export function parseRecipe(id: string, text: string): Workflow {
  const { f, body } = parseHeader(text)
  const str = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : '')
  const w = WorkflowSchema.parse({
    id,
    name: str('name') || id,
    prompt: body,
    schedule: str('schedule') || null,
    on: (str('on') || null) as MeetingEvent | null,
    model: { accountId: str('agent'), model: str('model') || 'default', effort: str('effort') || 'high' },
    mode: (str('mode') || 'auto') as PermissionMode,
    enabled: str('enabled') === 'true',
    projects: Array.isArray(f.projects) ? f.projects : str('projects') ? [str('projects')] : [],
    ...loopParts(f, str),
  })
  if (w.schedule) parseCron(w.schedule)
  return { ...w, prompt: w.prompt.trim() }
}

/** A loop's keys in the header, each left out when unset (a plain workflow's recipe stays as it was). */
function loopParts(f: Record<string, string | string[]>, str: (k: string) => string): Partial<Workflow> {
  const list = (k: string) => (Array.isArray(f[k]) ? (f[k] as string[]) : str(k) ? [str(k)] : [])
  const num = (k: string) => (str(k) && Number.isFinite(Number(str(k))) ? Number(str(k)) : undefined)
  const o: Partial<Workflow> = {}
  const kind = str('source')
  if (kind === 'jira' || kind === 'linear') o.source = { kind, types: list('issue-types'), projects: list('issue-projects'), ...(list('issue-reporters').length ? { reporters: list('issue-reporters') } : {}), ...(list('issue-statuses').length ? { statuses: list('issue-statuses') } : {}) }
  if (kind === 'slack') {
    const on = str('slack-on')
    o.source = { kind, types: [], projects: [], on: on === 'mention' || on === 'message' || on === 'dm' ? on : 'react', channels: list('slack-channels'), who: str('slack-who') === 'anyone' ? 'anyone' : 'me', ...(str('slack-emoji') ? { emoji: str('slack-emoji') } : {}) }
  }
  if (kind === 'github') {
    const on = str('github-on')
    o.source = { kind, types: [], projects: [], event: on === 'review' || on === 'checks' || on === 'changes' || on === 'pr' || on === 'updated' ? on : 'issue', repos: list('github-repos'),
      ...(list('github-labels').length ? { labels: list('github-labels') } : {}), ...(list('github-authors').length ? { authors: list('github-authors') } : {}), ...(str('github-query') ? { query: str('github-query') } : {}) }
  }
  if (str('only-if')) o.onlyIf = str('only-if')
  const map = list('project-map').map((x) => /^([^=]+?)\s*=\s*(.+)$/.exec(x)).filter((m): m is RegExpExecArray => !!m)
  if (map.length) o.projectMap = Object.fromEntries(map.map((m) => [m[1].trim(), m[2].trim()]))
  if (list('until').length) o.until = list('until')
  if (str('check')) o.check = str('check')
  if (str('acceptance') === 'true') o.acceptance = true
  if (str('backlog') === 'true') o.backlog = true
  if (num('turns')) o.turns = num('turns')
  if (num('budget-5h')) o.pct5h = num('budget-5h')
  if (num('budget-week')) o.pctWeek = num('budget-week')
  if (str('draft-pr') === 'true') o.draftPr = true
  const json = (k: string) => { try { return str(k) ? JSON.parse(str(k)) : undefined } catch { throw new Error(t("Can't read the {field} line", { field: k })) } }
  if (json('then')?.length) o.then = json('then')
  if (json('checker')) o.checker = json('checker')
  if (json('layout')) o.layout = json('layout')
  if (str('notify-pause') === 'true') o.notifyPause = true
  if (list('flag-if').length) o.flagIf = list('flag-if')
  return o
}

/** Whether it's a loop (checked after each turn, or started by a tracker) rather than a one-turn workflow. */
export const isLoop = (w: Pick<Workflow, 'until' | 'check' | 'source' | 'then'>) => !!(w.until?.length || w.check?.trim() || w.source || w.then?.length)

export function serializeRecipe(w: Workflow): string {
  const one = (v: string) => v.replace(/\s*\n\s*/g, ' ').trim()
  return [
    '---',
    `name: ${one(w.name)}`,
    `schedule: ${w.schedule ? one(w.schedule) : ''}`,
    `on: ${w.on ?? ''}`,
    `agent: ${w.model.accountId}`,
    `model: ${w.model.model}`,
    `effort: ${w.model.effort}`,
    `mode: ${w.mode}`,
    `enabled: ${w.enabled}`,
    'projects:',
    ...w.projects.map((p) => `  - ${one(p)}`),
    ...loopLines(w, one),
    '---',
    w.prompt.trim(),
    '',
  ].join('\n')
}

function loopLines(w: Workflow, one: (v: string) => string): string[] {
  const out: string[] = []
  const list = (k: string, xs?: string[]) => xs?.length && out.push(`${k}:`, ...xs.map((x) => `  - ${one(x)}`))
  if (w.source?.kind === 'slack') {
    out.push('source: slack', `slack-on: ${w.source.on ?? 'react'}`)
    if (w.source.emoji?.trim()) out.push(`slack-emoji: ${one(w.source.emoji.replace(/:/g, ''))}`)
    list('slack-channels', w.source.channels?.map((c) => c.replace(/^#/, ''))) // # starts a comment in the header
    out.push(`slack-who: ${w.source.who ?? 'me'}`)
  } else if (w.source?.kind === 'github') {
    out.push('source: github', `github-on: ${w.source.event ?? 'issue'}`)
    list('github-repos', w.source.repos)
    list('github-labels', w.source.labels)
    list('github-authors', w.source.authors)
    if (w.source.query?.trim()) out.push(`github-query: '${one(w.source.query)}'`) // it may start and end with quotes of its own: unquote takes this pair
  } else if (w.source) {
    out.push(`source: ${w.source.kind}`)
    list('issue-types', w.source.types)
    list('issue-projects', w.source.projects)
    if (w.source.kind === 'jira') list('issue-reporters', w.source.reporters)
    if (w.source.kind === 'jira') list('issue-statuses', w.source.statuses)
  }
  if (w.onlyIf?.trim()) out.push(`only-if: ${one(w.onlyIf)}`)
  list('project-map', Object.entries(w.projectMap ?? {}).map(([k, v]) => `${k} = ${v}`))
  list('until', w.until)
  if (w.check?.trim()) out.push(`check: ${one(w.check)}`)
  if (w.checker) out.push(`checker: ${JSON.stringify(w.checker)}`)
  if (w.acceptance) out.push('acceptance: true')
  if (w.backlog) out.push('backlog: true')
  if (w.turns) out.push(`turns: ${w.turns}`)
  if (w.pct5h) out.push(`budget-5h: ${w.pct5h}`)
  if (w.pctWeek) out.push(`budget-week: ${w.pctWeek}`)
  if (w.draftPr) out.push('draft-pr: true')
  if (w.then?.length) out.push(`then: ${JSON.stringify(w.then)}`) // one line of JSON: the header is flat
  if (w.layout && Object.keys(w.layout).length) out.push(`layout: ${JSON.stringify(w.layout)}`)
  if (w.notifyPause) out.push('notify-pause: true')
  list('flag-if', w.flagIf)
  return out
}

/* ---------- cron: minute hour day-of-month month day-of-week, local time ---------- */

const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const
const names = () => [t('minute'), t('hour'), t('day of month'), t('month'), t('weekday')]

function field(s: string, i: number): Set<number> {
  const [lo, hi] = RANGES[i]
  const out = new Set<number>()
  for (const part of s.split(',')) {
    const m = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!m) throw new Error(t("Can't read the {field} field: {value}", { field: names()[i], value: s }))
    const a = m[1] ? lo : +m[2]
    const b = m[1] ? hi : m[3] != null ? +m[3] : m[4] ? hi : a
    const step = m[4] ? +m[4] : 1
    if (a < lo || b > hi || a > b || step < 1) throw new Error(t('The {field} field is out of range ({lo}-{hi}): {value}', { field: names()[i], lo, hi, value: s }))
    for (let v = a; v <= b; v += step) out.add(v)
  }
  return out
}

/** A matcher for a 5-field cron expression; throws with a readable reason when it can't be read. */
export function parseCron(expr: string): (d: Date) => boolean {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error(t('A schedule has 5 fields: minute hour day-of-month month weekday, e.g. 0 9 * * 1-5'))
  const [mi, h, dom, mon, dow] = parts.map(field)
  if (dow.has(7)) dow.add(0) // 7 is Sunday too
  // cron's rule: with both day fields restricted, either one matching is enough
  const either = parts[2] !== '*' && parts[4] !== '*'
  return (d) => {
    const day = either ? dom.has(d.getDate()) || dow.has(d.getDay()) : dom.has(d.getDate()) && dow.has(d.getDay())
    return day && mi.has(d.getMinutes()) && h.has(d.getHours()) && mon.has(d.getMonth() + 1)
  }
}

/** The next minute after `from` the schedule fires, looking a year ahead at most. */
export function nextRun(expr: string, from = new Date()): Date | null {
  const match = parseCron(expr)
  const d = new Date(from)
  d.setSeconds(0, 0)
  for (let i = 0; i < 366 * 24 * 60; i++) {
    d.setMinutes(d.getMinutes() + 1)
    if (match(d)) return d
  }
  return null
}

/* ---------- the list ---------- */

// Set by index.ts. A recipe names a project by its git remote (github.com/org/repo) when it has one, so a synced
// recipe runs in that repo on every computer; the app itself only ever sees folders.
let remotes = { toKey: (_path: string): string | undefined => undefined, toPath: (_key: string): string | undefined => undefined }
export const setRemotes = (r: typeof remotes) => (remotes = r)
/** The open project cloned from this remote (github.com/org/repo), if any. */
export const pathOfRemote = (key: string) => remotes.toPath(key)
const isKey = (x: string) => !/^([a-z]:)?[\\/]/i.test(x)
/** A folder as a recipe names it: its remote, asked of git when the project's isn't known yet (or it isn't open). */
const keyOf = async (x: string) => (isKey(x) ? x : remotes.toKey(x) ?? (existsSync(x) ? await gitRemote(x) : undefined) ?? x)

/** Recipes saved with a folder path (before recipes named remotes, or before the remote was read) get its remote: other computers can't use the path. */
export async function upgradeRecipes() {
  let files: string[] = []
  try {
    files = readdirSync(recipesDir()).filter((f) => f.endsWith('.md'))
  } catch {}
  for (const f of files) {
    try {
      const r = parseRecipe(f.slice(0, -3), readFileSync(join(recipesDir(), f), 'utf8'))
      const projects = await Promise.all(r.projects.map(keyOf))
      if (projects.every((x, i) => x === r.projects[i])) continue
      writeFileSync(join(recipesDir(), f) + '.tmp', serializeRecipe({ ...r, projects }))
      replaceFile(join(recipesDir(), f) + '.tmp', join(recipesDir(), f))
      log('workflows', `${f}: named its projects by remote`)
    } catch {} // a broken recipe shows its error in the list
  }
}

export function listWorkflows(): Workflow[] {
  let files: string[] = []
  try {
    files = readdirSync(recipesDir()).filter((f) => f.endsWith('.md'))
  } catch {}
  return files.map((f): Workflow => {
    const id = f.slice(0, -3)
    const runs = runsOf(id, 60)
    try {
      const text = readFileSync(join(recipesDir(), f), 'utf8')
      const r = parseRecipe(id, text)
      const local = (x: string) => (isKey(x) && remotes.toPath(x)) || x
      const w = { ...r, model: { ...r.model, accountId: localAccountId(r.model.accountId) }, projects: r.projects.map(local), ...(r.projectMap ? { projectMap: Object.fromEntries(Object.entries(r.projectMap).map(([k, v]) => [k, local(v)])) } : {}) }
      const a = getAccount(w.model.accountId)
      const gone = a && resolveModel(a, w.model.model).gone
      const followUps = followUpsOf(id)
      return { ...w, ...(isHeld(id, text) ? { enabled: false, held: true as const } : {}), runs, ...(followUps.length ? { followUps } : {}), ...(gone ? { modelGone: w.model.model } : {}) }
    } catch (err) {
      const error = err instanceof Error ? (err.name === 'ZodError' ? zodText(err) : err.message) : String(err)
      return { id, name: id, prompt: '', schedule: null, on: null, model: { accountId: '', model: 'default', effort: 'high' }, mode: 'auto', enabled: false, projects: [], error, runs }
    }
  }).sort((a, b) => a.name.localeCompare(b.name))
}
const zodText = (err: any) => (err.issues ?? []).map((i: any) => `${i.path.join('.') || t('recipe')}: ${i.message}`).join('; ')

export const slug = (name: string, fallback = 'workflow') => name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || fallback

/** Write the recipe through a temp file. A new workflow (id '') gets a free id from its name. */
export async function saveWorkflow(input: Workflow): Promise<Workflow> {
  const w = WorkflowSchema.parse(input)
  if (w.schedule) parseCron(w.schedule)
  mkdirSync(recipesDir(), { recursive: true })
  let id = w.id
  if (!id) {
    id = slug(w.name)
    for (let n = 2; existsSync(recipeFile(id)); n++) id = `${slug(w.name)}-${n}`
  }
  const saved: Workflow = { ...w, id, prompt: w.prompt.trim() }
  const projectMap = saved.projectMap && Object.fromEntries(await Promise.all(Object.entries(saved.projectMap).map(async ([k, v]) => [k, await keyOf(v)] as const)))
  writeFileSync(recipeFile(id) + '.tmp', serializeRecipe({ ...saved, projects: await Promise.all(saved.projects.map(keyOf)), ...(projectMap ? { projectMap } : {}) }))
  replaceFile(recipeFile(id) + '.tmp', recipeFile(id))
  releaseWorkflow(id)
  changed()
  return saved
}

/* ---------- recipes from another computer: off here until you turn them on ---------- */

// A recipe runs an agent and shell commands by itself, so one that sync brought in or changed (whoever can push to that
// repo could) waits here for you: turning it on, saving it, running it by hand or keeping a run of it going says it's fine.
const held = () => load<Record<string, true>>('heldRecipes.json', {})
// The recipes as they were before the merge going on (or cut short by a quit), saved: what it brings is off from the
// moment it's on disk, not only once the merge is done.
const before = () => load<Record<string, string> | null>('recipesBefore.json', null)
const isHeld = (id: string, text: string) => {
  const was = before()
  return !!held()[id] || (!!was && doesOf(id, text) !== doesOf(id, was[id]))
}
export function releaseWorkflow(id: string) {
  const was0 = before()
  if (was0 && existsSync(recipeFile(id))) save('recipesBefore.json', { ...was0, [id]: readFileSync(recipeFile(id), 'utf8') })
  const { [id]: was, ...rest } = held()
  if (was) (save('heldRecipes.json', rest), changed())
}
/** What a recipe does when it runs (its agent reads its name too); its layout and whether it's on aren't part of that. */
function doesOf(id: string, text: string | undefined): string | null {
  if (text == null) return null
  try {
    const { layout: _l, enabled: _e, ...rest } = parseRecipe(id, text)
    return JSON.stringify(rest)
  } catch {
    return text
  }
}
/** The recipes' files by id. One that can't be read (a folder named like one) is left out by itself: the others are still compared. */
function recipeTexts(): Record<string, string> {
  let files: string[] = []
  try {
    files = readdirSync(recipesDir()).filter((f) => f.endsWith('.md'))
  } catch {}
  return Object.fromEntries(files.flatMap((f) => {
    try {
      return [[f.slice(0, -3), readFileSync(join(recipesDir(), f), 'utf8')]]
    } catch {
      return []
    }
  }))
}
/** Called before a sync's merge, and holdSynced after it. */
export function beforeMerge() {
  holdSynced() // a merge the app was quit in
  save('recipesBefore.json', recipeTexts())
}
/** Hold the recipes a merge added, or changed in what they do. */
export function holdSynced() {
  if (!before()) return
  const now = held()
  const fresh = Object.entries(recipeTexts()).filter(([id, text]) => !now[id] && isHeld(id, text)).map(([id]) => id)
  if (fresh.length) save('heldRecipes.json', { ...now, ...Object.fromEntries(fresh.map((id) => [id, true as const])) })
  save('recipesBefore.json', null)
  if (!fresh.length) return
  changed()
  const names = listWorkflows().filter((w) => fresh.includes(w.id)).map((w) => w.name)
  notify(t('Workflows changed on another computer'), t('{names}: off on this computer until you turn them on.', { names: names.join(', ') }), fresh[0])
}

/** Only ids of recipes that are there: the id comes from the renderer and becomes a path. */
const known = (id: string) => listWorkflows().some((w) => w.id === id)

export async function deleteWorkflow(id: string) {
  if (known(id)) await desktop.trash(recipeFile(id))
  changed()
}

export const revealWorkflow = (id: string) => known(id) && desktop.reveal(recipeFile(id))

const changed = () => send('workflows:changed', null)

/* ---------- running ---------- */

export const UNATTENDED = (name: string) =>
  `\n\n---\nThis runs unattended as the workflow "${name}". Nobody is watching: don't ask questions. ` +
  `If you're blocked or a step looks risky, stop and say why. End with a short summary of what you did.`

// Set by index.ts: the open project a folder belongs to, so its runs show under it.
let projectIdOf: (path: string) => string | undefined = () => undefined
export const setProjectLookup = (f: typeof projectIdOf) => (projectIdOf = f)
export const projectIdFor = (path: string) => projectIdOf(path)

// Set by index.ts: a loop's run (loops.ts), so a loop on a schedule, after a meeting or run now goes through it.
let loopRun: (w: Workflow, cwd: string, extra: string) => Promise<string> = async () => ''
export const setLoopRunner = (f: typeof loopRun) => (loopRun = f)

/** Told once per workflow and model per launch; the list keeps showing it until a model is picked. */
const warned = new Set<string>()
function warnGone(w: Workflow, to: string) {
  const key = `${w.id}:${w.model.model}`
  if (warned.has(key)) return
  warned.add(key)
  notify(t('{workflow}: {model} is no longer available', { workflow: w.name, model: w.model.model }), t("It runs on the agent's default ({model}) until you pick another model.", { model: to }), w.id)
}

/**
 * Run now: one chat per folder (the one asked for, else every attached project, else the workflow's workspace).
 * A folder whose last run is still going is skipped, so a slow run never piles up behind itself (not when `extra` says why: a meeting-triggered run is never dropped).
 */
export function runWorkflow(id: string, only?: string, extra = ''): string[] {
  const w = listWorkflows().find((x) => x.id === id)
  if (!w) throw new Error(t('That workflow is gone.'))
  if (w.error) throw new Error(t("{workflow} can't run: {error}", { workflow: w.name, error: w.error }))
  releaseWorkflow(id) // held ones are never due by themselves: this is you running it
  const account = getAccount(w.model.accountId)
  if (!account) throw new Error(t("{workflow} can't run: its agent account was removed. Pick another agent.", { workflow: w.name }))
  if (account.provider === 'antigravity') throw new Error(t("{workflow} can't run on Antigravity. Pick another agent.", { workflow: w.name }))
  const r = resolveModel(account, w.model.model)
  if (r.gone) warnGone(w, r.model)
  const targets = only ? [only] : w.projects.length ? w.projects : [workspaceOf(id)]
  const started: string[] = []
  for (const cwd of targets) {
    if (!extra && w.runs?.some((x) => x.cwd === cwd && (x.status === 'running' || x.status === 'needs'))) continue
    if (cwd === workspaceOf(id)) mkdirSync(cwd, { recursive: true })
    else if (isKey(cwd) || !existsSync(cwd)) {
      notify(t("{workflow} didn't run", { workflow: w.name }), isKey(cwd) ? t("{folder} isn't open on this computer.", { folder: cwd }) : t("{folder} doesn't exist anymore.", { folder: cwd }), id)
      continue
    }
    if (isLoop(w)) {
      void loopRun(w, cwd, extra).catch((err) => notify(t('{workflow} didn\'t run', { workflow: w.name }), err instanceof Error ? err.message : String(err), id))
      continue
    }
    const at = new Date().toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' })
    const meta = createChat(projectIdOf(cwd) ?? '', { ...w.model, model: r.model }, w.mode, { title: `${w.name} · ${at}`, workflowId: id, cwd })
    started.push(meta.id)
    const workflow = workflowFacts(meta, account.provider)
    void sendMessage(meta.id, w.prompt + extra + UNATTENDED(w.name), { workflow })
      .catch((err) => log('workflow', `${id}: ${err?.stack ?? err}`))
      .finally(() => {
        workflow?.finish('interrupted') // no accepted turn or continuation
        changed()
        const run = runsOf(id).find((x) => x.chatId === meta.id)
        if (run?.status === 'error') notify(t('{workflow} failed', { workflow: w.name }), lastError(meta.id), id, meta.id)
      })
  }
  changed()
  return started
}
/** A meeting's transcript is complete or its summary was written: run every enabled workflow waiting on that. */
export function fireMeeting(event: MeetingEvent, folder: string) {
  for (const w of listWorkflows()) {
    if (!w.enabled || w.on !== event || w.error) continue
    const files = event === 'meeting-summary' ? 'summary.md and transcript.md' : 'transcript.md'
    try {
      runWorkflow(w.id, undefined, `\n\nThe meeting this run is about is in ${folder}. Read meeting.json (its title, and its label: the company it's for, or Personal), then ${files} there first.`)
    } catch (err) {
      log('workflow', `${w.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

const lastError = (chatId: string) => {
  const e = getChat(chatId).entries.findLast((x) => x.t === 'error')
  return (e && 'text' in e ? e.text : t('See its run for details.')).slice(0, 180)
}

function notify(title: string, body: string, workflowId: string, chatId?: string) {
  log('workflow', `${title}: ${body}`)
  if (getPrefs().notify === false) return
  systemNotify({ title, body }, () => {
    if (showApp()) send('workflows:reveal', { workflowId, chatId })
  })
}

/* ---------- schedule ---------- */

let timer: ReturnType<typeof setTimeout> | undefined
let minuteHook: (now: Date) => void = () => {}
/** Called every minute with the scheduler (loops resume and poll their trackers there). */
export const onMinute = (f: typeof minuteHook) => (minuteHook = f)
// per workflow, the wall-clock minute of its last scheduled run: fall-back's repeated hour
// (01:30 EDT, then 01:30 EST an hour later) and a timer firing twice in a minute run it once.
// As cron does, a schedule over every hour (`*/5 * * * *`) still runs in the repeated hour: its key keeps the offset.
const lastRun = new Map<string, string>()
/** Whether a scheduled workflow is due at `now`, remembering it ran when it is. */
export function dueNow(w: Workflow, now: Date): boolean {
  if (!w.enabled || !w.schedule || w.error || !parseCron(w.schedule)(now)) return false
  const hourly = w.schedule.trim().split(/\s+/)[1]?.startsWith('*')
  const key = `${now.toDateString()} ${now.getHours()}:${now.getMinutes()}${hourly ? ` ${now.getTimezoneOffset()}` : ''}`
  if (lastRun.get(w.id) === key) return false
  lastRun.set(w.id, key)
  return true
}
/**
 * Every minute on the minute, run what's due. Only while the app is open.
 * ponytail: minutes missed while the app was closed or the Mac slept are skipped, not caught up.
 */
export function startScheduler() {
  const arm = () => (timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50))
  const tick = () => {
    arm()
    const now = new Date()
    try {
      minuteHook(now)
    } catch (err) {
      log('loops', String(err))
    }
    for (const w of listWorkflows()) {
      try {
        if (dueNow(w, now)) runWorkflow(w.id)
      } catch (err) {
        log('workflow', `${w.id}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  arm()
}

let watcher: FSWatcher | undefined
/** Recipes edited by hand (or by an agent) show up right away. */
export function watchRecipes() {
  mkdirSync(recipesDir(), { recursive: true })
  let t: ReturnType<typeof setTimeout> | undefined
  watcher = watch(recipesDir(), (_e, f) => {
    if (!f?.endsWith('.md')) return
    clearTimeout(t)
    t = setTimeout(changed, 200)
  })
}

/** On launch, after the model lists are fresh: say which workflows lost their model. */
export function checkModels() {
  for (const w of listWorkflows()) {
    const a = w.modelGone && getAccount(w.model.accountId)
    if (a) warnGone(w, resolveModel(a, w.model.model).model)
  }
}

export function stopWorkflows() {
  clearTimeout(timer)
  watcher?.close()
}

/* ---------- the builder: the picked agent turns a sentence into a draft ---------- */

function builderPrompt(text: string, projectPath: string | undefined, draft?: WorkflowDraft) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  return [
    `You're setting up a workflow in the app "those guys". A workflow is a prompt that a coding agent (Claude Code, Codex, OpenCode or Antigravity) runs unattended, on demand or on a schedule, ${projectPath ? `in the project at ${projectPath}` : 'in its own scratch folder'}.`,
    '',
    `Triggers: on demand ("schedule": null), or a 5-field cron schedule (minute hour day-of-month month weekday) in the user's local time (${tz}). It is now ${new Date().toString()}.`,
    'Only schedule it when the request says when or how often. No time or frequency given: "schedule": null (the draft\'s schedule, if there is one, stays). Never make one up.',
    'Event triggers (on push, on a new PR, when a file changes, webhooks) are not supported yet. If the request needs one, make it on demand or pick a sensible schedule, and say so in "note" in one sentence.',
    '',
    projectPath
      ? 'You may read the project to learn its conventions (tags, release steps, scripts). Change nothing. Shell commands and tools outside the user\'s allowlist are declined here, nobody is asked, so read files directly instead (Read, Glob, Grep): .git/config for the remote, the README, package.json, Makefile, pyproject.toml. A declined call is not a reason to stop reading.'
      : 'Change nothing.',
    '',
    'Write "prompt" as complete instructions for an agent working alone: nobody answers questions. It runs in the project folder on whichever computer runs it, so refer to the project as "this repo" and never write its absolute path. Name the commands and CLIs to use (git, gh, ...), what to check first, what to do when there is nothing to do, and to stop and report if blocked. Leave the schedule out of the prompt.',
    '',
    'It can also be a loop: a run that goes on, turn after turn, until checks pass, instead of stopping after one turn. Make it one when the request says "until", names a goal to reach (tests pass, a PR, a ticket handled) or is about tickets:',
    '- "source": {"kind": "jira" or "linear", "types": ["Bug"], "projects": ["API"]} starts a run on every new issue assigned to the user that matches (types and project keys narrow it; [] = any). Jira can add "reporters": ["Ana"] (part of a reporter\'s name) when the request names who opened the tickets, and "statuses": ["Done"] (status names) when it names the ticket\'s status. It replaces the schedule ("schedule": null).',
    '- Or "source": {"kind": "slack", "on": "react", "emoji": "robot_face", "channels": ["bugs"], "who": "me", "types": [], "projects": []} starts a run from a Slack message: when the user ("who": "me", or "anyone") reacts with that emoji ("on": "react"), when someone mentions the app ("mention"), on every new message ("message") in those channels (names without #; [] = any the app is in), or a direct message to the app ("dm"). Only when the request mentions Slack. The run answers in the message\'s thread.',
    '- Or "source": {"kind": "github", "event": "issue", "repos": ["owner/name"], "types": [], "projects": []} starts a run from GitHub: on every issue assigned to the user ("event": "issue"), every PR whose review is asked of the user ("review"), every PR of the user\'s whose checks fail ("checks") or that got changes requested ("changes"), or every PR opened in those repos by anyone ("pr", which needs "repos"). "repos" narrows the others ([] = any). Only when the request mentions GitHub issues or pull requests as what starts it. A run on a PR works in that repo\'s project and may check out and push to the PR\'s branch.',
    '- "onlyIf": a sentence a cheap model must agree an issue fits before a run starts (e.g. "a real defect with a way to reproduce it").',
    '- "until": short checks, all of which must hold to be done, judged after every turn from the diff and the command output (e.g. "A new test reproduces the bug and passes", "No existing test was changed"). "check": a shell command that must exit 0 (the project\'s test command when you can tell it). "acceptance": true to add the ticket\'s own acceptance criteria. "backlog": true to also run on the matching tickets already there, not only new ones (only when asked).',
    '- "turns": the turn limit per run (default 12); "pct5h" / "pctWeek": the most of the plan\'s 5-hour window / week it may use (e.g. 10 and 3); "notifyPause": true for a macOS notification when it pauses; "flagIf": lines that flag the PR (e.g. "It touched a migration").',
    '- "then": what happens when the run is done, a list of actions that all start together (a PR first). Each is {"id": "short-unique", "kind": ..., "ok": [actions if it worked], "fail": [actions if it failed]}, kind one of: "pr" (commit, push and open a draft PR; "ready": true opens it ready for review instead; needs a project with git), "slack" ("to": "me" for a DM or "#channel", "text": the message, where {pr}, {summary}, {issue.key} and {issue.title} are filled in; empty text sends the run\'s last reply), "agent" ("text": one more instruction for the same agent, e.g. "comment the PR link on the ticket"), "command" ("text": a shell command run in its folder; it fails on a non-zero exit), "notify" (a macOS notification; "text" filled in like slack\'s, empty: the PR link or its last reply; put it in a "pr" action\'s "ok" for "tell me when the PR opens"). Any workflow can have "then"; with it, it runs as a loop. Keep the draft\'s ids when changing an action.',
    'In a ticket loop\'s prompt, {issue.key}, {issue.title}, {issue.url} and {issue.description} are filled in for each ticket. A one-off workflow leaves all of these out.',
    '',
    'Reply with one JSON code block and nothing else:',
    '```json',
    '{"name": "2-4 words", "schedule": null, "prompt": "...", "note": "optional, one sentence", "source": null, "until": [], "check": "", "turns": 12, "pct5h": 10, "pctWeek": 3, "then": [{"id": "pr", "kind": "pr", "fail": [{"id": "tell", "kind": "slack", "to": "me", "text": "Couldn\'t open the PR for {issue.key}"}]}]}',
    '```',
    'Leave out the loop keys that don\'t apply.',
    ...(brief() ? ['', `${brief()}\nUse it to fill in what the request leaves to you (who "me" is, which channel, which repo); don't copy it into the prompt, the agent is told it anyway.`] : []),
    ...(draft ? ['', 'The current draft, to change as asked (keep what the request doesn\'t touch):', '```json', JSON.stringify(draft, null, 2), '```'] : []),
    '',
    `The request: ${text}`,
  ].join('\n')
}

/** The last JSON block in the agent's reply, checked; the error carries the reply when it isn't one. */
export function parseDraft(reply: string): WorkflowDraft {
  const blocks = [...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)]
  const raw = blocks.at(-1)?.[1] ?? reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)
  try {
    const d = WorkflowDraftSchema.parse(JSON.parse(raw))
    if (d.schedule) parseCron(d.schedule)
    return d
  } catch (err) {
    throw new Error(`${t("The agent's reply wasn't a workflow ({error}):", { error: err instanceof Error ? err.message.split('\n')[0] : String(err) })}\n\n${reply.trim().slice(0, 1500)}`)
  }
}

/**
 * One read-only turn on the picked agent (oneTurn) drafts it.
 * ponytail: the reply is parsed from a fenced JSON block; use the SDK's outputFormat / Codex's outputSchema if that proves flaky.
 */
export async function buildWorkflow(text: string, model: ModelChoice, projectPath?: string, draft?: WorkflowDraft): Promise<WorkflowDraft> {
  if (getAccount(model.accountId)?.provider === 'antigravity') throw new Error(t("Antigravity isn't available in loops. Pick another agent."))
  return parseDraft(await oneTurn(model, projectPath ?? home(), builderPrompt(text, projectPath, draft), undefined, undefined, !projectPath))
}
