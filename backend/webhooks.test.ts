import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { eventCatalog, type PublicEvent } from '../shared/events'
import { type WebhookInput } from '../shared/webhooks'
import { Webhooks } from './webhooks'
import { EventBus } from './events'
import { type Attempt, type Post } from './webhooksTransport'

const root = vi.hoisted(() => ({ path: '' }))
vi.mock('../sidecar/host', () => ({ secrets: {}, app: { path: () => root.path } }))
const vault = new Map<string,string>()
const credentials = {
  async seal(s: string) { const id = randomUUID(); vault.set(id,s); return id },
  async unseal(id: string) { const s = vault.get(id); if (!s) throw new Error('private error'); return s },
}
let bus: EventBus, engine: Webhooks
const input: WebhookInput = {
  name: 'Example', description: '', events: ['agent.completed'], heartbeat: 60, allowHttp: true, allowLocal: true,
  url: 'http://127.0.0.1/private-path?auth=secret', scope: { scope: 'all', projects: [], providers: [], workflows: [] },
}
const until = async (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 3500, interval: 20 })
const make = async (send?: (req: Post) => Promise<Attempt>) => {
  engine = new Webhooks({ bus, directory: root.path, vault: credentials, send })
  await engine.start()
}
const publish = (projectId = 'project') => bus.publish('agent.completed', eventCatalog['agent.completed'].example, { projectId, provider: 'codex' })
const status = () => engine.list().destinations[0]
const ok = (): Attempt => ({ deliveryId: 'dlv_' + randomUUID(), code: 204, durationMs: 10, at: Date.now() })
beforeEach(async () => {
  root.path = await mkdtemp(join(tmpdir(), 'tg-webhooks-'))
  bus = new EventBus()
  await bus.start()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await engine?.stop()
  await bus.stop()
  vault.clear()
  await rm(root.path, { recursive: true, force: true })
})

it('isolates tests and real FIFO, rechecks scope revision, rotates, masks and removes', async () => {
  const sent: Post[] = []
  await make(async (req) => { sent.push(req); return ok() })
  const draft = await engine.test({ input, event: 'agent.completed' })
  expect(JSON.parse(draft.body).test).toBe(true)
  expect(engine.list().destinations).toHaveLength(0)
  const scoped: WebhookInput = { ...input, scope: { ...input.scope, scope: 'specific', projects: ['project'] } }
  const { destination: { id }, key } = await engine.create(scoped)
  expect(key).toMatch(/^[\w-]{43}$/)
  expect(status().enabled).toBe(false)
  expect(engine.history(id)[0]).toEqual(draft)
  const test = await engine.test({ id, event: 'agent.completed' })
  await expect(engine.replay(id,test.deliveryId)).rejects.toThrow()
  await engine.enable(id,true)
  publish('other')
  publish()
  publish()
  await until(() => engine.history(id).length === 4)
  expect(sent).toHaveLength(4)
  expect(JSON.parse(sent[2].body).seq).toBeLessThan(JSON.parse(sent[3].body).seq)
  expect(sent[2].key).toBe(key)
  const row = engine.history(id)[0]
  const rotated = await engine.rotate(id)
  await engine.replay(id,row.deliveryId)
  await until(() => engine.history(id).length === 5)
  expect(sent[4].body).toBe(row.body)
  expect(sent[4].key).toBe(rotated.key)
  expect(rotated.key).not.toBe(key)
  await engine.update(id,{ ...input, url: undefined })
  await expect(engine.replay(id,row.deliveryId)).rejects.toThrow()
  const dir = join(root.path,'webhooks')
  const data = await readFile(join(dir,id+'.json'),'utf8') + JSON.stringify(engine.list())
  for (const secret of ['private-path','auth=secret',key,rotated.key]) expect(data).not.toContain(secret)
  await engine.remove(id)
  expect(await readdir(dir)).toEqual([])
})

it('durably respects receiver-wide Retry-After across restart and retries identical raw bytes', async () => {
  const bodies: string[] = []
  const server = createServer(async (req,res) => {
    let body = ''
    for await (const buf of req) body += buf
    bodies.push(body)
    if (bodies.length === 1) res.writeHead(429, { 'Retry-After': '600' }).end('private response')
    else res.writeHead(204).end()
  })
  await new Promise<void>((resolve) => server.listen(0,'127.0.0.1',resolve))
  try {
    await make()
    const { destination: { id } } = await engine.create({ ...input, url: 'http://127.0.0.1:' + (server.address() as { port: number }).port })
    await engine.enable(id,true)
    publish()
    await until(() => !!status().nextAttempt && !status().sending)
    const retryAt = status().nextAttempt!
    expect(retryAt - Date.now()).toBeGreaterThan(590000)
    await engine.stop()
    await make()
    expect(status().nextAttempt).toBe(retryAt)
    await expect(engine.test({ id, event: 'agent.completed' })).rejects.toThrow('retry pending')
    vi.spyOn(Date,'now').mockReturnValue(retryAt + 1)
    await until(() => engine.history(id).length === 2)
    expect(bodies).toEqual([bodies[0],bodies[0]])
    expect(engine.history(id)[0].attempts).toBe(2)
    expect(JSON.stringify(engine.history(id))).not.toContain('private response')
  } finally { server.close() }
})

it('regenerates filtered snapshots after failure without replaying an old snapshot', async () => {
  const sent: PublicEvent[] = []
  await make(async ({body}) => {
    sent.push(JSON.parse(body))
    return sent.length === 1 ? { ...ok(), code: 503, reason: 'http' } : ok()
  })
  const { destination: { id } } = await engine.create({ ...input, scope: { ...input.scope, projects:['project'],scope:'specific' }, events:['state.snapshot'] })
  await engine.enable(id,true)
  await until(() => !!status().nextAttempt && !status().sending)
  bus.publish('agent.started',eventCatalog['agent.started'].example,{ projectId:'project' })
  vi.spyOn(Date,'now').mockReturnValue(status().nextAttempt! + 1)
  await until(() => sent.length === 2)
  expect(sent[1].data).toMatchObject({ active_runs: 1 })
  expect(sent[1].data).not.toHaveProperty('meeting_active')
  expect(sent[1].id).not.toBe(sent[0].id)
  await expect(engine.replay(id,engine.history(id)[0].deliveryId)).rejects.toThrow()
})

it('suspends unavailable vaults and damaged files without sending or overwriting', async () => {
  const send = vi.fn(async () => ok())
  await make(send)
  const { destination: { id } } = await engine.create(input)
  await engine.enable(id,true)
  await engine.stop()
  vault.clear()
  await make(send)
  await until(() => status().suspended === 'vault')
  await engine.stop()
  const path = join(root.path,'webhooks',id+'.json')
  await writeFile(path,'damaged')
  await make(send)
  expect(engine.list().corrupt).toEqual([id])
  expect(send).not.toHaveBeenCalled()
  expect(await readFile(path,'utf8')).toBe('damaged')
})

it('keeps four global slots and releases a stalled destination without blocking another', async () => {
  let peak = 0, calls = 0, active = 0
  await make(async ({ signal }) => {
    calls++
    peak = Math.max(++active,peak)
    if (calls <= 3) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
    active--
    return ok()
  })
  for (let i=0;i<6;i++) {
    const { destination: { id } } = await engine.create(input)
    await engine.enable(id,true)
  }
  publish()
  await until(() => calls === 6)
  expect(peak).toBe(4)
  await engine.enable(status().id,false)
  expect(status().pending).toBe(0)
})

it('bounds the queue, deduplicates, and expires old items before admitting new ones', async () => {
  let listener!: Parameters<EventBus['subscribe']>[0]
  const source = {
    get lastSeq() { return bus.lastSeq }, sample: bus.sample.bind(bus), snapshot: bus.snapshot.bind(bus),
    subscribe(fn: typeof listener) { listener = fn; return Object.assign(() => {}, { losses: () => 0 }) },
  }
  engine = new Webhooks({ bus: source, directory: root.path, vault: credentials, send: async () => ok() })
  await engine.start()
  const { destination: { id } } = await engine.create(input)
  await engine.enable(id,true)
  const event = () => ({ ...bus.sample('agent.completed'), test: false })
  const first = event()
  listener(first,{})
  listener(first,{})
  expect(status().pending).toBe(1)
  for (let i=0;i<1000;i++) listener(event(),{})
  expect(status().pending).toBe(1000)
  expect(status().loss).toMatchObject({ count: 1, reason: 'full' })
  vi.spyOn(Date,'now').mockReturnValue(Date.now() + 86400001)
  listener(event(),{})
  expect(status().pending).toBe(1)
  expect(status().loss).toMatchObject({ count: 1001, reason: 'expired' })
})

it('resumes an unacknowledged POST and preserves the original body on restart', async () => {
  let original = ''
  await make(({ body, signal }) => new Promise((resolve) => {
    original = body
    signal.addEventListener('abort', () => resolve({ ...ok(), reason: 'cancelled' }))
  }))
  const { destination: { id } } = await engine.create(input)
  await engine.enable(id,true)
  publish()
  await until(() => !!original)
  const disk = await readFile(join(root.path,'webhooks',id+'.json'),'utf8')
  expect(JSON.parse(disk.slice(65)).queue[0].body).toBe(original)
  await engine.stop()
  const seen: string[] = []
  await make(async (req) => { seen.push(req.body); return ok() })
  await until(() => engine.history(id).length === 1)
  expect(seen).toEqual([original])
})

it('stops after eight attempts and does not retry permanent HTTP failures', async () => {
  let now = Date.now()
  vi.spyOn(Date,'now').mockImplementation(() => now)
  let count = 0
  await make(async () => ({ ...ok(), code: ++count > 8 ? 403 : 503, reason: 'http' }))
  const { destination: { id } } = await engine.create(input)
  await engine.enable(id,true)
  publish()
  for (let n = 1; n <= 8; n++) {
    await until(() => engine.history(id).length === n && !status().sending)
    expect(status().pending).toBe(n === 8 ? 0 : 1)
    const cap = Math.min(300000,5000 * 2 ** (n - 1))
    const wait = status().nextAttempt! - now
    expect(wait).toBeGreaterThanOrEqual(cap / 2)
    expect(wait).toBeLessThanOrEqual(cap)
    now += wait + 1
  }
  publish()
  await until(() => count === 9)
  expect(status().pending).toBe(0)
})

it('projects synthetic data into eligible dimensions without forwarding private selectors or unrelated drafts', async () => {
  await make(async () => ok())
  const agent: WebhookInput = {
    ...input, events: ['state.snapshot','agent.completed','workflow.started'],
    scope: { scope: 'global', providers: ['antigravity'], projects: [], workflows: [] },
  }
  const snapshot = engine.preview({ input: agent, event: 'state.snapshot' })
  expect(snapshot.data).not.toHaveProperty('meeting_active')
  expect(snapshot.data).not.toHaveProperty('active_workflows')
  expect(() => engine.preview({ input: agent, event: 'workflow.started' })).toThrow()
  agent.scope.providers.push('claude')
  agent.scope.workflows.push('private-workflow')
  const preview = engine.preview({ input: agent, event: 'agent.completed' })
  expect(preview.data).toMatchObject({ provider: 'claude', workflow_run_id: expect.stringMatching(/^wfr_/) })
  expect(preview.data).not.toHaveProperty('project_id')
  expect(JSON.stringify(preview)).not.toContain('private-workflow')
  await engine.test({ input: agent, event: 'workflow.started' })
  const { destination: { id } } = await engine.create({ ...agent, url: 'http://127.0.0.1/new' })
  expect(engine.history(id)).toEqual([])
})

it('does not send an event when its write fails and reports the loss', async () => {
  const send = vi.fn(async () => ok())
  await make(send)
  const { destination: { id } } = await engine.create(input)
  await engine.enable(id,true)
  await rm(join(root.path,'webhooks'), { recursive: true })
  publish()
  await until(() => status().suspended === 'disk')
  expect(status().loss).toMatchObject({ count: 1, reason: 'disk' })
  expect(send).not.toHaveBeenCalled()
})

it('heartbeats independently of individual subscriptions and never sends after disable', async () => {
  let now = Date.now()
  vi.spyOn(Date,'now').mockImplementation(() => now)
  const send = vi.fn(async () => ok())
  await make(send)
  const { destination: { id } } = await engine.create({ ...input, events: ['state.snapshot'], heartbeat: 30 })
  await engine.enable(id,true)
  await until(() => status().heartbeatStatus === 'healthy')
  now += 30001
  await until(() => send.mock.calls.length === 2)
  await engine.enable(id,false)
  now += 30001
  await new Promise((r) => setTimeout(r,250))
  expect(send).toHaveBeenCalledTimes(2)
  expect(status().heartbeatStatus).toBe('off')
})

it('fences delayed bus callbacks at activation and every routing revision', async () => {
  let emit!: Parameters<EventBus['subscribe']>[0]
  const source = {
    get lastSeq() { return bus.lastSeq },
    sample: bus.sample.bind(bus), snapshot: bus.snapshot.bind(bus),
    subscribe(fn: typeof emit) { emit = fn; return Object.assign(() => {}, { losses: () => 0 }) },
  }
  const event = () => ({ ...bus.sample('agent.completed'), test: false })
  engine = new Webhooks({ bus: source, directory: root.path, vault: credentials, send: async () => ok() })
  await engine.start()
  const { destination: { id } } = await engine.create(input)
  const before = event()
  await engine.enable(id,true)
  emit(before,{})
  expect(status().pending).toBe(0)
  const old = event()
  await engine.update(id,{ ...input,url: 'http://127.0.0.1/other' })
  emit(old,{})
  expect(status().pending).toBe(0)
  const current = event()
  emit(current,{})
  await until(() => engine.history(id).length === 1)
  expect(JSON.parse(engine.history(id)[0].body).id).toBe(current.id)
})

it('recovers a dropped state change with heartbeat off without sending for unrelated losses', async () => {
  let losses = 0
  const source = {
    get lastSeq() { return bus.lastSeq },
    sample: bus.sample.bind(bus), snapshot: bus.snapshot.bind(bus),
    subscribe() { return Object.assign(() => {}, { losses: () => losses }) },
  }
  const sent: PublicEvent[] = []
  engine = new Webhooks({ bus: source, directory: root.path, vault: credentials, send: async ({body}) => { sent.push(JSON.parse(body)); return ok() } })
  await engine.start()
  const { destination: { id } } = await engine.create({ ...input, heartbeat: 0, events:['state.snapshot'],
    scope: { ...input.scope, scope: 'specific', projects: ['ours'] } })
  await engine.enable(id,true)
  await until(() => sent.length === 1 && !status().sending)
  bus.publish('agent.started', eventCatalog['agent.started'].example, { projectId: 'other' })
  losses++
  await until(() => status().loss?.count === 1)
  expect(status().pending).toBe(0)
  expect(sent).toHaveLength(1)
  bus.publish('agent.started', eventCatalog['agent.started'].example, { projectId: 'ours' })
  losses++
  await until(() => sent.length === 2)
  expect(sent[1].data).toMatchObject({ active_runs: 1 })
})

it('limits snapshots to eight distinct attempts, then rearms on change after receiver backoff', async () => {
  let now = Date.now()
  vi.spyOn(Date,'now').mockImplementation(() => now)
  const sent: PublicEvent[] = []
  await make(async ({body}) => { sent.push(JSON.parse(body)); return { ...ok(), code: 503, reason: 'http' } })
  const { destination: { id } } = await engine.create({ ...input, heartbeat: 0, events: ['state.snapshot'] })
  await engine.enable(id,true)
  for (let n = 1; n <= 8; n++) {
    await until(() => sent.length === n && !status().sending)
    expect(engine.history(id)[0].attempts).toBe(n)
    if (n < 8) now = status().nextAttempt! + 1
  }
  expect(new Set(sent.map((e) => e.id)).size).toBe(8)
  expect(status().pending).toBe(0)
  bus.publish('agent.started',eventCatalog['agent.started'].example,{ projectId: 'ours' })
  await until(() => status().pending === 1)
  now = status().nextAttempt! - 1
  await new Promise((r) => setTimeout(r,250))
  expect(sent).toHaveLength(8)
  now += 2
  await until(() => sent.length === 9)
  expect(engine.history(id)[0].attempts).toBe(1)
  expect(sent[8].data).toMatchObject({ active_runs: 1 })
})

it('reserves the unsaved draft while a test is running and releases it after completion', async () => {
  let finish!: () => void
  const send = vi.fn(() => new Promise<Attempt>((resolve) => { finish = () => resolve(ok()) }))
  await make(send)
  const first = engine.test({ input,event:'agent.completed' })
  await expect(engine.test({ input,event:'agent.completed' })).rejects.toThrow('busy')
  expect(send).toHaveBeenCalledTimes(1)
  finish()
  await first
  const second = engine.test({ input,event:'agent.completed' })
  finish()
  await second
  const { destination: { id } } = await engine.create(input)
  expect(engine.history(id)).toHaveLength(2)
})

it('starts without waiting for a stalled vault, queues meanwhile and recovers once it answers', async () => {
  await make()
  const { destination: { id } } = await engine.create(input)
  await engine.enable(id,true)
  await engine.stop()
  const send = vi.fn(async () => ok())
  let answer!: () => void
  const answered = new Promise<void>((resolve) => { answer = resolve })
  engine = new Webhooks({ directory: root.path, bus, send, vaultTimeout: 25,
    vault: { ...credentials, unseal: async (s) => { await answered; return credentials.unseal(s) } } })
  await engine.start()
  expect(status().suspended).toBeUndefined()
  await expect(engine.enable(id,false)).rejects.toThrow('unavailable')
  await until(() => status().suspended === 'vault')
  publish()
  await until(() => status().pending === 1)
  expect(send).not.toHaveBeenCalled()
  answer()
  await until(() => send.mock.calls.length === 1)
  expect(status().suspended).toBeUndefined()
})

it.each(['tls','blocked'] as const)('keeps the queue through %s failures, and a settings change retries at once', async (reason) => {
  let up = false
  await make(async () => up ? ok() : { ...ok(), code: undefined, reason })
  const { destination: { id } } = await engine.create(input)
  await engine.enable(id,true)
  for (let i=0;i<3;i++) publish()
  await until(() => engine.history(id).length === 1 && !status().sending)
  await new Promise((r) => setTimeout(r,500))
  expect(engine.history(id)).toHaveLength(1)
  expect(status().pending).toBe(3)
  up = true
  await engine.update(id,{ ...input, url: undefined, events: ['agent.completed','agent.failed'] })
  expect(status().nextAttempt).toBeUndefined()
})

it('keeps deliveries in history when heartbeats outnumber them', async () => {
  let now = Date.now()
  vi.spyOn(Date,'now').mockImplementation(() => now)
  let sent = 0
  await make(async () => { sent++; return ok() })
  const { destination: { id } } = await engine.create({ ...input, heartbeat: 30, events: ['agent.completed','state.snapshot'] })
  await engine.enable(id,true)
  publish()
  await until(() => sent >= 2 && !status().sending && !status().pending)
  for (let i=0;i<12;i++) {
    const before = sent
    now += 31000
    await until(() => sent > before && !status().sending)
  }
  const kinds = engine.history(id).map((r) => JSON.parse(r.body).event)
  expect(kinds.filter((k) => k === 'state.snapshot')).toHaveLength(10)
  expect(kinds).toContain('agent.completed')
}, 15000)

it('blocks creation during a draft test and transfers the 429 history and cooldown on retry', async () => {
  let finish!: () => void
  const retryAt = Date.now() + 60000
  await make(() => new Promise<Attempt>((resolve) => {
    finish = () => resolve({ ...ok(), code: 429, reason: 'http', retryAt })
  }))
  const test = engine.test({ input, event: 'agent.completed' })
  await expect(engine.create(input)).rejects.toThrow('busy')
  finish()
  const delivery = await test
  const { destination } = await engine.create(input)
  expect(engine.history(destination.id)).toEqual([delivery])
  expect(destination.nextAttempt).toBe(retryAt)
  await expect(engine.test({ id: destination.id, event: 'agent.completed' })).rejects.toThrow('retry pending')
})

it('reserves a draft before sealing and releases it when creation completes', async () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const send = vi.fn(async () => ok())
  engine = new Webhooks({ directory: root.path, bus, send, vault: {
    ...credentials, async seal(value) { await pending; return credentials.seal(value) },
  } })
  await engine.start()
  const creating = engine.create(input)
  await expect(engine.test({ input, event: 'agent.completed' })).rejects.toThrow('busy')
  expect(send).not.toHaveBeenCalled()
  release()
  await creating
  await engine.test({ input, event: 'agent.completed' })
  expect(send).toHaveBeenCalledTimes(1)
})

it('times out sealing on create, URL change and rotation without losing the previous credentials or locks', async () => {
  let stalled = true
  const send = vi.fn(async (_req: Post) => ok())
  engine = new Webhooks({ directory: root.path, bus, send, vaultTimeout: 25, vault: {
    ...credentials, seal: (value) => stalled ? new Promise<string>(() => {}) : credentials.seal(value),
  } })
  await engine.start()
  await expect(engine.create(input)).rejects.toThrow('vault unavailable')
  expect(engine.list().destinations).toHaveLength(0)
  stalled = false
  const { destination: { id }, key } = await engine.create(input)
  stalled = true
  await expect(engine.update(id,{ ...input, url: 'http://127.0.0.1/changed' })).rejects.toThrow('vault unavailable')
  await expect(engine.rotate(id)).rejects.toThrow('vault unavailable')
  expect(status().revision).toBe(1)
  await engine.test({ id, event: 'agent.completed' })
  expect(send.mock.calls[0][0]).toMatchObject({ url: input.url, key })
  stalled = false
  await expect(engine.rotate(id)).resolves.toHaveProperty('key')
})

it('evicts the oldest idle draft while creation seals the first of 32 drafts', async () => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const retryAt = Date.now() + 60000
  engine = new Webhooks({ directory: root.path, bus,
    send: async () => ({ ...ok(), code: 429, reason: 'http', retryAt }),
    vault: { ...credentials, async seal(value) { await pending; return credentials.seal(value) } },
  })
  await engine.start()
  const draft = (n: number) => ({ ...input, url: 'http://127.0.0.1/draft/' + n })
  const test = (n: number) => engine.test({ input: draft(n), event: 'agent.completed' })
  const first = await test(1)
  for (let n = 2; n <= 32; n++) await test(n)
  const creating = engine.create(draft(1))
  await test(33)
  release()
  const { destination } = await creating
  expect(engine.history(destination.id)).toEqual([first])
  expect(destination.nextAttempt).toBe(retryAt)
  await expect(test(33)).rejects.toThrow('retry pending')
  await expect(test(2)).resolves.toMatchObject({ code: 429 })
})
