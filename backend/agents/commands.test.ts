import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const fake = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (orig) => {
  const os = await orig<typeof import('node:os')>()
  return { ...os, homedir: () => fake.home || os.homedir() } // Bun's homedir ignores a stubbed HOME
})
const query = vi.hoisted(() => vi.fn((_: any) => ({ supportedCommands: async () => [], close: () => {} })))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }))
const codexSkills = vi.hoisted(() => vi.fn(async (_a: unknown, _cwd: string) => [] as { name: string; description: string; path: string }[]))
vi.mock('./codex', () => ({ codexSkills }))
const { commandsFor, expandCodexPrompt } = await import('./commands')

describe('codex prompts', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-'))
  mkdirSync(join(home, 'prompts'))
  writeFileSync(join(home, 'prompts', 'fix.md'), '---\ndescription: "Fix an issue"\nargument-hint: <id> <why>\n---\nFix $1 because $2. All: $ARGUMENTS')
  const a = { id: 'x', provider: 'codex' as const, label: 'x', configDir: home }

  it('expands arguments', () => {
    expect(expandCodexPrompt(a, '/prompts:fix 42 flaky')).toBe('Fix 42 because flaky. All: 42 flaky')
    expect(expandCodexPrompt(a, '/nope')).toBeNull()
    // the app's own: /init, /review and /goal go to Codex as a prompt carrying what was typed after them
    expect(expandCodexPrompt(a, '/goal all tests pass')).toContain('Your goal: all tests pass')
    expect(expandCodexPrompt(a, '/review')).toContain('uncommitted changes')
    expect(expandCodexPrompt(a, '/init')).toContain('AGENTS.md')
  })
  it('adds skills for this account and folder without shadowing app commands', async () => {
    codexSkills.mockResolvedValueOnce([
      { name: 'ponytail:ponytail', description: 'Keep changes small', path: '/plugin/SKILL.md' },
      { name: 'status', description: 'A conflicting skill', path: '/other/SKILL.md' },
    ])
    const commands = await commandsFor(a, '/repo')
    expect(codexSkills).toHaveBeenLastCalledWith(a, '/repo')
    expect(commands).toContainEqual({ name: 'ponytail:ponytail', description: 'Keep changes small', argumentHint: '[prompt]' })
    expect(commands.filter((c) => c.name === 'status')).toEqual([expect.objectContaining({ description: "This chat's model and mode, and your 5h and weekly usage" })])
    expect(commands).toContainEqual({ name: 'prompts:fix', description: 'Fix an issue', argumentHint: '<id> <why>' })
  })
  it('keeps app commands and prompts when skill discovery fails', async () => {
    codexSkills.mockRejectedValueOnce(new Error('old CLI'))
    expect(await commandsFor(a, '/repo')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'status' }), expect.objectContaining({ name: 'prompts:fix' }),
    ]))
  })
})

it('lists Claude’s commands without the folder’s own settings when it holds someone else’s code', async () => {
  const a = { id: 'c', provider: 'claude' as const, label: 'c' }
  await commandsFor(a, '/pr', true)
  expect(query.mock.lastCall![0].options.settingSources).toEqual(['user'])
  await commandsFor(a, '/pr')
  expect(query.mock.lastCall![0].options.settingSources).toEqual(['user', 'project', 'local'])
})

describe('antigravity skills', () => {
  it('lists the skills in the folders agy reads, ~/.agents winning a clash', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-'))
    const skill = (root: string, name: string, description: string) => {
      mkdirSync(join(home, root, name), { recursive: true })
      writeFileSync(join(home, root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody`)
    }
    skill('.agents/skills', 'grill-me', 'Ask hard questions')
    skill('.gemini/skills', 'grill-me', 'Shadowed')
    skill('.gemini/config/skills', 'video', 'Make a video')
    mkdirSync(join(home, '.agents/skills', 'notes')) // no SKILL.md
    fake.home = home
    const commands = await commandsFor({ id: 'antigravity-default', provider: 'antigravity', label: 'default' }, '/repo')
    fake.home = ''
    expect(commands).toContainEqual({ name: 'grill-me', description: 'Ask hard questions', argumentHint: '[prompt]' })
    expect(commands).toContainEqual({ name: 'video', description: 'Make a video', argumentHint: '[prompt]' })
    expect(commands.filter((c) => c.name === 'grill-me')).toHaveLength(1)
    expect(commands.some((c) => c.name === 'notes')).toBe(false)
    expect(commands.some((c) => c.name === 'add-dir')).toBe(true)
  })
})
