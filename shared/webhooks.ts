import { z } from 'zod'
import { eventNames, type EventName } from './events'

export const WebhookId = z.string().uuid()
export const WebhookEvent = z.enum(eventNames)
const unique = <T>(values: T[]) => values.length === new Set(values).size
const selection = z.array(z.string().min(1).max(256)).max(256).refine(unique)
export const WebhookScope = z.strictObject({
  scope: z.enum(['all','global','specific']),
  projects: selection,
  providers: z.array(z.enum(['claude','codex','opencode','antigravity'])).max(4).refine(unique),
  workflows: selection,
}).refine((s) => (s.scope === 'specific') === !!s.projects.length)

export const WebhookOptions = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(256),
  scope: WebhookScope,
  events: z.array(WebhookEvent).min(1).max(eventNames.length).refine(unique),
  heartbeat: z.union([z.literal(0), z.literal(30), z.literal(60), z.literal(300), z.literal(900)]).default(60),
  allowLocal: z.boolean(),
  allowHttp: z.boolean(),
})
export type WebhookOptions = z.infer<typeof WebhookOptions>
export function eligibleEvent(s: WebhookOptions['scope'], event: EventName) {
  const noWorkflow = s.providers.length === 1 && s.providers[0] === 'antigravity'
  if (noWorkflow && (s.workflows.length || event.startsWith('workflow.'))) return false
  return !event.startsWith('meeting.') || (s.scope !== 'specific' && !s.providers.length && !s.workflows.length)
}
export const WebhookInput = WebhookOptions.extend({ url: z.string().min(1).max(2048).optional() })
  .refine((o) => (!o.allowHttp || o.allowLocal) && o.events.some((e) => eligibleEvent(o.scope,e)))
export type WebhookInput = z.infer<typeof WebhookInput>
export const WebhookTest = z.strictObject({ id: WebhookId.optional(), input: WebhookInput.optional(), event: WebhookEvent })
  .refine((v) => !!v.id || !!v.input?.url)
export type WebhookTest = z.infer<typeof WebhookTest>
export const WebhookDelivery = z.strictObject({
  deliveryId: z.string().regex(/^dlv_[a-f0-9-]{36}$/), at: z.int().nonnegative(), durationMs: z.int().nonnegative(),
  reason: z.enum(['blocked','tls','network','timeout','cancelled','http']).optional(), code: z.int().min(200).max(599).optional(),
  retryAt: z.int().nonnegative().optional(), attempts: z.int().min(1).max(8), revision: z.int().positive(),
  body: z.string().max(8192), digest: z.string().regex(/^[a-f0-9]{64}$/),
})
export type WebhookDelivery = z.infer<typeof WebhookDelivery>
export const WebhookLoss = z.strictObject({
  at: z.int().nonnegative(), count: z.int().nonnegative(),
  reason: z.enum(['expired','full','cancelled','disk','subscriber']),
})
export type WebhookStatus = WebhookOptions & {
  id: string; revision: number; enabled: boolean; maskedUrl: string; pending: number; sending: boolean
  suspended?: 'vault' | 'disk' | 'corrupt'
  loss?: z.infer<typeof WebhookLoss>
  last?: WebhookDelivery
  nextAttempt?: number
  heartbeatStatus: 'off' | 'waiting' | 'healthy' | 'late'
  lastHeartbeat?: number
}
