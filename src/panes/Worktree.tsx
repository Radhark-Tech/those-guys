// The composer's branch chip: where a chat works. Local is the project folder on its branch, as before; Worktree is a
// git worktree of its own on a branch, picked before the first message, so several chats work on different branches
// at once. Once the chat starts, a worktree chat stays where it is, and a strip over the composer shows what its branch
// changed, with Merge and Open PR. A shell pane's header has the same chip (`sid`): Worktree moves the shell there.
import { useEffect, useMemo, useState } from 'react'
import { useApp, get, set, toast, curSession, codeTrees } from '../state/store'
import { codeTree, forkToWorktree, moveShell, newSession, refreshGit, revealChat } from '../state/actions'
import { call, errText, OS } from '../api'
import { closePop, confirmDlg, menuAt, popAt } from '../ui'
import { BranchPop } from '../chrome/Chrome'
import type { WorktreeBranches, WorktreeInfo, WorktreeStat } from '../../shared/contracts'
import { agentTree, changesTrees } from '../../shared/agentTree'
import { t } from '../../shared/i18n'

const G = ({ d, className }: { d: string; className?: string }) => <svg className={className ?? 'g'} viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
export const BRANCH = 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9'
export const TREE = 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v5M9.5 13.5h5'
const FOLDER = 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'
const CHEV = 'M6 9l6 6 6-6'
const LOCK = 'M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5z'
const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const PLUS = 'M12 5v14M5 12h14'

/** A project chat or orchestrator whose working folder can be picked independently. */
const own = (pid: string, chatId: string) => {
  const m = get().chats[chatId]?.meta
  return !!m && m.projectId === pid && !m.meetingId && !m.pr && !m.ask && !m.meetingsAsk && !m.workflowId && !m.lead && (!m.cwd || !!m.worktree)
}

/** A chat's (`chatId`) or a shell pane's (`sid`): a shell is never locked, it moves with a cd. */
export function BranchChip({ pid, chatId = '', sid, started }: { pid: string; chatId?: string; sid?: number; started?: boolean }) {
  const git = useApp((s) => s.git[pid])
  const tree = useApp((s) => (sid != null ? s.ws[pid]?.panes[sid]?.tree : s.chats[chatId]?.meta.worktree))
  const out = useApp((s) => sid != null && !!s.ws[pid]?.panes[sid]?.out)
  // a chat in the project folder whose agent went into a worktree on its own: that worktree's branch instead
  const entries = useApp((s) => (sid == null && !tree && own(pid, chatId) ? s.chats[chatId]?.entries : undefined))
  const root = useApp((s) => s.projects.find((p) => p.id === pid)?.path ?? '')
  const [trees, setTrees] = useState<WorktreeInfo[]>([])
  // fetched once, then again after a call that adds, removes or enters one ran (its result, not its start)
  const ran = useMemo(() => {
    if (!entries) return -1
    const ids = new Set(entries.flatMap((e) => (e.t === 'tool_start' && changesTrees(e) ? [e.id] : [])))
    return entries.filter((e) => e.t === 'tool_result' && ids.has(e.id)).length
  }, [entries])
  useEffect(() => {
    if (ran < 0) return
    let live = true
    call('worktree:list', pid).then((l) => live && setTrees(l), () => {})
    const heard = (p: string, l: WorktreeInfo[]) => p === pid && setTrees(l)
    treeListeners.add(heard)
    return () => void ((live = false), treeListeners.delete(heard))
  }, [pid, ran])
  const went = useMemo(() => (entries && trees.length ? agentTree(entries, trees, root) : undefined), [entries, trees, root])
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
        onClick={(e) => (started ? lockedMenu(e.currentTarget) : popAt(e.currentTarget, sid != null ? <ShellWhere pid={pid} sid={sid} /> : <BranchPicker pid={pid} chatId={chatId} />))}>
        <G d={BRANCH} /><b>{tree.branch}</b><span className="wtb">{t('worktree')}</span><G d={started ? LOCK : CHEV} className={started ? 'g lock' : 'g chev'} />
      </button>
    )
  return (
    <button className={went?.branch ? 'brc wt' : 'brc'} title={went?.branch ? t('The agent is working on {branch} in a worktree', { branch: went.branch }) : [git?.branch, git?.dirty ? t('{n} uncommitted files in the project folder', { n: git.dirty }) : sid != null ? t('Where this shell is') : t('Where this chat works')].filter(Boolean).join(' · ')}
      onClick={(e) => { const el = e.currentTarget; popAt(el, started ? <BranchPop pid={pid} onTree={() => popAt(el, <BranchPicker pid={pid} chatId={chatId} fork />)} /> : sid != null ? <ShellWhere pid={pid} sid={sid} /> : <BranchPicker pid={pid} chatId={chatId} />) }}>
      <G d={BRANCH} /><b>{went?.branch || git?.branch || t('detached')}</b>{went?.branch ? <span className="wtb">{t('worktree')}</span> : !!git?.dirty && <span className="dirty" />}<G d={CHEV} className="g chev" />
    </button>
  )
}

/**
 * Local or Worktree, then the branch: in Local it switches the project's branch, in Worktree it gives the chat one of
 * its own. `fork`: the chat started already, so only Worktree, and a copy of it goes there. `sid`: a shell pane's, which
 * moves to the folder picked.
 */
function BranchPicker({ pid, chatId, sid, fork, only }: { pid: string; chatId: string; sid?: number; fork?: true; only?: 'local' | 'tree' }) {
  const tree = useApp((s) => (sid != null ? s.ws[pid]?.panes[sid]?.tree : s.chats[chatId]?.meta.worktree))
  const [where, setWhere] = useState<'local' | 'tree'>(only ?? (tree || fork ? 'tree' : 'local'))
  const [b, setB] = useState<WorktreeBranches | null>(null)
  const [error, setError] = useState('')
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const [busy, setBusy] = useState('')
  useEffect(() => {
    let live = true
    setB(null)
    setError('')
    call('worktree:branches', pid).then((x) => live && setB(x), (e) => live && setError(errText(e)))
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
    ...(b && q.trim() && !exact ? [{ name: q.trim(), create: true as const }] : []),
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
    <div className={`brpick${only ? ' inner' : ''}`}>
      {only ? null : fork ? <div className="brhead"><b>{t('Continue in a worktree')}</b><small>{t('A fork of this chat works there; this one stays in the project folder.')}</small></div> : <div className="where" role="radiogroup" aria-label={t('Where this chat works')}>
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
      <div className="brlist" aria-busy={!b && !error}>
        {!b && !error && <p className="sempty brloading" role="status"><span className="sgspin" aria-hidden="true" />{t('Loading…')}</p>}
        {!b && error && <p className="sempty" role="alert">{error}</p>}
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

const kindText = (k: WorktreeInfo['chats'][number]['kind']) => ({ chat: t('Chat'), loop: t('Loop run'), worker: t('Team worker'), workflow: t('Workflow run') })[k]

/** A new chat working in `branch`'s worktree (`create`: a new branch from the base, in a new worktree). */
export async function chatInTree(pid: string, branch: string, create = false) {
  await newSession(pid, 'chat', true)
  const w = get().ws[pid]
  const s = curSession(w)
  const chatId = s && s.panes.map((sid) => w.panes[sid]?.chatId).find(Boolean)
  if (!chatId) return
  set({ view: 'sessions' })
  await call('worktree:open', chatId, branch, create)
}

/** The project's worktrees and how many, loaded when a branch popover opens; the chat chips hear of each reload (a removal). */
const treeListeners = new Set<(pid: string, l: WorktreeInfo[]) => void>()
export function useTrees(pid: string) {
  const [trees, setTrees] = useState<WorktreeInfo[] | null>(null)
  const load = () => call('worktree:list', pid).then((l) => (setTrees(l), treeListeners.forEach((f) => f(pid, l))), () => setTrees([]))
  useEffect(() => void load(), [pid])
  return { trees, load }
}

/**
 * The Worktrees tab of the branch popovers: the project folder, then each worktree with what's in it and what its
 * branch changed. A chat's (no `sid`): a row opens its chat, or a new one there. A shell's: a row moves the shell there.
 * Code's (`code`: the worktree it is on, '' the project folder): a row opens that folder in Code.
 */
export function WorktreeList({ pid, sid, code, q, trees, load }: { pid: string; sid?: number; code?: string; q: string; trees: WorktreeInfo[] | null; load: () => Promise<unknown> }) {
  const branch = useApp((s) => s.git[pid]?.branch)
  const here = useApp((s) => (sid != null ? s.ws[pid]?.panes[sid]?.tree?.branch ?? '' : null))
  const [busy, setBusy] = useState('')
  const needle = q.trim().toLowerCase()
  const list = (trees ?? []).filter((w) => !needle || (w.branch ?? w.dir).toLowerCase().includes(needle) || w.chats.some((c) => c.title.toLowerCase().includes(needle)))
  const open = (w: WorktreeInfo) => w.chats.filter((c) => !c.done)
  const run = async (label: string, f: () => Promise<unknown>, ok?: string) => {
    setBusy(label)
    try {
      await f()
      if (ok) toast(ok)
      return true
    } catch (e) {
      toast(errText(e).split('\n')[0])
      return false
    } finally {
      setBusy('')
    }
  }
  const pick = async (w: WorktreeInfo | null) => {
    if (code != null) return (closePop(), codeTree(pid, w?.dir))
    if (sid != null) {
      if ((w?.branch ?? '') === here) return closePop()
      if (await run(t('Moving…'), () => moveShell(pid, sid, w?.branch))) (toast(w?.branch ? t('This shell is on {branch} in its worktree.', { branch: w.branch }) : t('This shell is in the project folder.')), closePop())
      return
    }
    if (!w) return closePop()
    const c = open(w)[0] ?? w.chats[0]
    closePop()
    if (c) return void revealChat(pid, c.id)
    if (w.branch) void run('', () => chatInTree(pid, w.branch!))
  }
  const remove = (w: WorktreeInfo) => {
    const go = (force: boolean) => run(t('Removing…'), () => call('worktree:remove', pid, w.dir, force), t('Removed the worktree of {branch}. The branch stays.', { branch: w.branch ?? w.dir })).then((ok) => (ok && codeTrees.get(pid) === w.dir && codeTrees.delete(pid), ok && code === w.dir && codeTree(pid), load()))
    if (!w.files) return void go(false)
    closePop()
    confirmDlg({
      title: t('Remove the worktree of {branch}?', { branch: w.branch ?? w.dir }),
      body: t('It has {n} changed files not committed; they go with it. The branch and its commits stay.', { n: w.files }),
      yes: t('Remove'),
      onYes: () => void go(true),
    })
  }
  const merged = (trees ?? []).filter((w) => w.merged && !open(w).length)
  const clean = () => void run(t('Removing…'), async () => {
    for (const w of merged) await call('worktree:remove', pid, w.dir, false)
  }, merged.length === 1 ? t('Removed 1 merged worktree.') : t('Removed {n} merged worktrees.', { n: merged.length })).then(load)
  return (
    <div className="brlist wtl">
      <div className={`wtr top${here === '' || code === '' ? ' on' : ''}`}>
        <button disabled={!!busy} onClick={() => void pick(null)}>
          <span className="l1"><G d={FOLDER} /><b>{t('Project folder')}</b><span className="m">{branch}{(code != null ? code === '' : sid == null || here === '') && <G d={CHECK} className="g ck" />}</span></span>
        </button>
      </div>
      <div className="brsec">
        <span className="brloading" role={trees ? undefined : 'status'}>{!trees && <span className="sgspin" aria-hidden="true" />}{trees ? (trees.length ? t('Own folders') : t('No worktree yet')) : t('Loading…')}</span>
        {merged.length > 0 && <button className="brnew" disabled={!!busy} onClick={clean} title={t('Remove the worktrees whose branch is in the base already, with nothing left over and no chat open. Their branches stay.')}>{t('Clean up merged')}</button>}
      </div>
      {list.map((w) => {
        const live = open(w)
        const c = live[0] ?? w.chats[0]
        const state = live.some((x) => x.busy) ? 'busy' : w.merged ? 'merged' : w.files || w.ahead ? 'changed' : 'idle'
        return (
          <div key={w.dir} className={`wtr${(sid != null && w.branch === here) || code === w.dir ? ' on' : ''}`} title={w.dir}>
            <button disabled={!!busy} onClick={() => void pick(w)}>
              <span className="l1">
                <span className={`led ${state === 'busy' ? 'busy' : state === 'merged' ? 'off' : ''}`} style={{ ['--sc' as any]: state === 'busy' ? 'var(--tunnel)' : state === 'changed' ? 'var(--warn)' : 'var(--faint)' }} title={state === 'busy' ? t('Working') : state === 'merged' ? t('Merged, nothing left over') : state === 'changed' ? t('Has changes') : t('Nothing changed')} />
                <b>{w.branch ?? t('detached')}</b>
                {!!w.files && <span className="chg">{t('{n}f', { n: w.files })} <i className="add">+{w.add}</i> <i className="del">-{w.del}</i></span>}
              </span>
              <span className="l2">
                <span className="what">{c ? `${kindText(c.kind)}: ${c.title || t('Untitled')}${live.length > 1 ? ` +${live.length - 1}` : ''}` : w.merged ? t('Merged, nothing open') : t('Nothing open')}</span>
                {(!!w.ahead || !!w.behind) && <span className="ab">{[w.ahead && `↑${w.ahead}`, w.behind && `↓${w.behind}`].filter(Boolean).join(' ')}</span>}
              </span>
            </button>
            <span className="acts">
              {(sid != null || code != null) && c && <button onClick={() => (closePop(), void revealChat(pid, c.id))}>{t('Open chat')}</button>}
              {sid == null && <button onClick={() => void call('fs:reveal', pid, w.dir).catch((e) => toast(errText(e)))}>{t('Reveal')}</button>}
              {!live.length && <button disabled={!!busy} onClick={() => remove(w)}>{t('Remove')}</button>}
            </span>
          </div>
        )
      })}
      {trees && !!trees.length && !list.length && <p className="sempty">{t('No worktree matches.')}</p>}
      {busy && <p className="sempty">{busy}</p>}
    </div>
  )
}

/** A shell pane's branch chip: Worktrees (move the shell to one) or Branches (the project folder's branch). */
function ShellWhere({ pid, sid }: { pid: string; sid: number }) {
  const tree = useApp((s) => s.ws[pid]?.panes[sid]?.tree)
  const path = useApp((s) => s.projects.find((p) => p.id === pid)?.path ?? '')
  const [tab, setTab] = useState<'tree' | 'branch'>('tree')
  const [q, setQ] = useState('')
  const [making, setMaking] = useState(false)
  const { trees, load } = useTrees(pid)
  const dir = tree ? trees?.find((w) => w.branch === tree.branch)?.dir : path
  return (
    <div className="brpop wtpop">
      <div className="brhead"><b>{t('Where this shell is')}</b><button onClick={closePop} aria-label={t('Close')}>×</button></div>
      <TreeTabs tab={tab} setTab={(x) => (setTab(x), setMaking(false))} trees={trees?.length} />
      {tab === 'branch' || making ? <BranchPicker key={tab + making} pid={pid} chatId="" sid={sid} only={making && tab === 'tree' ? 'tree' : 'local'} /> : <>
        <input className="sfind" autoFocus value={q} placeholder={t('Find a worktree…')} aria-label={t('Find a worktree')} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && closePop()} />
        <WorktreeList pid={pid} sid={sid} q={q} trees={trees} load={load} />
        <small className="hint">{t('The shell moves to the one you pick. The chats there keep running.')}</small>
        <hr />
        <div className="brfoot">
          <button className="brnew" onClick={() => setMaking(true)}>{t('+ New worktree…')}</button>
          {dir && <button className="brnew" onClick={() => void navigator.clipboard.writeText(dir).then(() => toast(t('Copied')))}>{t('Copy path')}</button>}
        </div>
      </>}
    </div>
  )
}

/** Branches | Worktrees, with how many worktrees. */
export function TreeTabs({ tab, setTab, trees }: { tab: 'tree' | 'branch'; setTab: (x: 'tree' | 'branch') => void; trees?: number }) {
  return (
    <div className="seg wtseg" role="radiogroup" aria-label={t('Branches or worktrees')}>
      <button role="radio" aria-checked={tab === 'branch'} onClick={() => setTab('branch')}>{t('Branches')}</button>
      <button role="radio" aria-checked={tab === 'tree'} onClick={() => setTab('tree')}>{t('Worktrees')}{trees != null && <em>{trees}</em>}</button>
    </div>
  )
}
