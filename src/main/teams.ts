// Teams: ~/those-guys/teams/<id>.md, an orchestrator and the workers it hands work to. Global (any project
// orchestrates with them) and kept apart from workflows: same file format, its own folder, list and builder.
import { desktop } from '../sidecar/host'
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import type { ChatMeta, ModelChoice, Team, TeamDraft, Worker } from '../shared/types'
import { TeamDraftSchema, TeamSchema } from '../shared/ipc'
import { accountsWithModels, getAccount, localAccountId } from './accounts'
import { resolveModel } from './agents/models'
import { runClaude, type RunOptions } from './agents/claude'
import { runCodex } from './agents/codex'
import { createChat, getChat, send } from './chats'
import { replaceFile } from './store'
import { home, parseHeader, slug } from './workflows'
import { t } from '../shared/i18n'

export const teamsDir = () => join(home(), 'teams')
const teamFile = (id: string) => join(teamsDir(), `${id}.md`)

/* ---------- the file: the workflow header format, a `workers:` list, the orchestrator's instructions below ---------- */

/** `role | agent | model | effort | lead|review [many] | brief`; `many`: the orchestrator runs as many copies as it sees fit. */
function parseWorker(line: string): Worker {
  const [role, accountId, model, effort, mode = '', ...brief] = line.split('|').map((x) => x.trim())
  if (!role || !accountId || !model) throw new Error(t("Can't read this worker: {line}", { line }))
  const words = mode.split(/\s+/)
  return { role, model: { accountId, model, effort: effort || 'high' }, mode: words.includes('review') ? 'review' : 'lead', brief: brief.join(' '), ...(words.includes('many') && { many: true }) }
}

export function parseTeam(id: string, text: string): Team {
  const { f, body } = parseHeader(text)
  const str = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : '')
  return TeamSchema.parse({
    id,
    name: str('name') || id,
    model: { accountId: str('agent'), model: str('model') || 'default', effort: str('effort') || 'high' },
    mode: str('mode') || 'auto',
    workers: (Array.isArray(f.workers) ? f.workers : []).map(parseWorker),
    instructions: body.trim(),
  })
}

export function serializeTeam(team: Team): string {
  const one = (v: string) => v.replace(/\s*\n\s*/g, ' ').trim()
  return [
    '---',
    `name: ${one(team.name)}`,
    `agent: ${team.model.accountId}`,
    `model: ${team.model.model}`,
    `effort: ${team.model.effort}`,
    `mode: ${team.mode}`,
    'workers:',
    ...team.workers.map((w) => `  - ${[w.role, w.model.accountId, w.model.model, w.model.effort, w.many ? `${w.mode} many` : w.mode, w.brief].map(one).join(' | ')}`),
    '---',
    team.instructions.trim(),
    '',
  ].join('\n')
}

/* ---------- the list ---------- */

/** Accounts are named per computer; a synced team's `claude-…` finds this computer's Claude account. */
const local = (m: ModelChoice): ModelChoice => ({ ...m, accountId: localAccountId(m.accountId) })

export function listTeams(): Team[] {
  let files: string[] = []
  try {
    files = readdirSync(teamsDir()).filter((f) => f.endsWith('.md'))
  } catch {}
  return files.map((f): Team => {
    const id = f.slice(0, -3)
    try {
      const team = parseTeam(id, readFileSync(teamFile(id), 'utf8'))
      return { ...team, model: local(team.model), workers: team.workers.map((w) => ({ ...w, model: local(w.model) })) }
    } catch (err) {
      return { id, name: id, model: { accountId: '', model: 'default', effort: 'high' }, mode: 'auto', workers: [], instructions: '', error: why(err) }
    }
  }).sort((a, b) => a.name.localeCompare(b.name))
}

export const getTeam = (id: string) => listTeams().find((x) => x.id === id && !x.error)

const changed = () => send('teams:changed', null)
/** A readable reason: zod's own message is its issues as JSON. */
const why = (err: unknown) =>
  (err as any)?.issues ? (err as any).issues.map((i: any) => `${i.path.join('.') || t('team')}: ${i.message}`).join('; ') : err instanceof Error ? err.message.split('\n')[0] : String(err)

/** Write the team through a temp file. A new team (id '') gets a free id from its name. */
export function saveTeam(input: Team): Team {
  const team = TeamSchema.parse(input)
  mkdirSync(teamsDir(), { recursive: true })
  let id = team.id
  if (!id) {
    id = slug(team.name, 'team')
    for (let n = 2; existsSync(teamFile(id)); n++) id = `${slug(team.name, 'team')}-${n}`
  }
  const saved: Team = { ...team, id, instructions: team.instructions.trim() }
  writeFileSync(teamFile(id) + '.tmp', serializeTeam(saved))
  replaceFile(teamFile(id) + '.tmp', teamFile(id))
  changed()
  return saved
}

export async function deleteTeam(id: string) {
  // the id comes from the renderer and becomes a path: only one that's listed
  if (listTeams().some((x) => x.id === id)) await desktop.trash(teamFile(id))
  changed()
}

let watcher: FSWatcher | undefined
/** Teams edited by hand (or synced from another computer) show up right away. */
export function watchTeams() {
  mkdirSync(teamsDir(), { recursive: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  watcher = watch(teamsDir(), (_e, f) => {
    if (!f?.endsWith('.md')) return
    clearTimeout(timer)
    timer = setTimeout(changed, 200)
  })
}
export const stopTeams = () => watcher?.close()

/* ---------- orchestrating ---------- */

/** The orchestrator's chat in a project: the team as it is now rides along, so editing the team later doesn't change a run. */
export function startTeam(projectId: string, teamId: string, from?: string): ChatMeta {
  const team = getTeam(teamId)
  if (!team) throw new Error(t('That team is gone or its file is broken. Fix it in Workflows → Teams.'))
  const account = getAccount(team.model.accountId)
  if (!account) throw new Error(t("The team's orchestrator account is gone. Pick another model for it in Workflows → Teams."))
  const model = { ...team.model, model: resolveModel(account, team.model.model).model }
  const cwd = from && getChat(from).meta?.cwd // the planner's folder, when it isn't the project's
  return createChat(projectId, model, team.mode, { title: team.name, ...(cwd && { cwd }), team: { id: team.id, name: team.name, instructions: team.instructions, workers: team.workers, chats: {}, ...(from ? { from } : {}) } })
}

/* ---------- the builder: the picked agent turns a sentence into a team ---------- */

function builderPrompt(text: string, draft?: TeamDraft) {
  const models = accountsWithModels().map(({ account: a, models }) =>
    `- accountId "${a.id}" (${a.provider}, "${a.label}"): ${models.map((m) => `${m.id} ("${m.label}", efforts ${m.efforts.join('|')})`).join('; ')}`)
  return [
    'You\'re putting together a team in the app "those guys". A team is one orchestrator agent and the workers it hands work to. The user gives the orchestrator a task or an approved plan and talks only to it.',
    'The orchestrator splits the work into steps, sends each step to a worker, checks every result (reads the diff, runs the checks) and reports to the user; it never edits files itself.',
    'Workers share the project folder. Each works in the orchestrator\'s permission mode ("lead") or read only ("review"). Reviewers are read only.',
    'A worker with "many": true can run in as many copies as the orchestrator sees fit (for work that splits into independent parts, like separate files or modules); leave it out for one at a time.',
    '',
    'The models there are, by account (use these exact accountId and model ids):',
    ...models,
    '',
    'The orchestrator\'s permission mode, which its workers follow: "auto" (most things run, risky ones ask the user), "acceptEdits" (edits run, commands ask), "default" (everything asks). Use "auto" unless the request says otherwise.',
    'Pick the models the request names. When it names none: a strong model for the orchestrator and the implementer, and a different provider for review when both are there.',
    'Roles are short lowercase nouns (implementer, reviewer, tester, docs…), each with a one-line brief without | characters.',
    'Write "instructions" for the orchestrator: how this team works through a task (who does what, in what order, what to check before moving on), in 3 to 8 sentences.',
    '',
    'Reply with one JSON code block and nothing else:',
    '```json',
    '{"name": "2-4 words", "model": {"accountId": "…", "model": "…", "effort": "high"}, "mode": "auto", "workers": [{"role": "implementer", "model": {"accountId": "…", "model": "…", "effort": "high"}, "mode": "lead", "many": false, "brief": "…"}], "instructions": "…", "note": "optional, one sentence"}',
    '```',
    ...(draft ? ['', 'The current team, to change as asked (keep what the request doesn\'t touch):', '```json', JSON.stringify(draft, null, 2), '```'] : []),
    '',
    `The request: ${text}`,
  ].join('\n')
}

/** The last JSON block in the agent's reply, checked; the error carries the reply when it isn't a team. */
export function parseTeamDraft(reply: string): TeamDraft {
  const blocks = [...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)]
  const raw = blocks.at(-1)?.[1] ?? reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)
  try {
    return TeamDraftSchema.parse(JSON.parse(raw))
  } catch (err) {
    throw new Error(`${t("The agent's reply wasn't a team ({error}):", { error: why(err) })}\n\n${reply.trim().slice(0, 1500)}`)
  }
}

/**
 * One read-only turn on the picked agent, nothing saved. Models it made up fall back to the account's default.
 * ponytail: the reply is parsed from a fenced JSON block, like the workflow builder.
 */
export async function buildTeam(text: string, model: ModelChoice, draft?: TeamDraft): Promise<TeamDraft> {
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
    cwd: home(),
    prompt: builderPrompt(text, draft),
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
  const d = parseTeamDraft(reply)
  const known = (m: ModelChoice): ModelChoice => {
    const a = getAccount(m.accountId) ?? account
    return { ...m, accountId: a.id, model: resolveModel(a, m.model).model }
  }
  return { ...d, model: known(d.model), workers: d.workers.map((w) => ({ ...w, model: known(w.model) })) }
}
