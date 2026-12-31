import { app, Window, backend, dialog, desktop, clipboard, image, menu, tray, power, permissions, assets, secrets, type MenuItem, type Page } from '../sidecar/host'
import { pathToFileURL } from 'node:url'
import { join, basename, dirname, normalize, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { CONSOLE, FILES, QUICK, isPrPid, isStage, treeOf, type ModelChoice, type Project } from '../shared/types'
import { ARGS, badArgs, GuideInstructionsSchema, LoopPartsSchema, LineCommentSchema, ModelChoiceSchema, PlanReplySchema, ReviewMarkSchema, ReviewMemorySchema, TeamDraftSchema, TeamSchema, WorkflowDraftSchema, WorkflowSchema, type Calls, type CallName } from '../shared/api'
import { dataDir, load, save, withLock } from './store'
import { host, onNotice, onShellGone, serve, tell } from '../sidecar/rpc'
import * as pty from './pty'
import * as ports from './ports'
import { gitRemote, gitWebUrl, gitBranch, gitStatus, gitBranches, gitFetch, gitCleanBranches, gitBranchGroups, gitSwitch, gitPush, gitPull, gitPullBranch, gitChanges, gitInit, gitStage, gitUnstage, gitDiscard, gitCommit, gitStageContent, gitStash, gitStashPop, gitStashApply, gitStashDrop, gitStashList, gitLog, gitCommitFiles, gitClone, gitBase, isSha } from './git'
import { inside, insideAny, listDir, createPath, renamePath, copyPath, trashPath, allFiles, search, replaceIn, headText, watchProject, viaProvider, pStat, pReaddir, pRead, pProbe, pWrite, pMkdir, pDelete, pRename } from './files'
import * as lsp from './lsp'
import { getPrefs, setPrefs, lookAssetPath, type Prefs } from './look'
import * as accounts from './accounts'
import * as chats from './chats'
import * as deskVersions from './deskVersions'
import * as mcp from './mcp'
import { cliStatus, installCli } from './cliInstall'
import * as mcpServers from './mcpServers'
import * as history from './history'
import * as workflows from './workflows'
import * as loops from './loops'
import * as sessionLoops from './sessionLoops'
import { battery } from './battery'
import { MAX_ASSET, createPhone, type PhoneFile, type RemoteChat, type RemoteClosed } from './phone'
import { dayStart, eventsOf, favoritesOf, nextOf, promptsOf, sessionsOf, turnReader, usageOf } from './day'
import * as inbox from './inbox'
import * as brain from './brain'
import * as teams from './teams'
import * as ship from './ship'
import * as crew from './crew'
import * as meetings from './meetings'
import { eventsNear } from '../shared/meetingFile'
import * as storage from './storage'
import { startDictation, stopDictation } from './dictate'
import * as tasks from './tasks'
import * as prs from './prs'
import * as worktrees from './worktrees'
import { accelerator, binding, type Shortcut } from '../shared/shortcuts'
import * as quick from './quick'
import * as slack from './slack'
import * as gcal from './gcal'
import * as widgets from './widgets'
import * as sync from './sync'
import * as trust from './trust'
import * as wsl from './wsl'
import { modelsFor } from './agents/models'
import * as versions from './agents/versions'
import { agySweep, autoOff } from './agents/antigravity'
import { checkForUpdate, whatsNew } from './update'
import { startLog, log, brief, logFile } from './log'
import { freshPath, isWin, opensAsDocument, samePath, slash, wslOf } from './platform'
import { getLang, langFor, setLang, t } from '../shared/i18n'
import { registerWebhooks, startWebhooks, stopWebhooks } from './webhookIpc'
import { fromWire, toWire } from '../shared/wire'

/** Folders chats work in outside their project (worktrees, PR checkouts, /add-dir): files there open like a project's. PR and WSL paths still need the Bun runtime; normal project calls never reach these fallbacks. */
const checkouts = () => chats.allChats().flatMap((m) => [...(m.cwd ? [m.cwd] : []), ...(m.dirs ?? [])])
const COLORS = ['--claude', '--codex', '--gemini', '--dev', '--tunnel', '--db']
let projects: Project[] = []
const diskProjects = () => load<Project[]>('projects.json', []).map((p) => ({ ...p, path: slash(p.path) }))
/** For what a phone lists its chats by and nothing else tells: a project opened or closed, a chat deleted. A list again is what this event asks of it. */
const phoneRelist = () => phone.event('favorites:changed', null)
const reloadProjects = () => {
  projects = diskProjects()
  phoneRelist()
  void Promise.all(projects.filter((p) => !p.closed).map(readRemote)).then(() => sync.syncNow())
}
onNotice('projects.changed', reloadProjects)
onNotice('project.closed', ({ id }: { id: string }) => {
  chats.stopProject(id)
  pty.killOwnedBy(id)
  lsp.stopProject(id)
  reloadProjects()
})
onNotice('session.end', ({ chatIds }: { chatIds: string[] }) => chats.endChats(chatIds))
onNotice('prefs.changed', (patch: Partial<Prefs>) => {
  prefsChanged(patch)
  chats.send('prefs:changed', patch)
})
onNotice('accounts.changed', () => {
  accounts.reload()
  chats.send('accounts:changed', null)
})
const treeDirs = new Map<string, string>() // worktrees Code opened, by treePid: checked once
const projectPath = (id: string) => {
  if (id === FILES || id === CONSOLE) return homedir() // the Files space's and the Console's terminals start at home
  if (id === QUICK) return (mkdirSync(join(workflows.home(), 'quick'), { recursive: true }), join(workflows.home(), 'quick'))
  const pr = isPrPid(id) && id.match(/^pr:(.+)#(\d+)$/)
  if (pr) { // a PR's checkout; after a restart, its default worktree
    const dir = prs.prDirs.get(id) ?? prs.base(pr[1], Number(pr[2]))
    if (!existsSync(join(dir, '.git'))) throw new Error(t('Unknown project'))
    return (prs.prDirs.set(id, dir), dir)
  }
  const tree = treeOf(id)
  if (tree) { // one of a project's worktrees, open in Code
    if (treeDirs.has(id)) return tree[1]
    const of = projects.find((x) => x.id === tree[0])
    if (!of || !worktrees.isTree(of, tree[1])) throw new Error(t('Unknown project'))
    return (treeDirs.set(id, tree[1]), tree[1])
  }
  const p = projects.find((x) => x.id === id)
  if (!p) throw new Error(t('Unknown project'))
  return p.path
}

/**
 * Open a folder as a project: a known folder keeps its id (and reopens if closed), a new one gets an id, and asks whether you trust it.
 * `cloned`: just cloned there, so it asks even where a project was before (the folder was removed, and this may be someone else's repo).
 */
function openPath(path: string, trusted = false, cloned = false): Project {
  path = slash(path)
  let opened: Project
  let newProject = false
  withLock('projects.json', () => {
    projects = diskProjects()
    const existing = projects.find((p) => samePath(p.path, path))
    if (existing) {
      opened = { ...existing, closed: false, ...(cloned && { trust: 'ask' as const }) }
      if (existing.closed || cloned) {
        projects = projects.map((p) => (p === existing ? opened : p))
        save('projects.json', projects)
      }
      return
    }
    opened = { id: randomUUID().slice(0, 8), path, name: basename(path), color: COLORS[projects.length % COLORS.length], ...(!trusted && { trust: 'ask' as const }) }
    projects = [...projects, opened]
    save('projects.json', projects)
    newProject = true
  })
  if (newProject || cloned) void readRemote(opened!).then((changed) => void (changed && sync.syncNow())) // its chats from other computers
  return opened!
}

/** The CLIs of the agents the user has accounts for, where their agents run, that are behind what's out. */
const agentsOutdated = async () =>
  (await Promise.all([...new Set(accounts.listAccounts().map((a) => a.provider))].map((p) => versions.outdated(p, wsl.agentHome())))).filter((o) => o != null)
/** To the renderer: the model picker and the update offer show them. */
const pushOutdated = async () => chats.send('agents:outdated', await agentsOutdated())

/** Note the project's git remote (it can change); true when it did. */
async function readRemote(p: Project): Promise<boolean> {
  const remote = await gitRemote(p.path)
  return withLock('projects.json', () => {
    projects = diskProjects()
    const cur = projects.find((x) => x.id === p.id)
    if (!cur || cur.remote === remote) return false
    projects = projects.map((x) => (x === cur ? { ...x, remote } : x))
    save('projects.json', projects)
    return true
  })
}

let mainWin: Window | null = null
function createWindow() {
  const win = (mainWin = new Window({
    width: 1480,
    height: 920,
    minWidth: 900,
    minHeight: 560,
    ...(isWin
      ? { titleBarStyle: 'hidden' as const } // the top bar is the title bar; the page draws the caption buttons
      : { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 19 } }), // centered on the tab row (top bar's bottom 34px)
  }))
  chats.attach(win.page)
  widgets.pageLoading()
  // The close button hides the window: the app keeps running (quick bar, calendar, schedules, a recording), back from the
  // Dock or the menu bar / tray icon; ⌘Q (the tray's Quit on Windows) quits.
  win.onClose(() => {
    if (quitting) return true
    // hidden while full screen, its Space would stay behind, black
    if (win.fullScreen) {
      win.once('leave-full-screen', () => win.hide())
      win.setFullScreen(false)
    } else win.hide()
    return false
  })
  return win
}

/** Every renderer call is `tg.call(name, …)`, typed by `Calls` and checked against `ARGS` before the backend handler runs. `e` is the page that called. */
type Result<K extends CallName> = ReturnType<Calls[K]> | Promise<ReturnType<Calls[K]>>
const local = new Map<CallName, (e: Page, ...args: any[]) => unknown>()
/** What only the user does in a chat: from the phone or from here, it says where they are (chats.seen). ponytail: an agent's chat_start sends through the window too, so it counts as here until they next write. */
const BY_USER = new Set<CallName>(['chats:send', 'chats:steer', 'chats:queue', 'chats:schedule', 'chats:answer', 'chats:permission', 'chats:plan'])
/** A call made here on the window's behalf (Phone access): the same checks and handler, no window to check. */
async function localCall(name: CallName, args: unknown[]): Promise<unknown> {
  const fn = local.get(name)
  if (!fn || !mainWin) throw new Error(`${name}: not available`)
  const bad = badArgs(ARGS[name], args)
  if (bad) throw new Error(`${name}: ${bad}`)
  if (!QUIET.has(name)) log('call', `phone ${name}(${PRIVATE.has(name) ? '…' : args.map(brief).join(', ')})`)
  if (BY_USER.has(name)) chats.seen(true)
  return fn(mainWin.page, ...args)
}
const handle = <K extends CallName>(name: K, fn: (e: Page, ...args: Parameters<Calls[K]>) => Result<K>) =>
  (local.set(name, fn as (e: Page, ...args: any[]) => unknown), backend.handle(name, async (e: Page, ...args: unknown[]) => {
    if (!QUIET.has(name)) log('call', `${name}(${PRIVATE.has(name) ? '…' : args.map(brief).join(', ')})`)
    const t0 = Date.now()
    try {
      // Only the app's own windows may call in (the shell checks: a frame inside the page has no bridge): it can run shells and write files.
      if (e !== mainWin?.page && e !== quick.contents()) throw new Error(`${name}: refused from another window`)
      const bad = badArgs(ARGS[name], args)
      if (bad) throw new Error(`${name}: ${bad}`)
      if (BY_USER.has(name)) chats.seen(false)
      return await fn(e, ...(args as Parameters<Calls[K]>))
    } catch (err) {
      log('error', `${name} after ${Date.now() - t0}ms: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
      throw err
    } finally {
      if (Date.now() - t0 > 2000) log('slow', `${name} took ${Date.now() - t0}ms`) // the "app hangs" report
    }
  }))

type FallbackHandler = (e: Page, ...args: any[]) => unknown
const fallbackHandlers = new Map<string, FallbackHandler>()
const fallback = <K extends CallName>(name: K, fn: (e: Page, ...args: Parameters<Calls[K]>) => Result<K>) =>
  void fallbackHandlers.set(name, fn as FallbackHandler)

/** PR/WSL-only local calls use a private route; normal renderer IPC names belong to Rust. */
serve('local.fallback', async ({ window, name, args }: { window: number; name: string; args: unknown[] }) => {
  const fn = fallbackHandlers.get(name)
  const page = Window.all().find((candidate) => candidate.id === window)?.page
  if (!fn || !page) throw new Error(`${name}: the window is gone`)
  if (page !== mainWin?.page && page !== quick.contents()) throw new Error(`${name}: refused from another window`)
  const callName = name as CallName
  // bytes cross as `{ $bytes }` both ways, as on the `backend.call` route (sidecar/host/backend.ts)
  const normalized = args.map((arg) => (arg === null ? undefined : fromWire(arg)))
  const bad = badArgs(ARGS[callName], normalized)
  if (bad) throw new Error(`${name}: ${bad}`)
  if (!QUIET.has(callName)) log('call', `${name}(${PRIVATE.has(callName) ? '…' : normalized.map(brief).join(', ')})`)
  const t0 = Date.now()
  try {
    return toWire(await fn(page, ...normalized))
  } catch (err) {
    log('error', `${name} after ${Date.now() - t0}ms: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
    throw err
  } finally {
    if (Date.now() - t0 > 2000) log('slow', `${name} took ${Date.now() - t0}ms`) // the "app hangs" report
  }
})
// Per-keystroke, per-frame and polling calls: logged only when they fail.
const QUIET = new Set<CallName>(['quick:size', 'chats:quick', 'chats:flush', 'perms:get', 'prs:list', 'prs:last', 'prs:state', 'prs:file', 'prs:context', 'prs:sourcesMissing', 'prs:copyScorecard', 'prs:commitDiff', 'workflows:list', 'teams:list', 'workflows:next', 'loops:state', 'loops:issues', 'loops:test', 'loops:memory', 'inbox:list', 'brain:get', 'brain:apps', 'meetings:list', 'meetings:get', 'meetings:actions', 'meetings:notes', 'meetings:summary', 'meetings:current', 'meetings:mics', 'meetings:windows', 'slack:status', 'tasks:list', 'tasks:issues', 'tasks:jiraFields', 'tasks:trackers', 'tasks:base', 'cal:get', 'cal:nudged', 'pty:write', 'pty:resize', 'pty:buffer', 'pty:alive', 'pty:tail', 'ports:list', 'ports:watch', 'mcpsrv:list', 'log:renderer', 'ws:get', 'ws:set', 'git:status', 'git:head', 'git:show', 'git:changes', 'git:log', 'git:commitFiles', 'fs:list', 'lsp:send', 'limits:get', 'limits:refresh', 'chats:get', 'code:dirty', 'mcp:reply', 'fsp:stat', 'fsp:readdir', 'fsp:read', 'fsp:probe', 'fsp:write', 'fsp:mkdir', 'fsp:delete', 'fsp:rename', 'history:sync', 'history:prompts', 'install:missing', 'chats:commands', 'chats:complete', 'worktree:stat', 'worktree:branches', 'worktree:list', 'agents:outdated', 'links:take', 'antigravity:noAuto'])
// What the user typed stays out of the log.
const PRIVATE = new Set<CallName>(['sync:set', 'projects:clone', 'prs:mark', 'prs:review', 'prs:comment', 'prs:setMemory', 'slack:connect', 'slack:listen', 'slack:post', 'brain:tell', 'brain:edit', 'tasks:connect', 'chats:send', 'chats:edit', 'chats:goal', 'chats:schedule', 'chats:queue', 'chats:find', 'chats:steer', 'chats:answer', 'chats:plan', 'workflows:build', 'teams:build', 'loops:setMemory'])

// Imports run one at a time, so two at once can't bring in the same session twice.
let queue: Promise<unknown> = Promise.resolve()
const serial = <T,>(f: () => Promise<T>): Promise<T> => {
  const r = queue.then(f)
  queue = r.catch(() => {})
  return r
}

async function importFound(f: history.FoundProject) {
  const known = chats.knownSessions()
  const project = openPath(f.path, true) // agents ran here already
  const imported = []
  for (const s of f.sessions) {
    if (known.has(s.sessionId)) continue // imported already
    const parsed = await history.readSession(s).catch(() => null)
    const account = accounts.getAccount(s.accountId)
    if (!parsed || !account) continue
    // The session's own model when the app knows it, else the account's first; a dated id like claude-x-20250101 matches its base.
    const list = modelsFor(account)
    const m = list.filter((x) => parsed.model?.startsWith(x.id)).sort((a, b) => b.id.length - a.id.length)[0] ?? list[0] // claude-opus-5-5, not claude-opus-5
    const effort = m?.efforts.includes('high') ? 'high' : m?.efforts[0] ?? 'medium'
    imported.push({ meta: chats.importChat(project.id, s.title, { accountId: s.accountId, model: m?.id ?? '', effort }, s.sessionId, parsed.entries), updatedAt: s.updatedAt })
  }
  return { project, chats: imported }
}

function registerIpc() {
  registerWebhooks(backend, () => mainWin?.page, PRIVATE)
  // Local projects, files, Git, PTYs, the file provider, LSP and look import are handled in Tauri/Rust.

  // PR checkouts and WSL paths are not native filesystem roots, so retain an internal Bun fallback.
  fallback('pty:create', (e, projectId: string, cmd?: string, from?: string) => pty.createShell(e, projectId, projectPath(projectId), cmd, from))
  fallback('pty:write', (_e, id: string, data: string) => pty.writeShell(id, data))
  fallback('pty:resize', (_e, id: string, cols: number, rows: number) => pty.resizeShell(id, cols, rows))
  fallback('pty:kill', (_e, id: string) => pty.killShell(id))
  fallback('pty:buffer', (_e, id: string) => pty.bufferOf(id))
  fallback('pty:alive', (_e, id: string) => pty.alive(id))
  fallback('pty:tail', (_e, id: string, lines?: number) => pty.tailOf(id, lines))

  fallback('git:status', (_e, projectId: string) => gitStatus(projectPath(projectId)))
  fallback('git:branches', (_e, projectId) => gitBranches(projectPath(projectId)))
  fallback('git:fetch', (_e, projectId) => gitFetch(projectPath(projectId)))
  handle('git:cleanBranches', (_e, projectId) => gitCleanBranches(projectPath(projectId)))
  handle('git:branchGroups', (_e, projectId, localOnly) => gitBranchGroups(projectPath(projectId), localOnly))
  fallback('git:switch', (_e, projectId, name, create) => gitSwitch(projectPath(projectId), name, create))
  fallback('git:push', (_e, projectId) => gitPush(projectPath(projectId)))
  fallback('git:pull', (_e, projectId) => gitPull(projectPath(projectId)))
  handle('git:pullBranch', (_e, projectId, name) => gitPullBranch(projectPath(projectId), name))
  fallback('git:remote', (_e, projectId) => gitWebUrl(projectPath(projectId)))
  fallback('fs:list', (_e, projectId: string, dir?: string, all?: boolean) => listDir(projectPath(projectId), dir ?? projectPath(projectId), all))
  fallback('fs:create', (_e, projectId: string, path: string, dir: boolean) => createPath(projectPath(projectId), path, dir))
  fallback('fs:rename', (_e, projectId: string, from: string, to: string) => renamePath(projectPath(projectId), from, to))
  fallback('fs:copy', (_e, projectId: string, from: string, to: string) => copyPath(projectPath(projectId), from, to))
  fallback('fs:trash', (_e, projectId: string, path: string) => trashPath(projectPath(projectId), path))
  fallback('fs:all', (_e, projectId: string) => allFiles(projectPath(projectId)))
  fallback('fs:search', (_e, projectId: string, q: string, o) => search(projectPath(projectId), q, o ?? {}))
  fallback('fs:reveal', (_e, projectId, path) => {
    // a chat's own worktree is outside its project folder
    if (path.startsWith(projectPath(projectId)) || chats.allChats().some((m) => m.worktree && m.cwd && samePath(m.cwd, path))) desktop.reveal(normalize(path))
  })
  // ports
  handle('ports:list', () => ports.list())
  handle('ports:watch', (_e, on) => ports.watch(on))
  handle('ports:kill', (_e, pid, force) => ports.kill(pid, force))
  handle('ports:cleanDead', () => ports.cleanDead())
  handle('ports:dockerStop', (_e, id) => ports.dockerStop(id))
  handle('ports:share', (_e, port) => ports.share(port))
  handle('ports:unshare', (_e, port) => ports.unshare(port))
  handle('ports:rerun', (_e, ptyId, cmd, from, to) => ports.rerun(ptyId, cmd, from, to))
  handle('ports:takeover', (_e, ptyId, port, cmd) => ports.takeover(ptyId, port, cmd))
  handle('ports:dockerDisk', () => ports.dockerDisk())
  handle('ports:dockerPrune', (_e, what) => ports.dockerPrune(what))
  // a chat in its own folder lists that folder's servers, under its chatId
  handle('mcpsrv:list', (_e, projectId, accountId, chatId) => mcpServers.list(chatId ?? projectId, chatId ? chats.cwdOfChat(chatId) : projectPath(projectId), accountId))
  handle('mcpsrv:act', (_e, projectId, accountId, name, action, chatId) => mcpServers.act(chatId ?? projectId, chatId ? chats.cwdOfChat(chatId) : projectPath(projectId), accountId, name, action))
  handle('projects:clone', async (_e, parent: string, url: string) => openPath(await gitClone(parent, url), false, true))
  handle('ports:openFolder', (_e, port) => {
    const f = ports.folderOf(port)
    if (!f) throw new Error(t('That server isn’t running anymore.'))
    return openPath(f)
  })

  fallback('fs:browse', async (_e, projectId, path, errorMessage) => {
    if (!/\.html?$/i.test(path)) return
    const root = projectPath(projectId)
    let file = await insideAny([root, ...checkouts()], path)
    if (!existsSync(file)) file = await inside(root, join(root, '.those-guys', 'out', relative(root, file)))
    if (!existsSync(file)) throw new Error(errorMessage ?? t('{name} doesn\'t exist yet', { name: basename(file) }))
    if (!/\.html?$/i.test(realpathSync(file))) return // a link named like a page
    const err = await desktop.openPath(file)
    if (err) throw new Error(err)
  })
  fallback('fs:watch', (e, projectId: string) => watchProject(e, projectId, projectPath(projectId)))
  fallback('git:head', (_e, projectId: string, path: string) => headText(projectPath(projectId), path))
  fallback('git:show', (_e, projectId, path, ref) => {
    if (ref && !isSha(ref.replace(/\^$/, ''))) throw new Error('Not a commit')
    return headText(projectPath(projectId), path, ref)
  })
  fallback('git:changes', (_e, projectId) => gitChanges(projectPath(projectId)))
  fallback('git:init', (_e, projectId) => gitInit(projectPath(projectId)))
  fallback('git:stage', (_e, projectId, paths) => gitStage(projectPath(projectId), paths))
  fallback('git:unstage', (_e, projectId, paths) => gitUnstage(projectPath(projectId), paths))
  fallback('git:discard', async (_e, projectId, tracked, untracked) => {
    const root = projectPath(projectId)
    for (const path of untracked) await trashPath(root, join(root, path))
    return tracked.length ? gitDiscard(root, tracked) : null
  })
  fallback('git:commit', (_e, projectId, message, all, amend) => gitCommit(projectPath(projectId), message, all, amend))
  fallback('git:stageContent', async (_e, projectId, path, text) => {
    const root = projectPath(projectId)
    return gitStageContent(root, slash(relative(await realpath(root), await inside(root, path))), text)
  })
  fallback('git:stash', (_e, projectId) => gitStash(projectPath(projectId)))
  fallback('git:stashPop', (_e, projectId, i) => gitStashPop(projectPath(projectId), i))
  fallback('git:stashApply', (_e, projectId, i) => gitStashApply(projectPath(projectId), i))
  fallback('git:stashDrop', (_e, projectId, i) => gitStashDrop(projectPath(projectId), i))
  fallback('git:stashList', (_e, projectId) => gitStashList(projectPath(projectId)))
  fallback('git:log', async (_e, projectId, skip, path) => {
    const root = projectPath(projectId)
    return gitLog(root, skip, path && slash(relative(await realpath(root), await inside(root, path))))
  })
  fallback('git:commitFiles', (_e, projectId, sha) => gitCommitFiles(projectPath(projectId), sha))
  fallback('fs:replace', (_e, projectId, files, q, replacement, o) => replaceIn(projectPath(projectId), files, q, replacement, o))

  const roots = () => [
    ...projects.filter((p) => !p.closed).map((p) => p.path),
    ...load<string[]>('loose-files.json', []),
    ...checkouts(),
    ...prs.prDirs.values(),
    ...treeDirs.values(),
    join(workflows.home(), 'quick'),
  ]
  fallback('fsp:stat', (_e, path: string) => viaProvider(() => pStat(roots(), path)))
  fallback('fsp:readdir', (_e, path: string) => viaProvider(() => pReaddir(roots(), path)))
  fallback('fsp:read', (_e, path: string) => viaProvider(() => pRead(roots(), path)))
  fallback('fsp:probe', (_e, path: string) => viaProvider(() => pProbe(roots(), path)))
  fallback('fsp:write', (_e, path: string, data: Uint8Array) => viaProvider(() => pWrite(roots(), path, data)))
  fallback('fsp:mkdir', (_e, path: string) => viaProvider(() => pMkdir(roots(), path)))
  fallback('fsp:delete', (_e, path: string) => viaProvider(() => pDelete(roots(), path)))
  fallback('fsp:rename', (_e, from: string, to: string) => viaProvider(() => pRename(roots(), from, to)))

  fallback('lsp:start', (e, projectId: string, serverId: string) => lsp.startServer(e, projectId, projectPath(projectId), serverId, !isPrPid(projectId) && !trust.distrusted(treeOf(projectId)?.[0] ?? projectId)))
  fallback('lsp:send', (_e, key, msg) => lsp.sendToServer(key, msg as Parameters<typeof lsp.sendToServer>[1]))
  fallback('lsp:stop', (_e, key: string) => lsp.stopServer(key))
  // ponytail: PR checkouts and WSL projects go unlinted; port src-tauri/src/lint.rs here if they need it
  fallback('lint:run', () => ({ ran: [], items: [] }))

  fallback('chats:image', (_e, projectId, data, ext) => chats.saveImage(projectId, data, ext))
  fallback('chats:file', (_e, projectId, name, data) => chats.saveFile(projectId, name, data))
  handle('chats:pick', (_e, projectId) => chats.pickFiles(projectId))
  handle('files:dropped', (_e, paths) => chats.droppedFiles(paths))
  fallback('chats:pastes', (_e, projectId) => chats.pastes(projectId))
  fallback('chats:openImage', (_e, name) => {
    const path = chats.pastePath(name)
    if (path) void desktop.openPath(path)
  })
  fallback('chats:out', (_e, projectId) => chats.outFiles(projectId))
  fallback('chats:openOut', (_e, projectId, name) => {
    const path = chats.outPath(projectId, name)
    if (path) opensAsDocument(path) ? void desktop.openPath(path) : desktop.reveal(path)
  })
  handle('desk:dir', () => projectPath(QUICK))
  handle('desk:collections', () => chats.collections())
  handle('desk:setCollections', (_e, list) => chats.setCollections(list))
  handle('desk:organize', (_e, id, patch) => chats.organize(id, patch))
  handle('desk:delete', (_e, id) => serial(() => chats.deleteDeskChat(id)).finally(phoneRelist))
  handle('desk:sources', (_e, id, sources) => chats.setSources(id, sources))
  handle('desk:versions', (_e, id, name) => deskVersions.versions(id, chats.deskOut(id), name))
  handle('desk:version', (_e, id, name, hash) => deskVersions.versionBytes(id, name, hash))
  handle('desk:restore', (_e, id, name, hash, current) => {
    if (chats.isBusy(id)) throw new Error(t('Wait until it’s done working to restore a version.'))
    deskVersions.restore(id, chats.deskOut(id), name, hash, current)
  })
  fallback('chats:openOutDir', (_e, projectId) => void desktop.openPath(chats.outDirMade(projectId)))
  fallback('chats:artifact', async (_e, projectId, name, op) => {
    const path = chats.artifactPath(projectId, name)
    if (!path) return
    if (op === 'reveal') return desktop.reveal(path)
    if (op === 'trash') return desktop.trash(chats.droppedPath(name) ? dirname(path) : path)
    if (/\.(png|jpe?g|gif|webp)$/i.test(path)) return clipboard.image(await image.png(path))
    return clipboard.text(/\.(txt|md|json|csv|ya?ml|html?|css|[jt]sx?|py|sh|sql|log|svg|xml)$/i.test(path) ? await readFile(path, 'utf8') : path)
  })

  handle('chats:cleanArtifacts', async (_e, projectId, days, pasted, count) => {
    const before = Date.now() - Math.max(1, days) * 86_400_000
    const old = [
      ...chats.outFiles(projectId, Infinity).filter((f) => f.ts < before).map((f) => ({ path: chats.outPath(projectId, f.name), size: f.size })),
      // a dropped file sits in a folder of its own, which goes with it
      ...(pasted ? chats.pastes(projectId).filter((p) => p.ts < before).map((p) => ({ path: chats.droppedPath(p.name) ? dirname(chats.droppedPath(p.name)!) : chats.pastePath(p.name), size: p.size })) : []),
    ].filter((f): f is { path: string; size: number } => !!f.path && existsSync(f.path))
    if (count) return { n: old.length, bytes: old.reduce((sum, f) => sum + f.size, 0) }
    let n = 0, bytes = 0
    for (const f of old)
      await desktop.trash(f.path).then(() => (n++, (bytes += f.size)), (err) => log('artifacts', `trash ${f.path}: ${err?.message ?? err}`)) // one that won't go doesn't stop the rest
    return { n, bytes }
  })

  // accounts that affect the agent backend
  handle('accounts:login', (_e, id, projectId) => accounts.loginAccount(id, projectPath(projectId)))
  handle('accounts:add', (_e, provider, label, projectId) => accounts.addAccount(provider, label, projectId && projectPath(projectId)))
  handle('accounts:refresh', () => {
    if (accounts.refreshSoon()) {
      versions.recheck() // updated outside the app meanwhile
      void pushOutdated()
    }
  })
  handle('agents:outdated', () => agentsOutdated())
  handle('antigravity:noAuto', () => autoOff())
  // here: the CLI this project's chats run; else the one the user's agents run (the picker's models are its)
  handle('agents:update', (_e, provider, projectId, here) => {
    const home = here ? projectPath(projectId) : wsl.agentHome()
    versions.watchUpdate(provider, home, () => {
      void accounts.refreshModels(accounts.listAccounts().filter((a) => a.provider === provider).map((a) => a.id))
      void pushOutdated()
    })
    return versions.updateCmd(provider, projectPath(projectId), home)
  })
  // chats
  handle('session:deleted', (_e, ids) => chats.deletedChats(ids))
  handle('session:delete', (_e, pid, sid, ids) => serial(async () => {
    if (!projects.some((p) => p.id === pid && !p.closed)) throw new Error(t('Unknown project'))
    return chats.deleteSession(pid, sid, ids)
  }).finally(phoneRelist))
  handle('chats:create', (_e, projectId, model, mode, dirs) => {
    const meta = chats.createChat(projectId, ModelChoiceSchema.parse(model), mode, { title: 'New chat', ...(dirs?.length ? { dirs: dirs.map((d) => d.replace(/^~(?=\/|$)/, homedir())).filter((d) => existsSync(d)) } : {}) })
    if (projectId === QUICK) chats.send('quick:changed', null)
    return meta
  })
  handle('chats:fork', (_e, id) => chats.forkChat(id))
  handle('chats:edit', async (_e, id, index) => {
    await chats.editMessage(id, index)
    phone.event('chat:reload', { chatId: id }) // the window cuts its own copy; a phone with the chat open would keep the dropped turns
  })
  handle('chats:recap', (_e, id) => chats.recap(id))
  handle('worktree:branches', (_e, projectId) => worktrees.branches(projectId))
  handle('worktree:open', (_e, id, branch, create) => worktrees.openTree(id, branch, create))
  handle('worktree:fork', (_e, id, branch, create) => worktrees.forkToTree(id, branch, create))
  handle('chats:move', (_e, id, projectId, branch, create) => worktrees.moveChat(id, projectId, branch, create))
  handle('worktree:local', (_e, id) => worktrees.toLocal(id))
  pty.onCwd((id, owner, cwd) => void worktrees.whereIs(owner, cwd).then((where) => chats.send('pty:where', { id, where }), () => {}))
  handle('worktree:shell', (_e, projectId, ptyId, branch, create) => worktrees.shellTree(projectId, ptyId, branch, create))
  handle('worktree:release', (_e, ids) => worktrees.release(ids))
  handle('worktree:stat', (_e, id) => worktrees.stat(id))
  handle('worktree:merge', (_e, id) => worktrees.merge(id))
  handle('worktree:list', (_e, projectId) => worktrees.list(projectId))
  handle('worktree:remove', (_e, projectId, dir, force) => worktrees.remove(projectId, dir, force))
  handle('chats:quick', () => chats.allChats().filter((m) => m.projectId === QUICK))
  handle('chats:get', (_e, id) => chats.getChat(id))
  handle('chats:flush', () => chats.flushLogs())
  // in a loop's run that failed or stopped, what you write is its next turn (loops.takeOver)
  const typed = (id: string, text: string, images?: string[]) => void ((images?.length || !loops.takeOver(id, text)) && chats.sendSafe(id, text, images, true))
  handle('chats:send', (_e, id, text, images) => typed(id, text, images))
  // a queued /clear, /fork or /new is the window's, as when it's typed there
  chats.onTyped((id, text, images) => { if (/^\/(clear|fork|new)\s*$/.test(text.trim())) chats.sendTo('app', 'chat:typed', { chatId: id, text }); else typed(id, text, images) })
  handle('chats:queue', (_e, id, text, images) => chats.queue(id, text, images))
  handle('chats:unqueue', (_e, id, item) => chats.unqueue(id, item))
  handle('chats:schedule', (_e, id, at, text, images) => chats.schedule(id, at, text, images))
  handle('chats:model', (_e, id, model) => chats.setModel(id, ModelChoiceSchema.parse(model)))
  handle('chats:mode', (_e, id, mode) => chats.setMode(id, mode))
  handle('chats:work', (_e, id, mode) => chats.setWork(id, mode))
  handle('chats:chrome', (_e, id, action) => chats.chrome(id, action))
  handle('chats:title', (_e, id, title) => chats.setTitle(id, title, true))
  handle('chats:interrupt', (_e, id) => chats.interrupt(id))
  handle('chats:goal', (_e, id, text) => chats.setGoal(id, text))
  handle('chats:stopTask', (_e, id, taskId) => chats.stopTask(id, taskId))
  handle('chats:steer', (_e, id, text, images) => chats.steer(id, text, images))
  handle('chats:compact', (_e, id) => chats.compactSafe(id))
  handle('chats:handoff', (_e, id) => chats.handoffSafe(id))
  handle('chats:handoffTo', (_e, from, to, note) => chats.handoffToSafe(from, to, note))
  handle('chats:commands', (_e, id) => chats.commands(id))
  handle('chats:complete', (_e, id, text) => chats.complete(id, text))
  handle('chats:find', (_e, query, sessions) => chats.findSessions(query, sessions))
  handle('chats:permission', (_e, reqId, decision) => chats.answerPermission(reqId, decision))
  handle('chats:answer', (_e, reqId, answers) => chats.answerAsk(reqId, answers ?? null))
  handle('chats:plan', (_e, reqId, reply) => { chats.answerAsk(reqId, PlanReplySchema.parse(reply)) })
  handle('chats:team', (_e, projectId, teamId, from) => teams.startTeam(projectId, teamId, from))
  handle('chats:pause', (_e, id, on) => chats.pauseTeam(id, on))
  handle('chats:leaveTeam', (_e, id) => chats.leaveTeam(id))
  handle('chats:joinTeam', (_e, id, teamId) => teams.joinTeam(id, teamId))
  handle('limits:get', () => chats.getLimits())
  handle('limits:refresh', () => chats.refreshLimits())

  // Preferences, look import, clipboard/audio and other OS-local calls are handled in Tauri/Rust.
  handle('app:mcpSetup', (_e, cli) => mcp.setupCommand(cli))
  handle('app:cli', () => cliStatus())
  handle('app:installCli', () => installCli())
  handle('app:whatsNew', (_e, asked) => whatsNew(asked))
  // Straight to this app's row in Notifications is handled in Tauri/Rust.

  // past sessions from the CLIs' own history
  let found: history.FoundProject[] = []
  handle('history:scan', async () => (found = await history.scan(chats.knownSessions(), new Set(projects.filter((p) => !p.closed).map((p) => p.path)), app.path('userData'), undefined, wsl.wslAccounts())))
  handle('history:prompts', () => history.prompts())
  handle('history:import', (_e, paths) => serial(async () => {
    const out = []
    for (const f of found.filter((x) => paths.includes(x.path))) out.push(await importFound(f))
    return out
  }))
  // Sessions run in this project's folder outside the app since the last look, brought in as done chats.
  handle('history:sync', (_e, projectId) => serial(async () => {
    const p = projects.find((x) => x.id === projectId)
    if (!p) return []
    const [f] = await history.scan(chats.knownSessions(), new Set(), app.path('userData'), p.path, wslOf(p.path) ? wsl.wslAccounts() : [])
    return [...(f ? (await importFound(f)).chats : []), ...sync.takeArrived(projectId)] // and those synced from other computers
  }))
  handle('sync:get', () => sync.syncStatus())
  handle('sync:set', (_e, url) => sync.setSync(url))
  handle('sync:create', () => sync.createRepo())
  handle('sync:now', () => sync.syncNow())
  handle('gh:status', () => sync.ghStatus())
  handle('gh:canInstall', () => sync.canInstallGh())
  handle('gh:install', () => sync.installGh())
  handle('gh:login', () => sync.loginGh())
  handle('install:missing', () => sync.missingHere().filter((m) => !getPrefs().installAsked?.includes(m.provider)))
  handle('install:start', (_e, provider, projectId) => {
    accounts.watchLogin(provider)
    return accounts.installCmd(provider, projectPath(projectId))
  })
  handle('wsl:detect', async () => (getPrefs().wslAsked ? null : wsl.detectWsl()))
  handle('wsl:use', async () => {
    const w = await wsl.detectWsl()
    if (!w) return
    setPrefs({ wsl: { distro: w.distro, home: w.home }, wslAsked: true })
    accounts.addDefaults(w.tools) // its chats run on the distro's own logins
    void accounts.refreshModels(w.tools.map((p) => `${p}-default`))
    void pushOutdated()
  })

  // workflows: recipes in ~/those-guys/recipes, run as chats
  handle('workflows:list', () => workflows.listWorkflows())
  handle('workflows:save', (_e, w) => workflows.saveWorkflow(WorkflowSchema.parse(w)))
  handle('workflows:delete', (_e, id) => workflows.deleteWorkflow(id))
  handle('workflows:run', (_e, id, cwd) => workflows.runWorkflow(id, cwd))
  handle('workflows:build', (_e, text, model, projectPath, draft) =>
    workflows.buildWorkflow(text, ModelChoiceSchema.parse(model), projectPath, draft && WorkflowDraftSchema.parse(draft)))
  handle('loops:sessions', () => sessionLoops.sessionLoops())
  handle('loops:cancel', (_e, chatId, jobId) => sessionLoops.cancel(chatId, jobId))
  handle('workflows:reveal', (_e, id) => void workflows.revealWorkflow(id))
  handle('workflows:next', (_e, schedule) => {
    try {
      return { at: workflows.nextRun(schedule)?.getTime() ?? null }
    } catch (err) {
      return { at: null, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // loops: workflows that go on until their checks pass (loops.ts); the bell (inbox.ts)
  const loopKnown = (id: string) => {
    if (!workflows.listWorkflows().some((w) => w.id === id)) throw new Error(t('That workflow is gone.'))
  }
  handle('loops:run', (_e, id, ref) => loops.runLoop(id, ref))
  handle('loops:issues', (_e, id) => loops.loopIssues(id))
  handle('loops:test', (_e, source, onlyIf, from) => loops.testWhen(LoopPartsSchema.shape.source.unwrap().unwrap().parse(source), onlyIf, from))
  handle('loops:keep', (_e, chatId) => loops.keepGoing(chatId))
  handle('loops:now', (_e, chatId) => loops.startNow(chatId))
  handle('loops:finish', (_e, chatId) => loops.finishRun(chatId))
  handle('loops:followUp', (_e, loopId, chatIds, text, model) => loops.followUpRuns(loopId, chatIds, text, ModelChoiceSchema.parse(model)))
  handle('loops:stop', (_e, chatId) => loops.stopRun(chatId))
  handle('loops:resume', (_e, id) => loops.resumeLoop(id))
  handle('loops:state', () => loops.loopStates())
  handle('loops:memory', (_e, id) => (loopKnown(id), loops.readMemory(id)))
  handle('loops:setMemory', (_e, id, text) => (loopKnown(id), loops.writeMemory(id, text)))
  handle('inbox:list', () => inbox.listInbox())
  handle('inbox:read', (_e, id) => inbox.readInbox(id))
  // You: what those guys knows about you (brain.ts)
  handle('brain:get', () => brain.getBrain())
  handle('brain:apps', () => brain.apps())
  handle('brain:tell', (_e, text) => brain.tell(text))
  handle('brain:edit', (_e, id, text) => brain.correct(id, text))
  handle('brain:forget', (_e, id) => brain.forget(id))
  handle('brain:seen', () => brain.seen())
  handle('brain:chats', (_e, on) => brain.forChats(on))

  // teams: ~/those-guys/teams, global, an orchestrator and its workers (crew.ts gives it the tools)
  handle('teams:list', () => teams.listTeams())
  handle('teams:save', (_e, team) => teams.saveTeam(TeamSchema.parse(team)))
  handle('teams:delete', (_e, id) => teams.deleteTeam(id))
  handle('teams:build', (_e, text, model, draft) => teams.buildTeam(text, ModelChoiceSchema.parse(model), draft && TeamDraftSchema.parse(draft)))

  // ship: /ship from a button (a worktree's Open PR), and Review again
  handle('ship:start', (_e, chatId) => ship.shipAndWatch(chatId))
  handle('ship:home', (_e, chatId, base) => ship.goHome(chatId, base))
  handle('ship:review', (_e, chatId, reviewers, level, whole) => void ship.reviewAgain(chatId, reviewers.map((m) => ModelChoiceSchema.parse(m)), level ?? '', !!whole))

  // tasks: meetings' action items, your own in ~/those-guys/tasks.json, Jira and Linear read only
  handle('tasks:list', () => tasks.listTasks())
  handle('tasks:add', (_e, text, due) => tasks.addTask(text, due))
  handle('tasks:edit', (_e, key, patch) => tasks.editTask(key, patch))
  handle('tasks:mark', (_e, key, patch) => tasks.markTask(key, patch))
  handle('tasks:start', (_e, key, projectId, text, ref) => tasks.startTask(key, projectId, projectPath(projectId), text, ref))
  handle('tasks:base', (_e, projectId) => gitBase(projectPath(projectId)))
  handle('tasks:issues', () => tasks.trackerIssues())
  handle('tasks:jiraFields', () => tasks.jiraFields())
  handle('tasks:trackers', () => tasks.trackers())
  handle('tasks:connect', (_e, k, token, site, email) => tasks.connectTracker(k, token, site, email))
  handle('tasks:disconnect', (_e, k, site) => tasks.disconnectTracker(k, site))
  handle('tasks:jiraSignIn', () => tasks.signInJira())
  handle('tasks:jiraSites', (_e, ids) => tasks.addJiraSites(ids))
  handle('tasks:jiraCancel', () => tasks.cancelJira())

  // meetings: ~/those-guys/meetings, recorded by the meetingd helper, discussed in ordinary chats
  handle('meetings:list', () => meetings.listMeetings())
  handle('meetings:get', (_e, id) => meetings.getMeeting(id))
  handle('meetings:done', (_e, id, i, done) => meetings.setDone(id, i, done))
  handle('meetings:gone', (_e, id, i, gone) => meetings.setGone(id, i, gone))
  handle('meetings:actions', () => meetings.openActions())
  handle('meetings:current', () => meetings.current())
  handle('meetings:who', (_e, id, at, name) => meetings.setSpeaker(id, at, name))
  handle('meetings:names', (_e, id, model) => void meetings.nameSpeakers(id, ModelChoiceSchema.parse(model)))
  handle('meetings:start', async (_e, title, lang, mic, label, key, template, room, audio, micMuted) => {
    const event = key ? gcal.eventFor(key) : undefined
    const prep = key ? meetings.prepped(key) : undefined // its prepped notes become the recording's
    const m = await meetings.withMeetingMic(!!(room ?? prep?.room), micMuted, (muted) =>
      prep ? meetings.resumeMeeting(prep.id, mic, room, audio, muted) : meetings.startMeeting(title, lang, mic, label ?? event?.label, event, template, room, audio, muted))
    gcal.dismiss()
    return m
  })
  handle('meetings:resume', (_e, id, mic) => meetings.appendWithMic(id, mic))
  handle('meetings:prep', (_e, key, lang, template) => {
    const event = gcal.eventFor(key)
    if (!event) throw new Error(t('That event isn’t on your calendars anymore.'))
    return meetings.prepped(key) ?? meetings.prepMeeting(lang, event, event.label, template)
  })
  handle('meetings:toEvent', (_e, id, next) => gcal.addToEvent(id, next))
  // Google Calendar (gcal.ts): accounts signed in through the browser, their events in Meetings, the rail and the quick bar
  handle('cal:get', () => gcal.get())
  handle('cal:connect', () => gcal.connect())
  handle('cal:remove', (_e, email) => gcal.remove(email))
  handle('cal:toggle', (_e, email, id, on) => gcal.toggle(email, id, on))
  handle('cal:refresh', () => gcal.refresh())
  handle('cal:nudged', () => gcal.nudging())
  handle('cal:dismiss', () => void gcal.dismiss())
  handle('meetings:label', (_e, id, label) => meetings.setLabel(id, label))
  handle('meetings:notes', (_e, id, text) => meetings.saveNotes(id, text))
  handle('meetings:summary', (_e, id, text) => meetings.saveSummary(id, text))
  handle('meetings:rename', (_e, id, to) => meetings.renameMeeting(id, to))
  handle('meetings:reveal', (_e, id) => meetings.revealMeeting(id))
  handle('meetings:slack', (_e, id, channel, name, what, skip, file) => meetings.toSlack(id, channel, name, what, skip, file))
  handle('meetings:export', (_e, id, notes) => meetings.exportMeeting(id, notes))
  handle('meetings:importInfo', (_e, text) => {
    const info = meetings.importInfo(text)
    return { ...info, ...eventsNear(gcal.get().events, info.startedAt, info.endedAt, info.title) }
  })
  handle('meetings:import', (_e, text, key) => {
    const event = key ? gcal.eventFor(key) : undefined
    if (key && !event) throw new Error(t('That event isn’t on your calendars anymore.'))
    return meetings.importMeeting(text, event)
  })
  handle('meetings:audioClip', async (_e, id, file, cuts) => new Uint8Array(await meetings.audioClip(id, file, cuts)))
  handle('meetings:audioSlack', (_e, id, file, cuts, channel) => meetings.audioToSlack(id, file, cuts, channel))
  handle('slack:status', () => slack.slackStatus())
  handle('slack:connect', (_e, token) => slack.connectSlack(token))
  handle('slack:listen', (_e, token) => slack.listenSlack(token))
  handle('slack:hi', () => slack.waitHi())
  handle('slack:hiStop', () => slack.stopHi())
  handle('slack:disconnect', () => slack.disconnectSlack())
  handle('slack:channels', () => slack.slackChannels())
  handle('slack:people', () => slack.slackPeople())
  handle('slack:post', async (_e, to, text) => void (await slack.postSlack(to, text)))
  handle('slack:manifest', () => JSON.stringify(slack.MANIFEST, null, 2))
  handle('meetings:mics', () => meetings.listMics())
  handle('meetings:windows', () => meetings.listWindows())
  handle('meetings:stop', () => meetings.stopMeeting())
  handle('meetings:keep', () => meetings.keepRecording())
  handle('meetings:pause', (_e, paused) => meetings.pauseMeeting(paused))
  handle('meetings:lang', (_e, lang) => meetings.setMeetingLang(lang))
  handle('meetings:micMuted', (_e, muted) => meetings.setMeetingMicMuted(muted))
  handle('meetings:mic', (_e, uid) => meetings.setMeetingMic(uid))
  handle('dictate:start', (_e, lang) => startDictation(lang))
  handle('dictate:stop', (_e, cancel) => stopDictation(cancel))
  handle('meetings:chat', (_e, id, model, kind) => meetings.meetingChat(id, ModelChoiceSchema.parse(model), kind))
  handle('meetings:summarize', (_e, id, model, template, focus) => meetings.summarize(id, ModelChoiceSchema.parse(model), template, focus))
  handle('meetings:autoNow', (_e, id) => meetings.runAuto(id))
  handle('meetings:autoSkip', (_e, id) => meetings.skipAuto(id))
  handle('meetings:templates', () => meetings.templates())
  handle('meetings:delete', (_e, id) => meetings.deleteMeeting(id))
  handle('meetings:audioLive', (_e, on) => meetings.audioLive(on))
  handle('meetings:audioKeep', (_e, id, keep) => meetings.audioKeep(id, keep))
  handle('meetings:audioDelete', (_e, id) => meetings.audioDelete(id))
  handle('storage:usage', () => storage.usage(projects.map((p) => ({ id: p.id, name: p.name }))))
  handle('storage:reveal', (_e, cat) => storage.reveal(cat))
  handle('meetings:search', (_e, q) => meetings.searchMeetings(q))
  handle('meetings:ask', (_e, ids, scope, model, all) => meetings.askChat(ids, scope, ModelChoiceSchema.parse(model), all))
  handle('meetings:asks', () => meetings.asks())
  handle('meetings:brief', (_e, key) => {
    const ev = gcal.eventFor(key)
    return ev ? meetings.brief(ev) : null
  })

  // review: GitHub PRs asked of you, through gh (prs.ts); each read with an agent's guide and tested in its checkout
  handle('links:take', () => widgets.takeLinks())
  handle('prs:list', async (_e, scope, q, fresh) => {
    const list = await prs.listPrs(scope, q, fresh)
    if (scope !== 'repos' && !q) widgets.keepPrs(list)
    return list
  })
  handle('prs:get', (_e, repo, n) => prs.snapshot(repo, n))
  handle('prs:last', (_e, repo, n) => prs.lastSnapshot(repo, n))
  handle('prs:checkout', (_e, repo, n) => prs.checkout(repo, n))
  handle('prs:cleanup', (_e, repo, n) => prs.cleanup(repo, n))
  handle('prs:state', (_e, repo, n) => prs.getState(repo, n))
  handle('prs:mark', (_e, repo, n, patch) => prs.mark(repo, n, ReviewMarkSchema.parse(patch)))
  handle('prs:guide', (_e, repo, n, model, note) => prs.buildGuide(repo, n, ModelChoiceSchema.parse(model), note))
  handle('prs:suggest', (_e, repo, n, model, note) => prs.buildReview(repo, n, ModelChoiceSchema.parse(model), note))
  handle('prs:instructions', (_e, repo) => prs.getInstructions(repo))
  handle('prs:setInstructions', (_e, repo, list) => prs.setInstructions(repo, GuideInstructionsSchema.parse(list)))
  handle('prs:lang', (_e, repo) => prs.getRepoLang(repo))
  handle('prs:setLang', (_e, repo, lang) => prs.setRepoLang(repo, lang))
  handle('prs:memory', (_e, repo) => prs.getMemory(repo))
  handle('prs:setMemory', (_e, repo, m) => prs.setMemory(repo, ReviewMemorySchema.parse(m)))
  handle('prs:testChat', (_e, repo, n, model, mode) => prs.testChat(repo, n, ModelChoiceSchema.parse(model), mode === 'together' ? 'together' : 'alone'))
  handle('prs:followUp', (_e, repo, n) => prs.followUp(repo, n))
  handle('prs:ask', (_e, repo, n, model) => prs.askChat(repo, n, ModelChoiceSchema.parse(model)))
  handle('prs:review', (_e, repo, n, event, body, sha) => prs.submitReview(repo, n, event, body, sha))
  handle('prs:comment', (_e, repo, n, sha, c) => prs.postComment(repo, n, sha, LineCommentSchema.parse(c)))
  handle('prs:file', (_e, repo, n, sha, path) => prs.fileAt(repo, n, sha, path))
  handle('prs:commitDiff', (_e, repo, n, sha) => prs.commitDiff(repo, n, sha))
  handle('prs:reveal', (_e, repo, n) => prs.reveal(repo, n))
  handle('prs:context', (_e, repo, n) => prs.getContext(repo, n))
  handle('prs:setContext', (_e, repo, n, off) => prs.setContextOff(repo, n, off))
  handle('prs:copyScorecard', (_e, repo, n, png) => prs.copyScorecard(repo, n, png))
  handle('prs:showScorecard', (_e, repo, n) => prs.showScorecard(repo, n))
  handle('prs:sourcesMissing', () => prs.reviewSourcesMissing())

  // the quick bar (quick.ts): its size, closing it, and what it hands to the app's window
  handle('quick:size', (_e, h, w) => quick.fit(h, w))
  handle('quick:hide', () => quick.hide())
  handle('quick:app', (_e, kind, id) => {
    if (!chats.showApp()) return
    if (kind === 'meeting') chats.sendTo('app', 'meetings:open', { id })
    else chats.sendTo('app', 'chat:reveal', { chatId: id, projectId: chats.getChat(id).meta?.projectId })
  })

  // the renderer's answer to an MCP tool that needed the pane layout
  handle('mcp:reply', (_e, reqId, r) => mcp.reply(reqId, r))
  handle('code:dirty', (_e, paths) => void (dirtyPaths = paths))

  handle('phone:state', () => phone.state())
  handle('phone:pair', () => phone.pair())
  handle('phone:confirm', (_e, reqId, ok) => phone.confirm(reqId, ok))
  handle('phone:forget', (_e, id) => phone.forget(id))
}

/** The files behind tg-asset:// URLs (read-only, those folders only); a phone gets img, out and meet. */
function assetFile(u: URL): string | null {
  const rel = decodeURIComponent(u.pathname.slice(1))
  const [pid, ...name] = rel.split('/')
  return u.host === 'look' ? lookAssetPath(rel) : u.host === 'img' ? chats.pastePath(rel) : u.host === 'out' ? chats.outPath(pid, name.join('/')) : u.host === 'meet' ? meetings.snapshotPath(pid, name.join('/')) : null
}

/** Chats a phone lists: the user's own sessions (no workflow runs, PR tests, team workers or loop runs), busy ones first. */
function remoteChats(): RemoteChat[] {
  const open = new Set([QUICK, ...projects.filter((p) => !p.closed).map((p) => p.id)])
  const at = (id: string) => { try { return statSync(chats.chatLogFile(id)).mtimeMs } catch { return 0 } }
  const favs = new Set(favorites())
  return chats.allChats()
    .filter((m) => open.has(m.projectId) && !m.workflowId && !m.pr && !m.lead && !m.loop && !m.followUp)
    .map((m) => {
      const busy = chats.isBusy(m.id)
      return { id: m.id, projectId: m.projectId, title: m.title, busy, needs: busy && chats.needsYou(m.id), done: (m.projectId === QUICK ? m.desk?.archived : undefined) ?? !!m.done, ...(m.doing ? { doing: m.doing } : {}), at: at(m.id), model: m.model, fav: m.projectId === QUICK ? !!m.desk?.pinned : favs.has(m.id) }
    })
    .sort((a, b) => Number(b.busy) - Number(a.busy) || b.at - a.at)
    .filter((c, i) => i < 200 || c.fav)
}

const canReopen = (p: Project) => {
  try { return !!p.closed && statSync(p.path).isDirectory() } catch { return false }
}

/** A phone's Archived: the projects closed here whose folder is still there, the last closed first, with the chats a phone would list were they open. */
function remoteClosed(): RemoteClosed[] {
  const at = (id: string) => { try { return statSync(chats.chatLogFile(id)).mtimeMs } catch { return 0 } }
  const all = chats.allChats().filter((m) => !m.workflowId && !m.pr && !m.lead && !m.loop && !m.followUp)
  return projects.filter(canReopen)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, 100)
    .map((p) => ({ id: p.id, name: p.name, color: p.color, closedAt: p.closedAt ?? 0, chats: all.filter((m) => m.projectId === p.id).map((m) => ({ id: m.id, title: m.title, at: at(m.id) })).sort((a, b) => b.at - a.at).slice(0, 100) }))
}

/** What the agents wrote in the last two weeks, from the chats' own logs: a log is read again only once it changed, and phones asking together share one answer. */
const readTurns = turnReader((file) => { const s = statSync(file, { throwIfNoEntry: false }); return { at: s?.mtimeMs ?? 0, size: s?.size ?? 0 } }, (file) => readFile(file, 'utf8'))
/** What the person wrote in the chats a phone lists, worked in this month. Kept half a minute: every call reads each of those logs whole. */
let said: { at: number; got: Promise<string[]> } | null = null
const saidRead = async () => promptsOf(await Promise.all(remoteChats().filter((c) => c.at > Date.now() - 30 * 86_400_000).map((c) => readFile(chats.chatLogFile(c.id), 'utf8').catch(() => ''))))
let usageNow: ReturnType<typeof usageRead> | null = null
const phoneUsage = () => (usageNow ??= usageRead().finally(() => (usageNow = null)))
async function usageRead() {
  const now = Date.now(), since = dayStart(now, 13)
  const [turns, prs] = await Promise.all([readTurns(chats.allChats().map((m) => ({ file: chats.chatLogFile(m.id), pid: m.projectId })), since), merged(since)])
  return usageOf(turns, now, (id) => accounts.getAccount(id)?.provider ?? '', prs, (pid) => (pid === QUICK ? 'Desk' : projects.find((p) => p.id === pid)?.name))
}
/** The open projects' workspace files, which the shell writes. Read plainly: they aren't the backend's to set aside when one doesn't parse. */
const workspaces = () => projects.filter((p) => !p.closed).flatMap((p) => {
  try { return [{ pid: p.id, ws: JSON.parse(readFileSync(join(dataDir(), 'ws', `${p.id}.json`), 'utf8')) }] } catch { return [] }
})
const openSessions = () => workspaces().flatMap(({ pid, ws }) => sessionsOf(pid, ws))
/** The chats in the projects' favorite sessions. */
const favorites = () => workspaces().flatMap(({ ws }) => favoritesOf(ws))
/** Tells paired phones when a session is opened, closed, renamed or made a favorite: the shell saves workspaces without telling the backend, so their folder is watched. */
function watchSessions() {
  let was = '', stars = '', timer: ReturnType<typeof setTimeout> | undefined
  const dir = join(dataDir(), 'ws')
  try {
    mkdirSync(dir, { recursive: true })
    watch(dir, () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const now = JSON.stringify(openSessions()), favs = JSON.stringify(favorites())
        if (now !== was) (was = now, phone.event('day:changed', null))
        if (favs !== stars) (stars = favs, phone.event('favorites:changed', null))
      }, 500) // a layout change saves often
    }).on('error', () => {})
  } catch (err) { log('phone', `sessions not watched: ${String(err)}`) }
}
/** When the pull requests of the account GitHub's CLI is logged into were merged, anywhere on GitHub: asked every 10 minutes at most, null when it can't say. */
let mergedLast: { at: number; prs: Promise<number[] | null> } | null = null
function merged(since: number): Promise<number[] | null> {
  if (mergedLast && Date.now() - mergedLast.at < 10 * 60_000) return mergedLast.prs
  const day = new Date(since).toISOString().slice(0, 10)
  const prs = sync.gh('api', '-X', 'GET', 'search/issues', '-f', `q=is:pr is:merged author:@me merged:>=${day}`, '-f', 'per_page=100', '--paginate', '--jq', '.items[].closed_at')
    .then((out) => out.split('\n').filter(Boolean).map((x) => Date.parse(x)), () => null)
  mergedLast = { at: Date.now(), prs }
  return prs
}

/** Runs a phone's change to a chat, and gives the window what it changed: the sidebar's sessions are the window's, and it doesn't follow the chats of a project not opened since the app started. */
async function followed<T>(id: string, change: () => T | Promise<T>): Promise<T> {
  const was = chats.getChat(id).meta
  const got = await change()
  const { meta } = chats.getChat(id)
  if (was && meta && meta.projectId !== QUICK && (meta.title !== was.title || !!meta.done !== !!was.done)) chats.sendTo('app', 'phone:changed', { meta, was: { title: was.title, done: was.done } })
  return got
}

/** A chat started from a phone, on `picked` or else the project's latest chat's model, else the first account's default. In the sidebar here, the window not raised. */
async function phoneChat(projectId: string, text: string, images: string[], picked?: ModelChoice) {
  const at = (id: string) => statSync(chats.chatLogFile(id), { throwIfNoEntry: false })?.mtimeMs ?? 0
  const last = chats.allChats().filter((m) => m.projectId === projectId && !m.workflowId && !m.pr && !m.lead && accounts.getAccount(m.model.accountId)).sort((a, b) => at(b.id) - at(a.id))[0]
  let model = picked ?? last?.model
  if (!model) {
    const account = accounts.listAccounts()[0]
    const m = account && modelsFor(account)[0]
    if (!m) throw new Error(t('No agent account to start a chat with.'))
    model = { accountId: account.id, model: m.id, effort: m.efforts.includes('high') ? 'high' : m.efforts[0] ?? 'medium' }
  }
  const meta = chats.createChat(projectId, model, last?.work ?? (last && !isStage(last.mode) ? last.mode : 'auto'), { title: 'New chat' })
  if (projectId === QUICK) chats.send('quick:changed', null)
  chats.send('phone:opened', meta)
  chats.seen(true)
  chats.sendSafe(meta.id, text, images, true) // typed on the phone
  return meta
}

const phone = createPhone({
  read: () => load<PhoneFile>('phone.json', { devices: [] }),
  write: (f) => save('phone.json', f),
  seal: (text) => secrets.seal(text),
  unseal: (text) => secrets.unseal(text),
  call: (name, args) => {
    // a busy chat takes no new turn, and chats:send only tells the windows so: the phone has to know, to keep what was written
    if (name === 'chats:send' && chats.midTurn(String(args[0]))) throw new Error(t('The agent is still busy. Send it once it is done.'))
    return name === 'chats:send' || name === 'chats:queue' || name === 'chats:title' ? followed(String(args[0]), () => localCall(name, args)) : localCall(name, args)
  },
  projects: () => [{ id: QUICK, name: 'Desk', color: '--claude' }, ...projects.filter((p) => !p.closed).map(({ id, name, color }) => ({ id, name, color }))],
  chats: remoteChats,
  entries: (id) => chats.getChat(id).entries,
  chatLog: (id) => readFile(chats.chatLogFile(id), 'utf8'),
  me: () => getPrefs().name ?? '',
  photo: () => getPrefs().photo ?? '',
  look: () => { const p = getPrefs(); return { mode: !p.theme || p.theme === 'system' ? 'auto' : p.theme, light: p.lightTheme, dark: p.darkTheme } },
  files: () => [QUICK, ...projects.filter((p) => !p.closed).map((p) => p.id)]
    .flatMap((pid) => { try { return chats.outFiles(pid).slice(0, 100).map((f) => ({ pid, ...f })) } catch { return [] } })
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 200),
  newChat: phoneChat,
  day: () => {
    const now = Date.now(), { events } = gcal.get()
    return {
      sessions: openSessions(),
      events: eventsOf(now, events, meetings.listMeetings(), (id) => meetings.openItems(id).items.filter((x) => !x.question).length),
      next: nextOf(now, events),
    }
  },
  usage: phoneUsage,
  done: (id, done) => void followed(id, () => {
    if (done) chats.endChats([id])
    else chats.update(id, { done: false })
    if (chats.getChat(id).meta.projectId === QUICK) chats.organize(id, { archived: done }) // what Done is on the Desk
  }),
  favorite: (id, on) => {
    const { meta } = chats.getChat(id)
    if (meta.projectId === QUICK) chats.organize(id, { pinned: on })
    else chats.sendTo('app', 'phone:favorite', { meta, on }) // the window has the sessions; watchSessions hears it save them
  },
  power: (what) => {
    const [cmd, args] = process.platform === 'darwin'
      ? what === 'sleep' ? ['pmset', ['sleepnow']] : ['osascript', ['-e', 'tell application "loginwindow" to «event aevtrsdn»']]
      : isWin
        ? what === 'sleep' ? ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']] : ['shutdown', ['/s', '/t', '0']]
        : ['systemctl', [what === 'sleep' ? 'suspend' : 'poweroff']]
    execFile(cmd as string, args as string[], () => {})
  },
  models: () => {
    const fast = !!getPrefs().codexFast
    return accounts.listAccounts().map((a) => ({ id: a.id, label: a.label, provider: a.provider, models: modelsFor(a).map(({ id, label, efforts, description, supportsFast }) => ({ id, label, efforts, about: description, ...(a.provider === 'codex' && supportsFast ? { fast } : {}) })) }))
  },
  closed: remoteClosed,
  archived: (id) => {
    const pid = chats.allChats().find((m) => m.id === id)?.projectId
    return projects.some((p) => p.id === pid && p.closed)
  },
  reopen: (id) => {
    // The window can reopen or remove a project after the phone lists it. Only change this exact saved id.
    const opened = withLock('projects.json', () => {
      const saved = diskProjects()
      const p = saved.find((x) => x.id === id)
      if (!p || !canReopen(p)) return
      p.closed = false
      save('projects.json', saved)
      return p
    })
    if (!opened) return false
    reloadProjects()
    chats.sendTo('app', 'phone:reopened', opened) // the window stays where it is
    return true
  },
  fork: (id) => {
    const meta = chats.forkChat(id)
    if (meta.projectId === QUICK) chats.send('quick:changed', null)
    chats.send('phone:opened', meta)
    return meta
  },
  prompts: () => (said && Date.now() - said.at < 30_000 ? said : (said = { at: Date.now(), got: saidRead() })).got,
  fast: async (on) => {
    await setPrefs({ codexFast: on })
    prefsChanged({ codexFast: on })
    chats.send('prefs:changed', { codexFast: on })
  },
  saveImage: (pid, data, ext) => chats.saveImage(pid, data, ext),
  saveFile: (pid, name, data) => chats.saveFile(pid, name, data),
  asset: async (url) => {
    const u = new URL(url)
    if (u.host === 'meet' && !u.pathname.endsWith('.jpg')) return null // a meeting's snapshots only: its audio stays on this computer
    const file = assetFile(u)
    if (file && (statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_ASSET) throw new Error('remote:asset: too big for the phone') // before it is read: a film is gigabytes
    const bytes = file && (await readFile(file).catch(() => null)) // null: deleted since it was listed, and the phone says so
    return bytes ? new Uint8Array(bytes) : null
  },
  apps: ports.webApps,
  battery,
  branches: async () => {
    const all = await Promise.all(projects.filter((p) => !p.closed).map(async (p) => [p.id, await gitBranch(p.path)] as const))
    return Object.fromEntries(all.filter((x): x is [string, string] => x[1] !== null))
  },
  host: () => hostname().replace(/\.(local|lan|home)$/i, ''),
  push: async (n) => (await fetch(`${PUSH_GATEWAY}/v1/push`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(n), signal: AbortSignal.timeout(15_000) })).status,
  changed: (s) => chats.sendTo('app', 'phone:state', s),
  log: (what) => log('phone', what),
})
const phonePrefs = () => ({ on: !!getPrefs().phone, relay: getPrefs().phoneRelay || PHONE_RELAY })
/** No relay is built in: Settings asks for its address. TG_PHONE_RELAY stands in for it in development. */
const PHONE_RELAY = process.env.TG_PHONE_RELAY ?? ''
/** Where notifications for the phone app go (push/README.md): a token, a type and a sealed id, never what the chat says. */
const PUSH_GATEWAY = process.env.TG_PUSH_GATEWAY ?? 'https://tg-push-89000162236.us-central1.run.app'

const mcpDeps = { projects: () => projects, openPath, window: () => chats.appWindow()?.page }
function setAgentControl(on: boolean) {
  setPrefs({ mcp: on })
  if (on) mcp.startMcp(mcpDeps)
  else mcp.stopMcp()
}

// Same assertion as herdr's `caffeinate -d`: no idle sleep, no App Nap. Released when the process exits.
let letGo: (() => void) | null = null
function setAwake(on: boolean) {
  if (on && !letGo) letGo = power.keepAwake()
  if (!on && letGo) {
    letGo()
    letGo = null
  }
}


// Dev and tests can point the app at a throwaway data folder.
if (process.env.TG_USER_DATA) app.setPath('userData', process.env.TG_USER_DATA)

/**
 * Our own menu: the default one binds ⌘W to close the window, which the app uses for tabs and panes.
 * No undo/redo items either, so ⌘Z reaches the editor and inputs instead of the native menu.
 * The menu bar (tray on Windows) icon too: the way back to a closed window.
 */
function setMenu() {
  // Windows: the app's colored icon (a black template one disappears on a dark taskbar)
  const icon = isWin ? 'tray/tray.png' : 'tray/trayTemplate.png'
  tray.set({
    icon: app.packaged ? join(app.resources, icon) : join(import.meta.dirname, '../resources', icon),
    tooltip: 'Those guys',
    menu: [{ label: t('Open those guys'), click: showWindow }, { label: t('Check for Updates…'), click: () => void checkForUpdate(true) }, { type: 'separator' }, { label: t('Quit those guys'), click: () => app.quit() }],
  })
  // Windows shows no menu bar (the top bar is the title bar), only its shortcuts work, and Ctrl+C/Ctrl+R there
  // belong to terminals and the composer: no Edit menu or reload; the Agents and Help items are in Profile too.
  const mac: MenuItem[] = [{ role: 'appMenu' }, { label: t('Edit'), submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }]
  const keys = getPrefs().shortcuts ?? {}
  const item = (role: string, id: Shortcut) => ({ role, accelerator: accelerator(binding(keys, id)) })
  menu.set([
    ...(isWin ? [] : mac),
    { label: t('View'), submenu: [...(isWin ? [] : [item('reload', 'reload')]), item('toggleDevTools', 'devtools'), { type: 'separator' }, item('resetZoom', 'actual'), item('zoomIn', 'zoomIn'), item('zoomOut', 'zoomOut'), { type: 'separator' }, { role: 'togglefullscreen' }] },
    {
      label: t('Agents'),
      submenu: [
        { label: t('Let Agents Control This App'), type: 'checkbox', checked: !!getPrefs().mcp, click: (checked) => setAgentControl(checked) },
        { label: t('Copy Claude Code Setup Command'), click: () => clipboard.text(mcp.setupCommand()) },
        { label: t('Copy Codex Setup Command'), click: () => clipboard.text(mcp.setupCommand('codex')) },
      ],
    },
    ...(isWin ? [] : [{ label: t('Window'), submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'close' }] } satisfies MenuItem]),
    { role: 'help', submenu: [{ label: t('Check for Updates…'), click: () => void checkForUpdate(true) }, { label: t('Reveal Debug Log'), click: () => desktop.reveal(logFile()) }] },
  ])
}

// Launched from Finder/Dock, the app gets launchd's bare PATH, so codex, git, rg and language servers aren't found:
// take the PATH the user's login shell would have.
if (app.packaged && !isWin) {
  freshPath()
  // and to the shell's terminals: a command pane's `zsh -l -c` never reads .zshrc (src-tauri pty.rs login_path)
  tell('shell.path', { path: process.env.PATH })
}

// 0.52.0 moved from the "Those guys Dev" cert to Developer ID: macOS keeps the old grants (the toggle shows on) but refuses
// the new signature, so snapshots warn and "Them" records silence. Clear them once; the next use asks again.
// System Audio has no check to tell a stale grant from a good one (a refused tap just hears silence), so it's always cleared.
if (app.packaged && process.platform === 'darwin' && !getPrefs().audioReset) {
  setPrefs({ audioReset: true })
  execFile('tccutil', ['reset', 'AudioCapture', 'com.thoseguys.app'], () => {}) // the next meeting's tap asks
}
if (app.packaged && process.platform === 'darwin' && !getPrefs().tccReset) {
  void host<{ screen: string }>('perm.get').then(({ screen }) => {
    setPrefs({ tccReset: true })
    if (screen === 'granted') return // a grant that works: nothing stale
    // asking puts the app back in the Screen Recording list, where the person turns it on
    execFile('tccutil', ['reset', 'ScreenCapture', 'com.thoseguys.app'], () => { if (getPrefs().snapshots !== false) void permissions.ask('screen') })
  }).catch(() => {})
}

/** What a saved pref change does here; the renderer's side is its own (a language change reloads it). */
function prefsChanged(p: Partial<Prefs>) {
  // a phone reaches this computer only while it's awake
  if (p.awake !== undefined || p.phone !== undefined) setAwake(!!(getPrefs().awake || getPrefs().phone))
  if (p.phone !== undefined || p.phoneRelay !== undefined) phone.configure(phonePrefs())
  if (p.mcp !== undefined) setAgentControl(p.mcp)
  if (p.lang !== undefined) applyLang()
  else if (p.shortcuts) setMenu()
}

/** The UI language from the pref (or the OS's), for main's own texts and the menu. */
function applyLang() {
  setLang(langFor(getPrefs().lang, app.locale))
  setMenu()
}
// The page asks, before its modules load, which language to show (they translate as they are evaluated): see src/bridge.
serve('boot', () => ({ lang: getLang() }))

app.ready().then(async () => {
  startLog()
  applyLang()
  // meetings, chats and recipes are this user's: macOS makes folders others on the same computer can read
  if (process.platform !== 'win32') for (const dir of [workflows.home(), dataDir()]) {
    try { mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o700) } catch (e) { log('app', `${dir}: ${e}`) }
  }
  // tg-asset://look/<file> serves the imported theme and icon files, tg-asset://img/<name> pasted images, tg-asset://out/<pid>/<name> agent output, tg-asset://meet/<id>/<file> meeting snapshots and audio (read-only, those folders only).
  assets.serve((u) => {
    const file = assetFile(u)
    const notFound = () => new Response('not found', { status: 404 })
    // a missing file (a deleted paste, a moved worktree) is a 404
    return file ? fetch(pathToFileURL(file).toString()).catch(notFound) : notFound()
  })
  projects = diskProjects()
  chats.setProjectResolver(projectPath)
  chats.setCrew(crew)
  workflows.setProjectLookup((path) => projects.find((p) => samePath(p.path, path) && !p.closed)?.id)
  workflows.setRemotes({
    toKey: (path) => projects.find((p) => samePath(p.path, path))?.remote,
    toPath: (key) => (projects.find((p) => p.remote === key && !p.closed) ?? projects.find((p) => p.remote === key))?.path,
  })
  sync.setProjects(() => projects)
  trust.setProjects(() => projects)
  prs.setProjects(() => projects)
  worktrees.setProjectLookup((id) => projects.find((p) => p.id === id))
  sync.onSettings((p) => (prefsChanged(p), chats.send('prefs:changed', p))) // another computer's
  chats.onTurnEnd((id) => (sync.syncLater(), prs.testEnded(id)))
  chats.retryDeletedLogs()
  if (!await startWebhooks()) log('error', 'Webhook unavailable')
  chats.armSchedules()
  registerIpc()
  if (getPrefs().mcp || mcp.devBuild) mcp.startMcp(mcpDeps)
  mcp.startCli(mcpDeps)
  pty.writeShellHooks() // before the window: its shells start with the hook
  ports.startPorts(mcpDeps)
  if (getPrefs().awake || getPrefs().phone) setAwake(true)
  chats.onSend(phone.event)
  watchSessions()
  phone.configure(phonePrefs())
  createWindow().on('focus', () => (sync.syncSoon(), gcal.refreshSoon()))
  // remotes first: a repo's synced chats are matched by them
  void Promise.all(projects.map(readRemote)).then(workflows.upgradeRecipes).finally(() => sync.syncNow())
  void checkForUpdate()
  setInterval(() => void checkForUpdate(), 3600_000).unref()
  workflows.watchRecipes()
  teams.watchTeams()
  workflows.setLoopRunner((w, cwd, extra) => loops.startRun(w, { cwd, extra }))
  workflows.onMinute((now) => { try { loops.tick(now) } finally { sessionLoops.tick(now); void sessionLoops.watchTick(now) } })
  chats.onLoopNeeds(loops.needs)
  slack.onSlackEvent((e) => void loops.fromSlack(e))
  void slack.startListening()
  brain.start()
  loops.recover()
  setTimeout(() => void loops.pollSources(), 30_000) // tickets that came in while the app was closed
  workflows.startScheduler()
  meetings.watchMic()
  meetings.resumeAutos()
  meetings.sweepAudio()
  meetings.writeIndex() // INDEX.md: also for meetings from before it existed
  sync.onSynced(meetings.indexSoon)
  setInterval(meetings.sweepAudio, 6 * 3600_000).unref()
  gcal.start()
  widgets.start()
  agySweep()
  // Fresh model lists from the CLIs, then say which workflows lost their model; again daily, with whether the CLIs are behind.
  accounts.onAccountsChanged(() => chats.send('accounts:changed', null))
  const models = () => accounts.refreshModels().then(workflows.checkModels).catch((err) => log('models', String(err)))
  void models()
  void pushOutdated()
  // which agents the user has and their CLI versions: the first thing to ask about a chat that misbehaves
  const providers = [...new Set(accounts.listAccounts().map((a) => a.provider))]
  void Promise.all(providers.map(async (p) => `${p} ${(await versions.installedVersion(p)) ?? 'not on PATH'}`)).then((v) =>
    log('app', `${accounts.listAccounts().length} accounts, ${projects.length} projects; ${v.join(', ') || 'no agents'}`))
  setInterval(() => {
    versions.recheck()
    void models()
    void pushOutdated()
  }, 24 * 3600_000).unref()
  app.on('activate', showWindow)
  app.on('open-url', (url: string) => widgets.route(url, showWindow, (ch, payload) => chats.sendTo('app', ch, payload)))
})

const showWindow = () => void (chats.showApp() || createWindow())

let dirtyPaths: string[] = [] // editor files with unsaved edits, kept current by the renderer

/** Before quitting with servers, working agents or unsaved files, say what happens and let the user back out. */
async function askToQuit(): Promise<'quit' | 'save' | 'cancel'> {
  const servers = await pty.busyShells()
  const working = chats.workingCount()
  const unsaved = dirtyPaths.length
  const recording = meetings.current()
  if (!servers.length && !working && !unsaved && !recording) return 'quit'
  const stops = [
    ...servers.map((s) => `• ${s}`),
    working === 1 ? t('• 1 agent still working (their chats are saved)') : working ? t('• {n} agents still working (their chats are saved)', { n: working }) : '',
    recording ? t('• the meeting being recorded (its transcript so far is kept)') : '',
  ].filter(Boolean)
  const detail = [
    stops.length ? `${t('This stops:')}\n${stops.join('\n')}` : '',
    unsaved ? `${t('Not saved yet:')}\n${dirtyPaths.slice(0, 10).map((p) => `• ${basename(p)}`).join('\n')}${unsaved > 10 ? `\n${t('• and {n} more', { n: unsaved - 10 })}` : ''}` : '',
  ].filter(Boolean).join('\n\n')
  const buttons = unsaved ? [t('Save and quit'), t('Discard and quit'), t('Cancel')] : [t('Stop everything and quit'), t('Cancel')]
  const i = await dialog.ask({ kind: 'warning', title: t('Quit those guys?'), detail, buttons, cancel: buttons.length - 1 })
  return i === buttons.length - 1 ? 'cancel' : unsaved && i === 0 ? 'save' : 'quit'
}

/** Everything this process started that must not outlive it: agents, workflows, the meeting helper, language servers, the MCP socket. */
function stopWork() {
  workflows.stopWorkflows()
  teams.stopTeams()
  crew.stopAll()
  const meeting = meetings.stopAll()
  quick.destroy()
  const turns = chats.stopAll()
  lsp.stopAllServers()
  mcp.stopMcp()
  ports.stopPorts()
  return Promise.all([meeting, turns]) // recorder and turn endings before draining events
}
// the shell going away without asking (a crash, a kill, a dev restart) is a quit nobody can be asked about; its shells hang up with it
onShellGone(() => {
  void Promise.resolve(stopWork()).finally(stopWebhooks)
})

let quitting = false
let asking = false // a second ⌘Q while saving must not open another dialog
/** Whatever asks to quit (⌘Q, the menu, an update, the last window) comes here first; `cancel` keeps the app up. */
app.onQuit(async () => {
  if (quitting) return
  if (asking) return 'cancel'
  asking = true
  try {
    const choice = await askToQuit()
    if (choice === 'cancel') return 'cancel'
    const wc = mainWin && !mainWin.destroyed ? mainWin.page : undefined
    if (choice === 'save' && !(await mcp.askRenderer(wc, 'app_save_all', {}).catch(() => false))) {
      await dialog.ask({ kind: 'error', title: t('Some files could not be saved'), detail: t('Nothing was closed. Save or discard them, then quit again.'), buttons: ['OK'] })
      return 'cancel'
    }
    await mcp.askRenderer(wc, 'app_flush', {}).catch(() => {}) // pending layout saves; best effort
    await Promise.race([sync.syncNow(), new Promise((r) => setTimeout(r, 5000))]) // the last turns, to the other computers; best effort
    quitting = true
    await Promise.all([stopWork(), pty.killAll()])
    await Promise.all([stopWebhooks(), phone.flush(), chats.flushLogs().catch(() => {})]) // the denials of prompts the stop just answered, and Live Activities' ends, before the sidecar goes
  } finally {
    asking = false
  }
})
