import { describe, expect, it, vi } from 'vitest'

vi.mock('./sync', () => ({ gh: async () => '3' }))
vi.mock('./tasks', () => ({ listTasks: () => [], trackerConnected: () => false, trackerIssue: async () => null }))
vi.mock('./meetings', () => ({ listMeetings: () => [], getMeeting: () => null }))
vi.mock('./history', () => ({ branchSessions: async () => [] }))

const { diffLines, facts, ticketKeys, contextMarkdown } = await import('./prcontext')

const diff = [
  'diff --git a/src/billing/refunds.py b/src/billing/refunds.py',
  '--- a/src/billing/refunds.py',
  '+++ b/src/billing/refunds.py',
  '@@ -10,2 +10,4 @@ def refund():',
  ' a = 1',
  '+    print(invoice)',
  '+    key = "sk_' + 'live_abcdefghijklmnopqrstuvwx"', // split so secret scanners don't flag this file
  '+    # TODO: split per niche',
  'diff --git a/tests/test_refunds.py b/tests/test_refunds.py',
  '--- a/tests/test_refunds.py',
  '+++ b/tests/test_refunds.py',
  '@@ -1,3 +1,2 @@',
  '-    assert refund.amount == 30',
  '-    assert refund.ok',
  '+    assert refund.amount',
  'diff --git a/infra/main.tf b/infra/main.tf',
  '--- a/infra/main.tf',
  '+++ b/infra/main.tf',
  '@@ -1 +1,2 @@',
  ' x',
  '+  cidr_blocks = ["0.0.0.0/0"]',
].join('\n')

describe('prcontext', () => {
  it('finds ticket keys in the branch (as a task writes it), title and commits, not version names', () => {
    expect(ticketKeys({ head: 'feat/bill-212-split-refunds', title: 'UTF-8 names, see ABC-7', body: 'CVE-2021-23337', commits: [{ sha: 'x', title: 'BILL-212 again', author: '', at: 0 }] })).toEqual(['BILL-212', 'ABC-7'])
  })
  it("numbers the diff's added lines in the new file", () => {
    const { added, removed } = diffLines(diff)
    expect(added.find((a) => a.text.includes('print'))).toMatchObject({ file: 'src/billing/refunds.py', line: 11 })
    expect(removed).toHaveLength(2)
  })
  it('finds what the PR touches, its leftovers and its holes without an agent', async () => {
    const d = { repo: 'acme/app', additions: 300, deletions: 200, checks: [{ name: 'ci', state: 'fail' as const }], files: [{ path: 'src/billing/refunds.py', additions: 3, deletions: 0 }, { path: 'tests/test_refunds.py', additions: 1, deletions: 2 }, { path: 'infra/main.tf', additions: 1, deletions: 0 }] }
    const f = await facts(d as never, diff, undefined)
    expect(f.risk.map((r) => r.kind)).toEqual(['sensitive', 'sensitive', 'size', 'ci']) // money and infra; refunds.py has its test
    expect(f.slop.map((s) => s.kind)).toEqual(['debug', 'todo', 'weakened'])
    expect(f.secrets).toEqual([expect.objectContaining({ text: 'Stripe live key in an added line', ours: true })])
    expect(f.patterns.map((p) => p.text)).toEqual(['Open to the whole internet (0.0.0.0/0)'])
    expect(f.alerts).toBe(3)
  })
  it('writes the context the agent reads, sources by id, nothing when there is none', () => {
    expect(contextMarkdown([])).toBe('')
    const md = contextMarkdown([{ id: 'jira:BILL-212', kind: 'jira', title: 'BILL-212 · Checkout', why: 'key in the branch', on: true, text: 'Refund each one' }, { id: 'meeting:x', kind: 'meeting', title: 'Sync', why: '', on: false, text: 'off' }])
    expect(md).toContain('## [jira:BILL-212] Jira issue: BILL-212 · Checkout\nRefund each one')
    expect(md).not.toContain('Sync')
  })
})
