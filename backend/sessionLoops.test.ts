import { describe, it, expect, vi, beforeEach } from 'vitest'

const fake = vi.hoisted(() => ({ chats: [] as any[], busy: false, sent: [] as string[], notes: [] as string[] }))
vi.mock('./chats', () => ({
  allChats: () => fake.chats,
  getChat: (id: string) => ({ meta: fake.chats.find((m) => m.id === id) }),
  update: (id: string, p: any) => Object.assign(fake.chats.find((m) => m.id === id), p),
  isBusy: () => fake.busy,
  sendSafe: (_id: string, text: string) => void fake.sent.push(text),
  noteIn: (_id: string, text: string) => void fake.notes.push(text),
  shippedIn: (_id: string, text: string, shipped: { pr: number }) => void fake.notes.push(`${text} shipped:${shipped.pr}`),
  knownSessions: () => new Set(),
}))
vi.mock('./accounts', () => ({ listAccounts: () => [] }))
vi.mock('./log', () => ({ log: () => {} }))
import { jobsFrom, snapOf, tick, unwatch, watch, watchStep, watchTick } from './sessionLoops'
import { reactionOf } from '../shared/types'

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

describe("/ship's watch", () => {
  const pr = (o: object = {}) => ({ state: 'OPEN', headRefOid: 'a1', mergeable: 'MERGEABLE', statusCheckRollup: [{ conclusion: 'SUCCESS' }], reviews: [], comments: [], ...o })
  const even = new Date(2026, 10, 23, 12, 2)

  it('reads checks, conflicts and comments from gh', () => {
    expect(snapOf(pr())).toEqual({ state: 'OPEN', head: 'a1', ci: 'ok', conflict: false, notes: 0, checks: [{ name: '', st: 'ok' }] })
    expect(snapOf(pr({ statusCheckRollup: [{ name: 'lint', conclusion: 'FAILURE' }, { context: 'ci/build', state: 'PENDING' }] })).checks).toEqual([{ name: 'lint', st: 'fail' }, { name: 'ci/build', st: 'run' }])
    expect(snapOf(pr({ statusCheckRollup: [{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }] })).ci).toBe('pending')
    expect(snapOf(pr({ statusCheckRollup: [{ status: 'IN_PROGRESS' }, { conclusion: 'FAILURE' }] })).ci).toBe('fail')
    expect(snapOf(pr({ statusCheckRollup: [] })).ci).toBe('')
    expect(snapOf(pr({ mergeable: 'CONFLICTING', comments: [{}], reviews: [{ state: 'APPROVED' }, { state: 'CHANGES_REQUESTED' }] }))).toMatchObject({ conflict: true, notes: 2 })
    // a bot's comments and reviews count only when the watch was told to read that bot
    const bot = (login: string) => ({ author: { __typename: 'Bot', login } })
    const talk = pr({ comments: [bot('coderabbitai'), bot('github-actions'), { author: { __typename: 'User', login: 'ana' } }], reviews: [{ state: 'COMMENTED', ...bot('coderabbitai') }] })
    expect(snapOf(talk).notes).toBe(1)
    expect(snapOf(talk, ['coderabbitai']).notes).toBe(3)
    // anybody can comment on a public repo: only people who can push to it wake the chat
    const by = (authorAssociation: string) => ({ authorAssociation, author: { __typename: 'User', login: 'x' } })
    expect(snapOf(pr({ comments: [by('NONE'), by('CONTRIBUTOR'), by('MEMBER')], reviews: [{ state: 'COMMENTED', ...by('FIRST_TIME_CONTRIBUTOR') }, { state: 'COMMENTED', ...by('OWNER') }] })).notes).toBe(2)
  })

  it('wakes for what changed, not for what its own turn did', () => {
    const ok = snapOf(pr())
    const red = { ...ok, ci: 'fail' as const }
    expect(watchStep(ok, { ...ok, state: 'MERGED' })).toEqual({ end: 'merged' })
    expect(watchStep(ok, { ...ok, state: 'CLOSED' })).toEqual({ end: 'closed' })
    expect(watchStep(ok, ok)).toEqual({})
    expect(watchStep(ok, red).wake).toEqual(['checks are failing'])
    expect(watchStep(red, red)).toEqual({}) // it couldn't fix it: no second turn for the same head
    expect(watchStep(ok, { ...ok, conflict: true, notes: 2 }).wake).toEqual(['it conflicts with the base branch', '2 new comments or reviews'])
    expect(watchStep({ ...ok, ci: 'pending' }, ok)).toEqual({ ready: true })
    // after a turn: its replies and push are where the watch goes on from, but a new head that already fails is news
    expect(watchStep(red, { ...ok, head: 'b2', ci: 'pending', notes: 3 }, true)).toEqual({})
    expect(watchStep(red, { ...red, head: 'b2' }, true).wake).toEqual(['checks are failing'])
    // the first look: red checks get a turn, green ones a line
    expect(watchStep(undefined, red).wake).toEqual(['checks are failing'])
    expect(watchStep(undefined, { ...ok, notes: 4 })).toEqual({ ready: true })
  })

  it("a pull request not checked out here: every turn on it only reads", async () => {
    fake.sent = []; fake.busy = false
    fake.chats = [{ id: 'r', title: 'x' }]
    watch('r', '/elsewhere', { number: 59, url: 'https://github.com/o/r/pull/59' }, undefined, [], true)
    await watchTick(new Date(2026, 10, 23, 12, 2), async () => ({ state: 'OPEN', headRefOid: 'a', mergeable: 'MERGEABLE', statusCheckRollup: [{ conclusion: 'FAILURE' }], reviews: [], comments: [] }))
    expect(fake.sent[0]).toContain("Never clone it, check it out, edit, commit, push or comment")
    unwatch('r')
  })

  it("a pull request given by its URL: its worktree goes when the watch ends, and the checkout's branch never moved", async () => {
    const { execFileSync } = await import('node:child_process')
    const { mkdtempSync, existsSync, realpathSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-watch-')))
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root }).toString().trim()
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'one'); git('branch', 'feat')
    const dir = join(root, '..', `${root.split('/').at(-1)}-pr-7`)
    git('worktree', 'add', '-q', '--detach', dir, 'feat')
    fake.notes = []
    fake.chats = [{ id: 'c', title: 'x', dirs: [dir] }]
    watch('c', root, { number: 7, url: 'u' }, { dir, branch: 'feat' })
    tick(even) // any other write of the chat's jobs keeps it
    expect(existsSync(dir)).toBe(true)
    expect(unwatch('c')).toBe(7)
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false))
    await vi.waitFor(() => expect(fake.chats[0].dirs).toBeUndefined())
    expect(git('symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(fake.notes).toEqual([])
  })

  it('looks every two minutes at idle chats, sends a turn, says ready, and ends at the merge', async () => {
    fake.sent = []; fake.notes = []; fake.busy = false
    fake.chats = [{ id: 'c', title: 'x' }]
    watch('c', '/repo', { number: 7, url: 'u' })
    let now: object = pr({ statusCheckRollup: [{ status: 'IN_PROGRESS' }] })
    expect(fake.chats[0].crons[0].watch.readOnly).toBeUndefined()
    const view = async () => now
    await watchTick(new Date(2026, 10, 23, 12, 1), view) // an odd minute
    expect(fake.chats[0].crons[0].watch.snap).toBeUndefined()
    await watchTick(even, view)
    expect(fake.chats[0].crons[0].watch).toMatchObject({ pr: 7, passes: 0, snap: { ci: 'pending' } })
    expect(fake.chats[0].crons[0].watch.fresh).toBeUndefined()
    now = pr({ statusCheckRollup: [{ conclusion: 'FAILURE' }] })
    fake.busy = true
    await watchTick(even, view)
    expect(fake.sent).toEqual([])
    fake.busy = false
    await watchTick(even, view)
    expect(fake.sent).toHaveLength(1)
    expect(fake.sent[0]).toContain('#7')
    expect(fake.chats[0].crons[0].watch).toMatchObject({ passes: 1, fresh: true, log: ['checks are failing'] })
    tick(even) // the timed jobs' tick leaves it alone
    expect(fake.sent).toHaveLength(1)
    now = pr({ headRefOid: 'b2' })
    await watchTick(even, view)
    expect(fake.notes.at(-1)).toContain('Merging is yours')
    now = pr({ state: 'MERGED' })
    await watchTick(even, view)
    expect(fake.notes.at(-1)).toContain('merged')
    expect(fake.notes.at(-1)).toContain('shipped:7') // the chat offers a fresh start under it
    expect(fake.chats[0].crons).toBeUndefined()
    expect(unwatch('c')).toBeUndefined()
  })
})

describe('reactions', () => {
  it('takes only the fixed set, with or without the variation selector', () => {
    expect(reactionOf(' 👍 ')).toBe('👍')
    expect(reactionOf('\u2764')).toBe('❤️')
    expect(reactionOf('🔥')).toBeUndefined()
    expect(reactionOf('👍 done')).toBeUndefined()
  })
})
