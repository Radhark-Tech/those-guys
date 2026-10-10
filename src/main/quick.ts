import { screens, theme, Window, type Rectangle } from '../sidecar/host'
import { attachQuick, send } from './chats'
import { load, save } from './store'

/**
 * The quick bar, double-tap left ⌘ anywhere: a floating panel running the app's own page as #quick. A quick question
 * answered right there, files sent to a project or a running session, and the meeting being recorded (it took the meeting
 * pill's place). It stays up, on every Space and over full-screen apps, until double-tapped again or closed, so files can
 * be dragged onto it. A panel: clicking it doesn't bring the app's window along.
 */
const W = 640
const MEET_W = 420 // in the screen's corner while a meeting records
type Spot = { x: number; bottom: number } // its bottom edge stays put as it grows upward
const SPOT = 'quick-spot.json'

let win: Window | null = null
let spot: Spot | null = null
let height = 132 // what the page last asked for
let meeting: { wasOpen: boolean } | null = null
let nudged: { wasOpen: boolean } | null = null // a calendar meeting is starting (gcal.ts)

const fits = (r: Rectangle, s: Spot) => s.x >= r.x && s.x < r.x + r.width && s.bottom > r.y && s.bottom <= r.y + r.height
/** Where it was left, else centered above the dock. */
function home(): Spot {
  const saved = load<Spot | null>(SPOT, null)
  if (saved && screens.all().some((d) => fits(d.workArea, saved))) return saved
  const wa = screens.primary().workArea
  return { x: wa.x + Math.round((wa.width - W) / 2), bottom: wa.y + wa.height - 24 }
}
async function corner(): Promise<Spot> {
  // the shell may fail to answer (Electron's lookup could not): the primary screen's corner then
  const at = await screens.cursor().catch(() => null)
  const wa = (at ? screens.nearest(at) : screens.primary()).workArea
  return { x: wa.x + wa.width - MEET_W - 16, bottom: wa.y + wa.height - 16 }
}

function place() {
  if (!win || win.destroyed) return
  spot ??= home()
  const wa = screens.nearest({ x: spot.x, y: spot.bottom - 1 }).workArea
  const h = Math.max(60, Math.min(height, Math.round(wa.height * 0.7)))
  win.setBounds({ x: spot.x, y: Math.max(wa.y, spot.bottom - h), width: meeting || nudged ? MEET_W : W, height: h })
}

function create() {
  const w = (win = new Window({
    type: 'panel', width: W, height, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, backgroundColor: theme.dark ? '#1C1E31' : '#FFFFFF',
  }))
  w.setAlwaysOnTop(true)
  w.showOnAllWorkspaces(true)
  w.showAs('quick') // the same page as the app, which the hash makes the quick bar
  attachQuick(w.page)
  // dragged by the user: it opens there next time (a meeting's corner isn't kept)
  w.on('moved', () => {
    const b = w.bounds
    spot = { x: b.x, bottom: b.y + b.height }
    if (!meeting && !nudged) save(SPOT, spot)
  })
  w.on('closed', () => {
    win = null
    attachQuick(null)
  })
}

export const contents = () => (win && !win.destroyed ? win.page : null)
export const isOpen = () => !!win && !win.destroyed && win.visible
/** Left out of screenshots only while the both-⌘ shot runs: it sees what's behind the bar, which never hides (and flickers). */
export const cloak = (on: boolean) => win?.hideFromCapture(on)

/** `focus`: false for the calendar's nudge, which shows over what you're doing without taking the keyboard. */
export function show(focus = true) {
  if (!win) create()
  place()
  if (focus) {
    win!.show()
    win!.focus()
  } else win!.showInactive()
  send('quick:shown', null)
}
/** Hidden, never closed: the draft and the conversation are there next time; a meeting keeps recording. */
export const hide = () => win?.hide()
export const toggle = () => (isOpen() ? hide() : show())

/** The page's own height, as its conversation grows. */
export function fit(h: number) {
  height = Math.round(h)
  if (isOpen()) place()
}

/** A meeting started: the bar moves to the screen's corner and shows it. Ended: back where it was, or away if it opened for it. */
export async function meetingOn() {
  if (meeting) return
  const m = (meeting = { wasOpen: nudged ? nudged.wasOpen : isOpen() }) // recorded from the nudge: as if it had opened for the meeting
  nudged = null
  const at = await corner()
  if (meeting !== m) return // ended while the pointer was looked up
  spot = at
  show()
}
export function meetingOff() {
  if (!meeting) return
  const { wasOpen } = meeting
  meeting = null
  spot = home()
  if (!isOpen()) return
  if (wasOpen) place()
  else hide()
}

/** A calendar meeting is about to start: the bar shows it in the screen's corner, without taking the keyboard. Gone: back as it was. */
export async function nudgeOn() {
  if (meeting || nudged) return
  const n = (nudged = { wasOpen: isOpen() })
  const at = await corner()
  if (nudged !== n) return // dismissed (or became the meeting) while the pointer was looked up
  spot = at
  show(false)
}
export function nudgeOff() {
  if (!nudged) return
  const { wasOpen } = nudged
  nudged = null
  spot = home()
  if (!isOpen()) return
  if (wasOpen) place()
  else hide()
}

/** On quit, so the bar never keeps the app alive. */
export const destroy = () => win?.destroy()
