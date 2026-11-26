import { expect, test, vi } from 'vitest'
import { rmSync, mkdtempSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

vi.mock('./store', async () => ({ replaceFile: (await import('node:fs')).renameSync }))
import { claim, write } from './outIndex'

const list = (dir: string, names: string[]) => names.map((name) => ({ name, ts: statSync(join(dir, name)).mtimeMs, size: statSync(join(dir, name)).size })).sort((a, b) => b.ts - a.ts)

test('ARTIFACTS.md lists each artifact with what it is and the chat that made it; a turn takes only what was written since it started', () => {
  const home = mkdtempSync(join(tmpdir(), 'tg-out-')), dir = join(home, 'out') // <project>/.those-guys and its out
  mkdirSync(dir)
  writeFileSync(join(dir, 'INDEX.md'), '# Mine') // whatever a deliverable is called, it stays what it is
  write(dir, []) // nothing there: no index either
  expect(existsSync(join(home, 'ARTIFACTS.md'))).toBe(false)
  mkdirSync(join(dir, 'proto'))
  writeFileSync(join(dir, 'old.png'), 'x')
  utimesSync(join(dir, 'old.png'), new Date('2026-01-02T12:00:00'), new Date('2026-01-02T12:00:00'))
  const since = Date.now()
  writeFileSync(join(dir, 'proto/share.html'), '<html><head><title>Share +  import\n a meeting</title></head>')
  writeFileSync(join(dir, 'plan.md'), 'intro\n\n# Open source plan\n\n## Later')
  const files = list(dir, ['old.png', 'proto/share.html', 'plan.md'])
  claim(dir, files, since, { id: 'c1', title: 'New chat' })
  write(dir, files, (id) => (id === 'c1' ? 'Meetings share' : undefined))
  expect(readFileSync(join(dir, 'INDEX.md'), 'utf8')).toBe('# Mine')
  const lines = readFileSync(join(home, 'ARTIFACTS.md'), 'utf8').split('\n').filter((l) => l.startsWith('- '))
  expect(lines).toHaveLength(3)
  expect(lines).toContainEqual(expect.stringMatching(/^- \d{4}-\d\d-\d\d \d\d:\d\d · `proto\/share\.html` · "Share \+ import a meeting" · chat: Meetings share$/))
  expect(lines).toContainEqual(expect.stringMatching(/· `plan\.md` · "Open source plan" · chat: Meetings share$/))
  expect(lines.at(-1)).toBe('- 2026-01-02 12:00 · `old.png`') // from before: nobody's

  // another chat's turn that started earlier and ends later doesn't take what the first already has; a file that's gone leaves the record
  rmSync(join(dir, 'plan.md'))
  claim(dir, files.filter((f) => f.name !== 'plan.md'), since - 5000, { id: 'c2', title: 'Other' })
  const made = JSON.parse(readFileSync(join(home, 'artifacts.json'), 'utf8'))
  expect(Object.keys(made)).toEqual(['proto/share.html'])
  expect(made['proto/share.html'].id).toBe('c1')
  // changed in a later turn: its chat's now
  claim(dir, files, Date.now() + 2000, { id: 'c3', title: 'Later' })
  expect(JSON.parse(readFileSync(join(home, 'artifacts.json'), 'utf8'))['proto/share.html'].id).toBe('c1')
  write(dir, files, () => 'Meetings share')
  const at = statSync(join(home, 'ARTIFACTS.md')).mtimeMs
  write(dir, files, () => 'Meetings share')
  expect(statSync(join(home, 'ARTIFACTS.md')).mtimeMs).toBe(at) // nothing new: not rewritten
})
