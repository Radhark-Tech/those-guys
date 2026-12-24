import { createHmac, randomUUID } from 'node:crypto'
import { resolve4, resolve6 } from 'node:dns/promises'
import { connect, isIP, type Socket } from 'node:net'
import { connect as secure, getCACertificates, rootCertificates, checkServerIdentity } from 'node:tls'

export type Access = { allowLocal: boolean; allowHttp: boolean }
export type Attempt = { code?: number; reason?: 'blocked' | 'tls' | 'network' | 'timeout' | 'cancelled' | 'http'; retryAt?: number; deliveryId: string; durationMs: number; at: number }
type Resolver = (host: string) => Promise<string[]>
const blocked = () => new Error('blocked')
let roots: string[] | undefined
const trust = () => roots ??= [...rootCertificates, ...getCACertificates('system')]

// URL canonicalizes IPv4 shorthand, IPv6 compression and mapped addresses before classification.
function local(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a,b,c] = ip.split('.').map(Number)
    if (ip === '168.63.129.16' || !a || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113)) throw blocked()
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  }
  if (isIP(ip) !== 6 || ip.includes('%')) throw blocked()
  const v = new URL('http://[' + ip + ']').hostname.slice(1,-1)
  if (v === 'fd00:ec2::254') throw blocked()
  if (v === '::1' || /^f[cd][0-9a-f]{2}:/.test(v)) return true
  // Only global unicast, excluding special-use, transition, mapped and documentation ranges.
  if (!/^[23][0-9a-f]{3}:/.test(v) || /^(2001:([0-9a-f]{1,2}|1[0-9a-f]{2}|db8|):|2002:|3ff[0-9a-f]:)/.test(v)) throw blocked()
  return false
}

export function validateUrl(raw: string, policy: Access) {
  let url: URL
  try { url = new URL(raw) } catch { throw blocked() }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\s#\\]/.test(raw) || url.username || url.password || !host ||
      /^(metadata\.|metadata$|instance-data\.)/i.test(host) || raw.split('/')[2].includes('@')) throw blocked()
  if (url.protocol === 'http:' && !(policy.allowHttp && policy.allowLocal)) throw blocked()
  if (isIP(host)) pin([host], policy, url.protocol)
  return { url, host }
}

function pin(ips: string[], policy: Access, protocol: string) {
  if (!ips.length) throw new Error('dns')
  const zones = new Set(ips.map(local))
  if (zones.size !== 1 || (zones.has(true) && !policy.allowLocal) || (zones.has(false) && protocol !== 'https:')) throw blocked()
  return ips[0]
}

const resolve: Resolver = async (host) => {
  const empty = (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENODATA') throw err
    return []
  }
  return (await Promise.all([resolve4(host).catch(empty), resolve6(host).catch(empty)])).flat()
}

/** At most an hour: one bad header must not pause a destination for good. */
export function retryAfter(value: string, now: number) {
  const cap = now + 3600000
  if (/^\d+$/.test(value)) return Math.min(cap, now + Number(value) * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) && date > now ? Math.min(cap, date) : undefined
}

export function signature(key: string, timestamp: string, id: string, delivery: string, body: string) {
  return 'sha256=' + createHmac('sha256', key).update([timestamp, id, delivery, ''].join('.')).update(body, 'utf8').digest('hex')
}

export interface Post {
  url: string; key: string; body: string; access: Access; signal: AbortSignal
}

// A direct, one-shot socket: no environment proxy, redirects, pooling or second lookup.
// Parse only bounded HTTP/1.x response headers. No response body crosses this boundary.
export function post(req: Post, deps: { resolve?: Resolver; ca?: string[]; timeout?: number } = {}): Promise<Attempt> {
  const started = performance.now(), at = Date.now(), deliveryId = 'dlv_' + randomUUID()
  return new Promise((done) => {
    let socket: Socket | undefined, ended = false, handshake = false
    const finish = (reason?: Attempt['reason'], code?: number, retryAt?: number) => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      req.signal.removeEventListener('abort', abort)
      socket?.destroy()
      done({ at, deliveryId, durationMs: Math.round(performance.now() - started), reason, code, retryAt })
    }
    const abort = () => finish('cancelled')
    const timer = setTimeout(() => finish('timeout'), deps.timeout ?? 10000)
    if (req.signal.aborted) return abort()
    req.signal.addEventListener('abort', abort, { once: true })
    async function run() {
      const { url, host } = validateUrl(req.url, req.access)
      const ip = pin(isIP(host) ? [host] : await (deps.resolve ?? resolve)(host), req.access, url.protocol)
      if (ended) return
      const { event, id } = JSON.parse(req.body)
      if (!/^[a-z._]+$/.test(event) || !/^[\w-]+$/.test(id)) throw blocked()
      function send() {
        const stamp = String(Math.floor(Date.now() / 1000))
        const headers = [
          'POST ' + url.pathname + url.search + ' HTTP/1.1', 'Host: ' + url.host, 'Connection: close',
          'Content-Type: application/json', 'Content-Length: ' + Buffer.byteLength(req.body),
          'X-Those-Guys-Event: ' + event, 'X-Those-Guys-Event-Id: ' + id, 'X-Those-Guys-Timestamp: ' + stamp,
          'X-Those-Guys-Delivery-Id: ' + deliveryId, 'X-Those-Guys-Signature: ' + signature(req.key, stamp, id, deliveryId, req.body),
        ]
        socket!.write(headers.join('\r\n') + '\r\n\r\n' + req.body)
      }
      const tls = url.protocol === 'https:'
      const address = { host: ip, port: Number(url.port || (tls ? 443 : 80)) }
      if (tls) {
        handshake = true
        const sock = secure({ ...address, servername: isIP(host) ? undefined : host, ca: deps.ca ?? trust(), rejectUnauthorized: true }, () => {
          try {
            if (!sock.authorized || checkServerIdentity(host, sock.getPeerCertificate())) return finish('tls')
            handshake = false
            send()
          } catch { finish('tls') }
        })
        socket = sock
      } else socket = connect(address, send)
      let head = '', remaining = 16384
      socket.on('data', (chunk: Buffer) => {
        head += chunk.subarray(0,remaining + 1).toString('latin1')
        while (true) {
          const stop = head.indexOf('\r\n\r\n')
          if (stop < 0) return head.length > remaining ? finish('network') : undefined
          if (stop + 4 > remaining) return finish('network')
          const lines = head.slice(0,stop).split('\r\n')
          const code = Number(/^HTTP\/1\.[01] (\d{3})\b/.exec(lines[0])?.[1])
          if (code >= 100 && code < 200 && code !== 101) {
            remaining -= stop + 4
            head = head.slice(stop + 4)
            continue
          }
          if (!(code >= 200 && code < 600)) return finish('network')
          const retry = lines.find((line) => /^retry-after:/i.test(line))
          return finish(code < 300 ? undefined : 'http', code, retry && code >= 400 ? retryAfter(retry.slice(12).trim(), Date.now()) : undefined)
        }
      })
      socket.on('error', (e: NodeJS.ErrnoException) => finish(handshake && !['ECONNREFUSED','ETIMEDOUT','ENETUNREACH','EHOSTUNREACH','ECONNRESET'].includes(e.code ?? '') ? 'tls' : 'network'))
      socket.on('close', () => finish('network'))
    }
    run().catch((e) => finish(e.message === 'blocked' ? 'blocked' : handshake ? 'tls' : 'network'))
  })
}
