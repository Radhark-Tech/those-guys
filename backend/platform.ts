import { execFile, execFileSync, type ChildProcess, type ExecFileOptions } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { promisify } from 'node:util'
import { delimiter } from 'node:path'
import { slashPath } from '../shared/os'

export const isWin = process.platform === 'win32'
/** Where the system keeps secrets, for errors that name it. */
export const KEYCHAIN = isWin ? 'Windows Credential Manager' : 'macOS Keychain'

/** A program on PATH, or null. On Windows `where` also finds npm's .cmd shims. */
export function which(bin: string): string | null {
  try {
    return execFileSync(isWin ? 'where.exe' : '/usr/bin/which', [bin], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim() || null
  } catch {
    return null
  }
}

/** Finder does not provide Homebrew's PATH; WSL must continue resolving rg inside Linux. */
export function rgCommand(cwd?: string): string {
  if (process.platform === 'darwin' && !wslOf(cwd)) {
    for (const path of ['/opt/homebrew/bin/rg', '/usr/local/bin/rg']) {
      try {
        accessSync(path, constants.X_OK)
        return path
      } catch {}
    }
  }
  return 'rg'
}

/**
 * PATH as a new terminal gets it (the login shell's; on Windows the registry's), ahead of this process's own.
 * At launch from Finder/Dock (launchd's bare PATH), and when a CLI installed while the app runs isn't found.
 * gh's token env vars come along too: exported in a shell profile, gh logs in with them and won't `gh auth login`.
 */
export function freshPath() {
  try {
    let fresh: string
    if (isWin) fresh = execFileSync('powershell.exe', ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    else {
      const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "\\0%s\\0%s\\0%s" "$GH_TOKEN" "$GITHUB_TOKEN" "$PATH"'], { encoding: 'utf8', timeout: 5000 }).split('\0')
      const [ghToken, githubToken, path] = out.slice(-3) // the last ones: a profile may print before
      fresh = path ?? ''
      if (ghToken && !process.env.GH_TOKEN) process.env.GH_TOKEN = ghToken
      if (githubToken && !process.env.GITHUB_TOKEN) process.env.GITHUB_TOKEN = githubToken
    }
    process.env.PATH = [...new Set([...fresh.trim().split(delimiter), ...(process.env.PATH ?? '').split(delimiter)].filter(Boolean))].join(delimiter)
  } catch {}
}

/** Windows runs .cmd/.bat (npm's shims for codex, pyright, ...) only through a shell. */
export const viaShell = (path: string) => isWin && /\.(cmd|bat)$/i.test(path)

/** Kill a child and what it started: on Windows a shim's real program is a grandchild that `kill()` would orphan. */
export function killTree(child: ChildProcess) {
  if (isWin && child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
  else child.kill()
}

/** Paths as the renderer sees them: `/` separated (Windows takes `C:/x` too), drive letter upper-cased. */
export const slash = (p: string) => slashPath(p, isWin)
/** Same file or folder: Windows paths ignore case and separator style. */
export const samePath = (a: string, b: string) => (isWin ? slash(a).toLowerCase() === slash(b).toLowerCase() : a === b)

/* ---------- WSL: a project at \\wsl.localhost\<distro>\... lives in that Linux; its tools and agents run there ---------- */

/** The distro and Linux path of a folder inside WSL (//wsl.localhost/Ubuntu/home/me → Ubuntu, /home/me), else null. */
export function wslOf(p: string | undefined): { distro: string; linux: string } | null {
  const m = p ? /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)([\\/].*)?$/i.exec(p) : null
  return m ? { distro: m[1], linux: (m[2] ?? '/').replace(/\\/g, '/') } : null
}
/** A path as a WSL process sees it: its own files by their Linux path, Windows drives under /mnt. */
export function toLinux(p: string): string {
  const s = slashPath(p, true)
  const d = /^([A-Za-z]):(\/.*)?$/.exec(s)
  return wslOf(s)?.linux ?? (d ? `/mnt/${d[1].toLowerCase()}${d[2] ?? '/'}` : s)
}
/** The path a process started in `cwd` should be told: Linux paths when it runs in WSL. */
export const pathFor = (cwd: string, p: string) => (wslOf(cwd) ? toLinux(p) : p)

/**
 * `cmd args` to start in `cwd`: inside WSL it goes through wsl.exe into that folder. `login` runs it from a login shell,
 * so what the user installed under ~ (~/.local/bin/claude, nvm's codex) is on its PATH.
 */
export function inHost(cmd: string, args: string[], cwd?: string, login = false): { cmd: string; args: string[]; wsl: boolean } {
  const w = wslOf(cwd)
  if (!w) return { cmd, args, wsl: false }
  return { cmd: 'wsl.exe', args: ['-d', w.distro, '--cd', w.linux, '--exec', ...(login ? ['bash', '-lc', 'exec "$0" "$@"'] : []), cmd, ...args], wsl: true }
}
/** Environment variables a WSL process gets from here (WSLENV); /p translates a Windows path. */
export const wslEnv = (env: NodeJS.ProcessEnv, names: string[], paths: string[] = []) =>
  [env.WSLENV, ...names.filter((k) => env[k] !== undefined).map((k) => `${k}${paths.includes(k) ? '/p' : '/u'}`)].filter(Boolean).join(':')

/**
 * What Open may hand to the system: a repo can hold an artifact that opening would run (a .command, a program), and those
 * are shown in their folder instead. As src-tauri/src/core.rs opens_as_document.
 */
const DOCS = /\.(html?|pdf|png|jpe?g|gif|webp|svg|bmp|tiff?|heic|avif|ico|md|markdown|txt|log|[ct]sv|jsonl?|ya?ml|toml|xml|css|diff|patch|docx?|xlsx?|pptx?|od[tsp]|rtf|epub|pages|numbers|key|mp4|mov|m4v|webm|mkv|mp3|m4a|wav|aac|flac|ogg|srt|vtt|excalidraw|drawio|fig)$/i
export function opensAsDocument(path: string): boolean {
  try {
    const real = realpathSync(path)
    return statSync(real).isDirectory() ? !/\.[^./\\]+$/.test(real) : DOCS.test(real)
  } catch {
    return false
  }
}

const execP = promisify(execFile)
/** git flags for checking out someone else's branch: a project whose hooks are in the repo (core.hooksPath=.husky) would run that branch's own. */
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null']
/** execFile, promised, in `cwd`; inside WSL the command is that Linux's (its git, its rg). Missing there: ENOENT, as here. */
export async function execIn(cmd: string, args: string[], opts: ExecFileOptions = {}): Promise<{ stdout: string; stderr: string }> {
  if (cmd === 'git') {
    // looking at a repository must not run what it brings: a .git/config can name a program for fsmonitor, and a status
    // or diff that rewrites the index calls a hook (only those two: rebase and others need the index they refresh)
    if (args[0] === 'status' || args[0] === 'diff') opts = { ...opts, env: { ...(opts.env ?? process.env), GIT_OPTIONAL_LOCKS: '0' } }
    args = ['-c', 'core.fsmonitor=false', ...args]
  }
  const h = inHost(cmd, args, opts.cwd?.toString())
  try {
    return (await execP(h.cmd, h.args, { ...opts, ...(h.wsl ? { cwd: undefined } : {}), windowsHide: true, encoding: 'utf8' })) as { stdout: string; stderr: string }
  } catch (e: any) {
    if (h.wsl && /execvpe?\(/.test(String(e?.stderr))) e.code = 'ENOENT'
    throw e
  }
}
