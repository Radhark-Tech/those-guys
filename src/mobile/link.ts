// The phone's line to its computer: its key (kept in IndexedDB, never extractable), the paired computer's device id,
// the socket to the relay that served this page, the encrypted channel (shared/phone.ts), calls by id and events.
import { Inbox, newIdentity, phoneHandshake, type Channel, type Identity } from '../../shared/phone'
import { fromWire, toWire } from '../../shared/wire'
import { t } from '../../shared/i18n'

export type LinkState =
  | { s: 'unpaired' }
  | { s: 'connecting' }
  | { s: 'pairing'; code: string }
  | { s: 'online' }
  | { s: 'offline' }
  | { s: 'denied' }

/** A pairing link's fragment: #<deviceId>.<secret>. */
export const PAIR = /#([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{16,})$/

interface Saved { key: CryptoKey; pub: Uint8Array; deviceId?: string }

// ---- IndexedDB: one record ---------------------------------------------------------------------------------------

const db = () =>
  new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open('tg-phone', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('kv')
    r.onsuccess = () => ok(r.result)
    r.onerror = () => no(r.error)
  })
async function kv<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await db()
  return new Promise((ok, no) => {
    const r = f(d.transaction('kv', mode).objectStore('kv'))
    r.onsuccess = () => ok(r.result as T)
    r.onerror = () => no(r.error)
  })
}
const load = () => kv<Saved | undefined>('readonly', (s) => s.get('me'))
const store = (v: Saved) => kv('readwrite', (s) => s.put(v, 'me'))

async function identity(): Promise<Saved> {
  const have = await load()
  if (have) return have
  const id = await newIdentity(false)
  const saved = { key: id.key, pub: id.pub }
  await store(saved)
  return saved
}

/** A name for this phone in the computer's list. */
function phoneName() {
  const ua = navigator.userAgent
  return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? (ua.match(/;\s*([^;)]+)\s+Build\//)?.[1] ?? 'Android') : 'Phone'
}

// ---- the link ----------------------------------------------------------------------------------------------------

type Listener = (ch: string, payload: any) => void

export function createLink() {
  let state: LinkState = { s: 'connecting' }
  const watchers = new Set<(s: LinkState) => void>()
  const listeners = new Set<Listener>()
  const waiting = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>()
  let ws: WebSocket | null = null
  let ch: Channel | null = null
  let n = 0
  let tries = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let me: Saved
  let pair: { secret: string; name: string } | undefined

  const setState = (s: LinkState) => ((state = s), watchers.forEach((f) => f(s)))
  const fail = (why: string) => {
    for (const w of waiting.values()) w.no(new Error(why))
    waiting.clear()
  }

  async function start() {
    me = await identity()
    // a pairing link: #<deviceId>.<secret>; the fragment never reached the relay, and leaves the address bar now
    const m = location.hash.match(PAIR)
    if (m) {
      history.replaceState(null, '', location.pathname)
      // any page can hold a link like this: one that would leave the computer this phone is paired with asks first
      if (me.deviceId && me.deviceId !== m[1] && !confirm(t('This link pairs the phone with a different computer. Continue only if you just scanned the code on that computer’s screen.'))) return connect()
      if (me.deviceId !== m[1]) {
        me = { ...me, deviceId: m[1] }
        await store(me)
      }
      pair = { secret: m[2], name: phoneName() }
    }
    if (!me.deviceId) return setState({ s: 'unpaired' })
    connect()
  }

  function connect() {
    clearTimeout(timer)
    if (!me.deviceId) return
    if (state.s !== 'online') setState({ s: 'connecting' })
    const sock = (ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/p/${me.deviceId}`))
    sock.binaryType = 'arraybuffer'
    const inbox = new Inbox()
    let q: Promise<unknown> = Promise.resolve()
    let gone = false // the relay's word that the computer isn't connected (a proxy may drop the close code)
    heard = Date.now()
    sock.onmessage = (e) => {
      heard = Date.now()
      if (typeof e.data === 'string') return void (gone ||= e.data === 'offline')
      const b = new Uint8Array(e.data as ArrayBuffer)
      if (!ch) return inbox.push(b)
      take(b, ch)
    }
    const take = (b: Uint8Array, c: Channel) => {
      q = q.then(async () => {
        let m: any
        try {
          m = await c.open(b)
        } catch {
          return sock.close()
        }
        if (m === undefined) return
        m = fromWire(m)
        if (typeof m.ev === 'string') listeners.forEach((f) => { try { f(m.ev, m.p) } catch (err) { console.error(err) } })
        else if (typeof m.i === 'number') {
          const w = waiting.get(m.i)
          waiting.delete(m.i)
          if (m.e !== undefined) w?.no(new Error(String(m.e)))
          else w?.ok(m.v)
        }
      })
    }
    let refused = false
    sock.onclose = (e) => {
      inbox.close()
      if (sock !== ws) return
      ws = null
      ch = null
      fail('Disconnected')
      if (refused) return
      setState({ s: e.code === 4004 || gone ? 'offline' : 'connecting' })
      timer = setTimeout(connect, Math.min(15_000, 500 * 2 ** tries++))
    }
    sock.onopen = async () => {
      try {
        const id: Identity = { key: me.key, pub: me.pub }
        const c = await phoneHandshake({ inbox, send: (b) => sock.send(b as BufferSource) }, id, me.deviceId!, pair, (code) => setState({ s: 'pairing', code }))
        if (sock !== ws) return
        pair = undefined
        ch = c
        for (const b of inbox.drain()) take(b, c) // came in right behind the handshake
        tries = 0
        setState({ s: 'online' })
        listeners.forEach((f) => f('link:online', null))
      } catch (err) {
        if (String((err as Error)?.message) === 'denied') {
          refused = true
          pair = undefined
          setState({ s: 'denied' })
        }
        sock.close()
      }
    }
  }

  // A socket can die silently (the phone locked, a network change, the relay restarted): ping the relay, and start over
  // when nothing has come back for a while.
  let heard = 0, left = 0
  const restart = () => {
    const old = ws
    ws = null
    ch = null
    fail('Disconnected')
    try { old?.close() } catch { /* already gone */ }
    tries = 0
    connect()
  }
  setInterval(() => {
    if (!ws || document.visibilityState !== 'visible') return
    if (ws.bufferedAmount < left) heard = Date.now() // still sending a big file, with the pings queued behind it
    left = ws.bufferedAmount
    if (Date.now() - heard > 45_000) return restart()
    if (ws.readyState === 1) ws.send('ping')
  }, 15_000)
  // back from the background (the lock screen): check at once rather than trust a socket that may be long dead
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !me?.deviceId || state.s === 'denied') return
    if (!ws) return void ((tries = 0), connect())
    if (ws.readyState !== 1) return restart()
    const asked = Date.now()
    const sock = ws
    const queued = sock.bufferedAmount
    sock.send('ping')
    setTimeout(() => sock === ws && heard < asked && !(sock.bufferedAmount < queued) && restart(), 4000) // the queue got shorter: it is sending, and the ping waits its turn
  })

  return {
    start,
    state: () => state,
    watch: (f: (s: LinkState) => void) => (watchers.add(f), () => void watchers.delete(f)),
    on: (f: Listener) => (listeners.add(f), () => void listeners.delete(f)),
    retry: () => ((tries = 0), connect()),
    async call<T = any>(c: string, ...a: unknown[]): Promise<T> {
      const channel = ch
      const sock = ws
      if (!channel || !sock) throw new Error('Not connected')
      const i = ++n
      const reply = new Promise<T>((ok, no) => waiting.set(i, { ok: ok as (v: unknown) => void, no }))
      for (const f of await channel.seal(toWire({ i, c, a }))) sock.send(f as BufferSource)
      return reply
    },
  }
}
export type Link = ReturnType<typeof createLink>
