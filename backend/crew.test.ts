import { describe, it, expect, vi, beforeEach } from 'vitest'

// chats, in memory: metas, logs, which are busy, what was sent
const fake = vi.hoisted(() => ({ metas: {} as Record<string, any>, logs: {} as Record<string, any[]>, busy: new Set<string>(), sent: [] as [string, string][], n: 0 }))
vi.mock('./chats', () => ({
  untrustedIn: (m: any) => !!m.untrusted,
  getChat: (id: string) => ({ meta: fake.metas[id], entries: (fake.logs[id] ??= []), busy: fake.busy.has(id) }),
  isBusy: (id: string) => fake.busy.has(id),
  createChat: (projectId: string, model: unknown, mode: string, extra: any) => {
    const meta = { id: `w${fake.n++}`, projectId, model, mode, ...extra }
    fake.metas[meta.id] = meta
    return meta
  },
  update: (id: string, patch: object) => void (fake.metas[id] = { ...fake.metas[id], ...patch }),
  setMode: (id: string, mode: string) => void (fake.metas[id].mode = mode),
  sendSafe: (id: string, text: string) => {
    fake.sent.push([id, text])
    fake.busy.add(id)
    ;(fake.logs[id] ??= []).push({ t: 'user', text })
  },
  interrupt: (id: string) => void fake.busy.delete(id),
}))
vi.mock('./mcp', () => ({ chatView: (id: string) => ({ chatId: id }), stdioFor: (path: string) => ({ command: 'nc', args: ['-U', path] }) }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => (id === 'gone' ? undefined : { id, provider: 'claude' }), localAccountId: (id: string) => id }))
vi.mock('./agents/models', () => ({ resolveModel: (_a: unknown, id: string) => ({ model: id === 'default' ? 'm-def' : id }) }))
vi.mock('./store', () => ({ dataDir: () => '/tmp' }))
vi.mock('./platform', () => ({ isWin: false }))
import { sendTo, waitFor, status, roster } from './crew'

const model = (m: string) => ({ accountId: 'a', model: m, effort: 'high' })
beforeEach(() => {
  fake.metas = {
    lead: {
      id: 'lead', projectId: 'p1', mode: 'auto', model: model('astra'),
      team: { id: 't', name: 'Build', instructions: '', chats: {}, workers: [
        { role: 'implementer', model: model('default'), mode: 'lead', brief: '', many: true },
        { role: 'reviewer', model: model('gpt'), mode: 'review', brief: '' },
      ] },
    },
  }
  fake.logs = {}
  fake.busy = new Set()
  fake.sent = []
  fake.n = 0
})
const finish = (id: string, text: string) => {
  fake.busy.delete(id)
  fake.logs[id].push({ t: 'text', text }, { t: 'turn_end' })
}

describe('worker_send', () => {
  it("starts a worker's chat once, in the orchestrator's mode (or read only), then follows up in it", () => {
    sendTo('lead', 'Implementer', 'step 1')
    expect(fake.metas.w0).toMatchObject({ projectId: 'p1', mode: 'auto', model: { model: 'm-def' }, lead: { chatId: 'lead', role: 'implementer' } })
    expect(fake.metas.lead.team.chats).toEqual({ implementer: 'w0' })
    expect(() => sendTo('lead', 'implementer', 'again')).toThrow(/still working/)
    finish('w0', 'done 1')
    fake.metas.lead.mode = 'acceptEdits' // the user changed the orchestrator's mode
    sendTo('lead', 'implementer', 'step 2')
    expect(fake.metas.w0.mode).toBe('acceptEdits')
    sendTo('lead', 'reviewer', 'look')
    expect(fake.metas.w1.mode).toBe('review')
    expect(fake.sent).toEqual([['w0', 'step 1'], ['w0', 'step 2'], ['w1', 'look']])
    expect(() => sendTo('lead', 'designer', 'x')).toThrow(/No worker "designer".*implementer, reviewer/)
  })
})

describe('copies', () => {
  it('runs a worker that may run several as separate chats, named "<role> N"', async () => {
    sendTo('lead', 'implementer', 'a.ts')
    expect(() => sendTo('lead', 'implementer', 'b.ts')).toThrow(/still working.*"implementer 2"/)
    sendTo('lead', 'Implementer 2', 'b.ts')
    sendTo('lead', 'implementer #3', 'c.ts')
    expect(fake.metas.lead.team.chats).toEqual({ implementer: 'w0', 'implementer 2': 'w1', 'implementer 3': 'w2' })
    expect(fake.metas.w2).toMatchObject({ title: 'implementer 3 · Build', lead: { chatId: 'lead', role: 'implementer 3' } })
    expect(roster('lead').workers[0]).toMatchObject({ running: [{ name: 'implementer 2', status: 'working' }, { name: 'implementer 3', status: 'working' }] })
    ;['w0', 'w1', 'w2'].forEach((id, i) => finish(id, `done ${i}`))
    expect((await waitFor('lead', undefined, 5)).workers.map((w) => [w.role, w.reply])).toEqual([['implementer', 'done 0'], ['implementer 2', 'done 1'], ['implementer 3', 'done 2']])
  })
  it('stops at the cap a worker has', () => {
    fake.metas.lead.team.workers[0].max = 2
    sendTo('lead', 'implementer', 'a.ts')
    expect(() => sendTo('lead', 'implementer', 'b.ts')).toThrow(/"implementer 2"\.$/)
    sendTo('lead', 'implementer 2', 'b.ts')
    expect(() => sendTo('lead', 'implementer', 'c.ts')).not.toThrow(/Or start another copy/)
    expect(() => sendTo('lead', 'implementer 3', 'c.ts')).toThrow(/at most 2/)
    expect(roster('lead').workers[0].copies).toMatch(/up to 2/)
  })
  it('keeps a one-at-a-time worker single', () => {
    expect(() => sendTo('lead', 'reviewer 2', 'x')).toThrow(/runs as one worker/)
  })
})

describe('worker_wait', () => {
  it('returns each finished worker with its reply', async () => {
    sendTo('lead', 'implementer', 'go')
    setTimeout(() => finish('w0', 'Changed 2 files.'), 50)
    const r = await waitFor('lead', undefined, 5)
    expect(r).toEqual({ workers: [{ role: 'implementer', status: 'done', reply: 'Changed 2 files.' }] })
  })
  it("returns early when a worker waits on the user's OK in the orchestrator's chat", async () => {
    sendTo('lead', 'implementer', 'go')
    fake.logs.lead = [{ t: 'permission', reqId: 'r1', tool: 'Bash', summary: 'pnpm add x', role: 'implementer' }]
    expect(status('lead', 'implementer')).toBe('blocked')
    const r = await waitFor('lead', ['implementer'], 5)
    expect(r.note).toMatch(/waits on the user/)
    expect(r.workers[0]).toMatchObject({ status: 'blocked', waitingForUser: 'Bash pnpm add x' })
    fake.logs.lead.push({ t: 'permission_done', reqId: 'r1', decision: 'allow' })
    expect(status('lead', 'implementer')).toBe('working')
  })
  it('returns early when the user writes to the orchestrator, and says when nobody has work', async () => {
    expect((await waitFor('lead', undefined, 5)).note).toMatch(/No worker/)
    sendTo('lead', 'implementer', 'go')
    setTimeout(() => (fake.logs.lead ??= []).push({ t: 'user', text: 'status?' }), 50)
    const r = await waitFor('lead', undefined, 5)
    expect(r.note).toMatch(/user wrote/)
    expect(r.workers[0].status).toBe('working')
  })
  it('lists the team with statuses', () => {
    sendTo('lead', 'reviewer', 'look')
    expect(roster('lead').workers.map((w) => [w.role, w.permissions, w.status])).toEqual([['implementer', 'your mode (auto)', 'idle'], ['reviewer', 'read only', 'working']])
  })
})
