// The whole path of a call, end to end, with only the far edges faked (Tauri's `invoke`/`listen`, the sidecar's stdin/stdout):
//   page `window.tg.call` → (Tauri serializes the args to JSON) → Rust `tg_call` → JSON line on the sidecar's stdin → rpc.ts →
//   host/ipc.ts → the `handle` wrapper and handler lines of src/main/index.ts → JSON line on stdout → Rust → the page's promise.
// Events go the other way: Page.send → `window.send` line → Rust → `tg:event` → the bridge's listeners.
// The handler lines, the `handle` wrapper and the tg-asset route are cut out of src/main/index.ts itself (it can't be imported:
// it starts the whole app), so what runs here is the code that ships. Everything touches only os.tmpdir().
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => ({
  stdin: null as unknown as import('node:events').EventEmitter,
  invoke: vi.fn(),
  listen: vi.fn(),
  tmp: '',
}))
await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  h.stdin = new EventEmitter()
  h.tmp = mkdtempSync(join(tmpdir(), 'tg-transport-'))
  // where the app keeps its data: never the user's own
  process.env.TG_PATHS = JSON.stringify({ userData: join(h.tmp, 'userData'), home: join(h.tmp, 'home') })
})

vi.mock('node:readline', () => ({ createInterface: () => h.stdin }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: h.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: h.listen }))
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))
// meetings live in ~/those-guys/meetings: that is the user's own folder, so `home` points into the temp dir
vi.mock('../main/workflows', async (orig) => ({ ...(await orig<typeof import('../main/workflows')>()), home: () => join(h.tmp, 'home', 'those-guys') }))

import { listen as listenStdin } from './rpc'
import { Window, ipc, assets, asset } from './host'
import { installBridge } from '../renderer/src/bridge/tauri'
import { ARGS, badArgs } from '../shared/ipc'
import { viaProvider, pRead, pWrite } from '../main/files'
import * as chats from '../main/chats'
import * as look from '../main/look'
import * as meetings from '../main/meetings'

/* ---------- the wire ---------- */

type Call = (name: string, ...args: unknown[]) => Promise<any>
let call: Call
let win: Window
let rid = 0
const waiting = new Map<number, { ok: (v: unknown) => void; no: (e: string) => void }>()
let pageListener: ((e: { payload: [string, unknown] }) => void) | undefined
const heard: [string, unknown][] = []
let writes: ReturnType<typeof vi.spyOn>

/** What Rust does with a request for the sidecar: a JSON line out, and the line that answers it back in. */
function toSidecar(method: string, params: unknown) {
  const id = ++rid
  return new Promise((ok, no) => {
    waiting.set(id, { ok, no })
    h.stdin.emit('line', JSON.stringify({ id, method, params }))
  })
}
/** What Rust does with a line the sidecar printed. */
function fromSidecar(line: string) {
  const m = JSON.parse(line)
  if (m.id !== undefined && m.method === undefined) {
    const w = waiting.get(m.id)
    waiting.delete(m.id)
    if (m.error !== undefined) w?.no(m.error) // Err(String): the page's promise rejects with that string
    else w?.ok(JSON.parse(JSON.stringify(m.result ?? null)))
  } else if (m.method === 'window.send') {
    // emit("tg:event", [channel, payload]), payload missing = null
    pageListener?.({ payload: JSON.parse(JSON.stringify([m.params.channel, m.params.payload ?? null])) })
  }
}

/* ---------- the shipped code, cut out of src/main/index.ts ---------- */

const indexSrc = readFileSync(join(import.meta.dirname, '../main/index.ts'), 'utf8')
// the tests run on bun (`bun --bun x vitest`), whose transpiler strips the types
const transpiler = new (globalThis as any).Bun.Transpiler({ loader: 'ts' })
const js = (code: string): string => transpiler.transformSync(code)
const slice = (from: string, to: string) => {
  const a = indexSrc.indexOf(from)
  const b = indexSrc.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`index.ts changed shape: ${from}`)
  return indexSrc.slice(a, b)
}
const registration = (name: string) => {
  const line = indexSrc.split('\n').find((l) => l.trimStart().startsWith(`handle('${name}',`))
  if (!line) throw new Error(`index.ts does not register ${name}`)
  return line
}

let tmpProject: string
const deps: Record<string, unknown> = {}
/** The `handle` wrapper of index.ts (argument check, window check, error log), registering on the real ipc. */
const makeHandle = () =>
  new Function('ipc', 'QUIET', 'PRIVATE', 'log', 'brief', 'mainWin', 'quick', 'badArgs', 'ARGS', `${js(slice('type Result<K', '// Per-keystroke'))}\nreturn handle`)(
    ipc, new Set(), new Set(), () => {}, String, { page: win.page }, { contents: () => null }, badArgs, ARGS,
  ) as (name: string, fn: (e: unknown, ...a: any[]) => unknown) => void
function register(...names: string[]) {
  const handle = makeHandle()
  for (const n of names) new Function('handle', ...Object.keys(deps), js(registration(n)))(handle, ...Object.values(deps))
}

beforeAll(async () => {
  tmpProject = realpathSync(mkdtempSync(join(h.tmp, 'project-')))
  mkdirSync(join(h.tmp, 'userData'), { recursive: true })
  chats.setProjectResolver(() => tmpProject)
  Object.assign(deps, { viaProvider, pRead, pWrite, roots: () => [tmpProject], chats })
  writes = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    for (const line of String(chunk).split('\n')) if (line.trim()) fromSidecar(line)
    return true
  }) as never)
  h.listen.mockImplementation(async (_ev: string, cb: typeof pageListener) => void (pageListener = cb))
  h.invoke.mockImplementation(async (cmd: string, payload: any) => {
    if (cmd === 'tg_boot') return { platform: 'darwin', lang: 'en' }
    if (cmd === 'tg_call') {
      // Tauri sends the args as a JSON body; Rust reads them as `name: String, args: Vec<Value>`
      const { name, args } = JSON.parse(JSON.stringify(payload))
      return toSidecar('ipc', { window: win.id, name, args })
    }
    return null
  })
  vi.stubGlobal('window', { addEventListener: () => {}, open: () => null })
  const { warn, error } = console
  await installBridge()
  Object.assign(console, { warn, error }) // the bridge wraps them to reach the debug log
  call = (window as any).tg.call
  ;(window as any).tg.on((channel: string, payload: unknown) => heard.push([channel, payload]))
  win = new Window()
  listenStdin()
  register('fsp:read', 'fsp:write', 'chats:file')
})
afterAll(() => {
  writes.mockRestore()
  vi.unstubAllGlobals()
  rmSync(h.tmp, { recursive: true, force: true })
})

/** A byte string that breaks every careless encoding: all 256 values, in a few orders, and a run of NULs. */
const SAMPLE = new Uint8Array([...Array(256).keys(), ...Array(256).keys()].reverse().concat(Array(64).fill(0), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
const PNG = SAMPLE.slice(-8)

describe('bytes the page sends', () => {
  it('chats:file stores exactly the dropped bytes under its own name', async () => {
    const rel: string = await call('chats:file', 'pid', 'report.pdf', SAMPLE)
    expect(rel).toMatch(/^\.those-guys\/pastes\/[0-9a-f]{8}\/report\.pdf$/)
    expect(new Uint8Array(readFileSync(join(tmpProject, rel)))).toEqual(SAMPLE)
  })
})

describe('arguments and results', () => {
  it('an explicit undefined argument reaches the handler as undefined (JSON sent null)', async () => {
    const seen: unknown[][] = []
    const handle = makeHandle()
    handle('pty:create', (_e: unknown, ...a: unknown[]) => (seen.push(a), 'pty-1'))
    expect(await call('pty:create', 'p1', undefined)).toBe('pty-1')
    expect(await call('pty:create', 'p1')).toBe('pty-1')
    expect(seen).toEqual([['p1', undefined], ['p1']])
  })

  it('a null inside an object argument stays null (only the top level is mapped)', async () => {
    const seen: unknown[] = []
    const handle = makeHandle()
    handle('ws:set', (_e: unknown, id: string, data: object) => void seen.push(id, data))
    await call('ws:set', 'p', { a: null, b: [null, 1], c: undefined })
    expect(seen[1]).toEqual({ a: null, b: [null, 1] })
  })

  it('falsy results survive: false, 0, empty string, null', async () => {
    const handle = makeHandle()
    let next: unknown
    handle('pty:alive', () => next)
    for (const v of [false, 0, '', null]) {
      next = v
      expect(await call('pty:alive', 'x')).toBe(v)
    }
  })
})

describe('the bytes codec through the wire', () => {
  const random = (n: number) => {
    const out = new Uint8Array(n)
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)))
    return out
  }
  /** `ws:set`'s handler answers with what it was given, so what comes back is what the sidecar decoded and the page decoded again. */
  const echo = () => makeHandle()('ws:set', (_e, _id: string, data: unknown) => data)

  it('3 MB of random bytes go to the sidecar and come back byte-identical', async () => {
    const big = random(3 * 1024 * 1024)
    const file = join(tmpProject, 'big.bin')
    expect(await call('fsp:write', file, big)).toMatchObject({ ok: true })
    expect(readFileSync(file).equals(big)).toBe(true)
    const r = await call('fsp:read', file)
    expect(r.value).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(r.value).equals(big)).toBe(true)
    echo()
    const back = await call('ws:set', 'p', { data: big })
    expect(back.data).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(back.data).equals(big)).toBe(true)
  })

  it('bytes nested in arrays and objects of an event payload arrive as Uint8Arrays', async () => {
    heard.length = 0
    const a = random(1000)
    const b = random(70000) // past the encoder's 32 KB chunk
    win.page.send('nested', { list: [{ img: a }, [b, 'text', 3]], deep: { x: { y: Buffer.from(a) } } })
    const p = heard[0][1] as any
    expect(p.list[0].img).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(p.list[0].img).equals(a)).toBe(true)
    expect(p.list[1][0]).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(p.list[1][0]).equals(b)).toBe(true)
    expect(p.list[1].slice(1)).toEqual(['text', 3])
    expect(p.deep.x.y).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(p.deep.x.y).equals(a)).toBe(true)
  })

  it('a subarray with a non-zero byteOffset sends only its own bytes', async () => {
    const whole = random(4096)
    const part = whole.subarray(1000, 1500)
    echo()
    const back = await call('ws:set', 'p', { part })
    expect(Buffer.from(back.part).equals(whole.slice(1000, 1500))).toBe(true)
  })

  it('an empty Uint8Array stays an empty Uint8Array both ways', async () => {
    echo()
    const back = await call('ws:set', 'p', { none: new Uint8Array() })
    expect(back.none).toBeInstanceOf(Uint8Array)
    expect(back.none.length).toBe(0)
  })

  it('a plain object that has other keys next to $bytes is left alone', async () => {
    const mixed = { a: { $bytes: 'AAEC', note: 'x' }, list: [{ $bytes: 42 }, { $bytes: 'AAEC' }] }
    echo()
    const back = await call('ws:set', 'p', { mixed })
    expect(back.mixed.a).toEqual({ $bytes: 'AAEC', note: 'x' })
    expect(back.mixed.list[0]).toEqual({ $bytes: 42 }) // not a string: not bytes
    expect(back.mixed.list[1]).toBeInstanceOf(Uint8Array) // the exact shape is bytes
    expect(Array.from(back.mixed.list[1])).toEqual([0, 1, 2])
  })
})

describe('errors', () => {
  it('a call nobody handles is rejected with its name', async () => {
    await expect(call('nope:nothing')).rejects.toThrow(/no handler for nope:nothing/)
  })

  it('fsp:read of a missing file answers a FileNotFound value (not a rejection), message intact', async () => {
    const r = await call('fsp:read', join(tmpProject, 'missing.txt'))
    expect(r).toMatchObject({ ok: false, code: 'FileNotFound' })
    expect(r.message).toMatch(/missing\.txt/)
  })

  it('fsp:read outside the open projects is refused as a value', async () => {
    const outside = join(h.tmp, 'outside.txt')
    writeFileSync(outside, 'secret')
    const r = await call('fsp:read', outside)
    expect(r.ok).toBe(false)
  })

  it('arguments of the wrong kind are rejected with which one', async () => {
    await expect(call('fsp:write', join(tmpProject, 'x'), 'not bytes')).rejects.toThrow(/fsp:write: argument 2 should be u8/)
  })
})

describe('tg-asset route', () => {
  let serve: (u: URL) => Response | Promise<Response>
  let paste: string
  const get = (url: string) => asset(url)

  beforeAll(async () => {
    const capture = { serve: (fn: typeof serve) => void (serve = fn) }
    new Function('assets', 'look', 'chats', 'meetings', 'pathToFileURL', js(slice('assets.serve(', '\n  projects = load')))(capture, look, chats, meetings, pathToFileURL)
    assets.serve((u) => serve(u))
    // a paste, an out file, a look file, a meeting snapshot, and a secret none of them may reach
    const name = chats.saveImage('pid', PNG, 'png')
    paste = name
    mkdirSync(join(tmpProject, '.those-guys', 'out', 'sub'), { recursive: true })
    writeFileSync(join(tmpProject, '.those-guys', 'out', 'chart.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(join(tmpProject, '.those-guys', 'out', 'sub', 'a.png'), PNG)
    mkdirSync(join(h.tmp, 'userData', 'vscode-look'), { recursive: true })
    writeFileSync(join(h.tmp, 'userData', 'vscode-look', 'icon.png'), PNG)
    writeFileSync(join(h.tmp, 'userData', 'secret.png'), 'SECRET')
    writeFileSync(join(h.tmp, 'secret.png'), 'SECRET')
    const meet = join(h.tmp, 'home', 'those-guys', 'meetings', '2026-01-01-1000-x')
    mkdirSync(join(meet, 'snapshots'), { recursive: true })
    writeFileSync(join(meet, 'meeting.json'), '{}')
    writeFileSync(join(meet, 'snapshots', '10-00-00.jpg'), 'JPEG')
    writeFileSync(join(meet, 'notes.md'), 'SECRET')
  })

  const body = (r: { body: string }) => Buffer.from(r.body, 'base64')

  it('serves a pasted image with its bytes and image/png', async () => {
    const r = await get(`tg-asset://img/${paste}`)
    expect(r.status).toBe(200)
    expect(r.type).toBe('image/png')
    expect(new Uint8Array(body(r))).toEqual(PNG)
  })

  it('serves agent output from a nested folder', async () => {
    expect(await get('tg-asset://out/pid/sub/a.png')).toMatchObject({ status: 200, type: 'image/png' })
  })

  it('serves an imported look file and a meeting snapshot', async () => {
    expect(await get('tg-asset://look/icon.png')).toMatchObject({ status: 200, type: 'image/png' })
    const snap = await get('tg-asset://meet/2026-01-01-1000-x/10-00-00.jpg')
    expect(snap).toMatchObject({ status: 200, type: 'image/jpeg' })
    expect(body(snap).toString()).toBe('JPEG')
  })

  it('a percent-encoded space in a file name is decoded', async () => {
    writeFileSync(join(tmpProject, '.those-guys', 'out', 'my chart.svg'), '<svg/>')
    expect(await get('tg-asset://out/pid/my%20chart.svg')).toMatchObject({ status: 200 })
  })

  it('a missing file is a 404 (a deleted paste, a moved worktree)', async () => {
    for (const u of ['tg-asset://img/pid/00000000-0000-0000-0000-000000000000.png', 'tg-asset://out/pid/gone.png', 'tg-asset://look/gone.png', 'tg-asset://meet/2026-01-01-1000-x/11-11-11.jpg']) {
      expect((await get(u)).status, u).toBe(404)
    }
  })

  it('an unknown host and a project that is not open are 404', async () => {
    expect((await get('tg-asset://nope/anything')).status).toBe(404)
    tmpProject && chats.setProjectResolver(() => { throw new Error('closed') })
    try {
      expect((await get(`tg-asset://img/${paste}`)).status).toBe(404)
      expect((await get('tg-asset://out/pid/chart.svg')).status).toBe(404)
    } finally {
      chats.setProjectResolver(() => tmpProject)
    }
  })

  it('encoded traversal never leaves the folders: %2e%2e, %2f, double encoding, backslashes', async () => {
    const attacks = [
      'tg-asset://look/%2e%2e/secret.png',
      'tg-asset://look/%2e%2e%2fsecret.png',
      'tg-asset://look/..%2fsecret.png',
      'tg-asset://look/%2E%2E%2F%2E%2E%2Fsecret.png',
      'tg-asset://look/%2e%2e%5csecret.png',
      'tg-asset://look/%252e%252e%252fsecret.png',
      'tg-asset://look/..%2f..%2fsecret.png',
      'tg-asset://look/%2Ftmp%2Fsecret.png',
      `tg-asset://look/${encodeURIComponent(join(h.tmp, 'secret.png'))}`,
      'tg-asset://img/..%2f..%2fsecret.png',
      'tg-asset://img/pid%2f..%2f..%2f..%2fsecret.png',
      'tg-asset://out/pid/..%2f..%2fsecret.png',
      'tg-asset://out/pid/%2e%2e/%2e%2e/secret.png',
      'tg-asset://out/pid/sub/%2e%2e%2fchart.svg',
      'tg-asset://out/..%2f/secret.png',
      'tg-asset://meet/2026-01-01-1000-x/..%2fnotes.md',
      'tg-asset://meet/2026-01-01-1000-x/%2e%2e%2fnotes.md',
      'tg-asset://meet/..%2f/10-00-00.jpg',
    ]
    for (const u of attacks) {
      const r = await get(u)
      expect(r.status, u).toBe(404)
      expect(body(r).toString(), u).not.toContain('SECRET')
    }
  })

  it('malformed percent escapes are a 404, not a crash', async () => {
    for (const u of ['tg-asset://look/%E0%A4%A', 'tg-asset://img/%', 'tg-asset://out/pid/%zz.png', 'tg-asset://meet/x/%c0%af']) {
      expect((await get(u)).status, u).toBe(404)
    }
  })
})
