import { mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Account, Provider } from '../shared/types'
import { load, save, dataDir } from './store'
import { defaultModelOf, modelsFor, setLiveModels } from './agents/models'
import { claudeBin, claudeModels } from './agents/claude'
import { codexModelList } from './agents/codex'
import { log } from './log'
import { isWin, pathFor, wslOf } from './platform'
import { envCmd, shq } from '../shared/os'
import { getPrefs } from './look'
import { unc } from './wsl'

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

/** The CLI's own login for these providers, added when missing (agents found in WSL, a login made since first run). */
export function addDefaults(providers: Provider[]) {
  const missing = providers.filter((p) => !listAccounts().some((a) => a.id === `${p}-default`))
  if (!missing.length) return
  accounts = [...listAccounts(), ...missing.map((p): Account => ({ id: `${p}-default`, provider: p, label: 'default' }))]
  save('accounts.json', accounts)
}

export const getAccount = (id: string) => listAccounts().find((a) => a.id === id)
/** An account id from another computer (sync), as this one's: the same id, else the first account of its provider. */
export const localAccountId = (id: string) => (getAccount(id) ?? listAccounts().find((a) => id.startsWith(`${a.provider}-`)))?.id ?? id

/**
 * Installs an agent's CLI and logs in, typed into a shell pane in `cwd`: inside WSL when that's where the user's
 * projects live. Windows logs in with the app's own claude: the one just installed isn't on that shell's PATH yet.
 */
export function installCmd(provider: Provider, cwd: string): string {
  const unix = provider === 'claude' ? 'curl -fsSL https://claude.ai/install.sh | bash && ~/.local/bin/claude /login' : 'npm i -g @openai/codex && codex login'
  const w = getPrefs().wsl
  if (wslOf(cwd)) return unix // the pane is already a shell in that Linux
  if (isWin && w) return `wsl.exe -d ${w.distro} --exec bash -lc ${shq(unix, true)}`
  if (isWin) return provider === 'claude' ? `irm https://claude.ai/install.ps1 | iex; & ${shq(claudeBin ?? 'claude', true)} /login` : 'npm i -g @openai/codex; codex login'
  return unix
}

/** Once the login a pane is running creates the CLI's home, its default account appears (checked for 15 minutes). */
export function watchLogin(provider: Provider, onAdded: () => void) {
  const w = getPrefs().wsl
  const dir = isWin && w ? unc(w.distro, `${w.home}/.${provider}`) : join(homedir(), `.${provider}`)
  const started = Date.now()
  const t = setInterval(() => {
    if (Date.now() - started > 15 * 60_000) return clearInterval(t)
    if (!existsSync(dir)) return
    clearInterval(t)
    addDefaults([provider])
    onAdded()
  }, 3000)
}

/** A new account gets its own config folder; the user logs in once from a shell pane in `cwd` (a WSL project's is bash, its paths Linux ones). */
export function addAccount(provider: Provider, label: string, cwd?: string): { account: Account; loginCmd: string } {
  const id = `${provider}-${randomUUID().slice(0, 8)}`
  const configDir = join(dataDir(), 'accounts', id)
  mkdirSync(configDir, { recursive: true })
  const account: Account = { id, provider, label: label.trim() || 'new', configDir }
  accounts = [...listAccounts(), account]
  save('accounts.json', accounts)
  const dir = cwd ? pathFor(cwd, configDir) : configDir
  const ps = isWin && !wslOf(cwd)
  const loginCmd = provider === 'claude' ? envCmd({ CLAUDE_CONFIG_DIR: dir }, 'claude /login', ps) : envCmd({ CODEX_HOME: dir }, 'codex login', ps)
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

/** Ask each account's CLI which models it offers now. */
export async function refreshModels() {
  for (const a of listAccounts()) {
    try {
      setLiveModels(a.id, await (a.provider === 'claude' ? claudeModels(a) : codexModelList(a)))
    } catch (err) {
      log('models', `${a.id}: ${err instanceof Error ? err.message : String(err)}`) // not logged in, offline: the last list stays
    }
  }
}
