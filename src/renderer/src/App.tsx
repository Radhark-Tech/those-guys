import { Component, Fragment, lazy, Suspense, useEffect, type ReactNode } from 'react'
import { mod } from './api'
import { useApp, set, get, curSession, modelLabel, shown, type Side } from './state/store'
import { addPane, addProject, closePane, newSession, openProject, toggleZoom, splitSide, focusSide } from './state/actions'
import { SideHead } from './chrome/Sides'
import { ProjectTabs, Rail, SessionList, QuickList, Toolbar, StatusBar, addPaneMenu, openEnv, toggleDark } from './chrome/Chrome'
import { PaneTree } from './panes/PaneTree'
import { ChatPane } from './panes/ChatPane'
import { Overlays, menuAt } from './ui'
import { LookPrompt } from './chrome/LookPrompt'
import { Loader } from './panes/AgentMark'
import { SkillsView } from './chrome/Skills'
import { ArtifactsView } from './chrome/Artifacts'
import { Onboarding, Profile, loadProfile, WslPrompt, InstallPrompt, UpdatePrompt, WhatsNew } from './chrome/Onboarding'
import { WorkflowsView } from './workflows/Workflows'
import { MeetingsView } from './meetings/Meetings'
import { ReviewView } from './review/Review'
import { FILES, QUICK, prPid } from '../../shared/types'
import { t } from '../../shared/i18n'

// Preload the editor when idle; the loading animation shows only while it's actually loading.
const loadCode = () => import('./code/CodeView')
const CodeView = lazy(() => Promise.all([loadCode(), import('./code/codeStore')]).then(([m, { setPrDir }]) => ({
  default: ({ pid, dir }: { pid: string; dir?: string }) => {
    if (dir) setPrDir(pid, dir) // a PR checkout: its folder known before the view asks
    return <m.CodeView pid={pid} />
  },
})))
const preloadCode = () => requestIdleCallback(() => loadCode().then(() => import('./code/vscode')).then((m) => m.initVscode()).catch(() => {}))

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
  return (
    <div className="welcome">
      <div>
        <h1><span>t</span><span>h</span><span>o</span><span>s</span><span>e</span>&nbsp;guys</h1>
        <p>{t('Open a project folder to start. Your shells and chats live per project.')}</p>
        <button className="btn go" onClick={addProject}>{t('Open a folder…')}</button>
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
    const key = (e: KeyboardEvent) => {
      if (!mod(e)) return
      if (e.altKey && e.code === 'KeyT') { e.preventDefault(); toggleDark(); return } // e.code: ⌥ turns e.key into †
      const k = e.key.toLowerCase()
      const views = { '1': 'sessions', '2': 'code', '3': 'review', '4': 'skills', '5': 'artifacts', '6': 'workflows', '7': 'meetings' } as const
      if (k in views) { e.preventDefault(); set({ view: views[k as keyof typeof views] }); return }
      const pid = get().active
      if (!pid) return
      const w = get().ws[pid]
      const focus = curSession(w)?.focus ?? null
      if (k === 'e' && !e.shiftKey) { e.preventDefault(); openEnv(pid, document.querySelector('.bar .envb')) }
      else if (get().view !== 'sessions') return
      else if (k === 't') { e.preventDefault(); const b = document.querySelector(get().sides.length > 1 ? '.lane.focus .ib.addp' : '.ib.addp'); if (b) menuAt(b, addPaneMenu(pid)) }
      else if (k === 'n') { e.preventDefault(); newSession(pid) }
      else if (k === 'd' && focus != null) { e.preventDefault(); addPane(pid, w.panes[focus].kind, { nextTo: focus, dir: e.shiftKey ? 'col' : 'row' }) }
      else if (k === 'enter' && e.shiftKey && focus != null) { e.preventDefault(); toggleZoom(pid, focus) }
      else if (k === 'w' && focus != null) { e.preventDefault(); closePane(pid, focus) }
    }
    // Ctrl+Tab / Ctrl+Shift+Tab cycle project tabs, like Chrome. Capture phase so terminals and the editor don't eat it.
    const cycle = (e: KeyboardEvent) => {
      const { sides, focus, active, view } = get()
      // ⌘\ splits off the project's Code (or Sessions, from Code); again, back to one side
      if (mod(e) && e.key === '\\') {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (sides.length > 1) set({ sides: [sides[focus]], focus: 0 })
        else if (active) {
          splitSide({ pid: active, view: view === 'code' ? 'sessions' : 'code' })
          focusLane()
        }
        return
      }
      // ⌘⌥← / ⌘⌥→ move between sides (with one side, Code's editor tabs have them)
      if (mod(e) && e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && sides.length > 1) {
        e.preventDefault()
        e.stopImmediatePropagation()
        const i = Math.min(sides.length - 1, Math.max(0, focus + (e.key === 'ArrowRight' ? 1 : -1)))
        focusSide(i)
        focusLane()
        return
      }
      if (!e.ctrlKey || e.key !== 'Tab') return
      e.preventDefault()
      e.stopPropagation()
      const { projects } = get()
      if (projects.length < 2) return
      const i = projects.findIndex((p) => p.id === active)
      openProject(projects[(i + (e.shiftKey ? -1 : 1) + projects.length) % projects.length].id)
    }
    addEventListener('keydown', key)
    addEventListener('keydown', cycle, true)
    return () => { removeEventListener('keydown', key); removeEventListener('keydown', cycle, true) }
  }, [])
}

/** A quick bar chat, open in the Quick tab. */
function QuickChat({ chatId }: { chatId: string }) {
  const chat = useApp((s) => s.chats[chatId])
  if (!chat) return null
  return (
    <section className="pane focus wrun qchat">
      <header className="ph">
        <b>{shown(chat.meta.title)}</b>
        <span className="pmeta">{t('Quick chat')} · {modelLabel(chat.meta.model)}</span>
      </header>
      <ChatPane pid={QUICK} chatId={chatId} focused />
    </section>
  )
}

const Code = ({ pid, dir }: { pid: string; dir?: string }) => (
  <ViewBoundary>
    <Suspense fallback={<Loader label={t('those guys are setting up your editor')} />}>
      <CodeView pid={pid} dir={dir} />
    </Suspense>
  </ViewBoundary>
)

/** What a side shows: its project in its view, or an app-wide view. */
function Body({ side: { pid, view, pr, list } }: { side: Side }) {
  const hasWs = useApp((s) => !!(pid && s.ws[pid]))
  const quickSel = useApp((s) => s.quickSel)
  const split = useApp((s) => s.sides.length > 1)
  return view === 'workflows' ? (
    <WorkflowsView />
  ) : view === 'meetings' ? (
    <MeetingsView />
  ) : view === 'review' ? (
    <ReviewView />
  ) : view === 'files' ? (
    <Code pid={FILES} />
  ) : view === 'quick' ? (
    <div className="view sessions">
      <QuickList />
      {quickSel && <QuickChat chatId={quickSel} />}
    </div>
  ) : pid && hasWs ? (
    view === 'sessions' ? (
      // in a split the list folds into the side's header, unless asked back
      <div className={split && !list ? 'view sessions nolist' : 'view sessions'}>
        {(!split || list) && <SessionList pid={pid} />}
        <Toolbar pid={pid} />
        <PaneTree pid={pid} />
      </div>
    ) : view === 'skills' ? (
      <SkillsView />
    ) : view === 'artifacts' ? (
      <ArtifactsView pid={pid} />
    ) : pr ? (
      <Code pid={prPid(pr.repo, pr.number)} dir={pr.dir} />
    ) : (
      <Code pid={pid} />
    )
  ) : (
    <Welcome />
  )
}

export function App() {
  const ready = useApp((s) => s.ready)
  const sides = useApp((s) => s.sides)
  const focus = useApp((s) => s.focus)
  useShortcuts()
  useEffect(() => {
    if (!ready) return
    preloadCode()
    loadProfile()
  }, [ready])
  if (!ready) return null
  return (
    <div className="app">
      <ProjectTabs />
      <Rail />
      {/* one side: the lanes take no box, the view sits in the window's grid as before */}
      <div className={sides.length > 1 ? 'lanes' : 'lanes one'}>
        {sides.map((s, i) => (
          <Fragment key={s.id}>
            {i > 0 && <div className="lanediv" />}
            <section className={i === focus ? 'lane focus' : 'lane'} tabIndex={-1} onPointerDownCapture={() => i !== focus && focusSide(i)}>
              {sides.length > 1 && <SideHead i={i} />}
              <Body side={s} />
            </section>
          </Fragment>
        ))}
      </div>
      <StatusBar />
      <Overlays />
      <LookPrompt />
      <WslPrompt />
      <InstallPrompt />
      <UpdatePrompt />
      <WhatsNew />
      <Profile />
      <Onboarding />
    </div>
  )
}
