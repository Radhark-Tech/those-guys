import { useEffect, useRef, useState } from 'react'
import { useApp, set, get, acctLogo, acctName, modelLabel, defaultModel, effortLabel, toast } from '../state/store'
import { openWorkflow, runWorkflow, loadChat, refreshWorkflows } from '../state/actions'
import { popAt, confirmDlg, NewButton } from '../ui'
import { call, errText, mod, kbd } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane } from '../panes/ChatPane'
import { TeamsView, WfTabs, SHIP_ON } from './Teams'
import { ShipView } from './Ship'
import { useKept } from './kept'
import { t, dateLocale } from '../../shared/i18n'
import type { MeetingEvent, ModelChoice, PermissionMode, Workflow, WorkflowDraft, WorkflowRun } from '../../shared/types'

const PRESETS: [string, string][] = [
  [t('Every hour'), '0 * * * *'],
  [t('Every day at 9:00'), '0 9 * * *'],
  [t('Weekdays at 9:00'), '0 9 * * 1-5'],
  [t('Mondays at 9:00'), '0 9 * * 1'],
  [t('Fridays at 17:00'), '0 17 * * 5'],
]
const MODES: Partial<Record<PermissionMode, string>> = { auto: t('Auto'), acceptEdits: t('Auto-approve edits'), default: t('Asks before edits'), agent: t('Agent config') }
const STATUS: Record<WorkflowRun['status'], [string, string]> = {
  running: ['--warn', t('Running')],
  needs: ['--db', t('Needs you')],
  ok: ['--ok', t('Done')],
  error: ['--err', t('Failed')],
  stopped: ['--faint', t('Stopped')],
}
const Chevron = ({ d = 'M6 9l6 6 6-6' }: { d?: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>

const when = (at: number) => new Date(at).toLocaleString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const ON: Record<MeetingEvent, string> = { 'meeting-transcript': t('After each meeting'), 'meeting-summary': t('After each meeting summary') }
const summary = (w: Workflow) => (w.error ? t("Can't read the recipe") : w.modelGone ? t('Its model was retired') : w.schedule || w.on ? `${w.enabled ? '' : `${t('Paused')} · `}${w.on ? ON[w.on] : w.schedule}` : t('On demand'))
/** What the recipe holds, to tell an edited form from the saved one. */
const core = (w: Workflow) => JSON.stringify([w.name, w.prompt, w.schedule, w.on, w.model, w.mode, w.enabled, w.projects])

function blank(): Workflow {
  const m = defaultModel()
  const path = get().projects.find((p) => p.id === get().active)?.path
  return { id: '', name: '', prompt: '', schedule: null, on: null, model: m ? { ...m, model: 'default' } : { accountId: '', model: 'default', effort: 'high' }, mode: 'auto', enabled: false, projects: path ? [path] : [] }
}

/** The view's tabs: workflows, teams (global, kept out of the workflow list) and each project's Ship questions. */
export const WorkflowsView = () => {
  const tab = useApp((s) => s.wfTab)
  return tab === 'teams' ? <TeamsView /> : tab === 'ship' && SHIP_ON ? <ShipView /> : <FlowsView />
}

/** Every workflow, grouped by the projects it runs in (the active one on top), each opening its recipe and runs. */
function FlowsView() {
  const list = useApp((s) => s.workflows)
  const projects = useApp((s) => s.projects)
  const active = useApp((s) => s.active)
  const sel = useApp((s) => s.wfSel)
  useEffect(() => void refreshWorkflows(), [])
  const cur = list.find((w) => w.id === sel.id)
  const paths = new Set(projects.map((p) => p.path))
  const mine = projects.find((p) => p.id === active)
  const groups = [
    ...(mine ? [{ key: mine.id, title: mine.name, color: mine.color, items: list.filter((w) => w.projects.includes(mine.path)) }] : []),
    { key: 'global', title: t('Global'), color: '--faint', items: list.filter((w) => !w.projects.length) },
    ...projects.filter((p) => p !== mine).map((p) => ({ key: p.id, title: p.name, color: p.color, items: list.filter((w) => w.projects.includes(p.path)) })),
    { key: 'other', title: t('Folders not open'), color: '--faint', items: list.filter((w) => w.projects.length && !w.projects.some((x) => paths.has(x))) },
  ].filter((g) => g.items.length)
  const row = (w: Workflow, g: string) => {
    const running = w.runs?.some((r) => r.status === 'running' || r.status === 'needs')
    const color = w.error ? '--err' : w.modelGone ? '--warn' : '--tunnel'
    return (
      <button key={`${g}:${w.id}`} className="sess" aria-current={sel.id === w.id} onClick={() => openWorkflow(w.id)}>
        <span className={`led ${running ? 'busy' : w.error || w.modelGone || (w.enabled && (w.schedule || w.on)) ? 'on' : 'off'}`} style={{ ['--sc' as any]: `var(${color})` }} />
        <span className="nm">{w.name}<em>{summary(w)}</em></span>
      </button>
    )
  }
  return (
    <div className="view skills wf">
      <nav className="slist" aria-label={t('Workflows')}>
        <div className="shead">
          <b>{t('Workflows')}</b>
          <NewButton title={t('New workflow')} onClick={() => set({ wfSel: { id: 'new' } })} />
        </div>
        <WfTabs />
        <div className="sscroll">
          {groups.map((g) => (
            <div key={g.key} className="sgroup">
              <div className="sh"><i className="pdot" style={{ ['--c' as any]: `var(${g.color})` }} /> {g.title}</div>
              {g.items.map((w) => row(w, g.key))}
            </div>
          ))}
          {!list.length && <p className="sempty">{t('No workflows yet.')}</p>}
        </div>
        <div className="sfoot"><span title={t('One Markdown file per workflow; edit them by hand if you like.')}>~/those-guys/recipes</span></div>
      </nav>
      {sel.id === 'new' ? (
        <Editor key="new" initial={blank()} />
      ) : cur ? (
        <Editor key={cur.id} initial={cur} />
      ) : (
        <div className="welcome">
          <div>
            <p>{t('A workflow is a prompt an agent runs for you, on demand or on a schedule.')}<br />{t('Describe one in a sentence and your agent writes it.')}</p>
            <button className="btn go" onClick={() => set({ wfSel: { id: 'new' } })}>{t('New workflow')}</button>
          </div>
        </div>
      )}
    </div>
  )
}

function Editor({ initial }: { initial: Workflow }) {
  const projects = useApp((s) => s.projects)
  const [f, setF, forget] = useKept(`wf:${initial.id || 'new'}`, initial, (x) => core(x) !== core(initial))
  const upd = (p: Partial<Workflow>) => setF((x) => ({ ...x, ...p }))
  const isNew = !initial.id
  // what the form was last in step with; the recipe changing on disk (hand edit, a toggle) replaces an unedited form
  const [base, setBase] = useState(initial)
  if (core(base) !== core(initial)) {
    setBase(initial)
    if (core(f) === core(base)) setF(initial)
  }
  const dirty = core(f) !== core(initial)
  const next = useNext(f.schedule)

  // the save in flight: a later one waits for it, and a new workflow's second save (⌘S twice) is that same one, not a second copy
  const saving = useRef<Promise<Workflow | null> | null>(null)
  /** `onlyThis`: save `w` without replacing the form, which may hold other edits. */
  const save = async (w: Workflow = f, onlyThis = false): Promise<Workflow | null> => {
    const schedule = w.schedule?.trim() || null
    const why = !w.name.trim() ? t('Give it a name.') : !w.prompt.trim() ? t('Write what the agent should do.') : !w.model.accountId ? t('Pick an agent to run it.') : !onlyThis && schedule && next?.error // `next` is the form's schedule
    if (why) return toast(why), null
    if (saving.current) {
      const prev = await saving.current
      if (isNew) return prev
      // the switch was built from the recipe before that save landed; keep what it saved, change only the switch
      if (onlyThis && prev) w = { ...prev, enabled: w.enabled }
    }
    const p = (async () => {
      try {
        const saved = await call('workflows:save', { ...w, schedule: w.schedule?.trim() || null, runs: undefined, modelGone: undefined, error: undefined })
        if (!onlyThis) setF(saved)
        if (isNew) forget()
        set({ wfSel: { id: saved.id } })
        await refreshWorkflows()
        if (isNew) toast(saved.schedule || saved.on ? t('Saved, and paused. Switch it on to run on its own.') : t('Saved. Run it from here or from the project’s bottom bar.'))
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
  const run = async () => {
    const w = dirty ? await save() : f
    if (w?.id) runWorkflow(w.id)
  }
  const toggle = (enabled: boolean) => {
    upd({ enabled })
    if (!isNew) save({ ...initial, enabled }, true) // only the switch; other edits stay in the form
  }
  const del = () => confirmDlg({
    title: t('Delete “{name}”?', { name: initial.name }),
    body: t('Moves its recipe to the Trash. Its past runs stay readable here until then.'),
    yes: t('Delete workflow'),
    onYes: async () => {
      await call('workflows:delete', initial.id)
      forget()
      set({ wfSel: { id: null } })
    },
  })
  const pickModel = (el: Element) =>
    popAt(el, <ModelPicker latest value={f.model} onPick={(model) => upd({ model })} work={f.mode} onWork={(mode) => upd({ mode })} />)

  if (initial.error) {
    return (
      <div className="wmain">
        <div className="tbar"><b>{initial.id}.md</b><span className="grow" />
          <button className="btn" onClick={() => call('workflows:reveal', initial.id)}>{t('Show recipe')}</button>
          <button className="btn" onClick={del}>{t('Delete')}</button>
        </div>
        <div className="wban err">{t('This recipe can’t be read: {error}. Fix it in the file; it shows up here once it reads.', { error: initial.error })}</div>
      </div>
    )
  }

  return (
    <div className="wmain" onKeyDown={(e) => { if (mod(e) && e.key.toLowerCase() === 's') { e.preventDefault(); if (dirty || isNew) save() } }}>
      <div className="tbar">
        <b>{isNew ? t('New workflow') : initial.name}</b>
        <small>{isNew ? t('not saved yet') : `${initial.id}.md${dirty ? ` · ${t('edited')}` : ''}`}</small>
        <span className="grow" />
        {!isNew && (f.schedule || f.on) && (
          <label className="wsw" title={f.enabled ? (f.on ? t('Runs after meetings') : t('Runs on its schedule')) : t('Paused: runs only when you start it')}>
            <input type="checkbox" role="switch" checked={f.enabled} onChange={(e) => toggle(e.target.checked)} /> {f.enabled ? t('On') : t('Paused')}
          </label>
        )}
        {!isNew && <button className="btn" onClick={run} title={f.projects.length > 1 ? t('Runs once in each project') : ''}>{t('Run now')}</button>}
        {!isNew && <button className="btn" onClick={() => call('workflows:reveal', initial.id)}>{t('Show recipe')}</button>}
        {!isNew && <button className="btn" onClick={del}>{t('Delete')}</button>}
        <button className="btn go" disabled={!dirty && !isNew} onClick={() => save()}>{t('Save')} <kbd>{kbd('⌘S')}</kbd></button>
      </div>
      {initial.modelGone && (
        <div className="wban warn">
          {t('{model} is no longer available, so it runs on {fallback}.', { model: initial.modelGone, fallback: modelLabel({ ...f.model, model: 'default' }) })}
          <button className="btn" onClick={(e) => pickModel(e.currentTarget)}>{t('Pick a model')}</button>
        </div>
      )}
      <div className="wbody">
        <div className="wform">
          <Builder k={`wf:${initial.id || 'new'}`} f={f} isNew={isNew} onDraft={(d, model) => upd({ name: d.name, prompt: d.prompt, schedule: d.schedule, ...(d.schedule ? { on: null } : {}), ...(isNew ? { model: { ...model, model: 'default' } } : {}) })} />
          <label className="wl">{t('Name')}
            <input value={f.name} placeholder={t('Release notes')} onChange={(e) => upd({ name: e.target.value })} />
          </label>
          <div className="wl">{t('When')}
            <div className="seg" role="radiogroup">
              <button role="radio" aria-checked={f.schedule == null && !f.on} onClick={() => upd({ schedule: null, on: null })}>{t('On demand')}</button>
              <button role="radio" aria-checked={f.schedule != null} onClick={() => upd({ schedule: f.schedule ?? '0 9 * * 1-5', on: null })}>{t('On a schedule')}</button>
              <button role="radio" aria-checked={!!f.on} onClick={() => upd({ on: f.on ?? 'meeting-summary', schedule: null })}>{t('After a meeting')}</button>
            </div>
            {f.on && (
              <>
                <select value={f.on} aria-label={t('Which meeting event')} onChange={(e) => upd({ on: e.target.value as MeetingEvent })}>
                  <option value="meeting-summary">{t('When its summary is written')}</option>
                  <option value="meeting-transcript">{t('When its recording stops')}</option>
                </select>
                <small>{f.enabled ? t('Runs after every meeting, with the meeting’s folder in the prompt.') : t('Runs after every meeting, once switched on, with the meeting’s folder in the prompt.')}</small>
              </>
            )}
            {f.schedule != null && (
              <>
                <div className="wcron">
                  <input className="mono" value={f.schedule} aria-label={t('Cron schedule')} placeholder={t('minute hour day month weekday')} onChange={(e) => upd({ schedule: e.target.value })} />
                  <select value="" aria-label={t('Schedule presets')} onChange={(e) => e.target.value && upd({ schedule: e.target.value })}>
                    <option value="">{t('Presets')}</option>
                    {PRESETS.map(([label, cron]) => <option key={cron} value={cron}>{label}</option>)}
                  </select>
                </div>
                <small className={next?.error ? 'bad' : ''}>
                  {next?.error ?? (next?.at ? (f.enabled ? t('Next: {when}. Runs only while the app is open.', { when: when(next.at) }) : t('Next: {when}, once switched on. Runs only while the app is open.', { when: when(next.at) })) : next ? t('Never fires.') : ' ')}
                </small>
              </>
            )}
          </div>
          <div className="wl">{t('Runs in')}
            {projects.map((p) => (
              <label key={p.id} className="wchk">
                <input type="checkbox" checked={f.projects.includes(p.path)} onChange={(e) => upd({ projects: e.target.checked ? [...f.projects, p.path] : f.projects.filter((x) => x !== p.path) })} />
                <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} /> {p.name}
              </label>
            ))}
            {f.projects.filter((x) => !projects.some((p) => p.path === x)).map((x) => (
              <label key={x} className="wchk" title={t('Not open as a project')}>
                <input type="checkbox" checked onChange={() => upd({ projects: f.projects.filter((y) => y !== x) })} /> <span className="mono">{x}</span>
              </label>
            ))}
            <small>{f.projects.length ? t('Runs once in each, and gets a button in their bottom bar.') : t('No project: it runs in {path}.', { path: `~/those-guys/workspaces/${f.id || t('its-name')}` })}</small>
          </div>
          <div className="wl">{t('Agent')}
            <button className="agent wagent" onClick={(e) => pickModel(e.currentTarget)}>
              <span className="ag">{acctLogo(f.model.accountId)}</span>
              <span className="agt"><b>{acctName(f.model.accountId)}</b><small>{modelLabel(f.model)} · {effortLabel(f.model.effort).toLowerCase()} · {MODES[f.mode] ?? f.mode}</small></span>
              <Chevron />
            </button>
          </div>
          <label className="wl wprompt">{t('Prompt')}
            <textarea value={f.prompt} spellCheck={false} placeholder={t('What the agent does on each run. Nobody answers its questions, so be specific.')} onChange={(e) => upd({ prompt: e.target.value })} />
          </label>
        </div>
        {!isNew && <Runs w={initial} />}
      </div>
    </div>
  )
}

/** When the schedule fires next, or why it can't be read; asked of main as it's typed. */
function useNext(schedule: string | null) {
  const [r, setR] = useState<{ at: number | null; error?: string } | null>(null)
  useEffect(() => {
    if (!schedule?.trim()) return setR(null)
    const t = setTimeout(() => call('workflows:next', schedule).then(setR), 150)
    return () => clearTimeout(t)
  }, [schedule])
  return r
}

/** A sentence in, a draft out: the picked agent writes the name, schedule and prompt (or changes the current ones). */
function Builder({ k, f, isNew, onDraft }: { k: string; f: Workflow; isNew: boolean; onDraft: (d: WorkflowDraft, model: ModelChoice) => void }) {
  const active = useApp((s) => s.projects.find((p) => p.id === s.active)?.path)
  const [text, setText] = useKept(`${k}:prompt`, '', (x) => !!x.trim())
  const [model, setModel] = useState<ModelChoice | null>(() => defaultModel())
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string>()
  const [err, setErr] = useState<string>()
  const fresh = isNew && !f.prompt.trim()
  const build = async () => {
    if (!text.trim() || !model || busy) return
    setBusy(true)
    setErr(undefined)
    try {
      const draft = fresh ? undefined : { name: f.name, prompt: f.prompt, schedule: f.schedule?.trim() || null }
      const d = await call('workflows:build', text, model, f.projects[0] ?? active, draft)
      onDraft(d, model)
      setNote(d.note)
      setText('')
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="wbuild">
      <textarea value={text} rows={2} disabled={busy} aria-label={t('Describe the workflow')}
        placeholder={fresh ? t('Describe it: “every Friday at 5pm, draft release notes from this week’s merged PRs”') : t('Ask for a change: “also on Mondays”, “post the summary as a GitHub issue”')}
        onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && mod(e)) { e.preventDefault(); build() } }} />
      <div className="wbrow">
        <button className="agent" title={t('The agent that writes the workflow')} onClick={(e) => popAt(e.currentTarget, <ModelPicker readOnly value={model} onPick={setModel} />)}>
          <span className="ag">{model && acctLogo(model.accountId)}</span>
          <span className="agt"><small>{model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : t('Pick an agent')}</small></span>
          <Chevron />
        </button>
        <span className="grow" />
        <button className="btn go" title={kbd('⌘↩')} disabled={busy || !text.trim() || !model} onClick={build}>
          {busy ? <><span className="led busy" style={{ ['--sc' as any]: 'currentColor' }} /> {t('Writing…')}</> : fresh ? t('Write it') : t('Change it')}
        </button>
      </div>
      {note && <p className="wnote">{note}</p>}
      {err && <pre className="werr">{err}</pre>}
    </div>
  )
}

/** The workflow's runs, newest first; one opens as its chat, where you can read it or keep talking to the agent. */
function Runs({ w }: { w: Workflow }) {
  const sel = useApp((s) => s.wfSel)
  const projects = useApp((s) => s.projects)
  const chat = useApp((s) => (sel.chatId ? s.chats[sel.chatId] : undefined))
  useEffect(() => {
    if (sel.chatId) void loadChat(sel.chatId)
  }, [sel.chatId])
  const where = (r: WorkflowRun) => projects.find((p) => p.path === r.cwd)?.name ?? (r.cwd.includes('/those-guys/workspaces/') ? t('workspace') : r.cwd)
  if (sel.chatId && chat) {
    return (
      <section className="pane focus wrun">
        <header className="ph">
          <button className="pa" title={t('Back to the runs')} aria-label={t('Back to the runs')} onClick={() => openWorkflow(w.id)}><Chevron d="M15 18l-6-6 6-6" /></button>
          <b>{chat.meta.title}</b>
          <span className="pmeta">{modelLabel(chat.meta.model)}</span>
        </header>
        <ChatPane pid={chat.meta.projectId} chatId={sel.chatId} focused />
      </section>
    )
  }
  return (
    <div className="wruns">
      <div className="sh">{t('Runs')}</div>
      {w.runs?.map((r) => (
        <button key={r.chatId} className="sess" onClick={() => openWorkflow(w.id, r.chatId)}>
          <span className={`led ${r.status === 'running' ? 'busy' : 'on'}`} style={{ ['--sc' as any]: `var(${STATUS[r.status][0]})` }} />
          <span className="nm">{r.at ? when(r.at) : t('Starting')}<em>{where(r)}</em></span>
          <span className="chip" style={{ ['--cc' as any]: `var(${STATUS[r.status][0]})` }}>{STATUS[r.status][1]}</span>
        </button>
      ))}
      {!w.runs?.length && <p className="sempty">{t('No runs yet. Run now, or wait for its schedule.')}</p>}
    </div>
  )
}
