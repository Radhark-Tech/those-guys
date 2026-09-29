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
    case 'command_execution': return { name: 'Bash', summary: String(it.command ?? '').replace(/^\/bin\/\w+ -lc /, '') }
    case 'file_change': return { name: 'Edit', summary: (it.changes ?? []).map((c: any) => c.path).join(', ') }
    case 'mcp_tool_call': return { name: `${it.server ?? 'mcp'}:${it.tool ?? ''}`, summary: '' }
    case 'web_search': return { name: 'WebSearch', summary: it.query ?? '' }
    case 'todo_list': return { name: 'Todo', summary: (it.items ?? []).map((i: any) => i.text).join(' · ').slice(0, 160) }
    default: return { name: it.type, summary: '' }
  }
}

/**
 * `codex exec --json` doesn't report rate limits, but Codex logs them (what /status shows) in the thread's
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
 * Codex runs as `codex exec --json`, one process per turn; `resume <thread>` continues a thread.
 * ponytail: exec has no interactive approvals, so the sandbox is the permission boundary here;
 * inline approvals for Codex need its app-server protocol.
 */
export function runCodex(o: RunOptions): Promise<void> {
  // 'agent' leaves the sandbox to the user's config.toml
  const sandbox = o.mode === 'agent' ? [] : ['-s', isStage(o.mode) ? 'read-only' : 'workspace-write']
  const args = ['exec', '--json', '--skip-git-repo-check', '-C', o.cwd, '-m', o.model, ...sandbox, '-c', `model_reasoning_effort="${o.effort}"`]
  if (o.resume) args.push('resume', o.resume)
  args.push(...(o.images ?? []).map((p) => `--image=${p}`), '-')
  const child = spawn('codex', args, {
    cwd: o.cwd,
    env: { ...process.env, CODEX_HOME: codexHome(o.account) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.end(o.prompt)
  o.signal.addEventListener('abort', () => child.kill('SIGINT'))

  let stderr = ''
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)))

  let thread = o.resume
  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      return
    }
    const it = ev.item
    if (ev.type === 'thread.started') o.onSession((thread = ev.thread_id))
    else if (ev.type === 'item.started' && it && it.type !== 'agent_message' && it.type !== 'reasoning') {
      const t = itemTool(it)
      o.emit({ t: 'tool_start', id: it.id, ...t })
    } else if (ev.type === 'item.completed' && it) {
      if (it.type === 'agent_message') o.emit({ t: 'text', text: it.text })
      else if (it.type === 'error') { if (!NOISE.test(it.message)) o.emit({ t: 'notice', text: it.message }) }
      else if (it.type !== 'reasoning') {
        const out = String(it.aggregated_output ?? '').trim()
        const ok = it.status !== 'failed' && (it.exit_code == null || it.exit_code === 0)
        const summary = it.type === 'command_execution' ? `exit ${it.exit_code ?? '?'}${out ? ' · ' + out.split('\n')[0].slice(0, 120) : ''}` : it.status ?? 'done'
        o.emit({ t: 'tool_result', id: it.id, ok, summary })
      }
    } else if (ev.type === 'turn.completed') {
      const input = ev.usage?.input_tokens ?? 0
      o.emit({ t: 'turn_end', ctx: Math.round((input / contextWindowOf(o.account, o.model)) * 100) })
    } else if (ev.type === 'turn.failed' || ev.type === 'error') {
      o.emit({ t: 'error', text: ev.error?.message ?? ev.message ?? 'Codex failed' })
    }
  })

  return new Promise((resolve) => {
    child.on('error', (err) => {
      o.emit({ t: 'error', text: `Could not start codex: ${err.message}. Is it installed and on PATH?` })
      resolve()
    })
    child.on('close', (code) => {
      // read after exit so Codex has flushed its log
      for (const w of (thread && readLimits(codexHome(o.account), thread)) || [])
        o.onRateLimit({ accountId: o.account.id, kind: w.window_minutes === 300 ? 'five_hour' : w.window_minutes === 10080 ? 'seven_day' : `${w.window_minutes}m`, utilization: w.used_percent / 100, resetsAt: w.resets_at, status: 'allowed' })
      if (code && code !== 130 && !o.signal.aborted) o.emit({ t: 'error', text: `codex exited with ${code}. ${stderr.split('\n').filter((l) => l && !NOISE.test(l)).slice(-3).join(' ')}` })
      resolve()
    })
  })
}
