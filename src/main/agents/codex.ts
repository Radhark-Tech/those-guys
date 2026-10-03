import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { RunOptions } from './claude'
import { codexHome, contextWindowOf } from './models'
import type { PermissionMode } from '../../shared/types'
import { inHost, isWin, killTree, pathFor, wslEnv } from '../platform'
import { t } from '../../shared/i18n'

// Warnings Codex prints on every run that say nothing about this chat.
const NOISE = /unrecognized configuration setting|Under-development features|suppress_unstable_features_warning/

const shell = (cmd: unknown) => String(cmd ?? '').replace(/^\/bin\/\w+ -lc /, '').replace(/^'(.*)'$/s, '$1')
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

/** The chat's mode as Codex's own presets: Read Only asks before any write, Auto asks only to leave the sandbox. */
const POLICY: Record<PermissionMode, object> = {
  agent: {}, // the user's config.toml decides
  // these ask you, not the auto-reviewer a config.toml may name
  default: { sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  acceptEdits: { sandbox: 'workspace-write', approvalPolicy: 'untrusted', approvalsReviewer: 'user' }, // edits run, commands outside Codex's trusted set ask
  auto: { sandbox: 'workspace-write', approvalPolicy: 'on-request' },
  plan: { sandbox: 'read-only', approvalPolicy: 'never' },
  review: { sandbox: 'read-only', approvalPolicy: 'never' },
}

const inputOf = (text: string, images: string[] = []) => [...(text ? [{ type: 'text', text, text_elements: [] }] : []), ...images.map((path) => ({ type: 'localImage', path }))]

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
    const lines = readFileSync(f, 'utf8').trimEnd().split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue
      const r = JSON.parse(lines[i]).payload?.rate_limits
      if (r) return [r.primary, r.secondary].filter(Boolean) as { used_percent: number; window_minutes: number; resets_at?: number }[]
    }
  } catch {}
  return null
}

/** The model list comes from Codex's server-side cache, which can name models newer than the installed CLI. Stays English: the chat pane parses "Update it with:". */
const withHint = (text: string) =>
  /not supported when using Codex/.test(text) ? `${text}\n\nThis model is newer than your codex CLI. Update it with: npm i -g @openai/codex@latest` : text

/**
 * One turn over `codex app-server` (JSON-RPC, one JSON object per line on stdio): start or resume the thread,
 * start the turn, and `turn/steer` whatever the user sends while it runs. One process per turn.
 * Approvals and plan-mode questions ask in the chat like Claude's; a plan is offered once its turn completes.
 */
export function runCodex(o: RunOptions): Promise<void> {
  // A project inside WSL runs that Linux's codex, with its own ~/.codex unless the account has a folder of its own.
  const h = inHost('codex', ['app-server'], o.cwd, true)
  const env = { ...process.env, ...(h.wsl && !o.account.configDir ? {} : { CODEX_HOME: codexHome(o.account) }) }
  const child = spawn(h.cmd, h.args, {
    cwd: h.wsl ? undefined : o.cwd,
    env: h.wsl ? { ...env, WSLENV: wslEnv(env, ['CODEX_HOME'], ['CODEX_HOME']) } : env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: isWin && !h.wsl, // npm installs codex.cmd on Windows
    windowsHide: true,
  })
  const input = (text: string, images?: string[]) => inputOf(text, images?.map((p) => pathFor(o.cwd, p)))
  let stderr = ''
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)))
  child.stdin.on('error', () => {}) // a write after the server exited must not crash main

  let nextId = 0
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  const write = (msg: object) => child.stdin.writable && child.stdin.write(JSON.stringify(msg) + '\n')
  const call = (method: string, params: object) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId
      waiting.set(id, { resolve, reject })
      write({ id, method, params })
    })

  let thread = o.resume
  let turnId: string | undefined
  let over = false
  let lastInput = 0
  let window = 0
  let plan = ''
  const summaries = new Map<string, string>() // item id → what it does, for its approval prompt
  /** the turn is over: let the server exit (EOF), and make sure it does */
  const finish = () => {
    if (over) return
    over = true
    child.stdin.end()
    setTimeout(() => child.exitCode == null && killTree(child), 3000).unref()
  }

  o.signal.addEventListener('abort', () => {
    if (turnId && thread) call('turn/interrupt', { threadId: thread, turnId }).catch(() => {})
    else killTree(child)
    setTimeout(() => child.exitCode == null && killTree(child), 3000).unref()
  })
  o.onLive?.({
    steer: async (text, images) => {
      if (!turnId || !thread || over || o.signal.aborted) return false
      try {
        await call('turn/steer', { threadId: thread, input: input(text, images), expectedTurnId: turnId })
        return true
      } catch {
        return false // the turn ended meanwhile, or can't be steered (review, compact)
      }
    },
  })

  const turn = async (text: string, images?: string[]) => {
    const collaborationMode = { mode: o.mode === 'plan' ? 'plan' : 'default', settings: { model: o.model, reasoning_effort: o.effort || null, developer_instructions: null } }
    turnId = (await call('turn/start', { threadId: thread, input: input(text, images), effort: o.effort, collaborationMode })).turn.id
  }
  const fail = (err: Error) => {
    if (!o.signal.aborted && !over) o.emit({ t: 'error', text: withHint(`Codex: ${err.message}`) })
    finish()
  }
  const end = () => o.emit({ t: 'turn_end', ctx: Math.round((lastInput / (window || contextWindowOf(o.account, o.model))) * 100) })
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
      const d = await o.askPermission(cmd ? 'Bash' : 'Edit', (cmd ? shell(p.command) : '') || summaries.get(p.itemId) || p.reason || '')
      return { decision: o.signal.aborted ? 'cancel' : d === 'allow' ? 'accept' : d === 'always' ? 'acceptForSession' : 'decline' }
    }
    if (method === 'item/tool/requestUserInput') {
      const qs: any[] = p.questions ?? []
      const a = await o.askQuestions(qs.map((q) => ({ question: q.question, header: q.header, options: q.options ?? [], multiSelect: false })))
      return { answers: Object.fromEntries(qs.map((q) => [q.id, { answers: a?.[q.question] ? [a[q.question]] : [] }])) }
    }
    throw new Error('not supported by this client')
  }

  const notify = (method: string, p: any) => {
    const it = p?.item
    if (method === 'turn/started') turnId = p.turn.id
    else if (method === 'item/started' && it && !SILENT.has(it.type)) {
      const tool = itemTool(it)
      summaries.set(it.id, tool.summary)
      o.emit({ t: 'tool_start', id: it.id, ...tool })
    } else if (method === 'item/completed' && it) {
      if (it.type === 'agentMessage') { if (it.text?.trim()) o.emit({ t: 'text', text: it.text }) }
      else if (it.type === 'plan') plan = it.text ?? ''
      else if (!SILENT.has(it.type)) {
        const out = String(it.aggregatedOutput ?? '').trim()
        const ok = it.status !== 'failed' && it.status !== 'declined' && (it.exitCode == null || it.exitCode === 0)
        const summary = it.type === 'commandExecution' ? `exit ${it.exitCode ?? '?'}${out ? ' · ' + out.split('\n')[0].slice(0, 120) : ''}` : it.status ?? 'done'
        o.emit({ t: 'tool_result', id: it.id, ok, summary })
      }
    } else if (method === 'thread/tokenUsage/updated') {
      lastInput = p.tokenUsage?.last?.inputTokens ?? lastInput
      window = p.tokenUsage?.modelContextWindow ?? window
    } else if (method === 'warning' && p?.message && !NOISE.test(p.message)) o.emit({ t: 'notice', text: p.message })
    else if (method === 'turn/completed') {
      const done = p.turn
      const proposed = plan
      plan = ''
      if (done.status === 'completed' && proposed.trim()) return void offer(proposed)
      if (done.status === 'failed') o.emit({ t: 'error', text: withHint(done.error?.message ?? t('Codex failed')) })
      else if (done.status === 'completed') end()
      finish()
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

  const settings = { model: o.model, cwd: pathFor(o.cwd, o.cwd), developerInstructions: o.instructions ?? null, ...POLICY[o.mode] }
  const start = async () => {
    // plan mode (collaborationMode) is experimental API
    await call('initialize', { clientInfo: { name: 'those-guys', title: null, version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } })
    write({ method: 'initialized' })
    const r = await call(o.resume ? 'thread/resume' : 'thread/start', o.resume ? { threadId: o.resume, ...settings, excludeTurns: true } : settings)
    o.onSession((thread = r.thread.id as string))
    await turn(o.prompt, o.images)
  }

  return new Promise((resolve) => {
    start().catch(fail)
    child.on('error', (err) => {
      over = true
      o.emit({ t: 'error', text: t('Could not start codex: {error}. Is it installed and on PATH?', { error: err.message }) })
      resolve()
    })
    child.on('close', () => {
      waiting.forEach((w) => w.reject(new Error('codex exited')))
      // read after exit so Codex has flushed its log
      for (const w of (thread && readLimits(codexHome(o.account), thread)) || [])
        o.onRateLimit({ accountId: o.account.id, kind: w.window_minutes === 300 ? 'five_hour' : w.window_minutes === 10080 ? 'seven_day' : `${w.window_minutes}m`, utilization: w.used_percent / 100, resetsAt: w.resets_at, status: 'allowed' })
      if (!over && !o.signal.aborted) o.emit({ t: 'error', text: `${t('codex exited before the turn finished.')} ${stderr.split('\n').filter((l) => l && !NOISE.test(l)).slice(-3).join(' ')}` })
      resolve()
    })
  })
}
