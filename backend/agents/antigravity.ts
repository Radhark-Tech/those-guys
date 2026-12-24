import { agyBin } from './agyCommand'
import { spawn } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import type { RunOptions } from './claude'
import type { Account, ModelInfo, RateLimit } from '../../shared/types'
import { AGY_HOME, CLAUDE, contextWindowOf, defaultModelOf } from './models'
import { killTree, slash } from '../platform'
import { upToRepo } from '../trust'
import { load, replaceFile, save } from '../store'
import { t } from '../../shared/i18n'
import { runAcp } from './acp'

/** `agy models`' stdout ("Fetching…" goes to stderr). */
function agyOut(args: string[]): Promise<string> {
  const child = spawn(agyBin(), args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
  const timer = setTimeout(() => killTree(child), 30_000)
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').at(-1) || `agy ${args[0]} exited ${code}`))
    })
  })
}

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const LEVEL = /-(low|medium|high|xhigh|max)$/
/** `agy models`: one `id\tName` line per model and level, grouped into one model per base with its levels as efforts. */
export function parseModels(out: string): ModelInfo[] {
  const by = new Map<string, ModelInfo>()
  for (const line of out.split('\n')) {
    const [id, name] = line.trim().split('\t')
    if (!name) continue
    const base = id.replace(LEVEL, '')
    // ponytail: agy reports no context window; Claude's from our list, 1M for Gemini, 200k otherwise
    const ctx = CLAUDE.find((c) => c.id === base)?.contextWindow ?? (base.startsWith('gemini') ? 1_000_000 : 200_000)
    const label = name.replace(/\s*\([^)]*\)$/, '')
    const m = by.get(base) ?? { id: base, label, description: `${label}, ${ctx >= 1e6 ? `${ctx / 1e6}M` : `${ctx / 1e3}k`} context.`, efforts: [], contextWindow: ctx }
    const level = id.match(LEVEL)?.[1]
    if (level) m.efforts.push(level)
    by.set(base, m)
  }
  for (const m of by.values()) m.efforts.sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b)) // agy lists high to low
  return [...by.values()]
}

/** The models the signed-in Antigravity offers; it takes both a base (with --effort) and a full id. */
export async function agyModelList(_a: Account): Promise<{ models: ModelInfo[]; default: string; known: string[] }> {
  const out = await agyOut(['models'])
  const models = parseModels(out)
  if (!models.length) throw new Error(t('agy listed no models (signed in?)'))
  return { models, default: models[0].id, known: [...models.map((m) => m.id), ...out.split('\n').map((l) => l.split('\t')[0].trim()).filter(Boolean)] }
}

/** `agy usage --json`: per-group 5h and weekly quota buckets (`remaining_fraction` → `utilization`, epoch-0 resets ignored). */
export function parseUsage(out: string, accountId: string): RateLimit[] {
  const data = JSON.parse(out)
  const groups: any[] = data?.command?.data?.groups ?? []
  const rows: RateLimit[] = []
  for (const g of groups) {
    const buckets: any[] = Array.isArray(g?.buckets) ? [...g.buckets] : []
    buckets.sort((a, b) => Number(b?.window === '5h') - Number(a?.window === '5h'))
    for (const b of buckets) {
      if (typeof b?.id !== 'string' || typeof b?.remaining_fraction !== 'number') continue
      const utilization = Math.min(1, Math.max(0, 1 - b.remaining_fraction))
      const ms = typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : 0
      const resetsAt = Number.isFinite(ms) && ms > 0 ? ms / 1000 : undefined
      rows.push({ accountId, kind: b.id, utilization, resetsAt, status: utilization >= 1 ? 'rejected' : 'allowed' })
    }
  }
  return rows
}

/** Account quota from `agy usage --json` (no prompt is sent). */
export async function agyUsage(account: Account): Promise<RateLimit[]> {
  return parseUsage(await agyOut(['usage', '--json']), account.id)
}

/**
 * One quick answer, like claudeOnce: headless agy in a temp folder, the prompt on stdin (a long one won't fit Windows'
 * command line), slash commands off. Anything it would need permission for is denied, so it only answers.
 */
export function agyOnce(prompt: string, signal: AbortSignal, model?: string, effort?: string): Promise<string> {
  const child = spawn(agyBin(), [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json'],
    { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  child.stdin.on('error', () => {})
  const stop = () => killTree(child)
  signal.addEventListener('abort', stop, { once: true })
  let text = ''
  let err = ''
  child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
  return new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on('line', (line) => {
      let m: any
      try { m = JSON.parse(line) } catch { return }
      if (m.event === 'step_update' && m.step_update?.step_type === 'agent_response') text += m.step_update.text_delta ?? ''
      if (m.event !== 'result') return
      child.stdin.end()
      if (m.result?.status === 'SUCCESS') resolve(String(m.result.response ?? text).trim())
      else reject(new Error(m.result?.error || m.result?.status || 'agy failed'))
    })
    child.on('error', reject)
    child.on('close', () => {
      signal.removeEventListener('abort', stop)
      reject(new Error(signal.aborted ? 'agy took too long' : err.trim().split('\n').at(-1) || 'agy exited')) // a no-op once settled
    })
    child.stdin.write(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n')
  })
}

const ADDED = 'agy-rules.json' // one-time allow rules the app wrote into agy's settings.json before ACP

/** At start: drops the one-time allow rules the app wrote into agy's settings.json before it ran agy over ACP and a crash left there. */
// ponytail: migration from the stream-json runner (0.72 and older); drop once nobody upgrades from those
export function agySweep() {
  const left = load<string[]>(ADDED, [])
  if (!left.length) return
  const file = join(AGY_HOME, 'settings.json')
  let s: any
  try {
    s = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e: any) {
    if (e?.code === 'ENOENT') save(ADDED, [])
    return // never clobber a file we can't read
  }
  const allow: unknown = s.permissions?.allow
  if (Array.isArray(allow) && allow.some((r) => left.includes(r))) {
    const next = allow.filter((r) => !left.includes(r))
    if (next.length) s.permissions.allow = next
    else if (delete s.permissions.allow && !Object.keys(s.permissions).length) delete s.permissions // leave no trace in the user's own settings
    writeFileSync(file + '.tmp', JSON.stringify(s, null, 2) + '\n', { mode: 0o600 })
    replaceFile(file + '.tmp', file)
  }
  save(ADDED, [])
}

const NOAUTO_FILE = 'agy-noauto.json'
const NO_AUTO = /--mode auto is (?:not available|unavailable)/
let logsRead = false // agy's logs once per start, until a session says which modes it has
/** Whether Google left agy's auto mode off for this sign-in: the last session said so, or before any, agy's own logs. */
export function autoOff(): boolean {
  const known = load<boolean | null>(NOAUTO_FILE, null)
  if (known != null || logsRead) return !!known
  logsRead = true
  const dir = join(AGY_HOME, 'log')
  try {
    if (!readdirSync(dir).some((f) => NO_AUTO.test(readFileSync(join(dir, f), 'utf8')))) return false
  } catch {
    return false
  }
  save(NOAUTO_FILE, true)
  return true
}
const told = new Set<string>() // accounts already told they have no auto mode

/**
 * Wildcard allow rules in agy's settings.json, which would let a read-only run write or run things without asking: agy has
 * no deny rules per session, so with one of these it can't be held to reading.
 */
// ponytail: an exact rule (one command, one file) is let through: the user approved that very action before
export function writeRules(): string[] {
  let allow: unknown
  try {
    allow = JSON.parse(readFileSync(join(AGY_HOME, 'settings.json'), 'utf8')).permissions?.allow
  } catch {
    return []
  }
  return (Array.isArray(allow) ? allow : []).filter((r): r is string => typeof r === 'string' && /^(?!read_file\(|read_url\()\w+\(.*\*.*\)$/s.test(r))
}

/**
 * What a folder brings that agy would run by itself (hooks, MCP servers, plugins). agy 1.6.4 loads these from the folder
 * it's in and its repo's root, trusted or not, and has no switch to leave them out. Skills, rules and notes are only text.
 */
export function agySettingsIn(cwd: string): string[] {
  if (!existsSync(cwd)) return []
  return readdirSync(cwd).filter((d) => /^[._]agents?$/i.test(d)).flatMap((d) => {
    const at = lstatSync(join(cwd, d))
    if (at.isSymbolicLink()) return [d]
    return at.isDirectory() ? readdirSync(join(cwd, d)).filter((f) => !/^(skills|rules|workflows|\.ds_store|.*\.md)$/i.test(f)).map((f) => `${d}/${f}`) : []
  })
}

const READ_ONLY = 'This run is read-only. Never create, edit or delete files and never run shell commands: read, list and search files only. Anything else is refused and ends your turn.'
const MODE: Partial<Record<RunOptions['mode'], string>> = { acceptEdits: 'accept-edits', auto: 'auto', plan: 'plan' }

/**
 * One turn over `agy acp`: it asks before each tool it needs approval for, like Claude, and the chat's instructions are
 * its system prompt. agy offers allow-once only, so "don't ask again" is kept by the app for the chat's session.
 */
export function runAntigravity(o: RunOptions): Promise<void> {
  const dirs = o.dirs ?? []
  if (o.untrusted) {
    let files: string[]
    try {
      files = [...upToRepo(o.cwd), ...dirs].flatMap(agySettingsIn)
    } catch (e: any) {
      return Promise.resolve(o.emit({ t: 'error', text: e.message }))
    }
    if (files.length) return Promise.resolve(o.emit({ t: 'error', text: t("Antigravity can't work here safely: it would run what someone else put in {files}. Pick another agent.", { files: files.join(', ') }) }))
  }
  if (o.mode === 'review') {
    const rules = writeRules()
    if (rules.length) return Promise.resolve(o.emit({ t: 'error', text: t("Antigravity can't do read-only work here: agy's settings allow {rules} without asking. Remove them with /permissions in agy, or pick another agent.", { rules: rules.join(', ') }) }))
  }
  const system = [o.instructions, o.mode === 'review' && READ_ONLY].filter(Boolean).join('\n\n')
  const args = ['acp', ...dirs.flatMap((d) => ['--add-dir', d]), ...(o.mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : [])]
  const window = () => contextWindowOf(o.account, !o.model || o.model === 'default' ? defaultModelOf(o.account) : o.model)
  return runAcp(o, {
    child: spawn(agyBin(), args, { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }),
    cwd: o.cwd,
    name: 'Antigravity',
    startFailed: (error) => t('Could not start agy: {error}. Is it installed and on PATH?', { error }),
    exited: t('agy exited before the turn finished.'),
    refused: t('Antigravity refused to go on.'),
    lost: t('Antigravity lost the earlier conversation and started a new one.'),
    ...(system && { newSession: { _meta: { antigravity: { systemPrompt: { append: system } } } } }),
    setup: async (set, modes) => {
      let mode = MODE[o.mode] ?? 'default'
      if (modes.length) {
        const off = !modes.includes('auto')
        save(NOAUTO_FILE, off)
        if (off && mode === 'auto') {
          mode = 'default'
          if (!told.has(o.account.id)) told.add(o.account.id), o.emit({ t: 'notice', text: t('This Antigravity account has no auto mode, so it runs in the default mode.') })
        }
      }
      // a model id may carry its level (gemini-4-argon-high): the session takes the base and the level apart
      const level = o.model?.match(LEVEL)?.[1]
      const effort = o.effort || level
      const base = o.model?.replace(LEVEL, '')
      // a model with one level is offered whole (gpt-oss-120b-medium)
      if (base && base !== 'default' && !(await set('model', base)) && effort) await set('model', `${base}-${effort}`)
      if (effort) await set('thought_level', effort)
      await set('mode', mode)
    },
    ctxOf: (u) => (u.inputTokens ? Math.round((u.inputTokens / window()) * 100) : undefined),
    // plan mode writes the plan to a Markdown file in its brain folder
    planOf: (reply, tools) => {
      const brain = slash(join(AGY_HOME, 'brain')) + '/'
      const file = tools.map((u) => String(u.rawInput?.Path ?? '')).findLast((p) => slash(p).startsWith(brain) && p.endsWith('.md'))
      try { return (file && readFileSync(file, 'utf8').trim()) || reply } catch { return reply }
    },
  })
}
