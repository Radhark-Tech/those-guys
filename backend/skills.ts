/** The frontmatter's description on one line, also when it's a YAML block (`description: >`) or wraps onto indented lines. */
export function descriptionOf(md: string): string {
  const fm = md.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? ''
  const m = fm.match(/^description:[ \t]*(.*)((?:\n(?:[ \t]+.*)?)*)/m)
  if (!m) return ''
  const first = /^[>|][+-]?\d*$/.test(m[1].trim()) ? '' : m[1]
  return [first, ...m[2].split('\n')].map((l) => l.trim()).filter(Boolean).join(' ').replace(/^["']|["']$/g, '')
}
