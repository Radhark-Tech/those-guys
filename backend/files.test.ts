import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../sidecar/host', () => ({ desktop: {} }))
const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))
import { pWrite, search } from './files'

const writeText = (root: string, p: string, text: string) => pWrite([root], p, new TextEncoder().encode(text))

describe('project boundary', () => {
  let root: string, outside: string
  beforeEach(() => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'tg-files-')))
    root = join(base, 'project')
    outside = join(base, 'outside.txt')
    mkdirSync(root)
  })

  it('writes new files inside', async () => {
    await writeText(root, join(root, 'new.txt'), 'hi')
    expect(readFileSync(join(root, 'new.txt'), 'utf8')).toBe('hi')
  })

  it('refuses traversal, outside links, and dangling outside links', async () => {
    await expect(writeText(root, join(root, '../outside.txt'), 'x')).rejects.toThrow(/outside/)
    expect(existsSync(outside)).toBe(false)

    symlinkSync('../outside.txt', join(root, 'dangling.txt'))
    await expect(writeText(root, join(root, 'dangling.txt'), 'x')).rejects.toThrow(/outside/)
    expect(existsSync(outside)).toBe(false)

    writeFileSync(outside, 'keep')
    symlinkSync('../outside.txt', join(root, 'link.txt'))
    await expect(writeText(root, join(root, 'link.txt'), 'x')).rejects.toThrow(/outside/)
    expect(readFileSync(outside, 'utf8')).toBe('keep')
  })
})

describe('search', () => {
  it('falls back to git grep when rg is missing', async () => {
    execFile.mockImplementation((cmd: string, _args: string[], _o: object, cb: (e: any, r?: any) => void) => {
      if (cmd.endsWith('/rg') || cmd === 'rg') cb(Object.assign(new Error('spawn rg ENOENT'), { code: 'ENOENT' }))
      else cb(null, { stdout: 'src/a.ts:3:5:const needle = 1\n', stderr: '' })
    })
    expect(await search('/repo', 'needle', {})).toEqual([{ path: 'src/a.ts', line: 3, col: 5, len: 6, text: 'const needle = 1' }])
  })

  it('reports a bad pattern instead of "no results", and keeps no-match empty', async () => {
    execFile.mockImplementation((_cmd: string, _args: string[], _o: object, cb: (e: any) => void) =>
      cb(Object.assign(new Error('rg failed'), { code: 2, stdout: '', stderr: 'regex parse error:\n    (\nerror: unclosed group' })))
    await expect(search('/repo', '(', { regex: true })).rejects.toThrow('error: unclosed group')

    execFile.mockImplementation((_cmd: string, _args: string[], _o: object, cb: (e: any) => void) => cb(Object.assign(new Error('no match'), { code: 1, stdout: '', stderr: '' })))
    expect(await search('/repo', 'nothing', {})).toEqual([])
  })

  it('says so when neither rg nor git grep can search', async () => {
    execFile.mockImplementation((cmd: string, _args: string[], _o: object, cb: (e: any) => void) =>
      cb(cmd.endsWith('/rg') || cmd === 'rg' ? Object.assign(new Error('spawn rg ENOENT'), { code: 'ENOENT' }) : Object.assign(new Error('git failed'), { code: 128, stdout: '', stderr: 'fatal: not a git repository' })))
    await expect(search('/repo', 'x', {})).rejects.toThrow('not a git repository')
  })
})

describe('replace in files', () => {
  it('matches like the search: literal, smart case, whole word, regex groups', async () => {
    const { replaceIn } = await import('./files')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-repl-')))
    writeFileSync(join(root, 'a.txt'), 'foo food Foo a.b axb\n')
    expect(await replaceIn(root, ['a.txt'], 'a.b', '$1', {})).toBe(1) // literal: no regex, no $ groups
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('foo food Foo $1 axb\n')
    expect(await replaceIn(root, ['a.txt'], 'foo', 'X', { wholeWord: true })).toBe(2) // lowercase query ignores case
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('X food X $1 axb\n')
    expect(await replaceIn(root, ['a.txt'], 'f(o+)d', '[$1]', { regex: true, caseSensitive: true })).toBe(1)
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('X [oo] X $1 axb\n')
    await expect(replaceIn(root, ['../outside.txt'], 'x', 'y', {})).rejects.toThrow(/outside/)
  })
})
