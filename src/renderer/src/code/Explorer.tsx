import { useEffect, useRef, useState } from 'react'
import { call } from '../api'
import { useApp, toast } from '../state/store'
import { openMenu, confirmDlg } from '../ui'
import { useCode, upd, openFile, bumpTree, rel, closeTab, pc } from './codeStore'
import type { DirEntry } from '../../../shared/types'
import { FileIcon } from '../look'

const NONE: Record<string, boolean> = {}

type Edit = { kind: 'new-file' | 'new-dir'; parent: string } | { kind: 'rename'; path: string } | null

function NameInput({ initial, depth, onDone }: { initial: string; depth: number; onDone: (name: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.focus()
    const dot = initial.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : initial.length)
  }, [])
  return (
    <input ref={ref} className="fl-input" defaultValue={initial} style={{ marginLeft: 16 + depth * 12 }} aria-label="Name"
      onKeyDown={(e) => { if (e.key === 'Enter') onDone(e.currentTarget.value.trim() || null); if (e.key === 'Escape') onDone(null) }}
      onBlur={(e) => onDone(e.currentTarget.value.trim() || null)} />
  )
}

function Dir({ pid, dir, depth, edit, setEdit, badges }: { pid: string; dir: string; depth: number; edit: Edit; setEdit: (e: Edit) => void; badges: Map<string, string> }) {
  const [items, setItems] = useState<DirEntry[] | null>(null)
  const rev = useCode((s) => s.treeRev)
  const expanded = useCode((s) => s.byProject[pid]?.expanded ?? NONE)
  const active = useCode((s) => s.byProject[pid]?.active)
  useEffect(() => {
    call('fs:list', pid, dir).then(setItems).catch(() => setItems([]))
  }, [pid, dir, rev])
  if (!items) return null

  const toggle = (p: string) => upd(pid, (c) => ({ ...c, expanded: { ...c.expanded, [p]: !c.expanded[p] } }))
  const commit = async (name: string | null) => {
    const e = edit
    setEdit(null)
    if (!name || !e) return
    try {
      if (e.kind === 'rename') {
        const to = e.path.slice(0, e.path.lastIndexOf('/') + 1) + name
        if (to === e.path) return
        await call('fs:rename', pid, e.path, to)
        pc(pid).tabs.filter((t) => t.path === e.path).forEach((t) => closeTab(pid, t.key, true))
      } else {
        const path = `${e.parent}/${name}`
        await call('fs:create', pid, path, e.kind === 'new-dir')
        if (e.kind === 'new-file') openFile(pid, path)
      }
      bumpTree()
    } catch (err: any) {
      toast(err?.message ?? 'That did not work')
    }
  }
  const menu = (ev: React.MouseEvent, it: DirEntry) => {
    ev.preventDefault()
    ev.stopPropagation()
    const parent = it.dir ? it.path : it.path.slice(0, it.path.lastIndexOf('/'))
    const expand = () => it.dir && upd(pid, (c) => ({ ...c, expanded: { ...c.expanded, [it.path]: true } }))
    openMenu(ev.clientX, ev.clientY, [
      ...(it.dir ? [] : [{ icon: '↗', label: 'Open', onClick: () => openFile(pid, it.path) }, { icon: '±', label: 'Open changes', onClick: () => openFile(pid, it.path, { kind: 'diff' }) }, { sep: true }]),
      { icon: '+', label: 'New file…', onClick: () => { expand(); setEdit({ kind: 'new-file', parent }) } },
      { icon: '▸', label: 'New folder…', onClick: () => { expand(); setEdit({ kind: 'new-dir', parent }) } },
      { sep: true },
      { icon: '✎', label: 'Rename…', onClick: () => setEdit({ kind: 'rename', path: it.path }) },
      { icon: '⧉', label: 'Copy path', onClick: () => navigator.clipboard.writeText(it.path).then(() => toast('Copied path')) },
      { icon: '⧉', label: 'Copy relative path', onClick: () => navigator.clipboard.writeText(rel(pid, it.path)).then(() => toast('Copied relative path')) },
      { icon: '◰', label: 'Reveal in Finder', onClick: () => call('fs:reveal', pid, it.path) },
      { sep: true },
      { icon: '×', label: 'Move to Trash', danger: true, onClick: () => confirmDlg({ title: `Move ${it.name} to the Trash?`, body: 'You can put it back from the Trash in Finder.', yes: 'Move to Trash', onYes: async () => { await call('fs:trash', pid, it.path); pc(pid).tabs.filter((t) => t.path === it.path || t.path.startsWith(it.path + '/')).forEach((t) => closeTab(pid, t.key, true)); bumpTree() } }) },
    ])
  }

  const creatingHere = edit && edit.kind !== 'rename' && edit.parent === dir
  return (
    <>
      {creatingHere && <NameInput initial="" depth={depth} onDone={commit} />}
      {items.map((it) => {
        const badge = it.dir ? ([...badges.keys()].some((k) => k.startsWith(it.path + '/')) ? '●' : '') : badges.get(it.path)
        if (edit?.kind === 'rename' && edit.path === it.path) return <NameInput key={it.path} initial={it.name} depth={depth} onDone={commit} />
        const isActive = active === `file:${it.path}` || active === `diff:${it.path}`
        return (
          <div key={it.path}>
            <button className={`fl${isActive ? ' on' : ''}`} style={{ paddingLeft: 6 + depth * 12 }} title={rel(pid, it.path)} data-path={it.path}
              onClick={() => (it.dir ? toggle(it.path) : openFile(pid, it.path, { preview: true }))}
              onDoubleClick={() => !it.dir && openFile(pid, it.path)}
              onContextMenu={(e) => menu(e, it)}>
              <span className="tw">{it.dir ? (expanded[it.path] ? '▾' : '▸') : ''}</span>
              <FileIcon name={it.name} dir={it.dir} open={!!expanded[it.path]} />
              <span className="nm">{it.name}</span>
              {badge && <span className={`gs ${badge === '●' ? 'M' : badge}`}>{badge}</span>}
            </button>
            {it.dir && expanded[it.path] && <Dir pid={pid} dir={it.path} depth={depth + 1} edit={edit} setEdit={setEdit} badges={badges} />}
          </div>
        )
      })}
    </>
  )
}

export function Explorer({ pid }: { pid: string }) {
  const project = useApp((s) => s.projects.find((p) => p.id === pid))!
  const git = useApp((s) => s.git[pid])
  const active = useCode((s) => s.byProject[pid]?.active)
  const changesOpen = useCode((s) => !!s.byProject[pid]?.changesOpen)
  const [edit, setEdit] = useState<Edit>(null)
  const badges = new Map((git?.files ?? []).map((f) => [`${project.path}/${f.path}`, f.code]))

  // Follow the active file: open its folders and scroll it into view.
  useEffect(() => {
    const path = active?.slice(active.indexOf(':') + 1)
    if (!path?.startsWith(project.path + '/')) return
    const parts = path.slice(project.path.length + 1).split('/').slice(0, -1)
    const dirs = parts.map((_, i) => `${project.path}/${parts.slice(0, i + 1).join('/')}`)
    upd(pid, (c) => (dirs.every((d) => c.expanded[d]) ? c : { ...c, expanded: { ...c.expanded, ...Object.fromEntries(dirs.map((d) => [d, true])) } }))
    setTimeout(() => document.querySelector(`.side .fl[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'nearest' }), 120)
  }, [active])

  return (
    <div className="explorer" onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, [
      { icon: '+', label: 'New file…', onClick: () => setEdit({ kind: 'new-file', parent: project.path }) },
      { icon: '▸', label: 'New folder…', onClick: () => setEdit({ kind: 'new-dir', parent: project.path }) },
    ]) }}>
      <div className="sidehead">
        <span>{project.name}</span>
        <span className="grow" />
        <button className="pa" title="New file" onClick={() => setEdit({ kind: 'new-file', parent: project.path })}>+</button>
        <button className="pa" title="Refresh" onClick={bumpTree}>↻</button>
        <button className="pa" title="Collapse folders" onClick={() => upd(pid, (c) => ({ ...c, expanded: {} }))}>⊟</button>
      </div>
      <Dir pid={pid} dir={project.path} depth={0} edit={edit} setEdit={setEdit} badges={badges} />
      {!!git?.files.length && (
        <>
          <button className="sidehead fold" style={{ marginTop: 12 }} aria-expanded={changesOpen} onClick={() => upd(pid, (c) => ({ ...c, changesOpen: !c.changesOpen }))}>
            <span className="tw">{changesOpen ? '▾' : '▸'}</span><span>Changes · {git.files.length}</span>
          </button>
          {changesOpen && git.files.map((x) => (
            <button key={x.path} className="fl" title="Open the diff against HEAD" onClick={() => openFile(pid, `${project.path}/${x.path}`, { kind: 'diff', preview: true })} onDoubleClick={() => openFile(pid, `${project.path}/${x.path}`, { kind: 'diff' })}>
              <span className={`gs ${x.code}`} style={{ marginLeft: 0, width: 12 }}>{x.code}</span>
              <FileIcon name={x.path.split('/').pop()!} />
              <span className="nm">{x.path}</span>
            </button>
          ))}
        </>
      )}
    </div>
  )
}
