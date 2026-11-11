import { afterAll, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const root = mkdtempSync(join(tmpdir(), 'tg-versions-'))
vi.mock('./store', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  return {
    dataDir: () => root,
    load: (n: string, f: unknown) => { try { return JSON.parse(fs.readFileSync(path.join(root, n), 'utf8')) } catch { return f } },
    save: (n: string, d: unknown) => { fs.mkdirSync(path.dirname(path.join(root, n)), { recursive: true }); fs.writeFileSync(path.join(root, n), JSON.stringify(d)) },
  }
})
import { inside, restore, snapshot, versionBytes, versions } from './deskVersions'
afterAll(() => rmSync(root, { recursive: true, force: true }))
const dir = join(root, 'out', 'chat1234')
mkdirSync(join(dir, 'sub'), { recursive: true })

it('records a version only when the content changed, and restoring keeps every later version', () => {
  writeFileSync(join(dir, 'sub', 'report.md'), 'one')
  snapshot('chat1234-id', dir)
  snapshot('chat1234-id', dir)
  writeFileSync(join(dir, 'sub', 'report.md'), 'two')
  const [v1, v2] = versions('chat1234-id', dir, 'sub/report.md')
  expect(versions('chat1234-id', dir, 'sub/report.md')).toHaveLength(2)
  expect(new TextDecoder().decode(versionBytes('chat1234-id', 'sub/report.md', v1.hash))).toBe('one')
  expect(() => restore('chat1234-id', dir, 'sub/report.md', v1.hash, 'stale')).toThrow('changed since')
  restore('chat1234-id', dir, 'sub/report.md', v1.hash, v2.hash)
  expect(readFileSync(join(dir, 'sub', 'report.md'), 'utf8')).toBe('one')
  expect(versions('chat1234-id', dir, 'sub/report.md').map((v) => v.hash)).toEqual([v1.hash, v2.hash, v1.hash])
})

it('never reads outside the chat folder or another chat’s versions', () => {
  writeFileSync(join(root, 'secret.txt'), 'x')
  symlinkSync(join(root, 'secret.txt'), join(dir, 'link.txt'))
  expect(inside(dir, 'link.txt')).toBeNull()
  expect(inside(dir, '../secret.txt')).toBeNull()
  expect(inside(dir, '.hidden')).toBeNull()
  const [v] = versions('chat1234-id', dir, 'sub/report.md')
  expect(() => versionBytes('other-chat', 'sub/report.md', v.hash)).toThrow('No such version')
})
