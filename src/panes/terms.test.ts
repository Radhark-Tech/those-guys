import { describe, expect, it, vi } from 'vitest'

vi.mock('@xterm/xterm', () => ({ Terminal: class {} }))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('../api', () => ({ call: () => new Promise(() => {}), isWin: false }))
vi.mock('../look', () => ({ useLook: { getState: () => ({}), subscribe: () => {} } }))

// terms.ts wires itself to the window and <html> at load
vi.stubGlobal('window', { tg: { on: () => {} } })
vi.stubGlobal('document', { documentElement: {} })
vi.stubGlobal('matchMedia', () => ({ addEventListener: () => {} }))
vi.stubGlobal('MutationObserver', class { observe() {} })
const { xtermTheme } = await import('./terms')

describe('xtermTheme', () => {
  it('keeps the mode ANSI colours under NeyHub, lime only on the cursor', () => {
    // NeyHub dark: accents are lime, --ansi-* carry the mode's own colours
    const vars: Record<string, string> = { '--codex': '#C6FF3D', '--db': '#C6FF3D', '--gemini': '#C6FF3D', '--ok': '#C6FF3D', '--new': '#C6FF3D', '--tunnel': '#C6FF3D', '--dev': '#C6FF3D', '--brand': '#C6FF3D',
      '--ansi-codex': '#4F86FF', '--ansi-db': '#E879F9', '--ansi-gemini': '#2EE6C8', '--ansi-ok': '#4ADE80', '--ansi-new': '#4ADE80', '--ansi-tunnel': '#3DB8FF', '--ansi-dev': '#FFC53D', '--ansi-brand': '#FF3D8B' }
    const t = xtermTheme({}, (n) => vars[n] ?? '')
    for (const k of ['blue', 'magenta', 'cyan', 'green', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightGreen', 'brightYellow'] as const) expect(t[k], k).not.toBe('#C6FF3D')
    expect(t.blue).toBe('#4F86FF')
    expect(t.cursor).toBe('#C6FF3D')
  })
  it('reads the plain tokens when no --ansi-* is set', () => {
    const t = xtermTheme({}, (n) => (n === '--codex' ? '#3A4FE0' : ''))
    expect(t.blue).toBe('#3A4FE0')
  })
})
