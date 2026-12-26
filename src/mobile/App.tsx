// The phone page: Home (what needs you, what's working, today's meetings, open tasks), then Chats, Files, Meetings and
// Tasks; one chat at a time. Dense on purpose: a phone shows a lot at once.
import { goalLine } from '../../shared/goal'
import { remainingText, remainingImages } from './draft'
import { answerArgs, AsyncQuestion, useQuestionDrafts } from '../AsyncQuestion'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { ChatMeta, LogEntry, Meeting, ModelChoice, RateLimit, PermissionDecision, Provider, Question, StoredItem, Task } from '../../shared/types'
import { AGENT_NAME, DARK_THEMES, LIGHT_THEMES, QUICK, type Surfaces } from '../../shared/types'
import { computerLook, getSkin, setComputerLook, setSkin, type Look } from './skin'
import { PAIR, type LinkState } from './link'
import { ago, cached, canDictate, extOf, fetchBlob, imgUrl, isImage, keep, link, md, meetUrl, mimeOf, outUrl, size, upload, useBlobUrl, useDictation, useLive } from './data'
import { dateLocale, limitLabel, t } from '../../shared/i18n'
import logo from './logo.png'

type Project = { id: string; name: string; color: string }
type RemoteChat = { id: string; projectId: string; title: string; busy: boolean; needs: boolean; done: boolean; doing?: string; at: number }
type RemoteFile = { pid: string; name: string; ts: number; size: number }
type Tab = 'home' | 'chats' | 'files' | 'meetings' | 'tasks'
type ChatList = { projects: Project[]; chats: RemoteChat[]; me?: string; look?: Partial<Look> }
type RemoteAccount = { id: string; label: string; provider: Provider; models: { id: string; label: string; efforts: string[] }[] }
type Screen = { chat: string } | { file: RemoteFile } | { meeting: string } | { settings: true } | null

// ---- icons -------------------------------------------------------------------------------------------------------

const P: Record<string, ReactNode> = {
  chat: <path d="M4 5h16v11H9l-5 4z" />,
  file: <><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4" /></>,
  meet: <><rect x="3" y="6" width="13" height="12" rx="2" /><path d="M16 10l5-3v10l-5-3" /></>,
  task: <><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M8.5 12l2.5 2.5 4.5-5" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  back: <path d="M15 5l-7 7 7 7" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  up: <path d="M12 19V5M6 11l6-6 6 6" />,
  stop: <rect x="7" y="7" width="10" height="10" rx="1.5" />,
  img: <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="M21 16l-5-5-9 8" /></>,
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
  term: <path d="M5 8l4 4-4 4M11 16h8" />,
  share: <path d="M12 15V3M7 8l5-5 5 5M5 13v7h14v-7" />,
  check: <path d="M6 12l4 4 8-8" />,
  off: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4M3 3l18 18" /></>,
  lock: <><rect x="5" y="10" width="14" height="10" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></>,
  ask: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .8-1 1.5M12 17h.01" /></>,
  plan: <path d="M6 5h12M6 10h12M6 15h8M6 20h5" />,
  home: <><path d="M4 11l8-7 8 7" /><path d="M6 9.5V20h12V9.5" /></>,
  next: <path d="M9 5l7 7-7 7" />,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>,
  spark: <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z" />,
}
const I = ({ n, s }: { n: string; s?: boolean }) => <svg className={s ? 'i s' : 'i'} viewBox="0 0 24 24" aria-hidden>{P[n]}</svg>

let toastTimer: ReturnType<typeof setTimeout> | undefined
function toast(text: string) {
  const el = document.getElementById('toast')
  if (!el) return
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (el.hidden = true), 3500)
}
const err = (e: unknown) => toast(String((e as Error)?.message ?? e))

// ---- motion: iOS-like pushes, sheets and the edge swipe back ----------------------------------------------------

/** How long to wait for a CSS animation of `ms` (none when the phone asks for reduced motion). */
const motion = (ms: number) => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ms)

/** A drag from the left edge slides the top screen away with the finger; let go past a third (or flick) and it pops. */
function useEdgeSwipe(stage: RefObject<HTMLDivElement | null>, on: boolean, pop: () => void) {
  const popRef = useRef(pop)
  popRef.current = pop
  useEffect(() => {
    const el = stage.current
    if (!el || !on) return
    let s: { x: number; y: number; t: number; dir?: 'x' | 'y'; p: number } | null = null
    const start = (e: TouchEvent) => { const p = e.touches[0]; s = p.clientX < 40 && !el.classList.contains('leaving') ? { x: p.clientX, y: p.clientY, t: e.timeStamp, p: 0 } : null }
    const move = (e: TouchEvent) => {
      if (!s) return
      const p = e.touches[0], x = p.clientX - s.x, y = p.clientY - s.y
      if (!s.dir && Math.hypot(x, y) > 8) (s.dir = x > Math.abs(y) ? 'x' : 'y'), s.dir === 'x' && el.classList.add('drag')
      if (s.dir !== 'x') return
      e.preventDefault()
      s.p = Math.max(0, x) / el.clientWidth
      el.style.setProperty('--p', String(s.p))
    }
    const end = (e: TouchEvent) => {
      if (s?.dir === 'x') {
        el.classList.remove('drag')
        const fast = (s.p * el.clientWidth) / (e.timeStamp - s.t) > 0.5
        if (s.p > 0.33 || (fast && s.p > 0.05)) popRef.current()
        else el.style.setProperty('--p', '0')
      }
      s = null
    }
    el.addEventListener('touchstart', start, { passive: true })
    el.addEventListener('touchmove', move, { passive: false })
    el.addEventListener('touchend', end)
    el.addEventListener('touchcancel', end)
    return () => (el.removeEventListener('touchstart', start), el.removeEventListener('touchmove', move), el.removeEventListener('touchend', end), el.removeEventListener('touchcancel', end))
  }, [on])
}

/** A sheet or modal that slides away before it unmounts: [closing, close]. */
function useExit(done: () => void, ms = 280): [boolean, () => void] {
  const [out, setOut] = useState(false)
  return [out, () => { if (!out) (setOut(true), setTimeout(done, motion(ms))) }]
}

// ---- the shell ---------------------------------------------------------------------------------------------------

export function App() {
  const [st, setSt] = useState<LinkState>(link.state())
  useEffect(() => link.watch(setSt), [])
  const [tab, setTab] = useState<Tab>(() => cached<Tab>('tab') ?? 'home')
  // pushed screens, iOS style: each slides in over the one below, which stays mounted (and keeps its scroll)
  const [stack, setStack] = useState<NonNullable<Screen>[]>(() => (history.state?.s ? (cached<NonNullable<Screen>[]>('stack') ?? []).slice(0, history.state.s) : []))
  useEffect(() => keep('tab', tab), [tab])
  useEffect(() => keep('stack', stack), [stack])
  const [newChat, setNewChat] = useState(false)
  const [pid, setPid] = useState<string | null>(null) // the Chats tab's project filter; Home's project tiles set it
  const [chats] = useLive(() => link.call<ChatList>('remote:chats'), ['chat:busy', 'chat:meta', 'quick:changed', 'chat:entry', 'look:changed'], [st.s === 'online'], 'chats')
  useEffect(() => setComputerLook(chats?.look), [chats?.look])

  // history holds the depth: back (our button, the edge swipe, the browser's own gesture) pops one screen.
  // --p on the stage is how far the top screen has slid away (0..1); CSS moves both it and the one below from it.
  const stage = useRef<HTMLDivElement>(null)
  const ours = useRef(false) // this pop already slid out; the browser's own swipe animates itself, so it snaps
  useEffect(() => {
    const pop = () => {
      const el = stage.current
      if (!ours.current && el) (el.classList.add('snap'), requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('snap'))))
      ours.current = false
      setStack((s) => s.slice(0, history.state?.s ?? 0))
    }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])
  useLayoutEffect(() => stage.current?.style.setProperty('--p', '0'), [stack.length])
  const open = (s: NonNullable<Screen>) => (history.pushState({ s: stack.length + 1 }, ''), setStack((x) => [...x, s]))
  const finish = () => (history.state?.s ? ((ours.current = true), history.back()) : setStack((s) => s.slice(0, -1)))
  const close = () => {
    const el = stage.current
    if (!el || el.classList.contains('leaving')) return
    el.classList.add('leaving')
    el.style.setProperty('--p', '1')
    setTimeout(() => (el.classList.remove('leaving'), finish()), motion(340))
  }
  useEdgeSwipe(stage, stack.length > 0, close)

  // reconnecting keeps what's on screen (a strip says so); the gate is for pairing, or nothing to show yet
  if (st.s === 'unpaired' || st.s === 'pairing' || st.s === 'denied' || (st.s !== 'online' && !chats)) return <Gate st={st} />
  const projects = chats?.projects ?? []
  const needs = chats?.chats.filter((c) => c.needs).length ?? 0
  const view = (s: NonNullable<Screen>) => 'chat' in s ? <ChatView id={s.chat} close={close} openFile={(f) => open({ file: f })} />
    : 'file' in s ? <Viewer f={s.file} projects={projects} close={close} />
      : 'meeting' in s ? <MeetingView id={s.meeting} close={close} />
        : <Settings close={close} />
  const body = tab === 'home' ? <Home data={chats} open={(id) => open({ chat: id })} openMeeting={(id) => open({ meeting: id })} start={() => setNewChat(true)} go={setTab} openProject={(id) => (setPid(id), setTab('chats'))} settings={() => open({ settings: true })} />
        : tab === 'chats' ? <Chats data={chats} pid={pid} setPid={setPid} open={(id) => open({ chat: id })} start={() => setNewChat(true)} />
          : tab === 'files' ? <Files projects={projects} open={(f) => open({ file: f })} />
            : tab === 'meetings' ? <Meetings open={(id) => open({ meeting: id })} />
              : <Tasks />
  return (
    <div className="ph">
      {st.s !== 'online' && <div className="relink">{st.s === 'offline' ? t('Your computer is offline') : t('Reconnecting…')}</div>}
      <div className="stage" ref={stage}>
        <div className={stack.length ? 'layer under' : 'layer'} inert={stack.length > 0}>
          {body}
          <nav className="tabs">
            {/* Chats, the most used, sits in the middle in a circle */}
            {([['home', 'home', t('Home')], ['files', 'file', t('Files')], ['chats', 'chat', t('Chats')], ['meetings', 'meet', t('Meetings')], ['tasks', 'task', t('Tasks')]] as const).map(([id, icon, label]) => (
              <button key={id} className={`tab${id === 'chats' ? ' hub' : ''}${tab === id ? ' cur' : ''}`} onClick={() => setTab(id)} aria-current={tab === id}>
                <I n={icon} />{label}{id === 'chats' && needs > 0 && <span key={needs} className="n">{needs}</span>}
              </button>
            ))}
          </nav>
        </div>
        {stack.map((s, i) => (
          <div key={i} className={i < stack.length - 1 ? 'layer pushed under' : 'layer pushed front'} inert={i < stack.length - 1}>{view(s)}</div>
        ))}
      </div>
      {newChat && <NewChat projects={projects} initial={tab === 'chats' ? pid : null} close={() => setNewChat(false)} opened={(id) => (setNewChat(false), open({ chat: id }))} />}
    </div>
  )
}

/** The camera, reading the pairing QR code: a home-screen app has its own storage, so a code scanned by the phone's
 *  Camera would pair the browser instead. The page starts again on the link it read, as if opened from it. */
function Scanner({ close }: { close: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [err, setErr] = useState(false)
  useEffect(() => {
    let off = false
    let stream: MediaStream | undefined
    let timer: ReturnType<typeof setTimeout>
    void (async () => {
      try {
        const [{ default: jsQR }, s] = await Promise.all([import('jsqr'), navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })])
        stream = s
        const v = video.current
        if (off || !v) return s.getTracks().forEach((x) => x.stop())
        v.srcObject = s
        await v.play()
        const cv = document.createElement('canvas')
        const ctx = cv.getContext('2d', { willReadFrequently: true })!
        const tick = () => {
          if (off) return
          if (v.videoWidth) {
            const k = Math.min(1, 640 / v.videoWidth)
            cv.width = v.videoWidth * k
            cv.height = v.videoHeight * k
            ctx.drawImage(v, 0, 0, cv.width, cv.height)
            const hit = jsQR(ctx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height)?.data.match(PAIR)
            if (hit) {
              location.hash = hit[0]
              return location.reload()
            }
          }
          timer = setTimeout(tick, 150)
        }
        tick()
      } catch {
        setErr(true)
      }
    })()
    return () => {
      off = true
      clearTimeout(timer)
      stream?.getTracks().forEach((x) => x.stop())
    }
  }, [])
  return (
    <div className="scan">
      <video ref={video} playsInline muted />
      <p>{err ? t('Allow the camera for this page to scan the code.') : t('Point at the QR code in Settings › Phone access.')}</p>
      <button className="round" onClick={close} aria-label={t('Close')}><I n="x" /></button>
    </div>
  )
}

function Gate({ st }: { st: LinkState }) {
  const [scan, setScan] = useState(false)
  const canScan = (st.s === 'unpaired' || st.s === 'denied') && !!navigator.mediaDevices
  const [icon, title, text, retry] =
    st.s === 'unpaired' ? ['lock', t('Pair with your computer'), t('On your computer, open those guys › Settings › Phone access, turn it on and scan the QR code with this phone.'), false]
      : st.s === 'pairing' ? ['lock', t('Pair with your computer'), t('Check that your computer shows the same code, then accept there.'), false]
        : st.s === 'offline' ? ['off', t('Your computer is offline'), t('Open those guys on it and turn on Phone access in Settings. Trying again…'), true]
          : st.s === 'denied' ? ['lock', t('Not paired'), t('This computer did not accept this phone. Scan a new QR code from Settings › Phone access.'), false]
            : ['lock', t('Connecting…'), t('Encrypted end to end. The relay cannot read your chats.'), false]
  return (
    <div className="ph"><div className="center"><div>
      {st.s === 'connecting'
        ? <div className="loader"><img src={logo} alt="those guys" /></div>
        : <div className="badge"><I n={icon} /></div>}
      <h1>{title}</h1>
      <p>{text}</p>
      {st.s === 'pairing' && <div className="code">{st.code.replace(/(\d{3})(\d{3})/, '$1 $2')}</div>}
      {retry && <button className="btn" onClick={link.retry}>{t('Try now')}</button>}
      {canScan && <button className="btn" onClick={() => setScan(true)}>{t('Scan the QR code')}</button>}
      {canScan && scan && <Scanner close={() => setScan(false)} />}
    </div></div></div>
  )
}

/** The app's mark: its icon, as on the computer. */
const Logo = () => <img className="logo" src={logo} alt="those guys" />

function Top({ title, sub, back, brand, children }: { title: ReactNode; sub?: ReactNode; back?: () => void; brand?: boolean; children?: ReactNode }) {
  return (
    <header className={brand ? 'top brand' : 'top'}>
      {back && <button className="ib back" onClick={back} aria-label={t('Back')}><I n="back" /></button>}
      {brand && <Logo />}
      <h2>{title}{sub && <small>{sub}</small>}</h2>
      {children}
    </header>
  )
}

function Chips({ projects, cur, set }: { projects: Project[]; cur: string | null; set: (id: string | null) => void }) {
  if (projects.length < 2) return null
  return (
    <div className="filter">
      <button className={cur ? 'chip' : 'chip cur'} onClick={() => set(null)}>{t('All')}</button>
      {projects.map((p) => <button key={p.id} className={cur === p.id ? 'chip cur' : 'chip'} onClick={() => set(p.id)}>{p.name}</button>)}
    </div>
  )
}
/** A tab's page, iOS style: a large title that scrolls up into a small one on a frosted bar. */
function Root({ title, sub, brand, children }: { title: string; sub?: ReactNode; brand?: boolean; children: ReactNode }) {
  const [small, setSmall] = useState(false)
  return (
    <main className="body root" onScroll={(e) => setSmall(e.currentTarget.scrollTop > 30)}>
      <header className={small ? 'top bar on' : 'top bar'}><h2>{title}</h2></header>
      <div className="big">{brand && <Logo />}<h1>{title}</h1>{sub && <small>{sub}</small>}</div>
      {children}
    </main>
  )
}
const projName = (projects: Project[], id: string) => (id === QUICK ? 'Desk' : projects.find((p) => p.id === id)?.name ?? '')

// ---- chats -------------------------------------------------------------------------------------------------------

// ---- home --------------------------------------------------------------------------------------------------------

const greeting = (name?: string) => {
  const h = new Date().getHours()
  const hi = h < 5 ? t('Good evening') : h < 12 ? t('Good morning') : h < 18 ? t('Good afternoon') : t('Good evening')
  const first = name?.trim().split(/\s+/)[0]
  return first ? `${hi}, ${first}` : hi
}

/** One glance: what needs you, what's working, today's meetings and the next tasks, with a box to start something. */
function Home({ data, open, openMeeting, start, go, openProject, settings }: { data: ChatList | null; open: (id: string) => void; openMeeting: (id: string) => void; start: () => void; go: (t: Tab) => void; openProject: (id: string) => void; settings: () => void }) {
  const [meetings] = useLive(() => link.call<Meeting[]>('meetings:list'), ['meetings:changed'], [], 'meetings')
  const [tasks, reload] = useLive(() => link.call<Task[]>('tasks:list'), ['meetings:changed'], [], 'tasks')
  const [photo] = useLive(() => link.call<string>('remote:photo'), [], [], 'photo')
  const chats = data?.chats ?? []
  const needs = chats.filter((c) => c.needs)
  const working = chats.filter((c) => c.busy && !c.needs)
  const today = new Date().toDateString()
  const past = (meetings ?? []).filter((m) => !m.prep).sort((a, b) => b.startedAt - a.startedAt)
  const todays = past.filter((m) => new Date(m.startedAt).toDateString() === today)
  const shownMeetings = (todays.length ? todays : past).slice(0, 3)
  const open_ = (tasks ?? []).filter((x) => !x.done)
  // the projects worked in last: each one's newest chat, newest first
  const last = new Map<string, RemoteChat[]>()
  for (const c of [...chats].sort((a, b) => b.at - a.at)) last.set(c.projectId, [...(last.get(c.projectId) ?? []), c])
  const recent = [...last].slice(0, 6)
  const line = [needs.length && t('{n} need you', { n: needs.length }), working.length && t('{n} working', { n: working.length })].filter(Boolean).join(' · ')
  const chat = (c: RemoteChat) => (
    <button key={c.id} className="r" onClick={() => open(c.id)}>
      {c.needs ? <span className="dot warn" /> : <span className="spin" />}
      <span className="t"><b>{c.title}</b><span className="m">{c.needs ? <span className="tag">{t('Waiting for your answer')}</span> : c.doing ?? t('Working…')}{' · '}{projName(data!.projects, c.projectId)}</span></span>
      <I n="next" s />
    </button>
  )
  return (
    <>
      <Top brand title="those guys"><button className="ib" onClick={settings} aria-label={t('Settings')}><I n="gear" /></button><button className="ib pri" onClick={start} aria-label={t('New chat')}><I n="plus" /></button></Top>
      <main className="body home">
        <section className="hello">
          <div>
            <h1>{greeting(data?.me)}</h1>
            <p>{data ? line || t('Nothing needs you right now.') : t('Loading…')}</p>
          </div>
          {photo?.startsWith('data:image/') && <img className="me" src={photo} alt="" />}
        </section>
        <button className="askbox" onClick={start}>
          <span>{t('What should your agents do?')}</span>
          <span className="go"><I n={canDictate ? 'mic' : 'plus'} /></span>
        </button>
        {!!needs.length && <Card title={t('Needs you')} tone="warn" more={() => go('chats')}>{needs.slice(0, 4).map(chat)}</Card>}
        {!!working.length && <Card title={t('Working')} more={() => go('chats')}>{working.slice(0, 4).map(chat)}</Card>}
        {!!recent.length && (
          <section className="tiles">
            {recent.map(([id, cs]) => {
              const p = data!.projects.find((x) => x.id === id)
              const live = cs.filter((c) => c.busy).length
              return (
                <button key={id} className="tile" onClick={() => openProject(id)}>
                  <span className="dot" style={{ background: `var(${p?.color ?? '--faint'})` }} />
                  <b>{projName(data!.projects, id)}</b>
                  <span className="m">{live ? t('{n} working', { n: live }) : ago(cs[0].at)}</span>
                </button>
              )
            })}
          </section>
        )}
        {!!shownMeetings.length && (
          <Card title={todays.length ? t('Today') : t('Latest meetings')} more={() => go('meetings')}>
            {shownMeetings.map((m) => (
              <button key={m.id} className="r" onClick={() => openMeeting(m.id)}>
                <span className="ico"><I n="meet" s /></span>
                <span className="t"><b>{m.title || t('Untitled meeting')}</b><span className="m">{[todays.length ? new Date(m.startedAt).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' }) : when(m.startedAt), mins(m), m.chatIds?.summary ? t('summarized') : ''].filter(Boolean).join(' · ')}</span></span>
                <I n="next" s />
              </button>
            ))}
          </Card>
        )}
        {!!open_.length && (
          <Card title={t('Open tasks')} count={open_.length} more={() => go('tasks')}>
            {open_.slice(0, 4).map((x) => (
              <div key={x.key} className="r">
                <button className="chk" onClick={() => tick(x, reload)} aria-label={t('Mark as done')} />
                <span className="t"><b>{x.text}</b>{(x.due || x.label) && <span className="m">{[x.due && t('due {date}', { date: x.due }), x.label].filter(Boolean).join(' · ')}</span>}</span>
              </div>
            ))}
          </Card>
        )}
      </main>
    </>
  )
}

function Card({ title, tone, count, more, children }: { title: string; tone?: 'warn'; count?: number; more?: () => void; children: ReactNode }) {
  return (
    <section className={tone ? `card ${tone}` : 'card'}>
      <header><h3>{title}{count != null && <small>{count}</small>}</h3>{more && <button onClick={more}>{t('See all')}</button>}</header>
      {children}
    </section>
  )
}

/** Ticks a task here or in its meeting (Jira and Linear issues can't be ticked from the phone). */
const tick = (x: Task, reload: () => void) => {
  const v = !x.done
  const run = x.source === 'meeting' ? link.call('meetings:done', x.id, x.i, v) : link.call('tasks:edit', x.key, { done: v })
  void run.then(reload, err)
}

// when this phone last showed each chat ('' = first run, so older chats don't all light up): a chat that changed since has a reply you haven't read
const SEEN = 'tg-seen'
const seenAll = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(SEEN) ?? '') } catch { const m = { '': Date.now() }; localStorage.setItem(SEEN, JSON.stringify(m)); return m } }
const markSeen = (id: string, at = Date.now()) => localStorage.setItem(SEEN, JSON.stringify({ ...seenAll(), [id]: at }))
// ponytail: compares the computer's log time with the phone's clock, 3s slack for drift
const unread = (c: RemoteChat, seen: Record<string, number>) => !c.busy && c.at > (seen[c.id] ?? seen['']) + 3000

function Chats({ data, pid, setPid, open, start }: { data: ChatList | null; pid: string | null; setPid: (id: string | null) => void; open: (id: string) => void; start: () => void }) {
  const list = (data?.chats ?? []).filter((c) => !pid || c.projectId === pid)
  const live = list.filter((c) => c.busy).sort((a, b) => Number(b.needs) - Number(a.needs))
  const rest = list.filter((c) => !c.busy && !c.done)
  const done = list.filter((c) => !c.busy && c.done)
  const [, redraw] = useState(0)
  const seen = seenAll()
  const row = (c: RemoteChat) => (
    <Swipe key={c.id}
      right={c.done ? t('Mark as not done') : t('Done')}
      left={unread(c, seen) ? t('Mark as read') : t('Mark as unread')}
      onRight={() => link.call('remote:done', c.id, !c.done).catch(err)}
      onLeft={() => (markSeen(c.id, unread(c, seen) ? Date.now() : 0), redraw((n) => n + 1))}>
    <button className={c.needs ? 'r need' : c.done ? 'r done' : 'r'} onClick={() => open(c.id)}>
      {c.busy && !c.needs ? <span className="spin" /> : <span className={c.needs ? 'dot warn' : unread(c, seen) ? 'dot ok' : 'dot'} />}
      <span className="t">
        <b>{c.title}</b>
        <span className="m">{c.needs && <span className="tag">{t('Needs you')} · </span>}{c.busy && c.doing && <em>{c.doing} · </em>}{projName(data!.projects, c.projectId)}</span>
      </span>
      <time>{ago(c.at)}</time>
    </button>
    </Swipe>
  )
  return (
    <>
      <Root brand title={t('Chats')}>
        <Chips projects={data?.projects ?? []} cur={pid} set={setPid} />
        {!data && <p className="empty">{t('Loading…')}</p>}
        {live.map(row)}
        {!!live.length && !!rest.length && <div className="sec">{t('Recent')}</div>}
        {rest.map(row)}
        {!!done.length && <div className="sec">{t('Done')}</div>}
        {done.map(row)}
        {data && !list.length && <p className="empty">{t('No chats yet.')}</p>}
      </Root>
      <button className="fab" onClick={start} aria-label={t('New chat')}><I n="plus" /></button>
    </>
  )
}

/** A list row you swipe like mail: right for one action, left for the other; a drag that starts up or down scrolls. */
function Swipe({ right, left, onRight, onLeft, children }: { right: string; left: string; onRight: () => void; onLeft: () => void; children: ReactNode }) {
  const [dx, setDx] = useState(0)
  const at = useRef<{ x: number; y: number; dir?: 'x' | 'y' } | null>(null)
  const swiped = useRef(false)
  const far = Math.abs(dx) > 72
  return (
    <div className="sw" onClickCapture={(e) => { if (swiped.current) (e.stopPropagation(), e.preventDefault(), (swiped.current = false)) }}>
      {dx !== 0 && <div className={dx > 0 ? `sw-bg r-ok${far ? ' go' : ''}` : `sw-bg l-rd${far ? ' go' : ''}`}>{dx > 0 ? <><I n="check" s />{right}</> : <>{left}<span className="dot ok" /></>}</div>}
      <div className="sw-fg" style={{ transform: dx ? `translateX(${dx}px)` : undefined, transition: at.current?.dir === 'x' ? 'none' : undefined }}
        onTouchStart={(e) => { const p = e.touches[0]; at.current = { x: p.clientX, y: p.clientY }; swiped.current = false }}
        onTouchMove={(e) => {
          const s = at.current, p = e.touches[0]
          if (!s) return
          const x = p.clientX - s.x, y = p.clientY - s.y
          if (!s.dir && Math.hypot(x, y) > 10) s.dir = Math.abs(x) > Math.abs(y) ? 'x' : 'y'
          if (s.dir === 'x') setDx(x)
        }}
        onTouchEnd={() => {
          if (at.current?.dir === 'x') ((swiped.current = true), far && (dx > 0 ? onRight() : onLeft()))
          at.current = null
          setDx(0)
        }}>
        {children}
      </div>
    </div>
  )
}

/** What a log entry answers: the prompts still open are the ones without their _done. */
function openPrompt(entries: LogEntry[]) {
  const done = new Set(entries.flatMap((e) => (e.t === 'permission_done' || e.t === 'question_done' || e.t === 'plan_done' ? [e.reqId] : [])))
  return entries.findLast((e) => (e.t === 'permission' || (e.t === 'question' && !e.blocked && !e.questionItemId) || e.t === 'plan') && !done.has(e.reqId)) as Extract<LogEntry, { t: 'permission' | 'question' | 'plan' }> | undefined
}

function ChatView({ id, close, openFile }: { id: string; close: () => void; openFile: (f: RemoteFile) => void }) {
  type C = { meta: ChatMeta; entries: LogEntry[]; busy: boolean }
  const [c, setC] = useState<C | null>(() => { const k = cached<C>('chat'); return k?.meta.id === id ? k : null })
  const load = () => link.call<C>('chats:get', id).then(setC, err)
  // one chat kept (the last open), saved on leaving the page or the chat rather than on every entry
  const cur = useRef(c)
  cur.current = c
  useEffect(() => {
    const save = () => void (cur.current && keep('chat', cur.current))
    const hide = () => document.visibilityState === 'hidden' && save()
    document.addEventListener('visibilitychange', hide)
    markSeen(id)
    return () => (document.removeEventListener('visibilitychange', hide), save(), markSeen(id))
  }, [id])
  useEffect(() => {
    void link.call('remote:watch', id).catch(() => {})
    void load()
    const off = link.on((ch, p) => {
      if (ch === 'link:online') return void (link.call('remote:watch', id).catch(() => {}), load())
      if (p?.chatId !== id && p?.id !== id) return
      if (ch === 'chat:entry') setC((x) => (x ? { ...x, entries: [...x.entries, p.entry] } : x))
      else if (ch === 'chat:busy') setC((x) => (x ? { ...x, busy: p.busy } : x))
      else if (ch === 'chat:meta') setC((x) => (x ? { ...x, meta: p } : x))
      else if (ch === 'chat:reload') void load()
      else if (ch === 'chat:error') toast(p.text)
    })
    return () => (off(), void link.call('remote:watch').catch(() => {}))
  }, [id])
  const ref = useRef<HTMLElement>(null)
  const stick = useRef(true)
  const shown = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el || !stick.current) return
    el.scrollTo({ top: el.scrollHeight, behavior: shown.current ? 'smooth' : 'instant' })
    shown.current = true
  }, [c?.entries.length, c?.busy, !!c?.meta])
  if (!c?.meta) return <><Top title="" back={close} /><main className="body"><p className="empty">{t('Loading…')}</p></main></>
  const prompt = c.busy ? openPrompt(c.entries) : undefined
  return (
    <>
      <Top title={c.meta.title} sub={c.meta.model.model.replace(/^claude-/, '')} back={close}>
        <button className={c.meta.done ? 'ib ok' : 'ib'} onClick={() => link.call('remote:done', id, !c.meta.done).then(() => !c.meta.done && close(), err)} aria-label={c.meta.done ? t('Mark as not done') : t('Mark as done')} aria-pressed={!!c.meta.done}><I n="check" /></button>
      </Top>
      <main className="body tr" ref={ref} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40 }}>
        <Entries busy={c.busy} entries={c.entries} pid={c.meta.projectId} openFile={openFile} />
      </main>
      {c.busy && !prompt && <div className="doing"><span className="spin" />{c.meta.doing ?? t('Working…')}</div>}
      {prompt && <Dock e={prompt} />}
      <Composer entries={c.entries} key={id} pid={c.meta.projectId} busy={c.busy} id={id} model={c.meta.model} />
    </>
  )
}

type Group = { k: 'tools'; items: Extract<LogEntry, { t: 'tool_start' }>[]; failed: number } | { k: 'one'; e: LogEntry; i: number }
function Entries({ entries, pid, openFile, busy }: { busy: boolean; entries: LogEntry[]; pid: string; openFile: (f: RemoteFile) => void }) {
  const results = useMemo(() => new Map(entries.flatMap((e) => (e.t === 'tool_result' ? [[e.id, e] as const] : []))), [entries])
  const replies = new Map(entries.flatMap((e) => e.t === 'question_done' ? [[e.reqId, e.answers] as const] : []))
  const groups: Group[] = []
  entries.forEach((e, i) => {
    if (e.t === 'tool_start') {
      const last = groups[groups.length - 1]
      const bad = results.get(e.id)?.ok === false ? 1 : 0
      if (last?.k === 'tools') (last.items.push(e), (last.failed += bad))
      else groups.push({ k: 'tools', items: [e], failed: bad })
    } else if (['user', 'text', 'notice', 'goal', 'error', 'plan', 'permission', 'question', 'handoff'].includes(e.t)) groups.push({ k: 'one', e, i })
  })
  const files = (text: string) => [...text.matchAll(/(?:^|[\s(`])((?:[\w.-]+\/)*[\w.-]+\.(?:html|pdf|png|jpe?g|gif|webp|svg|md|csv|docx|xlsx|pptx|zip|txt|json|mp4|mov|mp3))(?=[\s).,`]|$)/gi)].map((m) => m[1])
  return (
    <>
      {groups.map((g, gi) => g.k === 'tools' ? <Tools key={gi} items={g.items} failed={g.failed} results={results} /> : (() => {
        const e = g.e
        switch (e.t) {
          case 'user': return <div key={gi} className="you">{e.text}{e.images?.map((n) => <Img key={n} name={n} />)}</div>
          case 'text': {
            const named = [...new Set(files(e.text))].filter((f) => /artifacts|\.those-guys\/out/i.test(e.text))
            return <div key={gi} className="ag"><div className="md" dangerouslySetInnerHTML={{ __html: md(e.text) }} />
              {named.map((f) => <button key={f} className="file" onClick={() => openFile({ pid, name: f.replace(/^.*\.those-guys\/out\//, ''), ts: 0, size: 0 })}><Ext name={f} /><span>{f.split('/').pop()}<small>{t('Artifacts')}</small></span></button>)}
            </div>
          }
          case 'notice': return <div key={gi} className="note">{e.text}</div>
          case 'goal': return <div key={gi} className="note">{goalLine(e)}</div>
          case 'error': return <div key={gi} className="note bad">{e.text}</div>
          case 'handoff': return <div key={gi} className="note">{t('Continued in a fresh session.')}</div>
          case 'plan': return <details key={gi} className="plan"><summary><I n="plan" s />{t('Plan')}</summary><div className="md" dangerouslySetInnerHTML={{ __html: md(e.plan) }} /></details>
          case 'permission': return <div key={gi} className="tl"><I n="term" s />{e.summary}</div>
          case 'question': {
            if (e.questionItemId && !e.blocked) {
              if (busy && !replies.has(e.reqId)) return <AsyncQuestion mobile key={e.reqId} card={e} send={(a) => link.call<boolean>('chats:answer', ...answerArgs(e.reqId, a))} />
              const title = e.questions[0].question
              return <div key={gi} className="tl answered-question"><I n="ask" s /><span>{title} · {replies.get(e.reqId)?.[title] ?? t('Dismissed')}</span></div>
            }
            return e.blocked ? null : <div key={gi} className="tl"><I n="ask" s />{e.questions[0]?.question}</div>
          }
        }
        return null
      })())}
    </>
  )
}

function Tools({ items, failed, results }: { items: Extract<LogEntry, { t: 'tool_start' }>[]; failed: number; results: Map<string, Extract<LogEntry, { t: 'tool_result' }>> }) {
  const [open, setOpen] = useState(false)
  if (items.length === 1) {
    const r = results.get(items[0].id)
    return <div className="tl"><span className={r ? (r.ok ? 'ok' : 'no') : ''}>{r ? (r.ok ? '✓' : '✗') : '·'}</span>{items[0].summary || items[0].name}</div>
  }
  return (
    <div className="tools">
      <button className="tl grp" onClick={() => setOpen(!open)}><I n="term" s />{t('{n} steps', { n: items.length })}{failed > 0 && <span className="no"> · {t('{n} failed', { n: failed })}</span>}</button>
      {open && items.map((x) => { const r = results.get(x.id); return <div key={x.id} className="tl in"><span className={r ? (r.ok ? 'ok' : 'no') : ''}>{r ? (r.ok ? '✓' : '✗') : '·'}</span>{x.summary || x.name}</div> })}
    </div>
  )
}

function Img({ name }: { name: string }) {
  const u = useBlobUrl(imgUrl(name), name)
  return u ? <img className="att" src={u} alt="" /> : <span className="att ph-img" />
}
const Ext = ({ name }: { name: string }) => <span className={`ext e-${extOf(name)}`}>{extOf(name).slice(0, 4) || '?'}</span>

/** The prompt waiting on you, docked over the composer. */
function Dock({ e }: { e: Extract<LogEntry, { t: 'permission' | 'question' | 'plan' }> }) {
  const [busy, setBusy] = useState(false)
  const act = (f: () => Promise<unknown>) => (setBusy(true), f().catch(err).finally(() => setBusy(false)))
  if (e.t === 'permission') {
    const go = (d: PermissionDecision) => act(() => link.call('chats:permission', e.reqId, d))
    return (
      <div className="dock">
        <div className="q"><I n="term" s />{e.role ? t('{role} asks to run', { role: e.role }) : t('Allow this?')} <small>{e.tool}</small></div>
        <code>{e.summary}</code>
        <div className="btns">
          <button className="btn pri" disabled={busy} onClick={() => go('allow')}>{t('Allow')}</button>
          <button className="btn" disabled={busy} onClick={() => go('always')}>{t('Always')}</button>
          <button className="btn dng" disabled={busy} onClick={() => go('deny')}>{t('Deny')}</button>
        </div>
      </div>
    )
  }
  if (e.t === 'plan') {
    return (
      <div className="dock">
        <div className="q"><I n="plan" s />{t('The plan is ready')}</div>
        <details><summary className="hint">{t('Read the plan')}</summary><div className="md small" dangerouslySetInnerHTML={{ __html: md(e.plan) }} /></details>
        <div className="btns">
          <button className="btn pri" disabled={busy} onClick={() => act(() => link.call('chats:plan', e.reqId, { implement: true }))}>{t('Implement')}</button>
          <button className="btn" disabled={busy} onClick={() => { const f = prompt(t('What should change in the plan?')); if (f?.trim()) act(() => link.call('chats:plan', e.reqId, { feedback: f.trim() })) }}>{t('Keep planning')}</button>
        </div>
      </div>
    )
  }
  return <Ask e={e} />
}

function Ask({ e }: { e: Extract<LogEntry, { t: 'question' }> }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const one = e.questions.length === 1 && !e.questions[0].multiSelect
  const send = (answers: Record<string, string> | null) => link.call('chats:answer', e.reqId, answers ?? undefined).catch(err)
  const toggle = (q: Question, label: string) => setPicked((p) => ({ ...p, [q.question]: q.multiSelect ? (p[q.question]?.includes(label) ? p[q.question].filter((x) => x !== label) : [...(p[q.question] ?? []), label]) : [label] }))
  return (
    <div className="dock">
      {e.questions.map((q) => (
        <div key={q.question} className="ask">
          <div className="q"><I n="ask" s />{q.question}</div>
          <div className="opts">
            {q.options.map((o) => (
              <button key={o.label} className={picked[q.question]?.includes(o.label) ? 'opt on' : 'opt'} title={o.description}
                onClick={() => (one ? void send({ [q.question]: o.label }) : toggle(q, o.label))}>{o.label}</button>
            ))}
          </div>
        </div>
      ))}
      <div className="btns">
        {!one && <button className="btn pri" disabled={e.questions.some((q) => !picked[q.question]?.length)} onClick={() => send(Object.fromEntries(Object.entries(picked).map(([k, v]) => [k, v.join(', ')])))}>{t('Answer')}</button>}
        <button className="btn" onClick={() => send(null)}>{t('Skip')}</button>
      </div>
    </div>
  )
}

/** Text, images and the mic; while the agent works, what you send steers it, and the stop button interrupts. */
function Composer({ pid, busy, id, model, onSend, entries }: { entries?: LogEntry[]; pid: string; busy?: boolean; id?: string; model?: ModelChoice; onSend?: (text: string, images: string[]) => Promise<unknown> }) {
  // a draft per chat (and per project for a new one), kept on this phone until it's sent
  const key = `tg-draft:${id ?? `new:${pid}`}`
  const readDraft = () => { try { return JSON.parse(localStorage.getItem(key) ?? '') as { text: string; imgs: string[] } } catch { return null } }
  const saveDraft = (text: string, imgs: string[]) => {
    if (text || imgs.length) localStorage.setItem(key, JSON.stringify({ text, imgs }))
    else localStorage.removeItem(key)
  }
  const draft = useMemo(readDraft, [key])
  const [text, setText] = useState(draft?.text ?? '')
  useQuestionDrafts(entries, setText)
  const [picking, setPicking] = useState(false)
  const [imgs, setImgs] = useState<string[]>(draft?.imgs ?? [])
  useEffect(() => saveDraft(text, imgs), [key, text, imgs])
  const [sending, setSending] = useState(false)
  const dict = useDictation(setText)
  const file = useRef<HTMLInputElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { const el = area.current; if (el) ((el.style.height = 'auto'), (el.style.height = `${Math.min(el.scrollHeight, 140)}px`)) }, [text])
  const go = async () => {
    const body = text.trim()
    if ((!body && !imgs.length) || sending) return
    dict.stop()
    setSending(true)
    try {
      if (onSend) await onSend(body, imgs)
      else if (busy && (await link.call<boolean>('chats:steer', id, body, imgs))) {}
      else await link.call('chats:send', id, body, imgs)
      // Navigation can unmount the composer before the state updates reach storage.
      const saved = readDraft()
      if (saved) saveDraft(remainingText(saved.text, text), remainingImages(saved.imgs, imgs))
      setText((current) => remainingText(current, text))
      setImgs((current) => remainingImages(current, imgs))
    } catch (e) {
      err(e)
    } finally {
      setSending(false)
    }
  }
  const pick = async (files: FileList | null) => {
    for (const f of [...(files ?? [])]) {
      try {
        const name = await upload(pid, f)
        setImgs((x) => [...x, name])
      } catch (e) {
        err(e)
      }
    }
  }
  return (
    <div className="composer-wrap">
      {!!imgs.length && <div className="imgs">{imgs.map((n) => <button key={n} onClick={() => setImgs((x) => x.filter((y) => y !== n))} aria-label={t('Remove image')}><Img name={n} /></button>)}</div>}
      {dict.on && <div className="doing listen"><span className="wave"><i /><i /><i /><i /><i /></span>{t('Listening…')}</div>}
      <div className="composer">
        {model && id && <button className="round" onClick={() => setPicking(true)} aria-label={t('Change model')}><I n="spark" /></button>}
        <button className="round" onClick={() => file.current?.click()} aria-label={t('Add image')}><I n="img" /></button>
        <input ref={file} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(e) => (void pick(e.target.files), (e.target.value = ''))} />
        <textarea ref={area} className="field" rows={1} value={text} placeholder={busy ? t('Steer this turn…') : t('Message…')} onChange={(e) => setText(e.target.value)} onPaste={(e) => { if (e.clipboardData.files.length) (e.preventDefault(), void pick(e.clipboardData.files)) }} />
        {canDictate && <button className={dict.on ? 'round rec' : 'round'} onClick={() => (dict.on ? dict.stop() : dict.start(text))} aria-label={t('Speak')}><I n="mic" /></button>}
        {busy && !text.trim() && id
          ? <button key="stop" className="round stop" onClick={() => link.call('chats:interrupt', id).catch(err)} aria-label={t('Stop')}><I n="stop" /></button>
          : <button key="send" className="round send" disabled={sending || (!text.trim() && !imgs.length)} onClick={go} aria-label={t('Send')}><I n="up" /></button>}
      </div>
      {picking && model && id && <Models id={id} cur={model} close={() => setPicking(false)} />}
    </div>
  )
}

/** Fullscreen: every agent account's models; tap one to switch this chat, the current one shows its efforts. */
function Models({ id, cur, close }: { id: string; cur: ModelChoice; close: () => void }) {
  const [list, , error] = useLive(() => link.call<RemoteAccount[]>('remote:models'), [], [], 'models')
  const set = (m: ModelChoice) => link.call('chats:model', id, m).catch(err)
  const pick = (a: RemoteAccount, m: RemoteAccount['models'][number]) => {
    const effort = m.efforts.includes(cur.effort) ? cur.effort : m.efforts.includes('high') ? 'high' : m.efforts[0] ?? 'medium'
    void set({ accountId: a.id, model: m.id, effort }).then(exit)
  }
  const [out, exit] = useExit(close, 340)
  return (
    <div className={out ? 'full out' : 'full'} role="dialog" aria-label={t('Change model')}>
      <Top title={t('Model')} back={exit} />
      <main className="body">
        {!list && !error && <p className="empty">{t('Loading…')}</p>}
        {error && <p className="empty">{/not available from a phone/.test(error) ? t('Update those guys on your computer to pick models here.') : error}</p>}
        {list?.map((a) => (
          <section key={a.id}>
            <div className="sec">{list.filter((x) => x.provider === a.provider).length > 1 ? `${AGENT_NAME[a.provider]} · ${a.label}` : AGENT_NAME[a.provider]}</div>
            {a.models.map((m) => {
              const on = cur.accountId === a.id && cur.model === m.id
              return (
                <div key={m.id} className={on ? 'r mdl on' : 'r mdl'}>
                  <button className="t" onClick={() => (on ? exit() : pick(a, m))}><b>{m.label}</b></button>
                  {on && <I n="check" s />}
                  {on && m.efforts.length > 1 && (
                    <div className="opts">{m.efforts.map((e) => <button key={e} className={cur.effort === e ? 'opt on' : 'opt'} onClick={() => void set({ ...cur, effort: e }).then(exit)}>{e}</button>)}</div>
                  )}
                </div>
              )
            })}
          </section>
        ))}
      </main>
    </div>
  )
}

function NewChat({ projects, initial, close, opened }: { projects: Project[]; initial: string | null; close: () => void; opened: (id: string) => void }) {
  const [pid, setPid] = useState(initial ?? projects[0]?.id ?? QUICK) // the Chats tab's filter, when one is picked
  const [out, exit] = useExit(close)
  return (
    <div className={out ? 'sheet-wrap out' : 'sheet-wrap'} onClick={(e) => e.target === e.currentTarget && exit()}>
      <div className="sheet" role="dialog" aria-label={t('New chat')}>
        <div className="grab" />
        <div className="sheet-top"><h3>{t('New chat')}</h3><button className="ib" onClick={exit} aria-label={t('Close')}><I n="x" /></button></div>
        <div className="pick">{projects.map((p) => <button key={p.id} className={pid === p.id ? 'chip cur' : 'chip'} onClick={() => setPid(p.id)}><span className="dot" style={{ background: `var(${p.color})` }} />{p.name}</button>)}</div>
        <p className="hint">{t("Runs on the model and mode of your last chat there.")}</p>
        <Composer key={pid} pid={pid} onSend={async (text, images) => opened((await link.call<ChatMeta>('remote:newChat', pid, text, images)).id)} />
      </div>
    </div>
  )
}

// ---- settings ----------------------------------------------------------------------------------------------------

const cap = (s: string) => s[0].toUpperCase() + s.slice(1)
const Swatch = ({ p }: { p: Surfaces }) => <span className="swatch" style={{ background: p.bg, borderColor: p.line2 }}><i style={{ background: p.pane }} /><i style={{ background: p.text }} /><i style={{ background: p.icon }} /></span>

/** This phone's look: the computer's, or its own mode and palettes. */
function Settings({ close }: { close: () => void }) {
  const [own, setOwn] = useState(getSkin().own)
  const save = (o: Look | undefined) => (setSkin({ own: o }), setOwn(o))
  const l = own ?? computerLook()
  const pal = <K extends 'light' | 'dark'>(k: K, list: Record<string, Surfaces>) => (
    <>
      <div className="sec">{k === 'light' ? t('Light theme') : t('Dark theme')}</div>
      <div className="skins">
        {Object.entries(list).map(([n, p]) => (
          <button key={n} className={l[k] === n ? 'skin on' : 'skin'} disabled={!own} onClick={() => save({ ...l, [k]: n })}><Swatch p={p} />{cap(n)}</button>
        ))}
      </div>
    </>
  )
  return (
    <>
      <Top title={t('Settings')} back={close} />
      <main className="body set">
        <div className="sec">{t('Appearance')}</div>
        <button className="r" onClick={() => save(own ? undefined : computerLook())}>
          <span className="t"><b>{t('Same as your computer')}</b><span className="m">{t('Follows the theme set in those guys on your computer.')}</span></span>
          <span className={own ? 'sw-tog' : 'sw-tog on'} />
        </button>
        <div className={own ? 'seg' : 'seg off'}>
          {(['auto', 'light', 'dark'] as const).map((m) => <button key={m} className={l.mode === m ? 'cur' : ''} disabled={!own} onClick={() => save({ ...l, mode: m })}>{m === 'auto' ? t('Auto') : m === 'light' ? t('Light') : t('Dark')}</button>)}
        </div>
        {pal('light', LIGHT_THEMES)}
        {pal('dark', DARK_THEMES)}
        <Usage />
        <Power />
      </main>
    </>
  )
}

/** Sleep or shut down the computer; asks first, since nothing on the phone can wake it back up. */
function Power() {
  const go = (what: 'sleep' | 'shutdown') => {
    if (confirm(what === 'sleep' ? t('Put your computer to sleep? Phone access stops until it wakes up.') : t('Shut down your computer? Phone access stops until it is turned back on.')))
      void link.call('remote:power', what).catch((e) => alert(String(e?.message ?? e)))
  }
  return (
    <>
      <div className="sec">{t('Computer')}</div>
      <button className="r" onClick={() => go('sleep')}><span className="t"><b>{t('Sleep')}</b></span></button>
      <button className="r" onClick={() => go('shutdown')}><span className="t"><b style={{ color: 'var(--err)' }}>{t('Shut down')}</b></span></button>
    </>
  )
}

/** Plan usage per agent account, as the computer's Usage popup shows it; asks the agents again on open. */
function Usage() {
  const [accounts] = useLive(() => link.call<RemoteAccount[]>('remote:models'), [], [], 'models')
  const [limits] = useLive(() => link.call<Record<string, RateLimit>>('limits:get'), ['limits'], [], 'limits')
  const [updating, setUpdating] = useState(true)
  useEffect(() => void link.call('limits:refresh').catch(() => {}).finally(() => setUpdating(false)), [])
  return (
    <>
      <div className="sec">{t('Usage')}{updating && <small> · {t('updating…')}</small>}</div>
      {accounts?.map((a) => {
        const rows = Object.values(limits ?? {}).filter((l) => l.accountId === a.id)
        return (
          <div key={a.id} className="r use">
            <span className="t"><b>{AGENT_NAME[a.provider]}{accounts.filter((x) => x.provider === a.provider).length > 1 ? ` · ${a.label}` : ''}</b>
              {rows.length ? rows.map((l) => {
                const v = l.utilization != null ? Math.round(l.utilization * 100) : null
                return (
                  <span key={l.kind} className="bar">
                    <span className="k">{limitLabel(l.kind)}</span>
                    <span className="track"><i style={{ width: `${v ?? 0}%`, background: v != null && v >= 90 ? 'var(--err)' : v != null && v >= 70 ? 'var(--warn)' : 'var(--brand)' }} /></span>
                    <b>{v != null ? `${v}%` : l.status}</b>
                    {l.resetsAt && <span className="m">{t('resets {date}', { date: new Date(l.resetsAt * 1000).toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }) })}</span>}
                  </span>
                )
              }) : <span className="m">{a.provider === 'opencode' ? t('No plan limits reported.') : t('Shows up after the first reply.')}</span>}
            </span>
          </div>
        )
      })}
    </>
  )
}

// ---- files -------------------------------------------------------------------------------------------------------

function Files({ projects, open }: { projects: Project[]; open: (f: RemoteFile) => void }) {
  const [pid, setPid] = useState<string | null>(null)
  const [files, , error] = useLive(() => link.call<RemoteFile[]>('remote:files'), ['chat:busy'], [], 'files')
  const list = (files ?? []).filter((f) => !pid || f.pid === pid)
  const has = new Set((files ?? []).map((f) => f.pid))
  return (
    <>
      <Root title={t('Files')}>
        <Chips projects={projects.filter((p) => has.has(p.id))} cur={pid} set={setPid} />
        {!files && !error && <p className="empty">{t('Loading…')}</p>}
        {error && <p className="empty">{error}</p>}
        {files && !list.length && <p className="empty">{t('Nothing here yet. Files agents save for you show up here.')}</p>}
        {list.map((f) => (
          <button key={f.pid + f.name} className="r" onClick={() => open(f)}>
            {isImage(f.name) ? <Thumb f={f} /> : <Ext name={f.name} />}
            <span className="t"><b>{f.name.split('/').pop()}</b><span className="m">{projName(projects, f.pid)} · {size(f.size)}</span></span>
            <time>{ago(f.ts)}</time>
          </button>
        ))}
      </Root>
    </>
  )
}
function Thumb({ f }: { f: RemoteFile }) {
  const u = useBlobUrl(f.size < 3_000_000 ? outUrl(f.pid, f.name) : null, f.name, f.ts)
  return u ? <img className="thumb" src={u} alt="" /> : <Ext name={f.name} />
}

/** An HTML file, scripts and all, in the relay's sandboxed viewer page (relay/main.ts), which asks for it once loaded. */
function Page({ html, title }: { html: string; title: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  useEffect(() => {
    const ready = (e: MessageEvent) => e.source === ref.current?.contentWindow && e.data === 'tg-view-ready' && ref.current!.contentWindow!.postMessage(html, '*')
    window.addEventListener('message', ready)
    return () => window.removeEventListener('message', ready)
  }, [html])
  return <iframe ref={ref} className="frame" sandbox="allow-scripts allow-popups" src="/view" title={title} />
}

function Viewer({ f, projects, close }: { f: RemoteFile; projects: Project[]; close: () => void }) {
  const [blob, setBlob] = useState<Blob | null>(null)
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const url = useMemo(() => (blob ? URL.createObjectURL(blob) : null), [blob])
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url])
  const ext = extOf(f.name)
  const page = ext === 'html' || ext === 'htm' || ext === 'svg'
  const textual = page || ['md', 'txt', 'csv', 'json', 'log', 'ts', 'js', 'py', 'yml', 'yaml', 'toml'].includes(ext)
  useEffect(() => {
    void fetchBlob(outUrl(f.pid, f.name), f.name, f.ts).then(async (b) => (setBlob(b), textual && setText(await b.text())), (e) => setError(String(e?.message ?? e)))
  }, [f.pid, f.name, f.ts])
  const name = f.name.split('/').pop()!
  const share = async () => {
    if (!blob) return
    const file = new File([blob], name, { type: mimeOf(name) })
    if (navigator.canShare?.({ files: [file] })) return navigator.share({ files: [file] }).catch(() => {})
    const a = document.createElement('a')
    a.href = url!
    a.download = name
    a.click()
  }
  let view: ReactNode = <p className="empty">{t('Loading…')}</p>
  if (error) view = <p className="empty">{error}</p>
  else if (url && isImage(name) && ext !== 'svg') view = <div className="pinch"><img src={url} alt={name} /></div>
  else if (page && text != null) view = <Page html={text} title={name} />
  else if (url && ext === 'pdf') view = <iframe className="frame" src={url} title={name} />
  else if (url && /^(video)\//.test(mimeOf(name))) view = <video className="media" src={url} controls playsInline />
  else if (url && /^(audio)\//.test(mimeOf(name))) view = <audio className="media" src={url} controls />
  else if (text != null && ext === 'md') view = <div className="doc md" dangerouslySetInnerHTML={{ __html: md(text) }} />
  else if (text != null) view = <pre className="doc pre">{text.slice(0, 500_000)}</pre>
  else if (url) view = <div className="center"><div><Ext name={name} /><p>{t("This file can't be shown here.")}</p><button className="btn pri" onClick={share}>{t('Open or save')}</button></div></div>
  return (
    <>
      <Top title={name} sub={projName(projects, f.pid)} back={close}><button className="ib" onClick={share} disabled={!blob} aria-label={t('Share')}><I n="share" /></button></Top>
      <main className="body view">{view}</main>
    </>
  )
}

// ---- meetings ----------------------------------------------------------------------------------------------------

const when = (ms: number) => new Date(ms).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })
const mins = (m: Meeting) => (m.endedAt ? `${Math.max(1, Math.round((m.endedAt - m.startedAt) / 60000))} min` : '')

function Meetings({ open }: { open: (id: string) => void }) {
  const [list] = useLive(() => link.call<Meeting[]>('meetings:list'), ['meetings:changed'], [], 'meetings')
  const past = (list ?? []).filter((m) => !m.prep).sort((a, b) => b.startedAt - a.startedAt)
  return (
    <>
      <Root title={t('Meetings')}>
        {!list && <p className="empty">{t('Loading…')}</p>}
        {list && !past.length && <p className="empty">{t('No meetings recorded yet.')}</p>}
        {past.map((m) => (
          <button key={m.id} className="r" onClick={() => open(m.id)}>
            <span className="dot" />
            <span className="t"><b>{m.title || t('Untitled meeting')}</b><span className="m">{[m.label, mins(m), m.chatIds?.summary ? t('summarized') : ''].filter(Boolean).join(' · ')}</span></span>
            <time>{ago(m.startedAt)}</time>
          </button>
        ))}
      </Root>
    </>
  )
}

function MeetingView({ id, close }: { id: string; close: () => void }) {
  type M = { meta: Meeting; transcript: string; notes: string; summary: string; snapshots: string[]; actions: StoredItem[] | null }
  const [m] = useLive(() => link.call<M>('meetings:get', id), ['meetings:changed'], [id], `meeting:${id}`)
  const [seg, setSeg] = useState<'summary' | 'transcript' | 'notes'>('summary')
  const [shot, setShot] = useState<string | null>(null)
  if (!m) return <><Top title="" back={close} /><main className="body"><p className="empty">{t('Loading…')}</p></main></>
  const body = seg === 'summary' ? m.summary : seg === 'transcript' ? m.transcript : m.notes
  return (
    <>
      <Top title={m.meta.title || t('Untitled meeting')} sub={[m.meta.label, when(m.meta.startedAt), mins(m.meta)].filter(Boolean).join(' · ')} back={close} />
      <div className="seg">
        {(['summary', 'transcript', 'notes'] as const).map((s) => <button key={s} className={seg === s ? 'cur' : ''} onClick={() => setSeg(s)}>{s === 'summary' ? t('Summary') : s === 'transcript' ? t('Transcript') : t('Notes')}</button>)}
      </div>
      <main className="body doc">
        {body.trim() ? <div className="md" dangerouslySetInnerHTML={{ __html: md(body) }} /> : <p className="empty">{seg === 'summary' ? t('Not summarized yet.') : t('Nothing here.')}</p>}
        {seg === 'summary' && !!m.snapshots.length && (
          <div className="shots">{m.snapshots.map((s) => <Shot key={s} id={id} file={s} open={() => setShot(s)} />)}</div>
        )}
      </main>
      {shot && <div className="lightbox" onClick={() => setShot(null)}><Shot id={id} file={shot} /></div>}
    </>
  )
}
function Shot({ id, file, open }: { id: string; file: string; open?: () => void }) {
  const u = useBlobUrl(meetUrl(id, file), file)
  return <button className="shot" onClick={open}>{u && <img src={u} alt={file} />}</button>
}

// ---- tasks -------------------------------------------------------------------------------------------------------

function Tasks() {
  const [mine, reload] = useLive(() => link.call<Task[]>('tasks:list'), ['meetings:changed'], [], 'tasks')
  const [issues] = useLive(() => link.call<{ tasks: Task[] }>('tasks:issues').then((r) => r.tasks).catch(() => [] as Task[]), [], [], 'issues')
  const all = [...(mine ?? []), ...(issues ?? [])]
  const open = all.filter((x) => !x.done)
  const done = all.filter((x) => x.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)).slice(0, 15)
  const row = (x: Task) => {
    const ro = x.source === 'jira' || x.source === 'linear'
    return (
      <div key={x.key} className={x.done ? 'r done' : 'r'}>
        {ro ? <span className="chk ro" /> : <button className={x.done ? 'chk on' : 'chk'} onClick={() => tick(x, reload)} aria-label={x.done ? t('Mark as not done') : t('Mark as done')}>{x.done && <I n="check" s />}</button>}
        <span className="t"><b>{x.text}</b><span className="m">{[x.ref && <span key="r" className="src">{x.ref}</span>, x.status, x.due && t('due {date}', { date: x.due }), x.label].filter(Boolean).map((p, i) => <span key={i}>{i > 0 && ' · '}{p}</span>)}</span></span>
      </div>
    )
  }
  return (
    <>
      <Root title={t('Tasks')} sub={mine ? t('{n} open', { n: open.length }) : undefined}>
        {!mine && <p className="empty">{t('Loading…')}</p>}
        {open.map(row)}
        {!!done.length && <div className="sec">{t('Done')}</div>}
        {done.map(row)}
        {mine && !all.length && <p className="empty">{t('No tasks.')}</p>}
      </Root>
    </>
  )
}
