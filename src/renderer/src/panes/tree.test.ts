import { describe, it, expect } from 'vitest'
import { L, N, leaves, without, splitAt, addRight, swap, moveTo } from './tree'

describe('pane tree', () => {
  it('splits a leaf into a row, and joins a same-direction parent as a sibling', () => {
    let t = splitAt(L(1), 1, 'row', 2)
    expect(t).toEqual(N('row', [L(1), L(2)]))
    t = splitAt(t, 1, 'row', 3)
    expect(leaves(t)).toEqual([1, 3, 2])
    expect((t as any).sizes).toEqual([0.5, 0.5, 1])
  })

  it('nests when the direction differs', () => {
    const t = splitAt(N('row', [L(1), L(2)]), 2, 'col', 3)
    expect(t).toEqual(N('row', [L(1), N('col', [L(2), L(3)])]))
  })

  it('removing a pane collapses one-kid splits', () => {
    const t = N('row', [L(1), N('col', [L(2), L(3)])])
    expect(without(t, 3)).toEqual(N('row', [L(1), L(2)], [1, 1]))
    expect(without(without(t, 3), 2)).toEqual(L(1))
    expect(without(L(1), 1)).toBeNull()
  })

  it('adds to the right as a new half of the screen', () => {
    expect(addRight(N('row', [L(1), L(2)]), 3)).toEqual(N('row', [N('row', [L(1), L(2)]), L(3)]))
    expect(addRight(N('col', [L(1), L(2)]), 3)).toEqual(N('row', [N('col', [L(1), L(2)]), L(3)]))
    expect(addRight(null, 1)).toEqual(L(1))
  })

  it('drops a pane on a side of another, splitting it in half', () => {
    const t = N('row', [L(1), L(2), L(3)])
    expect(moveTo(t, 3, 1, 'bottom')).toEqual(N('row', [N('col', [L(1), L(3)]), L(2)], [1, 1]))
    expect(moveTo(t, 1, 2, 'left')).toEqual(N('row', [N('row', [L(1), L(2)]), L(3)], [1, 1]))
    expect(moveTo(N('row', [L(1), L(2)]), 2, 1, 'top')).toEqual(N('col', [L(2), L(1)]))
  })

  it('swaps two panes in place', () => {
    expect(leaves(swap(N('row', [L(1), N('col', [L(2), L(3)])]), 1, 3))).toEqual([3, 2, 1])
  })
})

describe('saved workspace', () => {
  it('keeps what is valid and drops what points at nothing', async () => {
    const { parseWs } = await import('../state/store')
    expect(parseWs(null)).toBeNull()
    expect(parseWs({ sessions: 'nope', panes: {} })).toBeNull()
    const w = parseWs({
      cur: 'gone',
      nextSid: 2,
      panes: { 1: { sid: 1, kind: 'shell', name: 'zsh', color: '--new', ptyId: 'pty1' }, 2: { sid: 2, kind: 'bogus' } },
      sessions: [
        { id: 'a', name: 'S', panes: [1, 2, 9], tree: { dir: 'row', kids: [{ sid: 1 }, { sid: 2 }], sizes: [1, 1] }, focus: 2 },
        { id: 'b', name: 'T', panes: [], tree: { dir: 'diagonal' }, focus: null },
        { name: 'no id' },
      ],
    })!
    expect(w.sessions.map((s) => s.id)).toEqual(['a', 'b'])
    expect(w.sessions[0]).toMatchObject({ panes: [1], tree: { sid: 1 }, focus: 1 })
    expect(w.sessions[1].tree).toBeNull()
    expect(w.cur).toBe('a')
    expect(w.nextSid).toBe(2)
  })
})
