import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { RunOptions } from './claude'
import type { Account, ModelInfo, PermissionMode, SlashCommand } from '../../shared/types'
import { planStep } from '../../shared/types'
import { killTree } from '../platform'
import { t } from '../../shared/i18n'

/** Another account's OpenCode keeps its own logins and sessions: OpenCode puts both under $XDG_DATA_HOME/opencode. */
// ponytail: the agent's own shells inherit XDG_DATA_HOME too; scope it if a tool it runs minds
export const opencodeEnv = (a: Account): NodeJS.ProcessEnv => ({ ...process.env, ...(a.configDir && { XDG_DATA_HOME: a.configDir }) })

export const spawnOpencode = (a: Account, args: string[], cwd?: string, extra: NodeJS.ProcessEnv = {}) =>
  spawn('opencode', args, { cwd, env: { ...opencodeEnv(a), ...extra }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })

/** An `opencode` subcommand's stdout. */
export function opencodeOut(a: Account, args: string[]): Promise<string> {
  const child = spawnOpencode(a, args)
  child.stdin.end()
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
  const timer = setTimeout(() => killTree(child), 30_000)
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve(out) : reject(new Error(err.trim() || `opencode ${args[0]} exited ${code}`))
    })
  })
}

/** Older CLIs include JSON metadata; OpenCode 2 lists only provider/model IDs. */
export function parseModels(out: string): ModelInfo[] {
  const lines = out.trim().split(/\r?\n/).filter(Boolean)
  if (lines.length && lines.every((line) => /^[\w.-]+\/\S+$/.test(line))) {
    return lines.map((id) => {
      const provider = id.slice(0, id.indexOf('/'))
      return { id, label: id.slice(id.indexOf('/') + 1), description: provider, efforts: [], contextWindow: 200_000,
        ...(provider === 'opencode' && (id.endsWith('-free') || id === 'opencode/big-pickle') && { free: true }) }
    })
  }
  return out.split(/^(?=[^\s{}"]+\/\S+$)/m).flatMap((block) => {
    const nl = block.indexOf('\n')
    try {
      const m = JSON.parse(block.slice(nl + 1))
      const free = !m.cost?.input && !m.cost?.output
      return [{ id: block.slice(0, nl).trim(), label: m.name ?? m.id, description: m.providerID ?? '', efforts: Object.keys(m.variants ?? {}), contextWindow: m.limit?.context || 200_000, ...(free && { free }) }]
    } catch {
      return []
    }
  })
}

/** The models this OpenCode offers (every provider the user logged into, plus OpenCode's free ones). */
export async function opencodeModelList(a: Account): Promise<{ models: ModelInfo[]; default: string; known: string[] }> {
  let out: string
  try {
    out = await opencodeOut(a, ['models', '--verbose'])
  } catch (err) {
    if (!(err instanceof Error) || !/unknown|unrecognized|unexpected|not (?:defined|recognized)/i.test(err.message) || !/verbose/i.test(err.message)) throw err
    out = await opencodeOut(a, ['models'])
  }
  const models = parseModels(out)
  if (!models.length) throw new Error('opencode listed no models')
  // a provider the user logged into before OpenCode's free models. ponytail: ignores a `model` set in opencode.json
  return { models, default: (models.find((m) => !m.free) ?? models[0]).id, known: models.map((m) => m.id) }
}

/** Slash commands OpenCode announced in its last run per account (its commands and skills), for the composer's menu. */
const announced = new Map<string, SlashCommand[]>()
export const opencodeCommands = (a: Account) => announced.get(a.id) ?? []

/** The chat's mode as OpenCode permission rules, merged over the user's config. Plan and review also switch OpenCode to its read-only plan agent. */
const RULES: Record<PermissionMode, object | null> = {
  agent: null, // the user's opencode.json decides
  default: { edit: 'ask', bash: 'ask', webfetch: 'ask' },
  acceptEdits: { edit: 'allow', bash: 'ask', webfetch: 'ask' },
  auto: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
  dontAsk: null, // the user's opencode.json decides what runs; whatever would ask is rejected (answer)
  bypassPermissions: { edit: 'allow', bash: 'allow', webfetch: 'allow', external_directory: 'allow' },
  plan: { edit: 'deny', bash: 'ask' },
  review: { edit: 'deny', bash: 'ask' },
}

const TOOL: Record<string, string> = { execute: 'Bash', edit: 'Edit', delete: 'Edit', move: 'Edit', read: 'Read', search: 'Grep', fetch: 'WebFetch' }
const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

/** What a tool works on, from its input: the command, the file, the pattern, the URL. */
const inputOf = (u: any): string => {
  const i = u.rawInput ?? {}
  return String(i.command ?? i.filePath ?? i.path ?? i.pattern ?? i.url ?? i.query ?? '')
}
const summaryOf = (u: any) => inputOf(u) || (u.title !== u.kind ? u.title ?? '' : '')

/**
 * ACP has no system prompt, and in the first message the model takes the chat's instructions for the user's words:
 * OpenCode adds the files its config names under `instructions` to its system prompt, so they go in a file.
 */
function instructionsFile(text: string) {
  const f = join(tmpdir(), `those-guys-opencode-${createHash('sha1').update(text).digest('hex').slice(0, 12)}.md`)
  writeFileSync(f, text)
  return f
}

const promptOf = (text: string, images: string[] = []) => [
  ...(text ? [{ type: 'text', text }] : []),
  ...images.map((p) => ({ type: 'image', mimeType: MIME[extname(p).toLowerCase()] ?? 'image/png', data: readFileSync(p).toString('base64') })),
]

/** OpenCode's location lookup rejects Windows extended paths returned by folder pickers. */
function acpPath(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  if (/^\/\/\?\/UNC\//i.test(slashed)) return slashed.replace(/^\/\/\?\/UNC\//i, '//')
  if (/^\/\/\?\/[a-z]:\//i.test(slashed)) return slashed.slice(4)
  return path
}

/**
 * One turn over `opencode acp` (Agent Client Protocol: JSON-RPC, one JSON object per line on stdio): start or resume the
 * session, pick model, effort and mode, send the prompt. One process per turn, like Codex. A message sent while it runs is
 * another `session/prompt`, which OpenCode folds into the running turn; the turn is over once every prompt has returned.
 */
export function runOpencode(o: RunOptions): Promise<void> {
  const cwd = acpPath(o.cwd)
  const rules = RULES[o.mode] && {
    ...RULES[o.mode],
    ...(o.disallow?.includes('Edit') && { edit: 'deny' }),
    ...(o.dirs?.length && { external_directory: Object.fromEntries(o.dirs.map((d) => [`${d}/**`, 'allow'])) }),
  }
  const config = { ...(rules && { permission: rules }), ...(o.instructions && { instructions: [instructionsFile(o.instructions)] }) }
  const env = {
    ...(Object.keys(config).length && { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }),
    ...(o.untrusted && { OPENCODE_DISABLE_PROJECT_CONFIG: '1' }), // a PR's opencode.json and plugins are its author's
  }
  const child = spawnOpencode(o.account, ['acp'], cwd, env)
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
  const started = new Set<string>()
  /** A tool shows once OpenCode has said what it runs on (its first update is often empty). */
  // its todo list (the todowrite tool) is the plan: the chat's steps, not a tool line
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
    flush()
    o.emit({ t: 'tool_start', id: u.toolCallId, name: TOOL[u.kind] ?? u.title ?? 'tool', summary: summaryOf(u) })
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
    if (!o.signal.aborted && !over) o.emit({ t: 'error', text: `OpenCode: ${err.message}` })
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
    if (--prompts > 0 || over) return
    flush()
    if (o.signal.aborted || r?.stopReason === 'cancelled') return finish()
    if (r?.stopReason === 'refusal') o.emit({ t: 'error', text: t('OpenCode refused to go on.') })
    const plan = clean(last)
    last = ''
    if (o.mode === 'plan' && plan) {
      const a = await o.askPlan(plan)
      if (o.signal.aborted) return finish()
      if ('feedback' in a && a.feedback) return send(a.feedback)
    }
    o.emit({ t: 'turn_end', ctx })
    finish()
  }
  o.onLive?.({
    steer: async (text, images) => {
      if (!session || over || !prompts || o.signal.aborted) return false
      send(text, images)
      return true
    },
  })

  /** Requests from OpenCode: only permissions; it has no question tool over ACP. */
  const answer = async (method: string, p: any) => {
    if (method !== 'session/request_permission') throw new Error('not supported by this client')
    const tc = p.toolCall ?? {}
    const tool = TOOL[tc.kind] ?? tc.title ?? 'tool'
    startTool(tc)
    const d = o.mode === 'dontAsk' ? 'deny' : await o.askPermission(tool, summaryOf(tc))
    const kind = o.signal.aborted ? null : d === 'allow' ? 'allow_once' : d === 'always' ? 'allow_always' : 'reject_once'
    const opt = (p.options as any[]).find((x) => x.kind === kind)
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
          const out = String(u.rawOutput?.output ?? u.rawOutput?.error ?? '').trim()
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
      if (msg.error) w?.reject(new Error(msg.error.message ?? 'OpenCode error'))
      else w?.resolve(msg.result)
    } else if (msg.method === 'session/update') notify(msg.params?.update)
  })

  const set = (configId: string, value: string) => call('session/set_config_option', { sessionId: session, configId, value }).catch(() => {})
  const start = async () => {
    await call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'those-guys', version: '1' } })
    const mcpServers = o.mcp ? [{ name: 'crew', command: o.mcp.command, args: o.mcp.args, env: Object.entries(o.mcp.env ?? {}).map(([name, value]) => ({ name, value })) }] : []
    if (session) await call('session/resume', { sessionId: session, cwd, mcpServers })
    else o.onSession((session = (await call('session/new', { cwd, mcpServers })).sessionId as string))
    if (o.model && o.model !== 'default') await set('model', o.model)
    if (o.effort) await set('effort', o.effort)
    await set('mode', o.mode === 'plan' || o.mode === 'review' ? 'plan' : 'build')
    send(o.prompt, o.images)
  }

  return new Promise((resolve) => {
    start().catch(fail)
    child.on('error', (err) => {
      over = true
      o.emit({ t: 'error', text: t('Could not start opencode: {error}. Is it installed and on PATH?', { error: err.message }) })
      resolve()
    })
    child.on('close', () => {
      if (!over && !o.signal.aborted) o.emit({ t: 'error', text: `${t('opencode exited before the turn finished.')} ${stderr.split('\n').filter(Boolean).slice(-3).join(' ')}` })
      over = true // the rejections below reach fail(), which must not report the exit twice
      waiting.forEach((w) => w.reject(new Error('opencode exited')))
      resolve()
    })
  })
}
