import { expect, test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { codexSkills, expandCodexSkill, runCodex } from './codex'
import type { Live, RunOptions } from './claude'
import type { AgentEvent } from '../../shared/types'

vi.mock('../../sidecar/host', () => ({ app: { path: () => '/nonexistent/tg-codex-test' } })) // no data folder: every store.load is a missing file
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))

function server(result: (request: any) => unknown) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, kill: vi.fn() })
  const requests: any[] = []
  child.kill.mockImplementation(() => {
    child.exitCode = 0
    child.stdout.end()
    child.emit('exit', 0)
    child.emit('close', 0)
    return true
  })
  child.stdin.on('finish', () => child.kill())
  child.stdin.on('data', (data) => {
    const request = JSON.parse(data.toString())
    requests.push(request)
    if (request.id != null) queueMicrotask(() => child.stdout.write(JSON.stringify({ id: request.id, result: result(request) }) + '\n'))
  })
  vi.mocked(spawn).mockReturnValue(child as any)
  return { child, requests }
}

test('skill discovery scopes the account and folder, excludes disabled skills, and reuses the list', async () => {
  const a = { id: 'discovery', provider: 'codex' as const, label: 'a', configDir: '/account' }
  const { child, requests } = server(() => ({ data: [{ skills: [
    { name: 'fix', description: 'Long description', interface: { shortDescription: 'Fix bugs' }, path: '/repo/.agents/skills/fix/SKILL.md', enabled: true },
    { name: 'fix', description: 'Another fix', path: '/account/skills/fix/SKILL.md', enabled: true },
    { name: 'off', description: 'Disabled', path: '/plugin/off/SKILL.md', enabled: false },
    { name: 'ponytail:ponytail', description: 'Small changes', path: '/plugin/ponytail/SKILL.md', enabled: true },
  ] }] }))
  expect(await codexSkills(a, '/repo')).toEqual([
    { name: 'fix', description: 'Fix bugs', path: '/repo/.agents/skills/fix/SKILL.md' },
    { name: 'ponytail:ponytail', description: 'Small changes', path: '/plugin/ponytail/SKILL.md' },
  ])
  expect(requests.at(-1)).toEqual({ id: 2, method: 'skills/list', params: { cwds: ['/repo'] } })
  expect(spawn).toHaveBeenLastCalledWith('codex', ['app-server'], expect.objectContaining({ cwd: '/repo', env: expect.objectContaining({ CODEX_HOME: '/account' }) }))
  expect(child.kill).toHaveBeenCalledOnce()
  expect(await expandCodexSkill(a, '/repo', ' /fix investigate\nthen fix ')).toEqual({
    text: '$fix investigate\nthen fix', skill: { name: 'fix', path: '/repo/.agents/skills/fix/SKILL.md' },
  })
  expect(await expandCodexSkill(a, '/repo', '/ponytail:ponytail')).toEqual({
    text: '$ponytail:ponytail', skill: { name: 'ponytail:ponytail', path: '/plugin/ponytail/SKILL.md' },
  })
  expect(await expandCodexSkill(a, '/repo', '/off')).toBeNull()
  expect(await expandCodexSkill(a, '/repo', '/missing')).toBeNull()
  expect(requests.filter((r) => r.method === 'skills/list')).toHaveLength(1)
})

test('a Codex turn and a live steer send explicit skill inputs and keep images attached', async () => {
  const a = { id: 'turn', provider: 'codex' as const, label: 'a', configDir: '/account' }
  server(() => ({ data: [{ skills: [{ name: 'ponytail:ponytail', description: 'Small changes', path: '/plugin/ponytail/SKILL.md', enabled: true }] }] }))
  await codexSkills(a, '/repo')
  const { child, requests } = server((r) => r.method === 'thread/start' ? { thread: { id: 'thread' } } : r.method === 'turn/start' ? { turn: { id: 'turn' } } : {})
  let live!: Live
  const events: AgentEvent[] = []
  const options: RunOptions = {
    account: a, model: 'm', effort: 'low', mode: 'auto', cwd: '/repo', prompt: '$fix investigate',
    skill: { name: 'fix', path: '/repo/.agents/skills/fix/SKILL.md' }, images: ['/tmp/attached.png'],
    signal: new AbortController().signal, emit: (e) => events.push(e), onSession() {}, onRateLimit() {},
    askPermission: async () => 'deny', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }),
    onLive: (value) => { live = value },
  }
  const done = runCodex(options)
  try {
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'turn/start')).toBe(true))
    expect(requests.find((r) => r.method === 'turn/start').params.input).toEqual([
      { type: 'text', text: '$fix investigate', text_elements: [] },
      { type: 'localImage', path: '/tmp/attached.png' },
      { type: 'skill', name: 'fix', path: '/repo/.agents/skills/fix/SKILL.md' },
    ])
    // its plan tool is on, and each plan update is the chat's steps
    expect(vi.mocked(spawn).mock.lastCall![1]).toEqual(expect.arrayContaining(['-c', 'tools.update_plan={enabled=true}']))
    child.stdout.write(JSON.stringify({ method: 'turn/plan/updated', params: { threadId: 'thread', turnId: 'turn', plan: [{ step: 'Find it', status: 'completed' }, { step: 'Fix it', status: 'inProgress' }, { step: 'Test it', status: 'pending' }] } }) + '\n')
    await vi.waitFor(() => expect(events).toContainEqual({ t: 'steps', items: [{ text: 'Find it', status: 'done' }, { text: 'Fix it', status: 'active' }, { text: 'Test it', status: 'pending' }] }))
    expect(await live.steer('/ponytail:ponytail simplify this', ['/tmp/steer.png'])).toBe(true)
    expect(requests.at(-1).params.input).toEqual([
      { type: 'text', text: '$ponytail:ponytail simplify this', text_elements: [] },
      { type: 'localImage', path: '/tmp/steer.png' },
      { type: 'skill', name: 'ponytail:ponytail', path: '/plugin/ponytail/SKILL.md' },
    ])
    expect(await live.steer('continue', [])).toBe(true)
    expect(requests.at(-1).params.input).toEqual([{ type: 'text', text: 'continue', text_elements: [] }])
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      server((r) => {
        if (r.method !== 'skills/list') return {}
        child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n')
        return { data: [{ skills: [{ name: 'late', description: 'Late skill', path: '/late/SKILL.md', enabled: true }] }] }
      })
      const steers = requests.filter((r) => r.method === 'turn/steer').length
      expect(await live.steer('/late', [])).toBe(false)
      expect(requests.filter((r) => r.method === 'turn/steer')).toHaveLength(steers)
    } finally {
      now.mockRestore()
    }
  } finally {
    child.kill()
    await done
  }
})
