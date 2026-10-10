import { describe, expect, it } from 'vitest'
import { envCmd, shq } from './os'

describe('os', () => {
  it('quotes for zsh', () => {
    expect(shq(`it's`, false)).toBe(`'it'\\''s'`)
    expect(envCmd({ CODEX_HOME: '/a b' }, 'codex login', false)).toBe(`CODEX_HOME='/a b' codex login`)
  })
})
