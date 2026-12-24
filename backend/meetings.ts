import { events, freshId } from './events'
import { app, desktop, notify as systemNotify, permissions } from '../sidecar/host'
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { release, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { AUDIO_FILE, MEETING_FILES, MEETINGS_INDEX, MEETING_LANGS, SNAPSHOT_LINE, TRANSCRIPT_LINE, actionItems, actionLines, fold, meetingClock, personName, audioExpires, transcriptLine, withoutSnapshots, type ActionItem, type CalEvent, type ChatMeta, type Meeting, type MeetingBrief, type MeetingImport, type MeetingHit, type MeetingLang, type MeetingState, type MicList, type ModelChoice, type OpenItem, type StoredItem, type SummaryTemplate } from '../shared/types'
import { allChats, appWindow, cheapOnce, createChat, getChat, markDone, send, sendMessage, sendTo, setMode, setTitle, showApp } from './chats'
import * as quick from './quick'
import { postCard, postFile, renderCard, threadFile } from './slack'
import { fireMeeting, home, slug } from './workflows'
import { getPrefs } from './look'
import { log } from './log'
import { accountsWithModels } from './accounts'
import { dictating } from './dictate'
import { load, replaceFile, save as saveLocal } from './store'
import { dateLocale, t } from '../shared/i18n'
import { PUBLIC } from '../shared/cal'
import { meetingFile, parseMeetingFile } from '../shared/meetingFile'

/** ~/those-guys/meetings/<YYYY-MM-DD-HHmm-title>/: meeting.json, transcript.md, notes.md (what the user typed), snapshots/<hh-mm-ss>.jpg (screens shared in it), audio.m4a (when its audio is kept), summary.md, and actions.json (what's still open) once summarized. */
export const meetingsDir = () => join(home(), 'meetings')
const dirOf = (id: string) => join(meetingsDir(), id)
/** The recorder: resources/meetingd/main.swift (on Windows resources/meetingd-win), built into out/meetingd (dev) or the app's resources (packaged). */
const exe = process.platform === 'win32' ? '.exe' : ''
export const helper = () => (app.packaged ? join(app.resources, `meetingd${exe}`) : join(import.meta.dirname, `../out/meetingd/meetingd${exe}`))
/** Recording works here: on the Mac, and on Windows with whisper.cpp (whose model it downloads into userData/whisper). Dictation, snapshots and the mic watch stay Mac only. */
/** The app asks for the mic itself first: meetingd, a helper with no window, can't show the system's question, and on a Mac
 *  that was never asked it waited on it forever ("Starting…"). Once the app has it, meetingd has it too (same app in TCC). */
export async function askMic() {
  return process.platform !== 'darwin' || permissions.status('microphone') === 'granted' || await permissions.ask('microphone')
}

const micDenied = 'Microphone access is off for Those guys (System Settings → Privacy & Security → Microphone).'
export async function withMeetingMic(room: boolean, muted: boolean | undefined, start: (muted: boolean) => Meeting) {
  const off = !room && !!muted
  const denied = !off && !await askMic().catch(() => false)
  if (room && denied) throw new Error(micDenied)
  const meeting = start(off || denied)
  // The renderer initializes its live view on the IPC return. Warn after the first status.
  if (denied && cur?.id === meeting.id) cur.micWarning = micDenied
  return meeting
}
/** meetingd uses macOS 26's on-device speech (Darwin 25): on an older Mac it can't run, though the app does. */
export const oldMac = () => process.platform === 'darwin' && Number(release().split('.')[0]) < 25
/** What dictating or recording says on that Mac, instead of hanging on "Starting…". */
export const oldMacError = () => new Error(t('Dictation and meeting recording need macOS 26 or later. Update macOS in System Settings › General › Software Update.'))
/** meetingd is here and can run. */
export const hasHelper = () => existsSync(helper()) && !oldMac()
const canHelp = () => (process.platform === 'darwin' || process.platform === 'win32') && hasHelper()

/** A meeting's audio.json: which audio files it has here, and what was chosen for them. Beside meeting.json but not in it: Sync leaves `audio*` on this
 *  computer, so another one never lists (or deletes) files it doesn't have. Only names the recorder writes come out of it: they become paths to delete. */
function readAudio(id: string): Pick<Meeting, 'audio' | 'audioKeep' | 'audioOff'> {
  try {
    const j = JSON.parse(readFileSync(join(dirOf(id), 'audio.json'), 'utf8'))
    const audio = Array.isArray(j.audio) ? j.audio.flatMap((a: any) => (typeof a?.file === 'string' && AUDIO_FILE.test(a.file) && Number.isFinite(a.at) ? [{ file: a.file, at: a.at, ...(Number.isFinite(a.end) && { end: a.end }) }] : [])) : undefined
    return { ...(audio && { audio }), ...(j.audioKeep === true && { audioKeep: true }), ...(j.audioOff === true && { audioOff: true }) }
  } catch {
    return {}
  }
}
const readMeta = (id: string): Meeting => {
  const { audio: _a, audioKeep: _k, audioOff: _o, ...m } = JSON.parse(readFileSync(join(dirOf(id), 'meeting.json'), 'utf8'))
  return { ...m, chatIds: m.chatIds ?? {}, ...readAudio(id), id } // the folder is the id: a copied folder's stale one must not write over the original
}
function writeMeta({ audio, audioKeep, audioOff, ...m }: Meeting) {
  const f = join(dirOf(m.id), 'meeting.json')
  writeFileSync(f + '.tmp', JSON.stringify(m, null, 2))
  replaceFile(f + '.tmp', f)
  const index = JSON.stringify({ audio, audioKeep, audioOff })
  if (index === '{}') rmSync(join(dirOf(m.id), 'audio.json'), { force: true })
  else if (read(m.id, 'audio.json') !== index) writeFileSync(join(dirOf(m.id), 'audio.json'), index)
  indexSoon()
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
const changed = () => (indexSoon(), send('meetings:changed', null))

/* ---------- INDEX.md: every meeting on one line, so an agent finds one in a single read (a folder keeps the name it was made with, often just "meeting") ---------- */

const pad = (n: number) => String(n).padStart(2, '0')
/** One meeting's line: when it started (this computer's time) and how long it ran, its name, who it's for, who was there, its folder and the files in it. */
function indexLine(m: Meeting): string {
  const dir = dirOf(m.id), d = new Date(m.startedAt)
  const size = (f: string) => statSync(join(dir, f), { throwIfNoEntry: false })?.size ?? 0
  const there = m.room?.length ? m.room : (m.event?.attendees ?? []).map(personName)
  const shots = snapshots(m.id).length
  const files = [size('summary.md') && 'summary.md', size('transcript.md') && 'transcript.md', size('notes.md') && 'notes.md', size('actions.json') && 'actions.json', shots && `snapshots/ (${shots})`].filter(Boolean)
  const flat = (x: string) => x.replace(/\s+/g, ' ').trim()
  return '- ' + [
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` + (cur?.id === m.id ? ', recording now' : m.prep ? ', not recorded yet' : m.endedAt ? `, ${Math.max(1, Math.round((m.endedAt - m.startedAt) / 60_000))} min` : ''),
    `**${flat(m.title)}**`,
    m.label && `label: ${flat(m.label)}`,
    there.length > 0 && `with: ${there.map(flat).join(', ')}`, // all of them: a meeting is looked up by anyone who was there
    m.from && `shared by: ${flat(m.from.name)}`,
    `folder: ${m.id}`,
    `has: ${files.join(', ') || 'nothing yet'}`,
  ].filter(Boolean).join(' · ')
}
// ponytail: one file for all of them, ~280 bytes a meeting (85 are 24 KB); a file per year once it's too long to read in one go
const indexText = (list: Meeting[]) =>
  `# Meetings\n\nEvery meeting recorded or imported on this computer, newest first, one per line: when it started and how long it ran, its name, who it's for (label), who was there, its folder here and the files in it. ` +
  `Those guys rewrites this file whenever a meeting changes: don't edit it.\n\nEach folder has ${MEETING_FILES}\n\n${list.map(indexLine).join('\n')}\n`
/** Written only when it says something new (it's read far more than it changes), and never the first thing in the folder. */
export function writeIndex() {
  try {
    if (!existsSync(meetingsDir())) return
    const f = join(meetingsDir(), MEETINGS_INDEX), text = indexText(listMeetings())
    if (existsSync(f) && readFileSync(f, 'utf8') === text) return
    writeFileSync(f + '.tmp', text)
    replaceFile(f + '.tmp', f)
  } catch (err: any) {
    log('meetings', `index: ${err?.message ?? err}`)
  }
}
let indexing: NodeJS.Timeout | undefined
/** After any change to a meeting (its json, a file of its, a recording starting or stopping): once for a burst of them. */
export function indexSoon() {
  clearTimeout(indexing)
  indexing = setTimeout(writeIndex, 500)
  indexing.unref()
}

export function listMeetings(): Meeting[] {
  let ids: string[] = []
  try {
    ids = readdirSync(meetingsDir())
  } catch {}
  return ids
    .flatMap((id) => {
      try {
        const m = readMeta(id)
        return m.prep && m.event && m.event.end < Date.now() - 86_400_000 && !read(id, 'notes.md').trim() ? [] : [m] // a prep left empty for an event long gone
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
// a summary from before actions.json: its action items' bullets, ticked into one on the first tick
export const getMeeting = (id: string) => ({ who: speakers(id), meta: readMeta(known(id)), transcript: read(id, 'transcript.md'), notes: read(id, 'notes.md'), summary: read(id, 'summary.md'), snapshots: snapshots(id), actions: withEarlier(storedItems(id), actionItems(read(id, 'summary.md')).length) ?? actionItems(read(id, 'summary.md')).map((x, i) => ({ ...x, i })) })
/** An actions.json from before `earlier` was written lists this meeting's items first, then the earlier ones it carried on: those past the summary's `n` bullets. */
const withEarlier = (all: StoredItem[] | null, n: number) => (!all || all.length <= n || all.some((x) => x.earlier || x.question) ? all : all.map((x, k) => (k < n ? x : { ...x, earlier: true as const })))
function save(id: string, file: string, text: string) {
  const f = join(dirOf(known(id)), file)
  writeFileSync(f + '.tmp', text)
  replaceFile(f + '.tmp', f)
  indexSoon()
}
/** What the user types in the meeting, kept as they go; the summary enhances it. A prep's notes cleared take the prep with them. */
export function saveNotes(id: string, text: string) {
  if (text.trim() || !readMeta(known(id)).prep) return save(id, 'notes.md', text)
  rmSync(dirOf(id), { recursive: true, force: true }) // only meeting.json and notes.md: nothing recorded yet
  changed()
}
/** The summary as the user edited it; action items changed there are actions.json's too (ticks, times and dates kept for the ones still there). */
export function saveSummary(id: string, text: string) {
  const before = read(known(id), 'summary.md')
  save(id, 'summary.md', text)
  const was = actionItems(before), now = actionItems(text), all = withEarlier(storedItems(id), was.length)
  if (all && JSON.stringify(was) !== JSON.stringify(now)) {
    const own = all.filter((x) => !x.earlier && !x.question) // ponytail: questions aren't paired with the summary's bullets, so editing them there leaves actions.json's as they were
    // ponytail: the agent words actions.json apart from the bullets, so they pair up by place when the counts match, else by text
    const items = now.map((b, k) => {
      const j = was.findIndex((w) => w.text === b.text && w.owner === b.owner) // a bullet left as it was
      const old = own.length === was.length ? own[j >= 0 ? j : k] : own.find((x) => fold(x.text) === fold(b.text))
      return j >= 0 && old ? old : { ...old, text: b.text, owner: b.owner ?? old?.owner }
    })
    save(id, 'actions.json', JSON.stringify({ open: [...items, ...all.filter((x) => x.earlier || x.question)].map(({ i: _, ...x }) => x) }, null, 2) + '\n')
  }
  update(id, { edited: true })
  changed()
}
/** 'templates': the folder of your own summary templates, made if missing. */
export const revealMeeting = (id: string) => desktop.reveal(id === 'templates' ? (mkdirSync(dirOf(id), { recursive: true }), dirOf(id)) : dirOf(known(id)))
/** A snapshot's file, for the renderer to show, or the meeting's audio, to play; null when the name is neither. */
export function snapshotPath(id: string, file: string): string | null {
  try {
    return SNAP.test(file) ? join(dirOf(known(id)), 'snapshots', file) : AUDIO_FILE.test(file) ? join(dirOf(known(id)), file) : null
  } catch {
    return null
  }
}

/* ---------- recording: one meetingd process per meeting ---------- */

// gone: meetingd screens saw the call's window close; ending: the countdown to stopping by itself (why: the call ended, or
// no one spoke); kept: "Keep going" was pressed then, which counts as someone speaking
// audio: the file its audio is going into right now
type MicIntent = { muted: boolean; seq?: number }
let cur: { id: string; proc: ChildProcess; room: boolean; micMuted: boolean; micIntent?: MicIntent; micSeq: number; micAck: number; micDeniedSeq?: number; micWarning?: string; otherWarning?: string; permission?: Promise<boolean>; speechNotice?: string; shots?: ChildProcess; startedAt: number; status: MeetingState['status']; error?: string; mic?: string; gone?: boolean; ending?: NodeJS.Timeout; audio?: string; kept?: number; why?: 'call' | 'quiet' } | null = null
/** The meeting being recorded, so a reloaded window picks it back up. */
export const current = (): MeetingState | null => cur && { id: cur.id, status: cur.status, warn: cur.micWarning || cur.otherWarning || '', speechNotice: cur.speechNotice, mic: cur.mic ?? '', micMuted: cur.micMuted, room: cur.room, audio: !!cur.audio }

// The windows show one warning. Keep the independent notice underneath a mic failure.
function warning(c: NonNullable<typeof cur>, mic: boolean, text: string, lang?: MeetingLang) {
  if (mic) c.micWarning = text
  else c.otherWarning = text
  state({ id: c.id, status: c.status }) // a window hydrating during this change also gets the warning
  send('meeting:warn', { id: c.id, text: c.micWarning || c.otherWarning || '', ...(lang && { lang }) })
}

function state(s: MeetingState) {
  if (cur?.id === s.id) cur.status = s.status
  send('meeting:state', cur?.id === s.id ? { ...s, ...current() } : s)
  if (s.status === 'stopped' || s.status === 'error') quick.meetingOff()
  else quick.meetingOn()
  // a finished recording comes up in Meetings, ready for notes and the summary
  if (s.status === 'stopped' && showApp()) sendTo('app', 'meetings:open', { id: s.id })
}

/** The microphones, and the system default's uid; empty when the recorder isn't built. */
export function listMics(): Promise<MicList> {
  if (!canHelp()) return Promise.resolve({ default: null, list: [] })
  return new Promise((resolve) =>
    execFile(helper(), ['mics'], { timeout: 5000, windowsHide: true }, (err, out) => {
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

/** The windows on screen, for Settings to offer as other ones to snapshot; empty without Screen Recording. */
export function listWindows(): Promise<{ title: string; app: string }[]> {
  if (!hasHelper() || !screenOk()) return Promise.resolve([])
  return new Promise((resolve) =>
    execFile(helper(), ['windows'], { timeout: 5000 }, (_err, out) => {
      try {
        resolve(JSON.parse(out).list ?? [])
      } catch {
        resolve([])
      }
    }),
  )
}

/** `mic` is a device uid from listMics; none records the system default (with echo cancellation). */
const cleanLabel = (s = '') => s.replace(/\s+/g, ' ').trim().slice(0, 40) || undefined
/** Names as they go between ** in the transcript: no *, no ? (a guess's mark), none twice. */
const cleanRoom = (names: string[]) => [...new Set(names.map((n) => n.replace(/[*?\[\]\n]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)).filter(Boolean))].slice(0, 30)
const cleanTitle = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 120)

/** A new meeting's folder and meeting.json, named for `at`. */
function create(title: string, lang: MeetingLang, at: Date, label?: string, event?: CalEvent, template?: string, prep?: boolean, room?: string[]): Meeting {
  title = cleanTitle(title)
  const untitled = !title
  const p = (n: number) => String(n).padStart(2, '0')
  const base = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}-${slug(title, 'meeting')}`
  if (untitled) title = 'Untitled meeting'
  let id = base
  for (let n = 2; existsSync(dirOf(id)); n++) id = `${base}-${n}`
  mkdirSync(dirOf(id), { recursive: true })
  const meta: Meeting = { id, title, lang, startedAt: at.getTime(), chatIds: {}, ...(untitled ? { untitled } : {}), label: cleanLabel(label), ...(event ? { event: { ...event, label: undefined } } : {}), ...(template ? { template } : {}), ...(prep ? { prep } : {}), ...(room ? { room: cleanRoom(room) } : {}) }
  writeMeta(meta)
  return meta
}
const heading = (m: Meeting) => `# ${m.title}\n\n_${new Date(m.startedAt).toLocaleString()} · ${MEETING_LANGS[m.lang]}_\n\n`
const canRecord = () => {
  if (cur) throw new Error(t('A meeting is already being recorded.'))
  if (oldMac()) throw oldMacError()
  if (!canHelp()) throw new Error(process.platform === 'win32' ? t("The recorder isn't built: run bun run meetingd (needs Rust, CMake and Visual Studio's C++ tools).") : t("The recorder isn't built: run pnpm meetingd (needs macOS 26 and Xcode)."))
}

/** `event`: the calendar event it's for, kept in meeting.json (who was invited, its call link, where its summary can go). */
/** `room`: in person, through one microphone: the others in the room (the transcript's lines aren't Me and Them then, see nameSpeakers). */
/** `audio`: keep its audio or not; none follows Settings → Meetings. */
export function startMeeting(title: string, lang: MeetingLang, mic?: string, label?: string, event?: CalEvent, template?: string, room?: string[], audio?: boolean, micMuted = false): Meeting {
  canRecord()
  const meta = create(title, lang, new Date(), label, event, template, false, room)
  writeFileSync(join(dirOf(meta.id), 'transcript.md'), heading(meta))
  record(meta, mic, audio, micMuted)
  return meta
}

/** Notes for an event before recording it (made on the first keystroke): recording it later goes on in this meeting. */
export function prepMeeting(lang: MeetingLang, event: CalEvent, label?: string, template?: string): Meeting {
  const m = create(event.title, lang, new Date(event.start), label, event, template, true)
  changed()
  return m
}
/** The meeting prepped for an event and not recorded yet. */
export const prepped = (key: string) => listMeetings().find((m) => m.prep && m.event?.key === key)

export function appendWithMic(id: string, mic?: string) {
  return withMeetingMic(!!readMeta(known(id)).room, false, (muted) => resumeMeeting(id, mic, undefined, undefined, muted))
}

/** Record into a finished meeting again: its transcript goes on after a "Resumed" line, its clock from where it started. A prepped one starts its transcript (and clock) now. */
export function resumeMeeting(id: string, mic?: string, room?: string[], audio?: boolean, micMuted = false): Meeting {
  canRecord()
  const old = readMeta(known(id))
  clearTimeout(autoTimers.get(id)) // summarized once this recording stops instead
  // named: the lines recorded now get their names when this one stops
  const meta: Meeting = { ...old, endedAt: undefined, prep: undefined, auto: undefined, named: undefined, ...(old.prep ? { startedAt: Date.now(), ...(room ? { room: cleanRoom(room) } : {}) } : {}) }
  writeMeta(meta)
  if (old.prep) {
    writeFileSync(join(dirOf(id), 'transcript.md'), heading(meta))
    changed()
  } else appendFileSync(join(dirOf(id), 'transcript.md'), `_${t('Resumed')} ${new Date().toLocaleTimeString()}_\n\n`)
  record(meta, mic, audio, micMuted)
  return meta
}

/** The Mac recorder can keep the audio; the Windows one only transcribes. */
const canKeepAudio = () => process.platform === 'darwin'
/** The next audio file a meeting has no use for yet: audio.m4a, then audio-2.m4a… (one per recording run). */
function nextAudio(id: string) {
  const had = readMeta(id).audio ?? []
  for (let n = 1; ; n++) {
    const f = n === 1 ? 'audio.m4a' : `audio-${n}.m4a`
    if (!had.some((a) => a.file === f) && !existsSync(join(dirOf(id), f))) return f
  }
}

const lastRecording = new Map<string, string>()
const reportedSummary = new Map<string, number>()

/** `audio`: said for this recording; else as the meeting was last recorded (one made without audio stays without), else Settings → Meetings. */
function record(meta: Meeting, mic: string | undefined, audio: boolean | undefined, micMuted: boolean) {
  if (meta.room) micMuted = false
  quitting = false // recording again: whatever quit stopped is over
  const { id, title, lang } = meta
  const transcript = join(dirOf(id), 'transcript.md')
  const keep = canKeepAudio() && (audio ?? (meta.audioOff ? false : getPrefs().meetAudio !== false))
  if (canKeepAudio()) update(id, { audioOff: keep ? undefined : true })
  const proc = spawn(helper(), ['record', lang, ...(mic ? [mic] : []), ...(meta.room ? ['--room'] : micMuted ? ['--mic-muted'] : []), ...(keep ? ['--audio', join(dirOf(id), nextAudio(id))] : [])], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TG_WHISPER_MODEL: join(app.path('userData'), 'whisper', 'ggml-small-q5_1.bin') }, windowsHide: true })
  const shots = getPrefs().snapshots !== false && screenOk() ? watchScreens(id, meta.startedAt) : undefined
  cur = { id, proc, shots, startedAt: meta.startedAt, status: 'starting', mic, micMuted, room: !!meta.room, micSeq: 0, micAck: 0 } // 'installing' only once meetingd says it's downloading a model
  state({ id, status: 'starting' }) // now rather than on its first status: a calendar nudge hands its corner straight over
  let lines = 0
  let recording: { meeting_id: string; recording_id: string } | undefined
  let paused = false
  // Quiet: no one spoke and the call made no sound. 5 minutes warn (in the bar too), 10 count down 30 seconds and stop.
  // The call's window gone (a hang-up, or only another tab in its Chrome window) asks after a quiet minute, not at once.
  let heard = Date.now() // last time anyone spoke
  let sound = Date.now() // last time the call made a sound (its audio, not the mic: a fan or typing isn't the call)
  let loud = 0 // since when it has been making one
  let warned = false
  let asked = false // "Call ended?" comes once a recording
  const began = Date.now() // the event's end only counts for a recording begun before it (not one resumed later)
  const ending = (why: 'call' | 'quiet') => {
    if (!cur || cur.id !== id) return
    const until = Date.now() + 30_000
    cur.ending = setTimeout(() => (cur?.id === id && (cur.why = why), stopMeeting()), 30_000)
    send('meeting:ended', { id, until, why })
    quick.show(false) // the countdown is in the bar, wherever the user is
    const win = appWindow()
    if (!(win?.focused && win.visible) && getPrefs().notify !== false) {
      // a click long after, from Notification Center, isn't about whichever meeting records by then
      const mine = (f: () => void) => () => void (cur?.id === id && cur.ending && f())
      if (why === 'call') notify(t('Call ended'), t('"{title}" stops recording in 30 seconds. Click to stop now.', { title }), mine(stopMeeting))
      else notify(t('Stopping the recording'), t('No one spoke for 10 minutes, so "{title}" stops in 30 seconds. Click to keep it going.', { title }), mine(keepRecording))
    }
  }
  const quiet = setInterval(() => {
    if (cur?.id !== id || cur.status !== 'recording' || cur.ending) return
    const now = Date.now()
    const last = Math.max(heard, sound, cur.kept ?? 0)
    const idle = now - last
    const end = meta.event?.end
    if (warned && idle < 5 * 60_000) {
      warned = false
      send('meeting:quiet', { id })
    }
    if (!asked && ((cur.gone && idle >= 60_000) || (end && began < end && now - end >= 5 * 60_000 && idle >= 2 * 60_000))) {
      asked = true
      ending('call')
    } else if (idle >= 10 * 60_000) ending('quiet')
    else if (idle >= 5 * 60_000 && !warned) {
      warned = true
      send('meeting:quiet', { id, until: last + 10 * 60_000 })
      if (getPrefs().notify !== false) notify(t('No one is speaking'), t('"{title}" stops recording by itself after 10 quiet minutes. Click to see it.', { title }), () => quick.show())
    }
  }, 5000)
  createInterface({ input: proc.stdout! }).on('line', (l) => {
    let ev: any
    try {
      ev = JSON.parse(l)
    } catch {
      return log('meetingd', l)
    }
    if (cur?.proc !== proc) return
    if (ev.t === 'micMuted' && typeof ev.muted === 'boolean') {
      if (cur.status === 'stopping' || !Number.isInteger(ev.seq) || ev.seq < cur.micAck || ev.seq > cur.micSeq) return
      // Device events share the latest command number. Earlier confirmations can update
      // the meter, but only the matching command settles the pending toggle (even on failure).
      cur.micAck = ev.seq
      cur.micMuted = ev.muted
      if (cur.micIntent?.seq === ev.seq) cur.micIntent = undefined
      // Helper warnings and confirmations arrive in order. Only a backend denial can
      // already be newer than the successful open, until its forced mute is acknowledged.
      if (cur.micDeniedSeq !== undefined && ev.seq >= cur.micDeniedSeq) cur.micDeniedSeq = undefined
      if (!ev.muted && cur.micDeniedSeq === undefined && cur.micWarning) warning(cur, true, '')
      else state({ id, status: cur.status })
    } else if (ev.t === 'seg') {
      const who: 'me' | 'them' = ev.who === 'me' ? 'me' : 'them'
      if (String(ev.text ?? '').trim()) { // an empty partial isn't anyone speaking
        heard = Date.now()
        if (cur?.id === id && cur.ending) keepRecording() // someone spoke during the countdown: it isn't over
      }
      if (!ev.final) return send('meeting:segment', { id, who, text: String(ev.text), final: false })
      const line = ev.text ? transcriptLine(meta.room ? 'room' : who, Number(ev.began) - meta.startedAt, String(ev.text)) : '' // one mic for the whole room: nobody's Me
      if (line) {
        appendFileSync(transcript, line)
        lines++
      }
      send('meeting:segment', { id, who, text: line, final: true })
    } else if (ev.t === 'status' && (ev.s === 'installing' || ev.s === 'recording' || ev.s === 'paused')) {
      if (cur.status === 'stopping') return
      const was = cur.status
      if (events.active && ev.s === 'recording' && !recording) {
        recording = { meeting_id: events.opaque('mtg', id), recording_id: freshId('rec') }
        lastRecording.set(id, recording.recording_id)
        events.publish('meeting.started', recording, {})
      } else if (recording && ev.s !== 'installing' && paused !== (ev.s === 'paused')) {
        paused = ev.s === 'paused'
        events.publish(paused ? 'meeting.paused' : 'meeting.resumed', recording, {})
      }
      if (ev.s !== 'installing') heard = Date.now() // a pause doesn't count toward the quiet stop
      state({ id, status: ev.s })
      // once the speech model's banner is gone, so this one shows
      if (ev.s === 'recording' && was !== 'paused' && process.platform === 'darwin' && getPrefs().snapshots !== false && !screenOk()) warning(cur, false, t('Snapshots of shared screens need Screen Recording: allow Those guys in System Settings › Privacy & Security › Screen Recording, or turn them off in Settings.'))
      else if (ev.s === 'recording' && cur.micWarning) warning(cur, true, cur.micWarning)
    }
    else if (ev.t === 'level') {
      // ponytail: fixed floor for the call's audio; tune if a silent call reads above it. Two seconds of it, so a
      // notification's chime (this recording's own warning too) isn't the call
      if (Number(ev.them) > 0.02) {
        loud ||= Date.now()
        if (Date.now() - loud >= 2000) sound = Date.now()
      } else loud = 0
      send('meeting:level', { id, me: cur.micMuted || cur.status === 'paused' ? 0 : Number(ev.me) || 0, them: Number(ev.them) || 0 })
    }
    else if (ev.t === 'whisper' && cur?.id === id) {
      log('meetingd', `Whisper ${ev.s} ${ev.who ?? ''} ${ev.error ?? ''}`)
      cur.speechNotice = ev.s === 'downloading' ? t('Apple Speech stopped. Downloading Whisper (190 MB) for on-device transcription.')
        : ev.s === 'ready' ? t('Apple Speech stopped. Whisper is transcribing on this Mac in the selected language. Text appears after pauses.')
        : t('Apple Speech stopped and Whisper could not transcribe some or all of this meeting. Check your connection and try again.')
      state({ id, status: cur.status })
    }
    else if (ev.t === 'warn') {
      log('meetingd', String(ev.text))
      if (ev.source === 'mic' && cur.micDeniedSeq !== undefined) return
      warning(cur, ev.source === 'mic', String(ev.text))
    }
    else if (ev.t === 'lang' && ev.lang in MEETING_LANGS) {
      update(id, { lang: ev.lang })
      changed()
      if (ev.auto) warning(cur, false, t('This meeting sounds like {lang}, so it switched to transcribing in it.', { lang: MEETING_LANGS[ev.lang as MeetingLang] }), ev.lang)
    }
    else if (ev.t === 'audio' && AUDIO_FILE.test(ev.file) && cur?.id === id) {
      // its file is being written from `began` on; "off" closed it (audioLive already took it out of meeting.json)
      if (!ev.off && existsSync(dirOf(id))) update(id, { audio: [...(readMeta(id).audio ?? []).filter((a) => a.file !== ev.file), { file: ev.file, at: Math.round(Number(ev.began)) }] })
      cur.audio = ev.off ? undefined : ev.file
      state({ id, status: cur.status })
      changed()
    }
    else if (ev.t === 'error' && cur?.id === id) cur.error = String(ev.text)
  })
  proc.stderr!.on('data', (d) => log('meetingd', String(d).trim()))
  proc.on('error', (err) => log('meetingd', `spawn: ${err.message}`))
  proc.on('close', (code, signal) => {
    clearInterval(quiet)
    if (recording) {
      const failed = !signal && (!!code || !!cur?.error)
      events.publish('meeting.ended', { ...recording, status: failed ? 'failed' : 'stopped', ...(signal && { reason: 'signal' as const }) }, {})
      if (lines && code === 0 && !signal && !failed && existsSync(transcript)) events.publish('meeting.transcript_ready', recording, {})
      recording = undefined
    }
    if (cur?.id === id) {
      cur.shots?.stdin?.end()
      clearTimeout(cur.ending)
    } // the one running now: a pause ends it, resuming starts another
    const error = code ? (cur?.id === id && cur.error) || t('The recorder stopped unexpectedly (exit {code}).', { code }) : undefined
    const taped = cur?.id === id ? cur.audio : undefined // its audio file ends here
    const why = cur?.id === id ? cur.why : undefined
    if (cur?.id === id) cur = null
    if (existsSync(dirOf(id))) update(id, { endedAt: Date.now(), ...(taped && { audio: readMeta(id).audio?.map((a) => (a.file === taped ? { ...a, end: Date.now() } : a)) }) })
    state({ id, status: error ? 'error' : 'stopped', error, ...(!error && why && { why }) })
    changed()
    if (lines && !quitting) fireMeeting('meeting-transcript', dirOf(id)) // on quit the workflows already stopped
    // an in-person one gets its names first, so the summary's countdown is also the time to fix them (on quit: with the summary, next launch)
    if (lines && meta.room && !quitting && existsSync(dirOf(id))) void nameSpeakers(id).finally(() => autoSummary(id))
    else if (lines) autoSummary(id)
  })
  changed()
}

const screenOk = () => process.platform === 'darwin' && permissions.status('screen') === 'granted' // meetingd screens: Mac only

/** meetingd's `screens`: a picture of each new screen someone else shares in the call, while it records. */
function watchScreens(id: string, startedAt: number) {
  const p = spawn(helper(), ['screens', join(dirOf(id), 'snapshots'), String(startedAt), ...(getPrefs().snapshotWindows ?? [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  createInterface({ input: p.stdout! }).on('line', (l) => {
    try {
      const ev = JSON.parse(l)
      if (ev.t === 'shot' && SNAP.test(ev.file)) send('meeting:snapshot', { id, file: ev.file })
      else if ((ev.t === 'gone' || ev.t === 'back') && cur?.id === id) cur.gone = ev.t === 'gone'
      else if (ev.t === 'warn' || ev.t === 'error') log('meetingd', `screens: ${ev.text}`)
    } catch {
      log('meetingd', `screens: ${l}`)
    }
  })
  p.stderr!.on('data', (d) => log('meetingd', `screens: ${String(d).trim()}`))
  p.on('error', (err) => log('meetingd', `screens: ${err.message}`))
  return p
}

/** Ask the recorder to finish: it flushes what it was still hearing, then exits. */
export function stopMeeting() {
  const c = cur
  if (!c || c.status === 'stopping') return
  c.micIntent = undefined
  state({ id: c.id, status: 'stopping' })
  c.proc.stdin?.write('stop\n')
  setTimeout(() => c.proc.exitCode === null && c.proc.kill('SIGKILL'), 90_000).unref() // Windows transcribes what's still queued first
}

/** Keep going: answers "Call ended?" (not asked again this recording) or the quiet countdown, and counts as someone speaking. */
export function keepRecording() {
  if (!cur) return
  cur.kept = Date.now()
  send('meeting:quiet', { id: cur.id }) // the warning goes now, not at the next look
  if (!cur.ending) return
  clearTimeout(cur.ending)
  cur.ending = undefined
  send('meeting:ended', { id: cur.id })
}

/** Pause: nothing is transcribed and no shared screens are snapshotted until resumed (the quiet stop waits too). */
export function pauseMeeting(paused: boolean) {
  const c = cur
  if (!c || c.status !== (paused ? 'recording' : 'paused')) return
  c.proc.stdin?.write(paused ? 'pause\n' : 'resume\n')
  if (paused) {
    keepRecording() // pausing answers "Call ended" too
    c.shots?.stdin?.end()
    c.shots = undefined
  } else if (getPrefs().snapshots !== false && screenOk()) c.shots = watchScreens(c.id, c.startedAt)
}

/** Mid-meeting: the recorder carries on in the new language, no gap (meeting.json follows once it has switched). */
export function setMeetingLang(lang: MeetingLang) {
  if (cur && cur.status !== 'stopping') cur.proc.stdin?.write(`lang ${lang}\n`)
}

// The helper serializes commands and reports effective changes in stdout order.
// A mute or Stop must supersede an outstanding permission request immediately.
export async function setMeetingMicMuted(muted?: boolean) {
  const c = cur
  if (!c || c.room || c.status === 'stopping' || quitting) return
  if (c.status !== 'recording' && c.status !== 'paused') throw new Error('Wait for recording to start before changing microphone capture.')
  const intent: MicIntent = { muted: muted ?? !(c.micIntent?.muted ?? c.micMuted) }
  c.micIntent = intent
  if (!intent.muted) {
    c.permission ??= askMic().catch(() => false).finally(() => { c.permission = undefined })
    const granted = await c.permission
    if (cur !== c || intent !== c.micIntent) return
    if (quitting || !['recording', 'paused'].includes(cur.status)) {
      c.micIntent = undefined
      return
    }
    if (!granted) {
      intent.muted = true
      c.micDeniedSeq = c.micSeq + 1
      warning(c, true, micDenied)
    }
  }
  intent.seq = ++c.micSeq
  c.proc.stdin?.write(`micMuted ${intent.muted ? 1 : 0}\n`)
}

/** Mid-meeting: "me" comes from another mic (none: the system default) from now on. */
export function setMeetingMic(uid?: string) {
  if (!cur || cur.status === 'stopping') return
  cur.proc.stdin?.write(`mic ${uid || 'default'}\n`)
  cur.mic = uid || undefined
  state({ id: cur.id, status: cur.status })
}

/* ---------- a meeting's audio: kept to hear a line of the transcript, deleted after a while (Settings → Meetings) ---------- */

/** While recording: keep the audio from now on (a new file), or stop and throw away what this recording kept. */
export function audioLive(on: boolean) {
  const c = cur
  if (!c || !canKeepAudio() || (c.status !== 'recording' && c.status !== 'paused') || on === !!c.audio) return
  if (on) return (update(c.id, { audioOff: undefined }), void c.proc.stdin?.write(`audio ${join(dirOf(c.id), nextAudio(c.id))}\n`))
  const file = c.audio!
  c.proc.stdin?.write('audio off\n')
  c.audio = undefined
  const rest = (readMeta(c.id).audio ?? []).filter((a) => a.file !== file)
  update(c.id, { audio: rest.length ? rest : undefined, audioOff: true }) // none again, not "deleted"
  rmSync(join(dirOf(c.id), file), { force: true }) // the recorder still closes it; nothing is left of it
  state({ id: c.id, status: c.status })
  changed()
}

/** Its audio stays until deleted by hand, or goes with the others again. */
export function audioKeep(id: string, keep: boolean) {
  update(known(id), { audioKeep: keep || undefined })
  changed()
}

/** Its audio to the Trash; the transcript, notes and summary stay. */
export async function audioDelete(id: string) {
  if (cur?.id === known(id)) throw new Error(t('Stop the recording first.'))
  for (const a of readMeta(id).audio ?? []) if (existsSync(join(dirOf(id), a.file))) await desktop.trash(join(dirOf(id), a.file))
  update(id, { audio: [], audioKeep: undefined })
  changed()
}

/** On launch and a few times a day: audio older than Settings → Meetings allows is deleted for good (not the one being recorded, nor one marked to keep). */
export function sweepAudio() {
  const days = getPrefs().meetAudioDays ?? 7
  let any = false
  for (const m of listMeetings()) {
    const at = audioExpires(m, days)
    if (!at || at > Date.now() || cur?.id === m.id) continue
    for (const a of m.audio!) rmSync(join(dirOf(m.id), a.file), { force: true })
    update(m.id, { audio: [] })
    any = true
  }
  if (any) changed()
}

/* ---------- chats about a meeting: ordinary chats that work in its folder, outside any project ---------- */

export function meetingChat(id: string, model: ModelChoice, kind: 'live' | 'summary'): string {
  const m = readMeta(known(id))
  const had = m.chatIds[kind]
  if (had && getChat(had).meta) return had
  const chat = createChat('', model, kind === 'summary' ? 'auto' : 'acceptEdits', { title: `${kind === 'live' ? 'Ask' : 'Summary'} · ${m.title}`, cwd: dirOf(id), meetingId: id })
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

/** The summary's layouts: Auto (shaped by what was said), the built-in ones, and templates/<id>.md (frontmatter `name:`, the body its instructions; one named like a built-in replaces it). */
export function templates(): SummaryTemplate[] {
  const dir = join(meetingsDir(), 'templates')
  let files: string[] = []
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
  } catch {}
  const mine = files.map((f) => {
    const text = readFileSync(join(dir, f), 'utf8')
    const front = /^---\n([\s\S]*?)\n---\n?/.exec(text)
    const id = f.slice(0, -3)
    return { id, name: /^name:\s*(.+)$/m.exec(front?.[1] ?? '')?.[1].trim().replace(/^(["'])(.*)\1$/, '$2') || id, sections: [], instructions: text.slice(front?.[0].length ?? 0).trim() }
  })
  return [
    { id: 'auto', name: t('Auto'), sections: [], instructions: '' },
    { id: 'daily', name: t('Daily / standup'), sections: [t('Yesterday'), t('Today'), t('Blockers')], instructions: 'Per person: what they did, what they will do, what blocks them. Short bullets, no narrative.' },
    { id: '1on1', name: '1:1', sections: [t('Wins'), t('Concerns'), t('Feedback'), t('Growth'), t('Follow-ups')], instructions: "A 1:1: keep it about the person, their work and how they're doing; feedback both ways, said as it was meant." },
    { id: 'client', name: t('Client call'), sections: [t('Context'), t('Pain points'), t('Requirements'), t('Objections'), t('Next steps')], instructions: 'A call with a client: what they need and why, numbers and dates they gave, what they pushed back on, and what each side does next.' },
    { id: 'incident', name: t('Incident / postmortem'), sections: [t('Timeline'), t('Impact'), t('Root cause'), t('Actions')], instructions: 'An incident review: the timeline with times, who and what was affected and how much, the root cause (or what is still unknown), and blameless follow-up actions.' },
    { id: 'interview', name: t('Interview'), sections: [t('Background'), t('Signals'), t('Concerns'), t('Verdict')], instructions: "A job interview: the candidate's background, evidence for and against them on each thing assessed (with what they said), and the interviewer's verdict if given; no verdict of your own." },
  ].filter((b) => !mine.some((x) => x.id === b.id)).concat(mine)
}

const item = (i: ActionItem) => (i.question ? '(question) ' : '') + [i.text, i.owner, i.due].filter(Boolean).join(' · ')
/** A guest's name: their calendar name, else their email's local part (ana.souza@ → Ana Souza). */
const ymd = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
/** `earlier`: what was still open after the last related meeting, for the summary to say what this one finished. */
/** `notes`: the user typed some (notes.md), so the summary is them enhanced, Granola-style. */
/** `glossary`: names spelled right (labels, guests, recent titles), for the misheard ones; `words`: how long the transcript is, for how long the summary is. */
/** `tpl`: its sections and instructions, Auto when none; `focus`: what the user asked for just this time. */
const SUMMARY = (m: Meeting, o: { earlier?: { title: string; items: ActionItem[] }; notes?: boolean; glossary: string[]; words: number; tpl?: SummaryTemplate; focus?: string }, me = getPrefs().name || userName()) => {
  const { lang, untitled } = m, earlier = o.earlier, tpl = o.tpl
  const sections = tpl?.sections.length ? `in these sections, headed in ${MEETING_LANGS[lang]} and in this order, leaving out the ones with nothing: ${tpl.sections.join(', ')}` : ''
  const roster = m.room ? people(m) : [me, ...(m.event?.attendees.map(personName) ?? [])]
  return (untitled ? `This meeting has no name yet: make the first line of summary.md "# " and a short name for it (3 to 6 words, in ${MEETING_LANGS[lang]}), nothing else on that line. ` : '') +
  `Read meeting.json and transcript.md in this folder: a meeting transcribed on-device (meeting.json says who it's for when labeled), so expect some misheard words (fix them from context). ` +
  (o.glossary.length ? `Names and terms are spelled like this (fix misheard ones to match): ${o.glossary.join(', ')}. ` : '') +
  (m.room
    ? `It was in person, recorded through one microphone, so each line of transcript.md starts with who said it, worked out afterwards from the conversation (a name ending in ? is a guess), or **Room** when nobody could tell. ${me} is the user. In the room: ${roster.join(', ')}. `
    : `**Me** is the user, ${me}; **Them** the other participants. ${roster.length > 1 ? `Invited: ${roster.join(', ')}. ` : ''}`) +
  `Name people only from ${roster.length > 1 ? 'that list' : 'the user'} or as the transcript names them; when you can't tell who, leave the name out, never a placeholder like "unidentified" or "nome não identificado". ` +
  `The summary gets shared (Slack, email), so never write "Me", "Them" or "Room" in it: write ${me} for the user, and the others' names or "the team". Write summary.md in this folder, in ${MEETING_LANGS[lang]}, ` +
  `starting${untitled ? ' after the name' : ''} with a one or two sentence TL;DR, and as long as the meeting calls for: the transcript is about ${o.words} words, so a call of a few minutes gets a few lines and only a long meeting gets full sections. It's ` +
  (o.notes
    ? `${me}'s notes enhanced: notes.md has what they typed during the meeting, which is what mattered to them. Keep every line of it exactly as written, in its order, with its headings and bullets, and under each add what the transcript says about it (details, numbers, who said what). ` +
      `Then add what the notes missed${sections ? `, ${sections}` : ': decisions, action items (owner and due date when said) and open questions'}. `
    : sections ? `${sections}, plus action items (owner and due date when said). ` : `key points, decisions, action items (owner and due date when said) and open questions, leaving out the ones with nothing. `) +
  (tpl?.instructions ? `How to write it ("${tpl.name}"): ${tpl.instructions} ` : '') +
  (o.focus?.trim() ? `This time the user asks: ${o.focus.trim()} ` : '') +
  `If there's a snapshots folder, it has pictures of screens shared during the meeting, each named by when it was shown (hh-mm-ss, the transcript's clock): look at them and use what they show (slides, numbers, designs) where it helps. ` +
  `Match each to what was being discussed when it was shown, and put the ones that show it in summary.md on their own line right after that point, as ![a few words on what it shows](snapshots/hh-mm-ss.jpg); leave out ones that add nothing. ` +
  `Leave out what wasn't discussed. ` +
  (earlier?.items.length
    ? `These were still open after the last related meeting ("${earlier.title}"):\n${earlier.items.map((i) => `- ${item(i)}`).join('\n')}\n` +
      `If this meeting finished any of them, end summary.md with one line, starting with "From earlier:" in ${MEETING_LANGS[lang]}, saying which; no list, and nothing about the ones still open (they're in actions.json). `
    : '') +
  `Then write actions.json in this folder: {"open": [{"text": "…", "owner": "…", "due": "YYYY-MM-DD", "at": "hh:mm:ss"}]}, every action item still open after this meeting, ` +
  (earlier?.items.length ? `this meeting's and the earlier ones it didn't finish (one it didn't mention stays open, as written above), each earlier one with "earlier": true, ` : '') +
  `then every question still unanswered at its end, the same way with "question": true (owner: who's to answer it, when said; no due)${earlier?.items.length ? ', an earlier "(question)" one answered here left out' : ''}, ` +
  `in ${MEETING_LANGS[lang]}; if actions.json is already there, the items in it marked done or gone stay as they are. owner: who does it, named as above, left out when not said. due: the date said for it, worked out from the meeting's date (${new Date(m.startedAt).toLocaleDateString('en-US', { weekday: 'long' })} ${ymd(m.startedAt)}), left out when none was said. ` +
  `at: the transcript's time ([hh:mm:ss]) where it was agreed${earlier?.items.length ? ', left out for earlier ones' : ''}. Then reply with just the action items.`
}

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

/** A new name in meeting.json, the transcript's heading and its chats; the folder (its id) stays. */
function retitle(m: Meeting, name: string) {
  writeMeta({ ...m, title: name, untitled: undefined })
  writeFileSync(join(dirOf(m.id), 'transcript.md'), read(m.id, 'transcript.md').replace(/^# .*$/m, () => `# ${name}`)) // a $ in the name stays as typed
  if (m.chatIds.live) setTitle(m.chatIds.live, `Ask · ${name}`)
  if (m.chatIds.summary) setTitle(m.chatIds.summary, `Summary · ${name}`)
}
/** An untitled meeting takes the name its summary gave it. */
function nameIt(id: string) {
  const m = readMeta(id)
  const name = m.untitled && nameFrom(read(id, 'summary.md'))
  if (name) retitle(m, name)
}
export function renameMeeting(id: string, to: string) {
  const name = cleanTitle(to)
  if (!name) return
  retitle(readMeta(known(id)), name)
  changed()
}

/** `template`: summarized with that one from now on; `focus`: an instruction for just this run; `after`: once it's over, with why when summary.md wasn't written. */
export function summarize(id: string, model: ModelChoice, template?: string, focus?: string, after?: (error?: string) => void): string {
  clearTimeout(autoTimers.get(id)) // asked for by hand: the automatic one is moot
  const chatId = meetingChat(id, model, 'summary')
  update(id, { ...(template ? { template } : {}), auto: after ? { running: true } : undefined })
  setMode(chatId, 'auto') // writing summary.md must not stop on a prompt, also in chats made before this
  const file = join(dirOf(id), 'summary.md')
  const before = mtime(file)
  const recording_id = lastRecording.get(id)
  const m0 = readMeta(id)
  const write = () => {
  const m = readMeta(id)
  if (m.edited && existsSync(file)) copyFileSync(file, join(dirOf(id), 'summary.edited.md')) // the user's version, not lost to the rewrite
  const prev = previous(summarized().filter((x) => x.id !== id), about(m.event, m.label), m.startedAt)
  const all = listMeetings()
  const glossary = [...new Set([...all.flatMap((x) => x.label ?? []), ...all.slice(0, 30).flatMap((x) => [...(x.untitled ? [] : [x.title]), ...(x.event?.attendees.map(personName) ?? [])])])].slice(0, 80)
  const words = withoutSnapshots(read(id, 'transcript.md')).split(/\s+/).length
  let failed = ''
  void sendMessage(chatId, SUMMARY(m, { earlier: prev && { title: prev.title, items: openItems(prev.id).items }, notes: !!read(id, 'notes.md').trim(), glossary, words, tpl: templates().find((x) => x.id === m.template), focus }))
    .catch((err) => {
      failed = err?.message ?? String(err)
      log('meetings', `summarize ${id}: ${err?.stack ?? err}`)
    })
    .finally(() => {
      const written = mtime(file)
      if (written <= before) return after?.(failed || t('The agent stopped without writing the summary.'))
      if (events.active && reportedSummary.get(id) !== written && read(id, 'summary.md').trim()) {
        reportedSummary.set(id, written)
        events.publish('meeting.summary_ready', { meeting_id: events.opaque('mtg', id), ...(recording_id && { recording_id }) }, {})
      }
      update(id, { edited: undefined, auto: undefined })
      nameIt(id) // before the workflows run, so they see the name
      changed()
      fireMeeting('meeting-summary', dirOf(id))
      after?.()
    })
  }
  if (m0.room && m0.named !== 'done') void nameSpeakers(id, model).then(() => existsSync(dirOf(id)) && write()) // an in-person one's names go on first: the summary reads them
  else write()
  return chatId
}

/* ---------- in person: one microphone hears everyone, so who said what is worked out afterwards, from what was said ---------- */

/** The user first, then the others in the room: the only names a line can get. */
const people = (m: Meeting) => [getPrefs().name || userName(), ...(m.room ?? [])]
const NAMES = (m: Meeting, who = people(m)) =>
  `This meeting was in person, recorded through one microphone: every line of transcript.md in this folder starts **Room** [hh:mm:ss], whoever said it. In the room: ${who[0]} (the user)${who.length > 1 ? `, ${who.slice(1).join(', ')}` : ''}. ` +
  `Read it and work out who said each line from the conversation itself: who is asked by name and who answers, who takes on what, who speaks for which work. If notes.md is there, the user typed it during the meeting: what it says they do or decided is theirs. ` +
  `A line only gets a name there's a reason for; one with no clue is left out. Then write speakers.json in this folder: {"lines": [{"at": "hh:mm:ss", "who": "…", "sure": true, "why": "…"}]}: at, the line's time as written; who, a name exactly as listed above; ` +
  `sure, false when it's a guess (then "or": the other name it could be, if it's one of two); why, the reason in a few words, in ${MEETING_LANGS[m.lang]}. Don't change transcript.md or any other file. Reply with one line: how many lines you named out of how many.`

const naming = new Map<string, Promise<void>>()
/** An agent (the summary's chat, on `model`, else the one summaries use) reads an in-person meeting's transcript and its speakers.json names go on the lines; nothing without an agent, or for a call. */
export function nameSpeakers(id: string, model: ModelChoice | null = summaryModel()): Promise<void> {
  const m = readMeta(known(id))
  if (!m.room || !model) return Promise.resolve()
  const going = naming.get(id)
  if (going) return going
  const chatId = meetingChat(id, model, 'summary')
  setMode(chatId, 'auto') // writing speakers.json must not stop on a prompt
  update(id, { named: 'running' })
  changed()
  const file = join(dirOf(id), 'speakers.json')
  const before = mtime(file)
  const p = sendMessage(chatId, NAMES(m))
    .catch((err) => log('meetings', `names ${id}: ${err?.stack ?? err}`))
    .then(() => {
      naming.delete(id)
      if (!existsSync(dirOf(id))) return
      const wrote = mtime(file) > before
      if (wrote) applySpeakers(id)
      update(id, { named: wrote ? 'done' : undefined })
      changed()
    })
  naming.set(id, p)
  return p
}

const ROOM_LINE = /^\*\*Room\*\* \[([\d:]+)\]/gm
/** speakers.json's names onto the **Room** lines, by their time: only people in the room, a guess with a ?. */
function applySpeakers(id: string) {
  const who = people(readMeta(id))
  const by = new Map<string, string>()
  try {
    for (const x of JSON.parse(read(id, 'speakers.json')).lines) {
      const name = who.find((p) => fold(p) === fold(String(x?.who ?? '').trim()))
      if (name && typeof x.at === 'string') by.set(x.at, name + (x.sure === false || x.or ? '?' : ''))
    }
  } catch {} // not the JSON asked for: the lines stay Room
  // ponytail: two lines in the same second get the same name; number the lines if that ever bites
  save(id, 'transcript.md', read(id, 'transcript.md').replace(ROOM_LINE, (l, at: string) => (by.has(at) ? `**${by.get(at)}** [${at}]` : l)))
}

/** An in-person meeting's people, and why the agent named the lines it did (speakers.json), by their clock. */
function speakers(id: string) {
  const m = readMeta(known(id))
  if (!m.room) return undefined
  const why: Record<string, { why?: string; or?: string }> = {}
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined)
  try {
    for (const x of JSON.parse(read(id, 'speakers.json')).lines) if (s(x?.at)) why[s(x.at)!] = { why: s(x.why), or: people(m).find((p) => fold(p) === fold(s(x.or) ?? '')) }
  } catch {}
  return { people: people(m), why }
}

/** The user says who said the line(s) at `at`: one of the room's people, sure now; anything else is nobody in particular. */
export function setSpeaker(id: string, at: string, name: string) {
  const m = readMeta(known(id))
  if (!m.room || !/^\d\d:\d\d:\d\d$/.test(at)) return
  const who = people(m).includes(name) ? name : 'Room'
  save(id, 'transcript.md', read(id, 'transcript.md').split('\n').map((l) => (TRANSCRIPT_LINE.exec(l)?.[2] === at ? l.replace(/^\*\*[^*]+\*\*/, () => `**${who}**`) : l)).join('\n'))
}

/** Its summary went into its calendar event's description just now. */
export function markOnEvent(id: string) {
  update(known(id), { onEvent: Date.now() })
  changed()
}

export function setLabel(id: string, label: string) {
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

const SHORTER = 'You shorten a meeting summary before it is posted to a Slack thread. Keep what was decided and every action item with its owner and date; drop the discussion, the detail and any image. ' +
  'At most a third of its length, in markdown with the same headings where they still have something under them, in the summary\'s own language. Reply with the shortened summary and nothing else.'
/** What of a summary goes to Slack: all of it, a shorter one the cheapest model writes, or only its action items (heading and bullets as written). */
async function slackText(summary: string, what?: string): Promise<string> {
  if (what === 'actions') {
    const lines = summary.split('\n')
    const at = actionLines(lines)
    if (!at.length) throw new Error(t('This summary has no action items.'))
    return [lines.findLast((l, i) => i < at[0] && /^#{1,6}\s/.test(l)), ...at.map((i) => lines[i])].join('\n')
  }
  if (what !== 'short') return summary
  const short = (await cheapOnce(SHORTER, withoutSnapshots(summary))).trim()
  if (!short) throw new Error(t('Couldn’t shorten it: no agent account to write it with.'))
  return short
}

/** The meeting on Slack: its card (kept as card.png) as the message, the summary (or `what` of it) in the thread, without the screens in `skip`. Only when asked. */
export async function toSlack(id: string, channel: string, name: string, what?: string, skip?: string[], file?: boolean) {
  const { meta, summary: whole } = getMeeting(id)
  if (!whole.trim()) throw new Error(t('Summarize it first: the summary is what goes in the Slack thread.'))
  const text = await slackText(whole, what)
  const summary = skip?.length ? withoutSnapshots(text, skip) : text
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
  if (!file) return { link: r.link, image: r.image }
  // the meeting itself, for whoever has the app: the last reply, so the thread reads the same without it
  const f = exportMeeting(id)
  const sent = await threadFile(r.channel, r.ts, f.name, Buffer.from(f.text), meta.title, meta.lang === 'pt-BR' ? 'Resumo e transcrição: arraste este arquivo para Meetings no Those guys para importar.' : 'Summary and transcript: drop this file into Meetings in Those guys to import it.')
    .then(() => true, (err) => (log('slack', `meeting file: ${err}`), false))
  return { link: r.link, image: r.image, file: sent }
}

/* ---------- sharing: a meeting as one Markdown file (shared/meetingFile.ts), and one of those taken in ---------- */

/** The meeting as a file to hand over: its summary (with your notes under it when asked) and its transcript, your lines under your name. */
export function exportMeeting(id: string, notes?: boolean): { name: string; text: string } {
  const { meta, summary, transcript, notes: mine } = getMeeting(id)
  if (!summary.trim() && !transcript.split('\n').some((l) => TRANSCRIPT_LINE.test(l.trim()))) throw new Error(t('Nothing to share yet: this meeting has no summary or transcript.'))
  const by = getPrefs().name || userName()
  const more = notes && mine.trim() ? `\n\n## ${meta.lang === 'pt-BR' ? 'Notas de' : 'Notes from'} ${by}\n\n${mine.trim()}` : ''
  return { name: `${slug(meta.title, 'meeting')}.md`, text: meetingFile({ id: meta.from?.id ?? meta.id, title: meta.title, start: meta.startedAt, end: meta.endedAt, lang: meta.lang, by, summary: summary + more, transcript }) }
}

const shared = (text: string) => {
  const f = text.length <= 5_000_000 ? parseMeetingFile(text) : null
  if (!f) throw new Error(t('That isn’t a meeting shared from Those guys.'))
  return f
}
/** The one imported from the same person's same meeting before. */
const importedBefore = (f: { id: string; by: string }) => listMeetings().find((m) => m.from?.id === f.id && m.from.name === f.by)

/** What a shared file would bring in (the calendar events it could be are added by the caller, which knows the calendar). */
export function importInfo(text: string): Omit<MeetingImport, 'events' | 'best'> {
  const f = shared(text)
  return { title: f.title, by: f.by, startedAt: f.start, endedAt: f.end, lines: f.transcript ? f.transcript.split('\n\n').length : 0, summary: !!f.summary, dup: importedBefore(f)?.id }
}

/** A shared file as a meeting here: its transcript and summary, on the calendar event picked for it. One imported before is replaced, keeping what was done to it here (label, notes, chats). */
export function importMeeting(text: string, event?: CalEvent): Meeting {
  const f = shared(text)
  const from = { name: f.by, id: f.id, at: Date.now() }
  const had = importedBefore(f)
  if (had && cur?.id === had.id) throw new Error(t('Stop the recording first.'))
  const made = had ?? create(f.title, f.lang, new Date(f.start), event?.label, event)
  const meta: Meeting = { ...made, endedAt: f.end ?? f.start, from, ...(had && { title: f.title, untitled: undefined }), ...(had && event && { event: { ...event, label: undefined }, label: had.label ?? cleanLabel(event.label) }) }
  writeMeta(meta)
  save(meta.id, 'transcript.md', heading(meta) + (f.transcript ? f.transcript + '\n\n' : ''))
  const summary = f.summary ? `# ${meta.title}\n\n${f.summary}\n` : ''
  if (!had) summary && save(meta.id, 'summary.md', summary)
  else if (!summary) for (const gone of ['summary.md', 'actions.json']) rmSync(join(dirOf(meta.id), gone), { force: true }) // the file has none now: the old one isn't this transcript's
  else if (read(meta.id, 'summary.md') !== summary) {
    saveSummary(meta.id, summary) // like an edit: the items still there keep what was ticked and dismissed here
    update(meta.id, { edited: had.edited })
  }
  changed()
  return meta
}

/* ---------- a stretch of the audio, cut out to keep or send ---------- */

const run = (cmd: string, args: string[]) => new Promise<void>((ok, no) => execFile(cmd, args, { timeout: 120_000 }, (err, _o, stderr) => (err ? no(new Error(t('Couldn’t cut the audio: {error}', { error: String(stderr || err.message).trim().slice(0, 200) }))) : ok())))

/** WAV files of the same format joined: the first one's header, every one's samples. */
export function joinWav(files: Buffer[]): Buffer {
  const data = (b: Buffer) => {
    for (let i = 12; i + 8 <= b.length; i += 8 + b.readUInt32LE(i + 4) + (b.readUInt32LE(i + 4) & 1)) if (b.toString('ascii', i, i + 4) === 'data') return { at: i, pcm: b.subarray(i + 8, i + 8 + b.readUInt32LE(i + 4)) }
    throw new Error('no data in the WAV')
  }
  const first = data(files[0])
  const pcm = Buffer.concat(files.map((f) => data(f).pcm))
  const head = Buffer.from(files[0].subarray(0, first.at + 8))
  head.writeUInt32LE(pcm.length, first.at + 4)
  head.writeUInt32LE(head.length - 8 + pcm.length, 4)
  return Buffer.concat([head, pcm])
}

/**
 * Stretches of one of its audio files (`cuts`: from, to, from, to… seconds) as one m4a, in that order: avconvert and afconvert, the Mac's own (the audio is only kept there).
 * One is cut as it is; several are cut, turned to WAV, joined, and made m4a again.
 */
export async function audioClip(id: string, file: string, cuts: number[]): Promise<Buffer> {
  const src = AUDIO_FILE.test(file) && readMeta(known(id)).audio?.some((a) => a.file === file) ? join(dirOf(id), file) : ''
  if (!src || !existsSync(src)) throw new Error(t('The audio file is gone.'))
  const pairs = Array.from({ length: cuts.length >> 1 }, (_, i) => [cuts[2 * i], cuts[2 * i + 1]] as const)
  if (!pairs.length || cuts.length % 2 || pairs.some(([from, to]) => !(from >= 0 && to > from))) throw new Error(t('Pick where the section starts and ends.'))
  const tmp = join(tmpdir(), `tg-clip-${process.pid}-${Date.now()}`)
  mkdirSync(tmp, { recursive: true })
  try {
    for (const [i, [from, to]] of pairs.entries()) await run('/usr/bin/avconvert', ['--source', src, '--output', join(tmp, `${i}.m4a`), '--preset', 'PresetAppleM4A', '--start', String(from), '--duration', String(to - from), '--replace'])
    if (pairs.length === 1) return readFileSync(join(tmp, '0.m4a'))
    for (const i of pairs.keys()) await run('/usr/bin/afconvert', [join(tmp, `${i}.m4a`), '-o', join(tmp, `${i}.wav`), '-f', 'WAVE', '-d', 'LEI16'])
    writeFileSync(join(tmp, 'all.wav'), joinWav([...pairs.keys()].map((i) => readFileSync(join(tmp, `${i}.wav`)))))
    await run('/usr/bin/afconvert', [join(tmp, 'all.wav'), '-o', join(tmp, 'all.m4a'), '-f', 'm4af', '-d', 'aac'])
    return readFileSync(join(tmp, 'all.m4a'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Those stretches on Slack: a message naming the meeting and the stretches, the audio in its thread. */
export async function audioToSlack(id: string, file: string, cuts: number[], channel: string) {
  const meta = readMeta(known(id))
  const part = meta.audio?.find((a) => a.file === file)
  const clock = (s: number) => meetingClock((part?.at ?? meta.startedAt) - meta.startedAt + s * 1000).replace(/^00:/, '')
  const span = cuts.flatMap((s, i) => (i % 2 ? [] : [`${clock(s)} – ${clock(cuts[i + 1])}`])).join(', ')
  const by = `@${getPrefs().name || userName()} ${meta.lang === 'pt-BR' ? 'compartilhou um trecho do áudio' : 'shared a stretch of the audio'}`
  await postFile(channel, `**${meta.title}** · ${span}\n${by}`, `${slug(meta.title, 'meeting')}-${clock(cuts[0]).replace(/:/g, '.')}.m4a`, await audioClip(id, file, cuts), `${meta.title} · ${span}`)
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

/** Around the first word found, so long lines show where it is. */
function around(text: string, words: string[]) {
  const at = Math.min(...words.map((w) => fold(text).indexOf(w)).filter((i) => i >= 0))
  const from = at > 40 ? text.lastIndexOf(' ', at - 20) + 1 : 0 // the sidebar shows two lines
  return (from ? '…' : '') + text.slice(from, from + 160) + (text.length > from + 160 ? '…' : '')
}

// ponytail: reads every meeting's files per search, fine for hundreds; an index when it gets slow
const bare = (l: string) => l.replace(/^\s*(?:#+|[-*]|\d+[.)])\s*/, '').replace(/\*\*/g, '').trim()
/** Meetings that have every word (in their name, label, guests, summary, notes or transcript), newest first, each with its best line. */
export function searchMeetings(q: string): MeetingHit[] {
  const words = fold(q).split(/\s+/).filter(Boolean)
  if (!words.length) return []
  return listMeetings().flatMap((m) => {
    const name = fold([m.title, m.label, ...(m.event?.attendees.flatMap((a) => [a.name, a.email]) ?? [])].join(' '))
    const lines: Omit<MeetingHit, 'id' | 'n'>[] = [
      ...withoutSnapshots(read(m.id, 'summary.md')).split('\n').map(bare).filter(Boolean).map((text) => ({ where: 'summary' as const, text })),
      ...read(m.id, 'notes.md').split('\n').map(bare).filter(Boolean).map((text) => ({ where: 'notes' as const, text })),
      ...read(m.id, 'transcript.md').split('\n').flatMap((l) => {
        const x = TRANSCRIPT_LINE.exec(l)
        return x ? [{ where: 'transcript' as const, text: x[3], at: x[2] }] : []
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

/** actions.json's items as written, each with its place in the file, less the ones the user deleted (`gone`); null when there's none. */
export function storedItems(id: string): StoredItem[] | null {
  try {
    const open = JSON.parse(read(id, 'actions.json')).open
    if (!Array.isArray(open)) return null
    const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
    return open.flatMap((x, i) => (s(x?.text) && x.gone !== true ? [{ text: s(x.text)!, owner: s(x.owner), due: s(x.due), at: s(x.at), ...(x.earlier === true && { earlier: true }), ...(x.question === true && { question: true }), ...(x.done === true && { done: true, doneAt: typeof x.doneAt === 'number' ? x.doneAt : undefined }), i }] : []))
  } catch {
    return null
  }
}
/** What was still open after a meeting: its actions.json less the ones ticked, else its summary's action items (`known` false: some may be done). */
export function openItems(id: string): { items: ActionItem[]; known: boolean } {
  const all = storedItems(id)
  return all ? { items: all.filter((x) => !x.done).map(({ i: _, ...x }) => x), known: true } : { items: actionItems(read(id, 'summary.md')), known: false }
}
/** Ticks (or unticks) a meeting's actions.json items that `pick` picks (made from its summary's bullets when it has none), or with `key` 'gone' deletes (or brings back) them; the text of the first, if any. */
function tick(id: string, pick: (x: any, i: number) => boolean, done: boolean, key: 'done' | 'gone' = 'done'): string | undefined {
  const raw = read(id, 'actions.json')
  const j = raw ? JSON.parse(raw) : { open: actionItems(read(id, 'summary.md')) }
  const hit = (Array.isArray(j.open) ? j.open : []).filter((x: any, i: number) => x && typeof x === 'object' && typeof x.text === 'string' && pick(x, i))
  if (!hit.length) return
  for (const x of hit) {
    if (done) Object.assign(x, key === 'done' ? { done: true, doneAt: Date.now() } : { gone: true })
    else {
      delete x[key]
      if (key === 'done') delete x.doneAt
    }
  }
  save(id, 'actions.json', JSON.stringify(j, null, 2) + '\n')
  return hit[0].text
}
/** Ticks (or unticks) actions.json's `i`th item, and the same item in the later related meetings that carried it on (Home shows the latest copy). */
export function setDone(id: string, i: number, done: boolean, key: 'done' | 'gone' = 'done') {
  const text = tick(known(id), (_, n) => n === i, done, key)
  if (text === undefined) return
  const same = (x: { text: string }) => fold(x.text.trim()) === fold(text.trim())
  const list = summarized().sort((a, b) => a.startedAt - b.startedAt)
  const chain = new Set([id]), from = readMeta(id).startedAt
  for (const m of list) if (m.startedAt > from && chain.has(previous(list, about(m.event, m.label), m.startedAt)?.id ?? '') && tick(m.id, same, done, key) !== undefined) chain.add(m.id)
  changed()
}
/** Deletes (or brings back) actions.json's `i`th item, here and where later meetings carried it on: kept in the file as `gone`, so the places ticks point at don't move. */
export const setGone = (id: string, i: number, gone: boolean) => setDone(id, i, gone, 'gone')
/** "Bruno Lima", "Bruno" or "Ana, Bruno" is the user's (`me`: their names, folded). */
const isMine = (owner: string | undefined, me: string[]) => !!owner && fold(owner).split(/\s*(?:[,;/&+]|\be\b|\band\b)\s*/).some((p) => me.some((n) => p === n || p === n.split(' ')[0]))
/** Every item still open, for Meetings' home (and Tasks, with those ticked since `doneSince`): each meeting's actions.json, except a meeting whose items a later related one's summary carried on. */
export function openActions(doneSince?: number): OpenItem[] {
  const list = summarized()
  const has = new Map(list.map((m) => [m.id, storedItems(m.id)]))
  // ponytail: previous() again for every meeting, O(n²); keep the carried-on id in meeting.json if hundreds get slow
  const carried = new Set(list.flatMap((m) => (has.get(m.id) ? (previous(list, about(m.event, m.label), m.startedAt)?.id ?? []) : [])))
  const me = [getPrefs().name, userName()].flatMap((n) => (n?.trim() ? [fold(n.trim())] : [])) // what the app calls you, or your Mac's name
  return list.flatMap((m) => (carried.has(m.id) ? [] : (has.get(m.id) ?? []).filter((x) => !x.done || (!!doneSince && (x.doneAt ?? 0) > doneSince)).map((x) => ({ ...x, id: m.id, mine: isMine(x.owner, me) }))))
}

/** For a calendar event about to start: the last related meeting and what was still open after it; null when nothing is. */
export function brief(ev: CalEvent): MeetingBrief | null {
  const m = previous(summarized(), about(ev), ev.start)
  const open = m && openItems(m.id)
  return m && open?.items.length ? { id: m.id, title: m.title, startedAt: m.startedAt, ...open } : null
}


/* ---------- "Meeting started?": the mic went live while nothing is being recorded ---------- */

let watcher: ChildProcess | null = null
let restarts = 0
let lastPrompt = 0

export function watchMic() {
  if (process.platform !== 'darwin' || !hasHelper()) return
  const p = (watcher = spawn(helper(), ['watch'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }))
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
  // ponytail: any other app using the mic (macOS dictation, Siri) prompts too; match the Chrome tab only if that gets noisy
  if (cur || dictating() || Date.now() - lastPrompt < 5 * 60_000 || getPrefs().notify === false) return
  lastPrompt = Date.now()
  const title = await chromeMeeting()
  if (cur) return
  notify(t('Meeting started?'), title ? t('Click to record "{title}" with a live transcript.', { title }) : t('Click to record it with a live transcript.'), () => showApp() && send('meetings:prompt', { title }))
}

let quitting = false

/* ---------- summarized on its own once the recording stops (Settings → Meetings), in meeting.json's `auto` so a quit doesn't lose it ---------- */

const autoTimers = new Map<string, NodeJS.Timeout>()
/** Its automatic summary is over (written, failed, skipped): a meeting.json that says it waits again (sync brought an older one back) starts no agent here. */
const autoOver = (id: string) => saveLocal('autoSummaries.json', load<string[]>('autoSummaries.json', []).filter((x) => x !== id))

/** The recording `id` just stopped: left out, or summarized after the delay (on the next launch, when the app is quitting). */
function autoSummary(id: string) {
  const p = getPrefs()
  if (!p.autoSummary || !existsSync(dirOf(id))) return
  const m = readMeta(id)
  const skipped = m.label && p.summarySkip?.includes(m.label) ? 'label' : (m.endedAt ?? Date.now()) - m.startedAt < (p.summaryMin ?? 2) * 60_000 ? 'short' : undefined
  const at = Date.now() + (quitting ? 0 : (p.summaryDelay ?? 30) * 1000)
  update(id, { auto: skipped ? { skipped } : { at } })
  if (!skipped) saveLocal('autoSummaries.json', [...new Set([...load<string[]>('autoSummaries.json', []), id])].slice(-50))
  changed()
  if (!skipped && !quitting) autoTimers.set(id, setTimeout(() => runAuto(id), at - Date.now()))
}

/** The one saved in Settings, else the first account's default (it was removed, or none was picked). */
function summaryModel(): ModelChoice | null {
  const k = getPrefs().summaryModel
  const all = accountsWithModels()
  if (k && all.some((a) => a.account.id === k.accountId)) return k
  const model = all[0]?.models.find((x) => x.id === all[0].default) ?? all[0]?.models[0]
  return model ? { accountId: all[0].account.id, model: model.id, effort: model.efforts.includes('high') ? 'high' : (model.efforts[0] ?? 'medium') } : null
}

/** Its wait is over (or "Summarize now"): the summary is written, and a notification says how it went. */
export function runAuto(id: string) {
  clearTimeout(autoTimers.get(id))
  autoTimers.delete(id)
  if (!existsSync(dirOf(id)) || !readMeta(id).auto?.at) return // deleted, skipped, or summarized by hand meanwhile
  const model = summaryModel()
  const open = () => showApp() && send('meetings:open', { id })
  const failed = (error: string) => {
    autoOver(id)
    if (existsSync(dirOf(id))) update(id, { auto: { error } })
    changed()
    notify(t('No summary for {title}', { title: readMeta(id).title }), error, open)
  }
  if (!model) return failed(t('No agent to write it: add an account first.'))
  summarize(id, model, undefined, undefined, (error) => {
    if (error) return failed(error)
    autoOver(id)
    const m = readMeta(id)
    const n = actionItems(read(id, 'summary.md')).length
    notify(t('Summary ready · {title}', { title: m.title }), n ? t('{n} action items. Click to open.', { n }) : t('Click to open.'), open)
  })
  changed()
}

/** "Skip": this one stays unsummarized until asked. */
export function skipAuto(id: string) {
  clearTimeout(autoTimers.get(id))
  autoTimers.delete(id)
  update(known(id), { auto: undefined })
  autoOver(id)
  changed()
}

/** On launch: the ones a quit (or crash) left waiting run now. */
export function resumeAutos() {
  for (const m of listMeetings()) if (m.named === 'running') update(m.id, { named: undefined }) // cut off by a quit: asked again with the summary
  // only this computer's own: a synced meeting.json that says so doesn't start an agent here
  const mine = new Set(load<string[]>('autoSummaries.json', []))
  for (const m of listMeetings()) if (mine.has(m.id) && (m.auto?.at || m.auto?.running)) {
    if (m.auto.running) update(m.id, { auto: { at: Date.now() } }) // it was cut off midway
    runAuto(m.id)
  }
}
/** On quit: the recording ends where it is, once meetingd flushed what it was still hearing (its close handler keeps it and sets a later endedAt), and the mic watcher goes. */
export function stopAll(): Promise<void> {
  const c = cur
  let done = Promise.resolve()
  quitting = true
  if (c) {
    update(c.id, { endedAt: Date.now() }) // kept if meetingd never closes, or the shell went first
    c.shots?.kill()
    done = new Promise((r) => {
      c.proc.once('close', () => r())
      setTimeout(r, 10_000) // ponytail: a stuck recorder doesn't hold the quit up longer
    })
    c.proc.kill('SIGTERM')
  }
  const w = watcher
  watcher = null
  w?.kill()
  return done
}
