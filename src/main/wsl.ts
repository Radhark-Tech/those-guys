// WSL: Windows users who code inside a Linux distro. The app looks once for a distro where they use Claude Code or
// Codex and offers to import its projects and open folders from it from now on (prefs.wsl). Its projects then run
// their shells, git and agents in that Linux (platform.ts inHost).
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import type { Account, Provider } from '../shared/types'
import { getPrefs } from './look'
import { isWin } from './platform'

const run = promisify(execFile)
/** A Linux path in a distro, as Windows reaches it. */
export const unc = (distro: string, linux: string) => `//wsl.localhost/${distro}${linux}`

/** A folder where the user's agents run: their WSL home when they work in WSL, else undefined (this machine). */
export const agentHome = () => {
  const w = isWin ? getPrefs().wsl : undefined
  return w ? unc(w.distro, w.home) : undefined
}

export interface WslFound {
  distro: string
  home: string // its Linux path
  tools: Provider[] // the agents the user has there
}

/** The distros, the default one first (wsl -l prints UTF-16); Docker Desktop's own aren't the user's. */
async function distros(): Promise<string[]> {
  const { stdout } = await run('wsl.exe', ['-l', '-q'], { encoding: 'buffer', timeout: 10_000, windowsHide: true })
  return stdout.toString('utf16le').replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim()).filter((d) => d && !/^docker-desktop/i.test(d))
}

let found: Promise<WslFound | null> | undefined
/** The first distro where the user has Claude Code or Codex, looked up once per launch. */
export const detectWsl = () =>
  (found ??= (async () => {
    if (!isWin) return null
    for (const distro of await distros().catch(() => [])) {
      const home = (await run('wsl.exe', ['-d', distro, '--exec', 'sh', '-c', 'echo $HOME'], { timeout: 20_000, windowsHide: true }).catch(() => ({ stdout: '' }))).stdout.trim()
      if (!home.startsWith('/')) continue
      const tools = (['claude', 'codex'] as const).filter((t) => existsSync(unc(distro, `${home}/.${t}`)))
      if (tools.length) return { distro, home, tools }
    }
    return null
  })())

/** The WSL home's Claude Code and Codex, as accounts to import history from (their chats then run in WSL). */
export function wslAccounts(): Account[] {
  const w = getPrefs().wsl
  if (!w) return []
  return (['claude', 'codex'] as const)
    .map((p): Account => ({ id: `${p}-default`, provider: p, label: 'WSL', configDir: unc(w.distro, `${w.home}/.${p}`), wsl: w.distro }))
    .filter((a) => existsSync(a.configDir!))
}
