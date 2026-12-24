/**
 * Phone access, the computer's end: one outbound socket to the relay, an end-to-end encrypted session per phone
 * (shared/phone.ts), and a short list of calls a phone may make. No port is opened here.
 *
 * A paired phone can prompt agents and answer their permission prompts: that is running code as the user. The list
 * below narrows what a phone reaches (no shells, files, git, settings), it is not a sandbox.
 */
import { getCACertificates, rootCertificates } from 'node:tls'
import { Inbox, PAIR_MS, b64, desktopHandshake, deviceIdOf, exportIdentity, importIdentity, newIdentity, phoneIdOf, randomBytes, relayProof, type Channel, type Identity } from '../shared/phone'
import { ARGS, badArgs, type CallName } from '../shared/api'
import { fromWire, toWire } from '../shared/wire'
import type { ChatMeta, LogEntry, Project } from '../shared/types'

export interface PhoneDevice { id: string; name: string; pub: string; added: number; seen?: number }
export interface PhoneFile { identity?: string; devices: PhoneDevice[] }
export interface PhoneState {
  on: boolean
  relay: string
  status: 'off' | 'connecting' | 'online' | 'offline' | 'error'
  error?: string
  deviceId?: string
  /** The pairing link the QR code shows, while it lasts. */
  link?: { url: string; until: number }
  /** A phone that used the link, waiting on the person here: they compare `code` with the phone's. */
  pending?: { reqId: string; name: string; code: string }
  devices: (PhoneDevice & { live: boolean })[]
}
export interface RemoteFile { pid: string; name: string; ts: number; size: number }
export interface RemoteChat { id: string; projectId: string; title: string; busy: boolean; needs: boolean; done: boolean; doing?: string; at: number }

/** How often the computer pings the relay; silence for 2.5 of these means the socket is dead. */
export const HEARTBEAT = 20_000

export interface RemoteAccount { id: string; label: string; provider: string; models: { id: string; label: string; efforts: string[] }[] }

export interface PhoneDeps {
  read: () => PhoneFile
  write: (f: PhoneFile) => void
  seal: (s: string) => Promise<string>
  unseal: (s: string) => Promise<string>
  /** An existing call, as the window would make it (arguments checked by ARGS first). */
  call: (name: CallName, args: unknown[]) => Promise<unknown>
  projects: () => Pick<Project, 'id' | 'name' | 'color'>[]
  chats: () => RemoteChat[]
  /** The person's name, for the phone's greeting. */
  me?: () => string
  /** What agents saved for the user (Artifacts), newest first. */
  files: () => RemoteFile[]
  newChat: (projectId: string, text: string, images: string[]) => Promise<ChatMeta>
  saveImage: (projectId: string, data: Uint8Array, ext: string) => string
  /** Done (stopped, a ✓ in the sidebar) or picked back up. */
  done?: (id: string, done: boolean) => void
  /** The person's picture from a connected Google account: a data URL, '' for none. */
  photo?: () => string
  /** The computer's theme, which the phone follows unless it picked its own. */
  look?: () => { mode: 'auto' | 'light' | 'dark'; light?: string; dark?: string }
  /** The agent accounts and their models, for the phone's model picker. */
  models?: () => RemoteAccount[]
  /** Puts the computer to sleep or shuts it down. */
  power?: (what: 'sleep' | 'shutdown') => void
  asset: (url: string) => Promise<Uint8Array | null>
  /** The Settings section follows this. */
  changed: (s: PhoneState) => void
  log: (what: string) => void
  socket?: (url: string) => WebSocket
  /** Tests: a shorter heartbeat. */
  heartbeat?: number
}

/** Passed straight to the window's own handlers. */
export const PASS = new Set<CallName>(['chats:get', 'chats:send', 'chats:steer', 'chats:interrupt', 'chats:permission', 'chats:answer', 'chats:plan', 'chats:model', 'limits:get', 'limits:refresh', 'meetings:list', 'meetings:get', 'tasks:list', 'tasks:issues', 'tasks:mark', 'tasks:edit', 'meetings:done'])
/** Events a phone hears; `chat:entry` only for the chat it watches, or when a chat needs someone or ends a turn. */
const EVENTS = new Set(['look:changed', 'limits', 'chat:busy', 'chat:meta', 'chat:error', 'chat:reload', 'quick:changed', 'meetings:changed'])
/** The largest file a phone opens: it crosses in 256 KiB records. */
const MAX_ASSET = 40 * 1024 * 1024
const LOUD: LogEntry['t'][] = ['permission', 'question', 'plan', 'permission_done', 'question_done', 'plan_done', 'turn_end', 'error']

/** A relay address the app connects to: HTTPS, or plain HTTP on this computer (a relay run locally to try it). */
export const validRelay = (u: string) => /^(https:\/\/[^\s/#?@]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/?$/.test(u)
/** Bun trusts only its bundled CAs: add the system's (Keychain), so a relay behind a locally trusted certificate (mkcert, a company CA) connects. */
let cas: string[] | undefined
const trusted = () => (cas ??= [...rootCertificates, ...getCACertificates('system')])
const wsUrl = (relay: string) => relay.replace(/\/$/, '').replace(/^http/, 'ws') + '/d'

interface Session { sid: string; inbox: Inbox; ch?: Channel; phone?: string; watch?: string; inq: Promise<unknown>; outq: Promise<unknown> }

export function createPhone(deps: PhoneDeps) {
  let on = false
  let relay = ''
  let status: PhoneState['status'] = 'off'
  let error: string | undefined
  let me: Identity | null = null
  let deviceId: string | undefined
  let ws: WebSocket | null = null
  let tries = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let beat: ReturnType<typeof setInterval> | undefined
  let pairing: { secret: string; until: number } | null = null
  let pending: { reqId: string; name: string; code: string; answer: (ok: boolean) => void } | null = null
  const sessions = new Map<string, Session>()
  const enc = new TextEncoder()
  const dec = new TextDecoder()

  const file = () => deps.read()
  const state = (): PhoneState => {
    const live = new Set([...sessions.values()].flatMap((s) => (s.ch && s.phone ? [s.phone] : [])))
    return {
      on,
      relay,
      status,
      ...(error ? { error } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(pairing && pairing.until > Date.now() && deviceId ? { link: { url: `${relay.replace(/\/$/, '')}/#${deviceId}.${pairing.secret}`, until: pairing.until } } : {}),
      ...(pending ? { pending: { reqId: pending.reqId, name: pending.name, code: pending.code } } : {}),
      devices: file().devices.map((d) => ({ ...d, live: live.has(d.id) })),
    }
  }
  const changed = () => deps.changed(state())
  const setStatus = (s: PhoneState['status'], why?: string) => ((status = s), (error = why), changed())

  async function identity(): Promise<Identity> {
    if (me) return me
    const f = file()
    if (f.identity) me = await importIdentity(await deps.unseal(f.identity))
    else {
      me = await newIdentity(true)
      deps.write({ ...file(), identity: await deps.seal(await exportIdentity(me)) })
    }
    deviceId = await deviceIdOf(me.pub)
    return me
  }

  // ---- the relay socket --------------------------------------------------------------------------------------------

  async function connect() {
    clearTimeout(timer)
    if (!on) return
    if (!validRelay(relay)) return setStatus('error', 'Set a relay address (https://…).')
    let id: Identity
    try {
      id = await identity()
    } catch (err) {
      return setStatus('error', `Could not read this computer's key: ${String((err as Error)?.message ?? err)}`)
    }
    if (!on) return
    setStatus('connecting')
    const sock = (ws = deps.socket ? deps.socket(wsUrl(relay)) : new WebSocket(wsUrl(relay), { tls: { ca: trusted() } } as never))
    sock.binaryType = 'arraybuffer'
    // A relay that went away without closing (its revision deleted, this Mac asleep, a new network) leaves the socket
    // open and silent: ping it, and start over when nothing has come back for a while.
    let heard = Date.now()
    clearInterval(beat)
    beat = setInterval(() => {
      if (sock !== ws) return clearInterval(beat)
      if (Date.now() - heard > (deps.heartbeat ?? HEARTBEAT) * 2.5) return dead()
      if (sock.readyState === 1) sock.send(JSON.stringify({ t: 'ping' }))
    }, deps.heartbeat ?? HEARTBEAT)
    const gone = () => {
      ws = null
      clearInterval(beat)
      for (const s of sessions.values()) s.inbox.close()
      sessions.clear()
      if (!on) return
      setStatus('offline')
      timer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** tries++))
    }
    const dead = () => {
      if (sock !== ws) return
      gone()
      try { sock.close() } catch { /* already gone */ }
    }
    sock.onmessage = (e) => {
      if (sock !== ws) return
      heard = Date.now()
      if (typeof e.data === 'string') return void control(sock, id, e.data)
      const bytes = new Uint8Array(e.data as ArrayBuffer)
      const s = sessions.get(dec.decode(bytes.subarray(0, 8)))
      if (s) incoming(s, bytes.subarray(8))
    }
    sock.onclose = () => {
      if (sock === ws) gone()
    }
    sock.onerror = () => {}
  }

  async function control(sock: WebSocket, id: Identity, text: string) {
    let c: { t?: string; nonce?: string; sid?: string }
    try { c = JSON.parse(text) } catch { return }
    if (!c || typeof c !== 'object') return
    if (c.t === 'challenge' && c.nonce) sock.send(JSON.stringify({ t: 'hello', pub: b64(id.pub), sig: await relayProof(id, c.nonce) }))
    else if (c.t === 'ready') ((tries = 0), setStatus('online'))
    else if (c.t === 'open' && c.sid) open(c.sid, id)
    else if (c.t === 'close' && c.sid) drop(c.sid, false)
  }

  const frame = (sid: string, b: Uint8Array) => {
    const out = new Uint8Array(8 + b.length)
    out.set(enc.encode(sid))
    out.set(b, 8)
    ws?.send(out)
  }
  function drop(sid: string, tellRelay: boolean) {
    const s = sessions.get(sid)
    if (!s) return
    sessions.delete(sid)
    s.inbox.close()
    if (tellRelay) ws?.send(JSON.stringify({ t: 'close', sid }))
    if (s.ch) changed()
  }

  function open(sid: string, id: Identity) {
    if (sessions.size >= 16) return void ws?.send(JSON.stringify({ t: 'close', sid }))
    const s: Session = { sid, inbox: new Inbox(), inq: Promise.resolve(), outq: Promise.resolve() }
    sessions.set(sid, s)
    desktopHandshake({ inbox: s.inbox, send: (b) => frame(sid, b) }, id, { known: (pub) => file().devices.some((d) => d.pub === b64(pub)), pair: askToPair })
      .then(async ({ channel, phone }) => {
        if (sessions.get(sid) !== s) return
        const phoneId = await phoneIdOf(phone)
        if (sessions.get(sid) !== s) return
        const f = file()
        // forgotten while it was connecting: forget() found no session of its to drop
        if (!f.devices.some((d) => d.id === phoneId)) return drop(sid, true)
        s.ch = channel
        s.phone = phoneId
        ws?.send(JSON.stringify({ t: 'ok', sid })) // the relay keeps its place when others crowd in
        deps.write({ ...f, devices: f.devices.map((d) => (d.id === s.phone ? { ...d, seen: Date.now() } : d)) })
        changed()
      })
      .catch((err) => {
        deps.log(`phone handshake: ${String(err?.message ?? err)}`)
        drop(sid, true)
      })
  }

  /** An unknown phone came with the QR secret: once only, and the person here confirms. */
  async function askToPair(pub: Uint8Array, offer: { secret: string; name: string }, code: string): Promise<boolean> {
    const p = pairing
    if (!p || p.until < Date.now() || offer.secret !== p.secret || pending) return false
    pairing = null // single use, whatever the answer
    const ok = await new Promise<boolean>((answer) => {
      pending = { reqId: b64(randomBytes(9)), name: offer.name || 'Phone', code, answer }
      changed()
      setTimeout(() => answer(false), PAIR_MS)
    })
    pending = null
    if (ok) {
      const id = await phoneIdOf(pub)
      const f = file()
      deps.write({ ...f, devices: [...f.devices.filter((d) => d.id !== id), { id, name: offer.name || 'Phone', pub: b64(pub), added: Date.now() }] })
    }
    changed()
    return ok
  }

  // ---- messages ----------------------------------------------------------------------------------------------------

  function incoming(s: Session, b: Uint8Array) {
    if (!s.ch) return s.inbox.push(b)
    const ch = s.ch
    s.inq = s.inq.then(async () => {
      let msg: unknown
      try {
        msg = await ch.open(b)
      } catch {
        return drop(s.sid, true) // tampered or out of order: the phone reconnects with a fresh handshake
      }
      if (msg !== undefined) void answer(s, fromWire(msg) as { i?: number; c?: string; a?: unknown[] })
    })
  }

  function post(s: Session, msg: unknown) {
    const ch = s.ch
    if (!ch) return
    s.outq = s.outq.then(async () => {
      for (const f of await ch.seal(toWire(msg))) if (sessions.get(s.sid) === s) frame(s.sid, f)
    }).catch(() => {})
  }

  async function answer(s: Session, m: { i?: number; c?: string; a?: unknown[] }) {
    if (typeof m?.i !== 'number' || typeof m.c !== 'string' || !Array.isArray(m.a)) return
    try {
      post(s, { i: m.i, v: await run(s, m.c, m.a) })
    } catch (err) {
      post(s, { i: m.i, e: String((err as Error)?.message ?? err) })
    }
  }

  const str = (v: unknown, max = 200_000): v is string => typeof v === 'string' && v.length <= max
  const strs = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 20 && v.every((x) => str(x, 300))

  async function run(s: Session, name: string, args: unknown[]): Promise<unknown> {
    if (PASS.has(name as CallName)) return deps.call(name as CallName, args)
    switch (name) {
      case 'chats:image': {
        const bad = badArgs(ARGS['chats:image'], args)
        if (bad) throw new Error(`chats:image: ${bad}`)
        const [pid, data, ext] = args as [string, Uint8Array, string]
        if (data.length > 20 * 1024 * 1024) throw new Error('chats:image: too big')
        if (!deps.projects().some((p) => p.id === pid)) throw new Error('chats:image: unknown project')
        return deps.saveImage(pid, data, ext)
      }
      case 'remote:chats':
        return { projects: deps.projects(), chats: deps.chats(), me: deps.me?.() ?? '', look: deps.look?.() }
      case 'remote:files':
        return deps.files()
      case 'remote:photo':
        return deps.photo?.() ?? ''
      case 'remote:models':
        return deps.models?.() ?? []
      case 'remote:newChat': {
        const [pid, text, images] = args
        if (!str(pid, 200) || !str(text) || !text.trim() || (images !== undefined && !strs(images))) throw new Error('remote:newChat: bad arguments')
        if (!deps.projects().some((p) => p.id === pid)) throw new Error('remote:newChat: unknown project')
        return deps.newChat(pid, text, images ?? [])
      }
      case 'remote:asset': {
        const [url] = args
        if (!str(url, 2000) || !/^tg-asset:\/\/(img|out|meet)\//.test(url)) throw new Error('remote:asset: not allowed')
        const bytes = await deps.asset(url)
        if (bytes && bytes.length > MAX_ASSET) throw new Error('remote:asset: too big for the phone')
        return bytes
      }
      case 'remote:done': {
        const [id, done] = args
        if (!str(id, 200) || typeof done !== 'boolean') throw new Error('remote:done: bad arguments')
        if (!deps.chats().some((c) => c.id === id)) throw new Error('remote:done: unknown chat')
        return void deps.done?.(id, done)
      }
      case 'remote:power': {
        const [what] = args
        if (what !== 'sleep' && what !== 'shutdown') throw new Error('remote:power: bad arguments')
        if (!deps.power) throw new Error('remote:power: not supported')
        setTimeout(() => deps.power!(what), 500) // the answer reaches the phone before the link drops
        return null
      }
      case 'remote:watch': {
        const [id] = args
        if (id !== undefined && !str(id, 200)) throw new Error('remote:watch: bad arguments')
        s.watch = id
        return null
      }
    }
    throw new Error(`${name}: not available from a phone`)
  }

  /** From chats.send: what phones hear. */
  function event(ch: string, payload: any) {
    if (!sessions.size) return
    // only that the theme changed: the rest of prefs stays on the computer
    if (ch === 'prefs:changed' && payload && ['theme', 'lightTheme', 'darkTheme'].some((k) => k in payload)) return event('look:changed', null)
    for (const s of sessions.values()) {
      if (!s.ch) continue
      if (EVENTS.has(ch) || (ch === 'chat:entry' && (payload?.chatId === s.watch || LOUD.includes(payload?.entry?.t)))) post(s, { ev: ch, p: payload })
    }
  }

  // ---- what the desktop's Settings call ----------------------------------------------------------------------------

  return {
    state,
    event,
    /** Applies the prefs: on/off and the relay address. */
    configure(next: { on: boolean; relay: string }) {
      const restart = next.on !== on || next.relay !== relay
      on = next.on
      relay = next.relay
      if (!restart) return
      clearTimeout(timer)
      clearInterval(beat)
      const old = ws
      ws = null
      old?.close()
      for (const s of sessions.values()) s.inbox.close()
      sessions.clear()
      pairing = null
      pending?.answer(false)
      tries = 0
      if (on) void connect()
      else setStatus('off')
    },
    /** A fresh pairing link, for PAIR_MS. */
    async pair(): Promise<PhoneState> {
      if (!on) throw new Error('Phone access is off')
      await identity()
      pairing = { secret: b64(randomBytes(16)), until: Date.now() + PAIR_MS }
      setTimeout(changed, PAIR_MS + 50) // the QR goes away
      changed()
      return state()
    },
    confirm(reqId: string, ok: boolean) {
      if (pending?.reqId === reqId) pending.answer(ok)
    },
    forget(id: string) {
      const f = file()
      deps.write({ ...f, devices: f.devices.filter((d) => d.id !== id) })
      for (const s of [...sessions.values()]) if (s.phone === id) drop(s.sid, true)
      changed()
    },
    stop() {
      on = false
      clearTimeout(timer)
      ws?.close()
      ws = null
    },
  }
}
export type Phone = ReturnType<typeof createPhone>
