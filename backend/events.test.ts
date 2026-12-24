import { beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eventNames, PublicEventSchema, type EventScope, type PublicEvent } from '../shared/events'
import type { ChatMeta } from '../shared/types'
import type { RunOptions } from './agents/claude'
import { events, matches } from './events'
import { turnFacts, workflowFacts } from './eventRuns'
import * as chats from './chats'
import { answerAsync } from './agents/asyncQuestions'

const fake = vi.hoisted(() => ({ dir: '', run: vi.fn<(o: RunOptions) => Promise<void>>() }))
vi.mock('../sidecar/host', () => ({ app: { path: () => fake.dir, packaged: false }, Window: {}, desktop: {} }))
vi.mock('./agents/turn', () => ({ runAgent: fake.run }))
vi.mock('./agents/codex', () => ({ codexOnce: async () => '**Goal:** private' }))
vi.mock('./agents/versions', () => ({ outdated: vi.fn(), outdatedNow: vi.fn() }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => ({ id, provider: id }) }))
vi.mock('./brain', () => ({ getBrain: () => ({}) }))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
const scope: EventScope = { scope: 'all', projects: [], providers: [], workflows: [] }
const model = { model: 'x', accountId: 'codex', effort: 'low' }
const meta = (id: string, projectId = 'private') => ({ id, projectId } as ChatMeta)
const seen: PublicEvent[] = []
const types = () => seen.map((e) => e.event)
const state = (s = scope) => events.snapshot(s).data

beforeEach(async () => {
  fake.dir = mkdtempSync(join(tmpdir(), 'tg-events-'))
  chats.setProjectResolver(() => fake.dir)
  seen.length = 0
  await events.start()
  events.subscribe((e) => { seen.push(e) })
  return async () => {
    vi.restoreAllMocks()
    await chats.flushLogs()
    await events.stop()
    rmSync(fake.dir, { recursive: true, force: true })
  }
})

it('validates every example strictly and isolates tests and snapshots', async () => {
  expect(eventNames).toHaveLength(22)
  for (const name of eventNames) {
    const e = events.sample(name)
    expect(e.test).toBe(true)
    expect(PublicEventSchema.parse(e)).toEqual(e)
    expect(PublicEventSchema.safeParse({ ...e, data: { ...e.data, prompt: 'secret' } }).success).toBe(false)
    expect(PublicEventSchema.safeParse({ ...e, extra: true }).success).toBe(false)
  }
  expect(state()).toMatchObject({ active_runs: 0, active_workflows: 0, meeting_active: false })
  await events.stop()
  expect(seen).toEqual([])
})

it('reserves before use, skips the rest on restart, and fails closed on corruption', async () => {
  const path = join(fake.dir, 'events.json')
  const stored = readFileSync(path, 'utf8')
  const before = events.snapshot(scope)
  const id = events.opaque('ch', 'same')
  expect(events.opaque('wf', 'same')).not.toBe(id)
  expect(readFileSync(path, 'utf8')).toBe(stored)
  await events.stop()
  await events.start()
  const next = events.snapshot(scope)
  expect(next.source).toEqual(before.source)
  expect(next.seq).toBeGreaterThan(JSON.parse(stored).ceiling)
  expect(events.opaque('ch', 'same')).toBe(id)
  await events.stop()
  writeFileSync(path, '{')
  await expect(events.start()).rejects.toThrow('Invalid event identity')
  expect(readFileSync(path, 'utf8')).toBe('{')
})

it('counts A/B/C once each, measures the union of waits and filters before aggregation', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const a = turnFacts(meta('a'), 'codex')!, b = turnFacts(meta('b', 'quick'), 'claude')!, c = turnFacts(meta('c', 'other'), 'codex')!
  clock.mockReturnValue(2000)
  a.observe({ t: 'permission', reqId: 'one', tool: 'private', summary: 'secret' })
  clock.mockReturnValue(5000)
  a.observe({ t: 'plan', reqId: 'two', plan: 'secret' })
  for (const run of [a, b]) run.observe({ t: 'question', reqId: 'three', questions: [], questionItemId: 'private' })
  expect(state()).toEqual({ active_runs: 3, waiting_for_input: 1, waiting_for_approval: 1, runs_needing_attention: 2,
    pending_async_questions: 2, active_workflows: 0, meeting_active: false, meeting_paused: false })
  expect(state({ ...scope, scope: 'global' })).toMatchObject({ active_runs: 1, pending_async_questions: 1, waiting_for_input: 0 })
  const only: EventScope = { ...scope, scope: 'specific', projects: ['private'], providers: ['codex'] }
  expect(state(only)).toMatchObject({ active_runs: 1, waiting_for_approval: 1 })
  expect(state(only)).not.toHaveProperty('meeting_active')
  expect(state({ ...only, workflows: ['w'] })).toMatchObject({ active_runs: 0 })
  expect(matches(only, { projectId: 'private' })).toBe(false)
  clock.mockReturnValue(8000)
  a.observe({ t: 'permission_done', reqId: 'one', decision: 'deny' })
  clock.mockReturnValue(10000)
  a.observe({ t: 'plan_done', reqId: 'two', reply: { feedback: 'secret' } })
  clock.mockReturnValue(12000)
  a.observe({ t: 'turn_end' })
  a.finish()
  a.finish()
  b.finish()
  c.finish()
  clock.mockRestore()
  expect(state()).toMatchObject({ active_runs: 0, pending_async_questions: 0 })
  await events.stop()
  expect(seen.find((e) => e.event === 'agent.completed')?.data).toMatchObject({ duration_ms: 12000, waiting_duration_ms: 8000, running_duration_ms: 4000 })
  expect(seen.find((e) => e.event === 'permission.resolved')?.data).toMatchObject({ status: 'denied' })
  expect(seen.find((e) => e.event === 'plan.resolved')?.data).toMatchObject({ status: 'changes_requested' })
  expect(JSON.stringify(seen)).not.toMatch(/private|secret/)
})

it('isolates slow and throwing subscribers and preserves immutable ordered facts', async () => {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  events.subscribe(() => wait)
  const bad = events.subscribe(() => { throw new Error('synthetic') })
  const run = turnFacts(meta('a'), 'codex')!
  run.observe({ t: 'error', text: 'secret' })
  run.observe({ t: 'turn_end' })
  run.finish()
  expect(seen).toEqual([])
  await vi.waitFor(() => expect(types()).toEqual(['agent.started', 'agent.failed']))
  release()
  await events.stop()
  expect(bad.losses()).toBe(2)
  expect(Object.isFrozen(seen[0].data)).toBe(true)
  expect(seen[1].seq).toBeGreaterThan(seen[0].seq)
})

it('tracks one worker permission, treats abort as cancellation and ignores a busy rejection', async () => {
  const lead = chats.createChat('p', model)
  const chat = chats.createChat('p', model, 'auto', { title: 'private', lead: { chatId: lead.id, role: 'private' } })
  fake.run.mockImplementationOnce(async (o) => {
    await o.askPermission('Bash', 'secret')
    o.emit({ t: 'error', text: 'aborted' })
  })
  const task = chats.sendMessage(chat.id, 'x', { raw: true })
  await chats.sendMessage(chat.id, 'x', { raw: true })
  expect(state()).toMatchObject({ active_runs: 1, waiting_for_approval: 1 })
  chats.interrupt(chat.id)
  await task
  await events.stop()
  expect(types()).toEqual(['agent.started', 'permission.requested', 'permission.resolved', 'agent.interrupted'])
  expect(seen[0].data).toMatchObject({ role: 'worker', leader_chat_id: expect.stringMatching(/^ch_/) })
  expect(seen[2].data).toMatchObject({ status: 'cancelled' })
  expect(JSON.stringify(seen)).not.toContain(lead.id)
})

it('uses ACK, explicit dismissal and expiration for nonblocking Codex questions', async () => {
  const chat = chats.createChat('p', model)
  fake.run.mockImplementationOnce(async (o) => {
    let accept = false
    const open = () => o.onAsyncQuestion!({ question: 'Q', header: 'h', options: [], multiSelect: false }, 'item', (_, ack) => ack(accept))
    const req = () => {
      const last = chats.getChat(chat.id).entries.at(-1)
      if (last?.t !== 'question') throw new Error('missing request')
      return last.reqId
    }
    const close = open()
    expect(await answerAsync(req(), { Q: 'private' })).toBe(false)
    expect(state()).toMatchObject({ pending_async_questions: 1, waiting_for_input: 0 })
    accept = true
    expect(await answerAsync(req(), { Q: 'private' })).toBe(true)
    close()
    open()
    await answerAsync(req(), null)
    open()()
    o.emit({ t: 'turn_end' })
  })
  await chats.sendMessage(chat.id, 'x', { raw: true })
  await events.stop()
  expect(types().filter((name) => name.startsWith('question.'))).toEqual(['question.asked', 'question.answered', 'question.asked', 'question.closed', 'question.asked', 'question.closed'])
  expect(seen.filter((e) => e.event === 'question.closed').map((e) => e.data.status)).toEqual(['dismissed', 'expired'])
})

it('reuses Claude without duplicating idle closure or splitting in-turn steers', async () => {
  const chat = chats.createChat('p', { ...model, accountId: 'claude' })
  let live!: RunOptions
  fake.run.mockImplementationOnce(async (o) => {
    live = o
    o.onLive!({ steer: async () => true })
    o.emit({ t: 'turn_end' })
    o.onBusy!(false)
    await new Promise<void>((resolve) => o.signal.addEventListener('abort', () => resolve()))
  })
  const task = chats.sendMessage(chat.id, 'x', { raw: true })
  await chats.sendMessage(chat.id, 'next', { raw: true })
  await chats.steer(chat.id, 'same')
  live.emit({ t: 'turn_end' })
  live.onBusy!(false)
  chats.interrupt(chat.id)
  await task
  await events.stop()
  expect(types()).toEqual(['agent.started', 'agent.completed', 'agent.started', 'agent.completed'])
  expect(seen[0].data).not.toEqual(seen[2].data)
})

it('links implementation to the plan and finishes the workflow only after its continuation', async () => {
  const chat = chats.createChat('p', model, 'plan', { title: 'test', workflowId: 'secret' })
  const workflow = workflowFacts(chat, 'codex')
  fake.run.mockImplementationOnce(async (o) => {
    const plan = o.askPlan('secret')
    const card = chats.getChat(chat.id).entries.at(-1)
    if (card?.t === 'plan') chats.answerAsk(card.reqId, { implement: true, model: { ...model, accountId: 'claude' } })
    await plan
    o.emit({ t: 'turn_end' })
  }).mockImplementationOnce(async (o) => {
    o.onInterrupted?.('signal')
    o.emit({ t: 'error', text: 'process closed' })
  })
  await chats.sendMessage(chat.id, 'x', { raw: true, workflow })
  await events.stop()
  expect(types()).toEqual(['workflow.started', 'agent.started', 'plan.ready', 'plan.resolved', 'agent.completed', 'agent.started', 'agent.interrupted', 'workflow.interrupted'])
  const runs = seen.filter((e) => e.event === 'agent.started')
  expect(runs.map((e) => e.data.provider)).toEqual(['codex', 'claude'])
  expect(runs[1].data.parent_run_id).toBe(runs[0].data.run_id)
  expect(seen[6].data).toMatchObject({ reason: 'signal' })
})

it('counts queue losses independently of projection and drains the retained events in order', async () => {
  const listener = events.subscribe(() => {})
  for (let i = 0; i < 501; i++) turnFacts(meta(String(i)), 'codex')!.finish()
  expect(listener.losses()).toBe(2)
  expect(state()).toMatchObject({ active_runs: 0 })
  await events.stop()
  expect(seen).toHaveLength(1000)
  expect(seen.every((e, i) => !i || e.seq > seen[i - 1].seq)).toBe(true)
})

it('ignores a late ACK after abort, even if the adapter closes twice', async () => {
  const chat = chats.createChat('p', model)
  fake.run.mockImplementationOnce(async (o) => {
    let ack!: (ok: boolean) => void
    const close = o.onAsyncQuestion!({ question: 'Q', header: 'h', options: [], multiSelect: false }, 'item', (_, send) => { ack = send })
    const card = chats.getChat(chat.id).entries.at(-1)
    if (card?.t !== 'question') throw new Error()
    const reply = answerAsync(card.reqId, { Q: 'private' })
    chats.interrupt(chat.id)
    close()
    ack(true)
    close()
    expect(await reply).toBe(false)
  })
  await chats.sendMessage(chat.id, 'x', { raw: true })
  await events.stop()
  expect(types()).toEqual(['agent.started', 'question.asked', 'question.closed', 'agent.interrupted'])
  expect(seen[2].data).toMatchObject({ status: 'cancelled' })
})

it('never reconstructs a run from imported history, a handoff brief or chatTask', async () => {
  const chat = chats.importChat('p', 'imported', model, 'private', [
    { t: 'user', text: 'private', ts: 1 }, { t: 'turn_end', ts: 2 },
  ])
  await chats.handoffChat(chat.id)
  await chats.chatTask(chat.id, async ({ say }) => say('private'))
  expect(state()).toMatchObject({ active_runs: 0 })
  await events.stop()
  expect(seen).toEqual([])
})

it('keeps synchronous questions blocking until accepted and distinguishes dismissal from abort', async () => {
  const chat = chats.createChat('p', model)
  fake.run.mockImplementationOnce(async (o) => {
    for (const reply of [null, { Q: 'private' }]) {
      const answer = o.askQuestions([{ question: 'Q', header: 'h', options: [], multiSelect: false }])
      const card = chats.getChat(chat.id).entries.at(-1)
      if (card?.t !== 'question') throw new Error()
      expect(state()).toMatchObject({ waiting_for_input: 1, pending_async_questions: 0 })
      chats.answerAsk(card.reqId, reply)
      await answer
    }
    o.emit({ t: 'turn_end' })
  })
  await chats.sendMessage(chat.id, 'x', { raw: true })
  await events.stop()
  expect(types()).toEqual(['agent.started', 'question.asked', 'question.closed', 'question.asked', 'question.answered', 'agent.completed'])
  expect(seen[2].data).toMatchObject({ status: 'dismissed' })
})

it('times out a stalled subscriber and advances its own queue', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const stalled = vi.fn<() => Promise<void>>().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(undefined)
    const unsubscribe = events.subscribe(stalled)
    turnFacts(meta('a'), 'codex')!.finish()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stalled).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(5001)
    await events.stop()
    expect(unsubscribe.losses()).toBe(1)
    expect(stalled).toHaveBeenCalledTimes(2)
    expect(types()).toEqual(['agent.started', 'agent.interrupted'])
  } finally { vi.useRealTimers() }
})
