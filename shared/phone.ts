/**
 * Phone access: the end-to-end encrypted channel between the phone page and the desktop, through a relay that only
 * forwards bytes. WebCrypto only (Bun and browsers both have it), so both ends share this file.
 *
 * - Identities: ECDSA P-256. The desktop's device id is the first 16 bytes of SHA-256 of its public key: the QR code
 *   carries it, so the phone pins the desktop without trusting the relay.
 * - Handshake: ephemeral ECDH both ways, the desktop signs the transcript (h2), the phone signs it back inside the first
 *   encrypted record (h3), with the QR secret when it pairs. One AES-256-GCM key per direction, from HKDF.
 * - Records: implicit counter nonces, strictly in order; anything that fails to decrypt is fatal. Messages over
 *   CHUNK bytes travel in pieces.
 */

const subtle = globalThis.crypto.subtle
const enc = new TextEncoder()
const dec = new TextDecoder()
const VERSION = 'tg-phone-v1'
/** Plaintext bytes per record; the relay caps frames a little above. */
export const CHUNK = 256 * 1024
/** How long a QR code pairs, and its secret's size. */
export const PAIR_MS = 2 * 60_000

// ---- bytes ---------------------------------------------------------------------------------------------------------

export const b64 = (bytes: Uint8Array): string => {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export const unb64 = (s: string): Uint8Array => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) (out.set(p, at), (at += p.length))
  return out
}
const sha = async (...parts: Uint8Array[]) => new Uint8Array(await subtle.digest('SHA-256', cat(...parts) as BufferSource))
export const randomBytes = (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n))
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

// ---- identities ----------------------------------------------------------------------------------------------------

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const
export interface Identity {
  key: CryptoKey // private, signing
  pub: Uint8Array // raw public key (65 bytes)
}

/** A new identity; extractable where it is sealed to disk or a keychain (the desktop, the phone app), not in a browser (IndexedDB). */
export async function newIdentity(extractable: boolean): Promise<Identity> {
  const pair = (await subtle.generateKey(ECDSA, extractable, ['sign', 'verify'])) as CryptoKeyPair
  return { key: pair.privateKey, pub: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) }
}
export const exportIdentity = async (id: Identity) => JSON.stringify({ jwk: await subtle.exportKey('jwk', id.key), pub: b64(id.pub) })
export async function importIdentity(text: string, extractable = true): Promise<Identity> {
  const { jwk, pub } = JSON.parse(text)
  return { key: await subtle.importKey('jwk', { ...jwk, ext: true }, ECDSA, extractable, ['sign']), pub: unb64(pub) }
}
export const deviceIdOf = async (pub: Uint8Array) => b64((await sha(pub)).subarray(0, 16))
/** A phone's id in the device list: same derivation, it's only a name for its key. */
export const phoneIdOf = deviceIdOf

const sign = async (id: Identity, ...parts: Uint8Array[]) => new Uint8Array(await subtle.sign(SIG, id.key, cat(...parts) as BufferSource))
async function verify(pub: Uint8Array, sig: Uint8Array, ...parts: Uint8Array[]): Promise<boolean> {
  try {
    const key = await subtle.importKey('raw', pub as BufferSource, ECDSA, false, ['verify'])
    return await subtle.verify(SIG, key, sig as BufferSource, cat(...parts) as BufferSource)
  } catch {
    return false
  }
}

/** The relay's proof that a desktop owns its device id: it signs the relay's nonce. */
export const relayProof = async (id: Identity, nonce: string) => b64(await sign(id, enc.encode(`tg-relay-v1:${nonce}`)))
export const checkRelayProof = (pub: Uint8Array, nonce: string, sig: string) => verify(pub, unb64(sig), enc.encode(`tg-relay-v1:${nonce}`))

// ---- records -------------------------------------------------------------------------------------------------------

/** One direction's key and counter. */
class Way {
  private n = 0n
  constructor(private key: CryptoKey) {}
  private iv() {
    const iv = new Uint8Array(12)
    new DataView(iv.buffer).setBigUint64(4, this.n++)
    return iv
  }
  seal = async (plain: Uint8Array) => new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: this.iv() }, this.key, plain as BufferSource))
  open = async (sealed: Uint8Array) => new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: this.iv() }, this.key, sealed as BufferSource))
}

/** The encrypted pipe after a handshake. `seal` gives the frames for one message; `open` a message once its last frame is in. */
export class Channel {
  private parts: Uint8Array[] = []
  private dead = false
  private queue: Promise<unknown> = Promise.resolve()
  constructor(private out: Way, private inn: Way) {}
  /** Frames for one message, in order. Sealing is serialized so counters follow the send order. */
  seal(msg: unknown): Promise<Uint8Array[]> {
    const run = this.queue.then(async () => {
      const bytes = enc.encode(JSON.stringify(msg))
      const frames: Uint8Array[] = []
      for (let at = 0; at === 0 || at < bytes.length; at += CHUNK) {
        const last = at + CHUNK >= bytes.length
        frames.push(await this.out.seal(cat(new Uint8Array([last ? 1 : 0]), bytes.subarray(at, at + CHUNK))))
      }
      return frames
    })
    this.queue = run.catch(() => {})
    return run
  }
  /** The message a frame completes, or undefined while more pieces are due. Throws on any tampering; the channel is dead after. */
  async open(frame: Uint8Array): Promise<unknown> {
    if (this.dead) throw new Error('channel closed')
    let plain: Uint8Array
    try {
      plain = await this.inn.open(frame)
    } catch {
      this.dead = true
      throw new Error('bad record')
    }
    this.parts.push(plain.subarray(1))
    if (plain[0] !== 1) {
      if (this.parts.reduce((n, p) => n + p.length, 0) > 64 * 1024 * 1024) throw ((this.dead = true), new Error('message too big'))
      return undefined
    }
    const whole = cat(...this.parts)
    this.parts = []
    return JSON.parse(dec.decode(whole))
  }
}

// ---- handshake -----------------------------------------------------------------------------------------------------

/** Frames in, one at a time: what the handshake reads from. */
export class Inbox {
  private items: Uint8Array[] = []
  private waiting: ((b: Uint8Array | null) => void) | null = null
  private closed = false
  push(b: Uint8Array) {
    if (this.waiting) (this.waiting(b), (this.waiting = null))
    else this.items.push(b)
  }
  /** What nobody read: once the handshake is over, those frames are the channel's. */
  drain() {
    return this.items.splice(0)
  }
  close() {
    this.closed = true
    this.waiting?.(null)
    this.waiting = null
  }
  next(ms = 30_000): Promise<Uint8Array> {
    const b = this.items.shift()
    if (b) return Promise.resolve(b)
    if (this.closed) return Promise.reject(new Error('closed'))
    return new Promise((ok, no) => {
      const timer = setTimeout(() => ((this.waiting = null), no(new Error('handshake timed out'))), ms)
      this.waiting = (v) => (clearTimeout(timer), v ? ok(v) : no(new Error('closed')))
    })
  }
}

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const
const json = (o: unknown) => enc.encode(JSON.stringify(o))
const parse = (b: Uint8Array) => JSON.parse(dec.decode(b))

async function ways(mine: CryptoKeyPair, theirs: Uint8Array, salt: Uint8Array) {
  const peer = await subtle.importKey('raw', theirs as BufferSource, ECDH, false, [])
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, mine.privateKey, 256)
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  const key = (info: string) =>
    subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: enc.encode(info) }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  return { p2d: await key('p2d'), d2p: await key('d2p') }
}
const ephemeral = async () => {
  const pair = (await subtle.generateKey(ECDH, false, ['deriveBits'])) as CryptoKeyPair
  return { pair, pub: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) }
}
/** Six digits both screens show while pairing: they match only if both ends saw the same handshake. */
const codeOf = async (th: Uint8Array, phone: Uint8Array) => {
  const h = await sha(th, phone, enc.encode('code'))
  return String(new DataView(h.buffer).getUint32(0) % 1_000_000).padStart(6, '0')
}

export interface PairOffer { secret: string; name: string }

/**
 * The phone's side. `deviceId` pins the desktop. `pair`: the QR's secret and this phone's name, the first time.
 * `onCode` shows the six digits while the desktop asks its person.
 */
export async function phoneHandshake(io: { send: (b: Uint8Array) => void; inbox: Inbox }, me: Identity, deviceId: string, pair?: PairOffer, onCode?: (code: string) => void): Promise<Channel> {
  const e = await ephemeral()
  io.send(json({ t: 'h1', v: VERSION, e: b64(e.pub) }))
  const h2 = parse(await io.inbox.next())
  // a refusal counts only from the computer itself, inside the channel (below): here it could be the relay's word
  if (h2.t !== 'h2') throw new Error('unexpected reply')
  const [eD, D, sig] = [unb64(h2.e), unb64(h2.id), unb64(h2.sig)]
  if ((await deviceIdOf(D)) !== deviceId) throw new Error('not the paired computer')
  const th = await sha(enc.encode(VERSION), e.pub, eD, D)
  if (!(await verify(D, sig, enc.encode('desktop'), th))) throw new Error('bad desktop signature')
  const k = await ways(e.pair, eD, th)
  const ch = new Channel(new Way(k.p2d), new Way(k.d2p))
  if (pair) onCode?.(await codeOf(th, me.pub))
  for (const f of await ch.seal({ t: 'h3', id: b64(me.pub), sig: b64(await sign(me, enc.encode('phone'), th, me.pub)), ...(pair ? { pair } : {}) })) io.send(f)
  // pairing waits on a person at the desktop
  const reply = (await ch.open(await io.inbox.next(pair ? PAIR_MS + 30_000 : 30_000))) as { t: string }
  if (reply?.t !== 'ok') throw new Error('denied')
  return ch
}

export interface Admit {
  /** A known phone's key: let in. */
  known: (phonePub: Uint8Array) => boolean
  /** An unknown phone with a QR secret: true once the person accepts it (they compare `code`). */
  pair: (phonePub: Uint8Array, offer: PairOffer, code: string) => Promise<boolean>
}

/** The desktop's side: the phone's public key once it is let in, with the channel. */
export async function desktopHandshake(io: { send: (b: Uint8Array) => void; inbox: Inbox }, me: Identity, admit: Admit): Promise<{ channel: Channel; phone: Uint8Array }> {
  const h1 = parse(await io.inbox.next())
  if (h1.t !== 'h1' || h1.v !== VERSION) throw new Error('unexpected hello')
  const eP = unb64(h1.e)
  const e = await ephemeral()
  const th = await sha(enc.encode(VERSION), eP, e.pub, me.pub)
  io.send(json({ t: 'h2', e: b64(e.pub), id: b64(me.pub), sig: b64(await sign(me, enc.encode('desktop'), th)) }))
  const k = await ways(e.pair, eP, th)
  const ch = new Channel(new Way(k.d2p), new Way(k.p2d))
  const h3 = (await ch.open(await io.inbox.next())) as { t: string; id: string; sig: string; pair?: PairOffer }
  if (h3?.t !== 'h3') throw new Error('unexpected h3')
  const P = unb64(h3.id)
  if (!(await verify(P, unb64(h3.sig), enc.encode('phone'), th, P))) throw new Error('bad phone signature')
  const deny = async (why: string) => {
    for (const f of await ch.seal({ t: 'denied' })) io.send(f)
    throw new Error(why)
  }
  if (!admit.known(P)) {
    if (!h3.pair || typeof h3.pair.secret !== 'string') return deny('unknown phone')
    if (!(await admit.pair(P, { secret: h3.pair.secret, name: String(h3.pair.name ?? '').slice(0, 60) }, await codeOf(th, P)))) return deny('pairing refused')
  }
  for (const f of await ch.seal({ t: 'ok' })) io.send(f)
  return { channel: ch, phone: P }
}

export { same as sameBytes }

// ---- the pairing link ----------------------------------------------------------------------------------------------

/** A relay address the computer or the app connects to: HTTPS, or plain HTTP on this machine (a relay run locally to try it). */
export const validRelay = (u: string) => u.length <= 300 && /^(https:\/\/[^\s/#?@]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/?$/.test(u)

export interface PairLink { relay: string; deviceId: string; secret: string }
/** What a pairing QR code says: `<relay>/#<deviceId>.<secret>`. Null for anything else, so a scanned poster never becomes an address. */
export function parsePairLink(text: string): PairLink | null {
  const m = text.trim().match(/^([^#]+?)\/?#([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{16,64})$/)
  return m && validRelay(m[1]) ? { relay: m[1], deviceId: m[2], secret: m[3] } : null
}

// ---- push notifications --------------------------------------------------------------------------------------------

/** What the gateway and Apple may learn: these two, and nothing about the chat. */
export type PushType = 'needs' | 'done'
/** What a phone gives its computer (over the encrypted channel) to be notified. `key` seals the ids below. `names`: it reads a chat's title out of one. */
export interface PushReg { token: string; key: string; needs: boolean; done: boolean; names?: true }
/** What a Live Activity can say in the open. The rest is a LiveNote, sealed. */
export type LiveState = 'working' | 'needs' | 'done'
/** What only the phone reads. `k`: what the agent does, or what it waits for (ok, ask, plan), or how it ended (done, fail).
 *  `h`: the step it is on, the question, the answer or the error; `a`: the file, command or tool; `c`: what it asks leave for; step `i` of `n`, between `p` and `x`; `q`: answers to choose from; `f`: files changed. */
export interface LiveNote { k: 'read' | 'edit' | 'run' | 'find' | 'web' | 'work' | 'ok' | 'ask' | 'plan' | 'done' | 'fail'; h?: string; a?: string; c?: string; i?: number; n?: number; p?: string; x?: string; q?: number; f?: number }
export const validPushToken = (v: unknown): v is string => typeof v === 'string' && /^(?:[0-9a-f]{2}){32,200}$/.test(v)
/** An id as it crosses the gateway: base64url, short. */
export const validPushId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{38,400}$/.test(v)
export function validPushReg(v: unknown): v is PushReg {
  const r = v as PushReg
  return !!r && typeof r === 'object' && Object.keys(r).length === ('names' in r ? 5 : 4) && (r.names === undefined || r.names === true) && validPushToken(r.token) && typeof r.key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(r.key) && typeof r.needs === 'boolean' && typeof r.done === 'boolean'
}
/** The key of one Live Activity, made on the phone. */
export const validLiveKey = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v)
export const validLiveNote = (v: unknown): v is string => typeof v === 'string' && v.length === LIVE_SEALED && /^[A-Za-z0-9_-]+$/.test(v)
const pushKey = (key: string, use: KeyUsage) => subtle.importKey('raw', unb64(key) as BufferSource, 'AES-GCM', false, [use])
/** With a title, every id is this long: its length would say something about the title. The most validPushId takes, sealed. */
const NAMED = 272
/** The chat a notification is about, readable only by the phone that made `key`: the gateway and Apple see noise, different each time.
 *  `title` only for a phone that asked for names: the others take all of it for the chat's id. */
export async function sealPushId(key: string, chatId: string, title?: string): Promise<string> {
  const iv = randomBytes(12)
  let text = enc.encode(chatId)
  if (title !== undefined && text.length < NAMED) {
    const named = new Uint8Array(NAMED).fill(32)
    enc.encodeInto(`${chatId}\n${title.replace(/\s+/g, ' ').trim()}`, named) // stops at the last whole character that fits
    text = named
  }
  return b64(cat(iv, new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, await pushKey(key, 'encrypt'), text as BufferSource))))
}
/** Every note is this long before it is sealed: its length says nothing. */
const LIVE_PLAIN = 640
const LIVE_SEALED = Math.ceil(((12 + LIVE_PLAIN + 16) * 4) / 3)
export async function sealLiveNote(key: string, note: LiveNote): Promise<string> {
  const n = { ...note }
  let text = enc.encode(JSON.stringify(n))
  for (const k of ['x', 'p', 'a', 'h', 'c'] as const) {
    if (text.length <= LIVE_PLAIN) break
    if (k === 'h' || k === 'c') n[k] = n[k] && `${[...n[k]].slice(0, 60).join('')}…`
    else delete n[k]
    text = enc.encode(JSON.stringify(n))
  }
  const full = new Uint8Array(LIVE_PLAIN).fill(32)
  full.set(text)
  const iv = randomBytes(12)
  return b64(cat(iv, new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, await pushKey(key, 'encrypt'), full as BufferSource))))
}
export async function openLiveNote(key: string, note: string): Promise<LiveNote> {
  const b = unb64(note)
  return JSON.parse(dec.decode(await subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) as BufferSource }, await pushKey(key, 'decrypt'), b.subarray(12) as BufferSource)))
}
/** The chat id, or null when `key` isn't the one that sealed it (another computer's notification). */
export async function openPushId(key: string, id: string): Promise<string | null> {
  try {
    const b = unb64(id)
    return dec.decode(await subtle.decrypt({ name: 'AES-GCM', iv: b.subarray(0, 12) as BufferSource }, await pushKey(key, 'decrypt'), b.subarray(12) as BufferSource)).split('\n')[0]
  } catch {
    return null
  }
}
