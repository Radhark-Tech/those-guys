import { codexFast } from './agents/fast'
// Review: the open GitHub PRs the user is asked to review or is assigned (or all in the repos open here), all through the gh CLI. Each one can be checked
// out (a worktree of its project, or the project's own branch), read with a guide an agent writes from that checkout,
// tested by an agent there, and reviewed back on GitHub.
// ~/those-guys/reviews/<owner>/<repo>/: pr-N.json (the guide, ticks and notes), pr-N.diff (for the agent), pr-N/ (the worktree),
// instructions.json (the custom instructions sent with every guide of the repo), memory.json (the agent's comments you kept
// or dismissed and the changes you requested, sent with every review of the repo while on).
import { clipboard, desktop } from '../sidecar/host'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { QUICK, isRule, prPid, searchWords, suggestionKey, type ContextSource, type PrFacts, type Suggestion, type LineComment, type ModelChoice, type Pr, type ChatMeta, type PrDetail, type GuideInstruction, type ReviewLesson, type ReviewMemory, type Project, type ReviewEvent, type ReviewGuide, type ReviewState, type TestMode } from '../shared/types'
import { ReviewGuideSchema, SuggestionSchema } from '../shared/api'
import { getAccount } from './accounts'
import { resolveModel } from './agents/models'
import type { RunOptions } from './agents/claude'
import { runAgent } from './agents/turn'
import { allChats, cheapOnce, createChat, isBusy, logOf, outDirMade, send, sendSafe } from './chats'
import { gitStatus, remoteKey } from './git'
import { log } from './log'
import { getPrefs } from './look'
import { execIn, freshPath, NO_HOOKS, pathFor, samePath, which, wslOf } from './platform'
import { replaceFile } from './store'
import { gh, ghRaw } from './sync'
import { home } from './workflows'
import { unc } from './wsl'
import { LANGS, getLang, t, type Lang } from '../shared/i18n'
import { openIssues, scorecard } from '../shared/scorecard'
import { contextMarkdown, facts, gather, missingSources, type Read } from './prcontext'

export const reviewsDir = () => join(home(), 'reviews')
/** Where a PR's review lives; + '.json', + '.diff', or the worktree itself. repo and n come from the renderer: only their real shape. */
export function base(repo: string, n: number): string {
  const parts = repo.split('/')
  if (parts.length !== 2 || parts.some((x) => !/^[\w.-]+$/.test(x) || /^\.+$/.test(x)) || !Number.isInteger(n) || n <= 0) throw new Error(t('Not a pull request: {repo}#{n}', { repo, n }))
  return join(reviewsDir(), ...parts, `pr-${n}`)
}
const key = (repo: string, n: number) => `${repo}#${n}`
/** The worktree of each PR checked out here, by its pr: id: Code opens it like a project (index.ts). */
export const prDirs = new Map<string, string>()
const homes = new Map<string, string>() // a WSL distro's Linux home
/**
 * Where a PR's worktree goes: beside its review. A project inside WSL gets it in that Linux's ~/those-guys/reviews
 * instead: its git writes Linux paths into the worktree, which nothing on the Windows side could follow.
 */
async function treeDir(p: Project | undefined, repo: string, n: number): Promise<string> {
  const dir = base(repo, n)
  const w = p && wslOf(p.path)
  if (!w) return dir
  if (!homes.has(w.distro)) homes.set(w.distro, (await execIn('sh', ['-c', 'printf %s "$HOME"'], { cwd: p.path })).stdout)
  return unc(w.distro, `${homes.get(w.distro)}/those-guys/reviews/${repo}/pr-${n}`)
}

// Set by index.ts: the projects, with their remotes.
let projects: () => Project[] = () => []
export const setProjects = (f: typeof projects) => (projects = f)
/** owner/repo of a remote key; an SSH alias host (github-work) still matches. ponytail: GitHub Enterprise hosts match by owner/repo too */
const ownerRepo = (k?: string | null) => k?.split('/').slice(1).join('/')
/** The open project whose remote is this GitHub repo: its origin, else any remote (a fork's upstream). */
export async function projectFor(repo: string): Promise<Project | undefined> {
  const want = ownerRepo(remoteKey(`https://github.com/${repo}`))
  if (!want) return undefined
  const open = projects().filter((p) => !p.closed)
  const fast = open.find((p) => ownerRepo(p.remote) === want)
  if (fast) return fast
  const has = await Promise.all(open.map(async (p) => (await remotesOf(p)).some((r) => ownerRepo(remoteKey(r.url)) === want)))
  return open.find((_, i) => has[i])
}

/* ---------- what's saved per PR ---------- */

export function getState(repo: string, n: number): ReviewState {
  try {
    return { done: {}, notes: {}, ...JSON.parse(readFileSync(base(repo, n) + '.json', 'utf8')) }
  } catch {
    return { done: {}, notes: {} }
  }
}
function putState(repo: string, n: number, s: ReviewState): ReviewState {
  const f = base(repo, n) + '.json'
  const was = waiting(getState(repo, n))
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f + '.tmp', JSON.stringify(s, null, 2))
  replaceFile(f + '.tmp', f)
  if (waiting(s) !== was) changed() // the rail's Review badge
  return s
}
/** Comments not sent yet: drafts, questions, and the agent's review not gone through since it was written (each one accepted, dismissed, or a review sent after it, here or on GitHub: reviewedAt). */
export const waiting = (s: ReviewState, reviewedAt = 0) => (s.drafts?.length ?? 0) + (s.questions?.length ?? 0) + (s.suggested && !(Math.max(s.submitted?.at ?? 0, reviewedAt) > s.suggested.at) ? s.suggested.list.length : 0)
/** Ticks and notes, merged into what's saved; drafts and questions replace the saved ones; drop: the suggestions accepted or dismissed, by key; learn: into the repo's memory. */
export function mark(repo: string, n: number, patch: { done?: Record<string, boolean>; notes?: Record<string, string>; drafts?: ReviewState['drafts']; questions?: string[]; drop?: string[]; learn?: (Omit<ReviewLesson, 'at'> & { against?: number })[] }): ReviewState {
  if (patch.learn?.length) learn(repo, patch.learn)
  const s = getState(repo, n)
  const drop = new Set(patch.drop)
  return putState(repo, n, {
    ...s, done: { ...s.done, ...patch.done }, notes: { ...s.notes, ...patch.notes }, ...(patch.drafts ? { drafts: patch.drafts } : {}), ...(patch.questions ? { questions: patch.questions } : {}),
    ...(drop.size ? { dropped: [...new Set([...(s.dropped ?? []), ...drop])], ...(s.suggested ? { suggested: { ...s.suggested, list: s.suggested.list.filter((x) => !drop.has(suggestionKey(x))) } } : {}) } : {}),
  })
}

/* ---------- custom instructions: saved per repo, sent with every guide and review of it ---------- */

const instructionsFile = (repo: string) => join(dirname(base(repo, 1)), 'instructions.json') // base checks repo's shape
export function getInstructions(repo: string): GuideInstruction[] {
  try {
    return JSON.parse(readFileSync(instructionsFile(repo), 'utf8'))
  } catch {
    return []
  }
}
export function setInstructions(repo: string, list: GuideInstruction[]) {
  const f = instructionsFile(repo)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f + '.tmp', JSON.stringify(list, null, 2))
  replaceFile(f + '.tmp', f)
}

/** The language a repo's guides, reviews and test chats are written in, over Settings › Review's; unset: Settings'. */
const langFile = (repo: string) => join(dirname(base(repo, 1)), 'lang.json')
export function getRepoLang(repo: string): Lang | null {
  try {
    const l = JSON.parse(readFileSync(langFile(repo), 'utf8'))
    return l in LANGS ? l : null
  } catch {
    return null
  }
}
export function setRepoLang(repo: string, lang: Lang | 'app') {
  const f = langFile(repo)
  if (lang === 'app') return rmSync(f, { force: true })
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(lang))
}

/* ---------- review memory: the agent's comments you dismissed with a reason, per repo, as rules sent with every review of it while on ---------- */

const memoryFile = (repo: string) => join(dirname(base(repo, 1)), 'memory.json')
export function getMemory(repo: string): ReviewMemory {
  try {
    const m: ReviewMemory = { on: true, list: [], ...JSON.parse(readFileSync(memoryFile(repo), 'utf8')) }
    return { ...m, list: m.list.filter(isRule) } // older memories kept comments and requested changes too
  } catch {
    return { on: true, list: [] }
  }
}
export function setMemory(repo: string, m: ReviewMemory) {
  const f = memoryFile(repo)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f + '.tmp', JSON.stringify({ ...m, list: m.list.filter(isRule) }, null, 2))
  replaceFile(f + '.tmp', f)
}
/** Into the repo's memory, unless it's off: a dismissal with a reason is a rule, the rest is left out. A comment that went against a rule (against: its `at`), dismissed again, makes the rule firm. */
function learn(repo: string, list: (Omit<ReviewLesson, 'at'> & { against?: number })[]) {
  const m = getMemory(repo)
  if (!m.on) return
  let out = m.list
  const fresh: ReviewLesson[] = [] // rules new or with a new reason: generalised below
  for (const { against, ...x } of list) {
    const rule = against !== undefined && x.kind === 'dismissed' ? out.find((l) => l.at === against) : undefined
    const y: ReviewLesson = rule ? { ...rule, firm: true, ...(x.why?.trim() ? { why: `${rule.why} / ${x.why.trim()}`, rule: undefined } : {}) } : { ...x, rule: undefined, at: Date.now() + fresh.length }
    if (isRule(y) && !y.rule) fresh.push(y)
    out = rule ? out.map((l) => (l === rule ? y : l)) : [...out, y]
  }
  setMemory(repo, { ...m, list: out })
  for (const l of fresh) void distill(repo, l)
}
const DISTILL = 'A code reviewer dismissed a comment an AI reviewer left on their pull request, and said why. Turn it into one general rule for the AI reviewer\'s later reviews of this repo: ' +
  'what to leave out (or do instead), stated so it applies beyond this one comment, keeping what the reason says and adding nothing it doesn\'t. One imperative sentence, under 30 words, no quotes, no preamble.'
/** A rule's comment and reason, generalised by the cheapest model into one line the reviewer reads and the agent follows; kept as is on failure. */
async function distill(repo: string, l: ReviewLesson) {
  try {
    const rule = flat(await cheapOnce(DISTILL, `Comment: ${flat(l.title, 120)}: ${flat(l.body, 600)}\nTheir reason: ${flat(l.why!, 600)}\n\nWrite the rule in ${reviewLang(repo)}.`, { noAgy: true }), 400)
    const m = getMemory(repo)
    if (rule) setMemory(repo, { ...m, list: m.list.map((x) => (x.at === l.at ? { ...x, rule } : x)) })
  } catch (err: any) {
    log('prs', `distill ${repo}: ${err?.message ?? err}`)
  }
}
/** The lessons a review of the repo is sent: none while its memory is off. */
const learned = (repo: string) => { const m = getMemory(repo); return m.on ? m.list : [] }
const flat = (s: string, max = 300) => { const v = s.replace(/\s*\n\s*/g, ' ').trim(); return v.length > max ? v.slice(0, max) + '…' : v }

/* ---------- the list ---------- */

type Found = { id?: string; number: number; title: string; repository: { nameWithOwner: string }; author: { login: string }; updatedAt: string; url: string; isDraft: boolean }
/** The searches as one list: a PR in both is asked of you and assigned to you; `other` (the repos' own) is neither. Newest first. */
export function mergePrs(asked: Found[], assigned: Found[], other: Found[] = []): Pr[] {
  const out = new Map<string, Pr>()
  for (const [list, role] of [[asked, 'reviewer'], [assigned, 'assignee'], [other, null]] as const)
    for (const f of list) {
      const k = key(f.repository.nameWithOwner, f.number)
      const p = out.get(k) ?? { repo: f.repository.nameWithOwner, number: f.number, title: f.title, author: f.author.login, url: f.url, updatedAt: Date.parse(f.updatedAt), draft: f.isDraft, reviewer: false, assignee: false }
      out.set(k, role ? { ...p, [role]: true } : p)
    }
  return [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Repos packed into as few searches as fit `room` characters of "repo:owner/name " each (GitHub cuts a query at 256). */
export function repoBatches(repos: string[], room: number): string[][] {
  const out: string[][] = []
  let len = Infinity
  for (const r of repos) {
    if (len + r.length + 6 > room) (out.push([]), (len = 0))
    out.at(-1)!.push(r)
    len += r.length + 6
  }
  return out
}
/** owner/repo of every open project on GitHub (an SSH alias host like github-work too). */
const openRepos = () => [...new Set(projects().filter((p) => !p.closed && /github/i.test(p.remote?.split('/')[0] ?? '')).map((p) => ownerRepo(p.remote)!))]

const writing = new Set<string>() // PRs whose guide an agent is writing
const reviewing = new Set<string>() // PRs an agent is reviewing
const changed = () => send('prs:changed', null)

/**
 * mine: the PRs asked of you or assigned; repos: every PR in the repos open here (yours too). q narrows either with
 * GitHub's own search (-author:x, label:y, draft:false); open only, unless q says otherwise. GitHub's answer is kept 5 minutes
 * per filter (fresh: ask again now); what's local (guides, agents at work) is read every time.
 */
export async function listPrs(scope: 'mine' | 'repos' = 'mine', q = '', fresh = false): Promise<Pr[]> {
  void sweep()
  const k = `${scope} ${q}`, hit = found.get(k)
  const prs = !fresh && hit && Date.now() - hit.at < 5 * 60_000 ? hit.prs : await searchPrs(scope, q)
  if (prs !== hit?.prs) found.set(k, { at: Date.now(), prs })
  const ids = new Map(await Promise.all([...new Set(prs.map((p) => p.repo))].map(async (r) => [r, (await projectFor(r))?.id] as const)))
  return prs.map((p) => {
    const s = getState(p.repo, p.number)
    const projectId = ids.get(p.repo)
    return {
      ...p,
      ...(projectId ? { projectId } : {}),
      ...(s.guide ? { guide: { steps: s.guide.steps.length, done: s.guide.steps.filter((_, i) => s.done[`s${i}`]).length } } : {}),
      ...(writing.has(key(p.repo, p.number)) ? { writing: true } : {}),
      ...(reviewing.has(key(p.repo, p.number)) ? { reviewing: true } : {}),
      ...(waiting(s, p.reviewedAt) ? { waiting: waiting(s, p.reviewedAt) } : {}),
    }
  })
}
const found = new Map<string, { at: number; prs: Pr[] }>() // GitHub's last answer per filter
const ROLLUP: Record<string, Pr['checks']> = { SUCCESS: 'ok', FAILURE: 'fail', ERROR: 'fail', PENDING: 'pending', EXPECTED: 'pending' }
const SIZES = 'query($ids:[ID!]!){viewer{login} nodes(ids:$ids){... on PullRequest{number repository{nameWithOwner} additions deletions changedFiles commits(last:1){nodes{commit{statusCheckRollup{state}}}} latestReviews(last:30){nodes{author{login} submittedAt}}}}}'
/** Each PR's size, its checks at its last commit and when you last reviewed it on GitHub, in one GraphQL ask (the search can't say); as they were when GitHub won't. */
export async function withSizes(prs: Pr[], found: Found[]): Promise<Pr[]> {
  const ids = [...new Set(found.flatMap((f) => f.id ?? []))].slice(0, 100)
  if (!ids.length) return prs
  try {
    const out = JSON.parse(await gh('api', 'graphql', '-f', `query=${SIZES}`, ...ids.flatMap((id) => ['-f', `ids[]=${id}`])))
    const by = new Map<string, Pick<Pr, 'size' | 'checks' | 'reviewedAt'>>()
    const me = out?.data?.viewer?.login
    for (const n of out?.data?.nodes ?? []) {
      if (!n?.repository) continue
      const state = n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state
      const mine = Date.parse((n.latestReviews?.nodes ?? []).find((r: { author?: { login?: string } }) => me && r.author?.login === me)?.submittedAt ?? '')
      by.set(key(n.repository.nameWithOwner, n.number), { size: { add: n.additions, del: n.deletions, files: n.changedFiles }, ...(ROLLUP[state] ? { checks: ROLLUP[state] } : {}), ...(mine ? { reviewedAt: mine } : {}) })
    }
    return prs.map((p) => ({ ...p, ...by.get(key(p.repo, p.number)) }))
  } catch (err: any) {
    log('prs', `sizes: ${err?.message ?? err}`)
    return prs
  }
}
async function searchPrs(scope: 'mine' | 'repos', q: string): Promise<Pr[]> {
  const words = searchWords(q)
  const state = words.some((w) => /^(state|is):(open|closed|merged)$/i.test(w)) ? [] : ['--state=open']
  // after --, a -author:x is GitHub's, not a flag of gh's
  const search = async (...flags: string[]) =>
    JSON.parse(await gh('search', 'prs', ...flags, ...state, '--limit=100', '--json=id,number,title,repository,author,updatedAt,url,isDraft', '--', ...words)) as Found[]
  if (scope === 'mine') {
    const [asked, assigned] = await Promise.all([search('--review-requested=@me'), search('--assignee=@me')])
    return withSizes(mergePrs(asked, assigned), [...asked, ...assigned])
  }
  // a repo GitHub can't search (gone, no access) fails its whole batch: that batch goes again a repo at a time
  const batch = (b: string[]) => search(...b.map((r) => `--repo=${r}`)).catch((err) =>
    b.length === 1 ? Promise.reject(err) : Promise.allSettled(b.map((r) => search(`--repo=${r}`))).then((each) => {
      if (each.every((x) => x.status === 'rejected')) throw err
      return each.flatMap((x) => (x.status === 'fulfilled' ? x.value : []))
    }))
  const all = await Promise.allSettled(repoBatches(openRepos(), 240 - q.length).map(batch))
  const bad = all.find((x) => x.status === 'rejected')
  if (bad && all.every((x) => x.status === 'rejected')) throw bad.reason
  const list = all.flatMap((x) => (x.status === 'fulfilled' ? x.value : []))
  return withSizes(mergePrs([], [], list), list)
}

/* ---------- one PR ---------- */

type Check = { name?: string; context?: string; conclusion?: string; state?: string; status?: string }
/** A check run or a commit status as passed, failed or still going. */
export const checkOf = (c: Check): PrDetail['checks'][number] => {
  const s = String(c.conclusion || c.state || c.status || '').toUpperCase()
  return { name: c.name ?? c.context ?? '?', state: /SUCCESS|NEUTRAL|SKIPPED/.test(s) ? 'pass' : /FAIL|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED/.test(s) ? 'fail' : 'pending' }
}

/** The PR's line comments on GitHub that sit on a line of its diff now (an outdated one has no line), oldest first. */
async function lineComments(repo: string, n: number): Promise<PrDetail['comments']> {
  const out = await gh('api', '--paginate', `repos/${repo}/pulls/${n}/comments`, '--jq', '.[] | select(.line != null) | {id, path, line, startLine: .start_line, side, body, author: .user.login, at: .created_at}')
  return out.split('\n').filter(Boolean).map((l) => {
    const c = JSON.parse(l)
    return { ...c, startLine: c.startLine ?? undefined, side: c.side === 'LEFT' ? 'LEFT' : 'RIGHT', at: Date.parse(c.at) }
  })
}

export async function getPr(repo: string, n: number): Promise<PrDetail> {
  const p = await projectFor(repo)
  const dir = await treeDir(p, repo, n)
  const [d, comments] = await Promise.all([
    gh('pr', 'view', String(n), '--repo', repo, '--json', 'number,title,body,author,url,isDraft,createdAt,baseRefName,headRefName,headRefOid,additions,deletions,files,statusCheckRollup,commits').then(JSON.parse),
    lineComments(repo, n),
  ])
  // branch mode: checked out while the project is on the PR's branch. ponytail: gh names a fork's branch differently
  const onBranch = p && getPrefs().reviewCheckout === 'branch' && (await gitStatus(p.path))?.branch === d.headRefName
  const checkout = existsSync(join(dir, '.git')) ? dir : onBranch ? p.path : undefined
  if (checkout === dir) prDirs.set(prPid(repo, n), dir)
  const checkoutSha = checkout && (await gitIn(checkout, 'rev-parse', 'HEAD').catch(() => null))?.stdout.trim() // may be behind headSha
  return {
    repo, number: n, title: d.title, author: d.author?.login ?? '', url: d.url, draft: !!d.isDraft, createdAt: Date.parse(d.createdAt), body: d.body ?? '',
    base: d.baseRefName, head: d.headRefName, headSha: d.headRefOid, additions: d.additions, deletions: d.deletions,
    files: (d.files ?? []).map((f: { path: string; additions: number; deletions: number }) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    checks: (d.statusCheckRollup ?? []).map(checkOf),
    commits: (d.commits ?? []).map((c: { oid: string; messageHeadline: string; authoredDate: string; authors?: { login?: string; name?: string }[] }) => ({
      sha: c.oid, title: c.messageHeadline, author: c.authors?.[0]?.login || c.authors?.[0]?.name || '', at: Date.parse(c.authoredDate),
    })),
    comments,
    ...(p ? { projectId: p.id } : {}),
    ...(checkout ? { checkout } : {}),
    ...(checkoutSha ? { checkoutSha } : {}),
  }
}

/** The PR's unified diff; a copy goes beside its review, where the guide's agent reads it. */
export async function getDiff(repo: string, n: number): Promise<string> {
  const f = base(repo, n) + '.diff'
  const diff = await ghRaw('pr', 'diff', String(n), '--repo', repo) // untrimmed: a last line may be only spaces
    .catch((err) => (/too_large|HTTP 406/.test(String(err?.message)) ? filesDiff(repo, n) : Promise.reject(err)))
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, diff)
  return diff
}

/**
 * The diff of a PR too big for GitHub to send as one (over 300 files), rebuilt from its file list (up to 3000): each file's
 * patch under git's headers. ponytail: a file GitHub sends no patch for (binary, or too big itself) shows without lines.
 */
async function filesDiff(repo: string, n: number): Promise<string> {
  const out = await gh('api', '--paginate', `repos/${repo}/pulls/${n}/files?per_page=100`, '--jq', '.[] | {filename, previous_filename, status, sha, patch}')
  return out.split('\n').filter(Boolean).map((l) => {
    const x = JSON.parse(l)
    const from = x.previous_filename ?? x.filename
    return [
      `diff --git a/${from} b/${x.filename}`,
      ...(x.status === 'added' ? ['new file mode 100644'] : x.status === 'removed' ? ['deleted file mode 100644'] : []),
      ...(x.status === 'renamed' ? [`rename from ${from}`, `rename to ${x.filename}`] : []),
      `index 0000000..${String(x.sha ?? '').slice(0, 7)}`,
      ...(x.patch ? [`--- ${x.status === 'added' ? '/dev/null' : `a/${from}`}`, `+++ ${x.status === 'removed' ? '/dev/null' : `b/${x.filename}`}`, x.patch] : []),
    ].join('\n')
  }).join('\n') + '\n'
}

/**
 * Everything said on the PR so far, people's and bots' (Codex, Copilot…), as markdown beside the diff for the guide's
 * agent, or '' when nobody said anything: the conversation, each review's summary, and the line threads, outdated ones
 * too. ponytail: a resolved thread reads like an open one (that's only in the GraphQL API); the agent checks the code.
 */
export async function discussion(repo: string, n: number): Promise<string> {
  const pick = '{who: .user.login, bot: (.user.type == "Bot"), at: (.submitted_at // .created_at), body}'
  const [talk, reviews, lines] = await Promise.all([
    gh('api', '--paginate', `repos/${repo}/issues/${n}/comments`, '--jq', `.[] | ${pick}`),
    gh('api', '--paginate', `repos/${repo}/pulls/${n}/reviews`, '--jq', `.[] | select(.body != "") | ${pick} + {state}`),
    gh('api', '--paginate', `repos/${repo}/pulls/${n}/comments`, '--jq', `.[] | ${pick} + {id, reply: .in_reply_to_id, path, line, was: .original_line}`),
  ])
  type C = { who: string; bot: boolean; at: string; body: string; state?: string; id?: number; reply?: number; path?: string; line?: number | null; was?: number }
  const read = (out: string): C[] => out.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const head = (c: C) => `### @${c.who}${c.bot ? ' (bot)' : ''}, ${c.at.slice(0, 10)}`
  const top = [...read(talk), ...read(reviews)].sort((a, b) => a.at.localeCompare(b.at))
    .map((c) => `${head(c)}${c.state ? `, review: ${c.state.toLowerCase().replace('_', ' ')}` : ''}\n${c.body.trim()}`)
  const threads = new Map<number, C[]>()
  for (const c of read(lines)) threads.set(c.reply ?? c.id!, [...(threads.get(c.reply ?? c.id!) ?? []), c])
  const inline = [...threads.values()].map(([first, ...replies]) => [
    `### On ${first!.path}:${first!.line ?? `${first!.was} (outdated: that line changed since)`}`,
    ...[first!, ...replies].map((c) => `${head(c).slice(4)}:\n${c.body.trim()}`),
  ].join('\n\n'))
  return [...(top.length ? ['## Conversation and review summaries', ...top] : []), ...(inline.length ? ['## On lines of the diff', ...inline] : [])].join('\n\n')
}

/**
 * The PR's details and diff from one moment: its head is read again after the diff, and it all starts over when a
 * push landed in between, so the diff shown (and reviewed) is the commit it's labelled with.
 */
export async function snapshot(repo: string, n: number): Promise<PrDetail & { diff: string }> {
  for (let i = 0; i < 3; i++) {
    const d = await getPr(repo, n)
    const diff = await getDiff(repo, n)
    if (JSON.parse(await gh('pr', 'view', String(n), '--repo', repo, '--json', 'headRefOid')).headRefOid === d.headSha) {
      writeFileSync(base(repo, n) + '.pr.json', JSON.stringify({ ...d, diff })) // for lastSnapshot, next time it opens
      return { ...d, diff }
    }
  }
  throw new Error(t('The PR keeps changing. Try again in a minute.'))
}
/** The PR as snapshot last read it, shown at once while it asks GitHub again; null before the first. */
export function lastSnapshot(repo: string, n: number): (PrDetail & { diff: string }) | null {
  try {
    return JSON.parse(readFileSync(base(repo, n) + '.pr.json', 'utf8'))
  } catch {
    return null
  }
}

/** gh in a project folder (a WSL project uses its own), also when installed after the app started. */
const ghIn = (cwd: string, ...args: string[]) => {
  if (!which('gh')) freshPath()
  const hooks = ['GIT_CONFIG_COUNT=1', 'GIT_CONFIG_KEY_0=core.hooksPath', 'GIT_CONFIG_VALUE_0=/dev/null'] // as NO_HOOKS, for the git that gh runs
  if (wslOf(cwd)) return execIn('env', [...hooks, 'gh', ...args], { cwd, timeout: 120_000 })
  return execIn('gh', args, { cwd, timeout: 120_000, env: { ...process.env, ...Object.fromEntries(hooks.map((x) => x.split('='))) } })
}
const gitIn = (cwd: string, ...args: string[]) => execIn('git', [...NO_HOOKS, ...args], { cwd, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })

let queue: Promise<unknown> = Promise.resolve()
/** One checkout or cleanup at a time: two at once race over the repo's refs and worktree list. */
const serial = <T,>(f: () => Promise<T>): Promise<T> => {
  const r = queue.then(f)
  queue = r.catch(() => {})
  return r
}
const reading = new Set<string>() // checkouts a guide's agent is reading right now
/**
 * An agent working in this folder: a guide's, a PR's test chat, or (for the project folder, in branch mode) any of
 * the project's chats. Nothing may move or remove the files under it.
 */
const busyIn = (dir: string, p?: Project) =>
  reading.has(dir) || allChats().some((m) => isBusy(m.id) && (m.cwd ? samePath(m.cwd, dir) : !!p && m.projectId === p.id && samePath(p.path, dir)))
const BUSY = () => t('An agent is still working in this checkout. Let it finish or stop it first.')

/** The PR's own ref in its project: FETCH_HEAD is shared with every other fetch there. */
const prRef = (n: number) => `refs/those-guys/pr/${n}`
/** The project's remotes, URLs as configured, before insteadOf. */
const remotesOf = async (p: Project) =>
  [...(await gitIn(p.path, 'config', '--get-regexp', '^remote\\..*\\.url$').catch(() => ({ stdout: '' }))).stdout.matchAll(/^remote\.(.+)\.url (.+)$/gm)].map(([, name, url]) => ({ name, url }))
/** The project's remote for this GitHub repo, whatever it's named (origin, upstream...). */
async function remoteOf(p: Project, repo: string): Promise<string> {
  const want = ownerRepo(remoteKey(`https://github.com/${repo}`))
  const r = (await remotesOf(p)).find((x) => ownerRepo(remoteKey(x.url)) === want)
  if (r) return r.name
  throw new Error(t('{name} has no git remote for {repo}.', { name: p.name, repo }))
}

/**
 * Check the PR out at its latest commit; the folder and the commit. By default a detached worktree of its project in
 * ~/those-guys/reviews, so the user's own folder and branch stay as they are; in branch mode, gh pr checkout in the project.
 */
const checkoutAt = (repo: string, n: number): Promise<{ dir: string; sha: string }> => serial(async () => {
  const p = await projectFor(repo)
  if (!p) throw new Error(t('Open {repo} as a project first.', { repo }))
  if (getPrefs().reviewCheckout === 'branch') {
    if (busyIn(p.path, p)) throw new Error(t('An agent is working in {name}. Let it finish, or check PRs out in a separate folder (Profile → App).', { name: p.name }))
    if ((await gitStatus(p.path))?.dirty) throw new Error(t('{name} has uncommitted changes. Commit or stash them first, or check PRs out in a separate folder (Profile → App).', { name: p.name }))
    await ghIn(p.path, 'pr', 'checkout', String(n), '--repo', repo)
    const sha = (await gitIn(p.path, 'rev-parse', 'HEAD')).stdout.trim()
    // gh leaves a local branch with commits of its own as it is, and so do we: they're the user's
    if (sha !== JSON.parse(await gh('pr', 'view', String(n), '--repo', repo, '--json', 'headRefOid')).headRefOid)
      throw new Error(t("{branch} in {name} isn't at the PR's latest commit. Push or reset it, or check PRs out in a separate folder (Profile → App).", { branch: (await gitIn(p.path, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim(), name: p.name }))
    return { dir: p.path, sha }
  }
  const dir = await treeDir(p, repo, n)
  if (busyIn(dir)) throw new Error(BUSY())
  await gitIn(p.path, 'fetch', '--quiet', await remoteOf(p, repo), `+refs/pull/${n}/head:${prRef(n)}`) // + : a force-pushed PR too
  const sha = (await gitIn(p.path, 'rev-parse', prRef(n))).stdout.trim()
  if (existsSync(join(dir, '.git'))) await gitIn(dir, 'checkout', '--quiet', '--detach', sha) // new commits since; git refuses over local changes
  else {
    await gitIn(p.path, 'worktree', 'prune') // one removed by hand
    await gitIn(p.path, 'worktree', 'add', '--quiet', '--detach', pathFor(p.path, dir), sha) // git makes the folders
  }
  prDirs.set(prPid(repo, n), dir)
  return { dir, sha }
})
export const checkout = (repo: string, n: number) => checkoutAt(repo, n).then((c) => c.dir)

/**
 * Remove the PR's worktree, what was built in it (ignored files) and its ref; its guide, ticks and notes stay.
 * Never with work in it: git keeps a worktree with changes or new files, and a running test keeps its own.
 */
export const cleanup = (repo: string, n: number) => serial(async () => {
  const p = await projectFor(repo)
  if (!p) throw new Error(t('Open {repo} as a project first.', { repo }))
  const dir = await treeDir(p, repo, n)
  if (busyIn(dir)) throw new Error(BUSY())
  // ponytail: a ref already gone (merged PR) reads as "not contained", so that checkout stays too
  if (existsSync(dir) && await gitIn(dir, 'merge-base', '--is-ancestor', 'HEAD', prRef(n)).then(() => false, () => true))
    throw new Error(t('The checkout has commits the PR lacks, so it stays. Push or move them first: {dir}', { dir }))
  if (existsSync(dir)) await gitIn(p.path, 'worktree', 'remove', pathFor(p.path, dir)).catch(() => {
    throw new Error(t('The checkout has changes or new files, so it stays. Commit, move or delete them first: {dir}', { dir }))
  })
  await gitIn(p.path, 'update-ref', '-d', prRef(n)).catch(() => {})
})

let swept = 0
/**
 * Remove the checkouts of PRs merged or closed since, at most once an hour: each holds a whole build (node_modules...).
 * cleanup keeps any with work or an agent in it; a -work folder is the user's and stays.
 */
export async function sweep() {
  if (Date.now() - swept < 3_600_000) return
  swept = Date.now()
  const dirs = (d: string) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [])
  const root = reviewsDir()
  for (const o of dirs(root)) for (const r of dirs(join(root, o))) for (const d of dirs(join(root, o, r))) {
    const n = Number(/^pr-(\d+)$/.exec(d)?.[1])
    if (n) await gh('pr', 'view', String(n), '--repo', `${o}/${r}`, '--json', 'state').then((s) => (JSON.parse(s).state === 'OPEN' ? undefined : cleanup(`${o}/${r}`, n))).catch(() => {})
  }
}

export async function reveal(repo: string, n: number) {
  const p = await projectFor(repo)
  const dir = await treeDir(p, repo, n)
  void desktop.openPath(existsSync(dir) ? dir : (p?.path ?? (existsSync(dirname(base(repo, n))) ? dirname(base(repo, n)) : reviewsDir())))
}

/* ---------- the guide: one read-only turn on the picked agent ---------- */

/** What the guide and the test chat are written in: the repo's own, else Review's pref, else the app's language. */
const reviewLang = (repo: string) => { const l = getRepoLang(repo) ?? getPrefs().reviewLang; return LANGS[l && l !== 'app' ? l : getLang()] }

/** The PR, its files, and where its diff and checkout are: what a guide's and a review's agent both start from. */
function prContext(d: PrDetail, diffFile: string, cwd: string) {
  const files = d.files.slice(0, 200).map((f) => `- ${f.path} (+${f.additions} -${f.deletions})`)
  if (d.files.length > 200) files.push(`- and ${d.files.length - 200} more`)
  return [
    `The PR: ${d.repo} #${d.number} "${d.title}" by ${d.author}, ${d.head} into ${d.base}, +${d.additions} -${d.deletions} in ${d.files.length} files.`,
    'Its description:',
    d.body.trim() || '(none)',
    '',
    'Files changed:',
    ...files,
    '',
    `The full diff is in ${pathFor(cwd, diffFile)}: read it with Read, in parts if it's long. You're in the PR's checkout (${pathFor(cwd, cwd)}): read any file there for context with Read, Glob and Grep. Change nothing. Shell commands and tools outside the user's allowlist are declined here and nobody is asked, so read files directly instead. A declined call is not a reason to stop.`,
  ]
}
/** Where what people already said on the PR is, and how to use it: `where` says what a point still standing becomes. */
const talkLines = (cwd: string, talkFile: string | undefined, where: string) => talkFile
  ? ['', `What people and bots (Codex, Copilot, other agents) already said on the PR is in ${pathFor(cwd, talkFile)}: its conversation, review summaries and line threads, outdated ones too. Read it before the code and treat it as leads, not truth: confirm each point in the code at this commit. ${where}; one the code now fixes, or the author answered convincingly, stays out. Don't raise the same thing twice.`]
  : []

/** Where the PR's context is (a ticket, meetings and their tasks, sessions on its branch, known vulnerabilities), or that there's none. */
const ctxLines = (cwd: string, ctxFile: string | undefined) => ctxFile
  ? ['', `What the PR is about besides its code is in ${pathFor(cwd, ctxFile)}: the Jira or Linear issue it names, meetings about it and the tasks they left, the agent sessions on its branch, and known vulnerabilities in its packages, each under an id in brackets. Read it before the diff. What it asks weighs more than the description; cite a source by its id.`]
  : ['', 'No ticket, meeting or session is linked to this PR: take what it was asked to do from its title, description and what people said on it.']
const CTX = '"ctx": where it comes from, [{"source": "<a source id from the context, like jira:BILL-212, or pr for the PR\'s own title, description and comments, or a vulnerability\'s URL>", "where": "the part of it, like acceptance criterion 3, a decision at 14:32, turn 7, @ana\'s comment", "quote": "its words, up to 30"}]'

export function guidePrompt(d: PrDetail, diffFile: string, cwd: string, custom: string[] = [], talkFile?: string, learned: ReviewLesson[] = [], ctxFile?: string) {
  const rules = learned.filter(isRule)
  return [
    `You're writing a review guide for a GitHub pull request in the app "those guys". A reviewer reads it before the diff: what it was asked to do and how far it gets, what changed, in what order to read it, what to confirm by looking, and how to test it.`,
    '',
    ...prContext(d, diffFile, cwd),
    ...talkLines(cwd, talkFile, 'A problem raised there that the code still has goes in the guide as a check, saying who raised it, like "Raised by @ana and still there:"'),
    ...ctxLines(cwd, ctxFile),
    '',
    'Write:',
    '- "purpose": the PR\'s intent in one plain sentence of up to 25 words: what it was asked to do, from the context, its title, description and what people said on it, the way you\'d tell a teammate what it\'s for, like "Let people share links and files from other apps straight into a thread." No code.',
    '- "overview": 2 to 4 sentences in plain words: what the PR does and why, as the diff shows it, not as the description promises.',
    '- "steps": 3 to 8 steps in the order a reviewer should read, from where the change starts to its leaves. Each has "title" (up to 8 plain words), "text" (two short paragraphs as two strings, 1 to 3 sentences each, written for a person: what this part now does for the product or the system, then why it deserves a careful look. Plain words a non-author reads at a glance, like "iOS builds now create a signed share extension with its own access to the app group. A release names a provisioning profile for each signed bundle." No code: no backticks, function or variable names, file names, paths, flags, line numbers or diff sizes, and nothing about whitespace or formatting; the code sits next to it in the checks), "files" (changed paths it covers, exactly as listed above; every changed file belongs to a step) and "checks": the critical sections a person has to read and confirm themselves, as many as the step really has (one is fine, ten if there are ten), none for routine code. Each has a "title" (2 to 5 words naming it, like "Lock released on error"), a "claim" (one or two sentences that start with what to do: Confirm, Open, Compare, Search; then where to look, what they find when it\'s right and what breaks when it isn\'t, like "Confirm `unlock()` runs in the `finally` of `save()`: an early return there leaves the file locked for the next write"), its "file", the "line" the section starts at in the new version of the file (a changed line, or an unchanged one the change depends on) and "end", its last line: just the lines that matter, up to 15 (leave "end" out for one line). Next to the step the reviewer sees only these sections, not the whole diff. Not advice: a thing to do and what to see. Put what looks wrong or risky in the checks.',
    '  When what to look at lives outside this checkout (another repo, a module or package at a version, a tag or release, an API\'s docs, an issue), link straight to it in markdown in the claim or the text, like "Open [acme/lb@v1.1.0](https://github.com/acme/lb/tree/v1.1.0) and confirm its `path_matchers` take `route_rules`". Build links only from names the code, diff and description give; never a guessed URL.',
    '  Review the code as well: when a section has a bug the PR brings in (a crash, wrong result, data loss, a race, a security hole, a case it breaks), make it a check with "priority": 0 (P0: breaks for everyone, loses data or opens a hole), 1 (P1: breaks a real case, fix before merging), 2 (P2: an edge case or a smaller bug) or 3 (P3: minor). Its "title" names the fix in up to 10 words, like "Avoid assigning the purchase ID twice in one niche"; its "claim" says when it goes wrong (the inputs or order that trigger it), what happens then and how to fix it, like "When one invoice has two products from the same niche, both get `command.purchase_id` and the unique `ix_purchase_id_niche` index fails the commit. Assign it only when `purchase_niche_ids` doesn\'t have the niche yet." Only problems you can show from the code, each once; not style, naming or taste. No "priority" on the other checks; none at all when you find no bugs.',
    `  When a check or an issue comes from the context or from what people said (a ticket's criterion, a meeting's decision, a session's turn, a reviewer's comment, a vulnerability's page), add ${CTX}. Left out otherwise.`,
    '- In a step that changes what a person sees (a component, page, styles, an email, a CLI\'s output), "preview": one self-contained HTML document that shows the changed UI as the PR leaves it, so the reviewer sees it before running anything. Use the real text and layout, read from the code and its styles, colored only with these CSS variables, already set, which follow the reader\'s dark or light theme: --bg (page), --pane (cards), --raised, --text, --muted, --line, --accent, --ok, --warn, --err; and put the states the step touches side by side (empty, loading, error; before and after when it changes an existing look), each labelled. Inline CSS only: scripts don\'t run and nothing outside the document loads. It\'s a still picture the reader zooms and pans in the app, so draw no zoom buttons or other controls. Only the system-ui and ui-monospace fonts exist there, so name no other. Put text in HTML elements laid out with flex or grid, so it wraps and its box grows with it; use SVG for lines and arrows only, never for text longer than a few words, and keep labels clear of the boxes. Leave "preview" out on steps with nothing to see.',
    '- "highlight": one self-contained HTML document showing the single most valuable thing the PR changes, so a reviewer gets it at a glance. When it changes what people see, a mock-up of that screen as the PR leaves it (before and after side by side when it changes an existing look), with the real text and layout. Otherwise a diagram of the new behavior in inline SVG or CSS boxes and arrows (what triggers what, where data goes, which states it moves through), labelled in plain words, with what the PR adds or changes marked. It shows in a box about 900 by 460 pixels: one view, no scrolling. Inline CSS only: scripts don\'t run and nothing outside the document loads. It\'s a still picture the reader zooms and pans in the app, so draw no zoom buttons or other controls. Only the system-ui and ui-monospace fonts exist there, so name no other. Put text in HTML elements laid out with flex or grid, so it wraps and its box grows with it; use SVG for lines and arrows only, never for text longer than a few words, and keep labels clear of the boxes. Color everything, a mock-up too, only with these CSS variables, already set, which follow the reader\'s dark or light theme: --bg (page), --pane (cards), --raised, --text, --muted, --line, --accent, --ok (added or good), --warn (changed), --err.',
    '- "tests": "run" (the commands that start it, from the repo\'s own scripts, if it runs), "manual" (3 to 8 one-sentence steps a person follows to check the PR by hand: what to do and what to expect) and "agent" (one paragraph for a coding agent working alone in this checkout: how to build and run it, what to exercise, what to report).',
    `- "asks": each thing the PR was asked to do, one per item, the most important first, up to 12: from the context (a ticket's acceptance criteria and description, a meeting's decisions and the tasks it left, what the person asked in the session), then the description, the title and what people said on it. Each has "text" (up to 12 plain words, like "Refund each product on its own"), "state" ("done": the diff does it; "partial": part of it; "missing": it isn't there; "unsure": you can't tell from the code), the "file" and "line" where it's done or belongs when you can name one, and ${CTX}. One not "done" has "why": one sentence on what makes it so, naming what's unclear or left out, like "The ticket asks to refund each product but doesn't say if bundles count". One "unsure" also has "question": what to ask the PR's author to settle it, one sentence, like "Should a bundle be refunded per product too?".`,
    `- "extra": behaviour the diff changes that no ask covers (not refactors, renames, formatting or tests), an assumption the author made, like "Webhook retry backoff 30 s to 5 s": "text" (up to 12 words), "why" (one sentence on what it assumes and that nothing asked for it, like "Assumes a shorter backoff is fine; the ticket says nothing about retries"), "question" (what to ask the author about it, one sentence, like "Was the 5 s backoff agreed with the payments team?"), "file", "line", and "ctx" when the context shows where it came from, like a session's turn. None is fine.`,
    '- "slop": agent leftovers and code that doesn\'t fit: a helper that already exists in the repo (search for it before saying so, and name it), dead code, an abstraction nobody asked for, code that ignores the patterns of the files around it (another library, naming, structure), a description or comment padded with filler or listing changes the diff doesn\'t make. Each has "text" (up to 14 words), "file" and "line". Debug prints and TODOs are found without you: leave them out. None is fine.',
    `- "security": security holes the PR brings in that you can show from the code: injection, an auth or permission check skipped, a secret exposed, unsafe deserialization, a known-vulnerable package from the context that this code calls into. Look harder at auth, payments, infrastructure and workflow files. Each has "text" (up to 14 words), "severity" ("critical", "high", "medium" or "low"), "file", "line" and ${CTX}. None is fine.`,
    '',
    ...(custom.length ? ["The reviewer's custom instructions for this guide. Follow them where they don't change the reply's format:", ...custom.map((x) => `- ${x.replace(/\s*\n\s*/g, ' ')}`), ''] : []),
    ...(rules.length ? ["The reviewer's rules: issues and scorecard items they dismissed before, with their reason. Raise no issue (a check with a priority), ask, extra or slop that a rule's reason rules out, however it's worded or wherever it is:", ...rules.map((l) => `- They dismissed "${flat(l.title, 120)}" (${flat(l.body, 200)}). Their reason: ${flat(l.why!, 600)}`), ''] : []),
    `Write all of the guide's text (purpose, overview, titles, paragraphs, checks, previews, highlight, tests, asks, extra, slop, security) in ${reviewLang(d.repo)}, though these instructions are in English. JSON keys, code, names, paths, commands and quotes stay as they are.`,
    '',
    'Reply with one JSON code block and nothing else:',
    '```json',
    '{"purpose": "...", "overview": "...", "steps": [{"title": "...", "text": ["...", "..."], "files": ["src/a.ts"], "checks": [{"title": "...", "claim": "...", "file": "src/a.ts", "line": 42, "end": 47}, {"title": "...", "claim": "...", "file": "src/a.ts", "line": 60, "priority": 1, "ctx": [{"source": "jira:BILL-212", "where": "acceptance criterion 3", "quote": "..."}]}]}], "highlight": "<!doctype html>...", "tests": {"run": ["npm install", "npm run dev"], "manual": ["..."], "agent": "..."}, "asks": [{"text": "...", "state": "missing", "why": "...", "file": "src/b.ts", "line": 12, "ctx": [{"source": "jira:BILL-212", "where": "acceptance criterion 3", "quote": "..."}]}], "extra": [{"text": "...", "why": "...", "question": "...", "file": "src/c.ts", "line": 8}], "slop": [{"text": "...", "file": "src/a.ts", "line": 70}], "security": [{"text": "...", "severity": "high", "file": "src/d.ts", "line": 5, "ctx": [{"source": "https://osv.dev/vulnerability/GHSA-..."}]}]}',
    '```',
  ].join('\n')
}

/** Where the first whole object or array in `s` ends, or -1: strings and escapes are skipped, so a brace inside text is not one. */
function valueEnd(s: string): number {
  let depth = 0
  let inString = false
  let started = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{' || c === '[') (depth++, (started = true))
    else if ((c === '}' || c === ']') && started && --depth === 0) return i + 1
  }
  return -1
}
/** JSON, ignoring what follows a whole value: the stray closing brace a long reply ends with. Found by scanning, not by an
 * engine's error text (V8 says "after JSON at position N", JavaScriptCore does not). */
function lenient(s: string) {
  try {
    return JSON.parse(s)
  } catch (err) {
    const end = valueEnd(s)
    if (end < 0 || end >= s.trimEnd().length) throw err // nothing follows a whole value: it is just wrong
    return JSON.parse(s.slice(0, end))
  }
}
const why = (err: unknown) => (err instanceof Error ? err.message.split('\n')[0] : String(err))
/** The last JSON block in the agent's reply, checked; the error carries the reply when it isn't a guide. */
export function parseGuide(reply: string, headSha: string): ReviewGuide {
  const blocks = [...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)]
  const raw = blocks.at(-1)?.[1] ?? reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)
  try {
    const g = lenient(raw)
    if (g?.agent !== undefined && g.tests && g.tests.agent === undefined) g.tests.agent = g.agent // "agent" closed out of "tests", as agents keep writing it
    return { headSha, ...ReviewGuideSchema.parse(g) }
  } catch (err) {
    const cause = err instanceof z.ZodError ? z.prettifyError(err).replace(/\s*\n\s*/g, ' ') : why(err) // which field, not "["
    throw new Error(`${t("The agent's reply wasn't a review guide ({error}):", { error: cause })}\n\n${reply.trim().slice(0, 1500)}`, { cause })
  }
}

/**
 * What a guide's or a review's agent reads: the PR at the commit checked out, its diff, talk and context beside it, and the
 * instructions; sources: the context it was given (on ones), facts: what main found itself (a guide's only).
 */
type Reading = { d: PrDetail; cwd: string; diffFile: string; talkFile?: string; ctxFile?: string; custom: string[]; sources: ContextSource[]; facts?: PrFacts }
/**
 * Check the PR out, then one read-only turn on the picked agent there; it may read anything but change nothing, and
 * whatever it asks for is declined. `start` runs once it's checked out, `text` on the reply so far as it comes.
 * A reply `parse` throws on with a cause (a slip in a long JSON: a stray brace, a field in the wrong object) gets one
 * more turn in the same session to fix it.
 */
function reviewAccount(accountId: string) {
  const account = getAccount(accountId)
  if (!account) throw new Error(t('That agent account is gone. Pick another.'))
  if (account.provider === 'antigravity') throw new Error(t("Antigravity isn't available in Review. Pick another agent."))
  return account
}

async function readPr<T>(repo: string, n: number, model: ModelChoice, note: string | undefined, o: {
  prompt: (x: Reading) => string; parse: (reply: string, x: Reading) => T; fix: (cause: unknown) => string; start?: (x: Reading) => void; text?: (reply: string, x: Reading) => void; facts?: boolean
}): Promise<{ out: T; x: Reading }> {
  const account = reviewAccount(model.accountId)
  // the checkout, the diff and the reply all at one commit: a push in between checks out again
  let at = await checkoutAt(repo, n)
  let d = await snapshot(repo, n)
  for (let i = 0; d.headSha !== at.sha; i++) {
    if (i === 2) throw new Error(t('The PR keeps changing. Try again in a minute.'))
    at = await checkoutAt(repo, n)
    d = await snapshot(repo, n)
  }
  const cwd = at.dir
  const diffFile = base(repo, n) + '.diff'
  const said = await discussion(repo, n).catch(() => '') // a reply without them beats none
  const talkFile = said ? base(repo, n) + '.comments.md' : undefined
  if (talkFile) writeFileSync(talkFile, said + '\n')
  const custom = [...getInstructions(repo).filter((x) => x.on).map((x) => x.text), ...(note?.trim() ? [note.trim()] : [])]
  // its ticket, meetings, tasks and sessions, and (for a guide) what's found with no agent; any of it failing reads without it
  const read = await gather(d, await projectFor(repo), getState(repo, n).ctxOff).catch((err) => (log('prs', `context ${repo}#${n}: ${err?.message ?? err}`), [] as Read[]))
  const found = o.facts ? await facts(d, d.diff, cwd).catch((err) => (log('prs', `facts ${repo}#${n}: ${err?.message ?? err}`), undefined)) : undefined
  const md = contextMarkdown(read, found)
  const ctxFile = md ? base(repo, n) + '.context.md' : undefined
  if (ctxFile) writeFileSync(ctxFile, md)
  else rmSync(base(repo, n) + '.context.md', { force: true })
  const sources = read.filter((r) => r.on).map(({ text: _, ...r }) => r)
  const x: Reading = { d, cwd, diffFile, talkFile, ctxFile, custom, sources, ...(found ? { facts: found } : {}) }
  o.start?.(x)
  const signal = AbortSignal.timeout(15 * 60_000)
  let reply = ''
  let failed = ''
  let session = ''
  const opts: RunOptions = {
    account,
    model: resolveModel(account, model.model).model,
    effort: model.effort,
    fast: codexFast(account, model.model),
    mode: 'review',
    cwd,
    untrusted: true,
    dirs: [dirname(diffFile)], // the diff, beside the checkout
    prompt: o.prompt(x),
    signal,
    emit: (e) => {
      if (e.t === 'text') (reply += e.text + '\n'), o.text?.(reply, x)
      if (e.t === 'error') failed = e.text
    },
    onSession: (id) => (session = id),
    onRateLimit: () => {},
    askPermission: async () => 'deny',
    askQuestions: async () => null,
    askPlan: async () => ({ feedback: 'No plan needed. Reply as asked.' }),
  }
  const run = async (r: RunOptions) => {
    reply = ''
    reading.add(cwd)
    await runAgent(r).finally(() => reading.delete(cwd))
    if (!reply.trim()) throw new Error(failed || (signal.aborted ? t('The agent took too long.') : t('The agent sent no reply.')))
    return o.parse(reply, x)
  }
  const out = await run(opts).catch((err: Error) => {
    if (!err.cause || !session || signal.aborted) throw err // only a reply that didn't parse
    return run({ ...opts, resume: session, prompt: o.fix(err.cause) })
  })
  return { out, x }
}

/** Writes the guide; a rewrite starts the step, spot-check and test ticks over; file ticks and notes stay. ponytail: the reply is parsed from a fenced JSON block, like the workflow builder. */
export async function buildGuide(repo: string, n: number, model: ModelChoice, note?: string): Promise<ReviewGuide> {
  const k = key(repo, n)
  if (writing.has(k) || reviewing.has(k)) throw new Error(t('An agent is already reading this PR.'))
  writing.add(k)
  changed()
  try {
    const { out, x } = await readPr(repo, n, model, note, {
      prompt: (x) => guidePrompt(x.d, x.diffFile, x.cwd, x.custom, x.talkFile, learned(repo), x.ctxFile),
      parse: (reply, x) => parseGuide(reply, x.d.headSha),
      fix: (cause) => `Your JSON isn't a valid guide: ${cause}. Reply with the whole guide again as one corrected JSON code block and nothing else.`,
      facts: true,
    })
    const s = getState(repo, n)
    const was = s.guide?.facts && { total: scorecard(s.guide, openIssues(s.guide, s.dropped)).total, sha: s.guide.headSha } // the last guide's score, for the delta
    const guide: ReviewGuide = { ...out, sources: x.sources, ...(x.facts ? { facts: x.facts } : {}), ...(was ? { prev: was } : {}) }
    putState(repo, n, { ...s, guide, done: Object.fromEntries(Object.entries(s.done).filter(([k]) => k.startsWith('f:'))) })
    return guide
  } finally {
    writing.delete(k)
    changed()
  }
}

/* ---------- the PR's context, and its scorecard as an image ---------- */

/** What the next guide or review of the PR reads besides its diff, and what's left out; found again every 5 minutes. */
export async function getContext(repo: string, n: number): Promise<ContextSource[]> {
  const d = await getPr(repo, n)
  return (await gather(d, await projectFor(repo), getState(repo, n).ctxOff)).map(({ text: _, ...x }) => x)
}
/** The sources (ContextSource.id) left out of the PR's next guides and reviews. */
export const setContextOff = (repo: string, n: number, off: string[]) => void putState(repo, n, { ...getState(repo, n), ctxOff: [...new Set(off)] })
/** The scorecard drawn by Review, on the clipboard and beside the review (Show opens it there). */
export function copyScorecard(repo: string, n: number, png: Uint8Array) {
  const f = base(repo, n) + '.scorecard.png'
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, png)
  clipboard.image(Buffer.from(png))
}
export const showScorecard = (repo: string, n: number) => void desktop.openPath(base(repo, n) + '.scorecard.png')
/** What's not connected that would give a review more to read: no Jira or Linear, no meeting recorded. */
export const reviewSourcesMissing = () => missingSources()

/* ---------- the agent's review: line comments for yours ---------- */

export function reviewPrompt(d: PrDetail, diffFile: string, cwd: string, custom: string[] = [], talkFile?: string, skip: string[] = [], learned: ReviewLesson[] = [], ctxFile?: string) {
  const rules = learned.filter(isRule)
  return [
    `You're reviewing a GitHub pull request in the app "those guys", like a careful teammate leaving line comments on it. The reviewer sees each comment on its line of the diff and keeps, edits or drops it before anything goes to GitHub.`,
    '',
    ...prContext(d, diffFile, cwd),
    ...talkLines(cwd, talkFile, 'A problem raised there that the code still has gets a comment, saying who raised it, like "Raised by @ana and still there:"'),
    ...ctxLines(cwd, ctxFile),
    '',
    'Comment on what a good reviewer would raise: what the PR was asked to do (by the context, its description or title) and doesn\'t do, bugs the PR brings in (a crash, a wrong result, data loss, a race, a security hole, a case it breaks), risky changes, a case the change creates that nothing handles or tests, and what the custom instructions below ask for. Only what you can show from the code at this commit, each once. Not style, naming or taste unless the instructions ask for it; no praise, no summary. No comment at all is fine when the PR is sound.',
    ...(custom.length ? ['', "The reviewer's custom instructions. Comment wherever the PR goes against one:", ...custom.map((c, i) => `${i + 1}. ${c.replace(/\s*\n\s*/g, ' ')}`)] : []),
    ...(rules.length ? [
      '', "The reviewer's rules: comments of yours they dismissed, with their reason. They outweigh your own judgement: leave out anything a rule's reason rules out, however it's worded or wherever it is.",
      ...rules.map((l, i) => `R${i + 1}. ${l.firm ? 'Firm, never raise this, no exception: ' : ''}${l.rule ? `${l.rule} From: ` : ''}they dismissed "${flat(l.title, 120)}" (${flat(l.body, 200)}). Their reason: ${flat(l.why!, 600)}`),
      `Only when the code here makes it a real bug the reason doesn't cover may you go against a rule that isn't firm, once: start the body with "You said <their reason, in short>, but I'm raising it because <what breaks>", and add "against": <the rule's number, like 2> to its JSON.`,
    ] : []),
    ...(skip.length ? ['', 'Already raised in an earlier review (the reviewer kept or dropped them), so leave these out:', ...skip.map((k) => `- ${k}`)] : []),
    '',
    'Each time you confirm a problem, write it right away as its own JSON code block, then keep reading: the reviewer sees each one as it comes.',
    '```json',
    '{"file": "src/a.ts", "line": 42, "priority": 1, "title": "...", "body": "..."}',
    '```',
    '- "file": a changed path exactly as listed above.',
    '- "line": the line in the new version of the file the comment is about, one the diff shows (an added line, or an unchanged one inside a hunk). For a removed line, the nearest line the diff shows on the new side.',
    ...(rules.length ? ['- "against": only on a comment that goes against one of the reviewer\'s rules, its number.'] : []),
    '- "priority": for a bug, 0 (breaks for everyone, loses data or opens a hole), 1 (breaks a real case, fix before merging), 2 (an edge case or a smaller bug) or 3 (minor). Left out for the rest.',
    '- "title": up to 10 words naming the fix, like "Stop retrying after 8 attempts".',
    '- "body": the comment as you\'d post it on GitHub, in markdown, 1 to 4 sentences: when it goes wrong (the inputs or order that trigger it), what happens then and how to fix it. Inline `code` in backticks, no code blocks.',
    `- ${CTX}: when the comment comes from the context or from what people said. Left out otherwise. It stays in the app: never mention sessions or meetings in the body.`,
    `Write titles and bodies in ${reviewLang(d.repo)}, though these instructions are in English. Keys, code, names and paths stay as they are.`,
    '',
    'Outside the blocks write nothing but, at the very end, one line like "Done: 3 comments."',
  ].join('\n')
}

/** Every comment in the agent's reply so far, each a JSON block (an array of them too); a slip skips that one. */
export function parseSuggestions(reply: string): Suggestion[] {
  const out = new Map<string, Suggestion>()
  for (const [, raw] of reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)) {
    let v: unknown
    try {
      v = lenient(raw)
    } catch {
      continue
    }
    for (const c of Array.isArray(v) ? v : [v]) {
      const r = SuggestionSchema.safeParse(c)
      if (!r.success) continue
      const { file, priority, ...rest } = r.data
      const s: Suggestion = { path: file, ...rest, ...(priority !== undefined ? { priority } : {}) }
      if (!out.has(suggestionKey(s))) out.set(suggestionKey(s), s)
    }
  }
  return [...out.values()]
}

/** Each comment's `against` from the rule's number in the prompt to its `at`; one against a firm rule is left out. */
export function againstRules(list: Suggestion[], rules: ReviewLesson[]): Suggestion[] {
  return list.flatMap(({ against, ...c }) => {
    const r = against === undefined ? undefined : rules[against - 1]
    return r?.firm ? [] : [r ? { ...c, against: r.at } : c]
  })
}

/**
 * The picked agent reviews the PR and its comments land in the state as suggestions while it reads (Review polls
 * it), replacing the last review's; none it raised before and the user accepted or dismissed. How many it found.
 */
export async function buildReview(repo: string, n: number, model: ModelChoice, note?: string): Promise<number> {
  const k = key(repo, n)
  if (writing.has(k) || reviewing.has(k)) throw new Error(t('An agent is already reading this PR.'))
  reviewing.add(k)
  changed()
  let seen = 0
  const mem = learned(repo)
  const rules = mem.filter(isRule)
  /** The found ones the user hasn't accepted or dismissed meanwhile, as the review of x's commit. */
  const put = (list: Suggestion[], x: Reading) => {
    const s = getState(repo, n)
    const dropped = new Set(s.dropped)
    putState(repo, n, { ...s, suggested: { sha: x.d.headSha, at: Date.now(), model, list: againstRules(list, rules).filter((c) => !dropped.has(suggestionKey(c))), sources: x.sources } })
    return list.length
  }
  try {
    const { out } = await readPr(repo, n, model, note, {
      prompt: (x) => reviewPrompt(x.d, x.diffFile, x.cwd, x.custom, x.talkFile, getState(repo, n).dropped, mem, x.ctxFile),
      start: (x) => put([], x),
      text: (reply, x) => {
        const list = parseSuggestions(reply)
        if (list.length > seen) seen = put(list, x)
      },
      parse: (reply, x) => put(parseSuggestions(reply), x),
      fix: () => '',
    })
    return out
  } finally {
    reviewing.delete(k)
    changed()
  }
}

/* ---------- testing it: a chat in the checkout ---------- */

/** together: the user says what to check, the agent does it; alone: it runs the plan and reports. Both keep evidence. */
/** What the guide learned of the PR, so the test starts from the review: its intent, what changes where, and the bugs it suspects (not the dismissed ones). */
function guideContext(g: ReviewGuide, dropped: string[], together: boolean) {
  const out = new Set(dropped)
  const bugs = g.steps.flatMap((s) => s.checks).filter((c) => c.priority !== undefined && !out.has(suggestionKey({ path: c.file, title: c.title ?? '' })))
  return [
    '', 'From the review guide the user read:', ...(g.purpose ? [`Intent: ${g.purpose}`] : []), g.overview,
    '', 'What it changes:', ...g.steps.map((s) => `- ${s.title}${s.files.length ? ` (${s.files.join(', ')})` : ''}`),
    ...(bugs.length ? ['', together ? 'Bugs the guide suspects, for reference:' : 'Bugs the guide suspects; check whether they happen:', ...bugs.map((c) => `- P${c.priority} ${c.title ?? ''}: ${c.claim} (${c.file}${c.line ? `:${c.line}` : ''})`)] : []),
  ]
}

/** The hand steps (1-based) a test report says passed: its last line, exactly "PASSED: 1, 3"; anything else ticks nothing. */
export function passedSteps(report: string, count: number): number[] {
  const last = report.trim().split('\n').at(-1) ?? ''
  const m = last.match(/^\W*PASSED:\W*((?:\d+\s*,\s*)*\d+)\W*$/)
  return [...new Set(m?.[1].split(',').map(Number) ?? [])].filter((i) => i >= 1 && i <= count)
}

/** A test chat's turn ended: the hand steps its report says passed get ticked in the plan, so nobody tests them again. */
export function testEnded(id: string) {
  try {
    const pr = allChats().find((m) => m.id === id)?.pr
    if (!pr) return
    const s = getState(pr.repo, pr.number)
    // only an agent testing alone, on the plan it was given, and from this turn's reply
    if (s.testChatId !== id || !s.testSteps || JSON.stringify(s.testSteps) !== JSON.stringify(s.guide?.tests.manual)) return
    const log = logOf(id)
    const report = log.slice(log.findLastIndex((e) => e.t === 'user') + 1).findLast((e) => e.t === 'text')
    const passed = report?.t === 'text' ? passedSteps(report.text, s.testSteps.length) : []
    if (passed.length) mark(pr.repo, pr.number, { done: Object.fromEntries(passed.map((i) => [`t${i - 1}`, true])) })
  } catch (e) {
    log('prs:testEnded', String((e as Error)?.message ?? e))
  }
}

export function testPrompt(d: PrDetail, g: ReviewGuide | undefined, mode: TestMode, dropped: string[] = []) {
  const lang = `Write to the user in ${reviewLang(d.repo)}.`
  const evidence = `Keep evidence in the Artifacts folder under pr-${d.number}-test/: a screenshot of what you saw (screencapture on macOS, or a headless browser for a web page) and the log or command output that proves a result, each named after its check, like 01-sign-in.png and 01-sign-in.log.`
  const mock = "If a check needs a backend or API response you can't get here (a service that's down, needs credentials, or data in a shape you need, like several plans of different lengths), mocking that response is fine, in the app's network layer or with the browser's request interception, never in the PR's code. Ask the user before mocking, saying what you'd mock and why, and mark which checks ran on mocked data."
  const manual = g?.tests.manual.map((m, i) => `${i + 1}. ${m}`) ?? []
  const ctx = g ? guideContext(g, dropped, mode === 'together') : []
  if (mode === 'together') return [
    `Test PR #${d.number} "${d.title}" (${d.repo}) together with the user, in this folder, its checkout (${d.head} into ${d.base}).`,
    '',
    "First get it ready to try: install and build it, start it if it runs, and say how to reach it. Then wait for the user: they say what to check, you do it and say plainly whether it passed. " + evidence + ' ' + mock + " Don't change the PR's code. " + lang,
    ...ctx,
    ...(manual.length ? ['', 'Their test plan, for reference:', ...manual] : []),
  ].join('\n')
  return [
    `Test PR #${d.number} "${d.title}" (${d.repo}) in this folder, its checkout (${d.head} into ${d.base}).`,
    '',
    ...(g
      ? [g.tests.agent, ...(g.tests.run?.length ? ['', 'To run it:', ...g.tests.run.map((c) => `  ${c}`)] : []), '', 'Steps a person would check by hand:', ...manual]
      : ['Work out how to build and run it from the repo (README, package.json, Makefile...), then exercise what the PR changes. Its description:', d.body.trim() || '(none)']),
    ...ctx,
    '',
    `Build and run it here and use it the way a user would. ${evidence} ${mock}`,
    "End with a table of each check: passed, failed or couldn't check, and its evidence files. Then what failed with how to reproduce, and what the PR promises that you couldn't check. Don't change the PR's code. " + lang,
    // read by testEnded: the steps that passed get ticked in the plan
    ...(manual.length ? ['Then, as the very last line, the numbers of the steps a person would check by hand that passed for sure, in English like this: PASSED: 1, 3 (or PASSED: none).'] : []),
  ].join('\n')
}

/** A chat in the PR's checkout (out of the Sessions sidebar) that builds, runs and tests it; returns its id. */
export async function testChat(repo: string, n: number, model: ModelChoice, mode: TestMode = 'alone'): Promise<string> {
  const account = reviewAccount(model.accountId)
  const p = await projectFor(repo)
  if (!p) throw new Error(t('Open {repo} as a project first.', { repo }))
  if (busyIn(getPrefs().reviewCheckout === 'branch' ? p.path : await treeDir(p, repo, n), p)) throw new Error(t('The last test chat is still working. Stop it or let it finish first.'))
  const cwd = await checkout(repo, n)
  const d = await getPr(repo, n)
  const s = getState(repo, n)
  const meta = createChat(p.id, { ...model, model: resolveModel(account, model.model).model }, 'auto', { title: `Test · PR #${n}`, cwd, pr: { repo, number: n } })
  putState(repo, n, { ...s, testChatId: meta.id, testSteps: mode === 'alone' && s.guide?.tests.manual.length ? s.guide.tests.manual : undefined })
  sendSafe(meta.id, testPrompt(d, s.guide, mode, s.dropped))
  return meta.id
}

/**
 * A chat for the user's questions about the PR (Review's Ask), read only, in the project's sessions (the quick chats when
 * the repo isn't open here). It works in the PR's checkout, made now unless that means switching the project's branch,
 * with the PR's description (pr-N.md), diff and guide beside it; see chats.askNote.
 */
export async function askChat(repo: string, n: number, model: ModelChoice): Promise<ChatMeta> {
  const account = reviewAccount(model.accountId)
  const p = await projectFor(repo)
  const d = await getPr(repo, n)
  const cwd = d.checkout ?? (p && getPrefs().reviewCheckout !== 'branch' ? await checkout(repo, n).catch(() => undefined) : undefined) // no checkout: it answers from the diff
  await getDiff(repo, n)
  writeFileSync(base(repo, n) + '.md', `# ${d.title}\n\n${repo} #${n} by ${d.author}, ${d.head} into ${d.base}, +${d.additions} -${d.deletions} in ${d.files.length} files.\n\n${d.body.trim() || '(no description)'}\n`)
  const dir = dirname(base(repo, n))
  const meta = createChat(p?.id ?? QUICK, { ...model, model: resolveModel(account, model.model).model }, 'review', { title: 'New chat', cwd: cwd ?? dir, dirs: [dir], ask: { repo, number: n } })
  const s = getState(repo, n)
  putState(repo, n, { ...s, asks: [...(s.asks ?? []), meta.id] })
  return meta
}

/**
 * Work on what the test found, in a worktree of its own on the PR's branch (~/those-guys/reviews/<repo>/pr-N-work),
 * so the user's folder and its changes stay as they are: a new chat there, the test chat's last word saved beside its
 * evidence as report.md, and its screenshots to attach from where they are.
 */
export const followUp = (repo: string, n: number): Promise<{ meta: ChatMeta; imgs: string[]; dir: string }> => serial(async () => {
  const p = await projectFor(repo)
  if (!p) throw new Error(t('Open {repo} as a project first.', { repo }))
  const test = allChats().find((m) => m.id === getState(repo, n).testChatId)
  if (!test) throw new Error(t('Test the PR first.'))
  reviewAccount(test.model.accountId)
  const cwd = (await treeDir(p, repo, n)) + '-work'
  // one there already is the user's work in progress: left as it is
  if (!existsSync(join(cwd, '.git'))) {
    await gitIn(p.path, 'fetch', '--quiet', await remoteOf(p, repo), `+refs/pull/${n}/head:${prRef(n)}`)
    await gitIn(p.path, 'worktree', 'prune') // one removed by hand
    await gitIn(p.path, 'worktree', 'add', '--quiet', '--detach', pathFor(p.path, cwd), prRef(n))
    await ghIn(cwd, 'pr', 'checkout', String(n), '--repo', repo) // its branch, pushing to the PR (a fork's too)
  }
  const ev = `pr-${n}-test`
  const dir = join(outDirMade(p.id), ev)
  mkdirSync(dir, { recursive: true })
  const report = logOf(test.id).findLast((e) => e.t === 'text')
  if (report?.t === 'text') writeFileSync(join(dir, 'report.md'), report.text)
  const imgs = readdirSync(dir).filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f)).map((f) => `${p.id}/out/${ev}/${f}`)
  const meta = createChat(p.id, test.model, 'auto', { title: `PR #${n}`, cwd, untrusted: true })
  return { meta, imgs, dir }
})

/* ---------- the review, sent to GitHub ---------- */

const EVENTS: Record<ReviewEvent, string> = { approve: 'APPROVE', 'request-changes': 'REQUEST_CHANGES', comment: 'COMMENT' }
const commit = (sha: string) => {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(t('Not a commit: {sha}', { sha }))
}
/**
 * The review, on the commit the user was shown (`sha`), so it never covers commits pushed after, with the line
 * comments drafted on that commit's diff. Those drafted on another commit of the PR (picked on its own, or an older
 * head) go first, each on its commit: a review pins one. Drafts on commits the PR lost are in the body the renderer
 * started from. An approval of a commit that's no longer the PR's head is refused: there's code in it nobody looked at.
 * gh pr review can't pin one.
 */
export async function submitReview(repo: string, n: number, event: ReviewEvent, body: string, sha: string) {
  const f = base(repo, n) + '.review.json'
  commit(sha)
  const all = getState(repo, n).drafts ?? []
  const drafts = all.filter((c) => c.sha === sha && !c.file)
  const { headRefOid: head, commits = [] } = JSON.parse(await gh('pr', 'view', String(n), '--repo', repo, '--json', 'headRefOid,commits'))
  const ours = new Set((commits as { oid: string }[]).map((c) => c.oid))
  const others = all.filter((x) => (x.sha !== sha || x.file) && ours.has(x.sha))
  if (event !== 'approve' && !body.trim() && !drafts.length && !others.length) throw new Error(t('Write what to change, or your comment, first.'))
  if (event === 'approve' && head !== sha) throw new Error(t('New commits came in after you opened this PR ({sha} is its head now). Reload it and look at them before approving.', { sha: String(head).slice(0, 7) }))
  for (const c of others) {
    await postComment(repo, n, c.sha, c)
    const same = (x: typeof c) => x.sha === c.sha && x.path === c.path && x.side === c.side && x.line === c.line && x.body === c.body
    putState(repo, n, { ...getState(repo, n), drafts: (getState(repo, n).drafts ?? []).filter((x) => !same(x)) }) // a retry doesn't post it twice
  }
  if (event === 'comment' && !body.trim() && !drafts.length) return void putState(repo, n, { ...getState(repo, n), drafts: [], questions: [], submitted: { at: Date.now(), event } }) // all went on their commits
  const comments = drafts.map(({ path, line, side, body, startLine }) => ({ path, line, side, body, ...(startLine && startLine < line ? { start_line: startLine, start_side: side } : {}) }))
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify({ commit_id: sha, event: EVENTS[event], ...(body.trim() ? { body: body.trim() } : {}), comments })) // an array of objects: too much for -f
  try {
    await gh('api', '--method', 'POST', `repos/${repo}/pulls/${n}/reviews`, '--input', f)
  } finally {
    rmSync(f, { force: true })
  }
  putState(repo, n, { ...getState(repo, n), drafts: [], questions: [], submitted: { at: Date.now(), event } })
}

/** A file of the PR as it is at `sha`, as text: the lines around a spot-check the diff doesn't show. */
export function fileAt(repo: string, n: number, sha: string, path: string): Promise<string> {
  base(repo, n)
  commit(sha)
  const parts = path.split('/')
  if (parts.some((x) => !x || x === '.' || x === '..')) throw new Error(t('Not a file in the PR: {path}', { path }))
  return ghRaw('api', '-H', 'Accept: application/vnd.github.raw', `repos/${repo}/contents/${parts.map(encodeURIComponent).join('/')}?ref=${sha}`)
}

/** One commit of the PR on its own, as a unified diff. ponytail: a commit too big for GitHub's diff (406) errors, rebuild from its files if that bites */
export function commitDiff(repo: string, n: number, sha: string): Promise<string> {
  base(repo, n)
  commit(sha)
  return ghRaw('api', '-H', 'Accept: application/vnd.github.diff', `repos/${repo}/commits/${sha}`)
}

/** One line comment, posted now outside a review, on the commit the user was shown. */
export async function postComment(repo: string, n: number, sha: string, c: LineComment) {
  base(repo, n)
  commit(sha)
  if (!c.body.trim()) throw new Error(t('Write the comment first.'))
  if (c.file) return void (await gh('api', '--method', 'POST', `repos/${repo}/pulls/${n}/comments`, '-f', `body=${c.body.trim()}`, '-f', `commit_id=${sha}`, '-f', `path=${c.path}`, '-f', 'subject_type=file')) // GitHub takes no line comment outside the diff, but takes one on the file
  await gh('api', '--method', 'POST', `repos/${repo}/pulls/${n}/comments`, '-f', `body=${c.body.trim()}`, '-f', `commit_id=${sha}`, '-f', `path=${c.path}`, '-F', `line=${c.line}`, '-f', `side=${c.side}`, ...(c.startLine && c.startLine < c.line ? ['-F', `start_line=${c.startLine}`, '-f', `start_side=${c.side}`] : []))
}
