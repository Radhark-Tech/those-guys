import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useApp, set, shown, toast } from '../state/store'
import { openMeeting, quickMeeting, recordEvent, refreshCal, refreshMeetings } from '../state/actions'
import { call, canRecordMeetings, errText, isWin } from '../api'
import { closePop, confirmDlg, openMenu, popAt, type MenuItem } from '../ui'
import type { CalEvent, Meeting } from '../../shared/types'
import { dateLocale, t } from '../../shared/i18n'

/**
 * Google Calendar in Meetings (main/gcal.ts reads it): what's coming up as a list or a week, where clicking a meeting
 * opens its notes (its prep page until it's recorded); the next one in the rail; the accounts and calendars that count; and a recorded meeting's event.
 */

const G = ({ children }: { children: ReactNode }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden>{children}</svg>
export const CAL = <G><rect x="3.5" y="5" width="17" height="15" rx="2.5" /><path d="M3.5 10h17M8 3v4M16 3v4" /></G>
export const VIDEO = <G><rect x="3" y="6.5" width="12.5" height="11" rx="2.5" /><path d="M15.5 10.5l5.5-3v9l-5.5-3" /></G>
export const MIC = <G><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" /></G>
const CHECK = <G><path d="M5 12.5l4.5 4.5L19 7.5" /></G>
export const PEN = <G><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" /></G>
const PREV = <G><path d="M15 6l-6 6 6 6" /></G>
const NEXT = <G><path d="M9 6l6 6-6 6" /></G>

/* ---------- labels: who a meeting is for ---------- */

export const TINTS = ['--claude', '--codex', '--gemini', '--dev', '--tunnel', '--db', '--new', '--shell']
const hash = (label: string) => [...label].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7)
/** The same label always gets the same color: the one picked for it (a CSS variable on the root, so every chip follows at once), else one from its name. */
export const tint = (label?: string) => ({ ['--cc' as any]: label ? `var(--lc${hash(label)}, var(${TINTS[hash(label) % TINTS.length]}))` : 'var(--faint)' })
const COLORS_KEY = 'tg.labelColors'
const colors = (): Record<string, string> => {
  try {
    return JSON.parse(localStorage.getItem(COLORS_KEY) ?? '{}') ?? {}
  } catch {
    return {}
  }
}
const paint = (label: string, c?: string) => (c ? document.documentElement.style.setProperty(`--lc${hash(label)}`, `var(${c})`) : document.documentElement.style.removeProperty(`--lc${hash(label)}`))
for (const [l, c] of Object.entries(colors())) paint(l, c)
/** The color a label was given by hand, if any. */
export const labelColor = (label: string): string | undefined => colors()[label]
/** Give a label one of the TINTS, or back to the one from its name (`undefined`). */
export const setLabelColor = (label: string, c?: string) => {
  const all = { ...colors(), [label]: c }
  if (!c) delete all[label]
  try {
    localStorage.setItem(COLORS_KEY, JSON.stringify(all))
  } catch {}
  paint(label, c)
}

/* ---------- time ---------- */

export const hm = (ms: number) => new Date(ms).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })
const dayOf = (ms: number) => new Date(ms).setHours(0, 0, 0, 0)
const plusDays = (ms: number, n: number) => new Date(ms).setDate(new Date(ms).getDate() + n) // DST-safe
const monday = (ms: number) => plusDays(dayOf(ms), -((new Date(ms).getDay() + 6) % 7))
/** Now, again every 30 seconds: countdowns and "starting soon" move on their own. */
export function useNow(every = 30_000) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), every)
    return () => clearInterval(i)
  }, [every])
  return now
}
/** Ana, Rafael, and 3 more. */
export const who = (ev: CalEvent, n = 2) => {
  const names = ev.attendees.map((a) => a.name ?? a.email.split('@')[0])
  return names.length > n ? t('{names}, and {n} more', { names: names.slice(0, n).join(', '), n: names.length - n }) : names.join(', ')
}

/** The meetings recorded from an event, by its key. */
const useRecorded = () => {
  const meetings = useApp((s) => s.meetings)
  return useMemo(() => new Map(meetings.flatMap((m) => (m.event ? [[m.event.key, m] as const] : []))), [meetings])
}

/** Clicking a meeting: open it once recorded, else its prep page (notes before it, a brief, recording it). */
export async function pick(ev: CalEvent) {
  await refreshMeetings().catch(() => {}) // the list loads with Meetings' view, and the rail opens one from any view
  const m = useApp.getState().meetings.find((x) => !x.prep && x.event?.key === ev.key)
  if (m) return openMeeting(m.id)
  set({ view: 'meetings', meetSel: { id: null, ev: ev.key } })
}

/** Record the event now (into its prepped notes, main sees to that), asking first when it isn't about to start; `join` opens its call too. */
export function record(ev: CalEvent, join = false) {
  if (useApp.getState().meetLive) return toast(t('A meeting is being recorded. Stop it to start another.'))
  if (ev.start - Date.now() < 15 * 60_000) return void recordEvent(ev, join)
  const when = new Date(ev.start).toLocaleString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  confirmDlg({ title: t('Record “{name}” now?', { name: ev.title }), body: t('It’s on {when}. Recording starts right away.', { when }), yes: t('Record now'), onYes: () => void recordEvent(ev, join) })
}

/* ---------- Meetings' home ---------- */

const MODE_KEY = 'tg.calMode'

/** What's coming up from the connected calendars, as a list (7 days) or a week; Quick meeting records one that isn't on them. */
export function ComingUp() {
  const cal = useApp((s) => s.cal)!
  const liveId = useApp((s) => s.meetLive?.id)
  const rec = useRecorded()
  const now = useNow()
  const [mode, setMode] = useState<'list' | 'week'>(() => (localStorage.getItem(MODE_KEY) === 'week' ? 'week' : 'list'))
  const [step, setStep] = useState(0) // weeks from this one
  const pickMode = (m: 'list' | 'week') => (setMode(m), setStep(0), localStorage.setItem(MODE_KEY, m))
  // what main reads: last week to 5 weeks out (gcal.ts range)
  const min = mode === 'week' ? -1 : 0
  const max = 4
  const failed = cal.accounts.filter((a) => a.error)
  const start = mode === 'week' ? plusDays(monday(now), step * 7) : plusDays(dayOf(now), step * 7)
  const title = mode === 'list' ? t('Coming up') : `${new Date(start).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' })} – ${new Date(plusDays(start, 6)).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' })}`
  return (
    <div className="chome">
      <div className="chead">
        <h2>{title}</h2>
        <div className="seg" role="radiogroup" aria-label={t('Show as')}>
          <button role="radio" aria-checked={mode === 'list'} onClick={() => pickMode('list')}>{t('List')}</button>
          <button role="radio" aria-checked={mode === 'week'} onClick={() => pickMode('week')}>{t('Week')}</button>
        </div>
        <span className="cnav">
          <button disabled={step <= min} onClick={() => setStep(step - 1)} title={mode === 'week' ? t('Previous week') : t('Previous 7 days')} aria-label={t('Previous')}>{PREV}</button>
          <button disabled={step >= max} onClick={() => setStep(step + 1)} title={mode === 'week' ? t('Next week') : t('Next 7 days')} aria-label={t('Next')}>{NEXT}</button>
        </span>
        {step !== 0 && <button className="btn" onClick={() => setStep(0)}>{t('Today')}</button>}
        <span className="grow" />
        <button className="btn crec" disabled={!!liveId || !canRecordMeetings} title={liveId ? t('A meeting is being recorded. Stop it to start another.') : canRecordMeetings ? t('Records now; its summary names it') : t('Recording needs the Mac app for now')} onClick={() => void quickMeeting()}>{MIC}{t('Quick meeting')}</button>
      </div>
      {failed.map((a) => <div key={a.email} className="wban err">{a.email}: {a.error}<button className="btn" onClick={(e) => popAt(e.currentTarget, <div className="mslack"><CalendarSettings /></div>)}>{t('Calendars…')}</button></div>)}
      {mode === 'list' ? <List start={start} now={now} rec={rec} /> : <Week start={start} now={now} rec={rec} />}
      <div className="cfoot">
        {CAL}
        <span>{cal.accounts.map((a) => a.email).join(', ')}</span>
        <button className="mlink" onClick={(e) => popAt(e.currentTarget, <div className="mslack"><CalendarSettings /></div>)}>{t('Calendars…')}</button>
      </div>
    </div>
  )
}

function List({ start, now, rec }: { start: number; now: number; rec: Map<string, Meeting> }) {
  const events = useApp((s) => s.cal!.events)
  const days = Array.from({ length: 7 }, (_, i) => plusDays(start, i))
  const byDay = days.map((d) => [d, events.filter((e) => dayOf(e.start) === d)] as const).filter(([, es]) => es.length)
  if (!byDay.length) return <p className="sempty">{t('Nothing on your calendars in these 7 days.')}</p>
  return (
    <div className="clist">
      {byDay.map(([d, es]) => (
        <div key={d} className="cday">
          <div className="cdd">
            <big>{new Date(d).getDate()}</big>
            <span><b>{new Date(d).toLocaleDateString(dateLocale(), { month: 'long' })}{d === dayOf(now) && <i />}</b>{new Date(d).toLocaleDateString(dateLocale(), { weekday: 'short' })}</span>
          </div>
          <div className="cevs">{es.map((e) => <Row key={e.key} e={e} now={now} rec={rec} />)}</div>
        </div>
      ))}
    </div>
  )
}

function Row({ e, now, rec }: { e: CalEvent; now: number; rec: Map<string, Meeting> }) {
  const liveId = useApp((s) => s.meetLive?.id)
  const p = rec.get(e.key)
  const m = p && !p.prep ? p : undefined // recorded
  const live = !!m && m.id === liveId
  const past = !m && now >= e.end
  const soon = !m && !past && e.start - now < 15 * 60_000
  const range = `${hm(e.start)} – ${hm(e.end)}`
  return (
    <div className={`cev${past ? ' past' : ''}${m ? ' done' : ''}`} style={{ ['--cc' as any]: e.color }} role="button" tabIndex={0}
      onClick={() => void pick(e)} onKeyDown={(k) => k.key === 'Enter' && void pick(e)}
      title={m ? t('Open the meeting') : t('Open its notes')}>
      <span className="t">
        <b>{e.title}</b>
        <small className={soon || live ? 'soon' : ''}>{live ? t('Recording') : soon ? (now >= e.start ? t('Now · {time}', { time: range }) : t('Starting soon · {time}', { time: range })) : range}</small>
      </span>
      {e.label && <span className="mchip" style={tint(e.label)} title={t('Who it’s for, guessed from earlier meetings and the guests’ email')}>{shown(e.label)}</span>}
      {!!e.attendees.length && <span className="cppl">{who(e)}</span>}
      {m ? <span className="cok">{CHECK}{live ? t('Recording') : t('Recorded')}</span> : p ? <span className="cok cpen" title={t('Has notes')}>{PEN}</span> : past && <span className="cok">{t('Not recorded')}</span>}
      {!m && <span className="chint">{PEN}{t('Notes')}</span>}
      {e.meetUrl && now < e.end && <a className="cjoin" href={e.meetUrl} target="_blank" rel="noreferrer" title={t('Open the call')} aria-label={t('Open the call')} onClick={(x) => x.stopPropagation()}>{VIDEO}</a>}
    </div>
  )
}

const H = 36 // px per hour in the week

/** Side by side when they overlap: each event's lane and how many lanes its group has. */
function lanes(list: CalEvent[]) {
  const out = new Map<string, { i: number; n: number }>()
  let group: CalEvent[] = []
  let cols: number[] = []
  let end = 0
  const flush = () => {
    for (const e of group) out.get(e.key)!.n = Math.max(1, cols.length)
    group = []
    cols = []
  }
  for (const e of [...list].sort((a, b) => a.start - b.start)) {
    if (e.start >= end) flush()
    let i = cols.findIndex((c) => c <= e.start)
    if (i < 0) i = cols.push(0) - 1
    cols[i] = e.end
    out.set(e.key, { i, n: 1 })
    group.push(e)
    end = Math.max(end, e.end)
  }
  flush()
  return out
}

function Week({ start, now, rec }: { start: number; now: number; rec: Map<string, Meeting> }) {
  const events = useApp((s) => s.cal!.events)
  const liveId = useApp((s) => s.meetLive?.id)
  const all = Array.from({ length: 7 }, (_, i) => plusDays(start, i))
  const of = (d: number) => events.filter((e) => dayOf(e.start) === d)
  const days = all.filter((d, i) => i < 5 || of(d).length) // the weekend when it has something
  const inWeek = events.filter((e) => e.start >= start && e.start < plusDays(start, 7))
  const hour = (ms: number) => (ms - dayOf(ms)) / 3_600_000
  const lo = Math.max(0, Math.min(9, ...inWeek.map((e) => Math.floor(hour(e.start)))))
  const hi = Math.min(24, Math.max(18, ...inWeek.map((e) => (dayOf(e.end) > dayOf(e.start) ? 24 : Math.ceil(hour(e.end))))))
  const height = (hi - lo) * H
  return (
    <div className="cweek" style={{ gridTemplateColumns: `40px repeat(${days.length}, minmax(0,1fr))` }}>
      <div className="whd" />
      {days.map((d) => (
        <div key={d} className={`whd${d === dayOf(now) ? ' today' : ''}`}>{new Date(d).toLocaleDateString(dateLocale(), { weekday: 'short' })} <big>{new Date(d).getDate()}</big></div>
      ))}
      <div className="whrs" style={{ height }}>
        {Array.from({ length: hi - lo }, (_, i) => <span key={i} style={{ top: i * H }}>{lo + i}</span>)}
      </div>
      {days.map((d) => {
        const es = of(d)
        const ln = lanes(es)
        return (
          <div key={d} className="wcol" style={{ height, ['--h' as any]: `${H}px` }}>
            {d === dayOf(now) && hour(now) >= lo && hour(now) <= hi && <div className="wnow" style={{ top: (hour(now) - lo) * H }} />}
            {es.map((e) => {
              const p = rec.get(e.key)
              const m = p && !p.prep ? p : undefined
              const { i, n } = ln.get(e.key)!
              const top = Math.max(0, (hour(e.start) - lo) * H)
              const bottom = Math.min(height, (dayOf(e.end) > d ? 24 - lo : hour(e.end) - lo) * H)
              const past = !m && now >= e.end
              return (
                <div key={e.key} className={`wb${m ? ' done' : ''}${past ? ' past' : ''}${m && m.id === liveId ? ' live' : ''}`}
                  style={{ ['--cc' as any]: e.color, top, height: Math.max(18, bottom - top - 2), left: `calc(${(i / n) * 100}% + 2px)`, width: `calc(${100 / n}% - 4px)` }}
                  title={`${e.title} · ${hm(e.start)} – ${hm(e.end)}${m ? '' : `\n${t('Open its notes')}`}`}
                  onClick={() => void pick(e)}>
                  <b>{e.title}{m ? CHECK : p && PEN}</b>
                  {bottom - top >= 34 && <small>{hm(e.start)}</small>}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}

/* ---------- the rail: the next meeting today ---------- */

/** At the rail's bottom: the next meeting's time, and how long until it inside 15 minutes; click for today's agenda. */
export function NextMeeting() {
  const events = useApp((s) => s.cal?.events)
  const rec = useRecorded()
  const now = useNow()
  const next = events?.find((e) => e.end > now && dayOf(e.start) === dayOf(now))
  if (!next) return null
  const mins = Math.ceil((next.start - now) / 60_000)
  const agenda = (): MenuItem[] => {
    const row = (e: CalEvent): MenuItem => ({
      icon: <span className="cdot" style={{ background: e.color }} />,
      label: <span className="cag"><time>{hm(e.start)}</time>{e.title}{rec.get(e.key) && (rec.get(e.key)!.prep ? PEN : CHECK)}</span>,
      onClick: () => void pick(e),
    })
    const today = events!.filter((e) => dayOf(e.start) === dayOf(now))
    const tomorrow = events!.filter((e) => dayOf(e.start) === plusDays(dayOf(now), 1))
    return [
      { heading: t('Today') }, ...today.map(row),
      ...(tomorrow.length ? [{ heading: t('Tomorrow') }, ...tomorrow.map(row)] : []),
      { sep: true },
      { label: t('Open Meetings'), onClick: () => set({ view: 'meetings', meetSel: { id: null } }) },
    ]
  }
  return (
    <button className="nv cnext" title={`${next.title} · ${hm(next.start)} – ${hm(next.end)}`}
      onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.right + 6, r.top, agenda()) }}>
      {CAL}
      <b>{hm(next.start)}</b>
      {now >= next.start ? <em>{t('now')}</em> : mins <= 15 && <em>{t('in {n} min', { n: mins })}</em>}
    </button>
  )
}

/* ---------- accounts and calendars ---------- */

/** Connected Google accounts, the calendars that count in each, and adding another; `children`: more settings under them. */
export function CalendarSettings({ children }: { children?: ReactNode }) {
  const cal = useApp((s) => s.cal)
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    try {
      await call('cal:connect')
      await refreshCal()
    } catch (e) {
      toast(errText(e))
    } finally {
      setBusy(false)
    }
  }
  if (!cal) return null
  if (!cal.configured) return <p className="mnote">{t('Google Calendar isn’t set up in this build.')}</p>
  return (
    <div className="ccfg">
      {!cal.accounts.length && <p className="mnote">{isWin ? t('Meetings shows what’s coming up, offers to record a meeting as it starts, and can add its summary to the event. Read on this PC; nothing goes anywhere else.') : t('Meetings shows what’s coming up, offers to record a meeting as it starts, and can add its summary to the event. Read on this Mac; nothing goes anywhere else.')}</p>}
      {cal.accounts.map((a) => (
        <div key={a.email} className="cacct">
          <div className="mrow">
            <b>{a.email}</b>
            <span className="grow" />
            {a.error && <button className="btn" disabled={busy} onClick={add}>{t('Sign in again')}</button>}
            <button className="mlink" onClick={() => call('cal:remove', a.email).then(refreshCal, (e) => toast(errText(e)))}>{t('Remove')}</button>
          </div>
          {a.error && <small className="bad">{a.error}</small>}
          {a.calendars.map((c) => (
            <label key={c.id} className="ccal">
              <input type="checkbox" checked={c.on} onChange={(e) => call('cal:toggle', a.email, c.id, e.target.checked).then(refreshCal)} />
              <i style={{ background: c.color }} />
              {c.name}
            </label>
          ))}
        </div>
      ))}
      <div className="mrow">
        <button className={`btn${cal.accounts.length ? '' : ' go'}`} disabled={busy} onClick={add}>
          {busy ? t('Waiting for Google in your browser…') : cal.accounts.length ? t('Add another Google account') : t('Connect Google Calendar')}
        </button>
      </div>
      {children}
    </div>
  )
}

/* ---------- a meeting recorded from an event ---------- */

/** Under its name: when, who was invited, its call and the event; and whether its summary is on the event (`on`). */
export function EventLine({ e, on }: { e: CalEvent; on?: number }) {
  return (
    <div className="mevt">
      {CAL}
      <span>{hm(e.start)} – {hm(e.end)}</span>
      {!!e.attendees.length && <span title={e.attendees.map((a) => a.name ?? a.email).join(', ')}>· {who(e, 3)}</span>}
      {e.meetUrl && <a href={e.meetUrl} target="_blank" rel="noreferrer">{new URL(e.meetUrl).host}</a>}
      {e.htmlLink && <a href={e.htmlLink} target="_blank" rel="noreferrer">{t('Open in Calendar')}</a>}
      {on && <span className="mon">{CHECK}{t('On the event')}</span>}
    </div>
  )
}

/** The summary, or just its action items, into the event's description. */
export function EventNotes({ m }: { m: Meeting }) {
  const [next, setNext] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string>()
  const go = async () => {
    setBusy(true)
    setErr(undefined)
    try {
      await call('meetings:toEvent', m.id, next)
      closePop()
      toast(t('Added to “{name}” in Google Calendar.', { name: m.event!.title }))
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mslack">
      <b>{t('Add the summary to “{name}”', { name: m.event!.title })}</b>
      <div className="seg" role="radiogroup">
        <button role="radio" aria-checked={!next} onClick={() => setNext(false)}>{t('Summary')}</button>
        <button role="radio" aria-checked={next} onClick={() => setNext(true)}>{t('Action items only')}</button>
      </div>
      <small className="cwarn">{t('It goes at the end of the event’s description, where everyone invited can see it. Sending again replaces it, and nobody gets an email.')}</small>
      <div className="mrow"><button className="btn go" disabled={busy} onClick={go}>{busy ? t('Adding…') : m.onEvent ? t('Update the event') : t('Add to event')}</button></div>
      {err && <p className="bad">{err}</p>}
    </div>
  )
}
