/** A word starts here: after / . _ - or a space, or at a camelCase hump. */
const wordStart = (s: string, i: number) => i === 0 || '/._- '.includes(s[i - 1]) || (s[i] !== s[i].toLowerCase() && s[i - 1] === s[i - 1].toLowerCase())

/** First fit of each query char from `from`, preferring a later word start when `starts`; [] when it doesn't match. */
function fit(q: string, s: string, p: string, from: number, starts: boolean): number[] {
  const at: number[] = []
  for (const ch of q) {
    let i = p.indexOf(ch, at.length ? at[at.length - 1] + 1 : from)
    for (let j = i; starts && j >= 0; j = p.indexOf(ch, j + 1)) if (wordStart(s, j)) { i = j; break }
    if (i < 0) return []
    at.push(i)
  }
  return at
}

function score(s: string, at: number[]): number {
  const nameStart = s.lastIndexOf('/') + 1
  let total = 0
  let run = 0
  at.forEach((i, k) => {
    run = k && i === at[k - 1] + 1 ? run + 1 : 0
    total += 1 + run * 3 + (i >= nameStart ? 4 : 0) + (wordStart(s, i) ? 3 : 0)
  })
  return total - s.length * 0.01
}

/** The best fit of one word: in the name first, at word starts, as one run; [] when it doesn't match. */
function best(q: string, s: string): number[] {
  const p = s.toLowerCase()
  const name = p.lastIndexOf('/') + 1
  const run = p.lastIndexOf(q)
  const fits = [fit(q, s, p, 0, false), fit(q, s, p, name, false), fit(q, s, p, 0, true), fit(q, s, p, name, true), run < 0 ? [] : [...q].map((_, k) => run + k)]
  let top: number[] = []
  for (const at of fits) if (at.length && (!top.length || score(s, at) > score(s, top))) top = at
  return top
}

const words = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean)

/** Where the query's chars land in `s`; words separated by spaces match on their own, in any order ("store code"). [] when one doesn't match. */
export function hits(query: string, s: string): number[] {
  const all: number[] = []
  for (const w of words(query)) {
    const at = best(w, s)
    if (!at.length) return []
    all.push(...at)
  }
  return [...new Set(all)].sort((a, b) => a - b)
}

/** Subsequence match, scored so filename hits, consecutive runs and word starts win; each word scored on its own. */
export function fuzzy(query: string, path: string): number {
  const ws = words(query)
  if (!ws.length) return 1
  let total = 0
  for (const w of ws) {
    const at = best(w, path)
    if (!at.length) return 0
    total += score(path, at)
  }
  return total
}
