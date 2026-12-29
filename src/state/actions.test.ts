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
    if (name === 'session:delete') return { removed: [] }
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
import { addPane, boot, deleteDeskChat, deleteSession, enqueue, sendQueued, toggleFavorite, focusSide, hydrateMeeting, inList, loadChat, loadWs, moveTab, newDeskChat, onEvent, openQuick, send, setChatModel, startMeeting } from './actions'
import { drafts, parseWs, get, set, useApp, sideSid, isDraft, type AppState, type Workspace } from './store'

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

describe('project session favorites and permanent deletion', () => {
  const order = ['other', 'target', 'near']
  beforeEach(() => {
    const a = wsOf('target', 'target', 'other', 'near')
    a.sessions[0] = { ...a.sessions[0], panes: [1, 2], favorite: true }
    a.panes = {
      1: { sid: 1, kind: 'chat', chatId: 'lead', name: 'lead', color: '--new' },
      2: { sid: 2, kind: 'shell', ptyId: 'shell', name: 'shell', color: '--shell' },
    }
    a.nextSid = 3
    a.sessions[1].done = true
    const chat = { meta: { projectId: 'a' } as any, busy: true, entries: [] }
    set({
      sides: [{ id: 0, pid: 'a', view: 'sessions', sid: 'target' }], focus: 0,
      ws: { a, b: wsOf('target', 'target') }, chats: { lead: chat, worker: { ...chat, entries: [] }, keep: chat },
      liveText: { lead: 'partial', keep: 'kept' }, liveFlows: { worker: {} }, liveBgs: { lead: {} },
    })
    drafts.set('worker', { text: 'draft', imgs: [] })
    call.mockClear()
    return () => { drafts.delete('worker'); vi.unstubAllGlobals() }
  })

  it('round trips a favorite on Done without moving or selecting it and ignores malformed flags', () => {
    toggleFavorite('a', 'other')
    const saved = JSON.parse(JSON.stringify(get().ws.a))
    saved.sessions[2].favorite = 'false'
    const restored = parseWs(saved)!
    expect(restored.cur).toBe('target')
    expect(restored.sessions[1]).toMatchObject({ id: 'other', done: true, favorite: true })
    expect(restored.sessions[2].favorite).toBeFalsy()
    toggleFavorite('a', 'other')
    expect(get().ws.a.sessions[1].favorite).toBeFalsy()
    expect(get().ws.b.sessions[0].favorite).toBeUndefined()
  })

  it('adds a project reopened by phone once and keeps the current desktop session in front', () => {
    const { projects, sides } = get()
    const reopened = { id: 'back', name: 'Back', path: '/back', color: '--db' }
    onEvent('phone:reopened', reopened)
    onEvent('phone:reopened', reopened)
    expect(get().projects).toEqual([...projects, reopened])
    expect(get().sides).toEqual(sides)
    set({ projects })
  })

  it('follows a favorite set on a phone, bringing back a closed session', async () => {
    const meta = { id: 'lead', projectId: 'a' }
    onEvent('phone:favorite', { meta, on: false })
    await vi.waitFor(() => expect(get().ws.a.sessions[0].favorite).toBeFalsy())
    onEvent('phone:favorite', { meta, on: true })
    await vi.waitFor(() => expect(get().ws.a.sessions[0].favorite).toBe(true))
    const closed = { id: 'keep', projectId: 'a', title: 'Closed', model: { accountId: 'x' } } as any
    set({ chats: { ...get().chats, keep: { ...get().chats.keep, meta: closed } } })
    onEvent('phone:favorite', { meta: closed, on: true })
    await vi.waitFor(() => expect(get().ws.a.sessions[0]).toMatchObject({ name: 'Closed', favorite: true }))
    expect(get().ws.a.cur).toBe('target')
  })

  it('keeps a chat a phone forked, with its log and the title it got meanwhile', async () => {
    const meta = { id: 'forked', projectId: 'a', title: 'New chat', model: { accountId: 'x' } } as any
    call.mockResolvedValueOnce({ meta: { ...meta, title: 'Login fix' }, entries: [{ t: 'user', text: 'fix it', ts: 1 }], busy: false })
    onEvent('phone:opened', meta)
    await vi.waitFor(() => expect(get().ws.a.sessions[0].name).toBe('Login fix'))
    expect(isDraft(get().ws.a, get().ws.a.sessions[0])).toBe(false) // a draft is hidden, and dropped when it's left
  })

  it('moves a session to Done from a phone once every chat in it is done', async () => {
    const chat = (id: string, done?: boolean) => ({ meta: { id, projectId: 'a', title: id, done } as any, busy: false, entries: [] })
    const a = get().ws.a
    set({ chats: { ...get().chats, lead: chat('lead'), two: chat('two') }, ws: { ...get().ws, a: { ...a, panes: { ...a.panes, 2: { sid: 2, kind: 'chat', chatId: 'two', name: 'two', color: '' } } } } })
    onEvent('chat:meta', chat('lead', true).meta)
    expect(get().ws.a.sessions[0].done).toBeFalsy()
    onEvent('chat:meta', chat('two', true).meta)
    expect(get().ws.a.sessions[0].done).toBe(true)
    onEvent('chat:meta', chat('two').meta)
    expect(get().ws.a.sessions[0].done).toBe(false)
  })

  it('brings a phone’s Done and new name to a project not opened since the start', async () => {
    const meta = { id: 'far', projectId: 'c', title: 'New name', done: true, model: { accountId: 'x' } } as any
    call.mockImplementationOnce(async () => ({ sessions: [{ ...sess('s'), panes: [1], name: 'Old name' }], cur: 's', nextSid: 2, panes: { 1: { sid: 1, kind: 'chat', chatId: 'far', name: 'Old name', color: '' } } }))
    onEvent('phone:changed', { meta, was: { title: 'Old name' } })
    await vi.waitFor(() => expect(get().ws.c?.sessions[0]).toMatchObject({ name: 'New name', done: true }))
    expect(get().ws.c.panes[1].name).toBe('New name')
  })

  it('saves ownership first, waits for deletion, clears workers and persists the visible neighbor', async () => {
    const removeItem = vi.fn()
    vi.stubGlobal('sessionStorage', { removeItem })
    get().chats.worker.entries.push({ t: 'question', reqId: 'worker-q', ts: 1, questions: [] })
    const before = get().ws.a
    before.panes[3] = { ...before.panes[1], sid: 3, chatId: 'worker' }
    before.nextSid = 4
    let finish!: (result: { removed: string[] }) => void
    const ack = new Promise<{ removed: string[] }>((resolve) => { finish = resolve })
    call.mockResolvedValueOnce(undefined).mockReturnValueOnce(ack)
    const deleting = deleteSession('a', 'target', order)
    await Promise.resolve()
    expect(call.mock.calls).toEqual([['ws:set', 'a', before], ['session:delete', 'a', 'target', ['lead']]])
    onEvent('chat:busy', { chatId: 'lead', busy: false })
    expect(get().ws.a).toBe(before)
    finish({ removed: ['lead', 'worker'] })
    await deleting
    expect(get().ws.a.cur).toBe('near')
    expect(get().ws.a.sessions.find((s) => s.id === 'near')?.seen).toBeDefined()
    expect(get().ws.a.panes).toEqual({})
    expect(get().ws.b.cur).toBe('target')
    expect(Object.keys(get().chats)).toEqual(['keep'])
    expect(drafts.has('worker')).toBe(false)
    expect(removeItem).toHaveBeenCalledWith('tg-question:worker-q')
    expect(removeItem).toHaveBeenCalledWith('tg-question-submitted:worker-q')
    expect(get().liveText).toEqual({ keep: 'kept' })
    expect(get().liveFlows).toEqual({})
    expect(get().liveBgs).toEqual({})
    expect(call.mock.calls.slice(2)).toEqual([['ws:set', 'a', get().ws.a], ['session:end', ['shell'], []]])
  })

  it('replaces only the deleted background side of a split', async () => {
    set({ sides: [{ id: 0, pid: 'a', view: 'sessions', sid: 'target' }, { id: 1, pid: 'a', view: 'sessions', sid: 'near' }] })
    await deleteSession('a', 'near', order)
    expect(get().sides.map((s) => s.sid)).toEqual(['target', 'other'])
    expect(get().ws.a.cur).toBe('target')
    expect(get().chats.lead).toBeDefined()
  })

  it('creates a fresh session instead of selecting a hidden result', async () => {
    call.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ removed: ['lead'] })
    await deleteSession('a', 'target', ['target'])
    const w = get().ws.a
    expect(w.sessions[0]).toMatchObject({ id: w.cur, name: 'New session' })
    expect(w.sessions.slice(1).map((s) => s.id)).toEqual(['other', 'near'])
    expect(call).toHaveBeenCalledWith('ws:set', 'a', w)
  })

  it('keeps a new empty session after deleting the last one', async () => {
    const w = get().ws.a
    set({ ws: { a: { ...w, sessions: [w.sessions[0]] } } })
    call.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ removed: ['lead'] })
    await deleteSession('a', 'target', ['target'])
    const after = get().ws.a
    expect(after.sessions).toHaveLength(1)
    expect(after.sessions[0]).toMatchObject({ id: after.cur, name: 'New session' })
    expect(after.cur).not.toBe('target')
    expect(call).toHaveBeenCalledWith('ws:set', 'a', after)
  })

  it('does not restore deleted history or skip PTY cleanup if the final workspace write fails', async () => {
    const stale = get().ws.a
    stale.panes[3] = { ...stale.panes[1], sid: 3, chatId: 'worker' }
    stale.panes[4] = { ...stale.panes[1], sid: 4, chatId: 'keep' }
    stale.sessions[2].panes = [4]
    stale.nextSid = 5
    call.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ removed: ['lead', 'worker'] }).mockRejectedValueOnce(new Error('disk full'))
    await deleteSession('a', 'target', order)
    expect(get().ws.a.cur).toBe('near')
    expect(get().chats.lead).toBeUndefined()
    expect(call).toHaveBeenCalledWith('session:end', ['shell'], [])
    expect(get().toast).toContain('disk full')

    set({ ws: {} })
    call.mockClear()
    call.mockResolvedValueOnce(stale).mockResolvedValueOnce(['lead', 'worker'])
    await loadWs('a')
    expect(call).toHaveBeenCalledWith('session:deleted', ['lead', 'worker', 'keep'])
    const restored = get().ws.a
    expect(restored.sessions.map((s) => s.id)).toEqual(['other', 'near'])
    expect(restored.cur).toBe('near')
    expect(restored.panes).toEqual({ 4: stale.panes[4] })
    expect(call).toHaveBeenCalledWith('ws:set', 'a', restored)
  })

  it('commits a shell-only session with an empty removed list', async () => {
    const w = get().ws.a
    delete w.panes[1]
    w.sessions[0].panes = [2]
    await deleteSession('a', 'target', order)
    expect(call).toHaveBeenCalledWith('session:delete', 'a', 'target', [])
    expect(call).toHaveBeenCalledWith('session:end', ['shell'], [])
    expect(get().ws.a.cur).toBe('near')
    expect(get().ws.a.panes).toEqual({})
    expect(get().chats.keep).toBeDefined()
  })

  it.each([true, false])('warns about pending log cleanup without rolling back a committed deletion (save failed: %s)', async (failed) => {
    call.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ removed: ['lead'], cleanupPending: true })
    if (failed) call.mockRejectedValueOnce(new Error('disk full'))
    await deleteSession('a', 'target', order)
    expect(get().toast).toContain('pending')
    if (failed) expect(get().toast).toContain('disk full')
    expect(get().ws.a.sessions.some((s) => s.id === 'target')).toBe(false)
    expect(get().chats.lead).toBeUndefined()
    expect(call).toHaveBeenCalledWith('ws:set', 'a', get().ws.a)
  })

  it.each(['unknown', 'offline'])('keeps unconfirmed sessions when checking deletion status (%s)', async (mode) => {
    const saved = get().ws.a
    saved.panes[1].chatId = 'unconfirmed'
    set({ ws: {} })
    call.mockResolvedValueOnce(saved)
    if (mode === 'offline') call.mockRejectedValueOnce(new Error('offline'))
    else call.mockResolvedValueOnce([])
    await loadWs('a')
    expect(get().ws.a.cur).toBe('target')
    expect(get().ws.a.panes).toEqual(saved.panes)
    expect(call).toHaveBeenCalledWith('chats:get', 'unconfirmed')
  })

  it('ignores a late chat snapshot for a deleted pane without losing an unknown sibling', async () => {
    const saved = get().ws.a
    saved.panes[1].chatId = 'late'
    saved.panes[3] = { ...saved.panes[1], sid: 3, chatId: 'sibling' }
    saved.sessions[0].panes.push(3)
    set({ ws: {} })
    let finish!: () => void
    call.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ meta: { id: 'late' } }) }))
    const late = loadChat('late')
    call.mockResolvedValueOnce(saved).mockResolvedValueOnce(['late'])
    await loadWs('a')
    finish()
    await late
    expect(get().chats.late).toBeUndefined()
    expect(get().ws.a.sessions[0].panes).toEqual([2, 3])
    expect(get().ws.a.panes[3].chatId).toBe('sibling')
  })

  it.each(['ws:set', 'session:delete'])('leaves selection, chats, drafts and shells intact on %s failure', async (step) => {
    const before = get().ws.a
    if (step === 'session:delete') call.mockResolvedValueOnce(undefined)
    call.mockRejectedValueOnce(new Error('denied'))
    await deleteSession('a', 'target', order)
    expect(call.mock.lastCall?.[0]).toBe(step)
    expect(get().ws.a).toBe(before)
    expect(get().chats.lead).toBeDefined()
    expect(drafts.has('worker')).toBe(true)
    expect(get().toast).toContain('denied')
  })
})

describe('the queue', () => {
  const chat = (busy: boolean, queue?: object[]) => ({ meta: { id: 'c', projectId: 'a', queue }, entries: [], busy }) as any
  const said = () => call.mock.calls.filter(([n]) => /^chats:(queue|unqueue|send|steer)$/.test(n))
  beforeEach(() => void call.mockClear())

  it('is the backend’s: Tab sends to an idle chat, else lines up there', () => {
    set({ chats: { c: chat(false) } })
    enqueue('c', 'now', [])
    set({ chats: { c: chat(true) } })
    enqueue('c', 'after', ['p/x.png'])
    set({ chats: { c: chat(false, [{ id: 'q1', text: 'first' }]) } }) // held: idle with a message waiting
    enqueue('c', 'last', [])
    expect(said()).toEqual([['chats:send', 'c', 'now', []], ['chats:queue', 'c', 'after', ['p/x.png']], ['chats:queue', 'c', 'last', []]])
  })
  it('sends a queued message now, once: not when it went meanwhile', async () => {
    set({ chats: { c: chat(false) } })
    call.mockResolvedValueOnce(true)
    await sendQueued('c', { id: 'q1', text: 'go' })
    call.mockResolvedValueOnce(false)
    await sendQueued('c', { id: 'q2', text: 'gone' })
    expect(said()).toEqual([['chats:unqueue', 'c', 'q1'], ['chats:send', 'c', 'go', undefined], ['chats:unqueue', 'c', 'q2']])
  })
})

describe('Desk list folders', () => {
  const meta = (desk: object) => ({ id: 'c', desk }) as any
  it("lists a collection's archived chats below it, so opening one keeps the folder", () => {
    expect(inList(meta({ collection: 'k', archived: true }), 'k')).toBe(true)
    expect(inList(meta({ collection: 'k', archived: true }), 'all')).toBe(true)
    expect(inList(meta({ collection: 'k', archived: true }), 'archived')).toBe(true)
    expect(inList(meta({ collection: 'other', archived: true }), 'k')).toBe(false)
    expect(inList(meta({ collection: 'k' }), 'archived')).toBe(false)
  })
  it('opens the Desk on the collection left open, on its newest chat', async () => {
    const chat = (id: string, desk: object) => ({ meta: { id, desk }, entries: [] })
    set({ quick: ['x', 'y'], chats: { x: chat('x', {}), y: chat('y', { collection: 'k' }) } as any, quickSel: 'x', deskFolder: 'k' })
    await openQuick()
    expect(get()).toMatchObject({ view: 'quick', quickSel: 'y', deskFolder: 'k' })
  })
  it('drops a deleted Desk chat only once the backend confirms it', async () => {
    const chat = (id: string) => ({ meta: { id, desk: { archived: true } }, entries: [] })
    set({ quick: ['x', 'y'], chats: { x: chat('x'), y: chat('y') } as any, quickSel: 'x' })
    call.mockRejectedValueOnce(new Error('denied'))
    await deleteDeskChat('x')
    expect(get()).toMatchObject({ quick: ['x', 'y'], quickSel: 'x' })
    expect(get().toast).toContain('denied')
    call.mockResolvedValueOnce({ removed: ['x'] })
    await deleteDeskChat('x')
    expect(call).toHaveBeenLastCalledWith('desk:delete', 'x')
    expect(get()).toMatchObject({ quick: ['y'], quickSel: null })
    expect(get().chats.x).toBeUndefined()
  })
  it('leaves Archived for a new chat, so coming back to the Desk reopens it', async () => {
    const old = { meta: { id: 'old', desk: { archived: true } }, entries: [] }
    set({ quick: ['old'], chats: { old } as any, quickSel: 'old', deskFolder: 'archived' })
    call.mockResolvedValueOnce({ id: 'new', projectId: 'quick' })
    await newDeskChat('', { accountId: 'a', model: 'm', effort: 'low' })
    await openQuick()
    expect(get()).toMatchObject({ quickSel: 'new', deskFolder: 'all' })
  })
})

it('a message sent right after a model change goes to that model', async () => {
  set({ chats: { m: { meta: { id: 'm', projectId: 'a', model: { accountId: 'c', model: 'old', effort: 'high' } }, entries: [], busy: false } } as any })
  let landed!: () => void
  const names = () => call.mock.calls.map(([name, , x]) => (name === 'chats:model' ? (x as { model: string }).model : name)).filter((n) => ['new', 'newer', 'chats:send'].includes(n))
  call.mockClear()
  call.mockReturnValueOnce(new Promise<void>((r) => { landed = r }))
  setChatModel('a', 'm', { accountId: 'c', model: 'new', effort: 'high' })
  setChatModel('a', 'm', { accountId: 'c', model: 'newer', effort: 'high' })
  expect(get().chats.m.meta.model.model).toBe('newer') // on screen at once
  send('m', 'hi')
  await tick()
  expect(names()).toEqual(['new'])
  landed()
  await tick()
  expect(names()).toEqual(['new', 'newer', 'chats:send'])
  send('m', 'again')
  expect(names()).toHaveLength(4) // nothing to wait for
})
