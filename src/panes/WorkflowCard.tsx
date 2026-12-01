import { useEffect, useId, useState } from 'react'
import { call } from '../api'
import { useApp } from '../state/store'
import type { WorkflowView } from '../../shared/types'
import { t } from '../../shared/i18n'

const Ic = ({ d }: { d: string }) => <svg className="wfi" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const FLOW = 'M6 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM18 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM12 15.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM6 8.5v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-2M12 13.5v2'
const CHECK = 'M5 12l5 5 9-10'
const CHEV = 'M9 6l6 6-6 6'
const UP = 'M6 15l6-6 6 6'
const DOWN = 'M6 9l6 6 6-6'

const tok = (n = 0) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
export const dur = (ms = 0) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}

type Agent = WorkflowView['agents'][number]
const phaseState = (agents: Agent[]) =>
  agents.length && agents.every((a) => a.state === 'done' || a.state === 'failed') ? 'done' : agents.some((a) => a.state !== 'queued') ? 'now' : 'next'

/** The clock while something runs: re-renders every second until it ends. */
export function useNow(running: boolean) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!running) return
    const i = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(i)
  }, [running])
  return now
}

/** The bar's mark: a core (the task) with agents orbiting it, in the Plasma gradient. */
function Orbit() {
  const g = `wfo${useId().replace(/:/g, '')}` // one gradient per bar
  const f = `url(#${g})`
  return (
    <svg className="wforbit" viewBox="0 0 24 24" aria-hidden>
      <defs><linearGradient id={g} x1="0" y1="0" x2="1" y2="1"><stop offset="0" style={{ stopColor: 'var(--glow, #A855F7)' }} /><stop offset=".5" style={{ stopColor: 'var(--glow, #EC4899)' }} /><stop offset="1" style={{ stopColor: 'var(--glow-b, #FB923C)' }} /></linearGradient></defs>
      <g fill="none" stroke={f} strokeWidth="1.6">
        <ellipse cx="12" cy="12" rx="9" ry="4" opacity=".5" />
        <ellipse cx="12" cy="12" rx="9" ry="4" opacity=".5" transform="rotate(60 12 12)" />
      </g>
      <circle cx="12" cy="12" r="3.2" fill={f} />
      <g className="wfsat"><circle cx="21" cy="12" r="1.6" fill={f} /></g>
      <g className="wfsat slow"><circle cx="3" cy="12" r="1.6" fill={f} /></g>
    </svg>
  )
}

/**
 * The chat's running workflows, pinned over the composer so they stay in view however far the chat goes: the phase it's
 * in, how many agents run, how far along. Click one for every phase and agent.
 */
export function WorkflowBars({ chatId }: { chatId: string }) {
  const flows = Object.values(useApp((s) => s.liveFlows[chatId]) ?? {})
  const [open, setOpen] = useState<string | null>(null)
  const now = useNow(flows.length > 0)
  if (!flows.length) return null
  return (
    <div className="wfbars">
      {flows.map((wf) => {
        const done = wf.agents.filter((a) => a.state === 'done' || a.state === 'failed').length
        const running = wf.agents.filter((a) => a.state === 'running').length
        const phase = wf.phases.find((_, i) => wf.agents.some((a) => a.phase === i && a.state !== 'done' && a.state !== 'failed'))
        const where = !wf.agents.length ? t('Starting…') : running ? t('{n} running', { n: running }) : t('{n} of {m} done', { n: done, m: wf.agents.length })
        const shown = open === wf.id
        return (
          <div key={wf.id} className="wfpin">
            {shown && <div className="wfdrawer"><WorkflowCard chatId={chatId} wf={wf} /></div>}
            <button className="wfbar" aria-expanded={shown} onClick={() => setOpen(shown ? null : wf.id)}>
              <Orbit />
              <b>{wf.name || t('Workflow')}</b>
              <span className="wfwhere">{phase ? `${phase} · ${where}` : where}</span>
              <span className="wfprog"><em style={{ width: `${wf.agents.length ? (done / wf.agents.length) * 100 : 0}%` }} /><i className="wfcomet" /></span>
              <span className="wfm">{dur(now - wf.startedAt)}</span>
              <Ic d={shown ? DOWN : UP} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

/** A Claude workflow: phases as a stepper, each phase's agents and what they did. In the bar's drawer while it runs, under its Workflow call once it ended. */
export function WorkflowCard({ chatId, wf }: { chatId: string; wf: WorkflowView }) {
  const running = wf.status === 'running'
  const now = useNow(running)
  const [open, setOpen] = useState<Record<number, boolean>>({}) // phases unfolded or folded by hand
  const tokens = wf.agents.reduce((n, a) => n + (a.tokens ?? 0), 0)
  // no phases declared: one unnamed group
  const groups = wf.phases.length ? wf.phases.map((title, i) => ({ title, agents: wf.agents.filter((a) => a.phase === i) })) : [{ title: '', agents: wf.agents }]
  const ended = { completed: '', failed: t('Failed'), stopped: t('Stopped'), running: '' }[wf.status]

  return (
    <div className={`wfc ${wf.status}`}>
      <div className="wfh">
        {running ? <Orbit /> : <span className="wfmark"><Ic d={FLOW} /></span>}
        <div className="wft"><b>{wf.name || t('Workflow')}</b>{wf.description && <small>{wf.description}</small>}</div>
        {running && <span className="wfprog"><em style={{ width: `${wf.agents.length ? (wf.agents.filter((a) => a.state === 'done' || a.state === 'failed').length / wf.agents.length) * 100 : 0}%` }} /><i className="wfcomet" /></span>}
        <span className="wfm">{ended && <span className="er">{ended} · </span>}{dur((wf.endedAt ?? now) - wf.startedAt)}{tokens > 0 && ` · ${t('{n} tokens', { n: tok(tokens) })}`}</span>
        {running && <button className="wfstop" onClick={() => void call('chats:stopTask', chatId, wf.taskId)}>{t('Stop')}</button>}
      </div>
      {wf.phases.length > 1 && (
        <div className="wfsteps">
          {groups.map((g, i) => {
            const st = phaseState(g.agents)
            return (
              <span key={i} className="wfstep-wrap">
                {i > 0 && <span className="wfline" />}
                <span className={`wfstep ${st}`}>{st === 'done' ? <span className="wfn"><Ic d={CHECK} /></span> : <span className="wfn">{i + 1}</span>}<b>{g.title}</b><small>{g.agents.filter((a) => a.state === 'done').length}/{g.agents.length}</small></span>
              </span>
            )
          })}
        </div>
      )}
      <div className="wfbody">
        {!wf.agents.length && <div className="wfempty">{t('Starting…')}</div>}
        {groups.map((g, i) => {
          const st = phaseState(g.agents)
          if (!g.agents.length && wf.phases.length) return null
          const shown = open[i] ?? st !== 'done' // a finished phase folds to one line
          const time = g.agents.reduce((n, a) => Math.max(n, a.durationMs ?? 0), 0)
          return (
            <div key={i}>
              {g.title && (
                <button className={`wfg${shown ? ' open' : ''}`} onClick={() => setOpen({ ...open, [i]: !shown })} aria-expanded={shown}>
                  <Ic d={CHEV} /><b>{g.title}</b>
                  <small>{st === 'done' ? (g.agents.length === 1 ? t('1 agent · done · {time}', { time: dur(time) }) : t('{n} agents · all done · {time}', { n: g.agents.length, time: dur(time) })) : st === 'now' ? t('running') : t('waiting')}</small>
                </button>
              )}
              {shown && g.agents.map((a, j) => (
                <div key={j} className={`wfa ${a.state}`}>
                  <span className="wfdot">{a.state === 'done' ? <Ic d={CHECK} /> : a.state === 'running' ? <i /> : null}</span>
                  <div className="wfab">
                    <div className="wfal">
                      <b title={a.label}>{a.label}</b>
                      {a.model && <span className="wfam">{a.model.replace(/^claude-/, '')}</span>}
                      <span className="wfam">
                        {a.state === 'queued' ? t('queued') : [a.tokens != null && tok(a.tokens), a.toolCalls != null && t('{n} tools', { n: a.toolCalls }), a.durationMs != null && dur(a.durationMs)].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                    {a.state === 'done' || a.state === 'failed' ? a.result && <div className="wfr">→ {a.result}</div> : a.tool && <div className="wfnow">{a.tool}</div>}
                  </div>
                </div>
              ))}
            </div>
          )
        })}
      </div>
    </div>
  )
}
