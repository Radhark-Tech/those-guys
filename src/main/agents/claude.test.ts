import { expect, test, vi } from 'vitest'
import { query } from '@anthropic-ai/claude-agent-sdk'
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
import { inbox, runClaude } from './claude'

const msg = (content: string) => ({ type: 'user' as const, message: { role: 'user' as const, content }, parent_tool_use_id: null, session_id: '' })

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
  expect(box.closed).toBe(true)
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
  await runClaude({
    account: { id: 'a', provider: 'claude' } as any, model: 'm', effort: 'low', mode: 'default', cwd: '/', prompt: 'hi',
    signal: new AbortController().signal, emit: (e) => e.t === 'turn_end' && ends.push(e),
    onSession() {}, onRateLimit() {}, askPermission: async () => 'deny', askQuestions: async () => null, askPlan: async () => ({ feedback: '' }),
  })
  expect(closedAt).toEqual(['second idle'])
  expect(ends).toHaveLength(2)
})
