import { describe, it, expect, vi } from 'vitest'

vi.hoisted(() => Object.assign(globalThis, { window: { tg: { on: () => () => {}, call: async () => {} } }, addEventListener: () => {} }))
vi.mock('../state/store', () => ({ toast: () => {}, get: () => ({ projects: [] }) }))
vi.mock('../ui', () => ({ confirmDlg: () => {}, setUnsavedCheck: () => {} }))
vi.mock('./vscode', () => ({}))
vi.mock('./lsp', () => ({}))
vi.mock('./lint', () => ({ lintFile: () => {}, clearLint: () => {} }))
vi.mock('../api', () => ({ errText: String }))
import { closeTab, copyName, focusGroup, joinGroups, moveToGroup, moveTab, parsePalette, refs, save, splitOff, upd, useCode, type ModelRef, type ProjectCode } from './codeStore'
import { closeProjectCode } from './lifecycle'

describe('bug: closing a tab in one project disposes the editor another project still uses', () => {
  it('the same file open in two projects’ Code: closing it in one, the other still saves it', async () => {
    const path = '/shared/x.ts'
    const ref = { dispose: vi.fn(), object: { isDirty: () => false, save: async () => true } } as unknown as ModelRef
    refs.set(path, ref)
    const tab = { key: `file:${path}`, kind: 'file' as const, path, preview: false }
    for (const pid of ['a', 'b']) upd(pid, (p) => ({ ...p, tabs: [tab], active: tab.key }))
    closeTab('a', tab.key)
    expect(await save(path)).toBe(true)
  })

  it('saves dirty files before releasing a project editor', async () => {
    const path = '/owned/x.ts'
    const ref = { dispose: vi.fn(), object: { isDirty: () => true, save: vi.fn(async () => true) } } as unknown as ModelRef
    refs.set(path, ref)
    const tab = { key: `file:${path}`, kind: 'file' as const, path, preview: false }
    upd('owned', (p) => ({ ...p, tabs: [tab], active: tab.key }))

    expect(await closeProjectCode('owned')).toBe(true)
    expect(ref.object.save).toHaveBeenCalledOnce()
    expect(ref.dispose).toHaveBeenCalledOnce()
    expect(useCode.getState().byProject.owned).toBeUndefined()
  })
})

describe('moveTab', () => {
  const tabs = ['a', 'b', 'c', 'd'].map((key) => ({ key }))
  const order = (x: { key: string }[]) => x.map((t) => t.key).join('')
  it('puts the dragged tab before the one it lands on', () => {
    expect(order(moveTab(tabs, 'd', 'b'))).toBe('adbc')
    expect(order(moveTab(tabs, 'a', 'c'))).toBe('bacd')
  })
  it('leaves tabs alone for a no-op or unknown key', () => {
    expect(moveTab(tabs, 'b', 'b')).toBe(tabs)
    expect(moveTab(tabs, 'x', 'b')).toBe(tabs)
  })
})

describe('parsePalette', () => {
  it('reads the prefix', () => {
    expect(parsePalette('> word wrap')).toEqual({ mode: 'cmd', term: 'word wrap' })
    expect(parsePalette('@foo')).toEqual({ mode: 'sym', term: 'foo' })
    expect(parsePalette(':40')).toEqual({ mode: 'file', term: '', line: 40 })
    expect(parsePalette('app:12')).toEqual({ mode: 'file', term: 'app', line: 12 })
    expect(parsePalette('app')).toEqual({ mode: 'file', term: 'app', line: undefined })
  })
})

describe('split groups', () => {
  const tab = (k: string) => ({ key: k, kind: 'file' as const, path: '/' + k, preview: false })
  const setup = () => upd('sp', () => ({ tabs: [tab('b')], active: 'b', split: { tabs: [tab('a'), tab('c')], active: 'a' }, splitLeft: true, side: 'files', sideW: 1, termH: 1, termOpen: false, panel: 'term', expanded: {}, closed: [] }))
  const p = () => useCode.getState().byProject.sp
  it('focusGroup swaps the groups and which side is drawn on the left', () => {
    setup()
    focusGroup('sp')
    expect(p().tabs.map((x) => x.key)).toEqual(['a', 'c'])
    expect(p().split!.tabs.map((x) => x.key)).toEqual(['b'])
    expect(p().splitLeft).toBe(false)
  })
  it('moving a tab across focuses its new group', () => {
    setup()
    moveToGroup('sp', 'a')
    expect(p().tabs.map((x) => x.key)).toEqual(['b', 'a'])
    expect(p().active).toBe('a')
    expect(p().splitLeft).toBe(true)
  })
  it('an emptied group collapses into the other', () => {
    setup()
    moveToGroup('sp', 'b')
    expect(p().split).toBeNull()
    expect(p().tabs.map((x) => x.key)).toEqual(['a', 'c', 'b'])
  })
  it('closing the last tab of the focused group hands over to the other', () => {
    setup()
    closeTab('sp', 'file:b')
    closeTab('sp', 'b')
    expect(p().split).toBeNull()
    expect(p().tabs.map((x) => x.key)).toEqual(['a', 'c'])
  })
})

describe('joinGroups', () => {
  it('moves the other group into the focused one, keeping one tab per file', () => {
    const tab = (k: string) => ({ key: `file:/${k}`, kind: 'file' as const, path: `/${k}`, preview: false })
    upd('j', (p) => ({ ...p, tabs: [tab('a'), tab('b')], active: 'file:/a', split: { tabs: [tab('b'), tab('c')], active: 'file:/c' }, splitLeft: true }))
    joinGroups('j')
    const p = useCode.getState().byProject.j
    expect(p.tabs.map((x) => x.path)).toEqual(['/a', '/b', '/c'])
    expect([p.split, p.active]).toEqual([null, 'file:/a'])
  })
})

describe('splitOff (a tab dropped on an edge of the only group)', () => {
  const tab = (key: string) => ({ key, kind: 'file' as const, path: `/${key}`, preview: key === 'b' })
  const p = { tabs: ['a', 'b', 'c'].map(tab), active: 'b' } as ProjectCode
  it('makes a focused group of it on that side; the rest stay behind', () => {
    const l = splitOff(p, 'b', true)
    expect([l.tabs.map((t) => t.key), l.active, l.tabs[0].preview]).toEqual([['b'], 'b', false])
    expect(l.split).toEqual({ tabs: [tab('a'), tab('c')], active: 'c' })
    expect(l.splitLeft).toBe(false) // the other group is drawn on the right
    expect(splitOff(p, 'b', false).splitLeft).toBe(true)
  })
  it('leaves a lone tab, or an existing split, alone', () => {
    const one = { tabs: [tab('a')], active: 'a' } as ProjectCode
    expect(splitOff(one, 'a', true)).toBe(one)
    const two = splitOff(p, 'a', true)
    expect(splitOff(two, 'a', false)).toBe(two)
  })
})

describe('copyName', () => {
  const taken = (...n: string[]) => new Set(n)
  it('keeps a free name, else counts copies like VS Code', () => {
    expect(copyName('a.ts', false, taken('b.ts'))).toBe('a.ts')
    expect(copyName('a.ts', false, taken('a.ts'))).toBe('a copy.ts')
    expect(copyName('a.ts', false, taken('a.ts', 'a copy.ts'))).toBe('a copy 2.ts')
    expect(copyName('a.ts', false, taken('a.ts', 'a copy.ts', 'a copy 2.ts'))).toBe('a copy 3.ts')
    expect(copyName('a copy 2.ts', false, taken('a copy 2.ts'))).toBe('a copy 3.ts')
  })
  it('folders and dotfiles have no extension', () => {
    expect(copyName('lib.v2', true, taken('lib.v2'))).toBe('lib.v2 copy')
    expect(copyName('.env', false, taken('.env'))).toBe('.env copy')
    expect(copyName('Makefile', false, taken('Makefile', 'Makefile copy'))).toBe('Makefile copy 2')
  })
})

describe('revealed', () => {
  it('finds the lines an unfold shows, merged into ranges', async () => {
    const { revealed } = await import('./foldAnim')
    const r = (a: number, b: number) => ({ startLineNumber: a, endLineNumber: b })
    expect(revealed([r(3, 6), r(10, 12)], [r(10, 12)])).toEqual([r(3, 6)])
    expect(revealed([r(3, 8)], [r(5, 6)])).toEqual([r(3, 4), r(7, 8)])
    expect(revealed([r(1, 1000)], [], 10)).toEqual([r(1, 10)])
    expect(revealed([], [r(1, 2)])).toEqual([])
  })
})

describe('Code theme', () => {
  it('turns a VS Code theme into the Code tab’s variables, mixing what it leaves out', async () => {
    const { chromeVars, paletteVars } = await import('./codeTheme')
    const v = chromeVars({ 'editor.background': '#fff', foreground: '#111', 'sideBar.background': '#f8f8f8', 'statusBar.background': '#007acc' })
    expect(v['--pane']).toBe('#fff')
    expect(v['--sunk']).toBe('#f8f8f8')
    expect(v['--c-status']).toBe('#007acc')
    expect(v['--term-bg']).toBe('#fff')
    expect(v['--muted']).toContain('color-mix')
    expect(v['--on-brand']).toBeUndefined()
    // `initial` drops any inherited --on-brand, so each var(--on-brand, X) falls back to its own X
    expect(chromeVars({ 'button.background': '#0e639c' })['--on-brand']).toBe('initial')
    expect(paletteVars('nope')).toEqual({})
    expect(paletteVars('porcelain')['--pane']).toBe('#FFFFFF')
  })
})
