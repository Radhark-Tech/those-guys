import type { DarkTheme, LightTheme, Sound, Provider } from './types'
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

export interface Look {
  product: string
  name: string
  importedAt: number
  settings: Record<string, unknown>
  colorTheme: { label: string; uiTheme: string; builtin?: boolean } | null
  iconTheme: { label: string } | null
}

export interface Prefs {
  mcp?: boolean
  awake?: boolean
  name?: string
  onboard?: 'name' | 'notify' | 'look' | 'sync' | 'import' | 'done'
  theme?: 'system' | 'light' | 'dark'
  darkTheme?: DarkTheme
  lightTheme?: LightTheme
  monoFont?: 'jetbrains' | 'fira'
  notify?: boolean
  soundDecision?: boolean
  sound?: Sound
  railIcons?: 'critters' | 'alive' | 'solid'
  lang?: LangPref
  sync?: { backend: 'git'; url: string }
  wsl?: { distro: string; home: string }
  wslAsked?: boolean
  installAsked?: Provider[]
  updateAsked?: Partial<Record<Provider, string>>
  seenVersion?: string
  reviewCheckout?: 'worktree' | 'branch'
  reviewLang?: Lang | 'app'
  calNudge?: boolean
  calRail?: boolean
  console?: boolean
  /** Sidebar sections turned off in Settings; the view still opens by its shortcut. */
  hidden?: RailSection[]
  snapshots?: boolean
  portSuggest?: boolean
  /** Ghost-text suggestions in the chat composer; on unless turned off. */
  autocomplete?: boolean
}

export type RailSection = 'code' | 'review' | 'skills' | 'artifacts' | 'workflows' | 'meetings'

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
