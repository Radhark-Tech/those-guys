import { screens, Window, type Rectangle } from '../sidecar/host'
import { attachQuick, send } from './chats'

/**
 * The meeting bar: a floating, see-through panel running the app's own page as #quick, only for meetings: a calendar
 * meeting about to start (record it?), the one recording (a pill that opens up), and a few seconds of "saved" once it
 * stops. It sits in the corner of the screen under the pointer, on every Space and over full-screen apps; dragged, it
 * stays there for that meeting. The page draws the pill or card and its shadow and says how big it is (fit), anchored at
 * the bottom right. A panel: clicking it doesn't bring the app's window along.
 */
type Spot = { right: number; bottom: number } // it grows up and to the left from here
const LINGER = 8000 // the "saved" pill, once a recording stops

let win: Window | null = null
let spot: Spot | null = null
let size = { w: 340, h: 64 } // what the page last asked for
let meeting = false
let nudged = false
let leaving: ReturnType<typeof setTimeout> | undefined

async function corner(): Promise<Spot> {
  // the shell may fail to answer (Electron's lookup could not): the primary screen's corner then
  const at = await screens.cursor().catch(() => null)
  const wa = (at ? screens.nearest(at) : screens.primary()).workArea
  return { right: wa.x + wa.width - 8, bottom: wa.y + wa.height - 8 }
}

function place() {
  if (!win || win.destroyed || !spot) return
  const wa: Rectangle = screens.nearest({ x: spot.right - 1, y: spot.bottom - 1 }).workArea
  const w = Math.min(size.w, wa.width)
  const h = Math.max(40, Math.min(size.h, Math.round(wa.height * 0.8)))
  win.setBounds({ x: Math.max(wa.x, spot.right - w), y: Math.max(wa.y, spot.bottom - h), width: w, height: h })
}

function create() {
  const w = (win = new Window({
    type: 'panel', width: size.w, height: size.h, frame: false, transparent: true, resizable: false, minimizable: false,
    maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, show: false,
  }))
  w.setAlwaysOnTop(true)
  w.showOnAllWorkspaces(true)
  w.showAs('quick') // the same page as the app, which the hash makes the meeting bar
  attachQuick(w.page)
  // dragged by the user: it stays there for this meeting (setBounds reports a move too, which lands on the same spot)
  w.on('moved', () => {
    const b = w.bounds
    spot = { right: b.x + b.width, bottom: b.y + b.height }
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

/** `focus`: false for the calendar's nudge and a recording, which show over what you're doing without taking the keyboard. */
export function show(focus = true) {
  if (!win) create()
  place()
  if (focus) {
    win!.show()
    win!.focus()
  } else win!.showInactive()
  send('quick:shown', null)
}
export const hide = () => win?.hide()

/** The page's own size, as it opens up or its conversation grows. */
export function fit(h: number, w?: number) {
  size = { h: Math.round(h), w: Math.round(w ?? size.w) }
  if (isOpen()) place()
}

async function toCorner() {
  clearTimeout(leaving)
  leaving = undefined
  if (isOpen()) return // already up (the nudge, or a recording resumed): it stays where it is
  const at = await corner()
  if (!meeting && !nudged) return // gone while the pointer was looked up
  spot = at
  show(false)
}
const away = () => {
  if (!meeting && !nudged) hide()
}

/** A meeting started (or resumed): the bar shows it in the corner. Stopped: it shows "saved" for a few seconds, then goes. */
export async function meetingOn() {
  if (meeting) return
  meeting = true
  nudged = false // recorded from the nudge: the same bar, now the meeting's
  await toCorner()
}
export function meetingOff() {
  if (!meeting) return
  meeting = false
  if (!isOpen()) return
  clearTimeout(leaving)
  leaving = setTimeout(away, LINGER)
}

/** A calendar meeting is about to start: the bar asks in the corner, without taking the keyboard. Gone: so is the bar. */
export async function nudgeOn() {
  if (meeting || nudged) return
  nudged = true
  await toCorner()
}
export function nudgeOff() {
  if (!nudged) return
  nudged = false
  away()
}

/** On quit, so the bar never keeps the app alive. */
export const destroy = () => win?.destroy()
