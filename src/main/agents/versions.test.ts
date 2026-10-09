import { describe, expect, it, vi } from 'vitest'
vi.mock('../../sidecar/host', () => ({}))
import { outdatedNow, updateCmd } from './versions'

describe('updateCmd', () => {
  const wsl = '//wsl.localhost/Ubuntu/home/me'
  it('types the Linux command into a pane in that WSL', () => {
    expect(updateCmd('claude', `${wsl}/proj`)).toBe('claude update')
    expect(updateCmd('codex', `${wsl}/proj`)).toBe('npm i -g @openai/codex@latest || sudo npm i -g @openai/codex@latest')
  })
  it('goes through wsl.exe from a pane outside it', () => {
    expect(updateCmd('claude', 'C:/proj', wsl)).toBe(`wsl.exe -d Ubuntu --exec bash -lc 'claude update'`)
  })
})

describe('outdatedNow', () => {
  it('never flags the Claude Code bundled with the app', () => {
    expect(outdatedNow('claude', '/home/me/proj')).toBeNull()
  })
})
