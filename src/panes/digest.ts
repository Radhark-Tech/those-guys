import { t } from '../../shared/i18n'
import type { LogEntry } from '../../shared/types'

/** Edits stay on their own line, like the CLI; every other run of tool calls folds into one digest line. */
export const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
// Housekeeping the CLI never mentions.
const SILENT = new Set(['ToolSearch', 'TodoWrite', 'Todo', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])

const times = (c: number) => (c === 1 ? t('1 time') : t('{n} times', { n: c }))
const server = (name: string) => /^mcp__(?:claude_ai_)?(.+?)__/.exec(name)?.[1].replace(/_/g, ' ') ?? (name.includes(':') ? name.split(':')[0] : null)

/** ['Bash', 'mcp__claude_ai_Slack__search', 'mcp__claude_ai_Slack__read'] → "Called Slack 2 times, ran 1 shell command" */
export function toolDigest(names: string[]): string {
  const counts = new Map<string, number>()
  for (const name of names) {
    if (SILENT.has(name)) continue
    const key = server(name) ? `mcp:${server(name)}` : name === 'Glob' ? 'Grep' : name === 'Agent' ? 'Task' : name
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const parts = [...counts].map(([k, c]) =>
    k.startsWith('mcp:') ? t('called {name} {times}', { name: k.slice(4), times: times(c) })
    : k === 'Bash' ? (c === 1 ? t('ran 1 shell command') : t('ran {n} shell commands', { n: c }))
    : k === 'Read' ? (c === 1 ? t('read 1 file') : t('read {n} files', { n: c }))
    : k === 'Grep' ? t('searched {times}', { times: times(c) })
    : k === 'WebSearch' ? t('searched the web {times}', { times: times(c) })
    : k === 'WebFetch' ? (c === 1 ? t('fetched 1 page') : t('fetched {n} pages', { n: c }))
    : k === 'Task' ? (c === 1 ? t('ran 1 agent') : t('ran {n} agents', { n: c }))
    : t('used {name} {times}', { name: k, times: times(c) }))
  const s = parts.join(', ')
  return s ? s[0].toUpperCase() + s.slice(1) : t('Looked things up')
}

/** Lines `b` adds and `a` loses, as multisets: an edit's real change, not its whole old and new text. */
export function lineDiff(a = '', b = ''): { add: number; del: number } {
  const left = new Map<string, number>()
  for (const l of a ? a.split('\n') : []) left.set(l, (left.get(l) ?? 0) + 1)
  let add = 0
  for (const l of b ? b.split('\n') : []) {
    const n = left.get(l)
    if (n) left.set(l, n - 1)
    else add++
  }
  let del = 0
  for (const n of left.values()) del += n
  return { add, del }
}

export interface TurnStats { ms: number; tokens?: number; files: string[]; add: number; del: number; lines: boolean }
/**
 * One turn's numbers for the line under it: how long it took, what the agent wrote (where it says), and the files its
 * edits changed with lines added and removed (`lines`: known; Codex only names the files). Failed edits don't count.
 */
export function turnStats(es: LogEntry[]): TurnStats {
  const start = es.find((e) => e.t === 'turn_start')?.ts ?? es[0]?.ts ?? 0
  const end = es.findLast((e) => e.t === 'turn_end')
  const failed = new Set(es.flatMap((e) => (e.t === 'tool_result' && !e.ok ? [e.id] : [])))
  const files = new Set<string>()
  let add = 0, del = 0, lines = false
  for (const e of es) {
    if (e.t !== 'tool_start' || !EDITS.has(e.name) || failed.has(e.id)) continue
    const i = (e.input ?? null) as Record<string, any> | null
    const path = i?.file_path ?? i?.notebook_path
    for (const p of path ? [String(path)] : e.summary.split(', ').filter(Boolean)) files.add(p)
    const parts = Array.isArray(i?.edits) ? i!.edits : i ? [i] : []
    for (const x of parts) {
      const d = 'old_string' in x || 'new_string' in x ? lineDiff(x.old_string, x.new_string) : typeof x.content === 'string' ? lineDiff('', x.content) : typeof x.new_source === 'string' ? lineDiff('', x.new_source) : null
      if (d) (add += d.add), (del += d.del), (lines = true)
    }
  }
  return { ms: end ? end.ts - start : 0, ...(end?.t === 'turn_end' && end.tokens && { tokens: end.tokens }), files: [...files], add, del, lines }
}
