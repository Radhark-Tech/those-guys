import { describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => null }, Notification: { isSupported: () => false } }))
const store = vi.hoisted(() => ({ save: vi.fn(), appendLine: vi.fn() }))
vi.mock('./store', () => ({ load: (_n: string, f: unknown) => f, save: store.save, appendLine: store.appendLine, readLines: () => [] }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => ({ id, provider: 'claude', label: 'a' }) }))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
const runClaude = vi.hoisted(() => vi.fn(async (o: any) => o.emit({ t: 'turn_end' })))
vi.mock('./agents/claude', () => ({ runClaude }))
vi.mock('./agents/codex', () => ({ runCodex: vi.fn() }))
import { answerPermission, attach, createChat, interrupt, sendMessage, setProjectResolver, workingCount } from './chats'

describe('chat setup failure', () => {
  it('reports the error, never stays busy, and accepts a retry', async () => {
    const wc = { isDestroyed: () => false, send: vi.fn() }
    attach(wc as any)
    const chat = createChat('gone', { accountId: 'a1', model: 'm', effort: 'high' })
    setProjectResolver(() => { throw new Error('Unknown project') })
    await sendMessage(chat.id, 'hi')
    expect(workingCount()).toBe(0)
    expect(wc.send).toHaveBeenCalledWith('tg:event', 'chat:error', { chatId: chat.id, text: 'Unknown project' })

    setProjectResolver(() => '/p')
    await sendMessage(chat.id, 'hi again')
    expect(runClaude).toHaveBeenCalledTimes(1)
    expect(workingCount()).toBe(0)
  })
})

describe('chat finalization failures', () => {
  const setup = () => {
    const wc = { isDestroyed: () => false, send: vi.fn() }
    attach(wc as any)
    setProjectResolver(() => '/p')
    store.save.mockReset()
    store.appendLine.mockReset()
    return { wc, chat: createChat('p', { accountId: 'a1', model: 'm', effort: 'high' }) }
  }
  const lastBusy = (wc: { send: ReturnType<typeof vi.fn> }) => wc.send.mock.calls.filter((c) => c[1] === 'chat:busy').at(-1)?.[2].busy

  it('clears busy when logging the interruption fails', async () => {
    const { wc, chat } = setup()
    runClaude.mockImplementationOnce((o: any) => new Promise((r) => o.signal.addEventListener('abort', r)))
    store.appendLine.mockImplementation((_f: string, e: any) => { if (e.text === 'Interrupted.') throw new Error('disk full') })
    const p = sendMessage(chat.id, 'hi')
    await vi.waitFor(() => expect(workingCount()).toBe(1))
    interrupt(chat.id)
    await expect(p).rejects.toThrow('disk full')
    expect(workingCount()).toBe(0)
    expect(lastBusy(wc)).toBe(false)
  })

  it('clears busy when saving completion metadata fails', async () => {
    const { wc, chat } = setup()
    runClaude.mockImplementationOnce(async (o: any) => {
      o.onSession('sid')
      store.save.mockImplementation(() => { throw new Error('disk full') })
      o.emit({ t: 'turn_end' })
    })
    await expect(sendMessage(chat.id, 'hi')).rejects.toThrow('disk full')
    expect(lastBusy(wc)).toBe(false)
  })

  it('still answers a permission when logging the answer fails', async () => {
    const { wc, chat } = setup()
    let got: unknown
    runClaude.mockImplementationOnce(async (o: any) => { got = await o.askPermission('Bash', 'ls') })
    store.appendLine.mockImplementation((_f: string, e: any) => { if (e.t === 'permission_done') throw new Error('disk full') })
    const p = sendMessage(chat.id, 'hi')
    const ask = await vi.waitFor(() => wc.send.mock.calls.find((c) => c[1] === 'chat:entry' && c[2].entry.t === 'permission')![2].entry)
    expect(() => answerPermission(ask.reqId, 'allow')).toThrow('disk full')
    await p
    expect(got).toBe('allow')
    expect(lastBusy(wc)).toBe(false)
  })
})
