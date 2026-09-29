import { expect, test, vi } from 'vitest'
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
import { inbox } from './claude'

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
