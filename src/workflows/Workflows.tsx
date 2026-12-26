import { hot } from '../shortcuts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, set, get, acctLogo, acctName, modelLabel, defaultModel, effortLabel, toast } from '../state/store'
import { openWorkflow, runWorkflow, loadChat, refreshWorkflows, keepInSessions, switchSession, openProject, revealChat } from '../state/actions'
import { popAt, closePop, confirmDlg } from '../ui'
import { call, errText, kbd } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane } from '../panes/ChatPane'
import { keepFor, peek, take, useKept } from './kept'
import { useLoopRoom } from '../chrome/Onboarding'
import { t, dateLocale } from '../../shared/i18n'
import type { GithubEvent, LoopRun, LoopSource, MeetingEvent, ModelChoice, PermissionMode, Provider, SessionLoop, SlackState, ThenAction, Workflow, WorkflowDraft, WorkflowRun } from '../../shared/types'
import { MARK } from '../you/You'

/* Loops (⌘6): a loop is a workflow that can go on, turn after turn, until its checks pass. Build shows it as boxes and
   arrows (When → Do ⟲ Until → Then, Then's actions branching on whether each worked), a click opening a box's editor
   beside it, else a chat that changes the loop in your words; Runs and Performance show what it did. A workflow without
   the loop parts runs once, as before. */

const PRESETS: [string, string][] = [
  [t('Every hour'), '0 * * * *'],
  [t('Every day at 9:00'), '0 9 * * *'],
  [t('Weekdays at 9:00'), '0 9 * * 1-5'],
  [t('Mondays at 9:00'), '0 9 * * 1'],
  [t('Fridays at 17:00'), '0 17 * * 5'],
]
const MODES: Partial<Record<PermissionMode, string>> = { auto: t('Auto'), acceptEdits: t('Auto-approve edits'), default: t('Asks before edits'), agent: t('Agent config') }
const ON: Record<MeetingEvent, string> = { 'meeting-transcript': t('each meeting'), 'meeting-summary': t('each meeting summary') }
const when = (at: number) => new Date(at).toLocaleString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const clock = (at: number) => new Date(at).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })
const G = ({ d, cls = 'g' }: { d: string; cls?: string }) => <svg className={cls} viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const I = {
  fu: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-2',
  chevron: 'm6 9 6 6 6-6',
  back: 'm15 6-6 6 6 6', stop: 'M7 7h10v10H7z', ext: 'M14 4h6v6M20 4 10 14M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5', plus: 'M12 5v14M5 12h14', x: 'M18 6 6 18M6 6l12 12', play: 'M7 5v14l11-7z', check: 'M20 6 9 17l-5-5',
  loop: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  bot: 'M4 8h16v11H4zM12 4v4M9 13h.01M15 13h.01',
  pr: 'M6 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M6 8.5v7M6 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M18 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M18 15.5V9a3 3 0 0 0-3-3h-4',
  bell: 'M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0', clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2',
  chat: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z', spark: 'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6', term: 'M4 17l6-5-6-5M12 19h8',
}

export const isLoop = (w: Pick<Workflow, 'until' | 'check' | 'source' | 'then'>) => !!(w.until?.length || w.check?.trim() || w.source || w.then?.length)
const tracker = (k: LoopSource['kind']) => (k === 'jira' ? 'Jira' : k === 'linear' ? 'Linear' : k === 'github' ? 'GitHub' : 'Slack')
/** A When on a tracker's tickets (Jira, Linear). */
const ticketed = (s?: LoopSource | null): s is LoopSource & { kind: 'jira' | 'linear' } => !!s && (s.kind === 'jira' || s.kind === 'linear')
/** A When the app looks for every 5 minutes: tickets, or GitHub's issues and PRs. */
const polled = (s?: LoopSource | null): s is LoopSource => !!s && s.kind !== 'slack'
const GH_ON = (): [GithubEvent, string][] => [['issue', t('An issue is assigned to me')], ['review', t('My review is asked on a PR')], ['checks', t('Checks fail on a PR of mine')], ['changes', t('Changes are asked on a PR of mine')], ['pr', t('Anyone opens a PR')], ['updated', t('A PR gets an update')]]
/** A GitHub When, in words: "Anyone opens a PR in org/api". */
const githubWhen = (s: LoopSource) => `${GH_ON().find(([k]) => k === (s.event ?? 'issue'))![1]}${s.repos?.length ? ` ${t('in {keys}', { keys: s.repos.join(', ') })}` : ''}${s.labels?.length ? ` ${t('labeled {labels}', { labels: s.labels.join(t(' or ')) })}` : ''}`
/** A Slack When, in words: "I react with :robot_face: in #bugs". */
function slackWhen(s: LoopSource): string {
  const where = s.channels?.length ? s.channels.map((c) => `#${c}`).join(', ') : 'Slack'
  const on = s.on ?? 'react'
  if (on === 'react') return s.who === 'me' ? t('I react with :{emoji}: in {where}', { emoji: s.emoji || 'robot_face', where }) : t('someone reacts with :{emoji}: in {where}', { emoji: s.emoji || 'robot_face', where })
  if (on === 'mention') return s.who !== 'anyone' ? t('I mention @Those guys in {where}', { where }) : t('someone mentions @Those guys in {where}', { where })
  if (on === 'message') return t('a new message lands in {where}', { where })
  return s.who !== 'anyone' ? t('I message Those guys') : t('someone messages Those guys')
}
/** What the recipe holds, to tell an edited form from the saved one. */
/** A run's ticket, issue or PR ref; clicking it opens it where it lives (inside a row button, so it doesn't select the row). */
const Ref = ({ it }: { it?: { ref: string; url?: string } }) => it?.url
  ? <span className="k lnk" role="link" title={it.url} onClick={(e) => (e.stopPropagation(), window.open(it.url))}>{it.ref}</span>
  : <span className="k">{it?.ref ?? ''}</span>
const core = (w: Workflow) => JSON.stringify([w.name, w.prompt, w.schedule, w.on, w.model, w.mode, w.enabled, w.projects, w.source, w.onlyIf, w.backlog, w.projectMap, w.until, w.check, w.checker, w.acceptance, w.turns, w.pct5h, w.pctWeek, w.draftPr, w.then, w.layout, w.notifyPause, w.flagIf])
const loopRuns = (w: Workflow) => (w.runs ?? []).filter((r) => r.loop)
const project = (path: string) => get().projects.find((p) => p.path === path)

const NO_AGY: Provider[] = ['antigravity']

function blank(): Workflow {
  const m = defaultModel(NO_AGY)
  return { id: '', name: '', prompt: '', schedule: null, on: null, model: m ? { ...m, model: 'default' } : { accountId: '', model: 'default', effort: 'high' }, mode: 'auto', enabled: false, projects: [] }
}

/* ---------- the run's state, in words ---------- */

const RUN: Record<LoopRun['status'], string> = { running: '--shell', paused: '--warn', waiting: '--warn', met: '--ok', failed: '--err', stopped: '--faint' }
const PLAIN: Record<WorkflowRun['status'], string> = { running: '--shell', needs: '--warn', ok: '--ok', error: '--err', stopped: '--faint' }
const runColor = (r: WorkflowRun) => (r.status === 'needs' ? '--warn' : r.loop ? RUN[r.loop.status] : PLAIN[r.status])
function outcome(r: WorkflowRun): string {
  const l = r.loop
  if (!l) return { running: t('Working'), needs: t('Needs you'), ok: t('Done'), error: t('Failed'), stopped: t('Stopped') }[r.status]
  if (l.status === 'met') return l.pr ? t('Draft PR') : t('Done')
  if (l.status === 'running') return r.status === 'needs' ? t('Needs you') : t('Turn {n}', { n: l.turn + 1 })
  if (l.status === 'waiting') return l.resumeAt ? t('Waits for {time}', { time: clock(l.resumeAt) }) : t('Waiting')
  return { paused: t('Paused'), failed: t('Failed'), stopped: t('Stopped') }[l.status]
}
const runTitle = (r: WorkflowRun, w: Workflow) => (r.loop?.item ? r.loop.item.title : w.name)
const needsYou = (r: WorkflowRun) => r.status === 'needs' || (r.loop ? r.loop.status === 'paused' || r.loop.status === 'waiting' || r.loop.status === 'failed' : r.status === 'error')

/* ---------- the view ---------- */

export const WorkflowsView = () => {
  const sel = useApp((s) => s.wfSel)
  const list = useApp((s) => s.workflows)
  useEffect(() => void refreshWorkflows(), [])
  if (sel.id === 'new') return <NewLoop />
  const w = list.find((x) => x.id === sel.id)
  return w ? <LoopPage key={w.id} initial={w} /> : <Home />
}

/** What a loop does, in a few words (the list's second line). */
function whenLine(w: Workflow): string {
  if (w.error) return t("Can't read the recipe")
  if (w.source?.kind === 'slack') return `Slack · ${slackWhen(w.source)}`
  if (w.source?.kind === 'github') return `GitHub · ${githubWhen(w.source)}`
  if (w.source) return t('{tracker} · new {what} for me', { tracker: tracker(w.source.kind), what: w.source.types.join(', ') || t('issue') })
  if (w.on) return t('After {event}', { event: ON[w.on] })
  if (w.schedule) return PRESETS.find(([, c]) => c === w.schedule)?.[0] ?? w.schedule
  return t('When you run it')
}

function LoopList() {
  const list = useApp((s) => s.workflows)
  const states = useApp((s) => s.loopStates)
  const row = (w: Workflow) => {
    const runs = w.runs ?? []
    const live = runs.find((r) => r.loop?.status === 'running' || r.status === 'running')
    const waiting = runs.find((r) => r.loop?.status === 'waiting')
    const paused = states[w.id]?.paused
    const n = runs.filter(needsYou).length
    const c = w.error || paused ? '--err' : waiting ? '--warn' : w.enabled ? '--ok' : ''
    const sub = paused ? t('Paused: {why}', { why: paused }) : live ? (live.loop?.item ? t('Working on {ref}', { ref: live.loop.item.ref }) : t('Working')) : waiting?.loop?.resumeAt ? t('Waiting for {time}', { time: clock(waiting.loop.resumeAt) }) : whenLine(w)
    return (
      <button key={w.id} className="lp-li" onClick={() => openWorkflow(w.id)}>
        <i className={live ? 'd run' : c ? 'd' : 'd off'} style={c ? { ['--c' as any]: `var(${c})` } : undefined} />
        <span className="t"><span>{w.name}</span><small className={paused ? 'e' : waiting ? 'w' : ''}>{sub}</small></span>
        {isLoop(w) && <G d={I.loop} cls="lp-mark" />}
        {n > 0 && <b className="n">{n}</b>}
      </button>
    )
  }
  const on = list.filter((w) => w.enabled && (w.schedule || w.on || w.source))
  const rest = list.filter((w) => !on.includes(w))
  return (
    <nav className="lp-list" aria-label={t('Loops')}>
      <div className="hd"><b>{t('Loops')}</b><button className="plus" title={t('New loop')} aria-label={t('New loop')} onClick={() => startNew()}><G d={I.plus} /></button></div>
      <button className="lp-li on"><i className="d" style={{ ['--c' as any]: 'var(--text)' }} /><span className="t"><span>{t('Overview')}</span></span></button>
      {on.length > 0 && <div className="lp-grp">{t('On')}</div>}
      {on.map(row)}
      {rest.length > 0 && <div className="lp-grp">{t('On demand or off')}</div>}
      {rest.map(row)}
      <div className="foot" title={t('One Markdown file per loop; edit them by hand if you like.')}>~/those-guys/recipes</div>
    </nav>
  )
}

/* ---------- home ---------- */

function Home() {
  const list = useApp((s) => s.workflows)
  const inbox = useApp((s) => s.inbox)
  const states = useApp((s) => s.loopStates)
  const waiting = inbox.filter((x) => !x.read && x.loopId)
  const recent = list.flatMap((w) => (w.runs ?? []).map((r) => ({ r, w }))).sort((a, b) => b.r.at - a.r.at).slice(0, 8)
  const paused = list.filter((w) => states[w.id]?.paused)
  return (
    <div className="view lp">
      <LoopList />
      <div className="lp-home">
        <div className="hh"><h3>{t('Overview')}</h3><span className="grow" /><button className="lp-btn pri" onClick={() => startNew()}><G d={I.plus} />{t('New loop')}</button></div>
        <SessionLoops />
        {!list.length ? (
          <div className="lp-empty">
            <p>{t('A loop takes care of something on its own: a trigger starts it, an agent works on it, and it goes again until its checks pass. Then it tells you, often with a draft PR.')}</p>
            <Templates />
          </div>
        ) : (
          <>
            <div className="lp-sec"><h4>{t('Needs you')}</h4><small>{waiting.length + paused.length || ''}</small></div>
            {paused.map((w) => (
              <div key={w.id} className="lp-row"><i className="d" style={{ ['--c' as any]: 'var(--err)' }} /><div className="t">{t('{loop} paused itself', { loop: w.name })}<small>{states[w.id]?.paused}</small></div>
                <div className="a"><button className="link" onClick={() => void call('loops:resume', w.id)}>{t('Turn it back on')}</button></div></div>
            ))}
            {waiting.map((x) => (
              <div key={x.id} className="lp-row"><i className="d" style={{ ['--c' as any]: `var(--${x.tone})` }} /><div className="t">{x.title}{x.body && <small>{x.body}</small>}</div>
                <div className="a">
                  {x.act === 'review' && x.url && <button className="link" onClick={() => (window.open(x.url), void call('inbox:read', x.id))}>{t('Review PR')}</button>}
                  {x.act === 'keep' && x.chatId && <button className="link" onClick={() => (void call('loops:keep', x.chatId!), void call('inbox:read', x.id))}>{t('Keep going')}</button>}
                  {x.act === 'now' && x.chatId && <button className="link" onClick={() => (void call('loops:now', x.chatId!), void call('inbox:read', x.id))}>{t('Start now anyway')}</button>}
                  <button className="link q" onClick={() => (void call('inbox:read', x.id), openWorkflow(x.loopId!, x.chatId))}>{t('Open run')}</button>
                </div></div>
            ))}
            {!waiting.length && !paused.length && <p className="quiet">{t('Nothing right now.')}</p>}
            <Templates />
            <PlanUse />
            <div className="lp-sec"><h4>{t('Lately')}</h4></div>
            {recent.map(({ r, w }) => (
              <button key={r.chatId} className="lp-row as" onClick={() => openWorkflow(w.id, r.chatId)}>
                <i className="d" style={{ ['--c' as any]: `var(${runColor(r)})` }} />
                <div className="t">{r.loop?.item && <Ref it={r.loop.item} />}{runTitle(r, w)}<small>{w.name} · {r.at ? when(r.at) : t('Starting')}</small></div>
                <span className="o" style={{ ['--c' as any]: `var(${runColor(r)})` }}>{outcome(r)}</span>
              </button>
            ))}
            {!recent.length && <p className="quiet">{t('No runs yet.')}</p>}
          </>
        )}
      </div>
    </div>
  )
}

/** /loops running in chats: the app's own (it sends them) and Claude Code sessions in a terminal (read from their transcripts). */
function SessionLoops() {
  const [xs, setXs] = useState<SessionLoop[]>([])
  useEffect(() => {
    const load = () => void call('loops:sessions').then(setXs, () => {})
    load()
    const id = setInterval(load, 15_000)
    return () => clearInterval(id)
  }, [])
  if (!xs.length) return null
  const every = (x: SessionLoop) => x.watch ? t('Until it’s merged or closed') : !x.cron ? t('Self-paced') : x.recurring ? PRESETS.find(([, c]) => c === x.cron)?.[0] ?? (/^\*\/(\d+) \* \* \* \*$/.exec(x.cron)?.[1] ? t('Every {n} min', { n: x.cron.split(/[/ ]/)[1] }) : x.cron) : t('Once')
  const where = (x: SessionLoop) => x.chatId ? x.title : t('Claude Code in a terminal · {folder}', { folder: x.cwd.split(/[\\/]/).pop() || x.cwd })
  const adopt = (x: SessionLoop) => startNew({ ...blank(), name: x.prompt.slice(0, 40), prompt: x.prompt, schedule: x.cron!, projects: x.cwd ? [x.cwd] : [], enabled: true })
  return (
    <>
      <div className="lp-sec"><h4>{t('/loop in chats')}</h4><small>{xs.length}</small></div>
      {xs.map((x) => (
        <div key={x.id} className="lp-row">
          <i className="d" style={{ ['--c' as any]: x.chatId ? 'var(--ok)' : 'var(--faint)' }} />
          <div className="t">{x.prompt}<small>{[every(x), x.detail, x.next ? t('next {time}', { time: when(x.next) }) : '', where(x)].filter(Boolean).join(' · ')}</small></div>
          <div className="a">
            {x.chatId ? <>
              <button className="link" onClick={() => void revealChat(x.projectId ?? '', x.chatId!)}>{t('Open chat')}</button>
              <button className="link q" onClick={() => void call('loops:cancel', x.chatId!, x.id.slice(x.chatId!.length + 1)).then(() => setXs((v) => v.filter((y) => y.id !== x.id)))}>{t('Stop')}</button>
            </> : x.cron && x.recurring
              ? <button className="link" title={t('A /loop in a terminal stops when that session closes and after 7 days. As a loop here it keeps running.')} onClick={() => adopt(x)}>{t('Make it a loop')}</button>
              : null}
          </div>
        </div>
      ))}
    </>
  )
}

/** How much of each plan the loops use, beside your own use, and the line they stop at. */
function PlanUse() {
  const accounts = useApp((s) => s.accounts)
  const limits = useApp((s) => s.limits)
  const states = useApp((s) => s.loopStates)
  const [r5, rW] = useLoopRoom()
  const room = { five_hour: r5, seven_day: rW }
  const rows = accounts.flatMap(({ account: a }) => (['five_hour', 'seven_day'] as const).flatMap((k) => {
    const l = limits[`${a.id}:${k}`]
    if (l?.utilization == null) return []
    const reset = (l.resetsAt ?? 0) * 1000
    const loops = Object.values(states).reduce((n, s) => {
      const u = s.usage?.[`${a.id}:${k}`]
      return n + (u && Math.abs(u.reset - reset) < 10 * 60_000 ? u.used : 0)
    }, 0)
    const all = Math.round(l.utilization * 100)
    return [{ id: `${a.id}:${k}`, who: k === 'five_hour' ? acctName(a.id) : '', k, all, loops: Math.min(all, Math.round(loops)), reset }]
  }))
  if (!rows.length) return null
  return (
    <>
      <div className="lp-sec"><h4>{t('Plan use')}</h4><small>{t('loops stop at the orange line, so you keep the rest')}</small></div>
      {rows.map((r) => (
        <div key={r.id} className="lp-use">
          <span className="w">{r.who}</span><span className="kd">{r.k === 'five_hour' ? '5h' : t('week')}</span>
          <span className="lp-bar"><span className="you" style={{ width: `${r.all - r.loops}%` }} /><span className="lp" style={{ left: `${r.all - r.loops}%`, width: `${r.loops}%` }} /><span className="cap" style={{ left: `${room[r.k]}%` }} /></span>
          <span className="tx">{t('loops {n}%', { n: r.loops })} · {t('you {n}%', { n: r.all - r.loops })}{r.reset ? ` · ${r.k === 'five_hour' ? clock(r.reset) : when(r.reset)}` : ''}</span>
        </div>
      ))}
    </>
  )
}

/* ---------- templates: loops that fit the apps you connected ---------- */

type App = 'github' | 'slack' | 'jira' | 'linear'
const APP: Record<App, string> = { github: 'GitHub', slack: 'Slack', jira: 'Jira', linear: 'Linear' }
type Tpl = { apps: App[]; name: string; what: string; w: (active?: string) => Partial<Workflow> }
const fixTicket = (kind: 'jira' | 'linear'): Tpl['w'] => (active) => ({
  source: { kind, types: kind === 'jira' ? ['Bug'] : [], projects: [] }, projects: active ? [active] : [],
  onlyIf: 'a real defect with a way to reproduce it, not a question or a feature request',
  prompt: 'Fix {issue.key}: {issue.title}.\n\n{issue.description}\n\nFirst write a test that reproduces the bug and fails. Then fix the code until it passes. Don\'t change other tests.',
  until: ['A new test reproduces the bug: it fails without the fix and passes with it', 'No existing test was changed'],
  then: [{ id: 'pr', kind: 'pr' }],
})
const TEMPLATES: Tpl[] = [
  { apps: ['github', 'slack'], name: t('Morning PR digest'), what: t('Weekdays at 9, what waits on you: reviews asked of you, your PRs with new comments or failing checks, stale ones. On Slack.'),
    w: () => ({ schedule: '0 9 * * 1-5', prompt: 'Using gh, list the pull requests waiting on me across the repos I work in: reviews requested from me, my open PRs with new comments or failing checks, and my PRs with no activity for 3 days or more. Write a short digest, grouped, one line per PR with its link. If nothing waits on me, say so in one line.', then: [{ id: 'dm', kind: 'slack', to: 'me', text: '{summary}' }] }) },
  { apps: ['github'], name: t('Fix failing CI on my PRs'), what: t('Every hour on weekdays, a PR of yours with failing checks gets fixed and pushed.'),
    w: (active) => ({ schedule: '0 * * * 1-5', projects: active ? [active] : [], prompt: 'Using gh, find my open PRs in this repo whose checks fail (gh pr list --author @me, then gh pr checks). For each, check out its branch, read the failing job\'s log (gh run view --log-failed), fix the cause and push. Don\'t change a test just to make it pass. If none fail, stop.', until: ['Every failing check on my PRs was fixed and pushed, or none was failing'] }) },
  { apps: ['github', 'slack'], name: t('Address review comments'), what: t('Changes asked for on your PRs get made and answered, and you hear what changed on Slack.'),
    w: (active) => ({ schedule: '0 */2 * * 1-5', projects: active ? [active] : [], prompt: 'Using gh, find my open PRs in this repo with unresolved review comments or changes requested. For each, check out its branch, make the requested changes, reply to each comment with what changed, and push. A comment that asks something you can\'t answer from the code: leave it and list it. If there are none, stop.', then: [{ id: 'dm', kind: 'slack', to: 'me', text: '{summary}' }] }) },
  { apps: ['slack', 'github'], name: t('Answer questions in #help'), what: t('When someone mentions the app in #help, an agent answers in the thread from your repo, changing nothing.'),
    w: (active) => ({ source: { kind: 'slack', types: [], projects: [], on: 'mention', channels: ['help'], who: 'anyone' }, mode: 'review', projects: active ? [active] : [], prompt: 'Answer the question in the Slack message from this repo\'s code and docs. Read only: change nothing. Be short, and link the files you used. If you can\'t tell, say what you\'d need to know.' }) },
  { apps: ['jira', 'github'], name: t('Jira bug to draft PR'), what: t('A bug assigned to you gets a test that reproduces it, a fix and a draft PR.'), w: fixTicket('jira') },
  { apps: ['linear', 'github'], name: t('Linear issue to draft PR'), what: t('An issue assigned to you gets a test that reproduces it, a fix and a draft PR.'), w: fixTicket('linear') },
  { apps: ['slack'], name: t('Meeting follow-ups'), what: t('After each meeting, its decisions, action items and open questions, as a Slack message to you.'),
    w: () => ({ on: 'meeting-summary', prompt: 'Read the meeting\'s summary and transcript. Write its follow-ups: the decisions, the action items (with who and when, if said) and the open questions. Short, as a Slack message.', then: [{ id: 'dm', kind: 'slack', to: 'me', text: '{summary}' }] }) },
  { apps: ['github', 'slack'], name: t('Weekly release notes'), what: t('Fridays at 17:00, the week\'s merged PRs as release notes, posted in #releases.'),
    w: (active) => ({ schedule: '0 17 * * 5', projects: active ? [active] : [], prompt: 'Using gh and git, list the PRs merged into the default branch of this repo in the last 7 days. Write release notes for its users: what\'s new and what\'s fixed, one line each, grouped. Leave out internal-only changes.', then: [{ id: 'post', kind: 'slack', to: '#releases', text: '{summary}' }] }) },
]

/** Which of the template apps are connected, from You. */
function useConnected(): Record<App, boolean> | null {
  const [c, setC] = useState<Record<App, boolean> | null>(null)
  useEffect(() => void call('brain:apps').then((a) => setC({ github: typeof a.github === 'string' && a.github !== 'missing', slack: !!a.slack, jira: a.jira.length > 0, linear: !!a.linear }), () => setC({ github: false, slack: false, jira: false, linear: false })), [])
  return c
}

function Templates() {
  const conn = useConnected()
  const active = useApp((s) => s.projects.find((p) => p.id === s.active)?.path)
  if (!conn) return null
  const fits = TEMPLATES.filter((x) => x.apps.every((a) => conn[a]))
  const near = TEMPLATES.filter((x) => x.apps.filter((a) => !conn[a]).length === 1)
  const use = (x: Tpl) => startNew({ ...blank(), name: x.name, ...x.w(active) })
  const card = (x: Tpl, missing?: App) => (
    <button key={x.name} className={missing ? 'lp-tpl off' : 'lp-tpl'} onClick={() => (missing ? set({ view: 'you', youPage: 'home' }) : use(x))}>
      <span className="apps">{x.apps.map((a) => <span key={a} className="yo-mark" title={APP[a]}>{MARK[a]}</span>)}</span>
      <b>{x.name}</b><span className="tx">{x.what}</span>
      <small>{missing ? t('Connect {app} to use it', { app: APP[missing] }) : t('Use this')}</small>
    </button>
  )
  return (
    <>
      <div className="lp-sec"><h4>{t('Start from a template')}</h4><small>{fits.length ? t('picked from the apps you connected') : t('connect your apps in You for more')}</small></div>
      <div className="lp-tpls">
        {fits.map((x) => card(x))}
        <button className="lp-tpl blank" onClick={() => startNew()}><b>{t('Start blank')}</b><span className="tx">{t('Say what it should do and the chat draws it.')}</span><small>{t('New loop')}</small></button>
      </div>
      {near.length > 0 && (
        <>
          <div className="lp-sec"><h4>{t('With one more app')}</h4></div>
          <div className="lp-tpls">{near.map((x) => card(x, x.apps.find((a) => !conn[a])))}</div>
        </>
      )}
    </>
  )
}

/* ---------- a new loop: the canvas, empty or from a template, with the chat ---------- */

/** A new loop from scratch, or from `draft` (a template): the last unsaved new one goes. */
export function startNew(draft?: Workflow) {
  for (const k of ['wf:new', 'wf:new:chat', 'wf:new:sel', 'loop:new:draft']) take(k)
  if (draft) keepFor('loop:new:draft', draft)
  set({ wfSel: { id: 'new' } })
}

function NewLoop() {
  const active = useApp((s) => s.projects.find((p) => p.id === s.active)?.path)
  const [seed] = useState(() => {
    const ask = take<string>('loop:new:text') // a sentence from You: sent to the chat once
    if (ask) for (const k of ['wf:new', 'wf:new:chat', 'wf:new:sel', 'loop:new:draft']) take(k)
    return { w: peek<Workflow>('loop:new:draft') ?? { ...blank(), projects: active ? [active] : [] }, ask: ask ?? '' } // the template stays until it's saved or left
  })
  return <LoopPage key="new" initial={seed.w} isNew ask={seed.ask} onLeave={() => take('loop:new:draft')} />
}

/** The builder's answer as form fields (only what it set); a draft PR becomes the Then that opens one. */
function fromDraft(d: WorkflowDraft): Partial<Workflow> {
  const { note, draftPr, ...rest } = d
  // an empty list it sent back clears that part (no more checks, no more actions); a key it left out stays as it was
  const o = Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length && !['until', 'then', 'flagIf'].includes(k)))) as Partial<Workflow>
  if (draftPr && !o.then) o.then = [{ id: 'pr', kind: 'pr' }]
  return o
}
/** An older recipe's draft PR as its Then, so the canvas shows it and saving moves it over. */
const norm = (w: Workflow): Workflow => (w.draftPr && !w.then?.length ? { ...w, draftPr: undefined, then: [{ id: 'pr', kind: 'pr' }] } : w)

/* ---------- a loop ---------- */

type Step = 'when' | 'where' | 'do' | 'until' | 'budget' | 'then' | 'tell' | 'more'
const NAME: Record<Step, string> = { when: t('When'), where: t('Where'), do: t('Do'), until: t('Until'), budget: t('Budget'), then: t('Then'), tell: t('Tell me'), more: t('More') }

type WhereMode = 'none' | 'one' | 'several' | 'ticket'
const whereMode = (f: Workflow): WhereMode => (f.projectMap && Object.keys(f.projectMap).length ? 'ticket' : !f.projects.length ? 'none' : f.projects.length === 1 ? 'one' : 'several')

function parts(f: Workflow) {
  const s = f.source
  const whenTok = s?.kind === 'slack' ? slackWhen(s) : s?.kind === 'github' ? `GitHub: ${githubWhen(s)}` : s ? `${tracker(s.kind)} ${s.types.join(t(' or ')) || t('issue')}${s.projects.length ? ` ${t('in {keys}', { keys: s.projects.join(', ') })}` : ''}` : f.on ? ON[f.on] : f.schedule ? (PRESETS.find(([, c]) => c === f.schedule)?.[0] ?? f.schedule) : t('you run it')
  const m = whereMode(f)
  const whereTok = m === 'none' ? t('its own folder') : m === 'ticket' ? t('the ticket’s project') : m === 'one' ? project(f.projects[0])?.name ?? f.projects[0].split(/[\\/]/).pop()! : t('{n} projects, once in each', { n: f.projects.length })
  const n = (f.until?.length ?? 0) + (f.check?.trim() ? 1 : 0)
  return {
    when: whenTok, where: whereTok, do: get().accounts.some((a) => a.account.id === f.model.accountId) ? modelLabel(f.model) : t('an agent'),
    until: isLoop(f) && n ? (n === 1 ? t('1 check passes') : t('{n} checks pass', { n })) : t('once'),
    budget: f.pct5h ? t('{pct}% of my 5h window', { pct: f.pct5h }) : t('{n} turns a run', { n: f.turns ?? 12 }),
  }
}

function LoopPage({ initial: raw, isNew, ask, onLeave }: { initial: Workflow; isNew?: boolean; ask?: string; onLeave?: () => void }) {
  const initial = norm(raw)
  const tab = useApp((s) => s.loopTab)
  const [f, setF, forget] = useKept(`wf:${initial.id || 'new'}`, initial, (x) => core(x) !== core(initial))
  const upd = (p: Partial<Workflow>) => setF((x) => ({ ...x, ...p }))
  const [base, setBase] = useState(initial)
  if (core(base) !== core(initial)) {
    setBase(initial)
    if (core(f) === core(base)) setF(initial)
  }
  const dirty = isNew || core(f) !== core(initial)
  const saving = useRef<Promise<Workflow | null> | null>(null)
  const save = async (w: Workflow = f, onlyThis = false): Promise<Workflow | null> => {
    const why = !w.name.trim() ? t('Give it a name.') : !w.prompt.trim() ? t('Write what the agent should do.') : !w.model.accountId ? t('Pick an agent to run it.') : ''
    if (why) return toast(why), null
    if (saving.current) {
      const prev = await saving.current
      if (isNew) return prev
      if (onlyThis && prev) w = { ...prev, enabled: w.enabled }
    }
    const p = (async () => {
      try {
        const saved = await call('workflows:save', { ...w, schedule: w.schedule?.trim() || null, runs: undefined, modelGone: undefined, error: undefined })
        if (!onlyThis) setF(saved)
        if (isNew) (forget(), onLeave?.())
        set({ wfSel: { id: saved.id } })
        await refreshWorkflows()
        if (isNew) toast(saved.schedule || saved.on || saved.source ? t('Saved, and off. Switch it on to run on its own.') : t('Saved. Run it from here.'))
        return saved
      } catch (err) {
        toast(errText(err))
        return null
      }
    })()
    saving.current = p
    void p.then(() => saving.current === p && (saving.current = null))
    return p
  }
  const toggle = (enabled: boolean) => {
    upd({ enabled })
    if (!isNew) save({ ...initial, enabled }, true)
  }
  const del = () => confirmDlg({
    title: t('Delete “{name}”?', { name: initial.name }),
    body: t('Moves its recipe to the Trash. Its past runs stay readable here until then.'),
    yes: t('Delete loop'),
    onYes: async () => {
      await call('workflows:delete', initial.id)
      forget()
      set({ wfSel: { id: null } })
    },
  })
  const run = async (el: Element) => {
    const w = dirty ? await save() : f
    if (!w?.id) return
    if (polled(w.source)) return popAt(el, <RunOn w={w} />)
    if (isLoop(w)) {
      try {
        await call('loops:run', w.id)
        set({ loopTab: 'runs' })
      } catch (err) {
        toast(errText(err))
      }
    } else if ((await runWorkflow(w.id)).length) set({ loopTab: 'runs' })
  }
  const leave = () => (isNew ? (forget(), onLeave?.(), set({ wfSel: { id: null } })) : set({ wfSel: { id: null } }))
  const on = !!(f.schedule || f.on || f.source)
  const paused = useApp((s) => s.loopStates[initial.id]?.paused)
  const waiting = loopRuns(initial).filter(needsYou).length
  return (
    <div className="view lp" onKeyDown={(e) => { if (hot(e, 'save')) { e.preventDefault(); if (dirty) save() } }}>
      <div className="lp-page">
        <div className="lp-hdr">
          <button className="back" onClick={leave}><G d={I.back} />{t('Loops')}</button>
          <input className="ttl" value={f.name} placeholder={t('Name it')} onChange={(e) => upd({ name: e.target.value })} aria-label={t('Name')} />
          {initial.error ? <span className="status" style={{ ['--c' as any]: 'var(--err)' }}><i />{t("Can't read the recipe")}</span>
            : paused ? <span className="status" style={{ ['--c' as any]: 'var(--err)' }}><i />{t('Paused itself')}<button className="link" onClick={() => void call('loops:resume', initial.id)}>{t('Turn it back on')}</button></span>
            : initial.modelGone ? <span className="status" style={{ ['--c' as any]: 'var(--warn)' }}><i />{t('{model} is no longer available, so it runs on {fallback}.', { model: initial.modelGone, fallback: modelLabel({ ...f.model, model: 'default' }) })}</span>
            : dirty ? <span className="status" style={{ ['--c' as any]: 'var(--warn)' }}><i />{isNew ? t('Not saved yet') : t('Edited')}</span> : null}
          <span className="grow" />
          {!isNew && on && <label className="lp-tgl"><input type="checkbox" role="switch" checked={f.enabled} onChange={(e) => toggle(e.target.checked)} /><i />{f.enabled ? t('On') : t('Off')}</label>}
          {!isNew && <button className="lp-btn" onClick={() => call('workflows:reveal', initial.id)}>{t('Show recipe')}</button>}
          {!isNew && <button className="lp-btn" onClick={del}>{t('Delete')}</button>}
          <button className="lp-btn" disabled={!dirty} onClick={() => save()}>{t('Save')} <kbd>{kbd('⌘S')}</kbd></button>
          <button className="lp-btn pri" onClick={(e) => void run(e.currentTarget)}><G d={I.play} />{f.source?.kind === 'github' ? t('Run on one…') : ticketed(f.source) ? t('Run on a ticket…') : t('Run now')}</button>
        </div>
        <div className="lp-tabs">
          {(['build', 'runs', 'performance'] as const).map((k) => (
            <button key={k} aria-pressed={tab === k} onClick={() => set({ loopTab: k })}>
              {k === 'build' ? t('Build') : k === 'runs' ? t('Runs') : t('Performance')}
              {k === 'runs' && waiting > 0 && <sup>{waiting}</sup>}
            </button>
          ))}
        </div>
        {tab === 'runs' && !isNew ? <RunsTab w={initial} /> : tab === 'performance' && !isNew ? <PerfTab w={initial} /> : <BuildTab f={f} upd={upd} put={setF} saved={initial} isNew={!!isNew} ask={ask} />}
      </div>
    </div>
  )
}

/** Try the When as it's set now: the open tickets it matches, and which would start a run. */
function TryWhen({ source, onlyIf }: { source: LoopSource; onlyIf?: string }) {
  const [r, setR] = useState<{ items: { ref: string; title: string; url: string; runs: boolean }[]; more: number; error?: string } | 'busy' | null>(null)
  const go = () => (setR('busy'), call('loops:test', source, onlyIf?.trim() || undefined).then(setR, (e) => setR({ items: [], more: 0, error: errText(e) })))
  const [busyMore, setBusyMore] = useState(false)
  // the rest after the first 8, added below them
  const more = () => {
    if (!r || r === 'busy') return
    setBusyMore(true)
    call('loops:test', source, onlyIf?.trim() || undefined, r.items.length)
      .then((x) => setR({ ...x, items: [...r.items, ...x.items] }), (e) => setR({ ...r, error: errText(e) }))
      .finally(() => setBusyMore(false))
  }
  return (
    <div className="lp-try">
      <button className="lp-btn sm" disabled={r === 'busy'} onClick={go}><G d={I.play} />{r === 'busy' ? t('Checking…') : source.kind === 'github' ? t('Try it on GitHub') : t('Try it on my tickets')}</button>
      {r && r !== 'busy' && (
        <>
          {r.error && <p className="quiet">{r.error}</p>}
          {!r.error && !r.items.length && <p className="quiet">{source.kind === 'github' ? t('Nothing open on GitHub matches.') : t('No open ticket assigned to you matches.')}</p>}
          {r.items.map((x) => (
            <a key={x.ref} className={x.runs ? 'row' : 'row no'} href={x.url} target="_blank" rel="noreferrer">
              <G d={x.runs ? I.check : I.x} /><Ref it={x} /><span className="tt">{x.title}</span><small>{x.runs ? t('runs') : t('skipped')}</small>
            </a>
          ))}
          {r.more > 0 && <button className="link q more" disabled={busyMore} onClick={more}>{busyMore ? t('Checking tickets…') : t('and {n} more', { n: r.more })}</button>}
        </>
      )}
    </div>
  )
}

/** Run on… : the tickets assigned to you that its When matches, newest first. */
function RunOn({ w }: { w: Workflow }) {
  const [items, setItems] = useState<{ ref: string; title: string; kind?: string }[] | null>(null)
  const [err, setErr] = useState('')
  const [ref, setRef] = useState('')
  const gh = w.source?.kind === 'github'
  useEffect(() => void call('loops:issues', w.id).then((r) => (setItems(r.items), setErr(r.error ?? '')), (e) => setErr(errText(e))), [w.id])
  const go = async (r: string) => {
    closePop()
    try {
      await call('loops:run', w.id, r)
      set({ loopTab: 'runs' })
    } catch (e) {
      toast(errText(e))
    }
  }
  return (
    <div className="menu lp-runon">
      <b>{gh ? t('Run on one') : t('Run on a ticket')}</b>
      {items == null && !err && <p className="quiet">{t('Looking at {tracker}…', { tracker: tracker(w.source!.kind) })}</p>}
      {err && <p className="quiet">{err}</p>}
      {items?.map((x) => <button key={x.ref} className="lp-row as" onClick={() => go(x.ref)}><div className="t"><span className="k">{x.ref}</span>{x.title}</div></button>)}
      {items?.length === 0 && <p className="quiet">{gh ? t('Nothing open on GitHub matches its When.') : t('No open ticket assigned to you matches its When.')}</p>}
      {!gh && <div className="lp-inline"><input className="mono" value={ref} placeholder="API-123" onChange={(e) => setRef(e.target.value.trim().toUpperCase())} onKeyDown={(e) => e.key === 'Enter' && ref && go(ref)} /><button className="lp-btn sm" disabled={!ref} onClick={() => go(ref)}>{t('Run')}</button></div>}
    </div>
  )
}

/* ---------- Build: the loop as boxes and arrows, the open box's editor, and a chat that changes it ---------- */

type Box = { id: string; k: 'when' | 'do' | 'until' | 'then'; icon: string; label: string; title: string; sub?: string; tone: string; act?: ThenAction }
type Arrow = { a: string; b: string; tone?: 'ok' | 'fail' | 'loop'; label?: string }
const BW = 210, BH = 88, COL = 260, ROW = 124, PAD = 40
const ACT_KINDS = ['pr', 'slack', 'notify', 'agent', 'command'] as const
const actName = (k: ThenAction['kind']) => (k === 'pr' ? t('Draft PR') : k === 'slack' ? t('Slack message') : k === 'notify' ? t('Notification') : k === 'agent' ? t('Agent step') : t('Command'))
const ACT_ICON: Record<ThenAction['kind'], string> = { pr: I.pr, slack: I.chat, agent: I.bot, command: I.term, notify: I.bell }
const actTitle = (a: ThenAction) => a.kind === 'pr' ? (a.ready ? t('Open a PR') : t('Open a draft PR')) : a.kind === 'slack' ? (a.to && a.to !== 'me' ? t('Post in {channel}', { channel: `#${a.to.replace(/^#/, '')}` }) : t('Message me on Slack')) : a.kind === 'agent' ? t('Agent step') : a.kind === 'notify' ? t('Notify me on macOS') : t('Run a command')
const actSub = (a: ThenAction) => a.text?.trim().split('\n')[0] || (a.kind === 'pr' ? t('from the run’s branch') : a.kind === 'slack' ? t('its last reply') : a.kind === 'notify' ? t('the PR link, or its last reply') : t('Click to set it up'))
const line1 = (s: string, n = 70) => { const x = s.trim().split('\n')[0]; return x.length > n ? `${x.slice(0, n - 1)}…` : x }

/* Then as a tree: find an action, take it out, put it back under another. */
const walk = (xs: ThenAction[], f: (a: ThenAction, list: ThenAction[], parent?: ThenAction) => void, parent?: ThenAction) => xs.forEach((a) => (f(a, xs, parent), walk(a.ok ?? [], f, a), walk(a.fail ?? [], f, a)))
function findAct(xs: ThenAction[], id: string): ThenAction | undefined { let r: ThenAction | undefined; walk(xs, (a) => { if (a.id === id) r = a }); return r }
const inside = (a: ThenAction, id: string) => !!findAct([...(a.ok ?? []), ...(a.fail ?? [])], id)
function cut(xs: ThenAction[], id: string): ThenAction[] {
  return xs.filter((a) => a.id !== id).map((a) => ({ ...a, ...(a.ok ? { ok: cut(a.ok, id) } : {}), ...(a.fail ? { fail: cut(a.fail, id) } : {}) }))
}
function putUnder(xs: ThenAction[], parent: string | null, side: 'ok' | 'fail', x: ThenAction): ThenAction[] {
  if (!parent) return [...xs, x]
  return xs.map((a) => (a.id === parent ? { ...a, [side]: [...(a[side] ?? []), x] } : { ...a, ...(a.ok ? { ok: putUnder(a.ok, parent, side, x) } : {}), ...(a.fail ? { fail: putUnder(a.fail, parent, side, x) } : {}) }))
}
const mapAct = (xs: ThenAction[], id: string, f: (a: ThenAction) => ThenAction): ThenAction[] => xs.map((a) => (a.id === id ? f(a) : { ...a, ...(a.ok ? { ok: mapAct(a.ok, id, f) } : {}), ...(a.fail ? { fail: mapAct(a.fail, id, f) } : {}) }))
const newId = (k: string) => `${k}-${Math.random().toString(36).slice(2, 6)}`

/** The loop's boxes, arrows and where each sits: a column per stage, Then's follow-ups to the right of what they follow. */
function graph(f: Workflow) {
  const p = parts(f)
  const looped = !!(f.until?.length || f.check?.trim())
  const boxes: Box[] = [
    { id: 'when', k: 'when', icon: I.clock, label: NAME.when, title: p.when[0].toUpperCase() + p.when.slice(1), tone: '--warn' },
    { id: 'do', k: 'do', icon: I.bot, label: NAME.do, title: f.prompt.trim() ? line1(f.prompt) : t('Tell it what to do'), sub: `${p.do} · ${p.where} · ${p.budget}`, tone: '--shell' },
  ]
  const arrows: Arrow[] = [{ a: 'when', b: 'do' }]
  if (looped) {
    boxes.push({ id: 'until', k: 'until', icon: I.loop, label: NAME.until, title: p.until, sub: f.check?.trim() || f.until?.[0], tone: '--shell' })
    arrows.push({ a: 'do', b: 'until' }, { a: 'until', b: 'do', tone: 'loop', label: t('not met: again') })
  }
  const last = looped ? 'until' : 'do'
  const col: Record<string, number> = { when: 0, do: 1, until: 2 }
  const add = (xs: ThenAction[], from: string, c: number, tone?: 'ok' | 'fail') => xs.forEach((a, i) => {
    boxes.push({ id: a.id, k: 'then', icon: ACT_ICON[a.kind], label: NAME.then, title: actTitle(a), sub: actSub(a), tone: '--ok', act: a })
    arrows.push({ a: from, b: a.id, tone, label: tone === 'ok' ? t('if it works') : tone === 'fail' ? t('if it fails') : looped && from === last && i === 0 ? t('met') : undefined })
    col[a.id] = c
    add(a.ok ?? [], a.id, c + 1, 'ok')
    add(a.fail ?? [], a.id, c + 1, 'fail')
  })
  add(f.then ?? [], last, col[last] + 1)
  const cols: Box[][] = []
  boxes.forEach((b) => (cols[col[b.id]] ??= []).push(b))
  const tall = Math.max(...cols.map((c) => c?.length ?? 0))
  const pos: Record<string, [number, number]> = {}
  cols.forEach((c, i) => c?.forEach((b, j) => (pos[b.id] = f.layout?.[b.id] ?? [PAD + i * COL, PAD + ((tall - c.length) * ROW) / 2 + j * ROW])))
  return { boxes, arrows, pos }
}

/** An arrow's path from box A to box B, and where its label goes: forward on the right, back underneath, down when stacked. */
function route(A: [number, number], B: [number, number], loop: boolean): [string, number, number] {
  if (loop || B[0] + BW <= A[0]) {
    const y = Math.max(A[1], B[1]) + BH + 46, x1 = A[0] + BW / 2, x2 = B[0] + BW / 2
    return [`M${x1} ${A[1] + BH} C${x1} ${y} ${x2} ${y} ${x2} ${B[1] + BH}`, (x1 + x2) / 2, y + 2]
  }
  if (B[0] < A[0] + BW && B[1] > A[1] + BH) {
    const x1 = A[0] + BW / 2, x2 = B[0] + BW / 2
    return [`M${x1} ${A[1] + BH} C${x1} ${A[1] + BH + 30} ${x2} ${B[1] - 30} ${x2} ${B[1]}`, x1 + 36, (A[1] + BH + B[1]) / 2]
  }
  const x1 = A[0] + BW, y1 = A[1] + BH / 2, x2 = B[0], y2 = B[1] + BH / 2, m = Math.max(40, (x2 - x1) / 2)
  return [`M${x1} ${y1} C${x1 + m} ${y1} ${x2 - m} ${y2} ${x2} ${y2}`, (x1 + x2) / 2, (y1 + y2) / 2 - 7]
}

type Sel = string | 'settings' | null

function BuildTab({ f, upd, put, saved, isNew, ask }: { f: Workflow; upd: (p: Partial<Workflow>) => void; put: (w: Workflow) => void; saved: Workflow; isNew: boolean; ask?: string }) {
  const [sel, setSel] = useKept<Sel>(`wf:${saved.id || 'new'}:sel`, null, (x) => !!x)
  const { boxes, arrows, pos } = graph(f)
  const [live, setLive] = useState<Record<string, [number, number]>>({})
  const at = (id: string) => live[id] ?? pos[id]
  const [link, setLinkState] = useState<{ from: string; x: number; y: number } | null>(null)
  const linkRef = useRef(link) // read by the pointer handlers, which can run before a render
  const setLink = (l: typeof link) => setLinkState((linkRef.current = l))
  const scroller = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ w: 900, h: 600 })
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const xs = Object.keys(pos).map(at)
  const bw = Math.max(...xs.map((p) => p[0] + BW)) + PAD
  const bh = Math.max(...xs.map((p) => p[1] + BH)) + PAD + 70
  const sc = Math.max(0.75, Math.min(1, (box.w - 8) / bw, (box.h - 70) / bh))
  // the board's pan (x, y) and zoom on top of the fit (z); scale = sc * z
  const [v, setV] = useState({ x: 0, y: 0, z: 1 })
  const scale = sc * v.z
  const scRef = useRef(sc)
  scRef.current = sc
  /** Zoom by `k` keeping the board point under (cx, cy), in the board's own pixels, where it is. */
  const zoomAt = (k: number, cx: number, cy: number) => setV((o) => {
    const s0 = scRef.current * o.z, z = Math.min(2 / scRef.current, Math.max(0.3 / scRef.current, o.z * k)), s1 = scRef.current * z
    return { z, x: cx - ((cx - o.x) * s1) / s0, y: cy - ((cy - o.y) * s1) / s0 }
  })
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    // pinch (ctrlKey on a trackpad) or ⌘/ctrl + wheel zooms at the pointer; any other wheel or two-finger scroll pans
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top)
      else setV((o) => ({ ...o, x: o.x - e.deltaX, y: o.y - e.deltaY }))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])
  const point = (e: { clientX: number; clientY: number }) => {
    const r = scroller.current!.querySelector('.lp-inner')!.getBoundingClientRect()
    return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale] as [number, number]
  }
  const drag = useRef<{ id: string; dx: number; dy: number; moved: boolean; to?: [number, number] } | null>(null)
  const down = (e: React.PointerEvent, id: string) => {
    if ((e.target as HTMLElement).closest('.port')) {
      e.stopPropagation()
      const [x, y] = point(e)
      return setLink({ from: id, x, y })
    }
    const [x, y] = point(e)
    drag.current = { id, dx: x - at(id)[0], dy: y - at(id)[1], moved: false }
  }
  const pan = useRef<{ x: number; y: number; l: number; t: number } | null>(null)
  const grab = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('[data-box], .lp-arrows .hit, .lp-drop') || e.button !== 0) return
    setSel(null)
    setSpot(null)
    const el = scroller.current!
    pan.current = { x: e.clientX, y: e.clientY, l: v.x, t: v.y }
    el.setPointerCapture(e.pointerId)
    el.classList.add('panning')
  }
  const move = (e: React.PointerEvent) => {
    const p = pan.current
    if (p) {
      setV((o) => ({ ...o, x: p.l + e.clientX - p.x, y: p.t + e.clientY - p.y }))
      return
    }
    const l = linkRef.current
    if (l) {
      const [x, y] = point(e)
      return setLink({ ...l, x, y })
    }
    const d = drag.current
    if (!d) return
    const [x, y] = point(e)
    d.moved = true
    const to: [number, number] = [Math.max(0, Math.round(x - d.dx)), Math.max(0, Math.round(y - d.dy))]
    d.to = to
    setLive((l) => ({ ...l, [d.id]: to }))
  }
  const up = (e: React.PointerEvent) => {
    if (pan.current) return void ((pan.current = null), scroller.current!.classList.remove('panning'))
    const l = linkRef.current
    if (l) {
      const to = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-box]')?.dataset.box
      setLink(null)
      if (to) connect(l.from, to)
      else if (Math.hypot(l.x - at(l.from)[0] - BW, l.y - at(l.from)[1] - BH / 2) > 30 && canStart(l.from)) setSpot({ from: l.from, x: l.x, y: l.y })
      return
    }
    const d = drag.current
    drag.current = null
    if (!d) return
    if (!d.moved) return setSel(d.id)
    upd({ layout: { ...f.layout, [d.id]: d.to! } })
    setLive({})
  }
  // an arrow into an action moves it: under another action (if it works), or onto the loop's end (alongside the rest)
  const end = f.until?.length || f.check?.trim() ? 'until' : 'do'
  const canStart = (from: string) => !!findAct(f.then ?? [], from) || from === end || (toast(t('Actions start from {box}, or from another action.', { box: NAME[end as Step] })), false)
  const connect = (from: string, to: string) => {
    const x = findAct(f.then ?? [], to)
    if (!x || from === to || inside(x, from) || !canStart(from)) return
    upd({ then: putUnder(cut(f.then ?? [], to), findAct(f.then ?? [], from) ? from : null, 'ok', x) })
  }
  // the ball dropped on empty space: pick a step, made there and run after `from`
  const [spot, setSpot] = useState<{ from: string; x: number; y: number } | null>(null)
  const addAt = (kind: ThenAction['kind']) => {
    const d = spot!
    const x: ThenAction = { id: newId(kind), kind, ...(kind === 'slack' ? { to: 'me' } : {}) }
    upd({ then: putUnder(f.then ?? [], findAct(f.then ?? [], d.from) ? d.from : null, 'ok', x), layout: { ...f.layout, [x.id]: [Math.max(0, Math.round(d.x)), Math.max(0, Math.round(d.y - BH / 2))] } })
    setSpot(null)
    setSel(x.id)
  }
  const flip = (r: Arrow) => {
    const x = findAct(f.then ?? [], r.b)
    if (!x || !findAct(f.then ?? [], r.a) || !r.tone || r.tone === 'loop') return
    upd({ then: putUnder(cut(f.then ?? [], r.b), r.a, r.tone === 'ok' ? 'fail' : 'ok', x) })
  }
  const addAct = (kind: ThenAction['kind']) => {
    const x: ThenAction = { id: newId(kind), kind, ...(kind === 'slack' ? { to: 'me' } : {}) }
    upd({ then: [...(f.then ?? []), x] })
    setSel(x.id)
  }
  const drop = (id: string) => {
    upd({ then: cut(f.then ?? [], id), layout: f.layout && Object.fromEntries(Object.entries(f.layout).filter(([k]) => k !== id)) })
    setSel(null)
  }
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable]')) return
      if ((e.key === 'Backspace' || e.key === 'Delete') && sel && findAct(f.then ?? [], sel)) (e.preventDefault(), drop(sel))
      if (e.key === 'Escape') (spot ? setSpot(null) : sel && setSel(null))
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  })
  const [sideW, setSideW] = useState(() => Number(localStorage.getItem('lp-side')) || 380)
  // the side panel's left edge, dragged: its width, kept for next time
  const resizeSide = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const grip = e.currentTarget, box = grip.closest('.lp-canvas')!.getBoundingClientRect()
    grip.setPointerCapture(e.pointerId)
    let w = sideW
    const move = (m: PointerEvent) => setSideW((w = Math.round(Math.min(Math.max(box.right - m.clientX, 300), box.width - 320))))
    const up = () => { grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); localStorage.setItem('lp-side', String(w)) }
    grip.addEventListener('pointermove', move)
    grip.addEventListener('pointerup', up)
  }
  const MARKER: Record<string, string> = { n: 'var(--faint)', ok: 'var(--ok)', fail: 'var(--err)', loop: 'var(--shell)' }
  return (
    <div className="lp-canvas" style={{ ['--side' as any]: `${sideW}px` }}>
      <div className="lp-cvwrap">
        <div className="lp-cv" ref={scroller} style={{ backgroundPosition: `${v.x}px ${v.y}px`, backgroundSize: `${20 * scale}px ${20 * scale}px` }} onPointerMove={move} onPointerUp={up} onPointerLeave={up} onPointerDown={grab}>
          <div>
            <div className="lp-inner" style={{ width: bw, height: bh, transform: `translate(${v.x}px, ${v.y}px) scale(${scale})` }}>
              <svg className="lp-arrows" width={bw} height={bh}>
                <defs>{Object.entries(MARKER).map(([k, c]) => <marker key={k} id={`lp-ah-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" style={{ fill: c }} /></marker>)}</defs>
                {arrows.map((r) => {
                  const [d, lx, ly] = route(at(r.a), at(r.b), r.tone === 'loop')
                  return (
                    <g key={`${r.a}>${r.b}`}>
                      <path className={`e ${r.tone ?? ''}`} d={d} markerEnd={`url(#lp-ah-${r.tone ?? 'n'})`} />
                      <path className="hit" d={d} onClick={() => flip(r)}><title>{r.tone === 'ok' || r.tone === 'fail' ? t('Click: run it only if this worked, or only if it failed') : ''}</title></path>
                      {r.label && <text className={r.tone ?? ''} x={lx} y={ly} textAnchor="middle">{r.label}</text>}
                    </g>
                  )
                })}
                {link && (() => { const A = at(link.from); return <path className="e" strokeDasharray="4 4" d={`M${A[0] + BW} ${A[1] + BH / 2} C${A[0] + BW + 60} ${A[1] + BH / 2} ${link.x - 60} ${link.y} ${link.x} ${link.y}`} /> })()}
              </svg>
              {boxes.map((b) => (
                <div key={b.id} data-box={b.id} className={sel === b.id ? 'lp-box on' : 'lp-box'} style={{ left: at(b.id)[0], top: at(b.id)[1], ['--c' as any]: `var(${b.tone})` }} onPointerDown={(e) => down(e, b.id)}>
                  {b.id !== 'when' && <span className="in" />}
                  <div className="lb"><span className="ic"><G d={b.icon} /></span>{b.label}</div>
                  <div className="t">{b.title}</div>
                  {b.sub && <div className="s">{b.sub}</div>}
                  <span className="port" title={t('Drag onto an action, or onto empty space for a new step')} />
                </div>
              ))}
              {spot && (
                <div className="menu lp-drop" style={{ left: spot.x, top: spot.y }}>
                  <b>{t('Then')}</b>
                  {ACT_KINDS.map((k) => <button key={k} onClick={() => addAt(k)}><i><G d={ACT_ICON[k]} /></i>{actName(k)}</button>)}
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="lp-zoom">
          <button title={t('Zoom out')} aria-label={t('Zoom out')} onClick={() => zoomAt(1 / 1.2, box.w / 2, box.h / 2)}><G d="M5 12h14" /></button>
          <button className="pct" title={t('Fit')} onClick={() => setV({ x: 0, y: 0, z: 1 })}>{Math.round(scale * 100)}%</button>
          <button title={t('Zoom in')} aria-label={t('Zoom in')} onClick={() => zoomAt(1.2, box.w / 2, box.h / 2)}><G d="M12 5v14M5 12h14" /></button>
        </div>
        <div className="lp-add">
          <span>{t('Add')}</span>
          {ACT_KINDS.map((k) => <button key={k} onClick={() => addAct(k)}><G d={ACT_ICON[k]} />{actName(k)}</button>)}
          <i />
          <button aria-pressed={sel === 'settings'} onClick={() => setSel('settings')}><G d={I.bell} />{t('Tell me & memory')}</button>
        </div>
      </div>
      <aside className="lp-side">
        <div className="lp-grip" role="separator" aria-orientation="vertical" title={t('Drag to resize')} onPointerDown={resizeSide} />
        {sel ? <Side id={sel} f={f} upd={upd} saved={saved} close={() => setSel(null)} drop={drop} /> : <BuildChat f={f} upd={upd} put={put} saved={saved} isNew={isNew} ask={ask} />}
      </aside>
    </div>
  )
}

/** The open box's editor, where the chat is, with how that part did in recent runs. */
function Side({ id, f, upd, saved, close, drop }: { id: string; f: Workflow; upd: (p: Partial<Workflow>) => void; saved: Workflow; close: () => void; drop: (id: string) => void }) {
  const a = findAct(f.then ?? [], id)
  const sec = (k: Step, head = true) => <div key={k} className="lp-sec2">{head && <h4>{NAME[k]}</h4>}<StepEditor k={k} f={f} upd={upd} saved={saved} /></div>
  const title = a ? actTitle(a) : id === 'settings' ? t('Tell me & memory') : NAME[id as Step]
  return (
    <div className="lp-sidein">
      <div className="lp-sidehd"><b>{title}</b><span className="grow" />{a && <button className="link q" onClick={() => drop(a.id)}>{t('Remove')}</button>}<button className="lp-back" onClick={close}><G d={I.chat} />{t('Back to chat')}</button></div>
      <div className="lp-sidebody">
        {a ? <ActionEditor a={a} f={f} put={(x) => upd({ then: mapAct(f.then ?? [], a.id, () => x) })} />
          : id === 'do' ? [sec('do'), sec('where'), sec('budget')]
          : id === 'settings' ? [sec('tell'), sec('more')]
          : sec(id as Step, false)}
        {!isSettings(id) && <StepStats k={a ? 'then' : (id as Step)} w={saved} f={f} />}
      </div>
    </div>
  )
}
const isSettings = (id: string) => id === 'settings'

/** Suggest checks: the loop's agent reads the project (read-only) and proposes Done-when lines and a test command, each added with a click. */
function SuggestChecks({ f, upd }: { f: Workflow; upd: (p: Partial<Workflow>) => void }) {
  const [busy, setBusy] = useState(false)
  const [got, setGot] = useState<{ until: string[]; check?: string } | null>(null)
  const go = async () => {
    setBusy(true)
    try {
      const { runs, error, modelGone, layout, ...cur } = f
      const d = await call('workflows:build', 'Suggest the Until for this loop: 3 to 5 short checks a reviewer can verify from the diff and the command output, specific to this project and this task, and the project\'s test command as "check" if you can tell it. Change nothing else.', f.model, f.projects[0], { ...cur, schedule: f.schedule || null } as WorkflowDraft)
      setGot({ until: d.until ?? [], check: d.check?.trim() || undefined })
    } catch (e) {
      toast(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const have = new Set((f.until ?? []).map((x) => x.trim().toLowerCase()))
  const left = got?.until.filter((x) => !have.has(x.trim().toLowerCase())) ?? []
  const cmd = got?.check && got.check !== f.check?.trim() ? got.check : ''
  return (
    <div className="lp-suggest">
      {got && left.map((x) => <button key={x} className="row" onClick={() => upd({ until: [...(f.until ?? []), x] })}><G d={I.plus} /><span>{x}</span></button>)}
      {got && cmd && <button className="row" onClick={() => upd({ check: cmd })}><G d={I.plus} /><span>{t('Command:')} <code>{cmd}</code></span></button>}
      {got && !left.length && !cmd && <p className="quiet">{t('Nothing to add: it would check the same things.')}</p>}
      <div className="lp-inline">
        <button className="lp-btn sm" disabled={busy} onClick={go}><G d={I.spark} />{busy ? t('{agent} is reading the project…', { agent: acctName(f.model.accountId) }) : got ? t('Suggest again') : t('Suggest checks')}</button>
        {got && left.length > 1 && <button className="link" onClick={() => upd({ until: [...(f.until ?? []), ...left] })}>{t('Add all')}</button>}
      </div>
    </div>
  )
}

/** Which agent does a step: a picked one, or `none` (the default) with a way back to it. */
function AgentPick({ value, none, set, noReset }: { value?: ModelChoice; none: string; set: (m?: ModelChoice) => void; noReset?: boolean }) {
  return (
    <div className="lp-inline">
      {/* the composer's model chip: logo, model, effort; the account on hover */}
      <button className="agent lp-agent" title={value ? acctName(value.accountId) : undefined} onClick={(e) => popAt(e.currentTarget, <ModelPicker latest exclude={NO_AGY} value={value ?? null} onPick={(m) => set(m)} />)}>
        {value && <span className="ag">{acctLogo(value.accountId)}</span>}
        <span className="agt">{value ? <><b>{modelLabel(value)}</b><small>· {effortLabel(value.effort).toLowerCase()}</small></> : <b>{none}</b>}</span>
        <svg className="g cv" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
      </button>
      {value && !noReset && <button className="link q" onClick={() => set(undefined)}>{t('Reset')}</button>}
    </div>
  )
}

function ActionEditor({ a, f, put }: { a: ThenAction; f: Workflow; put: (a: ThenAction) => void }) {
  const git = whereMode(f) !== 'none'
  return (
    <>
      <p className="lead">{t('Starts when the loop is done, together with the actions beside it. An arrow out of it runs next: click the arrow to run it only if this worked, or only if it failed.')}</p>
      <Fld label={t('Does')}><Seg value={a.kind} pick={(kind) => put({ ...a, kind })} options={[['pr', t('PR')], ['slack', 'Slack'], ['notify', t('Notification')], ['agent', t('Agent step')], ['command', t('Command')]]} /></Fld>
      {a.kind === 'pr' && <Fld label={t('Open as')}><Seg value={a.ready ? 'ready' : 'draft'} pick={(v) => put({ ...a, ready: v === 'ready' || undefined })} options={[['draft', t('Draft')], ['ready', t('Ready for review')]]} /></Fld>}
      {a.kind === 'pr' && <p className="hint">{!git ? t('Needs a project with git (see Where).') : a.ready ? t('Commits what’s left, pushes the run’s branch and opens a PR ready for review with gh.') : t('Commits what’s left, pushes the run’s branch and opens a draft PR with gh.')}</p>}
      {a.kind === 'slack' && (
        <>
          <Fld label={t('To')} hint={t('me for a DM, or a #channel the app is in.')}><input value={a.to ?? 'me'} onChange={(e) => put({ ...a, to: e.target.value.trim() })} /></Fld>
          <Fld label={t('Message')} hint={t('{pr}, {summary}, {issue.key} and {issue.title} are filled in. Empty: its last reply.')}><textarea rows={4} value={a.text ?? ''} placeholder="{summary}" onChange={(e) => put({ ...a, text: e.target.value })} /></Fld>
        </>
      )}
      {a.kind === 'notify' && <Fld label={t('Says')} hint={t('A macOS notification; clicking it opens the run. {pr}, {summary}, {issue.key} and {issue.title} are filled in. Empty: the PR link, or its last reply.')}><input value={a.text ?? ''} placeholder={t('PR ready: {pr}')} onChange={(e) => put({ ...a, text: e.target.value })} /></Fld>}
      {a.kind === 'agent' && <Fld label={t('Agent')} hint={a.model ? t('Its own chat in the run’s folder, told what the run did.') : t('The run’s own agent, in the same chat.')}><AgentPick value={a.model} none={t('Same as the loop')} set={(model) => put({ ...a, model })} /></Fld>}
      {a.kind === 'agent' && <Fld label={t('One more instruction')} hint={t('Fails when its turn ends in an error.')}><textarea rows={4} value={a.text ?? ''} placeholder={t('Comment the PR link on the ticket')} onChange={(e) => put({ ...a, text: e.target.value })} /></Fld>}
      {a.kind === 'command' && <Fld label={t('Command')} hint={t('Run in the run’s folder; it fails on a non-zero exit.')}><input className="mono" value={a.text ?? ''} placeholder="bun run deploy:preview" onChange={(e) => put({ ...a, text: e.target.value })} /></Fld>}
    </>
  )
}

/** Which parts a change touched, in words: "When and Then". */
function touched(a: Workflow, b: Workflow): string {
  const k: [Step, (w: Workflow) => unknown][] = [['when', (w) => [w.source, w.schedule, w.on, w.onlyIf, w.backlog]], ['where', (w) => [w.projects, w.projectMap]], ['do', (w) => [w.prompt, w.model, w.mode]], ['until', (w) => [w.until, w.check, w.acceptance]], ['budget', (w) => [w.turns, w.pct5h, w.pctWeek]], ['then', (w) => w.then], ['tell', (w) => [w.notifyPause, w.flagIf]]]
  const names = k.filter(([, f]) => JSON.stringify(f(a)) !== JSON.stringify(f(b))).map(([s]) => NAME[s])
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} ${t('and')} ${names.at(-1)}` : names[0] ?? ''
}

type Said = { me?: boolean; text: string; undo?: Workflow }

/** A chat beside the canvas: say what to change and the picked agent rewrites the loop (Undo puts it back). */
function BuildChat({ f, upd, put, saved, isNew, ask }: { f: Workflow; upd: (p: Partial<Workflow>) => void; put: (w: Workflow) => void; saved: Workflow; isNew: boolean; ask?: string }) {
  const [msgs, setMsgs] = useKept<Said[]>(`wf:${saved.id || 'new'}:chat`, [], (x) => x.length > 0)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [model, setModel] = useState<ModelChoice | null>(() => {
    const a = get().accounts.find((x) => x.account.id === f.model.accountId)
    return a && a.account.provider !== 'antigravity' ? f.model : defaultModel(NO_AGY)
  })
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => void end.current?.scrollIntoView({ block: 'end' }), [msgs.length, busy]) // void: new Chrome returns a promise, and React would call it as the cleanup
  const send = async (say: string) => {
    if (!say.trim() || busy) return
    if (!model) return toast(t('Pick an agent to build with.'))
    setMsgs((m) => [...m, { me: true, text: say.trim() }])
    setText('')
    setBusy(true)
    try {
      const { runs, error, modelGone, layout, ...cur } = f
      const d = await call('workflows:build', say, model, f.projects[0], f.prompt.trim() ? ({ ...cur, schedule: f.schedule || null } as WorkflowDraft) : undefined) // a new loop has no prompt yet: build from scratch
      const next = { ...f, ...fromDraft(d), name: f.name.trim() || d.name }
      const what = touched(f, next)
      setMsgs((m) => [...m, { text: d.note || (what ? t('Changed {parts}.', { parts: what }) : t('Nothing to change there.')), undo: what ? f : undefined }])
      if (what || next.name !== f.name) put(next)
    } catch (err) {
      setMsgs((m) => [...m, { text: errText(err) }])
    } finally {
      setBusy(false)
    }
  }
  const asked = useRef(false)
  useEffect(() => void (ask?.trim() && !asked.current && ((asked.current = true), send(ask))), [])
  const empty = !f.prompt.trim()
  return (
    <div className="lp-chatc">
      <div className="lp-msgs">
        <p className="lp-ai">{empty ? t('What should this loop do? Say it in a sentence, like “when CI fails on my PR, fix it and push”, and I’ll draw it. Then move things around, or click a box to change it by hand.') : t('Tell me what to change, like “also tell me on Slack”, “if the PR fails, message me” or “at most 5% of my 5h window”. Or click a box to change it by hand.')}</p>
        {msgs.map((m, n) => m.me ? <div key={n} className="u"><div className="ub">{m.text}</div></div> : (
          <div key={n} className="lp-ai">{m.text}{m.undo && <div className="lp-chg"><G d={I.check} />{t('Canvas updated')}<span className="grow" /><button className="link q" onClick={() => (put(m.undo!), setMsgs((x) => x.map((y, i) => (i === n ? { ...y, undo: undefined } : y))))}>{t('Undo')}</button></div>}</div>
        ))}
        {busy && <p className="lp-ai q">{t('Changing it…')}</p>}
        <div ref={end} />
      </div>
      <div className="comp" style={{ ['--ac' as any]: 'var(--shell)' }}>
        <textarea rows={1} value={text} disabled={busy} aria-label={t('Change the loop in your own words')} placeholder={t('Change the loop in your own words')} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(text) } }} />
        <div className="crow">
          <button className="agent" title={t('The agent that changes the loop')} onClick={(e) => popAt(e.currentTarget, <ModelPicker exclude={NO_AGY} value={model} onPick={setModel} />)}>
            <span className="ag">{model && acctLogo(model.accountId)}</span>
            <span className="agt">{model ? <><b>{modelLabel(model)}</b><small>· {effortLabel(model.effort).toLowerCase()}</small></> : <b>{t('Pick an agent')}</b>}</span>
            <svg className="g cv" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
          </button>
          <span className="grow" />
          <span className={`sendpair${text.trim() ? ' ready' : ''}`}>
            <button className="sendb" disabled={busy} onClick={() => send(text)} aria-label={t('Send')} title={t('Send')}><svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 19V5M6 11l6-6 6 6" /></svg></button>
          </span>
        </div>
      </div>
    </div>
  )
}

const csv = (xs?: string[]) => (xs ?? []).join(', ')
const fromCsv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean)

/** A list of short lines: edit, remove, add. */
function Lines({ items, set: put, placeholder, add }: { items: string[]; set: (xs: string[]) => void; placeholder: string; add: string }) {
  const [draft, setDraft] = useState('')
  const push = () => draft.trim() && (put([...items, draft.trim()]), setDraft(''))
  return (
    <div className="lp-lines">
      {items.map((x, n) => (
        <div key={n} className="item">
          <input value={x} onChange={(e) => put(items.map((y, m) => (m === n ? e.target.value : y)))} onBlur={() => !x.trim() && put(items.filter((_, m) => m !== n))} />
          <button className="rm" aria-label={t('Remove')} onClick={() => put(items.filter((_, m) => m !== n))}><G d={I.x} /></button>
        </div>
      ))}
      <div className="item add"><G d={I.plus} /><input value={draft} placeholder={items.length ? add : placeholder} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && push()} onBlur={push} /></div>
    </div>
  )
}

const Seg = <T extends string>({ value, options, pick }: { value: T; options: [T, string][]; pick: (v: T) => void }) => (
  <div className="lp-seg" role="radiogroup">{options.map(([v, l]) => <button key={v} role="radio" aria-checked={value === v} onClick={() => pick(v)}>{l}</button>)}</div>
)
const Fld = ({ label, children, hint }: { label?: string; children: ReactNode; hint?: ReactNode }) => (
  <div className="lp-fld">{label && <div className="lp-fl">{label}</div>}{children}{hint && <p className="hint">{hint}</p>}</div>
)
const Check = ({ on, set: put, children, hint }: { on: boolean; set: (v: boolean) => void; children: ReactNode; hint?: string }) => (
  <label className="lp-check"><input type="checkbox" checked={on} onChange={(e) => put(e.target.checked)} /><span>{children}{hint && <small>{hint}</small>}</span></label>
)

function StepEditor({ k, f, upd, saved }: { k: Step; f: Workflow; upd: (p: Partial<Workflow>) => void; saved: Workflow }) {
  const projects = useApp((s) => s.projects)
  const active = useApp((s) => s.projects.find((p) => p.id === s.active)?.path)
  const limits = useApp((s) => s.limits)
  const [r5, rW] = useLoopRoom()
  const next = useNext(f.schedule)
  const prompt = useRef<HTMLTextAreaElement>(null)
  if (k === 'when') {
    const kind = f.source ? f.source.kind : f.on ? 'meeting' : f.schedule != null ? 'schedule' : 'hand'
    const src = ticketed(f.source) ? f.source : { kind: 'jira' as const, types: [], projects: [] }
    return (
      <>
        <p className="lead">{t('What starts a run.')}</p>
        <Fld><Seg value={kind} pick={(v) => upd(v === 'hand' ? { schedule: null, on: null, source: null } : v === 'schedule' ? { schedule: f.schedule ?? '0 9 * * 1-5', on: null, source: null } : v === 'meeting' ? { on: f.on ?? 'meeting-summary', schedule: null, source: null }
          : v === 'slack' ? { source: f.source?.kind === 'slack' ? f.source : { kind: 'slack', types: [], projects: [], on: 'react', emoji: 'robot_face', who: 'me', channels: [] }, schedule: null, on: null, projectMap: undefined }
          : v === 'github' ? { source: f.source?.kind === 'github' ? f.source : { kind: 'github', types: [], projects: [], event: 'issue', repos: [] }, schedule: null, on: null, projectMap: undefined }
          : { source: { ...src, kind: v, types: v === 'linear' ? [] : src.types }, schedule: null, on: null })}
          options={[['hand', t('By hand')], ['schedule', t('Schedule')], ['meeting', t('After a meeting')], ['jira', 'Jira'], ['linear', 'Linear'], ['github', 'GitHub'], ['slack', 'Slack']]} /></Fld>
        {kind === 'schedule' && (
          <Fld label={t('Schedule')} hint={next?.error ?? (next?.at ? t('Next: {when}. Runs only while the app is open.', { when: when(next.at) }) : next ? t('Never fires.') : ' ')}>
            <div className="lp-inline">
              <input className="mono" value={f.schedule ?? ''} aria-label={t('Cron schedule')} placeholder={t('minute hour day month weekday')} onChange={(e) => upd({ schedule: e.target.value })} />
              <select value="" aria-label={t('Schedule presets')} onChange={(e) => e.target.value && upd({ schedule: e.target.value })}>
                <option value="">{t('Presets')}</option>
                {PRESETS.map(([label, cron]) => <option key={cron} value={cron}>{label}</option>)}
              </select>
            </div>
          </Fld>
        )}
        {kind === 'meeting' && (
          <Fld label={t('After')} hint={t('Runs after every meeting, with the meeting’s folder in the prompt.')}>
            <select value={f.on ?? 'meeting-summary'} onChange={(e) => upd({ on: e.target.value as MeetingEvent })}>
              <option value="meeting-summary">{t('Its summary is written')}</option>
              <option value="meeting-transcript">{t('Its recording stops')}</option>
            </select>
          </Fld>
        )}
        {f.source?.kind === 'slack' && <SlackWhen f={f} upd={upd} />}
        {f.source?.kind === 'github' && <GithubWhen f={f} upd={upd} />}
        {ticketed(f.source) && <Tracked kind={f.source.kind} />}
        {f.source && (
          <>
            {ticketed(f.source) && <Fld label={t('A ticket assigned to me in {tracker}, where', { tracker: tracker(f.source.kind) })} hint={f.backlog ? t('Checked every 5 minutes. The tickets already there start a run too, then each new one.') : t('Checked every 5 minutes. Only tickets new since you turned it on start a run.')}>
              {f.source.kind === 'jira' ? <JiraWhen s={f.source} put={(p) => upd({ source: { ...f.source!, ...p } })} /> : <div className="lp-inline"><span className="l">{t('Project key is')}</span><input className="mono" value={csv(f.source.projects)} placeholder={t('API, WEB (empty: any)')} onChange={(e) => upd({ source: { ...f.source!, projects: fromCsv(e.target.value.toUpperCase()) } })} /></div>}
            </Fld>}
            {polled(f.source) && <Check on={!!f.backlog} set={(backlog) => upd({ backlog: backlog || undefined })}>{f.source.kind === 'github' ? t('Also the ones already there, not only new ones') : t('Also the tickets already there, not only new ones')}</Check>}
            <Fld label={f.source.kind === 'github' ? t('And only if it is') : t('And only if the ticket is')} hint={f.source.kind === 'github' ? t('A quick yes or no on each one before the agent starts. It’s not the agent’s instructions. Empty: every one runs.') : t('A quick yes or no on each ticket before the agent starts. It’s not the agent’s instructions. Empty: every ticket runs.')}>
              <textarea rows={2} value={f.onlyIf ?? ''} placeholder={t('a real defect with a way to reproduce it, not a question or a feature request')} onChange={(e) => upd({ onlyIf: e.target.value })} />
            </Fld>
            {polled(f.source) && <TryWhen source={f.source} onlyIf={f.onlyIf} />}
          </>
        )}
      </>
    )
  }
  if (k === 'where') {
    const m = whereMode(f)
    const map = Object.entries(f.projectMap ?? {})
    const pick = (v: WhereMode) => upd(v === 'none' ? { projects: [], projectMap: undefined } : v === 'one' ? { projects: [f.projects[0] ?? active ?? projects[0]?.path].filter(Boolean) as string[], projectMap: undefined } : v === 'several' ? { projects: f.projects.length ? f.projects : projects.map((p) => p.path).slice(0, 2), projectMap: undefined } : { projects: [], projectMap: Object.keys(f.projectMap ?? {}).length ? f.projectMap : Object.fromEntries((f.source?.projects ?? ['']).filter(Boolean).map((key) => [key, active ?? projects[0]?.path ?? ''])) })
    return (
      <>
        <p className="lead">{t('Loops belong to no project unless you attach one. In a project, each run works in a fresh worktree, so your own checkout is never touched.')}</p>
        <Fld label={t('Project')}><Seg value={m} pick={pick} options={[['none', t('None')], ['one', t('One project')], ['several', t('Several')], ...(ticketed(f.source) ? [['ticket', t('From the ticket')] as [WhereMode, string]] : [])]} /></Fld>
        {m === 'none' && <p className="hint">{t('Runs in its own folder, {path}. Good for loops that work across tools rather than in a repo.', { path: `~/those-guys/workspaces/${f.id || t('its-name')}` })}</p>}
        {m === 'one' && <Fld><select value={f.projects[0]} onChange={(e) => upd({ projects: [e.target.value] })}>{projects.map((p) => <option key={p.id} value={p.path}>{p.name}</option>)}{!project(f.projects[0]) && <option value={f.projects[0]}>{f.projects[0]}</option>}</select></Fld>}
        {m === 'several' && (
          <Fld hint={t('Each run happens once in every project.')}>
            {projects.map((p) => <Check key={p.id} on={f.projects.includes(p.path)} set={(v) => upd({ projects: v ? [...f.projects, p.path] : f.projects.filter((x) => x !== p.path) })}>{p.name}</Check>)}
          </Fld>
        )}
        {m === 'ticket' && (
          <Fld label={t('Project key to project')} hint={t('A ticket from a key with no project here is skipped and listed under Runs.')}>
            {map.map(([key, path], n) => (
              <div key={n} className="lp-inline">
                <input className="mono key" value={key} onChange={(e) => upd({ projectMap: Object.fromEntries(map.map(([k2, v], m2) => (m2 === n ? [e.target.value.toUpperCase(), v] : [k2, v]))) })} />
                <span className="l">{t('to')}</span>
                <select value={path} onChange={(e) => upd({ projectMap: { ...f.projectMap, [key]: e.target.value } })}>{projects.map((p) => <option key={p.id} value={p.path}>{p.name}</option>)}{!project(path) && <option value={path}>{path}</option>}</select>
                <button className="rm" aria-label={t('Remove')} onClick={() => upd({ projectMap: Object.fromEntries(map.filter((_, m2) => m2 !== n)) })}><G d={I.x} /></button>
              </div>
            ))}
            <button className="link" onClick={() => upd({ projectMap: { ...f.projectMap, [`KEY${map.length + 1}`]: active ?? projects[0]?.path ?? '' } })}>{t('Add a project key')}</button>
          </Fld>
        )}
      </>
    )
  }
  if (k === 'do') {
    const vars = polled(f.source) ? ['{issue.key}', '{issue.title}', '{issue.description}', '{issue.url}'] : []
    const insert = (v: string) => {
      const el = prompt.current
      const at = el?.selectionStart ?? f.prompt.length
      upd({ prompt: f.prompt.slice(0, at) + v + f.prompt.slice(at) })
      requestAnimationFrame(() => el?.focus())
    }
    return (
      <>
        <p className="lead">{t('The agent that does the work, and what it’s told. Nobody answers its questions, so be specific.')}</p>
        <Fld label={t('Agent')}>
          <button className="agent lp-agent" title={acctName(f.model.accountId)} onClick={(e) => popAt(e.currentTarget, <ModelPicker latest exclude={NO_AGY} value={f.model} onPick={(model) => upd({ model })} work={f.mode} onWork={(mode) => upd({ mode })} />)}>
            <span className="ag">{acctLogo(f.model.accountId)}</span>
            <span className="agt"><b>{modelLabel(f.model)}</b><small>· {effortLabel(f.model.effort).toLowerCase()} · {MODES[f.mode] ?? f.mode}</small></span>
            <svg className="g cv" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
          </button>
        </Fld>
        <Fld label={t('Instructions')} hint={vars.length ? <>{t('Click to add a ticket field:')} {vars.map((v) => <button key={v} className="lp-var" onClick={() => insert(v)}>{v}</button>)}</> : undefined}>
          <textarea ref={prompt} className="mono lp-prompt" value={f.prompt} spellCheck={false} placeholder={t('What the agent does on each run.')} onChange={(e) => upd({ prompt: e.target.value })} />
        </Fld>
      </>
    )
  }
  if (k === 'until') {
    return (
      <>
        <p className="lead">{t('Checked after every turn from the changes and the command’s output, never from what the agent says. Not met: it goes again with the reason. Empty: it runs once.')}</p>
        <Fld label={t('Checked by')} hint={f.checker ? t('Reads the run’s folder itself, read-only, so it can verify. If it can’t answer, the cheapest model checks.') : t('The cheapest model, from the diff only. Pick an agent (Codex, say) for a second opinion that reads the code.')}><AgentPick value={f.checker} none={t('Cheapest model')} set={(checker) => upd({ checker })} /></Fld>
        <Fld label={t('Done when')}><Lines items={f.until ?? []} set={(until) => upd({ until })} placeholder={t('A new test reproduces the bug and passes')} add={t('Add a check')} /><SuggestChecks f={f} upd={upd} /></Fld>
        <Fld label={t('And this command exits 0')} hint={t('Run in the run’s folder after every turn, e.g. bun test. Empty: none.')}>
          <input className="mono" value={f.check ?? ''} placeholder="bun test" onChange={(e) => upd({ check: e.target.value })} />
        </Fld>
        {ticketed(f.source) && <Check on={!!f.acceptance} set={(acceptance) => upd({ acceptance })}>{t('Plus the ticket’s acceptance criteria, when it has any')}</Check>}
      </>
    )
  }
  if (k === 'budget') {
    const plan = limits[`${f.model.accountId}:five_hour`]?.utilization != null || limits[`${f.model.accountId}:seven_day`]?.utilization != null
    const num = (v: string, max: number) => (v.trim() ? Math.min(max, Math.max(1, Math.round(Number(v)) || 1)) : undefined)
    return (
      <>
        <p className="lead">{t('How far a run may go. At a limit it pauses with a recap; a run waiting on the plan picks up by itself when the window resets.')}</p>
        <Fld label={t('Turns per run')}><input className="lp-num" type="number" min={1} max={100} value={f.turns ?? 12} onChange={(e) => upd({ turns: num(e.target.value, 100) })} /></Fld>
        {plan ? (
          <>
            <Fld label={t('Of each 5h window, at most')}><span className="lp-inline"><input className="lp-num" type="number" min={1} max={100} value={f.pct5h ?? ''} placeholder="10" onChange={(e) => upd({ pct5h: num(e.target.value, 100) })} /><span className="l">%</span></span></Fld>
            <Fld label={t('Of the week, at most')}><span className="lp-inline"><input className="lp-num" type="number" min={1} max={100} value={f.pctWeek ?? ''} placeholder="3" onChange={(e) => upd({ pctWeek: num(e.target.value, 100) })} /><span className="l">%</span></span></Fld>
          </>
        ) : <p className="hint">{t('{account} reports no plan use (an API key, or an agent that doesn’t say), so turns are its only limit.', { account: acctName(f.model.accountId) })}</p>}
        <p className="hint">{t('No loop starts or goes on while an account is past {a}% of its 5h window or {b}% of its week: that room is kept for you (Settings → App).', { a: r5, b: rW })}</p>
      </>
    )
  }
  if (k === 'tell') {
    const prAct = ((): ThenAction | undefined => { let r: ThenAction | undefined; walk(f.then ?? [], (a) => { r ??= a.kind === 'pr' ? a : undefined }); return r })()
    const prPings = (prAct?.ok ?? []).filter((a) => a.kind === 'notify')
    return (
      <>
        <p className="lead">{t('Everything lands in the bell at the top right and on the Loops icon.')}</p>
        <Check on={!!f.notifyPause} set={(notifyPause) => upd({ notifyPause })} hint={t('When a run pauses or fails.')}>{t('A macOS notification too')}</Check>
        {prAct && <Check on={prPings.length > 0} set={(v) => upd({ then: v ? putUnder(f.then ?? [], prAct.id, 'ok', { id: newId('notify'), kind: 'notify' }) : prPings.reduce((xs, a) => cut(xs, a.id), f.then ?? []) })} hint={t('Only that, nothing else. It’s the bell step after Draft PR on the canvas.')}>{t('A macOS notification when the PR opens')}</Check>}
        <Fld label={t('Flag the result if')}><Lines items={f.flagIf ?? []} set={(flagIf) => upd({ flagIf })} placeholder={t('It touched a migration')} add={t('Add a line')} /></Fld>
      </>
    )
  }
  return <Memory id={saved.id} />
}

/** Who "me" is, as You knows it: a click opens You. */
const MeLine = ({ children }: { children: ReactNode }) => (
  <p className="hint lp-me"><button className="link q" onClick={() => set({ view: 'you', youPage: 'home' })}>{children}</button></p>
)

/** A tracker When: who "me" is there, or that it isn't connected yet. */
let jiraFieldsP: Promise<{ types: string[]; statuses: string[]; projects: string[]; reporters: string[] }> | null = null
/** A Jira When's filters, each picked from what's on Jira (a value not listed can be typed in its menu). */
function JiraWhen({ s, put }: { s: LoopSource; put: (p: Partial<LoopSource>) => void }) {
  const [o, setO] = useState<Awaited<NonNullable<typeof jiraFieldsP>> | null>(null)
  useEffect(() => void (jiraFieldsP ??= call('tasks:jiraFields').catch((e) => ((jiraFieldsP = null), Promise.reject(e)))).then(setO, () => {}), [])
  const row = (label: string, k: 'types' | 'statuses' | 'reporters' | 'projects') => (
    <div className="lp-inline"><span className="l">{label}</span><MultiPick value={s[k] ?? []} options={o?.[k]} set={(v) => put({ [k]: v })} mono={k === 'projects'} /></div>
  )
  return <>{row(t('Type is'), 'types')}{row(t('Status is'), 'statuses')}{row(t('Reported by'), 'reporters')}{row(t('Project key is'), 'projects')}</>
}
/** A button showing the picked values ("any" when none) that opens a list to tick them in. */
function MultiPick({ value, options, set: put, mono }: { value: string[]; options?: string[]; set: (v: string[]) => void; mono?: boolean }) {
  return (
    <button className={`lp-pick${mono ? ' mono' : ''}${value.length ? '' : ' any'}`} onClick={(e) => popAt(e.currentTarget, <PickMenu value={value} options={options} set={put} />)}>
      <span>{value.length ? value.join(', ') : t('any')}</span><G d={I.chevron} />
    </button>
  )
}
function PickMenu({ value, options, set: put }: { value: string[]; options?: string[]; set: (v: string[]) => void }) {
  const [on, setOn] = useState(value)
  const [q, setQ] = useState('')
  const flip = (x: string) => { const v = on.includes(x) ? on.filter((y) => y !== x) : [...on, x]; setOn(v); put(v) }
  const all = [...new Set([...on, ...(options ?? [])])].filter((x) => x.toLowerCase().includes(q.trim().toLowerCase()))
  return (
    <div className="menu lp-pickm">
      <input autoFocus value={q} placeholder={options ? t('Filter, or type one and press Enter') : t('Loading… type one and press Enter')} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && q.trim() && (on.includes(q.trim()) || flip(q.trim()), setQ(''))} />
      <div className="list">
        {all.map((x) => <label key={x} className="lp-check"><input type="checkbox" checked={on.includes(x)} onChange={() => flip(x)} /><span>{x}</span></label>)}
        {options && !all.length && <p className="quiet">{t('Nothing matches; Enter adds it.')}</p>}
      </div>
      {on.length > 0 && <button className="link q" onClick={() => (setOn([]), put([]))}>{t('Clear (any)')}</button>}
    </div>
  )
}

function Tracked({ kind }: { kind: 'jira' | 'linear' | 'slack' }) {
  const [who, setWho] = useState<string[] | null>(null)
  useEffect(() => void call('tasks:trackers').then((x) => setWho(kind === 'jira' ? x.jira.map((j) => `${j.who} (${j.name || j.site})`) : x.linear ? [x.linear] : []), () => setWho([])), [kind])
  if (who == null) return null
  return who.length
    ? <MeLine>{t('“Me” is {who} on {tracker}, from You', { who: who.join(', '), tracker: tracker(kind) })}</MeLine>
    : <div className="lp-jit"><div className="t">{t('{tracker} isn’t connected yet', { tracker: tracker(kind) })}<small>{t('Connect it in Tasks; the loop waits for it.')}</small></div><button className="lp-btn sm" onClick={() => set({ view: 'tasks' })}>{t('Open Tasks')}</button></div>
}

/** A GitHub When: what on GitHub starts a run, and in which repos. */
function GithubWhen({ f, upd }: { f: Workflow; upd: (p: Partial<Workflow>) => void }) {
  const s = f.source!
  const event = s.event ?? 'issue'
  const [login, setLogin] = useState<string | null | undefined>(undefined)
  useEffect(() => void call('brain:apps').then((a) => setLogin(typeof a.github === 'string' && a.github !== 'missing' ? a.github : null), () => setLogin(null)), [])
  const put = (p: Partial<LoopSource>) => upd({ source: { ...s, ...p } })
  return (
    <>
      {login === null && <div className="lp-jit"><span className="yo-mark">{MARK.github}</span><div className="t">{t('GitHub isn’t connected yet')}<small>{t('It goes through the GitHub CLI: install gh and run gh auth login. The loop waits for it.')}</small></div><button className="lp-btn sm" onClick={() => set({ view: 'you', youPage: 'home' })}>{t('Open You')}</button></div>}
      <Fld label={t('Start when')} hint={f.backlog ? t('Checked every 5 minutes. The ones already there start a run too, then each new one.') : t('Checked every 5 minutes. Only ones new since you turned it on start a run.')}>
        <select value={event} onChange={(e) => put({ event: e.target.value as GithubEvent })}>{GH_ON().map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select>
        {login && event !== 'pr' && event !== 'updated' && <MeLine>{t('“Me” is {who} on {tracker}, from You', { who: login, tracker: 'GitHub' })}</MeLine>}
      </Fld>
      <Fld label={t('In')} hint={event === 'pr' ? t('The repos to watch, as owner/name. Every PR opened there starts a run, in that repo’s project when it’s open here.') : event === 'updated' ? t('The repos to watch, as owner/name. Each new commit, comment or review on an open PR there starts a run, in that repo’s project when it’s open here.') : t('Repos as owner/name; empty: any. A run works in that repo’s project when it’s open here.')}>
        <input className="mono" value={csv(s.repos)} placeholder="org/api, org/web" onChange={(e) => put({ repos: fromCsv(e.target.value) })} />
      </Fld>
      <Fld label={t('With a label')} hint={t('Any of these labels; empty: any.')}>
        <input value={csv(s.labels)} placeholder="agent, bug" onChange={(e) => put({ labels: fromCsv(e.target.value) })} />
      </Fld>
      {event !== 'checks' && event !== 'changes' && ( // those are your own PRs
        <Fld label={t('Opened by')} hint={t('GitHub logins; empty: anyone. A - in front leaves one out, like -dependabot.')}>
          <input className="mono" value={csv(s.authors)} placeholder="-dependabot, -renovate" onChange={(e) => put({ authors: fromCsv(e.target.value) })} />
        </Fld>
      )}
      <Fld label={t('More filters')} hint={t('Anything else GitHub’s search takes, as you’d type it there.')}>
        <input className="mono" value={s.query ?? ''} placeholder="base:main -label:wip" onChange={(e) => put({ query: e.target.value || undefined })} />
      </Fld>
    </>
  )
}

/** A Slack When: what in Slack starts a run, where, and whose; the steps that let Slack start loops when it can't yet. */
function SlackWhen({ f, upd }: { f: Workflow; upd: (p: Partial<Workflow>) => void }) {
  const s = f.source!
  const on = s.on ?? 'react'
  const sheet = useApp((x) => x.slackSheet)
  const [slack, setSlack] = useState<SlackState | null | undefined>(undefined)
  useEffect(() => void (!sheet && call('slack:status').then(setSlack, () => setSlack(null))), [sheet])
  const put = (p: Partial<LoopSource>) => upd({ source: { ...s, ...p } })
  return (
    <>
      {slack !== undefined && !slack?.listening && (
        <div className="lp-jit">
          <span className="yo-mark">{MARK.slack}</span>
          <div className="t">{!slack ? t('Slack isn’t connected yet') : slack.error ? t('Slack stopped hearing') : t('Slack only posts so far')}<small>{t('A few steps, right here; you stay in this loop.')}</small></div>
          <button className="lp-btn pri sm" onClick={() => set({ slackSheet: true })}>{!slack ? t('Connect Slack') : slack.error ? t('Fix it') : t('Let Slack start loops')}</button>
        </div>
      )}
      <Fld label={t('Start when')}>
        <Seg value={on} pick={(v) => put({ on: v, who: s.who ?? 'me' })} options={[['react', t('I react with an emoji')], ['mention', t('Someone mentions it')], ['message', t('A new message')], ['dm', t('A DM to it')]]} />
      </Fld>
      {on === 'react' && <Fld label={t('Emoji')} hint={t('Its name in Slack, e.g. robot_face or eyes.')}><input className="mono" value={s.emoji ?? ''} placeholder="robot_face" onChange={(e) => put({ emoji: e.target.value.replace(/[:\s]/g, '') })} /></Fld>}
        <Fld label={on === 'react' ? t('Whose reaction counts') : t('Whose message counts')}>
          <Seg value={s.who ?? 'me'} pick={(who) => put({ who })} options={[['me', t('Only mine')], ['anyone', t('Anyone’s')]]} />
          {s.who === 'me' && (slack?.me ? <MeLine>{t('“Me” is @{name} on Slack, from You', { name: slack.me.name })}</MeLine> : slack && <p className="hint"><button className="link" onClick={() => set({ slackSheet: true })}>{t('Say hi to it once, so it knows which are yours')}</button></p>)}
        </Fld>
      {on !== 'dm' && (
        <Fld label={t('In')} hint={t('Only channels Those guys is in; empty: any of them. The message and who wrote it go to the agent, and the run answers in its thread.')}>
          <input value={csv(s.channels?.map((c) => `#${c}`))} placeholder="#bugs, #eng" onChange={(e) => put({ channels: fromCsv(e.target.value).map((c) => c.replace(/^#/, '').toLowerCase()) })} />
        </Fld>
      )}
    </>
  )
}

/** Notes the loop keeps between runs: read at the start of each, added to by the agent when it learns something. */
function Memory({ id }: { id: string }) {
  const [text, setText] = useState<string | null>(null)
  const [saved, setSaved] = useState('')
  useEffect(() => void (id && call('loops:memory', id).then((x) => (setText(x), setSaved(x)))), [id])
  if (!id) return <p className="lead">{t('Its memory starts once it’s saved.')}</p>
  return (
    <>
      <p className="lead">{t('Notes it keeps between runs: read at the start of each, added to when it learns something about the project. Edit them freely.')}</p>
      <textarea className="mono lp-prompt" value={text ?? ''} placeholder={t('Nothing yet.')} onChange={(e) => setText(e.target.value)} />
      <div className="lp-inline"><button className="lp-btn sm" disabled={text === saved} onClick={() => void call('loops:setMemory', id, text ?? '').then(() => (setSaved(text ?? ''), toast(t('Saved.'))))}>{t('Save memory')}</button></div>
    </>
  )
}

/** How the open step did in recent runs (the right column). */
function StepStats({ k, w, f }: { k: Step; w: Workflow; f: Workflow }) {
  const st = useApp((s) => s.loopStates[w.id])
  const runs = loopRuns(w)
  const met = runs.filter((r) => r.loop!.status === 'met')
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null)
  const rows: [string, ReactNode][] = []
  if (!runs.length && !(w.runs ?? []).length) return <div className="lp-stats"><h4>{t('In recent runs')}</h4><p className="quiet">{t('Nothing yet: its runs show up here.')}</p></div>
  if (k === 'when') {
    runs.slice(0, 5).forEach((r) => rows.push([runColor(r), <>{r.loop?.item ? <Ref it={r.loop.item} /> : null}{r.loop?.item?.title ?? when(r.at)}</>]))
    st?.skipped?.slice(0, 3).forEach((x) => rows.push(['--faint', <><span className="k">{x.ref}</span>{t('skipped: {why}', { why: x.why })}</>]))
    if (st?.paused) rows.push(['--err', t('Paused itself: {why}', { why: st.paused })])
  } else if (k === 'until') {
    rows.push(['--ok', t('Met in {n} of {total}, after {turns} turns on average', { n: met.length, total: runs.length, turns: avg(met.map((r) => r.loop!.turn)) ?? '-' })])
    const back = met.reduce((a, r) => a + Math.max(0, r.loop!.turn - 1), 0)
    if (back) rows.push(['--warn', t('Sent back {n} times before passing', { n: back })])
    runs.filter((r) => r.loop!.status === 'paused' || r.loop!.status === 'failed').slice(0, 3).forEach((r) => rows.push([runColor(r), <>{r.loop?.item ? <Ref it={r.loop.item} /> : null}{r.loop!.why}</>]))
  } else if (k === 'budget') {
    const used = avg(runs.filter((r) => r.loop!.used != null).map((r) => r.loop!.used!))
    if (used != null) rows.push(['--shell', t('About {n}% of a 5h window per run', { n: used })])
    const share = st?.usage?.[`${f.model.accountId}:five_hour`]
    if (share) rows.push(['--shell', t('{n}% of the current 5h window so far', { n: share.used })])
    runs.filter((r) => r.loop!.status === 'waiting' || /turn limit/i.test(r.loop!.why ?? '')).slice(0, 3).forEach((r) => rows.push(['--warn', r.loop!.why ?? '']))
  } else if (k === 'then') {
    const prs = runs.filter((r) => r.loop!.pr)
    rows.push(['--ok', t('{n} draft PRs opened', { n: prs.length })])
    prs.slice(0, 4).forEach((r) => rows.push(['--ok', <button className="link" onClick={() => window.open(r.loop!.pr)}>{r.loop!.item?.ref ?? r.loop!.pr}</button>]))
  } else if (k === 'do') {
    rows.push(['--shell', t('{n} turns a met run', { n: avg(met.map((r) => r.loop!.turn)) ?? '-' })])
    rows.push(['--faint', t('{n} runs so far', { n: (w.runs ?? []).length })])
  } else {
    rows.push(['--faint', t('{n} runs so far', { n: (w.runs ?? []).length })])
  }
  return (
    <div className="lp-stats">
      <h4>{t('In recent runs')}</h4>
      {rows.map(([c, x], n) => <div key={n} className="r"><i style={{ ['--c' as any]: `var(${c})` }} /><span>{x}</span></div>)}
    </div>
  )
}

/* ---------- Runs ---------- */

function RunsTab({ w }: { w: Workflow }) {
  const sel = useApp((s) => s.wfSel)
  const projects = useApp((s) => s.projects)
  const [filter, setFilter] = useState<'all' | 'needs' | 'met' | 'failed'>('all')
  const all = w.runs ?? []
  const fus = w.followUps ?? []
  const list = all.filter((r) => filter === 'all' ? true : filter === 'needs' ? needsYou(r) : filter === 'met' ? r.loop?.status === 'met' || (!r.loop && r.status === 'ok') : r.loop?.status === 'failed' || (!r.loop && r.status === 'error'))
  const fu = fus.find((r) => r.chatId === sel.chatId)
  const cur = fu ? undefined : all.find((r) => r.chatId === sel.chatId) ?? list[0]
  // the run's chat open full size, or one of its agent steps'
  const [chat, setChat] = useState<string | null>(null)
  // following up on a project's runs: its id, the form on the right
  const [follow, setFollow] = useState<string | null>(null)
  useEffect(() => void ((fu ?? cur) && loadChat((fu ?? cur)!.chatId)), [fu?.chatId, cur?.chatId])
  useEffect(() => (setChat(null), setFollow(null)), [sel.chatId])
  const count = (f: typeof filter) => all.filter((r) => f === 'needs' ? needsYou(r) : f === 'met' ? r.loop?.status === 'met' || (!r.loop && r.status === 'ok') : r.loop?.status === 'failed' || (!r.loop && r.status === 'error')).length
  if (chat && cur) return <RunChat chatId={chat} back={() => setChat(null)} />
  // grouped by project only when it runs in more than one
  const pids = [...new Set(list.map((r) => r.projectId))]
  const pname = (pid: string) => projects.find((p) => p.id === pid)?.name ?? t('Its workspace')
  const followLink = (pid: string) => <button className="lp-fulink" onClick={() => setFollow(pid)}><G d={I.chat} />{t('Follow up in chat')}</button>
  const covered = new Set(fus.flatMap((f) => f.followUp?.runs ?? []))
  const row = (r: WorkflowRun) => (
    <button key={r.chatId} className={!follow && cur?.chatId === r.chatId ? 'lp-run cur' : 'lp-run'} onClick={() => (setFollow(null), openWorkflow(w.id, r.chatId))}>
      <i className={r.loop?.status === 'running' || r.status === 'running' ? 'd run' : 'd'} style={{ ['--c' as any]: `var(${runColor(r)})` }} />
      <Ref it={r.loop?.item} />
      <span className="t"><span>{runTitle(r, w)}</span><small>{r.at ? when(r.at) : t('Starting')}{r.loop ? ` · ${r.loop.turn === 1 ? t('1 turn') : t('{n} turns', { n: r.loop.turn })}` : ''}{r.loop?.used ? ` · ${t('{n}% of 5h', { n: r.loop.used })}` : ''}{covered.has(r.chatId) && <span className="lp-fum"> · <G d={I.fu} />{t('followed up')}</span>}</small>{(r.loop?.status === 'failed' || r.loop?.status === 'stopped') && r.loop.why && <small className="why">{r.loop.why}</small>}</span>
      <span className="o" style={{ ['--c' as any]: `var(${runColor(r)})` }}>{outcome(r)}</span>
    </button>
  )
  return (
    <div className="lp-runs">
      <div className="l">
        <div className="lp-ftabs">
          {(['all', 'needs', 'met', 'failed'] as const).map((k) => (
            <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>{{ all: t('All'), needs: t('Needs you'), met: t('Met'), failed: t('Failed') }[k]}<em>{k === 'all' ? all.length : count(k)}</em></button>
          ))}
        </div>
        {!!fus.length && (
          <>
            <div className="lp-proj"><span>{t('Follow-ups')}</span></div>
            {fus.map((f) => (
              <button key={f.chatId} className={!follow && fu?.chatId === f.chatId ? 'lp-run lp-furow cur' : 'lp-run lp-furow'} onClick={() => (setFollow(null), openWorkflow(w.id, f.chatId))}>
                <G d={I.fu} />
                <span className="t"><span>{f.followUp?.title}</span><small>{f.at ? when(f.at) : t('Starting')} · {f.followUp?.runs.length === 1 ? t('1 run') : t('{n} runs', { n: f.followUp?.runs.length ?? 0 })}{f.status === 'running' || f.status === 'needs' ? <> · <span className="lp-fum">{f.status === 'needs' ? t('waiting on you') : t('working')}</span></> : ''}</small></span>
              </button>
            ))}
          </>
        )}
        {pids.length > 1
          ? pids.map((pid) => <div key={pid}><div className="lp-proj"><span>{pname(pid)}</span>{followLink(pid)}</div>{list.filter((r) => r.projectId === pid).map(row)}</div>)
          : <>{pids[0] && <div className="lp-proj"><span />{followLink(pids[0])}</div>}{list.map(row)}</>}
        {filter === 'failed' && list.some((r) => r.loop?.status === 'failed') && <button className="lp-btn lp-out lp-retryall" onClick={() => list.forEach((r) => r.loop?.status === 'failed' && void call('loops:keep', r.chatId))}><G d={I.loop} />{t('Try all again')}</button>}
        {!list.length && <p className="quiet">{all.length ? t('None here.') : t('No runs yet. Run it now, or wait for its trigger.')}</p>}
      </div>
      <div className="r">
        {follow ? <FollowUp key={follow} w={w} runs={all.filter((r) => r.projectId === follow)} ticked={list.filter((r) => r.projectId === follow && (r.loop ? r.loop.status !== 'met' : r.status !== 'ok')).map((r) => r.chatId)} project={pname(follow)} close={() => setFollow(null)} />
          : fu ? <FollowUpChat r={fu} />
          : cur ? <RunDetail r={cur} w={w} openChat={(id) => (void loadChat(id ?? cur.chatId), setChat(id ?? cur.chatId))} /> : null}
      </div>
    </div>
  )
}

/** Follow up on a project's runs: tick them, say what to do, and a session starts in that project knowing them. */
function FollowUp({ w, runs, ticked, project, close }: { w: Workflow; runs: WorkflowRun[]; ticked: string[]; project: string; close: () => void }) {
  const [on, setOn] = useState<string[]>(ticked)
  const [text, setText] = useState('')
  const [model, setModel] = useState<ModelChoice | undefined>(() => {
    const a = get().accounts.find((x) => x.account.id === w.model.accountId)
    return a && a.account.provider !== 'antigravity' ? w.model : defaultModel(NO_AGY) ?? undefined
  })
  const [busy, setBusy] = useState(false)
  const go = async () => {
    if (!model || !on.length || !text.trim()) return
    setBusy(true)
    try {
      const meta = await call('loops:followUp', w.id, on, text.trim(), model)
      await keepInSessions(meta)
      await refreshWorkflows()
      openWorkflow(w.id, meta.id)
    } catch (e) {
      toast(errText(e))
      setBusy(false)
    }
  }
  return (
    <div className="lp-detail lp-follow">
      <h3>{t('Follow up in a chat in {project}', { project })}</h3>
      <p className="lp-dtitle">{t('A new session that knows these runs: their tickets, branches, and why each stopped.')}</p>
      <div className="lp-folist">
        {runs.map((r) => (
          <label key={r.chatId} className="lp-check">
            <input type="checkbox" checked={on.includes(r.chatId)} onChange={() => setOn(on.includes(r.chatId) ? on.filter((x) => x !== r.chatId) : [...on, r.chatId])} />
            <Ref it={r.loop?.item} /><span className="tt">{runTitle(r, w)}</span><small style={{ ['--c' as any]: `var(${runColor(r)})` }}>{outcome(r)}</small>
          </label>
        ))}
      </div>
      <textarea autoFocus rows={3} value={text} placeholder={t('What should it do with them? e.g. rebase the failed ones on main and fix what’s left')} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => hot(e, 'confirm') && (e.preventDefault(), void go())} />
      <div className="lp-acts">
        <AgentPick value={model} none={t('Pick an agent')} set={(m) => m && setModel(m)} noReset />
        <span className="grow" />
        <button className="lp-btn lp-out" onClick={close}>{t('Cancel')}</button>
        <button className="lp-btn pri" disabled={busy || !model || !on.length || !text.trim()} onClick={() => void go()}><G d={I.play} />{t('Start the chat')}</button>
      </div>
    </div>
  )
}

/** A follow-up session, beside the runs: its chat, and the way to it in Sessions. */
function FollowUpChat({ r }: { r: WorkflowRun }) {
  const chat = useApp((s) => s.chats[r.chatId])
  if (!chat) return null
  const inSessions = async () => {
    const pid = chat.meta.projectId
    await openProject(pid)
    await keepInSessions(chat.meta)
    set({ view: 'sessions' })
    const ws = get().ws[pid]
    const pane = ws && Object.values(ws.panes).find((p) => p.chatId === r.chatId)
    const s = pane && ws.sessions.find((x) => x.panes.includes(pane.sid))
    if (s) switchSession(pid, s.id)
  }
  return (
    <section className="pane focus wrun lp-chat">
      <header className="ph">
        <b>{chat.meta.title}</b>
        <span className="pmeta">{modelLabel(chat.meta.model)}</span>
        <button className="lp-btn lp-out sm" onClick={() => void inSessions()}><G d={I.ext} />{t('Open in Sessions')}</button>
      </header>
      <ChatPane pid={chat.meta.projectId} chatId={r.chatId} focused />
    </section>
  )
}

function RunDetail({ r, w, openChat }: { r: WorkflowRun; w: Workflow; openChat: (chatId?: string) => void }) {
  const l = r.loop
  const head = !l ? outcome(r)
    : l.status === 'running' ? (r.status === 'needs' ? t('Waiting on you in its chat') : t('Working · turn {n}', { n: l.turn + 1 }))
    : l.status === 'paused' ? t('Paused at turn {n}', { n: l.turn })
    : l.status === 'waiting' ? (l.resumeAt ? t('Waiting until {time}', { time: clock(l.resumeAt) }) : t('Waiting'))
    : l.status === 'met' ? (l.turn === 1 ? t('Done in 1 turn') : t('Done in {n} turns', { n: l.turn }))
    : l.status === 'failed' ? t('Didn’t finish') : t('Stopped')
  return (
    <div className="lp-detail">
      <h3>{head}</h3>
      {l?.item && <p className="lp-dtitle">{l.item.title}</p>}
      <p className="lp-meta">{l?.item && <Ref it={l.item} />}{[r.at ? when(r.at) : '', l?.used ? t('{n}% of the 5h window', { n: l.used }) : ''].filter(Boolean).join(' · ')}{l?.branch && <code>{l.branch}</code>}</p>
      {!!l?.checks?.length && (
        <div className="lp-checks">
          {l.checks.map((c, n) => <div key={n} className="item"><span className={c.ok ? 'b y' : 'b n'}>{c.ok && <G d={I.check} />}</span>{c.text}</div>)}
        </div>
      )}
      {l?.why && <p className="prose">{l.why}</p>}
      {!!l?.flags?.length && <p className="prose flag">{t('Flagged: {flags}', { flags: l.flags.join('; ') })}</p>}
      {!!l?.did?.length && (
        <div className="lp-did"><h4>{t('Turn by turn')}</h4><ol>{l.did.map((d, n) => <li key={n}>{d}</li>)}</ol></div>
      )}
      {(l?.status === 'failed' || l?.status === 'stopped') && <QuickFix key={r.chatId} chatId={r.chatId} />}
      {(r.steps ?? []).map((x) => (
        <div key={x.chatId} className="lp-linked">
          <G d={I.bot} />
          <span className="t"><b>{t('Then: agent step')}</b><small>{[x.at ? when(x.at) : '', x.status === 'running' ? t('working') : x.status === 'needs' ? t('waiting on you') : x.status === 'ok' ? t('Done') : x.status === 'error' ? t('Failed') : t('Stopped')].filter(Boolean).join(' · ')}</small></span>
          <button className="lp-btn lp-out sm" onClick={() => openChat(x.chatId)}><G d={I.chat} />{t('Open its chat')}</button>
        </div>
      ))}
      {(w.followUps ?? []).filter((f) => f.followUp?.runs.includes(r.chatId)).map((f) => (
        <div key={f.chatId} className="lp-linked">
          <G d={I.fu} />
          <span className="t"><b>{t('Followed up in “{title}”', { title: f.followUp!.title })}</b><small>{[f.at ? when(f.at) : '', f.status === 'running' ? t('working') : f.status === 'needs' ? t('waiting on you') : '', (f.followUp!.runs.length === 2 ? t('with 1 other run') : f.followUp!.runs.length > 2 ? t('with {n} other runs', { n: f.followUp!.runs.length - 1 }) : '')].filter(Boolean).join(' · ')}</small></span>
          <button className="lp-btn lp-out sm" onClick={() => openWorkflow(w.id, f.chatId)}><G d={I.chat} />{t('Open it')}</button>
        </div>
      ))}
      <div className="lp-acts">
        {l?.status === 'paused' && <button className="lp-btn pri" onClick={() => void call('loops:keep', r.chatId)}>{t('Keep going, 6 more turns')}</button>}
        {l?.status === 'waiting' && <button className="lp-btn pri" onClick={() => void call('loops:now', r.chatId)}>{t('Start now anyway')}</button>}
        {l?.pr && <button className="lp-btn pri" onClick={() => window.open(l.pr)}>{t('Review PR')}</button>}
        {l?.status === 'paused' && <button className="lp-btn lp-out" title={t('Fixed it in the chat? Run what comes after it (the PR, say) and mark it done, its checks aside.')} onClick={() => void call('loops:finish', r.chatId)}><G d={I.check} />{t('Finish it')}</button>}
        {/* one primary: the run's own next step, else the chat */}
        <button className={l?.status === 'paused' || l?.status === 'waiting' || l?.status === 'failed' || l?.status === 'stopped' || l?.pr ? 'lp-btn lp-out' : 'lp-btn pri'} onClick={() => openChat()}><G d={I.chat} />{t('Open the chat')}</button>
        {l?.item?.url && <button className="lp-btn lp-out" onClick={() => window.open(l.item!.url)}><G d={I.ext} />{t('Open the ticket')}</button>}
        {(l?.status === 'running' || l?.status === 'paused' || l?.status === 'waiting') && <button className="lp-btn lp-out" onClick={() => void call('loops:stop', r.chatId)}><G d={I.stop} />{t('Stop, keep the branch')}</button>}
      </div>
    </div>
  )
}

/** A failed or stopped run, fixed from here: what to do next (its next turn, checked like any other), try again, or call it done. */
function QuickFix({ chatId }: { chatId: string }) {
  const [note, setNote] = useState('')
  const send = () => note.trim() && void call('chats:send', chatId, note.trim()).then(() => setNote(''))
  return (
    <div className="lp-fix">
      <textarea rows={2} value={note} placeholder={t('What should it do? e.g. the skipped test was already skipped on main, ignore it')} onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => hot(e, 'confirm') && (e.preventDefault(), send())} />
      <div className="acts">
        <button className="lp-btn pri" disabled={!note.trim()} onClick={send}><G d={I.play} />{t('Fix it with this')}</button>
        <button className="lp-btn lp-out" title={t('Another go from where it stood, checked again after.')} onClick={() => void call('loops:keep', chatId)}><G d={I.loop} />{t('Try again')}</button>
        <button className="lp-btn lp-out" title={t('Fixed it in the chat? Run what comes after it (the PR, say) and mark it done, its checks aside.')} onClick={() => void call('loops:finish', chatId)}><G d={I.check} />{t('Finish it')}</button>
      </div>
    </div>
  )
}

function RunChat({ chatId, back }: { chatId: string; back: () => void }) {
  const chat = useApp((s) => s.chats[chatId])
  if (!chat) return null
  return (
    <section className="pane focus wrun lp-chat">
      <header className="ph">
        <button className="pa" title={t('Back to the run')} aria-label={t('Back to the run')} onClick={back}><G d={I.back} cls="ico" /></button>
        <b>{chat.meta.title}</b>
        <span className="pmeta">{modelLabel(chat.meta.model)}</span>
      </header>
      <ChatPane pid={chat.meta.projectId} chatId={chatId} focused />
    </section>
  )
}

/* ---------- Performance ---------- */

function PerfTab({ w }: { w: Workflow }) {
  const wk = useApp((s) => s.loopStates[w.id]?.usage?.[`${w.model.accountId}:seven_day`])
  const runs = loopRuns(w)
  const done = runs.filter((r) => r.loop!.status !== 'running' && r.loop!.status !== 'waiting')
  const met = runs.filter((r) => r.loop!.status === 'met')
  const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null)
  const used = avg(runs.filter((r) => r.loop!.used != null).map((r) => r.loop!.used!))
  const weeks = Array.from({ length: 8 }, (_, n) => {
    const end = Date.now() - n * 7 * 86_400_000
    const inW = runs.filter((r) => r.at <= end && r.at > end - 7 * 86_400_000)
    return { at: end - 7 * 86_400_000, met: inW.filter((r) => r.loop!.status === 'met').length, paused: inW.filter((r) => ['paused', 'waiting', 'stopped'].includes(r.loop!.status)).length, failed: inW.filter((r) => r.loop!.status === 'failed').length }
  }).reverse()
  const top = Math.max(1, ...weeks.map((x) => x.met + x.paused + x.failed))
  if (!runs.length) return <div className="lp-perf"><p className="quiet">{t('Its numbers show up after its first runs.')}</p></div>
  return (
    <div className="lp-perf">
      <div className="lp-big">
        <div><b>{runs.length}</b>{t('runs')}</div>
        <div><b>{done.length ? `${Math.round((met.length / done.length) * 100)}%` : '-'}</b>{t('met')}</div>
        <div><b>{avg(met.map((r) => r.loop!.turn)) ?? '-'}</b>{t('turns a met run')}</div>
        <div><b>{used != null ? `${used}%` : '-'}</b>{t('of 5h a run')}</div>
        <div><b>{wk && wk.reset > Date.now() ? `${wk.used}%` : '-'}</b>{t('of this week')}</div>
        <div><b>{runs.filter((r) => r.loop!.pr).length}</b>{t('draft PRs')}</div>
      </div>
      <div className="lp-bars">
        {weeks.map((x) => (
          <div key={x.at} className="col" title={t('{met} met, {paused} paused, {failed} failed', { met: x.met, paused: x.paused, failed: x.failed })}>
            <i className="m" style={{ height: `${(x.met / top) * 100}%` }} /><i className="p" style={{ height: `${(x.paused / top) * 100}%` }} /><i className="x" style={{ height: `${(x.failed / top) * 100}%` }} />
            <small>{new Date(x.at).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' })}</small>
          </div>
        ))}
      </div>
      <div className="lp-legend"><span><i className="m" />{t('met')}</span><span><i className="p" />{t('paused')}</span><span><i className="x" />{t('failed')}</span></div>
    </div>
  )
}

/** When the schedule fires next, or why it can't be read; asked of main as it's typed. */
function useNext(schedule: string | null) {
  const [r, setR] = useState<{ at: number | null; error?: string } | null>(null)
  useEffect(() => {
    if (!schedule?.trim()) return setR(null)
    const id = setTimeout(() => call('workflows:next', schedule).then(setR), 150)
    return () => clearTimeout(id)
  }, [schedule])
  return r
}
