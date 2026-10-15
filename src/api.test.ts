import { expect, test, vi } from 'vitest'

const tgCall = vi.fn(async (..._a: unknown[]) => 'ok')
vi.stubGlobal('window', { tg: { call: tgCall, platform: 'darwin' } })
const { asAgent, call } = await import('./api')

test("a ui_* tool's click can't answer another agent's prompt; everything else goes through", async () => {
  let answer!: Promise<unknown>
  expect(asAgent(() => void (answer = call('chats:permission', 'req', 'allow')))).toBe(true)
  await expect(answer).rejects.toThrow()
  expect(asAgent(() => void call('skills:list', 'claude-a'))).toBe(false)
  expect(tgCall.mock.calls.map((c) => c[0])).toEqual(['skills:list'])
  await expect(call('chats:permission', 'req', 'allow')).resolves.toBe('ok') // the user clicking it themselves
})
