import { createRoot } from 'react-dom/client'
import './styles/app.css'
import { App } from './App'
import { boot } from './state/actions'

document.documentElement.dataset.platform = window.tg.platform
document.documentElement.lang = window.tg.lang

// The quick bar (main/quick.ts) is this page too, as #quick: its own small view, none of the app's chrome.
if (location.hash === '#quick') {
  void import('./quick/Quick').then(({ QuickBar, bootQuick }) => {
    createRoot(document.getElementById('root')!).render(<QuickBar />)
    void bootQuick()
  })
} else {
  // Load the mono font before xterm/Monaco measure glyph widths, or they lock in fallback metrics.
  // The editor's own texts (menus, palette) need their language pack before any of the editor loads, so it comes first too.
  Promise.all([
    document.fonts.load("12px 'JetBrains Mono'"),
    window.tg.lang === 'pt-BR' && import('@codingame/monaco-vscode-language-pack-pt-br'),
  ]).catch(() => {}).finally(() => {
    createRoot(document.getElementById('root')!).render(<App />)
    boot()
  })
}
