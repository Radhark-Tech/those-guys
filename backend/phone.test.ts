import { describe, expect, it } from 'vitest'
import { createPhone, validRelay, type PhoneFile, type PhoneState } from './phone'
import { createRelay } from '../relay/relay'
import { Inbox, newIdentity, phoneHandshake, type Channel, type Identity } from '../shared/phone'
import { fromWire, toWire } from '../shared/wire'

const Bun = (globalThis as any).Bun
const until = async (f: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function setup() {
  const relay = createRelay()
  const server = Bun.serve({ port: 0, fetch: relay.fetch, websocket: relay.websocket })
  const url = `http://127.0.0.1:${server.port}`
  let disk: PhoneFile = { devices: [] }
  let last: PhoneState | null = null
  const calls: [string, unknown[]][] = []
  const phone = createPhone({
    read: () => disk,
    write: (f) => (disk = f),
    seal: async (s) => s,
    unseal: async (s) => s,
    call: async (name, args) => (calls.push([name, args]), name === 'chats:get' ? { meta: { id: args[0] }, entries: [], busy: false } : null),
    projects: () => [{ id: 'p1', name: 'one', color: '--dev' }],
    chats: () => [],
    files: () => [{ pid: 'p1', name: 'mock.html', ts: 1, size: 10 }],
    newChat: async (pid) => ({ id: 'new', projectId: pid }) as any,
    saveImage: () => 'img.png',
    asset: async () => new Uint8Array([1, 2, 3]),
    changed: (s) => (last = s),
    log: () => {},
  })
  phone.configure({ on: true, relay: url })
  return { server, url, phone, calls, state: () => last, disk: () => disk }
}

/** A phone: its own socket to the relay, the handshake, then calls by id and events. */
async function phoneClient(url: string, deviceId: string, me: Identity, pair?: { secret: string; name: string }) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/p/${deviceId}`)
  ws.binaryType = 'arraybuffer'
  const inbox = new Inbox()
  let ch: Channel | null = null
  const events: { ev: string; p: any }[] = []
  const waiting = new Map<number, (m: any) => void>()
  let q: Promise<unknown> = Promise.resolve()
  ws.onmessage = (e) => {
    const b = new Uint8Array(e.data as ArrayBuffer)
    if (!ch) return inbox.push(b)
    const c = ch
    q = q.then(async () => {
      const m = fromWire(await c.open(b)) as any
      if (m === undefined) return
      if (m.ev) events.push(m)
      else waiting.get(m.i)?.(m)
    })
  }
  ws.onclose = () => inbox.close()
  await new Promise((ok) => (ws.onopen = ok))
  const codes: string[] = []
  ch = await phoneHandshake({ inbox, send: (b) => ws.send(b as BufferSource) }, me, deviceId, pair, (c) => codes.push(c))
  let n = 0
  const call = async (c: string, ...a: unknown[]) => {
    const i = ++n
    const reply = new Promise<any>((ok) => waiting.set(i, ok))
    for (const f of await ch!.seal(toWire({ i, c, a }))) ws.send(f as BufferSource)
    const m = await reply
    if (m.e) throw new Error(m.e)
    return m.v
  }
  return { ws, call, events, codes }
}

describe.skipIf(!Bun)('phone endpoint', () => {
  it('pairs a phone with the QR secret once the person accepts, then answers only the allowed calls', async () => {
    const { server, url, phone, calls, state, disk } = setup()
    await until(() => state()?.status === 'online')
    const s = await phone.pair()
    const [deviceId, secret] = s.link!.url.split('#')[1].split('.')
    const me = await newIdentity(false)

    const client = phoneClient(url, deviceId, me, { secret, name: 'Pixel' })
    await until(() => !!state()?.pending)
    expect(state()!.pending!.name).toBe('Pixel')
    expect(state()!.link).toBeUndefined() // single use
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    expect(p.codes[0]).toBe(state()!.pending?.code ?? p.codes[0])
    expect(disk().devices).toHaveLength(1)
    await until(() => !!state()?.devices[0]?.live)

    expect(await p.call('chats:get', 'c1')).toEqual({ meta: { id: 'c1' }, entries: [], busy: false })
    expect(calls).toEqual([['chats:get', ['c1']]])
    for (const name of ['pty:create', 'fsp:read', 'chats:create', 'tasks:start', 'phone:forget', 'prefs:set', 'git:status', 'quick:send']) {
      await expect(p.call(name, 'x')).rejects.toThrow('not available from a phone')
    }
    await expect(p.call('remote:asset', 'tg-asset://look/x.css')).rejects.toThrow('not allowed')
    expect(await p.call('remote:asset', 'tg-asset://img/a.png')).toEqual(new Uint8Array([1, 2, 3]))
    expect(await p.call('remote:files')).toEqual([{ pid: 'p1', name: 'mock.html', ts: 1, size: 10 }])
    await expect(p.call('remote:newChat', 'elsewhere', 'hi')).rejects.toThrow('unknown project')
    expect((await p.call('remote:newChat', 'p1', 'hi')).id).toBe('new')
    await expect(p.call('remote:done', 'nope', true)).rejects.toThrow('unknown chat')
    await expect(p.call('remote:power', 'reboot')).rejects.toThrow('bad arguments')
    await expect(p.call('remote:power', 'sleep')).rejects.toThrow('not supported') // setup() gives no power dep
    expect(calls).toHaveLength(1) // refused calls never reached a handler

    // events: filtered, chat:entry only for the watched chat or when someone is needed
    await p.call('remote:watch', 'c1')
    phone.event('chat:entry', { chatId: 'c1', entry: { t: 'text', text: 'a' } })
    phone.event('chat:entry', { chatId: 'c2', entry: { t: 'text', text: 'b' } })
    phone.event('chat:entry', { chatId: 'c2', entry: { t: 'permission', reqId: 'r' } })
    phone.event('pty:data', { id: 'x', data: 'secret' })
    phone.event('chat:busy', { chatId: 'c2', busy: true })
    await until(() => p.events.length >= 3)
    await new Promise((r) => setTimeout(r, 50))
    expect(p.events.map((e) => `${e.ev}:${e.p.chatId}`)).toEqual(['chat:entry:c1', 'chat:entry:c2', 'chat:busy:c2'])
    expect(p.events[1].p.entry.t).toBe('permission')
    // prefs: only that the theme changed crosses, never the prefs themselves
    phone.event('prefs:changed', { relay: 'secret' })
    phone.event('prefs:changed', { darkTheme: 'nord', relay: 'secret' })
    await until(() => p.events.length >= 4)
    await new Promise((r) => setTimeout(r, 50))
    expect(p.events.slice(3)).toEqual([{ ev: 'look:changed', p: null }])

    // revoked: dropped, and refused next time
    const gone = new Promise((ok) => p.ws.addEventListener('close', ok))
    phone.forget(disk().devices[0].id)
    await gone
    await expect(phoneClient(url, deviceId, me)).rejects.toThrow()
    phone.stop()
    server.stop(true)
  })

  it('refuses an unknown phone, a wrong secret and a refused pairing', async () => {
    const { server, url, phone, state } = setup()
    await until(() => state()?.status === 'online')
    const deviceId = (await phone.pair()).deviceId!
    await expect(phoneClient(url, deviceId, await newIdentity(false))).rejects.toThrow()
    await expect(phoneClient(url, deviceId, await newIdentity(false), { secret: 'wrong', name: 'x' })).rejects.toThrow()

    const s = await phone.pair()
    const secret = s.link!.url.split('.').pop()!
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'x' }).catch((e) => e)
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, false)
    expect(await client).toBeInstanceOf(Error)
    expect(state()!.devices).toEqual([])
    phone.stop()
    server.stop(true)
  })

  it('reconnects after the relay goes away', async () => {
    const { server, phone, state, url } = setup()
    await until(() => state()?.status === 'online')
    const port = Number(new URL(url).port)
    server.stop(true)
    await until(() => state()?.status === 'offline')
    const relay = createRelay()
    const again = Bun.serve({ port, fetch: relay.fetch, websocket: relay.websocket })
    await until(() => state()?.status === 'online', 5000)
    phone.stop()
    again.stop(true)
  })
})

describe('relay address', () => {
  it('takes HTTPS or a local HTTP relay only', () => {
    expect(validRelay('https://relay.example.com')).toBe(true)
    expect(validRelay('http://localhost:8787')).toBe(true)
    expect(validRelay('http://relay.example.com')).toBe(false)
    expect(validRelay('https://a@b.com')).toBe(false)
    expect(validRelay('')).toBe(false)
  })

  it('starts over when the relay goes silent without closing (a deleted revision, a sleeping Mac)', async () => {
    let opened = 0
    const pings: string[] = []
    // a relay that accepts the socket and then never answers
    const server = Bun.serve({ port: 0, fetch: (req: Request, srv: any) => (srv.upgrade(req) ? undefined : new Response('no')), websocket: { open: () => void opened++, message: (_ws: unknown, m: string) => void pings.push(String(m)) } })
    const phone = createPhone({
      read: () => ({ devices: [] }), write: () => {}, seal: async (s) => s, unseal: async (s) => s, call: async () => null,
      projects: () => [], chats: () => [], files: () => [], newChat: async () => ({}) as any, saveImage: () => '', asset: async () => null,
      changed: () => {}, log: () => {}, heartbeat: 60,
    })
    phone.configure({ on: true, relay: `http://127.0.0.1:${server.port}` })
    await until(() => opened >= 2, 4000)
    expect(pings.some((p) => p.includes('ping'))).toBe(true)
    phone.stop()
    server.stop(true)
  })
})
