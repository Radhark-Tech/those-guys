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
import { addAccount } from './accounts'
import { opencodeModelList } from './agents/opencode'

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
