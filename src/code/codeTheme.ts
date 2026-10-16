import { create } from 'zustand'
import { DARK_THEMES, LIGHT_THEMES } from '../../shared/types'

/* The Code tab's theme (the palette button) paints the whole tab, not just the editor: its colors become the CSS
   variables the Code tab draws with, set on the tab's own element, so the rest of the app keeps its theme. */

/** The variables for the Code tab, and the theme's own colors (terminal.*, …); null: it follows the app. */
export const useCodeTheme = create<{ vars: Record<string, string> | null; colors: Record<string, string> }>(() => ({ vars: null, colors: {} }))

const first = (c: Record<string, string>, ...keys: string[]) => keys.map((k) => c[k]).find(Boolean)
const mix = (pct: number, a = 'var(--text)', b = 'var(--pane)') => `color-mix(in srgb, ${a} ${pct}%, ${b})`

/** A VS Code theme's workbench colors as the Code tab's variables; what it leaves out is mixed from its text and background. */
export function chromeVars(c: Record<string, string>): Record<string, string> {
  const v: Record<string, string | undefined> = {
    '--pane': c['editor.background'],
    '--text': first(c, 'foreground', 'editor.foreground'),
    '--term': first(c, 'sideBar.foreground', 'editor.foreground', 'foreground'),
    '--sunk': first(c, 'sideBar.background', 'editorGroupHeader.tabsBackground', 'activityBar.background') ?? mix(90, 'var(--pane)', '#000'),
    '--raised': first(c, 'list.hoverBackground', 'list.inactiveSelectionBackground', 'tab.hoverBackground') ?? mix(10),
    '--line': first(c, 'sideBar.border', 'editorGroup.border', 'panel.border', 'tab.border', 'contrastBorder') ?? mix(12),
    '--line2': first(c, 'editorWidget.border', 'input.border', 'dropdown.border', 'widget.border') ?? mix(22),
    '--muted': c['descriptionForeground'] ?? mix(70),
    '--faint': first(c, 'tab.inactiveForeground', 'editorLineNumber.foreground') ?? mix(45),
    '--brand': first(c, 'tab.activeBorderTop', 'activityBarBadge.background', 'focusBorder', 'button.background'),
    '--c-acts': c['activityBar.background'],
    '--c-tabs': c['editorGroupHeader.tabsBackground'],
    '--c-tab': c['tab.activeBackground'],
    '--c-panel': c['panel.background'],
    '--term-bg': first(c, 'terminal.background', 'panel.background', 'editor.background'),
    '--c-status': c['statusBar.background'],
    '--c-status-fg': c['statusBar.foreground'],
  }
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => !!e[1]))
}

/** One of the app's own palettes, for the Code tab only (its window chrome stays the app's). */
export function paletteVars(name: string): Record<string, string> {
  const p = (DARK_THEMES as Record<string, Record<string, string>>)[name] ?? (LIGHT_THEMES as Record<string, Record<string, string>>)[name]
  if (!p) return {}
  return { ...Object.fromEntries(['pane', 'sunk', 'raised', 'line', 'line2', 'text', 'muted', 'faint', 'term'].map((k) => [`--${k}`, p[k]])), '--term-bg': p.pane }
}
