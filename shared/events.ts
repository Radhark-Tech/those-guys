import { z } from 'zod'
import type { Provider } from './types'

export type EventScope = { scope: 'all' | 'global' | 'specific'; projects: string[]; providers: Provider[]; workflows: string[] }
export type EventContext = { projectId?: string; provider?: Provider; workflowId?: string }
const id = (prefix: string) => z.string().regex(new RegExp('^' + prefix + '_[0-9a-f]{32}$'))
const demo = (prefix: string) => prefix + '_' + '0123456789abcdef'.repeat(2)
const provider = z.enum(['claude', 'codex', 'opencode', 'antigravity'])
const number = z.int().nonnegative()
const reason = z.enum(['user_cancelled', 'signal', 'provider_error', 'premature_exit', 'interrupted']).optional()
const project = { project_id: id('prj').optional(), workflow_id: id('wf').optional(), workflow_run_id: id('wfr').optional(), provider }
const run = { ...project, chat_id: id('ch'), run_id: id('run') }
const agent = { ...run, role: z.enum(['main', 'worker']), leader_chat_id: id('ch').optional(), parent_run_id: id('run').optional() }
const times = { duration_ms: number, waiting_duration_ms: number, running_duration_ms: number }
const request = { ...run, role: z.enum(['main', 'worker']).optional(), request_id: id('req'), blocking: z.boolean() }
const blocking = { ...request, blocking: z.literal(true) }
const meeting = { meeting_id: id('mtg') }
const recording = { ...meeting, recording_id: id('rec') }
const workflow = { ...project, workflow_id: id('wf'), workflow_run_id: id('wfr'), chat_id: id('ch') }
const example = { chat_id: demo('ch'), run_id: demo('run'), provider: 'codex', project_id: demo('prj') } as const
const a = { ...example, role: 'main' } as const
const durations = { duration_ms: 183000, waiting_duration_ms: 23000, running_duration_ms: 160000 }
const q = { ...example, role: 'main', request_id: demo('req'), blocking: true } as const
const rec = { meeting_id: demo('mtg'), recording_id: demo('rec') }
const wf = { workflow_id: demo('wf'), workflow_run_id: demo('wfr'), provider: 'claude', chat_id: demo('ch') } as const
const snapshot = z.strictObject({
  active_runs: number, waiting_for_input: number, waiting_for_approval: number, pending_async_questions: number,
  runs_needing_attention: number, active_workflows: number.optional(), meeting_active: z.boolean().optional(), meeting_paused: z.boolean().optional(),
}).refine((s) => (s.meeting_active === undefined) === (s.meeting_paused === undefined))
const entry = <S extends z.ZodType>(group: string, description: string, schema: S, example: z.output<S>) => ({ group, description, schema, example })

export const eventCatalog = {
  'agent.started': entry('Agents', 'Main agent or worker started a turn.', z.strictObject({ ...agent, status: z.literal('running') }), { ...a, status: 'running' }),
  'agent.completed': entry('Agents', 'Turn completed successfully.', z.strictObject({ ...agent, ...times, status: z.literal('success') }), { ...a, ...durations, status: 'success' }),
  'agent.failed': entry('Agents', 'Turn ended with an error.', z.strictObject({ ...agent, ...times, status: z.literal('failed'), reason }), { ...a, ...durations, status: 'failed' }),
  'agent.interrupted': entry('Agents', 'Run interrupted before completion.', z.strictObject({ ...agent, ...times, status: z.literal('interrupted'), reason }), { ...a, ...durations, status: 'interrupted' }),
  'permission.requested': entry('Interactions', 'An action needs approval.', z.strictObject({ ...blocking }), { ...q }),
  'permission.resolved': entry('Interactions', 'Permission allowed, denied or cancelled.', z.strictObject({ ...blocking, status: z.enum(['allowed', 'denied', 'cancelled']) }), { ...q, status: 'allowed' }),
  'question.asked': entry('Interactions', 'A blocking or asynchronous question was asked.', z.strictObject({ ...request }), { ...q, blocking: false }),
  'question.answered': entry('Interactions', 'Agent acknowledged the answer (ACK).', z.strictObject({ ...request, status: z.enum(['answered']) }), { ...q, blocking: false, status: 'answered' }),
  'question.closed': entry('Interactions', 'Unanswered question dismissed, expired or cancelled.', z.strictObject({ ...request, status: z.enum(['dismissed', 'expired', 'cancelled']) }), { ...q, blocking: false, status: 'dismissed' }),
  'plan.ready': entry('Interactions', 'Plan ready for review.', z.strictObject({ ...blocking }), { ...q }),
  'plan.resolved': entry('Interactions', 'Plan approved, changes requested, dismissed or cancelled.', z.strictObject({ ...blocking, status: z.enum(['approved', 'changes_requested', 'dismissed', 'cancelled']) }), { ...q, status: 'approved' }),
  'meeting.started': entry('Meetings', 'Recording started.', z.strictObject({ ...recording }), { ...rec }),
  'meeting.paused': entry('Meetings', 'Recording paused.', z.strictObject({ ...recording }), { ...rec }),
  'meeting.resumed': entry('Meetings', 'Recording resumed.', z.strictObject({ ...recording }), { ...rec }),
  'meeting.ended': entry('Meetings', 'Recording stopped or failed.', z.strictObject({ ...recording, status: z.enum(['stopped', 'failed']), reason }), { ...rec, status: 'stopped' }),
  'meeting.transcript_ready': entry('Meetings', 'Final transcript available.', z.strictObject({ ...recording }), { ...rec }),
  'meeting.summary_ready': entry('Meetings', 'Summary saved and available.', z.strictObject({ ...meeting, recording_id: id('rec').optional() }), { ...rec }),
  'workflow.started': entry('Workflows', 'Run started per target, excluding loops.', z.strictObject({ ...workflow, status: z.literal('running') }), { ...wf, status: 'running' }),
  'workflow.completed': entry('Workflows', 'Target completed successfully.', z.strictObject({ ...workflow, status: z.literal('success') }), { ...wf, status: 'success' }),
  'workflow.failed': entry('Workflows', 'Target failed.', z.strictObject({ ...workflow, status: z.literal('failed'), reason }), { ...wf, status: 'failed' }),
  'workflow.interrupted': entry('Workflows', 'Target interrupted.', z.strictObject({ ...workflow, status: z.literal('interrupted'), reason }), { ...wf, status: 'interrupted' }),
  'state.snapshot': entry('State', 'Filtered totals for agents, interactions, workflows and meetings, even without individual subscriptions. No names.', snapshot, { active_runs: 3, waiting_for_input: 1, waiting_for_approval: 1, pending_async_questions: 2, runs_needing_attention: 2, active_workflows: 2, meeting_active: true, meeting_paused: false }),
}

export type EventName = keyof typeof eventCatalog
export const eventNames = Object.keys(eventCatalog) as EventName[]
export type EventData<K extends EventName> = z.output<(typeof eventCatalog)[K]['schema']>
const envelope = {
  id: id('evt'), version: z.literal(1), timestamp: z.iso.datetime(),
  source: z.strictObject({ application: z.literal('those-guys'), instance_id: id('ins') }),
  seq: z.int().positive(), test: z.boolean(),
}
export type PublicEvent = z.output<z.ZodObject<typeof envelope>> & {
  [K in EventName]: { event: K; data: EventData<K> }
}[EventName]
const variant = (name: EventName) =>
  z.strictObject({ ...envelope, event: z.literal(name), data: eventCatalog[name].schema })
export const PublicEventSchema = z.discriminatedUnion('event', [variant(eventNames[0]), ...eventNames.slice(1).map(variant)]) as z.ZodType<PublicEvent>
