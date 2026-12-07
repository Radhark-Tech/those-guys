import { useLayoutEffect, useRef, useState } from 'react'
import { kbd } from '../api'
import { t } from '../../shared/i18n'
import { toolDigest } from './digest'
import type { Steps } from './turnSteps'

/** Closed, half the chat (the transcript below it), or all of it. */
export type StepsSize = 0 | 1 | 2

const G = ({ d }: { d: string }) => <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const CHECK = 'M5 12.5l4.5 4.5L19 7.5', CHEV = 'M6 9l6 6 6-6'
const GROW = 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5', SHRINK = 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5'
const took = (s: { start?: number; end?: number }) => {
  if (!s.start || !s.end) return ''
  const sec = Math.max(1, Math.round((s.end - s.start) / 1000))
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

/**
 * The strip over a chat: which step of its plan the agent is on. Click or ⌘⇧S drops the steps down above the
 * transcript; the size button gives them the whole chat.
 */
export function StepsBar({ s, busy, size, setSize, color }: { s: Steps; busy: boolean; size: StepsSize; setSize: (v: StepsSize) => void; color: string }) {
  const ac = { ['--ac' as any]: `var(${color})` }
  const [open, setOpen] = useState<Set<number>>(new Set())
  const box = useRef<HTMLDivElement>(null)
  const n = s.steps.length
  const cur = s.steps.findIndex((x) => x.status === 'active')
  const doneN = s.steps.filter((x) => x.status === 'done').length
  const finished = !busy
  const at = cur >= 0 ? cur : s.steps.findIndex((x) => x.status === 'pending') // between steps: the next one
  const now = s.steps[at] ?? s.steps.at(-1)!
  const label = (text: string) => text || t('Getting started')
  // the current step in view when it opens, grows or moves on: from the top if it shows there, else with the step before it
  useLayoutEffect(() => {
    const el = box.current
    const li = el?.querySelector<HTMLElement>('li.now')
    if (!el) return
    if (!li) return void (el.scrollTop = 0)
    const top = (x: HTMLElement) => x.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
    const end = top(li) + li.offsetHeight, prev = li.previousElementSibling as HTMLElement | null
    el.scrollTop = end <= el.clientHeight ? 0 : prev && end - top(prev) + 8 <= el.clientHeight ? top(prev) - 8 : top(li) - 8
  }, [size, cur, n])
  const toggle = (i: number) => setOpen((o) => { const x = new Set(o); x.has(i) ? x.delete(i) : x.add(i); return x })
  return (
    <>
      <div className={`stbar${finished ? ' fin' : ''}`} style={ac} role="button" tabIndex={0} aria-expanded={size > 0}
        title={kbd(t('Steps: click to show or hide · ⌘⇧S opens, then full size, then closes'))}
        onClick={() => setSize(size ? 0 : 1)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setSize(size ? 0 : 1))}>
        <span className="dot" />
        <span className="n">{finished ? t('{done} of {n} done', { done: doneN, n }) : t('Step {i} of {n}', { i: at >= 0 ? at + 1 : n, n })}</span>
        <b>{finished ? t('Finished') : label(now.text)}</b>
        <span className="ticks" aria-hidden>{s.steps.map((x, i) => <i key={i} className={x.status === 'done' ? 'd' : x.status === 'active' ? 'c' : ''} />)}</span>
        <kbd>{kbd('⌘⇧S')}</kbd>
        <button className="sz" title={size === 2 ? t('Back to half, the chat below') : t('Full size: take the whole chat')} aria-label={size === 2 ? t('Shrink') : t('Full size')}
          onClick={(e) => { e.stopPropagation(); setSize(size === 2 ? 1 : 2) }}><G d={size === 2 ? SHRINK : GROW} /></button>
        <svg className="chev" viewBox="0 0 24 24" aria-hidden><path d={CHEV} /></svg>
      </div>
      {size > 0 && (
        <div className={`stdrop${size === 2 ? ' full' : ''}`} style={ac} ref={box} onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), setSize(size === 2 ? 1 : 0))}>
          {s.goal && <div className="goal">{t('Goal')} <b>{s.goal}</b></div>}
          <div className="sbar"><i style={{ ['--p' as any]: `${Math.round((doneN / n) * 100)}%` }} /><span>{t('{done} of {n} steps', { done: doneN, n })}</span><span>{s.planned ? t('The agent’s plan') : t('From the agent’s messages')}</span></div>
          <ol>
            {s.steps.map((x, i) => {
              const cls = x.status === 'done' ? 'done' : x.status === 'active' ? 'now' : 'todo'
              const work = [...x.calls, ...x.agents]
              const live = x.status === 'active' ? x.calls.findLast((c) => c.ok === undefined) : undefined
              const failed = work.filter((c) => c.ok === false).length
              return (
                <li key={i} className={`${cls}${open.has(i) ? ' open' : ''}`}>
                  <span className="nd">{cls === 'done' && <G d={CHECK} />}</span>
                  <div className="hd2" role={work.length ? 'button' : undefined} onClick={() => work.length && toggle(i)}>
                    <b>{label(x.text)}</b>
                    {work.length > 0 && <svg className="chev" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>}
                    <small>{cls === 'now' ? t('now') : cls === 'done' ? took(x) : ''}</small>
                  </div>
                  {work.length > 0 && (
                    <div className="dg">
                      {toolDigest(work.map((c) => c.name))}
                      {failed > 0 && <span className="er"> · {t('{n} failed', { n: failed })}</span>}
                      {live && <em> · {live.name}({live.summary})</em>}
                    </div>
                  )}
                  {open.has(i) && (
                    <div className="calls">
                      {x.calls.map((c) => <div key={c.id} className={c.ok === false ? 'er' : c.ok === undefined ? 'run' : ''}><span className="bl">●</span> {c.name}({c.summary})</div>)}
                    </div>
                  )}
                  {x.agents.length > 0 && cls !== 'todo' && (
                    <div className="subs">
                      {x.agents.map((c) => (
                        <div key={c.id} className={`sub${c.ok === undefined && busy ? ' run' : ''}`}>
                          <b>{c.ok === undefined && busy ? <i className="sp" /> : c.ok === false ? null : <G d={CHECK} />}{c.summary || t('Agent')}</b>
                          <span>{c.ok === undefined ? (busy ? t('Working…') : t('Stopped')) : c.ok ? t('Done') : t('Failed')}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </li>
              )
            })}
          </ol>
        </div>
      )}
    </>
  )
}
