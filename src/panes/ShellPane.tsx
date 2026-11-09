import { useEffect, useRef, useState } from 'react'
import { call } from '../api'
import { getTerm, peekTerm, disposeTerm } from './terms'
import { replacePty, shellAt } from '../state/actions'
import type { Pane } from '../state/store'
import { t } from '../../shared/i18n'

/** A real shell. The xterm lives in terms.ts; this only attaches it and keeps it fitted. */
export function ShellPane({ pid, pane, focused }: { pid: string; pane: Pane; focused: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  // A terminal attaches only once its shell is known to be alive; a cached one for a dead shell shows stale output.
  const known = () => (peekTerm(pane.ptyId!)?.exited === false ? 'live' : 'check')
  const [status, setStatus] = useState<'check' | 'live' | 'dead'>(known)
  const dead = status === 'dead'
  const [starting, setStarting] = useState(false) // a second click would start a second shell, left with no pane

  useEffect(() => {
    let cancelled = false
    setStatus(known())
    call('pty:alive', pane.ptyId!).then(async (alive) => {
      if (cancelled) return
      if (alive) return setStatus('live')
      disposeTerm(pane.ptyId!)
      // Shells don't survive an app restart or a project close. A plain shell comes back where it was, with its output; a command waits for you.
      if (!pane.cmd) replacePty(pid, pane.sid, await call('pty:create', pid, undefined, pane.ptyId))
      else setStatus('dead')
    })
    return () => {
      cancelled = true
    }
  }, [pane.ptyId])

  // The branch chip follows the shell's folder: the hook reports it at each prompt.
  useEffect(() => window.tg.on((ch, p) => void (ch === 'pty:where' && p.id === pane.ptyId && shellAt(pid, pane.sid, p.where))), [pane.ptyId])

  // A command ending while it's shown waits for you too (a plain shell that exits is just closed output).
  useEffect(() => {
    if (!pane.cmd) return
    return window.tg.on((ch, p) => {
      if (ch === 'pty:exit' && p.id === pane.ptyId) (disposeTerm(p.id), setStatus('dead'))
    })
  }, [pane.ptyId, pane.cmd])

  useEffect(() => {
    if (status !== 'live' || !host.current) return
    const e = getTerm(pane.ptyId!)
    host.current.appendChild(e.el)
    const fit = () => {
      try {
        e.fit.fit()
      } catch {}
    }
    const ro = new ResizeObserver(fit)
    ro.observe(host.current)
    fit()
    // Detach on switch: this pane may be reused for another project's shell, and a leftover element would cover it.
    return () => {
      ro.disconnect()
      e.el.remove()
    }
  }, [pane.ptyId, status])

  useEffect(() => {
    if (focused && status === 'live') getTerm(pane.ptyId!).term.focus()
  }, [focused, status, pane.ptyId])

  if (dead) {
    const [before, after] = t('Run {cmd} again').split('{cmd}')
    return (
      <div className="deadpane">
        <span>{t('This shell isn’t running anymore.')}</span>
        <button className="btn go" disabled={starting} onClick={async () => {
          setStarting(true)
          try {
            replacePty(pid, pane.sid, await call('pty:create', pid, pane.cmd, pane.ptyId))
          } finally {
            setStarting(false)
          }
        }}>
          ▶ {before}<code>{pane.cmd}</code>{after}
        </button>
      </div>
    )
  }
  return <div className="termhost" ref={host} />
}
