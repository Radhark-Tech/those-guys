import { spawn } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { RunOptions } from './claude'
import { codexHome, contextWindowOf } from './models'
import { isStage } from '../../shared/types'

// Warnings Codex prints on every run that say nothing about this chat.
const NOISE = /unrecognized configuration setting|Under-development features|suppress_unstable_features_warning/

const itemTool = (it: any): { name: string; summary: string } => {
  switch (it.type) {
    case 'commandExecution': return { name: 'Bash', summary: String(it.command ?? '').replace(/^\/bin\/\w+ -lc /, '').replace(/^'(.*)'$/s, '$1') }
    case 'fileChange': return { name: 'Edit', summary: (it.changes ?? []).map((c: any) => c.path).join(', ') }
    case 'mcpToolCall': return { name: `${it.server ?? 'mcp'}:${it.tool ?? ''}`, summary: '' }
    case 'webSearch': return { name: 'WebSearch', summary: it.query ?? '' }
    default: return { name: it.type, summary: '' }
  }
}
const SILENT = new Set(['agentMessage', 'reasoning', 'userMessage'])

const inputOf = (text: string, images: string[] = []) => [{ type: 'text', text, text_elements: [] }, ...images.map((path) => ({ type: 'localImage', path }))]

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

/**
 * One turn over `codex app-server` (JSON-RPC, one JSON object per line on stdio): start or resume the thread,
 * start the turn, and `turn/steer` whatever the user sends while it runs. One process per turn.
 * ponytail: approvals are 'never' like `codex exec`, so the sandbox is still the permission boundary;
 * inline approvals = answer item/commandExecution|fileChange/requestApproval with askPermission.
 */
/** The model list comes from Codex's server-side cache, which can name models newer than the installed CLI. */
const withHint = (text: string) =>
  /not supported when using Codex/.test(text) ? `${text}\n\nThis model is newer than your codex CLI. Update it with: npm i -g @openai/codex@latest` : text

export function runCodex(o: RunOptions): Promise<void> {
  const child = spawn('codex', ['app-server'], {
    cwd: o.cwd,
    env: { ...process.env, CODEX_HOME: codexHome(o.account) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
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
  /** the turn is over: let the server exit (EOF), and make sure it does */
  const finish = () => {
    if (over) return
    over = true
    child.stdin.end()
    setTimeout(() => child.exitCode == null && child.kill(), 3000).unref()
  }

  o.signal.addEventListener('abort', () => {
    if (turnId && thread) call('turn/interrupt', { threadId: thread, turnId }).catch(() => {})
    else child.kill()
    setTimeout(() => child.exitCode == null && child.kill(), 3000).unref()
  })
  o.onLive?.({
    steer: async (text, images) => {
      if (!turnId || !thread || over || o.signal.aborted) return false
      try {
        await call('turn/steer', { threadId: thread, input: inputOf(text, images), expectedTurnId: turnId })
        return true
      } catch {
        return false // the turn ended meanwhile, or can't be steered (review, compact)
      }
    },
  })

  const notify = (method: string, p: any) => {
    const it = p?.item
    if (method === 'turn/started') turnId = p.turn.id
    else if (method === 'item/started' && it && !SILENT.has(it.type)) o.emit({ t: 'tool_start', id: it.id, ...itemTool(it) })
    else if (method === 'item/completed' && it) {
      if (it.type === 'agentMessage') { if (it.text?.trim()) o.emit({ t: 'text', text: it.text }) }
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
      const t = p.turn
      if (t.status === 'failed') o.emit({ t: 'error', text: withHint(t.error?.message ?? 'Codex failed') })
      else if (t.status === 'completed') o.emit({ t: 'turn_end', ctx: Math.round((lastInput / (window || contextWindowOf(o.account, o.model))) * 100) })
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
    if (msg.id != null && msg.method) write({ id: msg.id, error: { code: -32601, message: 'not supported by this client' } }) // a request from the server
    else if (msg.id != null) {
      const w = waiting.get(msg.id)
      waiting.delete(msg.id)
      if (msg.error) w?.reject(new Error(msg.error.message ?? 'Codex error'))
      else w?.resolve(msg.result)
    } else if (msg.method) notify(msg.method, msg.params)
  })

  // 'agent' leaves the sandbox to the user's config.toml
  const settings = { model: o.model, cwd: o.cwd, approvalPolicy: 'never', developerInstructions: o.instructions ?? null, ...(o.mode === 'agent' ? {} : { sandbox: isStage(o.mode) ? 'read-only' : 'workspace-write' }) }
  const start = async () => {
    await call('initialize', { clientInfo: { name: 'those-guys', title: null, version: '1' }, capabilities: null })
    write({ method: 'initialized' })
    const r = await call(o.resume ? 'thread/resume' : 'thread/start', o.resume ? { threadId: o.resume, ...settings, excludeTurns: true } : settings)
    o.onSession((thread = r.thread.id as string))
    const t = await call('turn/start', { threadId: thread, input: inputOf(o.prompt, o.images), effort: o.effort })
    turnId ??= t.turn.id
  }

  return new Promise((resolve) => {
    start().catch((err) => {
      if (!o.signal.aborted && !over) o.emit({ t: 'error', text: withHint(`Codex: ${err.message}`) })
      finish()
    })
    child.on('error', (err) => {
      over = true
      o.emit({ t: 'error', text: `Could not start codex: ${err.message}. Is it installed and on PATH?` })
      resolve()
    })
    child.on('close', () => {
      waiting.forEach((w) => w.reject(new Error('codex exited')))
      // read after exit so Codex has flushed its log
      for (const w of (thread && readLimits(codexHome(o.account), thread)) || [])
        o.onRateLimit({ accountId: o.account.id, kind: w.window_minutes === 300 ? 'five_hour' : w.window_minutes === 10080 ? 'seven_day' : `${w.window_minutes}m`, utilization: w.used_percent / 100, resetsAt: w.resets_at, status: 'allowed' })
      if (!over && !o.signal.aborted) o.emit({ t: 'error', text: `codex exited before the turn finished. ${stderr.split('\n').filter((l) => l && !NOISE.test(l)).slice(-3).join(' ')}` })
      resolve()
    })
  })
}
