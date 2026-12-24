import { useEffect, useRef, useState } from 'react'
import type { LogEntry } from '../shared/types'
import { t } from '../shared/i18n'

type Card = Extract<LogEntry, { t: 'question' }>
// JSON turns an undefined array slot into null, which is not an optional IPC object.
export function answerArgs(id: string, answers?: Record<string, string>): [string, Record<string, string>?] {
  return answers === undefined ? [id] : [id, answers]
}

const key = (id: string) => 'tg-question:' + id

const submittedKey = (id: string) => 'tg-question-submitted:' + id

export function clearQuestionDrafts(entries: LogEntry[]) {
  for (const e of entries) {
    if (e.t !== 'question' && e.t !== 'question_done') continue
    sessionStorage.removeItem(key(e.reqId))
    sessionStorage.removeItem(submittedKey(e.reqId))
  }
}

// Another device can answer while this one still has an unsent draft.
export function takeQuestionDrafts(entries: LogEntry[], storage: Pick<Storage, 'getItem' | 'removeItem'>) {
  const recovered: string[] = []
  for (const e of entries) {
    if (e.t !== 'question_done') continue
    const text = storage.getItem(key(e.reqId))
    if (text === null) continue
    const submitted = storage.getItem(submittedKey(e.reqId))
    storage.removeItem(key(e.reqId))
    storage.removeItem(submittedKey(e.reqId))
    if (!text || e.discarded) continue
    const answer = e.answers && Object.values(e.answers)[0]
    if (!answer || (answer !== submitted && answer !== text.trim())) recovered.push(text)
  }
  return recovered.join('\n\n')
}

export function useQuestionDrafts(entries: LogEntry[] | undefined, setText: React.Dispatch<React.SetStateAction<string>>) {
  const scanned = useRef<{ length: number; last: LogEntry } | null>(null)
  useEffect(() => {
    if (!entries?.length) return
    const prev = scanned.current
    const start = prev && entries[prev.length - 1] === prev.last ? prev.length : 0
    scanned.current = { length: entries.length, last: entries[entries.length - 1] }
    const recovered = takeQuestionDrafts(entries.slice(start), sessionStorage)
    if (recovered) setText((text) => [text, recovered].filter(Boolean).join('\n\n'))
  }, [entries, setText])
}

export function AsyncQuestion({ card, send, mobile }: {
  card: Card
  send: (answers?: Record<string, string>) => Promise<boolean>
  mobile?: boolean
}) {
  const q = card.questions[0]
  const draft = key(card.reqId)
  const [text, setText] = useState(() => sessionStorage.getItem(draft) ?? '')
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<{ answer?: string }>()
  const submit = async (answer?: string) => {
    if (sending || (answer !== undefined && !answer.trim())) return
    setSending(true)
    // The completion event can arrive before send resolves, even for an option click.
    if (text && answer !== undefined && answer !== text.trim()) sessionStorage.setItem(submittedKey(card.reqId), answer)
    try {
      if (await send(answer === undefined ? undefined : { [q.question]: answer })) return
    } catch { /* The connection may have dropped before the acknowledgement. */ }
    sessionStorage.removeItem(submittedKey(card.reqId))
    setFailed({ answer })
    setSending(false)
  }
  return (
    <div className={mobile ? 'ask' : 'box ask'} aria-busy={sending} onKeyDown={(e) => {
      if (e.nativeEvent.isComposing || sending) return
      if (e.key === 'Escape') {
        e.stopPropagation()
        e.preventDefault()
        void submit()
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault()
        const opts = [...e.currentTarget.querySelectorAll<HTMLElement>('button:enabled,input:enabled')]
        const i = opts.indexOf(e.target as HTMLElement)
        opts[(i + (e.key === 'ArrowDown' ? 1 : opts.length - 1)) % opts.length]?.focus()
      } else if (e.target instanceof HTMLButtonElement && /^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const option = q.options[Number(e.key) - 1]
        if (option) void submit(option.label)
      }
    }}>
      <div className="q">{q.question}</div>
      {q.options.map((o, i) => <button className="opt" key={i} disabled={sending} onClick={() => submit(o.label)}>{i + 1}. {o.label}</button>)}
      <label className="orow">
        <input className="opt other" disabled={sending} value={text} placeholder={t('Your own answer')} aria-label={t('Your own answer')}
          onChange={(e) => {
            setText(e.target.value)
            sessionStorage.removeItem(submittedKey(card.reqId))
            sessionStorage.setItem(draft, e.target.value)
            setFailed(undefined)
          }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit(text.trim()) }} />
      </label>
      <div className={mobile ? 'btns' : 'row'}>
        <button className={mobile ? 'btn pri' : 'chip'} disabled={sending || !text.trim()} onClick={() => submit(text.trim())}>{sending ? '…' : t('Answer')}</button>
        <button className={mobile ? 'btn' : 'chip'} disabled={sending} onClick={() => submit()}>{t('Discard')}</button>
      </div>
      {failed && <div role="alert" className="er">{t('Answer not sent.')} <button className={mobile ? 'btn dng' : 'chip'} disabled={sending} onClick={() => submit(failed.answer)}>{t('Try again')}</button></div>}
    </div>
  )
}
