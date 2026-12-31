import { query, type McpSdkServerConfigWithInstance, type McpServerStatus, type SDKMessage, type SDKUserMessage, type PermissionResult, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Account, AgentEvent, ChromeStatus, McpServer, ModelInfo, PermissionDecision, ModelChoice, PermissionMode, Question, RateLimit, WorkflowView, BgTask, Goal, GoalCheck } from '../../shared/types'
import { planStep, type PlanStep } from '../../shared/types'
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { CLAUDE, contextWindowOf } from './models'
import { inHost, isWin, pathFor, which, wslEnv, wslOf } from '../platform'
import { lookupMiss } from './shell'
import { goalReason, isFeedback, lastGoal, transcript } from './goal'
import { t } from '../../shared/i18n'
import { app } from '../../sidecar/host'

export interface RunOptions {
  account: Account
  model: string
  effort: string
  mode: PermissionMode
  cwd: string
  /** cwd is a PR's checkout, someone else's code: its own agent settings (hooks, allow rules) must not load */
  untrusted?: boolean
  prompt: string
  /** extra system instructions for this chat */
  instructions?: string
  /** absolute paths of images attached to the prompt */
  images?: string[]
  /** Codex's explicit skill invocation, resolved for this account and project. */
  skill?: { name: string; path: string }
  resume?: string
  /** branch `resume` off into a new session instead of going on in it (a forked chat's first turn) */
  fork?: boolean
  /** folders besides cwd it may read and edit */
  dirs?: string[]
  /** the Chrome extension's browser tools (/chrome) */
  chrome?: boolean
  signal: AbortSignal
  emit: (e: AgentEvent) => void
  /** Live assistant text for the chat window. Only the complete message goes through emit. `reset`: drop what streamed so far first (a retried request). */
  onTextDelta?: (text: string, reset?: boolean) => void
  onSession: (id: string) => void
  onRateLimit: (r: RateLimit) => void
  /** Reports activity independently of background shells. Return true to keep their connection alive while idle. */
  onBusy?: (busy: boolean) => boolean
  onInterrupted?: (reason: 'signal' | 'premature_exit' | 'interrupted') => void
  onFailure?: () => void
  askPermission: (tool: string, summary: string) => Promise<PermissionDecision>
  onAsyncQuestion?: (question: Question, itemId: string, send: import('./asyncQuestions').SendAnswer) => () => void
  askQuestions: (questions: Question[]) => Promise<Record<string, string> | null>
  /** on approval, the mode the chat builds in afterwards */
  askPlan: (plan: string) => Promise<{ mode: PermissionMode; model?: ModelChoice; team?: string } | { feedback: string }>
  /** an MCP server over stdio for this chat only (an orchestrator's crew tools), allowed without asking */
  mcp?: { command: string; args: string[]; env?: Record<string, string> }
  /** the app's own cron tools for this chat (sessionLoops.ts): /loop's jobs outlive the turn's CLI */
  loop?: McpSdkServerConfigWithInstance
  /** Claude's /goal already on in the session, and told each time it's set, checked, met or ended (undefined) */
  goal?: Goal
  onGoal?: (goal: Goal | undefined) => void
  /** tools this chat may not use */
  disallow?: string[]
  /** Claude runs each task as a workflow of agents */
  ultracode?: boolean
  fast?: boolean
  /** hands back controls for the running turn: its permission mode (Claude only), and steering */
  onLive?: (live: Live) => void
  /** the MCP servers' state at the end of a turn (Claude only) */
  onMcp?: (servers: McpServer[]) => void
}

export interface Live {
  setMode?: (m: PermissionMode) => void
  /**
   * Adds a message to the running turn; false when the turn is already over (send it as the next turn instead).
   * 'later': the agent calls `show` once it takes the message in, so it lands in the chat where the agent read it (Claude).
   */
  steer: (text: string, images: string[], show?: () => void) => Promise<boolean | 'later'>
  /** Stops one background task (a workflow) and leaves the turn going (Claude only). */
  stopTask?: (taskId: string) => void
  /** Changes the session's /goal, or ends it (''), without waiting for its checks; false when the connection is closing (Claude only). */
  setGoal?: (text: string) => boolean
  /** Reconnects, or turns on or off, one of the running turn's MCP servers (Claude only). */
  mcp?: { reconnect: (name: string) => void; toggle: (name: string, on: boolean) => void }
}

/** The SDK's workflow_progress: phase entries, then one entry per agent with its latest state. */
export function workflowOf(progress: any[]): Pick<WorkflowView, 'phases' | 'agents'> {
  const phases = progress.filter((p) => p.type === 'workflow_phase').sort((a, b) => a.index - b.index).map((p) => String(p.title ?? ''))
  const agents = progress.filter((p) => p.type === 'workflow_agent').sort((a, b) => a.index - b.index).map((a) => ({
    label: String(a.label ?? a.promptPreview ?? ''),
    ...(a.phaseIndex != null && { phase: a.phaseIndex - 1 }),
    ...(a.model && { model: a.model }),
    state: a.state === 'done' ? 'done' as const : /fail|error/.test(a.state) ? 'failed' as const : a.startedAt ? 'running' as const : 'queued' as const,
    ...(a.state !== 'done' && a.lastToolName && { tool: [a.lastToolName, a.lastToolSummary].filter(Boolean).join(' · ') }),
    ...(a.tokens != null && { tokens: a.tokens }),
    ...(a.toolCalls != null && { toolCalls: a.toolCalls }),
    ...(a.durationMs != null && { durationMs: a.durationMs }),
    ...(a.resultPreview && { result: String(a.resultPreview).slice(0, 300) }),
  }))
  return { phases, agents }
}

const PLAN_WRITES = ['Edit', 'Write']
/** Claude's own cron tools keep their jobs in the CLI, which exits with the turn: a chat uses the app's (`loop`) instead. */
const LOOP_TOOLS = ['CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup']
/** Denies a file edit unless it's in Claude's plans folder. */
export const planOnly = (plans: string) => async (input: any) => {
  const p = String(input.tool_input?.file_path ?? '').replaceAll('\\', '/')
  if (p.startsWith(`${plans.replaceAll('\\', '/')}/`) && !p.split('/').includes('..')) return {}
  return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: "You don't edit files here: only your plan file. You lead a team: hand the edit to a worker with worker_send, one of your crew tools." } }
}
const sdkMode = (m: PermissionMode) => (m === 'agent' ? undefined : m === 'review' ? 'default' : m)

export function summarizeTool(name: string, input: any): string {
  if (!input || typeof input !== 'object') return ''
  // a workflow's input is its whole script: its meta.name says it
  if (name === 'Workflow') return String(input.name ?? /\bname:\s*['"`]([^'"`]+)/.exec(String(input.script ?? ''))?.[1] ?? '')
  return String(input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? JSON.stringify(input)).slice(0, 160)
}

const resultSummary = (content: unknown): string => {
  const text = Array.isArray(content) ? content.map((c: any) => c.text ?? '').join(' ') : String(content ?? '')
  const first = text.trim().split('\n')[0] ?? ''
  const lines = text.trim() ? text.trim().split('\n').length : 0
  const cut = first.length > 100 ? first.slice(0, 100) + '…' : first
  return lines > 1 ? `${cut} (${lines} lines)` : cut
}

/** A background command's last lines, as a terminal would leave them (colors and progress redraws gone). undefined: unreadable. */
export function readTail(file: string, lines = 8): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const size = fstatSync(fd).size
    const buf = Buffer.alloc(Math.min(size, 8192))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    const text = buf.toString('utf8').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    return text.split('\n').map((l) => l.split('\r').filter(Boolean).pop() ?? '').slice(-lines - 1).join('\n').trim()
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const image = (p: string) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: `image/${p.split('.').pop()}` as 'image/png', data: readFileSync(p).toString('base64') } })
const userMsg = (text: string, paths: string[]): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: paths.length ? [...(text ? [{ type: 'text' as const, text }] : []), ...paths.map(image)] : text }, // the API refuses an empty text block
  parent_tool_use_id: null,
  session_id: '',
  uuid: randomUUID(),
})

/** The turn's input, held open so a message sent mid-turn reaches the running turn (Claude folds it in between tool rounds). */
export function inbox() {
  const items: SDKUserMessage[] = []
  let wake: (() => void) | null = null
  let closed = false
  return {
    get closed() { return closed },
    push(m: SDKUserMessage) { items.push(m); wake?.() },
    close() { closed = true; wake?.() },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift()!
        if (closed) return
        await new Promise<void>((r) => (wake = r))
        wake = null
      }
    },
  }
}

// The `claude` the Agent SDK runs. From source it's the SDK's own (a platform package in node_modules). The packaged app
// ships none and runs the user's installed Claude Code: the native installer's ~/.local/bin first (found even when it was
// installed after the app took its PATH), else the one on PATH. Not found: the error says how to install it.
// ponytail: an npm install on Windows is a .cmd shim the SDK can't spawn; the native installer (what the app offers) isn't.
export function claudeBin(): string {
  const exe = isWin ? 'claude.exe' : 'claude'
  if (!app.packaged) try { return createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${exe}`) } catch {}
  const local = join(homedir(), '.local', 'bin', exe)
  const found = existsSync(local) ? local : which('claude')
  if (!found) throw new Error(t('Claude Code is not installed. Install it from a terminal: {cmd}', { cmd: isWin ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash' }))
  return found
}

/** A project inside WSL runs that Linux's own claude (its login, its tools) in the project's Linux folder. */
const inWsl = (cwd: string) => (s: SpawnOptions) => {
  const h = inHost('claude', s.args, cwd, true)
  const names = Object.keys(s.env).filter((k) => /^(CLAUDE|ANTHROPIC)_/.test(k))
  const child = spawn(h.cmd, h.args, { env: { ...s.env, WSLENV: wslEnv(s.env, names, ['CLAUDE_CONFIG_DIR']) }, stdio: ['pipe', 'pipe', 'pipe'], signal: s.signal, windowsHide: true })
  child.stderr.resume() // the SDK doesn't read a custom spawn's: never stall on a full pipe
  return child
}

const envOf = (a: Account) => ({ ...(process.env as Record<string, string>), ...(a.configDir ? { CLAUDE_CONFIG_DIR: a.configDir } : {}) })

/**
 * Claude in Chrome's "Enabled by default" (claudeInChromeDefaultEnabled in the account's config). An SDK session ignores it:
 * the CLI connects Chrome at start-up only with --chrome or CLAUDE_CODE_ENABLE_CFC=1, so the app passes the latter for it.
 */
export function chromeByDefault(a: Account, home = join(homedir(), '.claude.json')): boolean {
  // where the CLI keeps it: $CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json (a stray ~/.claude/.claude.json isn't read)
  const read = (f: string): boolean | undefined => {
    try {
      const v = JSON.parse(readFileSync(f, 'utf8')).claudeInChromeDefaultEnabled
      return typeof v === 'boolean' ? v : undefined
    } catch {
      return undefined
    }
  }
  // an app account (its own config dir) that never chose follows the plain CLI's choice, as Claude Code does on this Mac
  return (a.configDir ? read(join(a.configDir, '.claude.json')) : undefined) ?? read(home) ?? false
}

export const chromeEnabled = (a: Account, override?: boolean) =>
  override ?? (process.env.CLAUDE_CODE_ENABLE_CFC === undefined ? chromeByDefault(a) : /^(1|true|yes|on)$/i.test(process.env.CLAUDE_CODE_ENABLE_CFC))

/**
 * The models this account can use, straight from the CLI (no prompt is sent): aliases like `opus` become the model
 * they resolve to, and the "Default (recommended)" row names the default. `known` is every id or alias it accepts.
 */
export async function claudeModels(account: Account): Promise<{ models: ModelInfo[]; default: string; known: string[] }> {
  const abortController = new AbortController()
  const input = inbox() // held open and never written: only the control channel is used
  const q = query({ prompt: input, options: { cwd: tmpdir(), pathToClaudeCodeExecutable: claudeBin(), abortController, env: envOf(account) } })
  try {
    const rows = await q.supportedModels()
    const plain = (id: string) => id.replace(/-\d{8}$/, '') // claude-haiku-4-5-20251001 → claude-haiku-4-5
    const models: ModelInfo[] = []
    for (const r of rows) {
      const id = plain(r.resolvedModel ?? r.value)
      if (r.value === 'default' || models.some((m) => m.id === id)) continue
      const known = CLAUDE.find((m) => m.id === id)
      models.push({ id, label: r.displayName, description: r.description, efforts: r.supportedEffortLevels ?? known?.efforts ?? [], contextWindow: known?.contextWindow ?? 200_000 })
    }
    const def = rows.find((r) => r.value === 'default')
    const known = rows.flatMap((r) => [r.value, ...(r.resolvedModel ? [r.resolvedModel, plain(r.resolvedModel)] : [])]).filter((v) => v !== 'default')
    return { models, default: def ? plain(def.resolvedModel ?? models[0].id) : models[0].id, known: [...new Set(known)] }
  } finally {
    input.close()
    abortController.abort()
  }
}

/**
 * What /usage shows (5h, weekly and per-model windows), straight from the CLI: no prompt is sent. Empty for an API key.
 * ponytail: the SDK marks this call experimental; if it's renamed, the usage popup keeps the last reading from a chat.
 */
export async function claudeUsage(account: Account): Promise<RateLimit[]> {
  const abortController = new AbortController()
  const input = inbox()
  const q = query({ prompt: input, options: { cwd: tmpdir(), pathToClaudeCodeExecutable: claudeBin(), abortController, env: envOf(account) } })
  try {
    const u = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })
    return Object.entries(u.rate_limits ?? {})
      .filter(([kind, w]: [string, any]) => /^(five_hour|seven_day)/.test(kind) && w?.utilization != null)
      .map(([kind, w]: [string, any]) => ({ accountId: account.id, kind, utilization: w.utilization / 100, resetsAt: w.resets_at ? Date.parse(w.resets_at) / 1000 : undefined, status: 'allowed' }))
  } finally {
    input.close()
    abortController.abort()
  }
}

/** One quick answer from a fast model at its lowest effort, with no tools, MCP servers, thinking, settings or saved session (a few hundred tokens): for small chores like naming a chat. `model`: another one, for a bigger chore (a hand-off's brief). */
export async function claudeOnce(account: Account, system: string, prompt: string, signal?: AbortSignal, model = { model: 'haiku', effort: 'low' }): Promise<string> {
  let out = ''
  const abortController = new AbortController()
  signal?.addEventListener('abort', () => abortController.abort(), { once: true })
  const q = query({ prompt, options: { cwd: tmpdir(), pathToClaudeCodeExecutable: claudeBin(), abortController, model: model.model, effort: model.effort as 'low', systemPrompt: system, tools: [], settingSources: [], strictMcpConfig: true, thinking: { type: 'disabled' }, maxTurns: 1, persistSession: false, env: envOf(account) } })
  for await (const m of q) if (m.type === 'result' && m.subtype === 'success') out = m.result
  return out.trim()
}

/** account:server pairs the user was already told need sign-in, so every turn doesn't repeat it */
export const toldAuth = new Set<string>()

/** A CLI for this folder that runs no prompt: only its control channel (MCP status and actions) is used. */
export function controlQuery(account: Account, cwd: string, untrusted = false) {
  const abortController = new AbortController()
  const input = inbox() // held open and never written
  const q = query({ prompt: input, options: { cwd, pathToClaudeCodeExecutable: claudeBin(), abortController, settingSources: untrusted ? ['user'] : ['user', 'project', 'local'], env: envOf(account) } })
  return { q, close: () => (input.close(), abortController.abort()) }
}

const CHROME_BROWSERS = 'mcp__claude-in-chrome__list_connected_browsers'

/** The Chrome MCP server can be connected while no browser is attached. Ask it only for connection status. */
export async function checkChrome(account: Account, cwd: string, untrusted?: boolean): Promise<ChromeStatus> {
  const abortController = new AbortController()
  // start-up and the call each get their own time: a cold CLI and the extension's server coming up can each take seconds
  let timer = setTimeout(() => abortController.abort(), 15_000)
  const input = inbox()
  try {
    const q = query({ prompt: input, options: {
      cwd, pathToClaudeCodeExecutable: claudeBin(), abortController, env: { ...envOf(account), CLAUDE_CODE_ENABLE_CFC: '1' },
      extraArgs: { chrome: null }, strictMcpConfig: true, persistSession: false,
      // dontAsk refuses anything that would ask: allow just this read-only status call (a deny rule of the user's still wins)
      settingSources: untrusted ? ['user'] : ['user', 'project', 'local'], permissionMode: 'dontAsk', allowedTools: [CHROME_BROWSERS],
    } }) as ReturnType<typeof query> & {
      request?: (msg: { subtype: 'mcp_call'; tool: string; check_permissions: true; result_not_for_model: true }) => Promise<{
        response?: { isError?: boolean; content?: { type: string; text?: string }[] }
      }>
    }
    const init = await q.initializationResult() as { capabilities?: string[] }
    // The SDK has no public wrapper for this control request. Older CLIs can ignore check_permissions entirely.
    if (!q.request || !init.capabilities?.includes('mcp_call_check_permissions_v1') || !init.capabilities.includes('mcp_call_result_not_for_model_v1')) return 'unknown'
    clearTimeout(timer)
    timer = setTimeout(() => abortController.abort(), 15_000)
    const { response } = await q.request({
      subtype: 'mcp_call', tool: CHROME_BROWSERS, check_permissions: true, result_not_for_model: true,
    })
    if (response?.isError) return 'unknown'
    const browsers: unknown = JSON.parse(response?.content?.find((block) => block.type === 'text')?.text ?? 'null')
    return Array.isArray(browsers) ? (browsers.length ? 'ready' : 'reconnect') : 'unknown'
  } catch {
    return 'unknown'
  } finally {
    clearTimeout(timer)
    input.close()
    abortController.abort()
  }
}

/** One server as the MCP list and the /mcp card show it. */
export const claudeServer = (s: McpServerStatus): McpServer => ({
  name: s.name,
  status: s.status,
  ...(s.error && { error: s.error }),
  ...(s.scope && { scope: s.scope === 'claudeai' ? 'claude.ai' : s.scope }),
  tools: (s.tools ?? []).map((x) => x.name),
  ...((s.scope === 'claudeai' || s.config?.type === 'claudeai-proxy') && { managed: true }),
  ...((s.config?.type === 'http' || s.config?.type === 'sse') && { oauth: true }),
})

export async function runClaude(o: RunOptions): Promise<void> {
  const abortController = new AbortController()
  const input = inbox()
  const first = userMsg(o.prompt, o.images ?? [])
  /** messages sent that no turn has answered yet */
  const pending = new Set<string>([first.uuid!])
  input.push(first)
  o.signal.addEventListener('abort', () => {
    abortController.abort()
    input.close()
  })
  const q = query({
    prompt: input,
    options: {
      cwd: o.cwd,
      pathToClaudeCodeExecutable: wslOf(o.cwd) ? 'claude' : claudeBin(), // in WSL that Linux's own runs (inWsl): this machine needs none
      model: o.model,
      effort: o.effort as any,
      includePartialMessages: !!o.onTextDelta,
      permissionMode: sdkMode(o.mode),
      // Claude refuses Bypass unless asked for it explicitly; a chat switched to it mid-turn gets it from its next turn
      ...(o.mode === 'bypassPermissions' && { allowDangerouslySkipPermissions: true }),
      resume: o.resume,
      forkSession: o.fork,
      additionalDirectories: o.dirs?.map((d) => pathFor(o.cwd, d)),
      ...(o.chrome != null && { extraArgs: { [o.chrome ? 'chrome' : 'no-chrome']: null } }),
      ...(wslOf(o.cwd) ? { spawnClaudeCodeProcess: inWsl(o.cwd) } : {}),
      abortController,
      // a PR's checkout or a synced folder: its .claude settings (hooks, allow rules) aren't the user's
      settingSources: o.untrusted ? ['user'] : ['user', 'project', 'local'],
      ...(o.ultracode ? { settings: { ultracode: true } } : {}),
      ...(o.instructions ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: o.instructions } } : {}),
      // The user's own settings may register this app's MCP server; an agent inside the app must not drive the app.
      disallowedTools: ['mcp__those-guys', ...(o.mode === 'review' ? ['Edit', 'Write', 'NotebookEdit'] : []), ...(o.loop ? LOOP_TOOLS : []), ...(o.disallow ?? []).filter((x) => !PLAN_WRITES.includes(x))],
      // Plan mode saves its plan with Write/Edit, so an agent kept from editing keeps them for its plan file only (a hook holds in every mode).
      ...(o.disallow?.some((x) => PLAN_WRITES.includes(x)) ? { hooks: { PreToolUse: [{ matcher: PLAN_WRITES.join('|'), hooks: [planOnly(pathFor(o.cwd, join(o.account.configDir ?? join(homedir(), '.claude'), 'plans')))] }] } } : {}),
      ...(o.mcp || o.loop ? {
        mcpServers: { ...(o.mcp && { crew: { type: 'stdio' as const, ...o.mcp } }), ...(o.loop && { loop: o.loop }) },
        allowedTools: [...(o.mcp ? ['mcp__crew'] : []), ...(o.loop ? ['mcp__loop'] : [])],
      } : {}),
      // Session state events distinguish active turns from idle connections with background shells.
      // Headless Claude has no task tools unless asked; they're its plan, shown as the chat's steps.
      // REPORT_FINDINGS: /code-review hands its findings to ReportFindings (the chat's review card) instead of printing them.
      // An exported default wins over the account default. A per-chat choice wins over both.
      // STOP_HOOK_BLOCK_CAP: an unmet /goal sends Claude back in even when it only waits on the user (8 times by default), holding their messages; tool use restarts the count.
      env: { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: '2', ...(chromeByDefault(o.account) && { CLAUDE_CODE_ENABLE_CFC: '1' }), ...envOf(o.account), ...(o.chrome != null && { CLAUDE_CODE_ENABLE_CFC: o.chrome ? '1' : '0' }), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', CLAUDE_CODE_REPORT_FINDINGS: '1' },
      canUseTool: async (tool, input, { suggestions }): Promise<PermissionResult> => {
        // Claude asking the user something: the answers ride back in the tool's input.
        if (tool === 'AskUserQuestion') {
          const answers = await o.askQuestions((input as any).questions ?? [])
          if (o.signal.aborted) return { behavior: 'deny', message: 'The user stopped this turn.', interrupt: true }
          if (!answers) return { behavior: 'deny', message: 'The user dismissed the question. Ask what to do instead.' }
          return { behavior: 'allow', updatedInput: { ...input, answers } }
        }
        // End of plan mode: approving switches the session's mode, so Claude implements in this same turn.
        if (tool === 'ExitPlanMode') {
          const r = await o.askPlan(String((input as any).plan ?? ''))
          if (o.signal.aborted) return { behavior: 'deny', message: 'The user stopped this turn.', interrupt: true }
          if ('model' in r && r.model) return { behavior: 'deny', message: 'The user approved this plan and handed it to another agent to implement. Do not implement it. Reply with one short line and stop.' }
          if ('team' in r && r.team) return { behavior: 'deny', message: 'The user approved this plan and handed it to a team to implement. Do not implement it. Reply with one short line and stop.' }
          if ('feedback' in r) return { behavior: 'deny', message: r.feedback ? `The user wants to keep planning. Their feedback: ${r.feedback}` : 'The user wants to keep planning. Ask what to change.' }
          return { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: sdkMode(r.mode) ?? 'default', destination: 'session' }] }
        }
        const d = await o.askPermission(tool, summarizeTool(tool, input))
        // Stopped with the prompt open: a plain deny lets the model retry, so end the turn instead.
        if (o.signal.aborted) return { behavior: 'deny', message: 'The user stopped this turn.', interrupt: true }
        if (d === 'deny') return { behavior: 'deny', message: 'The user said no. Ask what to do instead.' }
        // forever: the rule goes to Claude's own user settings (this account's ~/.claude/settings.json), so no chat asks again
        if (d === 'forever') return { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'addRules', rules: [{ toolName: tool }], behavior: 'allow', destination: 'userSettings' }] }
        return { behavior: 'allow', updatedInput: input, ...(d === 'always' && suggestions ? { updatedPermissions: suggestions } : {}) }
      },
    },
  })

  // /goal: what's known of it, a change asked for that the CLI takes once this turn is over ('' ends it), and the replies held back while a check may be going nowhere
  let goal = o.goal
  let change: string | undefined
  let changeSent = false
  let cut = false // interrupted by the app for that change, not by the user
  let idle = false
  let capped = false
  let held: string[] | undefined
  let checks: GoalCheck[] = []
  const setGoal = (g: Goal | undefined) => { goal = g; o.onGoal?.(g) }
  const sendChange = () => {
    if (changeSent) return
    changeSent = true
    const m = userMsg(change ? `/goal ${change}` : '/goal clear', [])
    pending.add(m.uuid!)
    input.push(m)
  }
  const cutTurn = () => { cut = true; q.interrupt().catch(() => {}) }
  const release = () => { held?.forEach((text) => o.emit({ t: 'text', text })); held = undefined }
  const readGoal = (sid: string) => lastGoal(transcript(o.account.configDir ?? join(homedir(), '.claude'), o.cwd, sid))

  // 'agent' defers to the user's settings, which can't be re-applied mid-turn; it takes effect next turn.
  o.onLive?.({
    setGoal: (text) => {
      if (input.closed) return false
      change = text
      changeSent = false
      if (idle) sendChange()
      else if (text) cutTurn() // a new goal: go on with it now. An ended one lets the turn finish
      return true
    },
    stopTask: (id) => void q.stopTask(id).catch(() => {}),
    mcp: {
      reconnect: (name) => void q.reconnectMcpServer(name).catch(() => {}),
      toggle: (name, on) => void q.toggleMcpServer(name, on).catch(() => {}),
    },
    setMode: (m) => {
      const s = sdkMode(m)
      if (s) q.setPermissionMode(s).catch((e) => o.emit({ t: 'notice', text: t("Claude didn't switch modes: {reason}", { reason: e?.message ?? e }) }))
    },
    steer: async (text, images) => {
      if (input.closed) return false
      const m = userMsg(text, images)
      pending.add(m.uuid!)
      input.push(m)
      return true // in the chat now, like Codex's, not once the CLI takes it in
    },
  })

  let lastInput = 0
  let toldMode = false
  const bash = new Map<string, string>() // Bash call id → its command, to tell a lookup's miss from a failure
  // Claude's plan: TodoWrite sends it whole; the Task tools build it a task at a time, so it's kept here and sent whole
  const tasks = new Map<string, PlanStep>() // task id → its step, in the order they were made
  const creating = new Map<string, string>() // TaskCreate call → its subject, until the result names the task
  const plan = () => o.emit({ t: 'steps', items: [...tasks.values()].map((s) => ({ ...s })) })
  /** background agents and commands still running; when one finishes, Claude takes another turn */
  let bgTasks = 0
  /** what those still running are, for the notice shown while the turn waits on them */
  let bgWork: string[] = []
  let shownWork: string[] = [] // those the chat has no other view of
  let waitingOn = ''
  let streamed = false // text went out as deltas that no complete message has replaced yet
  const workflows = new Map<string, WorkflowView>() // by task id
  // Commands Claude left running in the background: their card follows them, reading the output file once a second.
  const commands = new Map<string, string>() // Bash call → its command
  const abouts = new Map<string, string>() // Bash call → what the agent said it does
  const outFiles = new Map<string, string>() // Bash call → where its output goes, from the call's result
  const bgs = new Map<string, BgTask>() // by task id
  let poll: ReturnType<typeof setInterval> | undefined
  const tick = () => {
    for (const b of bgs.values()) {
      const tail = b.file ? readTail(b.file) : undefined
      if (tail !== undefined && tail !== b.tail) (b.tail = tail), o.emit({ t: 'bg', bg: { ...b } })
    }
    if (!bgs.size && poll) (clearInterval(poll), (poll = undefined))
  }
  const inBg = new Set<string>() // Bash calls left in the background: asked for, or their result says so
  const waiting = new Map<string, string>() // Bash call → its task, while the turn still waits for it
  const startBg = (id: string, taskId: string) => {
    const b: BgTask = { id, taskId, command: commands.get(id)!, about: abouts.get(id), status: 'running', startedAt: Date.now(), file: outFiles.get(id) }
    b.tail = b.file ? readTail(b.file) : undefined
    bgs.set(taskId, b)
    o.emit({ t: 'bg', bg: { ...b } })
    poll ??= setInterval(tick, 1000)
  }
  const endBg = (taskId: string, status: BgTask['status'], file?: string) => {
    const b = bgs.get(taskId)
    if (!b) return
    bgs.delete(taskId)
    b.file = file || b.file
    o.emit({ t: 'bg', bg: { ...b, status, endedAt: Date.now(), tail: (b.file && readTail(b.file)) ?? b.tail } })
  }
  try {
    for await (const m of q as AsyncIterable<SDKMessage>) {
      if (o.signal.aborted) break // whatever the CLI says while it shuts down (abort errors, retries) is not part of the chat
      // the CLI's own answer to /goal: the chat shows the goal itself instead
      const said = m.type === 'assistant' && (m.message as any).model === '<synthetic>' ? (m.message as any).content?.[0]?.text : undefined
      const set = typeof said === 'string' ? /^(?:Goal set: ([\s\S]+)|Goal cleared: |No goal set$)/.exec(said) : null
      if (set) {
        change = undefined
        if (set[1]) setGoal({ text: set[1], sid: m.session_id!, since: Date.now(), n: 0 })
        else {
          if (goal) o.emit({ t: 'goal', state: 'ended', text: goal.text })
          setGoal(undefined)
        }
        checks = []
        continue
      }
      if (m.type === 'system' && (m as any).subtype === 'init') {
        o.onSession(m.session_id)
        // The CLI quietly runs a mode it can't use (auto off for the plan, model, fast mode or settings) as default, saying so only in its terminal UI.
        const want = sdkMode(o.mode)
        const got = (m as any).permissionMode
        if (want && got && want !== got && !toldMode) {
          toldMode = true
          o.emit({ t: 'notice', text: want === 'auto' ? t("Claude can't use auto mode here (your plan, this model, fast mode or disableAutoMode in your settings), so it's asking for each action. Pick Auto-approve edits or another model.") : t('Claude is running in {mode} mode, not {want}.', { mode: got, want }) })
        }
      }
      // a failed request is retried from the start: what it streamed would show twice
      else if (m.type === 'system' && m.subtype === 'api_retry') { if (streamed) (streamed = false), o.onTextDelta?.('', true) }
      // the CLI gave up on a goal (or the user's own Stop hook) that kept sending Claude back with nothing done
      else if (m.type === 'system' && m.subtype === 'informational' && /blocked the turn from ending/.test(m.content)) {
        capped = true
        if (goal && checks.length) {
          o.emit({ t: 'goal', state: 'wait', text: goal.text, checks })
          setGoal({ ...goal, stuck: true })
        } else o.emit({ t: 'notice', text: t('Stopped: a goal or Stop hook kept sending Claude back with nothing left to do. A goal is checked again after your next message; /goal clear ends it.') })
      }
      else if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
        bgTasks = m.tasks.length
        bgWork = m.tasks.filter((t) => !t.ambient && t.task_type !== 'local_bash').map((t) => t.description)
        shownWork = m.tasks.filter((t) => !t.ambient && t.task_type !== 'local_bash' && t.task_type !== 'local_workflow').map((t) => t.description)
      }
      else if (m.type === 'system' && m.subtype === 'task_started' && m.task_type === 'local_bash' && m.tool_use_id && commands.has(m.tool_use_id)) {
        // every Bash call that runs a while is a task, the ones the turn waits for too: a card only for one left in the background
        if (inBg.has(m.tool_use_id)) startBg(m.tool_use_id, m.task_id)
        else waiting.set(m.tool_use_id, m.task_id)
      } else if (m.type === 'system' && m.subtype === 'task_notification' && bgs.has(m.task_id)) endBg(m.task_id, m.status, m.output_file)
      // A workflow shows as a live card under its Workflow call, so its own waiting notice would only repeat it
      else if (m.type === 'system' && m.subtype === 'task_started' && m.task_type === 'local_workflow' && m.tool_use_id) {
        const wf: WorkflowView = { id: m.tool_use_id, taskId: m.task_id, name: m.workflow_name ?? '', description: m.description, status: 'running', startedAt: Date.now(), phases: [], agents: [] }
        workflows.set(m.task_id, wf)
        o.emit({ t: 'workflow', wf })
      } else if (m.type === 'system' && m.subtype === 'task_progress' && workflows.has(m.task_id) && (m as any).workflow_progress) {
        const wf = { ...workflows.get(m.task_id)!, ...workflowOf((m as any).workflow_progress) }
        workflows.set(m.task_id, wf)
        o.emit({ t: 'workflow', wf })
      } else if (m.type === 'system' && m.subtype === 'task_notification' && workflows.has(m.task_id)) {
        const wf: WorkflowView = { ...workflows.get(m.task_id)!, status: m.status, endedAt: Date.now() }
        workflows.delete(m.task_id)
        o.emit({ t: 'workflow', wf })
      }
      // Close only once nothing is left: permission prompts, questions and plans answer over this input, so the
      // turn that follows a background task needs it open (and closing it makes the CLI kill running tasks).
      else if (m.type === 'system' && m.subtype === 'session_state_changed') {
        idle = m.state === 'idle'
        if (m.state === 'idle' && !pending.size && !bgWork.length) {
          // A preview server may run indefinitely. Keep its input alive without keeping the chat busy.
          const keepAlive = o.onBusy?.(false)
          if (!bgTasks || !keepAlive) input.close()
        } else {
          o.onBusy?.(true)
          // Claude idles until a background agent reports, which can take many minutes: say so, or the chat looks hung.
          const w = m.state === 'idle' && !pending.size ? shownWork.join(', ') : ''
          if (w && w !== waitingOn) o.emit({ t: 'notice', text: t('Waiting on background work: {work}. Send a message to steer, esc to stop.', { work: w }) })
          waitingOn = w
        }
      } else if (m.type === 'stream_event') {
        const e = m.event
        if (m.parent_tool_use_id || held) continue // a subagent's text stays inside its Task line; a held reply may never show
        // a new request with text still unreplaced is a retry: start the preview over
        if (e.type === 'message_start' && streamed) (streamed = false), o.onTextDelta?.('', true)
        else if (e.type === 'content_block_start' && e.content_block.type === 'text' && streamed) o.onTextDelta?.('\n\n') // a second text block of one reply
        else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta' && e.delta.text) (streamed = true), o.onTextDelta?.(e.delta.text)
      } else if (m.type === 'assistant') {
        if (m.parent_tool_use_id) continue // subagent chatter stays inside its Task line
        const u = (m.message as any).usage
        if (u) lastInput = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
        for (const b of (m.message as any).content ?? []) {
          if (b.type === 'text') streamed = false // the complete text replaces its preview
          if (b.type === 'tool_use') release(), (checks = []) // it's getting on with the goal
          if (b.type === 'text' && b.text.trim()) held ? held.push(b.text) : o.emit({ t: 'text', text: b.text })
          if (b.type === 'tool_use') o.emit({ t: 'tool_start', id: b.id, name: b.name, summary: summarizeTool(b.name, b.input), input: b.input })
          if (b.type === 'tool_use' && b.name === 'Bash') bash.set(b.id, String(b.input?.command ?? '')), commands.set(b.id, String(b.input?.command ?? '')), b.input?.run_in_background === true && inBg.add(b.id), typeof b.input?.description === 'string' && b.input.description.trim() && abouts.set(b.id, b.input.description.trim())
          if (b.type !== 'tool_use') continue
          if (b.name === 'TodoWrite' && Array.isArray(b.input?.todos)) o.emit({ t: 'steps', items: b.input.todos.map((x: any) => planStep(String(x.content ?? ''), x.status)) })
          if (b.name === 'TaskCreate') creating.set(b.id, String(b.input?.subject ?? ''))
          const task = b.name === 'TaskUpdate' ? tasks.get(String(b.input?.taskId)) : undefined
          if (task) {
            if (b.input.status === 'deleted') tasks.delete(String(b.input.taskId))
            else {
              if (b.input.subject) task.text = String(b.input.subject)
              if (b.input.status) task.status = planStep('', b.input.status).status
            }
            plan()
          }
        }
      } else if (m.type === 'user' && !m.parent_tool_use_id) {
        const content = (m.message as any).content
        const note: string = (m as any).isSynthetic ? (typeof content === 'string' ? content : content?.[0]?.text ?? '') : ''
        if (isFeedback(note)) {
          if (change !== undefined) { cutTurn(); continue }
          if (!goal) { // set before the app kept track of it
            const g = readGoal(m.session_id!)
            if (g && !g.met) goal = { text: g.condition, sid: m.session_id!, since: Date.now(), n: 0 }
          }
          const reason = goal && goalReason(note, goal.text)
          if (goal && reason !== undefined) {
            checks.push({ at: Date.now(), reason, ...(held?.length && { reply: held.join('\n\n') }) })
            held = []
            setGoal({ ...goal, n: goal.n + 1, reason, at: Date.now(), stuck: false })
          }
          continue
        }
        if (Array.isArray(content))
          for (const b of content)
            if (b.type === 'tool_result') {
              const summary = resultSummary(b.content)
              const exit = Number(/^Exit code (\d+)/.exec(summary)?.[1])
              o.emit({ t: 'tool_result', id: b.tool_use_id, ok: !b.is_error || lookupMiss(bash.get(b.tool_use_id) ?? '', exit), summary })
              bash.delete(b.tool_use_id)
              const out = commands.has(b.tool_use_id) && /written to:\s*(\S+?)[.,;]?(?:\s|$)/.exec(Array.isArray(b.content) ? b.content.map((c: any) => c.text ?? '').join(' ') : String(b.content ?? ''))?.[1]
              const held = waiting.get(b.tool_use_id)
              waiting.delete(b.tool_use_id)
              if (out) {
                outFiles.set(b.tool_use_id, out)
                inBg.add(b.tool_use_id)
                if (held) startBg(b.tool_use_id, held) // the turn stopped waiting for it (its timeout): it runs on
                const bg = [...bgs.values()].find((x) => x.id === b.tool_use_id)
                if (bg) (bg.file = out), tick()
              }
              const made = creating.has(b.tool_use_id) && /Task #(\S+) created/.exec(summary)?.[1]
              if (made) tasks.set(made, planStep(creating.get(b.tool_use_id)!)), plan()
              creating.delete(b.tool_use_id)
            }
      } else if (m.type === 'rate_limit_event') {
        const r = m.rate_limit_info
        // ponytail: unifiedWindows is untyped in the SDK; if it disappears, only the status shows.
        const windows: Record<string, { utilization?: number; resetsAt?: number }> = (r as any).unifiedWindows ?? {}
        if (!Object.keys(windows).length) o.onRateLimit({ accountId: o.account.id, kind: r.rateLimitType ?? 'five_hour', utilization: r.utilization, resetsAt: r.resetsAt, status: r.status })
        for (const [kind, w] of Object.entries(windows)) o.onRateLimit({ accountId: o.account.id, kind, utilization: w.utilization, resetsAt: w.resetsAt, status: r.status })
      } else if (m.type === 'result') {
        // A steer that came too late to fold in runs as its own follow-up turn; the chat's turn ends with the last one.
        // ponytail: a CLI without either UUID echo counts everything as answered, so a late steer is dropped.
        const took = m.user_message_uuids ?? (m.user_message_uuid ? [m.user_message_uuid] : [...pending])
        for (const u of took) pending.delete(u)
        release()
        if (change !== undefined) sendChange()
        const ours = cut
        cut = false
        if (m.is_error && !ours) o.onFailure?.()
        if (m.subtype !== 'success' && !ours) o.emit({ t: 'error', text: t('Claude stopped: {reason}', { reason: m.subtype.replace(/_/g, ' ') }) })
        if (pending.size) continue
        // over without the CLI giving up: the goal was met, which only the transcript says (it's written a moment later)
        for (let i = 0; goal && !goal.met && !capped && !m.is_error && i < 8; i++) {
          const g = readGoal(m.session_id)
          if (g?.met && !g.sentinel && g.condition === goal.text) {
            o.emit({ t: 'goal', state: 'met', text: goal.text, n: g.iterations ?? goal.n + 1, ms: g.durationMs ?? Date.now() - goal.since })
            setGoal({ ...goal, met: true, reason: g.reason, at: Date.now() })
          } else await new Promise((r) => setTimeout(r, 150))
        }
        capped = false
        checks = []
        // The CLI's own "needs auth" hint only shows in its terminal UI, and a skill whose server isn't signed in just fails.
        const mcp = (await Promise.resolve().then(() => q.mcpServerStatus()).catch(() => [])).filter((s) => !(o.mcp && s.name === 'crew') && !(o.loop && s.name === 'loop'))
        if (mcp.length) o.onMcp?.(mcp.map(claudeServer))
        const auth = mcp.filter((s) => s.status === 'needs-auth' && !toldAuth.has(`${o.account.id}:${s.name}`))
        auth.forEach((s) => toldAuth.add(`${o.account.id}:${s.name}`))
        if (auth.length) {
          const servers = auth.map((s) => s.name).join(', ')
          o.emit({ t: 'notice', text: auth.length > 1 ? t('{servers} need sign-in. Run /mcp or use the MCP button.', { servers }) : t('{servers} needs sign-in. Run /mcp or use the MCP button.', { servers }) })
        }
        const ctx = lastInput ? Math.round((lastInput / contextWindowOf(o.account, o.model)) * 100) : undefined
        o.emit({ t: 'turn_end', ctx, costUsd: m.total_cost_usd, ...((m as any).usage?.output_tokens && { tokens: (m as any).usage.output_tokens }) })
      }
    }
  } catch (err: any) {
    // Read from the SDK's own error, not a custom spawn: that would lose the stderr the SDK puts in it.
    const died = /^Claude Code process (exited with code|terminated by signal)/.exec(err?.message)
    if (died && !o.signal.aborted) o.onInterrupted?.(died[1] === 'terminated by signal' ? 'signal' : 'premature_exit')
    throw err
  } finally {
    for (const id of [...bgs.keys()]) endBg(id, 'stopped') // the CLI went away, and they with it
    if (poll) clearInterval(poll)
  }
}
