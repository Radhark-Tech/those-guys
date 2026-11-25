import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Task } from './chats'

// a real repo with a real (bare) origin; the chat, the drafting agent and gh are faked
const fake = vi.hoisted(() => ({ answers: [] as (string | null)[], said: [] as string[], asked: [] as string[], drafts: [] as object[], prompts: [] as string[], gh: [] as string[][], cwd: '', merged: false, reviews: {} as Record<string, string>, crons: undefined as any, cards: [] as any[], sent: [] as string[], updates: [] as any[] }))
vi.mock('../sidecar/host', () => ({ desktop: {}, app: { path: () => tmpdir() } }))
vi.mock('./store', () => ({ load: (_n: string, f: unknown) => f, save: () => {} }))
vi.mock('./accounts', () => ({
  getAccount: (id: string) => ({ id, provider: id.startsWith('cx') ? 'codex' : 'claude', label: id }),
  accountsWithModels: () => [
    { account: { id: 'cl', provider: 'claude', label: 'work' }, models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'high', 'max'] }], default: 'opus' },
    { account: { id: 'cx', provider: 'codex', label: 'personal' }, models: [{ id: 'gpt', label: 'GPT', efforts: ['low', 'medium', 'high'] }], default: 'gpt' },
  ],
}))
vi.mock('./workflows', () => ({ home: () => tmpdir(), slug: (s: string, f: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || f }))
vi.mock('./agents/turn', () => ({ oneTurn: async (m: any, _cwd: string, prompt: string) => (fake.prompts.push(prompt), prompt.startsWith('You review') ? fake.reviews[m.accountId] : '```json\n' + JSON.stringify(fake.drafts.shift()) + '\n```') }))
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
      meta: { model: { accountId: 'cl', model: 'opus', effort: 'high' }, crons: fake.crons } as Task['meta'],
      signal: new AbortController().signal,
      say: (s) => void fake.said.push(s),
      ask: async (q) => (fake.asked.push(q.question), fake.answers.shift() ?? null),
      run: async (_s, g) => g(),
    }),
  noteIn: (_id: string, s: string) => void fake.said.push(s),
  sendSafe: (_id: string, s: string) => void fake.sent.push(s),
  update: (_id: string, p: any) => void fake.updates.push(p),
  findingsIn: (_id: string, input: any) => void fake.cards.push(input),
  allChats: () => [{ id: 'c1', model: { accountId: 'cl', model: 'opus', effort: 'high' }, crons: fake.crons }],
}))
import { ship, shipAndWatch, fill, mergeFindings, parseDraft, parseFindings, reviewerNames, reviewerOf, sameRepo, shipArgs } from './ship'

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env }).toString().trim()

describe('ship', () => {
  it('fills $vars and leaves unknown ones', () => {
    expect(fill('Ship $branch to $base? $nope', { branch: 'b', base: 'main' })).toBe('Ship b to main? $nope')
  })

  it('reads what follows /ship: a level, a pull request URL, both, or stop', () => {
    const url = 'https://github.com/o/r/pull/59'
    expect(shipArgs('')).toEqual({ bots: [] })
    expect(shipArgs(' high')).toEqual({ level: 'high', bots: [] })
    expect(shipArgs(' ' + url)).toEqual({ url, bots: [] })
    expect(shipArgs(` ${url} max`)).toEqual({ level: 'max', url, bots: [] })
    expect(shipArgs(' stop')).toEqual({ stop: true, bots: [] })
    expect(shipArgs(' terms')).toEqual({ terms: true, bots: [] })
    expect(shipArgs(' #59 +coderabbitai[bot] +Copilot low')).toEqual({ level: 'low', pr: 59, bots: ['coderabbitai', 'copilot'] })
    expect(shipArgs(' 59 ' + url)).toBeNull() // one pull request
    expect(shipArgs(' high low')).toBeNull()
    expect(shipArgs(' high', true)).toBeNull() // /ship:steward doesn't review: no level
    expect(shipArgs(' 12 +bot', true)).toEqual({ pr: 12, bots: ['bot'] })
    expect(shipArgs(' nope')).toBeNull()
    expect(shipArgs(' https://github.com/o/r/issues/59')).toBeNull()
    expect(shipArgs(' high stop')).toBeNull()
    // whose checkout this is, for a pull request given by its URL
    expect(sameRepo('git@github.com:O/r.git', 'o/r')).toBe(true)
    expect(sameRepo('https://github.com/o/r', 'o/r')).toBe(true)
    expect(sameRepo('https://github.com/xo/r.git', 'o/r')).toBe(false)
    expect(sameRepo('', 'o/r')).toBe(false)
  })

  it('review again: reads each reviewer, merges what two found, and names reviewers by their agent', () => {
    expect(shipArgs(' review high +codex')).toEqual({ review: true, level: 'high', bots: ['codex'] })
    expect(shipArgs(' review 12')).toBeNull() // the watched pull request only
    expect(reviewerOf('codex', 'max')).toEqual({ accountId: 'cx', model: 'gpt', effort: 'high' }) // no max on it: its highest
    expect(reviewerOf('Work')?.accountId).toBe('cl') // by its label
    expect(reviewerOf('coderabbitai')).toBeUndefined() // a GitHub bot
    expect(reviewerNames([{ accountId: 'cl', model: 'opus', effort: 'high' }, { accountId: 'cx', model: 'gpt', effort: 'high' }])).toEqual(['Claude', 'Codex'])
    expect(parseFindings('ok\n```json\n{"findings":[{"file":"./a.ts","line":3,"summary":"x"},{"summary":"no file"}]}\n```')).toEqual([{ file: 'a.ts', line: 3, summary: 'x' }])
    expect(parseFindings('{"findings":[]}')).toEqual([])
    expect(() => parseFindings('looks fine to me')).toThrow(/wasn't a list of findings/)
    const merged = mergeFindings([
      { by: 'Claude', findings: [{ file: 'a.ts', line: 40, summary: 'token' }, { file: 'b.ts', line: 1, summary: 'page' }] },
      { by: 'Codex', findings: [{ file: 'a.ts', line: 42, summary: 'expiry' }, { file: 'c.ts', summary: 'retry' }] },
    ])
    expect(merged.map((f) => [f.file, f.by])).toEqual([['a.ts', ['Claude', 'Codex']], ['b.ts', ['Claude']], ['c.ts', ['Codex']]])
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

  it('/ship pushes nothing GitHub would lose, nor a branch it can’t push as it is', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-shipguard-')))
    const r = (fake.cwd = join(root, 'work'))
    git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
    git(root, 'clone', '-q', 'origin.git', 'work')
    for (const [k, v] of [['user.name', 't'], ['user.email', 't@t']]) git(r, 'config', k, v)
    git(r, 'commit', '-q', '--allow-empty', '-m', 'one')
    git(r, 'push', '-q', 'origin', 'HEAD:main')
    git(r, 'switch', '-q', '-c', 'feat')
    git(r, 'commit', '-q', '--allow-empty', '-m', 'two')
    git(r, 'push', '-q', '-u', 'origin', 'feat')
    // someone else pushed to feat: GitHub is ahead, and nothing is forced over it
    git(root, 'clone', '-q', '-b', 'feat', 'origin.git', 'other')
    git(join(root, 'other'), '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-q', '--allow-empty', '-m', 'theirs')
    git(join(root, 'other'), 'push', '-q')
    writeFileSync(join(r, 'x.txt'), 'x\n')
    fake.said.length = 0
    await shipAndWatch('c1')
    expect(fake.said.at(-1)).toMatch(/^Nothing pushed\. GitHub has 1 commit\(s\) on feat/)
    expect(git(r, 'status', '--porcelain')).toBe('?? x.txt') // nothing committed either
    // a branch named like a pull request's number, and one tracking another name
    git(r, 'switch', '-q', '-c', '123')
    await shipAndWatch('c1')
    expect(fake.said.at(-1)).toMatch(/isn’t only a number/)
    git(r, 'switch', '-q', '-c', 'side')
    git(r, 'branch', '-q', '-u', 'origin/feat')
    await shipAndWatch('c1')
    expect(fake.said.at(-1)).toMatch(/^Nothing pushed\. side tracks origin\/feat/)
  })

  it('review again: two agents read what changed since the last round, one card, then this chat fixes', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-review-')))
    const r = join(root, 'work')
    git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
    git(root, 'clone', '-q', 'origin.git', 'work')
    for (const [k, v] of [['user.name', 't'], ['user.email', 't@t']]) git(r, 'config', k, v)
    git(r, 'commit', '-q', '--allow-empty', '-m', 'base')
    git(r, 'push', '-q', 'origin', 'HEAD:main')
    git(r, 'switch', '-q', '-c', 'feat')
    writeFileSync(join(r, 'a.ts'), 'export const a = 1\n')
    git(r, 'add', '.'); git(r, 'commit', '-q', '-m', 'a')
    const first = git(r, 'rev-parse', 'HEAD')
    writeFileSync(join(r, 'b.ts'), 'export const b = 2\n')
    git(r, 'add', '.'); git(r, 'commit', '-q', '-m', 'b')
    fake.crons = [{ id: 'j', prompt: '', recurring: true, createdAt: 0, watch: { pr: 7, url: 'https://github.com/o/r/pull/7', cwd: r, passes: 0, reviewed: first } }]
    fake.reviews = { cl: '```json\n{"findings":[{"file":"b.ts","line":1,"summary":"b is wrong"}]}\n```', cx: '{"findings":[{"file":"b.ts","line":2,"summary":"b again"},{"file":"a.ts","line":1,"summary":"a too"}]}' }
    fake.prompts.length = 0; fake.sent.length = 0; fake.cards.length = 0; fake.updates.length = 0
    const { reviewAgain } = await import('./ship')
    await reviewAgain('c1', [{ accountId: 'cl', model: 'opus', effort: 'high' }, { accountId: 'cx', model: 'gpt', effort: 'high' }], 'high')
    const asked = fake.prompts.filter((p) => p.startsWith('You review'))
    expect(asked).toHaveLength(2)
    expect(asked[0]).toContain('since its last review') // round 2: only what changed since `reviewed`
    expect(asked[0]).toContain('b.ts')
    expect(asked[0]).not.toContain('a.ts')
    expect(fake.cards[0]).toMatchObject({ reviewers: ['Claude', 'Codex'], round: 2, level: 'high', findings: [{ file: 'b.ts', by: ['Claude', 'Codex'] }, { file: 'a.ts', by: ['Codex'] }] })
    expect(fake.sent[0]).toMatch(/^Review · #7 again \(round 2\)\n/)
    expect(fake.sent[0]).toContain('Claude and Codex reviewed')
    expect(fake.updates.at(-1).crons[0].watch).toMatchObject({ reviewed: git(r, 'rev-parse', 'HEAD'), rounds: 2, fresh: true, passes: 0 })
  })
})
