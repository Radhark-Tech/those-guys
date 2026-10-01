import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useApp, set, curSession, isDraft, acctColor, acctIcon, acctName, modelLabel, toast } from '../state/store'
import { addProject, closeProject, openProject, newSession, switchSession, closeSession, finishSession, addPane, activeChat, send, refreshGit, applyTheme, isDark, openWorkflow, runWorkflow, openMeeting } from '../state/actions'
import { menuAt, openMenu, confirmDlg, popAt, closePop, type MenuItem } from '../ui'
import type { LogEntry, Workflow } from '../../../shared/types'
import { call } from '../api'
import { Avatar, setPref, pickPalette } from './Onboarding'
import { DARK_THEMES, LIGHT_THEMES, type Surfaces } from '../../../shared/types'

// The project tab being dragged; tabs reorder live as it passes their midpoint.
let dragPid: string | null = null

export function ProjectTabs() {
  const projects = useApp((s) => s.projects)
  const active = useApp((s) => s.active)
  const strip = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  // Tab lefts captured right before a reorder, so the layout effect can slide each tab from where it was (FLIP).
  const lefts = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    if (!lefts.current.size) return
    strip.current?.querySelectorAll<HTMLElement>('[data-pid]').forEach((el) => {
      const dx = (lefts.current.get(el.dataset.pid!) ?? 0) - el.getBoundingClientRect().left
      if (dx) el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' })
    })
    lefts.current.clear()
  }, [projects])
  const rename = async (id: string, name: string) => {
    setEditing(null)
    set({ projects: await call('projects:rename', id, name) })
  }
  useEffect(() => {
    const el = strip.current!
    const check = () => setOverflow(el.scrollWidth > el.clientWidth + 1)
    const ro = new ResizeObserver(check)
    ro.observe(el)
    check()
    // Vertical wheel scrolls the strip sideways; must be non-passive to preventDefault.
    const wheel = (e: WheelEvent) => {
      if (!e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return
      el.scrollLeft += e.deltaY
      e.preventDefault()
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => { ro.disconnect(); el.removeEventListener('wheel', wheel) }
  }, [])
  useEffect(() => {
    strip.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
    const el = strip.current
    if (el) setOverflow(el.scrollWidth > el.clientWidth + 1)
  }, [active, projects.length])
  return (
    <div className="top">
      <div className="lights" />
      <div className="ptabs" role="tablist" aria-label="Projects" ref={strip}>
        {projects.map((p) => (
          <button key={p.id} data-pid={p.id} className={dragging === p.id ? 'ptab drag' : 'ptab'} role="tab" aria-selected={p.id === active} style={{ ['--c' as any]: `var(${p.color})` }} onClick={() => openProject(p.id)} title={`${p.name} · ${p.path}`}
            onDoubleClick={() => setEditing(p.id)}
            onContextMenu={(e) => { e.preventDefault(); menuAt(e.currentTarget, [{ label: 'Rename', onClick: () => setEditing(p.id) }, { label: 'Reset name', onClick: () => rename(p.id, '') }]) }}
            draggable={editing !== p.id} onDragStart={(e) => { dragPid = p.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', p.id); requestAnimationFrame(() => setDragging(p.id)) }}
            onDragOver={(e) => {
              if (!dragPid || dragPid === p.id) return
              e.preventDefault()
              const from = projects.findIndex((x) => x.id === dragPid), to = projects.findIndex((x) => x.id === p.id)
              const r = e.currentTarget.getBoundingClientRect(), mid = r.left + r.width / 2
              // Only past the midpoint, so tabs of different widths don't flip back and forth.
              if (from < 0 || (from < to ? e.clientX < mid : e.clientX > mid)) return
              strip.current!.querySelectorAll<HTMLElement>('[data-pid]').forEach((el) => lefts.current.set(el.dataset.pid!, el.getBoundingClientRect().left))
              const next = [...projects]
              next.splice(to, 0, next.splice(from, 1)[0])
              set({ projects: next })
            }}
            onDrop={(e) => e.preventDefault()}
            onDragEnd={() => { if (dragPid) call('projects:order', useApp.getState().projects.map((x) => x.id)); dragPid = null; setDragging(null) }}>
            <i>{(p.name.match(/[a-z0-9]/i)?.[0] ?? '?').toUpperCase()}</i>
            {editing === p.id ? (
              <input autoFocus defaultValue={p.name} aria-label="Project name" onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.stopPropagation()}
                onBlur={(e) => rename(p.id, e.currentTarget.value)}
                onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setEditing(null) }} />
            ) : <b>{p.name}</b>}
            <span className="x" role="button" aria-label={`Close ${p.name}`} onClick={(e) => { e.stopPropagation(); confirmDlg({ title: `Close ${p.name}?`, body: 'Its shells are killed. Chats and layout are kept for when you open it again.', yes: 'Close project', onYes: () => closeProject(p.id) }) }}>×</span>
          </button>
        ))}
      </div>
      {overflow && (
        <button className="plist" title="All projects" aria-label="All projects" onClick={(e) => menuAt(e.currentTarget, [
          { heading: `${projects.length} projects` },
          ...projects.map((p) => ({
            icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />,
            label: p.id === active ? <b>{p.name}</b> : p.name,
            onClick: () => openProject(p.id),
          })),
        ])}>
          <svg viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
          <small>{projects.length}</small>
        </button>
      )}
      <button className="ptab add" onClick={addProject}>+ open</button>
      <Avatar />
    </div>
  )
}

// Lucide-style strokes (24 grid, 1.75 stroke) so the rail reads as one set instead of mixed unicode glyphs.
const RAIL_ICONS = {
  sessions: <><path d="M4 17l6-6-6-6" /><path d="M12 19h8" /></>,
  code: <><path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1" /><path d="M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" /></>,
  skills: <><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" /><path d="M19 15v4M17 17h4" /></>,
  artifacts: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M7 13h6M7 16h4" /></>,
  workflows: <><rect x="3" y="3" width="8" height="8" rx="2" /><path d="M7 11v4a2 2 0 0 0 2 2h4" /><rect x="13" y="13" width="8" height="8" rx="2" /></>,
  meetings: <><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8" /></>,
}

export function Rail() {
  const view = useApp((s) => s.view)
  const rec = useApp((s) => s.meetLive?.status)
  const liveId = useApp((s) => s.meetLive?.id)
  const nv = (v: keyof typeof RAIL_ICONS, label: string, c: string, kbd: string) => (
    <button className="nv" aria-current={view === v} style={{ ['--c' as any]: `var(${c})` }} onClick={() => set({ view: v })} title={`${label} ${kbd}`}>
      <svg className="g" viewBox="0 0 24 24" aria-hidden>{RAIL_ICONS[v]}</svg>
      <small>{label}</small>
    </button>
  )
  return (
    <nav className="rail" aria-label="Views">
      {nv('sessions', 'Sessions', '--claude', '⌘1')}
      {nv('code', 'Code', '--codex', '⌘2')}
      {nv('skills', 'Skills', '--gemini', '⌘3')}
      {nv('artifacts', 'Artifacts', '--brand', '⌘4')}
      {nv('workflows', 'Workflows', '--tunnel', '⌘5')}
      <hr className="rsep" />
      <button className="nv" aria-current={view === 'meetings'} style={{ ['--c' as any]: 'var(--db)' }} onClick={() => (liveId ? openMeeting(liveId) : set({ view: 'meetings' }))} title={rec ? `Meetings · ${rec === 'recording' ? 'recording now' : rec} ⌘6` : 'Meetings ⌘6'}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden>{RAIL_ICONS.meetings}</svg>
        {rec && <span className={rec === 'recording' ? 'led rec' : 'led busy rec'} style={{ ['--sc' as any]: 'var(--rec)' }} />}
        <small>{rec === 'recording' ? 'Recording' : 'Meetings'}</small>
      </button>
      <button className="nv theme" style={{ ['--c' as any]: 'var(--dev)' }} title="Theme · ⌥⌘T flips light/dark" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); openMenu(r.right + 6, r.top, themeMenu()) }}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><circle cx="13.5" cy="6.5" r=".5" /><circle cx="17.5" cy="10.5" r=".5" /><circle cx="8.5" cy="7.5" r=".5" /><circle cx="6.5" cy="12.5" r=".5" /><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z" /></svg>
        <small>Theme</small>
      </button>
    </nav>
  )
}

export function toggleDark() {
  const next = isDark() ? 'light' : 'dark'
  applyTheme(next)
  setPref({ theme: next })
}

/** Palettes for whichever mode is showing (dark ones at night), then the mode itself. Current state is read off <html>. */
function themeMenu(): MenuItem[] {
  const root = document.documentElement.dataset
  const dark = isDark()
  const list: Record<string, Surfaces> = dark ? DARK_THEMES : LIGHT_THEMES
  const cur = (dark ? root.dark : root.light) ?? Object.keys(list)[0]
  const mode = root.theme ?? 'system'
  const bold = (on: boolean, s: string) => (on ? <b>{s}</b> : s)
  return [
    { heading: dark ? 'Dark themes' : 'Light themes' },
    ...Object.entries(list).map(([n, p]) => ({
      icon: <span className="sw" style={{ background: `linear-gradient(135deg, ${p.bg} 50%, ${p.raised} 50%)` }} />,
      label: bold(n === cur, n[0].toUpperCase() + n.slice(1)),
      onClick: () => pickPalette(dark ? 'dark' : 'light', n),
    })),
    { sep: true },
    ...(['light', 'dark', 'system'] as const).map((t) => ({
      label: bold(t === mode, t === 'system' ? 'Match macOS' : t === 'light' ? 'Light' : 'Dark'),
      kbd: t === (dark ? 'light' : 'dark') ? '⌥⌘T' : undefined,
      onClick: () => { applyTheme(t); setPref({ theme: t }) },
    })),
  ]
}

export function addPaneMenu(pid: string, nextTo?: number): MenuItem[] {
  return [
    { icon: '◎', label: 'Chat', onClick: () => addPane(pid, 'chat', { nextTo }) },
    { icon: '❯', label: 'Shell', kbd: '⌘T', onClick: () => addPane(pid, 'shell', { nextTo }) },
  ]
}

/** Open the repo's .env in Code; with several (.env, .env.local…) pick one. The editor loads lazily, hence the dynamic import. */
export async function openEnv(pid: string, anchor?: Element | null) {
  const envs = (await call('fs:list', pid)).filter((f) => !f.dir && /^\.env/.test(f.name))
  if (!envs.length) return toast('No .env file at the root of this repo.')
  const open = (path: string) => {
    set({ view: 'code' })
    import('../code/codeStore').then((m) => m.openFile(pid, path))
  }
  if (envs.length === 1) return open(envs[0].path)
  const items: MenuItem[] = [{ heading: 'Open in Code' }, ...envs.map((f) => ({ icon: '⚙', label: f.name, onClick: () => open(f.path) }))]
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
  const parts = [
    servers.length ? `kills ${servers.length} server${servers.length > 1 ? 's' : ''} (${servers.map((p) => p.name).join(', ')})` : '',
    idle ? `closes ${idle} shell${idle > 1 ? 's' : ''}` : '',
  ].filter(Boolean)
  confirmDlg({
    title: `Finish “${s.name}”?`,
    body: `${parts.length ? `This ${parts.join(' and ')}. ` : ''}It stays in the sidebar marked done; pick it back up anytime.`,
    yes: 'Yes, finish',
    onYes: () => finishSession(pid),
  })
}

type Filter = 'all' | 'needs' | 'working' | 'unread'
const FILTERS: [Filter, string][] = [['all', 'All'], ['needs', 'Needs you'], ['working', 'Working'], ['unread', 'Unread']]

export function SessionList({ pid }: { pid: string }) {
  const w = useApp((s) => s.ws[pid])
  const chats = useApp((s) => s.chats)
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [showDone, setShowDone] = useState(() => {
    try {
      return localStorage.getItem('tg.showDone') !== '0'
    } catch {
      return true
    }
  })
  // a new session stays out of the list until its first message
  const rows = w.sessions.filter((x) => !isDraft(w, x)).map((x) => {
    const cs = x.panes.map((sid) => chats[w.panes[sid]?.chatId ?? ''])
      .filter(Boolean)
    const all = cs.flatMap((c) => c.entries)
    const last = cs[0]?.entries.findLast((e) => e.t === 'user' || e.t === 'text')
    const answered = new Set(all.flatMap((e) => (e.t === 'permission_done' || e.t === 'question_done' || e.t === 'plan_done' ? [e.reqId] : [])))
    return {
      x,
      color: cs[0] ? acctColor(cs[0].meta.model.accountId) : '--new',
      shells: x.panes.filter((sid) => w.panes[sid]?.kind === 'shell').length,
      preview: last && 'text' in last ? last.text.replace(/\s+/g, ' ').trim() : '',
      needs: all.some((e) => (e.t === 'permission' || e.t === 'question' || e.t === 'plan') && !answered.has(e.reqId)),
      working: cs.some((c) => c.busy),
      unread: x.id !== w.cur && (all.at(-1)?.ts ?? 0) > (x.seen ?? 0),
    }
  })
  const counts = { all: rows.length, needs: rows.filter((r) => r.needs).length, working: rows.filter((r) => r.working).length, unread: rows.filter((r) => r.unread).length }
  const needle = q.trim().toLowerCase()
  const shown = rows.filter((r) => (filter === 'all' || r[filter]) && (showDone || !r.x.done) && (!needle || `${r.x.name} ${r.preview}`.toLowerCase().includes(needle)))
  const row = (r: (typeof rows)[number]) => (
    <button key={r.x.id} className={`sess${r.x.done ? ' done' : ''}${r.unread ? ' unread' : ''}`} aria-current={r.x.id === w.cur} onClick={() => switchSession(pid, r.x.id)}>
      {r.x.done ? <span className="ck">✓</span> : <span className={`led ${r.working ? 'busy' : 'on'}`} style={{ ['--sc' as any]: `var(${r.needs ? '--db' : r.color})` }} />}
      <span className="nm">{r.x.name}{r.preview && <em>{r.needs ? 'Waiting for your permission' : r.preview}</em>}</span>
      {r.needs ? <span className="chip" style={{ ['--cc' as any]: 'var(--db)' }}>Needs you</span> : r.working && <span className="chip" style={{ ['--cc' as any]: 'var(--warn)' }}>Working</span>}
      {r.shells > 0 && <small title={`${r.shells} shell${r.shells > 1 ? 's' : ''} running`}>❯ {r.shells}</small>}
      <span className="x" role="button" aria-label="Close session" title={r.shells ? 'Close and kill its shells' : 'Close'} onClick={(e) => { e.stopPropagation(); closeSession(pid, r.x.id) }}>×</span>
    </button>
  )
  const open = shown.filter((r) => !r.x.done)
  const done = shown.filter((r) => r.x.done)
  return (
    <nav className="slist" aria-label="Sessions">
      <div className="shead">
        <b>Sessions</b>
        <button className="plus" title="New session ⌘N" aria-label="New session" onClick={() => newSession(pid)}>+</button>
      </div>
      <input className="sfind" type="search" placeholder="Search sessions…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="sfilt" role="tablist">
        {FILTERS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={filter === k} onClick={() => setFilter(k)}>{label} <small>{counts[k]}</small></button>
        ))}
      </div>
      <div className="sscroll">
        {open.map(row)}
        {done.length > 0 && <div className="sh">Done</div>}
        {done.map(row)}
        {!shown.length && <p className="sempty">{needle ? 'No session matches.' : filter === 'all' ? 'No sessions yet.' : `Nothing ${FILTERS.find(([k]) => k === filter)![1].toLowerCase()}.`}</p>}
      </div>
      <div className="sfoot">
        <span>{rows.length} session{rows.length === 1 ? '' : 's'}</span>
        <label><input type="checkbox" checked={showDone} onChange={(e) => {
          setShowDone(e.target.checked)
          try {
            localStorage.setItem('tg.showDone', e.target.checked ? '1' : '0')
          } catch {}
        }} /> Show completed</label>
      </div>
    </nav>
  )
}

/** A chat is waiting on the user: a permission, question or plan with no answer yet. */
const waitingOnUser = (entries: LogEntry[]) => {
  const answered = new Set(entries.flatMap((e) => (e.t === 'permission_done' || e.t === 'question_done' || e.t === 'plan_done' ? [e.reqId] : [])))
  return entries.some((e) => (e.t === 'permission' || e.t === 'question' || e.t === 'plan') && !answered.has(e.reqId))
}
const panes = (n: number) => (n === 1 ? 'one pane' : `${n} panes`)

export function Toolbar({ pid }: { pid: string }) {
  const s = useApp((st) => curSession(st.ws[pid]))
  const [needs, working] = useApp(useShallow((st) => {
    const cs = (s?.panes ?? []).map((sid) => st.chats[st.ws[pid].panes[sid]?.chatId ?? '']).filter(Boolean)
    return [cs.filter((c) => waitingOnUser(c.entries)).length, cs.filter((c) => c.busy && !waitingOnUser(c.entries)).length]
  }))
  const shells = useApp((st) => s?.panes.filter((sid) => st.ws[pid].panes[sid]?.kind === 'shell').length ?? 0)
  const status = s?.done ? 'Done'
    : [needs && `${needs === 1 ? 'One pane needs' : `${needs} panes need`} your attention`, working && `working in ${panes(working)}`].filter(Boolean).join(' · ') || 'Waiting'
  return (
    <div className="tbar">
      <div className="stitle">
        <b>{s?.name ?? ''}</b>
        <small>
          <span className="led on" style={{ ['--sc' as any]: `var(${needs ? '--db' : working ? '--warn' : '--faint'})` }} />
          <span className="st">{status}</span>
          {shells > 0 && <> · ❯ {shells} shell{shells > 1 ? 's' : ''}</>}
        </small>
      </div>
      <span className="grow" />
      <button className="ib addp" style={{ ['--c' as any]: 'var(--tunnel)' }} title="Split: add a chat or shell pane ⌘T" aria-label="New pane" onClick={(e) => menuAt(e.currentTarget, addPaneMenu(pid))}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M11 4v16M16 9.5v5M13.5 12h5" /></svg>
      </button>
      <button className="ib" style={{ ['--c' as any]: 'var(--ok)' }} title="Done: finish this session and stop its shells" aria-label="Done" onClick={() => askDone(pid)} disabled={!s || s.done}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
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
  return (
    <div className="menu" style={{ width: 340, padding: 12, gap: 8 }}>
      <b>Usage</b>
      {accounts.map(({ account: a }) => {
        const rows = Object.values(limits).filter((l) => l.accountId === a.id)
        return (
          <div key={a.id} style={{ display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--line)', paddingTop: 8 }}>
            <span><span style={{ color: `var(${acctColor(a.id)})` }}>{acctIcon(a.id)}</span> {acctName(a.id)}</span>
            {rows.length ? rows.map((l) => (
              <span key={l.kind} className="um mono" style={{ ['--c' as any]: `var(${acctColor(a.id)})`, ['--v' as any]: `${Math.round((l.utilization ?? 0) * 100)}%`, fontSize: 11 }}>
                {l.kind.replace('five_hour', '5h').replace('seven_day', 'week')}<em style={{ width: 120 }} /><b>{l.utilization != null ? Math.round(l.utilization * 100) + '%' : l.status}</b>
                {l.resetsAt && <span style={{ color: 'var(--faint)' }}>resets {new Date(l.resetsAt * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span>}
              </span>
            )) : <span style={{ color: 'var(--faint)', fontSize: 12 }}>Shows up after the first reply.</span>}
          </div>
        )
      })}
    </div>
  )
}

/** Switch, create, pull or push branches; runs git directly in the project folder. */
function BranchPop({ pid }: { pid: string }) {
  const cur = useApp((s) => s.git[pid]?.branch)
  const [branches, setBranches] = useState<string[]>([])
  const [q, setQ] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    call('git:branches', pid).then(setBranches)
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
  const shown = branches.filter((b) => b.toLowerCase().includes(needle))
  const create = () => q.trim() && run(call('git:switch', pid, q.trim(), true), `Created and switched to ${q.trim()}.`)
  return (
    <div className="brpop">
      <div className="brhead"><b>Switch branch</b><button onClick={closePop} aria-label="Close">×</button></div>
      <small>Applies to every conversation in this project.</small>
      <input className="sfind" autoFocus value={q} placeholder={creating ? 'New branch name…' : 'Find a branch…'} aria-label={creating ? 'New branch name' : 'Find a branch'}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return
          if (creating) create()
          else if (shown[0] && shown[0] !== cur) run(call('git:switch', pid, shown[0], false), `Switched to ${shown[0]}.`)
        }} />
      {!creating && (
        <div className="brlist">
          {shown.map((b) => (
            <div key={b} className={`brrow${b === cur ? ' on' : ''}`}>
              <button disabled={busy} onClick={() => b !== cur && run(call('git:switch', pid, b, false), `Switched to ${b}.`)}>
                <span>⎇</span> <b>{b}</b>{b === cur && <i>✓</i>}
              </button>
              {b === cur && <button className="brpush" disabled={busy} onClick={() => run(call('git:pull', pid), `Pulled ${b}.`)}>↓ Pull</button>}
              {b === cur && <button className="brpush" disabled={busy} onClick={() => run(call('git:push', pid), `Pushed ${b}.`)}>↑ Push</button>}
            </div>
          ))}
          {!shown.length && <p className="sempty">No branch matches.</p>}
        </div>
      )}
      <hr />
      {creating
        ? <button className="brnew" disabled={busy || !q.trim()} onClick={create}>+ Create {q.trim() ? `“${q.trim()}”` : 'branch'} from {cur}</button>
        : <button className="brnew" onClick={() => setCreating(true)}>+ New branch…</button>}
    </div>
  )
}

/** The project's workflows, one click each (the first few; the rest in a menu). A run in this folder shows as a spinner. */
function WorkflowButtons({ pid }: { pid: string }) {
  const path = useApp((s) => s.projects.find((p) => p.id === pid)?.path)
  const wfs = useApp(useShallow((s) => s.workflows.filter((w) => !w.error && !!path && w.projects.includes(path))))
  if (!path || !wfs.length) return null
  const last = (w: Workflow) => w.runs?.find((r) => r.cwd === path)
  const busy = (w: Workflow) => ['running', 'needs'].includes(last(w)?.status ?? '')
  const tip = (w: Workflow) => `${busy(w) ? 'Running' : `Run ${w.name} in this project`}${last(w)?.status === 'error' ? ' · the last run failed (dot opens it)' : ''}`
  const btn = (w: Workflow) => (
    <button key={w.id} className="bact wfb" disabled={busy(w)} title={tip(w)} onClick={() => runWorkflow(w.id, path)}>
      {busy(w) ? <span className="led busy" style={{ ['--sc' as any]: 'var(--tunnel)' }} />
        : last(w)?.status === 'error' && <span className="led on" role="button" aria-label="Open the failed run" style={{ ['--sc' as any]: 'var(--err)' }} onClick={(e) => { e.stopPropagation(); openWorkflow(w.id, last(w)!.chatId) }} />}
      {w.name}
    </button>
  )
  return (
    <>
      {wfs.slice(0, 4).map(btn)}
      {wfs.length > 4 && (
        <button className="bact" onClick={(e) => menuAt(e.currentTarget, [
          { heading: 'Workflows' },
          ...wfs.slice(4).map((w) => ({ label: w.name, disabled: busy(w), onClick: () => runWorkflow(w.id, path) })),
        ])}>{wfs.length - 4} more <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg></button>
      )}
    </>
  )
}

export function StatusBar() {
  const pid = useApp((s) => s.active)
  const st = useApp((s) => (pid ? s.git[pid] : null))
  const limits = useApp((s) => s.limits)
  const chatId = useApp(() => (pid ? activeChat(pid) : null))
  const chat = useApp((s) => (chatId ? s.chats[chatId] : null))
  const used = useApp(useShallow((s) => [...new Set(Object.values(s.chats).filter((c) => c.meta.projectId === pid && !c.meta.done).map((c) => c.meta.model.accountId))]))
  const git = (kind: 'commit' | 'push') => {
    if (!chatId) return toast('Open a chat first. The agent in the focused chat does the commit.')
    send(chatId, kind === 'commit' ? 'Commit my changes. Write a clear commit message from the diff. Do not push.' : 'Push this branch to origin. Set the upstream if needed. Never force-push.')
  }
  return (
    <div className="bar">
      {st ? (
        <>
          <button className="bseg" title={st.files.map((f) => `${f.code} ${f.path}`).join('\n') || 'Clean'} onClick={(e) => popAt(e.currentTarget, <BranchPop pid={pid!} />)}>
            ⎇ <span className="mono">{st.branch}</span> <span style={{ color: 'var(--faint)' }}>⌄</span>{st.ahead > 0 && <span className="ah">↑{st.ahead}</span>}{st.behind > 0 && <span className="ah">↓{st.behind}</span>}
            {st.dirty ? <span className="dy">●{st.dirty}</span> : <span className="cl">✓</span>}
          </button>
          <button className="bact" disabled={!st.dirty || chat?.busy} onClick={() => git('commit')} title={chat ? `${modelLabel(chat.meta.model)} writes the message and commits` : ''}>Commit</button>
          <button className="bact" disabled={!st.ahead || chat?.busy} onClick={() => git('push')} title={chat ? `${modelLabel(chat.meta.model)} pushes and reports back` : ''}>Push{st.ahead ? ` ↑${st.ahead}` : ''}</button>
        </>
      ) : <span className="bseg" style={{ color: 'var(--faint)' }}>{pid && st === null ? 'not a git repo' : ''}</span>}
      {pid && <WorkflowButtons pid={pid} />}
      {pid && <button className="bseg envb" title="Open .env in Code ⌘E" onClick={(e) => openEnv(pid, e.currentTarget)}>⚙ .env</button>}
      <div className="right">
        <button onClick={(e) => popAt(e.currentTarget, <UsagePop />)} title="Usage limits">
          {used.length ? used.map((id) => {
            const l = limits[`${id}:five_hour`] ?? limits[`${id}:seven_day`]
            const v = l?.utilization != null ? Math.round(l.utilization * 100) : null
            return (
              <span key={id} className={`um${v != null && v > 70 ? ' hot' : ''}`} style={{ ['--c' as any]: `var(${acctColor(id)})`, ['--v' as any]: `${v ?? 0}%` }}>
                <i>{acctIcon(id)}</i>{acctName(id).split(' · ')[1]}{v != null && <><em /><b>{v}%</b></>}
              </span>
            )
          }) : 'usage'}
        </button>
        <Clock />
      </div>
    </div>
  )
}
