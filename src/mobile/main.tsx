// The phone page's entry (mobile.html): language, the link to the computer, the app.
import { createRoot } from 'react-dom/client'
import { setLang } from '../../shared/i18n'
import { link } from './data'
import { App } from './App'
import './mobile.css'
import { applySkin } from './skin'

applySkin()
document.addEventListener('touchstart', () => {}, { passive: true }) // iOS only shows :active (the press highlights) with a touch listener

setLang(/^pt/i.test(navigator.language) ? 'pt-BR' : 'en')
document.documentElement.lang = /^pt/i.test(navigator.language) ? 'pt-BR' : 'en'
if (!globalThis.crypto?.subtle) document.body.textContent = 'This page needs HTTPS.'
else {
  createRoot(document.getElementById('root')!).render(<App />)
  void link.start()
}
