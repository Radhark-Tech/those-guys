import { expect, test, vi } from 'vitest'
import { query } from '@anthropic-ai/claude-agent-sdk'
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
import { claudeMcp, inbox, planOnly, runClaude, workflowOf, type Live, type RunOptions } from './claude'

const msg = (content: string) => ({ type: 'user' as const, message: { role: 'user' as const, content }, parent_tool_use_id: null, session_id: '' })
const options = (): RunOptions => ({
  account: { id: 'a', provider: 'claude' } as any, model: 'm', effort: 'low', mode: 'default', cwd: '/', prompt: 'hi',
  signal: new AbortController().signal, emit() {}, onSession() {}, onRateLimit() {},
  askPermission: async () => 'deny', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }),
})

test('inbox yields what was pushed, waits for more, and ends on close', async () => {
  const box = inbox()
  const got: string[] = []
  const done = (async () => { for await (const m of box) got.push(m.message.content as string) })()
  box.push(msg('a'))
  await new Promise((r) => setTimeout(r, 0))
  box.push(msg('b'))
  box.close()
  await done
  expect(got).toEqual(['a', 'b'])
})

test('input stays open while a background task runs, so the follow-up turn can still ask the user', async () => {
  let prompt: any
  const closedAt: string[] = []
  const sys = (subtype: string, extra = {}) => ({ type: 'system', subtype, session_id: 's', ...extra })
  const result = { type: 'result', subtype: 'success', total_cost_usd: 0 }
  // the order the CLI really sends: turn ends with a task running, the task finishes, Claude takes another turn
  const script = [
    ['start', sys('background_tasks_changed', { tasks: [{ task_id: 't', task_type: 'local_agent', description: 'scan' }] })],
    ['first result', result],
    ['first idle', sys('session_state_changed', { state: 'idle' })],
    ['task done', sys('background_tasks_changed', { tasks: [] })],
    ['second result', result],
    ['second idle', sys('session_state_changed', { state: 'idle' })],
  ] as const
  vi.mocked(query).mockImplementation(((args: any) => {
    prompt = args.prompt
    return (async function* () {
      for (const [label, m] of script) {
        yield m
        if (prompt.closed && !closedAt.length) closedAt.push(label)
      }
    })()
  }) as any)
  const ends: unknown[] = []
  const notices: string[] = []
  const onBusy = vi.fn((_busy: boolean) => true)
  await runClaude({
    ...options(), onBusy, emit: (e) => (e.t === 'turn_end' && ends.push(e), e.t === 'notice' && notices.push(e.text)),
  })
  expect(closedAt).toEqual(['second idle'])
  expect(ends).toHaveLength(2)
  expect(notices).toEqual([expect.stringContaining('Waiting on background work: scan')])
  expect(onBusy.mock.calls.map(([value]) => value)).toEqual([true, false])
})

test('a background server leaves the chat idle and accepts another turn without closing its connection', async () => {
  let live!: Live
  const onBusy = vi.fn((_busy: boolean) => true)
  vi.mocked(query).mockImplementation(((args: any) => (async function* () {
    const input = args.prompt[Symbol.asyncIterator]()
    const first = (await input.next()).value
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'server', task_type: 'local_bash', description: 'HTTP preview' }] }
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuids: [first.uuid] }
    yield { type: 'system', subtype: 'session_state_changed', state: 'idle' }
    expect(args.prompt.closed).toBe(false)
    expect(onBusy).toHaveBeenLastCalledWith(false)
    expect(await live.steer('follow up', [])).toBe(true)
    const second = (await input.next()).value
    yield { type: 'system', subtype: 'session_state_changed', state: 'running' }
    expect(onBusy).toHaveBeenLastCalledWith(true)
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuids: [second.uuid] }
    yield { type: 'system', subtype: 'session_state_changed', state: 'idle' }
    expect(args.prompt.closed).toBe(false)
    expect(onBusy).toHaveBeenLastCalledWith(false)
    yield { type: 'system', subtype: 'background_tasks_changed', tasks: [] }
    yield { type: 'system', subtype: 'session_state_changed', state: 'idle' }
    expect(args.prompt.closed).toBe(true)
    expect((await input.next()).done).toBe(true)
    expect(await live.steer('too late', [])).toBe(false)
  })()) as any)
  await runClaude({ ...options(), onBusy, onLive: (value) => (live = value) })
})

test('a result with a single UUID does not drop a late steer', async () => {
  let live!: Live
  vi.mocked(query).mockImplementation(((args: any) => (async function* () {
    const input = args.prompt[Symbol.asyncIterator]()
    const first = (await input.next()).value
    await live.steer('late message', [])
    const second = (await input.next()).value
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuid: first.uuid }
    yield { type: 'system', subtype: 'session_state_changed', state: 'idle' }
    expect(args.prompt.closed).toBe(false)
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuid: second.uuid }
    yield { type: 'system', subtype: 'session_state_changed', state: 'idle' }
    expect(args.prompt.closed).toBe(true)
  })()) as any)
  await runClaude({ ...options(), onLive: (value) => (live = value) })
})

test('/mcp lists servers, opens sign-in for one that needs it, and reports it connected', async () => {
  vi.useFakeTimers()
  let figma = 'needs-auth'
  const opened: string[] = []
  const said: string[] = []
  vi.mocked(query).mockReturnValue({
    mcpServerStatus: async () => [{ name: 'slack', status: 'connected' }, { name: 'figma', status: figma }],
    mcpAuthenticate: async (name: string) => (setTimeout(() => (figma = 'connected'), 1000), { authUrl: `https://auth/${name}`, callbackExpected: true }),
    reconnectMcpServer: async () => {},
  } as any)
  const done = claudeMcp({ id: 'a', provider: 'claude' } as any, '/', new AbortController().signal, (t) => said.push(t), (u) => opened.push(u))
  await vi.advanceTimersByTimeAsync(5000)
  await done
  vi.useRealTimers()
  expect(opened).toEqual(['https://auth/figma'])
  expect(said[0]).toBe('slack: connected\nfigma: needs-auth')
  expect(said.at(-1)).toBe('figma: connected.')
})

test('an agent kept from editing may still write its plan file, nothing else', async () => {
  const hook = planOnly('/cfg/plans')
  expect(await hook({ tool_input: { file_path: '/cfg/plans/bentley.md' } })).toEqual({})
  for (const p of ['/repo/src/a.ts', '/cfg/plans/../x', '/cfg/plansx/a.md', ''])
    expect((await hook({ tool_input: { file_path: p } })).hookSpecificOutput?.permissionDecision).toBe('deny')
})

test('a workflow\'s progress (as the SDK streamed it) becomes its phases and agents', () => {
  const progress = [
    { type: 'workflow_phase', index: 2, title: 'Check' },
    { type: 'workflow_phase', index: 1, title: 'Count' },
    { type: 'workflow_agent', index: 1, label: 'ts', phaseIndex: 1, model: 'claude-sonnet-5-5', state: 'done', startedAt: 1, lastToolName: 'StructuredOutput', tokens: 25183, toolCalls: 2, durationMs: 4331, resultPreview: '{"count":15}' },
    { type: 'workflow_agent', index: 2, label: 'tsx', phaseIndex: 1, model: 'claude-sonnet-5-5', state: 'progress', startedAt: 1, lastToolName: 'Bash', lastToolSummary: 'find src/panes -name …', tokens: 23537, toolCalls: 1 },
    { type: 'workflow_agent', index: 3, label: 'Add the two', phaseIndex: 2, state: 'start', queuedAt: 2 },
  ]
  expect(workflowOf(progress)).toEqual({
    phases: ['Count', 'Check'],
    agents: [
      { label: 'ts', phase: 0, model: 'claude-sonnet-5-5', state: 'done', tokens: 25183, toolCalls: 2, durationMs: 4331, result: '{"count":15}' },
      { label: 'tsx', phase: 0, model: 'claude-sonnet-5-5', state: 'running', tool: 'Bash · find src/panes -name …', tokens: 23537, toolCalls: 1 },
      { label: 'Add the two', phase: 1, state: 'queued' },
    ],
  })
})
