import { describe, it, expect } from 'vitest'
import { buildPack, packFor, toTurns } from './handoff'
import type { LogEntry } from '../../shared/types'

const log: LogEntry[] = [
  { t: 'user', text: 'fix the lobby 500', ts: 1 },
  { t: 'turn_start', accountId: 'claude-default', model: 'claude-opus-5-5', ts: 2 },
  { t: 'tool_start', id: 'a', name: 'Read', summary: 'pack.ts', ts: 3 },
  { t: 'tool_result', id: 'a', ok: true, summary: '31 lines', ts: 4 },
  { t: 'tool_start', id: 'b', name: 'Edit', summary: 'data/packs/default.json', ts: 5 },
  { t: 'text', text: 'Seeded the geo category.', ts: 6 },
  { t: 'turn_end', ctx: 12, ts: 7 },
]

describe('handoff pack', () => {
  it('groups the log into turns', () => {
    expect(toTurns(log).map((t) => t.who)).toEqual(['User', 'Assistant (claude-opus-5-5)'])
  })

  it('carries turns and files touched for a model that saw nothing', () => {
    const p = buildPack(log)
    expect(p).toContain('fix the lobby 500')
    expect(p).toContain('Seeded the geo category.')
    expect(p).toContain('Files touched so far: data/packs/default.json')
  })

  it('is empty when there is nothing new since the account last saw the chat', () => {
    expect(buildPack(log, log.length)).toBe('')
  })

  it('keeps older turns in full, dropping only their tool calls', () => {
    const constraint = 'Never touch the prod database. ' + 'x'.repeat(400)
    const many: LogEntry[] = [
      { t: 'user', text: constraint, ts: 0 },
      ...log,
      ...Array.from({ length: 20 }, (_, i) => ({ t: 'user' as const, text: `msg ${i}`, ts: 10 + i })),
    ]
    const p = buildPack(many)
    expect(p).toContain('Earlier (tool calls left out):')
    expect(p).toContain(constraint)
    expect(p).toContain('Seeded the geo category.')
    expect(p).not.toContain('[ran Read: pack.ts]')
  })

  it('starts a session from before a hand-off at its brief, not the history before it', () => {
    const after: LogEntry[] = [...log, { t: 'handoff', brief: '**Goal:** ship the lobby fix', ctx: 81, ts: 8 }, { t: 'user', text: 'now the tests', ts: 9 }]
    for (const p of [packFor(after), packFor(after, 3)]) {
      expect(p).toContain('**Goal:** ship the lobby fix')
      expect(p).toContain('now the tests')
      expect(p).not.toContain('fix the lobby 500')
    }
    expect(packFor(after, after.length - 1)).toBe(buildPack(after, after.length - 1)) // a session begun after it goes on as usual
    expect(packFor(log)).toBe(buildPack(log))
  })
})
