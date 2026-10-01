import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { Prefs } from '../../../main/look'
import type { FoundProject } from '../../../main/history'
import type { Detected } from '../look'
import { SOUNDS, LIGHT_THEMES, DARK_THEMES, type Sound, type Surfaces, type LightTheme, type DarkTheme } from '../../../shared/types'
import { AgentMark } from '../panes/AgentMark'
import { applyDark, applyLight, applyTheme, importHistory } from '../state/actions'
import { toast } from '../state/store'
import { importEditorLook } from './LookPrompt'
import { RailIcon, type RailIconSet } from './RailIcons'

/* First run: who you are, notifications, the app's look, then your CLI projects. Each step is saved, so a restart resumes it. */

type Step = NonNullable<Prefs['onboard']>
const STEPS: Step[] = ['name', 'notify', 'look', 'import']

const useProfile = create<{ prefs: Prefs | null; profile: boolean; importing: boolean }>(() => ({ prefs: null, profile: false, importing: false }))

export async function loadProfile() {
  useProfile.setState({ prefs: await window.tg.call('prefs:get') })
}
export const useRailIcons = () => useProfile((s) => s.prefs?.railIcons) ?? 'pixel'

export function setPref(patch: Partial<Prefs>) {
  useProfile.setState((s) => ({ prefs: { ...s.prefs, ...patch } }))
  window.tg.call('prefs:set', patch)
}

function Toggle({ on, set, label, hint }: { on: boolean; set: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="tgl">
      <span>{label}{hint && <small>{hint}</small>}</span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => set(e.target.checked)} />
    </label>
  )
}

function NotifySettings() {
  const p = useProfile((s) => s.prefs) ?? {}
  return (
    <div className="tgls">
      <Toggle on={p.notify !== false} set={(v) => setPref({ notify: v })} label="Notify me when an agent needs me" hint="Only while the app is in the background." />
      <Toggle on={!!p.soundDecision} set={(v) => setPref({ soundDecision: v })} label="Sound when an agent needs a decision" />
      {p.soundDecision && (
        <label className="tgl">
          <span>Alert sound</span>
          <select value={p.sound ?? 'Ping'} onChange={(e) => { const sound = e.target.value as Sound; setPref({ sound }); window.tg.call('sound:play', sound) }}>
            {Object.keys(SOUNDS).map((s) => <option key={s}>{s}</option>)}
          </select>
        </label>
      )}
    </div>
  )
}

function ThemePick() {
  const theme = useProfile((s) => s.prefs?.theme) ?? 'system'
  const pick = (t: Prefs['theme']) => {
    applyTheme(t)
    setPref({ theme: t })
  }
  return (
    <div className="themes" role="radiogroup" aria-label="Theme">
      {(['light', 'dark', 'system'] as const).map((t) => (
        <button key={t} role="radio" aria-checked={theme === t} className={`themeopt ${t}`} onClick={() => pick(t)}>
          <i><b /><b /><b /></i>
          {t === 'system' ? 'Match macOS' : t[0].toUpperCase() + t.slice(1)}
        </button>
      ))}
    </div>
  )
}

/** The rail's icon set; each option previews its own icons in their view colours. */
function RailIconPick() {
  const cur = useRailIcons()
  const sets: [RailIconSet, string][] = [['pixel', 'Pixel'], ['alive', 'Alive']]
  return (
    <div className="themes" role="radiogroup" aria-label="Rail icons">
      {sets.map(([set, label]) => (
        <button key={set} role="radio" aria-checked={cur === set} className="themeopt" onClick={() => setPref({ railIcons: set })}>
          <i className="icons">
            {(['sessions', 'code', 'skills', 'workflows'] as const).map((n, k) => (
              <span key={n} style={{ ['--c' as any]: `var(${['--claude', '--codex', '--gemini', '--tunnel'][k]})` }}><RailIcon name={n} set={set} /></span>
            ))}
          </i>
          {label}
        </button>
      ))}
    </div>
  )
}

/** Which palette light or dark uses; the swatch is drawn from the palette itself. */
export function PalettePick({ mode }: { mode: 'light' | 'dark' }) {
  const list: Record<string, Surfaces> = mode === 'dark' ? DARK_THEMES : LIGHT_THEMES
  const cur = useProfile((s) => (mode === 'dark' ? s.prefs?.darkTheme : s.prefs?.lightTheme)) ?? Object.keys(list)[0]
  return (
    <div className="themes" role="radiogroup" aria-label={`${mode === 'dark' ? 'Dark' : 'Light'} theme`}>
      {Object.entries(list).map(([n, p]) => (
        <button key={n} role="radio" aria-checked={cur === n} className="themeopt" onClick={() => pickPalette(mode, n)}>
          <i style={{ background: p.bg }}><b style={{ background: p.chrome }} /><b style={{ background: p.raised }} /><b style={{ background: p.raised }} /></i>
          {n[0].toUpperCase() + n.slice(1)}
        </button>
      ))}
    </div>
  )
}
export function pickPalette(mode: 'light' | 'dark', name: string) {
  if (mode === 'dark') { applyDark(name as DarkTheme); setPref({ darkTheme: name as DarkTheme }) }
  else { applyLight(name as LightTheme); setPref({ lightTheme: name as LightTheme }) }
}

/** "those guys" with the wordmark's colored letters, for use inside text. */
const Brand = () => <b className="brand"><span>t</span><span>h</span><span>o</span><span>s</span><span>e</span> guys</b>

const initial = (name?: string) => (name?.trim()[0] ?? '?').toUpperCase()

/** Pick which CLI projects to bring in; their sessions land in the sidebar as done. */
function ImportStep({ onDone }: { onDone: () => void }) {
  const [found, setFound] = useState<FoundProject[] | null>(null)
  const [pick, setPick] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    window.tg.call('history:scan').then((f) => {
      setFound(f)
      setPick(new Set(f.filter((p) => p.sessions[0].updatedAt > Date.now() - 14 * 864e5).map((p) => p.path)))
    }, () => setFound([]))
  }, [])
  const flip = (path: string) => setPick((s) => (s.delete(path) ? new Set(s) : new Set(s.add(path))))
  const run = async () => {
    setBusy(true)
    try {
      const r = await window.tg.call('history:import', [...pick])
      await importHistory(r)
      const n = r.reduce((a, x) => a + x.chats.length, 0)
      toast(`Imported ${n} session${n === 1 ? '' : 's'} from ${r.length} project${r.length === 1 ? '' : 's'}`)
      onDone()
    } catch (e: any) {
      toast(e?.message ?? 'Import failed')
      setBusy(false)
    }
  }
  return (
    <>
      <h3>Bring in your projects?</h3>
      <p>These folders have Claude Code or Codex sessions from the last 30 days. Picked ones open as projects, with their sessions in the sidebar marked done, ready to pick back up.</p>
      {!found ? (
        <p className="imscan">Looking through your Claude Code and Codex history…</p>
      ) : !found.length ? (
        <p className="imscan">No recent sessions found.</p>
      ) : (
        <div className="imlist">
          {found.map((p) => (
            <div key={p.path} className={`imrow${pick.has(p.path) ? ' on' : ''}`}>
              <input type="checkbox" checked={pick.has(p.path)} onChange={() => flip(p.path)} aria-label={`Import ${p.name}`} />
              <details>
                <summary>
                  <b>{p.name}</b>
                  {[...new Set(p.sessions.map((s) => s.provider))].map((pr) => <span key={pr} className="immark" style={{ color: `var(--${pr})` }}><AgentMark provider={pr} /></span>)}
                  {p.known && <em>already open</em>}
                  <small>{p.sessions.length} session{p.sessions.length === 1 ? '' : 's'} · last used {new Date(p.sessions[0].updatedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}</small>
                  <code>{p.path}</code>
                </summary>
                <ul>{p.sessions.map((s) => <li key={s.sessionId}>✓ {s.title}</li>)}</ul>
              </details>
            </div>
          ))}
        </div>
      )}
      <div className="acts">
        <button className="btn ghost" onClick={onDone} disabled={busy}>{found?.length ? 'Skip' : 'Finish'}</button>
        {!!found?.length && <button className="btn go" onClick={run} disabled={busy || !pick.size}>{busy ? 'Importing…' : `Import ${pick.size} project${pick.size === 1 ? '' : 's'}`}</button>}
      </div>
    </>
  )
}

export function Onboarding() {
  const prefs = useProfile((s) => s.prefs)
  const importing = useProfile((s) => s.importing)
  const [name, setName] = useState('')
  const [editors, setEditors] = useState<Detected[]>([])
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    window.tg.call('look:detect').then(setEditors, () => {})
  }, [])
  if (!prefs) return null
  const step: Step = importing ? 'import' : prefs.onboard ?? 'name'
  if (step === 'done') return null
  const go = (next: Step) => setPref({ onboard: next })
  const finish = () => (importing ? useProfile.setState({ importing: false }) : go('done'))

  return (
    <div className="scrim onb">
      <div className="dlg onbdlg" role="dialog" aria-label="Welcome to those guys">
        {!importing && <div className="dots">{STEPS.map((s) => <i key={s} className={s === step ? 'on' : STEPS.indexOf(s) < STEPS.indexOf(step) ? 'past' : ''} />)}</div>}
        {step === 'name' && (
          <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) { setPref({ name: name.trim() }); go('notify') } }}>
            <h1 className="hi"><span>t</span><span>h</span><span>o</span><span>s</span><span>e</span>&nbsp;guys</h1>
            <h3>Hi! What should we call you?</h3>
            <p>Just a name. No email, no password: everything stays on this Mac.</p>
            <input className="onbin" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" maxLength={40} />
            <div className="acts"><button className="btn go" disabled={!name.trim()}>Continue</button></div>
          </form>
        )}
        {step === 'notify' && (
          <>
            <h3>Know when an agent needs you</h3>
            <p>While you're in another app, <Brand /> pings you when an agent asks for permission, has a question or a plan to review. macOS asks you to allow it the first time.</p>
            <div className="onbrow">
              <button className={`btn${asked ? '' : ' go'}`} onClick={() => { window.tg.call('notify:test', asked ? 'Test notification' : `You're all set, ${prefs.name ?? 'friend'}`); setAsked(true) }}>{asked ? 'Send a test notification' : 'Enable notifications'}</button>
              <button className="btn ghost" onClick={() => window.tg.call('notify:settings')}>Open notification settings ↗</button>
            </div>
            <NotifySettings />
            <div className="acts">
              <button className="btn ghost" onClick={() => go('name')} style={{ marginRight: 'auto' }}>Back</button>
              <button className="btn go" onClick={() => go('look')}>Continue</button>
            </div>
          </>
        )}
        {step === 'look' && (
          <>
            <h3>Pick your look</h3>
            <p>You can change it anytime from your profile.</p>
            <ThemePick />
            {editors.map((d) => (
              <div key={d.product} className="onbrow">
                <button className="btn" onClick={() => importEditorLook(d.product).catch((e) => toast(e?.message ?? 'Import failed'))}>◐ Use my {d.name} look</button>
                <small>{d.colorTheme}{d.iconTheme ? ` · ${d.iconTheme}` : ''}{d.editorFont ? ` · ${d.editorFont}` : ''}</small>
              </div>
            ))}
            <div className="acts">
              <button className="btn ghost" onClick={() => go('notify')} style={{ marginRight: 'auto' }}>Back</button>
              <button className="btn go" onClick={() => go('import')}>Continue</button>
            </div>
          </>
        )}
        {step === 'import' && <ImportStep onDone={finish} />}
      </div>
    </div>
  )
}

function AppSettings() {
  const p = useProfile((s) => s.prefs) ?? {}
  return (
    <div className="tgls">
      <Toggle on={!!p.awake} set={(v) => setPref({ awake: v })} label="Keep Mac awake" hint="While the app is open. Closing the lid still sleeps unless an external display is connected." />
    </div>
  )
}

/** The avatar in the top bar that opens the profile. */
export function Avatar() {
  const name = useProfile((s) => s.prefs?.name)
  return <button className="avatar" title={name ? `${name} · profile` : 'Profile'} aria-label="Your profile" onClick={() => useProfile.setState({ profile: true })}>{initial(name)}</button>
}

export function Profile() {
  const open = useProfile((s) => s.profile)
  const name = useProfile((s) => s.prefs?.name) ?? ''
  const [draft, setDraft] = useState(name)
  useEffect(() => setDraft(name), [open, name])
  if (!open) return null
  const close = () => {
    if (draft.trim() && draft.trim() !== name) setPref({ name: draft.trim() })
    useProfile.setState({ profile: false })
  }
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()} onKeyDown={(e) => e.key === 'Escape' && close()}>
      <div className="dlg profdlg" role="dialog" aria-label="Your profile">
        <div className="profhd">
          <h3>Your profile</h3>
          <button className="pa" aria-label="Close" onClick={close}>×</button>
        </div>
        <div className="card me">
          <span className="avatar big">{initial(draft || name)}</span>
          <input className="onbin" value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => draft.trim() && setPref({ name: draft.trim() })} maxLength={40} aria-label="Your name" />
        </div>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg></span>Notifications &amp; sounds</h4>
          <NotifySettings />
          <div className="onbrow">
            <button className="btn" onClick={() => window.tg.call('notify:test', 'Test notification')}>Send a test</button>
            <button className="btn ghost" onClick={() => window.tg.call('notify:settings')}>Open notification settings ↗</button>
          </div>
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg></span>Appearance</h4>
          <ThemePick />
          <p>Rail icons</p>
          <RailIconPick />
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg></span>Dark theme</h4>
          <p>Used by Dark, and by Match macOS at night.</p>
          <PalettePick mode="dark" />
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg></span>Light theme</h4>
          <p>Used by Light, and by Match macOS by day.</p>
          <PalettePick mode="light" />
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></svg></span>App</h4>
          <AppSettings />
          <p className="mono">Version {__APP_VERSION__}</p>
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="M7 10l5 5 5-5M12 15V3" /></svg></span>Your CLI history</h4>
          <p>Bring in projects and sessions from Claude Code and Codex.</p>
          <div className="onbrow"><button className="btn" onClick={() => useProfile.setState({ profile: false, importing: true })}>Import sessions…</button></div>
        </section>
      </div>
    </div>
  )
}
