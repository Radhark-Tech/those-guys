import { expect, it, afterEach, vi } from 'vitest'
import { createServer } from 'node:http'
import { createServer as tcp } from 'node:net'
import { createServer as https } from 'node:https'
import { createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { post, retryAfter, validateUrl, type Post } from './webhooksTransport'

const clean: (() => void)[] = []
afterEach(() => { for (const close of clean.splice(0)) close() })
const access = { allowLocal: true, allowHttp: true }
const request = (url: string): Post => ({ url, access, body: '{"id":"evt_a","event":"agent.completed","note":"ação"}', key: 'a_B-1', signal: new AbortController().signal })
async function listen(server: ReturnType<typeof tcp>) {
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res))
  clean.push(() => server.close())
  return (server.address() as { port: number }).port
}

it('sends raw signed bytes directly to a pinned address, without following a redirect', async () => {
  let calls = 0
  const port = await listen(createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const h = req.headers, ts = h['x-those-guys-timestamp'], delivery = h['x-those-guys-delivery-id']
    expect(h.host).toBe('receiver.invalid:' + port)
    expect(req.url).toBe('/hook?q=x')
    expect(Buffer.concat(chunks).toString()).toBe(input.body)
    expect(h['x-those-guys-signature']).toBe('sha256=' + createHmac('sha256', input.key).update(ts + '.evt_a.' + delivery + '.' + input.body).digest('hex'))
    calls++
    res.writeHead(302, { location: '/again' }).end('never retained')
  }))
  const input = request('http://receiver.invalid:' + port + '/hook?q=x')
  const first = await post(input, { resolve: async () => ['127.0.0.1'] })
  expect(first.code).toBe(302)
  expect(JSON.stringify(first)).not.toContain('never retained')
  for (const answers of [['127.0.0.1','8.8.8.8'],['127.0.0.1','::ffff:127.0.0.1'],['169.254.169.254']])
    expect((await post(input, { resolve: async () => answers })).reason).toBe('blocked')
  expect(calls).toBe(1)
})

it('validates special networks and both consent flags', () => {
  for (const ip of ['0.0.0.0','[::]','[::ffff:a00:1]','[fd00:ec2::254]','[fe80::1]','[fc::1]','224.0.0.1','100.100.100.200','168.63.129.16','user@localhost','localhost/#'])
    expect(() => validateUrl('https://' + ip, access)).toThrow()
  for (const ip of ['[::1]','[fd00::1]','127.1','10.0.0.9']) {
    expect(() => validateUrl('http://' + ip, access)).not.toThrow()
    for (const flags of [{ allowLocal: false }, { allowHttp: false }]) expect(() => validateUrl('http://' + ip, { ...access, ...flags })).toThrow()
  }
})

it('honors retry dates and times out a stalled connection', async () => {
  const port = await listen(createServer((req, res) => {
    if (req.url === '/') res.writeHead(429, { 'Retry-After': '60' }).end()
  }))
  const input = request('http://127.0.0.1:' + port)
  const now = Date.now()
  expect((await post(input)).retryAt).toBeGreaterThanOrEqual(now + 60000)
  expect(retryAfter('Thu, 01 Jan 1970 00:01:00 GMT', 0)).toBe(60000)
  expect(retryAfter('99999999999', 0)).toBe(3600000)
  expect(retryAfter('Fri, 01 Jan 2100 00:00:00 GMT', 0)).toBe(3600000)
  expect((await post(request(input.url + '/stall'), { timeout: 60 })).reason).toBe('timeout')
})

it('checks the TLS chain and original hostname on the pinned socket', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-hooks-'))
  clean.push(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=receiver.invalid','-addext','subjectAltName=DNS:receiver.invalid','-keyout','key','-out','cert'], { cwd: dir, stdio: 'ignore' })
  const cert = readFileSync(join(dir,'cert'),'utf8')
  const port = await listen(https({ cert, key: readFileSync(join(dir,'key')) }, (_req,res) => res.writeHead(204).end()))
  const resolve = async () => ['127.0.0.1']
  const input = request('https://receiver.invalid:' + port)
  expect(await post(input, { resolve, ca: [cert] })).toMatchObject({ code: 204 })
  expect((await post(input, { resolve })).reason).toBe('tls')
  expect((await post(request('https://other.invalid:' + port), { resolve, ca: [cert] })).reason).toBe('tls')
})

it('consumes interim headers before the final response and measures elapsed time independently of wall time', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date,'now').mockReturnValue(now)
  try {
    const port = await listen(tcp((socket) => socket.once('data', () => {
      clock.mockReturnValue(now - 60000)
      socket.write('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n')
      setTimeout(() => socket.end('\r\nHTTP/1.1 204 No Content\r\n\r\n'), 15)
    })))
    const result = await post(request('http://127.0.0.1:' + port))
    expect(result.code).toBe(204)
    expect(result.at).toBe(now)
    expect(result.durationMs).toBeGreaterThan(0)
  } finally { clock.mockRestore() }
})
