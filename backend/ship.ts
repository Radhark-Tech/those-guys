// Ship, the session toolbar's button: questions in the chat's question box, the chat's model drafts the PR name,
// commit message and description, then the app itself commits, pushes and opens the PR with gh (no agent turn, so no
// permission prompts). Each project's flow is edited in Workflows → Ship and kept in ship.json by project folder.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelChoice, PrTree, ReviewFinding, ShipFlow, ShipStep } from '../shared/types'
import { AGENT_NAME } from '../shared/types'
import { accountsWithModels, getAccount } from './accounts'
import { modelsFor, resolveModel } from './agents/models'
import { oneTurn } from './agents/turn'
import { allChats, chatTask, findingsIn, noteIn, sendSafe, update } from './chats'
import * as sessionLoops from './sessionLoops'
import { gitChanges, gitCommit, gitPush, gitSwitch } from './git'
import { execIn, freshPath, which } from './platform'
import { load, save } from './store'
import { home, slug } from './workflows'
import { t } from '../shared/i18n'

export const defaultFlow = (): ShipFlow => ({
  steps: [
    { kind: 'ship', header: t('Ship'), question: t('Do you want to ship branch $branch?'), no: 'stop' },
    { kind: 'draft', header: t('Draft'), question: '', no: 'skip' },
    { kind: 'pr', header: t('PR name'), question: t('Shall we name this PR $pr_name?'), no: 'redraft' },
    { kind: 'commit', header: t('Commit::step'), question: t('Shall we add the commit message $commit_message?'), no: 'skip' },
  ],
  notes: '',
  draftPr: false,
})

const flows = () => load<Record<string, ShipFlow>>('ship.json', {})
export const getFlow = (path: string) => {
  const f = flows()[path]
  return { flow: f ?? defaultFlow(), saved: !!f }
}
export function saveFlow(path: string, flow?: ShipFlow) {
  const all = flows()
  if (flow) all[path] = flow
  else delete all[path]
  save('ship.json', all)
}

type Field = 'pr_name' | 'commit_message' | 'pr_body'
const FIELD: Partial<Record<ShipStep['kind'], Field>> = { pr: 'pr_name', commit: 'commit_message', body: 'pr_body' }
const ABOUT: Record<Field, string> = {
  pr_name: "pr_name: the PR's title, under 70 characters, no trailing period.",
  pr_body: "pr_body: the PR's description in Markdown: what changed and why in a few lines or bullets, and how to try it when that isn't obvious. No heading on top.",
  commit_message: 'commit_message: the message for committing the uncommitted changes: a subject line under 72 characters, then a blank line and a short body only when it helps.',
}

/** `$name` → its value; unknown or not drafted yet, it stays as written. */
export const fill = (s: string, vars: Record<string, string | undefined>) => s.replace(/\$(\w+)/g, (m, k: string) => vars[k] ?? m)

/** The drafter's JSON (last fenced block, else the outermost braces, as a description with its own ``` cuts the block short): its string fields, trimmed. */
export function parseDraft(reply: string): Partial<Record<Field, string>> {
  const tries = [[...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].at(-1)?.[1], reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)]
  let o: any
  for (const raw of tries) {
    try {
      o = JSON.parse(raw ?? '')
      break
    } catch {}
  }
  if (!o) throw new Error(`${t("The agent's reply wasn't a draft:")}\n\n${reply.trim().slice(0, 1500)}`)
  const out: Partial<Record<Field, string>> = {}
  for (const k of ['pr_name', 'commit_message', 'pr_body'] as Field[]) if (typeof o?.[k] === 'string' && o[k].trim()) out[k] = o[k].trim()
  return out
}

const git = (cwd: string, ...args: string[]) => execIn('git', args, { cwd, timeout: 60_000, maxBuffer: 64 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).then((r) => r.stdout.trim())
const gh = (cwd: string, ...args: string[]) => {
  if (!which('gh')) freshPath()
  return execIn('gh', args, { cwd, timeout: 120_000 }).then((r) => r.stdout.trim())
}
const quiet = (p: Promise<string>) => p.catch(() => '')
/** git's own message as an error. */
const ok = async (p: Promise<string | null>) => {
  const err = await p
  if (err) throw new Error(err)
}
const quote = (s: string) => JSON.stringify(s.split('\n')[0])

/** The branch PRs go to: origin's default, else GitHub's, else main. */
async function baseOf(cwd: string) {
  const head = await quiet(git(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'))
  return head.replace(/^origin\//, '') || (await quiet(gh(cwd, 'repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'))) || 'main'
}

/** What this branch is measured against: origin's base as it is now (fetched: a stale one counts commits a merged pull request already took, and GitHub then refuses the new one with "No commits between"), else the local one. */
async function baseRef(cwd: string, base: string) {
  await quiet(git(cwd, 'fetch', '-q', 'origin', base))
  return (await quiet(git(cwd, 'rev-parse', '--verify', '-q', `origin/${base}`))) ? `origin/${base}` : base
}

/** A loop met its checks: commit what's left, push the branch and open a PR, a draft unless `draft` is false (or return the open one). Its URL. */
export async function openDraftPr(cwd: string, branch: string, title: string, body: string, draft = true): Promise<string> {
  if (await quiet(git(cwd, 'status', '--porcelain'))) await ok(gitCommit(cwd, title, true))
  const base = await baseOf(cwd)
  await baseRef(cwd, base)
  if (!(await quiet(git(cwd, 'log', '--oneline', `origin/${base}..HEAD`))) && !(await quiet(git(cwd, 'log', '--oneline', `${base}..HEAD`)))) throw new Error(t('Nothing was committed, so there’s no PR to open.'))
  await ok(gitPush(cwd))
  const open = await openPr(cwd, branch)
  if (open) return open.url
  const out = await gh(cwd, 'pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', body, ...(draft ? ['--draft'] : []))
  return out.split('\n').at(-1) ?? out
}

async function openPr(cwd: string, branch: string): Promise<{ number: number; title: string; url: string } | null> {
  const p = await quiet(gh(cwd, 'pr', 'view', branch, '--json', 'number,title,url,state'))
  const v = p && JSON.parse(p)
  return v?.state === 'OPEN' ? v : null
}

/** What the drafter reads: the base branch's commit style, this branch's commits, and the diff (cut to fit). */
async function context(cwd: string, ref: string, mb: string, untracked: string[]) {
  const since = mb || 'HEAD'
  const [style, commits, diff] = await Promise.all([
    quiet(git(cwd, 'log', '-8', '--format=%s', ref)),
    mb ? quiet(git(cwd, 'log', '--format=%s', `${mb}..HEAD`, '--', '.')) : '',
    quiet(git(cwd, 'diff', since, '--', '.')),
  ])
  const added = untracked.slice(0, 20).map((p) => {
    let text = ''
    try {
      text = readFileSync(join(cwd, p), 'utf8').slice(0, 3000)
    } catch {}
    return `--- new file ${p}\n${text.includes('\0') ? '(binary)' : text}`
  })
  const all = [diff, ...added].join('\n')
  return [
    style && `Recent commits on the base branch:\n${style}`,
    commits && `Commits already on this branch:\n${commits}`,
    `The changes:\n${all.length > 80_000 ? all.slice(0, 80_000) + '\n…(cut)' : all || '(none)'}`,
  ].filter(Boolean).join('\n\n')
}

const infoOf = (m: ModelChoice) => {
  const a = getAccount(m.accountId)
  const id = a ? resolveModel(a, m.model).model : m.model
  return { id, info: a && modelsFor(a).find((x) => x.id === id) }
}
/** The model that drafts: the flow's own, else the chat's at its lowest effort (a commit message needs no deep thinking). */
function drafter(flow: ShipFlow, chat: ModelChoice): ModelChoice {
  if (flow.model && getAccount(flow.model.accountId)) return flow.model
  return { ...chat, effort: infoOf(chat).info?.efforts[0] ?? chat.effort }
}

/** Ship from this chat: what's asked comes from its project's flow. Resolves once it's over. */
export const ship = (chatId: string) => chatTask(chatId, async (k) => {
  const { cwd } = k
  const st = await gitChanges(cwd)
  if (!st) return k.say(t("Not a git repo, so there's nothing to ship."))
  if (!st.branch || st.branch === '(detached)') return k.say(t('Not on a branch. Switch to one to ship it.'))
  const base = await baseOf(cwd)
  const onBase = st.branch === base
  const pr = onBase ? null : await openPr(cwd, st.branch)
  const ref = await baseRef(cwd, base)
  const mb = await quiet(git(cwd, 'merge-base', 'HEAD', ref))
  const ahead = mb ? Number(await quiet(git(cwd, 'rev-list', '--count', `${mb}..HEAD`))) || 0 : 0
  const dirty = st.staged.length + st.unstaged.length > 0
  const unpushed = !st.upstream || st.ahead > 0
  if (!dirty && (pr ? !unpushed : !ahead)) return k.say(pr ? t('Nothing new to ship: #{n} has it all.', { n: pr.number }) : t("Nothing to ship: no changes, and no commits {base} doesn't have.", { base }))

  const { flow } = getFlow(cwd)
  const model = drafter(flow, k.meta.model)
  const vars: Record<string, string | undefined> = { branch: st.branch, base, ...(pr && { pr_name: pr.title }) }
  const notes = flow.notes.trim() ? [flow.notes.trim()] : []
  let skipCommit = false
  let asDraft = flow.draftPr
  const wanted = (): Field[] => [...(pr ? [] : (['pr_name', 'pr_body'] as Field[])), ...(dirty && !skipCommit ? (['commit_message'] as Field[]) : [])]
  let ctx = ''
  const draft = async (fields: Field[], declined?: string) => {
    if (!fields.length) return
    k.say(t('{model} is drafting {what}…', { model: infoOf(model).info?.label ?? infoOf(model).id, what: fields.map((f) => ({ pr_name: t('the PR name'), commit_message: t('the commit message'), pr_body: t('the description') })[f]).join(', ') }))
    ctx ||= await context(cwd, ref, mb, st.unstaged.filter((c) => c.code === 'U').map((c) => c.path))
    const prompt = [
      `You write the words for shipping a developer's changes on branch ${st.branch} (into ${base}). Reply with one JSON object in a \`\`\`json block with only these keys:`,
      ...fields.map((f) => `- ${ABOUT[f]}`),
      "Match the style and language of the base branch's recent commit subjects (e.g. conventional commits). The user's notes win over all of this.",
      notes.length ? `The user's notes:\n${notes.join('\n')}` : '',
      declined ? `The user turned down: ${declined}. Write a different one.` : '',
      ctx,
    ].filter(Boolean).join('\n\n')
    const d = parseDraft(await oneTurn(model, join(home(), 'ship'), prompt, k.signal)) // outside the project: its history doesn't pick this up as a chat
    for (const f of fields) if (d[f]) vars[f] = d[f]
  }

  for (const s of flow.steps) {
    if (k.signal.aborted) return
    if (s.kind === 'draft') {
      await draft(wanted())
      continue
    }
    if (pr && (s.kind === 'pr' || s.kind === 'body' || s.kind === 'isdraft')) continue // the PR is open already
    if (s.kind === 'commit' && !dirty) continue
    const field = FIELD[s.kind]
    for (;;) {
      const yes = s.kind === 'ship' && onBase ? t("It goes on a new branch; {base} isn't pushed", { base }) : s.kind === 'ship' && pr ? t('Pushes to #{n} {title}', { n: pr.number, title: pr.title }) : ''
      const no = s.no === 'stop' ? t("Stop, don't ship") : s.no === 'redraft' && field ? t('Draft another') : s.kind === 'commit' ? t("Don't commit; ship what's committed") : s.kind === 'isdraft' ? t('Ready for review') : ''
      // a multi-line value (a commit body, the description): its first line in the question, the rest under it
      const firsts = Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v?.split('\n')[0]]))
      const rest = Object.entries(vars).flatMap(([k, v]) => (s.question.includes('$' + k) && v?.includes('\n') ? [v.slice(v.indexOf('\n')).trim()] : [])).filter(Boolean)
      const q = [fill(s.question, firsts) || s.header, ...rest].join('\n\n')
      const a = await k.ask({ question: q, header: s.header, multiSelect: false, options: [{ label: t('Yes'), description: yes }, { label: t('No'), description: no }] })
      if (a == null || (a === t('No') && s.no === 'stop')) return k.say(t('Not shipped.'))
      if (a === t('No') && s.no === 'redraft' && field) {
        await draft([field], `${field.replace('_', ' ')} "${vars[field]}"`)
        continue
      }
      const typed = a !== t('Yes') && a !== t('No')
      if (typed && field) vars[field] = a
      else if (typed || s.kind === 'custom') notes.push(s.kind === 'custom' ? `${q} ${a}` : a) // read by the drafter when asked before it
      if (s.kind === 'commit') skipCommit = a === t('No')
      if (s.kind === 'isdraft' && !typed) asDraft = a === t('Yes')
      break
    }
  }
  if (k.signal.aborted) return
  // a flow without a Draft step still needs the words
  await draft(wanted().filter((f) => !vars[f]))

  if (!(dirty && !skipCommit) && !ahead && !(pr && unpushed)) return k.say(t('Nothing committed to ship.'))
  let branch = st.branch
  if (onBase) {
    const name = `ship/${slug(vars.pr_name ?? '', 'changes')}`
    branch = name
    for (let n = 2; await quiet(git(cwd, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)); n++) branch = `${name}-${n}`
    await k.run(`git switch -c ${branch}`, () => ok(gitSwitch(cwd, branch, true)))
  }
  if (dirty && !skipCommit) await k.run(`git commit -m ${quote(vars.commit_message!)}`, () => ok(gitCommit(cwd, vars.commit_message!, true)))
  await k.run('git push -u origin HEAD', () => ok(gitPush(cwd)))
  if (pr) return k.say(t('Pushed to #{n} {title}\n{url}', { n: pr.number, title: pr.title, url: pr.url }))
  const title = vars.pr_name!
  let url: string
  try {
    url = await k.run(`gh pr create --base ${base} --title ${quote(title)}${asDraft ? ' --draft' : ''}`, () =>
      gh(cwd, 'pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', vars.pr_body ?? '', ...(asDraft ? ['--draft'] : [])))
  } catch (err: any) {
    if (err?.code === 'ENOENT') return k.say(t('Pushed. Opening the PR needs the GitHub CLI: brew install gh, then gh auth login.'))
    throw err
  }
  url = url.split('\n').at(-1) ?? url
  k.say(t('Opened #{n} {title}\n{url}', { n: /\/pull\/(\d+)/.exec(url)?.[1] ?? '?', title, url }))
})

/* ---------- /ship: no questions. Push, open the pull request, review it in the chat, then watch it ---------- */

const REVIEW = (pr: { number: number; url: string }, level: string, given?: { tree?: PrTree; here: boolean }) =>
  `Review · #${pr.number} before watching it\n\n` +
  (!given
    ? `The app has just pushed this branch, and pull request #${pr.number} (${pr.url}) is open. `
    : `The user asked you to look after pull request #${pr.number} (${pr.url}), which is already open; the app pushed nothing. ` +
      (given.tree ? sessionLoops.IN_TREE(given.tree) : given.here ? "This folder is on its branch already. " : sessionLoops.READ_ONLY)) +
  "From here on the app watches it and wakes you when something changes (a check goes red, a conflict, a comment), until it is merged or closed.\n" +
  `1. Review the change: call the Skill tool with skill "code-review" and args "${level ? level + ' ' : ''}${given ? pr.url : pr.number}"${level ? '' : ' (no effort level: it reuses the last one)'}. Without that skill, review the pull request's diff yourself for real bugs.\n` +
  "2. Fix the real problems in the working tree. Leave what is a matter of taste.\n" +
  "3. Run the project's own tests, then commit and push the fixes. Never force-push, never merge the pull request, and never push to the default branch.\n" +
  "4. End with one short line: what you fixed, what the pull request waits for, and that you look again when something changes. Start no wait or poll of your own: the app does the watching."

/** `remote` (git's URL for origin, https or ssh) is GitHub's `owner/name`. */
export const sameRepo = (remote: string, repo: string) => !!repo && remote.toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '').endsWith(`${remote.includes('://') ? '/' : ':'}${repo.toLowerCase()}`)

export type ShipArgs = { stop?: true; terms?: true; review?: true; level?: string; url?: string; pr?: number; bots: string[] }
/**
 * What follows /ship (or /ship:steward, `steward`: no effort level, it doesn't review): `stop` or `terms` alone, else an
 * effort level, a pull request (its number or URL) and `+bot`s, each at most once, in any order. null: not understood.
 */
export function shipArgs(rest: string, steward = false): ShipArgs | null {
  const args = rest.split(/\s+/).filter(Boolean)
  if (args.length === 1 && (args[0] === 'stop' || args[0] === 'terms')) return { [args[0]]: true as const, bots: [] }
  const out: ShipArgs = { bots: [] }
  if (!steward && args[0] === 'review') (out.review = true), args.shift() // /ship review [level] [+agent ...]: again, on the watched pull request
  for (const a of args) {
    if (!steward && !out.level && /^(low|medium|high|xhigh|max)$/.test(a)) out.level = a
    else if (out.review && !a.startsWith('+')) return null // review takes a level and reviewers only
    else if (!out.url && !out.pr && /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+/.test(a)) out.url = a
    else if (!out.url && !out.pr && /^#?\d+$/.test(a)) out.pr = Number(a.replace('#', ''))
    else if (/^\+[\w.-]+(?:\[bot\])?$/.test(a)) out.bots.push(botName(a.slice(1)))
    else return null
  }
  return out
}
/** A bot as GitHub's GraphQL names it: coderabbitai, not coderabbitai[bot]. */
export const botName = (s: string) => s.toLowerCase().replace(/\[bot\]$/, '')

/** /ship terms: what /ship does and never does, in full. */
export const TERMS = () => [
  t('/ship, in full:'),
  t('· Runs only from a message you type: a loop, a schedule, a workflow or an agent can’t start it.'),
  t('· With no pull request yet, it commits what’s uncommitted (not in a public repository), pushes the branch to origin under its own name and opens the pull request as you.'),
  t('· It never forces a push. When GitHub has commits your branch doesn’t, it stops and asks you to pull.'),
  t('· It refuses a branch that tracks another remote or another name, one whose name isn’t plain (letters, digits, - / . _ + @) or is only a number, and an origin that is a fork.'),
  t('· Then this chat reviews the change and fixes what’s real (/ship:steward skips the review), and the app watches the pull request for up to 7 days and 20 turns: failing checks, conflicts, comments and reviews from people. A bot’s comments only count with +bot.'),
  t('· The agent is told never to merge the pull request, never to force-push and never to push to the default branch. /ship stop ends the watch.'),
].join('\n')

/** Why this checkout can't be pushed as it stands, if it can't: the branch's name, where it tracks, origin a fork, GitHub ahead of it. */
async function unsafe(cwd: string, branch: string): Promise<string | undefined> {
  const upstream = await quiet(git(cwd, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'))
  if (!/^[A-Za-z0-9/._+@-]+$/.test(branch) || /^\d+$/.test(branch)) return t('/ship only pushes a branch whose name is plain (letters, digits and - / . _ + @) and isn’t only a number. Rename {branch}, then run /ship again.', { branch })
  if (upstream && upstream !== `origin/${branch}`) return t('{branch} tracks {upstream}, and /ship only pushes a branch to origin under its own name. Push it yourself, or point it at origin/{branch}, then run /ship again.', { branch, upstream })
  if ((await quiet(gh(cwd, 'repo', 'view', '--json', 'isFork', '-q', '.isFork'))) === 'true') return t('origin is a fork, so /ship can’t tell which repository the pull request should go to. Push and open it yourself, then /ship <its URL> watches it.')
  await quiet(git(cwd, 'fetch', '-q', 'origin', branch))
  const behind = Number(await quiet(git(cwd, 'rev-list', '--count', `HEAD..refs/remotes/origin/${branch}`))) || 0
  if (behind) return t('GitHub has {n} commit(s) on {branch} that your branch doesn’t, and /ship never forces a push. Pull, then run /ship again.', { n: behind, branch })
}

/* ---------- review again: other agents read, this chat fixes ---------- */

/** A reviewer named after /ship's `+`: one of your agent accounts, by its agent (codex) or its label, on its default model; undefined for a GitHub bot. */
export function reviewerOf(name: string, level = ''): ModelChoice | undefined {
  const n = name.toLowerCase()
  const a = accountsWithModels().find((x) => x.account.provider === n || x.account.label.toLowerCase() === n || AGENT_NAME[x.account.provider].toLowerCase().split(' ')[0] === n)
  const m = a && (a.models.find((x) => x.id === a.default) ?? a.models[0])
  return a && m ? { accountId: a.account.id, model: m.id, effort: m.efforts.includes(level) ? level : m.efforts.includes('high') ? 'high' : m.efforts.at(-1) ?? 'high' } : undefined
}

/** Each reviewer's name on the card: its agent, with the model too when two share an agent. */
export function reviewerNames(ms: ModelChoice[]): string[] {
  const agent = (m: ModelChoice) => AGENT_NAME[getAccount(m.accountId)?.provider ?? 'claude'].replace(' Code', '')
  return ms.map((m) => (ms.filter((x) => agent(x) === agent(m)).length > 1 ? `${agent(m)} ${infoOf(m).info?.label ?? m.model}` : agent(m)))
}

/** A reviewer's JSON reply: its findings, those without a file or a summary left out. */
export function parseFindings(reply: string): ReviewFinding[] {
  const tries = [[...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].at(-1)?.[1], reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)]
  for (const raw of tries) {
    try {
      const o = JSON.parse(raw ?? '')
      if (Array.isArray(o?.findings)) return o.findings.filter((f: any) => typeof f?.file === 'string' && typeof f?.summary === 'string').map((f: any) => ({
        file: f.file.replace(/^\.\//, ''), ...(Number.isInteger(f.line) && { line: f.line }), summary: f.summary,
        ...(typeof f.short_summary === 'string' && { short_summary: f.short_summary }), ...(typeof f.failure_scenario === 'string' && { failure_scenario: f.failure_scenario }),
      }))
    } catch {}
  }
  throw new Error(`${t("The reviewer's reply wasn't a list of findings:")}\n\n${reply.trim().slice(0, 800)}`)
}

/** Every reviewer's findings as one list: the same file within a few lines is one finding, found by each of them. */
export function mergeFindings(lists: { by: string; findings: ReviewFinding[] }[]): ReviewFinding[] {
  const out: ReviewFinding[] = []
  for (const { by, findings } of lists)
    for (const f of findings) {
      const same = out.find((x) => x.file === f.file && (x.line == null || f.line == null ? x.line === f.line : Math.abs(x.line - f.line) <= 3))
      if (same) same.by = [...new Set([...(same.by ?? []), by])]
      else out.push({ ...f, by: [by] })
    }
  return out
}

/** A reviewer's prompt. It starts with `REVIEWER`, which keeps its session out of the project's imported history (history.ts). */
export const REVIEWER = 'You review pull request #'
const READ = (pr: { number: number; url: string }, level: string, whole: boolean, away: boolean, diff: string) =>
  `${REVIEWER}${pr.number} (${pr.url}) for real bugs. You only read: change nothing. ` +
  (away ? "This folder isn't that repository: work from the diff, and read other files on GitHub with gh when you need them. " : '') +
  `Below is ${whole ? 'its whole diff' : 'what changed since its last review'}; read the files around it in this folder as you need.\n` +
  `Report only real problems: something that breaks, crashes, loses or leaks data, or a security hole. Not style, naming or taste. ${level ? `Effort: ${level} (low: only what you're sure of; max: everything worth a look). ` : ''}` +
  'Reply with one JSON object in a ```json block and nothing after it: {"findings":[{"file":"path from the repository root","line":42,"short_summary":"the problem in under 60 characters","summary":"what is wrong, one or two sentences","failure_scenario":"the input or state, and what goes wrong"}]}. An empty list when nothing is wrong.\n\n' +
  diff

const FIX = (pr: { number: number; url: string }, names: string, round: number, findings: ReviewFinding[], tree?: PrTree) =>
  `Review · #${pr.number} again (round ${round})\n\n` +
  `${names} reviewed pull request #${pr.number} (${pr.url}) and found what's below. They only read; the fixing is yours. ${tree ? sessionLoops.IN_TREE(tree) : ''}\n` +
  '```json\n' + JSON.stringify({ findings: findings.map(({ by: _, ...f }) => f) }, null, 2) + '\n```\n' +
  "1. Check each one against the code: fix the real ones, skip what isn't, saying why in a few words.\n" +
  "2. Run the project's own tests, then commit and push. Never force-push, never merge the pull request, never push to the default branch.\n" +
  '3. If you have the ReportFindings tool, call it with these same findings, in this same order, each with its outcome (fixed, skipped or no_change_needed).\n' +
  '4. End with one short line: what you fixed and what you skipped. Start no wait or poll of your own: the app does the watching.'

/**
 * Review /ship's pull request again: each reviewer (any agent account) reads the change at once, read-only, and their
 * findings come back as one card in this chat, each marked by who found it; then this chat's own agent fixes what's real
 * and pushes. Round 2 on reads only what changed since the last round (`whole` for all of it). The chat is held while
 * they read, so the watch waits; a round isn't counted against the watch's turns.
 */
export async function reviewAgain(chatId: string, reviewers: ModelChoice[], level = '', whole = false) {
  let fix: { prompt: string } | undefined
  await chatTask(chatId, async (k) => {
    const job = k.meta.crons?.find((c) => c.watch)
    const w = job?.watch
    if (!job || !w) return k.say(t('No pull request is being watched here. /ship opens and watches one first.'))
    if (!reviewers.length) return k.say(t('Pick at least one reviewer.'))
    const cwd = w.tree?.dir ?? w.cwd
    if (w.readOnly) whole = true // not checked out here: the whole diff, from GitHub
    const head = w.readOnly ? await quiet(gh(cwd, 'pr', 'view', w.url, '--json', 'headRefOid', '-q', '.headRefOid')) : await quiet(git(cwd, 'rev-parse', 'HEAD'))
    const baseName = (await quiet(gh(cwd, 'pr', 'view', w.url, '--json', 'baseRefName', '-q', '.baseRefName'))) || (await baseOf(cwd))
    const from = w.readOnly ? 'github' : !whole && w.reviewed && (await quiet(git(cwd, 'merge-base', '--is-ancestor', w.reviewed, 'HEAD').then(() => 'yes'))) ? w.reviewed : await quiet(git(cwd, 'merge-base', 'HEAD', await baseRef(cwd, baseName)))
    const all = !from || from !== w.reviewed
    const diff = w.readOnly ? await quiet(gh(cwd, 'pr', 'diff', w.url)) : from ? await quiet(git(cwd, 'diff', `${from}..HEAD`)) : ''
    if (!diff.trim()) return k.say(all ? t('#{n} has no changes here to review.', { n: w.pr }) : t('Nothing changed in #{n} since its last review. Review the whole pull request from the dock to read it all again.', { n: w.pr }))
    const names = reviewerNames(reviewers)
    const pr = { number: w.pr, url: w.url }
    const prompt = READ(pr, level, all, !!w.readOnly, diff.length > 120_000 ? diff.slice(0, 120_000) + '\n…(cut: read the rest from the files)' : diff)
    const got = await Promise.all(reviewers.map((m, i) =>
      k.run(t('{who} reviews #{n}', { who: names[i], n: w.pr }), () => oneTurn(m, cwd, prompt, k.signal, 20 * 60_000).then(parseFindings))
        .then((findings) => ({ by: names[i], findings }), () => null)))
    if (k.signal.aborted) return
    const done = got.filter((x): x is { by: string; findings: ReviewFinding[] } => !!x)
    if (!done.length) return k.say(t('No reviewer finished, so nothing changes. Their errors are above.'))
    const round = (w.rounds ?? 1) + 1
    const findings = mergeFindings(done)
    const who = done.map((x) => x.by)
    findingsIn(chatId, { findings, ...(level && { level }), reviewers: who, round, ...(w.readOnly && { readOnly: true }) })
    // the round is the mark the next one reads from; the fix turn's own push isn't news to the watch
    const now = allChats().find((m) => m.id === chatId)?.crons ?? []
    update(chatId, { crons: now.map((c) => (c.id === job.id && c.watch ? { ...c, watch: { ...c.watch, reviewed: head, rounds: round, ...(findings.length && !w.readOnly && { fresh: true as const }) } } : c)) })
    if (findings.length && w.readOnly) k.say(t('#{n} isn’t checked out here, so nothing is fixed from this chat.', { n: w.pr }))
    else if (findings.length) fix = { prompt: FIX(pr, who.join(t(' and ')), round, findings, w.tree) }
    else k.say(t('{who}: nothing wrong in #{n}.', { who: who.join(t(' and ')), n: w.pr }))
  })
  if (fix) sendSafe(chatId, fix.prompt)
}

/**
 * /ship, as Claude Code's: commits what's uncommitted (a drafted message), pushes the branch and opens its pull request
 * (a drafted title and description) without asking anything, then hands the chat its review and starts the watch
 * (sessionLoops). Never a forced push, and nothing committed for you in a public repository. Run on the default
 * branch, it goes by what the repository does: one that has merged pull requests gets a branch of its own (ship/<name>)
 * and its pull request; one that never has is asked, that or a push straight to the default branch (nothing to watch then).
 */
export async function shipAndWatch(chatId: string, a: Partial<ShipArgs> = {}, steward = false) {
  const level = a.level ?? ''
  let url = a.url
  let up: { number: number; url: string; cwd: string; given?: { tree?: PrTree; here: boolean } } | undefined
  await chatTask(chatId, async (k) => {
    const { cwd } = k
    if (a.pr) {
      url = await gh(cwd, 'pr', 'view', String(a.pr), '--json', 'url', '-q', '.url').catch(() => '')
      if (!url) return k.say(t('This repository has no pull request #{n}, or gh couldn’t read it.', { n: a.pr }))
    }
    if (steward && !url) {
      // /ship:steward on this branch: its open pull request, as it is; nothing committed or pushed
      const branch = (await quiet(git(cwd, 'symbolic-ref', '--short', '-q', 'HEAD')))
      const open = branch ? await openPr(cwd, branch).catch(() => null) : null
      if (!open) return k.say(t('Nothing started. This branch has no open pull request to watch. /ship opens one, or name it: /ship:steward <number or URL>.'))
      up = { number: open.number, url: open.url, cwd, given: { here: true } }
      return
    }
    if (url) {
      // a pull request that's already open, this checkout's or not: nothing is pushed, it's reviewed and watched
      let pr: { number: number; url: string; state: string; headRefName: string; isCrossRepository: boolean }
      try {
        pr = JSON.parse(await gh(cwd, 'pr', 'view', url, '--json', 'number,url,state,headRefName,isCrossRepository'))
      } catch (err: any) {
        return k.say(err?.code === 'ENOENT' ? t("GitHub CLI (gh) isn't installed, and /ship needs it to open and watch a pull request: brew install gh, then gh auth login.") : t('gh couldn’t read that pull request, so nothing is watched:\n{err}', { err: String(err?.stderr || err?.message || err).trim() }))
      }
      if (pr.state !== 'OPEN') return k.say(pr.state === 'MERGED' ? t('#{n} is merged already, so there is nothing to watch.', { n: pr.number }) : t('#{n} is closed, so there is nothing to watch.', { n: pr.number }))
      // this checkout's branch is never switched: on another one, the pull request's gets a worktree of its own, removed when the watch ends
      const [, repo = ''] = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\//.exec(pr.url) ?? []
      const mine = !pr.isCrossRepository && sameRepo(await quiet(git(cwd, 'remote', 'get-url', 'origin')), repo)
      const here = mine && (await quiet(git(cwd, 'symbolic-ref', '--short', '-q', 'HEAD'))) === pr.headRefName
      let tree: PrTree | undefined
      if (mine && !here) {
        const dir = join(home(), 'worktrees', repo.split('/')[1], `pr-${pr.number}`)
        await git(cwd, 'fetch', '-q', 'origin', pr.headRefName)
        if (!existsSync(dir)) await git(cwd, 'worktree', 'add', '-q', '--detach', dir, 'FETCH_HEAD')
        tree = { dir, branch: pr.headRefName }
        if (!k.meta.dirs?.includes(dir)) update(chatId, { dirs: [...(k.meta.dirs ?? []), dir] }) // the agent may edit there
      }
      up = { number: pr.number, url: pr.url, cwd, given: { tree, here } }
      return
    }
    const st = await gitChanges(cwd)
    if (!st) return k.say(t("This folder isn't in a git repository. Run /ship from your project's checkout."))
    if (!st.branch || st.branch === '(detached)') return k.say(t("You're not on a branch, so there is no pull request to open or watch. Check out your branch, then run /ship again."))
    const why = await unsafe(cwd, st.branch)
    if (why) return k.say(`${t('Nothing pushed.')} ${why}`)
    const base = await baseOf(cwd)
    const dirty = st.staged.length + st.unstaged.length > 0
    const unpushed = !st.upstream || st.ahead > 0
    const onBase = st.branch === base
    let direct = false // straight to the default branch: no pull request
    if (onBase && !(await quiet(gh(cwd, 'pr', 'list', '--state', 'merged', '--base', base, '--limit', '1', '--json', 'number', '-q', '.[0].number')))) {
      const push = t('Push to {base}', { base })
      const a = await k.ask({ question: t('You’re on {base}, and this repository has no merged pull request to go by. How should this ship?', { base }), header: t('Ship'), multiSelect: false, options: [
        { label: t('Branch and pull request'), description: t('Your work moves to a new branch, its pull request is opened, reviewed and watched. {base} isn’t pushed.', { base }) },
        { label: push, description: t('Commit and push straight to {base}. No pull request, so nothing is reviewed or watched.', { base }) },
      ] })
      if (a == null) return k.say(t('Not shipped.'))
      direct = a === push
    }
    let branch = st.branch
    let pr: { number: number; title?: string; url: string } | null = null
    try {
      if (!direct) pr = await openPr(cwd, st.branch)
    } catch (err: any) {
      if (err?.code === 'ENOENT') return k.say(t("GitHub CLI (gh) isn't installed, and /ship needs it to open and watch a pull request: brew install gh, then gh auth login."))
      throw err
    }
    if (onBase) pr = null
    const ref = await baseRef(cwd, base)
    const mb = await quiet(git(cwd, 'merge-base', 'HEAD', ref))
    const ahead = mb ? Number(await quiet(git(cwd, 'rev-list', '--count', `${mb}..HEAD`))) || 0 : 0
    if (direct && !dirty && !unpushed) return k.say(t('Nothing to ship: no changes, and nothing {base} hasn’t pushed.', { base }))
    if (!direct && !pr && !dirty && !ahead) return k.say(t('This branch has no open pull request, and there is nothing here to open one for: nothing uncommitted, and no commit that {base} lacks. Make a change, then run /ship again.', { base }))
    if (dirty && (await quiet(gh(cwd, 'repo', 'view', '--json', 'visibility', '-q', '.visibility'))) === 'PUBLIC')
      return k.say(t("Your change isn't committed, and for a public repository /ship doesn't commit anything for you. Commit your work, then run /ship again."))
    if (dirty || !pr) {
      const fields: Field[] = [...(pr || direct ? [] : (['pr_name', 'pr_body'] as Field[])), ...(dirty ? (['commit_message'] as Field[]) : [])]
      const d = !fields.length ? {} : parseDraft(await oneTurn(drafter(getFlow(cwd).flow, k.meta.model), join(home(), 'ship'), [
        `You write the words for shipping a developer's changes on branch ${st.branch} (into ${base}). Reply with one JSON object in a \`\`\`json block with only these keys:`,
        ...fields.map((f) => `- ${ABOUT[f]}`),
        "Match the style and language of the base branch's recent commit subjects (e.g. conventional commits).",
        await context(cwd, ref, mb, st.unstaged.filter((c) => c.code === 'U').map((c) => c.path)),
      ].join('\n\n'), k.signal))
      if (k.signal.aborted) return
      if (onBase && !direct) {
        // as the Ship button: the work leaves the default branch for one named after its pull request
        const name = `ship/${slug(d.pr_name ?? '', 'changes')}`
        branch = name
        for (let n = 2; await quiet(git(cwd, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`)); n++) branch = `${name}-${n}`
        await ok(gitSwitch(cwd, branch, true))
      }
      if (dirty) await ok(gitCommit(cwd, d.commit_message ?? d.pr_name ?? branch, true))
      if (dirty || unpushed || onBase) await ok(gitPush(cwd))
      if (direct) return k.say(t('Pushed to {base}. No pull request, so nothing is watched.', { base }))
      if (!pr) {
        const title = d.pr_name ?? branch
        const url = (await gh(cwd, 'pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', d.pr_body ?? '')).split('\n').at(-1) ?? ''
        const n = Number(/\/pull\/(\d+)/.exec(url)?.[1])
        if (!n) return k.say(t('Pushed {branch}, but gh didn’t say which pull request it opened, so nothing is watched. Run /ship again.', { branch }))
        pr = { number: n, url }
      }
    } else if (unpushed) await ok(gitPush(cwd))
    up = { number: pr.number, url: pr.url, cwd }
  })
  if (!up) return
  // a + that names one of your agent accounts is a reviewer; any other is a GitHub bot whose comments count
  const extra = (a.bots ?? []).flatMap((b) => reviewerOf(b, level) ?? [])
  const bots = (a.bots ?? []).filter((b) => !reviewerOf(b))
  sessionLoops.watch(chatId, up.cwd, up, up.given?.tree, bots, !!up.given && !up.given.tree && !up.given.here)
  noteIn(chatId, url || steward ? t('Watching pull request #{n}\n{url}', { n: up.number, url: up.url }) : t('The pull request is open: #{n}\n{url}', { n: up.number, url: up.url }))
  if (steward) return
  // with other reviewers named, the first review is theirs and this chat's agent's together, as Review again runs it
  const chat = allChats().find((m) => m.id === chatId)?.model
  if (extra.length && chat) return void (await reviewAgain(chatId, [chat, ...extra], level, true))
  sendSafe(chatId, REVIEW(up, level, up.given))
}
