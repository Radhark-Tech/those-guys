import { hot, setBindings } from '../shortcuts'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useApp, get, set, acctIcon, modelLabel, effortLabel, defaultModel, shown, effortsOf, lowest, shownModels } from '../state/store'
import { MicToggle } from '../meetings/MicToggle'
import { hydrateMeeting, onEvent, loadChat, send, steer, recordEvent, applyTheme, applyDark, applyLight } from '../state/actions'
import { CAL, VIDEO, hm, who } from '../meetings/Calendar'
import { useQuestionDrafts } from '../AsyncQuestion'
import { Transcript } from '../panes/ChatPane'
import { call, errText } from '../api'
import { noAutocorrect } from '../ui'
import { AGENT_NAME, QUICK, MEETING_LANGS, type CalEvent, type Meeting, type MeetingBrief, type MeetingLang, type MeetingState, type ModelChoice } from '../../shared/types'
import { dateLocale, t } from '../../shared/i18n'
import '../styles/quick.css'

/**
 * The meeting bar's page (main/quick.ts opens the app's page as #quick in a floating panel). It shows only for meetings:
 * a calendar meeting about to start (record it?), and one recording: how long, who's talking, Stop, and questions about
 * what was said, on the app's model at its lowest effort.
 */

const G = ({ children }: { children: ReactNode }) => <svg className="g" viewBox="0 0 24 24" aria-hidden>{children}</svg>
const X = <G><path d="M6 6l12 12M18 6 6 18" /></G>
const CHEV = <G><path d="m6 9 6 6 6-6" /></G>
const UP = <G><path d="M12 19V5M5 12l7-7 7 7" /></G>
const OUT = <G><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></G>
const PAUSE = <G><path d="M9 6v12M15 6v12" /></G>
const PLAY = <G><path d="m8 5 11 7-11 7z" /></G>
const CHECK = <G><path d="M5 12.5l4.5 4.5L19 7.5" /></G>
const STOP = <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>

/** Room around the pill or card for its shadow: the window is see-through, the page draws both. */
const PAD = 14
/**
 * The page's size as its content would have it: main sizes the window to it, anchored at the bottom right. A card's height
 * is its content's (the conversation scrolls past what the window allows); a pill (`row`) is as wide as what it says.
 */
function useFit(ref: RefObject<HTMLDivElement | null>, row = false) {
  useEffect(() => {
    const el = ref.current!
    let last = ''
    const fit = () => {
      // a card: all of it, margins too, plus what its conversation is scrolling for want of room
      const tui = row ? null : el.querySelector<HTMLElement>(':scope > .tui')
      const h = row ? el.offsetHeight : el.scrollHeight + (tui ? tui.scrollHeight - tui.clientHeight : 0)
      const size = [Math.ceil(h) + 2 * PAD, Math.ceil(el.offsetWidth) + 2 * PAD]
      if (size.join() !== last) void call('quick:size', size[0], size[1]), (last = size.join())
    }
    const ro = new ResizeObserver(fit)
    const watch = () => [el, ...el.children].forEach((c) => ro.observe(c))
    const mo = new MutationObserver(() => (watch(), fit()))
    watch()
    mo.observe(el, { childList: true, subtree: true, characterData: true })
    fit()
    return () => (ro.disconnect(), mo.disconnect())
  }, [ref, row])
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
  // stopped: "saved" for as long as main keeps the bar up; a new recording or the nudge takes its place
  const [done, setDone] = useState<Done | null>(null)
  const mic = useRef<string | undefined>(undefined) // the one it recorded on: Resume goes on with it
  useEffect(() => { if (meeting) mic.current = meeting.mic || undefined }, [meeting?.id, meeting?.mic])
  useEffect(() => window.tg.on((ch, p) => {
    if (ch !== 'meeting:state') return
    const s = p as MeetingState
    if (s.mic !== undefined) mic.current = s.mic || undefined
    if (s.status === 'stopped') {
      setDone({ id: s.id, why: s.why, meta: null, mic: mic.current })
      void call('meetings:get', s.id).then((d) => setDone((x) => (x?.id === s.id ? { ...x, meta: d.meta } : x))).catch(() => {})
    } else if (s.status !== 'error') setDone(null)
  }), [])
  if (!ready) return null
  if (nudge && !meeting) return <Nudge ev={nudge} /> // recording needs no model
  if (!meeting) return done ? <Saved done={done} /> : null // the bar is only a meeting's
  return <MeetingBar key={meeting.id} model={model} pick={pick} />
}

const LANG_KEY = 'tg.meetLang'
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

/* ---------- while a meeting records: a pill that opens up ---------- */

const SAID = /^\*\*([^*]+)\*\* \[[\d:]+\]: ([\s\S]*)$/ // Me, Them; in person, Room
const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0')
  return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`
}
const speaker = (w: string) => (w === 'Me' ? t('Me') : w === 'Them' ? t('Them') : w)
const OPEN_KEY = 'tg.meetBarOpen'

/** The stop button: a red square and Stop. */
const StopBtn = ({ disabled }: { disabled?: boolean }) => (
  <button className="qstop" onClick={() => call('meetings:stop')} disabled={disabled}><span className="sq" />{t('Stop')}</button>
)

/** Its levels: Me, both, Them. */
function Levels({ muted }: { muted: boolean }) {
  const level = useApp((s) => s.meetLevel)
  const bar = (v: number) => ({ height: `${Math.round(3 + Math.min(1, Math.sqrt(v)) * 11)}px` })
  return <span className="lv" title={muted ? t('System audio only') : t('Me · both · Them')}><i style={bar(level.me)} /><i style={bar(Math.max(level.me, level.them))} /><i style={bar(level.them)} /></span>
}

/** It stops by itself soon (the call ended, or no one spoke for 10 minutes), or it's gone quiet: what the pill says instead, and in the card on top. */
function Alert({ now }: { now: number }) {
  const live = useApp((s) => s.meetLive)!
  // Enter / Esc answer the countdown while the bar has the keyboard
  useEffect(() => {
    if (!live.ended) return
    const key = (e: KeyboardEvent) => {
      if ((e.key !== 'Enter' && e.key !== 'Escape') || (e.target as Element).closest?.('textarea, input, button')) return // a focused button answers for itself
      e.preventDefault()
      e.stopPropagation()
      call(e.key === 'Enter' ? 'meetings:stop' : 'meetings:keep')
    }
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [live.ended])
  if (live.ended) {
    const left = Math.max(0, Math.ceil((live.ended - now) / 1000))
    return (
      <div className="qalert" role="alertdialog">
        <span className="ring"><svg viewBox="0 0 36 36" aria-hidden><circle cx="18" cy="18" r="15" pathLength="100" /><circle cx="18" cy="18" r="15" pathLength="100" style={{ strokeDashoffset: 100 - (left / 30) * 100 }} /></svg><b>{left}</b></span>
        <span className="msg">{live.endWhy === 'quiet' ? t('Quiet for 10 min. Stop?') : t('Call ended?')}</span>
        <button className="qbtn" onClick={() => call('meetings:keep')}>{t('Keep')} <kbd>Esc</kbd></button>
        <button className="qbtn pri" onClick={() => call('meetings:stop')}>{t('Stop')} <kbd>↩</kbd></button>
      </div>
    )
  }
  if (!live.quiet) return null
  return (
    <div className="qalert warn">
      <span className="dot" />
      <span className="msg">{t('Quiet for 5 min · stops at {time}', { time: hm(live.quiet) })}</span>
      <button className="qbtn" onClick={() => call('meetings:keep')}>{t('Keep going')}</button>
      <StopBtn />
    </div>
  )
}

function MeetingBar({ model, pick }: { model: ModelChoice | null; pick: (m: ModelChoice) => void }) {
  const live = useApp((s) => s.meetLive)!
  const [open, setOpenState] = useState(() => localStorage.getItem(OPEN_KEY) === '1')
  const setOpen = (v: boolean) => (localStorage.setItem(OPEN_KEY, v ? '1' : ''), setOpenState(v))
  const [meta, setMeta] = useState<Meeting | null>(null)
  const liveChat = useState<string | null>(null)
  const draft = useState('') // the question being typed: here, so shrinking the card keeps it
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(i)
  }, [])
  useEffect(() => void call('meetings:get', live.id).then((d) => setMeta(d.meta)).catch(() => {}), [live.id])
  const alert = live.status === 'recording' && (live.ended || live.quiet)
  const status = live.status === 'starting' ? t('Starting…') : live.status === 'installing' ? t('Getting the speech model ready…') : live.status === 'stopping' ? t('Saving…') : null
  const time = meta ? clock(now - meta.startedAt) : ''
  return open
    ? <MeetingCard model={model} pick={pick} meta={meta} now={now} liveChat={liveChat} draft={draft} close={() => setOpen(false)} />
    : <Pill now={now} time={time} alert={!!alert} status={status} open={() => setOpen(true)} />
}

function Pill({ now, time, alert, status, open }: { now: number; time: string; alert: boolean; status: string | null; open: () => void }) {
  const live = useApp((s) => s.meetLive)!
  const ref = useRef<HTMLDivElement>(null)
  useFit(ref, true)
  // a press that moves drags the bar (the window moves, main keeps the spot); one that doesn't opens it
  const press = useRef<{ x: number; y: number } | null>(null)
  const dragged = useRef(false)
  return (
    <div className="qpill" ref={ref} title={t('Click to open, drag to move')}
      onPointerDown={(e) => { dragged.current = false; press.current = e.button === 0 && !(e.target as Element).closest('button') ? { x: e.screenX, y: e.screenY } : null }}
      onPointerMove={(e) => {
        const p = press.current
        if (!p || !(e.buttons & 1) || Math.hypot(e.screenX - p.x, e.screenY - p.y) < 4) return
        press.current = null
        dragged.current = true
        void getCurrentWindow().startDragging().catch(() => {})
      }}
      onPointerUp={() => (press.current = null)}
      onClick={(e) => !dragged.current && !(e.target as Element).closest('button') && open()}>
      <MicToggle live={live} />
      {live.micMuted && live.warn && <span className="qmic-warn" role="status" title={live.warn} aria-label={live.warn}>!</span>}
      {alert ? <Alert now={now} /> : live.status === 'paused' ? <>
        <span className="dot off" /><span className="msg">{t('Paused')} · {time}</span>
        <button className="qbtn" onClick={() => call('meetings:pause', false)}>{PLAY}{t('Resume')}</button>
        <StopBtn />
        <button className="qib" title={t('Hide the bar (it keeps recording)')} aria-label={t('Hide the bar')} onClick={hide}>{X}</button>
      </> : <>
        <span className={`dot${live.status === 'recording' ? '' : ' off'}`} />
        {status ? <span className="msg">{status}</span> : <><span className="time">{time}</span><Levels muted={!!live.micMuted && !live.room} /></>}
        {live.status === 'recording' && <button className="qib" title={t('Pause')} aria-label={t('Pause')} onClick={() => call('meetings:pause', true)}>{PAUSE}</button>}
        <StopBtn disabled={live.status === 'stopping'} />
        <button className="qib" title={t('Hide the bar (it keeps recording)')} aria-label={t('Hide the bar')} onClick={hide}>{X}</button>
      </>}
    </div>
  )
}

function MeetingCard({ model, pick, meta, now, liveChat: [chatId, setChatId], draft: [text, setText], close }: { model: ModelChoice | null; pick: (m: ModelChoice) => void; meta: Meeting | null; now: number; liveChat: [string | null, (id: string) => void]; draft: [string, React.Dispatch<React.SetStateAction<string>>]; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const ta = useRef<HTMLTextAreaElement>(null)
  useFit(ref)
  const live = useApp((s) => s.meetLive)!
  const toast = useApp((s) => s.toast)
  const chat = useApp((s) => (chatId ? s.chats[chatId] : undefined))
  useQuestionDrafts(chat?.entries, setText)
  const [menu, setMenu] = useState<'model' | 'lang' | null>(null)
  const [lang, setLang] = useState<MeetingLang | null>(null) // switched here; else the meeting's
  useEffect(() => {
    const id = model && meta?.chatIds.live
    if (id) void loadChat(id).then(() => setChatId(id))
  }, [meta?.id, !!model])
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && !live.ended && (menu ? setMenu(null) : close())
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [menu, live.ended])
  useEffect(() => ta.current?.focus(), [])

  const ask = async () => {
    const q = text.trim()
    if (!q || !model) return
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
  // the last two lines said; what's being said now in place of the older one
  const said: [string, string, boolean][] = live.lines.slice(-2).flatMap((l) => {
    const m = l.trim().match(SAID)
    return m ? [[speaker(m[1]), m[2], false] as [string, string, boolean]] : []
  })
  const partial = live.vol.them ? [t('Them'), live.vol.them] : live.vol.me ? [t('Me'), live.vol.me] : null
  if (partial) said.splice(0, Math.max(0, said.length - 1), [partial[0], partial[1], true])
  const status = live.status === 'starting' ? t('Starting…') : live.status === 'installing' ? t('Getting the speech model ready…') : live.status === 'stopping' ? t('Saving the transcript…') : live.status === 'paused' ? t('Paused. Resume picks it up.') : null
  const q = model && lowest(chat?.meta.model ?? model)
  const talked = !!chat?.entries.some((e) => e.t === 'user')
  const recording = live.status === 'recording'

  return (
    <div className="qb meet" ref={ref}>
      <header className="qh">
        <span className={`dot${recording ? '' : ' off'}`} />
        <b className="grip" data-tauri-drag-region>{shown(meta?.title || t('Untitled meeting'))}</b>
        <span className="time">{meta ? clock(now - meta.startedAt) : ''}</span>
        <button className="qib" title={t('Open the meeting in the app')} aria-label={t('Open the meeting in the app')} onClick={() => call('quick:app', 'meeting', live.id)}>{OUT}</button>
        <button className="qib" title={t('Shrink to the pill (Esc)')} aria-label={t('Shrink')} onClick={close}>{CHEV}</button>
      </header>
      {recording && (live.ended || live.quiet) && <div className="qstrip">{<Alert now={now} />}</div>}
      {(status || said.length > 0) && (
        <div className="qsaid">
          {status ? <p>{status}</p> : said.map(([w, s, now], i) => <p key={i} className={now || i === said.length - 1 ? 'now' : ''}><b>{w}</b>{s}</p>)}
        </div>
      )}
      {live.speechNotice && <p className="qnote" role="status">{live.speechNotice}</p>}
      {live.warn && <p className="qnote">{live.warn}</p>}
      {talked && <Transcript pid={QUICK} chatId={chatId!} entries={chat!.entries} busy={chat!.busy} model={chat!.meta.model} />}
      {model && menu === 'model' && <ModelMenu value={model} onPick={choose} fixed={t('Questions about a meeting use the lowest effort, so answers come fast.')} />}
      {menu === 'lang' && <LangMenu value={lang ?? live.lang ?? meta?.lang} onPick={(k) => (setLang(k), setMenu(null), void call('meetings:lang', k))} />}
      {toast && <p className="qnote">{toast}</p>}
      {q ? <div className="qask">
        <textarea {...noAutocorrect} ref={ta} rows={1} value={text} placeholder={t('Ask about this meeting…')} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => hot(e, 'send') && (e.preventDefault(), void ask())} />
        <button className={`qmodel${menu === 'model' ? ' on' : ''}`} onClick={() => setMenu(menu === 'model' ? null : 'model')}>{modelLabel(q)}{CHEV}</button>
        {chat?.busy
          ? <button className="qsend" title={t('Stop')} aria-label={t('Stop')} onClick={() => call('chats:interrupt', chatId!)}>{STOP}</button>
          : <button className={`qsend${text.trim() ? '' : ' off'}`} aria-label={t('Send')} onClick={ask}>{UP}</button>}
      </div> : <p className="qnote">{t('Add an agent account first: open the model picker in any chat.')}</p>}
      <div className="qtools">
        <MicToggle live={live} />
        {(recording || live.status === 'paused') && (
          <button className="qib" title={live.status === 'paused' ? t('Resume') : t('Pause')} aria-label={live.status === 'paused' ? t('Resume') : t('Pause')} onClick={() => call('meetings:pause', recording)}>
            {live.status === 'paused' ? PLAY : PAUSE}
          </button>
        )}
        {meta && <button className={`qlang${menu === 'lang' ? ' on' : ''}`} onClick={() => setMenu(menu === 'lang' ? null : 'lang')} disabled={live.status === 'stopping'}>{MEETING_LANGS[lang ?? meta.lang]}{CHEV}</button>}
        <span className="grow" />
        <StopBtn disabled={live.status === 'stopping'} />
      </div>
    </div>
  )
}

/* ---------- stopped: what happened, for a few seconds (main hides the bar after) ---------- */

type Done = { id: string; why?: 'call' | 'quiet'; meta: Meeting | null; mic?: string }

function Saved({ done }: { done: Done }) {
  const ref = useRef<HTMLDivElement>(null)
  useFit(ref, true)
  const m = done.meta
  const mins = m?.endedAt ? Math.max(1, Math.round((m.endedAt - m.startedAt) / 60_000)) : null
  const what = done.why === 'quiet' ? t('Stopped: no one spoke for 10 min') : done.why === 'call' ? t('Call ended · saved') : mins ? t('Saved · {n} min', { n: mins }) : t('Recording saved')
  return (
    <div className="qpill" ref={ref}>
      <span className="ok">{CHECK}</span><span className="msg strong">{what}</span>
      <button className="qbtn" onClick={() => void call('meetings:resume', done.id, done.mic).catch((x) => set({ toast: errText(x) }))}>{t('Resume')}</button>
      <button className="qbtn pri" onClick={() => call('quick:app', 'meeting', done.id)}>{t('Open')}</button>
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
          <button className="qbtn" onClick={() => void recordEvent(ev)}><span className="recdot" />{t('Record')}</button>
          <span className="grow" />
          <button className="qbtn ghost" onClick={no}>{t('Not this one')}</button>
        </div>
      </div>
      <button className="qx" onClick={no} title={t('Close')} aria-label={t('Close')}>{X}</button>
    </div>
  )
}

/* ---------- boot: the parts of the app's state the bar shows ---------- */

// what the bar listens to; the rest (reveals, workflows, sync…) is the app window's
const EVENTS = new Set(['chat:entry', 'chat:delta', 'chat:workflow', 'chat:meta', 'chat:busy', 'chat:reload', 'chat:error', 'accounts:changed', 'limits', 'meeting:state', 'meeting:level', 'meeting:warn', 'meeting:ended', 'meeting:quiet', 'meeting:segment', 'cal:nudge'])

async function look() {
  const prefs = await call('prefs:get')
  setBindings(prefs.shortcuts)
  applyTheme(prefs.theme)
  applyDark(prefs.darkTheme)
  applyLight(prefs.lightTheme)
}

export async function bootQuick() {
  document.documentElement.classList.add('quick')
  const offMeeting = window.tg.on((ch, p) => { if (ch.startsWith('meeting:')) onEvent(ch, p) })
  const [accounts, projects, , , calNudge] = await Promise.all([call('accounts:list'), call('projects:list'), hydrateMeeting(), look(), call('cal:nudged')])
  set({ accounts, projects, calNudge, ready: true })
  offMeeting()
  window.tg.on((ch, p) => {
    if (EVENTS.has(ch)) onEvent(ch, p)
    if (ch === 'quick:shown') void look() // the theme may have changed in the app meanwhile
  })
  // a toast here sits in the bar until the next one
  useApp.subscribe((s, prev) => {
    if (s.toast && s.toast !== prev.toast) setTimeout(() => get().toast === s.toast && set({ toast: null }), 4000)
  })
}
