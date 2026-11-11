import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { DeskVersion } from '../shared/types'
import { dataDir, load, save } from './store'

/**
 * Versions of the files a Desk chat saved: recorded around each turn (and before a restore), content-addressed so an
 * unchanged file costs nothing. `desk-versions/<chat id>.json` lists them per relative name; blobs/<sha256> holds them.
 * ponytail: kept forever, no pruning; files over MAX aren't versioned. Add pruning when the folder gets big.
 */
const MAX = 25 * 1024 * 1024
const MAX_FILES = 200
type Index = Record<string, DeskVersion[]>
const indexName = (chatId: string) => join('desk-versions', `${chatId.replace(/[^\w-]/g, '')}.json`)
const blob = (hash: string) => join(dataDir(), 'desk-versions', 'blobs', hash)
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

/** `name` inside `dir`: no hidden or `..` parts, and no symlink leading out of it; null otherwise. */
export function inside(dir: string, name: string): string | null {
  if (!name || name.includes('\\') || name.split('/').some((s) => !s || s.startsWith('.'))) return null
  const path = join(dir, name)
  try {
    const real = realpathSync(path)
    return real.startsWith(realpathSync(dir) + sep) ? path : null
  } catch {
    return existsSync(path) ? null : path // not there yet: nothing to follow
  }
}

function files(dir: string): string[] {
  let names: string[] = []
  try {
    names = readdirSync(dir, { recursive: true }) as string[]
  } catch {}
  return names.map((n) => n.split(sep).join('/')).filter((n) => !n.split('/').some((s) => s.startsWith('.') || s === 'node_modules')).slice(0, MAX_FILES * 4)
}

function record(index: Index, dir: string, name: string): boolean {
  const path = inside(dir, name)
  if (!path) return false
  let st
  try {
    st = statSync(path)
  } catch {
    return false
  }
  if (!st.isFile() || st.size > MAX) return false
  const bytes = readFileSync(path)
  const hash = sha(bytes)
  const list = (index[name] ??= [])
  if (list.at(-1)?.hash === hash) return false
  if (!existsSync(blob(hash))) {
    mkdirSync(join(dataDir(), 'desk-versions', 'blobs'), { recursive: true })
    writeFileSync(blob(hash) + '.tmp', bytes)
    renameSync(blob(hash) + '.tmp', blob(hash))
  }
  list.push({ hash, ts: st.mtimeMs, size: st.size })
  return true
}

/** Records every file in the chat's folder that changed since its last version. */
export function snapshot(chatId: string, dir: string) {
  const index = load<Index>(indexName(chatId), {})
  let changed = false
  for (const name of files(dir).slice(0, MAX_FILES)) changed = record(index, dir, name) || changed
  if (changed) save(indexName(chatId), index)
}

export function versions(chatId: string, dir: string, name: string): DeskVersion[] {
  if (!inside(dir, name)) throw new Error('Not one of this chat’s files')
  snapshot(chatId, dir) // an edit made outside a turn counts too
  return load<Index>(indexName(chatId), {})[name] ?? []
}

export function versionBytes(chatId: string, name: string, hash: string): Uint8Array {
  if (!(load<Index>(indexName(chatId), {})[name] ?? []).some((v) => v.hash === hash)) throw new Error('No such version')
  return readFileSync(blob(hash))
}

/** Puts version `hash` back as the newest; `current` must still be the file's content, so nothing unseen is overwritten. */
export function restore(chatId: string, dir: string, name: string, hash: string, current: string) {
  const path = inside(dir, name)
  if (!path) throw new Error('Not one of this chat’s files')
  const now = existsSync(path) ? sha(readFileSync(path)) : ''
  if (now !== current) throw new Error('The file changed since you looked at it. Look at it again, then restore.')
  const bytes = versionBytes(chatId, name, hash)
  const index = load<Index>(indexName(chatId), {})
  if (record(index, dir, name)) save(indexName(chatId), index) // the version being replaced stays in history
  writeFileSync(path + '.restore-tmp', bytes)
  renameSync(path + '.restore-tmp', path)
  if (record(index, dir, name)) save(indexName(chatId), index)
}
