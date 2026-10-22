import { t } from '../../shared/i18n'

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
