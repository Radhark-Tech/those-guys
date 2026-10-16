import { describe, it, expect, vi } from 'vitest'

vi.mock('../state/store', () => ({}))
vi.mock('../ui', () => ({}))
vi.mock('../api', () => ({}))
import { newlyFailing } from './Mcp'

const srv = (status: any) => [{ name: 'figma', status, tools: [] }]

describe('the reconnect popup prompts once per failure', () => {
  it('prompts when a server fails, not again while it stays failed, and again after it reconnected and failed anew', () => {
    const seen = new Set<string>()
    expect(newlyFailing('p:a', srv('failed'), seen)).toHaveLength(1)
    expect(newlyFailing('p:a', srv('needs-auth'), seen)).toHaveLength(0)
    expect(newlyFailing('p:a', srv('pending'), seen)).toHaveLength(0)
    expect(newlyFailing('p:b', srv('failed'), seen)).toHaveLength(1) // another account
    expect(newlyFailing('p:a', srv('connected'), seen)).toHaveLength(0)
    expect(newlyFailing('p:a', srv('failed'), seen)).toHaveLength(1)
  })
  it('never prompts for a disabled server', () => {
    expect(newlyFailing('p:a', srv('disabled'), new Set())).toHaveLength(0)
  })
})
