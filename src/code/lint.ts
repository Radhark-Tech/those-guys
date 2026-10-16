import { monaco } from './vscode'
import { refs } from './codeStore'
import { lspLog } from './lsp'
import { editorPrefs } from './editorPrefs'
import { t } from '../../shared/i18n'

/* Linters run in the core after a save (and on open); their findings are markers owned by `lint:<tool>`, so Problems and the Explorer see them. */

const SEV = { error: 8, warning: 4, info: 2 } as const // monaco.MarkerSeverity
const pidOf = new Map<string, string>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const seq = new Map<string, number>() // a reply to an older run is dropped
const owners = new Map<string, Set<string>>() // path → the owners it has markers from

/** Lint a file soon (debounced). The project comes from when it opened. */
export function lintFile(path: string, pid = pidOf.get(path)) {
  if (!pid) return
  pidOf.set(path, pid)
  clearTimeout(timers.get(path))
  timers.set(path, setTimeout(() => void run(pid, path), 300))
}

async function run(pid: string, path: string) {
  timers.delete(path)
  const n = (seq.get(path) ?? 0) + 1
  seq.set(path, n)
  const r = await window.tg.call('lint:run', pid, path, editorPrefs().lintOff ?? []).catch(() => null)
  const model = refs.get(path)?.object.textEditorModel
  if (!r || seq.get(path) !== n || !model || model.isDisposed()) return
  const by = new Map<string, monaco.editor.IMarkerData[]>([...(owners.get(path) ?? [])].map((o) => [o, []]))
  for (const { tool } of r.ran) by.set(`lint:${tool}`, [])
  for (const d of r.items) {
    by.get(`lint:${d.source}`)?.push({ severity: SEV[d.severity], message: d.message, code: d.code || undefined, source: d.source, startLineNumber: d.line, startColumn: d.col, endLineNumber: d.endLine, endColumn: d.endCol })
  }
  for (const [owner, markers] of by) monaco.editor.setModelMarkers(model, owner, markers)
  owners.set(path, new Set(r.ran.map((x) => `lint:${x.tool}`)))
  if (r.ran.length) lspLog(t('Linted {name}: {tools}', { name: path.split('/').pop()!, tools: r.ran.map((x) => (x.error ? `${x.tool} (${x.error})` : `${x.tool} ${x.n}`)).join(' · ') }))
}

/** A closed file's lint markers go with it. */
export function clearLint(path: string) {
  clearTimeout(timers.get(path))
  timers.delete(path)
  seq.set(path, (seq.get(path) ?? 0) + 1)
  pidOf.delete(path)
  const model = refs.get(path)?.object.textEditorModel
  if (model) owners.get(path)?.forEach((o) => monaco.editor.setModelMarkers(model, o, []))
  owners.delete(path)
}
