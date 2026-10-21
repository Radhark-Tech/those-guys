import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, set, get, acct, shown, toast, defaultModel } from '../state/store'
import { chatWithDraft, openMeeting, openProject, refreshMeetings, refreshTasks, revealChat } from '../state/actions'
import { menuAt, popAt, closePop, confirmDlg, NewButton, useUi, type MenuItem } from '../ui'
import { call, errText } from '../api'
import { Icon, CHECK, dueGroup, dueText, stored, keep, focusSoon } from '../meetings/Meetings'
import { tint, hm } from '../meetings/Calendar'
import { bubbles, lineAt, type Bubble } from '../meetings/bubbles'
import { isFresh } from './fresh'
import { branchFor, fold, type Meeting, type ModelChoice, type Provider, type Task, type TaskMark } from '../../shared/types'
import { t, dateLocale } from '../../shared/i18n'

type View = 'today' | 'all' | 'over' | 'agent' | 'done'
type Scope = { view: View } | { source: Task['source']; site?: string } | { pid: string } // pid '': no project yet; site: one Jira's
type Group = 'due' | 'source' | 'project' | 'status'
type Layout = 'list' | 'board'
type Patch = { [K in keyof TaskMark]?: TaskMark[K] | null }
const SCOPE_KEY = 'tg.tasksScope'
const GROUP_KEY = 'tg.tasksGroup'
const LAYOUT_KEY = 'tg.tasksLayout'
const Q_KEY = 'tg.tasksQ'
const PID_KEY = 'tg.taskPid' // the project each label's work last started in
const LINEAR_KEY = 'tg.tasksLinear' // Linear among the sources: off till asked for (⌘K), or connected

const MIC = 'M9 3h6v11H9zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21'
const JIRA = 'M12 3l9 9-9 9-9-9z'
const LINEAR = 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM5.6 18.4L18.4 5.6'
const DOT = 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8'
const BRANCH = 'M6 3v12M18 9a3 3 0 1 0 0-6a3 3 0 1 0 0 6zM6 21a3 3 0 1 0 0-6a3 3 0 1 0 0 6zM18 9a9 9 0 0 1-9 9'
const CLOCK = 'M12 3.5a8.5 8.5 0 1 0 0 17a8.5 8.5 0 1 0 0-17zM12 7.5V12l3 2'
const X = 'M18 6L6 18M6 6l12 12'
const PLAY = 'M8 5.5v13l10-6.5z'
const BOT = 'M5 8h14v11H5zM12 4v4M9 13h.01M15 13h.01'
const SRC: Record<Task['source'], string> = { meeting: MIC, local: DOT, jira: JIRA, linear: LINEAR }
const TRACKER = { jira: 'Jira', linear: 'Linear' }

const today = () => new Date().toDateString()
const initials = (s: string) => s.split(/[\s,]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('')
const Kbd = ({ k }: { k: string }) => <kbd>{k}</kbd>

/** The agent's model: the default one if it's that agent's, else that agent's first. */
function modelFor(p: Provider): ModelChoice | null {
  const d = defaultModel()
  if (d && acct(d.accountId)?.account.provider === p) return d
  const a = get().accounts.find((x) => x.account.provider === p), m = a?.models[0]
  return a && m ? { accountId: a.account.id, model: m.id, effort: m.efforts.includes('high') ? 'high' : m.efforts[0] ?? 'medium' } : null
}

/** What the agent is told: the task, where it came from, the lines around when it was said, and the branch it's on. */
function brief(x: Task, m: Meeting | undefined, lines: Bubble[], branch?: string) {
  return [
    x.text,
    x.ref && `${x.ref} in ${TRACKER[x.source as 'jira']}: ${x.url}`,
    [x.owner && `Owner: ${x.owner}`, x.due && `Due: ${x.due}`].filter(Boolean).join(' · '),
    m && `From the meeting "${shown(m.title)}" (${new Date(m.startedAt).toLocaleDateString('sv-SE')})${x.at ? `, said at ${x.at}` : ''}:`,
    lines.length ? lines.map((b) => `> ${b.who === 'me' ? 'Me' : 'Them'}: ${b.text}`).join('\n') : '',
    m && `Its summary and transcript: ~/those-guys/meetings/${m.id}/summary.md and transcript.md`,
    branch && `You're on the branch ${branch}.`,
  ].filter(Boolean).join('\n\n') + '\n'
}

/** Jira or Linear: a personal token, checked and kept in the Keychain; read only. */
function Connect({ k, onDone }: { k: 'jira' | 'linear'; onDone: () => void }) {
  const [v, setV] = useState({ site: '', email: '', token: '' })
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const go = async () => {
    setBusy(true)
    setErr('')
    try {
      const name = await call('tasks:connect', k, v.token, v.site || undefined, v.email || undefined)
      closePop()
      toast(t('{tracker} connected as {name}.', { tracker: TRACKER[k], name }))
      onDone()
    } catch (e) {
      setErr(errText(e))
    } finally {
      setBusy(false)
    }
  }
  const field = (f: keyof typeof v, ph: string, auto?: boolean) => (
    <input ref={auto ? focusSoon : undefined} type={f === 'token' ? 'password' : 'text'} placeholder={ph} value={v[f]} onChange={(e) => setV({ ...v, [f]: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && go()} />
  )
  return (
    <div className="mslack tkconn">
      <b>{t('Connect {tracker}', { tracker: TRACKER[k] })}</b>
      {k === 'jira' ? (
        <>
          {field('site', 'acme.atlassian.net', true)}
          {field('email', t('Your Atlassian email'))}
          {field('token', t('API token'))}
          <small>{t('Make one at id.atlassian.com → Security → API tokens.')}</small>
        </>
      ) : (
        <>
          {field('token', 'lin_api_…', true)}
          <small>{t('Make one in Linear: Settings → Security & access → Personal API keys.')}</small>
        </>
      )}
      <small>{t('Kept encrypted in your Keychain. Tasks lists the open issues assigned to you and changes nothing there.')}</small>
      <div className="mrow"><button className="btn go" disabled={busy || !v.token.trim()} onClick={go}>{busy ? t('Connecting…') : t('Connect')}</button></div>
      {err && <p className="bad">{err}</p>}
    </div>
  )
}

/** Jira through Atlassian in the browser; the wait and the sites to pick show in the list, as the popover closes when the browser comes up. */
function JiraSignIn({ onGo }: { onGo: () => void }) {
  return (
    <div className="mslack tkconn">
      <b>{t('Connect {tracker}', { tracker: 'Jira' })}</b>
      <small>{t('Opens Atlassian in your browser. To add another account, switch account on Atlassian’s page.')}</small>
      <small>{t('Kept encrypted in your Keychain. Tasks lists the open issues assigned to you and changes nothing there.')}</small>
      <div className="mrow"><button autoFocus className="btn go" onClick={() => (closePop(), onGo())}>{t('Sign in with Atlassian')}</button></div>
    </div>
  )
}

/** ⌘K: the task's commands, typed to filter; ↑↓ and Enter run one. */
function Palette({ items }: { items: MenuItem[] }) {
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const hits = items.filter((x) => typeof x.label === 'string' && fold(x.label).includes(fold(q.trim())))
  const run = (x?: MenuItem) => x && (closePop(), x.onClick?.())
  return (
    <div className="mlabedit tkpal">
      <input ref={focusSoon} value={q} placeholder={t('Type a command')} aria-label={t('Commands')} onChange={(e) => (setQ(e.target.value), setHi(0))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') (e.preventDefault(), setHi((h) => Math.max(0, Math.min(hits.length - 1, h + (e.key === 'ArrowDown' ? 1 : -1)))))
          if (e.key === 'Enter') run(hits[hi])
          if (e.key === 'Escape') closePop()
        }} />
      <div className="mlrows">
        {hits.map((x, i) => <button key={i} className={`mlrow${x.danger ? ' bad' : ''}`} aria-selected={i === hi} onMouseEnter={() => setHi(i)} onClick={() => run(x)}><span>{x.label}</span>{x.kbd && <Kbd k={x.kbd} />}</button>)}
        {!hits.length && <p className="sempty">{t('No command matches.')}</p>}
      </div>
    </div>
  )
}

const keyList = (): [string, [string, string][]][] => [
  [t('Move'), [['j k', t('next / previous')], ['g t', t('Today')], ['g a', t('All open')], ['g o', t('Overdue')], ['g g', t('With an agent')], ['/', t('filter: owner:me is:task label: status: priority: type:')], ['⌘9', t('Tasks from anywhere')]]],
  [t('Task'), [['x', t('done (or undone)')], ['e', t('edit one of your own')], ['c', t('new task')], ['s', t('start, no agent')], ['a', t('hand to Claude')], ['⇧A', t('hand to Codex')], ['↵', t('open its session')]]],
  [t('New from meetings'), [['t', t('keep it')], ['z', t('snooze till the next call')], ['d', t('dismiss')], ['u', t('undo the last one')]]],
  [t('Detail'), [['o', t('open the meeting at that line')], ['⌘K', t('every command for the task')], ['?', t('this sheet')]]],
]
function KeySheet({ onClose }: { onClose: () => void }) {
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dlg tksheet" role="dialog" aria-label={t('Keys in Tasks')} tabIndex={-1} ref={(el) => el?.focus()} onKeyDown={(e) => (e.key === 'Escape' || e.key === '?') && (e.stopPropagation(), onClose())}>
        <h3>{t('Keys in Tasks')} <small>{t('press ? anytime · esc closes')}</small></h3>
        <div className="tkcols">
          {keyList().map(([h, ks]) => (
            <div key={h}><b>{h}</b>{ks.map(([k, what]) => <p key={k}><span>{k.split(' ').map((x) => <Kbd key={x} k={x} />)}</span>{what}</p>)}</div>
          ))}
        </div>
        <pre className="tkcli"><span># {t('your open tasks from a shell or another agent')}</span>{'\n'}$ tg tasks --mine{'\n'}$ tg tasks --json</pre>
      </div>
    </div>
  )
}

/** Tasks: what meetings left you (and what you add), worked from the keyboard; starting one makes its branch and briefs an agent in its project. */
export function TasksView() {
  const own = useApp((s) => s.tasks)
  const meetings = useApp((s) => s.meetings)
  const projects = useApp((s) => s.projects)
  const chats = useApp((s) => s.chats)
  const sel = useApp((s) => s.taskSel)
  const events = useApp((s) => s.cal?.events)
  const [issues, setIssues] = useState<Task[]>([])
  const [errs, setErrs] = useState<Record<string, string>>({})
  const [conn, setConn] = useState<{ jira: { site: string; name: string; who: string }[]; linear: string | null; atlassian: boolean }>({ jira: [], linear: null, atlassian: false })
  const [auth, setAuth] = useState<null | 'wait' | { sites: { id: string; url: string; name: string }[]; on: string[] }>(null) // an Atlassian sign-in
  const loadIssues = () => {
    call('tasks:trackers').then(setConn).catch(() => {})
    call('tasks:issues').then((r) => (setIssues(r.tasks), setErrs(r.errors))).catch(() => {})
  }
  useEffect(() => {
    void refreshTasks().catch((e) => toast(errText(e)))
    if (!get().meetings.length) void refreshMeetings().catch(() => {}) // their names, labels and dates
    loadIssues()
  }, [])
  const [scope, setScopeS] = useState<Scope>(() => stored<Scope>(SCOPE_KEY) ?? { view: 'all' })
  const setScope = (s: Scope) => (setScopeS(s), keep(SCOPE_KEY, s))
  const [group, setGroupS] = useState<Group>(() => stored<Group>(GROUP_KEY) ?? 'due')
  const setGroup = (g: Group) => (setGroupS(g), keep(GROUP_KEY, g))
  const [layout, setLayoutS] = useState<Layout>(() => stored<Layout>(LAYOUT_KEY) ?? 'list')
  const setLayout = (v: Layout) => (setLayoutS(v), keep(LAYOUT_KEY, v))
  const [q, setQS] = useState(() => stored<string>(Q_KEY) ?? 'owner:me')
  const setQ = (v: string) => (setQS(v), keep(Q_KEY, v))
  const [showLinear, setShowLinearS] = useState(() => !!stored<boolean>(LINEAR_KEY))
  const setShowLinear = (v: boolean) => (setShowLinearS(v), keep(LINEAR_KEY, v))
  const [qFocus, setQFocus] = useState(false)
  const [qHi, setQHi] = useState(-1) // ↑↓'s label in the filter's list
  const [adding, setAdding] = useState(false)
  const [doneOpen, setDoneOpen] = useState(false)
  const [sheet, setSheet] = useState(false)
  const qRef = useRef<HTMLInputElement>(null)
  const undo = useRef<(() => void) | null>(null)

  const now = Date.now()
  const all = [...(own ?? []), ...issues].filter((x) => !(x.snooze && x.snooze > now))
  const mOf = (x?: Task) => (x?.id ? meetings.find((m) => m.id === x.id) : undefined)
  const labelOf = (x: Task) => x.label ?? mOf(x)?.label
  const fresh = (x: Task) => isFresh(x, meetings, now)
  const words = q.trim().split(/\s+/).filter(Boolean)
  // field:value in the filter, spaces dropped (status:InProgress); status, priority and type are Jira's
  const fields: Record<string, (x: Task) => string | undefined> = { label: labelOf, status: (x) => x.status, priority: (x) => x.priority, type: (x) => x.kind }
  const squash = (v?: string) => fold(v ?? '').replace(/\s+/g, '')
  const matches = (x: Task) => words.every((w) => {
    if (w === 'owner:me') return x.mine
    if (w === 'is:task') return x.source === 'meeting' || x.source === 'local'
    if (w === 'is:issue') return x.source === 'jira' || x.source === 'linear'
    const i = w.indexOf(':'), f = i > 0 && Object.hasOwn(fields, w.slice(0, i)) ? fields[w.slice(0, i)] : undefined
    if (f) return squash(f(x)).includes(squash(w.slice(i + 1)))
    return fold(`${x.text} ${x.owner ?? ''} ${x.ref ?? ''}`).includes(fold(w))
  })
  const doneToday = (x: Task) => !!x.done && !!x.doneAt && new Date(x.doneAt).toDateString() === today()
  const inView = (x: Task, v: View) =>
    v === 'today' ? (!x.done && ['over', 'today'].includes(dueGroup(x.due))) || doneToday(x)
      : v === 'all' ? true
        : v === 'over' ? !x.done && dueGroup(x.due) === 'over'
          : v === 'agent' ? !x.done && !!x.chatId
            : !!x.done
  const siteOf = (x: Task) => (x.source === 'jira' ? conn.jira.find((j) => x.url?.startsWith(`${j.site}/`))?.site : undefined)
  const inScope = (x: Task, s: Scope) => ('view' in s ? inView(x, s.view) : 'source' in s ? x.source === s.source && (!s.site || siteOf(x) === s.site) : (x.pid ?? '') === s.pid)
  const mine = all.filter(matches)
  const list = mine.filter((x) => inScope(x, scope))
  const pName = (pid?: string) => projects.find((p) => p.id === pid)?.name

  // the groups, in order; done ones last and folded (except in Done)
  const isDoneView = 'view' in scope && scope.view === 'done'
  const DUE: [string, string][] = [['over', t('Overdue')], ['today', t('Today')], ['week', t('This week')], ['later', t('Later')], ['none', t('No date')]]
  const open = list.filter((x) => !x.done), done = list.filter((x) => x.done)
  const byDue = (a: Task, b: Task) => (a.due ?? '9').localeCompare(b.due ?? '9')
  const newOnes = (group === 'due' || group === 'status') && !isDoneView ? open.filter(fresh) : []
  const rest = open.filter((x) => !newOnes.includes(x))
  const stage = (x: Task) => (x.chatId ? 'agent' : x.pid || x.doing ? 'doing' : 'todo')
  const groups: { id: string; name: string; rows: Task[]; late?: boolean; fresh?: boolean; folded?: boolean }[] = [
    { id: 'new', name: t('New from meetings'), rows: newOnes, fresh: true },
    ...(group === 'status' ? ([['todo', t('To do')], ['doing', t('In progress')], ['agent', t('With an agent')]] as const).map(([id, name]) => ({ id, name, rows: rest.filter((x) => stage(x) === id).sort(byDue) }))
      : group === 'due' ? DUE.map(([g, name]) => ({ id: g, name, rows: rest.filter((x) => dueGroup(x.due) === g).sort(byDue), late: g === 'over' }))
      : group === 'source' ? (['meeting', 'local', 'jira', 'linear'] as const).flatMap((s) => s === 'jira' && conn.jira.length > 1
        ? conn.jira.map((j) => ({ id: j.site, name: `Jira · ${j.name}`, rows: rest.filter((x) => siteOf(x) === j.site).sort(byDue) }))
        : [{ id: s, name: { meeting: t('Meetings'), local: t('Your own'), jira: 'Jira', linear: 'Linear' }[s], rows: rest.filter((x) => x.source === s).sort(byDue) }])
        : [...new Set(rest.map((x) => x.pid ?? ''))].sort((a, b) => (!a ? 1 : !b ? -1 : (pName(a) ?? a).localeCompare(pName(b) ?? b))).map((p) => ({ id: p || 'none', name: pName(p) ?? (p ? p : t('No project yet')), rows: rest.filter((x) => (x.pid ?? '') === p).sort(byDue) }))),
    { id: 'done', name: 'view' in scope && scope.view === 'today' ? t('Done today') : t('Done this week'), rows: done.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)), folded: layout === 'list' && !isDoneView && !doneOpen },
  ].filter((g) => g.rows.length)
  const rows = groups.flatMap((g) => (g.folded ? [] : g.rows))
  const cur = rows.find((x) => x.key === sel) ?? all.find((x) => x.key === sel) ?? rows[0]
  const pick = (x?: Task) => x && set({ taskSel: x.key })

  // the open task's meeting lines: the bubbles around when it was said
  const [said, setSaid] = useState<{ key: string; lines: Bubble[]; hit: Bubble[] } | null>(null)
  useEffect(() => {
    if (!cur?.id || !cur.at) return setSaid(null)
    let live = true
    const { key, id, at } = cur
    call('meetings:get', id).then((d) => {
      const b = bubbles(d.transcript, [], { me: '', them: '' })
      const hit = lineAt(b.map((x) => x.at), at)
      if (live) setSaid(hit.length ? { key, lines: b.slice(Math.max(0, hit[0] - 1), hit.at(-1)! + 2), hit: hit.map((i) => b[i]) } : null)
    }).catch(() => live && setSaid(null))
    return () => { live = false }
  }, [cur?.key])
  const lines = said && said.key === cur?.key ? said.lines : []

  const after = (x: Task) => (x.source === 'jira' || x.source === 'linear' ? loadIssues() : void refreshTasks())
  const mark = async (x: Task, patch: Patch, msg: string, back: Patch) => {
    const next = rows[rows.indexOf(x) + 1] ?? rows[rows.indexOf(x) - 1]
    try {
      await call('tasks:mark', x.key, patch)
      after(x)
      pick(next)
      const u = () => void call('tasks:mark', x.key, back).then(() => (after(x), pick(x)))
      undo.current = u
      toast(msg, u)
    } catch (e) {
      toast(errText(e))
    }
  }
  const tick = async (x: Task, done = !x.done) => {
    if (x.source === 'jira' || x.source === 'linear') return toast(t('Close it in {tracker}: Tasks only reads it.', { tracker: TRACKER[x.source] }))
    const run = (v: boolean) => (x.source === 'meeting' ? call('meetings:done', x.id!, x.i!, v) : call('tasks:edit', x.key, { done: v })).then(() => refreshTasks())
    try {
      await run(done)
      const u = () => void run(!done).catch((e) => toast(errText(e)))
      undo.current = u
      toast(done ? t('Done: “{task}”', { task: x.text }) : t('Not done: “{task}”', { task: x.text }), u)
    } catch (e) {
      toast(errText(e))
    }
  }
  const keepIt = (x: Task) => mark(x, { seen: true }, t('Kept: “{task}”', { task: x.text }), { seen: null })
  const dismiss = (x: Task) => mark(x, { gone: true }, t('Dismissed: “{task}”', { task: x.text }), { gone: null })
  const snooze = (x: Task) => {
    const label = labelOf(x)
    const next = label ? events?.filter((e) => e.start > now && e.label === label).sort((a, b) => a.start - b.start)[0] : undefined
    const until = next?.start ?? new Date(new Date().setHours(24 + 9, 0, 0, 0)).getTime() // the next call with them, else tomorrow 9:00
    const when = new Date(until).toLocaleDateString(dateLocale(), { weekday: 'short', day: 'numeric' }) + ' ' + hm(until)
    return mark(x, { snooze: until, seen: true }, t('Snoozed till {when}', { when }), { snooze: null, seen: null })
  }
  /** Start: in its project (picked the first time, the label's last one first), its branch made, then an agent briefed in a new session there. */
  const start = async (x: Task, agent?: Provider, at?: Element | null) => {
    const model = agent && modelFor(agent)
    if (agent && !model) return toast(t('No {agent} account yet: add one from the model picker in any chat.', { agent: agent === 'codex' ? 'Codex' : 'Claude' }))
    const go = async (pid: string) => {
      try {
        const branch = await call('tasks:start', x.key, pid, x.text, x.ref)
        keep(PID_KEY, { ...stored<Record<string, string>>(PID_KEY), [labelOf(x) ?? '']: pid })
        after(x)
        const name = pName(pid) ?? pid
        if (!model) return toast(branch ? t('On {branch} in {project}.', { branch, project: name }) : t('Started in {project}.', { project: name }))
        await openProject(pid)
        const chatId = await chatWithDraft(pid, brief(x, mOf(x), lines, branch), model)
        if (chatId) await call('tasks:mark', x.key, { chatId }).then(() => after(x))
      } catch (e) {
        toast(errText(e))
      }
    }
    // the branch is switched in the project's own checkout: agents working there get moved to it too
    const ask = (pid: string) => {
      const n = Object.values(get().chats).filter((c) => c.busy && c.meta.projectId === pid).length
      if (!n) return void go(pid)
      confirmDlg({ title: t('Switch {project}’s branch?', { project: pName(pid) ?? pid }), body: n === 1 ? t('An agent is working there: it would be moved to the task’s branch too.') : t('{n} agents are working there: they would be moved to the task’s branch too.', { n }), yes: t('Switch branch'), onYes: () => void go(pid) })
    }
    if (x.pid && projects.some((p) => p.id === x.pid)) return ask(x.pid)
    const label = labelOf(x) ?? ''
    const last = stored<Record<string, string>>(PID_KEY)?.[label]
    const ps = projects.filter((p) => !p.closed).sort((a, b) => (a.id === last ? -1 : b.id === last ? 1 : 0))
    if (!ps.length) return toast(t('Open a project first: the work starts in one.'))
    const el = at ?? document.querySelector('.tkdet h2')
    if (!el) return
    // which checkout: its folder, the branch it's on (switched away from) and where the new one starts
    const info = await Promise.all(ps.map((p) => Promise.all([call('git:status', p.id).catch(() => null), call('tasks:base', p.id).catch(() => undefined)])))
    menuAt(el, [{ heading: t('Start in which project?') }, ...ps.map((p, i): MenuItem => {
      const [st, base] = info[i]
      return {
        label: (
          <span className="tkpp">
            <span>{p.name}{p.id === last && <em>{label ? t('last for {label}', { label: shown(label) }) : t('last used')}</em>}</span>
            <small>{p.path.replace(/^\/Users\/[^/]+/, '~')}{st && <> · {t('on {branch}', { branch: st.branch })}</>}{base && <> · {t('new branch from {base}', { base })}</>}</small>
            {!!st?.dirty && <small className="bad">{st.dirty === 1 ? t('1 uncommitted change: commit or stash it first') : t('{n} uncommitted changes: commit or stash them first', { n: st.dirty })}</small>}
          </span>
        ),
        on: p.id === last,
        onClick: () => ask(p.id),
      }
    })])
  }
  const linearCmd: MenuItem[] = conn.linear ? [] : [{ label: showLinear ? t('Hide Linear') : t('Show Linear'), onClick: () => setShowLinear(!showLinear) }]
  const openAt = (x: Task) => x.id && openMeeting(x.id, undefined, x.at ? { at: x.at } : undefined)
  const openSession = (x: Task) => x.pid && x.chatId && void revealChat(x.pid, x.chatId)
  const commands = (x: Task): MenuItem[] => [
    { label: t('Hand to Claude'), kbd: 'a', onClick: () => start(x, 'claude') },
    { label: t('Hand to Codex'), kbd: '⇧A', onClick: () => start(x, 'codex') },
    { label: t('Start without an agent'), kbd: 's', onClick: () => start(x) },
    ...(x.chatId ? [{ label: t('Open its session'), kbd: '↵', onClick: () => openSession(x) }] : []),
    { sep: true },
    ...(x.id ? [{ label: x.at ? t('Open the meeting at {time}', { time: x.at.replace(/^00:/, '') }) : t('Open the meeting'), kbd: 'o', onClick: () => openAt(x) }] : []),
    ...(x.url ? [{ label: t('Open in {tracker}', { tracker: TRACKER[x.source as 'jira'] }), onClick: () => void window.open(x.url) }] : []),
    { label: x.done ? t('Mark as not done') : t('Mark as done'), kbd: 'x', onClick: () => tick(x) },
    { label: t('Snooze till the next call'), kbd: 'z', onClick: () => snooze(x) },
    { label: t('Dismiss'), kbd: 'd', danger: true, onClick: () => dismiss(x) },
    ...(linearCmd.length ? [{ sep: true }, ...linearCmd] : []),
  ]
  const editRef = useRef<HTMLInputElement>(null)

  // the keys; not while typing, or with a menu, popover or dialog open
  const keys = useRef<(e: KeyboardEvent) => void>(undefined)
  const g = useRef(0)
  keys.current = (e) => {
    if (useApp.getState().view !== 'tasks' || sheet) return
    const el = e.target as HTMLElement
    if (el.closest?.('input, textarea, select, [contenteditable], .pane') || useUi.getState().menu || useUi.getState().pop || useUi.getState().confirm) return
    const k = e.key
    if (e.metaKey && k.toLowerCase() === 'k') return (e.preventDefault(), popAt(document.querySelector('.tkdet h2') ?? el, <Palette items={cur ? commands(cur) : linearCmd} />))
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (Date.now() - g.current < 800) {
      g.current = 0
      const v = ({ t: 'today', a: 'all', o: 'over', g: 'agent' } as const)[k as 't']
      if (v) return (e.preventDefault(), setScope({ view: v }))
    }
    const i = cur ? rows.indexOf(cur) : -1
    const act: Record<string, () => unknown> = {
      j: () => pick(rows[Math.min(rows.length - 1, i + 1)]),
      k: () => pick(rows[Math.max(0, i - 1)]),
      ArrowDown: () => pick(rows[Math.min(rows.length - 1, i + 1)]),
      ArrowUp: () => pick(rows[Math.max(0, i - 1)]),
      g: () => (g.current = Date.now()),
      '/': () => qRef.current?.focus(),
      c: () => setAdding(true),
      '?': () => setSheet(true),
      u: () => undo.current?.(),
      ...(cur && {
        x: () => tick(cur),
        e: () => (cur.source === 'local' ? editRef.current?.focus() : toast(t('Only tasks made here can be edited here.'))),
        a: () => start(cur, 'claude'),
        A: () => start(cur, 'codex'),
        s: () => start(cur),
        t: () => keepIt(cur),
        z: () => snooze(cur),
        d: () => dismiss(cur),
        o: () => openAt(cur),
        Enter: () => openSession(cur),
      }),
    }
    if (!act[k]) return
    e.preventDefault()
    act[k]()
  }
  useEffect(() => {
    const f = (e: KeyboardEvent) => keys.current?.(e)
    addEventListener('keydown', f)
    return () => removeEventListener('keydown', f)
  }, [])
  useEffect(() => document.querySelector('.tkrow[aria-current="true"]')?.scrollIntoView({ block: 'nearest' }), [cur?.key])

  const count = (f: (x: Task) => boolean) => mine.filter(f).length
  const navRow = (s: Scope, icon: string, name: string, n: number, extra?: ReactNode, late?: boolean, sub?: ReactNode) => (
    <button key={name} className="sess tknav" aria-current={JSON.stringify(s) === JSON.stringify(scope)} onClick={() => setScope(s)}>
      <Icon d={icon} /><span className="nm">{name}{sub}</span>{extra}<small className={late && n ? 'late' : undefined}>{n}</small>
    </button>
  )
  const trackerRow = (k: 'jira' | 'linear', name: string, who: string, site?: string) => (
    <div key={site ?? k} className="tksrc">
      {navRow({ source: k, ...(site && { site }) }, k === 'jira' ? JIRA : LINEAR, name, issues.filter((x) => x.source === k && (!site || siteOf(x) === site) && matches(x)).length, undefined, false, errs[site ?? k] ? <em className="bad" title={errs[site ?? k]}>{t('failed')}</em> : <em title={site}>{who}</em>)}
      <button className="tkx" title={t('Disconnect {tracker}', { tracker: name })} aria-label={t('Disconnect {tracker}', { tracker: name })} onClick={() => call('tasks:disconnect', k, site).then(loadIssues)}><Icon d={X} /></button>
    </div>
  )
  const connectRow = (k: 'jira' | 'linear', name: string, open: (el: Element) => void) => (
    <div key={k} className="tkconnect"><Icon d={k === 'jira' ? JIRA : LINEAR} /><span>{name}</span><button className="btn sm" onClick={(e) => open(e.currentTarget)}>{t('Connect')}</button></div>
  )
  const addSites = (ids: string[]) => call('tasks:jiraSites', ids).then((name) => (toast(t('{tracker} connected as {name}.', { tracker: 'Jira', name })), loadIssues())).catch((e) => toast(errText(e))).finally(() => setAuth(null))
  const signIn = async () => {
    setAuth('wait')
    try {
      const sites = await call('tasks:jiraSignIn')
      if (sites.length === 1) return void addSites([sites[0].id])
      setAuth({ sites, on: sites.length <= 4 ? sites.map((s) => s.id) : [] })
    } catch (e) {
      setAuth(null)
      toast(errText(e))
    }
  }
  const jiraRows = [
    ...conn.jira.map((j) => trackerRow('jira', j.name, j.who, j.site)),
    auth === 'wait' ? <div key="wait" className="tkconnect"><Icon d={JIRA} /><span>{t('Waiting for the browser…')}</span><button className="btn sm" onClick={() => call('tasks:jiraCancel')}>{t('Cancel')}</button></div>
      : auth ? (
        <div key="pick" className="mslack tkconn">
          <b>{t('Which Jira sites?')}</b>
          {auth.sites.map((s) => (
            <label key={s.id} className="mrow"><input type="checkbox" checked={auth.on.includes(s.id)} onChange={(e) => setAuth({ ...auth, on: e.target.checked ? [...auth.on, s.id] : auth.on.filter((x) => x !== s.id) })} />{s.name}<small>{s.url.replace(/^https:\/\//, '')}</small></label>
          ))}
          <div className="mrow"><button className="btn" onClick={() => setAuth(null)}>{t('Cancel')}</button><button className="btn go" disabled={!auth.on.length} onClick={() => addSites(auth.on)}>{t('Connect')}</button></div>
        </div>
      ) : connectRow('jira', conn.jira.length ? t('Add another Jira') : 'Jira', (el) => popAt(el, conn.atlassian ? <JiraSignIn onGo={signIn} /> : <Connect k="jira" onDone={loadIssues} />)),
  ]
  const nMeetings = new Set(mine.filter((x) => x.source === 'meeting' && !x.done).map((x) => x.id)).size
  const pids = [...new Set(mine.filter((x) => !x.done).map((x) => x.pid ?? ''))].sort((a, b) => (!a ? 1 : !b ? -1 : 0))
  // the filter's list: just tasks, then the labels and Jira's fields most used first; picking one swaps that field's word
  const addWord = (k: string, v: string) => setQ(`${q.replace(new RegExp(`\\s*${k}:\\S*`, 'g'), '').trim()} ${k}:${v.replace(/\s+/g, '')}`.trim())
  const counts = (f: (x: Task) => string | undefined) => [...mine.reduce((m, x) => { const v = f(x); return v ? m.set(v, (m.get(v) ?? 0) + 1) : m }, new Map<string, number>())].sort((a, b) => b[1] - a[1])
  const nTasks = count((x) => x.source === 'meeting' || x.source === 'local')
  const sugg: { k: string; v: string; n: number; head?: string }[] = [
    ...(issues.length && nTasks && !words.includes('is:task') ? [{ k: 'is', v: 'task', n: nTasks, head: t('Just tasks, no Jira or Linear') }] : []),
    ...(([['label', t('Labels, most used first'), 8], ['status', t('Jira status'), 6], ['priority', t('Jira priority'), 6], ['type', t('Jira issue type'), 6]] as const)
      .flatMap(([k, head, n]) => counts(fields[k]).slice(0, n).map(([v, c], i) => ({ k, v, n: c, head: i ? undefined : head })))),
  ]

  const row = (x: Task) => {
    const label = labelOf(x), c = x.chatId ? chats[x.chatId] : undefined, g = dueGroup(x.due)
    return (
      <div key={x.key} className={`tkrow${x.done ? ' done' : ''}`} role="button" tabIndex={-1} aria-current={cur?.key === x.key} onClick={() => pick(x)}>
        <button className="mck" role="checkbox" aria-checked={!!x.done} title={x.done ? t('Mark as not done') : t('Mark as done')} onClick={(e) => (e.stopPropagation(), tick(x))}>{x.done && <Icon d={CHECK} />}</button>
        <span className="tksi" title={x.ref ?? undefined}><Icon d={SRC[x.source]} /></span>
        {fresh(x) && <span className="tkdot" />}
        <span className="tkt">{x.ref && <code>{x.ref}</code>}{x.text}</span>
        {label && <span className="chip" style={tint(label)}>{shown(label)}</span>}
        {x.branch && <code className="tkbr"><Icon d={BRANCH} />{x.branch}</code>}
        {x.chatId && <span className={`tkag${c?.busy ? ' busy' : ''}`} title={c?.busy ? t('The agent is working') : t('With an agent')}><Icon d={BOT} /></span>}
        {x.owner && <span className="tkav" style={tint(x.owner)} title={x.owner}>{initials(x.owner)}</span>}
        {x.due && !(x.done && g === 'over') && <span className={`mdue ${g}`}>{dueText(x.due)}</span>}
      </div>
    )
  }

  const m = mOf(cur)
  const c = cur?.chatId ? chats[cur.chatId] : undefined
  return (
    <div className="view tasks">
      <nav className="slist" aria-label={t('Tasks')}>
        <div className="shead"><b>{t('Tasks')}</b><NewButton title={t('New task (c)')} onClick={() => setAdding(true)} /></div>
        <div className="sscroll">
          {navRow({ view: 'today' }, 'M12 4V2M12 22v-2M4 12H2M22 12h-2M12 7a5 5 0 1 0 0 10a5 5 0 1 0 0-10', t('Today'), count((x) => inView(x, 'today') && !x.done))}
          {navRow({ view: 'all' }, 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01', t('All open'), count((x) => !x.done), count(fresh) > 0 && <span className="tknew">{t('{n} new', { n: count(fresh) })}</span>)}
          {navRow({ view: 'over' }, CLOCK, t('Overdue'), count((x) => inView(x, 'over')), undefined, true)}
          {navRow({ view: 'agent' }, BOT, t('With an agent'), count((x) => inView(x, 'agent')))}
          {navRow({ view: 'done' }, CHECK, t('Done this week'), count((x) => !!x.done))}
          <div className="sh">{t('Sources')}</div>
          {navRow({ source: 'meeting' }, MIC, t('Meetings'), count((x) => x.source === 'meeting' && !x.done), undefined, false, nMeetings > 0 && <em>{t('from {n} meetings', { n: nMeetings })}</em>)}
          {count((x) => x.source === 'local') > 0 && navRow({ source: 'local' }, DOT, t('Your own'), count((x) => x.source === 'local' && !x.done))}
          {jiraRows}
          {conn.linear ? trackerRow('linear', 'Linear', conn.linear) : showLinear && connectRow('linear', 'Linear', (el) => popAt(el, <Connect k="linear" onDone={loadIssues} />))}
          {pids.length > 0 && <div className="sh">{t('Projects')} <small>{t('where its work started')}</small></div>}
          {pids.map((p) => navRow({ pid: p }, BRANCH, pName(p) ?? (p || t('No project yet')), count((x) => !x.done && (x.pid ?? '') === p)))}
        </div>
      </nav>

      <section className="tklist">
        <div className="tkhead">
          <b>{'view' in scope ? { today: t('Today'), all: t('All open'), over: t('Overdue'), agent: t('With an agent'), done: t('Done this week') }[scope.view] : 'source' in scope ? (scope.site && conn.jira.find((j) => j.site === scope.site)?.name) || { meeting: t('Meetings'), local: t('Your own'), jira: 'Jira', linear: 'Linear' }[scope.source] : pName(scope.pid) ?? t('No project yet')}</b>
          <small>{open.length}</small>
          <span className="grow" />
          <label className="tkq">
            <Icon d="M4 5h16l-6 7.5V19l-4-2v-4.5z" />
            <input ref={qRef} value={q} placeholder={t('Filter')} aria-label={t('Filter')} onChange={(e) => setQ(e.target.value)} onFocus={() => (setQFocus(true), setQHi(-1))} onBlur={() => setTimeout(() => setQFocus(false), 150)}
              onKeyDown={(e) => {
                if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && sugg.length) return (e.preventDefault(), setQHi((h) => Math.max(0, Math.min(sugg.length - 1, h + (e.key === 'ArrowDown' ? 1 : -1)))))
                if (e.key === 'Enter' && sugg[qHi]) return (addWord(sugg[qHi].k, sugg[qHi].v), setQHi(-1))
                if (e.key === 'Escape' || e.key === 'Enter') e.currentTarget.blur()
              }} />
            <Kbd k="/" />
            {qFocus && sugg.length > 0 && (
              <div className="tkqpop">
                {sugg.map((x, i) => (
                  <Fragment key={`${x.k}:${x.v}`}>
                    {x.head && <small>{x.head}</small>}
                    <button aria-selected={i === qHi} onMouseDown={(e) => e.preventDefault()} onClick={() => addWord(x.k, x.v)}>
                      {x.k === 'label' ? <span className="chip" style={tint(x.v)}>{shown(x.v)}</span> : <code>{x.k}:{x.v.replace(/\s+/g, '')}</code>}<small>{x.n}</small>
                    </button>
                  </Fragment>
                ))}
              </div>
            )}
          </label>
          <div className="seg" role="radiogroup" aria-label={t('Group by')}>
            {([['due', t('Due')], ['status', t('Status')], ['source', t('Source')], ['project', t('Project')]] as const).map(([v, name]) => <button key={v} role="radio" aria-checked={group === v} onClick={() => setGroup(v)}>{name}</button>)}
          </div>
          <div className="seg" role="radiogroup" aria-label={t('Layout')}>
            {([['list', t('List')], ['board', t('Board')]] as const).map(([v, name]) => <button key={v} role="radio" aria-checked={layout === v} onClick={() => setLayout(v)}>{name}</button>)}
          </div>
        </div>
        <div className={`tkscroll${layout === 'board' ? ' tkboard' : ''}`}>
          {adding && (
            <div className="tkrow tkadd">
              <span className="mck" />
              <input autoFocus placeholder={t('New task, Enter adds it')} aria-label={t('New task')} onBlur={() => setAdding(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') return setAdding(false)
                  if (e.key !== 'Enter' || !e.currentTarget.value.trim()) return
                  call('tasks:add', e.currentTarget.value).then((x) => refreshTasks().then(() => set({ taskSel: x.key }))).catch((err) => toast(errText(err)))
                  setAdding(false)
                }} />
            </div>
          )}
          {groups.map((gr) => layout === 'board' ? (
            <div key={gr.id} className="tkcol">
              <div className={`tkgh${gr.late ? ' late' : ''}${gr.fresh ? ' fresh' : ''}`}>{gr.name}<small>{gr.rows.length}</small></div>
              <div className="tkcards">{gr.rows.map(row)}</div>
            </div>
          ) : (
            <Fragment key={gr.id}>
              <button className={`tkgh${gr.late ? ' late' : ''}${gr.fresh ? ' fresh' : ''}`} aria-expanded={!gr.folded} onClick={() => gr.id === 'done' && setDoneOpen(!doneOpen)}>
                {gr.id === 'done' && <Icon d={gr.folded ? 'M9 6l6 6-6 6' : 'M6 9l6 6 6-6'} />}{gr.name}<small>{gr.rows.length}</small>
                {gr.fresh && <span className="tkhint"><Kbd k="a" />{t('agent')}<Kbd k="t" />{t('keep')}<Kbd k="z" />{t('snooze')}<Kbd k="d" />{t('dismiss')}</span>}
              </button>
              {!gr.folded && gr.rows.map(row)}
            </Fragment>
          ))}
          {own && !groups.length && <p className="sempty">{words.length ? t('No task matches the filter.') : t('Nothing open. Action items from meetings show up here.')}</p>}
        </div>
        <div className="tkkeys">
          <span><Kbd k="j" /><Kbd k="k" />{t('move')}</span><span><Kbd k="x" />{t('done')}</span><span><Kbd k="e" />{t('edit')}</span><span><Kbd k="/" />{t('filter')}</span><span><Kbd k="c" />{t('new')}</span>
          <span className="grow" />
          <button onClick={() => setSheet(true)}><Kbd k="?" />{t('all keys')}</button>
          <button onClick={(e) => popAt(e.currentTarget, <Palette items={cur ? commands(cur) : linearCmd} />)}><Kbd k="⌘K" />{t('commands')}</button>
        </div>
      </section>

      <section className="tkdet">
        {cur ? (
          <>
            <div className="tkfrom">
              <Icon d={SRC[cur.source]} />
              {m ? <>{t('from')} <button className="mlink" onClick={() => openMeeting(m.id)}>{shown(m.title)}</button><span>{new Date(m.startedAt).toLocaleDateString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short' })}</span></>
                : cur.ref ? <><code>{cur.ref}</code><button className="mlink" onClick={() => window.open(cur.url)}>{t('Open in {tracker}', { tracker: TRACKER[cur.source as 'jira'] })}</button></>
                  : <span>{t('Your own')}</span>}
              <span className="grow" />
              <button className="cb ic" title={t('Every command (⌘K)')} aria-label={t('Every command (⌘K)')} onClick={(e) => menuAt(e.currentTarget, commands(cur))}><Icon d="M5.5 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2zM12 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2zM18.5 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2z" /></button>
            </div>
            {cur.source === 'local' ? (
              <h2><input key={cur.key} ref={editRef} defaultValue={cur.text} aria-label={t('Task')} onKeyDown={(e) => (e.key === 'Enter' || e.key === 'Escape') && e.currentTarget.blur()}
                onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== cur.text && call('tasks:edit', cur.key, { text: e.target.value }).then(() => refreshTasks()).catch((err) => toast(errText(err)))} /></h2>
            ) : <h2>{cur.text}</h2>}
            {fresh(cur) ? (
              <div className="tktri">
                <div className="tktrih"><span className="tkdot" />{t('New from the meeting: one key sorts it')}<span className="grow" /><Kbd k="u" />{t('undo')}</div>
                <div className="tkgrid">
                  {([[PLAY, 'Claude', 'a', (el: Element) => start(cur, 'claude', el)], [PLAY, 'Codex', '⇧A', (el: Element) => start(cur, 'codex', el)], [CHECK, t('Keep'), 't', () => keepIt(cur)],
                    [BRANCH, t('Start'), 's', (el: Element) => start(cur, undefined, el)], [CLOCK, t('Snooze'), 'z', () => snooze(cur)], [X, t('Dismiss'), 'd', () => dismiss(cur)]] as const).map(([d, name, k, f], n) => (
                    <button key={k} className={n === 0 ? 'on' : undefined} onClick={(e) => f(e.currentTarget)}>
                      <span><Icon d={d} /><Kbd k={k} /></span>{name}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="tkacts">
                {cur.chatId ? <button className="btn go" onClick={() => openSession(cur)}>{t('Open session')} <Kbd k="↵" /></button> : (
                  <>
                    <button className="btn go" onClick={(e) => start(cur, 'claude', e.currentTarget)}>{t('Hand to Claude')} <Kbd k="a" /></button>
                    <button className="btn" onClick={(e) => start(cur, 'codex', e.currentTarget)}>Codex <Kbd k="⇧A" /></button>
                  </>
                )}
                <button className="btn" onClick={() => tick(cur)}>{cur.done ? t('Not done') : t('Done')} <Kbd k="x" /></button>
                {!cur.done && <button className="btn" onClick={() => snooze(cur)}>{t('Snooze')} <Kbd k="z" /></button>}
              </div>
            )}
            {m && <div className="tksec">{t('Read from the call')}</div>}
            <dl className="tkprops">
              {cur.chatId && <><dt>{t('Status')}</dt><dd>{c?.busy ? t('The agent is working') : t('With an agent')} · <button className="mlink" onClick={() => openSession(cur)}>{t('Open session')}</button></dd></>}
              <dt>{t('Owner')}</dt><dd>{cur.owner ? <><span className="tkav" style={tint(cur.owner)}>{initials(cur.owner)}</span>{cur.owner}{cur.mine && <small>{t('you')}</small>}</> : cur.source === 'meeting' ? <small>{t('nobody named')}</small> : t('You')}</dd>
              <dt>{t('Due')}</dt><dd>{cur.source === 'local'
                ? <input type="date" key={cur.key} defaultValue={/^\d{4}-\d\d-\d\d$/.test(cur.due ?? '') ? cur.due : ''} aria-label={t('Due')} onChange={(e) => call('tasks:edit', cur.key, { due: e.target.value }).then(() => refreshTasks())} />
                : cur.due ? <span className={`mdue ${dueGroup(cur.due)}`}>{dueText(cur.due)}</span> : <small>{t('no date')}</small>}
                {cur.at && <small>{t('at {time}', { time: cur.at.replace(/^00:/, '') })}</small>}</dd>
              {(cur.kind || cur.status || cur.priority) && <><dt>Jira</dt><dd>{[cur.kind, cur.status, cur.priority && t('{priority} priority', { priority: cur.priority })].filter(Boolean).join(' · ')}</dd></>}
              {labelOf(cur) && <><dt>{t('Label')}</dt><dd><span className="chip" style={tint(labelOf(cur))}>{shown(labelOf(cur)!)}</span></dd></>}
              <dt>{t('Project')}</dt><dd>{cur.pid ? <code>{pName(cur.pid) ?? cur.pid}</code> : <small>{t('picked when you start')}</small>}</dd>
            </dl>
            {lines.length > 0 && (
              <>
                <div className="tksec">{t('Said at')} <code>{cur.at!.replace(/^00:/, '')}</code><span className="grow" /><button className="mlink" onClick={() => openAt(cur)}>{t('Open in meeting')}</button><Kbd k="o" /></div>
                <div className="mtx chat tksaid">
                  {lines.map((b, i) => (
                    <div key={i} className={`mb ${b.who}${said!.hit.includes(b) ? ' hit' : ''}`}>
                      <small>{b.who === 'me' ? t('Me') : t('Them')}{b.at && ` · ${b.at.replace(/^00:/, '')}`}</small>
                      <p>{b.text}</p>
                    </div>
                  ))}
                </div>
              </>
            )}
            <div className="tksec">{t('Code')}</div>
            <div className="tkcode">
              {cur.branch ? <p><Icon d={BRANCH} /><code>{cur.branch}</code>{cur.pid && <small>{pName(cur.pid)}</small>}</p>
                : <p><Icon d={BRANCH} />{t('Not started.')} <Kbd k="a" /> {t('branches')} <code>{branchFor(cur.text, cur.ref)}</code></p>}
              {cur.chatId && <p><Icon d={BOT} />{c?.meta.title ? shown(c.meta.title) : t('Agent session')}<span className="grow" /><button className="mlink" onClick={() => openSession(cur)}>{t('Open session')}</button></p>}
            </div>
          </>
        ) : <p className="sempty">{t('Pick a task, or press c to add one.')}</p>}
      </section>
      {sheet && <KeySheet onClose={() => setSheet(false)} />}
    </div>
  )
}
