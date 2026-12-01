// The phone's look: the computer's (Auto / Light / Dark and its palettes) unless this phone picked its own, kept here.
import { DARK_THEMES, LIGHT_THEMES, surfaceEntries, type Surfaces, type DarkTheme, type LightTheme } from '../../shared/types'

export type Look = { mode: 'auto' | 'light' | 'dark'; light: LightTheme; dark: DarkTheme }
/** `own` unset: follow the computer. */
export type Skin = { own?: Look }
const KEY = 'tg-skin'
const DEF: Look = { mode: 'auto', light: 'porcelain', dark: 'indigo' }
const sys = matchMedia('(prefers-color-scheme: dark)')
let computer: Look = DEF

/** Anything unknown falls back to the defaults. */
export const clean = (l: Partial<Look> | undefined): Look => ({
  mode: l?.mode && ['auto', 'light', 'dark'].includes(l.mode) ? l.mode : DEF.mode,
  light: l?.light && l.light in LIGHT_THEMES ? l.light : DEF.light,
  dark: l?.dark && l.dark in DARK_THEMES ? l.dark : DEF.dark,
})

export function getSkin(): Skin {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Skin
    return s.own ? { own: clean(s.own) } : {}
  } catch {
    return {}
  }
}
export const computerLook = () => computer

let setKeys: string[] = []
/** Sets the palette's flat vars and removes the ones the previous palette set that this one doesn't define. */
export function setVars(root: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>, p: Surfaces) {
  const e = surfaceEntries(p)
  const keep = new Set(e.map(([k]) => k))
  for (const k of setKeys) if (!keep.has(k)) root.removeProperty(`--${k}`)
  for (const [k, v] of e) root.setProperty(`--${k}`, v)
  setKeys = [...keep]
}

/** Sets the surfaces on :root (over mobile.css's), the color scheme and the browser bar's color. */
export function applySkin() {
  const l = getSkin().own ?? computer
  const dark = l.mode === 'dark' || (l.mode === 'auto' && sys.matches)
  const p = dark ? DARK_THEMES[l.dark] : LIGHT_THEMES[l.light]
  const root = document.documentElement.style
  setVars(root, p)
  root.colorScheme = dark ? 'dark' : 'light'
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) m.content = p.bg
}

export function setSkin(s: Skin) {
  localStorage.setItem(KEY, JSON.stringify(s))
  applySkin()
}
/** The computer's look, as it sends it with the chat list. */
export function setComputerLook(l: Partial<Look> | undefined) {
  const next = clean(l)
  if (JSON.stringify(next) === JSON.stringify(computer)) return
  computer = next
  applySkin()
}

sys.addEventListener('change', () => applySkin())
