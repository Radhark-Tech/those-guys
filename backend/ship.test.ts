import { describe, it, expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Task } from './chats'

// a real repo with a real (bare) origin; the chat, the drafting agent and gh are faked
const fake = vi.hoisted(() => ({ answers: [] as (string | null)[], said: [] as string[], asked: [] as string[], drafts: [] as object[], prompts: [] as string[], gh: [] as string[][], cwd: '', merged: false, was: '', reviews: {} as Record<string, string>, crons: undefined as any, cards: [] as any[], sent: [] as string[], updates: [] as any[] }))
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
      const field = args[0] === 'repo' && args[args.indexOf('--json') + 1]
      if (field === 'isFork' || field === 'visibility') return Promise.resolve({ stdout: field === 'isFork' ? 'false\n' : 'PRIVATE\n', stderr: '' })
      fake.gh.push(args)
      if (args[1] === 'create') return Promise.resolve({ stdout: 'https://github.com/o/r/pull/7\n', stderr: '' })
      if (args[1] === 'view' && fake.was && String(args.at(-1)).includes('headRefOid')) return Promise.resolve({ stdout: JSON.stringify({ number: 5, state: 'MERGED', headRefOid: fake.was }), stderr: '' })
      const opened = fake.gh.some((a) => a[1] === 'create')
      return args[1] === 'view' && opened && !fake.merged ? Promise.resolve({ stdout: JSON.stringify({ number: 7, title: 'Add the b file', url: 'u', state: 'OPEN' }), stderr: '' }) : Promise.reject(new Error('no pull requests found'))
    },
  }
})
vi.mock('./sessionLoops', async (orig) => ({ ...(await orig<typeof import('./sessionLoops')>()), watch: () => {} }))
vi.mock('./chats', () => ({ untrustedIn: () => false,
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
import { goHome, shipAndWatch, mergeFindings, parseDraft, parseFindings, reviewerNames, reviewerOf, sameRepo, shipArgs } from './ship'

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env }).toString().trim()

describe('ship', () => {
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

  it('/ship on a branch whose pull request is merged: asks, then ships only what came after from a new branch off the base', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tg-shipmerged-')))
    const r = (fake.cwd = join(root, 'work'))
    git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git')
    git(root, 'clone', '-q', 'origin.git', 'work')
    for (const [k, v] of [['user.name', 't'], ['user.email', 't@t']]) git(r, 'config', k, v)
    git(r, 'commit', '-q', '--allow-empty', '-m', 'one')
    git(r, 'push', '-q', 'origin', 'HEAD:main')
    git(r, 'switch', '-q', '-c', 'feat')
    writeFileSync(join(r, 'a.txt'), 'a\n')
    git(r, 'add', '.'); git(r, 'commit', '-q', '-m', 'a')
    git(r, 'push', '-q', '-u', 'origin', 'feat')
    fake.was = git(r, 'rev-parse', 'HEAD')
    // squash-merged on GitHub: main has a's change in a commit of its own
    git(root, 'clone', '-q', 'origin.git', 'other')
    writeFileSync(join(root, 'other', 'a.txt'), 'a\n')
    git(join(root, 'other'), 'add', '.')
    git(join(root, 'other'), '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-q', '-m', 'a (#5)')
    git(join(root, 'other'), 'push', '-q')
    try {
      // nothing since the merge: told so, nothing asked or opened
      fake.asked.length = 0; fake.gh.length = 0
      await shipAndWatch('c1')
      expect(fake.said.at(-1)).toMatch(/^#5, this branch’s pull request, is merged already, and nothing here came after it/)
      expect(fake.asked).toEqual([])
      // a change since: declined, nothing happens
      writeFileSync(join(r, 'b.txt'), 'b\n')
      await shipAndWatch('c1')
      expect(fake.asked).toEqual(['#5, this branch’s pull request, is merged already. Open a new one with what changed since?'])
      expect(fake.said.at(-1)).toBe('Not shipped.')
      expect(git(r, 'branch', '--show-current')).toBe('feat')
      // accepted: a new branch off main holding only the new commit
      fake.drafts.push({ pr_name: 'Add b', commit_message: 'feat: b', pr_body: 'Adds b.' })
      fake.answers.push('New branch and pull request')
      fake.prompts.length = 0
      await shipAndWatch('c1')
      expect(fake.prompts[0]).toContain('b.txt')
      expect(fake.prompts[0]).not.toContain('a.txt') // the merged change isn't drafted again
      expect(git(r, 'branch', '--show-current')).toBe('ship/add-b')
      expect(git(r, 'log', '--format=%s', 'origin/main..HEAD')).toBe('feat: b')
      expect(git(r, 'rev-parse', 'HEAD')).toBe(git(root, '--git-dir=origin.git', 'rev-parse', 'ship/add-b'))
      expect(git(r, 'rev-parse', 'feat')).toBe(fake.was) // feat left as it was
      expect(fake.gh.find((a) => a[1] === 'create')).toEqual(['pr', 'create', '--base', 'main', '--head', 'ship/add-b', '--title', 'Add b', '--body', 'Adds b.'])
      // once it's merged, the card's way back: the base branch, pulled
      await goHome('c1', 'main')
      expect(git(r, 'branch', '--show-current')).toBe('main')
      expect(git(r, 'rev-parse', 'HEAD')).toBe(git(root, '--git-dir=origin.git', 'rev-parse', 'main'))
      expect(fake.said.at(-1)).toBe('Back on main, up to date with origin.')
    } finally {
      fake.was = ''
    }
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
