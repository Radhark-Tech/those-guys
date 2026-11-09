import { expect, test, vi } from 'vitest'

const state = vi.hoisted(() => ({ run: vi.fn(async () => ({ stdout: 'agy 1.2.3' })) }))
vi.mock('node:util', async (original) => ({ ...await original<typeof import('node:util')>(), promisify: () => state.run }))
vi.mock('../update', () => ({ isNewer: vi.fn() }))
vi.mock('../log', () => ({ log: vi.fn() }))
vi.mock('./agyCommand', () => ({ agyBin: () => 'C:/Users/Some User/AppData/Local/agy/bin/agy.exe' }))
import { installedVersion } from './versions'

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
