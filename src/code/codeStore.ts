import { create } from 'zustand'
import { toast, get as appGet } from '../state/store'
import { confirmDlg, setUnsavedCheck } from '../ui'
import { initVscode, createModelReference, monaco, fsProvider } from './vscode'
import { ensureLanguageClient } from './lsp'
import { FILES, type Project } from '../../shared/types'
import { errText } from '../api'
import { t } from '../../shared/i18n'
import { onProjectClose } from './lifecycle'

export interface Tab {
  key: string // `${kind}:${path}`, commits `commit:${ref}:${path}`
  kind: 'file' | 'diff' | 'image' | 'md' | 'commit' // md is the rendered preview; commit a file's change in one commit
  path: string
  ref?: string // the commit, for kind 'commit'
  preview: boolean // italic tab that the next single-click replaces
}
export interface ProjectCode {
  tabs: Tab[]
  active: string | null
  side: 'files' | 'search' | 'git' | null
  sideW: number
  termH: number
  termOpen: boolean
  expanded: Record<string, boolean>
  changesOpen: boolean // the Changes list under the tree; folded by default
  closed: Tab[] // for ⌘⇧T
}
interface CodeState {
  byProject: Record<string, ProjectCode>
  dirty: Record<string, boolean> // by absolute path
  stale: Record<string, boolean> // changed on disk while you had edits
  treeRev: number // bumps when files change on disk; open folders re-list
  modelsRev: number // bumps when a file's model finishes loading; the editor shows it then
  reveal: { path: string; line: number; col: number } | null
  quickOpen: boolean
}

export const useCode = create<CodeState>(() => ({ byProject: {}, dirty: {}, stale: {}, treeRev: 0, modelsRev: 0, reveal: null, quickOpen: false }))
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
  m.textEditorModel?.onDidChangeContent(() => {
    const t = pc(pid).tabs.find((x) => x.path === path && x.preview)
    if (t) pinTab(pid, t.key)
  })
  const lang = m.textEditorModel?.getLanguageId()
  if (lang && pid !== FILES) ensureLanguageClient(pid, lang).catch(() => {}) // a server rooted at ~ would index all of it
  return ref
}

/** Tabs showing a file across all projects: its model is shared, so it goes only with the last one. */
const tabsOn = (path: string) => Object.values(get().byProject).reduce((n, p) => n + p.tabs.filter((t) => t.path === path).length, 0)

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

const blank = (): ProjectCode => ({ tabs: [], active: null, side: 'files', sideW: 260, termH: 200, termOpen: true, expanded: {}, changesOpen: false, closed: [] })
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
    const restored = p
    Promise.all(restored.tabs.map((t) => !needsModel(t.kind) || ensureModel(pid, t.path))).then((oks) => {
      const bad = restored.tabs.filter((_, i) => !oks[i]).map((t) => t.key)
      if (bad.length) upd(pid, (c) => ({ ...c, tabs: c.tabs.filter((t) => !bad.includes(t.key)), active: bad.includes(c.active ?? '') ? c.tabs[0]?.key ?? null : c.active }))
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

/** PR checkouts Code can open like projects, by pr: id (prPid); Review fills it from the PR's checkout. Kept as Projects so selectors get the same object. */
export const prDirs = new Map<string, Project>()
const projectDisposers = new Set<(pid: string) => void>()
/** Lets Code release resources it owns without making the state store import the Code view. */
export const onProjectDispose = (f: (pid: string) => void) => (projectDisposers.add(f), () => projectDisposers.delete(f))

export function setPrDir(pid: string, dir: string) {
  const [, repo, n] = pid.match(/^pr:(.+)#(\d+)$/)!
  if (prDirs.get(pid)?.path !== dir) prDirs.set(pid, { id: pid, path: dir, name: t('{repo} · PR #{n} checkout', { repo: repo.split('/')[1], n }), color: '' })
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

/**
 * Open a file: images in the image viewer, Markdown rendered, the rest in the editor (`kind` overrides).
 * A preview tab is replaced by the next preview; editing or double-click keeps it.
 */
export async function openFile(pid: string, path: string, o: { preview?: boolean; line?: number; col?: number; kind?: Tab['kind']; ref?: string } = {}) {
  const kind = o.kind ?? (isImage(path) ? 'image' : isMd(path) && !o.line ? 'md' : 'file')
  if (needsModel(kind) && !(await ensureModel(pid, path))) return
  const key = tabKey(kind, path, o.ref)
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
}

/** The file an open tab shows. */
export const tabPath = (pid: string, key: string | null | undefined) => pc(pid).tabs.find((t) => t.key === key)?.path

export const pinTab = (pid: string, key: string) => upd(pid, (p) => ({ ...p, tabs: p.tabs.map((t) => (t.key === key ? { ...t, preview: false } : t)) }))

export const isDirty = (path: string) => !!refs.get(path)?.object.isDirty()

export async function save(path: string): Promise<boolean> {
  const ref = refs.get(path)
  if (!ref) return false
  try {
    const ok = await ref.object.save()
    if (ok !== false) set({ stale: { ...get().stale, [path]: false } })
    return ok !== false
  } catch (e: any) {
    toast(t('Could not save {name}: {error}', { name: path.split('/').pop()!, error: String(e?.message ?? e) }))
    return false
  }
}

/** Save these paths; the toast counts only what actually saved. True when all of them did. */
async function saveMany(paths: string[]): Promise<boolean> {
  const ok = (await Promise.all(paths.map(save))).filter(Boolean).length
  const files = (n: number) => (n === 1 ? t('1 file') : t('{n} files', { n }))
  if (paths.length) toast(ok === paths.length ? (ok === 1 ? t('Saved 1 file') : t('Saved {n} files', { n: ok })) : t('Saved {ok} of {files}; {failed} failed', { ok, files: files(paths.length), failed: paths.length - ok }))
  return ok === paths.length
}

export const saveAll = (pid: string) => {
  const project = get().byProject[pid]
  return project ? saveMany([...new Set(project.tabs.map((t) => t.path))].filter(isDirty)) : Promise.resolve(true)
}
/** Every unsaved file in every project, for quitting. */
export const saveDirty = () => saveMany([...refs.keys()].filter(isDirty))

/** Save and release a project's renderer-only editor state when the project leaves the workspace. */
export function disposeProjectCode(pid: string) {
  const project = get().byProject[pid]
  const paths = new Set(project?.tabs.map((tab) => tab.path) ?? [])
  const byProject = { ...get().byProject }
  delete byProject[pid]
  set({ byProject })
  prDirs.delete(pid)
  projectDisposers.forEach((f) => f(pid))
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
  ref.dispose()
  refs.delete(path)
  const dirty = { ...get().dirty }
  delete dirty[path]
  set({ dirty })
}

export function closeTab(pid: string, key: string, force = false) {
  const p = pc(pid)
  const tab = p.tabs.find((x) => x.key === key)
  if (!tab) return
  const stillOpen = tabsOn(tab.path) > 1
  if (!force && !stillOpen && isDirty(tab.path)) {
    confirmDlg({ title: t('Discard changes to {name}?', { name: tab.path.split('/').pop()! }), body: t('Your edits are not saved.'), yes: t('Discard'), onYes: () => closeTab(pid, key, true) })
    return
  }
  upd(pid, (p) => {
    const i = p.tabs.findIndex((x) => x.key === key)
    const tabs = p.tabs.filter((x) => x.key !== key)
    const active = p.active === key ? (tabs[i] ?? tabs[i - 1])?.key ?? null : p.active
    return { ...p, tabs, active, closed: [...p.closed.slice(-19), tab] }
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
        const keys = new Map<string, string>()
        const tabs = p.tabs.map((t) => {
          const path = t.kind === 'commit' ? null : moved(t.path) // a commit shows the file under its name back then
          if (!path) return t
          if (needsModel(t.kind)) models.set(t.path, { pid: id, path })
          const key = tabKey(t.kind, path, t.ref)
          keys.set(t.key, key)
          return { ...t, path, key }
        })
        const expanded = Object.fromEntries(Object.entries(p.expanded).map(([k, v]) => [moved(k) ?? k, v]))
        return { ...p, tabs: tabs.filter((t, i) => tabs.findIndex((x) => x.key === t.key) === i), active: keys.get(p.active ?? '') ?? p.active, expanded }
      })
    // the editor keeps showing the old model until the new one loads
    await Promise.all([...models].map(async ([old, m]) => (await ensureModel(m.pid, m.path), dropModel(old))))
    bumpTree()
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

/* ---------- disk changes: agents and shells edit files too ---------- */

export async function onDiskChange(paths: string[]) {
  set({ treeRev: get().treeRev + 1 })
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
  if (ch === 'fs:changed') onDiskChange(p.paths)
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

export const toggleQuickOpen = (v?: boolean) => set({ quickOpen: v ?? !get().quickOpen })
export const clearReveal = () => set({ reveal: null })
export const bumpTree = () => set({ treeRev: get().treeRev + 1 })
