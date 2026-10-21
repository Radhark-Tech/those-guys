import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as KeyEvent, type ReactNode } from 'react'
import { useApp, set, acct, acctLogo, modelLabel, defaultModel, effortLabel, shown, toast } from '../state/store'
import { openMeeting, refreshMeetings, startMeeting, resumeMeeting, meetingChat, loadChat, askMeetings, TEMPLATE_KEY } from '../state/actions'
import { popAt, closePop, confirmDlg, menuAt, NewButton, viewImages, CallEnded } from '../ui'
import { useShallow } from 'zustand/react/shallow'
import { call, canRecordMeetings, errText, isWin, OS } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane, copyRich, md } from '../panes/ChatPane'
import DOMPurify from 'dompurify'
import { marked as mdHtml } from 'marked'
import { bubbles, fromNotes, lineAt } from './bubbles'
import { tint, ComingUp, CalendarSettings, EventLine, EventNotes, useNow, record, hm } from './Calendar'
import { Home, AskIcon, allMeetings, type Scope } from './Ask'
import { MEETING_LANGS, SNAPSHOT_LINE, actionItems, type ActionItem, type CalEvent, type MeetingBrief, actionLines, fold, withoutSnapshots, type Meeting, type OpenItem, type StoredItem, type MeetingHit, type MeetingLang, type MicList, type ModelChoice, type SlackChannel, type SummaryTemplate } from '../../shared/types'
import { t, dateLocale, getLang } from '../../shared/i18n'

const LANG_KEY = 'tg.meetLang'
export const MODEL_KEY = 'tg.meetModel'
const meetLang = () => stored<MeetingLang>(LANG_KEY) ?? (getLang() === 'pt-BR' ? 'pt-BR' : 'en-US')
const savedModel = () => {
  const k = stored<ModelChoice>(MODEL_KEY)
  return k && acct(k.accountId) ? k : defaultModel()
}
const MIC_KEY = 'tg.meetMic'
const GROUP_KEY = 'tg.meetByLabel' // the list grouped by label instead of by date
const TX_KEY = 'tg.meetTx' // the transcript shown beside the notes
const SNAPS_KEY = 'tg.meetSnaps' // the shared screens strip folded away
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

/* ---------- summary templates: built in, or ~/those-guys/meetings/templates/*.md; the last one used for a label is its default ---------- */

const useTemplates = () => {
  const [list, setList] = useState<SummaryTemplate[]>([])
  useEffect(() => void call('meetings:templates').then(setList).catch(() => {}), [])
  return list
}
const tplAbout = (x: SummaryTemplate) => (x.id === 'auto' ? t('Shaped by what was said') : x.sections.join(', ') || x.instructions)
const keepTemplate = (label: string | undefined, id: string) => keep(TEMPLATE_KEY, { ...stored<Record<string, string>>(TEMPLATE_KEY), [label ?? '']: id })

const TplList = ({ list, v, onPick }: { list: SummaryTemplate[]; v: string; onPick: (id: string) => void }) => (
  <div role="radiogroup">
    {list.map((x) => (
      <button key={x.id} role="radio" aria-checked={v === x.id} onClick={() => onPick(x.id)}><b>{x.name}</b><small>{tplAbout(x)}</small></button>
    ))}
    <p className="mtplown">{t('Your own: a .md file in the templates folder')} <button className="mlink" onClick={() => call('meetings:reveal', 'templates')}>{t('Show folder')}</button></p>
  </div>
)

/** The summary's popover: another template and, optionally, an instruction for just this run; your notes stay as typed. `enhance`: no summary yet, the notes get enhanced with it. */
function Regenerate({ m, list, enhance, onGo }: { m: Meeting; list: SummaryTemplate[]; enhance?: boolean; onGo: (template: string, focus: string) => void }) {
  const [v, setV] = useState(m.template ?? 'auto')
  const [focus, setFocus] = useState('')
  const go = () => {
    closePop()
    keepTemplate(m.label, v)
    onGo(v, focus)
  }
  return (
    <div className="mtplpop">
      <TplList list={list} v={v} onPick={setV} />
      <input autoFocus value={focus} placeholder={t('Anything to focus on? (optional)')} onChange={(e) => setFocus(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') go(); if (e.key === 'Escape') closePop() }} />
      <div className="mtplgo">
        {m.edited && !enhance && <small>{t('Replaces your edits')}</small>}
        <button className="btn go" onClick={go}>{enhance ? t('Enhance notes') : t('Regenerate')}</button>
      </div>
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
    }).catch((e) => {
      setErr(errText(e))
      setStatus(null)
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
const SEARCH = 'M11 4.5a6.5 6.5 0 110 13 6.5 6.5 0 010-13zM16 16l4.5 4.5'
const COPY = 'M10.5 8.5h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2zM15.5 8.5v-3a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3'
const DOTS = 'M5.5 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2zM12 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2zM18.5 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2z'

const words = (q: string) => fold(q).split(/\s+/).filter(Boolean)
/** Where `q`'s words are in `text`, accents aside: [start, end] pairs, in order. */
function matches(text: string, q: string): [number, number][] {
  const ws = words(q)
  const f = fold(text)
  const out: [number, number][] = []
  for (let i = 0; ws.length && i < f.length; ) {
    const w = ws.find((x) => f.startsWith(x, i))
    if (w) out.push([i, (i += w.length)])
    else i++
  }
  return out
}
/** `text` with the words searched marked. */
function marked(text: string, q: string): ReactNode[] {
  const out: ReactNode[] = []
  let from = 0
  for (const [a, b] of matches(text, q)) {
    out.push(text.slice(from, a), <mark key={a}>{text.slice(a, b)}</mark>)
    from = b
  }
  return [...out, text.slice(from)]
}
/** The words searched in what `el` shows, marked with CSS highlights (React's DOM stays as it is), the `cur`th as the current one. */
function highlight(el: HTMLElement | null, q: string, cur: number): Range[] {
  const ranges: Range[] = []
  const walk = el && document.createTreeWalker(el, NodeFilter.SHOW_TEXT, (n) => (n.parentElement?.closest('textarea') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT))
  for (let n = walk?.nextNode(); n; n = walk!.nextNode())
    for (const [a, b] of matches(n.textContent ?? '', q)) {
      const r = new Range()
      r.setStart(n, a)
      r.setEnd(n, b)
      ranges.push(r)
    }
  CSS.highlights.set('mfind', new Highlight(...ranges))
  CSS.highlights.set('mfind-cur', new Highlight(...ranges.slice(cur, cur + 1)))
  return ranges
}
const show = (r?: Range) => r?.startContainer.parentElement?.scrollIntoView({ block: 'center' })

const SlackLogo = () => (
  <svg viewBox="0 0 122.8 122.8" width="1em" height="1em" aria-hidden>
    <path d="M25.8 77.6a12.9 12.9 0 1 1-12.9-12.9h12.9zm6.5 0a12.9 12.9 0 0 1 25.8 0v32.3a12.9 12.9 0 0 1-25.8 0z" fill="#E01E5A" />
    <path d="M45.2 25.8a12.9 12.9 0 1 1 12.9-12.9v12.9zm0 6.5a12.9 12.9 0 0 1 0 25.8H12.9a12.9 12.9 0 0 1 0-25.8z" fill="#36C5F0" />
    <path d="M97 45.2a12.9 12.9 0 1 1 12.9 12.9H97zm-6.5 0a12.9 12.9 0 0 1-25.8 0V12.9a12.9 12.9 0 0 1 25.8 0z" fill="#2EB67D" />
    <path d="M77.6 97a12.9 12.9 0 1 1-12.9 12.9V97zm0-6.5a12.9 12.9 0 0 1 0-25.8h32.3a12.9 12.9 0 0 1 0 25.8z" fill="#ECB22E" />
  </svg>
)

/** Recorded meetings, newest first; one opens with its transcript, its summary and a chat about it. */
export function MeetingsView() {
  const list = useApp((s) => s.meetings)
  const sel = useApp((s) => s.meetSel)
  const liveId = useApp((s) => s.meetLive?.id)
  const hasCal = useApp((s) => !!s.cal?.accounts.length) && canRecordMeetings
  useEffect(() => void refreshMeetings(), [])
  const cur = list.find((m) => m.id === sel.id) ?? (sel.ev ? list.find((m) => !m.prep && m.event?.key === sel.ev) : undefined) // an event once recorded opens its meeting
  const prepEv = useApp((s) => (sel.ev && !cur ? s.cal?.events.find((e) => e.key === sel.ev) : undefined)) ?? (cur?.prep ? cur.event : undefined)
  // the search: every meeting's text, in main; ⌘F gets here unless another side has the focus or it's in the chat beside (its find bar)
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<MeetingHit[] | null>(null)
  const findRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!q.trim()) return setHits(null)
    let live = true // a reply to an earlier query must not land after the field was cleared or changed
    const id = setTimeout(() => void call('meetings:search', q).then((h) => live && setHits(h)).catch((err) => live && toast(errText(err))), 150)
    return () => { live = false; clearTimeout(id) }
  }, [q, list])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(isWin ? e.ctrlKey : e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f' || useApp.getState().view !== 'meetings') return
      if ((e.target as Element).closest?.('.pane')) return // the chat's own find bar
      e.preventDefault()
      e.stopPropagation() // in capture: the chat pane listening on the window doesn't open its bar too
      findRef.current?.focus()
      findRef.current?.select()
    }
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [])
  // what the home's Ask reads: all meetings, or a label's or the search's, picked from here
  const [scope, setScope] = useState<Scope>(allMeetings)
  const askRef = useRef<HTMLTextAreaElement>(null)
  const askAbout = (s: Scope) => {
    setScope(s)
    if (sel.id) set({ meetSel: { id: null, chatId: sel.chatId && useApp.getState().chats[sel.chatId]?.meta.meetingsAsk ? sel.chatId : undefined } }) // an Ask chat stays beside; the meeting's own chat doesn't follow
    requestAnimationFrame(() => askRef.current?.focus())
  }
  // By date: one list, newest first. By label: a group per label (A–Z, unlabeled last), newest first in each.
  const [byLabel, setByLabel] = useState(() => stored<boolean>(GROUP_KEY) ?? false)
  const group = (v: boolean) => { setByLabel(v); keep(GROUP_KEY, v) }
  const groups: [string, Meeting[]][] = byLabel
    ? [...new Set(list.map((m) => m.label ?? ''))].sort((a, b) => (!a ? 1 : !b ? -1 : shown(a).localeCompare(shown(b)))).map((l) => [l, list.filter((m) => (m.label ?? '') === l)])
    : [['', list]]
  const row = (m: Meeting) => (
    <button key={m.id} className="sess" aria-current={sel.id === m.id} onClick={() => openMeeting(sel.id === m.id ? null : m.id)}>
      <span className={`led ${liveId === m.id ? 'busy' : m.chatIds.summary ? 'on' : 'off'}`} style={{ ['--sc' as any]: `var(${liveId === m.id ? '--err' : '--db'})` }} />
      <span className="nm">{shown(m.title)}<em>{liveId === m.id ? t('Recording') : m.prep && m.event ? (m.event.end < Date.now() ? t('Not recorded') : t('Notes · starts {time}', { time: hm(m.event.start) })) : `${when(m.startedAt)}${length(m)}`}</em></span>
      {m.label && !byLabel && <span className="chip" style={tint(m.label)}>{shown(m.label)}</span>}
    </button>
  )
  const hitRow = (h: MeetingHit) => {
    const m = list.find((x) => x.id === h.id)
    return m && (
      <button key={h.id} className="sess mhit" aria-current={sel.id === h.id} onClick={() => (sel.id === h.id ? openMeeting(null) : openMeeting(h.id, undefined, { find: q, at: h.at }))}>
        <span className="mhtop">
          <span className={`led ${m.chatIds.summary ? 'on' : 'off'}`} style={{ ['--sc' as any]: 'var(--db)' }} />
          <span className="nm">{shown(m.title)}<em>{`${when(m.startedAt)}${length(m)}`}</em></span>
          {m.label && <span className="chip" style={tint(m.label)}>{shown(m.label)}</span>}
        </span>
        {h.text && <span className="msnip"><small>{h.where === 'summary' ? t('Summary') : h.where === 'notes' ? t('My notes') : h.at?.replace(/^00:/, '')}</small>{marked(h.text, q)}</span>}
        {h.n > 1 && <span className="mmore">{t('{n} more', { n: h.n - 1 })}</span>}
      </button>
    )
  }
  return (
    <div className="view skills wf">
      <nav className="slist" aria-label={t('Meetings')}>
        <div className="shead">
          <b>{t('Meetings')}</b>
          {canRecordMeetings && <NewButton title={t('Record a meeting')} onClick={() => set({ meetSel: { id: 'new' } })} />}
        </div>
        {list.length > 0 && (
          <label className="msearch">
            <Icon d={SEARCH} />
            <input ref={findRef} value={q} placeholder={t('Search meetings')} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setQ(''), e.currentTarget.blur())} />
            {q && <button title={t('Clear')} aria-label={t('Clear')} onClick={() => setQ('')}><Icon d="M18 6L6 18M6 6l12 12" /></button>}
          </label>
        )}
        {list.length > 0 && !hits && (
          <div className="sfilt" role="tablist" aria-label={t('Group meetings')}>
            <button role="tab" aria-selected={!byLabel} onClick={() => group(false)}>{t('Date')}</button>
            <button role="tab" aria-selected={byLabel} onClick={() => group(true)}>{t('Label')}</button>
          </div>
        )}
        <div className="sscroll">
          {hits ? (
            <>
              <div className="sh">{hits.length ? t('{n} meetings', { n: hits.length }) : t('No meeting has that.')}</div>
              {hits.map(hitRow)}
              {hits.length > 0 && (
                <button className="maskrow" onClick={() => askAbout({ name: `“${q.trim()}”`, ids: hits.map((h) => h.id) })}>
                  <AskIcon />{hits.length === 1 ? t('Ask about this meeting') : t('Ask about these {n} meetings', { n: hits.length })}
                </button>
              )}
            </>
          ) : groups.map(([label, ms]) => byLabel
            ? (
              <div key={label} className="sgroup">
                <div className="sh" style={tint(label || undefined)}>
                  {label ? shown(label) : t('No label')} <small>{ms.length}</small>
                  {label && <button className="mska" title={t('Ask about the meetings for {label}', { label: shown(label) })} onClick={() => askAbout({ name: shown(label), ids: ms.map((m) => m.id) })}><AskIcon />{t('Ask')}</button>}
                </div>
                {ms.map(row)}
              </div>
            )
            : ms.map(row))}
          {!list.length && <p className="sempty">{t('No meetings yet.')}</p>}
        </div>
        <div className="sfoot"><span title={t('One folder per meeting with transcript.md and summary.md. Any chat can read them.')}>~/those-guys/meetings</span></div>
      </nav>
      {sel.id === 'new' ? (
        <Start key={sel.title ?? ''} title={sel.title} />
      ) : prepEv ? (
        <Prep key={prepEv.key} ev={prepEv} m={cur ?? list.find((m) => m.prep && m.event?.key === prepEv.key)} />
      ) : cur ? (
        <Detail key={cur.id} m={cur} />
      ) : (
        <Home scope={scope} setScope={setScope} search={hits ? { q, hits } : undefined} inputRef={askRef}>
        <OpenCard />
        {hasCal ? <ComingUp /> : (
        <div className="welcome">
          <div>
            {!canRecordMeetings ? (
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
        </Home>
      )}
    </div>
  )
}

/** The meeting being recorded: which mic is "me", switchable without stopping. */
function LiveMic({ mic }: { mic: string }) {
  const [mics, setMics] = useState<MicList | null>(null)
  // asked again on focus: headsets and iPhones come and go
  const loadMics = () => void call('meetings:mics').then(setMics).catch(() => {})
  useEffect(loadMics, [])
  const fallback = mics?.list.find((m) => m.uid === mics.default)?.name
  return (
    <select className="mmic" title={t('Your microphone: switch it without stopping')} value={mic} onFocus={loadMics} onChange={(e) => void call('meetings:mic', e.target.value || undefined)}>
      <option value="">{t('System default')}{fallback ? ` · ${fallback}` : ''}</option>
      {mics?.list.map((m) => <option key={m.uid} value={m.uid}>{m.name}</option>)}
    </select>
  )
}

function Start({ title: initial }: { title?: string }) {
  const liveId = useApp((s) => s.meetLive?.id)
  const [title, setTitle] = useState(initial ?? '')
  const [lang, setLang] = useState<MeetingLang>(meetLang)
  const [busy, setBusy] = useState(false)
  const [mics, setMics] = useState<MicList | null>(null)
  const [mic, setMic] = useState(() => stored<string>(MIC_KEY) ?? '')
  const [label, setLabel] = useState('')
  const labels = useLabels()
  const tpls = useTemplates()
  const [tpl, setTpl] = useState<string | null>(null) // null: the label's default
  const lab = canon(labels, label)
  const labDefault = stored<Record<string, string>>(TEMPLATE_KEY)?.[lab]
  const tplNow = tpls.find((x) => x.id === (tpl ?? labDefault)) ?? tpls[0]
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
    if (tplNow) keepTemplate(lab, tplNow.id)
    await startMeeting(title, lang, picked || undefined, lab || undefined, undefined, undefined, tplNow?.id)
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
          {tplNow && (
            <div className="wl">{t('Summary')}
              <div><button className="btn mtplb" onClick={(e) => popAt(e.currentTarget, <div className="mtplpop"><TplList list={tpls} v={tplNow.id} onPick={(id) => { setTpl(id); closePop() }} /></div>)}>{tplNow.name}<Icon d="M6 9l6 6 6-6" /></button></div>
              <small>{tpl === null && labDefault === tplNow.id && lab ? t('{label}’s default', { label: shown(lab) }) : tplAbout(tplNow)}</small>
            </div>
          )}
          <div className="wl">{t('Language')}
            <div className="seg" role="radiogroup">
              {(Object.keys(MEETING_LANGS) as MeetingLang[]).map((k) => (
                <button key={k} role="radio" aria-checked={lang === k} onClick={() => setLang(k)}>{MEETING_LANGS[k]}</button>
              ))}
            </div>
            <small>{t('Transcribed on this Mac. If the meeting turns out to be in the other language, it switches by itself. The first meeting downloads the speech models.')}</small>
          </div>
          <label className="wl">{t('Microphone')}
            <select value={picked} onFocus={loadMics} onChange={(e) => setMic(e.target.value)}>
              <option value="">{t('System default')}{fallback ? ` · ${fallback}` : ''}</option>
              {mics?.list.map((m) => <option key={m.uid} value={m.uid}>{m.name}</option>)}
            </select>
            <small>{picked ? t('Read straight from this mic, without echo cancellation: wear headphones if the others come out of the speakers.') : t('Follows the Mac’s input setting, with echo cancellation.')}</small>
          </label>
          <div><button className="btn go" disabled={busy || !!liveId || !canRecordMeetings} title={!canRecordMeetings ? t('Recording needs the Mac app for now') : undefined} onClick={go}>{t('Start recording')}</button></div>
          <p className="mnote">{t('Records what this Mac plays (the others) and your microphone (you). Nothing joins the call, and the audio isn’t kept.')}</p>
        </div>
      </div>
    </div>
  )
}

/** summary.md, with the snapshots it placed shown next to what was said about them; a click opens one full size. `mine`: notes it enhanced, the agent's lines greyed. `acts`: actions.json, ticked in place of the action items' bullets. */
const summaryDoc = (id: string, text: string, mine?: (line: string) => boolean, acts?: { items: StoredItem[]; tick: (x: StoredItem) => void; jump: (at: string) => void }) => {
  const lines = text.replace(/^\s*#\s+.*\n+/, '').split('\n') // its name is already atop the page
  const bullets = acts?.items.length ? actionLines(lines) : []
  const earlier = bullets.length ? acts!.items.filter((x) => x.earlier) : [] // carried on from the last related meeting: apart, so this one's own read on their own
  // an older summary listed them again under its own heading: shown once, ticked
  const from = earlier.length ? lines.findIndex((l) => /^#{1,6}\s*(from earlier|pend[êe]ncias anteriores|da reuni[ãa]o anterior)/i.test(l.trim())) : -1
  const to = from < 0 ? -1 : lines.findIndex((l, i) => i > from && /^#{1,6}\s/.test(l))
  return lines.map((l, i) => {
    if (from >= 0 && i >= from && (to < 0 || i < to)) return null
    const row = (x: StoredItem) => <ActionRow key={x.i} x={x} onTick={() => acts!.tick(x)} onOpen={x.at ? () => acts!.jump(x.at!) : undefined} />
    if (bullets.includes(i)) return i === bullets[0] && <div key={i} className="macts">{acts!.items.filter((x) => !x.earlier).map(row)}{earlier.length > 0 && <details><summary className="sh"><Icon d="M9 6l6 6-6 6" />{t('From earlier')} · {earlier.length}</summary>{earlier.map(row)}</details>}</div>
    const s = SNAPSHOT_LINE.exec(l)
    return s
      ? <img key={i} className="mshot" src={`tg-asset://meet/${id}/${s[2]}`} alt={s[1]} title={s[1]} onClick={() => viewImages([{ src: `tg-asset://meet/${id}/${s[2]}`, alt: s[1] }])} />
      : mine && !mine(l) ? <div key={i} className="mai">{md(l)}</div> : <Fragment key={i}>{md(l)}</Fragment>
  })
}

/* ---------- action items: actions.json's, ticked in the summary or on the home ---------- */

const FOLD_KEY = 'tg.meetOpen' // the home's "Open for you" unfolded
const EVERYONE_KEY = 'tg.meetOpenAll' // it lists everyone's, not just yours
const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const today = () => new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
const daysTo = (due: string) => Math.round((Date.parse(due.slice(0, 10)) - Date.parse(today())) / 86_400_000)
/** Overdue, today, this week (to Sunday), later, or no date (none, or one said in words); "2026-10-16 (start)" is that date. */
const dueGroup = (due?: string) => {
  if (!due || !/^\d{4}-\d\d-\d\d/.test(due)) return 'none'
  const n = daysTo(due)
  return n < 0 ? 'over' : n === 0 ? 'today' : n <= 7 - (new Date().getDay() || 7) ? 'week' : 'later'
}
const dueText = (due: string) => {
  const g = dueGroup(due), n = g === 'none' ? 0 : daysTo(due)
  return g === 'none' ? due : g === 'over' ? (n === -1 ? t('1 day late') : t('{n} days late', { n: -n })) : g === 'today' ? t('Today')
    : new Date(`${due.slice(0, 10)}T12:00`).toLocaleDateString(dateLocale(), g === 'week' ? { weekday: 'short', day: 'numeric' } : { day: 'numeric', month: 'short' })
}
/** A checkbox, its text, who and when; `onOpen`: the text (and its time) jumps to where it was said. `from`: the meeting's name, on the home. */
function ActionRow({ x, from, onTick, onOpen }: { x: ActionItem; from?: string; onTick?: () => void; onOpen?: () => void }) {
  const sub = [x.owner, from].filter(Boolean).join(' · ')
  return (
    <div className={`mact${x.done ? ' done' : ''}`}>
      {onTick && <button className="mck" role="checkbox" aria-checked={!!x.done} title={x.done ? t('Mark as not done') : t('Mark as done')} onClick={onTick}>{x.done && <Icon d={CHECK} />}</button>}
      <button className="t" disabled={!onOpen} title={onOpen ? (x.at ? t('Where it was said') : t('Open the meeting')) : undefined} onClick={onOpen}><b>{x.text}</b>{sub && <small>{sub}</small>}</button>
      {x.due && <span className={`mdue ${dueGroup(x.due)}`}>{dueText(x.due)}</span>}
      {x.at && onOpen && !from && <button className="mjump" onClick={onOpen}>{x.at.replace(/^00:/, '')}</button>}
    </div>
  )
}

/** Meetings' home: what's still open, yours or everyone's, by when it's due; folded to a line until opened. */
function OpenCard() {
  const list = useApp((s) => s.meetings)
  const [items, setItems] = useState<OpenItem[]>([])
  useEffect(() => void call('meetings:actions').then(setItems).catch(() => {}), [list])
  const [open, setOpen] = useState(() => stored<boolean>(FOLD_KEY) === true)
  const [all, setAll] = useState(() => stored<boolean>(EVERYONE_KEY) === true)
  const [cap, setCap] = useState(6)
  if (!items.length) return null
  const mine = items.filter((x) => x.mine)
  const recent = Date.now() - 7 * 86_400_000
  // everyone's: the last week's meetings, only what someone owns or has a date, not every stale item ever
  const everyone = items.filter((x) => !x.earlier && (x.mine || ((list.find((m) => m.id === x.id)?.startedAt ?? 0) > recent && (x.owner || x.due)))) // an earlier one is listed from where it was said
  const groups: [string, string][] = [['over', t('Overdue')], ['today', t('Today')], ['week', t('This week')], ['later', t('Later')], ['none', t('No date')]]
  const rows = groups.flatMap(([g]) => (all ? everyone : mine).filter((x) => dueGroup(x.due) === g).sort((a, b) => (a.due ?? '').localeCompare(b.due ?? '')))
  const late = rows.filter((x) => dueGroup(x.due) === 'over').length
  const tick = (x: OpenItem) => {
    setItems((xs) => xs.filter((y) => y !== x))
    call('meetings:done', x.id, x.i, true).then(() => toast(t('Marked done'), () => void call('meetings:done', x.id, x.i, false))).catch((err) => toast(errText(err)))
  }
  return (
    <div className="mopen">
      <div className="mohd">
        <button aria-expanded={open} onClick={() => (setOpen(!open), keep(FOLD_KEY, !open))}>
          <Icon d={open ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} /><b>{all ? t('Open') : t('Open for you')}</b>{!all && <small>{rows.length}</small>}
          {!all && late > 0 && <span className="mlate">{t('{n} overdue', { n: late })}</span>}
        </button>
        <span className="grow" />
        {open && (
          <div className="seg" role="radiogroup">
            <button role="radio" aria-checked={!all} onClick={() => (setAll(false), keep(EVERYONE_KEY, false))}>{t('Mine')}</button>
            <button role="radio" aria-checked={all} onClick={() => (setAll(true), keep(EVERYONE_KEY, true))}>{t('Everyone')}</button>
          </div>
        )}
      </div>
      {open && (
        <div className="morows">
          {rows.slice(0, cap).map((x, n, shownRows) => {
            const g = dueGroup(x.due)
            const m = list.find((y) => y.id === x.id)
            return (
              <Fragment key={`${x.id}/${x.i}`}>
                {(n === 0 || dueGroup(shownRows[n - 1].due) !== g) && <div className={`sh${g === 'over' ? ' late' : ''}`}>{groups.find(([k]) => k === g)![1]}</div>}
                <ActionRow x={x} from={m && shown(m.title)} onTick={() => tick(x)} onOpen={() => openMeeting(x.id, undefined, x.at ? { at: x.at } : undefined)} />
              </Fragment>
            )
          })}
          {rows.length > cap && <button className="mlink" onClick={() => setCap(cap + 20)}>{t('Show {n} more', { n: Math.min(20, rows.length - cap) })}</button>}
          {!rows.length && <p className="sempty">{t('Nothing open for you.')}</p>}
        </div>
      )}
    </div>
  )
}

/** Enter on a "- " line starts the next bullet; on an empty one, ends the list. */
function bullet(e: KeyEvent<HTMLTextAreaElement>) {
  const el = e.currentTarget
  if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || el.selectionStart !== el.selectionEnd) return
  const line = el.value.slice(el.value.lastIndexOf('\n', el.selectionStart - 1) + 1, el.selectionStart)
  const b = /^(\s*[-*] )(.*)$/.exec(line)
  if (!b) return
  e.preventDefault()
  if (b[2].trim()) return void document.execCommand('insertText', false, `\n${b[1]}`) // execCommand keeps ⌘Z working
  el.setSelectionRange(el.selectionStart - line.length, el.selectionStart)
  document.execCommand('delete')
}

/** What you type in the meeting, saved to notes.md as you go and when you leave it; Enhance makes the summary from it and the transcript. `onDone`: the summary being edited instead (summary.md), Esc or ⌘↩ back to it rendered. */
function NotesPad({ id, text, live, onSaved, onDone }: { id: string | (() => Promise<string>); text: string; live: boolean; onSaved: (v: string) => void; onDone?: () => void }) {
  const el = useRef<HTMLTextAreaElement>(null)
  const unsaved = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const save = () => {
    clearTimeout(timer.current)
    const v = unsaved.current
    if (v === null) return
    unsaved.current = null
    onSaved(v)
    Promise.resolve(typeof id === 'string' ? id : id()).then((x) => call(onDone ? 'meetings:summary' : 'meetings:notes', x, v)).catch((err) => toast(errText(err))) // `id()`: the meeting made on the first save
  }
  useEffect(() => save, [])
  // notes.md changed by someone else (Sync, an agent): shown unless you have edits waiting, which win
  useEffect(() => {
    if (unsaved.current === null && el.current && el.current.value !== text) el.current.value = text
  }, [text])
  return (
    <textarea ref={el} autoFocus={live || !!onDone} defaultValue={text} placeholder={onDone ? undefined : t('Write notes…')} aria-label={onDone ? t('Summary') : t('My notes')} onBlur={save}
      onKeyDown={(e) => (onDone && (e.key === 'Escape' || (e.key === 'Enter' && e.metaKey)) ? (e.preventDefault(), e.stopPropagation(), onDone()) : bullet(e))}
      onChange={(e) => { unsaved.current = e.target.value; clearTimeout(timer.current); timer.current = setTimeout(save, 400) }} />
  )
}

/** An event not recorded yet: notes for it (its meeting made on the first keystroke, so just looking leaves nothing), what's still open from the last related meeting, and recording it into those notes. */
function Prep({ ev, m }: { ev: CalEvent; m?: Meeting }) {
  const liveId = useApp((s) => s.meetLive?.id)
  const now = useNow()
  const [notes, setNotes] = useState<string | null>(m ? null : '')
  const [brief, setBrief] = useState<MeetingBrief | null>(null)
  useEffect(() => {
    if (m) void call('meetings:get', m.id).then((d) => setNotes(d.notes), () => setNotes(''))
    void call('meetings:brief', ev.key).then(setBrief).catch(() => {})
  }, [])
  const label = ev.label ?? m?.label // the meeting keeps it, its stored event doesn't
  const made = useRef<Promise<string>>(undefined)
  const id = () => (made.current ??= call('meetings:prep', ev.key, meetLang(), stored<Record<string, string>>(TEMPLATE_KEY)?.[label ?? ''])
    .then((x) => x.id, (err) => { made.current = undefined; throw err }))
  const past = now >= ev.end
  const range = `${hm(ev.start)} – ${hm(ev.end)}`
  const status = past ? t('Not recorded') : now >= ev.start ? t('Now · {time}', { time: range }) : ev.start - now < 15 * 60_000 ? t('Starting soon · {time}', { time: range }) : when(ev.start)
  const ask = () => {
    const model = savedModel()
    if (!model) return toast(t('Pick an agent first.'))
    void askMeetings([], allMeetings().name, model, t('Prep me for “{name}”', { name: ev.title }), true)
  }
  const pad = useRef<HTMLDivElement>(null)
  const can = !liveId && canRecordMeetings
  return (
    <div className="wmain">
      <div className="tbar">
        <b>{ev.title}</b>
        {label && <span className="mchip" style={tint(label)}>{shown(label)}</span>}
        <small className={!past && ev.start - now < 15 * 60_000 ? 'msoon' : ''}>{status}</small>
        <span className="grow" />
        <button className="btn" title={t('Prep me for “{name}”', { name: ev.title })} onClick={ask}>{t('Ask')}</button>
        {past
          ? <button className="btn go" onClick={() => pad.current?.querySelector('textarea')?.focus()}>{t('Add notes')}</button>
          : <>
              <button className={`btn${ev.meetUrl ? '' : ' go'}`} disabled={!can} title={liveId ? t('A meeting is being recorded. Stop it to start another.') : undefined} onClick={() => record(ev)}>{t('Record')}</button>
              {ev.meetUrl && <button className="btn go" disabled={!can} onClick={() => record(ev, true)}>{t('Join & record')}</button>}
            </>}
        {m && <button className="btn" onClick={() => delMeeting(m)}>{t('Delete notes')}</button>}
        <button className="btn" title={t('Close')} aria-label={t('Close')} onClick={() => set({ meetSel: { id: null } })}><Icon d="M18 6L6 18M6 6l12 12" /></button>
        <EventLine e={ev} />
      </div>
      <div className="wbody mbody solo">
        <div className="mdoc">
          <div className="mpanes">
            <div className="mpaper" ref={pad}>
              <div className="mphead">
                <h3>{ev.title}</h3>
                <small>{new Date(ev.start).toLocaleDateString(dateLocale(), { weekday: 'long', month: 'long', day: 'numeric' })}{label && ` · ${shown(label)}`}</small>
              </div>
              {notes !== null && <div className="mnotes"><NotesPad id={m?.id ?? id} text={notes} live onSaved={(v) => { setNotes(v); if (!v.trim()) made.current = undefined }} /></div>}
            </div>
            {brief && (
              <div className="mbrief">
                <div className="sh">{t('Last time')}</div>
                <button className="sess" onClick={() => openMeeting(brief.id)}><span className="nm">{shown(brief.title)}<em>{when(brief.startedAt)}</em></span></button>
                <div className="sh">{t('Still open')}</div>
                {brief.items.slice(0, 5).map((x, i) => <ActionRow key={i} x={x} />)}
                {brief.items.length > 5 && <button className="mlink" onClick={() => openMeeting(brief.id)}>{t('{n} more', { n: brief.items.length - 5 })}</button>}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

const delMeeting = (m: Meeting) => confirmDlg({
  title: t('Delete “{name}”?', { name: shown(m.title) }),
  body: t('Moves its folder (transcript and summary) to the Trash and stops its chats.'),
  yes: t('Delete meeting'),
  onYes: async () => {
    await call('meetings:delete', m.id).catch((err) => toast(errText(err)))
    set({ meetSel: { id: null } })
  },
})

/** Busy: the app's tg with a brand arc going round it. */
const TgSpin = () => <span className="tgspin" aria-hidden>tg</span>

function Detail({ m }: { m: Meeting }) {
  const live = useApp((s) => (s.meetLive?.id === m.id ? s.meetLive : null))
  const busy = useApp((s) => !!s.meetLive) // another one recording
  const sel = useApp((s) => s.meetSel)
  const chat = useApp((s) => (sel.chatId ? s.chats[sel.chatId] : undefined))
  const summaryBusy = useApp((s) => !!(m.chatIds.summary && s.chats[m.chatIds.summary]?.busy))
  const askBusy = useApp((s) => !!(m.chatIds.live && s.chats[m.chatIds.live]?.busy)) // its Ask chat may edit notes.md
  const [doc, setDoc] = useState<{ transcript: string; notes: string; summary: string; snapshots: string[]; actions: StoredItem[] | null } | null>(null)
  // Granola's way: your notes (or the summary that enhanced them) in front, the transcript beside when asked for
  const [tab, setTab] = useState<'notes' | 'summary'>(() => (m.chatIds.summary && !live ? 'summary' : 'notes'))
  const [tx, setTx] = useState(() => !!sel.at || stored<boolean>(TX_KEY) === true)
  const showTx = (v: boolean) => { setTx(v); keep(TX_KEY, v) }
  const [editing, setEditing] = useState(false) // the summary, as Markdown
  const [model, setModel] = useState<ModelChoice | null>(savedModel)

  // read when opened, when the recording ends and when its chats go idle; lines finished meanwhile stream in
  const opened = useRef(false)
  useEffect(() => {
    call('meetings:get', m.id).then((d) => {
      setDoc(d)
      if (!opened.current && !live && !d.notes.trim() && !d.summary) setTx(true) // nothing written: the transcript is all there is
      if (!opened.current && !live && d.summary) setTab('summary')
      opened.current = true
    }).catch((err) => toast(errText(err)))
  }, [m.id, m.title, live?.status, summaryBusy, askBusy, m.chatIds.summary, editing]) // a rename rewrites the transcript's heading; an edit may rewrite actions.json
  useEffect(() => window.tg.on((ch, p) => {
    if (ch === 'meeting:snapshot' && p.id === m.id) setDoc((d) => d && !d.snapshots.includes(p.file) ? { ...d, snapshots: [...d.snapshots, p.file].sort() } : d)
  }), [m.id])
  const [streamed, setStreamed] = useState<string[]>([]) // kept past the stop until the reread file has them
  useEffect(() => {
    if (live) setStreamed(live.lines)
  }, [live?.lines])
  useEffect(() => {
    if (sel.chatId) void loadChat(sel.chatId)
  }, [sel.chatId])
  const hasSummary = !!doc?.summary
  const hasNotes = !!doc?.notes.trim()
  const mine = useMemo(() => fromNotes(doc?.notes ?? ''), [doc?.notes])
  // the summary never comes forward on its own while recording: there it's the one from before
  useEffect(() => {
    if (live || (doc && !hasSummary)) setTab('notes')
  }, [hasSummary, !!live, !doc])
  // a summary just written (or changed in its chat) comes to the front, unless you're typing notes
  const wasBusy = useRef(summaryBusy)
  useEffect(() => {
    if (wasBusy.current && !summaryBusy && !live && !document.activeElement?.matches('.mnotes textarea')) setTab('summary')
    wasBusy.current = summaryBusy
  }, [summaryBusy])
  const showSummary = tab === 'summary' && hasSummary

  const vol = live?.vol
  const said = useMemo(() => bubbles(doc?.transcript ?? '', streamed, vol ?? { me: '', them: '' }), [doc?.transcript, streamed, vol])
  // follows the conversation while you're at the bottom; scrolling up to reread stops that until you're back
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(!!live)
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [doc, streamed, live?.vol.me, live?.vol.them, tx])

  // from the search: its words marked, ↑↓ going through them; from an Ask's citation: the line at that time
  const [find, setFind] = useState(sel.find ?? '')
  const [hit, setHit] = useState(0)
  const [count, setCount] = useState(0)
  const ranges = useRef<Range[]>([])
  const panes = useRef<HTMLDivElement>(null)
  useEffect(() => {
    setFind(sel.find ?? '')
    setHit(0)
    if (sel.at) setTx(true)
  }, [sel.find, sel.at])
  useLayoutEffect(() => {
    ranges.current = highlight(panes.current, find, hit)
    setCount(ranges.current.length)
  }, [find, hit, doc, showSummary, tx, said])
  useEffect(() => () => void (CSS.highlights.delete('mfind'), CSS.highlights.delete('mfind-cur')), [])
  // once the text is there: to the line asked for, else the first match (again when the transcript or the other tab is shown)
  const went = useRef('')
  useLayoutEffect(() => {
    const key = `${showSummary}|${tx}|${sel.find}|${sel.at}`
    if (!doc || went.current === key || find !== (sel.find ?? '')) return // not before the new search has been marked
    went.current = key
    const els = sel.at && tx ? [...(scroller.current?.querySelectorAll<HTMLElement>('[data-at]') ?? [])] : []
    const group = lineAt(els.map((b) => b.dataset.at!), sel.at ?? '').map((i) => els[i]) // a long line is several bubbles
    const line = group[0]
    if (line) {
      stick.current = false
      line.scrollIntoView({ block: 'center' })
      line.classList.remove('mflash')
      void line.offsetWidth // restarts the flash
      line.classList.add('mflash')
    }
    if (!find) return
    const i = Math.max(0, line ? ranges.current.findIndex((r) => group.some((b) => b.contains(r.startContainer))) : 0)
    setHit(i)
    if (!line) show(ranges.current[i])
  }, [doc, showSummary, tx, sel.find, sel.at, find])
  const step = (d: number) => {
    const n = ranges.current.length
    if (!n) return
    const i = (hit + d + n) % n
    stick.current = false
    setHit(i)
    show(ranges.current[i])
  }

  const pick = (el: Element) => popAt(el, <ModelPicker latest value={model} onPick={(x) => { setModel(x); keep(MODEL_KEY, x) }} />)
  const withModel = (f: (x: ModelChoice) => void) => (model ? f(model) : toast(t('Pick an agent first.')))
  const tpls = useTemplates()
  const regenerate = (el: Element) => popAt(el, <Regenerate m={m} list={tpls} enhance={!hasSummary} onGo={(tpl, focus) => withModel((x) => meetingChat(m.id, x, 'summary', true, tpl, focus))} />)
  const summarize = () => withModel((x) => meetingChat(m.id, x, 'summary', true)) // the notes were saved when the pad lost focus to this click
  const del = () => delMeeting(m)
  // click the name to rename it: Enter or leaving saves, Esc keeps the old one
  const name = useRef<HTMLElement>(null)
  const [naming, setNaming] = useState(false)
  const rename = () => {
    setNaming(true)
    requestAnimationFrame(() => { const el = name.current; if (el) { el.focus(); getSelection()?.selectAllChildren(el) } })
  }
  const named = (el: HTMLElement) => {
    setNaming(false)
    const v = el.textContent?.trim()
    if (v && v !== shown(m.title)) call('meetings:rename', m.id, v).catch((err) => toast(errText(err)))
    else el.textContent = shown(m.title)
  }
  const tick = (x: StoredItem) => {
    setDoc((d) => d && { ...d, actions: d.actions!.map((y) => (y.i === x.i ? { ...y, done: !x.done } : y)) })
    call('meetings:done', m.id, x.i, !x.done).catch((err) => toast(errText(err)))
  }
  const copied = (s: string) => navigator.clipboard.writeText(s).then(() => toast(t('Copied')))
  const summaryMd = () => `# ${shown(m.title)}\n\n${withoutSnapshots(doc?.summary ?? '').replace(/^\s*#\s+.*\n+/, '')}` // the name it has now, not the one it was summarized under
  const copySummary = () => copyRich(DOMPurify.sanitize(mdHtml.parse(summaryMd(), { gfm: true, async: false }) as string), summaryMd())
  const copyMenu = (el: Element) => {
    const items = doc?.actions ?? actionItems(doc?.summary ?? '')
    menuAt(el, [
      { label: t('Summary as Markdown'), onClick: () => copied(summaryMd()) },
      { label: t('Action items as a checklist'), disabled: !items.length, onClick: () => copied(items.map((i) => `- [${i.done ? 'x' : ' '}] ${i.owner ? `${i.owner}: ` : ''}${i.text}${i.due ? ` ${t('(due {date})', { date: i.due })}` : ''}`).join('\n')) },
      { label: t('Transcript'), disabled: !doc?.transcript.trim(), onClick: () => copied(withoutSnapshots(doc!.transcript).trim()) },
    ])
  }
  const more = (el: Element) => menuAt(el, [
    { label: t('Rename'), onClick: rename },
    ...(hasSummary ? [{ label: t('Edit summary'), onClick: () => { setTab('summary'); setEditing(true) } }] : []),
    ...(m.chatIds.summary && hasSummary && !summaryBusy ? [{ label: t('Summary chat'), onClick: () => withModel((x) => meetingChat(m.id, x, 'summary')) }] : []),
    { label: t('Resume recording'), disabled: busy, onClick: () => void resumeMeeting(m.id) },
    ...(m.event?.editable && hasSummary ? [{ label: t('Add to event'), onClick: () => void popAt(el, <EventNotes m={m} />) }] : []),
    { label: t('Reveal in {app}', { app: OS.files }), onClick: () => call('meetings:reveal', m.id) },
    { sep: true },
    { label: t('Delete meeting'), danger: true, onClick: del },
  ])

  const status = live
    ? live.status === 'starting' ? t('Starting…') : live.status === 'installing' ? t('Getting the speech model ready…') : live.status === 'stopping' ? t('Finishing the transcript…') : live.status === 'paused' ? t('Paused') : t('Recording')
    : `${when(m.startedAt)}${length(m)} · ${MEETING_LANGS[m.lang]}`
  const side = sel.chatId && chat
  const tplButton = (
    <button className="btn mtplb" disabled={summaryBusy} title={hasSummary ? t('Rewrite the summary with another template; your notes stay as typed') : t('Enhance the notes with a template')} onClick={(e) => regenerate(e.currentTarget)}>
      {t('Template: {name}', { name: tpls.find((x) => x.id === (m.template ?? 'auto'))?.name ?? t('Auto') })}<Icon d="M6 9l6 6 6-6" />
    </button>
  )

  return (
    <div className="wmain">
      <div className={live ? 'tbar live' : 'tbar'}>
        <b ref={name} key={m.title} className="mname" contentEditable={naming ? 'plaintext-only' : false} suppressContentEditableWarning title={naming ? undefined : t('Click to rename')} onClick={() => !naming && rename()}
          onBlur={(e) => named(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.currentTarget.textContent = shown(m.title); e.currentTarget.blur() }
          }}>{shown(m.title)}</b>
        <button className="mchip" style={tint(m.label)} title={t('Who this meeting is for')} onClick={(e) => popAt(e.currentTarget, <LabelEdit m={m} />)}>{m.label ? shown(m.label) : t('Add label')}</button>
        <small className={live ? 'mrec' : ''}>{live && <span className="led busy" style={{ ['--sc' as any]: 'var(--err)' }} />}{status}</small>
        {live?.status === 'recording' && <Meters />}
        <span className="grow" />
        {(live?.status === 'recording' || live?.status === 'paused') && <LiveMic mic={live.mic ?? ''} />}
        {(live?.status === 'recording' || live?.status === 'paused') && <button className="btn" onClick={() => call('meetings:pause', live.status === 'recording')}>{live.status === 'paused' ? t('Resume') : t('Pause')}</button>}
        {live && <button className="btn go" disabled={live.status === 'stopping'} onClick={() => call('meetings:stop')}>{t('Stop')}</button>}
        <button className="agent" title={t('The agent for this meeting’s chats')} onClick={(e) => pick(e.currentTarget)}>
          <span className="ag">{model && acctLogo(model.accountId)}</span>
          <span className="agt"><small>{model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : t('Pick an agent')}</small></span>
          <Icon d="M6 9l6 6 6-6" />
        </button>
        <button className="btn" title={live ? t('Ask about what was said so far; the recording keeps going') : t('Ask about this meeting')} onClick={() => withModel((x) => meetingChat(m.id, x, 'live'))}>{t('Ask')}</button>
        {!live && (m.chatIds.summary && (hasSummary || summaryBusy)
          ? summaryBusy && <button className="btn" title={t('The chat that wrote the summary: ask it for changes')} onClick={() => withModel((x) => meetingChat(m.id, x, 'summary'))}><TgSpin />{t('Summarizing…')}</button>
          : !hasNotes && <button className="btn go" onClick={summarize}>{t('Summarize')}</button>)}
        {!live && hasSummary && (
          <span className="msplit">
            <button className="btn" title={t('Copy the summary, formatted for Gmail, Docs or Notion')} onClick={copySummary}><Icon d={COPY} />{t('Copy')}</button>
            <button className="btn" title={t('Other ways to copy')} aria-label={t('Other ways to copy')} onClick={(e) => copyMenu(e.currentTarget)}><Icon d="M6 9l6 6 6-6" /></button>
          </span>
        )}
        {!live && hasSummary && <button className="btn" title={t('Post its card and summary to a Slack channel')} onClick={(e) => popAt(e.currentTarget, <SlackSend m={m} />)}><SlackLogo />{t('Send')}</button>}
        {!live && <button className="btn" title={t('More')} aria-label={t('More')} onClick={(e) => more(e.currentTarget)}><Icon d={DOTS} /></button>}
        {m.event && <EventLine e={m.event} on={m.onEvent} />}
      </div>
      {live?.status === 'recording' && live.ended && <CallEnded until={live.ended} bar />}
      {live && (live.warn || live.status === 'installing') && (
        <div className="wban warn">{live.warn ?? t('Getting the {lang} speech model ready. The first time downloads it, which can take a minute.', { lang: MEETING_LANGS[m.lang] })}</div>
      )}
      <div className={`wbody mbody${side ? '' : ' solo'}`}>
        <div className="mdoc">
          <div className="mdrow">
            {hasSummary && (
              <div className="seg" role="radiogroup">
                <button role="radio" aria-checked={showSummary} onClick={() => setTab('summary')}>{hasNotes ? t('Enhanced notes') : t('Summary')}</button>
                <button role="radio" aria-checked={!showSummary} onClick={() => setTab('notes')}>{t('My notes')}</button>
              </div>
            )}
            {hasSummary && !live && tplButton}
            <span className="grow" />
            {find && (
              <div className="mfindb">
                <Icon d={SEARCH} />
                <b>{find}</b>
                <span>{count ? t('{i} of {n}', { i: Math.min(hit, count - 1) + 1, n: count }) : t('Not shown here')}</span>
                <button title={t('Previous')} aria-label={t('Previous')} onClick={() => step(-1)}><Icon d="M6 15l6-6 6 6" /></button>
                <button title={t('Next')} aria-label={t('Next')} onClick={() => step(1)}><Icon d="M6 9l6 6 6-6" /></button>
                <button title={t('Close')} aria-label={t('Close')} onClick={() => setFind('')}><Icon d="M18 6L6 18M6 6l12 12" /></button>
              </div>
            )}
            {showSummary && <button className="btn" aria-pressed={editing} title={editing ? t('Back to the summary as it reads') : t('Edit the summary as Markdown')} onClick={() => setEditing(!editing)}>{editing ? t('Done editing') : t('Edit')}</button>}
            <button className="btn mtxb" aria-pressed={tx} title={tx ? t('Hide the transcript') : t('Show the transcript')} onClick={() => showTx(!tx)}>{t('Transcript')}</button>
          </div>
          <div className="mpanes" ref={panes}>
            <div className="mpaper">
              <div className="mphead">
                <h3>{shown(m.title)}</h3>
                <small>{new Date(m.startedAt).toLocaleDateString(dateLocale(), { weekday: 'long', month: 'long', day: 'numeric' })}{m.label && ` · ${shown(m.label)}`}</small>
              </div>
              {doc && (
                <div className="mnotes" hidden={showSummary}>
                  <NotesPad id={m.id} text={doc.notes} live={!!live} onSaved={(notes) => setDoc((d) => d && { ...d, notes })} />
                  {!live && hasNotes && <span className="mnact">{!hasSummary && tplButton}<button className="btn go" disabled={summaryBusy} onClick={summarize}>{summaryBusy ? <><TgSpin />{t('Enhancing…')}</> : t('Enhance notes')}</button></span>}
                </div>
              )}
              {showSummary && (editing
                ? <div className="mnotes"><NotesPad id={m.id} text={doc!.summary} live={false} onDone={() => setEditing(false)} onSaved={(summary) => setDoc((d) => d && { ...d, summary })} /></div>
                : <div className="msum">{summaryDoc(m.id, doc!.summary, mine, doc!.actions ? { items: doc!.actions, tick, jump: (at) => openMeeting(m.id, sel.chatId ?? undefined, { at }) } : undefined)}</div>)}
            </div>
            {tx && (
              <div className="mtx chat mdrawer" ref={scroller}
                onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48 }}>
                {said.length ? said.map((b, i) => (
                  <div key={i} className={`mb ${b.who}`} data-at={b.at || undefined}>
                    <small>{b.who === 'me' ? t('Me') : t('Them')}{b.at && ` · ${b.at.replace(/^00:/, '')}`}</small>
                    <p>{b.text}{b.vol && <span className="vol">{b.text ? ' ' : ''}{b.vol}</span>}</p>
                  </div>
                )) : <p className="sempty">{live ? t('Listening…') : t('Nothing was transcribed.')}</p>}
              </div>
            )}
          </div>
          {!!doc?.snapshots.length && (
            <details className="msnapsf" open={stored<boolean>(SNAPS_KEY) !== false} onToggle={(e) => keep(SNAPS_KEY, e.currentTarget.open)}>
            <summary><svg className="ico" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>{t('Shared screens')} · {doc.snapshots.length}</summary>
            <div className="msnaps">
              {doc.snapshots.map((f) => {
                const at = f.slice(0, 8).replace(/-/g, ':')
                return (
                  <figure key={f}>
                    <img src={`tg-asset://meet/${m.id}/${f}`} alt={t('Shared screen at {at}', { at })} onClick={() => viewImages(doc.snapshots.map((g) => ({ src: `tg-asset://meet/${m.id}/${g}`, alt: t('Shared screen at {at}', { at: g.slice(0, 8).replace(/-/g, ':') }) })), doc.snapshots.indexOf(f))} />
                    <button title={t('What was said then')} onClick={() => openMeeting(m.id, sel.chatId ?? undefined, { at })}>{at.replace(/^00:/, '')}</button>
                  </figure>
                )
              })}
            </div>
            </details>
          )}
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
