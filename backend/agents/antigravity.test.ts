import { expect, test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { save } from '../store'
import { agySettingsIn, agySweep, parseModels, parseUsage, runAntigravity, writeRules } from './antigravity'
import type { Live, RunOptions } from './claude'
import type { AgentEvent } from '../../shared/types'

let stored: Record<string, unknown> = {}
vi.mock('./agyCommand', () => ({ agyBin: () => 'agy' }))
vi.mock('../../sidecar/host', () => ({}))
vi.mock('../store', () => ({ load: (name: string, fallback: unknown) => stored[name] ?? fallback, save: vi.fn(), replaceFile: vi.fn() }))
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))
vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), readFileSync: vi.fn(), writeFileSync: vi.fn() }))

const MODES = { availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] }

/** A fake `agy acp`: answers each request with `reply(request)`, unless that returns undefined (answered later by the test). */
function server(reply: (request: any) => unknown = (m) => (m.method === 'session/new' ? { sessionId: 'ses', modes: MODES } : m.method === 'session/prompt' ? undefined : {})) {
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
      if (msg.id != null && r !== undefined) queueMicrotask(() => out(r instanceof Error ? { id: msg.id, error: { message: r.message } } : { id: msg.id, result: r }))
    }
  })
  vi.mocked(spawn).mockReturnValue(child as any)
  const update = (u: object) => out({ method: 'session/update', params: { sessionId: 'ses', update: u } })
  const prompt = (n = 0) => got.filter((m) => m.method === 'session/prompt')[n]
  return { child, got, out, update, prompt }
}
const argsOf = () => vi.mocked(spawn).mock.calls.at(-1)![1] as string[]
const permission = (id: number, toolCall: object) => ({ id, method: 'session/request_permission', params: { sessionId: 'ses', toolCall, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } })

const options = (o: Partial<RunOptions>): RunOptions => ({
  account: { id: 'antigravity-default', provider: 'antigravity', label: 'default' }, model: 'gemini-3.8-flash', effort: 'high', mode: 'default', cwd: '/repo', prompt: 'run it',
  signal: new AbortController().signal, emit() {}, onSession() {}, onRateLimit() {},
  askPermission: async () => 'allow', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }), ...o,
})

test('an Antigravity turn over ACP: instructions as its system prompt, settings, a tool asked live, text, context and tokens', async () => {
  stored = {}
  const events: AgentEvent[] = []
  const asked: string[][] = []
  let session = ''
  const s = server()
  const done = runAntigravity(options({ instructions: 'Be brief.', dirs: ['/other'], images: [], emit: (e) => events.push(e), onSession: (id) => (session = id), askPermission: async (tool, summary) => (asked.push([tool, summary]), 'allow') }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  expect(argsOf()).toEqual(['acp', '--add-dir', '/other'])
  expect(s.got.find((m) => m.method === 'session/new').params).toEqual({ cwd: '/repo', mcpServers: [], _meta: { antigravity: { systemPrompt: { append: 'Be brief.' } } } })
  expect(s.got.filter((m) => m.method === 'session/set_config_option').map((m) => [m.params.configId, m.params.value])).toEqual([['model', 'gemini-3.8-flash'], ['thought_level', 'high'], ['mode', 'default']])
  expect(s.prompt().params.prompt).toEqual([{ type: 'text', text: 'run it' }])
  expect(session).toBe('ses')

  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Writing it.' } })
  s.update({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'write_file', kind: 'edit', status: 'in_progress', rawInput: { Path: '/repo/a.txt', Content: 'hi\nthere' } })
  s.out(permission(0, { toolCallId: 't1', name: 'write_file', kind: 'edit', rawInput: { Path: '/repo/a.txt', Content: 'hi\nthere' } }))
  await vi.waitFor(() => expect(s.got).toContainEqual({ jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'allow' } } }))
  expect(asked).toEqual([['Edit', '/repo/a.txt']])
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', kind: 'edit', status: 'completed', rawInput: { Path: '/repo/a.txt' }, rawOutput: {} })
  s.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', name: 'run_command', kind: 'execute', status: 'completed', rawInput: { CommandLine: 'ls' }, rawOutput: { output: 'Created At: 2026-11-12T10:39:36-03:00\nCompleted At: 2026-11-12T10:39:36-03:00\nCommand exited with code 0.\n\nCommand output:\na.txt\r\n' } })
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
  s.out({ id: s.prompt().id, result: { stopReason: 'end_turn', usage: { inputTokens: 250_000, outputTokens: 40 } } })
  await done

  expect(events).toEqual([
    { t: 'text', text: 'Writing it.' },
    { t: 'tool_start', id: 't1', name: 'Edit', summary: '/repo/a.txt', input: { file_path: '/repo/a.txt', content: 'hi\nthere' } },
    { t: 'tool_result', id: 't1', ok: true, summary: 'completed' },
    { t: 'tool_start', id: 'c1', name: 'Bash', summary: 'ls' },
    { t: 'tool_result', id: 'c1', ok: true, summary: 'a.txt' }, // not agy's timings
    { t: 'text', text: 'Done.' },
    { t: 'turn_end', ctx: 25, tokens: 40 },
  ])
})

test('"don\'t ask again" is kept for the chat\'s session, since agy offers allow-once only; a denial is sent as reject', async () => {
  stored = {}
  const asked: string[] = []
  let answer: 'always' | 'deny' = 'always'
  const s = server()
  const done = runAntigravity(options({ askPermission: async (tool, summary) => (asked.push(summary), answer) }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  s.out(permission(0, { toolCallId: 'c1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls' } }))
  await vi.waitFor(() => expect(s.got).toContainEqual({ jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'allow' } } }))
  s.out(permission(1, { toolCallId: 'c2', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'pwd' } }))
  await vi.waitFor(() => expect(s.got).toContainEqual({ jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'selected', optionId: 'allow' } } }))
  expect(asked).toEqual(['ls']) // pwd went through without asking
  answer = 'deny'
  s.out(permission(2, { toolCallId: 'e1', name: 'write_file', kind: 'edit', rawInput: { Path: '/repo/x' } }))
  await vi.waitFor(() => expect(s.got).toContainEqual({ jsonrpc: '2.0', id: 2, result: { outcome: { outcome: 'selected', optionId: 'deny' } } }))
  s.out({ id: s.prompt().id, result: { stopReason: 'end_turn' } })
  await done
})

test('review: edits are refused without asking, commands go to askPermission, and it is told it is read-only', async () => {
  stored = {}
  vi.mocked(readFileSync).mockImplementation(() => { throw Object.assign(new Error('none'), { code: 'ENOENT' }) })
  const asked: string[] = []
  const s = server((m) => (m.method === 'session/new' ? { sessionId: 'rev', modes: MODES } : m.method === 'session/prompt' ? undefined : {})) // not the session allowed Bash above
  const done = runAntigravity(options({ mode: 'review', askPermission: async (_t, summary) => (asked.push(summary), 'deny') }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  expect(s.got.find((m) => m.method === 'session/new').params._meta.antigravity.systemPrompt.append).toMatch(/^This run is read-only/)
  expect(s.got.find((m) => m.params?.configId === 'mode').params.value).toBe('default')
  s.out(permission(0, { toolCallId: 'e1', name: 'write_file', kind: 'edit', rawInput: { Path: '/repo/x' } }))
  await vi.waitFor(() => expect(s.got).toContainEqual({ jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'deny' } } }))
  s.out(permission(1, { toolCallId: 'c1', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git diff' } }))
  await vi.waitFor(() => expect(s.got).toContainEqual({ jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'selected', optionId: 'deny' } } }))
  expect(asked).toEqual(['git diff'])
  s.out({ id: s.prompt().id, result: { stopReason: 'end_turn' } })
  await done
})

test("review is refused when agy's settings let it write without asking", async () => {
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ permissions: { allow: ['command(ls -la)', 'read_file(/etc/*)', 'write_file(/repo/notes.md)', 'write_file(/repo/src/*)', 'command(npm run *)'] } }))
  expect(writeRules()).toEqual(['write_file(/repo/src/*)', 'command(npm run *)'])
  const events: AgentEvent[] = []
  vi.mocked(spawn).mockClear()
  await runAntigravity(options({ mode: 'review', emit: (e) => events.push(e) }))
  expect(spawn).not.toHaveBeenCalled()
  expect(events[0]).toMatchObject({ t: 'error', text: expect.stringContaining('write_file(/repo/src/*), command(npm run *)') })
})

test('an orchestrator gets its crew tools as an MCP server; bypass skips permissions; a level in the model id is its effort', async () => {
  stored = {}
  const s = server((m) => (m.method === 'session/new' ? { sessionId: 'ses', modes: MODES } : m.method === 'session/prompt' ? undefined : m.params?.value === 'gpt-oss-120b' ? new Error('unknown model') : {}))
  const done = runAntigravity(options({ mode: 'bypassPermissions', model: 'gpt-oss-120b', effort: 'medium', mcp: { command: 'node', args: ['crew.js'], env: { K: 'v' } } }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  expect(argsOf()).toEqual(['acp', '--dangerously-skip-permissions'])
  expect(s.got.find((m) => m.method === 'session/new').params.mcpServers).toEqual([{ name: 'crew', command: 'node', args: ['crew.js'], env: [{ name: 'K', value: 'v' }] }])
  expect(s.got.filter((m) => m.params?.configId === 'model').map((m) => m.params.value)).toEqual(['gpt-oss-120b', 'gpt-oss-120b-medium'])
  s.out({ id: s.prompt().id, result: { stopReason: 'end_turn' } })
  await done
})

test('auto on an account without it runs in the default mode, says so once, and remembers it', async () => {
  stored = {}
  vi.mocked(save).mockClear()
  const events: AgentEvent[] = []
  const s = server((m) => (m.method === 'session/new' ? { sessionId: 'ses', modes: { availableModes: [{ id: 'default' }, { id: 'plan' }] } } : m.method === 'session/prompt' ? undefined : {}))
  const done = runAntigravity(options({ mode: 'auto', emit: (e) => events.push(e) }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  expect(s.got.find((m) => m.params?.configId === 'mode').params.value).toBe('default')
  expect(save).toHaveBeenCalledWith('agy-noauto.json', true)
  expect(events).toContainEqual({ t: 'notice', text: 'This Antigravity account has no auto mode, so it runs in the default mode.' })
  s.out({ id: s.prompt().id, result: { stopReason: 'end_turn' } })
  await done
})

test('a message sent mid-turn is another prompt, and the turn ends after both', async () => {
  stored = {}
  let live: Live | undefined
  const events: AgentEvent[] = []
  const s = server()
  const done = runAntigravity(options({ onLive: (l) => (live = l), emit: (e) => events.push(e) }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  expect(await live!.steer('also this', [])).toBe(true)
  await vi.waitFor(() => expect(s.prompt(1)?.params.prompt).toEqual([{ type: 'text', text: 'also this' }]))
  s.out({ id: s.prompt().id, result: { stopReason: 'end_turn' } })
  await new Promise((r) => setTimeout(r, 5))
  expect(events.some((e) => e.t === 'turn_end')).toBe(false)
  s.out({ id: s.prompt(1).id, result: { stopReason: 'end_turn' } })
  await done
  expect(events.at(-1)).toMatchObject({ t: 'turn_end' })
})

test('plan mode: the plan file agy wrote in its brain goes to askPlan, and feedback is the next prompt', async () => {
  stored = {}
  const plan = `${process.env.HOME}/.gemini/antigravity-cli/brain/ses/plan.md`
  vi.mocked(readFileSync).mockImplementation((f) => (String(f) === plan ? '# The plan' : ''))
  const plans: string[] = []
  const s = server()
  const done = runAntigravity(options({ mode: 'plan', askPlan: async (p) => (plans.push(p), plans.length === 1 ? { feedback: 'smaller' } : { mode: 'auto' }) }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  expect(s.got.find((m) => m.params?.configId === 'mode').params.value).toBe('plan')
  s.update({ sessionUpdate: 'tool_call', toolCallId: 'p1', name: 'write_file', kind: 'edit', status: 'in_progress', rawInput: { Path: plan, Content: '# The plan' } })
  s.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'See the plan.' } })
  s.out({ id: s.prompt().id, result: { stopReason: 'end_turn' } })
  await vi.waitFor(() => expect(s.prompt(1)?.params.prompt).toEqual([{ type: 'text', text: 'smaller' }]))
  s.out({ id: s.prompt(1).id, result: { stopReason: 'end_turn' } })
  await done
  expect(plans).toEqual(['# The plan', '# The plan'])
})

test('a conversation agy lost starts a new one and says so; stopping cancels the session', async () => {
  stored = {}
  const events: AgentEvent[] = []
  const ctrl = new AbortController()
  const ids: string[] = []
  const s = server((m) => (m.method === 'session/resume' ? new Error('not found') : m.method === 'session/new' ? { sessionId: 'new', modes: MODES } : m.method === 'session/prompt' ? undefined : {}))
  const done = runAntigravity(options({ resume: 'old', signal: ctrl.signal, emit: (e) => events.push(e), onSession: (id) => ids.push(id) }))
  await vi.waitFor(() => expect(s.prompt()).toBeTruthy())
  expect(ids).toEqual(['new'])
  expect(events).toContainEqual({ t: 'notice', text: 'Antigravity lost the earlier conversation and started a new one.' })
  ctrl.abort()
  await vi.waitFor(() => expect(s.got).toContainEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'new' } }))
  s.out({ id: s.prompt().id, result: { stopReason: 'cancelled' } })
  await done
  expect(events.some((e) => e.t === 'error' || e.t === 'turn_end')).toBe(false)
})

test('at start, one-time allow rules the old runner left in agy\'s settings.json are dropped, and nothing else', () => {
  stored = { 'agy-rules.json': ['command(ls)'] }
  vi.mocked(save).mockClear()
  vi.mocked(writeFileSync).mockClear()
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ permissions: { allow: ['command(ls)', 'command(git status)'] }, trustedWorkspaces: ['/repo'] }))
  agySweep()
  expect(JSON.parse(String(vi.mocked(writeFileSync).mock.calls[0][1]))).toEqual({ permissions: { allow: ['command(git status)'] }, trustedWorkspaces: ['/repo'] })
  expect(save).toHaveBeenCalledWith('agy-rules.json', [])
})

test('`agy models` groups each model\'s levels into its efforts', () => {
  const out = 'gemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n'
  expect(parseModels('Fetching available models...\n' + out)).toEqual([
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', description: 'Gemini 3.8 Flash, 1M context.', efforts: ['low', 'high'], contextWindow: 1_000_000 },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', description: 'Claude Opus 5.5, 1M context.', efforts: ['low'], contextWindow: 1_000_000 },
    { id: 'gpt-oss-120b', label: 'GPT-OSS 120B', description: 'GPT-OSS 120B, 200k context.', efforts: ['medium'], contextWindow: 200_000 },
  ])
})

test('`agy usage --json` maps remaining_fraction to utilization, orders 5h before weekly, and drops epoch-0 resets', () => {
  const raw = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: '2026-12-14T15:46:54Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-07T20:46:54Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 0, reset_time: '2026-12-07T21:00:00Z' },
            ],
          },
        ],
      },
    },
  })
  const rows = parseUsage(raw, 'agy')
  expect(rows.map((r) => [r.kind, Math.round(r.utilization! * 100), r.resetsAt, r.status])).toEqual([
    ['gemini-5h', 10, Date.parse('2026-12-07T20:46:54Z') / 1000, 'allowed'],
    ['gemini-weekly', 4, Date.parse('2026-12-14T15:46:54Z') / 1000, 'allowed'],
    ['3p-5h', 100, Date.parse('2026-12-07T21:00:00Z') / 1000, 'rejected'],
    ['3p-weekly', 0, undefined, 'allowed'],
  ])
})

test('in someone else’s code, Antigravity refuses a folder with hooks or MCP servers of its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-agy-'))
  mkdirSync(join(dir, '.agents', 'skills', 'x'), { recursive: true })
  expect(agySettingsIn(dir)).toEqual([]) // skills are text
  expect(agySettingsIn(join(dir, 'gone'))).toEqual([])
  mkdirSync(join(dir, '.agents', 'mcp_config.json')) // a folder: writing files is mocked here
  symlinkSync('/tmp', join(dir, '_agent'))
  expect(agySettingsIn(dir).sort()).toEqual(['.agents/mcp_config.json', '_agent'])
  vi.mocked(spawn).mockClear()
  const events: AgentEvent[] = []
  await runAntigravity(options({ cwd: dir, untrusted: true, emit: (e) => events.push(e) }))
  expect(events).toEqual([{ t: 'error', text: expect.stringContaining('.agents/mcp_config.json') }])
  expect(spawn).not.toHaveBeenCalled()
})
