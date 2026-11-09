/** Command lines typed into the app's shell panes (zsh/bash, or PowerShell on Windows), and paths across OSes. */
export const shq = (s: string, win: boolean) => (win ? `'${s.replace(/'/g, "''")}'` : `'${s.replace(/'/g, `'\\''`)}'`)

/** `cmd` run with these environment variables set. */
export const envCmd = (vars: Record<string, string>, cmd: string, win: boolean) =>
  Object.entries(vars).map(([k, v]) => (win ? `$env:${k}=${shq(v, win)}; ` : `${k}=${shq(v, win)} `)).join('') + cmd

/** Paths as the renderer sees them: `/` separated (Windows takes `C:/x` too), drive letter upper-cased, without the `\\?\` a canonicalized one starts with (`/` separated, Windows reads it as a share named `?`). */
export const slashPath = (p: string, win: boolean) =>
  win ? p.replace(/\\/g, '/').replace(/^\/\/\?\/(UNC\/)?/i, (_, unc) => (unc ? '//' : '')).replace(/^[a-z]:/, (d) => d.toUpperCase()) : p

const MODS: [string, string][] = [['⌘', 'Ctrl'], ['⌃', 'Ctrl'], ['⌥', 'Alt'], ['⇧', 'Shift']]
/** A shortcut as macOS writes it (⌥⌘T, ⌘⇧↩), as Windows does (Ctrl+Alt+T, Ctrl+Shift+Enter). */
export const keysFor = (s: string, win: boolean) =>
  win
    ? s.replace(/([⌘⌃⌥⇧]+)(↩|↵|[^\s-])?/g, (_, m: string, k?: string) =>
        [...new Set(MODS.filter(([g]) => m.includes(g)).map(([, w]) => w)), k === '↩' || k === '↵' ? 'Enter' : k].filter(Boolean).join('+'))
    : s

/** The folder a repo URL (https, ssh or owner/repo) clones into: its last part, without .git. */
export const cloneName = (url: string) => /([^/:\s]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1]
