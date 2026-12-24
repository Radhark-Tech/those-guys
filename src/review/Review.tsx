import { hot, hint } from '../shortcuts'
import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import DOMPurify from 'dompurify'
import { sanitize } from '../html'
import { marked } from 'marked'
import { useApp, get, set, acct, acctLogo, modelLabel, defaultModel, effortLabel, toast, ago, SideCtx, useVisible, type Side as WinSide } from '../state/store'
import { refreshPrs, openPr, loadChat, addProject, prFilter, setPrFilter, followUpPr, splitSide, closeSide, type PrFilter } from '../state/actions'
import { popAt, closePop, menuAt, confirmDlg } from '../ui'
import { call, errText, isLinux, isWin, kbd } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane, FindBar } from '../panes/ChatPane'
import { Loader } from '../panes/AgentMark'
import { FileIcon } from '../look'
import { stored, keep } from '../meetings/Meetings'
import { parseDiff, findFile, fileKey, reviewBody, withLines, excerpt, zoomAt, type DiffFile, type DiffLine, type Quote, type View } from './diff'
import { Ask } from './Ask'
import { ContextFrom, ContextPick, FromList, ITEM, ScoreRow, shareScorecard, useSourcesTip } from './Scorecard'
import { itemKey, type CardItem, type ItemKind } from '../../shared/scorecard'
import { prPid, searchWords, suggestionKey, type ContextSource, type Suggestion, type LineComment, type ModelChoice, type Pr, type PrDetail, type Provider, type ReviewEvent, type ReviewGuide, type GuideInstruction, type ReviewLesson, type ReviewMemory, type ReviewState, type TestMode } from '../../shared/types'
import { t, dateLocale, getLang, LANGS, type Lang } from '../../shared/i18n'

type Tab = 'overview' | 'guide' | 'diff' | 'test'
type Tick = (key: string, on: boolean) => void
type Go = (path: string, line?: number, within?: string) => void // within: the id of the part of the tab to look in first, 'diff' for the Diff tab, or 'code' for Code when it's beside
type Drafts = NonNullable<ReviewState['drafts']>
/** The scorecard's items a dismissal with a reason teaches the repo's memory: intent and slop, not security. */
const LEARNS = new Set<ItemKind>(['missing', 'partial', 'unsure', 'done', 'extra', 'debug', 'todo', 'weakened', 'slop'])
type Side = LineComment['side']
type Check = ReviewGuide['steps'][number]['checks'][number]
/** An issue the guide raised, known like a suggestion: one dismissed is gone from the guide and the agent's reviews. */
const issueKey = (c: Check) => suggestionKey({ path: c.file, title: c.title ?? '' })
/** The guide without the issues you dismissed. */
const shownGuide = (st: ReviewState) => {
  const out = new Set(st.dropped)
  return st.guide && { ...st.guide, steps: st.guide.steps.map((s) => ({ ...s, checks: s.checks.filter((c) => c.priority === undefined || !out.has(issueKey(c))) })) }
}
type Sug = Suggestion & { key: string } // path: as the diff names it; key: as the saved review does
/**
 * What goes on a diff's lines: comments on GitHub, yours waiting for the review (on the diff at `sha`) and how to add
 * one, and the guide's spot-checks, with the file at `sha` for those on lines the diff doesn't show, and asking about them.
 */
const Lines = createContext<{
  posted: PrDetail['comments']; drafts: Drafts; sha: string; put: (f: (d: Drafts) => Drafts) => void; send: (c: LineComment, sha?: string) => Promise<void>
  checks: Check[]; fileAt: (path: string) => Promise<string>; ask: (q: Quote) => void; drop: (c: Check, why: string) => void
  beside?: (path: string, line?: number) => void; inCode: boolean // Code beside, at a line; Code shows this PR already
  sg: Suggested
  sources: ContextSource[] // what the guide read besides the diff: its checks cite them
} | null>(null)
/**
 * The agent's review on the diff: its comments not accepted or dismissed yet, the one picked (n, N, a, e, d act on it) and
 * the one being edited or dismissed (asking why). outdated: written for an older commit, so none can be accepted until a re-review.
 * One accepted, sent or dismissed on its own goes into the repo's review memory; the all buttons teach nothing.
 */
type Suggested = {
  list: Sug[]; outdated: boolean; running: boolean; logo?: ReactNode; focus?: string; editing?: string; why?: string; sources: ContextSource[]
  pick: (key?: string) => void; edit: (key?: string) => void; ask: (key?: string) => void; rerun: () => void
  accept: (list: Sug[], body?: string) => void; sent: (s: Sug, body: string) => void; dismiss: (list: Sug[], why?: string) => void
}
/** A suggestion as your comment: its priority and title in bold, then what it says. */
const asComment = (s: Suggestion, file = false) => `${file ? `${t('Line {n}', { n: s.line })}: ` : ''}**${s.priority === undefined ? '' : `P${s.priority} · `}${s.title}**\n\n${s.body}`
/** A suggestion you kept, for the review memory: as you rewrote it, if you did. */
const SPARK = 'M12 3l1.9 5.6 5.6 1.4-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z'
const LOOK = 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5'
const CHAT = 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z'
const SCREEN = 'M3 4h18v12H3zM8 20h8M12 16v4'
/** The colours a themed sketch is drawn with, dark or light. */
const PALETTE = {
  dark: '--bg:#0b0c0f;--pane:#15171c;--raised:#1d2027;--text:#e8e9ee;--muted:#9a9fab;--line:#2a2e37;--accent:#8b97ff;--ok:#4cc38a;--warn:#e3a33b;--err:#ef6461',
  light: '--bg:#f6f7f9;--pane:#ffffff;--raised:#f0f1f4;--text:#17181c;--muted:#5d6270;--line:#e3e5ea;--accent:#4f5bd5;--ok:#1f9d63;--warn:#b7791f;--err:#d64545',
}
const EXPAND = 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7'
const CLOSE = 'M6 6l12 12M18 6L6 18'
const MODEL_KEY = 'tg.prModel'
const FOLD_KEY = 'tg.prFolded'
const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const SPLIT = 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 4v16'
const Ic = ({ d }: { d: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const pad = (n: number) => String(n).padStart(2, '0')
/** A spot-check's section, line..end (capped: an agent's end can run far). */
const last = (c: Check) => Math.min(Math.max(c.end ?? 0, c.line ?? 0), (c.line ?? 0) + 40)
const span = (c: Check) => (c.line ? Array.from({ length: last(c) - c.line + 1 }, (_, i) => c.line! + i) : [])
/** The guide's text: `code`, and [links](https://…) the agent built to things outside the diff (they open in the browser). */
const TOKEN = /(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|`[^`]+`)/
const inline = (s: string): ReactNode[] => s.split(TOKEN).map((x, i) => {
  if (!(i % 2)) return x
  if (x[0] === '`') return <code key={i}>{x.slice(1, -1)}</code>
  const [, label, url] = x.match(/^\[(.+)\]\((.+)\)$/)!
  return <a key={i} href={url} target="_blank" rel="noreferrer" title={url}>{inline(label)}</a>
})
/** The guide's prose for people: links kept, code shown as words, never as code. */
const prose = (s: string) => inline(s.replace(/`/g, ''))
const plain = (s: string) => s.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, '$1').replace(/`/g, '')
const split = (path: string) => [path.slice(path.lastIndexOf('/') + 1), path.slice(0, path.lastIndexOf('/') + 1)] as const
const Nums = ({ a, d }: { a: number; d: number }) => <span className="rnums">{a > 0 && <span className="pl">+{a}</span>}{d > 0 && <span className="mi">−{d}</span>}</span>
const stepsDone = (g: ReviewGuide | undefined, s: ReviewState) => g?.steps.filter((_, i) => s.done[`s${i}`]).length ?? 0
const openChecks = (g: ReviewGuide | undefined, s: ReviewState) => g?.steps.reduce((n, st, i) => n + (s.done[`s${i}`] ? 0 : st.checks.length), 0) ?? 0
/** Links in the PR's description open in the browser. */
const external = (e: MouseEvent) => {
  const a = (e.target as Element).closest('a')
  if (!a) return
  e.preventDefault() // a relative or other link would navigate the app window itself
  if (/^https?:\/\//.test(a.getAttribute('href') ?? '')) window.open(a.href)
}
/** Markdown as GitHub writes it (the PR's description, a comment), sanitized. */
function Md({ text }: { text: string }) {
  const html = useMemo(() => sanitize(marked.parse(text, { gfm: true, async: false }) as string), [text])
  return <div className="mdbody" onClick={external} dangerouslySetInnerHTML={{ __html: html }} />
}
const NO_AGY: Provider[] = ['antigravity']
/** The agent the guide and reviews run with: the one last picked in Review, else the default. */
const savedModel = () => {
  const k = stored<ModelChoice>(MODEL_KEY)
  const a = k && acct(k.accountId)
  return k && a && a.account.provider !== 'antigravity' ? k : defaultModel(NO_AGY)
}
const PEN = 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'
const prKey = (p: { repo: string; number: number }) => `${p.repo}#${p.number}`

/* ---------- what's new since you last looked: PRs not seen before, and ones that moved on since your guide ---------- */
const SEEN_KEY = 'tg.prSeen'
const VIEW_KEY = 'tg.prView'
const REST_KEY = 'tg.prRest'
const HERE_KEY = 'tg.prHere' // only the PRs of the side's project
/** When the list was last marked seen, and each PR's last update as it was then (or when you opened it). */
type Seen = { at: number; prs: Record<string, number> }
type Fresh = 'ask' | 'new' | 'changed'
const freshOf = (p: Pr, s: Seen | null): Fresh | undefined => {
  if (!s || p.draft) return
  const was = s.prs[prKey(p)]
  if (was === undefined) return p.updatedAt > s.at ? (p.reviewer ? 'ask' : 'new') : undefined // one only another filter showed, quiet since: not news
  if (p.guide && p.updatedAt > was) return 'changed'
}
const FRESH = (): Record<Fresh, [label: string, color: string]> => ({ ask: [t('Asks your review'), '--warn'], new: [t('New'), '--ok'], changed: [t('Changed since your guide'), '--icon'] })
const snap = (list: Pr[]) => Object.fromEntries(list.map((p) => [prKey(p), p.updatedAt]))

/** A guide or the agent's review of `p`, from the list: the PR page's popover (custom instructions, memory, agent), then it runs in the background. */
function RunPop({ p, kind }: { p: Pr; kind: 'guide' | 'review' }) {
  const [model, setModel] = useState<ModelChoice | null>(savedModel)
  const go = (note: string) => {
    closePop()
    if (!model) return toast(t('Pick an agent first.'))
    if (kind === 'guide') call('prs:guide', p.repo, p.number, model, note).then(() => toast(t('The guide for #{n} is written.', { n: p.number })), (e) => toast(errText(e)))
    else call('prs:suggest', p.repo, p.number, model, note).then((n) => toast(n ? t('#{pr}: {n} suggestions on the diff.', { pr: p.number, n }) : t('The agent found nothing to comment on.')), (e) => toast(errText(e)))
  }
  return (
    <div className="rsub rwp">
      <b>{kind === 'guide' ? t('Write the guide') : t('Review with the agent')} <small>#{p.number}</small></b>
      <small>{kind === 'guide' ? t('An agent checks the PR out, reads the diff and the code around it, and writes the steps, spot-checks and a test plan. It changes nothing.') : t('It reads the PR in its checkout and comments on the diff. Its comments are suggestions: nothing goes to GitHub until you accept them and submit your review.')}</small>
      <Instructions repo={p.repo} n={p.number} memory={kind === 'review'} label={kind === 'guide' ? t('Write the guide') : t('Review')} icon={kind === 'guide' ? PEN : SPARK} run={go}>
        <ModelButton model={model} setModel={setModel} />
      </Instructions>
    </div>
  )
}

/** Runs from the list go one after another: two checkouts of one repo at once would trip over each other. */
let queue: Promise<unknown> = Promise.resolve()
/** Guides or reviews of several PRs at once: the agent and a note for all of them; each repo's saved instructions go along as always. */
function BatchPop({ list, kind, done }: { list: Pr[]; kind: 'guide' | 'review'; done: () => void }) {
  const [model, setModel] = useState<ModelChoice | null>(savedModel)
  const [note, setNote] = useState('')
  const can = list.filter((p) => p.projectId && !(kind === 'guide' ? p.writing : p.reviewing))
  const go = () => {
    closePop()
    if (!model) return toast(t('Pick an agent first.'))
    done()
    toast(kind === 'guide' ? t('Writing {n} guides, one after another.', { n: can.length }) : t('Reviewing {n} PRs, one after another.', { n: can.length }))
    for (const p of can) queue = queue.then(async () => { try { await (kind === 'guide' ? call('prs:guide', p.repo, p.number, model, note.trim()) : call('prs:suggest', p.repo, p.number, model, note.trim())) } catch (e) { toast(`#${p.number}: ${errText(e)}`) } })
  }
  return (
    <div className="rsub rwp">
      <b>{kind === 'guide' ? t('Write the guide') : t('Review with the agent')} <small>{t('{n} PRs', { n: can.length })}</small></b>
      <small>{list.length > can.length ? t('{n} of them can’t: their repo isn’t open here, or an agent is already on it.', { n: list.length - can.length }) : t('Each repo’s saved instructions go along, as when you start one from its page.')}</small>
      <div className="rins">
        <div className="rinsbox"><textarea value={note} rows={3} placeholder={t('Custom instructions (optional), like: focus on the migration, skip the generated client')} onChange={(e) => setNote(e.target.value)} /></div>
        <div className="rrow"><ModelButton model={model} setModel={setModel} /><button className="ib go" style={{ ['--c' as any]: 'var(--text)' }} disabled={!can.length} onClick={go}><Ic d={kind === 'guide' ? PEN : SPARK} />{kind === 'guide' ? t('Write the guide') : t('Review')}</button></div>
      </div>
    </div>
  )
}

const Avatar = ({ login, size }: { login: string; size: number }) => (
  <img className="av" src={`https://github.com/${encodeURIComponent(login)}.png?size=${size * 2}`} width={size} height={size} alt="" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
)

/** The PRs asked of you (or all in the repos open here) on the left, filtered and grouped by repo; the open one on the right. */
export function ReviewView() {
  const side = useContext(SideCtx)
  const pid = useApp((s) => s.sides[side]?.pid)
  const [here, setHere] = useState(() => stored<boolean>(HERE_KEY) ?? false)
  const all = useApp((s) => s.prs)
  const prs = useMemo(() => (here && pid ? all?.filter((p) => p.projectId === pid) : all), [all, here, pid])
  const sel = useApp((s) => s.prSel)
  const projects = useApp((s) => s.projects)
  const [gh, setGh] = useState<'missing' | 'login' | 'ready' | null>(null)
  const [f, setF] = useState(prFilter)
  const [q, setQ] = useState(f.q) // the search as it's typed; it asks GitHub on Enter or on leaving the box
  const filter = (patch: Partial<PrFilter>) => {
    const now = prFilter() // the saved one: the filter menu calls this long after the render it came from
    const next = { ...now, ...patch }
    if (next.scope === now.scope && next.q === now.q) return
    setF(next)
    setPrFilter(next)
  }
  const pickFilters = (e: MouseEvent<HTMLButtonElement>) => {
    const authors = new Set((prs ?? []).map((p) => p.author))
    for (const w of searchWords(q)) if (w.startsWith('-author:') && w !== '-author:@me') authors.add(w.slice(8))
    popAt(e.currentTarget, <FilterMenu q={q.trim()} authors={[...authors].sort((a, b) => a.localeCompare(b))} set={(x) => (setQ(x), filter({ q: x }))} />)
  }
  const [loading, setLoading] = useState(false)
  const last = useRef(0)
  // on open and back in the window from the backend's 5-minute cache (at most once a minute); from GitHub every 5 minutes and with the button
  const load = async (force = false) => {
    if (!force && Date.now() - last.current < 60_000) return
    last.current = Date.now()
    if (!force && get().prs) return (setGh('ready'), void refreshPrs()) // a list shown: gh was ready, and the cache answers without the network
    const st = await call('gh:status').catch(() => 'missing' as const)
    setGh(st)
    if (st !== 'ready') return
    setLoading(true)
    await refreshPrs(force)
    setLoading(false)
  }
  const visible = useVisible() // kept behind another view: no refresh until it's back
  useEffect(() => {
    if (!visible) return
    void load()
    const every = setInterval(() => void load(true), 5 * 60_000)
    const focus = () => void load()
    addEventListener('focus', focus)
    return () => (clearInterval(every), removeEventListener('focus', focus))
  }, [visible])
  const groups = useMemo(() => {
    const m = new Map<string, Pr[]>()
    for (const p of prs ?? []) m.set(p.repo, [...(m.get(p.repo) ?? []), p])
    return [...m]
  }, [prs])
  const [folded, setFolded] = useState<Record<string, boolean>>(() => stored(FOLD_KEY) ?? {})
  const fold = (next: Record<string, boolean>) => (setFolded(next), keep(FOLD_KEY, next))
  // ⌥⌘[ folds every repo, ⌥⌘] opens them all, like VS Code's folding (e.code: ⌥ changes e.key)
  useEffect(() => {
    if (!visible) return
    const key = (e: KeyboardEvent) => {
      const all = hot(e, 'fold')
      if (!all && !hot(e, 'expand')) return
      e.preventDefault()
      fold(all ? Object.fromEntries(groups.map(([r]) => [r, true])) : {})
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [groups, visible])
  const tint = (pid?: string) => {
    const c = projects.find((p) => p.id === pid)?.color
    return { ['--cc' as any]: c ? `var(${c})` : 'var(--faint)' }
  }
  const isSel = (p: Pr) => sel?.repo === p.repo && sel.number === p.number
  const [seen, setSeen] = useState<Seen | null>(() => stored(SEEN_KEY))
  const putSeen = (x: Seen) => (setSeen(x), keep(SEEN_KEY, x))
  useEffect(() => void (prs && !seen && putSeen({ at: Date.now(), prs: snap(prs) })), [prs]) // the first time: nothing's news yet
  const seeAll = () => prs && putSeen({ at: Date.now(), prs: { ...seen?.prs, ...snap(prs) } })
  const seeOne = (p: Pr) => seen && putSeen({ ...seen, prs: { ...seen.prs, [prKey(p)]: p.updatedAt } })
  const fresh = (p: Pr) => freshOf(p, seen)
  // the open one again goes back to the table; opening one is seeing it
  const pick = (p: Pr) => (isSel(p) ? set({ prSel: null }) : (fresh(p) && seeOne(p), openPr(p.repo, p.number)))
  const [view, setView] = useState<'list' | 'table'>(() => stored(VIEW_KEY) ?? 'list')
  const [rest, setRest] = useState(() => stored<boolean>(REST_KEY) ?? false)
  const runFrom = (el: Element, p: Pr, kind: 'guide' | 'review') => popAt(el, <RunPop p={p} kind={kind} />)
  const [picked, setPicked] = useState<string[]>([])
  const chosen = (prs ?? []).filter((p) => picked.includes(prKey(p)))
  const toggle = (p: Pr) => setPicked((x) => (x.includes(prKey(p)) ? x.filter((k) => k !== prKey(p)) : [...x, prKey(p)]))
  const box = (p: Pr) => (
    <span className="rcb" role="checkbox" aria-checked={picked.includes(prKey(p))} aria-label={t('Select')} tabIndex={-1}
      onClick={(e) => (e.stopPropagation(), toggle(p))}><Ic d={CHECK} /></span>
  )
  const batch = (el: Element, kind: 'guide' | 'review') => popAt(el, <BatchPop list={chosen} kind={kind} done={() => setPicked([])} />)
  const why = (p: Pr) => (p.projectId ? undefined : t('Open its folder to check its PRs out'))
  const acts = (p: Pr) => (
    <span className="racts2" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button className="ib" disabled={!p.projectId || p.writing} title={why(p) ?? t('Write the guide')} onClick={(e) => runFrom(e.currentTarget, p, 'guide')}><Ic d={PEN} />{t('Guide')}</button>
      <button className="ib go" style={{ ['--c' as any]: 'var(--text)' }} disabled={!p.projectId || p.reviewing} title={why(p) ?? t('Review with the agent')} onClick={(e) => runFrom(e.currentTarget, p, 'review')}><Ic d={SPARK} />{t('Review')}</button>
    </span>
  )
  const rowMenu = (e: MouseEvent<HTMLElement>, p: Pr) => {
    e.preventDefault()
    const el = e.currentTarget
    menuAt(el, [
      { label: `${t('Write the guide')}…`, disabled: !p.projectId || p.writing, onClick: () => runFrom(el, p, 'guide') },
      { label: `${t('Review with the agent')}…`, disabled: !p.projectId || p.reviewing, onClick: () => runFrom(el, p, 'review') },
      { sep: true },
      { label: t('Mark as seen'), disabled: !fresh(p), onClick: () => seeOne(p) },
      { label: t('Open on GitHub'), onClick: () => window.open(p.url) },
      { label: t('Copy link'), onClick: () => void navigator.clipboard.writeText(p.url) },
    ])
  }
  const freshChip = (p: Pr) => {
    const f = fresh(p)
    return f && <span className="chip" style={{ ['--cc' as any]: `var(${FRESH()[f][1]})` }}>{FRESH()[f][0]}</span>
  }
  const rowProps = (p: Pr) => ({ role: 'row', tabIndex: 0, onClick: () => pick(p), onContextMenu: (e: MouseEvent<HTMLElement>) => rowMenu(e, p), onKeyDown: (e: ReactKeyboardEvent) => e.key === 'Enter' && pick(p) })
  const led = (p: Pr) => <span className={`led ${p.writing ? 'busy' : p.guide ? 'on' : 'off'}`} style={{ ['--sc' as any]: `var(${p.writing ? '--claude' : '--ok'})` }} />
  const lead = (p: Pr) => <span className="rlead">{led(p)}{box(p)}</span>
  const chip = (p: Pr) => (p.waiting ? <span className="chip" style={{ ['--cc' as any]: 'var(--warm)' }} title={t('Comments in its review not sent to GitHub yet: Submit review sends them')}>{t('{n} to send', { n: p.waiting })}</span> : p.draft ? <span className="chip" style={{ ['--cc' as any]: 'var(--faint)' }}>{t('draft')}</span> : p.assignee && !p.reviewer && <span className="chip" style={{ ['--cc' as any]: 'var(--tunnel)' }}>{t('assigned')}</span>)
  const row = (p: Pr) => (
    <button key={p.number} className={`sess pr${p.draft ? ' draft' : ''}`} aria-current={isSel(p)} onClick={() => pick(p)} title={isSel(p) ? t('Back to all PRs') : undefined}>
      {led(p)}
      <span className="nm">
        {p.title}
        <em>#{p.number} · {p.author} · {ago(p.updatedAt)}{p.writing ? ` · ${t('writing the guide…')}` : p.guide ? ` · ${t('{done} of {n} steps', { done: p.guide.done, n: p.guide.steps })}` : ''}</em>
      </span>
      {chip(p)}
    </button>
  )
  const live = (prs ?? []).filter((p) => !p.draft)
  const refresh = <button className="pa" title={t('Refresh')} aria-label={t('Refresh')} disabled={loading} onClick={() => void load(true)}><Ic d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" /></button>
  const scope = (
    <div className="seg" role="radiogroup" aria-label={t('Which PRs')}>
      <button role="radio" aria-checked={f.scope === 'mine'} title={t('Asked to review or assigned to you')} onClick={() => filter({ scope: 'mine' })}>{t('For me')}</button>
      <button role="radio" aria-checked={f.scope === 'repos'} title={t('Every open PR in the repos open here, yours too')} onClick={() => filter({ scope: 'repos' })}>{t('Opened here')}</button>
    </div>
  )
  const search = (
    <div className="rsearch">
      <input className="sfind" type="search" value={q} placeholder={t('GitHub filter: -author:dependabot[bot]')} aria-label={t('GitHub filter')} title={t('GitHub’s search syntax, like -author:dependabot[bot] label:bug draft:false. Enter applies it.')}
        onChange={(e) => (setQ(e.target.value), !e.target.value && filter({ q: '' }))} onKeyDown={(e) => e.key === 'Enter' && filter({ q: q.trim() })} onBlur={() => filter({ q: q.trim() })} />
      {pid && <button className="rfbtn" aria-pressed={here} title={t('Only this project’s PRs')} aria-label={t('Only this project’s PRs')} onClick={() => (setHere(!here), keep(HERE_KEY, !here))}><Ic d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></button>}
      <button className="rfbtn" aria-pressed={!!f.q} title={t('Filters')} aria-label={t('Filters')} onClick={pickFilters}><Ic d="M3 4h18l-7 8.5V19l-4 2v-8.5z" /></button>
    </div>
  )
  // GitHub not ready, nothing found, still asking: the same in the list and the table
  const status = (
    <>
      {(gh === 'missing' || gh === 'login') && (
        <div className="sempty rgh">
          {gh === 'missing' ? t('Reviewing needs the GitHub CLI. Install it, then log in:') : t('Log in to the GitHub CLI:')}
          {gh === 'missing' && <code>{isWin ? 'winget install GitHub.cli' : isLinux ? 'sudo apt install gh' : 'brew install gh'}</code>}
          <code>gh auth login</code>
          <button className="btn" onClick={() => void load(true)}>{t('Check again')}</button>
        </div>
      )}
      {gh === 'ready' && prs?.length === 0 && <p className="sempty">{f.q || (here && pid) ? t('No PR matches this filter.') : f.scope === 'repos' ? t('No open PRs in the repos open here.') : t('Nothing waiting for your review.')}</p>}
      {(gh === null || (gh === 'ready' && !prs)) && <Loader label={t('those guys are asking GitHub')} />}
    </>
  )
  // Esc with a PR open goes back to the table, unless something on top of it (a menu, a drawer, a dialog, a field) takes it.
  // On the window: opening a PR drops the focus to the page, outside this view.
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!sel || !visible) return
    const esc = (e: KeyboardEvent) => {
      const el = e.target as Element
      if (e.key !== 'Escape' || e.defaultPrevented || !root.current?.offsetParent) return
      if (el !== document.body && (!root.current.contains(el) || el.closest('input, textarea, select, [contenteditable], .monaco-editor, .xterm'))) return
      if (document.querySelector('.pop, .rbig, .rdrawer, [role="dialog"]')) return
      set({ prSel: null })
    }
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [sel, visible])
  // j/k (or the arrows) walk the table's rows; Enter opens the focused one
  const walk = (e: ReactKeyboardEvent<HTMLElement>) => {
    const step = hot(e, 'nextRow') || e.key === 'ArrowDown' ? 1 : hot(e, 'prevRow') || e.key === 'ArrowUp' ? -1 : 0
    if (!step || (e.target as Element).closest('input')) return
    e.preventDefault()
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('.rtrow, .rli')]
    rows[Math.max(0, Math.min(rows.length - 1, rows.indexOf(document.activeElement as HTMLElement) + step))]?.focus()
  }
  return (
    <div ref={root} className={`view skills wf${sel ? '' : ' rall'}`}>
      {sel && (
        <nav className="slist" aria-label={t('Review')}>
          <div className="shead"><b>{t('Review')}</b>{refresh}</div>
          {gh === 'ready' && <div className="rfilter">{scope}{search}</div>}
          <button className="rallrow" onClick={() => set({ prSel: null })}><Ic d="M3 5h18M3 12h18M3 19h18" />{t('All PRs')}<small>Esc</small></button>
          <div className="sscroll">
            {gh === 'ready' && groups.map(([repo, list]) => (
              <div key={repo} className="sgroup">
                <button className="sh" style={tint(list[0].projectId)} aria-expanded={!folded[repo]} onClick={() => fold({ ...folded, [repo]: !folded[repo] })}
                  title={list[0].projectId ? kbd(t('Fold · ⌥⌘[ folds all, ⌥⌘] opens all')) : t('Open its folder to check its PRs out')}>
                  <Ic d="M6 9l6 6 6-6" />{repo} <small>{list.length}</small>{!list[0].projectId && <em>{t('not open here')}</em>}
                </button>
                {!folded[repo] && list.map(row)}
              </div>
            ))}
            {status}
          </div>
          <div className="sfoot"><span>~/those-guys/reviews</span>{!!live.length && <small>{f.scope === 'repos' ? t('{n} open', { n: live.length }) : t('{n} waiting', { n: live.length })}</small>}</div>
        </nav>
      )}
      {sel ? (
        <Detail key={`${sel.repo}#${sel.number}`} repo={sel.repo} number={sel.number} first={sel.tab} />
      ) : (
        <main className={`rall-main${picked.length ? ' picking' : ''}`} onKeyDown={walk}>
          <div className="rtop">
            <div>
              <h2>{f.scope === 'mine' ? t('{n} PRs waiting on you', { n: live.length }) : t('{n} open PRs', { n: live.length })}</h2>
              <p>{f.scope === 'mine' ? t('Asked to review or assigned to you, on GitHub') : t('Every open PR in the repos open here')}</p>
            </div>
            {gh === 'ready' && (
              <div className="rfilter">{scope}{search}
                <div className="seg rviews" role="radiogroup" aria-label={t('Show as')}>
                  {([['list', t('List'), 'M4 5h16v5H4zM4 14h16v5H4z'], ['table', t('Table'), 'M3 6h18M3 12h18M3 18h18']] as const).map(([v, label, d]) => (
                    <button key={v} role="radio" aria-checked={view === v} title={label} aria-label={label} onClick={() => (setView(v), keep(VIEW_KEY, v))}><Ic d={d} /></button>
                  ))}
                </div>
              </div>
            )}
            {!!prs?.length && (
              <dl className="rstats">
                {([[live.filter((p) => !p.guide && !p.writing).length, t('not started')], [live.filter((p) => p.guide || p.writing).length, t('in progress')], [prs.length - live.length, t('drafts')]] as const)
                  .map(([n, label]) => <div key={label}><dt>{n}</dt><dd>{label}</dd></div>)}
              </dl>
            )}
            {refresh}
          </div>
          {!!prs?.length && <Since list={live.flatMap((p) => { const f = fresh(p); return f ? [{ p, f }] : [] })} at={seen?.at ?? 0} open={pick} menu={rowMenu} seeAll={seeAll} />}
          {!!prs?.length && view === 'list' && (() => {
            const needs = live.filter((p) => p.waiting || p.writing || p.reviewing || (p.reviewer && !p.guide) || (p.guide && p.guide.done < p.guide.steps) || fresh(p) === 'changed')
            const news = live.filter((p) => !needs.includes(p) && fresh(p))
            const others = (prs ?? []).filter((p) => !needs.includes(p) && !news.includes(p))
            const item = (p: Pr) => (
              <div key={prKey(p)} className={`rli${p.draft ? ' draft' : ''}`} {...rowProps(p)}>
                {lead(p)}
                <div className="b">
                  <div className="ttl">{p.title} <small>#{p.number}</small>{freshChip(p)}{chip(p)}</div>
                  <div className="sub">
                    <span className="repo" style={tint(p.projectId)}>{p.repo}</span>
                    <span className="who"><Avatar login={p.author} size={16} />{p.author} · {ago(p.updatedAt)}</span>
                    {p.size && <span title={t('{n} files changed', { n: p.size.files })}><Nums a={p.size.add} d={p.size.del} /> · {p.size.files === 1 ? t('1 file') : t('{n} files', { n: p.size.files })}</span>}
                    {p.checks && <span className={`rci ${p.checks}`}><i />{p.checks === 'ok' ? t('checks pass') : p.checks === 'fail' ? t('checks fail') : t('checks running')}</span>}
                    {p.writing ? <span>{t('writing the guide…')}</span> : p.guide && <span>{t('{done} of {n} steps', { done: p.guide.done, n: p.guide.steps })}</span>}
                  </div>
                </div>
                {acts(p)}
              </div>
            )
            return (
              <div className="rlist">
                {!!needs.length && <><h4>{t('Needs you')} <small>{needs.length}</small></h4>{needs.map(item)}</>}
                {!!news.length && <><h4>{t('New')} <small>{news.length}</small></h4>{news.map(item)}</>}
                {!!others.length && (
                  <>
                    <button className="rlh" aria-expanded={rest} onClick={() => (setRest(!rest), keep(REST_KEY, !rest))}><Ic d="M6 9l6 6 6-6" />{needs.length || news.length ? t('The rest') : t('All')} <small>{others.length}</small></button>
                    {rest && others.map(item)}
                  </>
                )}
              </div>
            )
          })()}
          {!!prs?.length && view === 'table' && (
            <div className="rtable" role="table">
              <div className="rtr rhd" role="row"><span /><span>{t('PR')}</span><span>{t('Author')}</span><span>{t('Updated')}</span><span>{t('Guide')}</span><span /></div>
              {groups.map(([repo, list]) => (
                <Fragment key={repo}>
                  <button className="rtr rgrp" style={tint(list[0].projectId)} aria-expanded={!folded[repo]} onClick={() => fold({ ...folded, [repo]: !folded[repo] })}
                    title={list[0].projectId ? kbd(t('Fold · ⌥⌘[ folds all, ⌥⌘] opens all')) : t('Open its folder to check its PRs out')}>
                    <Ic d="M6 9l6 6 6-6" /><span className="dot" />{repo}{!list[0].projectId && <em>{t('not open here')}</em>}<small>{t('{n} open', { n: list.length })}</small>
                  </button>
                  {!folded[repo] && list.map((p) => (
                    <div key={p.number} className={`rtr rtrow${p.draft ? ' draft' : ''}`} {...rowProps(p)}>
                      {lead(p)}
                      <span className="ttl">{p.title} <small>#{p.number}</small>{freshChip(p)}</span>
                      <span className="who"><Avatar login={p.author} size={20} />{p.author}</span>
                      <span className="age">{ago(p.updatedAt)}</span>
                      <span className="rprog">{p.writing ? t('writing…') : p.guide ? <><span className="rbar"><b style={{ width: `${(p.guide.done / Math.max(1, p.guide.steps)) * 100}%` }} /></span>{p.guide.done}/{p.guide.steps}</> : '—'}</span>
                      <span className="rlast"><span className="rchip">{chip(p)}</span>{acts(p)}</span>
                    </div>
                  ))}
                </Fragment>
              ))}
            </div>
          )}
          {status}
          {!!chosen.length && (
            <div className="rselbar">
              <b>{t('{n} selected', { n: chosen.length })}</b>
              <button className="ib go" style={{ ['--c' as any]: 'var(--text)' }} onClick={(e) => batch(e.currentTarget, 'guide')}><Ic d={PEN} />{t('Write guides')}</button>
              <button className="ib" onClick={(e) => batch(e.currentTarget, 'review')}><Ic d={SPARK} />{t('Review with the agent')}</button>
              <button className="ib" onClick={() => (seen && putSeen({ ...seen, prs: { ...seen.prs, ...snap(chosen) } }), setPicked([]))}>{t('Mark as seen')}</button>
              <button className="ib" onClick={() => setPicked([])}>{t('Cancel')}</button>
            </div>
          )}
          {!!prs?.length && <div className="rtfoot"><span>{t('{n} open in {r} repos', { n: prs.length, r: groups.length })}</span><span>~/those-guys/reviews</span><span>{t('j/k to move, Enter to open')}</span></div>}
        </main>
      )}
    </div>
  )
}

/** What came in since the list was last marked seen: a line saying how much, the first few as cards, and Mark as seen. */
function Since({ list, at, open, menu, seeAll }: { list: { p: Pr; f: Fresh }[]; at: number; open: (p: Pr) => void; menu: (e: MouseEvent<HTMLElement>, p: Pr) => void; seeAll: () => void }) {
  if (!list.length) return null
  const n = (f: Fresh) => list.filter((x) => x.f === f).length
  const when = new Date(at).toLocaleString(dateLocale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' })
  const parts = [n('new') + n('ask') && t('New: {n}', { n: n('new') + n('ask') }), n('ask') && t('Asking your review: {n}', { n: n('ask') }), n('changed') && t('Changed since your guide: {n}', { n: n('changed') })].filter(Boolean)
  const order: Fresh[] = ['ask', 'changed', 'new']
  return (
    <section className="rsince">
      <div className="rshead"><b>{t('Since {when}', { when })}</b><small>{parts.join(' · ')}</small><button className="btn" onClick={seeAll}>{t('Mark as seen')}</button></div>
      <div className="cards">
        {[...list].sort((a, b) => order.indexOf(a.f) - order.indexOf(b.f)).slice(0, 3).map(({ p, f }) => (
          <button key={prKey(p)} className="card" onClick={() => open(p)} onContextMenu={(e) => menu(e, p)}>
            <span className="k" style={{ ['--cc' as any]: `var(${FRESH()[f][1]})` }}>{FRESH()[f][0]}</span>
            <span className="ti">{p.title}</span>
            <span className="meta"><Avatar login={p.author} size={16} />{p.author} · {p.repo.split('/')[1]} #{p.number} · {ago(p.updatedAt)}</span>
          </button>
        ))}
      </div>
      {list.length > 3 && <small className="more">{t('And {n} more below.', { n: list.length - 3 })}</small>}
    </section>
  )
}

/** GitHub search words to click instead of type, one group excluding its others; what's on is what's in the box. */
const FILTERS: [string, [label: string, word: string][]][] = [
  [t('Drafts'), [[t('Hide drafts'), 'draft:false'], [t('Only drafts'), 'draft:true']]],
  [t('Author'), [[t('Mine'), 'author:@me'], [t('Not mine'), '-author:@me']]],
  [t('Review'), [[t('Not reviewed yet'), 'review:none'], [t('Approved'), 'review:approved'], [t('Changes requested'), 'review:changes_requested']]],
  [t('Checks'), [[t('Passing'), 'status:success'], [t('Failing'), 'status:failure'], [t('Pending'), 'status:pending']]],
]
function FilterMenu({ q, authors, set }: { q: string; authors: string[]; set: (q: string) => void }) {
  const [now, setNow] = useState(q)
  const words = searchWords(now)
  const flip = (w: string, others: string[] = []) => {
    const next = (words.includes(w) ? words.filter((x) => x !== w) : [...words.filter((x) => !others.includes(x)), w]).join(' ')
    setNow(next)
    set(next)
  }
  const item = (label: string, w: string, others?: string[]) => (
    <button key={w} role="menuitemcheckbox" aria-checked={words.includes(w)} onClick={() => flip(w, others)}>
      <i>{words.includes(w) && <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={CHECK} /></svg>}</i>{label}<code>{w}</code>
    </button>
  )
  return (
    <div className="menu rfmenu" role="menu">
      {FILTERS.map(([h, opts]) => (
        <Fragment key={h}>
          <span className="h">{h}</span>
          {opts.map(([label, w]) => item(label, w, opts.map((o) => o[1])))}
        </Fragment>
      ))}
      {!!authors.length && <span className="h">{t('Hide PRs by')}</span>}
      {authors.map((a) => item(a, `-author:${a}`))}
    </div>
  )
}

function ModelButton({ model, setModel }: { model: ModelChoice | null; setModel: (m: ModelChoice) => void }) {
  return (
    <button className="agent" title={t('The agent that writes the guide and tests the PR')}
      onClick={(e) => popAt(e.currentTarget, <ModelPicker latest exclude={NO_AGY} value={model} onPick={(x) => (setModel(x), keep(MODEL_KEY, x))} />)}>
      <span className="ag">{model && acctLogo(model.accountId)}</span>
      <span className="agt"><small>{model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : t('Pick an agent')}</small></span>
      <Ic d="M6 9l6 6 6-6" />
    </button>
  )
}

/** One PR: its tabs, what's saved for it, and the agent runs on it. */
/** The tab each PR was left on, so going back to one finds it where it was (Detail remounts per PR). */
const lastTab = new Map<string, Tab>()
function Detail({ repo, number, first }: { repo: string; number: number; first?: Tab }) {
  const pr = useApp((s) => s.prs?.find((p) => p.repo === repo && p.number === number))
  const projects = useApp((s) => s.projects)
  const [d, setD] = useState<PrDetail | null>(null)
  const [st, setSt] = useState<ReviewState | null>(null)
  const now = useRef<ReviewState | null>(null) // what's ticked and noted this instant, for the submit popover
  now.current = st
  const [files, setFiles] = useState<DiffFile[] | null>(null)
  const [tab, setTab] = useState<Tab | null>(first ?? lastTab.get(`${repo}#${number}`) ?? null)
  useEffect(() => void (tab && lastTab.set(`${repo}#${number}`, tab)), [tab])
  const [model, setModel] = useState<ModelChoice | null>(savedModel)
  const [busy, setBusy] = useState<'guide' | 'review' | 'checkout' | 'test' | 'cleanup' | null>(null)
  const [err, setErr] = useState('')
  const [jump, setJump] = useState<{ path: string; line?: number; old?: boolean; within?: string; at: number } | null>(null)
  const [asking, setAsking] = useState(false) // the Ask card is open
  const [quote, setQuote] = useState<Quote>() // the lines it's asked about
  const body = useRef<HTMLDivElement>(null)
  // ⌘F finds in the tab shown, like in a chat; 0 = closed. Not while focus is in another side (Code's editor has its own)
  const [find, setFind] = useState(0)
  const shownHere = useVisible() // Review kept behind another view: its ⌘F
  useEffect(() => {
    if (!shownHere) return
    const key = (e: KeyboardEvent) => {
      const a = document.activeElement, root = body.current?.parentElement
      if (!hot(e, 'find') || !root?.offsetParent || (a && a !== document.body && !root.contains(a))) return
      e.preventDefault()
      setFind((n) => n + 1)
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [shownHere])
  const findIn = useMemo(() => [tab, files, st], [tab, files, st]) // a new tab or state: found again
  const writing = busy === 'guide' || !!pr?.writing
  const reviewing = busy === 'review' || !!pr?.reviewing
  const [focus, setFocus] = useState<string>() // the suggestion picked
  const [editing, setEditing] = useState<string>()
  const [why, setWhy] = useState<string>() // the suggestion being dismissed, asking why

  useEffect(() => {
    if (first) setTab(first)
  }, [first])
  // the PR, its diff and what's saved, always together; a later load wins over a slower earlier one
  const loads = useRef(0)
  const load = async () => {
    const n = ++loads.current
    if (!d) { // opened: the PR as read last time at once, GitHub's answer replaces it
      const [old, s] = await Promise.all([call('prs:last', repo, number), call('prs:state', repo, number)]).catch(() => [null, null])
      if (old && s && n === loads.current) {
        const { diff, ...pd } = old
        setD(pd)
        setFiles(parseDiff(diff))
        setSt(s)
        setTab((x) => x ?? (s.guide ? 'guide' : 'overview'))
      }
    }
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

  // the agent's comments as it finds them: they land in the saved state, read again while it reviews
  useEffect(() => {
    if (!reviewing) return
    const id = setInterval(() => void call('prs:state', repo, number).then((x) => {
      const s = now.current
      if (s && JSON.stringify([x.suggested, x.dropped]) !== JSON.stringify([s.suggested, s.dropped])) setSt((now.current = { ...s, suggested: x.suggested, dropped: x.dropped }))
    }, () => {}), 1500)
    return () => clearInterval(id)
  }, [reviewing, repo, number])

  // once the test chat stops, the hand steps its report says passed are ticked (prs.testEnded): read them
  const testing = useApp((s) => !!(st?.testChatId && s.chats[st.testChatId]?.busy))
  useEffect(() => {
    if (!testing) void call('prs:state', repo, number).then((x) => now.current && setSt((now.current = { ...now.current, done: { ...now.current.done, ...x.done } })), () => {})
  }, [testing])

  const save = (patch: { done?: Record<string, boolean>; notes?: Record<string, string>; drafts?: Drafts; questions?: string[]; drop?: string[]; learn?: Omit<ReviewLesson, 'at'>[] }) => {
    const s = now.current
    const drop = new Set(patch.drop)
    if (s) setSt((now.current = {
      ...s, done: { ...s.done, ...patch.done }, notes: { ...s.notes, ...patch.notes }, ...(patch.drafts ? { drafts: patch.drafts } : {}), ...(patch.questions ? { questions: patch.questions } : {}),
      ...(drop.size ? { dropped: [...new Set([...(s.dropped ?? []), ...drop])] } : {}),
      ...(s.suggested && drop.size ? { suggested: { ...s.suggested, list: s.suggested.list.filter((x) => !drop.has(suggestionKey(x))) } } : {}),
    }))
    call('prs:mark', repo, number, patch).catch((e) => toast(errText(e)))
  }
  /** A scorecard item to the PR's author: a pending comment on its line when the diff has it, else a question in the review's message. */
  const askAuthor = (x: CardItem) => {
    const s = now.current
    if (!s || !d || !files) return
    const q = x.question ?? (x.kind === 'extra' ? t('{text}: is this intended?', { text: x.text }) : t('Does this PR cover it: {text}?', { text: x.text })) // a guide from before questions
    const f = x.file ? findFile(files, x.file) : undefined
    const onDiff = !!f && !!x.line && f.hunks.some((h) => h.lines.some((l) => l.k !== '-' && l.new === x.line))
    save({ done: { [`a:${itemKey(x)}`]: true }, ...(onDiff ? { drafts: [...(s.drafts ?? []), { path: f.path, line: x.line!, side: 'RIGHT' as const, body: q, sha: d.headSha }] } : { questions: [...(s.questions ?? []), q] }) })
    toast(onDiff ? t('Added to your review as a pending comment') : t('Added to your review’s message'))
  }
  /** An item off this PR's scorecard; with a reason, intent and slop ones are a rule for the repo's later guides (security isn't learned away). */
  const dropItem = (x: CardItem, el: Element) => {
    if (!LEARNS.has(x.kind)) return save({ drop: [itemKey(x)] })
    popAt(el, (
      <div className="rsub">
        <WhyForm onCancel={closePop} onDismiss={(why) => (closePop(), save({ drop: [itemKey(x)], ...(why.trim() ? { learn: [{ kind: 'dismissed', title: x.text, body: `${ITEM()[x.kind]}${x.why ? `: ${x.why}` : ''}`, why: why.trim() }] } : {}) }))} />
      </div>
    ))
  }
  const tick: Tick = (k, on) => save({ done: { [k]: on } })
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
  const [tip, checkTip] = useSourcesTip() // after a run: what isn't connected that it could have read
  const writeGuide = (note?: string) => withModel((m) => act('guide', async () => (await call('prs:guide', repo, number, m, note), setTab('guide'), checkTip())))
  const rewrite = (el: Element) => popAt(el, (
    <div className="rsub rwp">
      <b>{t('Rewrite the guide')}</b>
      <small>{t('With the agent picked, at the PR’s latest commit. Steps start over; reviewed files stay.')}</small>
      <Instructions repo={repo} n={number} label={t('Rewrite')} icon="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" run={(note) => (closePop(), writeGuide(note))}>
        <button className="btn ghost" onClick={closePop}>{t('Cancel')}</button>
      </Instructions>
    </div>
  ))
  const review = (note?: string) => withModel((m) => act('review', async () => {
    setTab('diff')
    const n = await call('prs:suggest', repo, number, m, note)
    const x = await call('prs:state', repo, number)
    setSt((s) => s && (now.current = { ...s, suggested: x.suggested, dropped: x.dropped }))
    toast(n ? (n === 1 ? t('1 suggestion on the diff: n goes through them') : t('{n} suggestions on the diff: n goes through them', { n })) : t('The agent found nothing to comment on.'))
    checkTip()
  }))
  const reviewPop = (el: Element) => popAt(el, (
    <div className="rsub rwp">
      <b>{t('Review with the agent')}</b>
      <small>{t('It reads the PR in its checkout and comments on the diff. Its comments are suggestions: nothing goes to GitHub until you accept them and submit your review.')}</small>
      <Instructions repo={repo} n={number} memory label={t('Review')} icon={SPARK} run={(note) => (closePop(), review(note))}>
        <button className="btn ghost" onClick={closePop}>{t('Cancel')}</button>
      </Instructions>
    </div>
  ))
  const test = (mode: TestMode) => withModel((m) => act('test', async () => {
    const id = await call('prs:testChat', repo, number, m, mode)
    setSt((s) => s && (now.current = { ...s, testChatId: id }))
    setTab('test')
    void load() // checked out at its latest commit
  }))
  const checkout = () => act('checkout', async () => (await call('prs:checkout', repo, number), await load()))
  const cleanup = () => act('cleanup', async () => {
    const { refs, isDirty } = await import('../code/codeStore') // lazily: it brings Monaco
    if (d?.checkout && [...refs.keys()].some((p) => p.startsWith(d.checkout + '/') && isDirty(p))) throw new Error(t('Code has unsaved edits in this checkout. Save or undo them first.'))
    await call('prs:cleanup', repo, number)
    const i = get().sides.findIndex((s) => s.pr?.repo === repo && s.pr.number === number)
    if (i >= 0) closeSide(i)
    await load()
  })

  // Code beside: the PR's checkout in the window's Code side (a new one on the right), Review keeping the focus
  const sides = useApp((s) => s.sides)
  const code = sides.find((s) => s.view === 'code')
  const branch = !!d?.checkout && d.checkout === projects.find((p) => p.id === d.projectId)?.path // reviews switch the project's branch
  const inCode = !!code && (code.pr ? code.pr.repo === repo && code.pr.number === number : branch && code.pid === d?.projectId)
  const live = useRef(true) // a checkout that ends after this PR closed leaves the sides alone
  useEffect(() => () => void (live.current = false), [])
  const toCode = async (dir: string, path?: string, line?: number) => {
    const { openFile, setPrDir } = await import('../code/codeStore') // lazily: it brings Monaco
    if (!live.current) return
    const pid = d!.projectId!, here = dir === projects.find((p) => p.id === pid)?.path
    const side: Omit<WinSide, 'id'> = here ? { pid, view: 'code' } : { pid, view: 'code', pr: { repo, number, dir } }
    const codePid = here ? pid : prPid(repo, number)
    if (!here) setPrDir(codePid, dir)
    // a side on Code already, else the other side; with one side, a new one on the right
    const { sides } = get(), c = sides.findIndex((s) => s.view === 'code' || s.view === 'files')
    const i = c >= 0 ? c : sides.findIndex((s) => s.view !== 'review')
    if (i >= 0) set({ sides: sides.map((s, j) => (j === i ? { ...s, ...side } : s)) })
    else {
      splitSide(side, 'right')
      const r = get().sides.findIndex((s) => s.view === 'review')
      if (r >= 0) set({ focus: r })
    }
    if (path) await openFile(codePid, `${dir}/${path}`, { line })
  }
  const beside = (path?: string, line?: number) => (d?.checkout ? void toCode(d.checkout, path, line)
    : act('checkout', async () => (await toCode(await call('prs:checkout', repo, number), path, line), await load())))
  // another PR opened while Code shows one: Code follows it to its checkout; in branch mode it stays
  const followed = useRef(false)
  useEffect(() => {
    if (!d?.projectId || followed.current || !code?.pr || inCode) return
    followed.current = true
    if (d.checkout) void (!branch && toCode(d.checkout))
    else void call('prefs:get').then((p) => void (p.reviewCheckout !== 'branch' && beside()))
  }, [d])

  /** To a file, or a line in it: in this tab when it shows the file (one the PR doesn't change shows only in its step), else in Diff; with Code beside, a line goes there. */
  const go: Go = (path, line, within) => {
    const f = files && findFile(files, path)
    const p = f?.path ?? path
    if (inCode && (line || within === 'code') && within !== 'diff' && f?.status !== 'deleted') return beside(p, line)
    if (within === 'code') within = undefined
    const here = within !== 'diff' && [...(body.current?.querySelectorAll<HTMLElement>('[data-path]') ?? [])].some((e) => e.dataset.path === p)
    if (!f && !here) return toast(t('{path} isn’t in this PR’s diff.', { path }))
    if (!here) setTab('diff')
    setJump({ path: p, line, old: f?.status === 'deleted', within: here ? within : undefined, at: Date.now() })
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
      const to = () => (row ?? card)?.scrollIntoView({ block: row ? 'center' : 'start' }) // instant: a smooth scroll stops when the colours re-render the rows
      to()
      frame = requestAnimationFrame(() => (frame = requestAnimationFrame(to))) // again once the cards around it laid out at their real size, not content-visibility's guess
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
    send: async (c: LineComment, sha = d.headSha) => (await call('prs:comment', repo, number, sha, c), toast(t('Comment sent to GitHub')), await load()),
    checks: shownGuide(st)?.steps.flatMap((x) => x.checks) ?? [],
    fileAt: (path: string) => texts.get(path) ?? texts.set(path, call('prs:file', repo, number, d.headSha, path)).get(path)!,
    ask: (q: Quote) => (setQuote(q), setAsking(true)),
    drop: (c: Check, why: string) => {
      setSt((s) => s && (now.current = { ...s, dropped: [...(s.dropped ?? []), issueKey(c)] }))
      save({ drop: [issueKey(c)], learn: [{ kind: 'dismissed', title: c.title ?? '', body: plain(c.claim), ...(why.trim() ? { why: why.trim() } : {}) }] })
    },
    beside: d.projectId ? beside : undefined,
    inCode,
    sources: st.guide?.sources ?? [],
    sg: {
      list: (st.suggested?.list ?? []).map((x) => ({ ...x, key: suggestionKey(x), path: (files && findFile(files, x.path)?.path) ?? x.path })),
      sources: st.suggested?.sources ?? [],
      outdated: !!st.suggested && st.suggested.sha !== d.headSha,
      running: reviewing,
      logo: st.suggested && acct(st.suggested.model.accountId) ? acctLogo(st.suggested.model.accountId) : model ? acctLogo(model.accountId) : undefined,
      focus, editing, why,
      pick: setFocus,
      edit: setEditing,
      ask: setWhy,
      accept: (list: Sug[], body?: string) => {
        // one on a line the diff doesn't show goes on the file (GitHub takes no line comment there), saying which line
        const off = (x: Sug) => !files?.some((f) => f.path === x.path && f.hunks.some((h) => h.lines.some((l) => l.k !== '-' && l.new === x.line)))
        save({ drafts: [...(now.current?.drafts ?? []), ...list.map((x) => ({ path: x.path, line: x.line, side: 'RIGHT' as const, body: body ?? asComment(x, off(x)), sha: d.headSha, ...(off(x) ? { file: true } : {}) }))], drop: list.map((x) => x.key) })
        setEditing(undefined)
        toast(list.length === 1 ? t('Added to your review as a pending comment') : t('{n} added to your review as pending comments', { n: list.length }))
      },
      sent: (x: Sug) => save({ drop: [x.key] }),
      dismiss: (list: Sug[], reason?: string) => {
        save({ drop: list.map((x) => x.key), learn: list.length === 1 ? [{ kind: 'dismissed', title: list[0].title, body: list[0].body, ...(reason?.trim() ? { why: reason.trim() } : {}), ...(list[0].against ? { against: list[0].against } : {}) }] : [] })
        setWhy(undefined)
      },
      rerun: () => review(),
    },
  }
  /** An Ask answer as your pending comment on the line it cites, shown there to edit. */
  const comment = (path: string, line: number, body: string) => {
    if (!d) return
    save({ drafts: [...(now.current?.drafts ?? []), { path, line, side: 'RIGHT', body, sha: d.headSha }] })
    go(path, line, 'diff')
    toast(t('Added to your review as a pending comment'))
  }
  const shas = d?.commits.map((c) => c.sha) ?? []
  const pending = (st?.drafts ?? []).filter((c) => shas.includes(c.sha)).length // each goes on its commit; the rest into the body
  const g = st ? shownGuide(st) : undefined
  const behind = !!(d?.checkoutSha && d.checkoutSha !== d.headSha) // the PR moved on since it was checked out
  const stale = !!(g && d && g.headSha !== d.headSha)
  const at = stale ? d!.commits.findIndex((c) => c.sha === g!.headSha) : -1
  const since = at >= 0 ? d!.commits.length - 1 - at : 0 // the guide's commit isn't there after a force-push: no count
  const filesDone = (files ?? []).filter((f) => st?.done[fileKey(f)]).length
  const project = projects.find((p) => p.id === d?.projectId)
  const failing = d?.checks.filter((c) => c.state === 'fail').length ?? 0
  const running = d?.checks.filter((c) => c.state === 'pending').length ?? 0
  const LABELS: Record<Tab, string> = { overview: t('Overview'), guide: t('Guide'), diff: t('Diff'), test: t('Test') }
  const submit = (el: Element) => {
    const s = now.current ?? { done: {}, notes: {} }
    if (!d) return
    const n = (s.drafts ?? []).filter((c) => shas.includes(c.sha)).length
    popAt(el, <SubmitPop repo={repo} number={number} sha={d.headSha} body={reviewBody(s, shas)} comments={n} onSent={() => void load()}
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
        <button className="rback" title={t('Back to all PRs (Esc)')} onClick={() => set({ prSel: null })}><Ic d="M15 18l-6-6 6-6" />{t('All PRs')}</button>
        <div className="stitle">
          <b title={d?.title ?? pr?.title}>{d?.title ?? pr?.title ?? `#${number}`}</b>
          <small>
            {repo} #{number}
            {d && <> · {d.author} · <code title={d.head}>{d.head}</code> {t('into')} <code title={d.base}>{d.base}</code> · <Nums a={d.additions} d={d.deletions} /></>}
            {d && d.checks.length > 0 && (
              <span className={`ci ${failing ? 'fail' : running ? 'run' : 'pass'}`}>{failing ? t('Checks: {n} failing', { n: failing }) : running ? t('Checks: {n} running', { n: running }) : <><Ic d={CHECK} />{t('Checks pass')}</>}</span>
            )}
          </small>
        </div>
      </div>
      {/* every action on its own row, which wraps: the title and its line keep the whole width */}
      <div className="rbar">
        <ModelButton model={model} setModel={setModel} />
        <button className="ib" disabled={!d?.projectId || !!busy || reviewing || writing} title={t('The agent reviews the PR and comments on the diff, following your custom instructions')} onClick={(e) => reviewPop(e.currentTarget)}>
          {reviewing ? <span className="sgspin" /> : <Ic d={SPARK} />}{reviewing ? t('Reviewing…') : t('Review')}
        </button>
        {g && !writing && (
          <button className={`ib${stale ? ' stale' : ''}`} disabled={!d?.projectId || !!busy} onClick={(e) => rewrite(e.currentTarget)}
            title={stale ? `${t('New commits since this guide was written')}: ${g.headSha.slice(0, 7)} → ${d!.headSha.slice(0, 7)}` : t('With the agent picked, at the PR’s latest commit. Steps start over; reviewed files stay.')}>
            <Ic d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />{t('Rewrite the guide')}
            {stale && <small className="cnt">{since === 1 ? t('1 new commit') : since > 1 ? t('{n} new commits', { n: since }) : t('PR changed')}</small>}
          </button>
        )}
        <span className="rsep" />
        <button className="ib" onClick={() => window.open(d?.url ?? pr?.url ?? `https://github.com/${repo}/pull/${number}`)}><Ic d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />GitHub</button>
        {d?.projectId && (d.checkout
          ? <button className={`ib${behind ? ' behind' : ''}`} disabled={!!busy} title={d.checkout} onClick={(e) => checkoutMenu(e.currentTarget)}><Ic d="M6 3.5v12M18 9a6 6 0 0 1-6 6H8.5M6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z" />{busy === 'checkout' ? t('Checking out…') : behind ? t('Checkout is behind') : t('Checked out')}</button>
          : <button className="ib" disabled={!!busy} onClick={checkout}><Ic d="M6 3.5v12M18 9a6 6 0 0 1-6 6H8.5M6 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM18 9a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z" />{busy === 'checkout' ? t('Checking out…') : t('Check out')}</button>)}
        <button className={`ib${inCode ? ' press' : ''}`} style={{ ['--c' as any]: 'var(--codex)' }} disabled={!d?.projectId || !!busy} title={t('The PR’s checkout in Code, on the right')} onClick={() => beside()}><Ic d={SPLIT} />{t('Code beside')}</button>
        <span className="grow" />
        {g?.facts && d && st && (
          <button className="ib sq shr" aria-label={t('Copy the review scorecard to clipboard')} data-tip={t('Copy the review scorecard to clipboard')} onClick={() => void shareScorecard(g, st, d)}>
            <Ic d="M12 3v12M7 8l5-5 5 5M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />
          </button>
        )}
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
      {err && <pre className="werr rerr">{err}</pre>}
      {find > 0 && <FindBar watch={findIn} tick={find} label={t('Find in this PR')} onClose={() => setFind(0)} />}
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
            <Guide g={g} st={st} files={files} tick={tick} go={go} jump={jump?.path} editContext={rewrite} ask={askAuthor} drop={dropItem}
              leave={(id) => { const off = [...(st.ctxOff ?? []), id]; setSt((x) => x && (now.current = { ...x, ctxOff: off })); call('prs:setContext', repo, number, off).then(() => toast(t('Left out of the next guide. Rewrite it to drop it now.')), (e) => toast(errText(e))) }} />
          ) : (
            <div className="rempty">
              <b>{t('No guide yet')}</b>
              <p>{t('An agent checks the PR out, reads the diff and the code around it, and writes the steps, spot-checks and a test plan. It changes nothing.')}</p>
              <Instructions repo={repo} n={number} label={t('Write the guide')} icon="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" disabled={!d.projectId} run={writeGuide}>
                <ModelButton model={model} setModel={setModel} />
              </Instructions>
            </div>
          )
        ) : tab === 'diff' ? (
          <DiffTab key={d.headSha} repo={repo} n={number} commits={d.commits} files={files} st={st} tick={tick} go={go} jump={jump?.path} />
        ) : (
          <TestTab repo={repo} g={g} st={st} tick={tick} pid={d.projectId} number={number} canRun={!!d.projectId && !busy} busy={busy === 'test'} model={model} setModel={setModel} run={test} />
        )}
      </div>
      </Lines.Provider>
      {d && st && files && tab && (
        <Ask repo={repo} n={number} d={d} st={st} files={files} model={model} tab={tab} open={asking} setOpen={setAsking} quote={quote} setQuote={setQuote}
          go={(path, line) => go(path, line, 'code')} comment={comment} />
      )}
      {tip}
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
            <header><b>{d.author}</b> {t('commented')} <span title={new Date(d.createdAt).toLocaleString(dateLocale())}>· {ago(d.createdAt)}</span></header>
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

function FileRow({ f, done, on, onClick }: { f: DiffFile; done: boolean; on?: boolean; onClick: () => void }) {
  const [name, dir] = split(f.path)
  return (
    <button className={`frw${done ? ' rv' : ''}${on ? ' on' : ''}`} title={f.path} aria-pressed={on} onClick={onClick}>
      <FileIcon name={name} /><b>{name}</b><span className="dir">{dir}</span><Nums a={f.additions} d={f.deletions} /><span className="ok">{done && <Ic d={CHECK} />}</span>
    </button>
  )
}

const DRAFT_KEY = 'tg.prInsDraft'
type InsDraft = { note: string; save: boolean }
const draftKey = (repo: string, n?: number) => (n === undefined ? repo : `${repo}#${n}`)
const readDraft = (k: string): InsDraft => stored<Record<string, InsDraft>>(DRAFT_KEY)?.[k] ?? { note: '', save: false }
const keepDraft = (k: string, d: InsDraft) => {
  const all = { ...(stored<Record<string, InsDraft>>(DRAFT_KEY) ?? {}) }
  if (d.note || d.save) all[k] = d
  else delete all[k]
  keep(DRAFT_KEY, all)
}

/**
 * Custom instructions for the agent that writes the guide: the repo's saved ones, each sent while ticked, and an optional
 * one for this run, saved for the repo when asked; for a review, the repo's memory too. `children` sit left of the run button.
 */
function Instructions({ repo, n, label, icon, disabled, memory, run, children }: { repo: string; n?: number; label: string; icon: string; disabled?: boolean; memory?: boolean; run: (note: string) => void; children?: ReactNode }) {
  const dk = draftKey(repo, n)
  const [list, setList] = useState<GuideInstruction[]>([])
  const [draft, setDraft] = useState<InsDraft>(() => readDraft(dk))
  const [saving, setSaving] = useState(false)
  useEffect(() => setDraft(readDraft(dk)), [dk])
  useEffect(() => void call('prs:instructions', repo).then(setList, () => {}), [repo])
  const update = (patch: Partial<InsDraft>) => setDraft((cur) => {
    const next = { ...cur, ...patch }
    keepDraft(dk, next)
    return next
  })
  const put = (l: GuideInstruction[]) => {
    const prev = list
    setList(l)
    return call('prs:setInstructions', repo, l).catch((e) => (setList(prev), Promise.reject(e)))
  }
  const go = async () => {
    if (saving) return
    const v = draft.note.trim()
    let saved = false
    if (v && draft.save) {
      setSaving(true)
      try {
        await put([...list, { text: v, on: true }]) // saved before the run reads it
        saved = true
      } catch (e) {
        toast(errText(e))
        return
      } finally {
        setSaving(false)
      }
    }
    update({ note: '', save: false })
    run(saved ? '' : v)
  }
  return (
    <div className="rins">
      <RepoLang repo={repo} />
      {list.length > 0 && (
        <>
          <h6>{t('Custom instructions')} <small>{repo}</small></h6>
          <div className="rrules">{list.map((x, i) => (
            <div key={i} className={`rrule${x.on ? '' : ' off'}`}>
              <input type="checkbox" checked={x.on} title={t('Sent with every guide and review while ticked')} onChange={() => put(list.map((y, j) => (j === i ? { ...y, on: !y.on } : y))).catch((e) => toast(errText(e)))} />
              <span>{x.text}</span>
              <button title={t('Forget it')} aria-label={t('Forget it')} onClick={() => put(list.filter((_, j) => j !== i)).catch((e) => toast(errText(e)))}><Ic d={CLOSE} /></button>
            </div>
          ))}</div>
        </>
      )}
      {n !== undefined && <ContextPick repo={repo} n={n} />}
      {memory && <Memory repo={repo} />}
      <div className="rinsbox">
        <textarea value={draft.note} rows={3} placeholder={t('Custom instructions (optional), like: focus on the migration, skip the generated client')} onChange={(e) => update({ note: e.target.value })}
          onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !disabled && !saving && (e.preventDefault(), void go())} />
        <label className="wchk"><input type="checkbox" checked={draft.save} onChange={(e) => update({ save: e.target.checked })} />{t('Save for {repo}', { repo })}</label>
      </div>
      <div className="rrow">{children}<button className="ib go" style={{ ['--c' as any]: 'var(--text)' }} disabled={disabled || saving} onClick={() => void go()}><Ic d={icon} />{label}</button></div>
    </div>
  )
}

/** What this repo's guides, reviews and test chats are written in; Settings: Settings › Review's choice, shown by name. */
function RepoLang({ repo }: { repo: string }) {
  const [l, setL] = useState<Lang | 'app'>()
  const [global, setGlobal] = useState<Lang>(getLang())
  useEffect(() => {
    void call('prs:lang', repo).then((x) => setL(x ?? 'app'), () => {})
    void call('prefs:get').then((p) => p.reviewLang && p.reviewLang !== 'app' && setGlobal(p.reviewLang), () => {})
  }, [repo])
  if (!l) return null
  const pick = (x: Lang | 'app') => (setL(x), call('prs:setLang', repo, x).catch((e) => toast(errText(e))))
  return (
    <>
      <h6>{t('Language')} <small>{repo}</small></h6>
      <div className="seg" role="radiogroup" aria-label={t('Language for {repo}', { repo })}>
        <button role="radio" aria-checked={l === 'app'} title={`${t('Follow Settings › Review')}: ${LANGS[global]}`} onClick={() => pick('app')}>{t('Settings')}</button>
        {(Object.keys(LANGS) as Lang[]).map((k) => <button key={k} role="radio" aria-checked={l === k} title={t('Always {lang} for {repo}', { lang: LANGS[k], repo })} onClick={() => pick(k)}>{LANGS[k]}</button>)}
      </div>
    </>
  )
}

/**
 * The repo's review memory: while on, the agent's comments you dismiss with a reason become rules, sent with every review of it. Each lesson can be forgotten.
 */
function Memory({ repo }: { repo: string }) {
  const [m, setM] = useState<ReviewMemory>()
  useEffect(() => void call('prs:memory', repo).then(setM, () => {}), [repo])
  if (!m) return null
  const put = (x: ReviewMemory) => (setM(x), call('prs:setMemory', repo, x).catch((e) => toast(errText(e))))
  return (
    <>
      <h6>{t('Memory')} <small>{m.list.length}</small></h6>
      <label className="wchk" title={t('Later reviews of {repo} follow the reasons you give when you dismiss a comment', { repo })}>
        <input type="checkbox" role="switch" checked={m.on} onChange={(e) => put({ ...m, on: e.target.checked })} />{t('Learn from how I review')}
      </label>
      {m.on && m.list.length > 0 && (
        <div className="rrules">{[...m.list].reverse().map((x: ReviewLesson, i) => (
          <div key={i} className="rrule">
            <span><b>{x.firm ? t('Never again') : t('Rule')}</b> · {x.rule ?? `${x.title} — ${x.why}`}{x.rule && <small>{x.title} — {x.why}</small>}</span>
            <button title={t('Forget it')} aria-label={t('Forget it')} onClick={() => put({ ...m, list: m.list.filter((y) => y !== x) })}><Ic d={CLOSE} /></button>
          </div>
        ))}</div>
      )}
    </>
  )
}

/** A bug the guide's agent found, ranked like Codex's review: P0 worst. */
const Prio = ({ p }: { p: number }) => <span className={`prio p${p}`}>P{p}</span>

function Guide({ g, st, files, tick, go, jump, editContext, leave, ask, drop }: { g: ReviewGuide; st: ReviewState; files: DiffFile[]; tick: Tick; go: Go; jump?: string; editContext: (el: Element) => void; leave: (id: string) => void; ask: (x: CardItem) => void; drop: (x: CardItem, el: Element) => void }) {
  const toStep = (i: number) => document.getElementById(`rs-${i}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  // a spot-check's file the PR doesn't change (a config the change relies on): shown in its step around the line
  const unchanged = useMemo(() => new Map(g.steps.flatMap((s) => s.checks).filter((c) => !findFile(files, c.file))
    .map((c): [string, DiffFile] => [c.file, { path: c.file, status: 'modified', binary: false, additions: 0, deletions: 0, hunks: [], version: '' }])), [g, files])
  const [code, setCode] = useState<Record<number, boolean>>({}) // a step with a preview shows its spot-checks instead
  const [peek, setPeek] = useState<Record<number, string | undefined>>({}) // a step's file opened whole in its right column, over the rest
  const open = (i: number, c: Check) => (setCode((x) => ({ ...x, [i]: true })), setPeek((x) => ({ ...x, [i]: undefined })), go(c.file, c.line, `rs-${i}`))
  const issues = g.steps.flatMap((s, i) => s.checks.flatMap((c) => (c.priority === undefined ? [] : [{ c, i }]))).sort((a, b) => a.c.priority! - b.c.priority!)
  return (
    <>
      {(!!g.purpose || !!g.sources?.length) && (
        <section className="rpur rint">
          <div>{g.purpose && <><h6>{t('Intent')}</h6><blockquote className="rpurpose">{prose(g.purpose)}</blockquote></>}</div>
          {g.sources && g.sources.length > 0 && <FromList sources={g.sources.filter((x) => !st.ctxOff?.includes(x.id))} onLeave={leave} onEdit={editContext} />}
        </section>
      )}
      {g.facts && <ScoreRow g={g} st={st} sources={g.sources ?? []} go={(path, line) => go(path, line)} ask={ask} drop={drop} />}
      {issues.length > 0 && (
        <section className="rbugs">
          <h6>{t('Issues found')} <small>{issues.length}</small></h6>
          <div className="jl">
            {issues.map(({ c, i }, j) => (
              <button key={j} title={`${plain(c.claim)}\n${c.file}${c.line ? `:${c.line}` : ''}`} onClick={() => open(i, c)}>
                <Prio p={c.priority!} /><span>{c.title ?? plain(c.claim)}</span><small>{c.file.split('/').pop()}{c.line ? `:${c.line}` : ''}</small>
              </button>
            ))}
          </div>
        </section>
      )}
      <section className="rov">
        <div>
          <h2>{t('Overview')}</h2>
          <p>{prose(g.overview)}</p>
          <ol className="rtoc">
            {g.steps.map((s, i) => <li key={i} className={st.done[`s${i}`] ? 'done' : ''}><button onClick={() => toStep(i)}>{s.title}</button>{st.done[`s${i}`] && <Ic d={CHECK} />}</li>)}
          </ol>
        </div>
        <div className="rviz">
          {g.highlight && <Sketch className="hl" html={g.highlight} title={t('The main change')} note={t("The agent's sketch from the code, not the running app")} themed />}
        </div>
      </section>
      {g.steps.map((s, i) => {
        const done = !!st.done[`s${i}`]
        const its = s.files.flatMap((p) => findFile(files, p) ?? [])
        const spotted = [...new Set(s.checks.map((c) => findFile(files, c.file) ?? unchanged.get(c.file)!))] // the files its spot-checks are in
        const finish = () => (tick(`s${i}`, !done), !done && its.forEach((f) => tick(fileKey(f), true))) // undoing leaves the files as they are
        return (
          <section key={i} id={`rs-${i}`} className={`rstep${done ? ' done' : ''}`}>
            <div className="rtext">
              <h3>{s.title}</h3>
              <div className="rsn"><span>{pad(i + 1)} / {pad(g.steps.length)}</span>{done && <span className="dchip"><Ic d={CHECK} />{t('Done::step')}</span>}</div>
              {s.text.map((p, j) => <p key={j}>{prose(p)}</p>)}
              {its.length > 0 && (
                <>
                  <h6>{t('Files')}</h6>
                  <div className="rfiles">{its.map((f) => <FileRow key={f.path} f={f} done={!!st.done[fileKey(f)]} on={peek[i] === f.path} onClick={() => setPeek((x) => ({ ...x, [i]: x[i] === f.path ? undefined : f.path }))} />)}</div>
                </>
              )}
              {s.checks.length > 0 && (
                <>
                  <h6>{t('In the diff')} <small>{t('{n} spot-checks', { n: s.checks.length })}</small></h6>
                  <div className="jl">
                    {s.checks.map((c, j) => (
                      <button key={j} title={`${plain(c.claim)}\n${c.file}${c.line ? `:${c.line}` : ''}`} onClick={() => open(i, c)}>
                        {c.priority === undefined ? <Ic d={LOOK} /> : <Prio p={c.priority} />}<span>{c.title ?? plain(c.claim)}</span><small>{c.line}</small>
                      </button>
                    ))}
                  </div>
                </>
              )}
              <div className="dfoot">
                <button className={`dbtn${done ? ' on' : ''}`} title={done ? t('Click again to undo') : undefined} onClick={finish}><Ic d={CHECK} />{done ? t('Step done') : t('Done::step')}</button>
                {!done && its.length > 0 && <small>{t('Marks its files reviewed too')}</small>}
              </div>
            </div>
            <div>
              {peek[i] && its.filter((f) => f.path === peek[i]).map((f) => <FileDiff key={f.path} f={f} done={!!st.done[fileKey(f)]} onTick={(on: boolean) => tick(fileKey(f), on)} onClose={() => setPeek((x) => ({ ...x, [i]: undefined }))} />)}
              <div hidden={!!peek[i]}>
              {s.preview && spotted.length > 0 && (
                <div className="rtabs rview" role="tablist">
                  <button role="tab" aria-selected={!code[i]} onClick={() => setCode((x) => ({ ...x, [i]: false }))}><Ic d={SCREEN} />{t('Preview')}</button>
                  <button role="tab" aria-selected={!!code[i]} onClick={() => setCode((x) => ({ ...x, [i]: true }))}><Ic d={LOOK} />{t('{n} spot-checks', { n: s.checks.length })}</button>
                </div>
              )}
              {s.preview && !code[i] && <Sketch html={s.preview} title={t('Preview')} note={t("The agent's mock-up from the code, not the running app")} themed />}
              {/* only the sections its spot-checks point at; the whole files are in Diff. Kept while the preview shows, so a spot-check finds them */}
              <div hidden={!!s.preview && !code[i]}>
                {spotted.map((f) => <FileDiff key={f.path} f={f} {...(files.includes(f) ? { done: !!st.done[fileKey(f)], onTick: (on: boolean) => tick(fileKey(f), on) } : {})} focus={jump === f.path} only={s.checks} excerpt />)}
              </div>
              </div>
            </div>
          </section>
        )
      })}
    </>
  )
}

/**
 * An agent's HTML (a step's preview, the main change) in a frame with no scripts and no same origin, so it can't reach the
 * app; it opens large over the page. `themed`: drawn with PALETTE's variables, dark or light, starting from the app's.
 */
function Sketch({ html, title, note, themed, className = '' }: { html: string; title: string; note: string; themed?: boolean; className?: string }) {
  const [dark, setDark] = useState(() => getComputedStyle(document.documentElement).colorScheme.includes('dark'))
  const [big, setBig] = useState(false)
  useEffect(() => {
    if (!big) return
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setBig(false)
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [big])
  // nothing loads from outside it: an image's address could carry what the agent read
  const only = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`
  const doc = themed ? `${only}<style>:root{color-scheme:${dark ? 'dark' : 'light'};${PALETTE[dark ? 'dark' : 'light']}}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,sans-serif}</style>${html}` : only + html
  const frame = (large: boolean) => (
    <figure className={`rprev ${className}`} {...(large ? { role: 'dialog', 'aria-modal': true, 'aria-label': title } : {})}>
      <figcaption>
        <Ic d={SCREEN} /><b>{title}</b><small>{note}</small><span className="grow" />
        {themed && (
          <div className="seg" role="radiogroup" aria-label={t('Theme')}>
            {([[true, t('Dark')], [false, t('Light')]] as const).map(([v, label]) => <button key={label} role="radio" aria-checked={dark === v} onClick={() => setDark(v)}>{label}</button>)}
          </div>
        )}
        <button className="pa" title={large ? t('Close') : t('Expand')} aria-label={large ? t('Close') : t('Expand')} onClick={() => setBig(!large)}><Ic d={large ? CLOSE : EXPAND} /></button>
      </figcaption>
      <Board wheelPans={large}>
        {/* ponytail: a sketch with its own fixed colours (written before the variables) is inverted for dark */}
        <iframe sandbox="" srcDoc={doc} title={title} style={themed && dark && !html.includes('var(--') ? { filter: 'invert(1) hue-rotate(180deg)' } : undefined} />
      </Board>
    </figure>
  )
  return (
    <>
      {frame(false)}
      {big && <div className="rbig" onMouseDown={(e) => e.target === e.currentTarget && setBig(false)}>{frame(true)}</div>}
    </>
  )
}

/**
 * Zoom and pan like a whiteboard: pinch or ⌘-scroll zooms at the pointer, dragging pans (scrolling too, when `wheelPans`:
 * inline, scrolling moves the page), and − % + sit in the corner, the % going back to 100. Keys + − 0 once it's clicked.
 */
function Board({ children, wheelPans }: { children: ReactNode; wheelPans: boolean }) {
  const [v, setV] = useState<View>({ x: 0, y: 0, k: 1 })
  const [grab, setGrab] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const zoom = (f: number) => setV((o) => zoomAt(o, o.k * f, box.current!.clientWidth / 2, box.current!.clientHeight / 2))
  const reset = () => setV({ x: 0, y: 0, k: 1 })
  useEffect(() => {
    const el = box.current!
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) { // a trackpad pinch comes as ctrl + scroll
        e.preventDefault()
        const r = el.getBoundingClientRect()
        setV((o) => zoomAt(o, o.k * Math.exp(-e.deltaY / 100), e.clientX - r.left, e.clientY - r.top))
      } else if (wheelPans) {
        e.preventDefault()
        setV((o) => ({ ...o, x: o.x - e.deltaX, y: o.y - e.deltaY }))
      }
    }
    el.addEventListener('wheel', wheel, { passive: false }) // passive listeners can't stop the page scrolling
    return () => el.removeEventListener('wheel', wheel)
  }, [wheelPans])
  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button > 1) return
    const el = e.currentTarget
    const from = { x: e.clientX - v.x, y: e.clientY - v.y }
    el.setPointerCapture(e.pointerId)
    setGrab(true)
    el.onpointermove = (m) => setV((o) => ({ ...o, x: m.clientX - from.x, y: m.clientY - from.y }))
    el.onpointerup = () => ((el.onpointermove = el.onpointerup = null), setGrab(false))
  }
  const key = (e: ReactKeyboardEvent) => {
    if (hot(e, 'boardIn') || hot(e, 'boardPlus')) zoom(1.25)
    else if (hot(e, 'boardOut')) zoom(1 / 1.25)
    else if (hot(e, 'boardReset')) reset()
    else return
    e.preventDefault()
  }
  return (
    <div className="board" ref={box} tabIndex={0} onKeyDown={key}>
      <div className="bview" style={{ transform: `translate(${v.x}px, ${v.y}px) scale(${v.k})` }}>{children}</div>
      {/* over the frame, which would keep the scrolls and drags to itself */}
      <div className={`bshield${grab ? ' grab' : ''}`} onPointerDown={drag} />
      <div className="bzoom">
        <button aria-label={t('Zoom out')} title={t('Zoom out')} onClick={() => zoom(1 / 1.25)}><Ic d="M5 12h14" /></button>
        <button title={t('Back to 100%')} onClick={reset}>{Math.round(v.k * 100)}%</button>
        <button aria-label={t('Zoom in')} title={t('Zoom in')} onClick={() => zoom(1.25)}><Ic d="M12 5v14M5 12h14" /></button>
      </div>
    </div>
  )
}

/** The editor's colours for a file's hunks, once it's open and near the view; null until then (plain text shows). */
function useColors(f: DiffFile, on: boolean, el: RefObject<HTMLElement | null>): (string[] | null)[] | null {
  const [made, setMade] = useState<{ f: DiffFile; html: (string[] | null)[] } | null>(null) // with the diff they were made from
  const [near, setNear] = useState(false) // within a few screens of the scrolled view, once
  useEffect(() => {
    if (!on || near || !el.current) return
    let root = el.current.parentElement // the scroller: past its edge a viewport margin doesn't reach
    while (root && !/auto|scroll/.test(getComputedStyle(root).overflowY)) root = root.parentElement
    const io = new IntersectionObserver((es) => void (es.some((e) => e.isIntersecting) && setNear(true)), { root, rootMargin: '1500px 0px' })
    io.observe(el.current)
    return () => io.disconnect()
  }, [on, near])
  useEffect(() => {
    if (!on || !near || f.binary || made?.f === f) return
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
  }, [f, on, near])
  return made?.f === f ? made.html : null // a reloaded diff shows plain until its own colours are ready
}

const STATUS = () => ({ added: t('added'), deleted: t('deleted'), renamed: t('renamed'), modified: '' })
/** A file's hunks, unified, with both sides' line numbers; long ones start folded. ponytail: no virtualization, offscreen cards skip layout (content-visibility) and colours */
/**
 * `only`: the spot-checks to show (a guide step's), else all the guide's in this file. No `onTick`: a file the PR doesn't
 * change, so no Reviewed tick and no comments (GitHub takes them only on the PR's files). `excerpt`: only the checks'
 * sections, with 2 lines around each. `commit`: a file of one commit's diff, commented on its new side only (GitHub reads
 * the old side against the PR's base, not the commit's parent).
 */
function FileDiff({ f: raw, done, onTick, onClose, focus, only, excerpt: cut, commit }: { f: DiffFile; done?: boolean; onTick?: (on: boolean) => void; onClose?: () => void; focus?: boolean; only?: Check[]; excerpt?: boolean; commit?: boolean }) {
  const size = raw.hunks.reduce((n, h) => n + h.lines.length, 0)
  const [open, setOpen] = useState(cut || size <= 400)
  useEffect(() => void (focus && setOpen(true)), [focus])
  const cm = useContext(Lines)
  // the guide's spot-checks in this file, under their lines: the new side, or the old one of a deleted file
  const at = (l: DiffLine) => (raw.status === 'deleted' ? l.old : l.k === '-' ? undefined : l.new)
  const checks = (only ?? cm?.checks ?? []).filter((c) => findFile([raw], c.file))
  const shown = (x: DiffFile) => new Set(x.hunks.flatMap((h) => h.lines.map(at)))
  const inRaw = shown(raw)
  const missing = raw.status !== 'deleted' && !raw.binary && checks.some((c) => span(c).some((l) => !inRaw.has(l))) // on lines the diff doesn't show
  const [more, setMore] = useState<number[]>([]) // unmodified lines (new side) the reader unfolded
  const [text, setText] = useState<{ of: DiffFile; text: string } | null>(null)
  useEffect(() => {
    if (!(missing || more.length) || !open || !cm || text?.of === raw) return
    let live = true
    cm.fileAt(raw.path).then((x) => live && setText({ of: raw, text: x }), () => live && setText({ of: raw, text: '' }))
    return () => void (live = false)
  }, [missing, more.length > 0, open, raw])
  const f = useMemo(() => {
    const x = text?.of === raw ? withLines(raw, [...checks.flatMap(span), ...more], text.text) : raw
    return cut ? excerpt(x, checks.flatMap((c): [number, number][] => (c.line ? [[c.line - 2, last(c) + 2]] : []))) : x
  }, [text, raw, cut, more])
  const inF = f === raw ? inRaw : shown(f)
  const loading = missing && text?.of !== raw
  const loose = checks.filter((c) => !c.line || (!inF.has(c.line) && !loading)) // no line, or one past the file's end
  // the agent's comments, only in the Diff tab and on the PR's files: under a line GitHub takes comments on, else at the top
  const sugs = !only && onTick ? (cm?.sg.list ?? []).filter((x) => x.path === raw.path) : []
  const commentable = new Set(raw.hunks.flatMap((h) => h.lines.flatMap((l) => (l.k === '-' ? [] : [l.new!]))))
  const offDiff = sugs.filter((x) => !commentable.has(x.line))
  const onFile = cm && onTick ? cm.drafts.flatMap((c, i) => (c.file && c.sha === cm.sha && c.path === raw.path ? [{ c, i }] : [])) : [] // yours on the file as a whole, waiting for the review
  useEffect(() => void (sugs.some((x) => x.key === cm?.sg.focus) && setOpen(true)), [cm?.sg.focus])
  const card = useRef<HTMLDivElement>(null)
  const html = useColors(f, open, card)
  const [name, dir] = split(f.path)
  /** The new side's lines a..b as the diff shows them, for a question about them. */
  const codeOf = (a: number, b: number) => f.hunks.flatMap((h) => h.lines).filter((l) => l.k !== '-' && l.new! >= a && l.new! <= b).map((l) => l.k + l.text).join('\n')
  const note = (c: Check, unchanged: boolean, line?: number, ctx?: boolean) => (
    <div className={`gnote${c.priority === undefined ? '' : ` p${c.priority}`}`}>
      <header>
        {c.priority === undefined ? <Ic d={LOOK} /> : <Prio p={c.priority} />}
        <b>{c.title ?? t('Spot-check')}</b>
        <small>{[c.title && (c.priority === undefined ? t('spot-check') : t('issue')), unchanged && t('unchanged line'), !line && c.line && `${t('line')} ${c.line}`].filter(Boolean).join(' · ')}</small>
        <span className="grow" />
        {cm && c.line && <button className="btn ghost sm" title={t('Ask about this spot-check')} onClick={() => cm.ask({ path: f.path, from: c.line!, to: last(c), text: codeOf(c.line!, last(c)), note: `${c.priority === undefined ? 'spot-check' : `P${c.priority} issue`}${c.title ? ` "${c.title}"` : ''}: ${plain(c.claim)}` })}><Ic d={LOOK} />{t('Ask')}</button>}
        {cm && onTick && line && !ctx && <button className="btn ghost sm" onClick={() => setForm({ side: 'RIGHT', line })}><Ic d={CHAT} />{t('Comment')}</button>}
        {cm && c.priority !== undefined && c.title && why !== c && <button className="btn ghost sm" title={t('Later guides and reviews of this repo learn from why')} onClick={() => setWhy(c)}><Ic d={CLOSE} />{t('Dismiss')}</button>}
      </header>
      <p>{inline(c.claim)}</p>
      {cm && <ContextFrom ctx={c.ctx} sources={cm.sources} />}
      {cm && why === c && <WhyForm onCancel={() => setWhy(null)} onDismiss={(x) => (setWhy(null), cm.drop(c, x))} />}
    </div>
  )
  const [why, setWhy] = useState<Check | null>(null) // the issue being dismissed, asking why
  const [form, setForm] = useState<{ side: Side; line: number; start?: number; edit?: Drafts[number] } | null>(null) // edit: the draft itself, as the list's indexes shift when another is deleted
  // dragging from a line's + over others on its side picks lines for one comment, like GitHub's
  const [sel, setSel] = useState<{ side: Side; from: number; to: number } | null>(null)
  const dragged = useRef(sel)
  dragged.current = sel
  const pick = (side: Side, line: number) => {
    setSel({ side, from: line, to: line })
    addEventListener('pointerup', () => {
      const s = dragged.current
      setSel(null)
      if (s) setForm({ side: s.side, line: Math.max(s.from, s.to), ...(s.from !== s.to ? { start: Math.min(s.from, s.to) } : {}) })
    }, { once: true })
  }
  const range = sel ? { side: sel.side, a: Math.min(sel.from, sel.to), b: Math.max(sel.from, sel.to) } : form?.start ? { side: form.side, a: form.start, b: form.line } : null
  const on = (c: LineComment, side: Side, line: number) => c.path === f.path && c.side === side && c.line === line
  /** Under a line: its comments on GitHub, yours waiting for the review, and the box to write one. */
  const thread = (side: Side, line?: number) => {
    if (!cm || !(onTick || commit) || !line) return null
    const posted = cm.posted.filter((c) => on(c, side, line))
    const mine = cm.drafts.flatMap((c, i) => (c.sha === cm.sha && !c.file && on(c, side, line) ? [{ c, i }] : []))
    const edit = form?.edit ? cm.drafts.indexOf(form.edit) : undefined
    const here = form && form.side === side && form.line === line && edit !== -1 ? form : null // -1: the draft was deleted meanwhile
    if (!posted.length && !mine.length && !here) return null
    const close = () => setForm(null)
    return (
      <tr className="cmt">
        <td colSpan={4}>
          <div className="cthread">
            {posted.map((c) => <Note key={c.id} who={c.author} at={c.at} body={c.body} from={c.startLine} to={c.line} />)}
            {mine.map(({ c, i }) => (i === edit ? null : <Note key={`d${i}`} body={c.body} from={c.startLine} to={c.line} onEdit={() => setForm({ side, line, start: c.startLine, edit: c })} onDelete={() => cm.put((ds) => ds.filter((_, j) => j !== i))} />))}
            {here && (
              <CommentForm start={edit === undefined ? '' : (cm.drafts[edit]?.body ?? '')} label={edit !== undefined ? t('Update comment') : cm.drafts.length ? t('Add review comment') : t('Start a review')}
                onCancel={close}
                onDraft={(body) => (cm.put((ds) => (edit === undefined ? [...ds, { path: f.path, line, side, body, sha: cm.sha, ...(here.start ? { startLine: here.start } : {}) }] : ds.map((x, j) => (j === edit ? { ...x, body } : x)))), close())}
                onSend={async (body) => (await cm.send({ path: f.path, line, side, body, ...((here.edit?.startLine ?? here.start) ? { startLine: here.edit?.startLine ?? here.start } : {}) }), edit !== undefined && cm.put((ds) => ds.filter((_, j) => j !== edit)), close())} />
            )}
          </div>
        </td>
      </tr>
    )
  }
  return (
    <div ref={card} className={`dcard${open ? ' open' : ''}`} data-path={f.path}>
      <div className="dhead">
        <button className="pa" aria-expanded={open} aria-label={open ? t('Fold') : t('Unfold')} onClick={() => setOpen(!open)}><Ic d={open ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} /></button>
        <FileIcon name={name} /><b>{name}</b><span className="dir" title={f.path}>{dir}</span><span className="grow" />
        {f.status !== 'modified' && <span className="st">{STATUS()[f.status]}</span>}
        <Nums a={f.additions} d={f.deletions} />
        {onTick ? <label><input type="checkbox" checked={done} onChange={(e) => onTick(e.target.checked)} /> {t('Reviewed')}</label> : !commit && <span className="st">{t('unchanged')}</span>}
        {cm?.beside && f.status !== 'deleted' && <button className="btn ghost sm" onClick={() => cm.beside!(f.path)}><Ic d={SPLIT} />{t('Open in Code')}</button>}
        {onClose && <button className="pa" title={t('Close')} aria-label={t('Close')} onClick={onClose}><Ic d={CLOSE} /></button>}
      </div>
      {open && (loose.length > 0 || offDiff.length > 0 || onFile.length > 0) && <div className="gloose">{loose.map((c, i) => <Fragment key={i}>{note(c, false)}</Fragment>)}{onFile.map(({ c, i }) => <Note key={`f${i}`} body={c.body} onDelete={() => cm!.put((ds) => ds.filter((_, j) => j !== i))} />)}{offDiff.map((x) => <SuggestionCard key={x.key} s={x} onLine={false} />)}</div>}
      {open && !(loading && !f.hunks.length) && (f.binary || !f.hunks.length ? (
        <p className="dnote">{f.binary ? t('A binary file.') : f.status === 'renamed' ? t('Renamed from {from}, unchanged.', { from: f.from ?? '' }) : t('Nothing to show.')}</p>
      ) : (
        <div className="dscroll">
          <table className="dt">
            <tbody>
              {f.hunks.map((h, hi) => {
                const prev = f.hunks[hi - 1]
                const gap = cut ? 0 : h.oldStart - (prev ? prev.oldStart + prev.oldCount : 1) // an excerpt skips changed lines too
                return (
                  <Fragment key={hi}>
                    {(gap > 0 || (cut && (h.header || hi > 0))) && (
                      <tr className="fold">
                        <td colSpan={4}>
                          {gap > 0 && (cm ? <button onClick={() => setMore((m) => [...m, ...Array.from({ length: gap }, (_, i) => h.newStart - gap + i)])}>{t('{n} unmodified lines', { n: gap })}</button> : t('{n} unmodified lines', { n: gap }))}
                          {h.header && <code>{h.header}</code>}
                        </td>
                      </tr>
                    )}
                    {h.lines.map((l, li) => {
                      const [side, line] = l.k === '-' ? (['LEFT', l.old] as const) : (['RIGHT', l.new] as const) // a removed line is on the old side
                      const p = at(l)
                      const spots = checks.filter((c) => c.line && last(c) === p) // under the section's last line, like GitHub's multi-line comments
                      const toCode = cm?.beside && raw.status !== 'deleted' && l.k !== '-' ? () => cm.beside!(f.path, l.new) : undefined
                      return (
                        <Fragment key={li}>
                          <tr className={[l.k === '+' ? 'add' : l.k === '-' ? 'del' : '', p && checks.some((c) => c.line && p >= c.line && p <= last(c)) ? 'hl' : '', range && line && !l.ctx && range.side === side && line >= range.a && line <= range.b ? 'sel' : ''].join(' ').trim() || undefined} data-ln={l.new} data-old={l.old}
                            onPointerEnter={sel && line && !l.ctx && sel.side === side ? () => setSel({ ...sel, to: line }) : undefined}>
                            <td className="no" onClick={toCode}>{l.old}</td>
                            <td className="no" onClick={toCode}>{l.new}</td>
                            <td className="sg">
                              {l.k === ' ' ? '' : l.k}
                              {toCode && <button className="go2" onClick={toCode}><Ic d={SPLIT} />{cm!.inCode ? t('In Code') : t('Code beside')}</button>}
                              {cm && (onTick || (commit && side === 'RIGHT')) && line && !l.ctx && <button className="addc" title={t('Comment on this line, or drag over more')} aria-label={t('Comment on this line')} onPointerDown={(e) => e.button === 0 && (e.preventDefault(), pick(side, line))} onClick={(e) => e.detail === 0 && setForm({ side, line })}><Ic d="M12 5v14M5 12h14" /></button>}
                            </td>
                            {html?.[hi] ? <td className="cd" dangerouslySetInnerHTML={{ __html: html[hi]![li] }} /> : <td className="cd">{l.text}</td>}
                          </tr>
                          {spots.map((c, ci) => <tr key={`s${ci}`} className="gn"><td colSpan={4}>{note(c, l.k === ' ', raw.status === 'deleted' ? undefined : line, l.ctx)}</td></tr>)}
                          {l.k !== '-' && !l.ctx && sugs.filter((x) => x.line === l.new).map((x) => <tr key={x.key} className="gn"><td colSpan={4}><SuggestionCard s={x} onLine /></td></tr>)}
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

/** A line comment the agent suggests: yours once accepted (as it is, or edited first), gone once dismissed. onLine: GitHub takes a comment there. */
function SuggestionCard({ s, onLine }: { s: Sug; onLine: boolean }) {
  const cm = useContext(Lines)!
  const sg = cm.sg
  const el = useRef<HTMLDivElement>(null)
  const on = sg.focus === s.key
  useEffect(() => void (on && el.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })), [on])
  const can = !sg.outdated
  return (
    <div ref={el} className={`sgc${s.priority === undefined ? '' : ` p${s.priority}`}${on ? ' on' : ''}${sg.outdated ? ' old' : ''}`} onClick={() => sg.pick(s.key)}>
      <header>
        <span className="sglogo">{sg.logo}</span>
        {s.priority !== undefined && <Prio p={s.priority} />}
        <b>{s.title}</b>
        {s.against && <span className="sgagainst" title={t('You dismissed this kind before. Dismiss it again and it never comes back.')}>{t('Against your rule')}</span>}
        <span className="grow" />
        <small>{sg.outdated ? t('outdated') : onLine ? t('suggestion') : t('line {n}, outside the diff', { n: s.line })}</small>
      </header>
      {sg.editing === s.key ? (
        <CommentForm start={asComment(s, !onLine)} label={t('Add review comment')} onCancel={() => sg.edit(undefined)} onDraft={(body) => sg.accept([s], body)}
          onSend={async (body) => (await cm.send({ path: s.path, line: s.line, side: 'RIGHT', body, ...(onLine ? {} : { file: true }) }), sg.sent(s, body))} />
      ) : sg.why === s.key ? (
        <>
          <Md text={s.body} />
          <WhyForm onCancel={() => sg.ask(undefined)} onDismiss={(why) => sg.dismiss([s], why)} />
        </>
      ) : (
        <>
          <Md text={s.body} />
          <ContextFrom ctx={s.ctx} sources={sg.sources} />
          <footer>
            <button className="btn sm ok" disabled={!can} title={!can ? t('Written for an older commit: review again') : onLine ? undefined : t('Goes on the file, naming the line: GitHub takes line comments only on lines the diff shows')} onClick={() => sg.accept([s])}><Ic d={CHECK} />{t('Accept')}<kbd>a</kbd></button>
            <button className="btn ghost sm" disabled={!can} onClick={() => sg.edit(s.key)}><Ic d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" />{t('Edit')}<kbd>e</kbd></button>
            <button className="btn ghost sm" onClick={() => sg.ask(s.key)}><Ic d={CLOSE} />{t('Dismiss')}<kbd>d</kbd></button>
          </footer>
        </>
      )}
    </div>
  )
}

/** Why a suggestion is dismissed, optional: the agent's later reviews of the repo learn from it. */
function WhyForm({ onCancel, onDismiss }: { onCancel: () => void; onDismiss: (why: string) => void }) {
  const [text, setText] = useState('')
  return (
    <div className="cform">
      <textarea autoFocus rows={2} value={text} placeholder={t('Why not? Optional: later reviews of this repo learn from it, like: we validate this at the API layer')} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => (e.key === 'Escape' ? onCancel() : e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (e.preventDefault(), onDismiss(text)))} />
      <div className="racts">
        <button className="btn ghost" onClick={onCancel}>{t('Cancel')}</button>
        <span className="grow" />
        <button className="btn go" onClick={() => onDismiss(text)}><Ic d={CLOSE} />{t('Dismiss')}</button>
      </div>
    </div>
  )
}

/** A line comment: someone's on GitHub, or yours waiting for the review. */
function Note({ who, at, body, from, to, onEdit, onDelete }: { who?: string; at?: number; body: string; from?: number; to?: number; onEdit?: () => void; onDelete?: () => void }) {
  return (
    <div className="cnote">
      <header>
        {who && <Avatar login={who} size={20} />}
        <b>{who ?? t('You')}</b>
        {at ? <span title={new Date(at).toLocaleString(dateLocale())}>{ago(at)}</span> : <span className="chip">{t('Pending')}</span>}
        {from && to && from < to && <span>{t('lines {a} to {b}', { a: from, b: to })}</span>}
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
        onKeyDown={(e) => (e.key === 'Escape' ? onCancel() : hot(e, 'confirm') && body && onDraft(body))} />
      <div className="racts">
        <button className="btn ghost" onClick={onCancel}>{t('Cancel')}</button>
        <span className="grow" />
        <button className="btn" disabled={!body || busy} onClick={send}>{busy ? t('Sending…') : t('Add single comment')}</button>
        <button className="btn go" disabled={!body || busy} onClick={() => onDraft(body)}>{label}</button>
      </div>
    </div>
  )
}

function DiffTab({ repo, n, commits, files: all, st, tick, go, jump }: { repo: string; n: number; commits: PrDetail['commits']; files: DiffFile[]; st: ReviewState; tick: Tick; go: Go; jump?: string }) {
  const [hide, setHide] = useState(false)
  // one commit on its own: comments drafted there go on that commit
  const [sha, setSha] = useState('')
  const [one, setOne] = useState<{ sha: string; files?: DiffFile[]; err?: string }>()
  useEffect(() => {
    if (!sha) return
    let live = true
    setOne({ sha })
    call('prs:commitDiff', repo, n, sha).then((x) => live && setOne({ sha, files: parseDiff(x) }), (e) => live && setOne({ sha, err: errText(e) }))
    return () => void (live = false)
  }, [sha])
  const files = sha ? (one?.sha === sha && one.files) || [] : all
  const done = (f: DiffFile) => !!st.done[fileKey(f)]
  const cm = useContext(Lines)
  const sg = cm?.sg
  // ponytail: comments already on GitHub show in All changes only, they'd need their original commit and line here
  const onCommit = cm && { ...cm, sha, posted: [], checks: [], send: (c: LineComment) => cm.send(c, sha), fileAt: (path: string) => call('prs:file', repo, n, sha, path) }
  // in the diff's order, so n goes down the page
  const order = new Map(files.map((f, i) => [f.path, i]))
  const list = [...(sg?.list ?? [])].sort((a, b) => (order.get(a.path) ?? 1e9) - (order.get(b.path) ?? 1e9) || a.line - b.line)
  const step = (by: number) => {
    if (!sg || !list.length) return
    const i = list.findIndex((x) => x.key === sg.focus)
    sg.pick(list[i < 0 ? (by > 0 ? 0 : list.length - 1) : (i + by + list.length) % list.length].key)
  }
  const now = list.find((x) => x.key === sg?.focus)
  const accepts = list // off the diff: on the file, naming the line
  /** After a, d: the next one, or none left. */
  const after = (x: Sug) => { const rest = list.filter((y) => y !== x); sg!.pick(rest[Math.min(list.indexOf(x), rest.length - 1)]?.key) }
  const visible = useVisible()
  useEffect(() => {
    if (!sg || sha || !visible) return
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, [contenteditable]')) return
      if (hot(e, 'nextSuggestion') || hot(e, 'prevSuggestion')) step(hot(e, 'nextSuggestion') ? 1 : -1)
      else if (now && !sg.outdated && accepts.includes(now) && hot(e, 'accept')) (sg.accept([now]), after(now))
      else if (now && !sg.outdated && accepts.includes(now) && hot(e, 'edit')) sg.edit(now.key)
      else if (now && hot(e, 'discuss')) sg.ask(now.key)
      else return
      e.preventDefault()
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  })
  const per = (f: DiffFile) => list.filter((x) => x.path === f.path).length
  return (
    <div className="rdiff">
      <nav>
        {commits.length > 1 && (
          <select className="rdcommit" aria-label={t('Which commits to show')} value={sha} onChange={(e) => setSha(e.target.value)}>
            <option value="">{t('All changes')}</option>
            {[...commits].reverse().map((c) => <option key={c.sha} value={c.sha}>{`${c.sha.slice(0, 7)} ${c.title}${c.author ? ` · ${c.author}` : ''} · ${ago(c.at)}`}</option>)}
          </select>
        )}
        {!sha && <div className="rdtop"><span>{t('{done} of {n} reviewed', { done: files.filter(done).length, n: files.length })}</span><label><input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} /> {t('Hide reviewed')}</label></div>}
        {files.map((f) => (
          <div key={f.path} className={`dl${!sha && done(f) ? ' rv' : ''}`} aria-selected={jump === f.path}>
            {!sha && <input type="checkbox" checked={done(f)} aria-label={t('Reviewed')} onChange={(e) => tick(fileKey(f), e.target.checked)} />}
            <button title={f.path} onClick={() => go(f.path)}><b>{split(f.path)[0]}</b> <span className="dir">{split(f.path)[1]}</span></button>
            {per(f) > 0 && <span className="sgn" title={t('Suggestions from the agent')}>{per(f)}</span>}
            <Nums a={f.additions} d={f.deletions} />
          </div>
        ))}
      </nav>
      <div className="rdcards">
        {sha ? (
          <>
            <div className="sgbar">
              <b>{t('Commit {sha}', { sha: sha.slice(0, 7) })}</b>
              <small>{one?.err ?? (one?.files ? t('Comments go on this commit; tick files in All changes') : t('Loading…'))}</small>
              <span className="grow" />
              <button className="btn sm" onClick={() => setSha('')}>{t('All changes')}</button>
            </div>
            <Lines.Provider value={onCommit}>{files.map((f) => <FileDiff key={f.path} f={f} focus={jump === f.path} only={[]} commit />)}</Lines.Provider>
          </>
        ) : <>
        {sg && (sg.running || st.suggested) && (
          <div className="sgbar">
            {sg.running ? <span className="sgspin" /> : <span className="sglogo">{sg.logo}</span>}
            <b>{sg.running ? t('Reviewing') : list.length === 1 ? t('1 suggestion') : t('{n} suggestions', { n: list.length })}</b>
            <small>{sg.running ? t('{n} found so far', { n: list.length }) : sg.outdated ? t('New commits since this review') : list.length ? t('n and N go through them') : t('All handled')}</small>
            <span className="grow" />
            {list.length > 0 && <>
              <button className="btn ghost sm" title={t('Previous ({key})', { key: hint('prevSuggestion') || '—' })} aria-label={t('Previous ({key})', { key: hint('prevSuggestion') || '—' })} onClick={() => step(-1)}><Ic d="M18 15l-6-6-6 6" /></button>
              <button className="btn ghost sm" title={t('Next ({key})', { key: hint('nextSuggestion') || '—' })} aria-label={t('Next ({key})', { key: hint('nextSuggestion') || '—' })} onClick={() => step(1)}><Ic d="M6 9l6 6 6-6" /></button>
              <button className="btn sm" onClick={() => sg.dismiss(list)}><Ic d={CLOSE} />{t('Dismiss all')}</button>
              {!sg.outdated && accepts.length > 0 && <button className="btn sm ok" onClick={() => sg.accept(accepts)}><Ic d={CHECK} />{t('Accept all')}</button>}
            </>}
            {sg.outdated && !sg.running && <button className="btn sm" onClick={sg.rerun}><Ic d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />{t('Review again')}</button>}
          </div>
        )}
        {files.filter((f) => !hide || !done(f) || f.path === jump).map((f) => <FileDiff key={f.path} f={f} done={done(f)} onTick={(on) => tick(fileKey(f), on)} focus={jump === f.path} />)}
        {hide && files.every(done) && <p className="sempty">{t('Every file is reviewed.')}</p>}
        </>}
      </div>
    </div>
  )
}

const PIC = /\.(png|jpe?g|gif|webp)$/i
/** The plan to check by hand, the test chat, and what it kept as evidence; testing starts from the slide-over at the top. */
function TestTab({ repo, g, st, tick, pid, number, canRun, busy, model, setModel, run }: {
  repo: string; g?: ReviewGuide; st: ReviewState; tick: Tick; pid?: string; number: number; canRun: boolean; busy: boolean
  model: ModelChoice | null; setModel: (m: ModelChoice) => void; run: (mode: TestMode) => void
}) {
  const id = st.testChatId
  const chat = useApp((s) => (id ? s.chats[id] : undefined))
  const project = useApp((s) => s.projects.find((p) => p.id === pid)?.name)
  useEffect(() => void (id && loadChat(id)), [id])
  const manual = g?.tests.manual ?? []
  const [drawer, setDrawer] = useState(false)
  // screenshots and logs the agent keeps under pr-N-test/ in Artifacts; again when a turn ends
  const [evidence, setEvidence] = useState<string[]>([])
  useEffect(() => {
    if (pid) call('chats:out', pid).then((fs) => setEvidence(fs.map((f) => f.name).filter((x) => x.startsWith(`pr-${number}-test/`))), () => {})
  }, [pid, number, id, chat?.busy])
  const open = (name: string) => pid && call('chats:openOut', pid, name)
  return (
    <div className="rtest">
      <div className="rtbar">
        <div><b>{t('Test')}</b><small>{chat?.busy ? t('The test chat is working.') : chat ? t('Tested in a chat with {model}.', { model: modelLabel(chat.meta.model) }) : t('Builds and runs the PR in its checkout. It doesn’t change the PR’s code or push.')}</small></div>
        <button className="ib go" style={{ ['--c' as any]: 'var(--claude)' }} disabled={!canRun || !!chat?.busy} title={chat?.busy ? t('The test chat is still working.') : undefined} onClick={() => setDrawer(true)}><Ic d="M7 5l12 7-12 7z" />{busy ? t('Checking out…') : id ? t('Test again') : t('Test with an agent')}</button>
        {chat && !chat.busy && (
          <button className="btn" title={t('Work on what the test found, on the PR’s branch in a worktree of its own')}
            onClick={() => confirmDlg({ title: t('Check PR #{n} out and work on it in {name}?', { n: number, name: project ?? repo }), body: t('On a worktree of its own, so your folder and its changes stay as they are. A new session opens there with the test’s report and screenshots.'), yes: t('Follow up'), onYes: () => followUpPr(repo, number) })}>
            <Ic d={CHAT} />{t('Follow up')}
          </button>
        )}
      </div>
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
        {evidence.length > 0 && (
          <>
            <h6>{t('Evidence')} <small>{evidence.length}</small></h6>
            <div className="revid">
              {evidence.map((f) => {
                const name = f.slice(f.indexOf('/') + 1)
                return PIC.test(f)
                  ? <button key={f} className="pic" title={name} onClick={() => open(f)}><img src={`tg-asset://out/${pid}/${encodeURIComponent(f)}`} alt={name} /><span>{name}</span></button>
                  : <button key={f} className="doc" title={name} onClick={() => open(f)}><FileIcon name={name} /><span>{name}</span></button>
              })}
            </div>
          </>
        )}
      </div>
      {id && chat ? (
        <section className="pane focus wrun">
          <header className="ph"><b>{chat.meta.title}</b><span className="pmeta">{modelLabel(chat.meta.model)}</span></header>
          <ChatPane pid={chat.meta.projectId} chatId={id} focused />
        </section>
      ) : (
        <div className="rempty"><p>{t('The test chat shows here.')}</p></div>
      )}
      {drawer && <TestDrawer model={model} setModel={setModel} canRun={canRun} onClose={() => setDrawer(false)} run={run} />}
    </div>
  )
}

/** Slides in from the right: the agent, and whether you test together or it tests alone. */
function TestDrawer({ model, setModel, canRun, run, onClose }: { model: ModelChoice | null; setModel: (m: ModelChoice) => void; canRun: boolean; run: (mode: TestMode) => void; onClose: () => void }) {
  const [mode, setMode] = useState<TestMode>('alone')
  const box = useRef<HTMLElement>(null)
  useEffect(() => {
    box.current?.focus()
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [])
  const MODES: [TestMode, string, string, string][] = [
    ['alone', t('Agent tests alone'), t('It runs the test plan by itself and comes back with a report: what passed and what failed, with screenshots and logs as evidence.'), 'M7 5l12 7-12 7z'],
    ['together', t('Test together'), t('A chat in the checkout where you lead: it gets the PR running, then checks what you ask and keeps screenshots and logs of it.'), CHAT],
  ]
  return (
    <div className="rdrawer" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside ref={box} role="dialog" aria-modal="true" aria-label={t('Test with an agent')} tabIndex={-1}>
        <header><b>{t('Test with an agent')}</b><button className="pa" aria-label={t('Close')} onClick={onClose}><Ic d="M6 6l12 12M18 6L6 18" /></button></header>
        <p>{t('In the PR’s checkout. It doesn’t change the PR’s code or push.')}</p>
        <h6>{t('Agent')}</h6>
        <ModelButton model={model} setModel={setModel} />
        <h6>{t('How')}</h6>
        <div className="tmodes" role="radiogroup">
          {MODES.map(([k, label, text, icon]) => (
            <button key={k} role="radio" aria-checked={mode === k} onClick={() => setMode(k)}><Ic d={icon} /><span><b>{label}</b><small>{text}</small></span></button>
          ))}
        </div>
        <footer>
          <button className="btn ghost" onClick={onClose}>{t('Cancel')}</button>
          <button className="btn go" disabled={!canRun || !model} onClick={() => (run(mode), onClose())}>{t('Start testing')}</button>
        </footer>
      </aside>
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
      void refreshPrs(true)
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
