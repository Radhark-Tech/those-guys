import { spawn } from 'node:child_process'
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { questionReply } from './asyncQuestions'
import type { RunOptions } from './claude'
import { codexHome, codexModels, contextWindowOf, defaultModelOf, offersFast } from './models'
import type { Account, ModelInfo, PermissionMode, RateLimit } from '../../shared/types'
import { planStep } from '../../shared/types'
import { inHost, isWin, killTree, pathFor, wslEnv } from '../platform'
import { upToRepo } from '../trust'
import { lookupMiss, shell } from './shell'
import { updateCmd } from './versions'
import { t } from '../../shared/i18n'

// Warnings Codex prints on every run that say nothing about this chat.
// Auto-review's approvals too: one per command outside the sandbox; denials still show (denied()).
const NOISE = /unrecognized configuration setting|Under-development features|suppress_unstable_features_warning|^Automatic approval review approved/

const itemTool = (it: any): { name: string; summary: string } => {
  switch (it.type) {
    case 'commandExecution': return { name: 'Bash', summary: shell(it.command) }
    case 'fileChange': return { name: 'Edit', summary: (it.changes ?? []).map((c: any) => c.path).join(', ') }
    case 'mcpToolCall': return { name: `${it.server ?? 'mcp'}:${it.tool ?? ''}`, summary: '' }
    case 'webSearch': return { name: 'WebSearch', summary: it.query ?? '' }
    default: return { name: it.type, summary: '' }
  }
}
const SILENT = new Set(['agentMessage', 'reasoning', 'userMessage', 'plan'])

/** The chat's mode as Codex's own presets: Read Only asks before any write, Auto lets Codex's auto-reviewer approve leaving the sandbox. */
const POLICY: Record<PermissionMode, object> = {
  agent: {}, // the user's config.toml decides
  // these ask you, not the auto-reviewer a config.toml may name
  default: { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  acceptEdits: { sandbox: 'workspace-write', approvalPolicy: 'untrusted', approvalsReviewer: 'user' }, // edits run, commands outside Codex's trusted set ask
  // leaving the sandbox goes to Codex's auto-reviewer, like Claude's auto; network on, else gh/npm/git fetch fail on DNS and Codex goes reading docs instead
  auto: { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', config: { 'sandbox_workspace_write.network_access': true } },
  dontAsk: {}, // the user's config.toml decides what runs; whatever would ask is declined (answer)
  bypassPermissions: { sandbox: 'danger-full-access', approvalPolicy: 'never' },
  plan: { sandbox: 'read-only', approvalPolicy: 'never' },
  review: { sandbox: 'read-only', approvalPolicy: 'never' },
}

/** Codex keeps a folder's trust by its real path. */
const real = (p: string) => { try { return realpathSync(p) } catch { return p } }

const inputOf = (text: string, images: string[] = [], skill?: RunOptions['skill']) => [
  ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
  ...images.map((path) => ({ type: 'localImage', path })),
  ...(skill ? [{ type: 'skill', ...skill }] : []),
]

/**
 * `codex app-server` doesn't report rate limits per turn, but Codex logs them (what /status shows) in the thread's
 * rollout file: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl, `token_count` events.
 */
const rollouts = new Map<string, string>()
function readLimits(home: string, thread: string) {
  try {
    let f = rollouts.get(thread)
    if (!f) {
      const dir = join(home, 'sessions')
      const hit = (readdirSync(dir, { recursive: true }) as string[]).find((p) => p.endsWith(`${thread}.jsonl`))
      if (!hit) return null
      rollouts.set(thread, (f = join(dir, hit)))
    }
    const latest = (lines: string[]) => {
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"rate_limits"')) continue
        const r = JSON.parse(lines[i]).payload?.rate_limits
        if (r) return [r.primary, r.secondary].filter(Boolean) as { used_percent: number; window_minutes: number; resets_at?: number }[]
      }
      return null
    }
    // the newest token_count is near the end: its last 256KB (less its cut first line), the whole file only if none is there
    const fd = openSync(f, 'r')
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, 262_144))
    try {
      readSync(fd, buf, 0, buf.length, size - buf.length)
    } finally {
      closeSync(fd)
    }
    const tail = buf.toString('utf8').trimEnd().split('\n')
    if (buf.length === size) return latest(tail)
    return latest(tail.slice(1)) ?? latest(readFileSync(f, 'utf8').trimEnd().split('\n'))
  } catch {}
  return null
}

/**
 * `codex <args>` as a chat in `cwd` runs it: inside WSL that Linux's codex (from a login shell), with its own ~/.codex
 * unless the account has a folder of its own.
 */
function spawnCodex(a: Account, args: string[], cwd?: string) {
  const h = inHost('codex', args, cwd, true)
  const env = { ...process.env, ...(h.wsl && !a.configDir ? {} : { CODEX_HOME: codexHome(a) }) }
  return spawn(h.cmd, h.args, {
    cwd: h.wsl ? undefined : cwd,
    env: h.wsl ? { ...env, WSLENV: wslEnv(env, ['CODEX_HOME'], ['CODEX_HOME']) } : env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: isWin && !h.wsl, // npm installs codex.cmd on Windows
    windowsHide: true,
  })
}

/**
 * The models this codex offers, asked over `codex app-server` (`model/list`), of the codex that runs in `cwd`. Not
 * models_cache.json: other codex builds (ChatGPT.app bundles an older one) rewrite that shared file with their own, shorter list.
 */
export function codexModelList(a: Account, cwd?: string): Promise<{ models: ModelInfo[]; default: string; known: string[] }> {
  return appServerCall(a, 'model/list', cwd).then((r) => {
    const models: ModelInfo[] = (r.data as any[]).filter((m) => !m.hidden).map((m) => ({
      id: m.model,
      supportsFast: offersFast(m.serviceTiers, m.additionalSpeedTiers),
      label: m.displayName ?? m.model,
      description: m.description ?? '',
      efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort),
      contextWindow: codexModels(a).find((c) => c.id === m.model)?.contextWindow ?? 272_000, // model/list doesn't say; the cache usually does
    }))
    return { models, default: (r.data.find((m: any) => m.isDefault) ?? r.data[0]).model, known: r.data.map((m: any) => m.model) }
  })
}

/** What /status shows (5h and weekly % used), asked over `codex app-server`: no prompt is sent. */
export async function codexUsage(a: Account): Promise<RateLimit[]> {
  const r = (await appServerCall(a, 'account/rateLimits/read')).rateLimits
  return [r?.primary, r?.secondary].filter(Boolean).map((w: any) => ({ accountId: a.id, kind: windowKind(w.windowDurationMins), utilization: w.usedPercent / 100, resetsAt: w.resetsAt, status: 'allowed' }))
}
const windowKind = (mins: number) => (mins === 300 ? 'five_hour' : mins === 10080 ? 'seven_day' : `${mins}m`)

type CodexSkill = { name: string; description: string; path: string }
const skillsCache = new Map<string, { at: number; p: Promise<CodexSkill[]> }>()
/** Codex discovers account, project and plugin skills, including their enabled state and parsed descriptions. */
export function codexSkills(a: Account, cwd: string): Promise<CodexSkill[]> {
  const key = `${a.id}:${codexHome(a)}:${cwd}`
  const hit = skillsCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.p
  const p = appServerCall(a, 'skills/list', cwd, { cwds: [pathFor(cwd, cwd)] }).then((r) => {
    const seen = new Set<string>()
    return r.data.flatMap((d: any) => d.skills).filter((s: any) => {
      if (!s.enabled || seen.has(s.name)) return false
      seen.add(s.name)
      return true
    }).map((s: any) => ({ name: s.name, description: s.interface?.shortDescription || s.shortDescription || s.description, path: s.path }))
  })
  skillsCache.set(key, { at: Date.now(), p })
  void p.catch(() => skillsCache.delete(key))
  return p
}

/** The app's `/skill args` becomes Codex's explicit skill input, with the exact file chosen by its discovery. */
export async function expandCodexSkill(a: Account, cwd: string, text: string): Promise<{ text: string; skill: NonNullable<RunOptions['skill']> } | null> {
  const [, name, rest = ''] = text.trim().match(/^\/(\S+)\s*([\s\S]*)$/) ?? []
  if (!name) return null
  const s = (await codexSkills(a, cwd).catch(() => [])).find((s) => s.name === name)
  return s ? { text: `$${s.name}${rest ? ' ' + rest : ''}`, skill: { name: s.name, path: s.path } } : null
}

/**
 * One JSON-RPC request to a short-lived `codex app-server`. With `until`, it hands the result to `until.result` and
 * resolves with the params of the `until.method` notification instead (a sign-in finishing).
 */
export function appServerCall(a: Account, method: string, cwd?: string, params: object = {}, until?: { method: string; result: (r: any) => void; ms: number }, flags: string[] = []): Promise<any> {
  const child = spawnCodex(a, [...flags, 'app-server'], cwd)
  child.stderr.resume() // unread, it would fill and stall the server
  child.stdin.on('error', () => {})
  const done = new Promise<any>((resolve, reject) => {
    createInterface({ input: child.stdout }).on('line', (l) => {
      let m: any
      try { m = JSON.parse(l) } catch { return }
      if (m.id === 2) m.error ? reject(new Error(m.error.message)) : until ? until.result(m.result) : resolve(m.result)
      else if (until && m.method === until.method) resolve(m.params)
    })
    child.on('error', reject)
    child.on('exit', () => reject(new Error('codex app-server exited')))
    setTimeout(() => reject(new Error(`codex ${method} timed out`)), until?.ms ?? 30_000).unref()
  })
  for (const msg of [{ id: 1, method: 'initialize', params: { clientInfo: { name: 'those-guys', version: '0' } } }, { method: 'initialized' }, { id: 2, method, params }])
    child.stdin.write(JSON.stringify(msg) + '\n')
  return done.finally(() => killTree(child))
}

/** The folders whose trust decides whether Codex loads `cwd`'s own .codex settings (it and its parents up to the repo), as Codex names them. */
const trustDirs = (cwd: string) => upToRepo(real(cwd)).map((d) => pathFor(cwd, d))
/**
 * Flags before a codex command run in someone else's code: its .codex settings (MCP servers, which start outside the sandbox) aren't
 * loaded, whatever the user's config says of the project it's a worktree of. A turn says the same in its thread's config.
 */
export const distrust = (cwd: string) => ['-c', `projects={${trustDirs(cwd).map((d) => `${d.includes("'") ? JSON.stringify(d) : `'${d}'`}={trust_level='untrusted'}`).join(',')}}`]

/** `codex <args>`'s output; fails with its last error line. */
export function codexCli(a: Account, args: string[], cwd?: string): Promise<string> {
  const child = spawnCodex(a, args, cwd)
  child.stdin.on('error', () => {})
  child.stdin.end()
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').at(-1) || `codex exited ${code}`))))
  })
}

/** The model list comes from Codex's server-side cache, which can name models newer than the installed CLI. Stays English: the chat pane parses "Update it with:". */
const withHint = (text: string, cwd: string) =>
  /not supported when using Codex/.test(text) ? `${text}\n\nThis model is newer than your codex CLI. Update it with: ${updateCmd('codex', cwd)}` : text

/**
 * One turn over `codex app-server` (JSON-RPC, one JSON object per line on stdio): start or resume the thread,
 * start the turn, and `turn/steer` whatever the user sends while it runs. One process per turn.
 * Approvals and plan-mode questions ask in the chat like Claude's; a plan is offered once its turn completes.
 */
/**
 * One quick answer, Codex's claudeOnce: `codex exec` with none of the user's config (MCP servers, rules), apps, browser or
 * computer use, nothing saved, read-only in a temp folder. The agent's own prompt and tools stay (exec can't drop them).
 */
export function codexOnce(a: Account, model: string, effort: string, prompt: string, signal: AbortSignal): Promise<string> {
  const child = spawnCodex(a, ['exec', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only', '-m', model,
    '-c', `model_reasoning_effort="${effort}"`, '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use', '-'], tmpdir())
  signal.addEventListener('abort', () => killTree(child))
  child.stdin.on('error', () => {})
  child.stdin.end(prompt)
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(signal.aborted ? 'timed out' : err.trim().split('\n').at(-1) || `codex exited ${code}`))))
  })
}

/** app-server's camelCase back to the snake_case of Codex's own events (keys, and the enum values that differ) */
const snake = (v: any, key = ''): any =>
  Array.isArray(v) ? v.map((x) => snake(x))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase()), snake(x, k)]))
    : typeof v === 'string' && ['type', 'source', 'protocol'].includes(key) ? v.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase()) : v

export function runCodex(o: RunOptions): Promise<void> {
  // "Default" follows codex's own pick: codex has no 'default' model id and refuses it
  const model = !o.model || o.model === 'default' ? defaultModelOf(o.account) : o.model
  // An orchestrator's crew tools: a stdio MCP server for this run only, its tools allowed without asking, long waits allowed.
  // ponytail: not for WSL projects (the socket is on this side); Windows passes these through cmd.exe untested.
  const toml = (v: unknown) => JSON.stringify(v) // JSON strings and arrays are TOML too
  // Codex can't drop tools by name: an orchestrator (no edits) runs read-only and its patches are declined; a worker's questions go back as errors
  const noEdits = o.disallow?.includes('Edit')
  const crew = o.mcp
    ? [`command=${toml(o.mcp.command)}`, `args=${toml(o.mcp.args)}`, 'tool_timeout_sec=1800', 'default_tools_approval_mode="approve"',
      ...(o.mcp.env ? [`env={${Object.entries(o.mcp.env).map(([k, v]) => `${k}=${toml(v)}`).join(',')}}`] : [])].flatMap((kv) => ['-c', `mcp_servers.crew.${kv}`])
    : []
  // its plan tool (off by default in app-server) is what the chat's Steps strip shows; a codex that doesn't know the key ignores it
  const child = spawnCodex(o.account, [...crew, '-c', 'tools.update_plan={enabled=true}', 'app-server'], o.cwd)
  const input = (text: string, images?: string[], skill?: RunOptions['skill']) => inputOf(text, images?.map((p) => pathFor(o.cwd, p)), skill)
  let stderr = ''
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)))
  child.stdin.on('error', () => {}) // a write after the server exited must not crash main

  let nextId = 0
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  const write = (msg: object) => child.stdin.writable && child.stdin.write(JSON.stringify(msg) + '\n')
  const request = (method: string, params: object, resolve: (v: any) => void, reject: (e: Error) => void) => {
    const id = ++nextId
    waiting.set(id, { resolve, reject })
    write({ id, method, params })
  }
  const call = (method: string, params: object) =>
    new Promise<any>((resolve, reject) => request(method, params, resolve, reject))

  let thread = o.resume
  let turnId: string | undefined
  let over = false
  let lastInput = 0
  let wrote = 0 // tokens, over the turn's model calls
  let window = 0
  let plan = ''
  const summaries = new Map<string, string>() // item id → what it does, for its approval prompt
  const overrides = new Set<Promise<boolean>>() // actions the auto-reviewer blocked, asked to the user; true = allowed once the turn was over
  let turnOver = false
  const structured = new Set<string>()
  const seen = new Set<string>()
  const cards = new Set<() => void>()
  let streaming: string | undefined
  const closeCards = () => {
    for (const close of cards) close()
    cards.clear()
  }
  const questions = (it: any, itemTurn?: string) => {
    if (typeof it.id !== 'string' || !it.id || it.delivery !== 'async' || !Array.isArray(it.questions)) return false
    const expectedTurnId = turnId
    let valid = false
    for (const [index, q] of it.questions.entries()) {
      if (typeof q?.title !== 'string' || !q.title.trim()) continue
      // A question flushes queued UI events immediately. Clear only its own preview first.
      if (!valid && streaming === it.id) o.onTextDelta?.('', true)
      valid = true
      const id = JSON.stringify(['request_user_input_async', it.id, index])
      if (!expectedTurnId || !thread || turnOver || over || o.signal.aborted || (itemTurn && itemTurn !== expectedTurnId) ||
          !o.onAsyncQuestion || o.disallow?.includes('AskUserQuestion') || seen.has(id)) continue
      seen.add(id)
      const options = (Array.isArray(q.options) ? q.options : []).flatMap((label: unknown) =>
        typeof label === 'string' && label.trim() ? [{ label, description: '' }] : [])
      cards.add(o.onAsyncQuestion({ question: q.title, header: 'Codex', options, multiSelect: false }, id, (answer, ack) => {
        if (turnOver || over || o.signal.aborted || turnId !== expectedTurnId || !child.stdin.writable) return ack(false)
        // Commit in wire order, even when the ACK and turn/completed share a stdout chunk.
        request('turn/steer', { threadId: thread, expectedTurnId, input: input(questionReply(id, q.title, answer)) },
          (result) => ack(result?.turnId === expectedTurnId), () => ack(false))
      }))
    }
    return valid
  }
  /** the turn is over: let the server exit (EOF), and make sure it does */
  const finish = () => {
    if (over) return
    over = true
    closeCards()
    child.stdin.end()
    setTimeout(() => child.exitCode == null && killTree(child), 3000).unref()
  }

  o.signal.addEventListener('abort', () => {
    closeCards()
    if (turnId && thread) call('turn/interrupt', { threadId: thread, turnId }).catch(() => {})
    else killTree(child)
    setTimeout(() => child.exitCode == null && killTree(child), 3000).unref()
  })
  o.onLive?.({
    steer: async (text, images) => {
      if (!turnId || !thread || over || o.signal.aborted) return false
      try {
        const s = text.trimStart().startsWith('/') ? await expandCodexSkill(o.account, o.cwd, text) : null
        if (!turnId || !thread || over || o.signal.aborted) return false
        await call('turn/steer', { threadId: thread, input: input(s?.text ?? text, images, s?.skill), expectedTurnId: turnId })
        return true
      } catch {
        return false // the turn ended meanwhile, or can't be steered (review, compact)
      }
    },
  })

  const turn = async (text: string, images?: string[], skill?: RunOptions['skill']) => {
    const collaborationMode = { mode: o.mode === 'plan' ? 'plan' : 'default', settings: { model, reasoning_effort: o.effort || null, developer_instructions: null } }
    turnOver = false
    turnId = undefined
    turnId = (await call('turn/start', { threadId: thread, input: input(text, images, skill), effort: o.effort, serviceTier: o.fast === undefined ? undefined : o.fast ? 'priority' : 'default', collaborationMode })).turn.id
  }
  const fail = (err: Error) => {
    if (!o.signal.aborted && !over) o.emit({ t: 'error', text: withHint(`Codex: ${err.message}`, o.cwd) })
    finish()
  }
  const end = () => o.emit({ t: 'turn_end', ctx: Math.round((lastInput / (window || contextWindowOf(o.account, model))) * 100), ...(wrote && { tokens: wrote }) })
  /** Plan mode's proposed plan: approving ends the turn and the chat implements it next turn; feedback keeps planning. */
  const offer = async (text: string) => {
    const r = await o.askPlan(text)
    if (o.signal.aborted) return finish()
    if ('feedback' in r && r.feedback) return turn(r.feedback).catch(fail)
    end()
    finish()
  }

  /** Requests from the server: approvals and plan-mode questions, answered in the chat. */
  const answer = async (method: string, p: any) => {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const cmd = method === 'item/commandExecution/requestApproval'
      if ((!cmd && noEdits) || o.mode === 'dontAsk') return { decision: 'decline' }
      const d = await o.askPermission(cmd ? 'Bash' : 'Edit', (cmd ? shell(p.command) : '') || summaries.get(p.itemId) || p.reason || '')
      return { decision: o.signal.aborted ? 'cancel' : d === 'allow' ? 'accept' : d === 'always' ? 'acceptForSession' : 'decline' }
    }
    // Codex asking for more than its sandbox gives (folders, network)
    if (method === 'item/permissions/requestApproval') {
      const want = p.permissions ?? {}
      const paths = [...(want.fileSystem?.write ?? []), ...(want.fileSystem?.read ?? [])]
      const d = o.mode === 'dontAsk' ? 'deny' : await o.askPermission('Bash', [p.reason, paths.join(', '), want.network?.enabled && t('network access')].filter(Boolean).join(' · '))
      const granted = d === 'deny' || o.signal.aborted ? {} : Object.fromEntries(Object.entries(want).filter(([, v]) => v != null))
      return { permissions: granted, scope: d === 'always' ? 'session' : 'turn' }
    }
    // An MCP server asking through Codex: a yes/no (its tool's approval, a link to open) asks in the chat.
    if (method === 'mcpServer/elicitation/request') {
      const no = { action: 'decline', content: null, _meta: null }
      if (o.mode === 'dontAsk') return no
      // ponytail: a form with fields or a verification challenge is declined with a notice; ask its fields in the chat once an MCP server needs them
      if (p.mode === 'openai/userVerification' || Object.keys(p.requestedSchema?.properties ?? {}).length) {
        o.emit({ t: 'notice', text: t("{server} asked for input this app can't show yet, so it was declined: {message}", { server: p.serverName, message: p.message ?? p.title ?? '' }) })
        return no
      }
      const d = await o.askPermission(`mcp__${p.serverName}`, [p.message, p.url].filter(Boolean).join('\n'))
      return o.signal.aborted ? { ...no, action: 'cancel' } : d === 'deny' ? no : { action: 'accept', content: p.mode === 'url' ? null : {}, _meta: null }
    }
    if (method === 'item/tool/requestUserInput') {
      if (o.disallow?.includes('AskUserQuestion')) throw new Error("You can't ask the user. End your turn with the question; the orchestrator answers it.")
      const qs: any[] = p.questions ?? []
      const a = await o.askQuestions(qs.map((q) => ({ question: q.question, header: q.header, options: q.options ?? [], multiSelect: false })))
      return { answers: Object.fromEntries(qs.map((q) => [q.id, { answers: a?.[q.question] ? [a[q.question]] : [] }])) }
    }
    throw new Error('not supported by this client')
  }

  /** Auto mode's reviewer said no: the user can still allow that one action, and Codex is told so it tries again. */
  const denied = (p: any) => {
    const a = p.action ?? {}
    const what = a.command ?? a.argv?.join(' ') ?? a.files?.join(', ') ?? a.target ?? (a.toolName && `${a.server}: ${a.toolName}`) ?? a.reason ?? summaries.get(p.targetItemId) ?? ''
    const ask = o.askPermission(a.type === 'applyPatch' ? 'Edit' : 'Bash', [t("Codex's auto-reviewer blocked this. Allow it anyway?"), p.review?.rationale, what].filter(Boolean).join('\n'))
      .then(async (d) => {
        if (d === 'deny' || o.signal.aborted || !thread) return false
        await call('thread/approveGuardianDeniedAction', { threadId: thread, event: { id: p.reviewId, turn_id: p.turnId, status: 'denied', action: snake(a) } })
        return turnOver
      })
      .catch(() => false)
    overrides.add(ask)
  }
  /** The turn is over: an action allowed only now gets one more turn to run in; a plan is offered; else the chat's turn ends. */
  const completed = async (done: any, proposed: string) => {
    turnOver = true
    // Failure is final even if the user aborts while deciding an override.
    if (done.status === 'failed') o.onFailure?.()
    closeCards()
    const late = (await Promise.all(overrides)).some(Boolean)
    overrides.clear()
    if (o.signal.aborted) return finish()
    if (late && done.status !== 'failed') return turn('I allowed the action the reviewer blocked. Go ahead with it.').catch(fail)
    if (done.status === 'interrupted') o.onInterrupted?.('interrupted')
    if (done.status === 'completed' && proposed.trim()) return offer(proposed)
    if (done.status === 'failed') o.emit({ t: 'error', text: withHint(done.error?.message ?? t('Codex failed'), o.cwd) })
    else if (done.status === 'completed') end()
    finish()
  }

  const notify = (method: string, p: any) => {
    const it = p?.item
    if (method === 'turn/started') {
      if (turnId && turnId !== p.turn.id) closeCards()
      turnId = p.turn.id
    } else if (method === 'item/started' && it?.type === 'agentMessage' && it.delivery === 'async' && it.id && it.questions?.length) structured.add(it.id)
    else if (method === 'item/started' && it && !SILENT.has(it.type)) {
      const tool = itemTool(it)
      summaries.set(it.id, tool.summary)
      o.emit({ t: 'tool_start', id: it.id, ...tool })
    } else if (method === 'item/completed' && it) {
      if (it.type === 'agentMessage') {
        if (questions(it, p.turnId)) structured.add(it.id)
        else if (!o.signal.aborted && it.text?.trim()) o.emit({ t: 'text', text: it.text })
        if (streaming === it.id) streaming = undefined
      } else if (it.type === 'plan') plan = it.text ?? ''
      else if (!SILENT.has(it.type)) {
        const out = String(it.aggregatedOutput ?? '').trim()
        const ok = (it.status !== 'failed' && it.status !== 'declined' && (it.exitCode == null || it.exitCode === 0)) || (it.type === 'commandExecution' && lookupMiss(shell(it.command), it.exitCode))
        const summary = it.type === 'commandExecution' ? `exit ${it.exitCode ?? '?'}${out ? ' · ' + out.split('\n')[0].slice(0, 120) : ''}` : it.status ?? 'done'
        o.emit({ t: 'tool_result', id: it.id, ok, summary })
      }
    } else if (method === 'item/agentMessage/delta') {
      if (!o.signal.aborted && !structured.has(p.itemId) && typeof p?.delta === 'string') {
        streaming = p.itemId
        o.onTextDelta?.(p.delta)
      }
    } else if (method === 'turn/plan/updated' && Array.isArray(p?.plan)) o.emit({ t: 'steps', items: p.plan.map((x: any) => planStep(String(x.step ?? ''), x.status)) })
    else if (method === 'thread/tokenUsage/updated') {
      lastInput = p.tokenUsage?.last?.inputTokens ?? lastInput
      if (turnId && (p.turnId ?? turnId) === turnId) wrote += p.tokenUsage?.last?.outputTokens ?? 0 // a resumed thread first repeats its last turn's
      window = p.tokenUsage?.modelContextWindow ?? window
    } else if (method === 'warning' && p?.message && !NOISE.test(p.message)) o.emit({ t: 'notice', text: p.message })
    else if (method === 'item/autoApprovalReview/completed' && (p?.review?.status === 'denied' || p?.review?.status === 'timedOut')) denied(p)
    else if (method === 'guardianWarning' && p?.message && !NOISE.test(p.message)) o.emit({ t: 'notice', text: p.message })
    else if (method === 'turn/completed') {
      if (turnOver || (p.turn.id && turnId && p.turn.id !== turnId)) return
      const proposed = plan
      plan = ''
      void completed(p.turn, proposed)
    }
  }

  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id != null && msg.method)
      answer(msg.method, msg.params).then(
        (result) => write({ id: msg.id, result }),
        (err) => write({ id: msg.id, error: { code: -32601, message: err.message } })
      )
    else if (msg.id != null) {
      const w = waiting.get(msg.id)
      waiting.delete(msg.id)
      if (msg.error) w?.reject(new Error(msg.error.message ?? 'Codex error'))
      else w?.resolve(msg.result)
    } else if (msg.method) notify(msg.method, msg.params)
  })

  // folders added to the chat are writable like its own (runtimeWorkspaceRoots adds to the sandbox; a config override would replace the user's roots)
  const roots = o.dirs?.length ? { runtimeWorkspaceRoots: [o.cwd, ...o.dirs].map((d) => pathFor(o.cwd, d)) } : {}
  // someone else's code: its .codex settings start programs (MCP servers) outside the sandbox, and a worktree has its project's trust
  const policy: { config?: object } = POLICY[o.mode]
  const config = { ...policy.config, ...(o.untrusted && { projects: Object.fromEntries(trustDirs(o.cwd).map((d) => [d, { trust_level: 'untrusted' }])) }) }
  const settings = { model, cwd: pathFor(o.cwd, o.cwd), developerInstructions: o.instructions ?? null, ...policy, ...(Object.keys(config).length && { config }), ...roots, ...(noEdits && { sandbox: 'read-only' }) }
  const start = async () => {
    // plan mode (collaborationMode) is experimental API
    await call('initialize', { clientInfo: { name: 'those-guys', title: null, version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } })
    write({ method: 'initialized' })
    const r = await call(o.resume ? (o.fork ? 'thread/fork' : 'thread/resume') : 'thread/start', o.resume ? { threadId: o.resume, ...settings, excludeTurns: true } : settings)
    o.onSession((thread = r.thread.id as string))
    await turn(o.prompt, o.images, o.skill)
  }

  return new Promise((resolve) => {
    start().catch(fail)
    child.on('error', (err) => {
      closeCards()
      over = true
      o.emit({ t: 'error', text: t('Could not start codex: {error}. Is it installed and on PATH?', { error: err.message }) })
      resolve()
    })
    child.on('close', (_code, signal) => {
      if (!over && !o.signal.aborted) o.onInterrupted?.(signal ? 'signal' : 'premature_exit')
      closeCards()
      waiting.forEach((w) => w.reject(new Error('codex exited')))
      // read after exit so Codex has flushed its log
      for (const w of (thread && readLimits(codexHome(o.account), thread)) || [])
        o.onRateLimit({ accountId: o.account.id, kind: windowKind(w.window_minutes), utilization: w.used_percent / 100, resetsAt: w.resets_at, status: 'allowed' })
      if (!over && !o.signal.aborted) o.emit({ t: 'error', text: `${t('codex exited before the turn finished.')} ${stderr.split('\n').filter((l) => l && !NOISE.test(l)).slice(-3).join(' ')}` })
      resolve()
    })
  })
}
