import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = vi.hoisted(() => ({ path: '' }))
vi.mock('../sidecar/host', () => ({ app: { path: () => home.path } }))
import { load, withLock } from './store'

describe('store locks', () => {
  it('releases the cross-process lock after success and failure', () => {
    home.path = mkdtempSync(join(tmpdir(), 'tg-store-'))
    const lock = join(home.path, 'projects.json.lock')
    expect(withLock('projects.json', () => 42)).toBe(42)
    expect(existsSync(lock)).toBe(false)
    expect(() => withLock('projects.json', () => { throw new Error('boom') })).toThrow('boom')
    expect(existsSync(lock)).toBe(false)
  })
})

describe('store load', () => {
  it('sets a corrupt file aside instead of letting the next save overwrite it', () => {
    home.path = mkdtempSync(join(tmpdir(), 'tg-store-'))
    expect(load('chats.json', {})).toEqual({})
    writeFileSync(join(home.path, 'chats.json'), '{"a":')
    expect(load('chats.json', {})).toEqual({})
    expect(readdirSync(home.path).some((f) => f.startsWith('chats.json.corrupt-'))).toBe(true)
  })
})
