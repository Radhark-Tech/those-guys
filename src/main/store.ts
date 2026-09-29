import { app } from 'electron'
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'

export const dataDir = () => app.getPath('userData')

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
  renameSync(file + '.tmp', file)
}

export function appendLine(name: string, obj: unknown): void {
  const file = join(dataDir(), name)
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify(obj) + '\n')
}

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
