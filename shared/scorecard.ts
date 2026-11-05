import { suggestionKey, type CtxRef, type ReviewGuide, type Severity } from './types'

/**
 * A guide's scorecard: Intent drift, Slop and Security each start at 100 and lose points per item, floored at 0; Risk is a
 * level, read only, left out of the total. The total is the others' average; the recommendation follows it and the blockers
 * (a missing ask, a CVE or secret the PR brings in, an open P0 or P1). Fixed rules, so the same PR scores the same.
 */
export type Sev = 'bad' | 'caution' | 'ok' | 'extra'
export type ItemKind = 'missing' | 'partial' | 'unsure' | 'done' | 'extra' | 'sensitive' | 'migration' | 'untested' | 'size' | 'ci' | 'debug' | 'todo' | 'weakened' | 'slop' | 'cve' | 'oldcve' | 'secret' | 'risky' | 'security' | 'alerts'
export interface CardItem { kind: ItemKind; text: string; sev: Sev; file?: string; line?: number; ctx?: CtxRef[]; blocker?: true; why?: string; question?: string }
/** What an item is known by in ReviewState.dropped once dismissed from this PR's scorecard. */
export const itemKey = (x: Pick<CardItem, 'kind' | 'text'>) => `card:${x.kind} — ${x.text}`
export type Status = 'crit' | 'look' | 'good'
export interface Card { score: number; status: Status; items: CardItem[] }
export interface Scorecard {
  total: number
  rec: 'no' | 'look' | 'yes'
  /** Intent from the PR alone (no ticket, meeting or session): full points, a person checks it. */
  little: boolean
  intent: Card
  risk: { level: 1 | 2 | 3; items: CardItem[] }
  slop: Card
  security: Card
}

const ORDER: Record<Sev, number> = { bad: 0, extra: 1, caution: 2, ok: 3 }
const worstFirst = (xs: CardItem[]) => [...xs].sort((a, b) => ORDER[a.sev] - ORDER[b.sev])
/** Points off per item, each kind capped where given. */
function card(items: CardItem[], cost: (x: CardItem) => number, caps: Partial<Record<ItemKind, number>> = {}): Card {
  const by = new Map<ItemKind, number>()
  for (const x of items) by.set(x.kind, (by.get(x.kind) ?? 0) + cost(x))
  const off = [...by].reduce((n, [k, v]) => n + Math.min(v, caps[k] ?? Infinity), 0)
  const score = Math.max(0, Math.round(100 - off))
  return { score, status: status(score, items), items: worstFirst(items) }
}
const status = (score: number, items: CardItem[]): Status => (score < 50 || items.some((x) => x.blocker) ? 'crit' : score < 80 || items.some((x) => x.sev === 'bad') ? 'look' : 'good')

const VULN: Record<Severity, number> = { critical: 80, high: 60, medium: 30, low: 10 }
const AGENT_SEC: Record<Severity, number> = { critical: 60, high: 40, medium: 16, low: 8 }

/** `open`: the priorities of the guide's issues not dismissed (P0 to P3); `dropped`: its items dismissed (itemKey), left out. */
export function scorecard(g: ReviewGuide, open: number[] = [], dropped: string[] = []): Scorecard {
  const kept = (xs: CardItem[]) => xs.filter((x) => !dropped.includes(itemKey(x)))
  const f = g.facts
  const little = !(g.sources ?? []).length

  const asks: CardItem[] = (g.asks ?? []).map((a) => ({
    kind: a.state, text: a.text, file: a.file, line: a.line, ctx: a.ctx, why: a.why, question: a.question,
    sev: a.state === 'done' ? 'ok' : a.state === 'missing' ? 'bad' : 'caution', ...(a.state === 'missing' && !little ? { blocker: true as const } : {}),
  }))
  const extra: CardItem[] = (g.extra ?? []).map((x) => ({ kind: 'extra', text: x.text, file: x.file, line: x.line, ctx: x.ctx, why: x.why, question: x.question, sev: 'extra' }))
  const intentItems = kept([...asks, ...extra])
  const intent = little
    ? { score: 100, status: 'good' as Status, items: worstFirst(intentItems) }
    : card(intentItems, (x) => (x.kind === 'missing' ? 24 : x.kind === 'extra' ? 16 : x.kind === 'partial' || x.kind === 'unsure' ? 8 : 0))

  const riskItems: CardItem[] = (f?.risk ?? []).map((r) => ({ kind: r.kind, text: r.text, file: r.files?.[0], sev: r.kind === 'untested' || r.kind === 'ci' ? 'bad' : 'caution' }))
  const of = (k: string) => f?.risk.filter((r) => r.kind === k) ?? []
  const points = Math.min(24, 8 * of('sensitive').length) + 8 * of('migration').length
    + Math.min(30, 10 * of('untested').reduce((n, r) => n + (r.files?.length || 1), 0))
    + of('size').reduce((n, r) => n + sizeCost(r.text), 0) + (of('ci').length ? 24 : 0)
  const risk = { level: (points >= 40 ? 3 : points >= 16 ? 2 : 1) as 1 | 2 | 3, items: worstFirst(riskItems) }

  const slopItems: CardItem[] = kept([
    ...(f?.slop ?? []).map((s): CardItem => ({ kind: s.kind, text: s.text, file: s.file, line: s.line, sev: s.kind === 'weakened' ? 'bad' : 'caution' })),
    ...(g.slop ?? []).map((s): CardItem => ({ kind: 'slop', text: s.text, file: s.file, line: s.line, sev: 'caution' })),
  ])
  const slop = card(slopItems, (x) => (x.kind === 'weakened' ? 16 : x.kind === 'todo' ? 4 : 8), { debug: 24 })

  const big = (s: Severity) => s === 'critical' || s === 'high'
  const sec: [CardItem, number][] = [
    ...(f?.vulns ?? []).map((v): [CardItem, number] => [
      { kind: v.ours ? 'cve' : 'oldcve', text: `${v.pkg} ${v.version} · ${v.cve ?? v.id}, ${v.severity}${v.ours ? '' : ' · already on main'}`, file: v.file, ctx: [{ source: v.url, where: v.id }], sev: big(v.severity) ? 'bad' : 'caution', ...(v.ours && big(v.severity) ? { blocker: true as const } : {}) },
      VULN[v.severity] / (v.ours ? 1 : 2), // already on main: flagged to fix, half the cost
    ]),
    ...(f?.secrets ?? []).map((s): [CardItem, number] => [{ kind: 'secret', text: s.ours ? s.text : `${s.text} · already on main`, file: s.file, line: s.line, sev: 'bad', ...(s.ours ? { blocker: true as const } : {}) }, s.ours ? 80 : 40]),
    ...(f?.patterns ?? []).map((p): [CardItem, number] => [{ kind: 'risky', text: p.text, file: p.file, line: p.line, sev: 'caution' }, 16]),
    ...(g.security ?? []).map((s): [CardItem, number] => [{ kind: 'security', text: s.text, file: s.file, line: s.line, ctx: s.ctx, sev: big(s.severity) ? 'bad' : 'caution', ...(s.severity === 'critical' ? { blocker: true as const } : {}) }, AGENT_SEC[s.severity]]),
    ...(f?.alerts ? [[{ kind: 'alerts', text: String(f.alerts), sev: 'caution' }, Math.min(16, 4 * f.alerts)] as [CardItem, number]] : []),
  ]
  const costs = new Map(sec)
  const security = card(kept(sec.map(([x]) => x)), (x) => costs.get(x) ?? 0, { oldcve: 30, risky: 48 }) // the repo's old ones cap: a PR isn't sunk by debt it didn't bring

  const total = Math.round((intent.score + slop.score + security.score) / 3)
  const blocked = [intent, slop, security].some((c) => c.items.some((x) => x.blocker)) || open.some((p) => p <= 1)
  const anyBad = [intent, slop, security].some((c) => c.items.some((x) => x.sev === 'bad')) || open.some((p) => p === 2)
  const rec = blocked || total < 50 ? 'no' : total < 80 || anyBad ? 'look' : 'yes'
  return { total, rec, little, intent, risk, slop, security }
}

/** A size fact's text is "+412 −96": over 400 lines changed costs 8, over 1000 costs 16. */
function sizeCost(text: string): number {
  const n = [...text.matchAll(/\d+/g)].reduce((a, m) => a + Number(m[0]), 0)
  return n > 1000 ? 16 : n > 400 ? 8 : 0
}

/** The priorities of the guide's issues not dismissed: an issue is known like a suggestion (its file and title). */
export const openIssues = (g: ReviewGuide, dropped: string[] = []): number[] =>
  g.steps.flatMap((s) => s.checks.flatMap((c) => (c.priority === undefined || dropped.includes(suggestionKey({ path: c.file, title: c.title ?? '' })) ? [] : [c.priority])))
