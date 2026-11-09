import type { LogEntry } from '../../shared/types'

const VERBATIM = 12 // turns kept with their tool calls; older ones keep only what was said

interface Turn {
  who: string
  lines: { text: string; tool?: true }[]
}

/** Group a chat log into turns: a user line, or everything one agent said and did. */
export function toTurns(entries: LogEntry[]): Turn[] {
  const turns: Turn[] = []
  let cur: Turn | null = null
  for (const e of entries) {
    if (e.t === 'user') {
      cur = { who: 'User', lines: [{ text: e.text }] }
      turns.push(cur)
    } else if (e.t === 'turn_start') {
      cur = { who: `Assistant (${e.model})`, lines: [] }
      turns.push(cur)
    } else if (cur && e.t === 'text') cur.lines.push({ text: e.text })
    else if (cur && e.t === 'tool_start') cur.lines.push({ text: `[ran ${e.name}: ${e.summary}]`, tool: true })
    else if (cur && e.t === 'plan') cur.lines.push({ text: `Plan:\n${e.plan}` })
    else if (cur && e.t === 'plan_done') cur.lines.push({ text: 'feedback' in e.reply ? `[the user asked to keep planning${e.reply.feedback ? ': ' + e.reply.feedback : ''}]` : '[the user approved the plan]' })
    else if (cur && e.t === 'question_done' && e.answers)
      cur.lines.push(...Object.entries(e.answers).map(([q, a]) => ({ text: `[asked the user "${q}"; they answered: ${a}]` })))
    else if (cur && e.t === 'tool_result' && !e.ok) cur.lines.push({ text: `[failed: ${e.summary}]`, tool: true })
  }
  return turns.filter((t) => t.lines.length)
}

/**
 * The handoff pack: what a model that has not seen (part of) this chat needs to continue it.
 * `from` is the log index the target model already saw up to (0 = nothing).
 */
export function buildPack(entries: LogEntry[], from = 0): string {
  const turns = toTurns(entries.slice(from))
  if (!turns.length) return ''
  const old = turns.slice(0, -VERBATIM)
  const recent = turns.slice(-VERBATIM)
  const files = [
    ...new Set(
      entries
        .filter((e): e is Extract<LogEntry, { t: 'tool_start' }> => e.t === 'tool_start' && /write|edit|patch|file/i.test(e.name))
        .map((e) => e.summary)
    ),
  ]
  const out: string[] = [
    from === 0
      ? 'You are continuing a conversation that started with another assistant. Here is what happened so far.'
      : 'While you were away, the conversation continued with another assistant. Here is what you missed.',
  ]
  // Decisions and constraints live in what was said, so older turns drop only their tool calls, never text.
  // ponytail: no size budget; a very long chat handed to a fresh account can crowd its context. Summarize old turns if that bites.
  const said = old.map((t) => ({ ...t, lines: t.lines.filter((l) => !l.tool) })).filter((t) => t.lines.length)
  const show = (t: Turn) => `${t.who}:\n${t.lines.map((l) => l.text).join('\n')}`
  if (said.length) out.push('', 'Earlier (tool calls left out):', ...said.map(show))
  out.push('', 'Recent turns:', ...recent.map(show))
  if (files.length) out.push('', `Files touched so far: ${files.join(', ')}`)
  out.push('', 'Continue from here. The next message is the user’s new request.')
  return out.join('\n')
}

/**
 * What a session that saw the log up to `from` is handed. A session from before the chat's latest hand-off (or none)
 * starts from that hand-off's brief and the turns after it, never the history before it: that's what the hand-off was for.
 */
export function packFor(entries: LogEntry[], from = 0): string {
  const h = entries.findLastIndex((e) => e.t === 'handoff')
  if (from > h) return buildPack(entries, from)
  const { brief } = entries[h] as Extract<LogEntry, { t: 'handoff' }>
  const rest = buildPack(entries, h + 1)
  return ['You are picking up a task from an earlier session of this chat. Its brief:', '', brief, '', rest || 'Continue from here. The next message is the user’s new request.'].join('\n')
}
