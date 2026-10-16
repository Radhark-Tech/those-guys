import { useEffect, useState } from 'react'
import { monaco, initVscode } from './vscode'
import { useCode, refs } from './codeStore'
import { CancellationToken } from '@codingame/monaco-vscode-api/vscode/vs/base/common/cancellation'
import { getService, ILanguageFeaturesService, IOutlineModelService } from '@codingame/monaco-vscode-api/services'

export interface Sym {
  name: string
  kind: number // monaco.languages.SymbolKind
  line: number
  col: number
  endLine: number
  depth: number
}

/** A file's symbols in document order, from whichever provider its language has (none: empty). */
export async function symbols(model: monaco.editor.ITextModel): Promise<Sym[]> {
  try {
    await initVscode()
    const out: Sym[] = []
    const walk = (list: monaco.languages.DocumentSymbol[], depth: number) =>
      list.forEach((s) => {
        out.push({ name: s.name, kind: s.kind, line: s.selectionRange.startLineNumber, col: s.selectionRange.startColumn, endLine: s.range.endLineNumber, depth })
        walk(s.children ?? [], depth + 1)
      })
    walk((await (await getService(IOutlineModelService)).getOrCreate(model as any, CancellationToken.None)).getTopLevelSymbols() as any, 0)
    return out
  } catch {
    return []
  }
}

/** The symbols around a line, outermost first. */
export const symbolPath = (syms: Sym[], line: number) => {
  const path: Sym[] = []
  for (const s of syms) if (s.line <= line && line <= s.endLine && s.depth === path.length) path.push(s)
  return path
}

/** A file's symbols, reloaded half a second after you stop typing (none for other tabs). */
export function useSymbols(path: string | undefined): Sym[] {
  const [syms, setSyms] = useState<Sym[]>([])
  const rev = useCode((s) => s.modelsRev)
  useEffect(() => {
    setSyms([])
    // our own model refs, not monaco.editor.getModel: that would start VS Code's services early and break initVscode
    const m = path ? refs.get(path)?.object.textEditorModel : null
    if (!m) return
    let timer: ReturnType<typeof setTimeout>
    const load = () => symbols(m).then(setSyms)
    load()
    const sub = m.onDidChangeContent(() => (clearTimeout(timer), (timer = setTimeout(load, 500))))
    // a language server registers its symbols after the file opens: load again then, like VS Code
    let gone = false
    let prov: { dispose(): void } | undefined
    void getService(ILanguageFeaturesService).then((f) => {
      if (!gone) prov = f.documentSymbolProvider.onDidChange(() => (clearTimeout(timer), (timer = setTimeout(load, 100))))
    })
    return () => (gone = true, clearTimeout(timer), sub.dispose(), prov?.dispose())
  }, [path, rev])
  return syms
}
