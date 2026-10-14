// The line between the sidecar (this process, the app's old main process on bun) and the Rust shell.
// JSON lines on stdin/stdout, both ways: a request has an `id` and gets a response with the same `id`; a message with no
// `id` is a notification. stdout belongs to this channel, so console.log goes to stderr (see main.ts).
import { createInterface } from 'node:readline'

type Params = any
type Handler = (params: Params) => unknown | Promise<unknown>
type Pending = { ok: (value: any) => void; fail: (error: Error) => void }

const handlers = new Map<string, Handler>()
const listeners = new Map<string, Set<(params: Params) => void>>()
const pending = new Map<number, Pending>()
let nextId = 1
let started = false

const write = (message: object) => void process.stdout.write(`${JSON.stringify(message)}\n`)

/** A call to the shell; resolves with its answer. Calls are applied in the order they are made. */
export const host = <T = any>(method: string, params: Params = {}): Promise<T> =>
  new Promise<T>((ok, fail) => {
    const id = nextId++
    pending.set(id, { ok, fail: fail as (error: Error) => void })
    write({ id, method, params })
  })

/** Tells the shell something and does not wait. */
export const tell = (method: string, params: Params = {}) => write({ method, params })

/** What the shell may ask of us (with an answer). */
export const serve = (method: string, handler: Handler) => void handlers.set(method, handler)

/** What the shell may tell us (no answer). */
export const onNotice = (method: string, fn: (params: Params) => void) => {
  const set = listeners.get(method) ?? new Set()
  set.add(fn)
  listeners.set(method, set)
  return () => set.delete(fn)
}

async function receive(line: string) {
  let message: { id?: number; method?: string; params?: Params; result?: unknown; error?: string }
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.method === undefined) {
    // an answer to one of our calls
    const wait = message.id === undefined ? undefined : pending.get(message.id)
    if (!wait || message.id === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) wait.fail(new Error(message.error))
    else wait.ok(message.result)
    return
  }
  if (message.id === undefined) {
    listeners.get(message.method)?.forEach((fn) => {
      try {
        fn(message.params)
      } catch (err) {
        console.error(`notice ${message.method}:`, err)
      }
    })
    return
  }
  const handler = handlers.get(message.method)
  try {
    if (!handler) throw new Error(`no handler for ${message.method}`)
    write({ id: message.id, result: (await handler(message.params)) ?? null })
  } catch (err) {
    write({ id: message.id, error: err instanceof Error ? err.message : String(err) })
  }
}

const gone = new Set<() => void>()
/** Runs when the shell's end of stdin closes: it quit, crashed or was killed, and nothing started here may outlive it. */
export const onShellGone = (fn: () => void) => void gone.add(fn)

/** Starts reading the shell's lines. Nothing is served before this. */
export function listen() {
  if (started) return
  started = true
  createInterface({ input: process.stdin })
    .on('line', (line) => void receive(line))
    .on('close', () => {
      for (const fn of gone) {
        try {
          fn()
        } catch (err) {
          console.error('shell gone:', err)
        }
      }
    })
}
