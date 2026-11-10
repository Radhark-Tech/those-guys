import { useEffect, useRef, useState } from 'react'

// Unsaved edits outlive the editor, so hopping to another tab or view and back keeps them, like a chat's draft.
const kept = new Map<string, unknown>()

/** `useState` kept under `key` when the component goes away while `keep(value)` holds; `forget()` drops it for good (saved, deleted). */
export function useKept<T>(key: string, initial: T, keep: (v: T) => boolean) {
  const [v, setV] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : initial))
  const cur = useRef({ v, keep, gone: false })
  cur.current.v = v
  cur.current.keep = keep
  useEffect(() => () => {
    const c = cur.current
    if (!c.gone && c.keep(c.v)) kept.set(key, c.v)
    else kept.delete(key)
  }, [key])
  return [v, setV, () => { cur.current.gone = true }] as const
}

/** Start `key` off at `v` the next time it's shown (a suggestion that opens the editor already filled in). */
export const keepFor = <T,>(key: string, v: T) => void kept.set(key, v)
/** What's kept under `key`, taken out (a template handed to the next editor, an unsaved draft dropped). */
export function take<T>(key: string): T | undefined {
  const v = kept.get(key) as T | undefined
  kept.delete(key)
  return v
}
/** What's kept under `key`, left there. */
export const peek = <T,>(key: string) => kept.get(key) as T | undefined
