import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real bridge; only Tauri's own edge (invoke / listen / the webview's drop event) and the window global are faked.
const invoke = vi.fn()
let onEvent: (e: { payload: [string, unknown] }) => void
let listenOpts: unknown
let onDrop: (e: { payload: { type: string; paths?: string[] } }) => void
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: async (_name: string, fn: typeof onEvent, opts: unknown) => { onEvent = fn; listenOpts = opts } }))
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ label: 'main-1', onDragDropEvent: async (fn: typeof onDrop) => { onDrop = fn } }) }))

const realWarn = console.warn
const realError = console.error
let winListeners: Record<string, (e: any) => void>
let originalWarn: ReturnType<typeof vi.fn>
let originalError: ReturnType<typeof vi.fn>
const tg = () => (globalThis as any).window.tg as Window['tg']

const logged = () => invoke.mock.calls.filter(([cmd, a]) => cmd === 'tg_call' && a.name === 'log:renderer').map(([, a]) => a.args as [string, string])

beforeEach(async () => {
  invoke.mockReset()
  invoke.mockImplementation(async (cmd: string) => (cmd === 'tg_boot' ? { platform: 'darwin', lang: 'pt-BR' } : null))
  winListeners = {}
  originalWarn = console.warn = vi.fn()
  originalError = console.error = vi.fn()
  vi.stubGlobal('window', { addEventListener: (n: string, fn: any) => (winListeners[n] = fn), open: undefined })
  const { installBridge } = await import('./tauri')
  await installBridge()
})
afterEach(() => {
  console.warn = realWarn
  console.error = realError
  vi.unstubAllGlobals()
})

describe('window.tg.call', () => {
  it('a failed call rejects with an Error carrying the handler text in .message (as Electron did; the page reads e.message)', async () => {
    // Tauri rejects with the bare string the Rust command returned; many callers do `e?.message ?? fallback`
    invoke.mockRejectedValueOnce('fs:read: no such file')
    const err = await (tg().call as any)('fs:read', 'p', 'x').catch((e: unknown) => e)
    expect((err as Error)?.message).toContain('fs:read: no such file')
  })
})

describe('window.tg.on', () => {
  it('hears only its own window: the default target (Any) also got what was sent the quick bar, so every chat entry came twice', () => {
    expect(listenOpts).toEqual({ target: { kind: 'WebviewWindow', label: 'main-1' } })
  })
  it('the returned function unsubscribes only that listener, and twice is harmless', () => {
    const a = vi.fn(), b = vi.fn()
    const off = tg().on(a); tg().on(b)
    off(); off()
    onEvent({ payload: ['x', 1] })
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledWith('x', 1)
  })
  it('the same function subscribed twice is two subscriptions, as with ipcRenderer.on (each .on made its own wrapper); one unsubscribe leaves the other', () => {
    const a = vi.fn()
    const off = tg().on(a); tg().on(a)
    onEvent({ payload: ['x', 1] })
    expect(a).toHaveBeenCalledTimes(2) // each .on() is its own subscription, as ipcRenderer.on was
    a.mockClear(); off()
    onEvent({ payload: ['x', 2] })
    expect(a).toHaveBeenCalledTimes(1)
  })
  it('a listener that throws does not starve the listeners after it (ipcRenderer.on listeners were independent)', () => {
    const after = vi.fn()
    tg().on(() => { throw new Error('bad listener') })
    tg().on(after)
    try { onEvent({ payload: ['x', 1] }) } catch { /* the throw itself is not what is asserted */ }
    expect(after).toHaveBeenCalledWith('x', 1)
  })
  it('a listener unsubscribing itself while handling does not skip the next one', () => {
    const next = vi.fn()
    const off = tg().on(() => off())
    tg().on(next)
    onEvent({ payload: ['x', 1] })
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('window.tg.pathOf (dropped files)', () => {
  const file = (name: string) => ({ name }) as File
  it("returns the path of a file the shell's drop event listed, matched by name", async () => {
    onDrop({ payload: { type: 'drop', paths: ['/Users/me/a/pic.png', '/Users/me/b/doc.pdf'] } })
    expect(await tg().pathOf(file('pic.png'))).toBe('/Users/me/a/pic.png')
    expect(await tg().pathOf(file('doc.pdf'))).toBe('/Users/me/b/doc.pdf')
  })
  it("returns '' for a file that isn't on disk (pasted)", async () => {
    expect(await tg().pathOf(file('pasted.png'))).toBe('')
  })
  it('hovering (enter/over/leave) does not forget the last drop', async () => {
    onDrop({ payload: { type: 'drop', paths: ['/a/pic.png'] } })
    onDrop({ payload: { type: 'over' } })
    onDrop({ payload: { type: 'leave' } })
    expect(await tg().pathOf(file('pic.png'))).toBe('/a/pic.png')
  })
  it('a new drop replaces the previous list', async () => {
    onDrop({ payload: { type: 'drop', paths: ['/a/old.png'] } })
    onDrop({ payload: { type: 'drop', paths: ['/b/new.png'] } })
    expect(await tg().pathOf(file('old.png'))).toBe('')
    expect(await tg().pathOf(file('new.png'))).toBe('/b/new.png')
  })
  it("waits for the shell's drop event when the page's drop comes first", async () => {
    winListeners.drop({})
    const path = tg().pathOf(file('notes.md'))
    onDrop({ payload: { type: 'drop', paths: ['/Users/me/notes.md'] } })
    expect(await path).toBe('/Users/me/notes.md')
  })
  it("doesn't wait when the shell's drop event came first", async () => {
    onDrop({ payload: { type: 'drop', paths: ['/Users/me/a.txt'] } })
    winListeners.drop({})
    expect(await tg().pathOf(file('a.txt'))).toBe('/Users/me/a.txt')
  })
})

describe('window.open', () => {
  it('sends http(s) links to the shell and returns null', () => {
    expect(window.open('https://example.com/x')).toBeNull()
    expect(invoke).toHaveBeenCalledWith('open_external', { url: 'https://example.com/x' })
  })
  it('no URL, no call; a refused link does not become an unhandled rejection', async () => {
    invoke.mockClear()
    window.open()
    expect(invoke).not.toHaveBeenCalled()
    invoke.mockRejectedValueOnce('só links http(s)')
    window.open('file:///etc/passwd')
    await new Promise((r) => setTimeout(r, 5)) // an unhandled rejection would fail the run
  })
})

describe('console → debug log', () => {
  it('console.warn / console.error still reach the original console and go to log:renderer with their level', () => {
    console.warn('careful', 1)
    console.error('broke', { a: 1 })
    expect(originalWarn).toHaveBeenCalledWith('careful', 1)
    expect(originalError).toHaveBeenCalledWith('broke', { a: 1 })
    expect(logged()).toEqual([['warn', 'careful 1'], ['error', 'broke {"a":1}']])
  })
  it('an Error is logged with its stack', () => {
    const e = new Error('kaput')
    console.error('ctx', e)
    expect(logged()[0][1]).toContain('ctx ')
    expect(logged()[0][1]).toContain(e.stack!)
  })
  it('a circular object does not make console.error throw, and the original console still gets it', () => {
    const o: any = { name: 'loop' }; o.self = o
    expect(() => console.error('state', o)).not.toThrow()
    expect(originalError).toHaveBeenCalledWith('state', o)
  })
  it('a log call that fails in the shell is swallowed (no unhandled rejection, no re-log loop)', async () => {
    invoke.mockRejectedValue('shell gone')
    console.error('x')
    await new Promise((r) => setTimeout(r, 5))
    expect(invoke.mock.calls.filter(([c]) => c === 'tg_call')).toHaveLength(1)
  })
  it('an uncaught error event is logged with message and file:line', () => {
    winListeners.error({ message: 'ReferenceError: x', filename: 'app.js', lineno: 12 })
    expect(logged()).toEqual([['error', 'ReferenceError: x app.js:12']])
  })
  it('an unhandled rejection is logged with its reason (Error → stack, string as is)', () => {
    const e = new Error('nope')
    winListeners.unhandledrejection({ reason: e })
    winListeners.unhandledrejection({ reason: 'plain text' })
    expect(logged()[0][1]).toBe(`unhandled rejection ${e.stack}`)
    expect(logged()[1][1]).toBe('unhandled rejection plain text')
  })
})
