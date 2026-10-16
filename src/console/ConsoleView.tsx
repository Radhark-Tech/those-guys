import { useContext, useEffect, useState } from 'react'
import { useApp, curSession, shown, sideSession, SideCtx } from '../state/store'
import { closeSession, loadWs, newSession, switchSession } from '../state/actions'
import { addPaneMenu } from '../chrome/Chrome'
import { PaneTree } from '../panes/PaneTree'
import { NewButton, menuAt } from '../ui'
import { kbd } from '../api'
import { CONSOLE } from '../../shared/types'
import { t } from '../../shared/i18n'

/** A session nobody renamed is "Terminal 1", "Terminal 2"… in the order they were made (the stored name is the generic default). */
const label = (name: string, n: number) => (name === 'New session' ? t('Terminal {n}', { n }) : shown(name))

const PANEL = (
  <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
)

/** The list starts folded, every time the Console opens: the terminals get the whole width until it's asked for. */
function useListOpen() {
  const [open, setOpen] = useState(false)
  return [open, () => setOpen(!open)] as const
}

function ConsoleList({ fold }: { fold: () => void }) {
  const w = useApp((s) => s.ws[CONSOLE])
  const side = useContext(SideCtx)
  const here = useApp((s) => sideSession(s, side)?.id)
  const sessions = [...w.sessions].reverse() // newest last, so "Terminal 1" stays the first
  return (
    <nav className="slist" aria-label={t('Console')}>
      <div className="shead">
        <b>{t('Console')}</b>
        <span className="grow" />
        <button className="ib sq" title={t('Hide the terminal list')} aria-label={t('Hide the terminal list')} onClick={fold}>{PANEL}</button>
        <NewButton title={kbd(t('New session ⌘N'))} onClick={() => newSession(CONSOLE, 'shell', true)} />
      </div>
      <div className="sscroll">
        {sessions.map((x, i) => {
          const shells = x.panes.length
          return (
            <button key={x.id} className="sess" aria-current={x.id === here} onClick={() => switchSession(CONSOLE, x.id)}>
              <span className="led on" style={{ ['--sc' as any]: 'var(--ok)' }} />
              <span className="nm">{label(x.name, i + 1)}</span>
              {shells > 0 && <small title={shells > 1 ? t('{n} shells running', { n: shells }) : t('1 shell running')}>❯ {shells}</small>}
              <span className="x" role="button" aria-label={t('Close session')} title={t('Close')} onClick={(e) => { e.stopPropagation(); void closeSession(CONSOLE, x.id, 'shell') }}>×</span>
            </button>
          )
        })}
      </div>
    </nav>
  )
}

function ConsoleBar({ listOpen, fold }: { listOpen: boolean; fold: () => void }) {
  const side = useContext(SideCtx)
  const s = useApp((st) => sideSession(st, side))
  const shells = s?.panes.length ?? 0
  return (
    <div className="tbar">
      {!listOpen && <button className="ib sq" title={t('Show the terminal list')} aria-label={t('Show the terminal list')} onClick={fold}>{PANEL}</button>}
      <div className="stitle">
        <b>{t('Console')}</b>
        <small>
          <span className="led on" style={{ ['--sc' as any]: 'var(--ok)' }} />
          <span className="st">{t('Terminals in your home folder')}</span>
          {shells > 0 && <> · ❯ {shells} shell{shells > 1 ? 's' : ''}</>}
        </small>
      </div>
      <span className="grow" />
      <button className="ib addp" style={{ ['--c' as any]: 'var(--tunnel)' }} title={kbd(t('Add a terminal ⌘T'))} onClick={(e) => menuAt(e.currentTarget, addPaneMenu(CONSOLE))}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M7 10l3 2-3 2M13 15h4" /></svg>{t('New terminal')}
      </button>
    </div>
  )
}

/**
 * The terminals and panes of Sessions without a project: shells in the home folder, split, zoom and rename like anywhere,
 * kept in their own workspace (ws/console.json). It has no chats: those live in a project's folder.
 */
export function ConsoleView() {
  const ready = useApp((s) => !!s.ws[CONSOLE] && !!curSession(s.ws[CONSOLE]))
  const [listOpen, fold] = useListOpen()
  useEffect(() => { void loadWs(CONSOLE) }, [])
  if (!ready) return <div className="view sessions" />
  return (
    <div className={`view sessions console${listOpen ? '' : ' folded'}`}>
      {listOpen && <ConsoleList fold={fold} />}
      <ConsoleBar listOpen={listOpen} fold={fold} />
      <PaneTree pid={CONSOLE} />
    </div>
  )
}
