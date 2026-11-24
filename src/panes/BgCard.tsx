import { useState } from 'react'
import { call, isWin } from '../api'
import { addPane } from '../state/actions'
import { useApp } from '../state/store'
import type { BgTask } from '../../shared/types'
import { shq } from '../../shared/os'
import { t } from '../../shared/i18n'
import { dur, useNow } from './WorkflowCard'

const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

/**
 * A command Claude left running in the background, where it started: what it does in the agent's words (the command
 * itself on hover; the command when it gave none), its latest output as it comes, Stop, and the
 * whole output in a shell pane. Once it ends, one line saying how; its last lines a click away.
 */
export function BgCard({ pid, chatId, id, ended }: { pid: string; chatId: string; id: string; ended?: BgTask }) {
  const live = useApp((s) => s.liveBgs[chatId]?.[id])
  const b = ended ?? live
  const running = b?.status === 'running'
  const now = useNow(running)
  const [open, setOpen] = useState(false)
  if (!b) return null
  const follow = () => b.file && addPane(pid, 'shell', { cmd: isWin ? `Get-Content -Wait -Tail 200 ${shq(b.file, true)}` : `tail -n 200 -f ${shq(b.file, false)}`, name: b.command.split(/\s/)[0] })
  if (running)
    return (
      <div className="bgc">
        <div className="bgh">
          <span className="sp" aria-hidden />
          {b.about ? <span className="bgcmd" title={b.command}>{b.about}</span> : <code className="bgcmd" title={b.command}>{b.command}</code>}
          <span className="bgt">{clock(now - b.startedAt)}</span>
          <button className="bga" onClick={() => void call('chats:stopTask', chatId, b.taskId)}>{t('Stop')}</button>
          {b.file && <button className="bga" onClick={follow}>{t('Open in shell')}</button>}
        </div>
        <div className="bgsub">{t('running in the background')}</div>
        {b.tail && <pre className="bglog">{b.tail}</pre>}
      </div>
    )
  const how = { completed: t('finished'), failed: t('failed'), stopped: t('stopped'), running: '' }[b.status]
  return (
    <div className="bgc done">
      <div className="bgh">
        <span className={`bgdot ${b.status}`} aria-hidden />
        {b.about ? <span className="bgcmd" title={b.command}>{b.about}</span> : <code className="bgcmd" title={b.command}>{b.command}</code>}
        <span className="bgt">· {how} {b.endedAt ? t('in {d}', { d: dur(b.endedAt - b.startedAt) }) : ''}</span>
        {b.tail && <button className="bga" aria-expanded={open} onClick={() => setOpen(!open)}>{t('Output')}</button>}
      </div>
      {open && b.tail && <pre className="bglog">{b.tail}</pre>}
    </div>
  )
}
