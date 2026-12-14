import { hot } from '../shortcuts'
import { memo, useEffect, useRef, useState, type RefObject } from 'react'
import { call, OS, isWin, kbd, mod } from '../api'
import { useApp, toast, ago } from '../state/store'
import { openMenu, menuAt, confirmDlg } from '../ui'
import { useCode, upd, openFile, bumpTree, useTreeRev, rel, closeTab, pc, tabPath, renameFile, projectOf, revealInExplorer, openToSide, allTabs, focusGroup, saveAll, SECS, secOpen, toggleSec, dragFiles, dragTab, setClip, pasteFiles, type Group } from './codeStore'
import type { DirEntry } from '../../shared/types'
import type { Commit } from '../../shared/contracts'
import { FileIcon } from '../look'
import { Ci, Ib, SymIcon, type CiName } from './Ci'
import { useSymbols, symbolPath, type Sym } from './outline'
import { monaco, lastEditor } from './vscode'
import { t, dateLocale } from '../../shared/i18n'

const NONE: Record<string, boolean> = {}
const MIME = 'application/x-tg-paths'

// Shared by every row: selection, range anchor, drop highlight, clipboard.
type Ex = { root: RefObject<HTMLDivElement | null>; sel: Set<string>; setSel: (s: Set<string>) => void; anchor: RefObject<string>; drop: string | null; setDrop: (d: string | null) => void; moveInto: (e: React.DragEvent, dir: string) => void; errs: Map<string, number>; clip: (paths: string[], cut: boolean) => void; paste: (dir: string) => void }

/** The file picked with Select for Compare: the left side of the next Compare with Selected. */
let compareLeft = ''

function trash(pid: string, paths: string[], after: () => void) {
  confirmDlg({
    title: paths.length > 1 ? t('Move {n} items to the Trash?', { n: paths.length }) : t('Move {name} to the Trash?', { name: paths[0].split('/').pop()! }),
    body: isWin ? t('You can put it back from the Recycle Bin.') : t('You can put it back from the Trash in Finder.'),
    yes: t('Move to Trash'),
    onYes: async () => {
      for (const p of paths) {
        try {
          await call('fs:trash', pid, p)
        } catch (err: any) {
          toast(err?.message ?? t('That did not work'))
          break
        }
        allTabs(pc(pid)).filter((x) => x.path === p || x.path.startsWith(p + '/')).forEach((x) => closeTab(pid, x.key, true))
      }
      after()
      bumpTree(pid)
    },
  })
}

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
    <input ref={ref} className="fl-input" defaultValue={initial} style={{ marginLeft: 16 + depth * 12 }} aria-label={t('Name')}
      onKeyDown={(e) => { if (e.key === 'Enter') onDone(e.currentTarget.value.trim() || null); if (e.key === 'Escape') onDone(null) }}
      onBlur={(e) => onDone(e.currentTarget.value.trim() || null)} />
  )
}

function Dir({ pid, dir, depth, edit, setEdit, badges, ex }: { pid: string; dir: string; depth: number; edit: Edit; setEdit: (e: Edit) => void; badges: Map<string, string>; ex: Ex }) {
  const [items, setItems] = useState<DirEntry[] | null>(null)
  const rev = useTreeRev(pid)
  const expanded = useCode((s) => s.byProject[pid]?.expanded ?? NONE)
  const activePath = useCode((s) => s.byProject[pid]?.tabs.find((t) => t.key === s.byProject[pid].active)?.path)
  const all = useCode((s) => !!s.byProject[pid]?.showAll)
  const cut = useCode((s) => (s.clip?.cut ? s.clip.items : null))
  useEffect(() => {
    call('fs:list', pid, dir, all).then(setItems).catch(() => setItems([]))
  }, [pid, dir, rev, all])
  if (!items) return null

  const toggle = (p: string) => upd(pid, (c) => ({ ...c, expanded: { ...c.expanded, [p]: !c.expanded[p] } }))
  const commit = async (name: string | null) => {
    const e = edit
    setEdit(null)
    if (!name || !e) return
    try {
      if (e.kind === 'rename') {
        const to = e.path.slice(0, e.path.lastIndexOf('/') + 1) + name
        if (to !== e.path) await renameFile(pid, e.path, to)
        return
      }
      const path = `${e.parent}/${name}`
      await call('fs:create', pid, path, e.kind === 'new-dir')
      if (e.kind === 'new-file') openFile(pid, path)
      bumpTree(pid)
    } catch (err: any) {
      toast(err?.message ?? t('That did not work'))
    }
  }
  const menu = (ev: React.MouseEvent, it: DirEntry) => {
    ev.preventDefault()
    ev.stopPropagation()
    if (!ex.sel.has(it.path)) ex.setSel(new Set([it.path]))
    const parent = it.dir ? it.path : it.path.slice(0, it.path.lastIndexOf('/'))
    const clip = (paths: string[]) => [
      { icon: <span className="cdi" />, label: t('Cut'), kbd: kbd('⌘X'), onClick: () => ex.clip(paths, true) },
      { icon: <Ci name="copy" />, label: t('Copy'), kbd: kbd('⌘C'), onClick: () => ex.clip(paths, false) },
      ...(useCode.getState().clip ? [{ icon: <Ci name="clippy" />, label: t('Paste'), kbd: kbd('⌘V'), onClick: () => ex.paste(parent) }] : []),
      { sep: true },
    ]
    if (ex.sel.has(it.path) && ex.sel.size > 1) {
      const paths = [...ex.sel]
      const files = paths.filter((p) => !isDirRow(ex.root, p))
      return openMenu(ev.clientX, ev.clientY, [
        ...(paths.length === 2 && files.length === 2 ? [{ icon: <Ci name="diff" />, label: t('Compare Selected'), onClick: () => openFile(pid, paths[1], { kind: 'compare', ref: paths[0] }) }, { sep: true }] : []),
        ...clip(paths),
        { icon: <Ci name="trash" />, label: t('Move {n} items to Trash', { n: paths.length }), danger: true, onClick: () => trash(pid, paths, () => ex.setSel(new Set())) },
      ])
    }
    const expand = () => it.dir && upd(pid, (c) => ({ ...c, expanded: { ...c.expanded, [it.path]: true } }))
    const left = compareLeft
    openMenu(ev.clientX, ev.clientY, [
      ...(it.dir ? [] : [
        { icon: <Ci name="go-to-file" />, label: t('Open'), onClick: () => openFile(pid, it.path) },
        { icon: <Ci name="diff" />, label: t('Open changes'), onClick: () => openFile(pid, it.path, { kind: 'diff' }) },
        { sep: true },
        { icon: <Ci name="git-compare" />, label: t('Select for Compare'), onClick: () => (compareLeft = it.path) },
        ...(left && left !== it.path ? [{ icon: <Ci name="diff" />, label: t('Compare with Selected'), onClick: () => openFile(pid, it.path, { kind: 'compare', ref: left }) }] : []),
        { sep: true },
      ]),
      { icon: <Ci name="new-file" />, label: t('New file…'), onClick: () => { expand(); setEdit({ kind: 'new-file', parent }) } },
      { icon: <Ci name="new-folder" />, label: t('New folder…'), onClick: () => { expand(); setEdit({ kind: 'new-dir', parent }) } },
      { sep: true },
      ...clip([it.path]),
      { icon: <Ci name="edit" />, label: t('Rename…'), onClick: () => setEdit({ kind: 'rename', path: it.path }) },
      { icon: <Ci name="copy" />, label: t('Copy path'), onClick: () => navigator.clipboard.writeText(it.path).then(() => toast(t('Copied path'))) },
      { icon: <Ci name="copy" />, label: t('Copy relative path'), onClick: () => navigator.clipboard.writeText(rel(pid, it.path)).then(() => toast(t('Copied relative path'))) },
      { icon: <Ci name="folder-opened" />, label: t('Reveal in {app}', { app: OS.files }), onClick: () => call('fs:reveal', pid, it.path) },
      { sep: true },
      { icon: <Ci name="trash" />, label: t('Move to Trash'), danger: true, onClick: () => trash(pid, [it.path], () => ex.setSel(new Set())) },
    ])
  }

  // ⌘/⇧ extend the selection; a plain click selects and opens.
  const pick = (ev: React.MouseEvent, it: DirEntry) => {
    if (ev.metaKey || ev.ctrlKey) {
      const n = new Set(ex.sel)
      n.delete(it.path) || n.add(it.path)
      ex.anchor.current = it.path
      return ex.setSel(n)
    }
    if (ev.shiftKey) {
      const ps = [...ex.root.current!.querySelectorAll<HTMLElement>('.fl[data-path]')].map((r) => r.dataset.path!)
      const [i, j] = [ps.indexOf(ex.anchor.current || it.path), ps.indexOf(it.path)]
      return ex.setSel(new Set(ps.slice(Math.min(i, j), Math.max(i, j) + 1)))
    }
    ex.anchor.current = it.path
    ex.setSel(new Set([it.path]))
    if (it.dir) toggle(it.path)
    else if (ev.altKey) openToSide(pid, it.path)
    else openFile(pid, it.path, { preview: true, focus: false }) // like VS Code: a preview, the keyboard stays in the tree
  }
  const creatingHere = edit && edit.kind !== 'rename' && edit.parent === dir
  const under = (m: Map<string, unknown>, p: string) => [...m.keys()].some((k) => k.startsWith(p + '/'))
  const guides = Array.from({ length: depth }, (_, k) => <i key={k} className="guide" style={{ left: 13 + k * 12 }} />)
  return (
    <>
      {creatingHere && <NameInput initial="" depth={depth} onDone={commit} />}
      {items.map((it) => {
        const code = it.dir ? '' : badges.get(it.path)
        const errs = it.dir ? (under(ex.errs, it.path) ? 1 : 0) : ex.errs.get(it.path) ?? 0
        if (edit?.kind === 'rename' && edit.path === it.path) return <NameInput key={it.path} initial={it.name} depth={depth} onDone={commit} />
        const isActive = activePath === it.path
        return (
          <div key={it.path}>
            <button className={`fl${isActive ? ' on' : ''}${ex.sel.has(it.path) ? ' sel' : ''}${ex.drop === it.path ? ' drop' : ''}${code ? ` g${code}` : ''}${errs ? ' err' : ''}${cut?.some((x) => x.path === it.path) ? ' cut' : ''}`} style={{ paddingLeft: 6 + depth * 12 }} title={rel(pid, it.path)} data-path={it.path} data-dir={it.dir ? '1' : ''}
              draggable
              onDragStart={(e) => {
                const paths = ex.sel.has(it.path) ? [...ex.sel] : [it.path]
                e.dataTransfer.setData(MIME, JSON.stringify(paths))
                const files = paths.filter((p) => !isDirRow(ex.root, p))
                if (files.length) dragFiles(e, files) // an editor group opens them
                e.dataTransfer.effectAllowed = 'move'
              }}
              onDragOver={it.dir ? (e) => { if (e.dataTransfer.types.includes(MIME)) { e.preventDefault(); e.stopPropagation(); ex.setDrop(it.path) } } : undefined}
              onDrop={it.dir ? (e) => ex.moveInto(e, it.path) : undefined}
              onClick={(e) => pick(e, it)}
              onDoubleClick={() => !it.dir && void openFile(pid, it.path).then(() => lastEditor()?.focus())}
              onContextMenu={(e) => menu(e, it)}>
              {guides}
              <span className="tw">{it.dir && <Ci name="chevron-right" className={`chev${expanded[it.path] ? ' open' : ''}`} />}</span>
              <FileIcon name={it.name} dir={it.dir} open={!!expanded[it.path]} />
              <span className="nm">{it.name}</span>
              <span className="grow" />
              {!it.dir && (
                <span className="rh">
                  <Hov icon="split-horizontal" title={kbd(t('Open to the side (⌥-click)'))} onClick={() => openToSide(pid, it.path)} />
                  {code && <Hov icon="diff" title={t('Open changes')} onClick={() => openFile(pid, it.path, { kind: 'diff' })} />}
                </span>
              )}
              {!it.dir && errs > 0 && <span className="ecount">{errs}</span>}
              {code ? <span className={`gs ${code}`}>{code}</span> : it.dir && under(badges, it.path) && <Ci name="circle-filled" className="gs M fdot" />}
            </button>
            {it.dir && expanded[it.path] && <div className="kids"><Dir pid={pid} dir={it.path} depth={depth + 1} edit={edit} setEdit={setEdit} badges={badges} ex={ex} /></div>}
          </div>
        )
      })}
    </>
  )
}

const isDirRow = (root: RefObject<HTMLDivElement | null>, p: string) => !!root.current?.querySelector(`[data-path="${CSS.escape(p)}"][data-dir="1"]`)

/** A row's hover action (rows are buttons, so it can't be one). */
const Hov = ({ icon, title, onClick }: { icon: CiName; title: string; onClick: () => void }) => (
  <span className="tbi" role="button" title={title} aria-label={title} onClick={(e) => { e.stopPropagation(); onClick() }}><Ci name={icon} /></span>
)

/** A collapsible Explorer section: an uppercase header whose toolbar shows on hover. */
function Sec({ pid, id, ...o }: { pid: string; id: keyof typeof SECS } & Omit<Parameters<typeof Fold>[0], 'id' | 'open' | 'toggle'>) {
  const open = useCode((s) => secOpen(s.byProject[pid], id))
  return <Fold id={id} open={open} toggle={() => toggleSec(pid, id)} {...o} />
}

/** A side bar section: a header that folds it, with its toolbar on hover (`end` always shows) and its rows. */
export function Fold({ id, open, toggle, title, note, tools, end, children, head }: { id: string; open: boolean; toggle: () => void; title: string; note?: string; tools?: React.ReactNode; end?: React.ReactNode; children: React.ReactNode; head?: React.HTMLAttributes<HTMLDivElement> & { className?: string } }) {
  return (
    <section className={`sec${open ? ' open' : ''}`} data-sec={id}>
      <div role="button" tabIndex={0} aria-expanded={open} {...head} className={`sech ${head?.className ?? ''}`} onClick={toggle} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle())}>
        <Ci name="chevron-right" className={`chev${open ? ' open' : ''}`} /><span className="st">{title}</span>{note && <small>{note}</small>}
        <span className="grow" />
        {open && tools && <span className="tb" onClick={(e) => e.stopPropagation()}>{tools}</span>}
        {end}
      </div>
      {open && <div className="list">{children}</div>}
    </section>
  )
}

/** Every open tab in both groups. */
function OpenEditors({ pid }: { pid: string }) {
  const c = useCode((s) => s.byProject[pid])!
  const dirty = useCode((s) => s.dirty)
  const files = useApp((s) => s.git[pid]?.files)
  const root = projectOf(pid)?.path
  const git = new Map((files ?? []).map((f) => [`${root}/${f.path}`, f.code]))
  const show = (key: string, main: boolean) => {
    if (!main) focusGroup(pid)
    upd(pid, (p) => ({ ...p, active: key }))
  }
  return (
    <>
      {([[c, true], ...(c.split ? [[c.split, false]] : [])] as [Group, boolean][]).flatMap(([g, main]) => g.tabs.map((tab) => {
        const name = tab.path.split('/').pop()!
        const r = rel(pid, tab.path)
        const code = (tab.kind === 'file' || tab.kind === 'md') && git.get(tab.path)
        return (
          <button key={`${main}${tab.key}`} className={`fl oe${main && tab.key === c.active ? ' on' : ''}${code ? ` g${code}` : ''}`} title={tab.path} onClick={() => show(tab.key, main)}
            draggable onDragStart={(e) => { Object.assign(dragTab, { pid, key: tab.key }); e.dataTransfer.effectAllowed = 'move' }} onDragEnd={() => (dragTab.key = '')}>
            <span className={`tbi x${dirty[tab.path] ? ' dirty' : ''}`} role="button" title={t('Close')} aria-label={t('Close')} onClick={(e) => { e.stopPropagation(); closeTab(pid, tab.key) }}><Ci name="close" /><Ci name="circle-filled" className="dot" /></span>
            {tab.kind === 'diff' || tab.kind === 'compare' ? <Ci name="diff" className="dk" /> : tab.kind === 'commit' ? <Ci name="git-commit" className="dk" /> : <FileIcon name={name} />}
            <span className="nm">{tab.kind === 'md' ? t('Preview {name}', { name }) : tab.kind === 'compare' ? `${tab.ref!.split('/').pop()} ↔ ${name}` : name}</span>
            <small>{tab.kind === 'diff' ? t('Working Tree') : tab.kind === 'commit' ? tab.ref!.slice(0, 7) : r.includes('/') ? r.slice(0, r.lastIndexOf('/')) : ''}</small>
            <span className="grow" />
            {code && <span className={`gs ${code}`}>{code}</span>}
          </button>
        )
      }))}
    </>
  )
}

/** The active file's symbols; the one around the cursor is highlighted. */
function Outline({ pid, path, syms, follow, folded, setFolded }: { pid: string; path?: string; syms: Sym[]; follow: boolean; folded: Set<string>; setFolded: (f: Set<string>) => void }) {
  const line = useCode((s) => (path ? s.cursor[path] : 0) ?? 1)
  const here = follow ? symbolPath(syms, line).at(-1) : undefined
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => { list.current?.querySelector('.fl.on')?.scrollIntoView({ block: 'nearest' }) }, [here])
  if (!syms.length) return <div className="sh">{path ? t('No symbols') : t('No file open')}</div>
  let hide = Infinity // the depth of a folded symbol whose children are skipped
  return (
    <div ref={list}>
      {syms.map((s, i) => {
        if (s.depth > hide) return null
        const k = `${s.line}:${s.name}`
        hide = folded.has(k) ? s.depth : Infinity
        const kids = (syms[i + 1]?.depth ?? -1) > s.depth
        return (
          <button key={k + s.col} className={`fl${s === here ? ' on' : ''}`} style={{ paddingLeft: 6 + s.depth * 12 }} onClick={() => openFile(pid, path!, { line: s.line, col: s.col })}>
            <span className="tw" onClick={(e) => { if (!kids) return; e.stopPropagation(); const f = new Set(folded); f.delete(k) || f.add(k); setFolded(f) }}>{kids && <Ci name="chevron-right" className={`chev${folded.has(k) ? '' : ' open'}`} />}</span>
            <SymIcon kind={s.kind} />
            <span className="nm">{s.name}</span>
          </button>
        )
      })}
    </div>
  )
}

/** Commits that touched the active file; each opens that commit's change to it. */
function Timeline({ pid, path }: { pid: string; path?: string }) {
  const [log, setLog] = useState<Commit[] | null>(null)
  const head = useApp((s) => { const g = s.git[pid]; return g ? `${g.branch}:${g.ahead}:${g.behind}:${g.dirty}` : '' }) // a commit, pull or switch
  useEffect(() => {
    setLog(null)
    if (path) call('git:log', pid, 0, path).then(setLog).catch(() => setLog([]))
  }, [pid, path, head])
  if (!path) return <div className="sh">{t('No file open')}</div>
  if (log && !log.length) return <div className="sh">{t('No commits touch this file.')}</div>
  return (
    <>
      {log?.map((c) => (
        <button key={c.sha} className="fl" title={`${c.sha.slice(0, 7)} · ${c.author} · ${new Date(c.date).toLocaleString(dateLocale())}\n\n${c.subject}`} onClick={() => openFile(pid, path, { kind: 'commit', ref: c.sha })}>
          <Ci name="git-commit" className="dk" />
          <span className="nm">{c.subject}</span>
          <small>{c.author.split(' ')[0]} · {ago(c.date)}</small>
        </button>
      ))}
    </>
  )
}

function ExplorerView({ pid, problems }: { pid: string; problems: monaco.editor.IMarker[] }) {
  const project = useApp(() => projectOf(pid))!
  const git = useApp((s) => s.git[pid])
  const active = useCode((s) => s.byProject[pid]?.active)
  const showAll = useCode((s) => !!s.byProject[pid]?.showAll)
  const unsaved = useCode((s) => new Set(allTabs(s.byProject[pid]).map((x) => x.path).filter((p) => s.dirty[p])).size)
  const [follow, setFollow] = useState(true)
  const [folded, setFolded] = useState<Set<string>>(new Set())
  const [edit, setEdit] = useState<Edit>(null)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [drop, setDrop] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const anchor = useRef('')
  const moveInto = async (e: React.DragEvent, dir: string) => {
    e.preventDefault()
    e.stopPropagation()
    setDrop(null)
    const paths: string[] = JSON.parse(e.dataTransfer.getData(MIME) || '[]')
    for (const from of paths) {
      if (dir === from || dir.startsWith(from + '/')) { toast(t('A folder cannot go inside itself')); continue }
      if (from.slice(0, from.lastIndexOf('/')) === dir) continue
      await renameFile(pid, from, `${dir}/${from.split('/').pop()}`)
    }
    upd(pid, (c) => ({ ...c, expanded: { ...c.expanded, [dir]: true } }))
  }
  const errs = new Map<string, number>()
  for (const m of problems) if (m.severity === monaco.MarkerSeverity.Error) errs.set(m.resource.fsPath, (errs.get(m.resource.fsPath) ?? 0) + 1)
  const clip = (paths: string[], cut: boolean) => setClip(paths.map((p) => ({ path: p, dir: isDirRow(root, p) })), cut)
  const paste = async (dir: string) => {
    const to = await pasteFiles(pid, dir)
    if (!to.length) return
    upd(pid, (c) => ({ ...c, expanded: { ...c.expanded, [dir]: true } }))
    setSel(new Set(to))
    anchor.current = to[0]
    revealInExplorer(pid, to[0])
  }
  const ex: Ex = { root, sel, setSel, anchor, drop, setDrop, moveInto, errs, clip, paste }
  const typed = useRef({ text: '', at: 0 })
  const onKey = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest('input')) return
    const rs = [...root.current!.querySelectorAll<HTMLElement>('.fl[data-path]')]
    const cur = (e.target as HTMLElement).closest<HTMLElement>('.fl[data-path]')
    const i = cur ? rs.indexOf(cur) : -1
    const path = cur?.dataset.path
    const isDir = !!cur?.dataset.dir
    const open = !!path && !!pc(pid).expanded[path]
    const toggle = () => upd(pid, (c) => ({ ...c, expanded: { ...c.expanded, [path!]: !c.expanded[path!] } }))
    const go = (r?: HTMLElement) => {
      if (!r) return
      r.focus()
      r.scrollIntoView({ block: 'nearest' })
      anchor.current = r.dataset.path!
      setSel(new Set([r.dataset.path!]))
    }
    const stop = () => e.preventDefault()
    if (path && hot(e, 'openFile')) { stop(); isDir ? toggle() : openFile(pid, path) }
    else if (path && hot(e, 'trash')) { stop(); trash(pid, sel.has(path) ? [...sel] : [path], () => setSel(new Set())) }
    else if (e.key === 'ArrowDown' && !e.metaKey) { stop(); go(rs[i + 1]) }
    else if (e.key === 'ArrowUp') { stop(); go(rs[Math.max(i - 1, 0)]) }
    else if (!path) return
    else if (e.key === 'ArrowRight') { stop(); if (isDir) open ? go(rs[i + 1]) : toggle() }
    else if (e.key === 'ArrowLeft') { stop(); if (isDir && open) toggle(); else go(rs.find((r) => r.dataset.path === path.slice(0, path.lastIndexOf('/')))) }
    else if (e.key === 'Enter' || hot(e, 'rename')) { stop(); setEdit({ kind: 'rename', path }) }
    else if (mod(e) && !e.shiftKey && !e.altKey && (e.key === 'c' || e.key === 'x')) { stop(); clip(sel.has(path) ? [...sel] : [path], e.key === 'x') }
    else if (mod(e) && !e.shiftKey && !e.altKey && e.key === 'v') { stop(); paste(isDir ? path : path.slice(0, path.lastIndexOf('/'))) }
    else if (e.key.length === 1 && e.key !== ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const ty = typed.current
      ty.text = Date.now() - ty.at > 700 ? e.key : ty.text + e.key
      ty.at = Date.now()
      const q = ty.text.toLowerCase()
      const names = (r: HTMLElement) => r.querySelector('.nm')!.textContent!.toLowerCase()
      // a repeated letter cycles; a longer prefix stays on the current row if it still matches
      go(rs.slice(i).concat(rs.slice(0, i)).find((r, k) => (k > 0 || ty.text.length > 1) && names(r).startsWith(q)))
    }
  }
  const badges = new Map((git?.files ?? []).map((f) => [`${project.path}/${f.path}`, f.code]))

  // Follow the active file: open its folders and scroll it into view.
  useEffect(() => {
    const path = tabPath(pid, active)
    if (!path?.startsWith(project.path + '/') || !secOpen(pc(pid), 'tree')) return
    revealInExplorer(pid, path)
  }, [active])

  const path = tabPath(pid, active)
  const symPath = useCode((s) => s.byProject[pid]?.tabs.find((x) => x.key === active)?.kind === 'file') ? path : undefined
  const outlineSyms = useSymbols(symPath)
  const newIn = (kind: 'new-file' | 'new-dir') => { toggleSec(pid, 'tree', true); setEdit({ kind, parent: project.path }) }
  const SEC_NAMES: Record<keyof typeof SECS, string> = { open: t('Open Editors'), tree: project.name, outline: t('Outline'), timeline: t('Timeline') }

  return (
    <div className="explorer">
      <div className="vhead">{t('Explorer')}<span className="grow" />
        <Ib icon="ellipsis" title={t('Views and more actions…')} onClick={(e) => menuAt(e.currentTarget, (Object.keys(SECS) as (keyof typeof SECS)[]).map((id) => ({ icon: secOpen(pc(pid), id) ? <Ci name="check" /> : <span className="cdi" />, label: SEC_NAMES[id], onClick: () => toggleSec(pid, id) })))} />
      </div>
      <Sec pid={pid} id="open" title={SEC_NAMES.open} note={unsaved ? t('{n} unsaved', { n: unsaved }) : undefined} tools={<>
        <Ib icon="save-all" title={kbd(t('Save all ⌥⌘S'))} onClick={() => saveAll(pid)} />
        <Ib icon="close-all" title={t('Close all')} onClick={() => allTabs(pc(pid)).forEach((x) => closeTab(pid, x.key))} />
      </>}>
        <OpenEditors pid={pid} />
      </Sec>
      <Sec pid={pid} id="tree" title={project.name}
        head={{ className: drop === project.path ? 'drop' : '', onDragOver: (e) => { if (e.dataTransfer.types.includes(MIME)) { e.preventDefault(); setDrop(project.path) } }, onDragLeave: () => setDrop(null), onDrop: (e) => moveInto(e, project.path) }}
        tools={<>
          <Ib icon="new-file" title={t('New file…')} onClick={() => newIn('new-file')} />
          <Ib icon="new-folder" title={t('New folder…')} onClick={() => newIn('new-dir')} />
          <Ib icon="refresh" title={t('Refresh')} onClick={() => bumpTree(pid)} />
          <Ib icon={showAll ? 'eye' : 'eye-closed'} title={t('Show excluded files')} on={showAll} onClick={() => upd(pid, (c) => ({ ...c, showAll: !c.showAll }))} />
          <Ib icon="collapse-all" title={t('Collapse folders')} onClick={() => upd(pid, (c) => ({ ...c, expanded: {} }))} />
        </>}>
        <div className="tree" ref={root} onKeyDown={onKey} onClick={(e) => { if (e.target === e.currentTarget) setSel(new Set()) }} onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, [
          { icon: <Ci name="new-file" />, label: t('New file…'), onClick: () => setEdit({ kind: 'new-file', parent: project.path }) },
          { icon: <Ci name="new-folder" />, label: t('New folder…'), onClick: () => setEdit({ kind: 'new-dir', parent: project.path }) },
          ...(useCode.getState().clip ? [{ sep: true as const }, { icon: <Ci name="clippy" />, label: t('Paste'), kbd: kbd('⌘V'), onClick: () => paste(project.path) }] : []),
        ]) }}>
          <Dir pid={pid} dir={project.path} depth={0} edit={edit} setEdit={setEdit} badges={badges} ex={ex} />
        </div>
      </Sec>
      <Sec pid={pid} id="outline" title={SEC_NAMES.outline} tools={<>
        <Ib icon="target" title={t('Follow cursor')} on={follow} onClick={() => setFollow(!follow)} />
        <Ib icon="collapse-all" title={t('Collapse all')} onClick={() => setFolded(new Set(outlineSyms.filter((s, i) => (outlineSyms[i + 1]?.depth ?? -1) > s.depth).map((s) => `${s.line}:${s.name}`)))} />
      </>}>
        <Outline pid={pid} path={symPath} syms={outlineSyms} follow={follow} folded={folded} setFolded={setFolded} />
      </Sec>
      <Sec pid={pid} id="timeline" title={SEC_NAMES.timeline}>
        <Timeline pid={pid} path={path} />
      </Sec>
    </div>
  )
}
// memo: the editor reports its cursor on every keystroke, re-rendering the Code view around it
export const Explorer = memo(ExplorerView)
