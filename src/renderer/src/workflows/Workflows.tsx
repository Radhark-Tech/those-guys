import { useEffect, useState } from 'react'
import { useApp, set, get, acctLogo, acctName, modelLabel, defaultModel, toast } from '../state/store'
import { openWorkflow, runWorkflow, loadChat, refreshWorkflows } from '../state/actions'
import { popAt, confirmDlg } from '../ui'
import { call, errText } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane } from '../panes/ChatPane'
import type { MeetingEvent, ModelChoice, PermissionMode, Workflow, WorkflowDraft, WorkflowRun } from '../../../shared/types'

const PRESETS: [string, string][] = [
  ['Every hour', '0 * * * *'],
  ['Every day at 9:00', '0 9 * * *'],
  ['Weekdays at 9:00', '0 9 * * 1-5'],
  ['Mondays at 9:00', '0 9 * * 1'],
  ['Fridays at 17:00', '0 17 * * 5'],
]
const MODES: Partial<Record<PermissionMode, string>> = { auto: 'Auto', acceptEdits: 'Auto-approve edits', default: 'Asks before edits', agent: 'Agent config' }
const STATUS: Record<WorkflowRun['status'], [string, string]> = {
  running: ['--warn', 'Running'],
  needs: ['--db', 'Needs you'],
  ok: ['--ok', 'Done'],
  error: ['--err', 'Failed'],
  stopped: ['--faint', 'Stopped'],
}
const Chevron = ({ d = 'M6 9l6 6 6-6' }: { d?: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>

const when = (at: number) => new Date(at).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const ON: Record<MeetingEvent, string> = { 'meeting-transcript': 'After each meeting', 'meeting-summary': 'After each meeting summary' }
const summary = (w: Workflow) => (w.error ? "Can't read the recipe" : w.modelGone ? 'Its model was retired' : w.schedule || w.on ? `${w.enabled ? '' : 'Paused · '}${w.on ? ON[w.on] : w.schedule}` : 'On demand')
/** What the recipe holds, to tell an edited form from the saved one. */
const core = (w: Workflow) => JSON.stringify([w.name, w.prompt, w.schedule, w.on, w.model, w.mode, w.enabled, w.projects])

function blank(): Workflow {
  const m = defaultModel()
  const path = get().projects.find((p) => p.id === get().active)?.path
  return { id: '', name: '', prompt: '', schedule: null, on: null, model: m ? { ...m, model: 'default' } : { accountId: '', model: 'default', effort: 'high' }, mode: 'auto', enabled: false, projects: path ? [path] : [] }
}

/** Every workflow, grouped by the projects it runs in (the active one on top), each opening its recipe and runs. */
export function WorkflowsView() {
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
    { key: 'global', title: 'Global', color: '--faint', items: list.filter((w) => !w.projects.length) },
    ...projects.filter((p) => p !== mine).map((p) => ({ key: p.id, title: p.name, color: p.color, items: list.filter((w) => w.projects.includes(p.path)) })),
    { key: 'other', title: 'Folders not open', color: '--faint', items: list.filter((w) => w.projects.length && !w.projects.some((x) => paths.has(x))) },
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
      <nav className="slist" aria-label="Workflows">
        <div className="shead">
          <b>Workflows</b>
          <button className="plus" title="New workflow" aria-label="New workflow" onClick={() => set({ wfSel: { id: 'new' } })}>+</button>
        </div>
        <div className="sscroll">
          {groups.map((g) => (
            <div key={g.key} className="sgroup">
              <div className="sh"><i className="pdot" style={{ ['--c' as any]: `var(${g.color})` }} /> {g.title}</div>
              {g.items.map((w) => row(w, g.key))}
            </div>
          ))}
          {!list.length && <p className="sempty">No workflows yet.</p>}
        </div>
        <div className="sfoot"><span title="One Markdown file per workflow; edit them by hand if you like.">~/those-guys/recipes</span></div>
      </nav>
      {sel.id === 'new' ? (
        <Editor key="new" initial={blank()} />
      ) : cur ? (
        <Editor key={cur.id} initial={cur} />
      ) : (
        <div className="welcome">
          <div>
            <p>A workflow is a prompt an agent runs for you, on demand or on a schedule.<br />Describe one in a sentence and your agent writes it.</p>
            <button className="btn go" onClick={() => set({ wfSel: { id: 'new' } })}>New workflow</button>
          </div>
        </div>
      )}
    </div>
  )
}

function Editor({ initial }: { initial: Workflow }) {
  const projects = useApp((s) => s.projects)
  const [f, setF] = useState(initial)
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

  /** `onlyThis`: save `w` without replacing the form, which may hold other edits. */
  const save = async (w: Workflow = f, onlyThis = false): Promise<Workflow | null> => {
    const schedule = w.schedule?.trim() || null
    const why = !w.name.trim() ? 'Give it a name.' : !w.prompt.trim() ? 'Write what the agent should do.' : !w.model.accountId ? 'Pick an agent to run it.' : !onlyThis && schedule && next?.error // `next` is the form's schedule
    if (why) return toast(why), null
    try {
      const saved = await call('workflows:save', { ...w, schedule, runs: undefined, modelGone: undefined, error: undefined })
      if (!onlyThis) setF(saved)
      set({ wfSel: { id: saved.id } })
      await refreshWorkflows()
      if (isNew) toast(saved.schedule || saved.on ? 'Saved, and paused. Switch it on to run on its own.' : 'Saved. Run it from here or from the project’s bottom bar.')
      return saved
    } catch (err) {
      toast(errText(err))
      return null
    }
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
    title: `Delete “${initial.name}”?`,
    body: 'Moves its recipe to the Trash. Its past runs stay readable here until then.',
    yes: 'Delete workflow',
    onYes: async () => {
      await call('workflows:delete', initial.id)
      set({ wfSel: { id: null } })
    },
  })
  const pickModel = (el: Element) =>
    popAt(el, <ModelPicker latest value={f.model} onPick={(model) => upd({ model })} work={f.mode} onWork={(mode) => upd({ mode })} />)

  if (initial.error) {
    return (
      <div className="wmain">
        <div className="tbar"><b>{initial.id}.md</b><span className="grow" />
          <button className="btn" onClick={() => call('workflows:reveal', initial.id)}>Show recipe</button>
          <button className="btn" onClick={del}>Delete</button>
        </div>
        <div className="wban err">This recipe can’t be read: {initial.error}. Fix it in the file; it shows up here once it reads.</div>
      </div>
    )
  }

  return (
    <div className="wmain" onKeyDown={(e) => { if (e.metaKey && e.key.toLowerCase() === 's') { e.preventDefault(); if (dirty || isNew) save() } }}>
      <div className="tbar">
        <b>{isNew ? 'New workflow' : initial.name}</b>
        <small>{isNew ? 'not saved yet' : `${initial.id}.md${dirty ? ' · edited' : ''}`}</small>
        <span className="grow" />
        {!isNew && (f.schedule || f.on) && (
          <label className="wsw" title={f.enabled ? (f.on ? 'Runs after meetings' : 'Runs on its schedule') : 'Paused: runs only when you start it'}>
            <input type="checkbox" role="switch" checked={f.enabled} onChange={(e) => toggle(e.target.checked)} /> {f.enabled ? 'On' : 'Paused'}
          </label>
        )}
        {!isNew && <button className="btn" onClick={run} title={f.projects.length > 1 ? 'Runs once in each project' : ''}>Run now</button>}
        {!isNew && <button className="btn" onClick={() => call('workflows:reveal', initial.id)}>Show recipe</button>}
        {!isNew && <button className="btn" onClick={del}>Delete</button>}
        <button className="btn go" disabled={!dirty && !isNew} onClick={() => save()}>Save <kbd>⌘S</kbd></button>
      </div>
      {initial.modelGone && (
        <div className="wban warn">
          {initial.modelGone} is no longer available, so it runs on {modelLabel({ ...f.model, model: 'default' })}.
          <button className="btn" onClick={(e) => pickModel(e.currentTarget)}>Pick a model</button>
        </div>
      )}
      <div className="wbody">
        <div className="wform">
          <Builder f={f} isNew={isNew} onDraft={(d, model) => upd({ name: d.name, prompt: d.prompt, schedule: d.schedule, ...(d.schedule ? { on: null } : {}), ...(isNew ? { model: { ...model, model: 'default' } } : {}) })} />
          <label className="wl">Name
            <input value={f.name} placeholder="Release notes" onChange={(e) => upd({ name: e.target.value })} />
          </label>
          <div className="wl">When
            <div className="seg" role="radiogroup">
              <button role="radio" aria-checked={f.schedule == null && !f.on} onClick={() => upd({ schedule: null, on: null })}>On demand</button>
              <button role="radio" aria-checked={f.schedule != null} onClick={() => upd({ schedule: f.schedule ?? '0 9 * * 1-5', on: null })}>On a schedule</button>
              <button role="radio" aria-checked={!!f.on} onClick={() => upd({ on: f.on ?? 'meeting-summary', schedule: null })}>After a meeting</button>
            </div>
            {f.on && (
              <>
                <select value={f.on} aria-label="Which meeting event" onChange={(e) => upd({ on: e.target.value as MeetingEvent })}>
                  <option value="meeting-summary">When its summary is written</option>
                  <option value="meeting-transcript">When its recording stops</option>
                </select>
                <small>Runs after every meeting{f.enabled ? '' : ', once switched on'}, with the meeting’s folder in the prompt.</small>
              </>
            )}
            {f.schedule != null && (
              <>
                <div className="wcron">
                  <input className="mono" value={f.schedule} aria-label="Cron schedule" placeholder="minute hour day month weekday" onChange={(e) => upd({ schedule: e.target.value })} />
                  <select value="" aria-label="Schedule presets" onChange={(e) => e.target.value && upd({ schedule: e.target.value })}>
                    <option value="">Presets</option>
                    {PRESETS.map(([label, cron]) => <option key={cron} value={cron}>{label}</option>)}
                  </select>
                </div>
                <small className={next?.error ? 'bad' : ''}>
                  {next?.error ?? (next?.at ? `Next: ${when(next.at)}${f.enabled ? '' : ', once switched on'}. Runs only while the app is open.` : next ? 'Never fires.' : ' ')}
                </small>
              </>
            )}
          </div>
          <div className="wl">Runs in
            {projects.map((p) => (
              <label key={p.id} className="wchk">
                <input type="checkbox" checked={f.projects.includes(p.path)} onChange={(e) => upd({ projects: e.target.checked ? [...f.projects, p.path] : f.projects.filter((x) => x !== p.path) })} />
                <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} /> {p.name}
              </label>
            ))}
            {f.projects.filter((x) => !projects.some((p) => p.path === x)).map((x) => (
              <label key={x} className="wchk" title="Not open as a project">
                <input type="checkbox" checked onChange={() => upd({ projects: f.projects.filter((y) => y !== x) })} /> <span className="mono">{x}</span>
              </label>
            ))}
            <small>{f.projects.length ? 'Runs once in each, and gets a button in their bottom bar.' : `No project: it runs in ~/those-guys/workspaces/${f.id || 'its-name'}.`}</small>
          </div>
          <div className="wl">Agent
            <button className="agent wagent" onClick={(e) => pickModel(e.currentTarget)}>
              <span className="ag">{acctLogo(f.model.accountId)}</span>
              <span className="agt"><b>{acctName(f.model.accountId)}</b><small>{modelLabel(f.model)} · {f.model.effort} · {MODES[f.mode] ?? f.mode}</small></span>
              <Chevron />
            </button>
          </div>
          <label className="wl wprompt">Prompt
            <textarea value={f.prompt} spellCheck={false} placeholder="What the agent does on each run. Nobody answers its questions, so be specific." onChange={(e) => upd({ prompt: e.target.value })} />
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
function Builder({ f, isNew, onDraft }: { f: Workflow; isNew: boolean; onDraft: (d: WorkflowDraft, model: ModelChoice) => void }) {
  const active = useApp((s) => s.projects.find((p) => p.id === s.active)?.path)
  const [text, setText] = useState('')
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
      <textarea value={text} rows={2} disabled={busy} aria-label="Describe the workflow"
        placeholder={fresh ? 'Describe it: “every Friday at 5pm, draft release notes from this week’s merged PRs”' : 'Ask for a change: “also on Mondays”, “post the summary as a GitHub issue”'}
        onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && e.metaKey) { e.preventDefault(); build() } }} />
      <div className="wbrow">
        <button className="agent" title="The agent that writes the workflow" onClick={(e) => popAt(e.currentTarget, <ModelPicker value={model} onPick={setModel} />)}>
          <span className="ag">{model && acctLogo(model.accountId)}</span>
          <span className="agt"><small>{model ? `${modelLabel(model)} · ${model.effort}` : 'Pick an agent'}</small></span>
          <Chevron />
        </button>
        <span className="grow" />
        <button className="btn go" title="⌘ Enter" disabled={busy || !text.trim() || !model} onClick={build}>
          {busy ? <><span className="led busy" style={{ ['--sc' as any]: 'currentColor' }} /> Writing…</> : fresh ? 'Write it' : 'Change it'}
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
  const where = (r: WorkflowRun) => projects.find((p) => p.path === r.cwd)?.name ?? (r.cwd.includes('/those-guys/workspaces/') ? 'workspace' : r.cwd)
  if (sel.chatId && chat) {
    return (
      <section className="pane focus wrun">
        <header className="ph">
          <button className="pa" title="Back to the runs" aria-label="Back to the runs" onClick={() => openWorkflow(w.id)}><Chevron d="M15 18l-6-6 6-6" /></button>
          <b>{chat.meta.title}</b>
          <span className="pmeta">{modelLabel(chat.meta.model)}</span>
        </header>
        <ChatPane pid={chat.meta.projectId} chatId={sel.chatId} focused />
      </section>
    )
  }
  return (
    <div className="wruns">
      <div className="sh">Runs</div>
      {w.runs?.map((r) => (
        <button key={r.chatId} className="sess" onClick={() => openWorkflow(w.id, r.chatId)}>
          <span className={`led ${r.status === 'running' ? 'busy' : 'on'}`} style={{ ['--sc' as any]: `var(${STATUS[r.status][0]})` }} />
          <span className="nm">{r.at ? when(r.at) : 'Starting'}<em>{where(r)}</em></span>
          <span className="chip" style={{ ['--cc' as any]: `var(${STATUS[r.status][0]})` }}>{STATUS[r.status][1]}</span>
        </button>
      ))}
      {!w.runs?.length && <p className="sempty">No runs yet. Run now, or wait for its schedule.</p>}
    </div>
  )
}
