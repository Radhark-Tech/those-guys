import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { acct, acctColor, acctLogo, acctName, effortLabel, effortsOf, modelLabel, recentModels, sameModel, shown } from '../state/store'
import { closeMenu, closePop, menuAt, popAt, useUi, type MenuItem } from '../ui'
import { useCodexFast } from '../chrome/Onboarding'
import type { ModelChoice, Provider } from '../../shared/types'
import { t } from '../../shared/i18n'
import { wheelSteps } from './wheel'

const CLICK = 230 // how long a click waits for a second one before it opens the settings
const DOUBLE = 400
const SETTLE = 700 // a swiped-to model is picked once the swiping stops this long
const TIP = 1000

/**
 * The composer's model: a click opens its settings, a double click the recent models. Swiping sideways on it goes through
 * those, and scrolling moves the effort. A swipe only shows the model until it settles, so passing three on the way to a
 * fourth is one switch in the chat and doesn't reorder the recent ones.
 */
export function ModelButton({ model, exclude, settings, onPick, stepEffort, focusDraft }: {
  model: ModelChoice; exclude?: Provider[]; settings: ReactNode; onPick: (m: ModelChoice) => void
  /** Filled in here, for the shortcut in the composer's text. */
  stepEffort: RefObject<(by: 1 | -1) => void>; focusDraft: () => void
}) {
  const btn = useRef<HTMLButtonElement>(null)
  const tipEl = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<ModelChoice | null>(null)
  const [tip, setTip] = useState<{ on: boolean; node: ReactNode }>({ on: false, node: null })
  // what a gesture keeps between events, which can come faster than renders
  const g = useRef({ preview: null as ModelChoice | null, order: null as ModelChoice[] | null, opened: null as unknown, wasOpen: false, clicked: -Infinity, click: 0, settle: 0, tip: 0 }).current
  const open = useUi((s) => !!g.opened && (s.pop?.node === g.opened || s.menu?.items === g.opened))
  const cur = preview ?? model
  const fast = useCodexFast(cur)

  const show = (m: ModelChoice | null) => setPreview((g.preview = m))
  const settle = () => {
    clearTimeout(g.settle)
    const m = g.preview
    if (!m) return
    show(null)
    if (!sameModel(m, model)) onPick(m)
  }
  const say = (node: ReactNode) => {
    setTip({ on: true, node })
    clearTimeout(g.tip)
    g.tip = window.setTimeout(() => setTip((x) => ({ ...x, on: false })), TIP)
  }
  /** Ultracode carries over within the account it's on, as in the picker. */
  const recent = () => recentModels(model, exclude).map((m) => (model.ultracode && m.accountId === model.accountId ? { ...m, ultracode: true } : m))

  const stepModel = (by: 1 | -1) => {
    if (open) closePop(), closeMenu()
    const now = g.preview ?? model
    const order = (g.order ??= [model, ...recent()]) // stays put while the pointer does, so swiping back gets back
    if (order.length < 2) {
      g.order = null
      return say(<span className="mnone">{t('No other recent models yet')}</span>)
    }
    const next = order[(order.findIndex((m) => sameModel(m, now)) + by + order.length) % order.length]
    const el = btn.current!
    el.style.minWidth = `${el.offsetWidth}px` // a shorter name must not pull it out from under the pointer
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) el.querySelector('.agt')?.animate([{ transform: `translateX(${by * 10}px)`, opacity: 0.2 }, { transform: 'none', opacity: 1 }], { duration: 150, easing: 'ease-out' })
    show(next)
    say(order.map((m) => (
      <span key={`${m.accountId}:${m.model}`} className={`mstop${sameModel(m, next) ? ' on' : ''}`}>
        <span className="ag">{acctLogo(m.accountId)}</span>{modelLabel(m)}
        {order.some((x) => x !== m && x.model === m.model) && <small>{shown(acct(m.accountId)?.account.label ?? '')}</small>}
      </span>
    )))
    clearTimeout(g.settle)
    g.settle = window.setTimeout(() => live.current.settle(), SETTLE)
  }
  const step = (by: 1 | -1) => {
    if (open) closePop(), closeMenu() // the picker keeps its own copy of the choice
    const now = g.preview ?? model
    const efforts = effortsOf(now)
    if (!efforts.length) return say(<span className="mnone">{t('{model} has no effort levels', { model: modelLabel(now) })}</span>)
    const effort = efforts[efforts.indexOf(now.effort) + by] ?? now.effort
    if (effort !== now.effort) {
      const next = { ...now, effort }
      clearTimeout(g.settle)
      show(null)
      if (g.order) g.order = g.order.map((m) => (sameModel(m, next) ? next : m))
      onPick(next)
    }
    say(<span className="meff">{efforts.map((e) => <span key={e} aria-checked={e === effort}>{effortLabel(e)}</span>)}</span>)
  }
  const rest = () => {
    settle()
    g.order = null
    btn.current?.style.removeProperty('min-width')
  }
  const live = useRef({ stepModel, step, settle })
  live.current = { stepModel, step, settle }
  stepEffort.current = step

  const openSettings = () => {
    clearTimeout(g.click)
    rest()
    setTip((x) => ({ ...x, on: false }))
    g.opened = settings
    popAt(btn.current!, settings)
  }
  const openRecent = () => {
    settle()
    const list = recent()
    if (!list.length) return openSettings()
    clearTimeout(g.click)
    rest()
    setTip((x) => ({ ...x, on: false }))
    const items: MenuItem[] = [{ heading: t('Recent models') }, ...list.map((m) => ({
      icon: <span className="ag">{acctLogo(m.accountId)}</span>,
      label: <><span className="agt"><b>{modelLabel(m)}</b>{effortsOf(m).length > 0 && <small>· {effortLabel(m.effort).toLowerCase()}</small>}</span><small className="mby">{acctName(m.accountId)}</small></>,
      onClick: () => { onPick(m); focusDraft() },
    }))]
    g.opened = items
    menuAt(btn.current!, items, true)
    setTimeout(() => document.querySelector<HTMLElement>('.pop.menu [role="menuitem"]')?.focus()) // hidden while it's being placed; Enter goes to the last one used
  }

  useEffect(() => {
    const el = btn.current!
    const wheel = wheelSteps((axis, dir) => (axis === 'x' ? live.current.stepModel(dir) : live.current.step(dir)))
    let elsewhere = -Infinity
    const on = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return
      e.preventDefault()
      // scrolling the chat and drifting onto the button, still going, isn't meant for it
      if (e.timeStamp - elsewhere < 140) return void (elsewhere = e.timeStamp)
      // up is up for the fingers, whichever way macOS scrolls content
      const by = (e as WheelEvent & { webkitDirectionInvertedFromDevice?: boolean }).webkitDirectionInvertedFromDevice ? -1 : 1
      wheel.read(e.deltaX * by, e.deltaY * by, e.timeStamp)
    }
    const off = (e: WheelEvent) => void (el.contains(e.target as Node) || (elsewhere = e.timeStamp))
    el.addEventListener('wheel', on, { passive: false })
    addEventListener('wheel', off, { passive: true, capture: true })
    return () => {
      wheel.stop()
      el.removeEventListener('wheel', on)
      removeEventListener('wheel', off, { capture: true })
      clearTimeout(g.click)
      clearTimeout(g.tip)
      live.current.settle()
    }
  }, [g])
  // any key picks the model on show first, so Enter sends to the one you see
  useEffect(() => {
    if (!preview) return
    const key = () => live.current.settle()
    addEventListener('keydown', key, true)
    return () => removeEventListener('keydown', key, true)
  }, [preview])
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && focusDraft()
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [open])
  useLayoutEffect(() => {
    const el = tipEl.current!
    const at = el.querySelector<HTMLElement>('.on')
    if (at) el.scrollLeft = at.offsetLeft - (el.clientWidth - at.offsetWidth) / 2
  }, [tip])

  return (
    <span className="mbtn" style={{ ['--ac' as any]: `var(${acctColor(cur.accountId)})` }}>
      <button ref={btn} className="agent" aria-haspopup="true" aria-expanded={open}
        title={`${acctName(cur.accountId)}\n${t('Double-click for recent models. Swipe sideways to switch, scroll for effort.')}`}
        onPointerDown={() => { g.wasOpen = open }} // the press itself closes what's open
        onPointerLeave={rest}
        onClick={(e) => {
          if (!e.detail) return open ? (closePop(), closeMenu()) : openSettings() // from the keyboard, or /login
          clearTimeout(g.click)
          const twice = e.timeStamp - g.clicked < DOUBLE
          g.clicked = twice || g.wasOpen ? -Infinity : e.timeStamp
          if (twice) return openRecent()
          if (!g.wasOpen) g.click = window.setTimeout(openSettings, CLICK)
        }}>
        <span className="ag">{acctLogo(cur.accountId)}</span>
        <span className="agt"><b>{modelLabel(cur)}</b><small>· {effortLabel(cur.effort).toLowerCase()}{fast && <span className="fast-mark" title={t('Fast mode')}> <svg viewBox="0 0 12 16" aria-hidden><path d="M7.5 1 1 9h4l-.6 6L11 6.6H7z" /></svg>Fast</span>}{cur.ultracode && acct(cur.accountId)?.account.provider === 'claude' && <> · <span className="uct">Ultracode</span></>}</small></span>
        <svg className="g cv" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
      </button>
      <div ref={tipEl} className={`mtip${tip.on ? ' show' : ''}`} aria-hidden>{tip.node}</div>
    </span>
  )
}
