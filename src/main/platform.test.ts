import { describe, expect, it } from 'vitest'
import { inHost, toLinux, wslEnv, wslOf } from './platform'

describe('WSL paths', () => {
  it('finds the distro and Linux path of a folder inside WSL', () => {
    expect(wslOf('//wsl.localhost/Ubuntu/home/me/repo')).toEqual({ distro: 'Ubuntu', linux: '/home/me/repo' })
    expect(wslOf('\\\\wsl$\\Debian\\home\\me')).toEqual({ distro: 'Debian', linux: '/home/me' })
    expect(wslOf('//wsl.localhost/Ubuntu')).toEqual({ distro: 'Ubuntu', linux: '/' })
    expect(wslOf('C:/Users/me/repo')).toBeNull()
    expect(wslOf('/Users/me/repo')).toBeNull()
  })
  it('tells a WSL process paths it can open', () => {
    expect(toLinux('//wsl.localhost/Ubuntu/home/me/repo/.those-guys/out')).toBe('/home/me/repo/.those-guys/out')
    expect(toLinux('C:\\Users\\me\\those-guys\\meetings')).toBe('/mnt/c/Users/me/those-guys/meetings')
  })
  it('runs a project inside WSL through wsl.exe, from a login shell for agents', () => {
    expect(inHost('git', ['status'], '/Users/me/repo')).toEqual({ cmd: 'git', args: ['status'], wsl: false })
    expect(inHost('git', ['status'], '//wsl.localhost/Ubuntu/home/me/repo')).toEqual({ cmd: 'wsl.exe', args: ['-d', 'Ubuntu', '--cd', '/home/me/repo', '--exec', 'git', 'status'], wsl: true })
    expect(inHost('claude', ['-p'], '//wsl.localhost/Ubuntu/r', true).args).toEqual(['-d', 'Ubuntu', '--cd', '/r', '--exec', 'bash', '-lc', 'exec "$0" "$@"', 'claude', '-p'])
    expect(wslEnv({ WSLENV: 'A', CLAUDE_CONFIG_DIR: 'C:\\x', CLAUDE_CODE_ENTRYPOINT: 'sdk' }, ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'NOPE'], ['CLAUDE_CONFIG_DIR'])).toBe('A:CLAUDE_CONFIG_DIR/p:CLAUDE_CODE_ENTRYPOINT/u')
  })
})
