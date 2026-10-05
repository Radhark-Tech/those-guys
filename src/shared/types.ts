// Types shared by the main process and the renderer.

export type Provider = 'claude' | 'codex'

/** The hidden space for files opened from Finder: Code tabs with no project around them. */
export const FILES = 'files'

/** Alert sounds offered in settings: label → macOS system sound name. */
export const SOUNDS = { Ping: 'Ping', Beep: 'Morse', Ding: 'Glass', 'Low bass': 'Basso' } as const
export type Sound = keyof typeof SOUNDS

/** Surface palettes: light ones show by day, dark ones by night; accents stay per mode. The first of each is the default. */
export type Surfaces = Record<'chrome' | 'bg' | 'pane' | 'raised' | 'sunk' | 'line' | 'line2' | 'text' | 'muted' | 'faint' | 'term', string>
export const LIGHT_THEMES = {
  cream: { chrome: '#ECEAE5', bg: '#F6F5F1', pane: '#FBFAF7', raised: '#F1EFEA', sunk: '#F9F8F4', line: '#E4E1DA', line2: '#D2CEC5', text: '#1D1C1A', muted: '#625F59', faint: '#98948C', term: '#2D2C29' },
  stone: { chrome: '#E2E1DE', bg: '#E9E8E6', pane: '#F1F0EE', raised: '#E3E2DF', sunk: '#EEEDEB', line: '#DDDBD7', line2: '#C9C7C2', text: '#1D1C1A', muted: '#66645F', faint: '#9A9892', term: '#2D2C29' },
  paper: { chrome: '#ECEEF1', bg: '#F6F7F9', pane: '#FFFFFF', raised: '#EEF0F3', sunk: '#FAFBFC', line: '#E2E5EA', line2: '#CBD0D8', text: '#1A1D23', muted: '#5C6370', faint: '#949AA5', term: '#2A2E35' },
  sage: { chrome: '#E4E9E1', bg: '#EFF3EC', pane: '#F7FAF5', raised: '#E7ECE3', sunk: '#F4F7F1', line: '#DBE1D5', line2: '#C3CBBC', text: '#1B1F1A', muted: '#5B6458', faint: '#939B8E', term: '#2A2F28' },
  rose: { chrome: '#EFE5E4', bg: '#F8F1F0', pane: '#FCF8F7', raised: '#F2E8E7', sunk: '#FAF5F4', line: '#E8DCDA', line2: '#D7C5C3', text: '#221A1A', muted: '#6A5B5A', faint: '#A08F8D', term: '#2F2626' },
} satisfies Record<string, Surfaces>
export const DARK_THEMES = {
  indigo: { chrome: '#181A2C', bg: '#151626', pane: '#1C1E31', raised: '#272A44', sunk: '#11121F', line: '#2C2F48', line2: '#3E4263', text: '#F1EFFA', muted: '#AEADC8', faint: '#72739A', term: '#D8D6EA' },
  graphite: { chrome: '#161616', bg: '#111111', pane: '#1A1A1A', raised: '#262626', sunk: '#0B0B0B', line: '#2A2A2A', line2: '#3D3D3D', text: '#EDEDED', muted: '#A8A8A8', faint: '#6E6E6E', term: '#D6D6D6' },
  nord: { chrome: '#2A2F3A', bg: '#252A33', pane: '#2E3440', raised: '#3B4252', sunk: '#20242C', line: '#373D49', line2: '#4C566A', text: '#ECEFF4', muted: '#C0C8D6', faint: '#7B8598', term: '#D8DEE9' },
  forest: { chrome: '#161D19', bg: '#121815', pane: '#19211C', raised: '#243029', sunk: '#0D120F', line: '#26312A', line2: '#37473D', text: '#E8F0EA', muted: '#A6B8AC', faint: '#6B7F72', term: '#D3E0D7' },
  mocha: { chrome: '#181825', bg: '#11111B', pane: '#1E1E2E', raised: '#313244', sunk: '#0B0B12', line: '#2A2B3C', line2: '#45475A', text: '#CDD6F4', muted: '#A6ADC8', faint: '#6C7086', term: '#BAC2DE' },
} satisfies Record<string, Surfaces>
export type LightTheme = keyof typeof LIGHT_THEMES
export type DarkTheme = keyof typeof DARK_THEMES

export interface Account {
  id: string
  provider: Provider
  label: string // "work", "personal"
  configDir?: string // CLAUDE_CONFIG_DIR / CODEX_HOME; undefined = the CLI's default home
  wsl?: string // the distro, for a WSL home read only to import its history (main/wsl.ts)
}

export interface ModelInfo {
  id: string
  label: string
  description: string
  efforts: string[]
  contextWindow: number
}

/** An agent CLI behind what's out (main/agents/versions.ts). */
export interface Outdated {
  provider: Provider
  have: string
  latest: string
}

export interface SlashCommand {
  name: string // without the leading slash
  description: string
  argumentHint: string
}

export interface Skill {
  name: string // its folder name
  description: string
}

export interface ModelChoice {
  accountId: string
  model: string
  effort: string
}

/** Sync with the user's other computers (main/sync.ts); url unset = off. */
export interface SyncStatus {
  url?: string
  busy: boolean
  last?: number // the last round that finished
  error?: string // the last round's failure
}

export interface Project {
  id: string
  path: string
  name: string
  color: string
  closed?: boolean // closed projects keep their id, layout and chats for when they're reopened
  remote?: string // its git remote as a key (github.com/org/repo): the same repo on another computer, for sync
}

/** 'agent' sets nothing, so the CLI's own configured default applies (e.g. Claude's auto mode). */
/** 'review' is read-only and asks the agent to review, not change, the code. */
export type PermissionMode = 'agent' | 'default' | 'acceptEdits' | 'auto' | 'plan' | 'review'
/** Plan and Review are stages, not ways of building: leaving them returns to the chat's `work` mode. */
export const isStage = (m: PermissionMode) => m === 'plan' || m === 'review'

/** One normalized event stream for every agent CLI. */
export type AgentEvent =
  | { t: 'turn_start'; accountId: string; model: string }
  | { t: 'text'; text: string }
  | { t: 'tool_start'; id: string; name: string; summary: string; input?: unknown }
  | { t: 'tool_result'; id: string; ok: boolean; summary: string }
  | { t: 'permission'; reqId: string; tool: string; summary: string; role?: string } // role: a team worker's, asked in its orchestrator's chat
  | { t: 'permission_done'; reqId: string; decision: PermissionDecision }
  | { t: 'question'; reqId: string; questions: Question[] }
  | { t: 'question_done'; reqId: string; answers: Record<string, string> | null } // null = dismissed
  | { t: 'plan'; reqId: string; plan: string }
  | { t: 'plan_done'; reqId: string; reply: PlanReply }
  | { t: 'notice'; text: string; update?: Provider } // update: offers to update that agent's CLI
  | { t: 'turn_end'; ctx?: number; costUsd?: number }
  | { t: 'error'; text: string }

export type PermissionDecision = 'allow' | 'always' | 'deny'

/** The answer to Claude's ExitPlanMode: implement in one of the Work modes (optionally on another model/account), or keep planning with feedback. */
export type PlanReply = { implement: true; model?: ModelChoice; team?: string } | { feedback: string }

/** Claude's AskUserQuestion; answers go back keyed by question text, multi-select joined with ", ". */
export interface Question {
  question: string
  header: string
  options: { label: string; description: string }[]
  multiSelect: boolean
}

export interface Paste {
  name: string
  ts: number
  size: number
  sent?: { chatId: string; title: string; text: string }
}

/** What the chat log stores: the user's own lines plus every agent event. */
export type LogEntry =
  | { t: 'user'; text: string; images?: string[]; ts: number }
  | { t: 'switch'; accountId: string; model: string; ts: number }
  | ({ ts: number } & AgentEvent)

export interface ChatMeta {
  id: string
  projectId: string
  title: string
  /** the user renamed it: the title no longer follows the conversation */
  titlePinned?: true
  model: ModelChoice
  mode: PermissionMode
  work?: PermissionMode // the mode Build returns to when plan/review is left
  ctx: number // % of context window used, last known
  /** Provider session per account, so returning to an account resumes its own session. */
  sessions: Record<string, { id: string; seenUpTo: number }>
  done?: boolean
  /** A workflow run: the workflow it belongs to, and the folder it ran in (kept out of the Sessions sidebar). */
  workflowId?: string
  cwd?: string
  /** A chat about a recorded meeting (live Q&A or its summary): it works in the meeting's folder. */
  meetingId?: string
  /** Folders outside cwd the agent may use (/add-dir). */
  dirs?: string[]
  /** An orchestrator: its team as it was when started, each role's chat, the chat whose plan it took (`from`), paused by Stop now. */
  team?: { id: string; name: string; instructions: string; workers: Worker[]; chats: Record<string, string>; from?: string; paused?: boolean }
  /** A team worker: the orchestrator chat it works for, and its role there. Only the orchestrator talks to it. */
  lead?: { chatId: string; role: string }
}

/** A recorded meeting: ~/those-guys/meetings/<id>/ holds meeting.json, transcript.md and (once summarized) summary.md. */
export interface Meeting {
  id: string
  title: string
  lang: MeetingLang
  startedAt: number
  endedAt?: number
  chatIds: { live?: string; summary?: string }
  /** Started without a name: the summary names it. */
  untitled?: boolean
  /** Who it's for: a company, "Personal", … picked from the ones used before or typed new. */
  label?: string
  /** Where it was posted on Slack. */
  slack?: { channel: string; name: string; link?: string; at: number }[]
}
/** A channel, or a person (`person`) to DM. */
export type SlackChannel = { id: string; name: string; private: boolean; person?: boolean }
export type MeetingLang = 'pt-BR' | 'en-US'
export const MEETING_LANGS: Record<MeetingLang, string> = { 'pt-BR': 'Português', 'en-US': 'English' }
/** What a workflow can run on besides a schedule: a meeting's transcript being complete, or its summary written. */
export type MeetingEvent = 'meeting-transcript' | 'meeting-summary'
/** Input devices by Core Audio uid; `default` is the system default input's uid. */
export type MicList = { default: string | null; list: { uid: string; name: string }[] }
export type MeetingState = { id: string; status: 'installing' | 'recording' | 'stopping' | 'stopped' | 'error'; error?: string }

/** One transcript line as written to transcript.md; `ms` is the time since the meeting started. */
export function transcriptLine(who: 'me' | 'them', ms: number, text: string): string {
  const stamp = new Date(Math.max(0, ms)).toISOString().slice(11, 19)
  return `**${who === 'me' ? 'Me' : 'Them'}** [${stamp}]: ${text}\n\n`
}

/**
 * A workflow is a recipe file, ~/those-guys/recipes/<id>.md: a prompt an agent runs on demand or on a schedule,
 * in each attached project folder, or in its own workspace when none is attached.
 */
export interface Workflow {
  id: string // the recipe's file name without .md
  name: string
  prompt: string
  schedule: string | null // 5-field cron, local time; null = on demand only
  on: MeetingEvent | null // runs after every meeting's transcript/summary instead of on a schedule
  model: ModelChoice // model 'default' follows the agent's own default model
  mode: PermissionMode
  enabled: boolean
  projects: string[] // folder paths; [] = global
  /** derived, never written to the recipe */
  error?: string // the recipe couldn't be read; it never runs
  modelGone?: string // the pinned model the agent no longer offers; runs use its default
  runs?: WorkflowRun[] // newest first
}

export interface WorkflowRun {
  chatId: string
  cwd: string
  projectId: string
  at: number
  status: 'running' | 'needs' | 'ok' | 'error' | 'stopped'
}

/** A worker on a team: works in its orchestrator's permission mode ('lead') or read only ('review'). */
export interface Worker {
  role: string
  model: ModelChoice
  mode: 'lead' | 'review'
  brief: string
  /** The orchestrator may run as many copies as it sees fit ("implementer 2", "implementer 3"…), each its own chat. */
  many?: boolean
}

/**
 * A team is ~/those-guys/teams/<id>.md: an orchestrator (model, permission mode, instructions) and the workers it
 * hands work to. Teams are global: any project orchestrates with them. They are not workflows.
 */
export interface Team {
  id: string // the file name without .md
  name: string
  model: ModelChoice // the orchestrator's
  mode: PermissionMode // the orchestrator's, which its workers follow
  workers: Worker[]
  instructions: string
  error?: string // derived: the file couldn't be read
}

/** What the builder agent hands back for a sentence like "Codex leads, Opus builds, a GPT reviewer reads each diff". */
export interface TeamDraft {
  name: string
  model: ModelChoice
  mode: PermissionMode
  workers: Worker[]
  instructions: string
  note?: string
}

/** What the builder agent hands back for a sentence like "every Friday at 5pm, draft release notes". */
export interface WorkflowDraft {
  name: string
  prompt: string
  schedule: string | null
  note?: string
}

export interface RateLimit {
  accountId: string
  kind: 'five_hour' | 'seven_day' | string
  utilization?: number // 0..1
  resetsAt?: number // epoch seconds
  status: string
}

export interface GitStatus {
  branch: string
  ahead: number
  behind: number
  dirty: number
  files: { code: string; path: string }[]
}

export interface DirEntry {
  name: string
  path: string
  dir: boolean
}
