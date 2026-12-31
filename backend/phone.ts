/**
 * Phone access, the computer's end: one outbound socket to the relay, an end-to-end encrypted session per phone
 * (shared/phone.ts), and a short list of calls a phone may make. No port is opened here.
 *
 * A paired phone can prompt agents and answer their permission prompts: that is running code as the user. The list
 * below narrows what a phone reaches (no shells, files, settings, nor git but for a branch's name), it is not a sandbox.
 */
import type { RemoteBattery } from './battery'
import { getCACertificates, rootCertificates } from 'node:tls'
import { connect as dial, type Socket } from 'node:net'
import { Inbox, PAIR_MS, b64, desktopHandshake, deviceIdOf, exportIdentity, importIdentity, newIdentity, phoneIdOf, randomBytes, relayProof, sealLiveNote, sealPushId, validLiveKey, validPushReg, validRelay, type Channel, type Identity, type LiveState, type PushReg, type PushType, validPushToken } from '../shared/phone'
import { liveNote } from './live'
export { validRelay }
import { t } from '../shared/i18n'
import { ARGS, badArgs, ModelChoiceSchema, type CallName } from '../shared/api'
import { fromWire, toWire } from '../shared/wire'
import type { ChatMeta, LogEntry, ModelChoice, Project } from '../shared/types'
import type { RemoteDay, RemoteUsage } from './day'

/** `push`: how to notify it, as the phone itself registered; never leaves this file but for its token, to the gateway. */
export interface PhoneDevice { id: string; name: string; pub: string; added: number; seen?: number; push?: PushReg }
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
  devices: (Omit<PhoneDevice, 'push'> & { live: boolean })[]
}
export interface RemoteFile { pid: string; name: string; ts: number; size: number }
/** A project closed on the computer, with the chats it keeps. */
export interface RemoteClosed { id: string; name: string; color: string; closedAt: number; chats: { id: string; title: string; at: number }[] }
/** `fav`: a favorite here (its session's star, a Desk chat's pin); missing from a computer that doesn't tell. */
export interface RemoteChat { id: string; projectId: string; title: string; busy: boolean; needs: boolean; done: boolean; doing?: string; at: number; model?: ModelChoice; fav?: boolean }

/** A web server a project runs on this computer. `page`: it answers with a page to look at, not only an API. */
export interface WebApp { port: number; pid: string; page: boolean }

/** What a chat waits on someone for, answered from the phone's inbox with chats:permission, chats:answer or chats:plan. */
export type RemotePrompt = Extract<LogEntry, { t: 'permission' | 'question' | 'plan' }>
export function openPrompts(entries: LogEntry[]): RemotePrompt[] {
  const done = new Set(entries.flatMap((e) => (e.t === 'permission_done' || e.t === 'question_done' || e.t === 'plan_done' ? [e.reqId] : [])))
  return entries.filter((e): e is RemotePrompt => (e.t === 'permission' || e.t === 'plan' || (e.t === 'question' && !e.blocked)) && !done.has(e.reqId))
}

/** The last thing said in a chat (by the person or the agent) that has `q`, cut around it; null when nothing does. `log`: its JSONL. */
export function findSaid(log: string, q: string): string | null {
  const want = q.toLowerCase()
  const raw = JSON.stringify(want).slice(1, -1) // as it is in the file: most lines are ruled out without parsing them
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') // found in the text as written: lower-casing can change its length
  const lines = log.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].toLowerCase().includes(raw)) continue
    let e: LogEntry
    try { e = JSON.parse(lines[i]) } catch { continue }
    if (e.t !== 'user' && e.t !== 'text') continue
    const m = re.exec(e.text)
    if (!m) continue
    const from = Math.max(0, m.index - 40)
    return (from ? '…' : '') + e.text.slice(from, m.index + m[0].length + 100).replace(/\s+/g, ' ').trim()
  }
  return null
}

/** How often the computer pings the relay; silence for 2.5 of these means the socket is dead. */
export const HEARTBEAT = 20_000
/** Between two updates of what the agent does, on a Live Activity. */
const LIVE_EVERY = 15_000

/** `fast`: the model has a fast mode, and whether it is on. */
export interface RemoteAccount { id: string; label: string; provider: string; models: { id: string; label: string; efforts: string[]; about?: string; fast?: boolean }[] }

export interface PhoneDeps {
  read: () => PhoneFile
  write: (f: PhoneFile) => void
  seal: (s: string) => Promise<string>
  unseal: (s: string) => Promise<string>
  /** An existing call, as the window would make it (arguments checked by ARGS first). */
  call: (name: CallName, args: unknown[]) => Promise<unknown>
  projects: () => Pick<Project, 'id' | 'name' | 'color'>[]
  chats: () => RemoteChat[]
  entries?: (id: string) => LogEntry[]
  /** A chat's log as it is on disk (JSONL), for search. */
  chatLog?: (id: string) => Promise<string>
  /** The person's name, for the phone's greeting. */
  me?: () => string
  /** What agents saved for the user (Artifacts), newest first. */
  files: () => RemoteFile[]
  /** Without `model`: the one of the project's last chat. */
  newChat: (projectId: string, text: string, images: string[], model?: ModelChoice) => Promise<ChatMeta>
  /** What the app's Home shows besides the chats: open sessions, today's meetings and the next ones; and what the agents wrote. */
  day?: () => RemoteDay
  usage?: () => Promise<RemoteUsage>
  saveImage: (projectId: string, data: Uint8Array, ext: string) => string
  /** Its path from the project's root. */
  saveFile: (projectId: string, name: string, data: Uint8Array) => string
  /** Done (stopped, a ✓ in the sidebar) or picked back up. */
  done?: (id: string, done: boolean) => void
  favorite?: (id: string, on: boolean) => void
  /** The person's picture from a connected Google account: a data URL, '' for none. */
  photo?: () => string
  /** The computer's theme, which the phone follows unless it picked its own. */
  look?: () => { mode: 'auto' | 'light' | 'dark'; light?: string; dark?: string }
  /** The agent accounts and their models, for the phone's model picker. */
  models?: () => RemoteAccount[]
  /** The closed projects whose folder is still there, the last closed first. */
  closed?: () => RemoteClosed[]
  /** True only when it was still closed and could be reopened. */
  reopen?: (id: string) => boolean
  /** A chat of a closed project stays readable, even when the phone missed the close. */
  archived?: (chatId: string) => boolean
  /** A copy of a chat, to take another way from here. */
  fork?: (id: string) => ChatMeta
  /** What the person wrote before, the newest first. */
  prompts?: () => Promise<string[]>
  /** Fast mode, for the models that have one. */
  fast?: (on: boolean) => Promise<void> | void
  /** Puts the computer to sleep or shuts it down. */
  power?: (what: 'sleep' | 'shutdown') => void
  asset: (url: string) => Promise<Uint8Array | null>
  /** This computer's name, for a phone paired with several. */
  host?: () => string
  /** The push gateway (push/): its status code for one notification. */
  push?: (n: { token: string; type: PushType; id: string } | { token: string; type: 'live'; state: LiveState; note?: string; quiet?: true }) => Promise<number>
  /** The web servers the open projects run now: the only ports a phone can reach. */
  apps?: () => Promise<WebApp[]>
  /** Null for a computer without one. */
  battery?: () => Promise<RemoteBattery | null>
  /** The branch a project's folder is on: '' when detached, null when it isn't a repo. */
  projectBranch?: (projectId: string) => Promise<string | null>
  /** The branch of the folder a chat works in, which can be a worktree: '' when detached, null without git. */
  chatBranch?: (chatId: string) => Promise<string | null>
  /** The Settings section follows this. */
  changed: (s: PhoneState) => void
  log: (what: string) => void
  socket?: (url: string) => WebSocket
  /** Tests: a shorter heartbeat. */
  heartbeat?: number
  /** Tests: how often a Live Activity hears what the agent does. */
  liveEvery?: number
}

/** Passed straight to the window's own handlers. */
export const PASS = new Set<CallName>(['chats:get', 'chats:send', 'chats:steer', 'chats:schedule', 'chats:queue', 'chats:unqueue', 'chats:commands', 'chats:interrupt', 'chats:permission', 'chats:answer', 'chats:plan', 'chats:model', 'limits:get', 'limits:refresh', 'meetings:list', 'meetings:get', 'tasks:list', 'tasks:issues', 'tasks:mark', 'tasks:edit', 'meetings:done'])
/** Events a phone hears; `chat:entry` only for the chat it watches, or when a chat needs someone or ends a turn. */
const EVENTS = new Set(['look:changed', 'limits', 'chat:busy', 'chat:meta', 'chat:error', 'chat:reload', 'quick:changed', 'meetings:changed', 'day:changed', 'favorites:changed'])
/** The largest file a phone opens: it crosses in 256 KiB records. */
export const MAX_ASSET = 40 * 1024 * 1024
/** Connections a phone's web app preview may have open at once. */
const MAX_PIPES = 48
/** Before a pipe reads on: the frames sent this second, and the bytes the relay socket hasn't taken yet. The relay closes a socket over 400 frames a second (relay.ts), and one socket carries every phone. */
const PIPE_FRAMES = 200
const PIPE_BUFFER = 4 * 1024 * 1024
const LOUD: LogEntry['t'][] = ['permission', 'question', 'plan', 'permission_done', 'question_done', 'plan_done', 'turn_end', 'error']

/** Bun trusts only its bundled CAs: add the system's (Keychain), so a relay behind a locally trusted certificate (mkcert, a company CA) connects. */
let cas: string[] | undefined
const trusted = () => (cas ??= [...rootCertificates, ...getCACertificates('system')])
const wsUrl = (relay: string) => relay.replace(/\/$/, '').replace(/^http/, 'ws') + '/d'

interface Live { token: string; key?: string; sealed: Promise<string | undefined>; sent: Promise<unknown> }
interface Session { sid: string; inbox: Inbox; ch?: Channel; phone?: string; watch?: string; inq: Promise<unknown>; outq: Promise<unknown>; ports: Set<number>; pipes: Map<number, Socket>; search?: number }

export function createPhone(deps: PhoneDeps) {
  let on = false
  let relay = ''
  let status: PhoneState['status'] = 'off'
  let error: string | undefined
  let identityReady: Promise<Identity> | undefined
  let generation = 0
  let deviceId: string | undefined
  let ws: WebSocket | null = null
  let tries = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let beat: ReturnType<typeof setInterval> | undefined
  let pairing: { secret: string; until: number } | null = null
  let branches: Promise<Record<string, string>> | undefined // one round of git at a time, however many phones and screens ask
  let pending: { reqId: string; name: string; code: string; from: Session; answer: (ok: boolean) => void } | null = null
  const sessions = new Map<string, Session>()
  /** Live Activities, by phone and chat: the token, the key for what they say besides one word (none: an older app), and what is being sealed and pushed. Not kept: a phone gives them again each time it connects. */
  const live = new Map<string, Map<string, Live>>()
  /** Pushes the gateway hasn't answered yet. */
  const pushing = new Set<Promise<unknown>>()
  const underway = <T>(p: Promise<T>) => (pushing.add(p), void p.finally(() => pushing.delete(p)), p)
  /** When a chat's Live Activities last heard what it does, what that was, and the timer for the next. */
  const told = new Map<string, { at: number; note?: string; timer?: ReturnType<typeof setTimeout> }>()
  /** Lets go of what a session held. */
  const bye = (s: Session) => {
    if (pending?.from === s) pending.answer(false) // it gave up: the question here goes too, or it would keep the next code out
    s.inbox.close()
    for (const p of s.pipes.values()) p.destroy()
    s.pipes.clear()
  }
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
      devices: file().devices.map(({ push: _, ...d }) => ({ ...d, live: live.has(d.id) })),
    }
  }
  const changed = () => deps.changed(state())
  const setStatus = (s: PhoneState['status'], why?: string) => ((status = s), (error = why), changed())

  // Pairing and reconnecting can start together. They must use the same identity, including while the
  // Keychain is still saving it. Let a later attempt try again if that failed.
  const identity = () => (identityReady ??= loadIdentity().catch((err) => { identityReady = undefined; throw err }))
  async function loadIdentity(): Promise<Identity> {
    const f = file()
    const me = f.identity ? await importIdentity(await deps.unseal(f.identity)) : await newIdentity(true)
    if (!f.identity) deps.write({ ...file(), identity: await deps.seal(await exportIdentity(me)) })
    deviceId = await deviceIdOf(me.pub)
    return me
  }

  // ---- the relay socket --------------------------------------------------------------------------------------------

  async function connect() {
    clearTimeout(timer)
    if (!on) return
    const attempt = ++generation
    if (!validRelay(relay)) return setStatus('error', 'Set a relay address (https://…).')
    let id: Identity
    try {
      id = await identity()
    } catch (err) {
      if (!on || attempt !== generation) return
      return setStatus('error', `Could not read this computer's key: ${String((err as Error)?.message ?? err)}`)
    }
    if (!on || attempt !== generation) return
    setStatus('connecting')
    const sock = (ws = deps.socket ? deps.socket(wsUrl(relay)) : new WebSocket(wsUrl(relay), { tls: { ca: trusted() } } as never))
    sock.binaryType = 'arraybuffer'
    // A relay that went away without closing (its revision deleted, this Mac asleep, a new network) leaves the socket
    // open and silent: ping it, and start over when nothing has come back for a while.
    let heard = Date.now(), left = 0
    clearInterval(beat)
    beat = setInterval(() => {
      if (sock !== ws) return clearInterval(beat)
      if (sock.bufferedAmount < left) heard = Date.now() // still sending a big file, with the pings queued behind it (Bun 1.3.2 always says 0, 1.4.4 doesn't)
      left = sock.bufferedAmount
      if (Date.now() - heard > (deps.heartbeat ?? HEARTBEAT) * 2.5) return dead()
      if (sock.readyState === 1) sock.send(JSON.stringify({ t: 'ping' }))
    }, deps.heartbeat ?? HEARTBEAT)
    const gone = () => {
      ws = null
      clearInterval(beat)
      for (const s of sessions.values()) bye(s)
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

  let sent = { at: 0, n: 0 } // frames this second
  /** Until the relay socket has room for what a pipe reads next. */
  const room = async () => {
    while ((Date.now() - sent.at < 1000 && sent.n >= PIPE_FRAMES) || (ws?.bufferedAmount ?? 0) > PIPE_BUFFER) await new Promise((r) => setTimeout(r, 20))
  }
  const frame = (sid: string, b: Uint8Array) => {
    if (Date.now() - sent.at >= 1000) sent = { at: Date.now(), n: 0 }
    sent.n++
    const out = new Uint8Array(8 + b.length)
    out.set(enc.encode(sid))
    out.set(b, 8)
    ws?.send(out)
  }
  function drop(sid: string, tellRelay: boolean) {
    const s = sessions.get(sid)
    if (!s) return
    sessions.delete(sid)
    bye(s)
    if (tellRelay) ws?.send(JSON.stringify({ t: 'close', sid }))
    if (s.ch) changed()
  }

  function open(sid: string, id: Identity) {
    if (sessions.size >= 16) return void ws?.send(JSON.stringify({ t: 'close', sid }))
    const s: Session = { sid, inbox: new Inbox(), inq: Promise.resolve(), outq: Promise.resolve(), ports: new Set(), pipes: new Map() }
    sessions.set(sid, s)
    desktopHandshake({ inbox: s.inbox, send: (b) => frame(sid, b) }, id, { known: (pub) => file().devices.some((d) => d.pub === b64(pub)), pair: (pub, offer, code) => askToPair(s, pub, offer, code) })
      .then(async ({ channel, phone }) => {
        if (sessions.get(sid) !== s) return
        const phoneId = await phoneIdOf(phone)
        if (sessions.get(sid) !== s) return
        const f = file()
        // forgotten while it was connecting: forget() found no session of its to drop
        if (!f.devices.some((d) => d.id === phoneId)) return drop(sid, true)
        s.ch = channel
        s.phone = phoneId
        for (const b of s.inbox.drain()) incoming(s, b) // came in right behind the handshake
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
  async function askToPair(from: Session, pub: Uint8Array, offer: { secret: string; name: string }, code: string): Promise<boolean> {
    const p = pairing
    if (!p || p.until < Date.now() || offer.secret !== p.secret || pending) return false
    pairing = null // single use, whatever the answer
    const ok = await new Promise<boolean>((answer) => {
      pending = { reqId: b64(randomBytes(9)), name: offer.name || 'Phone', code, from, answer }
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
    const wire = toWire(msg) // now: a reply can hold a chat's log itself, and what is added while this waits also goes as events
    s.outq = s.outq.then(async () => {
      for (const f of await ch.seal(wire)) if (sessions.get(s.sid) === s) frame(s.sid, f)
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
    if (PASS.has(name as CallName)) {
      if (['chats:send', 'chats:steer', 'chats:schedule', 'chats:queue', 'chats:unqueue', 'chats:model', 'chats:commands'].includes(name) && deps.archived?.(String(args[0])))
        throw new Error(t('Reopen the project on your computer first.'))
      return deps.call(name as CallName, args)
    }
    switch (name) {
      case 'chats:image': {
        const bad = badArgs(ARGS['chats:image'], args)
        if (bad) throw new Error(`chats:image: ${bad}`)
        const [pid, data, ext] = args as [string, Uint8Array, string]
        if (data.length > 20 * 1024 * 1024) throw new Error('chats:image: too big')
        if (!deps.projects().some((p) => p.id === pid)) throw new Error('chats:image: unknown project')
        return deps.saveImage(pid, data, ext)
      }
      case 'chats:file': {
        const bad = badArgs(ARGS['chats:file'], args)
        if (bad) throw new Error(`chats:file: ${bad}`)
        const [pid, name, data] = args as [string, string, Uint8Array]
        if (data.length > 20 * 1024 * 1024) throw new Error('chats:file: too big')
        if (!name || name.length > 200 || name.includes('\0')) throw new Error('chats:file: bad name')
        if (!deps.projects().some((p) => p.id === pid)) throw new Error('chats:file: unknown project')
        return deps.saveFile(pid, name, data)
      }
      case 'remote:chats':
        return { projects: deps.projects(), chats: deps.chats(), me: deps.me?.() ?? '', host: deps.host?.() ?? '', look: deps.look?.(), v: 6 } // v: 2 has remote:day, remote:usage and a model for a new chat; 3 has chats:file, chats:title, chats:schedule, chats:commands, remote:fork, remote:prompts and remote:fast; 4 has remote:closed and remote:reopen; 5 has chats:queue and chats:unqueue; 6 has remote:branches and remote:branch
      case 'remote:needs':
        return deps.chats().filter((c) => c.needs).map((c) => ({ chat: c.id, prompts: openPrompts(deps.entries?.(c.id) ?? []) })).filter((n) => n.prompts.length)
      case 'remote:search': {
        const [q] = args
        if (args.length !== 1 || !str(q, 200) || q.trim().length < 2) throw new Error('remote:search: bad arguments')
        const hits: { chat: string; said?: string }[] = []
        const mine = (s.search = (s.search ?? 0) + 1) // typed on: this phone's next search ends this one
        for (const c of deps.chats()) {
          const said = findSaid((await deps.chatLog?.(c.id).catch(() => '')) ?? '', q.trim())
          if (said || c.title.toLowerCase().includes(q.trim().toLowerCase())) hits.push({ chat: c.id, ...(said ? { said } : {}) })
          if (hits.length === 50 || sessions.get(s.sid) !== s || s.search !== mine) break
        }
        return hits
      }
      case 'remote:files':
        return deps.files()
      case 'remote:photo':
        return deps.photo?.() ?? ''
      case 'remote:models':
        return deps.models?.() ?? []
      case 'remote:newChat': {
        const [pid, text, images, want] = args
        if (!str(pid, 200) || !str(text) || !text.trim() || (images !== undefined && !strs(images))) throw new Error('remote:newChat: bad arguments')
        if (!deps.projects().some((p) => p.id === pid)) throw new Error('remote:newChat: unknown project')
        if (want == null) return deps.newChat(pid, text, images ?? [])
        const m = ModelChoiceSchema.safeParse(want).data
        const known = m && deps.models?.().find((a) => a.id === m.accountId)?.models.find((x) => x.id === m.model)
        if (!known || (known.efforts.length && !known.efforts.includes(m.effort))) throw new Error('remote:newChat: unknown model')
        return deps.newChat(pid, text, images ?? [], { accountId: m.accountId, model: m.model, effort: m.effort })
      }
      case 'remote:day':
        if (!deps.day) break
        return deps.day()
      case 'remote:usage':
        if (!deps.usage) break
        return deps.usage()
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
      case 'remote:favorite': {
        const [id, on] = args
        if (args.length !== 2 || !str(id, 200) || typeof on !== 'boolean') throw new Error('remote:favorite: bad arguments')
        if (!deps.chats().some((c) => c.id === id)) throw new Error('remote:favorite: unknown chat')
        if (!deps.favorite) throw new Error('remote:favorite: not supported')
        return void deps.favorite(id, on)
      }
      case 'chats:title': {
        const [id, title] = args
        if (args.length !== 2 || !str(id, 200) || !str(title, 140) || !title.trim()) throw new Error('chats:title: bad arguments')
        if (!deps.chats().some((c) => c.id === id)) throw new Error('chats:title: unknown chat')
        return deps.call('chats:title', [id, title.trim().replace(/\s+/g, ' ')]) // one line: it names a row
      }
      case 'remote:fork': {
        const [id] = args
        if (args.length !== 1 || !str(id, 200)) throw new Error('remote:fork: bad arguments')
        if (!deps.chats().some((c) => c.id === id)) throw new Error('remote:fork: unknown chat')
        if (!deps.fork) throw new Error('remote:fork: not supported')
        return deps.fork(id)
      }
      case 'remote:closed':
        if (args.length) throw new Error('remote:closed: bad arguments')
        return deps.closed?.() ?? []
      case 'remote:reopen': {
        const [id] = args
        if (args.length !== 1 || !str(id, 200)) throw new Error('remote:reopen: bad arguments')
        if (!deps.reopen?.(id)) throw new Error('remote:reopen: unknown project')
        return null
      }
      case 'remote:prompts':
        return (await deps.prompts?.()) ?? []
      case 'remote:fast': {
        const [on] = args
        if (args.length !== 1 || typeof on !== 'boolean') throw new Error('remote:fast: bad arguments')
        if (!deps.fast) throw new Error('remote:fast: not supported')
        return void (await deps.fast(on))
      }
      case 'remote:power': {
        const [what] = args
        if (what !== 'sleep' && what !== 'shutdown') throw new Error('remote:power: bad arguments')
        if (!deps.power) throw new Error('remote:power: not supported')
        setTimeout(() => deps.power!(what), 500) // the answer reaches the phone before the link drops
        return null
      }
      case 'remote:push': {
        const [reg] = args
        if (args.length !== 1 || (reg !== null && !validPushReg(reg))) throw new Error('remote:push: bad arguments')
        setPush(s.phone!, reg)
        return null
      }
      case 'remote:live': {
        const [chat, token, key] = args
        if (args.length < 2 || args.length > 3 || !str(chat, 200) || (token !== null && !validPushToken(token)) || (args.length === 3 && !validLiveKey(key))) throw new Error('remote:live: bad arguments')
        const mine = live.get(s.phone!) ?? new Map()
        live.set(s.phone!, mine)
        mine.delete(chat)
        if (token === null) return null
        if (!deps.chats().some((c) => c.id === chat)) throw new Error('remote:live: unknown chat')
        mine.set(chat, { token, key: key as string | undefined, sealed: Promise.resolve(undefined), sent: Promise.resolve() })
        // it may have connected in the middle of a turn: what goes on now, over the link alone
        if (key && deps.chats().some((c) => c.id === chat && c.busy)) {
          const { state, note } = liveNow(chat)
          void sealLiveNote(key as string, note).then((sealed) => post(s, { ev: 'chat:live', p: { chatId: chat, state, note: sealed } })).catch(() => {})
        }
        if (mine.size > 10) mine.delete(mine.keys().next().value!)
        return null
      }
      case 'remote:apps': {
        if (args.length) throw new Error('remote:apps: bad arguments')
        const apps = (await deps.apps?.()) ?? []
        s.ports = new Set(apps.map((a) => a.port))
        return apps
      }
      case 'remote:battery':
        return (await deps.battery?.()) ?? null
      case 'remote:branches':
        if (args.length) throw new Error('remote:branches: bad arguments')
        // by open project, those without git left out
        return (branches ??= Promise.all(deps.projects().map(async (p) => [p.id, (await deps.projectBranch?.(p.id).catch(() => null)) ?? null] as const))
          .then((all) => Object.fromEntries(all.filter((x): x is [string, string] => x[1] !== null)))
          .finally(() => (branches = undefined)))
      case 'remote:branch': {
        const [id] = args
        if (args.length !== 1 || !str(id, 200)) throw new Error('remote:branch: bad arguments')
        return (await deps.chatBranch?.(id)) ?? null
      }
      case 'remote:dial': {
        const [id, port] = args
        if (args.length !== 2 || !Number.isSafeInteger(id) || (id as number) < 1 || typeof port !== 'number' || s.pipes.has(id as number)) throw new Error('remote:dial: bad arguments')
        if (!s.ports.has(port)) throw new Error('remote:dial: not one of the projects’ web apps')
        if (s.pipes.size >= MAX_PIPES) throw new Error('remote:dial: too many connections')
        pipe(s, id as number, port)
        return null
      }
      case 'remote:pipe': {
        const [id, data] = args
        if (args.length !== 2 || !Number.isSafeInteger(id) || (data !== null && !(data instanceof Uint8Array))) throw new Error('remote:pipe: bad arguments')
        const sock = s.pipes.get(id as number)
        if (data === null) (s.pipes.delete(id as number), sock?.destroy()) // not end(): a server that writes on would be read and relayed for nobody
        else sock?.write(data as Uint8Array)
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

  /** One connection of a phone's web app preview, to a port of this computer that `remote:apps` listed. */
  function pipe(s: Session, id: number, port: number) {
    const sock = dial({ host: 'localhost', port, autoSelectFamily: true })
    s.pipes.set(id, sock)
    sock.on('data', (d: Buffer) => {
      post(s, { ev: 'pipe', p: { id, data: new Uint8Array(d) } })
      sock.pause() // reads on once this is sent and the relay socket has room: a fast server neither piles up here nor floods the relay
      void s.outq.then(room).then(() => sock.resume())
    })
    sock.on('error', () => {}) // the close follows
    sock.on('close', () => {
      if (s.pipes.get(id) !== sock) return // the phone ended it, and may use the id again
      s.pipes.delete(id)
      post(s, { ev: 'pipe', p: { id, data: null } })
    })
  }

  function setPush(phoneId: string, reg: PushReg | null) {
    const f = file()
    // a token is one phone's: paired again, it left an older entry that would notify it twice
    deps.write({ ...f, devices: f.devices.map(({ push, ...d }) => (d.id === phoneId ? { ...d, ...(reg ? { push: reg } : {}) } : { ...d, ...(push && push.token !== reg?.token ? { push } : {}) })) })
  }

  /** Tells the phones that asked, live or not: a phone in a pocket keeps a dead socket for a while, and iOS shows nothing while the app is open. */
  function notify(type: PushType, chatId: string) {
    if (!deps.push || !file().devices.some((d) => d.push?.[type])) return
    const chat = deps.chats().find((c) => c.id === chatId)
    if (!chat) return
    for (const d of file().devices) {
      const reg = d.push
      if (!reg?.[type]) continue
      void underway(sealPushId(reg.key, chatId, reg.names && chat.title).then((id) => deps.push!({ token: reg.token, type, id })).then((status) => {
        if (status === 410 && file().devices.find((x) => x.id === d.id)?.push?.token === reg.token) setPush(d.id, null) // the app was deleted
        else if (status >= 400) deps.log(`push: the gateway answered ${status}`)
      }).catch(() => deps.log('push: the gateway did not answer')))
    }
  }

  const liveNow = (chatId: string, as?: LiveState) => {
    const entries = deps.entries?.(chatId) ?? []
    const open = openPrompts(entries).at(-1)
    const state = as ?? (open ? 'needs' : 'working')
    return { state, note: liveNote(entries, state, deps.chats().find((c) => c.id === chatId)?.doing, open) }
  }
  /** What a chat's Live Activities show, where phones have one. `quiet`: the word is the same, only what the agent does is new. */
  function tellLive(chatId: string, as: LiveState, quiet = false) {
    clearTimeout(told.get(chatId)?.timer)
    told.delete(chatId)
    if (![...live.values()].some((chats) => chats.has(chatId))) return
    const { state, note } = liveNow(chatId, as)
    if (state !== 'done') told.set(chatId, { at: Date.now(), note: JSON.stringify(note) })
    for (const [phone, chats] of live) {
      const a = chats.get(chatId)
      if (!a || (quiet && !a.key)) continue
      if (state === 'done') chats.delete(chatId)
      // one after the other: an older word must not land on a newer one. The link doesn't wait for the gateway, or the app would end the activity before it hears how
      const noted = (a.sealed = a.sealed.then(async () => {
        const sealed = a.key && (await sealLiveNote(a.key, note))
        if (sealed) for (const s of sessions.values()) if (s.ch && s.phone === phone) post(s, { ev: 'chat:live', p: { chatId, state, note: sealed } })
        return sealed
      }))
      a.sent = underway(a.sent.then(async () => {
        const sealed = await noted
        if (!deps.push) return
        const n = { token: a.token, type: 'live' as const, state }
        let status = await deps.push({ ...n, ...(sealed && { note: sealed }), ...(sealed && quiet && { quiet }) })
        if (status === 400 && sealed && !quiet) status = await deps.push(n) // a gateway from before notes
        if (status === 410 && chats.get(chatId) === a) chats.delete(chatId)
      }).catch(() => deps.log('push: the gateway did not answer')))
    }
  }
  /** Ends a phone's Live Activities: nothing will move them on from here, and they would say "Working" for an hour. */
  function endLives(phone: string) {
    for (const a of live.get(phone)?.values() ?? []) a.sent = underway(a.sent.then(() => deps.push?.({ token: a.token, type: 'live', state: 'done' })).catch(() => {}))
    live.delete(phone)
  }
  /** The agent moved on: told at most every LIVE_EVERY, as iOS takes only so many, and only when it changed what is shown. */
  function moveLive(chatId: string) {
    if (told.get(chatId)?.timer || ![...live.values()].some((chats) => chats.get(chatId)?.key)) return
    const was = told.get(chatId) ?? { at: 0 }
    const timer = setTimeout(() => {
      told.set(chatId, { at: was.at, note: was.note })
      if (!on || !deps.chats().some((c) => c.id === chatId && c.busy)) return
      const { state, note } = liveNow(chatId)
      if (state === 'working' && JSON.stringify(note) !== was.note) tellLive(chatId, 'working', true)
    }, Math.max(0, was.at + (deps.liveEvery ?? LIVE_EVERY) - Date.now()))
    timer.unref?.()
    told.set(chatId, { ...was, timer })
  }

  /** Where a chat's turn is: running, ended with the chat still busy, or over and said. A turn's end alone isn't the chat's: a plan's turn hands off to the one that implements it. */
  const turns = new Map<string, 'busy' | 'ended' | 'told'>()

  /** From chats.send: what phones hear. */
  function event(ch: string, payload: any) {
    if (ch === 'chat:busy' && payload) {
      const id: string = payload.chatId
      const at = turns.get(id)
      if (payload.busy) turns.set(id, 'busy')
      else if (at === 'busy') turns.delete(id) // stopped by hand, or its end is still to come
      else if (at === 'ended') turns.set(id, 'told')
      if (on && !payload.busy) {
        if (at === 'ended') notify('done', id)
        tellLive(id, 'done')
      }
    }
    if (on && ch === 'chat:entry') {
      const what = payload?.entry?.t
      const id: string = payload?.chatId
      if (what === 'permission' || what === 'question' || what === 'plan') (notify('needs', id), tellLive(id, 'needs'))
      else if (what === 'permission_done' || what === 'question_done' || what === 'plan_done') {
        // something else in the chat may still wait on someone: then that is what it shows
        if (!openPrompts(deps.entries?.(id) ?? []).length) tellLive(id, 'working')
        else tellLive(id, 'needs', true)
      } else if (what === 'turn_end' || what === 'error') {
        // an error and the turn's end come together: one notification, and only once the chat has stopped too
        const at = turns.get(id)
        if (at === 'busy') turns.set(id, 'ended')
        else if (!at) (turns.set(id, 'told'), notify('done', id))
      } else if (what === 'tool_start' || what === 'steps') moveLive(id)
    }
    if (!sessions.size) return
    // only that the theme changed: the rest of prefs stays on the computer
    if (ch === 'prefs:changed' && payload && ['theme', 'lightTheme', 'darkTheme'].some((k) => k in payload)) return event('look:changed', null)
    if (ch === 'cal:changed') return event('day:changed', null)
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
      for (const s of sessions.values()) bye(s)
      sessions.clear()
      pairing = null
      pending?.answer(false)
      tries = 0
      if (on) return void connect()
      for (const phone of [...live.keys()]) endLives(phone)
      setStatus('off')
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
      endLives(id)
      for (const s of [...sessions.values()]) if (s.phone === id) drop(s.sid, true)
      changed()
    },
    /** The app is quitting: waits for what phones are being told, for a moment. */
    flush: () => Promise.race([Promise.allSettled([...pushing]), new Promise((r) => setTimeout(r, 3000))]),
    stop() {
      on = false
      for (const x of told.values()) clearTimeout(x.timer)
      clearTimeout(timer)
      ws?.close()
      ws = null
    },
  }
}
export type Phone = ReturnType<typeof createPhone>
