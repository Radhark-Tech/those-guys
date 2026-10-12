import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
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
  const t = (k: string, fallback: string) => c[`terminal.${k}`] ?? fallback
  const bg = t('background', c['editor.background'] ?? css('--pane'))
  document.documentElement.style.setProperty('--term-bg', bg)
  return {
    background: bg,
    foreground: t('foreground', c['editor.foreground'] ?? css('--term')),
    cursor: c['terminalCursor.foreground'] ?? css('--brand'),
    cursorAccent: bg,
    selectionBackground: t('selectionBackground', css('--line2')),
    black: t('ansiBlack', css('--line2')), brightBlack: t('ansiBrightBlack', css('--faint')),
    red: t('ansiRed', css('--err')), brightRed: t('ansiBrightRed', css('--err')),
    green: t('ansiGreen', css('--ok')), brightGreen: t('ansiBrightGreen', css('--new')),
    yellow: t('ansiYellow', css('--warn')), brightYellow: t('ansiBrightYellow', css('--dev')),
    blue: t('ansiBlue', css('--codex')), brightBlue: t('ansiBrightBlue', css('--tunnel')),
    magenta: t('ansiMagenta', css('--db')), brightMagenta: t('ansiBrightMagenta', css('--brand')),
    cyan: t('ansiCyan', css('--gemini')), brightCyan: t('ansiBrightCyan', css('--tunnel')),
    white: t('ansiWhite', css('--muted')), brightWhite: t('ansiBrightWhite', css('--text')),
  }
}
/** Terminal font: your VS Code terminal font, else your editor font, else ours. */
const font = () => {
  const s = useLook.getState().look?.settings ?? {}
  return {
    fontFamily: [s['terminal.integrated.fontFamily'] ?? s['editor.fontFamily'], "'JetBrains Mono'", 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'].filter(Boolean).join(', '),
    fontSize: Number(s['terminal.integrated.fontSize'] ?? s['editor.fontSize'] ?? 12) || 12,
  }
}

window.tg.on((ch, p) => {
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
const retheme = () =>
  terms.forEach((e) => {
    e.term.options.theme = theme()
    Object.assign(e.term.options, font())
    try {
      e.fit.fit()
    } catch {}
  })
useLook.subscribe((s, prev) => s.rev !== prev.rev && retheme())
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', retheme)
new MutationObserver(retheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-dark', 'data-light'] })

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
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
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
  // Ctrl+1…8 switch views. Returning false leaves the key to the browser (its paste event) and the app.
  if (isWin)
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown' || !ev.ctrlKey || ev.altKey) return true
      const k = ev.key.toLowerCase()
      if (k === 'v' || /^[1-8]$/.test(k)) return false
      if (k !== 'c' || !(ev.shiftKey || term.hasSelection())) return true
      ev.preventDefault()
      void navigator.clipboard.writeText(term.getSelection())
      term.clearSelection()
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
  const e = terms.get(ptyId)
  if (!e) return
  if (e.disposeTimer) clearTimeout(e.disposeTimer)
  e.term.dispose()
  terms.delete(ptyId)
}
