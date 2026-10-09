import { useApp, set, get, curSession, isDraft, shown, type Side } from '../state/store'
import { closeSide, focusSide, swapSides, loadWs, refreshGit, newSession, switchSession } from '../state/actions'
import { menuAt, type MenuItem } from '../ui'
import { useRailIcons } from './Onboarding'
import { RailIcon } from './RailIcons'
import { ReviewSideHead } from '../review/Review'
import { t } from '../../../shared/i18n'

const G = ({ d }: { d: string }) => (
  <svg className="g" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
)
const DOWN = 'M6 9l6 6 6-6'
const LIST = 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9 4v16'
const SWAP = 'M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7'
const X = 'M6 6l12 12M18 6L6 18'

// The project views a side tabs between; app-wide views show as their rail icon and name.
const TABS = [['sessions', t('Sessions'), '--claude'], ['code', t('Code'), '--codex'], ['artifacts', t('Artifacts'), '--brand']] as const
export const APPS = {
  review: [t('Review'), 'review', '--ok'],
  workflows: [t('Workflows & teams'), 'workflows', '--tunnel'],
  meetings: [t('Meetings'), 'meetings', '--db'],
  skills: ['Skills', 'skills', '--gemini'],
  quick: [t('Quick chat'), 'sessions', '--brand'],
  files: [t('Files'), 'code', '--dev'],
} as const
export type AppView = keyof typeof APPS

/** This side's own view, or another project in it: focused first, so the write lands here. */
const show = (i: number, patch: { active?: string; view?: Side['view'] }) => {
  focusSide(i)
  set(patch)
  if (patch.active) void loadWs(patch.active).then(refreshGit)
}

/** A side's header in a split: its project and view tabs, its session, and swap / close. */
export function SideHead({ i }: { i: number }) {
  const s = useApp((st) => st.sides[i])
  const n = useApp((st) => st.sides.length)
  const projects = useApp((st) => st.projects)
  const icons = useRailIcons()
  const p = projects.find((x) => x.id === s.pid)
  const app = s.view in APPS ? APPS[s.view as AppView] : null
  return (
    <div className="laneh" style={{ ['--pc' as any]: `var(${app?.[2] ?? p?.color ?? '--brand'})` }}>
      {app ? (
        <span className="lchip"><RailIcon name={app[1]} set={icons} />{s.view === 'review' ? <ReviewSideHead /> : app[0]}</span>
      ) : (
        <>
          <button className="lchip" title={p?.path} onClick={(e) => menuAt(e.currentTarget, projects.map((x) => ({
            icon: <i className="pdot" style={{ ['--c' as any]: `var(${x.color})` }} />,
            label: x.id === s.pid ? <b>{x.name}</b> : x.name,
            onClick: () => show(i, { active: x.id }),
          })))}>
            <i>{(p?.name.match(/[a-z0-9]/i)?.[0] ?? '?').toUpperCase()}</i>{p?.name}<G d={DOWN} />
          </button>
          {s.pr ? <span className="lpr">PR #{s.pr.number}</span> : TABS.map(([v, label, c]) => (
            <button key={v} className="ltab" aria-selected={s.view === v} style={{ ['--c' as any]: `var(${c})` }} onClick={() => show(i, { view: v })}>
              <RailIcon name={v} set={icons} />{label}
            </button>
          ))}
          {s.view === 'sessions' && !s.list && s.pid && <SessionSwitch i={i} pid={s.pid} />}
        </>
      )}
      <span className="grow" />
      {s.view === 'sessions' && (
        <button className="lhb" aria-pressed={!!s.list} title={s.list ? t('Hide sessions') : t('Show sessions')}
          onClick={() => set({ sides: get().sides.map((x, j) => (j === i ? { ...x, list: !x.list } : x)) })}><G d={LIST} /></button>
      )}
      {n === 2 && <button className="lhb" title={t('Swap sides')} onClick={swapSides}><G d={SWAP} /></button>}
      <button className="lhb" title={t('Close this side')} onClick={() => closeSide(i)}><G d={X} /></button>
    </div>
  )
}

/** The sessions list folded into the header: the current one, the others in a menu. */
function SessionSwitch({ i, pid }: { i: number; pid: string }) {
  const name = useApp((st) => curSession(st.ws[pid])?.name)
  const pick = (e: React.MouseEvent<HTMLButtonElement>) => {
    const w = get().ws[pid]
    const items: MenuItem[] = w.sessions.filter((x) => !x.done && (x.id === w.cur || !isDraft(w, x))).map((x) => ({
      label: x.id === w.cur ? <b>{shown(x.name)}</b> : shown(x.name),
      onClick: () => (focusSide(i), switchSession(pid, x.id)),
    }))
    menuAt(e.currentTarget, [...items, { sep: true }, { label: t('New session'), kbd: '⌘N', onClick: () => (focusSide(i), newSession(pid)) }])
  }
  return <button className="lsess" onClick={pick}><b>{name ? shown(name) : ''}</b><G d={DOWN} /></button>
}

/** An app-wide view's half of the joined project tab: its rail icon and name (Review with its PR). */
export function AppTab({ view, on, onClick }: { view: AppView; on: boolean; onClick: () => void }) {
  const icons = useRailIcons()
  const pr = useApp((st) => (view === 'review' ? st.prSel?.number : undefined))
  const [label, icon, c] = APPS[view]
  return (
    <button className="ptab" role="tab" aria-selected={on} style={{ ['--c' as any]: `var(${c})` }} onClick={onClick}>
      <i className="ri"><RailIcon name={icon} set={icons} /></i>
      <b>{label}{pr ? ` #${pr}` : ''}</b>
    </button>
  )
}
