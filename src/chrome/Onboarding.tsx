import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { call, canKeepAudio, canRecordMeetings, errText, isLinux, isWin, kbd, OS } from '../api'
import { StorageSettings } from './Storage'
import { create } from 'zustand'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { BarItem, Prefs, FoundProject, RailSection } from '../../shared/contracts'
import type { Detected } from '../look'
import { AGENT_NAME, CLI_NAME, SOUNDS, type Sound, type ModelChoice, type LightTheme, type DarkTheme, type Provider, type SyncStatus } from '../../shared/types'
import { LANGS, dateLocale, notesIn, t, type Lang, type LangPref } from '../../shared/i18n'
import { AgentMark } from '../panes/AgentMark'
import { setBindings } from '../shortcuts'
import { ShortcutSettings } from './ShortcutSettings'
import { SettingIcon } from './RailIcons'
import { popAt, reloadApp } from '../ui'
import { ModelPicker } from '../panes/ModelPicker'
import { savedMeetModel } from '../meetings/Meetings'
import { editorPrefs, onEditorPrefs, setEditorPref, LINTERS } from '../code/editorPrefs'
import { CalendarSettings } from '../meetings/Calendar'
import { addPane, applyDark, applyLight, applyTheme, importHistory, openQuick, refreshAccounts, refreshMeetings, updateAgent } from '../state/actions'
import { acctLogo, acctName, autoModel, defaultModel, effortLabel, modelLabel, set, toast, useApp } from '../state/store'
import { importEditorLook } from './LookPrompt'
import { KnowStep } from '../you/You'
import { WebhookSettings } from './Webhooks'
import { PhoneSettings } from './PhoneSettings'

/* First run: who you are and what you use the app for (it picks the sidebar; engineers are offered sync with GitHub, which brings the rest from another computer), notifications and the app's look, the apps it gets to know you from; then your CLI projects. Each step is saved, so a restart resumes it. */

type Step = NonNullable<Prefs['onboard']>
type Role = 'engineer' | 'designer' | 'pm' | 'sales'
const STEPS: Step[] = ['name', 'role', 'sync', 'notify', 'look', 'know', 'import']
/** Each role's sidebar, Sessions always in it; engineers get everything. Only the sections are set: Settings › Sidebar changes them later. */
const ROLES: [Role, string, RailSection[]][] = [
  ['engineer', t('Software engineer'), []],
  ['designer', t('Designer'), ['code', 'review']],
  ['pm', t('Product manager'), ['code', 'review', 'artifacts', 'workflows']],
  ['sales', t('Sales'), ['code', 'review', 'workflows']],
]

// wslPending: the WSL offer may still come (Windows), so other offers wait for it
const useProfile = create<{ prefs: Prefs | null; importing: boolean; wslPending: boolean; tab: SettingsTab }>(() => ({ prefs: null, importing: false, wslPending: isWin, tab: 'profile' }))

useProfile.subscribe(s => setBindings(s.prefs?.shortcuts))

export async function loadProfile() {
  useProfile.setState({ prefs: await window.tg.call('prefs:get') })
  // settings changed on another computer (sync): the look shows now, a language after a reload
  window.tg.on((ch, payload) => {
    if (ch !== 'prefs:changed') return
    const p = payload as Partial<Prefs>
    if (p.lang !== undefined || p.monoFont !== undefined) return reloadApp()
    // our own change comes back too: re-applying it would restart the wipe already running, over the new look
    const mine = p.theme === useProfile.getState().prefs?.theme
    useProfile.setState((s) => ({ prefs: { ...s.prefs, ...p } }))
    if (p.theme && !mine) applyTheme(p.theme, true)
    if (p.darkTheme) applyDark(p.darkTheme)
    if (p.lightTheme) applyLight(p.lightTheme)
  })
}
/** The next calendar meeting at the rail's bottom; on unless turned off. */
/** The Console in the rail and on ⌘8; off until turned on in Settings. */
export const useShortcutPrefs = () => useProfile(s => s.prefs?.shortcuts)
export const useConsole = () => useProfile((s) => s.prefs?.console) === true
export const useCodexFastPref = () => useProfile((s) => s.prefs?.codexFast)
export function useCodexFast(model?: ModelChoice | null) {
  const enabled = useCodexFastPref()
  return useApp((s) => {
    if (!enabled || !model) return false
    const entry = s.accounts.find((a) => a.account.id === model.accountId)
    const id = model.model === 'default' ? entry?.default : model.model
    return !!entry?.models.some((m) => m.id === id && m.supportsFast)
  })
}
export const usePrefsLoaded = () => useProfile((s) => s.prefs !== null)
/** Loops stop at these % of an account's 5h window and week, keeping the rest for you. */
export const useLoopRoom = (): [number, number] => [useProfile((s) => s.prefs?.loopRoom5h ?? 80), useProfile((s) => s.prefs?.loopRoomWeek ?? 90)]
export const consoleOn = () => useProfile.getState().prefs?.console === true
/** Desk picks its model by itself; on unless turned off. */
export const useDeskAuto = () => useProfile((s) => s.prefs?.deskAuto) !== false
/** A new Desk chat's model: Auto's pick, or the last one used when Auto is off. */
export const deskModel = () => (useProfile.getState().prefs?.deskAuto !== false && autoModel()?.model) || defaultModel()
const SHOWN: RailSection[] = []
/** The sidebar sections turned off in Settings. */
export const useHidden = () => useProfile((s) => s.prefs?.hidden) ?? SHOWN
export const useScrollProjectTabs = () => useProfile(s => s.prefs?.scrollProjectTabs) === true
export const useDoneTab = () => useProfile((s) => s.prefs?.doneTab) !== false
export const useTaskBadge = () => useProfile((s) => s.prefs?.taskBadge) !== false
/** The count of unsent reviews on Review; on unless turned off. */
export const useReviewBadge = () => useProfile((s) => s.prefs?.reviewBadge) !== false
export const useLinearSource = () => !!useProfile((s) => s.prefs?.linear)
export const useCalRail = () => useProfile((s) => s.prefs?.calRail) !== false
/** A shell pane's "port in use" offers a free port; on unless turned off. */
export const usePortSuggest = () => useProfile((s) => s.prefs?.portSuggest) !== false
/** Ghost-text suggestions in the chat composer; on unless turned off. */
export const useAutocomplete = () => useProfile((s) => s.prefs?.autocomplete) !== false
/** The Steps strip over a chat; on unless turned off. */
export const useStepsPref = () => useProfile((s) => s.prefs?.steps) !== false
const NO_BAR: BarItem[] = []
/** Status bar items turned off in Settings. */
export const useBarHidden = () => useProfile((s) => s.prefs?.barHidden ?? NO_BAR)
/** Hand-offs: automatic at `at` %, and whether the 70% tip still shows (until its Got it). */
export function useHandoffPrefs() {
  const p = useProfile((s) => s.prefs)
  return { auto: !!p?.autoHandoff, at: p?.handoffAt ?? 80, tip: p?.handoffTip !== false }
}
/** The recap on coming back to a chat: off, or how it looks (a card unless set to one line). */
export const useRecapPref = () => useProfile((s) => (s.prefs?.recap === false ? null : s.prefs?.recapStyle ?? 'card'))

const usePrefs = () => useProfile((s) => s.prefs) ?? {}

export function setPref(patch: Partial<Prefs>) {
  const previous = useProfile.getState().prefs?.shortcuts
  useProfile.setState((s) => ({ prefs: { ...s.prefs, ...patch } }))
  return window.tg.call('prefs:set', patch).catch(error => {
    if (patch.shortcuts && useProfile.getState().prefs?.shortcuts === patch.shortcuts)
      useProfile.setState(s => ({ prefs: { ...s.prefs, shortcuts: previous } }))
    throw error
  })
}

export function Toggle({ on, set, label, hint }: { on: boolean; set: (v: boolean) => void; label: ReactNode; hint?: string }) {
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
      <Toggle on={p.doneTab !== false} set={(v) => setPref({ doneTab: v })} label={t("Mark a project's tab when a reply is ready")} hint={t('Until you open the project.')} />
      <Toggle on={!!p.notifyDone} set={(v) => setPref({ notifyDone: v })} label={t('Notify me when a reply is ready')} hint={t('Only while the app is in the background.')} />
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

/** The code font: terminals and the editor measure it once, so the window reloads in it. */
function FontPick() {
  const font = useProfile((s) => s.prefs?.monoFont) ?? 'fira'
  return (
    <div className="tgls">
      <label className="tgl">
        <span>{t('Code font')}</span>
        <select value={font} onChange={(e) => void setPref({ monoFont: e.target.value as Prefs['monoFont'] }).then(reloadApp)}>
          <option value="fira">Fira Code</option>
          <option value="jetbrains">JetBrains Mono</option>
        </select>
      </label>
    </div>
  )
}

/** Each account's color (its composer, Send, Working): its agent's until another is picked. Shows live as it's dragged, saved once it settles. */
function AccountColors() {
  const accounts = useApp((s) => s.accounts)
  const [timer] = useState(() => new Map<string, ReturnType<typeof setTimeout>>())
  if (!accounts.length) return null
  const paint = (id: string, color: string | undefined) => set({ accounts: useApp.getState().accounts.map((e) => (e.account.id === id ? { ...e, account: { ...e.account, color } } : e)) })
  const save = (id: string, color: string) => {
    paint(id, color || undefined)
    clearTimeout(timer.get(id))
    timer.set(id, setTimeout(() => void call('accounts:color', id, color).catch((err) => toast(errText(err))).then(refreshAccounts), 400))
  }
  const own = (p: Provider) => getComputedStyle(document.documentElement).getPropertyValue(`--${p}`).trim().toLowerCase()
  return (
    <div className="tgls">
      {accounts.map(({ account: a }) => (
        <label key={a.id} className="tgl">
          <span>{acctName(a.id)}<small>{a.color ? t('Your color') : t("{agent}'s color", { agent: AGENT_NAME[a.provider] })}</small></span>
          <span className="acolor">
            {a.color && <button className="btn ghost" onClick={(e) => { e.preventDefault(); save(a.id, '') }}>{t('Reset')}</button>}
            <input type="color" value={a.color ?? own(a.provider)} onChange={(e) => save(a.id, e.target.value)} aria-label={t('Color of {account}', { account: acctName(a.id) })} />
          </span>
        </label>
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

/** A translated text with an element in place of its `{slot}`. */
const withEl = (text: string, slot: string, el: ReactNode) => {
  const [a, b] = text.split(`{${slot}}`)
  return <>{a}{el}{b}</>
}

const initial = (name?: string) => (name?.trim()[0] ?? '?').toUpperCase()
/** Inside an .avatar: the Google picture when there is one (backend/gcal.ts), else the name's initial. */
/** The name you gave (the avatar's initial). */
export const useMyName = () => useProfile((s) => s.prefs?.name)
export function Face({ name }: { name?: string }) {
  const photo = useProfile((s) => s.prefs?.photo)
  return photo ? <img src={photo} alt="" /> : <>{initial(name)}</>
}

const ghCmd = () => isWin ? 'winget install GitHub.cli' : isLinux ? 'sudo apt install gh' : 'brew install gh'
const TICK = <svg viewBox="0 0 24 24" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
const COPY = <svg viewBox="0 0 24 24" aria-hidden><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></svg>
function CopyBtn({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return <button type="button" className="ghs-copy" onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true), () => {})}>{COPY}{done ? t('Copied') : t('Copy')}</button>
}

/**
 * Connect GitHub through gh, without a terminal: the app installs it (Homebrew), signs in through the browser with gh's
 * one-time code, then offers sync: on another computer already, its name, settings, chats, workflows and meetings come over.
 */
function SyncStep({ fresh }: { fresh: () => void }) {
  const [gh, setGh] = useState<'missing' | 'login' | 'ready' | null>(null)
  const [busy, setBusy] = useState(false)
  const [can, setCan] = useState(false) // the app can install gh itself
  const [inst, setInst] = useState<'idle' | 'run' | 'self'>('idle')
  const [err, setErr] = useState('')
  const [sign, setSign] = useState<{ code: string; url: string } | 'busy' | null>(null)
  const [who, setWho] = useState('')
  useEffect(() => {
    void window.tg.call('gh:canInstall').then(setCan, () => {})
    const look = () => void window.tg.call('gh:status').then(setGh, () => {})
    look()
    window.addEventListener('focus', look) // installed or logged in from a terminal meanwhile
    return () => window.removeEventListener('focus', look)
  }, [])
  // while it waits on you in the browser, it keeps looking
  const waiting = gh === 'login' && !!sign && sign !== 'busy' // a missing gh is looked for on focus only: each look reads the shell's PATH again
  useEffect(() => {
    if (!waiting) return
    const id = setInterval(() => void window.tg.call('gh:status').then(setGh, () => {}), 3000)
    return () => clearInterval(id)
  }, [waiting])
  useEffect(() => void (gh === 'ready' && window.tg.call('brain:apps').then((a) => setWho(typeof a.github === 'string' && a.github !== 'missing' ? a.github : ''), () => {})), [gh])
  const install = async () => {
    setInst('run')
    setErr('')
    try {
      await window.tg.call('gh:install')
      setGh(await window.tg.call('gh:status'))
    } catch (e) {
      setErr(errText(e))
    }
    setInst('idle')
  }
  const signIn = async () => {
    setSign('busy')
    setErr('')
    try {
      const x = await window.tg.call('gh:login')
      setSign(x)
      void navigator.clipboard.writeText(x.code).catch(() => {}) // when the webview lets it; Copy is right there
      window.open(x.url)
    } catch (e) {
      setErr(errText(e))
      setSign(null)
    }
  }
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
  const step = (n: number, now: boolean, done: boolean, title: string, note: string, body: ReactNode) => (
    <div className={`ghs-step${now ? ' now' : done ? ' done' : ''}`}>
      <span className="n">{done ? TICK : n}</span>
      <div className="b"><div className="tt">{title}{done && note && <small>{note}</small>}</div>{now && <div className="more">{body}</div>}</div>
    </div>
  )
  const bad = err && <p className="ghs-err">{err}</p>
  const ready = gh === 'ready'
  return (
    <>
      <h3>{ready ? t("You're connected to GitHub") : t('Connect GitHub')}</h3>
      <p>{ready ? (who ? t('Signed in as {login}. This is what it turns on:', { login: who }) : t('This is what it turns on:')) : gh === 'login' ? t('One step left, about half a minute.') : t('Two steps, about a minute. Nothing to type in a terminal.')}</p>
      {gh && (
        <div className="ghs">
          {step(1, gh === 'missing', gh !== 'missing', t('Install the GitHub CLI'), '', inst === 'run' ? (
            <p className="ghs-wait"><i />{t('Installing it with {tool}. This takes a minute…', { tool: isWin ? 'winget' : 'Homebrew' })}</p>
          ) : can && inst === 'idle' ? (
            <>
              <p>{t('The app talks to GitHub through gh, GitHub’s own tool, and installs it for you with {tool}.', { tool: isWin ? 'winget' : 'Homebrew' })}</p>
              {bad}
              <div className="onbrow"><button className="btn go" onClick={() => void install()} autoFocus>{err ? t('Try again') : t('Install it for me')}</button><button className="link" onClick={() => (setInst('self'), setErr(''))}>{t("I'd rather do it myself")}</button></div>
            </>
          ) : (
            <>
              <p>{withEl(t("Run this in a terminal, or get it from {site}. It's picked up as soon as it's there, no restart."), 'site', <a href="https://cli.github.com" target="_blank" rel="noreferrer">cli.github.com</a>)}</p>
              <div className="ghs-cmd"><span>{ghCmd()}</span><CopyBtn text={ghCmd()} /></div>
              <div className="onbrow"><small>{t('It checks when you come back here.')}</small>{can && <button className="link" onClick={() => setInst('idle')}>{t('Install it for me instead')}</button>}</div>
            </>
          ))}
          {step(2, gh === 'login', ready, t('Sign in to GitHub'), who, sign && sign !== 'busy' ? (
            <>
              <p>{withEl(t('Your browser opened {page}. Enter this code there:'), 'page', <b>{sign.url.replace(/^https:\/\//, '')}</b>)}</p>
              <div className="ghs-code"><b>{sign.code}</b><CopyBtn text={sign.code} /></div>
              <div className="onbrow"><span className="ghs-wait"><i />{t('Waiting for you on GitHub…')}</span><a className="link" href={sign.url} target="_blank" rel="noreferrer">{t('Open the page again')}</a><button className="link" onClick={() => void signIn()}>{t('Get a new code')}</button></div>
            </>
          ) : (
            <>
              <p>{t('Opens github.com in your browser. You approve there; the app never sees your password.')}</p>
              {bad}
              <button className="btn go" onClick={() => void signIn()} disabled={sign === 'busy'} autoFocus>{sign === 'busy' ? t('Starting…') : t('Sign in with GitHub')}</button>
            </>
          ))}
        </div>
      )}
      {ready && (
        <ul className="ghs-gets">
          <li><b>{t('Sync between your computers.')}</b> {t('Your name, settings, chats, workflows and meetings in a private repo on your GitHub. Set up on another computer already? It all comes right over.')}</li>
          <li><b>{t('Loops on your issues and PRs.')}</b> {t('They start from GitHub and open draft PRs.')}</li>
          <li><b>{t('Review.')}</b> {t('The PRs waiting on you, with a guide to each.')}</li>
        </ul>
      )}
      <div className="acts">
        <button className="btn ghost" onClick={fresh} disabled={busy}>{ready ? t('Continue without sync') : t('Not now')}</button>
        {ready && <button className="btn go" onClick={run} disabled={busy} autoFocus>{busy ? t('Syncing…') : t('Sync with GitHub')}</button>}
      </div>
    </>
  )
}

// Each role's card art, drawn like the rail's critters (strokes, a tinted fill, eyes), in its own color
const ROLE_ART: Record<Role, [string, ReactNode]> = {
  engineer: ['--dev', <>
    <rect className="f" x="34" y="18" width="92" height="64" rx="9" /><path d="M34 31h92" /><circle cx="43" cy="24.5" r="1.6" /><circle cx="50" cy="24.5" r="1.6" /><circle cx="57" cy="24.5" r="1.6" />
    <path d="M46 45l9 7-9 7M62 60h14" /><path className="soft" d="M86 44h26M86 52h18M86 60h22M86 68h12" />
    <g className="eyes"><circle cx="112" cy="12" r="2.2" /><circle cx="120" cy="12" r="2.2" /></g><path d="M108 18c3-5 13-5 16 0" />
    <path className="soft" d="M14 40l-6 10 6 10M146 40l6 10-6 10" />
  </>],
  designer: ['--gemini', <>
    <rect className="soft" x="28" y="16" width="70" height="56" rx="4" strokeDasharray="4 4" />
    <path d="M24 78C42 30 76 92 110 34" /><rect className="f" x="20" y="74" width="8" height="8" rx="1.5" /><rect className="f" x="106" y="30" width="8" height="8" rx="1.5" />
    <path className="soft" d="M110 34l22-14M110 34L88 48" /><circle cx="132" cy="20" r="3" /><circle cx="88" cy="48" r="3" />
    <circle className="f" cx="126" cy="70" r="9" /><circle className="f" cx="142" cy="78" r="6" /><circle className="f" cx="134" cy="88" r="4" />
    <g className="eyes"><circle cx="122" cy="68" r="1.6" /><circle cx="130" cy="68" r="1.6" /></g>
  </>],
  pm: ['--codex', <>
    <rect className="soft" x="22" y="14" width="36" height="72" rx="6" /><rect className="soft" x="62" y="14" width="36" height="72" rx="6" /><rect className="soft" x="102" y="14" width="36" height="72" rx="6" />
    <rect className="f" x="27" y="22" width="26" height="14" rx="3" /><rect className="f" x="27" y="40" width="26" height="14" rx="3" /><rect className="f" x="67" y="22" width="26" height="14" rx="3" />
    <rect className="f" x="107" y="22" width="26" height="14" rx="3" /><path d="M113 29l4 4 7-8" /><rect className="f" x="107" y="40" width="26" height="14" rx="3" /><path d="M113 47l4 4 7-8" />
    <g className="eyes"><circle cx="76" cy="29" r="1.6" /><circle cx="84" cy="29" r="1.6" /></g><path d="M80 36v10M75 41l5 5 5-5" />
  </>],
  sales: ['--claude', <>
    <path className="soft" d="M18 86h124" /><rect className="f" x="28" y="62" width="16" height="24" rx="3" /><rect className="f" x="52" y="50" width="16" height="36" rx="3" /><rect className="f" x="76" y="36" width="16" height="50" rx="3" />
    <path d="M30 52l22-12 20 6 30-26" /><path d="M92 18h12v12" />
    <path className="f" d="M110 44h34a6 6 0 0 1 6 6v16a6 6 0 0 1-6 6h-20l-9 8v-8h-5a6 6 0 0 1-6-6V50a6 6 0 0 1 6-6z" />
    <g className="eyes"><circle cx="122" cy="58" r="2" /><circle cx="132" cy="58" r="2" /></g>
  </>],
}

/** What the app is for: the sidebar starts with that role's sections; the rest, and sync for non-engineers, wait in Settings. */
function RoleStep({ back, next }: { back: () => void; next: (r: Role) => void }) {
  const [role, setRole] = useState<Role>()
  const off = ROLES.find(([r]) => r === role)?.[2] ?? []
  return (
    <>
      <h3>{t('What will you use it for?')}</h3>
      <p>{t('The sidebar starts with what fits your work.')}</p>
      <div className="roles" role="radiogroup" aria-label={t('What will you use it for?')}>
        {ROLES.map(([r, label]) => (
          <button key={r} role="radio" aria-checked={role === r} className="themeopt role" style={{ ['--rc' as any]: `var(${ROLE_ART[r][0]})` }} onClick={() => setRole(r)}>
            <svg viewBox="0 0 160 100" aria-hidden>{ROLE_ART[r][1]}</svg>
            <b>{label}</b>
          </button>
        ))}
      </div>
      {role && role !== 'engineer' && (
        <p className="onbnote">{t('{sections} stay hidden, and sync with GitHub is off. Turn them on anytime in Settings › Sidebar and Settings › Sync.', { sections: SECTIONS.filter(([s]) => off.includes(s)).map(([, l]) => l).join(', ') })}</p>
      )}
      <div className="acts">
        <button className="btn ghost" onClick={back} style={{ marginRight: 'auto' }}>{t('Back')}</button>
        <button className="btn go" disabled={!role} onClick={() => { setPref({ hidden: off, startIn: role === 'engineer' ? 'sessions' : 'desk' }); if (role !== 'engineer') void openQuick(); next(role!) }}>{t('Continue')}</button>
      </div>
    </>
  )
}

/** Pick which CLI projects to bring in; their sessions land in the sidebar as done. */
function ImportStep({ onDone }: { onDone: () => void }) {
  const [found, setFound] = useState<FoundProject[] | null>(null)
  const [pick, setPick] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const agy = useApp((s) => s.accounts.some((a) => a.account.provider === 'antigravity'))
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
      <p>{t('These folders have Claude Code, Codex or OpenCode sessions from the last 30 days. Picked ones open as projects, with their sessions in the sidebar marked done, ready to pick back up.')}</p>
      {!found ? (
        <p className="imscan">{t('Looking through your Claude Code, Codex and OpenCode history…')}</p>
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
      {agy && (
        <div className="imrow off" title={t("agy keeps its chats in a format that changes with its updates. Chats started here with Antigravity still pick back up.")}>
          <span className="immark" style={{ color: 'var(--antigravity)' }}><AgentMark provider="antigravity" /></span>
          <b>Antigravity</b><small>{t("can't import past chats yet")}</small>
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
  useEffect(() => { if (prefs?.name && !name) setName(prefs.name) }, [prefs?.name]) // Back after a restart
  const [editors, setEditors] = useState<Detected[]>([])
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    window.tg.call('look:detect').then(setEditors, () => {})
  }, [])
  if (!prefs) return null
  let step: Step = importing ? 'import' : prefs.onboard ?? 'name'
  if (step === 'sync' && prefs.sync && prefs.name) step = 'import' // settings came from another computer (a language change reloads mid-sync)
  if (step === 'done') return null
  const go = (next: Step) => setPref({ onboard: next })
  const dev = !prefs.hidden?.length // engineers keep every section, and are offered sync
  const steps = dev ? STEPS : STEPS.filter((s) => s !== 'sync')
  const finish = () => (importing ? useProfile.setState({ importing: false }) : go('done'))

  return (
    <div className="scrim onb">
      <div className="dlg onbdlg" role="dialog" aria-label={t('Welcome to those guys')}>
        {!importing && <div className="dots">{steps.map((s) => <i key={s} className={s === step ? 'on' : steps.indexOf(s) < steps.indexOf(step) ? 'past' : ''} />)}</div>}
        {step === 'sync' && <SyncStep fresh={() => go('notify')} />}
        {step === 'role' && <RoleStep back={() => go('name')} next={(r) => go(r === 'engineer' ? 'sync' : 'notify')} />}
        {step === 'name' && (
          <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) { setPref({ name: name.trim() }); go('role') } }}>
            <h1 className="hi"><span>t</span><span>h</span><span>o</span><span>s</span><span>e</span>&nbsp;guys</h1>
            <h3>{t('Hi! What should we call you?')}</h3>
            <p>{t('Just a name. No email, no password: everything stays on {machine}.', { machine: OS.machine })}</p>
            <input className="onbin" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Your name')} maxLength={40} />
            <div className="acts"><button className="btn go" disabled={!name.trim()}>{t('Continue')}</button></div>
          </form>
        )}
        {step === 'notify' && (
          <>
            <h3>{t('Know when an agent needs you')}</h3>
            <p>{withEl(t("While you're in another app, {brand} pings you when an agent asks for permission, has a question or a plan to review."), 'brand', <Brand />)}{!isWin && ` ${t('macOS asks you to allow it the first time.')}`}</p>
            <div className="onbrow">
              <button className={`btn${asked ? '' : ' go'}`} onClick={() => { window.tg.call('notify:test', asked ? t('Test notification') : t("You're all set, {name}", { name: prefs.name ?? t('friend') }), t('This is how those guys tells you an agent needs you.')); setAsked(true) }}>{asked ? t('Send a test notification') : t('Enable notifications')}</button>
              <button className="btn ghost" onClick={() => window.tg.call('notify:settings')}>{t('Open notification settings ↗')}</button>
            </div>
            <NotifySettings />
            <div className="acts">
              <button className="btn ghost" onClick={() => go(dev ? 'sync' : 'role')} style={{ marginRight: 'auto' }}>{t('Back')}</button>
              <button className="btn go" onClick={() => go('look')}>{t('Continue')}</button>
            </div>
          </>
        )}
        {step === 'look' && (
          <>
            <h3>{t('Pick your look')}</h3>
            <p>{t('You can change it anytime in Settings.')}</p>
            <ThemePick />
            {editors.map((d) => (
              <div key={d.product} className="onbrow">
                <button className="btn" onClick={() => importEditorLook(d.product).catch((e) => toast(e?.message ?? t('Import failed')))}>◐ {t('Use my {name} look', { name: d.name })}</button>
                <small>{d.colorTheme}{d.iconTheme ? ` · ${d.iconTheme}` : ''}{d.editorFont ? ` · ${d.editorFont}` : ''}</small>
              </div>
            ))}
            <div className="acts">
              <button className="btn ghost" onClick={() => go('notify')} style={{ marginRight: 'auto' }}>{t('Back')}</button>
              <button className="btn go" onClick={() => go('know')}>{t('Continue')}</button>
            </div>
          </>
        )}
        {step === 'know' && <KnowStep back={() => go('look')} next={() => go('import')} />}
        {step === 'import' && <ImportStep onDone={finish} />}
      </div>
    </div>
  )
}

const SECTIONS: [RailSection, string][] = [['code', t('Code')], ['review', t('Review')], ['artifacts', t('Artifacts')], ['skills', t('Skills and teams')], ['workflows', t('Loops')], ['meetings', t('Meetings')], ['tasks', t('Tasks')]]

/** Which sections the sidebar shows: all but Sessions can go, and the Console is off until turned on. */
/** What the status bar at the bottom of the window shows. */
function BarSettings() {
  const off = useBarHidden()
  const items: [BarItem, string, string][] = [
    ['repo', t('Open repo'), t('The project’s page on GitHub (or wherever its remote is).')],
    ['env', t('Edit .env'), t('Opens the project’s .env in Code.')],
    ['workflows', t('Workflows'), t('Run the project’s workflows in one click; ▾ lists them all and makes a new one.')],
    ['usage', t('Usage limits'), t('How much of each agent account’s limit the project’s chats have used.')],
    ['clock', t('Clock'), t('The time, at the right end.')],
  ]
  return (
    <div className="tgls">
      {items.map(([k, label, hint]) => <Toggle key={k} on={!off.includes(k)} set={(v) => setPref({ barHidden: v ? off.filter((x) => x !== k) : [...off, k] })} label={label} hint={hint} />)}
    </div>
  )
}

function SidebarSettings() {
  const on = useConsole()
  const startDesk = useProfile((s) => s.prefs?.startIn === 'desk')
  const deskAuto = useDeskAuto()
  const hidden = useHidden()
  const badge = useTaskBadge()
  const reviewBadge = useReviewBadge()
  const linear = useLinearSource()
  return (
    <div className="tgls">
      {SECTIONS.map(([s, label]) => (
        <Toggle key={s} on={!hidden.includes(s)} set={(v) => setPref({ hidden: v ? hidden.filter((x) => x !== s) : [...hidden, s] })} label={label} />
      ))}
      {!hidden.includes('review') && <Toggle on={reviewBadge} set={(v) => setPref({ reviewBadge: v })} label={t('Count unsent reviews on Review')} hint={t('The number on Review in the sidebar: PRs with comments not sent to GitHub yet. Right-click Review to mark them read.')} />}
      {!hidden.includes('tasks') && <Toggle on={badge} set={(v) => setPref({ taskBadge: v })} label={t('Count new tasks on Tasks')} hint={t('The number on Tasks in the sidebar: action items just in from meetings, not sorted yet.')} />}
      {!hidden.includes('tasks') && <Toggle on={linear} set={(v) => setPref({ linear: v })} label={t('Linear in Tasks')} hint={t('Linear among the sources in Tasks, to connect it. Once connected it stays.')} />}
      <Toggle on={deskAuto} set={(v) => setPref({ deskAuto: v })} label={t('Desk picks the model')} hint={t('Each new Desk chat starts on your most capable agent, on the account with the most room left today, at medium effort. Off: the model you used last.')} />
      <Toggle on={startDesk} set={(v) => setPref({ startIn: v ? 'desk' : 'sessions' })} label={t('Open on Desk')} hint={t('The app starts on Desk, your chats outside any project, instead of the last project.')} />
      <Toggle on={on} set={(v) => setPref({ console: v })} label={t('Console')} hint={kbd(t('A sidebar item (⌘8) with terminals and split panes that need no project, opened in your home folder.'))} />
    </div>
  )
}

/** The agent meeting summaries are written with: the one picked here or in a meeting, else the default. */
export const summaryModelPref = () => useProfile.getState().prefs?.summaryModel
/** Meetings' audio: kept by default or not, and for how many days (0: until deleted by hand). */
export const useMeetAudio = () => {
  const p = usePrefs()
  return { on: p.meetAudio !== false, days: p.meetAudioDays ?? 7 }
}
/** Settings → Meetings' audio group: the default for new meetings, how long it's kept, and how much there is now. */
function AudioSettings() {
  const { on, days } = useMeetAudio()
  const n = useApp((s) => s.meetings.filter((m) => m.audio?.length).length)
  return (
    <>
      <Toggle on={on} set={(v) => setPref({ meetAudio: v })} label={t('Keep the audio of each meeting')} hint={t('So you can click a line of the transcript and hear it. It stays on this Mac, and a meeting can still be recorded without it: the Audio chip on New meeting and while recording.')} />
      <div className={`tglsub${on ? '' : ' off'}`}>
        <label className="tgl">
          <span>{t('Delete the audio after')}<small>{t('The transcript, notes and summary stay. A meeting marked Keep is never deleted.')}</small></span>
          <select value={days} onChange={(e) => setPref({ meetAudioDays: Number(e.target.value) })}>
            <option value={1}>{t('1 day')}</option>
            <option value={7}>{t('1 week')}</option>
            <option value={30}>{t('1 month')}</option>
            <option value={0}>{t('Never')}</option>
          </select>
        </label>
      </div>
      <div className="tgl" style={{ cursor: 'default' }}>
        <span>{t('Kept right now')}<small>{n === 1 ? t('Audio of 1 meeting') : n ? t('Audio of {n} meetings', { n }) : t('No meeting has audio kept.')}</small></span>
        <button className="btn" onClick={() => openSettings('storage')}>{t('Manage in Storage')}</button>
      </div>
    </>
  )
}

function MeetingSettings() {
  const p = useProfile((s) => s.prefs) ?? {}
  const k = p.summaryModel
  const model = useApp((s) => (k && s.accounts.some((a) => a.account.id === k.accountId) ? k : null)) ?? savedMeetModel()
  const labels = [...new Set(useApp((s) => s.meetings).flatMap((m) => m.label ?? []))].sort()
  const flows = useApp((s) => s.workflows).filter((w) => w.enabled && w.on === 'meeting-summary')
  useEffect(() => void refreshMeetings(), [])
  const on = !!p.autoSummary
  const skip = p.summarySkip ?? []
  return (
    <div className="tgls">
      <Toggle on={on} set={(v) => setPref({ autoSummary: v, ...(v && model ? { summaryModel: model } : {}) })} label={t('Summarize each meeting when it ends')} hint={t('Once the recording stops, the agent writes the summary with the meeting’s template. You can still rewrite it with another one.')} />
      <div className={`tglsub${on ? '' : ' off'}`}>
        <div className="tgl" style={{ cursor: 'default' }}>
          <span>{t('Agent and reasoning')}<small>{t('The same one the Summarize button in a meeting uses: changing it here changes it there.')}</small></span>
          <button className="btn" onClick={(e) => popAt(e.currentTarget, <ModelPicker latest value={model} onPick={(x) => void setPref({ summaryModel: x })} />)}>
            {model ? <>{acctLogo(model.accountId)}{modelLabel(model)} · {effortLabel(model.effort).toLowerCase()}</> : t('Pick an agent')}
          </button>
        </div>
        <label className="tgl">
          <span>{t('Start after')}<small>{t('Time to finish your notes before the agent reads them. “Summarize now” on the meeting skips the wait.')}</small></span>
          <select value={p.summaryDelay ?? 30} onChange={(e) => setPref({ summaryDelay: Number(e.target.value) })}>
            <option value={0}>{t('Right away')}</option>
            <option value={30}>{t('30 seconds')}</option>
            <option value={120}>{t('2 minutes')}</option>
          </select>
        </label>
        <label className="tgl">
          <span>{t('Skip short meetings')}<small>{t('Accidental recordings and mic tests don’t use up a summary.')}</small></span>
          <select value={p.summaryMin ?? 2} onChange={(e) => setPref({ summaryMin: Number(e.target.value) })}>
            <option value={0}>{t('Never')}</option>
            <option value={2}>{t('Under 2 min')}</option>
            <option value={5}>{t('Under 5 min')}</option>
          </select>
        </label>
        {labels.length > 0 && (
          <div className="tgl" style={{ cursor: 'default' }}>
            <span>{t('Only by hand')}<small>{t('Labels whose meetings you summarize yourself (1:1s, interviews, Personal).')}</small></span>
            <span className="chipz">
              {labels.map((l) => (
                <button key={l} className={skip.includes(l) ? 'on' : ''} aria-pressed={skip.includes(l)} onClick={() => setPref({ summarySkip: skip.includes(l) ? skip.filter((x) => x !== l) : [...skip, l] })}>{l}</button>
              ))}
            </span>
          </div>
        )}
        {flows.length > 0 && (
          <div className="wban warn">{t('Workflows that run when a summary is written will run on their own too, before you read it: {names}.', { names: flows.map((w) => w.name).join(', ') })}</div>
        )}
      </div>
      {canKeepAudio && <AudioSettings />}
      {!isWin && <Toggle on={p.snapshots !== false} set={(v) => setPref({ snapshots: v })} label={t('Snapshot shared screens in meetings')} hint={t('While recording, a picture of each new screen someone shares in Gather, Meet, Teams or Zoom goes into the meeting and its summary.')} />}
      {!isWin && p.snapshots !== false && <SnapshotWindows names={p.snapshotWindows ?? []} />}
    </div>
  )
}

/** Windows that aren't a call's (a class, a webinar) to snapshot too, by part of their name; the ones open now are offered, their title put in the field to trim. */
function SnapshotWindows({ names }: { names: string[] }) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState<{ title: string; app: string }[]>([])
  const save = (to: string[]) => setPref({ snapshotWindows: to })
  const add = () => {
    const v = text.trim().toLowerCase().slice(0, 80)
    if (v && !names.includes(v) && names.length < 20) save([...names, v])
    setText('')
  }
  return (
    <div className="tgl also">
      <span>{t('Other windows to snapshot')}<small>{t('Part of the window’s or the app’s name: a class, a webinar, a stream. The whole window is saved each time what it shows changes.')}</small></span>
      <label className="wins">
        {names.map((n) => (
          <span key={n} className="w">{n}
            <button title={t('Remove')} aria-label={t('Remove')} onClick={(e) => (e.preventDefault(), save(names.filter((x) => x !== n)))}><svg viewBox="0 0 12 12" aria-hidden><path d="M2.5 2.5l7 7M9.5 2.5l-7 7" /></svg></button>
          </span>
        ))}
        <input value={text} maxLength={80} placeholder={t('Name, then Enter')} onChange={(e) => setText(e.target.value)}
          onFocus={() => void call('meetings:windows').then(setOpen).catch(() => {})}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add()
            else if (e.key === 'Backspace' && !text && names.length) save(names.slice(0, -1))
          }} />
        {!text && open.length > 0 && (
          <div className="open">
            <p>{t('Open now')}</p>
            {open.map((w) => (
              <button key={w.title} onMouseDown={(e) => (e.preventDefault(), setText(w.title.slice(0, 80)))}><span>{w.title}</span><i>{w.app}</i></button>
            ))}
          </div>
        )}
      </label>
    </div>
  )
}

function AppSettings() {
  const p = useProfile((s) => s.prefs) ?? {}
  return (
    <div className="tgls">
      <Toggle on={!!p.awake} set={(v) => setPref({ awake: v })} label={isWin ? t('Keep the PC awake') : isLinux ? t('Keep Linux awake') : t('Keep Mac awake')} hint={t('While the app is open. Closing the lid still sleeps unless an external display is connected.')} />
      <Toggle on={p.steps !== false} set={(v) => setPref({ steps: v })} label={t('Show the agent’s steps in chats')} hint={kbd(t('A strip over each chat with the agent’s plan and what it’s doing now. Click it to see the steps; ⌘⇧S opens them, makes them full size, then closes them.'))} />
      <Toggle on={p.autocomplete !== false} set={(v) => setPref({ autocomplete: v })} label={t('Autocomplete prompts')} hint={t('Suggests how your prompt goes on as you type (Tab takes it), from Haiku or Codex Luna at their lowest effort. Not on Antigravity.')} />
      <Toggle on={p.recap !== false} set={(v) => setPref({ recap: v })} label={t('Recap when you come back to a chat')} hint={t('Back on a chat you left 3 minutes or more ago, a short reminder of what it’s about, what got done and what’s waiting, with the next step as ghost text. Written by the cheapest model.')} />
      {p.recap !== false && (
        <label className="tgl">
          <span>{t('Recap style')}<small>{t('A card over the composer, or one line in the chat.')}</small></span>
          <select value={p.recapStyle ?? 'card'} onChange={(e) => setPref({ recapStyle: e.target.value as 'card' | 'line' })}>
            <option value="card">{t('Card')}</option>
            <option value="line">{t('One line')}</option>
          </select>
        </label>
      )}
      <Toggle on={!!p.autoHandoff} set={(v) => setPref({ autoHandoff: v })}
        label={<>{t('Hand off automatically when a chat’s context fills up')}<span className="why" title={t('Why hand off? Models get worse as their context fills: they lose track of early details and repeat themselves. Compacting squeezes it all into a summary you never see; a hand-off writes down what the next step needs, which you can open in the chat, and starts clean.\n\nWhy it’s off by default: the fresh session knows only what the brief says. If it needed something that isn’t there, it has to look it up again. Turn it on once you trust it, or hand off yourself from the context ring.')}><svg viewBox="0 0 24 24" aria-hidden><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg></span></>}
        hint={t('Instead of compacting, the chat goes on in a fresh session between turns, briefed by its own model with the goal, what’s done, what was decided and the files that matter. Same pane, your history stays.')} />
      {p.autoHandoff && (
        <label className="tgl">
          <span>{t('Hand off at')}<small>{t('How full the context gets first. Lower keeps the model sharper; higher hands off less often.')}</small></span>
          <span className="slider">
            <input type="range" min={50} max={95} step={5} value={p.handoffAt ?? 80} onChange={(e) => setPref({ handoffAt: Number(e.target.value) })} aria-label={t('Hand off at')} />
            <output>{p.handoffAt ?? 80}%</output>
          </span>
        </label>
      )}
      <label className="tgl">
        <span>{t('Loops keep room for you')}<small>{t('No loop starts or goes on while an account is past this much of its 5-hour window, or of its week.')}</small></span>
        <span className="slider">
          <input type="range" min={10} max={100} step={5} value={p.loopRoom5h ?? 80} onChange={(e) => setPref({ loopRoom5h: Number(e.target.value) })} aria-label={t('5-hour window')} />
          <output>{t('5h {n}%', { n: p.loopRoom5h ?? 80 })}</output>
        </span>
        <span className="slider">
          <input type="range" min={10} max={100} step={5} value={p.loopRoomWeek ?? 90} onChange={(e) => setPref({ loopRoomWeek: Number(e.target.value) })} aria-label={t('Week')} />
          <output>{t('week {n}%', { n: p.loopRoomWeek ?? 90 })}</output>
        </span>
      </label>
      <WorktreePref />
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

/** Where a chat's own worktree goes (the composer's branch chip, Worktree). */
function WorktreePref() {
  const p = useProfile((s) => s.prefs) ?? {}
  const pick = async () => {
    const d = await call('projects:pickDir', p.worktreeDir ?? '', t('Where should chats’ worktrees go?'))
    if (d) setPref({ worktreeAt: 'custom', worktreeDir: d })
    return !!d
  }
  return (
    <>
      <label className="tgl">
        <span>{t('Worktrees for chats go')}<small>{t('A chat set to Worktree in its branch chip gets its own folder there, one per branch.')}</small></span>
        <select value={p.worktreeAt === 'custom' && !p.worktreeDir ? 'app' : p.worktreeAt ?? 'app'} onChange={(e) => {
          const v = e.target.value as 'app' | 'beside' | 'custom'
          if (v === 'custom' && !p.worktreeDir) void pick()
          else setPref({ worktreeAt: v })
        }}>
          <option value="app">{t('In ~/those-guys/worktrees')}</option>
          <option value="beside">{t('Next to the project, as with git worktree add ../repo-branch')}</option>
          <option value="custom">{t('In a folder you pick')}</option>
        </select>
      </label>
      {p.worktreeAt === 'custom' && p.worktreeDir && (
        <div className="onbrow"><code className="wtdir" title={p.worktreeDir}>{p.worktreeDir}</code><button className="btn" onClick={() => void pick()}>{t('Change…')}</button></div>
      )}
    </>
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
        <span>{t('Review language')}<small>{t('The language guides, reviews and test chats are written in. A repo can have its own, picked where you start its guide or review. A guide already written changes when you rewrite it.')}</small></span>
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
        {canRecordMeetings && <Toggle on={p.calNudge !== false} set={(v) => setPref({ calNudge: v })} label={t('Remind me as a meeting starts')} hint={t('Before a meeting with a call link, the meeting bar offers to record it, with what was still open after the last related meeting. Nothing records without a click.')} />}
        {canRecordMeetings && (
          <div className={`tglsub${p.calNudge !== false ? '' : ' off'}`}>
            <label className="tgl">
              <span>{t('Remind me')}</span>
              <select value={p.calNudgeLead ?? 2} onChange={(e) => setPref({ calNudgeLead: Number(e.target.value) })}>
                {[0, 1, 2, 5, 10, 15].map((n) => <option key={n} value={n}>{n === 0 ? t('When it starts') : n === 1 ? t('1 minute before') : t('{n} minutes before', { n })}</option>)}
              </select>
            </label>
          </div>
        )}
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
  const name = CLI_NAME[m.provider]
  const later = () => setPref({ installAsked: [...asked, m.provider] })
  const install = async () => {
    later()
    addPane(pid, 'shell', { cmd: await window.tg.call('install:start', m.provider, pid), name: t('Install {name}', { name }) })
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
  const name = CLI_NAME[o.provider]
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

/** The release that brought the command line tool: updating past it shows its commands beside the notes. */
const CLI_SINCE = 'v0.37.0'

/** /release-notes: What's new again, with the latest releases' notes. */
export const showNews = () => window.dispatchEvent(new Event('tg:news'))

/** After an update: the release notes of every version since the one the user ran last. */
export function WhatsNew() {
  const ready = useProfile((s) => s.prefs?.onboard === 'done' && !s.wslPending && !s.importing)
  const [news, setNews] = useState<{ html: string; tag: string; cli: boolean } | null>(null)
  useEffect(() => {
    const load = (asked: boolean) => void window.tg.call('app:whatsNew', asked).then((rs) => rs.length ? setNews({
      html: shipped(DOMPurify.sanitize(marked.parse(rs.map((r) => `#### ${r.tag.replace(/^v/, '')}\n\n${notesIn(r.notes)}`).join('\n\n'), { async: false }))),
      tag: rs[0].tag.replace(/^v/, ''),
      cli: !isWin && rs.some((r) => r.tag === CLI_SINCE),
    }) : asked && toast(t("Couldn't get the release notes: needs gh signed in.")))
    load(false)
    const again = () => load(true)
    window.addEventListener('tg:news', again)
    return () => window.removeEventListener('tg:news', again)
  }, [])
  if (!news || !ready) return null
  const close = () => setNews(null)
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="newsw">
        <div className="dlg news" role="dialog" aria-label={t("What's new")}>
          <header><h3>{t("What's new")}</h3><span className="ver">{news.tag}</span></header>
          <div className="notes" dangerouslySetInnerHTML={{ __html: news.html }} />
          <div className="acts">
            <button className="btn go" onClick={close} autoFocus>{t('Got it')}</button>
          </div>
        </div>
        {news.cli && (
          <aside className="dlg news cli" aria-label={t('Command line tool')}>
            <header><h3>{t('From your terminal')}</h3></header>
            <p>{t('those guys has a command line tool now. Install it, then run these anywhere:')}</p>
            <CliCommands />
            <p className="foot">{t('Settings › Command line lists them again.')}</p>
            <div className="acts">
              <button className="btn" onClick={() => (close(), openSettings('cli'))}>{t('Open in Settings')}</button>
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}

/** The command line tool's commands (sidecar/cli.ts HELP), installed or not, with an Install button. */
function CliCommands() {
  const [cli, setCli] = useState<{ name: string; dir?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => void window.tg.call('app:cli').then(setCli, () => setCli({ name: 'tg' })), [])
  const n = cli?.name ?? 'tg'
  const install = () => {
    setBusy(true)
    window.tg.call('app:installCli').then((c) => (setCli(c), toast(t('Installed {name} in {dir}.', { name: c.name, dir: c.dir }))), (e) => toast(errText(e))).finally(() => setBusy(false))
  }
  const rows: [string, string][] = [
    ['', t('Open the app')],
    [' .', t('Open this folder as a project, or any folder: {n} ~/code/api', { n })],
    [' <file>:<line>', t('Open a file in the Code tab, at a line')],
    [' ask "<prompt>"', t('Ask an agent in this folder and print its reply. Piped input joins the prompt, -m <model> picks the model, --bg leaves it working in the app.')],
    [' run "<command>"', t("Run a command in a shell pane of this folder's project")],
    [' projects', t('The open projects')],
    [' ports', t('Listening ports and what runs on them')],
    [' models', t('The agent models, for -m')],
    [' meetings', t('Recent meetings')],
    [' meeting [id]', t("A meeting's summary, the latest by default; --transcript or --notes for those")],
    [' help', t('All of this, in the terminal. Lists print as JSON with --json.')],
  ]
  return (
    <div className="clicmds">
      <dl>
        {rows.map(([c, d]) => <div key={c}><dt>{n}{c}</dt><dd>{d}</dd></div>)}
      </dl>
      <div className="onbrow">
        {cli?.dir
          ? <><button className="btn" disabled={busy} onClick={install}>{t('Reinstall')}</button><small>{t('Installed in {dir}', { dir: cli.dir })}</small></>
          : <><button className="btn go" disabled={busy || !cli} onClick={install}>{t('Install {name}', { name: n })}</button>{n !== 'tg' && <small>{t('Named {name}: tg already means something in your shell.', { name: n })}</small>}</>}
      </div>
    </div>
  )
}

/** The avatar in the top bar that opens Settings. */
const COG = 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2zM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0'

/** The top right's way into Settings. */
export function SettingsButton() {
  return <button className="portsbtn cog" title={kbd(t('Settings ⌘,'))} aria-label={t('Settings')} onClick={() => set({ view: 'settings' })}><svg viewBox="0 0 24 24" aria-hidden><path d={COG} /></svg></button>
}

/** A number field that saves on blur or Enter, clamped: typing 1 on the way to 14 mustn't wipe the field. */
function NumIn({ value, min, max, placeholder, set }: { value?: number; min: number; max: number; placeholder: string; set: (n?: number) => void }) {
  const [draft, setDraft] = useState(value == null ? '' : String(value))
  useEffect(() => setDraft(value == null ? '' : String(value)), [value])
  const commit = () => {
    const n = parseFloat(draft)
    const v = draft.trim() === '' || isNaN(n) ? undefined : Math.min(max, Math.max(min, n))
    set(v)
    setDraft(v == null ? '' : String(v)) // the pref may not change (same value), so re-sync here
  }
  return <input type="number" min={min} max={max} value={draft} placeholder={placeholder} onChange={(ev) => setDraft(ev.target.value)} onBlur={commit} onKeyDown={(ev) => ev.key === 'Enter' && ev.currentTarget.blur()} />
}

const KEYS_EXAMPLE = `[
  { "key": "cmd+y", "command": "editor.action.deleteLines", "when": "editorTextFocus" },
  { "key": "cmd+shift+k", "command": "-editor.action.deleteLines" }
]`

/** VS Code's keybindings.json for the editor, saved when the field loses focus. */
function KeysIn({ value, set }: { value: string; set: (v: string) => void }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  return (
    <label className="tgl" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
      <span>{t('Keyboard shortcuts')} <small>{t('VS Code’s keybindings.json; a “-” before the command removes its default.')}</small></span>
      <textarea rows={6} spellCheck={false} value={draft} placeholder={KEYS_EXAMPLE} style={{ fontFamily: 'var(--mono)', fontSize: 12, resize: 'vertical' }}
        onChange={(ev) => setDraft(ev.target.value)} onBlur={() => draft !== value && set(draft.trim())} />
    </label>
  )
}

/** The Code tab's editor: over the imported look, applied live. */
function EditorSettings() {
  const e = useSyncExternalStore(onEditorPrefs, editorPrefs)
  const num = (key: 'fontSize' | 'tabSize', label: string, min: number, max: number, dflt: number) => (
    <label className="tgl">
      <span>{label}</span>
      <NumIn value={e[key]} min={min} max={max} placeholder={String(dflt)} set={(n) => setEditorPref({ [key]: n })} />
    </label>
  )
  return (
    <div className="tgls">
      {num('fontSize', t('Font size'), 8, 32, 12.5)}
      {num('tabSize', t('Tab size'), 1, 8, 2)}
      <Toggle on={!!e.wordWrap} set={(v) => setEditorPref({ wordWrap: v })} label={t('Word wrap')} hint={kbd(t('⌥Z in the editor.'))} />
      <Toggle on={e.minimap !== false} set={(v) => setEditorPref({ minimap: v })} label={t('Minimap')} />
      <label className="tgl">
        <span>{t('Auto save')}</span>
        <select value={e.autoSave ?? 'off'} onChange={(ev) => setEditorPref({ autoSave: ev.target.value as 'off' })}>
          <option value="off">{t('Off')}</option>
          <option value="afterDelay">{t('After a delay')}</option>
          <option value="onFocusChange">{t('When the editor loses focus')}</option>
        </select>
      </label>
      <Toggle on={!!e.formatOnSave} set={(v) => setEditorPref({ formatOnSave: v })} label={t('Format on save')} hint={kbd(t('With the language server’s formatter; ⇧⌥F formats any time.'))} />
      <Toggle on={!!e.trimTrailingWhitespace} set={(v) => setEditorPref({ trimTrailingWhitespace: v })} label={t('Trim trailing whitespace on save')} />
      <Toggle on={!!e.insertFinalNewline} set={(v) => setEditorPref({ insertFinalNewline: v })} label={t('Insert final newline on save')} />
      <KeysIn value={e.keybindings ?? ''} set={(v) => setEditorPref({ keybindings: v || undefined })} />
      <p style={{ marginTop: 8 }}>{t('Linters: run on save and open when installed')}</p>
      {LINTERS.map((id) => (
        <Toggle key={id} on={!e.lintOff?.includes(id)} set={(v) => setEditorPref({ lintOff: v ? e.lintOff?.filter((x) => x !== id) : [...(e.lintOff ?? []), id] })} label={id} />
      ))}
    </div>
  )
}

type SettingsTab = 'keys' | 'profile' | 'notify' | 'theme' | 'code' | 'sidebar' | 'bar' | 'app' | 'cli' | 'review' | 'meetings' | 'calendar' | 'storage' | 'sync' | 'phone' | 'webhooks' | 'history'

/** Settings, at a tab (the What's new panel opens the command line's). */
export function openSettings(tab: SettingsTab) {
  useProfile.setState({ tab })
  set({ view: 'settings' })
}

/** Settings as an app view: the sections down the left, the picked one's settings on the right. */
export function Settings() {
  const name = useProfile((s) => s.prefs?.name) ?? ''
  const tab = useProfile((s) => s.tab)
  const scrollProjectTabs = useScrollProjectTabs()
  const shortcuts = useProfile((s) => s.prefs?.shortcuts)
  const photo = useProfile((s) => s.prefs?.photo)
  const [draft, setDraft] = useState(name)
  const agy = useApp((s) => s.accounts.some((a) => a.account.provider === 'antigravity'))
  useEffect(() => setDraft(name), [name])
  type Tab = [SettingsTab, string, string, () => ReactNode]
  const tabs = ([
    ['profile', '--claude', t('Profile'), () => <>
      <label className="tgl">
        <span>{t('Your name')}</span>
        <input className="onbin" value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => draft.trim() ? setPref({ name: draft.trim() }) : setDraft(name)} maxLength={40} aria-label={t('Your name')} />
      </label>
      <div className="tgl" style={{ cursor: 'default' }}>
        <span>{t('Picture')}<small>{photo ? t('From your Google account.') : t('Connect Google in Google Calendar (again, if it was connected before) to use your Google picture.')}</small></span>
        <span className="avatar big"><Face name={draft || name} /></span>
      </div>
    </>],
    ['notify', '--warn', t('Notifications & sounds'), () => <>
      <NotifySettings />
      <div className="onbrow">
        <button className="btn" onClick={() => window.tg.call('notify:test', t('Test notification'), t('This is how those guys tells you an agent needs you.'))}>{t('Send a test')}</button>
        <button className="btn ghost" onClick={() => window.tg.call('notify:settings')}>{t('Open notification settings ↗')}</button>
      </div>
    </>],
    ['theme', '--dev', t('Appearance'), () => <>
      <ThemePick />
      <Toggle on={scrollProjectTabs} set={v => setPref({ scrollProjectTabs: v })} label={t('Keep project tabs at full width')} hint={t('Scroll horizontally when the tabs don’t fit.')} />
      <LangPick /><FontPick /><AccountColors />
    </>],
    ['keys', '--brand', t('Keyboard shortcuts'), () => <ShortcutSettings value={shortcuts ?? {}} save={keys => setPref({ shortcuts: keys })} editor={() => openSettings('code')} />],
    ['code', '--claude', t('Editor'), () => <EditorSettings />],
    ['sidebar', '--codex', t('Sidebar'), () => <SidebarSettings />],
    ['bar', '--tunnel', t('Status bar'), () => <BarSettings />],
    ['app', '--brand', 'App', () => <AppSettings />],
    !isWin && ['cli', '--ok', t('Command line'), () => <CliCommands />],
    ['review', '--ok', t('Review'), () => <ReviewSettings />],
    canRecordMeetings && ['meetings', '--rec', t('Meetings'), () => <MeetingSettings />],
    ['calendar', '--db', 'Google Calendar', () => <CalendarPrefs />],
    ['storage', '--codex', t('Storage'), () => <StorageSettings />],
    ['sync', '--gemini', t('Sync'), () => <SyncSettings />],
    ['phone', '--tunnel', t('Phone access'), () => <PhoneSettings usePrefs={usePrefs} setPref={setPref} />],
    ['webhooks', '--gemini', t('Events & Webhooks'), () => <WebhookSettings />],
    ['history', '--tunnel', t('Your CLI history'), () => <>
      <p>{agy ? t("Bring in projects and sessions from Claude Code, Codex and OpenCode. Antigravity's stay in agy for now.") : t('Bring in projects and sessions from Claude Code, Codex and OpenCode.')}</p>
      <div className="onbrow"><button className="btn" onClick={() => useProfile.setState({ importing: true })}>{t('Import sessions…')}</button></div>
    </>],
  ] as (Tab | false)[]).filter((x): x is Tab => !!x)
  const cur = tabs.find((x) => x[0] === tab) ?? tabs[0]
  const icon = (id: SettingsTab) => (id === 'profile' ? <span className="avatar"><Face name={draft || name} /></span> : <SettingIcon name={id === 'cli' ? 'console' : id} />)
  return (
    <div className="view setv">
      <nav className="setnav" role="tablist" aria-label={t('Settings')}>
        <h2>{t('Settings')}</h2>
        {tabs.map(([id, c, title]) => (
          <button key={id} role="tab" aria-selected={id === cur[0]} className={id === cur[0] ? 'on' : ''} style={{ ['--c' as any]: `var(${c})` }} onClick={() => useProfile.setState({ tab: id })}>
            {icon(id)}{title}
          </button>
        ))}
        <span className="mono">{t('Version {v}', { v: __APP_VERSION__ })}</span>
      </nav>
      <section className="setbody" role="tabpanel" data-card={cur[0]} style={{ ['--c' as any]: `var(${cur[1]})` }}>
        <h3>{icon(cur[0])}{cur[2]}</h3>
        <div className="card">{cur[3]()}</div>
      </section>
    </div>
  )
}
