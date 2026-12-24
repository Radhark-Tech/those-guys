// Loops: a workflow that doesn't stop after one turn. A run works on one thing (a ticket, or the loop's own prompt) in
// its own folder or worktree; after every turn its checks are judged by the cheapest model (and its command, if any),
// and until they're met it goes again with the reason. It pauses at its turn limit or its share of the plan (picking
// up by itself when the window resets), opens a draft PR when it's met, and tells you in the bell.
// The run's state lives on its chat (ChatMeta.loop); the loop's own (tickets seen, plan share, errors) in loops.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatMeta, GithubEvent, InboxItem, LoopRun, LoopSource, LoopState, ModelChoice, Task, ThenAction, Workflow } from '../shared/types'
import { notify as systemNotify } from '../sidecar/host'
import { getAccount, listAccounts } from './accounts'
import { resolveModel } from './agents/models'
import { oneTurn } from './agents/turn'
import { allChats, cheapOnce, createChat, cwdOfChat, getChat, getLimits, interrupt, isBusy, noteIn, refreshLimits, runsOf, send, sendMessage, sendSafe, showApp, titleOf, untrustedIn, update } from './chats'
import { addInbox, clearRun } from './inbox'
import { used } from './brain'
import { getPrefs } from './look'
import { log } from './log'
import { execIn } from './platform'
import { openDraftPr } from './ship'
import { channelName, noPing, person, postSlack, replyInThread, slackLink, slackMe, slackMessage, type SlackEvent } from './slack'
import { load, save } from './store'
import { trackerIssue, trackerIssues } from './tasks'
import { gh } from './sync'
import { home, listWorkflows, pathOfRemote, projectIdFor, releaseWorkflow, slug, UNATTENDED, workspaceOf } from './workflows'
import { loopTree } from './worktrees'
import { dateLocale, t } from '../shared/i18n'

type Item = NonNullable<LoopRun['item']>
/** What a When found: the item, with its issue type and (GitHub) its text. */
type Hit = Item & { kind?: string; text?: string; at?: string }
const isPr = (x: Item) => x.source === 'github' && x.url.includes('/pull/')
/** The open project cloned from a GitHub item's repo, if any (remotes are kept lowercase, GitHub keeps the name's case). */
const repoPath = (x: Item) => pathOfRemote(`github.com/${x.ref.split('#')[0].toLowerCase()}`)
type Window = { u: number; reset: number } // % used, when it resets (ms)
type State = LoopState

const states = () => load<Record<string, State>>('loops.json', {})
export const loopState = (id: string): State => states()[id] ?? {}
function putState(id: string, patch: Partial<State>) {
  const all = states()
  all[id] = { ...all[id], ...patch }
  save('loops.json', all)
  send('workflows:changed', null)
}
export const loopStates = () => states()

export const memoryDir = (id: string) => join(home(), 'loops', id)
export const memoryFile = (id: string) => join(memoryDir(id), 'memory.md')
export const readMemory = (id: string) => (existsSync(memoryFile(id)) ? readFileSync(memoryFile(id), 'utf8') : '')
export function writeMemory(id: string, text: string) {
  mkdirSync(memoryDir(id), { recursive: true })
  writeFileSync(memoryFile(id), text)
}

const loopOf = (id: string) => listWorkflows().find((w) => w.id === id && !w.error)
const runOf = (chatId: string) => getChat(chatId).meta?.loop
function setRun(chatId: string, patch: Partial<LoopRun>) {
  const cur = runOf(chatId)
  if (!cur) return
  update(chatId, { loop: { ...cur, ...patch } })
  send('workflows:changed', null)
}

/* ---------- plan budget: the account's own 5h and weekly readings ---------- */

/** The account's readings now: % used and reset time of its 5h and weekly windows, null when it reports none (an API key, OpenCode). */
function reading(accountId: string): { five: Window | null; week: Window | null } {
  const l = getLimits()
  const w = (k: string): Window | null => {
    const r = l[`${accountId}:${k}`]
    return r?.utilization != null ? { u: r.utilization * 100, reset: (r.resetsAt ?? 0) * 1000 } : null
  }
  return { five: w('five_hour'), week: w('seven_day') }
}
/** Two reset times a few minutes apart are the same window (they drift as they're read). */
const sameWindow = (a: number, b: number) => Math.abs(a - b) < 10 * 60_000
/** How much a turn used: what the reading rose by, or all of it when a new window began in between. */
export const rise = (a: Window | null, b: Window | null) => (!a || !b ? 0 : !b.reset || sameWindow(a.reset, b.reset) ? Math.max(0, b.u - a.u) : b.u)
/** This loop's share of the current window. */
export const shareOf = (stored: { reset: number; used: number } | undefined, now: Window | null) => (stored && now && sameWindow(stored.reset, now.reset) ? stored.used : 0)

function addShare(loopId: string, key: string, now: Window | null, used: number) {
  if (!now || !used) return
  const usage = { ...loopState(loopId).usage }
  const prev = usage[key]
  usage[key] = { reset: now.reset, used: Math.round(((prev && sameWindow(prev.reset, now.reset) ? prev.used : 0) + used) * 10) / 10 }
  putState(loopId, { usage })
}

type Gate = { status: 'paused' | 'waiting'; why: string; resumeAt?: number }
/** Why the next turn can't start now, or null. `force` (you pressed Start now anyway): past the loop's share and the room kept for you; only the turn limit holds. */
export function gate(w: Workflow, run: LoopRun, accountId: string, force = false): Gate | null {
  if (run.turn >= run.max) return { status: 'paused', why: t('Reached its {n}-turn limit.', { n: run.max }) }
  const r = reading(accountId)
  const p = getPrefs()
  const wait = (why: string, win: Window): Gate => (win.reset > Date.now() ? { status: 'waiting', why, resumeAt: win.reset } : { status: 'paused', why })
  const room5 = p.loopRoom5h ?? 80
  const roomW = p.loopRoomWeek ?? 90
  if (force) return null
  if (r.five && r.five.u >= room5) return wait(t('The account is past {pct}% of its 5h window: the rest is kept for you.', { pct: room5 }), r.five)
  if (r.week && r.week.u >= roomW) return wait(t('The account is past {pct}% of its week: the rest is kept for you.', { pct: roomW }), r.week)
  const usage = loopState(w.id).usage ?? {}
  if (w.pct5h && r.five && shareOf(usage[`${accountId}:five_hour`], r.five) >= w.pct5h) return wait(t('Used its {pct}% of this 5h window.', { pct: w.pct5h }), r.five)
  if (w.pctWeek && r.week && shareOf(usage[`${accountId}:seven_day`], r.week) >= w.pctWeek) return wait(t('Used its {pct}% of this week.', { pct: w.pctWeek }), r.week)
  return null
}

/* ---------- the check after every turn ---------- */

export type Verdict = { met: boolean; impossible: boolean; reason: string; checks: { text: string; ok: boolean }[]; did: string; flags: string[]; cmd?: { ok: boolean; tail: string } }

const CHECK = "You check a coding agent's work for an automated loop. Judge only from the evidence given (the command's output and the diff), never from the agent's own claims. Reply with one JSON object and nothing else."

async function runCheck(cwd: string, cmd: string): Promise<{ ok: boolean; tail: string }> {
  try {
    const r = await execIn('/bin/sh', ['-c', cmd], { cwd, timeout: 15 * 60_000, maxBuffer: 32 << 20 })
    return { ok: true, tail: `${r.stdout}\n${r.stderr}`.trim().slice(-2500) }
  } catch (e: any) {
    return { ok: false, tail: (e?.killed ? 'Timed out after 15 minutes.\n' : `Exit ${e?.code ?? '?'}\n`) + `${e?.stdout ?? ''}\n${e?.stderr ?? e?.message ?? ''}`.trim().slice(-2500) }
  }
}

const git = (cwd: string, ...args: string[]) => execIn('git', args, { cwd, timeout: 60_000, maxBuffer: 64 << 20 }).then((r) => r.stdout, () => '')
/** What the run changed since it started: committed and not, against where its branch left the base; '' outside git. */
async function diffOf(cwd: string): Promise<string> {
  if (!existsSync(join(cwd, '.git'))) return ''
  const base = (await git(cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).trim() || 'main'
  const mb = (await git(cwd, 'merge-base', 'HEAD', base)).trim() || 'HEAD'
  const [stat, diff, status] = await Promise.all([git(cwd, 'diff', '--stat', mb), git(cwd, 'diff', mb), git(cwd, 'status', '--porcelain')])
  const fresh = status.split('\n').filter((l) => l.startsWith('??')).map((l) => l.slice(3)).slice(0, 30)
  return [stat.trim(), fresh.length ? `New files: ${fresh.join(', ')}` : '', diff.length > 14_000 ? `${diff.slice(0, 14_000)}\n…(cut)` : diff].filter(Boolean).join('\n\n')
}

/** The JSON the checker wrote, read leniently; whatever it got wrong reads as not met. */
export function parseVerdict(raw: string, checks: string[], flagIf: string[], cmd?: { ok: boolean; tail: string }): Verdict {
  let o: any = null
  try {
    o = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1))
  } catch {}
  const oks: unknown[] = Array.isArray(o?.checks) ? o.checks : []
  const list = checks.map((text, i) => ({ text, ok: oks[i] === true }))
  const reason = typeof o?.reason === 'string' && o.reason.trim() ? o.reason.trim() : o ? '' : t('The check’s answer couldn’t be read.')
  const met = !!o?.met && list.every((c) => c.ok) && (!cmd || cmd.ok)
  return {
    met,
    impossible: !met && !!o?.impossible,
    reason: reason || (cmd && !cmd.ok ? t('The check command failed.') : ''),
    checks: list,
    did: typeof o?.did === 'string' ? o.did.trim().slice(0, 200) : '',
    flags: Array.isArray(o?.flags) ? o.flags.filter((f: unknown): f is string => typeof f === 'string' && flagIf.includes(f)) : [],
    cmd,
  }
}

async function judge(w: Workflow, run: LoopRun, cwd: string, reply: string, untrusted: boolean): Promise<Verdict> {
  const checks = w.until ?? []
  const cmd = w.check?.trim() ? await runCheck(cwd, w.check.trim()) : undefined
  const [diff, ticket] = await Promise.all([diffOf(cwd), w.acceptance && run.item && run.item.source !== 'slack' ? trackerIssue(run.item.ref).catch(() => null) : null])
  const prompt = [
    'Return: {"checks": [true or false for each check, in order], "met": boolean, "impossible": boolean, "reason": "one or two sentences to the agent: what is still missing, or why it is done", "did": "what this turn did, under 15 words", "flags": ["each flag line below that is true, copied exactly"]}',
    'met is true only when every check holds and the command (if any) passed. impossible is true only when the goal can never be met from here (missing credentials or access, contradictory checks, a decision only a person can make); say why in reason.',
    '',
    'Checks:',
    ...(checks.length ? checks.map((c, i) => `${i + 1}. ${c}`) : ['(none besides the command)']),
    ...(ticket?.text ? ['', `Also the acceptance criteria in the ticket ${ticket.ref}, if it has any:`, ticket.text.slice(0, 4000)] : []),
    ...(cmd ? ['', `The command \`${w.check}\` ${cmd.ok ? 'passed (exit 0)' : 'FAILED'}. Its last output:`, cmd.tail] : []),
    ...(w.flagIf?.length ? ['', 'Flag lines:', ...w.flagIf.map((f) => `- ${f}`)] : []),
    '',
    "The agent's last reply:",
    reply.slice(-4000) || '(nothing)',
    '',
    'What changed so far (git, against where the run started):',
    diff || '(no git here, or no changes)',
  ].join('\n')
  // a picked checker reads the folder itself (read-only); if it can't answer, the cheapest model does
  const checker = w.checker && getAccount(w.checker.accountId)?.provider !== 'antigravity' ? w.checker : undefined
  const raw = (checker && (await oneTurn(checker, cwd, `${CHECK} You may read the files here and run read-only commands to verify.\n\n${prompt}`, undefined, undefined, untrusted).catch((e) => (log('loops', `checker: ${e?.message ?? e}`), ''))))
    || (await cheapOnce(CHECK, prompt, { noAgy: true }).catch((e) => (log('loops', `check: ${e?.message ?? e}`), '')))
  if (!raw) return { met: !!cmd?.ok && !checks.length, impossible: !cmd, reason: t('No Claude or Codex account to check with: add one, or use a check command only.'), checks: checks.map((text) => ({ text, ok: false })), did: '', flags: [], cmd }
  return parseVerdict(raw, checks, w.flagIf ?? [], cmd)
}

/* ---------- a run ---------- */

const driving = new Set<string>()
const stamp = () => new Date().toISOString().slice(2, 16).replace(/[-:T]/g, '')

/** Where a run on `item` works: the folder its project key maps to, else the loop's first project, else its own folder. */
function folderFor(w: Workflow, item?: Item): string | null {
  const map = w.projectMap && Object.keys(w.projectMap).length ? w.projectMap : null
  if (item?.source === 'github') return repoPath(item) ?? w.projects[0] ?? workspaceOf(w.id) // its repo's project, when it's open here
  if (item && map && item.source !== 'slack') return map[item.ref.split('-')[0]] ?? null
  return w.projects[0] ?? workspaceOf(w.id)
}

const fill = (s: string, item: Item | undefined, text: string) =>
  s.replace(/\{issue\.(key|title|url|description)\}/g, (m, k: string) => (!item ? m : k === 'key' ? item.ref : k === 'title' ? item.title : k === 'url' ? item.url : text))

function firstPrompt(w: Workflow, run: LoopRun, issueText: string, extra: string): string {
  const checks = [...(w.until ?? []), ...(w.check?.trim() ? [`\`${w.check.trim()}\` exits 0`] : [])]
  const pr = run.item && isPr(run.item) ? run.item.ref.split('#')[1] : ''
  const repo = run.item?.ref.split('#')[0]
  const what = run.item?.source !== 'github' ? 'The ticket' : pr ? 'The pull request' : 'The GitHub issue'
  return [
    fill(w.prompt, run.item, issueText),
    run.item && run.item.source !== 'slack' && !/\{issue\./.test(w.prompt) ? `\n\n${what}: ${run.item.ref} ${run.item.title} (${run.item.url})${issueText ? `\n\n${issueText}` : ''}` : '',
    extra,
    checks.length ? `\n\nYou're done when all of these hold (someone else checks after every turn, from your changes and the command's output):\n${checks.map((c) => `- ${c}`).join('\n')}` : '',
    `\n\nThis loop's memory is ${memoryFile(w.id)}: read it first. When you learn something later runs should know (a setup step, a gotcha in this project), add one short line to it. Keep it under 30 lines.`,
    pr && repoPath(run.item!) ? `\n\nTo change the pull request's code, check out its branch here (gh pr checkout ${pr} --repo ${repo}), commit and push to it; don't open another PR. To only read it, use gh pr view and gh pr diff.`
    : pr ? `\n\nThis folder isn't a checkout of ${repo}: don't check the pull request out here. Read it and answer on it through gh (gh pr view ${pr} --repo ${repo}, gh pr diff, gh pr comment, gh pr review). To change its code, clone it into a new folder here first (gh repo clone ${repo}), check its branch out there and push to it; don't open another PR.`
    : run.branch ? `\n\nYou're on the branch ${run.branch}, in a worktree of your own. Commit as you go if you like; don't push or open a PR${opensPr(thenOf(w)) ? ': the app opens a draft PR when it\'s done' : ''}.` : '',
    UNATTENDED(w.name),
  ].join('')
}

/** What it does when it's met: its Then, or (an older recipe) a draft PR. */
export const thenOf = (w: Workflow): ThenAction[] => w.then ?? (w.draftPr ? [{ id: 'pr', kind: 'pr' }] : [])
const opensPr = (xs: ThenAction[]): boolean => xs.some((a) => a.kind === 'pr' || opensPr(a.ok ?? []) || opensPr(a.fail ?? []))

const nextPrompt = (v: Verdict, turn: number) => [
  `Not done yet (checked after turn ${turn}): ${v.reason}`,
  ...v.checks.map((c) => `[${c.ok ? 'x' : ' '}] ${c.text}`),
  ...(v.cmd && !v.cmd.ok ? ['', 'The check command failed. Its last output:', v.cmd.tail] : []),
  '',
  'Keep going.',
].join('\n')

/** Start a run of `w`: on `item` (a ticket), or in `cwd`. Its chat's id. */
export async function startRun(w: Workflow, opts: { item?: Item; cwd?: string; extra?: string; text?: string; hold?: boolean } = {}): Promise<string> {
  const account = getAccount(w.model.accountId)
  if (!account) throw new Error(t("{workflow} can't run: its agent account was removed. Pick another agent.", { workflow: w.name }))
  if (account.provider === 'antigravity') throw new Error(t("{workflow} can't run on Antigravity. Pick another agent.", { workflow: w.name }))
  const where = opts.cwd ?? folderFor(w, opts.item)
  if (!where) throw new Error(t('No project for {ref}: add its project key under Where.', { ref: opts.item?.ref ?? '' }))
  const projectId = projectIdFor(where) ?? ''
  let cwd = where
  let branch: string | undefined
  if (projectId && existsSync(join(where, '.git'))) {
    branch = `loop/${slug(opts.item?.ref ?? w.name, 'run')}-${stamp()}`
    cwd = await loopTree(projectId, branch)
  } else mkdirSync(cwd, { recursive: true })
  mkdirSync(memoryDir(w.id), { recursive: true })
  const at = new Date().toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' })
  const run: LoopRun = { loopId: w.id, item: opts.item, turn: 0, max: w.turns ?? 12, status: 'running', ...(branch ? { branch } : {}) }
  const meta = createChat(projectId, { ...w.model, model: resolveModel(account, w.model.model).model }, w.mode, {
    title: opts.item ? `${opts.item.ref} · ${opts.item.title}` : `${w.name} · ${at}`, workflowId: w.id, cwd, dirs: [memoryDir(w.id)], loop: run, ...(opts.item?.outside ? { untrusted: true as const } : {}),
  })
  const issue = opts.item && opts.item.source !== 'slack' ? await trackerIssue(opts.item.ref).catch(() => null) : null
  used()
  const prompt = firstPrompt(w, run, opts.text ?? issue?.text ?? '', opts.extra ?? '')
  if (opts.hold) {
    // like GitHub's own "approve and run" for a first-time contributor: its code and its text reach your agent and your commands
    const why = t('It’s by someone outside the repository. Look at it first; Keep going starts the run.')
    setRun(meta.id, { status: 'paused', held: prompt, why })
    noteIn(meta.id, why) // and a time, like a run that started: Runs lists it by that
    tell(w, meta.id, { tone: 'warn', title: t('{loop} waits for your OK', { loop: who(run, w) }), body: why, url: opts.item?.url, act: 'keep' }, true)
  } else void drive(meta.id, prompt)
  send('workflows:changed', null)
  return meta.id
}

function tell(w: Workflow, chatId: string, x: Omit<InboxItem, 'id' | 'at' | 'loopId' | 'chatId'>, system = false) {
  addInbox({ ...x, loopId: w.id, chatId })
  if (system && w.notifyPause && getPrefs().notify !== false) systemNotify({ title: x.title, body: x.body }, () => void (showApp() && send('workflows:reveal', { workflowId: w.id, chatId })))
}
const who = (run: LoopRun, w: Workflow) => (run.item ? `${run.item.ref} · ${w.name}` : w.name)

/** Sync changed its loop: its checks and commands aren't the ones this run started with, so it stops to say so. */
function pauseChanged(w: Workflow, run: LoopRun, chatId: string, keep: Partial<LoopRun> = {}) {
  const why = t('{workflow} was changed on another computer. Check it in Workflows; Keep going uses it as it is now.', { workflow: w.name })
  setRun(chatId, { status: 'paused', why, changed: true, ...keep })
  tell(w, chatId, { tone: 'warn', title: t('{loop} paused at turn {n}', { loop: who(run, w), n: run.turn }), body: why, act: 'keep' }, true)
}
/**
 * Before a run goes on because you said so. True: its loop was changed on another computer and the run hadn't said so yet,
 * so it stops to say it now (a Keep going meant for a turn limit isn't an OK for commands you haven't seen). Your answer to that puts the loop back in use.
 */
function changed(chatId: string, run: LoopRun): boolean {
  if (run.changed) return (releaseWorkflow(run.loopId), setRun(chatId, { changed: undefined }), false)
  const w = loopOf(run.loopId)
  return !!w?.held && (pauseChanged(w, run, chatId), true)
}

async function drive(chatId: string, prompt: string, force = false) {
  if (driving.has(chatId)) return
  driving.add(chatId)
  try {
    for (;;) {
      const c = getChat(chatId)
      const run = c.meta?.loop
      if (!run || run.status === 'stopped') return
      const w = loopOf(run.loopId)
      if (!w) return setRun(chatId, { status: 'stopped', why: t('Its loop was deleted.') })
      // its first prompt, when it can't go yet (the loop changed, the plan's budget): what lets it go on sends that, not a bare "carry on"
      const keep = run.turn === 0 && !c.entries.some((e) => e.t === 'user') ? { held: prompt } : {}
      if (w.held) return pauseChanged(w, run, chatId, keep)
      const acct = c.meta.model.accountId
      if (getAccount(acct)?.provider === 'antigravity') return setRun(chatId, { status: 'stopped', why: t("Antigravity isn't available in loops. Pick another agent.") })
      const g = gate(w, run, acct, force)
      if (g) {
        setRun(chatId, { status: g.status, why: g.why, resumeAt: g.resumeAt, ...keep })
        return tell(w, chatId, g.status === 'waiting'
          ? { tone: 'warn', title: t('{loop} waits until {time}', { loop: who(run, w), time: new Date(g.resumeAt!).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' }) }), body: g.why, act: 'now' }
          : { tone: 'warn', title: t('{loop} paused at turn {n}', { loop: who(run, w), n: run.turn }), body: g.why, act: 'keep' }, g.status === 'paused')
      }
      if (c.meta.cwd && !existsSync(c.meta.cwd)) { // its worktree was removed: the agent can't even start there
        setRun(chatId, { status: 'failed', why: t('Its folder is gone: {path}', { path: c.meta.cwd }) })
        return tell(w, chatId, { tone: 'err', title: t('{loop} failed', { loop: who(run, w) }), body: t('Its folder is gone: {path}', { path: c.meta.cwd }), act: 'open' })
      }
      setRun(chatId, { status: 'running', why: undefined, resumeAt: undefined, held: undefined })
      const from = c.entries.length
      const before = reading(acct)
      await sendMessage(chatId, prompt)
      await refreshLimits().catch(() => {})
      const after = reading(acct)
      addShare(w.id, `${acct}:five_hour`, after.five, rise(before.five, after.five))
      addShare(w.id, `${acct}:seven_day`, after.week, rise(before.week, after.week))
      const now = runOf(chatId)!
      const turn = now.turn + 1
      setRun(chatId, { turn, used: Math.round(((now.used ?? 0) + rise(before.five, after.five)) * 10) / 10 })
      if (now.status === 'stopped') return
      const fresh = getChat(chatId).entries.slice(from)
      const end = fresh.findLast((e) => e.t === 'turn_end' || e.t === 'error' || (e.t === 'notice' && e.text === 'Interrupted.'))
      if (end?.t === 'notice') return setRun(chatId, { status: 'paused', why: t('You interrupted it.') })
      if (!end || end.t === 'error') {
        const text = end?.t === 'error' ? end.text : t('The turn didn’t start.')
        const errors = (loopState(w.id).errors ?? 0) + 1
        putState(w.id, { errors, ...(errors >= 3 ? { paused: t('3 errors in a row: {error}', { error: text.slice(0, 160) }) } : {}) })
        setRun(chatId, { status: 'failed', why: text.slice(0, 300) })
        return tell(w, chatId, { tone: 'err', title: errors >= 3 ? t('{loop} paused itself after 3 errors', { loop: w.name }) : t('{loop} failed', { loop: who(run, w) }), body: text.slice(0, 200), act: errors >= 3 ? 'resume' : 'open' }, true)
      }
      putState(w.id, { errors: 0 })
      const reply = fresh.filter((e) => e.t === 'text').map((e) => ('text' in e ? e.text : '')).join('\n')
      const cwd = c.meta.cwd ?? workspaceOf(w.id)
      if (!w.until?.length && !w.check?.trim()) return finish(w, chatId, cwd, null, reply)
      const v = await judge(w, now, cwd, reply, untrustedIn(c.meta))
      noteIn(chatId, v.met ? t('Loop · turn {n}: met. {reason}', { n: turn, reason: v.reason }) : v.impossible ? t('Loop · turn {n}: can’t be met. {reason}', { n: turn, reason: v.reason }) : t('Loop · turn {n}: not yet. {reason}', { n: turn, reason: v.reason }))
      setRun(chatId, { checks: v.checks, flags: v.flags, did: [...(now.did ?? []), v.did || t('Turn {n}', { n: turn })].slice(-40) })
      if (runOf(chatId)?.status === 'stopped') return
      if (v.met) return finish(w, chatId, cwd, v, reply)
      if (v.impossible) {
        setRun(chatId, { status: 'failed', why: v.reason })
        answer(now, t('I couldn’t get this done: {why}', { why: v.reason }))
        return tell(w, chatId, { tone: 'err', title: t('{loop} can’t be met', { loop: who(run, w) }), body: v.reason, act: 'open' }, true)
      }
      if (turn >= now.max) {
        setRun(chatId, { status: 'paused', why: t('Reached its {n}-turn limit. {reason}', { n: now.max, reason: v.reason }) })
        return tell(w, chatId, { tone: 'warn', title: t('{loop} paused at {n} turns', { loop: who(run, w), n: turn }), body: v.reason, act: 'keep' }, true)
      }
      prompt = nextPrompt(v, turn)
    }
  } catch (e: any) {
    log('loops', `${chatId}: ${e?.stack ?? e}`)
    setRun(chatId, { status: 'failed', why: String(e?.message ?? e).slice(0, 300) })
  } finally {
    driving.delete(chatId)
  }
}

/** A run that started from a Slack message answers in its thread. */
function answer(run: LoopRun, text: string) {
  const th = run.item?.thread
  if (th && text.trim()) void replyInThread(th.channel, th.ts, text.trim().slice(0, 3500)).catch((e) => log('loops', `slack reply: ${e?.message ?? e}`))
}

const ACT: Record<ThenAction['kind'], () => string> = { pr: () => t('The draft PR'), slack: () => t('The Slack message'), agent: () => t('The agent step'), command: () => t('The command'), notify: () => t('The notification') }

async function finish(w: Workflow, chatId: string, cwd: string, v: Verdict | null, reply = '') {
  const run = runOf(chatId)!
  let pr: string | undefined
  const errs: string[] = []
  // Slack reads <!channel> and <url|text> in a message: a ticket's title is someone else's text
  const slackSafe = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const fill2 = (s: string, safe = (v: string) => v, said = (v: string) => v) => s.replace(/\{(pr|summary|issue\.key|issue\.title)\}/g, (m, k: string) => (k === 'pr' ? pr ?? '' : k === 'summary' ? said(reply.trim() || v?.reason || '') : !run.item ? m : k === 'issue.key' ? run.item.ref : safe(run.item.title))) // one pass: what's filled in isn't filled again
  const act = async (a: ThenAction): Promise<void> => {
    let ok = true
    try {
      if (a.kind === 'pr' && run.item && isPr(run.item)) {
        // it ran on a pull request: its changes went to that one, there's none to open
      } else if (a.kind === 'pr') {
        if (!run.branch) throw new Error(t('There’s no branch to open it from: it needs a project with git (see Where).'))
        const title = run.item ? `${run.item.ref}: ${run.item.title}` : w.name
        const body = [
          run.item ? `Ticket: ${run.item.url}` : '',
          `Opened by the loop "${w.name}" in those guys after ${run.turn} turn${run.turn === 1 ? '' : 's'}.`,
          v?.checks.length ? `\nChecks:\n${v.checks.map((c) => `- [x] ${c.text}`).join('\n')}` : '',
          w.check ? `- [x] \`${w.check}\` exits 0` : '',
          v?.flags.length ? `\nFlagged: ${v.flags.join('; ')}` : '',
        ].filter(Boolean).join('\n')
        pr = await openDraftPr(cwd, run.branch, title, body, !a.ready)
        noteIn(chatId, a.ready ? t('Opened a PR: {url}', { url: pr }) : t('Opened a draft PR: {url}', { url: pr }))
      } else if (a.kind === 'slack') {
        await postSlack(a.to?.trim() || 'me', fill2(a.text?.trim() || '{summary}', slackSafe, noPing).slice(0, 3500))
        noteIn(chatId, t('Posted to Slack ({to}).', { to: a.to?.trim() || 'me' }))
      } else if (a.kind === 'notify') {
        const body = fill2(a.text?.trim() || (pr ? t('Draft PR: {url}', { url: pr }) : '{summary}')).slice(0, 300)
        systemNotify({ title: who(run, w), body }, () => void (showApp() && send('workflows:reveal', { workflowId: w.id, chatId })))
      } else if (a.kind === 'command') {
        const r = await runCheck(cwd, a.text?.trim() || 'true')
        if (!r.ok) throw new Error(r.tail.split('\n').filter(Boolean).slice(-2).join(' '))
      } else {
        // on another agent: its own chat in the same folder, told what the run did
        const meta = getChat(chatId).meta
        const acct = a.model && getAccount(a.model.accountId)
        if (a.model && !acct) throw new Error(t('That agent account is gone. Pick another.'))
        if (acct?.provider === 'antigravity') throw new Error(t("Antigravity isn't available in loops. Pick another agent."))
        const on = a.model && acct ? createChat(meta.projectId, { ...a.model, model: resolveModel(acct, a.model.model).model }, w.mode, { title: `${who(run, w)} · ${t('step')}`, workflowId: w.id, cwd: meta.cwd, dirs: meta.dirs, ...(meta.untrusted && { untrusted: true as const }) }).id : chatId
        const ask = fill2(a.text?.trim() || 'Wrap up.') + (on !== chatId ? `\n\nAnother agent just worked on this in this folder${pr ? ` and opened ${pr}` : ''}. What it said at the end:\n${(reply.trim() || v?.reason || '').slice(-3000)}` : '')
        const from = getChat(on).entries.length
        await sendMessage(on, ask)
        const end = getChat(on).entries.slice(from).findLast((e) => e.t === 'turn_end' || e.t === 'error')
        if (end?.t !== 'turn_end') throw new Error(end?.t === 'error' ? end.text : t('The turn didn’t finish.'))
      }
    } catch (e: any) {
      ok = false
      const why = String(e?.message ?? e).split('\n')[0].slice(0, 200)
      errs.push(t('{action} failed: {error}', { action: ACT[a.kind](), error: why }))
      noteIn(chatId, t('{action} failed: {error}', { action: ACT[a.kind](), error: why }))
    }
    await all((ok ? a.ok : a.fail) ?? [])
  }
  // siblings start together, a PR first (so a message can link it); agent steps one after another, in the one chat
  const all = async (xs: ThenAction[]) => {
    await Promise.all(xs.filter((a) => a.kind === 'pr').map(act))
    const agents = xs.filter((a) => a.kind === 'agent')
    await Promise.all([...xs.filter((a) => a.kind !== 'pr' && a.kind !== 'agent').map(act), (async () => { for (const a of agents) await act(a) })()])
  }
  await all(thenOf(w))
  setRun(chatId, { status: 'met', why: v?.reason || undefined, ...(pr ? { pr } : {}) })
  answer(run, [pr ? t('Draft PR: {url}', { url: pr }) : '', reply.trim() || v?.reason || ''].filter(Boolean).join('\n\n'))
  const flagged = v?.flags.length ? t('Flagged: {flags}', { flags: v.flags.join('; ') }) : ''
  tell(w, chatId, pr
    ? { tone: flagged || errs.length ? 'warn' : 'ok', title: t('Draft PR ready: {loop}', { loop: who(run, w) }), body: errs.join(' ') || flagged || v?.reason, url: pr, act: 'review' }
    : { tone: errs.length ? 'warn' : 'ok', title: t('{loop} is done', { loop: who(run, w) }), body: errs.join(' ') || flagged || v?.reason, act: 'open' })
}

/** The run's agent asked for a permission or a question mid-turn: it waits on you (answered in its chat). */
export function needs(chatId: string, what: string) {
  const run = runOf(chatId)
  const w = run && loopOf(run.loopId)
  if (w) tell(w, chatId, { tone: 'warn', title: t('{loop} needs you', { loop: who(run, w) }), body: what, act: 'open' })
}

/* ---------- what you can do to a run ---------- */

/**
 * You wrote in a run's chat after it failed, stopped or paused: that's its next turn, and the loop takes it from there
 * (checked after, its Then once met), instead of a plain chat turn that leaves the run failed. False: not such a run.
 */
export function takeOver(chatId: string, text: string): boolean {
  const run = runOf(chatId)
  if (!run || !['failed', 'stopped', 'paused'].includes(run.status) || driving.has(chatId) || isBusy(chatId) || !text.trim()) return false
  clearRun(chatId)
  if (changed(chatId, run)) return false // what you wrote goes as a plain turn
  setRun(chatId, { max: Math.max(run.max, run.turn + 6), status: 'running', why: undefined, resumeAt: undefined, held: undefined })
  void drive(chatId, run.held ? `${run.held}\n\n${text}` : text, true)
  return true
}
/** A paused run goes on: `extra` more turns when it stopped at its limit. */
export function keepGoing(chatId: string, extra = 6) {
  const run = runOf(chatId)
  if (!run || driving.has(chatId) || isBusy(chatId)) return
  clearRun(chatId)
  if (changed(chatId, run)) return
  setRun(chatId, { max: run.turn >= run.max ? run.turn + extra : run.max, status: 'running', why: undefined, resumeAt: undefined, held: undefined })
  void drive(chatId, run.held ?? (run.why ? `Keep going. Where it stood: ${run.why}` : 'Keep going.'))
}
/** A run waiting on the plan goes now: past the loop's share and the room kept for you. */
export function startNow(chatId: string) {
  const run = runOf(chatId)
  if (!run || driving.has(chatId)) return
  clearRun(chatId)
  if (changed(chatId, run)) return
  void drive(chatId, run.held ?? 'Carry on toward the checks.', true)
}
/** You say it's done (say you fixed it in its chat after it failed): its Then runs, its checks aside. */
export function finishRun(chatId: string) {
  const run = runOf(chatId)
  const w = run && loopOf(run.loopId)
  if (!run || !w || run.status === 'met' || driving.has(chatId) || isBusy(chatId)) return
  const c = getChat(chatId)
  const reply = c.entries.findLast((e) => e.t === 'text')
  clearRun(chatId)
  if (changed(chatId, run)) return
  noteIn(chatId, t('Loop · finished by you.'))
  setRun(chatId, { status: 'running', why: undefined, resumeAt: undefined })
  driving.add(chatId)
  void finish(w, chatId, c.meta.cwd ?? workspaceOf(w.id), null, reply && 'text' in reply ? reply.text : '')
    .catch((e) => setRun(chatId, { status: 'failed', why: String(e?.message ?? e).slice(0, 300) }))
    .finally(() => driving.delete(chatId))
}
export function stopRun(chatId: string) {
  if (!runOf(chatId)) return
  setRun(chatId, { status: 'stopped', why: t('Stopped by you.'), resumeAt: undefined })
  clearRun(chatId)
  if (isBusy(chatId)) interrupt(chatId)
}
/**
 * A session in the runs' project that follows up on them: `text` first, then each run (its ticket, where it stood, its
 * branch and folder) for the agent to pick up; the runs' own folders are added to it. Every run must be from one project.
 */
export function followUpRuns(loopId: string, chatIds: string[], text: string, model: ModelChoice): ChatMeta {
  const w = loopOf(loopId)
  if (!w) throw new Error(t('That workflow is gone.'))
  if (getAccount(model.accountId)?.provider === 'antigravity') throw new Error(t("Antigravity isn't available in loops. Pick another agent."))
  const runs = runsOf(loopId, 60).filter((r) => chatIds.includes(r.chatId))
  if (!runs.length || !text.trim()) throw new Error(t('Pick a run and say what to do.'))
  const pid = runs[0].projectId
  if (runs.some((r) => r.projectId !== pid)) throw new Error(t('Pick runs from one project.'))
  const meta = createChat(pid, model, undefined, { title: titleOf(text), followUp: { loopId, runs: runs.map((r) => r.chatId) } })
  const dirs = [...new Set(runs.map((r) => r.cwd))].filter((d) => d !== cwdOfChat(meta.id))
  if (dirs.length) update(meta.id, { dirs })
  const STATE: Record<LoopRun['status'], string> = { running: 'still running', paused: 'paused', waiting: 'waiting on the plan budget', met: 'done', failed: 'didn’t finish', stopped: 'stopped' }
  const line = (r: (typeof runs)[number]) => {
    const l = r.loop
    return `- ${[l?.item ? `${l.item.ref} "${l.item.title}"` : getChat(r.chatId).meta?.title, l ? STATE[l.status] : r.status, l?.why, l?.pr && `PR ${l.pr}`, l?.branch && `branch ${l.branch}`, `folder ${r.cwd}`].filter(Boolean).join(' · ')}`
  }
  sendSafe(meta.id, `${text.trim()}\n\nThese are runs of the loop "${w.name}"; each worked in its own folder:\n${runs.map(line).join('\n')}`)
  return getChat(meta.id).meta
}
/** A loop that paused itself after errors goes back on. */
export const resumeLoop = (id: string) => putState(id, { paused: undefined, errors: 0 })

/* ---------- triggers: tickets assigned to you ---------- */

const matches = (s: LoopSource, x: Task) => {
  return s.kind !== 'slack' && x.source === s.kind && !!x.ref && (!s.types.length || s.types.some((k) => k.toLowerCase() === (x.kind ?? '').toLowerCase())) && (!s.projects.length || s.projects.includes(x.ref.split('-')[0]))
    && (!s.reporters?.length || s.reporters.some((r) => fold(x.reporter ?? '').includes(fold(r))))
    && (!s.statuses?.length || s.statuses.some((k) => fold(k) === fold(x.status ?? '')))
}
/** The statuses a loop names, so the look also brings resolved tickets in them (Done). */
const statusesOf = (...ss: (LoopSource | null | undefined)[]) => [...new Set(ss.flatMap((s) => (s?.kind === 'jira' ? s.statuses ?? [] : [])))]
/** Lowercase without accents: "Assíria" finds "assiria". */
const fold = (v: string) => v.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()
const itemOf = (x: Task): Item => ({ ref: x.ref!, title: x.text, url: x.url ?? '', source: x.source as Item['source'] })
const hitOf = (x: Task): Hit => ({ ...itemOf(x), kind: x.kind })
const bare = ({ text: _text, ...x }: Hit) => x

const GH: Record<GithubEvent, string[]> = {
  issue: ['issues', '--assignee=@me'],
  review: ['prs', '--review-requested=@me'],
  checks: ['prs', '--author=@me', '--checks=failure'],
  changes: ['prs', '--author=@me', '--review=changes_requested'],
  pr: ['prs'],
  updated: ['prs'],
}
/** These stop matching once handled (reviewed, green again), so the next time one matches is a new run. */
const AGAIN = new Set<GithubEvent>(['review', 'checks', 'changes', 'updated'])
/** What the loop remembers a hit by: for `updated`, the PR as of its last change, so each change is new. */
const keyOf = (s: LoopSource, x: Hit) => (s.kind === 'github' && s.event === 'updated' ? `${x.ref}@${x.at ?? ''}` : x.ref)
/** Whether a PR is by someone who can't push to its repo. Apps (dependabot) can: they were installed there; yours are yours. */
const isOutside = (x: { author?: { type?: string; is_bot?: boolean }; authorAssociation?: string }) =>
  !['OWNER', 'MEMBER', 'COLLABORATOR'].includes(x.authorAssociation ?? '') && x.author?.type !== 'Bot' && !x.author?.is_bot
/** The open issues or PRs on GitHub a When matches now, newest first. ponytail: the newest 100; page it if a When ever matches more */
export async function githubHits(s: LoopSource): Promise<Hit[]> {
  const event = s.event ?? 'issue'
  const repos = s.repos ?? []
  if ((event === 'pr' || event === 'updated') && !repos.length) throw new Error(t('Name the repos whose PRs start a run.'))
  // the free query goes after --, so GitHub's own -label:x isn't read as a flag; quoted parts stay whole
  const query = s.query?.match(/-?\w+:"[^"]*"|"[^"]*"|\S+/g) ?? []
  const out = await gh('search', ...GH[event], '--state=open', `--sort=${event === 'updated' ? 'updated' : 'created'}`, '--limit=100', ...repos.map((r) => `--repo=${r}`), '--json=number,title,url,body,repository,labels,author,authorAssociation,updatedAt', ...(query.length ? ['--', ...query] : []))
  // ponytail: labels and authors are any-of, checked here on the newest 100 (GitHub's search ANDs repeated flags)
  const labels = (s.labels ?? []).map((l) => l.toLowerCase())
  const login = (a: string) => a.toLowerCase().replace(/^app\//, '').replace(/\[bot\]$/, '') // a bot is app/x in the results, x[bot] on the site
  const want = (s.authors ?? []).filter((a) => !a.startsWith('-')).map(login)
  const skip = (s.authors ?? []).filter((a) => a.startsWith('-')).map((a) => login(a.slice(1)))
  return (JSON.parse(out) as { number: number; title: string; url: string; body?: string; repository: { nameWithOwner: string }; labels?: { name: string }[]; author?: { login: string; type?: string; is_bot?: boolean }; authorAssociation?: string; updatedAt?: string }[])
    .filter((x) => !labels.length || (x.labels ?? []).some((l) => labels.includes(l.name.toLowerCase())))
    .filter((x) => {
      const who = login(x.author?.login ?? '')
      return (!want.length || want.includes(who)) && !skip.includes(who)
    })
    .map((x) => ({ ref: `${x.repository.nameWithOwner}#${x.number}`, title: x.title, url: x.url, source: 'github', kind: event === 'issue' ? 'Issue' : 'PR', text: x.body ?? '', at: x.updatedAt,
      ...(!['issue', 'checks', 'changes'].includes(event) && !want.includes(login(x.author?.login ?? '')) && isOutside(x) ? { outside: true as const } : {}) }))
}
/** What a When matches now: GitHub's own search, or the trackers' tickets it fits. */
async function hitsOf(s: LoopSource): Promise<{ found: Hit[]; error?: string }> {
  if (s.kind === 'github') return { found: await githubHits(s) }
  const { tasks, errors } = await trackerIssues(statusesOf(s))
  return { found: tasks.filter((x) => matches(s, x)).map(hitOf), error: Object.values(errors)[0] }
}

/** The open tickets assigned to you that the loop's When matches (for Run on… and its preview). */
export async function loopIssues(id: string): Promise<{ items: (Item & { kind?: string })[]; error?: string }> {
  const w = listWorkflows().find((x) => x.id === id)
  if (!w?.source) return { items: [] }
  const { found, error } = await hitsOf(w.source)
  return { items: found.map(bare), error }
}

/** Run `id` now on ticket `ref`, or (no tracker) in each of its folders. */
export async function runLoop(id: string, ref?: string): Promise<string[]> {
  if (!loopOf(id)) throw new Error(t('That workflow is gone.'))
  releaseWorkflow(id) // a held one never starts by itself: this is you running it
  const w = loopOf(id)!
  if (ref && w.source?.kind === 'github') {
    const x = (await githubHits(w.source)).find((y) => y.ref.toLowerCase() === ref.toLowerCase())
    if (!x) throw new Error(t('Couldn’t find {ref} among what its When matches on GitHub.', { ref }))
    const { text, kind: _kind, ...item } = x
    return [await startRun(w, { item, text })]
  }
  if (ref) {
    const x = (await trackerIssues(statusesOf(w.source))).tasks.find((y) => y.ref === ref)
    const issue = x ? null : await trackerIssue(ref)
    const item: Item | null = x ? itemOf(x) : issue ? { ref: issue.ref, title: issue.title, url: issue.url, source: issue.source } : null
    if (!item) throw new Error(t('Couldn’t find {ref} in your trackers.', { ref }))
    return [await startRun(w, { item })]
  }
  const targets = w.projects.length ? w.projects : [workspaceOf(id)]
  return Promise.all(targets.map((cwd) => startRun(w, { cwd })))
}

/** Whether a cheap model agrees `what` fits the loop's "only if" sentence (no model to ask: it does; one that failed: it doesn't). */
async function fits(sentence: string, what: string): Promise<boolean> {
  const a = await cheapOnce('Answer yes or no, nothing else.', `Does this fit: "${sentence}"?\n\n${what.slice(0, 3500)}`, { noAgy: true }).catch((e) => (log('loops', `only if: ${e?.message ?? e}`), 'no'))
  // no answer: there was no model (cheapOnce asks Claude whenever there's an account of it), or Claude's call ended without one
  return a ? /^\s*yes/i.test(a) : !listAccounts().some((x) => x.provider === 'claude')
}
async function agrees(sentence: string, x: Hit): Promise<boolean> {
  const issue = x.source === 'github' ? null : await trackerIssue(x.ref).catch(() => null)
  return fits(sentence, [`${x.ref} ${x.title}`, issue?.meta, issue?.text ?? x.text].filter(Boolean).join('\n\n'))
}

/** Try a When before saving it: the open tickets it matches now (the first 8) and, with an "only if", whether each would run. */
/** The first 8 matches; `from` 8 on, the rest (each "only if" is a model call, so the rest only when asked). */
export async function testWhen(s: LoopSource, onlyIf?: string, from = 0): Promise<{ items: (Item & { kind?: string; runs: boolean })[]; more: number; error?: string }> {
  const { found, error } = await hitsOf(s)
  const items = await Promise.all(found.slice(from, from ? undefined : 8).map(async (x) => ({ ...bare(x), runs: !onlyIf?.trim() || (await agrees(onlyIf, x)) })))
  return { items, more: Math.max(0, found.length - from - items.length), error }
}

let polling = false
/** Look at the trackers: each loop starts a run on every new ticket it matches. The first look only marks what's there. */
export async function pollSources() {
  const loops = listWorkflows().filter((w) => w.enabled && w.source && w.source.kind !== 'slack' && !w.error && !loopState(w.id).paused)
  if (!loops.length || polling) return
  polling = true
  try {
    const { tasks } = loops.some((w) => w.source!.kind !== 'github') ? await trackerIssues(statusesOf(...loops.map((w) => w.source))) : { tasks: [] }
    for (const w of loops) {
      const st = loopState(w.id)
      const s = w.source!
      let found: Hit[]
      try {
        found = s.kind === 'github' ? await githubHits(s) : tasks.filter((x) => matches(s, x)).map(hitOf)
      } catch (e: any) {
        log('loops', `poll ${w.id}: ${e?.message ?? e}`) // GitHub didn't answer: this loop waits for the next look, the others go on
        continue
      }
      // the first look only marks what's there; with backlog (once, also when it's switched on later) those run too, bar ones it ran already
      if (!w.backlog && st.backlogDone) putState(w.id, { backlogDone: false })
      if (!st.primed || (w.backlog && !st.backlogDone)) {
        const ran = allChats().filter((m) => m.loop?.loopId === w.id && m.loop.item).map((m) => m.loop!.item!.ref)
        putState(w.id, { primed: true, backlogDone: !!w.backlog, seen: w.backlog ? ran : found.map((x) => keyOf(s, x)) })
        if (!w.backlog) continue
      }
      let seen = new Set(loopState(w.id).seen ?? [])
      if (s.kind === 'github' && AGAIN.has(s.event ?? 'issue')) {
        seen = new Set(found.map((x) => keyOf(s, x)).filter((r) => seen.has(r))) // what stopped matching is forgotten
        putState(w.id, { seen: [...seen] })
      }
      // a PR one of its own runs opened never starts it again
      const own = new Set(s.kind === 'github' ? allChats().filter((m) => m.loop?.loopId === w.id && m.loop.pr).map((m) => m.loop!.pr) : [])
      // one still at work on the same thing, or waiting for your OK to start, isn't joined by a second (checks that fail again mid-run,
      // a stranger's PR updated again: each would be another worktree): it starts once that one ends
      const busy = new Set(s.kind === 'github' ? allChats().filter((m) => m.loop?.loopId === w.id && m.loop.item && (m.loop.status === 'running' || m.loop.status === 'waiting' || (m.loop.status === 'paused' && m.loop.held))).map((m) => m.loop!.item!.ref) : [])
      // updated: what changes while its own run is at work, or by the time the next look finds it done, is the run's own doing (pushes, replies)
      const upd = s.kind === 'github' && s.event === 'updated'
      const quiet = upd ? new Set([...busy, ...(loopState(w.id).busy ?? [])]) : new Set<string>()
      if (upd) putState(w.id, { busy: [...busy] })
      for (const x of found) {
        const key = keyOf(s, x)
        if (seen.has(key) || own.has(x.url)) continue
        if (quiet.has(x.ref)) {
          seen.add(key)
          putState(w.id, { seen: [...seen].slice(-500) })
          continue
        }
        if (busy.has(x.ref)) continue
        seen.add(key)
        putState(w.id, { seen: [...seen].slice(-500) })
        const skip = (why: string) => putState(w.id, { skipped: [{ ref: x.ref, why, at: Date.now() }, ...(loopState(w.id).skipped ?? [])].slice(0, 20) })
        if (w.onlyIf?.trim() && !(await agrees(w.onlyIf, x))) {
          skip(t('Didn’t fit “only if”.'))
          continue
        }
        const { text, kind: _kind, ...item } = x
        await startRun(w, { item, hold: item.outside, ...(s.kind === 'github' ? { text } : {}) }).catch((e) => skip(String(e?.message ?? e)))
      }
    }
  } catch (e: any) {
    log('loops', `poll: ${e?.message ?? e}`)
  } finally {
    polling = false
  }
}

/* ---------- triggers: Slack ---------- */

/** Whether a Slack event starts a run of a loop with this When. `chan`: the channel's name ('' for a DM); `me`: your Slack id. */
export function slackMatches(s: LoopSource, e: SlackEvent, chan: string, me?: string): boolean {
  if (s.kind !== 'slack') return false
  const on = s.on ?? 'react'
  const dm = e.channel_type === 'im' || !!e.channel?.startsWith('D')
  const kind = e.type === 'reaction_added' ? 'react' : e.type === 'app_mention' ? 'mention' : e.type === 'message' && !e.subtype && !e.bot_id ? (dm ? 'dm' : 'message') : null
  if (kind !== on) return false
  if (on === 'react' && (s.emoji || 'robot_face').replace(/:/g, '') !== e.reaction) return false
  if (on === 'message' && e.thread_ts && e.thread_ts !== e.ts) return false // a reply in a thread isn't a new message
  if (on !== 'dm' && s.channels?.length && !s.channels.some((c) => c.replace(/^#/, '').toLowerCase() === chan.toLowerCase())) return false
  return s.who === 'anyone' || (!!me && e.user === me)
}

/** Something happened in Slack: each loop it matches starts a run on that message, once per message. */
export async function fromSlack(e: SlackEvent) {
  const loops = listWorkflows().filter((w) => w.enabled && w.source?.kind === 'slack' && !w.error && !loopState(w.id).paused)
  const at = e.item ?? (e.channel && e.ts ? { channel: e.channel, ts: e.ts } : null)
  if (!loops.length || !at) return
  const chan = await channelName(at.channel).catch(() => '')
  for (const w of loops) {
    if (!slackMatches(w.source!, e, chan, slackMe()?.id)) continue
    const key = `${at.channel}:${at.ts}`
    if (loopState(w.id).seen?.includes(key)) continue
    putState(w.id, { seen: [...(loopState(w.id).seen ?? []), key].slice(-500) })
    const msg = e.type === 'reaction_added' ? await slackMessage(at.channel, at.ts) : { text: e.text ?? '', user: e.user, thread: e.thread_ts }
    if (!msg) continue
    const ref = chan ? `#${chan}` : 'DM'
    const skip = (why: string) => putState(w.id, { skipped: [{ ref, why, at: Date.now() }, ...(loopState(w.id).skipped ?? [])].slice(0, 20) })
    if (w.onlyIf?.trim() && !(await fits(w.onlyIf, msg.text))) {
      skip(t('Didn’t fit “only if”.'))
      continue
    }
    const [who, url] = await Promise.all([person(msg.user ?? ''), slackLink(at.channel, at.ts)])
    const item: Item = { ref, title: msg.text.split('\n')[0].slice(0, 120) || ref, url, source: 'slack', thread: { channel: at.channel, ts: msg.thread ?? at.ts }, ...(msg.user && msg.user === slackMe()?.id ? {} : { others: true as const }) }
    const extra = `\n\nThis run started from a Slack message${chan ? ` in #${chan}` : ''}${who ? ` by ${who.name}` : ''}${url ? ` (${url})` : ''}:\n\n${msg.text}\n\nWhen it's done, the app posts your last message as a reply in that thread: write it for whoever wrote the message, short.`
    await startRun(w, { item, extra, text: msg.text }).catch((err) => skip(String(err?.message ?? err)))
  }
}

/* ---------- every minute ---------- */

/** Runs waiting on the plan pick up when their window has reset; trackers are looked at every 5 minutes. */
export function tick(now: Date) {
  for (const m of allChats()) {
    if (m.loop?.status === 'waiting' && m.loop.resumeAt && m.loop.resumeAt <= now.getTime() && !driving.has(m.id)) {
      clearRun(m.id)
      void drive(m.id, m.loop.held ?? 'The plan window reset: carry on toward the checks.')
    }
  }
  if (now.getMinutes() % 5 === 0) void pollSources()
}

/** On launch: a run that was mid-turn when the app closed is paused (Keep going picks it up). */
export function recover() {
  for (const m of allChats()) if (m.loop?.status === 'running' && !driving.has(m.id)) update(m.id, { loop: { ...m.loop, status: 'paused', why: t('The app closed during turn {n}.', { n: m.loop.turn + 1 }) } })
}
