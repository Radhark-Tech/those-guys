import { app } from '../sidecar/host'
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'

const appendQueues = new Map<string, Promise<void>>()

export const dataDir = () => app.path('userData')

/** Cross-process lock for files the Rust shell and Bun backend both mutate. */
export function withLock<T>(name: string, f: () => T): T {
  const lock = join(dataDir(), `${name}.lock`)
  mkdirSync(dirname(lock), { recursive: true })
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e
      let old = false
      try {
        old = Date.now() - statSync(lock).mtimeMs > 30_000
      } catch (statError: any) {
        if (statError?.code === 'ENOENT') continue
        throw statError
      }
      if (old) {
        rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() >= deadline) throw new Error(`${name} is busy`)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  try {
    return f()
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

/** A missing file is the fallback; an unreadable one throws, so a save never writes over data it couldn't read. */
export function load<T>(name: string, fallback: T): T {
  const file = join(dataDir(), name)
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch (e: any) {
    if (e?.code === 'ENOENT') return fallback
    if (!(e instanceof SyntaxError)) throw e
    renameSync(file, `${file}.corrupt-${Date.now()}`) // set aside for a hand fix; the next save starts over
    return fallback
  }
}

/** Write through a temp file so a crash mid-write never leaves half a JSON file. */
export function save(name: string, data: unknown): void {
  const file = join(dataDir(), name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file + '.tmp', JSON.stringify(data, null, 2))
  replaceFile(file + '.tmp', file)
}

/** rename(), retried briefly on Windows, where antivirus or the indexer can hold the target open for a moment. */
export function replaceFile(from: string, to: string): void {
  for (let i = 0; ; i++)
    try {
      return renameSync(from, to)
    } catch (e: any) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e?.code) || i >= 5) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
}

export function appendLine(name: string, obj: unknown): void {
  const file = join(dataDir(), name)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify(obj) + '\n')
}

/** Queue hot-path log writes so a streamed agent event does not block the Bun event loop on every entry. */
export function appendLineAsync(name: string, obj: unknown): Promise<void> {
  const file = join(dataDir(), name)
  const previous = appendQueues.get(file) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(async () => {
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, JSON.stringify(obj) + '\n')
  })
  appendQueues.set(file, next)
  void next.finally(() => appendQueues.get(file) === next && appendQueues.delete(file)).catch(() => {})
  return next
}

/** Writes still queued for this file: what's on disk is behind. */
export const appending = (name: string) => appendQueues.has(join(dataDir(), name))
export const flushAppends = () => Promise.all([...appendQueues.values()]).then(() => undefined)

export function readLines<T>(name: string): T[] {
  const file = join(dataDir(), name)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as T]
      } catch {
        return [] // a torn last line after a crash; skip it
      }
    })
}
