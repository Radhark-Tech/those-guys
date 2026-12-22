import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

// actions.ts styles the document and reads window.tg at import; boot() wires the store's subscribers
const seen = vi.hoisted(() => ({ ws: false, onBeforeWs: false }))
vi.hoisted(() => {
  const el = { dataset: {} as Record<string, string>, append: () => {} }
  Object.assign(globalThis, {
    document: { head: el, documentElement: el, createElement: () => ({}), hasFocus: () => false },
    window: { tg: { call: async () => ({}), on: () => ((seen.onBeforeWs = !seen.ws), () => {}) }, addEventListener: () => {} },
    matchMedia: () => ({ matches: false }),
  })
})
const pty = vi.hoisted(() => ({ hold: null as null | Promise<void> }))
const call = vi.hoisted(() =>
  vi.fn(async (name: string, ..._a: unknown[]): Promise<any> => {
    if (name === 'pty:create') { await pty.hold; return 'pty' }
    if (name === 'projects:list') return [{ id: 'a', name: 'a', path: '/a' }, { id: 'b', name: 'b', path: '/b' }]
    if (['limits:get', 'prefs:get'].includes(name)) return {}
    if (name === 'ws:get') seen.ws = true
    if (['ws:get', 'meetings:current', 'cal:get', 'git:status'].includes(name)) return null
    return []
  }),
)
vi.mock('../api', () => ({ call, errText: String }))
vi.mock('../panes/terms', () => ({ disposeTerm: () => {} }))
vi.mock('../look', () => ({ loadLook: async () => {} }))
vi.mock('./mcp', () => ({ answerMcp: () => {} }))
vi.mock('../panes/AgentMark', () => ({ AgentLogo: () => null, AgentMark: () => null }))
import { addPane, boot, focusSide, hydrateMeeting, loadWs, moveTab, onEvent, startMeeting } from './actions'
import { get, set, useApp, sideSid, isDraft, type AppState, type Workspace } from './store'

const sess = (id: string) => ({ id, name: id, panes: [], tree: null, focus: null })
const wsOf = (cur: string, ...ids: string[]) => ({ sessions: ids.map(sess), cur, nextSid: 1, panes: {} }) as Workspace
const tick = () => new Promise((r) => setTimeout(r, 0))

beforeAll(async () => {
  await boot()
})

it('replaces the streamed reply with one complete entry and clears an interrupted preview', async () => {
  const chatId = 'streaming'
  set({ chats: { [chatId]: { meta: {} as any, entries: [], busy: true } } })
  const chat = get().chats[chatId]
  const delta = (text: string) => onEvent('chat:delta', { chatId, text })
  delta('Looking')
  delta(' now.')
  await vi.waitFor(() => expect(get().liveText[chatId]).toBe('Looking now.'))
  expect(get().chats[chatId]).toBe(chat)
  expect(get().chats[chatId].entries).toEqual([])
  const entry = { t: 'text', text: 'Looking now.', ts: 1 }
  onEvent('chat:entry', { chatId, entry })
  delta('The next message')
  await vi.waitFor(() => expect(get().liveText[chatId]).toBe('The next message'))
  expect(get().chats[chatId].entries).toEqual([entry])
  delta(' was interrupted')
  onEvent('chat:busy', { chatId, busy: false })
  expect(get().liveText[chatId]).toBeUndefined()
  expect(get().chats[chatId]).toMatchObject({ busy: false, entries: [entry] })
})

it('starts the streamed reply over when the agent retries its request', async () => {
  const chatId = 'retried'
  set({ chats: { [chatId]: { meta: {} as any, entries: [], busy: true } } })
  onEvent('chat:delta', { chatId, text: 'Half a' })
  onEvent('chat:delta', { chatId, text: '', reset: true })
  onEvent('chat:delta', { chatId, text: 'Whole reply' })
  await vi.waitFor(() => expect(get().liveText[chatId]).toBe('Whole reply'))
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
  it('starts with one shell in the home folder, never a chat, and no CLI history', async () => {
    call.mockClear()
    await loadWs('console')
    const w = get().ws.console
    expect(w.sessions).toHaveLength(1)
    expect(call).toHaveBeenCalledWith('pty:create', 'console', undefined)
    expect(call.mock.calls.some(([name]) => name === 'chats:create' || name === 'history:sync')).toBe(false)
  })
})

describe('bug: splitting past the room pushes panes off-screen', () => {
  const one = () => useApp.setState({ sides: [{ id: 0, pid: 'a', view: 'sessions' }], focus: 0, ws: { a: { ...wsOf('s1', 's1'), sessions: [{ ...sess('s1'), panes: [1], tree: { sid: 1 }, focus: 1 }], nextSid: 2, panes: { 1: { sid: 1, kind: 'shell', name: 'zsh', color: '--shell', ptyId: 'p1' } } } } } as Partial<AppState>)
  beforeEach(() => {
    Object.assign(globalThis, { CSS: { escape: (s: string) => s } })
    Object.assign(document, { querySelector: () => ({ getBoundingClientRect: () => ({ width: 300, height: 500 }), closest: () => null }) })
  })
  it('refuses a split the pane has no room for, before making the new pane', async () => {
    one()
    call.mockClear()
    expect(await addPane('a', 'shell', { nextTo: 1, dir: 'row' })).toBeNull() // 300px < two 160px panes and a gutter
    expect(call.mock.calls.some(([name]) => name === 'pty:create')).toBe(false)
    expect(get().toast).toBe('No room for another pane here')
    expect(await addPane('a', 'shell', { nextTo: 1, dir: 'col' })).not.toBeNull() // 500px tall is room enough
  })

  it('refuses a new pane on the right (⌘T, shell_run) when the panes already on screen have no room to halve', async () => {
    one()
    useApp.setState({ toast: null } as Partial<AppState>)
    call.mockClear()
    expect(await addPane('a', 'shell')).toBeNull()
    expect(call.mock.calls.some(([name]) => name === 'pty:create')).toBe(false)
    expect(get().toast).toBe('No room for another pane here')
  })
})

describe('bug: a session whose chat is not loaded counts as a draft', () => {
  it('only a loaded chat with no message of yours is blank; one not loaded (done sessions load late) is kept', () => {
    const w = { sessions: [], cur: '', nextSid: 3, panes: { 1: { sid: 1, kind: 'chat', name: '', chatId: 'loaded' }, 2: { sid: 2, kind: 'chat', name: '', chatId: 'later' } } } as unknown as Workspace
    useApp.setState({ chats: { loaded: { meta: {} as any, entries: [], busy: false } } } as Partial<AppState>)
    expect(isDraft(w, { ...sess('a'), panes: [1] } as any)).toBe(true)
    expect(isDraft(w, { ...sess('b'), panes: [2] } as any)).toBe(false)
  })
})

describe('bug: events sent while boot loads the workspace are dropped', () => {
  it('listens before the open project loads, and two loads of one project at once read it once', async () => {
    expect(seen.onBeforeWs).toBe(true)
    call.mockClear()
    await Promise.all([loadWs('twice'), loadWs('twice')])
    expect(call.mock.calls.filter((c) => c[0] === 'ws:get')).toHaveLength(1)
    expect(get().ws.twice.sessions).toHaveLength(1)
  })
})

describe('recording microphone', () => {
  const id = 'meeting'
  const status = (status: string, fields = {}) => onEvent('meeting:state', { id, status, ...fields })

  beforeEach(() => {
    set({ meetLive: null, meetSel: { id: null } })
    return () => set({ meetLive: null, meetSel: { id: null } })
  })

  it('sends the setup choice independently of retention and resets on start and append', async () => {
    call.mockResolvedValueOnce({ id })
    await startMeeting('Call', 'en-US', 'usb', undefined, 'calendar', undefined, 'tpl', undefined, true, true)
    expect(call).toHaveBeenLastCalledWith('meetings:start', 'Call', 'en-US', 'usb', undefined, 'calendar', 'tpl', undefined, true, true)
    expect(get().meetLive).toMatchObject({ micMuted: true, mic: 'usb', status: 'starting' })
    status('stopped')
    call.mockResolvedValueOnce({ id })
    await startMeeting('', 'en-US', 'usb', undefined, undefined, id)
    expect(call).toHaveBeenLastCalledWith('meetings:resume', id, 'usb')
    expect(get().meetLive?.micMuted).toBe(false)
    status('stopped')
    call.mockResolvedValueOnce({ id })
    await startMeeting('Fresh', 'en-US')
    expect(call.mock.lastCall?.at(-1)).toBe(false)
    expect(get().meetLive?.micMuted).toBe(false)
    status('stopped')
    call.mockResolvedValueOnce({ id, room: [] })
    await startMeeting('Room', 'en-US', undefined, undefined, undefined, undefined, undefined, [], false, true)
    expect(call.mock.lastCall?.slice(-3)).toEqual([[], false, false])
    expect(get().meetLive).toMatchObject({ room: true, micMuted: false })
  })

  it('keeps confirmed capture, partial state and warnings received before the start reply', async () => {
    call.mockResolvedValueOnce({ id })
    const start = startMeeting('Call', 'pt-BR')
    status('recording', { mic: 'usb', micMuted: true, audio: true, room: false })
    onEvent('meeting:warn', { id, text: 'denied' })
    onEvent('meeting:segment', { id, who: 'them', text: 'Olá', final: false })
    status('paused')
    await start
    expect(get().meetSel.id).toBe(id)
    expect(get().meetLive).toMatchObject({ status: 'paused', mic: 'usb', micMuted: true, audio: true, warn: 'denied', vol: { them: 'Olá' } })
    status('paused', { mic: 'headset', audio: false })
    status('recording')
    expect(get().meetLive).toMatchObject({ micMuted: true, mic: 'headset', audio: false })
    status('recording', { micMuted: false })
    onEvent('meeting:level', { id, me: 1, them: 0.5 })
    status('recording', { micMuted: true })
    expect(get().meetLevel).toEqual({ me: 0, them: 0.5 })
  })

  it('hydrates a paused room and ignores stale snapshots after a change or stop', async () => {
    const snapshot = { id, status: 'paused', room: true, micMuted: true, mic: 'usb', warn: 'Missing input' }
    call.mockResolvedValueOnce(snapshot)
    await hydrateMeeting()
    expect(get().meetLive).toMatchObject(snapshot)
    status('paused', { micMuted: false, warn: '' })
    expect(get().meetLive?.warn).toBe('')
    call.mockResolvedValueOnce(snapshot)
    const reload = hydrateMeeting()
    status('recording', { room: false, micMuted: true })
    await reload
    expect(get().meetLive).toMatchObject({ status: 'recording', room: false, micMuted: true, warn: '' })
    call.mockResolvedValueOnce(snapshot)
    const late = hydrateMeeting()
    status('stopped')
    await late
    expect(get().meetLive).toBeNull()
  })

  it('does not resurrect a recording stopped before start resolves', async () => {
    call.mockResolvedValueOnce({ id })
    const start = startMeeting('Call', 'en-US')
    status('stopped')
    await start
    expect(get().meetLive).toBeNull()
  })
})
