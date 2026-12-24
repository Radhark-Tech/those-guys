import { useRef } from 'react'
import { create } from 'zustand'
import { toast, get as appGet, useVisible } from '../state/store'
import { confirmDlg, setUnsavedCheck } from '../ui'
import { initVscode, createModelReference, monaco, fsProvider, lastEditor } from './vscode'
import { editorPrefs } from './editorPrefs'
import { ensureLanguageClient } from './lsp'
import { lintFile, clearLint } from './lint'
import { FILES, treeOf, type Project } from '../../shared/types'
import { errText } from '../api'
import { t } from '../../shared/i18n'
import { onProjectClose } from './lifecycle'

export interface Tab {
  key: string // `${kind}:${path}`, commits `commit:${ref}:${path}`
  kind: 'file' | 'diff' | 'image' | 'md' | 'commit' | 'compare' // md is the rendered preview; commit a file's change in one commit; compare another file against this one
  path: string
  ref?: string // the commit, for kind 'commit'; the left file, for 'compare'
  preview: boolean // italic tab that the next single-click replaces
}
export interface Group {
  tabs: Tab[]
  active: string | null
}
/** A Code panel terminal: its shell, and the command it was started with (a package.json script). */
export interface Term {
  id: string
  cmd?: string
}
export interface ProjectCode {
  tabs: Tab[] // the focused group; the other (split) stays out of the way of everything that works on "the tabs"
  active: string | null
  split?: Group | null // the unfocused group, when the editor is split
  splitLeft?: boolean // it is drawn on the left
  splitW?: number // the left group's share of the width (the sash), 0.5 unset
  side: 'files' | 'search' | 'git' | null
  sideW: number
  termH: number
  termOpen: boolean // the bottom panel is open
  panel: 'term' | 'problems' | 'output' | 'ports' // which one it shows
  panelMax?: boolean // the panel fills the editor area
  terms?: Term[][] // the panel's terminals: groups, each split side by side
  termAt?: string // the focused terminal's pty id
  expanded: Record<string, boolean>
  showAll?: boolean // Explorer lists excluded folders too
  secs?: Record<string, boolean> // Explorer sections opened (true) or folded (false); unset: SECS
  closed: Tab[] // for ⌘⇧T
}
interface CodeState {
  byProject: Record<string, ProjectCode>
  dirty: Record<string, boolean> // by absolute path
  stale: Record<string, boolean> // changed on disk while you had edits
  treeRev: Record<string, number> // by project: bumps when its files change on disk; its open folders re-list (not every kept Code's)
  modelsRev: number // bumps when a file's model finishes loading; the editor shows it then
  reveal: { path: string; line: number; col: number } | null
  quickOpen: boolean
  quickText: string // what the palette opens with: '>' for commands
  cursor: Record<string, number> // the cursor's line in each file the focused editor showed, for the Outline
  clip: { items: { path: string; dir: boolean }[]; cut: boolean } | null // Explorer ⌘C / ⌘X
  quiet: boolean // the tab just opened leaves the keyboard where it is (an Explorer single-click)
}

export const useCode = create<CodeState>(() => ({ byProject: {}, dirty: {}, stale: {}, treeRev: {}, modelsRev: 0, reveal: null, quickOpen: false, quickText: '', cursor: {}, clip: null, quiet: false }))
const get = useCode.getState
const set = useCode.setState

/* ---------- VS Code text models: one reference per open file, so undo, dirty state and saving are VS Code's ---------- */

export type ModelRef = Awaited<ReturnType<typeof createModelReference>>
export const refs = new Map<string, ModelRef>()

/** Take ownership of a model reference for a path (or drop a duplicate). Wires dirty state and language servers. */
export function adoptRef(pid: string, path: string, ref: ModelRef) {
  if (refs.has(path)) {
    ref.dispose()
    return refs.get(path)!
  }
  refs.set(path, ref)
  set({ modelsRev: get().modelsRev + 1 })
  const m = ref.object
  m.onDidChangeDirty(() => set({ dirty: { ...get().dirty, [path]: m.isDirty() } }))
  // typing into a preview tab keeps it, like VS Code
  let timer: ReturnType<typeof setTimeout>
  m.textEditorModel?.onDidChangeContent(() => {
    const t = pc(pid).tabs.find((x) => x.path === path && x.preview)
    if (t) pinTab(pid, t.key)
    clearTimeout(timer)
    if (editorPrefs().autoSave === 'afterDelay') timer = setTimeout(() => isDirty(path) && save(path, true), 1000) // files.autoSaveDelay
  })
  const lang = m.textEditorModel?.getLanguageId()
  if (lang && pid !== FILES) ensureLanguageClient(pid, lang).catch(() => {}) // a server rooted at ~ would index all of it
  lintFile(path, pid)
  return ref
}

/** Tabs showing a file across all projects: its model is shared, so it goes only with the last one. */
const tabsOn = (path: string) => Object.values(get().byProject).reduce((n, p) => n + allTabs(p).filter((t) => t.path === path).length, 0)
/** Both groups' tabs. */
export const allTabs = (p?: ProjectCode) => [...(p?.tabs ?? []), ...(p?.split?.tabs ?? [])]
/** An emptied group goes away: the other one takes over. */
const collapse = (p: ProjectCode): ProjectCode => (!p.split ? p : !p.split.tabs.length ? { ...p, split: null, splitLeft: false } : !p.tabs.length ? { ...p, ...p.split, split: null, splitLeft: false } : p)

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i
const MD = /\.(md|markdown|mdx)$/i
export const isImage = (path: string) => IMAGE.test(path)
export const isMd = (path: string) => MD.test(path)
/** Tabs that show a text model (images read the file themselves, commits read git). */
const needsModel = (kind: Tab['kind']) => kind !== 'image' && kind !== 'commit'

async function ensureModel(pid: string, path: string): Promise<boolean> {
  if (refs.has(path)) return true
  await initVscode()
  try {
    adoptRef(pid, path, await createModelReference(monaco.Uri.file(path)))
    return true
  } catch (e: any) {
    toast(e?.message ?? t('Could not open that file'))
    return false
  }
}

/* ---------- per-project layout, remembered across restarts ---------- */

const blank = (): ProjectCode => ({ tabs: [], active: null, side: 'files', sideW: 260, termH: 200, termOpen: true, panel: 'term', expanded: {}, closed: [] })
const LS = (pid: string) => `tg.code.${pid}`

export function pc(pid: string): ProjectCode {
  let p = get().byProject[pid]
  if (!p) {
    try {
      p = { ...blank(), ...JSON.parse(localStorage.getItem(LS(pid)) ?? '{}'), closed: [] }
    } catch {
      p = blank()
    }
    set({ byProject: { ...get().byProject, [pid]: p } })
    // tabs restored from last time need their models
    const restored = allTabs(p)
    Promise.all(restored.map((t) => !needsModel(t.kind) || ensureModel(pid, t.path))).then((oks) => {
      const bad = restored.filter((_, i) => !oks[i]).map((t) => t.key)
      const drop = (g: Group): Group => ({ tabs: g.tabs.filter((t) => !bad.includes(t.key)), active: bad.includes(g.active ?? '') ? g.tabs.find((t) => !bad.includes(t.key))?.key ?? null : g.active })
      if (bad.length) upd(pid, (c) => collapse({ ...c, ...drop(c), split: c.split && drop(c.split) }))
    })
  }
  return p
}

export function upd(pid: string, f: (p: ProjectCode) => ProjectCode) {
  const next = f(pc(pid))
  set({ byProject: { ...get().byProject, [pid]: next } })
  try {
    const { closed: _c, ...keep } = next
    localStorage.setItem(LS(pid), JSON.stringify(keep))
  } catch {}
}

/** PR checkouts and worktrees Code can open like projects, by pr: id (prPid) or wt: id (treePid); Review fills it from the PR's checkout, App from the side's worktree. Kept as Projects so selectors get the same object. */
export const prDirs = new Map<string, Project>()
const projectDisposers = new Set<(pid: string) => void>()
/** Lets Code release resources it owns without making the state store import the Code view. */
export const onProjectDispose = (f: (pid: string) => void) => (projectDisposers.add(f), () => projectDisposers.delete(f))

export function setPrDir(pid: string, dir: string) {
  if (prDirs.get(pid)?.path === dir) return
  const tree = treeOf(pid) // one of a project's worktrees, named after its folder
  const [, repo, n] = pid.match(/^pr:(.+)#(\d+)$/) ?? []
  const name = tree ? `${appGet().projects.find((p) => p.id === tree[0])?.name ?? ''} · ${dir.split(/[\\/]/).pop()}` : t('{repo} · PR #{n} checkout', { repo: repo.split('/')[1], n })
  prDirs.set(pid, { id: pid, path: dir, name, color: '' })
}
/** A project, or a PR checkout opened as one. */
export const projectOf = (pid: string) => prDirs.get(pid) ?? appGet().projects.find((p) => p.id === pid)
export const pathOf = (pid: string) => projectOf(pid)?.path

const tabKey = (kind: Tab['kind'], path: string, ref?: string) => (ref ? `${kind}:${ref}:${path}` : `${kind}:${path}`)
export const rel = (pid: string, path: string) => {
  const root = pathOf(pid) ?? ''
  return path.startsWith(root + '/') ? path.slice(root.length + 1) : path
}
export const abs = (pid: string, relPath: string) => `${pathOf(pid)}/${relPath}`

/* ---------- tabs ---------- */

/** A binary or huge file freezes the editor: ask first. A probe that fails lets the open fail on its own. */
const HUGE = 20 * 1024 * 1024
async function okToOpen(path: string): Promise<boolean> {
  const r = await window.tg.call('fsp:probe', path).catch(() => null)
  if (!r?.ok || (!r.value.binary && r.value.size <= HUGE)) return true
  // ponytail: Cancel and Esc leave this pending, which only costs the closure
  return new Promise((yes) =>
    confirmDlg({ title: t('Open {name} anyway?', { name: path.split('/').pop()! }), body: r.value.binary ? t('It looks like a binary file.') : t('It is over 20 MB.'), yes: t('Open anyway'), onYes: () => yes(true) }),
  )
}

/**
 * Open a file: images in the image viewer, Markdown rendered, the rest in the editor (`kind` overrides).
 * A preview tab is replaced by the next preview; editing or double-click keeps it.
 */
const kindOf = (path: string, o: { kind?: Tab['kind']; line?: number }): Tab['kind'] => o.kind ?? (isImage(path) ? 'image' : isMd(path) && !o.line ? 'md' : 'file')
export async function openFile(pid: string, path: string, o: { probed?: boolean; preview?: boolean; focus?: boolean; line?: number; col?: number; kind?: Tab['kind']; ref?: string } = {}) {
  const kind = kindOf(path, o)
  if (!o.probed && kind === 'file' && !refs.has(path) && !(await okToOpen(path))) return
  if (needsModel(kind) && !(await ensureModel(pid, path))) return
  const key = tabKey(kind, path, o.ref)
  set({ quiet: o.focus === false && pc(pid).active !== key })
  upd(pid, (p) => {
    const existing = p.tabs.find((t) => t.key === key)
    let tabs = p.tabs
    if (existing) {
      if (!o.preview && existing.preview) tabs = tabs.map((t) => (t.key === key ? { ...t, preview: false } : t))
    } else {
      const tab: Tab = { key, kind, path, preview: !!o.preview, ...(o.ref ? { ref: o.ref } : {}) }
      const pi = tabs.findIndex((t) => t.preview)
      if (o.preview && pi >= 0) {
        const replaced = tabs[pi]
        tabs = tabs.map((t, i) => (i === pi ? tab : t))
        queueMicrotask(() => !tabsOn(replaced.path) && dropModel(replaced.path))
      } else {
        const ai = tabs.findIndex((t) => t.key === p.active)
        tabs = [...tabs.slice(0, ai + 1), tab, ...tabs.slice(ai + 1)]
      }
    }
    return { ...p, tabs, active: key }
  })
  if (o.line) set({ reveal: { path, line: o.line, col: o.col ?? 1 } })
  if (kind === 'file' || kind === 'md' || kind === 'image') addRecent(pid, path)
}

/** Files opened lately in a project, newest first, for ⌘P. */
const RECENT = (pid: string) => `tg.code.recent.${pid}`
export const recentFiles = (pid: string): string[] => { try { return JSON.parse(localStorage.getItem(RECENT(pid)) ?? '[]') } catch { return [] } }
const addRecent = (pid: string, path: string) => localStorage.setItem(RECENT(pid), JSON.stringify([path, ...recentFiles(pid).filter((x) => x !== path)].slice(0, 30)))

/** Move a tab to sit before another (drag and drop). */
export function moveTab<T extends { key: string }>(tabs: T[], from: string, to: string): T[] {
  const moving = tabs.find((x) => x.key === from)
  if (!moving || from === to || !tabs.some((x) => x.key === to)) return tabs
  const rest = tabs.filter((x) => x.key !== from)
  rest.splice(rest.findIndex((x) => x.key === to), 0, moving)
  return rest
}
export const reorderTabs = (pid: string, from: string, to: string) =>
  upd(pid, (p) => (p.tabs.some((t) => t.key === from) ? { ...p, tabs: moveTab(p.tabs, from, to) } : p.split ? { ...p, split: { ...p.split, tabs: moveTab(p.split.tabs, from, to) } } : p))

/** Swap which group has the keyboard: the focused one is always `tabs`/`active`, so the rest of the store needs no idea of groups. */
export const focusGroup = (pid: string) => upd(pid, (p) => (p.split ? { ...p, tabs: p.split.tabs, active: p.split.active, split: { tabs: p.tabs, active: p.active }, splitLeft: !p.splitLeft } : p))

/** One group again: the other group's tabs join the focused one's (a file open in both keeps one tab). */
export const joinGroups = (pid: string) => upd(pid, (p) => (p.split ? { ...p, tabs: [...p.tabs, ...p.split.tabs.filter((t) => !p.tabs.some((x) => x.key === t.key))], split: null, splitLeft: false } : p))

/** Open in the other group, splitting first (to the right, or `left`) when there is only one. */
export async function openToSide(pid: string, path: string, o: Parameters<typeof openFile>[2] = {}, left = false) {
  // asked before the split exists: a declined open must not leave an empty group
  if (kindOf(path, o) === 'file' && !refs.has(path) && !(await okToOpen(path))) return
  const p = pc(pid) // after the dialog: tabs may have changed meanwhile
  o = { ...o, probed: true }
  if (p.split) focusGroup(pid)
  else if (p.tabs.length) upd(pid, (c) => ({ ...c, split: { tabs: c.tabs, active: c.active }, splitLeft: !left, tabs: [], active: null }))
  await openFile(pid, path, o)
  upd(pid, collapse) // the open was cancelled: no empty group
}

/** A group without one tab; the active one passes to its neighbour. */
const without = (g: Group, key: string): Group => {
  const i = g.tabs.findIndex((t) => t.key === key)
  const tabs = g.tabs.filter((t) => t.key !== key)
  return { tabs, active: g.active === key ? (tabs[i] ?? tabs[i - 1])?.key ?? null : g.active }
}

/** Drag a tab into the other group (before another tab, or at the end); that group gets focus. */
export function moveToGroup(pid: string, key: string, before?: string) {
  upd(pid, (p) => {
    const s = p.split
    const inMain = p.tabs.some((t) => t.key === key)
    const src = inMain ? p : s
    const tab = src?.tabs.find((t) => t.key === key)
    if (!s || !src || !tab) return p
    const dst = inMain ? s : p
    const tabs = dst.tabs.filter((t) => t.key !== key)
    const at = before ? tabs.findIndex((t) => t.key === before) : -1
    tabs.splice(at < 0 ? tabs.length : at, 0, { ...tab, preview: false })
    return collapse({ ...p, tabs, active: key, split: without(src, key), splitLeft: inMain ? !p.splitLeft : p.splitLeft })
  })
}

/** A tab dropped on an edge of the only group becomes a new group on that side, with focus. */
export const splitOff = (p: ProjectCode, key: string, left: boolean): ProjectCode => {
  const tab = p.tabs.find((t) => t.key === key)
  return p.split || !tab || p.tabs.length < 2 ? p : { ...p, tabs: [{ ...tab, preview: false }], active: key, split: without(p, key), splitLeft: !left }
}

/** The tab being dragged (from a tab strip or Open Editors), for a group to take. */
export const dragTab = { pid: '', key: '' }
/** File rows (Explorer, Search, Source Control) drag their absolute paths as JSON under this type; an editor group opens them. */
export const OPEN_MIME = 'application/x-tg-open'
export const dragFiles = (e: { dataTransfer: DataTransfer }, paths: string[]) => e.dataTransfer.setData(OPEN_MIME, JSON.stringify(paths))

/** Show a file or folder in the Explorer: open the side view, unfold its parents (and the folder itself) and scroll to it. */
export function revealInExplorer(pid: string, path: string, dir = false) {
  const root = pathOf(pid)
  if (!root || !path.startsWith(root + '/')) return
  const parts = path.slice(root.length + 1).split('/')
  const dirs = parts.slice(0, dir ? undefined : -1).map((_, i) => `${root}/${parts.slice(0, i + 1).join('/')}`)
  upd(pid, (c) => (c.side === 'files' && secOpen(c, 'tree') && dirs.every((d) => c.expanded[d]) ? c : { ...c, side: 'files', secs: { ...c.secs, tree: true }, expanded: { ...c.expanded, ...Object.fromEntries(dirs.map((d) => [d, true])) } }))
  setTimeout(() => document.querySelector(`.side .fl[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'nearest' }), 120)
}

/** Explorer sections and whether they start open. */
export const SECS = { open: true, tree: true, outline: true, timeline: false } as const
export const secOpen = (p: ProjectCode | undefined, id: keyof typeof SECS) => p?.secs?.[id] ?? SECS[id]
export const toggleSec = (pid: string, id: keyof typeof SECS, open = !secOpen(pc(pid), id)) => upd(pid, (p) => ({ ...p, secs: { ...p.secs, [id]: open } }))
/** The activity bar's Outline: the Explorer with its Outline section open and in view. */
export function showOutline(pid: string) {
  upd(pid, (p) => ({ ...p, side: 'files', secs: { ...p.secs, outline: true } }))
  setTimeout(() => document.querySelector('.explorer .sec[data-sec="outline"]')?.scrollIntoView({ block: 'nearest' }), 60)
}

/** Open the bottom panel on a view, or close it when that view is already showing. */
export const togglePanel = (pid: string, panel: ProjectCode['panel']) => upd(pid, (p) => (p.termOpen && p.panel === panel ? { ...p, termOpen: false } : { ...p, termOpen: true, panel }))

/** The file an open tab shows. */
export const tabPath = (pid: string, key: string | null | undefined) => pc(pid).tabs.find((t) => t.key === key)?.path

export const pinTab = (pid: string, key: string) => upd(pid, (p) => ({ ...p, tabs: p.tabs.map((t) => (t.key === key ? { ...t, preview: false } : t)) }))

export const isDirty = (path: string) => !!refs.get(path)?.object.isDirty()

/** Settings › Editor's save steps, VS Code's order: trim trailing whitespace, final newline, then format (needs an editor on the file). */
async function beforeSave(m: monaco.editor.ITextModel) {
  const p = editorPrefs()
  const edits: monaco.editor.IIdentifiedSingleEditOperation[] = []
  if (p.trimTrailingWhitespace)
    for (let i = 1; i <= m.getLineCount(); i++) {
      const s = m.getLineContent(i)
      const n = s.replace(/[ \t]+$/, '').length
      if (n < s.length) edits.push({ range: { startLineNumber: i, startColumn: n + 1, endLineNumber: i, endColumn: s.length + 1 }, text: '' })
    }
  const last = m.getLineCount()
  if (p.insertFinalNewline && m.getLineLength(last)) edits.push({ range: { startLineNumber: last, startColumn: m.getLineMaxColumn(last), endLineNumber: last, endColumn: m.getLineMaxColumn(last) }, text: m.getEOL() })
  if (edits.length) m.pushEditOperations(null, edits, () => null)
  const ed = lastEditor()
  if (p.formatOnSave && ed?.getModel() === m) await ed.getAction('editor.action.formatDocument')?.run().catch(() => {})
}

/** Save a file; `auto` (auto save) skips the save steps, like VS Code, so they don't fight your typing. */
export async function save(path: string, auto = false): Promise<boolean> {
  const ref = refs.get(path)
  if (!ref) return false
  try {
    const m = ref.object.textEditorModel
    if (!auto && m) await beforeSave(m)
    const ok = await ref.object.save()
    if (ok !== false) {
      set({ stale: { ...get().stale, [path]: false } })
      lintFile(path)
    }
    return ok !== false
  } catch (e: any) {
    toast(t('Could not save {name}: {error}', { name: path.split('/').pop()!, error: String(e?.message ?? e) }))
    return false
  }
}

/** Save these paths; the toast counts only what actually saved. True when all of them did. */
async function saveMany(paths: string[]): Promise<boolean> {
  const ok = (await Promise.all(paths.map((p) => save(p)))).filter(Boolean).length
  const files = (n: number) => (n === 1 ? t('1 file') : t('{n} files', { n }))
  if (paths.length) toast(ok === paths.length ? (ok === 1 ? t('Saved 1 file') : t('Saved {n} files', { n: ok })) : t('Saved {ok} of {files}; {failed} failed', { ok, files: files(paths.length), failed: paths.length - ok }))
  return ok === paths.length
}

export const saveAll = (pid: string) => {
  const project = get().byProject[pid]
  return project ? saveMany([...new Set(allTabs(project).map((t) => t.path))].filter(isDirty)) : Promise.resolve(true)
}
/** Every unsaved file in every project, for quitting. */
export const saveDirty = () => saveMany([...refs.keys()].filter(isDirty))

// a project you just said you trust: the servers and linters left out until now start for its open files
globalThis.addEventListener?.('tg-trusted', (e) => {
  for (const [pid, p] of Object.entries(get().byProject)) {
    if (pid !== (e as CustomEvent<string>).detail && treeOf(pid)?.[0] !== (e as CustomEvent<string>).detail) continue
    for (const { path } of allTabs(p)) {
      const lang = refs.get(path)?.object.textEditorModel?.getLanguageId()
      if (lang) (ensureLanguageClient(pid, lang).catch(() => {}), lintFile(path, pid))
    }
  }
})

/** Save and release a project's renderer-only editor state when the project leaves the workspace. */
export function disposeProjectCode(pid: string) {
  const project = get().byProject[pid]
  const paths = new Set(allTabs(project).map((tab) => tab.path))
  projectDisposers.forEach((f) => f(pid)) // while its layout is still there to read
  const byProject = { ...get().byProject }
  delete byProject[pid]
  set({ byProject })
  prDirs.delete(pid)
  for (const path of paths) if (tabsOn(path) === 0) dropModel(path)
  const dirty = { ...get().dirty }
  const stale = { ...get().stale }
  for (const path of paths) {
    if (!refs.has(path)) {
      delete dirty[path]
      delete stale[path]
    }
  }
  set({ dirty, stale })
}

onProjectClose(async (pid) => {
  const ok = await saveAll(pid)
  if (ok) disposeProjectCode(pid)
  return ok
})

function dropModel(path: string, discard = false) {
  const ref = refs.get(path)
  if (!ref) return
  if (discard && ref.object.isDirty()) void ref.object.revert()
  clearLint(path)
  ref.dispose()
  refs.delete(path)
  const dirty = { ...get().dirty }
  delete dirty[path]
  set({ dirty })
}

export function closeTab(pid: string, key: string, force = false) {
  const p = pc(pid)
  const tab = p.tabs.find((x) => x.key === key) ?? p.split?.tabs.find((x) => x.key === key)
  if (!tab) return
  const stillOpen = tabsOn(tab.path) > 1
  if (!force && !stillOpen && isDirty(tab.path)) {
    confirmDlg({ title: t('Discard changes to {name}?', { name: tab.path.split('/').pop()! }), body: t('Your edits are not saved.'), yes: t('Discard'), onYes: () => closeTab(pid, key, true) })
    return
  }
  upd(pid, (p) => {
    const cut = (g: Group): Group => {
      const i = g.tabs.findIndex((x) => x.key === key)
      const tabs = g.tabs.filter((x) => x.key !== key)
      return { tabs, active: g.active === key ? (tabs[i] ?? tabs[i - 1])?.key ?? null : g.active }
    }
    const inMain = p.tabs.some((x) => x.key === key)
    return collapse({ ...p, ...(inMain ? cut(p) : {}), split: !inMain && p.split ? cut(p.split) : p.split, closed: [...p.closed.slice(-19), tab] })
  })
  if (!stillOpen) dropModel(tab.path, force)
}

export function closeOthers(pid: string, key: string, onlyRight = false) {
  const p = pc(pid)
  const i = p.tabs.findIndex((t) => t.key === key)
  p.tabs.filter((t, j) => t.key !== key && (!onlyRight || j > i) && !isDirty(t.path)).forEach((t) => closeTab(pid, t.key))
}

export async function reopenClosed(pid: string) {
  const t = pc(pid).closed.at(-1)
  if (!t) return
  upd(pid, (p) => ({ ...p, closed: p.closed.slice(0, -1) }))
  await openFile(pid, t.path, { kind: t.kind, ref: t.ref })
}

/**
 * Rename a file or folder; its tabs follow it. A model can't change paths, so unsaved edits
 * under it are saved first (after asking) and the moved tabs reload from the new path.
 */
export async function renameFile(pid: string, from: string, to: string) {
  const moved = (p: string) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : null)
  const unsaved = [...refs.keys()].filter((p) => moved(p) && isDirty(p))
  const go = async () => {
    try {
      await window.tg.call('fs:rename', pid, from, to)
    } catch (e) {
      return toast(errText(e))
    }
    const models = new Map<string, { pid: string; path: string }>() // old path → where it went
    for (const id of Object.keys(get().byProject))
      upd(id, (p) => {
        const group = (g: Group): Group => {
          const keys = new Map<string, string>()
          const tabs = g.tabs.map((t) => {
            const to = t.kind === 'commit' ? null : moved(t.path) // a commit shows the file under its name back then
            const ref = (t.kind === 'compare' && moved(t.ref!)) || t.ref // a compare's left file moves too
            if (!to && ref === t.ref) return t
            const path = to ?? t.path
            if (to && needsModel(t.kind)) models.set(t.path, { pid: id, path })
            const key = tabKey(t.kind, path, ref)
            keys.set(t.key, key)
            return { ...t, path, key, ...(ref ? { ref } : {}) }
          })
          return { tabs: tabs.filter((t, i) => tabs.findIndex((x) => x.key === t.key) === i), active: keys.get(g.active ?? '') ?? g.active }
        }
        const expanded = Object.fromEntries(Object.entries(p.expanded).map(([k, v]) => [moved(k) ?? k, v]))
        return { ...p, ...group(p), split: p.split && group(p.split), expanded }
      })
    // the editor keeps showing the old model until the new one loads
    await Promise.all([...models].map(async ([old, m]) => (await ensureModel(m.pid, m.path), dropModel(old))))
    bumpTree(pid)
  }
  if (!unsaved.length) return go()
  confirmDlg({
    title: t('Save changes before renaming {name}?', { name: from.split('/').pop()! }),
    body: unsaved.length === 1 ? t('An open file has unsaved edits. They’re saved first, then renamed.') : t('{n} open files have unsaved edits. They’re saved first, then renamed.', { n: unsaved.length }),
    yes: t('Save and rename'),
    onYes: async () => {
      if (await saveMany(unsaved)) await go()
    },
  })
}

/** A free name for a copy in a folder, like VS Code: `a.ts` → `a copy.ts` → `a copy 2.ts`; a free name stays. */
export function copyName(name: string, dir: boolean, taken: Set<string>): string {
  const dot = dir ? -1 : name.lastIndexOf('.')
  let stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  while (taken.has(stem + ext)) {
    const m = stem.match(/^(.+ copy)(?: (\d+))?$/)
    stem = m ? `${m[1]} ${m[2] ? +m[2] + 1 : 2}` : `${stem} copy`
  }
  return stem + ext
}

export const setClip = (items: { path: string; dir: boolean }[], cut: boolean) => set({ clip: items.length ? { items, cut } : null })

/** Paste the Explorer's copied or cut files into a folder (a pasted item focused on itself goes beside it). Returns where they landed. */
export async function pasteFiles(pid: string, dir: string): Promise<string[]> {
  const clip = get().clip
  if (!clip) return []
  const parent = (p: string) => p.slice(0, p.lastIndexOf('/'))
  const names = new Map<string, Set<string>>()
  const out: string[] = []
  for (const { path: from, dir: isDir } of clip.items) {
    const into = dir === from ? parent(from) : dir
    if (into.startsWith(from + '/')) { toast(t('A folder cannot go inside itself')); continue }
    const name = from.slice(from.lastIndexOf('/') + 1)
    if (clip.cut) {
      if (parent(from) === into) continue
      await renameFile(pid, from, `${into}/${name}`)
      out.push(`${into}/${name}`)
      continue
    }
    try {
      if (!names.has(into)) names.set(into, new Set((await window.tg.call('fs:list', pid, into, true)).map((d) => d.name)))
      const taken = names.get(into)!
      const to = `${into}/${copyName(name, isDir, taken)}`
      await window.tg.call('fs:copy', pid, from, to)
      taken.add(to.slice(into.length + 1))
      out.push(to)
    } catch (e) {
      toast(errText(e))
    }
  }
  if (clip.cut) set({ clip: null }) // moved once, like VS Code
  bumpTree(pid)
  return out
}

/* ---------- disk changes: agents and shells edit files too ---------- */

export async function onDiskChange(pid: string, paths: string[]) {
  bumpTree(pid)
  fsProvider.fireChanges(paths)
  for (const path of paths) {
    const ref = refs.get(path)
    if (!ref) continue
    if (!ref.object.isDirty()) await ref.object.revert().catch(() => {}) // reload the clean copy
    else set({ stale: { ...get().stale, [path]: true } })
  }
}

export async function reloadFromDisk(path: string) {
  await refs.get(path)?.object.revert()
  set({ stale: { ...get().stale, [path]: false } })
}
export const keepMine = (path: string) => set({ stale: { ...get().stale, [path]: false } })

window.tg.on((ch, p) => {
  if (ch === 'fs:changed') onDiskChange(p.projectId, p.paths)
})

// Main asks about these on quit; a reload with unsaved files asks first (main shows the dialog).
useCode.subscribe((s, prev) => {
  if (s.dirty !== prev.dirty) window.tg.call('code:dirty', Object.keys(s.dirty).filter((k) => s.dirty[k]))
})
addEventListener('beforeunload', (e) => {
  if ([...refs.keys()].some(isDirty)) e.preventDefault()
})
// the desktop webview ignores beforeunload: its reloads ask through this (ui.tsx reloadApp)
setUnsavedCheck(() => [...refs.keys()].some(isDirty))

/** `toggleQuickOpen('>')` opens the palette on commands. */
export const toggleQuickOpen = (v?: boolean | string) => set({ quickOpen: typeof v === 'string' ? true : v ?? !get().quickOpen, quickText: typeof v === 'string' ? v : '' })

/** What the palette box means: `>` commands, `@` symbols in the file, `:42` a line, else files (`name:42` too). */
export function parsePalette(q: string): { mode: 'file' | 'cmd' | 'sym'; term: string; line?: number } {
  if (q.startsWith('>')) return { mode: 'cmd', term: q.slice(1).trim() }
  if (q.startsWith('@')) return { mode: 'sym', term: q.slice(1).trim() }
  const [term, lineStr] = q.split(':')
  return { mode: 'file', term, line: lineStr ? parseInt(lineStr, 10) || undefined : undefined }
}
export const clearReveal = () => set({ reveal: null })
/** The project's treeRev, held while its Code is kept behind another view: what reads it re-lists once it's shown again. */
export function useTreeRev(pid: string) {
  const rev = useCode((s) => s.treeRev[pid] ?? 0)
  const held = useRef(rev)
  if (useVisible()) held.current = rev
  return held.current
}
export const bumpTree = (pid: string) => set({ treeRev: { ...get().treeRev, [pid]: (get().treeRev[pid] ?? 0) + 1 } })
