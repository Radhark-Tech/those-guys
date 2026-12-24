import { describe, it, expect, vi, beforeEach } from 'vitest'
import { tmpdir } from 'node:os'

const fake = vi.hoisted(() => ({ accounts: [] as any[], limits: {} as Record<string, any>, prefs: {} as Record<string, any>, state: {} as Record<string, any>, workflows: [] as any[], tasks: [] as any[], chats: [] as any[], started: [] as string[], chat: null as any, runs: [] as any[], sent: [] as string[], created: null as any, live: false, cheap: '' as string | Error, runPatches: [] as any[], sentTo: [] as string[] }))
vi.mock('../sidecar/host', () => ({ notify: () => {} }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => ({ id, provider: id === 'agy' ? 'antigravity' : 'claude' }), listAccounts: () => fake.accounts }))
vi.mock('./agents/models', () => ({ resolveModel: (_a: unknown, m: string) => ({ model: m }) }))
vi.mock('./agents/turn', () => ({ oneTurn: async () => '' }))
vi.mock('./chats', () => ({ getLimits: () => fake.limits, send: () => {}, allChats: () => fake.chats, getChat: () => fake.chat ?? { entries: [] }, update: (_id: string, p: any) => { fake.runPatches.push(p.loop); if (fake.chat?.meta) fake.chat.meta.loop = p.loop }, noteIn: () => {}, refreshLimits: async () => {}, cheapOnce: async () => { if (fake.cheap instanceof Error) throw fake.cheap; return fake.cheap }, createChat: (p: string, _m: unknown, _mode: unknown, o: any) => o.loop ? (fake.started.push(o.loop.item.ref), fake.live && (fake.chat = { meta: { ...o, model: { accountId: 'a' } }, entries: [] }), { id: o.loop.item.ref }) : ((fake.created = { projectId: p, ...o }), { id: 'fu' }), runsOf: () => fake.runs, sendSafe: (_id: string, text: string) => void fake.sent.push(text), titleOf: (x: string) => x.split('\n')[0], cwdOfChat: () => '/p/api', interrupt: () => {}, isBusy: () => false, sendMessage: async (_id: string, text: string) => void fake.sentTo.push(text), showApp: () => false }))
vi.mock('./inbox', () => ({ addInbox: () => {}, clearRun: () => {} }))
vi.mock('./look', () => ({ getPrefs: () => fake.prefs }))
vi.mock('./log', () => ({ log: () => {} }))
vi.mock('./platform', () => ({ execIn: async () => ({ stdout: '', stderr: '' }) }))
vi.mock('./ship', () => ({ openDraftPr: async () => '' }))
vi.mock('./store', () => ({ load: () => fake.state, save: (_n: string, d: any) => void (fake.state = d) }))
vi.mock('./tasks', () => ({ trackerIssue: async () => null, trackerIssues: async () => ({ tasks: fake.tasks, errors: {} }) }))
vi.mock('./workflows', () => ({ releaseWorkflow: (id: string) => void fake.workflows.forEach((w) => w.id === id && delete w.held), home: () => (fake.live ? process.env.TMPDIR ?? '/tmp' : '/h'), listWorkflows: () => fake.workflows, projectIdFor: () => undefined, slug: (s: string) => s, UNATTENDED: () => '', workspaceOf: (id: string) => `/h/w/${id}`, pathOfRemote: (k: string) => void ((fake as any).remotes ??= []).push(k) }))
vi.mock('./worktrees', () => ({ loopTree: async () => '/tree' }))
vi.mock('./brain', () => ({ learn: () => {}, used: () => {} }))
vi.mock('./slack', () => ({ noPing: (s: string) => s }))
vi.mock('./sync', () => ({ gh: async (...args: string[]) => (((fake as any).ghArgs = args), JSON.stringify(fake.tasks)) }))
import { followUpRuns, gate, keepGoing, parseVerdict, pollSources, rise, runLoop, shareOf, slackMatches, startNow, startRun, takeOver } from './loops'
import type { LoopRun, LoopSource, Workflow } from '../shared/types'

const H = 3_600_000
const w = { id: 'bugs', pct5h: 10, pctWeek: 3 } as Workflow
const run = { loopId: 'bugs', turn: 2, max: 12, status: 'running' } as LoopRun
const reading = (five: number, week: number, reset = Date.now() + 2 * H) => {
  fake.limits = { 'a:five_hour': { utilization: five / 100, resetsAt: reset / 1000 }, 'a:seven_day': { utilization: week / 100, resetsAt: (reset + 100 * H) / 1000 } }
}

describe('the check after a turn', () => {
  it('is met only when every check holds and the command passed', () => {
    const v = parseVerdict('Sure: {"checks": [true, true], "met": true, "reason": "done", "did": "fixed it", "flags": ["It touched a migration", "made up"]}', ['a', 'b'], ['It touched a migration'])
    expect(v).toMatchObject({ met: true, impossible: false, reason: 'done', did: 'fixed it', flags: ['It touched a migration'], checks: [{ text: 'a', ok: true }, { text: 'b', ok: true }] })
    expect(parseVerdict('{"checks": [true, false], "met": true}', ['a', 'b'], []).met).toBe(false)
    expect(parseVerdict('{"checks": [true], "met": true}', ['a'], [], { ok: false, tail: 'Exit 1' }).met).toBe(false)
  })
  it('reads a broken answer as not met, with a reason', () => {
    const v = parseVerdict('no json here', ['a'], [])
    expect(v.met).toBe(false)
    expect(v.reason).toBeTruthy()
    expect(parseVerdict('{"met": false, "impossible": true, "reason": "needs a key"}', [], []).impossible).toBe(true)
  })
})

describe('plan budget', () => {
  beforeEach(() => ((fake.state = {}), (fake.prefs = {})))
  it("counts a turn as what the reading rose by, or all of it in a new window", () => {
    const reset = Date.now() + H
    expect(rise({ u: 40, reset }, { u: 43.5, reset: reset + 60_000 })).toBe(3.5)
    expect(rise({ u: 40, reset }, { u: 2, reset: reset + 5 * H })).toBe(2)
    expect(rise(null, { u: 2, reset })).toBe(0)
    expect(shareOf({ reset, used: 6 }, { u: 50, reset })).toBe(6)
    expect(shareOf({ reset, used: 6 }, { u: 50, reset: reset + 5 * H })).toBe(0)
  })
  it("waits for the reset once the loop has used its share, unless forced", () => {
    reading(30, 20)
    expect(gate(w, run, 'a')).toBeNull()
    fake.state = { bugs: { usage: { 'a:five_hour': { reset: Date.now() + 2 * H, used: 10 } } } }
    const g = gate(w, run, 'a')
    expect(g?.status).toBe('waiting')
    expect(g?.resumeAt).toBeGreaterThan(Date.now())
    expect(gate(w, run, 'a', true)).toBeNull()
  })
  it('keeps the room above the line for you unless you start it anyway, and pauses at the turn limit', () => {
    reading(85, 20)
    expect(gate(w, run, 'a')?.status).toBe('waiting')
    expect(gate(w, run, 'a', true)).toBeNull()
    fake.prefs = { loopRoom5h: 90 }
    expect(gate(w, run, 'a')).toBeNull()
    reading(10, 95)
    expect(gate(w, run, 'a')?.status).toBe('waiting')
    expect(gate(w, run, 'a', true)).toBeNull()
    reading(10, 10)
    expect(gate(w, { ...run, turn: 12 }, 'a')?.status).toBe('paused')
  })
  it('has only turns to go by on an account without plan readings', () => {
    fake.limits = {}
    expect(gate(w, run, 'a')).toBeNull()
  })
})

describe('a Slack message starting a run', () => {
  const react: LoopSource = { kind: 'slack', types: [], projects: [], on: 'react', emoji: ':robot_face:', channels: ['#bugs'], who: 'me' }
  const r = { type: 'reaction_added', user: 'U1', reaction: 'robot_face', item: { type: 'message', channel: 'C1', ts: '1.1' } }
  it('takes your own reaction, with that emoji, in its channels', () => {
    expect(slackMatches(react, r, 'bugs', 'U1')).toBe(true)
    expect(slackMatches(react, r, 'BUGS', 'U1')).toBe(true)
    expect(slackMatches(react, { ...r, user: 'U2' }, 'bugs', 'U1')).toBe(false)
    expect(slackMatches(react, r, 'bugs')).toBe(false) // who you are isn't known yet
    expect(slackMatches(react, { ...r, reaction: 'eyes' }, 'bugs', 'U1')).toBe(false)
    expect(slackMatches(react, r, 'eng', 'U1')).toBe(false)
    expect(slackMatches({ ...react, who: 'anyone', channels: [] }, { ...r, user: 'U2' }, 'eng', 'U1')).toBe(true)
  })
  it('tells mentions, new messages and DMs apart, and skips bots, edits and thread replies', () => {
    const msg: LoopSource = { kind: 'slack', types: [], projects: [], on: 'message', channels: [], who: 'anyone' }
    const m = { type: 'message', user: 'U2', text: 'it broke', channel: 'C1', ts: '2.2' }
    expect(slackMatches(msg, m, 'bugs')).toBe(true)
    expect(slackMatches(msg, { ...m, bot_id: 'B1' }, 'bugs')).toBe(false)
    expect(slackMatches(msg, { ...m, subtype: 'message_changed' }, 'bugs')).toBe(false)
    expect(slackMatches(msg, { ...m, thread_ts: '1.0' }, 'bugs')).toBe(false)
    expect(slackMatches(msg, { ...m, channel: 'D1', channel_type: 'im' }, '')).toBe(false)
    expect(slackMatches({ ...msg, on: 'dm' }, { ...m, channel: 'D1', channel_type: 'im' }, '')).toBe(true)
    expect(slackMatches({ ...msg, on: 'mention' }, { ...m, type: 'app_mention' }, 'bugs')).toBe(true)
    expect(slackMatches({ kind: 'jira', types: [], projects: [] }, m, 'bugs')).toBe(false)
    // unless it says anyone, only you start it
    for (const on of ['message', 'mention'] as const) expect(slackMatches({ ...msg, on, who: undefined }, { ...m, type: on === 'mention' ? 'app_mention' : 'message' }, 'bugs', 'U1')).toBe(false)
  })
})

describe('polling a tracker', () => {
  const tix = ['A-1', 'A-2', 'A-3'].map((ref) => ({ ref, title: ref, url: '', source: 'jira', kind: 'Bug', project: 'A' }))
  const loop = (more: Partial<Workflow>) => ({ id: 'bugs', name: 'Bugs', enabled: true, projects: [], model: { accountId: 'a', model: 'm', effort: 'low' }, mode: 'auto', source: { kind: 'jira', types: [], projects: [] }, ...more }) as unknown as Workflow
  const touched = () => [...fake.started, ...((fake.state.bugs?.skipped ?? []) as { ref: string }[]).map((x) => x.ref)].sort()
  beforeEach(() => { fake.state = {}; fake.tasks = tix; fake.chats = []; fake.started = [] })

  it('only marks the tickets already there on its first look', async () => {
    fake.workflows = [loop({})]
    await pollSources()
    expect(touched()).toEqual([])
    expect(fake.state.bugs.seen).toEqual(['A-1', 'A-2', 'A-3'])
  })
  it('with backlog, runs them too, bar one it ran already, and only once', async () => {
    fake.workflows = [loop({ backlog: true })]
    fake.state = { bugs: { primed: true, seen: ['A-1', 'A-2', 'A-3'] } }
    fake.chats = [{ id: 'c', loop: { loopId: 'bugs', item: { ref: 'A-2' } } }]
    await pollSources()
    expect(touched()).toEqual(['A-1', 'A-3'])
    fake.started = []
    fake.state.bugs.skipped = []
    await pollSources()
    expect(touched()).toEqual([])
  })
})

describe('polling GitHub', () => {
  const pr = (number: number) => ({ number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, body: '', repository: { nameWithOwner: 'o/r' } })
  const loop = (event: string) => ({ id: 'gh', name: 'GH', enabled: true, projects: [], model: { accountId: 'a', model: 'm', effort: 'low' }, mode: 'auto', source: { kind: 'github', types: [], projects: [], event, repos: ['o/r'] } }) as unknown as Workflow
  const touched = () => [...fake.started, ...((fake.state.gh?.skipped ?? []) as { ref: string }[]).map((x) => x.ref)] // a run that can't make its folder here is listed as skipped
  beforeEach(() => { fake.state = {}; fake.chats = []; fake.started = [] })

  it('runs on each new PR once, never on one its own run opened', async () => {
    fake.workflows = [loop('pr')]
    fake.tasks = [pr(1)]
    await pollSources() // the first look only marks
    fake.tasks = [pr(3), pr(2), pr(1)]
    fake.chats = [{ id: 'c', loop: { loopId: 'gh', pr: 'https://github.com/o/r/pull/3' } }]
    await pollSources()
    await pollSources()
    expect(touched()).toEqual(['o/r#2'])
  })
  it("holds a stranger's PR for your OK, and starts it with its own prompt once you give it", async () => {
    const by = (n: number, authorAssociation: string, type = 'User', login = `u${n}`) => ({ ...pr(n), authorAssociation, author: { login, type } })
    fake.live = true
    try {
      const go = async (x: object, source = {}) => {
        fake.chat = null; fake.runPatches = []; fake.sentTo = []; fake.state = { gh: { primed: true, seen: [] } }; fake.chats = []
        const w = loop('pr'); fake.workflows = [{ ...w, projects: [tmpdir()], prompt: 'Review it', source: { ...w.source, ...source } }]
        fake.tasks = [x]
        await pollSources()
        await new Promise((r) => setTimeout(r, 5))
        return { sent: fake.sentTo.length, held: !!fake.chat?.meta?.loop?.held, untrusted: !!fake.chat?.meta?.untrusted }
      }
      expect(await go(by(1, 'MEMBER'))).toEqual({ sent: 1, held: false, untrusted: false })
      expect(await go(by(2, 'CONTRIBUTOR', 'Bot', 'dependabot[bot]'))).toEqual({ sent: 1, held: false, untrusted: false })
      expect(await go(by(3, 'NONE'), { authors: ['u3'] })).toEqual({ sent: 1, held: false, untrusted: false }) // you named them
      expect(await go(by(4, 'NONE'))).toEqual({ sent: 0, held: true, untrusted: true })
      expect(fake.chat.meta.loop.status).toBe('paused')
      fake.prefs = {}
      reading(85, 20) // your OK comes while the account is past the room kept for you: the prompt waits with the run
      keepGoing('o/r#4')
      await new Promise((r) => setTimeout(r, 5))
      expect(fake.sentTo).toEqual([])
      expect(fake.chat.meta.loop).toMatchObject({ status: 'waiting', held: expect.stringMatching(/^Review it/) })
      startNow('o/r#4')
      await new Promise((r) => setTimeout(r, 5))
      expect(fake.sentTo).toHaveLength(1)
      expect(fake.sentTo[0]).toMatch(/^Review it/)
      expect(fake.chat.meta.loop.held).toBeUndefined()
    } finally {
      fake.live = false
      fake.chat = null
      fake.limits = {}
    }
  })
  it("starts no second run on a stranger's PR that changes while the first waits for your OK", async () => {
    const at = (updatedAt: string) => ({ ...pr(1), updatedAt, authorAssociation: 'NONE', author: { login: 'u1', type: 'User' } })
    fake.workflows = [loop('updated')]
    fake.state = { gh: { primed: true, seen: [] } }
    fake.tasks = [at('t1')]
    await pollSources()
    expect(touched()).toEqual(['o/r#1'])
    fake.chats = [{ id: 'c', loop: { loopId: 'gh', status: 'paused', held: 'Review it', item: { ref: 'o/r#1' } } }]
    fake.tasks = [at('t2')]
    await pollSources()
    expect(touched()).toEqual(['o/r#1'])
  })
  it('run by hand, a loop changed on another computer is in use again and starts with its prompt', async () => {
    fake.live = true
    try {
      const w = { ...loop('pr'), projects: [tmpdir()], prompt: 'Review it', held: true as true | undefined }
      fake.workflows = [w]; fake.tasks = [pr(1)]; fake.sentTo = []; fake.chat = null; fake.limits = {}
      await runLoop('gh', 'o/r#1')
      await new Promise((r) => setTimeout(r, 5))
      expect(w.held).toBeUndefined()
      expect(fake.sentTo[0]).toMatch(/^Review it/)
    } finally {
      fake.live = false
      fake.chat = null
    }
  })
  it('skips an item when the model that judges "only if" fails', async () => {
    fake.state = { gh: { primed: true, seen: [] } }
    fake.workflows = [{ ...loop('checks'), onlyIf: 'small' }]
    fake.tasks = [pr(9)]
    fake.cheap = new Error('overloaded')
    try { await pollSources() } finally { fake.cheap = '' }
    expect(fake.started).toEqual([])
    expect(fake.state.gh.skipped).toHaveLength(1)
    fake.state = { gh: { primed: true, seen: [] } }
    fake.accounts = [{ provider: 'claude' }] // Claude was asked, and its call ended with no answer
    try { await pollSources() } finally { fake.accounts = [] }
    expect(fake.started).toEqual([])
    expect(fake.state.gh.skipped).toHaveLength(1)
  })
  it('runs again when checks fail again after passing', async () => {
    fake.workflows = [loop('checks')]
    fake.state = { gh: { primed: true, seen: [] } }
    for (const now of [[pr(1)], [pr(1)], [], [pr(1)]]) { fake.tasks = now; await pollSources() }
    expect(touched()).toEqual(['o/r#1', 'o/r#1'])
  })
  it('waits for a run still at work on the same PR, and finds the project whatever the case of its name', async () => {
    fake.workflows = [loop('checks')]
    fake.state = { gh: { primed: true, seen: [] } }
    fake.tasks = [pr(1)]
    fake.chats = [{ id: 'c', loop: { loopId: 'gh', status: 'running', item: { ref: 'o/r#1' } } }]
    await pollSources()
    expect(touched()).toEqual([])
    fake.chats = [{ id: 'c', loop: { loopId: 'gh', status: 'met', item: { ref: 'o/r#1' } } }]
    fake.tasks = [{ ...pr(1), repository: { nameWithOwner: 'Org/Repo' } }]
    await pollSources()
    expect(touched()).toEqual(['Org/Repo#1'])
    expect((fake as any).remotes).toContain('github.com/org/repo')
  })
  it('runs on each change to a PR, but not on changes its own run made', async () => {
    const at = (number: number, updatedAt: string) => ({ ...pr(number), updatedAt })
    fake.workflows = [loop('updated')]
    fake.tasks = [at(1, 't1'), at(2, 't1')]
    await pollSources() // the first look only marks
    expect((fake as any).ghArgs).toContain('--sort=updated')
    fake.tasks = [at(1, 't2'), at(2, 't1')]
    await pollSources()
    expect(touched()).toEqual(['o/r#1'])
    fake.chats = [{ id: 'c', loop: { loopId: 'gh', status: 'running', item: { ref: 'o/r#1' } } }]
    fake.tasks = [at(1, 't3'), at(2, 't1')] // the run pushes
    await pollSources()
    fake.chats = [{ id: 'c', loop: { loopId: 'gh', status: 'met', item: { ref: 'o/r#1' } } }]
    fake.tasks = [at(1, 't4'), at(2, 't1')] // and replies as it ends
    await pollSources()
    expect(touched()).toEqual(['o/r#1'])
    fake.tasks = [at(1, 't5'), at(2, 't2')] // someone else, later
    await pollSources()
    expect(touched().sort()).toEqual(['o/r#1', 'o/r#1', 'o/r#2'])
  })
  it('keeps only the labels and authors asked for, and hands the free query to GitHub after --', async () => {
    const tagged = (number: number, label: string, login: string) => ({ ...pr(number), labels: [{ name: label }], author: { login } })
    fake.workflows = [{ ...loop('pr'), source: { ...loop('pr').source!, labels: ['Agent'], authors: ['-dependabot[bot]'], query: 'base:main -label:"do not merge"' } }]
    fake.state = { gh: { primed: true, seen: [] } }
    fake.tasks = [tagged(1, 'agent', 'ana'), tagged(2, 'bug', 'ana'), tagged(3, 'agent', 'app/dependabot')]
    await pollSources()
    expect(touched()).toEqual(['o/r#1'])
    expect((fake as any).ghArgs.slice(-3)).toEqual(['--', 'base:main', '-label:"do not merge"'])
  })
})

describe('writing in a run\'s chat', () => {
  const chat = (status: string) => ({ entries: [], meta: { model: { accountId: 'a' }, loop: { loopId: 'gone', turn: 3, max: 12, status } } })
  it('is the next turn of a run that failed, stopped or paused, and a plain chat turn otherwise', () => {
    for (const s of ['failed', 'stopped', 'paused']) { fake.chat = chat(s); expect(takeOver('c', 'ignore that test')).toBe(true) }
    for (const s of ['met', 'running', 'waiting']) { fake.chat = chat(s); expect(takeOver('c', 'hi')).toBe(false) }
    fake.chat = { entries: [], meta: {} }
    expect(takeOver('c', 'hi')).toBe(false)
    fake.chat = null
  })
  it('stops to say its loop was changed on another computer, and only your answer to that puts the loop back in use', async () => {
    const w = { id: 'gh', name: 'GH', held: true as boolean | undefined, model: { accountId: 'a' } }
    fake.workflows = [w]; fake.sentTo = []; fake.state = {}
    fake.chat = { entries: [], meta: { model: { accountId: 'a' }, loop: { loopId: 'gh', turn: 12, max: 12, status: 'paused', why: 'Reached its 12-turn limit.' } } }
    try {
      expect(takeOver('c', 'go on')).toBe(false) // it was paused for its turn limit: no OK for commands you haven't seen
      expect(fake.chat.meta.loop).toMatchObject({ status: 'paused', changed: true })
      expect(w.held).toBe(true)
      keepGoing('c')
      await new Promise((r) => setTimeout(r, 5))
      expect(w.held).toBeUndefined()
      expect(fake.sentTo).toHaveLength(1)
    } finally {
      fake.chat = null
    }
  })
})

describe('following up on runs', () => {
  it('starts a session in their project with each run for the agent, its folders added, and only from one project', () => {
    fake.workflows = [{ id: 'bugs', name: 'Bugs to PR' }]
    fake.runs = [
      { chatId: 'r1', projectId: 'api', cwd: '/tree/api-1', status: 'stopped', loop: { status: 'failed', why: 'tests kept failing', branch: 'loop/api-1', item: { ref: 'API-1', title: 'Off by one' } } },
      { chatId: 'r2', projectId: 'api', cwd: '/p/api', status: 'ok', loop: { status: 'met', pr: 'https://gh/pr/2', item: { ref: 'API-2', title: 'Typo' } } },
      { chatId: 'r3', projectId: 'web', cwd: '/p/web', status: 'ok' },
    ]
    fake.sent = []
    followUpRuns('bugs', ['r1', 'r2'], 'Rebase them on main', { accountId: 'a', model: 'm', effort: 'low' })
    expect(fake.created).toMatchObject({ projectId: 'api', title: 'Rebase them on main', followUp: { loopId: 'bugs', runs: ['r1', 'r2'] } })
    expect(fake.sent[0]).toMatch(/^Rebase them on main\n\nThese are runs of the loop "Bugs to PR"/)
    expect(fake.sent[0]).toContain('- API-1 "Off by one" · didn’t finish · tests kept failing · branch loop/api-1 · folder /tree/api-1')
    expect(fake.sent[0]).toContain('API-2 "Typo" · done · PR https://gh/pr/2')
    expect(() => followUpRuns('bugs', ['r1', 'r3'], 'x', { accountId: 'a', model: 'm', effort: 'low' })).toThrow()
    expect(() => followUpRuns('bugs', ['r1'], ' ', { accountId: 'a', model: 'm', effort: 'low' })).toThrow()
    expect(() => followUpRuns('bugs', ['r1'], 'Rebase', { accountId: 'agy', model: 'm', effort: 'low' })).toThrow(/Antigravity/)
  })
})

describe('antigravity guard', () => {
  it('refuses to start a loop on an Antigravity account', async () => {
    const agyLoop = { id: 'bugs', name: 'Bugs', prompt: 'fix', model: { accountId: 'agy', model: 'default', effort: 'high' }, mode: 'auto', projects: ['/p/api'] } as Workflow
    await expect(startRun(agyLoop)).rejects.toThrow(/Antigravity/)
  })
})
