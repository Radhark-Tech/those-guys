import type { LogEntry, PlanStep } from '../../shared/types'

export interface StepCall { id: string; name: string; summary: string; ok?: boolean } // ok unset: still running
export interface Step {
  text: string
  status: PlanStep['status']
  calls: StepCall[]
  agents: StepCall[] // subagents it started, shown as cards
  start?: number
  end?: number
}
export interface Steps { goal: string; planned: boolean; steps: Step[] }

// Housekeeping and calls shown as their own card, never a step's work.
const SKIP = new Set(['TodoWrite', 'Todo', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ToolSearch', 'AskUserQuestion', 'ExitPlanMode'])
const AGENT = new Set(['Agent', 'Task'])

/**
 * The last turn as steps. With a plan (a `steps` event) the steps are the agent's own, and each call joins the one
 * in progress when it ran; without one, each message the agent writes opens a step. null: nothing worth a strip.
 */
export function turnSteps(entries: LogEntry[], busy: boolean): Steps | null {
  const from = entries.findLastIndex((e) => e.t === 'turn_start')
  if (from < 0) return null
  const goal = entries.slice(0, from).findLast((e) => e.t === 'user')
  const ok = new Map<string, boolean>()
  for (let i = from; i < entries.length; i++) { const e = entries[i]; if (e.t === 'tool_result') ok.set(e.id, e.ok) }
  const planned = entries.slice(from).some((e) => e.t === 'steps')
  const steps: Step[] = []
  const early: Step = { text: '', status: 'done', calls: [], agents: [] } // calls before the plan: they join its first step
  const at = () => planned
    ? steps.find((s) => s.status === 'active') ?? steps.find((s) => s.status === 'pending') ?? steps.at(-1)
    : steps.at(-1)
  for (const e of entries.slice(from + 1)) {
    if (e.t === 'steps') {
      const was = new Map(steps.map((s) => [s.text, s]))
      steps.length = 0
      for (const p of e.items) {
        const s = was.get(p.text) ?? { text: p.text, status: p.status, calls: [], agents: [] }
        if (p.status !== 'pending') s.start ??= e.ts
        if (p.status === 'done' && s.status !== 'done') s.end = e.ts
        s.status = p.status
        steps.push(s)
      }
      if (steps[0] && (early.calls.length || early.agents.length)) {
        steps[0].calls.unshift(...early.calls.splice(0))
        steps[0].agents.unshift(...early.agents.splice(0))
        steps[0].start = early.start ?? steps[0].start
      }
    } else if (!planned && e.t === 'text') {
      const prev = steps.at(-1)
      if (prev) (prev.status = 'done'), (prev.end = e.ts)
      steps.push({ text: e.text.trim().split('\n')[0].slice(0, 140), status: 'active', calls: [], agents: [], start: e.ts })
    } else if (e.t === 'tool_start' && !SKIP.has(e.name)) {
      let s = at()
      if (!s && !planned) steps.push((s = { text: '', status: 'active', calls: [], agents: [], start: e.ts })) // work before the first message
      if (!s) s = early // the plan comes later
      s.start ??= e.ts
      ;(AGENT.has(e.name) ? s.agents : s.calls).push({ id: e.id, name: e.name, summary: e.summary, ok: ok.get(e.id) })
    }
  }
  if (!busy && !planned) {
    const last = steps.at(-1)
    if (last && !last.calls.length && !last.agents.length) steps.pop() // the closing answer: the chat shows it, it isn't a step
    for (const s of steps) if (s.status === 'active') s.status = 'done'
  }
  // without a plan, a short job (a look around, then the answer) isn't worth a strip
  const worth = planned ? steps.length > 0 : steps.length >= 3
  return worth ? { goal: goal?.t === 'user' ? goal.text : '', planned, steps } : null
}
