import { useContext, useEffect, useRef, useState } from 'react'
import { call, slash, kbd } from '../api'
import { initVscode, monaco, setOpenEditor, setLastEditor, lastEditor, languageName } from './vscode'
import { animateFolds } from './foldAnim'
import { attachGutter } from './gutter'
import { Loader } from '../panes/AgentMark'
import { useCode, refs, adoptRef, openFile, clearReveal, save, isDirty, type Tab } from './codeStore'
import { editorPrefs } from './editorPrefs'
import { ImageView, MdView } from './Viewers'
import { get as appGet, SideCtx } from '../state/store'
import { t } from '../../shared/i18n'

export type Status = { line: number; col: number; sel: number; lang: string; langId: string; tabSize: number; spaces: boolean; eol: 'LF' | 'CRLF' }
export const NO_STATUS: Status = { line: 1, col: 1, sel: 0, lang: '', langId: '', tabSize: 2, spaces: true, eol: 'LF' }

/** Code is the focused side: moved from another one (Review's Code beside), it leaves the keyboard there. */
const focused = (side: number) => appGet().focus === side && (appGet().view === 'code' || appGet().view === 'files')

// Each file's scroll and cursor, kept here so they outlive the Code view while you're in a session.
const views = new Map<string, monaco.editor.ICodeEditorViewState | null>()

/**
 * One VS Code editor for the whole Code tab; switching tabs swaps its model and restores that file's
 * scroll and cursor. Diff tabs use a second, lazily created diff editor.
 */
export function EditorHost({ pid, tab, live, onStatus, diffRef, inline }: { pid: string; tab: Tab | null; live: boolean; onStatus: (s: Status) => void; diffRef: React.MutableRefObject<monaco.editor.IStandaloneDiffEditor | null>; inline: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  const diffHost = useRef<HTMLDivElement>(null)
  const ed = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const diff = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const shown = useRef<string | null>(null)
  const disposeGutter = useRef<() => void>(() => {})
  const temps = useRef<monaco.editor.ITextModel[]>([]) // the diff's read-only sides; the editable side is the file's own model
  const [ready, setReady] = useState(false)
  const models = useCode((s) => s.modelsRev) // re-run when a file's model finishes loading
  const reveal = useCode((s) => s.reveal)
  const side = useContext(SideCtx)

  useEffect(() => {
    let disposed = false
    initVscode().then(() => {
      if (disposed || !host.current) return
      const e = monaco.editor.create(host.current, { model: null, automaticLayout: true })
      ed.current = e
      animateFolds(e)
      let last = ''
      const report = () => {
        const s = e.getSelection()
        const m = e.getModel()
        if (s && m) {
          const o = m.getOptions()
          const st: Status = { line: s.positionLineNumber, col: s.positionColumn, sel: m.getValueInRange(s).length, lang: languageName(m.getLanguageId()), langId: m.getLanguageId(), tabSize: o.tabSize, spaces: o.insertSpaces, eol: m.getEOL() === '\r\n' ? 'CRLF' : 'LF' }
          const key = JSON.stringify(st)
          if (key !== last) (last = key), onStatus(st) // typing fires both a content and a cursor event: one re-render
        }
      }
      e.onDidChangeCursorSelection(report)
      e.onDidChangeModel(report)
      e.onDidChangeModelOptions(report) // indent
      e.onDidChangeModelLanguage(report)
      e.onDidChangeModelContent(report) // line endings
      const detach = attachGutter(e, pid)
      disposeGutter.current = detach
      // Go to definition, references and links into other files land in our tabs (the last focused editor's, with Code on both sides).
      const open: Parameters<typeof setOpenEditor>[0] = async (modelRef, options) => {
        const path = slash(modelRef.object.textEditorModel.uri.fsPath)
        const ref = adoptRef(pid, path, modelRef as any)
        if (shown.current) views.set(shown.current, e.saveViewState())
        e.setModel(ref.object.textEditorModel)
        shown.current = path
        const sel = (options as any)?.selection
        await openFile(pid, path, { preview: true, line: sel?.startLineNumber, col: sel?.startColumn })
        return e
      }
      setOpenEditor(open)
      setLastEditor(e)
      e.onDidFocusEditorWidget(() => (setOpenEditor(open), setLastEditor(e)))
      // auto save "when the editor loses focus": leaving the editor, or switching it to another file
      const autoSave = (path?: string | null) => void (path && editorPrefs().autoSave === 'onFocusChange' && isDirty(path) && save(path, true))
      e.onDidBlurEditorText(() => autoSave(shown.current))
      e.onDidChangeModel((ev) => autoSave(ev.oldModelUrl && slash(ev.oldModelUrl.fsPath)))
      setReady(true)
    })
    return () => {
      disposed = true
      disposeGutter.current()
      if (ed.current && lastEditor() === ed.current) setLastEditor(null)
      setReady(false) // the next editor re-runs "show the active tab"
      if (shown.current && ed.current) views.set(shown.current, ed.current.saveViewState())
      ed.current?.dispose()
      diff.current?.dispose()
      temps.current.forEach((m) => m.dispose())
      temps.current = []
      ed.current = null
      diff.current = diffRef.current = null
    }
  }, [pid])

  useEffect(() => diff.current?.updateOptions({ renderSideBySide: !inline }), [inline])

  // show the active tab
  useEffect(() => {
    const e = ed.current
    if (!ready || !e || !tab) return
    if (tab.kind === 'image') return
    const ref = refs.get(tab.path)
    if (!ref && tab.kind !== 'commit') return
    if (tab.kind === 'md') return
    if (tab.kind === 'file' && ref) {
      const model = ref.object.textEditorModel
      if (e.getModel() !== model) {
        if (shown.current) views.set(shown.current, e.saveViewState())
        e.setModel(model)
        const v = views.get(tab.path)
        if (v) e.restoreViewState(v)
      }
      shown.current = tab.path
      if (live && focused(side) && !useCode.getState().quiet) e.focus()
      useCode.setState({ quiet: false })
    } else {
      let cancelled = false
      // working copy: HEAD against your file · commit: its parent against it, both read-only · compare: another file (as it is on disk) against this one
      const sides = tab.kind === 'commit' ? [call('git:show', pid, tab.path, `${tab.ref}^`), call('git:show', pid, tab.path, tab.ref!)]
        : tab.kind === 'compare' ? [window.tg.call('fsp:read', tab.ref!).then((r) => (r.ok ? new TextDecoder().decode(r.value) : ''))]
        : [call('git:head', pid, tab.path)]
      Promise.all(sides).then(([before, after]) => {
        if (cancelled || !diffHost.current) return
        diff.current ??= diffRef.current = monaco.editor.createDiffEditor(diffHost.current, { automaticLayout: true, renderSideBySide: !inline, originalEditable: false, minimap: { enabled: false } })
        diff.current.updateOptions({ readOnly: tab.kind === 'commit' })
        const uri = (side: string) => monaco.Uri.file(tab.kind === 'compare' && side === 'before' ? tab.ref! : tab.path).with({ scheme: 'git-view', query: `${side}-${Date.now()}` }) // keeps the extension, so the language
        const original = monaco.editor.createModel(before, undefined, uri('before'))
        const modified = tab.kind === 'commit' ? monaco.editor.createModel(after, undefined, uri('after')) : ref!.object.textEditorModel
        if (!modified) {
          original.dispose()
          return
        }
        const old = temps.current
        temps.current = tab.kind === 'commit' ? [original, modified] : [original]
        diff.current.setModel({ original, modified })
        old.forEach((m) => m.dispose())
      })
      return () => {
        cancelled = true
      }
    }
  }, [ready, tab?.key, models])

  // jump to a line (search results, quick open :42, definitions)
  useEffect(() => {
    const e = ed.current
    if (!ready || !e || !live || !reveal || !tab || reveal.path !== tab.path || tab.kind !== 'file') return
    if (e.getModel() !== refs.get(tab.path)?.object.textEditorModel) return
    e.setPosition({ lineNumber: reveal.line, column: reveal.col })
    e.revealLineInCenterIfOutsideViewport(reveal.line)
    if (focused(side)) e.focus()
    clearReveal()
  }, [ready, reveal, tab?.key, models, live])

  const isDiff = tab?.kind === 'diff' || tab?.kind === 'commit' || tab?.kind === 'compare'
  return (
    <div className="monaco-host">
      <div ref={host} className="mh" style={{ display: tab?.kind === 'file' ? 'block' : 'none' }} />
      <div ref={diffHost} className="mh" style={{ display: isDiff ? 'block' : 'none' }} />
      {tab?.kind === 'image' && <ImageView key={tab.path} path={tab.path} />}
      {tab?.kind === 'md' && ready && refs.has(tab.path) && <MdView key={tab.path} pid={pid} path={tab.path} />}
      {!tab && (
        <div className="empty">
          <div className="hints">
            <span><kbd>{kbd('⌘P')}</kbd> {t('go to file')}</span>
            <span><kbd>{kbd('⌘⇧F')}</kbd> {t('search in files')}</span>
            <span><kbd>F12</kbd> {t('go to definition')} · <kbd>⇧F12</kbd> {t('references')} · <kbd>F2</kbd> {t('rename')}</span>
            <span><kbd>{kbd('⌘B')}</kbd> {t('sidebar')} · <kbd>{kbd('⌘J', 'panel')}</kbd> terminal · <kbd>F1</kbd> {t('all editor commands')}</span>
            <span><kbd>{kbd('⌘S')}</kbd> {t('save')} · <kbd>{kbd('⌘⌥S')}</kbd> {t('save all')} · <kbd>{kbd('⌘W')}</kbd> {t('close tab')} · <kbd>{kbd('⌘⇧T')}</kbd> {t('reopen')}</span>
          </div>
        </div>
      )}
      {tab && !ready && <div className="empty"><Loader label={t('those guys are setting up your editor')} /></div>}
    </div>
  )
}
