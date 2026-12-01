// The editor's colors, as real VS Code themes, from the same palettes as the rest of the app.
import { DARK_THEMES, LIGHT_THEMES, type Surfaces } from '../../shared/types'

// Accents per mode; the surfaces come from the palette table every other part of the app uses.
const DARK = {
  claude: '#FF7A45', codex: '#4F86FF', gemini: '#2EE6C8', dev: '#FFC53D', tunnel: '#3DB8FF', db: '#E879F9',
  brand: '#FF3D8B', ok: '#4ADE80', warn: '#FFC53D', err: '#FF5C7A',
}
const LIGHT: typeof DARK = {
  claude: '#E4572E', codex: '#3A4FE0', gemini: '#00A08A', dev: '#C28A00', tunnel: '#0A84D6', db: '#C026D3',
  brand: '#E0217A', ok: '#16A34A', warn: '#C27A00', err: '#E11D48',
}
/** Editor theme id of a palette: its name, except a dark one sharing its name with a light one (NeyHub) gets `-dark`. */
const editorId = (n: string, dark: boolean) => (dark && n in LIGHT_THEMES ? `${n}-dark` : n)
/** The palette and mode behind an editor theme id: `editorId` the other way round. */
export function paletteOf(id: string): { name: string; dark: boolean } {
  const base = id.replace(/-dark$/, '')
  return base !== id && editorId(base, true) === id ? { name: base, dark: true } : { name: id, dark: !(id in LIGHT_THEMES) }
}
const ALL = [
  ...Object.entries(DARK_THEMES).map(([n, p]) => ({ n: editorId(n, true), dark: true, c: { ...DARK, ...p } })),
  ...Object.entries(LIGHT_THEMES).map(([n, p]) => ({ n, dark: false, c: { ...LIGHT, ...p } })),
]

function theme(name: string, c: Surfaces & typeof DARK, dark: boolean) {
  return {
    name,
    type: dark ? 'dark' : 'light',
    colors: {
      'editor.background': c.pane,
      'editor.foreground': c.term,
      'editorLineNumber.foreground': c.faint,
      'editorLineNumber.activeForeground': c.text,
      'editor.lineHighlightBackground': c.raised + '80',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': c.line2,
      'editor.inactiveSelectionBackground': c.line,
      'editor.findMatchBackground': c.brand + '55',
      'editor.findMatchHighlightBackground': c.dev + '33',
      'editor.wordHighlightBackground': c.line2 + '88',
      'editorCursor.foreground': c.brand,
      'editorIndentGuide.background1': c.line,
      'editorIndentGuide.activeBackground1': c.line2,
      'editorWhitespace.foreground': c.line2,
      'editorWidget.background': c.pane,
      'editorWidget.border': c.line2,
      'editorHoverWidget.background': c.pane,
      'editorHoverWidget.border': c.line2,
      'editorSuggestWidget.background': c.pane,
      'editorSuggestWidget.border': c.line2,
      'editorSuggestWidget.selectedBackground': c.raised,
      'editorSuggestWidget.highlightForeground': c.brand,
      'peekView.border': c.codex,
      'peekViewEditor.background': c.sunk,
      'peekViewResult.background': c.pane,
      'peekViewTitle.background': c.raised,
      'editorError.foreground': c.err,
      'editorWarning.foreground': c.warn,
      'editorGutter.addedBackground': c.ok,
      'editorGutter.modifiedBackground': c.tunnel,
      'editorGutter.deletedBackground': c.err,
      'diffEditor.insertedTextBackground': c.ok + '22',
      'diffEditor.removedTextBackground': c.err + '22',
      'diffEditor.insertedLineBackground': c.ok + '14',
      'diffEditor.removedLineBackground': c.err + '14',
      'scrollbarSlider.background': c.line2 + '66',
      'scrollbarSlider.hoverBackground': c.line2 + 'aa',
      'minimap.background': c.pane,
      'editorStickyScroll.background': c.pane,
      'editorStickyScrollHover.background': c.raised,
      'focusBorder': c.brand,
      'input.background': c.sunk,
      'input.border': c.line2,
      'list.activeSelectionBackground': c.raised,
      'list.hoverBackground': c.raised,
      'list.highlightForeground': c.brand,
      'quickInput.background': c.pane,
      'widget.shadow': '#00000055',
    },
    semanticHighlighting: true,
    tokenColors: [
      { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: c.faint, fontStyle: 'italic' } },
      { scope: ['keyword', 'storage', 'storage.type', 'keyword.operator.new', 'keyword.control'], settings: { foreground: c.codex } },
      { scope: ['string', 'string.template', 'punctuation.definition.string'], settings: { foreground: c.ok } },
      { scope: ['constant.numeric', 'constant.language', 'constant.character'], settings: { foreground: c.dev } },
      { scope: ['entity.name.function', 'support.function', 'meta.function-call entity.name.function'], settings: { foreground: c.tunnel } },
      { scope: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class', 'entity.other.inherited-class'], settings: { foreground: c.db } },
      { scope: ['variable', 'meta.definition.variable', 'variable.other.readwrite'], settings: { foreground: c.term } },
      { scope: ['variable.parameter'], settings: { foreground: c.text } },
      { scope: ['variable.other.property', 'meta.object-literal.key', 'support.variable.property'], settings: { foreground: c.muted } },
      { scope: ['punctuation', 'meta.brace', 'keyword.operator'], settings: { foreground: c.muted } },
      { scope: ['entity.name.tag', 'support.class.component'], settings: { foreground: c.claude } },
      { scope: ['entity.other.attribute-name'], settings: { foreground: c.dev } },
      { scope: ['markup.heading', 'entity.name.section'], settings: { foreground: c.claude, fontStyle: 'bold' } },
      { scope: ['markup.bold'], settings: { fontStyle: 'bold' } },
      { scope: ['markup.italic'], settings: { fontStyle: 'italic' } },
      { scope: ['markup.inline.raw', 'markup.fenced_code'], settings: { foreground: c.tunnel } },
      { scope: ['markup.inserted'], settings: { foreground: c.ok } },
      { scope: ['markup.deleted'], settings: { foreground: c.err } },
      { scope: ['invalid'], settings: { foreground: c.err } },
      // The distinctions VS Code makes: JSON keys apart from types, true/false/null apart from numbers,
      // and Python's self, decorators, word operators, dunders and f-string braces.
      { scope: ['support.type.property-name', 'punctuation.support.type.property-name'], settings: { foreground: c.tunnel } },
      { scope: ['constant.language'], settings: { foreground: c.claude } },
      { scope: ['variable.language', 'variable.parameter.function.language.special.self'], settings: { foreground: c.codex, fontStyle: 'italic' } },
      { scope: ['meta.function.decorator', 'entity.name.function.decorator', 'punctuation.definition.decorator'], settings: { foreground: c.gemini } },
      { scope: ['keyword.operator.logical.python'], settings: { foreground: c.codex } },
      { scope: ['support.function.magic', 'support.variable.magic'], settings: { foreground: c.tunnel } },
      { scope: ['constant.character.format.placeholder', 'storage.type.format'], settings: { foreground: (dark ? DARK : LIGHT).brand } }, // syntax keeps the mode's pink, even under a palette with its own brand
    ],
    semanticTokenColors: {
      'function': c.tunnel,
      'method': c.tunnel,
      'class': c.db,
      'interface': c.db,
      'type': c.db,
      'typeParameter': c.db,
      'enumMember': c.dev,
      'property': c.muted,
      'parameter': c.text,
      'variable.readonly': c.term,
    },
  }
}

/** The app's own palettes, also offered as editor themes. */
export const APP_THEMES = ALL.map(({ n, dark }) => ({ id: `app:${n}`, label: `those guys ${n}`, uiTheme: dark ? 'vs-dark' : 'vs' }))
export function themeName(dark: boolean) {
  const root = document.documentElement.dataset // read on call: codeTheme imports this module where there is no DOM
  return `those guys ${dark ? editorId(root.dark ?? 'indigo', true) : (root.light ?? 'porcelain')}`
}

export const THEME_EXTENSION = {
  config: {
    name: 'those-guys-themes',
    publisher: 'those-guys',
    version: '1.0.0',
    engines: { vscode: '*' },
    contributes: {
      themes: ALL.map(({ n, dark }) => ({ id: `those guys ${n}`, label: `those guys ${n}`, uiTheme: dark ? ('vs-dark' as const) : ('vs' as const), path: `./${n}.json` })),
    },
  },
  filesOrContents: new Map<string, string | URL>(ALL.map(({ n, dark, c }) => [`/${n}.json`, JSON.stringify(theme(`those guys ${n}`, c, dark))])),
}
