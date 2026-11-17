import { describe, it, expect, vi, beforeEach } from 'vitest'

const fake = vi.hoisted(() => ({ chats: [] as any[], busy: false, sent: [] as string[] }))
vi.mock('./chats', () => ({
  allChats: () => fake.chats,
  getChat: (id: string) => ({ meta: fake.chats.find((m) => m.id === id) }),
  update: (id: string, p: any) => Object.assign(fake.chats.find((m) => m.id === id), p),
  isBusy: () => fake.busy,
  sendSafe: (_id: string, text: string) => void fake.sent.push(text),
  knownSessions: () => new Set(),
}))
vi.mock('./accounts', () => ({ listAccounts: () => [] }))
import { jobsFrom, tick } from './sessionLoops'

const at = (iso: string) => Date.parse(iso)
const line = (ts: string, content: object[], extra: object = {}) => JSON.stringify({ timestamp: ts, message: { content }, ...extra })
const use = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input })
const got = (id: string, text: string, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content: text, is_error })

describe('jobsFrom', () => {
  const t0 = '2026-11-12T12:00:00Z'
  const made = (id: string, input: object, ts = t0) => [line(ts, [use(`u${id}`, 'CronCreate', input)]), line(ts, [got(`u${id}`, `Scheduled recurring job ${id} (Every 10 minutes).`)])]

  it('keeps live jobs, drops cancelled, failed, expired and pre-start ones', () => {
    const lines = [
      ...made('aaaa1111', { cron: '*/10 * * * *', prompt: 'check CI' }),
      ...made('bbbb2222', { cron: '*/5 * * * *', prompt: 'gone' }),
      line(t0, [use('d1', 'CronDelete', { id: 'bbbb2222' })]), line(t0, [got('d1', 'Cancelled job bbbb2222.')]),
      line(t0, [use('e1', 'CronCreate', { cron: 'bad', prompt: 'x' })]), line(t0, [got('e1', 'Invalid cron', true)]),
      ...made('cccc3333', { cron: '*/10 * * * *', prompt: 'old' }, '2026-11-01T00:00:00Z'),
    ]
    const jobs = jobsFrom(lines, at('2026-11-10T00:00:00Z'), at('2026-11-12T13:00:00Z'))
    expect(jobs.map((j) => [j.id, j.prompt, j.recurring])).toEqual([['aaaa1111', 'check CI', true]])
    expect(jobsFrom(lines, 0, at('2026-11-20T13:00:00Z'))).toEqual([]) // past 7 days
  })

  it('drops a one-shot once it fired; keeps the latest wakeup until stopped', () => {
    const lines = [line(t0, [use('o', 'CronCreate', { cron: '30 12 12 11 *', prompt: 'once', recurring: false })]), line(t0, [got('o', 'Scheduled one-shot task 1234abcd (x).')])]
    expect(jobsFrom(lines, 0, at('2026-11-12T12:05:00Z')).map((j) => j.id)).toEqual(['1234abcd'])
    expect(jobsFrom(lines, 0, at('2026-11-12T23:00:00Z'))).toEqual([]) // 12:30 local has passed whatever the zone
    const wake = [line(t0, [use('w', 'ScheduleWakeup', { delaySeconds: 600, prompt: '/loop watch' })]), line(t0, [got('w', 'ok')])]
    expect(jobsFrom(wake, 0, at('2026-11-12T12:05:00Z'))[0]).toMatchObject({ prompt: '/loop watch', at: at(t0) + 600_000 })
    const stop = [...wake, line(t0, [use('s', 'ScheduleWakeup', { stop: true })]), line(t0, [got('s', 'ok')])]
    expect(jobsFrom(stop, 0, at('2026-11-12T12:05:00Z'))).toEqual([])
  })
})

describe('tick', () => {
  beforeEach(() => { fake.sent = []; fake.busy = false })
  const now = new Date(2026, 10, 12, 12, 10)

  it('sends a due prompt when idle, keeps recurring jobs and drops one-shots', () => {
    fake.chats = [{ id: 'c', crons: [{ id: 'r', prompt: 'check', cron: '*/10 * * * *', recurring: true, createdAt: now.getTime() - 60_000 }, { id: 'w', prompt: '<<autonomous-loop-dynamic>>', at: now.getTime() - 1, recurring: false, createdAt: 0 }] }]
    tick(now)
    expect(fake.sent).toEqual(['check']) // one per tick, as the CLI queues
    tick(now) // same minute: the cron doesn't match twice; the wakeup goes now
    expect(fake.sent).toEqual(['check', '/loop'])
    expect(fake.chats[0].crons.map((c: any) => c.id)).toEqual(['r'])
  })

  it('waits for a busy chat, then sends once', () => {
    fake.chats = [{ id: 'c', crons: [{ id: 'r', prompt: 'check', cron: '*/10 * * * *', recurring: true, createdAt: now.getTime() }] }]
    fake.busy = true
    tick(now)
    expect(fake.sent).toEqual([])
    fake.busy = false
    tick(new Date(now.getTime() + 60_000))
    tick(new Date(now.getTime() + 120_000))
    expect(fake.sent).toEqual(['check'])
  })
})
