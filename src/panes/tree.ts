// The pane layout: an n-ary split tree. A leaf holds a pane id; a split holds kids and their sizes.
export type Leaf = { sid: number }
export type Split = { dir: 'row' | 'col'; kids: Node[]; sizes: number[] }
export type Node = Leaf | Split

export const L = (sid: number): Leaf => ({ sid })
export const N = (dir: Split['dir'], kids: Node[], sizes?: number[]): Split => ({ dir, kids, sizes: sizes ?? kids.map(() => 1) })
export const isLeaf = (n: Node): n is Leaf => 'sid' in n

/** Is this (saved, untrusted) value a pane tree? */
export const isNode = (n: any): n is Node =>
  !!n && typeof n === 'object' &&
  (typeof n.sid === 'number' ||
    ((n.dir === 'row' || n.dir === 'col') && Array.isArray(n.kids) && Array.isArray(n.sizes) && n.kids.length === n.sizes.length && n.kids.every(isNode) && n.sizes.every((x: unknown) => typeof x === 'number')))

export const leaves = (n: Node | null): number[] => (!n ? [] : isLeaf(n) ? [n.sid] : n.kids.flatMap(leaves))

/** Remove a pane; a split left with one kid collapses into that kid. */
export function without(n: Node | null, sid: number): Node | null {
  if (!n) return null
  if (isLeaf(n)) return n.sid === sid ? null : n
  const kids: Node[] = []
  const sizes: number[] = []
  n.kids.forEach((k, i) => {
    const r = without(k, sid)
    if (r) {
      kids.push(r)
      sizes.push(n.sizes[i])
    }
  })
  if (!kids.length) return null
  if (kids.length === 1) return kids[0]
  return { ...n, kids, sizes }
}

/** Put `id` next to `sid`. Same direction as the parent: become a sibling; otherwise nest a new split. */
export function splitAt(n: Node, sid: number, dir: Split['dir'], id: number): Node {
  if (isLeaf(n)) return n.sid === sid ? N(dir, [n, L(id)]) : n
  const i = n.kids.findIndex((k) => isLeaf(k) && k.sid === sid)
  if (i >= 0 && n.dir === dir) {
    const half = n.sizes[i] / 2
    const kids = [...n.kids]
    const sizes = [...n.sizes]
    kids.splice(i + 1, 0, L(id))
    sizes.splice(i, 1, half, half)
    return { ...n, kids, sizes }
  }
  return { ...n, kids: n.kids.map((k) => splitAt(k, sid, dir, id)) }
}

/** Add a pane at the far right, taking half the screen: the old layout on the left, the new pane on the right. */
export const addRight = (n: Node | null, id: number): Node => (n ? N('row', [n, L(id)]) : L(id))

export const mapLeaves = (n: Node, f: (l: Leaf) => Node): Node => (isLeaf(n) ? f(n) : { ...n, kids: n.kids.map((k) => mapLeaves(k, f)) })
export const swap = (n: Node, a: number, b: number) => mapLeaves(n, (l) => (l.sid === a ? L(b) : l.sid === b ? L(a) : l))
export const replace = (n: Node, sid: number, r: Node) => mapLeaves(n, (l) => (l.sid === sid ? r : l))

/** Set sizes of the split found by path (indexes from the root). */
export function setSizes(n: Node, path: number[], sizes: number[]): Node {
  if (isLeaf(n)) return n
  if (!path.length) return { ...n, sizes }
  const [i, ...rest] = path
  return { ...n, kids: n.kids.map((k, j) => (j === i ? setSizes(k, rest, sizes) : k)) }
}

export type Side = 'left' | 'right' | 'top' | 'bottom'

/** Drag pane `a` onto a side of pane `b`: `b` splits in half and `a` takes that side. */
export function moveTo(n: Node, a: number, b: number, side: Side): Node {
  const rest = without(n, a)
  if (!rest || a === b) return n
  const first = side === 'left' || side === 'top'
  return replace(rest, b, N(side === 'left' || side === 'right' ? 'row' : 'col', first ? [L(a), L(b)] : [L(b), L(a)]))
}
