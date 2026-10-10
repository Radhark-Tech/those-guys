// Manual snapshots (both ⌘) while a meeting records: meetings.saveSnapshot and snap.ts. Real: meetings.ts, snap.ts.
// Faked: the host (image conversion by the shell, cursor), the recorder process, screencapture, the chat plumbing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const deferred = <T = unknown>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((ok) => (resolve = ok))
  return { promise, resolve }
}
const fake = vi.hoisted(() => ({
  home: '', procs: [] as any[], sent: [] as [string, any][], sentTo: [] as [string, string, any][], cloak: [] as boolean[],
  jpeg: null as null | ((b: Buffer) => Promise<Buffer>), cursor: null as null | (() => Promise<{ x: number; y: number }>),
  barOpen: false, captures: 0,
}))
vi.mock('../sidecar/host', () => ({
  app: { packaged: false, resources: '' }, desktop: { trash: vi.fn() }, notify: () => {}, Window: { all: () => [] },
  permissions: { status: () => 'granted' },
  image: { jpeg: (b: Buffer) => fake.jpeg!(b) }, // converted by the shell: asynchronous (it was a synchronous nativeImage call)
  screens: {
    cursor: () => fake.cursor!(), // asked of the shell too
    nearest: () => ({ bounds: { x: 0, y: 0, width: 100, height: 50 }, workArea: { x: 0, y: 0, width: 100, height: 50 } }),
  },
}))
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>()
  return { ...fs, existsSync: (p: string) => p.endsWith('meetingd/meetingd') || fs.existsSync(p) } // the helper "is built"
})
Object.defineProperty(process, 'platform', { value: 'darwin' })
const run = vi.hoisted(() => ({ keys: null as any }))
vi.mock('node:child_process', () => ({
  execFile: vi.fn((cmd: string, args: string[], _o: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
    // screencapture <flags> <file>: writes a PNG-ish file with a recognizable body
    if (cmd === 'screencapture') {
      fake.captures++
      writeFileSync(args[args.length - 1], Buffer.from(`png${fake.captures}`))
    }
    cb(null, '', '')
  }),
  spawn: vi.fn((_cmd: string, args: string[]) => {
    const p = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { write: vi.fn(), end: vi.fn() }, kill: vi.fn(), exitCode: null })
    if (args[0] === 'keys') run.keys = p
    else fake.procs.push(p)
    return p
  }),
}))
vi.mock('./chats', () => ({
  send: (ch: string, payload: unknown) => void fake.sent.push([ch, payload]),
  sendTo: (to: string, ch: string, payload: unknown) => void fake.sentTo.push([to, ch, payload]),
  getChat: () => ({}), markDone: vi.fn(), showApp: () => true, setTitle: vi.fn(), createChat: vi.fn(), sendMessage: async () => {}, allChats: () => [],
}))
vi.mock('./workflows', () => ({ home: () => join(fake.home, 'those-guys'), slug: (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'meeting', fireMeeting: async () => {} }))
vi.mock('./slack', () => ({ postCard: async () => ({}), renderCard: async () => Buffer.alloc(0) }))
vi.mock('./look', () => ({ getPrefs: () => ({ snapshots: false }) }))
vi.mock('./quick', () => ({ meetingOn: vi.fn(), meetingOff: vi.fn(), isOpen: () => fake.barOpen, cloak: (on: boolean) => void fake.cloak.push(on) }))
vi.mock('./log', () => ({ log: () => {} }))
import { current, getMeeting, saveSnapshot, startMeeting, stopAll, stopMeeting } from './meetings'
import { watchSnapKeys } from './snap'

const say = (p: any, ev: object) => p.stdout.write(JSON.stringify(ev) + '\n')
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))
const snapsOf = (id: string) => getMeeting(id).snapshots
const announced = () => fake.sent.filter(([c]) => c === 'meeting:snapshot').map(([, s]) => s)

beforeEach(() => {
  fake.home = mkdtempSync(join(tmpdir(), 'tg-snap-'))
  Object.assign(fake, { procs: [], sent: [], sentTo: [], cloak: [], barOpen: false, captures: 0, jpeg: async (b: Buffer) => Buffer.concat([Buffer.from('jpg:'), b]), cursor: async () => ({ x: 1, y: 1 }) })
  run.keys = null
})

afterEach(() => stopAll()) // a test's recording must not leak into the next

/** A recording that is up (status recording) and stopped. */
const record = (title: string) => {
  const m = startMeeting(title, 'en-US')
  const p = fake.procs.at(-1)
  say(p, { t: 'status', s: 'recording' })
  return { m, p, stop: async () => (stopMeeting(), p.emit('close', 0), await tick(0)) }
}

describe('a manual snapshot whose conversion finishes after the meeting moved on', () => {
  it('A stops, B starts, then the conversion ends: the file is in A and A is told', async () => {
    const jpeg = deferred<Buffer>()
    fake.jpeg = () => jpeg.promise
    const a = record('A')
    await tick()
    const saving = saveSnapshot(new Uint8Array([1])) // conversion pending in the shell
    await a.stop()
    const b = record('B') // another meeting, started within the same minute
    jpeg.resolve(Buffer.from('jpg'))
    await saving
    expect(snapsOf(a.m.id)).toHaveLength(1)
    expect(snapsOf(b.m.id)).toHaveLength(0)
    const file = snapsOf(a.m.id)[0]
    expect(announced()).toContainEqual({ id: a.m.id, file, manual: true })
    expect(announced().filter((s) => s.id === b.m.id)).toEqual([]) // B is not told of a file that is not in its folder
  })

  it('A stops (nothing else records), then the conversion ends: the file is saved and A is still told', async () => {
    const jpeg = deferred<Buffer>()
    fake.jpeg = () => jpeg.promise
    const a = record('A')
    await tick()
    const saving = saveSnapshot(new Uint8Array([1]))
    await a.stop()
    expect(current()).toBeNull()
    jpeg.resolve(Buffer.from('jpg'))
    await saving
    expect(snapsOf(a.m.id)).toHaveLength(1)
    expect(announced()).toContainEqual({ id: a.m.id, file: snapsOf(a.m.id)[0], manual: true })
  })

  it('no meeting at all: nothing is written or announced', async () => {
    await saveSnapshot(new Uint8Array([1]))
    expect(announced()).toEqual([])
    expect(existsSync(join(fake.home, 'those-guys', 'meetings'))).toBe(false)
  })
})

describe('both ⌘ (snap.ts) while recording', () => {
  /** The helper's `keys` process says both ⌘ were pressed. */
  async function press(ev: object = { t: 'snap', app: 'com.apple.Safari' }) {
    watchSnapKeys()
    say(run.keys, ev)
    await tick(30)
  }

  it('the shot of the screen under the pointer goes into the meeting as a JPEG, with the quick bar hidden from the capture meanwhile', async () => {
    const a = record('A')
    await tick()
    await press()
    const [file] = snapsOf(a.m.id)
    expect(readFileSync(join(fake.home, 'those-guys', 'meetings', a.m.id, 'snapshots', file), 'utf8')).toBe('jpg:png1')
    expect(fake.cloak).toEqual([true, false])
    expect(fake.sentTo).toEqual([]) // not into a chat
  })

  it('not recording: the shot goes to the app chat as tiles', async () => {
    await press()
    expect(fake.sentTo).toHaveLength(1)
    expect(fake.sentTo[0].slice(0, 2)).toEqual(['app', 'snap'])
    expect(fake.sentTo[0][2].tiles).toHaveLength(1)
  })
})
