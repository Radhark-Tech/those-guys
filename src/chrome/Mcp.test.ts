import { describe, it, expect, vi } from 'vitest'

vi.mock('../state/store', () => ({}))
vi.mock('../ui', () => ({}))
vi.mock('../api', () => ({}))
import { newlyFailing } from './Mcp'

const srv = (status: any) => [{ name: 'figma', status, tools: [] }]

describe('the reconnect popup prompts once per failure', () => {
  it('prompts when a server fails, not again while it stays failed, and again after it reconnected and failed anew', () => {
    const seen = new Set<string>(), up = new Set(['p:a:figma', 'p:b:figma'])
    expect(newlyFailing('p:a', srv('failed'), seen, up)).toHaveLength(1)
    expect(newlyFailing('p:a', srv('needs-auth'), seen, up)).toHaveLength(0)
    expect(newlyFailing('p:a', srv('pending'), seen, up)).toHaveLength(0)
    expect(newlyFailing('p:b', srv('failed'), seen, up)).toHaveLength(1) // another account
    expect(newlyFailing('p:a', srv('connected'), seen, up)).toHaveLength(0)
    expect(newlyFailing('p:a', srv('failed'), seen, up)).toHaveLength(1)
  })
  it('never prompts for a disabled server', () => {
    expect(newlyFailing('p:a', srv('disabled'), new Set(), new Set())).toHaveLength(0)
  })
  it("doesn't prompt for a server that failed before ever connecting, but does for sign-in and once it was up", () => {
    const seen = new Set<string>(), up = new Set<string>()
    expect(newlyFailing('p:a', srv('failed'), seen, up)).toHaveLength(0)
    expect(newlyFailing('p:b', srv('needs-auth'), seen, up)).toHaveLength(1)
    expect(newlyFailing('p:a', srv('connected'), seen, up)).toHaveLength(0)
    expect(newlyFailing('p:a', srv('failed'), seen, up)).toHaveLength(1)
  })
})
