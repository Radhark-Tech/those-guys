import { afterAll, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = vi.hoisted(() => ({ path: '' }))
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync), unlinkSync: vi.fn(fs.unlinkSync) }
})
vi.mock('./agents/versions', () => ({ outdated: vi.fn(), outdatedNow: vi.fn() }))
vi.mock('./brain', () => ({ getBrain: () => ({}) }))
vi.mock('./agents/codex', () => ({ runCodex: vi.fn(), codexOnce: async () => '**Goal:** test' }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => ({ id, provider: 'codex' }) }))
vi.mock('../sidecar/host', () => ({ app: { path: () => home.path }, Window: {}, desktop: {} }))
import * as chats from './chats'
import { runCodex } from './agents/codex'
import { load, save } from './store'
import { deletedSessions, withoutDeletedLinks } from './sessionDelete'
import { pastTeams } from '../shared/types'

home.path = mkdtempSync(join(tmpdir(), 'tg-delete-'))
afterAll(() => rmSync(home.path, { recursive: true, force: true }))
chats.setProjectResolver(() => home.path)
const model = { accountId: 'a', model: 'm', effort: 'low' } as const
const make = (pid = 'p') => chats.createChat(pid, model).id
const workspace = (...ids: string[]) => ({
  sessions: [{ id: 's', panes: ids.map((_, i) => i), done: true, favorite: true }],
  panes: ids.map((chatId, sid) => ({ sid, kind: 'chat', chatId })),
})

it('stops the team, drains writes and forgets only the local chats, keeping CLI ids across restart', async () => {
  const lead = chats.importChat('p', 'test', model, 'cli', [{ t: 'notice', text: 'hi', ts: 1 }]).id
  const worker = make(), other = make()
  chats.update(lead, { team: { name: 'T', instructions: '', id: 't', workers: [], chats: { role: worker } } })
  chats.update(worker, { lead: { chatId: lead, role: 'role' } })
  chats.noteIn(other, 'keep')
  chats.schedule(lead, Date.now() + 60000, 'later')
  const retained = { meta: { id: other }, updatedAt: 1 }
  save('sync-arrived.json', { p: [retained, { meta: { id: worker }, updatedAt: 2 }] })
  const ws = workspace(lead)
  ws.panes.push({ sid: 1, kind: 'chat', chatId: worker }) // worker hidden in the sidebar
  save('ws/p.json', ws)
  save('ws/q.json', { ...workspace(worker), sessions: [] })
  let stopped = false
  const task = chats.chatTask(worker, async ({ signal, say }) => {
    say('working')
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
    stopped = true
  })
  expect(await chats.deleteSession('p', 's', [lead])).toEqual({ removed: [lead, worker] })
  expect(stopped).toBe(true)
  await task
  chats.noteIn(worker, 'late')
  chats.update(lead, { title: 'late' })
  await chats.flushLogs()
  for (const id of [lead, worker]) {
    expect(chats.getChat(id).meta).toBeUndefined()
    expect(existsSync(chats.chatLogFile(id))).toBe(false)
  }
  expect(Object.keys(load('chats.json', {}))).toEqual([other])
  expect(readFileSync(chats.chatLogFile(other), 'utf8')).toContain('keep')
  expect(load('ws/p.json', {})).toEqual(ws)
  expect(load('sync-arrived.json', {})).toEqual({ p: [retained] })
  expect(deletedSessions()).toEqual({ chats: [lead, worker], cli: ['cli'] })
  expect(chats.knownSessions().has('cli')).toBe(true)
})

it('rejects mismatches, unsafe paths and shared panes or workers before stopping anything', async () => {
  const id = make(), other = make(), foreign = make('q')
  const ws = workspace(id)
  save('ws/p.json', ws)
  for (const [pid, sid, chat] of [['../p', 's', id], ['p', 'x', id], ['p', 's', '../bad'], ['p', 's', other]]) {
    await expect(chats.deleteSession(pid, sid, [chat])).rejects.toThrow()
  }
  save('ws/p.json', workspace(foreign))
  await expect(chats.deleteSession('p', 's', [foreign])).rejects.toThrow()
  save('ws/p.json', { ...ws, sessions: [...ws.sessions, { id: 'also', panes: [0] }] })
  await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow()
  save('ws/p.json', ws)
  save('ws/q.json', workspace(id))
  await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow()
  save('ws/q.json', workspace(foreign))
  chats.update(other, { pastTeam: { name: 'T', chats: { worker: id } } })
  await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow()
  expect(chats.getChat(id).meta.id).toBe(id)
})

it('refuses a symlink and leaves the original log in place if saving metadata fails', async () => {
  const id = make()
  save('ws/p.json', workspace(id))
  const file = chats.chatLogFile(id)
  mkdirSync(join(home.path, 'chats'), { recursive: true })
  symlinkSync(join(home.path, 'ws/p.json'), file)
  await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow()
  rmSync(file)
  chats.noteIn(id, 'keep')
  const blocker = join(home.path, 'chats.json.tmp')
  mkdirSync(blocker)
  try {
    await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow()
    expect(chats.getChat(id).meta.id).toBe(id)
    expect(vi.mocked(renameSync).mock.calls.some(([source]) => source === file)).toBe(false)
    expect(readFileSync(file, 'utf8')).toContain('keep')
    expect(deletedSessions().chats).not.toContain(id)
  } finally { rmSync(blocker, { recursive: true }) }
})

it('rechecks the workspace if ownership changes while stopping a task', async () => {
  const id = make(), other = make()
  save('ws/p.json', workspace(id))
  const task = chats.chatTask(id, async ({ signal }) => {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
    save('ws/p.json', workspace(other))
  })
  await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow()
  await task
  expect(chats.getChat(id).meta.id).toBe(id)
  expect(chats.getChat(other).meta.id).toBe(other)
})

it('returns an empty removal for shells only', async () => {
  save('ws/p.json', { sessions: [{ id: 's', panes: [1] }], panes: { 1: { sid: 1, kind: 'shell', ptyId: 'pty' } } })
  expect(await chats.deleteSession('p', 's', [])).toEqual({ removed: [] })
})

it.each([true, false])('deletes legacy forks independently of former teams, original first: %s', async (first) => {
  const lead = make(), worker = make()
  const pastTeam = { name: 'old', chats: { role: worker } }
  chats.update(lead, { pastTeam })
  chats.update(worker, { lead: { chatId: lead, role: 'role' } })
  const copy = chats.forkChat(lead)
  expect(copy.pastTeam).toBeUndefined()
  chats.update(copy.id, { pastTeam })
  for (const id of first ? [lead, copy.id] : [copy.id, lead]) {
    save('ws/p.json', workspace(id))
    expect(await chats.deleteSession('p', 's', [id])).toEqual({ removed: id === lead ? [lead, worker] : [copy.id] })
  }
})

it('deletes the workers of every team a chat led, one team after another', async () => {
  const lead = make()
  const led = (name: string, role: string) => {
    const worker = make()
    chats.update(worker, { lead: { chatId: lead, role } })
    chats.update(lead, { team: { id: name, name, instructions: '', workers: [], chats: { [role]: worker } } })
    chats.leaveTeam(lead)
    return worker
  }
  // the same role again, and one named like another team's
  const a = led('A', 'dev'), b = led('B', 'dev'), c = led('C', 'dev · A')
  const past = [{ name: 'C', chats: { 'dev · A': c } }, { name: 'B', chats: { dev: b } }, { name: 'A', chats: { dev: a } }]
  expect(pastTeams(chats.getChat(lead).meta)).toMatchObject(past)
  const { pastTeam } = withoutDeletedLinks(chats.getChat(lead).meta, new Set([b]))
  expect(pastTeam).toEqual({ ...past[0], earlier: [{ name: 'B', chats: {} }, past[2]] })
  save('ws/p.json', workspace(lead))
  expect((await chats.deleteSession('p', 's', [lead])).removed.sort()).toEqual([lead, a, b, c].sort())
})

it('reports committed deletion on unlink failure and retries only safe deleted logs', async () => {
  const id = make(), live = make()
  chats.noteIn(id, 'removed')
  save('ws/p.json', workspace(id))
  vi.mocked(unlinkSync).mockImplementationOnce(() => { throw new Error('busy') })
  expect(await chats.deleteSession('p', 's', [id])).toEqual({ removed: [id], cleanupPending: true })
  const dir = join(home.path, 'chats')
  expect(readFileSync(chats.chatLogFile(id), 'utf8')).toContain('removed')
  const other = chats.chatLogFile(live)
  symlinkSync(other, join(dir, 'link.jsonl'))
  writeFileSync(join(home.path, 'outside.jsonl'), 'safe')
  writeFileSync(other, 'keep')
  writeFileSync(join(dir, id + '.jsonl.notes'), 'keep')
  const deleted = deletedSessions()
  save('deleted-sessions.json', { ...deleted, chats: [...deleted.chats, live, 'link', '../outside'] })
  try {
    expect(chats.deletedChats([id, live, id, 'unknown'])).toEqual([id])
    chats.retryDeletedLogs()
    expect(existsSync(chats.chatLogFile(id))).toBe(false)
    expect(readFileSync(join(dir, 'link.jsonl'), 'utf8')).toBe('keep')
    expect(readFileSync(join(home.path, 'outside.jsonl'), 'utf8')).toBe('safe')
    expect(readFileSync(other, 'utf8')).toBe('keep')
    expect(readFileSync(join(dir, id + '.jsonl.notes'), 'utf8')).toBe('keep')
  } finally { save('deleted-sessions.json', deleted) }
})

it('remembers discarded CLI ids across replacement, compact, edit, handoff and deletion without copying them', async () => {
  const id = chats.importChat('p', 'history', model, 'original', [{ t: 'user', text: 'hi', ts: 1 }]).id
  const link = (sid: string) => chats.update(id, { sessions: { a: { id: sid, seenUpTo: 1 } } })
  link('compact')
  await chats.compact(id)
  link('handoff')
  await chats.handoffChat(id)
  expect(chats.getChat(id).meta.sessions).toEqual({})
  link('edited')
  await chats.editMessage(id, 0)
  expect(chats.getChat(id).meta.sessions).toEqual({})
  link('current')
  const copy = chats.forkChat(id)
  expect(copy.sessions.a).toMatchObject({ id: 'current', fork: true })
  expect(JSON.stringify(copy)).not.toContain('original')
  save('ws/p.json', workspace(copy.id))
  await chats.deleteSession('p', 's', [copy.id])
  expect(deletedSessions().cli).not.toContain('current')
  const detached = ['original', 'compact', 'edited', 'handoff']
  expect([...chats.knownSessions()]).toEqual(expect.arrayContaining(detached))
  save('ws/p.json', workspace(id))
  await chats.deleteSession('p', 's', [id])
  expect(deletedSessions().cli).toEqual(expect.arrayContaining([...detached, 'current']))
})

it.each(['worker', 'lead', 'plan', 'orchestrator'])('keeps the other Done session intact when deleting the %s', async (first) => {
  const lead = make(), worker = make(), plan = make()
  const team = { name: 'T', instructions: '', id: 't', workers: [], chats: { role: worker }, from: plan }
  chats.update(lead, { team, done: true })
  chats.update(worker, { lead: { chatId: lead, role: 'role' }, done: true })
  const target = first === 'worker' ? worker : first === 'plan' ? plan : lead
  const kept = first === 'lead' ? worker : first === 'orchestrator' ? plan : lead
  const ws = { ...workspace(target, kept), sessions: [{ id: 's', done: true, panes: [0] }, { id: 'other', done: true, panes: [1] }] }
  save('ws/p.json', ws)
  chats.noteIn(kept, 'history')
  const events = vi.fn()
  chats.onSend(events)
  try {
    const result = await chats.deleteSession('p', 's', [target])
    expect(result.removed).toEqual(first === 'orchestrator' ? [lead, worker] : [target])
    expect(load('ws/p.json', {})).toEqual(ws)
    expect(readFileSync(chats.chatLogFile(kept), 'utf8')).toContain('history')
    const meta = chats.getChat(kept).meta
    expect(load<Record<string, unknown>>('chats.json', {})[kept]).toEqual(meta)
    if (first !== 'orchestrator') expect(events).toHaveBeenCalledWith('chat:meta', meta)
    if (first === 'lead') expect(meta.lead).toBeUndefined()
    if (first === 'worker') expect(meta.team).toEqual({ ...team, chats: {} })
    if (first === 'plan') expect(meta.team).toEqual({ ...team, from: undefined })
  } finally { chats.onSend(null) }
})

it('rejects a second pane that shares the same chat and a worker from another project', async () => {
  const lead = make(), foreign = make('q')
  save('ws/p.json', { ...workspace(lead, lead), sessions: [{ id: 's', panes: [0] }, { id: 'other', panes: [1] }] })
  await expect(chats.deleteSession('p', 's', [lead])).rejects.toThrow()
  chats.update(lead, { team: { id: 't', name: 'T', instructions: '', workers: [], chats: { role: foreign } } })
  chats.update(foreign, { lead: { chatId: lead, role: 'role' } })
  save('ws/p.json', workspace(lead))
  await expect(chats.deleteSession('p', 's', [lead])).rejects.toThrow()
  expect(chats.getChat(foreign).meta.projectId).toBe('q')
})

it('denies a surviving worker’s pending permission only after the lead deletion commits', async () => {
  const lead = make(), worker = make()
  chats.update(lead, { team: { id: 't', name: 'T', instructions: '', workers: [], chats: { role: worker } } })
  chats.update(worker, { lead: { chatId: lead, role: 'role' } })
  save('ws/p.json', { ...workspace(lead, worker), sessions: [{ id: 's', panes: [0] }, { id: 'other', panes: [1] }] })
  const decided = vi.fn()
  vi.mocked(runCodex).mockImplementationOnce(async (o) => {
    decided(await o.askPermission('Bash', 'test'))
    o.emit({ t: 'text', text: 'continued' })
  })
  const task = chats.sendMessage(worker, 'test', { raw: true })
  const request = chats.getChat(lead).entries.find((e) => e.t === 'permission')
  expect(request).toBeDefined()
  const blocker = join(home.path, 'chats.json.tmp')
  mkdirSync(blocker)
  try {
    await expect(chats.deleteSession('p', 's', [lead])).rejects.toThrow()
    expect(decided).not.toHaveBeenCalled()
  } finally { rmSync(blocker, { recursive: true }) }
  expect(await chats.deleteSession('p', 's', [lead])).toEqual({ removed: [lead] })
  chats.answerPermission(request!.reqId, 'always')
  await task
  await chats.flushLogs()
  expect(decided).toHaveBeenCalledExactlyOnceWith('deny')
  expect(chats.getChat(worker).meta.lead).toBeUndefined()
  expect(readFileSync(chats.chatLogFile(worker), 'utf8')).toContain('continued')
  expect(existsSync(chats.chatLogFile(lead))).toBe(false)
})

it('leaves pending imports untouched before commit and commits even when queue cleanup fails', async () => {
  const id = make(), kept = make()
  save('ws/p.json', workspace(id))
  const queue = { p: [id, kept].map((id) => ({ meta: { id }, updatedAt: 1 })) }
  save('sync-arrived.json', queue)
  const blocker = join(home.path, 'chats.json.tmp')
  mkdirSync(blocker)
  vi.mocked(renameSync).mockClear()
  try {
    await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow()
    expect(vi.mocked(renameSync).mock.calls.some(([, dest]) => dest === join(home.path, 'sync-arrived.json'))).toBe(false)
    expect(load('sync-arrived.json', {})).toEqual(queue)
  } finally { rmSync(blocker, { recursive: true }) }
  const blockedQueue = join(home.path, 'sync-arrived.json.tmp')
  mkdirSync(blockedQueue)
  try {
    expect(await chats.deleteSession('p', 's', [id])).toEqual({ removed: [id] })
    expect(chats.deletedChats([id, kept])).toEqual([id])
    expect(load('chats.json', {})).not.toHaveProperty(id)
    expect(load('sync-arrived.json', {})).toEqual(queue)
  } finally { rmSync(blockedQueue, { recursive: true }) }
})

it.each([true, false])('routes a new worker permission after the lead deletion settles (commit: %s)', async (commit) => {
  const lead = make(), worker = make()
  chats.update(lead, { team: { id: 't', name: 'T', instructions: '', workers: [], chats: { role: worker } } })
  chats.update(worker, { lead: { chatId: lead, role: 'role' } })
  save('ws/p.json', { ...workspace(lead, worker), sessions: [{ id: 's', panes: [0] }, { id: 'other', panes: [1] }] })
  const decided = vi.fn()
  vi.mocked(runCodex).mockImplementationOnce(async (o) => {
    decided(await o.askPermission('Bash', 'new request'))
  })
  const deletion = chats.deleteSession('p', 's', [lead])
  const task = chats.sendMessage(worker, 'test', { raw: true })
  const request = (id: string) => chats.getChat(id).entries.find((e) => e.t === 'permission')
  expect(request(lead)).toBeUndefined()
  expect(request(worker)).toBeUndefined()
  if (!commit) save('ws/p.json', workspace(worker))
  if (commit) await expect(deletion).resolves.toEqual({ removed: [lead] })
  else await expect(deletion).rejects.toThrow()
  expect(decided).not.toHaveBeenCalled()
  const prompt = request(commit ? worker : lead)
  expect(prompt).toBeDefined()
  expect(request(commit ? lead : worker)).toBeUndefined()
  chats.answerPermission(prompt!.reqId, 'allow')
  await task
  expect(decided).toHaveBeenCalledExactlyOnceWith('allow')
  await chats.flushLogs()
})

it('deletes a session with no panes, and one whose chat lost its metadata along with the log left behind', async () => {
  save('ws/p.json', workspace())
  expect(await chats.deleteSession('p', 's', [])).toEqual({ removed: [] })
  save('ws/p.json', workspace('lost'))
  mkdirSync(join(home.path, 'chats'), { recursive: true })
  writeFileSync(chats.chatLogFile('lost'), '{}\n')
  expect(await chats.deleteSession('p', 's', ['lost'])).toEqual({ removed: ['lost'] })
  expect(existsSync(chats.chatLogFile('lost'))).toBe(false)
  expect(chats.deletedChats(['lost'])).toEqual(['lost'])
})

it('says to close, not to try again, when the chat is a workflow run or open in another session', async () => {
  const id = make()
  save('ws/p.json', { ...workspace(id, id), sessions: [{ id: 's', panes: [0] }, { id: 'other', panes: [1] }] })
  await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow('Close the session')
  save('ws/p.json', workspace(id))
  chats.update(id, { workflowId: 'w' })
  await expect(chats.deleteSession('p', 's', [id])).rejects.toThrow('Close the session')
  expect(chats.getChat(id).meta.id).toBe(id)
})

it('deletes a Desk chat alone, stopping it first, and refuses a project chat', async () => {
  const id = make('quick'), kept = make('quick'), project = make()
  let stopped = false
  const task = chats.chatTask(id, async ({ signal }) => {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
    stopped = true
  })
  expect(await chats.deleteDeskChat(id)).toEqual({ removed: [id] })
  await task
  expect(stopped).toBe(true)
  expect(existsSync(chats.chatLogFile(id))).toBe(false)
  expect(chats.deletedChats([id, kept])).toEqual([id])
  await expect(chats.deleteDeskChat(id)).rejects.toThrow()
  await expect(chats.deleteDeskChat(project)).rejects.toThrow()
  expect(chats.getChat(kept).meta.id).toBe(kept)
  expect(chats.getChat(project).meta.id).toBe(project)
})
