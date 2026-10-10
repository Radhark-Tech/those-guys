import { describe, expect, it } from 'vitest'
import { ARGS, badArgs } from '../../shared/api'
import { fromJson } from './backend'

describe('optional arguments over the JSON bridge', () => {
  it('an omitted argument arrives as null and is put back to undefined, so it fits its spec', () => {
    expect(badArgs(ARGS['pty:create'], ['p1', null])).toMatch(/argument 2/)
    expect(badArgs(ARGS['pty:create'], fromJson(['p1', null]))).toBeNull()
    expect(fromJson(['a', 0, false, '', null])).toEqual(['a', 0, false, '', undefined])
  })
})
