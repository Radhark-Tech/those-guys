// What a PR's guide and review read besides its diff, all found with no agent: the Jira or Linear issue it names, the
// meetings (and tasks they left) about it, the agent sessions on its branch; and what main finds in the PR itself for the
// scorecard (what it touches, leftovers on added lines, known holes from OSV, secrets, risky code, the repo's alerts).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fold, type ContextSource, type PrDetail, type PrFacts, type Project, type Severity } from '../shared/types'
import { branchSessions } from './history'
import { getMeeting, listMeetings } from './meetings'
import { execIn } from './platform'
import { gh } from './sync'
import { listTasks, trackerConnected, trackerIssue } from './tasks'
import { log } from './log'

/** A source and what the agent reads of it. */
export type Read = ContextSource & { text: string }
const MAX = 6000 // characters of one source the agent reads: a long summary or ticket is cut, not left out

/** Ticket keys the PR names in its branch, title, description or commits: BILL-212, or bill-212 as a task's branch writes it. */
export function ticketKeys(d: Pick<PrDetail, 'head' | 'title' | 'body' | 'commits'>): string[] {
  const text = [d.head, d.title, d.body, ...d.commits.map((c) => c.title)].join('\n')
  const keys = [...text.matchAll(/(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,7})(?![A-Za-z0-9])/g)]
    .map(([, p, n]) => `${p.toUpperCase()}-${n}`)
    .filter((k) => !/^(UTF|ISO|SHA|MD|RFC|CVE|GHSA|V|X|HTTP|TLS|ES|PR)-/.test(k)) // version and spec names, not tickets
  return [...new Set(keys)].slice(0, 3)
}

const cut = (s: string) => (s.length > MAX ? s.slice(0, MAX) + '\n…' : s)
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const cache = new Map<string, { at: number; list: Read[] }>()

/**
 * Every source found for the PR, with `on` from what the user left out (`off`). Kept 5 minutes per PR and branch: the
 * popover that starts a guide lists them, then the run reads them again.
 */
export async function gather(d: PrDetail, p: Project | undefined, off: string[] = [], fresh = false): Promise<Read[]> {
  const k = `${d.repo}#${d.number}@${d.head}`
  const hit = cache.get(k)
  const list = !fresh && hit && Date.now() - hit.at < 5 * 60_000 ? hit.list : await find(d, p)
  cache.set(k, { at: hit?.list === list ? hit.at : Date.now(), list })
  return list.map((x) => ({ ...x, on: !off.includes(x.id) }))
}

async function find(d: PrDetail, p: Project | undefined): Promise<Read[]> {
  const keys = ticketKeys(d)
  const out: Read[] = []
  const issues = await Promise.all(keys.map((k) => trackerIssue(k).catch(() => null)))
  for (const x of issues) if (x) out.push({ id: `${x.source}:${x.ref}`, kind: x.source, title: `${x.ref} · ${x.title}`, url: x.url, why: d.head.toLowerCase().includes(x.ref.toLowerCase()) ? 'key in the branch' : 'named in the PR', on: true, text: cut(`${x.title}\n${x.url}\n\n${x.text}`) })

  // tasks a meeting left: the one whose work started on this branch, or one that names the ticket
  const lowKeys = keys.map((k) => k.toLowerCase())
  const meetings = new Set<string>()
  for (const x of listTasks().filter((x) => x.source === 'meeting' && x.id && (x.branch === d.head || lowKeys.some((k) => fold(x.text).includes(k)))).slice(0, 3)) {
    const m = (() => { try { return getMeeting(x.id!) } catch { return null } })()
    meetings.add(x.id!)
    out.push({
      id: `task:${x.key}`, kind: 'task', title: x.text, meetingId: x.id, why: x.branch === d.head ? 'its work started on this branch' : 'names the ticket', on: true,
      text: [x.text, [x.owner && `Owner: ${x.owner}`, x.due && `Due: ${x.due}`, x.done ? 'Done' : 'Open'].filter(Boolean).join(' · '), m && `From the meeting "${m.meta.title}" (${day(m.meta.startedAt)})${x.at ? `, said at ${x.at}` : ''}.`].filter(Boolean).join('\n'),
    })
  }
  // the meetings those tasks came from, and the last 90 days' that name the ticket
  const since = Date.now() - 90 * 864e5
  for (const m of listMeetings()) {
    if (meetings.size >= 4) break
    if (meetings.has(m.id) || m.startedAt < since || !keys.length) continue
    const s = (() => { try { return getMeeting(m.id).summary ?? '' } catch { return '' } })()
    if (lowKeys.some((k) => fold(s).includes(k))) meetings.add(m.id)
  }
  for (const id of meetings) {
    const m = (() => { try { return getMeeting(id) } catch { return null } })()
    if (!m?.summary?.trim()) continue
    out.push({ id: `meeting:${id}`, kind: 'meeting', title: m.meta.title, meetingId: id, at: m.meta.startedAt, why: out.some((x) => x.meetingId === id) ? 'a task from it' : 'names the ticket', on: true, text: cut(`"${m.meta.title}", ${day(m.meta.startedAt)}\n\n${m.summary.trim()}`) })
  }

  // the agent sessions on the PR's branch in its project: what the person asked for, in order
  if (p) for (const s of await branchSessions(p.path, d.head).catch(() => [])) {
    out.push({ id: `session:${s.sessionId}`, kind: 'session', title: `${s.provider === 'claude' ? 'Claude' : 'Codex'} session, ${day(s.at)}`, at: s.at, why: 'on this branch', on: true, text: cut(`${s.title}\n\nThe user's prompts, in order:\n${s.prompts.slice(0, 15).map((x, i) => `${i + 1}. ${x.replace(/\s+/g, ' ').slice(0, 500)}`).join('\n')}`) })
  }
  return out
}

/** The sources and known holes as markdown beside the diff, for the agent; '' when there's nothing. */
export function contextMarkdown(list: Read[], f?: PrFacts): string {
  const on = list.filter((x) => x.on)
  const KIND = { jira: 'Jira issue', linear: 'Linear issue', meeting: 'Meeting', task: 'Task a meeting left', session: 'Agent session on this branch' }
  const parts = on.map((x) => `## [${x.id}] ${KIND[x.kind]}: ${x.title}\n${x.text}`)
  const vulns = f?.vulns ?? []
  if (vulns.length) parts.push(`## Known vulnerabilities at this commit (OSV)\n${vulns.map((v) => `- ${v.pkg} ${v.version} in ${v.file}: ${v.id}${v.cve ? ` (${v.cve})` : ''}, ${v.severity}${v.summary ? `: ${v.summary}` : ''}. ${v.url} (${v.ours ? 'added or bumped by this PR' : 'already on main'})`).join('\n')}`)
  return parts.length ? `# What the PR is about, besides its diff\n\nCite a source by its id in brackets, like "jira:BILL-212", or by its URL.\n\n${parts.join('\n\n')}\n` : ''
}

/** Whether a review could read more: no tracker connected, or no meeting recorded. */
export const missingSources = () => ({ tracker: !trackerConnected(), meetings: !listMeetings().length })

/* ---------- facts: what main finds in the PR itself ---------- */

type Added = { file: string; line: number; text: string; hunk: number }
/** The diff's added and removed lines, by file, with each added line's number in the new version. */
export function diffLines(diff: string): { added: Added[]; removed: { file: string; text: string }[] } {
  const added: Added[] = [], removed: { file: string; text: string }[] = []
  let file = '', n = 0, hunk = 0
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++ ')) file = l.slice(4).replace(/^b\//, '')
    else if (l.startsWith('--- ')) continue
    else if (l.startsWith('@@')) (n = Number(/\+(\d+)/.exec(l)?.[1] ?? 0)), hunk++
    else if (l.startsWith('+')) added.push({ file, line: n++, text: l.slice(1), hunk })
    else if (l.startsWith('-')) removed.push({ file, text: l.slice(1) })
    else if (l.startsWith(' ')) n++
  }
  return { added, removed }
}

const TEST = /(^|\/)(tests?|spec|__tests__)\/|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|\/)test_[^/]+\.py$/i
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|php|cs|scala|ex|exs|vue|svelte)$/i
const AREAS: [string, RegExp][] = [
  ['Auth paths', /(^|[/_.-])(auth|login|logout|session|oauth|sso|permission|rbac|acl|password)/i],
  ['Money paths', /(payment|billing|checkout|invoice|refund|charge|stripe|subscription|wallet|pricing|payout)/i],
  ['Infrastructure', /\.(tf|tfvars|hcl)$|(^|\/)(terraform|terragrunt|k8s|kubernetes|helm|charts|infra|deploy)\/|(^|\/)Dockerfile/i],
  ['CI workflows', /^\.github\/workflows\//],
  ['API routes', /(^|\/)(api|routes?|controllers?|endpoints?)\//i],
]
const MIGRATION = /(^|\/)(migrations?|migrate|alembic|db\/migrate)\/|\.sql$|schema\.prisma$/i
const names = (xs: string[]) => [...new Set(xs.map((x) => basename(x)))].slice(0, 3).join(', ') + (xs.length > 3 ? '…' : '')

/** What the PR touches, leftovers on its added lines, and the holes found at its commit in `cwd` (its checkout). */
export async function facts(d: PrDetail, diff: string, cwd: string | undefined): Promise<PrFacts> {
  const { added, removed } = diffLines(diff)
  const paths = d.files.map((f) => f.path)
  const risk: PrFacts['risk'] = []
  for (const [label, re] of AREAS) {
    const hit = paths.filter((p) => re.test(p))
    if (hit.length) risk.push({ kind: 'sensitive', text: `${label}: ${names(hit)}`, files: hit })
  }
  const mig = paths.filter((p) => MIGRATION.test(p))
  if (mig.length) risk.push({ kind: 'migration', text: `Database migration: ${names(mig)}`, files: mig })
  const tests = paths.filter((p) => TEST.test(p))
  const src = paths.filter((p) => CODE.test(p) && !TEST.test(p))
  const stem = (p: string) => basename(p).replace(/\.[^.]+$/, '').toLowerCase()
  const untested = src.filter((p) => !tests.some((t) => stem(t).includes(stem(p))))
  if (untested.length && src.length) risk.push({ kind: 'untested', text: `${untested.length} of ${src.length} changed files have no test changed alongside`, files: untested })
  if (d.additions + d.deletions > 400) risk.push({ kind: 'size', text: `+${d.additions} −${d.deletions}` })
  const failing = d.checks.filter((c) => c.state === 'fail').length
  if (failing) risk.push({ kind: 'ci', text: failing === 1 ? '1 check failing' : `${failing} checks failing` })

  const slop: PrFacts['slop'] = []
  for (const a of added) {
    if (!CODE.test(a.file)) continue
    if (/\bconsole\.(log|debug)\(|\bdebugger\b|^\s*print\(|\bbinding\.pry\b|\bdbg!\(|\bvar_dump\(|\bfmt\.Println\("?debug/i.test(a.text) && !TEST.test(a.file)) slop.push({ kind: 'debug', text: `${a.text.trim().slice(0, 60)} left in`, file: a.file, line: a.line })
    else if (/\b(TODO|FIXME|XXX|HACK)\b/.test(a.text)) slop.push({ kind: 'todo', text: `New ${/\bFIXME\b/.test(a.text) ? 'FIXME' : 'TODO'}: ${a.text.replace(/^.*?\b(TODO|FIXME|XXX|HACK)\b[:\s]*/, '').trim().slice(0, 60)}`, file: a.file, line: a.line })
  }
  const ASSERT = /\b(expect|assert\w*|should|toBe|toEqual|assertEquals|require\.(Equal|NoError))\b/
  for (const t of new Set([...added, ...removed].map((x) => x.file).filter((f) => TEST.test(f)))) {
    const gone = removed.filter((x) => x.file === t && ASSERT.test(x.text)).length
    const put = added.filter((x) => x.file === t && ASSERT.test(x.text)).length
    const skip = added.find((x) => x.file === t && /\.(skip|only)\(|\bxit\(|\bxdescribe\(|@pytest\.mark\.skip|\bt\.Skip\(/.test(x.text))
    if (skip) slop.push({ kind: 'weakened', text: `A test is skipped or narrowed: ${skip.text.trim().slice(0, 60)}`, file: t, line: skip.line })
    else if (gone > put) slop.push({ kind: 'weakened', text: `${gone - put} assertion${gone - put === 1 ? '' : 's'} removed`, file: t })
  }

  const tracked = cwd ? (await execIn('git', ['ls-files'], { cwd, timeout: 30_000 }).catch(() => ({ stdout: '' }))).stdout.split('\n').filter(Boolean) : []
  const [vulns, alerts] = await Promise.all([cwd ? osv(cwd, tracked, added).catch((e) => (log('prs', `osv: ${e?.message ?? e}`), [])) : [], openAlerts(d.repo)])
  return { risk, slop: slop.slice(0, 20), vulns, secrets: secrets(added, cwd, tracked, paths), patterns: patterns(added), alerts }
}

const SECRET: [string, RegExp][] = [
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Private key', /-----BEGIN (RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['Stripe live key', /\b(sk|rk)_live_[0-9a-zA-Z]{20,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Hard-coded secret', /\b(api[_-]?key|secret|token|passw(or)?d)\b["']?\s*[:=]\s*["'](?!\$\{|<|your|change|xxx|\*{3})[^"'\s]{12,}["']/i],
]
/** Files that hold secrets or state and shouldn't be in git. */
const SENSITIVE = /(^|\/)(\.env(\.(?!example|sample|template|dist|defaults)[\w.-]+)?|id_(rsa|ed25519|ecdsa|dsa)|credentials(\.json)?|kubeconfig|terraform\.tfstate(\.backup)?)$|\.(pem|p12|pfx|keystore|jks)$|(^|\/)\.kube\/config$/i
function secrets(added: Added[], cwd: string | undefined, tracked: string[], paths: string[]): PrFacts['secrets'] {
  const out: PrFacts['secrets'] = []
  for (const a of added) for (const [label, re] of SECRET) if (re.test(a.text)) { out.push({ text: `${label} in an added line`, file: a.file, line: a.line, ours: true }); break }
  if (cwd) {
    for (const f of tracked.filter((f) => SENSITIVE.test(f) && !/\.pub$/.test(f)).slice(0, 5)) out.push({ text: `${basename(f)} is in the repo`, file: f, ours: paths.includes(f) })
    const npmrc = join(cwd, '.npmrc')
    if (existsSync(npmrc) && /_authToken\s*=\s*[^$\s]/.test(readFileSync(npmrc, 'utf8'))) out.push({ text: '.npmrc holds a registry token', file: '.npmrc', ours: paths.includes('.npmrc') })
  }
  return out.slice(0, 10)
}

const PATTERNS: [string, RegExp][] = [
  ['eval() on a string', /(?<![\w.])eval\(|new Function\(/],
  ['A shell command built from a string', /\b(exec|execSync|spawnSync)\(\s*`[^`]*\$\{|subprocess\.\w+\([^)]*shell\s*=\s*True|\bos\.system\(/],
  ['SQL built from a string', /`\s*(SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{|\bf["'](SELECT|INSERT|UPDATE|DELETE)\b[^"']*\{|["'](SELECT|INSERT|UPDATE|DELETE)\b[^"']*["']\s*\+\s*\w/i],
  ['TLS verification turned off', /verify\s*=\s*False|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED|InsecureSkipVerify\s*:\s*true/],
  ['CORS open to any origin', /Access-Control-Allow-Origin["']?\s*[:,]\s*["']\*|\borigin\s*:\s*["']\*["']/i],
  ['Open to the whole internet (0.0.0.0/0)', /0\.0\.0\.0\/0/],
  ['A public bucket', /acl\s*=\s*"public-read/],
  ['IAM allowing every action', /"Action"\s*:\s*"\*"|actions\s*=\s*\[\s*"\*"\s*\]/],
  ['pull_request_target runs forks with secrets', /pull_request_target/],
]
function patterns(added: Added[]): PrFacts['patterns'] {
  const out: PrFacts['patterns'] = []
  for (const a of added) for (const [label, re] of PATTERNS) if (re.test(a.text)) { out.push({ text: label, file: a.file, line: a.line }); break }
  return out.slice(0, 8)
}

/** The repo's open Dependabot alerts, 0 when there are none or GitHub won't say (no access, not enabled). */
async function openAlerts(repo: string): Promise<number> {
  try {
    return Number(await gh('api', `repos/${repo}/dependabot/alerts?state=open&per_page=100`, '--jq', 'length')) || 0
  } catch {
    return 0
  }
}

/* ---------- OSV: every package pinned at the PR's commit, asked about in one batch ---------- */

type Pkg = { name: string; version: string; ecosystem: string; file: string }
const LOCKS: [RegExp, string, (s: string) => [string, string][]][] = [
  [/(^|\/)package-lock\.json$/, 'npm', (s) => {
    const j = JSON.parse(s)
    if (j.packages) return Object.entries<any>(j.packages).flatMap(([k, v]) => (k && v?.version && !v.link ? [[k.replace(/^.*node_modules\//, ''), String(v.version)] as [string, string]] : []))
    const walk = (deps: any): [string, string][] => Object.entries<any>(deps ?? {}).flatMap(([k, v]) => [[k, String(v.version)] as [string, string], ...walk(v.dependencies)])
    return walk(j.dependencies)
  }],
  [/(^|\/)bun\.lock$/, 'npm', (s) => [...s.matchAll(/"((?:@[^@"/]+\/)?[^@"/]+)": \["(?:@[^@"/]+\/)?[^@"/]+@([0-9][^"]*)"/g)].map((m) => [m[1], m[2]])],
  [/(^|\/)yarn\.lock$/, 'npm', (s) => [...s.matchAll(/^"?((?:@[^@\s"/]+\/)?[^@\s",]+)@[^\n]*:\n\s+version:? "?([^"\n]+)"?/gm)].map((m) => [m[1], m[2]])],
  [/(^|\/)pnpm-lock\.yaml$/, 'npm', (s) => [...s.matchAll(/^\s{2}'?\/?((?:@[^@\s'/]+\/)?[^@\s'/]+)@([0-9][^:'(\s]*)/gm)].map((m) => [m[1], m[2]])],
  [/(^|\/)requirements[^/]*\.txt$/, 'PyPI', (s) => [...s.matchAll(/^([A-Za-z0-9_.-]+)==([^\s;#]+)/gm)].map((m) => [m[1], m[2]])],
  [/(^|\/)poetry\.lock$/, 'PyPI', (s) => [...s.matchAll(/\[\[package\]\]\s*\nname = "([^"]+)"\s*\nversion = "([^"]+)"/g)].map((m) => [m[1], m[2]])],
  [/(^|\/)go\.sum$/, 'Go', (s) => [...s.matchAll(/^(\S+) v([^\s/]+) h1:/gm)].map((m) => [m[1], m[2]])],
  [/(^|\/)Cargo\.lock$/, 'crates.io', (s) => [...s.matchAll(/\[\[package\]\]\s*\nname = "([^"]+)"\s*\nversion = "([^"]+)"/g)].map((m) => [m[1], m[2]])],
  [/(^|\/)Gemfile\.lock$/, 'RubyGems', (s) => [...s.matchAll(/^ {4}([A-Za-z0-9_.-]+) \(([^)\s]+)\)$/gm)].map((m) => [m[1], m[2]])],
  [/(^|\/)composer\.lock$/, 'Packagist', (s) => (JSON.parse(s).packages ?? []).map((p: any) => [String(p.name), String(p.version).replace(/^v/, '')])],
]
const SEV: Record<string, Severity> = { CRITICAL: 'critical', HIGH: 'high', MODERATE: 'medium', MEDIUM: 'medium', LOW: 'low' }

async function osv(cwd: string, tracked: string[], added: Added[]): Promise<PrFacts['vulns']> {
  const pkgs: Pkg[] = []
  for (const f of tracked.filter((x) => !/node_modules\//.test(x))) {
    const lock = LOCKS.find(([re]) => re.test(f))
    if (!lock || pkgs.length > 5000) continue
    try {
      const seen = new Set<string>()
      for (const [name, version] of lock[2](readFileSync(join(cwd, f), 'utf8'))) {
        const k = `${name}@${version}`
        if (!seen.has(k)) (seen.add(k), pkgs.push({ name, version, ecosystem: lock[1], file: f }))
      }
    } catch {} // a lockfile it can't read: the others still count
  }
  if (!pkgs.length) return []
  const hits: { p: Pkg; id: string }[] = []
  for (let i = 0; i < pkgs.length; i += 1000) {
    const part = pkgs.slice(i, i + 1000)
    const r = await fetch('https://api.osv.dev/v1/querybatch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ queries: part.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })) }), signal: AbortSignal.timeout(20_000) })
    if (!r.ok) throw new Error(`OSV: HTTP ${r.status}`)
    const j = await r.json()
    ;(j.results ?? []).forEach((x: any, k: number) => (x?.vulns ?? []).forEach((v: any) => hits.push({ p: part[k]!, id: v.id })))
  }
  // a package is the PR's when one hunk of its lockfile (or manifest) adds both its name and its version.
  // ponytail: a lockfile hunk can hold neighbours; the base's lockfile, parsed the same, is the exact way if this misleads
  const ours = (p: Pkg) => {
    const byHunk = new Map<number, string>()
    for (const a of added) if (a.file === p.file || /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|Gemfile)$/.test(a.file)) byHunk.set(a.hunk, (byHunk.get(a.hunk) ?? '') + '\n' + a.text)
    return [...byHunk.values()].some((t) => t.includes(p.name) && t.includes(p.version))
  }
  const out: PrFacts['vulns'] = []
  for (const { p, id } of hits.slice(0, 40)) {
    const v = await fetch(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    const cve = (v?.aliases ?? []).find((a: string) => a.startsWith('CVE-'))
    const severity = SEV[String(v?.database_specific?.severity ?? '').toUpperCase()] ?? 'medium'
    out.push({ pkg: p.name, version: p.version, id, ...(cve ? { cve } : {}), severity, summary: String(v?.summary ?? '').slice(0, 200), url: `https://osv.dev/vulnerability/${id}`, file: p.file, ours: ours(p) })
  }
  // one row per package and advisory, worst and the PR's first
  const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 }
  return out.sort((a, b) => Number(b.ours) - Number(a.ours) || rank[a.severity] - rank[b.severity]).slice(0, 25)
}

/** Saved beside the review for the agent: the sources and holes, as contextMarkdown writes them. */
export const writeContext = (file: string, md: string) => (md ? (writeFileSync(file, md), file) : undefined)
