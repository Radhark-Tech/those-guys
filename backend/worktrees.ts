// A chat's own checkout: a git worktree of its project on one branch, picked in the composer before the chat's first
// message, so several chats work on different branches at once without touching the project folder. Where worktrees go
// is a setting (Settings → App): ~/those-guys/worktrees/<repo>/<branch> by default, next to the project like
// `git worktree add ../repo-branch`, or a folder of the user's.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { QUICK, type ChatMeta, type Project } from '../shared/types'
import type { WorktreeBranches, WorktreeInfo, WorktreeStat } from '../shared/contracts'
import { allChats, forkChat, isBusy, logOf, markDone, noteIn, update } from './chats'
import { gitBase, gitBranch, gitStatus } from './git'
import { getPrefs } from './look'
import { execIn, isWin, pathFor, samePath, wslOf } from './platform'
import { shellState, writeShell } from './pty'
import { home } from './workflows'
import { unc } from './wsl'
import { t } from '../shared/i18n'
import { agentTree } from '../shared/agentTree'

// Set by index.ts: a project by id.
let projectOf: (id: string) => Project | undefined = () => undefined
export const setProjectLookup = (f: typeof projectOf) => (projectOf = f)

const git = (cwd: string, ...args: string[]) => execIn('git', args, { cwd, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).then((r) => r.stdout)
const gitErr = (e: any) => new Error(String(e?.stderr || e?.message || e).trim().split('\n').find((l) => /^(fatal|error):/.test(l))?.replace(/^(fatal|error):\s*/, '') ?? String(e?.message ?? e))

let queue: Promise<unknown> = Promise.resolve()
/** One worktree change at a time: two at once race over the repo's worktree list. */
const serial = <T,>(f: () => Promise<T>): Promise<T> => {
  const r = queue.then(f)
  queue = r.catch(() => {})
  return r
}

const homes = new Map<string, string>() // a WSL distro's Linux home
const linuxHome = async (p: Project, distro: string) => {
  if (!homes.has(distro)) homes.set(distro, (await execIn('sh', ['-c', 'printf %s "$HOME"'], { cwd: p.path })).stdout)
  return homes.get(distro)!
}
/** A branch as one folder name: feat/login → feat-login (Windows drops a trailing dot, so none). */
export const folderOf = (branch: string) => branch.replace(/[^\w.-]+/g, '-').replace(/^[.-]+|\.+$/g, '') || 'branch'

/**
 * Where the branch's worktree goes. A project inside WSL keeps it in that Linux (its git writes Linux paths into the
 * worktree, which nothing on the Windows side could follow): next to the project is in there already, and a custom
 * folder outside that distro gives way to its ~/those-guys/worktrees.
 * ponytail: two projects with the same folder name share <repo> under ~/those-guys/worktrees; git refuses the second's
 * same-named branch (the folder exists) and says so
 */
export async function dirFor(p: Project, branch: string): Promise<string> {
  const { worktreeAt, worktreeDir } = getPrefs()
  const repo = basename(p.path.replace(/[\\/]+$/, ''))
  const leaf = folderOf(branch)
  const w = wslOf(p.path)
  if (worktreeAt === 'beside') return join(dirname(p.path.replace(/[\\/]+$/, '')), `${repo}-${leaf}`)
  if (worktreeAt === 'custom' && worktreeDir?.trim() && (!w || wslOf(worktreeDir)?.distro === w.distro)) return join(worktreeDir.trim(), repo, leaf)
  if (w) return unc(w.distro, `${await linuxHome(p, w.distro)}/those-guys/worktrees/${repo}/${leaf}`)
  return join(home(), 'worktrees', repo, leaf)
}

/** The repo's worktrees, the project folder's first: each one's folder (as this side opens it) and branch, if on one. */
async function trees(p: Project): Promise<{ dir: string; branch?: string }[]> {
  const w = wslOf(p.path)
  return (await git(p.path, 'worktree', 'list', '--porcelain')).split(/\n\n+/).flatMap((block) => {
    const dir = /^worktree (.+)$/m.exec(block)?.[1]
    if (!dir) return []
    return [{ dir: w && dir.startsWith('/') ? unc(w.distro, dir) : dir, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] }]
  })
}

/**
 * `dir` is one of the project's worktrees: its .git file points into the project's .git/worktrees. Inside WSL git writes
 * that as a Linux path, read here through the distro's share.
 * ponytail: a project that is a worktree itself reads as having none; ask `git worktree list` then
 */
export const isTree = (p: Project, dir: string) => {
  try {
    const m = /^gitdir: (.+?)[\\/]worktrees[\\/][^\\/]+\s*$/.exec(readFileSync(join(dir, '.git'), 'utf8'))
    if (!m) return false
    const w = wslOf(p.path)
    return samePath(realpathSync(w && m[1].startsWith('/') ? unc(w.distro, m[1]) : m[1]), realpathSync(join(p.path, '.git')))
  } catch {
    return false
  }
}

/** What the composer's branch picker shows for the project. */
export async function branches(projectId: string): Promise<WorktreeBranches> {
  const p = projectOf(projectId)
  if (!p) throw new Error(t('That project is gone.'))
  const [st, base, refs, wts] = await Promise.all([
    gitStatus(p.path),
    gitBase(p.path),
    git(p.path, 'for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes'),
    trees(p).catch(() => []),
  ])
  if (!st) throw new Error(t('{name} is not a git repository.', { name: p.name }))
  const at = new Map(wts.slice(1).flatMap((x) => (x.branch ? [[x.branch, x.dir]] : [])))
  const names = [...new Set(refs.split('\n').filter((r) => r && !r.endsWith('/HEAD')).map((r) => r.replace(/^refs\/(heads|remotes\/[^/]+)\//, '')))]
  return { cur: st.branch, dirty: st.dirty, base: base?.replace(/^origin\//, '') ?? st.branch, list: names.map((name) => ({ name, ...(at.has(name) && { tree: at.get(name) }) })) }
}

const chatOf = (id: string) => {
  const m = allChats().find((c) => c.id === id)
  if (!m) throw new Error(t('That chat no longer exists.'))
  return m
}
const projectFor = (m: ChatMeta) => {
  const p = projectOf(m.projectId)
  if (!p) throw new Error(t('That project is gone.'))
  return p
}
/** Its folder is set once it starts: the agent's session lives there. */
const notStarted = (m: ChatMeta) => {
  if (Object.keys(m.sessions).length || logOf(m.id).some((e) => e.t === 'user')) throw new Error(t('This chat already started in its folder. Start a new session to work on another branch.'))
}

/**
 * The chat works on `branch` in a worktree of its own: the one the branch is checked out in already, else a new one
 * (`create`: a new branch from the base, without tracking it). Returns the folder.
 */
export const openTree = (id: string, branch: string, create: boolean) => serial(async () => {
  const m = chatOf(id)
  notStarted(m)
  const p = projectFor(m)
  const dir = await treeFor(p, branch.trim(), create)
  const prev = m.worktree && m.cwd
  update(id, { cwd: dir, worktree: { branch: branch.trim() } })
  if (prev && !samePath(prev, dir)) await removeIfFree(p, prev, [id])
  return dir
})

/**
 * A chat already started moves to `branch` in a worktree as a fork: the copy works there and the original stays where
 * it is. The copy's agents start afresh from its log (their sessions belong to the old folder).
 */
export const forkToTree = (id: string, branch: string, create: boolean) => serial(async () => {
  const m = chatOf(id)
  const dir = await treeFor(projectFor(m), branch.trim(), create)
  const copy = forkChat(id)
  update(copy.id, { cwd: dir, worktree: { branch: branch.trim() }, sessions: {} })
  return chatOf(copy.id)
})

/**
 * A chat moves to Desk (QUICK) or into project `projectId`, in `branch`'s worktree when given (made from the base when
 * `create`): a copy carries on there from its log (its agents start afresh: their sessions belong to the old folder), and
 * the original ends with a note saying where it went.
 */
export const moveChat = (id: string, projectId: string, branch?: string, create = false) => serial(async () => {
  const m = chatOf(id)
  if (isBusy(id)) throw new Error(t('It’s still working. Wait for it to finish, or stop it first.'))
  const p = projectId === QUICK ? null : projectOf(projectId)
  if (projectId !== QUICK && !p) throw new Error(t('That project isn’t open.'))
  const name = (pid: string) => (pid === QUICK ? 'Desk' : projectOf(pid)?.name ?? pid)
  const dir = p && branch?.trim() ? await treeFor(p, branch.trim(), create) : undefined
  const copy = forkChat(id, t('Moved here from {where}.', { where: name(m.projectId) }))
  update(copy.id, { projectId, cwd: dir, worktree: dir ? { branch: branch!.trim() } : undefined, sessions: {}, title: m.title, ...(m.titlePinned ? { titlePinned: true } : {}) })
  noteIn(id, t('Moved to {where}.', { where: name(projectId) }))
  markDone(id)
  return chatOf(copy.id)
})

/** A loop run's own worktree: a new branch `branch` from the base, in project `projectId`. Returns the folder. */
export const loopTree = (projectId: string, branch: string) => serial(async () => {
  const p = projectOf(projectId)
  if (!p) throw new Error(t('That project isn’t open.'))
  return treeFor(p, branch, true)
})

/**
 * A shell pane moves into `branch`'s worktree (made if it has none), or back to the project folder without one, by a
 * cd typed at its prompt: its history and output stay. Returns the folder.
 * ponytail: the worktree doesn't know a shell is in it; a chat's goes when that chat closes clean, shell or not
 */
export const shellTree = (projectId: string, ptyId: string, branch?: string, create = false) => serial(async () => {
  const p = projectOf(projectId)
  if (!p) throw new Error(t('That project isn’t open.'))
  const state = await shellState(ptyId)
  if (!state) throw new Error(t('That shell isn’t running anymore.'))
  if (state !== 'idle') throw new Error(t('Something is running in this shell. Stop it first.'))
  const dir = branch ? await treeFor(p, branch.trim(), create) : p.path
  const w = wslOf(dir)
  const path = w?.linux ?? dir
  // the line cleared first (^U, PowerShell's Esc), so a half-typed command doesn't run with it
  writeShell(ptyId, isWin && !w ? `\x1bcd '${path.replaceAll("'", "''")}'\r` : `\x15cd '${path.replaceAll("'", "'\\''")}'\r`)
  return dir
})

/**
 * Where folder `cwd` is for project `projectId`'s branch chip: {} in the project folder, its branch in one of the repo's
 * worktrees, null anywhere else (another repo included: the chip can only act on this one).
 */
export async function whereIs(projectId: string, cwd: string): Promise<{ branch?: string } | null> {
  const p = projectOf(projectId)
  if (!p) return null
  const w = wslOf(p.path)
  // symlinks resolved on both sides: the shell says /tmp/x where git says /private/tmp/x
  const real = (d: string) => { try { return realpathSync(d) } catch { return d } }
  const at = real(w && cwd.startsWith('/') ? unc(w.distro, cwd) : cwd)
  const inside = (d: string) => { const dir = real(d); return samePath(dir, at) || at.startsWith(dir.replace(/[\\/]+$/, '') + (at.includes('\\') ? '\\' : '/')) }
  // the deepest match: a worktree may sit inside the project folder
  const [home, ...rest] = await trees(p).catch(() => [])
  const tree = rest.filter((x) => inside(x.dir)).sort((a, b) => real(b.dir).length - real(a.dir).length)[0]
  if (tree) return tree.branch ? { branch: tree.branch } : {}
  return home && inside(home.dir) ? {} : null
}

/**
 * The branch of the folder a chat works in, for a phone, which only shows it: its own folder's (a worktree, a pull
 * request's checkout), else the worktree its agent went into on its own, else the project folder's. Asked of git each
 * time, so a switch made in there shows. '' when detached, null without git and for a chat or project that is gone.
 */
export async function branchOf(id: string): Promise<string | null> {
  const m = allChats().find((x) => x.id === id)
  if (!m) return null
  if (m.cwd) return gitBranch(m.cwd)
  const p = projectOf(m.projectId)
  if (!p || p.closed) return null
  const here = await gitBranch(p.path)
  if (here === null) return null // before the worktrees are listed: that one waits two minutes on a folder that stopped answering
  const [, ...rest] = await trees(p).catch(() => [])
  const went = rest.length ? agentTree(logOf(id), rest, p.path) : undefined
  return went ? went.branch ?? '' : here
}

/** The folder `name` is checked out in, made if it has none (`create`: a new branch from the base, without tracking it). */
async function treeFor(p: Project, name: string, create: boolean): Promise<string> {
  await git(p.path, 'check-ref-format', '--branch', name).catch(() => { throw new Error(t('Not a valid branch name.')) })
  const there = (await trees(p)).find((x) => x.branch === name)
  if (there && samePath(there.dir, p.path)) throw new Error(t('{branch} is checked out in the project folder: pick Local to work on it there.', { branch: name }))
  if (there) return there.dir
  const dir = await dirFor(p, name)
  if (existsSync(dir)) throw new Error(t('{dir} already exists. Move it, or pick another folder for worktrees in Settings → App.', { dir }))
  await git(p.path, 'worktree', 'prune') // one removed by hand
  const base = create ? (await gitBase(p.path)) ?? 'HEAD' : ''
  // git makes the folders; an existing branch only on a remote becomes a local one tracking it
  await (create ? git(p.path, 'worktree', 'add', '--quiet', '--no-track', '-b', name, pathFor(p.path, dir), base) : git(p.path, 'worktree', 'add', '--quiet', pathFor(p.path, dir), name)).catch((e) => { throw gitErr(e) })
  return dir
}

/** Back to the project folder, before the first message; the worktree it had goes if nothing else uses it and it's clean. */
export const toLocal = (id: string) => serial(async () => {
  const m = chatOf(id)
  notStarted(m)
  const prev = m.worktree && m.cwd
  update(id, { cwd: undefined, worktree: undefined })
  if (prev) await removeIfFree(projectFor(m), prev, [id])
})

/**
 * Remove a worktree no open chat works in, when git agrees: one with changes or new files stays (its branch and
 * commits stay either way). Returns whether it went.
 * ponytail: a finished chat (✓ in the sidebar) on the same worktree doesn't hold it; it would need the folder back to go on
 */
async function removeIfFree(p: Project, dir: string, leaving: string[]): Promise<boolean> {
  if (allChats().some((o) => !leaving.includes(o.id) && o.cwd && samePath(o.cwd, dir) && (!o.done || isBusy(o.id)))) return false
  if (!existsSync(dir)) return true
  return git(p.path, 'worktree', 'remove', pathFor(p.path, dir)).then(() => true, () => false)
}

/** Sessions closed: their chats' worktrees go when clean; the folders kept for their changes. */
export const release = (ids: string[]) => serial(async () => {
  const kept: string[] = []
  for (const id of ids) {
    const m = allChats().find((c) => c.id === id)
    const p = m?.worktree && m.cwd ? projectOf(m.projectId) : undefined
    if (!p || !m?.cwd) continue
    if (!(await removeIfFree(p, m.cwd, ids)) && existsSync(m.cwd) && !kept.includes(m.cwd)) kept.push(m.cwd)
  }
  return kept
})

/** What the chat's branch changed since it left the base, uncommitted work included; null outside a worktree. */
export async function stat(id: string): Promise<WorktreeStat | null> {
  const m = chatOf(id)
  if (!m.worktree || !m.cwd || !existsSync(m.cwd)) return null
  const base = (await gitBase(m.cwd)) ?? 'HEAD'
  const { files, add, del } = await changes(m.cwd, base)
  return { branch: m.worktree.branch, base: base.replace(/^origin\//, ''), files, add, del }
}

/**
 * Merge the chat's branch into the base in the project folder, which must be on the base with nothing changed; work
 * not committed in the worktree doesn't go, so it has to be committed first. A conflict aborts and says so.
 */
export const merge = (id: string) => serial(async () => {
  const m = chatOf(id)
  if (!m.worktree || !m.cwd) throw new Error(t('This chat has no worktree.'))
  const p = projectFor(m)
  const [here, st, base] = await Promise.all([gitStatus(p.path), gitStatus(m.cwd), gitBase(p.path)])
  const into = base?.replace(/^origin\//, '') ?? ''
  if (!here || !st) throw new Error(t('{name} is not a git repository.', { name: p.name }))
  if (st.dirty) throw new Error(t('{branch} has uncommitted changes. Commit them first (ask the agent), then merge.', { branch: m.worktree.branch }))
  if (!into || here.branch !== into) throw new Error(t('Switch {name} to {base} first: the merge happens there.', { name: p.name, base: into || 'main' }))
  if (here.dirty) throw new Error(t('{name} has uncommitted changes. Commit or stash them first.', { name: p.name }))
  try {
    await git(p.path, 'merge', '--no-edit', m.worktree.branch)
  } catch (e) {
    await git(p.path, 'merge', '--abort').catch(() => {})
    throw new Error(t('{branch} conflicts with {base}, so nothing was merged: {why}', { branch: m.worktree.branch, base: into, why: gitErr(e).message }))
  }
  return into
})

/** What `dir`'s HEAD changed since it left `base`, uncommitted and new files included. */
async function changes(dir: string, base: string) {
  const from = (await git(dir, 'merge-base', 'HEAD', base).catch(() => base)).trim()
  const [num, untracked] = await Promise.all([git(dir, 'diff', '--numstat', from).catch(() => ''), git(dir, 'ls-files', '--others', '--exclude-standard').catch(() => '')])
  let add = 0, del = 0, files = 0
  for (const l of num.split('\n')) {
    const [a, d] = l.split('\t')
    if (a === undefined || d === undefined) continue
    files++
    add += Number(a) || 0
    del += Number(d) || 0
  }
  return { files: files + untracked.split('\n').filter(Boolean).length, add, del }
}

const kindOf = (m: ChatMeta): WorktreeInfo['chats'][number]['kind'] => (m.loop ? 'loop' : m.lead ? 'worker' : m.workflowId ? 'workflow' : 'chat')

/** The project's worktrees but its own folder: each one's changes, distance from the base and the chats in it. */
export async function list(projectId: string): Promise<WorktreeInfo[]> {
  const p = projectOf(projectId)
  if (!p) throw new Error(t('That project isn’t open.'))
  const [, ...rest] = await trees(p).catch(() => [])
  const base = (await gitBase(p.path)) ?? 'HEAD'
  const metas = allChats()
  return Promise.all(rest.filter((x) => existsSync(x.dir)).map(async (x) => {
    const [ch, lr, dirty] = await Promise.all([
      changes(x.dir, base),
      git(x.dir, 'rev-list', '--left-right', '--count', `HEAD...${base}`).catch(() => '0\t0'),
      git(x.dir, 'status', '--porcelain').catch(() => ''),
    ])
    const [ahead, behind] = lr.trim().split(/\s+/).map((n) => Number(n) || 0)
    const chats = metas.filter((m) => m.cwd && samePath(m.cwd, x.dir)).map((m) => ({ id: m.id, title: m.title, busy: isBusy(m.id), kind: kindOf(m), done: !!m.done }))
    return { dir: x.dir, branch: x.branch, ...ch, ahead, behind, merged: !!x.branch && !ahead && !dirty.trim(), chats }
  }))
}

/** Remove the worktree at `dir`: not while an open chat works there or, unless `force`, with work not committed. The branch stays. */
export const remove = (projectId: string, dir: string, force = false) => serial(async () => {
  const p = projectOf(projectId)
  if (!p) throw new Error(t('That project isn’t open.'))
  const there = (await trees(p)).slice(1).find((x) => samePath(x.dir, dir))
  if (!there) throw new Error(t('That worktree is gone already.'))
  if (allChats().some((m) => m.cwd && samePath(m.cwd, dir) && (!m.done || isBusy(m.id)))) throw new Error(t('A chat still works in {dir}. Finish it first.', { dir }))
  await git(p.path, 'worktree', 'remove', ...(force ? ['--force'] : []), pathFor(p.path, dir)).catch((e) => {
    throw /modified or untracked/.test(String(e?.stderr ?? e)) ? new Error(t('{branch} has work not committed.', { branch: there.branch ?? dir })) : gitErr(e)
  })
})
