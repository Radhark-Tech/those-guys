import { hot } from '../shortcuts'
import { memo, useEffect, useRef, useState } from 'react'
import { call, errText, kbd } from '../api'
import { ago, toast } from '../state/store'
import { refreshGit } from '../state/actions'
import { confirmDlg, menuAt } from '../ui'
import { FileIcon } from '../look'
import { Ci, Ib, type CiName } from './Ci'
import { Fold } from './Explorer'
import { openFile, abs, dragFiles, useTreeRev } from './codeStore'
import type { Changes, Change, Commit } from '../../shared/contracts'
import { t, dateLocale } from '../../shared/i18n'

/** A row's icon button: the row itself opens the diff, so the click stops here. */
const B = ({ i, title, f }: { i: CiName; title: string; f: () => void }) => <Ib icon={i} title={title} onClick={(e) => { e.stopPropagation(); f() }} />
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const nameOf = (p: string) => p.split('/').pop()!

// the message you were writing survives switching panels
const drafts = new Map<string, string>()

/** VS Code's Source Control: stage, unstage, discard, commit, stashes, pull/push, and the commit graph. */
function ScmPanelView({ pid }: { pid: string }) {
  const [ch, setCh] = useState<Changes | null | undefined>(undefined)
  const [msg, setMsg] = useState(drafts.get(pid) ?? '')
  const [busy, setBusy] = useState('')
  const [log, setLog] = useState<Commit[]>([])
  const [stashes, setStashes] = useState<string[]>([])
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const rev = useTreeRev(pid) // its files changed on disk

  // one load at a time, plus one more if asked meanwhile: a slow read never lands after a newer one
  const loading = useRef<'idle' | 'busy' | 'again'>('idle')
  const load = async () => {
    if (loading.current !== 'idle') return void (loading.current = 'again')
    loading.current = 'busy'
    try {
      const [c, l, s] = await Promise.all([call('git:changes', pid).catch(() => null), call('git:log', pid, 0).catch(() => []), call('git:stashList', pid).catch(() => [])])
      setCh(c)
      setLog(l)
      setStashes(s)
      refreshGit() // the status bar's branch and counts follow commits, stashes and pulls made here
    } finally {
      const again = (loading.current as string) === 'again' // set by a call made during the await
      loading.current = 'idle'
      if (again) void load()
    }
  }
  useEffect(() => {
    load()
    addEventListener('focus', load)
    return () => removeEventListener('focus', load)
  }, [pid, rev])
  useEffect(() => void drafts.set(pid, msg), [pid, msg])

  /** Run a git action; git's own message on failure. */
  const act = async (label: string, f: () => Promise<string | null>, ok?: string) => {
    setBusy(label)
    try {
      const err = await f()
      if (err) toast(err)
      else if (ok) toast(ok)
      return !err
    } catch (e) {
      toast(errText(e))
      return false
    } finally {
      setBusy('')
      load()
    }
  }

  const head = (tools?: React.ReactNode) => <div className="vhead">{t('Source Control')}<span className="grow" />{tools}</div>
  if (ch === undefined) return <div className="explorer scm">{head()}</div>
  if (!ch) return <div className="explorer scm">{head()}<div className="shint">{t('This folder is not a git repository.')}</div>
      <div className="scmrow"><button className="scmbtn" disabled={!!busy} onClick={() => act('init', () => call('git:init', pid), t('Initialized a git repository'))}>{busy ? t('Initializing…') : t('Initialize repository')}</button></div></div>

  const all = ch.staged.length + ch.unstaged.length
  const commit = async (amend = false) => {
    if (busy || (!amend && (!msg.trim() || !all))) return false
    // an amend takes what's staged; an empty message keeps the old one
    const ok = await act('commit', () => call('git:commit', pid, msg, !amend && !ch.staged.length, amend), amend ? t('Amended {branch}', { branch: ch.branch }) : t('Committed on {branch}', { branch: ch.branch }))
    if (ok) setMsg('')
    return ok
  }
  const pull = () => act('pull', () => call('git:pull', pid), t('Pulled'))
  const push = () => act('push', () => call('git:push', pid), ch.upstream ? t('Pushed') : t('Published'))
  const fetch = () => act('fetch', () => call('git:fetch', pid), t('Fetched'))
  const stash = () => act('stash', () => call('git:stash', pid), t('Stashed'))
  const pop = (i = 0) => act('stash', () => call('git:stashPop', pid, i), t('Popped the stash'))
  const commitMenu = (e: React.MouseEvent<HTMLButtonElement>) => menuAt(e.currentTarget, [
    { icon: <Ci name="check" />, label: t('Commit'), onClick: () => commit(), disabled: !msg.trim() || !all },
    { icon: <Ci name="edit" />, label: t('Commit (Amend)'), onClick: () => commit(true) },
    { icon: <Ci name="cloud-upload" />, label: t('Commit & Push'), onClick: async () => (await commit()) && push(), disabled: !msg.trim() || !all },
    { sep: true },
    { icon: <Ci name="git-stash" />, label: t('Stash all'), onClick: stash, disabled: !all },
  ])
  const moreMenu = (e: React.MouseEvent<HTMLButtonElement>) => menuAt(e.currentTarget, [
    { icon: <Ci name="repo-pull" />, label: t('Pull'), onClick: pull },
    { icon: <Ci name="repo-push" />, label: ch.upstream ? t('Push') : t('Publish branch'), onClick: push },
    { icon: <Ci name="repo-fetch" />, label: t('Fetch'), onClick: fetch },
    { sep: true },
    { icon: <Ci name="git-stash" />, label: t('Stash all'), onClick: stash, disabled: !all },
    { icon: <Ci name="git-stash-pop" />, label: t('Pop latest stash'), onClick: () => pop(), disabled: !stashes.length },
  ])
  const discard = (cs: Change[]) =>
    confirmDlg({
      title: cs.length === 1 ? t('Discard changes to {name}?', { name: nameOf(cs[0].path) }) : t('Discard all {n} changes?', { n: cs.length }),
      body: cs.some((c) => c.code === 'U') ? t('Edits go back to the last staged or committed version; new files go to the Trash.') : t('Edits go back to the last staged or committed version. This cannot be undone.'),
      yes: t('Discard'),
      onYes: () => act('discard', () => call('git:discard', pid, cs.filter((c) => c.code !== 'U').map((c) => c.path), cs.filter((c) => c.code === 'U').map((c) => c.path))),
    })
  const drop = (i: number) =>
    confirmDlg({
      title: t('Drop the stash "{name}"?', { name: stashes[i] }),
      body: t('Its changes are gone for good.'),
      yes: t('Drop'),
      onYes: () => act('stash', () => call('git:stashDrop', pid, i), t('Dropped the stash')),
    })
  const sync = ch.upstream ? (ch.behind ? 'pull' : ch.ahead ? 'push' : null) : 'publish'
  const fold = (id: string) => ({ id, open: !folded[id], toggle: () => setFolded((f) => ({ ...f, [id]: !f[id] })) })
  const cnt = (n: number) => <span className="cnt">{n}</span>

  const row = (c: Change, staged: boolean) => (
    // a div, not a button: it holds buttons
    <div key={(staged ? 's:' : 'u:') + c.path} className={`fl scrow${c.code === 'D' ? ' gD' : ''}`} role="button" tabIndex={0} title={t('{path} · open changes', { path: c.path })} draggable={c.code !== 'D'} onDragStart={(e) => dragFiles(e, [abs(pid, c.path)])}
      onClick={() => c.code === 'D' ? toast(t('That file is deleted; its old version is in the commit history')) : openFile(pid, abs(pid, c.path), { kind: 'diff' })}>
      <FileIcon name={nameOf(c.path)} />
      <span className="nm">{nameOf(c.path)}</span>
      <small>{dirOf(c.path)}</small>
      <span className="grow" />
      <span className="rh">
        {c.code !== 'D' && <B i="go-to-file" title={t('Open file')} f={() => openFile(pid, abs(pid, c.path))} />}
        {staged ? <B i="remove" title={t('Unstage')} f={() => act('unstage', () => call('git:unstage', pid, [c.path]))} />
          : <>
              <B i="discard" title={t('Discard changes')} f={() => discard([c])} />
              <B i="add" title={t('Stage')} f={() => act('stage', () => call('git:stage', pid, [c.path]))} />
            </>}
      </span>
      <span className={`gs ${c.code}`}>{c.code}</span>
    </div>
  )

  return (
    <div className="explorer scm">
      {head(<>
        <Ib icon="check" title={kbd(t('Commit ⌘Enter'))} onClick={() => commit()} />
        <Ib icon="refresh" title={t('Refresh')} onClick={load} />
        <Ib icon="ellipsis" title={t('Pull, push, stash…')} onClick={moreMenu} />
      </>)}
      <textarea className="scmsg" value={msg} rows={Math.min(8, Math.max(3, msg.split('\n').length))} placeholder={t('Message ({keys} to commit on "{branch}")', { keys: kbd('⌘Enter'), branch: ch.branch })}
        onChange={(e) => setMsg(e.target.value)} onKeyDown={(e) => hot(e, 'confirm') && (e.preventDefault(), commit())} />
      <div className="scmrow">
        {all > 0 || !sync ? (
          <button className="scmbtn" disabled={!msg.trim() || !all || !!busy} onClick={() => commit()} title={ch.staged.length ? t('Commit the staged changes') : t('Stage everything and commit')}>
            <Ci name={busy === 'commit' ? 'sync' : 'check'} className={busy === 'commit' ? 'spin' : undefined} />{busy === 'commit' ? t('Committing…') : ch.staged.length ? t('Commit') : t('Commit all')}
          </button>
        ) : (
          <button className="scmbtn" disabled={!!busy} onClick={sync === 'pull' ? pull : push}>
            <Ci name={busy ? 'sync' : sync === 'pull' ? 'repo-pull' : sync === 'publish' ? 'cloud-upload' : 'repo-push'} className={busy ? 'spin' : undefined} />
            {busy ? t('Working…') : sync === 'publish' ? t('Publish branch') : sync === 'pull' ? t('Pull {n}', { n: ch.behind }) : t('Push {n}', { n: ch.ahead })}
          </button>
        )}
        <button className="scmbtn scmchev" disabled={!!busy} title={t('More commit actions')} aria-label={t('More commit actions')} onClick={commitMenu}><Ci name="chevron-down" /></button>
      </div>

      {ch.staged.length > 0 && (
        <Fold {...fold('staged')} title={t('Staged Changes')} end={cnt(ch.staged.length)} tools={<B i="remove" title={t('Unstage all')} f={() => act('unstage', () => call('git:unstage', pid, ch.staged.map((c) => c.path)))} />}>
          {ch.staged.map((c) => row(c, true))}
        </Fold>
      )}
      <Fold {...fold('changes')} title={t('Changes')} end={cnt(ch.unstaged.length)} tools={!!ch.unstaged.length && <>
        <B i="discard" title={t('Discard all changes')} f={() => discard(ch.unstaged)} />
        <B i="add" title={t('Stage all')} f={() => act('stage', () => call('git:stage', pid, ch.unstaged.map((c) => c.path)))} />
      </>}>
        {ch.unstaged.map((c) => row(c, false))}
        {!all && <div className="sh">{t('No changes.')}</div>}
      </Fold>
      {stashes.length > 0 && (
        <Fold {...fold('stashes')} title={t('Stashes')} note={String(stashes.length)}>
          {stashes.map((s, i) => (
            <div key={i + s} className="fl scrow" title={`stash@{${i}} · ${s}`}>
              <Ci name="archive" className="sti" />
              <span className="nm">{s}</span>
              <span className="grow" />
              <span className="rh">
                <B i="check" title={t('Apply')} f={() => act('stash', () => call('git:stashApply', pid, i), t('Applied the stash'))} />
                <B i="git-stash-pop" title={t('Pop')} f={() => pop(i)} />
                <B i="trash" title={t('Drop')} f={() => drop(i)} />
              </span>
            </div>
          ))}
        </Fold>
      )}
      <Fold {...fold('graph')} title={t('Graph')} tools={<>
        <B i="repo-fetch" title={t('Fetch')} f={fetch} />
        <B i="repo-pull" title={t('Pull')} f={pull} />
        <B i="repo-push" title={ch.upstream ? t('Push') : t('Publish branch')} f={push} />
      </>}>
        <div className="graph">
          {log.map((c) => <CommitRow key={c.sha} pid={pid} c={c} />)}
          {log.length > 0 && log.length % 100 === 0 && <button className="fl more" onClick={async () => setLog([...log, ...(await call('git:log', pid, log.length))])}>{t('Load more')}</button>}
          {!log.length && <div className="sh">{t('No commits yet.')}</div>}
        </div>
      </Fold>
    </div>
  )
}
// memo: the editor reports its cursor on every keystroke, re-rendering the Code view around it
export const ScmPanel = memo(ScmPanelView)

function CommitRow({ pid, c }: { pid: string; c: Commit }) {
  const [files, setFiles] = useState<Change[] | null>(null)
  const [open, setOpen] = useState(false)
  const toggle = async () => {
    setOpen(!open)
    if (!files) setFiles(await call('git:commitFiles', pid, c.sha).catch(() => []))
  }
  return (
    <>
      <button className={`fl commit${open ? ' on' : ''}`} onClick={toggle} title={`${c.sha.slice(0, 7)} · ${c.author} · ${new Date(c.date).toLocaleString(dateLocale())}\n\n${c.subject}`}>
        <span className="dot" />
        <span className="nm">{c.subject}</span>
        {c.refs.map((r) => <span key={r} className={`refb${r.startsWith('HEAD -> ') ? ' head' : r.startsWith('tag: ') ? ' tag' : ''}`}>{r.replace(/^HEAD -> |^tag: /, '')}</span>)}
        <small>{c.author.split(' ')[0]} · {ago(c.date)}</small>
      </button>
      {open && files?.map((f) => (
        <button key={f.path} className={`fl cfile${f.code === 'D' ? ' gD' : ''}`} title={t('{path} · changes in this commit', { path: f.path })} onClick={() => openFile(pid, abs(pid, f.path), { kind: 'commit', ref: c.sha })}>
          <FileIcon name={nameOf(f.path)} />
          <span className="nm">{nameOf(f.path)}</span>
          <small>{dirOf(f.path)}</small>
          <span className="grow" />
          <span className={`gs ${f.code}`}>{f.code}</span>
        </button>
      ))}
    </>
  )
}
