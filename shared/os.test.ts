import { describe, expect, it } from 'vitest'
import { cloneName, envCmd, shq, slashPath } from './os'

describe('os', () => {
  it('names a clone after the repo', () => {
    expect(['https://github.com/a/b.git', 'git@github.com:a/my-repo.git', 'a/b', 'https://x.com/a/b/'].map(cloneName)).toEqual(['b', 'my-repo', 'b', 'b'])
    expect(cloneName('')).toBeUndefined()
  })
  it('quotes for zsh', () => {
    expect(shq(`it's`, false)).toBe(`'it'\\''s'`)
    expect(envCmd({ CODEX_HOME: '/a b' }, 'codex login', false)).toBe(`CODEX_HOME='/a b' codex login`)
  })
  it('drops the \\\\?\\ a canonicalized Windows path starts with', () => {
    expect(['\\\\?\\c:\\Users\\me', '//?/C:/Users/me', 'C:/Users/me'].map((p) => slashPath(p, true))).toEqual(['C:/Users/me', 'C:/Users/me', 'C:/Users/me'])
    expect(slashPath('\\\\?\\UNC\\server\\share\\x', true)).toBe('//server/share/x')
    expect(slashPath('//?/C:/x', false)).toBe('//?/C:/x')
  })
})
