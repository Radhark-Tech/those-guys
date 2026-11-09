import { beforeEach, expect, test, vi } from 'vitest'

const state = vi.hoisted(() => ({ installed: false, win: true }))
vi.mock('node:fs', () => ({ existsSync: () => state.installed }))
vi.mock('../platform', async (original) => ({ ...await original<typeof import('../platform')>(), get isWin() { return state.win }, which: () => null }))
import { agyBin, agyLoginCmd } from './agyCommand'

beforeEach(() => {
  state.installed = false
  state.win = true
})

test('Windows installs through PowerShell and refreshes PATH before login', () => {
  const cmd = agyLoginCmd()
  expect(cmd).toContain('https://antigravity.google/cli/install.ps1')
  expect(cmd).toContain("GetEnvironmentVariable('Path','User')")
  expect(cmd).toContain('& $agyCli')
  expect(cmd).not.toContain('| bash')
})

test('a WSL project logs in with its Linux CLI instead of Windows PowerShell', () => {
  const cmd = agyLoginCmd('//wsl.localhost/Ubuntu/home/me/project')
  expect(cmd).toContain("command -v 'agy'")
  expect(cmd).toContain('[ -x ~/.local/bin/agy ]')
  expect(cmd).toContain('https://antigravity.google/cli/install.sh')
  expect(cmd).not.toContain('install.ps1')
  expect(cmd).not.toContain('$agyCli')
})

test('Unix login uses a locally installed CLI even outside PATH', () => {
  state.win = false
  state.installed = true
  const cmd = agyLoginCmd()
  expect(cmd).toContain(`then '${agyBin()}';`)
  expect(cmd).toContain('; else curl ')
  expect(cmd).not.toContain('&& agy ||')
})

test('finds an installed native executable absent from inherited PATH', () => {
  state.installed = true
  try {
    expect(agyBin()).toMatch(/agy[\\/]bin[\\/]agy.exe$/)
    expect(agyLoginCmd()).toContain(agyBin().replace(/'/g, "''"))
  } finally {
    state.installed = false
  }
})
