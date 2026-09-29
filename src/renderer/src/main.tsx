import { createRoot } from 'react-dom/client'
import '@fontsource-variable/martian-mono/standard.css'
import '@fontsource-variable/hanken-grotesk'
import './styles/app.css'
import { App } from './App'
import { boot } from './state/actions'

createRoot(document.getElementById('root')!).render(<App />)
boot()
