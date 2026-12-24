import { Component, Fragment, lazy, Suspense, useEffect, useRef, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import { hot } from './shortcuts'
import { call, isWin } from './api'
import { useApp, set, get, curSession, tabsOf, codePid, SideCtx, VisibleCtx, type Side } from './state/store'
import { addPane, addProject, closePane, newSession, openProject, toggleZoom, splitProject, focusSide, refreshMeetings, refreshTasks, prFilter, openQuick } from './state/actions'
import { ProjectTabs, Rail, SessionList, Toolbar, StatusBar, toggleDark, askDone, TrustPrompt } from './chrome/Chrome'
import { PaneTree } from './panes/PaneTree'
import { DeskView } from './desk/Desk'
import { Overlays } from './ui'
import { LookPrompt } from './chrome/LookPrompt'
import { Loader } from './panes/AgentMark'
import { SkillsView } from './chrome/Skills'
import { ArtifactsView } from './chrome/Artifacts'
import { PortAsk, loadPorts } from './chrome/Ports'
import { McpAsk } from './chrome/Mcp'
import { Onboarding, Settings, useShortcutPrefs, loadProfile, WslPrompt, InstallPrompt, consoleOn, useConsole, UpdatePrompt, WhatsNew } from './chrome/Onboarding'
import { CONSOLE, FILES, prPid, treePid } from '../shared/types'
import { t } from '../shared/i18n'

const loadCode = () => import('./code/CodeView')
const CodeView = lazy(() => Promise.all([loadCode(), import('./code/codeStore')]).then(([m, { setPrDir }]) => ({
  default: ({ pid, dir }: { pid: string; dir?: string }) => {
    if (dir) setPrDir(pid, dir) // a PR checkout or a worktree: its folder known before the view asks
    return <m.CodeView pid={pid} />
  },
})))
const WorkflowsView = lazy(() => import('./workflows/Workflows').then((m) => ({ default: m.WorkflowsView })))
const MeetingsView = lazy(() => import('./meetings/Meetings').then((m) => ({ default: m.MeetingsView })))
const TasksView = lazy(() => import('./tasks/Tasks').then((m) => ({ default: m.TasksView })))
const ReviewView = lazy(() => import('./review/Review').then((m) => ({ default: m.ReviewView })))
const ConsoleView = lazy(() => import('./console/ConsoleView').then((m) => ({ default: m.ConsoleView })))
const YouView = lazy(() => import('./you/You').then((m) => ({ default: m.YouView })))
const SlackSheet = lazy(() => import('./you/You').then((m) => ({ default: m.SlackSheet })))

/** Keeps a failing view (e.g. the editor chunk not loading) from blanking the whole window. */
class ViewBoundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null }
  static getDerivedStateFromError(err: Error) {
    return { err }
  }
  render() {
    if (!this.state.err) return this.props.children
    return (
      <div className="welcome">
        <div>
          <p>{t('This view crashed: {error}', { error: this.state.err.message })}</p>
          <button className="btn go" onClick={() => location.reload()}>{t('Reload')}</button>
        </div>
      </div>
    )
  }
}

function Welcome() {
  const withConsole = useConsole()
  return (
    <div className="welcome">
      <div>
        <h1><span>t</span><span>h</span><span>o</span><span>s</span><span>e</span>&nbsp;guys</h1>
        <p>{t('Open a project folder to start. Your shells and chats live per project.')}</p>
        <button className="btn go" onClick={addProject}>{t('Open a folder…')}</button>
        {withConsole && <button className="btn" style={{ marginLeft: 8 }} onClick={() => set({ view: 'console' })}>{t('Open the Console')}</button>}
      </div>
    </div>
  )
}

/** The keys follow the focused side: its editor or chat, else the side itself. */
const focusLane = () => requestAnimationFrame(() => {
  const lane = document.querySelector<HTMLElement>('.lane.focus')
  const el = lane?.querySelector<HTMLElement>('.monaco-editor textarea, .pane.focus textarea') ?? lane
  el?.focus()
})

/** App-wide shortcuts. Pane shortcuts act on the focused pane of the current session. */
function useShortcuts() {
  useEffect(() => {
    // Navigation would unmount the one-time webhook key dialog, including while IPC is pending.
    const webhookModalOpen = () => document.querySelector('dialog.wh-modal[open]')
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || webhookModalOpen()) return
      if (hot(e, 'theme')) { e.preventDefault(); toggleDark(); return }
      if (hot(e, 'desk')) { e.preventDefault(); void openQuick(); return }
      const views = ['sessions', 'code', 'review', 'skills', 'artifacts', 'workflows', 'meetings', 'console', 'tasks', 'settings'] as const
      const view = views.find(v => hot(e, v))
      if (view && (view !== 'console' || consoleOn())) { e.preventDefault(); set({ view }); return }
      const inConsole = get().view === 'console' // the Console's panes answer the same keys, in its own workspace
      const pid = inConsole ? CONSOLE : get().active
      if (!pid) return
      const w = get().ws[pid]
      if (!w) return
      const focus = curSession(w)?.focus ?? null
      if (get().view !== 'sessions' && !inConsole) return
      if (hot(e, 'shell')) { e.preventDefault(); addPane(pid, 'shell') } // a shell right away; chats and teams from the + menu
      else if (hot(e, 'session')) { e.preventDefault(); newSession(pid, inConsole ? 'shell' : 'chat', inConsole) }
      else if (hot(e, 'down') && focus != null) { e.preventDefault(); addPane(pid, w.panes[focus].kind, { nextTo: focus, dir: 'col' }) }
      else if (hot(e, 'zoom') && focus != null) { e.preventDefault(); toggleZoom(pid, focus) }
      else if (hot(e, 'close') && focus != null) { e.preventDefault(); closePane(pid, focus) }
      else if (hot(e, 'done') && !inConsole && !curSession(w)?.done) { e.preventDefault(); askDone(pid) } // Done, like the toolbar's ✓
    }
    // Ctrl+Tab / Ctrl+Shift+Tab cycle project tabs, like Chrome. Capture phase so terminals and the editor don't eat it.
    const cycle = (e: KeyboardEvent) => {
      if (webhookModalOpen()) return
      const { sides, focus, active } = get()
      // ⌘\ splits the project: its Code beside its Sessions (Sessions beside the rest); again, back to one side
      if (hot(e, 'split') && !document.activeElement?.closest('.cterms')) { // in Code's panel terminal it splits that terminal
        e.preventDefault()
        e.stopImmediatePropagation()
        if (sides.length > 1) set({ sides: [{ ...sides[focus], tabs: undefined }], focus: 0 })
        else if (active) void splitProject(active).then(focusLane)
        return
      }
      // ⌘⌥← / ⌘⌥→ move between sides (with one side, Code's editor tabs have them)
      if ((hot(e, 'left') || hot(e, 'right')) && sides.length > 1) {
        e.preventDefault()
        e.stopImmediatePropagation()
        const i = Math.min(sides.length - 1, Math.max(0, focus + (hot(e, 'right') ? 1 : -1)))
        focusSide(i)
        focusLane()
        return
      }
      // ⌘⇧[ / ⌘⇧] do the same, like Chrome, Safari and iTerm
      // (not in the editor on Windows, where Ctrl+Shift+[ and ] fold and unfold; nor with one tab, which has nowhere to go)
      const bracket = (hot(e, 'prevAlt') || hot(e, 'nextAlt'))
        && !(isWin && (e.target as Element | null)?.closest?.('.monaco-editor')) && tabsOf(get(), focus).length > 1
      if (!bracket && !hot(e, 'prev') && !hot(e, 'next')) return
      e.preventDefault()
      e.stopPropagation()
      const ids = tabsOf(get(), focus) // the focused side's strip
      if (ids.length < 2) return
      const i = ids.indexOf(active ?? '')
      const back = bracket ? hot(e, 'prevAlt') : hot(e, 'prev')
      openProject(ids[(i + (back ? -1 : 1) + ids.length) % ids.length])
    }
    addEventListener('keydown', key)
    addEventListener('keydown', cycle, true)
    return () => { removeEventListener('keydown', key); removeEventListener('keydown', cycle, true) }
  }, [])
}

const Code = ({ pid, dir }: { pid: string; dir?: string }) => (
  <ViewBoundary>
    <Suspense fallback={<Loader label={t('those guys are setting up your editor')} />}>
      <CodeView pid={pid} dir={dir} />
    </Suspense>
  </ViewBoundary>
)

/** What a side shows: its project in its view, or an app-wide view. */
function View({ side: { pid, view, pr, tree } }: { side: Side }) {
  const hasWs = useApp((s) => !!(pid && s.ws[pid]))
  const lazyView = (node: ReactNode) => <ViewBoundary key={view}><Suspense fallback={<Loader label={t('Loading')} />}>{node}</Suspense></ViewBoundary>
  return view === 'workflows' ? (
    lazyView(<WorkflowsView />)
  ) : view === 'meetings' ? (
    lazyView(<MeetingsView />)
  ) : view === 'tasks' ? (
    lazyView(<TasksView />)
  ) : view === 'review' ? (
    lazyView(<ReviewView />)
  ) : view === 'console' ? (
    lazyView(<ConsoleView />)
  ) : view === 'settings' ? (
    <Settings />
  ) : view === 'you' ? (
    lazyView(<YouView />)
  ) : view === 'skills' ? (
    <SkillsView />
  ) : view === 'files' ? (
    <Code pid={FILES} />
  ) : view === 'quick' ? (
    <DeskView />
  ) : pid && hasWs ? (
    view === 'sessions' ? (
      <div className="view sessions">
        <SessionList pid={pid} />
        <Toolbar pid={pid} />
        <PaneTree pid={pid} />
      </div>
    ) : view === 'artifacts' ? (
      <ArtifactsView pid={pid} />
    ) : pr ? (
      <Code pid={prPid(pr.repo, pr.number)} dir={pr.dir} />
    ) : tree ? (
      <Code pid={treePid(pid, tree)} dir={tree} />
    ) : (
      <Code pid={pid} />
    )
  ) : (
    <Welcome />
  )
}

/** Opened once, these stay mounted behind the view shown, so coming back shows them as they were instead of loading again. */
const KEPT = new Set(['workflows', 'meetings', 'tasks', 'review'])
const CODE_KEPT = 3 // Code of the projects (and PRs) shown last: an editor each, while its models are kept anyway
const keptKey = ({ pid, view, pr, tree }: Side, open: boolean) =>
  KEPT.has(view) ? view : pid && open && !['sessions', 'skills', 'artifacts', 'files', 'quick', 'settings', 'console', 'you'].includes(view) ? `code ${codePid({ pid, pr, tree })}` : null

/** The side's view, with the kept ones hidden beside it; a closed project's Code goes with it. */
function Body({ side }: { side: Side }) {
  const open = useApp((s) => Object.keys(s.ws).join(' '))
  const nodes = useRef(new Map<string, { pid: string; node: ReactNode }>()).current // in the order first shown: moving one would remount its frames
  const used = useRef<string[]>([]).current // most recent first
  const key = keptKey(side, !!side.pid && open.split(' ').includes(side.pid))
  const node = <View side={side} />
  // ponytail: kept by ref, written during render (idempotent); Code evicted least recently shown past CODE_KEPT
  if (key) {
    nodes.set(key, { pid: side.pid ?? '', node })
    used.splice(0, used.length, key, ...used.filter((k) => k !== key))
  }
  for (const [k, v] of nodes) if (k.startsWith('code ') && !open.split(' ').includes(v.pid)) nodes.delete(k)
  used.filter((k) => k.startsWith('code ')).slice(CODE_KEPT).forEach((k) => nodes.delete(k))
  used.splice(0, used.length, ...used.filter((k) => nodes.has(k)))
  return (
    <>
      {[...nodes].map(([k, v]) => (
        <div key={k} className={k === key ? 'keep' : 'keep off'} inert={k !== key}>
          <VisibleCtx.Provider value={k === key}>{v.node}</VisibleCtx.Provider>
        </div>
      ))}
      {!key && <div key="now" className="keep">{node}</div>}
    </>
  )
}

// the left side's share of a split's width, kept between 35% and 65% so neither side gets too narrow for its layout
const SPLIT = 'tg.splitAt' // not tg.split: that's the sides themselves (actions.ts)
function resizeSides(e: PointerEvent<HTMLDivElement>) {
  const el = e.currentTarget, app = el.parentElement!, r = app.getBoundingClientRect()
  el.setPointerCapture(e.pointerId) // a terminal or frame under the pointer would keep the moves to itself
  el.classList.add('drag')
  el.onpointermove = (m) => {
    const f = String(Math.min(0.65, Math.max(0.35, (m.clientX - r.left) / r.width)))
    app.style.setProperty('--l', f) // straight to the DOM: re-rendering both sides on every move would stutter
    localStorage.setItem(SPLIT, f)
  }
  el.onpointerup = () => ((el.onpointermove = el.onpointerup = null), el.classList.remove('drag'))
}

export function App() {
  useShortcutPrefs() // refresh key hints when a binding changes
  const ready = useApp((s) => s.ready)
  const slackSheet = useApp((s) => s.slackSheet)
  const sides = useApp((s) => s.sides)
  const focus = useApp((s) => s.focus)
  useShortcuts()
  useEffect(() => {
    if (!ready) return
    loadProfile()
    loadPorts()
    void refreshMeetings().then(refreshTasks).catch(() => {}) // the rail counts the new ones
    const f = prFilter()
    void call('prs:list', f.scope, f.q).then((prs) => !get().prs && set({ prs })).catch(() => {}) // and the reviews not sent; no gh, no badge
  }, [ready])
  if (!ready) return null
  return (
    // each side is the whole app: its strip, rail, view and status bar; in a split the right one is mirrored (its rail on the window's edge)
    <div className={sides.length > 1 ? 'app twins' : 'app'} style={{ '--l': localStorage.getItem(SPLIT) ?? 0.5 } as CSSProperties}>
      {sides.map((s, i) => (
        <Fragment key={s.id}>
          {i > 0 && <div className="lanediv" role="separator" title={t('Drag to resize · double-click to even out')} onPointerDown={resizeSides}
            onDoubleClick={(e) => (localStorage.removeItem(SPLIT), e.currentTarget.parentElement!.style.setProperty('--l', '0.5'))} />}
          <SideCtx.Provider value={i}>
            <section className={`lane${i === focus ? ' focus' : ''}${i > 0 ? ' mir' : ''}`} tabIndex={-1} onPointerDownCapture={() => focusSide(i)}>
              <ProjectTabs i={i} />
              <Rail i={i} />
              <div className="lbody"><Body side={s} /></div>
              <StatusBar i={i} />
            </section>
          </SideCtx.Provider>
        </Fragment>
      ))}
      <Overlays />
      {slackSheet && <Suspense fallback={null}><SlackSheet /></Suspense>}
      <LookPrompt />
      <TrustPrompt />
      <WslPrompt />
      <InstallPrompt />
      <UpdatePrompt />
      <WhatsNew />
      <PortAsk />
      <McpAsk />
      <Onboarding />
    </div>
  )
}
