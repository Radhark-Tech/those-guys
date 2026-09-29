// Types shared by the main process and the renderer.

export type Provider = 'claude' | 'codex'

/** Alert sounds offered in settings: label → macOS system sound name. */
export const SOUNDS = { Ping: 'Ping', Beep: 'Morse', Ding: 'Glass', 'Low bass': 'Basso' } as const
export type Sound = keyof typeof SOUNDS

export interface Account {
  id: string
  provider: Provider
  label: string // "work", "personal"
  configDir?: string // CLAUDE_CONFIG_DIR / CODEX_HOME; undefined = the CLI's default home
}

export interface ModelInfo {
  id: string
  label: string
  description: string
  efforts: string[]
  contextWindow: number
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

export interface Project {
  id: string
  path: string
  name: string
  color: string
  closed?: boolean // closed projects keep their id, layout and chats for when they're reopened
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
  | { t: 'permission'; reqId: string; tool: string; summary: string }
  | { t: 'permission_done'; reqId: string; decision: PermissionDecision }
  | { t: 'question'; reqId: string; questions: Question[] }
  | { t: 'question_done'; reqId: string; answers: Record<string, string> | null } // null = dismissed
  | { t: 'plan'; reqId: string; plan: string }
  | { t: 'plan_done'; reqId: string; reply: PlanReply }
  | { t: 'notice'; text: string }
  | { t: 'turn_end'; ctx?: number; costUsd?: number }
  | { t: 'error'; text: string }

export type PermissionDecision = 'allow' | 'always' | 'deny'

/** The answer to Claude's ExitPlanMode: implement in one of the Work modes (optionally on another model/account), or keep planning with feedback. */
export type PlanReply = { mode: 'acceptEdits' | 'default'; model?: ModelChoice } | { feedback: string }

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
  model: ModelChoice
  mode: PermissionMode
  work?: PermissionMode // the mode Build returns to when plan/review is left
  ctx: number // % of context window used, last known
  /** Provider session per account, so returning to an account resumes its own session. */
  sessions: Record<string, { id: string; seenUpTo: number }>
  done?: boolean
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
