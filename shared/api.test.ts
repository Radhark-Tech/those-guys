import { describe, it, expect } from 'vitest'
import { ARGS, badArgs, PlanReplySchema, PrefsPatchSchema, ReviewGuideSchema } from './api'

describe('ipc argument check', () => {
  it('accepts calls that fit and rejects ones that do not', () => {
    expect(badArgs(ARGS['pty:create'], ['p1'])).toBeNull()
    expect(badArgs(ARGS['pty:create'], [42])).toMatch(/argument 1/)
    expect(badArgs(ARGS['pty:resize'], ['pty1', 80, NaN])).toMatch(/argument 3/)
    expect(badArgs(ARGS['chats:mode'], ['c1', 'plan'])).toBeNull()
    expect(badArgs(ARGS['chats:mode'], ['c1', 'yolo'])).toMatch(/argument 2/)
    expect(badArgs(ARGS['session:end'], [['pty1'], ['c1']])).toBeNull()
    expect(badArgs(ARGS['session:end'], [['pty1'], [1]])).toMatch(/argument 2/)
    expect(badArgs(ARGS['session:delete'], ['p', 's', ['c1']])).toBeNull()
    expect(badArgs(ARGS['session:delete'], ['p', 's', [1]])).toMatch(/argument 3/)
    expect(badArgs(ARGS['session:deleted'], [['c1']])).toBeNull()
    expect(badArgs(ARGS['session:deleted'], [[1]])).toMatch(/argument 1/)
    expect(badArgs(ARGS['projects:list'], ['extra'])).toMatch(/at most 0/)
    expect(badArgs(ARGS['prs:review'], ['acme/portal', 3, 'request-changes', 'fix it', 'abc'])).toBeNull()
    expect(badArgs(ARGS['prs:review'], ['acme/portal', 3, 'approve', ''])).toMatch(/argument 5/)
  })
})

describe('nested payloads', () => {
  it('keeps the handoff model on a plan approval and rejects malformed ones', () => {
    const model = { accountId: 'a2', model: 'm', effort: 'high' }
    expect(PlanReplySchema.parse({ implement: true, model })).toEqual({ implement: true, model })
    expect(PlanReplySchema.safeParse({ implement: true, model: { accountId: 1 } }).success).toBe(false)
    expect(PrefsPatchSchema.safeParse({ extra: 1 }).success).toBe(false)
  })
})

it('treats null optional fields in an agent’s review guide as omitted', () => {
  const guide = {
    overview: 'o',
    steps: [{ title: 'A', text: ['x'], files: [], checks: [{ claim: 'c', file: 'a.ts', line: null }] }],
    tests: { manual: [], agent: 'a' },
  }
  expect(ReviewGuideSchema.parse({ ...guide, flow: null }).flow).toBeUndefined()
  const result = ReviewGuideSchema.parse({ ...guide, flow: { title: 't', before: ['a'], after: [{ name: 'a', mark: null, step: null }] } })
  expect(result.steps[0].checks[0].line).toBeUndefined()
  expect(result.flow?.after).toEqual([{ name: 'a' }])
})

describe('repro: work modes', () => {
  it('#1 chats:create and chats:mode take every work mode chats:work does (ChatPane sends meta.work to chats:mode)', () => {
    for (const work of ['dontAsk', 'bypassPermissions']) {
      expect(badArgs(ARGS['chats:work'], ['c1', work])).toBeNull()
      expect(badArgs(ARGS['chats:mode'], ['c1', work])).toBeNull()
      expect(badArgs(ARGS['chats:create'], ['p1', { accountId: 'a', model: 'm', effort: '' }, work])).toBeNull()
    }
  })
})

it('lets the Rust core save every setting the renderer may send', async () => {
  const { readFileSync } = await import('node:fs')
  const rust = readFileSync(new URL('../src-tauri/src/core.rs', import.meta.url), 'utf8')
  const allowed = rust.slice(rust.indexOf('fn valid_pref'), rust.indexOf('pub fn set_prefs'))
  // photo is synced in from settings.json, never set from the renderer
  const missing = Object.keys(PrefsPatchSchema.shape).filter((k) => k !== 'photo' && !allowed.includes(`"${k}"`))
  expect(missing).toEqual([])
})
