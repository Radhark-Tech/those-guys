import { useState } from 'react'
import { useApp } from '../state/store'
import { openWorkflow } from '../state/actions'
import { set } from '../state/store'
import { popAt, closePop } from '../ui'
import { call } from '../api'
import { t, dateLocale } from '../../shared/i18n'
import type { InboxItem } from '../../shared/types'

const TONE: Record<InboxItem['tone'], string> = { ok: '--ok', warn: '--warn', err: '--err' }
const BELL = 'M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0'
const ago = (at: number) => new Date(at).toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' })

/** The bell at the right of the project tabs: what's waiting on you (loops write to it), with each item's action. */
export function BellButton() {
  const n = useApp((s) => s.inbox.filter((x) => !x.read).length)
  return (
    <button className="portsbtn bell" title={n ? t('Notifications · {n} waiting', { n }) : t('Notifications')} aria-label={t('Notifications')} onClick={(e) => popAt(e.currentTarget, <BellPop />)}>
      <svg viewBox="0 0 24 24" aria-hidden><path d={BELL} /></svg>
      {n > 0 && <span className="n">{n}</span>}
    </button>
  )
}

function BellPop() {
  const items = useApp((s) => s.inbox)
  const [all, setAll] = useState(false)
  const list = all ? items : items.filter((x) => !x.read)
  const done = (x: InboxItem) => void call('inbox:read', x.id)
  const open = (x: InboxItem) => {
    done(x)
    closePop()
    if (x.act === 'you' || x.act === 'fact') set({ view: 'you', youPage: 'home' })
    else if (x.act === 'slack') set({ view: 'you', youPage: 'slack', slackSheet: true })
    else if (x.loopId) openWorkflow(x.loopId, x.chatId)
  }
  const acts = (x: InboxItem) => {
    const go = (f: () => unknown) => () => (f(), done(x))
    return (
      <div className="acts">
        {x.act === 'review' && x.url && <button className="link" onClick={go(() => window.open(x.url))}>{t('Review PR')}</button>}
        {x.act === 'keep' && x.chatId && <button className="link" onClick={go(() => call('loops:keep', x.chatId!))}>{t('Keep going')}</button>}
        {x.act === 'now' && x.chatId && <button className="link" onClick={go(() => call('loops:now', x.chatId!))}>{t('Start now anyway')}</button>}
        {x.act === 'resume' && x.loopId && <button className="link" onClick={go(() => call('loops:resume', x.loopId!))}>{t('Turn it back on')}</button>}
        {x.act === 'fact' && x.factIds && <>
          <button className="link" onClick={go(() => call('brain:keep', x.factIds!, true))}>{t('Keep for every loop')}</button>
          <button className="link q" onClick={go(() => call('brain:keep', x.factIds!, false))}>{t('Only in that loop')}</button>
        </>}
        {x.act === 'you' && <button className="link" onClick={() => open(x)}>{t('Open You')}</button>}
        {x.act === 'slack' && <button className="link" onClick={() => open(x)}>{t('Fix it')}</button>}
        {x.chatId && <button className="link q" onClick={() => open(x)}>{t('Open run')}</button>}
      </div>
    )
  }
  return (
    <div className="bellpop">
      <header>
        <b>{t('Notifications')}</b>
        <div className="seg2">
          <button aria-pressed={!all} onClick={() => setAll(false)}>{t('Needs you')}</button>
          <button aria-pressed={all} onClick={() => setAll(true)}>{t('All')}</button>
        </div>
      </header>
      <div className="bl">
        {list.map((x) => (
          <div key={x.id} className={x.read ? 'bn read' : 'bn'}>
            <i style={{ ['--c' as any]: `var(${TONE[x.tone]})` }} />
            <div>
              <button className="bt" onClick={() => open(x)}>{x.title}</button>
              {x.body && <small>{x.body}</small>}
              <em>{ago(x.at)}</em>
              {acts(x)}
            </div>
          </div>
        ))}
        {!list.length && <p className="empty">{all ? t('Nothing in the last week.') : t('Nothing waiting on you.')}</p>}
      </div>
      {items.some((x) => !x.read) && <footer><button className="link q" onClick={() => void call('inbox:read', '')}>{t('Mark all as read')}</button></footer>}
    </div>
  )
}
