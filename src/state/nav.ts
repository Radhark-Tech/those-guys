import { useApp, get, set, type AppState } from './store'

// Where the window is, for the mouse's back and forward buttons: the focused side's project and view, and what each view has open.
const KEYS = ['active', 'view', 'wfTab', 'wfSel', 'teamSel', 'meetSel', 'taskSel', 'prSel', 'quickSel'] as const
type Place = Pick<AppState, (typeof KEYS)[number]>
const place = (s: AppState): Place => Object.fromEntries(KEYS.map((k) => [k, s[k]])) as Place

const back: Place[] = [], fwd: Place[] = []
let moving = false
useApp.subscribe((s, prev) => {
  if (moving || !prev.ready || KEYS.every((k) => s[k] === prev[k])) return
  back.push(place(prev))
  if (back.length > 100) back.shift()
  fwd.length = 0
})

function go(from: Place[], to: Place[]) {
  const p = from.pop()
  if (!p) return
  to.push(place(get()))
  moving = true
  set(p)
  moving = false
}

// buttons 3 and 4 are the mouse's back and forward; on mousedown too, or the page acts on the click first
const nav = (e: MouseEvent) => {
  if (e.button !== 3 && e.button !== 4) return
  e.preventDefault()
  if (e.type === 'mouseup') e.button === 3 ? go(back, fwd) : go(fwd, back)
}
addEventListener('mousedown', nav, true)
addEventListener('mouseup', nav, true)
