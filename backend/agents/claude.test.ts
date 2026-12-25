import { expect, test, vi } from 'vitest'
import { query } from '@anthropic-ai/claude-agent-sdk'
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
import { checkChrome, chromeByDefault, chromeEnabled, inbox, planOnly, runClaude, workflowOf, type Live, type RunOptions } from './claude'
import type { AgentEvent } from '../../shared/types'

const msg = (content: string) => ({ type: 'user' as const, message: { role: 'user' as const, content }, parent_tool_use_id: null, session_id: '' })
const options = (): RunOptions => ({
  account: { id: 'a', provider: 'claude' } as any, model: 'm', effort: 'low', mode: 'default', cwd: '/', prompt: 'hi',
  signal: new AbortController().signal, emit() {}, onSession() {}, onRateLimit() {},
  askPermission: async () => 'deny', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }),
})

test('streams visible Claude text ahead of the full message and ignores other partial content', async () => {
  const stream = (delta: object, parent_tool_use_id: string | null = null) => ({
    type: 'stream_event', parent_tool_use_id, event: { type: 'content_block_delta', delta },
  })
  const deltas: string[] = []
  vi.mocked(query).mockImplementation(((args: any) => (async function* () {
    expect(args.options.includePartialMessages).toBe(true)
    yield stream({ type: 'thinking_delta', thinking: 'private' })
    yield stream({ type: 'text_delta', text: 'worker' }, 'task')
    yield stream({ type: 'text_delta', text: 'Looking' })
    yield stream({ type: 'text_delta', text: ' now.' })
    expect(deltas).toEqual(['Looking', ' now.'])
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking now.' }] } }
  })()) as any)
  const events: AgentEvent[] = []
  await runClaude({ ...options(), onTextDelta: (d) => deltas.push(d), emit: (e) => events.push(e) })
  expect(events).toEqual([{ t: 'text', text: 'Looking now.' }])
})

test('a retried request starts the streamed preview over, and a second text block is set apart', async () => {
  const ev = (event: object) => ({ type: 'stream_event', parent_tool_use_id: null, event })
  const text = (t: string) => ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: t } })
  vi.mocked(query).mockImplementation((() => (async function* () {
    yield ev({ type: 'message_start' })
    yield text('Half a')
    yield { type: 'system', subtype: 'api_retry' }
    yield ev({ type: 'message_start' })
    yield text('First.')
    yield ev({ type: 'content_block_start', content_block: { type: 'text', text: '' } })
    yield text('Second.')
    yield { type: 'assistant', message: { content: [{ type: 'text', text: 'First.' }, { type: 'text', text: 'Second.' }] } }
    yield ev({ type: 'message_start' }) // the next request after a complete reply: nothing to start over
    yield text('Next')
    yield ev({ type: 'message_start' }) // a retry that sent no api_retry first
  })()) as any)
  const calls: [string, boolean | undefined][] = []
  await runClaude({ ...options(), onTextDelta: (d, reset) => calls.push([d, reset]), emit: () => {} })
  expect(calls).toEqual([['Half a', undefined], ['', true], ['First.', undefined], ['\n\n', undefined], ['Second.', undefined], ['Next', undefined], ['', true]])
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

test('a goal that keeps sending Claude back with nothing to do ends early, and the chat says how to clear it', async () => {
  let env: any
  vi.mocked(query).mockImplementation(((args: any) => {
    env = args.options.env
    return (async function* () {
      yield { type: 'system', subtype: 'informational', content: 'A hook blocked the turn from ending 3 consecutive times—overriding and ending turn.' }
    })()
  }) as any)
  const events: AgentEvent[] = []
  await runClaude({ ...options(), emit: (e) => events.push(e) })
  expect(env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP).toBe('2')
  expect(events).toEqual([{ t: 'notice', text: expect.stringContaining('/goal clear') }])
})

const says = (text: string, model = 'm') => ({ type: 'assistant', session_id: 's', message: { model, content: [{ type: 'text', text }] } })
const unmet = (reason: string) => ({ type: 'user', isSynthetic: true, session_id: 's', message: { content: [{ type: 'text', text: `Stop hook feedback:\n[ship it]: ${reason}` }] } })
const ended = { type: 'result', subtype: 'success', session_id: 's', total_cost_usd: 0 }
const gaveUp = { type: 'system', subtype: 'informational', content: 'A hook blocked the turn from ending 3 consecutive times—overriding and ending turn.' }

test('a goal that waits on the user shows one row, with the idle replies folded into its checks', async () => {
  vi.mocked(query).mockImplementation((() => (async function* () {
    yield says('Goal set: ship it', '<synthetic>')
    yield says('On it.')
    yield unmet('no build')
    yield says('Building.') // held until it's clear that work follows
    yield { type: 'assistant', session_id: 's', message: { model: 'm', content: [{ type: 'tool_use', id: '1', name: 'Bash', input: { command: 'make' } }] } }
    yield says('Built. The rest needs your phone.')
    yield unmet('phone untested')
    yield says('Stopped.')
    yield unmet('still untested')
    yield gaveUp
    yield ended
  })()) as any)
  const events: AgentEvent[] = []
  const goals: any[] = []
  await runClaude({ ...options(), emit: (e) => events.push(e), onGoal: (g) => goals.push(g) })
  expect(events.flatMap((e) => e.t === 'text' ? [e.text] : [])).toEqual(['On it.', 'Building.', 'Built. The rest needs your phone.'])
  expect(events.filter((e) => e.t === 'goal')).toEqual([{ t: 'goal', state: 'wait', text: 'ship it', checks: [
    { at: expect.any(Number), reason: 'phone untested' }, { at: expect.any(Number), reason: 'still untested', reply: 'Stopped.' }] }])
  expect(events.some((e) => e.t === 'notice')).toBe(false)
  expect(goals.at(-1)).toMatchObject({ text: 'ship it', sid: 's', n: 3, stuck: true, reason: 'still untested' })
})

test('ending a goal mid-turn cuts its next check and clears it, without an error in the chat', async () => {
  let live: Live
  const interrupt = vi.fn(async () => {})
  const sent: string[] = []
  vi.mocked(query).mockImplementation(((args: any) => {
    const input = args.prompt[Symbol.asyncIterator]()
    const next = async () => { const m = (await input.next()).value; sent.push(m.message.content[0]?.text ?? m.message.content) ; return m }
    return Object.assign((async function* () {
      await next()
      live.setGoal!('')
      yield says('Stopped.')
      expect(interrupt).not.toHaveBeenCalled() // the turn finishes what it was saying
      yield unmet('no build')
      expect(interrupt).toHaveBeenCalledOnce()
      yield { ...ended, subtype: 'error_during_execution', is_error: true }
      const m = await next()
      yield says('Goal cleared: ship it', '<synthetic>')
      yield { ...ended, user_message_uuid: m.uuid }
    })(), { interrupt, mcpServerStatus: async () => [] })
  }) as any)
  const events: AgentEvent[] = []
  const goals: any[] = []
  await runClaude({ ...options(), goal: { text: 'ship it', sid: 's', since: 0, n: 0 }, onLive: (l) => { live = l }, emit: (e) => events.push(e), onGoal: (g) => goals.push(g) })
  expect(sent[1]).toBe('/goal clear')
  expect(events.map((e) => e.t)).toEqual(['text', 'goal', 'turn_end'])
  expect(events[1]).toEqual({ t: 'goal', state: 'ended', text: 'ship it' })
  expect(goals).toEqual([undefined])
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

test('a running turn hands back MCP controls and reports its servers at the end, telling a sign-in once', async () => {
  let live!: Live
  const calls: string[] = []
  const servers = [{ name: 'figma', status: 'needs-auth', scope: 'user', config: { type: 'http', url: 'x' } }, { name: 'claude.ai Slack', status: 'connected', scope: 'claudeai', tools: [{ name: 'post' }] }, { name: 'crew', status: 'connected' }]
  vi.mocked(query).mockImplementation(((args: any) => Object.assign((async function* () {
    const first = (await args.prompt[Symbol.asyncIterator]().next()).value
    live.mcp!.reconnect('figma')
    live.mcp!.toggle('figma', false)
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuid: first.uuid }
  })(), {
    reconnectMcpServer: async (n: string) => void calls.push(`reconnect ${n}`),
    toggleMcpServer: async (n: string, on: boolean) => void calls.push(`toggle ${n} ${on}`),
    mcpServerStatus: async () => servers,
  })) as any)
  const events: any[] = []
  const onMcp = vi.fn()
  const run = () => runClaude({ ...options(), account: { id: 'mcp', provider: 'claude' } as any, mcp: { command: 'x', args: [] }, emit: (e) => events.push(e), onMcp, onLive: (value) => (live = value) })
  await run()
  expect(calls).toEqual(['reconnect figma', 'toggle figma false'])
  expect(onMcp).toHaveBeenCalledWith([
    { name: 'figma', status: 'needs-auth', scope: 'user', tools: [], oauth: true },
    { name: 'claude.ai Slack', status: 'connected', scope: 'claude.ai', tools: ['post'], managed: true },
  ])
  expect(events.filter((e) => e.t === 'notice').map((e) => e.text)).toEqual(['figma needs sign-in. Run /mcp or use the MCP button.'])
  await run()
  expect(events.filter((e) => e.t === 'notice')).toHaveLength(1)
})

test('the Task tools become the plan, sent whole after each change', async () => {
  const events: AgentEvent[] = []
  const said = (content: object[]) => ({ type: 'assistant', parent_tool_use_id: null, message: { content } })
  const got = (id: string, text: string) => ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })
  const call = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input })
  vi.mocked(query).mockImplementation((() => (async function* () {
    yield said([call('c1', 'TaskCreate', { subject: 'List projects', description: '' }), call('c2', 'TaskCreate', { subject: 'Write report', description: '' })])
    yield got('c1', 'Task #1 created successfully: List projects')
    yield got('c2', 'Task #2 created successfully: Write report')
    yield said([call('u1', 'TaskUpdate', { taskId: '1', status: 'in_progress' })])
    yield said([call('u2', 'TaskUpdate', { taskId: '1', status: 'completed' }), call('u3', 'TaskUpdate', { taskId: '2', status: 'deleted' })])
    yield { type: 'result', subtype: 'success', total_cost_usd: 0 }
    yield { type: 'system', subtype: 'session_state_changed', state: 'idle' }
  })()) as any)
  await runClaude({ ...options(), emit: (e) => events.push(e) })
  expect(events.filter((e) => e.t === 'steps').map((e) => (e as any).items.map((x: any) => `${x.text}:${x.status}`).join(', '))).toEqual([
    'List projects:pending',
    'List projects:pending, Write report:pending',
    'List projects:active, Write report:pending',
    'List projects:done, Write report:pending',
    'List projects:done',
  ])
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

test('a mode the CLI quietly dropped (auto off for this plan) is told once, not shown as auto', async () => {
  const init = (permissionMode: string) => ({ type: 'system', subtype: 'init', session_id: 's', permissionMode })
  vi.mocked(query).mockImplementation((() => (async function* () { yield init('default'); yield init('default') })()) as any)
  const notices: string[] = []
  await runClaude({ ...options(), mode: 'auto', emit: (e) => e.t === 'notice' && notices.push(e.text) })
  expect(notices).toEqual([expect.stringContaining("can't use auto mode")])
  vi.mocked(query).mockImplementation((() => (async function* () { yield init('auto') })()) as any)
  notices.length = 0
  await runClaude({ ...options(), mode: 'auto', emit: (e) => e.t === 'notice' && notices.push(e.text) })
  expect(notices).toEqual([])
})

test('a steer is in the chat at once, like Codex, and still reaches the running turn', async () => {
  let live!: Live
  let took: unknown
  vi.mocked(query).mockImplementation(((args: any) => (async function* () {
    const input = args.prompt[Symbol.asyncIterator]()
    const first = (await input.next()).value
    took = await live.steer('push it', [])
    const second = (await input.next()).value
    expect(second.message.content).toContain('push it')
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuids: [first.uuid, second.uuid] }
  })()) as any)
  await runClaude({ ...options(), onLive: (v) => (live = v) })
  expect(took).toBe(true)
})

test('a command left in the background: a live card with its output, then how it ended', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const file = join(mkdtempSync(join(tmpdir(), 'bg-')), 'b1.output')
  writeFileSync(file, '\x1b[32mok\x1b[0m 1\nloading 10%\rloading 100%\n')
  const bgs: any[] = []
  vi.mocked(query).mockImplementation(((args: any) => (async function* () {
    const input = args.prompt[Symbol.asyncIterator]()
    const first = (await input.next()).value
    yield { type: 'assistant', parent_tool_use_id: null, user_message_uuid: first.uuid, message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'bun test', description: 'Run the tests', run_in_background: true } }] } }
    yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: `Command running in background with ID: b1. Output is being written to: ${file}. You will be notified when it finishes.` }] } }
    yield { type: 'system', subtype: 'task_started', task_id: 'b1', task_type: 'local_bash', tool_use_id: 'c1', description: 'bun test' }
    writeFileSync(file, 'ok 1\nok 2\ndone\n')
    yield { type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', output_file: file, summary: '' }
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuids: [first.uuid] }
  })()) as any)
  await runClaude({ ...options(), emit: (e) => e.t === 'bg' && bgs.push(e.bg) })
  expect(bgs[0]).toMatchObject({ id: 'c1', taskId: 'b1', command: 'bun test', about: 'Run the tests', status: 'running', file, tail: 'ok 1\nloading 100%' })
  expect(bgs.at(-1)).toMatchObject({ status: 'completed', tail: 'ok 1\nok 2\ndone', endedAt: expect.any(Number) })
})

test('a command the turn waits for gets no background card; one that outlives its wait does', async () => {
  const bgs: any[] = []
  vi.mocked(query).mockImplementation(((args: any) => (async function* () {
    const input = args.prompt[Symbol.asyncIterator]()
    const first = (await input.next()).value
    yield { type: 'assistant', parent_tool_use_id: null, user_message_uuid: first.uuid, message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'bun test' } }, { type: 'tool_use', id: 'c2', name: 'Bash', input: { command: 'bun run dev' } }] } }
    yield { type: 'system', subtype: 'task_started', task_id: 'b1', task_type: 'local_bash', tool_use_id: 'c1', description: 'bun test' }
    yield { type: 'system', subtype: 'task_started', task_id: 'b2', task_type: 'local_bash', tool_use_id: 'c2', description: 'bun run dev' }
    yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] } }
    yield { type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', summary: '' }
    yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'c2', content: 'Command timed out and is running in background with ID: b2. Output is being written to: /nowhere/b2.output.' }] } }
    yield { type: 'system', subtype: 'task_notification', task_id: 'b2', status: 'completed', summary: '' }
    yield { type: 'result', subtype: 'success', total_cost_usd: 0, user_message_uuids: [first.uuid] }
  })()) as any)
  await runClaude({ ...options(), emit: (e) => e.t === 'bg' && bgs.push(e.bg) })
  expect(bgs.map((b) => [b.id, b.status])).toEqual([['c2', 'running'], ['c2', 'completed']])
})

test('Claude in Chrome inherits the account default and honors an explicit per-chat off', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'cfc-'))
  const account = { id: 'a', provider: 'claude', configDir: dir } as any
  const home = join(mkdtempSync(join(tmpdir(), 'cfc-home-')), '.claude.json')
  expect(chromeByDefault(account, home)).toBe(false) // no config yet
  writeFileSync(home, '{"claudeInChromeDefaultEnabled": true}')
  expect(chromeByDefault(account, home)).toBe(true) // the account never chose: the plain CLI's choice
  writeFileSync(join(dir, '.claude.json'), '{"claudeInChromeDefaultEnabled": false}')
  expect(chromeByDefault(account, home)).toBe(false) // its own choice wins
  writeFileSync(join(dir, '.claude.json'), '{"claudeInChromeDefaultEnabled": true}')
  expect(chromeByDefault(account)).toBe(true)
  let launch: any
  vi.mocked(query).mockImplementation(((args: any) => ((launch = args.options), (async function* () {
    yield { type: 'result', subtype: 'success', total_cost_usd: 0 }
  })())) as any)
  await runClaude({ ...options(), account })
  expect(launch.env.CLAUDE_CODE_ENABLE_CFC).toBe('1')
  expect(chromeEnabled(account, false)).toBe(false)
  await runClaude({ ...options(), account, chrome: false })
  expect(launch.extraArgs).toEqual({ 'no-chrome': null })
  expect(launch.env.CLAUDE_CODE_ENABLE_CFC).toBe('0')
})

test('Chrome readiness requires a browser and a CLI that honors permission checks', async () => {
  const capabilities = ['mcp_call_result_not_for_model_v1']
  const request = vi.fn(async () => ({ response: { content: [{ type: 'text', text: '[]' }] } }))
  vi.mocked(query).mockReturnValue({ initializationResult: async () => ({ capabilities }), request } as any)
  const { account, cwd } = options()
  expect(await checkChrome(account, cwd)).toBe('unknown')
  expect(request).not.toHaveBeenCalled()
  // dontAsk refuses what would ask: the status call itself is allowed
  expect(vi.mocked(query).mock.calls.at(-1)![0].options).toMatchObject({ permissionMode: 'dontAsk', allowedTools: ['mcp__claude-in-chrome__list_connected_browsers'] })
  capabilities.push('mcp_call_check_permissions_v1')
  expect(await checkChrome(account, cwd)).toBe('reconnect')
  expect(request).toHaveBeenCalledWith({ subtype: 'mcp_call', tool: 'mcp__claude-in-chrome__list_connected_browsers', check_permissions: true, result_not_for_model: true })
  request.mockResolvedValueOnce({ response: { content: [{ type: 'text', text: '[{"id":"browser"}]' }] } })
  expect(await checkChrome(account, cwd)).toBe('ready')
})

test('reports an SDK error even when the result also ends the turn', async () => {
  const order: string[] = []
  vi.mocked(query).mockImplementation((() => (async function* () {
    yield { type: 'result', subtype: 'success', is_error: true, total_cost_usd: 0 }
  })()) as any)
  await runClaude({ ...options(), onFailure: () => order.push('failed'), emit: (e) => order.push(e.t) })
  expect(order).toEqual(['failed', 'turn_end'])
})

test.each([
  ['exited with code 1. stderr: log in first', 'premature_exit'],
  ['terminated by signal SIGKILL', 'signal'],
])('a Claude that %s keeps the reason in its error and tells how it ended', async (how, reason) => {
  vi.mocked(query).mockImplementation(((args: any) => (async function* () {
    expect(args.options.spawnClaudeCodeProcess).toBeUndefined() // the SDK's own keeps stderr for the error
    throw new Error(`Claude Code process ${how}`)
  })()) as any)
  const onInterrupted = vi.fn()
  await expect(runClaude({ ...options(), onInterrupted })).rejects.toThrow(how)
  expect(onInterrupted.mock.calls).toEqual([[reason]])
})
