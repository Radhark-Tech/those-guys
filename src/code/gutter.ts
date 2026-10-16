import { call } from '../api'
import { monaco, initVscode } from './vscode'
import { useCode, openFile } from './codeStore'
import { applyHunk, revertEdit, type Hunk } from './hunk'
import { openMenu } from '../ui'
import { refreshGit } from '../state/actions'
import { toast } from '../state/store'
import { t } from '../../shared/i18n'
import { getService, IEditorWorkerService } from '@codingame/monaco-vscode-api/services'

const rangeOf = (r: ReturnType<typeof revertEdit>) => [r.startLineNumber, r.startColumn, r.endLineNumber, r.endColumn] as const

/**
 * Change bars in the editor's gutter: the file against its staged copy (HEAD where nothing is staged), as in VS Code.
 * Untracked and ignored files read as empty there, so they get none. Returns the way to detach.
 */
export function attachGutter(e: monaco.editor.IStandaloneCodeEditor, pid: string): () => void {
  const bars = e.createDecorationsCollection()
  let orig: monaco.editor.ITextModel | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let run = 0
  let index = ''
  let changes: Hunk[] = []
  const drop = () => (orig?.dispose(), (orig = null))
  const refresh = async () => {
    const model = e.getModel()
    const n = ++run
    if (!model || model.uri.scheme !== 'file') return bars.clear()
    const text = await call('git:show', pid, model.uri.fsPath, '').catch(() => '')
    if (n !== run) return
    if (!text) return (changes = []), bars.clear()
    index = text
    if (orig) orig.setValue(text)
    else orig = monaco.editor.createModel(text, 'plaintext', model.uri.with({ scheme: 'git-view', query: `index-${Date.now()}` }))
    await initVscode()
    const diff = await (await getService(IEditorWorkerService)).computeDirtyDiff(orig.uri as any, model.uri as any, false)
    if (n !== run) return
    changes = (diff ?? []) as Hunk[]
    bars.set(
      changes.map((c) => {
        const del = c.modifiedEndLineNumber === 0
        const line = Math.max(1, c.modifiedStartLineNumber)
        return { range: new monaco.Range(line, 1, del ? line : c.modifiedEndLineNumber, 1), options: { isWholeLine: true, linesDecorationsClassName: del ? 'qd-del' : c.originalEndLineNumber === 0 ? 'qd-add' : 'qd-mod' } }
      }),
    )
  }
  // click a bar: revert it, stage it, or see the diff
  const click = e.onMouseDown((ev) => {
    const model = e.getModel()
    const line = ev.target.position?.lineNumber
    if (!model || !line || ev.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS) return
    const c = changes.find((h) => (h.modifiedEndLineNumber === 0 ? Math.max(1, h.modifiedStartLineNumber) === line : line >= h.modifiedStartLineNumber && line <= h.modifiedEndLineNumber))
    if (!c) return
    openMenu(ev.event.posx, ev.event.posy, [
      {
        label: t('Revert change'),
        onClick: () => {
          const r = revertEdit(index, c, model.getLineCount(), (l) => model.getLineMaxColumn(l))
          model.pushEditOperations([], [{ range: new monaco.Range(...rangeOf(r)), text: r.text }], () => null)
          void refresh()
        },
      },
      {
        label: t('Stage change'),
        onClick: async () => {
          const err = await call('git:stageContent', pid, model.uri.fsPath, applyHunk(index, model.getValue(), c))
          if (err) toast(err)
          await refresh()
          refreshGit()
        },
      },
      { label: t('Open changes'), onClick: () => void openFile(pid, model.uri.fsPath, { kind: 'diff' }) },
    ])
  })
  const later = () => (clearTimeout(timer), (timer = setTimeout(refresh, 300)))
  const subs = [click, e.onDidChangeModel(() => (drop(), refresh())), e.onDidChangeModelContent(later)]
  const unsub = useCode.subscribe((s, p) => (s.treeRev !== p.treeRev || s.dirty !== p.dirty) && later()) // disk and git changes, saves
  refresh()
  return () => {
    clearTimeout(timer)
    run++
    subs.forEach((s) => s.dispose())
    unsub()
    bars.clear()
    drop()
  }
}
