import { expect, test, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ARGS, badArgs } from '../shared/api'
import { remainingImages, remainingText } from './mobile/draft'
import { answerArgs, AsyncQuestion, takeQuestionDrafts } from './AsyncQuestion'
import type { LogEntry } from '../shared/types'

test('expiry recovers typed answers once, excluding deliveries, explicit discards and still-open cards', () => {
  const values = new Map(['a', 'b', 'c', 'd', 'e'].map((id) => ['tg-question:' + id, 'typed ' + id]))
  values.set('tg-question-submitted:c', 'ok')
  const storage = { getItem: (k: string) => values.get(k) ?? null, removeItem: (k: string) => values.delete(k) }
  const entries: LogEntry[] = [
    { t: 'question_done', reqId: 'a', answers: null, ts: 1 },
    { t: 'question_done', reqId: 'b', answers: null, discarded: true, ts: 2 },
    { t: 'question_done', reqId: 'c', answers: { Q: 'ok' }, ts: 3 },
    { t: 'question_done', reqId: 'd', answers: null, ts: 4 },
  ]
  expect(takeQuestionDrafts(entries, storage)).toBe('typed a\n\ntyped d')
  expect(takeQuestionDrafts(entries, storage)).toBe('')
  expect([...values.values()]).toEqual(['typed e'])
})

test('a different answer from another device recovers local typing once without duplicating the accepted answer', () => {
  const values = new Map([['tg-question:a', 'unfinished draft'], ['tg-question:b', ' yes ']])
  const storage = { getItem: (k: string) => values.get(k) ?? null, removeItem: (k: string) => values.delete(k) }
  const entries: LogEntry[] = ['a', 'b'].map((reqId) => ({ t: 'question_done', reqId, answers: { Q: 'yes' }, ts: 1 }))
  expect(takeQuestionDrafts(entries, storage)).toBe('unfinished draft')
  expect(takeQuestionDrafts(entries, storage)).toBe('')
  expect(values.size).toBe(0)
})

test.each([true, false])('mobile=%s renders explicit options, restored typing and discard without auto-answering', (mobile) => {
  vi.stubGlobal('sessionStorage', { getItem: () => 'typed' })
  const send = vi.fn()
  try {
    const html = renderToStaticMarkup(<AsyncQuestion mobile={mobile} send={send} card={{
      t: 'question', reqId: 'a', ts: 1, questionItemId: 'native-id',
      questions: [{ question: 'Which?', header: 'Codex', options: [{ label: 'First', description: '' }], multiSelect: false }],
    }} />)
    expect(html).toContain('1. First')
    expect(html).toContain('value="typed"')
    expect(html).toContain('Discard')
    expect(html).not.toMatch(/native-id|aria-pressed="true"/)
    expect(send).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})

test('discard omits the optional argument across JSON and passes phone IPC validation', () => {
  const wire = (answers?: Record<string, string>) => JSON.parse(JSON.stringify(answerArgs('req', answers)))
  expect(wire()).toEqual(['req'])
  expect(badArgs(ARGS['chats:answer'], wire())).toBeNull()
  expect(wire({ Q: 'ok' })).toEqual(['req', { Q: 'ok' }])
  expect(badArgs(ARGS['chats:answer'], ['req', null])).not.toBeNull()
})

test('a mobile steer finishing after draft recovery removes only the submitted text and attachments', () => {
  expect(remainingText('send\n\nrecovered\n\nnext', 'send')).toBe('recovered\n\nnext')
  expect(remainingText('replaced', 'send')).toBe('replaced')
  expect(remainingText('send', 'send')).toBe('')
  expect(remainingText('recovered', '')).toBe('recovered')
  expect(remainingImages(['sent.png', 'new.png'], ['sent.png'])).toEqual(['new.png'])
})
