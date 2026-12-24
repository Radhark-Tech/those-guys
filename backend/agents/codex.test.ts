import { expect, test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { codexSkills, expandCodexSkill, runCodex } from './codex'
import { answerAsync, openAsync, questionReply } from './asyncQuestions'
import type { Live, RunOptions } from './claude'
import type { AgentEvent } from '../../shared/types'

vi.mock('../../sidecar/host', () => ({ app: { path: () => '/nonexistent/tg-codex-test' } })) // no data folder: every store.load is a missing file
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))

function server(result: (request: any) => unknown, manualSteer = false) {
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
    if (manualSteer && request.method === 'turn/steer') return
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
    expect(requests.find((r) => r.method === 'thread/start').params.config).toEqual({ 'sandbox_workspace_write.network_access': true }) // your own project: its settings load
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

test("in a PR's checkout, Codex doesn't take the folder's own settings (they start programs outside its sandbox)", async () => {
  const { requests } = server((r) => r.method === 'thread/start' ? { thread: { id: 'thread' } } : {})
  const ctrl = new AbortController()
  const done = runCodex({ account: { id: 'codex', provider: 'codex', label: 'default', configDir: '/account' } as any, model: 'm', effort: 'low', mode: 'review', cwd: '/reviews/pr-1', untrusted: true, prompt: 'x', signal: ctrl.signal, emit() {}, onSession() {}, onRateLimit() {}, askPermission: async () => 'deny', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }) })
  await vi.waitFor(() => expect(requests.some((r) => r.method === 'thread/start')).toBe(true))
  expect(requests.find((r) => r.method === 'thread/start').params.config).toEqual({ projects: { '/reviews/pr-1': { trust_level: 'untrusted' } } })
  ctrl.abort()
  await done
})

/** a Codex turn against the fake server; `say` writes a server message, `asked` are the chat's permission prompts */
function turnWith(over: Partial<RunOptions>, manualSteer = false) {
  const { child, requests } = server((r) => r.method === 'thread/start' ? { thread: { id: 'thread' } } : r.method === 'turn/start' ? { turn: { id: 'turn' } } : {}, manualSteer)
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

test.each(['completed', 'interrupted'])('a late approval after %s continues the same run to success', async (status) => {
  const onInterrupted = vi.fn()
  const { child, requests, events, asked, done, say, started } = turnWith({ onInterrupted })
  try {
    await started()
    say({ method: 'item/autoApprovalReview/completed', params: { threadId: 'thread', turnId: 'turn', reviewId: 'rev', targetItemId: 'i', review: { status: 'denied', rationale: 'Pushes to a shared branch.' }, action: { type: 'command', source: 'unifiedExec', command: 'git push', cwd: '/repo' } } })
    say({ method: 'turn/completed', params: { turn: { status } } })
    await vi.waitFor(() => expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(2))
    expect(asked).toEqual(["Codex's auto-reviewer blocked this. Allow it anyway?\nPushes to a shared branch.\ngit push"])
    expect(requests.find((r) => r.method === 'thread/approveGuardianDeniedAction').params).toEqual({
      threadId: 'thread', event: { id: 'rev', turn_id: 'turn', status: 'denied', action: { type: 'command', source: 'unified_exec', command: 'git push', cwd: '/repo' } },
    })
    expect(events.some((e) => e.t === 'turn_end')).toBe(false) // the chat's turn goes on into the retry
    say({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
    await done
    expect(events.filter((e) => e.t === 'turn_end')).toHaveLength(1)
    expect(onInterrupted).not.toHaveBeenCalled()
  } finally {
    child.kill()
    await done
  }
})

test('a confirmed failure survives abort while the reviewer override is pending', async () => {
  const ctrl = new AbortController()
  const onFailure = vi.fn()
  let deny!: () => void
  const { child, started, say, done, requests } = turnWith({
    signal: ctrl.signal, onFailure,
    askPermission: () => new Promise((resolve) => { deny = () => resolve('deny') }),
  })
  try {
    await started()
    say({ method: 'item/autoApprovalReview/completed', params: { review: { status: 'denied' } } })
    say({ method: 'turn/completed', params: { turn: { status: 'failed' } } })
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledOnce())
    ctrl.abort()
    deny()
    await done
    expect(onFailure).toHaveBeenCalledOnce()
    expect(requests.filter((r) => r.method === 'turn/start')).toHaveLength(1)
  } finally {
    if (child.exitCode == null) child.kill()
    await done
  }
})

test('an interrupted turn without a continuation reports one interruption', async () => {
  const onInterrupted = vi.fn()
  const { started, say, done, events } = turnWith({ onInterrupted, askPermission: async () => 'deny' })
  await started()
  say({ method: 'item/autoApprovalReview/completed', params: { review: { status: 'denied' } } })
  say({ method: 'turn/completed', params: { turn: { status: 'interrupted' } } })
  await done
  expect(onInterrupted.mock.calls).toEqual([['interrupted']])
  expect(events.some((e) => e.t === 'turn_end')).toBe(false)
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

// Anonymized 2026-12-22 rollouts 10-25-35:125 and 07-11-19:1471 in app-server casing.
const examples = [
  { title: 'Se o plano terminar com a pergunta aberta, como proceder?', options: ['Aguardar a resposta ou descarte', 'Mostrar o plano imediatamente'] },
  { title: 'Qual formato você prefere para o backend?', options: ['Reusar o canal com dois jobs', 'Separar o agendador com dois jobs', 'Manter os cinco comandos'] },
]
function interactive(over: Partial<RunOptions> = {}, observe?: (e: AgentEvent) => void) {
  const log: AgentEvent[] = []
  const emit = (e: AgentEvent) => { observe?.(e); log.push(e) }
  const turn = turnWith({ emit, onAsyncQuestion: (...args) => openAsync(emit, ...args), ...over }, true)
  return { ...turn, log, cards: () => log.filter((e) => e.t === 'question'), steers: () => turn.requests.filter((r) => r.method === 'turn/steer') }
}

test.each(['plan', 'auto'] as const)('structured questions in %s are independent, replay-safe, and committed only after ACK', async (mode) => {
  const deltas: string[] = []
  const { started, say, log, cards, steers, child, done } = interactive({ mode, onTextDelta: (text, reset) => deltas.push(reset ? 'reset' : text) })
  try {
    await started()
    const example = examples[mode === 'plan' ? 0 : 1]
    const text = [example.title, ...example.options.map((o) => '- ' + o)].join('\n')
    const item = { type: 'agentMessage', id: 'call_demo', phase: 'final_answer', delivery: 'async', questions: [example], text }
    const complete = (item: object) => say({ method: 'item/completed', params: { turnId: 'turn', item } })
    if (mode === 'plan') say({ method: 'item/started', params: { item } })
    say({ method: 'item/agentMessage/delta', params: { itemId: item.id, delta: text } })
    complete(item)
    complete(item)
    complete({ ...item, id: 'mixed', questions: [null, { title: ' ' }, { title: example.title, options: null }, example] })
    complete({ type: 'agentMessage', id: 'markdown', text })
    await vi.waitFor(() => expect(cards()).toHaveLength(3))
    expect(deltas).toEqual(mode === 'plan' ? [] : [text, 'reset'])
    expect(log.filter((e) => e.t === 'text')).toEqual([{ t: 'text', text }])
    const [a, b, c] = cards()
    expect(a.questions[0].options.map((o) => o.label)).toEqual(example.options)
    expect(b.questions[0].options).toEqual([])
    expect(b.questionItemId).toBe('["request_user_input_async","mixed",2]')
    expect(c.questionItemId).toBe('["request_user_input_async","mixed",3]')
    const reply = { [example.title]: example.options[1] }
    const first = answerAsync(a.reqId, reply)
    const other = answerAsync(b.reqId, { [example.title]: '/custom' })
    expect(await answerAsync(a.reqId, reply)).toBe(false)
    expect(steers()).toHaveLength(2)
    expect(log.some((e) => e.t === 'question_done')).toBe(false)
    expect(steers()[0].params).toEqual({ threadId: 'thread', expectedTurnId: 'turn', input: [{ type: 'text', text_elements: [], text:
      '<send_user_message_question_reply>\n' + JSON.stringify([{ answer: example.options[1], question: example.title, questionItemId: '["request_user_input_async","call_demo",0]' }]) + '\n</send_user_message_question_reply>' }] })
    say({ id: steers()[1].id, result: { turnId: 'turn' } })
    say({ id: steers()[0].id, error: { message: 'declined' } })
    expect(await first).toBe(false)
    expect(await other).toBe(true)
    expect(log.filter((e) => e.t === 'question_done')).toEqual([{ t: 'question_done', reqId: b.reqId, answers: { [example.title]: '/custom' } }])
    expect(await answerAsync(c.reqId, null)).toBe(true)
    const retry = answerAsync(a.reqId, reply)
    say({ id: steers()[2].id, result: { turnId: 'turn' } })
    say({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
    expect(await retry).toBe(true)
    await done
    expect(log).toContainEqual({ t: 'question_done', reqId: a.reqId, answers: reply })
    expect(log).toContainEqual({ t: 'question_done', reqId: c.reqId, answers: null, discarded: true })
    expect(JSON.stringify(log)).not.toContain('send_user_message_question_reply')
    expect(await answerAsync(a.reqId, reply)).toBe(false)
  } finally {
    if (child.exitCode == null) child.kill()
    await done
  }
})

test.each(['plan', 'abort', 'disconnect'])('pending answers expire on %s without delivery or blocking approval', async (end) => {
  const ctrl = new AbortController()
  const askPlan = vi.fn(async () => ({ mode: 'auto' as const }))
  const { started, say, cards, child, done, log } = interactive({ signal: ctrl.signal, mode: 'plan', askPlan })
  try {
    await started()
    say({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'x', delivery: 'async', questions: [{ title: 'Q' }] } } })
    await vi.waitFor(() => expect(cards()).toHaveLength(1))
    const { reqId } = cards()[0]
    const pending = answerAsync(reqId, { Q: 'answer' })
    if (end === 'abort') ctrl.abort()
    if (end === 'disconnect') child.kill()
    else {
      say({ method: 'item/completed', params: { item: { type: 'plan', text: 'proposal' } } })
      say({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
    }
    await done
    expect(await pending).toBe(false)
    expect(await answerAsync(reqId, { Q: 'late' })).toBe(false)
    expect(log[1]).toEqual({ t: 'question_done', reqId, answers: null })
    expect(askPlan).toHaveBeenCalledTimes(end === 'plan' ? 1 : 0)
  } finally {
    if (child.exitCode == null) child.kill()
    await done
  }
})

test('Codex native reply limits use UTF-8 and keep the answer unchanged', () => {
  expect(questionReply('é'.repeat(257), 'A\r\nB', 'x\ny')).toBe('> A  B\n\nx\ny')
  const payload = JSON.parse(questionReply('é'.repeat(256), 'a' + 'é'.repeat(256), 'answer').split('\n')[1])
  expect(payload[0].question).toBe('a' + 'é'.repeat(255))
})

test('sync requests still respond by tool id, while stale structured events cannot open a card', async () => {
  const askQuestions = vi.fn(async () => ({ Q: 'yes' }))
  const { say, started, child, done, requests, log } = interactive({ askQuestions })
  try {
    await started()
    const item = { type: 'agentMessage', id: 'old', text: 'Q\n- yes', questions: [{ title: 'Q', options: ['yes'] }] }
    say({ method: 'item/completed', params: { turnId: 'previous', item: { ...item, delivery: 'async' } } })
    say({ method: 'item/completed', params: { turnId: 'turn', item } })
    say({ id: 901, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'sync', question: 'Q', header: 'H' }] } })
    await vi.waitFor(() => expect(requests).toContainEqual({ id: 901, result: { answers: { sync: { answers: ['yes'] } } } }))
    expect(log).toEqual([{ t: 'text', text: item.text }])
    expect(askQuestions).toHaveBeenCalledOnce()
  } finally {
    child.kill()
    await done
  }
})

test('reset the matching preview before flushing a card and leave other streams alone', async () => {
  const order: string[] = []
  const { started, say, child, done } = interactive({ onTextDelta: (s, reset) => order.push(reset ? 'reset' : s) },
    (e) => { if (e.t === 'question') order.push(e.questions[0].question) })
  try {
    await started()
    const delta = (id: string) => say({ method: 'item/agentMessage/delta', params: { itemId: id, delta: id } })
    const question = (id: string) => say({ method: 'item/completed', params: { item: { type: 'agentMessage', id, delivery: 'async', questions: [{ title: id + '?' }] } } })
    delta('first')
    question('first')
    delta('ordinary')
    question('second')
    await vi.waitFor(() => expect(order).toEqual(['first', 'reset', 'first?', 'ordinary', 'second?']))
  } finally {
    child.kill()
    await done
  }
})

test.each([['SIGTERM', 'signal'], [null, 'premature_exit']])('reports an early close (%s) before rendering its error', async (signal, reason) => {
  const order: string[] = []
  const { child, started, done } = turnWith({ onInterrupted: (value) => order.push(value), emit: (e) => order.push(e.t) })
  await started()
  child.emit('close', null, signal)
  await done
  expect(order.slice(-2)).toEqual([reason, 'error'])
})
