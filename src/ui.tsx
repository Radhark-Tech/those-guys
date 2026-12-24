import { create } from 'zustand'
import { call, kbd, errText } from './api'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, set, toast } from './state/store'
import { t } from '../shared/i18n'

/* One menu and one popover at a time, positioned in viewport coordinates. */

export interface MenuItem {
  label?: ReactNode
  icon?: ReactNode
  kbd?: string
  danger?: boolean
  heading?: string
  sep?: boolean
  disabled?: boolean
  /** Where ↑/↓ start from when nothing in the menu has focus yet (the current pick). */
  on?: boolean
  /** Runs as ↑/↓ land on it: the theme menu tries each palette on as you arrow through. */
  onFocus?: () => void
  /** Returning items opens them in place, as a second menu (pick a team after Orchestrate…). */
  onClick?: () => unknown
}

interface UiState {
  menu: { x: number; y: number; up?: boolean; items: MenuItem[] } | null
  pop: { x: number; y: number; below?: boolean; node: ReactNode } | null
  /** `form`: not a warning but something to fill in and go on with: its own word for leaving, the plain button, a body that isn't one paragraph. */
  confirm: { title: string; body: ReactNode; yes: string; cancelFirst?: boolean; onYes: () => void | Promise<unknown>; form?: { no: string } } | null
  view: { images: { src: string; alt: string }[]; i: number } | null
}
export const useUi = create<UiState>(() => ({ menu: null, pop: null, confirm: null, view: null }))

/** Leaves an open popover alone, so a popover can have its own right-click menu. */
export const openMenu = (x: number, y: number, items: MenuItem[]) => useUi.setState({ menu: { x, y, items } })
/** `up`: above it, for a button at the bottom of the window. */
export const menuAt = (el: Element, items: MenuItem[], up?: boolean) => {
  const r = el.getBoundingClientRect()
  if (up) return useUi.setState({ menu: { x: r.left, y: r.top, up, items } })
  openMenu(r.left, r.bottom + 6, items)
}
/** Open a popover anchored to an element: above it when there is room, else below. */
export const popAt = (el: Element, node: ReactNode) => {
  const r = el.getBoundingClientRect()
  useUi.setState({ pop: { x: r.left, y: r.top, below: r.top < 460, node }, menu: null })
}
/** On a prompt box: macOS's autocorrect, spellcheck and inline predictions off (they mangle code words and fight the composer's ghost text). */
export const noAutocorrect = { autoCorrect: 'off', spellCheck: false, writingsuggestions: 'false' } as {}
export const closePop = () => useUi.setState({ pop: null })
export const closeMenu = () => useUi.setState({ menu: null })
export const confirmDlg = (c: UiState['confirm']) => useUi.setState({ confirm: c })
/** Show images full size over the app, starting at `i`; ← → go through them. */
export const viewImages = (images: { src: string; alt: string }[], i = 0) => useUi.setState({ view: { images, i } })

/** Whether the editor has unsaved files: set by the code store once it loads (none before). */
let unsaved = () => false
export const setUnsavedCheck = (f: () => boolean) => void (unsaved = f)
/** Reload the page (⌘R, a language change), asking first with unsaved files: the webview ignores `beforeunload`. */
export function reloadApp() {
  if (!unsaved()) return location.reload()
  confirmDlg({ title: t('Reload with unsaved files?'), body: t('Your edits are not saved.'), yes: t('Discard and reload'), onYes: () => location.reload() })
}
// ⌘R comes from the shell's menu (src-tauri menus.rs)
;(window as unknown as { tgReload: () => void }).tgReload = reloadApp

/** Keep a fixed box inside the window after it renders. */
function useClamp(x: number, y: number, mode: 'point' | 'above' | 'below', anchorH = 0) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y, visibility: 'hidden' as 'hidden' | 'visible' })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const place = () => {
      const { width: w, height: h } = el.getBoundingClientRect()
      let top = mode === 'above' ? y - h - 8 : mode === 'below' ? y + anchorH + 8 : y
      if (top + h > innerHeight - 8) top = innerHeight - h - 8
      setPos({ left: Math.max(8, Math.min(x, innerWidth - w - 8)), top: Math.max(8, top), visibility: 'visible' })
    }
    place()
    // content can grow after open (e.g. hovering an account with more models)
    const ro = new ResizeObserver(place)
    ro.observe(el)
    addEventListener('resize', place) // a smaller window must not leave it hanging off the edge
    return () => (ro.disconnect(), removeEventListener('resize', place))
  }, [x, y, mode, anchorH])
  return { ref, style: pos }
}

function Menu() {
  const m = useUi((s) => s.menu)!
  const { ref, style } = useClamp(m.x, m.y, m.up ? 'above' : 'point')
  // ↑/↓ walk the items (Enter picks, Esc closes); captured so the list underneath doesn't move too
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const btns = [...ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      if (!btns.length) return
      e.preventDefault()
      e.stopPropagation()
      const down = e.key === 'ArrowDown'
      let i = btns.indexOf(document.activeElement as HTMLButtonElement)
      if (i < 0) i = btns.findIndex((b) => b.dataset.on)
      btns[i < 0 ? (down ? 0 : btns.length - 1) : (i + (down ? 1 : -1) + btns.length) % btns.length].focus()
    }
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [m])
  return (
    <div className="pop menu" ref={ref} style={style} role="menu">
      {m.items.map((it, i) =>
        it.sep ? <hr key={i} /> : it.heading ? <span key={i} className="h">{it.heading}</span> : (
          <button key={i} role="menuitem" className={it.danger ? 'danger' : ''} disabled={it.disabled} data-on={it.on || undefined} onFocus={it.onFocus} onClick={() => { closeMenu(); const next = it.onClick?.(); if (Array.isArray(next)) openMenu(m.x, m.y, next) }}>
            {it.icon != null && <i>{it.icon}</i>}
            {it.label}
            {it.kbd && <kbd>{kbd(it.kbd)}</kbd>}
          </button>
        )
      )}
    </div>
  )
}

function Pop() {
  const p = useUi((s) => s.pop)!
  const { ref, style } = useClamp(p.x, p.y, p.below ? 'below' : 'above', p.below ? 36 : 0)
  return <div className="pop" ref={ref} style={style}>{p.node}</div>
}

function Confirm() {
  const c = useUi((s) => s.confirm)!
  const close = () => useUi.setState({ confirm: null })
  return (
    <div className="scrim cfm" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg" role="dialog" aria-label={c.title}>
        <h3>{c.title}</h3>
        {c.form ? <div className="dbody">{c.body}</div> : <p>{c.body}</p>}
        <div className="acts">
          <button className="btn ghost" autoFocus={c.cancelFirst} onClick={close}>{c.form?.no ?? (c.cancelFirst ? t('Cancel') : t('No'))}</button>
          <button className={c.form ? 'btn go' : 'btn danger'} autoFocus={!c.cancelFirst} onClick={() => { close(); Promise.resolve(c.onYes()).catch((e) => toast(errText(e))) }}>{c.yes}</button>
        </div>
      </div>
    </div>
  )
}

function Viewer() {
  const { images, i } = useUi((s) => s.view)!
  const close = () => useUi.setState({ view: null })
  const go = (d: number) => useUi.setState({ view: { images, i: (i + d + images.length) % images.length } })
  useEffect(() => {
    const key = (e: KeyboardEvent) => images.length > 1 && (e.key === 'ArrowRight' ? go(1) : e.key === 'ArrowLeft' && go(-1))
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  })
  const img = images[i]
  return (
    <div className="scrim imgbox" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <img src={img.src} alt={img.alt} onClick={close} />
      <p>{img.alt}{images.length > 1 && ` · ${i + 1}/${images.length}`}</p>
      {images.length > 1 && <>
        <button className="ibprev" aria-label={t('Previous')} onClick={() => go(-1)}><svg viewBox="0 0 24 24" aria-hidden><path d="M15 6l-6 6 6 6" /></svg></button>
        <button className="ibnext" aria-label={t('Next')} onClick={() => go(1)}><svg viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg></button>
      </>}
    </div>
  )
}

/** A sidebar header's "+ New" button, styled like the toolbar's .ib buttons. */
export const NewButton = ({ title, onClick }: { title: string; onClick: () => void }) => (
  <button className="ib" style={{ ['--c' as any]: 'var(--brand)' }} title={title} onClick={onClick}>
    <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 5v14M5 12h14" /></svg><span>{t('New')}</span>
  </button>
)

/** The call's window closed (or its event ended and it went quiet), or no one spoke for 10 minutes: the recording stops when the ring runs out. `bar`: a banner on the meeting's own page instead of the corner card. */
export function CallEnded({ until, bar }: { until: number; bar?: boolean }) {
  const [now, setNow] = useState(Date.now)
  const ask = useApp((s) => (s.meetLive?.endWhy === 'quiet' ? t('No one spoke for 10 minutes. Stop recording?') : t('Call ended. Stop recording?')))
  const title = useApp((s) => s.meetings.find((m) => m.id === s.meetLive?.id)?.title)
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250)
    // Enter / Esc answer it, unless they're typing somewhere
    const key = (e: KeyboardEvent) => {
      const ui = useUi.getState() // nor when a menu, a popover, a dialog or a focused control owns the key
      if ((e.key !== 'Enter' && e.key !== 'Escape') || ui.menu || ui.pop || ui.confirm || ui.view || (e.target as Element).closest?.('input, textarea, select, button, a, [role="button"], [role="menuitem"], [contenteditable]:not([contenteditable="false"])')) return
      e.preventDefault()
      e.stopPropagation()
      call(e.key === 'Enter' ? 'meetings:stop' : 'meetings:keep')
    }
    addEventListener('keydown', key, true)
    return () => { clearInterval(id); removeEventListener('keydown', key, true) }
  }, [])
  const left = Math.max(0, Math.ceil((until - now) / 1000))
  if (bar) return (
    <div className="wban warn" role="alertdialog" aria-label={ask}>
      <b>{ask}</b> <span>{t('It stops by itself in {n}s.', { n: left })}</span>
      <button className="btn" onClick={() => call('meetings:keep')}>{t('Keep recording')} <kbd>Esc</kbd></button>
      <button className="btn go" onClick={() => call('meetings:stop')}>{t('Stop now')} <kbd>↩</kbd></button>
    </div>
  )
  return (
    <div className="mended" role="alertdialog" aria-label={ask}>
      <span className="ring">
        <svg viewBox="0 0 36 36" aria-hidden><circle cx="18" cy="18" r="15" pathLength="100" /><circle cx="18" cy="18" r="15" pathLength="100" style={{ strokeDashoffset: 100 - (left / 30) * 100 }} /></svg>
        <b>{left}</b>
      </span>
      <div>
        <b>{ask}</b>
        <small>{title && `${title} · `}{t('It stops by itself in {n}s.', { n: left })}</small>
        <div className="mendb">
          <button className="btn" onClick={() => call('meetings:keep')}>{t('Keep recording')} <kbd>Esc</kbd></button>
          <button className="btn go" onClick={() => call('meetings:stop')}>{t('Stop now')} <kbd>↩</kbd></button>
        </div>
      </div>
    </div>
  )
}

export function Overlays() {
  const { menu, pop, confirm, view } = useUi()
  const toast = useApp((s) => s.toast)
  const undo = useApp((s) => s.toastUndo)
  const undoLabel = useApp((s) => s.toastLabel)
  // on the meeting's own page it's a banner there instead
  const ended = useApp((s) => (s.meetLive?.status === 'recording' && !(s.view === 'meetings' && s.meetSel.id === s.meetLive.id) ? s.meetLive.ended : undefined))
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Element
      if (!t.closest('.pop')) useUi.setState({ menu: null, pop: null })
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && useUi.setState({ menu: null, pop: null, confirm: null, view: null })
    const blur = () => useUi.setState({ menu: null, pop: null }) // a click in another app
    addEventListener('mousedown', down)
    addEventListener('keydown', key)
    addEventListener('blur', blur)
    return () => {
      removeEventListener('mousedown', down)
      removeEventListener('keydown', key)
      removeEventListener('blur', blur)
    }
  }, [])
  // The tab strip drags the window, so a click there never reaches the page: while something is open it doesn't.
  useEffect(() => void document.documentElement.classList.toggle('popping', !!(menu || pop)), [menu, pop])
  return (
    <>
      {pop && <Pop />}
      {menu && <Menu />}
      {confirm && <Confirm />}
      {view && <Viewer />}
      {ended && <CallEnded until={ended} />}
      {toast && <div className="toast" role="status">{toast}{undo && <button onClick={() => (undo(), set({ toast: null, toastUndo: null }))}>{undoLabel ?? t('Undo')}</button>}</div>}
    </>
  )
}
