import { useContext, useEffect, useRef, useState } from 'react'
import { useApp, toast, SideCtx } from '../state/store'
import { call, mod, kbd, OS } from '../api'
import { openMenu } from '../ui'
import { EditorHost } from './EditorHost'
import { disposeTerm, getTerm } from '../panes/terms'
import { useCode, pc, upd, openFile, pinTab, save, saveAll, closeTab, closeOthers, reopenClosed, reloadFromDisk, keepMine, toggleQuickOpen, rel, isMd, onProjectDispose, type Tab } from './codeStore'
import { Explorer } from './Explorer'
import { SearchPanel } from './SearchPanel'
import { ScmPanel } from './ScmPanel'
import { QuickOpen } from './QuickOpen'
import { FileIcon } from '../look'
import { Loader } from '../panes/AgentMark'
import { openLookPrompt } from '../chrome/LookPrompt'
import { FILES } from '../../shared/types'
import { t } from '../../shared/i18n'

// One private shell per project for the Code tab; it is not part of any session.
const codeShells = new Map<string, string>()
onProjectDispose((pid) => {
  const id = codeShells.get(pid)
  if (!id) return
  disposeTerm(id)
  codeShells.delete(pid)
})

function BottomShell({ pid }: { pid: string }) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let ro: ResizeObserver | null = null
    let alive = true
    ;(async () => {
      let id = codeShells.get(pid)
      if (!id || !(await call('pty:alive', id))) {
        id = await call('pty:create', pid)
        codeShells.set(pid, id)
      }
      if (!alive || !host.current) return
      const e = getTerm(id)
      host.current.appendChild(e.el)
      ro = new ResizeObserver(() => { try { e.fit.fit() } catch {} })
      ro.observe(host.current)
    })()
    return () => {
      alive = false
      ro?.disconnect()
    }
  }, [pid])
  return <div className="termhost" ref={host} />
}

const SIDES = { files: kbd(t('Explorer ⌘⇧E')), search: kbd(t('Search ⌘⇧F')), git: kbd(t('Source Control ⌘⇧G')) }
// Lucide-style strokes, like the rail's
const ICONS = {
  files: <><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" /><path d="M14 2v5h6" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></>,
  git: <><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="8" r="2.5" /><path d="M6 8.5v7M18 10.5c0 4-6 3-11 5.5" /></>,
  goto: <><path d="M5 12h14M13 6l6 6-6 6" /></>,
  look: <><circle cx="12" cy="12" r="9" /><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor" /></>,
  term: <><path d="M4 17l6-6-6-6" /><path d="M12 19h8" /></>,
}
const Icon = ({ d }: { d: React.ReactNode }) => <svg className="ic" viewBox="0 0 24 24" aria-hidden>{d}</svg>

/** A drag handle that reports the pointer's travel since the drag began. */
function Resizer({ dir, onDrag }: { dir: 'x' | 'y'; onDrag: (delta: number, start: boolean) => void }) {
  return (
    <div className={`rz rz-${dir}`} role="separator" onPointerDown={(e) => {
      e.preventDefault()
      const s = dir === 'x' ? e.clientX : e.clientY
      onDrag(0, true)
      const mv = (ev: PointerEvent) => onDrag((dir === 'x' ? ev.clientX : ev.clientY) - s, false)
      const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up) }
      addEventListener('pointermove', mv)
      addEventListener('pointerup', up)
    }} />
  )
}

function Tabs({ pid }: { pid: string }) {
  const c = useCode((s) => s.byProject[pid])!
  const dirtyMap = useCode((s) => s.dirty)
  const menu = (e: React.MouseEvent, tab: Tab) => {
    e.preventDefault()
    openMenu(e.clientX, e.clientY, [
      { label: t('Close'), kbd: '⌘W', onClick: () => closeTab(pid, tab.key) },
      { label: t('Close others'), onClick: () => closeOthers(pid, tab.key) },
      { label: t('Close to the right'), onClick: () => closeOthers(pid, tab.key, true) },
      { sep: true },
      ...(pid === FILES ? [] : [{ label: tab.kind === 'file' ? t('Open changes') : t('Open file'), onClick: () => openFile(pid, tab.path, { kind: tab.kind === 'file' ? 'diff' : 'file' }) }]),
      { label: t('Copy path'), onClick: () => navigator.clipboard.writeText(tab.path).then(() => toast(t('Copied path'))) },
      { label: t('Reveal in {app}', { app: OS.files }), onClick: () => call('fs:reveal', pid, tab.path) },
    ])
  }
  return (
    <div className="etabs" onDoubleClick={(e) => pid !== FILES && e.target === e.currentTarget && toggleQuickOpen(true)}>
      {c.tabs.map((tab) => {
        const dirty = !!dirtyMap[tab.path]
        const name = tab.path.split('/').pop()!
        return (
          <button key={tab.key} className={`etab${tab.preview ? ' preview' : ''}`} aria-selected={tab.key === c.active} title={tab.path}
            onClick={() => upd(pid, (p) => ({ ...p, active: tab.key }))}
            onDoubleClick={() => pinTab(pid, tab.key)}
            onAuxClick={(e) => e.button === 1 && closeTab(pid, tab.key)}
            onContextMenu={(e) => menu(e, tab)}>
            {tab.kind === 'diff' || tab.kind === 'commit' ? <span className="dk">±</span> : <FileIcon name={name} />}
            {tab.kind === 'md' ? t('Preview {name}', { name }) : name}{tab.kind === 'commit' ? <small className="ref">{tab.ref!.slice(0, 7)}</small> : null}
            <span className={`x${dirty ? ' dirty' : ''}`} role="button" aria-label={t('Close')} onClick={(e) => { e.stopPropagation(); closeTab(pid, tab.key) }}>{dirty ? '●' : '×'}</span>
          </button>
        )
      })}
    </div>
  )
}

export function CodeView({ pid }: { pid: string }) {
  const c = useCode((s) => s.byProject[pid])
  const side = useContext(SideCtx)
  const focused = useApp((s) => s.focus === side)
  const quick = useCode((s) => s.quickOpen) && focused // ⌘P in the focused side's Code
  useEffect(() => {
    pc(pid) // load this project's saved tabs and layout
    if (pid !== FILES) call('fs:watch', pid)
  }, [pid])
  // Files from Finder: closing the last one closes the Files view
  const empty = pid === FILES && c && !c.tabs.length
  useEffect(() => {
    if (empty) useApp.setState({ files: false, view: 'code' })
  }, [empty])
  if (!c) return <Loader label={t('those guys are setting up your editor')} />
  return <CodeLayout pid={pid} c={c} quick={quick} />
}

function CodeLayout({ pid, c: saved, quick }: { pid: string; c: ReturnType<typeof pc>; quick: boolean }) {
  // The Files space has no folder to list, search or diff: just the tabs
  const loose = pid === FILES
  const c = loose ? { ...saved, side: null } : saved
  const dirtyMap = useCode((s) => s.dirty)
  const stale = useCode((s) => s.stale)
  const tab = c.tabs.find((t) => t.key === c.active) ?? null
  const [status, setStatus] = useState({ line: 1, col: 1, sel: 0, lang: '' })
  const start = useRef({ sideW: c.sideW, termH: c.termH })
  const side = useContext(SideCtx)

  // shortcuts (capture, so the editor doesn't swallow them first)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!mod(e) || useApp.getState().view !== (loose ? 'files' : 'code') || useApp.getState().focus !== side) return // the focused side's Code only
      const k = e.key.toLowerCase()
      const cur = pc(pid)
      const act = cur.tabs.find((t) => t.key === cur.active)
      const stop = () => { e.preventDefault(); e.stopPropagation() }
      if (loose && (k === 'p' || k === 'b' || (e.shiftKey && 'feg'.includes(k)))) return
      if (k === 'p' && !e.shiftKey) { stop(); toggleQuickOpen() }
      else if (k === 'f' && e.shiftKey) { stop(); upd(pid, (p) => ({ ...p, side: 'search' })) }
      else if (k === 'e' && e.shiftKey) { stop(); upd(pid, (p) => ({ ...p, side: 'files' })) }
      else if (k === 'g' && e.shiftKey) { stop(); upd(pid, (p) => ({ ...p, side: 'git' })) }
      else if (k === 'v' && e.shiftKey && act && isMd(act.path)) { stop(); openFile(pid, act.path, { kind: act.kind === 'md' ? 'file' : 'md' }) }
      else if (k === 'b') { stop(); upd(pid, (p) => ({ ...p, side: p.side ? null : 'files' })) }
      else if (k === 'j') { stop(); upd(pid, (p) => ({ ...p, termOpen: !p.termOpen })) }
      else if (k === 's' && e.altKey) { stop(); saveAll(pid) }
      else if (k === 's' && act) { stop(); save(act.path).then((ok) => ok && toast(t('Saved {name}', { name: act.path.split('/').pop()! }))) }
      else if (k === 'w' && act) { stop(); closeTab(pid, act.key) }
      else if (k === 't' && e.shiftKey) { stop(); reopenClosed(pid) }
      else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.altKey && cur.tabs.length && useApp.getState().sides.length < 2) { // in a split they move between sides
        stop()
        const i = cur.tabs.findIndex((t) => t.key === cur.active)
        const n = cur.tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + cur.tabs.length) % cur.tabs.length]
        upd(pid, (p) => ({ ...p, active: n.key }))
      }
    }
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [pid, loose, side])

  const gitCount = useApp((s) => s.git[pid]?.files.length ?? 0)
  const crumbs = tab ? rel(pid, tab.path).split('/') : []
  const unsaved = Object.values(dirtyMap).filter(Boolean).length

  return (
    <div className="view code" style={{ gridTemplateColumns: c.side ? `44px ${c.sideW}px 4px minmax(0,1fr)` : '44px minmax(0,1fr)' }}>
      <div className="acts">
        {!loose && (['files', 'search', 'git'] as const).map((v) => (
          <button key={v} className="pa" aria-pressed={c.side === v} title={SIDES[v]} onClick={() => upd(pid, (p) => ({ ...p, side: p.side === v ? null : v }))}>
            <Icon d={ICONS[v]} />{v === 'git' && gitCount > 0 && <span className="badge">{gitCount}</span>}
          </button>
        ))}
        {!loose && <button className="pa" title={kbd(t('Go to file ⌘P'))} onClick={() => toggleQuickOpen(true)}><Icon d={ICONS.goto} /></button>}
        <span className="grow" />
        <button className="pa" title={t('Your VS Code look: fonts, theme, icons')} onClick={() => openLookPrompt(true)}><Icon d={ICONS.look} /></button>
        <button className="pa" aria-pressed={c.termOpen} title={kbd('Terminal ⌘J')} onClick={() => upd(pid, (p) => ({ ...p, termOpen: !p.termOpen }))}><Icon d={ICONS.term} /></button>
      </div>
      {c.side && (
        <>
          <aside className="side">{c.side === 'files' ? <Explorer pid={pid} /> : c.side === 'search' ? <SearchPanel pid={pid} /> : <ScmPanel key={pid} pid={pid} />}</aside>
          <Resizer dir="x" onDrag={(d, s) => { if (s) start.current.sideW = pc(pid).sideW; else upd(pid, (p) => ({ ...p, sideW: Math.max(180, Math.min(560, start.current.sideW + d)) })) }} />
        </>
      )}
      <div className="editor" style={{ gridTemplateRows: `34px 26px minmax(0,1fr) 24px${c.termOpen ? ` 4px ${c.termH}px` : ''}` }}>
        <Tabs pid={pid} />
        <div className="crumbs">
          {crumbs.map((p, i) => <span key={i}>{i ? <i>›</i> : null}{i === crumbs.length - 1 ? <b>{p}</b> : p}</span>)}
          {tab?.kind === 'diff' && <span className="dnote">{t('changes since HEAD · left is committed, right is your file')}</span>}
          {tab?.kind === 'commit' && <span className="dnote">{t('commit {sha} · left is before it, right is after', { sha: tab.ref!.slice(0, 7) })}</span>}
          {tab && isMd(tab.path) && (tab.kind === 'md' || tab.kind === 'file') && (
            <button className="dnote mdtoggle" title={kbd('⌘⇧V')} onClick={() => openFile(pid, tab.path, { kind: tab.kind === 'md' ? 'file' : 'md' })}>{tab.kind === 'md' ? t('Edit source') : t('Open preview')}</button>
          )}
          {tab && stale[tab.path] && (
            <span className="stale">
              {t('Changed on disk.')}
              <button onClick={() => reloadFromDisk(tab.path)}>{t('Reload')}</button>
              <button onClick={() => keepMine(tab.path)}>{t('Keep mine')}</button>
            </span>
          )}
        </div>
        <EditorHost pid={pid} tab={tab} onStatus={setStatus} />
        <div className="efoot">
          {tab?.kind === 'file' && <span>{t('Ln {line}, Col {col}', { line: status.line, col: status.col })}{status.sel ? ' ' + t('({n} selected)', { n: status.sel }) : ''}</span>}
          {tab?.kind === 'file' && <span>{status.lang}</span>}
          {tab?.kind === 'file' && <span>{t('Spaces: 2')}</span>}
          <span className="grow" />
          <span title={kbd(t('F12 go to definition · ⇧F12 references · F2 rename · ⌘. quick fix · F1 commands'))}>{t('F12 definition · F2 rename · F1 commands')}</span>
          {unsaved > 0 && <span className="dy">● {unsaved === 1 ? t('1 unsaved') : t('{n} unsaved', { n: unsaved })}</span>}
        </div>
        {c.termOpen && (
          <>
            <Resizer dir="y" onDrag={(d, s) => { if (s) start.current.termH = pc(pid).termH; else upd(pid, (p) => ({ ...p, termH: Math.max(90, Math.min(700, start.current.termH - d)) })) }} />
            <div className="bshell"><BottomShell pid={pid} /></div>
          </>
        )}
      </div>
      {quick && !loose && <QuickOpen pid={pid} />}
    </div>
  )
}
