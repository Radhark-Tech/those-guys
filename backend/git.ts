import type { GitStatus } from '../shared/types'
import type { Change, Changes, Commit } from '../shared/contracts'
export type { Change, Changes, Commit } from '../shared/contracts'
import { execIn, freshPath, which } from './platform'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { cloneName } from '../shared/os'
import { t } from '../shared/i18n'

// a project inside WSL uses that Linux's git. No optional locks: the status poll must not take index.lock from an agent's git
const run = (cmd: string, args: string[], opts: Parameters<typeof execIn>[2] = {}) =>
  execIn(cmd, args, { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, ...opts })

/**
 * A remote URL as a key that's the same on every computer and safe as a folder path: git@github.com:Org/Repo.git,
 * https://github.com/org/repo and ssh://git@github.com:22/org/repo.git are all github.com/org/repo. Local remotes: null.
 */
export function remoteKey(url: string): string | null {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?([^/:\\]{2,})(?::\d+)?[:/]([^\\]+?)(?:\.git)?\/?$/i.exec(url.trim())
  if (!m || /^file:/i.test(url) || !/^[a-z0-9][a-z0-9.-]*$/i.test(m[1])) return null // a path like ../other isn't a host
  const parts = m[2].split('/').map((s) => s.toLowerCase().replace(/[^a-z0-9._-]/g, '_')).filter((s) => s && s !== '.' && s !== '..')
  return parts.length ? [m[1].toLowerCase(), ...parts].join('/') : null
}

/** The project's remote (origin, else the first one) as a key, or undefined. */
export async function gitRemote(cwd: string): Promise<string | undefined> {
  try {
    const names = (await run('git', ['remote'], { cwd })).stdout.split('\n').filter(Boolean)
    const name = names.includes('origin') ? 'origin' : names[0]
    return (name && remoteKey((await run('git', ['remote', 'get-url', name], { cwd })).stdout)) || undefined
  } catch {
    return undefined
  }
}

/** The remote's web page. An SSH alias (Host github-work in ~/.ssh/config) becomes its real host, and a port-443 host (ssh.github.com) its site. */
export async function gitWebUrl(cwd: string): Promise<string | undefined> {
  const key = await gitRemote(cwd)
  if (!key) return undefined
  const [alias, ...path] = key.split('/')
  const host = await run('ssh', ['-G', alias], { cwd }).then((r) => /^hostname (\S+)/m.exec(r.stdout)?.[1], () => undefined)
  return `https://${[(host ?? alias).replace(/^(alt)?ssh\./, ''), ...path].join('/')}`
}

/**
 * The branch checked out: '' for none (detached), null outside a repo, and when git takes longer than `ms` (a folder on
 * a disk that stopped answering). Doesn't look at the files, unlike gitStatus.
 */
export const gitBranch = (cwd: string, ms = 5000): Promise<string | null> => run('git', ['branch', '--show-current'], { cwd, timeout: ms }).then((r) => r.stdout.trim(), () => null)

/** The project folder's changes (not the rest of a repo it's a subfolder of), paths relative to it. */
export async function gitStatus(cwd: string): Promise<GitStatus | null> {
  try {
    const { stdout } = await run('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '--', '.'], { cwd })
    const st: GitStatus = { branch: '', ahead: 0, behind: 0, dirty: 0, files: [] }
    for (const line of stdout.split('\n')) {
      if (line.startsWith('# branch.head ')) st.branch = line.slice(14)
      else if (line.startsWith('# branch.ab ')) {
        const [a, b] = line.slice(12).split(' ')
        st.ahead = +a.replace('+', '')
        st.behind = Math.abs(+b)
      } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
        const parts = line.split(' ')
        const xy = parts[1]
        const path = line.startsWith('2 ') ? parts.slice(9).join(' ').split('\t')[0] : parts.slice(8).join(' ')
        st.files.push({ code: xy.includes('A') ? 'A' : xy.includes('D') ? 'D' : 'M', path })
      } else if (line.startsWith('? ')) st.files.push({ code: 'A', path: line.slice(2) })
    }
    st.dirty = st.files.length
    return st
  } catch {
    return null // not a git repo
  }
}

/** Local branches and the remotes' (origin/x as x: switching to it makes the local one), most recently committed first. */
export async function gitBranches(cwd: string): Promise<string[]> {
  const { stdout } = await run('git', ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes'], { cwd })
  const names = stdout.split('\n').filter((r) => r && !r.endsWith('/HEAD')).map((r) => r.replace(/^refs\/(heads|remotes\/[^/]+)\//, ''))
  return [...new Set(names)]
}

/** Brings in branches made on the remote; a remote that wants a password fails instead of waiting. */
export const gitFetch = (cwd: string) => tryGit(cwd, ['fetch', '--all', '--prune', '--quiet'], 30_000)

/** Git's own message on failure (e.g. local changes would be overwritten), null when it worked. */
async function tryGit(cwd: string, args: string[], timeout?: number): Promise<string | null> {
  try {
    await run('git', args, { cwd, timeout })
    return null
  } catch (e: any) {
    return String(e.stderr || e.message).trim()
  }
}

/** `from`: what a new branch starts at (else HEAD). */
export function gitSwitch(cwd: string, name: string, create: boolean, from?: string): Promise<string | null> {
  if (!name.trim() || name.startsWith('-')) return Promise.resolve(t('Not a valid branch name.'))
  return tryGit(cwd, create ? ['switch', '-c', name.trim(), ...(from ? ['--no-track', from] : [])] : ['switch', name])
}

/** Where new work starts: origin's default branch (origin/main), else a local main or master. */
export async function gitBase(cwd: string): Promise<string | undefined> {
  const o = await run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd }).then((r) => r.stdout.trim(), () => '')
  if (o) return o
  const { stdout } = await run('git', ['branch', '--list', 'main', 'master', '--format=%(refname:short)'], { cwd }).catch(() => ({ stdout: '' }))
  return stdout.split('\n').find(Boolean)
}

type Pr = { headRefName: string; headRefOid: string; state: string }
/** The repo's PRs, any state; none without gh, off GitHub or offline (git alone decides then). */
async function prsOf(cwd: string): Promise<Pr[]> {
  if (!which('gh')) freshPath()
  return run('gh', ['pr', 'list', '--state', 'all', '--limit', '1000', '--json', 'headRefName,headRefOid,state'], { cwd, timeout: 60_000 }).then((r) => JSON.parse(r.stdout), () => [])
}

/**
 * The local branches whose remote side is done (as of the last fetch): its PR merged or closed, its remote branch deleted,
 * or merged into the default branch. Only when nothing would be lost (every commit is on a remote, or the tip is the PR's head);
 * never the default branch or one checked out in a worktree.
 */
async function doneBranches(cwd: string, base: string, prs: Pr[]): Promise<string[]> {
  const git = async (...args: string[]) => (await run('git', args, { cwd })).stdout.trim()
  const open = new Set(prs.filter((p) => p.state === 'OPEN').map((p) => p.headRefName))
  const gone: string[] = []
  for (const line of (await git('for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(upstream)%00%(upstream:track)%00%(worktreepath)', 'refs/heads')).split('\n')) {
    const [b, sha, up, track, wt] = line.split('\0')
    if (!b || wt || open.has(b) || `origin/${b}` === base) continue
    const closed = prs.filter((p) => p.headRefName === b && p.state !== 'OPEN') // merged or closed
    const merged = !!up && !!base && (await git('merge-base', '--is-ancestor', sha, base).then(() => true, () => false))
    if (!(closed.length || track === '[gone]' || merged)) continue
    // nothing lost: the tip is the closed PR's head, or every commit is on a remote
    if (closed.some((p) => p.headRefOid === sha) || !(await git('rev-list', '--max-count=1', sha, '--not', '--remotes'))) gone.push(b)
  }
  return gone
}

const originHead = (cwd: string) => run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd }).then((r) => r.stdout.trim(), () => '') // origin/main

/** Deletes the done local branches (see doneBranches). Returns their names. */
export async function gitCleanBranches(cwd: string): Promise<string[]> {
  const [base, prs] = await Promise.all([originHead(cwd), prsOf(cwd)])
  const gone = await doneBranches(cwd, base, prs)
  if (gone.length) await run('git', ['branch', '-D', ...gone], { cwd })
  return gone
}

/**
 * The branch switcher's lists, newest first: local branches still in play, branches only on a remote still in play
 * (an open PR, or none and not merged into the default branch), and the local ones Clean up deletes.
 * Remote-only branches whose work is done (PR merged or closed, or merged) are left out.
 * `localOnly`: just the local branches, at once (no PR lookup, nothing sorted into remote or done).
 */
export async function gitBranchGroups(cwd: string, localOnly?: boolean): Promise<{ local: string[]; remote: string[]; done: string[] }> {
  // the whole refname: its short form is heads/x when a tag is named x too
  if (localOnly) return { local: (await run('git', ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads'], { cwd })).stdout.split('\n').filter(Boolean).map((r) => r.slice(11)), remote: [], done: [] }
  const [base, prs] = await Promise.all([originHead(cwd), prsOf(cwd)])
  const done = await doneBranches(cwd, base, prs)
  const baseSha = base && (await run('git', ['rev-parse', base], { cwd }).then((r) => r.stdout.trim(), () => ''))
  const refs = (await run('git', ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/remotes'], { cwd })).stdout.split('\n').filter(Boolean)
  const local = refs.filter((r) => r.startsWith('refs/heads/')).map((r) => r.split('\0')[0].slice(11))
  const remote: string[] = []
  for (const r of refs) {
    const [ref, sha] = r.split('\0')
    const name = ref.startsWith('refs/remotes/') && ref.slice(13).split('/').slice(1).join('/')
    if (!name || name === 'HEAD' || local.includes(name) || remote.includes(name)) continue
    const pr = prs.filter((p) => p.headRefName === name)
    if (pr.length && !pr.some((p) => p.state === 'OPEN')) continue // merged or closed
    if (!pr.length && baseSha && sha !== baseSha && (await run('git', ['merge-base', '--is-ancestor', sha, base], { cwd }).then(() => true, () => false))) continue
    remote.push(name)
  }
  return { local: local.filter((b) => !done.includes(b)), remote, done }
}

export const gitPush = (cwd: string) => tryGit(cwd, ['push', '-u', 'origin', 'HEAD'])
export const gitPull = (cwd: string) => tryGit(cwd, ['pull', '--ff-only'])

/**
 * Brings a branch up to date without switching to it: the checked-out one pulls, another local one fast-forwards to its upstream,
 * and one only on a remote gets its local branch. Git's message when it can't (diverged, no upstream, checked out in a worktree).
 */
export async function gitPullBranch(cwd: string, name: string): Promise<string | null> {
  if (!name.trim() || name.startsWith('-')) return t('Not a valid branch name.')
  const out = (...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim(), () => '')
  if ((await out('branch', '--show-current')) === name) return gitPull(cwd)
  if (!(await out('rev-parse', '--verify', '--quiet', `refs/heads/${name}`))) {
    // on several remotes: the one git switch would take (checkout.defaultRemote), else origin, else the first
    const refs = (await out('for-each-ref', '--format=%(refname)', `refs/remotes/*/${name}`)).split('\n').filter(Boolean).map((r) => r.slice(13)) // origin/x
    const first = (await out('config', 'checkout.defaultRemote')) || 'origin'
    const ref = refs.find((r) => r === `${first}/${name}`) ?? refs[0]
    return ref ? tryGit(cwd, ['branch', '--track', name, `refs/remotes/${ref}`]) : t('Not a valid branch name.')
  }
  const up = await out('for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${name}`)
  const [remote, ref] = up.split('\0')
  if (!remote || !ref) return tryGit(cwd, ['rev-parse', '--abbrev-ref', `${name}@{upstream}`]) // git's "no upstream configured"
  const err = await tryGit(cwd, ['fetch', remote, `${ref}:refs/heads/${name}`], 30_000)
  // only ahead (its upstream is already in it): up to date, as pull --ff-only would say, not a rejected rewind. Only when
  // git says non-fast-forward: that fetch reached the remote and wrote FETCH_HEAD; any other failure (offline, checked out
  // in a worktree) left an old one, which says nothing
  if (err?.includes('non-fast-forward') && (await run('git', ['merge-base', '--is-ancestor', 'FETCH_HEAD', `refs/heads/${name}`], { cwd }).then(() => true, () => false))) return null
  return err && err.split('\n').at(-1)!.trim() // past the "From …" line: "! [rejected] x -> x (non-fast-forward)"
}

/* ---------- Source Control panel ---------- */


/** Where cwd sits in its repo ('backend/' for a project that's a repo's subfolder, '' at its top): -z status paths start at the top. */
const prefix = async (cwd: string) => (await run('git', ['rev-parse', '--show-prefix'], { cwd })).stdout.trim()

/** Staged and unstaged changes in the project folder, the way VS Code's Source Control lists them. Null when not a repo. */
export async function gitChanges(cwd: string): Promise<Changes | null> {
  let stdout: string, pre: string
  try {
    ;[{ stdout }, pre] = await Promise.all([run('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z', '--', '.'], { cwd, maxBuffer: 64 * 1024 * 1024 }), prefix(cwd)])
  } catch {
    return null
  }
  const c: Changes = { branch: '', upstream: false, ahead: 0, behind: 0, staged: [], unstaged: [] }
  const letter = (ch: string) => (ch === 'R' || ch === 'C' ? 'R' : ch === 'T' ? 'M' : ch)
  const recs = stdout.split('\0')
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i]
    if (r.startsWith('# branch.head ')) c.branch = r.slice(14)
    else if (r.startsWith('# branch.upstream ')) c.upstream = true
    else if (r.startsWith('# branch.ab ')) {
      const [a, b] = r.slice(12).split(' ')
      c.ahead = +a.replace('+', '')
      c.behind = Math.abs(+b)
    } else if (r.startsWith('1 ') || r.startsWith('2 ')) {
      const parts = r.split(' ')
      const [x, y] = parts[1]
      const path = parts.slice(r.startsWith('2 ') ? 9 : 8).join(' ').slice(pre.length)
      if (r.startsWith('2 ')) i++ // -z puts a rename's old path in its own record
      if (x !== '.') c.staged.push({ path, code: letter(x) })
      if (y !== '.') c.unstaged.push({ path, code: letter(y) })
    } else if (r.startsWith('u ')) c.unstaged.push({ path: r.split(' ').slice(10).join(' ').slice(pre.length), code: 'C' })
    else if (r.startsWith('? ')) c.unstaged.push({ path: r.slice(2 + pre.length), code: 'U' })
  }
  return c
}

const paths = (ps: string[]) => ['--', ...ps.map((p) => `:(literal)${p}`)]

export const gitInit = (cwd: string) => tryGit(cwd, ['init', '-q'])

export const gitStage = (cwd: string, ps: string[]) => tryGit(cwd, ['add', '-A', ...paths(ps)])

export async function gitUnstage(cwd: string, ps: string[]) {
  const born = (await tryGit(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])) === null
  return tryGit(cwd, born ? ['restore', '--staged', ...paths(ps)] : ['rm', '--cached', '-r', '-q', ...paths(ps)])
}

/** Back to the staged (or committed) version. Untracked files go to the Trash, in files.ts. */
export const gitDiscard = (cwd: string, ps: string[]) => tryGit(cwd, ['restore', '--worktree', ...paths(ps)])

/** Commit what's staged; with nothing staged, everything (VS Code's "smart commit"). */
export async function gitCommit(cwd: string, message: string, all: boolean, amend = false) {
  if (!message.trim() && !amend) return t('Write a commit message first.')
  if (all) {
    const err = await tryGit(cwd, ['add', '-A', '--', '.']) // what the panel lists
    if (err) return err
  }
  return tryGit(cwd, ['commit', '-q', ...(amend ? ['--amend'] : []), ...(message.trim() ? ['-m', message] : ['--no-edit'])])
}

export const gitStash = (cwd: string) => tryGit(cwd, ['stash', 'push', '-u'])
export const gitStashPop = (cwd: string, i = 0) => tryGit(cwd, ['stash', 'pop', `stash@{${i | 0}}`])
export const gitStashApply = (cwd: string, i: number) => tryGit(cwd, ['stash', 'apply', `stash@{${i | 0}}`])
export const gitStashDrop = (cwd: string, i: number) => tryGit(cwd, ['stash', 'drop', `stash@{${i | 0}}`])
/** Each stash's message, newest (stash@{0}) first. */
export async function gitStashList(cwd: string): Promise<string[]> {
  const { stdout } = await run('git', ['stash', 'list', '--format=%gs'], { cwd }).catch(() => ({ stdout: '' }))
  return stdout.split('\n').filter(Boolean)
}

/** `text` as the file's staged version (the gutter's Stage change); the working copy stays as it is. `rel` is from the project. */
export async function gitStageContent(cwd: string, rel: string, text: string) {
  const dir = await mkdtemp(join(tmpdir(), 'tg-stage-'))
  try {
    const tmp = join(dir, 'blob')
    await writeFile(tmp, text)
    const mode = (await run('git', ['ls-files', '-s', '--', `:(literal)${rel}`], { cwd })).stdout.split(/\s/)[0] || '100644'
    const prefix = (await run('git', ['rev-parse', '--show-prefix'], { cwd })).stdout.trim()
    const sha = (await run('git', ['hash-object', '-w', tmp], { cwd })).stdout.trim()
    return await tryGit(cwd, ['update-index', '--add', '--cacheinfo', `${mode},${sha},${prefix}${rel}`])
  } catch (e: any) {
    return String(e.stderr || e.message).trim()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}


/** The last 100 commits from `skip`; with a path (relative to cwd), only those touching it. */
export async function gitLog(cwd: string, skip: number, path?: string): Promise<Commit[]> {
  try {
    const { stdout } = await run('git', ['log', '-n', '100', `--skip=${Math.max(0, skip | 0)}`, '--format=%H%x1f%s%x1f%an%x1f%ct%x1f%D%x1e', 'HEAD', ...(path ? ['--', `./${path}`] : [])], { cwd, maxBuffer: 64 * 1024 * 1024 })
    return stdout.split('\x1e').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [sha, subject, author, ct, refs] = l.split('\x1f')
      return { sha, subject, author, date: +ct * 1000, refs: refs ? refs.split(', ').filter((r) => r !== 'HEAD') : [] }
    })
  } catch {
    return [] // no commits yet
  }
}

export const isSha = (s: string) => /^[0-9a-f]{7,40}$/.test(s)

/** Files a commit touched in the project folder, against its first parent. */
export async function gitCommitFiles(cwd: string, sha: string): Promise<Change[]> {
  if (!isSha(sha)) throw new Error('Not a commit')
  const { stdout } = await run('git', ['show', '--diff-merges=first-parent', '--relative', '--name-status', '-z', '--format=', sha], { cwd, maxBuffer: 64 * 1024 * 1024 })
  const f = stdout.replace(/^\0+/, '').split('\0')
  const out: Change[] = []
  for (let i = 0; i < f.length - 1; ) {
    const st = f[i++]
    if (!st) continue
    const code = st[0] === 'C' ? 'A' : st[0]
    if (st[0] === 'R' || st[0] === 'C') i++ // old path, then new path
    out.push({ code, path: f[i++] })
  }
  return out
}


/** Clones a repo into parent and returns the new folder; owner/repo goes through gh, so private repos use its login. */
export async function gitClone(parent: string, url: string): Promise<string> {
  url = url.trim()
  const name = cloneName(url)
  if (!name || name.startsWith('-')) throw new Error(t('That doesn’t look like a repo URL.'))
  const dir = join(parent, name)
  if (existsSync(dir)) throw new Error(t('{dir} already exists.', { dir }))
  const short = /^[\w.-]+\/[\w.-]+$/.test(url)
  await run(short ? 'gh' : 'git', short ? ['repo', 'clone', url, dir] : ['clone', '--', url, dir], { timeout: 15 * 60_000 })
    .catch((e) => { throw new Error(String(e?.stderr || e?.message || e).replace(/^Cloning into.*\n/, '').trim()) })
  return dir
}
