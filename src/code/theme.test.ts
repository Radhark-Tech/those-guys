import { expect, it, vi } from 'vitest'

const dataset: Record<string, string> = {}
vi.stubGlobal('document', { documentElement: { dataset } })
const { APP_THEMES, THEME_EXTENSION, paletteOf, themeName } = await import('./theme')
const { paletteVars } = await import('./codeTheme')
const file = (n: string) => JSON.parse(THEME_EXTENSION.filesOrContents.get(`/${n}.json`) as string)
const syntax = (t: { tokenColors: unknown; semanticTokenColors: unknown }) => JSON.stringify([t.tokenColors, t.semanticTokenColors])

it('NeyHub dark and light are two editor themes, each with its mode syntax colours', () => {
  const dark = file('neyhub-dark'), light = file('neyhub')
  expect([dark.type, dark.colors['editor.background']]).toEqual(['dark', '#1A1B1F'])
  expect([light.type, light.colors['editor.background']]).toEqual(['light', '#FFFFFF'])
  for (const t of [dark, light]) expect(syntax(t)).not.toContain('#C6FF3D')
  expect(syntax(dark)).toContain('#4F86FF') // Indigo-mode codex
  expect(syntax(light)).toContain('#3A4FE0') // Porcelain-mode codex
  expect(new Set(THEME_EXTENSION.config.contributes.themes.map((t) => t.id)).size).toBe(THEME_EXTENSION.config.contributes.themes.length)
})

it('only the dark NeyHub gets a new id; the others keep theirs', () => {
  expect(APP_THEMES.map((t) => t.id)).toContain('app:neyhub-dark')
  expect(APP_THEMES.map((t) => t.id)).toContain('app:neyhub')
  expect(APP_THEMES.map((t) => t.id)).toContain('app:indigo')
  Object.assign(dataset, { dark: 'neyhub', light: 'neyhub' })
  expect(themeName(true)).toBe('those guys neyhub-dark')
  expect(themeName(false)).toBe('those guys neyhub')
  Object.assign(dataset, { dark: 'graphite' })
  expect(themeName(true)).toBe('those guys graphite')
  expect(paletteVars('neyhub-dark')['--pane']).toBe('#1A1B1F')
  expect(paletteVars('neyhub')['--pane']).toBe('#FFFFFF')
  expect(paletteVars('graphite')['--pane']).toBe('#1A1A1A')
})

it('resolves an editor theme id back to its palette and mode', () => {
  expect(paletteOf('neyhub-dark')).toEqual({ name: 'neyhub', dark: true })
  expect(paletteOf('neyhub')).toEqual({ name: 'neyhub', dark: false })
  expect(paletteOf('graphite')).toEqual({ name: 'graphite', dark: true })
  expect(paletteOf('porcelain')).toEqual({ name: 'porcelain', dark: false })
})
