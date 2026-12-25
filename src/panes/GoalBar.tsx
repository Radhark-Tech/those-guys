import { useEffect, useState } from 'react'
import { goalOf, type LogEntry } from '../../shared/types'
import { goalLine } from '../../shared/goal'
import { call } from '../api'
import { useApp } from '../state/store'
import { t } from '../../shared/i18n'

const G = ({ d, c = 'g' }: { d: string; c?: string }) => <svg className={c} viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const FLAG = 'M5 21V4M5 4h12l-2.5 4L17 12H5', CHECK = 'M5 12.5l4.5 4.5L19 7.5', CHEV = 'M6 9l6 6 6-6'
const at = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** Claude's /goal, over the composer while it's on: what it is and how it stands; open, what the last check said, and changing or ending it. */
export function GoalBar({ chatId, busy }: { chatId: string; busy: boolean }) {
  const goal = useApp((s) => goalOf(s.chats[chatId]?.meta))
  const needs = !!goal?.stuck && !busy
  const [open, setOpen] = useState(needs)
  const [draft, setDraft] = useState<string | null>(null)
  useEffect(() => { setOpen(needs) }, [needs, chatId])
  useEffect(() => setDraft(null), [goal?.text, chatId])
  if (!goal) return null
  const kind = goal.met ? 'met' : busy ? 'run' : needs ? 'wait' : 'off'
  const status = goal.ending ? t('Ends with this turn') : goal.met ? t('Met') : needs ? t('Needs you') : !busy ? t('Paused')
    : !goal.n ? t('Working') : goal.n === 1 ? t('Working · checked once') : t('Working · checked {n} times', { n: goal.n })
  const save = () => {
    const text = draft?.trim()
    if (text && text !== goal.text) void call('chats:goal', chatId, text)
    setDraft(null)
  }
  return (
    <section className="goalbar" data-kind={kind} aria-label={t('Goal')}>
      <button className="gbh" aria-expanded={open} onClick={() => setOpen(!open)}>
        {goal.met ? <G d={CHECK} /> : <i className="dot" />}
        <b title={goal.text}>{goal.text}</b>
        <span role="status">{status}</span>
        <G d={CHEV} c="chev" />
      </button>
      {open && (draft != null ? (
        <div className="gbb">
          <textarea autoFocus aria-label={t('Goal')} value={draft} onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') (e.stopPropagation(), setDraft(null)); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) (e.preventDefault(), save()) }} />
          <div className="acts"><button className="btn pri" disabled={!draft.trim()} onClick={save}>{t('Save goal')}</button><button onClick={() => setDraft(null)}>{t('Cancel')}</button></div>
        </div>
      ) : (
        <div className="gbb">
          <p>{goal.reason ?? t('Not checked yet. Claude checks it each time it would stop.')}</p>
          {!goal.met && !busy && <p className="sub">{t('Your next message picks it back up.')}</p>}
          <div className="acts">
            {!goal.met && !goal.ending && <button onClick={() => setDraft(goal.text)}>{t('Edit goal')}</button>}
            {!goal.ending && <button onClick={() => void call('chats:goal', chatId, '')}>{goal.met ? t('Dismiss') : t('End goal')}</button>}
          </div>
        </div>
      ))}
    </section>
  )
}

/** In the chat, where the goal paused (its idle checks folded), was met, or was ended (the last one can be picked up again). */
export function GoalRow({ e, chatId }: { e: Extract<LogEntry, { t: 'goal' }>; chatId: string }) {
  const [open, setOpen] = useState(false)
  const again = useApp((s) => e.state === 'ended' && !goalOf(s.chats[chatId]?.meta) && s.chats[chatId]?.entries.findLast((x) => x.t === 'goal') === e)
  return (
    <div className="goalrow">
      <div>
        <G d={e.state === 'met' ? CHECK : FLAG} />
        <span>{goalLine(e)}</span>
        {!!e.checks?.length && <button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('Hide checks') : t('Show checks')}</button>}
        {again && <button onClick={() => void call('chats:goal', chatId, e.text)}>{t('Pick it up again')}</button>}
      </div>
      {open && <ul>{e.checks!.map((c, i) => <li key={i}>{at(c.at)} · {c.reason}{c.reply && <q>{c.reply}</q>}</li>)}</ul>}
    </div>
  )
}
