// Meeting bar, displays, permissions and wake on the migrated stack. Real: quick.ts, gcal.ts, meetings.ts, the sidecar's
// rpc + host (Window, screens, permissions, power). Faked: the far edge only, the Rust shell on the sidecar's stdin/stdout,
// so a test can hold any answer of the shell (the cursor, a permission) back and release it when the race calls for it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const chat = vi.hoisted(() => ({ sent: [] as [string, unknown][] }))
vi.mock('./chats', () => ({ send: (c: string, p: unknown) => void chat.sent.push([c, p]), attachQuick: () => {}, showApp: () => true }))
vi.mock('./workflows', () => ({ home: () => join(tmpdir(), 'tg-quick-never'), slug: (s: string) => s, fireMeeting: async () => {} }))
vi.mock('./slack', () => ({ postCard: async () => ({}), renderCard: async () => Buffer.alloc(0) }))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
vi.mock('./log', () => ({ log: () => {} }))

type Rect = { x: number; y: number; width: number; height: number }
const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height })
// a laptop screen with the menu bar, and a bigger one to its right
const LAPTOP = { bounds: rect(0, 0, 1440, 900), workArea: rect(0, 25, 1440, 875) }
const EXTERNAL = { bounds: rect(1440, 0, 2560, 1440), workArea: rect(1440, 0, 2560, 1415) }

// ---- the fake shell ----------------------------------------------------------------------------------------------------

const shell = {
  sent: [] as any[], // everything the sidecar wrote to stdout, parsed
  handlers: {} as Record<string, (params: any) => unknown>, // how the shell answers a request
  stdin: null as PassThrough | null,
}
const deferred = <T = unknown>() => {
  let resolve!: (v: T) => void
  let reject!: (e: Error) => void
  const promise = new Promise<T>((ok, no) => ((resolve = ok), (reject = no)))
  return { promise, resolve, reject }
}
const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms)) // lets the JSON lines cross
const winCalls = (method: string) => shell.sent.filter((m) => m.method === 'window.call' && m.params.method === method)
const lastBounds = (): Rect => winCalls('setBounds').at(-1)!.params.args[0]
const shown = () => [...winCalls('show'), ...winCalls('showInactive')]
/** The shell tells the sidecar something (no answer wanted). */
const notice = (method: string, params: unknown) => shell.stdin!.write(JSON.stringify({ method, params }) + '\n')

let userData = ''
async function boot(displays: unknown[] = [LAPTOP]) {
  vi.resetModules()
  shell.sent = []
  shell.handlers = { 'perm.get': () => ({ screen: 'denied', microphone: 'denied' }) }
  shell.stdin = new PassThrough()
  Object.defineProperty(process, 'stdin', { value: shell.stdin, configurable: true })
  process.env.TG_PATHS = JSON.stringify({ userData })
  process.env.TG_DISPLAYS = JSON.stringify(displays)
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const msg = JSON.parse(line)
      shell.sent.push(msg)
      if (msg.id === undefined || msg.method === undefined) continue
      void Promise.resolve()
        .then(() => shell.handlers[msg.method]?.(msg.params) ?? null)
        .then((result) => shell.stdin!.write(JSON.stringify({ id: msg.id, result }) + '\n'), (e) => shell.stdin!.write(JSON.stringify({ id: msg.id, error: String(e) }) + '\n'))
    }
    return true
  }) as typeof process.stdout.write)
  const { listen } = await import('../sidecar/rpc')
  listen()
  return { host: await import('../sidecar/host'), quick: await import('./quick') }
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'tg-quick-'))
  chat.sent = []
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  delete process.env.TG_GOOGLE_API
})

// ---- the cursor lookup (was a synchronous screen.getCursorScreenPoint) ----------------------------------------------------

describe('meeting bar: the cursor lookup is awaited, the world moves on meanwhile', () => {
  it('meetingOff while the cursor lookup is pending: the bar does not appear afterwards', async () => {
    const { quick } = await boot()
    const cursor = deferred<{ x: number; y: number }>()
    shell.handlers['screen.cursor'] = () => cursor.promise
    const on = quick.meetingOn() // a meeting starts
    quick.meetingOff() // and ends (the recorder failed to start) before the shell answered
    cursor.resolve({ x: 100, y: 100 })
    await on
    await settle()
    expect(shown()).toHaveLength(0)
  })

  it('nudgeOff (the nudge dismissed) while the cursor lookup is pending: the bar does not appear afterwards', async () => {
    const { quick } = await boot()
    const cursor = deferred<{ x: number; y: number }>()
    shell.handlers['screen.cursor'] = () => cursor.promise
    const on = quick.nudgeOn()
    quick.nudgeOff()
    cursor.resolve({ x: 100, y: 100 })
    await on
    await settle()
    expect(shown()).toHaveLength(0)
  })

  it('a cursor lookup that fails still shows the meeting in the corner (Electron could not fail here)', async () => {
    const { quick } = await boot()
    shell.handlers['screen.cursor'] = () => { throw new Error('shell is busy') }
    await quick.meetingOn().catch(() => {})
    await settle()
    expect(quick.isOpen()).toBe(true)
  })
})

describe('meeting bar: in the corner for a meeting or the nudge, then gone', () => {
  it('a meeting shows it in the corner of the screen under the pointer, without the keyboard; stopped, it lingers, then hides', async () => {
    const { quick } = await boot([LAPTOP, EXTERNAL])
    shell.handlers['screen.cursor'] = () => ({ x: 2000, y: 500 }) // on the external screen
    await quick.meetingOn()
    await settle()
    expect(quick.isOpen()).toBe(true)
    expect(winCalls('focus')).toHaveLength(0) // the call keeps the keyboard
    expect(lastBounds()).toEqual({ x: 1440 + 2560 - 8 - 340, y: 1415 - 8 - 64, width: 340, height: 64 })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    quick.meetingOff()
    expect(quick.isOpen()).toBe(true) // "saved" for a few seconds
    vi.advanceTimersByTime(8000)
    expect(quick.isOpen()).toBe(false)
  })

  it('resumed while it lingers: it stays up where it is', async () => {
    const { quick } = await boot()
    shell.handlers['screen.cursor'] = () => ({ x: 10, y: 10 })
    await quick.meetingOn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    quick.meetingOff()
    await quick.meetingOn()
    vi.advanceTimersByTime(20_000)
    expect(quick.isOpen()).toBe(true)
  })

  it('grows up and to the left from its corner as the page asks (the pill opening into the card)', async () => {
    const { quick } = await boot()
    shell.handlers['screen.cursor'] = () => ({ x: 10, y: 10 })
    await quick.meetingOn()
    await settle()
    quick.fit(420, 428)
    await settle()
    expect(lastBounds()).toEqual({ x: 1440 - 8 - 428, y: 25 + 875 - 8 - 420, width: 428, height: 420 })
  })

  it('dragged, it stays there for the meeting: the next size keeps its bottom right where it was dropped', async () => {
    const { quick } = await boot([LAPTOP, EXTERNAL])
    shell.handlers['screen.cursor'] = () => ({ x: 10, y: 10 })
    await quick.meetingOn()
    await settle()
    const id = winCalls('setBounds').at(-1)!.params.id
    notice('window.event', { id, name: 'moved', data: { bounds: rect(1800, 600, 340, 64) } })
    await settle()
    quick.fit(300, 428)
    await settle()
    expect(lastBounds()).toEqual({ x: 1800 + 340 - 428, y: 664 - 300, width: 428, height: 300 })
  })

  it('nudge: shows without the keyboard, and hides once dismissed', async () => {
    const { quick } = await boot()
    shell.handlers['screen.cursor'] = () => ({ x: 10, y: 10 })
    await quick.nudgeOn()
    await settle()
    expect(winCalls('showInactive')).toHaveLength(1)
    expect(winCalls('focus')).toHaveLength(0)
    expect(quick.isOpen()).toBe(true)
    quick.nudgeOff()
    await settle()
    expect(quick.isOpen()).toBe(false)
  })

  it('a meeting recorded from the nudge keeps the bar up, and it goes once that meeting has stopped', async () => {
    const { quick } = await boot()
    shell.handlers['screen.cursor'] = () => ({ x: 10, y: 10 })
    await quick.nudgeOn()
    await quick.meetingOn()
    quick.nudgeOff() // the calendar drops its nudge once recording
    expect(quick.isOpen()).toBe(true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    quick.meetingOff()
    vi.advanceTimersByTime(8000)
    expect(quick.isOpen()).toBe(false)
  })
})

// ---- displays (was screen.getAllDisplays / getDisplayNearestPoint, live) -----------------------------------------------

describe('displays', () => {
  it('with no pointer to go by, the primary screen’s corner', async () => {
    const { quick } = await boot([LAPTOP, EXTERNAL])
    shell.handlers['screen.cursor'] = () => { throw new Error('busy') }
    await quick.meetingOn()
    await settle()
    expect(lastBounds()).toMatchObject({ x: 1440 - 8 - 340, y: 25 + 875 - 8 - 64 })
  })

  it('a `displays` notice from the shell replaces the cache: the next placement follows it', async () => {
    const { quick } = await boot([LAPTOP])
    notice('displays', [EXTERNAL])
    await settle()
    shell.handlers['screen.cursor'] = () => ({ x: 2000, y: 500 })
    await quick.meetingOn()
    await settle()
    expect(lastBounds().x).toBe(1440 + 2560 - 8 - 340)
  })

  it('a point just outside every screen goes to the nearest one, not the first', async () => {
    const { host } = await boot([LAPTOP, EXTERNAL])
    // 1px under the laptop's bottom edge, over the external screen's x range: nearest is the laptop (Electron: nearest by distance)
    expect(host.screens.nearest({ x: 700, y: 905 })).toBe(host.screens.all()[0])
    expect(host.screens.nearest({ x: 1500, y: 1500 })).toBe(host.screens.all()[1])
  })
})

// ---- permissions (was systemPreferences.getMediaAccessStatus, synchronous) -----------------------------------------------

describe('permissions', () => {
  it('after ask() resolves, status() shows the grant the shell now reports (index.ts decides on it to open Settings or not)', async () => {
    const { host } = await boot()
    await settle()
    // the person ticks the box in System Settings while the sidecar waits for the answer
    let granted = false
    shell.handlers['perm.ask'] = () => ((granted = true), true)
    shell.handlers['perm.get'] = () => ({ screen: granted ? 'granted' : 'denied', microphone: 'denied' })
    await host.permissions.ask('screen')
    // index.ts perms:ask: `await permissions.ask('screen'); if (permissions.status('screen') !== 'granted') open(Settings)`
    expect(host.permissions.status('screen')).toBe('granted')
  })
})

// ---- wake (was powerMonitor 'resume') ---------------------------------------------------------------------------------------

describe('wake', () => {
  async function bootCalendar() {
    vi.stubEnv('MAIN_VITE_GOOGLE_CLIENT_ID', 'id')
    vi.stubEnv('MAIN_VITE_GOOGLE_CLIENT_SECRET', 'secret')
    process.env.TG_GOOGLE_API = 'http://fake.invalid' // gcal's fake-Google mode: no keychain
    writeFileSync(join(userData, 'google.json'), JSON.stringify([{ email: 'me@example.com', token: 'refresh' }]))
    const reads: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url)
      if (u.endsWith('/token')) return Response.json({ access_token: 'a', expires_in: 3600 })
      if (u.includes('/calendarList')) reads.push(u)
      return Response.json({ items: [] })
    })
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }) // before the host loads: it starts its clock at import
    const m = await boot()
    const gcal = await import('./gcal')
    gcal.start()
    await settle()
    return { ...m, gcal, reads }
  }
  const sleep = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms) // the machine slept: the clock jumped, no timer ran meanwhile
    vi.advanceTimersByTime(5_000) // the sidecar's timers run again
    await settle()
  }

  it('waking from a long sleep reads the calendar again, as powerMonitor "resume" did', async () => {
    const { reads } = await bootCalendar()
    await sleep(2 * 60 * 60_000)
    expect(reads).toHaveLength(2)
  })

  it('no sleep, no extra read', async () => {
    const { reads } = await bootCalendar()
    vi.advanceTimersByTime(60_000) // a minute of ordinary running (the 5-minute poll is not due)
    await settle()
    expect(reads).toHaveLength(1)
  })
})
