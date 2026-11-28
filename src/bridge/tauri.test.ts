import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real bridge; only Tauri's own edge (invoke / listen / the webview's drop event) and the window global are faked.
const invoke = vi.fn()
let onEvent: (e: { payload: [string, unknown] }) => void
let listenOpts: unknown
let onDrop: (e: { payload: { type: string; paths?: string[]; position?: { x: number; y: number } } }) => void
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

describe('files dropped on the window', () => {
  // the shell's drop event is the only one there is: the page's is made from it, at the element under the pointer
  const sent: { type: string; e: any }[] = []
  const el = { dispatchEvent: (e: any) => sent.push({ type: e.type, e }) }
  const drop = async (paths: string[], infos: unknown[]) => {
    invoke.mockImplementation(async (cmd: string, a: any) => (cmd === 'tg_call' && a.name === 'files:dropped' ? infos : null))
    onDrop({ payload: { type: 'drop', paths, position: { x: 10, y: 20 } } })
    await tg().pathOf({ name: '' } as File)
  }
  beforeEach(() => {
    sent.length = 0
    vi.stubGlobal('document', { elementFromPoint: () => el, body: el })
    vi.stubGlobal('MouseEvent', class { constructor(public type: string, init: object) { Object.assign(this, init) } })
  })
  it('becomes a drop on the element under the pointer, with the files read from disk and their paths', async () => {
    await drop(['/Users/me/a/pic.png', '/Users/me/b/notes.md'], [{ size: 3, dir: false, data: new Uint8Array([1, 2, 3]) }, { size: 2, dir: false, data: new Uint8Array([4, 5]) }])
    expect(sent.map((x) => x.type)).toEqual(['drop'])
    const { dataTransfer, clientX, clientY } = sent[0].e
    expect([clientX, clientY]).toEqual([10, 20])
    expect(dataTransfer.types).toEqual(['Files'])
    const [pic, notes] = dataTransfer.files as File[]
    expect([pic.name, pic.type, pic.size]).toEqual(['pic.png', 'image/png', 3])
    expect(new Uint8Array(await notes.arrayBuffer())).toEqual(new Uint8Array([4, 5]))
    expect(await tg().pathOf(pic)).toBe('/Users/me/a/pic.png')
    expect(await tg().pathOf(notes)).toBe('/Users/me/b/notes.md')
  })
  it('a folder has no bytes, a file over 50 MB keeps its size', async () => {
    await drop(['/p/src', '/p/big.mov'], [{ size: 96, dir: true }, { size: 60 * 1024 * 1024, dir: false }])
    const [dir, big] = sent[0].e.dataTransfer.files as File[]
    await expect(dir.arrayBuffer()).rejects.toThrow()
    expect(big.size).toBe(60 * 1024 * 1024)
  })
  it('hovering becomes dragover, leaving becomes dragleave on the element last hovered', () => {
    onDrop({ payload: { type: 'over', position: { x: 1, y: 2 } } })
    onDrop({ payload: { type: 'leave' } })
    expect(sent.map((x) => x.type)).toEqual(['dragover', 'dragleave'])
    expect(sent[0].e.dataTransfer.types).toEqual(['Files'])
  })
  it("makes none when the webview's own drop came", async () => {
    winListeners.drop({ isTrusted: true, dataTransfer: { types: ['Files'] } })
    await drop(['/a/x.txt'], [{ size: 1, dir: false, data: new Uint8Array([1]) }])
    expect(sent).toEqual([])
    expect(await tg().pathOf({ name: 'x.txt' } as File)).toBe('/a/x.txt')
  })
  it("pathOf is '' for a file that isn't on disk (pasted)", async () => {
    expect(await tg().pathOf({ name: 'pasted.png' } as File)).toBe('')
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
