import { useEffect, useState } from 'react'
import { errText, isWin, OS } from '../api'
import { create } from 'zustand'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { Prefs } from '../../../main/look'
import type { FoundProject } from '../../../main/history'
import type { Detected } from '../look'
import { SOUNDS, type Sound, type LightTheme, type DarkTheme, type Provider, type SyncStatus } from '../../../shared/types'
import { LANGS, type LangPref } from '../../../shared/i18n'
import { AgentMark } from '../panes/AgentMark'
import { addPane, applyDark, applyLight, applyTheme, importHistory, refreshAccounts } from '../state/actions'
import { toast, useApp } from '../state/store'
import { importEditorLook } from './LookPrompt'

/* First run: who you are, notifications, the app's look, sync (optional), then your CLI projects. Each step is saved, so a restart resumes it. */

type Step = NonNullable<Prefs['onboard']>
const STEPS: Step[] = ['name', 'notify', 'look', 'sync', 'import']

// wslPending: the WSL offer may still come (Windows), so other offers wait for it
const useProfile = create<{ prefs: Prefs | null; profile: boolean; importing: boolean; wslPending: boolean }>(() => ({ prefs: null, profile: false, importing: false, wslPending: isWin }))

export async function loadProfile() {
  useProfile.setState({ prefs: await window.tg.call('prefs:get') })
}
export const useRailIcons = () => useProfile((s) => s.prefs?.railIcons) ?? 'pixel'

export function setPref(patch: Partial<Prefs>) {
  useProfile.setState((s) => ({ prefs: { ...s.prefs, ...patch } }))
  return window.tg.call('prefs:set', patch)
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
    applyTheme(t, true)
    setPref({ theme: t })
  }
  return (
    <div className="themes" role="radiogroup" aria-label="Theme">
      {(['light', 'dark', 'system'] as const).map((t) => (
        <button key={t} role="radio" aria-checked={theme === t} className={`themeopt ${t}`} onClick={() => pick(t)}>
          <i><b /><b /><b /></i>
          {t === 'system' ? `Match ${OS.name}` : t[0].toUpperCase() + t.slice(1)}
        </button>
      ))}
    </div>
  )
}

/** The UI language: texts are translated as the modules load, so the window reloads in it. */
function LangPick() {
  const lang = useProfile((s) => s.prefs?.lang) ?? 'system'
  return (
    <div className="tgls">
      <label className="tgl">
        <span>Language</span>
        <select value={lang} onChange={(e) => void setPref({ lang: e.target.value as LangPref }).then(() => location.reload())}>
          <option value="system">Match {OS.name}</option>
          {Object.entries(LANGS).map(([k, name]) => <option key={k} value={k}>{name}</option>)}
        </select>
      </label>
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
            <p>Just a name. No email, no password: everything stays on {OS.machine}.</p>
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
              <button className="btn go" onClick={() => go('sync')}>Continue</button>
            </div>
          </>
        )}
        {step === 'sync' && (
          <>
            <h3>Using another computer too?</h3>
            <p>Optional: skip it, or set it up later from your profile.</p>
            <SyncSettings />
            <div className="acts">
              <button className="btn ghost" onClick={() => go('look')} style={{ marginRight: 'auto' }}>Back</button>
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
      <Toggle on={!!p.awake} set={(v) => setPref({ awake: v })} label={isWin ? 'Keep the PC awake' : 'Keep Mac awake'} hint="While the app is open. Closing the lid still sleeps unless an external display is connected." />
      {isWin && (
        <>
          <Toggle on={!!p.mcp} set={(v) => setPref({ mcp: v })} label="Let agents control this app" hint="Claude Code in a terminal can open projects, chats and panes here." />
          <div className="onbrow">
            <button className="btn" onClick={async () => (await navigator.clipboard.writeText(await window.tg.call('app:mcpSetup')), toast('Copied. Run it in a terminal.'))}>Copy Claude Code setup command</button>
            <button className="btn ghost" onClick={() => window.tg.call('app:revealLog')}>Reveal debug log</button>
          </div>
        </>
      )}
    </div>
  )
}

/** Chats, workflows and meetings with the user's other computers, through a private git repo they own. */
function SyncSettings() {
  const [st, setSt] = useState<SyncStatus | null>(null)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    void window.tg.call('sync:get').then(setSt)
    return window.tg.on((ch, p) => ch === 'sync:status' && setSt(p))
  }, [])
  const act = async (f: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await f()
    } catch (e) {
      toast(errText(e))
    } finally {
      setBusy(false)
    }
  }
  if (!st) return null
  if (!st.url)
    return (
      <>
        <p>Pick up a repo's chats on your other computers, with your workflows and meetings. They're kept in a private git repo you own.</p>
        <div className="onbrow">
          <input className="onbin" value={url} placeholder="git@github.com:you/those-guys-sync.git" onChange={(e) => setUrl(e.target.value)} aria-label="Sync repo URL" />
          <button className="btn go" disabled={busy || !url.trim()} onClick={() => act(async () => setSt(await window.tg.call('sync:set', url)))}>Turn on</button>
        </div>
        <div className="onbrow"><button className="btn ghost" disabled={busy} onClick={() => act(async () => setUrl(await window.tg.call('sync:create')))}>Create a private repo on GitHub</button></div>
      </>
    )
  const at = st.last && new Date(st.last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return (
    <>
      <p>Syncing with <span className="mono">{st.url}</span></p>
      <p className="mono">{st.busy ? 'Syncing…' : st.error ? `Failed: ${st.error}` : at ? `Synced at ${at}` : 'Not synced yet'}</p>
      <div className="onbrow">
        <button className="btn" disabled={st.busy} onClick={() => window.tg.call('sync:now')}>Sync now</button>
        <button className="btn ghost" disabled={busy} onClick={() => act(async () => setSt(await window.tg.call('sync:set', '')))}>Turn off</button>
      </div>
    </>
  )
}

/** Windows: once, when the user has Claude Code or Codex in a WSL distro, offer to make it the home of their projects. */
export function WslPrompt() {
  const done = useProfile((s) => s.prefs?.onboard === 'done')
  const [w, setW] = useState<{ distro: string; tools: string[] } | null>(null)
  useEffect(() => {
    if (isWin && done) void window.tg.call('wsl:detect').then((f) => (setW(f), f || useProfile.setState({ wslPending: false })))
  }, [done])
  if (!w) return null
  const no = () => (setPref({ wslAsked: true }), setW(null), useProfile.setState({ wslPending: false }))
  const yes = async () => {
    await window.tg.call('wsl:use')
    await refreshAccounts()
    setW(null)
    useProfile.setState((s) => ({ prefs: { ...s.prefs, wslAsked: true }, importing: true, wslPending: false })) // on to the import, WSL's sessions in it
  }
  const tools = w.tools.map((t) => (t === 'claude' ? 'Claude Code' : 'Codex')).join(' and ')
  return (
    <div className="scrim">
      <div className="dlg" role="dialog" aria-label="Use your WSL projects">
        <h3>Working in {w.distro}?</h3>
        <p>You use {tools} in WSL. Import your projects from {w.distro} and open folders from it from now on? Their shells, git and agents run in {w.distro}, like in your terminal there.</p>
        <div className="acts">
          <button className="btn ghost" onClick={no}>Not now</button>
          <button className="btn go" onClick={yes} autoFocus>Import from {w.distro}</button>
        </div>
      </div>
    </div>
  )
}

/** An agent the user has on another computer (sync) but not here: offered once, installed and logged in in a shell pane. */
export function InstallPrompt() {
  const pid = useApp((s) => s.active)
  const ready = useProfile((s) => s.prefs?.onboard === 'done' && !s.wslPending && !s.importing)
  const asked = useProfile((s) => s.prefs?.installAsked) ?? []
  const [missing, setMissing] = useState<{ provider: Provider; on: string }[]>([])
  useEffect(() => {
    const look = () => void window.tg.call('install:missing').then(setMissing)
    look()
    return window.tg.on((ch, p) => ch === 'sync:status' && !p.busy && look()) // after each sync: the other computers' agents
  }, [])
  const m = missing.find((x) => !asked.includes(x.provider))
  if (!m || !pid || !ready) return null
  const name = m.provider === 'claude' ? 'Claude Code' : 'Codex'
  const later = () => setPref({ installAsked: [...asked, m.provider] })
  const install = async () => {
    later()
    addPane(pid, 'shell', { cmd: await window.tg.call('install:start', m.provider, pid), name: `Install ${name}` })
  }
  return (
    <div className="scrim">
      <div className="dlg" role="dialog" aria-label={`Install ${name}`}>
        <h3>{name} here too?</h3>
        <p>You use {name} on {m.on}, but it isn't set up on {OS.machine}. Install it and log in? A shell pane runs the official installer, then the login; your chats from there continue here.</p>
        <div className="acts">
          <button className="btn ghost" onClick={later}>Not now</button>
          <button className="btn go" onClick={install} autoFocus>Install {name}</button>
        </div>
      </div>
    </div>
  )
}

/** After an update: the release notes of every version since the one the user ran last. */
export function WhatsNew() {
  const ready = useProfile((s) => s.prefs?.onboard === 'done' && !s.wslPending && !s.importing)
  const [html, setHtml] = useState('')
  useEffect(() => {
    void window.tg.call('app:whatsNew').then((rs) => rs.length && setHtml(DOMPurify.sanitize(marked.parse(rs.map((r) => `#### ${r.tag.replace(/^v/, '')}\n\n${r.notes}`).join('\n\n'), { async: false }))))
  }, [])
  if (!html || !ready) return null
  const close = () => setHtml('')
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg news" role="dialog" aria-label="What's new">
        <h3>What's new</h3>
        <div className="notes" dangerouslySetInnerHTML={{ __html: html }} />
        <div className="acts">
          <button className="btn go" onClick={close} autoFocus>Got it</button>
        </div>
      </div>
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
          <LangPick />
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></svg></span>App</h4>
          <AppSettings />
          <p className="mono">Version {__APP_VERSION__}</p>
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" /><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5M3 21v-5h5" /></svg></span>Sync</h4>
          <SyncSettings />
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
