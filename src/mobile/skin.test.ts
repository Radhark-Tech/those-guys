import { describe, expect, it, vi } from 'vitest'
import { DARK_THEMES } from '../../shared/types'

vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }))
const { setVars } = await import('./skin')

const fake = () => {
  const m = new Map<string, string>()
  return { m, setProperty: (k: string, v: string) => void m.set(k, v), removeProperty: (k: string) => void m.delete(k) } as never as Parameters<typeof setVars>[0] & { m: Map<string, string> }
}

describe('setVars', () => {
  it('flattens NeyHub accents and clears them when switching away', () => {
    const r = fake()
    setVars(r, DARK_THEMES.neyhub)
    expect(r.m.has('--accents')).toBe(false)
    expect(r.m.has('--brand')).toBe(true)
    setVars(r, DARK_THEMES.indigo)
    expect([...r.m.keys()].sort()).toEqual(Object.keys(DARK_THEMES.indigo).map(k => `--${k}`).sort())
  })
})
