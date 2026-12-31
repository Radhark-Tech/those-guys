import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ home: '', created: [] as any[], metas: {} as Record<string, any>, busy: '', notes: [] as string[], closed: [] as string[] }))
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => fake.home }))
vi.mock('../sidecar/host', () => ({ Window: { all: () => [] }, notify: () => {}, desktop: {} }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => (id === 'gone' ? undefined : { id, provider: 'claude', label: 'a' }), localAccountId: (id: string) => id, accountsWithModels: () => [] }))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
vi.mock('./log', () => ({ log: () => {} }))
vi.mock('./agents/models', () => ({ resolveModel: (_a: unknown, id: string) => (id === 'default' ? { model: 'm-new' } : { model: id }) }))
vi.mock('./agents/claude', () => ({ runClaude: vi.fn() }))
vi.mock('./agents/codex', () => ({ runCodex: vi.fn() }))
vi.mock('./chats', () => ({
  send: () => {},
  untrustedIn: (m: any) => !!m.ask,
  getChat: (id: string) => ({ meta: id === 'plan-chat' ? { cwd: '/runs/x' } : id === 'pr-chat' ? { cwd: '/reviews/1', ask: {} } : fake.metas[id] }),
  isBusy: (id: string) => id === fake.busy,
  interrupt: (id: string) => fake.closed.push(id),
  noteIn: (_id: string, text: string) => fake.notes.push(text),
  update: (id: string, patch: object) => Object.assign(fake.metas[id], patch),
  createChat: (projectId: string, model: unknown, mode: string, extra: any) => {
    const meta = { id: `c${fake.created.length}`, projectId, model, mode, ...extra }
    fake.created.push(meta)
    return meta
  },
}))
import { parseTeam, serializeTeam, parseTeamDraft, saveTeam, listTeams, startTeam, joinTeam } from './teams'
import type { Team } from '../shared/types'

const team: Team = {
  id: 'build',
  name: 'Build & review',
  model: { accountId: 'codex-default', model: 'astra', effort: 'high' },
  mode: 'auto',
  workers: [
    { role: 'implementer', model: { accountId: 'claude-default', model: 'claude-opus-5-5', effort: 'high' }, mode: 'lead', brief: 'Writes the code for each step.', many: true },
    { role: 'reviewer', model: { accountId: 'codex-default', model: 'gpt-5.5', effort: 'medium' }, mode: 'review', brief: '' },
  ],
  instructions: 'Implementer first, then review.\n\nOne step at a time.',
}

describe('team files', () => {
  it('round-trips through the file format', () => {
    expect(parseTeam('build', serializeTeam(team))).toEqual(team)
    expect(serializeTeam(team)).toContain('| lead many |') // a worker that may run several, readable by hand
    const capped = { ...team, workers: [{ ...team.workers[0], max: 3 }, team.workers[1]] }
    expect(serializeTeam(capped)).toContain('| lead many 3 |')
    expect(parseTeam('build', serializeTeam(capped))).toEqual(capped)
  })
  it('reads a hand-written one with defaults', () => {
    const x = parseTeam('x', '---\nagent: a1\nworkers:\n  - tester | a2 | sonnet\n---\nGo')
    expect(x).toMatchObject({ name: 'x', model: { accountId: 'a1', model: 'default', effort: 'high' }, mode: 'auto', instructions: 'Go' })
    expect(x.workers).toEqual([{ role: 'tester', model: { accountId: 'a2', model: 'sonnet', effort: 'high' }, mode: 'lead', brief: '' }])
  })
  it('rejects broken workers and duplicate roles', () => {
    expect(() => parseTeam('x', '---\nagent: a\nworkers:\n  - only-a-role\n---\n')).toThrow(/worker/)
    expect(() => parseTeam('x', '---\nagent: a\nworkers:\n  - a | b | c\n  - A | b | c\n---\n')).toThrow(/same role/)
  })
  it('takes the last JSON block of a builder reply, and needs a worker', () => {
    const d = { name: 'Duo', model: team.model, mode: 'auto', workers: [team.workers[0]], instructions: 'Go' }
    expect(parseTeamDraft(`Sure.\n\`\`\`json\n{"x":1}\n\`\`\`\nHere:\n\`\`\`json\n${JSON.stringify(d)}\n\`\`\``)).toEqual(d)
    expect(() => parseTeamDraft(`\`\`\`json\n${JSON.stringify({ ...d, workers: [] })}\n\`\`\``)).toThrow(/at least one worker[\s\S]*Duo/)
  })
})

describe('saving and starting', () => {
  beforeEach(() => {
    fake.home = mkdtempSync(join(tmpdir(), 'tg-teams-'))
    fake.created = []
    Object.assign(fake, { metas: {}, busy: '', notes: [], closed: [] })
  })
  it('gives a new team a free id, apart from workflows', () => {
    const a = saveTeam({ ...team, id: '' })
    const b = saveTeam({ ...team, id: '' })
    expect([a.id, b.id]).toEqual(['build-review', 'build-review-2'])
    expect(listTeams().map((x) => x.id).sort()).toEqual(['build-review', 'build-review-2'])
  })
  it('lists a broken file with its error and never starts it', () => {
    mkdirSync(join(fake.home, 'those-guys', 'teams'), { recursive: true })
    writeFileSync(join(fake.home, 'those-guys', 'teams', 'bad.md'), 'oops')
    expect(listTeams()[0]).toMatchObject({ id: 'bad', error: expect.stringMatching(/header/) })
    expect(() => startTeam('p1', 'bad')).toThrow(/gone or its file is broken/)
  })
  it('planned in a stranger’s pull request, it leaves that folder’s agent settings out too', () => {
    const { id } = saveTeam({ ...team, id: '' })
    expect(startTeam('p1', id, 'pr-chat')).toMatchObject({ cwd: '/reviews/1', untrusted: true })
    expect(startTeam('p1', id, 'plan-chat').untrusted).toBeUndefined()
  })
  it("starts an orchestrator chat with a snapshot of the team, in the team's mode", () => {
    const saved = saveTeam({ ...team, id: '', model: { ...team.model, model: 'default' } })
    const meta = startTeam('p1', saved.id, 'plan-chat')
    expect(meta).toMatchObject({ projectId: 'p1', mode: 'auto', title: 'Build & review', model: { model: 'm-new' }, cwd: '/runs/x' })
    expect(meta.team).toEqual({ id: saved.id, name: team.name, instructions: team.instructions, workers: team.workers, chats: {}, from: 'plan-chat' })
  })
  it('brings a team into a chat that already exists, keeping its model and mode', () => {
    const { id } = saveTeam({ ...team, id: '' })
    const model = { accountId: 'claude-default', model: 'opus', effort: 'low' }
    fake.metas.c = { id: 'c', projectId: 'p1', model, mode: 'acceptEdits', sessions: { a: { id: 's' } } }
    joinTeam('c', id)
    expect(fake.metas.c).toMatchObject({ model, mode: 'acceptEdits', sessions: { a: { id: 's' } }, team: { id, name: team.name, workers: team.workers, chats: {} } })
    expect(fake.notes).toHaveLength(1)
    expect(fake.closed).toEqual(['c'])
  })
  it('leaves alone a chat that is working, a team’s already, or not a plain project chat', () => {
    const { id } = saveTeam({ ...team, id: '' })
    const plain = { projectId: 'p1', model: team.model, mode: 'auto' }
    Object.assign(fake.metas, { busy: { ...plain }, led: { ...plain, team: { id: 'x' } }, worker: { ...plain, lead: { chatId: 'led', role: 'r' } }, desk: { ...plain, projectId: 'quick' }, loop: { ...plain, loop: {} } })
    fake.busy = 'busy'
    expect(() => joinTeam('busy', id)).toThrow(/still working/)
    for (const c of ['led', 'worker', 'desk', 'loop', 'pr-chat', 'nope']) expect(() => joinTeam(c, id), c).toThrow(/can’t lead/)
    expect(() => joinTeam('busy', 'gone-team')).toThrow(/gone or its file is broken/)
    expect(fake.metas.busy.team).toBeUndefined()
    expect(fake.metas.led.team).toEqual({ id: 'x' })
    expect(fake.notes).toEqual([])
    expect(fake.closed).toEqual([])
  })
})
