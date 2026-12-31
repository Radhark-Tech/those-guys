// Types shared by the main process and the renderer.

export type Provider = 'claude' | 'codex' | 'opencode' | 'antigravity'
export const AGENT_NAME: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity' }
/** The program each agent runs, for installing and updating it. Anthropic's Agent SDK rules: the agent itself isn't called Claude Code. */
export const CLI_NAME: Record<Provider, string> = { ...AGENT_NAME, claude: 'Claude Code' }

/** The hidden space for files opened from Finder: Code tabs with no project around them. */
export const FILES = 'files'
/** Chats from the quick bar that belong to no project: they work in ~/those-guys/quick and list under Quick in Sessions. */
export const QUICK = 'quick'
/** The Console view's workspace: terminals in the home folder, no project needed. Like FILES and QUICK it is never a real project. */
export const CONSOLE = 'console'
/** A PR's checkout opened in Code like a project: pr:owner/repo#12. */
export const prPid = (repo: string, n: number) => `pr:${repo}#${n}`
export const isPrPid = (id: string) => id.startsWith('pr:')
/** One of a project's worktrees opened in Code like a project: the project's id and the worktree's folder. */
export const treePid = (pid: string, dir: string) => `wt:${pid}:${dir}`
/** A treePid's [project id, folder]. */
export const treeOf = (id: string) => /^wt:([^:]+):(.+)$/.exec(id)?.slice(1) as [string, string] | undefined

/** Alert sounds offered in settings: label → macOS system sound name. */
export const SOUNDS = { Ping: 'Ping', Beep: 'Morse', Ding: 'Glass', 'Low bass': 'Basso' } as const
export type Sound = keyof typeof SOUNDS

/** Surface palettes: light ones show by day, dark ones by night; accents stay per mode. The first of each is the default.
 * Light ones are plain greys and whites (no tints); a saved name that's gone falls back to the default. */
/** `icon`: the one colour the Critters rail icons take in that palette. */
/** `accents`: accent tokens a palette takes over (only NeyHub), plus `ansi-*` keeping the terminal on the mode's own colours.
 * Nested on purpose: the editor theme spreads the palette over its accents, and its syntax colours must not change. */
export type AccentKey = 'claude' | 'codex' | 'gemini' | 'opencode' | 'antigravity' | 'uc' | 'dev' | 'tunnel' | 'db' | 'shell' | 'new' | 'plan' | 'ok' | 'warm' | 'glow' | 'glow-b' | 'mark' | 'sym-class' | 'pet-eye'
export type Surfaces = Record<'chrome' | 'bg' | 'pane' | 'raised' | 'sunk' | 'line' | 'line2' | 'text' | 'muted' | 'faint' | 'term' | 'icon', string> & Partial<Record<'brand' | 'on-brand', string>>
  & { accents?: Partial<Record<AccentKey | `ansi-${string}`, string>> }
/** A palette as CSS declarations, `accents` flattened in. */
export const surfaceEntries = ({ accents, ...p }: Surfaces) => Object.entries({ ...p, ...accents })
export const surfaceVars = (p: Surfaces) => surfaceEntries(p).map(([k, v]) => `--${k}:${v}`).join(';')
const LIME = '#C6FF3D'
const limeAccents = (warm: string) => ({ ...Object.fromEntries((['claude', 'codex', 'gemini', 'opencode', 'antigravity', 'uc', 'dev', 'tunnel', 'db', 'shell', 'new', 'plan', 'ok', 'glow', 'mark', 'sym-class'] as const).map((k) => [k, LIME])), warm, 'pet-eye': '#111111' })
export const LIGHT_THEMES = {
  porcelain: { chrome: '#EDEDED', bg: '#F5F5F5', pane: '#FFFFFF', raised: '#F0F0F0', sunk: '#FAFAFA', line: '#E5E5E5', line2: '#D1D1D1', text: '#171717', muted: '#5E5E5E', faint: '#969696', term: '#262626', icon: '#C2410C' },
  paper: { chrome: '#ECEEF1', bg: '#F6F7F9', pane: '#FFFFFF', raised: '#EEF0F3', sunk: '#FAFBFC', line: '#E2E5EA', line2: '#CBD0D8', text: '#1A1D23', muted: '#5C6370', faint: '#949AA5', term: '#2A2E35', icon: '#2563EB' },
  snow: { chrome: '#E8EAEC', bg: '#F3F4F5', pane: '#FDFDFD', raised: '#ECEEF0', sunk: '#F8F9FA', line: '#E3E5E7', line2: '#CDD0D3', text: '#1A1B1D', muted: '#5D6064', faint: '#95989C', term: '#2A2C2F', icon: '#0E7490' },
  pearl: { chrome: '#E4E4E4', bg: '#FAFAFA', pane: '#FFFFFF', raised: '#F2F2F2', sunk: '#FCFCFC', line: '#EBEBEB', line2: '#D6D6D6', text: '#1F1F1F', muted: '#666666', faint: '#A0A0A0', term: '#2E2E2E', icon: '#7C3AED' },
  cloud: { chrome: '#E6E6E6', bg: '#EEEEEE', pane: '#F7F7F7', raised: '#E9E9E9', sunk: '#F3F3F3', line: '#E0E0E0', line2: '#CCCCCC', text: '#2E2E2E', muted: '#6B6B6B', faint: '#9C9C9C', term: '#383838', icon: '#DB2777' },
  fog: { chrome: '#E3E3E3', bg: '#EBEBEB', pane: '#F4F4F4', raised: '#E6E6E6', sunk: '#F0F0F0', line: '#DCDCDC', line2: '#C8C8C8', text: '#1C1C1C', muted: '#616161', faint: '#959595', term: '#2B2B2B', icon: '#4D7C0F' },
  silver: { chrome: '#DADADA', bg: '#E4E4E4', pane: '#FFFFFF', raised: '#EBEBEB', sunk: '#F7F7F7', line: '#D6D6D6', line2: '#BDBDBD', text: '#141414', muted: '#545454', faint: '#8A8A8A', term: '#222222', icon: '#0F766E' },
  newsprint: { chrome: '#DCDCDC', bg: '#E6E6E6', pane: '#EFEFEF', raised: '#E1E1E1', sunk: '#EBEBEB', line: '#D4D4D4', line2: '#BEBEBE', text: '#111111', muted: '#4D4D4D', faint: '#808080', term: '#1A1A1A', icon: '#B91C1C' },
  ash: { chrome: '#D0D0D0', bg: '#D9D9D9', pane: '#E3E3E3', raised: '#D4D4D4', sunk: '#DEDEDE', line: '#CACACA', line2: '#B3B3B3', text: '#141414', muted: '#4F4F4F', faint: '#7D7D7D', term: '#222222', icon: '#1D4ED8' },
  contrast: { chrome: '#F2F2F2', bg: '#FFFFFF', pane: '#FFFFFF', raised: '#F2F2F2', sunk: '#FFFFFF', line: '#D4D4D4', line2: '#A3A3A3', text: '#000000', muted: '#404040', faint: '#737373', term: '#111111', icon: '#000000' },
  chalk: { chrome: '#EFEFEF', bg: '#F8F8F8', pane: '#FFFFFF', raised: '#F3F3F3', sunk: '#FCFCFC', line: '#E8E8E8', line2: '#D4D4D4', text: '#121212', muted: '#575757', faint: '#929292', term: '#202020', icon: '#B45309' },
  smoke: { chrome: '#DFDFDF', bg: '#E8E8E8', pane: '#F6F6F6', raised: '#E4E4E4', sunk: '#F0F0F0', line: '#D9D9D9', line2: '#C3C3C3', text: '#1E1E1E', muted: '#5A5A5A', faint: '#8E8E8E', term: '#2C2C2C', icon: '#047857' },
  pewter: { chrome: '#C9C9C9', bg: '#D2D2D2', pane: '#DDDDDD', raised: '#CDCDCD', sunk: '#D8D8D8', line: '#C2C2C2', line2: '#ABABAB', text: '#101010', muted: '#474747', faint: '#737373', term: '#1C1C1C', icon: '#0369A1' },
  mist: { chrome: '#E9E9E9', bg: '#F1F1F1', pane: '#FBFBFB', raised: '#ECECEC', sunk: '#F6F6F6', line: '#E4E4E4', line2: '#D0D0D0', text: '#262626', muted: '#6E6E6E', faint: '#A3A3A3', term: '#333333', icon: '#A21CAF' },
  cement: { chrome: '#D6D6D6', bg: '#DFDFDF', pane: '#F9F9F9', raised: '#E7E7E7', sunk: '#F2F2F2', line: '#D0D0D0', line2: '#B6B6B6', text: '#0F0F0F', muted: '#4A4A4A', faint: '#7F7F7F', term: '#1A1A1A', icon: '#BE123C' },
  neyhub: { chrome: '#E9EBEE', bg: '#F4F5F7', pane: '#FFFFFF', raised: '#ECEEF1', sunk: '#F9FAFB', line: '#E2E4E8', line2: '#CBCED4', text: '#17181B', muted: '#5D6068', faint: '#8A8D95', term: '#24262A', icon: '#C6FF3D', brand: '#C6FF3D', 'on-brand': '#111111',
    // glow-b: the plasma fades to line2 so its flow still shows; the terminal's ANSI colours stay Porcelain's (app.css :root)
    accents: { ...limeAccents('#8A8D95'), 'glow-b': '#CBCED4', 'ansi-ok': '#16A34A', 'ansi-new': '#12A150', 'ansi-dev': '#C28A00', 'ansi-codex': '#3A4FE0', 'ansi-tunnel': '#0A84D6', 'ansi-db': '#C026D3', 'ansi-gemini': '#00A08A', 'ansi-brand': '#E0217A' } },
} satisfies Record<string, Surfaces>
export const DARK_THEMES = {
  indigo: { chrome: '#181A2C', bg: '#151626', pane: '#1C1E31', raised: '#272A44', sunk: '#11121F', line: '#2C2F48', line2: '#3E4263', text: '#F1EFFA', muted: '#AEADC8', faint: '#72739A', term: '#D8D6EA', icon: '#9AA6FF' },
  graphite: { chrome: '#161616', bg: '#111111', pane: '#1A1A1A', raised: '#262626', sunk: '#0B0B0B', line: '#2A2A2A', line2: '#3D3D3D', text: '#EDEDED', muted: '#A8A8A8', faint: '#6E6E6E', term: '#D6D6D6', icon: '#FFA552' },
  nord: { chrome: '#2A2F3A', bg: '#252A33', pane: '#2E3440', raised: '#3B4252', sunk: '#20242C', line: '#373D49', line2: '#4C566A', text: '#ECEFF4', muted: '#C0C8D6', faint: '#7B8598', term: '#D8DEE9', icon: '#88C0D0' },
  forest: { chrome: '#161D19', bg: '#121815', pane: '#19211C', raised: '#243029', sunk: '#0D120F', line: '#26312A', line2: '#37473D', text: '#E8F0EA', muted: '#A6B8AC', faint: '#6B7F72', term: '#D3E0D7', icon: '#7FD69B' },
  mocha: { chrome: '#181825', bg: '#11111B', pane: '#1E1E2E', raised: '#313244', sunk: '#0B0B12', line: '#2A2B3C', line2: '#45475A', text: '#CDD6F4', muted: '#A6ADC8', faint: '#6C7086', term: '#BAC2DE', icon: '#CBA6F7' },
  onyx: { chrome: '#0A0A0A', bg: '#000000', pane: '#0D0D0D', raised: '#1C1C1C', sunk: '#000000', line: '#1F1F1F', line2: '#333333', text: '#F2F2F2', muted: '#A3A3A3', faint: '#6B6B6B', term: '#DADADA', icon: '#3DE8FF' },
  slate: { chrome: '#1B2027', bg: '#171B21', pane: '#1F242C', raised: '#2A313B', sunk: '#12151A', line: '#2A3038', line2: '#3C4450', text: '#E6EAF0', muted: '#A9B1BD', faint: '#6F7885', term: '#D0D6DE', icon: '#6CB6FF' },
  charcoal: { chrome: '#1F1E1D', bg: '#1A1918', pane: '#232221', raised: '#2F2D2B', sunk: '#141312', line: '#2E2C2A', line2: '#43403D', text: '#EDEBE8', muted: '#B0ACA6', faint: '#78746E', term: '#D9D5CF', icon: '#E9B872' },
  dusk: { chrome: '#1E1A2B', bg: '#191624', pane: '#221E31', raised: '#2E2942', sunk: '#13111C', line: '#2D2840', line2: '#423B5C', text: '#EEEAF8', muted: '#B4ADCB', faint: '#7A7394', term: '#D9D3EC', icon: '#FF8FB3' },
  espresso: { chrome: '#1E1916', bg: '#191512', pane: '#231D19', raised: '#302823', sunk: '#13100E', line: '#2F2722', line2: '#463B33', text: '#F1E9E2', muted: '#BCAFA4', faint: '#85776C', term: '#DED2C7', icon: '#DCA563' },
  dracula: { chrome: '#21222C', bg: '#1E1F29', pane: '#282A36', raised: '#343746', sunk: '#191A21', line: '#313341', line2: '#44475A', text: '#F8F8F2', muted: '#BFC0D0', faint: '#7A7D96', term: '#E6E6E0', icon: '#FF79C6' },
  tokyo: { chrome: '#16161E', bg: '#13131A', pane: '#1A1B26', raised: '#24283B', sunk: '#0F0F14', line: '#232433', line2: '#3B3F5C', text: '#C0CAF5', muted: '#A9B1D6', faint: '#565F89', term: '#B4BDE6', icon: '#7AA2F7' },
  gruvbox: { chrome: '#1D2021', bg: '#1A1C1D', pane: '#282828', raised: '#3C3836', sunk: '#141617', line: '#32302F', line2: '#504945', text: '#EBDBB2', muted: '#BDAE93', faint: '#7C6F64', term: '#D5C4A1', icon: '#FABD2F' },
  rosepine: { chrome: '#1B1928', bg: '#191724', pane: '#1F1D2E', raised: '#26233A', sunk: '#14121D', line: '#2A273F', line2: '#403D52', text: '#E0DEF4', muted: '#B4B1CC', faint: '#6E6A86', term: '#D3D0EA', icon: '#EBBCBA' },
  midnight: { chrome: '#0D1424', bg: '#0A101E', pane: '#111A2E', raised: '#1A2640', sunk: '#070C17', line: '#1B2640', line2: '#2B3A5C', text: '#E4EBF7', muted: '#A0AEC8', faint: '#62708E', term: '#CDD7EA', icon: '#38BDF8' },
  neyhub: { chrome: '#17181B', bg: '#121315', pane: '#1A1B1F', raised: '#22242A', sunk: '#0E0F11', line: '#24262A', line2: '#33363C', text: '#D8D9DC', muted: '#9A9CA3', faint: '#6E7179', term: '#D8D9DC', icon: '#C6FF3D', brand: '#C6FF3D', 'on-brand': '#111111',
    // glow-b: the plasma fades to line2 so its flow still shows; the terminal's ANSI colours stay Indigo's (app.css dark :root)
    accents: { ...limeAccents('#6E7179'), 'glow-b': '#33363C', 'ansi-ok': '#4ADE80', 'ansi-new': '#4ADE80', 'ansi-dev': '#FFC53D', 'ansi-codex': '#4F86FF', 'ansi-tunnel': '#3DB8FF', 'ansi-db': '#E879F9', 'ansi-gemini': '#2EE6C8', 'ansi-brand': '#FF3D8B' } },
} satisfies Record<string, Surfaces>
export type LightTheme = keyof typeof LIGHT_THEMES
export type DarkTheme = keyof typeof DARK_THEMES

export interface Account {
  id: string
  provider: Provider
  label: string // "work", "personal"
  configDir?: string // CLAUDE_CONFIG_DIR / CODEX_HOME; undefined = the CLI's default home
  wsl?: string // the distro, for a WSL home read only to import its history (main/wsl.ts)
  color?: string // #rrggbb the user picked, in place of its agent's color
}

export interface ModelInfo {
  id: string
  label: string
  description: string
  efforts: string[]
  contextWindow: number
  supportsFast?: boolean
  /** OpenCode's free models, offered without a login: the picker shows the ones the user picked. */
  free?: boolean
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
  /** Claude only: each task runs as a workflow of agents (the CLI's Ultracode) */
  ultracode?: boolean
}

/** A Claude workflow as it runs (the SDK's workflow_progress): its phases and each agent's state, shown live under its Workflow call. */
/** A command Claude left running in the background: a live card where it started, and one line once it ends. */
export interface BgTask {
  id: string // the Bash call that started it
  taskId: string
  command: string
  about?: string // what the agent said the command does, the card's title when given
  status: 'running' | 'completed' | 'failed' | 'stopped'
  startedAt: number
  endedAt?: number
  file?: string // where the CLI writes its output
  tail?: string // its last lines
}

export interface WorkflowView {
  id: string // the Workflow tool call it belongs to
  taskId: string
  name: string
  description: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  startedAt: number
  endedAt?: number
  phases: string[]
  agents: {
    label: string
    phase?: number // index into phases
    model?: string
    state: 'queued' | 'running' | 'done' | 'failed'
    tool?: string // what it's doing now: its last tool and what that ran on
    tokens?: number
    toolCalls?: number
    durationMs?: number
    result?: string
  }[]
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
  /** Its own linters, language servers and agent settings don't run: you haven't answered yet (`ask`) or said not now (`no`). Unset: trusted. */
  trust?: 'ask' | 'no'
  closed?: boolean // closed projects keep their id, layout and chats for when they're reopened
  /** When it was closed, for the order of the closed ones. */
  closedAt?: number
  remote?: string // its git remote as a key (github.com/org/repo): the same repo on another computer, for sync
  /** Its tab's picture as a PNG data URL, drawn in the icon editor; unset: the repo's own icon, else its letter. */
  icon?: string
  /** How `icon` was made, to edit it again. */
  iconEdit?: IconEdit
}

/** The icon editor's settings: where the picture comes from and how it's framed. x/y move it by a share of the icon's side. */
export interface IconEdit {
  kind: 'repo' | 'emoji' | 'letter' | 'file'
  /** the picture for repo and file, scaled down to 256px; saved beside projects.json (projects:iconSource), not in it */
  src?: string
  /** which of the repo's icons (projects:icons' path) */
  path?: string
  emoji: string
  letter: string
  zoom: number
  x: number
  y: number
  /** 'none', 'project' (the project's color) or a #hex */
  bg: string
  shape: 'round' | 'circle' | 'square'
  pad: number
}

/** 'agent' sets nothing, so the CLI's own configured default applies (e.g. Claude's auto mode). */
/** 'review' is read-only and asks the agent to review, not change, the code. */
export type PermissionMode = 'agent' | 'default' | 'acceptEdits' | 'auto' | 'dontAsk' | 'bypassPermissions' | 'plan' | 'review'
/** Plan and Review are stages, not ways of building: leaving them returns to the chat's `work` mode. */
/** Lowercase without accents, one character for one, so a match sits at the same place in the original (Meetings' search). */
export const fold = (s: string) => s.replace(/[^\x00-\x7f]/g, (c) => c.normalize('NFD')[0]).toLowerCase()
/** A guest's name: theirs, else their email's local part capitalized (ana.souza: Ana Souza). */
export const personName = (a: { name?: string; email: string }) =>
  a.name?.trim() || a.email.split('@')[0].split(/[._+-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')
const BRANCH_STOP = new Set(['the', 'and', 'for', 'with', 'when', 'that', 'from', 'into', 'que', 'para', 'com', 'dos', 'das', 'uma', 'quando', 'pra', 'pro', 'nos', 'nas'])
/** A branch named from the task: fix/… when it reads like a fix, else feat/…; the tracker's key first when it has one. */
export function branchFor(text: string, ref?: string) {
  const words = fold(text).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length > 2 && !BRANCH_STOP.has(w))
  const fix = /^(fix|bug|corrig|consert|repair|resolv)/.test(words[0] ?? '')
  const slug = [ref?.toLowerCase(), ...(fix ? words.slice(1) : words).slice(0, 5)].filter(Boolean).join('-').slice(0, 50).replace(/-+$/, '') || 'task'
  return `${fix ? 'fix' : 'feat'}/${slug}`
}

/** A GitHub search as the user typed it, in words; a "quoted phrase" stays one. */
export const searchWords = (q: string): string[] => q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []
export const isStage = (m: PermissionMode) => m === 'plan' || m === 'review'

/** One step of an agent's plan, as the Steps strip over a chat shows it. */
export interface PlanStep { text: string; status: 'pending' | 'active' | 'done' }
/** Each CLI's step status (Claude/OpenCode `in_progress`, Codex `inProgress`, all `completed`) as ours. */
export const planStep = (text: string, status?: string): PlanStep => ({ text, status: status === 'completed' ? 'done' : status === 'in_progress' || status === 'inProgress' ? 'active' : 'pending' })

/** One normalized event stream for every agent CLI. */
export type AgentEvent =
  | { t: 'turn_start'; accountId: string; model: string; effort?: string; ultracode?: boolean; fast?: boolean }
  | { t: 'text'; text: string }
  | { t: 'tool_start'; id: string; name: string; summary: string; input?: unknown }
  | { t: 'tool_result'; id: string; ok: boolean; summary: string; blocked?: true } // blocked: old Antigravity runs, skipped for want of an OK
  | { t: 'permission'; reqId: string; tool: string; summary: string; role?: string; forever?: true } // role: a team worker's, asked in its orchestrator's chat
  | { t: 'permission_done'; reqId: string; decision: PermissionDecision }
  | { t: 'question'; reqId: string; questions: Question[]; questionItemId?: string; ship?: boolean; blocked?: unknown } // blocked: an old Antigravity end-of-turn card, not shown
  | { t: 'question_done'; reqId: string; discarded?: boolean; answers: Record<string, string> | null } // null = dismissed
  | { t: 'plan'; reqId: string; plan: string }
  | { t: 'steps'; items: PlanStep[] } // the agent's own plan, whole, each time it changes: Claude's todos, Codex's and OpenCode's plan
  | { t: 'plan_done'; reqId: string; reply: PlanReply }
  | { t: 'notice'; text: string; update?: Provider; team?: boolean; shipped?: { pr: number; url: string; base?: string } } // update: offers to update that agent's CLI; team: the team was left here; shipped: /ship's pull request merged, so the chat offers a fresh start
  | { t: 'turn_end'; ctx?: number; costUsd?: number; tokens?: number } // tokens: what the agent wrote in the turn, where it says
  | { t: 'workflow'; wf: WorkflowView } // kept in the log once the workflow ends; while it runs, sent live only
  | { t: 'bg'; bg: BgTask } // the same: kept once the command ends, sent live while it runs
  | { t: 'error'; text: string }
  | { t: 'mcp'; accountId: string } // /mcp: a card listing that account's MCP servers for the chat's folder
  | { t: 'goal'; state: 'wait' | 'met' | 'ended'; text: string; n?: number; ms?: number; checks?: GoalCheck[] } // Claude's /goal paused for want of the user (`checks`: the ones with nothing done between them), was met (after `n` checks, in `ms`), or was ended
  | { t: 'react'; emoji: string; say?: true } // the agent's reaction to the user's message before it, shown under that message; `say`: with a few passing words

/** `always`: for the chat. `forever`: in every chat, offered where the agent can keep it (`forever` on the prompt): Claude writes the rule to its own user settings. */
export type PermissionDecision = 'allow' | 'always' | 'forever' | 'deny'

/** An MCP server of one account in one project, as /mcp shows it. */
export interface McpServer {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  error?: string
  /** where it's set up: project, user, local, claude.ai… (Claude); config.toml or its plugin (Codex) */
  scope?: string
  /** its tools' names */
  tools: string[]
  /** a claude.ai connector: signed in and out on claude.ai */
  managed?: boolean
  /** a remote server that may hold a sign-in: Sign out applies */
  oauth?: boolean
  /** a Codex plugin's or app's: turned on or off there, not here */
  fixed?: boolean
}
export type McpAction = 'reconnect' | 'login' | 'logout' | 'enable' | 'disable'
export type ChromeStatus = 'off' | 'ready' | 'reconnect' | 'unknown' | 'unavailable'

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
  /** The chat went on in a fresh session, briefed: from here the model knows only `brief` and what follows. `ctx`: how full it was; `auto`: at the threshold set in Settings; `from`: the chat it was handed from, when this one started from another's brief. */
  | { t: 'handoff'; brief: string; ctx: number; auto?: true; from?: string; ts: number }
  | ({ ts: number } & AgentEvent)

/** A replayed or truncated log has no live turn to answer its orphaned async questions. */
export function closeOrphanQuestions(entries: LogEntry[]) {
  const done = new Set(entries.flatMap((e) => e.t === 'question_done' ? [e.reqId] : []))
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.t === 'question' && e.questionItemId && !done.has(e.reqId))
      entries.splice(i + 1, 0, { t: 'question_done', reqId: e.reqId, answers: null, ts: e.ts })
  }
  return entries
}

/** One check of a /goal that found it not met; `reply`: what Claude answered it with, when that was all it did. */
export interface GoalCheck { at: number; reason: string; reply?: string }
/** Claude's /goal in a chat. It lives in the Claude session `sid`: on another account, or after a hand-off, it isn't there. */
export interface Goal {
  text: string
  sid: string
  since: number
  /** how many checks so far, and what the last one said and when */
  n: number
  reason?: string
  at?: number
  /** it stopped: nothing more to do without the user */
  stuck?: boolean
  met?: boolean
  /** ended while a turn runs: it goes when that turn does */
  ending?: boolean
}
export const goalOf = (m: ChatMeta | undefined): Goal | undefined => (m?.goal && m.sessions[m.model.accountId]?.id === m.goal.sid ? m.goal : undefined)

type PastTeam = { name: string; chats: Record<string, string> }
/** The teams a chat led and left, latest first. */
export const pastTeams = (m: ChatMeta): PastTeam[] => (m.pastTeam ? [m.pastTeam, ...(m.pastTeam.earlier ?? [])] : [])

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
  /** Provider session per account, so returning to an account resumes its own session. `fork`: a forked chat's, branched off on its next turn. `phone`: it was last told the user is on their phone, so their first message from the computer tells it they're back. `led`: the part in a team it was last told it has (chats.ts, roleOf). */
  sessions: Record<string, { id: string; seenUpTo: number; fork?: true; phone?: true; led?: string }>
  done?: boolean
  /** A workflow run: the workflow it belongs to, and the folder it ran in (kept out of the Sessions sidebar). */
  workflowId?: string
  cwd?: string
  /** Works in a git worktree of its own (cwd) on this branch, picked in the composer before its first message. */
  worktree?: { branch: string }
  /** A chat about a recorded meeting (live Q&A or its summary): it works in the meeting's folder. */
  meetingId?: string
  /** Folders outside cwd the agent may use (/add-dir). */
  dirs?: string[]
  /** /chrome: Claude gets the Chrome extension's browser tools in this chat. */
  chrome?: boolean
  /** An orchestrator: its team as it was when started, each role's chat, the chat whose plan it took (`from`), paused by Stop now. */
  team?: { id: string; name: string; instructions: string; workers: Worker[]; chats: Record<string, string>; from?: string; paused?: boolean }
  /** A former orchestrator that went on alone: its team's name and each role's chat, read only now. */
  pastTeam?: PastTeam & { earlier?: PastTeam[] } // earlier: the teams it led before that one, latest first
  /** A team worker: the orchestrator chat it works for, and its role there. Only the orchestrator talks to it. */
  lead?: { chatId: string; role: string }
  /** Tests a GitHub PR in its checkout (Review): kept out of the Sessions sidebar, opened from the PR's Test tab. */
  pr?: { repo: string; number: number }
  /** Questions about a GitHub PR, asked from its Review (Ask): a session of the PR's project, in its checkout when it has one. */
  ask?: { repo: string; number: number }
  /** Works in someone else's code (a PR's branch): the agent settings in that folder aren't loaded (chats.untrustedIn). */
  untrusted?: true
  /** A question across recorded meetings (Meetings' Ask), read only in ~/those-guys/meetings: what it's about (All meetings, a label…) and the meetings it reads; `all`: every one, the new ones too (an empty `ids` otherwise is a scope with no meetings). */
  meetingsAsk?: { scope: string; ids: string[]; all?: true }
  /** A prompt set to send later (the composer's Send later): at `at` (ms), sent as a normal message. */
  scheduled?: { text: string; images?: string[]; at: number }
  /** Sent one by one, each once the agent is done with the last (Tab in the composer, "When it's done" on the phone). */
  queue?: { id: string; text: string; images?: string[] }[]
  /** The turn is over but the queue waits for the user: the agent asked something, was stopped, or failed. */
  held?: 'ask' | 'stop' | 'error'
  /** Prompts Claude scheduled in this chat with /loop (CronCreate, or ScheduleWakeup's `at`): the app sends each as a message when due and the chat is idle. */
  crons?: ChatCron[]
  goal?: Goal
  /** What the agent is doing on the last prompt, in a few words ("Adding drag-and-drop…"), written by the cheapest model; the pane's header shows it. */
  doing?: string
  /** A loop's run (with workflowId): its turns, last check and state. */
  loop?: LoopRun
  /** A session that follows up on runs of a loop (started from its Runs): the loop and the runs' chats. */
  followUp?: { loopId: string; runs: string[] }
  /** Desk only: pinned at the top of the list, archived out of it, in a collection (organization only), and the sources each turn gets. */
  desk?: { pinned?: boolean; archived?: boolean; collection?: string; sources?: DeskSource[] }
}

/** What an agent can react to a message with: its React tool (Claude), or a reply that is just one of these (any agent). */
export const REACTIONS = ['👍', '❤️', '🎉', '🚀', '👀', '✅', '😂', '🙏'] as const
const bare = (s: string) => s.replace(/\uFE0F/g, '').trim()
/** The reaction `s` is, if it is exactly one (with or without its variation selector). */
export const reactionOf = (s: string): string | undefined => REACTIONS.find((r) => bare(r) === bare(s))

/** A turn /ship started by itself (its review, a check-in on the watched pull request): the prompt's first line, shown in the chat as one quiet row instead of a message of yours. */
export const SHIP_TURN = /^(?:Scheduled check-in|Review) · #\d+[^\n]*(?=\n)/

/** One /loop job of a chat. `last`: the minute it last matched; `due`: matched while the chat was busy, sent once it's free. `watch`: /ship's, due when its pull request changes instead of at a time. */
export type ChatCron = { id: string; prompt: string; cron?: string; at?: number; recurring: boolean; createdAt: number; last?: string; due?: true; watch?: PrWatch }
/** A pull request /ship watches from a chat, in `cwd`: how it stood when last looked at (`snap`), the turns it has woken (`passes`), `fresh` while what the last turn did to it (its push, its replies) isn't in `snap` yet, and `log`: why each of those turns woke. */
export type PrWatch = { pr: number; url: string; cwd: string; snap?: PrSnap; passes: number; fresh?: true; log?: string[]; tree?: PrTree; bots?: string[]; reviewed?: string; rounds?: number; readOnly?: true } // readOnly: not checked out here (another repository, a fork): read, never changed
/** One finding of a review the app ran (/ship's review again): who found it in `by`, the rest as ReportFindings has it. */
export type ReviewFinding = { file: string; line?: number; summary: string; short_summary?: string; failure_scenario?: string; by?: string[]; outcome?: 'fixed' | 'skipped' | 'no_change_needed' }
/** Where a pull request given to /ship by its URL is worked on when the chat's checkout is on another branch: a worktree (`dir`, detached at the head of `branch`), removed when the watch ends. */
export type PrTree = { dir: string; branch: string }
/** What a watch compares: open or not, the head commit, its checks, a conflict with the base, and how many comments and reviews it has. */
export type PrSnap = { state: string; head: string; ci: 'ok' | 'fail' | 'pending' | ''; conflict: boolean; notes: number; checks?: { name: string; st: 'ok' | 'fail' | 'run' }[] }
/** A /loop running somewhere: in an app chat (`chatId`), or in a Claude Code session outside the app (`pid`, read from its transcript). */
export type SessionLoop = { id: string; prompt: string; cron?: string; next?: number; recurring: boolean; title: string; cwd: string; chatId?: string; projectId?: string; pid?: number; watch?: true; detail?: string }

/** Something attached to a Desk chat, offered on every turn. `key` says what it is: m: meeting, t: task, p: project, f: file, i: image. `dir`: a folder it may read; `path`: the file. */
export type DeskSource = { key: string; label: string; text: string; dir?: string; path?: string }
/** A Desk collection: chats grouped by name, nothing more. */
export type DeskCollection = { id: string; name: string }
/** A Desk output's saved version: its content hash (the revision), when it was recorded and its size. */
export type DeskVersion = { hash: string; ts: number; size: number }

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
  /** The Google Calendar event it was recorded from. */
  event?: CalEvent
  /** When its summary was last added to that event's description. */
  onEvent?: number
  /** The summary template it's summarized with (a SummaryTemplate id); none is Auto. */
  template?: string
  /** Notes written for its event before (or without) recording it: no transcript yet, `startedAt` the event's. */
  prep?: boolean
  /** The user edited summary.md since it was written: regenerating keeps their version as summary.edited.md. */
  edited?: boolean
  /** Summarized on its own once it stopped (Settings → Meetings): waiting until `at`, `running`, failed (`error`), or left out (`skipped`). */
  auto?: { at?: number; running?: boolean; error?: string; skipped?: 'short' | 'label' }
  /** In person, through one microphone: who else is in the room. Its transcript's lines start **Room**, until an agent reads it and puts their names on (`named`). */
  room?: string[]
  named?: 'running' | 'done'
  /** Its audio, kept when asked for (Mac): one file per recording run, from `at` to `end` (epoch ms; no end while it records). Empty once deleted; none when it never had any. */
  /** This and the two below live in the meeting's audio.json, not meeting.json: this computer's only, like the audio itself (Sync leaves both out). */
  audio?: { file: string; at: number; end?: number }[]
  /** Its audio stays until deleted by hand (Settings → Meetings deletes the others after a while). */
  audioKeep?: boolean
  /** It was last recorded without audio: recording into it again doesn't keep any either, whatever Settings says. */
  audioOff?: boolean
  /** Taken in from a file someone shared (shared/meetingFile.ts): who shared it, its id on their computer, when it was imported. */
  from?: { name: string; id: string; at: number }
}
/** A shared meeting's file before it's imported: what it holds, the meeting it would replace (imported before), and the calendar events it could be (`best`: the first is likely it). */
export type MeetingImport = { title: string; by: string; startedAt: number; endedAt?: number; lines: number; summary: boolean; dup?: string; events: CalEvent[]; best: boolean }
/** A meeting's audio files: audio.m4a, then audio-2.m4a… for each time it was recorded into again. */
export const AUDIO_FILE = /^audio(?:-\d+)?\.m4a$/
/** When a meeting's audio is deleted on its own: `days` (Settings → Meetings; 0 never) after it ended; none when it's kept. */
export const audioExpires = (m: Meeting, days: number) => (!m.audio?.length || m.audioKeep || !days ? undefined : (m.endedAt ?? m.startedAt) + days * 86_400_000)

/** What the app keeps on disk (Settings → Storage), in bytes. `cats`: everything, by kind; meetings and artifacts also one by one, to clean up. */
export interface StorageUsage {
  cats: { id: 'worktrees' | 'artifacts' | 'app' | 'meetings' | 'desk' | 'chats' | 'reviews' | 'other'; bytes: number }[]
  meetings: { id: string; title: string; startedAt: number; endedAt?: number; bytes: number; audio: number; keep?: boolean; expires?: number }[]
  artifacts: { projectId: string; project: string; name: string; ts: number; bytes: number }[]
}
/** How a summary is laid out: built in, or a file in ~/those-guys/meetings/templates. */
export interface SummaryTemplate {
  id: string
  name: string
  sections: string[]
  instructions: string
}
/** A meeting found by Meetings' search: its first match (the name, a summary line, or a transcript line and its time) and how many it has. */
export interface MeetingHit {
  id: string
  where: 'name' | 'summary' | 'notes' | 'transcript'
  text: string
  at?: string
  n: number
}
/** An action item: from a summary's actions.json (written by the summary chat), or read off an older summary's action items. */
/** `due`: YYYY-MM-DD (free text in older actions.json); `at`: the transcript's hh:mm:ss where it was agreed; `done`/`doneAt`: ticked by the user (actions.json only); `earlier`: carried on from an earlier meeting; `question`: an open question, ticked once answered. */
export type ActionItem = { text: string; owner?: string; due?: string; at?: string; done?: boolean; doneAt?: number; earlier?: boolean; question?: boolean }
/** An actions.json item and its place in the file (what a tick points at); on Meetings' home also its meeting and whether it's the user's. */
export type StoredItem = ActionItem & { i: number }
export type OpenItem = StoredItem & { id: string; mine: boolean }
/** Tasks' own notes on an item (tasks.json): looked at, snoozed till, dismissed, and where its work started (project, branch, chat). */
export type TaskMark = { seen?: true; snooze?: number; gone?: true; pid?: string; branch?: string; chatId?: string }
/** A row in Tasks: a meeting's action item (`id`, `i`), one made in Tasks, or an issue assigned to you in Jira or Linear (`ref`, `url`, read only). */
export type Task = ActionItem & TaskMark & { key: string; source: 'meeting' | 'local' | 'jira' | 'linear'; mine: boolean; id?: string; i?: number; ref?: string; url?: string; label?: string; status?: string; priority?: string; kind?: string; reporter?: string; doing?: boolean } // status, priority, kind (issue type), reporter (display name): Jira's; doing: in progress there
/** Before a meeting: the last related one and what was still open after it (`known`: from its actions.json, so done ones are out). */
export interface MeetingBrief {
  id: string
  title: string
  startedAt: number
  items: ActionItem[]
  known: boolean
}
/** A Google account connected for Calendar (main/gcal.ts), with its calendars and which ones count. */
export interface GAccount {
  email: string
  calendars: { id: string; name: string; color: string; on: boolean }[]
  /** Why it can't be read now (signed out, revoked…). */
  error?: string
}
/** An event from a connected calendar: a timed one you haven't declined. */
export interface CalEvent {
  /** The same meeting read from two accounts (or calendars) is one: iCalUID and start. */
  key: string
  account: string
  calendarId: string
  id: string
  title: string
  start: number
  end: number
  color: string
  /** The others invited (not you), without rooms. */
  attendees: { name?: string; email: string }[]
  meetUrl?: string
  htmlLink?: string
  /** You organize it, or guests may edit it: its description can take the summary. */
  editable: boolean
  /** Who it's for, guessed from past meetings and the guests' email domains. */
  label?: string
}
/** A channel, or a person (`person`) to DM. */
export type SlackChannel = { id: string; name: string; private: boolean; person?: boolean; member?: boolean }
export type MeetingLang = 'pt-BR' | 'en-US'
export const MEETING_LANGS: Record<MeetingLang, string> = { 'pt-BR': 'Português', 'en-US': 'English' }
/** What a workflow can run on besides a schedule: a meeting's transcript being complete, or its summary written. */
export type MeetingEvent = 'meeting-transcript' | 'meeting-summary'
/** Input devices by Core Audio uid; `default` is the system default input's uid. */
export type MicList = { default: string | null; list: { uid: string; name: string }[] }
export type MeetingState = { id: string; warn?: string; micMuted?: boolean; room?: boolean; speechNotice?: string; status: 'starting' | 'installing' | 'recording' | 'paused' | 'stopping' | 'stopped' | 'error'; error?: string; /** stopped by itself: the call ended, or no one spoke */ why?: 'call' | 'quiet'; /** the mic picked; '' the system default */ mic?: string; /** its audio is being kept */ audio?: boolean }

/** An open GitHub PR where the user is asked to review or is assigned (main/prs.ts, through gh). */
export interface Pr {
  repo: string // owner/name
  number: number
  title: string
  author: string
  url: string
  updatedAt: number
  draft: boolean
  reviewer: boolean // asked to review
  assignee: boolean
  projectId?: string // the open project whose remote is this repo
  guide?: { steps: number; done: number } // once a guide is written: its steps, and how many are ticked
  writing?: boolean // an agent is writing its guide right now
  reviewing?: boolean // an agent is reviewing it right now
  waiting?: number // its review's comments not sent to GitHub yet (drafts, and the agent's suggestions)
  size?: { add: number; del: number; files: number }
  checks?: 'ok' | 'fail' | 'pending' // its checks at its last commit; none: it has none
  reviewedAt?: number // your last review of it on GitHub, from here or not
}
/** A comment on a line of a PR's diff: the new side (RIGHT), or the old one (LEFT) for a removed line. */
export interface LineComment { path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string; startLine?: number; file?: boolean } // startLine: a multi-line comment's first line, same side; file: on a line the diff doesn't show, so it goes on the file as a whole
/** A PR opened in Review: what gh says about it, and where it's checked out. */
export interface PrDetail {
  repo: string
  number: number
  title: string
  author: string
  url: string
  draft: boolean
  createdAt: number
  body: string
  base: string
  head: string
  headSha: string
  additions: number
  deletions: number
  files: { path: string; additions: number; deletions: number }[]
  checks: { name: string; state: 'pass' | 'fail' | 'pending' }[]
  commits: { sha: string; title: string; author: string; at: number }[] // oldest first
  comments: (LineComment & { id: number; author: string; at: number })[] // on GitHub, on lines of this diff
  projectId?: string
  checkout?: string // the folder it's checked out in, when it is
  checkoutSha?: string // the commit there, which can be behind headSha
}
/** Where a finding came from: one of the PR's context sources (its id), the PR itself ('pr': title, description, comments), or a web page (an https URL). */
export interface CtxRef { source: string; where?: string; quote?: string } // where: the part of it (acceptance criterion 3, turn 7, a decision at 14:32); quote: what it says there
/**
 * What a PR's guide and review read besides the diff, found with no agent: a Jira or Linear issue it names, a meeting (or a
 * task one left) about it, an agent session on its branch. id: stable across reads (jira:BILL-212, task:<key>, session:<id>);
 * on: read by the next guide or review (the user can leave one out); why: how it was found.
 */
export interface ContextSource { id: string; kind: 'jira' | 'linear' | 'meeting' | 'task' | 'session'; title: string; url?: string; why: string; on: boolean; meetingId?: string; at?: number }
export type Severity = 'critical' | 'high' | 'medium' | 'low'
/** What main finds in the PR with no agent: what it touches, leftovers on its added lines, and known holes (OSV, secrets, risky code, the repo's open alerts). */
export interface PrFacts {
  risk: { kind: 'sensitive' | 'migration' | 'untested' | 'size' | 'ci'; text: string; files?: string[] }[]
  slop: { kind: 'debug' | 'todo' | 'weakened'; text: string; file: string; line?: number }[]
  vulns: { pkg: string; version: string; id: string; cve?: string; severity: Severity; summary: string; url: string; file: string; ours: boolean }[] // ours: the PR adds or bumps it
  secrets: { text: string; file: string; line?: number; ours: boolean }[]
  patterns: { text: string; file: string; line: number }[]
  alerts: number // open Dependabot alerts on the repo, not from this PR
}
/** What the agent writes from the PR's diff and checkout: how to read it, what to confirm by looking, how to test it. */
export interface ReviewGuide {
  headSha: string // the commit it was written for; newer commits make it stale
  purpose?: string // the PR's intent in one plain sentence (from its title, description, comments and context), shown big atop the guide
  overview: string
  steps: { title: string; text: string[]; files: string[]; checks: { title?: string; claim: string; file: string; line?: number; end?: number; priority?: number; ctx?: CtxRef[] }[]; preview?: string }[] // claim: what to do and what to see; line..end: the section to read; priority: 0-3, a bug the agent found (P0 worst); ctx: what it comes from; preview: HTML of the UI it changes
  highlight?: string // HTML: a mock-up or diagram of the PR's most valuable change
  flow?: { title?: string; before: string[]; after: { name: string; mark?: 'added' | 'changed'; step?: number }[] } // older guides only: no longer asked for
  tests: { run?: string[]; manual: string[]; agent: string }
  /** Intent drift: each thing asked of the PR and how the diff stands on it, and the behaviour it changes that nobody asked for. */
  // why: what makes it so; question: what to ask the author (an unsure ask, an extra: the author's assumption)
  asks?: { text: string; state: 'done' | 'partial' | 'missing' | 'unsure'; file?: string; line?: number; ctx?: CtxRef[]; why?: string; question?: string }[]
  extra?: { text: string; file?: string; line?: number; ctx?: CtxRef[]; why?: string; question?: string }[]
  /** The agent's read of agent leftovers (a helper that exists already, dead code, an abstraction nobody asked for, off the repo's patterns, a filler description) and security holes. */
  slop?: { text: string; file?: string; line?: number }[]
  security?: { text: string; severity: Severity; file?: string; line?: number; ctx?: CtxRef[] }[]
  /** Set by main: what it found itself, the sources read (as they were), and the last guide's score. */
  facts?: PrFacts
  sources?: ContextSource[]
  prev?: { total: number; sha: string }
}
/** A line comment an agent suggests for your review, on the new side of the diff. */
export interface Suggestion { path: string; line: number; priority?: number; title: string; body: string; against?: number; ctx?: CtxRef[] } // against: the `at` of the rule (ReviewLesson) it goes against; ctx: what it comes from
/** What a suggestion is known by across reviews: a re-review doesn't raise one the user accepted or dismissed. */
export const suggestionKey = (s: Pick<Suggestion, 'path' | 'title'>) => `${s.path} — ${s.title}`
/**
 * Something learned of how you review, kept per repo for the agent's later reviews of it: one of its comments you kept
 * (title, body; edited: as you rewrote it) or dismissed (why: your reason, if you gave one), or a PR you requested changes
 * on (title: the PR's, body: why, comments: yours). One dismissed with a reason is a rule the agent may go against only
 * once, for a real bug; dismissed again then, it's firm: never raised again. rule: the comment and reason, generalised by a cheap model.
 */
export interface ReviewLesson { kind: 'kept' | 'dismissed' | 'changes'; title: string; body: string; edited?: string; why?: string; rule?: string; firm?: boolean; comments?: string[]; at: number }
/** A rule: a comment dismissed with a reason. */
export const isRule = (l: ReviewLesson) => l.kind === 'dismissed' && !!l.why?.trim()
/** A repo's review memory: its lessons, learned and sent with every review while `on`. */
export interface ReviewMemory { on: boolean; list: ReviewLesson[] }
/** A custom instruction saved for a repo: sent to the agent with every guide and review of it while `on`. */
export interface GuideInstruction { text: string; on: boolean }
/**
 * ~/those-guys/reviews/<owner>/<repo>/pr-N.json. `done` keys: s<i> a step (its spot-checks with it), t<i> a manual test,
 * f:<path> a file, a:<itemKey> a scorecard item asked of the author. Notes are per step title, so a rewritten guide keeps them.
 */
export interface ReviewState {
  guide?: ReviewGuide
  done: Record<string, boolean>
  notes: Record<string, string>
  testChatId?: string
  testSteps?: string[] // the hand steps an agent testing alone was given: its PASSED line is numbered on them, ticked only while the plan is the same
  /** Its Ask chats, oldest first: the last one is open in the PR until it's done. */
  asks?: string[]
  submitted?: { at: number; event: string }
  drafts?: (LineComment & { sha: string })[] // line comments waiting for the review, each on the diff of its commit
  questions?: string[] // asked from the scorecard with no line of the diff to go on: in the review's message
  /** The agent's last review of the diff at `sha`: its comments not accepted or dismissed yet. */
  suggested?: { sha: string; at: number; model: ModelChoice; list: Suggestion[]; sources?: ContextSource[] }
  dropped?: string[] // suggestionKey of each one accepted or dismissed
  /** Context sources (ContextSource.id) the user left out of this PR's guides and reviews. */
  ctxOff?: string[]
}
export type ReviewEvent = 'approve' | 'request-changes' | 'comment'
/** How a PR is tested: with the user saying what to check, or by the agent alone. */
export type TestMode = 'together' | 'alone'

/** hh:mm:ss, `ms` after the meeting started: the transcript's clock, and its snapshots' names (with - for :). */
export const meetingClock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000)), p = (n: number) => String(n).padStart(2, '0')
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` // past 24h too, like meetingd's snapshot names
}

/** A snapshot summary.md shows next to what was said about it, on its own line: ![what it shows](snapshots/hh-mm-ss.jpg). */
export const SNAPSHOT_LINE = /^\s*!\[([^\]\n]*)\]\(snapshots\/(\d\d-\d\d-\d\d\.jpg)\)\s*$/
/** summary.md without its snapshot lines, where only its text goes (search, calendar notes, plain-text Slack); with `only`, without just those files' lines. */
export const withoutSnapshots = (md: string, only?: string[]) =>
  md.split('\n').filter((l) => { const s = SNAPSHOT_LINE.exec(l); return !s || (!!only && !only.includes(s[2])) }).join('\n').replace(/\n{3,}/g, '\n\n')

/**
 * What a meeting's folder holds, said once for the agents that read it: the note every chat gets, a meeting's own chat's, Ask's and INDEX.md's
 * header are all built on this, so they can't drift apart. A file added to the folder, or a change to these, is described here.
 */
export const MEETING_FILES =
  "meeting.json (its name, label: the company it's for or Personal, language, startedAt and endedAt in epoch ms, event: its calendar event with the guests, from: who shared it, when it was imported from someone else), " +
  'summary.md once summarized (read it first: it is usually enough), ' +
  'transcript.md (what was said, a line each as "**Me** [hh:mm:ss]: …", the time counted from the meeting\'s start; **Me** is the user and **Them** the other participants; ' +
  "one recorded in person or imported has the speaker's name there instead, with a ? when it's a guess and **Room** when unknown, and an imported one has no Me), " +
  "notes.md (the user's own notes, if they took any), " +
  'actions.json once summarized ({"open": […]}: its action items and open questions, each with text, owner, due, at: when it was agreed, done once ticked) ' +
  'and snapshots/ (pictures of screens shared, named hh-mm-ss.jpg by when they were shown).'
/** The file in ~/those-guys/meetings that lists every meeting on a line (backend/meetings.ts writes it). */
export const MEETINGS_INDEX = 'INDEX.md'

/** A transcript line: who (Me, Them; in an in-person meeting Room, or a name, with a ? when it's a guess), its clock, what was said. */
export const TRANSCRIPT_LINE = /^\*\*([^*\n]+)\*\* \[(\d\d:\d\d:\d\d)\]: (.*)$/
/** One transcript line as written to transcript.md; `ms` is the time since the meeting started. */
export function transcriptLine(who: 'me' | 'them' | 'room', ms: number, text: string): string {
  return `**${who === 'me' ? 'Me' : who === 'room' ? 'Room' : 'Them'}** [${meetingClock(ms)}]: ${text}\n\n`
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
  /* A loop's parts (all optional: a workflow without them runs once, as before). */
  /** When: an issue assigned to you in a tracker starts a run (polled while the app is open); its type and project keys narrow it ([] = any). */
  source?: LoopSource | null
  /** When: a cheap model must agree the issue fits this sentence before a run starts. */
  onlyIf?: string
  /** Where, "From the ticket": a tracker project key (API) to the folder its issues are worked in. */
  projectMap?: Record<string, string>
  /** Until: done when all of these hold, checked after every turn by the cheapest model ([] = runs once). */
  until?: string[]
  /** Until: a command that must exit 0, run in the run's folder after every turn. */
  check?: string
  /** Until: an agent that checks instead of the cheapest model, reading the run's folder (read-only). */
  checker?: ModelChoice
  /** Until: plus the ticket's own acceptance criteria. */
  acceptance?: boolean
  /** When: also the matching tickets already there when it's turned on, not only new ones. */
  backlog?: boolean
  /** Budget: turns per run before it pauses with a recap (default 12). */
  turns?: number
  /** Budget, on a plan account: at most this % of each 5-hour window / of the week, for this loop. */
  pct5h?: number
  pctWeek?: number
  /** Then: open a draft PR from its worktree when it's met (older recipes; `then` replaces it). */
  draftPr?: boolean
  /** Then: what happens when it's met, all at once (a PR first), each with what follows if it works or fails. */
  then?: ThenAction[]
  /** Where its boxes sit on the Build canvas, by box id; boxes not here are laid out by themselves. */
  layout?: Record<string, [number, number]>
  /** Tell me: a macOS notification when a run pauses or fails (the app's bell always has it). */
  notifyPause?: boolean
  /** Tell me: flag a met run's PR when any of these is true. */
  flagIf?: string[]
  /** derived, never written to the recipe */
  error?: string // the recipe couldn't be read; it never runs
  held?: true // sync brought it in or changed it: off here until you turn it on (workflows.holdSynced)
  modelGone?: string // the pinned model the agent no longer offers; runs use its default
  runs?: WorkflowRun[] // newest first
  followUps?: WorkflowRun[] // sessions that follow up on its runs, newest first
}

export interface WorkflowRun {
  chatId: string
  cwd: string
  projectId: string
  at: number
  status: 'running' | 'needs' | 'ok' | 'error' | 'stopped'
  /** A loop's run: how far it got and why it stopped. */
  loop?: LoopRun
  /** A loop run's agent steps (Then): each its own chat in the run's folder. */
  steps?: { chatId: string; status: WorkflowRun['status']; at: number }[]
  /** A follow-up session (in `followUps`): its title and the runs it covers. */
  followUp?: { title: string; runs: string[] }
}

/** The app's bell: something waiting on you, newest first (loops write to it). */
export interface InboxItem {
  id: string
  at: number
  tone: 'ok' | 'warn' | 'err'
  title: string
  body?: string
  loopId?: string
  chatId?: string
  url?: string
  /** what its button does: review the PR, keep a paused run going, start a waiting one now, open the run, resume a paused loop; keep or drop learned facts; open You; fix Slack */
  act?: 'review' | 'keep' | 'now' | 'open' | 'resume' | 'fact' | 'you' | 'slack'
  /** act 'fact': the facts it asks you to keep */
  factIds?: string[]
  read?: boolean
}

/**
 * Something those guys knows about you, one sentence: read from an app you connected (and again when it's read
 * again), learned in a loop's run (waiting for you to keep it), or said by you. Loops read the kept ones at the start
 * of every run; chats too when you let them.
 */
export interface Fact {
  id: string
  text: string
  src: 'git' | 'github' | 'jira' | 'linear' | 'slack' | 'calendar' | 'mac' | 'learned' | 'said'
  /** an app's fact: the one replaced when the app is read again (unless you corrected or forgot it) */
  key?: string
  state: 'kept' | 'pending' | 'gone'
  at: number
  /** learned in this loop's run */
  loopId?: string
}
/** What those guys knows about you (brain.json): the facts, when you last looked, whether chats read it, when loops used it. */
export interface Brain {
  facts: Fact[]
  seenAt: number
  chats?: boolean
  uses?: number[]
}
/** Who you are in the apps You shows, as read now. */
export interface YouApps {
  github: string | null | 'missing' // your login, null when gh is signed out
  jira: { site: string; name: string; who: string }[]
  linear: string | null
  calendar: string[] // the Google accounts
  calendarOn: boolean // this build can connect Google
  atlassian: boolean // this build can sign in with Atlassian
  slack: SlackState | null
}
/** Slack as connected: the workspace, whether it hears (an app-level token, Socket Mode), who you are there, why it stopped hearing. */
export interface SlackState {
  team: string
  appId?: string
  listening: boolean
  me?: { id: string; name: string }
  error?: string
}

/** A loop's own state: tickets it has seen (its first look only marks them), its share of each plan window by `account:window`, errors in a row, why it paused itself, tickets it skipped. */
export interface LoopState {
  seen?: string[]
  primed?: boolean
  /** The tickets already there got their runs (a loop with `backlog`). */
  backlogDone?: boolean
  usage?: Record<string, { reset: number; used: number }>
  errors?: number
  paused?: string
  skipped?: { ref: string; why: string; at: number }[]
  /** GitHub `updated`: the PRs its own runs were at work on at the last look. */
  busy?: string[]
}

/**
 * A loop's When from an app: an issue assigned to you in Jira or Linear (`types`, project keys and, on Jira, `reporters` and `statuses` narrow it), or a
 * Slack message (`on`: you react with `emoji`, someone mentions the app, a new message, a DM to the app) in `channels`
 * ([] = any it's in), counting only your own reaction or message when `who` is 'me'. Or GitHub (`event`): an issue assigned to you, a PR
 * whose review is asked of you, a PR of yours whose checks fail or that got changes requested, every PR opened in `repos`, or
 * every change (commits, comments, reviews) to an open PR in `repos` (`updated`).
 */
export interface LoopSource {
  kind: 'jira' | 'linear' | 'slack' | 'github'
  types: string[]
  projects: string[]
  /** Jira: only issues one of these reported (a part of their name, any case or accent). */
  reporters?: string[]
  /** Jira: only issues in one of these statuses (any case); resolved ones too, so Done works. */
  statuses?: string[]
  on?: 'react' | 'mention' | 'message' | 'dm'
  emoji?: string
  channels?: string[]
  who?: 'me' | 'anyone'
  event?: GithubEvent
  /** GitHub: only in these repos (owner/name); [] = any, except `pr` and `updated`, which need them. */
  repos?: string[]
  /** GitHub: only issues or PRs with one of these labels (any case). */
  labels?: string[]
  /** GitHub: only ones opened by one of these logins (any case); a leading - leaves that one out (-dependabot). */
  authors?: string[]
  /** GitHub: more of GitHub's own search, as typed there (base:main -label:wip). */
  query?: string
}
export type GithubEvent = 'issue' | 'review' | 'checks' | 'changes' | 'pr' | 'updated'
/**
 * One thing a loop does when it's met: open a draft PR, message Slack (`to`: 'me' or a #channel; `text` with {pr},
 * {summary}, {issue.key}, {issue.title} filled in, empty for its last reply), a further turn of its agent (`text`: what
 * to do), a shell command in its folder (`text`), or a macOS notification (`text`, filled in like Slack's; empty: the PR or its last reply). `ok` runs when it worked, `fail` when it didn't.
 */
export interface ThenAction {
  id: string
  kind: 'pr' | 'slack' | 'agent' | 'command' | 'notify'
  text?: string
  to?: string
  /** An agent step on another agent: its own chat in the run's folder (unset: the run's agent, in its chat). */
  model?: ModelChoice
  /** A PR opened ready for review instead of as a draft. */
  ready?: boolean
  ok?: ThenAction[]
  fail?: ThenAction[]
}
/** A loop run's state, kept on its chat: turns done of `max`, the last check, and why it's waiting. */
export interface LoopRun {
  loopId: string
  item?: { ref: string; title: string; url: string; source: LoopSource['kind']; thread?: { channel: string; ts: string }; outside?: true; others?: true } // outside: a PR by someone who can't push to its repo; others: a Slack message someone else wrote
  /** Its first prompt, not sent yet: it waits for your OK (it would work on a stranger's code), or couldn't start (the plan's budget, its loop changed elsewhere). */
  held?: string
  /** It stopped to say its loop was changed on another computer: your answer to that puts the loop back in use (loops.changed). */
  changed?: true
  turn: number
  max: number
  /** running; paused (a turn limit, an error, the app closed: Keep going); waiting (the plan budget, until `resumeAt`); met; failed (impossible, or an error); stopped by you */
  status: 'running' | 'paused' | 'waiting' | 'met' | 'failed' | 'stopped'
  why?: string
  resumeAt?: number
  checks?: { text: string; ok: boolean }[]
  /** what each turn did, one line each, from the check */
  did?: string[]
  flags?: string[]
  pr?: string
  branch?: string
  /** % of the account's 5h window this run used, as its readings rose during its turns */
  used?: number
}

/** A worker on a team: works in its orchestrator's permission mode ('lead') or read only ('review'). */
export interface Worker {
  role: string
  model: ModelChoice
  mode: 'lead' | 'review'
  brief: string
  /** The orchestrator may run as many copies as it sees fit ("implementer 2", "implementer 3"…), each its own chat. */
  many?: boolean
  /** With `many`: at most this many at once, the first included (unset: no limit). */
  max?: number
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
export interface WorkflowDraft extends Partial<Pick<Workflow, 'source' | 'onlyIf' | 'backlog' | 'projectMap' | 'until' | 'check' | 'acceptance' | 'turns' | 'pct5h' | 'pctWeek' | 'draftPr' | 'then' | 'notifyPause' | 'flagIf'>> {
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

/** A listening TCP port (main/ports.ts). */
export interface Listener {
  port: number
  pid: number // 0 for a Docker mapping whose host process this user can't see
  process: string // vite, node, python3, com.docker.backend…
  bind: 'local' | 'lan' // loopback only, or reachable from the network
  projectId?: string // the open project it runs for
  project?: string // that project's name, else the folder it runs in (named from its .git or package.json)
  folder?: string // that folder, when it isn't an open project: "Open as project"
  ptyId?: string // the app's shell it runs under
  dead?: boolean // left behind: its project is open but the shell that started it is gone
  rss: number // KB
  uptime: number // seconds
  docker?: { id: string; name: string; image: string; target: number }
  share?: string // public URL while shared
}
export interface Ports {
  list: Listener[]
  tunnel: 'ngrok' | null // ngrok is installed: Expose shows
  docker: boolean // docker is installed: the Docker section and its cleanup show
}
/** What Docker cleanup removes: stopped containers, dangling or all unused images, build cache, unused networks or volumes, or all but volumes. */
export type DockerPrune = 'containers' | 'images' | 'allImages' | 'cache' | 'networks' | 'volumes' | 'system'
/** `docker system df`: per kind, how many there are, how many are in use, and the space cleanup would free ("1.2GB"). */
export type DockerDisk = Record<'images' | 'containers' | 'volumes' | 'cache', { total: number; active: number; reclaimable: string }>
/** A shell pane failed to bind `port`: offer to run the same command on `to`. */
export interface PortConflict {
  ptyId: string
  projectId: string
  project: string
  port: number
  to: number
  cmd: string | null // `original` moved to `to`; null when it can't be moved from outside (a port written in the code)
  original: string | null // the command that failed, when the shell knows it
  holder: { pid: number; process: string; project?: string; docker?: string } | null
  again: boolean // the rerun on another port hit it too: the port is set in the code, so no second move
}

const ACTIONS = /^#{1,6}\s*\W*\s*(action items?|next steps|itens de a[çc][ãa]o|a[çc][õo]es|pr[óo]ximos passos|tarefas|encaminhamentos)/i
export const QUESTIONS = /^#{1,6}\s*\W*\s*(open questions?|perguntas( em aberto)?|quest[õo]es em aberto|d[úu]vidas)/i
const BULLET = /^\s*(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*\S)/
/** Where a summary's action items are (or its open questions, with QUESTIONS): the bullet lines under that heading. */
export function actionLines(lines: string[], heading = ACTIONS): number[] {
  const out: number[] = []
  const from = lines.findIndex((l) => heading.test(l.trim()))
  for (let i = from + 1; from >= 0 && i < lines.length && !/^#{1,6}\s/.test(lines[i]); i++) if (BULLET.test(lines[i])) out.push(i)
  return out
}
/** The bullets under a summary's action items heading; "**Owner:** text" or "Owner: text" gives the owner. */
export function actionItems(summary: string): ActionItem[] {
  const lines = summary.split('\n')
  return actionLines(lines).map((n) => {
    const b = BULLET.exec(lines[n])!
    const o = /^\*\*([^*]+?):?\*\*:?\s*(.+)$/.exec(b[1]) ?? /^(\p{Lu}[\p{L}'.-]*(?:\s+(?:\p{Lu}[\p{L}'.-]*|d[aeo]s?)){0,3}):\s+(.+)$/u.exec(b[1]) // "**Name:** text" or "Name Surname: text"
    return o ? { text: o[2], owner: o[1].trim() } : { text: b[1].replace(/\*\*/g, '') }
  })
}
