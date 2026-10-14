import { useEffect, useState, type ReactNode } from 'react'
import { canRecordMeetings, errText, isLinux, isWin, OS } from '../api'
import { create } from 'zustand'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { Prefs, FoundProject } from '../../shared/contracts'
import type { Detected } from '../look'
import { SOUNDS, type Sound, type LightTheme, type DarkTheme, type Provider, type SyncStatus } from '../../shared/types'
import { LANGS, dateLocale, notesIn, t, type Lang, type LangPref } from '../../shared/i18n'
import { AgentMark } from '../panes/AgentMark'
import type { RailIconSet } from './RailIcons'
import { reloadApp } from '../ui'
import { CalendarSettings } from '../meetings/Calendar'
import { addPane, applyDark, applyLight, applyTheme, importHistory, refreshAccounts, updateAgent } from '../state/actions'
import { toast, useApp } from '../state/store'
import { importEditorLook } from './LookPrompt'

/* First run: sync with GitHub (it brings the rest from another computer), or who you are, notifications and the app's look; then your CLI projects. Each step is saved, so a restart resumes it. */

type Step = NonNullable<Prefs['onboard']>
const STEPS: Step[] = ['sync', 'name', 'notify', 'look', 'import']

// wslPending: the WSL offer may still come (Windows), so other offers wait for it
const useProfile = create<{ prefs: Prefs | null; profile: boolean; importing: boolean; wslPending: boolean }>(() => ({ prefs: null, profile: false, importing: false, wslPending: isWin }))

export async function loadProfile() {
  useProfile.setState({ prefs: await window.tg.call('prefs:get') })
  // settings changed on another computer (sync): the look shows now, a language after a reload
  window.tg.on((ch, payload) => {
    if (ch !== 'prefs:changed') return
    const p = payload as Partial<Prefs>
    if (p.lang !== undefined) return reloadApp()
    useProfile.setState((s) => ({ prefs: { ...s.prefs, ...p } }))
    if (p.theme) applyTheme(p.theme, true)
    if (p.darkTheme) applyDark(p.darkTheme)
    if (p.lightTheme) applyLight(p.lightTheme)
  })
}
/** Critters unless Alive or Solid was picked (a pref from before Pixel was removed reads as Critters). */
export const useRailIcons = (): RailIconSet => {
  const v = useProfile((s) => s.prefs?.railIcons)
  return v === 'alive' || v === 'solid' ? v : 'critters'
}
/** The next calendar meeting at the rail's bottom; on unless turned off. */
/** The Console in the rail and on ⌘8; off until turned on in Settings. */
export const useConsole = () => useProfile((s) => s.prefs?.console) === true
export const consoleOn = () => useProfile.getState().prefs?.console === true
export const useCalRail = () => useProfile((s) => s.prefs?.calRail) !== false
/** A shell pane's "port in use" offers a free port; on unless turned off. */
export const usePortSuggest = () => useProfile((s) => s.prefs?.portSuggest) !== false
/** Ghost-text suggestions in the chat composer; on unless turned off. */
export const useAutocomplete = () => useProfile((s) => s.prefs?.autocomplete) !== false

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
      <Toggle on={p.notify !== false} set={(v) => setPref({ notify: v })} label={t('Notify me when an agent needs me')} hint={t('Only while the app is in the background.')} />
      <Toggle on={!!p.soundDecision} set={(v) => setPref({ soundDecision: v })} label={t('Sound when an agent needs a decision')} />
      {p.soundDecision && (
        <label className="tgl">
          <span>{t('Alert sound')}</span>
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
  const pick = (m: Prefs['theme']) => {
    applyTheme(m, true)
    setPref({ theme: m })
  }
  return (
    <div className="themes" role="radiogroup" aria-label={t('Theme')}>
      {(['light', 'dark', 'system'] as const).map((m) => (
        <button key={m} role="radio" aria-checked={theme === m} className={`themeopt ${m}`} onClick={() => pick(m)}>
          <i><b /><b /><b /></i>
          {m === 'system' ? t('Match {os}', { os: OS.name }) : m === 'light' ? t('Light') : t('Dark')}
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
        <span>{t('Language')}</span>
        <select value={lang} onChange={(e) => void setPref({ lang: e.target.value as LangPref }).then(reloadApp)}>
          <option value="system">{t('Match {os}', { os: OS.name })}</option>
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

/** A translated text with an element in place of its `{slot}`. */
const withEl = (text: string, slot: string, el: ReactNode) => {
  const [a, b] = text.split(`{${slot}}`)
  return <>{a}{el}{b}</>
}

const initial = (name?: string) => (name?.trim()[0] ?? '?').toUpperCase()

/** Sync with GitHub through gh: on another computer already, its name, settings, chats, workflows and meetings come over. */
function SyncStep({ fresh }: { fresh: () => void }) {
  const [gh, setGh] = useState<'missing' | 'login' | 'ready' | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const look = () => void window.tg.call('gh:status').then(setGh)
    look()
    window.addEventListener('focus', look) // installed or logged in from a terminal meanwhile
    return () => window.removeEventListener('focus', look)
  }, [])
  const run = async () => {
    setBusy(true)
    try {
      const s = await window.tg.call('gh:status')
      setGh(s)
      if (s !== 'ready') return
      await window.tg.call('sync:set', await window.tg.call('sync:create')) // the repo, made the first time
      await window.tg.call('sync:now') // the first round, with another computer's settings
      const { error } = await window.tg.call('sync:get')
      if (error) return toast(t('Failed: {error}', { error }))
      const prefs = await window.tg.call('prefs:get')
      useProfile.setState({ prefs }) // with a name from another computer, on to the import
      if (!prefs.name) fresh()
    } catch (e) {
      toast(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <h1 className="hi"><span>t</span><span>h</span><span>o</span><span>s</span><span>e</span>&nbsp;guys</h1>
      <h3>{t('Sync with GitHub?')}</h3>
      <p>{t('Your name, settings, chats, workflows and meetings on all your computers, kept in a private repo on your GitHub. Set up on another computer already? It all comes right over.')}</p>
      {gh === 'missing' && <p>{withEl(t("Needs the GitHub CLI: install it ({cmd} or cli.github.com), then run gh auth login. It's picked up when you're back here, no restart needed."), 'cmd', <span className="mono">{isWin ? 'winget install GitHub.cli' : isLinux ? 'sudo apt install gh' : 'brew install gh'}</span>)}</p>}
      {gh === 'login' && <p>{withEl(t("Sign in to GitHub first: run {cmd} in a terminal, then come back here."), 'cmd', <span className="mono">gh auth login</span>)}</p>}
      <div className="acts">
        <button className="btn ghost" onClick={fresh} disabled={busy}>{t('Start fresh')}</button>
        <button className="btn go" onClick={run} disabled={busy} autoFocus>{busy ? t('Syncing…') : t('Sync with GitHub')}</button>
      </div>
    </>
  )
}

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
      toast(t('Imported {sessions} from {projects}', { sessions: n === 1 ? t('1 session') : t('{n} sessions', { n }), projects: r.length === 1 ? t('1 project') : t('{n} projects', { n: r.length }) }))
      onDone()
    } catch (e: any) {
      toast(e?.message ?? t('Import failed'))
      setBusy(false)
    }
  }
  return (
    <>
      <h3>{t('Bring in your projects?')}</h3>
      <p>{t('These folders have Claude Code or Codex sessions from the last 30 days. Picked ones open as projects, with their sessions in the sidebar marked done, ready to pick back up.')}</p>
      {!found ? (
        <p className="imscan">{t('Looking through your Claude Code and Codex history…')}</p>
      ) : !found.length ? (
        <p className="imscan">{t('No recent sessions found.')}</p>
      ) : (
        <div className="imlist">
          {found.map((p) => (
            <div key={p.path} className={`imrow${pick.has(p.path) ? ' on' : ''}`}>
              <input type="checkbox" checked={pick.has(p.path)} onChange={() => flip(p.path)} aria-label={t('Import {name}', { name: p.name })} />
              <details>
                <summary>
                  <b>{p.name}</b>
                  {[...new Set(p.sessions.map((s) => s.provider))].map((pr) => <span key={pr} className="immark" style={{ color: `var(--${pr})` }}><AgentMark provider={pr} /></span>)}
                  {p.known && <em>{t('already open')}</em>}
                  <small>{p.sessions.length === 1 ? t('1 session') : t('{n} sessions', { n: p.sessions.length })} · {t('last used {date}', { date: new Date(p.sessions[0].updatedAt).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' }) })}</small>
                  <code>{p.path}</code>
                </summary>
                <ul>{p.sessions.map((s) => <li key={s.sessionId}>✓ {s.title}</li>)}</ul>
              </details>
            </div>
          ))}
        </div>
      )}
      <div className="acts">
        <button className="btn ghost" onClick={onDone} disabled={busy}>{found?.length ? t('Skip') : t('Finish')}</button>
        {!!found?.length && <button className="btn go" onClick={run} disabled={busy || !pick.size}>{busy ? t('Importing…') : pick.size === 1 ? t('Import 1 project') : t('Import {n} projects', { n: pick.size })}</button>}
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
  let step: Step = importing ? 'import' : prefs.onboard ?? 'sync'
  if (step === 'sync' && prefs.sync && prefs.name) step = 'import' // settings came from another computer (a language change reloads mid-sync)
  if (step === 'done') return null
  const go = (next: Step) => setPref({ onboard: next })
  const finish = () => (importing ? useProfile.setState({ importing: false }) : go('done'))

  return (
    <div className="scrim onb">
      <div className="dlg onbdlg" role="dialog" aria-label={t('Welcome to those guys')}>
        {!importing && <div className="dots">{STEPS.map((s) => <i key={s} className={s === step ? 'on' : STEPS.indexOf(s) < STEPS.indexOf(step) ? 'past' : ''} />)}</div>}
        {step === 'sync' && <SyncStep fresh={() => go('name')} />}
        {step === 'name' && (
          <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) { setPref({ name: name.trim() }); go('notify') } }}>
            <h3>{t('Hi! What should we call you?')}</h3>
            <p>{t('Just a name. No email, no password: everything stays on {machine}.', { machine: OS.machine })}</p>
            <input className="onbin" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Your name')} maxLength={40} />
            <div className="acts"><button className="btn go" disabled={!name.trim()}>{t('Continue')}</button></div>
          </form>
        )}
        {step === 'notify' && (
          <>
            <h3>{t('Know when an agent needs you')}</h3>
            <p>{withEl(t("While you're in another app, {brand} pings you when an agent asks for permission, has a question or a plan to review. macOS asks you to allow it the first time."), 'brand', <Brand />)}</p>
            <div className="onbrow">
              <button className={`btn${asked ? '' : ' go'}`} onClick={() => { window.tg.call('notify:test', asked ? t('Test notification') : t("You're all set, {name}", { name: prefs.name ?? t('friend') }), t('This is how those guys tells you an agent needs you.')); setAsked(true) }}>{asked ? t('Send a test notification') : t('Enable notifications')}</button>
              <button className="btn ghost" onClick={() => window.tg.call('notify:settings')}>{t('Open notification settings ↗')}</button>
            </div>
            <NotifySettings />
            <div className="acts">
              <button className="btn ghost" onClick={() => go('name')} style={{ marginRight: 'auto' }}>{t('Back')}</button>
              <button className="btn go" onClick={() => go('look')}>{t('Continue')}</button>
            </div>
          </>
        )}
        {step === 'look' && (
          <>
            <h3>{t('Pick your look')}</h3>
            <p>{t('You can change it anytime from your profile.')}</p>
            <ThemePick />
            {editors.map((d) => (
              <div key={d.product} className="onbrow">
                <button className="btn" onClick={() => importEditorLook(d.product).catch((e) => toast(e?.message ?? t('Import failed')))}>◐ {t('Use my {name} look', { name: d.name })}</button>
                <small>{d.colorTheme}{d.iconTheme ? ` · ${d.iconTheme}` : ''}{d.editorFont ? ` · ${d.editorFont}` : ''}</small>
              </div>
            ))}
            <div className="acts">
              <button className="btn ghost" onClick={() => go('notify')} style={{ marginRight: 'auto' }}>{t('Back')}</button>
              <button className="btn go" onClick={() => go('import')}>{t('Continue')}</button>
            </div>
          </>
        )}
        {step === 'import' && <ImportStep onDone={finish} />}
      </div>
    </div>
  )
}

function ConsoleSetting() {
  const on = useConsole()
  return (
    <div className="tgls">
      <Toggle on={on} set={(v) => setPref({ console: v })} label={t('Show the Console')} hint={t('A sidebar item (⌘8) with terminals and split panes that need no project, opened in your home folder.')} />
    </div>
  )
}

function AppSettings() {
  const p = useProfile((s) => s.prefs) ?? {}
  return (
    <div className="tgls">
      <Toggle on={!!p.awake} set={(v) => setPref({ awake: v })} label={isWin ? t('Keep the PC awake') : isLinux ? t('Keep Linux awake') : t('Keep Mac awake')} hint={t('While the app is open. Closing the lid still sleeps unless an external display is connected.')} />
      {canRecordMeetings && <Toggle on={p.snapshots !== false} set={(v) => setPref({ snapshots: v })} label={t('Snapshot shared screens in meetings')} hint={t('While recording, a picture of each new screen someone shares in Gather, Meet, Teams or Zoom goes into the meeting and its summary. Both ⌘ adds one by hand.')} />}
      {isWin && (
        <>
          <Toggle on={!!p.mcp} set={(v) => setPref({ mcp: v })} label={t('Let agents control this app')} hint={t('Claude Code in a terminal can open projects, chats and panes here.')} />
          <div className="onbrow">
            <button className="btn" onClick={async () => (await navigator.clipboard.writeText(await window.tg.call('app:mcpSetup')), toast(t('Copied. Run it in a terminal.')))}>{t('Copy Claude Code setup command')}</button>
            <button className="btn ghost" onClick={() => window.tg.call('app:revealLog')}>{t('Reveal debug log')}</button>
          </div>
        </>
      )}
    </div>
  )
}

/** How Review checks a PR out, and what its guide and test chat are written in. */
function ReviewSettings() {
  const p = useProfile((s) => s.prefs) ?? {}
  return (
    <div className="tgls">
      <label className="tgl">
        <span>{t('Reviewing a PR checks it out')}<small>{t('A separate folder leaves your working copy alone. Switching runs gh pr checkout in the project.')}</small></span>
        <select value={p.reviewCheckout ?? 'worktree'} onChange={(e) => setPref({ reviewCheckout: e.target.value as 'worktree' | 'branch' })}>
          <option value="worktree">{t('In a separate folder (git worktree)')}</option>
          <option value="branch">{t('By switching the project’s branch')}</option>
        </select>
      </label>
      <label className="tgl">
        <span>{t('Review language')}<small>{t('The language guides and test chats are written in. A guide already written changes when you rewrite it.')}</small></span>
        <select value={p.reviewLang ?? 'app'} onChange={(e) => setPref({ reviewLang: e.target.value as Lang | 'app' })}>
          <option value="app">{t('Same as the app')}</option>
          {Object.entries(LANGS).map(([k, name]) => <option key={k} value={k}>{name}</option>)}
        </select>
      </label>
    </div>
  )
}

/** Google accounts and calendars for Meetings, the nudge as a meeting starts, and the next meeting in the rail. */
function CalendarPrefs() {
  const p = useProfile((s) => s.prefs) ?? {}
  return (
    <CalendarSettings>
      <div className="tgls">
        <Toggle on={p.calNudge !== false} set={(v) => setPref({ calNudge: v })} label={t('Offer to record as a meeting starts')} hint={t('5 minutes before a meeting with a call link, the quick bar asks, with what was still open after the last related meeting. Nothing records without a click.')} />
        <Toggle on={p.calRail !== false} set={(v) => setPref({ calRail: v })} label={t('Show the next meeting in the rail')} />
      </div>
    </CalendarSettings>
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
        <p>{t("Pick up a repo's chats on your other computers, with your settings, workflows and meetings. They're kept in a private git repo you own.")}</p>
        <div className="onbrow">
          <input className="onbin" value={url} placeholder="git@github.com:you/those-guys-sync.git" onChange={(e) => setUrl(e.target.value)} aria-label={t('Sync repo URL')} />
          <button className="btn go" disabled={busy || !url.trim()} onClick={() => act(async () => setSt(await window.tg.call('sync:set', url)))}>{t('Turn on')}</button>
        </div>
        <div className="onbrow"><button className="btn ghost" disabled={busy} onClick={() => act(async () => setUrl(await window.tg.call('sync:create')))}>{t('Create a private repo on GitHub')}</button></div>
      </>
    )
  const at = st.last && new Date(st.last).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })
  return (
    <>
      <p>{withEl(t('Syncing with {url}'), 'url', <span className="mono">{st.url}</span>)}</p>
      <p className="mono">{st.busy ? t('Syncing…') : st.error ? t('Failed: {error}', { error: st.error }) : at ? t('Synced at {time}', { time: at }) : t('Not synced yet')}</p>
      <div className="onbrow">
        <button className="btn" disabled={st.busy} onClick={() => window.tg.call('sync:now')}>{t('Sync now')}</button>
        <button className="btn ghost" disabled={busy} onClick={() => act(async () => setSt(await window.tg.call('sync:set', '')))}>{t('Turn off')}</button>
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
  const tools = w.tools.map((x) => (x === 'claude' ? 'Claude Code' : 'Codex')).join(` ${t('and')} `)
  return (
    <div className="scrim">
      <div className="dlg" role="dialog" aria-label={t('Use your WSL projects')}>
        <h3>{t('Working in {distro}?', { distro: w.distro })}</h3>
        <p>{t('You use {tools} in WSL. Import your projects from {distro} and open folders from it from now on? Their shells, git and agents run in {distro}, like in your terminal there.', { tools, distro: w.distro })}</p>
        <div className="acts">
          <button className="btn ghost" onClick={no}>{t('Not now')}</button>
          <button className="btn go" onClick={yes} autoFocus>{t('Import from {distro}', { distro: w.distro })}</button>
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
      <div className="dlg" role="dialog" aria-label={t('Install {name}', { name })}>
        <h3>{t('{name} here too?', { name })}</h3>
        <p>{t("You use {name} on {on}, but it isn't set up on {machine}. Install it and log in? A shell pane runs the official installer, then the login; your chats from there continue here.", { name, on: m.on, machine: OS.machine })}</p>
        <div className="acts">
          <button className="btn ghost" onClick={later}>{t('Not now')}</button>
          <button className="btn go" onClick={install} autoFocus>{t('Install {name}', { name })}</button>
        </div>
      </div>
    </div>
  )
}

/** Claude Code or Codex is behind what's out (its model list is the old one): offered once per version, updated in a shell pane. */
export function UpdatePrompt() {
  const pid = useApp((s) => s.active)
  const ready = useProfile((s) => s.prefs?.onboard === 'done' && !s.wslPending && !s.importing)
  const asked = useProfile((s) => s.prefs?.updateAsked) ?? {}
  const o = useApp((s) => s.outdated).find((x) => asked[x.provider] !== x.latest)
  if (!o || !pid || !ready) return null
  const name = o.provider === 'claude' ? 'Claude Code' : 'Codex'
  const later = () => setPref({ updateAsked: { ...asked, [o.provider]: o.latest } })
  const update = () => {
    later()
    void updateAgent(pid, o.provider)
  }
  return (
    <div className="scrim">
      <div className="dlg" role="dialog" aria-label={t('Update {name}', { name })}>
        <h3>{t('{name} {latest} is out', { name, latest: o.latest })}</h3>
        <p>{t("You have {have}. New models need the new version, and until then they don't show up in the model picker. Update now? A shell pane runs the update.", { have: o.have })}</p>
        <div className="acts">
          <button className="btn ghost" onClick={later}>{t('Not now')}</button>
          <button className="btn go" onClick={update} autoFocus>{t('Update {name}', { name })}</button>
        </div>
      </div>
    </div>
  )
}

/**
 * Media shipped in the app for the release notes (the repo is private: GitHub's copy wouldn't load here). An image whose
 * URL ends in assets/news/<file> shows that file from this build.
 */
const NEWS = import.meta.glob<string>('../assets/news/*', { eager: true, query: '?url', import: 'default' })
const shipped = (html: string) =>
  html.replace(/(<img [^>]*src=")[^"]*\/assets\/news\/([\w.-]+)"/g, (m, pre: string, f: string) => (NEWS[`../assets/news/${f}`] ? `${pre}${NEWS[`../assets/news/${f}`]}"` : m))

/** After an update: the release notes of every version since the one the user ran last. */
export function WhatsNew() {
  const ready = useProfile((s) => s.prefs?.onboard === 'done' && !s.wslPending && !s.importing)
  const [html, setHtml] = useState('')
  useEffect(() => {
    void window.tg.call('app:whatsNew').then((rs) => rs.length && setHtml(shipped(DOMPurify.sanitize(marked.parse(rs.map((r) => `#### ${r.tag.replace(/^v/, '')}\n\n${notesIn(r.notes)}`).join('\n\n'), { async: false })))))
  }, [])
  if (!html || !ready) return null
  const close = () => setHtml('')
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg news" role="dialog" aria-label={t("What's new")}>
        <h3>{t("What's new")}</h3>
        <div className="notes" dangerouslySetInnerHTML={{ __html: html }} />
        <div className="acts">
          <button className="btn go" onClick={close} autoFocus>{t('Got it')}</button>
        </div>
      </div>
    </div>
  )
}

/** The avatar in the top bar that opens the profile. */
export function Avatar() {
  const name = useProfile((s) => s.prefs?.name)
  return <button className="avatar" title={name ? t('{name} · profile', { name }) : t('Profile')} aria-label={t('Your profile')} onClick={() => useProfile.setState({ profile: true })}>{initial(name)}</button>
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
      <div className="dlg profdlg" role="dialog" aria-label={t('Your profile')}>
        <div className="profhd">
          <h3>{t('Your profile')}</h3>
          <button className="pa" aria-label={t('Close')} onClick={close}>×</button>
        </div>
        <div className="card me">
          <span className="avatar big">{initial(draft || name)}</span>
          <input className="onbin" value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => draft.trim() && setPref({ name: draft.trim() })} maxLength={40} aria-label={t('Your name')} />
        </div>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg></span>{t('Notifications & sounds')}</h4>
          <NotifySettings />
          <div className="onbrow">
            <button className="btn" onClick={() => window.tg.call('notify:test', t('Test notification'), t('This is how those guys tells you an agent needs you.'))}>{t('Send a test')}</button>
            <button className="btn ghost" onClick={() => window.tg.call('notify:settings')}>{t('Open notification settings ↗')}</button>
          </div>
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg></span>{t('Appearance')}</h4>
          <ThemePick />
          <LangPick />
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></svg></span>App</h4>
          <AppSettings />
          <p className="mono">{t('Version {v}', { v: __APP_VERSION__ })}</p>
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M4 17l6-6-6-6" /><path d="M12 19h8" /></svg></span>{t('Console')}</h4>
          <ConsoleSetting />
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><circle cx="6" cy="6" r="3" /><circle cx="18" cy="18" r="3" /><path d="M6 9v12" /><path d="M12 6h4a2 2 0 0 1 2 2v7" /><path d="M15 3l-3 3 3 3" /></svg></span>{t('Review')}</h4>
          <ReviewSettings />
        </section>
        {!isWin && (
          <section className="card">
            <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><rect x="3.5" y="5" width="17" height="15" rx="2.5" /><path d="M3.5 10h17M8 3v4M16 3v4" /></svg></span>Google Calendar</h4>
            <CalendarPrefs />
          </section>
        )}
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" /><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5M3 21v-5h5" /></svg></span>{t('Sync')}</h4>
          <SyncSettings />
        </section>
        <section className="card">
          <h4><span className="ico"><svg viewBox="0 0 24 24" aria-hidden><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="M7 10l5 5 5-5M12 15V3" /></svg></span>{t('Your CLI history')}</h4>
          <p>{t('Bring in projects and sessions from Claude Code and Codex.')}</p>
          <div className="onbrow"><button className="btn" onClick={() => useProfile.setState({ profile: false, importing: true })}>{t('Import sessions…')}</button></div>
        </section>
      </div>
    </div>
  )
}
