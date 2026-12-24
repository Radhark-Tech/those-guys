import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { eventCatalog, PublicEventSchema, type EventContext, type EventData, type EventName, type EventScope, type PublicEvent } from '../shared/events'
import { dataDir, replaceFile, withLock } from './store'

export function matches(s: EventScope, c: EventContext) {
  return (s.scope === 'all' || (s.scope === 'global' ? !c.projectId : !!c.projectId && s.projects.includes(c.projectId)))
    && (!s.providers.length || !!c.provider && s.providers.includes(c.provider))
    && (!s.workflows.length || !!c.workflowId && s.workflows.includes(c.workflowId))
}

export const freshId = (kind: string) => kind + '_' + randomBytes(16).toString('hex')
const identity = z.strictObject({
  key: z.string().regex(/^[a-f0-9]{64}$/), instance: z.string().regex(/^ins_[a-f0-9]{32}$/), ceiling: z.int().nonnegative(),
})
const block = 1_000_000

// No fallback on malformed data: a new identity or an old ceiling would break ordering.
function reserve() {
  const dir = dataDir()
  mkdirSync(dir, { recursive: true })
  return withLock('events', () => {
    const path = join(dir, 'events.json')
    let old: z.infer<typeof identity>
    try {
      old = identity.parse(JSON.parse(readFileSync(path, 'utf8')))
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw new Error('Invalid event identity')
      old = { key: randomBytes(32).toString('hex'), instance: freshId('ins'), ceiling: 0 }
    }
    const next = identity.parse({ ...old, ceiling: old.ceiling + block })
    const fd = openSync(path + '.tmp', 'w', 0o600)
    try {
      writeFileSync(fd, JSON.stringify(next))
      fsyncSync(fd)
    } finally { closeSync(fd) }
    replaceFile(path + '.tmp', path)
    if (process.platform !== 'win32') {
      const folder = openSync(dir, 'r')
      try { fsyncSync(folder) } finally { closeSync(folder) }
    }
    return next
  })
}

type Listener = (event: PublicEvent, context: EventContext) => void | Promise<void>
type Delivery = [PublicEvent, EventContext]
type Subscriber = { listen: Listener; queue: Delivery[]; draining?: Promise<void>; lost: number }
type Run = { context: EventContext; requests: Map<string, 'approval' | 'input' | 'async'> }

export class EventBus {
  private current?: ReturnType<typeof reserve>
  private seq = 0
  private subscribers = new Set<Subscriber>()
  private runs = new Map<string, Run>()
  private workflows = new Map<string, EventContext>()
  private recordings = new Map<string, boolean>()
  lost = 0
  get active() { return !!this.current }
  get lastSeq() { return this.seq }

  async start() {
    if (this.current) return
    this.current = reserve()
    this.seq = this.current.ceiling - block
  }

  async stop() {
    this.current = undefined
    this.runs.clear()
    this.workflows.clear()
    this.recordings.clear()
    const subs = [...this.subscribers]
    await Promise.all(subs.map((s) => s.draining))
    this.subscribers.clear()
  }

  opaque(kind: string, value: string) {
    if (!this.current) return ''
    return kind + '_' + createHmac('sha256', this.current.key).update(kind + '\0' + value).digest('hex').slice(0, 32)
  }

  private envelope(event: EventName, data: unknown, test: boolean): PublicEvent {
    const state = this.current
    if (!state || this.seq >= state.ceiling) throw new Error('Events unavailable')
    const seq = ++this.seq
    if (seq === state.ceiling - 10_000) setImmediate(() => {
      if (this.current !== state) return
      try {
        const next = reserve()
        if (next.instance !== state.instance || next.ceiling !== state.ceiling + block) throw new Error()
        this.current = next
      } catch { this.lost++ }
    })
    const result = PublicEventSchema.parse({ event, data, test, seq, version: 1, timestamp: new Date().toISOString(),
      id: freshId('evt'), source: { application: 'those-guys', instance_id: state.instance } })
    Object.freeze(result.data)
    Object.freeze(result.source)
    return Object.freeze(result)
  }

  subscribe(listen: Listener) {
    const sub: Subscriber = { listen, queue: [], lost: 0 }
    this.subscribers.add(sub)
    return Object.assign(() => {
      this.subscribers.delete(sub)
      sub.queue.length = 0
    }, { losses: () => sub.lost })
  }

  private async drain(s: Subscriber) {
    try {
      while (s.queue.length) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        const item = s.queue.shift()
        if (!item) break
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([s.listen(...item), new Promise<never>((_, reject) => { timer = setTimeout(reject, 5000) })])
        } catch { s.lost++ } finally { clearTimeout(timer) }
      }
    } finally { s.draining = undefined }
  }

  publish<K extends Exclude<EventName, 'state.snapshot'>>(name: K, data: EventData<K>, context: EventContext) {
    if (!this.current) return
    const ctx = Object.freeze({ ...context })
    let event: PublicEvent
    try { event = this.envelope(name, data, false) } catch { this.lost++; return }
    this.reduce(event, ctx)
    for (const s of this.subscribers) {
      if (s.queue.length >= 1000) { s.lost++; continue }
      s.queue.push([event, ctx])
      s.draining ??= this.drain(s)
    }
  }

  private reduce(e: PublicEvent, context: EventContext) {
    switch (e.event) {
      case 'agent.started': this.runs.set(e.data.run_id, { context, requests: new Map() }); break
      case 'agent.completed': case 'agent.failed': case 'agent.interrupted': this.runs.delete(e.data.run_id); break
      case 'workflow.started': this.workflows.set(e.data.workflow_run_id, context); break
      case 'workflow.completed': case 'workflow.failed': case 'workflow.interrupted': this.workflows.delete(e.data.workflow_run_id); break
      case 'meeting.started': case 'meeting.paused': case 'meeting.resumed': this.recordings.set(e.data.recording_id, e.event === 'meeting.paused'); break
      case 'meeting.ended': this.recordings.delete(e.data.recording_id); break
      case 'permission.requested': case 'question.asked': case 'plan.ready':
        this.runs.get(e.data.run_id)?.requests.set(e.data.request_id, !e.data.blocking ? 'async' : e.event === 'question.asked' ? 'input' : 'approval')
        break
      case 'permission.resolved': case 'question.answered': case 'question.closed': case 'plan.resolved':
        this.runs.get(e.data.run_id)?.requests.delete(e.data.request_id)
    }
  }

  sample(name: EventName) { return this.envelope(name, eventCatalog[name].example, true) }

  snapshot(scope: EventScope) {
    const data: EventData<'state.snapshot'> = {
      active_runs: 0, waiting_for_input: 0, waiting_for_approval: 0, pending_async_questions: 0, runs_needing_attention: 0,
    }
    if (!scope.providers.length || scope.providers.some((p) => p !== 'antigravity'))
      data.active_workflows = [...this.workflows.values()].filter((c) => matches(scope, c)).length
    for (const { context, requests } of this.runs.values()) {
      if (!matches(scope, context)) continue
      data.active_runs++
      if (requests.size) data.runs_needing_attention++
      const pending = [...requests.values()]
      if (pending.includes('approval')) data.waiting_for_approval++
      if (pending.some((x) => x !== 'async')) data.waiting_for_input++
      data.pending_async_questions += pending.filter((x) => x === 'async').length
    }
    if (matches(scope, {})) {
      data.meeting_active = this.recordings.size > 0
      data.meeting_paused = [...this.recordings.values()].includes(true)
    }
    return this.envelope('state.snapshot', data, false)
  }
}

export const events = new EventBus()
