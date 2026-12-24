import { expect, test, vi } from 'vitest'

const state = vi.hoisted(() => ({ app: { packaged: false }, run: vi.fn(async () => ({ stdout: 'agy 1.2.3' })), path: '/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js', shim: '' }))
vi.mock('node:util', async (original) => ({ ...await original<typeof import('node:util')>(), promisify: () => state.run }))
vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), realpathSync: () => state.path, readFileSync: () => state.shim }))
vi.mock('../platform', async (original) => ({ ...await original<typeof import('../platform')>(), which: () => '/bin/codex' }))
vi.mock('../update', () => ({ isNewer: vi.fn() }))
vi.mock('../log', () => ({ log: vi.fn() }))
vi.mock('../../sidecar/host', () => ({ app: state.app }))
vi.mock('./claude', () => ({ claudeBin: () => "/Users/me/.local/bin/claude" }))
vi.mock('./agyCommand', () => ({ agyBin: () => 'C:/Users/Some User/AppData/Local/agy/bin/agy.exe' }))
import { installedVersion, updateCmd } from './versions'

test('Antigravity version runs the resolved executable directly, including paths with spaces', async () => {
  expect(await installedVersion('antigravity')).toBe('1.2.3')
  expect(state.run).toHaveBeenLastCalledWith('C:/Users/Some User/AppData/Local/agy/bin/agy.exe', ['--version'], {
    timeout: 20_000, windowsHide: true, shell: false,
  })
})

test('Antigravity version in WSL resolves agy inside Linux instead of using the native path', async () => {
  expect(await installedVersion('antigravity', '//wsl.localhost/Ubuntu/home/me/project')).toBe('1.2.3')
  expect(state.run).toHaveBeenLastCalledWith('wsl.exe', expect.arrayContaining(['Ubuntu', 'agy', '--version']), {
    timeout: 20_000, windowsHide: true, shell: false,
  })
})

test('updates the pnpm copy on PATH rather than a separate npm installation', () => {
  state.path = '/custom/bin/codex'
  state.shim = "export NODE_PATH='/custom/global/node_modules/.pnpm/node_modules'"
  expect(updateCmd('codex', '/project')).toBe('pnpm add -g @openai/codex@latest --prefer-online')
  state.shim = ''
  expect(updateCmd('codex', '/project')).toBe('npm i -g @openai/codex@latest || sudo npm i -g @openai/codex@latest')
  state.path = '/opt/homebrew/Caskroom/codex/0.167.0/codex'
  expect(updateCmd('codex', '/project')).toBe('brew upgrade codex')
})

test("Claude's update goes to the claude the packaged app runs, not whichever is first on PATH", () => {
  expect(updateCmd('claude', '/project')).toBe('claude update') // from source the SDK's own copy runs
  state.app.packaged = true
  try {
    expect(updateCmd('claude', '/project')).toBe(process.platform === 'win32' ? 'claude update' : "'/Users/me/.local/bin/claude' update")
  } finally {
    state.app.packaged = false
  }
})
