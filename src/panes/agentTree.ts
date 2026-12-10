import type { LogEntry } from '../../shared/types'

type ToolStart = Extract<LogEntry, { t: 'tool_start' }>
const READS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch'])
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// git lists real paths with forward slashes; agents write what they see: /private on macOS, \ and any case on Windows,
// Linux paths for a WSL project the app reaches through \\wsl.localhost\<distro>
const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/\/wsl(?:\.localhost|\$)\/[^/\s]+/gi, '').replace(/\/private(?=\/(?:tmp|var|etc)\b)/g, '').toLowerCase()
const isAbs = (p: string) => /^(?:[a-z]:)?[\\/]|^~/i.test(p) // shortcut: ~ stays unresolved, the home folder isn't known here
/** Resolve a cd from the preceding directory without letting ".." climb above the volume root. */
const fromDir = (p: string, dir: string) => {
  const path = norm(isAbs(p) ? p : `${dir.replace(/[\\/]+$/, '')}/${p}`)
  const prefix = path.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?|\/|~[^/]*\/?)/)?.[0] ?? ''
  const parts: string[] = []
  for (const seg of path.slice(prefix.length).split('/')) {
    if (seg === '..') parts.pop()
    else if (seg && seg !== '.') parts.push(seg)
  }
  return prefix + parts.join('/')
}
const CD = /(?:^|[;&|{])\s*(?:cd|pushd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)}]+))/gm
/** A shell call's command: Claude's input, or Codex's summary (it sends no input). */
const cmdOf = (e: ToolStart) => {
  const c = (e.input as { command?: unknown } | undefined)?.command
  return typeof c === 'string' ? c : e.name === 'Bash' && !e.input ? e.summary : undefined
}
/**
 * Relative-only commands start from an assumed project folder. They can identify a worktree but cannot establish
 * that the agent left it (`cd src` after EnterWorktree is still in the worktree).
 */
const finalDirectory = (cmd: string, root: string) => {
  let path = '', relative = true
  for (const m of cmd.matchAll(CD)) {
    const target = m[1] ?? m[2] ?? m[3]
    if (isAbs(target)) relative = false
    if (!relative || path || root) path = fromDir(target, path || root)
  }
  return { path, relative }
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
  const succeeded = new Set<string>()
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.t === 'tool_result' && e.ok && !e.blocked) succeeded.add(e.id)
    if (e.t !== 'tool_start' || !succeeded.delete(e.id) || READS.has(e.name)) continue
    if (e.name === 'ExitWorktree') return undefined
    const cmd = cmdOf(e)
    if (cmd != null) {
      const { path, relative } = finalDirectory(cmd, root)
      const tree = res.find((t) => path === t.dir || path.startsWith(t.dir + '/'))
      if (tree || !relative) return tree?.x
      continue
    }
    const name = e.name === 'EnterWorktree' ? (e.input as { name?: unknown } | undefined)?.name : undefined
    // Codex reports its edited paths in the summary. Structured tools can also carry file contents: only read path fields.
    const location = norm(!e.input ? e.summary : Object.entries(e.input).flatMap(([k, v]) => /path|dir|cwd/i.test(k) && typeof v === 'string' ? [v] : []).join('\n'))
    const w = res.find((t) => t.re.test(location) || (typeof name === 'string' && !!name && t.dir.endsWith(`/${norm(name)}`)))
    if (w) return w.x
    if (rootRe?.test(location)) return undefined
  }
}
