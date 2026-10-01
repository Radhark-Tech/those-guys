import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useApp, set, acct, acctLogo, modelLabel, defaultModel, toast } from '../state/store'
import { openMeeting, refreshMeetings, startMeeting, meetingChat, discussMeeting, loadChat } from '../state/actions'
import { popAt, confirmDlg } from '../ui'
import { call, errText } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane, md } from '../panes/ChatPane'
import { MEETING_LANGS, type Meeting, type MeetingLang, type ModelChoice } from '../../../shared/types'

const LANG_KEY = 'tg.meetLang'
const MODEL_KEY = 'tg.meetModel'
const stored = <T,>(k: string): T | null => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null')
  } catch {
    return null
  }
}
const keep = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v))
  } catch {}
}
const when = (at: number) => new Date(at).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const length = (m: Meeting) => (m.endedAt ? ` · ${Math.max(1, Math.round((m.endedAt - m.startedAt) / 60_000))} min` : '')
const Icon = ({ d }: { d: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>

/** Recorded meetings, newest first; one opens with its transcript, its summary and a chat about it. */
export function MeetingsView() {
  const list = useApp((s) => s.meetings)
  const sel = useApp((s) => s.meetSel)
  const live = useApp((s) => s.meetLive)
  useEffect(() => void refreshMeetings(), [])
  const cur = list.find((m) => m.id === sel.id)
  return (
    <div className="view skills wf">
      <nav className="slist" aria-label="Meetings">
        <div className="shead">
          <b>Meetings</b>
          <button className="plus" title="Record a meeting" aria-label="Record a meeting" onClick={() => set({ meetSel: { id: 'new' } })}>+</button>
        </div>
        <div className="sscroll">
          {list.map((m) => (
            <button key={m.id} className="sess" aria-current={sel.id === m.id} onClick={() => openMeeting(m.id)}>
              <span className={`led ${live?.id === m.id ? 'busy' : m.chatIds.summary ? 'on' : 'off'}`} style={{ ['--sc' as any]: `var(${live?.id === m.id ? '--err' : '--db'})` }} />
              <span className="nm">{m.title}<em>{live?.id === m.id ? 'Recording' : `${when(m.startedAt)}${length(m)}`}</em></span>
            </button>
          ))}
          {!list.length && <p className="sempty">No meetings yet.</p>}
        </div>
        <div className="sfoot"><span title="One folder per meeting with transcript.md and summary.md. Any chat can read them.">~/those-guys/meetings</span></div>
      </nav>
      {sel.id === 'new' ? (
        <Start key={sel.title ?? ''} title={sel.title} />
      ) : cur ? (
        <Detail key={cur.id} m={cur} />
      ) : (
        <div className="welcome">
          <div>
            <p>Record a meeting: what this Mac plays and what you say, transcribed on this Mac.<br />Nothing joins the call, and the audio isn’t kept.</p>
            <button className="btn go" onClick={() => (live ? openMeeting(live.id) : set({ meetSel: { id: 'new' } }))}>{live ? 'Open the recording' : 'Record a meeting'}</button>
          </div>
        </div>
      )}
    </div>
  )
}

function Start({ title: initial }: { title?: string }) {
  const live = useApp((s) => s.meetLive)
  const [title, setTitle] = useState(initial ?? '')
  const [lang, setLang] = useState<MeetingLang>(() => stored<MeetingLang>(LANG_KEY) ?? 'pt-BR')
  const [busy, setBusy] = useState(false)
  const go = async () => {
    if (busy || live) return
    setBusy(true)
    keep(LANG_KEY, lang)
    await startMeeting(title, lang)
    setBusy(false)
  }
  return (
    <div className="wmain">
      <div className="tbar"><b>New meeting</b><span className="grow" /></div>
      {live && (
        <div className="wban warn">
          A meeting is being recorded. Stop it to start another.
          <button className="btn" onClick={() => openMeeting(live.id)}>Open it</button>
        </div>
      )}
      <div className="wbody mbody solo">
        <div className="wform mstart">
          <label className="wl">Name
            <input autoFocus value={title} placeholder="Weekly sync" onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
          </label>
          <div className="wl">Language
            <div className="seg" role="radiogroup">
              {(Object.keys(MEETING_LANGS) as MeetingLang[]).map((k) => (
                <button key={k} role="radio" aria-checked={lang === k} onClick={() => setLang(k)}>{MEETING_LANGS[k]}</button>
              ))}
            </div>
            <small>Transcribed on this Mac in one language. The first meeting in a language downloads its speech model.</small>
          </div>
          <div><button className="btn go" disabled={busy || !!live} onClick={go}>Start recording</button></div>
          <p className="mnote">Records what this Mac plays (the others) and your microphone (you). Nothing joins the call, and the audio isn’t kept.</p>
        </div>
      </div>
    </div>
  )
}

function Detail({ m }: { m: Meeting }) {
  const live = useApp((s) => (s.meetLive?.id === m.id ? s.meetLive : null))
  const sel = useApp((s) => s.meetSel)
  const chat = useApp((s) => (sel.chatId ? s.chats[sel.chatId] : undefined))
  const summaryBusy = useApp((s) => !!(m.chatIds.summary && s.chats[m.chatIds.summary]?.busy))
  const project = useApp((s) => s.projects.find((p) => p.id === s.active))
  const [doc, setDoc] = useState<{ transcript: string; summary: string } | null>(null)
  const [tab, setTab] = useState<'transcript' | 'summary'>('transcript')
  const [model, setModel] = useState<ModelChoice | null>(() => {
    const k = stored<ModelChoice>(MODEL_KEY)
    return k && acct(k.accountId) ? k : defaultModel()
  })

  // the files are the truth: reread on each finished line, when the recording ends and when the summary chat goes idle
  useEffect(() => {
    call('meetings:get', m.id).then(setDoc).catch((err) => toast(errText(err)))
  }, [m.id, live?.n, live?.status, summaryBusy, m.chatIds.summary])
  useEffect(() => {
    if (sel.chatId) void loadChat(sel.chatId)
  }, [sel.chatId])
  const hasSummary = !!doc?.summary
  useEffect(() => setTab(hasSummary ? 'summary' : 'transcript'), [hasSummary])

  const scroller = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && live && tab === 'transcript') el.scrollTop = el.scrollHeight
  }, [doc, live?.vol.me, live?.vol.them, tab])

  const pick = (el: Element) => popAt(el, <ModelPicker latest value={model} onPick={(x) => { setModel(x); keep(MODEL_KEY, x) }} />)
  const withModel = (f: (x: ModelChoice) => void) => (model ? f(model) : toast('Pick an agent first.'))
  const del = () => confirmDlg({
    title: `Delete “${m.title}”?`,
    body: 'Moves its folder (transcript and summary) to the Trash and stops its chats.',
    yes: 'Delete meeting',
    onYes: async () => {
      await call('meetings:delete', m.id).catch((err) => toast(errText(err)))
      set({ meetSel: { id: null } })
    },
  })

  const lines = (doc?.transcript ?? '').replace(/^# .*\n+(_.*_\n+)?/, '')
  const status = live
    ? live.status === 'installing' ? 'Getting the speech model ready…' : live.status === 'stopping' ? 'Finishing the transcript…' : 'Recording'
    : `${when(m.startedAt)}${length(m)} · ${MEETING_LANGS[m.lang]}`
  const side = sel.chatId && chat

  return (
    <div className="wmain">
      <div className="tbar">
        <b>{m.title}</b>
        <small className={live ? 'mrec' : ''}>{live && <span className="led busy" style={{ ['--sc' as any]: 'var(--err)' }} />}{status}</small>
        <span className="grow" />
        {live && <button className="btn go" disabled={live.status === 'stopping'} onClick={() => call('meetings:stop')}>Stop</button>}
        <button className="agent" title="The agent for this meeting’s chats" onClick={(e) => pick(e.currentTarget)}>
          <span className="ag">{model && acctLogo(model.accountId)}</span>
          <span className="agt"><small>{model ? `${modelLabel(model)} · ${model.effort}` : 'Pick an agent'}</small></span>
          <Icon d="M6 9l6 6 6-6" />
        </button>
        <button className="btn" title={live ? 'Ask about what was said so far; the recording keeps going' : 'Ask about this meeting'} onClick={() => withModel((x) => meetingChat(m.id, x, 'live'))}>Ask</button>
        {!live && (m.chatIds.summary
          ? <button className="btn" title="The chat that wrote the summary: ask it for changes" onClick={() => withModel((x) => meetingChat(m.id, x, 'summary'))}>Summary chat</button>
          : <button className="btn" onClick={() => withModel((x) => meetingChat(m.id, x, 'summary', true))}>Summarize</button>)}
        {project && <button className="btn" title={`A new chat in ${project.name} about this meeting`} onClick={() => discussMeeting(m)}>Discuss in {project.name}</button>}
        <button className="btn" onClick={() => call('meetings:reveal', m.id)}>Show folder</button>
        {!live && <button className="btn" onClick={del}>Delete</button>}
      </div>
      {live?.status === 'installing' && <div className="wban warn">Getting the {MEETING_LANGS[m.lang]} speech model ready. The first time downloads it, which can take a minute.</div>}
      <div className={`wbody mbody${side ? '' : ' solo'}`}>
        <div className="mdoc">
          {hasSummary && (
            <div className="seg" role="radiogroup">
              <button role="radio" aria-checked={tab === 'summary'} onClick={() => setTab('summary')}>Summary</button>
              <button role="radio" aria-checked={tab === 'transcript'} onClick={() => setTab('transcript')}>Transcript</button>
            </div>
          )}
          <div className="mtx" ref={scroller}>
            {tab === 'summary' ? md(doc?.summary ?? '') : (
              <>
                {lines.trim() ? md(lines.trimEnd()) : !live?.vol.me && !live?.vol.them && <p className="sempty">{live ? 'Listening…' : 'Nothing was transcribed.'}</p>}
                {live?.vol.them && <div className="vol"><b>Them</b>: {live.vol.them}</div>}
                {live?.vol.me && <div className="vol"><b>Me</b>: {live.vol.me}</div>}
              </>
            )}
          </div>
        </div>
        {side && (
          <section className="pane focus wrun">
            <header className="ph">
              <button className="pa" title="Close the chat" aria-label="Close the chat" onClick={() => openMeeting(m.id)}><Icon d="M18 6L6 18M6 6l12 12" /></button>
              <b>{chat.meta.title}</b>
              <span className="pmeta">{modelLabel(chat.meta.model)}</span>
            </header>
            <ChatPane pid={chat.meta.projectId} chatId={sel.chatId!} focused />
          </section>
        )}
      </div>
    </div>
  )
}
