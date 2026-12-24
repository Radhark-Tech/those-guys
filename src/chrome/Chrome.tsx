import { useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { flushSync } from 'react-dom'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { useApp, set, get, curSession, isDraft, acctColor, acctLogo, acctName, shown, toast, tabsOf, limitsOf, sideSid, sideSession, SideCtx, type ChatState } from '../state/store'
import { addProject, showProject, closeProject, openProject, splitProject, trustProject, moveTab, dropTab, focusSide, newSession, switchSession, closeSession, finishSession, toggleFavorite, deleteSession, duplicateSession, renameSession, addPane, refreshGit, applyTheme, isDark, openWorkflow, runWorkflow, openMeeting, openQuick, send, deskArchived, inList, organizeDesk, saveCollections, deleteDeskChat } from '../state/actions'
import { menuAt, openMenu, confirmDlg, popAt, closePop, NewButton, noAutocorrect, type MenuItem } from '../ui'
import type { LightTheme, DarkTheme, LogEntry, MeetingState, Project, Workflow } from '../../shared/types'
import { call, errText, isWin, kbd, OS } from '../api'
import { WinControls } from './WinControls'
import { IconEditor, TabIcon, useFound, findIcons, refindIcons } from './IconEditor'
import { openSettings, SettingsButton, Face, useMyName, setPref, pickPalette, useCalRail, useConsole, useHidden, useTaskBadge, useReviewBadge, usePrefsLoaded, useBarHidden, useDoneTab, useScrollProjectTabs } from './Onboarding'
import { NextMeeting } from '../meetings/Calendar'
import { isFresh } from '../tasks/fresh'
import { PortsButton } from './Ports'
import { BellButton } from './Bell'
import { McpButton } from './Mcp'
import { RailIcon, type RailIconName } from './RailIcons'
import type { BarItem, RailSection } from '../../shared/contracts'
import { CONSOLE, DARK_THEMES, LIGHT_THEMES, type Surfaces } from '../../shared/types'
import { CHAT_ICON, CLOCK, FORK_ICON, SHELL_ICON, TEAM_ICON, teamMenu, whenText } from '../panes/ChatPane'
import { TreeTabs, WorktreeList, chatInTree, useTrees } from '../panes/Worktree'
import { dateLocale, limitLabel, t } from '../../shared/i18n'
import { cloneName } from '../../shared/os'

// The project tab being dragged and the side it's from, for every side's strip: tabs reorder live as it passes their
// midpoint, and the other side becomes where it drops.
const useDrag = create<{ pid: string | null; from: number }>(() => ({ pid: null, from: 0 }))
/** The tab being dragged, set as the drag starts: WebKit can hold animation frames (and so the state above) until a native drag ends. */
let dragSrc: { pid: string; from: number } | null = null
const endDrag = () => { dragSrc = null; useDrag.setState({ pid: null }) }
// WebKit can lose a tab's dragend; the drop overlay then stays over the window and eats every click.
// No pointerdown fires mid-drag, so any click (or Escape) means the drag is over.
const staleDrag = (e: Event) => { if (useDrag.getState().pid && (e.type !== 'keydown' || (e as KeyboardEvent).key === 'Escape')) endDrag() }
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, staleDrag, true)

/** Side `i`'s strip: its projects (all of them with one side), the Quick and Files tabs, + and, on the last side, ports, the bell and Settings. */
export function ProjectTabs({ i }: { i: number }) {
  const projects = useApp((s) => s.projects)
  const ids = useApp(useShallow((s) => tabsOf(s, i)))
  const active = useApp((s) => s.sides[i]?.pid)
  const files = useApp((s) => s.files)
  const inFiles = useApp((s) => s.sides[i]?.view === 'files')
  const inQuick = useApp((s) => s.sides[i]?.view === 'quick')
  const n = useApp((s) => s.sides.length)
  const split = n > 1
  // a project's tab: a pulsing dot while a chat in it works, a green one once a reply finished unseen (cleared on opening it)
  const flag = useDoneTab()
  const scroll = useScrollProjectTabs()
  // the closed projects, for the Closed button: asked again whenever one opens or closes
  const [closed, setClosed] = useState<Project[]>([])
  const last = i === n - 1 // only the last side shows the Closed button
  useEffect(() => void (last && call('projects:recent').then(setClosed).catch(() => setClosed([]))), [projects.length, last])
  const working = useApp((s) => Object.values(s.chats).filter((c) => c.busy && !c.meta.loop).map((c) => c.meta.projectId).join('\n')).split('\n')
  const doneTabs = useApp((s) => s.doneTabs)
  useEffect(() => { if (active && doneTabs.includes(active)) set({ doneTabs: doneTabs.filter((x) => x !== active) }) }, [active, doneTabs])
  const mine = ids.map((id) => projects.find((p) => p.id === id)!)
  // a tab without a picked icon shows its repo's own, found once per project
  const found = useFound()
  const bare = mine.filter((p) => !p.icon).map((p) => p.id)
  useEffect(() => findIcons(bare), [bare.join()]) // again when an icon goes (Restore default)
  useEffect(() => {
    const back = () => refindIcons(bare)
    addEventListener('focus', back)
    return () => removeEventListener('focus', back)
  }, [bare.join()])
  const [iconFor, setIconFor] = useState<string | null>(null)
  const iconAt = mine.findIndex((p) => p.id === iconFor)
  const strip = useRef<HTMLDivElement>(null)
  const spare = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  // too many tabs for their names: just their letters (the name is in the tooltip), until the names fit again
  const [squeezed, setSqueezed] = useState(false)
  const full = useRef(0) // the strip's width with every name whole, measured as it squeezed
  const fit = () => {
    const el = strip.current
    if (!el || scroll) return
    if (!el.classList.contains('compact')) {
      // only what flex took from a tab counts: a long name cut at the tab's max-width stays cut with room to spare, and would squeeze forever
      const cut = [...el.querySelectorAll<HTMLElement>('.ptab')].reduce((n, tab) => {
        const b = tab.querySelector('b')
        return b ? n + Math.max(0, Math.min(b.scrollWidth - b.clientWidth, (parseFloat(getComputedStyle(tab).maxWidth) || Infinity) - tab.offsetWidth)) : n
      }, 0)
      if (cut > 0 || el.scrollWidth > el.clientWidth + 1) { full.current = el.scrollWidth + cut; setSqueezed(true) }
    } else if (el.clientWidth + (spare.current?.clientWidth ?? 0) >= full.current) setSqueezed(false)
  }
  const names = mine.map((p) => p.name).join('\n')
  // a tab came, went or was renamed: measure again with the names showing (before paint, so nothing flickers)
  useLayoutEffect(() => setSqueezed(false), [names, scroll])
  const measure = () => {
    fit()
    const el = strip.current
    if (el) setOverflow(el.scrollWidth > el.clientWidth + 1)
  }
  useLayoutEffect(measure, [names, squeezed, scroll])
  const [editing, setEditing] = useState<string | null>(null)
  const drag = useDrag()
  const dragging = drag.pid && drag.from === i ? drag.pid : null
  const [creating, setCreating] = useState<'new' | 'clone' | null>(null)
  const [drop, setDrop] = useState<'left' | 'right' | null>(null)
  // Tab lefts captured right before a reorder, so the layout effect can slide each tab from where it was (FLIP).
  const lefts = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    if (!lefts.current.size) return
    strip.current?.querySelectorAll<HTMLElement>('[data-pid]').forEach((el) => {
      const dx = (lefts.current.get(el.dataset.pid!) ?? 0) - el.getBoundingClientRect().left
      if (dx) el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' })
    })
    lefts.current.clear()
  }, [ids.join()])
  const rename = async (id: string, name: string) => {
    setEditing(null)
    set({ projects: await call('projects:rename', id, name) })
  }
  useEffect(() => {
    const el = strip.current
    if (!el) return // Desk has no tabs
    const check = measure
    const ro = new ResizeObserver(check)
    ro.observe(el)
    if (spare.current) ro.observe(spare.current)
    check()
    // Vertical wheel scrolls the strip sideways; must be non-passive to preventDefault.
    const wheel = (e: WheelEvent) => {
      if (!e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return
      el.scrollLeft += e.deltaY
      e.preventDefault()
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => { ro.disconnect(); el.removeEventListener('wheel', wheel) }
  }, [inQuick, scroll])
  useEffect(() => {
    strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
    const el = strip.current
    if (el) setOverflow(el.scrollWidth > el.clientWidth + 1)
  }, [active, inFiles, inQuick, ids.length, scroll])
  /** Whatever a tab does, it does in this side. */
  const here = (f: () => unknown) => () => (focusSide(i), void f())
  // in a split the strip is the side's own; with one side it's the projects' order
  const reorder = (from: number, to: number) => {
    const next = [...ids]
    next.splice(to, 0, next.splice(from, 1)[0])
    if (split) set({ sides: get().sides.map((s, j) => (j === i ? { ...s, tabs: next } : s)) })
    else set({ projects: next.map((id) => projects.find((p) => p.id === id)!) })
  }
  const close = (p: Project) => {
    // on the other side too: it just leaves this strip
    if (get().sides.some((_, j) => j !== i && tabsOf(get(), j).includes(p.id))) return dropTab(p.id, i)
    confirmDlg({ title: t('Close {name}?', { name: p.name }), body: t('Its shells are killed. Chats and layout are kept for when you open it again.'), yes: t('Close project'), onYes: () => closeProject(p.id) })
  }
  const reopen = (p: Project) => call('projects:reopen', p.path).then(showProject).catch((x) => toast(errText(x)))
  const other = i === 0 ? 'right' : 'left'
  const tab = (p: Project, sel: boolean, open: () => void) => (
    <button key={p.id} data-pid={p.id} className={`ptab${dragging === p.id ? ' drag' : ''}${!flag ? '' : working.includes(p.id) ? ' working' : doneTabs.includes(p.id) ? ' done' : ''}`} role="tab" aria-selected={sel} style={{ ['--c' as any]: `var(${p.color})` }} onClick={open} title={`${p.name} · ${p.path}`}
      onDoubleClick={() => setEditing(p.id)}
      // a middle click splits the project: it on both sides
      onMouseDown={(e) => e.button === 1 && e.preventDefault()}
      onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); void splitProject(p.id, i) } }}
      onContextMenu={(e) => { e.preventDefault(); menuAt(e.currentTarget, [
        { icon: <Stroke d={SPLIT} />, label: t('Split {name}', { name: p.name }), kbd: '⌘\\', onClick: () => void splitProject(p.id, i) },
        { icon: <Stroke d={SPLIT} />, label: t('Split with another session'), onClick: () => void splitProject(p.id, i, 'sessions') },
        { icon: <Stroke d={SPLIT} />, label: split ? (other === 'right' ? t('Move to the right side') : t('Move to the left side')) : t('Open on the right'), disabled: !split && ids.length < 2, onClick: () => void moveTab(p.id, i, split ? other : 'right') },
        { sep: true },
        { label: t('Rename'), onClick: () => setEditing(p.id) },
        { label: t('Reset name'), onClick: () => rename(p.id, '') },
        { label: t('Icon and color…'), onClick: () => setIconFor(p.id) },
        { sep: true },
        { label: t('Close {name}', { name: p.name }), onClick: () => close(p) },
      ]) }}
      draggable={editing !== p.id} onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', p.id); dragSrc = { pid: p.id, from: i }; setTimeout(() => dragSrc && useDrag.setState(dragSrc)) }} // the look changes after the drag image is taken
      onDragOver={(e) => {
        const d = dragSrc
        if (!d || d.pid === p.id || d.from !== i) return
        e.preventDefault()
        const from = ids.indexOf(d.pid), to = ids.indexOf(p.id)
        const r = e.currentTarget.getBoundingClientRect(), mid = r.left + r.width / 2
        // Only past the midpoint, so tabs of different widths don't flip back and forth.
        if (from < 0 || (from < to ? e.clientX < mid : e.clientX > mid)) return
        strip.current!.querySelectorAll<HTMLElement>('[data-pid]').forEach((el) => lefts.current.set(el.dataset.pid!, el.getBoundingClientRect().left))
        reorder(from, to)
      }}
      onDrop={(e) => e.preventDefault()}
      onDragEnd={() => { if (dragSrc && !split) call('projects:order', get().projects.map((x) => x.id)); endDrag() }}>
      <TabIcon name={p.name} src={p.icon || found[p.id] || undefined} edit={p.iconEdit} />
      {editing === p.id ? (
        <input autoFocus defaultValue={p.name} aria-label={t('Project name')} onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.stopPropagation()}
          onBlur={(e) => rename(p.id, e.currentTarget.value)}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setEditing(null) }}
          onKeyUp={(e) => e.key === ' ' && e.preventDefault()} /> // inside the tab's button: Space's keyup would click it, opening the project and ending the rename
      ) : <b>{p.name}</b>}
      <span className="x" role="button" aria-label={t('Close {name}', { name: p.name })} onClick={(e) => { e.stopPropagation(); close(p) }}>×</span>
    </button>
  )
  /** New project, clone, open a folder, and the recent ones: the + menu, and the bottom of Desk's Projects menu. */
  const addItems = async (): Promise<MenuItem[]> => {
    const recent = await call('projects:recent').catch(() => [])
    return [
        { icon: <Stroke d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5zM12 10.5v5M9.5 13h5" />, label: t('New project…'), onClick: here(() => setCreating('new')) },
        { icon: <Stroke d="M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9" />, label: t('Clone a repo…'), onClick: here(() => setCreating('clone')) },
        { icon: <Stroke d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z" />, label: t('Open a folder…'), onClick: here(addProject) },
        ...(recent.length ? [{ icon: <Stroke d={CLOCK_D} />, label: t('Open recent'), onClick: (): MenuItem[] => [
          { heading: t('Recent') },
          ...recent.slice(0, 10).map((p) => ({ icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />, label: p.name, onClick: here(() => reopen(p)) })),
        ] }] : []),
    ]
  }
  const dragName = projects.find((p) => p.id === drag.pid)?.name ?? ''
  // where a dragged tab can drop: with one side, either half (a new side there); split, the other side, strip included
  const zones: ('left' | 'right')[] = !drag.pid ? [] : !split ? ['left', 'right'] : drag.from !== i ? [i === 0 ? 'left' : 'right'] : []
  return (
    <div className="top" data-tauri-drag-region>
      {i === 0 && <div className="lights" data-tauri-drag-region />}
      {/* Desk is about no project: its strip just says so, the projects folded into one menu */}
      {inQuick ? (
        <div className="ptabs deskstrip" data-tauri-drag-region>
          <b data-tauri-drag-region>Desk</b>
          <button className="deskproj" onClick={async (e) => { const el = e.currentTarget; menuAt(el, [
            ...(projects.length ? [{ heading: t('{n} projects', { n: projects.length }) }, ...projects.map((p) => ({ icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />, label: p.name, onClick: here(() => (openProject(p.id), set({ view: 'sessions' }))) })), { sep: true }] : []),
            ...(await addItems()),
          ]) }}>
            {mine.slice(0, 3).map((p) => <TabIcon key={p.id} name={p.name} color={p.color} src={p.icon || found[p.id] || undefined} edit={p.iconEdit} />)}
            {t('Projects')}
            <svg viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
          </button>
        </div>
      ) : (
      <div className={scroll ? 'ptabs scroll' : squeezed ? 'ptabs compact' : 'ptabs'} role="tablist" aria-label={t('Projects')} ref={strip}>
        {files && (
          <button className="ptab" role="tab" aria-selected={inFiles} style={{ ['--c' as any]: 'var(--dev)' }} onClick={here(() => set({ view: 'files' }))} title={t('Files opened from {files}', { files: OS.files })}>
            <i>{t('Files')[0]}</i>
            <b>{t('Files')}</b>
          </button>
        )}
        {mine.map((p) => tab(p, p.id === active && !inFiles, here(() => openProject(p.id))))}
      </div>
      )}
      {overflow && !inQuick && (
        <button className="plist" title={t('All projects')} aria-label={t('All projects')} onClick={(e) => menuAt(e.currentTarget, [
          { heading: t('{n} projects', { n: projects.length }) },
          ...projects.map((p) => ({
            icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />,
            label: p.id === active ? <b>{p.name}</b> : p.name,
            onClick: here(() => openProject(p.id)),
          })),
        ])}>
          <svg viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
          <small>{projects.length}</small>
        </button>
      )}
      {!inQuick && last && closed.length > 0 && (
        <button className="plist pclosed" title={t('Closed projects: their chats are kept')} aria-label={t('Closed projects')} onClick={(e) => menuAt(e.currentTarget, [
          { heading: t('{n} closed · chats kept', { n: closed.length }) },
          ...closed.map((p) => ({ icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />, label: p.name, onClick: here(() => reopen(p)) })),
        ])}>
          <svg viewBox="0 0 24 24" aria-hidden><path d="M3 4h18v4H3zM5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" /></svg>
          <small>{closed.length}</small>
        </button>
      )}
      {!inQuick && <button className="padd" title={t('New project or open a folder')} aria-label={t('New project or open a folder')} onClick={async (e) => { const el = e.currentTarget; menuAt(el, await addItems()) }}>
        <svg viewBox="0 0 24 24" aria-hidden><path d="M12 5v14M5 12h14" /></svg>
      </button>}
      {!inQuick && <div className="tabspace" ref={spare} data-tauri-drag-region />}
      {i === n - 1 && <><McpButton /><PortsButton /><BellButton /><SettingsButton /></>}
      {isWin && i === n - 1 && <WinControls />}
      {creating && <NewProject clone={creating === 'clone'} onClose={() => setCreating(null)} />}
      {iconAt >= 0 && <IconEditor project={mine[iconAt]} neighbors={[mine[iconAt - 1] ?? mine[iconAt + 2], mine[iconAt + 1] ?? mine[iconAt - 2]].filter(Boolean)} onClose={() => setIconFor(null)} />}
      {/* a tab dragged onto the window's left or right half opens there as a side; split, onto the other side it moves there */}
      {zones.length > 0 && (
        <div className={split ? 'tabdrop here' : 'tabdrop'}>
          {zones.map((at) => (
            <div key={at} className={drop === at ? 'on' : ''} onDragOver={(e) => { e.preventDefault(); setDrop(at) }} onDragLeave={() => setDrop(null)}
              onDrop={(e) => {
                e.preventDefault()
                // the dragged tab leaves its strip and can miss its dragend: done with the drag first
                const { pid, from } = dragSrc ?? useDrag.getState()
                if (pid && !split) call('projects:order', get().projects.map((x) => x.id)) // a reorder on the way here sticks
                endDrag()
                setDrop(null)
                if (pid) void moveTab(pid, from, at)
              }}>
              {drop === at && <span>{split ? t('Drop to move {name} here', { name: dragName }) : at === 'left' ? t('Drop to open {name} on the left', { name: dragName }) : t('Drop to open {name} on the right', { name: dragName })}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const SPLIT = 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 4v16'
// a window with its left or right part marked: where the other side is
const SIDE_L = 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4v16'
const SIDE_R = 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM15 4v16'

const CLOCK_D = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2'
const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const Stroke = ({ d }: { d: string }) => (
  <svg className="g" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
)

/** A new, empty folder opened as a project: just its name and where it goes. With clone, a repo cloned there instead. */
function NewProject({ clone, onClose }: { clone?: boolean; onClose: () => void }) {
  const [name, setName] = useState('')
  const [dir, setDir] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => void call('projects:startDir').then(setDir), [])
  const pick = async () => {
    const d = await call('projects:pickDir', dir, t('Where should the project live?'))
    if (d) setDir(d)
  }
  const create = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      await showProject(await (clone ? call('projects:clone', dir, name) : call('projects:create', dir, name, t('A folder name can’t have / \\ : * ? " < > |'))))
      onClose()
    } catch (x) {
      setErr(errText(x))
    } finally {
      setBusy(false)
    }
  }
  const folder = (clone ? cloneName(name) : name.trim()) ?? ''
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <form className="dlg newproj" role="dialog" aria-label={clone ? t('Clone a repo') : t('New project')} onSubmit={create} onKeyDown={(e) => e.key === 'Escape' && !busy && onClose()}>
        <h3>{clone ? t('Clone a repo') : t('New project')}</h3>
        <input className="onbin" autoFocus placeholder={clone ? t('https://github.com/owner/repo, git@… or owner/repo') : t('Name')} aria-label={clone ? t('Repo URL') : t('Name')} value={name} onChange={(e) => { setName(e.target.value); setErr('') }} />
        <div className="onbrow">
          <code title={dir}><span>{dir}/</span><b>{folder}</b></code>
          <button type="button" className="btn" onClick={pick} disabled={busy}>{t('Change…')}</button>
        </div>
        {err && <p className="bad">{err}</p>}
        <div className="acts">
          <button type="button" className="btn ghost" onClick={onClose} disabled={busy}>{t('Cancel')}</button>
          <button className="btn go" disabled={!folder || !dir || busy}>{clone ? (busy ? t('Cloning…') : t('Clone')) : t('Create')}</button>
        </div>
      </form>
    </div>
  )
}

/** Asks once about a project opened or cloned here, when it's first on screen. Leaving it any way is "Not now". */
export function TrustPrompt() {
  const p = useApp((s) => s.projects.find((x) => x.id === s.sides[s.focus]?.pid && x.trust === 'ask'))
  const dlg = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!p) return
    // the chat opening behind it takes the keyboard: it stays here until answered
    const stay = (e: FocusEvent) => !dlg.current?.contains(e.target as Node) && dlg.current?.querySelector('button')?.focus()
    document.addEventListener('focusin', stay)
    dlg.current?.querySelector('button')?.focus()
    return () => document.removeEventListener('focusin', stay)
  }, [p?.id])
  if (!p) return null
  const answer = (yes: boolean) => void trustProject(p.id, yes).catch((x) => toast(errText(x)))
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && answer(false)}>
      <div className="dlg" ref={dlg} role="dialog" aria-modal="true" aria-label={t('Do you trust {name}?', { name: p.name })} onKeyDown={(e) => e.key === 'Escape' && answer(false)}>
        <h3>{t('Do you trust {name}?', { name: p.name })}</h3>
        <p>{t('A project can bring code that runs by itself: linters, agent hooks and MCP servers. Trust it if you know who wrote it.')}</p>
        <div className="acts">
          <button className="btn ghost" onClick={() => answer(false)}>{t('Not now')}</button>
          <button className="btn go" onClick={() => answer(true)}>{t('Trust it')}</button>
        </div>
      </div>
    </div>
  )
}

/** Unsent comments per PR (owner/name#n) as they were when Review's count was marked read: it counts only past them. */
const SEEN_KEY = 'tg.reviewSeen'
const useSeenReviews = create<Record<string, number>>(() => {
  try { return JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') } catch { return {} }
})
function markReviewsRead() {
  const seen = Object.fromEntries((get().prs ?? []).filter((p) => p.waiting).map((p) => [`${p.repo}#${p.number}`, p.waiting!]))
  useSeenReviews.setState(seen, true)
  localStorage.setItem(SEEN_KEY, JSON.stringify(seen))
}

/** Side `i`'s rail: icons only in a split, the right side's on the window's right edge (mirrored). */
export function Rail({ i }: { i: number }) {
  const view = useApp((s) => s.sides[i]?.view)
  const split = useApp((s) => s.sides.length > 1)
  const rec = useApp((s) => s.meetLive?.status)
  const liveId = useApp((s) => s.meetLive?.id)
  const name = useMyName()
  const calRail = useCalRail()
  const consoleOn = useConsole()
  const prefsLoaded = usePrefsLoaded()
  const hidden = useHidden()
  const badge = useTaskBadge()
  const fresh = useApp((s) => (badge ? s.tasks?.filter((x) => isFresh(x, s.meetings)).length ?? 0 : 0))
  const loopsWaiting = useApp((s) => s.inbox.filter((x) => !x.read && x.loopId).length)
  const reviewBadge = useReviewBadge()
  const seen = useSeenReviews()
  const unsent = useApp((s) => (reviewBadge ? s.prs?.filter((p) => (p.waiting ?? 0) > (seen[`${p.repo}#${p.number}`] ?? 0)).length ?? 0 : 0)) // reviews written and not sent yet, past what was marked read
  const reviewMenu = (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); menuAt(e.currentTarget, [
    { label: t('Mark all as read'), disabled: !unsent, onClick: markReviewsRead },
    { label: t('Hide this count'), onClick: () => void setPref({ reviewBadge: false }) },
  ]) }
  useEffect(() => { if (prefsLoaded && view === 'console' && !consoleOn) (focusSide(i), set({ view: 'sessions' })) }, [view, consoleOn, prefsLoaded]) // turned off while open
  const tint = (c: string) => ({ ['--c' as any]: `var(${c})` })
  const nv = (v: Exclude<RailIconName, 'theme' | 'meetings' | 'desk'>, label: string, c: string, keys: string, n = 0, why = '', menu?: (e: React.MouseEvent<HTMLElement>) => void) => !hidden.includes(v as RailSection) && (
    <button className="nv" aria-current={view === v} style={tint(c)} onClick={() => (focusSide(i), set({ view: v }))} onContextMenu={menu} title={kbd(`${label} ${keys}`) + (n ? `\n${why}` : '')}>
      <RailIcon name={v} />
      {n > 0 && <span className="nbadge">{n}</span>}
      <small>{label}</small>
    </button>
  )
  return (
    <nav className="rail" aria-label={t('Views')}>
      {/* Desk: chats with no project; a line under it sets it apart from the project views */}
      <button className="nv" aria-current={view === 'quick'} style={tint('--brand')} onClick={() => (focusSide(i), void openQuick())} title={kbd(`Desk ⌘0`) + '\n' + t('Chat with your agents outside any project')}>
        <RailIcon name="desk" />
        <small>Desk</small>
      </button>
      <hr className="rsep h" />
      {nv('sessions', t('Sessions'), '--claude', '⌘1')}
      {nv('code', t('Code'), '--codex', '⌘2')}
      {nv('review', t('Review'), '--ok', '⌘3', unsent, t('Reviews not sent to GitHub yet: {n}', { n: unsent }), reviewBadge ? reviewMenu : undefined)}
      {nv('artifacts', t('Artifacts'), '--brand', '⌘5')}
      {nv('skills', t('Skills and teams'), '--gemini', '⌘4')}
      {nv('workflows', t('Loops'), '--shell', '⌘6', loopsWaiting, t('Loops waiting on you: {n}', { n: loopsWaiting }))}
      {consoleOn && nv('console', t('Console'), '--dev', '⌘8')}
      <hr className="rsep" />
      {(!hidden.includes('meetings') || rec) && <button className="nv" aria-current={view === 'meetings'} style={tint('--db')} onClick={() => (focusSide(i), liveId ? openMeeting(liveId) : set({ view: 'meetings' }))} title={kbd(rec ? t('Meetings · {status} ⌘7', { status: REC[rec] }) : t('Meetings ⌘7'))}>
        <RailIcon name="meetings" />
        {rec && <span className={rec === 'recording' ? 'led rec' : 'led busy rec'} style={{ ['--sc' as any]: 'var(--rec)' }} />}
        <small>{rec === 'recording' ? t('Recording') : rec === 'paused' ? t('Paused') : t('Meetings')}</small>
      </button>}
      {!hidden.includes('tasks') && <button className="nv" aria-current={view === 'tasks'} style={tint('--warm')} onClick={() => (focusSide(i), set({ view: 'tasks' }))} title={kbd(t('Tasks ⌘9'))}>
        <RailIcon name="tasks" />
        {fresh > 0 && <span className="nbadge">{fresh}</span>}
        <small>{t('Tasks')}</small>
      </button>}
      {calRail && !split && !hidden.includes('meetings') && <NextMeeting />}
      <button className="nv you" aria-current={view === 'you'} title={t('You · what those guys knows about you')} onClick={() => (focusSide(i), set({ view: 'you', youPage: 'home' }))}>
        <span className="avatar"><Face name={name} /></span>
        <small>{t('You')}</small>
      </button>
    </nav>
  )
}

const REC: Record<MeetingState['status'], string> = { starting: t('starting'), installing: t('installing'), recording: t('recording now'), paused: t('paused'), stopping: t('stopping'), stopped: t('stopped'), error: t('error') }

export function toggleDark() {
  const next = isDark() ? 'light' : 'dark'
  applyTheme(next, true)
  setPref({ theme: next })
}

const PALETTES: Record<LightTheme | DarkTheme, string> = {
  porcelain: t('Porcelain'), paper: t('Paper'), snow: t('Snow'), pearl: t('Pearl'), cloud: t('Cloud'),
  fog: t('Fog'), silver: t('Silver'), newsprint: t('Newsprint'), ash: t('Ash'), contrast: t('High contrast'),
  indigo: t('Indigo'), graphite: t('Graphite'), nord: 'Nord', forest: t('Forest'), mocha: 'Mocha',
  onyx: t('Onyx'), slate: t('Slate'), charcoal: t('Charcoal'), dusk: t('Dusk'), espresso: t('Espresso'),
  chalk: t('Chalk'), smoke: t('Smoke'), pewter: t('Pewter'), mist: t('Mist'), cement: t('Cement'),
  dracula: 'Dracula', tokyo: 'Tokyo Night', gruvbox: 'Gruvbox', rosepine: 'Rosé Pine', midnight: t('Midnight'),
  neyhub: 'NeyHub',
}

/** Palettes for whichever mode is showing (dark ones at night), then the mode itself. Current state is read off <html>. */
export function themeMenu(mode = document.documentElement.dataset.theme ?? 'system'): MenuItem[] {
  const root = document.documentElement.dataset
  // a mode just picked may still be animating in, so it's worked out here rather than read off <html>
  const dark = mode === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : mode === 'dark'
  const list: Record<string, Surfaces> = dark ? DARK_THEMES : LIGHT_THEMES
  const cur = (dark ? root.dark : root.light) ?? Object.keys(list)[0]
  const bold = (on: boolean, s: string) => (on ? <b>{s}</b> : s)
  return [
    { heading: dark ? t('Dark themes') : t('Light themes') },
    ...Object.entries(list).map(([n, p]) => ({
      icon: <span className="sw" style={{ background: `linear-gradient(135deg, ${p.bg} 50%, ${p.raised} 50%)` }} />,
      label: bold(n === cur, PALETTES[n as LightTheme | DarkTheme]),
      on: n === cur,
      onFocus: () => pickPalette(dark ? 'dark' : 'light', n),
      onClick: () => pickPalette(dark ? 'dark' : 'light', n),
    })),
    { sep: true },
    ...(['light', 'dark', 'system'] as const).map((m) => ({
      label: bold(m === mode, m === 'system' ? t('Match {os}', { os: OS.name }) : m === 'light' ? t('Light') : t('Dark')),
      kbd: m === (dark ? 'light' : 'dark') ? '⌥⌘T' : undefined,
      onClick: () => (applyTheme(m, true), setPref({ theme: m }), themeMenu(m)),
    })),
  ]
}

export function addPaneMenu(pid: string, nextTo?: number): MenuItem[] {
  // The Console has no project to chat in: terminals only
  if (pid === CONSOLE) return [{ icon: SHELL_ICON, label: t('Shell'), kbd: '⌘T', onClick: () => addPane(pid, 'shell', { nextTo }) }]
  return [
    { icon: CHAT_ICON, label: t('Chat'), onClick: () => addPane(pid, 'chat', { nextTo }) },
    { icon: SHELL_ICON, label: t('Shell'), kbd: '⌘T', onClick: () => addPane(pid, 'shell', { nextTo }) },
    { icon: TEAM_ICON, label: t('Orchestrate…'), onClick: () => teamMenu(pid, { nextTo }) },
  ]
}

/** Open the repo's .env in Code; with several (.env, .env.local…) pick one. The editor loads lazily, hence the dynamic import. */
async function openEnv(pid: string, anchor?: Element | null) {
  const envs = (await call('fs:list', pid)).filter((f) => !f.dir && /^\.env/.test(f.name))
  if (!envs.length) return toast(t('No .env file at the root of this repo.'))
  const open = (path: string) => {
    set({ view: 'code' })
    import('../code/codeStore').then((m) => m.openFile(pid, path))
  }
  if (envs.length === 1) return open(envs[0].path)
  const items: MenuItem[] = [{ heading: t('Open in Code') }, ...envs.map((f) => ({ icon: '⚙', label: f.name, onClick: () => open(f.path) }))]
  if (anchor) menuAt(anchor, items)
  else openMenu(innerWidth / 2 - 100, innerHeight / 3, items)
}

export function askDone(pid: string) {
  const w = useApp.getState().ws[pid]
  const s = curSession(w)
  if (!s) return
  const shells = s.panes.map((sid) => w.panes[sid]).filter((p) => p?.kind === 'shell')
  const servers = shells.filter((p) => p.cmd)
  const idle = shells.length - servers.length
  const names = servers.map((p) => p.name).join(', ')
  const parts = [
    servers.length ? (servers.length > 1 ? t('kills {n} servers ({names})', { n: servers.length, names }) : t('kills 1 server ({names})', { names })) : '',
    idle ? (idle > 1 ? t('closes {n} shells', { n: idle }) : t('closes 1 shell')) : '',
  ].filter(Boolean)
  const { chats } = useApp.getState()
  const talked = s.panes.some((sid) => chats[w.panes[sid]?.chatId ?? '']?.entries.some((e) => e.t === 'user')) // else finishSession removes it
  // nothing running (no shell, no chat at work): nothing to lose, so it just finishes
  if (!shells.length && !s.panes.some((sid) => chats[w.panes[sid]?.chatId ?? '']?.busy)) return void finishSession(pid)
  confirmDlg({
    title: t('Finish “{name}”?', { name: shown(s.name) }),
    body: `${parts.length ? `${t('This {what}.', { what: parts.join(` ${t('and')} `) })} ` : ''}${talked ? t('It stays in the sidebar marked done; pick it back up anytime.') : t('Nothing was said in it, so it’s removed.')}`,
    yes: t('Yes, finish'),
    onYes: () => finishSession(pid),
  })
}

// what the list says when nothing's in it; the groups it sorts sessions into, top first, done last
const GROUPS = [['needs', t('Needs you'), '--warn'], ['working', t('Working'), '--claude'], ['unread', t('Unread'), '--brand']] as const
/** A search reads as a description (asked by meaning) from three words on; Enter asks for any. */
const described = (q: string) => q.trim().split(/\s+/).length >= 3

// per chat, so a streaming chat doesn't rescan every other one's entries
const sums = new WeakMap<LogEntry[], { needs: boolean; ts?: number; n: number; last?: LogEntry }>()
const sum = (c: ChatState) => {
  let m = sums.get(c.entries)
  if (!m) {
    const answered = new Set(c.entries.flatMap((e) => (e.t === 'permission_done' || e.t === 'question_done' || e.t === 'plan_done' ? [e.reqId] : [])))
    m = {
      needs: c.entries.some((e) => (e.t === 'permission' || e.t === 'question' || e.t === 'plan') && !answered.has(e.reqId)),
      ts: c.entries.at(-1)?.ts,
      n: c.entries.length,
      last: c.entries.findLast((e) => e.t === 'user' || e.t === 'text'),
    }
    sums.set(c.entries, m)
  }
  return m
}

/** Favorites a session or takes it back: its stars fill or drain, and the rows glide to where they now go.
 *  Not a view transition: that one is the theme's wipe, and it would freeze a streaming chat. */
function starSession(pid: string, id: string) {
  const lists = [...document.querySelectorAll('.sscroll')] // one per side
  const tops = () => lists.map((l) => new Map(Array.from(l.querySelectorAll<HTMLElement>('[data-session-id]'), (el) => [el.dataset.sessionId!, { el, top: el.getBoundingClientRect().top }])))
  const before = tops()
  flushSync(() => toggleFavorite(pid, id))
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
  tops().forEach((rows, i) => rows.forEach(({ el, top }, sid) => {
    const dy = (before[i].get(sid)?.top ?? top) - top
    const zIndex = sid === id ? 1 : 0
    if (dy) el.animate([{ transform: `translateY(${dy}px)`, zIndex }, { transform: 'none', zIndex }], { duration: 340, easing: 'cubic-bezier(.3, .8, .2, 1)' })
  }))
  document.querySelectorAll(`[data-star="${CSS.escape(id)}"]`).forEach((b) => {
    const g = b.querySelector('.g')!
    if (b.getAttribute('aria-pressed') === 'true') g.animate([{ transform: 'scale(.55)', fillOpacity: 0 }, { transform: 'scale(1.28)', fillOpacity: 1, offset: 0.6 }, { transform: 'none', fillOpacity: 1 }], { duration: 380, easing: 'ease-out' })
    else {
      g.animate([{ fillOpacity: 1 }, { fillOpacity: 0 }], { duration: 300, easing: 'ease-out' })
      b.animate([{ color: 'var(--uc)', opacity: 1 }, {}], { duration: 300, easing: 'ease-out' })
    }
  })
}

function Star({ s, onClick }: { s: { id: string; name: string; favorite?: boolean }; onClick: (e: MouseEvent) => void }) {
  const label = s.favorite ? t('Remove “{name}” from Favorites', { name: shown(s.name) }) : t('Add “{name}” to Favorites', { name: shown(s.name) })
  return <button className="favorite" data-star={s.id} title={label} aria-label={label} aria-pressed={!!s.favorite} onClick={onClick}><Stroke d="M12 2l3.1 6.5 7.1 1-5.1 5 1.2 7.1-6.3-3.4-6.3 3.4 1.2-7.1-5.1-5 7.1-1Z" /></button>
}

export function SessionList({ pid }: { pid: string }) {
  const side = useContext(SideCtx)
  const w = useApp((s) => s.ws[pid])
  const here = useApp((s) => sideSid(s, side))
  // the one the other side shows, on this project's sessions too: a session shows once
  const there = useApp((s) => {
    const j = s.sides.findIndex((x, k) => k !== side && x.view === 'sessions' && x.pid === pid)
    return j >= 0 ? sideSid(s, j) : undefined
  })
  // only this project's chats: a chat streaming elsewhere doesn't rebuild these rows (isDraft reads the same ones)
  const chats = useApp(useShallow((s) => Object.fromEntries(Object.values(s.ws[pid]?.panes ?? {}).flatMap((p) => (p?.chatId ? [[p.chatId, s.chats[p.chatId]]] : [])))))
  const [q, setQ] = useState('')
  // by meaning: the query asked, and what came back (null while it's out)
  const [meant, setMeant] = useState<{ q: string; hits: { id: string; why: string }[] | null } | null>(null)
  const [doneShut, setDoneShut] = useState(() => {
    try {
      return localStorage.getItem('tg.doneShut') === '1'
    } catch {
      return false
    }
  })
  // a new session stays out of the list until its first message
  const rows = w.sessions.filter((x) => !isDraft(w, x)).map((x) => {
    const cs = x.panes.map((sid) => chats[w.panes[sid]?.chatId ?? ''])
      .filter(Boolean)
    const ss = cs.map(sum)
    const last = ss.map((m) => m.last).filter((e) => !!e).sort((a, b) => b.ts - a.ts)[0] // the newest across its chats: after /clear the first is empty
    const busy = cs.find((c) => c.busy)
    return {
      x,
      ask: cs.find((c) => c.meta.ask)?.meta.ask, // a PR's Ask chat
      tree: cs.find((c) => c.meta.worktree)?.meta.worktree?.branch, // a chat in a worktree of its own
      at: cs.find((c) => c.meta.scheduled)?.meta.scheduled?.at, // a prompt set to send later
      shells: x.panes.filter((sid) => w.panes[sid]?.kind === 'shell').length,
      preview: last && 'text' in last ? last.text.replace(/\s+/g, ' ').trim() : '',
      needs: ss.some((m, i) => m.needs && cs[i].busy), // a prompt left by a quit or crash can't be answered
      working: !!busy,
      run: busy ? acctColor(busy.meta.model.accountId) : '--claude', // Claude orange, Codex blue
      unread: x.id !== here && x.id !== there && (ss.findLast((m) => m.n)?.ts ?? 0) > (x.seen ?? 0),
    }
  })
  const needle = q.trim().toLowerCase()
  const ask = (query: string) => {
    if (!query.trim() || meant?.q === query.trim()) return
    const sessions = rows.map((r) => ({ id: r.x.id, name: shown(r.x.name), chats: r.x.panes.flatMap((sid) => w.panes[sid]?.chatId ?? []) }))
    setMeant({ q: query.trim(), hits: null })
    call('chats:find', query.trim(), sessions).catch(() => []).then((hits) => setMeant((m) => (m?.q === query.trim() ? { ...m, hits } : m)))
  }
  // a description is asked once typing pauses
  useEffect(() => {
    if (!described(q)) return
    const timer = setTimeout(() => ask(q), 700)
    return () => clearTimeout(timer)
  }, [q])
  const scroll = useRef<HTMLDivElement>(null)
  const menu = (id: string, name: string, x: number, y: number) => {
    // Use the actual search/group order, excluding folded sessions.
    const visible = Array.from(scroll.current!.querySelectorAll<HTMLElement>('[data-session-id]'), (el) => el.dataset.sessionId!)
    openMenu(x, y, [
      { icon: FORK_ICON, label: t('Duplicate session'), onClick: () => void duplicateSession(pid, id) },
      { sep: true },
      { icon: <Stroke d={TRASH} />, label: t('Delete permanently'), danger: true,
        onClick: () => confirmDelete(shown(name), t('This will permanently delete the session and its local history. This action can’t be undone.'), () => deleteSession(pid, id, visible)) },
    ])
  }
  const setFold = (shut: boolean) => {
    setDoneShut(shut)
    try {
      localStorage.setItem('tg.doneShut', shut ? '1' : '0')
    } catch {}
  }
  const row = (r: (typeof rows)[number], why?: string) => {
    const { id, name, favorite, done } = r.x
    return (
      <div key={id} className={`sess session-row${done ? ' done' : ''}${r.unread ? ' unread' : ''}`} data-session-id={id}
        onContextMenu={(e) => { e.preventDefault(); menu(id, name, e.clientX, e.clientY) }}
        onKeyDown={(e) => {
          if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return
          e.preventDefault()
          const rect = e.currentTarget.getBoundingClientRect()
          menu(id, name, rect.left, rect.bottom)
        }}>
        <button className="session-open" aria-current={id === here} aria-haspopup="menu" onClick={() => switchSession(pid, id)}>
          {r.x.done ? <span className="ck">✓</span> : <span className={`led on${r.working && !r.needs ? ' pulse' : ''}`} style={{ ['--sc' as any]: `var(${r.needs ? '--warn' : r.working ? r.run : '--ok'})` }} />}
          <span className="nm">{shown(r.x.name)}{(r.preview || r.tree) && <em>{r.tree && <span className="wtb" title={t('Works on {branch} in a worktree of its own', { branch: r.tree })}>{r.tree}</span>}{r.tree && r.preview && ' · '}{r.needs ? t('Waiting for your permission') : r.preview}</em>}{why && <span className="why">{why}</span>}</span>
          {r.needs ? <span className="chip" style={{ ['--cc' as any]: 'var(--warn)' }}>{t('Needs you')}</span> : r.working ? <span className="chip" style={{ ['--cc' as any]: `var(${r.run})` }}>{t('Working')}</span>
            : r.at ? <span className="chip" title={t('Sends {when}', { when: whenText(r.at) })} style={{ ['--cc' as any]: 'var(--muted)' }}><Stroke d={CLOCK} />{whenText(r.at)}</span>
            : r.ask && <span className="chip" title={`${r.ask.repo} #${r.ask.number}`} style={{ ['--cc' as any]: r.x.done ? 'var(--faint)' : 'var(--ok)' }}>#{r.ask.number}</span>}
          {r.shells > 0 && <small title={r.shells > 1 ? t('{n} shells running', { n: r.shells }) : t('1 shell running')}>❯ {r.shells}</small>}
          {r.x.id === there && <span className="there" title={side === 0 ? t('Open on the right side') : t('Open on the left side')}><Stroke d={side === 0 ? SIDE_R : SIDE_L} /></span>}
        </button>
        {done && <button className="x" aria-label={t('Close session')} title={t('Close')} onClick={() => void closeSession(pid, id)}>×</button>}
        <Star s={r.x} onClick={(e) => {
          if (done && favorite && doneShut) setFold(false)
          starSession(pid, id)
          // the row is a new one in its new group: the keyboard stays on its star (a mouse's focus would keep the star lit)
          if (!e.detail) scroll.current?.querySelector<HTMLButtonElement>(`[data-star="${CSS.escape(id)}"]`)?.focus()
        }} />
      </div>
    )
  }
  const exact = rows.filter((r) => !needle || `${shown(r.x.name)} ${r.preview}`.toLowerCase().includes(needle))
  const asked = needle && meant?.q.toLowerCase() === needle ? meant : null
  const semantic = new Map((asked?.hits ?? []).map((h) => [h.id, h.why]))
  const byMeaning = [...semantic].flatMap(([id, why]) => {
    const r = rows.find((r) => r.x.id === id)
    return r && !r.x.favorite && !exact.includes(r) ? [{ r, why }] : []
  })
  // needs you, working, unread on top under their own headers, then the rest, then done (folds)
  const kind = (r: (typeof rows)[number]) => (r.x.done ? 'done' : r.needs ? 'needs' : r.working ? 'working' : r.unread ? 'unread' : 'rest')
  const favorites = rows.filter((r) => r.x.favorite && (exact.includes(r) || semantic.has(r.x.id)))
  const open = exact.filter((r) => !r.x.favorite && !r.x.done)
  const rest = open.filter((r) => kind(r) === 'rest')
  const done = exact.filter((r) => !r.x.favorite && r.x.done)
  return (
    <nav className="slist" aria-label={t('Sessions')}>
      <div className="shead">
        <b>{t('Sessions')}</b>
        <NewButton title={kbd(t('New session ⌘N'))} onClick={() => newSession(pid)} />
      </div>
      <input className="sfind" type="search" {...noAutocorrect} autoCapitalize="off" placeholder={t('Search, or describe it…')} value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') ask(q); if (e.key === 'Escape') setQ('') }} />
      {asked && !asked.hits && <div className="meaning"><span className="spin" />{t('Reading {n} sessions…', { n: rows.length })}</div>}
      <div className="sscroll" ref={scroll}>
        {favorites.length > 0 && <div className="sgroup favorites">
          <div className="sh">{t('Favorites')} <small>{favorites.length}</small></div>
          {favorites.map((r) => row(r, exact.includes(r) ? undefined : semantic.get(r.x.id)))}
        </div>}
        {GROUPS.map(([k, label, color]) => {
          const g = open.filter((r) => kind(r) === k)
          return g.length > 0 && <div key={k} className="sgroup" style={{ ['--cc' as any]: `var(${color})` }}><div className="sh">{label} <small>{g.length}</small></div>{g.map((r) => row(r))}</div>
        })}
        {rest.length > 0 && (favorites.length > 0 || rest.length < open.length) && <div className="sh">{t('Earlier')}</div>}
        {rest.map((r) => row(r))}
        {byMeaning.length > 0 && <div className="sh">{t('By meaning')}</div>}
        {byMeaning.map(({ r, why }) => row(r, why))}
        {done.length > 0 && (
          <button className={`sh fold${doneShut && !needle ? ' shut' : ''}`} onClick={() => setFold(!doneShut)} aria-expanded={!doneShut || !!needle}>
            <Stroke d="M6 9l6 6 6-6" />{t('Done::header')} <small>{done.length}</small>
          </button>
        )}
        {(!doneShut || needle) && done.map((r) => row(r))}
        {!exact.length && !favorites.length && !byMeaning.length && (!asked || asked.hits) && <p className="sempty">{needle ? asked ? t('No session matches.') : t('No session matches. Enter searches by meaning.') : t('No sessions yet.')}</p>}
      </div>
    </nav>
  )
}

/** Desk's list: chats outside any project (the quick bar's too), in a collection or archived; pinned first, then the latest. */
export function QuickList() {
  const ids = useApp((s) => s.quick)
  const chats = useApp((s) => s.chats)
  const sel = useApp((s) => s.quickSel)
  const arts = useApp((s) => s.deskArts)
  const cols = useApp((s) => s.deskCols)
  const folder = useApp((s) => s.deskFolder)
  const [q, setQ] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [archShut, setArchShut] = useState(() => localStorage.getItem('tg.archShut') === '1')
  const needle = q.trim().toLowerCase()
  const hit = (c: ChatState) => !needle || [c.meta.title, ...c.entries.map((e) => ('text' in e && typeof e.text === 'string' ? e.text : ''))].some((s) => s.toLowerCase().includes(needle))
  const rows = ids.flatMap((id) => {
    const c = chats[id]
    // a new one shows while it's open; a folder's archived ones show below it
    if (!c || (!c.entries.some((e) => e.t === 'user') && id !== sel) || !inList(c.meta, folder) || !hit(c)) return []
    const last = c.entries.findLast((e) => e.t === 'user' || e.t === 'text')
    return [{ c, needs: sum(c).needs, working: c.busy, at: c.entries.at(-1)?.ts ?? 0, preview: last && 'text' in last ? last.text.replace(/\s+/g, ' ').trim() : '' }]
  }).sort((a, b) => Number(!!b.c.meta.desk?.pinned) - Number(!!a.c.meta.desk?.pinned) || b.at - a.at)
  const old = folder === 'archived' ? [] : rows.filter((r) => deskArchived(r.c.meta))
  const live = rows.filter((r) => !old.includes(r))
  const folderName = (f: string) => f === 'all' ? t('All chats') : f === 'unfiled' ? t('Unfiled') : f === 'archived' ? t('Archived') : cols.find((c) => c.id === f)?.name ?? t('All chats')
  const named = (el: Element, title: string, value: string, done: (name: string) => void) => popAt(el, <NamePop title={title} value={value} onDone={done} />)
  const newCol = (el: Element) => named(el, t('New collection'), '', (name) => {
    const id = crypto.randomUUID()
    void saveCollections([...cols, { id, name }]).then(() => set({ deskFolder: id }))
  })
  const folders = (el: Element) => menuAt(el, [
    ...(['all', 'unfiled'] as const).map((f) => ({ label: folderName(f), on: folder === f, icon: <Stroke d={folder === f ? CHECK : ''} />, onClick: () => set({ deskFolder: f }) })),
    ...(cols.length ? [{ heading: t('Collections') }] : []),
    ...cols.map((c) => ({ label: c.name, on: folder === c.id, icon: <Stroke d={folder === c.id ? CHECK : ''} />, onClick: () => set({ deskFolder: c.id }) })),
    { sep: true },
    { label: folderName('archived'), on: folder === 'archived', icon: <Stroke d={folder === 'archived' ? CHECK : ''} />, onClick: () => set({ deskFolder: 'archived' }) },
    { sep: true },
    { label: t('New collection…'), onClick: () => newCol(el) },
    ...(cols.some((c) => c.id === folder) ? [
      { label: t('Rename collection…'), onClick: () => named(el, t('Rename collection'), folderName(folder), (name) => void saveCollections(cols.map((c) => c.id === folder ? { ...c, name } : c))) },
      { label: t('Delete collection'), danger: true, onClick: () => confirmDlg({ title: t('Delete “{name}”?', { name: folderName(folder) }), body: t('Its chats move to Unfiled. No chat or file is deleted.'), yes: t('Delete'), onYes: () => void saveCollections(cols.filter((c) => c.id !== folder)) }) },
    ] : []),
  ])
  const actions = (c: ChatState): MenuItem[] => {
    const id = c.meta.id
    const archived = deskArchived(c.meta)
    return [
      { label: c.meta.desk?.pinned ? t('Unpin') : t('Pin'), onClick: () => void organizeDesk(id, { pinned: !c.meta.desk?.pinned }) },
      { label: t('Rename'), onClick: () => setRenaming(id) },
      { label: t('Move to collection'), onClick: (): MenuItem[] => [
        { label: t('Unfiled'), on: !c.meta.desk?.collection, icon: <Stroke d={!c.meta.desk?.collection ? CHECK : ''} />, onClick: () => void organizeDesk(id, { collection: '' }) },
        ...cols.map((x) => ({ label: x.name, on: c.meta.desk?.collection === x.id, icon: <Stroke d={c.meta.desk?.collection === x.id ? CHECK : ''} />, onClick: () => void organizeDesk(id, { collection: x.id }) })),
      ] },
      { sep: true },
      { label: archived ? t('Restore') : t('Archive'), onClick: () => void organizeDesk(id, { archived: !archived }) },
      ...(archived ? [{ label: t('Delete permanently'), danger: true, onClick: () => confirmDelete(shown(c.meta.title), t('This will permanently delete the chat and its local history. This action can’t be undone.'), () => deleteDeskChat(id)) }] : []),
    ]
  }
  const rename = (id: string, v: string) => {
    setRenaming(null)
    const title = v.trim()
    if (title && title !== chats[id]?.meta.title) void call('chats:title', id, title).catch((x) => toast(errText(x)))
  }
  const row = ({ c, needs, working, preview }: (typeof rows)[number]) => renaming === c.meta.id ? (
    <input key={c.meta.id} className="sfind srename" autoFocus defaultValue={shown(c.meta.title)} aria-label={t('Rename')}
      onBlur={(e) => document.hasFocus() && rename(c.meta.id, e.currentTarget.value)} // switching apps keeps it open onFocus={(e) => e.currentTarget.select()}
      onKeyDown={(e) => { if (e.key === 'Enter') rename(c.meta.id, e.currentTarget.value); if (e.key === 'Escape') setRenaming(null) }} />
  ) : (
    <div key={c.meta.id} role="button" tabIndex={0} className={`sess${deskArchived(c.meta) ? ' done' : ''}`} aria-current={!arts && sel === c.meta.id}
      onClick={() => openQuick(c.meta.id)} onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && openQuick(c.meta.id)}
      onContextMenu={(e) => { e.preventDefault(); openMenu(e.clientX, e.clientY, actions(c)) }}>
      {c.meta.desk?.pinned ? <span className="spin-ic" title={t('Pinned')}><Stroke d={PIN} /></span> : (needs || working) && <span className={`led on${needs ? '' : ' pulse'}`} style={{ ['--sc' as any]: `var(${needs ? '--warn' : acctColor(c.meta.model.accountId)})` }} />}
      <span className="nm">{shown(c.meta.title)}{preview && <em>{needs ? t('Waiting for your permission') : preview}</em>}</span>
      {needs ? <span className="chip" style={{ ['--cc' as any]: 'var(--warn)' }}>{t('Needs you')}</span> : working && <span className="chip" style={{ ['--cc' as any]: `var(${acctColor(c.meta.model.accountId)})` }}>{t('Working')}</span>}
      <button className="x more" aria-label={t('More actions')} title={t('More actions')} onClick={(e) => { e.stopPropagation(); menuAt(e.currentTarget, actions(c)) }}><Stroke d={MORE} /></button>
    </div>
  )
  const panelOpen = !!(sel && chats[sel])
  const deskPanel = useApp((s) => s.deskPanel)
  return (
    <nav className="slist" aria-label="Desk">
      <div className="shead"><b>Desk</b>
        <button className="ib" title={t('Files Desk chats saved, and what you dropped in')} aria-pressed={arts || (panelOpen && deskPanel === 'files')} onClick={() => panelOpen && !arts ? set({ deskPanel: deskPanel === 'files' ? null : 'files' }) : set({ deskArts: !arts })}>{t('Artifacts')}</button>
        <button className="ib" title={t('New chat')} onClick={() => set({ quickSel: null, deskArts: false })}><Stroke d="M12 5v14M5 12h14" />{t('New')}</button>
      </div>
      <button className="sfolder" aria-haspopup="menu" title={t('Collections and archive')} onClick={(e) => folders(e.currentTarget)}>{folderName(folder)}<Stroke d="M6 9l6 6 6-6" /></button>
      {ids.length > 0 && <input className="sfind" type="search" placeholder={t('Search {list}…', { list: folderName(folder) })} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQ('')} />}
      <div className="sscroll">
        {live.map(row)}
        {old.length > 0 && (
          <button className={`sh fold${archShut && !needle ? ' shut' : ''}`} aria-expanded={!archShut || !!needle}
            onClick={() => (setArchShut(!archShut), localStorage.setItem('tg.archShut', archShut ? '0' : '1'))}>
            <Stroke d="M6 9l6 6 6-6" />{t('Archived')} <small>{old.length}</small>
          </button>
        )}
        {(!archShut || needle) && old.map(row)}
        {!rows.length && <p className="sempty">{needle ? t('No chat matches.') : folder === 'archived' ? t('Archived chats show here.') : folder === 'all' ? t('Chats outside any project show here, the quick bar’s too.') : t('No chats here yet.')}</p>}
      </div>
    </nav>
  )
}
const PIN = 'M9 4h6l-1 6 3 3v2H7v-2l3-3zM12 15v5'
const confirmDelete = (name: string, body: string, onYes: () => Promise<unknown>) =>
  confirmDlg({ title: t('Delete “{name}” permanently?', { name }), body, yes: t('Delete permanently'), cancelFirst: true, onYes })
const TRASH = 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7'
const MORE = 'M5 12h.01M12 12h.01M19 12h.01'

/** A name to type (a collection's): Enter saves, Escape leaves it. */
function NamePop({ title, value, onDone }: { title: string; value: string; onDone: (name: string) => void }) {
  const [v, setV] = useState(value)
  const go = () => v.trim() && (closePop(), onDone(v.trim()))
  return (
    <div className="brpop">
      <div className="brhead"><b>{title}</b><button onClick={closePop} aria-label={t('Close')}>×</button></div>
      <input className="sfind" autoFocus value={v} aria-label={title} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
      <button className="btn go" disabled={!v.trim()} onClick={go}>{t('Save')}</button>
    </div>
  )
}

export function Toolbar({ pid }: { pid: string }) {
  const side = useContext(SideCtx)
  const s = useApp((st) => sideSession(st, side))
  const [needs, working, run] = useApp(useShallow((st) => {
    const cs = (s?.panes ?? []).map((sid) => st.chats[st.ws[pid].panes[sid]?.chatId ?? '']).filter(Boolean)
    const busy = cs.filter((c) => c.busy && !sum(c).needs)
    return [cs.filter((c) => sum(c).needs).length, busy.length, busy[0] ? acctColor(busy[0].meta.model.accountId) : '--claude'] as const
  }))
  const shells = useApp((st) => s?.panes.filter((sid) => st.ws[pid].panes[sid]?.kind === 'shell').length ?? 0)
  const listed = useApp((st) => !!s && !isDraft(st.ws[pid], s)) // a new session joins the list, and can be a favorite, from its first message
  const [editing, setEditing] = useState(false)
  const status = s?.done ? t('Done')
    : [
      needs && (needs === 1 ? t('One pane needs your attention') : t('{n} panes need your attention', { n: needs })),
      working && (working === 1 ? t('working in one pane') : t('working in {n} panes', { n: working })),
    ].filter(Boolean).join(' · ') || t('Waiting')
  return (
    <div className="tbar">
      <div className="stitle">
        <div className="strow"><b title={t('Double-click to rename')} contentEditable={editing} suppressContentEditableWarning
          onDoubleClick={(e) => { if (!s) return; setEditing(true); requestAnimationFrame(() => { const el = e.target as HTMLElement; el.focus(); getSelection()?.selectAllChildren(el) }) }}
          onBlur={(e) => { setEditing(false); const v = e.currentTarget.textContent?.trim(); if (s && v && v !== shown(s.name)) renameSession(pid, s.id, v); else e.currentTarget.textContent = shown(s?.name ?? '') }}
          onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.textContent = shown(s?.name ?? ''); if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.currentTarget.blur() } }}
        >{shown(s?.name ?? '')}</b>{s && listed && <Star s={s} onClick={() => starSession(pid, s.id)} />}</div>
        <small>
          <span className={`led on${working && !needs ? ' pulse' : ''}`} style={{ ['--sc' as any]: `var(${needs ? '--warn' : working ? run : s?.done ? '--faint' : '--ok'})` }} />
          <span className="st">{status}</span>
          {shells > 0 && <> · ❯ {shells} shell{shells > 1 ? 's' : ''}</>}
        </small>
      </div>
      <span className="grow" />
      <button className="ib addp" style={{ ['--c' as any]: 'var(--tunnel)' }} title={t('Add a chat, shell or team')} onClick={(e) => menuAt(e.currentTarget, addPaneMenu(pid))}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M7 10l3 2-3 2M13 15h4" /></svg>{t('New terminal')}
      </button>
      <button className="ib go" style={{ ['--c' as any]: 'var(--ok)' }} title={kbd(t('Finish this session and stop its shells ⌘D'))} onClick={() => askDone(pid)} disabled={!s || s.done}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={CHECK} /></svg>{t('Done::button')}
      </button>
    </div>
  )
}

function Clock() {
  const [t, setT] = useState(() => new Date())
  useEffect(() => {
    const i = setInterval(() => setT(new Date()), 15000)
    return () => clearInterval(i)
  }, [])
  return <span style={{ color: 'var(--faint)' }}>{t.toTimeString().slice(0, 5)}</span>
}

function UsagePop() {
  const accounts = useApp((s) => s.accounts)
  const limits = useApp((s) => s.limits)
  const [updating, setUpdating] = useState(true)
  useEffect(() => void call('limits:refresh').finally(() => setUpdating(false)), [])
  return (
    <div className="menu" style={{ width: 340, padding: 12, gap: 8 }}>
      <b>{t('Usage')}{updating && <span style={{ color: 'var(--faint)', fontWeight: 400, fontSize: 11 }}> {t('updating…')}</span>}</b>
      {accounts.map(({ account: a }) => {
        const rows = Object.values(limits).filter((l) => l.accountId === a.id)
        return (
          <div key={a.id} style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--line)', paddingTop: 8 }}>
            <span><span style={{ color: `var(${acctColor(a.id)})` }}>{acctLogo(a.id)}</span> {acctName(a.id)}</span>
            {rows.length ? rows.map((l) => (
              <span key={l.kind} className="um mono" style={{ ['--c' as any]: `var(${acctColor(a.id)})`, ['--v' as any]: `${Math.round((l.utilization ?? 0) * 100)}%`, fontSize: 11 }}>
                {limitLabel(l.kind)}<em style={{ width: 120 }} /><b>{l.utilization != null ? Math.round(l.utilization * 100) + '%' : l.status}</b>
                {l.resetsAt && <span style={{ color: 'var(--faint)' }}>{t('resets {date}', { date: new Date(l.resetsAt * 1000).toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }) })}</span>}
              </span>
            )) : <span style={{ color: 'var(--faint)', fontSize: 12 }}>{t('Shows up after the first reply.')}</span>}
          </div>
        )
      })}
    </div>
  )
}

/** Switch or create branches; runs git directly in the project folder. `onTree`: a chat's, which can go on in a worktree instead. `code`: Code's, on that worktree ('' the project folder): a worktree picked opens there. */
export function BranchPop({ pid, onTree, code }: { pid: string; onTree?: () => void; code?: string }) {
  const cur = useApp((s) => s.git[pid]?.branch)
  // local branches in play, ones only on the remote still in play, and local ones whose work is done (Clean up deletes them)
  const [groups, setGroups] = useState<{ local: string[]; remote: string[]; done: string[] } | null>(null)
  const [q, setQ] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [fetching, setFetching] = useState(true)
  const [loading, setLoading] = useState(true)
  const [full, setFull] = useState(false) // the remote and done lists are in, not just the local one
  const [pulling, setPulling] = useState('')
  const [error, setError] = useState('')
  // opens on Worktrees when a chat of the project works in one
  const [tab, setTab] = useState<'branch' | 'tree'>(() => (code || Object.values(get().chats).some((c) => c.meta.projectId === pid && c.meta.worktree && !c.meta.done) ? 'tree' : 'branch'))
  const { trees, load: loadTrees } = useTrees(pid)
  const load = () => call('git:branchGroups', pid)
  useEffect(() => {
    let live = true
    setGroups(null)
    setFull(false)
    setLoading(true)
    setFetching(true)
    setError('')
    // the local ones at once (sorting the rest asks GitHub and git about every branch, slow in a big repo)
    call('git:branchGroups', pid, true).then((g) => live && setGroups((x) => x ?? g), () => {})
    load().then((g) => live && (setGroups(g), setFull(true)), (e) => live && setError(errText(e)))
      .finally(() => live && setLoading(false))
    // as of the last fetch next; again after a fresh one
    call('git:fetch', pid)
      .then(load)
      .then((g) => live && (setGroups(g), setError('')))
      .catch((e) => live && toast(errText(e)))
      .finally(() => live && setFetching(false))
    return () => void (live = false)
  }, [pid])
  const run = async (p: Promise<string | null>, ok: string) => {
    setBusy(true)
    const err = await p
    setBusy(false)
    await refreshGit()
    if (err) return toast(err.split('\n')[0])
    toast(ok)
    closePop()
  }
  const needle = q.trim().toLowerCase()
  const find = (l?: string[]) => (l ?? []).filter((b) => b.toLowerCase().includes(needle))
  const local = find(groups?.local)
  const remote = find(groups?.remote)
  const done = find(groups?.done)
  const first = local[0] ?? remote[0] ?? done[0]
  const clean = () => {
    setBusy(true)
    call('git:cleanBranches', pid)
      .then((gone) => {
        toast(gone.length ? t('Deleted {n} done branches: {names}', { n: gone.length, names: gone.join(', ') }) : t('No local branch is merged, closed or gone on the remote.'))
        return load().then(setGroups)
      })
      .catch((e) => toast(errText(e)))
      .finally(() => setBusy(false))
  }
  // up to date without switching: the popup stays open, the lists reload
  const pull = async (b: string) => {
    setPulling(b)
    const err = await call('git:pullBranch', pid, b).catch(errText)
    if (!err) await load().then(setGroups, () => {})
    setPulling('')
    if (b === cur) void refreshGit()
    toast(err ? err.split('\n')[0] : t('Pulled {branch}.', { branch: b }))
  }
  const row = (b: string) => (
    <div key={b} className={`brrow${b === cur ? ' on' : ''}`}>
      <button disabled={busy} onClick={() => b !== cur && run(call('git:switch', pid, b, false), t('Switched to {branch}.', { branch: b }))}>
        <span>⎇</span> <b>{b}</b>{b === cur && <i>✓</i>}
      </button>
      <button className="brpull" disabled={busy || !!pulling} aria-busy={pulling === b} onClick={() => pull(b)}
        title={groups?.remote.includes(b) ? t('Bring this branch here without switching to it') : t('Pull this branch without switching to it')} aria-label={t('Pull {branch}', { branch: b })}>
        {pulling === b ? <span className="sgspin" aria-hidden="true" /> : <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" /></svg>}
      </button>
    </div>
  )
  const newTree = () => {
    const name = q.trim()
    if (!name || busy) return
    setBusy(true)
    closePop()
    chatInTree(pid, name, true).then(() => toast(t('A new chat works on {branch} in a worktree of its own.', { branch: name })), (e) => toast(errText(e).split('\n')[0])).finally(() => setBusy(false))
  }
  const create = () => q.trim() && run(call('git:switch', pid, q.trim(), true), t('Created and switched to {branch}.', { branch: q.trim() }))
  return (
    <div className="brpop">
      <div className="brhead"><b>{t('Switch branch')}</b><button onClick={closePop} aria-label={t('Close')}>×</button></div>
      <TreeTabs tab={tab} setTab={(x) => (setTab(x), setQ(''), setCreating(false))} trees={trees?.length} />
      {tab === 'tree' ? <>
        <input className="sfind" autoFocus value={q} placeholder={creating ? t('New branch name…') : t('Find a worktree…')} aria-label={creating ? t('New branch name') : t('Find a worktree')}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && creating && newTree()} />
        {!creating && <WorktreeList pid={pid} code={code} q={q} trees={trees} load={loadTrees} />}
        <hr />
        {creating
          ? <button className="brnew" disabled={busy || !q.trim()} onClick={newTree}>{q.trim() ? t('+ A new chat on “{name}” in a worktree', { name: q.trim() }) : t('+ Name the new branch')}</button>
          : <div className="brfoot">
              <button className="brnew" onClick={() => setCreating(true)} title={t('A new chat on a new branch from the base, in a folder of its own')}>{t('+ New worktree…')}</button>
              {onTree && <button className="brnew" onClick={onTree} title={t('A fork of this chat works on a branch in its own folder; this one stays here.')}>{t('Continue in a worktree…')}</button>}
            </div>}
      </> : <>
      <small>{t('Applies to every conversation in this project.')}</small>
      <input className="sfind" autoFocus value={q} placeholder={creating ? t('New branch name…') : t('Find a branch…')} aria-label={creating ? t('New branch name') : t('Find a branch')}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return
          if (creating) create()
          else if (first && first !== cur) run(call('git:switch', pid, first, false), t('Switched to {branch}.', { branch: first }))
        }} />
      {!creating && (
        <div className="brlist" aria-busy={loading}>
          {loading && !groups && <p className="sempty brloading" role="status"><span className="sgspin" aria-hidden="true" />{t('Loading…')}</p>}
          {!groups && !loading && error && <p className="sempty" role="alert">{error}</p>}
          {local.map(row)}
          {(remote.length > 0 || (groups && fetching)) && (
            <div className="brsec">
              <span>{t('Only on the remote')}</span>
              {fetching && <span className="brloading" role="status"><span className="sgspin" aria-hidden="true" />{full ? t('Fetching…') : t('Loading…')}</span>}
            </div>
          )}
          {remote.map(row)}
          {done.length > 0 && (
            <div className="brsec">
              <span>{t('Merged or gone on the remote')}</span>
              <button className="brnew" disabled={busy || fetching} onClick={clean} title={t('Delete these local branches. Keeps any with commits found nowhere else.')}>{t('Clean up')}</button>
            </div>
          )}
          {done.map(row)}
          {groups && !fetching && !local.length && !remote.length && !done.length && <p className="sempty">{t('No branch matches.')}</p>}
        </div>
      )}
      <hr />
      {creating
        ? <button className="brnew" disabled={busy || !q.trim()} onClick={create}>{q.trim() ? t('+ Create “{name}” from {from}', { name: q.trim(), from: cur ?? '' }) : t('+ Create branch from {from}', { from: cur ?? '' })}</button>
        : <div className="brfoot">
            <button className="brnew" onClick={() => setCreating(true)}>{t('+ New branch…')}</button>
            {onTree && <button className="brnew" onClick={onTree} title={t('A fork of this chat works on a branch in its own folder; this one stays here.')}>{t('Continue in a worktree…')}</button>}
          </div>}
      </>}
    </div>
  )
}

/** The project's workflows, one click each (the first few; the rest in a menu). A run in this folder shows as a spinner. */
const BarIcon = ({ d }: { d: string }) => <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const GLOBE = 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18'
const KEY = 'M8 19a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM10.8 12.2L19 4M16 7l2 2M14 9l2 2'
const PLAY = 'M7 5l12 7-12 7z'
const GITHUB = 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4M9 18c-4.51 2-5-2-7-2'
const SHIELD = 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z'
const RECAP = 'M12 8v4l3 2M3.05 11a9 9 0 1 1 .5 4M3 4v7h7'

/** The project's workflows as one chip: Run the first (or the one last run), ▾ for the rest and a new one. A spinner while one runs, a red dot when its last run failed (it opens the run). */
function WorkflowChip({ pid }: { pid: string }) {
  const path = useApp((s) => s.projects.find((p) => p.id === pid)?.path)
  const wfs = useApp(useShallow((s) => s.workflows.filter((w) => !w.error && !!path && w.projects.includes(path))))
  const last = (w: Workflow) => w.runs?.find((r) => r.cwd === path)
  const busy = (w: Workflow) => ['running', 'needs'].includes(last(w)?.status ?? '')
  const all = (el: HTMLElement) => menuAt(el, [
    { heading: t('Workflows: an agent runs them here, on its own') },
    ...wfs.map((w) => ({ icon: <BarIcon d={PLAY} />, label: busy(w) ? `${w.name} · ${t('running')}` : w.name, disabled: busy(w), onClick: () => runWorkflow(w.id, path!) })),
    ...(wfs.length ? [{ sep: true }] : []),
    { label: t('New workflow…'), onClick: () => set({ view: 'workflows' }) },
  ], true)
  if (!path) return null
  const w = wfs.find(busy) ?? wfs[0]
  if (!w) return <button className="bchip" title={t('A prompt an agent runs here in one click or on a schedule')} onClick={() => set({ view: 'workflows' })}><BarIcon d={PLAY} />{t('New workflow…')}</button>
  const failed = last(w)?.status === 'error'
  return (
    <span className="bwf">
      <button disabled={busy(w)} title={t('{name}: a workflow of this project. An agent runs its prompt here, on its own.', { name: w.name })} onClick={() => runWorkflow(w.id, path)}>
        {busy(w) ? <span className="led busy" style={{ ['--sc' as any]: 'var(--tunnel)' }} /> : <BarIcon d={PLAY} />}
        <span className="nm">{t('Run: {name}', { name: w.name })}</span>
        {failed && !busy(w) && <span className="led on" role="button" title={t('The last run failed: open it')} style={{ ['--sc' as any]: 'var(--err)' }} onClick={(e) => { e.stopPropagation(); openWorkflow(w.id, last(w)!.chatId) }} />}
      </button>
      <button title={t('All workflows')} aria-label={t('All workflows')} onClick={(e) => all(e.currentTarget)}><svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg></button>
    </span>
  )
}

/** The repo's web page and its .env files, looked up once per project: the bar shows only what works. */
const barInfo = new Map<string, Promise<{ url?: string; env: boolean }>>()
function useBarInfo(pid: string | null) {
  const [info, setInfo] = useState<{ url?: string; env: boolean } | null>(null)
  useEffect(() => {
    setInfo(null)
    if (!pid) return
    let live = true
    if (!barInfo.has(pid)) barInfo.set(pid, Promise.all([call('git:remote', pid).catch(() => undefined), call('fs:list', pid).then((fs) => fs.some((f) => !f.dir && /^\.env/.test(f.name)), () => false)]).then(([url, env]) => ({ url: url ?? undefined, env })))
    barInfo.get(pid)!.then((x) => live && setInfo(x))
    return () => void (live = false)
  }, [pid])
  return info
}
const hostName = (url: string) => (/github\.com/.test(url) ? 'GitHub' : /gitlab/.test(url) ? 'GitLab' : /bitbucket/.test(url) ? 'Bitbucket' : new URL(url).hostname)
const RepoChip = ({ url }: { url: string }) => <button className="bchip" title={url} onClick={() => window.open(url)}><BarIcon d={/github\.com/.test(url) ? GITHUB : GLOBE} />{t('Open on {host}', { host: hostName(url) })}</button>
const BAR_ITEMS: BarItem[] = ['repo', 'env', 'workflows', 'usage', 'clock']

/** A new chat's first moves: the repo's page, its workflows and a recap of what changed lately. */
export function ChatStarters({ pid, chatId }: { pid: string; chatId: string }) {
  const info = useBarInfo(pid)
  return (
    <span className="starters">
      {info?.url && <RepoChip url={info.url} />}
      <WorkflowChip pid={pid} />
      <button className="bchip" onClick={() => send(chatId, t('Recap the latest changes in this project: the recent commits and anything not committed yet.'))}><BarIcon d={RECAP} />{t('Recap latest changes')}</button>
    </span>
  )
}

const PHONE = 'M8.5 2.5h7A1.5 1.5 0 0 1 17 4v16a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 20V4a1.5 1.5 0 0 1 1.5-1.5zM10.5 18.5h3'
/** Phone access at a glance: dim while off, a dot once a phone is paired (green while one is connected, amber when one asks to pair). Opens its Settings. */
function PhoneChip() {
  const st = useApp((s) => s.phone)
  useEffect(() => void (st ?? call('phone:state').then((phone) => set({ phone })).catch(() => {})), [st])
  const paired = st?.devices.length ?? 0
  const live = !!st?.devices.some((d) => d.live)
  const what = !st?.on ? t('off') : st.pending ? t('a phone wants to pair') : live ? t('a phone is connected') : paired ? t('{n} paired, none connected', { n: paired }) : t('no phone paired')
  const label = `${t('Phone access')} · ${what}`
  return (
    <button className={`bphone${st?.on ? ' on' : ''}`} title={label} aria-label={label} onClick={() => openSettings('phone')}>
      <svg viewBox="0 0 24 24" aria-hidden><path d={PHONE} /></svg>
      {st?.on && (st.pending || paired > 0) && <i className={st.pending ? 'ask' : live ? 'live' : ''} />}
    </button>
  )
}

/** Side `i`'s status bar: the project's repo page, .env and workflows, then usage and the clock (each can be hidden in Settings → Status bar). */
export function StatusBar({ i }: { i: number }) {
  const pid = useApp((s) => s.sides[i]?.pid ?? null)
  const last = useApp((s) => i === s.sides.length - 1)
  const limits = useApp((s) => s.limits)
  const off = useBarHidden()
  const info = useBarInfo(pid)
  const used = useApp(useShallow((s) => [...new Set(Object.values(s.chats).filter((c) => c.meta.projectId === pid && !c.meta.done).map((c) => c.meta.model.accountId))]))
  const limited = useApp((s) => !!s.projects.find((p) => p.id === pid)?.trust)
  if (!limited && BAR_ITEMS.every((k) => off.includes(k))) return null
  return (
    <div className="bar">
      {pid && info?.url && !off.includes('repo') && <RepoChip url={info.url} />}
      {pid && info?.env && !off.includes('env') && <button className="bchip" title={t('Open the project’s .env in Code')} onClick={(e) => openEnv(pid, e.currentTarget)}><BarIcon d={KEY} />{t('Edit .env')}</button>}
      {pid && !off.includes('workflows') && <WorkflowChip pid={pid} />}
      {pid && limited && <button className="bchip limited" title={t('Its linters, language servers, agent hooks and MCP servers are off.')} onClick={() => void trustProject(pid, true).catch((x) => toast(errText(x)))}><BarIcon d={SHIELD} />{t('Limited: trust this project')}</button>}
      <div className="right">
        {last && <PhoneChip />}
        {last && <button className="btheme" title={kbd(t('Theme · ⌥⌘T flips light/dark'))} aria-label={t('Theme')} onClick={(e) => menuAt(e.currentTarget, themeMenu(), true)}><RailIcon name="theme" /></button>}
        {!off.includes('usage') && <button onClick={(e) => popAt(e.currentTarget, <UsagePop />)} title={t('Usage limits')}>
          {used.length ? used.map((id) => {
            const l = limits[`${id}:five_hour`] ?? limits[`${id}:seven_day`] ?? limitsOf(limits, id).sort((a, b) => b.utilization! - a.utilization!)[0] // agy: its fullest bucket
            const v = l?.utilization != null ? Math.round(l.utilization * 100) : null
            return (
              <span key={id} className={`um${v != null && v > 70 ? ' hot' : ''}`} style={{ ['--c' as any]: `var(${acctColor(id)})`, ['--v' as any]: `${v ?? 0}%` }}>
                <i>{acctLogo(id)}</i>{acctName(id).split(' · ')[1]}{v != null && <><em /><b>{v}%</b></>}
              </span>
            )
          }) : t('usage')}
        </button>}
        {last && !off.includes('clock') && <Clock />}
      </div>
    </div>
  )
}
