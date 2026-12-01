import { describe, expect, it } from 'vitest'
import { DARK_THEMES, LIGHT_THEMES, surfaceVars, type Surfaces } from './types'

describe('palettes', () => {
  it('only neyhub brings its own accent', () => {
    for (const t of [LIGHT_THEMES, DARK_THEMES])
      expect(Object.entries(t).filter(([, p]) => 'brand' in p).map(([k]) => k)).toEqual(['neyhub'])
  })
  it('defaults stay first', () => {
    expect(Object.keys(LIGHT_THEMES)[0]).toBe('porcelain')
    expect(Object.keys(DARK_THEMES)[0]).toBe('indigo')
    expect(Object.keys(LIGHT_THEMES).at(-1)).toBe('neyhub')
    expect(Object.keys(DARK_THEMES).at(-1)).toBe('neyhub')
  })
  it('neyhub uses the NeyHub colors', () => {
    const { accents: _d, ...dark } = DARK_THEMES.neyhub
    const { accents: _l, ...light } = LIGHT_THEMES.neyhub
    expect(dark).toEqual({ chrome: '#17181B', bg: '#121315', pane: '#1A1B1F', raised: '#22242A', sunk: '#0E0F11', line: '#24262A', line2: '#33363C', text: '#D8D9DC', muted: '#9A9CA3', faint: '#6E7179', term: '#D8D9DC', icon: '#C6FF3D', brand: '#C6FF3D', 'on-brand': '#111111' })
    expect(light).toEqual({ chrome: '#E9EBEE', bg: '#F4F5F7', pane: '#FFFFFF', raised: '#ECEEF1', sunk: '#F9FAFB', line: '#E2E4E8', line2: '#CBCED4', text: '#17181B', muted: '#5D6068', faint: '#8A8D95', term: '#24262A', icon: '#C6FF3D', brand: '#C6FF3D', 'on-brand': '#111111' })
  })
  it('only neyhub takes over the accents', () => {
    for (const t of [LIGHT_THEMES, DARK_THEMES])
      expect(Object.entries(t).filter(([, p]) => 'accents' in p).map(([k]) => k)).toEqual(['neyhub'])
  })
  it('neyhub accents: lime everywhere, a grey warm, err/warn/rec untouched', () => {
    const lime = ['claude', 'codex', 'gemini', 'opencode', 'antigravity', 'uc', 'dev', 'tunnel', 'db', 'shell', 'new', 'plan', 'ok', 'glow', 'mark', 'sym-class', 'pet', 'spark'] as const
    for (const [p, warm] of [[DARK_THEMES.neyhub, '#6E7179'], [LIGHT_THEMES.neyhub, '#8A8D95']] as const) {
      const a: Record<string, string | undefined> = (p as Surfaces).accents!
      for (const k of lime) expect(a[k], k).toBe('#C6FF3D')
      expect(a.warm).toBe(warm)
      expect(a['pet-eye']).toBe('#111111') // critter eyes stay visible on the lime body
      expect(a['glow-b']).toBe(p.line2) // the plasma fades to graphite so its flow shows
      for (const k of ['err', 'warn', 'rec']) expect(a).not.toHaveProperty(k)
      // the terminal keeps the mode's own ANSI colours
      for (const [k, v] of Object.entries(a)) if (k.startsWith('ansi-')) expect(v, k).not.toBe('#C6FF3D')
    }
  })
  it('surfaceVars flattens accents and leaves plain palettes as before', () => {
    const p = DARK_THEMES.graphite
    expect(surfaceVars(p)).toBe(Object.entries(p).map(([k, v]) => `--${k}:${v}`).join(';'))
    const v = surfaceVars(DARK_THEMES.neyhub)
    expect(v).toContain('--codex:#C6FF3D')
    expect(v).toContain('--ansi-codex:#4F86FF')
    expect(v).not.toContain('accents')
    expect(v).not.toContain('[object')
  })
})
