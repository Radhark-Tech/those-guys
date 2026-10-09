import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: () => {} }))
const codexSkills = vi.hoisted(() => vi.fn(async (_a: unknown, _cwd: string) => [] as { name: string; description: string; path: string }[]))
vi.mock('./codex', () => ({ codexSkills }))
const { commandsFor, expandCodexPrompt } = await import('./commands')

describe('codex prompts', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-'))
  mkdirSync(join(home, 'prompts'))
  writeFileSync(join(home, 'prompts', 'fix.md'), '---\ndescription: "Fix an issue"\nargument-hint: <id> <why>\n---\nFix $1 because $2. All: $ARGUMENTS')
  const a = { id: 'x', provider: 'codex' as const, label: 'x', configDir: home }

  it('lists them with the app commands', async () => {
    expect(await commandsFor(a, '/')).toEqual([
      expect.objectContaining({ name: 'compact' }),
      expect.objectContaining({ name: 'plan' }),
      expect.objectContaining({ name: 'new' }),
      expect.objectContaining({ name: 'help' }),
      expect.objectContaining({ name: 'memory' }),
      expect.objectContaining({ name: 'export' }),
      expect.objectContaining({ name: 'status' }),
      { name: 'prompts:fix', description: 'Fix an issue', argumentHint: '<id> <why>' },
    ])
  })
  it('expands arguments', () => {
    expect(expandCodexPrompt(a, '/prompts:fix 42 flaky')).toBe('Fix 42 because flaky. All: 42 flaky')
    expect(expandCodexPrompt(a, '/nope')).toBeNull()
  })
  it('adds skills for this account and folder without shadowing app commands', async () => {
    codexSkills.mockResolvedValueOnce([
      { name: 'ponytail:ponytail', description: 'Keep changes small', path: '/plugin/SKILL.md' },
      { name: 'status', description: 'A conflicting skill', path: '/other/SKILL.md' },
    ])
    const commands = await commandsFor(a, '/repo')
    expect(codexSkills).toHaveBeenLastCalledWith(a, '/repo')
    expect(commands).toContainEqual({ name: 'ponytail:ponytail', description: 'Keep changes small', argumentHint: '[prompt]' })
    expect(commands.filter((c) => c.name === 'status')).toEqual([expect.objectContaining({ description: 'Your 5h and weekly Codex usage' })])
    expect(commands).toContainEqual({ name: 'prompts:fix', description: 'Fix an issue', argumentHint: '<id> <why>' })
  })
  it('keeps app commands and prompts when skill discovery fails', async () => {
    codexSkills.mockRejectedValueOnce(new Error('old CLI'))
    expect(await commandsFor(a, '/repo')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'status' }), expect.objectContaining({ name: 'prompts:fix' }),
    ]))
  })
})
