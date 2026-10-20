import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ home: '', procs: [] as any[], sent: [] as [string, any][], fired: [] as [string, string][], created: [] as any[], messages: [] as string[], titles: [] as [string, string][], firedAs: [] as string[], onSend: null as null | (() => void), screen: 'denied' }))
vi.mock('../sidecar/host', () => ({
  app: { packaged: false, resources: '' }, desktop: { trash: vi.fn() }, notify: () => {}, Window: { all: () => [] },
  permissions: { status: () => fake.screen }, // Screen Recording: not allowed unless a test says so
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
vi.mock('./workflows', async () => ({
  home: () => join(fake.home, 'those-guys'),
  slug: (s: string, f: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || f,
  fireMeeting: async (e: string, dir: string) => {
    fake.fired.push([e, dir])
    fake.firedAs.push(JSON.parse((await import('node:fs')).readFileSync(join(dir, 'meeting.json'), 'utf8')).title) // the name workflows see
  },
}))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
vi.mock('./quick', () => ({ meetingOn: vi.fn(), meetingOff: vi.fn() }))
vi.mock('./log', () => ({ log: () => {} }))
import { actionItems, askChat, brief, getMeeting, listMeetings, meetingChat, nameFrom, openItems, pauseMeeting, previous, saveNotes, saveSnapshot, searchMeetings, setLabel, setMeetingMic, snapshotPath, resumeMeeting, startMeeting, stopMeeting, summarize, current } from './meetings'
import { transcriptLine } from '../shared/types'
import { spawn } from 'node:child_process'

const model = { accountId: 'a1', model: 'm', effort: 'high' }
const say = (p: any, ev: object) => p.stdout.write(JSON.stringify(ev) + '\n')
const tick = () => new Promise((r) => setTimeout(r, 5))

beforeEach(() => {
  fake.home = mkdtempSync(join(tmpdir(), 'tg-meet-'))
  Object.assign(fake, { procs: [], sent: [], fired: [], created: [], messages: [], titles: [], firedAs: [], onSend: null, screen: 'denied' })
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
    say(p, { t: 'seg', who: 'them', text: 'Bom', final: false, began: m.startedAt + 2000 })
    say(p, { t: 'seg', who: 'them', text: 'Bom dia.', final: true, began: m.startedAt + 2000 })
    say(p, { t: 'seg', who: 'me', text: '', final: true, began: m.startedAt + 3000 })
    await tick()
    expect(current()).toEqual({ id: m.id, status: 'recording', mic: '' })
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

describe('snapshots', () => {
  it('watch the call while recording: its shots and both ⌘ ones are passed on, listed and served by name only', async () => {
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
    await saveSnapshot(new Uint8Array([1]))
    const sent = fake.sent.filter(([c]) => c === 'meeting:snapshot').map(([, s]) => s)
    expect(sent).toEqual([{ id: m.id, file: '00-01-05.jpg' }, { id: m.id, file: expect.stringMatching(/^00-00-0\d\.jpg$/), manual: true }])
    expect(getMeeting(m.id).snapshots).toEqual([sent[1].file, '00-01-05.jpg'])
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
    expect(current()).toEqual({ id: m.id, status: 'paused', mic: '' })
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
    expect(actionItems('# X\n## Decisions\n- no\n## Action items\n- **Gabriel Panza:** Apply the override. Today.\n- **Team**: go through the PRs\n* Ana to send the deck\n\n## Open questions\n- why?')).toEqual([
      { text: 'Apply the override. Today.', owner: 'Gabriel Panza' },
      { text: 'go through the PRs', owner: 'Team' },
      { text: 'Ana to send the deck' },
    ])
    expect(actionItems('## Próximos passos\n1. Revisar o PR')).toEqual([{ text: 'Revisar o PR' }])
    expect(actionItems('## Overview\n- nothing to do')).toEqual([])
    put('m', {}, { 'summary.md': '## Action items\n- **Ana:** deck', 'actions.json': JSON.stringify({ open: [{ text: ' Send tiers ', owner: 'Gabriel', due: '' }, { owner: 'no text' }] }) })
    expect(openItems('m')).toEqual({ known: true, items: [{ text: 'Send tiers', owner: 'Gabriel', due: undefined }] })
    put('n', {}, { 'summary.md': '## Action items\n- **Ana:** deck', 'actions.json': 'not json' })
    expect(openItems('n')).toEqual({ known: false, items: [{ text: 'deck', owner: 'Ana' }] })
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
    expect(fake.messages[0]).toMatch(/still open after the last related meeting \("Weekly 1"\):\n- Send tiers · Gabriel\n[\s\S]*"From earlier"[\s\S]*actions\.json/)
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
