import { useEffect, useState } from 'react'
import { call, errText, OS } from '../api'
import { toast } from '../state/store'
import { confirmDlg } from '../ui'
import { refreshMeetings } from '../state/actions'
import { t, dateLocale } from '../../shared/i18n'
import type { StorageUsage } from '../../shared/types'

type Cat = StorageUsage['cats'][number]['id']
export const diskSize = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : n >= 1000 ? `${Math.round(n / 1000)} KB` : `${n} B`)
const day = (ms: number) => new Date(ms).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' })
/** How many rows a list shows before "Show more". */
const PAGE = 12

/** Settings → Storage: what the app keeps on disk, largest first; meetings (their audio alone, or whole) and artifacts can be picked and deleted here. */
export function StorageSettings() {
  const [u, setU] = useState<StorageUsage | null>(null)
  const [open, setOpen] = useState<Cat | null>(null)
  const [mode, setMode] = useState<'audio' | 'all'>('audio')
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [shown, setShown] = useState(PAGE)
  const [busy, setBusy] = useState(false)
  useEffect(() => void call('storage:usage').then(setU).catch((err) => toast(errText(err))), [])
  if (!u) return <p className="stwait"><span className="tgspin" aria-hidden>tg</span>{t('Measuring what’s on disk…')}</p>

  const about: Record<Cat, [string, string]> = {
    worktrees: [t('Worktrees'), t('Checkouts made for chats, reviews and /ship')],
    artifacts: [t('Artifacts'), t('Files agents made for you, in each project’s .those-guys/out')],
    app: [t('App data'), t('Caches, logs and the app’s own files')],
    meetings: [t('Meetings'), t('Audio, shared screens, transcripts and notes')],
    desk: ['Desk', t('Desk’s own folder')],
    chats: [t('Chats'), t('Every conversation’s history')],
    reviews: [t('Review'), t('What reviews keep about pull requests')],
    other: [t('Other'), t('Loops, teams and the rest of ~/those-guys')],
  }
  const cats = [...u.cats].sort((a, b) => b.bytes - a.bytes)
  const total = cats.reduce((n, c) => n + c.bytes, 0)
  const shade = (i: number) => Math.max(0.16, 1 - i * 0.16)
  const pick = (c: Cat | null, m = mode) => { setOpen(c); setMode(m); setSel(new Set()); setShown(PAGE) }

  type Row = { key: string; title: string; sub: string; note: string; bytes: number }
  const rows = (c: Cat): Row[] | null =>
    c === 'meetings'
      ? u.meetings.filter((m) => (mode === 'audio' ? m.audio > 0 : true)).map((m) => ({
          key: m.id, title: m.title, sub: `${day(m.startedAt)}${m.endedAt ? ` · ${Math.max(1, Math.round((m.endedAt - m.startedAt) / 60_000))} min` : ''}`,
          note: mode === 'all' ? (m.audio ? t('Has audio') : '') : m.expires ? t('Until {date}', { date: day(m.expires) }) : t('Kept'),
          bytes: mode === 'audio' ? m.audio : m.bytes,
        }))
      : c === 'artifacts' ? u.artifacts.map((a) => ({ key: `${a.projectId}\n${a.name}`, title: a.name, sub: `${a.project} · ${day(a.ts)}`, note: '', bytes: a.bytes })) : null

  /** The picked ones go (to the Trash), and the numbers here follow without measuring again. */
  const remove = async (c: Cat, list: Row[]) => {
    setBusy(true)
    const gone = new Set<string>()
    try {
      for (const r of list) {
        if (c === 'artifacts') await call('chats:artifact', r.key.split('\n')[0], r.key.split('\n')[1], 'trash')
        else await call(mode === 'audio' ? 'meetings:audioDelete' : 'meetings:delete', r.key)
        gone.add(r.key)
      }
    } catch (err) {
      toast(errText(err))
    }
    const freed = list.filter((r) => gone.has(r.key)).reduce((n, r) => n + r.bytes, 0)
    setU({
      cats: u.cats.map((x) => (x.id === c ? { ...x, bytes: Math.max(0, x.bytes - freed) } : x)),
      meetings: c !== 'meetings' ? u.meetings : mode === 'all' ? u.meetings.filter((m) => !gone.has(m.id)) : u.meetings.map((m) => (gone.has(m.id) ? { ...m, bytes: m.bytes - m.audio, audio: 0, expires: undefined } : m)),
      artifacts: c !== 'artifacts' ? u.artifacts : u.artifacts.filter((a) => !gone.has(`${a.projectId}\n${a.name}`)),
    })
    setSel(new Set())
    setBusy(false)
    if (c === 'meetings') void refreshMeetings()
    if (gone.size) toast(t('Moved to the Trash: {size}', { size: diskSize(freed) }))
  }

  return (
    <div className="stor">
      <div className="sttot"><b>{diskSize(total)}</b><span>{t('kept on this computer by those guys')}</span></div>
      <div className="stbar" aria-hidden>{cats.map((c, i) => <i key={c.id} style={{ flexGrow: c.bytes, opacity: shade(i) }} title={`${about[c.id][0]} · ${diskSize(c.bytes)}`} />)}</div>
      {cats.map((c, i) => {
        const list = open === c.id ? rows(c.id) : null
        const picked = list?.filter((r) => sel.has(r.key)) ?? []
        const sum = picked.reduce((n, r) => n + r.bytes, 0)
        const ask = () => (c.id === 'meetings' && mode === 'all'
          ? confirmDlg({ title: t('Delete {n} meetings?', { n: picked.length }), body: t('Their folders (audio, transcript, notes and summary) go to the Trash, and their chats stop.'), yes: t('Delete'), onYes: () => remove(c.id, picked) })
          : void remove(c.id, picked))
        return (
          <div key={c.id} className={`stcat${open === c.id ? ' open' : ''}`}>
            <button className="sthd" aria-expanded={open === c.id} onClick={() => pick(open === c.id ? null : c.id)}>
              <i style={{ opacity: shade(i) }} />
              <span>{about[c.id][0]}<small>{about[c.id][1]}</small></span>
              <b>{diskSize(c.bytes)}</b>
              <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>
            </button>
            {open === c.id && (list ? (
              <div className="stin">
                <div className="sttools">
                  {c.id === 'meetings' ? (
                    <>
                      <span className="dseg" role="radiogroup">
                        <button role="radio" aria-checked={mode === 'audio'} onClick={() => pick(c.id, 'audio')}>{t('Audio only')}</button>
                        <button role="radio" aria-checked={mode === 'all'} onClick={() => pick(c.id, 'all')}>{t('Whole meetings')}</button>
                      </span>
                      <span>{mode === 'audio' ? t('The transcript, notes and summary stay.') : t('Audio, screens, transcript, notes and summary.')}</span>
                    </>
                  ) : <span>{t('Largest first, across every project.')}</span>}
                  <span className="grow" />
                  {list.length > 0 && <button className="stlink" onClick={() => setSel(new Set(picked.length === list.length ? [] : list.map((r) => r.key)))}>{picked.length === list.length ? t('Select none') : t('Select all')}</button>}
                </div>
                {list.length === 0 && <p className="stnone">{c.id === 'meetings' ? t('No meeting has audio kept.') : t('Nothing here.')}</p>}
                {list.slice(0, shown).map((r) => (
                  <label key={r.key} className="stit">
                    <input type="checkbox" checked={sel.has(r.key)} onChange={(e) => { const s = new Set(sel); e.target.checked ? s.add(r.key) : s.delete(r.key); setSel(s) }} />
                    <span className="n">{r.title}<small> · {r.sub}</small></span>
                    <span className="w">{r.note}</span>
                    <span className="s">{diskSize(r.bytes)}</span>
                  </label>
                ))}
                <div className="stact">
                  <button className="btn" disabled={!picked.length || busy} onClick={ask}>
                    {c.id === 'artifacts' ? t('Move to Trash') : mode === 'audio' ? t('Delete audio') : t('Delete meetings')}{picked.length > 0 && ` · ${diskSize(sum)}`}
                  </button>
                  {picked.length > 0 && <span>{t('{n} selected', { n: picked.length })}</span>}
                  <span className="grow" />
                  {list.length > shown && <button className="stlink" onClick={() => setShown(shown + 50)}>{t('Show more ({n})', { n: list.length - shown })}</button>}
                </div>
              </div>
            ) : (
              <div className="stin stro">
                <span>{c.id === 'worktrees' ? t('Remove a worktree from its chat, so work that wasn’t pushed is never lost here.') : t('Managed by the app.')}</span>
                <button className="stlink" onClick={() => call('storage:reveal', c.id)}>{t('Reveal in {app}', { app: OS.files })}</button>
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}
