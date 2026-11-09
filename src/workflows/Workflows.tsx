import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, set, get, acctLogo, acctName, modelLabel, defaultModel, effortLabel, toast } from '../state/store'
import { openWorkflow, runWorkflow, loadChat, refreshWorkflows } from '../state/actions'
import { popAt, closePop, confirmDlg } from '../ui'
import { call, errText, mod, kbd } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane } from '../panes/ChatPane'
import { SHIP_ON } from './Teams'
import { ShipView } from './Ship'
import { useKept } from './kept'
import { useLoopRoom } from '../chrome/Onboarding'
import { t, dateLocale } from '../../shared/i18n'
import type { LoopRun, LoopSource, MeetingEvent, ModelChoice, PermissionMode, SlackState, Workflow, WorkflowDraft, WorkflowRun } from '../../shared/types'
import { MARK } from '../you/You'

/* Loops (⌘6): a loop is a workflow that can go on, turn after turn, until its checks pass. It reads as one sentence
   (When · Do · Where · Until · Budget · Then · Tell me), each part opening its editor below; Runs and Performance show
   what it did. A workflow without the loop parts runs once, as before. */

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
  back: 'm15 6-6 6 6 6', next: 'm9 6 6 6-6 6', plus: 'M12 5v14M5 12h14', x: 'M18 6 6 18M6 6l12 12', play: 'M7 5v14l11-7z', check: 'M20 6 9 17l-5-5',
  loop: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3', spark: 'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z', folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', bot: 'M4 8h16v11H4zM12 4v4M9 13h.01M15 13h.01',
  gauge: 'M4 18a8 8 0 1 1 16 0M12 18l4-6', pr: 'M6 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M6 8.5v7M6 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M18 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5M18 15.5V9a3 3 0 0 0-3-3h-4',
  bell: 'M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0', brain: 'M12 5a3 3 0 0 0-5.8 1A3 3 0 0 0 4 11a3 3 0 0 0 2 5 3 3 0 0 0 6 1V5zM12 5a3 3 0 0 1 5.8 1A3 3 0 0 1 20 11a3 3 0 0 1-2 5 3 3 0 0 1-6 1',
}

export const isLoop = (w: Pick<Workflow, 'until' | 'check' | 'source'>) => !!(w.until?.length || w.check?.trim() || w.source)
const tracker = (k: LoopSource['kind']) => (k === 'jira' ? 'Jira' : k === 'linear' ? 'Linear' : 'Slack')
const ticketed = (s?: LoopSource | null): s is LoopSource => !!s && s.kind !== 'slack'
/** A Slack When, in words: "I react with :robot_face: in #bugs". */
function slackWhen(s: LoopSource): string {
  const where = s.channels?.length ? s.channels.map((c) => `#${c}`).join(', ') : 'Slack'
  const on = s.on ?? 'react'
  if (on === 'react') return s.who === 'me' ? t('I react with :{emoji}: in {where}', { emoji: s.emoji || 'robot_face', where }) : t('someone reacts with :{emoji}: in {where}', { emoji: s.emoji || 'robot_face', where })
  if (on === 'mention') return t('someone mentions @Those guys in {where}', { where })
  if (on === 'message') return t('a new message lands in {where}', { where })
  return t('someone messages Those guys')
}
/** What the recipe holds, to tell an edited form from the saved one. */
const core = (w: Workflow) => JSON.stringify([w.name, w.prompt, w.schedule, w.on, w.model, w.mode, w.enabled, w.projects, w.source, w.onlyIf, w.projectMap, w.until, w.check, w.acceptance, w.turns, w.pct5h, w.pctWeek, w.draftPr, w.notifyPause, w.flagIf])
const loopRuns = (w: Workflow) => (w.runs ?? []).filter((r) => r.loop)
const project = (path: string) => get().projects.find((p) => p.path === path)

function blank(): Workflow {
  const m = defaultModel()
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
  const tab = useApp((s) => s.wfTab)
  const sel = useApp((s) => s.wfSel)
  const list = useApp((s) => s.workflows)
  useEffect(() => void refreshWorkflows(), [])
  if (tab === 'ship' && SHIP_ON) return <ShipView />
  if (sel.id === 'new') return <NewLoop />
  const w = list.find((x) => x.id === sel.id)
  return w ? <LoopPage key={w.id} initial={w} /> : <Home />
}

/** What a loop does, in a few words (the list's second line). */
function whenLine(w: Workflow): string {
  if (w.error) return t("Can't read the recipe")
  if (w.source?.kind === 'slack') return `Slack · ${slackWhen(w.source)}`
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
      <div className="hd"><b>{t('Loops')}</b><button className="plus" title={t('New loop')} aria-label={t('New loop')} onClick={() => set({ wfSel: { id: 'new' } })}><G d={I.plus} /></button></div>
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
        <div className="hh"><h3>{t('Overview')}</h3><span className="grow" /><button className="lp-btn pri" onClick={() => set({ wfSel: { id: 'new' } })}><G d={I.plus} />{t('New loop')}</button></div>
        {!list.length ? (
          <div className="lp-empty">
            <p>{t('A loop takes care of something on its own: a trigger starts it, an agent works on it, and it goes again until its checks pass. Then it tells you, often with a draft PR.')}</p>
            <p className="q">{t('Start with a sentence, like “every time a bug ticket is assigned to me in Jira, Claude implements it and I get a draft PR”.')}</p>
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
            <PlanUse />
            <div className="lp-sec"><h4>{t('Lately')}</h4></div>
            {recent.map(({ r, w }) => (
              <button key={r.chatId} className="lp-row as" onClick={() => openWorkflow(w.id, r.chatId)}>
                <i className="d" style={{ ['--c' as any]: `var(${runColor(r)})` }} />
                <div className="t">{r.loop?.item && <span className="k">{r.loop.item.ref}</span>}{runTitle(r, w)}<small>{w.name} · {r.at ? when(r.at) : t('Starting')}</small></div>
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

/* ---------- a new loop, in your words ---------- */

const EXAMPLES = [
  t('Every time a bug ticket is assigned to me in Jira, Claude implements it and I get a draft PR'),
  t('Fix the failing tests in this repo until they pass, without changing a test'),
  t('Every Monday at 6:00, bump patch and minor dependencies until the build passes, then open a draft PR'),
]

function NewLoop() {
  const active = useApp((s) => s.projects.find((p) => p.id === s.active)?.path)
  const [text, setText] = useKept('loop:new:text', '', (x) => !!x.trim())
  const [draft, setDraft, forget] = useKept<Workflow | null>('loop:new:draft', null, (x) => !!x)
  const [model, setModel] = useState<ModelChoice | null>(() => defaultModel())
  const [busy, setBusy] = useState(false)
  const build = async () => {
    if (!text.trim() || !model || busy) return
    setBusy(true)
    try {
      const d = await call('workflows:build', text, model, active)
      const b = blank()
      setDraft({ ...b, ...fromDraft(d), model: { ...model, model: 'default' }, projects: active && !d.source ? [active] : [], enabled: false })
      if (d.note) toast(d.note)
    } catch (err) {
      toast(errText(err))
    } finally {
      setBusy(false)
    }
  }
  if (draft) return <LoopPage key="new" initial={draft} isNew onLeave={() => (forget(), setDraft(null))} />
  return (
    <div className="view lp">
      <div className="lp-page">
        <div className="lp-hdr"><button className="back" onClick={() => set({ wfSel: { id: null } })}><G d={I.back} />{t('Loops')}</button><span className="ttl">{t('New loop')}</span></div>
        <div className="lp-new">
          <h3>{t('What should this loop take care of?')}</h3>
          <p className="lead">{t('Say what starts it, what the agent does, and when it’s done. The rest gets sensible defaults you can change.')}</p>
          <div className="ask">
            <textarea value={text} rows={3} disabled={busy} autoFocus placeholder={EXAMPLES[0]} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && (mod(e) || !e.shiftKey)) { e.preventDefault(); build() } }} />
            <div className="bot">
              <button className="sel" title={t('The agent that writes the loop')} onClick={(e) => popAt(e.currentTarget, <ModelPicker readOnly value={model} onPick={setModel} />)}>
                <span className="ag">{model && acctLogo(model.accountId)}</span>{model ? `${modelLabel(model)} · ${t('writes the loop')}` : t('Pick an agent')}
              </button>
              <span className="grow" />
              <button className="lp-btn pri sm" disabled={busy || !text.trim() || !model} onClick={build}>{busy ? t('Writing…') : t('Build it')}</button>
            </div>
          </div>
          <div className="ex">
            <h4>{t('Or start from one of these')}</h4>
            {EXAMPLES.map((x) => <button key={x} className="lp-row as" onClick={() => setText(x)}><div className="t">{x}</div></button>)}
            <button className="lp-row as" onClick={() => setDraft({ ...blank(), projects: active ? [active] : [] })}><div className="t q">{t('Or start blank')}</div></button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** The builder's answer as form fields (only what it set). */
function fromDraft(d: WorkflowDraft): Partial<Workflow> {
  const { note, ...rest } = d
  return Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length))) as Partial<Workflow>
}

/* ---------- a loop ---------- */

type Step = 'when' | 'where' | 'do' | 'until' | 'budget' | 'then' | 'tell' | 'more'
const STEPS: Step[] = ['when', 'where', 'do', 'until', 'budget', 'then', 'tell', 'more']
const NAME: Record<Step, string> = { when: t('When'), where: t('Where'), do: t('Do'), until: t('Until'), budget: t('Budget'), then: t('Then'), tell: t('Tell me'), more: t('More') }
const ICON: Record<Step, string> = { when: I.bolt, where: I.folder, do: I.bot, until: I.loop, budget: I.gauge, then: I.pr, tell: I.bell, more: I.brain }

type WhereMode = 'none' | 'one' | 'several' | 'ticket'
const whereMode = (f: Workflow): WhereMode => (f.projectMap && Object.keys(f.projectMap).length ? 'ticket' : !f.projects.length ? 'none' : f.projects.length === 1 ? 'one' : 'several')

function parts(f: Workflow) {
  const s = f.source
  const whenTok = s?.kind === 'slack' ? slackWhen(s) : s ? `${tracker(s.kind)} ${s.types.join(t(' or ')) || t('issue')}${s.projects.length ? ` ${t('in {keys}', { keys: s.projects.join(', ') })}` : ''}` : f.on ? ON[f.on] : f.schedule ? (PRESETS.find(([, c]) => c === f.schedule)?.[0] ?? f.schedule) : t('you run it')
  const m = whereMode(f)
  const whereTok = m === 'none' ? t('its own folder') : m === 'ticket' ? t('the ticket’s project') : m === 'one' ? project(f.projects[0])?.name ?? f.projects[0].split(/[\\/]/).pop()! : t('{n} projects, once in each', { n: f.projects.length })
  const n = (f.until?.length ?? 0) + (f.check?.trim() ? 1 : 0)
  return {
    when: whenTok, where: whereTok, do: get().accounts.some((a) => a.account.id === f.model.accountId) ? modelLabel(f.model) : t('an agent'),
    until: isLoop(f) && n ? (n === 1 ? t('1 check passes') : t('{n} checks pass', { n })) : t('once'),
    budget: f.pct5h ? t('{pct}% of my 5h window', { pct: f.pct5h }) : t('{n} turns a run', { n: f.turns ?? 12 }),
    then: f.draftPr ? t('opens a draft PR') : t('stops'),
    tell: f.notifyPause ? t('tells me, on macOS too') : t('tells me'),
    more: t('memory, extras'),
  }
}

function LoopPage({ initial, isNew, onLeave }: { initial: Workflow; isNew?: boolean; onLeave?: () => void }) {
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
    if (ticketed(w.source)) return popAt(el, <RunOn w={w} />)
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
    <div className="view lp" onKeyDown={(e) => { if (mod(e) && e.key.toLowerCase() === 's') { e.preventDefault(); if (dirty) save() } }}>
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
          <button className="lp-btn pri" onClick={(e) => void run(e.currentTarget)}><G d={I.play} />{ticketed(f.source) ? t('Run on a ticket…') : t('Run now')}</button>
        </div>
        <div className="lp-tabs">
          {(['build', 'runs', 'performance'] as const).map((k) => (
            <button key={k} aria-pressed={tab === k} onClick={() => set({ loopTab: k })}>
              {k === 'build' ? t('Build') : k === 'runs' ? t('Runs') : t('Performance')}
              {k === 'runs' && waiting > 0 && <sup>{waiting}</sup>}
            </button>
          ))}
        </div>
        {tab === 'runs' && !isNew ? <RunsTab w={initial} /> : tab === 'performance' && !isNew ? <PerfTab w={initial} /> : <BuildTab f={f} upd={upd} saved={initial} isNew={!!isNew} />}
      </div>
    </div>
  )
}

/** Run on… : the tickets assigned to you that its When matches, newest first. */
function RunOn({ w }: { w: Workflow }) {
  const [items, setItems] = useState<{ ref: string; title: string; kind?: string }[] | null>(null)
  const [err, setErr] = useState('')
  const [ref, setRef] = useState('')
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
      <b>{t('Run on a ticket')}</b>
      {items == null && !err && <p className="quiet">{t('Looking at {tracker}…', { tracker: tracker(w.source!.kind) })}</p>}
      {err && <p className="quiet">{err}</p>}
      {items?.map((x) => <button key={x.ref} className="lp-row as" onClick={() => go(x.ref)}><div className="t"><span className="k">{x.ref}</span>{x.title}</div></button>)}
      {items?.length === 0 && <p className="quiet">{t('No open ticket assigned to you matches its When.')}</p>}
      <div className="lp-inline"><input className="mono" value={ref} placeholder="API-123" onChange={(e) => setRef(e.target.value.trim().toUpperCase())} onKeyDown={(e) => e.key === 'Enter' && ref && go(ref)} /><button className="lp-btn sm" disabled={!ref} onClick={() => go(ref)}>{t('Run')}</button></div>
    </div>
  )
}

/* ---------- Build: the sentence (or the steps) and the open step's editor ---------- */

function BuildTab({ f, upd, saved, isNew }: { f: Workflow; upd: (p: Partial<Workflow>) => void; saved: Workflow; isNew: boolean }) {
  const [step, setStep] = useKept<Step>(`wf:${saved.id || 'new'}:step`, isNew ? 'when' : 'until', () => true)
  const [view, setView] = useKept<'sentence' | 'steps'>('loop:view', 'sentence', () => true)
  const [say, setSay] = useState('')
  const [busy, setBusy] = useState(false)
  const p = parts(f)
  const change = async () => {
    if (!say.trim() || busy || !f.model.accountId) return
    setBusy(true)
    try {
      const { runs, error, modelGone, ...cur } = f
      const d = await call('workflows:build', say, f.model, f.projects[0], { ...cur, schedule: f.schedule || null } as WorkflowDraft)
      upd(fromDraft(d))
      if (d.note) toast(d.note)
      setSay('')
    } catch (err) {
      toast(errText(err))
    } finally {
      setBusy(false)
    }
  }
  const tok = (k: Step, label?: string) => (
    <button className={step === k ? 'lp-tok on' : 'lp-tok'} onClick={() => setStep(k)}>
      <span className="lp-lab">{label ?? NAME[k]}</span>{p[k]}{k === 'until' && isLoop(f) && <G d={I.loop} cls="lp-tokloop" />}
    </button>
  )
  const i = STEPS.indexOf(step)
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return
      if (e.key === 'ArrowRight' && STEPS[i + 1]) setStep(STEPS[i + 1])
      if (e.key === 'ArrowLeft' && STEPS[i - 1]) setStep(STEPS[i - 1])
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [i])
  return (
    <div className="lp-build">
      <div className="lp-viewsw">
        <button aria-pressed={view === 'sentence'} onClick={() => setView('sentence')}>{t('Sentence')}</button>
        <button aria-pressed={view === 'steps'} onClick={() => setView('steps')}>{t('Steps')}</button>
      </div>
      {view === 'sentence' ? (
        <div className="lp-band">
          <p className="lp-sent">
            {ticketed(f.source) ? <>{t('When')} {tok('when')} {t('is assigned to me,')} </> : f.on ? <>{t('After')} {tok('when')}, </> : f.schedule ? <>{tok('when')}, </> : <>{t('When')} {tok('when')}, </>}
            {tok('do')} {t('works on it in')} {tok('where')}
            {isLoop(f) ? <> {t('until')} {tok('until', t('Until · goes again'))}</> : <> {tok('until')}</>}
            , {t('using at most')} {tok('budget')}. {t('Then it')} {tok('then')} {t('and')} {tok('tell')}. <span className="lp-more">{tok('more')}</span>
          </p>
          <div className="lp-say">
            <G d={I.spark} />
            <input value={say} disabled={busy} placeholder={busy ? t('Rewriting…') : t('Change it in your own words, e.g. “also for Linear issues”, “at most 5% of my 5h window”')} onChange={(e) => setSay(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && change()} />
            <kbd>↩</kbd>
          </div>
        </div>
      ) : (
        <div className="lp-strip">
          {STEPS.filter((k) => k !== 'more').map((k, n, a) => (
            <div key={k} className="lp-stwrap">
              <button className={step === k ? 'lp-st on' : 'lp-st'} onClick={() => setStep(k)}>
                <span className="n"><G d={ICON[k]} />{NAME[k]}</span><span className="s">{p[k]}</span>
              </button>
              {n < a.length - 1 && <G d={I.next} cls="lp-sep" />}
            </div>
          ))}
        </div>
      )}
      <div className="lp-ed">
        <div className="l">
          <h3>{NAME[step]}</h3>
          <StepEditor k={step} f={f} upd={upd} saved={saved} />
        </div>
        <div className="r"><StepStats k={step} w={saved} f={f} /></div>
      </div>
      <div className="lp-stepnav">
        {STEPS[i - 1] ? <button onClick={() => setStep(STEPS[i - 1])}><G d={I.back} />{NAME[STEPS[i - 1]]}</button> : <span />}
        {STEPS[i + 1] ? <button onClick={() => setStep(STEPS[i + 1])}>{NAME[STEPS[i + 1]]}<G d={I.next} /></button> : <span />}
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
          : { source: { ...src, kind: v, types: v === 'linear' ? [] : src.types }, schedule: null, on: null })}
          options={[['hand', t('By hand')], ['schedule', t('Schedule')], ['meeting', t('After a meeting')], ['jira', 'Jira'], ['linear', 'Linear'], ['slack', 'Slack']]} /></Fld>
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
        {ticketed(f.source) && <Tracked kind={f.source.kind} />}
        {f.source && (
          <>
            {ticketed(f.source) && <Fld label={t('A ticket assigned to me in {tracker}, where', { tracker: tracker(f.source.kind) })} hint={t('Checked every 5 minutes while the app is open. The first look only notes the tickets already there; Run on a ticket… runs it on one of those.')}>
              {f.source.kind === 'jira' && <div className="lp-inline"><span className="l">{t('Type is')}</span><input value={csv(f.source.types)} placeholder={t('Bug, Task (empty: any)')} onChange={(e) => upd({ source: { ...f.source!, types: fromCsv(e.target.value) } })} /></div>}
              <div className="lp-inline"><span className="l">{t('Project key is')}</span><input className="mono" value={csv(f.source.projects)} placeholder={t('API, WEB (empty: any)')} onChange={(e) => upd({ source: { ...f.source!, projects: fromCsv(e.target.value.toUpperCase()) } })} /></div>
            </Fld>}
            <Fld label={t('Only if a cheap model agrees it’s')} hint={t('Read before a run starts, so the agent isn’t woken for nothing. Empty: every match runs.')}>
              <textarea rows={2} value={f.onlyIf ?? ''} placeholder={t('a real defect with a way to reproduce it, not a question or a feature request')} onChange={(e) => upd({ onlyIf: e.target.value })} />
            </Fld>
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
    const vars = ticketed(f.source) ? ['{issue.key}', '{issue.title}', '{issue.description}', '{issue.url}'] : []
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
          <button className="lp-sel" onClick={(e) => popAt(e.currentTarget, <ModelPicker latest value={f.model} onPick={(model) => upd({ model })} work={f.mode} onWork={(mode) => upd({ mode })} />)}>
            <span className="ag">{acctLogo(f.model.accountId)}</span>{acctName(f.model.accountId)} · {modelLabel(f.model)} · {effortLabel(f.model.effort).toLowerCase()} · {MODES[f.mode] ?? f.mode}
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
        <p className="lead">{t('Checked after every turn by the cheapest model, from the changes and the command’s output, never from what the agent says. Not met: it goes again with the reason. Empty: it runs once.')}</p>
        <Fld label={t('Done when')}><Lines items={f.until ?? []} set={(until) => upd({ until })} placeholder={t('A new test reproduces the bug and passes')} add={t('Add a check')} /></Fld>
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
  if (k === 'then') {
    const git = whereMode(f) !== 'none'
    return (
      <>
        <p className="lead">{t('What happens when it’s met. When it isn’t, nothing is opened: the branch stays and it tells you why.')}</p>
        <Check on={!!f.draftPr} set={(draftPr) => upd({ draftPr })} hint={git ? t('Commits what’s left, pushes the run’s branch and opens a draft PR with gh.') : t('Needs a project with git (see Where).')}>{t('Open a draft PR')}</Check>
      </>
    )
  }
  if (k === 'tell') {
    return (
      <>
        <p className="lead">{t('Everything lands in the bell at the top right and on the Loops icon.')}</p>
        <Check on={!!f.notifyPause} set={(notifyPause) => upd({ notifyPause })} hint={t('When a run pauses or fails.')}>{t('A macOS notification too')}</Check>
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
function Tracked({ kind }: { kind: 'jira' | 'linear' | 'slack' }) {
  const [who, setWho] = useState<string[] | null>(null)
  useEffect(() => void call('tasks:trackers').then((x) => setWho(kind === 'jira' ? x.jira.map((j) => `${j.who} (${j.name || j.site})`) : x.linear ? [x.linear] : []), () => setWho([])), [kind])
  if (who == null) return null
  return who.length
    ? <MeLine>{t('“Me” is {who} on {tracker}, from You', { who: who.join(', '), tracker: tracker(kind) })}</MeLine>
    : <div className="lp-jit"><div className="t">{t('{tracker} isn’t connected yet', { tracker: tracker(kind) })}<small>{t('Connect it in Tasks; the loop waits for it.')}</small></div><button className="lp-btn sm" onClick={() => set({ view: 'tasks' })}>{t('Open Tasks')}</button></div>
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
        <Seg value={on} pick={(v) => put({ on: v, ...(v === 'react' && !s.who ? { who: 'me' as const } : {}) })} options={[['react', t('I react with an emoji')], ['mention', t('Someone mentions it')], ['message', t('A new message')], ['dm', t('A DM to it')]]} />
      </Fld>
      {on === 'react' && <Fld label={t('Emoji')} hint={t('Its name in Slack, e.g. robot_face or eyes.')}><input className="mono" value={s.emoji ?? ''} placeholder="robot_face" onChange={(e) => put({ emoji: e.target.value.replace(/[:\s]/g, '') })} /></Fld>}
      {(on === 'react' || on === 'message') && (
        <Fld label={on === 'react' ? t('Whose reaction counts') : t('Whose message counts')}>
          <Seg value={s.who ?? 'anyone'} pick={(who) => put({ who })} options={[['me', t('Only mine')], ['anyone', t('Anyone’s')]]} />
          {s.who === 'me' && (slack?.me ? <MeLine>{t('“Me” is @{name} on Slack, from You', { name: slack.me.name })}</MeLine> : slack && <p className="hint"><button className="link" onClick={() => set({ slackSheet: true })}>{t('Say hi to it once, so it knows which are yours')}</button></p>)}
        </Fld>
      )}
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
    runs.slice(0, 5).forEach((r) => rows.push([runColor(r), <>{r.loop?.item ? <span className="k">{r.loop.item.ref}</span> : null}{r.loop?.item?.title ?? when(r.at)}</>]))
    st?.skipped?.slice(0, 3).forEach((x) => rows.push(['--faint', <><span className="k">{x.ref}</span>{t('skipped: {why}', { why: x.why })}</>]))
    if (st?.paused) rows.push(['--err', t('Paused itself: {why}', { why: st.paused })])
  } else if (k === 'until') {
    rows.push(['--ok', t('Met in {n} of {total}, after {turns} turns on average', { n: met.length, total: runs.length, turns: avg(met.map((r) => r.loop!.turn)) ?? '-' })])
    const back = met.reduce((a, r) => a + Math.max(0, r.loop!.turn - 1), 0)
    if (back) rows.push(['--warn', t('Sent back {n} times before passing', { n: back })])
    runs.filter((r) => r.loop!.status === 'paused' || r.loop!.status === 'failed').slice(0, 3).forEach((r) => rows.push([runColor(r), <>{r.loop?.item ? <span className="k">{r.loop.item.ref}</span> : null}{r.loop!.why}</>]))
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
  const [filter, setFilter] = useState<'all' | 'needs' | 'met' | 'failed'>('all')
  const all = w.runs ?? []
  const list = all.filter((r) => filter === 'all' ? true : filter === 'needs' ? needsYou(r) : filter === 'met' ? r.loop?.status === 'met' || (!r.loop && r.status === 'ok') : r.loop?.status === 'failed' || (!r.loop && r.status === 'error'))
  const cur = all.find((r) => r.chatId === sel.chatId) ?? list[0]
  const [chat, setChat] = useState(false)
  useEffect(() => void (cur && loadChat(cur.chatId)), [cur?.chatId])
  useEffect(() => setChat(false), [cur?.chatId])
  const count = (f: typeof filter) => all.filter((r) => f === 'needs' ? needsYou(r) : f === 'met' ? r.loop?.status === 'met' || (!r.loop && r.status === 'ok') : r.loop?.status === 'failed' || (!r.loop && r.status === 'error')).length
  if (chat && cur) return <RunChat r={cur} back={() => setChat(false)} />
  return (
    <div className="lp-runs">
      <div className="l">
        <div className="lp-ftabs">
          {(['all', 'needs', 'met', 'failed'] as const).map((k) => (
            <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>{{ all: t('All'), needs: t('Needs you'), met: t('Met'), failed: t('Failed') }[k]}<em>{k === 'all' ? all.length : count(k)}</em></button>
          ))}
        </div>
        {list.map((r) => (
          <button key={r.chatId} className={cur?.chatId === r.chatId ? 'lp-run cur' : 'lp-run'} onClick={() => openWorkflow(w.id, r.chatId)}>
            <i className={r.loop?.status === 'running' || r.status === 'running' ? 'd run' : 'd'} style={{ ['--c' as any]: `var(${runColor(r)})` }} />
            <span className="k">{r.loop?.item?.ref ?? ''}</span>
            <span className="t"><span>{runTitle(r, w)}</span><small>{r.at ? when(r.at) : t('Starting')}{r.loop ? ` · ${r.loop.turn === 1 ? t('1 turn') : t('{n} turns', { n: r.loop.turn })}` : ''}{r.loop?.used ? ` · ${t('{n}% of 5h', { n: r.loop.used })}` : ''}</small></span>
            <span className="o" style={{ ['--c' as any]: `var(${runColor(r)})` }}>{outcome(r)}</span>
          </button>
        ))}
        {!list.length && <p className="quiet">{all.length ? t('None here.') : t('No runs yet. Run it now, or wait for its trigger.')}</p>}
      </div>
      <div className="r">{cur ? <RunDetail r={cur} w={w} openChat={() => setChat(true)} /> : null}</div>
    </div>
  )
}

function RunDetail({ r, w, openChat }: { r: WorkflowRun; w: Workflow; openChat: () => void }) {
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
      <p className="lead">{l?.item ? <><span className="k">{l.item.ref}</span>{l.item.title} · </> : null}{r.at ? when(r.at) : ''}{l?.used ? ` · ${t('{n}% of the 5h window', { n: l.used })}` : ''}{l?.branch ? ` · ${l.branch}` : ''}</p>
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
      <div className="lp-acts">
        {l?.status === 'paused' && <button className="lp-btn pri" onClick={() => void call('loops:keep', r.chatId)}>{t('Keep going, 6 more turns')}</button>}
        {l?.status === 'waiting' && <button className="lp-btn pri" onClick={() => void call('loops:now', r.chatId)}>{t('Start now anyway')}</button>}
        {l?.pr && <button className="lp-btn pri" onClick={() => window.open(l.pr)}>{t('Review PR')}</button>}
        <button className="link q" onClick={openChat}>{t('Open the chat')}</button>
        {(l?.status === 'running' || l?.status === 'paused' || l?.status === 'waiting') && <button className="link q" onClick={() => void call('loops:stop', r.chatId)}>{t('Stop, keep the branch')}</button>}
        {l?.item?.url && <button className="link q" onClick={() => window.open(l.item!.url)}>{t('Open the ticket')}</button>}
      </div>
    </div>
  )
}

function RunChat({ r, back }: { r: WorkflowRun; back: () => void }) {
  const chat = useApp((s) => s.chats[r.chatId])
  if (!chat) return null
  return (
    <section className="pane focus wrun lp-chat">
      <header className="ph">
        <button className="pa" title={t('Back to the run')} aria-label={t('Back to the run')} onClick={back}><G d={I.back} cls="ico" /></button>
        <b>{chat.meta.title}</b>
        <span className="pmeta">{modelLabel(chat.meta.model)}</span>
      </header>
      <ChatPane pid={chat.meta.projectId} chatId={r.chatId} focused />
    </section>
  )
}

/* ---------- Performance ---------- */

function PerfTab({ w }: { w: Workflow }) {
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
