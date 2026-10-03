import { describe, it, expect, vi } from 'vitest'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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
import { decide, setProjects, syncNow, takeArrived } from './sync'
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
const line = (text: string) => JSON.stringify({ t: 'user', text, ts: 1 }) + '\n'
const logOf = (m: Machine, id: string) => readFileSync(join(m.data, 'chats', `${id}.jsonl`), 'utf8')
const say = (m: Machine, id: string, text: string) => appendFileSync(join(m.data, 'chats', `${id}.jsonl`), line(text))

describe('remote keys', () => {
  it('names one repo the same from every URL form, and nothing for local remotes', () => {
    for (const u of ['git@github.com:Org/Repo.git', 'https://github.com/org/repo', 'https://github.com/Org/Repo.git/', 'ssh://git@github.com:22/org/repo.git', 'https://me:tok@github.com/org/repo.git'])
      expect(remoteKey(u)).toBe('github.com/org/repo')
    expect(remoteKey('https://gitlab.com/group/sub/repo.git')).toBe('gitlab.com/group/sub/repo')
    for (const u of ['/srv/git/repo.git', 'file:///srv/repo', 'C:\\repos\\x', 'C:/repos/x', '../other']) expect(remoteKey(u)).toBeNull()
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

  it('carries a chat over, continues it both ways, and forks when both wrote', async () => {
    // the Mac chats in the repo; the PC opens the same repo elsewhere and gets it, without the Mac's CLI session
    a.metas.set('c1', { id: 'c1', projectId: 'pa', title: 'Plan', model: { accountId: 'claude-x1', model: 'opus', effort: 'high' }, mode: 'auto', ctx: 40, sessions: { 'claude-x1': { id: 'mac-session', seenUpTo: 1 } } })
    writeFileSync(join(a.data, 'chats', 'c1.jsonl'), line('one'))
    await on(a)
    await on(b)
    expect(b.metas.get('c1')).toMatchObject({ projectId: 'pb', sessions: {}, ctx: 0, model: { accountId: 'claude-default' } })
    expect(logOf(b, 'c1')).toBe(line('one'))
    expect(existsSync(join(b.data, 'sync-arrived.json'))).toBe(true) // waits for the sidebar across a restart
    expect(takeArrived('pb').map((x) => x.meta.id)).toEqual(['c1'])
    expect(takeArrived('pb')).toEqual([])

    // the PC goes on; the Mac takes the longer log and keeps its own session
    say(b, 'c1', 'two')
    await on(b)
    await on(a)
    expect(logOf(a, 'c1')).toBe(line('one') + line('two'))
    expect(a.metas.get('c1')!.sessions).toEqual({ 'claude-x1': { id: 'mac-session', seenUpTo: 1 } })

    // both go on before syncing: the first one's copy keeps the id, the other's becomes its own chat
    say(a, 'c1', 'mac three')
    say(b, 'c1', 'pc three')
    await on(a)
    await on(b)
    expect(logOf(b, 'c1')).toBe(line('one') + line('two') + line('mac three'))
    expect(b.metas.get('c1')!.sessions).toEqual({})
    const fork = [...b.metas.values()].find((m) => m.id !== 'c1')!
    expect(fork.title).toBe('Plan (pc)')
    expect(logOf(b, fork.id)).toBe(line('one') + line('two') + line('pc three'))
    await on(a)
    expect(logOf(a, fork.id)).toBe(logOf(b, fork.id))
    expect(logOf(a, 'c1')).toBe(logOf(b, 'c1'))
  })

  it('carries meta changes over when no log changed', async () => {
    a.metas.set('c1', { ...a.metas.get('c1')!, title: 'Renamed', titlePinned: true })
    await on(a)
    await on(b)
    expect(b.metas.get('c1')).toMatchObject({ title: 'Renamed', titlePinned: true })
    b.metas.set('c1', { ...b.metas.get('c1')!, done: true })
    await on(b)
    await on(a)
    expect(a.metas.get('c1')).toMatchObject({ title: 'Renamed', done: true })
  })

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
})
