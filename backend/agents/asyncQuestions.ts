import { randomUUID } from 'node:crypto'
import type { AgentEvent, Question } from '../../shared/types'

export function questionReply(questionItemId: string, title: string, answer: string) {
  let question = ''
  for (const ch of title.replace(/[\r\n]/g, ' ')) {
    if (Buffer.byteLength(question + ch) > 512) break
    question += ch
  }
  if (Buffer.byteLength(questionItemId) > 512) return `> ${question}\n\n${answer}`
  return `<send_user_message_question_reply>\n${JSON.stringify([{ answer, question, questionItemId }])}\n</send_user_message_question_reply>`
}

// A fresh UI token per opening keeps replies from an old chat/session out of a resumed turn.
export type SendAnswer = (answer: string, ack: (accepted: boolean) => void) => void
const pending = new Map<string, (reply: unknown) => Promise<boolean>>()
export const answerAsync = (reqId: string, reply: unknown) => pending.get(reqId)?.(reply) ?? false

export function openAsync(emit: (event: AgentEvent) => void, q: Question, questionItemId: string, send: SendAnswer) {
  const reqId = randomUUID()
  let sending: ((ok: boolean) => void) | undefined
  const close = (answers: Record<string, string> | null, discarded = false) => {
    if (!pending.delete(reqId)) return false
    sending?.(answers !== null)
    emit({ t: 'question_done', reqId, answers, ...(discarded && { discarded }) })
    return true
  }
  pending.set(reqId, async (reply) => {
    if (sending) return false
    if (reply === null) return close(null, true)
    const value = reply && typeof reply === 'object' && Object.hasOwn(reply, q.question) && (reply as Record<string, unknown>)[q.question]
    if (typeof value !== 'string' || !value.trim()) return false
    return new Promise<boolean>((resolve) => {
      sending = resolve
      const ack = (ok: boolean) => {
        if (ok) close({ [q.question]: value })
        else resolve(false)
        sending = undefined
      }
      try { send(value, ack) } catch { ack(false) }
    })
  })
  emit({ t: 'question', reqId, questions: [q], questionItemId })
  return () => close(null)
}
