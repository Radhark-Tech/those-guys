import { useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { call } from '../api'
import type { MenuItem } from '../ui'
import { disposeTerm, getTerm, peekTerm, markCodeTerm } from '../panes/terms'
import { pc, upd, pathOf, onProjectDispose, useCode, type ProjectCode, type Term } from './codeStore'
import { Ci, Ib } from './Ci'
import { fsProvider, monaco } from './vscode'
import { t } from '../../shared/i18n'

/* The Code panel's terminals: private shells per project (not part of any session), in groups split side by side. */

const useTitles = create<Record<string, string>>(() => ({})) // what each shell says it runs (OSC title), by pty id
const titled = new Set<string>()
const checked = new Set<string>() // projects whose saved shells were checked against the running ones this launch
const checking = new Map<string, Promise<void>>()

const all = (p: ProjectCode) => (p.terms ?? []).flat()

onProjectDispose((pid) => {
  const p = useCode.getState().byProject[pid] // not pc(): that would load a closed project back
  if (p) all(p).forEach((x) => (call('pty:kill', x.id).catch(() => {}), disposeTerm(x.id)))
  checked.delete(pid)
})

/** A new shell in the panel: in a group of its own, or beside `nextTo` in that one's group. `quiet`: leave the panel on the view it shows. */
export async function newTerm(pid: string, o: { cmd?: string; nextTo?: string; quiet?: boolean } = {}) {
  const id = await call('pty:create', pid, o.cmd)
  const term: Term = o.cmd ? { id, cmd: o.cmd } : { id }
  upd(pid, (p) => {
    const gs = p.terms ?? []
    const gi = o.nextTo ? gs.findIndex((g) => g.some((x) => x.id === o.nextTo)) : -1
    const terms = gi < 0 ? [...gs, [term]] : gs.map((g, i) => {
      if (i !== gi) return g
      const j = g.findIndex((x) => x.id === o.nextTo) + 1
      return [...g.slice(0, j), term, ...g.slice(j)]
    })
    return o.quiet ? { ...p, terms, termAt: id } : { ...p, terms, termAt: id, termOpen: true, panel: 'term' }
  })
  if (!o.quiet) setTimeout(() => peekTerm(id)?.term.focus(), 50)
}

const drop = (pid: string, ids: string[]) => upd(pid, (p) => {
  const terms = (p.terms ?? []).map((g) => g.filter((x) => !ids.includes(x.id))).filter((g) => g.length)
  const left = terms.flat()
  return { ...p, terms, termAt: left.some((x) => x.id === p.termAt) ? p.termAt : left.at(-1)?.id, ...(!left.length && { termOpen: false }) } // like VS Code: the last one gone hides the panel
})

export function killTerm(pid: string, id = pc(pid).termAt) {
  if (!id) return
  call('pty:kill', id).catch(() => {})
  disposeTerm(id)
  drop(pid, [id])
}

export const splitTerm = (pid: string) => newTerm(pid, { nextTo: pc(pid).termAt })

/** Bring back saved shells that are gone (the app restarted) where they were, with their output, as plain shells; open one when there are none. */
function ensureTerms(pid: string) {
  if (!checking.has(pid)) checking.set(pid, (async () => {
    if (!checked.has(pid)) {
      const ids = all(pc(pid)).map((x) => x.id)
      const alive = await Promise.all(ids.map((id) => call('pty:alive', id).catch(() => false)))
      const dead = ids.filter((_, i) => !alive[i])
      dead.forEach(disposeTerm)
      const now = new Map(await Promise.all(dead.map(async (id) => [id, await call('pty:create', pid, undefined, id).catch(() => '')] as const)))
      const swap = (x: Term): Term[] => (!now.has(x.id) ? [x] : now.get(x.id) ? [{ id: now.get(x.id)! }] : [])
      if (dead.length) upd(pid, (p) => ({ ...p, terms: (p.terms ?? []).map((g) => g.flatMap(swap)).filter((g) => g.length), termAt: (p.termAt && now.get(p.termAt)) || p.termAt }))
      checked.add(pid)
    }
    if (!all(pc(pid)).length) await newTerm(pid, { quiet: pc(pid).panel !== 'term' }) // the panel open on Problems stays there
  })().finally(() => checking.delete(pid)))
  return checking.get(pid)!
}

/** package.json's scripts, each run with the repo's package manager in a new terminal. */
export async function scriptItems(pid: string): Promise<MenuItem[]> {
  try {
    const pkg = JSON.parse(new TextDecoder().decode(await fsProvider.readFile(monaco.Uri.file(`${pathOf(pid)}/package.json`))))
    const names = Object.keys(pkg.scripts ?? {})
    if (!names.length) throw 0
    const files = (await call('fs:list', pid)).map((e) => e.name)
    const pm = files.some((f) => f.startsWith('bun.lock')) ? 'bun' : files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn' : 'npm'
    return [{ heading: t('Run script') }, ...names.map((n) => ({ label: n, kbd: pm, onClick: () => newTerm(pid, { cmd: `${pm} run ${/^[\w:.@/-]+$/.test(n) ? n : JSON.stringify(n)}` }) }))]
  } catch {
    return [{ label: t('No package.json scripts'), disabled: true }]
  }
}

function TermHost({ pid, id, on }: { pid: string; id: string; on: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const e = getTerm(id)
    markCodeTerm(id)
    host.current!.appendChild(e.el)
    e.onExit = () => drop(pid, [id]) // the shell ended (exit): it leaves the list
    if (!titled.has(id)) {
      titled.add(id)
      e.term.onTitleChange((s) => useTitles.setState({ [id]: s }))
    }
    const ro = new ResizeObserver(() => { try { e.fit.fit() } catch {} })
    ro.observe(host.current!)
    return () => ro.disconnect()
  }, [pid, id])
  const focus = () => pc(pid).termAt !== id && upd(pid, (p) => ({ ...p, termAt: id }))
  return <div className="termhost" data-on={on || undefined} ref={host} onFocusCapture={focus} onMouseDown={focus} />
}

/** The Terminal view: the focused group's shells side by side, and every terminal in a list on the right. */
export function Terminals({ pid, c }: { pid: string; c: ProjectCode }) {
  const gs = c.terms ?? []
  const titles = useTitles()
  const [, redraw] = useState(0)
  const none = !gs.length
  useEffect(() => { if (none || !checked.has(pid)) void ensureTerms(pid).then(() => redraw((n) => n + 1)) }, [pid, none])
  if (!checked.has(pid)) return <div className="cterms" />
  const cur = gs.find((g) => g.some((x) => x.id === c.termAt)) ?? gs.at(-1) ?? []
  const name = (x: Term) => x.cmd ?? titles[x.id] ?? t('Terminal')
  const pick = (id: string) => (upd(pid, (p) => ({ ...p, termAt: id })), setTimeout(() => peekTerm(id)?.term.focus(), 0))
  const tree = (g: Term[], i: number) => (g.length < 2 ? '' : i === 0 ? '┌' : i === g.length - 1 ? '└' : '├')
  return (
    <div className="cterms">
      <div className="tsplit">{cur.map((x) => <TermHost key={x.id} pid={pid} id={x.id} on={cur.length > 1 && x.id === c.termAt} />)}</div>
      {all(c).length > 1 && (
        <div className="tlist">
          {gs.map((g) => g.map((x, i) => (
            <div key={x.id} className="tl" role="button" aria-selected={x.id === c.termAt} onClick={() => pick(x.id)}>
              <span className="tree">{tree(g, i)}</span><Ci name="terminal" /><span className="nm">{name(x)}</span>
              {x.cmd && <span className="st" title={t('Running {cmd}', { cmd: x.cmd })} />}
              <span className="rh" onClick={(e) => e.stopPropagation()}>
                <Ib icon="split-horizontal" title={t('Split terminal')} onClick={() => newTerm(pid, { nextTo: x.id })} />
                <Ib icon="trash" title={t('Kill terminal')} onClick={() => killTerm(pid, x.id)} />
              </span>
            </div>
          )))}
        </div>
      )}
    </div>
  )
}
