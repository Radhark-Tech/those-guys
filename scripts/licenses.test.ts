import { expect, it } from 'vitest'
// @ts-expect-error a build script, no types
import { npmPackages, render } from './licenses.mjs'

it('covers what the app ships, never the claude binary', () => {
  const names = npmPackages().map((p: { name: string }) => p.name)
  expect(names).toEqual(expect.arrayContaining(['react', 'zod', 'dompurify', 'jschardet', '@anthropic-ai/claude-agent-sdk']))
  expect(names.some((n: string) => n.startsWith('@anthropic-ai/claude-agent-sdk-'))).toBe(false)
  expect(names).not.toContain('vitest')
})

it('prints a shared license once, with every package under it', () => {
  const p = (name: string, texts: string[]) => ({ name, version: '1.0.0', license: 'MIT', url: '', texts })
  const out = render([p('a', ['The text']), p('b', ['The text']), p('c', [])])
  expect(out.match(/The text/g)).toHaveLength(1)
  expect(out).toMatch(/a 1\.0\.0 \(MIT\)\nb 1\.0\.0 \(MIT\)/)
  expect(out).toMatch(/c 1\.0\.0 \(MIT\)\n-+\n\nThese packages ship no license file/)
})
