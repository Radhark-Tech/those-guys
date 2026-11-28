import { Fragment, useContext, useEffect, useRef, useState } from 'react'
import { useApp, toast, SideCtx, useVisible } from '../state/store'
import { call, mod, kbd, OS } from '../api'
import { openMenu, menuAt, popAt } from '../ui'
import { EditorHost, NO_STATUS, type Status } from './EditorHost'
import { useProblems } from './Problems'
import { Panel } from './Panel'
import { usePorts } from '../chrome/Ports'
import { splitTerm } from './Terminals'
import { useSymbols, symbolPath } from './outline'
import { monaco, toggleWordWrap, initVscode } from './vscode'
import { Ci, Ib, SymIcon, type CiName } from './Ci'
import { useLsp, restartLanguageServers, installServer, serverName } from './lsp'
import { BranchPop } from '../chrome/Chrome'
import { refreshGit } from '../state/actions'
import { useCode, pc, upd, openFile, pinTab, save, saveAll, closeTab, closeOthers, reopenClosed, isDirty, projectOf, allTabs, reloadFromDisk, keepMine, toggleQuickOpen, rel, isMd, reorderTabs, togglePanel, showOutline, revealInExplorer, abs, focusGroup, openToSide, moveToGroup, joinGroups, splitOff, dragTab, OPEN_MIME, refs, type Tab, type Group } from './codeStore'
import { Explorer } from './Explorer'
import { SearchPanel } from './SearchPanel'
import { ScmPanel } from './ScmPanel'
import { QuickOpen } from './QuickOpen'
import { FileIcon } from '../look'
import { Loader } from '../panes/AgentMark'
import { ThemePicker, openThemePicker } from './ThemePicker'
import { useCodeTheme } from './codeTheme'
import { setCodeTermTheme, xtermTheme } from '../panes/terms'
import { FILES, treeOf } from '../../shared/types'
import { t } from '../../shared/i18n'
import { openSettings } from '../chrome/Onboarding'

const SIDES = { files: kbd(t('Explorer ⌘⇧E')), search: kbd(t('Search ⌘⇧F')), git: kbd(t('Source Control ⌘⇧G')), outline: t('Outline') } // Outline is a section of the Explorer
const ACTS: [keyof typeof SIDES, CiName][] = [['files', 'files'], ['search', 'search'], ['git', 'source-control'], ['outline', 'list-tree']]
const openEditorSettings = () => openSettings('code')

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

/** A group's tab strip with its toolbar on the right. */
function Tabs({ pid, c, canSplit, right, errs, diff, inline, setInline }: { pid: string; c: Group; canSplit: boolean; right: boolean; errs: Set<string>; diff: React.RefObject<monaco.editor.IStandaloneDiffEditor | null>; inline: boolean; setInline: (v: boolean) => void }) {
  const dirtyMap = useCode((s) => s.dirty)
  const files = useApp((s) => s.git[pid]?.files)
  const root = projectOf(pid)?.path
  const git = new Map((files ?? []).map((f) => [`${root}/${f.path}`, f.code]))
  const [over, setOver] = useState<string | null>(null)
  const loose = pid === FILES
  const act = c.tabs.find((x) => x.key === c.active)
  const mine = (key: string) => c.tabs.some((x) => x.key === key)
  const dragKey = () => (dragTab.pid === pid ? dragTab.key : '') // read at the event: starting a drag doesn't re-render
  const accepts = () => !!dragKey() && (mine(dragKey()) || canSplit) // a tab can only cross over when there are two groups
  const close = (keep: (x: Tab, i: number) => boolean) => c.tabs.filter((x, i) => !keep(x, i)).forEach((x) => closeTab(pid, x.key))
  const menu = (e: React.MouseEvent, tab: Tab) => {
    e.preventDefault()
    openMenu(e.clientX, e.clientY, [
      { label: t('Close'), kbd: '⌘W', onClick: () => closeTab(pid, tab.key) },
      ...(loose ? [] : [{ label: t('Split right'), onClick: () => openToSide(pid, tab.path, { kind: tab.kind, ref: tab.ref }) }]),
      { label: t('Close others'), onClick: () => closeOthers(pid, tab.key) },
      { label: t('Close to the right'), onClick: () => closeOthers(pid, tab.key, true) },
      { sep: true },
      ...(loose ? [] : [{ label: tab.kind === 'file' ? t('Open changes') : t('Open file'), onClick: () => openFile(pid, tab.path, { kind: tab.kind === 'file' ? 'diff' : 'file' }) }]),
      { label: t('Copy path'), onClick: () => navigator.clipboard.writeText(tab.path).then(() => toast(t('Copied path'))) },
      { label: t('Reveal in {app}', { app: OS.files }), onClick: () => call('fs:reveal', pid, tab.path) },
    ])
  }
  const more = (e: React.MouseEvent<HTMLButtonElement>) => {
    const i = c.tabs.findIndex((x) => x.key === c.active)
    menuAt(e.currentTarget, [
      { label: t('Close all'), onClick: () => close(() => false) },
      { label: t('Close others'), onClick: () => close((x) => x.key === c.active || isDirty(x.path)) },
      { label: t('Close to the right'), onClick: () => close((x, j) => j <= i || isDirty(x.path)) },
      { label: t('Close saved'), onClick: () => close((x) => isDirty(x.path)) },
      { sep: true },
      { label: t('Reopen closed editor'), kbd: kbd('⌘⇧T'), onClick: () => reopenClosed(pid) },
      { label: t('Toggle word wrap'), kbd: '⌥Z', onClick: toggleWordWrap },
      ...(canSplit ? [{ sep: true }, { label: t('Join editor groups'), onClick: () => joinGroups(pid) }] : []),
    ])
  }
  const isDiff = act?.kind === 'diff' || act?.kind === 'commit' || act?.kind === 'compare'
  return (
    <div className="etabs">
      <div className="etscroll" onDoubleClick={(e) => !loose && e.target === e.currentTarget && toggleQuickOpen(true)}>
        {c.tabs.map((tab) => {
          const dirty = !!dirtyMap[tab.path]
          const name = tab.path.split('/').pop()!
          return (
            <button key={tab.key} className={`etab${tab.preview ? ' preview' : ''}${errs.has(tab.path) ? ' err' : ''}`} aria-selected={tab.key === c.active} title={tab.path}
              data-git={(tab.kind === 'file' || tab.kind === 'md') && git.get(tab.path) || undefined}
              draggable data-over={over === tab.key || undefined}
              onDragStart={(e) => { Object.assign(dragTab, { pid, key: tab.key }); e.dataTransfer.effectAllowed = 'move' }}
              onDragOver={(e) => { if (accepts() && dragKey() !== tab.key) { e.preventDefault(); e.stopPropagation(); setOver(tab.key) } }}
              onDragLeave={() => setOver(null)}
              onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setOver(null); const key = dragKey(); dragTab.key = ''; if (key) (mine(key) ? reorderTabs : moveToGroup)(pid, key, tab.key) }}
              onDragEnd={() => { dragTab.key = ''; setOver(null) }}
              onClick={() => upd(pid, (p) => ({ ...p, active: tab.key }))}
              onDoubleClick={() => pinTab(pid, tab.key)}
              onAuxClick={(e) => e.button === 1 && closeTab(pid, tab.key)}
              onContextMenu={(e) => menu(e, tab)}>
              {tab.kind === 'diff' || tab.kind === 'compare' ? <Ci name="diff" className="dk" /> : tab.kind === 'commit' ? <Ci name="git-commit" className="dk" /> : <FileIcon name={name} />}
              <span className="lbl">
                {tab.kind === 'md' ? t('Preview {name}', { name }) : tab.kind === 'compare' ? `${tab.ref!.split('/').pop()} ↔ ${name}` : name}
                {tab.kind === 'diff' ? <small>{t('Working Tree')}</small> : tab.kind === 'commit' ? <small>{tab.ref!.slice(0, 7)}</small> : null}
              </span>
              <span className={`x${dirty ? ' dirty' : ''}`} role="button" aria-label={t('Close')} onClick={(e) => { e.stopPropagation(); closeTab(pid, tab.key) }}><Ci name="close" /></span>
            </button>
          )
        })}
      </div>
      <div className="etb">
        {isDiff && <>
          <Ib icon="arrow-up" title={t('Previous change')} onClick={() => diff.current?.goToDiff('previous')} />
          <Ib icon="arrow-down" title={t('Next change')} onClick={() => diff.current?.goToDiff('next')} />
          <Ib icon="diff-single" title={t('Toggle inline view')} on={inline} onClick={() => setInline(!inline)} />
        </>}
        {!loose && act?.kind === 'file' && <Ib icon="git-compare" title={t('Open changes')} onClick={() => openFile(pid, act.path, { kind: 'diff' })} />}
        {!loose && act && <Ib icon="split-horizontal" title={t('Split editor right')} onClick={() => openToSide(pid, act.path, { kind: act.kind, ref: act.ref })} />}
        {act && <Ib icon="ellipsis" title={t('More actions…')} onClick={more} />}
        {right && <Ib icon="close" title={t('Close group')} onClick={() => close(() => false)} />}
      </div>
    </div>
  )
}

export function CodeView({ pid }: { pid: string }) {
  const c = useCode((s) => s.byProject[pid])
  const side = useContext(SideCtx)
  const focused = useApp((s) => s.focus === side)
  const visible = useVisible()
  const quick = useCode((s) => s.quickOpen) && focused && visible // ⌘P in the focused side's Code shown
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

/**
 * One editor group: its tabs, breadcrumbs and editor. The unfocused one takes focus on any click.
 * A dragged tab or file shows VS Code's drop overlay: the middle opens it here, an edge of the only group splits to that side.
 */
function EditorGroup({ pid, g, live, split, right, loose, errs, onStatus, flex }: { pid: string; g: Group; live: boolean; split: boolean; right: boolean; loose: boolean; errs: Set<string>; onStatus: (s: Status) => void; flex?: number }) {
  const stale = useCode((s) => s.stale)
  const tab = g.tabs.find((t) => t.key === g.active) ?? null
  const [status, setStatus] = useState<Status>(NO_STATUS)
  const [inline, setInline] = useState(false)
  const diff = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const syms = useSymbols(tab?.kind === 'file' ? tab.path : undefined)
  useEffect(() => { if (live) onStatus(status) }, [live, status])
  const crumbs = tab ? rel(pid, tab.path).split('/') : []
  const sep = <Ci name="chevron-right" className="sep" />
  const [zone, setZone] = useState<'center' | 'left' | 'right' | null>(null)
  // a file drag (Finder, Explorer) is never a tab, even if a stale tab key lingers
  const draggedTab = (e: React.DragEvent) => (dragTab.pid === pid && !e.dataTransfer.types.includes('Files') && !e.dataTransfer.types.includes(OPEN_MIME) ? dragTab.key : '')
  const zoneOf = (e: React.DragEvent) => {
    const types = e.dataTransfer.types
    const tabKey = draggedTab(e)
    const el = e.target as Element
    if (tabKey ? el.closest('.etab') : !types.includes(OPEN_MIME) && !types.includes('Files')) return null // a tab on a tab: the strip's own reorder
    const r = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - r.left) / r.width
    const edge = !split && !loose && !el.closest('.etabs') && g.tabs.length > (tabKey ? 1 : 0) && (x < 0.3 ? 'left' : x > 0.7 ? 'right' : null)
    return edge || (tabKey && g.tabs.some((t) => t.key === tabKey) ? null : 'center')
  }
  const onDrop = async (e: React.DragEvent) => {
    const z = zoneOf(e)
    setZone(null)
    if (!z) return
    e.preventDefault()
    e.stopPropagation()
    const key = draggedTab(e)
    dragTab.key = '' // a tab that moved groups unmounts before its dragend could clear this
    if (key) return z === 'center' ? moveToGroup(pid, key) : upd(pid, (p) => splitOff(p, key, z === 'left'))
    const own = e.dataTransfer.getData(OPEN_MIME)
    const files = [...e.dataTransfer.files]
    const paths: string[] = own ? JSON.parse(own) : (await Promise.all(files.map((f) => window.tg.pathOf(f)))).filter(Boolean)
    if (!paths.length) return files.length && toast(t('Could not open that file'))
    if (z === 'center' && !live) focusGroup(pid)
    for (const [i, path] of paths.entries()) await (i || z === 'center' ? openFile(pid, path) : openToSide(pid, path, {}, z === 'left'))
  }
  return (
    <div className="grp" data-live={live || undefined} style={flex ? { flexGrow: flex } : undefined} onMouseDownCapture={() => live || focusGroup(pid)}
      onDragOverCapture={(e) => { const z = zoneOf(e); setZone(z); if (z) { e.preventDefault(); e.stopPropagation() } }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setZone(null)}
      onDropCapture={onDrop}>
      {zone && <div className="edrop" data-z={zone} />}
      <Tabs pid={pid} c={g} canSplit={split} right={right} errs={errs} diff={diff} inline={inline} setInline={setInline} />
      <div className="crumbs">
        {crumbs.map((p, i) => <span key={i}>{i ? sep : null}{i === crumbs.length - 1
          ? <span className="crumb">{tab!.kind === 'diff' || tab!.kind === 'commit' || tab!.kind === 'compare' ? <Ci name="diff" className="dk" /> : <FileIcon name={p} />}{p}</span>
          : loose ? p : <button className="crumb" onClick={() => revealInExplorer(pid, abs(pid, crumbs.slice(0, i + 1).join('/')), true)}>{p}</button>}</span>)}
        {tab?.kind === 'file' && symbolPath(syms, status.line).map((s) => <span key={s.line + s.name}>{sep}<button className="crumb" onClick={() => openFile(pid, tab.path, { line: s.line, col: s.col })}><SymIcon kind={s.kind} />{s.name}</button></span>)}
        {tab?.kind === 'diff' && <span className="dnote">{t('changes since HEAD · left is committed, right is your file')}</span>}
        {tab?.kind === 'compare' && <span className="dnote">{t('left is {name}, right is this file', { name: rel(pid, tab.ref!) })}</span>}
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
      <EditorHost pid={pid} tab={tab} live={live} onStatus={setStatus} diffRef={diff} inline={inline} />
    </div>
  )
}

/** What was just closed, for the moment its exit animation runs (none when motion is reduced). */
function useLeaving<T>(v: T | null, ms = 120): T | null {
  const [last, setLast] = useState(v)
  useEffect(() => {
    if (v) return setLast(v)
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return setLast(null)
    const id = setTimeout(() => setLast(null), ms)
    return () => clearTimeout(id)
  }, [v])
  return v ? null : last
}

// VS Code's workbench commands for keybindings.json (our tabs aren't VS Code's workbench), run on the focused side's Code
const codeOnSide = new Map<number, string>()
let workbench = false
function workbenchCommands() {
  if (workbench) return
  workbench = true
  const cmds: Record<string, (pid: string, act: Tab | undefined) => unknown> = {
    'workbench.action.closeActiveEditor': (pid, act) => act && closeTab(pid, act.key),
    'workbench.action.closeAllEditors': (pid) => allTabs(pc(pid)).forEach((x) => closeTab(pid, x.key)),
    'workbench.action.closeOtherEditors': (pid, act) => act && closeOthers(pid, act.key),
    'workbench.action.closeEditorsToTheRight': (pid, act) => act && closeOthers(pid, act.key, true),
    'workbench.action.reopenClosedEditor': (pid) => reopenClosed(pid),
    'workbench.action.files.save': (_, act) => act && save(act.path),
    'workbench.action.files.saveAll': (pid) => saveAll(pid),
    'workbench.action.quickOpen': () => toggleQuickOpen(),
    'workbench.action.showCommands': () => toggleQuickOpen('>'),
    'workbench.action.terminal.toggleTerminal': (pid) => togglePanel(pid, 'term'),
    'workbench.action.toggleSidebarVisibility': (pid) => upd(pid, (p) => ({ ...p, side: p.side ? null : 'files' })),
  }
  for (const [id, run] of Object.entries(cmds))
    monaco.editor.registerCommand(id, () => {
      const pid = codeOnSide.get(useApp.getState().focus)
      if (!pid) return
      const p = pc(pid)
      run(pid, p.tabs.find((x) => x.key === p.active))
    })
}

function CodeLayout({ pid, c: saved, quick }: { pid: string; c: ReturnType<typeof pc>; quick: boolean }) {
  // The Files space has no folder to list, search or diff: just the tabs
  const loose = pid === FILES
  const c = loose ? { ...saved, side: null } : saved
  const sideOut = useLeaving(c.side)
  // the Code theme (the palette button) paints the whole tab; its terminals too
  const { vars, colors } = useCodeTheme()
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = root.current
    setCodeTermTheme(vars && el ? () => xtermTheme({ ...colors, 'terminal.background': colors['terminal.background'] ?? colors['panel.background'] ?? colors['editor.background'] }, (n) => getComputedStyle(el).getPropertyValue(n).trim()) : null)
  }, [vars, colors])
  const tab = c.tabs.find((t) => t.key === c.active) ?? null
  const [status, setStatus] = useState<Status>(NO_STATUS)
  useEffect(() => { if (tab?.kind === 'file') useCode.setState((s) => ({ cursor: { ...s.cursor, [tab.path]: status.line } })) }, [status.line])
  const problems = useProblems(pid)
  const errs = problems.filter((m) => m.severity === monaco.MarkerSeverity.Error)
  const errPaths = new Set(errs.map((m) => m.resource.fsPath))
  const errors = errs.length
  const start = useRef({ sideW: c.sideW, termH: c.termH, splitW: 0.5 })
  const groups = useRef<HTMLDivElement>(null)
  const side = useContext(SideCtx)
  const visible = useVisible() // another project's Code kept behind this side's: not its commands or shortcuts

  useEffect(() => {
    if (!visible) return
    codeOnSide.set(side, pid)
    void initVscode().then(workbenchCommands)
    return () => { if (codeOnSide.get(side) === pid) codeOnSide.delete(side) }
  }, [pid, side, visible])

  // shortcuts (capture, so the editor doesn't swallow them first)
  useEffect(() => {
    if (!visible) return
    let chord = false
    const key = (e: KeyboardEvent) => {
      // ⌘K in the editor starts a chord (⌘K ⌘J, ⌘K ⌘0…): its second key is the editor's, not ours
      if (chord) { if (!['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) chord = false; return }
      if (mod(e) && e.key.toLowerCase() === 'k' && !e.altKey && (e.target as Element | null)?.closest?.('.monaco-editor')) { chord = true; return }
      // macOS types Ω for ⌥Z, so go by the key's place
      // not while typing in a box (the commit message, a terminal): there ⌥Z types Ω
      const typing = (e.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]') && !(e.target as Element).closest('.monaco-editor')
      if (e.code === 'KeyZ' && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && !typing && useApp.getState().view === (loose ? 'files' : 'code') && useApp.getState().focus === side) return e.preventDefault(), e.stopPropagation(), toggleWordWrap()
      if (!mod(e) || useApp.getState().view !== (loose ? 'files' : 'code') || useApp.getState().focus !== side) return // the focused side's Code only
      const k = e.key.toLowerCase()
      const cur = pc(pid)
      const act = cur.tabs.find((t) => t.key === cur.active)
      const stop = () => { e.preventDefault(); e.stopPropagation() }
      if (loose && (k === 'p' || k === 'b' || k === 'm' || (e.shiftKey && 'feg'.includes(k)))) return
      if (k === 'p') { stop(); toggleQuickOpen(e.shiftKey ? '>' : undefined) }
      else if (k === 'm' && e.shiftKey) { stop(); togglePanel(pid, 'problems') }
      else if (k === 'f' && e.shiftKey) { // already open: back into its box
        stop()
        const box = cur.side === 'search' && groups.current?.parentElement?.parentElement?.querySelector<HTMLInputElement>(':scope > aside.side input')
        if (box) (box.focus(), box.select())
        else upd(pid, (p) => ({ ...p, side: 'search' }))
      }
      else if (k === 'e' && e.shiftKey) { stop(); upd(pid, (p) => ({ ...p, side: 'files' })) }
      else if (k === 'g' && e.shiftKey) { stop(); upd(pid, (p) => ({ ...p, side: 'git' })) }
      else if (k === 'v' && e.shiftKey && act && isMd(act.path)) { stop(); openFile(pid, act.path, { kind: act.kind === 'md' ? 'file' : 'md' }) }
      else if (k === 'b') { stop(); upd(pid, (p) => ({ ...p, side: p.side ? null : 'files' })) }
      else if (k === 'j') { stop(); togglePanel(pid, 'term') }
      else if (k === '\\' && document.activeElement?.closest('.cterms')) { stop(); void splitTerm(pid) } // App's ⌘\ leaves this one to us
      else if (k === 's' && e.altKey) { stop(); saveAll(pid) }
      else if (k === 's' && act) { stop(); save(act.path).then((ok) => ok && toast(t('Saved {name}', { name: act.path.split('/').pop()! }))) }
      else if (k === 'w' && !e.shiftKey && act) { stop(); closeTab(pid, act.key) }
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
  }, [pid, loose, side, visible])

  const st = useApp((s) => (loose ? null : s.git[pid]))
  const gitCount = st?.files.length ?? 0
  const ports = usePorts((s) => s.ports.list.filter((l) => l.projectId === pid).length)
  const lspIds = useLsp((s) => s.langs[`${pid}:${status.langId}`])
  const lspAll = useLsp((s) => s.servers)
  const lsp = (lspIds ?? []).map((id) => lspAll[`${pid}:${id}`]).filter(Boolean)
  const lspMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect()
    const items = [
      ...lsp.filter((s) => s.missing && s.install).map((s) => ({ label: t('Install {name}: {cmd}', { name: serverName(s.server), cmd: s.install! }), onClick: () => void installServer(pid, s.server, s.install!) })),
      { label: t('Restart language server'), onClick: () => void restartLanguageServers(pid, status.langId) },
      { label: t('Show Output'), onClick: () => upd(pid, (p) => ({ ...p, termOpen: true, panel: 'output' })) },
    ]
    openMenu(r.left, r.top - 8 - items.length * 30, items)
  }
  const lspState = (s: (typeof lsp)[number]) => s.missing ? t('{name}: not installed', { name: serverName(s.server) }) : s.up ? t('{name} language server running', { name: serverName(s.server) }) : s.up === null ? t('{name} language server starting', { name: serverName(s.server) }) : t('{name} language server stopped', { name: serverName(s.server) })
  const [syncing, setSyncing] = useState(false)
  const sync = async () => {
    setSyncing(true)
    const err = (await call('git:pull', pid)) ?? (st?.ahead ? await call('git:push', pid) : null)
    setSyncing(false)
    await refreshGit()
    toast(err ? err.split('\n')[0] : t('In sync with the remote.'))
  }
  const file = tab?.kind === 'file'

  // our own model refs, not monaco.editor.getModel: before initVscode finishes that starts VS Code's services early and the editor never loads
  const modelOf = (path: string) => refs.get(path)?.object.textEditorModel
  const indentMenu = (e: React.MouseEvent, path: string) => {
    const r = e.currentTarget.getBoundingClientRect()
    openMenu(r.left, r.top - 150, [
      ...[2, 4, 8].map((n) => ({ label: t('Spaces: {n}', { n }), onClick: () => modelOf(path)?.updateOptions({ insertSpaces: true, tabSize: n }) })),
      { label: t('Tabs'), onClick: () => modelOf(path)?.updateOptions({ insertSpaces: false }) },
    ])
  }
  const eolMenu = (e: React.MouseEvent, path: string) => {
    const r = e.currentTarget.getBoundingClientRect()
    openMenu(r.left, r.top - 70, (['LF', 'CRLF'] as const).map((eol) => ({ label: eol, onClick: () => modelOf(path)?.pushEOL(monaco.editor.EndOfLineSequence[eol]) })))
  }

  return (
    <div ref={root} className="view code" style={{ ...vars, gridTemplateColumns: c.side || sideOut ? `44px ${c.sideW}px 4px minmax(0,1fr)` : '44px minmax(0,1fr)' }}>
      <div className="acts">
        {!loose && ACTS.map(([v, icon]) => (
          <button key={v} className="act" aria-pressed={c.side === v} title={SIDES[v]} aria-label={SIDES[v]} onClick={() => v === 'outline' ? showOutline(pid) : upd(pid, (p) => ({ ...p, side: p.side === v ? null : v }))}>
            <Ci name={icon} />{v === 'git' && gitCount > 0 && <span className="badge">{gitCount}</span>}
          </button>
        ))}
        <span className="grow" />
        <button className="act" title={t('Change the VS Code theme')} aria-label={t('Change the VS Code theme')} onClick={openThemePicker}><Ci name="symbol-color" /></button>
        <button className="act" title={t('Settings › Editor')} aria-label={t('Settings › Editor')} onClick={openEditorSettings}><Ci name="settings-gear" /></button>
      </div>
      {(c.side || sideOut) && (
        <>
          <aside className={`side${c.side ? '' : ' out'}`}>{(c.side ?? sideOut) === 'search' ? <SearchPanel pid={pid} /> : (c.side ?? sideOut) === 'git' ? <ScmPanel key={pid} pid={pid} /> : <Explorer pid={pid} problems={problems} />}</aside>
          <Resizer dir="x" onDrag={(d, s) => { if (s) start.current.sideW = pc(pid).sideW; else upd(pid, (p) => ({ ...p, sideW: Math.max(180, Math.min(560, start.current.sideW + d)) })) }} />
        </>
      )}
      <div className="editor" style={{ gridTemplateRows: !c.termOpen ? 'minmax(0,1fr)' : c.panelMax ? '0 0 minmax(0,1fr)' : `minmax(0,1fr) 4px ${c.termH}px` }}>
        <div className="groups" ref={groups}>
          {[c.split && c.splitLeft ? 'other' : 'main', c.split ? (c.splitLeft ? 'main' : 'other') : null].map((w, i) =>
            w && <Fragment key={i}>
              {i === 1 && <Resizer dir="x" onDrag={(d, s) => { if (s) start.current.splitW = pc(pid).splitW ?? 0.5; else upd(pid, (p) => ({ ...p, splitW: Math.max(0.15, Math.min(0.85, start.current.splitW + d / (groups.current?.clientWidth || 1))) })) }} />}
              <EditorGroup pid={pid} g={w === 'main' ? c : c.split!} live={w === 'main'} split={!!c.split} right={i === 1} loose={loose} errs={errPaths} onStatus={setStatus} flex={c.split ? (i ? 1 - (c.splitW ?? 0.5) : c.splitW ?? 0.5) : undefined} />
            </Fragment>)}
        </div>
        {c.termOpen && (
          <>
            <Resizer dir="y" onDrag={(d, s) => { if (s) start.current.termH = pc(pid).termH; else upd(pid, (p) => ({ ...p, panelMax: false, termH: Math.max(90, Math.min(700, start.current.termH - d)) })) }} />
            <Panel pid={pid} c={c} problems={problems} />
          </>
        )}
      </div>
      <footer className="cstatus">
        {!loose && <span className="sb remote shrink" title={projectOf(pid)?.path}><Ci name="remote" /><span className="sbt">{projectOf(pid)?.name}</span></span>}
        {st && <button className="sb shrink" title={t('Switch branch')} onClick={(e) => popAt(e.currentTarget, <BranchPop pid={treeOf(pid)?.[0] ?? pid} code={treeOf(pid)?.[1] ?? ''} />)}><Ci name="git-branch" /><span className="sbt">{st.branch}{st.dirty ? '*' : ''}</span></button>}
        {st && <button className="sb" disabled={syncing} title={t('Sync: {behind} to pull, {ahead} to push', { behind: st.behind, ahead: st.ahead })} onClick={sync}><Ci name="sync" className={syncing ? 'spin' : undefined} />{st.behind}↓ {st.ahead}↑</button>}
        {!loose && <button className="sb" title={kbd(t('Problems ⇧⌘M'))} onClick={() => togglePanel(pid, 'problems')}><Ci name="error" className="e" />{errors}<Ci name="warning" className="w" />{problems.filter((m) => m.severity === monaco.MarkerSeverity.Warning).length}</button>}
        {!loose && ports > 0 && <button className="sb" title={t('Ports')} onClick={() => togglePanel(pid, 'ports')}><Ci name="radio-tower" />{ports}</button>}
        <span className="grow" />
        {file && <button className="sb" title={t('Go to line')} disabled={loose} onClick={() => toggleQuickOpen(':')}>{t('Ln {line}, Col {col}', { line: status.line, col: status.col })}{status.sel ? ' ' + t('({n} selected)', { n: status.sel }) : ''}</button>}
        {file && <button className="sb" title={t('Select indentation')} onClick={(e) => indentMenu(e, tab.path)}>{status.spaces ? t('Spaces: {n}', { n: status.tabSize }) : t('Tab Size: {n}', { n: status.tabSize })}</button>}
        {file && <span className="sb">UTF-8</span>}
        {file && <button className="sb" title={t('Select end of line sequence')} onClick={(e) => eolMenu(e, tab.path)}>{status.eol}</button>}
        {file && <span className="sb"><FileIcon name={tab.path.split('/').pop()!} />{status.lang}</span>}
        {file && lsp.length > 0 && <button className="sb lsp" title={lsp.map(lspState).join('\n')} onClick={lspMenu}>{lsp.map((s, i) => <Fragment key={s.server}>{i > 0 && ' · '}<i className="dot" data-up={s.missing ? 'missing' : String(s.up)} />{serverName(s.server)}</Fragment>)}</button>}
      </footer>
      {quick && !loose && <QuickOpen pid={pid} />}
      <ThemePicker />
    </div>
  )
}
