// The composer's branch chip: where a chat works. Local is the project folder on its branch, as before; Worktree is a
// git worktree of its own on a branch, picked before the first message, so several chats work on different branches
// at once. Once the chat starts, a worktree chat stays where it is, and a strip over the composer shows what its branch
// changed, with Merge and Open PR. A shell pane's header has the same chip (`sid`): Worktree moves the shell there.
import { useEffect, useState } from 'react'
import { useApp, get, toast } from '../state/store'
import { forkToWorktree, moveShell, refreshGit } from '../state/actions'
import { call, errText, OS } from '../api'
import { closePop, confirmDlg, menuAt, popAt } from '../ui'
import { BranchPop } from '../chrome/Chrome'
import type { WorktreeBranches, WorktreeStat } from '../../shared/contracts'
import { t } from '../../shared/i18n'

const G = ({ d, className }: { d: string; className?: string }) => <svg className={className ?? 'g'} viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
export const BRANCH = 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9'
export const TREE = 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v5M9.5 13.5h5'
const FOLDER = 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'
const CHEV = 'M6 9l6 6 6-6'
const LOCK = 'M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z'
const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const PLUS = 'M12 5v14M5 12h14'

/** A chat that works where its project's branch is (not a meeting's, a PR's, a workflow run's or a team's). */
const own = (pid: string, chatId: string) => {
  const m = get().chats[chatId]?.meta
  return !!m && m.projectId === pid && !m.meetingId && !m.pr && !m.ask && !m.meetingsAsk && !m.workflowId && !m.team && !m.lead && (!m.cwd || !!m.worktree)
}

/** A chat's (`chatId`) or a shell pane's (`sid`): a shell is never locked, it moves with a cd. */
export function BranchChip({ pid, chatId = '', sid, started }: { pid: string; chatId?: string; sid?: number; started?: boolean }) {
  const git = useApp((s) => s.git[pid])
  const tree = useApp((s) => (sid != null ? s.ws[pid]?.panes[sid]?.tree : s.chats[chatId]?.meta.worktree))
  const out = useApp((s) => sid != null && !!s.ws[pid]?.panes[sid]?.out)
  if ((sid == null && !own(pid, chatId)) || out || (!git && !tree)) return null
  const lockedMenu = (el: HTMLElement) => {
    const dir = get().chats[chatId]?.meta.cwd ?? ''
    menuAt(el, [
      { heading: t('This chat works in its own worktree') },
      { label: t('Copy path'), onClick: () => void navigator.clipboard.writeText(dir).then(() => toast(t('Copied'))) },
      { label: t('Reveal in {app}', { app: OS.files }), onClick: () => void call('fs:reveal', pid, dir).catch((e) => toast(errText(e))) },
    ], true)
  }
  if (tree)
    return (
      <button className={`brc wt${started ? ' locked' : ''}`} title={t('Works on {branch} in a worktree of its own', { branch: tree.branch })}
        onClick={(e) => (started ? lockedMenu(e.currentTarget) : popAt(e.currentTarget, <BranchPicker pid={pid} chatId={chatId} sid={sid} />))}>
        <G d={BRANCH} /><b>{tree.branch}</b><span className="wtb">{t('worktree')}</span><G d={started ? LOCK : CHEV} className={started ? 'g lock' : 'g chev'} />
      </button>
    )
  return (
    <button className="brc" title={[git?.branch, git?.dirty ? t('{n} uncommitted files in the project folder', { n: git.dirty }) : sid != null ? t('Where this shell is') : t('Where this chat works')].filter(Boolean).join(' · ')}
      onClick={(e) => { const el = e.currentTarget; popAt(el, started ? <BranchPop pid={pid} onTree={() => popAt(el, <BranchPicker pid={pid} chatId={chatId} fork />)} /> : <BranchPicker pid={pid} chatId={chatId} sid={sid} />) }}>
      <G d={BRANCH} /><b>{git?.branch || t('detached')}</b>{!!git?.dirty && <span className="dirty" />}<G d={CHEV} className="g chev" />
    </button>
  )
}

/**
 * Local or Worktree, then the branch: in Local it switches the project's branch, in Worktree it gives the chat one of
 * its own. `fork`: the chat started already, so only Worktree, and a copy of it goes there. `sid`: a shell pane's, which
 * moves to the folder picked.
 */
function BranchPicker({ pid, chatId, sid, fork }: { pid: string; chatId: string; sid?: number; fork?: true }) {
  const tree = useApp((s) => (sid != null ? s.ws[pid]?.panes[sid]?.tree : s.chats[chatId]?.meta.worktree))
  const [where, setWhere] = useState<'local' | 'tree'>(tree || fork ? 'tree' : 'local')
  const [b, setB] = useState<WorktreeBranches | null>(null)
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const [busy, setBusy] = useState('')
  useEffect(() => {
    let live = true
    call('worktree:branches', pid).then((x) => live && setB(x), (e) => live && toast(errText(e)))
    return () => void (live = false)
  }, [pid])
  const needle = q.trim().toLowerCase()
  const list = (b?.list ?? []).filter((x) => x.name.toLowerCase().includes(needle))
  const exact = !!q.trim() && (b?.list ?? []).some((x) => x.name === q.trim())
  const inTree = where === 'tree' || !!fork
  // a new branch from the base, named after the chat, without having to make up a name: first in a worktree
  const fresh = () => {
    const have = new Set((b?.list ?? []).map((x) => x.name))
    const s = (get().chats[chatId]?.meta.title ?? '').toLowerCase().normalize('NFD').replace(/[^a-z0-9\s-]/g, '').trim().split(/\s+/).slice(0, 5).join('-') || 'chat'
    let name = `tg/${s}`
    for (let i = 2; have.has(name); i++) name = `tg/${s}-${i}`
    return name
  }
  const rows: { name: string; tree?: string; create?: true; fresh?: true }[] = [
    ...(inTree && b && !q.trim() ? [{ name: fresh(), create: true as const, fresh: true as const }] : []),
    ...list.slice(0, 60),
    ...(q.trim() && !exact ? [{ name: q.trim(), create: true as const }] : []),
  ]
  const cur = where === 'tree' ? tree?.branch : !tree ? b?.cur : undefined
  const go = async (name: string, create: boolean) => {
    if (!b || busy) return
    // the project folder's branch can't be a worktree too: a new branch from it instead
    if (inTree && !create && name === b.cur) return go(fresh(), true)
    const done = (ok: string) => (toast(ok), closePop())
    const run = async (label: string, f: () => Promise<unknown>) => {
      setBusy(label)
      try {
        await f()
        return true
      } catch (e) {
        toast(errText(e).split('\n')[0])
        return false
      } finally {
        setBusy('')
      }
    }
    if (fork) {
      if (await run(t('Making the worktree…'), () => forkToWorktree(pid, chatId, name, create))) done(t('Forked this chat onto {branch} in a worktree of its own.', { branch: name }))
      return
    }
    if (where === 'tree') {
      if (name === tree?.branch) return closePop()
      if (sid != null) {
        if (await run(t('Making the worktree…'), () => moveShell(pid, sid, name, create))) done(t('This shell is on {branch} in its worktree.', { branch: name }))
        return
      }
      if (await run(t('Making the worktree…'), () => call('worktree:open', chatId, name, create))) done(t('This chat works on {branch} in a worktree of its own.', { branch: name }))
      return
    }
    // Local: the project folder, on the branch picked (every chat working there switches with it)
    if (tree && !(await run(t('Back to the project folder…'), () => (sid != null ? moveShell(pid, sid) : call('worktree:local', chatId))))) return
    if (name === b.cur) return done(sid != null ? t('This shell is in the project folder.') : t('This chat works in the project folder.'))
    const sw = async () => {
      const err = await call('git:switch', pid, name, create)
      await refreshGit()
      if (err) throw new Error(err)
    }
    const doSwitch = async () => (await run(t('Switching…'), sw)) && done(create ? t('Created and switched to {branch}.', { branch: name }) : t('Switched to {branch}.', { branch: name }))
    if (!b.dirty) return void doSwitch()
    closePop()
    confirmDlg({
      title: t('Switch {name} to {branch}?', { name: get().projects.find((p) => p.id === pid)?.name ?? '', branch: name }),
      body: t('{branch} has {n} uncommitted files. Git carries them over where it can, and every chat in the project folder switches with it. A worktree leaves them alone.', { branch: b.cur, n: b.dirty }),
      yes: t('Switch anyway'),
      onYes: doSwitch,
    })
  }
  const pick = rows[Math.min(sel, rows.length - 1)]
  return (
    <div className="brpick">
      {fork ? <div className="brhead"><b>{t('Continue in a worktree')}</b><small>{t('A fork of this chat works there; this one stays in the project folder.')}</small></div> : <div className="where" role="radiogroup" aria-label={t('Where this chat works')}>
        <button role="radio" aria-checked={where === 'local'} className="local" onClick={() => setWhere('local')}>
          <span><G d={FOLDER} />{t('Local')}</span><small>{t('In the project folder, alongside your own changes')}</small>
        </button>
        <button role="radio" aria-checked={where === 'tree'} onClick={() => setWhere('tree')}>
          <span><G d={TREE} />{t('Worktree')}</span><small>{t('Its own folder: run as many as you like in parallel')}</small>
        </button>
      </div>}
      <input className="sfind" autoFocus value={q} placeholder={t('Find or name a branch…')} aria-label={t('Find or name a branch')}
        onChange={(e) => (setQ(e.target.value), setSel(0))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSel((i) => (Math.min(i, rows.length - 1) + (e.key === 'ArrowDown' ? 1 : rows.length - 1)) % Math.max(1, rows.length)) }
          if (e.key === 'Enter' && pick) { e.preventDefault(); void go(pick.name, !!pick.create) }
          if (e.key === 'Escape') closePop()
        }} />
      <div className="brlist">
        {!b && <p className="sempty">{t('Loading…')}</p>}
        {rows.map((r, i) => (
          <button key={(r.create ? '+' : '') + r.name} disabled={!!busy} className={`brrow${i === Math.min(sel, rows.length - 1) ? ' sel' : ''}${r.create ? ' new' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => void go(r.name, !!r.create)}>
            <span className="mk">{r.create ? <G d={PLUS} /> : r.name === cur && <G d={CHECK} />}</span>
            <b>{r.fresh ? t('New branch from {base}', { base: b?.base ?? 'main' }) : r.create ? t('Create {name} from {base}', { name: r.name, base: inTree ? b?.base ?? '' : b?.cur ?? '' }) : r.name}</b>
            {r.fresh && <span className="note">{r.name}</span>}
            {!r.create && r.name === b?.cur && <span className="note">{inTree ? t('project folder · new branch from it') : t('project folder')}</span>}
            {!r.create && r.tree && <span className="note" title={r.tree}>{t('in a worktree')}</span>}
          </button>
        ))}
        {b && !rows.length && <p className="sempty">{t('No branch matches.')}</p>}
      </div>
      <div className="foot">
        {busy || (where === 'tree' ? (sid != null ? t('The shell moves to that worktree; a new branch starts from {base}.', { base: b?.base ?? 'main' }) : t('A branch in a worktree opens it there; a new one starts from {base}.', { base: b?.base ?? 'main' })) : t('Switching here switches every chat in the project folder.'))}
      </div>
    </div>
  )
}

/** Over a worktree chat's composer once its branch has changes: what changed since the base, Merge into it and Open PR (Ship). */
export function WorktreeStrip({ chatId, busy }: { chatId: string; busy: boolean }) {
  const tree = useApp((s) => s.chats[chatId]?.meta.worktree)
  const [st, setSt] = useState<WorktreeStat | null>(null)
  const [working, setWorking] = useState(false)
  const load = () => call('worktree:stat', chatId).then(setSt, () => setSt(null))
  useEffect(() => {
    if (tree && !busy) void load()
  }, [chatId, tree?.branch, busy])
  if (!tree || !st?.files) return null
  const merge = () => confirmDlg({
    title: t('Merge {branch} into {base}?', { branch: st.branch, base: st.base }),
    body: t('In the project folder, which has to be on {base} with nothing changed. Work not committed in the worktree stays out.', { base: st.base }),
    yes: t('Merge'),
    onYes: async () => {
      setWorking(true)
      try {
        toast(t('Merged {branch} into {base}.', { branch: st.branch, base: await call('worktree:merge', chatId) }))
        await refreshGit()
        await load()
      } catch (e) {
        toast(errText(e))
      } finally {
        setWorking(false)
      }
    },
  })
  return (
    <div className="wtstrip">
      <G d={TREE} /><b>{st.branch}</b>
      <span className="diff"><i className="add">+{st.add}</i> <i className="del">-{st.del}</i> · {st.files === 1 ? t('1 file') : t('{n} files', { n: st.files })}</span>
      <span className="grow" />
      <button className="btn" disabled={busy || working} onClick={merge}>{t('Merge into {base}', { base: st.base })}</button>
      <button className="btn go" disabled={busy || working} onClick={() => call('ship:start', chatId).catch((e) => toast(errText(e)))}>{t('Open PR')}</button>
    </div>
  )
}
