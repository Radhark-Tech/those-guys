import { useEffect, useState } from 'react'
import { monaco, initVscode } from './vscode'
import { openFile, rel, pathOf } from './codeStore'
import { FileIcon } from '../look'
import { toast } from '../state/store'
import { Ci, Ib, type CiName } from './Ci'
import { t } from '../../shared/i18n'

/** The language servers' errors and warnings for files under a project, live. */
export function useProblems(pid: string): monaco.editor.IMarker[] {
  const [list, setList] = useState<monaco.editor.IMarker[]>([])
  useEffect(() => {
    let off = { dispose() {} }
    let gone = false
    initVscode().then(() => {
      if (gone) return
      const root = pathOf(pid) + '/'
      const read = () => setList(monaco.editor.getModelMarkers({}).filter((m) => m.resource.scheme === 'file' && m.resource.fsPath.startsWith(root) && m.severity >= monaco.MarkerSeverity.Info))
      read()
      off = monaco.editor.onDidChangeMarkers(read)
    })
    return () => {
      gone = true
      off.dispose()
    }
  }, [pid])
  return list
}

const SEV: Record<number, [CiName, string]> = { [monaco.MarkerSeverity.Error]: ['error', 'e'], [monaco.MarkerSeverity.Warning]: ['warning', 'w'], [monaco.MarkerSeverity.Info]: ['info', 'i'] }
const where = (m: monaco.editor.IMarker) => t('[Ln {line}, Col {col}]', { line: m.startLineNumber, col: m.startColumn })
const src = (m: monaco.editor.IMarker) => (m.source ?? '') + (m.code ? `(${typeof m.code === 'string' ? m.code : m.code.value})` : '')

/** Open the problem and ask its editor for quick fixes there. */
async function quickFix(pid: string, path: string, m: monaco.editor.IMarker) {
  await openFile(pid, path, { line: m.startLineNumber, col: m.startColumn })
  setTimeout(() => {
    const ed = monaco.editor.getEditors().find((e) => e.getModel()?.uri.fsPath === path)
    if (!ed) return
    ed.focus()
    ed.setPosition({ lineNumber: m.startLineNumber, column: m.startColumn })
    ed.trigger('problems', 'editor.action.quickFix', null)
  }, 200)
}

export function Problems({ pid, list, empty, folded, fold }: { pid: string; list: monaco.editor.IMarker[]; empty: string; folded: Record<string, boolean>; fold: (path: string) => void }) {
  const files = new Map<string, monaco.editor.IMarker[]>()
  for (const m of list) files.set(m.resource.fsPath, [...(files.get(m.resource.fsPath) ?? []), m])
  if (!list.length) return <div className="probs"><div className="pempty">{empty}</div></div>
  return (
    <div className="probs">
      {[...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, ms]) => {
        const worst = Math.max(...ms.map((m) => m.severity))
        const dir = rel(pid, path).split('/').slice(0, -1).join('/')
        return (
          <div key={path}>
            <div className="pfile" role="button" onClick={() => fold(path)}>
              <Ci name="chevron-right" className={`tw chev${folded[path] ? '' : ' open'}`} /><FileIcon name={path.split('/').pop()!} />
              <b>{path.split('/').pop()}</b>{dir && <small>{dir}</small>}<em className={SEV[worst]?.[1]}>{ms.length}</em>
            </div>
            {!folded[path] && ms.sort((a, b) => b.severity - a.severity || a.startLineNumber - b.startLineNumber).map((m, i) => (
              <div key={i} className="prob" role="button" onClick={() => openFile(pid, path, { line: m.startLineNumber, col: m.startColumn })}>
                <Ci name={SEV[m.severity]?.[0] ?? 'info'} className={SEV[m.severity]?.[1] ?? 'i'} />
                <span className="pm" title={m.message}>{m.message.split('\n')[0]}</span>
                {src(m) && <small>{src(m)}</small>}
                <small className="pos">{where(m)}</small>
                <span className="rh" onClick={(e) => e.stopPropagation()}>
                  <Ib icon="lightbulb" title={t('Quick fix')} onClick={() => quickFix(pid, path, m)} />
                  <Ib icon="copy" title={t('Copy')} onClick={() => navigator.clipboard.writeText(`${rel(pid, path)}:${m.startLineNumber}:${m.startColumn} ${m.message} ${src(m)}`.trim()).then(() => toast(t('Copied')))} />
                </span>
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}
