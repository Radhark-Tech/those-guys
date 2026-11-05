import type { ReviewState } from '../../shared/types'
import { t } from '../../shared/i18n'

export interface DiffLine { k: ' ' | '+' | '-'; old?: number; new?: number; text: string; ctx?: boolean } // ctx: filled in from the file, outside the PR's diff (GitHub rejects comments there)
export interface DiffHunk { oldStart: number; oldCount: number; newStart: number; header: string; lines: DiffLine[] }
export interface DiffFile { path: string; from?: string; status: 'added' | 'deleted' | 'renamed' | 'modified'; binary: boolean; additions: number; deletions: number; hunks: DiffHunk[]; version: string }

const ESC: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 }
/** A path as git writes it: bare, or in C quotes when it has a quote, a backslash, a control or non-ASCII character (octal UTF-8 bytes). */
export function unquote(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"')) return s
  const bytes: number[] = []
  const enc = new TextEncoder()
  for (let i = 1; i < s.length - 1; i++) {
    const cp = s.codePointAt(i)!
    if (s[i] !== '\\') (bytes.push(...enc.encode(String.fromCodePoint(cp))), (i += cp > 0xffff ? 1 : 0)) // an emoji is two code units
    else if (/[0-7]/.test(s[++i])) (bytes.push(parseInt(s.slice(i, i + 3), 8)), (i += 2))
    else bytes.push(ESC[s[i]] ?? s.charCodeAt(i))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}
/** A name from a ---/+++ or rename line: unquoted, without git's a/ b/ and the tab it adds after a name with a space. */
const name = (s: string, side = '') => {
  const n = unquote(s.replace(/\t$/, ''))
  return side && n.startsWith(side) ? n.slice(side.length) : n
}

/**
 * `git diff` / `gh pr diff` output as files of hunks with both sides' line numbers. A hunk's header says how many lines
 * it has, so a removed "-- comment" (---) or an added "++x" (+++) inside one is still content.
 */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  let f: DiffFile | undefined
  let h: DiffHunk | undefined
  let o = 0
  let n = 0
  let oldLeft = 0
  let newLeft = 0
  for (const line of text.split('\n')) {
    if (h && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0] ?? ' ' // an empty context line whose space was trimmed
      if (c === '\\') continue // \ No newline at end of file
      if (c === '+') (h.lines.push({ k: '+', new: n++, text: line.slice(1) }), newLeft--, f!.additions++)
      else if (c === '-') (h.lines.push({ k: '-', old: o++, text: line.slice(1) }), oldLeft--, f!.deletions++)
      else (h.lines.push({ k: ' ', old: o++, new: n++, text: line.slice(1) }), oldLeft--, newLeft--)
      continue
    }
    if (line.startsWith('diff --git ')) {
      // "a/x" b/y: each side bare or quoted; a bare one may hold spaces, the ---/+++ lines settle that
      const m = /^diff --git ("(?:[^"\\]|\\.)*"|a\/.*?) ("(?:[^"\\]|\\.)*"|b\/.*)$/.exec(line)
      const same = /^diff --git a\/(.+) b\/\1$/.exec(line) // a/P b/P: no rename, so a deleted or binary file without +++ still gets P whole
      f = { path: same ? same[1] : m ? name(m[2], 'b/') : line.slice(11), status: 'modified', binary: false, additions: 0, deletions: 0, hunks: [], version: '' }
      files.push(f)
      h = undefined
      continue
    }
    if (!f) continue
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line)
    if (m) {
      o = +m[1]
      n = +m[3]
      oldLeft = m[2] === undefined ? 1 : +m[2]
      newLeft = m[4] === undefined ? 1 : +m[4]
      h = { oldStart: o, oldCount: oldLeft, newStart: n, header: m[5].trim(), lines: [] }
      f.hunks.push(h)
    } else if (line.startsWith('new file mode') || line === '--- /dev/null') f.status = 'added'
    else if (line.startsWith('deleted file mode')) f.status = 'deleted'
    else if (line.startsWith('new mode ')) f.version = line.slice(9) // before index, or alone for a mode-only change
    else if (line.startsWith('index ')) f.version += (f.version && ' ') + line.slice(6).split(' ')[0] // the blobs it's between: abc1234..def5678
    else if (line.startsWith('rename from ')) (f.from = name(line.slice(12)), (f.status = 'renamed'))
    else if (line.startsWith('rename to ')) f.path = name(line.slice(10))
    else if (line.startsWith('Binary files ') || line === 'GIT binary patch') f.binary = true
    else if (line.startsWith('+++ ') && !line.startsWith('+++ /dev/null')) f.path = name(line.slice(4), 'b/')
  }
  return files
}

const newEnd = (h: DiffHunk) => h.newStart + h.lines.filter((l) => l.k !== '-').length - 1
/**
 * The file with the lines around each of `lines` (new side) that its hunks don't show, from its `text` at the diff's
 * commit, as context hunks of their own: a spot-check on an unchanged line the change depends on.
 */
export function withLines(f: DiffFile, lines: number[], text: string, around = 3): DiffFile {
  const src = text.split('\n')
  if (src.at(-1) === '') src.pop() // the last newline
  const ranges: [number, number][] = []
  for (const l of [...new Set(lines)].sort((x, y) => x - y)) {
    if (l > src.length || f.hunks.some((h) => l >= h.newStart && l <= newEnd(h))) continue
    const prev = f.hunks.filter((h) => newEnd(h) < l).at(-1)
    const next = f.hunks.find((h) => h.newStart > l)
    const r: [number, number] = [Math.max(l - around, prev ? newEnd(prev) + 1 : 1), Math.min(l + around, next ? next.newStart - 1 : src.length)]
    const last = ranges.at(-1)
    if (last && r[0] <= last[1] + 1) last[1] = r[1]
    else ranges.push(r)
  }
  if (!ranges.length) return f
  const extra = ranges.map(([a, b]): DiffHunk => {
    const shift = f.hunks.filter((h) => h.newStart < a).reduce((n, h) => n + newEnd(h) - h.newStart + 1 - h.oldCount, 0) // lines added before it
    return { oldStart: a - shift, oldCount: b - a + 1, newStart: a, header: '', lines: src.slice(a - 1, b).map((text, i) => ({ k: ' ', old: a - shift + i, new: a + i, text, ctx: true })) }
  })
  return { ...f, hunks: [...f.hunks, ...extra].sort((x, y) => x.newStart - y.newStart) }
}

/**
 * Only the lines of `f` inside `ranges` (new side; old side for a deleted file), as hunks of their own: the sections the
 * spot-checks point at. A removed line goes with the line after it.
 */
export function excerpt(f: DiffFile, ranges: [number, number][]): DiffFile {
  const hunks: DiffHunk[] = []
  for (const h of f.hunks) {
    let o = h.oldStart
    let n = h.newStart
    let run: DiffHunk | undefined
    for (const l of h.lines) {
      const p = f.status === 'deleted' ? o : n
      if (!ranges.some(([a, b]) => p >= a && p <= b)) run = undefined
      else {
        if (!run) hunks.push((run = { oldStart: o, oldCount: 0, newStart: n, header: h.header, lines: [] }))
        run.lines.push(l)
        if (l.k !== '+') run.oldCount++
      }
      if (l.k !== '+') o++
      if (l.k !== '-') n++
    }
  }
  return { ...f, hunks }
}

/** A whiteboard's view: shifted by x, y and scaled by k. */
export type View = { x: number; y: number; k: number }
/** Zoomed to `k` (10% to 800%) around the point cx, cy of the board, which stays where it is under the pointer. */
export function zoomAt(v: View, k: number, cx: number, cy: number): View {
  const n = Math.min(8, Math.max(0.1, k))
  return { k: n, x: cx - ((cx - v.x) * n) / v.k, y: cy - ((cy - v.y) * n) / v.k }
}

/** A file's Reviewed tick: its path (and a rename's source) and its version, so new changes to it come back unreviewed. */
export const fileKey = (f: DiffFile) => `f:${f.from ? `${f.from}→` : ''}${f.path}@${f.version}`

/** The diff's file for a path the agent wrote: the same, or one it's the end of (sync.ts for backend/sync.ts). */
export const findFile = (files: DiffFile[], path: string) =>
  files.find((f) => f.path === path) ?? files.find((f) => f.path.endsWith(`/${path.replace(/^\.?\//, '')}`))

/**
 * The review's body to start from: only line comments drafted on a commit that's no longer one of the PR's `shas` (a force-push:
 * their lines may be gone, so they can't go on lines). Empty otherwise: an approval can be just that.
 */
export function reviewBody(s: ReviewState, shas: string[] = []): string {
  const old = (s.drafts ?? []).filter((c) => !shas.includes(c.sha)).map((c) => `**${c.path}:${c.line}** (${c.sha.slice(0, 7)})\n${c.body.trim()}`)
  const asked = (s.questions ?? []).map((q) => `- ${q.trim()}`) // from the scorecard, with no line of the diff to go on
  return [asked.length ? `${t('## Questions')}\n${asked.join('\n')}` : '', old.length ? `${t('## Comments on an older commit')}\n${old.join('\n\n')}` : ''].filter(Boolean).join('\n\n')
}

/** Lines of the PR a question is about (picked in a diff, or a spot-check's), with `note` saying what they are. */
export interface Quote { path: string; from: number; to: number; text: string; note?: string }
/** A question to a PR's Ask chat: the whole PR unless it quotes lines, which go under the question (the title comes from its start). */
export const askText = (q: string, quote?: Quote) =>
  !quote ? q : `${q}\n\nAbout ${quote.path}:${quote.from}${quote.to > quote.from ? `-${quote.to}` : ''}${quote.note ? ` (${quote.note})` : ''}:\n\`\`\`\n${quote.text}\n\`\`\``

/**
 * The first path:line an answer cites that's a line of the PR's diff on its new side, where a review comment can go.
 * `root`: the chat's folder, taken off absolute paths (Codex cites those).
 */
export function citedLine(text: string, files: DiffFile[], root = ''): { path: string; line: number } | null {
  for (const [, p, l] of text.matchAll(/([\w@./-]+\.\w+):(\d+)/g)) {
    const f = findFile(files, root && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p)
    const line = Number(l)
    if (f && f.hunks.some((h) => h.lines.some((x) => x.k !== '-' && x.new === line))) return { path: f.path, line }
  }
  return null
}
