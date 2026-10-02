import { describe, expect, it } from 'vitest'
import { envCmd, keysFor, shq, slashPath } from './os'

describe('os', () => {
  it('quotes for zsh and PowerShell', () => {
    expect(shq(`it's`, false)).toBe(`'it'\\''s'`)
    expect(shq(`it's`, true)).toBe(`'it''s'`)
    expect(envCmd({ CODEX_HOME: 'C:\\a b' }, 'codex login', true)).toBe(`$env:CODEX_HOME='C:\\a b'; codex login`)
    expect(envCmd({ CODEX_HOME: '/a b' }, 'codex login', false)).toBe(`CODEX_HOME='/a b' codex login`)
  })
  it('writes Windows paths with / and an upper-case drive', () => {
    expect(slashPath('c:\\Users\\x\\repo', true)).toBe('C:/Users/x/repo')
    expect(slashPath('/Users/x', false)).toBe('/Users/x')
  })
  it('spells shortcuts the Windows way', () => {
    expect(keysFor('Close ⌘W', true)).toBe('Close Ctrl+W')
    expect(keysFor('⌥⌘T flips', true)).toBe('Ctrl+Alt+T flips')
    expect(keysFor('Full size ⌘⇧↩', true)).toBe('Full size Ctrl+Shift+Enter')
    expect(keysFor('⌘-click to open', true)).toBe('Ctrl-click to open')
    expect(keysFor('⌘Enter to commit', true)).toBe('Ctrl+Enter to commit')
    expect(keysFor('⇧F12 references · ⌘. quick fix', true)).toBe('Shift+F12 references · Ctrl+. quick fix')
    expect(keysFor('⌘ Enter', true)).toBe('Ctrl Enter')
    expect(keysFor('⌘W', false)).toBe('⌘W')
  })
})
