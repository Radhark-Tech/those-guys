import { expect, test, vi } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const data = vi.hoisted(() => ({ dir: '' }))
vi.mock('../sidecar/host', () => ({}))
vi.mock('./store', () => ({ load: () => [{ id: 'opencode-default', provider: 'opencode', label: 'default' }], save: () => {}, dataDir: () => data.dir }))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
vi.mock('./log', () => ({ log: () => {} }))
vi.mock('./agents/claude', () => ({ claudeBin: 'claude', claudeModels: vi.fn() }))
vi.mock('./agents/codex', () => ({ codexModelList: vi.fn() }))
vi.mock('./agents/antigravity', () => ({ agyModelList: vi.fn() }))
vi.mock('./agents/opencode', () => ({ opencodeModelList: vi.fn(async () => ({ models: [], default: '', known: [] })) }))
vi.mock('./agents/models', () => ({ AGY_HOME: '/nowhere/agy', OPENCODE_DATA: '/nowhere/opencode', defaultModelOf: () => '', modelsFor: () => [], setLiveModels: () => {} }))
import { addAccount, listAccounts, loginAccount } from './accounts'
import { opencodeModelList } from './agents/opencode'

test('Antigravity reconnects its existing account without creating a duplicate or changing its label', () => {
  vi.useFakeTimers()
  try {
    const first = addAccount('antigravity', 'personal')
    const again = addAccount('antigravity', 'default')
    expect(again.account).toBe(first.account)
    expect(again.account.label).toBe('personal')
    expect(again.loginCmd).toBe(first.loginCmd)
    expect(listAccounts().filter((a) => a.provider === 'antigravity')).toHaveLength(1)
    expect(addAccount('antigravity', 'default', '//wsl.localhost/Ubuntu/home/me/project').loginCmd).not.toContain('install.ps1')
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
})

test("repro #6: a second OpenCode account's models load once its login lands where OpenCode writes it", async () => {
  data.dir = mkdtempSync(join(tmpdir(), 'accounts-'))
  vi.useFakeTimers()
  try {
    const { account, loginCmd } = addAccount('opencode', 'work')
    expect(loginCmd).toMatch(/XDG_DATA_HOME=.*opencode auth login/)
    // `XDG_DATA_HOME=<dir> opencode debug paths` says data is <dir>/opencode: that's where `auth login` writes auth.json
    mkdirSync(join(account.configDir!, 'opencode'))
    writeFileSync(join(account.configDir!, 'opencode', 'auth.json'), '{}')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(vi.mocked(opencodeModelList).mock.calls.map(([a]) => a.id)).toContain(account.id)
  } finally {
    vi.useRealTimers()
  }
})

test('signing in again preserves the account and targets its existing home', () => {
  data.dir = mkdtempSync(join(tmpdir(), 'accounts-login-'))
  vi.useFakeTimers()
  try {
    for (const provider of ['claude', 'codex', 'opencode'] as const) {
      const added = addAccount(provider, 'work')
      const before = [...listAccounts()]
      expect(loginAccount(added.account.id)).toBe(added.loginCmd)
      expect(loginAccount(added.account.id)).toContain(added.account.configDir!)
      expect(listAccounts()).toEqual(before)
    }
    expect(loginAccount('opencode-default')).toBe('opencode auth login')
    expect(() => loginAccount('missing')).toThrow('Account not found')
  } finally {
    vi.clearAllTimers()
    vi.useRealTimers()
  }
})
