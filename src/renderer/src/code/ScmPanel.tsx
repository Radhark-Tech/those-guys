import { useEffect, useState } from 'react'
import { call, errText, mod, kbd } from '../api'
import { toast } from '../state/store'
import { refreshGit } from '../state/actions'
import { confirmDlg } from '../ui'
import { FileIcon } from '../look'
import { useCode, openFile, abs } from './codeStore'
import type { Changes, Change, Commit } from '../../../main/git'
import { t, dateLocale } from '../../../shared/i18n'

const ICON = {
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  undo: <><path d="M9 14L4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></>,
  file: <><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" /><path d="M14 2v5h6" /></>,
  refresh: <><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></>,
  down: <path d="M12 5v14M6 13l6 6 6-6" />,
  up: <path d="M12 19V5M6 11l6-6 6 6" />,
  branch: <><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="8" r="2.5" /><path d="M6 8.5v7M18 10.5c0 4-6 3-11 5.5" /></>,
}
const Btn = ({ i, title, onClick }: { i: keyof typeof ICON; title: string; onClick: () => void }) => (
  <button className="pa" title={title} aria-label={title} onClick={(e) => { e.stopPropagation(); onClick() }}>
    <svg className="ic" viewBox="0 0 24 24" aria-hidden>{ICON[i]}</svg>
  </button>
)

const UNITS = [[31536000, t('y')], [2592000, t('mo')], [604800, t('w')], [86400, t('d')], [3600, t('h')], [60, t('m')]] as const
const ago = (ms: number) => {
  const s = (Date.now() - ms) / 1000
  for (const [n, u] of UNITS) if (s >= n) return `${Math.floor(s / n)}${u}`
  return t('now')
}

// the message you were writing survives switching panels
const drafts = new Map<string, string>()

/** VS Code's Source Control: stage, unstage, discard, commit, pull/push, and the commit history. */
export function ScmPanel({ pid }: { pid: string }) {
  const [ch, setCh] = useState<Changes | null | undefined>(undefined)
  const [msg, setMsg] = useState(drafts.get(pid) ?? '')
  const [busy, setBusy] = useState('')
  const [log, setLog] = useState<Commit[]>([])
  const [graph, setGraph] = useState(true)
  const rev = useCode((s) => s.treeRev) // files changed on disk

  const load = async () => {
    setCh(await call('git:changes', pid).catch(() => null))
    setLog(await call('git:log', pid, 0).catch(() => []))
    refreshGit()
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

  if (ch === undefined) return <div className="scm"><div className="sidehead"><span>{t('Source Control')}</span></div></div>
  if (!ch) return <div className="scm"><div className="sidehead"><span>{t('Source Control')}</span></div><div className="shint">{t('This folder is not a git repository.')}</div>
      <button className="scmbtn" disabled={!!busy} onClick={() => act('init', () => call('git:init', pid), t('Initialized a git repository'))}>{busy ? t('Initializing…') : t('Initialize repository')}</button></div>

  const all = ch.staged.length + ch.unstaged.length
  const commit = async () => {
    if (!msg.trim() || !all || busy) return
    if (await act('commit', () => call('git:commit', pid, msg, !ch.staged.length), t('Committed on {branch}', { branch: ch.branch }))) setMsg('')
  }
  const discard = (cs: Change[]) =>
    confirmDlg({
      title: cs.length === 1 ? t('Discard changes to {name}?', { name: cs[0].path.split('/').pop()! }) : t('Discard all {n} changes?', { n: cs.length }),
      body: cs.some((c) => c.code === 'U') ? t('Edits go back to the last staged or committed version; new files go to the Trash.') : t('Edits go back to the last staged or committed version. This cannot be undone.'),
      yes: t('Discard'),
      onYes: () => act('discard', () => call('git:discard', pid, cs.filter((c) => c.code !== 'U').map((c) => c.path), cs.filter((c) => c.code === 'U').map((c) => c.path))),
    })
  const sync = ch.upstream ? (ch.behind ? 'pull' : ch.ahead ? 'push' : null) : 'publish'

  const row = (c: Change, staged: boolean) => (
    // a div, not a button: it holds buttons
    <div key={(staged ? 's:' : 'u:') + c.path} className="fl scrow" role="button" tabIndex={0} title={t('{path} · open changes', { path: c.path })}
      onClick={() => c.code === 'D' ? toast(t('That file is deleted; its old version is in the commit history')) : openFile(pid, abs(pid, c.path), { kind: 'diff' })}>
      <FileIcon name={c.path.split('/').pop()!} />
      <span className="nm">{c.path.split('/').pop()}</span>
      <small>{c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/')) : ''}</small>
      <span className="acts-h">
        {c.code !== 'D' && <Btn i="file" title={t('Open file')} onClick={() => openFile(pid, abs(pid, c.path))} />}
        {staged ? <Btn i="minus" title={t('Unstage')} onClick={() => act('unstage', () => call('git:unstage', pid, [c.path]))} />
          : <>
              <Btn i="undo" title={t('Discard changes')} onClick={() => discard([c])} />
              <Btn i="plus" title={t('Stage')} onClick={() => act('stage', () => call('git:stage', pid, [c.path]))} />
            </>}
      </span>
      <span className={`gs ${c.code}`}>{c.code}</span>
    </div>
  )

  return (
    <div className="scm">
      <div className="sidehead">
        <span>{t('Source Control')}</span>
        <span className="grow" />
        <Btn i="refresh" title={t('Refresh')} onClick={load} />
      </div>
      <div className="scbranch">
        <svg className="ic" viewBox="0 0 24 24" aria-hidden>{ICON.branch}</svg>
        <span className="nm">{ch.branch}</span>
        {!!ch.behind && <span title={t('{n} to pull', { n: ch.behind })}>↓{ch.behind}</span>}
        {!!ch.ahead && <span title={t('{n} to push', { n: ch.ahead })}>↑{ch.ahead}</span>}
        <span className="grow" />
        <Btn i="down" title={t('Pull')} onClick={() => act('pull', () => call('git:pull', pid), t('Pulled'))} />
        <Btn i="up" title={ch.upstream ? t('Push') : t('Publish branch')} onClick={() => act('push', () => call('git:push', pid), t('Pushed'))} />
      </div>
      <textarea className="scmsg" value={msg} rows={Math.min(8, Math.max(2, msg.split('\n').length))} placeholder={t('Message ({keys} to commit on "{branch}")', { keys: kbd('⌘Enter'), branch: ch.branch })}
        onChange={(e) => setMsg(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && mod(e) && (e.preventDefault(), commit())} />
      {all > 0 || !sync ? (
        <button className="scmbtn" disabled={!msg.trim() || !all || !!busy} onClick={commit} title={ch.staged.length ? t('Commit the staged changes') : t('Stage everything and commit')}>
          {busy === 'commit' ? t('Committing…') : ch.staged.length ? t('Commit') : t('Commit all')}
        </button>
      ) : (
        <button className="scmbtn" disabled={!!busy} onClick={() => (sync === 'pull' ? act('pull', () => call('git:pull', pid), t('Pulled')) : act('push', () => call('git:push', pid), sync === 'publish' ? t('Published') : t('Pushed')))}>
          {busy ? t('Working…') : sync === 'publish' ? t('Publish branch') : sync === 'pull' ? t('Pull {n}', { n: ch.behind }) : t('Push {n}', { n: ch.ahead })}
        </button>
      )}

      {ch.staged.length > 0 && (
        <>
          <div className="scgroup"><span>{t('Staged Changes')}</span><span className="grow" /><span className="acts-h"><Btn i="minus" title={t('Unstage all')} onClick={() => act('unstage', () => call('git:unstage', pid, ch.staged.map((c) => c.path)))} /></span><span className="cnt">{ch.staged.length}</span></div>
          {ch.staged.map((c) => row(c, true))}
        </>
      )}
      {ch.unstaged.length > 0 && (
        <>
          <div className="scgroup"><span>{t('Changes')}</span><span className="grow" /><span className="acts-h"><Btn i="undo" title={t('Discard all changes')} onClick={() => discard(ch.unstaged)} /><Btn i="plus" title={t('Stage all')} onClick={() => act('stage', () => call('git:stage', pid, ch.unstaged.map((c) => c.path)))} /></span><span className="cnt">{ch.unstaged.length}</span></div>
          {ch.unstaged.map((c) => row(c, false))}
        </>
      )}
      {!all && <div className="shint">{t('No changes.')}</div>}

      <button className="sidehead fold scgraph" aria-expanded={graph} onClick={() => setGraph(!graph)}>
        <span className="tw">{graph ? '▾' : '▸'}</span><span>{t('Graph')}</span>
      </button>
      {graph && (
        <div className="graph">
          {log.map((c) => <CommitRow key={c.sha} pid={pid} c={c} />)}
          {log.length > 0 && log.length % 100 === 0 && <button className="fl more" onClick={async () => setLog([...log, ...(await call('git:log', pid, log.length))])}>{t('Load more')}</button>}
          {!log.length && <div className="shint">{t('No commits yet.')}</div>}
        </div>
      )}
    </div>
  )
}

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
        <button key={f.path} className="fl cfile" title={t('{path} · changes in this commit', { path: f.path })} onClick={() => openFile(pid, abs(pid, f.path), { kind: 'commit', ref: c.sha })}>
          <FileIcon name={f.path.split('/').pop()!} />
          <span className="nm">{f.path.split('/').pop()}</span>
          <small>{f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : ''}</small>
          <span className={`gs ${f.code}`}>{f.code}</span>
        </button>
      ))}
    </>
  )
}
