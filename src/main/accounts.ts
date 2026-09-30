import { mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Account, Provider } from '../shared/types'
import { load, save, dataDir } from './store'
import { defaultModelOf, modelsFor, setLiveModels } from './agents/models'
import { claudeModels } from './agents/claude'
import { log } from './log'

let accounts: Account[] | null = null

/** First run: offer the logins the user already has in ~/.claude and ~/.codex. */
function defaults(): Account[] {
  const out: Account[] = []
  if (existsSync(join(homedir(), '.claude'))) out.push({ id: 'claude-default', provider: 'claude', label: 'default' })
  if (existsSync(join(homedir(), '.codex'))) out.push({ id: 'codex-default', provider: 'codex', label: 'default' })
  return out
}

export function listAccounts(): Account[] {
  if (!accounts) accounts = load<Account[] | null>('accounts.json', null) ?? defaults()
  return accounts
}

export const getAccount = (id: string) => listAccounts().find((a) => a.id === id)

/** A new account gets its own config folder; the user logs in once from a shell pane. */
export function addAccount(provider: Provider, label: string): { account: Account; loginCmd: string } {
  const id = `${provider}-${randomUUID().slice(0, 8)}`
  const configDir = join(dataDir(), 'accounts', id)
  mkdirSync(configDir, { recursive: true })
  const account: Account = { id, provider, label: label.trim() || 'new', configDir }
  accounts = [...listAccounts(), account]
  save('accounts.json', accounts)
  const q = JSON.stringify(configDir)
  const loginCmd = provider === 'claude' ? `CLAUDE_CONFIG_DIR=${q} claude /login` : `CODEX_HOME=${q} codex login`
  return { account, loginCmd }
}

export function renameAccount(id: string, label: string): void {
  accounts = listAccounts().map((a) => (a.id === id ? { ...a, label } : a))
  save('accounts.json', accounts)
}

export function removeAccount(id: string): void {
  accounts = listAccounts().filter((a) => a.id !== id)
  save('accounts.json', accounts)
}

export const accountsWithModels = () => listAccounts().map((a) => ({ account: a, models: modelsFor(a), default: defaultModelOf(a) }))

/** Ask each Claude account's CLI which models it offers now (Codex keeps its own models_cache.json fresh). */
export async function refreshModels() {
  for (const a of listAccounts().filter((x) => x.provider === 'claude')) {
    try {
      setLiveModels(a.id, await claudeModels(a))
    } catch (err) {
      log('models', `${a.id}: ${err instanceof Error ? err.message : String(err)}`) // not logged in, offline: the last list stays
    }
  }
}
