import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const procs: any[] = []
vi.mock('node:child_process', () => ({
  execFile: () => {},
  execFileSync: () => '',
  spawn: () => {
    const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    procs.push(p)
    return p
  },
}))
vi.mock('../sidecar/host', () => ({ app: { packaged: false, resources: '' } }))
vi.mock('node:module', () => ({ createRequire: () => ({ resolve: () => '/x/package.json' }) }))
import { startServer, sendToServer } from './lsp'

describe('language server restart', () => {
  it("an old server's late exit leaves its replacement registered", async () => {
    const wc = { isDestroyed: () => false, send: vi.fn() }
    startServer(wc as any, 'p1', '/p', 'typescript')
    startServer(wc as any, 'p1', '/p', 'typescript')
    const [a, b] = procs
    a.emit('exit', 0)
    expect(wc.send).not.toHaveBeenCalledWith('tg:event', 'lsp:exit', expect.anything())
    let got = ''
    b.stdin.on('data', (d: Buffer) => (got += d))
    await sendToServer('p1:typescript', { jsonrpc: '2.0', method: 'ping' } as any)
    await new Promise((r) => setTimeout(r, 10))
    expect(got).toContain('ping')
  })
})
