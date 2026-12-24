import { mkdirSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Account, Provider } from '../shared/types'
import { load, save, dataDir } from './store'
import { AGY_HOME, OPENCODE_DATA, defaultModelOf, modelsFor, setLiveModels } from './agents/models'
import { claudeModels } from './agents/claude'
import { codexModelList } from './agents/codex'
import { opencodeModelList } from './agents/opencode'
import { agyLoginCmd } from './agents/agyCommand'
import { agyModelList } from './agents/antigravity'
import { log } from './log'
import { isWin, pathFor, wslOf } from './platform'
import { envCmd, shq } from '../shared/os'
import { getPrefs } from './look'
import { agentHome, unc } from './wsl'

let accounts: Account[] | null = null

/** First run: offer the logins the user already has in ~/.claude, ~/.codex, OpenCode's data folder and Antigravity's. */
function defaults(): Account[] {
  const out: Account[] = []
  if (existsSync(join(homedir(), '.claude'))) out.push({ id: 'claude-default', provider: 'claude', label: 'default' })
  if (existsSync(join(homedir(), '.codex'))) out.push({ id: 'codex-default', provider: 'codex', label: 'default' })
  if (existsSync(OPENCODE_DATA)) out.push({ id: 'opencode-default', provider: 'opencode', label: 'default' })
  if (existsSync(AGY_HOME)) out.push({ id: 'antigravity-default', provider: 'antigravity', label: 'default' })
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
 * projects live. Windows logs in with claude by its path: the one just installed isn't on that shell's PATH yet.
 */
export function installCmd(provider: Provider, cwd: string): string {
  if (provider === 'antigravity' && !wslOf(cwd)) return agyLoginCmd()
  const unix = {
    claude: 'curl -fsSL https://claude.ai/install.sh | bash && ~/.local/bin/claude auth login',
    codex: 'npm i -g @openai/codex && codex login',
    opencode: 'curl -fsSL https://opencode.ai/install | bash && ~/.opencode/bin/opencode auth login',
    antigravity: 'curl -fsSL https://antigravity.google/cli/install.sh | bash && ~/.local/bin/agy', // its first launch signs in
  }[provider]
  const w = getPrefs().wsl
  if (wslOf(cwd)) return unix // the pane is already a shell in that Linux
  if (isWin && w) return `wsl.exe -d ${w.distro} --exec bash -lc ${shq(unix, true)}`
  if (isWin) return provider === 'claude' ? `irm https://claude.ai/install.ps1 | iex; & ${shq(join(homedir(), '.local', 'bin', 'claude.exe'), true)} auth login` : provider === 'codex' ? 'npm i -g @openai/codex; codex login' : unix
  return unix
}

/** Once the login a pane is running creates the CLI's home, its default account appears (checked for 15 minutes), and its models once logged in. */
export function watchLogin(provider: Provider) {
  const w = getPrefs().wsl
  const dir = provider === 'opencode' ? OPENCODE_DATA : provider === 'antigravity' ? AGY_HOME : isWin && w ? unc(w.distro, `${w.home}/.${provider}`) : join(homedir(), `.${provider}`)
  const started = Date.now()
  const t = setInterval(() => {
    if (Date.now() - started > 15 * 60_000) return clearInterval(t)
    if (!existsSync(dir)) return
    clearInterval(t)
    addDefaults([provider])
    changed()
    whenLoggedIn(provider, dir, () => void refreshModels([`${provider}-default`]))
  }, 3000)
}

const fileText = (f: string) => {
  try {
    return readFileSync(f, 'utf8')
  } catch {
    return ''
  }
}
/** Codex's auth.json; Claude Code's credentials file, or (macOS keeps those in the keychain) the account in its config. OpenCode has free models: no login needed. */
const loggedIn = (provider: Provider, dir: string) =>
  provider === 'antigravity'
    ? agySignedIn()
    : provider === 'opencode' ||
      provider === 'codex'
      ? existsSync(join(dir, 'auth.json'))
      : existsSync(join(dir, '.credentials.json')) || [join(dir, '.claude.json'), `${dir}.json`].some((f) => fileText(f).includes('"oauthAccount"')) // ~/.claude.json for the default home

/**
 * agy keeps its token in the keyring and writes nothing else on sign-in; each run starts a log/cli-<time>.log that says
 * how it authenticated. Signed out reads as the newest few saying nothing of it (/logout logs no line).
 */
// ponytail: log scraping, breaks if agy rewords these lines; an `agy whoami` would be the upgrade
const agySignedIn = () => {
  try {
    const dir = join(AGY_HOME, 'log')
    return readdirSync(dir).filter((f) => f.startsWith('cli-')).sort().slice(-3)
      .some((f) => /ChainedAuth: (authenticated via|interactive auth completed)/.test(fileText(join(dir, f))))
  } catch {
    return false
  }
}

/** Once a login into `dir` finishes, `then` runs (checked every 3 seconds for 15 minutes). */
function whenLoggedIn(provider: Provider, dir: string, then: () => void) {
  const started = Date.now()
  const t = setInterval(() => {
    if (Date.now() - started > 15 * 60_000) return clearInterval(t)
    if (!loggedIn(provider, dir)) return
    clearInterval(t)
    then()
  }, 3000)
}

/** A new account gets its own config folder; the user logs in once from a shell pane in `cwd` (a WSL project's is bash, its paths Linux ones). */
export function addAccount(provider: Provider, label: string, cwd?: string): { account: Account; loginCmd: string } {
  // The first OpenCode account is the user's own OpenCode (its logins and sessions); `auth login` adds a provider to it
  if (provider === 'opencode' && !listAccounts().some((a) => a.provider === 'opencode')) {
    const account: Account = { id: 'opencode-default', provider, label: label.trim() || 'default' }
    accounts = [...listAccounts(), account]
    save('accounts.json', accounts)
    void refreshModels([account.id])
    return { account, loginCmd: 'opencode auth login' }
  }
  // Antigravity's sign-in lives in the keyring, one per user: only the user's own, signed in by agy's first launch
  if (provider === 'antigravity') {
    const existing = listAccounts().find((a) => a.provider === 'antigravity')
    if (existing) {
      whenLoggedIn(provider, AGY_HOME, () => void refreshModels([existing.id]))
      return { account: existing, loginCmd: agyLoginCmd(cwd) }
    }
    const account: Account = { id: 'antigravity-default', provider, label: label.trim() || 'default' }
    accounts = [...listAccounts(), account]
    save('accounts.json', accounts)
    whenLoggedIn(provider, AGY_HOME, () => void refreshModels([account.id]))
    return { account, loginCmd: agyLoginCmd(cwd) }
  }
  const id = `${provider}-${randomUUID().slice(0, 8)}`
  const configDir = join(dataDir(), 'accounts', id)
  mkdirSync(configDir, { recursive: true })
  const account: Account = { id, provider, label: label.trim() || 'new', configDir }
  accounts = [...listAccounts(), account]
  save('accounts.json', accounts)
  whenLoggedIn(provider, provider === 'opencode' ? join(configDir, 'opencode') : configDir, () => void refreshModels([id])) // until now it showed the models of no login
  return { account, loginCmd: loginCommand(account, cwd) }
}

function loginCommand(account: Account, cwd?: string): string {
  if (account.provider === 'antigravity') return agyLoginCmd(cwd)
  const dir = account.configDir && (cwd ? pathFor(cwd, account.configDir) : account.configDir)
  const ps = isWin && !wslOf(cwd)
  const [key, cmd] = {
    claude: ['CLAUDE_CONFIG_DIR', 'claude auth login'],
    codex: ['CODEX_HOME', 'codex login'],
    opencode: ['XDG_DATA_HOME', 'opencode auth login'],
  }[account.provider]
  return envCmd(dir ? { [key]: dir } : {}, cmd, ps)
}

/** Sign in to the same account home, preserving its identity and chats. */
export function loginAccount(id: string, cwd?: string): string {
  const account = getAccount(id)
  if (!account) throw new Error('Account not found')
  return loginCommand(account, cwd)
}

export const accountsWithModels = () => listAccounts().map((a) => ({ account: a, models: modelsFor(a), default: defaultModelOf(a) }))

let changed = () => {}
/** `f` runs whenever the accounts or their models change (the renderer reads them again). */
export const onAccountsChanged = (f: () => void) => void (changed = f)
/** A local mutation made by the Rust core invalidates the Bun-side cache. */
export const reload = () => {
  accounts = null
  changed()
}

/** The codex the user's chats run: in their WSL when they work there, else (or when that fails) this machine's. */
function codexLive(a: Account) {
  const home = agentHome()
  return codexModelList(a, home).catch((err) => (home ? codexModelList(a).catch(() => Promise.reject(err)) : Promise.reject(err)))
}

let round: Promise<void> | null = null // every account's, running
let roundAt = 0

/** Ask each account's CLI (those in `ids`, else every one) which models it offers now. */
export function refreshModels(ids?: string[]): Promise<void> {
  if (!ids && round) return round
  const p = Promise.all(listAccounts().filter((a) => !ids || ids.includes(a.id)).map(async (a) => {
    try {
      setLiveModels(a.id, await { claude: claudeModels, codex: codexLive, opencode: opencodeModelList, antigravity: agyModelList }[a.provider](a))
    } catch (err) {
      log('models', `${a.id}: ${err instanceof Error ? err.message : String(err)}`) // not logged in, offline: the last list stays
    }
  })).then(() => changed())
  if (ids) return p
  roundAt = Date.now()
  return (round = p.finally(() => (round = null)))
}

/** The model picker opened: ask every CLI again (a CLI updated or logged in meanwhile), unless that was moments ago. Whether it did. */
export function refreshSoon(): boolean {
  if (round || Date.now() - roundAt < 30_000) return false
  void refreshModels()
  return true
}
