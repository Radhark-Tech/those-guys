import { it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatMeta, LogEntry } from '../shared/types'
const fake = vi.hoisted(() => ({ home: '', prefs: {} as Record<string, unknown>, chats: [] as ChatMeta[], log: [] as LogEntry[], notes: [] as string[] }))
vi.mock('./chats', () => ({
  allChats: () => fake.chats,
  isBusy: () => false,
  logOf: () => fake.log,
  update: (id: string, patch: Partial<ChatMeta>) => Object.assign(fake.chats.find((c) => c.id === id)!, patch),
  forkChat: (id: string, note?: string) => { const c = { ...fake.chats.find((x) => x.id === id)!, id: `${id}-moved`, title: 'x (fork)' }; fake.chats.push(c); fake.notes.push(`${c.id}: ${note}`); return c },
  noteIn: (id: string, text: string) => void fake.notes.push(`${id}: ${text}`),
  markDone: (id: string) => void (fake.chats.find((c) => c.id === id)!.done = true),
}))
vi.mock('./look', () => ({ getPrefs: () => fake.prefs }))
vi.mock('./workflows', () => ({ home: () => fake.home }))
import { branches, isTree, merge, moveChat, openTree, release, setProjectLookup, stat, toLocal, whereIs } from './worktrees'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })

it('gives a chat a worktree of its own on a branch, counts what it changed, merges it back and lets it go', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-wt-')))
  fake.home = join(root, 'tg')
  const repo = join(root, 'acme')
  execFileSync('mkdir', [repo])
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'init')
  setProjectLookup((id) => (id === 'p' ? { id: 'p', path: repo, name: 'acme', color: '' } : undefined))
  fake.chats = [{ id: 'c', projectId: 'p', title: '', model: { accountId: 'a', model: 'm', effort: '' }, mode: 'auto', ctx: 0, sessions: {} }]

  const dir = await openTree('c', 'feat/login', true)
  expect(dir).toBe(join(fake.home, 'worktrees', 'acme', 'feat-login'))
  expect(fake.chats[0]).toMatchObject({ cwd: dir, worktree: { branch: 'feat/login' } })
  const proj = { id: 'p', path: repo, name: 'acme', color: '' }
  expect([isTree(proj, dir), isTree(proj, repo), isTree(proj, root), isTree({ ...proj, path: root }, dir)]).toEqual([true, false, false, false]) // what Code may open as the project's
  expect((await branches('p')).list).toEqual(expect.arrayContaining([{ name: 'main' }, { name: 'feat/login', tree: dir }]))
  await expect(openTree('c', 'main', false)).rejects.toThrow(/project folder/) // main is the project folder's
  // a shell's folder for its branch chip: the project folder, the worktree (a subfolder too, by a symlink too), elsewhere
  execFileSync('ln', ['-s', root, join(root, 'link')])
  expect(await whereIs('p', repo)).toEqual({})
  expect(await whereIs('p', join(dir, 'sub'))).toEqual({ branch: 'feat/login' })
  expect(await whereIs('p', join(root, 'link', 'tg', 'worktrees', 'acme', 'feat-login'))).toEqual({ branch: 'feat/login' })
  expect(await whereIs('p', root)).toBeNull()
  expect(await whereIs('p', repo + '-other')).toBeNull()

  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(dir, 'b.txt'), 'new\n')
  expect(await stat('c')).toEqual({ branch: 'feat/login', base: 'main', files: 2, add: 1, del: 0 })
  await expect(merge('c')).rejects.toThrow(/uncommitted/)
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'work')
  expect(await merge('c')).toBe('main')
  expect(git(repo, 'log', '--oneline').split('\n').filter(Boolean)).toHaveLength(2)

  // started: its folder stays; closed: a clean worktree goes, its branch stays
  fake.log = [{ t: 'user', text: 'hi', ts: 1 }]
  await expect(toLocal('c')).rejects.toThrow(/already started/)
  expect(await release(['c'])).toEqual([])
  expect(existsSync(dir)).toBe(false)
  expect(git(repo, 'branch', '--list', 'feat/login')).toMatch(/feat\/login/)

  // next to the project, as git worktree add ../acme-x would put it; one with changes is kept
  fake.prefs = { worktreeAt: 'beside' }
  fake.log = []
  fake.chats[0].worktree = undefined
  fake.chats[0].cwd = undefined
  const beside = await openTree('c', 'fix', true)
  expect(beside).toBe(join(root, 'acme-fix'))
  writeFileSync(join(beside, 'c.txt'), 'x')
  expect(await release(['c'])).toEqual([beside])
})

it('moves a chat from Desk into a project and back: a copy carries on there, the original ends saying where it went', async () => {
  setProjectLookup((id) => (id === 'p' ? { id: 'p', path: '/r/acme', name: 'acme', color: '' } : undefined))
  fake.chats = [{ id: 'd', projectId: 'quick', title: 'Export idea', model: { accountId: 'a', model: 'm', effort: '' }, mode: 'auto', ctx: 0, sessions: { a: { id: 's1', seenUpTo: 2 } } }]
  fake.notes = []
  const moved = await moveChat('d', 'p')
  expect(moved).toMatchObject({ id: 'd-moved', projectId: 'p', title: 'Export idea', sessions: {}, cwd: undefined })
  expect(fake.chats[0].done).toBe(true)
  expect(fake.notes).toEqual(['d-moved: Moved here from Desk.', 'd: Moved to acme.'])
  const back = await moveChat('d-moved', 'quick')
  expect(back).toMatchObject({ projectId: 'quick', title: 'Export idea' })
  await expect(moveChat('d', 'gone')).rejects.toThrow()
})
