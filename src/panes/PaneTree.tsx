import { useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useApp, curSession, acct, acctColor, modelLabel, shown, sideSession, sideSid, SideCtx } from '../state/store'
import { addPane, closePane, focusPane, focusSide, forkChat, movePane, recolorPane, renamePane, setTree, swapPanes, toggleZoom } from '../state/actions'
import { isLeaf, leaves, setSizes, type Node, type Side, type Split } from './tree'
import { openMenu, type MenuItem } from '../ui'
import { call, kbd } from '../api'
import { ShellPane } from './ShellPane'
import { ChatPane, CHAT_ICON, FORK_ICON, SHELL_ICON, TEAM_ICON, teamMenu } from './ChatPane'
import { CONSOLE } from '../../shared/types'
import { t } from '../../shared/i18n'

const Ico = ({ d }: { d: string }) => <svg className="g" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
const SPLIT_RIGHT = <Ico d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 4v16" />
const SPLIT_DOWN = <Ico d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 12h18" />
const FULL = <Ico d="M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6" />
const UNFULL = <Ico d="M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6" />

// 'New chat' is the stored default name (main and actions.ts compare it), so it's translated only where shown.

export function paneMenu(pid: string, sid: number | null): MenuItem[] {
  const pane = sid != null ? useApp.getState().ws[pid].panes[sid] : null
  const add: MenuItem[] = [
    { heading: pane ? t('Add next to this pane') : t('Add to the right') },
    // The Console has no project to chat in: terminals only
    ...(pid === CONSOLE ? [] : [{ icon: CHAT_ICON, label: t('Chat'), onClick: () => addPane(pid, 'chat', { nextTo: sid ?? undefined }) }]),
    { icon: SHELL_ICON, label: t('Shell'), onClick: () => addPane(pid, 'shell', { nextTo: sid ?? undefined }) },
    ...(pid === CONSOLE ? [] : [{ icon: TEAM_ICON, label: t('Orchestrate…'), onClick: () => teamMenu(pid, { nextTo: sid ?? undefined }) }]),
  ]
  if (!pane || sid == null) return add
  const s = curSession(useApp.getState().ws[pid])
  const zoomed = s?.zoom === sid
  const focus = s?.focus
  return [
    { heading: shown(pane.name) },
    ...(s?.panes.length === 1 && pane.kind === 'chat' ? [] : [{ icon: '✎', label: t('Rename pane'), onClick: () => document.querySelector<HTMLElement>(`[data-sid="${sid}"] .ph b`)?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) }]),
    ...(focus != null && focus !== sid && !zoomed ? [{ icon: '⇄', label: t('Swap with focused pane'), onClick: () => swapPanes(pid, sid, focus) }] : []),
    // a worker is its orchestrator's to run
    ...(pane.kind === 'chat' && !useApp.getState().chats[pane.chatId ?? '']?.meta.lead ? [{ icon: FORK_ICON, label: t('Fork chat'), onClick: () => forkChat(pid, sid) }] : []),
    { icon: SPLIT_RIGHT, label: t('Split right'), kbd: '⌘D', onClick: () => addPane(pid, pane.kind, { nextTo: sid, dir: 'row' }) },
    { icon: SPLIT_DOWN, label: t('Split down'), kbd: '⌘⇧D', onClick: () => addPane(pid, pane.kind, { nextTo: sid, dir: 'col' }) },
    { icon: zoomed ? UNFULL : FULL, label: zoomed ? t('Exit full size') : t('Full size'), kbd: '⌘⇧↩', onClick: () => toggleZoom(pid, sid) },
    ...(pane.kind === 'shell' ? [{ icon: '●', label: t('Change color'), onClick: () => recolorPane(pid, sid) }] : []),
    { sep: true },
    ...add,
    { sep: true },
    { icon: '×', label: t('Close pane'), kbd: '⌘W', danger: true, onClick: () => closePane(pid, sid) },
  ]
}

let dragSid: number | null = null
let dragPid: string | null = null // its project: another side's panes aren't this tree's

/** Where a drop lands: the outer quarter of each edge splits that side; the middle swaps. */
function dropZone(e: React.DragEvent): Side | 'swap' {
  const r = e.currentTarget.getBoundingClientRect()
  const x = (e.clientX - r.left) / r.width
  const y = (e.clientY - r.top) / r.height
  const d = Math.min(x, 1 - x, y, 1 - y)
  if (d > 0.25) return 'swap'
  return d === x ? 'left' : d === 1 - x ? 'right' : d === y ? 'top' : 'bottom'
}

function PaneBox({ pid, sid, style }: { pid: string; sid: number; style?: CSSProperties }) {
  const pane = useApp((s) => s.ws[pid].panes[sid])
  const side = useContext(SideCtx)
  const focused = useApp((s) => s.focus === side && (s.view === 'sessions' || s.view === 'console') && sideSession(s, side)?.focus === sid) // only in the focused side
  const chat = useApp((s) => (pane?.chatId ? s.chats[pane.chatId] : null))
  const solo = useApp((s) => sideSession(s, side)?.panes.length === 1)
  const zoomed = useApp((s) => sideSession(s, side)?.zoom === sid)
  const [drop, setDrop] = useState<Side | 'swap' | null>(null)
  const [editing, setEditing] = useState(false)
  if (!pane) return null
  const color = pane.kind === 'chat' && chat ? acctColor(chat.meta.model.accountId) : pane.color

  return (
    <section
      className={`pane${focused ? ' focus' : ''}${drop === 'swap' ? ' droptarget' : ''}`}
      data-sid={sid}
      data-drop={drop ?? undefined}
      style={{ ...style, ['--sc' as any]: `var(${color})`, ['--ac' as any]: `var(${color})` }}
      onMouseDown={(e) => e.button === 0 && !focused && focusPane(pid, sid)} // a right-click keeps focus, so the menu can swap with it
      onMouseUp={() => {
        // Copy-on-select for the transcript and the prompt box (xterm handles its own in terms.ts).
        const a = document.activeElement
        const sel = a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement
          ? a.value.slice(a.selectionStart ?? 0, a.selectionEnd ?? 0)
          : getSelection()?.toString()
        if (sel) navigator.clipboard.writeText(sel)
      }}
      onContextMenu={(e) => {
        if ((e.target as Element).closest('textarea, input, .xterm')) return
        e.preventDefault()
        e.stopPropagation()
        const sel = getSelection()?.toString() ?? ''
        const copy: MenuItem[] = sel ? [{ icon: '⧉', label: t('Copy'), kbd: '⌘C', onClick: () => navigator.clipboard.writeText(sel) }, { sep: true }] : []
        openMenu(e.clientX, e.clientY, [...copy, ...paneMenu(pid, sid)])
      }}
      onDragOver={(e) => { if (dragSid != null && dragPid === pid && dragSid !== sid) { e.preventDefault(); setDrop(dropZone(e)) } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node)) setDrop(null) }}
      onDrop={(e) => {
        e.preventDefault()
        setDrop(null)
        if (dragSid == null || dragPid !== pid || dragSid === sid) return
        const z = dropZone(e)
        if (z === 'swap') swapPanes(pid, dragSid, sid)
        else movePane(pid, dragSid, sid, z)
      }}
    >
      <header className="ph" draggable={!editing} title={t('Drag to move · double-click the title to rename')}
        onDragStart={(e) => { dragSid = sid; dragPid = pid; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(sid)) }}
        onDragEnd={() => (dragSid = dragPid = null)}>
        {pane.kind === 'shell' && <span className="ix" title={t('Change color')} onClick={() => recolorPane(pid, sid)}>❯</span>}
        {pane.kind === 'shell' && <span className="led on" />}
        {chat?.busy && <span className="led busy" />}
        {!(solo && pane.kind === 'chat') && <b
          contentEditable={editing}
          suppressContentEditableWarning
          onDoubleClick={(e) => { setEditing(true); requestAnimationFrame(() => { const el = e.target as HTMLElement; el.focus(); getSelection()?.selectAllChildren(el) }) }}
          onBlur={(e) => { setEditing(false); const v = e.currentTarget.textContent?.trim(); if (v && v !== shown(pane.name)) renamePane(pid, sid, v); else e.currentTarget.textContent = shown(pane.name) }}
          onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.textContent = shown(pane.name); if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.currentTarget.blur() } }}
        >{shown(pane.name)}</b>}
        <span className="pmeta">{chat ? modelLabel(chat.meta.model) : pane.cmd ?? 'zsh'}</span>
        <span className="grow" />
        {chat && (
          <button className={`pa ctx${chat.meta.ctx > 60 ? ' hot' : ''}`} disabled={chat.busy} title={t('Context {n}% used · click to /compact', { n: chat.meta.ctx }) + (acct(chat.meta.model.accountId)?.account.provider === 'antigravity' ? `\n${t('Context only. agy reports no cost or plan limits.')}` : '')}
            onClick={() => call('chats:compact', pane.chatId!)}>{t('compact ({n}%)', { n: chat.meta.ctx })}</button>
        )}
        <button className="pa" title={kbd(t('Split right ⌘D'))} aria-label={t('Split right')} onClick={() => addPane(pid, pane.kind, { nextTo: sid, dir: 'row' })}>{SPLIT_RIGHT}</button>
        <button className="pa sdown" title={kbd(t('Split down ⌘⇧D'))} aria-label={t('Split down')} onClick={() => addPane(pid, pane.kind, { nextTo: sid, dir: 'col' })}>{SPLIT_DOWN}</button>
        <button className="pa full" title={kbd(zoomed ? t('Back to the layout ⌘⇧↩') : t('Full size ⌘⇧↩'))} aria-label={t('Full size')} aria-pressed={zoomed} onClick={() => toggleZoom(pid, sid)}>{zoomed ? UNFULL : FULL}</button>
        <button className="pa fin" title={kbd(t('Close pane ⌘W'))} aria-label={t('Close pane')} onClick={() => closePane(pid, sid)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
        </button>
      </header>
      {pane.kind === 'shell' ? <ShellPane pid={pid} pane={pane} focused={focused} /> : <ChatPane pid={pid} chatId={pane.chatId!} focused={focused} />}
    </section>
  )
}

function SplitView({ pid, node, path, style }: { pid: string; node: Split; path: number[]; style?: CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null)

  const startDrag = (i: number, ev: React.PointerEvent) => {
    ev.preventDefault()
    const row = getComputedStyle(ref.current!).flexDirection === 'row' // a narrow side stacks rows (app.css)
    const kids = [...ref.current!.children].filter((c) => !c.classList.contains('gut'))
    const A = kids[i - 1].getBoundingClientRect()
    const B = kids[i].getBoundingClientRect()
    const start = row ? A.left : A.top
    const end = row ? B.right : B.bottom
    const total = node.sizes[i - 1] + node.sizes[i]
    const gut = ev.currentTarget as HTMLElement
    gut.classList.add('drag')
    const move = (e: PointerEvent) => {
      const f = Math.min(0.9, Math.max(0.1, ((row ? e.clientX : e.clientY) - start) / (end - start)))
      const sizes = [...node.sizes]
      sizes[i - 1] = total * f
      sizes[i] = total * (1 - f)
      const tree = curSession(useApp.getState().ws[pid])?.tree
      if (tree) setTree(pid, setSizes(tree, path, sizes))
    }
    const up = () => {
      gut.classList.remove('drag')
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  }

  // as shares of the split: flex-grow summing under 1 hands out only that much of the room, leaving a gap (a pane closed from three)
  const sum = node.sizes.reduce((a, b) => a + b, 0) || 1
  return (
    <div className={`split ${node.dir}`} ref={ref} style={style}>
      {node.kids.map((k, i) => (
        <SplitKid key={isLeaf(k) ? `p${k.sid}` : `s${i}`} pid={pid} node={k} path={[...path, i]} grow={node.sizes[i] / sum}
          gutter={i > 0 ? <div className="gut" role="separator" title={t('Drag to resize · double-click to even out')} onPointerDown={(e) => startDrag(i, e)}
            onDoubleClick={() => { const tree = curSession(useApp.getState().ws[pid])?.tree; if (tree) setTree(pid, setSizes(tree, path, node.sizes.map(() => 1))) }} /> : null} />
      ))}
    </div>
  )
}

function SplitKid({ pid, node, path, grow, gutter }: { pid: string; node: Node; path: number[]; grow: number; gutter: React.ReactNode }) {
  const style = { flex: `${grow} 1 0` }
  return (
    <>
      {gutter}
      {isLeaf(node) ? <PaneBox pid={pid} sid={node.sid} style={style} /> : <SplitView pid={pid} node={node} path={path} style={style} />}
    </>
  )
}

/** Full size: every pane at full width in a snapped strip, so a sideways swipe reaches the others. */
function ZoomStrip({ pid, sids, zoom }: { pid: string; sids: number[]; zoom: number }) {
  const side = useContext(SideCtx)
  const ref = useRef<HTMLDivElement>(null)
  const kids = () => [...ref.current!.children] as HTMLElement[]
  // Jump only when zoom changed from elsewhere (a click, a shortcut); a swipe is already there.
  useLayoutEffect(() => {
    const c = ref.current!, el = kids()[sids.indexOf(zoom)]
    if (el && Math.abs(el.offsetLeft - 10 - c.scrollLeft) > c.clientWidth / 2) c.scrollLeft = el.offsetLeft - 10
  }, [zoom, sids.join()])
  useEffect(() => {
    const c = ref.current!
    const settle = () => {
      // A nudge past 10% toward a neighbour goes there, so single wheel ticks aren't snapped back.
      const cur = sids.indexOf(zoom), off = c.scrollLeft - (kids()[cur].offsetLeft - 10), step = c.clientWidth / 10
      const i = Math.min(sids.length - 1, Math.max(0, cur + (off > step ? 1 : off < -step ? -1 : 0)))
      c.scrollTo({ left: kids()[i].offsetLeft - 10, behavior: 'smooth' })
      if (sids[i] !== zoom) (focusSide(side), toggleZoom(pid, sids[i])) // toggleZoom edits the focused side's session
    }
    c.addEventListener('scrollend', settle)
    return () => c.removeEventListener('scrollend', settle)
  }, [pid, zoom, side, sids.join()])
  return <div className="tiles zoomstrip" data-pid={pid} ref={ref}>{sids.map((sid) => <PaneBox key={sid} pid={pid} sid={sid} />)}</div>
}

export function PaneTree({ pid }: { pid: string }) {
  const side = useContext(SideCtx)
  const tree = useApp((s) => sideSession(s, side)?.tree)
  const zoom = useApp((s) => sideSession(s, side)?.zoom)
  // the session the other side shows, for a moment, until this side's own fresh one is made (actions.ts freshBeside)
  const taken = useApp((s) => pid !== CONSOLE && s.sides.some((x, j) => j !== side && x.view === 'sessions' && x.pid === pid && sideSid(s, j) === sideSid(s, side)) && s.focus === side)
  if (taken) return <div className="tiles" />
  if (tree && zoom != null && leaves(tree).includes(zoom)) return <ZoomStrip pid={pid} sids={leaves(tree)} zoom={zoom} />
  return (
    <div className="tiles" data-pid={pid} onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, paneMenu(pid, null)) }}>
      {tree && (isLeaf(tree) ? <PaneBox pid={pid} sid={tree.sid} /> : <SplitView pid={pid} node={tree} path={[]} />)}
    </div>
  )
}
