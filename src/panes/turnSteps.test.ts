import { describe, expect, it } from 'vitest'
import type { LogEntry } from '../../shared/types'
import { turnSteps } from './turnSteps'

let ts = 0
const L = (...es: object[]) => es.map((e) => ({ ts: ++ts, ...e })) as LogEntry[]
const start = { t: 'turn_start', accountId: 'a', model: 'm' }
const tool = (id: string, name = 'Bash') => ({ t: 'tool_start', id, name, summary: id })
const done = (id: string, ok = true) => ({ t: 'tool_result', id, ok, summary: '' })
const plan = (...s: [string, string][]) => ({ t: 'steps', items: s.map(([text, status]) => ({ text, status })) })

describe('turnSteps', () => {
  it('puts each call under the step in progress, and calls before the plan under its first step', () => {
    const r = turnSteps(L(
      { t: 'user', text: 'audit gcp' }, start,
      tool('look', 'Read'), done('look'),
      plan(['List projects', 'active'], ['Pull recommendations', 'pending']),
      tool('ls'), done('ls'),
      plan(['List projects', 'done'], ['Pull recommendations', 'active']),
      tool('probe'), tool('sub', 'Agent'),
    ), true)!
    expect(r.goal).toBe('audit gcp')
    expect(r.planned).toBe(true)
    expect(r.steps.map((s) => [s.text, s.status])).toEqual([['List projects', 'done'], ['Pull recommendations', 'active']])
    expect(r.steps[0].calls.map((c) => [c.id, c.ok])).toEqual([['look', true], ['ls', true]])
    expect(r.steps[1].calls.map((c) => [c.id, c.ok])).toEqual([['probe', undefined]])
    expect(r.steps[1].agents.map((c) => c.id)).toEqual(['sub'])
    expect(r.steps[0].end).toBeGreaterThan(r.steps[0].start!)
  })
  it('without a plan, each message opens a step; once over, the closing answer is not one', () => {
    const es = L({ t: 'user', text: 'why' }, start, tool('l', 'Read'), { t: 'text', text: 'Checking the cache.\nmore' }, tool('g', 'Grep'), done('g'), { t: 'text', text: 'Fixing the key.' }, tool('e', 'Edit'))
    const live = turnSteps(es, true)!
    expect(live.planned).toBe(false)
    expect(live.steps.map((s) => [s.text, s.status])).toEqual([['', 'done'], ['Checking the cache.', 'done'], ['Fixing the key.', 'active']])
    const over = turnSteps([...es, ...L({ t: 'text', text: 'Fixed: the key has the region now.' })], false)!
    expect(over.steps.map((s) => [s.text, s.status])).toEqual([['', 'done'], ['Checking the cache.', 'done'], ['Fixing the key.', 'done']])
  })
  it('without a plan, a short job (a look around, then the answer) gets no strip', () => {
    expect(turnSteps(L({ t: 'user', text: 'sketch' }, start, tool('b'), tool('w', 'Write'), { t: 'text', text: 'I made a sketch.' }), false)).toBeNull()
  })
  it('only looks at the last turn, and skips one with nothing to show', () => {
    expect(turnSteps(L({ t: 'user', text: 'a' }, start, plan(['x', 'done']), { t: 'user', text: 'hi' }, start, { t: 'text', text: 'Hello!' }), false)).toBeNull()
    expect(turnSteps(L({ t: 'user', text: 'a' }), false)).toBeNull()
  })
})
