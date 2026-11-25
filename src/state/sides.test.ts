import { describe, it, expect } from 'vitest'
import { treeOf } from '../../shared/types'
import { codePid, codeTrees, reconcile, tabsOf, sideSid, sideSession, type AppState, type Side, type Workspace } from './store'

const st = (sides: Omit<Side, 'id'>[], focus = 0, ws: Record<string, Workspace> = {}) =>
  ({ sides: sides.map((s, id) => ({ ...s, id })), focus, active: sides[focus].pid, view: sides[focus].view, ws }) as AppState
const pr = { repo: 'o/r', number: 1, dir: '/tmp/r' }
const sess = (id: string) => ({ id, name: id, panes: [], tree: null, focus: null })
const wsOf = (cur: string, ...ids: string[]) => ({ sessions: ids.map(sess), cur, nextSid: 1, panes: {} }) as Workspace

describe('split sides', () => {
  it('mirrors active/view from the focused side', () => {
    const r = reconcile(st([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'code' }]), { focus: 1 })
    expect(r).toMatchObject({ active: 'b', view: 'code' })
  })

  it('writes active/view into the focused side, its project joining its strip', () => {
    const r = reconcile(st([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'code' }], 1), { active: 'c', view: 'review' })
    expect(r.sides).toMatchObject([{ id: 0, pid: 'a', view: 'sessions' }, { id: 1, pid: 'c', view: 'review', tabs: ['c'] }]) // same side, same id
  })

  it('drops the PR once the side leaves Code', () => {
    expect(reconcile(st([{ pid: 'a', view: 'code', pr }]), { active: 'a' }).sides![0].pr).toBe(pr)
    expect(reconcile(st([{ pid: 'a', view: 'code', pr }]), { active: 'b' }).sides![0].pr).toBeUndefined()
    expect(reconcile(st([{ pid: 'a', view: 'code', pr }]), { view: 'sessions' }).sides![0].pr).toBeUndefined()
  })

  it('Code comes back to the worktree it was on, after another view or another project', () => {
    codeTrees.set('a', '/tmp/w')
    expect(reconcile(st([{ pid: 'a', view: 'sessions' }]), { view: 'code' }).sides![0].tree).toBe('/tmp/w')
    expect(reconcile(st([{ pid: 'b', view: 'code' }]), { active: 'a' }).sides![0].tree).toBe('/tmp/w')
    expect(reconcile(st([{ pid: 'a', view: 'code', tree: '/tmp/w' }]), { active: 'b' }).sides![0].tree).toBeUndefined()
    codeTrees.delete('a') // back on the project folder, or the worktree removed
    expect(reconcile(st([{ pid: 'a', view: 'sessions' }]), { view: 'code' }).sides![0].tree).toBeUndefined()
  })

  it('drops the worktree once the side leaves Code, and Code runs under its id', () => {
    expect(reconcile(st([{ pid: 'a', view: 'code', tree: '/tmp/w' }]), { active: 'a' }).sides![0].tree).toBe('/tmp/w')
    expect(reconcile(st([{ pid: 'a', view: 'code', tree: '/tmp/w' }]), { view: 'sessions' }).sides![0].tree).toBeUndefined()
    expect(codePid({ pid: 'a', tree: '/tmp/w' })).toBe('wt:a:/tmp/w')
    expect(treeOf('wt:a:C:/w')).toEqual(['a', 'C:/w'])
  })

  it('the other side gives up what the focused one now shows, back to its sessions', () => {
    let r = reconcile(st([{ pid: 'a', view: 'review' }, { pid: 'b', view: 'sessions' }], 1), { view: 'review' }) // one Review
    expect(r.sides).toMatchObject([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'review' }])
    r = reconcile(st([{ pid: 'a', view: 'code' }, { pid: 'b', view: 'sessions' }], 1), { active: 'a', view: 'code' }) // one Code per project
    expect(r.sides).toMatchObject([{ pid: 'a', view: 'sessions' }, { pid: 'a', view: 'code' }])
    r = reconcile(st([{ pid: 'a', view: 'code' }, { pid: 'b', view: 'sessions' }], 1), { view: 'code' }) // two projects' Code
    expect(r.sides).toMatchObject([{ view: 'code' }, { view: 'code' }])
    r = reconcile(st([{ pid: 'a', view: 'sessions' }, { pid: 'a', view: 'code' }], 1), { view: 'sessions' }) // one project's sessions on both
    expect(r.sides).toHaveLength(2)
  })

  it('two sides on one project: each its own session, the focused one is the project’s current', () => {
    const prev = st([{ pid: 'a', view: 'sessions', sid: 's1' }, { pid: 'a', view: 'sessions', sid: 's2' }], 0, { a: wsOf('s1', 's1', 's2') })
    const r = reconcile(prev, { focus: 1 })
    expect(r.ws!.a.cur).toBe('s2')
    expect(r.sides!.map((s) => s.sid)).toEqual(['s1', 's2'])
    const next = { ...prev, ...r } as AppState
    expect([sideSid(next, 0), sideSid(next, 1)]).toEqual(['s1', 's2'])
    // switching sessions on the focused side moves only its own
    const r2 = reconcile(next, { ws: { a: { ...next.ws.a, cur: 's3', sessions: [...next.ws.a.sessions, sess('s3')] } } })
    expect(r2.sides!.map((s) => s.sid)).toEqual(['s1', 's3'])
  })

  it('a full-state update writes its view, not the sides it copied', () => {
    const prev = st([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'sessions' }], 1)
    expect(reconcile(prev, { ...prev, view: 'code' })).toMatchObject({ view: 'code', sides: [{ view: 'sessions' }, { pid: 'b', view: 'code' }] })
  })

  it('the Console is one per window, and its sessions are its own workspace whatever project the side remembers', () => {
    const r = reconcile(st([{ pid: 'a', view: 'console' }, { pid: 'b', view: 'sessions' }], 1), { view: 'console' })
    expect(r.sides).toMatchObject([{ pid: 'a', view: 'sessions' }, { pid: 'b', view: 'console' }]) // the other side gives it up, like Review
    const shown = st([{ pid: 'a', view: 'console' }], 0, { a: wsOf('a1', 'a1'), console: wsOf('c2', 'c1', 'c2') })
    expect(sideSession(shown, 0)?.id).toBe('c2')
    expect(sideSession(st([{ pid: null, view: 'console' }], 0, { console: wsOf('c1', 'c1') }), 0)?.id).toBe('c1') // no project open at all
    expect(sideSid(st([{ pid: 'a', view: 'sessions' }], 0, { a: wsOf('a1', 'a1'), console: wsOf('c2', 'c2') }), 0)).toBe('a1') // other views are untouched
  })

  it('one side behaves as before', () => {
    const r = reconcile(st([{ pid: 'a', view: 'sessions' }]), { active: 'b', view: 'code', toast: 'x' })
    expect(r).toMatchObject({ active: 'b', view: 'code', toast: 'x', focus: 0, sides: [{ pid: 'b', view: 'code' }] })
    const p = { toast: 'y' }
    expect(reconcile(st([{ pid: 'a', view: 'sessions' }]), p)).toBe(p)
  })

  it('strips: all projects with one side; split, each its own and the first side the rest', () => {
    const projects = ['a', 'b', 'c'].map((id) => ({ id })) as AppState['projects']
    expect(tabsOf({ projects, sides: [{ id: 0, pid: 'a', view: 'sessions', tabs: ['a'] }] }, 0)).toEqual(['a', 'b', 'c'])
    const sides: Side[] = [{ id: 0, pid: 'a', view: 'sessions', tabs: ['a'] }, { id: 1, pid: 'b', view: 'sessions', tabs: ['b', 'gone'] }]
    expect([tabsOf({ projects, sides }, 0), tabsOf({ projects, sides }, 1)]).toEqual([['a', 'c'], ['b']])
  })
})

describe('bug: split side session overwritten', () => {
  it('a: one project on both sides (s1 | s2), the focused right side goes to Code: the left keeps s1', () => {
    const prev = st([{ pid: 'a', view: 'sessions', sid: 's1' }, { pid: 'a', view: 'sessions', sid: 's2' }], 1, { a: wsOf('s2', 's1', 's2') })
    const next = { ...prev, ...reconcile(prev, { view: 'code' }) } as AppState
    expect(sideSid(next, 0)).toBe('s1')
  })
})

describe('bug: background side sid points at deleted session', () => {
  it('closing the session the other side shows moves that side to a session that exists', () => {
    const prev = st([{ pid: 'a', view: 'sessions', sid: 's1' }, { pid: 'a', view: 'sessions', sid: 's2' }], 0, { a: wsOf('s1', 's1', 's2') })
    // closeSession(a, s2) from the focused side: s2 leaves the sessions, cur stays s1
    const next = { ...prev, ...reconcile(prev, { ws: { a: wsOf('s1', 's1') } }) } as AppState
    expect(sideSession(next, 1)).toBeDefined()
  })
})
