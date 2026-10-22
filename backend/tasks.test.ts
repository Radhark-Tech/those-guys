import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fake = vi.hoisted(() => ({ home: '', saved: {} as Record<string, any>, items: [] as any[], open: (_url: string) => {} }))
vi.mock('../sidecar/host', () => ({
  desktop: { open: async (url: string) => fake.open(url) },
  secrets: { available: async () => true, seal: async (s: string) => `enc:${s}`, unseal: async (s: string) => s.replace(/^enc:/, '') },
}))
vi.mock('./store', async () => ({ load: (n: string, f: unknown) => fake.saved[n] ?? f, save: (n: string, v: unknown) => void (fake.saved[n] = v), replaceFile: (await import('node:fs')).renameSync }))
vi.mock('./workflows', () => ({ home: () => fake.home }))
vi.mock('./meetings', () => ({ openActions: () => fake.items }))
vi.mock('./git', () => ({ gitBranches: async () => [], gitFetch: async () => null, gitSwitch: async () => null }))
import { branchFor } from '../shared/types'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { addJiraSites, addTask, connectTracker, disconnectTracker, editTask, listTasks, markTask, signInJira, trackerIssues, trackers } from './tasks'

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

  it('keeps a torn tasks.json aside instead of wiping it', () => {
    addTask('one')
    const f = join(fake.home, 'tasks.json'), torn = readFileSync(f, 'utf8').slice(0, -20)
    writeFileSync(f, torn)
    addTask('two')
    const aside = readdirSync(fake.home).find((n) => n.startsWith('tasks.json.corrupt-'))
    expect(aside && readFileSync(join(fake.home, aside), 'utf8')).toBe(torn)
  })

  it('reads assigned issues from Jira and Linear with the sealed tokens, and says which one failed', async () => {
    const calls: { url: string; auth: string; body?: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      calls.push({ url, auth: init.headers.Authorization, body: init.body })
      const json = url.includes('/myself') ? { displayName: 'Gabriel' }
        : url.includes('/search/jql') ? { issues: [{ key: 'RAD-91', fields: { summary: 'Dead letter alert', duedate: '2026-10-23', project: { name: 'Radhark' }, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, priority: { name: 'High' }, issuetype: { name: 'Bug' } } }] }
        : url.includes('linear') && init.body.includes('viewer { name }') ? { data: { viewer: { name: 'Gabriel' } } }
        : { data: { viewer: { assignedIssues: { nodes: [{ identifier: 'PAY-7', title: 'Expense export', url: 'https://linear.app/x/PAY-7', dueDate: null, team: { name: 'Payments' } }] } } } }
      return { ok: true, status: 200, json: async () => json }
    }))
    expect(await connectTracker('jira', ' tok ', 'https://acme.atlassian.net/jira', 'g@x.com')).toBe('Gabriel')
    expect(fake.saved['jira.json']).toMatchObject([{ site: 'https://acme.atlassian.net', email: 'g@x.com', token: 'enc:tok', who: 'Gabriel' }])
    expect(calls[0].auth).toBe(`Basic ${Buffer.from('g@x.com:tok').toString('base64')}`)
    await connectTracker('linear', 'lin_api_1')
    markTask('j:acme.atlassian.net:RAD-91', { branch: 'feat/rad-91-dead-letter-alert' })
    const r = await trackerIssues()
    expect(r.errors).toEqual({})
    expect(r.tasks).toEqual([
      { key: 'j:acme.atlassian.net:RAD-91', source: 'jira', text: 'Dead letter alert', due: '2026-10-23', label: 'Radhark', ref: 'RAD-91', url: 'https://acme.atlassian.net/browse/RAD-91', mine: true, status: 'In Progress', priority: 'High', kind: 'Bug', doing: true, branch: 'feat/rad-91-dead-letter-alert' },
      { key: 'n:PAY-7', source: 'linear', text: 'Expense export', due: undefined, label: 'Payments', ref: 'PAY-7', url: 'https://linear.app/x/PAY-7', mine: true },
    ])
    expect(calls.find((c) => c.url.includes('/search/jql'))!.url).toContain(encodeURIComponent('assignee = currentUser() AND resolution = Unresolved'))
    expect(calls.at(-1)!.auth).toBe('lin_api_1')
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401, json: async () => ({}) })))
    const bad = await trackerIssues()
    expect(bad.tasks).toEqual([])
    expect(Object.keys(bad.errors).sort()).toEqual(['https://acme.atlassian.net', 'linear'])
  })

  it('signs Atlassian accounts in through the browser: sites picked, read with each account\'s tokens, refreshes rotating the refresh token', async () => {
    vi.unstubAllGlobals() // the real fetch: the browser and the fake below are real servers
    // a fake Atlassian: account a has two sites and tokens that are stale at once, b one site
    const used: string[] = [], refreshed: string[] = []
    const body = (req: IncomingMessage) => new Promise<any>((ok) => { let b = ''; req.on('data', (c) => (b += c)).on('end', () => ok(b && JSON.parse(b))) })
    const api = createServer(async (req, res) => {
      const u = new URL(req.url!, 'http://x'), bearer = String(req.headers.authorization).replace('Bearer ', ''), who = bearer[0]
      const send = (j: unknown, status = 200) => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(j))
      if (u.pathname === '/oauth/token') {
        const b = await body(req)
        expect(b).toMatchObject({ client_id: 'cid', client_secret: 'csecret' })
        if (b.grant_type === 'authorization_code') return send(b.redirect_uri === 'http://localhost:47815/callback' && { access_token: `${b.code}1`, refresh_token: `r${b.code}1`, expires_in: b.code === 'a' ? 30 : 3600 })
        if (used.includes(b.refresh_token)) return send({ error: 'invalid_grant' }, 403) // rotating: an old one is dead
        used.push(b.refresh_token)
        refreshed.push(b.refresh_token)
        const n = Number(b.refresh_token.slice(2)) + 1
        return send({ access_token: `a${n}`, refresh_token: `ra${n}`, expires_in: 30 })
      }
      if (u.pathname === '/oauth/token/accessible-resources') return send(who === 'a' ? [{ id: 'c1', url: 'https://one.atlassian.net', name: 'One', scopes: [] }, { id: 'c2', url: 'https://two.atlassian.net', name: 'Two' }] : [{ id: 'c3', url: 'https://three.atlassian.net', name: 'Three' }])
      const [, cloud, rest] = /^\/ex\/jira\/(\w+)\/rest\/api\/3\/(.*)$/.exec(u.pathname) ?? []
      if (rest === 'myself') return send({ accountId: `acc-${who}`, displayName: who.toUpperCase(), emailAddress: `${who}@x.com` })
      if (rest === 'search/jql') return send({ issues: [{ key: 'K-1', fields: { summary: `${cloud} as ${bearer}`, project: { name: 'P' } } }] })
      send({}, 404)
    })
    await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok))
    vi.stubEnv('TG_ATLASSIAN_API', `http://127.0.0.1:${(api.address() as AddressInfo).port}`)
    vi.stubEnv('MAIN_VITE_ATLASSIAN_CLIENT_ID', 'cid')
    vi.stubEnv('MAIN_VITE_ATLASSIAN_CLIENT_SECRET', 'csecret')
    // the browser: signs in as `code`, over IPv4 for a and IPv6 for b
    let code = 'a', opened = ''
    fake.open = (url) => {
      opened = url
      const q = new URL(url).searchParams
      void fetch(`http://${code === 'a' ? 'localhost' : '[::1]'}:47815/callback?code=${code}&state=${q.get('state')}`)
    }
    try {
      expect(trackers().atlassian).toBe(true)
      const sites = await signInJira()
      const q = new URL(opened)
      expect(q.origin + q.pathname).toBe(`${process.env.TG_ATLASSIAN_API}/authorize`)
      expect(Object.fromEntries(q.searchParams)).toMatchObject({ audience: 'api.atlassian.com', client_id: 'cid', scope: 'read:jira-work read:jira-user offline_access', redirect_uri: 'http://localhost:47815/callback', response_type: 'code', prompt: 'consent' })
      expect(sites).toEqual([{ id: 'c1', url: 'https://one.atlassian.net', name: 'One' }, { id: 'c2', url: 'https://two.atlassian.net', name: 'Two' }])
      expect(await addJiraSites(['c1', 'c2'])).toBe('a@x.com')
      code = 'b'
      await signInJira()
      expect(await addJiraSites(['c3'])).toBe('b@x.com')
      expect(trackers().jira).toEqual([
        { site: 'https://one.atlassian.net', name: 'One', who: 'a@x.com' }, { site: 'https://two.atlassian.net', name: 'Two', who: 'a@x.com' }, { site: 'https://three.atlassian.net', name: 'Three', who: 'b@x.com' },
      ])
      // a's token is stale: its two sites refresh it once between them; b's is fresh
      const r = await trackerIssues()
      expect(r.errors).toEqual({})
      expect(r.tasks.map((x) => [x.key, x.text, x.url])).toEqual([
        ['j:one.atlassian.net:K-1', 'c1 as a2', 'https://one.atlassian.net/browse/K-1'], ['j:two.atlassian.net:K-1', 'c2 as a2', 'https://two.atlassian.net/browse/K-1'], ['j:three.atlassian.net:K-1', 'c3 as b1', 'https://three.atlassian.net/browse/K-1'],
      ])
      expect(refreshed).toEqual(['ra1'])
      expect(fake.saved['atlassian.json']).toEqual([{ id: 'acc-b', who: 'b@x.com', token: 'enc:rb1' }, { id: 'acc-a', who: 'a@x.com', token: 'enc:ra2' }])
      expect((await trackerIssues()).tasks[0].text).toBe('c1 as a3') // with the new refresh token: the old one is dead
      expect(refreshed).toEqual(['ra1', 'ra2'])
      // one site gone keeps a's tokens; the last one takes them, and b stays
      disconnectTracker('jira', 'https://one.atlassian.net')
      expect(fake.saved['atlassian.json'].map((a: any) => a.id)).toEqual(['acc-b', 'acc-a'])
      disconnectTracker('jira', 'https://two.atlassian.net')
      expect(fake.saved['atlassian.json'].map((a: any) => a.id)).toEqual(['acc-b'])
      expect((await trackerIssues()).tasks.map((x) => x.text)).toEqual(['c3 as b1'])
    } finally {
      api.close()
      vi.unstubAllEnvs()
    }
  })
})
