import type { monaco } from './vscode'

type Ed = monaco.editor.IStandaloneCodeEditor
type Range = { startLineNumber: number; endLineNumber: number }

/** Lines that were folded away and now aren't (an unfold), as ranges; capped, so unfolding a huge region stays cheap. */
export function revealed(before: Range[], now: Range[], cap = 400): Range[] {
  const hiddenNow = (l: number) => now.some((r) => l >= r.startLineNumber && l <= r.endLineNumber)
  const out: Range[] = []
  let n = 0
  for (const r of before) {
    for (let l = r.startLineNumber; l <= r.endLineNumber && n < cap; l++, n++) {
      if (hiddenNow(l)) continue
      const last = out.at(-1)
      if (last && last.endLineNumber === l - 1) last.endLineNumber = l
      else out.push({ startLineNumber: l, endLineNumber: l })
    }
  }
  return out
}

/** Unfolded lines fade in, like the rest of the Code tab's motion: opacity only, on the few lines that appear. */
export function animateFolds(e: Ed) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
  // VS Code's own view model knows the folded ranges; the event is public at runtime but not in Monaco's types
  const hidden = (): Range[] => (e as any)._getViewModel?.()?.getHiddenAreas?.() ?? []
  const onHidden: ((f: () => void) => unknown) | undefined = (e as any).onDidChangeHiddenAreas?.bind(e)
  if (!onHidden) return
  let model = e.getModel()
  let before = hidden()
  let ids: string[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  onHidden(() => {
    const now = hidden()
    const same = e.getModel() === model
    const show = same ? revealed(before, now) : []
    model = e.getModel()
    before = now
    if (!show.length) return
    ids = e.deltaDecorations(ids, show.map((r) => ({ range: { ...r, startColumn: 1, endColumn: 1 }, options: { isWholeLine: true, inlineClassName: 'fold-in' } })))
    clearTimeout(timer)
    timer = setTimeout(() => (ids = e.deltaDecorations(ids, [])), 260)
  })
  e.onDidChangeModel(() => ((model = e.getModel()), (before = hidden()), (ids = [])))
}
