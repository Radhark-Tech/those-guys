import { createElement } from 'react'
import { AgentLogo, AgentMark } from '../panes/AgentMark'
import { create } from 'zustand'
import type { Account, CalEvent, GAccount, ChatMeta, GitStatus, LogEntry, Meeting, MeetingState, ModelChoice, ModelInfo, Outdated, Pr, Project, RateLimit, Team, Workflow } from '../../../shared/types'
import { isNode, leaves, without, type Node } from '../panes/tree'
import { t } from '../../../shared/i18n'

export interface Pane {
  sid: number
  kind: 'shell' | 'chat'
  name: string
  color: string // a CSS var name like --dev; chats take their account's color
  ptyId?: string
  cmd?: string
  chatId?: string
}

export interface Session {
  id: string
  name: string
  panes: number[]
  tree: Node | null
  focus: number | null
  seen?: number // when it was last on screen, for Unread
  zoom?: number // pane shown full size, the others hidden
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
      return { id: s.id, name: s.name, panes: s.panes.filter((sid: unknown) => typeof sid === 'number' && panes[sid]), tree, focus: shown.includes(s.focus) ? s.focus : shown[0] ?? null, done: s.done === true, seen: typeof s.seen === 'number' ? s.seen : undefined }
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
}

/** A side of the window: a project (remembered under app-level views too) and its view; `pr`: Code on a PR's checkout. */
export interface Side {
  id: number // keeps the side's view mounted through project switches, swaps and closes
  pid: string | null
  view: AppState['view']
  pr?: { repo: string; number: number; dir: string }
  list?: boolean
}

export interface AppState {
  ready: boolean
  projects: Project[]
  /** `active` and `view` mirror `sides[focus]`: see reconcile. */
  active: string | null
  view: 'sessions' | 'code' | 'files' | 'quick' | 'skills' | 'artifacts' | 'workflows' | 'meetings' | 'review'
  /** The window's sides (1 to 3), left to right, and the one the rail, the shortcuts and the status bar act on. */
  sides: Side[]
  focus: number
  /** Files opened from Finder have tabs open: the Files tab shows in the project strip. */
  files: boolean
  accounts: { account: Account; models: ModelInfo[]; default: string }[]
  /** Agent CLIs behind what's out: the model picker and the update offer show them. */
  outdated: Outdated[]
  workflows: Workflow[]
  /** The workflow open in its view ('new' = the empty form), and the run shown next to it. */
  wfSel: { id: string | 'new' | null; chatId?: string }
  /** The Workflows view's tab: workflows, or teams (global, never mixed into the workflow list). */
  wfTab: 'flows' | 'teams'
  teams: Team[]
  /** The team open in the Teams tab ('new' = the empty form). */
  teamSel: string | 'new' | null
  meetings: Meeting[]
  /** The meeting open in its view ('new' = the start form, with a title from the "Meeting started?" prompt), and its chat beside it. */
  meetSel: { id: string | 'new' | null; chatId?: string; title?: string }
  /** The meeting being recorded: its status, what each side is saying right now, and the lines finished while this window watched. */
  meetLive: (MeetingState & { vol: { me: string; them: string }; lines: string[]; warn?: string }) | null
  /** Its audio meters, apart: they move four times a second and only the meters need to know. */
  meetLevel: { me: number; them: number }
  /** Google Calendar (null until first read): the accounts, their events, and whether this build can sign in at all. */
  cal: { configured: boolean; accounts: GAccount[]; events: CalEvent[] } | null
  /** The quick bar's offer to record a calendar meeting that's starting. */
  calNudge: CalEvent | null
  /** Review: the open PRs asked of you (null until first loaded), and the one open with its tab. */
  prs: Pr[] | null
  prSel: { repo: string; number: number; tab?: 'overview' | 'guide' | 'diff' | 'test' } | null
  ws: Record<string, Workspace>
  /** The quick bar's chats (no project), newest first, and the one open in the Quick tab. */
  quick: string[]
  quickSel: string | null
  chats: Record<string, ChatState>
  limits: Record<string, RateLimit>
  git: Record<string, GitStatus | null>
  toast: string | null
}

export const useApp = create<AppState>(() => ({
  ready: false,
  projects: [],
  active: null,
  view: 'sessions',
  sides: [{ id: 0, pid: null, view: 'sessions' }],
  focus: 0,
  files: (() => {
    try {
      return !!JSON.parse(localStorage.getItem('tg.code.files') ?? '{}').tabs?.length
    } catch {
      return false
    }
  })(),
  accounts: [],
  outdated: [],
  workflows: [],
  wfSel: { id: null },
  wfTab: 'flows',
  teams: [],
  teamSel: null,
  meetings: [],
  meetSel: { id: null },
  meetLive: null,
  meetLevel: { me: 0, them: 0 },
  cal: null,
  calNudge: null,
  prs: null,
  prSel: null,
  ws: {},
  quick: [],
  quickSel: null,
  chats: {},
  limits: {},
  git: {},
  toast: null,
}))

/** Unsent composer text per chat; set one before its pane mounts to prefill it. */
export const drafts = new Map<string, { text: string; imgs: string[] }>()

// What a side shows, for keeping two sides from showing the same: one Code (Files too) per window, monaco assumes it.
export const sideKey = (s: Pick<Side, 'pid' | 'view'>) => (s.view === 'sessions' || s.view === 'artifacts' ? `${s.pid}:${s.view}` : s.view === 'files' ? 'code' : s.view)

/**
 * A patch with `active`/`view` kept mirroring the focused side: one setting `sides`/`focus` sets them from it, one setting
 * only `active`/`view` writes them into it (its PR dropped once it leaves Code or the project). Another side showing what it now shows closes.
 */
export function reconcile(prev: AppState, patch: Partial<AppState>): Partial<AppState> {
  // a full-state update carries sides/focus along unchanged: only changed ones count
  const moved = (patch.sides !== undefined && patch.sides !== prev.sides) || (patch.focus !== undefined && patch.focus !== prev.focus)
  if (!moved && !('active' in patch || 'view' in patch)) return patch
  let sides = patch.sides ?? prev.sides, focus = patch.focus ?? prev.focus
  if (!moved) {
    const f = sides[focus], pid = 'active' in patch ? patch.active! : f.pid, view = patch.view ?? f.view
    sides = sides.map((s, i) => (i === focus ? { ...s, pid, view, pr: view === 'code' && pid === s.pid ? s.pr : undefined } : s))
  }
  const dup = sides.findIndex((s, i) => i !== focus && sideKey(s) === sideKey(sides[focus]))
  if (dup >= 0) {
    sides = sides.filter((_, i) => i !== dup)
    if (dup < focus) focus--
  }
  return { ...patch, sides, focus, active: sides[focus].pid, view: sides[focus].view }
}
// every write goes through it, direct useApp.setState calls too
const raw = useApp.setState
useApp.setState = (p: AppState | Partial<AppState> | ((s: AppState) => AppState | Partial<AppState>), replace?: boolean) =>
  raw((s) => reconcile(s, typeof p === 'function' ? p(s) : p), replace as false)

export const get = useApp.getState
export const set = useApp.setState

export const acct = (id: string) => get().accounts.find((a) => a.account.id === id)
export const acctColor = (id: string) => (acct(id)?.account.provider === 'codex' ? '--codex' : '--claude')
export const acctIcon = (id: string) => createElement(AgentMark, { provider: acct(id)?.account.provider })
export const acctLogo = (id: string) => createElement(AgentLogo, { provider: acct(id)?.account.provider })
export const acctName = (id: string) => {
  const a = acct(id)?.account
  return a ? `${a.provider === 'claude' ? 'Claude Code' : 'Codex'} · ${a.label}` : t('missing account')
}
export const modelLabel = (m: ModelChoice): string => {
  const a = acct(m.accountId)
  if (m.model === 'default') return t('Default · {model}', { model: a ? modelLabel({ ...m, model: a.default }) : '?' })
  return a?.models.find((x) => x.id === m.model)?.label ?? m.model
}
// Effort levels are values (sent to the CLIs); only their labels are translated.
const EFFORTS: Record<string, string> = { minimal: t('Minimal'), low: t('Low'), medium: t('Medium'), high: t('High'), xhigh: t('Xhigh'), max: t('Max') }
export const effortLabel = (e: string) => EFFORTS[e] ?? e[0].toUpperCase() + e.slice(1)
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
  s.panes.every((sid) => w.panes[sid]?.kind === 'chat' && !get().chats[w.panes[sid].chatId ?? '']?.entries.some((e) => e.t === 'user'))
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
export function toast(msg: string) {
  set({ toast: msg })
  clearTimeout(tt)
  tt = setTimeout(() => set({ toast: null }), 3200)
}

const MODEL_KEY = 'tg.model'
export function defaultModel(): ModelChoice | null {
  try {
    const m = JSON.parse(localStorage.getItem(MODEL_KEY) ?? 'null') as ModelChoice | null
    if (m && acct(m.accountId)) return m
  } catch {}
  const first = get().accounts[0]
  if (!first) return null
  const model = first.models[0]
  return { accountId: first.account.id, model: model.id, effort: model.efforts.includes('high') ? 'high' : model.efforts[0] ?? 'medium' }
}
export const rememberModel = (m: ModelChoice) => {
  try {
    localStorage.setItem(MODEL_KEY, JSON.stringify(m))
  } catch {}
}
