import { describe, it, expect, vi } from 'vitest'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const fake = vi.hoisted(() => ({ home: '/nowhere' }))
vi.mock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => fake.home }))
vi.mock('../sidecar/host', () => ({ desktop: {} }))
vi.mock('./accounts', () => ({ getAccount: () => undefined, listAccounts: () => [], localAccountId: (id: string) => id }))
vi.mock('./agents/models', () => ({ resolveModel: () => ({}) }))
vi.mock('./agents/claude', () => ({ runClaude: vi.fn() }))
vi.mock('./agents/codex', () => ({ runCodex: vi.fn() }))
vi.mock('./chats', () => ({ send: () => {}, createChat: vi.fn(), sendSafe: vi.fn(), isBusy: () => false, allChats: () => [], chatLogFile: () => '' }))
vi.mock('./look', () => ({ getPrefs: () => ({}), setPrefs: () => {} }))
vi.mock('./workflows', () => ({ home: () => fake.home }))
vi.mock('./store', () => ({ dataDir: () => fake.home, load: (_: string, f: unknown) => f, save: () => {} }))
vi.mock('./log', () => ({ log: () => {} }))
import { getDiff, submitReview } from './prs'

/** A fake `gh` first on PATH: `pr diff` prints $DIFF, `pr view` the head, `api` fails like gh does. */
function fakeGh() {
  fake.home = mkdtempSync(join(tmpdir(), 'gh-'))
  const bin = join(fake.home, 'bin')
  const f = join(bin, 'gh')
  require('node:fs').mkdirSync(bin)
  writeFileSync(f, `#!/bin/sh\ncase "$1 $2" in\n"pr diff") printf '%s' "$FAKE_DIFF";;\n"pr view") echo '{"headRefOid":"${'a'.repeat(40)}"}';;\n*) echo "HTTP 422" >&2; exit 1;;\nesac\n`)
  chmodSync(f, 0o755)
  process.env.PATH = `${bin}:${process.env.PATH}`
}

describe('repro: gh', () => {
  it('#2 getDiff keeps a last line that is only spaces', async () => {
    fakeGh()
    const diff = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,1 +1,2 @@\n a\n+    \n'
    process.env.FAKE_DIFF = diff
    expect(await getDiff('acme/app', 1)).toBe(diff)
  })
  it('#10 a failed submit does not carry the review text in its error', async () => {
    fakeGh()
    const err = await submitReview('acme/app', 1, 'comment', 'SECRET-REVIEW-TEXT', 'a'.repeat(40)).then(() => '', (e) => `${e.message}\n${e.stack}`)
    expect(err).not.toBe('')
    expect(err).not.toContain('SECRET-REVIEW-TEXT')
  })
})
