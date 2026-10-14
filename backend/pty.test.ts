// Group 3: shells (pty.ts over the host rpc), language servers (lsp.ts).
// Only the far edge is faked: the shell on the other end of the sidecar's stdin/stdout, the Page.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'

// the sidecar's stdin: the real rpc.ts reads lines from this
const stdin = vi.hoisted(() => new (require('node:events').EventEmitter)())
vi.mock('node:readline', () => ({ createInterface: () => stdin }))
vi.mock('../sidecar/host', () => ({ app: { packaged: false, resources: '/nowhere' } }))

import { listen } from '../sidecar/rpc'
import { createShell, writeShell, resizeShell, killShell, killOwnedBy, bufferOf, alive, busyShells, killAll, tailOf, onConflict, shellList } from './pty'
import { SERVERS, startServer, sendToServer, stopProject, stopAllServers } from './lsp'

/* ---------- the fake Rust shell on the other end of the sidecar's stdio ---------- */

type Req = { id?: number; method: string; params: any }
let sent: Req[] = []
let auto = true // answer every request at once (pty.create gets pty-N)
let n = 0
const feed = (m: object) => stdin.emit('line', JSON.stringify(m))
const calls = (method: string) => sent.filter((r) => r.method === method)
const page = (id = 1) => ({ id, destroyed: false, send: vi.fn() }) as any

beforeAll(() => listen())
beforeEach(() => {
  sent = []
  auto = true
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => {
    const req: Req = JSON.parse(String(chunk))
    sent.push(req)
    if (auto && req.id !== undefined) feed({ id: req.id, result: req.method === 'pty.create' ? `pty-${++n}` : req.method === 'pty.busy' ? [] : null })
    return true
  }) as any)
})
afterEach(async () => {
  auto = true
  await killAll()
  vi.restoreAllMocks()
})

describe('createShell: same shell, folder and env as main', () => {
  const saved = process.env.SHELL
  afterEach(() => void (saved === undefined ? delete process.env.SHELL : (process.env.SHELL = saved)))

  it('plain shell: $SHELL -l in the project folder, env with the terminal vars, owned by the window', async () => {
    process.env.SHELL = '/bin/bash'
    const id = await createShell(page(7), 'p1', '/tmp/proj')
    const [c] = calls('pty.create')
    expect(c.params).toMatchObject({ window: 7, shell: '/bin/bash', args: ['-l'], cwd: '/tmp/proj', cmd: null })
    expect(c.params.env).toMatchObject({ TERM_PROGRAM: 'those-guys', COLORTERM: 'truecolor', TERM: 'xterm-256color' })
    expect(c.params.env.PATH).toBe(process.env.PATH)
    expect(alive(id)).toBe(true)
  })

  it('falls back to /bin/zsh when $SHELL is unset', async () => {
    delete process.env.SHELL
    await createShell(page(), 'p1', '/tmp')
    expect(calls('pty.create')[0].params.shell).toBe('/bin/zsh')
  })

  it('a command pane runs it in a login shell that stays a shell afterwards', async () => {
    process.env.SHELL = '/bin/zsh'
    await createShell(page(), 'p1', '/tmp', 'npm run dev')
    expect(calls('pty.create')[0].params).toMatchObject({ args: ['-l', '-c', 'npm run dev; exec /bin/zsh -l'], cmd: 'npm run dev' })
  })
})

describe('write / resize / kill', () => {
  it('write goes to the shell with its id and the data untouched', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    writeShell(id, 'ls -la\r\x1b[A é')
    expect(calls('pty.write')).toEqual([expect.objectContaining({ params: { id, data: 'ls -la\r\x1b[A é' } })])
  })

  it('unknown or dead ids never throw and never reach the shell', async () => {
    writeShell('pty-nope', 'x')
    resizeShell('pty-nope', 80, 24)
    killShell('pty-nope')
    await expect(bufferOf('pty-nope')).resolves.toBe('')
    expect(sent.filter((r) => r.method.startsWith('pty.') && r.method !== 'pty.killAll')).toEqual([])
  })

  it('resize: only whole numbers from 1 to 1000', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    for (const [c, r] of [[0, 24], [80, 0], [-1, 24], [80, -5], [1001, 24], [80, 1001], [80.5, 24], [NaN, 24], [Infinity, 24], ['80' as any, 24], [null as any, 24]]) resizeShell(id, c, r)
    expect(calls('pty.resize')).toEqual([])
    resizeShell(id, 1, 1)
    resizeShell(id, 1000, 1000)
    resizeShell(id, 120, 40)
    // one at a time, each after the last was answered
    await vi.waitFor(() => expect(calls('pty.resize').map((r) => r.params)).toEqual([{ id, cols: 1, rows: 1 }, { id, cols: 1000, rows: 1000 }, { id, cols: 120, rows: 40 }]))
  })

  it('a failing write is swallowed (the shell went away under us)', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    auto = false
    writeShell(id, 'x')
    feed({ id: calls('pty.write')[0].id, error: 'broken pipe' })
    await new Promise((r) => setTimeout(r, 5)) // an unhandled rejection would fail the run
  })

  it('kill: once, and the shell stops being alive at once', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    killShell(id)
    killShell(id)
    expect(alive(id)).toBe(false)
    expect(calls('pty.kill')).toHaveLength(1)
    writeShell(id, 'x')
    expect(calls('pty.write')).toEqual([])
  })

  it('consecutive writes and write-then-kill reach the shell in the order they were made', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    'echo hi\r'.split('').forEach((ch) => writeShell(id, ch))
    killShell(id)
    await vi.waitFor(() => expect(sent.filter((r) => r.method !== 'pty.create').map((r) => r.params.data ?? 'KILL').join('')).toBe('echo hi\rKILL'))
  })

  // pty.write is a request, and src-tauri/src/rpc.rs:~153 spawns every request on its own task: two writes in flight can be
  // applied in either order (keys typed as "sl", a paste scrambled, a write landing after the kill). main wrote synchronously.
  it('does not have a second write in flight before the first was acknowledged (the shell runs requests concurrently)', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    auto = false
    writeShell(id, 'a')
    writeShell(id, 'b')
    expect(calls('pty.write').map((r) => r.params.data)).toEqual(['a'])
  })
})

describe('liveness and exit', () => {
  it('reports a port conflict from Rust PTY output, including split lines', async () => {
    const id = await createShell(page(), 'p1', '/tmp', 'bun run dev')
    const conflict = vi.fn()
    onConflict(conflict)
    feed({ method: 'pty.data', params: { id, data: 'port 5173 is already ' } })
    feed({ method: 'pty.data', params: { id, data: 'in use\n' } })
    expect(conflict).toHaveBeenCalledWith(id, 5173)
    onConflict(null)
  })

  it('a shell the page made in Rust is listed with its pane command, then the command typed at its prompt', async () => {
    auto = false
    const list = async () => {
      const p = shellList()
      feed({ id: calls('pty.list').at(-1)!.id, result: [{ id: 'pty-rust', pid: 42 }] })
      return p
    }
    feed({ method: 'pty.created', params: { id: 'pty-rust', owner: 'p1', cmd: 'bun run dev' } })
    expect(await list()).toEqual([{ id: 'pty-rust', pid: 42, owner: 'p1', cmd: 'bun run dev' }])
    // the hook's sequence split across two chunks, as it can arrive
    feed({ method: 'pty.data', params: { id: 'pty-rust', data: 'prompt$ \x1b]633;E;npm run ' } })
    feed({ method: 'pty.data', params: { id: 'pty-rust', data: 'start\x07\r\n' } })
    expect((await list())[0].cmd).toBe('npm run start')
    feed({ method: 'pty.exit', params: { id: 'pty-rust' } })
    expect(await list()).toEqual([])
  })

  it('pty.exit clears the shell: not alive, no writes', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    feed({ method: 'pty.exit', params: { id } })
    expect(alive(id)).toBe(false)
    writeShell(id, 'x')
    expect(calls('pty.write')).toEqual([])
  })

  // The shell reader thread starts before pty.create returns (pty.rs:~100): a shell that dies at once sends pty.exit
  // before the answer. main deleted the shell on exit regardless of ordering.
  it('a shell that exits before create() resolved is not alive afterwards', async () => {
    auto = false
    const p = createShell(page(), 'p1', '/tmp')
    const req = calls('pty.create')[0]
    feed({ method: 'pty.exit', params: { id: 'pty-early' } }) // exit notice first…
    feed({ id: req.id, result: 'pty-early' }) // …then the answer
    const id = await p
    expect(id).toBe('pty-early')
    expect(alive(id)).toBe(false)
  })
})

describe('closing a project / session kills its shells', () => {
  it('killOwnedBy kills only that project’s shells', async () => {
    const a1 = await createShell(page(), 'A', '/tmp')
    const a2 = await createShell(page(), 'A', '/tmp')
    const b = await createShell(page(), 'B', '/tmp')
    killOwnedBy('A')
    expect([alive(a1), alive(a2), alive(b)]).toEqual([false, false, true])
    expect(calls('pty.kill').map((r) => r.params.id).sort()).toEqual([a1, a2].sort())
  })

  it('killAll waits for the hang-up to finish before it resolves (quit must not exit with shells running)', async () => {
    await createShell(page(), 'A', '/tmp')
    auto = false
    let done = false
    const p = killAll().then(() => (done = true))
    await new Promise((r) => setTimeout(r, 5))
    expect(done).toBe(false)
    feed({ id: calls('pty.killAll')[0].id, result: null })
    await p
  })
})

describe('replay buffer and tail', () => {
  it('tailOf: ANSI and CR stripped, only the last N lines', async () => {
    const id = await createShell(page(), 'p1', '/tmp')
    auto = false
    const p = tailOf(id, 2)
    feed({ id: calls('pty.buffer')[0].id, result: 'one\r\ntwo\r\n\x1b[1;32mthree\x1b[0m\r\n\x1b]0;title\x07four' })
    await expect(p).resolves.toBe('three\nfour')
  })

  it('busyShells: nothing to ask when no shell lives; otherwise the live ids; a failure means none', async () => {
    await expect(busyShells()).resolves.toEqual([])
    expect(calls('pty.busy')).toEqual([])
    const a = await createShell(page(), 'p1', '/tmp', 'npm run dev')
    auto = false
    const p = busyShells()
    expect(calls('pty.busy')[0].params).toEqual({ ids: [a] })
    feed({ id: calls('pty.busy')[0].id, result: ['npm run dev'] })
    await expect(p).resolves.toEqual(['npm run dev'])
    const q = busyShells()
    feed({ id: calls('pty.busy')[1].id, error: 'ps failed' })
    await expect(q).resolves.toEqual([])
  })
})

/* ---------- LSP ---------- */

describe('lsp relay: messages and errors keep their shapes', () => {
  const rpcPath = createRequire(import.meta.url).resolve('vscode-jsonrpc/node')
  const echo = `const j=require(${JSON.stringify(rpcPath)});const r=new j.StreamMessageReader(process.stdin),w=new j.StreamMessageWriter(process.stdout);
    r.listen(m=>{if(m.method==='exit')process.exit(3);w.write({jsonrpc:'2.0',id:m.id,result:{echo:m.method}})})`
  const waitFor = async (fn: () => boolean) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 25)) }
  let wc: ReturnType<typeof page>
  beforeEach(() => {
    wc = page()
    SERVERS.push({ id: 'fake', languages: ['fake'], command: () => [process.execPath, '-e', echo] }, { id: 'broken', languages: ['broken'], command: () => ['/nonexistent/tg-lsp'] })
  })
  afterEach(() => {
    stopAllServers()
    SERVERS.splice(SERVERS.findIndex((s) => s.id === 'fake'), 2)
  })

  it('an unknown or uninstalled server: false, nothing started', () => {
    expect(startServer(wc, 'p', tmpdir(), 'nope')).toBe(false)
    SERVERS.push({ id: 'absent', languages: [], command: () => null })
    expect(startServer(wc, 'p', tmpdir(), 'absent')).toBe(false)
    SERVERS.pop()
  })

  it('server messages reach the page as lsp:msg {key, msg}, and its exit as lsp:exit {key, code}', async () => {
    expect(startServer(wc, 'proj', tmpdir(), 'fake')).toBe(true)
    sendToServer('proj:fake', { jsonrpc: '2.0', id: 1, method: 'initialize' } as any)
    await waitFor(() => wc.send.mock.calls.length > 0)
    expect(wc.send).toHaveBeenCalledWith('lsp:msg', { key: 'proj:fake', msg: { jsonrpc: '2.0', id: 1, result: { echo: 'initialize' } } })
    sendToServer('proj:fake', { jsonrpc: '2.0', method: 'exit' } as any)
    await waitFor(() => wc.send.mock.calls.some((c: any[]) => c[0] === 'lsp:exit'))
    expect(wc.send).toHaveBeenCalledWith('lsp:exit', { key: 'proj:fake', code: 3 })
  })

  it('a binary that cannot be spawned: lsp:exit with code null and the error message', async () => {
    expect(startServer(wc, 'proj', tmpdir(), 'broken')).toBe(true)
    await waitFor(() => wc.send.mock.calls.length > 0)
    expect(wc.send).toHaveBeenCalledWith('lsp:exit', { key: 'proj:broken', code: null, error: expect.stringMatching(/ENOENT|not found|nonexistent/i) })
  })

  it('stopProject stops only that project’s servers', async () => {
    startServer(wc, 'a', tmpdir(), 'fake')
    startServer(wc, 'ab', tmpdir(), 'fake')
    stopProject('a') // prefix is `a:`, so `ab:fake` stays
    sendToServer('ab:fake', { jsonrpc: '2.0', id: 9, method: 'ping' } as any)
    await waitFor(() => wc.send.mock.calls.some((c: any[]) => c[1].key === 'ab:fake'))
    expect(wc.send).toHaveBeenCalledWith('lsp:msg', expect.objectContaining({ key: 'ab:fake' }))
  })

  it('the bundled TypeScript server (dev: from node_modules) resolves to a real binary', () => {
    const ts = SERVERS.find((s) => s.id === 'typescript')!.command()
    expect(existsSync(ts![0])).toBe(true)
  })
})
