import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ home: '', saved: {} as Record<string, any>, items: [] as any[] }))
vi.mock('../sidecar/host', () => ({
  secrets: { available: async () => true, seal: async (s: string) => `enc:${s}`, unseal: async (s: string) => s.replace(/^enc:/, '') },
}))
vi.mock('./store', () => ({ load: (n: string, f: unknown) => fake.saved[n] ?? f, save: (n: string, v: unknown) => void (fake.saved[n] = v) }))
vi.mock('./workflows', () => ({ home: () => fake.home }))
vi.mock('./meetings', () => ({ openActions: () => fake.items }))
vi.mock('./git', () => ({ gitBranches: async () => [], gitFetch: async () => null, gitSwitch: async () => null }))
import { branchFor } from '../shared/types'
import { addTask, connectTracker, editTask, listTasks, markTask, trackerIssues } from './tasks'

beforeEach(() => {
  fake.home = mkdtempSync(join(tmpdir(), 'tg-tasks-'))
  fake.saved = {}
  fake.items = [{ text: 'Corrigir retry da fila de webhooks quando o Cartório devolve 503', owner: 'Gabriel', at: '00:06:42', i: 2, id: 'm1', mine: true }]
})

describe('tasks', () => {
  it('names a branch from the task', () => {
    expect(branchFor('Corrigir retry da fila de webhooks quando o Cartório devolve 503')).toBe('fix/retry-fila-webhooks-cartorio-devolve')
    expect(branchFor('Send the retry policy draft for Pix and boleto', 'RAD-91')).toBe('feat/rad-91-send-retry-policy-draft-pix')
    expect(branchFor('!!')).toBe('feat/task')
  })

  it('lists meeting items and your own, with marks that survive a reordered actions.json, dismissed ones out', () => {
    const own = addTask(' Renew the passport ')
    expect(listTasks().map((x) => [x.source, x.text])).toEqual([['meeting', fake.items[0].text], ['local', 'Renew the passport']])
    const [m] = listTasks()
    markTask(m.key, { seen: true, pid: 'p1', branch: 'fix/x' })
    fake.items[0].i = 0 // regenerated: same item, new place
    expect(listTasks()[0]).toMatchObject({ i: 0, id: 'm1', seen: true, pid: 'p1', branch: 'fix/x' })
    markTask(m.key, { branch: null })
    expect(listTasks()[0].branch).toBeUndefined()
    editTask(own.key, { done: true, due: '2026-10-30' })
    expect(listTasks()[1]).toMatchObject({ done: true, due: '2026-10-30' })
    markTask(own.key, { gone: true })
    expect(listTasks()).toHaveLength(1)
    expect(() => editTask(m.key, { text: 'x' })).toThrow()
  })

  it('keeps an item\'s marks when the next related meeting carries it on', () => {
    const [m] = listTasks()
    markTask(m.key, { seen: true, pid: 'p1', branch: 'fix/x', chatId: 'c1' })
    fake.items = [{ ...fake.items[0], id: 'm2', i: 0, earlier: true }, { text: 'Brand new', i: 1, id: 'm2', mine: true }]
    const [carried, other] = listTasks()
    expect(carried).toMatchObject({ key: m.key, id: 'm2', i: 0, seen: true, pid: 'p1', branch: 'fix/x', chatId: 'c1' })
    expect(other.key).toBe('m:m2:brand new')
  })

  it('reads assigned issues from Jira and Linear with the sealed tokens, and says which one failed', async () => {
    const calls: { url: string; auth: string; body?: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      calls.push({ url, auth: init.headers.Authorization, body: init.body })
      const json = url.includes('/myself') ? { displayName: 'Gabriel' }
        : url.includes('/search/jql') ? { issues: [{ key: 'RAD-91', fields: { summary: 'Dead letter alert', duedate: '2026-10-23', project: { name: 'Radhark' } } }] }
        : url.includes('linear') && init.body.includes('viewer { name }') ? { data: { viewer: { name: 'Gabriel' } } }
        : { data: { viewer: { assignedIssues: { nodes: [{ identifier: 'PAY-7', title: 'Expense export', url: 'https://linear.app/x/PAY-7', dueDate: null, team: { name: 'Payments' } }] } } } }
      return { ok: true, status: 200, json: async () => json }
    }))
    expect(await connectTracker('jira', ' tok ', 'https://acme.atlassian.net/jira', 'g@x.com')).toBe('Gabriel')
    expect(fake.saved['jira.json']).toMatchObject({ site: 'https://acme.atlassian.net', email: 'g@x.com', token: 'enc:tok' })
    expect(calls[0].auth).toBe(`Basic ${Buffer.from('g@x.com:tok').toString('base64')}`)
    await connectTracker('linear', 'lin_api_1')
    markTask('j:RAD-91', { branch: 'feat/rad-91-dead-letter-alert' })
    const r = await trackerIssues()
    expect(r.errors).toEqual({})
    expect(r.tasks).toEqual([
      { key: 'j:RAD-91', source: 'jira', text: 'Dead letter alert', due: '2026-10-23', label: 'Radhark', ref: 'RAD-91', url: 'https://acme.atlassian.net/browse/RAD-91', mine: true, branch: 'feat/rad-91-dead-letter-alert' },
      { key: 'n:PAY-7', source: 'linear', text: 'Expense export', due: undefined, label: 'Payments', ref: 'PAY-7', url: 'https://linear.app/x/PAY-7', mine: true },
    ])
    expect(calls.find((c) => c.url.includes('/search/jql'))!.url).toContain(encodeURIComponent('assignee = currentUser() AND resolution = Unresolved'))
    expect(calls.at(-1)!.auth).toBe('lin_api_1')
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })))
    const bad = await trackerIssues()
    expect(bad.tasks).toEqual([])
    expect(Object.keys(bad.errors).sort()).toEqual(['jira', 'linear'])
  })
})
