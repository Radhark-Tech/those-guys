import { expect, test, vi } from 'vitest'
vi.mock('../sidecar/host', () => ({ app: {} }))
import { brief } from './log'

test('brief keeps ids and flags, hides long text and contents', () => {
  expect(brief('abc123')).toBe('"abc123"')
  expect(brief(true)).toBe('true')
  expect(brief('x'.repeat(200))).toBe('<200 chars>')
  expect(brief(new Uint8Array(5))).toBe('<5 bytes>')
  expect(brief({ accountId: 'a', model: 'secret' })).toBe('{accountId,model}')
})
