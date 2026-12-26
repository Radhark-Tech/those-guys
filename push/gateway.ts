/**
 * The push gateway: takes a phone's push token, one of two notification types and an id only that phone can read, and
 * hands Apple a fixed sentence; or a Live Activity's token, one of three words, to which it adds the time, and a sealed note of a fixed length. It never learns which chat, project or person a notification is about, stores nothing,
 * and logs no tokens.
 */
import { validLiveNote, validPushId, validPushToken, type LiveState, type PushType } from '../shared/phone'

export type Note = { token: string; type: PushType; id: string } | LiveNote
/** For a Live Activity, which has its own token and is already on the phone. `quiet`: only the note is new, so it can wait. */
export type LiveNote = { token: string; type: 'live'; state: LiveState; note?: string; quiet?: true }
/** What the sender (apns.ts) reports: sent, a token that no longer exists, or not now. */
export type Sent = 'ok' | 'gone' | 'failed'

const MAX_BODY = 2048
/** Requests a minute from one address, and notifications a minute to one phone. */
const PER_IP = 120
const PER_TOKEN = 30

const reply = (status: number) => new Response(null, { status, headers: { 'cache-control': 'no-store' } })

/** Counts per key in one-minute windows. */
function limiter(max: number, now: () => number) {
  let window = 0
  let seen = new Map<string, number>()
  return (key: string) => {
    const w = Math.floor(now() / 60_000)
    if (w !== window) ((window = w), (seen = new Map()))
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    return n > max
  }
}

export function parseNote(text: string): Note | null {
  let v: any
  try { v = JSON.parse(text) } catch { return null }
  if (!v || typeof v !== 'object') return null
  const keys = Object.keys(v).sort().join()
  if (['state,token,type', 'note,state,token,type', 'note,quiet,state,token,type'].includes(keys)) {
    return v.type === 'live' && validPushToken(v.token) && ['working', 'needs', 'done'].includes(v.state) && (!('note' in v) || validLiveNote(v.note)) && (!('quiet' in v) || v.quiet === true) ? v : null
  }
  if (keys !== 'id,token,type') return null
  return validPushToken(v.token) && validPushId(v.id) && (v.type === 'needs' || v.type === 'done') ? v : null
}

/** What Apple gets. The words live in the app (Localizable.strings), so the phone's language is used and nothing here can carry content.
 *  `mutable-content` lets the app put in the chat's name on the phone, out of the sealed id. */
export const payload = (n: Note, now = Date.now()) => {
  if (n.type !== 'live') return { aps: { alert: { 'loc-key': n.type === 'needs' ? 'PUSH_NEEDS' : 'PUSH_DONE' }, sound: 'default', 'thread-id': n.type, 'mutable-content': 1 }, id: n.id }
  const timestamp = Math.floor(now / 1000)
  return { aps: { timestamp, event: n.state === 'done' ? 'end' : 'update', 'content-state': { state: n.state, since: timestamp, ...(n.note && { note: n.note }) }, ...(n.state === 'done' ? { 'dismissal-date': timestamp + 300 } : { 'stale-date': timestamp + 3600 }) } }
}

/** `proxied`: a proxy in front (Cloud Run's) adds the caller's address to X-Forwarded-For. Without one the header is the caller's own word. */
export function createGateway(send: (n: Note) => Promise<Sent>, now = Date.now, proxied = false) {
  // ponytail: counted in memory, so per instance; the deploy caps instances at 2. A shared counter if it ever needs more.
  const ipFull = limiter(PER_IP, now)
  const tokenFull = limiter(PER_TOKEN, now)
  return async (req: Request, address = ''): Promise<Response> => {
    const path = new URL(req.url).pathname
    if (path === '/health') return new Response('ok')
    if (path !== '/v1/push') return reply(404)
    if (req.method !== 'POST') return reply(405)
    // the last address is the one the proxy added; those before it are the client's own word
    if (ipFull((proxied && req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()) || address)) return reply(429)
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return reply(413)
    const text = await req.text().catch(() => '')
    if (text.length > MAX_BODY) return reply(413)
    const note = parseNote(text)
    if (!note) return reply(400)
    if (tokenFull(note.token)) return reply(429)
    const sent = await send(note).catch((): Sent => 'failed')
    return reply(sent === 'ok' ? 204 : sent === 'gone' ? 410 : 502)
  }
}
