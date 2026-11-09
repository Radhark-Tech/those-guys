// Group 4: tokens on disk (sealed with a key from the shell's keychain), Slack, Google Calendar, the meeting card.
// Real: sidecar/host/native.ts (secrets), backend/slack.ts, backend/gcal.ts, backend/store.ts (files in a temp dir).
// Mocked, the far edge only: the sidecar->shell line (`../rpc` host()): the keychain (`secret.key`), the browser
// (`shell.openExternal`) and the card painter (`card.render`); and fetch for Slack/Google (loopback passes through).
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'tg-secrets-'))
  process.env.TG_PATHS = JSON.stringify({ userData: dir }) // before app.ts reads it: never the real user data
  return {
    dir,
    calls: [] as { method: string; params: any }[],
    keychain: { stored: null as string | null, mode: 'ok' as 'ok' | 'declined', delay: 0 },
    onOpen: null as null | ((url: string) => void),
    png: Buffer.alloc(0),
  }
})

vi.mock('../rpc', () => ({
  tell: vi.fn(),
  serve: vi.fn(),
  listen: vi.fn(),
  onNotice: vi.fn(() => () => {}),
  host: async (method: string, params: any = {}) => {
    h.calls.push({ method, params })
    if (method === 'secret.key') {
      if (h.keychain.delay) await new Promise((r) => setTimeout(r, h.keychain.delay))
      if (h.keychain.mode === 'declined') throw new Error('User canceled the keychain prompt')
      return (h.keychain.stored ??= randomBytes(32).toString('base64'))
    }
    if (method === 'shell.openExternal') return void h.onOpen?.(params.url)
    if (method === 'card.render') return h.png.toString('base64')
    return {} // perm.get and the rest: nothing to say
  },
}))
// the macOS keychain's `security` tool, for sign-ins the Electron build saved: only the items a test puts here
const legacyKeychain = vi.hoisted(() => ({ items: {} as Record<string, string> }))
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: (_cmd: string, args: string[], _o: object, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
    const password = legacyKeychain.items[args[args.indexOf('-s') + 1]]
    if (password) cb(null, { stdout: `${password}\n`, stderr: '' })
    else cb(Object.assign(new Error('The specified item could not be found in the keychain.'), { code: 44 }))
  },
}))
// gcal's neighbours, not under test
vi.mock('../../backend/chats', () => ({ send: vi.fn(), showApp: vi.fn() }))
vi.mock('../../backend/look', () => ({ getPrefs: () => ({ calNudge: false }) }))
vi.mock('../../backend/log', () => ({ log: vi.fn() }))
vi.mock('../../backend/quick', () => ({ nudgeOn: vi.fn(), nudgeOff: vi.fn(), isOpen: () => false }))
vi.mock('../../backend/meetings', () => ({ listMeetings: () => [], current: () => null, getMeeting: vi.fn(), markOnEvent: vi.fn() }))

const realFetch = globalThis.fetch
const keyCalls = () => h.calls.filter((c) => c.method === 'secret.key').length
const slackFile = () => join(h.dir, 'slack.json')
const googleFile = () => join(h.dir, 'google.json')
const read = (f: string) => readFileSync(f, 'utf8')

/** Fresh module instances, as after an app start (the keychain key is not cached across them; the keychain itself is). */
const fresh = async () => {
  vi.resetModules()
  return {
    native: await import('./native'),
    slack: await import('../../backend/slack'),
    gcal: await import('../../backend/gcal'),
  }
}

beforeEach(() => {
  h.calls.length = 0
  h.keychain = { stored: null, mode: 'ok', delay: 0 }
  h.onOpen = null
  delete process.env.TG_GOOGLE_API
  delete process.env.TG_SLACK_API
  process.env.MAIN_VITE_GOOGLE_CLIENT_ID = 'cid'
  process.env.MAIN_VITE_GOOGLE_CLIENT_SECRET = 'csecret'
  for (const f of [slackFile(), googleFile(), join(h.dir, 'calendar.json')]) rmSync(f, { force: true })
})
afterEach(() => vi.unstubAllGlobals())
afterAll(() => rmSync(h.dir, { recursive: true, force: true }))

// ---------------------------------------------------------------------------------------------------------------------
describe('secrets: seal / unseal', () => {
  it('round-trips, with a real AES-256-GCM envelope (iv 12 | tag 16 | body), random iv, nothing readable', async () => {
    const { native } = await fresh()
    const text = 'xoxb-1234-ÅÇÉ-💥'
    const a = await native.secrets.seal(text)
    const b = await native.secrets.seal(text)
    expect(a).not.toBe(b)
    expect(Buffer.from(a, 'base64').toString('latin1')).not.toContain('xoxb')
    expect(await native.secrets.unseal(a)).toBe(text)
    // an independent reader of the documented envelope, with the keychain's key
    const data = Buffer.from(a, 'base64')
    const d = createDecipheriv('aes-256-gcm', Buffer.from(h.keychain.stored!, 'base64'), data.subarray(0, 12), { authTagLength: 16 })
    d.setAuthTag(data.subarray(12, 28))
    expect(Buffer.concat([d.update(data.subarray(28)), d.final()]).toString()).toBe(text)
  })

  it('tampered or garbage ciphertext fails cleanly: a rejection, no plaintext in the error', async () => {
    const { native } = await fresh()
    const secret = 'xoxb-TOPSECRET'
    const good = Buffer.from(await native.secrets.seal(secret), 'base64')
    const flip = (i: number) => { const c = Buffer.from(good); c[i] ^= 1; return c.toString('base64') }
    const bad = [flip(0), flip(12), flip(good.length - 1), good.subarray(0, 20).toString('base64'), good.subarray(0, good.length - 3).toString('base64'), '', '@@@not base64@@@', 'AAAA', Buffer.alloc(28).toString('base64'), randomBytes(64).toString('base64')]
    for (const s of bad) {
      const err = await native.secrets.unseal(s).then(() => null, (e) => e)
      expect(err, `input ${s.slice(0, 16)}`).toBeInstanceOf(Error)
      expect(String(err.message)).not.toContain(secret)
    }
    expect(await native.secrets.unseal(good.toString('base64'))).toBe(secret) // and the key is still fine after the failures
  })
})

describe('secrets: sign-ins saved by the Electron build', () => {
  // Electron's safeStorage: "v10" + AES-128-CBC, key from the keychain item's password, iv of 16 spaces
  const electronSeal = (password: string, text: string) => {
    const c = createCipheriv('aes-128-cbc', pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1'), Buffer.alloc(16, 0x20))
    return Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]).toString('base64')
  }
  afterEach(() => void (legacyKeychain.items = {}))

  it.runIf(process.platform === 'darwin')('opens them with the key Electron kept as "those-guys Safe Storage"', async () => {
    const { native } = await fresh()
    const sealed = electronSeal('electron-key', 'xoxb-old')
    legacyKeychain.items = { 'those-guys Safe Storage': 'electron-key' }
    expect(native.secrets.isLegacy(sealed)).toBe(true)
    expect(await native.secrets.unseal(sealed)).toBe('xoxb-old')
    legacyKeychain.items = {}
    await expect(native.secrets.unseal(sealed)).rejects.toThrow('could not be migrated')
  })
})

describe('secrets: the keychain is lazy, shared and retried', () => {
  it('is not asked at import/startup of the host, Slack or Calendar, nor by their reads with nothing saved', async () => {
    const { slack, gcal } = await fresh()
    expect(await slack.slackStatus()).toBeNull()
    expect(gcal.get().accounts).toEqual([])
    await gcal.refresh() // no accounts
    expect(keyCalls()).toBe(0)
  })

  it('concurrent first use asks once and every caller gets the same key', async () => {
    h.keychain.delay = 20
    const { native } = await fresh()
    const sealed = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((t) => native.secrets.seal(t)))
    const opened = await Promise.all(sealed.map((s) => native.secrets.unseal(s)))
    expect(opened).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(await native.secrets.available()).toBe(true)
    expect(keyCalls()).toBe(1)
  })

  it('a declined prompt fails that one use, and the next use asks again and works', async () => {
    h.keychain.mode = 'declined'
    h.keychain.delay = 5
    const { native } = await fresh()
    const [x, y] = await Promise.allSettled([native.secrets.seal('t'), native.secrets.seal('t')])
    expect(x.status).toBe('rejected')
    expect(y.status).toBe('rejected')
    expect(keyCalls()).toBe(1) // the two concurrent uses shared one prompt
    expect(await native.secrets.available()).toBe(false)
    expect(keyCalls()).toBe(2) // asked again
    h.keychain.mode = 'ok'
    expect(await native.secrets.unseal(await native.secrets.seal('t'))).toBe('t')
    expect(keyCalls()).toBe(3)
  })

  it('available() gives up after its timeout instead of hanging when the prompt is never answered', async () => {
    h.keychain.delay = 500
    const { native } = await fresh()
    expect(await native.secrets.available(30)).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
type SlackCall = { method: string; auth?: string; body: any }
function fakeSlack(answers: Record<string, any> = {}) {
  const calls: SlackCall[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    const method = url.startsWith('https://upload.test') ? 'UPLOAD' : url.replace(/^.*\/api\//, '')
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body
    calls.push({ method, auth: init.headers?.Authorization, body })
    return { ok: true, status: 200, json: async () => answers[method] ?? { ok: true } }
  }))
  return calls
}

describe('slack tokens', () => {
  it('connect seals the token on disk (no plaintext), status survives a restart, calls carry the real token', async () => {
    const calls = fakeSlack({ 'auth.test': { ok: true, team: 'Radhark' }, 'conversations.list': { ok: true, channels: [{ id: 'C1', name: 'general' }] } })
    const a = await fresh()
    expect(await a.slack.connectSlack(' xoxb-123 ')).toEqual({ team: 'Radhark' })
    expect(read(slackFile())).not.toContain('xoxb-123')
    expect(calls[0].auth).toBe('Bearer xoxb-123')
    const b = await fresh() // app restarted
    expect(await b.slack.slackStatus()).toMatchObject({ team: 'Radhark', listening: false })
    expect(await b.slack.slackChannels()).toEqual([{ id: 'C1', name: 'general', private: false, member: false }])
    expect(calls.at(-1)!.auth).toBe('Bearer xoxb-123')
  })

  it('a bad token is refused before the keychain is touched', async () => {
    const { slack } = await fresh()
    await expect(slack.connectSlack('xoxp-user')).rejects.toThrow(/xoxb-/)
    expect(keyCalls()).toBe(0)
  })

  it('tampered / garbage token on disk: shown as disconnected, no crash, file left alone, no Slack call made', async () => {
    const calls = fakeSlack()
    const { slack, native } = await fresh()
    const good = Buffer.from(await native.secrets.seal('xoxb-1'), 'base64')
    good[30] ^= 1
    for (const token of [good.toString('base64'), 'garbage', '', '%%%']) {
      writeFileSync(slackFile(), JSON.stringify({ token, team: 'T' }))
      expect(await slack.slackStatus()).toBeNull()
      await expect(slack.slackChannels()).rejects.toThrow()
      expect(JSON.parse(read(slackFile()))).toEqual({ token, team: 'T' })
    }
    expect(calls).toEqual([])
  })

  it('keychain declined: that use fails, slack.json is NOT wiped, the next use asks again and works', async () => {
    const calls = fakeSlack({ 'auth.test': { ok: true, team: 'T' }, 'conversations.list': { ok: true, channels: [] } })
    const a = await fresh()
    await a.slack.connectSlack('xoxb-777')
    const onDisk = read(slackFile())
    h.keychain.mode = 'declined'
    const b = await fresh() // restart; the keychain says no
    await expect(b.slack.slackChannels()).rejects.toThrow()
    expect(read(slackFile())).toBe(onDisk)
    h.keychain.mode = 'ok'
    expect(await b.slack.slackChannels()).toEqual([])
    expect(calls.at(-1)!.auth).toBe('Bearer xoxb-777')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
const jwt = (email: string) => `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`
const CAL = ['https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events']

/** A fake Google behind fetch (loopback passes through to the real fetch: the OAuth redirect hits the app's own server). */
function fakeGoogle(opts: { refreshError?: { status: number; body: any }; scope?: string[]; email?: string } = {}) {
  const log: { url: string; form?: Record<string, string>; auth?: string; method?: string; body?: any }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any = {}) => {
    if (url.startsWith('http://127.0.0.1')) return realFetch(url, init)
    const form = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined
    log.push({ url, form, auth: init.headers?.Authorization, method: init.method, body: typeof init.body === 'string' ? init.body : undefined })
    const reply = (status: number, body: any) => ({ ok: status < 400, status, json: async () => body })
    if (url.endsWith('/token')) {
      if (form!.grant_type === 'authorization_code') return reply(200, { access_token: 'at-1', expires_in: 3600, refresh_token: 'rt-1', scope: (opts.scope ?? CAL).join(' '), id_token: jwt(opts.email ?? 'me@x.com') })
      if (opts.refreshError) return reply(opts.refreshError.status, opts.refreshError.body)
      return reply(200, { access_token: 'at-2', expires_in: 3600 })
    }
    if (url.endsWith('/revoke')) return reply(200, {})
    if (url.includes('/calendarList')) return reply(200, { items: [{ id: 'primary', summary: 'Me', primary: true, accessRole: 'owner' }] })
    return reply(200, { items: [] })
  }))
  return log
}

/** The browser: opens the consent URL, then lands on the app's loopback redirect with `answer(authUrl)`. */
function browser(answer: (q: URLSearchParams) => Record<string, string>) {
  const seen: URLSearchParams[] = []
  h.onOpen = (url) => {
    const q = new URL(url).searchParams
    seen.push(q)
    const back = new URL(q.get('redirect_uri')!)
    for (const [k, v] of Object.entries(answer(q))) back.searchParams.set(k, v)
    setTimeout(() => void realFetch(back.toString()), 5)
  }
  return seen
}

describe('google calendar tokens', () => {
  it('connect: PKCE S256 + state in the consent URL, verifier matches the challenge, refresh token stored sealed', async () => {
    const log = fakeGoogle()
    const seen = browser((q) => ({ state: q.get('state')!, code: 'auth-code' }))
    const { gcal } = await fresh()
    const accounts = await gcal.connect()
    expect(accounts.map((a) => a.email)).toEqual(['me@x.com'])
    const q = seen[0]
    expect(q.get('code_challenge_method')).toBe('S256')
    expect(q.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const exchange = log.find((c) => c.form?.grant_type === 'authorization_code')!
    expect(exchange.form).toMatchObject({ code: 'auth-code', client_id: 'cid', client_secret: 'csecret', redirect_uri: q.get('redirect_uri') })
    expect(createHash('sha256').update(exchange.form!.code_verifier).digest('base64url')).toBe(q.get('code_challenge'))
    const file = read(googleFile())
    expect(file).not.toContain('rt-1')
    expect(JSON.parse(file)).toMatchObject([{ email: 'me@x.com' }])
  })

  it('connect: a redirect with the wrong state is rejected, no token exchange, nothing saved', async () => {
    const log = fakeGoogle()
    browser(() => ({ state: 'forged', code: 'stolen' }))
    const { gcal } = await fresh()
    await expect(gcal.connect()).rejects.toThrow()
    expect(log.some((c) => c.form?.grant_type === 'authorization_code')).toBe(false)
    expect(existsSync(googleFile())).toBe(false)
  })

  it('connect: user cancelling (access_denied) is reported as cancelled; missing calendar scopes are refused', async () => {
    fakeGoogle()
    browser((q) => ({ state: q.get('state')!, error: 'access_denied' }))
    await expect((await fresh()).gcal.connect()).rejects.toThrow(/cancel/i)
    fakeGoogle({ scope: [CAL[0]] })
    browser((q) => ({ state: q.get('state')!, code: 'c' }))
    await expect((await fresh()).gcal.connect()).rejects.toThrow(/calendar/i)
    expect(existsSync(googleFile())).toBe(false)
  })

  it('connect: keychain unavailable stops before the browser opens', async () => {
    h.keychain.mode = 'declined'
    fakeGoogle()
    const open = vi.fn()
    h.onOpen = open
    await expect((await fresh()).gcal.connect()).rejects.toThrow(/Keychain/)
    expect(open).not.toHaveBeenCalled()
  })

  it('after a restart, refresh opens the sealed refresh token and sends it to Google; events load with the new access token', async () => {
    const log = fakeGoogle()
    browser((q) => ({ state: q.get('state')!, code: 'c' }))
    await (await fresh()).gcal.connect()
    log.length = 0
    const { gcal } = await fresh() // restart: no access token cached
    await gcal.refresh()
    expect(log[0].form).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'rt-1', client_id: 'cid', client_secret: 'csecret' })
    expect(log.find((c) => c.url.includes('/calendarList'))!.auth).toBe('Bearer at-2')
    expect(gcal.get().accounts[0].error).toBeUndefined()
  })

  it('remove: forgets the account and revokes the PLAINTEXT refresh token at Google', async () => {
    const log = fakeGoogle()
    browser((q) => ({ state: q.get('state')!, code: 'c' }))
    await (await fresh()).gcal.connect()
    const { gcal } = await fresh()
    await gcal.remove('me@x.com')
    expect(JSON.parse(read(googleFile()))).toEqual([])
    expect(log.find((c) => c.url.endsWith('/revoke'))!.form).toEqual({ token: 'rt-1' })
  })

  it('invalid_grant from Google says "sign in again" and keeps the account on disk', async () => {
    fakeGoogle()
    browser((q) => ({ state: q.get('state')!, code: 'c' }))
    await (await fresh()).gcal.connect()
    const onDisk = read(googleFile())
    fakeGoogle({ refreshError: { status: 400, body: { error: 'invalid_grant' } } })
    const { gcal } = await fresh()
    await gcal.refresh()
    expect(gcal.get().accounts[0].error).toMatch(/sign in again/i)
    expect(read(googleFile())).toBe(onDisk)
  })

  it('keychain declined during refresh: the account shows an error, google.json NOT wiped, the next refresh asks again and recovers', async () => {
    fakeGoogle()
    browser((q) => ({ state: q.get('state')!, code: 'c' }))
    await (await fresh()).gcal.connect()
    const onDisk = read(googleFile())
    const log = fakeGoogle()
    h.keychain.mode = 'declined'
    const { gcal } = await fresh()
    await gcal.refresh()
    expect(gcal.get().accounts[0].error).toBeTruthy()
    expect(read(googleFile())).toBe(onDisk)
    expect(log.some((c) => c.form?.grant_type === 'refresh_token')).toBe(false) // nothing sent to Google without the token
    h.keychain.mode = 'ok'
    await gcal.refresh()
    expect(gcal.get().accounts[0].error).toBeUndefined()
    expect(log.find((c) => c.form?.grant_type === 'refresh_token')!.form!.refresh_token).toBe('rt-1')
  })

  it('tampered / garbage refresh token on disk: the account shows an error, no crash, nothing sent to Google, file kept', async () => {
    const log = fakeGoogle()
    for (const token of ['garbage', '', Buffer.alloc(40).toString('base64')]) {
      const saved = [{ email: 'me@x.com', token }]
      writeFileSync(googleFile(), JSON.stringify(saved))
      const { gcal } = await fresh()
      await gcal.refresh()
      expect(gcal.get().accounts[0].error).toBeTruthy()
      expect(JSON.parse(read(googleFile()))).toEqual(saved)
    }
    expect(log).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('meeting card', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe]), randomBytes(2000)])

  it('postCard uploads the card bytes untouched (length, filename, body) and puts the title on it', async () => {
    h.png = PNG
    const upload: { body?: any } = {}
    const calls: SlackCall[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      const method = url.startsWith('https://upload.test') ? 'UPLOAD' : url.replace(/^.*\/api\//, '')
      calls.push({ method, auth: init.headers?.Authorization, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body })
      if (method === 'UPLOAD') upload.body = init.body
      const r: Record<string, any> = {
        'files.getUploadURLExternal': { ok: true, upload_url: 'https://upload.test/x', file_id: 'F1' },
        'chat.postMessage': { ok: true, channel: 'C1', ts: '1.2', message: { blocks: [{ type: 'image' }] } },
        'chat.getPermalink': { ok: true, permalink: 'https://slack/p' },
      }
      return { ok: true, status: 200, json: async () => r[method] ?? { ok: true } }
    }))
    const { slack } = await fresh()
    writeFileSync(slackFile(), JSON.stringify({ token: await (await import('./native')).secrets.seal('xoxb-1'), team: 'T' }))
    const card = await slack.renderCard('Kickoff', 'Thu · 30 min')
    await slack.postCard('C1', card, 'Kickoff', 'Thu · 30 min', '## Notes\n- one', '@Me shared', [], 1)
    const first = calls.find((c) => c.method === 'files.getUploadURLExternal')!
    expect(first.body).toMatchObject({ filename: 'meeting.png', length: String(PNG.length), alt_txt: 'Kickoff' })
    expect(Buffer.from(upload.body).equals(PNG)).toBe(true)
    expect(calls.find((c) => c.method === 'chat.postMessage')!.body.text).toBe('Kickoff')
  })
})
