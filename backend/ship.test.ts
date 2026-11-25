import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Task } from './chats'

// a real repo with a real (bare) origin; the chat, the drafting agent and gh are faked
const fake = vi.hoisted(() => ({ answers: [] as (string | null)[], said: [] as string[], asked: [] as string[], drafts: [] as object[], prompts: [] as string[], gh: [] as string[][], cwd: '', merged: false }))
vi.mock('../sidecar/host', () => ({ desktop: {}, app: { path: () => tmpdir() } }))
vi.mock('./store', () => ({ load: (_n: string, f: unknown) => f, save: () => {} }))
vi.mock('./accounts', () => ({ getAccount: () => undefined }))
vi.mock('./workflows', () => ({ home: () => tmpdir(), slug: (s: string, f: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || f }))
vi.mock('./agents/turn', () => ({ oneTurn: async (_m: unknown, _cwd: string, prompt: string) => (fake.prompts.push(prompt), '```json\n' + JSON.stringify(fake.drafts.shift()) + '\n```') }))
vi.mock('./platform', async (orig) => {
  const real = await orig<typeof import('./platform')>()
  return {
    ...real,
    which: () => '/bin/gh',
    execIn: (cmd: string, args: string[], o: any) => {
      if (cmd !== 'gh') return real.execIn(cmd, args, o)
      fake.gh.push(args)
      if (args[1] === 'create') return Promise.resolve({ stdout: 'https://github.com/o/r/pull/7\n', stderr: '' })
      const opened = fake.gh.some((a) => a[1] === 'create')
      return args[1] === 'view' && opened && !fake.merged ? Promise.resolve({ stdout: JSON.stringify({ number: 7, title: 'Add the b file', url: 'u', state: 'OPEN' }), stderr: '' }) : Promise.reject(new Error('no pull requests found'))
    },
  }
})
vi.mock('./chats', () => ({
  chatTask: async (_id: string, f: (k: Task) => Promise<void>) =>
    f({
      cwd: fake.cwd,
      meta: { model: { accountId: 'a', model: 'm', effort: 'high' } } as Task['meta'],
      signal: new AbortController().signal,
      say: (s) => void fake.said.push(s),
      ask: async (q) => (fake.asked.push(q.question), fake.answers.shift() ?? null),
      run: async (_s, g) => g(),
    }),
}))
import { ship, fill, parseDraft, sameRepo, shipArgs } from './ship'

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env }).toString().trim()

describe('ship', () => {
  it('fills $vars and leaves unknown ones', () => {
    expect(fill('Ship $branch to $base? $nope', { branch: 'b', base: 'main' })).toBe('Ship b to main? $nope')
  })

  it('reads what follows /ship: a level, a pull request URL, both, or stop', () => {
    const url = 'https://github.com/o/r/pull/59'
    expect(shipArgs('')).toEqual({})
    expect(shipArgs(' high')).toEqual({ level: 'high' })
    expect(shipArgs(' ' + url)).toEqual({ url })
    expect(shipArgs(` ${url} max`)).toEqual({ level: 'max', url })
    expect(shipArgs(' stop')).toEqual({ stop: true })
    expect(shipArgs(' nope')).toBeNull()
    expect(shipArgs(' https://github.com/o/r/issues/59')).toBeNull()
    expect(shipArgs(' high stop')).toBeNull()
    // whose checkout this is, for a pull request given by its URL
    expect(sameRepo('git@github.com:O/r.git', 'o/r')).toBe(true)
    expect(sameRepo('https://github.com/o/r', 'o/r')).toBe(true)
    expect(sameRepo('https://github.com/xo/r.git', 'o/r')).toBe(false)
    expect(sameRepo('', 'o/r')).toBe(false)
  })

  it('reads a draft whose description has its own ``` block', () => {
    expect(parseDraft('Here:\n```json\n{"pr_name":"feat: x","pr_body":"a\\n```ts\\ncode\\n```\\nb"}\n```')).toEqual({ pr_name: 'feat: x', pr_body: 'a\n```ts\ncode\n```\nb' })
    expect(() => parseDraft('nope')).toThrow(/wasn't a draft/)
  })

  it('on main: asks, redrafts a declined name, takes a typed commit message, branches off, commits, pushes and opens the PR', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-ship-')))
    const r = (fake.cwd = join(root, 'work'))
    git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
    git(root, 'init', '-q', '-b', 'main', 'work')
    for (const [k, v] of [['user.name', 't'], ['user.email', 't@t']]) git(r, 'config', k, v)
    writeFileSync(join(r, 'a.txt'), 'one\n')
    git(r, 'add', '.')
    git(r, 'commit', '-qm', 'feat: first')
    git(r, 'remote', 'add', 'origin', join(root, 'origin.git'))
    git(r, 'push', '-q', '-u', 'origin', 'main')
    git(r, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    writeFileSync(join(r, 'a.txt'), 'two\n')
    writeFileSync(join(r, 'b.txt'), 'new file\n')

    fake.drafts.push({ pr_name: 'Add b', commit_message: 'feat: add b\n\nWith a body.', pr_body: 'Adds b.' }, { pr_name: 'Add the b file' })
    fake.answers.push('Yes', 'No', 'Yes', 'feat: b, typed')
    await ship('c1')

    expect(fake.asked).toEqual(['Do you want to ship branch main?', 'Shall we name this PR Add b?', 'Shall we name this PR Add the b file?', 'Shall we add the commit message feat: add b?\n\nWith a body.'])
    expect(fake.prompts[0]).toContain('feat: first') // the base branch's style
    expect(fake.prompts[0]).toContain('new file') // an untracked file's content
    expect(fake.prompts[1]).toContain('turned down: pr name "Add b"')
    expect(git(r, 'branch', '--show-current')).toBe('ship/add-the-b-file')
    expect(git(r, 'log', '-1', '--format=%s')).toBe('feat: b, typed')
    expect(git(r, 'status', '--porcelain')).toBe('')
    expect(git(root, '--git-dir=origin.git', 'branch', '--list', 'ship/*')).toContain('ship/add-the-b-file')
    expect(git(r, 'branch', '--show-current') && git(r, 'rev-parse', 'main')).toBe(git(root, '--git-dir=origin.git', 'rev-parse', 'main')) // main untouched
    expect(fake.gh.at(-1)).toEqual(['pr', 'create', '--base', 'main', '--head', 'ship/add-the-b-file', '--title', 'Add the b file', '--body', 'Adds b.'])
    expect(fake.said.at(-1)).toBe('Opened #7 Add the b file\nhttps://github.com/o/r/pull/7')

    // nothing new since: told so, nothing asked
    fake.asked.length = 0
    await ship('c1')
    expect(fake.asked).toEqual([])
    expect(fake.said.at(-1)).toBe('Nothing new to ship: #7 has it all.')

    // a change later goes to the open PR: no name asked, only the commit
    writeFileSync(join(r, 'b.txt'), 'changed\n')
    fake.drafts.push({ commit_message: 'fix: b' })
    fake.answers.push('Yes', 'Yes')
    await ship('c1')
    expect(fake.asked).toEqual(['Do you want to ship branch ship/add-the-b-file?', 'Shall we add the commit message fix: b?'])
    expect(git(root, '--git-dir=origin.git', 'log', '-1', '--format=%s', 'ship/add-the-b-file')).toBe('fix: b')
    expect(fake.said.at(-1)).toBe('Pushed to #7 Add the b file\nu')

    // merged on GitHub since, and this checkout hasn't fetched: nothing to ship, not a pull request GitHub refuses
    fake.merged = true
    git(root, '--git-dir=origin.git', 'update-ref', 'refs/heads/main', 'refs/heads/ship/add-the-b-file')
    const calls = fake.gh.length
    await ship('c1')
    expect(fake.said.at(-1)).toBe("Nothing to ship: no changes, and no commits main doesn't have.")
    expect(fake.gh.slice(calls).some((a) => a[1] === 'create')).toBe(false)
  })
})
