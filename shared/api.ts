// The one contract between renderer and backend: every `tg:` call, its arguments and its result.
import { z } from 'zod'
import type { PublicEvent } from './events'
import type { WebhookDelivery, WebhookInput, WebhookStatus, WebhookTest } from './webhooks'
import type { IconEdit, Account, CalEvent, McpAction, McpServer, GAccount, ChatMeta, Outdated, Meeting, MeetingBrief, MeetingHit, MeetingImport, MeetingLang, MeetingState, MicList, StorageUsage, OpenItem, StoredItem, Task, TaskMark, SlackChannel, SummaryTemplate, DirEntry, GitStatus, LogEntry, ModelChoice, TestMode, ModelInfo, PermissionDecision, PermissionMode, Project, PlanReply, Paste, LineComment, Ports, DockerDisk, DockerPrune, Pr, PrDetail, Provider, RateLimit, ReviewEvent, ReviewGuide, ContextSource, GuideInstruction, ReviewLesson, ReviewMemory, ReviewState, Skill, SlashCommand, SyncStatus, Team, TeamDraft, ThenAction, Workflow, WorkflowDraft, InboxItem, LoopState, LoopSource, SessionLoop, Brain, YouApps, SlackState, DeskCollection, DeskSource, DeskVersion } from './types'
import { SOUNDS, LIGHT_THEMES, DARK_THEMES, type Sound, type LightTheme, type DarkTheme, type ChromeStatus } from './types'
import { t, type Lang } from './i18n'
import type { PhoneState } from '../backend/phone'
import type { Detected, EditorTheme, Look, Prefs, FoundProject, PastPrompt, ProviderStat, SearchHit, SearchOpts, Changes, Change, Commit, Release, Recap, WorktreeBranches, WorktreeStat, WorktreeInfo } from './contracts'

/** The editor's file provider gets errors as values, so VS Code can map them to its own codes. */
export type Provided<T> = { ok: true; value: T } | { ok: false; code: string; message: string }

/** A linter's finding, 1-based (Monaco clamps an end past the line). */
export interface LintDiag { line: number; col: number; endLine: number; endCol: number; severity: 'error' | 'warning' | 'info'; message: string; code: string; source: string }

export interface Calls {
  'webhooks:list': () => { destinations: WebhookStatus[]; corrupt: string[] }
  'webhooks:history': (id: string) => WebhookDelivery[]
  'webhooks:create': (input: WebhookInput) => { destination: WebhookStatus; key: string }
  'webhooks:update': (id: string, input: WebhookInput) => WebhookStatus
  'webhooks:enable': (id: string, enabled: boolean) => WebhookStatus
  'webhooks:rotate': (id: string) => { key: string }
  'webhooks:remove': (id: string) => void
  'webhooks:replay': (id: string, deliveryId: string) => WebhookStatus
  'webhooks:test': (test: WebhookTest) => WebhookDelivery
  'webhooks:preview': (test: WebhookTest) => PublicEvent

  'projects:list': () => Project[]
  'projects:open': (message?: string) => Project | null
  /** Where a new project's folder goes unless picked: the folder pickers' start. */
  'projects:startDir': () => string
  /** Pick a folder to put a new project in, starting at `from`. */
  'projects:pickDir': (from: string, message?: string) => string | null
  /** Make the folder `name` inside `parent` and open it; throws when it exists. */
  'projects:create': (parent: string, name: string, errorMessage?: string) => Project
  /** git clone (gh repo clone for owner/repo) into parent, opened as a project */
  'projects:clone': (parent: string, url: string) => Project
  /** Whether the project's own linters, language servers and agent settings may run. */
  'projects:trust': (id: string, yes: boolean) => Project[]
  'projects:close': (id: string) => void
  /** Closed projects whose folder is still there, last closed first: all of them (the + menu shows ten). */
  'projects:recent': () => Project[]
  /** Opens the folder at `path` again (no picker). */
  'projects:reopen': (path: string) => Project
  /** Display name only; the folder is untouched. Empty resets to the folder name. */
  'projects:rename': (id: string, name: string) => Project[]
  /** The images the project's repo uses as its icon, best first (data URLs); `first`: just the best one, for its tab. */
  'projects:icons': (id: string, first?: boolean) => { path: string; src: string }[]
  /** The picture the icon editor kept for the project, to edit its icon again ('' for none). */
  'projects:iconSource': (id: string) => string
  /** Its color (a theme variable, or `--pick, #hex`) and tab icon; an empty icon goes back to the repo's or the letter. `edit.src` is kept beside projects.json. */
  'projects:style': (id: string, color: string, icon: string, edit?: IconEdit) => Project[]
  /** Save the tab order; ids are the open projects left to right. */
  'projects:order': (ids: string[]) => void
  'log:renderer': (level: string, message: string) => void
  'ws:get': (projectId: string) => unknown
  'ws:set': (projectId: string, data: object) => void
  'session:delete': (pid: string, sessionId: string, chatIds: string[]) => { removed: string[]; cleanupPending?: boolean }
  'session:deleted': (chatIds: string[]) => string[]
  /** Stop everything a finished session owned: kill its shells, stop and close its chats. */
  'session:end': (ptyIds: string[], chatIds: string[]) => void

  /** from: a saved pane's old shell id, to start in its folder with its output (src-tauri pty.rs Saved) */
  'pty:create': (projectId: string, cmd?: string, from?: string) => string
  'pty:write': (id: string, data: string) => void
  'pty:resize': (id: string, cols: number, rows: number) => void
  'pty:kill': (id: string) => void
  'pty:buffer': (id: string) => string
  'pty:alive': (id: string) => boolean
  'pty:tail': (id: string, lines?: number) => string

  'ports:list': () => Ports
  /** The popover is open (true) or closed: scan every 2s while it's open. */
  'ports:watch': (on: boolean) => void
  /** SIGTERM, or SIGKILL with `force`; only a pid the last scan saw listening. */
  'ports:kill': (pid: number, force?: boolean) => void
  /** Stop every server left behind by a closed shell. */
  'ports:cleanDead': () => void
  'ports:dockerStop': (id: string) => void
  /** A public URL through ngrok. */
  'ports:share': (port: number) => string
  'ports:unshare': (port: number) => void
  /** Type a command into a shell (Ctrl+C first if something runs there); `from`/`to`: it moves a port. */
  'ports:rerun': (ptyId: string, cmd: string, from?: number, to?: number) => void
  /** Stop whatever holds `port`, then rerun `cmd` in the shell when given. */
  'ports:takeover': (ptyId: string, port: number, cmd?: string) => void
  /** How much Docker cleanup would free, per kind. */
  'ports:dockerDisk': () => DockerDisk
  /** Docker cleanup; returns the space freed. */
  'ports:dockerPrune': (what: DockerPrune) => string
  /** Open the folder a listener runs in (from the last scan) as a project. */
  'ports:openFolder': (port: number) => Project

  /**
   * One account's MCP servers in a project, or in a chat's own folder with chatId (Claude or Codex; [] for others).
   * Also pushed as `mcpsrv:status` { projectId, accountId, servers }, projectId being the chatId for a chat's folder.
   */
  'mcpsrv:list': (projectId: string, accountId: string, chatId?: string) => McpServer[]
  /** Reconnect, sign in (opens the browser, resolves once done), sign out, or turn a server on or off for the project; the list afterwards. */
  'mcpsrv:act': (projectId: string, accountId: string, name: string, action: McpAction, chatId?: string) => McpServer[]

  'git:status': (projectId: string) => GitStatus | null
  'git:head': (projectId: string, path: string) => string
  'git:branches': (projectId: string) => string[]
  'git:fetch': (projectId: string) => string | null
  /** deletes local branches whose PR or remote branch is merged, closed or gone; the deleted names */
  'git:cleanBranches': (projectId: string) => string[]
  /** `localOnly`: just the local branches, at once */
  'git:branchGroups': (projectId: string, localOnly?: boolean) => { local: string[]; remote: string[]; done: string[] }
  /** null when it worked, else git's message */
  'git:switch': (projectId: string, name: string, create: boolean) => string | null
  'git:push': (projectId: string) => string | null
  'git:pull': (projectId: string) => string | null
  /** updates a branch without switching to it (one only on the remote gets its local branch); null when it worked, else git's message */
  'git:pullBranch': (projectId: string, name: string) => string | null
  /** origin's (else the first remote's) web page, undefined when there's none */
  'git:remote': (projectId: string) => string | undefined
  'git:changes': (projectId: string) => Changes | null
  'git:init': (projectId: string) => string | null
  'git:stage': (projectId: string, paths: string[]) => string | null
  'git:unstage': (projectId: string, paths: string[]) => string | null
  /** Tracked files go back to their staged version; untracked ones go to the Trash. */
  'git:discard': (projectId: string, tracked: string[], untracked: string[]) => string | null
  /** `all` stages everything first (nothing was staged). */
  'git:commit': (projectId: string, message: string, all: boolean, amend?: boolean) => string | null
  'git:stageContent': (projectId: string, path: string, text: string) => string | null
  'git:stash': (projectId: string) => string | null
  /** i: which stash, 0 the newest */
  'git:stashPop': (projectId: string, i?: number) => string | null
  'git:stashApply': (projectId: string, i: number) => string | null
  'git:stashDrop': (projectId: string, i: number) => string | null
  /** each stash's message, newest first */
  'git:stashList': (projectId: string) => string[]
  'git:log': (projectId: string, skip: number, path?: string) => Commit[] // path: only commits touching it
  'git:commitFiles': (projectId: string, sha: string) => Change[]
  /** A file at a commit; `<sha>^` for the commit's parent. */
  'git:show': (projectId: string, path: string, ref: string) => string
  'fs:list': (projectId: string, dir?: string, all?: boolean) => DirEntry[]
  'fs:create': (projectId: string, path: string, dir: boolean) => void
  'fs:rename': (projectId: string, from: string, to: string) => void
  /** Copy a file or folder to a new path; refuses to overwrite or to copy a folder into itself. */
  'fs:copy': (projectId: string, from: string, to: string) => void
  'fs:trash': (projectId: string, path: string) => void
  'fs:all': (projectId: string) => string[]
  'fs:search': (projectId: string, q: string, o?: SearchOpts) => SearchHit[]
  /** Replace every match in these files; returns how many. */
  'fs:replace': (projectId: string, files: string[], q: string, replacement: string, o: SearchOpts) => number
  'fs:reveal': (projectId: string, path: string) => void
  /** An HTML file in the project, in the default browser. */
  'fs:browse': (projectId: string, path: string, errorMessage?: string) => void
  'fs:watch': (projectId: string) => void

  'fsp:stat': (p: string) => Provided<ProviderStat>
  'fsp:readdir': (p: string) => Provided<[string, number][]>
  'fsp:read': (p: string) => Provided<Uint8Array>
  'fsp:probe': (p: string) => Provided<{ size: number; binary: boolean }>
  'fsp:write': (p: string, data: Uint8Array) => Provided<void>
  'fsp:mkdir': (p: string) => Provided<void>
  'fsp:delete': (p: string) => Provided<void>
  'fsp:rename': (from: string, to: string) => Provided<void>

  'lsp:servers': (language: string, projectId: string) => { id: string; languages: string[]; install: string }[]
  'lsp:start': (projectId: string, serverId: string) => boolean
  'lsp:send': (key: string, msg: object) => void
  'lsp:stop': (key: string) => void
  /** The installed linters for a saved file (tflint, shellcheck, ruff…); null when a newer run of the same file took over. */
  'lint:run': (projectId: string, path: string, off?: string[]) => { ran: { tool: string; n?: number; error?: string }[]; items: LintDiag[] } | null

  /** `default` is the model the agent itself picks when none is named (what a workflow on "Default" runs). */
  'accounts:list': () => { account: Account; models: ModelInfo[]; default: string }[]
  'accounts:add': (provider: Provider, label: string, projectId?: string) => { account: Account; loginCmd: string }
  'accounts:login': (id: string, projectId: string) => string
  'accounts:rename': (id: string, label: string) => void
  'accounts:remove': (id: string) => void
  /** The account's own color (#rrggbb) in place of its agent's; '' goes back to the agent's. */
  'accounts:color': (id: string, color: string) => void
  /** Ask the CLIs for their models again unless that was moments ago; `accounts:changed` follows once they answer. */
  'accounts:refresh': () => void
  /** The agent CLIs behind what's out, where the user's agents run. `agents:outdated` brings changes. */
  'agents:outdated': () => Outdated[]
  /** The command that updates an agent's CLI, for a shell pane in the project; its models are asked again after. `here`: the CLI this project's chats run. */
  'agents:update': (provider: Provider, projectId: string, here?: boolean) => string
  /** Whether agy's auto mode is off for this sign-in. */
  'antigravity:noAuto': () => boolean
  'skills:list': (accountId: string) => Skill[]
  'skills:read': (accountId: string, name: string) => string
  'skills:write': (accountId: string, name: string, text: string) => void
  'skills:trash': (accountId: string, name: string) => void
  /** Saves the skill's folder as <name>.tg in Downloads and shows it in Finder; the path. */
  'skills:export': (accountId: string, name: string) => string
  /** A .tg's skill into this account as `name`; `replace` trashes a skill already there. */
  'skills:import': (accountId: string, text: string, name: string, replace?: boolean) => void

  /** `dirs`: folders outside its own the chat may read too (a meeting's, another project's). */
  'chats:create': (projectId: string, model: ModelChoice, mode?: PermissionMode, dirs?: string[]) => ChatMeta
  'chats:fork': (id: string) => ChatMeta
  /** Cut the log just before user message `index` to resend it edited: the agents that took part from there start over from the kept log. */
  'chats:edit': (id: string, index: number) => void
  /** A short reminder of the chat for picking it back up; null with no model that can write one. */
  'chats:recap': (id: string) => Recap | null
  'worktree:branches': (projectId: string) => WorktreeBranches
  /** The chat (not started yet) works on `branch` in a worktree of its own; `create`: a new branch from the base. Returns the folder. */
  'worktree:open': (chatId: string, branch: string, create: boolean) => string
  /** Back to the project folder, before the first message. */
  /** A started chat forked onto `branch` in a worktree; the original stays. Returns the copy. */
  'worktree:fork': (chatId: string, branch: string, create: boolean) => ChatMeta
  'chats:move': (chatId: string, projectId: string, branch?: string, create?: boolean) => ChatMeta
  'worktree:local': (chatId: string) => void
  /** A shell pane into `branch`'s worktree, or back to the project folder without one: the folder. */
  'worktree:shell': (projectId: string, ptyId: string, branch?: string, create?: boolean) => string
  /** Sessions closed: their clean worktrees go; returns the folders kept for their changes. */
  'worktree:release': (chatIds: string[]) => string[]
  'worktree:stat': (chatId: string) => WorktreeStat | null
  /** Merges the chat's branch into the base in the project folder; returns the base. */
  'worktree:merge': (chatId: string) => string
  /** The project's worktrees (its own folder left out), for the Worktrees tab of the branch popovers. */
  'worktree:list': (projectId: string) => WorktreeInfo[]
  /** Remove the worktree at `dir` when no open chat works there and it has nothing uncommitted (`force`: even so); its branch stays. */
  'worktree:remove': (projectId: string, dir: string, force?: boolean) => void
  'chats:get': (id: string) => { meta: ChatMeta; entries: LogEntry[]; busy: boolean }
  /** Phone access, from this computer's Settings: its state, a fresh pairing link, an answer to a phone asking to pair, forgetting a phone. */
  'phone:state': () => PhoneState
  'phone:pair': () => PhoneState
  'phone:confirm': (reqId: string, ok: boolean) => void
  'phone:forget': (id: string) => void
  /** Flush queued chat log writes before the app quits. */
  'chats:flush': () => void
  /** The quick bar's chats, outside any project (the Quick group in Sessions). */
  'chats:quick': () => ChatMeta[]
  /** `images` are names from chats:image. */
  'chats:send': (id: string, text: string, images?: string[]) => void
  /** Send `text` at `at` (ms) instead of now, replacing any already set; `at` 0 cancels it. */
  'chats:schedule': (id: string, at: number, text?: string, images?: string[]) => void
  'chats:queue': (id: string, text: string, images?: string[]) => void // once the agent is done; now if it is
  'chats:unqueue': (id: string, item: string) => boolean // false: it went already
  /** Save a pasted image in <repo>/.those-guys/pastes; returns its name, served at tg-asset://img/<name>. */
  'chats:image': (projectId: string, data: Uint8Array, ext: string) => string
  /** Copy a dropped file from outside the project into <repo>/.those-guys/pastes; returns its path from the project root. */
  'chats:file': (projectId: string, name: string, data: Uint8Array) => string
  /** The project's pasted images, newest first, with the message each was sent in (if it was). */
  'chats:pastes': (projectId: string) => Paste[]
  /** Open a saved image in the default app (Preview). */
  'chats:openImage': (name: string) => void
  /** Files agents saved in <repo>/.those-guys/out, newest first; served at tg-asset://out/<projectId>/<name>. */
  'chats:out': (projectId: string) => { name: string; ts: number; size: number }[]
  /** Open an out file in its default app. */
  'chats:openOut': (projectId: string, name: string) => void
  /** Shows the project's .those-guys/out folder in Finder, creating it if needed. */
  'chats:openOutDir': (projectId: string) => void
  /** Desk's folder: its chats' pastes and Artifacts are under it. */
  'desk:dir': () => string
  /** Desk collections: listed, and saved whole (a missing one's chats go back to Unfiled). */
  'desk:collections': () => DeskCollection[]
  'desk:setCollections': (list: DeskCollection[]) => DeskCollection[]
  /** Pin, archive or file a Desk chat; `collection: ''` unfiles it. */
  'desk:organize': (id: string, patch: { pinned?: boolean; archived?: boolean; collection?: string }) => void
  /** Delete a Desk chat and its local history for good. */
  'desk:delete': (id: string) => { removed: string[]; cleanupPending?: boolean }
  /** The sources a Desk chat's next turns get; refused while it works. */
  'desk:sources': (id: string, sources: DeskSource[]) => void
  /** A Desk output's recorded versions (oldest first), one version's bytes, and putting one back as the newest (`current`: the hash the user saw). */
  'desk:versions': (id: string, name: string) => DeskVersion[]
  'desk:version': (id: string, name: string, hash: string) => Uint8Array
  'desk:restore': (id: string, name: string, hash: string, current: string) => void
  /** Act on an Artifacts file: a paste name (<projectId>/<file>) or an out file name. copy puts an image or a text file's contents on the clipboard, else its path. */
  'chats:artifact': (projectId: string, name: string, op: 'copy' | 'reveal' | 'trash') => void
  /** A project's artifacts last written more than `days` ago, to the Trash: what agents saved, and with `pasted` what was pasted or dropped into its chats too. How many went, and their bytes. */
  /** `count`: only how many would go, and their bytes; nothing is moved. */
  'chats:cleanArtifacts': (projectId: string, days: number, pasted?: boolean, count?: boolean) => { n: number; bytes: number }
  'chats:model': (id: string, model: ModelChoice) => void
  'chats:mode': (id: string, mode: PermissionMode) => void
  'chats:work': (id: string, mode: PermissionMode) => void
  'chats:chrome': (id: string, action?: 'connect' | 'off' | 'check') => ChromeStatus
  'chats:title': (id: string, title: string) => void
  'chats:interrupt': (id: string) => void
  /** Stop one background task of a chat's running turn (a workflow), leaving the turn going. */
  'chats:stopTask': (id: string, taskId: string) => void
  /** Set or change the chat's /goal, working or not; '' ends it. */
  'chats:goal': (id: string, text: string) => void
  /** Add a message to the running turn without stopping it; false when no turn can take it. */
  'chats:steer': (id: string, text: string, images?: string[]) => boolean | 'later' // later: its bubble shows once the agent takes it in
  'chats:compact': (id: string) => void
  'chats:pick': (projectId: string) => { images: string[]; paths: string[]; big: string[] }
  'chats:handoff': (id: string) => void
  /** The chat `from` is briefed like a hand-off and the new chat `to` starts from that brief (plus `note`). */
  'chats:handoffTo': (from: string, to: string, note?: string) => void
  'chats:commands': (id: string) => SlashCommand[]
  /** Ghost text for the line being typed in the chat's composer, from its agent's cheapest model; '' when there's none. */
  'chats:complete': (id: string, text: string) => string
  /** The sidebar's search by meaning: the sessions (each with its chats) that fit what `query` describes, best first, each with why. */
  'chats:find': (query: string, sessions: { id: string; name: string; chats: string[] }[]) => { id: string; why: string }[]
  /** Three follow-up prompts from the agent behind the project's latest reply; [] when there's none yet. */
  'chats:permission': (reqId: string, decision: PermissionDecision) => void
  'chats:answer': (reqId: string, answers?: Record<string, string>) => boolean
  'chats:plan': (reqId: string, reply: PlanReply) => void
  /** An orchestrator chat for this team in a project; `from` is the chat whose approved plan it takes. */
  'chats:team': (projectId: string, teamId: string, from?: string) => ChatMeta
  /** Stop now, pick this up later (true): the orchestrator and its workers stop, everything is kept. false: Resume. */
  'chats:pause': (id: string, on: boolean) => void
  /** An orchestrator goes on alone in the same chat; its workers stop for good. */
  'chats:leaveTeam': (id: string) => void
  /** A chat takes a team on and orchestrates from its next message: same chat, session and model. */
  'chats:joinTeam': (id: string, teamId: string) => void
  'limits:get': () => Record<string, RateLimit>
  'limits:refresh': () => void

  'look:detect': () => Detected[]
  'look:import': (product: string) => Look
  'look:get': () => Look | null
  'look:remove': () => void
  'look:themes': () => EditorTheme[]
  'look:theme': (id: string) => { name?: string; type?: string; colors?: Record<string, string>; tokenColors?: unknown[]; semanticTokenColors?: unknown }
  'prefs:get': () => Prefs
  'prefs:set': (patch: Partial<Prefs>) => void
  /** Show a test notification; the first one makes macOS ask for permission. */
  'notify:test': (title: string, body?: string) => void
  'notify:settings': () => void
  /** What the macOS menu has, for Windows (no menu bar): the command that connects Claude Code, and the debug log. */
  'app:mcpSetup': (cli?: 'claude' | 'codex') => string
  /** the command line tool's name (tg, or thoseguys when tg is taken), and its folder once installed */
  'app:cli': () => { name: string; dir?: string }
  /** puts the command line tool on PATH: tg, or thoseguys when tg is taken */
  'app:installCli': () => { name: string; dir: string }
  'app:revealLog': () => void
  /** Release notes since the version the user ran last; empty after the first ask per version. */
  'app:whatsNew': (asked?: boolean) => Release[]
  /** Preview an alert sound. */
  'sound:play': (sound: Sound) => void

  /** Past sessions found in the CLIs' own history, grouped by project folder. */
  'history:scan': () => FoundProject[]
  /** Open these folders as projects with their found sessions as done chats. */
  'history:import': (paths: string[]) => { project: Project; chats: { meta: ChatMeta; updatedAt: number }[] }[]
  /** Import the project's CLI sessions the app doesn't have yet (run outside it) as done chats. */
  'history:sync': (projectId: string) => { meta: ChatMeta; updatedAt: number }[]

  /** Sync with your other computers through a private git repo (main/sync.ts). */
  'sync:get': () => SyncStatus
  /** Turn sync on with this repo URL, or off with ''. */
  'sync:set': (url: string) => SyncStatus
  /** Make a private GitHub repo for it (through gh); its URL. */
  'sync:create': () => string
  'sync:now': () => void
  /** GitHub sync's needs: gh installed (found also when installed while the app runs), then logged in. */
  'gh:status': () => 'missing' | 'login' | 'ready'
  'gh:canInstall': () => boolean
  'gh:install': () => void
  'gh:login': () => { code: string; url: string }

  /** Windows: a WSL distro where the user has Claude Code or Codex, unless that offer was answered. */
  'wsl:detect': () => { distro: string; home: string; tools: Provider[] } | null
  /** Open folders from that distro from now on, and import its history. */
  'wsl:use': () => void

  /** Agents set up on another computer (sync) but not here, the ones not declined yet. */
  'install:missing': () => { provider: Provider; on: string }[]
  /** The command that installs one and logs in, for a shell pane in this project; its account appears once logged in. */
  'install:start': (provider: Provider, projectId: string) => string
  /** Prompts typed into the CLIs themselves, newest first. */
  'history:prompts': () => PastPrompt[]

  /** Every recipe in ~/those-guys/recipes, with its recent runs. */
  'workflows:list': () => Workflow[]
  /** Write the recipe (a new one gets an id from its name); returns it as saved. */
  'workflows:save': (w: Workflow) => Workflow
  'workflows:delete': (id: string) => void
  /** Run now: in one folder, else in every attached project (or the workspace); returns the new run chat ids. */
  'workflows:run': (id: string, cwd?: string) => string[]
  /** The picked agent turns a request into a draft; pass the last draft to refine it. */
  'workflows:build': (text: string, model: ModelChoice, projectPath?: string, draft?: WorkflowDraft) => WorkflowDraft
  /** Show the recipe file in Finder. */
  'workflows:reveal': (id: string) => void
  /** When a schedule fires next (epoch ms), or why it can't be read. */
  'workflows:next': (schedule: string) => { at: number | null; error?: string }

  /** Loops (loops.ts): run now (on ticket `ref`), the tickets its When matches, and what to do with a run. */
  'loops:run': (id: string, ref?: string) => string[]
  'loops:test': (source: LoopSource, onlyIf?: string, from?: number) => { items: { ref: string; title: string; url: string; source: LoopSource['kind']; kind?: string; runs: boolean }[]; more: number; error?: string }
  'loops:issues': (id: string) => { items: { ref: string; title: string; url: string; source: LoopSource['kind']; kind?: string }[]; error?: string }
  'loops:keep': (chatId: string) => void
  'loops:now': (chatId: string) => void
  /** You say the run is done: its Then runs (the PR, say), its checks aside. */
  'loops:finish': (chatId: string) => void
  'loops:followUp': (loopId: string, chatIds: string[], text: string, model: ModelChoice) => ChatMeta
  'loops:stop': (chatId: string) => void
  /** A loop that paused itself after 3 errors goes back on. */
  'loops:resume': (id: string) => void
  /** Each loop's own state: plan share, errors, skipped tickets. */
  'loops:state': () => Record<string, LoopState>
  /** /loops running in app chats and in Claude Code sessions outside the app. */
  'loops:sessions': () => SessionLoop[]
  /** Cancels a chat's /loop job. */
  'loops:cancel': (chatId: string, jobId: string) => void
  'loops:memory': (id: string) => string
  'loops:setMemory': (id: string, text: string) => void
  /** The bell: what's waiting on you; read one, or all (''). */
  'inbox:list': () => InboxItem[]
  'inbox:read': (id: string) => void
  /** You (brain.ts): what those guys knows about you, and who you are in each app. */
  'brain:get': () => Brain
  /** Read the apps again for who you are in each; their facts as read now. */
  'brain:apps': () => YouApps
  'brain:tell': (text: string) => void
  /** Correct a fact in your words: it stays yours, whatever the app says next. */
  'brain:edit': (id: string, text: string) => void
  'brain:forget': (id: string) => void
  /** Keep learned facts for every loop, or (only) leave them in their loop's memory. */
  /** You looked: what's new is counted from now. */
  'brain:seen': () => void
  'brain:chats': (on: boolean) => void
  /** Every team in ~/those-guys/teams. Global, and kept apart from workflows. */
  'teams:list': () => Team[]
  /** Write the team file (a new one gets an id from its name); returns it as saved. */
  'teams:save': (team: Team) => Team
  'teams:delete': (id: string) => void
  /** The picked agent turns a sentence into a team; pass the current one to change it. */
  'teams:build': (text: string, model: ModelChoice, draft?: TeamDraft) => TeamDraft

  /** The toolbar's Ship: its questions run in this chat; resolves once it's over. */
  'ship:start': (chatId: string) => void
  /** /ship's pull request read again by these reviewers (any agent accounts), then fixed by the chat's own agent. `whole`: all of it, not only what changed since the last round. */
  /** /ship's pull request merged: the chat's checkout goes back to `base` and pulls it. */
  'ship:home': (chatId: string, base: string) => void
  'ship:review': (chatId: string, reviewers: ModelChoice[], level?: string, whole?: boolean) => void

  /** Tasks: meetings' action items and your own (tasks.json), open or ticked this week. */
  'tasks:list': () => Task[]
  'tasks:add': (text: string, due?: string) => Task
  /** One made in Tasks: renamed, its owner or due date set, or ticked. */
  'tasks:edit': (key: string, patch: { text?: string; owner?: string; due?: string; done?: boolean }) => void
  /** Tasks' marks on any item; a null clears one. */
  'tasks:mark': (key: string, patch: { [K in keyof TaskMark]?: TaskMark[K] | null }) => void
  /** Work starts in a project: the task's branch made or switched to (none without git), its name back. */
  'tasks:start': (key: string, projectId: string, text: string, ref?: string) => string | undefined
  /** The branch a task's new branch would start from in this project (origin/main); none without git. */
  'tasks:base': (projectId: string) => string | undefined
  /** The open issues assigned to you in the connected trackers, read only. */
  'tasks:issues': () => { tasks: Task[]; errors: Record<string, string> }
  'tasks:jiraFields': () => { types: string[]; statuses: string[]; projects: string[]; reporters: string[] }
  'tasks:trackers': () => { jira: { site: string; name: string; who: string }[]; linear: string | null; atlassian: boolean }
  'tasks:connect': (tracker: 'jira' | 'linear', token: string, site?: string, email?: string) => string
  'tasks:disconnect': (tracker: 'jira' | 'linear', site?: string) => void
  'tasks:jiraSignIn': () => { id: string; url: string; name: string }[]
  'tasks:jiraSites': (ids: string[]) => string
  'tasks:jiraCancel': () => void

  /** Every meeting in ~/those-guys/meetings, newest first. */
  'meetings:list': () => Meeting[]
  /** `snapshots`: the screens shared in it, snapshots/<hh-mm-ss>.jpg, shown through tg-asset://meet/<id>/<file>. */
  /** `actions`: its actions.json, null when there's none. */
  /** `who`: an in-person meeting's people (you first), and why the agent named each line it did, by the line's clock (`or`: the other one it could be). */
  'meetings:get': (id: string) => { meta: Meeting; transcript: string; notes: string; summary: string; snapshots: string[]; actions: StoredItem[] | null; who?: { people: string[]; why: Record<string, { why?: string; or?: string }> } }
  /** Tick (or untick) the `i`th item of a meeting's actions.json. */
  'meetings:done': (id: string, i: number, done: boolean) => void
  /** Delete (or bring back) a meeting's action item or open question. */
  'meetings:gone': (id: string, i: number, gone: boolean) => void
  /** Every action item still open, across meetings. */
  'meetings:actions': () => OpenItem[]
  /** The meeting being recorded right now, if any. */
  'meetings:current': () => MeetingState | null
  /** Start recording system audio and the mic; the transcript streams as `meeting:segment` events. `event`: a calendar event's key. */
  /** `room`: in person, through one microphone: the others in the room. */
  /** `audio`: keep its audio or not; none follows Settings → Meetings. */
  'meetings:start': (title: string, lang: MeetingLang, mic?: string, label?: string, event?: string, template?: string, room?: string[], audio?: boolean, micMuted?: boolean) => Meeting
  /** While recording: keep the audio from now on, or stop and throw away what this recording kept. */
  'meetings:audioLive': (on: boolean) => void
  /** A meeting's audio stays until deleted by hand, or goes with the others again. */
  'meetings:audioKeep': (id: string, keep: boolean) => void
  /** A meeting's audio to the Trash; its transcript, notes and summary stay. */
  'meetings:audioDelete': (id: string) => void
  /** Everything the app keeps on disk, by kind, and its meetings and artifacts one by one. */
  'storage:usage': () => StorageUsage
  /** Show one kind's folder in the file manager. */
  'storage:reveal': (cat: string) => void
  /** In an in-person meeting: who said the line(s) at `at` (hh:mm:ss), one of its people; '' for nobody in particular. */
  'meetings:who': (id: string, at: string, name: string) => void
  /** Have an agent read an in-person meeting's transcript and put the names on it. */
  'meetings:names': (id: string, model: ModelChoice) => void
  'meetings:resume': (id: string, mic?: string) => Meeting
  /** The event's prepped meeting, made now if it has none (notes before recording). */
  'meetings:prep': (key: string, lang: MeetingLang, template?: string) => Meeting
  /** Add the summary (or just its action items) to the description of the calendar event it was recorded from. */
  'meetings:toEvent': (id: string, next: boolean) => void
  /** Google Calendar: the connected accounts and their events (main/gcal.ts). */
  'cal:get': () => { configured: boolean; accounts: GAccount[]; events: CalEvent[] }
  /** Sign a Google account in through the browser; resolves once it's connected and read. */
  'cal:connect': () => GAccount[]
  'cal:remove': (email: string) => void
  /** Count a calendar's meetings or not. */
  'cal:toggle': (email: string, calendarId: string, on: boolean) => void
  'cal:refresh': () => void
  /** The meeting the quick bar is offering to record now, if any; and turning that offer down. */
  'cal:nudged': () => CalEvent | null
  'cal:dismiss': () => void
  /** Post the meeting's card (its name) to a Slack channel or a person's DM, with its summary in the thread. */
  /** `file`: also the meeting as a Markdown file in the thread, for whoever has the app to import. */
  'meetings:slack': (id: string, channel: string, name: string, what?: 'short' | 'actions', skip?: string[], file?: boolean) => { link?: string; image: boolean; file?: boolean }
  /** The meeting as one Markdown file (its summary and transcript; `notes`: yours too), to save or copy: `name` is the file's. */
  'meetings:export': (id: string, notes?: boolean) => { name: string; text: string }
  /** What a shared meeting's file holds, before importing it; throws when the text isn't one. */
  'meetings:importInfo': (text: string) => MeetingImport
  /** Take a shared meeting in, linked to the calendar event `key` if given; one imported before is replaced. */
  'meetings:import': (text: string, key?: string) => Meeting
  /** Stretches of a meeting's kept audio (`cuts`: from, to, from, to… seconds into `file`) joined in one m4a. */
  'meetings:audioClip': (id: string, file: string, cuts: number[]) => Uint8Array
  /** Those stretches posted to a Slack channel or person. */
  'meetings:audioSlack': (id: string, file: string, cuts: number[], channel: string) => void
  /** The connected Slack workspace, or null. */
  'slack:status': () => SlackState | null
  /** Check an app-level token (xapp-, Socket Mode) with Slack, keep it and start hearing Slack. */
  'slack:listen': (token: string) => void
  /** Wait for a mention of the app (up to 5 minutes): who said it is you on Slack. null if none came. */
  'slack:hi': () => { name: string; channel: string; text: string } | null
  'slack:hiStop': () => void
  /** Check a bot token with Slack and keep it (encrypted). */
  'slack:connect': (token: string) => { team: string }
  'slack:disconnect': () => void
  'slack:channels': () => SlackChannel[]
  /** People to DM the meeting to. */
  'slack:people': () => SlackChannel[]
  /** Post markdown to a channel id, a person's id (their DM) or 'me' (a DM to you). */
  'slack:post': (to: string, text: string) => void
  /** The Slack app manifest to create the app from. */
  'slack:manifest': () => string
  /** Set or clear ('') who the meeting is for. */
  'meetings:label': (id: string, label: string) => void
  /** Save what the user typed in the meeting as its notes.md. */
  'meetings:notes': (id: string, text: string) => void
  /** Save the summary as the user edited it (summary.md). */
  'meetings:summary': (id: string, text: string) => void
  /** A new name; the folder (its id) stays. */
  'meetings:rename': (id: string, to: string) => void
  /** Show its folder in Finder. */
  'meetings:reveal': (id: string) => void
  /** The microphones a meeting can record from. */
  'meetings:mics': () => MicList
  /** The windows on screen, to pick other ones to snapshot (Settings › Meetings). */
  'meetings:windows': () => { title: string; app: string }[]
  'meetings:stop': () => void
  'meetings:keep': () => void
  /** Pause the meeting being recorded (nothing is transcribed) or resume it. */
  'meetings:pause': (paused: boolean) => void
  /** Switch the meeting being recorded to another language, without stopping. */
  'meetings:lang': (lang: MeetingLang) => void
  /** Record "me" from another mic (none: the system default), without stopping. */
  'meetings:mic': (uid?: string) => void
  /** Omit muted to toggle the latest intent across both windows. */
  'meetings:micMuted': (muted?: boolean) => void
  /** Dictate into a composer from the default mic: `dictate:text` / `dictate:level` / `dictate:state` events. */
  'dictate:start': (lang: MeetingLang) => void
  /** Stop dictating (what's still being heard comes out first); `cancel` drops it. */
  'dictate:stop': (cancel?: boolean) => void
  /** The meeting's live or summary chat (created on first use), working in its folder; returns its id. */
  'meetings:chat': (id: string, model: ModelChoice, kind: 'live' | 'summary') => string
  /** Start (or restart) the summary chat: the agent writes summary.md; returns the chat id. */
  'meetings:summarize': (id: string, model: ModelChoice, template?: string, focus?: string) => string
  /** The automatic summary waiting on a meeting: start it now, or skip it. */
  'meetings:autoNow': (id: string) => void
  'meetings:autoSkip': (id: string) => void
  'meetings:templates': () => SummaryTemplate[]
  /** Move the meeting folder to the Trash. */
  'meetings:delete': (id: string) => void
  /** Meetings whose name, label, guests, summary or transcript have the words, newest first. */
  'meetings:search': (q: string) => MeetingHit[]
  /** A read-only chat across the meetings `ids` (none = all), `scope` naming them; the first question goes through chats:send. */
  'meetings:ask': (ids: string[], scope: string, model: ModelChoice, all?: boolean) => ChatMeta
  /** Those chats, newest first. */
  'meetings:asks': () => ChatMeta[]
  /** What was still open after the last meeting related to a calendar event, for its nudge. */
  'meetings:brief': (key: string) => MeetingBrief | null

  /** Open PRs on GitHub where you're asked to review or assigned, newest first (gh). */
  'prs:list': (scope?: 'mine' | 'repos', q?: string, fresh?: boolean) => Pr[]
  /** One PR: its description, files, checks, where it's checked out, and its unified diff, all at one commit (headSha). */
  'prs:get': (repo: string, n: number) => PrDetail & { diff: string }
  /** The same as prs:get answered last time, from disk: shown while it asks again. null before the first. */
  'prs:last': (repo: string, n: number) => (PrDetail & { diff: string }) | null
  /** Check it out: a worktree in ~/those-guys/reviews, or the project's branch (Profile → App); returns the folder. */
  'prs:checkout': (repo: string, n: number) => string
  /** Remove its worktree; the guide and your ticks stay. */
  'prs:cleanup': (repo: string, n: number) => void
  /** Its guide, and what you ticked and noted. */
  'prs:state': (repo: string, n: number) => ReviewState
  /** Tick or untick (`done`) and note: merged into what's saved. */
  /** learn: the agent's comments you kept or dismissed, added to the repo's review memory. */
  'prs:mark': (repo: string, n: number, patch: { done?: Record<string, boolean>; notes?: Record<string, string>; drafts?: ReviewState['drafts']; questions?: string[]; drop?: string[]; learn?: (Omit<ReviewLesson, 'at'> & { against?: number })[] }) => ReviewState
  /** The picked agent reads the PR in its checkout and writes the guide. */
  'prs:guide': (repo: string, n: number, model: ModelChoice, note?: string) => ReviewGuide
  /** An agent reviews the PR in its checkout: its line comments land in the state as suggestions while it reads. How many. */
  'prs:suggest': (repo: string, n: number, model: ModelChoice, note?: string) => number
  /** The custom instructions saved for a repo, sent with every guide and review of it. */
  'prs:instructions': (repo: string) => GuideInstruction[]
  'prs:setInstructions': (repo: string, list: GuideInstruction[]) => void
  /** What the agent learned from how you handled its comments on a repo, sent with every review of it while on. */
  'prs:lang': (repo: string) => Lang | null
  'prs:setLang': (repo: string, lang: Lang | 'app') => void
  'prs:memory': (repo: string) => ReviewMemory
  'prs:setMemory': (repo: string, m: ReviewMemory) => void
  /** A chat that builds, runs and tests the PR in its checkout; returns its id. */
  'prs:testChat': (repo: string, n: number, model: ModelChoice, mode: TestMode) => string
  /** A chat in a worktree of its own on the PR's branch, with the test's report and screenshots to start it with. */
  'prs:followUp': (repo: string, n: number) => { meta: ChatMeta; imgs: string[]; dir: string }
  /** A read-only chat for questions about the PR (Review's Ask), in its checkout; the renderer sends the first one. */
  'prs:ask': (repo: string, n: number, model: ModelChoice) => ChatMeta
  /** Send your review to GitHub, on the commit you were shown; an approval of a commit that's no longer its head is refused. */
  'prs:review': (repo: string, n: number, event: ReviewEvent, body: string, sha: string) => void
  /** A file of the PR at a commit, for the lines around a spot-check outside the diff. */
  'prs:file': (repo: string, n: number, sha: string, path: string) => string
  'prs:commitDiff': (repo: string, n: number, sha: string) => string
  /** One line comment, posted now outside a review. */
  'prs:comment': (repo: string, n: number, sha: string, c: LineComment) => void
  /** Show its checkout (or the reviews folder) in Finder. */
  'prs:reveal': (repo: string, n: number) => void
  /** What the next guide or review reads besides the diff (its ticket, meetings and their tasks, sessions on its branch), each on or left out. */
  'prs:context': (repo: string, n: number) => ContextSource[]
  /** The sources left out of the PR's next guides and reviews, by id. */
  'prs:setContext': (repo: string, n: number, off: string[]) => void
  /** The scorecard as a PNG Review drew: on the clipboard, and kept beside the review. */
  'prs:copyScorecard': (repo: string, n: number, png: Uint8Array) => void
  'prs:showScorecard': (repo: string, n: number) => void
  /** What isn't connected that a review could read: Jira or Linear, recorded meetings. */
  'prs:sourcesMissing': () => { tracker: boolean; meetings: boolean }

  /** Save bytes to a user-chosen file; false when the save dialog is canceled. */
  'files:saveCopy': (name: string, data: Uint8Array) => boolean
  /** Files opened from Finder since the last ask, now readable by the editor. */
  'files:take': () => string[]
  /** What was dropped on the window, by path: a file's bytes (none for a folder, or over 50 MB). */
  'files:dropped': (paths: string[]) => { size: number; dir: boolean; data?: Uint8Array }[]
  /** What a widget link asked the page to open before it had loaded: [channel, payload] each. */
  'links:take': () => [string, unknown][]
  /** Files with unsaved edits, so quitting can offer to save them. */
  'code:dirty': (paths: string[]) => void
  /** The renderer's answer to an MCP tool call that main forwarded as an `mcp:call` event. */
  'mcp:reply': (reqId: string, r: { value?: unknown; error?: string }) => void
  /** The meeting bar (quick.ts): its page's size, hiding it, and opening a meeting in the app. */
  'quick:size': (height: number, width?: number) => void
  'quick:hide': () => void
  'quick:app': (kind: 'chat' | 'meeting', id: string) => void
  /** macOS privacy: Screen Recording (agents' screenshots) and the mic (meetings); asking opens System Settings when the prompt can't. */
  'perms:get': () => { screen: string; mic: string }
  'perms:ask': (which: 'screen' | 'mic') => void
}

export type CallName = keyof Calls

/**
 * What main accepts for each call's arguments, checked before the handler runs.
 * s string · n number · b boolean · o object · s[] strings · n[] numbers · u8 bytes · a|b|c one of those words · trailing ? optional
 */
const MODES = ['agent', 'default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions', 'plan', 'review'] as const

export const ARGS: { [K in CallName]: string } = {
  'webhooks:list': '',
  'webhooks:history': 's',
  'webhooks:create': 'o',
  'webhooks:update': 's o',
  'webhooks:enable': 's b',
  'webhooks:rotate': 's',
  'webhooks:remove': 's',
  'webhooks:replay': 's s',
  'webhooks:test': 'o',
  'webhooks:preview': 'o',
  'projects:list': '',
  'projects:open': 's?',
  'projects:startDir': '',
  'projects:pickDir': 's s?',
  'projects:create': 's s s?',
  'projects:clone': 's s',
  'projects:trust': 's b',
  'projects:close': 's',
  'projects:recent': '',
  'projects:reopen': 's',
  'projects:rename': 's s',
  'projects:icons': 's b?',
  'projects:iconSource': 's',
  'projects:style': 's s s o?',
  'projects:order': 's[]',
  'log:renderer': 's s',
  'ws:get': 's',
  'ws:set': 's o',
  'session:delete': 's s s[]',
  'session:deleted': 's[]',
  'session:end': 's[] s[]',
  'pty:create': 's s? s?',
  'pty:write': 's s',
  'pty:resize': 's n n',
  'pty:kill': 's',
  'pty:buffer': 's',
  'pty:alive': 's',
  'pty:tail': 's n?',
  'ports:list': '',
  'ports:watch': 'b',
  'ports:kill': 'n b?',
  'ports:cleanDead': '',
  'ports:dockerStop': 's',
  'ports:share': 'n',
  'ports:unshare': 'n',
  'ports:rerun': 's s n? n?',
  'ports:takeover': 's n s?',
  'ports:openFolder': 'n',
  'ports:dockerDisk': '',
  'ports:dockerPrune': 'containers|images|allImages|cache|networks|volumes|system',
  'mcpsrv:list': 's s s?',
  'mcpsrv:act': 's s s reconnect|login|logout|enable|disable s?',
  'git:status': 's',
  'git:head': 's s',
  'git:branches': 's',
  'git:fetch': 's',
  'git:cleanBranches': 's',
  'git:branchGroups': 's b?',
  'git:switch': 's s b',
  'git:push': 's',
  'git:pull': 's',
  'git:pullBranch': 's s',
  'git:remote': 's',
  'git:changes': 's',
  'git:init': 's',
  'git:stage': 's s[]',
  'git:unstage': 's s[]',
  'git:discard': 's s[] s[]',
  'git:commit': 's s b b?',
  'git:stageContent': 's s s',
  'git:stash': 's',
  'git:stashPop': 's n?',
  'git:stashApply': 's n',
  'git:stashDrop': 's n',
  'git:stashList': 's',
  'git:log': 's n s?',
  'git:commitFiles': 's s',
  'git:show': 's s s',
  'fs:list': 's s? b?',
  'fs:create': 's s b',
  'fs:rename': 's s s',
  'fs:copy': 's s s',
  'fs:trash': 's s',
  'fs:all': 's',
  'fs:search': 's s o?',
  'fs:replace': 's s[] s s o',
  'fs:reveal': 's s',
  'fs:browse': 's s s?',
  'fs:watch': 's',
  'fsp:stat': 's',
  'fsp:readdir': 's',
  'fsp:read': 's',
  'fsp:probe': 's',
  'fsp:write': 's u8',
  'fsp:mkdir': 's',
  'fsp:delete': 's',
  'fsp:rename': 's s',
  'lsp:servers': 's s',
  'lsp:start': 's s',
  'lsp:send': 's o',
  'lsp:stop': 's',
  'lint:run': 's s s[]?',
  'accounts:list': '',
  'accounts:add': 'claude|codex|opencode|antigravity s s?',
  'accounts:login': 's s',
  'accounts:rename': 's s',
  'accounts:remove': 's',
  'accounts:color': 's s',
  'accounts:refresh': '',
  'agents:outdated': '',
  'agents:update': 'claude|codex|opencode|antigravity s b?',
  'antigravity:noAuto': '',
  'skills:list': 's',
  'skills:read': 's s',
  'skills:write': 's s s',
  'skills:trash': 's s',
  'skills:export': 's s',
  'skills:import': 's s s b?',
  'chats:create': `s o ${MODES.join('|')}? s[]?`,
  'chats:fork': 's',
  'chats:edit': 's n',
  'chats:recap': 's',
  'worktree:branches': 's',
  'worktree:open': 's s b',
  'worktree:fork': 's s b',
  'chats:move': 's s s? b?',
  'worktree:local': 's',
  'worktree:shell': 's s s? b?',
  'worktree:release': 's[]',
  'worktree:stat': 's',
  'worktree:merge': 's',
  'worktree:list': 's',
  'worktree:remove': 's s b?',
  'chats:get': 's',
  'phone:state': '',
  'phone:pair': '',
  'phone:confirm': 's b',
  'phone:forget': 's',
  'chats:flush': '',
  'chats:send': 's s s[]?',
  'chats:schedule': 's n s? s[]?',
  'chats:queue': 's s s[]?',
  'chats:unqueue': 's s',
  'chats:image': 's u8 png|jpeg|gif|webp',
  'chats:file': 's s u8',
  'chats:pastes': 's',
  'chats:openImage': 's',
  'chats:out': 's',
  'chats:openOut': 's s',
  'chats:openOutDir': 's',
  'desk:dir': '',
  'desk:collections': '',
  'desk:setCollections': 'o[]',
  'desk:organize': 's o',
  'desk:delete': 's',
  'desk:sources': 's o[]',
  'desk:versions': 's s',
  'desk:version': 's s s',
  'desk:restore': 's s s s',
  'chats:artifact': 's s s',
  'chats:cleanArtifacts': 's n b? b?',
  'chats:model': 's o',
  'chats:mode': `s ${MODES.join('|')}`,
  'chats:work': 's default|acceptEdits|auto|dontAsk|bypassPermissions',
  'chats:chrome': 's connect|off|check?',
  'chats:title': 's s',
  'chats:interrupt': 's',
  'chats:stopTask': 's s',
  'chats:goal': 's s',
  'chats:steer': 's s s[]?',
  'chats:compact': 's',
  'chats:pick': 's',
  'chats:handoff': 's',
  'chats:handoffTo': 's s s?',
  'chats:commands': 's',
  'chats:complete': 's s',
  'chats:find': 's o[]',
  'chats:permission': 's allow|always|deny',
  'chats:answer': 's o?',
  'chats:plan': 's o',
  'chats:team': 's s s?',
  'chats:pause': 's b',
  'chats:leaveTeam': 's',
  'chats:joinTeam': 's s',
  'limits:get': '',
  'limits:refresh': '',
  'look:detect': '',
  'look:import': 's',
  'look:get': '',
  'look:remove': '',
  'look:themes': '',
  'look:theme': 's',
  'prefs:get': '',
  'prefs:set': 'o',
  'notify:test': 's s?',
  'notify:settings': '',
  'app:mcpSetup': 'claude|codex?',
  'app:cli': '',
  'app:installCli': '',
  'app:revealLog': '',
  'app:whatsNew': 'b?',
  'sound:play': 's',
  'history:scan': '',
  'history:import': 's[]',
  'history:sync': 's',
  'sync:get': '',
  'sync:set': 's',
  'sync:create': '',
  'sync:now': '',
  'gh:status': '',
  'gh:canInstall': '',
  'gh:install': '',
  'gh:login': '',
  'wsl:detect': '',
  'wsl:use': '',
  'install:missing': '',
  'install:start': 'claude|codex|opencode|antigravity s',
  'history:prompts': '',
  'workflows:list': '',
  'workflows:save': 'o',
  'workflows:delete': 's',
  'workflows:run': 's s?',
  'workflows:build': 's o s? o?',
  'workflows:reveal': 's',
  'workflows:next': 's',
  'loops:run': 's s?',
  'loops:issues': 's',
  'loops:test': 'o s? n?',
  'loops:keep': 's',
  'loops:now': 's',
  'loops:finish': 's',
  'loops:followUp': 's s[] s o',
  'loops:stop': 's',
  'loops:resume': 's',
  'loops:state': '',
  'loops:sessions': '',
  'loops:cancel': 's s',
  'loops:memory': 's',
  'loops:setMemory': 's s',
  'inbox:list': '',
  'inbox:read': 's',
  'brain:get': '',
  'brain:apps': '',
  'brain:tell': 's',
  'brain:edit': 's s',
  'brain:forget': 's',
  'brain:seen': '',
  'brain:chats': 'b',
  'teams:list': '',
  'teams:save': 'o',
  'teams:delete': 's',
  'teams:build': 's o o?',
  'ship:start': 's',
  'ship:home': 's s',
  'ship:review': 's o[] s? b?',
  'tasks:list': '',
  'tasks:add': 's s?',
  'tasks:edit': 's o',
  'tasks:mark': 's o',
  'tasks:start': 's s s s?',
  'tasks:base': 's',
  'tasks:issues': '',
  'tasks:jiraFields': '',
  'tasks:trackers': '',
  'tasks:connect': 'jira|linear s s? s?',
  'tasks:disconnect': 'jira|linear s?',
  'tasks:jiraSignIn': '',
  'tasks:jiraSites': 's[]',
  'tasks:jiraCancel': '',
  'meetings:list': '',
  'meetings:get': 's',
  'meetings:done': 's n b',
  'meetings:gone': 's n b',
  'meetings:actions': '',
  'meetings:current': '',
  'meetings:start': 's pt-BR|en-US s? s? s? s? s[]? b? b?',
  'meetings:audioLive': 'b',
  'meetings:audioKeep': 's b',
  'meetings:audioDelete': 's',
  'storage:usage': '',
  'storage:reveal': 's',
  'meetings:who': 's s s',
  'meetings:names': 's o',
  'meetings:resume': 's s?',
  'meetings:prep': 's pt-BR|en-US s?',
  'meetings:toEvent': 's b',
  'cal:get': '',
  'cal:connect': '',
  'cal:remove': 's',
  'cal:toggle': 's s b',
  'cal:refresh': '',
  'cal:nudged': '',
  'cal:dismiss': '',
  'meetings:label': 's s',
  'meetings:notes': 's s',
  'meetings:summary': 's s',
  'meetings:rename': 's s',
  'meetings:reveal': 's',
  'meetings:slack': 's s s s? s[]? b?',
  'meetings:export': 's b?',
  'meetings:importInfo': 's',
  'meetings:import': 's s?',
  'meetings:audioClip': 's s n[]',
  'meetings:audioSlack': 's s n[] s',
  'slack:status': '',
  'slack:listen': 's',
  'slack:hi': '',
  'slack:hiStop': '',
  'slack:connect': 's',
  'slack:disconnect': '',
  'slack:channels': '',
  'slack:people': '',
  'slack:post': 's s',
  'slack:manifest': '',
  'meetings:mics': '',
  'meetings:windows': '',
  'meetings:stop': '',
  'meetings:keep': '',
  'meetings:pause': 'b',
  'meetings:lang': 'pt-BR|en-US',
  'meetings:mic': 's?',
  'meetings:micMuted': 'b?',
  'dictate:start': 'pt-BR|en-US',
  'dictate:stop': 'b?',
  'meetings:chat': 's o live|summary',
  'meetings:summarize': 's o s? s?',
  'meetings:autoNow': 's',
  'meetings:autoSkip': 's',
  'meetings:templates': '',
  'meetings:delete': 's',
  'meetings:search': 's',
  'meetings:ask': 's[] s o b?',
  'meetings:asks': '',
  'meetings:brief': 's',
  'prs:list': 'mine|repos? s? b?',
  'prs:get': 's n',
  'prs:last': 's n',
  'prs:checkout': 's n',
  'prs:cleanup': 's n',
  'prs:state': 's n',
  'prs:mark': 's n o',
  'prs:guide': 's n o s?',
  'prs:suggest': 's n o s?',
  'prs:instructions': 's',
  'prs:setInstructions': 's o[]',
  'prs:lang': 's',
  'prs:setLang': 's app|en|pt-BR',
  'prs:memory': 's',
  'prs:setMemory': 's o',
  'prs:testChat': 's n o s',
  'prs:followUp': 's n',
  'prs:ask': 's n o',
  'prs:review': 's n approve|request-changes|comment s s',
  'prs:comment': 's n s o',
  'prs:file': 's n s s',
  'prs:commitDiff': 's n s',
  'prs:reveal': 's n',
  'prs:context': 's n',
  'prs:setContext': 's n s[]',
  'prs:copyScorecard': 's n u8',
  'prs:showScorecard': 's n',
  'prs:sourcesMissing': '',
  'files:saveCopy': 's u8',
  'files:take': '',
  'files:dropped': 's[]',
  'links:take': '',
  'code:dirty': 's[]',
  'mcp:reply': 's o',
  'chats:quick': '',
  'quick:size': 'n n?',
  'quick:hide': '',
  'quick:app': 'chat|meeting s',
  'perms:get': '',
  'perms:ask': 'screen|mic',
}

const is: Record<string, (v: unknown) => boolean> = {
  s: (v) => typeof v === 'string',
  n: (v) => typeof v === 'number' && Number.isFinite(v),
  b: (v) => typeof v === 'boolean',
  o: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
  's[]': (v) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
  'n[]': (v) => Array.isArray(v) && v.every((x) => typeof x === 'number' && Number.isFinite(x)),
  'o[]': (v) => Array.isArray(v) && v.every((x) => typeof x === 'object' && x !== null && !Array.isArray(x)),
  u8: (v) => v instanceof Uint8Array,
}

/** Why these arguments don't fit the spec, or null when they do. */
export function badArgs(spec: string, args: unknown[]): string | null {
  const want = spec ? spec.split(' ') : []
  if (args.length > want.length) return `expected at most ${want.length} arguments, got ${args.length}`
  for (let i = 0; i < want.length; i++) {
    const opt = want[i].endsWith('?')
    const kind = opt ? want[i].slice(0, -1) : want[i]
    const v = args[i]
    if (v === undefined && opt) continue
    const fits = is[kind] ? is[kind](v) : kind.split('|').includes(v as string)
    if (!fits) return `argument ${i + 1} should be ${kind}`
  }
  return null
}

/* ---------- nested payloads: ARGS only checks "is an object", these check what's inside ---------- */

export const ReviewLessonSchema = z.object({ kind: z.enum(['kept', 'dismissed', 'changes']), title: z.string().max(500), body: z.string().max(8000), edited: z.string().max(8000).optional(), why: z.string().max(4000).optional(), rule: z.string().max(1000).optional(), firm: z.boolean().optional(), comments: z.array(z.string().max(8000)).max(100).optional(), at: z.number() }).strict()
export const ReviewMemorySchema = z.object({ on: z.boolean(), list: z.array(ReviewLessonSchema).max(500) }).strict()
export const GuideInstructionsSchema = z.array(z.object({ text: z.string().trim().min(1).max(4000), on: z.boolean() })).max(100)
export const ModelChoiceSchema = z.object({ accountId: z.string(), model: z.string(), effort: z.string(), ultracode: z.boolean().optional() })
export const PlanReplySchema = z.union([
  z.object({ implement: z.literal(true), model: ModelChoiceSchema.optional(), team: z.string().optional() }),
  z.object({ feedback: z.string() }),
])
export const PrefsPatchSchema = z.object({
  mcp: z.boolean(),
  awake: z.boolean(),
  phone: z.boolean(),
  phoneRelay: z.string().max(300).regex(/^$|^(https:\/\/[^\s/#?@]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/?$/),
  name: z.string(),
  photo: z.string().max(300_000).regex(/^(data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+)?$/), // only a picture, synced from settings.json
  onboard: z.enum(['name', 'role', 'notify', 'look', 'sync', 'know', 'import', 'done']),
  theme: z.enum(['system', 'light', 'dark']),
  darkTheme: z.enum(Object.keys(DARK_THEMES) as [DarkTheme, ...DarkTheme[]]),
  lightTheme: z.enum(Object.keys(LIGHT_THEMES) as [LightTheme, ...LightTheme[]]),
  monoFont: z.enum(['jetbrains', 'fira']),
  notify: z.boolean(),
  doneTab: z.boolean(),
  scrollProjectTabs: z.boolean(),
  notifyDone: z.boolean(),
  soundDecision: z.boolean(),
  sound: z.enum(Object.keys(SOUNDS) as [Sound, ...Sound[]]),
  lang: z.enum(['system', 'en', 'pt-BR']),
  wslAsked: z.boolean(),
  installAsked: z.array(z.enum(['claude', 'codex', 'opencode', 'antigravity'])),
  updateAsked: z.object({ claude: z.string(), codex: z.string(), opencode: z.string(), antigravity: z.string() }).partial().strict(),
  reviewCheckout: z.enum(['worktree', 'branch']),
  worktreeAt: z.enum(['app', 'beside', 'custom']),
  worktreeDir: z.string().max(1000),
  reviewLang: z.enum(['app', 'en', 'pt-BR']),
  calNudge: z.boolean(),
  calNudgeLead: z.number().int().min(0).max(30),
  calRail: z.boolean(),
  snapshots: z.boolean(),
  snapshotWindows: z.array(z.string().min(1).max(80)).max(20),
  meetAudio: z.boolean(),
  meetAudioDays: z.number().int().min(0).max(3650),
  autoSummary: z.boolean(),
  summaryModel: ModelChoiceSchema,
  summaryDelay: z.number().int().min(0).max(600),
  summaryMin: z.number().int().min(0).max(60),
  summarySkip: z.array(z.string().max(80)).max(100),
  shortcuts: z.record(z.string().max(64), z.string().max(32)),
  console: z.boolean(),
  hidden: z.array(z.enum(['code', 'review', 'skills', 'artifacts', 'workflows', 'meetings', 'tasks'])),
  startIn: z.enum(['desk', 'sessions']),
  deskAuto: z.boolean(),
  codexFast: z.boolean(),
  taskBadge: z.boolean(),
  reviewBadge: z.boolean(),
  linear: z.boolean(),
  portSuggest: z.boolean(),
  autocomplete: z.boolean(),
  steps: z.boolean(),
  recap: z.boolean(),
  recapStyle: z.enum(['card', 'line']),
  autoHandoff: z.boolean(),
  handoffAt: z.number().int().min(50).max(95),
  loopRoom5h: z.number().int().min(10).max(100),
  loopRoomWeek: z.number().int().min(10).max(100),
  handoffTip: z.boolean(),
  barHidden: z.array(z.enum(['repo', 'env', 'workflows', 'usage', 'clock'])),
}).partial().strict()

/** A loop's parts on a workflow (see Workflow): every one optional. */
const line = z.string().trim().min(1).max(400)
const ThenSchema: z.ZodType<ThenAction> = z.lazy(() => z.object({
  id: z.string().trim().min(1).max(40),
  kind: z.enum(['pr', 'slack', 'agent', 'command', 'notify']),
  text: z.string().max(4000).optional(),
  to: z.string().trim().max(80).optional(),
  model: ModelChoiceSchema.optional(),
  ready: z.boolean().optional(),
  ok: z.array(ThenSchema).max(10).optional(),
  fail: z.array(ThenSchema).max(10).optional(),
}))
export const LoopPartsSchema = z.object({
  source: z.object({
    kind: z.enum(['jira', 'linear', 'slack', 'github']), types: z.array(z.string().trim().min(1).max(60)).max(20), projects: z.array(z.string().trim().min(1).max(20)).max(30),
    reporters: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    statuses: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    on: z.enum(['react', 'mention', 'message', 'dm']).optional(), emoji: z.string().trim().max(80).optional(), channels: z.array(z.string().trim().min(1).max(80)).max(30).optional(), who: z.enum(['me', 'anyone']).optional(),
    event: z.enum(['issue', 'review', 'checks', 'changes', 'pr', 'updated']).optional(), repos: z.array(z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/, { error: () => t('a repo is written owner/name') })).max(30).optional(),
    labels: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    authors: z.array(z.string().trim().regex(/^-?[\w.\[\]/-]+$/, { error: () => t('an author is a GitHub login') })).max(20).optional(),
    query: z.string().trim().max(300).optional(),
  }).nullable().optional(),
  onlyIf: z.string().trim().max(400).optional(),
  checker: ModelChoiceSchema.optional(),
  projectMap: z.record(z.string().trim().min(1).max(20), z.string().trim().min(1)).optional(),
  until: z.array(line).max(20).optional(),
  check: z.string().trim().max(400).optional(),
  acceptance: z.boolean().optional(),
  backlog: z.boolean().optional(),
  turns: z.number().int().min(1).max(100).optional(),
  pct5h: z.number().min(1).max(100).optional(),
  pctWeek: z.number().min(1).max(100).optional(),
  draftPr: z.boolean().optional(),
  then: z.array(ThenSchema).max(20).optional(),
  layout: z.record(z.string().max(40), z.tuple([z.number(), z.number()])).optional(),
  notifyPause: z.boolean().optional(),
  flagIf: z.array(line).max(10).optional(),
})
export const WorkflowSchema = z.object({
  id: z.string().regex(/^\w[\w.-]*$/, { error: () => t('use letters, digits, - and _ in the file name') }).or(z.literal('')), // the file name; '' = new
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1),
  schedule: z.string().trim().min(1).nullable(),
  on: z.enum(['meeting-transcript', 'meeting-summary']).nullable(),
  model: ModelChoiceSchema,
  mode: z.enum(MODES),
  enabled: z.boolean(),
  projects: z.array(z.string().trim().min(1)), // folders (any OS), or a git remote like github.com/org/repo
  ...LoopPartsSchema.shape,
})
export const WorkflowDraftSchema = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1),
  schedule: z.string().trim().min(1).nullable(),
  note: z.string().optional(),
  ...LoopPartsSchema.shape,
})

export const WorkerSchema = z.object({
  role: z.string().trim().min(1).max(40).regex(/^[^|\n]+$/, { error: () => t('a role has no | or line breaks') }),
  model: ModelChoiceSchema,
  mode: z.enum(['lead', 'review']),
  brief: z.string().trim().max(300).regex(/^[^|\n]*$/, { error: () => t('a brief is one line, without |') }),
  many: z.boolean().optional(),
  max: z.number().int().min(2).max(20).optional(),
})
const workers = z.array(WorkerSchema).refine((ws) => new Set(ws.map((w) => w.role.toLowerCase())).size === ws.length, { error: () => t('two workers have the same role') })
export const TeamSchema = z.object({
  id: z.string().regex(/^\w[\w.-]*$/, { error: () => t('use letters, digits, - and _ in the file name') }).or(z.literal('')), // the file name; '' = new
  name: z.string().trim().min(1).max(120),
  model: ModelChoiceSchema,
  mode: z.enum(['agent', 'default', 'acceptEdits', 'auto']),
  workers,
  instructions: z.string(),
})
export const TeamDraftSchema = z.object({
  name: z.string().trim().min(1).max(120),
  model: ModelChoiceSchema,
  mode: z.enum(['agent', 'default', 'acceptEdits', 'auto']),
  workers: workers.refine((ws) => ws.length > 0, { error: () => t('a team needs at least one worker') }),
  instructions: z.string(),
  note: z.string().optional(),
})

/** Left out, or null as agents often write it: either way absent. */
const absent = <T extends z.ZodType>(s: T) => z.preprocess((v) => v ?? undefined, s.optional())
/** A list whose items that don't fit are left out. */
const loose = <T extends z.ZodType>(item: T) => z.array(z.unknown()).transform((xs) => xs.flatMap((x) => { const r = item.safeParse(x); return r.success ? [r.data as z.output<T>] : [] }))
/** A bug's priority, 0 to 3: "P1" as agents write it too. */
const priority = absent(z.preprocess((v) => (typeof v === 'string' ? Number(v.replace(/^p/i, '')) : v), z.number().int().min(0).max(3)))
/** Where a finding came from, as the agent cites it; a slip drops that citation, not the finding. */
const ctx = absent(z.preprocess((v) => (Array.isArray(v) ? v : v ? [v] : v), z.array(z.unknown()).transform((xs) => xs.flatMap((x) => {
  const r = z.object({ source: z.string().trim().min(1).max(300), where: absent(z.string().trim().max(160)), quote: absent(z.string().trim().max(400)) }).safeParse(x)
  return r.success ? [r.data] : []
}))))
const at = { file: absent(z.string().trim().min(1)), line: absent(z.coerce.number().int().positive()) }
const said = { why: absent(z.string().trim().min(1).max(600)), question: absent(z.string().trim().min(1).max(600)) }
const severity = z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase() : v), z.enum(['critical', 'high', 'medium', 'low']))
/** One line comment of an agent's review, as it writes it. */
export const SuggestionSchema = z.object({
  file: z.string().trim().min(1),
  line: z.coerce.number().int().positive(),
  priority,
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1),
  against: z.preprocess((v) => (typeof v === 'string' ? Number(v.replace(/\D/g, '')) || undefined : v ?? undefined), z.number().int().positive().optional()), // R2 or 2: the rule's number in the prompt
  ctx,
})
/** What the agent replies with for a review guide; main adds the commit it was written for. */
export const ReviewGuideSchema = z.object({
  purpose: absent(z.string().trim().min(1)),
  overview: z.string().trim().min(1),
  steps: z.array(z.object({
    title: z.string().trim().min(1).max(160),
    text: z.array(z.string()).min(1).max(4),
    files: z.array(z.string()),
    checks: z.array(z.object({ title: absent(z.string().trim().max(80)), claim: z.string().trim().min(1), file: z.string(), line: absent(z.number().int().positive()), end: absent(z.number().int().positive()), priority, ctx })).default([]),
    preview: absent(z.string().trim()),
  })).min(1).max(15),
  highlight: absent(z.string().trim()),
  flow: absent(z.object({
    title: z.string().optional(),
    before: z.array(z.string()),
    after: z.array(z.object({ name: z.string().min(1), mark: absent(z.enum(['added', 'changed'])), step: absent(z.number().int().positive()) })).min(1),
  })),
  tests: z.object({ run: z.array(z.string()).optional(), manual: z.array(z.string()), agent: z.string() }),
  // the scorecard's: an item the agent got wrong is dropped, not the guide
  asks: absent(loose(z.object({ text: z.string().trim().min(1).max(300), state: z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase() : v), z.enum(['done', 'partial', 'missing', 'unsure'])), ...at, ctx, ...said }))),
  extra: absent(loose(z.object({ text: z.string().trim().min(1).max(300), ...at, ctx, ...said }))),
  slop: absent(loose(z.object({ text: z.string().trim().min(1).max(300), ...at }))),
  security: absent(loose(z.object({ text: z.string().trim().min(1).max(300), severity, ...at, ctx }))),
})
export const LineCommentSchema = z.object({ path: z.string().min(1), line: z.number().int().positive(), side: z.enum(['LEFT', 'RIGHT']), body: z.string(), startLine: z.number().int().positive().optional(), file: z.boolean().optional() }).strict()
export const ReviewMarkSchema = z.object({
  done: z.record(z.string(), z.boolean()).optional(),
  notes: z.record(z.string(), z.string()).optional(),
  drafts: z.array(LineCommentSchema.extend({ sha: z.string() })).optional(),
  questions: z.array(z.string().max(2000)).max(100).optional(),
  drop: z.array(z.string()).optional(),
  learn: z.array(ReviewLessonSchema.omit({ at: true }).extend({ against: z.number().optional() })).max(100).optional(),
}).strict()
