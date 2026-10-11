import { app, BrowserWindow, ipcMain, dialog, shell, Menu, protocol, net, clipboard, ClipboardItem, nativeImage, Notification, powerSaveBlocker, nativeTheme, systemPreferences, Tray, desktopCapturer, type MenuItemConstructorOptions } from 'electron'
import { pathToFileURL } from 'node:url'
import { join, basename, dirname, normalize, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { FILES, QUICK, isPrPid, type Project } from '../shared/types'
import { ARGS, badArgs, LineCommentSchema, ModelChoiceSchema, PlanReplySchema, PrefsPatchSchema, QuickSendSchema, ReviewMarkSchema, ShipFlowSchema, TeamDraftSchema, TeamSchema, WorkflowDraftSchema, WorkflowSchema, type Calls, type CallName } from '../shared/ipc'
import { load, save } from './store'
import * as pty from './pty'
import * as ports from './ports'
import { gitRemote, gitWebUrl, gitStatus, gitBranches, gitFetch, gitSwitch, gitPush, gitPull, gitChanges, gitInit, gitStage, gitUnstage, gitDiscard, gitCommit, gitLog, gitCommitFiles, isSha } from './git'
import { inside, insideAny, listDir, createPath, renamePath, trashPath, allFiles, search, replaceIn, headText, watchProject, unwatchProject, viaProvider, pStat, pReaddir, pRead, pWrite, pMkdir, pDelete, pRename } from './files'
import * as lsp from './lsp'
import * as look from './look'
import * as accounts from './accounts'
import * as skills from './skills'
import * as chats from './chats'
import * as mcp from './mcp'
import * as history from './history'
import * as workflows from './workflows'
import * as teams from './teams'
import * as ship from './ship'
import * as crew from './crew'
import * as meetings from './meetings'
import * as prs from './prs'
import { watchSnapKeys } from './snap'
import * as quick from './quick'
import * as slack from './slack'
import * as gcal from './gcal'
import * as sync from './sync'
import * as wsl from './wsl'
import { modelsFor } from './agents/models'
import * as versions from './agents/versions'
import { checkForUpdate, whatsNew } from './update'
import { startLog, log, brief, logFile } from './log'
import { freshPath, isWin, samePath, slash, wslOf } from './platform'
import { getLang, langFor, setLang, t } from '../shared/i18n'

/** The PR checkouts a test or Ask chat works in (Review): its links may open there, like a project's. */
const checkouts = () => chats.allChats().flatMap((m) => ((m.pr || m.ask) && m.cwd ? [m.cwd] : []))
const COLORS = ['--claude', '--codex', '--gemini', '--dev', '--tunnel', '--db']
let projects: Project[] = []
const projectPath = (id: string) => {
  if (id === FILES) return homedir() // the Files space's terminal starts at home
  if (id === QUICK) return (mkdirSync(join(workflows.home(), 'quick'), { recursive: true }), join(workflows.home(), 'quick'))
  const pr = isPrPid(id) && id.match(/^pr:(.+)#(\d+)$/)
  if (pr) { // a PR's checkout; after a restart, its default worktree
    const dir = prs.prDirs.get(id) ?? prs.base(pr[1], Number(pr[2]))
    if (!existsSync(join(dir, '.git'))) throw new Error(t('Unknown project'))
    return (prs.prDirs.set(id, dir), dir)
  }
  const p = projects.find((x) => x.id === id)
  if (!p) throw new Error(t('Unknown project'))
  return p.path
}

/** Open a folder as a project: a known folder keeps its id (and reopens if closed), a new one gets an id. */
function openPath(path: string): Project {
  path = slash(path)
  const existing = projects.find((p) => samePath(p.path, path))
  if (existing?.closed) {
    projects = projects.map((p) => (p === existing ? { ...p, closed: false } : p))
    save('projects.json', projects)
  }
  if (existing) return { ...existing, closed: false }
  const p: Project = { id: randomUUID().slice(0, 8), path, name: basename(path), color: COLORS[projects.length % COLORS.length] }
  projects = [...projects, p]
  save('projects.json', projects)
  void readRemote(p).then((changed) => void (changed && sync.syncNow())) // its chats from other computers
  return p
}

/** The CLIs of the agents the user has accounts for, where their agents run, that are behind what's out. */
const agentsOutdated = async () =>
  (await Promise.all([...new Set(accounts.listAccounts().map((a) => a.provider))].map((p) => versions.outdated(p, wsl.agentHome())))).filter((o) => o != null)
/** To the renderer: the model picker and the update offer show them. */
const pushOutdated = async () => chats.send('agents:outdated', await agentsOutdated())

/** Where folder pickers start: the folder the last project was picked from; WSL users, their WSL home unless that was inside WSL too. */
function startDir(): string | undefined {
  const last = load<string | undefined>('last-open-dir.json', undefined)
  const w = look.getPrefs().wsl
  return w && !wslOf(last) ? normalize(wsl.unc(w.distro, w.home)) : last
}

/** Note the project's git remote (it can change); true when it did. */
async function readRemote(p: Project): Promise<boolean> {
  const remote = await gitRemote(p.path)
  const cur = projects.find((x) => x.id === p.id)
  if (!cur || cur.remote === remote) return false
  projects = projects.map((x) => (x === cur ? { ...x, remote } : x))
  save('projects.json', projects)
  return true
}

/**
 * Files opened from Finder or Explorer (Open With, double-click, dropped on the dock icon): no project, just these files.
 * macOS can send them before the app is ready, so they wait until the renderer takes them.
 */
let pendingFiles: string[] = []
let looseFiles: string[] = [] // ponytail: grows with every file ever opened this way; prune on tab close if it matters
function openFile(path: string) {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return
  pendingFiles.push(path)
  if (app.isReady()) chats.send('files:open', null)
}
app.on('open-file', (e, path) => {
  e.preventDefault()
  openFile(path)
})

let mainWin: BrowserWindow | null = null
/** The app's own page: the dev server's origin, or exactly the built index.html (any query/hash). */
const APP_PAGE = pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href
const isAppUrl = (u: string) =>
  process.env.ELECTRON_RENDERER_URL ? u.startsWith(new URL(process.env.ELECTRON_RENDERER_URL).origin + '/') : u.split(/[?#]/)[0] === APP_PAGE

function createWindow() {
  const win = (mainWin = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 900,
    minHeight: 560,
    ...(isWin
      ? { titleBarStyle: 'hidden' as const, titleBarOverlay: overlay() } // Windows' own buttons over the top bar's right end
      : { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 19 } }), // centered on the tab row (top bar's bottom 34px)
    backgroundColor: '#151626',
    // Shells and agents stream while the window is in the background; throttled frames left panes half-painted.
    webPreferences: { preload: join(import.meta.dirname, '../preload/index.cjs'), sandbox: true, contextIsolation: true, backgroundThrottling: false },
  }))
  chats.attach(win.webContents)
  // The renderer's own warnings, errors and crashes land in the debug log too.
  win.webContents.on('console-message', (e) => {
    if (e.level === 'warning' || e.level === 'error') log(`renderer:${e.level}`, `${e.message} (${e.sourceId}:${e.lineNumber})`)
  })
  win.webContents.on('render-process-gone', (_e, d) => log('crash', `renderer gone: ${d.reason} (exit ${d.exitCode})`))
  win.webContents.on('unresponsive', () => log('crash', 'renderer unresponsive'))
  // The red close button hides the window: the app keeps running (quick bar, calendar, schedules), back from the Dock or
  // the menu bar icon; ⌘Q quits. Windows quits, asking first like ⌘Q.
  win.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    if (isWin) return app.quit()
    // hidden while full screen, its Space would stay behind, black
    if (win.isFullScreen()) {
      win.once('leave-full-screen', () => win.hide())
      win.setFullScreen(false)
    } else win.hide()
  })
  // Links the agents print open in the real browser, never inside the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // The window only ever shows the app; a link that would navigate it goes nowhere. location.reload() (a language change) comes here too: it goes on.
  win.webContents.on('will-navigate', (e, url) => url !== win.webContents.getURL() && e.preventDefault())
  // Reload with unsaved files (the renderer's beforeunload stopped it): let the user choose. Quitting already asked.
  win.webContents.on('will-prevent-unload', (e) => {
    if (quitting) return e.preventDefault()
    const o = { type: 'warning' as const, buttons: [t('Discard and reload'), t('Cancel')], defaultId: 1, cancelId: 1, message: t('Reload with unsaved files?'), detail: t('Your edits are not saved.') }
    if (dialog.showMessageBoxSync(win, o) === 0) e.preventDefault()
  })
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  return win
}

/** Every renderer call is `tg:<name>`, typed by `Calls` and checked against `ARGS` before the handler runs. */
type Result<K extends CallName> = ReturnType<Calls[K]> | Promise<ReturnType<Calls[K]>>
const handle = <K extends CallName>(name: K, fn: (e: Electron.IpcMainInvokeEvent, ...args: Parameters<Calls[K]>) => Result<K>) =>
  ipcMain.handle(`tg:${name}`, async (e, ...args) => {
    if (!QUIET.has(name)) log('call', `${name}(${PRIVATE.has(name) ? '…' : args.map(brief).join(', ')})`)
    try {
      // Only the app's own top frame (or the quick bar's) may call in: the bridge can run shells and write files.
      const f = e.senderFrame
      if ((e.sender !== mainWin?.webContents && e.sender !== quick.contents()) || !f || f.parent || !isAppUrl(f.url)) throw new Error(`tg:${name}: refused from ${f?.url ?? 'unknown frame'}`)
      const bad = badArgs(ARGS[name], args)
      if (bad) throw new Error(`tg:${name}: ${bad}`)
      return await fn(e, ...(args as Parameters<Calls[K]>))
    } catch (err) {
      log('error', `${name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`)
      throw err
    }
  })
// Per-keystroke, per-frame and polling calls: logged only when they fail.
const QUIET = new Set<CallName>(['quick:size', 'chats:quick', 'perms:get', 'prs:list', 'prs:state', 'prs:file', 'workflows:list', 'teams:list', 'workflows:next', 'meetings:list', 'meetings:get', 'meetings:notes', 'meetings:current', 'meetings:mics', 'slack:status', 'cal:get', 'cal:nudged', 'pty:write', 'pty:resize', 'pty:buffer', 'pty:alive', 'pty:tail', 'ports:list', 'ports:watch', 'ws:get', 'ws:set', 'git:status', 'git:head', 'git:show', 'git:changes', 'git:log', 'git:commitFiles', 'fs:list', 'lsp:send', 'limits:get', 'limits:refresh', 'chats:get', 'code:dirty', 'mcp:reply', 'fsp:stat', 'fsp:readdir', 'fsp:read', 'fsp:write', 'fsp:mkdir', 'fsp:delete', 'fsp:rename'])
// What the user typed stays out of the log.
const PRIVATE = new Set<CallName>(['quick:send', 'prs:mark', 'prs:review', 'prs:comment', 'slack:connect', 'chats:send', 'chats:steer', 'chats:answer', 'chats:plan', 'skills:write', 'fs:search', 'fs:replace', 'git:commit', 'workflows:build', 'teams:build'])

// Imports run one at a time, so two at once can't bring in the same session twice.
let queue: Promise<unknown> = Promise.resolve()
const serial = <T,>(f: () => Promise<T>): Promise<T> => {
  const r = queue.then(f)
  queue = r.catch(() => {})
  return r
}

async function importFound(f: history.FoundProject) {
  const known = chats.knownSessions()
  const project = openPath(f.path)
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
  // projects
  // A project keeps its id for good: closing only marks it closed, so its saved layout and chats come back on reopen.
  handle('projects:list', () => projects.filter((p) => !p.closed))
  handle('projects:open', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)!
    const r = await dialog.showOpenDialog(win, { defaultPath: startDir(), properties: ['openDirectory', 'createDirectory'], message: t('Open a project folder') })
    if (r.canceled || !r.filePaths[0]) return null
    save('last-open-dir.json', dirname(r.filePaths[0]))
    return openPath(r.filePaths[0])
  })
  handle('projects:startDir', () => slash(startDir() ?? homedir()))
  handle('projects:pickDir', async (e, from) => {
    const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender)!, { defaultPath: from, properties: ['openDirectory', 'createDirectory'], message: t('Where should the project live?') })
    return r.canceled || !r.filePaths[0] ? null : slash(r.filePaths[0])
  })
  handle('projects:create', (_e, parent, name) => {
    name = name.trim()
    if (!name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name)) throw new Error(t('A folder name can’t have / \\ : * ? " < > |'))
    const path = join(parent, name)
    try {
      mkdirSync(path)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(t('{name} already exists', { name: slash(path) }))
      throw err
    }
    save('last-open-dir.json', parent)
    return openPath(path)
  })
  handle('projects:close', (_e, id) => {
    chats.stopProject(id)
    pty.killOwnedBy(id)
    unwatchProject(id)
    lsp.stopProject(id)
    projects = projects.map((p) => (p.id === id ? { ...p, closed: true } : p))
    save('projects.json', projects)
  })
  handle('projects:rename', (_e, id, name) => {
    projects = projects.map((p) => (p.id === id ? { ...p, name: name.trim() || basename(p.path) } : p))
    save('projects.json', projects)
    return projects.filter((p) => !p.closed)
  })
  handle('projects:order', (_e, ids) => {
    const at = (p: Project) => { const i = ids.indexOf(p.id); return i < 0 ? Infinity : i }
    projects = [...projects].sort((a, b) => at(a) - at(b)) // stable: closed ones keep their relative order at the end
    save('projects.json', projects)
  })
  handle('session:end', (_e, ptyIds, chatIds) => {
    ptyIds.forEach(pty.killShell)
    chats.endChats(chatIds)
  })

  // per-project workspace (sessions, pane tree) is owned by the renderer; main just stores it
  handle('ws:get', (_e, projectId: string) => load(`ws/${projectId.replace(/\W/g, '')}.json`, null))
  handle('ws:set', (_e, projectId, data) => save(`ws/${projectId.replace(/\W/g, '')}.json`, data))

  // shells
  handle('pty:create', (e, projectId: string, cmd?: string) => pty.createShell(e.sender, projectId, projectPath(projectId), cmd))
  handle('pty:write', (_e, id: string, data: string) => pty.writeShell(id, data))
  handle('pty:resize', (_e, id: string, cols: number, rows: number) => pty.resizeShell(id, cols, rows))
  handle('pty:kill', (_e, id: string) => pty.killShell(id))
  handle('pty:buffer', (_e, id: string) => pty.bufferOf(id))
  handle('pty:alive', (_e, id: string) => pty.alive(id))
  handle('pty:tail', (_e, id: string, lines?: number) => pty.tailOf(id, lines))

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
  handle('ports:openFolder', (_e, port) => {
    const f = ports.folderOf(port)
    if (!f) throw new Error(t('That server isn’t running anymore.'))
    return openPath(f)
  })

  // git + files, scoped to a project
  handle('git:status', (_e, projectId: string) => gitStatus(projectPath(projectId)))
  handle('git:branches', (_e, projectId) => gitBranches(projectPath(projectId)))
  handle('git:fetch', (_e, projectId) => gitFetch(projectPath(projectId)))
  handle('git:switch', (_e, projectId, name, create) => gitSwitch(projectPath(projectId), name, create))
  handle('git:push', (_e, projectId) => gitPush(projectPath(projectId)))
  handle('git:pull', (_e, projectId) => gitPull(projectPath(projectId)))
  handle('git:remote', (_e, projectId) => gitWebUrl(projectPath(projectId)))
  handle('fs:list', (_e, projectId: string, dir?: string) => listDir(projectPath(projectId), dir ?? projectPath(projectId)))
  handle('fs:create', (_e, projectId: string, path: string, dir: boolean) => createPath(projectPath(projectId), path, dir))
  handle('fs:rename', (_e, projectId: string, from: string, to: string) => renamePath(projectPath(projectId), from, to))
  handle('fs:trash', (_e, projectId: string, path: string) => trashPath(projectPath(projectId), path))
  handle('fs:all', (_e, projectId: string) => allFiles(projectPath(projectId)))
  handle('fs:search', (_e, projectId: string, q: string, o) => search(projectPath(projectId), q, o ?? {}))
  handle('fs:reveal', (_e, projectId, path) => {
    if (path.startsWith(projectPath(projectId))) shell.showItemInFolder(normalize(path))
  })
  handle('fs:browse', async (_e, projectId, path) => {
    if (!/\.html?$/i.test(path)) return
    const root = projectPath(projectId)
    let file = await insideAny([root, ...checkouts()], path) // a PR test chat's links point into its checkout
    // agents often name a file they saved for the user by its name alone: it's in .those-guys/out
    if (!existsSync(file)) file = await inside(root, join(root, '.those-guys', 'out', relative(root, file)))
    if (!existsSync(file)) throw new Error(t('{name} doesn\'t exist yet', { name: basename(file) }))
    const err = await shell.openPath(file)
    if (err) throw new Error(err)
  })
  handle('fs:watch', (e, projectId: string) => watchProject(e.sender, projectId, projectPath(projectId)))
  handle('git:head', (_e, projectId: string, path: string) => headText(projectPath(projectId), path))
  handle('git:show', (_e, projectId, path, ref) => {
    if (!isSha(ref.replace(/\^$/, ''))) throw new Error('Not a commit')
    return headText(projectPath(projectId), path, ref)
  })
  handle('git:changes', (_e, projectId) => gitChanges(projectPath(projectId)))
  handle('git:init', (_e, projectId) => gitInit(projectPath(projectId)))
  handle('git:stage', (_e, projectId, paths) => gitStage(projectPath(projectId), paths))
  handle('git:unstage', (_e, projectId, paths) => gitUnstage(projectPath(projectId), paths))
  handle('git:discard', async (_e, projectId, tracked, untracked) => {
    const root = projectPath(projectId)
    for (const p of untracked) await trashPath(root, join(root, p))
    return tracked.length ? gitDiscard(root, tracked) : null
  })
  handle('git:commit', (_e, projectId, message, all) => gitCommit(projectPath(projectId), message, all))
  handle('git:log', (_e, projectId, skip) => gitLog(projectPath(projectId), skip))
  handle('git:commitFiles', (_e, projectId, sha) => gitCommitFiles(projectPath(projectId), sha))
  handle('fs:replace', (_e, projectId, files, q, replacement, o) => replaceIn(projectPath(projectId), files, q, replacement, o))

  // the editor's file:// provider (VS Code services read and save through this)
  // ...and PR checkouts with a test chat in them (Review), so its links open there
  const roots = () => [...projects.filter((p) => !p.closed).map((p) => p.path), ...looseFiles, ...checkouts(), ...prs.prDirs.values(), join(workflows.home(), 'quick')]
  handle('files:take', () => {
    const taken = pendingFiles
    pendingFiles = []
    looseFiles = [...new Set([...looseFiles, ...taken])]
    save('loose-files.json', looseFiles)
    return taken
  })
  handle('fsp:stat', (_e, p: string) => viaProvider(() => pStat(roots(), p)))
  handle('fsp:readdir', (_e, p: string) => viaProvider(() => pReaddir(roots(), p)))
  handle('fsp:read', (_e, p: string) => viaProvider(() => pRead(roots(), p)))
  handle('fsp:write', (_e, p: string, data: Uint8Array) => viaProvider(() => pWrite(roots(), p, data)))
  handle('fsp:mkdir', (_e, p: string) => viaProvider(() => pMkdir(roots(), p)))
  handle('fsp:delete', (_e, p: string) => viaProvider(() => pDelete(roots(), p)))
  handle('fsp:rename', (_e, from: string, to: string) => viaProvider(() => pRename(roots(), from, to)))

  // language servers
  handle('lsp:server', (_e, language: string) => lsp.serverFor(language)?.id ?? null)
  handle('lsp:start', (e, projectId: string, serverId: string) => lsp.startServer(e.sender, projectId, projectPath(projectId), serverId))
  handle('lsp:send', (_e, key, msg) => lsp.sendToServer(key, msg as Parameters<typeof lsp.sendToServer>[1]))
  handle('lsp:stop', (_e, key: string) => lsp.stopServer(key))

  // accounts
  handle('accounts:list', () => accounts.accountsWithModels())
  handle('accounts:add', (_e, provider, label, projectId) => accounts.addAccount(provider, label, projectId && projectPath(projectId)))
  handle('accounts:rename', (_e, id, label) => accounts.renameAccount(id, label))
  handle('accounts:remove', (_e, id) => accounts.removeAccount(id))
  handle('accounts:refresh', () => {
    if (accounts.refreshSoon()) {
      versions.recheck() // updated outside the app meanwhile
      void pushOutdated()
    }
  })
  handle('agents:outdated', () => agentsOutdated())
  // here: the CLI this project's chats run; else the one the user's agents run (the picker's models are its)
  handle('agents:update', (_e, provider, projectId, here) => {
    const home = here ? projectPath(projectId) : wsl.agentHome()
    versions.watchUpdate(provider, home, () => {
      void accounts.refreshModels(accounts.listAccounts().filter((a) => a.provider === provider).map((a) => a.id))
      void pushOutdated()
    })
    return versions.updateCmd(provider, projectPath(projectId), home)
  })
  handle('skills:list', (_e, accountId) => skills.listSkills(accountId))
  handle('skills:read', (_e, accountId, name) => skills.readSkill(accountId, name))
  handle('skills:write', (_e, accountId, name, text) => skills.writeSkill(accountId, name, text))
  handle('skills:trash', (_e, accountId, name) => skills.trashSkill(accountId, name))

  // chats
  handle('chats:create', (_e, projectId, model, mode) => {
    const meta = chats.createChat(projectId, ModelChoiceSchema.parse(model), mode)
    if (projectId === QUICK) chats.send('quick:changed', null)
    return meta
  })
  handle('chats:quick', () => chats.allChats().filter((m) => m.projectId === QUICK))
  handle('chats:get', (_e, id) => chats.getChat(id))
  handle('chats:send', (_e, id, text, images) => chats.sendSafe(id, text, images))
  handle('chats:image', (_e, projectId, data, ext) => chats.saveImage(projectId, data, ext))
  handle('chats:file', (_e, projectId, name, data) => chats.saveFile(projectId, name, data))
  handle('chats:pastes', (_e, projectId) => chats.pastes(projectId))
  handle('chats:openImage', (_e, name) => {
    const p = chats.pastePath(name)
    if (p) void shell.openPath(p)
  })
  handle('chats:out', (_e, projectId) => chats.outFiles(projectId))
  handle('chats:openOut', (_e, projectId, name) => {
    const p = chats.outPath(projectId, name)
    if (p) void shell.openPath(p)
  })
  handle('chats:openOutDir', (_e, projectId) => void shell.openPath(chats.outDirMade(projectId)))
  handle('chats:artifact', async (_e, projectId, name, op) => {
    const p = chats.artifactPath(projectId, name)
    if (!p) return
    if (op === 'reveal') return shell.showItemInFolder(p)
    if (op === 'trash') return shell.trashItem(chats.droppedPath(name) ? dirname(p) : p) // a dropped file goes with its folder
    if (/\.(png|jpe?g|gif|webp)$/i.test(p)) return clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(nativeImage.createFromPath(p).toPNG())], { type: 'image/png' }) })])
    return clipboard.writeText(/\.(txt|md|json|csv|ya?ml|html?|css|[jt]sx?|py|sh|sql|log|svg|xml)$/i.test(p) ? await readFile(p, 'utf8') : p)
  })
  handle('chats:model', (_e, id, model) => chats.setModel(id, ModelChoiceSchema.parse(model)))
  handle('chats:mode', (_e, id, mode) => chats.setMode(id, mode))
  handle('chats:work', (_e, id, mode) => chats.setWork(id, mode))
  handle('chats:title', (_e, id, title) => chats.setTitle(id, title, true))
  handle('chats:interrupt', (_e, id) => chats.interrupt(id))
  handle('chats:steer', (_e, id, text, images) => chats.steer(id, text, images))
  handle('chats:compact', (_e, id) => chats.compactSafe(id))
  handle('chats:commands', (_e, id) => chats.commands(id))
  handle('chats:permission', (_e, reqId, decision) => chats.answerPermission(reqId, decision))
  handle('chats:answer', (_e, reqId, answers) => chats.answerAsk(reqId, answers ?? null))
  handle('chats:plan', (_e, reqId, reply) => chats.answerAsk(reqId, PlanReplySchema.parse(reply)))
  handle('chats:team', (_e, projectId, teamId, from) => teams.startTeam(projectId, teamId, from))
  handle('chats:pause', (_e, id, on) => chats.pauseTeam(id, on))
  handle('chats:leaveTeam', (_e, id) => chats.leaveTeam(id))
  handle('limits:get', () => chats.getLimits())
  handle('limits:refresh', () => chats.refreshLimits())

  // your VS Code look (fonts, theme, icons)
  handle('look:detect', () => look.detect())
  handle('look:import', (_e, product: string) => look.importLook(product))
  handle('look:get', () => look.getLook())
  handle('look:remove', () => look.removeLook())
  handle('prefs:get', () => look.getPrefs())
  handle('prefs:set', (_e, patch) => {
    const p = PrefsPatchSchema.parse(patch)
    look.setPrefs(p)
    prefsChanged(p)
  })
  handle('notify:test', (_e, title) => {
    if (Notification.isSupported()) new Notification({ title, body: t('This is how those guys tells you an agent needs you.') }).show()
    chats.chime('Ding')
  })
  handle('sound:play', (_e, sound) => void chats.chime(sound))
  handle('app:mcpSetup', () => mcp.setupCommand())
  handle('app:revealLog', () => shell.showItemInFolder(logFile()))
  handle('app:whatsNew', whatsNew)
  // Straight to this app's row in Notifications (bundle id set by scripts/brand-electron.mjs).
  handle('notify:settings', () => void shell.openExternal(isWin ? 'ms-settings:notifications' : 'x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.thoseguys.app'))

  // past sessions from the CLIs' own history
  let found: history.FoundProject[] = []
  handle('history:scan', async () => (found = await history.scan(chats.knownSessions(), new Set(projects.filter((p) => !p.closed).map((p) => p.path)), app.getPath('userData'), undefined, wsl.wslAccounts())))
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
    const [f] = await history.scan(chats.knownSessions(), new Set(), app.getPath('userData'), p.path, wslOf(p.path) ? wsl.wslAccounts() : [])
    return [...(f ? (await importFound(f)).chats : []), ...sync.takeArrived(projectId)] // and those synced from other computers
  }))
  handle('sync:get', () => sync.syncStatus())
  handle('sync:set', (_e, url) => sync.setSync(url))
  handle('sync:create', () => sync.createRepo())
  handle('sync:now', () => sync.syncNow())
  handle('gh:status', () => sync.ghStatus())
  handle('install:missing', () => sync.missingHere().filter((m) => !look.getPrefs().installAsked?.includes(m.provider)))
  handle('install:start', (_e, provider, projectId) => {
    accounts.watchLogin(provider)
    return accounts.installCmd(provider, projectPath(projectId))
  })
  handle('wsl:detect', async () => (look.getPrefs().wslAsked ? null : wsl.detectWsl()))
  handle('wsl:use', async () => {
    const w = await wsl.detectWsl()
    if (!w) return
    look.setPrefs({ wsl: { distro: w.distro, home: w.home }, wslAsked: true })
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
  handle('workflows:reveal', (_e, id) => void workflows.revealWorkflow(id))
  handle('workflows:next', (_e, schedule) => {
    try {
      return { at: workflows.nextRun(schedule)?.getTime() ?? null }
    } catch (err) {
      return { at: null, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // teams: ~/those-guys/teams, global, an orchestrator and its workers (crew.ts gives it the tools)
  handle('teams:list', () => teams.listTeams())
  handle('teams:save', (_e, team) => teams.saveTeam(TeamSchema.parse(team)))
  handle('teams:delete', (_e, id) => teams.deleteTeam(id))
  handle('teams:build', (_e, text, model, draft) => teams.buildTeam(text, ModelChoiceSchema.parse(model), draft && TeamDraftSchema.parse(draft)))

  // ship: the session toolbar's button, its flow per project folder
  handle('ship:start', (_e, chatId) => ship.ship(chatId))
  handle('ship:get', (_e, projectId) => ship.getFlow(projectPath(projectId)))
  handle('ship:save', (_e, projectId, flow) => ship.saveFlow(projectPath(projectId), flow && ShipFlowSchema.parse(flow)))

  // meetings: ~/those-guys/meetings, recorded by the meetingd helper, discussed in ordinary chats
  handle('meetings:list', () => meetings.listMeetings())
  handle('meetings:get', (_e, id) => meetings.getMeeting(id))
  handle('meetings:current', () => meetings.current())
  handle('meetings:start', (_e, title, lang, mic, label, key) => {
    const event = key ? gcal.eventFor(key) : undefined
    const m = meetings.startMeeting(title, lang, mic, label ?? event?.label, event)
    gcal.dismiss()
    return m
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
  handle('meetings:slack', (_e, id, channel, name) => meetings.toSlack(id, channel, name))
  handle('slack:status', () => slack.slackStatus())
  handle('slack:connect', (_e, token) => slack.connectSlack(token))
  handle('slack:disconnect', () => slack.disconnectSlack())
  handle('slack:channels', () => slack.slackChannels())
  handle('slack:people', () => slack.slackPeople())
  handle('slack:manifest', () => JSON.stringify(slack.MANIFEST, null, 2))
  handle('meetings:mics', () => meetings.listMics())
  handle('meetings:stop', () => meetings.stopMeeting())
  handle('meetings:lang', (_e, lang) => meetings.setMeetingLang(lang))
  handle('meetings:chat', (_e, id, model, kind) => meetings.meetingChat(id, ModelChoiceSchema.parse(model), kind))
  handle('meetings:summarize', (_e, id, model) => meetings.summarize(id, ModelChoiceSchema.parse(model)))
  handle('meetings:delete', (_e, id) => meetings.deleteMeeting(id))
  handle('meetings:reveal', (_e, id) => meetings.revealMeeting(id))
  handle('meetings:openSnapshot', (_e, id, file) => {
    const p = meetings.snapshotPath(id, file)
    if (p) void shell.openPath(p)
  })
  handle('meetings:search', (_e, q) => meetings.searchMeetings(q))
  handle('meetings:ask', (_e, ids, scope, model, all) => meetings.askChat(ids, scope, ModelChoiceSchema.parse(model), all))
  handle('meetings:asks', () => meetings.asks())
  handle('meetings:brief', (_e, key) => {
    const ev = gcal.eventFor(key)
    return ev ? meetings.brief(ev) : null
  })

  // review: GitHub PRs asked of you, through gh (prs.ts); each read with an agent's guide and tested in its checkout
  handle('prs:list', (_e, scope, q) => prs.listPrs(scope, q))
  handle('prs:get', (_e, repo, n) => prs.snapshot(repo, n))
  handle('prs:checkout', (_e, repo, n) => prs.checkout(repo, n))
  handle('prs:cleanup', (_e, repo, n) => prs.cleanup(repo, n))
  handle('prs:state', (_e, repo, n) => prs.getState(repo, n))
  handle('prs:mark', (_e, repo, n, patch) => prs.mark(repo, n, ReviewMarkSchema.parse(patch)))
  handle('prs:guide', (_e, repo, n, model) => prs.buildGuide(repo, n, ModelChoiceSchema.parse(model)))
  handle('prs:testChat', (_e, repo, n, model, mode) => prs.testChat(repo, n, ModelChoiceSchema.parse(model), mode === 'together' ? 'together' : 'alone'))
  handle('prs:followUp', (_e, repo, n) => prs.followUp(repo, n))
  handle('prs:ask', (_e, repo, n, model) => prs.askChat(repo, n, ModelChoiceSchema.parse(model)))
  handle('prs:review', (_e, repo, n, event, body, sha) => prs.submitReview(repo, n, event, body, sha))
  handle('prs:comment', (_e, repo, n, sha, c) => prs.postComment(repo, n, sha, LineCommentSchema.parse(c)))
  handle('prs:file', (_e, repo, n, sha, path) => prs.fileAt(repo, n, sha, path))
  handle('prs:reveal', (_e, repo, n) => prs.reveal(repo, n))

  // the quick bar (quick.ts): its size, closing it, and what it hands to the app's window
  handle('quick:size', (_e, h) => quick.fit(h))
  handle('quick:hide', () => quick.hide())
  handle('quick:send', (_e, p) => void (chats.showApp() && chats.sendTo('app', 'quick:send', QuickSendSchema.parse(p))))
  // what agents (they run as this app) and the meeting recorder may use: Screen Recording, the mic
  handle('perms:get', () => (process.platform === 'darwin' ? { screen: systemPreferences.getMediaAccessStatus('screen'), mic: systemPreferences.getMediaAccessStatus('microphone') } : { screen: 'granted', mic: 'granted' }))
  handle('perms:ask', async (_e, which) => {
    if (which === 'mic' && systemPreferences.getMediaAccessStatus('microphone') === 'not-determined') return void (await systemPreferences.askForMediaAccess('microphone'))
    // asking once puts the app in Screen Recording's list, where the user turns it on
    if (which === 'screen') await desktopCapturer.getSources({ types: ['screen'] }).catch(() => {})
    if (systemPreferences.getMediaAccessStatus(which === 'mic' ? 'microphone' : 'screen') !== 'granted')
      void shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?Privacy_${which === 'mic' ? 'Microphone' : 'ScreenCapture'}`)
  })
  handle('quick:app', (_e, kind, id) => {
    if (!chats.showApp()) return
    if (kind === 'meeting') chats.sendTo('app', 'meetings:open', { id })
    else chats.sendTo('app', 'chat:reveal', { chatId: id, projectId: chats.getChat(id).meta?.projectId })
  })

  // the renderer's answer to an MCP tool that needed the pane layout
  handle('mcp:reply', (_e, reqId, r) => mcp.reply(reqId, r))
  handle('code:dirty', (_e, paths) => void (dirtyPaths = paths))
}

const mcpDeps = { projects: () => projects, openPath, window: () => chats.appWindow()?.webContents }
function setAgentControl(on: boolean) {
  look.setPrefs({ mcp: on })
  if (on) mcp.startMcp(mcpDeps)
  else mcp.stopMcp()
}

// Same assertion as herdr's `caffeinate -d`: no idle sleep, no App Nap. Released when the process exits.
let awakeId: number | null = null
function setAwake(on: boolean) {
  if (on && awakeId === null) awakeId = powerSaveBlocker.start('prevent-display-sleep')
  if (!on && awakeId !== null) {
    powerSaveBlocker.stop(awakeId)
    awakeId = null
  }
}

// tg-asset://look/<file> serves the imported theme and icon files, tg-asset://img/<name> pasted images, tg-asset://out/<pid>/<name> agent output (read-only, those folders only).
protocol.registerSchemesAsPrivileged([{ scheme: 'tg-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])

// Dev and tests can point the app at a throwaway data folder.
if (process.env.TG_USER_DATA) app.setPath('userData', process.env.TG_USER_DATA)

/**
 * Our own menu: the default one binds ⌘W to close the window, which the app uses for tabs and panes.
 * No undo/redo items either, so ⌘Z reaches the editor and inputs instead of the native menu.
 * On macOS, the menu bar icon too: the way back to a closed window.
 */
let tray: Tray | null = null
function setMenu() {
  if (!isWin) {
    tray ??= new Tray(app.isPackaged ? join(process.resourcesPath, 'tray/trayTemplate.png') : join(import.meta.dirname, '../../resources/tray/trayTemplate.png'))
    tray.setToolTip('Those guys')
    tray.setContextMenu(Menu.buildFromTemplate([{ label: t('Open those guys'), click: showWindow }, { type: 'separator' }, { label: t('Quit those guys'), click: () => app.quit() }]))
  }
  // Windows shows no menu bar (the top bar is the title bar), only its shortcuts work, and Ctrl+C/Ctrl+R there
  // belong to terminals and the composer: no Edit menu or reload; the Agents and Help items are in Profile too.
  const mac: MenuItemConstructorOptions[] = [{ role: 'appMenu' }, { label: t('Edit'), submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }]
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isWin ? [] : mac),
      { label: t('View'), submenu: [...(isWin ? [] : [{ role: 'reload' } as const]), { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
      {
        label: t('Agents'),
        submenu: [
          { label: t('Let Agents Control This App'), type: 'checkbox', checked: !!look.getPrefs().mcp, click: (i) => setAgentControl(i.checked) },
          { label: t('Copy Claude Code Setup Command'), click: () => clipboard.writeText(mcp.setupCommand()) },
        ],
      },
      ...(isWin ? [] : [{ label: t('Window'), submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'close', accelerator: 'Cmd+Shift+W' }] } satisfies MenuItemConstructorOptions]),
      { role: 'help', submenu: [{ label: t('Reveal Debug Log'), click: () => shell.showItemInFolder(logFile()) }] },
    ])
  )
}

/** Windows' caption buttons sit on the top bar, see-through, their glyphs in the theme's ink (42px: the top bar's height). */
function overlay() {
  const t = look.getPrefs().theme ?? 'system'
  const dark = t === 'system' ? nativeTheme.shouldUseDarkColors : t === 'dark'
  return { color: '#00000000', symbolColor: dark ? '#e9e7f3' : '#2b2a38', height: 42 }
}
const tintOverlay = () => isWin && mainWin && !mainWin.isDestroyed() && mainWin.setTitleBarOverlay(overlay())

// Launched from Finder/Dock, the app gets launchd's bare PATH, so codex, git, rg and language servers aren't found:
// take the PATH the user's login shell would have.
if (app.isPackaged && !isWin) freshPath()

// Windows: notifications are attributed to this id (the installer's shortcut carries the same one).
if (isWin) app.setAppUserModelId('com.thoseguys.app')
// Windows opens files (Open With, double-click) by starting the app with them: one app, files handed to it.
if (isWin && !app.requestSingleInstanceLock()) app.exit()
app.on('second-instance', (_e, argv) => {
  argv.slice(1).forEach(openFile)
  chats.showApp()
})
if (isWin && app.isPackaged) process.argv.slice(1).forEach(openFile)

/** What a saved pref change does here; the renderer's side is its own (a language change reloads it). */
function prefsChanged(p: Partial<look.Prefs>) {
  if (p.awake !== undefined) setAwake(p.awake)
  if (p.mcp !== undefined) setAgentControl(p.mcp)
  if (p.theme !== undefined) tintOverlay()
  if (p.lang !== undefined) applyLang()
}

/** The UI language from the pref (or the OS's), for main's own texts and the menu. */
function applyLang() {
  setLang(langFor(look.getPrefs().lang, app.getPreferredSystemLanguages()[0] ?? app.getLocale()))
  setMenu()
}
// The preload asks before the renderer's modules load (sync: they translate as they're evaluated).
ipcMain.on('tg-lang', (e) => void (e.returnValue = getLang()))

app.whenReady().then(() => {
  startLog()
  applyLang()
  // ponytail: unpackaged runs only; a packaged build takes resources/icon.icns from its packager config
  if (!app.isPackaged) app.dock?.setIcon(join(import.meta.dirname, '../../resources/icon.png'))
  protocol.handle('tg-asset', (req) => {
    const u = new URL(req.url)
    const rel = decodeURIComponent(u.pathname.slice(1))
    const [pid, ...name] = rel.split('/')
    const file = u.host === 'look' ? look.lookAssetPath(rel) : u.host === 'img' ? chats.pastePath(rel) : u.host === 'out' ? chats.outPath(pid, name.join('/')) : u.host === 'meet' ? meetings.snapshotPath(pid, name.join('/')) : null
    const notFound = () => new Response('not found', { status: 404 })
    // a missing file (a deleted paste, a moved worktree) is a 404, not a rejected fetch Electron prints on every request
    return file ? net.fetch(pathToFileURL(file).toString()).catch(notFound) : notFound()
  })
  projects = load<Project[]>('projects.json', []).map((p) => ({ ...p, path: slash(p.path) }))
  looseFiles = load<string[]>('loose-files.json', [])
  chats.setProjectResolver(projectPath)
  chats.setCrew(crew)
  workflows.setProjectLookup((path) => projects.find((p) => samePath(p.path, path) && !p.closed)?.id)
  workflows.setRemotes({
    toKey: (path) => projects.find((p) => samePath(p.path, path))?.remote,
    toPath: (key) => (projects.find((p) => p.remote === key && !p.closed) ?? projects.find((p) => p.remote === key))?.path,
  })
  sync.setProjects(() => projects)
  prs.setProjects(() => projects)
  sync.onSettings((p) => (prefsChanged(p), chats.send('prefs:changed', p))) // another computer's
  chats.onTurnEnd(sync.syncLater)
  registerIpc()
  if (look.getPrefs().mcp) mcp.startMcp(mcpDeps)
  ports.startPorts(mcpDeps)
  if (look.getPrefs().awake) setAwake(true)
  createWindow().on('focus', () => (sync.syncSoon(), gcal.refreshSoon()))
  // remotes first: a repo's synced chats are matched by them
  void Promise.all(projects.map(readRemote)).then(workflows.upgradeRecipes).finally(() => sync.syncNow())
  void checkForUpdate()
  setInterval(() => void checkForUpdate(), 3600_000).unref()
  workflows.watchRecipes()
  teams.watchTeams()
  workflows.startScheduler()
  meetings.watchMic()
  gcal.start()
  watchSnapKeys()
  // Fresh model lists from the CLIs, then say which workflows lost their model; again daily, with whether the CLIs are behind.
  accounts.onAccountsChanged(() => chats.send('accounts:changed', null))
  const models = () => accounts.refreshModels().then(workflows.checkModels).catch((err) => log('models', String(err)))
  void models()
  void pushOutdated()
  setInterval(() => {
    versions.recheck()
    void models()
    void pushOutdated()
  }, 24 * 3600_000).unref()
  app.on('activate', showWindow)
  nativeTheme.on('updated', tintOverlay)
})

const showWindow = () => void (chats.showApp() || createWindow())

// The window only goes away while quitting (closing it hides it, or quits on Windows).
app.on('window-all-closed', () => app.quit())

let dirtyPaths: string[] = [] // editor files with unsaved edits, kept current by the renderer

/** Before quitting with servers, working agents or unsaved files, say what happens and let the user back out. */
function askToQuit(): 'quit' | 'save' | 'cancel' {
  const servers = pty.busyShells()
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
  const win = chats.appWindow()
  const o = { type: 'warning' as const, buttons, defaultId: 0, cancelId: buttons.length - 1, message: t('Quit those guys?'), detail }
  const i = win?.isVisible() ? dialog.showMessageBoxSync(win, o) : dialog.showMessageBoxSync(o)
  return i === buttons.length - 1 ? 'cancel' : unsaved && i === 0 ? 'save' : 'quit'
}

let quitting = false
let asking = false // a second ⌘Q while saving must not open another dialog
app.on('before-quit', async (e) => {
  if (quitting) return
  e.preventDefault()
  if (asking) return
  asking = true
  try {
    const choice = askToQuit()
    if (choice === 'cancel') return
    const wc = mainWin && !mainWin.isDestroyed() ? mainWin.webContents : undefined
    if (choice === 'save' && !(await mcp.askRenderer(wc, 'app_save_all', {}).catch(() => false))) {
      dialog.showMessageBoxSync({ type: 'error', message: t('Some files could not be saved'), detail: t('Nothing was closed. Save or discard them, then quit again.') })
      return
    }
    await mcp.askRenderer(wc, 'app_flush', {}).catch(() => {}) // pending layout saves; best effort
    await Promise.race([sync.syncNow(), new Promise((r) => setTimeout(r, 5000))]) // the last turns, to the other computers; best effort
    quitting = true
    workflows.stopWorkflows()
    teams.stopTeams()
    crew.stopAll()
    meetings.stopAll()
    quick.destroy()
    chats.stopAll()
    lsp.stopAllServers()
    mcp.stopMcp()
    ports.stopPorts()
    pty.killAll().finally(() => app.quit())
  } finally {
    asking = false
  }
})
