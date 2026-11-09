import { expect, test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readFileSync } from 'node:fs'
import { opencodeModelList, parseModels, runOpencode } from './opencode'
import type { Live, RunOptions } from './claude'
import type { AgentEvent } from '../../shared/types'

vi.mock('../../sidecar/host', () => ({}))
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))

/** A fake `opencode acp`: answers each request with `reply(request)`, unless that returns undefined (answered later by the test). */
function server(reply: (request: any) => unknown) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, kill: vi.fn() })
  const got: any[] = []
  child.kill.mockImplementation(() => {
    child.exitCode = 0
    child.stdout.end()
    child.emit('close', 0)
    return true
  })
  child.stdin.on('finish', () => child.kill())
  const out = (msg: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  child.stdin.on('data', (data) => {
    for (const line of data.toString().split('\n').filter(Boolean)) {
      const msg = JSON.parse(line)
      got.push(msg)
      const r = msg.method ? reply(msg) : undefined
      if (msg.id != null && r !== undefined) queueMicrotask(() => out({ id: msg.id, result: r }))
    }
  })
  vi.mocked(spawn).mockReturnValue(child as any)
  const update = (u: object) => out({ method: 'session/update', params: { sessionId: 'ses', update: u } })
  return { child, got, out, update }
}

const options = (o: Partial<RunOptions>): RunOptions => ({
  account: { id: 'oc', provider: 'opencode', label: 'a' }, model: 'opencode/big-pickle', effort: '', mode: 'default', cwd: '/repo', prompt: 'run it',
  signal: new AbortController().signal, emit() {}, onSession() {}, onRateLimit() {},
  askPermission: async () => 'allow', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }), ...o,
})

test.each([
  ['//?/C:/Users/me/project', 'C:/Users/me/project'],
  ['\\\\?\\C:\\Users\\me\\project', 'C:/Users/me/project'],
  ['//?/UNC/server/share/project', '//server/share/project'],
  ['\\\\?\\UNC\\server\\share\\project', '//server/share/project'],
  ['/repo', '/repo'],
])('OpenCode accepts the project path %s for new and resumed sessions', async (cwd, expected) => {
  for (const resume of [undefined, 'ses']) {
    const s = server((r) => r.method === 'session/new' ? { sessionId: 'ses' } : r.method === 'session/prompt' ? { stopReason: 'end_turn' } : {})
    await runOpencode(options({ cwd, resume }))
    const request = s.got.find((r) => r.method === (resume ? 'session/resume' : 'session/new'))
    expect(request.params.cwd).toBe(expected)
    expect(vi.mocked(spawn).mock.lastCall![2]!.cwd).toBe(expected)
  }
})

test('an OpenCode turn: text, a tool that asks first, its result, context used, and the session kept', async () => {
  const events: AgentEvent[] = []
  const asked: string[] = []
  let session = ''
  const s = server((r) => (r.method === 'session/new' ? { sessionId: 'ses' } : r.method === 'session/prompt' ? undefined : {}))
  const done = runOpencode(options({
    instructions: 'Be brief.', emit: (e) => events.push(e), onSession: (id) => (session = id),
    askPermission: async (tool, summary) => (asked.push(`${tool} ${summary}`), 'allow'),
  }))
  await vi.waitFor(() => expect(s.got.some((m) => m.method === 'session/prompt')).toBe(true))
  const prompt = s.got.find((m) => m.method === 'session/prompt')
  expect(prompt.params).toEqual({ sessionId: 'ses', prompt: [{ type: 'text', text: 'run it' }] })
  expect(s.got.filter((m) => m.method === 'session/set_config_option').map((m) => [m.params.configId, m.params.value])).toEqual([['model', 'opencode/big-pickle'], ['mode', 'build']])
  // the chat's instructions go to OpenCode's system prompt, not in front of the user's message
  const config = JSON.parse(vi.mocked(spawn).mock.lastCall![2]!.env!.OPENCODE_CONFIG_CONTENT!)
  expect(config.permission).toEqual({ edit: 'ask', bash: 'ask', webfetch: 'ask' })
  expect(readFileSync(config.instructions[0], 'utf8')).toBe('Be brief.')

  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } })
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'check.' } })
  s.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', kind: 'execute', status: 'pending', rawInput: {} })
  s.out({ id: 0, method: 'session/request_permission', params: { sessionId: 'ses', toolCall: { toolCallId: 't1', title: 'echo hi', kind: 'execute', rawInput: { command: 'echo hi' } },
    options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }] } })
  await vi.waitFor(() => expect(s.got.some((m) => m.id === 0 && m.result)).toBe(true))
  expect(s.got.find((m) => m.id === 0 && m.result).result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', kind: 'execute', rawInput: { command: 'echo hi' }, rawOutput: { output: 'hi\n' } })
  s.update({ sessionUpdate: 'plan', entries: [{ content: 'Run it', priority: 'high', status: 'completed' }, { content: 'Report', priority: 'medium', status: 'in_progress' }] })
  s.update({ sessionUpdate: 'tool_call', toolCallId: 't2', title: '2 todos', kind: 'other', status: 'completed', rawInput: { todos: [{ content: 'Run it', status: 'completed' }, { content: 'Drop it', status: 'cancelled' }, { content: 'Report', status: 'pending' }] } })
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
  s.update({ sessionUpdate: 'usage_update', used: 50, size: 200 })
  s.out({ id: prompt.id, result: { stopReason: 'end_turn' } })
  await done

  expect(session).toBe('ses')
  expect(asked).toEqual(['Bash echo hi'])
  expect(events).toEqual([
    { t: 'text', text: 'Let me check.' },
    { t: 'tool_start', id: 't1', name: 'Bash', summary: 'echo hi' },
    { t: 'tool_result', id: 't1', ok: true, summary: 'hi' },
    { t: 'steps', items: [{ text: 'Run it', status: 'done' }, { text: 'Report', status: 'active' }] },
    { t: 'steps', items: [{ text: 'Run it', status: 'done' }, { text: 'Report', status: 'pending' }] },
    { t: 'text', text: 'Done.' },
    { t: 'turn_end', ctx: 25 },
  ])
})

test('a message sent mid-turn joins it, and the turn ends once both prompts are answered', async () => {
  const events: AgentEvent[] = []
  let live!: Live
  const s = server((r) => (r.method === 'session/prompt' ? undefined : {}))
  const done = runOpencode(options({ resume: 'ses', mode: 'auto', emit: (e) => events.push(e), onLive: (l) => (live = l) }))
  await vi.waitFor(() => expect(s.got.some((m) => m.method === 'session/prompt')).toBe(true))
  expect(s.got.find((m) => m.method === 'session/resume').params).toEqual({ sessionId: 'ses', cwd: '/repo', mcpServers: [] })
  expect(await live.steer('also this', [])).toBe(true)
  const prompts = s.got.filter((m) => m.method === 'session/prompt')
  expect(prompts.map((m) => m.params.prompt[0].text)).toEqual(['run it', 'also this'])
  s.out({ id: prompts[0].id, result: { stopReason: 'end_turn' } })
  await new Promise((r) => setTimeout(r, 10))
  expect(events).toEqual([]) // still waiting on the steer
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Both done.' } })
  s.out({ id: prompts[1].id, result: { stopReason: 'end_turn' } })
  await done
  expect(events).toEqual([{ t: 'text', text: 'Both done.' }, { t: 'turn_end', ctx: undefined }])
  expect(await live.steer('too late', [])).toBe(false)
})

test('`opencode models --verbose` becomes the picker list, efforts from its variants', () => {
  const out = [
    'opencode/big-pickle', JSON.stringify({ id: 'big-pickle', providerID: 'opencode', name: 'Big Pickle', limit: { context: 200000 }, variants: {} }, null, 2),
    'deepseek/deepseek-v4-pro', JSON.stringify({ id: 'deepseek-v4-pro', providerID: 'deepseek', name: 'DeepSeek V4 Pro', limit: { context: 1000000 }, cost: { input: 0.5, output: 2 }, variants: { low: {}, high: {} } }, null, 2),
  ].join('\n')
  expect(parseModels(out)).toEqual([
    { id: 'opencode/big-pickle', label: 'Big Pickle', description: 'opencode', efforts: [], contextWindow: 200000, free: true },
    { id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro', description: 'deepseek', efforts: ['low', 'high'], contextWindow: 1000000 },
  ])
})

test('repro #7: opencode exiting mid-turn is one error, not two', async () => {
  const events: AgentEvent[] = []
  const s = server((r) => (r.method === 'session/prompt' ? undefined : r.method === 'session/new' ? { sessionId: 'ses' } : {}))
  const done = runOpencode(options({ emit: (e) => events.push(e) }))
  await vi.waitFor(() => expect(s.got.some((m) => m.method === 'session/prompt')).toBe(true))
  s.child.stderr.write('panic: out of memory\n')
  s.child.exitCode = 1
  s.child.emit('close', 1) // the prompt is still waiting for its answer
  await done
  await new Promise((r) => setTimeout(r, 10))
  expect(events.filter((e) => e.t === 'error')).toHaveLength(1)
})

test('OpenCode 2 plain model IDs preserve nested NVIDIA IDs and paid providers', () => {
  const models = parseModels('deepseek/deepseek-v4-pro\r\nnvidia/deepseek-ai/deepseek-v4.1-flash\r\nopencode/big-pickle\r\nopencode/beam-free\r\n')
  expect(models.map((m) => [m.id, m.description, !!m.free])).toEqual([
    ['deepseek/deepseek-v4-pro', 'deepseek', false],
    ['nvidia/deepseek-ai/deepseek-v4.1-flash', 'nvidia', false],
    ['opencode/big-pickle', 'opencode', true],
    ['opencode/beam-free', 'opencode', true],
  ])
  expect(parseModels('ERROR\nCannot load models')).toEqual([])
})

function modelCommand(code: number, out: string, err = '') {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
    child.stdin.on('finish', () => queueMicrotask(() => {
      child.stdout.end(out)
      child.stderr.end(err)
      child.emit('close', code)
    }))
    return child as any
  })
}

test('model discovery retries without --verbose when OpenCode 2 rejects the flag', async () => {
  vi.mocked(spawn).mockClear()
  modelCommand(1, '', 'ERROR\nUnrecognized flag: --verbose in command opencode models\nUSAGE\nopencode models [flags]')
  modelCommand(0, 'deepseek/deepseek-v4-pro\nnvidia/openai/gpt-oss-20b\nopencode/big-pickle\n')
  const list = await opencodeModelList(options({}).account)
  expect(vi.mocked(spawn).mock.calls.map((call) => call[1])).toEqual([['models', '--verbose'], ['models']])
  expect(list.default).toBe('deepseek/deepseek-v4-pro')
  expect(list.known).toHaveLength(3)
})

test('model discovery preserves other CLI failures without retrying', async () => {
  vi.mocked(spawn).mockClear()
  modelCommand(1, '', 'Permission denied')
  await expect(opencodeModelList(options({}).account)).rejects.toThrow('Permission denied')
  expect(spawn).toHaveBeenCalledTimes(1)
})
