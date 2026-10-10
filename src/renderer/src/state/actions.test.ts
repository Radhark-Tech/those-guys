import { describe, it, expect, vi, beforeAll } from 'vitest'

// actions.ts styles the document and reads window.tg at import; boot() wires the store's subscribers
vi.hoisted(() => {
  const el = { dataset: {} as Record<string, string>, append: () => {} }
  Object.assign(globalThis, {
    document: { head: el, documentElement: el, createElement: () => ({}), hasFocus: () => false },
    window: { tg: { call: async () => ({}), on: () => () => {} }, addEventListener: () => {} },
    matchMedia: () => ({ matches: false }),
  })
})
const pty = vi.hoisted(() => ({ hold: null as null | Promise<void> }))
const call = vi.hoisted(() =>
  vi.fn(async (name: string, ..._a: unknown[]): Promise<any> => {
    if (name === 'pty:create') { await pty.hold; return 'pty' }
    if (name === 'projects:list') return [{ id: 'a', name: 'a', path: '/a' }, { id: 'b', name: 'b', path: '/b' }]
    if (['limits:get', 'prefs:get'].includes(name)) return {}
    if (['ws:get', 'meetings:current', 'cal:get', 'git:status'].includes(name)) return null
    return []
  }),
)
vi.mock('../api', () => ({ call, errText: String }))
vi.mock('../panes/terms', () => ({ disposeTerm: () => {} }))
vi.mock('../look', () => ({ loadLook: async () => {} }))
vi.mock('./mcp', () => ({ answerMcp: () => {} }))
vi.mock('../panes/AgentMark', () => ({ AgentLogo: () => null, AgentMark: () => null }))
import { boot, focusSide, loadWs, moveTab, newSession, closeSession } from './actions'
import { get, set, useApp, sideSid, type AppState, type Workspace } from './store'

const sess = (id: string) => ({ id, name: id, panes: [], tree: null, focus: null })
const wsOf = (cur: string, ...ids: string[]) => ({ sessions: ids.map(sess), cur, nextSid: 1, panes: {} }) as Workspace
const tick = () => new Promise((r) => setTimeout(r, 0))

beforeAll(async () => {
  await boot()
})

describe('bug: moveTab leaves old side on Welcome', () => {
  it('dragging the shown project out of a single side loads the project left behind on the old side', async () => {
    useApp.setState({ sides: [{ id: 0, pid: 'a', view: 'sessions' }], focus: 0, ws: { a: wsOf('s1', 's1') } } as Partial<AppState>)
    await moveTab('a', 0, 'right')
    await tick()
    expect(get().sides.map((s) => s.pid)).toEqual(['b', 'a'])
    expect(get().ws.b).toBeDefined()
  })
})

describe('bug: freshBeside creates session on wrong side', () => {
  it('the fresh session lands on the side that came to the project, even if focus moved before it was made', async () => {
    useApp.setState({ sides: [{ id: 0, pid: 'a', view: 'sessions', sid: 's1', tabs: ['a'] }, { id: 1, pid: 'b', view: 'code', tabs: ['b'] }], focus: 1, ws: { a: wsOf('s1', 's1'), b: wsOf('b1', 'b1') } } as Partial<AppState>)
    let made!: () => void
    pty.hold = new Promise<void>((r) => (made = r))
    set({ active: 'a', view: 'sessions' }) // the right side comes to a's sessions, on s1 too: freshBeside starts a session for it
    focusSide(0) // the user clicks the left side before it's made
    made()
    await tick()
    await tick()
    pty.hold = null
    const fresh = get().ws.a.sessions[0].id
    expect(fresh).not.toBe('s1')
    expect([sideSid(get(), 0), sideSid(get(), 1)]).toEqual(['s1', fresh])
  })
})

describe('the Console: terminals with no project', () => {
  it('starts with one shell in the home folder (never a chat) and saves under its own name', async () => {
    call.mockClear()
    await loadWs('console')
    const w = get().ws.console
    expect(w.sessions).toHaveLength(1)
    expect(Object.values(w.panes).map((p) => p.kind)).toEqual(['shell'])
    expect(call).toHaveBeenCalledWith('pty:create', 'console', undefined)
    expect(call.mock.calls.some(([name]) => name === 'chats:create' || name === 'history:sync')).toBe(false)
    await new Promise((r) => setTimeout(r, 450))
    expect(call.mock.calls.some(([name, pid]) => name === 'ws:set' && pid === 'console')).toBe(true)
  })

  it('a new session and closing the last one both leave a shell, not a chat', async () => {
    await newSession('console', 'shell', true)
    expect(get().ws.console.sessions).toHaveLength(2)
    for (const s of [...get().ws.console.sessions]) await closeSession('console', s.id, 'shell')
    const w = get().ws.console
    expect(w.sessions).toHaveLength(1)
    expect(Object.values(w.panes).every((p) => p.kind === 'shell')).toBe(true)
    expect(call.mock.calls.some(([name]) => name === 'chats:create')).toBe(false)
  })
})
