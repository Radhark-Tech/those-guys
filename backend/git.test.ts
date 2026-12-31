import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, realpathSync, mkdirSync, renameSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitInit, gitChanges, gitStage, gitUnstage, gitDiscard, gitCommit, gitLog, gitCommitFiles, gitWebUrl, gitBranch, gitStatus, gitCleanBranches, gitBranchGroups, gitPullBranch } from './git'
import { headText } from './files'

vi.mock('../sidecar/host', () => ({ desktop: {} }))

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } })

describe('source control', () => {
  let r: string
  beforeEach(() => {
    r = realpathSync(mkdtempSync(join(tmpdir(), 'tg-git-')))
    git(r, 'init', '-q', '-b', 'main')
    git(r, 'config', 'user.name', 't')
    git(r, 'config', 'user.email', 't@t')
  })

  it('stages, unstages before and after the first commit, commits, and lists history', async () => {
    writeFileSync(join(r, 'a b.txt'), 'one\n')
    expect((await gitChanges(r))!.unstaged).toEqual([{ path: 'a b.txt', code: 'U' }])
    expect(await gitStage(r, ['a b.txt'])).toBeNull()
    expect((await gitChanges(r))!.staged).toEqual([{ path: 'a b.txt', code: 'A' }])
    expect(await gitUnstage(r, ['a b.txt'])).toBeNull() // no HEAD yet
    expect((await gitChanges(r))!.staged).toEqual([])
    expect(await gitCommit(r, 'first', true)).toBeNull() // nothing staged: commits everything

    mkdirSync(join(r, 'd'))
    renameSync(join(r, 'a b.txt'), join(r, 'd/c.txt'))
    writeFileSync(join(r, 'new.md'), 'x')
    await gitStage(r, ['a b.txt', 'd/c.txt'])
    const c = (await gitChanges(r))!
    expect(c.branch).toBe('main')
    expect(c.staged).toEqual([{ path: 'd/c.txt', code: 'R' }])
    expect(c.unstaged).toEqual([{ path: 'new.md', code: 'U' }])
    expect(await gitUnstage(r, ['d/c.txt', 'a b.txt'])).toBeNull()
    expect(await gitCommit(r, '  ', false)).toMatch(/message/)

    expect(await gitCommit(r, 'second', true)).toBeNull()
    const log = await gitLog(r, 0)
    expect(log.map((x) => x.subject)).toEqual(['second', 'first'])
    expect(log[0].refs).toContain('HEAD -> main')
    expect((await gitLog(r, 0, 'new.md')).map((x) => x.subject)).toEqual(['second'])
    expect(await gitCommitFiles(r, log[0].sha)).toEqual([{ code: 'R', path: 'd/c.txt' }, { code: 'A', path: 'new.md' }])
    expect(await gitCommitFiles(r, log[1].sha)).toEqual([{ code: 'A', path: 'a b.txt' }]) // root commit
    await expect(gitCommitFiles(r, '--all')).rejects.toThrow()
  })

  it('discards worktree edits back to the staged version', async () => {
    writeFileSync(join(r, 'f'), 'v1')
    await gitCommit(r, 'init', true)
    writeFileSync(join(r, 'f'), 'v2')
    await gitStage(r, ['f'])
    writeFileSync(join(r, 'f'), 'v3')
    const c = (await gitChanges(r))!
    expect(c.staged).toEqual([{ path: 'f', code: 'M' }])
    expect(c.unstaged).toEqual([{ path: 'f', code: 'M' }])
    expect(await gitDiscard(r, ['f'])).toBeNull()
    expect(readFileSync(join(r, 'f'), 'utf8')).toBe('v2')
  })

  it('a project in a repo subfolder gets its own files, relative to it', async () => {
    const sub = join(r, 'backend')
    mkdirSync(sub)
    writeFileSync(join(sub, 'README.md'), 'v1')
    writeFileSync(join(r, 'top.txt'), 'x')
    await gitCommit(r, 'init', true)
    writeFileSync(join(sub, 'README.md'), 'v2')
    writeFileSync(join(r, 'top.txt'), 'y')
    expect((await gitChanges(sub))!.unstaged).toEqual([{ path: 'README.md', code: 'M' }])
    expect((await gitStatus(sub))!.files).toEqual([{ path: 'README.md', code: 'M' }])
    expect(await headText(sub, join(sub, 'README.md'))).toBe('v1')
    expect(await gitCommitFiles(sub, (await gitLog(sub, 0))[0].sha)).toEqual([{ code: 'A', path: 'README.md' }])
    expect(await gitCommit(sub, 'sub', true)).toBeNull() // commit all: only the project's
    expect((await gitChanges(r))!.unstaged).toEqual([{ path: 'top.txt', code: 'M' }])
  })

  it('names the branch checked out, nothing when detached and null outside a repo', async () => {
    expect(await gitBranch(r)).toBe('main')
    git(r, 'checkout', '-q', '-b', 'feat/x')
    expect(await gitBranch(r)).toBe('feat/x')
    git(r, 'commit', '-q', '--allow-empty', '-m', 'x')
    git(r, 'checkout', '-q', '--detach')
    expect(await gitBranch(r)).toBe('')
    expect(await gitBranch(realpathSync(mkdtempSync(join(tmpdir(), 'tg-nogit-'))))).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('gives up on a git that does not answer, instead of waiting on it', async () => {
    const bin = realpathSync(mkdtempSync(join(tmpdir(), 'tg-slow-')))
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 20\n', { mode: 0o755 }) // a folder on a disk that stopped answering
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      const from = Date.now()
      expect(await gitBranch(r, 300)).toBeNull()
      expect(Date.now() - from).toBeLessThan(5000)
    } finally {
      process.env.PATH = path
    }
    expect(await gitBranch(r)).toBe('main')
  })

  it('is null outside a repo, until initialized', async () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'tg-nogit-')))
    expect(await gitChanges(d)).toBeNull()
    expect(await gitInit(d)).toBeNull()
    expect((await gitChanges(d))!.staged).toEqual([])
  })
  it('opens the remote on the web, from SSH, HTTPS and port-443 hosts', async () => {
    expect(await gitWebUrl(r)).toBeUndefined()
    git(r, 'remote', 'add', 'origin', 'git@github.com:Org/Repo.git')
    expect(await gitWebUrl(r)).toBe('https://github.com/org/repo')
    git(r, 'remote', 'set-url', 'origin', 'ssh://git@ssh.github.com:443/org/repo.git')
    expect(await gitWebUrl(r)).toBe('https://github.com/org/repo')
    git(r, 'remote', 'set-url', 'origin', 'https://gitlab.com/group/sub/repo')
    expect(await gitWebUrl(r)).toBe('https://gitlab.com/group/sub/repo')
  })
})

describe('clean up branches', () => {
  it('deletes local branches merged or gone on the remote, keeping unpushed work, the default and checked-out ones', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tg-clean-')))
    const o = join(tmp, 'origin.git'), r = join(tmp, 'r')
    git(tmp, 'init', '-q', '--bare', '-b', 'main', o)
    git(tmp, 'init', '-q', '-b', 'main', r)
    git(r, 'remote', 'add', 'origin', o)
    const commit = (m: string) => git(r, 'commit', '-q', '--allow-empty', '-m', m)
    commit('root')
    git(r, 'push', '-q', '-u', 'origin', 'main')
    git(r, 'remote', 'set-head', 'origin', 'main')
    const branch = (b: string, push = true) => {
      git(r, 'switch', '-q', '-c', b, 'main')
      commit(b)
      if (push) git(r, 'push', '-q', '-u', 'origin', b)
    }
    branch('merged') // merged into main
    branch('deleted') // its remote branch deleted, every commit still on main
    branch('deleted-unique') // remote deleted, its commit nowhere else
    branch('local-only', false) // never pushed
    branch('open') // pushed, not merged
    git(r, 'switch', '-q', 'main')
    git(r, 'merge', '-q', '--ff-only', 'merged')
    git(r, 'merge', '-q', 'deleted', '-m', 'm')
    git(r, 'push', '-q', 'origin', 'main', ':deleted', ':deleted-unique')
    git(r, 'fetch', '-q', '--prune')
    git(r, 'switch', '-q', 'merged') // checked out: kept even though it's merged
    expect((await gitCleanBranches(r)).sort()).toEqual(['deleted'])
    git(r, 'switch', '-q', 'open')
    expect(await gitCleanBranches(r)).toEqual(['merged'])
    expect(String(git(r, 'branch', '--format=%(refname:short)')).split('\n').filter(Boolean).sort()).toEqual(['deleted-unique', 'local-only', 'main', 'open'])
  })

  it('groups branches for the switcher: local in play, remote-only in play, local done; remote-only done left out', async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tg-groups-')))
    const o = join(tmp, 'origin.git'), r = join(tmp, 'r')
    git(tmp, 'init', '-q', '--bare', '-b', 'main', o)
    git(tmp, 'init', '-q', '-b', 'main', r)
    git(r, 'remote', 'add', 'origin', o)
    const commit = (m: string) => git(r, 'commit', '-q', '--allow-empty', '-m', m)
    commit('root')
    git(r, 'push', '-q', '-u', 'origin', 'main')
    git(r, 'remote', 'set-head', 'origin', 'main')
    const branch = (b: string) => (git(r, 'switch', '-q', '-c', b, 'main'), commit(b), git(r, 'push', '-q', '-u', 'origin', b))
    branch('mine') // local, in play
    branch('done') // local, merged
    branch('theirs') // remote only, in play
    branch('theirs-merged') // remote only, merged
    git(r, 'switch', '-q', 'main')
    git(r, 'merge', '-q', 'done', 'theirs-merged', '-m', 'm')
    git(r, 'push', '-q', 'origin', 'main')
    git(r, 'branch', '-q', '-D', 'theirs', 'theirs-merged')
    const g = await gitBranchGroups(r)
    expect([g.local.sort(), g.remote, g.done]).toEqual([['main', 'mine'], ['theirs'], ['done']])
    expect((await gitBranchGroups(r, true)).local.sort()).toEqual(['done', 'main', 'mine'])
    // pull without switching: a remote-only branch gets its local one, a local one behind its remote fast-forwards
    expect(await gitPullBranch(r, 'theirs')).toBeNull()
    expect(git(r, 'rev-parse', 'theirs')).toEqual(git(r, 'rev-parse', 'origin/theirs'))
    git(r, 'branch', '-f', 'mine', 'origin/mine~1')
    expect(await gitPullBranch(r, 'mine')).toBeNull()
    expect(git(r, 'rev-parse', 'mine')).toEqual(git(r, 'rev-parse', 'origin/mine'))
    expect(String(git(r, 'branch', '--show-current')).trim()).toBe('main')
    git(r, 'branch', '-f', 'mine', 'main') // diverged: left alone, with git's reason
    expect(await gitPullBranch(r, 'mine')).toContain('non-fast-forward')
    // only ahead (a commit not pushed yet): up to date, and left where it is
    git(r, 'branch', '-f', 'mine', 'origin/mine')
    git(r, 'switch', '-q', 'mine')
    commit('not pushed')
    git(r, 'switch', '-q', 'main')
    const ahead = git(r, 'rev-parse', 'mine')
    expect(await gitPullBranch(r, 'mine')).toBeNull()
    expect(git(r, 'rev-parse', 'mine')).toEqual(ahead)
    // a fetch that never reached the remote says so: the FETCH_HEAD left by the one before isn't an answer
    git(r, 'remote', 'set-url', 'origin', join(tmp, 'gone.git'))
    expect(await gitPullBranch(r, 'mine')).toBeTruthy()
    git(r, 'remote', 'set-url', 'origin', o)
    // on two remotes: origin's, not the first by name
    git(r, 'update-ref', 'refs/remotes/aaa/both', 'main')
    git(r, 'update-ref', 'refs/remotes/origin/both', 'origin/mine')
    expect(await gitPullBranch(r, 'both')).toBeNull()
    expect(git(r, 'rev-parse', 'both')).toEqual(git(r, 'rev-parse', 'origin/mine'))
    // a tag named like a branch: the branch keeps its name in the quick list
    git(r, 'tag', 'mine')
    expect((await gitBranchGroups(r, true)).local).toContain('mine')
  })
})
