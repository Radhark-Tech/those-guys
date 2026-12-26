/**
 * The Phone access relay: pairs a desktop's socket with its phones' sockets and forwards bytes it cannot read (see
 * shared/phone.ts). It stores nothing. Serves the phone page too.
 *
 *   /d               a desktop: answers the challenge by signing it, then is reachable by its device id
 *   /p/<deviceId>    a phone: closed with 4004 when that desktop isn't connected
 *
 * Between relay and desktop, text frames are control ({t:'open'|'close', sid}) and binary frames are
 * an 8-byte session id followed by the phone's bytes. The desktop answers {t:'ok', sid} for a phone it let in.
 */
import { b64, checkRelayProof, deviceIdOf, randomBytes, unb64 } from '../shared/phone'

export const MAX_FRAME = 300 * 1024 // a 256 KiB record plus its overhead
const MAX_PHONES = 8
/** Open sockets from one address; 0 for no limit (a proxy in front that hides the addresses). */
const MAX_PER_IP = 200
const PROOF_MS = 10_000 // a desktop socket proves its device id within this
const RATE = 400 // frames per second per socket, averaged over 2 s

type Data =
  | { kind: 'desktop'; nonce: string; deviceId?: string; rate: Rate; ip: string; closed?: boolean; late?: ReturnType<typeof setTimeout> }
  /** `ok`: its computer let it in. */
  | { kind: 'phone'; deviceId: string; sid: string; rate: Rate; ip: string; ok?: boolean }
interface Rate { at: number; n: number }
// The few pieces of Bun's server this uses (the app's typecheck has no Bun types).
interface Sock { data: Data; send(m: string | Uint8Array): unknown; close(code?: number, reason?: string): void }
interface Server { upgrade(req: Request, o: { data: Data }): boolean; requestIP?(req: Request): { address: string } | null }
interface Handlers {
  maxPayloadLength: number
  idleTimeout: number
  sendPings: boolean
  backpressureLimit: number
  closeOnBackpressureLimit: boolean
  open(ws: Sock): void
  message(ws: Sock, msg: string | ArrayBuffer | Uint8Array): unknown
  close(ws: Sock): void
}

const SID = 8
const enc = new TextEncoder()
const dec = new TextDecoder()

export function createRelay(opts: { static?: (path: string) => Response | null | Promise<Response | null>; maxPerIp?: number; proofMs?: number } = {}) {
  const maxPerIp = opts.maxPerIp ?? MAX_PER_IP
  const ips = new Map<string, number>() // address → its open sockets
  const desktops = new Map<string, Sock>()
  const phones = new Map<string, Map<string, Sock>>() // device id → sid → socket

  const tooFast = (r: Rate) => {
    const now = Date.now()
    if (now - r.at > 2000) ((r.at = now), (r.n = 0))
    return ++r.n > RATE * 2
  }
  // Cloud Run's front end drops close codes (the phone sees 1006), so the reason also goes as a text frame first.
  const offline = (ws: Sock) => (ws.send('offline'), ws.close(4004, 'computer offline'))
  const dropPhones = (id: string) => {
    for (const p of phones.get(id)?.values() ?? []) offline(p)
    phones.delete(id)
  }

  /** Forgets a phone's socket and tells its computer. */
  const leave = (ws: Sock) => {
    const d = ws.data
    if (d.kind !== 'phone') return
    const mine = phones.get(d.deviceId)
    if (mine?.get(d.sid) !== ws) return
    mine.delete(d.sid)
    if (!mine.size) phones.delete(d.deviceId)
    desktops.get(d.deviceId)?.send(JSON.stringify({ t: 'close', sid: d.sid }))
  }

  const fetch = async (req: Request, server: Server) => {
    const url = new URL(req.url)
    if (url.pathname === '/health') return new Response('ok')
    const rate = { at: Date.now(), n: 0 }
    // the last address is the one the proxy in front added; those before it are the client's own word
    const ip = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || server.requestIP?.(req)?.address || ''
    const crowded = () => maxPerIp > 0 && (ips.get(ip) ?? 0) >= maxPerIp
    if (url.pathname === '/d') {
      if (crowded()) return new Response('too many connections', { status: 429 })
      if (server.upgrade(req, { data: { kind: 'desktop', nonce: b64(randomBytes(16)), rate, ip } })) return undefined
      return new Response('upgrade required', { status: 426 })
    }
    const p = url.pathname.match(/^\/p\/([A-Za-z0-9_-]{22})$/)
    if (p) {
      if (crowded()) return new Response('too many connections', { status: 429 })
      if (server.upgrade(req, { data: { kind: 'phone', deviceId: p[1], sid: b64(randomBytes(6)), rate, ip } })) return undefined
      return new Response('upgrade required', { status: 426 })
    }
    return (await opts.static?.(url.pathname)) ?? new Response('not found', { status: 404 })
  }

  const websocket: Handlers = {
    maxPayloadLength: MAX_FRAME,
    idleTimeout: 120,
    sendPings: true,
    // What waits here for a socket slower than the other end: a whole message (64 MB, Channel.open). Past the limit Bun drops frames without a word (from 16 MB, by default), and the message never ends.
    backpressureLimit: 64 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      const d = ws.data
      ips.set(d.ip, (ips.get(d.ip) ?? 0) + 1)
      if (d.kind === 'desktop') {
        d.late = setTimeout(() => ws.close(4003, 'no proof'), opts.proofMs ?? PROOF_MS)
        return void ws.send(JSON.stringify({ t: 'challenge', nonce: d.nonce }))
      }
      const desk = desktops.get(d.deviceId)
      const mine = phones.get(d.deviceId) ?? new Map<string, Sock>()
      // Not at once: a proxy in front (Cloud Run's) answers 502 when the socket closes before its 101 went out, and the phone never sees the code.
      if (!desk) return void setTimeout(() => offline(ws), 250)
      if (mine.size >= MAX_PHONES) {
        // the oldest its computer hasn't let in makes room: silent sockets can't keep the person's own phone out
        const idle = [...mine.values()].find((p) => p.data.kind === 'phone' && !p.data.ok)
        if (!idle) return void setTimeout(() => ws.close(4029, 'too many phones'), 250)
        leave(idle)
        idle.close(4029, 'too many phones')
      }
      mine.set(d.sid, ws)
      phones.set(d.deviceId, mine)
      desk.send(JSON.stringify({ t: 'open', sid: d.sid }))
    },
    async message(ws, msg) {
     // whatever a client sends, only its own socket closes: a rejection nobody catches would end the process
     try {
      const d = ws.data
      if (tooFast(d.rate)) return ws.close(4029, 'too fast')
      if (d.kind === 'phone') {
        if (typeof msg === 'string') return msg === 'ping' ? void ws.send('pong') : ws.close(4000, 'binary only')
        const desk = desktops.get(d.deviceId)
        if (!desk) return offline(ws)
        const out = new Uint8Array(SID + msg.byteLength)
        out.set(enc.encode(d.sid))
        out.set(new Uint8Array(msg), SID)
        return void desk.send(out)
      }
      if (!d.deviceId) {
        // the first frame: proof of the device id
        try {
          if (typeof msg !== 'string') throw new Error()
          const { t, pub, sig } = JSON.parse(msg)
          const key = unb64(pub)
          if (t !== 'hello' || !(await checkRelayProof(key, d.nonce, sig))) throw new Error()
          d.deviceId = await deviceIdOf(key)
        } catch {
          return ws.close(4003, 'bad proof')
        }
        clearTimeout(d.late)
        if (d.closed) return // it left while its proof was checked: close() has run already
        const old = desktops.get(d.deviceId)
        if (old && old !== ws) (dropPhones(d.deviceId), old.close(4001, 'replaced'))
        desktops.set(d.deviceId, ws)
        return void ws.send(JSON.stringify({ t: 'ready', deviceId: d.deviceId }))
      }
      if (typeof msg === 'string') {
        let c: { t?: string; sid?: string }
        try { c = JSON.parse(msg) } catch { return ws.close(4000, 'bad control') }
        if (!c || typeof c !== 'object') return ws.close(4000, 'bad control')
        const phone = c.sid ? phones.get(d.deviceId)?.get(c.sid) : undefined
        if (c.t === 'close') phone?.close(4003, 'closed by computer')
        else if (c.t === 'ok' && phone?.data.kind === 'phone') phone.data.ok = true
        else if (c.t === 'ping') ws.send(JSON.stringify({ t: 'pong' }))
        return
      }
      const bytes = new Uint8Array(msg)
      phones.get(d.deviceId)?.get(dec.decode(bytes.subarray(0, SID)))?.send(bytes.subarray(SID))
     } catch {
      ws.close(4000, 'bad message')
     }
    },
    close(ws) {
      const d = ws.data
      const left = (ips.get(d.ip) ?? 1) - 1
      if (left > 0) ips.set(d.ip, left)
      else ips.delete(d.ip)
      if (d.kind === 'desktop') {
        d.closed = true
        clearTimeout(d.late)
        if (d.deviceId && desktops.get(d.deviceId) === ws) (desktops.delete(d.deviceId), dropPhones(d.deviceId))
        return
      }
      leave(ws)
    },
  }
  return { fetch, websocket, stats: () => ({ desktops: desktops.size, phones: [...phones.values()].reduce((n, m) => n + m.size, 0) }) }
}
