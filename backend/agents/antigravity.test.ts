import { expect, test, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readFileSync, writeFileSync } from 'node:fs'
import { save } from '../store'
import { firstPrompt, parseModels, runAntigravity } from './antigravity'
import type { Live, RunOptions } from './claude'
import type { AgentEvent, BlockedAction } from '../../shared/types'

vi.mock('./agyCommand', () => ({ agyBin: () => 'agy' }))
vi.mock('../../sidecar/host', () => ({}))
vi.mock('../store', () => ({ load: (_: string, fallback: unknown) => fallback, save: vi.fn(), replaceFile: vi.fn() }))
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }))
vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), readFileSync: vi.fn(), writeFileSync: vi.fn() }))

/** A fake `agy` per spawn: `got` collects the user lines it read, `out` writes an event. */
function agy() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, kill: vi.fn() })
  const got: string[] = []
  child.kill.mockImplementation(() => {
    if (child.exitCode != null) return true
    child.exitCode = 0
    child.stdout.end()
    setTimeout(() => child.emit('close', 0), 5)
    return true
  })
  child.stdin.on('finish', () => child.kill())
  child.stdin.on('data', (d) => d.toString().split('\n').filter(Boolean).forEach((l: string) => got.push(JSON.parse(l).message.content)))
  vi.mocked(spawn).mockReturnValueOnce(child as any)
  const out = (event: string, body: object) => child.stdout.write(JSON.stringify({ event, [event]: body, ...(event === 'init' && body) }) + '\n')
  const step = (s: object) => out('step_update', s)
  return { child, got, out, step }
}
const argsOf = (n: number) => vi.mocked(spawn).mock.calls[n][1] as string[]

const options = (o: Partial<RunOptions>): RunOptions => ({
  account: { id: 'antigravity-default', provider: 'antigravity', label: 'default' }, model: 'gemini-3.8-flash', effort: 'high', mode: 'default', cwd: '/repo', prompt: 'run it',
  signal: new AbortController().signal, emit() {}, onSession() {}, onRateLimit() {},
  askPermission: async () => 'allow', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }), ...o,
})

test('an Antigravity turn: text, a tool and its result, context used, and the conversation kept', async () => {
  vi.mocked(spawn).mockReset()
  const events: AgentEvent[] = []
  let session = ''
  const a = agy()
  const done = runAntigravity(options({ instructions: 'Be brief.', images: ['/data/images/a b.png'], dirs: ['/other'], emit: (e) => events.push(e), onSession: (id) => (session = id) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  expect(a.got[0]).toBe(`${firstPrompt({ prompt: 'run it', instructions: 'Be brief.' })} @/data/images/a b.png`)
  expect(a.got[0]).toMatch(/^<app_context>\n.*\n\nBe brief.\n<\/app_context>\n\nrun it /)
  expect(argsOf(0)).toEqual(['--model', 'gemini-3.8-flash', '--effort', 'high', '--add-dir', '/other', '--add-dir', '/data/images', '--output-format', 'stream-json', '--input-format', 'stream-json'])

  a.out('init', { conversation_id: 'c1' })
  a.step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Let me ' })
  a.step({ step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'look.', usage: { input_tokens: 10_000 } })
  a.step({ step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' } } })
  a.step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' }, output: 'a.txt\r\nb.txt' } })
  a.step({ step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Done.', usage: { input_tokens: 250_000 } })
  a.out('result', { status: 'SUCCESS', response: 'Let me look.Done.' })
  await done

  expect(session).toBe('c1')
  expect(events).toEqual([
    { t: 'text', text: 'Let me look.' },
    { t: 'tool_start', id: '2', name: 'Bash', summary: 'ls' },
    { t: 'tool_result', id: '2', ok: true, summary: 'a.txt' },
    { t: 'text', text: 'Done.' },
    { t: 'turn_end', ctx: 25 },
  ])
})

test('a slash command keeps its place in front of the instructions', async () => {
  vi.mocked(spawn).mockReset()
  const a = agy()
  runAntigravity(options({ instructions: 'Be brief.', prompt: '/grill-me now' }))
  await vi.waitFor(() => expect(a.got[0]).toMatch(/^\/grill-me now\n\n<app_context>[\s\S]*Be brief.\n<\/app_context>$/))
  a.child.kill()
})

test('a message sent mid-turn is queued, and the turn ends after its own result', async () => {
  vi.mocked(spawn).mockReset()
  const events: AgentEvent[] = []
  let live!: Live
  const a = agy()
  const done = runAntigravity(options({ resume: 'c1', instructions: 'Be brief.', emit: (e) => events.push(e), onLive: (l) => (live = l) }))
  await vi.waitFor(() => expect(a.got).toEqual(['run it'])) // no instructions on resume
  expect(argsOf(0)).toContain('--conversation')
  a.out('init', { conversation_id: 'c1' })
  expect(await live.steer('also this', [])).toBe(true)
  await vi.waitFor(() => expect(a.got).toEqual(['run it', 'also this']))
  a.out('result', { status: 'SUCCESS' })
  await new Promise((r) => setTimeout(r, 10))
  expect(events).toEqual([]) // still waiting on the steer
  a.step({ step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: 'Both done.' })
  a.out('result', { status: 'SUCCESS' })
  await done
  expect(events).toEqual([{ t: 'text', text: 'Both done.' }, { t: 'turn_end', ctx: undefined }])
  expect(await live.steer('too late', [])).toBe(false)
})

test('a denied command is put to the user after the turn; approved once, it reruns with that exact rule, dropped afterwards', async () => {
  vi.mocked(spawn).mockReset()
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ trustedWorkspaces: ['/repo'] }))
  vi.mocked(writeFileSync).mockClear()
  const asked: BlockedAction[][] = []
  const events: AgentEvent[] = []
  const a = agy()
  const done = runAntigravity(options({ emit: (e) => events.push(e), askBlocked: async (items) => (asked.push(items), { allow: [items[0].rule], always: false }) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  a.out('init', { conversation_id: 'c1' })
  a.step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls -la' } } })
  const b = agy()
  a.out('result', { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command', display_name: 'RunCommand' }] })
  await vi.waitFor(() => expect(b.got).toHaveLength(1))
  expect(asked).toEqual([[{ tool: 'Bash', target: 'ls -la', action: 'command', rule: 'command(ls -la)' }]])
  expect(events).toContainEqual({ t: 'tool_result', id: '2', ok: false, summary: 'needs your OK, listed below', blocked: true })
  expect(JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string)).toEqual({ trustedWorkspaces: ['/repo'], permissions: { allow: ['command(ls -la)'] } })
  expect(argsOf(1)).toContain('c1')
  expect(argsOf(1)).not.toContain('--dangerously-skip-permissions')
  expect(b.got[0]).toBe('The user approved ls -la. Do it now.')

  vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ permissions: { allow: ['command(ls -la)'] } }))
  b.out('init', { conversation_id: 'c1' })
  b.out('result', { status: 'SUCCESS' })
  await done
  await vi.waitFor(() => expect(JSON.parse(vi.mocked(writeFileSync).mock.lastCall![1] as string)).toEqual({})) // no empty permissions left in the user's settings
})

test('two denied commands in a turn are listed one each', async () => {
  vi.mocked(spawn).mockReset()
  vi.mocked(readFileSync).mockReturnValue('{}')
  const asked: BlockedAction[][] = []
  const a = agy()
  const done = runAntigravity(options({ askBlocked: async (items) => (asked.push(items), null) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  a.step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' }, output: 'a.txt' } })
  a.step({ step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm i' } } })
  a.step({ step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' }, error: { message: 'permission check failed' } } })
  a.out('result', { status: 'SUCCESS', denied_actions: [{ action: 'command' }, { action: 'command' }] })
  await done
  expect(asked[0].map((d) => d.target)).toEqual(['npm test', 'npm i'])
})

test("agy's own rule from a denied step's error, kept when always; a denial with no rule approves everything, and the rerun keeps the mode", async () => {
  vi.mocked(spawn).mockReset()
  vi.mocked(readFileSync).mockReturnValue('{}')
  vi.mocked(writeFileSync).mockClear()
  const asked: BlockedAction[][] = []
  const events: AgentEvent[] = []
  const a = agy()
  const done = runAntigravity(options({ mode: 'plan', emit: (e) => events.push(e), askBlocked: async (items) => (asked.push(items), { allow: items.map((d) => d.rule || d.action), always: true }) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  a.step({ step_index: 2, state: 'ERROR', step_type: 'tool', tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: '/tmp/x' }, error: { message: 'permission check failed for read_file "/private/tmp/x": user denied permission for read_file(/private/tmp/x)\nDo not attempt…' } } })
  a.step({ step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'notebook_edit', tool_info: { parameters: {} } })
  const b = agy()
  a.out('result', { status: 'SUCCESS', denied_actions: [{ action: 'read_file', display_name: 'ViewFile' }, { action: 'edit_notebook', display_name: 'EditNotebook' }] })
  await vi.waitFor(() => expect(b.got).toHaveLength(1))
  expect(asked).toEqual([[{ tool: 'Read', target: '/tmp/x', action: 'read_file', rule: 'read_file(/private/tmp/x)' }, { tool: 'EditNotebook', target: '', action: 'edit_notebook', rule: '' }]])
  expect(JSON.parse(vi.mocked(writeFileSync).mock.calls[0][1] as string)).toEqual({ permissions: { allow: ['read_file(/private/tmp/x)'] } })
  expect(argsOf(1)).toEqual(expect.arrayContaining(['--dangerously-skip-permissions', '--mode', 'plan']))
  expect(events).toContainEqual({ t: 'tool_result', id: '2', ok: false, summary: 'needs your OK, listed below', blocked: true })

  b.out('result', { status: 'SUCCESS' })
  await done
  await new Promise((r) => setTimeout(r, 20))
  expect(writeFileSync).toHaveBeenCalledTimes(1) // 'always' keeps it
})

test('a denial the user dismisses ends the turn with no rerun; "instead" sends that as the next prompt', async () => {
  vi.mocked(spawn).mockReset()
  const events: AgentEvent[] = []
  const a = agy()
  const done = runAntigravity(options({ emit: (e) => events.push(e), askBlocked: async () => null }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  a.out('result', { status: 'SUCCESS', denied_actions: [{ action: 'command' }] })
  await done
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(events.at(-1)).toEqual({ t: 'turn_end', ctx: undefined })

  vi.mocked(spawn).mockReset()
  const c = agy()
  const again = runAntigravity(options({ askBlocked: async () => ({ instead: 'use the cache' }) }))
  await vi.waitFor(() => expect(c.got).toHaveLength(1))
  const d = agy()
  c.out('result', { status: 'SUCCESS', denied_actions: [{ action: 'command' }] })
  await vi.waitFor(() => expect(d.got).toEqual(['use the cache']))
  expect(argsOf(1)).not.toContain('--dangerously-skip-permissions')
  d.out('result', { status: 'SUCCESS' })
  await again
})

test('plan mode: the plan file agy wrote goes to askPlan, and feedback is the next line', async () => {
  vi.mocked(spawn).mockReset()
  vi.mocked(readFileSync).mockReturnValue('# The plan')
  const plans: string[] = []
  const a = agy()
  const done = runAntigravity(options({ mode: 'plan', askPlan: async (p) => (plans.push(p), plans.length === 1 ? { feedback: 'smaller' } : { mode: 'default' }) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  expect(argsOf(0)).toContain('plan')
  const file = `${require('node:os').homedir()}/.gemini/antigravity-cli/brain/c1/plan.md`
  a.step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'write_to_file', tool_info: { parameters: { TargetFile: file } } })
  a.out('result', { status: 'SUCCESS', response: 'Please review the plan.' })
  await vi.waitFor(() => expect(a.got).toEqual(['run it', 'smaller']))
  a.out('result', { status: 'SUCCESS' })
  await done
  expect(plans).toEqual(['# The plan', '# The plan'])
})

test('a lost conversation, an error result, an early exit, and an orchestrator', async () => {
  vi.mocked(spawn).mockReset()
  const events: AgentEvent[] = []
  const emit = (e: AgentEvent) => events.push(e)
  let a = agy()
  let done = runAntigravity(options({ resume: 'gone', emit, onSession: (id) => events.push({ t: 'text', text: `session ${id}` }) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  a.out('init', { conversation_id: 'new' })
  a.out('result', { status: 'ERROR', error: 'invalid model selection' })
  await done
  expect(events).toEqual([
    { t: 'notice', text: 'Antigravity lost the earlier conversation and started a new one.' },
    { t: 'text', text: 'session new' },
    { t: 'error', text: 'Antigravity: invalid model selection' },
  ])

  events.length = 0
  a = agy()
  done = runAntigravity(options({ emit }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  a.child.stderr.write('boom\n')
  a.child.exitCode = 1
  a.child.emit('close', 1)
  await done
  expect(events).toEqual([{ t: 'error', text: 'agy exited before the turn finished. boom' }])

  events.length = 0
  await runAntigravity(options({ emit, mcp: { command: 'crew', args: [] } }))
  expect(events).toEqual([{ t: 'error', text: "Antigravity can't run a team's crew tools. Pick another agent for the orchestrator." }])
})

test('`agy models` groups each model\'s levels into its efforts', () => {
  const out = 'gemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n'
  expect(parseModels('Fetching available models...\n' + out)).toEqual([
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', description: 'Gemini 3.8 Flash, 1M context.', efforts: ['low', 'high'], contextWindow: 1_000_000 },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', description: 'Claude Opus 5.5, 1M context.', efforts: ['low'], contextWindow: 1_000_000 },
    { id: 'gpt-oss-120b', label: 'GPT-OSS 120B', description: 'GPT-OSS 120B, 200k context.', efforts: ['medium'], contextWindow: 200_000 },
  ])
})

test('repro #4: a review run is refused, since agy has no way to stop edits', async () => {
  vi.mocked(spawn).mockReset()
  const events: AgentEvent[] = []
  await runAntigravity(options({ mode: 'review', emit: (e) => events.push(e) }))
  expect(spawn).not.toHaveBeenCalled()
  expect(events).toEqual([{ t: 'error', text: "Antigravity can't do read-only work: it has no way to stop edits. Pick another agent." }])
})

test('repro #5: chat B approving a rule "always" outlives chat A dropping its one-time copy of it', async () => {
  vi.mocked(spawn).mockReset()
  let settings = '{}'
  vi.mocked(readFileSync).mockImplementation(() => settings)
  vi.mocked(writeFileSync).mockImplementation((_f, data) => void (settings = String(data)))
  const deny = (x: ReturnType<typeof agy>) => {
    x.step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'npm test' } } })
    x.out('result', { status: 'SUCCESS', denied_actions: [{ action: 'command' }] })
  }
  const a1 = agy()
  const doneA = runAntigravity(options({ askBlocked: async (items) => ({ allow: [items[0].rule], always: false }) }))
  await vi.waitFor(() => expect(a1.got).toHaveLength(1))
  const b1 = agy()
  const doneB = runAntigravity(options({ askBlocked: async (items) => ({ allow: [items[0].rule], always: true }) }))
  await vi.waitFor(() => expect(b1.got).toHaveLength(1))
  const a2 = agy()
  deny(a1) // A: approved once
  await vi.waitFor(() => expect(a2.got).toHaveLength(1))
  const b2 = agy()
  deny(b1) // B: approved always, while A's one-time rule is in
  await vi.waitFor(() => expect(b2.got).toHaveLength(1))
  a2.out('result', { status: 'SUCCESS' })
  await doneA
  b2.out('result', { status: 'SUCCESS' })
  await doneB
  await new Promise((r) => setTimeout(r, 30))
  vi.mocked(readFileSync).mockReset()
  vi.mocked(writeFileSync).mockReset()
  expect(JSON.parse(settings).permissions?.allow).toEqual(['command(npm test)'])
})

test('a one-time approval of a rule already in settings.json is not noted as one-time', async () => {
  vi.mocked(spawn).mockReset()
  vi.mocked(save).mockClear()
  vi.mocked(readFileSync).mockImplementation(() => JSON.stringify({ permissions: { allow: ['command(make)'] } }))
  vi.mocked(writeFileSync).mockReset()
  const a1 = agy()
  const done = runAntigravity(options({ askBlocked: async (items) => ({ allow: [items[0].rule], always: false }) }))
  await vi.waitFor(() => expect(a1.got).toHaveLength(1))
  const a2 = agy()
  a1.step({ step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'make' } } })
  a1.out('result', { status: 'SUCCESS', denied_actions: [{ action: 'command' }] })
  await vi.waitFor(() => expect(a2.got).toHaveLength(1))
  a2.out('result', { status: 'SUCCESS' })
  await done
  await new Promise((r) => setTimeout(r, 30))
  vi.mocked(readFileSync).mockReset()
  expect(vi.mocked(save).mock.calls.filter(([, v]) => Array.isArray(v) && v.includes('command(make)'))).toEqual([])
  expect(vi.mocked(writeFileSync)).not.toHaveBeenCalled() // and the cleanup leaves the user's own rule
})

test('repro #8: an error result while a sent message is queued does not drop that message silently', async () => {
  vi.mocked(spawn).mockReset()
  const events: AgentEvent[] = []
  let live!: Live
  const a = agy()
  const done = runAntigravity(options({ emit: (e) => events.push(e), onLive: (l) => (live = l) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  a.out('init', { conversation_id: 'c1' })
  expect(await live.steer('also this', [])).toBe(true) // the composer shows it as sent
  a.out('result', { status: 'ERROR', error: 'quota exceeded' }) // the first line's turn failed; agy would answer 'also this' next
  await done
  // either agy is left to answer it, or the user is told it went unanswered
  const told = events.some((e) => e.t === 'notice')
  expect({ stdinClosed: a.child.stdin.writableEnded, told }).not.toEqual({ stdinClosed: true, told: false })
})

test('repro #9: "instead" starts the next agy only after the last one has exited, like an approval does', async () => {
  vi.mocked(spawn).mockReset()
  const a = agy()
  a.child.stdin.removeAllListeners('finish') // this agy takes its time to exit after stdin closes
  const done = runAntigravity(options({ askBlocked: async () => ({ instead: 'use the cache' }) }))
  await vi.waitFor(() => expect(a.got).toHaveLength(1))
  const b = agy()
  a.out('result', { status: 'SUCCESS', denied_actions: [{ action: 'command' }] })
  await new Promise((r) => setTimeout(r, 30))
  expect(a.child.exitCode).toBeNull() // still running
  expect(spawn).toHaveBeenCalledTimes(1)
  a.child.kill()
  await vi.waitFor(() => expect(b.got).toEqual(['use the cache']))
  b.out('result', { status: 'SUCCESS' })
  await done
})
