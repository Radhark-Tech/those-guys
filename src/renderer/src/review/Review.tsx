import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { useApp, acct, acctLogo, modelLabel, defaultModel, effortLabel, toast, ago } from '../state/store'
import { refreshPrs, openPr, loadChat, addProject } from '../state/actions'
import { popAt, closePop, menuAt } from '../ui'
import { call, errText, isWin } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane } from '../panes/ChatPane'
import { Loader } from '../panes/AgentMark'
import { FileIcon } from '../look'
import { stored, keep } from '../meetings/Meetings'
import { parseDiff, findFile, fileKey, reviewBody, withLines, type DiffFile, type DiffLine } from './diff'
import type { LineComment, ModelChoice, Pr, PrDetail, ReviewEvent, ReviewGuide, ReviewState } from '../../../shared/types'
import { t } from '../../../shared/i18n'

type Tab = 'overview' | 'guide' | 'diff' | 'test'
type Tick = (key: string, on: boolean) => void
type Go = (path: string, line?: number, within?: string) => void // within: the id of the part of the tab to look in first
type Drafts = NonNullable<ReviewState['drafts']>
type Side = LineComment['side']
type Check = ReviewGuide['steps'][number]['checks'][number]
/**
 * What goes on a diff's lines: comments on GitHub, yours waiting for the review (on the diff at `sha`) and how to add
 * one, and the guide's spot-checks, with the file at `sha` for those on lines the diff doesn't show.
 */
const Lines = createContext<{
  posted: PrDetail['comments']; drafts: Drafts; sha: string; put: (f: (d: Drafts) => Drafts) => void; send: (c: LineComment) => Promise<void>
  checks: Check[]; fileAt: (path: string) => Promise<string>
} | null>(null)
const LOOK = 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5'
const CHAT = 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z'
const SCREEN = 'M3 4h18v12H3zM8 20h8M12 16v4'
const MODEL_KEY = 'tg.prModel'
const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const Ic = ({ d }: { d: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const pad = (n: number) => String(n).padStart(2, '0')
/** The guide's text: `code`, and [links](https://…) the agent built to things outside the diff (they open in the browser). */
const TOKEN = /(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|`[^`]+`)/
const inline = (s: string): ReactNode[] => s.split(TOKEN).map((x, i) => {
  if (!(i % 2)) return x
  if (x[0] === '`') return <code key={i}>{x.slice(1, -1)}</code>
  const [, label, url] = x.match(/^\[(.+)\]\((.+)\)$/)!
  return <a key={i} href={url} target="_blank" rel="noreferrer" title={url}>{inline(label)}</a>
})
const plain = (s: string) => s.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, '$1').replace(/`/g, '')
const split = (path: string) => [path.slice(path.lastIndexOf('/') + 1), path.slice(0, path.lastIndexOf('/') + 1)] as const
const Nums = ({ a, d }: { a: number; d: number }) => <span className="rnums">{a > 0 && <span className="pl">+{a}</span>}{d > 0 && <span className="mi">−{d}</span>}</span>
const stepsDone = (g: ReviewGuide | undefined, s: ReviewState) => g?.steps.filter((_, i) => s.done[`s${i}`]).length ?? 0
const openChecks = (g: ReviewGuide | undefined, s: ReviewState) => g?.steps.reduce((n, st, i) => n + (s.done[`s${i}`] ? 0 : st.checks.length), 0) ?? 0
/** Links in the PR's description open in the browser. */
const external = (e: MouseEvent) => {
  const a = (e.target as Element).closest('a')
  if (a?.href.startsWith('http')) (e.preventDefault(), window.open(a.href))
}
/** Markdown as GitHub writes it (the PR's description, a comment), sanitized. */
function Md({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { gfm: true, async: false }) as string), [text])
  return <div className="mdbody" onClick={external} dangerouslySetInnerHTML={{ __html: html }} />
}
const Avatar = ({ login, size }: { login: string; size: number }) => (
  <img className="av" src={`https://github.com/${encodeURIComponent(login)}.png?size=${size * 2}`} width={size} height={size} alt="" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
)

/** The PRs asked of you on the left, grouped by repo; the open one on the right. */
export function ReviewView() {
  const prs = useApp((s) => s.prs)
  const sel = useApp((s) => s.prSel)
  const projects = useApp((s) => s.projects)
  const [gh, setGh] = useState<'missing' | 'login' | 'ready' | null>(null)
  const [loading, setLoading] = useState(false)
  const last = useRef(0)
  // on open, every 5 minutes while open, back in the window (at most once a minute), and with the button
  const load = async (force = false) => {
    if (!force && Date.now() - last.current < 60_000) return
    last.current = Date.now()
    const st = await call('gh:status').catch(() => 'missing' as const)
    setGh(st)
    if (st !== 'ready') return
    setLoading(true)
    await refreshPrs()
    setLoading(false)
  }
  useEffect(() => {
    void load(true)
    const every = setInterval(() => void load(true), 5 * 60_000)
    const focus = () => void load()
    addEventListener('focus', focus)
    return () => (clearInterval(every), removeEventListener('focus', focus))
  }, [])
  const groups = useMemo(() => {
    const m = new Map<string, Pr[]>()
    for (const p of prs ?? []) m.set(p.repo, [...(m.get(p.repo) ?? []), p])
    return [...m]
  }, [prs])
  const tint = (pid?: string) => {
    const c = projects.find((p) => p.id === pid)?.color
    return { ['--cc' as any]: c ? `var(${c})` : 'var(--faint)' }
  }
  const row = (p: Pr) => (
    <button key={p.number} className={`sess pr${p.draft ? ' draft' : ''}`} aria-current={sel?.repo === p.repo && sel.number === p.number} onClick={() => openPr(p.repo, p.number)}>
      <span className={`led ${p.writing ? 'busy' : p.guide ? 'on' : 'off'}`} style={{ ['--sc' as any]: `var(${p.writing ? '--claude' : '--ok'})` }} />
      <span className="nm">
        {p.title}
        <em>#{p.number} · {p.author} · {ago(p.updatedAt)}{p.writing ? ` · ${t('writing the guide…')}` : p.guide ? ` · ${t('{done} of {n} steps', { done: p.guide.done, n: p.guide.steps })}` : ''}</em>
      </span>
      {p.draft ? <span className="chip" style={{ ['--cc' as any]: 'var(--faint)' }}>{t('draft')}</span> : p.assignee && !p.reviewer && <span className="chip" style={{ ['--cc' as any]: 'var(--tunnel)' }}>{t('assigned')}</span>}
    </button>
  )
  return (
    <div className="view skills wf">
      <nav className="slist" aria-label={t('Review')}>
        <div className="shead">
          <b>{t('Review')}</b>
          <button className="pa" title={t('Refresh')} aria-label={t('Refresh')} disabled={loading} onClick={() => void load(true)}><Ic d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" /></button>
        </div>
        <div className="sscroll">
          {gh === 'missing' || gh === 'login' ? (
            <div className="sempty rgh">
              {gh === 'missing' ? t('Reviewing needs the GitHub CLI. Install it, then log in:') : t('Log in to the GitHub CLI:')}
              {gh === 'missing' && <code>{isWin ? 'winget install GitHub.cli' : 'brew install gh'}</code>}
              <code>gh auth login</code>
              <button className="btn" onClick={() => void load(true)}>{t('Check again')}</button>
            </div>
          ) : (
            groups.map(([repo, list]) => (
              <div key={repo} className="sgroup">
                <div className="sh" style={tint(list[0].projectId)} title={list[0].projectId ? undefined : t('Open its folder to check its PRs out')}>{repo} <small>{list.length}</small>{!list[0].projectId && <em>{t('not open here')}</em>}</div>
                {list.map(row)}
              </div>
            ))
          )}
          {gh === 'ready' && prs?.length === 0 && <p className="sempty">{t('Nothing waiting for your review.')}</p>}
          {(gh === null || (gh === 'ready' && !prs)) && <Loader label={t('those guys are asking GitHub')} />}
        </div>
        <div className="sfoot"><span>~/those-guys/reviews</span>{!!prs?.length && <small>{t('{n} waiting', { n: prs.length })}</small>}</div>
      </nav>
      {sel ? (
        <Detail key={`${sel.repo}#${sel.number}`} repo={sel.repo} number={sel.number} first={sel.tab} />
      ) : (
        <div className="welcome">
          <div>
            <p>{t('Every open PR on GitHub where you’re asked to review or assigned.')}<br />{t('An agent writes a guide to read it by and can test it in a checkout. You send the review from here.')}</p>
          </div>
        </div>
      )}
    </div>
  )
}

function ModelButton({ model, setModel }: { model: ModelChoice | null; setModel: (m: ModelChoice) => void }) {
  return (
    <button className="agent" title={t('The agent that writes the guide and tests the PR')}
      onClick={(e) => popAt(e.currentTarget, <ModelPicker latest value={model} onPick={(x) => (setModel(x), keep(MODEL_KEY, x))} />)}>
      <span className="ag">{model && acctLogo(model.accountId)}</span>
      <span className="agt"><small>{model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : t('Pick an agent')}</small></span>
      <Ic d="M6 9l6 6 6-6" />
    </button>
  )
}

/** One PR: its tabs, what's saved for it, and the agent runs on it. */
function Detail({ repo, number, first }: { repo: string; number: number; first?: Tab }) {
  const pr = useApp((s) => s.prs?.find((p) => p.repo === repo && p.number === number))
  const projects = useApp((s) => s.projects)
  const [d, setD] = useState<PrDetail | null>(null)
  const [st, setSt] = useState<ReviewState | null>(null)
  const now = useRef<ReviewState | null>(null) // what's ticked and noted this instant, for the submit popover
  now.current = st
  const [files, setFiles] = useState<DiffFile[] | null>(null)
  const [tab, setTab] = useState<Tab | null>(first ?? null)
  const [model, setModel] = useState<ModelChoice | null>(() => {
    const k = stored<ModelChoice>(MODEL_KEY)
    return k && acct(k.accountId) ? k : defaultModel()
  })
  const [busy, setBusy] = useState<'guide' | 'checkout' | 'test' | 'cleanup' | null>(null)
  const [err, setErr] = useState('')
  const [jump, setJump] = useState<{ path: string; line?: number; old?: boolean; within?: string; at: number } | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const writing = busy === 'guide' || !!pr?.writing

  useEffect(() => {
    if (first) setTab(first)
  }, [first])
  // the PR, its diff and what's saved, always together; a later load wins over a slower earlier one
  const loads = useRef(0)
  const load = async () => {
    const n = ++loads.current
    try {
      const { diff, ...pd } = await call('prs:get', repo, number) // details and diff at one commit
      const s = await call('prs:state', repo, number) // after: a tick saved while GitHub answered is in it
      if (n !== loads.current) return
      setD(pd)
      setFiles(parseDiff(diff))
      setSt(s)
      setErr('')
      setTab((x) => x ?? (s.guide ? 'guide' : 'overview'))
    } catch (e) {
      if (n === loads.current) setErr(errText(e))
    }
  }
  // again when GitHub says it changed (new commits), once a guide is written, and when its project opens
  useEffect(() => void (!writing && load()), [writing, projects.length, pr?.updatedAt])

  const save = (patch: { done?: Record<string, boolean>; notes?: Record<string, string>; drafts?: Drafts }) => {
    const s = now.current
    if (s) setSt((now.current = { ...s, done: { ...s.done, ...patch.done }, notes: { ...s.notes, ...patch.notes }, ...(patch.drafts ? { drafts: patch.drafts } : {}) }))
    call('prs:mark', repo, number, patch).catch((e) => toast(errText(e)))
  }
  const tick: Tick = (k, on) => save({ done: { [k]: on } })
  const note = (title: string, text: string) => (now.current?.notes[title] ?? '') !== text && save({ notes: { [title]: text } })
  const act = async (what: NonNullable<typeof busy>, f: () => Promise<unknown>) => {
    setBusy(what)
    setErr('')
    try {
      await f()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(null)
    }
  }
  const withModel = (f: (m: ModelChoice) => Promise<unknown>) => (model ? f(model) : toast(t('Pick an agent first.')))
  const writeGuide = () => withModel((m) => act('guide', async () => (await call('prs:guide', repo, number, m), setTab('guide'))))
  const test = () => withModel((m) => act('test', async () => {
    const id = await call('prs:testChat', repo, number, m)
    setSt((s) => s && (now.current = { ...s, testChatId: id }))
    setTab('test')
    void load() // checked out at its latest commit
  }))
  const checkout = () => act('checkout', async () => (await call('prs:checkout', repo, number), await load()))
  const cleanup = () => act('cleanup', async () => (await call('prs:cleanup', repo, number), await load()))

  /** To a file, or a line in it: in this tab when it shows the file, else in Diff. */
  const go: Go = (path, line, within) => {
    const f = files && findFile(files, path)
    if (!f) return toast(t('{path} isn’t in this PR’s diff.', { path }))
    const here = [...(body.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].some((e) => e.dataset.path === f.path)
    if (!here) setTab('diff')
    setJump({ path: f.path, line, old: f.status === 'deleted', within: here ? within : undefined, at: Date.now() })
  }
  useEffect(() => {
    if (!jump) return
    let tries = 0
    let frame = 0
    const find = () => {
      const root = (jump.within && document.getElementById(jump.within)) || body.current
      const card = [...(root?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].find((e) => e.dataset.path === jump.path)
      // the new side's line; a deleted file has only the old side
      const row = jump.line ? card?.querySelector<HTMLElement>(`tr[data-${jump.old ? 'old' : 'ln'}="${jump.line}"]`) : null
      if ((!card || (jump.line && !row)) && tries++ < 120) return void (frame = requestAnimationFrame(find)) // a collapsed card opens first, a line outside the diff loads
      body.current?.querySelectorAll('tr.at').forEach((r) => r.classList.remove('at'))
      row?.classList.add('at')
      ;(row ?? card)?.scrollIntoView({ block: row ? 'center' : 'start' }) // instant: a smooth scroll stops when the colours re-render the rows
    }
    find()
    return () => cancelAnimationFrame(frame)
  }, [jump])

  const texts = useMemo(() => new Map<string, Promise<string>>(), [d?.headSha]) // the files at the diff's commit, once each
  const lines = d && st && {
    posted: d.comments,
    drafts: st.drafts ?? [],
    sha: d.headSha,
    put: (f: (x: Drafts) => Drafts) => save({ drafts: f(now.current?.drafts ?? []) }),
    send: async (c: LineComment) => (await call('prs:comment', repo, number, d.headSha, c), toast(t('Comment sent to GitHub')), await load()),
    checks: st.guide?.steps.flatMap((x) => x.checks) ?? [],
    fileAt: (path: string) => texts.get(path) ?? texts.set(path, call('prs:file', repo, number, d.headSha, path)).get(path)!,
  }
  const pending = (st?.drafts ?? []).filter((c) => c.sha === d?.headSha).length
  const g = st?.guide
  const behind = !!(d?.checkoutSha && d.checkoutSha !== d.headSha) // the PR moved on since it was checked out
  const stale = !!(g && d && g.headSha !== d.headSha)
  const filesDone = (files ?? []).filter((f) => st?.done[fileKey(f)]).length
  const project = projects.find((p) => p.id === d?.projectId)
  const failing = d?.checks.filter((c) => c.state === 'fail').length ?? 0
  const running = d?.checks.filter((c) => c.state === 'pending').length ?? 0
  const LABELS: Record<Tab, string> = { overview: t('Overview'), guide: t('Guide'), diff: t('Diff'), test: t('Test') }
  const submit = (el: Element) => {
    const s = now.current ?? { done: {}, notes: {} }
    if (!d) return
    const n = (s.drafts ?? []).filter((c) => c.sha === d.headSha).length
    popAt(el, <SubmitPop repo={repo} number={number} sha={d.headSha} body={reviewBody(s.guide, s, d.headSha)} comments={n} onSent={() => void load()}
      summary={[g && t('{done} of {n} steps', { done: stepsDone(g, s), n: g.steps.length }), files && t('{done} of {n} files', { done: filesDone, n: files.length }), openChecks(g, s) > 0 && t('Spot-checks open: {n}', { n: openChecks(g, s) }), n > 0 && t('Line comments: {n}', { n })].filter((x): x is string => !!x)} />)
  }
  const reading = <div className="rempty"><div className="spin" /><b>{t('{model} is reading the PR', { model: model ? modelLabel(model) : t('The agent') })}</b><p>{t('In its checkout. Usually a few minutes; you can leave and come back.')}</p></div>
  const checkoutMenu = (el: Element) => menuAt(el, [
    { label: t('Show folder'), onClick: () => call('prs:reveal', repo, number) },
    { label: t('Update to its latest commit'), onClick: checkout },
    ...(d?.checkout && d.checkout !== project?.path ? [{ label: t('Remove the checkout'), danger: true, onClick: cleanup }] : []),
  ])

  return (
    <div className="rmain">
      <div className="tbar">
        <div className="stitle">
          <b>{d?.title ?? pr?.title ?? `#${number}`}</b>
          <small>
            {repo} #{number}
            {d && <> · {d.author} · <code>{d.head}</code> {t('into')} <code>{d.base}</code> · <Nums a={d.additions} d={d.deletions} /></>}
            {d && d.checks.length > 0 && (
              <span className={`ci ${failing ? 'fail' : running ? 'run' : 'pass'}`}>{failing ? t('Checks: {n} failing', { n: failing }) : running ? t('Checks: {n} running', { n: running }) : <><Ic d={CHECK} />{t('Checks pass')}</>}</span>
            )}
          </small>
        </div>
        <ModelButton model={model} setModel={setModel} />
        <button className="ib" onClick={() => window.open(d?.url ?? pr?.url ?? `https://github.com/${repo}/pull/${number}`)}><Ic d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />GitHub</button>
        {d?.projectId && (d.checkout
          ? <button className={`ib${behind ? ' behind' : ''}`} disabled={!!busy} title={d.checkout} onClick={(e) => checkoutMenu(e.currentTarget)}><Ic d="M6 3.5v12M18 9a6 6 0 0 1-6 6H8.5M6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z" />{busy === 'checkout' ? t('Checking out…') : behind ? t('Checkout is behind') : t('Checked out')}</button>
          : <button className="ib" disabled={!!busy} onClick={checkout}><Ic d="M6 3.5v12M18 9a6 6 0 0 1-6 6H8.5M6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z" />{busy === 'checkout' ? t('Checking out…') : t('Check out')}</button>)}
        <button className="ib go" style={{ ['--c' as any]: 'var(--ok)' }} onClick={(e) => submit(e.currentTarget)}><Ic d={CHECK} />{t('Submit review')}{pending > 0 && <small className="cnt" title={t('Line comments waiting for the review')}>{pending}</small>}</button>
      </div>
      <div className="rtabs" role="tablist">
        {(Object.keys(LABELS) as Tab[]).map((k) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{LABELS[k]}{k === 'diff' && files && <small>{files.length}</small>}</button>
        ))}
        {(g || filesDone > 0) && (
          <span className="prog">
            {g && `${t('{done} of {n} steps', { done: stepsDone(g, st!), n: g.steps.length })} · `}{t('{done} of {n} files', { done: filesDone, n: files?.length ?? 0 })}
            <i style={{ ['--v' as any]: `${files?.length ? (filesDone / files.length) * 100 : 0}%` }} />
          </span>
        )}
      </div>
      {d && !d.projectId && (
        <div className="wban warn"><span>{t('{repo} isn’t open here. Open its folder to check the PR out, write a guide and test it.', { repo })}</span><button className="btn" onClick={addProject}>{t('Open a folder…')}</button></div>
      )}
      {stale && !writing && (
        <div className="wban warn"><span>{t('New commits since this guide was written')} <small>{g!.headSha.slice(0, 7)} → {d!.headSha.slice(0, 7)}</small></span><button className="btn" onClick={writeGuide}>{t('Rewrite the guide')}</button></div>
      )}
      {err && <pre className="werr rerr">{err}</pre>}
      <Lines.Provider value={lines || null}>
      <div className="rbody" ref={body}>
        {!d || !st || !files ? (
          writing ? reading : err ? null : <Loader label={t('those guys are asking GitHub')} /> // its load waits for the guide: it rewrites the diff the agent reads
        ) : tab === 'overview' ? (
          <Overview d={d} files={files} st={st} go={go} project={project?.path} busy={!!busy} checkout={checkout} cleanup={cleanup} />
        ) : tab === 'guide' ? (
          writing ? (
            reading
          ) : g ? (
            <Guide g={g} st={st} files={files} tick={tick} note={note} go={go} jump={jump?.path} />
          ) : (
            <div className="rempty">
              <b>{t('No guide yet')}</b>
              <p>{t('An agent checks the PR out, reads the diff and the code around it, and writes the steps, spot-checks and a test plan. It changes nothing.')}</p>
              <div className="rrow"><ModelButton model={model} setModel={setModel} /><button className="ib go" style={{ ['--c' as any]: 'var(--text)' }} disabled={!d.projectId} onClick={writeGuide}><Ic d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />{t('Write the guide')}</button></div>
            </div>
          )
        ) : tab === 'diff' ? (
          <DiffTab files={files} st={st} tick={tick} go={go} jump={jump?.path} />
        ) : (
          <TestTab g={g} st={st} tick={tick} canRun={!!d.projectId && !busy} busy={busy === 'test'} run={test} />
        )}
      </div>
      </Lines.Provider>
    </div>
  )
}

function Overview({ d, files, st, go, project, busy, checkout, cleanup }: { d: PrDetail; files: DiffFile[]; st: ReviewState; go: Go; project?: string; busy: boolean; checkout: () => void; cleanup: () => void }) {
  return (
    <>
      <div className="rovw">
        <article className="rcomment">
          <Avatar login={d.author} size={40} />
          <div className="rcbox">
            <header><b>{d.author}</b> {t('commented')} <span title={new Date(d.createdAt).toLocaleString()}>· {ago(d.createdAt)}</span></header>
            {d.body.trim() ? <Md text={d.body} /> : <p className="sempty">{t('No description.')}</p>}
          </div>
        </article>
        <aside className="rside">
          {d.checks.length > 0 && (
            <div className="rcard">
              <h6>{t('Checks')}</h6>
              {d.checks.map((c, i) => <div key={i} className={`ln ${c.state}`}>{c.state === 'pending' ? <span className="led busy" style={{ ['--sc' as any]: 'var(--warn)' }} /> : <Ic d={c.state === 'pass' ? CHECK : 'M6 6l12 12M18 6L6 18'} />}{c.name}</div>)}
            </div>
          )}
          <div className="rcard">
            <h6>{t('Checkout')}</h6>
            {!d.projectId ? (
              <p>{t('Open {repo} as a project first.', { repo: d.repo })}</p>
            ) : d.checkout ? (
              <>
                <code>{d.checkout}</code>
                <p>{d.checkout === project ? t('Your project folder, at {sha} on {branch}.', { sha: d.checkoutSha?.slice(0, 7) ?? '?', branch: d.head }) : t('A separate folder at {sha}. Your own folder stays as it is.', { sha: d.checkoutSha?.slice(0, 7) ?? '?' })}</p>
                {d.checkoutSha && d.checkoutSha !== d.headSha && <p className="rwarn">{t('The PR is at {sha} now. Update to test what’s there.', { sha: d.headSha.slice(0, 7) })}</p>}
                <div className="racts">
                  <button className="btn" onClick={() => call('prs:reveal', d.repo, d.number)}>{t('Show folder')}</button>
                  <button className="btn" disabled={busy} onClick={checkout}>{t('Update')}</button>
                  {d.checkout !== project && <button className="btn ghost" disabled={busy} onClick={cleanup}>{t('Remove')}</button>}
                </div>
              </>
            ) : (
              <>
                <p>{t('Not checked out yet. Writing the guide or testing checks it out.')}</p>
                <div className="racts"><button className="btn" disabled={busy} onClick={checkout}>{t('Check out')}</button></div>
              </>
            )}
          </div>
        </aside>
      </div>
      <div className="rfg">
        <h4>{t('Files changed')}<small>{files.length}</small></h4>
        <div className="fgrid">{files.map((f) => <FileRow key={f.path} f={f} done={!!st.done[fileKey(f)]} onClick={() => go(f.path)} />)}</div>
      </div>
    </>
  )
}

function FileRow({ f, done, onClick }: { f: DiffFile; done: boolean; onClick: () => void }) {
  const [name, dir] = split(f.path)
  return (
    <button className={`frw${done ? ' rv' : ''}`} title={f.path} onClick={onClick}>
      <FileIcon name={name} /><b>{name}</b><span className="dir">{dir}</span><Nums a={f.additions} d={f.deletions} /><span className="ok">{done && <Ic d={CHECK} />}</span>
    </button>
  )
}

function Guide({ g, st, files, tick, note, go, jump }: { g: ReviewGuide; st: ReviewState; files: DiffFile[]; tick: Tick; note: (title: string, text: string) => void; go: Go; jump?: string }) {
  const toStep = (i: number) => document.getElementById(`rs-${i}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  return (
    <>
      <section className="rov">
        <div>
          <h2>{t('Overview')}</h2>
          <p>{inline(g.overview)}</p>
          <ol className="rtoc">
            {g.steps.map((s, i) => <li key={i} className={st.done[`s${i}`] ? 'done' : ''}><button onClick={() => toStep(i)}>{s.title}</button>{st.done[`s${i}`] && <Ic d={CHECK} />}</li>)}
          </ol>
        </div>
        {g.flow ? <Flow f={g.flow} toStep={toStep} /> : <div />}
      </section>
      {g.steps.map((s, i) => {
        const done = !!st.done[`s${i}`]
        const its = s.files.flatMap((p) => findFile(files, p) ?? [])
        const finish = () => (tick(`s${i}`, !done), !done && its.forEach((f) => tick(fileKey(f), true))) // undoing leaves the files as they are
        return (
          <section key={i} id={`rs-${i}`} className={`rstep${done ? ' done' : ''}`}>
            <div className="rtext">
              <h3>{s.title}</h3>
              <div className="rsn"><span>{pad(i + 1)} / {pad(g.steps.length)}</span>{done && <span className="dchip"><Ic d={CHECK} />{t('Done::step')}</span>}</div>
              {s.text.map((p, j) => <p key={j}>{inline(p)}</p>)}
              {its.length > 0 && (
                <>
                  <h6>{t('Files')}</h6>
                  <div className="rfiles">{its.map((f) => <FileRow key={f.path} f={f} done={!!st.done[fileKey(f)]} onClick={() => go(f.path, undefined, `rs-${i}`)} />)}</div>
                </>
              )}
              {s.checks.length > 0 && (
                <>
                  <h6>{t('In the diff')} <small>{t('{n} spot-checks', { n: s.checks.length })}</small></h6>
                  <div className="jl">
                    {s.checks.map((c, j) => (
                      <button key={j} title={`${plain(c.claim)}\n${c.file}${c.line ? `:${c.line}` : ''}`} onClick={() => go(c.file, c.line, `rs-${i}`)}>
                        <Ic d={LOOK} /><span>{c.title ?? plain(c.claim)}</span><small>{c.line}</small>
                      </button>
                    ))}
                  </div>
                </>
              )}
              <textarea className="rnote" placeholder={t('Notes for this step. They go into your review.')} defaultValue={st.notes[s.title] ?? ''} onBlur={(e) => note(s.title, e.target.value)} />
              <div className="dfoot">
                <button className={`dbtn${done ? ' on' : ''}`} title={done ? t('Click again to undo') : undefined} onClick={finish}><Ic d={CHECK} />{done ? t('Step done') : t('Done::step')}</button>
                {!done && its.length > 0 && <small>{t('Marks its files reviewed too')}</small>}
              </div>
            </div>
            <div>
              {s.preview && (
                <figure className="rprev">
                  <figcaption><Ic d={SCREEN} /><b>{t('Preview')}</b><small>{t("The agent's mock-up from the code, not the running app")}</small></figcaption>
                  {/* no scripts, no same origin: the PR's HTML can't reach the app */}
                  <iframe sandbox="" srcDoc={s.preview} title={t('Preview')} />
                </figure>
              )}
              {its.map((f) => <FileDiff key={f.path} f={f} done={!!st.done[fileKey(f)]} onTick={(on) => tick(fileKey(f), on)} focus={jump === f.path} only={s.checks} />)}
            </div>
          </section>
        )
      })}
    </>
  )
}

/** The call chain before and after, as chips: + added, ~ changed, with the step that covers each. */
function Flow({ f, toStep }: { f: NonNullable<ReviewGuide['flow']>; toStep: (i: number) => void }) {
  const arrow = <svg className="fa" viewBox="0 0 26 10" aria-hidden><path d="M1 5h22M19 1.5l4 3.5-4 3.5" /></svg>
  const added = f.after.filter((x) => x.mark === 'added').length
  const changed = f.after.filter((x) => x.mark === 'changed').length
  return (
    <div className="rflow">
      <header><b>{t('Before / after')}</b><span className="grow" />{added > 0 && <span className="pl">+{added}</span>}{changed > 0 && <span className="wn">~{changed}</span>}</header>
      {f.title && <small>{f.title}</small>}
      {f.before.length > 0 && (
        <div className="frow"><span className="fl">{t('Before')}</span>{f.before.map((x, i) => <Fragment key={i}>{i > 0 && arrow}<span className="fchip">{x}</span></Fragment>)}</div>
      )}
      <div className="frow">
        <span className="fl">{t('After')}</span>
        {f.after.map((x, i) => (
          <Fragment key={i}>
            {i > 0 && arrow}
            <span className={`fchip${x.mark === 'added' ? ' add' : x.mark === 'changed' ? ' chg' : ''}`}>
              {x.mark && <i>{x.mark === 'added' ? '+' : '~'}</i>}{x.name}
              {x.step && <button title={t('Go to step {n}', { n: x.step })} onClick={() => toStep(x.step! - 1)}>{pad(x.step)}</button>}
            </span>
          </Fragment>
        ))}
      </div>
    </div>
  )
}

/** The editor's colours for a file's hunks, once it's open; null until then (plain text shows). */
function useColors(f: DiffFile, on: boolean): (string[] | null)[] | null {
  const [made, setMade] = useState<{ f: DiffFile; html: (string[] | null)[] } | null>(null) // with the diff they were made from
  useEffect(() => {
    if (!on || f.binary || made?.f === f) return
    let live = true
    import('../code/vscode').then(async (v) => {
      await v.initVscode()
      const lang = v.fenceLanguage(f.path.slice(f.path.lastIndexOf('.') + 1).toLowerCase()) || 'plaintext'
      const out = await Promise.all(f.hunks.map(async (h) => {
        const raw = await v.monaco.editor.colorize(h.lines.map((l) => l.text).join('\n'), lang, {})
        const rows = raw.replace(/^<div[^>]*>/, '').replace(/<\/div>\s*$/, '').split(/<br\s*\/?>/)
        if (rows.length === h.lines.length + 1 && !rows.at(-1)) rows.pop()
        return rows.length === h.lines.length ? rows.map((r) => DOMPurify.sanitize(r)) : null // ponytail: a hunk the colorizer splits differently stays plain
      }))
      if (live) setMade({ f, html: out })
    }).catch(() => {})
    return () => void (live = false)
  }, [f, on])
  return made?.f === f ? made.html : null // a reloaded diff shows plain until its own colours are ready
}

const STATUS = () => ({ added: t('added'), deleted: t('deleted'), renamed: t('renamed'), modified: '' })
/** A file's hunks, unified, with both sides' line numbers; long ones start folded. ponytail: no virtualization */
/** `only`: the spot-checks to show (a guide step's), else all the guide's in this file. */
function FileDiff({ f: raw, done, onTick, focus, only }: { f: DiffFile; done: boolean; onTick: (on: boolean) => void; focus?: boolean; only?: Check[] }) {
  const size = raw.hunks.reduce((n, h) => n + h.lines.length, 0)
  const [open, setOpen] = useState(size <= 400)
  useEffect(() => void (focus && setOpen(true)), [focus])
  const cm = useContext(Lines)
  // the guide's spot-checks in this file, under their lines: the new side, or the old one of a deleted file
  const at = (l: DiffLine) => (raw.status === 'deleted' ? l.old : l.k === '-' ? undefined : l.new)
  const checks = (only ?? cm?.checks ?? []).filter((c) => findFile([raw], c.file))
  const shown = (x: DiffFile) => new Set(x.hunks.flatMap((h) => h.lines.map(at)))
  const inRaw = shown(raw)
  const missing = raw.status !== 'deleted' && !raw.binary && checks.some((c) => c.line && !inRaw.has(c.line)) // on lines the diff doesn't show
  const [text, setText] = useState<{ of: DiffFile; text: string } | null>(null)
  useEffect(() => {
    if (!missing || !open || !cm || text?.of === raw) return
    let live = true
    cm.fileAt(raw.path).then((x) => live && setText({ of: raw, text: x }), () => live && setText({ of: raw, text: '' }))
    return () => void (live = false)
  }, [missing, open, raw])
  const f = useMemo(() => (text?.of === raw ? withLines(raw, checks.flatMap((c) => c.line ?? []), text.text) : raw), [text, raw])
  const inF = f === raw ? inRaw : shown(f)
  const loose = checks.filter((c) => !c.line || (!inF.has(c.line) && (!missing || text?.of === raw))) // no line, or one past the file's end
  const html = useColors(f, open)
  const [name, dir] = split(f.path)
  const note = (c: Check, unchanged: boolean, line?: number) => (
    <div className="gnote">
      <header>
        <Ic d={LOOK} />
        <b>{c.title ?? t('Spot-check')}</b>
        <small>{[c.title && t('spot-check'), unchanged && t('unchanged line'), !line && c.line && `${t('line')} ${c.line}`].filter(Boolean).join(' · ')}</small>
        <span className="grow" />
        {cm && line && <button className="btn ghost sm" onClick={() => setForm({ side: 'RIGHT', line })}><Ic d={CHAT} />{t('Comment')}</button>}
      </header>
      <p>{inline(c.claim)}</p>
    </div>
  )
  const [form, setForm] = useState<{ side: Side; line: number; edit?: number } | null>(null)
  const on = (c: LineComment, side: Side, line: number) => c.path === f.path && c.side === side && c.line === line
  /** Under a line: its comments on GitHub, yours waiting for the review, and the box to write one. */
  const thread = (side: Side, line?: number) => {
    if (!cm || !line) return null
    const posted = cm.posted.filter((c) => on(c, side, line))
    const mine = cm.drafts.flatMap((c, i) => (c.sha === cm.sha && on(c, side, line) ? [{ c, i }] : []))
    const here = form && form.side === side && form.line === line ? form : null
    if (!posted.length && !mine.length && !here) return null
    const close = () => setForm(null)
    const edit = here?.edit
    return (
      <tr className="cmt">
        <td colSpan={4}>
          <div className="cthread">
            {posted.map((c) => <Note key={c.id} who={c.author} at={c.at} body={c.body} />)}
            {mine.map(({ c, i }) => (i === edit ? null : <Note key={`d${i}`} body={c.body} onEdit={() => setForm({ side, line, edit: i })} onDelete={() => cm.put((ds) => ds.filter((_, j) => j !== i))} />))}
            {here && (
              <CommentForm start={edit === undefined ? '' : (cm.drafts[edit]?.body ?? '')} label={edit !== undefined ? t('Update comment') : cm.drafts.some((c) => c.sha === cm.sha) ? t('Add review comment') : t('Start a review')}
                onCancel={close}
                onDraft={(body) => (cm.put((ds) => (edit === undefined ? [...ds, { path: f.path, line, side, body, sha: cm.sha }] : ds.map((x, j) => (j === edit ? { ...x, body } : x)))), close())}
                onSend={async (body) => (await cm.send({ path: f.path, line, side, body }), edit !== undefined && cm.put((ds) => ds.filter((_, j) => j !== edit)), close())} />
            )}
          </div>
        </td>
      </tr>
    )
  }
  return (
    <div className={`dcard${open ? ' open' : ''}`} data-path={f.path}>
      <div className="dhead">
        <button className="pa" aria-expanded={open} aria-label={open ? t('Fold') : t('Unfold')} onClick={() => setOpen(!open)}><Ic d={open ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} /></button>
        <FileIcon name={name} /><b>{name}</b><span className="dir" title={f.path}>{dir}</span><span className="grow" />
        {f.status !== 'modified' && <span className="st">{STATUS()[f.status]}</span>}
        <Nums a={f.additions} d={f.deletions} />
        <label><input type="checkbox" checked={done} onChange={(e) => onTick(e.target.checked)} /> {t('Reviewed')}</label>
      </div>
      {open && loose.length > 0 && <div className="gloose">{loose.map((c, i) => <Fragment key={i}>{note(c, false)}</Fragment>)}</div>}
      {open && (f.binary || !f.hunks.length ? (
        <p className="dnote">{f.binary ? t('A binary file.') : f.status === 'renamed' ? t('Renamed from {from}, unchanged.', { from: f.from ?? '' }) : t('Nothing to show.')}</p>
      ) : (
        <div className="dscroll">
          <table className="dt">
            <tbody>
              {f.hunks.map((h, hi) => {
                const prev = f.hunks[hi - 1]
                const gap = h.oldStart - (prev ? prev.oldStart + prev.oldCount : 1)
                return (
                  <Fragment key={hi}>
                    {(gap > 0 || h.header) && <tr className="fold"><td colSpan={4}>{gap > 0 && t('{n} unmodified lines', { n: gap })}{h.header && <code>{h.header}</code>}</td></tr>}
                    {h.lines.map((l, li) => {
                      const [side, line] = l.k === '-' ? (['LEFT', l.old] as const) : (['RIGHT', l.new] as const) // a removed line is on the old side
                      const spots = checks.filter((c) => c.line && c.line === at(l))
                      return (
                        <Fragment key={li}>
                          <tr className={[l.k === '+' ? 'add' : l.k === '-' ? 'del' : '', spots.length ? 'hl' : ''].join(' ').trim() || undefined} data-ln={l.new} data-old={l.old}>
                            <td className="no">{l.old}</td>
                            <td className="no">{l.new}</td>
                            <td className="sg">
                              {l.k === ' ' ? '' : l.k}
                              {cm && line && <button className="addc" title={t('Comment on this line')} aria-label={t('Comment on this line')} onClick={() => setForm({ side, line })}><Ic d="M12 5v14M5 12h14" /></button>}
                            </td>
                            {html?.[hi] ? <td className="cd" dangerouslySetInnerHTML={{ __html: html[hi]![li] }} /> : <td className="cd">{l.text}</td>}
                          </tr>
                          {spots.map((c, ci) => <tr key={`s${ci}`} className="gn"><td colSpan={4}>{note(c, l.k === ' ', raw.status === 'deleted' ? undefined : line)}</td></tr>)}
                          {thread(side, line)}
                        </Fragment>
                      )
                    })}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  )
}

/** A line comment: someone's on GitHub, or yours waiting for the review. */
function Note({ who, at, body, onEdit, onDelete }: { who?: string; at?: number; body: string; onEdit?: () => void; onDelete?: () => void }) {
  return (
    <div className="cnote">
      <header>
        {who && <Avatar login={who} size={20} />}
        <b>{who ?? t('You')}</b>
        {at ? <span title={new Date(at).toLocaleString()}>{ago(at)}</span> : <span className="chip">{t('Pending')}</span>}
        <span className="grow" />
        {onEdit && <button onClick={onEdit}>{t('Edit')}</button>}
        {onDelete && <button onClick={onDelete}>{t('Delete')}</button>}
      </header>
      <Md text={body} />
    </div>
  )
}

/** Writing a line comment: into the review (sent with it), or to GitHub right away. */
function CommentForm({ start, label, onCancel, onDraft, onSend }: { start: string; label: string; onCancel: () => void; onDraft: (body: string) => void; onSend: (body: string) => Promise<unknown> }) {
  const [text, setText] = useState(start)
  const [busy, setBusy] = useState(false)
  const body = text.trim()
  const send = async () => {
    setBusy(true)
    try {
      await onSend(body)
    } catch (e) {
      toast(errText(e))
      setBusy(false)
    }
  }
  return (
    <div className="cform">
      <textarea autoFocus value={text} placeholder={t('Leave a comment. Markdown works.')} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => (e.key === 'Escape' ? onCancel() : e.key === 'Enter' && (e.metaKey || e.ctrlKey) && body && onDraft(body))} />
      <div className="racts">
        <button className="btn ghost" onClick={onCancel}>{t('Cancel')}</button>
        <span className="grow" />
        <button className="btn" disabled={!body || busy} onClick={send}>{busy ? t('Sending…') : t('Add single comment')}</button>
        <button className="btn go" disabled={!body || busy} onClick={() => onDraft(body)}>{label}</button>
      </div>
    </div>
  )
}

function DiffTab({ files, st, tick, go, jump }: { files: DiffFile[]; st: ReviewState; tick: Tick; go: Go; jump?: string }) {
  const [hide, setHide] = useState(false)
  const done = (f: DiffFile) => !!st.done[fileKey(f)]
  return (
    <div className="rdiff">
      <nav>
        <div className="rdtop"><span>{t('{done} of {n} reviewed', { done: files.filter(done).length, n: files.length })}</span><label><input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} /> {t('Hide reviewed')}</label></div>
        {files.map((f) => (
          <div key={f.path} className={`dl${done(f) ? ' rv' : ''}`} aria-selected={jump === f.path}>
            <input type="checkbox" checked={done(f)} aria-label={t('Reviewed')} onChange={(e) => tick(fileKey(f), e.target.checked)} />
            <button title={f.path} onClick={() => go(f.path)}><b>{split(f.path)[0]}</b> <span className="dir">{split(f.path)[1]}</span></button>
            <Nums a={f.additions} d={f.deletions} />
          </div>
        ))}
      </nav>
      <div className="rdcards">
        {files.filter((f) => !hide || !done(f) || f.path === jump).map((f) => <FileDiff key={f.path} f={f} done={done(f)} onTick={(on) => tick(fileKey(f), on)} focus={jump === f.path} />)}
        {hide && files.every(done) && <p className="sempty">{t('Every file is reviewed.')}</p>}
      </div>
    </div>
  )
}

function TestTab({ g, st, tick, canRun, busy, run }: { g?: ReviewGuide; st: ReviewState; tick: Tick; canRun: boolean; busy: boolean; run: () => void }) {
  const id = st.testChatId
  const chat = useApp((s) => (id ? s.chats[id] : undefined))
  useEffect(() => void (id && loadChat(id)), [id])
  const manual = g?.tests.manual ?? []
  return (
    <div className="rtest">
      <div className="rplan">
        <h2>{t('Test plan')}</h2>
        {g ? (
          <>
            {!!g.tests.run?.length && (<><h6>{t('Run it')}</h6><pre className="rcmd">{g.tests.run.join('\n')}</pre></>)}
            {manual.length > 0 && <h6>{t('By hand')} <small>{t('{done} of {n}', { done: manual.filter((_, i) => st.done[`t${i}`]).length, n: manual.length })}</small></h6>}
            {manual.map((m, i) => (
              <label key={i} className="rt"><input type="checkbox" checked={!!st.done[`t${i}`]} onChange={(e) => tick(`t${i}`, e.target.checked)} /><span>{inline(m)}</span></label>
            ))}
          </>
        ) : (
          <p>{t('The guide comes with a test plan. An agent can test the PR without one.')}</p>
        )}
        <h6>{t('With an agent')}</h6>
        <p>{t('It builds and runs the PR in its checkout, uses it the way a user would, and reports what passed and what failed. It doesn’t change the PR’s code or push.')}</p>
        <div className="rrow">
          <button className="ib go" style={{ ['--c' as any]: 'var(--claude)' }} disabled={!canRun || !!chat?.busy} title={chat?.busy ? t('The test chat is still working.') : undefined} onClick={run}><Ic d="M7 5l12 7-12 7z" />{busy ? t('Checking out…') : id ? t('Test again') : t('Test with an agent')}</button>
        </div>
      </div>
      {id && chat ? (
        <section className="pane focus wrun">
          <header className="ph"><b>{chat.meta.title}</b><span className="pmeta">{modelLabel(chat.meta.model)}</span></header>
          <ChatPane pid={chat.meta.projectId} chatId={id} focused />
        </section>
      ) : (
        <div className="rempty"><p>{t('The test chat shows here.')}</p></div>
      )}
    </div>
  )
}

/** `sha`: the commit the diff on screen is, which the review is pinned to. */
function SubmitPop({ repo, number, sha, body: start, comments, summary, onSent }: { repo: string; number: number; sha: string; body: string; comments: number; summary: string[]; onSent: () => void }) {
  const [event, setEvent] = useState<ReviewEvent>('comment')
  const [body, setBody] = useState(start)
  const [busy, setBusy] = useState(false)
  const LABELS: Record<ReviewEvent, string> = { approve: t('Approve'), 'request-changes': t('Request changes'), comment: t('Comment') }
  const send = async () => {
    setBusy(true)
    try {
      await call('prs:review', repo, number, event, body, sha)
      closePop()
      toast(t('Review sent to GitHub'))
      onSent()
      void refreshPrs()
    } catch (e) {
      toast(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="rsub">
      <b>{t('Your review of #{n}', { n: number })}</b>
      <small>{t('Sent to GitHub as you, with gh.')}</small>
      <div className="seg" role="radiogroup">
        {(Object.keys(LABELS) as ReviewEvent[]).map((e) => <button key={e} role="radio" aria-checked={event === e} onClick={() => setEvent(e)}>{LABELS[e]}</button>)}
      </div>
      <textarea value={body} placeholder={event === 'approve' ? t('Optional') : t('What to change, or your comment')} onChange={(e) => setBody(e.target.value)} />
      {summary.length > 0 && <div className="sum">{summary.join(' · ')}</div>}
      <div className="racts">
        <button className="btn ghost" onClick={closePop}>{t('Cancel')}</button>
        <button className="btn go" disabled={busy || (event !== 'approve' && !body.trim() && !comments)} onClick={send}>{t('Send review')}</button>
      </div>
    </div>
  )
}
