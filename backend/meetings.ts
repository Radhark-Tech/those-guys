import { app, desktop, image, notify as systemNotify, permissions } from '../sidecar/host'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { MEETING_LANGS, SNAPSHOT_LINE, fold, meetingClock, transcriptLine, withoutSnapshots, type ActionItem, type CalEvent, type ChatMeta, type Meeting, type MeetingBrief, type MeetingHit, type MeetingLang, type MeetingState, type MicList, type ModelChoice } from '../shared/types'
import { allChats, createChat, getChat, markDone, send, sendMessage, setTitle, showApp } from './chats'
import * as quick from './quick'
import { postCard, renderCard } from './slack'
import { fireMeeting, home, slug } from './workflows'
import { getPrefs } from './look'
import { log } from './log'
import { replaceFile } from './store'
import { dateLocale, t } from '../shared/i18n'
import { PUBLIC } from '../shared/cal'
import { available as toolkitAvailable, meetings as toolkitMeetings } from './toolkit'

/** ~/those-guys/meetings/<YYYY-MM-DD-HHmm-title>/: meeting.json, transcript.md, notes.md (what the user typed), snapshots/<hh-mm-ss>.jpg (screens shared in it), summary.md, and actions.json (what's still open) once summarized. */
export const meetingsDir = () => join(home(), 'meetings')
const dirOf = (id: string) => join(meetingsDir(), id)
/** The recorder: resources/meetingd/main.swift, built into out/meetingd (dev) or Contents/Resources (packaged). */
export const helper = () => (app.packaged ? join(app.resources, 'meetingd') : join(import.meta.dirname, '../../out/meetingd/meetingd'))

const readMeta = (id: string): Meeting => JSON.parse(readFileSync(join(dirOf(id), 'meeting.json'), 'utf8'))
function writeMeta(m: Meeting) {
  const f = join(dirOf(m.id), 'meeting.json')
  writeFileSync(f + '.tmp', JSON.stringify(m, null, 2))
  replaceFile(f + '.tmp', f)
}
const update = (id: string, patch: Partial<Meeting>) => writeMeta({ ...readMeta(id), ...patch })
const read = (id: string, file: string) => {
  try {
    return readFileSync(join(dirOf(id), file), 'utf8')
  } catch {
    return ''
  }
}
/** Ids come from the renderer and become paths: only meetings that are there. */
function known(id: string) {
  if (!/^[\w-]+$/.test(id) || !existsSync(join(dirOf(id), 'meeting.json'))) throw new Error(t('That meeting is gone.'))
  return id
}
const changed = () => send('meetings:changed', null)

export function listMeetings(): Meeting[] {
  let ids: string[] = []
  try {
    ids = readdirSync(meetingsDir())
  } catch {}
  return ids
    .flatMap((id) => {
      try {
        return [readMeta(id)]
      } catch {
        return []
      }
    })
    .sort((a, b) => b.startedAt - a.startedAt)
}

const SNAP = /^\d\d-\d\d-\d\d\.jpg$/
const snapshots = (id: string) => {
  try {
    return readdirSync(join(dirOf(id), 'snapshots')).filter((f) => SNAP.test(f)).sort()
  } catch {
    return []
  }
}
export const getMeeting = (id: string) => ({ meta: readMeta(known(id)), transcript: read(id, 'transcript.md'), notes: read(id, 'notes.md'), summary: read(id, 'summary.md'), snapshots: snapshots(id) })
/** What the user types in the meeting, kept as they go; the summary enhances it. */
export function saveNotes(id: string, text: string) {
  if (toolkitAvailable) void toolkitMeetings.notes(id, text).catch((error) => log('meetings', `notes ${id}: ${error}`))
  const f = join(dirOf(known(id)), 'notes.md')
  writeFileSync(f + '.tmp', text)
  replaceFile(f + '.tmp', f)
}
/** A snapshot's file, for the renderer to show; null when the name isn't one. */
export function snapshotPath(id: string, file: string): string | null {
  try {
    return SNAP.test(file) ? join(dirOf(known(id)), 'snapshots', file) : null
  } catch {
    return null
  }
}

/* ---------- recording: one meetingd process per meeting ---------- */

let cur: { id: string; proc?: ChildProcess; shots?: ChildProcess; startedAt: number; status: MeetingState['status']; error?: string; quiet?: ReturnType<typeof setInterval>; lastHeard?: number; warned?: boolean; lines?: number } | null = null
/** The meeting being recorded, so a reloaded window picks it back up. */
export const current = (): MeetingState | null => cur && { id: cur.id, status: cur.status }

function state(s: MeetingState) {
  if (cur?.id === s.id) cur.status = s.status
  send('meeting:state', s)
  if (s.status === 'stopped' || s.status === 'error') quick.meetingOff()
  else quick.meetingOn()
}

if (toolkitAvailable) {
  void toolkitMeetings.current().then((running) => {
    if (running) cur = { id: running.id, startedAt: Date.now(), status: running.status as MeetingState['status'] }
  }).catch(() => {})
  toolkitMeetings.subscribe((event) => {
    if (event.type === 'state') {
      if (event.status === 'stopped' || event.status === 'error') {
        if (cur?.quiet) clearInterval(cur.quiet)
        if (event.status === 'stopped' && cur?.lines) void fireMeeting('meeting-transcript', dirOf(event.id))
        cur = null
      } else if (!cur || cur.id !== event.id) {
        cur = { id: event.id, startedAt: Date.now(), status: event.status }
      } else {
        cur.status = event.status
      }
      state({ id: event.id, status: event.status, error: event.error })
      return
    }
    if (!cur || cur.id !== event.id) return
    if (event.type === 'segment') {
      if (event.text) cur.lastHeard = Date.now()
      if (event.final) {
        if (event.text) cur.lines = (cur.lines ?? 0) + 1
        send('meeting:segment', { id: event.id, who: event.who, text: event.text ? transcriptLine(event.who, event.at, event.text) : '', final: true })
      } else {
        send('meeting:segment', { id: event.id, who: event.who, text: event.text, final: false })
      }
    } else if (event.type === 'level') {
      send('meeting:level', { id: event.id, me: Number(event.me) || 0, them: Number(event.them) || 0 })
    } else if (event.type === 'warning') {
      send('meeting:warn', { id: event.id, text: event.text })
    } else if (event.type === 'language') {
      changed()
    }
  })
}

/** The microphones, and the system default's uid; empty when the recorder isn't built. */
export function listMics(): Promise<MicList> {
  if (toolkitAvailable) return toolkitMeetings.mics()
  if (process.platform !== 'darwin' || !existsSync(helper())) return Promise.resolve({ default: null, list: [] })
  return new Promise((resolve) =>
    execFile(helper(), ['mics'], { timeout: 5000 }, (err, out) => {
      try {
        const r = JSON.parse(out)
        resolve({ default: r.default ?? null, list: r.list ?? [] })
      } catch {
        log('meetingd', `mics: ${err?.message ?? out}`)
        resolve({ default: null, list: [] })
      }
    }),
  )
}

/** `mic` is a device uid from listMics; none records the system default (with echo cancellation). */
const cleanLabel = (s = '') => s.replace(/\s+/g, ' ').trim().slice(0, 40) || undefined

/** `event`: the calendar event it's for, kept in meeting.json (who was invited, its call link, where its summary can go). */
export function startMeeting(title: string, lang: MeetingLang, mic?: string, label?: string, event?: CalEvent): Meeting {
  if (cur) throw new Error(t('A meeting is already being recorded.'))
  if (process.platform !== 'darwin' || !existsSync(helper())) throw new Error(t("The recorder isn't built: run pnpm meetingd (needs macOS 26 and Xcode)."))
  title = title.replace(/\s+/g, ' ').trim().slice(0, 120)
  const untitled = !title
  const now = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const base = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}-${slug(title, 'meeting')}`
  if (untitled) title = 'Untitled meeting'
  let id = base
  for (let n = 2; existsSync(dirOf(id)); n++) id = `${base}-${n}`
  mkdirSync(dirOf(id), { recursive: true })
  const meta: Meeting = { id, title, lang, startedAt: now.getTime(), chatIds: {}, ...(untitled ? { untitled } : {}), label: cleanLabel(label), ...(event ? { event: { ...event, label: undefined } } : {}) }
  writeMeta(meta)
  const transcript = join(dirOf(id), 'transcript.md')
  writeFileSync(transcript, `# ${title}\n\n_${now.toLocaleString()} · ${MEETING_LANGS[lang]}_\n\n`)

  const proc = spawn(helper(), ['record', lang, ...(mic ? [mic] : [])], { stdio: ['pipe', 'pipe', 'pipe'] })
  const shots = getPrefs().snapshots !== false && screenOk() ? watchScreens(id, meta.startedAt) : undefined
  cur = { id, proc, shots, startedAt: meta.startedAt, status: 'installing' }
  quick.meetingOn() // now rather than on its first status: a calendar nudge hands its corner straight over
  let lines = 0
  let heard = Date.now() // last time anyone spoke; 5 quiet minutes suggest stopping, 10 stop
  let nudged = false
  const quiet = setInterval(() => {
    const idle = Date.now() - heard
    if (cur?.id !== id || cur.status !== 'recording') return
    if (idle >= 10 * 60_000) {
      stopMeeting()
      notify(t('Recording stopped'), t('No one spoke for 10 minutes, so "{title}" was stopped. Its transcript is saved.', { title }), () => showApp() && send('meetings:open', { id }))
    } else if (idle >= 5 * 60_000 && !nudged) {
      nudged = true
      const text = t('No one has spoken for 5 minutes. The recording stops by itself after 10.')
      send('meeting:warn', { id, text })
      notify(t('Stop recording?'), text, stopMeeting)
    }
  }, 15_000)
  const began: { me?: number; them?: number } = {} // when each side's current utterance was first heard
  createInterface({ input: proc.stdout! }).on('line', (l) => {
    let ev: any
    try {
      ev = JSON.parse(l)
    } catch {
      return log('meetingd', l)
    }
    if (ev.t === 'seg') {
      const who: 'me' | 'them' = ev.who === 'me' ? 'me' : 'them'
      began[who] ??= Date.now()
      heard = Date.now()
      if (nudged) {
        nudged = false
        send('meeting:warn', { id, text: undefined })
      }
      if (!ev.final) return send('meeting:segment', { id, who, text: String(ev.text), final: false })
      const at = began[who]! - meta.startedAt
      delete began[who]
      const line = ev.text ? transcriptLine(who, at, String(ev.text)) : ''
      if (line) {
        appendFileSync(transcript, line)
        lines++
      }
      send('meeting:segment', { id, who, text: line, final: true })
    } else if (ev.t === 'status' && (ev.s === 'installing' || ev.s === 'recording')) {
      if (ev.s === 'recording') heard = Date.now()
      state({ id, status: ev.s })
      // once the speech model's banner is gone, so this one shows
      if (ev.s === 'recording' && getPrefs().snapshots !== false && !screenOk()) send('meeting:warn', { id, text: t('Snapshots of shared screens need Screen Recording: allow Those guys in System Settings › Privacy & Security › Screen Recording, or turn them off in Settings.') })
    }
    else if (ev.t === 'level') {
      send('meeting:level', { id, me: Number(ev.me) || 0, them: Number(ev.them) || 0 })
    }
    else if (ev.t === 'warn') {
      log('meetingd', String(ev.text))
      send('meeting:warn', { id, text: String(ev.text) })
    }
    else if (ev.t === 'lang' && ev.lang in MEETING_LANGS) {
      update(id, { lang: ev.lang })
      changed()
    }
    else if (ev.t === 'error' && cur?.id === id) cur.error = String(ev.text)
  })
  proc.stderr!.on('data', (d) => log('meetingd', String(d).trim()))
  proc.on('error', (err) => log('meetingd', `spawn: ${err.message}`))
  proc.on('close', (code) => {
    clearInterval(quiet)
    shots?.stdin?.end()
    const error = code ? (cur?.id === id && cur.error) || t('The recorder stopped unexpectedly (exit {code}).', { code }) : undefined
    if (cur?.id === id) cur = null
    if (existsSync(dirOf(id))) update(id, { endedAt: Date.now() })
    state({ id, status: error ? 'error' : 'stopped', error })
    changed()
    if (lines) fireMeeting('meeting-transcript', dirOf(id))
  })
  changed()
  return meta
}

/** Async entry point used by the app; the sync form above remains for the local recorder tests and fallback. */
export function startMeetingAsync(title: string, lang: MeetingLang, mic?: string, label?: string, event?: CalEvent): Promise<Meeting> {
  return toolkitAvailable ? startToolkitMeeting(title, lang, mic, label, event) : Promise.resolve(startMeeting(title, lang, mic, label, event))
}

async function startToolkitMeeting(rawTitle: string, lang: MeetingLang, mic?: string, label?: string, event?: CalEvent): Promise<Meeting> {
  if (cur) throw new Error(t('A meeting is already being recorded.'))
  const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 120)
  const untitled = !title
  const started = await toolkitMeetings.start({ title, lang, ...(mic ? { mic } : {}) })
  const meta: Meeting = {
    id: started.id,
    title: started.title,
    lang: started.lang as MeetingLang,
    startedAt: started.startedAt,
    chatIds: {},
    ...(untitled ? { untitled: true } : {}),
    ...(cleanLabel(label) ? { label: cleanLabel(label) } : {}),
    ...(event ? { event: { ...event, label: undefined } } : {}),
  }
  cur = { id: started.id, startedAt: started.startedAt, status: 'installing', lastHeard: Date.now(), lines: 0 }
  try {
    await Promise.all([
      toolkitMeetings.setExt(started.id, 'chatIds', {}),
      untitled ? toolkitMeetings.setExt(started.id, 'untitled', true) : Promise.resolve(),
      meta.label ? toolkitMeetings.setExt(started.id, 'label', meta.label) : Promise.resolve(),
      meta.event ? toolkitMeetings.setExt(started.id, 'event', meta.event) : Promise.resolve(),
    ])
  } catch (error) {
    await toolkitMeetings.stop().catch(() => {})
    cur = null
    throw error
  }
  const shots = getPrefs().snapshots !== false && screenOk() ? watchScreens(started.id, started.startedAt) : undefined
  cur.shots = shots
  cur.quiet = setInterval(() => {
    const active = cur
    if (!active || active.id !== started.id || active.status !== 'recording') return
    const idle = Date.now() - (active.lastHeard ?? Date.now())
    if (idle >= 10 * 60_000) {
      void stopMeeting()
      notify(t('Recording stopped'), t('No one spoke for 10 minutes, so "{title}" was stopped. Its transcript is saved.', { title: started.title }), () => showApp() && send('meetings:open', { id: started.id }))
    } else if (idle >= 5 * 60_000 && !active.warned) {
      active.warned = true
      const text = t('No one has spoken for 5 minutes. The recording stops by itself after 10.')
      send('meeting:warn', { id: started.id, text })
      notify(t('Stop recording?'), text, () => void stopMeeting())
    }
  }, 15_000)
  quick.meetingOn()
  changed()
  return meta
}

const screenOk = () => permissions.status('screen') === 'granted'

/** meetingd's `screens`: a picture of each new screen someone else shares in the call, while it records. */
function watchScreens(id: string, startedAt: number) {
  const p = spawn(helper(), ['screens', join(dirOf(id), 'snapshots'), String(startedAt)], { stdio: ['pipe', 'pipe', 'pipe'] })
  createInterface({ input: p.stdout! }).on('line', (l) => {
    try {
      const ev = JSON.parse(l)
      if (ev.t === 'shot' && SNAP.test(ev.file)) send('meeting:snapshot', { id, file: ev.file })
      else if (ev.t === 'warn' || ev.t === 'error') log('meetingd', `screens: ${ev.text}`)
    } catch {
      log('meetingd', `screens: ${l}`)
    }
  })
  p.stderr!.on('data', (d) => log('meetingd', `screens: ${String(d).trim()}`))
  p.on('error', (err) => log('meetingd', `screens: ${err.message}`))
  return p
}

/** Both ⌘ while recording: the shot goes into the meeting, as if it were shared. */
export async function saveSnapshot(png: Uint8Array) {
  if (!cur) return
  // the meeting it was taken in, even if that one stops (or another starts) while the shell converts it
  const id = cur.id
  const file = `${meetingClock(Date.now() - cur.startedAt).replace(/:/g, '-')}.jpg`
  mkdirSync(join(dirOf(id), 'snapshots'), { recursive: true })
  writeFileSync(join(dirOf(id), 'snapshots', file), await image.jpeg(Buffer.from(png), 80))
  send('meeting:snapshot', { id, file, manual: true })
}

/** Ask the recorder to finish: it flushes what it was still hearing, then exits. */
export function stopMeeting(): void | Promise<void> {
  if (toolkitAvailable) {
    const c = cur
    if (!c || c.status === 'stopping') return
    c.status = 'stopping'
    state({ id: c.id, status: 'stopping' })
    return toolkitMeetings.stop().catch((error) => log('meetings', `stop: ${error}`)).then(() => undefined)
  }
  const c = cur
  if (!c || c.status === 'stopping') return
  state({ id: c.id, status: 'stopping' })
  c.proc?.stdin?.write('stop\n')
  setTimeout(() => c.proc && c.proc.exitCode === null && c.proc.kill('SIGKILL'), 15_000).unref()
}

/** Mid-meeting: the recorder carries on in the new language, no gap (meeting.json follows once it has switched). */
export function setMeetingLang(lang: MeetingLang): void | Promise<void> {
  if (toolkitAvailable) return toolkitMeetings.setLanguage(lang).then(() => undefined)
  if (cur && cur.status !== 'stopping') cur.proc?.stdin?.write(`lang ${lang}\n`)
}

/* ---------- chats about a meeting: ordinary chats that work in its folder, outside any project ---------- */

export function meetingChat(id: string, model: ModelChoice, kind: 'live' | 'summary'): string {
  const m = readMeta(known(id))
  const had = m.chatIds[kind]
  if (had && getChat(had).meta) return had
  const chat = createChat('', model, 'acceptEdits', { title: `${kind === 'live' ? 'Ask' : 'Summary'} · ${m.title}`, cwd: dirOf(id), meetingId: id })
  update(id, { chatIds: { ...m.chatIds, [kind]: chat.id } })
  changed()
  return chat.id
}

/** The user's full name from macOS (id -F), else their login. */
const userName = () => {
  try {
    return execFileSync('id', ['-F'], { encoding: 'utf8' }).trim() || userInfo().username
  } catch {
    return userInfo().username
  }
}

const item = (i: ActionItem) => [i.text, i.owner, i.due].filter(Boolean).join(' · ')
/** `earlier`: what was still open after the last related meeting, for the summary to say what this one finished. */
/** `notes`: the user typed some (notes.md), so the summary is them enhanced, Granola-style. */
const SUMMARY = (lang: MeetingLang, untitled?: boolean, earlier?: { title: string; items: ActionItem[] }, notes?: boolean, me = userName()) =>
  (untitled ? `This meeting has no name yet: make the first line of summary.md "# " and a short name for it (3 to 6 words, in ${MEETING_LANGS[lang]}), nothing else on that line. ` : '') +
  `Read meeting.json and transcript.md in this folder: a meeting transcribed on-device (meeting.json says who it's for when labeled), so expect some misheard words (fix them from context). ` +
  `**Me** is the user, ${me}; **Them** the other participants (use their names when the transcript says them; when meeting.json has an event, its attendees are who was invited). ` +
  `The summary gets shared (Slack, email), so never write "Me" or "Them" in it: write ${me} for the user, and the others' names or "the team". Write summary.md in this folder, in ${MEETING_LANGS[lang]}, ` +
  (notes
    ? `as ${me}'s notes enhanced: notes.md has what they typed during the meeting, which is what mattered to them. Keep every line of it exactly as written, in its order, with its headings and bullets, and under each add what the transcript says about it (details, numbers, who said what). ` +
      `Then add what the notes missed: decisions, action items (owner and due date when said) and open questions. `
    : `with: a short overview, key points, decisions, action items (owner and due date when said) and open questions. `) +
  `If there's a snapshots folder, it has pictures of screens shared during the meeting, each named by when it was shown (hh-mm-ss, the transcript's clock): look at them and use what they show (slides, numbers, designs) where it helps. ` +
  `Match each to what was being discussed when it was shown, and put the ones that show it in summary.md on their own line right after that point, as ![a few words on what it shows](snapshots/hh-mm-ss.jpg); leave out ones that add nothing. ` +
  `Leave out what wasn't discussed. ` +
  (earlier?.items.length
    ? `These were still open after the last related meeting ("${earlier.title}"):\n${earlier.items.map((i) => `- ${item(i)}`).join('\n')}\n` +
      `Add a section to summary.md, headed "From earlier" in ${MEETING_LANGS[lang]}, saying which of them this meeting finished and which are still open. `
    : '') +
  `Then write actions.json in this folder: {"open": [{"text": "…", "owner": "…", "due": "…"}]}, every action item still open after this meeting, ` +
  (earlier?.items.length ? `this meeting's and the earlier ones it didn't finish (one it didn't mention stays open), ` : '') +
  `in ${MEETING_LANGS[lang]}; owner and due only when said. Then reply with just the action items.`

const mtime = (f: string) => {
  try {
    return statSync(f).mtimeMs
  } catch {
    return 0
  }
}

/** The summary chat writes summary.md; when it did, workflows waiting on summaries run. */
/** The name an untitled meeting's summary gave it: its first heading, or null. */
export function nameFrom(summary: string): string | null {
  const h = /^\s*#\s+(.+)$/m.exec(summary)?.[1]
  const name = h?.replace(/[*_`]/g, '').replace(/\s*[—–-]\s*(summary|resumo)$/i, '').trim().slice(0, 80)
  return name || null
}

/** An untitled meeting takes the name its summary gave it: meeting.json, the transcript's heading and its chats. */
function rename(id: string) {
  const m = readMeta(id)
  const name = m.untitled && nameFrom(read(id, 'summary.md'))
  if (!name) return
  writeMeta({ ...m, title: name, untitled: undefined })
  const t = join(dirOf(id), 'transcript.md')
  writeFileSync(t, read(id, 'transcript.md').replace(/^# .*$/m, `# ${name}`))
  if (m.chatIds.live) setTitle(m.chatIds.live, `Ask · ${name}`)
  if (m.chatIds.summary) setTitle(m.chatIds.summary, `Summary · ${name}`)
}

export function summarize(id: string, model: ModelChoice): string {
  const chatId = meetingChat(id, model, 'summary')
  const file = join(dirOf(id), 'summary.md')
  const before = mtime(file)
  const m = readMeta(id)
  const prev = previous(summarized().filter((x) => x.id !== id), about(m.event, m.label), m.startedAt)
  void sendMessage(chatId, SUMMARY(m.lang, m.untitled, prev && { title: prev.title, items: openItems(prev.id).items }, !!read(id, 'notes.md').trim()))
    .catch((err) => log('meetings', `summarize ${id}: ${err?.stack ?? err}`))
    .finally(() => {
      if (mtime(file) <= before) return
      rename(id) // before the workflows run, so they see the name
      changed()
      fireMeeting('meeting-summary', dirOf(id))
    })
  return chatId
}

/** Its summary went into its calendar event's description just now. */
export function markOnEvent(id: string) {
  if (toolkitAvailable) void toolkitMeetings.setExt(id, 'onEvent', true).catch((error) => log('meetings', `event ${id}: ${error}`))
  update(known(id), { onEvent: Date.now() })
  changed()
}

export function setLabel(id: string, label: string) {
  if (toolkitAvailable) void toolkitMeetings.setExt(id, 'label', cleanLabel(label) ?? null).catch((error) => log('meetings', `label ${id}: ${error}`))
  update(known(id), { label: cleanLabel(label) })
  changed()
}

/** The card's second line: when, how long, who for. */
export const cardLine = (m: Meeting) =>
  [
    new Date(m.startedAt).toLocaleDateString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
    m.endedAt ? `${Math.max(1, Math.round((m.endedAt - m.startedAt) / 60_000))} min` : '',
    m.label ?? '',
  ].filter(Boolean).join(' · ')

/** The meeting on Slack: its card (kept as card.png) as the message, the summary in the thread. Only when asked. */
export async function toSlack(id: string, channel: string, name: string) {
  const { meta, summary } = getMeeting(id)
  if (!summary.trim()) throw new Error(t('Summarize it first: the summary is what goes in the Slack thread.'))
  const line = cardLine(meta)
  const card = await renderCard(meta.title, line)
  writeFileSync(join(dirOf(id), 'card.png'), card)
  const by = `@${getPrefs().name || userName()} ${meta.lang === 'pt-BR' ? 'compartilhou' : 'shared'}` // in the meeting's language, not the app's
  // the snapshots the summary placed go in the thread where it put them
  const files = [...new Set(summary.split('\n').flatMap((l) => SNAPSHOT_LINE.exec(l)?.[2] ?? []))]
  const shots = files.flatMap((file) => {
    const f = snapshotPath(id, file)
    return f && existsSync(f) ? [{ file, data: readFileSync(f) }] : []
  })
  const r = await postCard(channel, card, meta.title, line, summary.replace(/^\s*#\s+.*\n+/, ''), by, shots) // the name is on the card
  update(id, { slack: [...(readMeta(id).slack ?? []), { channel: r.channel, name, link: r.link, at: Date.now() }] })
  changed()
  return { link: r.link, image: r.image }
}

export async function deleteMeeting(id: string) {
  known(id)
  if (cur?.id === id) throw new Error(t('Stop the recording first.'))
  const m = readMeta(id)
  for (const c of Object.values(m.chatIds)) if (c) markDone(c)
  await desktop.trash(dirOf(id))
  changed()
}

/* ---------- search: every meeting's text, read on each search ---------- */

const TLINE = /^\*\*(?:Me|Them)\*\* \[([\d:]+)\]: (.*)$/
/** Around the first word found, so long lines show where it is. */
function around(text: string, words: string[]) {
  const at = Math.min(...words.map((w) => fold(text).indexOf(w)).filter((i) => i >= 0))
  const from = at > 40 ? text.lastIndexOf(' ', at - 20) + 1 : 0 // the sidebar shows two lines
  return (from ? '…' : '') + text.slice(from, from + 160) + (text.length > from + 160 ? '…' : '')
}

// ponytail: reads every meeting's files per search, fine for hundreds; an index when it gets slow
/** Meetings that have every word (in their name, label, guests, summary or transcript), newest first, each with its best line. */
export function searchMeetings(q: string): MeetingHit[] {
  const words = fold(q).split(/\s+/).filter(Boolean)
  if (!words.length) return []
  return listMeetings().flatMap((m) => {
    const name = fold([m.title, m.label, ...(m.event?.attendees.flatMap((a) => [a.name, a.email]) ?? [])].join(' '))
    const lines: Omit<MeetingHit, 'id' | 'n'>[] = [
      ...withoutSnapshots(read(m.id, 'summary.md')).split('\n').map((l) => l.replace(/^\s*(?:#+|[-*]|\d+[.)])\s*/, '').replace(/\*\*/g, '').trim()).filter(Boolean).map((text) => ({ where: 'summary' as const, text })),
      ...read(m.id, 'transcript.md').split('\n').flatMap((l) => {
        const x = TLINE.exec(l)
        return x ? [{ where: 'transcript' as const, text: x[2], at: x[1] }] : []
      }),
    ]
    const folded = lines.map((l) => fold(l.text))
    if (!words.every((w) => name.includes(w) || folded.some((f) => f.includes(w)))) return []
    const has = (i: number) => words.filter((w) => folded[i].includes(w)).length
    const hits = folded.map((_, i) => i).filter((i) => has(i))
    const best = hits.find((i) => has(i) === words.length) ?? hits[0]
    const l = best === undefined ? { where: 'name' as const, text: '' } : { ...lines[best], text: around(lines[best].text, words) }
    return [{ id: m.id, n: hits.length, ...l }]
  })
}

/* ---------- asking across meetings ---------- */

/** A read-only chat over the meetings `ids` (`all`: every one instead), outside any project like a meeting's own chats. */
export function askChat(ids: string[], scope: string, model: ModelChoice, all?: boolean): ChatMeta {
  mkdirSync(meetingsDir(), { recursive: true })
  return createChat('', model, 'review', { title: 'New chat', cwd: meetingsDir(), meetingsAsk: { scope: scope.trim().slice(0, 80), ids: ids.map(known), ...(all ? { all: true as const } : {}) } })
}
export const asks = () => allChats().filter((c) => c.meetingsAsk).reverse()

/* ---------- briefs: what's still open from earlier meetings with the same people ---------- */

const summarized = () => listMeetings().filter((m) => existsSync(join(dirOf(m.id), 'summary.md')))
const domain = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase()
/** Colleagues (your account's domain) are in too many meetings to tell them apart: only outside guests count. A public mail domain (gmail.com) isn't a workplace: only the account itself is left out. */
const about = (ev?: CalEvent, label?: string) => ({
  key: ev?.key,
  label: label ?? ev?.label,
  emails: ev?.attendees.map((a) => a.email).filter((e) => (PUBLIC.has(domain(ev.account)) ? e.toLowerCase() !== ev.account.toLowerCase() : domain(e) !== domain(ev.account))) ?? [],
})
/** A recurring event's instances share their iCalUID: the key without its start. */
const series = (key?: string) => key?.replace(/@\d+$/, '')

/** The last meeting before `before` related to this one: the same recurring event, else the same label (not Personal), else one of `emails` invited. */
export function previous(list: Meeting[], m: { key?: string; label?: string; emails: string[] }, before: number): Meeting | undefined {
  const earlier = list.filter((x) => x.startedAt < before).sort((a, b) => b.startedAt - a.startedAt)
  const s = series(m.key)
  const label = m.label?.toLowerCase()
  const emails = new Set(m.emails.map((e) => e.toLowerCase()))
  const tiers = [
    (x: Meeting) => !!s && series(x.event?.key) === s,
    (x: Meeting) => !!label && label !== 'personal' && x.label?.toLowerCase() === label,
    (x: Meeting) => !!x.event?.attendees.some((a) => emails.has(a.email.toLowerCase())),
  ]
  for (const tier of tiers) {
    const hit = earlier.find(tier)
    if (hit) return hit
  }
}

const ACTIONS = /^#{1,6}\s*\W*\s*(action items?|next steps|itens de a[çc][ãa]o|a[çc][õo]es|pr[óo]ximos passos|tarefas|encaminhamentos)/i
/** The bullets under a summary's action items heading; "**Owner:** text" gives the owner. */
export function actionItems(summary: string): ActionItem[] {
  const lines = summary.split('\n')
  const from = lines.findIndex((l) => ACTIONS.test(l.trim()))
  if (from < 0) return []
  const out: ActionItem[] = []
  for (const l of lines.slice(from + 1)) {
    if (/^#{1,6}\s/.test(l)) break
    const b = /^\s*(?:[-*]|\d+[.)])\s+(.*\S)/.exec(l)
    const o = b && /^\*\*([^*]+?):?\*\*:?\s*(.+)$/.exec(b[1])
    if (b) out.push(o ? { text: o[2], owner: o[1].trim() } : { text: b[1].replace(/\*\*/g, '') })
  }
  return out
}

/** What was still open after a meeting: its actions.json, else its summary's action items (`known` false: some may be done). */
export function openItems(id: string): { items: ActionItem[]; known: boolean } {
  try {
    const open = JSON.parse(read(id, 'actions.json')).open
    if (Array.isArray(open)) {
      const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
      return { items: open.flatMap((i) => (s(i?.text) ? [{ text: s(i.text)!, owner: s(i.owner), due: s(i.due) }] : [])), known: true }
    }
  } catch {}
  return { items: actionItems(read(id, 'summary.md')), known: false }
}

/** For a calendar event about to start: the last related meeting and what was still open after it; null when nothing is. */
export function brief(ev: CalEvent): MeetingBrief | null {
  const m = previous(summarized(), about(ev), ev.start)
  const open = m && openItems(m.id)
  return m && open?.items.length ? { id: m.id, title: m.title, startedAt: m.startedAt, ...open } : null
}

export const revealMeeting = (id: string) => desktop.reveal(join(dirOf(known(id)), 'transcript.md'))

/* ---------- "Meeting started?": the mic went live while nothing is being recorded ---------- */

let watcher: ChildProcess | null = null
let restarts = 0
let lastPrompt = 0

export function watchMic() {
  if (process.platform !== 'darwin' || !existsSync(helper())) return
  const p = (watcher = spawn(helper(), ['watch'], { stdio: ['pipe', 'pipe', 'ignore'] }))
  createInterface({ input: p.stdout! }).on('line', (l) => {
    try {
      const ev = JSON.parse(l)
      if (ev.t === 'mic' && ev.on) void micOn()
    } catch {}
  })
  p.on('error', (err) => log('meetingd', `watch: ${err.message}`))
  p.on('close', () => {
    if (watcher !== p) return
    watcher = null
    if (++restarts < 5) setTimeout(watchMic, 5000).unref()
  })
}

// Searches every tab without launching Chrome when it isn't running.
const CHROME_MEETING = `if application "Google Chrome" is running then
  tell application "Google Chrome"
    repeat with w in windows
      repeat with t in tabs of w
        set u to URL of t
        if u contains "meet.google.com/" or u contains "teams.microsoft.com" or u contains "teams.live.com" then return title of t
      end repeat
    end repeat
  end tell
end if
return ""`

/** The Meet/Teams tab's title in Chrome, best effort: '' when there's none or Automation isn't allowed. */
const chromeMeeting = () =>
  new Promise<string>((resolve) =>
    execFile('osascript', ['-e', CHROME_MEETING], { timeout: 3000 }, (err, out) =>
      resolve(err ? '' : out.trim().replace(/\s*[|-]\s*Microsoft Teams$/, '').replace(/^Meet\s*[-–]\s*/, '')),
    ),
  )

const notify = (title: string, body: string, onClick: () => void) => systemNotify({ title, body }, onClick)

async function micOn() {
  // ponytail: any app using the mic (dictation, Siri) prompts too; match the Chrome tab only if that gets noisy
  if (cur || Date.now() - lastPrompt < 5 * 60_000 || getPrefs().notify === false) return
  lastPrompt = Date.now()
  const title = await chromeMeeting()
  if (cur) return
  notify(t('Meeting started?'), title ? t('Click to record "{title}" with a live transcript.', { title }) : t('Click to record it with a live transcript.'), () => showApp() && send('meetings:prompt', { title }))
}

/** On quit: the recording ends where it is (its transcript so far is kept), and the mic watcher goes. */
export function stopAll() {
  if (cur) {
    if (toolkitAvailable) void toolkitMeetings.stop().catch(() => {})
    if (cur.quiet) clearInterval(cur.quiet)
    update(cur.id, { endedAt: Date.now() })
    cur.proc?.kill('SIGTERM')
    cur.shots?.kill()
    cur = null
  }
  const w = watcher
  watcher = null
  w?.kill()
}
