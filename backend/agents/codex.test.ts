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
  const deltas: string[] = []
  const options: RunOptions = {
    account: a, model: 'm', effort: 'low', mode: 'auto', cwd: '/repo', prompt: '$fix investigate',
    skill: { name: 'fix', path: '/repo/.agents/skills/fix/SKILL.md' }, images: ['/tmp/attached.png'],
    signal: new AbortController().signal, emit: (e) => events.push(e), onTextDelta: (d) => deltas.push(d), onSession() {}, onRateLimit() {},
    askPermission: async () => 'deny', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }),
    onLive: (value) => { live = value },
  }
  const done = runCodex(options)
  try {
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'turn/start')).toBe(true))
    child.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'Looking' } }) + '\n')
    await vi.waitFor(() => expect(deltas).toEqual(['Looking']))
    expect(events).toEqual([])
    child.stdout.write(JSON.stringify({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Looking now.' } } }) + '\n')
    await vi.waitFor(() => expect(events).toEqual([{ t: 'text', text: 'Looking now.' }]))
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

/** a Codex turn against the fake server; `say` writes a server message, `asked` are the chat's permission prompts */
function turnWith(over: Partial<RunOptions>) {
  const { child, requests } = server((r) => r.method === 'thread/start' ? { thread: { id: 'thread' } } : r.method === 'turn/start' ? { turn: { id: 'turn' } } : {})
  const events: AgentEvent[] = []
  const asked: string[] = []
  const done = runCodex({
    account: { id: 'perm', provider: 'codex', label: 'a', configDir: '/account' }, model: 'm', effort: 'low', mode: 'auto', cwd: '/repo', prompt: 'go',
    signal: new AbortController().signal, emit: (e) => events.push(e), onSession() {}, onRateLimit() {},
    askPermission: async (_tool, summary) => (asked.push(summary), 'allow'), askQuestions: async () => null, askPlan: async () => ({ feedback: '' }),
    ...over,
  })
  const say = (msg: object) => child.stdout.write(JSON.stringify(msg) + '\n')
  return { child, requests, events, asked, done, say, started: () => vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).not.toHaveLength(0)) }
}

test('Codex keeps completed messages but drops text that arrives after interrupting', async () => {
  const ctrl = new AbortController()
  const deltas: string[] = []
  const { child, requests, events, done, say, started } = turnWith({ signal: ctrl.signal, onTextDelta: (text) => deltas.push(text) })
  try {
    await started()
    const message = (id: string, text: string) => say({ method: 'item/completed', params: { item: { type: 'agentMessage', id, text } } })
    const delta = (text: string) => say({ method: 'item/agentMessage/delta', params: { itemId: 'last', delta: text } })
    message('first', 'Checking the results.')
    delta('An unfinished')
    await vi.waitFor(() => expect(deltas).toEqual(['An unfinished']))
    ctrl.abort()
    await vi.waitFor(() => expect(requests.some((r) => r.method === 'turn/interrupt')).toBe(true))
    delta(' reply')
    message('last', 'An unfinished reply')
    say({ method: 'turn/completed', params: { turn: { status: 'interrupted' } } })
    await done
    expect(deltas).toEqual(['An unfinished'])
    expect(events).toEqual([{ t: 'text', text: 'Checking the results.' }])
  } finally {
    if (child.exitCode == null) child.kill()
    await done
  }
})

test.each([[true, 'priority'], [false, 'default'], [undefined, undefined]] as const)('Codex fast=%s sends service tier %s', async (fast, tier) => {
  const { child, requests, done, started } = turnWith({ fast })
  try {
    await started()
    expect(requests.find((r) => r.method === 'turn/start').params.serviceTier).toBe(tier)
  } finally {
    child.kill()
    await done
  }
})

test("an action Codex's auto-reviewer blocked is offered to the user; allowed after the turn ended, Codex is told and gets a turn to run it", async () => {
  const { child, requests, events, asked, done, say, started } = turnWith({})
  try {
    await started()
    say({ method: 'item/autoApprovalReview/completed', params: { threadId: 'thread', turnId: 'turn', reviewId: 'rev', targetItemId: 'i', review: { status: 'denied', rationale: 'Pushes to a shared branch.' }, action: { type: 'command', source: 'unifiedExec', command: 'git push', cwd: '/repo' } } })
    say({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
    await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2))
    expect(asked).toEqual(["Codex's auto-reviewer blocked this. Allow it anyway?\nPushes to a shared branch.\ngit push"])
    expect(requests.find((r) => r.method === 'thread/approveGuardianDeniedAction').params).toEqual({
      threadId: 'thread', event: { id: 'rev', turn_id: 'turn', status: 'denied', action: { type: 'command', source: 'unified_exec', command: 'git push', cwd: '/repo' } },
    })
    expect(events.some((e) => e.t === 'turn_end')).toBe(false) // the chat's turn goes on into the retry
    say({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
    await vi.waitFor(() => expect(events.some((e) => e.t === 'turn_end')).toBe(true))
  } finally {
    child.kill()
    await done
  }
})

test('Codex asking for more permissions or passing on an MCP approval asks in the chat; added folders are workspace roots', async () => {
  const { child, requests, events, asked, done, say, started } = turnWith({ dirs: ['/other'] })
  try {
    await started()
    expect(requests.find((r) => r.method === 'thread/start').params.runtimeWorkspaceRoots).toEqual(['/repo', '/other'])
    const reply = (id: number) => vi.waitFor(() => { const r = requests.find((x) => x.id === id && !x.method); expect(r).toBeTruthy(); return r })
    say({ id: 90, method: 'item/permissions/requestApproval', params: { reason: 'Install deps', permissions: { network: { enabled: true }, fileSystem: null } } })
    expect((await reply(90)).result).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' })
    say({ id: 91, method: 'mcpServer/elicitation/request', params: { serverName: 'linear', mode: 'form', message: 'Allow create_issue?', requestedSchema: { type: 'object', properties: {} } } })
    expect((await reply(91)).result).toEqual({ action: 'accept', content: {}, _meta: null })
    say({ id: 92, method: 'mcpServer/elicitation/request', params: { serverName: 'linear', mode: 'form', message: 'Which team?', requestedSchema: { type: 'object', properties: { team: { type: 'string' } } } } })
    expect((await reply(92)).result).toEqual({ action: 'decline', content: null, _meta: null })
    expect(asked).toEqual(['Install deps · network access', 'Allow create_issue?'])
    expect(events).toContainEqual({ t: 'notice', text: "linear asked for input this app can't show yet, so it was declined: Which team?" })
  } finally {
    child.kill()
    await done
  }
})
