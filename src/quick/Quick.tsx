import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useApp, get, set, acctIcon, modelLabel, effortLabel, defaultModel, parseWs, shown, effortsOf, lowest, shownModels } from '../state/store'
import { onEvent, loadChat, send, steer, startMeeting, recordEvent, applyTheme, applyDark, applyLight } from '../state/actions'
import { CAL, VIDEO, hm, who } from '../meetings/Calendar'
import { Transcript, stitch } from '../panes/ChatPane'
import { call, errText, isWin, slash } from '../api'
import { noAutocorrect } from '../ui'
import { AGENT_NAME, QUICK, MEETING_LANGS, type CalEvent, type Meeting, type MeetingBrief, type MeetingLang, type ModelChoice } from '../../shared/types'
import { dateLocale, getLang, t } from '../../shared/i18n'
import '../styles/quick.css'

/**
 * The quick bar's page (main/quick.ts opens the app's page as #quick in a floating panel). With no project, a question is
 * answered right here, in a chat that also lists under Quick in the app's Sessions. Pointed at a project or a running
 * session, what's typed and attached goes there and the app comes to the front on it. While a meeting records, it's the
 * meeting's: how long, who's talking, Stop, and questions about what was said, on the bar's model at its lowest effort.
 */

const G = ({ children }: { children: ReactNode }) => <svg className="g" viewBox="0 0 24 24" aria-hidden>{children}</svg>
const X = <G><path d="M6 6l12 12M18 6 6 18" /></G>
const CHEV = <G><path d="m6 9 6 6 6-6" /></G>
const UP = <G><path d="M12 19V5M5 12l7-7 7 7" /></G>
const CLIP = <G><path d="m21 11-8.6 8.6a5 5 0 0 1-7-7l8.5-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9" /></G>
const LOOSE = <G><circle cx="12" cy="12" r="8" strokeDasharray="3 3" /></G>
const FOLDER = <G><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></G>
const FILE = <G><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></G>
const OUT = <G><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></G>
const PLUS = <G><path d="M12 5v14M5 12h14" /></G>
const PAUSE = <G><path d="M9 6v12M15 6v12" /></G>
const PLAY = <G><path d="m8 5 11 7-11 7z" /></G>
const STOP = <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>

const CHAT_KEY = 'tg.quickChat'
const MAX_DROP = 50 * 1024 * 1024

const stored = <T,>(k: string): T | null => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null')
  } catch {
    return null
  }
}

/** Something attached, kept as bytes until it's sent: where it's saved depends on where it goes. */
type Att = { key: string; name: string; blob: Blob; img: boolean; path?: string; url?: string }
const IMG = /^image\/(png|jpeg|gif|webp)$/
const toAtt = (b: Blob, name: string, path?: string): Att => {
  const img = IMG.test(b.type)
  return { key: Math.random().toString(36).slice(2), name, blob: b, img, path: path || undefined, url: img ? URL.createObjectURL(b) : undefined }
}
const fromFiles = (files: File[]) => Promise.all(files.map(async (f) => toAtt(f, f.name, slash(await window.tg.pathOf(f)))))

/** Into the project they go to: images as its pastes, files by their path in it (copied in from outside it). */
async function upload(pid: string, atts: Att[]) {
  const root = get().projects.find((p) => p.id === pid)?.path
  const images: string[] = []
  const paths: string[] = []
  for (const a of atts) {
    const bytes = async () => new Uint8Array(await a.blob.arrayBuffer())
    if (a.img) images.push(await call('chats:image', pid, await bytes(), a.blob.type.slice(6)))
    else if (a.path && root && a.path.startsWith(slash(root) + '/')) paths.push(a.path.slice(slash(root).length + 1))
    else if (a.blob.size > MAX_DROP) throw new Error(t('{name} is over 50 MB; copy it into the project instead.', { name: a.name }))
    else paths.push(await call('chats:file', pid, a.name, await bytes()))
  }
  return { images, text: paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' ') }
}

/** The page's height as its content would have it (the conversation scrolls past what the window allows): main sizes the window to it. */
function useFit(ref: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const el = ref.current!
    let last = 0
    const fit = () => {
      let h = 0
      for (const c of el.children as HTMLCollectionOf<HTMLElement>) if (!c.matches('.qx, .qdrop')) h += c.matches('.tui') ? c.scrollHeight : c.offsetHeight
      h = Math.ceil(h)
      if (h !== last) void call('quick:size', (last = h))
    }
    const ro = new ResizeObserver(fit)
    const watch = () => [...el.children].forEach((c) => ro.observe(c))
    const mo = new MutationObserver(() => (watch(), fit()))
    watch()
    mo.observe(el, { childList: true, subtree: true, characterData: true })
    fit()
    return () => (ro.disconnect(), mo.disconnect())
  }, [ref])
}

/** Esc closes the bar, or the open menu first. */
const hide = () => void call('quick:hide')

export function QuickBar() {
  const ready = useApp((s) => s.ready)
  const meeting = useApp((s) => s.meetLive)
  const nudge = useApp((s) => s.calNudge)
  useApp((s) => s.accounts) // the model below is read once they're in
  // the model picked in the app, at its lowest effort; one picked here lasts until the bar is opened again
  const [picked, pick] = useState<ModelChoice | null>(null)
  useEffect(() => window.tg.on((ch) => ch === 'quick:shown' && pick(null)), [])
  const base = defaultModel()
  const model = picked ?? (base && lowest(base))
  const [atts, setAtts] = useState<Att[]>([])
  // both ⌘ while the bar is open: the shot lands here
  useEffect(() => window.tg.on((ch, p) => {
    if (ch !== 'snap') return
    if (p.hint) set({ toast: p.hint })
    let i = 0
    void stitch(p.tiles, p.vh, async (b) => setAtts((x) => [...x, toAtt(b, `screen-${++i}.png`)]))
  }), [])
  // both ⌘ while recording: the shot went into the meeting instead
  useEffect(() => window.tg.on((ch, p) => void (ch === 'meeting:snapshot' && p.manual && set({ toast: t('Snapshot saved to the meeting') }))), [])
  if (!ready) return null
  if (nudge && !meeting) return <Nudge ev={nudge} /> // recording needs no model
  if (!model) return <Note text={t('Add an agent account first: open the model picker in any chat.')} />
  return meeting
    ? <MeetingBar model={model} pick={pick} />
    : <AskBar model={model} pick={pick} atts={atts} setAtts={setAtts} />
}

function Note({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useFit(ref)
  return <div className="qb" ref={ref}><p className="qnote">{text}</p><button className="qx" onClick={hide} title={t('Close')} aria-label={t('Close')}>{X}</button></div>
}

/* ---------- with no meeting: ask here, or send to a project or a session ---------- */

type Target = { kind: 'none' } | { kind: 'project'; pid: string; name: string } | { kind: 'session'; pid: string; chatId: string; name: string; project: string }
type Running = { pid: string; project: string; chatId: string; title: string; busy: boolean; at: number }

/** Sessions open in the projects (not done, talked in), newest first: what the bar can send into. */
async function running(): Promise<Running[]> {
  const out: Running[] = []
  for (const p of get().projects) {
    const w = parseWs(await call('ws:get', p.id).catch(() => null))
    for (const s of w?.sessions ?? []) {
      const chatId = !s.done && s.panes.map((sid) => w!.panes[sid]?.chatId).find(Boolean)
      if (!chatId) continue
      await loadChat(chatId)
      const c = get().chats[chatId]
      if (c?.entries.some((e) => e.t === 'user')) out.push({ pid: p.id, project: p.name, chatId, title: c.meta.title, busy: c.busy, at: c.entries.at(-1)?.ts ?? 0 })
    }
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 8)
}

function AskBar({ model, pick, atts, setAtts }: { model: ModelChoice; pick: (m: ModelChoice) => void; atts: Att[]; setAtts: (f: (a: Att[]) => Att[]) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const ta = useRef<HTMLTextAreaElement>(null)
  useFit(ref)
  const [text, setText] = useState('')
  const [target, setTarget] = useState<Target>({ kind: 'none' })
  const [menu, setMenu] = useState<'where' | 'model' | 'lang' | null>(null)
  const [sessions, setSessions] = useState<Running[] | null>(null)
  const [dragging, setDragging] = useState(false)
  const [sending, setSending] = useState(false)
  const [chatId, setChatId] = useState<string | null>(() => localStorage.getItem(CHAT_KEY))
  const chat = useApp((s) => (chatId ? s.chats[chatId] : undefined))
  const projects = useApp((s) => s.projects)
  const toast = useApp((s) => s.toast)
  const sessModel = useApp((s) => (target.kind === 'session' ? s.chats[target.chatId]?.meta.model : undefined))
  const shownModel = sessModel ?? model
  const fresh = () => {
    setChatId(null)
    localStorage.removeItem(CHAT_KEY)
  }
  // the quick chat this bar was in; gone (deleted) means a fresh one
  useEffect(() => {
    if (chatId) void loadChat(chatId).then(() => !get().chats[chatId] && fresh())
  }, [chatId])
  useEffect(() => {
    const focus = () => ta.current?.focus()
    focus()
    addEventListener('focus', focus)
    const off = window.tg.on((ch) => ch === 'quick:shown' && focus())
    return () => (removeEventListener('focus', focus), off())
  }, [])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return menu ? setMenu(null) : hide()
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [menu])
  // files dragged onto any part of the bar
  useEffect(() => {
    const has = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
    const over = (e: DragEvent) => has(e) && (e.preventDefault(), setDragging(true))
    const leave = (e: DragEvent) => !e.relatedTarget && setDragging(false)
    const drop = (e: DragEvent) => {
      if (!has(e)) return
      e.preventDefault()
      setDragging(false)
      void fromFiles([...e.dataTransfer!.files]).then((a) => setAtts((x) => [...x, ...a]))
      ta.current?.focus()
    }
    addEventListener('dragover', over)
    addEventListener('dragleave', leave)
    addEventListener('drop', drop)
    return () => (removeEventListener('dragover', over), removeEventListener('dragleave', leave), removeEventListener('drop', drop))
  }, [setAtts])

  const openWhere = () => {
    if (menu === 'where') return setMenu(null)
    setMenu('where')
    void call('projects:list').then((projects) => set({ projects })).then(running).then(setSessions)
  }
  const talked = target.kind === 'none' && !!chat?.entries.some((e) => e.t === 'user')
  const busy = target.kind === 'none' && !!chat?.busy

  const submit = async () => {
    if ((!text.trim() && !atts.length) || sending) return
    const pid = target.kind === 'none' ? QUICK : target.pid
    setSending(true)
    try {
      const up = await upload(pid, atts)
      const body = [text.trim(), up.text].filter(Boolean).join(' ')
      if (target.kind === 'none') {
        let id = chatId && get().chats[chatId] ? chatId : null
        if (!id) {
          const meta = await call('chats:create', QUICK, model, 'auto')
          set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
          localStorage.setItem(CHAT_KEY, (id = meta.id))
          setChatId(id)
        }
        const c = get().chats[id]
        if (c?.busy) void steer(id, body, up.images)
        else {
          const m = c?.meta.model
          if (m && (m.accountId !== model.accountId || m.model !== model.model || m.effort !== model.effort)) await call('chats:model', id, model)
          send(id, body, up.images)
        }
      } else {
        await call('quick:send', target.kind === 'session' ? { pid, chatId: target.chatId, text: body, images: up.images } : { pid, text: body, images: up.images, model })
      }
      setText('')
      atts.forEach((a) => a.url && URL.revokeObjectURL(a.url))
      setAtts(() => [])
    } catch (err) {
      set({ toast: errText(err) })
    } finally {
      setSending(false)
    }
  }
  const where = target.kind === 'none'
    ? <>{LOOSE}{t('No project')}</>
    : target.kind === 'project'
      ? <>{FOLDER}<b>{target.name}</b>· {t('new session')}</>
      : <><span className="led" /><b>{shown(target.name)}</b>· {target.project}</>

  return (
    <div className={`qb${talked ? ' talk' : ''}`} ref={ref}>
      {talked && (
        <header className="qh">
          <span className="qmk">{acctIcon(chat!.meta.model.accountId)}</span>
          <b className="grip" data-tauri-drag-region>{shown(chat!.meta.title)}</b>
          <button className="qlink" onClick={() => call('quick:app', 'chat', chatId!)}>{OUT}{t('Open in app')}</button>
          <span className="qsp" />
        </header>
      )}
      {talked && <Transcript pid={QUICK} chatId={chatId!} entries={chat!.entries} busy={chat!.busy} model={chat!.meta.model} />}
      {menu === 'where' && (
        <div className="qmenu">
          <button className={`qmr${target.kind === 'none' ? ' on' : ''}`} onClick={() => (setTarget({ kind: 'none' }), setMenu(null))}>{LOOSE}<span className="t">{t('No project')}<em>{t('answers here')}</em></span></button>
          <div className="qmh">{t('Running sessions')}</div>
          {sessions === null ? <p className="qmn">{t('Loading…')}</p> : !sessions.length ? <p className="qmn">{t('None open right now.')}</p> : sessions.map((s) => (
            <button key={s.chatId} className={`qmr${target.kind === 'session' && target.chatId === s.chatId ? ' on' : ''}`}
              onClick={() => (setTarget({ kind: 'session', pid: s.pid, chatId: s.chatId, name: s.title, project: s.project }), setMenu(null))}>
              <span className={`led on${s.busy ? ' pulse' : ''}`} style={{ ['--sc' as any]: `var(${s.busy ? '--claude' : '--ok'})` }} />
              <span className="t">{shown(s.title)}<em>{s.project}</em></span>
            </button>
          ))}
          <div className="qmh">{t('New session in')}</div>
          {projects.map((p) => (
            <button key={p.id} className={`qmr${target.kind === 'project' && target.pid === p.id ? ' on' : ''}`} onClick={() => (setTarget({ kind: 'project', pid: p.id, name: p.name }), setMenu(null))}>
              <span className="sw" style={{ background: `var(${p.color})` }} /><span className="t">{p.name}</span>
            </button>
          ))}
        </div>
      )}
      {menu === 'model' && <ModelMenu value={model} onPick={(m) => (pick(m), setMenu(null))} />}
      {menu === 'lang' && <LangMenu value={meetLang()} onPick={(k) => (setMenu(null), void quickMeet(k))} />}
      {toast && <p className="qnote">{toast}</p>}
      {atts.length > 0 && (
        <div className="qthumbs">
          {atts.map((a) => (
            <span key={a.key} className="qth">
              {a.url ? <img src={a.url} alt="" /> : <span className="fi">{FILE}</span>}
              <span className="nm">{a.name}</span>
              <button className="x" aria-label={t('Remove')} onClick={() => setAtts((x) => x.filter((y) => y !== a))}>{X}</button>
            </span>
          ))}
        </div>
      )}
      <textarea {...noAutocorrect} ref={ta} rows={1} value={text} placeholder={talked ? t('Reply…') : target.kind === 'none' ? t('Ask a quick question, or drop files…') : t('What should it do with this?')}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          if (!e.clipboardData.files.length) return
          e.preventDefault()
          void fromFiles([...e.clipboardData.files]).then((a) => setAtts((x) => [...x, ...a]))
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) (e.preventDefault(), void submit())
        }} />
      <div className="qtools">
        <label className="qib" title={t('Attach files')}>
          {CLIP}
          <input type="file" multiple hidden onChange={(e) => (void fromFiles([...(e.target.files ?? [])]).then((a) => setAtts((x) => [...x, ...a])), (e.target.value = ''))} />
        </label>
        <span className="sep" />
        <button className={`qchip where${menu === 'where' ? ' on' : ''}`} onClick={openWhere}>{where}{CHEV}</button>
        <button className={`qchip record${menu === 'lang' ? ' on' : ''}`} title={t('Records now; sort it out later in Meetings')} onClick={() => setMenu(menu === 'lang' ? null : 'lang')}><span className="recdot" />{t('Record meeting')}</button>
        <span className="grow grip" />
        <button className={`qchip${menu === 'model' ? ' on' : ''}`} onClick={() => setMenu(menu === 'model' ? null : 'model')} disabled={target.kind === 'session'}
          title={target.kind === 'session' ? t('A running session keeps its own model') : undefined}>
          <span className="qmk">{acctIcon(shownModel.accountId)}</span>{modelLabel(shownModel)} · {effortLabel(shownModel.effort).toLowerCase()}{target.kind !== 'session' && CHEV}
        </button>
        {busy
          ? <button className="qsend" title={t('Stop')} aria-label={t('Stop')} onClick={() => call('chats:interrupt', chatId!)}>{STOP}</button>
          : <button className={`qsend${text.trim() || atts.length ? '' : ' off'}`} aria-label={t('Send')} onClick={submit} disabled={sending}>{UP}</button>}
      </div>
      <Perms />
      <button className="qx" onClick={hide} title={isWin ? t('Close') : t('Close (or double-tap left ⌘)')} aria-label={t('Close')}>{X}</button>
      {dragging && <div className="qdrop">{PLUS}{t('Drop to attach')}</div>}
    </div>
  )
}

/** Under the bar while macOS keeps agents (they run as the app) off the screen, or meetings off the mic. */
function Perms() {
  const [p, setP] = useState<{ screen: string; mic: string } | null>(null)
  const [later, setLater] = useState(false)
  useEffect(() => {
    const read = () => void call('perms:get').then(setP)
    read()
    addEventListener('focus', read) // back from System Settings
    const off = window.tg.on((ch) => ch === 'quick:shown' && read())
    return () => (removeEventListener('focus', read), off())
  }, [])
  if (!p || later) return null
  const screen = p.screen !== 'granted'
  const mic = p.mic === 'denied' || p.mic === 'restricted' // never asked: the first meeting asks
  if (!screen && !mic) return null
  return (
    <div className="qperm">
      <span className="grow">
        <b>{screen && mic ? t('Agents can’t see your screen, and meetings can’t hear you') : screen ? t('Agents can’t see your screen') : t('Meetings can’t hear you')}</b>
        <small>{screen ? t('Turn it on in System Settings › Privacy & Security, then reopen the app.') : t('Turn it on in System Settings › Privacy & Security.')}</small>
      </span>
      {screen && <button onClick={() => call('perms:ask', 'screen')}>{t('Turn on screenshots')}</button>}
      {mic && <button onClick={() => call('perms:ask', 'mic')}>{t('Turn on the microphone')}</button>}
      <button className="q" onClick={() => setLater(true)}>{t('Not now')}</button>
    </div>
  )
}

const LANG_KEY = 'tg.meetLang'
/** The language last picked for a meeting, here or in Meetings. */
const meetLang = () => stored<MeetingLang>(LANG_KEY) ?? (getLang() === 'pt-BR' ? 'pt-BR' : 'en-US')
const keepLang = (l: MeetingLang) => localStorage.setItem(LANG_KEY, JSON.stringify(l))

/** The languages a meeting is transcribed in; picking one starts recording, or switches the one recording. */
function LangMenu({ value, onPick }: { value?: MeetingLang; onPick: (l: MeetingLang) => void }) {
  return (
    <div className="qmenu">
      <div className="qmh">{t('Language')}</div>
      {(Object.keys(MEETING_LANGS) as MeetingLang[]).map((k) => (
        <button key={k} className={`qmr${value === k ? ' on' : ''}`} onClick={() => (keepLang(k), onPick(k))}><span className="t">{MEETING_LANGS[k]}</span></button>
      ))}
    </div>
  )
}

/** Untitled, in the picked language and on the mic last used for a meeting; named by its summary, sorted out in Meetings. */
async function quickMeet(lang: MeetingLang) {
  const mic = stored<string>('tg.meetMic')
  const ok = mic && (await call('meetings:mics')).list.some((m) => m.uid === mic) ? mic : undefined
  await startMeeting('', lang, ok)
}

/** Each account's models, then the picked one's effort. */
function ModelMenu({ value, onPick, fixed }: { value: ModelChoice; onPick: (m: ModelChoice) => void; fixed?: string }) {
  const accounts = useApp((s) => s.accounts)
  const efforts = effortsOf(value)
  return (
    <div className="qmenu">
      {accounts.map((a) => (
        <div key={a.account.id}>
          <div className="qmh">{AGENT_NAME[a.account.provider]} · {a.account.label}</div>
          {shownModels(a, value.accountId === a.account.id ? value.model : undefined).map((m) => {
            const on = value.accountId === a.account.id && value.model === m.id
            const effort = m.efforts.includes(value.effort) ? value.effort : m.efforts.includes('high') ? 'high' : m.efforts[0] ?? 'medium'
            return (
              <button key={m.id} className={`qmr${on ? ' on' : ''}`} onClick={() => onPick({ accountId: a.account.id, model: m.id, effort })}>
                <span className="qmk">{acctIcon(a.account.id)}</span><span className="t">{m.label}</span>
              </button>
            )
          })}
        </div>
      ))}
      {fixed ? <p className="qmn">{fixed}</p> : efforts.length > 1 && (
        <div className="qeff" role="radiogroup" aria-label={t('Effort')}>
          {efforts.map((e) => <button key={e} role="radio" aria-checked={value.effort === e} onClick={() => onPick({ ...value, effort: e })}>{effortLabel(e)}</button>)}
        </div>
      )}
    </div>
  )
}

/* ---------- while a meeting records ---------- */

const SAID = /^\*\*([^*]+)\*\* \[[\d:]+\]: ([\s\S]*)$/ // Me, Them; in person, Room
const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0')
  return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`
}

function MeetingBar({ model, pick }: { model: ModelChoice; pick: (m: ModelChoice) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const ta = useRef<HTMLTextAreaElement>(null)
  useFit(ref)
  const live = useApp((s) => s.meetLive)!
  const level = useApp((s) => s.meetLevel)
  const toast = useApp((s) => s.toast)
  const [meta, setMeta] = useState<Meeting | null>(null)
  const [chatId, setChatId] = useState<string | null>(null)
  const chat = useApp((s) => (chatId ? s.chats[chatId] : undefined))
  const [text, setText] = useState('')
  const [menu, setMenu] = useState<'model' | 'lang' | null>(null)
  const [lang, setLang] = useState<MeetingLang | null>(null) // switched here; else the meeting's
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(i)
  }, [])
  useEffect(() => {
    void call('meetings:get', live.id).then((d) => {
      setMeta(d.meta)
      const id = d.meta.chatIds.live
      if (id) void loadChat(id).then(() => setChatId(id))
    }).catch(() => {})
  }, [live.id])
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (menu ? setMenu(null) : hide())
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [menu])
  useEffect(() => {
    const focus = () => ta.current?.focus()
    addEventListener('focus', focus)
    return () => removeEventListener('focus', focus)
  }, [])

  const ask = async () => {
    const q = text.trim()
    if (!q) return
    setText('')
    try {
      let id = chatId
      if (!id) {
        id = await call('meetings:chat', live.id, lowest(model), 'live')
        await loadChat(id)
        setChatId(id)
      }
      if (get().chats[id]?.busy) void steer(id, q, [])
      else send(id, q)
    } catch (err) {
      set({ toast: errText(err) })
    }
  }
  const choose = (m: ModelChoice) => {
    pick(m)
    setMenu(null)
    if (chatId) void call('chats:model', chatId, lowest(m))
  }
  const last = live.lines.at(-1)?.trim().match(SAID)
  const said = live.vol.them ? [t('Them'), live.vol.them] : live.vol.me ? [t('Me'), live.vol.me] : last ? [last[1] === 'Me' ? t('Me') : last[1] === 'Them' ? t('Them') : '', last[2]] : null
  const status = live.status === 'starting' ? t('Starting…') : live.status === 'installing' ? t('Getting the speech model ready…') : live.status === 'stopping' ? t('Saving the transcript…') : live.status === 'paused' ? t('Paused. Resume picks it up.') : live.warn
  const bar = (v: number) => ({ height: `${Math.round(3 + Math.min(1, Math.sqrt(v)) * 11)}px` })
  const q = lowest(chat?.meta.model ?? model)
  const talked = !!chat?.entries.some((e) => e.t === 'user')

  return (
    <div className="qb meet" ref={ref}>
      <header className="qh">
        <span className={`qrec${live.status === 'recording' ? ' on' : ''}`} />
        <b className="grip" data-tauri-drag-region>{shown(meta?.title ?? 'Untitled meeting')}</b>
        <span className="qtime">{meta ? clock(now - meta.startedAt) : ''}</span>
        <span className="lv" title={t('Me · both · Them')}><i style={bar(level.me)} /><i style={bar(Math.max(level.me, level.them))} /><i style={bar(level.them)} /></span>
        <button className="qib" title={t('Open the meeting in the app')} aria-label={t('Open the meeting in the app')} onClick={() => call('quick:app', 'meeting', live.id)}>{OUT}</button>
        <span className="qsp" />
      </header>
      {(status || said) && <p className="qsaid">{status ?? <><b>{said![0]}</b> {said![1]}</>}</p>}
      {talked && <Transcript pid={QUICK} chatId={chatId!} entries={chat!.entries} busy={chat!.busy} model={chat!.meta.model} />}
      {menu === 'model' && <ModelMenu value={model} onPick={choose} fixed={t('Questions about a meeting use the lowest effort, so answers come fast.')} />}
      {menu === 'lang' && <LangMenu value={lang ?? live.lang ?? meta?.lang} onPick={(k) => (setLang(k), setMenu(null), void call('meetings:lang', k))} />}
      {toast && <p className="qnote">{toast}</p>}
      <textarea {...noAutocorrect} ref={ta} rows={1} value={text} placeholder={t('Ask about this meeting…')} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), void ask())} />
      <div className="qtools">
        <button className="qstop" onClick={() => call('meetings:stop')} disabled={live.status === 'stopping'}>{STOP}{t('Stop recording')}</button>
        {(live.status === 'recording' || live.status === 'paused') && (
          <button className="qchip" onClick={() => call('meetings:pause', live.status === 'recording')}>
            {live.status === 'paused' ? <>{PLAY}{t('Resume')}</> : <>{PAUSE}{t('Pause')}</>}
          </button>
        )}
        {meta && (
          <button className={`qchip${menu === 'lang' ? ' on' : ''}`} title={t('Language')} onClick={() => setMenu(menu === 'lang' ? null : 'lang')} disabled={live.status === 'stopping'}>
            {MEETING_LANGS[lang ?? meta.lang]}{CHEV}
          </button>
        )}
        <span className="grow grip" />
        <button className={`qchip fit${menu === 'model' ? ' on' : ''}`} onClick={() => setMenu(menu === 'model' ? null : 'model')}>
          <span className="qmk">{acctIcon(q.accountId)}</span><span>{modelLabel(q)}</span>{CHEV}
        </button>
        {chat?.busy
          ? <button className="qsend" title={t('Stop')} aria-label={t('Stop')} onClick={() => call('chats:interrupt', chatId!)}>{STOP}</button>
          : <button className={`qsend${text.trim() ? '' : ' off'}`} aria-label={t('Send')} onClick={ask}>{UP}</button>}
      </div>
      <button className="qx" onClick={hide} title={isWin ? t('Hide (keeps recording)') : t('Hide (keeps recording; double-tap left ⌘ to bring it back)')} aria-label={t('Hide')}>{X}</button>
    </div>
  )
}

/* ---------- a calendar meeting starting: record it? ---------- */

/** Main shows the bar in the screen's corner 5 minutes before a meeting with a call link, with what was left open last time; nothing records without a click. */
function Nudge({ ev }: { ev: CalEvent }) {
  const ref = useRef<HTMLDivElement>(null)
  useFit(ref)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(i)
  }, [])
  const left = ev.start - now
  const no = () => void call('cal:dismiss')
  // what was still open after the last meeting with these people (or this label, or this same recurring one)
  const [brief, setBrief] = useState<MeetingBrief | null>(null)
  useEffect(() => void call('meetings:brief', ev.key).then(setBrief).catch(() => {}), [ev.key])
  return (
    <div className="qb" ref={ref}>
      <div className="qnudge">
        <div className="qnh grip">{CAL}<span>{left > 0 ? t('Starts in {time}', { time: clock(left) }) : t('Started {time} ago', { time: clock(-left) })} · {hm(ev.start)} – {hm(ev.end)}</span></div>
        <div className="qnt"><b>{ev.title}</b>{ev.label && <span className="qlabel">{shown(ev.label)}</span>}</div>
        {!!ev.attendees.length && <p className="qnp">{who(ev)}</p>}
        {brief && (
          <div className="qbrief">
            <div className="qbh">
              <b>{brief.known ? t('Still open · {n}', { n: brief.items.length }) : t('From last time · {n}', { n: brief.items.length })}</b>
              <button title={t('Open the meeting in the app')} onClick={() => call('quick:app', 'meeting', brief.id)}>
                {brief.title}, {new Date(brief.startedAt).toLocaleDateString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short' })}
              </button>
            </div>
            {brief.items.slice(0, 3).map((i, n) => (
              <div key={n} className="qoi"><i /><span>{i.text}{(i.owner || i.due) && <small> · {[i.owner, i.due && (/^\d{4}-\d\d-\d\d$/.test(i.due) ? new Date(`${i.due}T12:00`).toLocaleDateString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short' }) : i.due)].filter(Boolean).join(', ')}</small>}</span></div>
            ))}
            {brief.items.length > 3 && <small className="qbmore">{t('{n} more', { n: brief.items.length - 3 })}</small>}
          </div>
        )}
        <div className="qna">
          {ev.meetUrl && <button className="qjoin" onClick={() => void recordEvent(ev, true)}>{VIDEO}{t('Join & record')}</button>}
          <button className="qchip on" onClick={() => void recordEvent(ev)}><span className="recdot" />{t('Record')}</button>
          <span className="grow" />
          <button className="qchip" onClick={no}>{t('Not this one')}</button>
        </div>
      </div>
      <button className="qx" onClick={no} title={t('Close')} aria-label={t('Close')}>{X}</button>
    </div>
  )
}

/* ---------- boot: the parts of the app's state the bar shows ---------- */

// what the bar listens to; the rest (reveals, workflows, sync…) is the app window's
const EVENTS = new Set(['chat:entry', 'chat:workflow', 'chat:meta', 'chat:busy', 'chat:reload', 'chat:error', 'accounts:changed', 'limits', 'meeting:state', 'meeting:level', 'meeting:warn', 'meeting:segment', 'cal:nudge'])

async function look() {
  const prefs = await call('prefs:get')
  applyTheme(prefs.theme)
  applyDark(prefs.darkTheme)
  applyLight(prefs.lightTheme)
}

export async function bootQuick() {
  document.documentElement.classList.add('quick')
  const [accounts, projects, live, , calNudge] = await Promise.all([call('accounts:list'), call('projects:list'), call('meetings:current'), look(), call('cal:nudged')])
  if (live) set({ meetLive: { ...live, vol: { me: '', them: '' }, lines: [] } })
  set({ calNudge })
  set({ accounts, projects, ready: true })
  window.tg.on((ch, p) => {
    if (EVENTS.has(ch)) onEvent(ch, p)
    if (ch === 'quick:shown') void look() // the theme may have changed in the app meanwhile
  })
  // a toast here sits in the bar until the next one
  useApp.subscribe((s, prev) => {
    if (s.toast && s.toast !== prev.toast) setTimeout(() => get().toast === s.toast && set({ toast: null }), 4000)
  })
}
