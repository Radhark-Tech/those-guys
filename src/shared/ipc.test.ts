import { describe, it, expect } from 'vitest'
import { ARGS, badArgs, PlanReplySchema, PrefsPatchSchema } from './ipc'

describe('ipc argument check', () => {
  it('accepts calls that fit and rejects ones that do not', () => {
    expect(badArgs(ARGS['pty:create'], ['p1'])).toBeNull()
    expect(badArgs(ARGS['pty:create'], ['p1', 'make dev'])).toBeNull()
    expect(badArgs(ARGS['pty:create'], [42])).toMatch(/argument 1/)
    expect(badArgs(ARGS['pty:resize'], ['pty1', 80, NaN])).toMatch(/argument 3/)
    expect(badArgs(ARGS['chats:mode'], ['c1', 'plan'])).toBeNull()
    expect(badArgs(ARGS['chats:mode'], ['c1', 'yolo'])).toMatch(/argument 2/)
    expect(badArgs(ARGS['session:end'], [['pty1'], ['c1']])).toBeNull()
    expect(badArgs(ARGS['session:end'], [['pty1'], [1]])).toMatch(/argument 2/)
    expect(badArgs(ARGS['projects:list'], ['extra'])).toMatch(/at most 0/)
    expect(badArgs(ARGS['meetings:start'], ['Sync', 'pt-BR'])).toBeNull()
    expect(badArgs(ARGS['meetings:start'], ['Sync', 'fr-FR'])).toMatch(/argument 2/)
    expect(badArgs(ARGS['prs:review'], ['acme/portal', 3, 'request-changes', 'fix it', 'abc'])).toBeNull()
    expect(badArgs(ARGS['prs:review'], ['acme/portal', '3', 'approve', '', 'abc'])).toMatch(/argument 2/)
    expect(badArgs(ARGS['prs:review'], ['acme/portal', 3, 'merge', '', 'abc'])).toMatch(/argument 3/)
    expect(badArgs(ARGS['prs:review'], ['acme/portal', 3, 'approve', ''])).toMatch(/argument 5/)
  })
})

describe('nested payloads', () => {
  it('keeps the handoff model on a plan approval and rejects malformed ones', () => {
    const model = { accountId: 'a2', model: 'm', effort: 'high' }
    expect(PlanReplySchema.parse({ implement: true, model })).toEqual({ implement: true, model })
    expect(PlanReplySchema.parse({ feedback: 'more tests' })).toEqual({ feedback: 'more tests' })
    expect(PlanReplySchema.safeParse({ implement: true, model: { accountId: 1 } }).success).toBe(false)
    expect(PlanReplySchema.safeParse({ mode: 'acceptEdits' }).success).toBe(false)
    expect(PrefsPatchSchema.safeParse({ theme: 'dark' }).success).toBe(true)
    expect(PrefsPatchSchema.safeParse({ theme: 'neon' }).success).toBe(false)
    expect(PrefsPatchSchema.safeParse({ extra: 1 }).success).toBe(false)
    expect(PrefsPatchSchema.safeParse({ reviewCheckout: 'branch' }).success).toBe(true)
    expect(PrefsPatchSchema.safeParse({ reviewCheckout: 'copy' }).success).toBe(false)
    expect(PrefsPatchSchema.safeParse({ console: true }).success).toBe(true)
    expect(PrefsPatchSchema.safeParse({ console: 'yes' }).success).toBe(false)
  })
})
