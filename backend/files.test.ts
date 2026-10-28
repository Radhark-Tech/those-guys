import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync, realpathSync, lstatSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('../sidecar/host', () => ({ desktop: {} }))
const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))
import { pWrite, pRename, renamePath, search, matcher } from './files'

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

  it('renames a symlink itself, not what it points to', async () => {
    mkdirSync(join(root, 'pkg'))
    symlinkSync('pkg', join(root, 'link'))
    await renamePath(root, join(root, 'link'), join(root, 'link2'))
    expect(existsSync(join(root, 'pkg'))).toBe(true)
    expect(lstatSync(join(root, 'link2')).isSymbolicLink()).toBe(true)
  })

  it('renames by case only, even where the disk ignores case', async () => {
    writeFileSync(join(root, 'case.txt'), '')
    await renamePath(root, join(root, 'case.txt'), join(root, 'CASE.txt'))
    expect(readdirSync(root)).toContain('CASE.txt')
  })

  it('editor rename (file provider) moves a link itself and renames by case', async () => {
    mkdirSync(join(root, 'pkg'))
    symlinkSync('pkg', join(root, 'link'))
    await pRename([root], join(root, 'link'), join(root, 'link2'))
    expect(lstatSync(join(root, 'link2')).isSymbolicLink()).toBe(true)
    writeFileSync(join(root, 'case.txt'), '')
    await pRename([root], join(root, 'case.txt'), join(root, 'CASE.txt'))
    expect(readdirSync(root)).toContain('CASE.txt')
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
  it('whole word and case match like the search', () => {
    expect([...'run --force now\nx--force\n'.matchAll(matcher('--force', { wholeWord: true }))].map((m) => m.index)).toEqual([4])
    expect(matcher('A', {}).flags).toContain('i') // capitals don't make it case-sensitive
    expect(matcher('a', { caseSensitive: true }).flags).not.toContain('i')
  })

  it('matches like the search: literal, case, whole word, regex groups', async () => {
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
