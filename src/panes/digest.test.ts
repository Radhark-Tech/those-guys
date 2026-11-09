import { describe, expect, it } from 'vitest'
import { lineDiff, toolDigest, turnStats } from './digest'
import type { LogEntry } from '../../shared/types'

describe('toolDigest', () => {
  it('reads like the CLI', () => {
    expect(toolDigest(['ToolSearch', 'mcp__claude_ai_Slack__search', 'mcp__claude_ai_Slack__read', 'mcp__claude_ai_Slack__read', 'Bash'])).toBe('Called Slack 3 times, ran 1 shell command')
  })
  it('groups search tools and Codex MCP calls', () => {
    expect(toolDigest(['Grep', 'Glob', 'Read', 'linear:list_issues'])).toBe('Searched 2 times, read 1 file, called linear 1 time')
  })
  it('never comes out empty', () => {
    expect(toolDigest(['ToolSearch'])).toBe('Looked things up')
  })
})

it('counts an edit by the lines it really changed, and a turn by its time, tokens and files', () => {
  expect(lineDiff('a\nb\nc', 'a\nB\nc\nd')).toEqual({ add: 2, del: 1 })
  const es: LogEntry[] = [
    { t: 'turn_start', accountId: 'x', model: 'm', ts: 1000 },
    { t: 'tool_start', id: '1', name: 'Edit', summary: 'src/a.ts', input: { file_path: 'src/a.ts', old_string: 'x\ny', new_string: 'x\nz' }, ts: 1100 },
    { t: 'tool_start', id: '2', name: 'Write', summary: 'src/b.ts', input: { file_path: 'src/b.ts', content: '1\n2\n3' }, ts: 1200 },
    { t: 'tool_start', id: '3', name: 'Edit', summary: 'src/c.ts', input: { file_path: 'src/c.ts', old_string: 'q', new_string: 'r' }, ts: 1300 },
    { t: 'tool_result', id: '3', ok: false, summary: 'no match', ts: 1350 },
    { t: 'tool_start', id: '4', name: 'Read', summary: 'src/d.ts', ts: 1400 },
    { t: 'turn_end', tokens: 38000, ts: 135000 },
  ]
  expect(turnStats(es)).toEqual({ ms: 134000, tokens: 38000, files: ['src/a.ts', 'src/b.ts'], add: 4, del: 1, lines: true })
  // Codex names the files it changed, no lines
  expect(turnStats([{ t: 'tool_start', id: '1', name: 'Edit', summary: 'a.ts, b.ts', ts: 0 }, { t: 'turn_end', ts: 5 }])).toMatchObject({ files: ['a.ts', 'b.ts'], lines: false })
})
