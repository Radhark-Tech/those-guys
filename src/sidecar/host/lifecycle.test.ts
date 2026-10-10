// Group 2: data continuity, startup, window close / quit / cancel, dialogs, updates.
// The REAL sidecar (src/sidecar/main.ts → rpc, host/*, src/main/index.ts, store, log, look, update) runs here; only the far edges are
// faked: the shell on the other end of stdin/stdout (`startShell`), the child processes / OS, and the heavy modules of src/main that
// are not under test (chats, pty, mcp, workflows…). Everything lives in os.tmpdir(); nothing touches the user's real data folder.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => {
  /** A module whose every export is a vi.fn() unless given. */
  const mk = (over: Record<string | symbol, unknown> = {}) =>
    new Proxy(over, {
      get: (t, k) => (k in t ? t[k] : typeof k === 'symbol' || k === 'then' || k === '__esModule' ? undefined : (t[k] = vi.fn())),
      has: () => true,
    })
  const order: string[] = []
  const step = (s: string) => void order.push(s)
  const state = { busy: [] as string[], working: 0, saveOk: true, home: '' }
  return {
    mk,
    order,
    state,
    rl: null as null | { emit: (e: string, l: string) => void },
    chatsSend: vi.fn(),
    askRenderer: vi.fn(async (_w: unknown, name: string) => (step(`renderer:${name}`), name === 'app_save_all' ? state.saveOk : true)),
    run: vi.fn(async (_cmd: string, _args: string[]) => ({ stdout: '', stderr: '' })),
    spawn: vi.fn((..._a: unknown[]) => ({ unref() {} })),
    fakeDirs: new Map<string, string[]>(),
    step,
  }
})

vi.mock('node:readline', () => ({ createInterface: () => (h.rl = new (require('node:events').EventEmitter)()) }))
vi.mock('node:child_process', async (orig) => {
  const { promisify } = await import('node:util')
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: (...a: [string, string[]]) => h.run(...a) })
  return { ...(await orig<typeof import('node:child_process')>()), execFile, spawn: (...a: unknown[]) => h.spawn(...a) }
})
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>()
  return {
    ...real,
    mkdtemp: async (p: string) => (h.fakeDirs.size ? [...h.fakeDirs.keys()][0] : real.mkdtemp(p)),
    readdir: async (p: string, ...r: unknown[]) => (h.fakeDirs.has(p) ? h.fakeDirs.get(p)! : h.fakeDirs.size && p.endsWith('mnt') ? ['Those guys.app'] : (real.readdir as any)(p, ...r)),
  }
})

// the parts of src/main that are not under test; what they are asked to do is recorded in h.order
vi.mock('../../main/chats', () => h.mk({ workingCount: () => h.state.working, send: h.chatsSend, stopAll: () => h.step('chats.stopAll'), appWindow: () => null, allChats: () => [] }))
vi.mock('../../main/pty', () => h.mk({ busyShells: async () => h.state.busy, killAll: async () => h.step('pty.killAll') }))
vi.mock('../../main/mcp', () => h.mk({ askRenderer: h.askRenderer, stopMcp: () => h.step('mcp.stopMcp') }))
vi.mock('../../main/workflows', () => h.mk({ home: () => h.state.home, stopWorkflows: () => h.step('workflows.stop'), upgradeRecipes: () => {} }))
vi.mock('../../main/teams', () => h.mk({ stopTeams: () => h.step('teams.stop') }))
vi.mock('../../main/crew', () => h.mk({ stopAll: () => h.step('crew.stopAll') }))
vi.mock('../../main/meetings', () => h.mk({ current: () => null, stopAll: () => h.step('meetings.stopAll') }))
vi.mock('../../main/quick', () => h.mk({ destroy: () => h.step('quick.destroy'), contents: () => null }))
vi.mock('../../main/lsp', () => h.mk({ stopAllServers: () => h.step('lsp.stop') }))
vi.mock('../../main/sync', () => h.mk({ syncNow: async () => h.step('sync.syncNow') }))
vi.mock('../../main/accounts', () => h.mk({ listAccounts: () => [], refreshModels: async () => [] }))
for (const m of ['git', 'files', 'skills', 'history', 'ship', 'prs', 'snap', 'slack', 'gcal', 'wsl', 'agents/models', 'agents/versions']) vi.doMock(`../../main/${m}`, () => h.mk())

// ---- the fake shell (the Rust side) ----------------------------------------------------------------------------------

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: string }
type Responders = Record<string, (params: any) => unknown>

const realPlatform = process.platform
const realExecPath = process.execPath
const realConsole = { log: console.log, info: console.info, debug: console.debug }
const listenersBefore = () => (['uncaughtException', 'unhandledRejection'] as const).map((e) => [e, process.listeners(e)] as const)

interface Ctx {
  root: string
  data: string
  out: Msg[]
  sent: (method: string) => Msg[]
  request: (method: string, params?: unknown) => Promise<Msg>
  notify: (method: string, params?: unknown) => void
  ipc: (name: string, ...args: unknown[]) => Promise<any>
  ready: () => Promise<void>
}

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach((f) => f())
})

interface BootOptions {
  /** the folder under Application Support the shell says is userData (default: the Electron one) */
  userDataName?: string
  seed?: (appSupport: string) => void
  platform?: string
  env?: Record<string, string>
  responders?: Responders
  /** import src/sidecar/main.ts (the whole app); otherwise just the rpc and the host */
  full?: boolean
}

async function boot(o: BootOptions = {}): Promise<Ctx> {
  const root = mkdtempSync(join(tmpdir(), 'tg-lifecycle-'))
  const appSupport = join(root, 'Application Support')
  const data = join(appSupport, o.userDataName ?? 'those-guys')
  mkdirSync(join(root, 'home'), { recursive: true })
  o.seed?.(appSupport)
  h.state.home = join(root, 'home', 'those-guys')

  const env: Record<string, string | undefined> = {
    HOME: join(root, 'home'),
    TG_PATHS: JSON.stringify({ userData: data, logs: join(root, 'Library/Logs', o.userDataName ?? 'those-guys'), home: join(root, 'home') }),
    TG_USER_DATA: undefined,
    TG_PACKAGED: undefined,
    TG_VERSION: undefined,
    TG_LOCALE: undefined,
    ...o.env,
  }
  const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]))
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v)
  if (o.platform) Object.defineProperty(process, 'platform', { value: o.platform, configurable: true })
  const listeners = listenersBefore()
  h.order.length = 0
  Object.assign(h.state, { busy: [], working: 0, saveOk: true })
  vi.clearAllMocks()
  vi.resetModules()

  // stdout is the channel to the shell: capture what the sidecar writes, answer what it asks
  const out: Msg[] = []
  let n = 1000
  const emit = (m: Msg) => h.rl!.emit('line', JSON.stringify(m))
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const m: Msg = JSON.parse(line)
      out.push(m)
      if (m.method) h.step(`shell:${m.method}`)
      if (m.method && m.id !== undefined) {
        const f = o.responders?.[m.method]
        void Promise.resolve()
          .then(() => f?.(m.params))
          .then((result) => emit({ id: m.id, result: result ?? null }), (e) => emit({ id: m.id, error: String(e?.message ?? e) }))
      }
    }
    return true
  }) as never)

  cleanups.push(() => {
    spy.mockRestore()
    Object.assign(console, realConsole)
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
    Object.defineProperty(process, 'execPath', { value: realExecPath, configurable: true })
    for (const [k, v] of Object.entries(savedEnv)) v === undefined ? delete process.env[k] : (process.env[k] = v)
    for (const [e, before] of listeners) process.listeners(e).filter((l) => !before.includes(l)).forEach((l) => process.off(e, l))
    h.fakeDirs.clear()
    rmSync(root, { recursive: true, force: true })
  })

  const rpc = await import('../rpc')
  if (o.full) await import('../main')
  else {
    rpc.listen()
    await import('./index')
  }

  const ctx: Ctx = {
    root,
    data,
    out,
    sent: (method) => out.filter((m) => m.method === method),
    request: (method, params) => {
      const id = n++
      emit({ id, method, params })
      return vi.waitFor(() => out.find((m) => m.id === id && m.method === undefined) ?? Promise.reject(new Error(`no answer to ${method}`)), { timeout: 4000, interval: 5 })
    },
    notify: (method, params) => emit({ method, params }),
    ipc: async (name, ...args) => {
      const r = await ctx.request('ipc', { window: 1, name, args })
      if (r.error !== undefined) throw new Error(r.error)
      return r.result
    },
    ready: async () => {
      await ctx.request('app.ready')
      await vi.waitFor(() => expect(ctx.sent('window.create')).toHaveLength(1), { timeout: 4000, interval: 5 })
    },
  }
  return ctx
}

const names = JSON.parse(readFileSync('package.json', 'utf8')) as { name: string }
const rustName = /let name = "([^"]+)";/.exec(readFileSync('src-tauri/src/main.rs', 'utf8'))![1]
const dialogQueue = (answers: number[], seen: any[] = []): Responders => ({ 'dialog.message': (p) => (seen.push(p), { response: answers.shift() ?? 0 }) })
const tick = () => new Promise((r) => setTimeout(r, 20))

// ---- 1. data continuity ---------------------------------------------------------------------------------------------------

describe('data continuity: an existing user finds their data', () => {
  it('with the folder the shell sends, projects.json of the existing (Electron) data folder loads', async () => {
    const legacy = [{ id: 'abc12345', path: '/work/legacy-project', name: 'legacy-project', color: '--claude' }]
    const c = await boot({
      full: true,
      userDataName: rustName, // what src-tauri/src/main.rs paths() makes userData
      seed: (appSupport) => {
        mkdirSync(join(appSupport, names.name), { recursive: true }) // where Electron kept it
        writeFileSync(join(appSupport, names.name, 'projects.json'), JSON.stringify(legacy))
      },
    })
    await c.ready()
    expect(await c.ipc('projects:list')).toMatchObject([{ id: 'abc12345', name: 'legacy-project' }])
  })

  it('a debug.log over 5 MB is rotated to debug.old.log at launch', async () => {
    const c = await boot({ full: true })
    const logs = JSON.parse(process.env.TG_PATHS!).logs as string
    mkdirSync(logs, { recursive: true })
    writeFileSync(join(logs, 'debug.log'), Buffer.alloc(5 * 1024 * 1024 + 1, 97))
    await c.ready()
    await vi.waitFor(() => expect(existsSync(join(logs, 'debug.old.log'))).toBe(true))
    expect(statSync(join(logs, 'debug.log')).size).toBeLessThan(1024)
  })
})

describe('store: crash-safe JSON in the data folder', () => {
  it('save writes through a temp file, leaves no .tmp, creates folders; load falls back on a corrupt file', async () => {
    const c = await boot()
    const store = await import('../../main/store')
    store.save('nested/a.json', { x: 1 })
    expect(JSON.parse(readFileSync(join(c.data, 'nested/a.json'), 'utf8'))).toEqual({ x: 1 })
    expect(readdirSync(join(c.data, 'nested'))).toEqual(['a.json'])
    writeFileSync(join(c.data, 'bad.json'), '{"x":')
    expect(store.load('bad.json', 'fallback')).toBe('fallback')
    expect(store.load('missing.json', 7)).toBe(7)
  })

  it('readLines skips a torn last line left by a crash', async () => {
    const c = await boot()
    const store = await import('../../main/store')
    store.appendLine('chats/c1.jsonl', { a: 1 })
    writeFileSync(join(c.data, 'chats/c1.jsonl'), readFileSync(join(c.data, 'chats/c1.jsonl'), 'utf8') + '{"a":')
    expect(store.readLines('chats/c1.jsonl')).toEqual([{ a: 1 }])
  })
})

// ---- 2. startup ---------------------------------------------------------------------------------------------------------------

describe('startup', () => {
  it('says sidecar.ready once loaded, and makes no window until the shell says app.ready', async () => {
    const c = await boot({ full: true })
    await vi.waitFor(() => expect(c.sent('sidecar.ready')).toHaveLength(1))
    await tick()
    expect(c.sent('window.create')).toHaveLength(0)
    await c.ready()
    expect(c.sent('tray.create').length + c.sent('tray.menu').length).toBeGreaterThan(0) // the menu bar icon: the way back to a hidden window
    expect(c.sent('menu.set')).toHaveLength(1)
  })

  it('answers the page\'s boot call with the UI language, and follows the OS locale', async () => {
    const c = await boot({ full: true, env: { TG_LOCALE: 'pt-BR' } })
    await c.ready()
    expect((await c.request('boot')).result).toEqual({ lang: 'pt-BR' })
  })

  describe('files given at start reach Files', () => {
    const file = () => {
      const dir = mkdtempSync(join(tmpdir(), 'tg-open-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      writeFileSync(join(dir, 'notes.md'), '# hi')
      return { dir, file: join(dir, 'notes.md') }
    }

    it('Open With after start: the page is told, files:take hands it over once and remembers it as a loose file', async () => {
      const f = file()
      const c = await boot({ full: true })
      await c.ready()
      c.notify('app.open-file', { path: f.file })
      await vi.waitFor(() => expect(h.chatsSend).toHaveBeenCalledWith('files:open', null))
      expect(await c.ipc('files:take')).toEqual([f.file])
      expect(await c.ipc('files:take')).toEqual([])
      expect(JSON.parse(readFileSync(join(c.data, 'loose-files.json'), 'utf8'))).toEqual([f.file])
    })

    it('macOS sends them before the app is ready: they wait for the page', async () => {
      const f = file()
      const c = await boot({ full: true })
      await vi.waitFor(() => expect(c.sent('sidecar.ready')).toHaveLength(1))
      c.notify('app.open-file', { path: f.file })
      await tick()
      expect(h.chatsSend).not.toHaveBeenCalledWith('files:open', null)
      await c.ready()
      expect(await c.ipc('files:take')).toEqual([f.file])
    })

    it('a folder or a missing path is not a file to open', async () => {
      const f = file()
      const c = await boot({ full: true })
      await c.ready()
      c.notify('app.open-file', { path: f.dir })
      c.notify('app.open-file', { path: join(f.dir, 'gone.txt') })
      await tick()
      expect(await c.ipc('files:take')).toEqual([])
    })

    it('a file notice that arrives while the app logic is still loading (no listener yet) is kept, not dropped', async () => {
      // main.ts starts listening on stdin, then `await import('./host')` and `await import('../main/index')`; index.ts only
      // attaches its 'open-file' listener when it finishes loading. Electron queued open-file until the app asked for them.
      const c = await boot()
      c.notify('app.open-file', { path: '/x/early.txt' })
      await tick()
      const { app } = await import('./index')
      const heard: string[] = []
      app.on('open-file', (p: string) => heard.push(p))
      await tick()
      expect(heard).toEqual(['/x/early.txt'])
    })
  })
})

// ---- 3. window close ----------------------------------------------------------------------------------------------------------

describe('window close button', () => {
  it('macOS: the red button hides the window and keeps it (close:false); the app keeps running', async () => {
    const c = await boot({ full: true })
    await c.ready()
    expect((await c.request('window.close', { id: 1 })).result).toEqual({ close: false })
    await vi.waitFor(() => expect(c.sent('window.call').filter((m) => m.params.method === 'hide')).toHaveLength(1))
    expect(c.sent('window.call').some((m) => m.params.method === 'destroy')).toBe(false)
    expect(c.sent('app.requestQuit')).toHaveLength(0)
  })

  it('macOS full screen: leaves full screen first and hides only once it has left', async () => {
    const c = await boot({ full: true })
    await c.ready()
    c.notify('window.event', { id: 1, name: 'enter-full-screen' })
    await tick()
    expect((await c.request('window.close', { id: 1 })).result).toEqual({ close: false })
    await vi.waitFor(() => expect(c.sent('window.call').some((m) => m.params.method === 'setFullScreen' && m.params.args[0] === false)).toBe(true))
    expect(c.sent('window.call').some((m) => m.params.method === 'hide')).toBe(false)
    c.notify('window.event', { id: 1, name: 'leave-full-screen' })
    await vi.waitFor(() => expect(c.sent('window.call').some((m) => m.params.method === 'hide')).toBe(true))
  })

  it('once quitting is under way the window closes for real', async () => {
    const c = await boot({ full: true })
    await c.ready()
    expect((await c.request('app.quit')).result).toEqual({ cancel: false }) // nothing busy: quits at once
    expect((await c.request('window.close', { id: 1 })).result).toEqual({ close: true })
  })
})

// ---- 4. quit / cancel / save-and-quit -----------------------------------------------------------------------------------------

describe('quit (⌘Q, the menu, the tray, an update)', () => {
  const stops = ['workflows.stop', 'teams.stop', 'crew.stopAll', 'meetings.stopAll', 'quick.destroy', 'chats.stopAll', 'lsp.stop', 'mcp.stopMcp', 'pty.killAll']

  /** what happened since the quit was asked (the start-up has its own syncs) */
  const afterQuit = () => h.order.slice(h.order.lastIndexOf('--')).filter((s) => s !== '--' && !s.startsWith('shell:'))

  it('nothing running: quits with no dialog, flushing the layout and stopping everything', async () => {
    const dialogs: any[] = []
    const c = await boot({ full: true, responders: dialogQueue([], dialogs) })
    await c.ready()
    h.step('--')
    expect((await c.request('app.quit')).result).toEqual({ cancel: false })
    expect(dialogs).toHaveLength(0)
    expect(afterQuit()).toEqual(['renderer:app_flush', 'sync.syncNow', ...stops])
  })

  describe('cancel', () => {
    it('busy shells: the dialog lists them; Cancel (the last button) keeps the window and stops nothing', async () => {
      const dialogs: any[] = []
      const c = await boot({ full: true, responders: dialogQueue([1], dialogs) })
      await c.ready()
      h.state.busy = ['npm run dev (my-app)']
      h.state.working = 2
      expect((await c.request('app.quit')).result).toEqual({ cancel: true })
      expect(dialogs).toHaveLength(1)
      expect(dialogs[0]).toMatchObject({ options: { type: 'warning', message: 'Quit those guys?', buttons: ['Stop everything and quit', 'Cancel'], cancelId: 1 } })
      expect(dialogs[0].options.detail).toContain('npm run dev (my-app)')
      expect(dialogs[0].options.detail).toContain('2 agents still working')
      expect(h.order.filter((s) => stops.includes(s) || s.startsWith('renderer:'))).toEqual([])
      // the window still hides rather than closes, i.e. nothing was marked as quitting
      expect((await c.request('window.close', { id: 1 })).result).toEqual({ close: false })
    })

    it('unsaved files survive a cancel: nothing is saved or discarded and the next quit lists them again', async () => {
      const dialogs: any[] = []
      const c = await boot({ full: true, responders: dialogQueue([2, 2], dialogs) })
      await c.ready()
      await c.ipc('code:dirty', ['/p/a.ts', '/p/b.ts'])
      expect((await c.request('app.quit')).result).toEqual({ cancel: true })
      expect(dialogs[0].options.buttons).toEqual(['Save and quit', 'Discard and quit', 'Cancel'])
      expect(h.askRenderer).not.toHaveBeenCalled()
      expect((await c.request('app.quit')).result).toEqual({ cancel: true })
      expect(dialogs).toHaveLength(2)
      expect(dialogs[1].options.detail).toMatch(/a\.ts[\s\S]*b\.ts/)
      expect(h.order.some((s) => stops.includes(s))).toBe(false)
    })
  })

  describe('save and quit', () => {
    it('saves every file through the page BEFORE anything is stopped or the answer lets the shell quit', async () => {
      const c = await boot({ full: true, responders: dialogQueue([0]) })
      await c.ready()
      await c.ipc('code:dirty', ['/p/a.ts'])
      h.step('--')
      expect((await c.request('app.quit')).result).toEqual({ cancel: false })
      const order = afterQuit()
      expect(order.slice(0, 3)).toEqual(['renderer:app_save_all', 'renderer:app_flush', 'sync.syncNow'])
      expect(order.indexOf('renderer:app_save_all')).toBeLessThan(order.indexOf('pty.killAll'))
      expect(h.askRenderer.mock.calls[0][0]).toMatchObject({ id: 1 }) // asked of the app's window
      expect(c.sent('window.call').some((m) => m.params.method === 'destroy')).toBe(false)
    })

    it('a file that cannot be saved: error dialog, nothing closed, the quit is cancelled', async () => {
      const dialogs: any[] = []
      const c = await boot({ full: true, responders: dialogQueue([0, 0], dialogs) })
      await c.ready()
      h.state.saveOk = false
      await c.ipc('code:dirty', ['/p/a.ts'])
      expect((await c.request('app.quit')).result).toEqual({ cancel: true })
      expect(dialogs[1].options).toMatchObject({ type: 'error', message: 'Some files could not be saved' })
      expect(h.order.some((s) => stops.includes(s))).toBe(false)
    })

    it('"Discard and quit" quits without saving', async () => {
      const c = await boot({ full: true, responders: dialogQueue([1]) })
      await c.ready()
      await c.ipc('code:dirty', ['/p/a.ts'])
      expect((await c.request('app.quit')).result).toEqual({ cancel: false })
      expect(h.order).not.toContain('renderer:app_save_all')
      expect(h.order).toContain('pty.killAll')
    })
  })

  describe('repeated quit', () => {
    it('a second ⌘Q while the dialog is open opens no second dialog and is answered "cancel"', async () => {
      let release!: (v: unknown) => void
      const dialogs: any[] = []
      const c = await boot({ full: true, responders: { 'dialog.message': (p) => (dialogs.push(p), new Promise((r) => (release = r))) } })
      await c.ready()
      h.state.busy = ['vite']
      const first = c.request('app.quit')
      await vi.waitFor(() => expect(dialogs).toHaveLength(1))
      expect((await c.request('app.quit')).result).toEqual({ cancel: true })
      expect(dialogs).toHaveLength(1)
      release({ response: 0 })
      expect((await first).result).toEqual({ cancel: false })
    })

    it('after the quit is accepted, further quits go through without asking or stopping twice', async () => {
      const dialogs: any[] = []
      const c = await boot({ full: true, responders: dialogQueue([0], dialogs) })
      await c.ready()
      h.state.busy = ['vite']
      expect((await c.request('app.quit')).result).toEqual({ cancel: false })
      expect((await c.request('app.quit')).result).toEqual({ cancel: false })
      expect(dialogs).toHaveLength(1)
      expect(h.order.filter((s) => s === 'pty.killAll')).toHaveLength(1)
    })
  })

  it('if the quit dialog itself fails, the quit is not answered with an error (the shell quits on any error)', async () => {
    // rpc.rs/main.rs request_quit: `Ok(cancel) => stay, _ => quit(&app, 0)`. Electron's showMessageBoxSync could not fail; here a failed
    // dialog (shell error, closed channel) rejects the handler → {error} → the app exits over unsaved files without asking.
    const c = await boot({ full: true, responders: { 'dialog.message': () => Promise.reject(new Error('dialog failed')) } })
    await c.ready()
    await c.ipc('code:dirty', ['/p/a.ts'])
    expect((await c.request('app.quit')).result).toEqual({ cancel: true })
  })
})

// ---- 5. dialogs ----------------------------------------------------------------------------------------------------------------

describe('dialogs', () => {
  it('folder pick: cancel gives null (open project and pick-dir), a pick gives the first path', async () => {
    const asked: any[] = []
    let reply: any = { canceled: true, filePaths: [] }
    const c = await boot({ full: true, responders: { 'dialog.open': (p) => (asked.push(p), reply) } })
    await c.ready()
    expect(await c.ipc('projects:open')).toBeNull()
    expect(await c.ipc('projects:pickDir', '/start')).toBeNull()
    expect(asked[0].options).toMatchObject({ properties: ['openDirectory', 'createDirectory'], message: 'Open a project folder' })
    expect(asked[1].options).toMatchObject({ defaultPath: '/start', message: 'Where should the project live?' })
    expect(await c.ipc('projects:list')).toEqual([]) // a cancel opened nothing
    reply = { canceled: false, filePaths: ['/Users/x/code/app', '/ignored'] }
    expect(await c.ipc('projects:pickDir', '/start')).toBe('/Users/x/code/app')
  })

  it('folder pick: a picked folder opens as a project and the start folder is remembered', async () => {
    const c = await boot({ full: true, responders: { 'dialog.open': () => ({ canceled: false, filePaths: ['/Users/x/code/app'] }) } })
    await c.ready()
    expect(await c.ipc('projects:open')).toMatchObject({ path: '/Users/x/code/app', name: 'app' })
    expect(JSON.parse(readFileSync(join(c.data, 'last-open-dir.json'), 'utf8'))).toBe('/Users/x/code')
  })

  it('message box: sends what Electron\'s showMessageBox got and returns the index of the pressed button', async () => {
    const seen: any[] = []
    await boot({ responders: dialogQueue([2, 1, 0], seen) })
    const { dialog } = await import('./index')
    expect(await dialog.ask({ kind: 'warning', title: 'T', detail: 'D', buttons: ['A', 'B', 'C'], cancel: 2 })).toBe(2)
    expect(seen[0].options).toEqual({ type: 'warning', message: 'T', detail: 'D', buttons: ['A', 'B', 'C'], cancelId: 2 })
    // defaults: one OK button; the cancel id is the last button
    expect(await dialog.ask({ title: 'X', buttons: ['Yes', 'No'] })).toBe(1)
    expect(seen[1].options).toMatchObject({ type: 'info', detail: '', cancelId: 1 })
    expect(await dialog.ask({ title: 'X' })).toBe(0)
    expect(seen[2].options).toMatchObject({ buttons: ['OK'], cancelId: 0 })
  })
})

// ---- 6. updates --------------------------------------------------------------------------------------------------------------

describe('updates', () => {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x64'
  const APP = '/Applications/Those guys.app'
  const gh = (assets: string) => async (cmd: string, args: string[]) => {
    if (cmd === 'gh' && args[0] === 'api') return { stdout: `v9.9.9\thttps://github.com/r/releases/v9.9.9\t${assets}\n`, stderr: '' }
    return { stdout: '', stderr: '' }
  }
  const bootUpdate = async (o: { answers: number[]; seen?: any[]; assets?: string }) => {
    const opened: string[] = []
    const dir = mkdtempSync(join(tmpdir(), 'tg-update-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    h.fakeDirs.set(dir, [`Those guys_9.9.9_${arch}.dmg`])
    h.fakeDirs.set(join(dir, 'mnt'), ['Those guys.app'])
    h.run.mockImplementation(gh(o.assets ?? `Those guys_9.9.9_${arch}.dmg`))
    const c = await boot({
      env: { TG_PACKAGED: '1', TG_VERSION: '0.1.0' },
      responders: { ...dialogQueue(o.answers, o.seen), 'shell.openExternal': (p) => void opened.push(p.url) },
    })
    h.run.mockImplementation(gh(o.assets ?? `Those guys_9.9.9_${arch}.dmg`))
    Object.defineProperty(process, 'execPath', { value: `${APP}/Contents/MacOS/those-guys-sidecar`, configurable: true })
    const update = await import('../../main/update')
    return { c, update, opened, dir }
  }

  it('an unpackaged run never checks', async () => {
    await boot({ env: { TG_VERSION: '0.1.0' } })
    const { checkForUpdate } = await import('../../main/update')
    await checkForUpdate()
    expect(h.run).not.toHaveBeenCalled()
  })

  it('offers the newer release with Install / Later / Open on GitHub; Later does nothing, Open goes to the release page', async () => {
    const seen: any[] = []
    const { c, update } = await bootUpdate({ answers: [1], seen })
    await update.checkForUpdate()
    expect(seen[0].options).toMatchObject({ message: 'Those guys 9.9.9 is available', buttons: ['Install and restart', 'Later', 'Open on GitHub'], cancelId: 1 })
    expect(h.run.mock.calls.some(([cmd]) => cmd === 'hdiutil')).toBe(false)
    expect(h.spawn).not.toHaveBeenCalled()
    expect(c.sent('app.requestQuit')).toHaveLength(0)
    // the same release is offered once per run
    await update.checkForUpdate()
    expect(seen).toHaveLength(1)
  })

  it('"Open on GitHub" opens the release page and installs nothing', async () => {
    const { update, opened } = await bootUpdate({ answers: [2] })
    await update.checkForUpdate()
    expect(opened).toEqual(['https://github.com/r/releases/v9.9.9'])
    expect(h.spawn).not.toHaveBeenCalled()
  })

  it('no installer for this platform in the release = no offer', async () => {
    const seen: any[] = []
    const { update } = await bootUpdate({ answers: [0], seen, assets: 'Those guys_9.9.9_x64-setup.exe/notes.txt' })
    await update.checkForUpdate()
    expect(seen).toHaveLength(0)
  })

  it('Install: downloads, stages the app, starts the swap script, THEN only asks to quit (the quit dialog can still cancel)', async () => {
    const { c, update } = await bootUpdate({ answers: [0] })
    await update.checkForUpdate()
    await vi.waitFor(() => expect(c.sent('app.requestQuit')).toHaveLength(1))
    const cmds = h.run.mock.calls.map(([cmd]) => cmd)
    expect(cmds).toEqual(['gh', 'gh', 'hdiutil', 'ditto', 'hdiutil'])
    expect(h.run.mock.calls[1][1]).toEqual(expect.arrayContaining(['release', 'download', 'v9.9.9', '-p', `*_${arch}.dmg`]))
    expect(h.spawn).toHaveBeenCalledTimes(1)
    const [sh, args, opts] = h.spawn.mock.calls[0] as [string, string[], any]
    expect(sh).toBe('/bin/sh')
    expect(opts).toMatchObject({ detached: true, stdio: 'ignore' })
    expect(args[0]).toBe('-c')
    expect(args[3]).toBe(APP) // the running bundle, three levels above the executable
    expect(args[1]).toMatch(/mv "\$1" "\$2\.old"[\s\S]*open "\$1"/)
    expect(c.sent('app.exit')).toHaveLength(0) // never a forced exit: a cancelled quit keeps the app
  })

  it('the swap script waits for the app itself (the shell that owns the window) to exit, not just the sidecar', async () => {
    // main: `kill -0 ${process.pid}` with process.pid = the app. Now process.pid is the bun sidecar (a child of the shell, killed by the
    // shell during RunEvent::Exit): the bundle is swapped and reopened while the old shell is still tearing down, and if the sidecar
    // dies on its own (crash) the app is replaced under a running shell without any quit.
    const { c, update } = await bootUpdate({ answers: [0] })
    await update.checkForUpdate()
    await vi.waitFor(() => expect(c.sent('app.requestQuit')).toHaveLength(1))
    const script = (h.spawn.mock.calls[0][1] as string[])[1]
    expect(script).toContain(`kill -0 ${process.ppid}`)
    expect(script).not.toContain(`kill -0 ${process.pid}`)
  })

  it('a failed download offers Update failed (Open on GitHub / OK) and does not quit', async () => {
    const seen: any[] = []
    const { c, update, opened } = await bootUpdate({ answers: [0, 0], seen })
    h.run.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'gh' && args[0] === 'release') throw new Error('gh: not logged in')
      return gh(`Those guys_9.9.9_${arch}.dmg`)(cmd, args)
    })
    await update.checkForUpdate()
    await vi.waitFor(() => expect(opened).toHaveLength(1))
    expect(seen[1].options).toMatchObject({ type: 'error', message: 'Update failed', detail: 'gh: not logged in', buttons: ['Open on GitHub', 'OK'] })
    expect(c.sent('app.requestQuit')).toHaveLength(0)
    expect(h.spawn).not.toHaveBeenCalled()
  })
})
