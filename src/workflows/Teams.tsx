import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, set, acctIcon, acctLogo, modelLabel, defaultModel, effortLabel, toast } from '../state/store'
import { openTeam, refreshTeams } from '../state/actions'
import { popAt, menuAt, confirmDlg, NewButton } from '../ui'
import { call, errText, mod, kbd } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { TEAM_ICON, teamLine } from '../panes/ChatPane'
import { TEMPLATES, fromTemplate } from './teamTemplates'
import { useKept } from './kept'
import { t } from '../../shared/i18n'
import type { ModelChoice, PermissionMode, Team, TeamDraft, Worker } from '../../shared/types'

const G = ({ children }: { children: ReactNode }) => <svg className="g" viewBox="0 0 24 24" aria-hidden>{children}</svg>
const Chevron = () => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>

/** Ship is hidden for now (the toolbar's button and Workflows › Ship); true brings both back. */
export const SHIP_ON = false

/** Workflows | Teams | Ship, atop each list: teams are global and never mixed into the workflow list; Ship is per project. */
export function WfTabs() {
  const tab = useApp((s) => s.wfTab)
  return (
    <div className="seg wtabs" role="radiogroup" aria-label={t('Workflows or teams')}>
      <button role="radio" aria-checked={tab === 'flows'} onClick={() => set({ wfTab: 'flows' })}>{t('Workflows')}</button>
      <button role="radio" aria-checked={tab === 'teams'} onClick={() => set({ wfTab: 'teams' })}>{t('Teams')}</button>
      {SHIP_ON && <button role="radio" aria-checked={tab === 'ship'} onClick={() => set({ wfTab: 'ship' })}>{t('Ship')}</button>}
    </div>
  )
}

/** Skills | Teams, atop the Skills view's list: teams are reusable setups too, used from Orchestrate and by loops. */
export function SkillsTabs() {
  const tab = useApp((s) => s.skillsTab)
  return (
    <div className="seg wtabs" role="radiogroup" aria-label={t('Skills or teams')}>
      <button role="radio" aria-checked={tab === 'skills'} onClick={() => set({ skillsTab: 'skills' })}>Skills</button>
      <button role="radio" aria-checked={tab === 'teams'} onClick={() => set({ skillsTab: 'teams' })}>{t('Teams')}</button>
    </div>
  )
}

/** The orchestrator's permission mode; its workers follow it (or are read only). */
const MODES: [PermissionMode, string][] = [['auto', t('Auto')], ['acceptEdits', t('Auto-approve edits')], ['default', t('Asks before edits')]]
const modeName = (m: PermissionMode) => MODES.find(([k]) => k === m)?.[1] ?? m
const nextMode = (m: PermissionMode) => MODES[(MODES.findIndex(([k]) => k === m) + 1) % MODES.length][0]

/** Roles to start from; the role names and briefs are what the orchestrator reads, so they stay English. */
const PRESETS: [string, string, Worker['mode'], string][] = [
  [t('Implementer'), 'implementer', 'lead', 'Writes the code for each step it is handed.'],
  [t('Reviewer'), 'reviewer', 'review', 'Reviews each diff against the plan. Never edits.'],
  [t('Tester'), 'tester', 'lead', 'Writes and runs the tests for what changed.'],
  [t('Docs writer'), 'docs', 'lead', 'Updates the README and docs for what changed.'],
]

const summary = (x: Team) => (x.error ? t("Can't read the team file") : `${teamLine(x)}`)
/** What the file holds, to tell an edited form from the saved one. */
const core = (x: Team) => JSON.stringify([x.name, x.model, x.mode, x.workers, x.instructions])

function blank(): Team {
  const m = defaultModel()
  return { id: '', name: '', model: m ?? { accountId: '', model: 'default', effort: 'high' }, mode: 'auto', workers: [], instructions: '' }
}

/** Every team (global: any project orchestrates with them), each opening its organogram. */
export function TeamsView() {
  const list = useApp((s) => s.teams)
  const sel = useApp((s) => s.teamSel)
  useEffect(() => void refreshTeams(), [])
  const cur = list.find((x) => x.id === sel)
  return (
    <div className="view skills wf">
      <nav className="slist" aria-label={t('Teams')}>
        <div className="shead">
          <b>Skills</b>
          <NewButton title={t('New team')} onClick={() => openTeam('new')} />
        </div>
        <SkillsTabs />
        <div className="sscroll">
          {list.length > 0 && <div className="sh">{t('All projects')}</div>}
          {list.map((x) => (
            <button key={x.id} className="sess" aria-current={sel === x.id} onClick={() => openTeam(x.id)}>
              <span className="tbadge" style={x.error ? { ['--c' as any]: 'var(--err)' } : undefined}>{TEAM_ICON}</span>
              <span className="nm">{x.name}<em>{summary(x)}</em></span>
            </button>
          ))}
          {!list.length && <p className="sempty">{t('No teams yet.')}</p>}
        </div>
        <div className="sfoot"><span title={t('One Markdown file per team; edit them by hand if you like.')}>~/those-guys/teams</span></div>
      </nav>
      {sel === 'new' ? (
        <Editor key="new" initial={blank()} />
      ) : cur ? (
        <Editor key={cur.id} initial={cur} />
      ) : (
        <div className="welcome">
          <div>
            <p>{t('A team is an orchestrator and the workers it hands work to. You talk to the orchestrator; it splits the work, checks every result and reports back.')}<br />{t('Use one from New terminal → Orchestrate… in any project, or right after a plan.')}</p>
            <button className="btn go" onClick={() => openTeam('new')}>{t('New team')}</button>
          </div>
        </div>
      )}
    </div>
  )
}

function Editor({ initial }: { initial: Team }) {
  const [f, setF, forget] = useKept(`team:${initial.id || 'new'}`, initial, (x) => core(x) !== core(initial))
  const upd = (p: Partial<Team>) => setF((x) => ({ ...x, ...p }))
  const setWorker = (i: number, p: Partial<Worker>) => setF((x) => ({ ...x, workers: x.workers.map((w, j) => (j === i ? { ...w, ...p } : w)) }))
  const isNew = !initial.id
  // what the form was last in step with; the file changing on disk (hand edit, sync) replaces an unedited form
  const [base, setBase] = useState(initial)
  if (core(base) !== core(initial)) {
    setBase(initial)
    if (core(f) === core(base)) setF(initial)
  }
  const dirty = core(f) !== core(initial)

  // the save in flight: a later one waits for it, and a new team's second save (⌘S twice) is that same one, not a second file
  const saving = useRef<Promise<void> | null>(null)
  const save = async () => {
    const why = !f.name.trim() ? t('Give it a name.') : !f.model.accountId ? t('Pick a model for the orchestrator.') : !f.workers.length ? t('Add at least one worker.') : f.workers.some((w) => !w.role.trim()) ? t('Every worker needs a role.') : ''
    if (why) return toast(why)
    if (saving.current) {
      await saving.current
      if (isNew) return
    }
    const p = (async () => {
      try {
        const saved = await call('teams:save', { ...f, error: undefined })
        setF(saved)
        if (isNew) forget()
        set({ teamSel: saved.id })
        await refreshTeams()
        if (isNew) toast(t('Saved. Use it from New terminal → Orchestrate… in any project.'))
      } catch (err) {
        toast(errText(err))
      }
    })()
    saving.current = p
    void p.then(() => saving.current === p && (saving.current = null))
    return p
  }
  const del = () => confirmDlg({
    title: t('Delete “{name}”?', { name: initial.name }),
    body: t('Moves its file to the Trash. Orchestrators already running keep their team.'),
    yes: t('Delete team'),
    onYes: async () => {
      await call('teams:delete', initial.id)
      forget()
      set({ teamSel: null })
    },
  })

  if (initial.error) {
    return (
      <div className="wmain">
        <div className="tbar"><b>{initial.id}.md</b><span className="grow" /><button className="btn" onClick={del}>{t('Delete')}</button></div>
        <div className="wban err">{t('This team file can’t be read: {error}. Fix it in the file; it shows up here once it reads.', { error: initial.error })}</div>
      </div>
    )
  }

  return (
    <div className="wmain" onKeyDown={(e) => { if (mod(e) && e.key.toLowerCase() === 's') { e.preventDefault(); if (dirty || isNew) save() } }}>
      <div className="tbar">
        <b>{isNew ? t('New team') : initial.name}</b>
        <small>{isNew ? t('not saved yet') : `${initial.id}.md${dirty ? ` · ${t('edited')}` : ''}`}</small>
        <span className="grow" />
        {!isNew && <button className="btn" onClick={del}>{t('Delete')}</button>}
        <button className="btn go" disabled={!dirty && !isNew} onClick={save}>{t('Save')} <kbd>{kbd('⌘S')}</kbd></button>
      </div>
      <div className={`wbody wteam${isNew ? ' tpls' : ''}`}>
        <div className="wform">
          <Builder k={`team:${initial.id || 'new'}`} f={f} onDraft={(d) => upd({ name: d.name, model: d.model, mode: d.mode, workers: d.workers, instructions: d.instructions })} />
          <label className="wl">{t('Name')}
            <input value={f.name} placeholder={t('Build & review')} onChange={(e) => upd({ name: e.target.value })} />
          </label>
          <div className="wl">{t('Team')}
            <Organogram f={f} upd={upd} setWorker={setWorker} />
          </div>
          <label className="wl wprompt">{t('Orchestrator instructions')}
            <textarea value={f.instructions} spellCheck={false} placeholder={t('How this team works through a task: who does what, in what order, what to check before moving on. Create team writes this for you.')} onChange={(e) => upd({ instructions: e.target.value })} />
          </label>
        </div>
        {isNew && <Templates cur={f.name} onPick={setF} />}
      </div>
    </div>
  )
}

/** The orchestrator on top, its workers under it: each a role, a model on any account, permissions and one line on what it's for. */
function Organogram({ f, upd, setWorker }: { f: Team; upd: (p: Partial<Team>) => void; setWorker: (i: number, p: Partial<Worker>) => void }) {
  const pick = (el: Element, value: ModelChoice, onPick: (m: ModelChoice) => void, lead?: boolean, readOnly?: boolean) => popAt(el, <ModelPicker value={value} onPick={onPick} lead={lead} readOnly={readOnly} />)
  const free = (role: string) => {
    let r = role
    for (let n = 2; f.workers.some((w) => w.role.toLowerCase() === r.toLowerCase()); n++) r = `${role} ${n}`
    return r
  }
  const model = () => defaultModel() ?? f.model
  const add = (el: Element) => menuAt(el, [
    { heading: t('Add a worker') },
    ...PRESETS.map(([label, role, mode, brief]) => ({ icon: TEAM_ICON, label, onClick: () => upd({ workers: [...f.workers, { role: free(role), model: model(), mode, brief }] }) })),
    { sep: true },
    { icon: <G><path d="M12 5v14M5 12h14" /></G>, label: t('Custom role'), onClick: () => upd({ workers: [...f.workers, { role: free('worker'), model: model(), mode: 'lead', brief: '' }] }) },
  ])
  const chip = (m: ModelChoice, onClick: (el: Element) => void) => (
    <button className="omodel" onClick={(e) => onClick(e.currentTarget)}>
      <span className="ag">{acctIcon(m.accountId)}</span><span className="ml">{m.accountId ? `${modelLabel(m)} · ${effortLabel(m.effort).toLowerCase()}` : t('Pick a model')}</span><Chevron />
    </button>
  )
  // no | or line breaks: the file keeps a worker on one line, split by |
  const oneLine = (v: string) => v.replace(/[|\n]/g, ' ')
  return (
    <div className="org">
      <div className="oc lead">
        <span className="k">{t('Orchestrator')}</span>
        {chip(f.model, (el) => pick(el, f.model, (m) => upd({ model: m }), true))}
        <button className="pchip" title={t('Permissions: click to change')} onClick={() => upd({ mode: nextMode(f.mode) })}>{modeName(f.mode)}</button>
        <span className="lnote">{t('Workers follow this mode: what it allows they just do; for anything more, the orchestrator asks you.')}</span>
      </div>
      <div className="stem" />
      <div className="kids">
        {f.workers.map((w, i) => (
          <div className="kid" key={i}>
            <div className="oc">
              <button className="x" title={t('Remove')} aria-label={t('Remove')} onClick={() => upd({ workers: f.workers.filter((_, j) => j !== i) })}><G><path d="M6 6l12 12M18 6L6 18" /></G></button>
              <input className="rolein" type="text" value={w.role} aria-label={t('Role')} onChange={(e) => setWorker(i, { role: oneLine(e.target.value) })} />
              {chip(w.model, (el) => pick(el, w.model, (m) => setWorker(i, { model: m }), false, w.mode === 'review'))}
              <button className="pchip" title={t('Permissions: click to change')} onClick={() => setWorker(i, { mode: w.mode === 'review' ? 'lead' : 'review' })}>
                {w.mode === 'review' ? t('Read only') : t('{mode}, like the orchestrator', { mode: modeName(f.mode) })}
              </button>
              {/* one → up to 2, 3, 5 → as many as it sees fit → one */}
              <button className={`pchip${w.many ? ' on' : ''}`} title={t('How many the orchestrator may run at once: click to change')} onClick={() => {
                const next = [undefined, 2, 3, 5, 0][[undefined, 2, 3, 5, 0].indexOf(w.many ? w.max ?? 0 : undefined) + 1]
                setWorker(i, next === undefined ? { many: undefined, max: undefined } : { many: true, max: next || undefined })
              }}>
                {!w.many ? t('One at a time') : w.max ? t('Up to {n} at once', { n: w.max }) : t('As many as it sees fit')}
              </button>
              <textarea className="brief" value={w.brief} placeholder={t('What it’s for, in one line')} aria-label={t('Brief')} onChange={(e) => setWorker(i, { brief: oneLine(e.target.value) })} />
            </div>
          </div>
        ))}
        <div className="kid"><button className="oc add" onClick={(e) => add(e.currentTarget)}><G><path d="M12 5v14M5 12h14" /></G>{t('Add worker')}</button></div>
      </div>
    </div>
  )
}

/** Teams to start from, beside the new team's form, with models picked from the accounts there are; picking one fills the whole form. */
function Templates({ cur, onPick }: { cur: string; onPick: (x: Team) => void }) {
  const accounts = useApp((s) => s.accounts)
  return (
    <aside className="wl ttpl">{t('Start from a template')}
      {TEMPLATES.map((tpl) => {
        const x = fromTemplate(tpl, accounts)
        return (
          <button key={tpl.name} className="tpl" aria-pressed={cur === x.name} onClick={() => onPick(x)}>
            <b>{x.name}</b>
            <span>{tpl.blurb}</span>
            <em>{teamLine(x)}</em>
          </button>
        )
      })}
    </aside>
  )
}

/** A sentence in, a team out: the picked model drafts the orchestrator, the workers and the instructions (or changes them). */
function Builder({ k, f, onDraft }: { k: string; f: Team; onDraft: (d: TeamDraft) => void }) {
  const [text, setText] = useKept(`${k}:prompt`, '', (x) => !!x.trim())
  const [model, setModel] = useState<ModelChoice | null>(() => defaultModel())
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string>()
  const [err, setErr] = useState<string>()
  const fresh = !f.workers.length
  const build = async () => {
    if (!text.trim() || !model || busy) return
    setBusy(true)
    setErr(undefined)
    try {
      const draft = fresh ? undefined : { name: f.name.trim() || 'Team', model: f.model, mode: f.mode, workers: f.workers, instructions: f.instructions }
      const d = await call('teams:build', text, model, draft)
      onDraft(d)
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
      <div className="wbt"><G><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /></G>{t('Edit team with a prompt')}</div>
      <textarea value={text} rows={2} disabled={busy} aria-label={t('Describe the team')}
        placeholder={fresh ? t('Describe it: “Codex leads and checks every step, Opus builds, a GPT reviewer reads each diff”') : t('Ask for a change: “add a tester on Sonnet”, “reviewer on Opus”, “no tester”')}
        onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && mod(e)) { e.preventDefault(); build() } }} />
      <div className="wbrow">
        <button className="agent" title={t('The model that drafts the team')} onClick={(e) => popAt(e.currentTarget, <ModelPicker readOnly value={model} onPick={setModel} />)}>
          <span className="ag">{model && acctLogo(model.accountId)}</span>
          <span className="agt"><small>{model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : t('Pick an agent')}</small></span>
          <Chevron />
        </button>
        <span className="grow" />
        <button className="btn go" title={kbd('⌘↩')} disabled={busy || !text.trim() || !model} onClick={build}>
          {busy ? <><span className="led busy" style={{ ['--sc' as any]: 'currentColor' }} /> {t('Writing…')}</> : fresh ? t('Create team') : t('Change it')}
        </button>
      </div>
      {note && <p className="wnote">{note}</p>}
      {err && <pre className="werr">{err}</pre>}
    </div>
  )
}
