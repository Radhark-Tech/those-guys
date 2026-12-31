import { useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useApp, curSession, acctColor, shown, sideSession, sideSid, SideCtx, toast, type ChatState } from '../state/store'
import { addPane, closePane, focusPane, focusSide, forkChat, moveChat, movePane, recolorPane, renamePane, setTree, swapPanes, toggleZoom } from '../state/actions'
import { isLeaf, leaves, setSizes, type Node, type Side, type Split } from './tree'
import { menuAt, openMenu, type MenuItem } from '../ui'
import { call, errText, kbd } from '../api'
import { ShellPane } from './ShellPane'
import { ChatPane, AUTO_ICON, CHAT_ICON, DESK_ICON, FORK_ICON, HANDOFF_ICON, SHELL_ICON, TEAM_ICON, teamMenu } from './ChatPane'
import { setPref, useHandoffPrefs } from '../chrome/Onboarding'
import { BranchChip } from './Worktree'
import { CONSOLE, QUICK, type ChatMeta } from '../../shared/types'
import { t } from '../../shared/i18n'

const Ico = ({ d }: { d: string }) => <svg className="g" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
const SPLIT_RIGHT = <Ico d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 4v16" />
const SPLIT_DOWN = <Ico d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 12h18" />
const FULL = <Ico d="M14 4h6v6M10 20H4v-6M20 4l-6 6M4 20l6-6" />
const UNFULL = <Ico d="M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6" />
const CLOSE = <Ico d="M6 6l12 12M18 6L6 18" />
const CARET = <Ico d="M6 9l6 6 6-6" />
const ARROW = <Ico d="M5 12h14M13 6l6 6-6 6" />
const COMPACT = <Ico d="M4 7h16M7 12h10M10 17h4" />

/** Your last prompt as the header says it: what the agent is doing on it, else its first line with files, paths and @mentions left out. */
export function lastAsk(chat?: ChatState | null): string | null {
  const u = chat?.entries.findLast((e) => e.t === 'user' && !/^\/[\w:-]+(\s|$)/.test(e.text))
  if (!u || u.t !== 'user') return null
  return chat!.meta.doing ?? (bare(u.text) || null)
}
export const bare = (text: string) => (text.trim().split('\n')[0] ?? '')
  .replace(/(^|\s)(@\S+|[~.]?\/?[\w.-]+(?:\/[\w.-]+)+|[\w.-]+\.(?:png|jpe?g|gif|webp|svg|pdf|[cm]?[jt]sx?|md|json|rs|py|go|swift|css|html|ya?ml|toml|txt|sh|lock))(?=[\s,.;:!?)]|$)/gi, '$1')
  .replace(/\s{2,}/g, ' ').replace(/^[\s,;:]+|[\s,;:]+$/g, '')

/** Tips closed for a chat (✕, Esc, clicking away) until its next hand-off; Got it turns them off everywhere. */
const tipsClosed = new Set<string>()

/** How full the chat's context is; a click offers Compact or Hand off. Blue with a tick at the threshold when hand-offs are automatic. */
function ContextRing({ chatId, ctx, busy, tip, onTipClose }: { chatId: string; ctx: number; busy: boolean; tip: boolean; onTipClose: (never: boolean) => void }) {
  const h = useHandoffPrefs()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!tip) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onTipClose(false)
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as globalThis.Node) && onTipClose(false)
    addEventListener('keydown', key)
    addEventListener('pointerdown', away, true)
    return () => (removeEventListener('keydown', key), removeEventListener('pointerdown', away, true))
  }, [tip])
  if (ctx < 20 && !h.auto && !tip) return null
  const C = 37.7 // 2πr, r = 6
  const menu = (el: Element) => menuAt(el, [
    { heading: t('Context {n}% used', { n: ctx }) },
    { icon: COMPACT, disabled: busy, label: <span className="mopt">{t('Compact')}<small>{t('Summarize this chat in place and keep going. Older detail may be lost.')}</small></span>, onClick: () => call('chats:compact', chatId) },
    { icon: HANDOFF_ICON, disabled: busy, label: <span className="mopt">{t('Hand off')}<small>{t('A fresh session in this pane on the same model, briefed with the goal, what’s done and the files that matter.')}</small></span>, onClick: () => call('chats:handoff', chatId) },
  ])
  const handoff = () => (onTipClose(false), call('chats:handoff', chatId))
  return (
    <div className="ringw" ref={ref}>
      <button className={`pa ring${h.auto ? ' auto' : ctx >= 70 ? ' hot' : ''}${tip ? ' pulse' : ''}`} onClick={(e) => menu(e.currentTarget)}
        title={h.auto ? t('Context {n}% · hand-off at {at}%\nPast {at}%, this chat goes on in a fresh session after the turn, briefed with what matters: models get worse as their context fills. Click to compact or hand off now.', { n: ctx, at: h.at }) : t('Context {n}% used · click to compact or hand off', { n: ctx })}>
        <svg viewBox="0 0 16 16" aria-hidden>
          <circle className="tr" cx="8" cy="8" r="6" />
          <circle className="fl" cx="8" cy="8" r="6" strokeDasharray={`${(Math.min(ctx, 100) / 100) * C} ${C}`} />
          {h.auto && <path className="tk" d="M14.6 8h-2.2" transform={`rotate(${h.at * 3.6} 8 8)`} />}
        </svg>
        {h.auto && AUTO_ICON}
        {ctx}%
      </button>
      {tip && (
        <div className="coach" role="dialog" aria-label={t('Hand-off tip')}>
          <div className="chd">{HANDOFF_ICON}<b>{t('This chat is {n}% full', { n: ctx })}</b><span className="tag">{t('Tip')}</span>
            <button className="cx" title={t('Close for this chat')} aria-label={t('Close for this chat')} onClick={() => onTipClose(false)}>{CLOSE}</button>
          </div>
          <p>{t('Models get worse as their context fills up. Hand off starts a fresh session in this same pane, briefed with the goal, what’s done and the files that matter.')}</p>
          <div className="cacts">
            <button className="btn go" onClick={handoff}>{t('Hand off now')}</button>
            <button className="btn" onClick={() => (onTipClose(false), setPref({ autoHandoff: true }))}>{t('Do it automatically')}</button>
            <button className="btn ghost" title={t('Don’t show this tip again')} onClick={() => onTipClose(true)}>{t('Got it')}</button>
          </div>
        </div>
      )}
    </div>
  )
}

// 'New chat' is the stored default name (main and actions.ts compare it), so it's translated only where shown.

/** A plain chat of a project: not a team's already, nor a PR's, a meeting's or a loop's. */
const canLead = (m?: ChatMeta) => !!m && !m.team && !m.lead && !m.pr && !m.ask && !m.meetingId && !m.meetingsAsk && !m.loop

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
    ...(pane.kind === 'chat' && (s?.panes.length === 1 || lastAsk(useApp.getState().chats[pane.chatId ?? ''])) ? [] : [{ icon: '✎', label: t('Rename pane'), onClick: () => document.querySelector<HTMLElement>(`[data-sid="${sid}"] .ph b`)?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) }]),
    ...(focus != null && focus !== sid && !zoomed ? [{ icon: '⇄', label: t('Swap with focused pane'), onClick: () => swapPanes(pid, sid, focus) }] : []),
    // a worker is its orchestrator's to run
    ...(pane.kind === 'chat' && !useApp.getState().chats[pane.chatId ?? '']?.meta.lead ? [{ icon: FORK_ICON, label: t('Fork chat'), onClick: () => forkChat(pid, sid) }] : []),
    // the same chat goes on with a team (it leads, they edit), or back to working alone
    ...(pane.kind === 'chat' && pane.chatId && pid !== CONSOLE && pid !== QUICK && canLead(useApp.getState().chats[pane.chatId]?.meta) ? [{ icon: TEAM_ICON, label: t('Continue with a team…'), onClick: () => teamMenu(pid, { lead: useApp.getState().chats[pane.chatId!]?.meta.model, onPick: (team) => void call('chats:joinTeam', pane.chatId!, team).catch((e) => toast(errText(e))) }) }] : []),
    ...(pane.kind === 'chat' && pane.chatId && useApp.getState().chats[pane.chatId]?.meta.team ? [{ icon: CHAT_ICON, label: t('Continue alone'), onClick: () => void call('chats:leaveTeam', pane.chatId!) }] : []),
    // a chat that turned out not to be about this project's code: on to Desk, history and all
    ...(pane.kind === 'chat' && pane.chatId && pid !== CONSOLE && pid !== QUICK && !useApp.getState().chats[pane.chatId]?.meta.lead && !useApp.getState().chats[pane.chatId]?.meta.team ? [{ icon: DESK_ICON, label: t('Move to Desk'), onClick: () => void moveChat(pane.chatId!, QUICK) }] : []),
    { icon: SPLIT_RIGHT, label: t('Split right'), onClick: () => addPane(pid, pane.kind, { nextTo: sid, dir: 'row' }) },
    { icon: SPLIT_DOWN, label: t('Split down'), kbd: '⌘⇧D', onClick: () => addPane(pid, pane.kind, { nextTo: sid, dir: 'col' }) },
    ...(s?.panes.length === 1 ? [] : [{ icon: zoomed ? UNFULL : FULL, label: zoomed ? t('Exit full size') : t('Full size'), kbd: '⌘⇧↩', onClick: () => toggleZoom(pid, sid) }]),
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
  const h = useHandoffPrefs()
  const [, redraw] = useState(0)
  if (!pane) return null
  const ask = lastAsk(chat) // from chat, not a selector: a selector would scan its entries on every store update
  const hands = chat?.entries.filter((e) => e.t === 'handoff').length ?? 0
  const tipKey = `${pane.chatId}:${hands}`
  const tip = !!chat && focused && !chat.busy && chat.meta.ctx >= 70 && h.tip && !h.auto && !tipsClosed.has(tipKey)
  const closeTip = (never: boolean) => (never ? void setPref({ handoffTip: false }) : tipsClosed.add(tipKey), redraw((n) => n + 1))
  const toAsk = (el: HTMLElement) => [...(el.closest('.pane')?.querySelectorAll<HTMLElement>('.tui > .u[data-u]') ?? [])].at(-1)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  const color = pane.kind === 'chat' && chat ? acctColor(chat.meta.model.accountId) : pane.color

  return (
    <section
      className={`pane${focused ? ' focus' : ''}${drop === 'swap' ? ' droptarget' : ''}`}
      data-sid={sid}
      data-drop={drop ?? undefined}
      style={{ ...style, ['--sc' as any]: `var(${color})`, ['--ac' as any]: `var(${color})` }}
      onMouseDown={(e) => e.button === 0 && !focused && focusPane(pid, sid)} // a right-click keeps focus, so the menu can swap with it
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
      <header className={`ph${chat?.busy ? ' work' : ''}`} draggable={!editing} title={t('Drag to move · double-click the title to rename')}
        onDragStart={(e) => { dragSid = sid; dragPid = pid; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(sid)) }}
        onDragEnd={() => (dragSid = dragPid = null)}>
        {pane.kind === 'shell' && <span className="ix" title={t('Change color')} onClick={() => recolorPane(pid, sid)}>❯</span>}
        {pane.kind === 'shell' && <span className="led on" />}
        {chat && ask
          ? <button className="ask" title={t('Back to this prompt')} onClick={(e) => toAsk(e.currentTarget)}>{ARROW}<span>{ask}{chat.busy && '…'}</span></button>
          : !(solo && pane.kind === 'chat') && <b
          contentEditable={editing}
          suppressContentEditableWarning
          onDoubleClick={(e) => { setEditing(true); requestAnimationFrame(() => { const el = e.target as HTMLElement; el.focus(); getSelection()?.selectAllChildren(el) }) }}
          onBlur={(e) => { setEditing(false); const v = e.currentTarget.textContent?.trim(); if (v && v !== shown(pane.name)) renamePane(pid, sid, v); else e.currentTarget.textContent = shown(pane.name) }}
          onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.textContent = shown(pane.name); if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.currentTarget.blur() } }}
        >{shown(pane.name)}</b>}
        {pane.cmd && <span className="pmeta">{pane.cmd}</span>}
        {pane.kind === 'shell' && <BranchChip pid={pid} sid={sid} />}
        <span className="grow" />
        {chat && <ContextRing chatId={pane.chatId!} ctx={chat.meta.ctx} busy={chat.busy} tip={tip} onTipClose={closeTip} />}
        <span className="acts">
          <button className="pa" title={kbd(t('Split right · ⌥-click: split down'))} aria-label={t('Split right')} onClick={(e) => addPane(pid, pane.kind, { nextTo: sid, dir: e.altKey ? 'col' : 'row' })}>{SPLIT_RIGHT}</button>
          <button className="pa car" aria-label={t('Split…')} onClick={(e) => menuAt(e.currentTarget, [
            { icon: SPLIT_RIGHT, label: t('Split right'), onClick: () => addPane(pid, pane.kind, { nextTo: sid, dir: 'row' }) },
            { icon: SPLIT_DOWN, label: t('Split down'), kbd: '⌘⇧D', onClick: () => addPane(pid, pane.kind, { nextTo: sid, dir: 'col' }) },
          ])}>{CARET}</button>
          {!solo && <button className="pa full" title={kbd(zoomed ? t('Back to the layout ⌘⇧↩') : t('Full size ⌘⇧↩'), 'zoom')} aria-label={t('Full size')} aria-pressed={zoomed} onClick={() => toggleZoom(pid, sid)}>{zoomed ? UNFULL : FULL}</button>}
          <button className="pa fin" title={kbd(t('Close pane ⌘W'))} aria-label={t('Close pane')} onClick={() => closePane(pid, sid)}>{CLOSE}</button>
        </span>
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
