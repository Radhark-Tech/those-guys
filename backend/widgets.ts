// The macOS widgets (resources/widgets) read <userData>/widgets.json: what's up next on the calendar, the PRs waiting on
// you and what's left of each account's limits. Rewritten when it changes; WidgetKit is then told to redraw them.
import { host } from '../sidecar/rpc'
import { AGENT_NAME, type CalEvent, type Pr } from '../shared/types'
import { listAccounts } from './accounts'
import { getLimits } from './chats'
import * as gcal from './gcal'
import { log } from './log'
import * as meetings from './meetings'
import { listPrs } from './prs'
import { save } from './store'

let prs: Pr[] | null = null // the last "asked of you / assigned" list, null until one was read
/** Review's own reads count too: the widget shows what Review last saw. */
export const keepPrs = (list: Pr[]) => void (prs = list)

const who = (e: CalEvent) => {
  const names = e.attendees.map((a) => a.name?.split(' ')[0] || a.email.split('@')[0])
  return names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ')
}
const KIND: Record<string, string> = { five_hour: '5h', seven_day: 'week', 'gemini-5h': 'gemini 5h', 'gemini-weekly': 'gemini week', '3p-5h': 'claude/gpt 5h', '3p-weekly': 'claude/gpt week' }

export function snapshot(now = Date.now()) {
  const cal = gcal.get()
  const next = cal.events.filter((e) => e.end > now && e.start < now + 36 * 3600_000).sort((a, b) => a.start - b.start).slice(0, 4)
  const limits = Object.values(getLimits())
  return {
    calendar: cal.configured && cal.accounts.length > 0,
    meetings: next.map((e, i) => {
      const b = i < 2 ? meetings.brief(e) : null // the widgets show a brief for the next two at most
      return {
        key: e.key, title: e.title, start: e.start, end: e.end, who: who(e),
        ...(e.label ? { label: e.label } : {}),
        ...(b ? { brief: { id: b.id, title: b.title, known: b.known, items: b.items.slice(0, 3).map((x) => (x.owner ? `${x.owner}: ${x.text}` : x.text)) } } : {}),
      }
    }),
    prs: prs && { count: prs.length, list: prs.slice(0, 5).map((p) => ({ repo: p.repo, number: p.number, title: p.title, author: p.author, at: p.updatedAt })) },
    usage: listAccounts().flatMap((a) => {
      const windows = limits
        .filter((l) => l.accountId === a.id && l.utilization != null)
        .map((l) => ({ kind: KIND[l.kind] ?? l.kind, left: Math.max(0, Math.round((1 - l.utilization!) * 100)), ...(l.resetsAt ? { reset: l.resetsAt * 1000 } : {}) }))
        .sort((x, y) => (x.kind === '5h' ? -1 : y.kind === '5h' ? 1 : 0))
      return windows.length ? [{ provider: a.provider, name: a.label === 'default' ? AGENT_NAME[a.provider] : `${AGENT_NAME[a.provider]} · ${a.label}`, windows }] : []
    }),
  }
}

let last = ''
function write() {
  try {
    const snap = snapshot()
    const text = JSON.stringify(snap)
    if (text === last) return
    last = text
    save('widgets.json', { ...snap, at: Date.now() })
    host('widgets.reload').catch(() => {}) // no widget library (the dev app): nothing to tell
  } catch (err) {
    log('widgets', String(err))
  }
}

/** Every minute: the file follows the calendar, briefs and limits; PRs are read every 10 minutes while a widget is on screen. */
export function start() {
  write()
  setInterval(write, 60_000).unref()
  const readPrs = async () => {
    if (!((await host<number>('widgets.installed').catch(() => 0)) > 0)) return
    keepPrs(await listPrs('mine').catch(() => prs ?? []))
    write()
  }
  void readPrs()
  setInterval(readPrs, 10 * 60_000).unref()
}

/**
 * thoseguys:// links, from the widgets: meetings, meeting/<id>, record/<event key>, review, review/<owner>/<repo>/<n>; anything
 * else just brings the app up. `show` brings the window up, `send` hands the page what to open (kept for it while it loads:
 * a click can be what launched the app).
 */
let waiting: [string, unknown][] | null = [] // what the page opens once it has loaded; null: it has, and listens
export const pageLoading = () => void (waiting = [])
export function takeLinks() {
  const out = waiting ?? []
  waiting = null
  return out
}

export function route(url: string, show: () => void, send: (channel: string, payload: unknown) => void) {
  const tell = (channel: string, payload: unknown) => (waiting ? waiting.push([channel, payload]) : send(channel, payload))
  const u = URL.canParse(url) ? new URL(url) : null
  if (u?.protocol !== 'thoseguys:') return
  const [what, ...rest] = [u.host, ...u.pathname.split('/').filter(Boolean)].map(decodeURIComponent)
  show()
  if (what === 'meetings') tell('cal:home', null)
  else if (what === 'meeting' && rest[0]) tell('meetings:open', { id: rest[0] })
  else if (what === 'record' && rest[0]) {
    const ev = gcal.eventFor(rest[0])
    // a link anyone can build from an invite: the page asks first when it isn't about to start; an ended one opens Meetings
    if (ev && Date.now() < ev.end) tell('cal:record', ev)
    else if (ev) tell('cal:home', null)
  } else if (what === 'review') tell('prs:open', rest.length === 3 ? { repo: `${rest[0]}/${rest[1]}`, number: Number(rest[2]) } : {})
}
