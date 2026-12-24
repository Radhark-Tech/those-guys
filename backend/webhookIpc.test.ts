import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { ARGS, type CallName, type Calls } from '../shared/api'
import { toWire } from '../shared/wire'
import type { backend, Page } from '../sidecar/host'
import { fromJson } from '../sidecar/host/backend'
import { registerWebhooks, startWebhooks, stopWebhooks } from './webhookIpc'
import { webhooks } from './webhooks'
import { events } from './events'
import { post } from './webhooksTransport'

const root = vi.hoisted(() => ({ path: '' }))
vi.mock('../sidecar/host', () => ({ app: { path: () => root.path }, secrets: { seal: async () => 'sealed' } }))
vi.mock('./webhooksTransport', async (original) => ({
  ...await original<typeof import('./webhooksTransport')>(), post: vi.fn(),
}))

const main = {} as Page
const routes = new Map<string, Parameters<typeof backend.handle>[1]>()
const privateCalls = new Set<CallName>()
registerWebhooks({ handle: (name, run) => void routes.set(name, run) }, () => main, privateCalls)
const call = async (name: string, ...args: unknown[]) =>
  routes.get('webhooks:' + name)!(main, ...fromJson(JSON.parse(JSON.stringify(toWire(args)))))
const event = 'agent.completed'
const input = {
  name: 'Demo', url: 'https://example.invalid/private?secret=abc', description: '', events: [event],
  scope: { scope: 'all', projects: [], providers: [], workflows: [] }, allowHttp: false, allowLocal: false,
}

beforeEach(async () => {
  root.path = await mkdtemp(join(tmpdir(), 'tg-ipc-'))
  expect(await startWebhooks()).toBe(true)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(post).mockReset()
  await stopWebhooks()
  await rm(root.path, { recursive: true, force: true })
})

it('registers all ten private calls and rejects a different window before dispatch', async () => {
  const names = Object.keys(ARGS).filter((n) => n.startsWith('webhooks:'))
  expect(names).toHaveLength(10)
  expect(new Set(routes.keys())).toEqual(new Set(names))
  expect(privateCalls).toEqual(new Set(names))
  for (const run of routes.values()) await expect(run({} as Page, input)).rejects.toThrow(/^Webhook unavailable$/)
})

it('validates nested fields, ids, required URL and arity before engine dispatch', async () => {
  const create = vi.spyOn(webhooks, 'create')
  for (const value of [{ ...input, url: undefined }, { ...input, key: input.url }, { ...input, events: ['fake'] },
    { ...input, scope: { ...input.scope, providers: [input.url] } }]) {
    await expect(call('create', value)).rejects.toThrow(/^Invalid webhook configuration$/)
  }
  expect(create).not.toHaveBeenCalled()
  const replay = vi.spyOn(webhooks, 'replay')
  await expect(call('replay', randomUUID(), input.url)).rejects.toThrow(/^Invalid webhook configuration$/)
  expect(replay).not.toHaveBeenCalled()
  await expect(call('list', input)).rejects.toThrow(/^Invalid webhook configuration$/)
  await expect(call('history', '../private')).rejects.toThrow(/^Invalid webhook configuration$/)
})

it('keeps wire omissions, preview, temporary draft keys and saved keys distinct', async () => {
  vi.mocked(post).mockImplementation(async () => ({ at: Date.now(), durationMs: 1, code: 204, deliveryId: 'dlv_' + randomUUID() }))
  await expect(call('preview', { id: undefined, event, input })).resolves.toMatchObject({ test: true, event })
  expect(post).not.toHaveBeenCalled()
  await call('test', { event, input })
  expect(await call('list')).toEqual({ destinations: [], corrupt: [] })
  const { destination: { id }, key } = await call('create', input) as ReturnType<Calls['webhooks:create']>
  expect(vi.mocked(post).mock.calls[0][0].key).not.toBe(key)
  await call('update', id, { ...input, url: undefined })
  await call('test', { id, event, input: undefined })
  expect(vi.mocked(post).mock.calls[1][0].key).toBe(key)
  expect(await call('history', id)).toHaveLength(2)
  const list = JSON.stringify(await call('list'))
  expect(list).not.toContain(key)
  expect(list).not.toContain('secret=abc')
  await expect(call('rotate', id)).resolves.toMatchObject({ key: expect.any(String) })
  await call('enable', id, false)
  await call('remove', id)
})

it('strips raw transport errors and stacks while retaining known categories', async () => {
  vi.mocked(post).mockRejectedValueOnce(new Error(input.url))
  await expect(call('test', { event, input })).rejects.toThrow(/^Webhook unavailable$/)
  const error = new Error('Webhook busy')
  error.stack = input.url
  vi.spyOn(webhooks, 'create').mockRejectedValueOnce(error)
  const result = call('create', input)
  await expect(result).rejects.toThrow(/^Webhook busy$/)
  await expect(result).rejects.toMatchObject({ stack: expect.not.stringContaining(input.url) })
})

it('surfaces initialization failures without rejecting boot or returning an empty list', async () => {
  await stopWebhooks()
  vi.spyOn(events, 'start').mockRejectedValueOnce(new Error(input.url))
  const start = vi.spyOn(webhooks, 'start')
  expect(await startWebhooks()).toBe(false)
  expect(start).not.toHaveBeenCalled()
  await expect(call('list')).rejects.toThrow(/^Webhook unavailable$/)
  start.mockRejectedValueOnce(new Error(input.url))
  expect(await startWebhooks()).toBe(false)
  await expect(call('list')).rejects.toThrow(/^Webhook unavailable$/)
})

it('bounds shutdown even when a delivery never settles', async () => {
  vi.spyOn(webhooks, 'stop').mockImplementationOnce(() => new Promise(() => {}))
  await stopWebhooks()
  await expect(call('list')).rejects.toThrow(/^Webhook unavailable$/)
}, 2000)
