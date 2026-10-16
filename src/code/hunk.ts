/** A change as Monaco's dirty diff reports it: line numbers, 1-based; an end of 0 means that side has no lines (an add or a delete). */
export interface Hunk { originalStartLineNumber: number; originalEndLineNumber: number; modifiedStartLineNumber: number; modifiedEndLineNumber: number }

/** Where a side's lines sit: how many lines come before the hunk, and how many it has. */
const span = (start: number, end: number) => (end === 0 ? { at: start, n: 0 } : { at: start - 1, n: end - start + 1 })
const origSpan = (c: Hunk) => span(c.originalStartLineNumber, c.originalEndLineNumber)
const modSpan = (c: Hunk) => span(c.modifiedStartLineNumber, c.modifiedEndLineNumber)

/** The index text with only this change applied: the lines the file has now where the hunk was. */
export function applyHunk(indexText: string, modelText: string, c: Hunk): string {
  const a = indexText.split('\n')
  const b = modelText.split('\n')
  const o = origSpan(c)
  const m = modSpan(c)
  return [...a.slice(0, o.at), ...b.slice(m.at, m.at + m.n), ...a.slice(o.at + o.n)].join('\n')
}

/**
 * The edit that puts the index's lines back over the hunk: whole lines from the start of one to the start of the next.
 * A hunk at the end of a file has no next line (`lines`: the file's line count, `endCol`: a line's last column), so it runs from the end of the line before it.
 */
export function revertEdit(indexText: string, c: Hunk, lines = Infinity, endCol: (line: number) => number = () => 1) {
  const o = origSpan(c)
  const m = modSpan(c)
  const back = indexText.split('\n').slice(o.at, o.at + o.n)
  if (m.at + m.n < lines) return { startLineNumber: m.at + 1, startColumn: 1, endLineNumber: m.at + m.n + 1, endColumn: 1, text: back.map((l) => l + '\n').join('') }
  const text = back.join('\n')
  return m.at
    ? { startLineNumber: m.at, startColumn: endCol(m.at), endLineNumber: lines, endColumn: endCol(lines), text: back.length ? '\n' + text : '' }
    : { startLineNumber: 1, startColumn: 1, endLineNumber: lines, endColumn: endCol(lines), text }
}
