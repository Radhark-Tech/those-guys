import { describe, it, expect } from 'vitest'
import { parseDiff, findFile, fileKey, reviewBody, unquote, withLines, excerpt, zoomAt, askText, citedLine } from './diff'

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ export function a() {
 const x = 1
--- a removed line that looks like a header
+++ an added line that looks like a header
+const y = 2
 return x
\\ No newline at end of file
@@ -40,2 +41,2 @@
-old()
+renamed()
 end
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const n = 1
+
diff --git a/old name.ts b/new name.ts
similarity index 100%
rename from old name.ts
rename to new name.ts
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
`

describe('parseDiff', () => {
  const files = parseDiff(DIFF)
  it('reads files, their status and counts', () => {
    expect(files.map((f) => [f.path, f.status, f.additions, f.deletions, f.binary])).toEqual([
      ['src/a.ts', 'modified', 3, 2, false],
      ['src/new.ts', 'added', 2, 0, false],
      ['new name.ts', 'renamed', 0, 0, false],
      ['logo.png', 'modified', 0, 0, true],
    ])
    expect(files[2].from).toBe('old name.ts')
  })
  it('numbers both sides, and keeps header-looking lines inside a hunk as content', () => {
    const [h1, h2] = files[0].hunks
    expect(h1.header).toBe('export function a() {')
    expect(h1.lines.map((l) => [l.k, l.old, l.new, l.text])).toEqual([
      [' ', 10, 10, 'const x = 1'],
      ['-', 11, undefined, '-- a removed line that looks like a header'],
      ['+', undefined, 11, '++ an added line that looks like a header'],
      ['+', undefined, 12, 'const y = 2'],
      [' ', 12, 13, 'return x'],
    ])
    expect(h2.lines.map((l) => [l.k, l.old, l.new])).toEqual([['-', 40, undefined], ['+', undefined, 41], [' ', 41, 42]])
    expect(files[1].hunks[0].lines.map((l) => l.new)).toEqual([1, 2])
  })
  it('ties a file\'s Reviewed tick to its content: a new version is unreviewed', () => {
    const again = parseDiff(DIFF.replace('index 1111111..2222222', 'index 1111111..3333333'))
    expect(fileKey(files[0])).not.toBe(fileKey(again[0]))
    expect(fileKey(files[1])).toBe(fileKey(again[1]))
    expect(fileKey(files[0])).toMatch(/^f:src\/a\.ts@/)
  })
  it('finds a file by the path the agent wrote', () => {
    expect(findFile(files, 'src/a.ts')?.path).toBe('src/a.ts')
    expect(findFile(files, 'a.ts')?.path).toBe('src/a.ts')
    expect(findFile(files, 'b.ts')).toBeUndefined()
  })
})

describe('parseDiff paths', () => {
  // as git writes them: non-ASCII in octal C quotes, a quote escaped, a trailing tab after a name with a space
  const QUOTED = [
    'diff --git "a/src/a\\303\\247\\303\\243o.ts" "b/src/a\\303\\247\\303\\243o.ts"',
    'index 7898192..c1827f0 100644',
    '--- "a/src/a\\303\\247\\303\\243o.ts"',
    '+++ "b/src/a\\303\\247\\303\\243o.ts"',
    '@@ -1 +1 @@',
    '-a',
    '+a2',
    'diff --git a/src/two words.ts "b/src/new \\"name\\".ts"',
    'similarity index 100%',
    'rename from src/two words.ts',
    'rename to "src/new \\"name\\".ts"',
    'diff --git a/two words.ts b/two words.ts',
    'index 6178079..f2ad6c7 100644',
    '--- a/two words.ts\t',
    '+++ b/two words.ts\t',
    '@@ -1 +1 @@',
    '-b',
    '+c',
    '',
  ].join('\n')
  it('reads quoted and spaced names as the files they are', () => {
    const files = parseDiff(QUOTED)
    expect(files.map((f) => [f.path, f.from, f.status])).toEqual([
      ['src/ação.ts', undefined, 'modified'],
      ['src/new "name".ts', 'src/two words.ts', 'renamed'],
      ['two words.ts', undefined, 'modified'],
    ])
    expect(findFile(files, 'src/ação.ts')?.hunks[0].lines.map((l) => l.text)).toEqual(['a', 'a2'])
  })
  it('unquotes C-style escapes, and leaves bare names alone', () => {
    expect(unquote('"a\\tb\\\\c\\"d"')).toBe('a\tb\\c"d')
    expect(unquote('"🙂 \\303\\247"')).toBe('🙂 ç')
    expect(unquote('plain name.ts')).toBe('plain name.ts')
  })
})

describe('withLines', () => {
  // a.ts at the head: lines 1..20; the diff changes line 10 (one line added there)
  const text = Array.from({ length: 20 }, (_, i) => `n${i + 1}`).join('\n') + '\n'
  const f = parseDiff('diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -8,3 +8,4 @@\n n8\n n9\n+n10\n n11\n')[0]
  const rows = (x: typeof f) => x.hunks.map((h) => h.lines.map((l) => `${l.k.trim()}${l.old ?? ''}/${l.new ?? ''}`).join(' '))
  it('adds the lines around a line outside the diff, with both sides numbered', () => {
    expect(rows(withLines(f, [2, 16], text, 1))).toEqual(['1/1 2/2 3/3', '8/8 9/9 +/10 10/11', '14/15 15/16 16/17'])
  })
  it('stops at a hunk, merges close lines, and leaves lines in the diff and past the end alone', () => {
    expect(rows(withLines(f, [5, 6, 10, 99], text, 2)).slice(0, 2)).toEqual(['3/3 4/4 5/5 6/6 7/7', '8/8 9/9 +/10 10/11'])
    expect(withLines(f, [10, 99], text)).toBe(f)
  })
})

describe('excerpt', () => {
  const f = parseDiff('diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,8 +1,8 @@ fn\n n1\n n2\n-o3\n+n3\n n4\n n5\n n6\n-o7\n+n7\n n8\n')[0]
  const rows = (x: typeof f) => x.hunks.map((h) => `${h.oldStart},${h.oldCount} ${h.newStart}: ` + h.lines.map((l) => `${l.k.trim()}${l.old ?? ''}/${l.new ?? ''}`).join(' '))
  it('keeps only the lines in the ranges, a removed line with the one after it', () => {
    expect(rows(excerpt(f, [[3, 3], [7, 8]]))).toEqual(['3,1 3: -3/ +/3', '7,2 7: -7/ +/7 8/8'])
    expect(excerpt(f, [[3, 3]]).hunks[0].header).toBe('fn')
  })
})

describe('zoomAt', () => {
  it('keeps the point under the pointer still, within 10% and 800%', () => {
    const v = zoomAt({ x: 0, y: 0, k: 1 }, 2, 100, 50)
    expect(v).toEqual({ k: 2, x: -100, y: -50 }) // what was at 100,50 is still at 100,50
    expect(zoomAt(v, 100, 0, 0).k).toBe(8)
    expect(zoomAt(v, 0, 0, 0).k).toBe(0.1)
  })
})

describe('reviewBody', () => {
  it('starts empty: nothing about unfinished steps, manual tests or old step notes', () => {
    expect(reviewBody({ done: { t0: true }, notes: { Upload: 'never resets' } })).toBe('')
  })
  it("keeps line comments drafted on a commit the PR lost as text; the ones on its commits go on their lines", () => {
    const drafts = [{ path: 'a.ts', line: 3, side: 'RIGHT' as const, body: 'now ', sha: 'new1' }, { path: 'a.ts', line: 4, side: 'RIGHT' as const, body: 'one', sha: 'mid1' }, { path: 'a.ts', line: 9, side: 'LEFT' as const, body: 'gone?', sha: 'old2345678' }]
    expect(reviewBody({ done: { s0: true, t0: true, t1: true }, notes: {}, drafts }, ['mid1', 'new1'])).toBe('## Comments on an older commit\n**a.ts:9** (old2345)\ngone?')
  })
  it('lists the questions asked from the scorecard first', () => {
    const drafts = [{ path: 'a.ts', line: 9, side: 'RIGHT' as const, body: 'gone?', sha: 'old2345678' }]
    expect(reviewBody({ done: {}, notes: {}, questions: ['Bundles too? ', 'Why 5 s?'], drafts }, [])).toBe('## Questions\n- Bundles too?\n- Why 5 s?\n\n## Comments on an older commit\n**a.ts:9** (old2345)\ngone?')
  })
})

describe('repro: diff bugs', () => {
  it('#3 a deleted file whose path contains " b/" keeps its whole path', () => {
    const [f] = parseDiff('diff --git a/x b/y.txt b/x b/y.txt\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/x b/y.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n')
    expect(f.path).toBe('x b/y.txt')
  })
  it('#3 same for a binary file with no +++ line', () => {
    const [f] = parseDiff('diff --git a/x b/y.bin b/x b/y.bin\nindex 1111111..2222222 100644\nBinary files a/x b/y.bin and b/x b/y.bin differ\n')
    expect(f.path).toBe('x b/y.bin')
  })
  it('#7 two pure renames to the same path from different sources get different keys', () => {
    const a = parseDiff('diff --git a/one.ts b/new.ts\nsimilarity index 100%\nrename from one.ts\nrename to new.ts\n')[0]
    const b = parseDiff('diff --git a/two.ts b/new.ts\nsimilarity index 100%\nrename from two.ts\nrename to new.ts\n')[0]
    expect(fileKey(a)).not.toBe(fileKey(b))
  })
})

describe('ask', () => {
  const files = parseDiff(DIFF)
  it('quotes picked lines under the question', () => {
    expect(askText('why?')).toBe('why?')
    expect(askText('why?', { path: 'src/a.ts', from: 12, to: 13, text: '+const y = 2' })).toBe('why?\n\nAbout src/a.ts:12-13:\n```\n+const y = 2\n```')
    expect(askText('ok?', { path: 'src/a.ts', from: 12, to: 12, text: 'x', note: 'spot-check' })).toContain('About src/a.ts:12 (spot-check):')
  })
  it('finds the first cited line a comment can go on', () => {
    expect(citedLine('see a.ts:99, then a.ts:13', files)).toEqual({ path: 'src/a.ts', line: 13 }) // 99 isn't in the diff
    expect(citedLine('[a](/home/me/pr-1/src/new.ts:1)', files, '/home/me/pr-1')).toEqual({ path: 'src/new.ts', line: 1 })
    expect(citedLine('the old() at src/a.ts:40 is gone', files)).toBeNull() // a removed line: old side only
    expect(citedLine('nothing cited', files)).toBeNull()
  })
})
