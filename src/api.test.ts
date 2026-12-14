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

test('reasoning leaves Command arrows to the draft and respects overrides, clearing and reset', async () => {
  const { hot, setBindings, hint } = await import('./shortcuts')
  const up = { code: 'ArrowUp', key: 'ArrowUp', metaKey: true, altKey: false, ctrlKey: false, shiftKey: false }
  for (const [key, action] of [['ArrowUp', 'more'], ['ArrowDown', 'less']] as const) {
    expect(hot({ ...up, code: key, key }, action)).toBe(false)
    expect(hot({ ...up, code: key, key, altKey: true }, action)).toBe(true)
  }
  try {
    setBindings({ more: '⇧⌘U', less: '' })
    expect(hot({ ...up, altKey: true }, 'more')).toBe(false)
    expect(hot({ ...up, code: 'KeyU', key: 'U', shiftKey: true }, 'more')).toBe(true)
    expect(hint('more')).toBe('⇧⌘U')
    expect(hint('less')).toBe('')
  } finally { setBindings() }
  expect(hint('more')).toBe('⌥⌘↑')
})

test('shortcut recording checks platform conflicts and translates native menu keys', async () => {
  const { chord, conflict, accelerator } = await import('../shared/shortcuts')
  const key = chord({ code: 'KeyU', key: 'Dead', metaKey: true, altKey: true, shiftKey: false, ctrlKey: false }, false)
  expect(key).toBe('⌥⌘U')
  expect(conflict({}, 'more', '⌘1', false)).toBe('sessions')
  expect(conflict({ sessions: '' }, 'more', '⌘1', false)).toBeUndefined()
  expect(conflict({}, 'more', '⌘R', true)).toBe('prompts')
  expect(accelerator(key)).toBe('Alt+CmdOrCtrl+U')
  expect(accelerator('')).toBe('')
})
