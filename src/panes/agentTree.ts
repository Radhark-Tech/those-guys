import type { LogEntry } from '../../shared/types'

type ToolStart = Extract<LogEntry, { t: 'tool_start' }>
const READS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch'])
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// git lists real paths with forward slashes; agents write what they see: /private on macOS, \ and any case on Windows,
// Linux paths for a WSL project the app reaches through \\wsl.localhost\<distro>
const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/\/wsl(?:\.localhost|\$)\/[^/\s]+/gi, '').replace(/\/private(?=\/(?:tmp|var|etc)\b)/g, '').toLowerCase()
const isAbs = (p: string) => /^(?:[a-z]:)?[\\/]|^~/i.test(p) // shortcut: ~ stays unresolved, the home folder isn't known here
/** A relative cd's target from the project folder, where the agent's shell starts. */
const fromRoot = (p: string, root: string) => {
  const out = norm(root).split('/')
  for (const seg of p.replace(/\\/g, '/').split('/')) seg === '..' ? out.pop() : seg && seg !== '.' && out.push(seg)
  return out.join('/')
}
const CD = /(?:^|[;&|({])\s*(?:cd|pushd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)}]+))/gm
/** A shell call's command: Claude's input, or Codex's summary (it sends no input). */
const cmdOf = (e: ToolStart) => {
  const c = (e.input as { command?: unknown } | undefined)?.command
  return typeof c === 'string' ? c : e.name === 'Bash' && !e.input ? e.summary : undefined
}
/**
 * Where a call says the agent works: a shell command only through its cd's, anything else through its paths (not a file's
 * contents). `rel`: relative cd's, from the project folder: they only ever name a worktree, never the folder itself, since
 * the shell may be somewhere else in it (`cd src` after EnterWorktree is still in the worktree).
 */
const where = (e: ToolStart, root: string): { s: string; rel: string } => {
  const cmd = cmdOf(e)
  if (cmd == null) return { s: !e.input ? e.summary : Object.entries(e.input as Record<string, unknown>).flatMap(([k, v]) => (/path|dir|cwd/i.test(k) && typeof v === 'string' ? [v] : [])).join('\n'), rel: '' } // no input: Codex's edits, their paths
  const to = [...cmd.matchAll(CD)].map((m) => m[1] ?? m[2] ?? m[3])
  return { s: to.filter(isAbs).join('\n'), rel: root ? to.filter((p) => !isAbs(p)).map((p) => fromRoot(p, root)).join('\n') : '' }
}

/** A call that changes the project's worktrees: the list is fetched again once it ran. */
export const changesTrees = (e: ToolStart) => /^(Enter|Exit)Worktree$/.test(e.name) || /\bworktree\s+(add|remove|move|prune)\b/.test(cmdOf(e) ?? '')

/**
 * The worktree the agent went into on its own (EnterWorktree, a cd, edits there), from its latest tool call that names a
 * folder: undefined when that's the project folder, ExitWorktree or none. Reads don't count, they look around elsewhere.
 */
export function agentTree<W extends { dir: string; branch?: string }>(entries: LogEntry[], trees: W[], root: string): W | undefined {
  const byLen = [...trees].sort((a, b) => b.dir.length - a.dir.length) // a worktree inside the project folder (.claude/worktrees) first
  const re = (dir: string) => new RegExp(`${esc(norm(dir))}(?![\\w.-])`)
  const res = byLen.map((x) => ({ x, re: re(x.dir), dir: norm(x.dir) }))
  const rootRe = root ? re(root) : null
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.t !== 'tool_start' || READS.has(e.name)) continue
    if (e.name === 'ExitWorktree') return undefined
    const name = e.name === 'EnterWorktree' ? (e.input as { name?: unknown } | undefined)?.name : undefined
    const { s, rel } = where(e, root)
    if (!s && !rel && !name) continue
    const all = norm(`${s}\n${rel}`)
    const w = res.find((t) => t.re.test(all) || (typeof name === 'string' && !!name && t.dir.endsWith(`/${norm(name)}`)))
    if (w) return w.x
    if (rootRe?.test(norm(s))) return undefined
  }
}
