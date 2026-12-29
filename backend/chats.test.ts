import { describe, it, expect, test, vi, beforeEach, afterAll } from 'vitest'

const openExternal = vi.hoisted(() => vi.fn(async (_url: string) => {}))
vi.mock('../sidecar/host', () => ({ app: { packaged: false }, Window: { ofPage: () => null }, notify: () => {}, desktop: { open: openExternal } }))
const store = vi.hoisted(() => ({ save: vi.fn(), appendLine: vi.fn(), appendLineAsync: vi.fn(async (_f: string, _e: unknown) => {}), flushAppends: vi.fn(async () => {}) }))
vi.mock('./store', () => ({ load: (_n: string, f: unknown) => f, save: store.save, appendLine: store.appendLine, appendLineAsync: store.appendLineAsync, flushAppends: store.flushAppends, appending: () => false, readLines: vi.fn(() => []), dataDir: vi.fn(() => '/nonexistent-tg-test'), replaceFile: vi.fn() }))
const shipAndWatch = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./ship', async (orig) => ({ ...(await orig<typeof import('./ship')>()), shipAndWatch }))
vi.mock('./agents/versions', () => ({ outdated: vi.fn(), outdatedNow: vi.fn() }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => ({ id, provider: id === 'codex' ? 'codex' : 'claude', label: 'a' }) }))
const prefs = vi.hoisted(() => ({} as { codexFast?: boolean }))
vi.mock('./look', () => ({ getPrefs: () => prefs }))
const runClaude = vi.hoisted(() => vi.fn(async (o: any) => o.emit({ t: 'turn_end' })))
const claudeOnce = vi.hoisted(() => vi.fn(async () => ''))
const checkChrome = vi.hoisted(() => vi.fn(async (..._a: unknown[]): Promise<string> => 'ready'))
vi.mock('./agents/claude', () => ({ runClaude, claudeOnce, checkChrome, chromeEnabled: (_a: unknown, on?: boolean) => on ?? true }))
const execIn = vi.hoisted(() => vi.fn())
vi.mock('./platform', async (orig) => {
  const real = await orig<typeof import('./platform')>()
  execIn.mockImplementation(real.execIn)
  return { ...real, execIn }
})
const runCodex = vi.hoisted(() => vi.fn(async (o: any) => o.emit({ t: 'turn_end' })))
const expandCodexSkill = vi.hoisted(() => vi.fn(async (_a: unknown, _cwd: string, _text: string) => null as { text: string; skill: { name: string; path: string } } | null))
const codexOnce = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ''))
vi.mock('./agents/codex', () => ({ runCodex, expandCodexSkill, codexOnce }))
const modelsFor = vi.hoisted(() => vi.fn((): { id: string; efforts: string[]; supportsFast?: boolean }[] => []))
vi.mock('./agents/models', async (orig) => ({ ...(await orig<object>()), modelsFor }))
import { armSchedules, asksYou, editMessage, answerAsk, answerPermission, artifactPath, attach, attachQuick, chrome, collections, complete, createChat, organize, setCollections, setSources, endChats, forkChat, getChat, handoffChat, heldBy, imagePath, interrupt, outFiles, outPath, pauseTeam, queue, runsOf, schedule, sendMessage, setModel, setProjectResolver, setTitle, stopAll, unqueue, update, workingCount, seen, steer } from './chats'
import { events } from './events'
import { parseClaude, parseCodex, parseOpencode } from './history'
import { workflowFacts } from './eventRuns'
import { MEETING_FILES } from '../shared/types'

test('live reply text reaches both desktop windows without entering the chat log', async () => {
  const app = { destroyed: false, send: vi.fn() }
  const quick = { destroyed: false, send: vi.fn() }
  attach(app as any)
  attachQuick(quick as any)
  try {
    setProjectResolver(() => '/p')
    const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'low' })
    runClaude.mockImplementationOnce(async (o: any) => {
      o.onTextDelta('Streaming')
      o.emit({ t: 'text', text: 'Streaming finished.' })
      o.emit({ t: 'turn_end' })
    })
    await sendMessage(chat.id, 'Check')
    for (const page of [app, quick]) expect(page.send).toHaveBeenCalledWith('chat:delta', { chatId: chat.id, text: 'Streaming' })
    expect(getChat(chat.id).entries.filter((e) => e.t === 'text')).toEqual([{ t: 'text', text: 'Streaming finished.', ts: expect.any(Number) }])
  } finally { attachQuick(null) }
})

test('the Claude /chrome command still opens the reconnect page on Linux', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'linux' })
  try {
    setProjectResolver(() => '/p')
    const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'low' })
    await sendMessage(chat.id, '/chrome')
    expect(openExternal).toHaveBeenCalledWith('https://clau.de/chrome/reconnect')
    expect(getChat(chat.id).meta.chrome).toBe(true)
  } finally { Object.defineProperty(process, 'platform', platform) }
})

test('Connect turns Chrome on even when Google Chrome is missing, opening the page in the default browser', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  const url = 'https://clau.de/chrome/reconnect'
  try {
    setProjectResolver(() => '/p')
    const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'low' })
    openExternal.mockClear()
    execIn.mockRejectedValueOnce(new Error('Unable to find application named com.google.Chrome'))
    expect(await chrome(chat.id, 'connect')).toBe('unknown')
    expect(execIn).toHaveBeenCalledWith('/usr/bin/open', ['-b', 'com.google.Chrome', url], expect.anything())
    expect(openExternal).toHaveBeenCalledWith(url)
    expect(getChat(chat.id).meta.chrome).toBe(true)
    // no browser at all: still on, and the error says where to go
    update(chat.id, { chrome: false })
    execIn.mockRejectedValueOnce(new Error('Unable to find application named com.google.Chrome'))
    openExternal.mockRejectedValueOnce(new Error('no browser'))
    await expect(chrome(chat.id, 'connect')).rejects.toThrow(url)
    expect(getChat(chat.id).meta.chrome).toBe(true)
  } finally { Object.defineProperty(process, 'platform', platform) }
})

test('a Chrome status check is shared while it runs and reused for a while, unless asked afresh', async () => {
  setProjectResolver(() => '/p')
  const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'low' })
  checkChrome.mockClear()
  let answer!: (s: string) => void
  checkChrome.mockImplementationOnce(() => new Promise<string>((r) => (answer = r)))
  const first = chrome(chat.id)
  const again = chrome(chat.id, 'check') // one CLI at a time, even when asked afresh
  await vi.waitFor(() => expect(checkChrome).toHaveBeenCalledTimes(1))
  answer('reconnect')
  expect([await first, await again]).toEqual(['reconnect', 'reconnect'])
  await Promise.resolve()
  expect(await chrome(chat.id)).toBe('reconnect') // a turn ending, a focus: the recent answer
  expect(checkChrome).toHaveBeenCalledTimes(1)
  expect(await chrome(chat.id, 'check')).toBe('ready') // Check connection
  expect(checkChrome).toHaveBeenCalledTimes(2)
  expect(await chrome(chat.id, 'off')).toBe('off')
  expect(await chrome(chat.id)).toBe('off')
  expect(checkChrome).toHaveBeenCalledTimes(2)
})

test('Codex skill commands reach the agent and keep the original command in chat history', async () => {
  store.save.mockReset()
  store.appendLine.mockReset()
  const wc = { isDestroyed: () => false, send: vi.fn() }
  attach(wc as any)
  setProjectResolver(() => '/repo')
  const chat = createChat('p', { accountId: 'codex', model: 'm', effort: 'low' })
  const skill = { name: 'plan-feature', path: '/repo/.agents/skills/plan-feature/SKILL.md' }
  expandCodexSkill.mockResolvedValueOnce({ text: '$plan-feature implement a fix', skill })
  await sendMessage(chat.id, '/plan-feature implement a fix')
  expect(expandCodexSkill).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'codex' }), '/repo', '/plan-feature implement a fix')
  expect(runCodex).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: '$plan-feature implement a fix', skill }))
  expect(getChat(chat.id).entries).toContainEqual(expect.objectContaining({ t: 'user', text: '/plan-feature implement a fix' }))
  const calls = runCodex.mock.calls.length
  await sendMessage(chat.id, '/missing')
  expect(runCodex.mock.calls).toHaveLength(calls)
  expect(wc.send).toHaveBeenCalledWith('chat:error', expect.objectContaining({ text: expect.stringContaining('/help lists commands and skills') }))
  await sendMessage(chat.id, 'continue')
  expect(runCodex).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: expect.stringContaining('continue'), skill: undefined }))
})

test('new Codex chats keep the Fast preference across sessions until it is disabled', async () => {
  setProjectResolver(() => '/repo')
  modelsFor.mockReturnValue([{ id: 'm', efforts: ['low'], supportsFast: true }])
  try {
    const start = async (model: string) => {
      const chat = createChat('p', { accountId: 'codex', model, effort: 'low' })
      await sendMessage(chat.id, 'go')
      return runCodex.mock.lastCall?.[0].fast
    }
    prefs.codexFast = true
    expect(await start('m')).toBe(true)
    expect(await start('unsupported')).toBeUndefined()
    expect(await start('m')).toBe(true)
    prefs.codexFast = false
    expect(await start('m')).toBe(false)
  } finally {
    delete prefs.codexFast
    modelsFor.mockReturnValue([])
  }
})

describe('chat setup failure', () => {
  it('reports the error, never stays busy, and accepts a retry', async () => {
    const wc = { isDestroyed: () => false, send: vi.fn() }
    attach(wc as any)
    runClaude.mockClear()
    const chat = createChat('gone', { accountId: 'a1', model: 'm', effort: 'high' })
    setProjectResolver(() => { throw new Error('Unknown project') })
    await sendMessage(chat.id, 'hi')
    expect(workingCount()).toBe(0)
    expect(wc.send).toHaveBeenCalledWith('chat:error', { chatId: chat.id, text: 'Unknown project' })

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
    store.appendLineAsync.mockReset()
    store.appendLineAsync.mockResolvedValue(undefined)
    return { wc, chat: createChat('p', { accountId: 'a1', model: 'm', effort: 'high' }) }
  }
  const lastBusy = (wc: { send: ReturnType<typeof vi.fn> }) => wc.send.mock.calls.filter((c) => c[0] === 'chat:busy').at(-1)?.[1].busy

  it('clears busy when logging the interruption fails', async () => {
    const { wc, chat } = setup()
    runClaude.mockImplementationOnce((o: any) => new Promise((r) => o.signal.addEventListener('abort', r)))
    store.appendLineAsync.mockImplementation((_f: string, e: any) => e.text === 'Interrupted.' ? Promise.reject(new Error('disk full')) : Promise.resolve())
    const p = sendMessage(chat.id, 'hi')
    await vi.waitFor(() => expect(workingCount()).toBe(1))
    interrupt(chat.id)
    await p
    await vi.waitFor(() => expect(wc.send).toHaveBeenCalledWith('chat:error', expect.objectContaining({ text: expect.stringContaining('disk full') })))
    expect(workingCount()).toBe(0)
    expect(lastBusy(wc)).toBe(false)
  })

  it('clears busy when saving completion metadata fails', async () => {
    const { wc, chat } = setup()
    runClaude.mockImplementationOnce(async (o: any) => {
      o.onSession('sid')
      store.save.mockImplementationOnce(() => { throw new Error('disk full') })
      o.emit({ t: 'turn_end' })
    })
    await expect(sendMessage(chat.id, 'hi')).rejects.toThrow('disk full')
    expect(lastBusy(wc)).toBe(false)
  })

  it('still answers a permission when logging the answer fails', async () => {
    const { wc, chat } = setup()
    let got: unknown
    runClaude.mockImplementationOnce(async (o: any) => { got = await o.askPermission('Bash', 'ls') })
    store.appendLineAsync.mockImplementation((_f: string, e: any) => e.t === 'permission_done' ? Promise.reject(new Error('disk full')) : Promise.resolve())
    const p = sendMessage(chat.id, 'hi')
    const ask = await vi.waitFor(() => wc.send.mock.calls.find((c) => c[0] === 'chat:entry' && c[1].entry.t === 'permission')![1].entry)
    answerPermission(ask.reqId, 'allow')
    await vi.waitFor(() => expect(wc.send).toHaveBeenCalledWith('chat:error', expect.objectContaining({ text: expect.stringContaining('disk full') })))
    await p
    expect(got).toBe('allow')
    expect(lastBusy(wc)).toBe(false)
  })
})

it.each(['model', 'Chrome'] as const)('an idle Claude connection reuses a prompt and restarts when %s changes', async (change) => {
  store.save.mockReset()
  store.appendLine.mockReset()
  const wc = { isDestroyed: () => false, send: vi.fn() }
  attach(wc as any)
  setProjectResolver(() => '/p')
  const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' }, 'auto', { title: 'Workflow', workflowId: 'wf' })
  let live!: any
  const steer = vi.fn(async () => true)
  runClaude.mockImplementationOnce((o: any) => {
    live = o
    o.onSession('sid')
    o.onLive({ steer })
    o.emit({ t: 'turn_end' })
    o.onBusy(false)
    return new Promise<void>((resolve) => o.signal.addEventListener('abort', () => resolve()))
  })
  const connected = sendMessage(chat.id, 'hi')
  try {
    await vi.waitFor(() => expect(live).toBeDefined())
    expect(getChat(chat.id).busy).toBe(false)
    expect(workingCount()).toBe(0)
    expect(runsOf('wf')[0].status).toBe('ok')
    expect(getChat(chat.id).meta.sessions.a1.seenUpTo).toBe(getChat(chat.id).entries.length)
    expect(wc.send).toHaveBeenCalledWith('workflows:changed', null)
    const calls = runClaude.mock.calls.length
    await sendMessage(chat.id, 'follow up')
    expect(steer).toHaveBeenCalledWith('follow up', [], expect.any(Function))
    expect(runClaude.mock.calls).toHaveLength(calls)
    expect(getChat(chat.id).busy).toBe(true)
    expect(workingCount()).toBe(1)
    live.emit({ t: 'turn_end' })
    live.onBusy(false)
    expect(getChat(chat.id).busy).toBe(false)
    expect(getChat(chat.id).meta.sessions.a1.seenUpTo).toBe(getChat(chat.id).entries.length)
    if (change === 'model') setModel(chat.id, { accountId: 'a1', model: 'other', effort: 'low' })
    else expect(await chrome(chat.id, 'off')).toBe('off')
    const restart = sendMessage(chat.id, 'after changing settings')
    expect(getChat(chat.id).busy).toBe(true) // while the old connection exits, a wait must not see the last reply as this one's
    await restart
    expect(live.signal.aborted).toBe(true)
    expect(runClaude.mock.calls).toHaveLength(calls + 1)
    expect(runClaude.mock.calls.at(-1)![0]).toMatchObject(change === 'model' ? { model: 'other' } : { chrome: false })
    expect(getChat(chat.id).busy).toBe(false)
  } finally {
    interrupt(chat.id)
    await connected
  }
})

it('a prompt sent later is dropped when the chat is done', async () => {
  vi.useFakeTimers()
  try {
    setProjectResolver(() => '/p')
    const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' })
    const calls = runClaude.mock.calls.length
    schedule(chat.id, Date.now() + 60_000, 'deploy to prod')
    endChats([chat.id])
    await vi.advanceTimersByTimeAsync(61_000)
    expect(runClaude.mock.calls).toHaveLength(calls)
    expect(getChat(chat.id).meta.scheduled).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

describe('the queue', () => {
  it('knows a question to the user from an answer', () => {
    for (const yes of ['Done. Shall I open the PR?', 'Quer que eu avise o cliente?**', '“Ready?”', 'Which one?\n\n1. This\n2. That', 'Two doubts:\n- A?\n- B?', 'どちらですか？', 'Go on? \n\n'])
      expect([yes, asksYou(yes)]).toEqual([yes, true])
    for (const no of ['Done.', 'Why did it fail? The cache was stale.', '## What changed?\n- The cache\n- The tests', '**Why?**\n- Speed', '', 'See https://x.dev/?a=1'])
      expect([no, asksYou(no)]).toEqual([no, false])
  })

  it('reads why it waits off the end of the log', () => {
    const e = (...x: any[]) => heldBy(x)
    const asked = { t: 'text', text: 'Go on?' }, end = { t: 'turn_end' }
    expect(e({ t: 'text', text: 'Done.' }, end)).toBeUndefined()
    expect(e(asked, { t: 'tool_start' }, end)).toBe('ask')
    expect(e(asked, end, { t: 'user', text: '/status' }, { t: 'notice', text: 'All good' })).toBe('ask')
    expect(e(asked, end, { t: 'user', text: 'yes' }, { t: 'turn_start' }, end)).toBeUndefined()
    expect(e(asked, { t: 'notice', text: 'Interrupted.' })).toBe('stop')
    expect(e({ t: 'error', text: 'limit' }, end)).toBe('error')
    expect(e({ t: 'question', reqId: 'q' }, end)).toBe('ask')
    expect(e({ t: 'question', reqId: 'q' }, end, { t: 'question_done', reqId: 'q', answers: null })).toBe('ask')
    expect(e({ t: 'text', text: 'Done.' }, { t: 'question', reqId: 'q' }, { t: 'question_done', reqId: 'q', answers: { a: 'b' } }, end)).toBeUndefined()
  })

  const setup = () => {
    setProjectResolver(() => '/p')
    const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' })
    const said = () => getChat(chat.id).entries.flatMap((x) => (x.t === 'user' ? [x.text] : []))
    const lined = () => getChat(chat.id).meta.queue?.map((m) => m.text)
    /** The next turn says `text` once let go; '' fails it. */
    const turn = (text: string) => {
      let go!: () => void
      const gate = new Promise<void>((r) => (go = r))
      runClaude.mockImplementationOnce(async (o: any) => {
        await Promise.race([gate, new Promise((r) => o.signal.addEventListener('abort', r))])
        if (o.signal.aborted) return
        o.emit(text ? { t: 'text', text } : { t: 'error', text: 'limit' })
        o.emit({ t: 'turn_end' })
      })
      return go
    }
    return { id: chat.id, said, lined, turn, held: () => getChat(chat.id).meta.held, idle: () => vi.waitFor(() => expect(getChat(chat.id).busy).toBe(false)) }
  }

  it('sends one message per turn, and waits when the agent asked something until that is answered', async () => {
    const { id, said, lined, held, turn } = setup()
    const one = turn('Done.'), two = turn('Shall I open the PR?'), three = turn('Opened.'), four = turn('Bye.')
    queue(id, 'first') // idle: goes now
    queue(id, 'second')
    queue(id, 'third', ['p/x.png'])
    expect([said(), lined()]).toEqual([['first'], ['second', 'third']])
    one()
    await vi.waitFor(() => expect([said(), lined()]).toEqual([['first', 'second'], ['third']]))
    two()
    await vi.waitFor(() => expect(held()).toBe('ask'))
    expect(said()).toEqual(['first', 'second'])
    void sendMessage(id, 'yes')
    expect(held()).toBeUndefined()
    three()
    await vi.waitFor(() => expect([said(), lined()]).toEqual([['first', 'second', 'yes', 'third'], undefined]))
    four()
  })

  it.each(['stop', 'error'] as const)('waits for the user after a %s, and lets a message be taken off once', async (why) => {
    const { id, said, lined, held, turn, idle } = setup()
    const end = turn('')
    queue(id, 'first')
    queue(id, 'second')
    queue(id, 'third')
    if (why === 'stop') interrupt(id)
    else end()
    await vi.waitFor(() => expect(held()).toBe(why))
    expect(said()).toEqual(['first'])
    const [a, b] = getChat(id).meta.queue!
    expect([unqueue(id, a.id), unqueue(id, a.id)]).toEqual([true, false])
    expect([lined(), held()]).toEqual([['third'], why])
    expect(unqueue(id, b.id)).toBe(true)
    expect([lined(), held()]).toEqual([undefined, undefined])
    await idle()
  })

  it('goes on after a command that starts no turn', async () => {
    const { id, said, turn, idle } = setup()
    const end = turn('Done.')
    queue(id, 'first')
    queue(id, '/plan')
    queue(id, 'second')
    end()
    await vi.waitFor(() => expect(said()).toEqual(['first', 'second']))
    expect(getChat(id).meta.mode).toBe('plan')
    await idle()
  })

  it('is not brought back by Done, a fork or a restart', async () => {
    const { id, lined, held, turn, idle } = setup()
    turn('Done.')
    queue(id, 'first')
    queue(id, 'second')
    expect(forkChat(id).queue).toBeUndefined()
    armSchedules() // as at launch: whatever was running is gone
    expect(held()).toBe('stop')
    endChats([id])
    expect([lined(), held()]).toEqual([undefined, undefined])
    await idle()
    expect(getChat(id).meta.done).toBe(true)
  })

  it('a hand-off with nothing new to say leaves the chat free', async () => {
    const { id, turn } = setup()
    turn('Done.')()
    await sendMessage(id, 'hi')
    claudeOnce.mockResolvedValueOnce('**Goal:** x')
    await handoffChat(id)
    await handoffChat(id)
    expect(getChat(id).busy).toBe(false)
  })
})

describe('where the user is', () => {
  // an agent that keeps a session, as the real ones do: what it was told is kept with it
  const done = async (o: any) => { o.onSession(`${o.account.id}-session`); o.emit({ t: 'turn_end' }) }
  const plain = [runClaude.getMockImplementation()!, runCodex.getMockImplementation()!] as const
  beforeEach(() => void (runClaude.mockImplementation(done), runCodex.mockImplementation(done)))
  afterAll(() => void (runClaude.mockImplementation(plain[0]), runCodex.mockImplementation(plain[1])))
  const model = (accountId: string) => ({ accountId, model: 'm', effort: 'low' })
  const start = () => {
    setProjectResolver(() => '/p')
    return createChat('p', model('a1')).id
  }
  const got = (run = runClaude) => (run.mock.lastCall![0].prompt as string).split('\n\n---\n\n').at(-1)! // past what another agent did meanwhile
  const typed = (id: string, text: string) => sendMessage(id, text, { typed: true })
  const told = (id: string) => getChat(id).meta.sessions.a1?.phone
  const AWAY = /<app-note>.*on their phone, away from this computer/, BACK = /<app-note>.*back at this computer/

  it('goes with each message from the phone, and once with the first from the computer; the log keeps what was written', async () => {
    const id = start()
    seen(false)
    await typed(id, 'one')
    expect(got()).toBe('one')
    seen(true)
    await typed(id, 'two')
    expect(got()).toMatch(/^two\n\n<app-note>/)
    expect(got()).toMatch(AWAY)
    await typed(id, 'three')
    expect(got()).toMatch(AWAY)
    seen(false)
    await typed(id, 'four')
    expect(got()).toMatch(BACK)
    expect(got()).not.toMatch(AWAY)
    await typed(id, 'five')
    expect(got()).toBe('five')
    expect(getChat(id).entries.flatMap((e) => (e.t === 'user' ? [e.text] : []))).toEqual(['one', 'two', 'three', 'four', 'five'])
  })

  it('stays out of commands and of what the app sends, and being back is still said after them', async () => {
    const id = start()
    seen(true)
    await typed(id, 'hi')
    await typed(id, '/review this')
    expect(got()).toBe('/review this')
    await sendMessage(id, 'a scheduled wake')
    expect(got()).toBe('a scheduled wake')
    seen(false)
    await typed(id, '/review that')
    expect(got()).toBe('/review that')
    await typed(id, 'home')
    expect(got()).toMatch(BACK)
  })

  it('goes with what is added to a running turn, and a queued message says where they are when it goes', async () => {
    const id = start()
    const took = vi.fn(async (_text: string) => true)
    let end!: () => void
    runClaude.mockImplementationOnce(async (o: any) => {
      o.onSession('a1-session')
      o.onLive({ steer: took })
      await new Promise<void>((r) => (end = r))
      o.emit({ t: 'text', text: 'Done.' })
      o.emit({ t: 'turn_end' })
    })
    seen(false)
    const first = typed(id, 'go')
    await vi.waitFor(() => expect(getChat(id).busy).toBe(true))
    queue(id, 'then this')
    seen(true)
    took.mockResolvedValueOnce(false) // not taken in: not told either
    expect(await steer(id, 'also')).toBe(false)
    expect(told(id)).toBeUndefined()
    await steer(id, 'also')
    expect(took.mock.lastCall![0]).toMatch(AWAY)
    expect(told(id)).toBe(true)
    end()
    await first
    await vi.waitFor(() => expect(got()).toMatch(/^then this/))
    expect(got()).toMatch(AWAY)
  })

  it('is told to each agent of the chat for itself, and a fork knows what its session was told', async () => {
    const id = start()
    seen(true)
    await typed(id, 'check the build')
    expect(forkChat(id).sessions.a1.phone).toBe(true)
    seen(false)
    setModel(id, model('codex'))
    await typed(id, 'review it')
    expect(got(runCodex)).toBe('review it') // it never heard of the phone
    setModel(id, model('a1'))
    await typed(id, 'continue')
    expect(runClaude.mock.lastCall![0].resume).toBe('a1-session')
    expect(got()).toMatch(BACK)
    expect(told(id)).toBeUndefined()
  })

  it('says they are back again when the turn that said it failed', async () => {
    const id = start()
    seen(true)
    await typed(id, 'first')
    seen(false)
    runClaude.mockRejectedValueOnce(new Error('no such CLI'))
    await typed(id, 'next')
    expect(got()).toMatch(BACK)
    expect(told(id)).toBe(true)
    await typed(id, 'retry')
    expect(got()).toMatch(BACK)
    await typed(id, 'on we go')
    expect(got()).toBe('on we go')
  })

  it("comes back out of the CLIs' own logs, which a review reads for what the user asked", async () => {
    const id = start()
    seen(true)
    await typed(id, 'check <app-note> in the build')
    const sent = runClaude.mock.lastCall![0].prompt as string
    expect(sent).toMatch(AWAY)
    const claude = parseClaude([JSON.stringify({ type: 'user', sessionId: 's', cwd: '/p', message: { content: [{ type: 'text', text: sent }] } })], 'a1')
    const codex = parseCodex([JSON.stringify({ type: 'session_meta', payload: { id: 's', cwd: '/p' } }), JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: sent } })], 'codex')
    const opencode = parseOpencode({ info: { id: 's', directory: '/p' }, messages: [{ info: { role: 'user' }, parts: [{ type: 'text', text: sent }] }] }, 'oc')
    for (const p of [claude, codex, opencode]) expect(p?.entries[0]).toMatchObject({ t: 'user', text: 'check <app-note> in the build' })
  })
})

describe('titles', () => {
  it('follow what the user is asking now, one request per burst and at most one a minute, until the user renames the chat', async () => {
    vi.useFakeTimers()
    try {
      attach({ isDestroyed: () => false, send: vi.fn() } as any)
      setProjectResolver(() => '/p')
      const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' })
      const calls = claudeOnce.mock.calls.length
      claudeOnce.mockResolvedValueOnce('"Fix the Slack keychain prompt."')
      await sendMessage(chat.id, 'Why is this necessary everytime I click slack')
      await sendMessage(chat.id, 'the button in the sidebar')
      expect(claudeOnce.mock.calls.length).toBe(calls)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(claudeOnce.mock.calls.length).toBe(calls + 1)
      expect(getChat(chat.id).meta.title).toBe('Fix the Slack keychain prompt')
      expect((claudeOnce.mock.calls.at(-1) as any)[2]).toContain('- Why is this necessary everytime I click slack\n- the button in the sidebar')

      await sendMessage(chat.id, 'b2')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(claudeOnce.mock.calls.length).toBe(calls + 1) // renamed under a minute ago
      await vi.advanceTimersByTimeAsync(55_000) // a minute after the last rename
      expect(claudeOnce.mock.calls.length).toBe(calls + 2)

      setTitle(chat.id, 'Mine', true)
      await sendMessage(chat.id, 'b3')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(claudeOnce.mock.calls.length).toBe(calls + 2)
      expect(getChat(chat.id).meta.title).toBe('Mine')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('instructions', () => {
  it('a chat outside any project runs (no Artifacts line), every chat can find meetings, a meeting chat rereads its live transcript', async () => {
    attach({ isDestroyed: () => false, send: vi.fn() } as any)
    setProjectResolver((id) => { if (!id) throw new Error('Unknown project'); return '/p' })
    store.save.mockReset()
    store.appendLine.mockReset()
    runClaude.mockClear()
    const meeting = createChat('', { accountId: 'a1', model: 'm', effort: 'high' }, 'acceptEdits', { title: 'Ask', cwd: '/m/x', meetingId: 'x' })
    await sendMessage(meeting.id, 'what was decided?')
    const plain = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' })
    await sendMessage(plain.id, 'hi')
    const [mine, theirs] = runClaude.mock.calls.map((c: any) => c[0].instructions as string)
    expect(mine).not.toMatch(/Artifacts/)
    expect(mine).toMatch(/~\/those-guys\/meetings: INDEX\.md there lists every one/)
    expect(mine).toMatch(/recorded in \/m\/x, a folder with meeting\.json \(.*Its transcript\.md is appended live/)
    expect(mine.split(MEETING_FILES)).toHaveLength(3) // one description of a meeting's folder, in both notes
    expect(theirs).toContain(MEETING_FILES)
    expect(theirs).toMatch(/go in \S*\.those-guys\/out: .*What was made there before is listed in \S*\.those-guys\/ARTIFACTS\.md, a line per file/) // told to read what's there, not only to write
    expect(theirs).toMatch(/Artifacts/)
    expect(theirs).toMatch(/~\/those-guys\/meetings/)
    expect(theirs).not.toMatch(/appended live/)
  })
})

describe('app commands', () => {
  it('/add-dir hands the folder to Claude, /export writes the chat as Markdown', async () => {
    const { mkdtempSync, readdirSync, readFileSync } = await import('node:fs')
    const { tmpdir, homedir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'tg-'))
    setProjectResolver(() => dir)
    const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' })
    await sendMessage(chat.id, '/add-dir ~')
    await sendMessage(chat.id, 'hi')
    expect(runClaude).toHaveBeenLastCalledWith(expect.objectContaining({ dirs: [homedir()] }))
    await sendMessage(chat.id, '/export')
    const out = join(dir, '.those-guys', 'out')
    expect(readFileSync(join(out, readdirSync(out)[0]), 'utf8')).toContain('## User\n\nhi')
  })
  it('lists out files in subfolders, and nothing outside the folder resolves', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'tg-'))
    setProjectResolver(() => dir)
    mkdirSync(join(dir, '.those-guys', 'out', 'plll-9127', '.hid'), { recursive: true })
    writeFileSync(join(dir, '.those-guys', 'out', 'plll-9127', 'a.png'), 'x')
    writeFileSync(join(dir, '.those-guys', 'out', 'plll-9127', '.hid', 'b.png'), 'x')
    mkdirSync(join(dir, '.those-guys', 'out', 'video', 'node_modules', 'gsap'), { recursive: true }) // an agent's project, installed
    writeFileSync(join(dir, '.those-guys', 'out', 'video', 'node_modules', 'gsap', 'index.js'), 'x')
    mkdirSync(join(dir, '.those-guys', 'out', 'py', 'myenv', 'lib'), { recursive: true }) // a virtualenv, any name
    writeFileSync(join(dir, '.those-guys', 'out', 'py', 'myenv', 'pyvenv.cfg'), 'x')
    writeFileSync(join(dir, '.those-guys', 'out', 'py', 'myenv', 'lib', 'x.py'), 'x')
    writeFileSync(join(dir, '.those-guys', 'out', 'py', 'numpy-2.0-cp312-macosx.whl'), 'x')
    expect(outFiles('p').map((f) => f.name)).toEqual(['plll-9127/a.png'])
    expect(artifactPath('p', 'plll-9127/a.png')).toBe(join(dir, '.those-guys', 'out', 'plll-9127', 'a.png'))
    for (const bad of ['../x', 'a/../../x', '.hid/b.png', 'a//b', 'a\\b']) expect(outPath('p', bad)).toBeNull()
    // a screenshot there attaches to a message where it is
    expect(imagePath('p/out/plll-9127/a.png')).toBe(join(dir, '.those-guys', 'out', 'plll-9127', 'a.png'))
    expect(imagePath('p/out/../x.png')).toBeNull()
  })
})

describe('teams', () => {
  const team = { id: 't', name: 'T', instructions: '', workers: [], chats: {} as Record<string, string> }
  it('resume waits for the pause to finish stopping, then the orchestrator carries on', async () => {
    attach({ isDestroyed: () => false, send: vi.fn() } as any)
    setProjectResolver(() => '/p')
    const lead = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' }, 'auto', { title: 'T', team })
    let stopped!: () => void
    runClaude.mockImplementationOnce((o: any) => new Promise((r) => o.signal.addEventListener('abort', () => (stopped = r as any))))
    void sendMessage(lead.id, 'go')
    await vi.waitFor(() => expect(workingCount()).toBe(1))
    pauseTeam(lead.id, true)
    const resumed = pauseTeam(lead.id, false) // before the interrupt has landed
    runClaude.mockClear()
    stopped()
    await resumed
    await vi.waitFor(() => expect(runClaude).toHaveBeenCalledTimes(1))
    expect(getChat(lead.id).meta.team?.paused).toBe(false)
  })

  it("closing a worker's pane leaves it working; ending its orchestrator stops it", () => {
    const lead = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' }, 'auto', { title: 'T', team })
    const w = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' }, 'auto', { title: 'w', lead: { chatId: lead.id, role: 'implementer' } })
    getChat(lead.id).meta.team!.chats = { implementer: w.id }
    endChats([w.id])
    expect(getChat(w.id).meta.done).toBeUndefined()
    endChats([w.id, lead.id])
    expect(getChat(w.id).meta.done).toBe(true)
  })
})

describe('bug: codex skill discovery races the busy check', () => {
  it('a second message sent while a /skill is being looked up does not start a second run on the chat', async () => {
    attach({ isDestroyed: () => false, send: vi.fn() } as any)
    setProjectResolver(() => '/repo')
    const chat = createChat('p', { accountId: 'codex', model: 'm', effort: 'low' })
    let found!: (v: { text: string; skill: { name: string; path: string } }) => void
    expandCodexSkill.mockImplementationOnce(() => new Promise((r) => (found = r)))
    let release!: () => void
    const hold = new Promise<void>((r) => (release = r))
    runCodex.mockImplementation(async (o: any) => { await hold; o.emit({ t: 'turn_end' }) })
    runCodex.mockClear()
    const first = sendMessage(chat.id, '/plan-feature go') // waits on skill discovery
    await new Promise((r) => setTimeout(r, 0))
    const second = sendMessage(chat.id, 'hi') // starts a run that stays busy
    await new Promise((r) => setTimeout(r, 0))
    found({ text: '$plan-feature go', skill: { name: 'plan-feature', path: '/p/SKILL.md' } })
    await new Promise((r) => setTimeout(r, 0))
    const runs = runCodex.mock.calls.length
    release()
    await Promise.all([first, second])
    runCodex.mockImplementation(async (o: any) => o.emit({ t: 'turn_end' }))
    expect(runs).toBe(1)
  })
})

describe('bug: empty restricted meetings Ask scope reads every meeting', () => {
  it('a "Last 7 days" Ask that matched no meeting does not tell the agent to read all of them', async () => {
    attach({ isDestroyed: () => false, send: vi.fn() } as any)
    runClaude.mockClear()
    const c = createChat('', { accountId: 'a1', model: 'm', effort: 'high' }, 'review', { title: 'New chat', cwd: '/m', meetingsAsk: { scope: 'Last 7 days', ids: [] } })
    await sendMessage(c.id, 'what did we decide this week?')
    expect(runClaude.mock.calls[0][0].instructions).not.toMatch(/all of them/)
  })
})

test('ghost text: the continuation of the line being typed, keeping its leading space; nothing when the model rewrote the line', async () => {
  setProjectResolver(() => '/p')
  const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' })
  claudeOnce.mockResolvedValueOnce('fix the sidebar button\nextra')
  expect(await complete(chat.id, 'first line\nfix the')).toBe(' sidebar button')
  claudeOnce.mockResolvedValueOnce('Something else entirely')
  expect(await complete(chat.id, 'fix the')).toBe('')
  expect(await complete(chat.id, 'fi')).toBe('')
})

test('ghost text on Codex: only its Luna, at its lowest effort', async () => {
  setProjectResolver(() => '/p')
  const chat = createChat('p', { accountId: 'codex', model: 'm', effort: 'high' })
  expect(await complete(chat.id, 'fix the')).toBe('') // no Luna
  expect(codexOnce).not.toHaveBeenCalled()
  modelsFor.mockReturnValue([{ id: 'gpt-6-sol', efforts: ['low'] }, { id: 'gpt-6-luna', efforts: ['minimal', 'low'] }])
  codexOnce.mockResolvedValueOnce('"fix the" sidebar')
  expect(await complete(chat.id, 'fix the')).toBe(' sidebar')
  expect(codexOnce).toHaveBeenLastCalledWith(expect.anything(), 'gpt-6-luna', 'minimal', expect.any(String), expect.anything())
})

test('a fork copies the log and branches the agent session off on its first turn, leaving the original alone', async () => {
  attach({ isDestroyed: () => false, send: vi.fn() } as any)
  setProjectResolver(() => '/p')
  const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'high' })
  runClaude.mockImplementationOnce(async (o: any) => (o.onSession('s1'), o.emit({ t: 'text', text: 'hello' }), o.emit({ t: 'turn_end' })))
  await sendMessage(chat.id, 'hi')
  const fork = forkChat(chat.id)
  expect(fork.id).not.toBe(chat.id)
  expect(getChat(fork.id).entries.slice(0, -1)).toEqual(getChat(chat.id).entries)
  expect(getChat(fork.id).entries.at(-1)).toMatchObject({ t: 'notice' })
  runClaude.mockImplementationOnce(async (o: any) => (o.onSession('s2'), o.emit({ t: 'turn_end' })))
  await sendMessage(fork.id, 'other way')
  expect(runClaude).toHaveBeenLastCalledWith(expect.objectContaining({ resume: 's1', fork: true, prompt: 'other way' }))
  await sendMessage(fork.id, 'go on')
  expect(runClaude).toHaveBeenLastCalledWith(expect.objectContaining({ resume: 's2', fork: undefined }))
  await sendMessage(chat.id, 'back here')
  expect(runClaude).toHaveBeenLastCalledWith(expect.objectContaining({ resume: 's1', fork: undefined }))
})

describe("a loop's runs", () => {
  it("list an agent step under the run whose folder and ticket it shares, not as a run of its own", () => {
    const m = { accountId: 'a1', model: 'm', effort: 'low' } as const
    const loop = (ref: string) => ({ loopId: 'lp', turn: 1, max: 12, status: 'met' as const, item: { ref, title: ref, url: '', source: 'jira' as const } })
    const a = createChat('p', m, 'auto', { title: 'API-1 · fix', workflowId: 'lp', cwd: '/w', loop: loop('API-1') })
    const b = createChat('p', m, 'auto', { title: 'API-2 · fix', workflowId: 'lp', cwd: '/w', loop: loop('API-2') })
    const step = createChat('p', m, 'auto', { title: 'API-2 · Bugs · step', workflowId: 'lp', cwd: '/w' })
    const runs = runsOf('lp')
    expect(runs.map((r) => r.chatId).sort()).toEqual([a.id, b.id].sort())
    expect(runs.find((r) => r.chatId === b.id)?.steps?.map((x) => x.chatId)).toEqual([step.id])
    expect(runs.find((r) => r.chatId === a.id)?.steps).toBeUndefined()
  })
})


test('Codex remembers exact MCP consent across turns in the same chat', async () => {
  const wc = { isDestroyed: () => false, send: vi.fn() }
  attach(wc as any)
  setProjectResolver(() => '/repo')
  const chat = createChat('p', { accountId: 'codex', model: 'm', effort: 'low' })
  const ask = (tool = 'mcp__cua_repl', summary = 'Allow Chrome?') => {
    runCodex.mockImplementationOnce(async (o: any) => {
      await o.askPermission(tool, summary)
      o.emit({ t: 'turn_end' })
    })
    return sendMessage(chat.id, 'continue')
  }
  const answer = async (decision: 'allow' | 'always', count: number) => {
    await vi.waitFor(() => expect(getChat(chat.id).entries.filter((e) => e.t === 'permission')).toHaveLength(count))
    const entry = getChat(chat.id).entries.findLast((e) => e.t === 'permission')!
    if (entry.t === 'permission') answerPermission(entry.reqId, decision)
  }
  let done = ask()
  await answer('allow', 1)
  await done
  done = ask()
  await answer('always', 2)
  await done
  await ask()
  expect(getChat(chat.id).entries.filter((e) => e.t === 'permission')).toHaveLength(2)
  done = ask('mcp__cua_repl', 'Allow Safari?')
  await answer('allow', 3)
  await done
  done = ask('mcp__other')
  await answer('allow', 4)
  await done
})

test("Claude: don't ask again for an MCP tool holds for the chat, whatever its input, and only for that tool", async () => {
  attach({ isDestroyed: () => false, send: vi.fn() } as any)
  setProjectResolver(() => '/repo')
  const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'low' })
  const got: string[] = []
  const ask = (tool: string, summary: string) => {
    runClaude.mockImplementationOnce(async (o: any) => {
      got.push(await o.askPermission(tool, summary))
      o.emit({ t: 'turn_end' })
    })
    return sendMessage(chat.id, 'continue')
  }
  const prompts = () => getChat(chat.id).entries.filter((e) => e.t === 'permission')
  const answer = async (decision: 'allow' | 'always' | 'forever', count: number) => {
    await vi.waitFor(() => expect(prompts()).toHaveLength(count))
    const entry = prompts().at(-1)!
    if (entry.t === 'permission') answerPermission(entry.reqId, decision)
  }
  let done = ask('mcp__ctx__execute', 'cat a')
  await answer('always', 1)
  await done
  await ask('mcp__ctx__execute', 'grep b') // a new turn, another command: not asked
  expect(got).toEqual(['always', 'always'])
  expect(prompts()).toHaveLength(1)
  done = ask('mcp__ctx__other', 'x')
  await answer('allow', 2)
  await done
  expect(prompts().map((e) => e.t === 'permission' && e.forever)).toEqual([true, true]) // an MCP tool can be allowed for good
  done = ask('mcp__ctx__other', 'y')
  await answer('forever', 3)
  await done
  expect(got.at(-1)).toBe('forever') // Claude writes the rule to its user settings
  await ask('mcp__ctx__other', 'z')
  expect(prompts()).toHaveLength(3)
  done = ask('Bash', 'ls') // the agent's own tools keep the agent's own rules
  await answer('always', 4)
  await done
  done = ask('Bash', 'rm x')
  await answer('allow', 5)
  await done
  expect(prompts().slice(3).some((e) => e.t === 'permission' && e.forever)).toBe(false)
})

test('/ship starts only from a line the user typed; terms, stop and a bad line answer without starting', async () => {
  attach({ isDestroyed: () => false, send: vi.fn() } as any)
  setProjectResolver(() => '/repo')
  const chat = createChat('p', { accountId: 'a1', model: 'm', effort: 'low' })
  const notes = () => getChat(chat.id).entries.flatMap((e) => (e.t === 'notice' ? [e.text] : []))
  await sendMessage(chat.id, '/ship high') // a loop, a schedule, an agent
  expect(shipAndWatch).not.toHaveBeenCalled()
  expect(notes().at(-1)).toMatch(/only from a message you type/)
  await sendMessage(chat.id, '/ship:steward 12 +coderabbitai', { typed: true })
  expect(shipAndWatch).toHaveBeenLastCalledWith(chat.id, { pr: 12, bots: ['coderabbitai'] }, true)
  await sendMessage(chat.id, '/ship terms')
  expect(notes().at(-1)).toMatch(/^\/ship, in full:/)
  await sendMessage(chat.id, '/ship whatever', { typed: true })
  expect(notes().at(-1)).toMatch(/^Usage: \/ship /)
  expect(shipAndWatch).toHaveBeenCalledTimes(1)
  expect(runClaude).not.toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining('/ship') }))
})

describe('Desk organization and sources', () => {
  it('offers sources on every turn, lets their folders be read, and brings an archived chat back when written in', async () => {
    attach({ isDestroyed: () => false, send: vi.fn() } as any)
    setProjectResolver(() => '/nonexistent-desk')
    const chat = createChat('quick', { accountId: 'a1', model: 'm', effort: 'low' })
    organize(chat.id, { archived: true, pinned: true })
    setSources(chat.id, [
      { key: 'm:2026-11-10-1000-sync', label: 'Sync', dir: '/', text: 'The meeting "Sync", recorded in /' },
      { key: 'x:bad', label: 'Bad', text: 'dropped' },
    ])
    expect(getChat(chat.id).meta.desk?.sources).toEqual([{ key: 'm:2026-11-10-1000-sync', label: 'Sync', dir: '/', text: 'The meeting "Sync", recorded in /' }])
    await sendMessage(chat.id, 'what did we decide?')
    const o = runClaude.mock.lastCall![0]
    expect(o.instructions).toContain('- The meeting "Sync", recorded in /')
    expect(o.dirs).toEqual(['/'])
    expect(getChat(chat.id).meta.desk).toMatchObject({ archived: false, pinned: true })
    setSources(chat.id, [])
    await sendMessage(chat.id, 'and now?')
    expect(runClaude.mock.lastCall![0].instructions).not.toContain('The meeting "Sync"')
  })
  it('refuses non-Desk chats, and deleting a collection unfiles its chats without touching them otherwise', () => {
    const other = createChat('p', { accountId: 'a1', model: 'm', effort: 'low' })
    expect(() => organize(other.id, { pinned: true })).toThrow('Not a Desk chat')
    const chat = createChat('quick', { accountId: 'a1', model: 'm', effort: 'low' })
    organize(chat.id, { collection: 'c1', pinned: true })
    setCollections([{ id: 'c2', name: ' Personal ' }, { id: '', name: 'x' }])
    expect(store.save).toHaveBeenCalledWith('desk-collections.json', [{ id: 'c2', name: 'Personal' }])
    expect(getChat(chat.id).meta.desk).toEqual({ pinned: true, collection: undefined })
    expect(collections()).toEqual([]) // load is mocked to its fallback
  })
  it('counts a Done chat from before archiving as archived until restored', () => {
    const chat = createChat('quick', { accountId: 'a1', model: 'm', effort: 'low' })
    endChats([chat.id])
    expect(getChat(chat.id).meta.done).toBe(true)
    organize(chat.id, { archived: false })
    expect(getChat(chat.id).meta).toMatchObject({ done: false, desk: { archived: false } })
  })
})

test('a run that fails in a folder that is gone names the folder, not the CLI’s spawn error', async () => {
  const wc = { isDestroyed: () => false, send: vi.fn() }
  attach(wc as any)
  setProjectResolver(() => '/gone/worktree')
  const chat = createChat('p', { accountId: 'claude', model: 'm', effort: 'low' })
  runClaude.mockRejectedValueOnce(new ReferenceError('Claude Code native binary at /x exists but failed to launch.'))
  await sendMessage(chat.id, 'hi')
  expect(getChat(chat.id).entries.find((e: any) => e.t === 'error')).toMatchObject({ text: 'Its folder is gone: /gone/worktree' })
})

test('reopening a running chat keeps one live question and logging its answer never queues a user message', async () => {
  attach({ isDestroyed: () => false, send: vi.fn() } as any)
  setProjectResolver(() => '/repo')
  const chat = createChat('p', { accountId: 'codex', model: 'm', effort: 'low' })
  const q = { header: 'Codex', question: 'Which?', options: [], multiSelect: false }
  let ack!: (ok: boolean) => void
  let finish!: () => void
  runCodex.mockImplementationOnce(async (o) => {
    const close = o.onAsyncQuestion(q, 'item', (_answer: string, respond: typeof ack) => { ack = respond })
    await new Promise<void>((resolve) => { finish = resolve })
    close()
    o.emit({ t: 'turn_end' })
  })
  const run = sendMessage(chat.id, 'go')
  try {
    await vi.waitFor(() => expect(finish).toBeDefined())
    const card = getChat(chat.id).entries.find((e) => e.t === 'question')!
    const answer = answerAsk(card.reqId, { 'Which?': 'custom' })
    expect(getChat(chat.id).entries.at(-1)).toEqual(card)
    ack(true)
    expect(await answer).toBe(true)
    expect(getChat(chat.id).entries.at(-1)).toMatchObject({ t: 'question_done', answers: { 'Which?': 'custom' } })
    expect(await answerAsk(card.reqId, null)).toBe(false)
  } finally {
    finish?.()
    await run
  }
  expect(getChat(chat.id).entries.filter((e) => e.t === 'user')).toHaveLength(1)
})

test('disk replay expires orphaned async cards only, preserving legacy questions', async () => {
  const { readLines } = await import('./store')
  const legacy = { t: 'question', reqId: 'old', questions: [], ts: 1 }
  const card = { ...legacy, reqId: 'expired', questionItemId: 'item' }
  vi.mocked(readLines).mockReturnValueOnce([legacy, card])
  const entries = getChat('crashed-async').entries
  expect(entries).toEqual([legacy, card, { t: 'question_done', reqId: 'expired', answers: null, ts: 1 }])
  expect(getChat('crashed-async').entries).toHaveLength(3)
  expect(await answerAsk('expired', { Q: 'late' })).toBe(false)
})

test('edit and rewind close questions cut off from their reply in memory and on disk', async () => {
  const { dataDir, replaceFile } = await import('./store')
  const { mkdtempSync, readFileSync, renameSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { closeOrphanQuestions } = await import('../shared/types')
  const dir = mkdtempSync(join(tmpdir(), 'tg-cut-'))
  const chat = createChat('p', { accountId: 'codex', model: 'm', effort: 'low' })
  const entries = getChat(chat.id).entries
  const card = { t: 'question' as const, reqId: 'open', questions: [], questionItemId: 'item', ts: 3 }
  entries.push(
    { ...card, reqId: 'answered', questionItemId: 'old', ts: 1 },
    { t: 'question_done', reqId: 'answered', answers: { Q: 'yes' }, ts: 2 },
    card,
    { t: 'user', text: 'steer', ts: 4 },
    { t: 'question_done', reqId: 'open', answers: { Q: 'later' }, ts: 5 },
  )
  const index = entries.findIndex((e) => e.t === 'user')
  const desktop = closeOrphanQuestions(entries.slice(0, index))
  expect(desktop).toEqual([...entries.slice(0, index), { t: 'question_done', reqId: 'open', answers: null, ts: 3 }])
  vi.mocked(dataDir).mockReturnValue(dir)
  vi.mocked(replaceFile).mockImplementationOnce(renameSync)
  try {
    await editMessage(chat.id, index)
    expect(getChat(chat.id).entries).toEqual(desktop)
    const saved = readFileSync(join(dir, 'chats', chat.id + '.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(saved).toEqual(desktop)
    expect(closeOrphanQuestions(saved)).toEqual(desktop)
  } finally { vi.mocked(dataDir).mockReset() }
})

it.each([false, true])('quit waits for Codex terminal facts up to a shared deadline (stalled: %s)', async (stalled) => {
  setProjectResolver(() => '/p')
  const chat = createChat('p', { accountId: 'codex', model: 'm', effort: '' }, 'auto', { title: 'Workflow', workflowId: 'wf' })
  const active = vi.spyOn(events, 'active', 'get').mockReturnValue(true)
  const publish = vi.spyOn(events, 'publish')
  let release!: () => void
  let started!: () => void
  const ready = new Promise<void>((resolve) => { started = resolve })
  const aborted = vi.fn()
  runCodex.mockImplementationOnce((o) => new Promise<void>((resolve) => {
    o.signal.addEventListener('abort', aborted)
    release = resolve
    started()
  }))
  const turn = sendMessage(chat.id, 'run', { workflow: workflowFacts(chat, 'codex') })
  try {
    await ready
    vi.useFakeTimers()
    const drained = vi.fn()
    const shutdown = stopAll().then(drained)
    expect(aborted).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(749)
    expect(drained).not.toHaveBeenCalled()
    if (stalled) await vi.advanceTimersByTimeAsync(1)
    else release()
    await shutdown
    expect(drained).toHaveBeenCalledOnce()
    if (!stalled) expect(publish.mock.calls.map(([name]) => name)).toEqual([
      'workflow.started', 'agent.started', 'agent.interrupted', 'workflow.interrupted',
    ])
  } finally {
    vi.useRealTimers()
    release?.()
    await turn
    active.mockRestore()
    publish.mockRestore()
  }
})
