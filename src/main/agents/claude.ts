import { query, type SDKMessage, type PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import type { Account, AgentEvent, PermissionDecision, PermissionMode, PlanReply, Question, RateLimit } from '../../shared/types'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { contextWindowOf } from './models'

export interface RunOptions {
  account: Account
  model: string
  effort: string
  mode: PermissionMode
  cwd: string
  prompt: string
  /** absolute paths of images attached to the prompt */
  images?: string[]
  resume?: string
  signal: AbortSignal
  emit: (e: AgentEvent) => void
  onSession: (id: string) => void
  onRateLimit: (r: RateLimit) => void
  askPermission: (tool: string, summary: string) => Promise<PermissionDecision>
  askQuestions: (questions: Question[]) => Promise<Record<string, string> | null>
  askPlan: (plan: string) => Promise<PlanReply>
}

export function summarizeTool(name: string, input: any): string {
  if (!input || typeof input !== 'object') return ''
  return String(input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? JSON.stringify(input)).slice(0, 160)
}

const resultSummary = (content: unknown): string => {
  const text = Array.isArray(content) ? content.map((c: any) => c.text ?? '').join(' ') : String(content ?? '')
  const first = text.trim().split('\n')[0] ?? ''
  const lines = text.trim() ? text.trim().split('\n').length : 0
  const cut = first.length > 100 ? first.slice(0, 100) + '…' : first
  return lines > 1 ? `${cut} (${lines} lines)` : cut
}

/** A string prompt can't carry images, so it goes as one streamed user message with image blocks. */
async function* withImages(text: string, paths: string[]) {
  const image = (p: string) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: `image/${p.split('.').pop()}` as 'image/png', data: readFileSync(p).toString('base64') } })
  yield { type: 'user' as const, message: { role: 'user' as const, content: [{ type: 'text' as const, text }, ...paths.map(image)] }, parent_tool_use_id: null, session_id: '' }
}

// Packaged, the SDK resolves its native binary inside app.asar, which can't be spawned (ENOTDIR); point it at the unpacked copy.
const claudeBin = (() => {
  try { return createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`).replace(`app.asar/`, `app.asar.unpacked/`) } catch { return undefined }
})()

export async function runClaude(o: RunOptions): Promise<void> {
  const abortController = new AbortController()
  o.signal.addEventListener('abort', () => abortController.abort())
  const q = query({
    prompt: o.images?.length ? withImages(o.prompt, o.images) : o.prompt,
    options: {
      cwd: o.cwd,
      pathToClaudeCodeExecutable: claudeBin,
      model: o.model,
      effort: o.effort as any,
      permissionMode: o.mode === 'agent' ? undefined : o.mode === 'review' ? 'default' : o.mode,
      resume: o.resume,
      abortController,
      settingSources: ['user', 'project', 'local'],
      // The user's own settings may register this app's MCP server; an agent inside the app must not drive the app.
      disallowedTools: ['mcp__those-guys', ...(o.mode === 'review' ? ['Edit', 'Write', 'NotebookEdit'] : [])],
      env: { ...(process.env as Record<string, string>), ...(o.account.configDir ? { CLAUDE_CONFIG_DIR: o.account.configDir } : {}) },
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
          if ('feedback' in r) return { behavior: 'deny', message: r.feedback ? `The user wants to keep planning. Their feedback: ${r.feedback}` : 'The user wants to keep planning. Ask what to change.' }
          return { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: r.mode, destination: 'session' }] }
        }
        const d = await o.askPermission(tool, summarizeTool(tool, input))
        // Stopped with the prompt open: a plain deny lets the model retry, so end the turn instead.
        if (o.signal.aborted) return { behavior: 'deny', message: 'The user stopped this turn.', interrupt: true }
        if (d === 'deny') return { behavior: 'deny', message: 'The user said no. Ask what to do instead.' }
        return { behavior: 'allow', updatedInput: input, ...(d === 'always' && suggestions ? { updatedPermissions: suggestions } : {}) }
      },
    },
  })

  let lastInput = 0
  for await (const m of q as AsyncIterable<SDKMessage>) {
    if (o.signal.aborted) break // whatever the CLI says while it shuts down (abort errors, retries) is not part of the chat
    if (m.type === 'system' && (m as any).subtype === 'init') o.onSession(m.session_id)
    else if (m.type === 'assistant') {
      if (m.parent_tool_use_id) continue // subagent chatter stays inside its Task line
      const u = (m.message as any).usage
      if (u) lastInput = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
      for (const b of (m.message as any).content ?? []) {
        if (b.type === 'text' && b.text.trim()) o.emit({ t: 'text', text: b.text })
        if (b.type === 'tool_use') o.emit({ t: 'tool_start', id: b.id, name: b.name, summary: summarizeTool(b.name, b.input), input: b.input })
      }
    } else if (m.type === 'user' && !m.parent_tool_use_id) {
      const content = (m.message as any).content
      if (Array.isArray(content))
        for (const b of content)
          if (b.type === 'tool_result') o.emit({ t: 'tool_result', id: b.tool_use_id, ok: !b.is_error, summary: resultSummary(b.content) })
    } else if (m.type === 'rate_limit_event') {
      const r = m.rate_limit_info
      o.onRateLimit({ accountId: o.account.id, kind: r.rateLimitType ?? 'five_hour', utilization: r.utilization, resetsAt: r.resetsAt, status: r.status })
    } else if (m.type === 'result') {
      const ctx = lastInput ? Math.round((lastInput / contextWindowOf(o.account, o.model)) * 100) : undefined
      if (m.subtype !== 'success') o.emit({ t: 'error', text: `Claude stopped: ${m.subtype.replace(/_/g, ' ')}` })
      await planUsage(q, o)
      o.emit({ t: 'turn_end', ctx, costUsd: m.total_cost_usd })
    }
  }
}

/**
 * Rate-limit events carry only a status, so the % comes from the CLI's own /usage data.
 * ponytail: experimental SDK call; if it changes or fails, the bar just stays empty.
 */
async function planUsage(q: any, o: RunOptions) {
  try {
    const r = (await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })).rate_limits
    for (const kind of ['five_hour', 'seven_day'] as const) {
      const w = r?.[kind]
      if (w?.utilization != null) o.onRateLimit({ accountId: o.account.id, kind, utilization: w.utilization / 100, resetsAt: w.resets_at ? Date.parse(w.resets_at) / 1000 : undefined, status: 'allowed' })
    }
  } catch {}
}
