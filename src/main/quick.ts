import { BrowserWindow, nativeTheme, screen, shell, type Rectangle } from 'electron'
import { join } from 'node:path'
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

let win: BrowserWindow | null = null
let spot: Spot | null = null
let height = 132 // what the page last asked for
let meeting: { wasOpen: boolean } | null = null
let nudged: { wasOpen: boolean } | null = null // a calendar meeting is starting (gcal.ts)

const fits = (r: Rectangle, s: Spot) => s.x >= r.x && s.x < r.x + r.width && s.bottom > r.y && s.bottom <= r.y + r.height
/** Where it was left, else centered above the dock. */
function home(): Spot {
  const saved = load<Spot | null>(SPOT, null)
  if (saved && screen.getAllDisplays().some((d) => fits(d.workArea, saved))) return saved
  const wa = screen.getPrimaryDisplay().workArea
  return { x: wa.x + Math.round((wa.width - W) / 2), bottom: wa.y + wa.height - 24 }
}
function corner(): Spot {
  const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  return { x: wa.x + wa.width - MEET_W - 16, bottom: wa.y + wa.height - 16 }
}

function place() {
  if (!win || win.isDestroyed()) return
  spot ??= home()
  const wa = screen.getDisplayNearestPoint({ x: spot.x, y: spot.bottom - 1 }).workArea
  const h = Math.max(60, Math.min(height, Math.round(wa.height * 0.7)))
  win.setBounds({ x: spot.x, y: Math.max(wa.y, spot.bottom - h), width: meeting || nudged ? MEET_W : W, height: h })
}

function create() {
  const w = (win = new BrowserWindow({
    type: 'panel', width: W, height, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, backgroundColor: nativeTheme.shouldUseDarkColors ? '#1C1E31' : '#FFFFFF',
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), sandbox: true, contextIsolation: true, backgroundThrottling: false },
  }))
  w.setAlwaysOnTop(true, 'floating')
  // without skipTransformProcessType Electron hides the dock icon (app turns accessory: no open dot, no ⌘Tab)
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  attachQuick(w.webContents)
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  w.webContents.on('will-navigate', (e) => e.preventDefault())
  // The app isn't active while the panel types, so its Edit menu may not see ⌘V: the panel does these itself.
  w.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown' || !i.meta || i.alt || i.control) return
    const wc = w.webContents
    const k = i.key.toLowerCase()
    const act = { v: wc.paste, c: wc.copy, x: wc.cut, a: wc.selectAll, z: i.shift ? wc.redo : wc.undo }[k]
    if (!act) return
    e.preventDefault()
    act.call(wc)
  })
  // dragged by the user: it opens there next time (a meeting's corner isn't kept)
  w.on('moved', () => {
    const b = w.getBounds()
    spot = { x: b.x, bottom: b.y + b.height }
    if (!meeting && !nudged) save(SPOT, spot)
  })
  w.on('closed', () => {
    win = null
    attachQuick(null)
  })
  if (process.env.ELECTRON_RENDERER_URL) void w.loadURL(`${process.env.ELECTRON_RENDERER_URL}#quick`)
  else void w.loadFile(join(import.meta.dirname, '../renderer/index.html'), { hash: 'quick' })
}

export const contents = () => (win && !win.isDestroyed() ? win.webContents : null)
export const isOpen = () => !!win && !win.isDestroyed() && win.isVisible()
/** Left out of screenshots only while the both-⌘ shot runs: it sees what's behind the bar, which never hides (and flickers). */
export const cloak = (on: boolean) => win?.setContentProtection(on)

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
export function meetingOn() {
  if (meeting) return
  meeting = { wasOpen: nudged ? nudged.wasOpen : isOpen() } // recorded from the nudge: as if it had opened for the meeting
  nudged = null
  spot = corner()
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
export function nudgeOn() {
  if (meeting || nudged) return
  nudged = { wasOpen: isOpen() }
  spot = corner()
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
