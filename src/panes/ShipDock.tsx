import { useEffect, useState } from 'react'
import { useApp } from '../state/store'
import { call } from '../api'
import { t } from '../../shared/i18n'

const C = 2 * Math.PI * 6 // the ring's length

/**
 * /ship's watch, over the composer for as long as the chat's pull request is watched: the loop as a ring (it fills until
 * the app looks again, spins while a turn works on the pull request, closes green once it's ready), how the pull request
 * stands, and Stop. A click opens its checks by name and why each pass woke.
 */
export function ShipDock({ chatId, busy }: { chatId: string; busy: boolean }) {
  const job = useApp((s) => s.chats[chatId]?.meta.crons?.find((c) => c.watch))
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => new Date())
  const w = job?.watch
  const idle = !!w && !busy
  useEffect(() => {
    if (!idle) return
    setNow(new Date())
    const id = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(id)
  }, [idle])
  if (!job || !w) return null
  const s = w.snap
  const checks = s?.checks ?? []
  const failing = checks.filter((c) => c.st === 'fail').map((c) => c.name).filter(Boolean).join(', ')
  const kind = busy ? 'work' : s?.conflict || s?.ci === 'fail' ? 'fail' : s?.ci === 'ok' ? 'ok' : 'wait'
  const left = (now.getMinutes() % 2 ? 60 : 120) - now.getSeconds() // the app looks on even minutes (watchTick)
  const status = busy ? `${t('Pass {n}', { n: w.passes + 1 })} · ${w.passes ? w.log?.at(-1) ?? t('working') : t('review')}`
    : !s ? t('first look coming')
    : s.conflict ? t('conflicts with the base branch')
    : s.ci === 'fail' ? (failing ? t('checks failing: {names}', { names: failing }) : t('checks failing'))
    : s.ci === 'pending' ? t('checks running, {done} of {n} done', { done: checks.filter((c) => c.st !== 'run').length, n: checks.length })
    : s.ci === 'ok' ? t('ready to merge: checks pass, nothing conflicts')
    : t('no checks yet')
  const repo = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(w.url)?.[1]
  return (
    <div className="shipdk" data-kind={kind}>
      <div className="dkl" onClick={() => setOpen(!open)}>
        <svg className="ring" viewBox="0 0 16 16" aria-hidden="true">
          <circle className="bg" cx="8" cy="8" r="6" />
          <circle className="fg" cx="8" cy="8" r="6" strokeDasharray={C} strokeDashoffset={kind === 'work' ? C * 0.7 : kind === 'wait' ? (C * left) / 120 : 0} />
        </svg>
        {!busy && <b>{t('Watching')}</b>}
        <a href={w.url} title={w.url} onClick={(e) => { e.preventDefault(); e.stopPropagation(); window.open(w.url) }}>
          {repo ?? ''}#{w.pr}
          <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5h5v5M9.5 2.5l-7 7" /></svg>
        </a>
        <button className="st" aria-expanded={open} title={t('Checks and passes')}>{status}</button>
        <span className="nx">{busy ? '' : kind === 'ok' ? t('merging is yours') : t('looks again in {time}', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}</span>
        <button className="stop" title={t('Stop watching this pull request')} onClick={(e) => { e.stopPropagation(); void call('loops:cancel', chatId, job.id) }}>{t('Stop')}</button>
      </div>
      {open && (
        <div className="dkx">
          <section>
            <h6>{t('Checks')}</h6>
            {checks.length ? checks.map((c, i) => <div key={i}><i className={`dot ${c.st}`} />{c.name || t('check')}</div>) : <div>{t('no checks yet')}</div>}
          </section>
          <section>
            <h6>{t('Passes')}</h6>
            <div>{t('Pass {n}', { n: 1 })} · {t('review')}</div>
            {(w.log ?? []).map((why, i) => <div key={i}>{t('Pass {n}', { n: i + 2 })} · {why}</div>)}
          </section>
        </div>
      )}
    </div>
  )
}
