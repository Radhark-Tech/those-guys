// A team brought into a chat whose agent is still connected, or about to start: the next turn must be the orchestrator's.
import { afterAll, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = vi.hoisted(() => ({ path: '' }))
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => home.path }))
vi.mock('../sidecar/host', () => ({ app: { path: () => home.path }, Window: { all: () => [], ofPage: () => null }, notify: () => {}, desktop: {} }))
vi.mock('./agents/versions', () => ({ outdated: vi.fn(), outdatedNow: vi.fn() }))
vi.mock('./brain', () => ({ getBrain: () => ({}) }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => ({ id, provider: id, label: id }), localAccountId: (id: string) => id, accountsWithModels: () => [] }))
const agents = vi.hoisted(() => ({ runClaude: vi.fn(async (o: any) => o.emit({ t: 'turn_end' })), runCodex: vi.fn(async (o: any) => o.emit({ t: 'turn_end' })), expandCodexSkill: vi.fn() }))
vi.mock('./agents/claude', () => ({ runClaude: agents.runClaude, claudeOnce: async () => '', chromeEnabled: () => false }))
vi.mock('./agents/codex', () => ({ runCodex: agents.runCodex, expandCodexSkill: agents.expandCodexSkill, codexOnce: async () => '' }))
import * as chats from './chats'
import { parseClaude } from './history'
import { joinTeam } from './teams'

home.path = mkdtempSync(join(tmpdir(), 'tg-join-'))
afterAll(() => rmSync(home.path, { recursive: true, force: true }))
mkdirSync(join(home.path, 'those-guys', 'teams'), { recursive: true })
writeFileSync(join(home.path, 'those-guys', 'teams', 'build.md'), '---\nname: Build\nagent: claude\nworkers:\n  - implementer | claude | sonnet\n---\nGo')
chats.setProjectResolver(() => home.path)
chats.setCrew({ serve: () => ({ command: 'crew', args: [] }), stop: () => {} })
const leads = { mcp: { command: 'crew' }, disallow: expect.arrayContaining(['Edit', 'Write']) }

/** A Claude chat left connected, idle, by a command it runs in the background. */
function connected() {
  const id = chats.createChat('p', { accountId: 'claude', model: 'm', effort: 'low' }).id
  const steer = vi.fn(async () => true)
  agents.runClaude.mockClear()
  agents.runClaude.mockImplementationOnce((o: any) => {
    o.onSession('sid')
    o.onLive({ steer })
    o.emit({ t: 'turn_end' })
    o.onBusy(false)
    return new Promise<void>((done) => o.signal.addEventListener('abort', () => done()))
  })
  const first = chats.sendMessage(id, 'start the server')
  return { id, steer, first, signal: () => agents.runClaude.mock.calls[0][0].signal as AbortSignal }
}

it('closes a connection kept open for a background command, so nothing goes on in it without the team', async () => {
  const { id, steer, first, signal } = connected()
  await vi.waitFor(() => expect(agents.runClaude).toHaveBeenCalled())
  expect(chats.isBusy(id)).toBe(false)
  joinTeam(id, 'build')
  expect(signal().aborted).toBe(true) // before any message: the command ending would start a turn of its own
  await chats.sendMessage(id, 'implement')
  await first
  expect(steer).not.toHaveBeenCalled()
  expect(agents.runClaude).toHaveBeenCalledTimes(2)
  expect(agents.runClaude.mock.calls[1][0]).toMatchObject({ resume: 'sid', ...leads })
})

it('a message sent right after Continue alone waits for a fresh connection', async () => {
  const { id, steer, first } = connected()
  await vi.waitFor(() => expect(agents.runClaude).toHaveBeenCalled())
  chats.update(id, { team: { id: 'build', name: 'Build', instructions: '', workers: [], chats: {} } })
  chats.leaveTeam(id)
  await chats.sendMessage(id, 'on your own now')
  await first
  expect(steer).not.toHaveBeenCalled()
  expect(agents.runClaude.mock.calls[1][0].mcp).toBeUndefined()
})

it('a team picked while Codex looks a skill up leads that very turn', async () => {
  const id = chats.createChat('p', { accountId: 'codex', model: 'm', effort: 'low' }).id
  const skill = { text: 'fix it', skill: { name: 'fix', path: '/fix' } }
  let found!: (x: typeof skill) => void
  agents.expandCodexSkill.mockResolvedValue(skill).mockImplementationOnce(() => new Promise((r) => (found = r)))
  const turn = chats.sendMessage(id, '/fix')
  await vi.waitFor(() => expect(found).toBeDefined())
  joinTeam(id, 'build')
  found(skill)
  await turn
  expect(agents.runCodex).toHaveBeenCalledTimes(1)
  expect(agents.runCodex.mock.calls[0][0]).toMatchObject(leads)
  expect(chats.logOf(id).filter((e) => e.t === 'user')).toHaveLength(1)
})

it('tells a session that started without the team that it leads one, and later that it no longer does, once each', async () => {
  const id = chats.createChat('p', { accountId: 'claude', model: 'm', effort: 'low' }).id
  const got = async (text: string, fail = false) => {
    agents.runClaude.mockImplementationOnce(async (o: any) => (o.onSession('sid'), o.emit(fail ? { t: 'error', text: 'x' } : { t: 'turn_end' })))
    await chats.sendMessage(id, text)
    return agents.runClaude.mock.calls.at(-1)![0].prompt as string
  }
  const LEADS = /^\S+\n\n<app-note>[\s\S]*You lead the team "Build"[\s\S]*<\/app-note>$/
  expect(await got('one')).toBe('one')
  joinTeam(id, 'build')
  expect(await got('two', true)).toMatch(LEADS)
  expect(await got('three')).toMatch(/You lead the team "Build"/) // the turn that said it failed
  expect(await got('four')).toBe('four')
  chats.leaveTeam(id)
  expect(await got('five')).toMatch(/^five\n\n<app-note>[^<]*no longer lead a team/)
  expect(await got('six')).toBe('six')
  expect(chats.logOf(id).flatMap((e) => (e.t === 'user' ? [e.text] : []))).toEqual(['one', 'two', 'three', 'four', 'five', 'six'])
})

it('a chat that starts with its team has it in its instructions, not in the message', async () => {
  const id = chats.createChat('p', { accountId: 'claude', model: 'm', effort: 'low' }).id
  joinTeam(id, 'build')
  for (const text of ['one', 'two']) {
    agents.runClaude.mockImplementationOnce(async (o: any) => (o.onSession('sid'), o.emit({ t: 'turn_end' })))
    await chats.sendMessage(id, text)
    expect(agents.runClaude.mock.calls.at(-1)![0]).toMatchObject({ prompt: text, instructions: expect.stringContaining('You lead the team "Build"') })
  }
})

it('reads the message back from the agent\'s log without the notes, one or two', () => {
  const read = (text: string) => parseClaude([JSON.stringify({ type: 'user', cwd: '/p', sessionId: 's', message: { role: 'user', content: text } }), JSON.stringify({ type: 'assistant', message: { model: 'm', content: [{ type: 'text', text: 'ok' }] } })], 'claude')?.entries[0]
  const notes = '\n\n<app-note>a</app-note>\n\n<app-note>b</app-note>'
  expect(read('see <app-note> here' + notes)).toMatchObject({ text: 'see <app-note> here' })
})
