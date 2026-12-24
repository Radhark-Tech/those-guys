// Whether the agent CLIs the user's chats run are behind what's out: an old codex lists old models and can't run
// new ones, and an old claude can't do what the app's Agent SDK asks of it. Chats run the user's own CLIs (Claude's from
// source run the SDK's own copy, which updates with it). Antigravity's agy updates itself at every start.
import { execFile } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { promisify } from 'node:util'
import type { Outdated, Provider } from '../../shared/types'
import { inHost, isWin, viaShell, which, wslOf } from '../platform'
import { isNewer } from '../update'
import { shq } from '../../shared/os'
import { log } from '../log'
import { agyBin } from './agyCommand'
import { claudeBin } from './claude'
import { app } from '../../sidecar/host'

const run = promisify(execFile)
// Claude Code's stable channel trails latest; comparing with latest would nag everyone on stable.
const PKG: Partial<Record<Provider, { name: string; tag: string }>> = { codex: { name: '@openai/codex', tag: 'latest' }, claude: { name: '@anthropic-ai/claude-code', tag: 'stable' }, opencode: { name: 'opencode-ai', tag: 'latest' } }

/** `<cli> --version` where the agent runs (inside WSL from a login shell, like its chats); null when it isn't there. */
export async function installedVersion(p: Provider, cwd?: string): Promise<string | null> {
  try {
    const own = wslOf(cwd) ? null : p === 'antigravity' ? agyBin() : p === 'claude' ? claudeBin() : null // a resolved path: run as it is
    const h = inHost(own ?? (p === 'antigravity' ? 'agy' : p), ['--version'], cwd, true)
    const { stdout } = await run(h.cmd, h.args, { timeout: 20_000, windowsHide: true, shell: !h.wsl && (own ? viaShell(h.cmd) : isWin) })
    return /\d+\.\d+\.\d+/.exec(stdout)?.[0] ?? null
  } catch {
    return null
  }
}

async function latestVersion(p: Provider): Promise<string | null> {
  const pkg = PKG[p]
  if (!pkg) return null
  const r = await fetch(`https://registry.npmjs.org/-/package/${pkg.name}/dist-tags`, { signal: AbortSignal.timeout(15_000) })
  return r.ok ? ((await r.json()) as Record<string, string>)[pkg.tag] ?? null : null
}

/** agy keeps itself current. From source, Claude chats outside WSL run the SDK's own copy, not the user's. */
const checked = (p: Provider, cwd?: string) => p !== 'antigravity' && (p !== 'claude' || !!wslOf(cwd) || app.packaged)
const key = (p: Provider, cwd?: string) => `${p}@${wslOf(cwd)?.distro ?? ''}`
const cache = new Map<string, Promise<Outdated | null>>()
const done = new Map<string, Outdated | null>()

/** The agent's CLI where `cwd` runs it, when it's behind what's out. Asked once per launch (again after `recheck`). */
export function outdated(p: Provider, cwd?: string): Promise<Outdated | null> {
  if (!checked(p, cwd)) return Promise.resolve(null)
  const k = key(p, cwd)
  let c = cache.get(k)
  if (!c) {
    c = Promise.all([installedVersion(p, cwd), latestVersion(p)])
      .then(([have, latest]) => (have && latest && isNewer(have, latest) ? { provider: p, have, latest } : null))
      .catch((err) => (log('versions', `${k}: ${err instanceof Error ? err.message : String(err)}`), null)) // offline: no offer
    cache.set(k, c)
    void c.then((o) => done.set(k, o))
  }
  return c
}

/** What `outdated` found, if it's done looking: a chat doesn't wait for npm to start its turn. */
export const outdatedNow = (p: Provider, cwd?: string) => (checked(p, cwd) ? done.get(key(p, cwd)) ?? null : null)

export function recheck() {
  cache.clear()
  done.clear()
}

/**
 * Typed into a shell pane in `cwd` to update the agent's CLI where `home` runs it (a folder in WSL, or this machine).
 * npm's global folder is root's on a system Node: then it asks for sudo.
 */
export function updateCmd(p: Provider, cwd: string, home = cwd): string {
  if (p === 'opencode') return 'opencode upgrade' // it knows how it was installed (brew, npm, its script)
  if (p === 'antigravity') return 'agy update'
  const npm = 'npm i -g @openai/codex@latest'
  const unix = p === 'claude' ? 'claude update' : `${npm} || sudo ${npm}`
  const w = wslOf(home)
  if (w) return wslOf(cwd)?.distro === w.distro ? unix : `wsl.exe -d ${w.distro} --exec bash -lc ${shq(unix, true)}`
  if (p === 'claude') {
    // the one chats run (claudeBin: the native installer's before PATH's), or the offer stays after updating another copy
    try { if (app.packaged && !isWin) return `${shq(claudeBin(), false)} update` } catch {}
    return unix
  }
  return codexUpdate() ?? (isWin ? npm : unix)
}

/** Update the installation on PATH: npm can successfully update a different copy behind a pnpm shim. */
const codexUpdate = (): string | null => {
  try {
    const path = realpathSync(which('codex') ?? '')
    if (/\/(Cellar|Caskroom)\//.test(path)) return 'brew upgrade codex'
    // pnpm's executable is a regular shell/.cmd shim, so realpath alone cannot identify its package manager.
    if (/[\\/]\.pnpm[\\/]|[\\/]pnpm[\\/](?:store|global)[\\/]/.test(readFileSync(path, 'utf8'))) return 'pnpm add -g @openai/codex@latest --prefer-online'
  } catch {}
  return null
}

/** After an update starts in a pane: once the CLI reports another version (checked for 15 minutes), `then` runs. */
export function watchUpdate(p: Provider, cwd: string | undefined, then: () => void) {
  const before = outdatedNow(p, cwd)?.have ?? installedVersion(p, cwd) // what the offer saw: a quick update can beat a fresh look
  const started = Date.now()
  const look = async () => {
    const now = await installedVersion(p, cwd)
    if (now && now !== (await before)) {
      cache.delete(key(p, cwd))
      done.delete(key(p, cwd))
      return then()
    }
    if (Date.now() - started < 15 * 60_000) setTimeout(look, 5000).unref()
  }
  setTimeout(look, 5000).unref()
}
