import { createRoot } from 'react-dom/client'
import './styles/app.css'
import { App } from './App'
import { boot } from './state/actions'

document.documentElement.dataset.platform = window.tg.platform
document.documentElement.lang = window.tg.lang

// Load the mono font before xterm/Monaco measure glyph widths, or they lock in fallback metrics.
document.fonts.load("12px 'JetBrains Mono'").catch(() => {}).finally(() => {
  createRoot(document.getElementById('root')!).render(<App />)
  boot()
})
