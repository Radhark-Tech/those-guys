// What a chat's Live Activity says besides its one word (phone.ts sends it, sealed): the plan around where the agent is, and what it does right now.
import type { LiveNote, LiveState } from '../shared/phone'
import type { LogEntry } from '../shared/types'

const KIND: Record<string, LiveNote['k']> = { Read: 'read', LS: 'read', NotebookRead: 'read', Edit: 'edit', Write: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Bash: 'run', Grep: 'find', Glob: 'find', WebSearch: 'web', WebFetch: 'web' }
/** Bookkeeping: what came before still says more. */
const SILENT = new Set(['TodoWrite', 'Todo', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ToolSearch', 'AskUserQuestion', 'ExitPlanMode'])

/** Cut between whole characters: iOS refuses a note with half an emoji. */
const line = (s: string | undefined, max: number) => {
  const one = [...(s ?? '').replace(/[\s\p{Cc}]+/gu, ' ').replace(/\p{Cs}/gu, '').trim()]
  return one.length > max ? `${one.slice(0, max - 1).join('').trimEnd()}…` : one.join('')
}
const base = (path = '') => path.split(/[\\/]/).filter(Boolean).pop() ?? ''
/** A tool's own words, short: a file by its name, a command without the folder it moves to first. */
function about(k: LiveNote['k'], { summary, input }: { summary: string; input?: unknown }) {
  const of = (input ?? {}) as { pattern?: unknown; query?: unknown }
  const looked = of.pattern ?? of.query // the summary of a search may be its folder
  return line(k === 'read' || k === 'edit' ? base(summary.split(', ')[0]) : k === 'run' ? summary.replace(/^cd \S+ *(?:&&|;) */, '') : typeof looked === 'string' ? looked : summary, 60)
}
/** An answer's first sentence, without its Markdown; a heading only when there is nothing else. */
export function firstSentence(text: string) {
  const lines = text.replace(/```[\s\S]*?(?:```|$)/g, '').split('\n')
  const words = (from: string[]) => from.map((l) => l.replace(/^\s*(?:#+|[-*>]|\d+\.)\s+/, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').trim()).find((l) => /[\p{L}\p{N}]/u.test(l))
  const plain = words(lines.filter((l) => !/^\s*#/.test(l))) ?? words(lines) ?? ''
  return line(/^.+?[.!?](?=\s|$)/.exec(plain)?.[0] ?? plain, 140)
}

const stopped = (e: LogEntry) => e.t === 'notice' && e.text === 'Interrupted.'
/** The entries of the turn that runs, or ran last. A message sent into a running turn doesn't start another; one sent after its end does. */
function lastTurn(entries: LogEntry[]) {
  let from = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (from && (e.t === 'turn_end' || e.t === 'error' || stopped(e))) break
    if (e.t === 'user' || e.t === 'turn_start') from = i + 1
    if (e.t === 'turn_start') break
  }
  return entries.slice(from)
}

/** `open`: the prompt someone has to answer, for `needs`. */
export function liveNote(entries: LogEntry[], state: LiveState, doing?: string, open?: LogEntry): LiveNote {
  const turn = lastTurn(entries)
  const steps = turn.findLast((e) => e.t === 'steps')?.items ?? []
  const active = steps.findIndex((s) => s.status === 'active')
  const next = active < 0 ? steps.findIndex((s) => s.status === 'pending') : active
  const at = next < 0 ? steps.length - 1 : next
  const plan: Partial<LiveNote> = steps.length ? { i: at + 1, n: steps.length, ...(at > 0 && { p: line(steps[at - 1].text, 60) }), ...(steps[at + 1] && { x: line(steps[at + 1].text, 60) }) } : {}

  if (state === 'done') {
    if (turn.some(stopped)) return { k: 'done' } // by hand: what it said last is no result
    const said = turn.findLast((e) => e.t === 'text' || e.t === 'error')
    if (said?.t === 'error') return { ...plan, k: 'fail', h: line(said.text, 140), ...(steps.length && { a: line(steps[at].text, 60) }) }
    const files = new Set(turn.flatMap((e) => (e.t === 'tool_start' && KIND[e.name] === 'edit' ? e.summary.split(', ') : [])))
    return { k: 'done', ...(said && { h: firstSentence(said.text) }), ...(files.size && { f: files.size }) }
  }
  if (open?.t === 'permission') {
    const v = KIND[open.tool]
    return { ...plan, k: 'ok', a: v === 'run' || v === 'edit' ? v : line(open.tool, 40), c: line(v === 'edit' ? base(open.summary) : open.summary, 120) }
  }
  if (open?.t === 'question') return { ...plan, k: 'ask', h: line(open.questions[0]?.question ?? '', 140), q: open.questions.length > 1 ? 0 : open.questions[0]?.options.length ?? 0 }
  if (open?.t === 'plan') return { k: 'plan' }

  const tool = turn.findLast((e) => e.t === 'tool_start' && !SILENT.has(e.name))
  const k = (tool?.t === 'tool_start' && KIND[tool.name]) || 'work'
  const h = steps.length ? line(steps[at].text, 90) : doing && line(doing, 90)
  return { ...plan, k, ...(h && { h }), ...(tool?.t === 'tool_start' && k !== 'work' && { a: about(k, tool) }) }
}
