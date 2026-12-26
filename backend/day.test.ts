import { describe, expect, it } from 'vitest'
import { dayStart, eventsOf, favoritesOf, nextOf, promptsOf, sessionsOf, turnReader, turnsOf, usageOf, type Turn } from './day'

const NOW = new Date(2026, 11, 25, 13, 35).getTime()
const at = (ago: number, h: number, m = 0) => new Date(2026, 11, 25 - ago, h, m).getTime()
const log = (...e: object[]) => e.map((x) => JSON.stringify(x)).join('\n') + '\n'

describe('the day a phone shows', () => {
  it('lists open sessions, and survives a damaged workspace', () => {
    const panes = { 1: { sid: 1, kind: 'chat', chatId: 'a' }, 2: { sid: 2, kind: 'shell' }, 3: { sid: 3, kind: 'chat', chatId: 'b' } }
    const ws = { panes, sessions: [{ id: 's1', name: 'Search', panes: [1, 2, 99] }, { id: 's2', name: 'Old', panes: [3], done: true }, { id: 's3', name: 'Empty', panes: [] }, null, { id: 4 }] }
    expect(sessionsOf('p', ws)).toEqual([{ id: 's1', pid: 'p', name: 'Search', chats: ['a'], shells: 1 }])
    for (const bad of [null, {}, { sessions: {} }, { sessions: [{ id: 's', name: 'n', panes: [1] }] }]) expect(sessionsOf('p', bad)).toEqual([])
  })
  it('finds the chats of favorite sessions, done ones too', () => {
    const panes = { 1: { sid: 1, kind: 'chat', chatId: 'a' }, 2: { sid: 2, kind: 'shell' }, 3: { sid: 3, kind: 'chat', chatId: 'b' } }
    expect(favoritesOf({ panes, sessions: [{ id: 's1', panes: [1, 2, 99], favorite: true, done: true }, { id: 's2', panes: [3] }, null, { favorite: true }] })).toEqual(['a'])
    for (const bad of [null, {}, { sessions: {} }, { sessions: [{ favorite: true, panes: [1] }] }]) expect(favoritesOf(bad)).toEqual([])
  })
  it('joins the calendar with what was recorded, by name only', () => {
    const ev = (key: string, start: number, more = {}) => ({ key, title: key, start, end: start + 1800e3, color: '#123', attendees: [{ email: 'ana.souza@x.co' }], account: '', calendarId: '', id: key, editable: true, ...more })
    const m = (id: string, startedAt: number, more = {}) => ({ id, title: id, lang: 'en-US', startedAt, endedAt: startedAt + 60e3, chatIds: { summary: 'c' }, ...more })
    const events = [ev('later', at(0, 16), { meetUrl: 'https://meet.google.com/x' }), ev('standup', at(0, 10), { meetUrl: 'javascript:alert(1)' }), ev('tomorrow', at(-1, 0)), ev('yesterday', at(1, 23))] as any
    const got = eventsOf(NOW, events, [m('rec', at(0, 10, 1), { event: { key: 'standup' } }), m('hall', at(0, 12), { room: ['Leo'], chatIds: {} }), m('notes', at(0, 16), { prep: true, event: { key: 'later' } }), m('old', at(1, 12))] as any, () => 2)
    expect(got.map((e) => [e.key, e.meeting, e.todos, e.url, e.who])).toEqual([
      ['standup', 'rec', 2, undefined, ['Ana Souza']],
      ['hall', 'hall', undefined, undefined, ['Leo']],
      ['later', undefined, undefined, 'https://meet.google.com/x', ['Ana Souza']],
    ])
    expect(JSON.stringify(got)).not.toContain('@')
    const later = [ev('next week', at(-8, 9)), ev('last', at(-7, 23)), ...events, ...[2, 3, 4, 5].map((d) => ev(`in ${d}`, at(-d, 9)))] as any
    expect(nextOf(NOW, later).map((e) => e.key)).toEqual(['tomorrow', 'in 2', 'in 3', 'in 4', 'in 5'])
    expect(nextOf(NOW, later.slice(0, 2)).map((e) => e.key)).toEqual(['last'])
    expect(nextOf(NOW, events)[0]).toEqual({ key: 'tomorrow', title: 'tomorrow', start: at(-1, 0), end: at(-1, 0, 30), color: '#123', who: ['Ana Souza'] })
  })
  it('counts a turn without the time it waited for an answer, and not one cut off', () => {
    const t = at(0, 9)
    const text = log(
      { t: 'turn_end', tokens: 5, ts: t - 9 }, // imported: no start
      { t: 'turn_start', accountId: 'x', ts: t - 5 }, // a crash
      { t: 'turn_start', accountId: 'a', ts: t }, { t: 'text', text: '{"t":"turn_end"}', ts: t },
      { t: 'permission', reqId: 'r', ts: t + 1000 }, { t: 'question', reqId: 'q', ts: t + 2000 }, { t: 'permission_done', reqId: 'r', ts: t + 50_000 }, { t: 'question_done', reqId: 'q', ts: t + 60_000 },
      { t: 'question', reqId: 'async', questionItemId: 'i', ts: t + 61_000 },
      { t: 'turn_end', tokens: 700, ts: t + 63_000 },
    ) + '{"t":"turn_start","accountId":'
    expect(turnsOf(text, 'p', 0)).toEqual([{ at: t + 63_000, tokens: 700, ms: 4000, account: 'a', pid: 'p' }])
    expect(turnsOf(text, 'p', t + 64_000)).toEqual([])
  })
  it('adds up the day, the week, and what is usual by this time', () => {
    const turn = (when: number, tokens: number, account = 'a', pid = 'p'): Turn => ({ at: when, tokens, ms: 1000, account, pid })
    const turns = [turn(at(0, 9), 100), turn(at(0, 9), 100), turn(at(0, 9, 30), 50, 'b', 'gone'), turn(at(0, 11), 0), turn(at(1, 8), 60), turn(at(1, 20), 900), turn(at(3, 13), 40), turn(at(7, 10), 7), turn(at(7, 20), 3), turn(at(13, 1), 1), turn(at(14, 23), 5000), turn(NOW + 1, 9)]
    const u = usageOf(turns, NOW, (a) => (a === 'a' ? 'claude' : ''), [at(0, 1), at(6, 1), at(9, 1)], (pid) => (pid === 'p' ? 'tidepool' : undefined))
    expect(u.days).toHaveLength(7)
    expect(u.days[6]).toEqual({ at: dayStart(NOW), tokens: 150, turns: 3, ms: 3000, prs: 1, agents: { claude: 100, '': 50 }, projects: { p: 100, gone: 50 } }) // the fork's copy counts once
    expect(u.days.map((d) => d.tokens)).toEqual([0, 0, 0, 40, 0, 960, 150])
    expect(u.days.map((d) => d.prs)).toEqual([1, 0, 0, 0, 0, 0, 1])
    expect([u.hours[9], u.hours[11], u.hours.reduce((a, b) => a + b)]).toEqual([150, 0, 150])
    expect(u.usual).toBe(Math.round((60 + 40 + 7) / 3)) // days with nothing written don't pull it down
    expect(u.before).toBe(8) // same length as this week so far: not the 7th day's evening
    expect(u.names).toEqual({ p: 'tidepool' })
    expect(usageOf([], NOW, () => '', null, () => '').days[0]).not.toHaveProperty('prs')
    expect(usageOf([turn(at(0, 9), 100, 'a', 'p'), turn(at(0, 9), 30, 'a', 'q')], NOW, () => 'claude', null, () => '').days[6].tokens).toBe(130) // two chats, the same millisecond
  })
  it('reads a log again only once it changed', async () => {
    const t = at(0, 9), end = (tokens: number, ts: number) => log({ t: 'turn_start', accountId: 'a', ts: ts - 1000 }, { t: 'turn_end', tokens, ts })
    const files: Record<string, { at: number; text: string }> = { a: { at: t, text: end(5, t) }, old: { at: at(20, 9), text: end(9, at(20, 9)) }, b: { at: t, text: end(7, t + 1) } }
    const reads: string[] = []
    const read = turnReader((f) => ({ at: files[f]?.at ?? 0, size: files[f]?.text.length ?? 0 }), async (f) => (reads.push(f), files[f].text))
    const logs = ['a', 'old', 'b', 'gone'].map((file) => ({ file, pid: file }))
    const sum = async () => (await read(logs, dayStart(NOW, 13))).reduce((n, x) => n + x.tokens, 0)
    expect(await sum()).toBe(12)
    expect(await sum()).toBe(12)
    expect(reads).toEqual(['a', 'b'])
    files.a = { at: t + 5000, text: files.a.text + end(1, t + 5000) }
    expect(await sum()).toBe(13)
    expect(reads).toEqual(['a', 'b', 'a'])
  })
  it('lists what the person wrote, each once and the newest first', () => {
    const a = log({ t: 'user', text: 'fix the tests', ts: 1 }, { t: 'text', text: 'done', ts: 2 }, { t: 'user', text: ' again ', ts: 5 })
    const b = log({ t: 'user', text: 'fix the tests', ts: 9 }, { t: 'user', text: 'x'.repeat(4001), ts: 10 }, { t: 'user', text: '  ', ts: 11 }) + '{"t":"user","text":'
    expect(promptsOf([a, b])).toEqual(['fix the tests', 'again'])
    expect(promptsOf([a, b], 1)).toEqual(['fix the tests'])
  })
})
