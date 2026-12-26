// Apple's push service over HTTP/2, signed with the team's APNs key (.p8). Nothing here logs a token.
import { createPrivateKey, sign } from 'node:crypto'
import { connect, type ClientHttp2Session } from 'node:http2'
import { payload, type Note, type Sent } from './gateway'

export interface ApnsKey { p8: string; keyId: string; teamId: string; topic: string }
const PRODUCTION = 'https://api.push.apple.com'
const SANDBOX = 'https://api.sandbox.push.apple.com'

const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
export function providerToken(k: ApnsKey, now = Date.now()): string {
  const head = `${part({ alg: 'ES256', kid: k.keyId })}.${part({ iss: k.teamId, iat: Math.floor(now / 1000) })}`
  return `${head}.${sign('sha256', Buffer.from(head), { key: createPrivateKey(k.p8), dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

export function createApns(key: ApnsKey, hosts = [PRODUCTION, SANDBOX]) {
  let jwt = { at: 0, text: '' }
  const token = () => {
    // Apple wants the same token for 20 to 60 minutes
    if (Date.now() - jwt.at > 40 * 60_000) jwt = { at: Date.now(), text: providerToken(key) }
    return jwt.text
  }
  const sessions = new Map<string, ClientHttp2Session>()
  const session = (host: string) => {
    const old = sessions.get(host)
    if (old && !old.closed && !old.destroyed) return old
    const s = connect(host)
    const drop = () => { if (sessions.get(host) === s) sessions.delete(host) }
    s.on('error', drop)
    s.on('close', drop)
    s.on('goaway', drop)
    sessions.set(host, s)
    return s
  }
  /** The first push of each connection: Apple takes one at a time until it has checked the token on it, so the others wait for its answer. */
  const first = new WeakMap<ClientHttp2Session, Promise<unknown>>()
  const post = async (host: string, n: Note): Promise<{ status: number; reason: string }> => {
    const s = session(host)
    const before = first.get(s)
    if (!before) {
      const r = ask(s, n)
      first.set(s, r.catch(() => {}))
      return r
    }
    await before
    return s.closed || s.destroyed ? post(host, n) : ask(s, n)
  }
  const ask = (s: ClientHttp2Session, n: Note) =>
    new Promise<{ status: number; reason: string }>((ok, no) => {
      const fail = (err: Error) => (s.destroy(), no(err)) // out of the pool: what is tried next gets a new connection
      const r = s.request({
        ':method': 'POST', ':path': `/3/device/${n.token}`,
        authorization: `bearer ${token()}`,
        ...(n.type === 'live'
          ? { 'apns-topic': `${key.topic}.push-type.liveactivity`, 'apns-push-type': 'liveactivity', 'apns-priority': n.quiet || n.state === 'working' ? '5' : '10' } // iOS limits how many 10s an activity gets
          : { 'apns-topic': key.topic, 'apns-push-type': 'alert', 'apns-priority': '10' }),
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 6 * 3600), // a phone off all night gets no stale pile
      })
      let status = 0
      let body = ''
      r.setTimeout(10_000, () => fail(new Error('timed out')))
      r.on('response', (h) => (status = Number(h[':status'])))
      r.on('data', (b) => (body += b))
      r.on('end', () => {
        if (!status) return fail(new Error('closed')) // Bun ends the stream like this when the connection goes
        let reason = ''; try { reason = String(JSON.parse(body).reason ?? '') } catch { /* a success has no body */ } ok({ status, reason })
      })
      r.on('error', fail)
      r.end(JSON.stringify(payload(n)))
    })

  return async (n: Note): Promise<Sent> => {
    // A development build's token works only in the sandbox, and only Apple can tell which kind a token is.
    for (const host of hosts) {
      const r = await post(host, n).catch(() => post(host, n)) // a pooled connection may have died quietly: once more on a new one
      if (r.status === 200) return 'ok'
      if (r.status === 410) return 'gone'
      if (r.reason === 'BadDeviceToken' || r.reason === 'BadEnvironmentKeyInToken') continue
      console.log(JSON.stringify({ severity: 'WARNING', message: 'apns refused', status: r.status, reason: r.reason }))
      return 'failed'
    }
    return 'gone' // neither side knows it
  }
}
