import type { DarkTheme, LightTheme, Sound, Provider, ModelChoice } from './types'
import type { Lang, LangPref } from './i18n'

export interface Detected {
  product: string
  name: string
  colorTheme: string
  iconTheme: string | null
  editorFont: string | null
  editorFontSize: number | null
  terminalFont: string | null
  found: { color: boolean; icons: boolean }
}

/** A color theme an installed editor has (an extension's or a built-in), for the Code tab's theme picker: `id` is its file. */
export interface EditorTheme {
  id: string
  label: string
  uiTheme: string
  ext: string
  product: string
}

export interface Look {
  product: string
  name: string
  importedAt: number
  settings: Record<string, unknown>
  colorTheme: { label: string; uiTheme: string; builtin?: boolean } | null
  iconTheme: { label: string } | null
}

export interface Prefs {
  codexFast?: boolean
  mcp?: boolean
  awake?: boolean
  /** Phone access (backend/phone.ts): this computer reachable from paired phones through the relay. */
  phone?: boolean
  /** The relay Phone access uses, '' for the default one. */
  phoneRelay?: string
  name?: string
  /** the avatar's picture, from a connected Google account (backend/gcal.ts): a data URL, '' for none */
  photo?: string
  onboard?: 'name' | 'role' | 'notify' | 'look' | 'sync' | 'know' | 'import' | 'done'
  theme?: 'system' | 'light' | 'dark'
  darkTheme?: DarkTheme
  lightTheme?: LightTheme
  monoFont?: 'jetbrains' | 'fira'
  shortcuts?: Record<string, string>
  editor?: { fontSize?: number; tabSize?: number; wordWrap?: boolean; minimap?: boolean; lintOff?: string[]; autoSave?: 'off' | 'afterDelay' | 'onFocusChange'; formatOnSave?: boolean; trimTrailingWhitespace?: boolean; insertFinalNewline?: boolean; keybindings?: string; theme?: { id: string; label: string; uiTheme: string } } /* keybindings: VS Code's keybindings.json, as typed; theme: the editor's own color theme (the Code tab's palette button); `id` is 'app:<name>' or an editor's theme file */ // the Code tab's editor, over the imported look
  termFont?: number // the terminals' font size (⌘+/⌘- in one); 0 or unset: your editor's
  notify?: boolean
  /** a project's tab shows a dot while its chats work and once a reply is ready (on unless false) */
  doneTab?: boolean
  scrollProjectTabs?: boolean
  /** a macOS notification when a reply is ready (off unless true) */
  notifyDone?: boolean
  soundDecision?: boolean
  sound?: Sound
  lang?: LangPref
  sync?: { backend: 'git'; url: string }
  wsl?: { distro: string; home: string }
  wslAsked?: boolean
  audioReset?: boolean // the System Audio grant from the old cert was cleared
  tccReset?: boolean // the stale Screen Recording / System Audio grants from the old cert were cleared
  installAsked?: Provider[]
  updateAsked?: Partial<Record<Provider, string>>
  seenVersion?: string
  reviewCheckout?: 'worktree' | 'branch'
  /** Where a chat's own worktree goes: ~/those-guys/worktrees (unset), next to the project (`beside`, like git worktree add ../repo-branch), or under `worktreeDir`. */
  worktreeAt?: 'app' | 'beside' | 'custom'
  worktreeDir?: string
  reviewLang?: Lang | 'app'
  calNudge?: boolean
  /** How many minutes before a meeting the bar offers to record it (2 when unset). */
  calNudgeLead?: number
  calRail?: boolean
  console?: boolean
  /** Sidebar sections turned off in Settings; the view still opens by its shortcut. */
  hidden?: RailSection[]
  /** Where the app opens: Desk for whoever said at first run they don't write code; unset, the last project's view. */
  startIn?: 'desk' | 'sessions'
  /** Desk picks its model by itself (autoModel); on unless turned off. */
  deskAuto?: boolean
  /** The count of new tasks on Tasks in the sidebar; on unless turned off. */
  taskBadge?: boolean
  /** The count of unsent reviews on Review in the sidebar; on unless turned off. */
  reviewBadge?: boolean
  /** Linear among Tasks' sources before it's connected; off unless turned on. */
  linear?: boolean
  snapshots?: boolean
  /** Other windows to snapshot while recording, by part of their title or their app's name. */
  snapshotWindows?: string[]
  /** Keep each meeting's audio (Mac), to hear a line of its transcript; on unless turned off. A meeting can still say otherwise. */
  meetAudio?: boolean
  /** Days a meeting's audio is kept after it ended (7 unless set; 0 = until deleted by hand). */
  meetAudioDays?: number
  /** Summarize each meeting once its recording stops; off unless turned on. */
  autoSummary?: boolean
  /** The agent that writes meeting summaries, by hand or on their own. */
  summaryModel?: ModelChoice
  /** Seconds after the recording stops before the automatic summary starts (30 unless set). */
  summaryDelay?: number
  /** Meetings shorter than this many minutes aren't summarized on their own (2 unless set; 0 = all). */
  summaryMin?: number
  /** Labels whose meetings are only summarized by hand. */
  summarySkip?: string[]
  portSuggest?: boolean
  /** Ghost-text suggestions in the chat composer; on unless turned off. */
  autocomplete?: boolean
  /** The Steps strip over a chat: the agent's plan and what it's doing now; on unless turned off. */
  steps?: boolean
  /** A reminder of what a chat is about when you come back to it; on unless turned off. `line`: one line like Claude Code's, else a card. */
  recap?: boolean
  recapStyle?: 'card' | 'line'
  /** A chat whose context passes `handoffAt` % hands off to a fresh, briefed session between turns; off unless turned on. */
  autoHandoff?: boolean
  handoffAt?: number
  /** Loops never start or go on while an account is past this % of its 5-hour window / its week (80 / 90): room kept for you. */
  loopRoom5h?: number
  loopRoomWeek?: number
  /** The tip suggesting a hand-off at 70%; on until its Got it. */
  handoffTip?: boolean
  /** Status bar items turned off in Settings → Status bar. */
  barHidden?: BarItem[]
}
export type BarItem = 'repo' | 'env' | 'workflows' | 'usage' | 'clock'

export type RailSection = 'code' | 'review' | 'skills' | 'artifacts' | 'workflows' | 'meetings' | 'tasks'

export interface HistoryFound {
  provider: Provider
  accountId: string
  sessionId: string
  title: string
  model?: string
  updatedAt: number
  file: string
}

export interface FoundProject {
  path: string
  name: string
  known: boolean
  sessions: HistoryFound[]
}

export interface PastPrompt {
  text: string
  ts: number
  project?: string
}

export interface SearchHit {
  path: string
  line: number
  col: number
  len: number
  text: string
}

export interface SearchOpts {
  regex?: boolean
  caseSensitive?: boolean
  wholeWord?: boolean
  include?: string
  exclude?: string
  token?: number // batches arrive as `search:hits` events carrying it while the search runs
}

export interface ProviderStat {
  type: 1 | 2 | 64
  ctime: number
  mtime: number
  size: number
}

export interface Change {
  path: string
  code: string
}

export interface Changes {
  branch: string
  upstream: boolean
  ahead: number
  behind: number
  staged: Change[]
  unstaged: Change[]
}

export interface Commit {
  sha: string
  subject: string
  author: string
  date: number
  refs: string[]
}

export interface Release {
  tag: string
  notes: string
}

/** The composer's branch picker: the project folder's branch and how many files changed there, what a new branch starts from, and the branches, newest first (`tree`: checked out in that worktree). */
export interface WorktreeBranches { cur: string; dirty: number; base: string; list: { name: string; tree?: string }[] }
/** What a chat's worktree branch changed since it left the base, uncommitted work included. */
export interface WorktreeStat { branch: string; base: string; files: number; add: number; del: number }
/** One of a project's worktrees (not its own folder) for the branch popovers: what its branch changed since the base, uncommitted work included, how far it is from the base, and the chats working there (`busy`: answering now). `merged`: in the base already with nothing left over, so Clean up can take it. */
export interface WorktreeInfo {
  dir: string
  branch?: string
  files: number
  add: number
  del: number
  ahead: number
  behind: number
  merged: boolean
  chats: { id: string; title: string; busy: boolean; kind: 'chat' | 'loop' | 'worker' | 'workflow'; done: boolean }[]
}
/** A chat picked back up after a while: what it's about, what got done, and what's waiting (on the user, CI, a review); `next`, the step to suggest. */
export interface Recap { goal: string; done: string; waiting?: string; next?: string }
