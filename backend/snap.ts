import { screens } from '../sidecar/host'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm, mkdtemp } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { current, helper, saveSnapshot } from './meetings'
import { send, sendTo, showApp } from './chats'
import * as quick from './quick'
import { log } from './log'
import { t } from '../shared/i18n'

/**
 * Both ⌘ keys together (ChatGPT-style): a shot of the window in front goes into the focused chat, or into the quick bar
 * while it's open; while a meeting is recorded, into the meeting as a snapshot. When Chrome is in front, the whole page instead: its tab scrolls one screen at a time, each shot is
 * taken, and the chat stitches them. Double-tapping left ⌘ opens and closes the quick bar.
 */

const run = (cmd: string, args: string[]) =>
  new Promise<string>((ok, no) => execFile(cmd, args, { timeout: 10000, windowsHide: true }, (err, out, errOut) => (err ? no(new Error(errOut || err.message)) : ok(out.trim()))))
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Runs JS in Chrome's front tab; needs View › Developer › Allow JavaScript from Apple Events. */
const chromeJs = (js: string) =>
  run('osascript', ['-e', 'on run argv', '-e', 'tell application "Google Chrome" to execute active tab of front window javascript (item 1 of argv)', '-e', 'end run', js])

interface Tile { png: Uint8Array; y: number }

async function shoot(dir: string, n: number, r: { x: number; y: number; w: number; h: number }) {
  const f = join(dir, `${n}.png`)
  await run('screencapture', ['-x', `-R${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`, f])
  return new Uint8Array(await readFile(f))
}

// Fixed and sticky bars would repeat in every shot after the first: hidden while scrolling, put back after.
const HIDE = `(window.__tgFixed ??= [...document.querySelectorAll('body *')].filter((e) => /fixed|sticky/.test(getComputedStyle(e).position))).forEach((e) => e.style.setProperty('visibility', 'hidden', 'important'));`
const SHOW = `(window.__tgFixed ?? []).forEach((e) => e.style.removeProperty('visibility')); delete window.__tgFixed;`
const MAX_TILES = 12 // ponytail: endless feeds stop here

async function chromePage(dir: string): Promise<{ tiles: Tile[]; vh: number }> {
  // the page's viewport on screen, in points (assumes 100% zoom and no docked devtools)
  const m = JSON.parse(await chromeJs(`JSON.stringify({ x: screenX + outerWidth - innerWidth, y: screenY + outerHeight - innerHeight, w: innerWidth, h: innerHeight, s: scrollY })`))
  const tiles: Tile[] = []
  try {
    for (let i = 0; i < MAX_TILES; i++) {
      const p = JSON.parse(await chromeJs(`${i ? HIDE : ''} document.documentElement.style.scrollBehavior = 'auto'; scrollTo(0, ${i * m.h}); JSON.stringify({ y: scrollY, H: document.documentElement.scrollHeight })`))
      if (i && p.y <= tiles[tiles.length - 1].y) break // the bottom
      await wait(250) // repaint and lazy images
      tiles.push({ png: await shoot(dir, i, m), y: p.y })
      if (p.y + m.h >= p.H) break
    }
  } finally {
    await chromeJs(`${SHOW} document.documentElement.style.removeProperty('scroll-behavior'); scrollTo(0, ${m.s}); 0`).catch(() => {})
  }
  return { tiles, vh: m.h }
}

/** One window by its id, without its shadow; its height in pixels, from the PNG's header. */
async function shootWindow(dir: string, win: number) {
  const f = join(dir, 'win.png')
  await run('screencapture', ['-x', '-o', `-l${win}`, f])
  const png = new Uint8Array(await readFile(f))
  return { png, h: new DataView(png.buffer, png.byteOffset).getUint32(20) }
}

async function snap(appId: string, win?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'tg-snap-'))
  const bar = quick.isOpen() // left out of the shot, so it stays up
  const to = bar ? 'quick' : 'app'
  const rec = current()?.status === 'recording'
  quick.cloak(true)
  try {
    const b = screens.nearest(await screens.cursor()).bounds
    const under = { x: b.x, y: b.y, w: b.width, h: b.height } // the screen under the pointer, when no window is in front
    if (rec) return saveSnapshot(win ? (await shootWindow(dir, win)).png : await shoot(dir, 0, under))
    let hint: string | null = null
    if (appId === 'com.google.Chrome') {
      try {
        return sendTo(to, 'snap', await chromePage(dir))
      } catch (err: any) {
        log('snap', `chrome: ${err?.message}`)
        if (/JavaScript/i.test(err?.message ?? '')) hint = t('For the whole page, turn on View › Developer › Allow JavaScript from Apple Events in Chrome.')
      }
    }
    if (win) {
      const w = await shootWindow(dir, win)
      return sendTo(to, 'snap', { tiles: [{ png: w.png, y: 0 }], vh: w.h, hint })
    }
    sendTo(to, 'snap', { tiles: [{ png: await shoot(dir, 0, under), y: 0 }], vh: b.height, hint })
  } catch (err: any) {
    log('snap', String(err?.message ?? err))
    send('chat:error', { text: t('Couldn’t take the screenshot. Allow Those guys in System Settings › Privacy & Security › Screen Recording.') })
  } finally {
    quick.cloak(false)
    if (!bar && !rec) showApp() // not mid-call
    void rm(dir, { recursive: true, force: true })
  }
}

let busy = false
export function watchSnapKeys() {
  if (process.platform !== 'darwin' || !existsSync(helper())) return
  const p = spawn(helper(), ['keys'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  createInterface({ input: p.stdout! }).on('line', (l) => {
    try {
      const ev = JSON.parse(l)
      if (ev.t === 'error') log('snap', ev.text)
      if (ev.t === 'quick') return quick.toggle()
      if (ev.t !== 'snap' || busy) return
      busy = true
      void snap(ev.app, Number.isInteger(ev.win) ? ev.win : undefined).finally(() => (busy = false))
    } catch {}
  })
  p.on('error', (err) => log('snap', `keys: ${err.message}`))
}
