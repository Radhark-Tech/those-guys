/** Edits stay on their own line, like the CLI; every other run of tool calls folds into one digest line. */
export const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
// Housekeeping the CLI never mentions.
const SILENT = new Set(['ToolSearch', 'TodoWrite', 'Todo'])

const n = (k: number, one: string, many = one + 's') => `${k} ${k === 1 ? one : many}`
const server = (name: string) => /^mcp__(?:claude_ai_)?(.+?)__/.exec(name)?.[1].replace(/_/g, ' ') ?? (name.includes(':') ? name.split(':')[0] : null)

/** ['Bash', 'mcp__claude_ai_Slack__search', 'mcp__claude_ai_Slack__read'] → "Called Slack 2 times, ran 1 shell command" */
export function toolDigest(names: string[]): string {
  const counts = new Map<string, number>()
  for (const t of names) {
    if (SILENT.has(t)) continue
    const key = server(t) ? `mcp:${server(t)}` : t === 'Glob' ? 'Grep' : t === 'Agent' ? 'Task' : t
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const parts = [...counts].map(([k, c]) =>
    k.startsWith('mcp:') ? `called ${k.slice(4)} ${n(c, 'time')}`
    : k === 'Bash' ? `ran ${n(c, 'shell command')}`
    : k === 'Read' ? `read ${n(c, 'file')}`
    : k === 'Grep' ? `searched ${n(c, 'time')}`
    : k === 'WebSearch' ? `searched the web ${n(c, 'time')}`
    : k === 'WebFetch' ? `fetched ${n(c, 'page')}`
    : k === 'Task' ? `ran ${n(c, 'agent')}`
    : `used ${k} ${n(c, 'time')}`)
  const s = parts.join(', ')
  return s ? s[0].toUpperCase() + s.slice(1) : 'Looked things up'
}
