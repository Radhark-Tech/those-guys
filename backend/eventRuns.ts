import { QUICK, type AgentEvent, type ChatMeta, type Provider } from '../shared/types'
import type { EventContext } from '../shared/events'
import { events, freshId } from './events'

type Outcome = 'success' | 'failed' | 'interrupted'
type Stop = 'signal' | 'premature_exit' | 'interrupted' | 'user_cancelled'
type Request = { kind: 'permission' | 'question' | 'plan'; blocking: boolean; request_id: string }

function context(meta: ChatMeta, provider: Provider): EventContext {
  return { provider, ...(meta.projectId && meta.projectId !== QUICK && { projectId: meta.projectId }),
    ...(meta.workflowId && { workflowId: meta.workflowId }) }
}

function target(meta: ChatMeta, provider: Provider) {
  return { chat_id: events.opaque('ch', meta.id), provider,
    ...(meta.projectId && meta.projectId !== QUICK && { project_id: events.opaque('prj', meta.projectId) }),
    ...(meta.workflowId && { workflow_id: events.opaque('wf', meta.workflowId) }) }
}

// One target can involve multiple turns (plan, model change, implementation).
export function workflowFacts(meta: ChatMeta, provider: Provider) {
  if (!events.active || !meta.workflowId) return
  const ctx = context(meta, provider)
  const data = { ...target(meta, provider), workflow_id: events.opaque('wf', meta.workflowId), workflow_run_id: freshId('wfr') }
  events.publish('workflow.started', { ...data, status: 'running' }, ctx)
  let done = false
  return {
    id: data.workflow_run_id,
    finish(status: Outcome) {
      if (done) return
      done = true
      if (status === 'success') events.publish('workflow.completed', { ...data, status }, ctx)
      else if (status === 'failed') events.publish('workflow.failed', { ...data, status }, ctx)
      else events.publish('workflow.interrupted', { ...data, status }, ctx)
    },
  }
}
export type WorkflowFacts = ReturnType<typeof workflowFacts>

export function turnFacts(meta: ChatMeta, provider: Provider, workflow?: WorkflowFacts, parent?: string) {
  if (!events.active) return
  const ctx = context(meta, provider)
  const common = { ...target(meta, provider), run_id: freshId('run'), ...(workflow && { workflow_run_id: workflow.id }) }
  const agent = { ...common, ...(parent && { parent_run_id: parent }), ...(meta.lead
    ? { role: 'worker' as const, leader_chat_id: events.opaque('ch', meta.lead.chatId) } : { role: 'main' as const }) }
  const start = performance.now()
  const requests = new Map<string, Request>()
  const shown = new Set<string>()
  let since: number | undefined
  let waited = 0
  let failed = false, ended = false, closed = false
  let stop: Stop | undefined
  events.publish('agent.started', { ...agent, status: 'running' }, ctx)

  function close(key: string, e?: AgentEvent, cancelled = false) {
    const r = requests.get(key)
    if (!r) return
    requests.delete(key)
    if (since !== undefined && ![...requests.values()].some((x) => x.blocking)) {
      waited += performance.now() - since
      since = undefined
    }
    const data = { ...common, role: agent.role, request_id: r.request_id, blocking: true as const }
    if (r.kind === 'permission') {
      const status = cancelled || e?.t !== 'permission_done' ? 'cancelled' : e.decision === 'deny' ? 'denied' : 'allowed'
      events.publish('permission.resolved', { ...data, status }, ctx)
    } else if (r.kind === 'plan') {
      const status = cancelled || e?.t !== 'plan_done' ? 'cancelled' : 'implement' in e.reply ? 'approved'
        : e.reply.feedback.trim() ? 'changes_requested' : 'dismissed'
      events.publish('plan.resolved', { ...data, status }, ctx)
    } else if (!cancelled && e?.t === 'question_done' && e.answers) {
      events.publish('question.answered', { ...data, blocking: r.blocking, status: 'answered' }, ctx)
    } else {
      const status = cancelled ? 'cancelled' : e?.t === 'question_done' && (e.discarded || r.blocking) ? 'dismissed' : r.blocking ? 'cancelled' : 'expired'
      events.publish('question.closed', { ...data, blocking: r.blocking, status }, ctx)
    }
  }

  return {
    id: common.run_id,
    fail() { if (!closed && !stop) failed = true },
    interrupt(reason: Stop) { if (!closed) stop ??= reason },
    observe(e: AgentEvent, cancelled = false) {
      if (closed) return
      if (e.t === 'error' && !stop && !cancelled) failed = true
      if (e.t === 'turn_end' && !stop && !cancelled) ended = true
      if (e.t === 'permission_done' || e.t === 'plan_done' || e.t === 'question_done') return close(e.reqId, e, cancelled || !!stop)
      if (e.t !== 'permission' && e.t !== 'plan' && e.t !== 'question') return
      if (shown.has(e.reqId) || cancelled || stop) return
      shown.add(e.reqId)
      const blocking = e.t !== 'question' || e.questionItemId === undefined
      const data = { ...common, role: agent.role, request_id: freshId('req'), blocking: true as const }
      requests.set(e.reqId, { kind: e.t, request_id: data.request_id, blocking })
      if (blocking) since ??= performance.now()
      if (e.t === 'permission') events.publish('permission.requested', data, ctx)
      else if (e.t === 'plan') events.publish('plan.ready', data, ctx)
      else events.publish('question.asked', { ...data, blocking }, ctx)
    },
    finish(continuing = false) {
      if (closed) return
      closed = true
      for (const key of requests.keys()) close(key, undefined, !!stop || !ended)
      const duration_ms = Math.round(performance.now() - start)
      const waiting_duration_ms = Math.min(Math.round(waited), duration_ms)
      const data = { ...agent, duration_ms, waiting_duration_ms, running_duration_ms: duration_ms - waiting_duration_ms }
      const status = failed ? 'failed' : stop || !ended ? 'interrupted' : 'success'
      if (status === 'failed') events.publish('agent.failed', { ...data, status, reason: 'provider_error' }, ctx)
      else if (status === 'success') events.publish('agent.completed', { ...data, status }, ctx)
      else events.publish('agent.interrupted', { ...data, status, reason: stop ?? 'premature_exit' }, ctx)
      if (!continuing || status !== 'success') workflow?.finish(status)
    },
  }
}
