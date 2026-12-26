// What the phone app's Home shows of this computer: the sessions open here, today's and the coming days' meetings, and what the agents wrote.
// Made of what is already on disk (workspaces, the calendar's last read, the chats' logs); nothing here is kept.
import { personName, type CalEvent, type Meeting } from '../shared/types'

/** An open session: `shells` are its terminals, which a phone can't open. */
export interface RemoteSession { id: string; pid: string; name: string; chats: string[]; shells: number }
/** A meeting from the calendar, recorded here (`meeting`: its id), or both. `who`: the others' names, never their addresses. */
export interface RemoteEvent { key: string; title: string; start: number; end?: number; color?: string; who: string[]; url?: string; meeting?: string; summary?: boolean; todos?: number }
/** `events`: today's meetings. `next`: the first ones after today. */
export interface RemoteDay { sessions: RemoteSession[]; events: RemoteEvent[]; next: RemoteEvent[] }
/** `agents` by provider ('' for an account that is gone) and `projects` by id, in tokens. `prs`: merged that day, where GitHub's CLI could say. */
export interface UsageDay { at: number; tokens: number; turns: number; ms: number; prs?: number; agents: Record<string, number>; projects: Record<string, number> }
/** `hours`: today's tokens by hour. `days`: the last 7, today last. `usual`: written by this time of day, on average over the week before; `before`: in the 7 days before these. */
export interface RemoteUsage { hours: number[]; days: UsageDay[]; usual: number; before: number; names: Record<string, string> }

/** The start of the day `ago` days before `now`, by the calendar: a day isn't always 24 hours. */
export function dayStart(now: number, ago = 0): number {
  const d = new Date(now)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ago).getTime()
}

/** A project's workspace file as its open sessions; done ones, empty ones and damaged entries are left out. */
export function sessionsOf(pid: string, ws: any): RemoteSession[] {
  if (!Array.isArray(ws?.sessions) || !ws.panes) return []
  return ws.sessions.flatMap((s: any) => {
    if (!s || typeof s.id !== 'string' || typeof s.name !== 'string' || !Array.isArray(s.panes) || s.done === true) return []
    const panes = s.panes.flatMap((sid: unknown) => (typeof sid === 'number' && ws.panes[sid] ? [ws.panes[sid]] : []))
    const chats = panes.flatMap((p: any) => (p.kind === 'chat' && typeof p.chatId === 'string' ? [p.chatId] : []))
    const shells = panes.filter((p: any) => p.kind === 'shell').length
    return chats.length || shells ? [{ id: s.id, pid, name: s.name, chats, shells }] : []
  })
}

/** The chats in a project's favorite sessions, from its workspace file. */
export function favoritesOf(ws: any): string[] {
  if (!Array.isArray(ws?.sessions) || !ws.panes) return []
  return ws.sessions.flatMap((s: any) => (s?.favorite === true && Array.isArray(s.panes) ? s.panes.flatMap((sid: unknown) => (typeof sid === 'number' && typeof ws.panes[sid]?.chatId === 'string' ? [ws.panes[sid].chatId] : [])) : []))
}

const shown = (e: CalEvent): RemoteEvent => ({ key: e.key, title: e.title, start: e.start, end: e.end, color: e.color, who: e.attendees.map(personName), ...(e.meetUrl?.startsWith('https://') ? { url: e.meetUrl } : {}) })
/** The calendar's first 5 meetings that start after today, within a week. */
export const nextOf = (now: number, events: CalEvent[]): RemoteEvent[] =>
  events.filter((e) => e.start >= dayStart(now, -1) && e.start < dayStart(now, -8)).sort((a, b) => a.start - b.start).slice(0, 5).map(shown)

/** Today's meetings by start: the calendar's, with their recording when there is one, and those recorded without an event. */
export function eventsOf(now: number, events: CalEvent[], meetings: Meeting[], todos: (id: string) => number): RemoteEvent[] {
  const from = dayStart(now), to = dayStart(now, -1)
  const mine = new Set(meetings.filter((m) => !m.prep && m.startedAt >= from && m.startedAt < to))
  const recorded = (m: Meeting) => ({ meeting: m.id, ...(m.chatIds?.summary ? { summary: true, todos: todos(m.id) } : {}) })
  const out: RemoteEvent[] = events.filter((e) => e.end > from && e.start < to).map((e) => {
    const m = [...mine].find((x) => x.event?.key === e.key)
    if (m) mine.delete(m)
    return { ...shown(e), ...(m ? recorded(m) : {}) }
  })
  for (const m of mine) out.push({ key: m.id, title: m.title, start: m.startedAt, ...(m.endedAt ? { end: m.endedAt } : {}), who: m.event?.attendees.map(personName) ?? m.room ?? [], ...recorded(m) })
  return out.sort((a, b) => a.start - b.start)
}

/** One turn an agent finished: when, the tokens it wrote, and how long it worked, without the time it waited for an answer. */
export interface Turn { at: number; tokens: number; ms: number; account: string; pid: string }
const LINE = /^\{"t":"(?:turn_start|turn_end|permission|question|plan)(?:_done)?"/
/** The turns that ended since `since` in a chat's log (JSONL). A turn cut off by a crash has no end, and isn't counted. */
export function turnsOf(log: string, pid: string, since: number): Turn[] {
  const out: Turn[] = []
  let account: string | null = null, from: number | null = null, ms = 0
  const waits = new Set<string>()
  for (const line of log.split('\n')) {
    if (!LINE.test(line)) continue
    let e: any
    try { e = JSON.parse(line) } catch { continue }
    if (e.t === 'turn_start') {
      account = e.accountId ?? ''
      from = e.ts
      ms = 0
      waits.clear()
    } else if (account === null) continue
    else if (e.t === 'turn_end') {
      if (from !== null) ms += e.ts - from
      if (e.ts >= since) out.push({ at: e.ts, tokens: e.tokens ?? 0, ms: Math.max(0, ms), account, pid })
      account = null
    } else if (e.t.endsWith('_done')) {
      if (waits.delete(e.reqId) && !waits.size) from = e.ts
    } else if (!e.questionItemId) { // that kind of question doesn't stop the agent
      if (from !== null) ms += e.ts - from
      from = null
      waits.add(e.reqId)
    }
  }
  return out
}

/** The turns of many chats' logs, each log read again only when it changed (`stamp`: its time and size, 0 when it is gone). */
export function turnReader(stamp: (file: string) => { at: number; size: number }, read: (file: string) => Promise<string>) {
  let kept = new Map<string, { key: string; turns: Turn[] }>()
  return async (logs: { file: string; pid: string }[], since: number): Promise<Turn[]> => {
    const next: typeof kept = new Map()
    const all = await Promise.all(logs.map(async ({ file, pid }) => {
      const s = stamp(file)
      if (s.at < since) return []
      const key = `${s.at}:${s.size}:${pid}`, had = kept.get(file)
      const got = had?.key === key ? had : { key, turns: turnsOf(await read(file).catch(() => ''), pid, since) }
      next.set(file, got)
      return got.turns
    }))
    kept = next
    return all.flat()
  }
}

/** `merged`: when pull requests were merged, null when nothing could say. */
export function usageOf(turns: Turn[], now: number, provider: (account: string) => string, merged: number[] | null, name: (pid: string) => string | undefined): RemoteUsage {
  const starts = Array.from({ length: 14 }, (_, i) => dayStart(now, 13 - i))
  const dayOf = (at: number) => starts.findLastIndex((s) => s <= at)
  const days = starts.map((at): UsageDay => ({ at, tokens: 0, turns: 0, ms: 0, ...(merged ? { prs: 0 } : {}), agents: {}, projects: {} }))
  const hours: number[] = Array(24).fill(0)
  const byNow: number[] = Array(14).fill(0) // each day's, up to this time of day
  const seen = new Set<string>() // a forked chat starts with a copy of the log
  let before = 0
  const add = (o: Record<string, number>, k: string, n: number) => (o[k] = (o[k] ?? 0) + n)
  for (const x of turns) {
    const i = dayOf(x.at), key = `${x.account}:${x.at}:${x.tokens}:${x.ms}` // not only when: two chats can end a turn in the same millisecond
    if (i < 0 || x.at > now || seen.has(key)) continue
    seen.add(key)
    const d = days[i]
    d.tokens += x.tokens
    d.turns++
    d.ms += x.ms
    if (x.tokens) (add(d.agents, provider(x.account), x.tokens), add(d.projects, x.pid, x.tokens))
    if (i === 13) hours[new Date(x.at).getHours()] += x.tokens
    if (x.at - starts[i] <= now - starts[13]) byNow[i] += x.tokens
    if (i < 6 || (i === 6 && x.at - starts[6] <= now - starts[13])) before += x.tokens
  }
  for (const at of merged ?? []) { const d = days[dayOf(at)]; if (d) d.prs!++ }
  const worked = byNow.slice(6, 13).filter(Boolean)
  const week = days.slice(7)
  const names = Object.fromEntries([...new Set(week.flatMap((d) => Object.keys(d.projects)))].flatMap((pid) => { const n = name(pid); return n ? [[pid, n]] : [] }))
  return { hours, days: week, usual: worked.length ? Math.round(worked.reduce((a, b) => a + b, 0) / worked.length) : 0, before, names }
}

/** What the person wrote in these chat logs (JSONL), each text once, the newest first: a phone's past prompts. */
export function promptsOf(logs: string[], max = 300): string[] {
  const said: { text: string; ts: number }[] = []
  for (const log of logs) for (const line of log.split('\n')) {
    if (!line.startsWith('{"t":"user"')) continue
    try {
      const e = JSON.parse(line)
      if (typeof e.text === 'string' && e.text.trim() && e.text.length <= 4000) said.push({ text: e.text.trim(), ts: e.ts ?? 0 })
    } catch { /* a line cut off by a crash */ }
  }
  return [...new Set(said.sort((a, b) => b.ts - a.ts).map((p) => p.text))].slice(0, max)
}
