import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createServer, type Server } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('./log', () => ({ log: () => {} }))
import { sandboxed } from './peer'

const path = join(mkdtempSync(join(tmpdir(), 'tg-peer-')), 's.sock')
let server: Server
beforeAll(() => new Promise<void>((ok) => { server = createServer((s) => void s.end(sandboxed(s) ? 'no' : 'yes')).listen(path, ok) }))
afterAll(() => void server.close())
const ask = (cmd: string, args: string[]) => new Promise<string>((ok) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] })
  let out = ''
  p.stdout.on('data', (d) => (out += d))
  p.on('close', () => ok(out))
})

// what an agent's CLI and a sandboxed agent (Codex runs its commands under seatbelt) look like to the app's sockets
test.runIf(process.platform === 'darwin')('lets an ordinary process in, and not a sandboxed one', async () => {
  expect(await ask('nc', ['-U', path])).toBe('yes')
  expect(await ask('sandbox-exec', ['-p', '(version 1)(allow default)(deny file-write*)', 'nc', '-U', path])).toBe('no')
  expect(await ask('sandbox-exec', ['-p', '(version 1)(allow default)(deny file-write*)', '/bin/sh', '-c', `nc -U ${path}`])).toBe('no')
})
