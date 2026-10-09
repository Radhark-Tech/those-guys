import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useApp, set, acct, acctLogo, modelLabel, defaultModel, effortLabel, shown, toast } from '../state/store'
import { openMeeting, refreshMeetings, startMeeting, meetingChat, discussMeeting, loadChat } from '../state/actions'
import { popAt, closePop, confirmDlg, NewButton } from '../ui'
import { useShallow } from 'zustand/react/shallow'
import { call, errText, isWin } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane, md } from '../panes/ChatPane'
import { bubbles } from './bubbles'
import { tint, ComingUp, CalendarSettings, EventLine, EventNotes } from './Calendar'
import { MEETING_LANGS, type Meeting, type MeetingLang, type MicList, type ModelChoice, type SlackChannel } from '../../../shared/types'
import { t, dateLocale, getLang } from '../../../shared/i18n'

const LANG_KEY = 'tg.meetLang'
const MODEL_KEY = 'tg.meetModel'
const MIC_KEY = 'tg.meetMic'
const GROUP_KEY = 'tg.meetByLabel' // the list grouped by label instead of by date
export const stored = <T,>(k: string): T | null => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null')
  } catch {
    return null
  }
}
export const keep = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v))
  } catch {}
}
const when = (at: number) => new Date(at).toLocaleString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const length = (m: Meeting) => (m.endedAt ? ` · ${Math.max(1, Math.round((m.endedAt - m.startedAt) / 60_000))} min` : '')
/** How loud a side is right now (peak, square-rooted so speech doesn't look faint). */
const Meter = ({ me, v }: { me?: boolean; v: number }) => (
  <span className="meter" title={me ? t('What the recorder hears from your microphone') : t('What the recorder hears from this Mac')}>
    <small>{me ? t('Me') : t('Them')}</small>
    <i><b style={{ width: `${Math.min(100, Math.sqrt(v) * 100)}%` }} /></i>
  </span>
)
const Meters = () => {
  const l = useApp((s) => s.meetLevel)
  return <span className="meters"><Meter me v={l.me} /><Meter v={l.them} /></span>
}
/* ---------- labels: who a meeting is for ---------- */

/** Every label used so far, plus Personal. */
const useLabels = () => useApp(useShallow((s) => [...new Set([...s.meetings.flatMap((m) => (m.label ? [m.label] : [])).sort((a, b) => a.localeCompare(b)), 'Personal'])]))
/** "acme" typed again is the Acme already there (Personal also by its shown name). */
const canon = (labels: string[], v: string) => labels.find((l) => [l, shown(l)].some((x) => x.toLowerCase() === v.trim().toLowerCase())) ?? v.trim()

function LabelPicker({ value, onType, onPick, onEnter, autoFocus }: { value: string; onType: (v: string) => void; onPick: (v: string) => void; onEnter?: () => void; autoFocus?: boolean }) {
  const labels = useLabels()
  return (
    <>
      <input autoFocus={autoFocus} value={value} placeholder={t('Company or Personal')} onChange={(e) => onType(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') onEnter?.(); if (e.key === 'Escape') closePop() }} />
      <div className="mlabs">
        {labels.map((l) => (
          <button key={l} type="button" className="mchip" style={tint(l)} aria-pressed={l === canon(labels, value)} onClick={() => onPick(l === canon(labels, value) ? '' : shown(l))}>{shown(l)}</button>
        ))}
      </div>
    </>
  )
}

/** The header chip's popover: pick a label, type a new one, or clear it. */
function LabelEdit({ m }: { m: Meeting }) {
  const labels = useLabels()
  const [v, setV] = useState(m.label ? shown(m.label) : '')
  const save = (x: string) => {
    closePop()
    call('meetings:label', m.id, canon(labels, x)).catch((err) => toast(errText(err)))
  }
  return (
    <div className="mlabedit">
      <LabelPicker autoFocus value={v} onType={setV} onPick={save} onEnter={() => save(v)} />
      {m.label && <button className="btn" onClick={() => save('')}>{t('Remove label')}</button>}
    </div>
  )
}

/* ---------- Slack: the meeting's card and its summary in the thread, only when asked ---------- */

const CHANNEL_KEY = 'tg.slackChannel' // the channel last used per label ('' = any)
/** #channel, or @person: their DM channel ids start with D. */
const slackTag = (s: { name: string; person?: boolean; channel?: string }) => (s.person || s.channel?.startsWith('D') ? '@' : '#') + s.name

function SlackSend({ m }: { m: Meeting }) {
  const [status, setStatus] = useState<{ team: string } | null | undefined>(undefined)
  const [channels, setChannels] = useState<SlackChannel[] | null>(null)
  const [ch, setCh] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const [peopleErr, setPeopleErr] = useState<string>()
  const last = stored<Record<string, string>>(CHANNEL_KEY) ?? {}
  const loadChannels = () =>
    Promise.all([call('slack:channels'), call('slack:people').catch((e) => (setPeopleErr(errText(e)), [] as SlackChannel[]))])
      .then(([chans, people]) => {
        const list = [...chans, ...people]
        setChannels(list)
        const want = last[m.label ?? ''] ?? last['']
        setCh(list.some((c) => c.id === want) ? want : '')
      })
      .catch((e) => setErr(errText(e)))
  useEffect(() => {
    call('slack:status').then((s) => {
      setStatus(s)
      if (s) loadChannels()
    })
  }, [])
  const run = async (f: () => Promise<void>) => {
    setBusy(true)
    setErr(undefined)
    try {
      await f()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const connect = () => run(async () => {
    setStatus(await call('slack:connect', token))
    setToken('')
    await loadChannels()
  })
  const send = () => run(async () => {
    const c = channels?.find((x) => x.id === ch)
    if (!c) return
    const r = await call('meetings:slack', m.id, c.id, c.name)
    keep(CHANNEL_KEY, { ...last, [m.label ?? '']: c.id, '': c.id })
    closePop()
    toast(r.image ? t('Sent to {to}.', { to: slackTag(c) }) : t('Sent to {to}, without the card: Slack didn’t take the image in time.', { to: slackTag(c) }))
  })
  const createApp = async () => window.open(`https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(await call('slack:manifest'))}`)
  const copyManifest = async () => {
    await navigator.clipboard.writeText(await call('slack:manifest'))
    toast(t('Manifest copied: in Slack, Create New App → From a manifest, and paste it.'))
  }

  if (status === undefined) return <div className="mslack"><small>{t('Checking Slack…')}</small></div>
  if (!status) {
    return (
      <div className="mslack">
        <b>{t('Connect Slack')}</b>
        <ol>
          <li>
            <div className="mrow"><button className="btn" onClick={createApp}>{t('Create the Slack app')}</button><button className="mlink" onClick={copyManifest}>{t('or copy its manifest')}</button></div>
            <small>{t('Slack opens with it filled in: pick the workspace, Create, then Install to Workspace.')}</small>
          </li>
          <li>{t('From {page}, copy the {token} (it starts with xoxb-) and paste it here.').split(/\{(page|token)\}/).map((x, i) => (i % 2 ? <b key={i}>{x === 'page' ? 'OAuth & Permissions' : 'Bot User OAuth Token'}</b> : x))}</li>
        </ol>
        <input type="password" autoFocus placeholder="xoxb-…" value={token} onChange={(e) => setToken(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && token.trim() && connect()} />
        <div className="mrow"><button className="btn go" disabled={busy || !token.trim()} onClick={connect}>{busy ? t('Connecting…') : t('Connect')}</button></div>
        <small>{t('Kept encrypted in your Keychain. Posts appear as the Those guys app.')}</small>
        {err && <p className="bad">{err}</p>}
      </div>
    )
  }
  return (
    <div className="mslack">
      <div className="mrow"><b>{t('Send to Slack')}</b><span className="grow" /><small>{status.team}</small></div>
      {!!m.slack?.length && <small>{t('Already sent to {to}.', { to: m.slack.map(slackTag).join(', ') })}</small>}
      <select value={ch} disabled={!channels} onChange={(e) => setCh(e.target.value)} aria-label={t('Slack channel or person')}>
        <option value="">{channels ? t('Pick a channel or person') : t('Loading channels…')}</option>
        <optgroup label={t('Channels')}>
          {channels?.filter((c) => !c.person).map((c) => <option key={c.id} value={c.id}>#{c.name}{c.private ? ` (${t('private')})` : ''}</option>)}
        </optgroup>
        {channels?.some((c) => c.person) && (
          <optgroup label={t('People')}>
            {channels.filter((c) => c.person).map((c) => <option key={c.id} value={c.id}>@{c.name}</option>)}
          </optgroup>
        )}
      </select>
      <small>{t('Posts a card with the meeting’s name, and its summary in the thread. Private channels need /invite @Those guys first; people get it as a DM from the app.')}</small>
      {peopleErr && <small>{t('No people to pick: {error}', { error: peopleErr })}</small>}
      <div className="mrow">
        <button className="btn go" disabled={busy || !ch} onClick={send}>{busy ? t('Sending…') : t('Send')}</button>
        <span className="grow" />
        <button className="mlink" onClick={() => call('slack:disconnect').then(() => setStatus(null))}>{t('Disconnect Slack')}</button>
      </div>
      {err && <p className="bad">{err}</p>}
    </div>
  )
}

const Icon = ({ d }: { d: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>

/** Recorded meetings, newest first; one opens with its transcript, its summary and a chat about it. */
export function MeetingsView() {
  const list = useApp((s) => s.meetings)
  const sel = useApp((s) => s.meetSel)
  const liveId = useApp((s) => s.meetLive?.id)
  const hasCal = useApp((s) => !!s.cal?.accounts.length) && !isWin
  useEffect(() => void refreshMeetings(), [])
  const cur = list.find((m) => m.id === sel.id)
  // By date: one list, newest first. By label: a group per label (A–Z, unlabeled last), newest first in each.
  const [byLabel, setByLabel] = useState(() => stored<boolean>(GROUP_KEY) ?? false)
  const group = (v: boolean) => { setByLabel(v); keep(GROUP_KEY, v) }
  const groups: [string, Meeting[]][] = byLabel
    ? [...new Set(list.map((m) => m.label ?? ''))].sort((a, b) => (!a ? 1 : !b ? -1 : shown(a).localeCompare(shown(b)))).map((l) => [l, list.filter((m) => (m.label ?? '') === l)])
    : [['', list]]
  const row = (m: Meeting) => (
    <button key={m.id} className="sess" aria-current={sel.id === m.id} onClick={() => openMeeting(m.id)}>
      <span className={`led ${liveId === m.id ? 'busy' : m.chatIds.summary ? 'on' : 'off'}`} style={{ ['--sc' as any]: `var(${liveId === m.id ? '--err' : '--db'})` }} />
      <span className="nm">{shown(m.title)}<em>{liveId === m.id ? t('Recording') : `${when(m.startedAt)}${length(m)}`}</em></span>
      {m.label && !byLabel && <span className="chip" style={tint(m.label)}>{shown(m.label)}</span>}
    </button>
  )
  return (
    <div className="view skills wf">
      <nav className="slist" aria-label={t('Meetings')}>
        <div className="shead">
          <b>{t('Meetings')}</b>
          {!isWin && <NewButton title={t('Record a meeting')} onClick={() => set({ meetSel: { id: 'new' } })} />}
        </div>
        {list.length > 0 && (
          <div className="sfilt" role="tablist" aria-label={t('Group meetings')}>
            <button role="tab" aria-selected={!byLabel} onClick={() => group(false)}>{t('Date')}</button>
            <button role="tab" aria-selected={byLabel} onClick={() => group(true)}>{t('Label')}</button>
          </div>
        )}
        <div className="sscroll">
          {groups.map(([label, ms]) => byLabel
            ? <div key={label} className="sgroup"><div className="sh" style={tint(label || undefined)}>{label ? shown(label) : t('No label')} <small>{ms.length}</small></div>{ms.map(row)}</div>
            : ms.map(row))}
          {!list.length && <p className="sempty">{t('No meetings yet.')}</p>}
        </div>
        <div className="sfoot"><span title={t('One folder per meeting with transcript.md and summary.md. Any chat can read them.')}>~/those-guys/meetings</span></div>
      </nav>
      {sel.id === 'new' ? (
        <Start key={sel.title ?? ''} title={sel.title} />
      ) : cur ? (
        <Detail key={cur.id} m={cur} />
      ) : hasCal ? (
        <ComingUp />
      ) : (
        <div className="welcome">
          <div>
            {isWin ? (
              <p>{t('Recording meetings needs the Mac app for now.')}<br />{t('Meetings recorded there show up here once Sync is on (Profile → Sync).')}</p>
            ) : (
              <>
                <p>{t('Record a meeting: what this Mac plays and what you say, transcribed on this Mac.')}<br />{t('Nothing joins the call, and the audio isn’t kept.')}</p>
                <button className="btn go" onClick={() => (liveId ? openMeeting(liveId) : set({ meetSel: { id: 'new' } }))}>{liveId ? t('Open the recording') : t('Record a meeting')}</button>
                <div className="cwel"><CalendarSettings /></div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function Start({ title: initial }: { title?: string }) {
  const liveId = useApp((s) => s.meetLive?.id)
  const [title, setTitle] = useState(initial ?? '')
  const [lang, setLang] = useState<MeetingLang>(() => stored<MeetingLang>(LANG_KEY) ?? (getLang() === 'pt-BR' ? 'pt-BR' : 'en-US'))
  const [busy, setBusy] = useState(false)
  const [mics, setMics] = useState<MicList | null>(null)
  const [mic, setMic] = useState(() => stored<string>(MIC_KEY) ?? '')
  const [label, setLabel] = useState('')
  const labels = useLabels()
  // asked again on focus: headsets and iPhones come and go
  const loadMics = () => void call('meetings:mics').then(setMics).catch(() => {})
  useEffect(loadMics, [])
  const picked = mics?.list.some((m) => m.uid === mic) ? mic : '' // a mic that's gone falls back to the default
  const fallback = mics?.list.find((m) => m.uid === mics.default)?.name
  const go = async () => {
    if (busy || liveId) return
    setBusy(true)
    keep(LANG_KEY, lang)
    keep(MIC_KEY, picked)
    await startMeeting(title, lang, picked || undefined, canon(labels, label) || undefined)
    setBusy(false)
  }
  return (
    <div className="wmain">
      <div className="tbar"><b>{t('New meeting')}</b><span className="grow" /></div>
      {liveId && (
        <div className="wban warn">
          {t('A meeting is being recorded. Stop it to start another.')}
          <button className="btn" onClick={() => openMeeting(liveId)}>{t('Open it')}</button>
        </div>
      )}
      <div className="wbody mbody solo">
        <div className="wform mstart">
          <label className="wl">{t('Name')}
            <input autoFocus value={title} placeholder={t('Optional: the summary names it')} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
          </label>
          <div className="wl">{t('Label')}
            <LabelPicker value={label} onType={setLabel} onPick={setLabel} onEnter={go} />
            <small>{t('Who it’s for, optional: pick one you used before or type a new one. Agents see it too.')}</small>
          </div>
          <div className="wl">{t('Language')}
            <div className="seg" role="radiogroup">
              {(Object.keys(MEETING_LANGS) as MeetingLang[]).map((k) => (
                <button key={k} role="radio" aria-checked={lang === k} onClick={() => setLang(k)}>{MEETING_LANGS[k]}</button>
              ))}
            </div>
            <small>{t('Transcribed on this Mac in one language. The first meeting in a language downloads its speech model.')}</small>
          </div>
          <label className="wl">{t('Microphone')}
            <select value={picked} onFocus={loadMics} onChange={(e) => setMic(e.target.value)}>
              <option value="">{t('System default')}{fallback ? ` · ${fallback}` : ''}</option>
              {mics?.list.map((m) => <option key={m.uid} value={m.uid}>{m.name}</option>)}
            </select>
            <small>{picked ? t('Read straight from this mic, without echo cancellation: wear headphones if the others come out of the speakers.') : t('Follows the Mac’s input setting, with echo cancellation.')}</small>
          </label>
          <div><button className="btn go" disabled={busy || !!liveId || isWin} title={isWin ? t('Recording needs the Mac app for now') : undefined} onClick={go}>{t('Start recording')}</button></div>
          <p className="mnote">{t('Records what this Mac plays (the others) and your microphone (you). Nothing joins the call, and the audio isn’t kept.')}</p>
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

  // read when opened, when the recording ends and when the summary chat goes idle; lines finished meanwhile stream in
  useEffect(() => {
    call('meetings:get', m.id).then(setDoc).catch((err) => toast(errText(err)))
  }, [m.id, live?.status, summaryBusy, m.chatIds.summary])
  const [streamed, setStreamed] = useState<string[]>([]) // kept past the stop until the reread file has them
  useEffect(() => {
    if (live) setStreamed(live.lines)
  }, [live?.lines])
  useEffect(() => {
    if (sel.chatId) void loadChat(sel.chatId)
  }, [sel.chatId])
  const hasSummary = !!doc?.summary
  useEffect(() => setTab(hasSummary ? 'summary' : 'transcript'), [hasSummary])

  const vol = live?.vol
  const said = useMemo(() => bubbles(doc?.transcript ?? '', streamed, vol ?? { me: '', them: '' }), [doc?.transcript, streamed, vol])
  // follows the conversation while you're at the bottom; scrolling up to reread stops that until you're back
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(!!live)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current && tab === 'transcript') el.scrollTop = el.scrollHeight
  }, [doc, streamed, live?.vol.me, live?.vol.them, tab])

  const pick = (el: Element) => popAt(el, <ModelPicker latest value={model} onPick={(x) => { setModel(x); keep(MODEL_KEY, x) }} />)
  const withModel = (f: (x: ModelChoice) => void) => (model ? f(model) : toast(t('Pick an agent first.')))
  const del = () => confirmDlg({
    title: t('Delete “{name}”?', { name: shown(m.title) }),
    body: t('Moves its folder (transcript and summary) to the Trash and stops its chats.'),
    yes: t('Delete meeting'),
    onYes: async () => {
      await call('meetings:delete', m.id).catch((err) => toast(errText(err)))
      set({ meetSel: { id: null } })
    },
  })

  const status = live
    ? live.status === 'installing' ? t('Getting the speech model ready…') : live.status === 'stopping' ? t('Finishing the transcript…') : t('Recording')
    : `${when(m.startedAt)}${length(m)} · ${MEETING_LANGS[m.lang]}`
  const side = sel.chatId && chat

  return (
    <div className="wmain">
      <div className="tbar">
        <b>{shown(m.title)}</b>
        <button className="mchip" style={tint(m.label)} title={t('Who this meeting is for')} onClick={(e) => popAt(e.currentTarget, <LabelEdit m={m} />)}>{m.label ? shown(m.label) : t('Add label')}</button>
        <small className={live ? 'mrec' : ''}>{live && <span className="led busy" style={{ ['--sc' as any]: 'var(--err)' }} />}{status}</small>
        {live?.status === 'recording' && <Meters />}
        <span className="grow" />
        {live && <button className="btn go" disabled={live.status === 'stopping'} onClick={() => call('meetings:stop')}>{t('Stop')}</button>}
        <button className="agent" title={t('The agent for this meeting’s chats')} onClick={(e) => pick(e.currentTarget)}>
          <span className="ag">{model && acctLogo(model.accountId)}</span>
          <span className="agt"><small>{model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : t('Pick an agent')}</small></span>
          <Icon d="M6 9l6 6 6-6" />
        </button>
        <button className="btn" title={live ? t('Ask about what was said so far; the recording keeps going') : t('Ask about this meeting')} onClick={() => withModel((x) => meetingChat(m.id, x, 'live'))}>{t('Ask')}</button>
        {!live && (m.chatIds.summary
          ? <button className="btn" title={t('The chat that wrote the summary: ask it for changes')} onClick={() => withModel((x) => meetingChat(m.id, x, 'summary'))}>{t('Summary chat')}</button>
          : <button className="btn" onClick={() => withModel((x) => meetingChat(m.id, x, 'summary', true))}>{t('Summarize')}</button>)}
        {project && <button className="btn" title={t('A new chat in {project} about this meeting', { project: project.name })} onClick={() => discussMeeting(m)}>{t('Discuss in {project}', { project: project.name })}</button>}
        {!live && (
          <button className="btn" disabled={!hasSummary} title={hasSummary ? t('Post its card and summary to a Slack channel') : t('Summarize it first: the summary goes in the Slack thread')}
            onClick={(e) => popAt(e.currentTarget, <SlackSend m={m} />)}>{t('Send to Slack')}</button>
        )}
        {!live && m.event && (
          <button className="btn" disabled={!hasSummary || !m.event.editable}
            title={!m.event.editable ? t('Only the organizer can change this event, and its guests can’t edit it.') : hasSummary ? t('Add its summary to the calendar event') : t('Summarize it first')}
            onClick={(e) => popAt(e.currentTarget, <EventNotes m={m} />)}>{t('Add to event')}</button>
        )}
        <button className="btn" onClick={() => call('meetings:reveal', m.id)}>{t('Show folder')}</button>
        {!live && <button className="btn" onClick={del}>{t('Delete')}</button>}
        {m.event && <EventLine m={m} />}
      </div>
      {live && (live.warn || live.status === 'installing') && (
        <div className="wban warn">{live.warn ?? t('Getting the {lang} speech model ready. The first time downloads it, which can take a minute.', { lang: MEETING_LANGS[m.lang] })}</div>
      )}
      <div className={`wbody mbody${side ? '' : ' solo'}`}>
        <div className="mdoc">
          {hasSummary && (
            <div className="seg" role="radiogroup">
              <button role="radio" aria-checked={tab === 'summary'} onClick={() => setTab('summary')}>{t('Summary')}</button>
              <button role="radio" aria-checked={tab === 'transcript'} onClick={() => setTab('transcript')}>{t('Transcript')}</button>
            </div>
          )}
          <div className={`mtx${tab === 'transcript' ? ' chat' : ''}`} ref={scroller}
            onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48 }}>
            {tab === 'summary' ? md(doc?.summary ?? '') : said.length ? said.map((b, i) => (
              <div key={i} className={`mb ${b.who}`}>
                <small>{b.who === 'me' ? t('Me') : t('Them')}{b.at && ` · ${b.at.replace(/^00:/, '')}`}</small>
                <p>{b.text}{b.vol && <span className="vol">{b.text ? ' ' : ''}{b.vol}</span>}</p>
              </div>
            )) : <p className="sempty">{live ? t('Listening…') : t('Nothing was transcribed.')}</p>}
          </div>
        </div>
        {side && (
          <section className="pane focus wrun">
            <header className="ph">
              <button className="pa" title={t('Close the chat')} aria-label={t('Close the chat')} onClick={() => openMeeting(m.id)}><Icon d="M18 6L6 18M6 6l12 12" /></button>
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
