// Monaco's own @font-face for the codicon font (the package exports its .css, not the .ttf)
import '@codingame/monaco-vscode-api/vscode/vs/base/browser/ui/codicons/codicon/codicon.css'

/* VS Code's codicons, from the font Monaco ships. Code points from vs/base/common/codiconsLibrary.js; add names as they're needed. */
const CP = {
  files: 0xeaf0, search: 0xea6d, 'source-control': 0xea68, 'list-tree': 0xeb86, 'symbol-color': 0xeb5c, 'settings-gear': 0xeb51,
  close: 0xea76, 'git-compare': 0xeafd, 'split-horizontal': 0xeb56, ellipsis: 0xea7c, 'arrow-up': 0xeaa1, 'arrow-down': 0xea9a,
  'diff-single': 0xec22, diff: 0xeae1, 'git-commit': 0xeafc, 'chevron-right': 0xeab6, 'chevron-down': 0xeab4, remote: 0xeb3a,
  'git-branch': 0xec6f, sync: 0xea77, error: 0xea87, warning: 0xea6c, bracket: 0xeb0f, refresh: 0xeb37, 'collapse-all': 0xeac5,
  add: 0xea60, 'new-file': 0xea7f, 'new-folder': 0xea80, eye: 0xea70, 'eye-closed': 0xeae7, 'go-to-file': 0xea94, trash: 0xea81,
  edit: 0xea73, copy: 0xebcc, clippy: 0xeac0, 'folder-opened': 0xeaf7, 'save-all': 0xeb49, 'close-all': 0xeac1, target: 0xebf8,
  'circle-filled': 0xea71, 'clear-all': 0xeabf, check: 0xeab2,
  'chevron-up': 0xeab7, terminal: 0xea85, play: 0xeb2c, lightbulb: 0xea61, info: 0xea74, filter: 0xeaf1, 'link-external': 0xeb14,
  'symbol-file': 0xeb60, 'symbol-module': 0xea8b, 'symbol-namespace': 0xea8b, 'symbol-package': 0xea8b, 'symbol-class': 0xeb5b,
  'symbol-method': 0xea8c, 'symbol-property': 0xeb65, 'symbol-field': 0xeb5f, 'symbol-constructor': 0xea8c, 'symbol-enum': 0xea95,
  'symbol-interface': 0xeb61, 'symbol-function': 0xea8c, 'symbol-variable': 0xea88, 'symbol-constant': 0xeb5d, 'symbol-string': 0xeb8d,
  'symbol-number': 0xea90, 'symbol-boolean': 0xea8f, 'symbol-array': 0xea8a, 'symbol-object': 0xea8b, 'symbol-key': 0xea93,
  'symbol-null': 0xea8f, 'symbol-enum-member': 0xeb5e, 'symbol-struct': 0xea91, 'symbol-event': 0xea86, 'symbol-operator': 0xeb64,
  'symbol-type-parameter': 0xea92,
  remove: 0xeb3b, discard: 0xeae2, archive: 0xea98, 'git-stash': 0xec26, 'git-stash-pop': 0xec28, 'repo-fetch': 0xec1d, 'repo-pull': 0xeb40,
  'repo-push': 0xeb41, 'cloud-upload': 0xeac3, 'layout-sidebar-left': 0xebf3, 'word-wrap': 0xeb80, output: 0xeb9d, plug: 0xeb2d,
  'screen-full': 0xeb4c, 'screen-normal': 0xeb4d, history: 0xea82, preview: 0xeb2f, 'split-vertical': 0xeb57, 'layout-panel': 0xebf2,
  'radio-tower': 0xeb34, 'cloud-download': 0xeac2,
} as const
export type CiName = keyof typeof CP

export const Ci = ({ name, className, style }: { name: CiName; className?: string; style?: React.CSSProperties }) => (
  <span className={className ? `cdi ${className}` : 'cdi'} style={style} aria-hidden>{String.fromCodePoint(CP[name])}</span>
)

/** A toolbar icon button. */
export const Ib = ({ icon, title, onClick, on }: { icon: CiName; title: string; onClick: (e: React.MouseEvent<HTMLButtonElement>) => void; on?: boolean }) => (
  <button className="tbi" title={title} aria-label={title} aria-pressed={on} onClick={onClick}><Ci name={icon} /></button>
)

// monaco.languages.SymbolKind, in order
const KINDS = ['file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function', 'variable', 'constant', 'string', 'number', 'boolean', 'array', 'object', 'key', 'null', 'enum-member', 'struct', 'event', 'operator', 'type-parameter'] as const
const TINT: Record<string, string> = { method: 'f', function: 'f', constructor: 'f', class: 'c', enum: 'c', struct: 'c', event: 'c', variable: 'v', field: 'v', interface: 'v', property: 'v' }
/** A symbol kind's codicon, coloured like VS Code's. */
export const SymIcon = ({ kind }: { kind: number }) => {
  const k = KINDS[kind] ?? 'variable'
  return <Ci name={`symbol-${k}`} className={`sym-${TINT[k] ?? 'p'}`} />
}
