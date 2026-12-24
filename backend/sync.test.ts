import { describe, it, expect, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatMeta } from '../shared/types'

// Two computers in one process: every mock reads the one `fake.m` points at.
type Machine = { host: string; home: string; data: string; prefs: any; projects: any[]; metas: Map<string, ChatMeta> }
const fake = vi.hoisted(() => ({ m: null as unknown as Machine }))
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), hostname: () => fake.m.host }))
vi.mock('./workflows', () => ({ home: () => join(fake.m.home, 'those-guys') }))
vi.mock('./look', () => ({ getPrefs: () => fake.m.prefs, setPrefs: (p: object) => Object.assign(fake.m.prefs, p) }))
vi.mock('./log', () => ({ log: () => {} }))
vi.mock('./accounts', () => ({ listAccounts: () => [{ id: 'claude-default', provider: 'claude', label: 'default' }], localAccountId: (id: string) => (id === 'claude-x1' ? 'claude-default' : id) }))
vi.mock('./store', () => ({
  dataDir: () => fake.m.data,
  load: (name: string, fallback: unknown) => (existsSync(join(fake.m.data, name)) ? JSON.parse(readFileSync(join(fake.m.data, name), 'utf8')) : fallback),
  save: (name: string, data: unknown) => writeFileSync(join(fake.m.data, name), JSON.stringify(data)),
}))
vi.mock('./chats', () => ({
  send: () => {},
  allChats: () => [...fake.m.metas.values()],
  isBusy: () => false,
  chatLogFile: (id: string) => join(fake.m.data, 'chats', `${id}.jsonl`),
  update: (id: string, patch: Partial<ChatMeta>) => fake.m.metas.set(id, { ...fake.m.metas.get(id)!, ...patch }),
  putSynced: (meta: ChatMeta, log: string) => {
    mkdirSync(join(fake.m.data, 'chats'), { recursive: true })
    writeFileSync(join(fake.m.data, 'chats', `${meta.id}.jsonl`), log)
    fake.m.metas.set(meta.id, meta)
  },
}))
import { decide, setProjects, syncNow, syncStatus, takeArrived } from './sync'
import { remoteKey } from './git'

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p))
const bare = tmp('tg-sync-remote-')
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare])
const machine = (host: string, pid: string): Machine => {
  const m = { host, home: tmp('tg-home-'), data: tmp('tg-data-'), prefs: { sync: { backend: 'git', url: bare } }, projects: [{ id: pid, path: `/src/${host}/repo`, name: 'repo', color: '', remote: 'github.com/org/repo' }], metas: new Map() }
  mkdirSync(join(m.data, 'chats'))
  return m
}
const on = async (m: Machine) => {
  fake.m = m
  setProjects(() => m.projects)
  await syncNow()
}

describe('remote keys', () => {
  it('names one repo the same from every URL form, and nothing for local remotes', () => {
    for (const u of ['git@github.com:Org/Repo.git', 'https://github.com/org/repo', 'https://github.com/Org/Repo.git/', 'ssh://git@github.com:22/org/repo.git', 'https://me:tok@github.com/org/repo.git'])
      expect(remoteKey(u)).toBe('github.com/org/repo')
    expect(remoteKey('https://gitlab.com/group/sub/repo.git')).toBe('gitlab.com/group/sub/repo')
    for (const u of ['/srv/git/repo.git', 'file:///srv/repo', '../other']) expect(remoteKey(u)).toBeNull()
  })
})

describe('decide', () => {
  it('imports, keeps, takes the longer copy, and forks when both went on', () => {
    expect(decide(null, 'a')).toBe('import')
    expect(decide('a\nb\n', 'a\nb\n')).toBe('keep')
    expect(decide('a\nb\n', 'a\n')).toBe('keep')
    expect(decide('a\n', 'a\nb\n')).toBe('take')
    expect(decide('a\nc\n', 'a\nb\n')).toBe('fork')
  })
})

describe('two computers', () => {
  const a = machine('mac', 'pa')
  const b = machine('pc', 'pb')

  it('syncs recipes and keeps both sides of a conflict', async () => {
    const recipe = (m: Machine, text: string) => (mkdirSync(join(m.home, 'those-guys', 'recipes'), { recursive: true }), writeFileSync(join(m.home, 'those-guys', 'recipes', 'x.md'), text))
    recipe(a, 'v1')
    await on(a)
    await on(b)
    expect(readFileSync(join(b.home, 'those-guys', 'recipes', 'x.md'), 'utf8')).toBe('v1')
    recipe(a, 'mac edit')
    recipe(b, 'pc edit')
    await on(a)
    await on(b)
    const dir = join(b.home, 'those-guys', 'recipes')
    expect(readFileSync(join(dir, 'x.md'), 'utf8')).toBe('mac edit')
    expect(readFileSync(join(dir, 'x.md.pc.conflict'), 'utf8')).toBe('pc edit')
    expect(readdirSync(join(b.home, 'those-guys', 'machines'))).toHaveLength(2)
    expect(existsSync(join(b.home, 'those-guys', '.git'))).toBe(false) // the repo lives in userData
  })

  it('leaves a meeting\'s audio and its index on the computer that recorded it', async () => {
    const meet = join(a.home, 'those-guys', 'meetings', '2026-01-01-1000-x')
    mkdirSync(meet, { recursive: true })
    for (const f of ['meeting.json', 'audio.m4a', 'audio-2.m4a', 'audio.json']) writeFileSync(join(meet, f), '{}')
    await on(a)
    await on(b)
    const there = (f: string) => existsSync(join(b.home, 'those-guys', 'meetings', '2026-01-01-1000-x', f))
    expect(['meeting.json', 'audio.m4a', 'audio-2.m4a', 'audio.json'].map(there)).toEqual([true, false, false, false])
  })

  it('keeps both computers\' tasks when both changed tasks.json', async () => {
    const tasks = (m: Machine, local: { id: string; text: string }[], marks = {}) => writeFileSync(join(m.home, 'those-guys', 'tasks.json'), JSON.stringify({ local, marks }, null, 2) + '\n')
    const t0 = { id: 't0', text: 'base' }
    tasks(a, [t0])
    await on(a)
    await on(b)
    tasks(a, [t0, { id: 'ta', text: 'mac' }], { 'l:t0': { seen: true } })
    tasks(b, [t0, { id: 'tb', text: 'pc' }], { 'l:tb': { seen: true } })
    await on(a)
    await on(b)
    const got = JSON.parse(readFileSync(join(b.home, 'those-guys', 'tasks.json'), 'utf8'))
    expect(got.local.map((x: any) => x.id).sort()).toEqual(['t0', 'ta', 'tb'])
    expect(got.marks).toEqual({ 'l:t0': { seen: true }, 'l:tb': { seen: true } })
  })

  it('forks a chat both computers went on with, even at the same length', async () => {
    const line = (text: string) => JSON.stringify({ kind: 'user', text, ts: 1700000000000 }) + '\n'
    const meta = { id: 'c1', title: 'Chat', projectId: 'pa', model: { provider: 'claude', accountId: 'claude-default', model: 'x' } } as unknown as ChatMeta
    a.metas.set('c1', meta)
    writeFileSync(join(a.data, 'chats', 'c1.jsonl'), line('hi'))
    await on(a)
    await on(b)
    writeFileSync(join(a.data, 'chats', 'c1.jsonl'), line('hi') + line('mac'))
    writeFileSync(join(b.data, 'chats', 'c1.jsonl'), line('hi') + line('pcs'))
    await on(b)
    await on(a)
    expect(a.metas.size).toBe(2)
    expect(readFileSync(join(a.data, 'chats', 'c1.jsonl'), 'utf8')).toContain('pcs')
  })

  it('takes an edited message over the longer log it cut, on both computers', async () => {
    const line = (text: string) => JSON.stringify({ t: 'user', text, ts: 1700000000000 }) + '\n'
    const log = (m: Machine) => readFileSync(join(m.data, 'chats', 'c2.jsonl'), 'utf8')
    a.metas.set('c2', { id: 'c2', title: 'Edited', projectId: 'pa', model: { provider: 'claude', accountId: 'claude-default', model: 'x' } } as unknown as ChatMeta)
    writeFileSync(join(a.data, 'chats', 'c2.jsonl'), line('hi') + line('old answer that is long'))
    await on(a)
    await on(b)
    b.metas.set('c2', { ...b.metas.get('c2')!, sessions: { 'claude-default': { id: 's1', seenUpTo: 2 } } })
    const chats = b.metas.size
    // editMessage on the mac: the log cut, a rewrite token, the resent message
    writeFileSync(join(a.data, 'chats', 'c2.jsonl'), line('hi') + line('new'))
    a.metas.set('c2', { ...a.metas.get('c2')!, rewrite: 'r1' } as ChatMeta)
    await on(a)
    expect(log(a)).toBe(line('hi') + line('new'))
    await on(b)
    expect(log(b)).toBe(line('hi') + line('new'))
    expect(b.metas.size).toBe(chats) // no fork
    expect(b.metas.get('c2')!.sessions).toEqual({})
  })

  it('brings settings over, keeping what each side changed', async () => {
    Object.assign(a.prefs, { name: 'Ana', theme: 'dark', awake: true })
    await on(a)
    await on(b)
    expect(b.prefs).toMatchObject({ name: 'Ana', theme: 'dark' })
    expect(b.prefs.awake).toBeUndefined() // this computer's own
    a.prefs.theme = 'light'
    b.prefs.sound = 'Ding'
    await on(b)
    await on(a)
    await on(b)
    expect(a.prefs).toMatchObject({ theme: 'light', sound: 'Ding' })
    expect(b.prefs).toMatchObject({ theme: 'light', sound: 'Ding' })
  })
  it('leaves chat worktrees out, also a dead one an older version committed', async () => {
    const a = machine('wt', 'p1')
    const wt = join(a.home, 'those-guys', 'worktrees', 'acme')
    mkdirSync(join(wt, 'live'), { recursive: true })
    execFileSync('git', ['init', '-q', join(wt, 'live')])
    const env = { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' }
    execFileSync('git', ['-C', join(wt, 'live'), 'commit', '-q', '--allow-empty', '-m', 'x'], { env })
    const g = (...x: string[]) => String(execFileSync('git', ['--git-dir', join(a.data, 'sync.git'), '--work-tree', join(a.home, 'those-guys'), ...x], { env }))
    g('init', '-q', '-b', 'main')
    g('add', '-A')
    g('commit', '-q', '-m', 'old version')
    // The tracked checkout loses its backing repository before the next sync.
    const dead = join(wt, 'desk-move-test')
    mkdirSync(dead)
    g('update-index', '--add', '--cacheinfo', '160000', g('rev-parse', 'HEAD').trim(), 'worktrees/acme/desk-move-test')
    g('commit', '-q', '-m', 'tracked worktree')
    writeFileSync(join(dead, '.git'), 'gitdir: /nowhere\n')
    await on(a)
    expect(syncStatus().error).toBeUndefined()
    expect(g('ls-files', 'worktrees')).toBe('')
    expect(readFileSync(join(dead, '.git'), 'utf8')).toBe('gitdir: /nowhere\n')
    expect(existsSync(join(wt, 'live', '.git'))).toBe(true)
  })
})


it('keeps local deletions out of Sync and pending arrivals without deleting the remote history', async () => {
  const a = machine('source', 'src'), b = machine('target', 'dst')
  for (const id of ['deleted', 'kept', 'worker']) {
    a.metas.set(id, { id, projectId: 'src', title: id, model: { accountId: 'claude-default', model: 'x' } } as ChatMeta)
    writeFileSync(join(a.data, 'chats', id + '.jsonl'), JSON.stringify({ t: 'notice', text: id, ts: 1 }) + '\n')
  }
  const team = { id: 'team', name: 'Team', instructions: '', workers: [], chats: { role: 'deleted' }, from: 'deleted' }
  a.metas.get('kept')!.team = team
  a.metas.get('worker')!.lead = { chatId: 'deleted', role: 'worker' }
  await on(a)
  writeFileSync(join(b.data, 'deleted-sessions.json'), JSON.stringify({ chats: ['deleted'], cli: [] }))
  writeFileSync(join(b.data, 'sync-arrived.json'), JSON.stringify({ dst: [{ meta: { id: 'deleted' } }] }))
  await on(b)
  expect(syncStatus().error).toBeUndefined()
  expect(b.metas.has('deleted')).toBe(false)
  expect(b.metas.get('kept')?.team).toEqual({ ...team, chats: {}, from: undefined })
  expect(b.metas.get('worker')?.lead).toBeUndefined()
  const mirrored = (id: string) => JSON.parse(readFileSync(join(b.home, 'those-guys', 'chats', 'github.com/org/repo', id + '.json'), 'utf8'))
  expect(mirrored('kept').team).toEqual(team)
  expect(mirrored('worker').lead).toEqual(a.metas.get('worker')!.lead)
  const arrived = takeArrived('dst').map((x) => x.meta.id)
  expect(arrived).toContain('kept')
  expect(arrived).not.toContain('deleted')
  expect(existsSync(join(b.data, 'chats', 'deleted.jsonl'))).toBe(false)
  expect(existsSync(join(b.home, 'those-guys', 'chats', 'github.com/org/repo', 'deleted.jsonl'))).toBe(true)
})
