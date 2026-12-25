import { createContext, createElement, useContext } from 'react'
import { AgentLogo, AgentMark } from '../panes/AgentMark'
import { create } from 'zustand'
import type { Account, CalEvent, GAccount, ChatMeta, GitStatus, LogEntry, Meeting, MeetingLang, MeetingState, ModelChoice, ModelInfo, Outdated, Pr, Project, Provider, RateLimit, Task, Team, Workflow, WorkflowView, BgTask, InboxItem, LoopState, Brain, DeskCollection } from '../../shared/types'
import { isNode, leaves, without, type Node } from '../panes/tree'
import { AGENT_NAME, CONSOLE, prPid, treePid } from '../../shared/types'
import { t } from '../../shared/i18n'
import type { Recap } from '../../shared/contracts'
import type { PhoneState } from '../../backend/phone'

export interface Pane {
  sid: number
  kind: 'shell' | 'chat'
  name: string
  color: string // a CSS var name like --dev; chats take their account's color
  ptyId?: string
  cmd?: string
  chatId?: string
  tree?: { branch: string } // a shell in one of the project's worktrees: moved there from its branch chip, or cd'd there
  out?: true // a shell cd'd out of the project and its worktrees: no branch chip
}

export interface Session {
  id: string
  name: string
  panes: number[]
  tree: Node | null
  focus: number | null
  seen?: number // when it was last on screen, for Unread
  zoom?: number // pane shown full size, the others hidden
  favorite?: boolean
  done?: boolean // finished: shells gone, chats kept in the sidebar to pick up again
}

export interface Workspace {
  sessions: Session[]
  cur: string
  nextSid: number
  panes: Record<number, Pane>
}

/**
 * A workspace read back from disk, if it still is one. Panes that aren't valid are dropped, along with
 * any layout, focus or session entry pointing at them, so a damaged file loses the broken parts only.
 */
export function parseWs(x: any): Workspace | null {
  if (!x || typeof x !== 'object' || !Array.isArray(x.sessions) || !x.panes || typeof x.panes !== 'object') return null
  const panes: Record<number, Pane> = {}
  for (const p of Object.values<any>(x.panes))
    if (p && typeof p.sid === 'number' && (p.kind === 'shell' || p.kind === 'chat') && typeof p.name === 'string' && typeof p.color === 'string') panes[p.sid] = p
  const sessions: Session[] = x.sessions
    .filter((s: any) => s && typeof s.id === 'string' && typeof s.name === 'string' && Array.isArray(s.panes))
    .map((s: any) => {
      const tree = isNode(s.tree) ? leaves(s.tree).filter((sid) => !panes[sid]).reduce<Node | null>(without, s.tree) : null
      const shown = leaves(tree)
      return { id: s.id, name: s.name, panes: s.panes.filter((sid: unknown) => typeof sid === 'number' && panes[sid]), tree, focus: shown.includes(s.focus) ? s.focus : shown[0] ?? null, done: s.done === true, favorite: s.favorite === true || undefined, seen: typeof s.seen === 'number' ? s.seen : undefined }
    })
  const top = Math.max(0, ...Object.keys(panes).map(Number))
  return {
    sessions,
    panes,
    cur: sessions.some((s) => s.id === x.cur) ? x.cur : sessions.find((s) => !s.done)?.id ?? '',
    nextSid: Math.max(typeof x.nextSid === 'number' ? x.nextSid : 1, top + 1),
  }
}

export interface ChatState {
  meta: ChatMeta
  entries: LogEntry[]
  busy: boolean
  queue?: { text: string; imgs: string[] }[] // sent one by one as the chat goes idle
  steering?: string[] // sent to the running turn, not taken in yet: shown over the composer until the agent reads them
}

/**
 * A side of the window, the whole app for itself: a project (remembered under app-level views too) and its view;
 * `pr`: Code on a PR's checkout; `tree`: Code on one of the project's worktrees (its folder). In a split, `tabs` are the projects in its own strip and `sid` the session it shows.
 */
export interface Side {
  id: number // keeps the side's view mounted through project switches, swaps and closes
  pid: string | null
  view: AppState['view']
  pr?: { repo: string; number: number; dir: string }
  tree?: string
  tabs?: string[]
  sid?: string
}
/** The side a component is in: its tabs, rail and status bar act there, its sessions view shows that side's session. */
export const SideCtx = createContext(0)
/** False in a view kept mounted behind the one shown (App's Body): its shortcuts and polling wait until it's back. */
export const VisibleCtx = createContext(true)
export const useVisible = () => useContext(VisibleCtx)

export interface AppState {
  ready: boolean
  projects: Project[]
  /** `active` and `view` mirror `sides[focus]`: see reconcile. */
  active: string | null
  view: 'sessions' | 'code' | 'files' | 'quick' | 'skills' | 'artifacts' | 'workflows' | 'meetings' | 'tasks' | 'review' | 'console' | 'settings' | 'you'
  /** The window's sides (1 or 2), left to right, and the one the shortcuts act on (the last clicked). */
  sides: Side[]
  focus: number
  /** Files opened from Finder have tabs open: the Files tab shows in the project strip. */
  files: boolean
  accounts: { account: Account; models: ModelInfo[]; default: string }[]
  /** Agent CLIs behind what's out: the model picker and the update offer show them. */
  outdated: Outdated[]
  /** Phone access as Settings shows it (backend/phone.ts). */
  phone: PhoneState | null
  /** Claude workflows still running, per chat by their Workflow call: a bar over the composer follows them (the log keeps only the end) */
  liveFlows: Record<string, Record<string, WorkflowView>>
  liveBgs: Record<string, Record<string, BgTask>> // by chat, then Bash call: background commands still running
  liveText: Record<string, string> // unsaved assistant text, by chat
  workflows: Workflow[]
  /** The workflow open in its view ('new' = the empty form), and the run shown next to it. */
  wfSel: { id: string | 'new' | null; chatId?: string }
  /** The Workflows view's tab: workflows, or teams (global, never mixed into the workflow list). */
  wfTab: 'flows' | 'teams'
  /** A loop's open tab, and the Skills view's (Teams moved there). */
  loopTab: 'build' | 'runs' | 'performance'
  skillsTab: 'skills' | 'teams'
  /** Each loop's own state (plan share, errors), and the bell's list. */
  loopStates: Record<string, LoopState>
  inbox: InboxItem[]
  /** You: what those guys knows about you (null until loaded). */
  brain: Brain | null
  /** You: the Slack page open instead of the overview. */
  youPage: 'home' | 'slack'
  /** The steps that connect Slack, or let it start loops, open over whatever is shown. */
  slackSheet: boolean
  teams: Team[]
  /** The team open in the Teams tab ('new' = the empty form). */
  teamSel: string | 'new' | null
  meetings: Meeting[]
  /** The meeting open in its view ('new' = the start form, with a title from the "Meeting started?" prompt), and its chat beside it. */
  /** `find`: words from the search to mark in it; `at`: a transcript time (hh:mm:ss) to show; no id with a chat: an Ask across meetings on the home. */
  meetSel: { id: string | 'new' | null; chatId?: string; title?: string; find?: string; at?: string; ev?: string } // ev: an event's prep page
  /** The meeting being recorded: its status, what each side is saying right now, and the lines finished while this window watched. */
  meetLive: (MeetingState & { vol: { me: string; them: string }; lines: string[]; warn?: string; lang?: MeetingLang; ended?: number; endWhy?: 'call' | 'quiet'; quiet?: number }) | null // ended: it stops by itself then (endWhy: why); quiet: no one's spoken, it stops then unless someone does
  /** Its audio meters, apart: they move four times a second and only the meters need to know. */
  meetLevel: { me: number; them: number }
  /** Google Calendar (null until first read): the accounts, their events, and whether this build can sign in at all. */
  cal: { configured: boolean; accounts: GAccount[]; events: CalEvent[] } | null
  /** The quick bar's offer to record a calendar meeting that's starting. */
  calNudge: CalEvent | null
  /** Tasks' rows from meetings and your own (null until first read), and the one open (its key). */
  tasks: Task[] | null
  taskSel: string | null
  /** Review: the open PRs asked of you (null until first loaded), and the one open with its tab. */
  prs: Pr[] | null
  prSel: { repo: string; number: number; tab?: 'overview' | 'guide' | 'diff' | 'test' } | null
  ws: Record<string, Workspace>
  /** The quick bar's chats (no project), newest first, and the one open in the Quick tab. */
  quick: string[]
  quickSel: string | null
  /** Desk shows its Artifacts instead of a chat (none open); with a chat open, its side panel's tab, or null when closed. */
  deskArts: boolean
  deskPanel: 'files' | 'context' | null
  /** Desk's collections, and the list shown: all, unfiled, archived or a collection's id. */
  deskCols: DeskCollection[]
  deskFolder: string
  chats: Record<string, ChatState>
  /** Projects with a reply that finished while no side showed them: their tab has a dot until opened. */
  doneTabs: string[]
  limits: Record<string, RateLimit>
  git: Record<string, GitStatus | null>
  toast: string | null
  toastUndo: (() => void) | null
  /** The toast's button when it isn't Undo (Show…). */
  toastLabel?: string
}

export const useApp = create<AppState>(() => ({
  ready: false,
  projects: [],
  active: null,
  view: 'sessions',
  sides: [{ id: 0, pid: null, view: 'sessions' }],
  focus: 0,
  doneTabs: [],
  files: (() => {
    try {
      return !!JSON.parse(localStorage.getItem('tg.code.files') ?? '{}').tabs?.length
    } catch {
      return false
    }
  })(),
  accounts: [],
  outdated: [],
  phone: null,
  liveFlows: {},
  liveBgs: {},
  liveText: {},
  workflows: [],
  wfSel: { id: null },
  wfTab: 'flows',
  loopTab: 'build',
  skillsTab: 'skills',
  loopStates: {},
  inbox: [],
  brain: null,
  youPage: 'home',
  slackSheet: false,
  teams: [],
  teamSel: null,
  meetings: [],
  meetSel: { id: null },
  meetLive: null,
  meetLevel: { me: 0, them: 0 },
  cal: null,
  calNudge: null,
  tasks: null,
  taskSel: null,
  prs: null,
  prSel: null,
  ws: {},
  quick: [],
  quickSel: null,
  deskArts: false,
  deskPanel: null,
  deskCols: [],
  deskFolder: 'all',
  chats: {},
  limits: {},
  git: {},
  toast: null,
  toastUndo: null,
}))

/** Unsent composer text per chat; set one before its pane mounts to prefill it. */
export const drafts = new Map<string, { text: string; imgs: string[] }>()
/** When each chat was last on screen in this run (its pane closed, its session or view left). One not shown yet this run was left when its last entry came. */
export const leftAt = new Map<string, number>()
/** Per chat, the recap for the time it was left (written once per return), and whether it was dismissed. */
export const recaps = new Map<string, { at: number; r?: Recap | null; off?: true }>()

// What a side shows, for keeping two sides from showing the same: an app-wide view (Review, Meetings…) is in one side at a time,
// a project's Code and Artifacts too. Sessions never clash: two sides on one project's sessions each show their own.
export const sideKey = (s: Pick<Side, 'pid' | 'view' | 'pr' | 'tree'>) =>
  s.view === 'code' ? `${s.pid}:code${s.pr ? `#${s.pr.repo}#${s.pr.number}` : s.tree ? `#${s.tree}` : ''}` : s.view === 'artifacts' || s.view === 'sessions' ? `${s.pid}:${s.view}` : s.view

/**
 * The worktree each project's Code was last put on, so Code comes back to it after another view or project.
 * ponytail: memory only, so a restart opens Code on the project folder; keep it with the window's layout if that's missed
 */
export const codeTrees = new Map<string, string>()

/** The id a side's Code runs under: its PR's checkout, one of its project's worktrees, or the project. */
export const codePid = (s: Pick<Side, 'pid' | 'pr' | 'tree'>) => (s.pr ? prPid(s.pr.repo, s.pr.number) : s.pid && s.tree ? treePid(s.pid, s.tree) : s.pid)

/** The projects in a side's strip: all of them with one side; in a split its own, the first side also taking any no side has. */
export const tabsOf = (s: Pick<AppState, 'projects' | 'sides'>, i: number): string[] => {
  const ids = s.projects.map((p) => p.id)
  if (s.sides.length < 2) return ids
  const own = (s.sides[i]?.tabs ?? []).filter((id) => ids.includes(id))
  return i === 0 ? [...own, ...ids.filter((id) => !s.sides.some((x) => x.tabs?.includes(id)))] : own
}

/** Side `i` is on the same project's sessions as the focused side: it keeps its own session (`sid`), the focused one has `cur`. */
const beside = (sides: Side[], focus: number, i: number) =>
  i !== focus && sides[i].view === 'sessions' && sides[focus]?.view === 'sessions' && !!sides[i].pid && sides[i].pid === sides[focus].pid
/** The session side `i` shows: its project's current one, or its own beside the focused side on the same project. */
export const sideSid = (s: Pick<AppState, 'sides' | 'focus' | 'ws'>, i: number) => {
  const x = s.sides[i]
  if (x?.view === 'console') return s.ws[CONSOLE]?.cur // the Console is one workspace of its own, whatever project the side remembers
  return x?.pid ? (beside(s.sides, s.focus, i) ? x.sid : s.ws[x.pid]?.cur) : undefined
}
export const sideSession = (s: Pick<AppState, 'sides' | 'focus' | 'ws'>, i: number): Session | undefined => {
  const pid = s.sides[i]?.view === 'console' ? CONSOLE : s.sides[i]?.pid, id = sideSid(s, i)
  return pid ? s.ws[pid]?.sessions.find((x) => x.id === id) : undefined
}

/** `xs` with `f` applied, the same array when nothing changed (subscribers compare by reference). */
const remap = <T,>(xs: T[], f: (x: T, i: number) => T) => {
  const ys = xs.map(f)
  return ys.some((y, i) => y !== xs[i]) ? ys : xs
}

/**
 * A patch with `active`/`view` kept mirroring the focused side: one setting `sides`/`focus` sets them from it, one setting
 * only `active`/`view` writes them into it (its PR dropped once it leaves Code or the project). Then, what the focused side
 * now shows another side gives up (back to its project's sessions), the focused side's project joins its strip, and the
 * sessions follow: the focused side's is its project's `cur`, a side beside it on that project keeps its own.
 */
export function reconcile(prev: AppState, patch: Partial<AppState>): Partial<AppState> {
  // a full-state update carries sides/focus/ws along unchanged: only changed ones count
  const moved = (patch.sides !== undefined && patch.sides !== prev.sides) || (patch.focus !== undefined && patch.focus !== prev.focus)
  const wsMoved = patch.ws !== undefined && patch.ws !== prev.ws
  if (!moved && !wsMoved && !('active' in patch || 'view' in patch)) return patch
  let sides = patch.sides ?? prev.sides, ws = patch.ws ?? prev.ws
  const focus = Math.min(patch.focus ?? prev.focus, sides.length - 1)
  if (!moved && ('active' in patch || 'view' in patch)) {
    const f = sides[focus], pid = 'active' in patch ? patch.active! : f.pid, view = patch.view ?? f.view
    if (pid !== f.pid || view !== f.view) sides = sides.map((s, i) => (i === focus ? { ...s, pid, view, ...(view === 'code' && pid === s.pid ? (s.view === 'code' ? {} : { tree: (pid && codeTrees.get(pid)) || undefined }) : { pr: undefined, tree: (view === 'code' && pid && codeTrees.get(pid)) || undefined }) } : s))
  }
  const f = sides[focus]
  if (sides.length > 1) {
    sides = remap(sides, (s, i) => (i !== focus && f.view !== 'sessions' && sideKey(s) === sideKey(f) ? { ...s, view: 'sessions', pr: undefined, tree: undefined } : s))
    sides = remap(sides, (s) => (s.pid && !s.tabs?.includes(s.pid) ? { ...s, tabs: [...(s.tabs ?? []), s.pid] } : s))
    // the focused side back on its own session, when the project's current one is the other side's
    const o = sides.findIndex((_, i) => beside(sides, focus, i))
    const w = f.pid ? ws[f.pid] : undefined
    if (o >= 0 && w && w.cur === sides[o].sid && f.sid && f.sid !== w.cur && w.sessions.some((x) => x.id === f.sid)) ws = { ...ws, [f.pid!]: { ...w, cur: f.sid } }
  }
  // a side that was beside the focused one and no longer is (it left Sessions or the project) keeps its session: now the project's current
  if (sides.length > 1) {
    const kept = sides.find((s, i) => i !== focus && s.view === 'sessions' && s.sid && !beside(sides, focus, i) && ws[s.pid!]?.sessions.some((x) => x.id === s.sid) && prev.sides.some((p, j) => p.id === s.id && p.pid === s.pid && beside(prev.sides, prev.focus, j)))
    if (kept && ws[kept.pid!].cur !== kept.sid) ws = { ...ws, [kept.pid!]: { ...ws[kept.pid!], cur: kept.sid! } }
  }
  // sides on sessions remember theirs: the focused one and those not beside it follow their project's current session; one beside keeps its own, if it still exists
  sides = remap(sides, (s, i) => {
    const w = s.pid ? ws[s.pid] : undefined, cur = w?.cur
    if (s.view !== 'sessions' || !w || !cur) return s
    if (!beside(sides, focus, i)) return s.sid === cur ? s : { ...s, sid: cur }
    return w.sessions.some((x) => x.id === s.sid) ? s : { ...s, sid: w.sessions.find((x) => !x.done && x.id !== cur)?.id ?? cur }
  })
  return { ...patch, sides, focus, ...(ws !== (patch.ws ?? prev.ws) ? { ws } : {}), active: sides[focus].pid, view: sides[focus].view }
}
// every write goes through it, direct useApp.setState calls too
const raw = useApp.setState
useApp.setState = (p: AppState | Partial<AppState> | ((s: AppState) => AppState | Partial<AppState>), replace?: boolean) =>
  raw((s) => reconcile(s, typeof p === 'function' ? p(s) : p), replace as false)

export const get = useApp.getState
export const set = useApp.setState

export const acct = (id: string) => get().accounts.find((a) => a.account.id === id)

/** The models the user added to an OpenCode account, per account (the picker's Add models): the pickers list only these. */
const PICK_KEY = 'tg.pickedModels'
const FREE_KEY = 'tg.freeModels' // what an older picker kept: OpenCode's free ones picked, every provider model shown
const readPicks = (): Record<string, string[]> => {
  try {
    return JSON.parse(localStorage.getItem(PICK_KEY) ?? '{}')
  } catch {
    return {}
  }
}
export const pickedModels = (accountId: string): string[] => readPicks()[accountId] ?? ((): string[] => {
  // nothing picked yet: an account from before this was per model keeps its free ones, a new one starts empty
  try {
    return JSON.parse(localStorage.getItem(FREE_KEY) ?? '{}')[accountId] ?? []
  } catch {
    return []
  }
})()
export function setPickedModels(accountId: string, ids: string[]) {
  try {
    localStorage.setItem(PICK_KEY, JSON.stringify({ ...readPicks(), [accountId]: ids }))
  } catch {}
}
/** The models an account shows: for OpenCode, the ones added to it. `keep` stays listed (a chat already on it). */
export function shownModels(e: { account: Account; models: ModelInfo[] }, keep?: string): ModelInfo[] {
  if (e.account.provider !== 'opencode') return e.models
  const on = pickedModels(e.account.id)
  return e.models.filter((m) => on.includes(m.id) || m.id === keep)
}
/** The CSS variable an account is drawn in: its own color when the user picked one (--acct-<id>), else its agent's. */
export const acctColor = (id: string) => {
  const a = acct(id)?.account
  return a?.color ? `--acct-${a.id.replace(/[^\w-]/g, '_')}` : `--${a?.provider ?? 'claude'}`
}
// every window paints the picked colors on :root, so var(--acct-<id>) resolves wherever acctColor is used
useApp.subscribe((s, p) => {
  if (s.accounts === p.accounts) return
  for (const { account: a } of s.accounts) if (a.color) document.documentElement.style.setProperty(acctColor(a.id), a.color)
})
export const acctIcon = (id: string) => createElement(AgentMark, { provider: acct(id)?.account.provider })
export const acctLogo = (id: string) => createElement(AgentLogo, { provider: acct(id)?.account.provider })
export const acctName = (id: string) => {
  const a = acct(id)?.account
  return a ? `${AGENT_NAME[a.provider]} · ${a.label}` : t('missing account')
}
export const modelLabel = (m: ModelChoice): string => {
  const a = acct(m.accountId)
  if (m.model === 'default') return t('Default · {model}', { model: a ? modelLabel({ ...m, model: a.default }) : '?' })
  return a?.models.find((x) => x.id === m.model)?.label ?? m.model
}
// Effort levels are values (sent to the CLIs); only their labels are translated.
const EFFORTS: Record<string, string> = { minimal: t('Minimal'), low: t('Low'), medium: t('Medium'), high: t('High'), xhigh: t('Xhigh'), max: t('Max') }
export const effortLabel = (e: string) => EFFORTS[e] ?? e[0].toUpperCase() + e.slice(1)
const SHORT: Record<string, string> = { minimal: 'Min', low: 'L', medium: 'M', high: 'H', xhigh: 'XH', max: 'Max' }
export const effortShort = (e: string) => SHORT[e] ?? e.toUpperCase()
/** A model's efforts; `default` follows the account's default model. */
export const effortsOf = (m: ModelChoice) => {
  const a = acct(m.accountId)
  return a?.models.find((x) => x.id === (m.model === 'default' ? a.default : m.model))?.efforts ?? []
}
/** The same model, as little reasoning as it takes: quick questions (the quick bar, a PR's Ask). */
export const lowest = (m: ModelChoice): ModelChoice => ({ ...m, effort: Object.keys(EFFORTS).find((e) => effortsOf(m).includes(e)) ?? m.effort })
// Names and notices stored in English (code compares them), as the user reads them.
const STORED: Record<string, string> = { 'New chat': t('New chat'), 'New session': t('New session'), 'Untitled meeting': t('Untitled meeting'), 'Interrupted.': t('Interrupted.'), Personal: t('Personal') }
export const shown = (s: string) => STORED[s] ?? s

export function updWs(pid: string, f: (w: Workspace) => Workspace) {
  const w = get().ws[pid]
  if (w) set({ ws: { ...get().ws, [pid]: f(w) } })
}
/** Undefined when no session is open: the sidebar's empty state. */
export const curSession = (w: Workspace | undefined): Session | undefined => w?.sessions.find((s) => s.id === w.cur)
/** A session nobody has typed in yet: kept out of the sidebar and dropped when left, like an unsent draft. */
export const isDraft = (w: Workspace, s: Session) =>
  s.panes.every((sid) => {
    const p = w.panes[sid], c = get().chats[p?.chatId ?? '']
    // a chat not loaded (yet, or its log unreadable) isn't blank: leaving it would drop the session
    return p?.kind === 'chat' && (p.chatId ? !!c && !c.entries.some((e) => e.t === 'user') : true)
  })
export function updSession(pid: string, f: (s: Session) => Session) {
  updWs(pid, (w) => ({ ...w, sessions: w.sessions.map((s) => (s.id === w.cur ? f(s) : s)) }))
}

const UNITS = [[31536000, t('y')], [2592000, t('mo')], [604800, t('w')], [86400, t('d')], [3600, t('h')], [60, t('m')]] as const
/** How long ago, short: 5m, 2h, 3d. */
export const ago = (ms: number) => {
  const s = (Date.now() - ms) / 1000
  for (const [n, u] of UNITS) if (s >= n) return `${Math.floor(s / n)}${u}`
  return t('now')
}

let tt: ReturnType<typeof setTimeout>
/** `undo`: an Undo button in it, kept up a bit longer. */
export function toast(msg: string, undo?: () => void, label?: string) {
  set({ toast: msg, toastUndo: undo ?? null, toastLabel: label })
  clearTimeout(tt)
  tt = setTimeout(() => set({ toast: null, toastUndo: null }), undo ? 6000 : 3200)
}

const MODEL_KEY = 'tg.model'
export function defaultModel(exclude?: Provider[]): ModelChoice | null {
  try {
    const m = JSON.parse(localStorage.getItem(MODEL_KEY) ?? 'null') as ModelChoice | null
    const a = m && acct(m.accountId)
    if (m && a && !exclude?.includes(a.account.provider)) return m
  } catch {}
  const first = get().accounts.find((a) => !exclude?.includes(a.account.provider))
  if (!first) return null
  const model = first.models[0]
  return { accountId: first.account.id, model: model.id, effort: model.efforts.includes('high') ? 'high' : model.efforts[0] ?? 'medium' }
}
/** Most capable first: Auto tries Claude's accounts, then Codex's, Antigravity's, OpenCode's. */
/** The limits that say how full an account is: its 5-hour and weekly windows, or every one it reports when it has neither (agy's per-group buckets). */
export function limitsOf(limits: Record<string, RateLimit>, id: string): RateLimit[] {
  const std = ['five_hour', 'seven_day'].map((k) => limits[`${id}:${k}`]).filter((l) => l?.utilization != null)
  return std.length ? std : Object.values(limits).filter((l) => l.accountId === id && l.utilization != null)
}
const RANK: Record<string, number> = { claude: 0, codex: 1, antigravity: 2, opencode: 3 }
/**
 * Desk's Auto: the most capable agent with room left today, on its account that used the least (its 5-hour window, or its
 * week when that's fuller), its own default model at medium effort; and why, in a line. Accounts at 90% or more wait
 * unless every one is. ponytail: a fixed ranking of agents; per-model capability if they start overlapping.
 */
export function autoModel(): { model: ModelChoice; why: string } | null {
  const { accounts, limits } = get()
  const used = (id: string) => {
    const r = limitsOf(limits, id).filter((x) => !x.resetsAt || x.resetsAt * 1000 > Date.now())
    return r.length ? Math.max(...r.map((x) => x.utilization!)) : 0 // no reading yet: nothing used
  }
  const all = accounts.filter((e) => e.models.length && RANK[e.account.provider] != null)
  if (!all.length) return null
  const roomy = all.filter((e) => used(e.account.id) < 0.9)
  const pick = [...(roomy.length ? roomy : all)].sort((a, b) => RANK[a.account.provider] - RANK[b.account.provider] || used(a.account.id) - used(b.account.id))[0]
  const id = pick.default && pick.models.some((m) => m.id === pick.default) ? pick.default : pick.models[0].id
  const efforts = pick.models.find((m) => m.id === id)?.efforts ?? []
  const effort = efforts.includes('medium') ? 'medium' : efforts[Math.floor(efforts.length / 2)] ?? 'medium'
  const same = all.filter((e) => e.account.provider === pick.account.provider).length
  const pct = Math.round(used(pick.account.id) * 100)
  const why = same > 1
    ? t('{used}% used today, the least of your {n} {agent} accounts', { used: pct, n: same, agent: AGENT_NAME[pick.account.provider] })
    : t('{used}% used today', { used: pct })
  return { model: { accountId: pick.account.id, model: id, effort }, why }
}
export const sameModel = (a: ModelChoice, b: ModelChoice) => a.accountId === b.accountId && a.model === b.model
const RECENT_KEY = 'tg.recentModels'
const RECENT_MAX = 6 // the chat's own and five to go back to
const storedRecent = (): ModelChoice[] => {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}
/** `from`: the model a chat leaves for this one, so there's a way back even when it was never picked by hand. */
export const rememberModel = (now: ModelChoice, from = now) => {
  const [m, left] = [now, from].map(({ ultracode, ...x }): ModelChoice => x) // Ultracode stays with its chat, like the CLI's session-only toggle
  try {
    localStorage.setItem(MODEL_KEY, JSON.stringify(m))
    const list = [m, left, ...storedRecent()]
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.filter((x, i) => list.findIndex((y) => sameModel(x, y)) === i).slice(0, RECENT_MAX)))
  } catch {}
}
/** The models last used in any chat, newest first and each at its last effort, without the one `now` on and those that are gone. */
export const recentModels = (now: ModelChoice, exclude?: Provider[]): ModelChoice[] =>
  storedRecent().filter((m) => {
    const a = acct(m.accountId)
    return a && !sameModel(m, now) && !exclude?.includes(a.account.provider) && (m.model === 'default' || a.models.some((x) => x.id === m.model))
  }).slice(0, RECENT_MAX - 1)
