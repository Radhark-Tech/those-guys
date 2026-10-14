import { withoutSnapshots, type CalEvent, type Meeting } from './types'
import { t } from './i18n'

/** Mail domains that say nothing about who a meeting is for. */
export const PUBLIC = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'me.com', 'yahoo.com', 'proton.me', 'protonmail.com'])
const domain = (email: string) => email.split('@')[1]?.toLowerCase() ?? ''
const CALL = /https:\/\/(?:meet\.google\.com|[\w.-]*zoom\.us|teams\.microsoft\.com|teams\.live\.com)\/[^\s"'<>)]+/

/** A Google Calendar API event as the app keeps it; null for what isn't a meeting: all-day, cancelled, declined, out of office… */
export function toEvent(e: any, account: string, calendarId: string, color: string): CalEvent | null {
  if (e.status === 'cancelled' || !e.start?.dateTime || !e.end?.dateTime) return null
  if (e.eventType && e.eventType !== 'default' && e.eventType !== 'fromGmail') return null
  const people: any[] = e.attendees ?? []
  if (people.some((a) => a.self && a.responseStatus === 'declined')) return null
  const video = e.conferenceData?.entryPoints?.find((p: any) => p.entryPointType === 'video')?.uri
  const start = Date.parse(e.start.dateTime)
  return {
    key: `${e.iCalUID ?? e.id}@${start}`,
    account,
    calendarId,
    id: e.id,
    title: String(e.summary ?? '').trim() || t('(No title)'),
    start,
    end: Date.parse(e.end.dateTime),
    color,
    attendees: people.filter((a) => !a.self && !a.resource && a.email).map((a) => ({ email: a.email, ...(a.displayName ? { name: a.displayName } : {}) })),
    meetUrl: e.hangoutLink ?? video ?? CALL.exec(`${e.location ?? ''} ${e.description ?? ''}`)?.[0],
    htmlLink: e.htmlLink,
    editable: !!e.organizer?.self || !!e.guestsCanModify,
  }
}

/** One per meeting, by start: the copy you can edit wins. */
export function dedupe(list: CalEvent[]): CalEvent[] {
  const by = new Map<string, CalEvent>()
  for (const e of list) {
    const had = by.get(e.key)
    if (!had || (!had.editable && e.editable)) by.set(e.key, e)
  }
  return [...by.values()].sort((a, b) => a.start - b.start)
}

/** acme.com → Acme, acme.com.br → Acme, mail.acme.co.uk → Acme. */
const company = (d: string) => {
  const parts = d.split('.').slice(0, -1)
  if (parts.length > 1 && ['co', 'com', 'org', 'net'].includes(parts.at(-1)!)) parts.pop()
  const n = parts.at(-1) ?? d
  return n[0].toUpperCase() + n.slice(1)
}

/**
 * Who an event is for: the label of an earlier meeting with its name, else the label most used with people from the
 * same companies, else the company from their email domain (or the account's, read from a client's Google account).
 * Your own domains don't count: the event's account and `home`, the first account connected. `past` is newest first.
 */
export function guessLabel(ev: CalEvent, past: Meeting[], home: string): string | undefined {
  const same = past.find((m) => m.label && m.event?.title === ev.title)
  if (same) return same.label
  const mine = new Set([domain(ev.account), domain(home)])
  const doms = ev.attendees.map((a) => domain(a.email)).filter((d) => d && !PUBLIC.has(d) && !mine.has(d))
  const votes = new Map<string, number>()
  for (const m of past) if (m.label && m.event) for (const a of m.event.attendees) if (doms.includes(domain(a.email))) votes.set(m.label, (votes.get(m.label) ?? 0) + 1)
  const voted = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0]
  if (voted) return voted
  const count = (d: string) => doms.filter((x) => x === d).length
  const top = [...new Set(doms)].sort((a, b) => count(b) - count(a))[0]
  const acct = domain(ev.account)
  const name = top ? company(top) : PUBLIC.has(acct) ? 'Personal' : acct !== domain(home) ? company(acct) : undefined
  return name && (past.find((m) => m.label?.toLowerCase() === name.toLowerCase())?.label ?? name) // as it was spelled before
}

const OPEN = '── Notes from Those guys ──'
const CLOSE = '── end of notes ──'

/** The event's description with the meeting's notes at the end, in place of notes added before. A description Google keeps as HTML gets HTML. */
export function withNotes(description: string, notes: string): string {
  const html = /<[a-z][^>]*>/i.test(description)
  const nl = html ? '<br>' : '\n'
  const body = html ? notes.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, nl) : notes.trim()
  const block = `${OPEN}${nl}${body}${nl}${CLOSE}`
  const re = new RegExp(`${OPEN}[\\s\\S]*?${CLOSE}`)
  if (re.test(description)) return description.replace(re, () => block)
  return description.trim() ? `${description.trimEnd()}${nl}${nl}${block}` : block
}

/** summary.md as plain text for a calendar description, without its title; `next`: only its action items, when it has them. */
export function plainNotes(md: string, next = false): string {
  let s = withoutSnapshots(md).replace(/^\s*#\s+.*\n+/, '')
  const hit = next && s.split(/^(?=#{1,6}\s)/m).find((p) => /^#{1,6}\s*(action items|next steps|itens de a[çc][ãa]o|pr[óo]ximos passos|a[çc][õo]es)/i.test(p))
  if (hit) s = hit
  return s.replace(/^#{1,6}\s*(.+)$/gm, (_, h: string) => h.toUpperCase()).replace(/\*\*(.+?)\*\*/g, '$1').replace(/^(\s*)[*-]\s+/gm, '$1• ').trim()
}
