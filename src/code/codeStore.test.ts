import { describe, it, expect, vi } from 'vitest'

vi.hoisted(() => Object.assign(globalThis, { window: { tg: { on: () => () => {}, call: async () => {} } }, addEventListener: () => {} }))
vi.mock('../state/store', () => ({ toast: () => {}, get: () => ({ projects: [] }) }))
vi.mock('../ui', () => ({ confirmDlg: () => {}, setUnsavedCheck: () => {} }))
vi.mock('./vscode', () => ({}))
vi.mock('./lsp', () => ({}))
vi.mock('../api', () => ({ errText: String }))
import { closeTab, refs, save, upd, useCode, type ModelRef } from './codeStore'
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
