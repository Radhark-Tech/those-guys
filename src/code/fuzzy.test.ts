import { expect, test } from 'vitest'
import { fuzzy, hits } from './fuzzy'

const top = (q: string, files: string[]) => [...files].sort((a, b) => fuzzy(q, b) - fuzzy(q, a))[0]

test('quick open ranks the file you mean first', () => {
  expect(top('api', ['src/assets/news/ports.gif', 'shared/api.ts'])).toBe('shared/api.ts')
  expect(top('qo', ['design/quick-bar-demo.mjs', 'src/code/QuickOpen.tsx'])).toBe('src/code/QuickOpen.tsx')
  expect(top('cstore', ['backend/store.ts', 'src/code/codeStore.ts'])).toBe('src/code/codeStore.ts')
  expect(hits('api', 'shared/api.ts')).toEqual([7, 8, 9]) // the highlight follows the best fit
  expect(fuzzy('xyz', 'shared/api.ts')).toBe(0)
})

test('words match on their own, in any order', () => {
  expect(top('store code', ['backend/store.ts', 'src/code/codeStore.ts'])).toBe('src/code/codeStore.ts')
  expect(fuzzy('term toggle', 'Toggle terminal')).toBeGreaterThan(0)
  expect(fuzzy('store xyz', 'backend/store.ts')).toBe(0)
  expect(hits('code store', 'src/code/codeStore.ts')).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]) // both in the name beats the folder
})
