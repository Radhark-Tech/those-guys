// Node 22.23+. One destination per process. Use --check for the offline vector.
import assert from 'node:assert/strict'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

type Headers = Record<string, string>
const prefix = 'x-those-guys-'
function sign(key: string, h: Headers, body: Buffer) {
  const text = [h.timestamp, h['event-id'], h['delivery-id'], ''].join('.')
  return 'sha256=' + createHmac('sha256', key).update(text).update(body).digest('hex')
}

function receiver(key: string, timeout = 0, report: (message: string) => void = console.log) {
  const arrivals = new Map<string, number | null>()
  function tick(now: number) {
    for (const [instance, at] of arrivals) {
      if (at !== null && now - at > timeout) {
        arrivals.set(instance, null)
        report('unknown ' + instance)
      }
    }
  }
  const seen = new Set<string>(), latest = new Map<string, number>()
  const receive = (raw: string[], body: Buffer, now: number) => {
    const h: Headers = Object.create(null)
    for (let i = 0; i < raw.length; i += 2) {
      const name = raw[i].toLowerCase()
      if (!name.startsWith(prefix)) continue
      const field = name.slice(prefix.length)
      if (field in h) return 'invalid'
      h[field] = raw[i + 1]
    }
    if (!h.event || !/^[0-9]{1,12}$/.test(h.timestamp) || Math.abs(now - Number(h.timestamp)) > 300 ||
        !/^dlv_[0-9a-f-]{36}$/.test(h['delivery-id']) || !/^evt_[0-9a-f]{32}$/.test(h['event-id']) ||
        !/^sha256=[0-9a-f]{64}$/.test(h.signature) ||
        !timingSafeEqual(Buffer.from(sign(key, h, body)), Buffer.from(h.signature))) return 'invalid'
    let e
    try {
      e = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
    } catch {
      return 'invalid'
    }
    const instance = e?.source?.instance_id
    if (e?.version !== 1 || e.source?.application !== 'those-guys' || !/^ins_[0-9a-f]{32}$/.test(instance) ||
        !Number.isSafeInteger(e.seq) || e.seq < 1 || typeof e.test !== 'boolean' ||
        !e.data || typeof e.data !== 'object' || Array.isArray(e.data) ||
        e.id !== h['event-id'] || e.event !== h.event) return 'invalid'
    if (e.test) return 'test'
    const identity = instance + '/' + e.id
    if (seen.has(identity)) return 'duplicate'
    seen.add(identity)
    if (e.event === 'state.snapshot') {
      if (e.seq <= (latest.get(instance) ?? 0)) return 'stale'
      latest.set(instance, e.seq)
      if (timeout) {
        if (arrivals.get(instance) === null) report('recovered ' + instance)
        arrivals.set(instance, now)
      }
    }
    return 'accepted'
  }
  return Object.assign(receive, { tick })
}

function check() {
  const v = JSON.parse(readFileSync(new URL('./vector.json', import.meta.url), 'utf8'))
  const notices: string[] = []
  const receive = receiver(v.key, 130, message => notices.push(message))
  const h: Headers = v.headers, b = Buffer.from(v.body), now = Number(h['X-Those-Guys-Timestamp'])
  const raw = Object.entries(h).flat()
  assert.equal(receiver(v.key)(raw, b, now + 300), 'accepted')
  assert.equal(receiver('A'.repeat(43))(raw, b, now), 'invalid')
  assert.equal(receive(Object.entries({ ...h, 'X-Those-Guys-Signature': 'sha256=' + '0'.repeat(64) }).flat(), b, now), 'invalid')
  assert.equal(receive(Object.entries({ ...h, 'X-Those-Guys-Timestamp': String(now + 1) }).flat(), b, now), 'invalid')
  assert.equal(receive(raw, Buffer.concat([b, Buffer.from(' ')]), now), 'invalid')
  for (const offset of [-301, 301]) assert.equal(receive(raw, b, now + offset), 'invalid')
  for (const name of Object.keys(h)) {
    assert.equal(receive(Object.entries(h).filter(([k]) => k !== name).flat(), b, now), 'invalid')
    assert.equal(receive([...raw, name.toLowerCase(), h[name]], b, now), 'invalid')
  }
  assert.equal(receive(Object.entries({ ...h, 'X-Those-Guys-Event': 'agent.started' }).flat(), b, now), 'invalid')
  assert.equal(receive(raw, b, now), 'accepted')
  const instance = JSON.parse(v.body).source.instance_id
  receive.tick(now + 130)
  assert.equal(notices.length, 0)
  receive.tick(now + 131)
  receive.tick(now + 132)
  assert.deepEqual(notices, ['unknown ' + instance])
  const disabled = receiver(v.key, 0, message => notices.push(message))
  assert.equal(disabled(raw, b, now), 'accepted')
  disabled.tick(now + 999)
  for (const [seq, expected] of [[42, 'duplicate'], [90, 'test'], [41, 'stale'], [43, 'accepted']] as const) {
    const e = JSON.parse(v.body)
    if (seq !== 42) Object.assign(e, { seq, test: seq === 90, id: 'evt_' + seq.toString(16).padStart(32, '0') })
    const body = Buffer.from(JSON.stringify(e))
    const headers: Headers = { ...h, 'X-Those-Guys-Event-Id': e.id, 'X-Those-Guys-Delivery-Id': 'dlv_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    headers['X-Those-Guys-Signature'] = sign(v.key, Object.fromEntries(Object.entries(headers).map(([k, val]) => [k.toLowerCase().slice(prefix.length), val])), body)
    assert.equal(receive(Object.entries(headers).flat(), body, now + 140), expected)
    if (expected !== 'accepted') assert.deepEqual(notices, ['unknown ' + instance])
  }
  receive.tick(now + 270)
  assert.deepEqual(notices, ['unknown ' + instance, 'recovered ' + instance])
  receive.tick(now + 271)
  assert.equal(notices.at(-1), 'unknown ' + instance)
  console.log('TypeScript checks passed')
}

if (process.argv.includes('--check')) {
  check()
} else {
  const key = process.env.TG_WEBHOOK_KEY
  if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('Set TG_WEBHOOK_KEY to the saved destination key')
  const timeout = process.env.TG_SNAPSHOT_TIMEOUT ?? '0'
  if (!/^[0-9]{1,8}$/.test(timeout)) throw new Error('Use 0 to disable or a whole number of seconds')
  const receive = receiver(key, Number(timeout))
  if (Number(timeout)) setInterval(() => receive.tick(Math.floor(Date.now() / 1000)), 1000).unref()
  createServer({ requestTimeout: 10000 }, async (req, res) => {
    const length = Number(req.headers['content-length'])
    if (req.method !== 'POST' || req.url !== '/events' || !Number.isInteger(length) || length < 1 || length > 8192) {
      res.writeHead(400).end()
      return
    }
    const chunks: Buffer[] = []
    try {
      for await (const chunk of req) chunks.push(chunk)
    } catch {
      res.destroy()
      return
    }
    const result = receive(req.rawHeaders, Buffer.concat(chunks), Math.floor(Date.now() / 1000))
    console.log(result)
    res.writeHead(result === 'invalid' ? 401 : 204).end()
  }).listen(8787, '127.0.0.1')
}
