import { describe, expect, it } from 'vitest'
import { b64, openLiveNote, randomBytes, sealLiveNote, validLiveNote } from '../shared/phone'
import { firstSentence, liveNote } from './live'

const step = (text: string, status: string) => ({ text, status })
const log = (...e: any[]) => [{ t: 'user', text: 'old' }, { t: 'steps', items: [step('Old plan', 'active')] }, { t: 'turn_end' }, { t: 'user', text: 'go' }, ...e] as any[]
const steps = { t: 'steps', items: [step('Read it', 'done'), step('Change it', 'active'), step('Test it', 'pending')] }
const tool = (name: string, summary: string) => ({ t: 'tool_start', id: name, name, summary })

describe('Live Activity note', () => {
  it('says the step, its neighbours and what the agent does now', () => {
    expect(liveNote(log(steps, tool('Edit', '/a/b/pay.ts'), tool('TodoWrite', '{}')), 'working', 'Doing')).toEqual({ k: 'edit', h: 'Change it', a: 'pay.ts', i: 2, n: 3, p: 'Read it', x: 'Test it' })
    expect(liveNote(log(tool('Bash', 'cd /x && npm test')), 'working', 'Fixing it')).toEqual({ k: 'run', h: 'Fixing it', a: 'npm test' }) // no plan in this turn: no steps
    expect(liveNote(log(), 'working')).toEqual({ k: 'work' })
  })
  it('keeps the plan when a message joins the turn, and drops it when one starts another', () => {
    const start = { t: 'turn_start', accountId: 'a', model: 'm' }
    const run = [{ t: 'user', text: 'go' }, start, steps, tool('Edit', 'a.ts'), { t: 'user', text: 'also this' }] as any[]
    expect(liveNote(run, 'working')).toMatchObject({ i: 2, n: 3, a: 'a.ts' })
    expect(liveNote([...run, { t: 'turn_end' }] as any[], 'done')).toMatchObject({ k: 'done', f: 1 })
    expect(liveNote([...run, { t: 'turn_end' }, { t: 'user', text: 'next' }] as any[], 'working')).toEqual({ k: 'work' })
  })
  it('names what is searched, not where', () => {
    expect(liveNote(log({ ...tool('Grep', '/a/src'), input: { path: '/a/src', pattern: 'charge' } }), 'working')).toEqual({ k: 'find', a: 'charge' })
    expect(liveNote(log({ ...tool('WebSearch', '{"query":"refunds"}'), input: { query: 'refunds' } }), 'working')).toEqual({ k: 'web', a: 'refunds' })
  })
  it('takes no result from a turn stopped by hand', () => {
    expect(liveNote(log({ t: 'text', text: 'Now I delete it.' }, { t: 'notice', text: 'Interrupted.' }), 'done')).toEqual({ k: 'done' })
  })
  it('says what waits on someone', () => {
    expect(liveNote(log(steps), 'needs', '', { t: 'permission', reqId: 'r', tool: 'Bash', summary: 'npm run x', ts: 1 })).toMatchObject({ k: 'ok', a: 'run', c: 'npm run x', i: 2 })
    expect(liveNote(log(), 'needs', '', { t: 'question', reqId: 'r', questions: [{ question: 'Which?', header: '', multiSelect: false, options: [{ label: 'a', description: '' }, { label: 'b', description: '' }] }], ts: 1 })).toEqual({ k: 'ask', h: 'Which?', q: 2 })
  })
  it('tells a failure from an end', () => {
    expect(liveNote(log(tool('Edit', 'a.ts, b.ts'), tool('Write', 'a.ts'), { t: 'text', text: '## All **done**. More here.' }), 'done')).toEqual({ k: 'done', h: 'All done.', f: 2 })
    expect(liveNote(log(steps, { t: 'text', text: 'Hm' }, { t: 'error', text: 'Usage limit reached' }), 'done')).toMatchObject({ k: 'fail', h: 'Usage limit reached', a: 'Change it' })
  })
  it('keeps to one sentence', () => {
    expect(firstSentence('## Summary\n\nIt works. Yes.')).toBe('It works.')
    expect(firstSentence('a'.repeat(138) + '😀😀😀')).toBe('a'.repeat(138) + '😀…')
    expect(firstSentence('```\ncode\n```\n- See [v1.2 notes](http://x) now! Then rest.')).toBe('See v1.2 notes now!')
  })
  it('seals every note to one length, whatever it says', async () => {
    const key = b64(randomBytes(32))
    const odd = liveNote([], 'needs', '', { t: 'permission', reqId: 'r', tool: 'Bash', summary: 'x\u001b'.repeat(200) + '"'.repeat(200), ts: 1 })
    expect((await sealLiveNote(key, odd)).length).toBe((await sealLiveNote(key, { k: 'work' })).length)
    const long = { k: 'ok' as const, h: 'ç'.repeat(140), a: 'é'.repeat(60), c: '"'.repeat(120), p: 'ã'.repeat(60), x: 'õ'.repeat(60), i: 1, n: 2 }
    const [a, b] = await Promise.all([sealLiveNote(key, { k: 'work' }), sealLiveNote(key, long)])
    expect(a.length).toBe(b.length)
    expect(validLiveNote(a)).toBe(true)
    expect(await openLiveNote(key, a)).toEqual({ k: 'work' })
    expect(await openLiveNote(key, b)).toMatchObject({ k: 'ok', i: 1, n: 2 })
  })
})
