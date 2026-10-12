import { desktop, notify, power, secrets } from '../sidecar/host'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { load, save } from './store'
import { send, showApp } from './chats'
import { getPrefs } from './look'
import { log } from './log'
import * as meetings from './meetings'
import * as quick from './quick'
import { dedupe, guessLabel, plainNotes, toEvent, withNotes } from '../shared/cal'
import type { CalEvent, GAccount } from '../shared/types'
import { t } from '../shared/i18n'
import { available as toolkitAvailable, calendar as toolkitCalendar, configureCalendar, importCalendarAccount } from './toolkit'
import type { CalendarState as ToolkitCalendarState } from 'calendar-sync'

/**
 * Google Calendar for Meetings: what's coming up, a nudge when a meeting with a call link starts, and a meeting's summary
 * added to its event. Any number of Google accounts, each signed in through the browser (OAuth with PKCE and a loopback
 * redirect), its refresh token kept encrypted with a key in the system keychain, in <userData>/google.json. Read every
 * 5 minutes, on wake and when the window comes back; nothing leaves this Mac but the calls to Google.
 * The OAuth client (a Google "Desktop app" one) comes from .env.local at build time; without it the feature says so.
 */
const ID: string | undefined = import.meta.env.MAIN_VITE_GOOGLE_CLIENT_ID
const SECRET: string | undefined = import.meta.env.MAIN_VITE_GOOGLE_CLIENT_SECRET
export const configured = () => !!(ID && SECRET)
const CALENDARS = ['https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events']
const SCOPES = ['openid', 'email', ...CALENDARS]
const FAKE = process.env.TG_GOOGLE_API // a local fake Google in tests
const AUTH = FAKE ? `${FAKE}/auth` : 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN = FAKE ? `${FAKE}/token` : 'https://oauth2.googleapis.com/token'
const REVOKE = FAKE ? `${FAKE}/revoke` : 'https://oauth2.googleapis.com/revoke'
const API = FAKE ? `${FAKE}/calendar/v3` : 'https://www.googleapis.com/calendar/v3'
// a fake Google's tokens are fakes too: kept as they are, so tests never ask for the Keychain
const seal = async (s: string) => (FAKE ? s : secrets.seal(s))
const unseal = async (s: string) => (FAKE ? s : secrets.unseal(s))

/** An account as kept: its refresh token (encrypted) and the calendars switched on or off by hand. */
type Saved = { email: string; token: string; on?: Record<string, boolean> }
const FILE = 'google.json'
const CACHE = 'calendar.json' // the last read, so the app opens with it before Google answers
const saved = () => load<Saved[]>(FILE, [])

let cals: Record<string, GAccount['calendars']> = {}
let events: CalEvent[] = []
let toolkitState: ToolkitCalendarState | null = null
let toolkitNudge: string | undefined
const errors: Record<string, string> = {}
const access = new Map<string, { token: string; exp: number }>()

function setToolkitState(state: ToolkitCalendarState) {
  toolkitState = state
  const key = state.nudge?.key
  if (key !== toolkitNudge) {
    toolkitNudge = key
    send('cal:nudge', state.nudge ?? null)
    if (state.nudge) quick.nudgeOn()
    else quick.nudgeOff()
  }
}

async function post(url: string, form: Record<string, string>) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) })
  const r = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(r.error_description ?? r.error ?? `Google: HTTP ${res.status}`), { code: r.error })
  return r
}

async function tokenFor(email: string): Promise<string> {
  const a = access.get(email)
  if (a && a.exp > Date.now() + 60_000) return a.token
  const s = saved().find((x) => x.email === email)
  if (!s) throw new Error(t('That Google account isn’t connected.'))
  const r = await post(TOKEN, { client_id: ID!, client_secret: SECRET!, grant_type: 'refresh_token', refresh_token: await unseal(s.token) })
  access.set(email, { token: r.access_token, exp: Date.now() + r.expires_in * 1000 })
  return r.access_token
}

async function api(email: string, path: string, body?: object): Promise<any> {
  const res = await fetch(`${API}${path}`, {
    method: body ? 'PATCH' : 'GET',
    headers: { Authorization: `Bearer ${await tokenFor(email)}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  })
  const r = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(r.error?.message ?? `Google Calendar: HTTP ${res.status}`)
  return r
}

const why = (err: unknown) =>
  (err as { code?: string }).code === 'invalid_grant' ? t('Signed out of Google: sign in again.') : err instanceof Error ? err.message : String(err)

/* ---------- accounts ---------- */

const accounts = (): GAccount[] => saved().map((s) => ({ email: s.email, calendars: cals[s.email] ?? [], ...(errors[s.email] ? { error: errors[s.email] } : {}) }))

/** What Meetings shows: the accounts, and the events with who each is for guessed from the meetings recorded so far. */
export function get() {
  if (toolkitAvailable) return toolkitState ?? { configured: false, accounts: [], events: [] }
  const past = meetings.listMeetings()
  const home = saved()[0]?.email ?? ''
  return { configured: configured(), accounts: accounts(), events: events.map((e) => ({ ...e, label: guessLabel(e, past, home) })) }
}
export const eventFor = (key: string) => get().events.find((e) => e.key === key)

const page = (text: string) =>
  `<!doctype html><meta charset="utf-8"><title>Those guys</title><body style="font:16px system-ui;display:grid;place-items:center;height:90vh;margin:0"><p>${text}</p>`

/** Sign a Google account in through the browser (another one, or the same again); its calendars are read right after. */
export async function connect(): Promise<GAccount[]> {
  if (toolkitAvailable) {
    await configureCalendar()
    const connected = await toolkitCalendar.connect()
    await refresh()
    return connected
  }
  if (!configured()) throw new Error(t('Google Calendar isn’t set up in this build.'))
  if (!FAKE && !(await secrets.available())) throw new Error(t('macOS Keychain isn’t available to keep the sign-in safe.'))
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(16).toString('base64url')
  let redirect = ''
  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (u.pathname !== '/') return void res.writeHead(404).end()
      const got = u.searchParams.get('state') === state ? u.searchParams.get('code') : null
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(page(got ? t('Connected. You can close this tab and go back to Those guys.') : t('Google didn’t connect. You can close this tab and try again.')))
      done()
      if (got) resolve(got)
      else reject(new Error(u.searchParams.get('error') === 'access_denied' ? t('Google sign-in was cancelled.') : t('Google sign-in failed.')))
    })
    const timer = setTimeout(() => (done(), reject(new Error(t('Google sign-in timed out.')))), 5 * 60_000)
    const done = () => (clearTimeout(timer), server.close())
    server.on('error', (err) => (done(), reject(err)))
    server.listen(0, '127.0.0.1', () => {
      redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const q = new URLSearchParams({
        client_id: ID!, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '), state, access_type: 'offline', prompt: 'consent select_account',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      })
      if (FAKE) void fetch(`${AUTH}?${q}`).catch(reject) // the fake signs in right away, no browser
      else void desktop.open(`${AUTH}?${q}`)
    })
  })
  const r = await post(TOKEN, { code, client_id: ID!, client_secret: SECRET!, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier })
  const granted = String(r.scope ?? '').split(' ')
  if (!CALENDARS.every((s) => granted.includes(s))) throw new Error(t('Google didn’t give access to your calendars: connect again and tick both calendar boxes.'))
  const email: string = JSON.parse(Buffer.from(String(r.id_token).split('.')[1], 'base64url').toString()).email
  if (!email || !r.refresh_token) throw new Error(t('Google sign-in failed.'))
  const list = saved()
  const had = list.find((s) => s.email === email)
  const sealed = await seal(r.refresh_token)
  save(FILE, [...list.filter((s) => s.email !== email), { email, token: sealed, ...(had?.on ? { on: had.on } : {}) }])
  access.set(email, { token: r.access_token, exp: Date.now() + r.expires_in * 1000 })
  delete errors[email]
  await refresh()
  return accounts()
}

/** Forget an account here and revoke its sign-in at Google. */
export async function remove(email: string) {
  if (toolkitAvailable) {
    await toolkitCalendar.disconnect(email)
    await refresh()
    return
  }
  const s = saved().find((x) => x.email === email)
  save(FILE, saved().filter((x) => x.email !== email))
  delete cals[email]
  delete errors[email]
  access.delete(email)
  events = events.filter((e) => e.account !== email)
  persist()
  if (s) await post(REVOKE, { token: await unseal(s.token) }).catch((err) => log('gcal', `revoke: ${err}`))
}

/** Count a calendar's meetings or not. */
export function toggle(email: string, calendarId: string, on: boolean) {
  if (toolkitAvailable) {
    void toolkitCalendar.toggleCalendar(email, calendarId, on).then(() => refresh()).catch((error) => log('gcal', String(error)))
    return
  }
  save(FILE, saved().map((s) => (s.email === email ? { ...s, on: { ...s.on, [calendarId]: on } } : s)))
  cals[email] = (cals[email] ?? []).map((c) => (c.id === calendarId ? { ...c, on } : c))
  void refresh()
}

/* ---------- reading ---------- */

/** Calendars you own or write to count from the start; the ones only shared with you (holidays, a colleague's) when switched on. */
async function readCalendars(email: string): Promise<GAccount['calendars']> {
  const r = await api(email, '/users/me/calendarList?maxResults=250')
  const on = saved().find((s) => s.email === email)?.on ?? {}
  return (r.items ?? []).filter((c: any) => !c.deleted && !c.hidden).map((c: any) => ({
    id: c.id, name: c.summaryOverride ?? c.summary ?? c.id, color: c.backgroundColor ?? '#4285f4',
    on: on[c.id] ?? (!!c.primary || c.accessRole === 'owner' || c.accessRole === 'writer'),
  }))
}

// ponytail: a fixed window, last Monday's week to 5 weeks out; Meetings' arrows stop at its ends. Read a range on demand if that's too short.
export function range(now = Date.now()) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - 7)
  return { from: d.getTime(), to: d.getTime() + 6 * 7 * 86_400_000 }
}

const persist = () => (save(CACHE, { events, cals }), send('cal:changed', null))

let reading: Promise<void> | null = null
let readAt = 0
/** Read every connected account again; an account that fails keeps what was read before and says why. */
export function refresh(): Promise<void> {
  if (toolkitAvailable) {
    return toolkitCalendar.refresh().then((state) => {
      setToolkitState(state)
      send('cal:changed', null)
    })
  }
  return (reading ??= (async () => {
    const { from, to } = range()
    const q = new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '2500' })
    const all: CalEvent[] = []
    for (const s of saved()) {
      try {
        const list = await readCalendars(s.email)
        const got: CalEvent[] = []
        for (const c of list.filter((c) => c.on)) {
          const r = await api(s.email, `/calendars/${encodeURIComponent(c.id)}/events?${q}`)
          for (const e of r.items ?? []) {
            const ev = toEvent(e, s.email, c.id, c.color)
            if (ev) got.push(ev)
          }
        }
        cals[s.email] = list
        all.push(...got)
        delete errors[s.email]
      } catch (err) {
        errors[s.email] = why(err)
        log('gcal', `${s.email}: ${errors[s.email]}`)
        all.push(...events.filter((e) => e.account === s.email))
      }
    }
    events = dedupe(all)
    readAt = Date.now()
    persist()
    check()
  })().finally(() => (reading = null)))
}

/* ---------- the nudge: 5 minutes before a meeting with a call link, time to read its brief ---------- */

let nudge: CalEvent | null = null
const nudged = new Set<string>()
export const nudging = () => toolkitAvailable ? toolkitState?.nudge ?? null : nudge

function setNudge(e: CalEvent | null) {
  nudge = e
  send('cal:nudge', e)
  if (e) quick.nudgeOn()
  else quick.nudgeOff()
}
/** Not this one: gone until the next meeting. */
export const dismiss = () => {
  if (toolkitAvailable) {
    const key = toolkitState?.nudge?.key
    if (key) void toolkitCalendar.dismissNudge(key).then(() => toolkitCalendar.state()).then(setToolkitState).catch((error) => log('gcal', String(error)))
    return
  }
  if (nudge) setNudge(null)
}

function check() {
  const now = Date.now()
  const recording = !!meetings.current()
  if (nudge && (now >= nudge.end || recording)) setNudge(null)
  if (nudge || recording || getPrefs().calNudge === false) return
  const e = events.find((x) => x.meetUrl && !nudged.has(x.key) && x.start - 5 * 60_000 <= now && now < Math.min(x.end, x.start + 5 * 60_000))
  if (!e) return
  nudged.add(e.key)
  if (meetings.listMeetings().some((m) => m.event?.key === e.key)) return // recorded already (a restart mid-meeting)
  const ev = eventFor(e.key)!
  if (!quick.isOpen()) return setNudge(ev)
  // the quick bar is in use: a notification instead, so what's typed there stays
  notify({ title: t('{title} starts soon', { title: ev.title }), body: t('Click to see it in Meetings and record it.') }, () => showApp() && send('cal:home', null))
}

/* ---------- the summary on the event ---------- */

/** The meeting's summary (or just its action items) at the end of its event's description, replacing what was added before. Guests aren't emailed. */
export async function addToEvent(id: string, next: boolean) {
  if (toolkitAvailable) {
    await toolkitCalendar.addMeetingToEvent(id, { next })
    meetings.markOnEvent(id)
    return
  }
  const { meta, summary } = meetings.getMeeting(id)
  const e = meta.event
  if (!e) throw new Error(t('This meeting isn’t from a calendar event.'))
  if (!summary.trim()) throw new Error(t('Summarize it first.'))
  if (!saved().some((s) => s.email === e.account)) throw new Error(t('Connect {email} again to change its events.', { email: e.account }))
  const path = `/calendars/${encodeURIComponent(e.calendarId)}/events/${encodeURIComponent(e.id)}`
  const cur = await api(e.account, path)
  await api(e.account, `${path}?sendUpdates=none`, { description: withNotes(cur.description ?? '', plainNotes(summary, next)) })
  meetings.markOnEvent(id)
}

/* ---------- start ---------- */

/** Last read first, then Google; again every 5 minutes, on wake, and when the window comes back after a minute. */
export function start() {
  if (toolkitAvailable) {
    void configureCalendar()
      .then(async () => {
        const migration = load<{ done?: boolean }>('calendar-toolkit.json', {})
        if (!migration.done) {
          let complete = true
          for (const account of saved()) {
            try {
              await importCalendarAccount(account.email, await unseal(account.token), account.on)
            } catch (error) {
              complete = false
              log('gcal', `migration ${account.email}: ${error}`)
            }
          }
          if (complete) save('calendar-toolkit.json', { done: true })
        }
        await refresh()
      })
      .catch((error) => log('gcal', `start: ${error}`))
    setInterval(() => void toolkitCalendar.state().then(setToolkitState).catch((error) => log('gcal', `state: ${error}`)), 15_000).unref()
    setInterval(() => void refresh(), 5 * 60_000).unref()
    power.onResume(() => void refresh())
    return
  }
  const c = load<{ events: CalEvent[]; cals: typeof cals }>(CACHE, { events: [], cals: {} })
  events = c.events
  cals = c.cals
  setInterval(check, 15_000).unref()
  if (!configured()) return
  const again = () => saved().length && void refresh()
  again()
  setInterval(again, 5 * 60_000).unref()
  power.onResume(again)
}
export const refreshSoon = () => toolkitAvailable ? void refresh() : saved().length && Date.now() - readAt > 60_000 && void refresh()
