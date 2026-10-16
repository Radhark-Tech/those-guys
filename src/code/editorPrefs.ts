import type { Prefs } from '../../shared/contracts'

type Ed = NonNullable<Prefs['editor']>
let cur: Ed = {}
const subs = new Set<() => void>()
const set = (e?: Ed) => ((cur = e ?? {}), subs.forEach((f) => f()))

/** The Editor card's settings (font size, tab size, word wrap, minimap): Monaco and Settings both follow them. */
export const editorPrefs = () => cur
/** The linters the core runs when installed (src-tauri/src/lint.rs); `lintOff` holds the ones turned off. */
export const LINTERS = ['tflint', 'terragrunt', 'shellcheck', 'hadolint', 'ruff', 'yamllint', 'actionlint', 'markdownlint'] as const
export const onEditorPrefs = (f: () => void) => (subs.add(f), () => void subs.delete(f))
export const setEditorPref = (patch: Ed) => {
  set({ ...cur, ...patch })
  return window.tg.call('prefs:set', { editor: cur })
}
if (typeof window !== 'undefined' && window.tg) {
  void window.tg.call('prefs:get').then((p) => set(p?.editor))
  window.tg.on((ch, p) => ch === 'prefs:changed' && p?.editor && set(p.editor)) // another window, or another computer
}
