import { connect, createServer, type AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createPhone, findSaid, openPrompts, validRelay, type PhoneFile, type PhoneState } from './phone'
import { createRelay } from '../relay/relay'
import { Inbox, b64, newIdentity, openLiveNote, openPushId, phoneHandshake, phoneIdOf, randomBytes, relayProof, type Channel, type Identity } from '../shared/phone'
import { fromWire, toWire } from '../shared/wire'

const Bun = (globalThis as any).Bun
const until = async (f: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function setup(o: Parameters<typeof createRelay>[0] = {}, more: Partial<Parameters<typeof createPhone>[0]> = {}) {
  const relay = createRelay(o)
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
    saveFile: (_p, name) => `.those-guys/pastes/x/${name}`,
    asset: async () => new Uint8Array([1, 2, 3]),
    changed: (s) => (last = s),
    log: () => {},
    ...more,
  })
  phone.configure({ on: true, relay: url })
  return { server, relay, url, phone, calls, state: () => last, disk: () => disk }
}

/** A phone: its own socket to the relay, the handshake, then calls by id and events. */
async function phoneClient(url: string, deviceId: string, me: Identity, pair?: { secret: string; name: string }, opened?: (ws: WebSocket) => void) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/p/${deviceId}`)
  opened?.(ws)
  ws.binaryType = 'arraybuffer'
  const inbox = new Inbox()
  let ch: Channel | null = null
  const events: { ev: string; p: any }[] = []
  const waiting = new Map<number, (m: any) => void>()
  let q: Promise<unknown> = Promise.resolve()
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') return // the relay's word that the computer went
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

/** A slow line to a port of this computer: `rate` bytes a second, each way. */
function throttle(to: number, rate: number) {
  return new Promise<{ port: number; close(): void }>((ok) => {
    const s = createServer((c) => {
      const u = connect(to, '127.0.0.1')
      for (const [a, b] of [[c, u], [u, c]]) {
        a.on('data', (d: Buffer) => (b.write(d), a.pause(), setTimeout(() => a.resume(), (d.length / rate) * 1000)))
        a.on('close', () => b.destroy())
        a.on('error', () => {})
      }
    }).listen(0, '127.0.0.1', () => ok({ port: (s.address() as AddressInfo).port, close: () => s.close() }))
  })
}

/** A phone that paired and was let in. */
async function paired(t: ReturnType<typeof setup>, url = t.url) {
  await until(() => t.state()?.status === 'online')
  const [deviceId, secret] = (await t.phone.pair()).link!.url.split('#')[1].split('.')
  const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'iPhone' })
  await until(() => !!t.state()?.pending)
  t.phone.confirm(t.state()!.pending!.reqId, true)
  return client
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
    for (const name of ['pty:create', 'fsp:read', 'chats:create', 'tasks:start', 'phone:forget', 'prefs:set', 'git:status']) {
      await expect(p.call(name, 'x')).rejects.toThrow('not available from a phone')
    }
    await expect(p.call('remote:asset', 'tg-asset://look/x.css')).rejects.toThrow('not allowed')
    expect(await p.call('remote:asset', 'tg-asset://img/a.png')).toEqual(new Uint8Array([1, 2, 3]))
    expect(await p.call('remote:files')).toEqual([{ pid: 'p1', name: 'mock.html', ts: 1, size: 10 }])
    expect(await p.call('chats:file', 'p1', 'plan.pdf', new Uint8Array([1]))).toBe('.those-guys/pastes/x/plan.pdf')
    await expect(p.call('chats:file', 'elsewhere', 'plan.pdf', new Uint8Array([1]))).rejects.toThrow('unknown project')
    await expect(p.call('chats:file', 'p1', '', new Uint8Array([1]))).rejects.toThrow('bad name')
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

describe.skipIf(!Bun)('relay under abuse', () => {
  const open = (url: string) => new Promise<WebSocket & { closed?: number }>((ok, no) => {
    const ws = new WebSocket(url.replace('http', 'ws')) as WebSocket & { closed?: number }
    ws.onclose = (e) => { ws.closed = e.code; no(new Error('closed')) }
    ws.onopen = () => ok(ws)
  })
  /** A desktop that proves a key of its own, as anyone can. */
  const desktop = async (url: string) => {
    const ws = new WebSocket(`${url.replace('http', 'ws')}/d`) as WebSocket & { closed?: number }
    const id = await newIdentity(true)
    ws.onclose = (e) => void (ws.closed = e.code)
    await new Promise<void>((ok) => {
      ws.onmessage = async (e) => {
        const c = JSON.parse(String(e.data))
        if (c.t === 'challenge') ws.send(JSON.stringify({ t: 'hello', pub: b64(id.pub), sig: await relayProof(id, c.nonce) }))
        else ok()
      }
    })
    return ws
  }

  it('a control frame that is not an object closes its sender only', async () => {
    const { server, phone, state, url } = setup()
    await until(() => state()?.status === 'online')
    for (const bad of ['null', '1', '"x"', '{']) {
      const ws = await desktop(url)
      ws.send(bad)
      await until(() => ws.closed !== undefined)
      expect(ws.closed).toBe(4000)
    }
    expect(state()?.status).toBe('online')
    phone.stop()
    server.stop(true)
  })

  it('closes a desktop socket that proves nothing, and forgets one that leaves during its proof', async () => {
    const { server, relay, phone, state, url } = setup({ proofMs: 80 })
    await until(() => state()?.status === 'online')
    const idle = await open(`${url}/d`)
    await until(() => idle.closed !== undefined)
    expect(idle.closed).toBe(4003)
    const id = await newIdentity(true)
    const ws = new WebSocket(`${url.replace('http', 'ws')}/d`)
    ws.onmessage = async (e) => { ws.send(JSON.stringify({ t: 'hello', pub: b64(id.pub), sig: await relayProof(id, JSON.parse(String(e.data)).nonce) })); ws.close() }
    await new Promise((r) => setTimeout(r, 200))
    expect(relay.stats().desktops).toBe(1) // the real one
    expect(state()?.status).toBe('online') // its own deadline ended with its proof
    phone.stop()
    server.stop(true)
  })

  it('limits the sockets of one address, and frees them as they close', async () => {
    const { server, phone, state, url } = setup({ maxPerIp: 3 })
    await until(() => state()?.status === 'online')
    const a = await open(`${url}/d`), b = await open(`${url}/d`)
    await expect(open(`${url}/d`)).rejects.toThrow()
    a.onclose = null
    a.close()
    await new Promise((r) => setTimeout(r, 50))
    await open(`${url}/d`)
    b.close()
    phone.stop()
    server.stop(true)
  })

  it('silent sockets on its device id do not keep the real phone out', async () => {
    const { server, phone, state, url } = setup()
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const me = await newIdentity(false)
    const first = phoneClient(url, deviceId, me, { secret, name: 'Pixel' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const real = await first
    await real.call('remote:files') // answered after the relay heard this phone was let in: before that, a crowd can push it out
    for (let i = 0; i < 12; i++) await open(`${url}/p/${deviceId}`)
    expect(await real.call('remote:files')).toHaveLength(1) // let in, so never the one to go
    real.ws.close()
    const back = await phoneClient(url, deviceId, me)
    expect(await back.call('remote:files')).toHaveLength(1)
    phone.stop()
    server.stop(true)
  })

  it('a phone forgotten while it connects does not get in', async () => {
    const { server, phone, state, url, disk } = setup()
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const me = await newIdentity(false)
    const first = phoneClient(url, deviceId, me, { secret, name: 'Pixel' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    ;(await first).ws.close()
    await until(() => !state()!.devices[0].live)
    // forgotten right after it was recognised
    const list = disk().devices
    let reads = 0
    const spy = new Proxy(list, { get: (l, k) => (k === 'some' && ++reads === 1 && queueMicrotask(async () => phone.forget(await phoneIdOf(me.pub))), (l as any)[k]) })
    disk().devices = spy
    const again = await phoneClient(url, deviceId, me).catch(() => null)
    if (again) await until(() => again.ws.readyState >= 2)
    expect(reads).toBeGreaterThan(0)
    expect(state()!.devices).toEqual([])
    phone.stop()
    server.stop(true)
  })

  it('finds open prompts and what was said, only in the chats phones list', async () => {
    const log = [{ t: 'user', text: 'Water the "Tomatoes" daily', ts: 1 }, { t: 'permission', reqId: 'r1', tool: 'Bash', summary: 'ls' }] as any[]
    const chat = (id: string, needs: boolean) => ({ id, projectId: 'p1', title: `Chat ${id}`, busy: needs, needs, done: false, at: 1 })
    const read: string[] = []
    const { server, url, phone, state } = setup({}, { chats: () => [chat('c1', true), chat('c2', false)], entries: () => log, chatLog: async (id) => (read.push(id), id === 'c1' ? log.map((e) => JSON.stringify(e)).join('\n') : Promise.reject(new Error('gone'))) })
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'iPhone' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    expect(await p.call('remote:needs')).toEqual([{ chat: 'c1', prompts: [log[1]] }])
    expect(await p.call('remote:search', '"tomatoes"')).toEqual([{ chat: 'c1', said: 'Water the "Tomatoes" daily' }])
    expect(await p.call('remote:search', 'chat c2')).toEqual([{ chat: 'c2' }])
    expect(new Set(read)).toEqual(new Set(['c1', 'c2']))
    for (const bad of [[], [' a '], [1], ['x'.repeat(201)], ['ok', 1]]) await expect(p.call('remote:search', ...bad)).rejects.toThrow('bad arguments')
    p.ws.close()
    phone.stop()
    server.stop(true)
  })

  it('gives the day and usage, and starts a chat only on a model it offers', async () => {
    const made: unknown[] = [], stars: unknown[] = []
    const { phone, server, url, state } = setup({}, {
      chats: () => [{ id: 'c1', projectId: 'p1', title: 'One', busy: false, needs: false, done: false, at: 1, fav: true }],
      favorite: (...a) => void stars.push(a),
      day: () => ({ sessions: [{ id: 's', pid: 'p1', name: 'Main', chats: ['c1'], shells: 1 }], events: [], next: [] }),
      usage: async () => ({ hours: [], days: [], usual: 0, before: 0, names: {} }),
      models: () => [{ id: 'acc', label: 'me', provider: 'claude', models: [{ id: 'm1', label: 'M1', efforts: ['low', 'high'] }, { id: 'm2', label: 'M2', efforts: [] }] }],
      newChat: async (...a) => (made.push(a), { id: 'new' } as any),
    })
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'iPhone' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    expect((await p.call('remote:chats')).v).toBe(6)
    expect((await p.call('remote:day')).sessions[0].name).toBe('Main')
    expect((await p.call('remote:usage')).usual).toBe(0)
    await p.call('remote:newChat', 'p1', 'hi', [], { accountId: 'acc', model: 'm1', effort: 'low', extra: 'x' })
    await p.call('remote:newChat', 'p1', 'hi', [], { accountId: 'acc', model: 'm2', effort: 'medium' })
    await p.call('remote:newChat', 'p1', 'hi')
    expect(made).toEqual([['p1', 'hi', [], { accountId: 'acc', model: 'm1', effort: 'low' }], ['p1', 'hi', [], { accountId: 'acc', model: 'm2', effort: 'medium' }], ['p1', 'hi', []]])
    for (const m of [{ accountId: 'acc', model: 'nope', effort: 'low' }, { accountId: 'other', model: 'm1', effort: 'low' }, { accountId: 'acc', model: 'm1', effort: 'max' }, 'm1']) await expect(p.call('remote:newChat', 'p1', 'hi', [], m)).rejects.toThrow('unknown model')
    expect((await p.call('remote:chats')).chats[0].fav).toBe(true)
    await p.call('remote:favorite', 'c1', false)
    for (const bad of [['c1'], ['c1', 'yes'], ['nope', true]]) await expect(p.call('remote:favorite', ...bad)).rejects.toThrow(/bad arguments|unknown chat/)
    expect(stars).toEqual([['c1', false]])
    phone.event('favorites:changed', null)
    phone.event('cal:changed', { secret: 1 })
    await until(() => p.events.some((m) => m.ev === 'favorites:changed') && p.events.some((m) => m.ev === 'day:changed'))
    expect(JSON.stringify(p.events)).not.toContain('secret')
    phone.stop()
    server.stop(true)
  })
  it('drops the question when the phone gives up on pairing, so the next code works', async () => {
    const t = setup()
    await until(() => t.state()?.status === 'online')
    const [deviceId, secret] = (await t.phone.pair()).link!.url.split('#')[1].split('.')
    const me = await newIdentity(false)
    let ws: WebSocket | undefined
    void phoneClient(t.url, deviceId, me, { secret, name: 'iPhone' }, (x) => (ws = x)).catch(() => {})
    await until(() => !!t.state()?.pending)
    ws!.close()
    await until(() => !t.state()?.pending)
    expect(t.disk().devices).toHaveLength(0)
    const p = await paired(t)
    expect(t.disk().devices).toHaveLength(1)
    p.ws.close()
    t.phone.stop()
    t.server.stop(true)
  })

  it('shares one identity across pairing and a relay change during startup, connecting only once', async () => {
    let keys = 0, sockets = 0
    const t = setup({}, {
      seal: async (s) => { keys++; return s },
      socket: (url) => { sockets++; return new WebSocket(url) },
    })
    try {
      const link = t.phone.pair()
      t.phone.configure({ on: true, relay: t.url + '/' })
      const device = (await link).link!.url.split('#')[1].split('.')[0]
      await until(() => t.state()?.status === 'online')
      expect(keys).toBe(1)
      expect(sockets).toBe(1)
      expect(t.state()?.deviceId).toBe(device)
    } finally {
      t.phone.stop()
      t.server.stop(true)
    }
  })

  it('makes its key again when the Keychain refused to keep the first', async () => {
    let refuse = true
    const t = setup({}, { seal: async (s) => { if (refuse) throw new Error('refused'); return s } })
    await until(() => t.state()?.status === 'error')
    refuse = false
    t.phone.configure({ on: false, relay: t.url })
    t.phone.configure({ on: true, relay: t.url })
    await until(() => t.state()?.status === 'online')
    expect(t.disk().identity).toBeTruthy()
    expect((await t.phone.pair()).link?.url).toContain('#')
    t.phone.stop()
    t.server.stop(true)
  })

  it('gets a big file to a phone slower than the computer, and to the relay over a slow line, with the link up', async () => {
    const size = 24 * 1024 * 1024
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch, websocket: relay.websocket })
    const slow = await throttle(server.port, 16e6)
    // Bun 1.3.2 (CI's) always says a client socket has nothing left to send, so there the computer can't tell a slow line from a dead one
    const probe = new WebSocket(`ws://127.0.0.1:${slow.port}/d`)
    await new Promise((r) => (probe.onopen = r))
    probe.send(new Uint8Array(8e6))
    const tells = probe.bufferedAmount > 0
    probe.close()
    for (const [mine, theirs] of [[server.port, slow.port], ...(tells ? [[slow.port, server.port]] : [])]) {
      const t = setup({}, { asset: async () => new Uint8Array(size), ...(mine === slow.port ? { heartbeat: 250 } : {}) })
      t.phone.configure({ on: true, relay: `http://127.0.0.1:${mine}` })
      const p = await paired(t, `http://127.0.0.1:${theirs}`)
      expect((await p.call('remote:asset', 'tg-asset://img/a.png')).length).toBe(size)
      expect(t.state()?.status).toBe('online')
      p.ws.close()
      t.phone.stop()
      t.server.stop(true)
    }
    slow.close()
    server.stop(true)
  }, 30_000)

  it('notifies a phone only of what it asked for, with nothing about the chat, and stops once it is forgotten or gone', async () => {
    const sent: { token: string; type: string; id?: string }[] = []
    let status = 204
    const chat = (id: string) => ({ id, projectId: 'p1', title: 'Secret plans', busy: true, needs: true, done: false, at: 1 })
    const { server, url, phone, state, disk } = setup({}, { chats: () => [chat('c1'), chat('c2')], push: async (n) => (sent.push(n), status) })
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'iPhone' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    const entry = (chatId: string, t: string) => phone.event('chat:entry', { chatId, entry: { t, summary: 'rm -rf secret' } })
    entry('c1', 'permission') // not registered yet
    const reg = { token: 'ab'.repeat(32), key: b64(randomBytes(32)), needs: true, done: false }
    for (const bad of [[], [{ ...reg, token: 'x' }], [{ ...reg, extra: 1 }], [reg, 1]]) await expect(p.call('remote:push', ...bad)).rejects.toThrow('bad arguments')
    await p.call('remote:push', reg)
    expect(JSON.stringify(state())).not.toContain(reg.token) // Settings has no use for it
    entry('c1', 'question')
    entry('c1', 'text')
    entry('c1', 'turn_end') // off
    entry('workflow-run', 'permission') // not a chat phones list
    await until(() => sent.length === 1)
    await new Promise((r) => setTimeout(r, 50))
    expect(sent).toHaveLength(1)
    expect(Object.keys(sent[0]).sort()).toEqual(['id', 'token', 'type'])
    expect(JSON.stringify(sent[0])).not.toMatch(/"c1"|secret|"p1"/i) // as values: the sealed id is random, and has "c1" in it now and then
    expect(await openPushId(reg.key, sent[0].id!)).toBe('c1')
    expect(sent[0].id!.length).toBeLessThan(60) // no title: this phone didn't say it reads one

    await p.call('remote:push', { ...reg, done: true, names: true })
    entry('c2', 'error')
    entry('c2', 'turn_end') // the same end
    await until(() => sent.length === 2)
    expect(sent[1].type).toBe('done')
    expect(sent[1].id).toHaveLength(400) // with the title, sealed
    expect(JSON.stringify(sent[1])).not.toContain('Secret plans')
    expect(await openPushId(reg.key, sent[1].id!)).toBe('c2')

    // a plan's turn ends and the one that implements it starts: done once the chat stops, and not for one stopped by hand
    const busy = (busy: boolean) => phone.event('chat:busy', { chatId: 'c1', busy })
    busy(true)
    entry('c1', 'turn_end')
    busy(true)
    entry('c1', 'error')
    entry('c1', 'turn_end')
    await new Promise((r) => setTimeout(r, 50))
    expect(sent).toHaveLength(2)
    busy(false)
    await until(() => sent.length === 3)
    busy(true)
    busy(false) // stopped
    await new Promise((r) => setTimeout(r, 50))
    expect(sent).toHaveLength(3)

    status = 410 // the app was deleted from the phone
    entry('c1', 'plan')
    await until(() => !disk().devices[0].push)
    await p.call('remote:push', reg)
    phone.forget(disk().devices[0].id)
    entry('c1', 'permission')
    await new Promise((r) => setTimeout(r, 50))
    expect(sent).toHaveLength(4)
    p.ws.close()
    phone.stop()
    server.stop(true)
  })
})

describe('reading chats for the phone', () => {
  it('drops answered prompts', () => {
    expect(openPrompts([{ t: 'plan', reqId: 'a', plan: 'x' }, { t: 'question', reqId: 'b', questions: [] }, { t: 'plan_done', reqId: 'a', reply: {} }] as any).map((e) => e.reqId)).toEqual(['b'])
  })
  it('finds the last thing said, not tool output, and survives a broken line', () => {
    const log = ['{"t":"text","text":"first apple"}', '{"t":"text","text":"second\\nApple"}', '{"t":"tool_result","id":"1","ok":true,"summary":"apple"}', '{"t":"text","text":"appl'].join('\n')
    expect(findSaid(log, 'APPLE')).toBe('second Apple')
    expect(findSaid(log, 'pear')).toBeNull()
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
      projects: () => [], chats: () => [], files: () => [], newChat: async () => ({}) as any, saveImage: () => '', saveFile: () => '', asset: async () => null,
      changed: () => {}, log: () => {}, heartbeat: 60,
    })
    phone.configure({ on: true, relay: `http://127.0.0.1:${server.port}` })
    await until(() => opened >= 2, 4000)
    expect(pings.some((p) => p.includes('ping'))).toBe(true)
    phone.stop()
    server.stop(true)
  })

  it('carries a web app preview only to the ports the projects run', async () => {
    const { createServer } = await import('node:http')
    const site = createServer((q, r) => r.end(`hello ${q.url}`)).listen(0, 'localhost')
    const other = createServer((_q, r) => r.end('secret')).listen(0, 'localhost')
    // one that says a byte when asked, and writes on after its client's FIN
    let far: import('node:net').Socket | undefined, gone = false
    const stream = (await import('node:net')).createServer({ allowHalfOpen: true }, (c) => { far = c; c.on('error', () => {}); c.on('close', () => (gone = true)); c.write('x') }).listen(0, 'localhost')
    await until(() => site.listening && other.listening && stream.listening)
    const port = (site.address() as { port: number }).port, shut = (other.address() as { port: number }).port, raw = (stream.address() as { port: number }).port
    const apps = [{ port, pid: 'p1', page: true }, { port: raw, pid: 'p1', page: false }]
    const { server, url, phone, state } = setup({}, { apps: async () => apps })
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'Pixel' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    await expect(p.call('remote:dial', 1, port)).rejects.toThrow('not one of') // before asking what runs
    expect(await p.call('remote:apps')).toEqual(apps)
    await expect(p.call('remote:dial', 1, shut)).rejects.toThrow('not one of')
    for (const bad of [[0, port], ['1', port], [1, String(port)], [1]]) await expect(p.call('remote:dial', ...bad)).rejects.toThrow('bad arguments')
    await p.call('remote:dial', 1, port)
    await expect(p.call('remote:dial', 1, port)).rejects.toThrow('bad arguments') // taken
    await expect(p.call('remote:pipe', 1, 'text')).rejects.toThrow('bad arguments')
    await p.call('remote:pipe', 1, new TextEncoder().encode('GET /a HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n'))
    await until(() => p.events.some((e) => e.ev === 'pipe' && e.p.data === null))
    const got = p.events.filter((e) => e.ev === 'pipe' && e.p.data).map((e) => new TextDecoder().decode(e.p.data)).join('')
    expect(got).toContain('hello /a')

    // a server as fast as the phone reads: paced, so the relay doesn't close the socket every phone shares for going too fast
    const base = p.events.length
    await p.call('remote:dial', 2, raw)
    await until(() => p.events.length > base)
    const t0 = Date.now()
    for (let i = 1; i <= 450; i++) {
      far!.write('x')
      for (let n = 0; p.events.length <= base + i; n++) await new Promise((r) => (n < 50 ? setImmediate(r) : setTimeout(r, 5))) // no spinning while it is paced
    }
    expect(Date.now() - t0).toBeGreaterThanOrEqual(990) // 450 frames can't all leave in the first two seconds' worth
    expect(state()?.status).toBe('online')

    // the phone ends it: closed here at once, though its server would write on
    const beat = setInterval(() => far!.write('x'), 5)
    await p.call('remote:pipe', 2, null)
    await until(() => gone)
    clearInterval(beat)
    p.ws.close()
    phone.stop()
    server.stop(true)
    site.close()
    other.close()
    stream.close()
  })

  it('renames and forks a chat it knows, lists past prompts and turns fast mode on, each checked first', async () => {
    const did: unknown[] = [], reopened: string[] = [], asked: string[] = []
    const { server, url, phone, calls, state } = setup({}, {
      projects: () => [{ id: 'p1', name: 'one', color: '--dev' }, { id: 'p2', name: 'two', color: '--db' }, { id: 'p3', name: 'three', color: '--db' }],
      projectBranch: async (id) => {
        asked.push(id)
        await new Promise((ok) => setTimeout(ok, 200))
        if (id === 'p3') throw new Error('its folder is gone')
        return id === 'p1' ? 'main' : null
      },
      chatBranch: async (id) => (id === 'c1' ? 'feat/x' : id === 'c2' ? '' : null),
      chats: () => [{ id: 'c1', projectId: 'p1', title: 'Old', busy: false, needs: false, done: false, at: 1 }],
      closed: () => [{ id: 'old', name: 'old', color: '--db', closedAt: 5, chats: [{ id: 'o1', title: 'Before', at: 4 }] }],
      archived: (id) => id === 'o1' && !reopened.length,
      reopen: (id) => id === 'old' && !reopened.length && !!reopened.push(id),
      fork: (id) => ({ id: `${id}-copy` }) as any, prompts: async () => ['fix it'], fast: (on) => void did.push(on),
    })
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'Pixel' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    expect((await p.call('remote:chats')).v).toBe(6)
    await p.call('chats:title', 'c1', '  New\n name ')
    expect(calls).toEqual([['chats:title', ['c1', 'New name']]])
    for (const bad of [['c1'], ['c1', ' '], ['c1', 'x'.repeat(141)], ['c1', 'a', 'b']]) await expect(p.call('chats:title', ...bad)).rejects.toThrow('bad arguments')
    await expect(p.call('chats:title', 'nope', 'A name')).rejects.toThrow('unknown chat')
    expect(await p.call('remote:fork', 'c1')).toEqual({ id: 'c1-copy' })
    // the closed projects, and one of them opened again: only one that is closed
    expect(await p.call('remote:closed')).toEqual([{ id: 'old', name: 'old', color: '--db', closedAt: 5, chats: [{ id: 'o1', title: 'Before', at: 4 }] }])
    await expect(p.call('remote:closed', 'extra')).rejects.toThrow('bad arguments')
    expect((await p.call('chats:get', 'o1')).meta.id).toBe('o1')
    for (const name of ['chats:send', 'chats:steer', 'chats:schedule', 'chats:queue', 'chats:unqueue', 'chats:model', 'chats:commands'])
      await expect(p.call(name, 'o1', 'stale')).rejects.toThrow('Reopen the project')
    expect(calls).toHaveLength(2)
    await p.call('remote:reopen', 'old')
    await expect(p.call('remote:reopen', 'old')).rejects.toThrow('unknown project')
    await p.call('chats:send', 'o1', 'ok')
    expect(calls.at(-1)).toEqual(['chats:send', ['o1', 'ok']])
    expect(reopened).toEqual(['old'])
    await expect(p.call('remote:reopen', 'p1')).rejects.toThrow('unknown project')
    for (const bad of [[], [1], ['old', 'x']]) await expect(p.call('remote:reopen', ...bad)).rejects.toThrow('bad arguments')
    await expect(p.call('remote:fork', 'nope')).rejects.toThrow('unknown chat')
    expect(await p.call('remote:prompts')).toEqual(['fix it'])
    // only the names of the branches: git itself stays out of a phone's reach. A project without git, or whose folder fails, is left out
    expect(await Promise.all([p.call('remote:branches'), p.call('remote:branches')])).toEqual([{ p1: 'main' }, { p1: 'main' }])
    expect(asked).toEqual(['p1', 'p2', 'p3']) // one round of git for the two that asked at once
    await p.call('remote:branches')
    expect(asked).toHaveLength(6) // and a new one for who asks later
    await expect(p.call('remote:branches', 'p1')).rejects.toThrow('bad arguments')
    // a chat's: the folder it works in
    expect([await p.call('remote:branch', 'c1'), await p.call('remote:branch', 'c2'), await p.call('remote:branch', 'nope')]).toEqual(['feat/x', '', null])
    for (const bad of [[], [1], ['c1', 'x']]) await expect(p.call('remote:branch', ...bad)).rejects.toThrow('bad arguments')
    await expect(p.call('git:status', 'p1')).rejects.toThrow('not available from a phone')
    await p.call('remote:fast', true)
    await expect(p.call('remote:fast', 'yes')).rejects.toThrow('bad arguments')
    expect(did).toEqual([true])
    expect(calls).toHaveLength(3) // only the rename, read and send reached a handler
    p.ws.close()
    phone.stop()
    server.stop(true)
  })

  it('answers with a log as it was when it was asked for: what comes in while the answer waits goes as events', async () => {
    const entries: unknown[] = [{ t: 'user', text: 'one', ts: 1 }]
    const t = setup({}, { asset: async () => new Uint8Array(6 * 1024 * 1024), call: async () => ({ meta: { id: 'c1' }, entries, busy: true }) })
    await until(() => t.state()?.status === 'online')
    const c = await paired(t)
    await c.call('remote:watch', 'c1')
    const big = c.call('remote:asset', 'tg-asset://img/a.png') // ahead of it in the queue
    let before = 0
    const got = c.call('chats:get', 'c1').then((v) => ((before = c.events.length), v)) // what came before the answer is in it
    let n = 0
    const timer = setInterval(() => { const entry = { t: 'text', text: `t${++n}`, ts: n }; entries.push(entry); t.phone.event('chat:entry', { chatId: 'c1', entry }) }, 1)
    const { entries: log } = ((await Promise.all([got, big]))[0]) as { entries: { text: string }[] }
    clearInterval(timer)
    await until(() => c.events.length === n)
    const all = [...log, ...c.events.slice(before).filter((e) => e.ev === 'chat:entry').map((e) => e.p.entry as { text: string })].map((e) => e.text)
    expect(all).toEqual(['one', ...Array.from({ length: n }, (_, i) => `t${i + 1}`)])
    c.ws.close()
    t.phone.stop()
    t.server.stop(true)
  }, 15_000)
  it('gives a chat’s Live Activity one word, and nothing after its end', async () => {
    const sent: unknown[] = []
    let open: any[] = [] // the chat's log, for what still waits on someone
    const { server, url, phone, state } = setup({}, { chats: () => [{ id: 'c1', projectId: 'p1', title: 'Secret plan', busy: true, needs: false, done: false, at: 1 }], entries: () => open, push: async (n) => (sent.push(n), 204) })
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'Pixel' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    const token = 'ab'.repeat(40)
    for (const bad of [['c1'], ['c1', 'zz'], [1, token], ['c1', token, 1]]) await expect(p.call('remote:live', ...bad)).rejects.toThrow('bad arguments')
    await expect(p.call('remote:live', 'nope', token)).rejects.toThrow('unknown chat')
    await p.call('remote:live', 'c1', token)
    const entry = (t: string) => phone.event('chat:entry', { chatId: 'c1', entry: { t } })
    entry('permission')
    open = [{ t: 'permission', reqId: 'r2' }]
    entry('permission_done') // another prompt still waits: not working yet
    open = []
    entry('permission_done')
    entry('turn_end') // a turn's end isn't the chat's, and a chat stopped by hand has none
    phone.event('chat:busy', { chatId: 'c1', busy: false })
    entry('permission')
    await until(() => sent.length === 3)
    expect(sent).toEqual(['needs', 'working', 'done'].map((state) => ({ token, type: 'live', state })))
    p.ws.close()
    phone.stop()
    server.stop(true)
  })

  it('ends a phone’s Live Activities when it is forgotten or phone access goes off, and waits for them when the app quits', async () => {
    const sent: any[] = []
    const t = setup({}, { chats: () => [{ id: 'c1', projectId: 'p1', title: 'Plan', busy: true, needs: false, done: false, at: 1 }], push: async (n) => (await new Promise((r) => setTimeout(r, 100)), sent.push((n as any).state), 204) })
    const token = 'ab'.repeat(40)
    const p = await paired(t)
    await p.call('remote:live', 'c1', token)
    t.phone.event('chat:entry', { chatId: 'c1', entry: { t: 'permission' } })
    t.phone.event('chat:busy', { chatId: 'c1', busy: false })
    await t.phone.flush()
    expect(sent).toEqual(['needs', 'done'])
    await p.call('remote:live', 'c1', token)
    t.phone.forget(t.disk().devices[0].id)
    await t.phone.flush()
    expect(sent).toEqual(['needs', 'done', 'done'])
    const back = await paired(t)
    await back.call('remote:live', 'c1', token)
    t.phone.configure({ on: false, relay: t.url })
    await t.phone.flush()
    expect(sent).toHaveLength(4)
    t.phone.stop()
    t.server.stop(true)
  })

  it('seals what the agent does for a Live Activity, and falls back to the word at an older gateway', async () => {
    const sent: any[] = []
    let old = false
    let log: any[] = [{ t: 'user', text: 'go' }]
    const { server, url, phone, state } = setup({}, { liveEvery: 20, chats: () => [{ id: 'c1', projectId: 'p1', title: 'Secret plan', busy: true, needs: false, done: false, at: 1 }], entries: () => log, push: async (n) => (sent.push(n), old && 'note' in n ? 400 : 204) })
    await until(() => state()?.status === 'online')
    const [deviceId, secret] = (await phone.pair()).link!.url.split('#')[1].split('.')
    const client = phoneClient(url, deviceId, await newIdentity(false), { secret, name: 'Pixel' })
    await until(() => !!state()?.pending)
    phone.confirm(state()!.pending!.reqId, true)
    const p = await client
    const token = 'ab'.repeat(40)
    const key = b64(randomBytes(32))
    await expect(p.call('remote:live', 'c1', token, 'short')).rejects.toThrow('bad arguments')
    await p.call('remote:live', 'c1', token, key)
    const add = (e: any) => (log = [...log, e], phone.event('chat:entry', { chatId: 'c1', entry: e }))
    add({ t: 'tool_start', id: '1', name: 'Bash', summary: 'npm test' })
    await until(() => sent.length === 1)
    expect(sent[0]).toMatchObject({ token, type: 'live', state: 'working', quiet: true })
    expect(JSON.stringify(sent[0])).not.toContain('npm')
    expect(await openLiveNote(key, sent[0].note)).toEqual({ k: 'run', a: 'npm test' })
    add({ t: 'tool_start', id: '2', name: 'Bash', summary: 'npm test' }) // nothing new to show
    await new Promise((r) => setTimeout(r, 60))
    expect(sent).toHaveLength(1)
    old = true
    add({ t: 'permission', reqId: 'r', tool: 'Bash', summary: 'rm x' })
    await until(() => sent.length === 3)
    expect(sent[1].note).toBeTruthy()
    expect(sent[2]).toEqual({ token, type: 'live', state: 'needs' })
    old = false
    add({ t: 'permission', reqId: 'r2', tool: 'Bash', summary: 'rm y' })
    await until(() => sent.length === 4)
    add({ t: 'permission_done', reqId: 'r2', decision: 'allow' }) // the other one still waits
    await until(() => sent.length === 5)
    expect(sent[4]).toMatchObject({ state: 'needs', quiet: true })
    expect(await openLiveNote(key, sent[4].note)).toMatchObject({ k: 'ok', c: 'rm x' })
    add({ t: 'tool_start', id: '3', name: 'Read', summary: 'a.ts' }) // still waits on someone
    await new Promise((r) => setTimeout(r, 60))
    expect(sent).toHaveLength(5)
    p.ws.close()
    phone.stop()
    server.stop(true)
  })
})
