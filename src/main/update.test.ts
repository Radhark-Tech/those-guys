import { describe, expect, it, vi } from 'vitest'
vi.mock('electron', () => ({}))
import { isNewer } from './update'

describe('isNewer', () => {
  it('compares tags numerically', () => {
    expect(isNewer('0.1.0', 'v0.2.0')).toBe(true)
    expect(isNewer('0.9.0', 'v0.10.0')).toBe(true)
    expect(isNewer('0.1.0', 'v0.1.0')).toBe(false)
    expect(isNewer('1.0.0', 'v0.9.9')).toBe(false)
  })
})
