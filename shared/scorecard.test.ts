import { describe, expect, it } from 'vitest'
import { itemKey, scorecard } from './scorecard'
import type { PrFacts, ReviewGuide } from './types'

const facts = (f: Partial<PrFacts> = {}): PrFacts => ({ risk: [], slop: [], vulns: [], secrets: [], patterns: [], alerts: 0, ...f })
const guide = (g: Partial<ReviewGuide> = {}): ReviewGuide => ({
  headSha: 's', overview: 'o', steps: [{ title: 'A', text: ['x'], files: [], checks: [] }], tests: { manual: [], agent: 'a' },
  sources: [{ id: 'jira:BILL-212', kind: 'jira', title: 'BILL-212', why: 'in the branch', on: true }], facts: facts(), ...g,
})

describe('scorecard', () => {
  it('scores the prototype PR: 44 · Medium · 84 · 32, total 53, don’t approve', () => {
    const c = scorecard(guide({
      asks: [{ text: 'several niches', state: 'done' }, { text: 'one purchase per niche', state: 'partial' }, { text: 'refund each', state: 'missing' }, { text: 'subscription refunds', state: 'unsure' }],
      extra: [{ text: 'webhook backoff' }],
      slop: [{ text: 'repeats group_by' }],
      facts: facts({
        risk: [{ kind: 'sensitive', text: 'Money paths' }, { kind: 'migration', text: 'live table' }],
        slop: [{ kind: 'debug', text: 'print(invoice)', file: 'a.py', line: 802 }],
        vulns: [{ pkg: 'lodash', version: '4.17.20', id: 'GHSA-35jh-r3h4-6jhm', cve: 'CVE-2021-23337', severity: 'high', summary: '', url: 'https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm', file: 'package.json', ours: true }],
        alerts: 2,
      }),
    }), [0, 1])
    expect([c.intent.score, c.risk.level, c.slop.score, c.security.score, c.total]).toEqual([44, 2, 84, 32, 53])
    expect([c.intent.status, c.slop.status, c.security.status, c.rec]).toEqual(['crit', 'good', 'crit', 'no'])
    expect(c.intent.items[0]!.kind).toBe('missing') // worst first
  })
  it('leaves out the items dismissed from the PR, and their points', () => {
    const g = guide({ asks: [{ text: 'refund each', state: 'missing', why: 'no refund path' }], extra: [{ text: 'webhook backoff', question: 'Agreed?' }] })
    const all = scorecard(g)
    expect(all.intent.items.find((x) => x.kind === 'extra')).toMatchObject({ question: 'Agreed?' })
    expect(all.intent.items[0]).toMatchObject({ why: 'no refund path', blocker: true })
    const left = scorecard(g, [], [itemKey({ kind: 'missing', text: 'refund each' })])
    expect([left.intent.items.map((x) => x.kind), left.intent.score, left.intent.status]).toEqual([['extra'], 84, 'good'])
  })
  it('gives full intent points with only the PR to go on, and blocks nothing on it', () => {
    const c = scorecard(guide({ sources: [], asks: [{ text: 'x', state: 'missing' }] }))
    expect([c.little, c.intent.score, c.intent.status, c.rec]).toEqual([true, 100, 'good', 'look']) // still worth a look: a person checks it
    expect(scorecard(guide({ sources: [], asks: [{ text: 'x', state: 'done' }] })).rec).toBe('yes')
  })
  it('halves what was already on main and never blocks on it', () => {
    const c = scorecard(guide({ facts: facts({ vulns: [{ pkg: 'a', version: '1', id: 'X', severity: 'critical', summary: '', url: 'u', file: 'f', ours: false }], secrets: [{ text: '.env', file: '.env', ours: false }] }) }))
    expect(c.security.score).toBe(30) // 100 − 30 (old CVEs cap at 30) − 40
    expect(c.security.items.some((x) => x.blocker)).toBe(false)
  })
  it('floors at 0, caps debug leftovers, and an open P1 blocks a clean PR', () => {
    expect(scorecard(guide({ asks: Array.from({ length: 6 }, () => ({ text: 'x', state: 'missing' as const })) })).intent.score).toBe(0)
    expect(scorecard(guide({ facts: facts({ slop: Array.from({ length: 5 }, () => ({ kind: 'debug' as const, text: 'p', file: 'f' })) }) })).slop.score).toBe(76)
    expect(scorecard(guide(), [1]).rec).toBe('no')
    expect(scorecard(guide(), [3]).rec).toBe('yes')
  })
  it('reads risk as a level from what the PR touches', () => {
    expect(scorecard(guide()).risk.level).toBe(1)
    expect(scorecard(guide({ facts: facts({ risk: [{ kind: 'untested', text: 'x', files: ['a', 'b', 'c'] }, { kind: 'ci', text: 'failing' }] }) })).risk.level).toBe(3)
  })
})
