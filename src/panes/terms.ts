import { hot } from '../shortcuts'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { call, isWin } from '../api'
import { useLook } from '../look'

// One xterm per shell, kept outside React: a pane moving around the tree re-attaches the same
// terminal element instead of losing scrollback.
interface Entry {
  term: Terminal
  fit: FitAddon
  el: HTMLDivElement
  exited: boolean
  replaying: boolean // until the saved buffer lands; live data before that is already in it
  onExit?: () => void
  disposeTimer?: ReturnType<typeof setTimeout>
}
const terms = new Map<string, Entry>()

const css = (v: string) => getComputedStyle(document.documentElement).getPropertyValue(v).trim()
/** Our palette, unless an imported VS Code theme brings its own terminal colors. */
const theme = () => {
  const c = useLook.getState().themeColors
  const t = xtermTheme(c, css)
  document.documentElement.style.setProperty('--term-bg', t.background)
  return t
}
/** xterm's colors from a VS Code theme's `colors`, the rest from CSS variables (`v`). */
export function xtermTheme(c: Record<string, string>, css: (name: string) => string) {
  const t = (k: string, fallback: string) => c[`terminal.${k}`] ?? fallback
  const a = (k: string) => css(`--ansi-${k}`) || css(`--${k}`) // a palette that recolours the accents (NeyHub) keeps the mode's ANSI colours in --ansi-*
  const bg = t('background', c['editor.background'] ?? css('--pane'))
  return {
    background: bg,
    foreground: t('foreground', c['editor.foreground'] ?? css('--term')),
    cursor: c['terminalCursor.foreground'] ?? css('--brand'),
    cursorAccent: bg,
    selectionBackground: t('selectionBackground', css('--line2')),
    black: t('ansiBlack', css('--line2')), brightBlack: t('ansiBrightBlack', css('--faint')),
    red: t('ansiRed', a('err')), brightRed: t('ansiBrightRed', a('err')),
    green: t('ansiGreen', a('ok')), brightGreen: t('ansiBrightGreen', a('new')),
    yellow: t('ansiYellow', a('warn')), brightYellow: t('ansiBrightYellow', a('dev')),
    blue: t('ansiBlue', a('codex')), brightBlue: t('ansiBrightBlue', a('tunnel')),
    magenta: t('ansiMagenta', a('db')), brightMagenta: t('ansiBrightMagenta', a('brand')),
    cyan: t('ansiCyan', a('gemini')), brightCyan: t('ansiBrightCyan', a('tunnel')),
    white: t('ansiWhite', css('--muted')), brightWhite: t('ansiBrightWhite', css('--text')),
  }
}
/** Terminal font: your VS Code terminal font, else your editor font, else the app's code font; its size, the one ⌘+/⌘- picked. */
let size = 0
const font = () => {
  const s = useLook.getState().look?.settings ?? {}
  return {
    fontFamily: [s['terminal.integrated.fontFamily'] ?? s['editor.fontFamily'], css('--mono')].filter(Boolean).join(', '),
    fontSize: size || Number(s['terminal.integrated.fontSize'] ?? s['editor.fontSize'] ?? 12) || 12,
  }
}
/** ⌘+ / ⌘- in a terminal: every terminal's text one point bigger or smaller (not the whole window); 0 goes back to the default. */
export function zoomTerms(step: number) {
  size = step ? Math.min(32, Math.max(8, font().fontSize + step)) : 0
  retheme()
  void call('prefs:set', { termFont: size })
}
// View › Zoom In/Out/Actual Size (⌘+ ⌘- ⌘0, src-tauri menus.rs) ask here first: a focused terminal takes them, else the window zooms
;(window as unknown as { tgZoomTerms: (step: number) => boolean }).tgZoomTerms = (step) =>
  !!document.activeElement?.closest('.xterm') && (zoomTerms(step), true)

void call('prefs:get').then((p) => p.termFont && ((size = p.termFont), retheme()))
window.tg.on((ch, p) => {
  if (ch === 'prefs:changed' && p.termFont !== undefined) ((size = p.termFont), retheme()) // another window, or another computer
  if (ch === 'pty:data') {
    const e = terms.get(p.id)
    if (e && !e.replaying) e.term.write(p.data)
  }
  if (ch === 'pty:exit') {
    const e = terms.get(p.id)
    if (e) {
      e.exited = true
      e.term.write(`\r\n\x1b[2m[process exited with ${p.exitCode}]\x1b[0m\r\n`)
      e.onExit?.()
      // Keep visible scrollback briefly, but do not retain detached terminals forever.
      if (e.disposeTimer) clearTimeout(e.disposeTimer)
      e.disposeTimer = setTimeout(() => {
        e.disposeTimer = undefined
        if (e.exited && !e.el.isConnected) disposeTerm(p.id)
      }, 30_000)
    }
  }
})
// Re-theme open terminals when the OS or the app switches light/dark.
/** The Code tab's terminals follow its theme (the palette button), not the app's: `f` gives their colors, null the app's. */
let codeTheme: (() => ReturnType<typeof theme>) | null = null
const codeIds = new Set<string>()
export const setCodeTermTheme = (f: typeof codeTheme) => ((codeTheme = f), retheme())
export function markCodeTerm(id: string) {
  codeIds.add(id)
  const e = terms.get(id)
  if (e && codeTheme) e.term.options.theme = codeTheme()
}
const themeFor = (id: string) => (codeTheme && codeIds.has(id) ? codeTheme() : theme())
const retheme = () =>
  terms.forEach((e, id) => {
    e.term.options.theme = themeFor(id)
    Object.assign(e.term.options, font())
    try {
      e.fit.fit()
    } catch {}
  })
useLook.subscribe((s, prev) => s.rev !== prev.rev && retheme())
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', retheme)
new MutationObserver(retheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-dark', 'data-light'] })

/** A link in a terminal opens in the browser on ⌘-click (Ctrl-click on Windows), like Terminal and VS Code; a plain click selects. */
const openLink = (ev: MouseEvent, uri: string) => void ((isWin ? ev.ctrlKey : ev.metaKey) && window.open(uri))

// ⌘←/→ line start/end, ⌘⌫ kill to line start; ⌥←/→ word back/forward, ⌥⌦ delete word forward (⌥⌫ already sends ESC DEL)
const macCmdKeys: Record<string, string> = { ArrowLeft: '\x01', ArrowRight: '\x05', Backspace: '\x15' }
const macOptKeys: Record<string, string> = { ArrowLeft: '\x1bb', ArrowRight: '\x1bf', Delete: '\x1bd' }

export function getTerm(ptyId: string): Entry {
  let e = terms.get(ptyId)
  if (e) return e
  const term = new Terminal({
    ...font(),
    lineHeight: 1.25,
    cursorBlink: true,
    allowProposedApi: true,
    scrollback: 2000,
    macOptionIsMeta: true,
    theme: theme(),
    linkHandler: { activate: openLink }, // OSC 8 links (ls --hyperlink, gh, vite)
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.loadAddon(new WebLinksAddon(openLink))
  const el = document.createElement('div')
  el.style.height = '100%'
  term.open(el)
  // WebGL draws box/block glyphs itself, filling the cell: the DOM renderer leaves gaps at lineHeight > 1.
  try {
    const gl = new WebglAddon()
    gl.onContextLoss(() => gl.dispose())
    term.loadAddon(gl)
  } catch {}
  // tg_call is async in the shell (a task per call): two writes in flight can land in either order. One at a time; what
  // is typed meanwhile goes in the next one.
  let unsent = ''
  let writing = false
  const flush = () => {
    if (!unsent) return void (writing = false)
    writing = true
    const data = unsent
    unsent = ''
    void call('pty:write', ptyId, data).finally(flush)
  }
  term.onData((d) => {
    unsent += d
    if (!writing) flush()
  })
  term.onSelectionChange(() => term.hasSelection() && navigator.clipboard.writeText(term.getSelection()))
  // Windows, like Windows Terminal: Ctrl+V pastes, Ctrl+C copies a selection (else it interrupts), Ctrl+Shift+C copies;
  // Ctrl+0…9 switch views. Returning false leaves the key to the browser (its paste event) and the app.
  if (isWin)
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown' || !ev.ctrlKey || ev.altKey) return true
      const k = ev.key.toLowerCase()
      if (k === 'v' || /^[0-9]$/.test(k)) return false
      if (k !== 'c' || !(ev.shiftKey || term.hasSelection())) return true
      ev.preventDefault()
      void navigator.clipboard.writeText(term.getSelection())
      term.clearSelection()
      return false
    })
  // ⌘K clears the screen and scrollback, like Terminal; the shell's prompt line stays. Line editing keys send what
  // Terminal and iTerm send (xterm's ESC[1;3D etc. are unbound in zsh/bash and print as letters).
  else
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true
      if (hot(ev, 'clear')) { ev.preventDefault(); term.clear(); return false }
      if (ev.ctrlKey || ev.shiftKey) return true
      const seq = ev.metaKey && !ev.altKey ? macCmdKeys[ev.key] : ev.altKey && !ev.metaKey ? macOptKeys[ev.key] : undefined
      if (seq) term.input(seq)
      else return true
      ev.preventDefault()
      return false
    })
  term.onResize(({ cols, rows }) => call('pty:resize', ptyId, cols, rows))
  e = { term, fit, el, exited: false, replaying: true }
  terms.set(ptyId, e)
  // After a renderer reload the shell may already have output: replay it.
  // IPC replies and events share one ordered channel, so output that arrived before the reply is in `b`.
  const entry = e
  call('pty:buffer', ptyId).then((b) => {
    if (b) term.write(b)
    entry.replaying = false
  })
  return e
}

export const peekTerm = (ptyId: string) => terms.get(ptyId)

export function disposeTerm(ptyId: string) {
  codeIds.delete(ptyId)
  const e = terms.get(ptyId)
  if (!e) return
  if (e.disposeTimer) clearTimeout(e.disposeTimer)
  e.term.dispose()
  terms.delete(ptyId)
}
