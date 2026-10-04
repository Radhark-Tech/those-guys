/**
 * The command inside Codex's `/bin/zsh -lc <word>`, unquoted: Codex mixes '…' and "…" in that word (a `!` can't sit
 * in double quotes), so `-g '"'!dist'"'` shows as `-g '!dist'`. Anything that isn't one shell word shows as it is.
 */
export function shell(cmd: unknown): string {
  const s = String(cmd ?? '')
  const w = /^\/bin\/\w+ -lc (.+)$/s.exec(s)?.[1]
  if (!w) return s
  let out = ''
  for (let i = 0; i < w.length; ) {
    const c = w[i]
    if (c === "'") {
      const j = w.indexOf("'", i + 1)
      if (j < 0) return w
      out += w.slice(i + 1, j)
      i = j + 1
    } else if (c === '"') {
      for (i++; i < w.length && w[i] !== '"'; i++) {
        if (w[i] === '\\' && '"\\$`'.includes(w[i + 1])) i++
        out += w[i]
      }
      if (i >= w.length) return w
      i++
    } else if (c === '\\' && i + 1 < w.length) {
      out += w[i + 1]
      i += 2
    } else if (/\s/.test(c)) return w
    else out += w[i++]
  }
  return out
}

// Read-only lookups whose exit 1 means "not there" or "no match", not that something broke.
const LOOKUP = new Set(['cat', 'ls', 'rg', 'grep', 'egrep', 'fgrep', 'find', 'fd', 'test', '[', 'head', 'tail', 'wc', 'stat', 'file', 'which', 'command', 'type', 'pwd', 'echo', 'cd', 'sed', 'awk', 'diff', 'cmp', 'readlink', 'realpath', 'true'])

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', '(', ')'])

/** Exit 1 from a command made only of lookups (`cat missing`, `rg` with no match): shown, but not as a failure. */
export const lookupMiss = (cmd: string, exit: number | null | undefined) =>
  exit === 1 &&
  cmd.split(/&&|\|\||[;|\n]/).every((part) => {
    const words = part.trim().split(/\s+/).filter((w) => w && !/^\w+=/.test(w))
    while (KEYWORDS.has(words[0])) words.shift()
    return !words.length || words[0] === 'for' || LOOKUP.has(words[0].replace(/^.*\//, ''))
  })
