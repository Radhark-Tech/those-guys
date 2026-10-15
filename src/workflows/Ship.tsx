import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, acctIcon, modelLabel, effortLabel, toast } from '../state/store'
import { menuAt, popAt } from '../ui'
import { call, errText, mod, kbd } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { WfTabs } from './Teams'
import { t } from '../../shared/i18n'
import type { ShipFlow, ShipStep } from '../../shared/types'

const G = ({ children }: { children: ReactNode }) => <svg className="g" viewBox="0 0 24 24" aria-hidden>{children}</svg>
const VARS = ['branch', 'base', 'pr_name', 'commit_message', 'pr_body']
const DRAFTED = ['pr_name', 'commit_message', 'pr_body']
/** What answering No can do at each kind of step. */
const NOS: Record<ShipStep['kind'], ShipStep['no'][]> = { ship: ['stop'], draft: [], pr: ['redraft', 'stop'], body: ['redraft', 'stop'], commit: ['skip', 'redraft', 'stop'], isdraft: ['skip'], custom: ['skip', 'stop'] }
const noLabel = (s: ShipStep, no: ShipStep['no']) =>
  no === 'stop' ? t("Stop, don't ship") : no === 'redraft' ? t('Draft another') : s.kind === 'commit' ? t("Don't commit; ship what's committed") : s.kind === 'isdraft' ? t('Ready for review') : t('Go on')
const PRESETS: [string, string, ShipStep][] = [
  [t('PR description'), t('Confirm the description the model drafts'), { kind: 'body', header: t('Description'), question: t('Use this description? $pr_body'), no: 'redraft' }],
  [t('Draft PR?'), t('Ask each time whether the PR opens as a draft'), { kind: 'isdraft', header: t('Draft PR'), question: t('Open it as a draft PR?'), no: 'skip' }],
  [t('Your own question'), t('Above Draft, its answer goes to the model as a note'), { kind: 'custom', header: t('Question'), question: '', no: 'skip' }],
]

/** Workflows → Ship: per project, the questions its Ship button (beside Done) asks in the chat, and who drafts the words. */
export function ShipView() {
  const projects = useApp((s) => s.projects)
  const active = useApp((s) => s.active)
  const [pick, setPick] = useState<string | null>(null)
  const pid = projects.find((p) => p.id === (pick ?? active))?.id ?? projects[0]?.id
  return (
    <div className="view skills wf">
      <nav className="slist" aria-label={t('Ship')}>
        <div className="shead"><b>{t('Workflows')}</b></div>
        <WfTabs />
        <div className="sscroll">
          {projects.length > 0 && <div className="sh">{t('Projects')}</div>}
          {projects.map((p) => (
            <button key={p.id} className="sess" aria-current={p.id === pid} onClick={() => setPick(p.id)}>
              <span className="led on" style={{ ['--sc' as any]: `var(${p.color})`, borderRadius: 2 }} />
              <span className="nm">{p.name}</span>
            </button>
          ))}
          {!projects.length && <p className="sempty">{t('Open a project to set how it ships.')}</p>}
        </div>
      </nav>
      {pid ? <Editor key={pid} pid={pid} /> : <div className="welcome" />}
    </div>
  )
}

function Editor({ pid }: { pid: string }) {
  const name = useApp((s) => s.projects.find((p) => p.id === pid)?.name ?? '')
  const [saved, setSaved] = useState<{ flow: ShipFlow; saved: boolean } | null>(null)
  const [f, setF] = useState<ShipFlow | null>(null)
  const [sel, setSel] = useState(0)
  const load = () => call('ship:get', pid).then((r) => (setSaved(r), setF(r.flow)), (err) => toast(errText(err)))
  useEffect(() => void load(), [pid])
  if (!f || !saved) return <div className="wmain" />
  const dirty = JSON.stringify(f) !== JSON.stringify(saved.flow)
  const upd = (p: Partial<ShipFlow>) => setF({ ...f, ...p })
  const setStep = (i: number, p: Partial<ShipStep>) => upd({ steps: f.steps.map((s, j) => (j === i ? { ...s, ...p } : s)) })
  const move = (i: number, d: number) => {
    const steps = [...f.steps]
    ;[steps[i], steps[i + d]] = [steps[i + d], steps[i]]
    upd({ steps })
    setSel(i + d)
  }
  const save = async () => {
    try {
      await call('ship:save', pid, f)
      setSaved({ flow: f, saved: true })
      toast(t('Saved. The Ship button asks this from now on.'))
    } catch (err) {
      toast(errText(err))
    }
  }
  const reset = async () => {
    await call('ship:save', pid)
    await load()
    setSel(0)
  }
  const add = (el: Element) => menuAt(el, [
    { heading: t('Add a question') },
    ...PRESETS.map(([label, note, step]) => ({
      icon: <G><path d="M12 5v14M5 12h14" /></G>,
      label: <>{label} <span style={{ color: 'var(--faint)' }}>· {note}</span></>,
      onClick: () => {
        // a custom question goes before Draft (its answer is a note for the model), the others last
        const at = step.kind === 'custom' ? Math.max(0, f.steps.findIndex((s) => s.kind === 'draft')) : f.steps.length
        upd({ steps: [...f.steps.slice(0, at), { ...step }, ...f.steps.slice(at)] })
        setSel(at)
      },
    })),
  ])
  const di = f.steps.findIndex((s) => s.kind === 'draft')
  let n = 0
  return (
    <div className="wmain" onKeyDown={(e) => { if (mod(e) && e.key.toLowerCase() === 's') { e.preventDefault(); if (dirty) save() } }}>
      <div className="tbar">
        <b>{t('Ship · {project}', { project: name })}</b>
        <small>{dirty ? t('edited') : saved.saved ? t('its own flow') : t('the default flow')}</small>
        <span className="grow" />
        {(saved.saved || dirty) && <button className="btn" onClick={reset}>{t('Reset to default')}</button>}
        <button className="btn go" disabled={!dirty} onClick={save}>{t('Save')} <kbd>{kbd('⌘S')}</kbd></button>
      </div>
      <p className="wnote sintro">{t('Ship (the sailboat beside Done) asks these in the session’s chat, one by one. At Draft, the model reads the changes and writes the PR name, commit message and description. Then the app commits, pushes and opens the PR.')}</p>
      <div className="wbody wship">
        <div className="wform">
          {f.steps.map((s, i) => {
            const moves = (
              <>
                <button className="ic" title={t('Move up')} aria-label={t('Move up')} disabled={i === 0} onClick={() => move(i, -1)}><G><path d="M6 15l6-6 6 6" /></G></button>
                <button className="ic" title={t('Move down')} aria-label={t('Move down')} disabled={i === f.steps.length - 1} onClick={() => move(i, 1)}><G><path d="M6 9l6 6 6-6" /></G></button>
              </>
            )
            if (s.kind === 'draft')
              return (
                <div key={i} className="scard draft" onFocus={() => setSel(i)}>
                  <div className="crow">
                    <span className="num"><G><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /></G></span>
                    <b>{t('Draft')}</b><small>{t('the model reads the changes and writes $pr_name, $commit_message and $pr_body')}</small>
                    <span className="grow" />{moves}
                  </div>
                  <div className="ansr">
                    {t('Drafted by')}
                    <button className="omodel" onClick={(e) => popAt(e.currentTarget, <ModelPicker readOnly value={f.model ?? null} onPick={(m) => upd({ model: m })} />)}>
                      {f.model ? <><span className="ag">{acctIcon(f.model.accountId)}</span><span className="ml">{modelLabel(f.model)} · {effortLabel(f.model.effort).toLowerCase()}</span></> : <span className="ml">{t('The session’s model, at its lowest effort')}</span>}
                    </button>
                    {f.model && <button className="tlink" onClick={() => upd({ model: undefined })}>{t('Use the session’s')}</button>}
                  </div>
                  <textarea value={f.notes} rows={2} spellCheck={false} aria-label={t('Notes for the model')} placeholder={t('How to write them, e.g. conventional commits, PR title under 60 characters, mention the Jira key from the branch name')} onChange={(e) => upd({ notes: e.target.value })} />
                </div>
              )
            n++
            const early = i < di ? DRAFTED.find((v) => s.question.includes('$' + v)) : undefined
            return (
              <Step key={i} n={n} s={s} open={sel === i} early={early} onFocus={() => setSel(i)} onChange={(p) => setStep(i, p)}
                tools={<>{moves}<button className="ic" title={t('Remove')} aria-label={t('Remove')} onClick={() => upd({ steps: f.steps.filter((_, j) => j !== i) })}><G><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" /></G></button></>} />
            )
          })}
          <button className="btn sadd" onClick={(e) => add(e.currentTarget)}><G><path d="M12 5v14M5 12h14" /></G>{t('Add a question')}</button>
          <label className="wchk"><input type="checkbox" checked={f.draftPr} onChange={(e) => upd({ draftPr: e.target.checked })} /> {t('Open PRs as drafts')}</label>
        </div>
      </div>
    </div>
  )
}

/** One question: its short name, its text with $variables, and what No does. Its variables show while it's being edited. */
function Step({ n, s, open, early, tools, onFocus, onChange }: { n: number; s: ShipStep; open: boolean; early?: string; tools: ReactNode; onFocus: () => void; onChange: (p: Partial<ShipStep>) => void }) {
  const q = useRef<HTMLInputElement>(null)
  const insert = (v: string) => {
    const el = q.current!
    const a = el.selectionStart ?? el.value.length
    const b = el.selectionEnd ?? a
    onChange({ question: el.value.slice(0, a) + '$' + v + el.value.slice(b) })
    requestAnimationFrame(() => el.setSelectionRange(a + v.length + 1, a + v.length + 1))
  }
  return (
    <div className="scard" aria-current={open} onFocus={onFocus}>
      <div className="crow">
        <span className="num">{n}</span>
        <input className="hdr" value={s.header} maxLength={40} aria-label={t('Short name')} onChange={(e) => onChange({ header: e.target.value })} />
        <span className="grow" />{tools}
      </div>
      <input ref={q} className="qt" value={s.question} maxLength={500} spellCheck={false} aria-label={t('Question')} placeholder={t('The question; $variables are filled in')} onChange={(e) => onChange({ question: e.target.value })} />
      {open && (
        <div className="vars">{t('Insert')}
          {VARS.map((v) => <button key={v} className={DRAFTED.includes(v) ? 'drafted' : ''} title={DRAFTED.includes(v) ? t('Written at Draft: use it below Draft') : undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => insert(v)}>${v}</button>)}
        </div>
      )}
      <div className="ansr">
        {t('No means')}
        <select value={s.no} disabled={NOS[s.kind].length < 2} aria-label={t('No means')} onChange={(e) => onChange({ no: e.target.value as ShipStep['no'] })}>
          {NOS[s.kind].map((x) => <option key={x} value={x}>{noLabel(s, x)}</option>)}
        </select>
      </div>
      {early && <div className="swarn">{t("{v} isn't written yet here: move this below Draft.", { v: '$' + early })}</div>}
    </div>
  )
}
