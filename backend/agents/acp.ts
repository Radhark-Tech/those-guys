import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { createInterface } from 'node:readline'
import type { RunOptions } from './claude'
import type { Account, PermissionDecision, SlashCommand } from '../../shared/types'
import { planStep } from '../../shared/types'
import { killTree } from '../platform'

/** What differs between the agents run over ACP (OpenCode, Antigravity); the turn loop is the same. */
export type AcpAgent = {
  child: ChildProcessWithoutNullStreams
  cwd: string
  /** Shown before the agent's own errors ("OpenCode: …") */
  name: string
  startFailed: (error: string) => string
  exited: string
  refused: string
  /** Extra `session/new` params (agy: its system prompt in `_meta`). */
  newSession?: object
  /** A resume the agent can't do starts a new session, with this notice; without it the turn fails. */
  lost?: string
  /** Model, effort and mode for the session; `modes` are the ones it offers. */
  setup: (set: (configId: string, value: string) => Promise<unknown>, modes: string[]) => Promise<void>
  /** Context used, in %, from a prompt's `usage` (agents that send no `usage_update`). */
  ctxOf?: (usage: any) => number | undefined
  /** Plan mode: the plan to offer, from the reply (agy writes it to a file). */
  planOf?: (reply: string, tools: any[]) => string
}

const TOOL: Record<string, string> = { execute: 'Bash', edit: 'Edit', delete: 'Edit', move: 'Edit', read: 'Read', search: 'Grep', fetch: 'WebFetch' }
const EDIT_KINDS = new Set(['edit', 'delete', 'move'])
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

/** What a tool works on, from its input: the command, the file, the pattern, the URL (OpenCode's keys, then agy's). */
const inputOf = (u: any): string => {
  const i = u.rawInput ?? {}
  return String(i.command ?? i.CommandLine ?? i.filePath ?? i.Path ?? i.AbsolutePath ?? i.TargetFile ?? i.path ?? i.pattern ?? i.Query ?? i.url ?? i.Url ?? i.query ?? '')
}
const summaryOf = (u: any) => inputOf(u) || (u.title !== u.kind ? u.title ?? '' : '')
const toolOf = (u: any): string => TOOL[u.kind] ?? u.name ?? u.title ?? 'tool'
/** An edit's input in Claude's shape, so the turn's line counts its lines. */
const editInput = (u: any) => {
  const i = u.rawInput ?? {}
  const path = i.Path ?? i.filePath ?? i.TargetFile
  return EDIT_KINDS.has(u.kind) && path ? { file_path: String(path), ...(typeof i.Content === 'string' && { content: i.Content }), ...(typeof i.content === 'string' && { content: i.content }) } : undefined
}

export const promptOf = (text: string, images: string[] = []) => [
  ...(text ? [{ type: 'text', text }] : []),
  ...images.map((p) => ({ type: 'image', mimeType: MIME[extname(p).toLowerCase()] ?? 'image/png', data: readFileSync(p).toString('base64') })),
]

/** Slash commands each account's agent announced on its last turn (its commands and skills), for the composer's menu. */
const announced = new Map<string, SlashCommand[]>()
export const acpCommands = (a: Account) => announced.get(a.id) ?? []

/** "Don't ask again in this chat" for an agent that only offers allow-once: the tools allowed per session, until the app quits. */
// ponytail: in memory; a restart asks again
const granted = new Map<string, Set<string>>()

/**
 * One turn over ACP (Agent Client Protocol: JSON-RPC, one JSON object per line on stdio): start or resume the session,
 * pick model, effort and mode, send the prompt. One process per turn. A message sent while it runs is another
 * `session/prompt`, which the agent folds into the running turn; the turn is over once every prompt has returned.
 * Permissions are asked as they come, like Claude's.
 */
export function runAcp(o: RunOptions, a: AcpAgent): Promise<void> {
  const { child, cwd } = a
  let stderr = ''
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)))
  child.stdin.on('error', () => {}) // a write after the server exited must not crash main

  let nextId = 0
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  const write = (msg: object) => child.stdin.writable && child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  const call = (method: string, params: object) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId
      waiting.set(id, { resolve, reject })
      write({ id, method, params })
    })

  let session = o.resume
  let over = false
  let prompts = 0 // in flight
  let reply = '' // the agent's text since its last tool call
  let last = '' // the whole reply of the turn, for plan mode
  let ctx: number | undefined
  let tokens = 0
  const tools: any[] = [] // the turn's tool calls as they started, for planOf
  const started = new Set<string>()
  /** A tool shows once the agent has said what it runs on (OpenCode's first update is often empty). */
  // its todo list (OpenCode's todowrite tool) is the plan: the chat's steps, not a tool line
  const plans = new Set<string>()
  let plan = ''
  const todos = (u: any) => {
    plans.add(u.toolCallId)
    const items = u.rawInput.todos.filter((x: any) => x.status !== 'cancelled').map((x: any) => planStep(String(x.content ?? ''), x.status))
    if (JSON.stringify(items) !== plan) (plan = JSON.stringify(items)), o.emit({ t: 'steps', items })
  }
  const startTool = (u: any) => {
    if (started.has(u.toolCallId)) return
    started.add(u.toolCallId)
    tools.push(u)
    flush()
    const input = editInput(u)
    o.emit({ t: 'tool_start', id: u.toolCallId, name: toolOf(u), summary: summaryOf(u), ...(input && { input }) })
  }
  // some free models leak the end of their reasoning into the reply
  const clean = (x: string) => x.replace(/^\s*<\/think>/, '').trim()
  const flush = () => {
    if (clean(reply)) o.emit({ t: 'text', text: clean(reply) })
    reply = ''
  }
  const finish = () => {
    if (over) return
    over = true
    child.stdin.end()
    setTimeout(() => child.exitCode == null && killTree(child), 3000).unref()
  }
  const fail = (err: Error) => {
    if (!o.signal.aborted && !over) o.emit({ t: 'error', text: `${a.name}: ${err.message}` })
    finish()
  }

  o.signal.addEventListener('abort', () => {
    if (session) write({ method: 'session/cancel', params: { sessionId: session } })
    else killTree(child)
    setTimeout(() => child.exitCode == null && killTree(child), 3000).unref()
  })

  const send = (text: string, images?: string[]) => {
    prompts++
    call('session/prompt', { sessionId: session, prompt: promptOf(text, images) }).then(done, fail)
  }
  /** A prompt returned; the turn ends with the last one. Plan mode offers its reply as the plan. */
  async function done(r: any) {
    if (r?.usage) {
      tokens += r.usage.outputTokens ?? 0
      ctx = a.ctxOf?.(r.usage) ?? ctx
    }
    if (--prompts > 0 || over) return
    flush()
    if (r?.stopReason === 'cancelled') o.onInterrupted?.('interrupted')
    if (o.signal.aborted || r?.stopReason === 'cancelled') return finish()
    if (r?.stopReason === 'refusal') o.emit({ t: 'error', text: a.refused })
    const reply = clean(last)
    const plan = a.planOf ? a.planOf(reply, tools) : reply
    last = ''
    if (o.mode === 'plan' && plan) {
      const p = await o.askPlan(plan)
      if (o.signal.aborted) return finish()
      if ('feedback' in p && p.feedback) return send(p.feedback)
    }
    o.emit({ t: 'turn_end', ctx, ...(tokens && { tokens }) })
    finish()
  }
  o.onLive?.({
    steer: async (text, images) => {
      if (!session || over || !prompts || o.signal.aborted) return false
      send(text, images)
      return true
    },
  })

  const ask = async (tc: any): Promise<PermissionDecision> => {
    const tool = toolOf(tc)
    if (o.mode === 'dontAsk') return 'deny'
    // read-only work: an edit is refused without asking (OpenCode's rules already do; agy has none per run)
    if (EDIT_KINDS.has(tc.kind) && (o.mode === 'review' || o.disallow?.includes('Edit'))) return 'deny'
    if (session && granted.get(session)?.has(tool)) return 'allow'
    return o.askPermission(tool, summaryOf(tc))
  }
  /** Requests from the agent: only permissions; neither has a question tool over ACP. */
  const answer = async (method: string, p: any) => {
    if (method !== 'session/request_permission') throw new Error('not supported by this client')
    const tc = p.toolCall ?? {}
    startTool(tc)
    const d = await ask(tc)
    const options = p.options as any[]
    const kind = o.signal.aborted ? null : d === 'allow' ? 'allow_once' : d === 'always' ? 'allow_always' : 'reject_once'
    let opt = options.find((x) => x.kind === kind)
    if (!opt && d === 'always' && !o.signal.aborted) {
      // the agent can't keep it (agy offers allow-once only): this chat's session does
      if (session) granted.set(session, (granted.get(session) ?? new Set()).add(toolOf(tc)))
      opt = options.find((x) => x.kind === 'allow_once')
    }
    return { outcome: opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' } }
  }

  const notify = (u: any) => {
    switch (u?.sessionUpdate) {
      case 'agent_message_chunk':
        if (u.content?.type === 'text') (reply += u.content.text), (last += u.content.text)
        break
      case 'tool_call':
      case 'tool_call_update':
        if (Array.isArray(u.rawInput?.todos)) todos(u)
        if (plans.has(u.toolCallId)) break
        if (inputOf(u) || u.status === 'completed' || u.status === 'failed') startTool(u)
        if (u.status === 'completed' || u.status === 'failed') {
          // agy heads a command's output with its timings and exit code
          const out = String(u.rawOutput?.output ?? u.rawOutput?.error ?? '').replace(/^Created At:[\s\S]*?\nCommand output:\n/, '').trim()
          o.emit({ t: 'tool_result', id: u.toolCallId, ok: u.status === 'completed', summary: out.split('\n')[0].slice(0, 120) || u.status })
        }
        break
      case 'plan':
        if (Array.isArray(u.entries)) o.emit({ t: 'steps', items: u.entries.map((x: any) => planStep(String(x.content ?? ''), x.status)) })
        break
      case 'usage_update':
        if (u.size) ctx = Math.round((u.used / u.size) * 100)
        break
      case 'available_commands_update':
        announced.set(o.account.id, (u.availableCommands ?? []).map((c: any) => ({ name: c.name, description: c.description ?? '', argumentHint: c.input?.hint ?? '' })))
        break
    }
  }

  createInterface({ input: child.stdout }).on('line', (line) => {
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
      if (msg.error) w?.reject(new Error(msg.error.message ?? `${a.name} error`))
      else w?.resolve(msg.result)
    } else if (msg.method === 'session/update') notify(msg.params?.update)
  })

  const set = (configId: string, value: string) => call('session/set_config_option', { sessionId: session, configId, value }).catch(() => {})
  const start = async () => {
    await call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'those-guys', version: '1' } })
    const mcpServers = o.mcp ? [{ name: 'crew', command: o.mcp.command, args: o.mcp.args, env: Object.entries(o.mcp.env ?? {}).map(([name, value]) => ({ name, value })) }] : []
    const fresh = async () => {
      const r = await call('session/new', { cwd, mcpServers, ...a.newSession })
      o.onSession((session = r.sessionId as string))
      return r
    }
    let s: any
    if (!session) s = await fresh()
    else
      s = await call('session/resume', { sessionId: session, cwd, mcpServers }).catch((err) => {
        if (!a.lost) throw err
        o.emit({ t: 'notice', text: a.lost })
        return fresh()
      })
    await a.setup(set, (s?.modes?.availableModes ?? []).map((m: any) => m.id))
    send(o.prompt, o.images)
  }

  return new Promise((resolve) => {
    start().catch(fail)
    child.on('error', (err) => {
      over = true
      o.emit({ t: 'error', text: a.startFailed(err.message) })
      resolve()
    })
    child.on('close', (_code, signal) => {
      if (!over && !o.signal.aborted) o.onInterrupted?.(signal ? 'signal' : 'premature_exit')
      if (!over && !o.signal.aborted) o.emit({ t: 'error', text: `${a.exited} ${stderr.split('\n').filter(Boolean).slice(-3).join(' ')}` })
      over = true // the rejections below reach fail(), which must not report the exit twice
      waiting.forEach((w) => w.reject(new Error(`${a.name} exited`)))
      resolve()
    })
  })
}
