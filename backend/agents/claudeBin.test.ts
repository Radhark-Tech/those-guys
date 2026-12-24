import { expect, test, vi } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({ local: false, onPath: null as string | null }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
vi.mock('../../sidecar/host', () => ({ app: { packaged: true } }))
vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), existsSync: () => state.local }))
vi.mock('../platform', async (original) => ({ ...await original<typeof import('../platform')>(), isWin: false, which: () => state.onPath }))
import { claudeBin } from './claude'

test("the packaged app runs the user's own claude: the native installer's first, else the one on PATH, else it says how to install", () => {
  state.onPath = '/opt/homebrew/bin/claude'
  expect(claudeBin()).toBe('/opt/homebrew/bin/claude')
  state.local = true
  expect(claudeBin()).toBe(join(homedir(), '.local', 'bin', 'claude'))
  state.local = false
  state.onPath = null
  expect(claudeBin).toThrow(/Claude Code is not installed.*install\.sh/)
})
