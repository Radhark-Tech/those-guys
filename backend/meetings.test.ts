import { events } from './events'
import type { PublicEvent } from '../shared/events'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ home: '', ask: vi.fn(async () => true), procs: [] as any[], sent: [] as [string, any][], fired: [] as [string, string][], created: [] as any[], messages: [] as string[], titles: [] as [string, string][], firedAs: [] as string[], onSend: null as null | (() => void), screen: 'denied', prefs: {} as Record<string, any> }))
// macOS 26 (Darwin 25) is what recording needs: CI's runner is older
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), release: () => '25.0.0' }))
vi.mock('../sidecar/host', () => ({
  app: { packaged: false, resources: '', path: (name: string) => name === 'userData' ? fake.home : name }, desktop: { trash: vi.fn() }, notify: () => {}, Window: { all: () => [] },
  permissions: { ask: fake.ask, status: () => fake.screen }, // Screen Recording: not allowed unless a test says so
  image: { jpeg: async (b: Buffer) => Buffer.concat([Buffer.from('jpg:'), b]) },
}))
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>()
  return { ...fs, existsSync: (p: string) => p.endsWith('meetingd/meetingd') || fs.existsSync(p) } // the helper "is built"
})
Object.defineProperty(process, 'platform', { value: 'darwin' }) // and this is a Mac, also on CI's Linux
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: vi.fn(() => {
    const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { write: vi.fn(), end: vi.fn() }, kill: vi.fn(), exitCode: null })
    fake.procs.push(p)
    return p
  }),
}))
vi.mock('./chats', () => ({
  send: (ch: string, payload: unknown) => void fake.sent.push([ch, payload]),
  getChat: (id: string) => ({ meta: fake.created.find((c) => c.id === id) }),
  markDone: vi.fn(),
  setMode: (id: string, mode: string) => void (fake.created.find((c) => c.id === id).mode = mode),
  showApp: () => true,
  appWindow: () => null,
  sendTo: (_to: string, ch: string, payload: unknown) => void fake.sent.push([ch, payload]),
  setTitle: (id: string, title: string) => void fake.titles.push([id, title]),
  createChat: (projectId: string, model: unknown, mode: string, extra: any) => {
    const meta = { id: `c${fake.created.length}`, projectId, model, mode, ...extra }
    fake.created.push(meta)
    return meta
  },
  sendMessage: async (_id: string, text: string) => {
    fake.messages.push(text)
    fake.onSend?.()
  },
}))
vi.mock('./workflows', () => ({
  home: () => join(fake.home, 'those-guys'),
  slug: (s: string, f: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || f,
  fireMeeting: async (e: string, dir: string) => {
    fake.fired.push([e, dir])
    fake.firedAs.push(JSON.parse(readFileSync(join(dir, 'meeting.json'), 'utf8')).title) // the name workflows see
  },
}))
vi.mock('./look', () => ({ getPrefs: () => fake.prefs }))
const local = vi.hoisted(() => ({ files: {} as Record<string, unknown> }))
vi.mock('./store', async (orig) => ({ ...(await orig<typeof import('./store')>()), load: (n: string, d: unknown) => local.files[n] ?? d, save: (n: string, d: unknown) => void (local.files[n] = d) }))
vi.mock('./accounts', () => ({ accountsWithModels: () => [{ account: { id: 'a1' }, models: [{ id: 'm', efforts: ['low', 'high'] }], default: 'm' }] }))
vi.mock('./quick', () => ({ meetingOn: vi.fn(), meetingOff: vi.fn(), show: vi.fn() }))
vi.mock('./log', () => ({ log: () => {} }))
import { audioDelete, audioKeep, audioLive, sweepAudio, exportMeeting, importInfo, importMeeting, writeIndex, joinWav } from './meetings'
import { appendWithMic, setSpeaker, resumeAutos, skipAuto, askChat, keepRecording, stopAll, brief, getMeeting, listMeetings, meetingChat, nameFrom, openActions, openItems, pauseMeeting, saveSummary, setDone, setGone, storedItems, prepMeeting, prepped, previous, renameMeeting, saveNotes, searchMeetings, setLabel, setMeetingMic, setMeetingMicMuted, withMeetingMic, snapshotPath, resumeMeeting, startMeeting, stopMeeting, summarize, current, templates } from './meetings'
import { ARGS, badArgs } from '../shared/api'
import { actionItems, transcriptLine } from '../shared/types'
import { spawn } from 'node:child_process'

const model = { accountId: 'a1', model: 'm', effort: 'high' }
const say = (p: any, ev: object) => p.stdout.write(JSON.stringify(ev) + '\n')
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'tg-meet-'))
  fake.ask.mockClear()
  fake.home = root
  Object.assign(fake, { procs: [], sent: [], fired: [], created: [], messages: [], titles: [], firedAs: [], onSend: null, screen: 'denied', prefs: { meetAudio: false } }) // audio: its own tests turn it on
  return () => rmSync(root, { recursive: true, force: true })
})

describe('transcript lines', () => {
  it('stamp the time since the meeting started', () => {
    expect(transcriptLine('them', 723_400, 'olá')).toBe('**Them** [00:12:03]: olá\n\n')
    expect(transcriptLine('me', -5, 'hi')).toBe('**Me** [00:00:00]: hi\n\n')
    expect(transcriptLine('me', 25 * 3600_000 + 61_000, 'resumed')).toBe('**Me** [25:01:01]: resumed\n\n') // a day later, not back to 01
  })
})

describe('a recording', () => {
  it('writes only finished lines, ends on stop, and runs transcript workflows', async () => {
    const m = startMeeting('  Weekly   Sync ', 'pt-BR')
    expect(m).toMatchObject({ title: 'Weekly Sync', lang: 'pt-BR', chatIds: {} })
    expect(m.id).toMatch(/^\d{4}-\d\d-\d\d-\d{4}-weekly-sync$/)
    expect(() => startMeeting('again', 'en-US')).toThrow(/already/)
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'recording' })
    say(p, { t: 'seg', who: 'them', text: 'Bom', final: false, began: m.startedAt + 2000 })
    say(p, { t: 'seg', who: 'them', text: 'Bom dia.', final: true, began: m.startedAt + 2000 })
    say(p, { t: 'seg', who: 'me', text: '', final: true, began: m.startedAt + 3000 })
    await tick()
    expect(current()).toEqual({ id: m.id, status: 'recording', mic: '', micMuted: false, room: false, audio: false, warn: expect.stringContaining('Screen Recording') })
    const { transcript } = getMeeting(m.id)
    expect(transcript).toMatch(/^# Weekly Sync\n\n_.* · Português_\n\n\*\*Them\*\* \[00:00:02\]: Bom dia\.\n\n$/)
    expect(fake.sent.filter(([c]) => c === 'meeting:segment').map(([, s]) => [s.final, s.text.trim()])).toEqual([[false, 'Bom'], [true, expect.stringMatching(/Bom dia/)], [true, '']])

    stopMeeting()
    expect(p.stdin.write).toHaveBeenCalledWith('stop\n')
    p.emit('close', 0)
    expect(current()).toBeNull()
    expect(listMeetings()[0].endedAt).toBeGreaterThanOrEqual(m.startedAt)
    expect(fake.fired).toEqual([['meeting-transcript', join(fake.home, 'those-guys', 'meetings', m.id)]])
    expect(fake.sent).toContainEqual(['meeting:state', { id: m.id, status: 'stopped', error: undefined }])
    expect(fake.sent).toContainEqual(['meetings:open', { id: m.id }]) // the finished meeting comes up in Meetings
  })

  it('resumes a finished one: the same transcript goes on, timed from its start', async () => {
    const m = startMeeting('Sync', 'pt-BR')
    say(fake.procs[0], { t: 'seg', who: 'them', text: 'Antes.', final: true, began: m.startedAt + 1000 })
    await tick()
    fake.procs[0].emit('close', 0)
    expect(resumeMeeting(m.id, 'BuiltInMicrophoneDevice')).toMatchObject({ id: m.id, endedAt: undefined })
    expect(vi.mocked(spawn).mock.lastCall?.[1]).toEqual(['record', 'pt-BR', 'BuiltInMicrophoneDevice'])
    expect(() => resumeMeeting(m.id)).toThrow(/already/)
    say(fake.procs[1], { t: 'seg', who: 'me', text: 'Depois.', final: true, began: m.startedAt + 61_000 })
    await tick()
    fake.procs[1].emit('close', 0)
    expect(getMeeting(m.id).transcript).toMatch(/Antes\.\n\n_Resumed .*_\n\n\*\*Me\*\* \[00:01:01\]: Depois\.\n\n$/)
    expect(listMeetings()).toHaveLength(1)
    expect(() => resumeMeeting('nope')).toThrow(/gone/)
  })

  it('records a prepped event into its notes, its transcript and clock starting then', async () => {
    const ev = { key: 'k1', title: 'Globex review', start: new Date(2026, 9, 21, 11).getTime(), end: new Date(2026, 9, 21, 12).getTime(), attendees: [], color: '' } as any
    const p = prepMeeting('pt-BR', ev, 'Globex')
    expect(p).toMatchObject({ id: '2026-10-21-1100-globex-review', prep: true, startedAt: ev.start, label: 'Globex' })
    saveNotes(p.id, '- retry policy')
    expect(prepped('k1')?.id).toBe(p.id)
    const q = prepMeeting('pt-BR', { ...ev, key: 'k2' })
    saveNotes(q.id, ' ') // its notes cleared: no prep left behind
    expect(prepped('k2')).toBeUndefined()
    expect(fake.sent).toContainEqual(['meetings:changed', null])
    const m = resumeMeeting(p.id)
    expect(m.prep).toBeUndefined()
    expect(prepped('k1')).toBeUndefined()
    say(fake.procs[0], { t: 'seg', who: 'me', text: 'Oi.', final: true, began: m.startedAt + 2000 })
    await tick()
    fake.procs[0].emit('close', 0)
    const d = getMeeting(p.id)
    expect(d.notes).toBe('- retry policy')
    expect(d.transcript).toMatch(/^# Globex review\n\n_.*_\n\n\*\*Me\*\* \[00:00:02\]: Oi\.\n\n$/)
  })

  it('keeps the speech fallback notice through mic warnings, pause and reload', async () => {
    const m = startMeeting('Fallback', 'en-US')
    const p = fake.procs[0]
    say(p, { t: 'whisper', s: 'downloading' })
    say(p, { t: 'status', s: 'recording' })
    await tick()
    expect(current()?.speechNotice).toContain('190 MB')
    expect(vi.mocked(spawn).mock.lastCall?.[2]?.env?.TG_WHISPER_MODEL).toBe(join(fake.home, 'whisper', 'ggml-small-q5_1.bin'))
    say(p, { t: 'whisper', s: 'ready' })
    say(p, { t: 'seg', who: 'me', text: 'Back.', final: true, began: m.startedAt + 4000 })
    say(p, { t: 'warn', text: '' })
    say(p, { t: 'status', s: 'paused' })
    await tick()
    expect(current()).toMatchObject({ id: m.id, status: 'paused', speechNotice: expect.stringContaining('Whisper is transcribing') })
    expect(fake.sent).toContainEqual(['meeting:state', current()])
    expect(getMeeting(m.id).transcript).toContain('**Me** [00:00:04]: Back.')
    say(p, { t: 'whisper', s: 'failed' })
    await tick()
    expect(current()?.speechNotice).toContain('could not transcribe')
    p.emit('close', 0)
    expect(current()).toBeNull()
  })

  it('starts prepared notes muted, keeps the UID, audio and pause independent, and resets on append', async () => {
    const prep = prepMeeting('en-US', { key: 'mic', title: 'Notes', start: Date.now(), attendees: [] } as any)
    await withMeetingMic(false, true, (off) => resumeMeeting(prep.id, 'usb', undefined, true, off))
    expect(fake.ask).not.toHaveBeenCalled()
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(['record', 'en-US', 'usb', '--mic-muted', '--audio', join(fake.home, 'those-guys', 'meetings', prep.id, 'audio.m4a')])
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'recording' })
    say(p, { t: 'audio', file: 'audio.m4a', began: Date.now() })
    say(p, { t: 'level', me: 1, them: 0.5 })
    say(p, { t: 'seg', who: 'them', text: 'System', final: true, began: Date.now() })
    await tick()
    expect(getMeeting(prep.id).transcript).toContain('System')
    expect(fake.sent).toContainEqual(['meeting:level', { id: prep.id, me: 0, them: 0.5 }])
    pauseMeeting(true)
    say(p, { t: 'status', s: 'paused' })
    await tick()
    setMeetingMic('headset')
    await setMeetingMicMuted(false)
    expect(current()).toMatchObject({ micMuted: true, room: false, mic: 'headset', audio: true, status: 'paused' })
    say(p, { t: 'micMuted', seq: 1, muted: false })
    await tick()
    expect(current()).toMatchObject({ micMuted: false, status: 'paused' })
    expect(fake.sent.at(-1)).toEqual(['meeting:state', current()])
    await setMeetingMicMuted(true)
    say(p, { t: 'micMuted', seq: 2, muted: true })
    say(p, { t: 'audio', file: 'audio.m4a', off: true })
    say(p, { t: 'whisper', s: 'ready' })
    await tick()
    pauseMeeting(false)
    say(p, { t: 'status', s: 'recording' })
    await tick()
    expect(current()).toMatchObject({ micMuted: true, mic: 'headset', audio: false, status: 'recording' })
    expect(fake.sent.filter(([ch]) => ch === 'meeting:state').at(-1)).toEqual(['meeting:state', current()])
    expect(p.stdin.write.mock.calls.flat()).toEqual(['pause\n', 'mic headset\n', 'micMuted 0\n', 'micMuted 1\n', 'resume\n'])
    p.emit('close', 0)
    await appendWithMic(prep.id)
    say(p, { t: 'micMuted', seq: 2, muted: true })
    await tick()
    expect(current()?.micMuted).toBe(false)
    fake.procs[1].emit('close', 0)
  })

  it('survives denial and failed opens, then retries only on explicit activation', async () => {
    fake.ask.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('unavailable'))
    const m = await withMeetingMic(false, undefined, (off) => startMeeting('Denied', 'en-US', undefined, undefined, undefined, undefined, undefined, false, off))
    const p = fake.procs[0]
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(['record', 'en-US', '--mic-muted'])
    say(p, { t: 'status', s: 'recording' })
    await tick()
    expect(fake.sent.at(-1)).toEqual(['meeting:warn', { id: m.id, text: expect.stringContaining('Microphone') }])
    await setMeetingMicMuted(false)
    expect(p.stdin.write).not.toHaveBeenCalledWith('micMuted 0\n')
    expect(fake.sent).toContainEqual(['meeting:warn', { id: m.id, text: expect.stringContaining('Microphone') }])
    await setMeetingMicMuted(false)
    say(p, { t: 'micMuted', seq: 2, muted: true })
    await tick()
    expect(current()?.micMuted).toBe(true)
    setMeetingMic()
    await setMeetingMicMuted(false)
    say(p, { t: 'micMuted', seq: 3, muted: false })
    await tick()
    expect(current()?.micMuted).toBe(false)
    expect(fake.procs).toHaveLength(1)
    p.emit('close', 0)
  })

  it('toggles across windows before confirmation and ignores late acknowledgements', async () => {
    for (const args of [[], [true], [false]]) expect(badArgs(ARGS['meetings:micMuted'], args)).toBeNull()
    expect(badArgs(ARGS['meetings:micMuted'], ['off'])).not.toBeNull()
    startMeeting('Windows', 'en-US')
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'recording' })
    await tick()
    await setMeetingMicMuted() // main window
    expect(current()?.micMuted).toBe(false)
    await setMeetingMicMuted() // Quick still shows the same confirmed state
    expect(p.stdin.write.mock.calls.flat()).toEqual(['micMuted 1\n', 'micMuted 0\n'])
    say(p, { t: 'micMuted', seq: 1, muted: true })
    await tick()
    await setMeetingMicMuted()
    expect(p.stdin.write).toHaveBeenLastCalledWith('micMuted 1\n')
    say(p, { t: 'micMuted', seq: 3, muted: true })
    say(p, { t: 'micMuted', seq: 2, muted: false })
    await tick()
    expect(current()?.micMuted).toBe(true)
    await setMeetingMicMuted()
    await setMeetingMicMuted()
    expect(p.stdin.write.mock.calls.flat().slice(-2)).toEqual(['micMuted 0\n', 'micMuted 1\n'])
    p.emit('close', 0)
  })

  it('cancels permission on a second toggle and retries after denial and failed open', async () => {
    fake.prefs.snapshots = false
    startMeeting('Permissions', 'en-US', undefined, undefined, undefined, undefined, undefined, false, true)
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'paused' })
    await tick()
    let grant!: (ok: boolean) => void
    fake.ask.mockImplementationOnce(() => new Promise<boolean>((resolve) => { grant = resolve }))
    const first = setMeetingMicMuted()
    await setMeetingMicMuted()
    grant(true)
    await first
    expect(p.stdin.write.mock.calls.flat()).toEqual(['micMuted 1\n'])
    fake.ask.mockResolvedValueOnce(false)
    await setMeetingMicMuted()
    expect(current()?.warn).toContain('Microphone')
    await setMeetingMicMuted()
    expect(p.stdin.write).toHaveBeenLastCalledWith('micMuted 0\n')
    say(p, { t: 'warn', source: 'mic', text: 'Failed to open' })
    say(p, { t: 'micMuted', seq: 3, muted: true })
    await tick()
    await setMeetingMicMuted()
    expect(p.stdin.write).toHaveBeenLastCalledWith('micMuted 0\n')
    say(p, { t: 'micMuted', seq: 4, muted: false })
    await tick()
    expect(current()).toMatchObject({ micMuted: false, warn: '', status: 'paused' })
    expect(fake.sent.at(-1)).toEqual(['meeting:warn', { id: current()?.id, text: '' }])
    p.emit('close', 0)
  })

  it('supersedes back-to-back enables and ignores grants after stop even for the same id', async () => {
    const m = startMeeting('Race', 'en-US', undefined, undefined, undefined, undefined, undefined, false, true)
    const p = fake.procs[0]
    await expect(setMeetingMicMuted(false)).rejects.toThrow('Wait for recording')
    say(p, { t: 'status', s: 'installing' })
    await tick()
    await expect(setMeetingMicMuted(true)).rejects.toThrow('Wait for recording')
    expect(fake.ask).not.toHaveBeenCalled()
    expect(p.stdin.write).not.toHaveBeenCalled()
    say(p, { t: 'status', s: 'recording' })
    await tick()
    const first = setMeetingMicMuted(false)
    await setMeetingMicMuted(true)
    await first
    expect(p.stdin.write.mock.calls.flat()).toEqual(['micMuted 1\n'])
    await Promise.all([setMeetingMicMuted(false), setMeetingMicMuted(false)])
    expect(p.stdin.write.mock.calls.flat()).toEqual(['micMuted 1\n', 'micMuted 0\n'])
    let grant!: (ok: boolean) => void
    fake.ask.mockImplementationOnce(() => new Promise<boolean>((resolve) => { grant = resolve }))
    const pending = setMeetingMicMuted(false)
    stopMeeting()
    say(p, { t: 'status', s: 'recording' })
    await tick()
    expect(current()?.status).toBe('stopping')
    p.emit('close', 0)
    resumeMeeting(m.id)
    grant(true)
    await pending
    expect(p.stdin.write).toHaveBeenLastCalledWith('stop\n')
    expect(fake.procs[1].stdin.write).not.toHaveBeenCalled()
    fake.procs[1].emit('close', 0)
  })

  it('always requires the mic in a room, including an empty roster', async () => {
    await withMeetingMic(true, true, (off) => startMeeting('Room', 'en-US', undefined, undefined, undefined, undefined, [], false, off))
    expect(fake.ask).toHaveBeenCalledOnce()
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(['record', 'en-US', '--room'])
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'recording' })
    await tick()
    await setMeetingMicMuted(true)
    expect(current()).toMatchObject({ room: true, micMuted: false })
    expect(p.stdin.write).not.toHaveBeenCalled()
    say(p, { t: 'warn', source: 'mic', text: 'Missing input' })
    say(p, { t: 'micMuted', seq: 0, muted: true })
    await tick()
    expect(current()).toMatchObject({ room: true, micMuted: true, warn: 'Missing input' })
    setMeetingMic('usb')
    expect(p.stdin.write).toHaveBeenCalledWith('mic usb\n')
    say(p, { t: 'micMuted', seq: 0, muted: false })
    await tick()
    expect(current()).toMatchObject({ room: true, micMuted: false, mic: 'usb' })
    expect(fake.sent.filter(([ch]) => ch === 'meeting:warn').at(-1)?.[1].text).not.toBe('Missing input')
    p.emit('close', 0)
    fake.ask.mockResolvedValueOnce(false)
    await expect(withMeetingMic(true, true, vi.fn())).rejects.toThrow('Microphone')
  })

  it('restores the independent warning when a successful reopen is immediately muted again', async () => {
    fake.prefs.snapshots = false
    const { id } = startMeeting('Recovery', 'en-US')
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'recording' })
    say(p, { t: 'warn', text: 'Audio file error' })
    say(p, { t: 'warn', source: 'mic', text: 'Disconnected' })
    say(p, { t: 'micMuted', seq: 0, muted: true })
    await tick()
    await setMeetingMicMuted()
    await setMeetingMicMuted()
    expect(current()?.warn).toBe('Disconnected')
    say(p, { t: 'micMuted', seq: 1, muted: false })
    await tick()
    expect(current()).toMatchObject({ micMuted: false, warn: 'Audio file error' })
    expect(fake.sent.at(-1)).toEqual(['meeting:warn', { id, text: 'Audio file error' }])
    say(p, { t: 'micMuted', seq: 2, muted: true })
    await tick()
    expect(current()).toMatchObject({ micMuted: true, warn: 'Audio file error' })
    expect(fake.sent.at(-1)).toEqual(['meeting:state', current()])
    p.emit('close', 0)
  })

  it('keeps a newer permission denial through earlier helper replies until the next successful retry', async () => {
    fake.prefs.snapshots = false
    startMeeting('Permission', 'en-US', undefined, undefined, undefined, undefined, undefined, false, true)
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'recording' })
    await tick()
    await setMeetingMicMuted(false)
    fake.ask.mockResolvedValueOnce(false)
    await setMeetingMicMuted(false)
    const denied = current()?.warn
    expect(denied).toContain('Microphone access')
    say(p, { t: 'micMuted', seq: 1, muted: false })
    say(p, { t: 'warn', source: 'mic', text: '' })
    await tick()
    expect(current()).toMatchObject({ micMuted: false, warn: denied })
    say(p, { t: 'micMuted', seq: 2, muted: true })
    await tick()
    expect(current()).toMatchObject({ micMuted: true, warn: denied })
    await setMeetingMicMuted()
    say(p, { t: 'micMuted', seq: 3, muted: false })
    await tick()
    expect(current()).toMatchObject({ micMuted: false, warn: '' })
    p.emit('close', 0)
  })

  it('clears only the recovered microphone warning, including silence after reopening', async () => {
    fake.prefs.snapshots = false
    startMeeting('Warnings', 'en-US')
    const p = fake.procs[0]
    const warnings = () => fake.sent.filter(([ch]) => ch === 'meeting:warn').map(([, w]) => w.text)
    say(p, { t: 'warn', source: 'mic', text: 'Missing input' })
    say(p, { t: 'micMuted', seq: 0, muted: true })
    say(p, { t: 'status', s: 'recording' })
    await tick()
    expect(warnings().at(-1)).toBe('Missing input')
    await setMeetingMicMuted(false)
    say(p, { t: 'micMuted', seq: 1, muted: false })
    await tick()
    expect(warnings().at(-1)).toBe('')
    say(p, { t: 'warn', text: 'Audio file error' })
    say(p, { t: 'warn', source: 'mic', text: 'Silence' })
    say(p, { t: 'warn', source: 'mic', text: '' })
    await tick()
    expect(warnings().slice(-3)).toEqual(['Audio file error', 'Silence', 'Audio file error'])
    p.emit('close', 0)
  })

  it('records from the picked mic and passes its levels and warnings on', async () => {
    const m = startMeeting('Mic', 'en-US', 'BuiltInMicrophoneDevice')
    expect(vi.mocked(spawn).mock.lastCall?.[1]).toEqual(['record', 'en-US', 'BuiltInMicrophoneDevice'])
    say(fake.procs[0], { t: 'level', me: 0, them: 0.4 })
    say(fake.procs[0], { t: 'warn', text: 'MacBook Pro Microphone is sending only silence.' })
    await tick()
    expect(fake.sent).toContainEqual(['meeting:level', { id: m.id, me: 0, them: 0.4 }])
    expect(fake.sent).toContainEqual(['meeting:warn', { id: m.id, text: 'MacBook Pro Microphone is sending only silence.' }])
    fake.procs[0].emit('close', 0)
    startMeeting('Default', 'en-US')
    expect(vi.mocked(spawn).mock.lastCall?.[1]).toEqual(['record', 'en-US'])
    fake.procs[1].emit('close', 0)
  })

  it('follows the language the meeting turned out to be in, saying so only when it switched by itself', async () => {
    const m = startMeeting('Sync', 'en-US')
    say(fake.procs[0], { t: 'lang', lang: 'pt-BR', auto: true })
    say(fake.procs[0], { t: 'lang', lang: 'en-US' })
    await tick()
    expect(fake.sent.filter(([c]) => c === 'meeting:warn')).toEqual([['meeting:warn', { id: m.id, lang: 'pt-BR', text: expect.stringMatching(/Português/) }]])
    expect(listMeetings()[0].lang).toBe('en-US')
    fake.procs[0].emit('close', 0)
  })

  it('reports a recorder failure and runs nothing for an empty meeting', async () => {
    const m = startMeeting('x', 'en-US')
    say(fake.procs[0], { t: 'error', text: 'No system audio.' })
    await tick()
    fake.procs[0].emit('close', 1)
    expect(fake.sent).toContainEqual(['meeting:state', { id: m.id, status: 'error', error: 'No system audio.' }])
    expect(fake.fired).toEqual([])
  })
})

describe('audio', () => {
  const dir = (id: string) => join(fake.home, 'those-guys', 'meetings', id)
  it('is kept unless Settings or the meeting says otherwise, in a file per recording run', async () => {
    fake.prefs = {} // on unless turned off
    const m = startMeeting('Kept', 'pt-BR')
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(['record', 'pt-BR', '--audio', join(dir(m.id), 'audio.m4a')])
    const p = fake.procs[0]
    say(p, { t: 'status', s: 'recording' })
    say(p, { t: 'audio', file: 'audio.m4a', began: m.startedAt + 900 })
    await tick()
    expect(current()).toMatchObject({ audio: true })
    expect(getMeeting(m.id).meta.audio).toEqual([{ file: 'audio.m4a', at: m.startedAt + 900 }])
    expect(snapshotPath(m.id, 'audio.m4a')).toBe(join(dir(m.id), 'audio.m4a'))
    expect(snapshotPath(m.id, 'meeting.json')).toBeNull()

    // turned off mid-meeting: what this recording kept is thrown away, and the meeting has none again
    writeFileSync(join(dir(m.id), 'audio.m4a'), 'aac')
    audioLive(false)
    expect(p.stdin.write).toHaveBeenCalledWith('audio off\n')
    expect(existsSync(join(dir(m.id), 'audio.m4a'))).toBe(false)
    expect(getMeeting(m.id).meta.audio).toBeUndefined()
    audioLive(true)
    expect(p.stdin.write).toHaveBeenCalledWith(`audio ${join(dir(m.id), 'audio.m4a')}\n`)
    p.emit('close', 0)

    fake.prefs = { meetAudio: false }
    startMeeting('Not kept', 'pt-BR')
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(['record', 'pt-BR'])
    fake.procs[1].emit('close', 0)
    startMeeting('This one is', 'pt-BR', undefined, undefined, undefined, undefined, undefined, true)
    expect(vi.mocked(spawn).mock.lastCall![1]).toContain('--audio')
    fake.procs[2].emit('close', 0)
  })

  it('a meeting recorded without it is recorded into again without it, whatever Settings says', () => {
    fake.prefs = {}
    const m = startMeeting('Private', 'pt-BR', undefined, undefined, undefined, undefined, undefined, false)
    fake.procs[0].emit('close', 0)
    resumeMeeting(m.id)
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(['record', 'pt-BR'])
    fake.procs[1].emit('close', 0)
  })

  it('its index stays out of meeting.json (Sync carries that), knows where each file ends, and only ever names audio files', async () => {
    fake.prefs = {}
    const m = startMeeting('Local', 'pt-BR')
    say(fake.procs[0], { t: 'audio', file: 'audio.m4a', began: m.startedAt })
    await tick()
    fake.procs[0].emit('close', 0)
    expect(readFileSync(join(dir(m.id), 'meeting.json'), 'utf8')).not.toContain('audio')
    expect(getMeeting(m.id).meta.audio).toEqual([{ file: 'audio.m4a', at: m.startedAt, end: expect.any(Number) }])
    // an index someone else wrote: its other names are never a path to delete
    writeFileSync(join(dir(m.id), 'audio.json'), JSON.stringify({ audio: [{ file: '../../secret.txt', at: 1 }, { file: 'notes.md', at: 1 }, { file: 'audio.m4a', at: 5 }] }))
    expect(getMeeting(m.id).meta.audio).toEqual([{ file: 'audio.m4a', at: 5 }])
  })

  it('is deleted once older than Settings allows, unless marked to keep; by hand it goes to the Trash', async () => {
    fake.prefs = {}
    const mk = (title: string) => {
      const m = startMeeting(title, 'pt-BR')
      say(fake.procs.at(-1), { t: 'audio', file: 'audio.m4a', began: m.startedAt })
      writeFileSync(join(dir(m.id), 'audio.m4a'), 'aac')
      return m
    }
    const old = mk('Old')
    await tick()
    fake.procs.at(-1).emit('close', 0)
    const kept = mk('Kept')
    await tick()
    fake.procs.at(-1).emit('close', 0)
    const fresh = mk('Fresh')
    await tick()
    fake.procs.at(-1).emit('close', 0)
    const age = (id: string) => writeFileSync(join(dir(id), 'meeting.json'), JSON.stringify({ ...getMeeting(id).meta, endedAt: Date.now() - 8 * 86_400_000 }))
    age(old.id), age(kept.id)
    audioKeep(kept.id, true)
    sweepAudio()
    expect(existsSync(join(dir(old.id), 'audio.m4a'))).toBe(false)
    expect(getMeeting(old.id).meta.audio).toEqual([]) // deleted, not "never had any"
    expect(getMeeting(old.id).transcript).toContain('# Old')
    expect(existsSync(join(dir(kept.id), 'audio.m4a'))).toBe(true)
    expect(existsSync(join(dir(fresh.id), 'audio.m4a'))).toBe(true)
    fake.prefs = { meetAudioDays: 0 } // never
    audioKeep(kept.id, false)
    sweepAudio()
    expect(existsSync(join(dir(kept.id), 'audio.m4a'))).toBe(true)

    await audioDelete(fresh.id)
    expect(getMeeting(fresh.id).meta.audio).toEqual([])
  })
})

describe('snapshots', () => {
  it('watch the other windows named in Settings too', () => {
    fake.screen = 'granted'
    fake.prefs = { snapshotWindows: ['ginecoacademy'] }
    const m = startMeeting('Class', 'en-US')
    expect(vi.mocked(spawn).mock.lastCall?.[1]).toEqual(['screens', join(fake.home, 'those-guys', 'meetings', m.id, 'snapshots'), String(m.startedAt), 'ginecoacademy'])
    fake.procs[0].emit('close', 0)
  })
  it('watch the call while recording: its shots are passed on, listed and served by name only', async () => {
    fake.screen = 'granted'
    const m = startMeeting('Demo', 'en-US')
    const dir = join(fake.home, 'those-guys', 'meetings', m.id, 'snapshots')
    const [rec, shots] = fake.procs
    expect(vi.mocked(spawn).mock.lastCall?.[1]).toEqual(['screens', dir, String(m.startedAt)])
    mkdirSync(dir)
    writeFileSync(join(dir, '00-01-05.jpg'), '')
    say(shots, { t: 'shot', file: '00-01-05.jpg' })
    say(shots, { t: 'shot', file: '../meeting.json' })
    await tick()
    const sent = fake.sent.filter(([c]) => c === 'meeting:snapshot').map(([, s]) => s)
    expect(sent).toEqual([{ id: m.id, file: '00-01-05.jpg' }])
    expect(getMeeting(m.id).snapshots).toEqual(['00-01-05.jpg'])
    expect(snapshotPath(m.id, '00-01-05.jpg')).toBe(join(dir, '00-01-05.jpg'))
    expect(snapshotPath(m.id, '../meeting.json')).toBeNull()
    expect(snapshotPath('../x', '00-01-05.jpg')).toBeNull()
    rec.emit('close', 0)
    expect(shots.stdin.end).toHaveBeenCalled()
  })

  it('stop on pause and start again on resume; the recorder is told, a repeat does nothing', async () => {
    fake.screen = 'granted'
    const m = startMeeting('Demo', 'en-US')
    const [rec, shots] = fake.procs
    say(rec, { t: 'status', s: 'recording' })
    await tick()
    pauseMeeting(true)
    expect(rec.stdin.write).toHaveBeenLastCalledWith('pause\n')
    expect(shots.stdin.end).toHaveBeenCalled()
    say(rec, { t: 'status', s: 'paused' })
    await tick()
    expect(current()).toEqual({ id: m.id, status: 'paused', mic: '', micMuted: false, room: false, audio: false, warn: '' })
    pauseMeeting(true)
    expect(rec.stdin.write).toHaveBeenCalledTimes(1)
    pauseMeeting(false)
    expect(rec.stdin.write).toHaveBeenLastCalledWith('resume\n')
    // the mic switches without stopping, and the page hears which one it is now ('' the system default)
    setMeetingMic('usb-mic')
    expect(rec.stdin.write).toHaveBeenLastCalledWith('mic usb-mic\n')
    expect(current()).toMatchObject({ mic: 'usb-mic' })
    setMeetingMic()
    expect(rec.stdin.write).toHaveBeenLastCalledWith('mic default\n')
    expect(fake.sent.at(-1)).toEqual(['meeting:state', expect.objectContaining({ mic: '' })])
    expect(fake.procs).toHaveLength(3) // a new watcher
    rec.emit('close', 0)
    expect(fake.procs[2].stdin.end).toHaveBeenCalled()
  })

  it('asks to stop once the call is gone and quiet, and stops 30s later unless kept', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] })
    try {
      fake.screen = 'granted'
      const m = startMeeting('Demo', 'en-US')
      const [rec, shots] = fake.procs
      say(rec, { t: 'status', s: 'recording' })
      say(shots, { t: 'gone' })
      say(rec, { t: 'seg', who: 'them', text: 'Tchau!', final: true, began: Date.now() })
      await vi.advanceTimersByTimeAsync(28_000)
      say(rec, { t: 'level', me: 0, them: 0.2 }) // the call still makes a sound: only another tab in its window, say
      await vi.advanceTimersByTimeAsync(2000)
      say(rec, { t: 'level', me: 0, them: 0.2 })
      say(rec, { t: 'level', me: 0, them: 0 })
      await vi.advanceTimersByTimeAsync(50_000)
      expect(fake.sent.some(([c]) => c === 'meeting:ended')).toBe(false) // a quiet minute is what asks, not the window alone
      await vi.advanceTimersByTimeAsync(15_000)
      expect(fake.sent).toContainEqual(['meeting:ended', { id: m.id, until: expect.any(Number), why: 'call' }])
      keepRecording()
      expect(fake.sent.at(-1)).toEqual(['meeting:ended', { id: m.id }])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rec.stdin.write).not.toHaveBeenCalledWith('stop\n') // kept, and not asked again
      expect(fake.sent.filter(([c, p]) => c === 'meeting:ended' && p.until)).toHaveLength(1)
      // quiet: 5 minutes warn (Keep going counts as speaking), 10 count down and stop, saying why
      await vi.advanceTimersByTimeAsync(4 * 60_000)
      expect(fake.sent).toContainEqual(['meeting:quiet', { id: m.id, until: expect.any(Number) }])
      keepRecording()
      await vi.advanceTimersByTimeAsync(5000)
      expect(fake.sent.at(-1)).toEqual(['meeting:quiet', { id: m.id }])
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(fake.sent).toContainEqual(['meeting:ended', { id: m.id, until: expect.any(Number), why: 'quiet' }])
      // someone speaks during the countdown: it's off, with no one pressing Keep
      say(rec, { t: 'seg', who: 'me', text: 'Voltei', final: true, began: Date.now() })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rec.stdin.write).not.toHaveBeenCalledWith('stop\n')
      // a chime isn't the call: one loud moment doesn't count, quiet goes on to its countdown
      await vi.advanceTimersByTimeAsync(7 * 60_000)
      say(rec, { t: 'level', me: 0, them: 0.5 })
      say(rec, { t: 'level', me: 0, them: 0 })
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 5000)
      expect(fake.sent.filter(([c, p]) => c === 'meeting:ended' && p.why === 'quiet' && p.until)).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(rec.stdin.write).toHaveBeenCalledWith('stop\n')
      rec.emit('close', 0)
      expect(fake.sent).toContainEqual(['meeting:state', expect.objectContaining({ id: m.id, status: 'stopped', why: 'quiet' })])

      // an event that ended before the recording began (recorded or resumed later): its end doesn't count
      const past = { key: 'p', title: 'Past', start: Date.now() - 3600_000, end: Date.now() - 6 * 60_000, attendees: [], color: '' } as any
      startMeeting('Past', 'en-US', undefined, undefined, past)
      say(fake.procs[2], { t: 'status', s: 'recording' })
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      expect(fake.sent.filter(([c, p]) => c === 'meeting:ended' && p.until && p.why === 'call')).toHaveLength(1)
      fake.procs[2].emit('close', 0)

      // its event ended 5+ minutes ago and no one spoke for 2: asked, then stopped
      const ev = { key: 'k', title: 'Late', start: Date.now() - 3600_000, end: Date.now() + 60_000, attendees: [], color: '' } as any
      startMeeting('Late', 'en-US', undefined, undefined, ev)
      const late = fake.procs[4]
      say(late, { t: 'status', s: 'recording' })
      await vi.advanceTimersByTimeAsync(6 * 60_000 + 5000)
      expect(fake.sent.filter(([c, p]) => c === 'meeting:ended' && p.until && p.why === 'call')).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(late.stdin.write).toHaveBeenCalledWith('stop\n')
      late.emit('close', 0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('need Screen Recording: none taken, and the recording says why', async () => {
    const m = startMeeting('Demo', 'en-US')
    expect(fake.procs).toHaveLength(1)
    say(fake.procs[0], { t: 'status', s: 'recording' })
    await tick()
    expect(fake.sent).toContainEqual(['meeting:warn', { id: m.id, text: expect.stringMatching(/Screen Recording/) }])
    fake.procs[0].emit('close', 0)
  })
})

describe('meeting chats', () => {
  it('work in the meeting folder, are reused, and a summary runs summary workflows once summary.md is written', async () => {
    const m = startMeeting('Plan', 'en-US')
    fake.procs[0].emit('close', 0)
    const dir = join(fake.home, 'those-guys', 'meetings', m.id)
    const live = meetingChat(m.id, model, 'live')
    expect(meetingChat(m.id, model, 'live')).toBe(live)
    expect(fake.created[0]).toMatchObject({ projectId: '', cwd: dir, meetingId: m.id, mode: 'acceptEdits' })

    const sum = summarize(m.id, model)
    expect(sum).not.toBe(live)
    expect(fake.created[1].mode).toBe('auto') // writing summary.md never waits on a prompt
    expect(getMeeting(m.id).meta.chatIds).toEqual({ live, summary: sum })
    await tick()
    expect(fake.messages[0]).toMatch(/summary\.md .* in English/)
    expect(fake.fired).toEqual([]) // the agent wrote nothing
    expect(fake.messages[0]).not.toMatch(/notes\.md/)
    saveNotes(m.id, '- pricing: annual only')
    expect(getMeeting(m.id).notes).toBe('- pricing: annual only')

    fake.onSend = () => writeFileSync(join(dir, 'summary.md'), '# Plan') // this time the agent writes it
    const again = summarize(m.id, model)
    expect(again).toBe(sum)
    await tick()
    expect(fake.messages[1]).toMatch(/notes enhanced: notes\.md .* exactly as written/) // the notes typed meanwhile lead it
    expect(fake.fired).toEqual([['meeting-summary', dir]])
  })

  it('the summary is told who was there, how names are spelled, and dates and times for actions.json', async () => {
    put('old', { title: 'Pricing review', startedAt: 1, label: 'Acme', event: { ...ev('o@1'), attendees: [{ email: 'carla@acme.com' }] } })
    put('now', { title: 'Weekly', startedAt: new Date(2026, 9, 20, 10).getTime(), event: { ...ev('n@2'), attendees: [{ email: 'ana.souza@acme.com' }, { name: 'Bob Lee', email: 'b@x.com' }] } }, { 'transcript.md': '**Them** [00:00:01]: we ship friday\n' })
    summarize('now', model)
    await tick()
    expect(fake.messages[0]).toMatch(/spelled like this .*: Acme, Weekly, Ana Souza, Bob Lee, Pricing review, Carla\. /)
    expect(fake.messages[0]).toMatch(/Invited: .+, Ana Souza, Bob Lee\. .*never a placeholder/)
    expect(fake.messages[0]).toMatch(/about \d+ words/)
    expect(fake.messages[0]).toMatch(/"due": "YYYY-MM-DD", "at": "hh:mm:ss"[\s\S]*Tuesday 2026-10-20/)
    put('m', {}, { 'actions.json': JSON.stringify({ open: [{ text: 'Ship', owner: 'Ana Souza', due: '2026-10-23', at: '00:00:01' }, { text: 'Old', due: 'next week' }] }) })
    expect(openItems('m').items).toEqual([{ text: 'Ship', owner: 'Ana Souza', due: '2026-10-23', at: '00:00:01' }, { text: 'Old', due: 'next week' }]) // old free-text dues still read
  })

  it('a template shapes the summary and stays in meeting.json; one in templates/ is read, and replaces a built-in of its name', async () => {
    const dir = join(fake.home, 'those-guys', 'meetings', 'templates')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'board.md'), '---\nname: "Board update"\n---\nMetrics first, then asks.\n')
    writeFileSync(join(dir, 'daily.md'), 'Just blockers.')
    expect(templates().map((x) => x.id)).toEqual(['auto', '1on1', 'client', 'incident', 'interview', 'board', 'daily'])
    expect(templates().find((x) => x.id === 'board')).toEqual({ id: 'board', name: 'Board update', sections: [], instructions: 'Metrics first, then asks.' })
    expect(listMeetings()).toEqual([]) // the templates folder is no meeting
    put('m', {})
    summarize('m', model, 'client', 'the pricing')
    await tick()
    expect(fake.messages[0]).toMatch(/in these sections, .*: Context, Pain points, Requirements, Objections, Next steps, plus action items.*How to write it \("Client call"\): A call with a client.*This time the user asks: the pricing /)
    expect(getMeeting('m').meta.template).toBe('client')
    summarize('m', model)
    await tick()
    expect(fake.messages[1]).toMatch(/Client call/)
    expect(fake.messages[1]).not.toMatch(/This time/)
  })

  it('on quit, waits for the recorder to flush its last lines', async () => {
    const m = startMeeting('Late', 'en-US')
    const p = fake.procs[0]
    let done = false
    const quit = stopAll().then(() => (done = true))
    expect(p.kill).toHaveBeenCalledWith('SIGTERM')
    say(p, { t: 'seg', who: 'me', text: 'last words', final: true, began: m.startedAt + 1000 })
    await tick()
    expect(done).toBe(false)
    p.emit('close', 0)
    await quit
    expect(getMeeting(m.id).transcript).toMatch(/last words/)
    expect(getMeeting(m.id).meta.endedAt).toBeGreaterThan(0)
    expect(current()).toBeNull()
  })

  it('an untitled meeting is named by its summary, before summary workflows run', async () => {
    const m = startMeeting('   ', 'pt-BR')
    expect(m).toMatchObject({ title: 'Untitled meeting', untitled: true })
    expect(m.id).toMatch(/-meeting$/)
    fake.procs[0].emit('close', 0)
    const dir = join(fake.home, 'those-guys', 'meetings', m.id)
    fake.onSend = () => writeFileSync(join(dir, 'summary.md'), '# **Migração do faturamento** — Resumo\n\n## Visão geral\n…')
    const chatId = summarize(m.id, model)
    await tick()
    expect(fake.messages[0]).toMatch(/no name yet[\s\S]*in Português/)
    const { meta, transcript } = getMeeting(m.id)
    expect(meta).toMatchObject({ id: m.id, title: 'Migração do faturamento' })
    expect(meta.untitled).toBeUndefined()
    expect(transcript).toMatch(/^# Migração do faturamento\n/)
    expect(fake.titles).toEqual([[chatId, 'Summary · Migração do faturamento']])
    expect(fake.firedAs).toEqual(['Migração do faturamento'])
  })

  it('keeps who a meeting is for, tidied, and clears it', () => {
    const m = startMeeting('Kickoff', 'en-US', undefined, '  Acme   Corp ')
    fake.procs[0].emit('close', 0)
    expect(getMeeting(m.id).meta.label).toBe('Acme Corp')
    setLabel(m.id, 'Personal')
    expect(listMeetings()[0].label).toBe('Personal')
    setLabel(m.id, ' ')
    expect('label' in getMeeting(m.id).meta).toBe(false)
    expect(() => setLabel('../x', 'Acme')).toThrow(/gone/)
  })

  it('renames a meeting in place: its json, transcript heading and chats', () => {
    const m = startMeeting('Kickoff', 'en-US')
    fake.procs[0].emit('close', 0)
    put(m.id, { ...getMeeting(m.id).meta, chatIds: { live: 'a', summary: 's' } })
    renameMeeting(m.id, '  Q4  $& plan ')
    const { meta, transcript } = getMeeting(m.id)
    expect(meta).toMatchObject({ id: m.id, title: 'Q4 $& plan' })
    expect(transcript).toMatch(/^# Q4 \$& plan\n/)
    expect(fake.titles).toEqual([['a', 'Ask · Q4 $& plan'], ['s', 'Summary · Q4 $& plan']])
    renameMeeting(m.id, ' ')
    expect(getMeeting(m.id).meta.title).toBe('Q4 $& plan')
  })

  it('takes the name from the summary’s first heading only', () => {
    expect(nameFrom('no heading here')).toBeNull()
    expect(nameFrom('\n# Q4 planning - Summary\n')).toBe('Q4 planning')
  })

  it('refuse ids that are not meetings', () => {
    expect(() => meetingChat('../../etc', model, 'live')).toThrow(/gone/)
    expect(existsSync(join(fake.home, 'etc'))).toBe(false)
  })
})

/** A recorded meeting as files, without recording it. */
function put(id: string, meta: object, files: Record<string, string> = {}) {
  const dir = join(fake.home, 'those-guys', 'meetings', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meeting.json'), JSON.stringify({ id, title: id, lang: 'en-US', startedAt: 0, chatIds: {}, ...meta }))
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text)
}
const ev = (key: string, emails: string[] = [], label?: string) => ({ key, account: 'me@x.com', calendarId: 'c', id: 'e', title: 'Weekly', start: 1000, end: 2000, color: '', attendees: emails.map((email) => ({ email })), editable: false, label })

it('opens meetings with missing or null chat IDs without losing existing chat links', () => {
  put('missing', { chatIds: undefined }, { 'summary.md': 'Existing summary' })
  put('empty', { chatIds: null })
  put('linked', { chatIds: { summary: 'chat-1' } })
  const meetings = listMeetings()
  expect(meetings.find(m => m.id === 'missing')?.chatIds).toEqual({})
  expect(meetings.find(m => m.id === 'empty')?.chatIds).toEqual({})
  expect(getMeeting('missing')).toMatchObject({ meta: { chatIds: {} }, summary: 'Existing summary' })
  expect(getMeeting('linked').meta.chatIds.summary).toBe('chat-1')
})

describe('search', () => {
  it('finds meetings with every word, accents aside, and shows the best line and where it is', () => {
    put('a', { title: 'Pricing review', label: 'Acme', startedAt: 2 }, {
      'summary.md': '# Pricing review\n\n## Decisions\n- **Ship** the new tiers.\n',
      'transcript.md': '# Pricing review\n\n**Them** [00:31:12]: And they want refunds pro-rated, a decisão é deles.\n**Me** [00:31:20]: Refunds are doable.\n',
    })
    put('b', { title: 'CX sync', startedAt: 1, event: ev('x@1', ['ana@acme.com']) }, { 'transcript.md': '**Them** [00:01:00]: Nothing about money.\n' })
    expect(searchMeetings('  ')).toEqual([])
    expect(searchMeetings('REFUNDS')).toEqual([{ id: 'a', n: 2, where: 'transcript', at: '00:31:12', text: 'And they want refunds pro-rated, a decisão é deles.' }])
    expect(searchMeetings('DECISAO')[0]).toMatchObject({ id: 'a', at: '00:31:12' }) // accents aside
    put('d', { startedAt: 0 }, { 'summary.md': '- the new tiers', 'transcript.md': '**Me** [00:00:01]: the new tiers\n' })
    expect(searchMeetings('tiers').map((h) => [h.id, h.where, h.text, h.n])).toEqual([['a', 'summary', 'Ship the new tiers.', 1], ['d', 'summary', 'the new tiers', 2]]) // the summary first
    expect(searchMeetings('acme refunds pro')[0]).toMatchObject({ id: 'a', at: '00:31:12' }) // a word in the label counts
    expect(searchMeetings('ana@acme')).toEqual([{ id: 'b', n: 0, where: 'name', text: '' }]) // a guest
    expect(searchMeetings('refunds money')).toEqual([])
    put('e', { startedAt: 4 }, { 'notes.md': '- **haystack** in my notes' })
    expect(searchMeetings('haystack')).toEqual([{ id: 'e', n: 1, where: 'notes', text: 'haystack in my notes' }])
    const long = 'x '.repeat(100) + 'needle ' + 'y '.repeat(100)
    put('c', { startedAt: 3 }, { 'summary.md': long })
    expect(searchMeetings('needle')[0].text).toMatch(/^…x x .*needle.*…$/)
  })
})

describe('asking across meetings', () => {
  it('is a read-only chat in the meetings folder over the meetings picked, and refuses ids that are not meetings', () => {
    put('a', {})
    const c = askChat(['a'], 'Acme', model)
    expect(c).toMatchObject({ projectId: '', mode: 'review', cwd: join(fake.home, 'those-guys', 'meetings'), meetingsAsk: { scope: 'Acme', ids: ['a'] } })
    expect(() => askChat(['../x'], 'All', model)).toThrow(/gone/)
  })
})

describe('briefs', () => {
  const ms = [
    { id: 'old', startedAt: 1, label: 'Acme', event: ev('s1@google.com@1', ['ana@acme.com']) },
    { id: 'series', startedAt: 2, event: ev('s1@google.com@2', ['bob@other.com']) },
    { id: 'label', startedAt: 3, label: 'acme' },
    { id: 'guest', startedAt: 4, event: ev('s9@4', ['ana@acme.com']) },
    { id: 'personal', startedAt: 5, label: 'Personal' },
  ] as any[]
  it('relate to the same recurring event first, then the label (not Personal), then a guest in common, before the meeting only', () => {
    expect(previous(ms, { key: 's1@google.com@9', label: 'Acme', emails: [] }, 10)?.id).toBe('series')
    expect(previous(ms, { key: 'new@9', label: 'ACME', emails: ['ana@acme.com'] }, 10)?.id).toBe('label')
    expect(previous(ms, { key: 'new@9', emails: ['Ana@acme.com'] }, 10)?.id).toBe('guest')
    expect(previous(ms, { key: 'new@9', label: 'Personal', emails: [] }, 10)).toBeUndefined()
    expect(previous(ms, { key: 's1@google.com@9', emails: [] }, 2)?.id).toBe('old')
  })
  it('read what is open from actions.json, else the summary’s action items', () => {
    expect(actionItems('# X\n## Decisions\n- no\n## Action items\n- **Bruno Lima:** Send the agenda. Today.\n- **Team**: go through the drafts\n* Ana to send the deck\n\n## Open questions\n- why?')).toEqual([
      { text: 'Send the agenda. Today.', owner: 'Bruno Lima' },
      { text: 'go through the drafts', owner: 'Team' },
      { text: 'Ana to send the deck' },
    ])
    expect(actionItems('## Próximos passos\n1. Revisar o PR')).toEqual([{ text: 'Revisar o PR' }])
    expect(actionItems('## Overview\n- nothing to do')).toEqual([])
    put('m', {}, { 'summary.md': '## Action items\n- **Ana:** deck', 'actions.json': JSON.stringify({ open: [{ text: ' Send tiers ', owner: 'Gabriel', due: '' }, { owner: 'no text' }] }) })
    expect(openItems('m')).toEqual({ known: true, items: [{ text: 'Send tiers', owner: 'Gabriel', due: undefined }] })
    put('n', {}, { 'summary.md': '## Action items\n- **Ana:** deck', 'actions.json': 'not json' })
    expect(openItems('n')).toEqual({ known: false, items: [{ text: 'deck', owner: 'Ana' }] })
  })
  it('ticked ones stay in actions.json but leave what is open; home lists the latest of a thread, yours marked', () => {
    const me = userInfo().username
    put('w1', { startedAt: 1, label: 'Acme' }, { 'summary.md': 's', 'actions.json': JSON.stringify({ open: [{ text: 'Old' }] }) })
    put('w2', { startedAt: 2, label: 'Acme' }, { 'summary.md': 's', 'actions.json': JSON.stringify({ open: [{ text: 'Old' }, { text: 'Deck', owner: `Ana, ${me}` }, { text: 'Tiers', owner: 'Bob' }] }) })
    setDone('w2', 0, true)
    expect(JSON.parse(readFileSync(join(fake.home, 'those-guys/meetings/w2/actions.json'), 'utf8')).open[0]).toMatchObject({ text: 'Old', done: true, doneAt: expect.any(Number) })
    expect(openItems('w2').items.map((x) => x.text)).toEqual(['Deck', 'Tiers'])
    expect(openActions().map((x) => [x.id, x.i, x.text, x.mine])).toEqual([['w2', 1, 'Deck', true], ['w2', 2, 'Tiers', false]]) // w1's were carried into w2
    setDone('w2', 0, false)
    expect(openItems('w2').items.map((x) => x.text)).toEqual(['Old', 'Deck', 'Tiers'])
    expect(fake.sent.filter(([ch]) => ch === 'meetings:changed')).toHaveLength(2)
    setDone('w1', 0, true) // ticked where it was agreed: the copy w2 carried on is done too
    expect(openItems('w2').items.map((x) => x.text)).toEqual(['Deck', 'Tiers'])
  })
  it('open questions are items too; deleted ones stay in the file as gone, and an edited bullet keeps the questions', () => {
    put('q', {}, { 'summary.md': '## Action items\n- deck\n## Open questions\n- why?', 'actions.json': JSON.stringify({ open: [{ text: 'deck' }, { text: 'why?', question: true }] }) })
    expect(storedItems('q')).toMatchObject([{ text: 'deck', i: 0 }, { text: 'why?', question: true, i: 1 }])
    expect(getMeeting('q').actions!.some((x) => x.earlier)).toBe(false) // more items than bullets, but not an old file's earlier ones
    setGone('q', 0, true)
    expect(storedItems('q')).toMatchObject([{ text: 'why?', i: 1 }])
    expect(JSON.parse(readFileSync(join(fake.home, 'those-guys/meetings/q/actions.json'), 'utf8')).open[0]).toMatchObject({ text: 'deck', gone: true })
    setGone('q', 0, false)
    saveSummary('q', '## Action items\n- the deck\n## Open questions\n- why?')
    expect(storedItems('q')).toMatchObject([{ text: 'the deck' }, { text: 'why?', question: true }])
  })
  it('a summary without actions.json ticks into one; its action bullets edited are actions.json’s', () => {
    put('o', {}, { 'summary.md': '## Action items\n- **Ana:** deck\n- tiers' })
    expect(getMeeting('o').actions).toEqual([{ text: 'deck', owner: 'Ana', i: 0 }, { text: 'tiers', i: 1 }])
    setDone('o', 1, true)
    expect(openItems('o')).toEqual({ known: true, items: [{ text: 'deck', owner: 'Ana' }] })
    put('e', {}, { 'summary.md': '## Action items\n- **Ana:** send the deck\n- tiers', 'actions.json': JSON.stringify({ open: [{ text: 'Send deck', owner: 'Ana', due: '2026-10-23', done: true }, { text: 'Tiers', at: '00:01:00' }, { text: 'Old', earlier: true }] }) })
    saveSummary('e', '## Action items\n- **Ana:** send the deck\n- CHANGED tiers')
    expect(storedItems('e')).toMatchObject([{ text: 'Send deck', due: '2026-10-23', done: true }, { text: 'CHANGED tiers', at: '00:01:00' }, { text: 'Old', earlier: true }])
    expect(getMeeting('e').meta.edited).toBe(true)
  })
  it('an older actions.json, its earlier items after this meeting\'s and unflagged, keeps them all when one bullet changes', () => {
    const open = [{ text: 'Remove the old labels', owner: 'Bruno Lima', due: '2026-10-16 (start)', done: true }, { text: 'Send the tracker link', owner: 'Carla Reis' }, ...Array.from({ length: 8 }, (_, k) => ({ text: `Earlier ${k}`, due: '2026-10-14' }))]
    put('k', {}, { 'summary.md': '## Action items\n- Bruno Lima: check the tracker\n- Carla Reis: send the link\n\n## From earlier\n- Earlier 0', 'actions.json': JSON.stringify({ open }) })
    expect(getMeeting('k').actions!.filter((x) => x.earlier)).toHaveLength(8)
    saveSummary('k', '## Action items\n- Bruno Lima: check the tracker daily\n- Carla Reis: send the link\n\n## From earlier\n- Earlier 0')
    const now = storedItems('k')!
    expect(now).toHaveLength(10)
    expect(now[0]).toMatchObject({ text: 'check the tracker daily', owner: 'Bruno Lima', due: '2026-10-16 (start)', done: true })
    expect(now[1]).toMatchObject({ text: 'Send the tracker link', owner: 'Carla Reis' })
    expect(now.slice(2).every((x) => x.earlier && x.due === '2026-10-14')).toBe(true)
  })
  it('for an event: the last related summarized meeting and what was left open', () => {
    put('weekly-1', { title: 'Weekly', startedAt: 500, event: ev('w@google.com@500') }, { 'summary.md': '## Action items\n- **Ana:** deck' })
    put('weekly-2', { title: 'Weekly', startedAt: 800, event: ev('w@google.com@800') }) // not summarized
    expect(brief({ ...ev('w@google.com@1000') })).toMatchObject({ id: 'weekly-1', title: 'Weekly', startedAt: 500, known: false, items: [{ text: 'deck', owner: 'Ana' }] })
    expect(brief(ev('other@1000'))).toBeNull()
    put('acme', { title: 'Acme', startedAt: 600, event: ev('a@600', ['bob@x.com', 'ana@acme.com']) }, { 'summary.md': '## Action items\n- send it' })
    expect(brief(ev('other@1000', ['bob@x.com']))).toBeNull() // a colleague (your own domain) relates nothing
    expect(brief(ev('other@1000', ['bob@x.com', 'ANA@acme.com']))).toMatchObject({ id: 'acme' })
  })
  it('the summary is told what was open after the last related meeting', async () => {
    put('weekly-1', { title: 'Weekly 1', startedAt: 1, label: 'Acme' }, { 'summary.md': 's', 'actions.json': JSON.stringify({ open: [{ text: 'Send tiers', owner: 'Gabriel' }] }) })
    put('weekly-2', { title: 'Weekly 2', startedAt: 2, label: 'Acme' })
    summarize('weekly-2', model)
    await tick()
    expect(fake.messages[0]).toMatch(/still open after the last related meeting \("Weekly 1"\):\n- Send tiers · Gabriel\n[\s\S]*"From earlier:"[\s\S]*"earlier": true/)
    summarize('weekly-1', model)
    await tick()
    expect(fake.messages[1]).not.toMatch(/From earlier/)
  })
})

describe('bug: personal-email guests never relate meetings', () => {
  it('a guest on the same public email domain as the account (gmail.com) still relates two meetings', () => {
    const mine = (key: string) => ({ ...ev(key, ['ana@gmail.com'], 'Personal'), account: 'me@gmail.com' })
    put('ana-1', { title: 'Ana', startedAt: 500, label: 'Personal', event: mine('a1@500') }, { 'summary.md': '## Action items\n- **Ana:** send the photos' })
    expect(brief({ ...mine('a2@1000'), start: 1000 })).toMatchObject({ id: 'ana-1' })
  })
})

describe('summarized on its own once it stops', () => {
  const recorded = async (title: string, label?: string) => {
    const m = startMeeting(title, 'en-US', undefined, label)
    const p = fake.procs.at(-1)
    say(p, { t: 'seg', who: 'them', text: 'Hello.', final: true, began: m.startedAt + 1000 })
    await tick()
    return { m, p, dir: join(fake.home, 'those-guys', 'meetings', m.id) }
  }

  it('off unless turned on; short ones and skipped labels are left out', async () => {
    const a = await recorded('Off')
    a.p.emit('close', 0)
    expect(getMeeting(a.m.id).meta.auto).toBeUndefined()
    fake.prefs = { autoSummary: true }
    const b = await recorded('Short')
    b.p.emit('close', 0)
    expect(getMeeting(b.m.id).meta.auto).toEqual({ skipped: 'short' }) // under 2 minutes
    fake.prefs = { autoSummary: true, summaryMin: 0, summarySkip: ['Personal'] }
    const c = await recorded('Doctor', 'Personal')
    c.p.emit('close', 0)
    expect(getMeeting(c.m.id).meta.auto).toEqual({ skipped: 'label' })
    expect(fake.messages).toEqual([])
  })

  it('after the delay, with the picked agent; the wait clears once summary.md is written, and says why when it is not', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    fake.prefs = { autoSummary: true, summaryMin: 0, summaryDelay: 30, summaryModel: { accountId: 'a1', model: 'm', effort: 'low' } }
    const { m, p, dir } = await recorded('Plan')
    fake.onSend = () => writeFileSync(join(dir, 'summary.md'), '# Plan')
    p.emit('close', 0)
    expect(getMeeting(m.id).meta.auto?.at).toBe(Date.now() + 30_000)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(fake.created).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(fake.fired.map(([e]) => e)).toContain('meeting-summary')
    expect(fake.created.at(-1)).toMatchObject({ model: { effort: 'low' }, meetingId: m.id })
    expect(getMeeting(m.id).meta.auto).toBeUndefined()

    fake.prefs.summaryDelay = 0
    const again = await recorded('Nothing')
    fake.onSend = null // the agent writes nothing
    again.p.emit('close', 0)
    await vi.advanceTimersByTimeAsync(0)
    expect(getMeeting(again.m.id).meta.auto?.error).toMatch(/without writing/)
  })

  it('a quit leaves it waiting, and the next launch runs it (with the default agent when none was picked)', async () => {
    fake.prefs = { autoSummary: true, summaryMin: 0 }
    const { m, p } = await recorded('Late')
    const quit = stopAll()
    p.emit('close', 0)
    await quit
    expect(getMeeting(m.id).meta.auto?.at).toBeLessThanOrEqual(Date.now())
    expect(fake.messages).toEqual([])
    const { 'autoSummaries.json': mine } = local.files
    local.files = {} // as if sync had brought the meeting in: another computer's isn't this one's to run
    const n = fake.created.length
    resumeAutos()
    expect(fake.created).toHaveLength(n)
    local.files = { 'autoSummaries.json': mine }
    resumeAutos()
    expect(fake.created.at(-1)).toMatchObject({ model: { accountId: 'a1', model: 'm', effort: 'high' }, meetingId: m.id })
    skipAuto(m.id) // over: a synced meeting.json that says it waits again doesn't run it a second time
    expect(local.files['autoSummaries.json']).toEqual([])
  })
})

describe('in person: one microphone, the names put on afterwards', () => {
  it('lines are Room while it records; once stopped an agent says who said what, only people in the room are named, and a line can be set by hand', async () => {
    fake.prefs = { name: 'Gabriel', autoSummary: true, summaryMin: 0, summaryDelay: 600 }
    const m = startMeeting('Planning', 'en-US', undefined, undefined, undefined, undefined, ['Ana Souza', ' Rafael* Lima?', 'Ana Souza'])
    expect(m.room).toEqual(['Ana Souza', 'Rafael Lima'])
    const p = fake.procs.at(-1), dir = join(fake.home, 'those-guys', 'meetings', m.id)
    const text = () => readFileSync(join(dir, 'transcript.md'), 'utf8')
    say(p, { t: 'seg', who: 'me', text: 'Ana, is it still failing?', final: true, began: m.startedAt + 1000 })
    say(p, { t: 'seg', who: 'them', text: 'Yes.', final: true, began: m.startedAt + 2000 })
    say(p, { t: 'seg', who: 'me', text: 'I can take it.', final: true, began: m.startedAt + 3000 })
    say(p, { t: 'seg', who: 'me', text: 'Fine.', final: true, began: m.startedAt + 4000 })
    await tick()
    expect(text()).toContain('**Room** [00:00:01]: Ana, is it still failing?')
    expect(text()).not.toMatch(/\*\*(Me|Them)\*\*/)
    fake.onSend = () => writeFileSync(join(dir, 'speakers.json'), JSON.stringify({ lines: [
      { at: '00:00:02', who: 'ana souza', sure: true, why: 'asked by name' },
      { at: '00:00:03', who: 'Gabriel', sure: false, or: 'Rafael Lima', why: 'takes the work' },
      { at: '00:00:04', who: 'Carla', sure: true }, // nobody in the room
    ] }))
    p.emit('close', 0)
    expect(getMeeting(m.id).meta.named).toBe('running')
    expect(getMeeting(m.id).meta.auto).toBeUndefined() // the summary's wait starts once the names are on
    await tick()
    expect(fake.messages[0]).toMatch(/In the room: Gabriel \(the user\), Ana Souza, Rafael Lima/)
    expect(text()).toMatch(/\*\*Room\*\* \[00:00:01\][\s\S]*\*\*Ana Souza\*\* \[00:00:02\]: Yes\.[\s\S]*\*\*Gabriel\?\*\* \[00:00:03\][\s\S]*\*\*Room\*\* \[00:00:04\]/)
    const got = getMeeting(m.id)
    expect(got.meta).toMatchObject({ named: 'done', auto: { at: expect.any(Number) } })
    expect(got.who).toEqual({ people: ['Gabriel', 'Ana Souza', 'Rafael Lima'], why: { '00:00:02': { why: 'asked by name' }, '00:00:03': { why: 'takes the work', or: 'Rafael Lima' }, '00:00:04': {} } })
    setSpeaker(m.id, '00:00:03', 'Rafael Lima')
    setSpeaker(m.id, '00:00:02', 'Mallory') // not in the room: nobody in particular
    expect(text()).toMatch(/\*\*Room\*\* \[00:00:02\]: Yes\.[\s\S]*\*\*Rafael Lima\*\* \[00:00:03\]: I can take it\./)
  })
  it('a call stays Me and Them, and nobody is asked for names', async () => {
    const m = startMeeting('Call', 'en-US')
    const p = fake.procs.at(-1)
    say(p, { t: 'seg', who: 'me', text: 'Hi.', final: true, began: m.startedAt + 1000 })
    await tick()
    p.emit('close', 0)
    await tick()
    expect(getMeeting(m.id).transcript).toContain('**Me** [00:00:01]: Hi.')
    expect(getMeeting(m.id).who).toBeUndefined()
    expect(fake.messages).toEqual([])
  })
  it('summarized by hand before its names are on: the names first, then the summary reads them', async () => {
    const m = startMeeting('Sync', 'en-US', undefined, undefined, undefined, undefined, ['Ana Souza'])
    const p = fake.procs.at(-1), dir = join(fake.home, 'those-guys', 'meetings', m.id)
    say(p, { t: 'seg', who: 'me', text: 'Hello.', final: true, began: m.startedAt + 1000 })
    await tick()
    const quit = stopAll() // no names on a quit
    p.emit('close', 0)
    await quit
    fake.onSend = () => writeFileSync(join(dir, fake.messages.length === 1 ? 'speakers.json' : 'summary.md'), fake.messages.length === 1 ? '{"lines":[{"at":"00:00:01","who":"Ana Souza"}]}' : '# Sync')
    summarize(m.id, model)
    await tick()
    expect(fake.messages).toHaveLength(2)
    expect(fake.messages[1]).toMatch(/in person[\s\S]*In the room: .*Ana Souza/)
    expect(getMeeting(m.id).transcript).toContain('**Ana Souza** [00:00:01]: Hello.')
    expect(getMeeting(m.id).summary).toBe('# Sync')
  })
})

describe('sharing', () => {
  it('a meeting goes out as one file and comes in on another computer: your lines under your name, on the event picked, replaced when imported again', () => {
    fake.prefs = { meetAudio: false, name: 'Gabriel' }
    const m = startMeeting('Retro', 'pt-BR', undefined, 'Acme')
    fake.procs[0].emit('close', 0)
    const dir = join(fake.home, 'those-guys', 'meetings', m.id)
    writeFileSync(join(dir, 'transcript.md'), '# Retro\n\n' + transcriptLine('me', 3000, 'Bora.') + transcriptLine('them', 7000, 'Saiu.'))
    writeFileSync(join(dir, 'summary.md'), '# Retro\n\nO deploy atrasou.\n\n## Action items\n\n- Pedro: pipeline\n')
    writeFileSync(join(dir, 'notes.md'), 'só meu')
    const f = exportMeeting(m.id)
    expect(f.name).toBe('retro.md')
    expect(f.text).toContain('**Gabriel** [00:00:03]: Bora.')
    expect(f.text).not.toContain('só meu')
    expect(exportMeeting(m.id, true).text).toContain('## Notas de Gabriel\n\nsó meu')

    expect(importInfo(f.text)).toMatchObject({ title: 'Retro', by: 'Gabriel', lines: 2, summary: true, dup: undefined })
    const ev = { key: 'k@1', title: 'Retro', start: m.startedAt, end: m.startedAt + 3_600_000, label: 'Initech', attendees: [] } as any
    const got = importMeeting(f.text, ev)
    expect(got.id).not.toBe(m.id) // a meeting of its own, beside the one recorded here
    expect(got).toMatchObject({ title: 'Retro', lang: 'pt-BR', startedAt: m.startedAt, label: 'Initech', from: { name: 'Gabriel', id: m.id }, event: { key: 'k@1' } })
    const doc = getMeeting(got.id)
    expect(doc.transcript).toContain('**Gabriel** [00:00:03]: Bora.\n\n**Them** [00:00:07]: Saiu.')
    expect(doc.summary).toBe('# Retro\n\nO deploy atrasou.\n\n## Action items\n\n- Pedro: pipeline\n')
    expect(doc.actions).toEqual([{ text: 'pipeline', owner: 'Pedro', i: 0 }])

    setLabel(got.id, 'Mine')
    setDone(got.id, 0, true) // ticked here
    expect(importInfo(f.text).dup).toBe(got.id)
    importMeeting(f.text) // the same file again: nothing done here is lost
    expect(storedItems(got.id)![0]).toMatchObject({ text: 'pipeline', done: true })
    const again = importMeeting(f.text.replace('O deploy atrasou.', 'Mudou.'))
    expect(again).toMatchObject({ id: got.id, label: 'Mine', event: { key: 'k@1' } })
    expect(getMeeting(got.id).summary).toContain('Mudou.')
    expect(storedItems(got.id)![0]).toMatchObject({ text: 'pipeline', done: true }) // its summary changed, the item didn't
    expect(() => importMeeting(f.text.slice(0, f.text.indexOf('# Retro')))).toThrow(/shared from/) // cut short after its header: the good one stays
    expect(getMeeting(got.id).transcript).toContain('Bora.')
    importMeeting(f.text.replace(/## Summary[\s\S]*?(?=<!-- those-guys:transcript)/, '## Summary\n\n')) // shared again without a summary: the old one isn't this file's
    expect(getMeeting(got.id).summary).toBe('')
    expect(storedItems(got.id)).toBeNull()
    expect(listMeetings()).toHaveLength(2)
    expect(() => importMeeting('# just notes')).toThrow(/shared from/)
  })
})

describe('INDEX.md', () => {
  it('lists every meeting on a line under what a folder holds: found by its name though its folder is just "meeting", rewritten only when something changed', () => {
    const ev = { key: 'k@1', title: 'Kickoff', start: 0, end: 1, attendees: [{ email: 'ana.souza@acme.com' }, { email: 'x@acme.com', name: 'Bo Li' }] } as any
    const a = startMeeting('', 'en-US', undefined, 'Acme', ev) // untitled: its folder is …-meeting
    fake.procs[0].emit('close', 0)
    renameMeeting(a.id, 'Pricing | Q4\nplan')
    const dir = join(fake.home, 'those-guys', 'meetings')
    writeFileSync(join(dir, a.id, 'summary.md'), '# Pricing\n')
    const imported = importMeeting('---\nthose-guys: meeting/1\nid: z\ntitle: Retro\nstart: 2026-11-20T13:00:00Z\nlanguage: pt-BR\nshared_by: Pedro\n---\n\n<!-- those-guys:summary -->\n## Summary\n\n<!-- those-guys:transcript -->\n## Transcript\n\n**Pedro** [00:00:01]: Oi.\n')
    writeIndex()
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8')
    expect(index).toContain('Each folder has meeting.json (')
    const lines = index.split('\n').filter((l) => l.startsWith('- '))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(new RegExp(`^- \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d, 1 min · \\*\\*Pricing \\| Q4 plan\\*\\* · label: Acme · with: Ana Souza, Bo Li · folder: ${a.id} · has: summary\\.md, transcript\\.md$`))
    expect(a.id).toMatch(/-meeting$/)
    expect(lines[1]).toContain(`**Retro** · shared by: Pedro · folder: ${imported.id} · has: transcript.md`)
    expect(listMeetings()).toHaveLength(2) // the index isn't a meeting
    const at = statSync(join(dir, 'INDEX.md')).mtimeMs
    writeIndex()
    expect(statSync(join(dir, 'INDEX.md')).mtimeMs).toBe(at)
  })
})

describe('joinWav', () => {
  const wav = (pcm: number[], extra = false) => {
    const chunks = [Buffer.from('fmt '), Buffer.alloc(4), Buffer.alloc(16), ...(extra ? [Buffer.from('FLLR'), Buffer.from([3, 0, 0, 0]), Buffer.alloc(4)] : []), Buffer.from('data'), Buffer.alloc(4), Buffer.from(pcm)]
    const b = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), ...chunks])
    b.writeUInt32LE(16, 16)
    b.writeUInt32LE(pcm.length, b.indexOf('data') + 4)
    b.writeUInt32LE(b.length - 8, 4)
    return b
  }
  it('keeps the first header, joins every one’s samples, fixes the sizes', () => {
    const out = joinWav([wav([1, 2], true), wav([3, 4, 5, 6])])
    const at = out.indexOf('data')
    expect(out.readUInt32LE(at + 4)).toBe(6)
    expect([...out.subarray(at + 8)]).toEqual([1, 2, 3, 4, 5, 6])
    expect(out.readUInt32LE(4)).toBe(out.length - 8)
  })
})

it('publishes only confirmed recording transitions and new final files', async () => {
  const seen: PublicEvent[] = []
  await events.start()
  events.subscribe((e) => { seen.push(e) })
  const scope = { scope: 'all' as const, projects: [], providers: [], workflows: [] }
  const m = startMeeting('Private title', 'en-US')
  const first = fake.procs[0]
  expect(events.snapshot(scope).data).toMatchObject({ meeting_active: false })
  for (const s of ['recording', 'recording', 'paused', 'paused']) say(first, { t: 'status', s })
  await tick()
  expect(events.snapshot(scope).data).toMatchObject({ meeting_active: true, meeting_paused: true })
  say(first, { t: 'status', s: 'recording' })
  say(first, { t: 'seg', text: 'secret', final: false, began: m.startedAt })
  stopMeeting()
  expect(events.snapshot(scope).data).toMatchObject({ meeting_active: true })
  first.emit('close', 0)
  expect(events.snapshot(scope).data).toMatchObject({ meeting_active: false })
  for (const code of [null, 1, 0]) {
    resumeMeeting(m.id)
    const proc = fake.procs.at(-1)
    say(proc, { t: 'status', s: 'recording' })
    say(proc, { t: 'seg', text: 'secret', final: true, began: m.startedAt })
    await tick()
    proc.emit('close', code, code === null ? 'SIGKILL' : null)
  }
  summarize(m.id, model)
  await tick()
  fake.onSend = () => writeFileSync(join(fake.home, 'those-guys', 'meetings', m.id, 'summary.md'), '# Private summary')
  summarize(m.id, model)
  await tick()
  await events.stop()
  expect(seen.map((e) => e.event)).toEqual(['meeting.started', 'meeting.paused', 'meeting.resumed', 'meeting.ended',
    'meeting.started', 'meeting.ended', 'meeting.started', 'meeting.ended', 'meeting.started', 'meeting.ended',
    'meeting.transcript_ready', 'meeting.summary_ready'])
  expect(seen[5].data).toMatchObject({ status: 'stopped', reason: 'signal' })
  expect(seen[7].data).toMatchObject({ status: 'failed' })
  const starts = seen.filter((e) => e.event === 'meeting.started')
  expect(new Set(starts.map((e) => e.data.meeting_id)).size).toBe(1)
  expect(new Set(starts.map((e) => e.data.recording_id)).size).toBe(4)
  expect(JSON.stringify(seen)).not.toMatch(/private|secret/i)
})
