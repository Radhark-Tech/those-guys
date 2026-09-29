import { describe, expect, it } from 'vitest'
import { toolDigest } from './digest'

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
