import { createRoot } from 'react-dom/client'
import './styles/app.css'
import { App } from './App'
import { boot } from './state/actions'
import './state/nav'

document.documentElement.dataset.platform = window.tg.platform
document.documentElement.lang = window.tg.lang

// WebKit doesn't inherit all writing preferences. Cover dynamically mounted fields before typing.
document.addEventListener('focus', ({ target }) => {
  if (!(target instanceof HTMLElement) || target.closest('.monaco-editor, .xterm')) return
  if (!(target instanceof HTMLTextAreaElement || target.isContentEditable ||
    (target instanceof HTMLInputElement && ['text', 'search', 'email', 'url', 'tel'].includes(target.type)))) return
  target.setAttribute('autocorrect', 'off')
  target.setAttribute('autocapitalize', 'off')
  target.setAttribute('spellcheck', 'false')
  target.setAttribute('writingsuggestions', 'false')
}, true)

// The code font (Settings › Appearance), set before anything measures it; picking another reloads the window.
const mono = window.tg.call('prefs:get').then((p) => {
  if (p.monoFont === 'jetbrains') document.documentElement.dataset.font = 'jetbrains'
  return document.fonts.load(`12px ${p.monoFont === 'jetbrains' ? "'JetBrains Mono'" : "'Fira Code'"}`)
})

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
    mono,
    window.tg.lang === 'pt-BR' && import('@codingame/monaco-vscode-language-pack-pt-br'),
  ]).catch(() => {}).finally(() => {
    createRoot(document.getElementById('root')!).render(<App />)
    boot()
  })
}
