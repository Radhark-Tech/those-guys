import { describe, it, expect, vi } from 'vitest'
import { connect, type Socket } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'tg-mcp-'))
vi.mock('../sidecar/host', () => ({}))
vi.mock('./store', () => ({ dataDir: () => dir }))
vi.mock('./pty', () => ({}))
vi.mock('./ports', () => ({ list: async () => ({ list: [{ port: 5173, project: 'p', process: 'vite', bind: 'local' }], tunnel: null }) }))
vi.mock('./chats', () => ({}))
vi.mock('./accounts', () => ({}))
vi.mock('./tasks', () => ({ listTasks: () => [] }))
vi.mock('./meetings', () => ({
  listMeetings: () => [{ id: 'm1', title: 'Kickoff', startedAt: 0 }],
  getMeeting: () => ({ meta: { title: 'Kickoff', startedAt: 0 }, summary: '# Decisions', transcript: '**Me** hi' }),
}))
const flow = { id: 'ship', name: 'Ship it', prompt: 'Release.', schedule: null, on: null, model: { accountId: 'a', model: 'default', effort: 'low' }, mode: 'auto', enabled: false, projects: [], runs: [] }
const ran: string[] = []
vi.mock('./workflows', () => ({
  listWorkflows: () => [flow],
  recipeFile: (id: string) => `/r/${id}.md`,
  runWorkflow: (id: string) => (ran.push(id), ['c1']),
}))
import { startMcp, stopMcp, socketPath, startCli, cliSocketPath, openTarget } from './mcp'

const deps = { projects: () => [{ id: 'p1', name: 'p', path: '/p', color: '' }], openPath: () => { throw new Error('no') }, window: () => undefined }

/** A bare JSON-RPC client over the socket: send one request, get its response (or null if the socket closes). */
async function client() {
  const sock: Socket = connect(socketPath())
  await new Promise((r) => sock.once('connect', r))
  let buf = ''
  const pending = new Map<number, (v: any) => void>()
  sock.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i))
      buf = buf.slice(i + 1)
      pending.get(msg.id)?.(msg)
    }
  })
  sock.on('close', () => pending.forEach((f) => f(null)))
  let id = 0
  const req = (method: string, params: object = {}) =>
    new Promise<any>((r) => {
      pending.set(++id, r)
      if (sock.destroyed) return r(null)
      sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  await req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
  sock.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  return { sock, call: (name: string) => req('tools/call', { name, arguments: {} }) }
}

describe('agent control off', () => {
  it('drops connected clients and accepts fresh ones after re-enabling', async () => {
    startMcp(deps)
    await new Promise((r) => setTimeout(r, 50))
    const a = await client()
    expect((await a.call('projects_list')).result.content[0].text).toContain('p1')
    expect((await a.call('ports_list')).result.content[0].text).toContain('http://localhost:5173')
    expect((await a.call('workflows_list')).result.content[0].text).toContain('ship')
    expect((await a.call('workflow_run')).result.isError).toBe(true) // agents can't run workflows

    stopMcp()
    await new Promise((r) => a.sock.destroyed ? r(null) : a.sock.once('close', r))
    expect(await a.call('projects_list')).toBeNull()

    startMcp(deps)
    await new Promise((r) => setTimeout(r, 50))
    const b = await client()
    expect((await b.call('projects_list')).result.content[0].text).toContain('p1')
    stopMcp()
  })
})

describe('the tg command', () => {
  it('works over its own socket with agent control off', async () => {
    startCli(deps)
    await new Promise((r) => setTimeout(r, 50))
    process.env.TG_SOCK = cliSocketPath()
    const { main } = await import('../sidecar/cli')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await main(['projects', '--json'])
    await main(['meeting'])
    await main(['meeting', 'latest', '--transcript'])
    await main(['workflow', 'run', 'Ship', 'it'])
    await main(['workflows'])
    expect(log.mock.calls.map((c) => c[0])).toEqual([JSON.stringify([{ id: 'p1', name: 'p', path: '/p' }], null, 2), '# Decisions', '**Me** hi', 'c1', 'ship  Ship it  on demand  off  '])
    expect(ran).toEqual(['ship'])
    log.mockRestore()
  })
})

describe('file_open target', () => {
  it('matches a project through a symlinked spelling of its path', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-open-')))
    mkdirSync(join(root, 'real'))
    writeFileSync(join(root, 'real', 'a.md'), '')
    symlinkSync(join(root, 'real'), join(root, 'link'))
    const projects = [{ id: 'p1', name: 'p', path: join(root, 'link'), color: '' }]
    expect(openTarget(projects, join(root, 'real', 'a.md'))).toEqual({ projectId: 'p1', path: join(root, 'link', 'a.md') })
    expect(openTarget(projects, join(root, 'link', 'new.md'))).toEqual({ projectId: 'p1', path: join(root, 'link', 'new.md') })
    expect(openTarget(projects, '/elsewhere/b.md')).toEqual({ projectId: undefined, path: '/elsewhere/b.md' })
  })
})
