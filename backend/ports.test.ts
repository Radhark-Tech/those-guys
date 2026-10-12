import { describe, expect, it, vi } from 'vitest'
import { homedir } from 'node:os'

vi.mock('electron', () => ({}))
vi.mock('./store', () => ({ dataDir: () => '/tmp' }))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
vi.mock('./pty', () => ({ shellList: () => [], onConflict: () => {} }))
import { attribute, etime, freePort, label, parseCwd, parseDf, parseDocker, parseLsof, parsePs, rootOf } from './ports'
import { createServer } from 'node:net'

const LSOF = 'p501\ncnode\nf23\nn127.0.0.1:5173\nf24\nn[::1]:5173\np777\ncpython3.12\nf3\nn*:8000\np900\ncnode\nf5\nn127.0.0.1:3000\np950\nccom.docker.backend\nf9\nn*:8080\n'
const PS = `  1     0  1000 10-02:03:04 /sbin/launchd
  400     1  5000    01:00:00 /bin/zsh -l
  450   400  3000       05:00 pnpm dev
  501   450 188416       00:12 node /Users/me/shop/node_modules/.bin/vite
  777     1 40000       03:00 /usr/bin/python3.12 -m http.server
  900     1 50000    02:00:00 node server.js
  950     1 90000    02:00:00 /Applications/Docker.app/Contents/MacOS/com.docker.backend
`

describe('reading lsof, ps and docker', () => {
  it('merges IPv4 and IPv6 sockets of a process', () => {
    expect(parseLsof(LSOF)).toEqual([
      { pid: 501, cmd: 'node', port: 5173, addrs: ['127.0.0.1', '[::1]'] },
      { pid: 777, cmd: 'python3.12', port: 8000, addrs: ['*'] },
      { pid: 900, cmd: 'node', port: 3000, addrs: ['127.0.0.1'] },
      { pid: 950, cmd: 'com.docker.backend', port: 8080, addrs: ['*'] },
    ])
    expect(parseCwd('p900\nfcwd\nn/Users/me/blog\n')).toEqual(new Map([[900, '/Users/me/blog']]))
  })
  it('reads uptime, memory and parents', () => {
    expect(etime('00:12')).toBe(12)
    expect(etime('01:00:00')).toBe(3600)
    expect(etime('10-02:03:04')).toBe(10 * 86400 + 2 * 3600 + 3 * 60 + 4)
    expect(parsePs(PS).get(501)).toEqual({ ppid: 450, rss: 188416, uptime: 12, args: 'node /Users/me/shop/node_modules/.bin/vite' })
  })
  it('names an interpreter by what it runs', () => {
    expect(label('node', 'node /Users/me/shop/node_modules/.bin/vite')).toBe('vite')
    expect(label('node', 'node /x/node_modules/.pnpm/next@15/node_modules/next/dist/bin/next dev')).toBe('next')
    expect(label('python3.12', '/usr/bin/python3.12 -m http.server')).toBe('http.server')
    expect(label('node', 'node server.js')).toBe('server.js')
    expect(label('postgres', 'postgres -D /data')).toBe('postgres')
  })
  it("reads a container's published TCP ports and its compose folder", () => {
    const out = JSON.stringify({ ID: 'abc', Names: 'shop-web-1', Image: 'nginx', Ports: '0.0.0.0:8080->80/tcp, :::8080->80/tcp, 127.0.0.1:5432->5432/tcp, 53/udp', Labels: 'com.docker.compose.project.working_dir=/Users/me/shop,x=y' })
    expect(parseDocker(out + '\nnot json')).toEqual([
      { id: 'abc', name: 'shop-web-1', image: 'nginx', host: 8080, target: 80, lan: true, dir: '/Users/me/shop' },
      { id: 'abc', name: 'shop-web-1', image: 'nginx', host: 5432, target: 5432, lan: false, dir: '/Users/me/shop' },
    ])
  })
})

describe('docker disk use', () => {
  it('reads what cleanup would free per kind', () => {
    const out = [
      '{"Active":"10","Reclaimable":"5.617GB (47%)","Size":"11.78GB","TotalCount":"65","Type":"Images"}',
      '{"Active":"0","Reclaimable":"20.68MB (100%)","Size":"20.68MB","TotalCount":"11","Type":"Containers"}',
      '{"Active":"4","Reclaimable":"5.617GB (85%)","Size":"6.602GB","TotalCount":"110","Type":"Local Volumes"}',
      '{"Active":"0","Reclaimable":"2.794GB","Size":"9.544GB","TotalCount":"283","Type":"Build Cache"}',
    ].join('\n')
    expect(parseDf(out)).toEqual({
      images: { total: 65, active: 10, reclaimable: '5.617GB' },
      containers: { total: 11, active: 0, reclaimable: '20.68MB' },
      volumes: { total: 110, active: 4, reclaimable: '5.617GB' },
      cache: { total: 283, active: 0, reclaimable: '2.794GB' },
    })
    expect(parseDf('').cache).toEqual({ total: 0, active: 0, reclaimable: '0B' }) // daemon down
  })
})

describe('which project a port is for', () => {
  const projects = [{ id: 'p1', name: 'shop', path: '/Users/me/shop', color: '' }, { id: 'p2', name: 'api', path: '/Users/me/api', color: '' }]
  const list = attribute(parseLsof(LSOF), {
    procs: parsePs(PS),
    shells: [{ id: 'pty-1', pid: 400, owner: 'p1' }],
    cwds: new Map([[777, '/Users/me/api/docs'], [900, '/Users/me/blog/src']]),
    projects,
    containers: [{ id: 'abc', name: 'shop-web-1', image: 'nginx', host: 8080, target: 80, lan: true, dir: '/Users/me/shop' }, { id: 'def', name: 'pg', image: 'postgres', host: 5432, target: 5432, lan: false }],
    has: (p) => p === '/Users/me/blog/package.json',
  })
  const at = (port: number) => list.find((l) => l.port === port)!

  it("goes by the app's shell a server runs under", () => {
    expect(at(5173)).toMatchObject({ ptyId: 'pty-1', projectId: 'p1', project: 'shop', process: 'vite', bind: 'local', rss: 188416, uptime: 12 })
  })
  it('else by the open project its folder is in, left behind when its shell is gone', () => {
    expect(at(8000)).toMatchObject({ projectId: 'p2', project: 'api', bind: 'lan', dead: true })
    expect(at(8000).ptyId).toBeUndefined()
  })
  it('else by the folder it runs in, named from its package.json', () => {
    expect(at(3000)).toMatchObject({ project: 'blog', folder: '/Users/me/blog' })
    expect(at(3000).projectId).toBeUndefined()
  })
  it("puts Docker on Docker Desktop's process, or on a row of its own", () => {
    expect(at(8080)).toMatchObject({ pid: 950, docker: { id: 'abc', name: 'shop-web-1', target: 80 }, projectId: 'p1', dead: false })
    expect(at(5432)).toMatchObject({ pid: 0, process: 'docker', bind: 'local', docker: { id: 'def' } })
    expect(list.map((l) => l.port)).toEqual([3000, 5173, 5432, 8000, 8080])
  })
  it('stops looking for a project root at home', () => {
    expect(rootOf(homedir() + '/x', () => true)).toBe(homedir() + '/x')
    expect(rootOf(homedir(), () => true)).toBeUndefined()
    expect(rootOf('/', () => true)).toBeUndefined()
  })
})

describe('free port', () => {
  it('skips a port in use and ones the scan saw', async () => {
    const s = createServer()
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    const busy = (s.address() as { port: number }).port
    const p = await freePort(busy - 1, new Set([busy + 1]))
    expect(p).not.toBe(busy)
    expect(p).not.toBe(busy + 1)
    s.close()
  })
})
