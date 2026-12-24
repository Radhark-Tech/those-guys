import { z } from 'zod'
import { ARGS, badArgs, type CallName, type Calls } from '../shared/api'
import { WebhookDelivery, WebhookId, WebhookInput, WebhookTest } from '../shared/webhooks'
import type { backend, Page } from '../sidecar/host'
import { events } from './events'
import { webhooks } from './webhooks'

const invalid = 'Invalid webhook configuration'
const safeErrors = new Set([
  invalid, 'Webhook unavailable', 'Webhook busy', 'Webhook vault unavailable', 'Webhook storage unavailable',
  'Webhook retry pending', 'Webhook queue full or already pending', 'Webhook test cancelled',
])

let ready = false
export async function startWebhooks() {
  try {
    await events.start()
    // The engine unlocks destinations concurrently with a two-second vault deadline.
    await webhooks.start()
    ready = true
  } catch {
    ready = false // surface the failure on list, never present an empty installation
  }
  return ready
}

export async function stopWebhooks() {
  ready = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Drain the bus before aborting deliveries and flushing each local queue.
    await Promise.race([
      events.stop().finally(() => webhooks.stop()),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 500) }),
    ])
  } catch { /* best effort at exit */ }
  finally { clearTimeout(timer) }
}

type Name = Extract<CallName, `webhooks:${string}`>
type Result<K extends Name> = ReturnType<Calls[K]>

/** Register directly on the desktop bridge, never in the Phone/local or fallback dispatch tables. */
export function registerWebhooks(ipc: typeof backend, main: () => Page | undefined, privateCalls: Set<CallName>) {
  function route<K extends Name>(name: K, schema: z.ZodType<Parameters<Calls[K]>>, run: (...args: Parameters<Calls[K]>) => Result<K> | Promise<Result<K>>) {
    privateCalls.add(name)
    ipc.handle(name, async (page, ...args) => {
      if (!page || page !== main() || !ready) throw new Error('Webhook unavailable')
      try {
        if (badArgs(ARGS[name], args)) throw new Error(invalid)
        const parsed = schema.safeParse(args)
        if (!parsed.success) throw new Error(invalid)
        return await run(...parsed.data)
      } catch (error) {
        // Never pass through transport messages, validator details or original stacks.
        throw new Error(error instanceof Error && safeErrors.has(error.message) ? error.message : 'Webhook unavailable')
      }
    })
  }

  route('webhooks:list', z.tuple([]), () => webhooks.list())
  route('webhooks:history', z.tuple([WebhookId]), (id) => webhooks.history(id))
  route('webhooks:create', z.tuple([WebhookInput.refine((v) => !!v.url)]), (input) => webhooks.create(input))
  route('webhooks:update', z.tuple([WebhookId, WebhookInput]), (id, input) => webhooks.update(id, input))
  route('webhooks:enable', z.tuple([WebhookId, z.boolean()]), (id, enabled) => webhooks.enable(id, enabled))
  route('webhooks:rotate', z.tuple([WebhookId]), (id) => webhooks.rotate(id))
  route('webhooks:remove', z.tuple([WebhookId]), (id) => webhooks.remove(id))
  route('webhooks:replay', z.tuple([WebhookId, WebhookDelivery.shape.deliveryId]), (id, delivery) => webhooks.replay(id, delivery))
  route('webhooks:test', z.tuple([WebhookTest]), (test) => webhooks.test(test))
  route('webhooks:preview', z.tuple([WebhookTest]), (test) => webhooks.preview(test))
}
