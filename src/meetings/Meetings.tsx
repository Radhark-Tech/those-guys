import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as KeyEvent, type ReactNode } from 'react'
import { useApp, set, acct, acctLogo, effortLabel, modelLabel, defaultModel, shown, toast, useVisible } from '../state/store'
import { openMeeting, refreshMeetings, startMeeting, resumeMeeting, meetingChat, loadChat, askMeetings, send, steer, TEMPLATE_KEY } from '../state/actions'
import { popAt, closePop, confirmDlg, menuAt, NewButton, viewImages, CallEnded, useUi } from '../ui'
import { useShallow } from 'zustand/react/shallow'
import { call, canKeepAudio, canRecordMeetings, errText, isWin, OS } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane, copyRich, md } from '../panes/ChatPane'
import DOMPurify from 'dompurify'
import { marked as mdHtml } from 'marked'
import { bubbles, fromNotes, lineAt, spoken, type Bubble } from './bubbles'
import { lineCuts, useAudio, WAVE, type Cut } from './Audio'
import { again, labelStats } from './launcher'
import { tint, TINTS, labelColor, setLabelColor, ComingUp, CalendarSettings, EventLine, EventNotes, useNow, record, hm, pick, CAL, VIDEO, MIC } from './Calendar'
import { Home, AskIcon, allMeetings, type Scope } from './Ask'
import { ShareMeeting, ImportButton, useImportDrop, SHARE } from './Share'
import { openSettings, setPref, summaryModelPref, useMeetAudio, Toggle } from '../chrome/Onboarding'
import { MEETING_LANGS, QUESTIONS, SNAPSHOT_LINE, actionItems, type ActionItem, type CalEvent, type MeetingBrief, actionLines, fold, personName, withoutSnapshots, type Meeting, type OpenItem, type StoredItem, type MeetingHit, type MeetingLang, type MicList, type ModelChoice, type SlackChannel, type SummaryTemplate } from '../../shared/types'
import { t, dateLocale, getLang } from '../../shared/i18n'

const LANG_KEY = 'tg.meetLang'
export const MODEL_KEY = 'tg.meetModel'
const meetLang = () => stored<MeetingLang>(LANG_KEY) ?? (getLang() === 'pt-BR' ? 'pt-BR' : 'en-US')
/** The meetings' agent: the one in Settings → Meetings, else the one last picked here (from before it was a setting), else the default. */
const savedModel = () => {
  const k = [summaryModelPref(), stored<ModelChoice>(MODEL_KEY)].find((x) => x && acct(x.accountId))
  return k ?? defaultModel()
}
export const savedMeetModel = savedModel
const MIC_KEY = 'tg.meetMic'
const GROUP_KEY = 'tg.meetByLabel' // the list grouped by label instead of by date
const TX_KEY = 'tg.meetTx' // the transcript shown beside the notes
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
const Meter = ({ me, v, room }: { me?: boolean; v: number; room?: boolean }) => (
  <span className="meter" title={me ? t('What the recorder hears from your microphone') : (isWin ? t('What the recorder hears from this PC') : t('What the recorder hears from this Mac'))}>
    <small>{room ? t('Room') : me ? t('Me') : t('Them')}</small>
    <i><b style={{ width: `${Math.min(100, Math.sqrt(v) * 100)}%` }} /></i>
  </span>
)
/** `room`: in person, the microphone is the whole meeting. */
const Meters = ({ room }: { room?: boolean }) => {
  const l = useApp((s) => s.meetLevel)
  return <span className="meters"><Meter me room={room} v={l.me} />{!room && <Meter v={l.them} />}</span>
}
/* ---------- labels: who a meeting is for ---------- */

/** Every label used so far, plus Personal. */
const useLabels = () => useApp(useShallow((s) => [...new Set([...s.meetings.flatMap((m) => (m.label ? [m.label] : [])).sort((a, b) => a.localeCompare(b)), 'Personal'])]))
/** "acme" typed again is the Acme already there (Personal also by its shown name). */
const canon = (labels: string[], v: string) => labels.find((l) => [l, shown(l)].some((x) => x.toLowerCase() === v.trim().toLowerCase())) ?? v.trim()

const PLUS = 'M12 5v14M5 12h14'
/** A popover's field focused once it shows (autoFocus fires while it's still hidden for placing). */
export const focusSoon = (el: HTMLInputElement | null) => void (el && setTimeout(() => el.focus()))
/** Find a label (the latest used first), or pick from recent ones and all of them A to Z with counts; a name not there yet is created. */
function LabelPicker({ value, onPick }: { value?: string; onPick: (v: string) => void }) {
  const ms = useApp((s) => s.meetings)
  const stats = useMemo(() => labelStats(ms), [ms])
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(-1) // ↑↓'s row; none until moved or typed
  const az = [...stats.keys()].sort((a, b) => shown(a).localeCompare(shown(b)))
  const byUse = (a: string, b: string) => stats.get(b)!.at - stats.get(a)!.at
  const s = q.trim().toLowerCase()
  const pre = (l: string) => (fold(shown(l)).startsWith(fold(s)) ? 0 : 1)
  const hits = s ? az.filter((l) => fold(shown(l)).includes(fold(s))).sort((a, b) => pre(a) - pre(b) || byUse(a, b)) : null // starts with it first, then the latest used
  const create = s && !az.some((l) => [l, shown(l)].some((x) => x.toLowerCase() === s)) ? q.trim() : null
  const recent = az.filter((l) => stats.get(l)!.at).sort(byUse).slice(0, 5)
  const rows = hits ? [...hits, ...(create ? [create] : [])] : [...recent, ...az] // ↑↓ go through the recent chips, then A to Z
  const pick = (l: string) => onPick(l === value ? '' : l)
  const row = (l: string, i: number) => l === create
    ? <button key="+" className="mlrow new" aria-selected={i === hi} onClick={() => onPick(l)}><Icon d={PLUS} />{t('Create “{name}”', { name: l })}</button>
    : <button key={l} className="mlrow" style={tint(l)} aria-selected={i === hi} aria-pressed={l === value} onClick={() => pick(l)}><i /><span>{marked(shown(l), s)}</span><small>{stats.get(l)!.n}</small></button>
  return (
    <div className="mlabpick">
      <input ref={focusSoon} value={q} placeholder={t('Find or create a label')} onChange={(e) => (setQ(e.target.value), setHi(0))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') (e.preventDefault(), setHi((h) => Math.max(0, Math.min(rows.length - 1, h + (e.key === 'ArrowDown' ? 1 : -1)))))
          if (e.key === 'Enter') (rows[hi] === undefined ? closePop() : rows[hi] === create ? onPick(create!) : pick(rows[hi]))
          if (e.key === 'Escape') closePop()
        }} />
      {hits ? <div className="mlrows">{rows.map(row)}</div> : (
        <>
          {recent.length > 0 && (
            <>
              <div className="sh">{t('Recent')}</div>
              <div className="mlabs">{recent.map((l, i) => <button key={l} type="button" className="mchip" style={tint(l)} aria-pressed={l === value} aria-selected={i === hi} onClick={() => pick(l)}>{shown(l)}</button>)}</div>
            </>
          )}
          <div className="sh">{t('All, A to Z')}<small>{az.length === 1 ? t('1 label') : t('{n} labels', { n: az.length })}</small></div>
          <div className="mlrows az">{az.map((l, i) => row(l, i + recent.length))}</div>
          <p className="mlnew"><Icon d={PLUS} />{t('Type a new name to create it')}</p>
        </>
      )}
    </div>
  )
}

/** The label's color: one of the palette, picked by hand (picking it again goes back to the one from its name). */
function LabelColor({ label }: { label: string }) {
  const [c, setC] = useState(() => labelColor(label))
  const pick = (x: string) => { const v = x === c ? undefined : x; setLabelColor(label, v); setC(v) }
  return (
    <div className="mlcolors" role="radiogroup" aria-label={t('Color for {label}', { label: shown(label) })}>
      {TINTS.map((x) => <button key={x} role="radio" aria-checked={x === c} style={{ ['--cc' as any]: `var(${x})` }} onClick={() => pick(x)} />)}
    </div>
  )
}

/** The header chip's popover: pick a label, type a new one, or clear it. */
function LabelEdit({ m }: { m: Meeting }) {
  const labels = useLabels()
  const save = (x: string) => {
    closePop()
    call('meetings:label', m.id, canon(labels, x)).catch((err) => toast(errText(err)))
  }
  return (
    <div className="mlabedit">
      <LabelPicker value={m.label} onPick={save} />
      {m.label && <LabelColor label={m.label} />}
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

/** `hi`: ↑↓'s row; `def`: the label's default, tagged. */
const TplList = ({ list, v, onPick, hi, def }: { list: SummaryTemplate[]; v: string; onPick: (id: string) => void; hi?: number; def?: { id: string; label: string } }) => (
  <div role="radiogroup">
    {list.map((x, i) => (
      <button key={x.id} role="radio" aria-checked={v === x.id} aria-selected={i === hi} onClick={() => onPick(x.id)}>
        <b>{x.name}{def?.id === x.id && <small className="def">{t('{label}’s default', { label: shown(def.label) })}</small>}</b><small>{tplAbout(x)}</small>
      </button>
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
      <input ref={focusSoon} value={focus} placeholder={t('Anything to focus on? (optional)')} onChange={(e) => setFocus(e.target.value)}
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
export const slackTag = (s: { name: string; person?: boolean; channel?: string }) => (s.person || s.channel?.startsWith('D') ? '@' : '#') + s.name

/** The connected workspace (undefined while asking, null when none) and where a send can go: its channels and people, the one last used for `label` picked. */
export function useSlack(label?: string) {
  const [status, setStatus] = useState<{ team: string } | null | undefined>(undefined)
  const [channels, setChannels] = useState<SlackChannel[] | null>(null)
  const [ch, setCh] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const [peopleErr, setPeopleErr] = useState<string>()
  const last = stored<Record<string, string>>(CHANNEL_KEY) ?? {}
  const loadChannels = () =>
    Promise.all([call('slack:channels'), call('slack:people').catch((e) => (setPeopleErr(errText(e)), [] as SlackChannel[]))])
      .then(([chans, people]) => {
        const list = [...chans, ...people]
        setChannels(list)
        const want = last[label ?? ''] ?? last['']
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
  /** `f` with the channel picked, which is the one offered next time. */
  const sendTo = (f: (c: SlackChannel) => Promise<void>) => run(async () => {
    const c = channels?.find((x) => x.id === ch)
    if (!c) return
    await f(c)
    keep(CHANNEL_KEY, { ...last, [label ?? '']: c.id, '': c.id })
  })
  return { status, setStatus, channels, ch, setCh, busy, err, peopleErr, loadChannels, run, sendTo }
}
export const ChannelSelect = ({ s }: { s: ReturnType<typeof useSlack> }) => (
  <select value={s.ch} disabled={!s.channels} onChange={(e) => s.setCh(e.target.value)} aria-label={t('Slack channel or person')}>
    <option value="">{s.channels ? t('Pick a channel or person') : t('Loading channels…')}</option>
    <optgroup label={t('Channels')}>
      {s.channels?.filter((c) => !c.person).map((c) => <option key={c.id} value={c.id}>#{c.name}{c.private ? ` (${t('private')})` : ''}</option>)}
    </optgroup>
    {s.channels?.some((c) => c.person) && (
      <optgroup label={t('People')}>
        {s.channels.filter((c) => c.person).map((c) => <option key={c.id} value={c.id}>@{c.name}</option>)}
      </optgroup>
    )}
  </select>
)

const FILE_KEY = 'tg.slackFile' // the meeting's file goes with the send (on until turned off)
/** A screen picked for the send, shown large beside the popover while the pointer (or the focus) is on its thumbnail: which one it is can't be told at 70px. */
type Peek = { f: string; alt: string; at: CSSProperties; fit: CSSProperties }
const peekAt = (el: Element, f: string, alt: string): Peek => {
  const r = (el.closest('.pop') ?? el).getBoundingClientRect()
  const w = Math.min(640, Math.max(r.left, innerWidth - r.right) - 24), h = Math.min(480, innerHeight - 16)
  const left = r.left >= innerWidth - r.right // the side with more room
  return { f, alt, fit: { maxWidth: w, maxHeight: h - 30 }, at: { top: Math.max(h / 2 + 8, Math.min(innerHeight - h / 2 - 8, r.top + r.height / 2)), ...(left ? { right: innerWidth - r.left + 10 } : { left: r.right + 10 }) } }
}

function SlackSend({ m, shots }: { m: Meeting; shots: { f: string; alt: string }[] }) {
  const s = useSlack(m.label)
  const { status, setStatus, ch, busy, err, peopleErr, run } = s
  const [token, setToken] = useState('')
  const [what, setWhat] = useState<'' | 'short' | 'actions'>('')
  const [skip, setSkip] = useState<string[]>([]) // the screens left out of this send
  const [file, setFile] = useState(() => stored<boolean>(FILE_KEY) !== false)
  const [whole, setWhole] = useState(false) // with only part of the summary picked, the file (all of it, and the transcript) goes only when asked for again
  const attach = what ? whole : file
  const [peek, setPeek] = useState<Peek | null>(null)
  const files = [...new Map(shots.map((s) => [s.f, s.alt])).entries()]
  const connect = () => run(async () => {
    setStatus(await call('slack:connect', token))
    setToken('')
    await s.loadChannels()
  })
  const send = () => s.sendTo(async (c) => {
    const r = await call('meetings:slack', m.id, c.id, c.name, what || undefined, what ? undefined : skip, attach)
    closePop()
    toast(!r.image ? t('Sent to {to}, without the card: Slack didn’t take the image in time.', { to: slackTag(c) }) : r.file === false ? t('Sent to {to}, without the meeting’s file: Slack didn’t take it.', { to: slackTag(c) }) : t('Sent to {to}.', { to: slackTag(c) }))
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
      <ChannelSelect s={s} />
      <select value={what} onChange={(e) => (setWhat(e.target.value as typeof what), setWhole(false))} aria-label={t('What to send')}>
        <option value="">{t('The whole summary')}</option>
        <option value="short">{t('A shorter summary')}</option>
        <option value="actions">{t('Only the action items')}</option>
      </select>
      {files.length > 0 && (what ? <small>{t('Goes without screens.')}</small> : (
        <div className="mpicks">
          <div className="hd">
            <b>{t('Screens')}</b><small>{t('{n} of {total}', { n: files.length - skip.length, total: files.length })}</small><span className="grow" />
            <button className="mlink" onClick={() => setSkip(skip.length < files.length ? files.map(([f]) => f) : [])}>{skip.length < files.length ? t('None') : t('All')}</button>
          </div>
          <div className="grid">
            {files.map(([f, alt]) => {
              const on = !skip.includes(f)
              return (
                <button key={f} className="mpick" aria-pressed={on} aria-label={`${alt ? alt + ' · ' : ''}${on ? t('Leave this screen out') : t('Send this screen')}`} onClick={() => setSkip(on ? [...skip, f] : skip.filter((x) => x !== f))}
                  onMouseEnter={(e) => setPeek(peekAt(e.currentTarget, f, alt))} onFocus={(e) => setPeek(peekAt(e.currentTarget, f, alt))} onMouseLeave={() => setPeek(null)} onBlur={() => setPeek(null)}>
                  <img src={shotSrc(m.id, f)} alt={alt} />
                  <i><svg viewBox="0 0 12 12"><path d="M2.5 6.5l2.5 2.5 4.5-5.5" /></svg></i>
                  <small>{shotAt(f).replace(/^00:/, '')}</small>
                </button>
              )
            })}
          </div>
        </div>
      ))}
      {peek && !what && (
        <figure className="mpeek" style={peek.at}>
          <img src={shotSrc(m.id, peek.f)} alt="" style={peek.fit} />
          <figcaption><b>{shotAt(peek.f).replace(/^00:/, '')}</b>{peek.alt}<span className="grow" />{skip.includes(peek.f) ? t('Left out') : t('Goes with the summary')}</figcaption>
        </figure>
      )}
      <Toggle on={attach} set={(v) => (what ? setWhole(v) : (setFile(v), keep(FILE_KEY, v)))} label={t('Attach the meeting')}
        hint={what ? t('The file is the whole meeting, whatever goes in the thread: its full summary and its transcript.') : t('Its summary and transcript as one file in the thread: whoever has Those guys drops it into Meetings to import it.')} />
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

export const Icon = ({ d }: { d: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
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
  if (!words(q).length) {
    CSS.highlights.delete('mfind')
    CSS.highlights.delete('mfind-cur')
    return ranges
  }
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
  const hasCal = useApp((s) => !!s.cal?.accounts.length)
  useEffect(() => void refreshMeetings(), [])
  const cur = list.find((m) => m.id === sel.id) ?? (sel.ev ? list.find((m) => !m.prep && m.event?.key === sel.ev) : undefined) // an event once recorded opens its meeting
  const prepEv = useApp((s) => (sel.ev && !cur ? s.cal?.events.find((e) => e.key === sel.ev) : undefined)) ?? (cur?.prep ? cur.event : undefined)
  const open = cur ?? (prepEv && list.find((m) => m.prep && m.event?.key === prepEv.key)) // lit in the list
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
  const sub = (m: Meeting) => (liveId === m.id ? t('Recording') : m.prep && m.event ? (m.event.end < Date.now() ? t('Not recorded') : t('Notes · starts {time}', { time: hm(m.event.start) })) : `${when(m.startedAt)}${length(m)}${m.from ? ` · ${t('from {name}', { name: m.from.name })}` : ''}`)
  const row = (m: Meeting) => (
    <button key={m.id} className="sess" aria-current={open?.id === m.id} onClick={() => openMeeting(open?.id === m.id ? null : m.id)}>
      <span className={`led ${liveId === m.id ? 'busy' : m.chatIds.summary || m.from ? 'on' : 'off'}`} style={{ ['--sc' as any]: `var(${liveId === m.id ? '--err' : '--db'})` }} />
      <span className="nm">{shown(m.title)}<em>{sub(m)}</em></span>
      {m.label && !byLabel && <span className="chip" style={tint(m.label)}>{shown(m.label)}</span>}
    </button>
  )
  const hitRow = (h: MeetingHit) => {
    const m = list.find((x) => x.id === h.id)
    return m && (
      <button key={h.id} className="sess mhit" aria-current={sel.id === h.id} onClick={() => (sel.id === h.id ? openMeeting(null) : openMeeting(h.id, undefined, { find: q, at: h.at }))}>
        <span className="mhtop">
          <span className={`led ${m.chatIds.summary ? 'on' : 'off'}`} style={{ ['--sc' as any]: 'var(--db)' }} />
          <span className="nm">{shown(m.title)}<em>{sub(m)}</em></span>
          {m.label && <span className="chip" style={tint(m.label)}>{shown(m.label)}</span>}
        </span>
        {h.text && <span className="msnip"><small>{h.where === 'summary' ? t('Summary') : h.where === 'notes' ? t('My notes') : h.at?.replace(/^00:/, '')}</small>{marked(h.text, q)}</span>}
        {h.n > 1 && <span className="mmore">{t('{n} more', { n: h.n - 1 })}</span>}
      </button>
    )
  }
  const drop = useImportDrop()
  return (
    <div className={`view skills wf${drop.over ? ' mdrop' : ''}`} data-drop={t('Drop to import the meeting')} {...drop.on}>
      <nav className="slist" aria-label={t('Meetings')}>
        <div className="shead">
          <b>{t('Meetings')}</b>
          <span className="shbtns">
            {sel.id != null && (
              <button className="ib" title={t('Meetings home')} aria-label={t('Meetings home')} onClick={() => openMeeting(null)}>
                <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M3 11l9-8 9 8M5 10v10h14V10M10 20v-6h4v6" /></svg>
              </button>
            )}
            <ImportButton />
            {canRecordMeetings && <NewButton title={t('Record a meeting')} onClick={() => set({ meetSel: { id: 'new' } })} />}
          </span>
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
        <Prep key={prepEv.key} ev={prepEv} m={open} />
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
                <p>{isWin ? t('Record a meeting: what this PC plays and what you say, transcribed on this PC.') : t('Record a meeting: what this Mac plays and what you say, transcribed on this Mac.')}<br />{t('Nothing joins the call, and the audio isn’t kept.')}</p>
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
      <option value="">{fallback ?? t('System default')}</option>
      {mics?.list.map((m) => <option key={m.uid} value={m.uid}>{m.name}</option>)}
    </select>
  )
}

const TAG = 'M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9zM8 6.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3'
const USERS = 'M16 20v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 18.5V20M10 11.5a3.5 3.5 0 1 0 0-7a3.5 3.5 0 1 0 0 7zM20 20v-1.5a3.5 3.5 0 0 0-2.5-3.35M15 4.65a3.5 3.5 0 0 1 0 6.7'
const ONCALL = 'M15.5 10l5-3v10l-5-3zM5 6.5h8.5a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z'
const DOC = 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 17h4'
const GLOBE = 'M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18'
const REDO = 'M20 7v5h-5M20 12a8 8 0 1 0-2.3 5.7'
const ENTER = 'M20 5v7a3 3 0 0 1-3 3H5M9 11l-4 4 4 4'
const GROUP = /^(all|team|teams|eng|dev|devs|staff|everyone|ops|support|info|hello|contact|admin|no-?reply)\b|[-_.](team|all|group|list|eng|devs?)$/i

/** The template chip's popover: find one by name or sections. */
function TplPick({ list, v, def, onPick }: { list: SummaryTemplate[]; v: string; def?: { id: string; label: string }; onPick: (id: string) => void }) {
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(-1) // ↑↓'s row; none until moved or typed
  const hits = list.filter((x) => `${x.name} ${tplAbout(x)}`.toLowerCase().includes(q.trim().toLowerCase()))
  return (
    <div className="mtplpop">
      <input ref={focusSoon} value={q} placeholder={t('Find a template')} onChange={(e) => (setQ(e.target.value), setHi(0))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') (e.preventDefault(), setHi((h) => Math.max(0, Math.min(hits.length - 1, h + (e.key === 'ArrowDown' ? 1 : -1)))))
          if (e.key === 'Enter') hits[hi] ? onPick(hits[hi].id) : closePop()
          if (e.key === 'Escape') closePop()
        }} />
      <TplList list={hits} v={v} onPick={onPick} hi={hi} def={def} />
    </div>
  )
}

/** New meeting: one line to name it, chips for label, template, language and mic, Enter starts; below, what's next on the calendar and what you run again. */
function Start({ title: initial }: { title?: string }) {
  const liveId = useApp((s) => s.meetLive?.id)
  const ms = useApp((s) => s.meetings)
  const cal = useApp((s) => s.cal)
  const now = useNow()
  const [title, setTitle] = useState(initial ?? '')
  const [lang, setLang] = useState<MeetingLang | null>(null) // null: the label's last, else the last used
  const [busy, setBusy] = useState(false)
  const [mics, setMics] = useState<MicList | null>(null)
  const [mic, setMic] = useState(() => stored<string>(MIC_KEY) ?? '')
  const [label, setLabel] = useState('')
  const labels = useLabels()
  const tpls = useTemplates()
  const [tpl, setTpl] = useState<string | null>(null) // null: the label's default
  const [room, setRoom] = useState<boolean | null>(null) // null: an event with guests and no call link looks in person
  const [people, setPeople] = useState<string[] | null>(null) // the others in the room; null: the event's guests
  const [adding, setAdding] = useState('')
  const line = useRef<HTMLInputElement>(null)
  const labChip = useRef<HTMLButtonElement>(null)
  const tplChip = useRef<HTMLButtonElement>(null)
  const lab = canon(labels, label)
  const last = lab ? ms.find((m) => m.label === lab && !m.prep) : undefined // newest first
  const labDefault = stored<Record<string, string>>(TEMPLATE_KEY)?.[lab]
  const tplNow = tpls.find((x) => x.id === (tpl ?? labDefault)) ?? tpls[0]
  const langNow = lang ?? last?.lang ?? meetLang()
  // the calendar: what's still to come and not recorded; one that has started fills the line, until "Not this"
  const recorded = new Set(ms.flatMap((m) => (m.event && !m.prep ? [m.event.key] : [])))
  const next = (cal?.events ?? []).filter((e) => e.end > now && !recorded.has(e.key))
  const [skip, setSkip] = useState<string | null>(null)
  const ev = initial === undefined ? next.find((e) => e.start <= now && e.key !== skip) : undefined
  const [filled, setFilled] = useState<string | null>(null) // the event the line was filled from
  const dirty = useRef(false) // typed or picked by hand: an event starting doesn't overwrite it, its banner offers "Use this"
  const used = ev && filled === ev.key ? ev : undefined
  const prep = used && ms.find((m) => m.prep && m.event?.key === used.key)
  const useEv = () => {
    if (!ev) return
    const p = ms.find((m) => m.prep && m.event?.key === ev.key)
    setTitle(ev.title)
    setLabel(p?.label ?? ev.label ?? '')
    setTpl(p?.template ?? null)
    setLang(p?.lang ?? null)
    setFilled(ev.key)
    dirty.current = false
  }
  useEffect(() => void (ev && !(dirty.current && title.trim()) && useEv()), [ev?.key])
  const notThis = () => {
    setSkip(ev!.key)
    if (used) setFilled(null), setTitle(''), setLabel(''), setTpl(null), setLang(null) // what you typed yourself stays
    line.current?.focus()
  }
  const later = next.filter((e) => e.key !== ev?.key) // the banner's event isn't listed again
  const runs = again(ms)
  const runsOn = new Set(runs.map((m) => m.title.trim().toLowerCase()))
  const soon = new Set(next.map((e) => e.title.trim().toLowerCase()))
  const fill = (m: Meeting) => {
    dirty.current = true
    setFilled(null)
    setTitle(m.title), setLabel(m.label ?? ''), setTpl(m.template ?? 'auto'), setLang(m.lang)
    line.current?.focus()
  }
  // asked again on focus: headsets and iPhones come and go
  const loadMics = () => void call('meetings:mics').then(setMics).catch(() => {})
  useEffect(loadMics, [])
  const picked = mics?.list.some((m) => m.uid === mic) ? mic : '' // a mic that's gone falls back to the default
  const fallback = mics?.list.find((m) => m.uid === mics.default)?.name
  // its audio: kept unless Settings → Meetings says otherwise, or this one does
  const audioPref = useMeetAudio()
  const [audioPick, setAudioPick] = useState<boolean | null>(null)
  const audioOn = canKeepAudio && (audioPick ?? audioPref.on)
  const go = async () => {
    if (busy || liveId || !canRecordMeetings) return
    const typed = adding.replace(/[*?,]/g, '').trim() // a name still in the box counts
    setBusy(true)
    keep(LANG_KEY, langNow)
    keep(MIC_KEY, picked)
    if (tplNow) keepTemplate(lab, tplNow.id)
    await startMeeting(title, langNow, picked || undefined, lab || undefined, used?.key, undefined, tplNow?.id, inRoom ? [...inIt, ...(typed ? [typed] : [])] : undefined, canKeepAudio ? audioOn : undefined) // an event's prepped notes take the recording (main)
    setBusy(false)
  }
  const back = () => (closePop(), line.current?.focus())
  const openLabels = () => popAt(labChip.current!, <div className="mlabedit"><LabelPicker value={lab || undefined} onPick={(l) => ((dirty.current = true), setLabel(l), back())} /></div>)
  // below "You'll get", which it updates
  const openTpls = () => tplNow && popAt(line.current?.closest('.mlbox')?.querySelector('.myget') ?? tplChip.current!, <TplPick list={tpls} v={tplNow.id} def={lab && labDefault ? { id: labDefault, label: lab } : undefined} onPick={(id) => ((dirty.current = true), setTpl(id), back())} />)
  // named guests; a nameless one by their email, unless it looks like a group or list
  const guests = (e?: CalEvent) => e?.attendees.filter((a) => a.name?.trim() || !GROUP.test(a.email.split('@')[0])).map(personName) ?? []
  const names = guests(used ?? last?.event)
  const inRoom = room ?? !!(used && !used.meetUrl && used.attendees.length)
  const inIt = people ?? guests(used)
  const known = useMemo(() => [...new Set(ms.flatMap((m) => [...(m.room ?? []), ...guests(m.event)]))].slice(0, 80), [ms]) // offered while typing a name
  const add = () => {
    const n = adding.replace(/[*?,]/g, '').trim()
    if (n && !inIt.includes(n)) setPeople([...inIt, n])
    setAdding('')
  }
  const day = (ms: number) => new Date(ms).setHours(0, 0, 0, 0)
  const nm = (e: CalEvent) => (now >= e.start ? t('Now · {time}', { time: hm(e.start) }) : e.start - now < 60 * 60_000 ? t('in {n} min', { n: Math.ceil((e.start - now) / 60_000) })
    : day(e.start) === day(now) ? hm(e.start) : day(e.start) === day(now + 86_400_000) ? `${t('Tomorrow')} ${hm(e.start)}` : when(e.start))
  return (
    <div className="wmain">
      <div className="tbar"><b>{t('New meeting')}</b><span className="grow" /></div>
      <div className="mlaunch">
        <div className="mlc">
          {liveId && (
            <div className="wban warn">
              {t('A meeting is being recorded. Stop it to start another.')}
              <button className="btn" onClick={() => openMeeting(liveId)}>{t('Open it')}</button>
            </div>
          )}
          {ev && (
            <div className="wban mevban">
              {VIDEO}<span><b>{ev.title}</b> {t('started {n} min ago', { n: Math.max(0, Math.round((now - ev.start) / 60_000)) })}</span>
              {!used && <button className="btn go" onClick={useEv}>{t('Use this')}</button>}
              <button className="btn" onClick={notThis}>{t('Not this')}</button>
            </div>
          )}
          <div className="mlbox">
            <div className="mlin">
              <i className="mrdot" />
              <input ref={line} autoFocus value={title} placeholder={t('Name it, or just press Enter')} onChange={(e) => ((dirty.current = true), setTitle(e.target.value))}
                onKeyDown={(e) => {
                  const at = e.currentTarget.selectionStart ?? 0
                  if (e.key === 'Enter' && e.metaKey) return later[0] && (e.preventDefault(), void pick(later[0]))
                  if (e.key === 'Enter') return void go() // empty: "Untitled meeting", the summary names it
                  if (e.key === 'Escape') return used ? notThis() : e.currentTarget.blur() // never records
                  // # and / open the chips' pickers where a word would start; the name stays plain text
                  if ((e.key === '#' || e.key === '/') && (at === 0 || title[at - 1] === ' ')) (e.preventDefault(), e.key === '#' ? openLabels() : openTpls())
                }} />
            </div>
            <div className="mlmeta">
              <button ref={labChip} className={`mlck${lab ? ' lab' : ' ghost'}`} style={tint(lab || undefined)} title={t('Who it’s for: pick one you used before or type a new one. Agents see it too.')} onClick={openLabels}>
                <Icon d={TAG} />{lab ? shown(lab) : <>{t('Add label')}<kbd>#</kbd></>}
              </button>
              {tplNow && (
                <button ref={tplChip} className="mlck" title={tplAbout(tplNow)} onClick={openTpls}>
                  <Icon d={DOC} />{tplNow.name}
                  {tpl === null && labDefault === tplNow.id && lab ? <small className="def">{t('{label}’s default', { label: shown(lab) })}</small> : tpl === null && !lab && <kbd>/</kbd>}
                </button>
              )}
              <button className="mlck" title={isWin ? t('Transcribed on this PC. The first meeting downloads the speech model.') : t('Transcribed on this Mac. If the meeting turns out to be in the other language, it switches by itself. The first meeting downloads the speech models.')}
                onClick={() => setLang(langNow === 'pt-BR' ? 'en-US' : 'pt-BR')}>
                <Icon d={GLOBE} />{MEETING_LANGS[langNow]}
              </button>
              <button className="mlck" aria-pressed={inRoom} title={inRoom ? t('In person: one microphone hears everyone, and the names go on the transcript afterwards, from what was said. Click if it’s a call.') : t('A call: the others are what this computer plays, you are your microphone. Click if everyone is in the room.')}
                onClick={() => setRoom(!inRoom)}>
                <Icon d={inRoom ? USERS : ONCALL} />{inRoom ? t('In the room') : t('On a call')}
              </button>
              {canKeepAudio && (
                <button className="mlck" aria-pressed={audioOn} title={audioOn ? (audioPref.days ? t('The audio is kept on this Mac, to hear any line of the transcript, and deleted after {when}. Click to keep only the transcript.', { when: audioPref.days === 1 ? t('1 day') : audioPref.days === 7 ? t('1 week') : audioPref.days === 30 ? t('1 month') : t('{n} days', { n: audioPref.days }) }) : t('The audio is kept on this Mac, to hear any line of the transcript. Click to keep only the transcript.')) : t('Only the transcript is kept. Click to keep the audio too.')}
                  onClick={() => setAudioPick(!audioOn)}>
                  <Icon d={WAVE} />{audioOn ? t('Audio kept') : t('No audio')}
                </button>
              )}
              {/* ponytail: no level meter, meetingd only hears a mic while recording; add a monitor mode to it for a live meter */}
              <label className="mlck mic" title={picked ? t('Read straight from this mic, without echo cancellation: wear headphones if the others come out of the speakers.') : isWin ? t('Follows the Windows input setting, without echo cancellation: wear headphones if the others come out of the speakers.') : t('Follows the Mac’s input setting, with echo cancellation.')}>
                {MIC}
                <select value={picked} onFocus={loadMics} onChange={(e) => setMic(e.target.value)}>
                  <option value="">{t('System default')}{fallback ? ` · ${fallback}` : ''}</option>
                  {mics?.list.map((m) => <option key={m.uid} value={m.uid}>{m.name}</option>)}
                </select>
              </label>
              <span className="grow" />
              <button className="btn crec" disabled={busy || !!liveId || !canRecordMeetings} title={!canRecordMeetings ? t('Recording needs the Mac app for now') : audioOn ? (inRoom ? t('Records the room through your microphone. The audio stays on this Mac.') : t('Records what this Mac plays (the others) and your microphone (you). Nothing joins the call, and the audio stays on this Mac.')) : inRoom ? t('Records the room through your microphone. The audio isn’t kept.') : isWin ? t('Records what this PC plays (the others) and your microphone (you). Nothing joins the call, and the audio isn’t kept.') : t('Records what this Mac plays (the others) and your microphone (you). Nothing joins the call, and the audio isn’t kept.')} onClick={() => void go()}>
                {prep ? t('Record into Prep notes') : t('Start recording')}<kbd><Icon d={ENTER} /></kbd>
              </button>
            </div>
            {inRoom && (
              <div className="mroom">
                <b>{t('In the room')}</b>
                <span className="who">{t('You')}</span>
                {inIt.map((n) => (
                  <span key={n} className="who">{n}<button title={t('Remove')} aria-label={t('Remove')} onClick={() => setPeople(inIt.filter((x) => x !== n))}><Icon d="M18 6L6 18M6 6l12 12" /></button></span>
                ))}
                <input value={adding} placeholder={t('Add a name')} list={adding ? 'mroomnames' : undefined} onChange={(e) => setAdding(e.target.value)} onBlur={add}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',') (e.preventDefault(), adding.trim() ? add() : e.key === 'Enter' && void go())
                    if (e.key === 'Backspace' && !adding && inIt.length) setPeople(inIt.slice(0, -1))
                    if (e.key === 'Escape') line.current?.focus()
                  }} />
                <datalist id="mroomnames">{known.filter((n) => !inIt.includes(n)).map((n) => <option key={n} value={n} />)}</datalist>
                <small>{t('One microphone hears everyone. When you stop, the names go on the transcript, from what was said.')}</small>
              </div>
            )}
            {tplNow && (tplNow.sections.length > 0 || names.length > 0) && (
              <div className="myget">
                <b>{t('You’ll get')}</b>
                <span>
                  <em>{tplNow.sections.length ? tplNow.sections.join(' · ') : tplAbout(tplNow)}</em>
                  {names.length > 0 && <>, {t('owners from {names} and you', { names: names.slice(0, 4).join(', ') })}</>}
                  {prep && <i> · {t('your Prep notes')}</i>}
                </span>
              </div>
            )}
          </div>
          {(later.length > 0 || runs.length > 0) && (
            <div className="mltwo">
              {later.length > 0 && (
                <div className="mlcard">
                  <div className="sh">{CAL}{t('Next on your calendar')}<small>{t('⌘↵ the first · opens its Prep')}</small></div>
                  {later.slice(0, 4).map((e) => (
                    <button key={e.key} className="mlev" style={{ ['--cc' as any]: e.color }} onClick={() => void pick(e)}>
                      <span className="t"><b>{e.title}</b><small className={e.start - now < 15 * 60_000 ? 'soon' : ''}>{nm(e)}</small></span>
                      {runsOn.has(e.title.trim().toLowerCase()) && <span className="mtag"><Icon d={REDO} />{t('Again')}</span>}
                      {e.label && <span className="mchip" style={tint(e.label)}>{shown(e.label)}</span>}
                    </button>
                  ))}
                </div>
              )}
              {runs.some((m) => !soon.has(m.title.trim().toLowerCase())) && (
                <div className="mlcard">
                  <div className="sh"><Icon d={REDO} />{t('Again')}<small>{t('from your past meetings, one click')}</small></div>
                  {runs.filter((m) => !soon.has(m.title.trim().toLowerCase())).slice(0, 4).map((m) => (
                    <button key={m.id} className="mlagain" onClick={() => fill(m)}>
                      <b>{m.title}</b>
                      {m.label && <span className="mchip" style={tint(m.label)}>{shown(m.label)}</span>}
                      <small>{tpls.find((x) => x.id === (m.template ?? 'auto'))?.name ?? m.template} · {m.lang.slice(0, 2).toUpperCase()}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {!title.trim() && tpls.length > 0 && (
            <div>
              <div className="sh">{t('Templates')}<small>{t('or press / in the line')}</small></div>
              <div className="mltpls">
                {tpls.map((x) => (
                  <button key={x.id} className="mtp" aria-pressed={x.id === tplNow?.id} onClick={() => (setTpl(x.id), line.current?.focus())}>
                    <b>{x.name}</b><small>{x.id === 'auto' ? t('Shaped by what was said') : x.sections.slice(0, 4).join(' · ')}</small>
                  </button>
                ))}
                <button className="mtp own" onClick={() => call('meetings:reveal', 'templates')}><Icon d={PLUS} />{t('Your own .md')}</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

const shotAt = (f: string) => f.slice(0, 8).replace(/-/g, ':')
const shotSrc = (id: string, f: string) => `tg-asset://meet/${id}/${f}`
/** summary.md, the snapshots it placed folded to thumbs in the margin level with the line they back; `shots.open`'s unfolded under it. `mine`: notes it enhanced, the agent's lines greyed. `acts`: actions.json, ticked (or deleted) in place of the action items' and open questions' bullets. */
const summaryDoc = (id: string, text: string, shots: { open: string | null; toggle: (f: string) => void; unfold: (f: string, alt: string) => ReactNode }, mine?: (line: string) => boolean, acts?: { items: StoredItem[]; tick: (x: StoredItem) => void; del: (x: StoredItem) => void; jump: (at: string) => void }) => {
  const lines = text.replace(/^\s*#\s+.*\n+/, '').split('\n') // its name is already atop the page
  const own = acts?.items.filter((x) => !x.earlier && !x.question) ?? [], asked = acts?.items.filter((x) => !x.earlier && x.question) ?? []
  const bullets = acts?.items.length ? actionLines(lines) : []
  const qs = asked.length ? actionLines(lines, QUESTIONS) : [] // none: under the action items, headed
  const hosts = new Map<number, [string, string][]>() // the line a screen backs (the text right above it) → its screens
  lines.forEach((l, i) => {
    const s = SNAPSHOT_LINE.exec(l)
    if (!s) return
    let h = i
    while (h > 0 && (SNAPSHOT_LINE.test(lines[h - 1]) || !lines[h - 1].trim())) h--
    const at = h > 0 && !bullets.includes(h - 1) && !qs.includes(h - 1) ? h - 1 : i // nothing above it: on its own line
    hosts.set(at, [...(hosts.get(at) ?? []), [s[2], s[1]]])
  })
  const earlier = bullets.length ? acts!.items.filter((x) => x.earlier) : [] // carried on from the last related meeting: apart, so this one's own read on their own
  // an older summary listed them again under its own heading: shown once, ticked
  const from = earlier.length ? lines.findIndex((l) => /^#{1,6}\s*(from earlier|pend[êe]ncias anteriores|da reuni[ãa]o anterior)/i.test(l.trim())) : -1
  const to = from < 0 ? -1 : lines.findIndex((l, i) => i > from && /^#{1,6}\s/.test(l))
  return lines.map((l, i) => {
    if ((from >= 0 && i >= from && (to < 0 || i < to)) || (!l.trim() && SNAPSHOT_LINE.test(lines[i + 1] ?? ''))) return null // a screen folds to the margin, the gap before it too
    const row = (x: StoredItem) => <ActionRow key={x.i} x={x} onTick={() => acts!.tick(x)} onDelete={() => acts!.del(x)} onOpen={x.at ? () => acts!.jump(x.at!) : undefined} />
    if (qs.includes(i)) return i === qs[0] && <div key={i} className="macts">{asked.map(row)}</div>
    if (bullets.includes(i)) return i === bullets[0] && <div key={i} className="macts">{own.map(row)}{!qs.length && asked.length > 0 && <><div className="sh">{t('Open questions')}</div>{asked.map(row)}</>}{earlier.length > 0 && <details><summary className="sh"><Icon d="M9 6l6 6-6 6" />{t('From earlier')} · {earlier.length}</summary>{earlier.map(row)}</details>}</div>
    const s = SNAPSHOT_LINE.exec(l)
    const body = s ? shots.open === s[2] && shots.unfold(s[2], s[1]) : mine && !mine(l) ? <div className="mai">{md(l)}</div> : md(l)
    const th = hosts.get(i)
    return th
      ? (
          <div key={i} className={`mwith${th.some(([f]) => f === shots.open) ? ' on' : ''}`}>
            <span className="mths">
              {th.map(([f, alt]) => <button key={f} className="mth" aria-pressed={f === shots.open} title={alt} onClick={() => shots.toggle(f)}><img src={shotSrc(id, f)} alt={alt} /><small>{shotAt(f).replace(/^00:/, '')}</small></button>)}
            </span>
            {body}
          </div>
        )
      : <Fragment key={i}>{body}</Fragment>
  })
}

/* ---------- action items: actions.json's, ticked in the summary or on the home ---------- */

const FOLD_KEY = 'tg.meetOpen' // the home's "Open for you" unfolded
const EVERYONE_KEY = 'tg.meetOpenAll' // it lists everyone's, not just yours
export const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const today = () => new Date(new Date().getTime() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
const daysTo = (due: string) => Math.round((Date.parse(due.slice(0, 10)) - Date.parse(today())) / 86_400_000)
/** Overdue, today, this week (to Sunday), later, or no date (none, or one said in words); "2026-10-16 (start)" is that date. */
export const dueGroup = (due?: string) => {
  if (!due || !/^\d{4}-\d\d-\d\d/.test(due)) return 'none'
  const n = daysTo(due)
  return n < 0 ? 'over' : n === 0 ? 'today' : n <= 7 - (new Date().getDay() || 7) ? 'week' : 'later'
}
export const dueText = (due: string) => {
  const g = dueGroup(due), n = g === 'none' ? 0 : daysTo(due)
  return g === 'none' ? due : g === 'over' ? (n === -1 ? t('1 day late') : t('{n} days late', { n: -n })) : g === 'today' ? t('Today')
    : new Date(`${due.slice(0, 10)}T12:00`).toLocaleDateString(dateLocale(), g === 'week' ? { weekday: 'short', day: 'numeric' } : { day: 'numeric', month: 'short' })
}
/** ↑↓ from a row's checkbox to the next row's; ⌫ deletes the row, the next one taking the focus, so a list sorts fast. */
function rowKey(e: KeyEvent<HTMLDivElement>, onDelete?: () => void) {
  const row = e.currentTarget, go = (el: Element | null) => (el?.querySelector<HTMLElement>('.mck')?.focus(), e.preventDefault())
  const next = () => row.nextElementSibling?.classList.contains('mact') ? row.nextElementSibling : null, prev = () => row.previousElementSibling?.classList.contains('mact') ? row.previousElementSibling : null
  if (e.key === 'ArrowDown') go(next())
  else if (e.key === 'ArrowUp') go(prev())
  else if ((e.key === 'Backspace' || e.key === 'Delete') && onDelete) {
    const n = Array.from(row.parentElement!.querySelectorAll('.mact')).indexOf(row), list = row.parentElement!
    onDelete()
    e.preventDefault()
    requestAnimationFrame(() => { const rows = list.querySelectorAll('.mact'); rows[Math.min(n, rows.length - 1)]?.querySelector<HTMLElement>('.mck')?.focus() })
  }
}
/** A checkbox (round for an open question: ticked once answered), its text, who and when; `onOpen`: the text (and its time) jumps to where it was said. `from`: the meeting's name, on the home. */
function ActionRow({ x, from, onTick, onOpen, onDelete }: { x: ActionItem; from?: string; onTick?: () => void; onOpen?: () => void; onDelete?: () => void }) {
  const sub = [x.owner, from].filter(Boolean).join(' · ')
  const tip = x.question ? (x.done ? t('Mark as not answered') : t('Mark as answered')) : x.done ? t('Mark as not done') : t('Mark as done')
  return (
    <div className={`mact${x.done ? ' done' : ''}`} onKeyDown={(e) => rowKey(e, onDelete)}>
      {onTick && <button className={`mck${x.question ? ' q' : ''}`} role="checkbox" aria-checked={!!x.done} title={tip} onClick={onTick}>{x.done && <Icon d={CHECK} />}</button>}
      <button className="t" disabled={!onOpen} title={onOpen ? (x.at ? t('Where it was said') : t('Open the meeting')) : undefined} onClick={onOpen}><b>{x.text}</b>{from && x.question && <span className="mq">{t('Question')}</span>}{sub && <small>{sub}</small>}</button>
      {x.due && !(x.done && dueGroup(x.due) === 'over') && <span className={`mdue ${dueGroup(x.due)}`}>{dueText(x.due)}</span>}
      {x.at && onOpen && !from && <button className="mjump" onClick={onOpen}>{x.at.replace(/^00:/, '')}</button>}
      {onDelete && <button className="mdel" tabIndex={-1} title={t('Delete (⌫)')} aria-label={t('Delete')} onClick={onDelete}><Icon d={TRASH} /></button>}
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
    call('meetings:done', x.id, x.i, true).then(() => toast(x.question ? t('Marked answered') : t('Marked done'), () => void call('meetings:done', x.id, x.i, false))).catch((err) => toast(errText(err)))
  }
  const del = (x: OpenItem) => {
    setItems((xs) => xs.filter((y) => y !== x))
    call('meetings:gone', x.id, x.i, true).then(() => toast(t('Deleted'), () => void call('meetings:gone', x.id, x.i, false))).catch((err) => toast(errText(err)))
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
                <ActionRow x={x} from={m && shown(m.title)} onTick={() => tick(x)} onDelete={() => del(x)} onOpen={() => openMeeting(x.id, undefined, x.at ? { at: x.at } : undefined)} />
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
  const head = onDone ? /^\s*#\s+.*\n+/.exec(text)?.[0] ?? '' : '' // the summary's # name is atop the page already: kept, not edited
  const body = text.slice(head.length)
  const save = () => {
    clearTimeout(timer.current)
    const v = unsaved.current === null ? null : head + unsaved.current
    if (v === null) return
    unsaved.current = null
    onSaved(v)
    Promise.resolve(typeof id === 'string' ? id : id()).then((x) => call(onDone ? 'meetings:summary' : 'meetings:notes', x, v)).catch((err) => toast(errText(err))) // `id()`: the meeting made on the first save
  }
  useEffect(() => save, [])
  // notes.md changed by someone else (Sync, an agent): shown unless you have edits waiting, which win
  useEffect(() => {
    if (unsaved.current === null && el.current && el.current.value !== body) el.current.value = body
  }, [text])
  return (
    <textarea ref={el} autoFocus={live || !!onDone} defaultValue={body} placeholder={onDone ? undefined : t('Write notes…')} aria-label={onDone ? t('Summary') : t('My notes')} onBlur={save}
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
/** The automatic summary (Settings → Meetings): its countdown, or why it didn't happen. While it runs, Summarizing… says so. */
function AutoBan({ m, model, has, summarize, pick }: { m: Meeting; model: ModelChoice | null; has: boolean; summarize: () => void; pick: (el: Element) => void }) {
  const a = m.auto
  const now = useNow(1000)
  if (a?.at) {
    const s = Math.max(0, Math.ceil((a.at - now) / 1000))
    return (
      <div className="wban info">
        <span>{s ? t('Summarizing in {s}s with {model}. Finish your notes: they go in it.', { s, model: model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : '' }) : t('Starting the summary…')}</span>
        <button className="btn" onClick={() => call('meetings:autoSkip', m.id)}>{t('Skip')}</button>
        <button className="btn go" onClick={() => call('meetings:autoNow', m.id)}>{t('Summarize now')}</button>
      </div>
    )
  }
  if (a?.error) return (
    <div className="wban err">
      <span>{t('The summary didn’t come out: {error}', { error: a.error })}</span>
      <button className="btn" onClick={(e) => pick(e.currentTarget)}>{t('Other agent…')}</button>
      <button className="btn go" onClick={summarize}>{t('Try again')}</button>
    </div>
  )
  if (a?.skipped && !has) return (
    <div className="wban info">
      <span>{a.skipped === 'label' ? t('Not summarized on its own: {label} is summarized by hand.', { label: shown(m.label ?? '') }) : t('Not summarized on its own: it was short.')}</span>
      <button className="btn" onClick={() => openSettings('meetings')}>{t('Settings')}</button>
      <button className="btn go" onClick={summarize}>{t('Summarize')}</button>
    </div>
  )
  return null
}

const TgSpin = () => <span className="tgspin" aria-hidden>tg</span>

/**
 * An in-person meeting, once stopped: the names an agent put on its lines from what was said. Only what it wasn't sure of is listed
 * (a guess, or one of two), each settled in a click; lines nobody could place stay "Someone" in the transcript, where any name can be changed.
 */
function WhoSaid({ m, lines, why, set, menu, jump, name }: { m: Meeting; lines: Bubble[]; why: Record<string, { why?: string; or?: string }>; set: (at: string, name: string) => void; menu: (el: Element, at: string) => void; jump: (at: string) => void; name: () => void }) {
  const none = lines.filter((l) => l.who === 'room').length
  if (m.named === 'running') return <div className="mwhos"><p><TgSpin />{t('Putting the names on the transcript, from what was said…')}</p></div>
  if (m.named !== 'done') return none ? <div className="mwhos"><p>{t('The transcript has no names yet.')}<button className="btn" onClick={name}>{t('Put names on')}</button></p></div> : null
  const guesses = lines.filter((l) => l.guess)
  if (!guesses.length && !none) return null
  const first = (n: string) => n.split(' ')[0]
  return (
    <div className="mwhos">
      <div className="hd"><b>{t('Who said what')}</b><small>{t('{n} of {all} lines named', { n: lines.length - none, all: lines.length })}</small></div>
      {guesses.slice(0, 4).map((l, i) => {
        const or = why[l.at]?.or
        return (
          <div key={l.at + i} className="row">
            <button className="at" title={t('Where it was said')} onClick={() => jump(l.at)}>{l.at.replace(/^00:/, '')}</button>
            <span><q>{l.text}</q>{why[l.at]?.why && <small>{why[l.at].why}</small>}</span>
            {or && or !== l.name
              ? <><button className="btn" onClick={() => set(l.at, l.name!)}>{first(l.name!)}</button><button className="btn" onClick={() => set(l.at, or)}>{first(or)}</button></>
              : <><button className="btn" onClick={() => set(l.at, l.name!)}>{t('Yes, {name}', { name: first(l.name!) })}</button><button className="btn" onClick={(e) => menu(e.currentTarget, l.at)}>{t('Someone else')}</button></>}
          </div>
        )
      })}
      {(guesses.length > 4 || none > 0) && (
        <p className="ft">
          {guesses.length > 4 && t('More guesses in the transcript: {n}.', { n: guesses.length - 4 })}{' '}
          {none > 0 && t('Lines with no name: {n}. The summary says “the team” for those. Click a name in the transcript to change it.', { n: none })}
        </p>
      )}
    </div>
  )
}

function Detail({ m }: { m: Meeting }) {
  const live = useApp((s) => (s.meetLive?.id === m.id ? s.meetLive : null))
  const busy = useApp((s) => !!s.meetLive) // another one recording
  const sel = useApp((s) => s.meetSel)
  const chat = useApp((s) => (sel.chatId ? s.chats[sel.chatId] : undefined))
  const summaryBusy = useApp((s) => !!(m.chatIds.summary && s.chats[m.chatIds.summary]?.busy)) || !!m.auto?.running // the automatic one's chat isn't loaded here
  const askBusy = useApp((s) => !!(m.chatIds.live && s.chats[m.chatIds.live]?.busy)) // its Ask chat may edit notes.md
  const [doc, setDoc] = useState<{ transcript: string; notes: string; summary: string; snapshots: string[]; actions: StoredItem[] | null; who?: { people: string[]; why: Record<string, { why?: string; or?: string }> } } | null>(null)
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
  }, [m.id, m.title, live?.status, summaryBusy, askBusy, m.chatIds.summary, editing, m.named]) // a rename rewrites the transcript's heading; an edit may rewrite actions.json; names go on an in-person one's lines
  // in person: who said a line, set by hand (its "Who said what", or the name on the line)
  const setWho = (at: string, name: string) => void call('meetings:who', m.id, at, name).then(() => call('meetings:get', m.id)).then(setDoc).catch((err) => toast(errText(err)))
  const whoMenu = (el: Element, at: string) => menuAt(el, [...(doc?.who?.people ?? []).map((p) => ({ label: p, onClick: () => setWho(at, p) })), { label: t('Nobody in particular'), onClick: () => setWho(at, '') }])
  const lines = useMemo(() => (m.room ? spoken(doc?.transcript ?? '') : []), [doc?.transcript, !m.room])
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

  // its kept audio: a click on a line plays it from there, and the line being heard is marked
  const vol = live?.vol
  const base = useMemo(() => bubbles(doc?.transcript ?? '', streamed, { me: '', them: '' }), [doc?.transcript, streamed])
  // what's being said right now changes on every partial: only the trailing bubbles take it, without reparsing the rest
  const said = useMemo(() => {
    if (!vol?.me && !vol?.them) return base
    const out = [...base]
    for (const side of ['them', 'me'] as const) {
      if (!vol[side]) continue
      const who = m.room ? 'room' : side // one microphone: whoever it is
      const last = out.at(-1)
      if (last?.who === who) out[out.length - 1] = { ...last, vol: vol[side] }
      else out.push({ who, at: '', text: '', vol: vol[side] })
    }
    return out
  }, [base, vol])
  // lines selected to cut out of the audio (first, last): a new selection replaces them, with ⌘ it adds; a click clears them
  const [picks, setPicks] = useState<Cut[]>([])
  useEffect(() => setPicks([]), [m.id])
  const pickCuts = useMemo(() => lineCuts(said.map((b) => b.at ?? ''), picks), [said, picks])
  const audio = useAudio(m, !!live, pickCuts)
  const pickLines = (e: React.MouseEvent) => {
    const s = getSelection()
    if (!s || s.isCollapsed) return e.metaKey || setPicks([])
    const line = (n: Node | null) => Number((n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>('.mb[data-i]')?.dataset.i ?? NaN)
    const [i, j] = [line(s.anchorNode), line(s.focusNode)].sort((x, y) => x - y)
    if (Number.isFinite(i) && Number.isFinite(j)) setPicks((p) => [...(e.metaKey ? p : []), [i, j]])
  }
  const picked = (i: number) => picks.some(([a, b]) => i >= a && i <= b)
  const heard = useMemo(() => new Set(audio.now ? lineAt(said.map((b) => b.at ?? ''), audio.now) : []), [audio.now, said])
  const first = Math.min(...heard)
  useEffect(() => {
    if (Number.isFinite(first)) scroller.current?.querySelectorAll('.mb')[first]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [first])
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

  const pick = (el: Element) => popAt(el, <ModelPicker latest value={model} onPick={(x) => { setModel(x); keep(MODEL_KEY, x); void setPref({ summaryModel: x }) }} />)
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
  const drop = (x: StoredItem) => {
    const put = (back: boolean) => setDoc((d) => d && { ...d, actions: back ? [...d.actions!, x].sort((a, b) => a.i - b.i) : d.actions!.filter((y) => y.i !== x.i) })
    put(false)
    call('meetings:gone', m.id, x.i, true).then(() => toast(t('Deleted'), () => void call('meetings:gone', m.id, x.i, false).then(() => put(true)))).catch((err) => (put(true), toast(errText(err))))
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
    ], true)
  }
  const more = (el: Element) => menuAt(el, live ? [
    { label: t('Rename'), icon: <Icon d={RENAME} />, onClick: rename },
    { label: t('Reveal in {app}', { app: OS.files }), icon: <Icon d={FOLDER} />, onClick: () => call('meetings:reveal', m.id) },
  ] : [
    { label: t('Rename'), icon: <Icon d={RENAME} />, onClick: rename },
    ...(hasSummary ? [{ label: t('Edit summary'), icon: <Icon d={PENCIL} />, onClick: () => { setTab('summary'); setEditing(true) } }] : []),
    ...(m.chatIds.summary && hasSummary && !summaryBusy ? [{ label: t('Summary chat'), icon: <Icon d={BUBBLE} />, onClick: () => withModel((x) => meetingChat(m.id, x, 'summary')) }] : []),
    ...(hasSummary && !summaryBusy ? [{ label: t('Regenerate…'), icon: <Icon d={REDO} />, onClick: () => regenerate(el) }] : []),
    { sep: true },
    { label: t('Resume recording'), icon: <Icon d={PLAY} />, disabled: busy, onClick: () => void resumeMeeting(m.id) },
    ...(m.event?.editable && hasSummary ? [{ label: t('Add to event'), icon: <Icon d={CALPLUS} />, onClick: () => void popAt(el, <EventNotes m={m} />) }] : []),
    { label: t('Reveal in {app}', { app: OS.files }), icon: <Icon d={FOLDER} />, onClick: () => call('meetings:reveal', m.id) },
    { sep: true },
    { label: t('Delete meeting'), icon: <Icon d={TRASH} />, danger: true, onClick: del },
  ], true)

  // the screens shared: in the summary's margin by the line they back, one unfolded under it (↑↓ the next, Esc folds); the rest behind the footer's chip
  const placed = useMemo(() => (doc?.summary ?? '').split('\n').flatMap((l) => { const s = SNAPSHOT_LINE.exec(l); return s ? [{ f: s[2], alt: s[1] }] : [] }), [doc?.summary])
  const [shot, setShot] = useState<string | null>(null)
  const [seen, setSeen] = useState(0) // how many the chip's tray has shown: the rest are new
  const jumpTo = (at: string) => openMeeting(m.id, sel.chatId ?? undefined, { at })
  const alt = (f: string) => placed.find((x) => x.f === f)?.alt || t('Shared screen at {at}', { at: shotAt(f) })
  const view = (files: string[], f: string) => viewImages(files.map((g) => ({ src: shotSrc(m.id, g), alt: alt(g) })), files.indexOf(f))
  const stepShot = (d: number) => setShot((f) => placed[placed.findIndex((x) => x.f === f) + d]?.f ?? f)
  const visible = useVisible()
  useEffect(() => {
    if (!shot || !visible) return
    document.querySelector('.mexp')?.scrollIntoView({ block: 'nearest' })
    const key = (e: KeyboardEvent) => {
      const ui = useUi.getState()
      if (ui.menu || ui.pop || ui.view || (e.target as Element).closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      if (e.key === 'Escape') setShot(null)
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') (e.preventDefault(), stepShot(e.key === 'ArrowDown' ? 1 : -1))
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [shot, placed, visible])
  const unfold = (f: string, name: string) => {
    const at = shotAt(f)
    const i = placed.findIndex((x) => x.f === f)
    const line = lineAt(said.map((b) => b.at ?? ''), at).map((j) => said[j])
    return (
      <div className="mexp">
        <img src={shotSrc(m.id, f)} alt={name} title={t('Full size')} onClick={() => view(placed.map((x) => x.f), f)} />
        <div className="side">
          <div className="hd"><span className="ts">{at.replace(/^00:/, '')}</span><b>{name}</b><span className="grow" /><span>{t('{i} of {n}', { i: i + 1, n: placed.length })}</span></div>
          {line[0] && <q>{line[0].who === 'me' ? t('Me') : t('Them')}: “{line.map((b) => b.text).join(' ')}”</q>}
          <div className="keys"><span><kbd>↑</kbd> <kbd>↓</kbd> {t('next screen')}</span><span><kbd>esc</kbd> {t('fold')}</span></div>
          <div className="acts">
            <button className="cb" onClick={() => jumpTo(at)}><Icon d={LINES} />{t('What was said')}</button>
            <span className="grow" />
            <button className="cb ic" disabled={i <= 0} title={t('Previous')} aria-label={t('Previous')} onClick={() => stepShot(-1)}><Icon d="M6 15l6-6 6 6" /></button>
            <button className="cb ic" disabled={i >= placed.length - 1} title={t('Next')} aria-label={t('Next')} onClick={() => stepShot(1)}><Icon d="M6 9l6 6 6-6" /></button>
            <button className="cb ic" title={t('Close')} aria-label={t('Close')} onClick={() => setShot(null)}><Icon d="M18 6L6 18M6 6l12 12" /></button>
          </div>
        </div>
      </div>
    )
  }
  const tray = (el: Element, files: string[], sub?: string) => {
    setSeen(doc?.snapshots.length ?? 0)
    popAt(el, (
      <div className="mtray">
        <div className="hd"><Icon d={SCREEN} /><b>{t('Shared screens')}</b>{sub && <span>{sub}</span>}</div>
        <div className="row">
          {files.map((f) => (
            <figure key={f}>
              <img src={shotSrc(m.id, f)} alt={alt(f)} onClick={() => (closePop(), view(files, f))} />
              <figcaption>
                <button className="ts" title={t('What was said then')} onClick={() => (closePop(), jumpTo(shotAt(f)))}>{shotAt(f).replace(/^00:/, '')}</button>
                {placed.some((x) => x.f === f && x.alt) && <b>{alt(f)}</b>}
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    ))
  }
  const unplaced = (doc?.snapshots ?? []).filter((f) => !placed.some((x) => x.f === f))

  // Ask, at the bottom: Enter asks the meeting's chat beside; while recording, chips for what you'd ask mid-call
  const [q, setQ] = useState('')
  const askRef = useRef<HTMLInputElement>(null)
  const [asking, setAsking] = useState(false)
  const ask = (text: string) => withModel(async (x) => {
    try {
      const c = await call('meetings:chat', m.id, x, 'live')
      openMeeting(m.id, c)
      if (text.trim()) void (useApp.getState().chats[c]?.busy ? steer : send)(c, text.trim(), []) // mid-answer: it takes it in
      setQ('')
    } catch (err) {
      toast(errText(err))
    }
  })
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!e.metaKey || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'j' || useApp.getState().view !== 'meetings') return
      e.preventDefault()
      askRef.current?.focus()
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [])
  const [away, setAway] = useState<number | null>(null) // how far into the recording you last left the window
  useEffect(() => {
    if (!live) return
    const left = () => setAway(Date.now() - m.startedAt)
    addEventListener('blur', left)
    return () => removeEventListener('blur', left)
  }, [!!live])
  const chips: [string, string, string, ReactNode?][] = [
    [MISSED, t('Missed'), away === null ? t('What did I miss in the last 5 minutes? Just the gist, with the times.') : t('What did I miss since {at}? Just the gist, with the times.', { at: clock(away) }), away !== null && <small>{t('since {at}', { at: clock(away) })}</small>],
    [CHECK, t('Decisions'), t('What has been decided so far?')],
    [QUESTION, t('Questions'), t('What questions should I ask now?')],
    [REPLY, t('Reply'), t('Draft my reply to what was just said, in the language it was said in.')],
  ]

  const status = live
    ? live.status === 'starting' ? t('Starting…') : live.status === 'installing' ? t('Getting the speech model ready…') : live.status === 'stopping' ? t('Finishing the transcript…') : live.status === 'paused' ? t('Paused') : t('Recording')
    : `${when(m.startedAt)}${length(m)} · ${MEETING_LANGS[m.lang]}`
  const side = sel.chatId && chat
  const tplButton = (
    <button className="cb tplb" disabled={summaryBusy} title={hasSummary ? t('Rewrite the summary with another template; your notes stay as typed') : t('Enhance the notes with a template')} onClick={(e) => regenerate(e.currentTarget)}>
      <Icon d={DOC} /><em>{tpls.find((x) => x.id === (m.template ?? 'auto'))?.name ?? t('Auto')}</em><Icon d="M6 9l6 6 6-6" />
    </button>
  )
  const txButton = <button className={`cb${tx ? ' on' : ''}`} aria-pressed={tx} title={tx ? t('Hide the transcript') : t('Show the transcript')} onClick={() => showTx(!tx)}><Icon d={LINES} /><span>{t('Transcript')}</span></button>
  const n = doc?.snapshots.length ?? 0
  const recording = live?.status === 'recording' || live?.status === 'paused'

  return (
    <div className="wmain">
      <div className={live ? 'tbar mh live' : 'tbar mh'}>
        <b ref={name} key={m.title} className="mname" contentEditable={naming ? 'plaintext-only' : false} suppressContentEditableWarning title={naming ? undefined : t('Click to rename')} onClick={() => !naming && rename()}
          onBlur={(e) => named(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); e.currentTarget.textContent = shown(m.title); e.currentTarget.blur() }
          }}>{shown(m.title)}</b>
        <button className="mchip" style={tint(m.label)} title={t('Who this meeting is for')} onClick={(e) => popAt(e.currentTarget, <LabelEdit m={m} />)}>{m.label ? shown(m.label) : t('Add label')}</button>
        <small className={live ? 'mrec' : ''}>{live && <span className="led busy" style={{ ['--sc' as any]: 'var(--err)' }} />}{status}{live?.status === 'recording' && <Elapsed from={m.startedAt} />}</small>
        {live?.status === 'recording' && <Meters room={!!m.room} />}
        <span className="grow" />
        {m.event && <EventLine e={m.event} on={m.onEvent} />}
      </div>
      {live?.status === 'recording' && live.ended && <CallEnded until={live.ended} bar />}
      {live && (live.warn || live.status === 'installing') && (
        <div className="wban warn">{live.warn ?? t('Getting the {lang} speech model ready. The first time downloads it, which can take a minute.', { lang: MEETING_LANGS[m.lang] })}</div>
      )}
      {!live && <AutoBan m={m} model={model} has={hasSummary} summarize={summarize} pick={pick} />}
      <div className={`wbody mbody${side ? '' : ' solo'}`}>
        <div className="mdoc">
          {find && (
            <div className="mdrow">
              <div className="mfindb">
                <Icon d={SEARCH} />
                <b>{find}</b>
                <span>{count ? t('{i} of {n}', { i: Math.min(hit, count - 1) + 1, n: count }) : t('Not shown here')}</span>
                <button title={t('Previous')} aria-label={t('Previous')} onClick={() => step(-1)}><Icon d="M6 15l6-6 6 6" /></button>
                <button title={t('Next')} aria-label={t('Next')} onClick={() => step(1)}><Icon d="M6 9l6 6 6-6" /></button>
                <button title={t('Close')} aria-label={t('Close')} onClick={() => setFind('')}><Icon d="M18 6L6 18M6 6l12 12" /></button>
              </div>
            </div>
          )}
          <div className="mpanes" ref={panes}>
            <div className="mpaper">
              <div className="mphead">
                <h3>{shown(m.title)}</h3>
                <small>{new Date(m.startedAt).toLocaleDateString(dateLocale(), { weekday: 'long', month: 'long', day: 'numeric' })}{m.label && ` · ${shown(m.label)}`}{m.from && ` · ${t('Shared by {name}', { name: m.from.name })}`}</small>
              </div>
              {m.room && !live && doc?.who && <WhoSaid m={m} lines={lines} why={doc.who.why} set={setWho} menu={whoMenu} jump={jumpTo} name={() => withModel((x) => void call('meetings:names', m.id, x).catch((err) => toast(errText(err))))} />}
              {doc && (
                <div className="mnotes" hidden={showSummary}>
                  <NotesPad id={m.id} text={doc.notes} live={!!live} onSaved={(notes) => setDoc((d) => d && { ...d, notes })} />
                </div>
              )}
              {showSummary && (editing
                ? <div className="mnotes"><NotesPad id={m.id} text={doc!.summary} live={false} onDone={() => setEditing(false)} onSaved={(summary) => setDoc((d) => d && { ...d, summary })} /></div>
                : (
                  <div className={`msum${n ? ' wrail' : ''}`}>
                    {summaryDoc(m.id, doc!.summary, { open: shot, toggle: (f) => setShot(shot === f ? null : f), unfold }, mine, doc!.actions ? { items: doc!.actions, tick, del: drop, jump: jumpTo } : undefined)}
                    {unplaced.length > 0 && (
                      <div className="mthmore">
                        <button className="mth" title={t('Screens the summary didn’t place')} onClick={(e) => tray(e.currentTarget, unplaced, t('Not placed in the summary'))}>
                          <img src={shotSrc(m.id, unplaced[0])} alt="" /><small>{placed.length ? t('+{n} more', { n: unplaced.length }) : t('{n} screens', { n: unplaced.length })}</small>
                        </button>
                      </div>
                    )}
                  </div>
                ))}
            </div>
            {tx && (
              <div className="mtx chat mdrawer" ref={scroller} onMouseUp={live ? undefined : pickLines}
                onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48 }}>
                {said.length ? said.map((b, i) => (
                  <div key={i} className={`mb ${b.who}${b.at && audio.has(b.at) ? ' play' : ''}${heard.has(i) ? ' now' : ''}${picked(i) ? ' pick' : ''}`} data-at={b.at || undefined} data-i={i}
                    title={b.at && audio.has(b.at) ? t('Click to hear it') : undefined}
                    onClick={b.at && audio.has(b.at) ? (e) => { if (getSelection()?.isCollapsed !== false && !(e.target as Element).closest('button')) audio.play(b.at) } : undefined}>
                    <small>
                      {b.who === 'me' ? t('Me') : b.who === 'them' ? t('Them') : b.who === 'name' && !doc?.who ? `${b.name}${b.guess ? '?' : ''}` /* an imported one: its lines came with their names */ : !live && doc?.who && b.at && (
                        <button className={`mwho${b.guess ? ' guess' : b.who === 'room' ? ' none' : ''}`} title={doc.who.why[b.at]?.why ?? t('Who said this?')} onClick={(e) => whoMenu(e.currentTarget, b.at)}>{b.who === 'name' ? `${b.name}${b.guess ? '?' : ''}` : t('Someone')}</button>
                      )}
                      {b.at && `${b.who === 'room' && (live || !doc?.who) ? '' : ' · '}${b.at.replace(/^00:/, '')}`}
                    </small>
                    <p>{b.text}{b.vol && <span className="vol">{b.text ? ' ' : ''}{b.vol}</span>}</p>
                  </div>
                )) : <p className="sempty">{live ? t('Listening…') : t('Nothing was transcribed.')}</p>}
                {audio.bar}
              </div>
            )}
          </div>
          <div className="mfoot">
            {live && m.event && <Hair e={m.event} />}
            {live && asking && (
              <div className="achips">
                {chips.map(([d, label, prompt, extra]) => <button key={label} className="qp" onMouseDown={(e) => e.preventDefault()} onClick={() => ask(prompt)}><Icon d={d} />{label}{extra}</button>)}
              </div>
            )}
            <div className="l">
              {live ? (
                <>
                  <button className="cb ic rec" disabled={live.status === 'stopping'} title={t('Stop recording')} aria-label={t('Stop recording')} onClick={() => call('meetings:stop')}><Icon d={STOP} /></button>
                  {recording && (live.status === 'paused'
                    ? <button className="cb resume" onClick={() => call('meetings:pause', false)}><Icon d={PLAY} />{t('Resume')}</button>
                    : <button className="cb ic mpause" title={t('Pause')} aria-label={t('Pause')} onClick={() => call('meetings:pause', true)}><Icon d={PAUSE} /></button>)}
                  {recording && <LiveMic mic={live.mic ?? ''} />}
                  {recording && canKeepAudio && (
                    <button className={`cb maudl${live.audio ? '' : ' off'}`} aria-pressed={!!live.audio} title={live.audio ? t('The audio is being kept, to hear any line later. Click to stop and throw away what this recording kept.') : t('Only the transcript is kept. Click to keep the audio from here on.')}
                      onClick={() => call('meetings:audioLive', !live.audio).catch((err) => toast(errText(err)))}>
                      <Icon d={WAVE} /><span>{live.audio ? t('Audio kept') : t('No audio')}</span>
                    </button>
                  )}
                </>
              ) : (
                <>
                  {hasSummary && (
                    <span className="dseg" role="radiogroup">
                      <button role="radio" aria-checked={showSummary} onClick={() => setTab('summary')}>{hasNotes ? t('Enhanced notes') : t('Summary')}</button>
                      <button role="radio" aria-checked={!showSummary} onClick={() => setTab('notes')}>{t('My notes')}</button>
                    </span>
                  )}
                  {txButton}
                </>
              )}
            </div>
            <label className={`mfask${asking ? ' focus' : ''}`}>
              <input ref={askRef} value={q} placeholder={live ? t('Ask about what’s being said…') : t('Ask about this meeting')} onChange={(e) => setQ(e.target.value)} onFocus={() => setAsking(true)} onBlur={() => setAsking(false)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) ask(q); if (e.key === 'Escape') e.currentTarget.blur() }} />
              <button className="mdl" title={t('The agent for this meeting’s chats')} onClick={(e) => pick(e.currentTarget)}>
                {model && acctLogo(model.accountId)}{model ? modelLabel(model) : t('Pick an agent')}
              </button>
              <kbd>⌘J</kbd>
              <button className="go" title={live ? t('Ask about what was said so far; the recording keeps going') : t('Ask about this meeting')} aria-label={t('Ask')} onClick={() => ask(q)}><Icon d="M12 19V5M6 11l6-6 6 6" /></button>
            </label>
            <div className="r">
              {live && txButton}
              {n > 0 && !showSummary && (
                <button className={`cb mshots${n > seen ? ' fresh' : ''}`} title={t('Shared screens')} onClick={(e) => tray(e.currentTarget, live ? [...doc!.snapshots].reverse() : doc!.snapshots, live ? t('{n} so far · the summary places them by their line', { n }) : undefined)}>
                  <Icon d={SCREEN} />{n === 1 ? t('1 screen') : t('{n} screens', { n })}{live && n > seen && <span className="nw">{t('new')}</span>}
                </button>
              )}
              {!live && (summaryBusy
                ? m.chatIds.summary && <button className="cb" title={t('The chat that wrote the summary: ask it for changes')} onClick={() => withModel((x) => meetingChat(m.id, x, 'summary'))}><TgSpin />{m.named === 'running' ? t('Putting names on…') : hasSummary || !hasNotes ? t('Summarizing…') : t('Enhancing…')}</button>
                : (
                  <>
                    {(hasSummary || hasNotes) && tplButton}
                    {!hasSummary && <button className="cb go" onClick={summarize}>{hasNotes ? t('Enhance notes') : t('Summarize')}</button>}
                  </>
                ))}
              {!live && hasSummary && (editing
                ? <button className="cb on" title={t('Back to the summary as it reads')} onClick={() => setEditing(false)}>{t('Done editing')}</button>
                : (
                  <>
                    <span className="msplit">
                      <button className="cb" title={t('Copy the summary, formatted for Gmail, Docs or Notion')} onClick={copySummary}><Icon d={COPY} /><span>{t('Copy')}</span></button>
                      <button className="cb" title={t('Other ways to copy')} aria-label={t('Other ways to copy')} onClick={(e) => copyMenu(e.currentTarget)}><Icon d="M6 9l6 6 6-6" /></button>
                    </span>
                    <button className="cb" title={t('Post its card and summary to a Slack channel')} onClick={(e) => popAt(e.currentTarget, <SlackSend m={m} shots={placed} />)}><SlackLogo /><span>{t('Send')}</span></button>
                  </>
                ))}
              {!live && !editing && doc && (hasSummary || base.length > 0) && (
                <button className="cb" title={t('The meeting as a file someone else can import: its summary and transcript')} onClick={(e) => popAt(e.currentTarget, <ShareMeeting m={m} hasNotes={hasNotes} />)}><Icon d={SHARE} /><span>{t('Share meeting')}</span></button>
              )}
              <button className="cb ic" title={t('More')} aria-label={t('More')} onClick={(e) => more(e.currentTarget)}><Icon d={DOTS} /></button>
            </div>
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

/** 32:14 into the meeting, 1:02:05 past an hour. */
const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), p = (x: number) => String(x).padStart(2, '0')
  return `${h ? `${h}:` : ''}${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`
}
const Elapsed = ({ from }: { from: number }) => <span className="t">{clock(useNow(1000) - from)}</span>
/** How far into its event the call is, along the footer's top edge. */
const Hair = ({ e }: { e: CalEvent }) => <span className="hair"><b style={{ width: `${Math.min(100, Math.max(0, ((useNow() - e.start) / (e.end - e.start)) * 100))}%` }} /></span>
const RENAME = 'M5 7.5h14M5 12h9M5 16.5h6M17 13v7M15 13h4M15 20h4'
const PENCIL = 'M4.5 19.5h4l10-10-4-4-10 10zM13 7l4 4'
const BUBBLE = 'M5 5.5h14a1.5 1.5 0 011.5 1.5v8.5A1.5 1.5 0 0119 17h-7l-4.5 3.5V17H5a1.5 1.5 0 01-1.5-1.5V7A1.5 1.5 0 015 5.5z'
const PLAY = 'M8 5.5v13l10-6.5z'
const PAUSE = 'M9 6v12M15 6v12'
const STOP = 'M8.5 6.5h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z'
const FOLDER = 'M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z'
const TRASH = 'M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12'
const CALPLUS = 'M6 5.5h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2zM4 10h16M8.5 3.5v4M15.5 3.5v4M12 12.5v5M9.5 15h5'
const LINES = 'M5 6.5h14M5 10.5h10M5 14.5h14M5 18.5h7'
const SCREEN = 'M5.5 4.5h13a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2zM9 19.5h6M12 16v3.5'
const MISSED = 'M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17zM12 7.5V12l3 2'
const QUESTION = 'M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17zM9.6 9.3a2.5 2.5 0 1 1 3.4 2.4c-.6.3-1 .8-1 1.5v.4M12 16.8v.1'
const REPLY = 'M9.5 14.5L4.5 9.5l5-5M4.5 9.5h9a6 6 0 0 1 6 6v3'
