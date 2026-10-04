import { expect, test } from 'vitest'
import { lookupMiss, shell } from './shell'

test('shell unquotes the word inside zsh -lc, mixed quotes and all', () => {
  expect(shell(`/bin/zsh -lc "pwd && rg --files -g '"'!dist'"' . 2>/dev/null"`)).toBe("pwd && rg --files -g '!dist' . 2>/dev/null")
  expect(shell(`/bin/zsh -lc 'cat a.ts'`)).toBe('cat a.ts')
  expect(shell(`/bin/zsh -lc "echo \\"hi\\" \\$HOME"`)).toBe('echo "hi" $HOME')
  expect(shell('git status')).toBe('git status')
  expect(shell(`/bin/zsh -lc 'a' 'b'`)).toBe(`'a' 'b'`) // not one word: as it is
})

test('exit 1 from lookups is a miss, anything else stays a failure', () => {
  expect(lookupMiss('cat /nope/SKILL.md', 1)).toBe(true)
  expect(lookupMiss('rg foo src | head -5', 1)).toBe(true)
  expect(lookupMiss('for p in a b; do if [ -f "$p" ]; then cat "$p"; fi; done', 1)).toBe(true)
  expect(lookupMiss('cat /nope', 2)).toBe(false)
  expect(lookupMiss('npm test', 1)).toBe(false)
  expect(lookupMiss('cat a && npm run build', 1)).toBe(false)
})
