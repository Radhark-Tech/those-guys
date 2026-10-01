import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ home: '', procs: [] as any[], sent: [] as [string, any][], fired: [] as [string, string][], created: [] as any[], messages: [] as string[], onSend: null as null | (() => void) }))
vi.mock('electron', () => ({ app: { isPackaged: false }, shell: { trashItem: vi.fn() }, Notification: { isSupported: () => false }, BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>()
  return { ...fs, existsSync: (p: string) => p.endsWith('meetingd/meetingd') || fs.existsSync(p) } // the helper "is built"
})
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: vi.fn(() => {
    const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { write: vi.fn() }, kill: vi.fn(), exitCode: null })
    fake.procs.push(p)
    return p
  }),
}))
vi.mock('./chats', () => ({
  send: (ch: string, payload: unknown) => void fake.sent.push([ch, payload]),
  getChat: (id: string) => ({ meta: fake.created.find((c) => c.id === id) }),
  markDone: vi.fn(),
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
  fireMeeting: (e: string, dir: string) => void fake.fired.push([e, dir]),
}))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
vi.mock('./log', () => ({ log: () => {} }))
import { getMeeting, listMeetings, meetingChat, startMeeting, stopMeeting, summarize, current } from './meetings'
import { transcriptLine } from '../shared/types'

const model = { accountId: 'a1', model: 'm', effort: 'high' }
const say = (p: any, ev: object) => p.stdout.write(JSON.stringify(ev) + '\n')
const tick = () => new Promise((r) => setTimeout(r, 5))

beforeEach(() => {
  fake.home = mkdtempSync(join(tmpdir(), 'tg-meet-'))
  Object.assign(fake, { procs: [], sent: [], fired: [], created: [], messages: [], onSend: null })
})

describe('transcript lines', () => {
  it('stamp the time since the meeting started', () => {
    expect(transcriptLine('them', 723_400, 'olá')).toBe('**Them** [00:12:03]: olá\n\n')
    expect(transcriptLine('me', -5, 'hi')).toBe('**Me** [00:00:00]: hi\n\n')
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
    say(p, { t: 'seg', who: 'them', text: 'Bom', final: false })
    say(p, { t: 'seg', who: 'them', text: 'Bom dia.', final: true })
    say(p, { t: 'seg', who: 'me', text: '', final: true })
    await tick()
    expect(current()).toEqual({ id: m.id, status: 'recording' })
    const { transcript } = getMeeting(m.id)
    expect(transcript).toMatch(/^# Weekly Sync\n\n_.* · Português_\n\n\*\*Them\*\* \[00:00:0\d\]: Bom dia\.\n\n$/)
    expect(fake.sent.filter(([c]) => c === 'meeting:segment').map(([, s]) => [s.final, s.text.trim()])).toEqual([[false, 'Bom'], [true, expect.stringMatching(/Bom dia/)], [true, '']])

    stopMeeting()
    expect(p.stdin.write).toHaveBeenCalledWith('stop\n')
    p.emit('close', 0)
    expect(current()).toBeNull()
    expect(listMeetings()[0].endedAt).toBeGreaterThanOrEqual(m.startedAt)
    expect(fake.fired).toEqual([['meeting-transcript', join(fake.home, 'those-guys', 'meetings', m.id)]])
    expect(fake.sent).toContainEqual(['meeting:state', { id: m.id, status: 'stopped', error: undefined }])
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
    expect(getMeeting(m.id).meta.chatIds).toEqual({ live, summary: sum })
    await tick()
    expect(fake.messages[0]).toMatch(/summary\.md .* in English/)
    expect(fake.fired).toEqual([]) // the agent wrote nothing

    fake.onSend = () => writeFileSync(join(dir, 'summary.md'), '# Plan') // this time the agent writes it
    const again = summarize(m.id, model)
    expect(again).toBe(sum)
    await tick()
    expect(fake.fired).toEqual([['meeting-summary', dir]])
  })

  it('refuse ids that are not meetings', () => {
    expect(() => meetingChat('../../etc', model, 'live')).toThrow(/gone/)
    expect(existsSync(join(fake.home, 'etc'))).toBe(false)
  })
})
