import { describe, it, expect } from 'vitest'
import { reconcile, type AppState, type Side } from './store'

const st = (sides: Omit<Side, 'id'>[], focus = 0) => ({ sides: sides.map((s, id) => ({ ...s, id })), focus, active: sides[focus].pid, view: sides[focus].view }) as AppState
const pr = { repo: 'o/r', number: 1, dir: '/tmp/r' }

describe('split sides', () => {
  it('mirrors active/view from the focused side', () => {
    const r = reconcile(st([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'code' }]), { focus: 1 })
    expect(r).toMatchObject({ active: 'b', view: 'code' })
  })

  it('writes active/view into the focused side', () => {
    const r = reconcile(st([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'code' }], 1), { active: 'c', view: 'review' })
    expect(r.sides).toEqual([{ id: 0, pid: 'a', view: 'sessions' }, { id: 1, pid: 'c', view: 'review' }]) // same side, same id
  })

  it('drops the PR once the side leaves Code', () => {
    expect(reconcile(st([{ pid: 'a', view: 'code', pr }]), { active: 'a' }).sides![0].pr).toBe(pr)
    expect(reconcile(st([{ pid: 'a', view: 'code', pr }]), { active: 'b' }).sides![0].pr).toBeUndefined()
    expect(reconcile(st([{ pid: 'a', view: 'code', pr }]), { view: 'sessions' }).sides![0].pr).toBeUndefined()
  })

  it('closes the other side showing the same', () => {
    let r = reconcile(st([{ pid: 'a', view: 'sessions' }, { pid: 'a', view: 'code' }], 1), { view: 'sessions' })
    expect(r).toMatchObject({ sides: [{ pid: 'a', view: 'sessions' }], focus: 0 })
    r = reconcile(st([{ pid: 'a', view: 'code' }, { pid: 'b', view: 'sessions' }], 1), { view: 'files' }) // one Code per window
    expect(r).toMatchObject({ sides: [{ pid: 'b', view: 'files' }], focus: 0, view: 'files' })
    r = reconcile(st([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'code' }], 1), { view: 'sessions' }) // another project's
    expect(r.sides).toHaveLength(2)
  })

  it('a full-state update writes its view, not the sides it copied', () => {
    const prev = st([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'sessions' }], 1)
    expect(reconcile(prev, { ...prev, view: 'code' })).toMatchObject({ view: 'code', sides: [{ view: 'sessions' }, { pid: 'b', view: 'code' }] })
  })

  it('one side behaves as before', () => {
    const r = reconcile(st([{ pid: 'a', view: 'sessions' }]), { active: 'b', view: 'code', toast: 'x' })
    expect(r).toMatchObject({ active: 'b', view: 'code', toast: 'x', focus: 0, sides: [{ pid: 'b', view: 'code' }] })
    const p = { toast: 'y' }
    expect(reconcile(st([{ pid: 'a', view: 'sessions' }]), p)).toBe(p)
  })
})
