import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { distrusted, setProjects, strange, upToRepo } from './trust'

it('knows the folders of projects you don’t trust, by the innermost project', () => {
  const p = (id: string, path: string, trust?: 'ask' | 'no') => ({ id, path, name: id, color: '', trust })
  setProjects(() => [p('mine', '/code/mine'), p('new', '/code/new', 'ask'), p('no', '/code/mine/vendor', 'no'), p('in', '/code/new/ok')])
  expect(['mine', 'new', 'no', 'gone'].map(distrusted)).toEqual([false, true, true, false])
  expect(['/code/new', '/code/New/src', '/code/mine/vendor/x'].every(strange)).toBe(true)
  expect(['/code/mine', '/code/newer', '/code/new/ok/src', '/elsewhere'].some(strange)).toBe(false)
  setProjects(() => [])
})

it('goes up to the repo’s root, and nowhere without one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-up-'))
  mkdirSync(join(dir, 'r/a/b'), { recursive: true })
  expect(upToRepo(join(dir, 'r/a/b'))).toEqual([join(dir, 'r/a/b')])
  mkdirSync(join(dir, 'r/.git'))
  expect(upToRepo(join(dir, 'r/a/b'))).toEqual([join(dir, 'r/a/b'), join(dir, 'r/a'), join(dir, 'r')])
})
