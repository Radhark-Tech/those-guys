import { useEffect, useRef, useState } from 'react'
import { useApp, toast } from '../state/store'
import { call } from '../api'
import { openMenu } from '../ui'
import { EditorHost } from './EditorHost'
import { getTerm } from '../panes/terms'
import { useCode, pc, upd, openFile, pinTab, save, saveAll, closeTab, closeOthers, reopenClosed, reloadFromDisk, keepMine, toggleQuickOpen, rel, type Tab } from './codeStore'
import { Explorer } from './Explorer'
import { SearchPanel } from './SearchPanel'
import { QuickOpen } from './QuickOpen'
import { FileIcon } from '../look'
import { Loader } from '../panes/AgentMark'
import { openLookPrompt } from '../chrome/LookPrompt'

// One private shell per project for the Code tab; it is not part of any session.
const codeShells = new Map<string, string>()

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
  const menu = (e: React.MouseEvent, t: Tab) => {
    e.preventDefault()
    openMenu(e.clientX, e.clientY, [
      { label: 'Close', kbd: '⌘W', onClick: () => closeTab(pid, t.key) },
      { label: 'Close others', onClick: () => closeOthers(pid, t.key) },
      { label: 'Close to the right', onClick: () => closeOthers(pid, t.key, true) },
      { sep: true },
      { label: t.kind === 'diff' ? 'Open file' : 'Open changes', onClick: () => openFile(pid, t.path, { kind: t.kind === 'diff' ? 'file' : 'diff' }) },
      { label: 'Copy path', onClick: () => navigator.clipboard.writeText(t.path).then(() => toast('Copied path')) },
      { label: 'Reveal in Finder', onClick: () => call('fs:reveal', pid, t.path) },
    ])
  }
  return (
    <div className="etabs" onDoubleClick={(e) => e.target === e.currentTarget && toggleQuickOpen(true)}>
      {c.tabs.map((t) => {
        const dirty = !!dirtyMap[t.path]
        return (
          <button key={t.key} className={`etab${t.preview ? ' preview' : ''}`} aria-selected={t.key === c.active} title={t.path}
            onClick={() => upd(pid, (p) => ({ ...p, active: t.key }))}
            onDoubleClick={() => pinTab(pid, t.key)}
            onAuxClick={(e) => e.button === 1 && closeTab(pid, t.key)}
            onContextMenu={(e) => menu(e, t)}>
            {t.kind === 'diff' ? <span className="dk">±</span> : <FileIcon name={t.path.split('/').pop()!} />}
            {t.path.split('/').pop()}
            <span className={`x${dirty ? ' dirty' : ''}`} role="button" aria-label="Close" onClick={(e) => { e.stopPropagation(); closeTab(pid, t.key) }}>{dirty ? '●' : '×'}</span>
          </button>
        )
      })}
    </div>
  )
}

export function CodeView({ pid }: { pid: string }) {
  const c = useCode((s) => s.byProject[pid])
  const quick = useCode((s) => s.quickOpen)
  useEffect(() => {
    pc(pid) // load this project's saved tabs and layout
    call('fs:watch', pid)
  }, [pid])
  if (!c) return <Loader label="those guys are setting up your editor" />
  return <CodeLayout pid={pid} c={c} quick={quick} />
}

function CodeLayout({ pid, c, quick }: { pid: string; c: ReturnType<typeof pc>; quick: boolean }) {
  const dirtyMap = useCode((s) => s.dirty)
  const stale = useCode((s) => s.stale)
  const tab = c.tabs.find((t) => t.key === c.active) ?? null
  const [status, setStatus] = useState({ line: 1, col: 1, sel: 0, lang: '' })
  const start = useRef({ sideW: c.sideW, termH: c.termH })

  // shortcuts (capture, so the editor doesn't swallow them first)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!e.metaKey || useApp.getState().view !== 'code') return
      const k = e.key.toLowerCase()
      const cur = pc(pid)
      const act = cur.tabs.find((t) => t.key === cur.active)
      const stop = () => { e.preventDefault(); e.stopPropagation() }
      if (k === 'p' && !e.shiftKey) { stop(); toggleQuickOpen() }
      else if (k === 'f' && e.shiftKey) { stop(); upd(pid, (p) => ({ ...p, side: 'search' })) }
      else if (k === 'e' && e.shiftKey) { stop(); upd(pid, (p) => ({ ...p, side: 'files' })) }
      else if (k === 'b') { stop(); upd(pid, (p) => ({ ...p, side: p.side ? null : 'files' })) }
      else if (k === 'j') { stop(); upd(pid, (p) => ({ ...p, termOpen: !p.termOpen })) }
      else if (k === 's' && e.altKey) { stop(); saveAll(pid) }
      else if (k === 's' && act) { stop(); save(act.path).then((ok) => ok && toast(`Saved ${act.path.split('/').pop()}`)) }
      else if (k === 'w' && act) { stop(); closeTab(pid, act.key) }
      else if (k === 't' && e.shiftKey) { stop(); reopenClosed(pid) }
      else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.altKey && cur.tabs.length) {
        stop()
        const i = cur.tabs.findIndex((t) => t.key === cur.active)
        const n = cur.tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + cur.tabs.length) % cur.tabs.length]
        upd(pid, (p) => ({ ...p, active: n.key }))
      }
    }
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [pid])

  const crumbs = tab ? rel(pid, tab.path).split('/') : []
  const unsaved = Object.values(dirtyMap).filter(Boolean).length

  return (
    <div className="view code" style={{ gridTemplateColumns: c.side ? `44px ${c.sideW}px 4px minmax(0,1fr)` : '44px minmax(0,1fr)' }}>
      <div className="acts">
        <button className="pa" aria-pressed={c.side === 'files'} title="Explorer ⌘⇧E" onClick={() => upd(pid, (p) => ({ ...p, side: p.side === 'files' ? null : 'files' }))}>☰</button>
        <button className="pa" aria-pressed={c.side === 'search'} title="Search ⌘⇧F" onClick={() => upd(pid, (p) => ({ ...p, side: p.side === 'search' ? null : 'search' }))}>⌕</button>
        <button className="pa" title="Go to file ⌘P" onClick={() => toggleQuickOpen(true)}>⇥</button>
        <span className="grow" />
        <button className="pa" title="Your VS Code look: fonts, theme, icons" onClick={() => openLookPrompt(true)}>◐</button>
        <button className="pa" aria-pressed={c.termOpen} title="Terminal ⌘J" onClick={() => upd(pid, (p) => ({ ...p, termOpen: !p.termOpen }))}>❯_</button>
      </div>
      {c.side && (
        <>
          <aside className="side">{c.side === 'files' ? <Explorer pid={pid} /> : <SearchPanel pid={pid} />}</aside>
          <Resizer dir="x" onDrag={(d, s) => { if (s) start.current.sideW = pc(pid).sideW; else upd(pid, (p) => ({ ...p, sideW: Math.max(180, Math.min(560, start.current.sideW + d)) })) }} />
        </>
      )}
      <div className="editor" style={{ gridTemplateRows: `34px 26px minmax(0,1fr) 24px${c.termOpen ? ` 4px ${c.termH}px` : ''}` }}>
        <Tabs pid={pid} />
        <div className="crumbs">
          {crumbs.map((p, i) => <span key={i}>{i ? <i>›</i> : null}{i === crumbs.length - 1 ? <b>{p}</b> : p}</span>)}
          {tab?.kind === 'diff' && <span className="dnote">changes since HEAD · left is committed, right is your file</span>}
          {tab && stale[tab.path] && (
            <span className="stale">
              Changed on disk.
              <button onClick={() => reloadFromDisk(tab.path)}>Reload</button>
              <button onClick={() => keepMine(tab.path)}>Keep mine</button>
            </span>
          )}
        </div>
        <EditorHost pid={pid} tab={tab} onStatus={setStatus} />
        <div className="efoot">
          {tab && <span>Ln {status.line}, Col {status.col}{status.sel ? ` (${status.sel} selected)` : ''}</span>}
          {tab && <span>{status.lang}</span>}
          {tab && <span>Spaces: 2</span>}
          <span className="grow" />
          <span title="F12 go to definition · ⇧F12 references · F2 rename · ⌘. quick fix · F1 commands">F12 definition · F2 rename · F1 commands</span>
          {unsaved > 0 && <span className="dy">● {unsaved} unsaved</span>}
        </div>
        {c.termOpen && (
          <>
            <Resizer dir="y" onDrag={(d, s) => { if (s) start.current.termH = pc(pid).termH; else upd(pid, (p) => ({ ...p, termH: Math.max(90, Math.min(700, start.current.termH - d)) })) }} />
            <div className="bshell"><BottomShell pid={pid} /></div>
          </>
        )}
      </div>
      {quick && <QuickOpen pid={pid} />}
    </div>
  )
}
