import { describe, it, expect } from 'vitest'
import { applyHunk, revertEdit } from './hunk'

const idx = 'a\nb\nc\nd\n'
describe('applyHunk', () => {
  it('stages a modify', () => expect(applyHunk(idx, 'a\nB\nc\nd\n', { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 })).toBe('a\nB\nc\nd\n'))
  it('stages an add and leaves other edits out', () =>
    expect(applyHunk(idx, 'a\nb\nNEW\nc\nX\nd\n', { originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 })).toBe('a\nb\nNEW\nc\nd\n'))
  it('stages a delete', () => expect(applyHunk(idx, 'a\nc\nd\n', { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 1, modifiedEndLineNumber: 0 })).toBe('a\nc\nd\n'))
})
describe('revertEdit', () => {
  it('puts the old lines back over a modify, drops an add, restores a delete', () => {
    expect(revertEdit(idx, { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 })).toEqual({ startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 1, text: 'b\n' })
    expect(revertEdit(idx, { originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 }).text).toBe('')
    expect(revertEdit(idx, { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 1, modifiedEndLineNumber: 0 })).toEqual({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1, text: 'b\n' })
  })
  it('at the end of a file without a final newline, adds none and splits no line', () => {
    const lines = (s: string) => s.split('\n')
    const apply = (model: string, r: ReturnType<typeof revertEdit>) => {
      const ls = lines(model)
      const off = (l: number, c: number) => ls.slice(0, l - 1).reduce((n, x) => n + x.length + 1, 0) + c - 1
      return model.slice(0, off(r.startLineNumber, r.startColumn)) + r.text + model.slice(off(r.endLineNumber, r.endColumn))
    }
    const revert = (index: string, model: string, h: Parameters<typeof revertEdit>[1]) => apply(model, revertEdit(index, h, lines(model).length, (l) => lines(model)[l - 1].length + 1))
    expect(revert('a\nb\nX', 'a\nb\nc', { originalStartLineNumber: 3, originalEndLineNumber: 3, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 })).toBe('a\nb\nX')
    expect(revert('a\nb\nc', 'a\nb', { originalStartLineNumber: 3, originalEndLineNumber: 3, modifiedStartLineNumber: 2, modifiedEndLineNumber: 0 })).toBe('a\nb\nc')
    expect(revert('a\nb', 'a\nb\nNEW', { originalStartLineNumber: 2, originalEndLineNumber: 0, modifiedStartLineNumber: 3, modifiedEndLineNumber: 3 })).toBe('a\nb')
    expect(revert('y', 'x', { originalStartLineNumber: 1, originalEndLineNumber: 1, modifiedStartLineNumber: 1, modifiedEndLineNumber: 1 })).toBe('y')
    expect(revert(idx, 'a\nB\nc\nd\n', { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 })).toBe(idx)
  })
})
