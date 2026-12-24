import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { secrets } from '../sidecar/host'
import { dataDir } from './store'
import { events, matches, freshId, type EventBus } from './events'
import { PublicEventSchema, type EventContext, type PublicEvent } from '../shared/events'
import { eligibleEvent, WebhookDelivery, WebhookId, WebhookInput, WebhookLoss, WebhookOptions, WebhookTest, type WebhookStatus } from '../shared/webhooks'
import { post, validateUrl, type Attempt } from './webhooksTransport'

const DAY = 86400000, STATE = 'state.snapshot'
/** Heartbeats kept in history: more would push out the deliveries that can be replayed. */
const SNAPSHOTS = 10
const digest = (body: string) => createHash('sha256').update(body).digest('hex')
const key = () => randomBytes(32).toString('base64url')
const invalid = () => new Error('Invalid webhook configuration')
const number = z.int().nonnegative()
const queueItem = z.strictObject({ id: z.string(), body: z.string().max(8192), at: number, attempts: number.max(7) })
const saved = z.strictObject({
  id: WebhookId, revision: z.int().positive(), options: WebhookOptions, sealed: z.string().min(1), enabled: z.boolean(),
  queue: z.array(queueItem).max(1000), history: z.array(WebhookDelivery).max(100), loss: WebhookLoss.optional(),
  retryAt: number, failures: number, lastHeartbeat: number.optional(),
})
type State = z.infer<typeof saved>
type Credentials = { url: string; key: string }
type Vault = Pick<typeof secrets,'seal'|'unseal'>
type Bus = Pick<EventBus,'subscribe'|'snapshot'|'sample'|'lastSeq'>
interface Dependencies { directory?: string; vault?: Vault; bus?: Bus; send?: typeof post; vaultTimeout?: number }

async function syncDir(dir: string) {
  if (process.platform === 'win32') return
  const fd = await open(dir, 'r')
  try { await fd.sync() } finally { await fd.close() }
}

async function write(dir: string, state: State) {
  const path = join(dir, state.id + '.json'), tmp = path + '.tmp'
  const json = JSON.stringify(state)
  const fd = await open(tmp, 'w', 0o600)
  try {
    await fd.writeFile(digest(json) + '\n' + json)
    await fd.sync()
  } finally { await fd.close() }
  await rename(tmp, path)
  await syncDir(dir)
}

function parseEvent(body: string) {
  const event = PublicEventSchema.parse(JSON.parse(body))
  if (JSON.stringify(event) !== body) throw invalid()
  return event
}

function decode(text: string, id: string) {
  const json = text.slice(65)
  if (digest(json) !== text.slice(0,64)) throw invalid()
  const s = saved.parse(JSON.parse(json))
  WebhookInput.parse(s.options)
  if (s.id !== id || (!s.enabled && s.queue.length)) throw invalid()
  for (const item of s.queue) {
    const e = parseEvent(item.body)
    if (item.id !== e.id || e.test || e.event === STATE || !s.options.events.includes(e.event)) throw invalid()
  }
  for (const row of s.history) {
    parseEvent(row.body)
    if (row.digest !== digest(row.body)) throw invalid()
  }
  return s
}

class Target {
  suspended?: WebhookStatus['suspended']
  credentials?: Credentials
  controller?: AbortController
  editing = false
  afterSeq = 0
  losses = 0
  snapshotAttempts = 0
  snapshotData?: string
  snapshotAt = 0
  lastSnapshot = false
  heartbeatAt = 0
  private tail = Promise.resolve()
  private scheduled = false
  constructor(readonly dir: string, readonly state: State) {}

  lose(reason: NonNullable<State['loss']>['reason'], count = 1) {
    if (count) this.state.loss = { count: (this.state.loss?.count ?? 0) + count, at: Date.now(), reason }
  }

  // Coalesce arrivals while an earlier atomic replacement is in progress.
  save() {
    if (!this.scheduled) {
      this.scheduled = true
      this.tail = this.tail.then(async () => {
        this.scheduled = false
        if (this.suspended === 'disk') return
        try { await write(this.dir, this.state) } catch {
          this.suspended = 'disk'
          this.lose('disk')
          this.controller?.abort()
        }
      })
    }
    return this.tail
  }

  async commit() {
    await this.save()
    if (this.suspended === 'disk') throw new Error('Webhook storage unavailable')
  }

  async flush() { await this.tail }

  prune(now: number) {
    const s = this.state
    const before = s.queue.length + s.history.length
    const expired = s.queue.filter((item) => now - item.at >= DAY)
    if (expired.length) {
      this.lose('expired', expired.length)
      s.queue = s.queue.filter((item) => now - item.at < DAY)
    }
    let snapshots = 0
    s.history = s.history.filter((row) => now - row.at < 7 * DAY &&
      (!row.body.includes(`"event":"${STATE}"`) || ++snapshots <= SNAPSHOTS)).slice(0,100)
    return before !== s.queue.length + s.history.length
  }

  enqueue(event: PublicEvent, body: string, manual = false) {
    const s = this.state, now = Date.now()
    this.prune(now)
    if (s.queue.some((q) => q.id === event.id) || (!manual && s.history.some((r) => JSON.parse(r.body).id === event.id))) return false
    if (s.queue.length >= 1000 || s.queue.reduce((n,q) => n + Buffer.byteLength(q.body), Buffer.byteLength(body)) > 5 * 1024 * 1024) {
      this.lose('full')
      void this.save()
      return false
    }
    s.queue.push({ id: event.id, body, attempts: 0, at: now })
    void this.save()
    return true
  }

  snapshot(now: number) {
    if (this.state.enabled && this.state.options.events.includes(STATE)) this.snapshotAt ||= now
  }

  status(): WebhookStatus {
    const s = this.state, beat = s.options.heartbeat * 1000
    const off = !beat || !s.enabled || !s.options.events.includes(STATE)
    const last = s.history.find((r) => r.revision === s.revision && !JSON.parse(r.body).test)
    return structuredClone({ ...s.options, id: s.id, revision: s.revision, enabled: s.enabled, suspended: this.suspended,
      maskedUrl: this.credentials ? new URL(this.credentials.url).origin + '/••••' : '••••',
      pending: s.queue.length + Number(!!this.snapshotAt), sending: !!this.controller, loss: s.loss, last,
      nextAttempt: s.retryAt > Date.now() ? s.retryAt : undefined, lastHeartbeat: s.lastHeartbeat,
      heartbeatStatus: off ? 'off' : !s.lastHeartbeat ? 'waiting' : Date.now() - s.lastHeartbeat > beat * 2 + 10000 ? 'late' : 'healthy' })
  }
}

function result(body: string, revision: number, attempts: number, attempt: Attempt): WebhookDelivery {
  return { ...attempt, body, digest: digest(body), attempts, revision }
}

// Never reached the receiver: a captive portal or VPN answers for it, or the address isn't allowed.
const unreached = (a: Pick<Attempt,'reason'>) => a.reason === 'tls' || a.reason === 'blocked'

function retryable(a: Attempt) {
  return unreached(a) || a.reason === 'timeout' || a.reason === 'network' || a.code === 408 || a.code === 429 || (a.code ?? 0) >= 500
}

function backoff(s: Pick<State,'retryAt'|'failures'>, a: Attempt) {
  if (!a.reason) {
    s.retryAt = s.failures ? Date.now() + 500 : 0
    s.failures = 0
  } else if (retryable(a) || a.retryAt) {
    const delay = Math.min(300000,5000 * 2 ** Math.min(s.failures++,6))
    s.retryAt = Math.max(a.retryAt ?? 0, Date.now() + Math.ceil(delay * (0.5 + Math.random() / 2)))
  }
}

export class Webhooks {
  private targets = new Map<string,Target>()
  private corrupt = new Set<string>()
  private directory = ''
  private timer?: ReturnType<typeof setInterval>
  private subscription?: ReturnType<Bus['subscribe']>
  private active = new Set<AbortController>()
  private jobs = new Set<Promise<void>>()
  // Only associate an unsaved test with the exact URL and editing context that generated it.
  private busyDrafts = new Set<string>()
  private drafts = new Map<string, { history: WebhookDelivery[]; retryAt: number; failures: number }>()
  private draftKey(id: string | undefined, url: string) { return digest((id ?? '') + ':' + url) }
  private releaseDraft(key: string) {
    this.busyDrafts.delete(key)
    for (const candidate of this.drafts.keys()) {
      if (this.drafts.size <= 32) break
      if (!this.busyDrafts.has(candidate)) this.drafts.delete(candidate)
    }
  }
  private cursor = 0
  private bus: Bus
  private vault: Vault
  constructor(private deps: Dependencies = {}) {
    this.bus = deps.bus ?? events
    this.vault = deps.vault ?? secrets
  }

  private async seal(credentials: Credentials) {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        this.vault.seal(JSON.stringify(credentials)),
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(invalid()), this.deps.vaultTimeout ?? 2000) }),
      ])
    } catch { throw new Error('Webhook vault unavailable') }
    finally { clearTimeout(timeout) }
  }

  private async unlock(target: Target) {
    // Suspended while the keychain is slow (it may be asking the person), back once it answers. Not asked again: a
    // declined prompt would come back every time.
    const slow = setTimeout(() => { target.suspended ??= 'vault' }, this.deps.vaultTimeout ?? 2000)
    slow.unref()
    try {
      const creds = JSON.parse(await this.vault.unseal(target.state.sealed))
      if (!/^[\w-]{43}$/.test(creds.key)) throw invalid()
      validateUrl(creds.url,target.state.options)
      target.credentials = creds
      if (target.suspended === 'vault') target.suspended = undefined
    } catch { target.suspended ??= 'vault' }
    finally { clearTimeout(slow) }
  }

  async start() {
    if (this.timer) return
    this.directory = join(this.deps.directory ?? dataDir(), 'webhooks')
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    for (const file of await readdir(this.directory)) {
      const id = file.slice(0,-5)
      if (!file.endsWith('.json') || !WebhookId.safeParse(id).success) continue
      try {
        const state = decode(await readFile(join(this.directory,file),'utf8'), id)
        const target = new Target(this.directory,state)
        this.targets.set(id,target)
        void this.unlock(target) // the app's start doesn't wait for the keychain
        if (target.prune(Date.now())) await target.save()
        target.snapshot(Date.now())
      } catch { this.corrupt.add(id) }
    }
    this.subscription = this.bus.subscribe((e,c) => this.receive(e,c))
    this.timer = setInterval(() => this.tick(), 200)
    this.timer.unref()
    this.tick()
  }

  async stop() {
    clearInterval(this.timer)
    this.timer = undefined
    this.subscription?.()
    for (const c of this.active) c.abort()
    await Promise.allSettled([...this.jobs])
    await Promise.all([...this.targets.values()].map((t) => t.flush()))
    this.targets.clear()
    this.corrupt.clear()
    this.drafts.clear()
  }

  private receive(event: PublicEvent, context: EventContext) {
    if (event.test || event.event === STATE) return
    const body = JSON.stringify(PublicEventSchema.parse(event))
    for (const t of this.targets.values()) {
      const s = t.state
      if (event.seq <= t.afterSeq || (t.suspended && t.suspended !== 'vault') || !s.enabled || !matches(s.options.scope,context)) continue
      t.snapshot(Date.now() + 300)
      if (s.options.events.includes(event.event) && eligibleEvent(s.options.scope,event.event)) t.enqueue(event,body)
    }
  }

  private tick() {
    const now = Date.now(), all = [...this.targets.values()]
    const losses = this.subscription?.losses() ?? 0
    for (const t of all) {
      if (t.suspended || t.editing) continue
      const expired = t.prune(now)
      const lost = t.state.enabled && losses > t.losses
      if (lost) {
        t.lose('subscriber', losses - t.losses)
        // Loss notifications are global. Only a change in this destination's projection warrants a POST.
        if (!t.snapshotAt && t.state.options.events.includes(STATE)) {
          try {
            const data = this.bus.snapshot(t.state.options.scope).data
            if (JSON.stringify(data) !== t.snapshotData) t.snapshot(now)
          } catch { t.suspended = 'corrupt' }
        }
      }
      t.losses = losses
      if (expired || lost) void t.save()
      if (t.heartbeatAt && t.heartbeatAt <= now) t.snapshot(now)
    }
    for (let i = 0; i < all.length && this.active.size < 4; i++) {
      const t = all[this.cursor++ % all.length], s = t.state
      if (!s.enabled || t.suspended || !t.credentials || t.editing || t.controller || s.retryAt > now) continue
      const snapshot = !!t.snapshotAt && t.snapshotAt <= now && (!s.queue.length || !t.lastSnapshot)
      if (!snapshot && !s.queue.length) continue
      const job = this.deliver(t,snapshot).catch(() => { if (!t.suspended) t.suspended = 'corrupt' })
      this.jobs.add(job)
      void job.finally(() => this.jobs.delete(job))
    }
  }

  private async deliver(t: Target, snapshot: boolean) {
    const s = t.state, head = s.queue[0], revision = s.revision
    const ctl = t.controller = new AbortController()
    this.active.add(ctl)
    try {
      await t.flush()
      if (ctl.signal.aborted || t.suspended || (!snapshot && s.queue[0] !== head)) return
      let body: string
      t.lastSnapshot = snapshot
      if (snapshot) {
        t.snapshotAt = 0
        t.heartbeatAt = s.options.heartbeat ? Date.now() + s.options.heartbeat * 1000 : 0
        const current = PublicEventSchema.parse(this.bus.snapshot(s.options.scope))
        t.snapshotData = JSON.stringify(current.data)
        body = JSON.stringify(current)
      } else {
        body = head.body
        if (!s.options.events.includes(parseEvent(body).event)) throw invalid()
      }
      const a = await (this.deps.send ?? post)({ ...t.credentials!, access: s.options, body, signal: ctl.signal })
      if (ctl.signal.aborted || revision !== s.revision) return
      const reconnect = s.failures > 0 && !a.reason
      backoff(s,a)
      const count = snapshot ? ++t.snapshotAttempts : ++head.attempts
      const retry = retryable(a) && count < 8
      if (snapshot) {
        if (!a.reason) s.lastHeartbeat = Date.now()
        if (retry) t.snapshot(Date.now())
        else t.snapshotAttempts = 0
      } else {
        if (!retry && s.queue[0] === head) s.queue.shift()
        if (reconnect) t.snapshot(Date.now())
      }
      s.history.unshift(result(body, revision, count, { ...a, retryAt: retry ? s.retryAt : undefined }))
      t.prune(Date.now())
      await t.commit()
    } finally {
      this.active.delete(ctl)
      t.controller = undefined
    }
  }

  list() {
    return { destinations: [...this.targets.values()].map((t) => t.status()), corrupt: [...this.corrupt] }
  }

  private get(id: string) {
    const target = this.targets.get(id)
    if (!target) throw invalid()
    return target
  }

  history(id: string) {
    const t = this.get(id)
    if (t.prune(Date.now())) void t.save()
    return structuredClone(t.state.history)
  }

  private options(input: WebhookInput, target?: Target) {
    const parsed = WebhookInput.safeParse(input)
    if (!parsed.success) throw invalid()
    const { url = target?.credentials?.url, ...options } = parsed.data
    if (!url) throw invalid()
    try { return { options, url: validateUrl(url,options).url.href } }
    catch { throw invalid() }
  }

  async create(input: WebhookInput) {
    if (!this.timer) throw invalid()
    const { options, url } = this.options(input)
    const draftKey = this.draftKey(undefined, url)
    if (this.busyDrafts.has(draftKey)) throw new Error('Webhook busy')
    this.busyDrafts.add(draftKey)
    try {
      const draft = this.drafts.get(draftKey)
      const credentials = { url, key: key() }
      const sealed = await this.seal(credentials)
      const t = new Target(this.directory, { id: randomUUID(), revision: 1, options, sealed, enabled: false,
        history: [], queue: [], failures: 0, retryAt: 0 })
      t.credentials = credentials
      if (draft) Object.assign(t.state, draft)
      t.prune(Date.now())
      await t.commit()
      this.drafts.delete(draftKey)
      this.targets.set(t.state.id,t)
      return { destination: t.status(), key: credentials.key }
    } finally { this.releaseDraft(draftKey) }
  }

  private async change(id: string, edit: (t: Target) => Promise<void>) {
    const t = this.get(id)
    if (t.editing || t.suspended || !t.credentials) throw new Error('Webhook unavailable')
    t.editing = true
    try {
      await edit(t)
      await t.commit()
      return t.status()
    } finally { t.editing = false }
  }

  private cancel(t: Target) {
    t.controller?.abort()
    t.lose('cancelled', t.state.queue.length)
    t.state.queue = []
    t.snapshotAt = t.heartbeatAt = t.snapshotAttempts = 0
    t.snapshotData = undefined
    t.state.lastHeartbeat = undefined
    t.lastSnapshot = false
  }

  private activate(t: Target) {
    // A queued bus callback can run long after the event was published.
    t.afterSeq = this.bus.lastSeq
    // No receiver asked for this wait, and what was just changed may be the fix.
    if (t.state.history[0] && unreached(t.state.history[0])) t.state.retryAt = t.state.failures = 0
    t.losses = this.subscription?.losses() ?? 0
    t.snapshot(Date.now())
  }

  update(id: string, input: WebhookInput) {
    return this.change(id, async (t) => {
      const { options, url } = this.options(input,t)
      const s = t.state, previous = s.options
      const routing = (o: WebhookOptions) => JSON.stringify([o.scope.scope, ...[o.scope.projects,o.scope.providers,o.scope.workflows,o.events].map(a => [...a].sort()), o.allowLocal,o.allowHttp])
      const moved = url !== t.credentials!.url
      if (moved) {
        const credentials = { ...t.credentials!, url }
        s.sealed = await this.seal(credentials)
        t.credentials = credentials
        const draftKey = this.draftKey(id,url)
        const draft = this.drafts.get(draftKey)
        s.retryAt = draft?.retryAt ?? 0
        s.failures = draft?.failures ?? 0
        if (draft) {
          s.history = [...draft.history.map((row) => ({ ...row, revision: s.revision + 1 })), ...s.history].sort((a,b) => b.at - a.at)
          t.prune(Date.now())
          this.drafts.delete(draftKey)
        }
      }
      s.options = options
      if (moved || routing(options) !== routing(previous)) {
        this.cancel(t)
        s.revision++
        this.activate(t)
      } else if (options.heartbeat !== previous.heartbeat) t.snapshot(Date.now())
    })
  }

  enable(id: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw invalid()
    return this.change(id, async (t) => {
      if (t.state.enabled === enabled) return
      t.state.enabled = enabled
      if (!enabled) this.cancel(t)
      else this.activate(t)
    })
  }

  async rotate(id: string) {
    const next = key()
    await this.change(id, async (t) => {
      const credentials = { url: t.credentials!.url, key: next }
      t.state.sealed = await this.seal(credentials)
      t.controller?.abort()
      t.credentials = credentials
      t.snapshot(Date.now())
    })
    return { key: next }
  }

  async remove(id: string) {
    if (!WebhookId.safeParse(id).success) throw invalid()
    const t = this.targets.get(id)
    if (!t && !this.corrupt.has(id)) throw invalid()
    if (t) {
      if (t.editing) throw new Error('Webhook busy')
      t.editing = true
      t.state.enabled = false
      this.cancel(t)
      await t.flush()
    }
    try {
      const path = join(this.directory,id + '.json')
      await rm(path + '.tmp',{ force: true })
      await rm(path,{ force: true })
      await syncDir(this.directory)
      this.targets.delete(id)
      this.corrupt.delete(id)
    } catch {
      if (t) { t.editing = false; t.suspended = 'disk' }
      throw new Error('Webhook storage unavailable')
    }
  }

  replay(id: string, deliveryId: string) {
    return this.change(id, async (t) => {
      const s = t.state
      t.prune(Date.now())
      const entry = s.history.find((h) => h.deliveryId === deliveryId)
      if (!s.enabled || !entry || entry.revision !== s.revision) throw invalid()
      const e = parseEvent(entry.body)
      // The revision binds this exact body to the previously matched private scope.
      if (e.test || e.event === STATE || !s.options.events.includes(e.event) || !eligibleEvent(s.options.scope,e.event)) throw invalid()
      if (!t.enqueue(e,entry.body,true)) throw new Error('Webhook queue full or already pending')
    })
  }

  private testOptions(value: WebhookTest) {
    const parsed = WebhookTest.safeParse(value)
    if (!this.timer || !parsed.success) throw invalid()
    const { id, input, event } = parsed.data
    const t = id ? this.get(id) : undefined
    const { options, url } = this.options(input ?? t!.state.options,t)
    if (!options.events.includes(event) || !eligibleEvent(options.scope,event)) throw invalid()
    return { t, options, url, event }
  }

  preview(value: WebhookTest) {
    const { options: { scope }, event } = this.testOptions(value)
    const sample = this.bus.sample(event)
    if (!sample.test) throw invalid()
    const data = { ...sample.data }
    if ('active_runs' in data) {
      if (!matches(scope,{})) {
        delete data.meeting_active
        delete data.meeting_paused
      }
      if (!eligibleEvent(scope,'workflow.started')) delete data.active_workflows
    } else if ('provider' in data) {
      if (scope.scope === 'global') delete data.project_id
      else if (scope.scope === 'specific') data.project_id = freshId('prj')
      if (scope.workflows.length || event.startsWith('workflow.')) {
        data.workflow_id = freshId('wf')
        data.workflow_run_id = freshId('wfr')
        data.provider = scope.providers.find((p) => p !== 'antigravity') ?? 'codex'
      } else data.provider = scope.providers[0] ?? data.provider
      if ('run_id' in data) data.run_id = freshId('run')
      if ('request_id' in data) data.request_id = freshId('req')
    }
    return PublicEventSchema.parse({ ...sample, data })
  }

  async test(value: WebhookTest) {
    const { t, options, url } = this.testOptions(value)
    if (t?.suspended || (t && !t.credentials) || t?.editing || t?.controller || this.active.size >= 4) throw new Error('Webhook busy')
    const same = t && t.credentials!.url === url
    const draftKey = this.draftKey(t?.state.id,url)
    const draft = this.drafts.get(draftKey) ?? { history: [], failures: 0, retryAt: 0 }
    if ((t && t.state.retryAt > Date.now()) || (!same && draft.retryAt > Date.now())) throw new Error('Webhook retry pending')
    if (this.busyDrafts.has(draftKey)) throw new Error('Webhook busy')
    this.busyDrafts.add(draftKey)
    const ctl = new AbortController()
    this.active.add(ctl)
    if (t) t.controller = ctl
    try {
      const body = JSON.stringify(this.preview(value))
      const a = await (this.deps.send ?? post)({ url, key: same ? t.credentials!.key : key(), body, access: options, signal: ctl.signal })
      if (ctl.signal.aborted) throw new Error('Webhook test cancelled')
      const delivery = result(body, same ? t.state.revision : 1, 1, a)
      if (same) {
        if (a.reason && !unreached(a)) backoff(t.state,a)
        t.state.history.unshift(delivery)
        t.prune(Date.now())
        await t.commit()
      } else {
        if (a.reason && !unreached(a)) backoff(draft,a)
        draft.history.unshift(delivery)
        draft.history = draft.history.slice(0,100)
        this.drafts.set(draftKey,draft)
      }
      return structuredClone(delivery)
    } finally {
      this.releaseDraft(draftKey)
      if (t) t.controller = undefined
      this.active.delete(ctl)
    }
  }
}

export const webhooks = new Webhooks()
