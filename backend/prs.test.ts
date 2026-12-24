import { describe, it, expect, vi, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fake = vi.hoisted(() => ({ home: '/nowhere', prefs: {} as Record<string, unknown>, rule: '', chats: [] as { id: string; projectId: string; cwd?: string; pr?: { repo: string; number: number } }[], logs: {} as Record<string, { t: string; text?: string }[]> }))
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => fake.home }))
vi.mock('../sidecar/host', () => ({ desktop: {} }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => (id === 'a' ? { id, provider: 'claude', label: 'a' } : id === 'agy' ? { id, provider: 'antigravity', label: 'default' } : undefined) }))
vi.mock('./agents/models', () => ({ resolveModel: (_a: unknown, id: string) => ({ model: id }) }))
vi.mock('./agents/claude', () => ({ runClaude: vi.fn() }))
vi.mock('./agents/codex', () => ({ runCodex: vi.fn() }))
vi.mock('./chats', () => ({ cheapOnce: async () => fake.rule, send: () => {}, createChat: vi.fn(), sendSafe: vi.fn(), isBusy: (id: string) => id === 'busy', allChats: () => fake.chats, logOf: (id: string) => fake.logs[id] ?? [] }))
vi.mock('./look', () => ({ getPrefs: () => fake.prefs }))
const gh = vi.hoisted(() => vi.fn())
vi.mock('./sync', () => ({ gh, ghRaw: gh }))
vi.mock('./log', () => ({ log: () => {} }))
import { execIn } from './platform'
import { runClaude } from './agents/claude'
import { searchWords } from '../shared/types'
import { parseDiff } from '../src/review/diff'
import { askChat, base, buildGuide, buildReview, checkOf, discussion, checkout, cleanup, getDiff, getPr, getState, guidePrompt, setInstructions, getMemory, getRepoLang, setRepoLang, setMemory, reviewPrompt, againstRules, mark, mergePrs, withSizes, parseGuide, parseSuggestions, repoBatches, projectFor, setProjects, submitReview, sweep, testChat, testPrompt, passedSteps, testEnded, waiting } from './prs'

const found = (repo: string, number: number, updatedAt: string) => ({ number, title: `t${number}`, repository: { nameWithOwner: repo }, author: { login: 'ana' }, updatedAt, url: '', isDraft: false })

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'prs-'))
  fake.home = root
  return () => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

describe('prs', () => {
  it('only takes owner/repo and a positive number for paths', () => {
    expect(base('acme/portal', 3)).toMatch(/reviews[\\/]acme[\\/]portal[\\/]pr-3$/)
    for (const [repo, n] of [['../x', 1], ['acme/..', 1], ['acme', 1], ['a/b/c', 1], ['acme/portal', 0], ['acme/portal', 1.5]] as const) expect(() => base(repo, n)).toThrow()
  })
  it('adds each PR its size and checks from one GraphQL ask, and keeps the list as it was when GitHub fails', async () => {
    const prs = mergePrs([], [], [{ ...found('a/x', 1, '2026-10-01T00:00:00Z'), id: 'P1' }, { ...found('a/x', 2, '2026-10-02T00:00:00Z'), id: 'P2' }])
    gh.mockResolvedValueOnce(JSON.stringify({ data: { viewer: { login: 'me' }, nodes: [
      { number: 1, repository: { nameWithOwner: 'a/x' }, additions: 10, deletions: 2, changedFiles: 3, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
        latestReviews: { nodes: [{ author: { login: 'other' }, submittedAt: '2026-10-03T00:00:00Z' }, { author: { login: 'me' }, submittedAt: '2026-10-04T00:00:00Z' }] } },
      { number: 2, repository: { nameWithOwner: 'a/x' }, additions: 1, deletions: 0, changedFiles: 1, commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, latestReviews: { nodes: [{ author: { login: 'other' }, submittedAt: '2026-10-03T00:00:00Z' }] } },
    ] } }))
    const out = await withSizes(prs, [{ ...found('a/x', 1, ''), id: 'P1' }, { ...found('a/x', 2, ''), id: 'P2' }])
    expect(gh.mock.lastCall).toEqual(expect.arrayContaining(['api', 'graphql', 'ids[]=P1', 'ids[]=P2']))
    expect(out.find((p) => p.number === 1)).toMatchObject({ size: { add: 10, del: 2, files: 3 }, checks: 'fail', reviewedAt: Date.parse('2026-10-04T00:00:00Z') })
    expect(out.find((p) => p.number === 2)?.checks).toBeUndefined() // no checks at all
    expect(out.find((p) => p.number === 2)?.reviewedAt).toBeUndefined() // only someone else reviewed it
    gh.mockRejectedValueOnce(new Error('rate limited'))
    expect(await withSizes(prs, [{ ...found('a/x', 1, ''), id: 'P1' }])).toEqual(prs)
  })
  it('merges the two searches, flagging both roles, newest first', () => {
    const prs = mergePrs([found('a/x', 1, '2026-10-01T00:00:00Z'), found('a/x', 2, '2026-10-03T00:00:00Z')], [found('a/x', 1, '2026-10-01T00:00:00Z'), found('b/y', 9, '2026-10-02T00:00:00Z')])
    expect(prs.map((p) => [p.repo, p.number, p.reviewer, p.assignee])).toEqual([['a/x', 2, true, false], ['b/y', 9, false, true], ['a/x', 1, true, true]])
  })
  it('reads check runs and commit statuses', () => {
    expect([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }, { conclusion: 'FAILURE' }, { state: 'PENDING', context: 'ci' }, { conclusion: 'SKIPPED' }].map((c) => checkOf(c).state)).toEqual(['pass', 'pending', 'fail', 'pending', 'pass'])
  })
  it('matches a PR to the open project with that remote, SSH aliases too', async () => {
    setProjects(() => [{ id: 'p1', path: '/a', name: 'a', color: '', remote: 'github-work/acme/portal' }, { id: 'p2', path: '/b', name: 'b', color: '', remote: 'github.com/acme/other', closed: true }])
    expect((await projectFor('Acme/Portal'))?.id).toBe('p1')
    expect(await projectFor('acme/other')).toBeUndefined()
  })
  it("filters with GitHub's search: words for gh, repos packed under the query limit", () => {
    expect(searchWords('is:pr -author:dependabot[bot]  label:"needs review" draft:false')).toEqual(['is:pr', '-author:dependabot[bot]', 'label:"needs review"', 'draft:false'])
    expect(searchWords('  ')).toEqual([])
    expect(repoBatches(['a/aaaa', 'b/bbbb', 'c/cccc'], 25)).toEqual([['a/aaaa', 'b/bbbb'], ['c/cccc']])
    expect(repoBatches([], 25)).toEqual([])
    const f = { number: 1, title: 't', repository: { nameWithOwner: 'a/x' }, author: { login: 'me' }, updatedAt: '2026-01-01T00:00:00Z', url: '', isDraft: false }
    expect(mergePrs([], [], [f])[0]).toMatchObject({ repo: 'a/x', reviewer: false, assignee: false })
  })
  it("reads the review's comments block by block, skipping a broken one and repeats", () => {
    const reply = 'One:\n```json\n{"file":"a.ts","line":"4","priority":"P1","title":"Cap retries","body":"b","rule":2}\n```\n```json\n{"file":"a.ts","line":\n```\n```json\n[{"file":"a.ts","line":9,"title":"Cap retries","body":"again"},{"file":"b.ts","line":1,"title":"T","body":"x","rule":7}]\n```\nDone: 2 comments.'
    expect(parseSuggestions(reply)).toEqual([
      { path: 'a.ts', line: 4, priority: 1, title: 'Cap retries', body: 'b' },
      { path: 'b.ts', line: 1, title: 'T', body: 'x' },
    ])
  })
  it('drops an accepted or dismissed suggestion and remembers it', () => {
    const s = { sha: 'a'.repeat(40), at: 1, model: { accountId: 'x', model: 'm', effort: 'high' }, list: [{ path: 'a.ts', line: 4, title: 'A', body: 'b' }, { path: 'a.ts', line: 5, title: 'B', body: 'c' }] }
    mkdirSync(join(fake.home, 'those-guys', 'reviews', 'acme', 'app'), { recursive: true })
    writeFileSync(base('acme/app', 77) + '.json', JSON.stringify({ done: {}, notes: {}, suggested: s }))
    const after = mark('acme/app', 77, { drop: ['a.ts — A'] })
    expect(after.suggested?.list.map((x) => x.title)).toEqual(['B'])
    expect(after.dropped).toEqual(['a.ts — A'])
  })
  it('remembers only comments dismissed with a reason, per repo, and teaches its next review', () => {
    mark('acme/app', 1, { learn: [{ kind: 'kept', title: 'Cap retries', body: 'b' }, { kind: 'dismissed', title: 'Rename x', body: 'c' }, { kind: 'dismissed', title: 'Validate id', body: 'd', why: 'the API does' }] })
    expect(getMemory('acme/app').list.map((x) => x.title)).toEqual(['Validate id'])
    expect(getMemory('acme/other')).toEqual({ on: true, list: [] })
    setMemory('acme/other', { on: false, list: [] }) // off: nothing learned
    mark('acme/other', 1, { learn: [{ kind: 'dismissed', title: 'T', body: 'b', why: 'w' }] })
    expect(getMemory('acme/other').list).toEqual([])
    const d = { number: 1, title: 't', body: '', repo: 'acme/app', head: 'h', base: 'main', headSha: 's', files: [], comments: [], commits: [] } as any
    expect(reviewPrompt(d, '/x.diff', '/w', [], undefined, [], getMemory('acme/app').list)).toContain('R1. they dismissed "Validate id" (d). Their reason: the API does')
  })
  it('weighs a dismissal with a reason as a rule: gone against once, dismissed again it turns firm and never comes back', () => {
    mark('acme/app', 1, { learn: [{ kind: 'dismissed', title: 'Use if over ternary', body: 'b', why: "ternaries don't matter" }, { kind: 'dismissed', title: 'Rename x', body: 'c' }] })
    const [rule] = getMemory('acme/app').list
    const hint = { kind: 'dismissed' as const, title: 'Rename x', body: 'c', at: 1 }
    const d = { number: 1, title: 't', body: '', repo: 'acme/app', head: 'h', base: 'main', headSha: 's', files: [], comments: [], commits: [] } as any
    const p = reviewPrompt(d, '/x.diff', '/w', [], undefined, [], [rule!, hint!])
    expect(p).toContain(`R1. they dismissed "Use if over ternary" (b). Their reason: ternaries don't matter`)
    expect(p).not.toContain('Rename x') // dismissed without a reason: not a rule, not sent
    const [s] = parseSuggestions('```json\n{"file":"a.py","line":3,"title":"Ternary hides a None","body":"You said...","against":"R1"}\n```')
    expect(againstRules([s!, { path: 'a.py', line: 9, title: 'T', body: 'x', against: 7 }], [rule!])).toEqual([{ ...s, against: rule!.at }, { path: 'a.py', line: 9, title: 'T', body: 'x' }])
    mark('acme/app', 2, { learn: [{ kind: 'dismissed', title: 'Ternary hides a None', body: 'x', why: 'still no', against: rule!.at }] })
    const firm = getMemory('acme/app').list
    expect(firm).toHaveLength(1)
    expect(firm[0]).toMatchObject({ firm: true, why: "ternaries don't matter / still no" })
    expect(againstRules([{ ...s!, against: 1 }], [firm[0]!])).toEqual([])
    expect(reviewPrompt(d, '/x.diff', '/w', [], undefined, [], firm)).toContain('R1. Firm, never raise this, no exception:')
    expect(guidePrompt({ ...d, author: 'a', url: '', draft: false, createdAt: 0, additions: 0, deletions: 0, checks: [] }, '/x.diff', '/w', [], undefined, firm)).toContain(`- They dismissed "Use if over ternary" (b). Their reason: ternaries don't matter / still no`)
  })
  it('generalises a rule with the cheapest model, sends it with the reason and redoes it when the reason grows', async () => {
    fake.rule = 'Never repeat a suggestion already made.'
    mark('acme/app', 1, { learn: [{ kind: 'dismissed', title: 'Validate expiry', body: 'b', why: 'already suggested' }] })
    await vi.waitFor(() => expect(getMemory('acme/app').list[0]!.rule).toBe('Never repeat a suggestion already made.'))
    const d = { number: 1, title: 't', body: '', repo: 'acme/app', head: 'h', base: 'main', headSha: 's', files: [], comments: [], commits: [] } as any
    expect(reviewPrompt(d, '/x.diff', '/w', [], undefined, [], getMemory('acme/app').list)).toContain('R1. Never repeat a suggestion already made. From: they dismissed "Validate expiry" (b). Their reason: already suggested')
    fake.rule = 'Never raise expiry checks.'
    mark('acme/app', 2, { learn: [{ kind: 'dismissed', title: 'x', body: 'x', why: 'no', against: getMemory('acme/app').list[0]!.at }] })
    await vi.waitFor(() => expect(getMemory('acme/app').list[0]).toMatchObject({ firm: true, rule: 'Never raise expiry checks.' }))
    fake.rule = ''
  })
  it('takes the last JSON block as the guide, with the commit it was written for', () => {
    const g = parseGuide('Here:\n```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":["a.ts"]}],"tests":{"manual":[],"agent":"run"}}\n```', 'sha1')
    expect(g).toMatchObject({ headSha: 'sha1', overview: 'o', steps: [{ title: 'A', checks: [] }] })
    expect(parseGuide('```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":[],"checks":[{"claim":"c","file":"a.ts","priority":"P1"},{"claim":"d","file":"a.ts","priority":null}]}],"tests":{"manual":[],"agent":"a"}}\n```', 's').steps[0]!.checks.map((c) => c.priority)).toEqual([1, undefined])
    expect(() => parseGuide('no json here', 's')).toThrow(/no json here/)
    // the slip seen live, twice: "agent" closed out of "tests", then a stray brace
    expect(parseGuide('```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":[]}],"tests":{"manual":[]},"agent":"a"}}\n```', 's').tests.agent).toBe('a')
    expect(() => parseGuide('```json\n{"overview":"o","steps":[{"text":["x"],"files":[]}],"tests":{"manual":[],"agent":""}}\n```', 's')).toThrow()
  })
  it('checks out each PR at its own commit concurrently and only cleans up idle, unchanged checkouts', async () => {
    const { dirs } = await fixture([1, 2, 3, 4])
    expect(dirs.map((d) => readFileSync(join(d, 'f'), 'utf8'))).toEqual(['1', '2', '3', '4'])
    writeFileSync(join(dirs[0], 'f'), 'my edit')
    await expect(cleanup('acme/app', 1)).rejects.toThrow()
    expect(readFileSync(join(dirs[0], 'f'), 'utf8')).toBe('my edit')
    writeFileSync(join(dirs[1], 'new.txt'), 'new file')
    await expect(cleanup('acme/app', 2)).rejects.toThrow()
    expect(existsSync(join(dirs[1], 'new.txt'))).toBe(true)
    fake.chats = [{ id: 'busy', projectId: 'p', cwd: dirs[2] }]
    await expect(cleanup('acme/app', 3)).rejects.toThrow(/working/i)
    fake.chats = []
    expect(existsSync(dirs[2])).toBe(true)
    await cleanup('acme/app', 4)
    expect(existsSync(dirs[3])).toBe(false)
  }, 30_000)
  it('sweeps the checkouts of merged or closed PRs, keeping open ones and any with work in it', async () => {
    const { dirs } = await fixture([1, 2, 3, 4])
    writeFileSync(join(dirs[2], 'f'), 'my edit')
    gh.mockReset()
    gh.mockImplementation(async (...a: string[]) => JSON.stringify({ state: a[2] === '1' ? 'OPEN' : a[2] === '4' ? 'CLOSED' : 'MERGED' }))
    await sweep()
    expect(dirs.map((d) => existsSync(d))).toEqual([true, false, true, false])
    gh.mockReset()
  }, 30_000)
  it("won't start a second test while the last one still runs", async () => {
    setProjects(() => [{ id: 'p', path: fake.home, name: 'proj', color: '', remote: 'github.com/acme/app' }])
    mkdirSync(join(fake.home, 'those-guys', 'reviews', 'acme', 'app'), { recursive: true })
    fake.chats = [{ id: 'busy', projectId: 'p', cwd: base('acme/app', 7) }]
    await expect(testChat('acme/app', 7, { accountId: 'a', model: 'm', effort: 'high' })).rejects.toThrow(/working/i)
    fake.chats = []
  })
  it('says which commit is checked out, also when the PR has moved on', async () => {
    const { dirs, push, git } = await fixture([1])
    gh.mockReset()
    const was = git(dirs[0], 'rev-parse', 'HEAD')
    const now = push(1, 'newer')
    gh.mockResolvedValueOnce(JSON.stringify({ title: 't', author: { login: 'a' }, url: '', body: '', baseRefName: 'main', headRefName: 'pr1', headRefOid: now, additions: 1, deletions: 0, files: [], statusCheckRollup: [] }))
    gh.mockResolvedValueOnce('{"id":5,"path":"f","line":2,"side":"LEFT","body":"hm","author":"bo","at":"2026-10-01T00:00:00Z"}\n') // its line comments, one per line
    const d = await getPr('acme/app', 1)
    expect([d.checkout, d.checkoutSha, d.headSha]).toEqual([dirs[0], was, now])
    expect(d.comments).toEqual([{ id: 5, path: 'f', line: 2, side: 'LEFT', body: 'hm', author: 'bo', at: Date.parse('2026-10-01T00:00:00Z') }])
  }, 30_000)
  it("checks a PR out without running its hooks, or a program its config names", async () => {
    const { push, proj, git } = await fixture([])
    const src = proj.replace(/proj$/, 'src')
    push(3, 'three', 'main')
    const ran = join(proj, '..', 'ran')
    mkdirSync(join(src, '.githooks'), { recursive: true })
    for (const h of ['post-checkout', 'post-index-change']) writeFileSync(join(src, '.githooks', h), `#!/bin/sh\necho ${h} >> ${ran}\n`, { mode: 0o755 })
    git(src, 'add', '-A'); git(src, 'commit', '-qm', 'hooks'); git(src, 'update-ref', 'refs/pull/3/head', 'HEAD')
    git(proj, 'config', 'core.hooksPath', '.githooks') // husky's way: hooks kept in the repo
    writeFileSync(join(proj, '..', 'fsm'), `#!/bin/sh\necho fsmonitor >> ${ran}\n`, { mode: 0o755 })
    git(proj, 'config', 'core.fsmonitor', join(proj, '..', 'fsm'))
    rmSync(ran, { force: true })
    const dir = await checkout('acme/app', 3)
    push(3, 'three again')
    await checkout('acme/app', 3)
    await execIn('git', ['status', '--porcelain'], { cwd: dir })
    expect(existsSync(join(dir, '.githooks/post-checkout'))).toBe(true)
    expect(existsSync(ran)).toBe(false)
  }, 30_000)
  it("won't switch the project's branch under an agent working there (branch mode)", async () => {
    const { proj, git } = await fixture([])
    const was = git(proj, 'rev-parse', 'HEAD')
    fake.prefs = { reviewCheckout: 'branch' }
    fake.chats = [{ id: 'busy', projectId: 'p' }]
    try {
      await expect(checkout('acme/app', 2)).rejects.toThrow(/working/i)
      expect(git(proj, 'rev-parse', 'HEAD')).toBe(was)
    } finally {
      fake.prefs = {}
      fake.chats = []
    }
  }, 30_000)
  it('writes the guide for the commit it read, also when a push lands meanwhile', async () => {
    const { dirs, push, git } = await fixture([1])
    let head = git(dirs[0], 'rev-parse', 'HEAD')
    let pushed = false
    gh.mockReset()
    gh.mockImplementation(async (...a: string[]) => {
      if (a[1] === 'diff') return 'diff --git a/f b/f'
      if (!pushed) (pushed = true), (head = push(1, 'newer')) // right after the checkout
      return JSON.stringify({ title: 't', author: { login: 'a' }, url: '', body: '', baseRefName: 'main', headRefName: 'pr1', headRefOid: head, additions: 1, deletions: 0, files: [], statusCheckRollup: [] })
    })
    let prompt = ''
    vi.mocked(runClaude).mockImplementation(async (o) => ((prompt = o.prompt), o.emit({ t: 'text', text: '```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":[]}],"tests":{"manual":[],"agent":"a"}}\n```' })))
    setInstructions('acme/app', [{ text: 'Skip src/gen', on: true }, { text: 'Off one', on: false }])
    const g = await buildGuide('acme/app', 1, { accountId: 'a', model: 'm', effort: 'high' }, ' Check the\nmigration ')
    expect(readFileSync(join(dirs[0], 'f'), 'utf8')).toBe('newer')
    expect(g.headSha).toBe(git(dirs[0], 'rev-parse', 'HEAD'))
    expect(prompt).toMatch(/custom instructions[^\n]*\n- Skip src\/gen\n- Check the migration\n/)
    expect(prompt).not.toContain('Off one')
  }, 30_000)
  it("hands the guide's agent everything said on the PR: conversation, reviews and line threads, outdated too", async () => {
    gh.mockReset()
    gh.mockImplementation(async (...a: string[]) => {
      const url = a[2]!
      if (url.endsWith('/issues/1/comments')) return '{"who":"ana","bot":false,"at":"2026-10-02T00:00:00Z","body":"Why a new table?"}\n'
      if (url.endsWith('/reviews')) return '{"who":"chatgpt-codex-connector","bot":true,"at":"2026-10-01T00:00:00Z","body":"Codex Review","state":"COMMENTED"}\n'
      return ['{"who":"chatgpt-codex-connector","bot":true,"at":"2026-10-01T00:00:00Z","body":"P1 purchase ID twice","id":7,"reply":null,"path":"a.py","line":null,"was":824}',
        '{"who":"bo","bot":false,"at":"2026-10-03T00:00:00Z","body":"Fixed","id":8,"reply":7,"path":"a.py","line":null,"was":824}'].join('\n')
    })
    const md = await discussion('acme/app', 1)
    expect(md).toMatch(/### @chatgpt-codex-connector \(bot\), 2026-10-01, review: commented\nCodex Review\n\n### @ana, 2026-10-02\nWhy a new table\?/)
    expect(md).toMatch(/### On a\.py:824 \(outdated[^\n]*\n\n@chatgpt-codex-connector \(bot\), 2026-10-01:\nP1 purchase ID twice\n\n@bo, 2026-10-03:\nFixed/)
    gh.mockResolvedValue('')
    expect(await discussion('acme/app', 1)).toBe('')
    const d = { repo: 'a/x', number: 1, title: 't', author: 'a', head: 'h', base: 'm', additions: 0, deletions: 0, files: [], body: '' } as unknown as Parameters<typeof guidePrompt>[0]
    expect(guidePrompt(d, '/r/pr-1.diff', '/c', [], '/r/pr-1.comments.md')).toMatch(/pr-1\.comments\.md[^\n]*Raised by @ana/)
    expect(guidePrompt(d, '/r/pr-1.diff', '/c')).not.toMatch(/comments\.md/)
    // the ticket, meetings and sessions beside it, cited by id; none: the PR's own words
    expect(guidePrompt(d, '/r/pr-1.diff', '/c', [], undefined, [], '/r/pr-1.context.md')).toMatch(/pr-1\.context\.md[^\n]*cite a source by its id/)
    expect(guidePrompt(d, '/r/pr-1.diff', '/c')).toMatch(/No ticket, meeting or session is linked/)
    expect(guidePrompt(d, '/r/pr-1.diff', '/c')).toMatch(/"asks"[\s\S]*"extra"[\s\S]*"slop"[\s\S]*"security"/)
    expect(guidePrompt(d, '/r/pr-1.diff', '/c')).not.toMatch(/"flow"/)
    expect(reviewPrompt(d, '/r/pr-1.diff', '/c', [], undefined, [], [], '/r/pr-1.context.md')).toMatch(/"ctx"[^\n]*never mention sessions or meetings/)
  })
  it('tests alone with a report, or together waiting for the user; both keep evidence for the PR', () => {
    const d = { number: 12, title: 't', repo: 'a/x', head: 'h', base: 'main', body: '' } as Parameters<typeof testPrompt>[0]
    const g = { headSha: 's', overview: 'o', steps: [], tests: { manual: ['sign in'], agent: 'run it' } }
    const alone = testPrompt(d, g, 'alone'), together = testPrompt(d, g, 'together')
    for (const p of [alone, together]) expect(p).toMatch(/pr-12-test\/[\s\S]*Ask the user before mocking/)
    expect(alone).toMatch(/run it[\s\S]*1\. sign in[\s\S]*table/)
    expect(together).toMatch(/wait for the user[\s\S]*1\. sign in/)
    expect(together).not.toMatch(/run it/)
  })
  it("gives the test the guide's context and reads back which hand steps passed", () => {
    const d = { number: 12, title: 't', repo: 'a/x', head: 'h', base: 'main', body: '' } as Parameters<typeof testPrompt>[0]
    const bug = { title: 'Leaks', claim: 'the token shows', file: 'a.ts', line: 3, priority: 1 }, gone = { ...bug, title: 'Old', file: 'b.ts' }
    const g = { headSha: 's', purpose: 'Sign in faster', overview: 'o', steps: [{ title: 'Auth', text: [], files: ['a.ts'], checks: [bug, gone] }], tests: { manual: ['sign in', 'sign out'], agent: 'run it' } }
    const alone = testPrompt(d, g, 'alone', ['b.ts — Old'])
    expect(alone).toMatch(/Intent: Sign in faster[\s\S]*- Auth \(a\.ts\)[\s\S]*P1 Leaks: the token shows \(a\.ts:3\)[\s\S]*PASSED: 1, 3/)
    expect(alone).not.toMatch(/Old/)
    expect(testPrompt(d, g, 'together')).toMatch(/Intent: Sign in faster/)
    expect(passedSteps('| 1 | ok |\nPASSED: 1, 3, 3, 9\n', 3)).toEqual([1, 3])
    expect(passedSteps('**PASSED:** 2', 3)).toEqual([2])
    expect(passedSteps('PASSED: none', 3)).toEqual([])
    expect(passedSteps('PASSED: 1, 3 (2 needs credentials)', 3)).toEqual([]) // not exactly the line: nothing ticked
    expect(passedSteps('Passed: 2 checks', 3)).toEqual([])
    expect(passedSteps('PASSED: 1\nthen a note', 3)).toEqual([]) // not the last line
  })
  it('ticks the hand steps an alone test passed, on the plan it was given, from the turn that just ended', () => {
    mkdirSync(join(fake.home, 'those-guys', 'reviews', 'acme', 'app'), { recursive: true })
    const manual = ['a', 'b', 'c']
    const put = (x: object) => writeFileSync(base('acme/app', 5) + '.json', JSON.stringify({ done: {}, notes: {}, guide: { headSha: 's', overview: 'o', steps: [], tests: { manual, agent: 'x' } }, testChatId: 'c1', ...x }))
    fake.chats = [{ id: 'c1', projectId: 'p', pr: { repo: 'acme/app', number: 5 } }]
    fake.logs.c1 = [{ t: 'user', text: 'go' }, { t: 'text', text: 'report\nPASSED: 1, 3' }]
    put({ testSteps: manual })
    testEnded('c1')
    expect(getState('acme/app', 5).done).toEqual({ t0: true, t2: true })
    put({}) // together: no plan given
    testEnded('c1')
    expect(getState('acme/app', 5).done).toEqual({})
    put({ testSteps: ['old'] }) // the guide was rewritten since
    testEnded('c1')
    expect(getState('acme/app', 5).done).toEqual({})
    put({ testSteps: manual })
    fake.logs.c1.push({ t: 'user', text: 'and now?' }) // a follow-up whose turn wrote no text
    testEnded('c1')
    expect(getState('acme/app', 5).done).toEqual({})
  })
  it('gives a reply that is no guide one more turn in its session to fix it', async () => {
    const { dirs, git } = await fixture([1])
    const head = git(dirs[0], 'rev-parse', 'HEAD')
    gh.mockReset()
    gh.mockImplementation(async (...a: string[]) => (a[1] === 'diff' ? 'diff --git a/f b/f'
      : JSON.stringify({ title: 't', author: { login: 'a' }, url: '', body: '', baseRefName: 'main', headRefName: 'pr1', headRefOid: head, additions: 1, deletions: 0, files: [], statusCheckRollup: [] })))
    const asked: { resume?: string; prompt: string }[] = []
    vi.mocked(runClaude).mockReset().mockImplementation(async (o) => {
      asked.push(o)
      o.onSession('s1')
      o.emit({ t: 'text', text: o.resume ? '```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":[]}],"tests":{"manual":[],"agent":"a"}}\n```' : '```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":[]}],"tests":{"manual":[]}\n```' })
    })
    expect((await buildGuide('acme/app', 1, { accountId: 'a', model: 'm', effort: 'high' })).tests.agent).toBe('a')
    expect(asked[1]).toMatchObject({ resume: 's1', prompt: expect.stringMatching(/JSON/) })
    expect(() => parseGuide('```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":[]}],"tests":{"manual":[]}}\n```', 's')).toThrow(/at tests\.agent/)
  }, 30_000)
  it("pins the review to the commit you saw, and won't approve one that moved on", async () => {
    const seen = 'a'.repeat(40)
    gh.mockReset()
    let sent: unknown
    gh.mockImplementation(async (...a: string[]) => {
      if (a[0] === 'pr') return JSON.stringify({ headRefOid: 'b'.repeat(40) })
      if (a.includes('--input')) sent = [a[3], JSON.parse(readFileSync(a[a.indexOf('--input') + 1], 'utf8'))]
      return '{}'
    })
    await expect(submitReview('acme/app', 1, 'approve', '', seen)).rejects.toThrow(/new commits/i)
    expect(gh.mock.calls.some((c) => c[0] === 'api')).toBe(false)
    await submitReview('acme/app', 1, 'comment', 'hm', seen)
    expect(sent).toEqual(['repos/acme/app/pulls/1/reviews', { commit_id: seen, event: 'COMMENT', body: 'hm', comments: [] }])
  })
  it('sends the line comments drafted on that commit with the review, and clears the drafts', async () => {
    const seen = 'a'.repeat(40)
    let sent: unknown
    gh.mockReset()
    gh.mockImplementation(async (...a: string[]) => {
      if (a[0] === 'pr') return JSON.stringify({ headRefOid: seen, title: 'Add login' })
      sent = JSON.parse(readFileSync(a[a.indexOf('--input') + 1], 'utf8'))
      return '{}'
    })
    mark('acme/app', 1, { drafts: [{ path: 'a.ts', line: 3, side: 'RIGHT', body: 'why?', sha: seen, startLine: 1 }, { path: 'a.ts', line: 9, side: 'LEFT', body: 'old', sha: 'c'.repeat(40) }] })
    await expect(submitReview('acme/app', 1, 'request-changes', ' ', 'c'.repeat(39) + 'd')).rejects.toThrow(/write/i) // no body, no drafts on that commit
    await submitReview('acme/app', 1, 'request-changes', ' ', seen)
    expect(sent).toEqual({ commit_id: seen, event: 'REQUEST_CHANGES', comments: [{ path: 'a.ts', line: 3, side: 'RIGHT', body: 'why?', start_line: 1, start_side: 'RIGHT' }] }) // a multi-line one
    expect(getState('acme/app', 1).drafts).toEqual([])
    expect(getMemory('acme/app').list).toEqual([]) // requested changes aren't learned
  })
  it('posts the comments drafted on another commit of the PR on that commit, then the review', async () => {
    const [head, one, lost] = ['a', 'b', 'c'].map((x) => x.repeat(40))
    const calls: string[][] = []
    gh.mockReset()
    gh.mockImplementation(async (...a: string[]) => {
      calls.push(a)
      return a[0] === 'pr' ? JSON.stringify({ headRefOid: head, commits: [{ oid: one }, { oid: head }] }) : '{}'
    })
    mark('acme/app', 1, { drafts: [{ path: 'a.ts', line: 4, side: 'RIGHT', body: 'here', sha: one }, { path: 'a.ts', line: 9, side: 'RIGHT', body: 'gone', sha: lost }] })
    await submitReview('acme/app', 1, 'comment', '', head) // only a comment on a commit: no empty review after it
    expect(calls.filter((a) => a[0] === 'api').map((a) => a.find((x) => x.startsWith('commit_id=')) ?? a[3])).toEqual([`commit_id=${one}`])
    expect(getState('acme/app', 1).drafts).toEqual([])
  })
  it('counts the comments waiting to be sent: drafts, and the agent review until a review goes after it', () => {
    const d = { path: 'a.ts', line: 1, side: 'RIGHT' as const, body: 'x', sha: 's' }
    const suggested = { sha: 's', at: 10, model: { accountId: 'a', model: 'm', effort: 'high' as const }, list: [d, d] as any }
    expect(waiting({ done: {}, notes: {} })).toBe(0)
    expect(waiting({ done: {}, notes: {}, drafts: [d], suggested })).toBe(3)
    expect(waiting({ done: {}, notes: {}, suggested, submitted: { at: 11, event: 'comment' } })).toBe(0)
    expect(waiting({ done: {}, notes: {}, suggested }, 11)).toBe(0) // reviewed on GitHub after it
    expect(waiting({ done: {}, notes: {}, drafts: [d], suggested }, 9)).toBe(3) // before it: still to send
  })
  it("writes the guide in Review's language, else the app's", () => {
    const d = { repo: 'acme/app', number: 1, title: 't', author: 'a', url: '', draft: false, createdAt: 0, comments: [], body: '', base: 'main', head: 'x', headSha: 's', additions: 0, deletions: 0, files: [], checks: [], commits: [] }
    expect(guidePrompt(d, 'd', 'c')).toMatch(/text .* in English/)
    fake.prefs = { ...fake.prefs, reviewLang: 'pt-BR' }
    expect(guidePrompt(d, 'd', 'c')).toMatch(/text .* in Português \(Brasil\)/)
    expect(testPrompt(d, undefined, 'alone')).toContain('Write to the user in Português (Brasil).')
    setRepoLang('acme/app', 'en') // the repo's own wins over Settings'
    expect(guidePrompt(d, 'd', 'c')).toMatch(/text .* in English/)
    expect(getRepoLang('acme/app')).toBe('en')
    setRepoLang('acme/app', 'app')
    expect(getRepoLang('acme/app')).toBeNull()
    expect(guidePrompt(d, 'd', 'c')).toMatch(/text .* in Português \(Brasil\)/)
    fake.prefs = { ...fake.prefs, reviewLang: undefined }
  })
})

/** A project with only an "upstream" remote. Build just the PR refs each test checks out. */
async function fixture(prs: number[]) {
  const root = fake.home
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()
  const src = join(root, 'src')
  mkdirSync(src)
  git(src, 'init', '-q', '-b', 'main')
  git(src, 'commit', '-q', '--allow-empty', '-m', 'base')
  const push = (n: number, text: string, from = `refs/pull/${n}/head`) => {
    git(src, 'checkout', '-q', '--detach', from)
    writeFileSync(join(src, 'f'), text)
    git(src, 'add', 'f')
    git(src, 'commit', '-q', '-m', text)
    git(src, 'update-ref', `refs/pull/${n}/head`, 'HEAD')
    return git(src, 'rev-parse', 'HEAD')
  }
  const proj = join(root, 'proj')
  git(root, 'clone', '-q', '-o', 'upstream', src, proj)
  for (const n of prs) push(n, String(n), 'main')
  git(proj, 'remote', 'set-url', 'upstream', 'git@github.com:acme/app.git')
  git(proj, 'config', `url.${src}.insteadOf`, 'git@github.com:acme/app.git') // fetches go to the local origin
  setProjects(() => [{ id: 'p', path: proj, name: 'proj', color: '', remote: 'github.com/acme/app' }])
  const dirs = await Promise.all(prs.map((n) => checkout('acme/app', n)))
  return { dirs, push, git, proj }
}

describe('repro: review bugs', () => {
  it('#8 branch mode: a local branch ahead of the PR head says so, and stays as it is (no "keeps changing")', async () => {
    const { proj, git } = await fixture([])
    const remote = git(proj, 'rev-parse', 'upstream/main')
    gh.mockReset()
    // gh pr checkout leaves the local branch one unpushed commit ahead of the PR head
    const bin = join(fake.home, 'bin') // a gh that does nothing: `gh pr checkout` leaves the project's local branch as it is
    mkdirSync(bin)
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    fake.prefs = { reviewCheckout: 'branch' }
    git(proj, 'checkout', '-q', '-b', 'pr9', remote)
    git(proj, 'commit', '-q', '--allow-empty', '-m', 'local only')
    const head = git(proj, 'rev-parse', 'HEAD~1')
    gh.mockImplementation(async (...a: string[]) => {
      if (a[1] === 'diff') return 'diff --git a/f b/f'
      return JSON.stringify({ title: 't', author: { login: 'a' }, url: '', body: '', baseRefName: 'main', headRefName: 'pr9', headRefOid: head, additions: 0, deletions: 0, files: [], statusCheckRollup: [] })
    })
    vi.mocked(runClaude).mockImplementation(async (o) => o.emit({ t: 'text', text: '```json\n{"overview":"o","steps":[{"title":"A","text":["x"],"files":[]}],"tests":{"manual":[],"agent":"a"}}\n```' }))
    try {
      await expect(buildGuide('acme/app', 9, { accountId: 'a', model: 'm', effort: 'high' })).rejects.toThrow("pr9 in proj isn't at the PR's latest commit")
      expect(git(proj, 'rev-parse', 'HEAD~1')).toBe(head) // the local commit is still there
    } finally {
      fake.prefs = {}
    }
  }, 30_000)
  it('#9 a project whose origin is a fork still matches the upstream repo', async () => {
    const dir = fake.home
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/me/app'], { cwd: dir })
    execFileSync('git', ['remote', 'add', 'upstream', 'https://github.com/acme/app'], { cwd: dir })
    setProjects(() => [{ id: 'p', path: dir, name: 'a', color: '', remote: 'github.com/me/app' }]) // origin = the fork; upstream = acme/app is only in .git/config
    expect((await projectFor('acme/app'))?.id).toBe('p')
  })
})

describe('a PR over 300 files', () => {
  it('gets its diff from the file list when GitHub won\'t send it whole', async () => {
    const files = [
      { filename: 'src/a.ts', status: 'modified', sha: 'abcdef1234', patch: '@@ -1,2 +1,2 @@\n-old\n+new\n same' },
      { filename: 'src/new.ts', status: 'added', sha: '1234567890', patch: '@@ -0,0 +1 @@\n+x' },
      { filename: 'b.ts', previous_filename: 'a old.ts', status: 'renamed', sha: '99' },
      { filename: 'logo.png', status: 'modified', sha: '42' },
    ]
    gh.mockImplementation(async (...a: string[]) => {
      if (a[0] === 'pr' && a[1] === 'diff') throw new Error('could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of files (300).\nPullRequest.diff too_large')
      if (a[0] === 'api' && a.includes('repos/o/r/pulls/7/files?per_page=100')) return files.map((f) => JSON.stringify(f)).join('\n')
      throw new Error(`unexpected gh ${a.join(' ')}`)
    })
    const diff = await getDiff('o/r', 7)
    expect(parseDiff(diff).map((f) => [f.path, f.from, f.status, f.additions, f.deletions])).toEqual([
      ['src/a.ts', undefined, 'modified', 1, 1],
      ['src/new.ts', undefined, 'added', 1, 0],
      ['b.ts', 'a old.ts', 'renamed', 0, 0],
      ['logo.png', undefined, 'modified', 0, 0],
    ])
    expect(readFileSync(base('o/r', 7) + '.diff', 'utf8')).toBe(diff) // the guide's agent reads the same
    gh.mockReset()
  })
})

describe('repro: PR checkout cleanup', () => {
  it('#3 keeps a checkout whose detached HEAD has commits the PR ref lacks (sweep runs cleanup on its own)', async () => {
    const { dirs: [dir], git } = await fixture([4])
    writeFileSync(join(dir, 'f'), 'my fix')
    git(dir, 'commit', '-q', '-am', 'my fix') // clean tree, but a commit only this detached HEAD has
    const mine = git(dir, 'rev-parse', 'HEAD')
    await expect(cleanup('acme/app', 4)).rejects.toThrow(/commits the PR lacks/)
    expect(existsSync(dir)).toBe(true)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(mine)
  }, 30_000)
})

describe('antigravity guard', () => {
  it('rejects Antigravity accounts for guide, review, test and ask', async () => {
    const m = { accountId: 'agy', model: 'default', effort: 'high' }
    await expect(buildGuide('acme/app', 1, m)).rejects.toThrow(/Antigravity/)
    await expect(buildReview('acme/app', 1, m)).rejects.toThrow(/Antigravity/)
    await expect(testChat('acme/app', 1, m)).rejects.toThrow(/Antigravity/)
    await expect(askChat('acme/app', 1, m)).rejects.toThrow(/Antigravity/)
  })
})
