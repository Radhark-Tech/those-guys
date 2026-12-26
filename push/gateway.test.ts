import { generateKeyPairSync, verify } from 'node:crypto'
import { createServer, type Http2Stream, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { b64, randomBytes, sealLiveNote, sealPushId } from '../shared/phone'
import { createApns, providerToken } from './apns'
import { createGateway, payload, type Note, type Sent } from './gateway'

const token = 'ab'.repeat(32)
const id = await sealPushId(b64(randomBytes(32)), 'chat')
const good = { token, type: 'needs', id }
const post = (body: unknown, h: Record<string, string> = {}) => new Request('https://x/v1/push', { method: 'POST', headers: h, body: typeof body === 'string' ? body : JSON.stringify(body) })

describe('push gateway', () => {
  it('sends a valid note and nothing else about it', async () => {
    const seen: Note[] = []
    const g = createGateway(async (n) => (seen.push(n), 'ok'))
    expect((await g(post(good))).status).toBe(204)
    expect(seen).toEqual([good])
    expect(payload(seen[0])).toEqual({ aps: { alert: { 'loc-key': 'PUSH_NEEDS' }, sound: 'default', 'thread-id': 'needs', 'mutable-content': 1 }, id })
  })

  it('gives a Live Activity one of three words and the time, and ends it with the last', async () => {
    const seen: Note[] = []
    const g = createGateway(async (n) => (seen.push(n), 'ok'))
    expect((await g(post({ token, type: 'live', state: 'needs' }))).status).toBe(204)
    expect(payload(seen[0], 5000)).toEqual({ aps: { timestamp: 5, event: 'update', 'content-state': { state: 'needs', since: 5 }, 'stale-date': 3605 } })
    expect(payload({ token, type: 'live', state: 'done' }, 5000)).toEqual({ aps: { timestamp: 5, event: 'end', 'content-state': { state: 'done', since: 5 }, 'dismissal-date': 305 } })
    const note = await sealLiveNote(b64(randomBytes(32)), { k: 'run', a: 'npm test' })
    expect((await g(post({ token: 'ab'.repeat(200), type: 'live', state: 'working', note, quiet: true }))).status).toBe(204) // the longest token fits
    expect(payload(seen[1], 5000)).toMatchObject({ aps: { 'content-state': { state: 'working', since: 5, note } } })
    for (const bad of [{ token, type: 'live', state: 'working', note: 'npm test' }, { token, type: 'live', state: 'working', note, quiet: 'yes' }, { token, type: 'live', state: 'working', quiet: true }, { token, type: 'live', state: 'My chat' }, { token, type: 'live', id }, { token, type: 'needs', state: 'done' }, { token, type: 'live', state: 'done', title: 'x' }]) expect((await g(post(bad))).status, JSON.stringify(bad)).toBe(400)
  })

  it('refuses anything malformed before it reaches Apple', async () => {
    const send = vi.fn(async (): Promise<Sent> => 'ok')
    const g = createGateway(send)
    for (const bad of ['', '{', 'null', '[]', { ...good, token: '../x' }, { ...good, type: 'hello' }, { ...good, id: 'has spaces and words, so not an id at all' }, { ...good, title: 'My chat' }, { token, type: 'needs' }]) expect((await g(post(bad))).status, JSON.stringify(bad)).toBe(400)
    expect((await g(post({ ...good, id: 'a'.repeat(5000) }))).status).toBe(413)
    expect((await g(new Request('https://x/v1/push'))).status).toBe(405)
    expect((await g(new Request('https://x/'))).status).toBe(404)
    expect(send).not.toHaveBeenCalled()
  })

  it('limits each address and each phone, by the address the front end saw', async () => {
    let now = 0
    const g = createGateway(async () => 'ok', () => now, true)
    const from = (ip: string, t = token, to = g) => to(post({ ...good, token: t }, { 'x-forwarded-for': `1.1.1.${Math.random()}, ${ip}` })).then((r) => r.status)
    for (let i = 0; i < 30; i++) expect(await from(`9.9.9.${i}`)).toBe(204)
    expect(await from('8.8.8.8')).toBe(429) // the phone's limit, whoever asks
    for (let i = 0; i < 120; i++) await from('7.7.7.7', i.toString(16).padStart(64, '0'))
    expect(await from('7.7.7.7', 'cd'.repeat(32))).toBe(429) // one address, many phones
    now = 61_000
    expect(await from('7.7.7.7')).toBe(204)
    const direct = createGateway(async () => 'ok') // no proxy in front: the header is the caller's own word, so it names no bucket
    for (let i = 0; i < 120; i++) await from(`6.6.6.${i}`, i.toString(16).padStart(64, '0'), direct)
    expect(await from('5.5.5.5', 'cd'.repeat(32), direct)).toBe(429)
  })

  it('tells the computer when a token is gone, and logs none', async () => {
    const log = vi.spyOn(console, 'log')
    const g = (s: Sent | Error) => createGateway(async () => { if (s instanceof Error) throw s; return s })(post(good)).then((r) => r.status)
    expect(await g('gone')).toBe(410)
    expect(await g('failed')).toBe(502)
    expect(await g(new Error(token))).toBe(502)
    expect(log).not.toHaveBeenCalled()
  })

  it('signs a provider token Apple can check', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const jwt = providerToken({ p8: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, keyId: 'KEY', teamId: 'TEAM', topic: 't' }, 5000)
    const [h, p, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY' })
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iss: 'TEAM', iat: 5 })
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true)
  })
})

describe('the connection to Apple', () => {
  const p8 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const note: Note = { token, type: 'live', state: 'done' }
  /** Apple, with `on` for each push it gets. */
  const apple = async (on: (n: number, s: ServerHttp2Stream) => void) => {
    let n = 0
    const all: ServerHttp2Session[] = []
    const srv = createServer()
    srv.on('session', (s) => (all.push(s), s.on('error', () => {})))
    srv.on('stream', (s: Http2Stream) => (s.on('error', () => {}), on(++n, s as ServerHttp2Stream)))
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()))
    const send = createApns({ p8, keyId: 'K', teamId: 'T', topic: 'com.x' }, [`http://127.0.0.1:${(srv.address() as AddressInfo).port}`])
    return { send, seen: () => n, stop: () => (all.forEach((s) => s.destroy()), srv.close()) }
  }
  const ok = (s: ServerHttp2Stream) => (s.respond({ ':status': 200 }), s.end())

  it('sends again when the connection goes while a push is on it', async () => {
    const a = await apple((n, s) => (n === 2 ? s.session?.destroy() : ok(s)))
    expect(await a.send(note)).toBe('ok')
    expect(await a.send(note)).toBe('ok')
    expect(a.seen()).toBe(3)
    a.stop()
  })

  it('sends one push on a new connection until it is answered: more are refused', async () => {
    let open = 0, first = true
    const a = await apple((_n, s) => {
      s.on('close', () => open--)
      if (open++ && first) return s.close(7)
      setTimeout(() => ((first = false), ok(s)), 30)
    })
    expect(await Promise.all([a.send(note), a.send(note), a.send(note)])).toEqual(['ok', 'ok', 'ok'])
    a.stop()
  })
})
