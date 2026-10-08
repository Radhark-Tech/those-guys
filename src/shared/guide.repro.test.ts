import { describe, it, expect } from 'vitest'
import { ReviewGuideSchema } from './ipc'

const guide = (over: object = {}, step: object = {}, after: object = {}) => ({
  overview: 'o',
  steps: [{ title: 'A', text: ['x'], files: [], checks: [{ claim: 'c', file: 'a.ts', line: 3 }], ...step }],
  flow: { title: 't', before: ['a'], after: [{ name: 'a', ...after }] },
  tests: { manual: [], agent: 'a' },
  ...over,
})
describe('repro #4: agent JSON uses null for "leave out"', () => {
  it('flow: null', () => expect(ReviewGuideSchema.safeParse(guide({ flow: null })).success).toBe(true))
  it('check line: null', () => expect(ReviewGuideSchema.safeParse(guide({}, { checks: [{ claim: 'c', file: 'a.ts', line: null }] })).success).toBe(true))
  it('after mark: null', () => expect(ReviewGuideSchema.safeParse(guide({}, {}, { mark: null })).success).toBe(true))
  it('after step: null', () => expect(ReviewGuideSchema.safeParse(guide({}, {}, { step: null })).success).toBe(true))
})
