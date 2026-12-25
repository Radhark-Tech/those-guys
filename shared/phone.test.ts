import { describe, expect, it } from 'vitest'
import { CHUNK, Inbox, b64, desktopHandshake, deviceIdOf, exportIdentity, importIdentity, newIdentity, openPushId, parsePairLink, phoneHandshake, randomBytes, relayProof, sealPushId, unb64, validPushId, validPushReg, sameBytes, type Admit, type Channel } from './phone'
import { createRelay } from '../relay/relay'

/** Two ends wired to each other, with a hook to tamper with what crosses. */
function wire(tap: (from: 'p' | 'd', b: Uint8Array) => Uint8Array[] = (_f, b) => [b]) {
  const p = new Inbox()
  const d = new Inbox()
  return {
    phone: { inbox: p, send: (b: Uint8Array) => tap('p', b).forEach((x) => d.push(x)) },
    desktop: { inbox: d, send: (b: Uint8Array) => tap('d', b).forEach((x) => p.push(x)) },
  }
}
const admitAll = (known: Uint8Array[] = []): Admit => ({ known: (k) => known.some((x) => sameBytes(x, k)), pair: async () => true })

async function connect(admit: Admit, pair = true, tap?: Parameters<typeof wire>[0]) {
  const [D, P] = await Promise.all([newIdentity(true), newIdentity(false)])
  const w = wire(tap)
  const codes: string[] = []
  const a: Admit = { known: admit.known, pair: async (k, o, code) => (codes.push(code), admit.pair(k, o, code)) }
  const [phone, desk] = await Promise.all([
    phoneHandshake(w.phone, P, await deviceIdOf(D.pub), pair ? { secret: 's', name: 'iPhone' } : undefined, (c) => codes.push(c)),
    desktopHandshake(w.desktop, D, a),
  ])
  return { phone, desk, w, D, P, codes }
}
const deliver = async (from: Channel, to: Channel, msg: unknown, send = (f: Uint8Array) => f) => {
  let got: unknown
  for (const f of await from.seal(msg)) got = await to.open(send(f))
  return got
}

describe('phone channel', () => {
  it('pairs, shows the same code on both ends, and carries messages both ways', async () => {
    const { phone, desk, codes, P } = await connect(admitAll())
    expect(codes).toHaveLength(2)
    expect(codes[0]).toMatch(/^\d{6}$/)
    expect(codes[0]).toBe(codes[1])
    expect(sameBytes(desk.phone, P.pub)).toBe(true)
    expect(await deliver(phone, desk.channel, { call: 'chats:get', args: ['x'] })).toEqual({ call: 'chats:get', args: ['x'] })
    expect(await deliver(desk.channel, phone, { ok: 1 })).toEqual({ ok: 1 })
  })

  it('chunks a large message', async () => {
    const { phone, desk } = await connect(admitAll())
    const big = 'x'.repeat(CHUNK * 2 + 10)
    const frames = await desk.channel.seal(big)
    expect(frames.length).toBe(3)
    const got = []
    for (const f of frames) got.push(await phone.open(f))
    expect(got.slice(0, 2)).toEqual([undefined, undefined])
    expect(got[2]).toBe(big)
  })

  it('rejects tampered, replayed and reordered records', async () => {
    const { phone, desk } = await connect(admitAll())
    const [f] = await phone.seal({ a: 1 })
    const bad = f.slice()
    bad[3] ^= 1
    await expect(desk.channel.open(bad)).rejects.toThrow()

    const two = await connect(admitAll())
    const [r1] = await two.phone.seal({ n: 1 })
    await two.desk.channel.open(r1)
    await expect(two.desk.channel.open(r1)).rejects.toThrow() // replay

    const three = await connect(admitAll())
    const [x1] = await three.phone.seal({ n: 1 })
    const [x2] = await three.phone.seal({ n: 2 })
    await expect(three.desk.channel.open(x2)).rejects.toThrow() // out of order
    await expect(three.desk.channel.open(x1)).rejects.toThrow() // and dead after
  })

  it('refuses a desktop that is not the pinned one', async () => {
    const [D, other, P] = await Promise.all([newIdentity(true), newIdentity(true), newIdentity(false)])
    const w = wire()
    const desk = desktopHandshake(w.desktop, D, admitAll()).catch(() => null)
    await expect(phoneHandshake(w.phone, P, await deviceIdOf(other.pub), { secret: 's', name: 'x' })).rejects.toThrow('not the paired computer')
    w.desktop.inbox.close()
    await desk
  })

  it('refuses an unpaired phone without a secret, and a refused pairing', async () => {
    await expect(connect({ known: () => false, pair: async () => true }, false)).rejects.toThrow()
    await expect(connect({ known: () => false, pair: async () => false })).rejects.toThrow()
  })

  it('lets a known phone in without pairing', async () => {
    const [D, P] = await Promise.all([newIdentity(true), newIdentity(false)])
    const w = wire()
    let asked = false
    const [, desk] = await Promise.all([
      phoneHandshake(w.phone, P, await deviceIdOf(D.pub)),
      desktopHandshake(w.desktop, D, { known: (k) => sameBytes(k, P.pub), pair: async () => ((asked = true), false) }),
    ])
    expect(asked).toBe(false)
    expect(sameBytes(desk.phone, P.pub)).toBe(true)
  })

  it('keeps the desktop identity across export and import', async () => {
    const D = await newIdentity(true)
    const back = await importIdentity(await exportIdentity(D))
    expect(b64(back.pub)).toBe(b64(D.pub))
    const P = await newIdentity(false)
    const w = wire()
    await Promise.all([phoneHandshake(w.phone, P, await deviceIdOf(D.pub), { secret: 's', name: 'x' }), desktopHandshake(w.desktop, back, admitAll())])
  })
})

// ---- relay ---------------------------------------------------------------------------------------------------------

const Bun = (globalThis as any).Bun
const opened = (ws: WebSocket) => new Promise<void>((ok, no) => ((ws.onopen = () => ok()), (ws.onerror = () => no(new Error('ws error')))))
const closed = (ws: WebSocket) => new Promise<number>((ok) => ws.addEventListener('close', (e) => ok(e.code)))
const nextText = (ws: WebSocket) => new Promise<any>((ok) => ws.addEventListener('message', (e) => typeof e.data === 'string' && ok(JSON.parse(e.data)), { once: true }))

describe.skipIf(!Bun)('relay', () => {
  const start = () => {
    const relay = createRelay()
    const server = Bun.serve({ port: 0, fetch: relay.fetch, websocket: relay.websocket })
    return { relay, server, url: `ws://127.0.0.1:${server.port}` }
  }
  async function desktop(url: string, id: Awaited<ReturnType<typeof newIdentity>>) {
    const ws = new WebSocket(`${url}/d`)
    ws.binaryType = 'arraybuffer'
    const challenge = nextText(ws)
    await opened(ws)
    const { nonce } = await challenge
    const ready = nextText(ws)
    ws.send(JSON.stringify({ t: 'hello', pub: b64(id.pub), sig: await relayProof(id, nonce) }))
    return { ws, ready: await ready }
  }

  it('tells a phone the computer is offline', async () => {
    const { server, url } = start()
    const ws = new WebSocket(`${url}/p/${'a'.repeat(22)}`)
    const said = new Promise((ok) => ws.addEventListener('message', (e) => ok(e.data), { once: true }))
    expect(await closed(ws)).toBe(4004)
    expect(await said).toBe('offline') // also as text: a proxy may drop the close code
    server.stop(true)
  })

  it('answers a ping from either end', async () => {
    const { server, url } = start()
    const desk = await desktop(url, await newIdentity(true))
    const pong = nextText(desk.ws)
    desk.ws.send(JSON.stringify({ t: 'ping' }))
    expect(await pong).toEqual({ t: 'pong' })
    server.stop(true)
  })

  it('refuses a desktop that cannot prove its id', async () => {
    const { server, url } = start()
    const [D, other] = await Promise.all([newIdentity(true), newIdentity(true)])
    const ws = new WebSocket(`${url}/d`)
    const challenge = nextText(ws)
    await opened(ws)
    const { nonce } = await challenge
    const code = closed(ws)
    ws.send(JSON.stringify({ t: 'hello', pub: b64(D.pub), sig: await relayProof(other, nonce) })) // squatting D's id
    expect(await code).toBe(4003)
    server.stop(true)
  })

  it('forwards a full handshake and messages between phone and desktop', async () => {
    const { server, url, relay } = start()
    const [D, P] = await Promise.all([newIdentity(true), newIdentity(false)])
    const desk = await desktop(url, D)
    expect(desk.ready.deviceId).toBe(await deviceIdOf(D.pub))

    // the desktop end: one inbox per session id
    const sessions = new Map<string, Inbox>()
    const dch = new Promise<Channel>((ok) => {
      desk.ws.addEventListener('message', (e) => {
        if (typeof e.data === 'string') {
          const c = JSON.parse(e.data)
          if (c.t !== 'open') return
          const inbox = new Inbox()
          sessions.set(c.sid, inbox)
          const sid = new TextEncoder().encode(c.sid)
          const send = (b: Uint8Array) => {
            const out = new Uint8Array(8 + b.length)
            out.set(sid)
            out.set(b, 8)
            desk.ws.send(out)
          }
          void desktopHandshake({ inbox, send }, D, admitAll()).then((r) => ok(r.channel))
          return
        }
        const bytes = new Uint8Array(e.data as ArrayBuffer)
        sessions.get(new TextDecoder().decode(bytes.subarray(0, 8)))?.push(bytes.subarray(8))
      })
    })

    const ws = new WebSocket(`${url}/p/${desk.ready.deviceId}`)
    ws.binaryType = 'arraybuffer'
    const inbox = new Inbox()
    ws.onmessage = (e) => inbox.push(new Uint8Array(e.data as ArrayBuffer))
    await opened(ws)
    const pch = await phoneHandshake({ inbox, send: (b) => ws.send(b as BufferSource) }, P, desk.ready.deviceId, { secret: 's', name: 'x' })
    const d = await dch
    for (const f of await pch.seal({ hi: 1 })) ws.send(f as BufferSource)
    const got = await d.open(await [...sessions.values()][0].next())
    expect(got).toEqual({ hi: 1 })
    expect(relay.stats()).toEqual({ desktops: 1, phones: 1 })

    // the desktop going away drops its phones
    const gone = closed(ws)
    desk.ws.close()
    expect(await gone).toBe(4004)
    server.stop(true)
  })
})

describe('pairing link', () => {
  const id = 'A'.repeat(22), secret = 'b'.repeat(22)
  it('reads the relay, the computer and the secret', () => {
    const want = { relay: 'https://relay.example.com', deviceId: id, secret }
    expect(parsePairLink(`https://relay.example.com/#${id}.${secret}`)).toEqual(want)
    expect(parsePairLink(`  https://relay.example.com#${id}.${secret}\n`)).toEqual(want)
    expect(parsePairLink(`http://localhost:8787/#${id}.${secret}`)?.relay).toBe('http://localhost:8787')
  })
  it('refuses anything else', () => {
    for (const bad of ['', 'hello', `#${id}.${secret}`, `http://relay.example.com/#${id}.${secret}`, `javascript:alert(1)//#${id}.${secret}`, `https://user@relay.example.com/#${id}.${secret}`,
      `https://relay.example.com/path/#${id}.${secret}`, `https://relay.example.com/#${id}`, `https://relay.example.com/#short.${secret}`, `https://relay.example.com/#${id}.short`, `https://a.com/?x=https://b.com/#${id}.${secret}`]) expect(parsePairLink(bad), bad).toBeNull()
  })
})

describe('push ids', () => {
  it('only the phone that made the key reads the chat, and no two ids match', async () => {
    const [key, other] = [b64(randomBytes(32)), b64(randomBytes(32))]
    const chat = 'b2b57fec-a63c-40da-9889-1c6d7eb84f9f'
    const [a, b] = [await sealPushId(key, chat), await sealPushId(key, chat)]
    expect(validPushId(a)).toBe(true)
    expect(a).not.toBe(b)
    expect(await openPushId(key, a)).toBe(chat)
    expect(await openPushId(other, a)).toBeNull()
    expect(await openPushId(key, 'nonsense')).toBeNull()
  })
  it('carries a title of any length, all as long, and still opens as the chat', async () => {
    const key = b64(randomBytes(32)), chat = 'b2b57fec-a63c-40da-9889-1c6d7eb84f9f'
    const read = async (id: string) => new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(id).slice(0, 12) }, await crypto.subtle.importKey('raw', unb64(key).slice(), 'AES-GCM', false, ['decrypt']), unb64(id).slice(12))).trimEnd()
    for (const [title, want] of [['', ''], ['Fix\n the  login', 'Fix the login'], ['Correção 🚀', 'Correção 🚀'], ['a' + '🚀'.repeat(200), 'a' + '🚀'.repeat(58)]]) {
      const id = await sealPushId(key, chat, title)
      expect(validPushId(id)).toBe(true)
      expect(id).toHaveLength(400)
      expect(await openPushId(key, id)).toBe(chat)
      expect(await read(id)).toBe(`${chat}\n${want}`.trimEnd())
    }
  })
  it('checks a registration', () => {
    const ok = { token: 'ab'.repeat(32), key: b64(randomBytes(32)), needs: true, done: false }
    expect(validPushReg(ok)).toBe(true)
    expect(validPushReg({ ...ok, names: true })).toBe(true)
    for (const bad of [null, 'x', {}, { ...ok, token: 'zz' }, { ...ok, token: 'AB'.repeat(32) }, { ...ok, key: 'short' }, { ...ok, needs: 1 }, { ...ok, names: false }, { ...ok, names: true, url: 'x' }, { ...ok, url: 'https://x' }]) expect(validPushReg(bad)).toBe(false)
  })
})
