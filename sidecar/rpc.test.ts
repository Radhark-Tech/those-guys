import { PassThrough } from 'node:stream'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The host modules, chats.ts and workflows.ts run for real over the faked stdio below; what they lean on for storage,
// accounts, prefs and agents is faked (as chats.test.ts / workflows.test.ts do), and the home dir is a tmp dir.
const fake = vi.hoisted(() => ({ home: '', prefs: {} as Record<string, unknown> }))
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => fake.home }))
vi.mock('../backend/store', () => ({ load: (_n: string, f: unknown) => f, save: () => {}, appendLine: () => {}, appendLineAsync: async () => {}, flushAppends: async () => {}, readLines: () => [], dataDir: () => fake.home, replaceFile: () => {} }))
vi.mock('../backend/accounts', () => ({ getAccount: (id: string) => ({ id, provider: 'claude', label: 'a' }), listAccounts: () => [], localAccountId: (id: string) => id }))
vi.mock('../backend/look', () => ({ getPrefs: () => fake.prefs }))
vi.mock('../backend/log', () => ({ log: () => {}, brief: (x: unknown) => String(x) }))
vi.mock('../backend/git', () => ({ gitRemote: async () => undefined }))
vi.mock('../backend/agents/models', () => ({ resolveModel: (_a: unknown, id: string) => ({ model: id }), codexHome: () => fake.home, modelsFor: () => [] }))
const agent = vi.hoisted(() => ({ run: async (_o: any) => {} }))
vi.mock('../backend/agents/claude', () => ({ runClaude: (o: any) => agent.run(o), claudeOnce: async () => '', claudeMcp: () => ({}), claudeUsage: async () => ({}) }))
vi.mock('../backend/agents/codex', () => ({ runCodex: async () => {}, codexUsage: async () => ({}), expandCodexSkill: async () => null }))

// The real rpc.ts and the real readline; only the process's stdin/stdout (the far edge, the Rust shell) are faked.
let stdin: PassThrough
let out: any[]
const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!
let rpc: typeof import('./rpc')

const flush = () => new Promise((r) => setTimeout(r, 15))
const feed = async (...chunks: string[]) => { for (const c of chunks) { stdin.write(c); await flush() } }

beforeEach(async () => {
  stdin = new PassThrough()
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true })
  out = []
  vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(...String(s).split('\n').filter(Boolean).map((l) => JSON.parse(l))); return true }) as any)
  vi.resetModules() // rpc keeps module state (started, handlers, pending)
  rpc = await import('./rpc')
})
afterEach(() => {
  vi.restoreAllMocks()
  Object.defineProperty(process, 'stdin', realStdin)
  stdin.destroy()
})

describe('rpc: what we send', () => {
  it('host() writes one JSON line with an id and resolves with the answer of that id', async () => {
    rpc.listen()
    const p = rpc.host('dialog.open', { a: 1 })
    expect(out).toEqual([{ id: 1, method: 'dialog.open', params: { a: 1 } }])
    await feed(JSON.stringify({ id: 1, result: { ok: true } }) + '\n')
    await expect(p).resolves.toEqual({ ok: true })
  })

  it('tell() is a notification: no id', () => {
    rpc.tell('clipboard.writeText', { text: 'x' })
    expect(out).toEqual([{ method: 'clipboard.writeText', params: { text: 'x' } }])
  })

  it('an error answer rejects with its text', async () => {
    rpc.listen()
    const check = expect(rpc.host('x')).rejects.toThrow('boom')
    await feed('{"id":1,"error":"boom"}\n')
    await check
  })

  it('out-of-order replies reach the right callers', async () => {
    rpc.listen()
    const a = rpc.host('a'), b = rpc.host('b'), c = rpc.host('c')
    await feed('{"id":3,"result":"C"}\n{"id":1,"result":"A"}\n', '{"id":2,"result":"B"}\n')
    expect(await Promise.all([a, b, c])).toEqual(['A', 'B', 'C'])
  })

  it('an answer with an unknown id, or twice, is ignored', async () => {
    rpc.listen()
    const p = rpc.host('a')
    await feed('{"id":99,"result":1}\n{"id":1,"result":"first"}\n{"id":1,"result":"second"}\n')
    await expect(p).resolves.toBe('first')
  })
})

describe('rpc: framing', () => {
  it('garbage lines are dropped and the next line still works', async () => {
    const seen: number[] = []
    rpc.onNotice('n', (p) => seen.push(p.v))
    rpc.listen()
    await feed('not json\n\n{"method":"n","params":{"v":7}}\n')
    expect(seen).toEqual([7])
  })

  it('listen() is idempotent: a second call does not double the handling', async () => {
    const seen: number[] = []
    rpc.onNotice('n', (p) => seen.push(p.v))
    rpc.listen(); rpc.listen(); rpc.listen()
    await feed('{"method":"n","params":{"v":1}}\n')
    expect(seen).toEqual([1])
  })

  it('the shell closing stdin (it quit, crashed or was killed) runs every onShellGone, even after one throws', async () => {
    const ran: string[] = []
    rpc.onShellGone(() => { throw new Error('first fails') })
    rpc.onShellGone(() => void ran.push('second'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    rpc.listen()
    expect(ran).toEqual([])
    stdin.end()
    await flush()
    expect(ran).toEqual(['second'])
  })
})

describe('rpc: what the shell asks of us', () => {
  it('a request gets the handler result under the same id', async () => {
    rpc.serve('add', ({ a, b }) => a + b)
    rpc.listen()
    await feed('{"id":7,"method":"add","params":{"a":2,"b":3}}\n')
    expect(out).toEqual([{ id: 7, result: 5 }])
  })

  it('an unknown method is answered with an error, not silence', async () => {
    rpc.listen()
    await feed('{"id":3,"method":"nope","params":{}}\n')
    expect(out).toEqual([{ id: 3, error: 'no handler for nope' }])
  })

  it('a handler that throws (sync or async) answers an error and the channel keeps working', async () => {
    rpc.serve('bad', () => { throw new Error('sync fail') })
    rpc.serve('bad2', async () => { throw new Error('async fail') })
    rpc.serve('ok', () => 1)
    rpc.listen()
    await feed('{"id":1,"method":"bad"}\n{"id":2,"method":"bad2"}\n{"id":3,"method":"ok"}\n')
    expect(out).toEqual(expect.arrayContaining([{ id: 1, error: 'sync fail' }, { id: 2, error: 'async fail' }, { id: 3, result: 1 }]))
  })

  it('a handler that throws a non-Error answers its string', async () => {
    rpc.serve('s', () => { throw 'plain' })
    rpc.listen()
    await feed('{"id":1,"method":"s"}\n')
    expect(out).toEqual([{ id: 1, error: 'plain' }])
  })
})

describe('rpc: notices (no id)', () => {
  it('reach every listener of that method and never get an answer', async () => {
    const a = vi.fn(), b = vi.fn()
    rpc.onNotice('n', a); rpc.onNotice('n', b)
    rpc.listen()
    await feed('{"method":"n","params":{"x":1}}\n')
    expect(a).toHaveBeenCalledWith({ x: 1 })
    expect(b).toHaveBeenCalledWith({ x: 1 })
    expect(out).toEqual([])
  })

  it('a listener that throws does not stop the others or the channel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const after = vi.fn()
    rpc.onNotice('n', () => { throw new Error('x') })
    rpc.onNotice('n', after)
    rpc.listen()
    await feed('{"method":"n","params":1}\n{"method":"n","params":2}\n')
    expect(after.mock.calls).toEqual([[1], [2]])
  })
})

// ---- the host layer, over the same wire --------------------------------------------------------------------------------

const sent = (method: string) => out.filter((m) => m.method === method)
const notice = (method: string, params: unknown) => feed(JSON.stringify({ method, params }) + '\n')

describe('host: notifications', () => {
  it('notify() asks the shell to show it with a fresh id; clicking runs that notification\'s callback once', async () => {
    rpc.listen()
    const { notify } = await import('./host')
    const a = vi.fn(), b = vi.fn()
    notify({ title: 'A', body: 'a body' }, a)
    notify({ title: 'B' }, b)
    const [na, nb] = sent('notify.show')
    expect(na.params).toMatchObject({ title: 'A', body: 'a body' })
    expect(na.params.id).not.toBe(nb.params.id)
    await notice('notify.click', { id: nb.params.id })
    expect(b).toHaveBeenCalledTimes(1)
    expect(a).not.toHaveBeenCalled()
    await notice('notify.click', { id: nb.params.id }) // a second click on a spent id
    expect(b).toHaveBeenCalledTimes(1)
    await notice('notify.click', { id: na.params.id })
    expect(a).toHaveBeenCalledTimes(1)
  })
})

describe('host: menu', () => {
  it('a click reaches the callback of the item with that id, with the checkbox state', async () => {
    rpc.listen()
    const { menu } = await import('./host')
    const go = vi.fn(), tick = vi.fn()
    menu.set([{ label: 'File', submenu: [{ label: 'Go', click: go }, { label: 'Tick', type: 'checkbox', click: tick }] }])
    const [{ params }] = sent('menu.set')
    const [goItem, tickItem] = params.template[0].submenu
    await notice('menu.click', { id: goItem.id })
    await notice('menu.click', { id: tickItem.id, checked: true })
    expect(go).toHaveBeenCalledWith(false)
    expect(tick).toHaveBeenCalledWith(true)
  })
  it('after the menu is replaced, the old items are gone: a late click on one of them runs nothing (Electron dropped the old menu with its callbacks)', async () => {
    rpc.listen()
    const { menu } = await import('./host')
    const oldGo = vi.fn()
    menu.set([{ label: 'F', submenu: [{ label: 'Go', click: oldGo }] }])
    const oldId = sent('menu.set')[0].params.template[0].submenu[0].id
    menu.set([{ label: 'F', submenu: [{ label: 'Go', click: () => {} }] }])
    await notice('menu.click', { id: oldId })
    expect(oldGo).not.toHaveBeenCalled()
  })
  it('the tray menu keeps working after the app menu is replaced', async () => {
    rpc.listen()
    const { menu, tray } = await import('./host')
    const show = vi.fn()
    tray.set({ menu: [{ label: 'Show', click: show }] })
    menu.set([{ label: 'F', submenu: [] }])
    const id = sent('tray.menu')[0].params.template[0].id
    await notice('menu.click', { id })
    expect(show).toHaveBeenCalledTimes(1)
  })
})

describe('host: windows', () => {
  it('calls made right after new Window() are sent after window.create, in the order made', async () => {
    const { Window } = await import('./host')
    const w = new Window({ width: 400, height: 300, show: false })
    w.showAs('quick')
    w.show(); w.focus()
    expect(out.filter((m) => m.method.startsWith('window.'))).toEqual([])
    await flush()
    const names = out.filter((m) => m.method.startsWith('window.')).map((m) => (m.method === 'window.call' ? `call:${m.params.method}` : m.method))
    expect(names).toEqual(['window.create', 'call:show', 'call:focus'])
    expect(sent('window.create')[0].params).toMatchObject({ id: w.id, hash: 'quick', options: { width: 400, height: 300, show: false } })
  })
  it('Page.send reaches the shell as window.send(channel, payload) for that window, and stops once destroyed', async () => {
    const { Window } = await import('./host')
    const w = new Window()
    await flush()
    w.page.send('chat:entry', { a: 1 })
    expect(sent('window.send')).toEqual([{ method: 'window.send', params: { id: w.id, channel: 'chat:entry', payload: { a: 1 } } }])
    w.destroy()
    w.page.send('chat:entry', { a: 2 })
    expect(sent('window.send')).toHaveLength(1)
  })
  it('keeps the state the shell reports: focus, blur, moved, full screen, show/hide', async () => {
    rpc.listen()
    const { Window } = await import('./host')
    const w = new Window({ show: false })
    const seen = vi.fn(); w.on('focus', seen)
    expect(w.visible).toBe(false)
    const ev = (name: string, data?: unknown) => notice('window.event', { id: w.id, name, data })
    await ev('show'); await ev('focus')
    expect([w.visible, w.focused]).toEqual([true, true])
    expect(seen).toHaveBeenCalled()
    await ev('blur'); expect(w.focused).toBe(false)
    await ev('moved', { bounds: { x: 1, y: 2, width: 3, height: 4 } }); expect(w.bounds).toEqual({ x: 1, y: 2, width: 3, height: 4 })
    await ev('enter-full-screen'); expect(w.fullScreen).toBe(true)
    await ev('leave-full-screen'); expect(w.fullScreen).toBe(false)
    await ev('hide'); expect(w.visible).toBe(false)
  })
  it('"closed" destroys the window', async () => {
    rpc.listen()
    const { Window } = await import('./host')
    const w = new Window()
    await notice('window.event', { id: w.id, name: 'closed' })
    expect(w.destroyed).toBe(true)
    expect(Window.all()).not.toContain(w)
  })
  it('the close button asks the handler: false keeps the window, none closes it, unknown window closes', async () => {
    const { Window, closeRequested } = await import('./host')
    const keep = new Window(), plain = new Window()
    keep.onClose(() => false)
    expect([closeRequested(keep.id), closeRequested(plain.id), closeRequested(12345)]).toEqual([false, true, true])
  })
})

describe('notification click → reveal (chats.ts, workflows.ts)', () => {
  let chats: typeof import('../backend/chats')
  let host: typeof import('./host')
  let win: InstanceType<typeof import('./host').Window>
  const calls = () => sent('window.call').filter((m) => m.params.id === win.id).map((m) => m.params.method)
  const revealed = (ch: string) => sent('window.send').filter((m) => m.params.id === win.id && m.params.channel === ch).map((m) => m.params.payload)

  beforeEach(async () => {
    fake.home = mkdtempSync(join(tmpdir(), 'tg-rpc-'))
    fake.prefs = {}
    rpc.listen()
    host = await import('./host')
    chats = await import('../backend/chats')
    win = new host.Window()
    chats.attach(win.page)
    chats.setProjectResolver(() => fake.home)
    await flush()
    out.length = 0
  })

  /** An agent turn that stops to ask for a permission. */
  async function askPermission() {
    agent.run = async (o) => { o.emit({ t: 'permission', reqId: 'r1', tool: 'Bash', summary: 'ls' }); o.emit({ t: 'turn_end' }) }
    const chat = chats.createChat('proj-1', { accountId: 'a', model: 'm', effort: 'low' }, 'auto', { title: 'Fix the bug' })
    await chats.sendMessage(chat.id, 'go')
    return chat
  }

  it('a chat that needs you while the window is not focused posts a notification; clicking it brings the window up and reveals that chat', async () => {
    const chat = await askPermission()
    const [n] = sent('notify.show')
    expect(n.params.title).toContain('Fix the bug')
    expect(n.params.body).toContain('Bash')
    out.length = 0
    await notice('notify.click', { id: n.params.id })
    expect(calls()).toEqual(expect.arrayContaining(['show', 'focus']))
    expect(revealed('chat:reveal')).toEqual([{ chatId: chat.id, projectId: 'proj-1' }])
  })
  it('no notification while the window is focused and visible, or when notifications are off', async () => {
    await notice('window.event', { id: win.id, name: 'focus' })
    await askPermission()
    expect(sent('notify.show')).toEqual([])
    await notice('window.event', { id: win.id, name: 'blur' })
    fake.prefs = { notify: false }
    await askPermission()
    expect(sent('notify.show')).toEqual([])
  })
  it('clicking when the window was minimized restores it first', async () => {
    await askPermission()
    await notice('window.event', { id: win.id, name: 'minimize' })
    out.length = 0
    await notice('notify.click', { id: sent('notify.show')[0]?.params.id ?? 1 })
    const c = calls()
    expect(c.indexOf('restore')).toBeGreaterThanOrEqual(0)
    expect(c.indexOf('restore')).toBeLessThan(c.indexOf('show'))
  })

  it('a workflow that could not run posts a notification; clicking it reveals that workflow', async () => {
    mkdirSync(join(fake.home, 'those-guys', 'recipes'), { recursive: true })
    const wf = await import('../backend/workflows')
    const recipe = { id: 'nightly', name: 'Nightly', prompt: 'do it', schedule: '', on: null, model: { accountId: 'a', model: 'm', effort: 'low' }, mode: 'auto', enabled: true, projects: [join(fake.home, 'gone-folder')] }
    writeFileSync(join(fake.home, 'those-guys', 'recipes', 'nightly.md'), wf.serializeRecipe(recipe as any))
    wf.runWorkflow('nightly')
    const [n] = sent('notify.show')
    expect(n.params.title).toContain("Nightly")
    out.length = 0
    await notice('notify.click', { id: n.params.id })
    expect(revealed('workflows:reveal')).toEqual([{ workflowId: 'nightly' }])
  })
})
