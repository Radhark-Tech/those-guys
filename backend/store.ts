import { app } from '../sidecar/host'
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'

const appendQueues = new Map<string, Promise<void>>()

export const dataDir = () => app.path('userData')

export function load<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(join(dataDir(), name), 'utf8')) as T
  } catch {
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
