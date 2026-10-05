import { Notification, shell } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { MeetingEvent, ModelChoice, PermissionMode, Workflow, WorkflowDraft } from '../shared/types'
import { WorkflowDraftSchema, WorkflowSchema } from '../shared/ipc'
import { getAccount, localAccountId } from './accounts'
import { resolveModel } from './agents/models'
import { runClaude, type RunOptions } from './agents/claude'
import { runCodex } from './agents/codex'
import { createChat, getChat, runsOf, send, sendMessage, showApp } from './chats'
import { getPrefs } from './look'
import { log } from './log'
import { replaceFile } from './store'
import { gitRemote } from './git'
import { dateLocale, t } from '../shared/i18n'

/** ~/those-guys: recipes/ holds one <id>.md per workflow, workspaces/<id>/ is where a global one works. */
export const home = () => join(homedir(), 'those-guys')
export const recipesDir = () => join(home(), 'recipes')
const recipeFile = (id: string) => join(recipesDir(), `${id}.md`)
const workspaceOf = (id: string) => join(home(), 'workspaces', id)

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
  })
  if (w.schedule) parseCron(w.schedule)
  return { ...w, prompt: w.prompt.trim() }
}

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
    '---',
    w.prompt.trim(),
    '',
  ].join('\n')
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
    const runs = runsOf(id)
    try {
      const r = parseRecipe(id, readFileSync(join(recipesDir(), f), 'utf8'))
      const w = { ...r, model: { ...r.model, accountId: localAccountId(r.model.accountId) }, projects: r.projects.map((x) => (isKey(x) && remotes.toPath(x)) || x) }
      const a = getAccount(w.model.accountId)
      const gone = a && resolveModel(a, w.model.model).gone
      return { ...w, runs, ...(gone ? { modelGone: w.model.model } : {}) }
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
  writeFileSync(recipeFile(id) + '.tmp', serializeRecipe({ ...saved, projects: await Promise.all(saved.projects.map(keyOf)) }))
  replaceFile(recipeFile(id) + '.tmp', recipeFile(id))
  changed()
  return saved
}

/** Only ids of recipes that are there: the id comes from the renderer and becomes a path. */
const known = (id: string) => listWorkflows().some((w) => w.id === id)

export async function deleteWorkflow(id: string) {
  if (known(id)) await shell.trashItem(recipeFile(id))
  changed()
}

export const revealWorkflow = (id: string) => known(id) && shell.showItemInFolder(recipeFile(id))

const changed = () => send('workflows:changed', null)

/* ---------- running ---------- */

const UNATTENDED = (name: string) =>
  `\n\n---\nThis runs unattended as the workflow "${name}". Nobody is watching: don't ask questions. ` +
  `If you're blocked or a step looks risky, stop and say why. End with a short summary of what you did.`

// Set by index.ts: the open project a folder belongs to, so its runs show under it.
let projectIdOf: (path: string) => string | undefined = () => undefined
export const setProjectLookup = (f: typeof projectIdOf) => (projectIdOf = f)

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
 * A folder whose last run is still going is skipped, so a slow run never piles up behind itself.
 */
export function runWorkflow(id: string, only?: string, extra = ''): string[] {
  const w = listWorkflows().find((x) => x.id === id)
  if (!w) throw new Error(t('That workflow is gone.'))
  if (w.error) throw new Error(t("{workflow} can't run: {error}", { workflow: w.name, error: w.error }))
  const account = getAccount(w.model.accountId)
  if (!account) throw new Error(t("{workflow} can't run: its agent account was removed. Pick another agent.", { workflow: w.name }))
  const r = resolveModel(account, w.model.model)
  if (r.gone) warnGone(w, r.model)
  const targets = only ? [only] : w.projects.length ? w.projects : [workspaceOf(id)]
  const started: string[] = []
  for (const cwd of targets) {
    if (w.runs?.some((x) => x.cwd === cwd && (x.status === 'running' || x.status === 'needs'))) continue
    if (cwd === workspaceOf(id)) mkdirSync(cwd, { recursive: true })
    else if (isKey(cwd) || !existsSync(cwd)) {
      notify(t("{workflow} didn't run", { workflow: w.name }), isKey(cwd) ? t("{folder} isn't open on this computer.", { folder: cwd }) : t("{folder} doesn't exist anymore.", { folder: cwd }), id)
      continue
    }
    const at = new Date().toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' })
    const meta = createChat(projectIdOf(cwd) ?? '', { ...w.model, model: r.model }, w.mode, { title: `${w.name} · ${at}`, workflowId: id, cwd })
    started.push(meta.id)
    void sendMessage(meta.id, w.prompt + extra + UNATTENDED(w.name))
      .catch((err) => log('workflow', `${id}: ${err?.stack ?? err}`))
      .finally(() => {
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

// Held until clicked or closed, like chats' notifications, so the click handler survives.
const shown = new Set<Notification>()
function notify(title: string, body: string, workflowId: string, chatId?: string) {
  log('workflow', `${title}: ${body}`)
  if (!Notification.isSupported() || getPrefs().notify === false) return
  const n = new Notification({ title, body })
  shown.add(n)
  n.on('click', () => {
    shown.delete(n)
    if (showApp()) send('workflows:reveal', { workflowId, chatId })
  })
  n.on('close', () => shown.delete(n))
  n.show()
}

/* ---------- schedule ---------- */

let timer: ReturnType<typeof setTimeout> | undefined
let lastMinute = -1
/**
 * Every minute on the minute, run what's due. Only while the app is open.
 * ponytail: minutes missed while the app was closed or the Mac slept are skipped, not caught up.
 */
export function startScheduler() {
  const arm = () => (timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50))
  const tick = () => {
    arm()
    const now = new Date()
    const minute = Math.floor(now.getTime() / 60_000)
    if (minute === lastMinute) return
    lastMinute = minute
    for (const w of listWorkflows()) {
      if (!w.enabled || !w.schedule || w.error) continue
      try {
        if (parseCron(w.schedule)(now)) runWorkflow(w.id)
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
    `You're setting up a workflow in the app "those guys". A workflow is a prompt that a coding agent (Claude Code or Codex) runs unattended, on demand or on a schedule, ${projectPath ? `in the project at ${projectPath}` : 'in its own scratch folder'}.`,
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
    'Reply with one JSON code block and nothing else:',
    '```json',
    '{"name": "2-4 words", "schedule": null, "prompt": "...", "note": "optional, one sentence"}',
    '```',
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
 * One read-only turn on the picked agent, nothing saved: it may look around the project but can't change it,
 * and every question or permission it asks for is declined.
 * ponytail: the reply is parsed from a fenced JSON block; use the SDK's outputFormat / Codex's outputSchema if that proves flaky.
 */
export async function buildWorkflow(text: string, model: ModelChoice, projectPath?: string, draft?: WorkflowDraft): Promise<WorkflowDraft> {
  const account = getAccount(model.accountId)
  if (!account) throw new Error(t('That agent account is gone. Pick another.'))
  const signal = AbortSignal.timeout(5 * 60_000)
  let reply = ''
  let failed = ''
  const o: RunOptions = {
    account,
    model: resolveModel(account, model.model).model,
    effort: model.effort,
    mode: 'review',
    cwd: projectPath ?? home(),
    prompt: builderPrompt(text, projectPath, draft),
    signal,
    emit: (e) => {
      if (e.t === 'text') reply += e.text + '\n'
      if (e.t === 'error') failed = e.text
    },
    onSession: () => {},
    onRateLimit: () => {},
    askPermission: async () => 'deny',
    askQuestions: async () => null,
    askPlan: async () => ({ feedback: 'No plan needed. Reply with the JSON block only.' }),
  }
  mkdirSync(o.cwd, { recursive: true })
  await (account.provider === 'claude' ? runClaude(o) : runCodex(o))
  if (!reply.trim()) throw new Error(failed || (signal.aborted ? t('The agent took too long.') : t('The agent sent no reply.')))
  return parseDraft(reply)
}
