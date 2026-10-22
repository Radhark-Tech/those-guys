import type { Prefs } from '../shared/contracts'
export type { Prefs } from '../shared/contracts'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { dataDir, load, save, withLock } from './store'

const LOOK_DIR = () => join(dataDir(), 'vscode-look')

/** Where tg-asset://look/<path> reads from; the protocol handler refuses anything outside it. */
export const lookAssetPath = (rel: string): string | null => {
  const full = resolve(LOOK_DIR(), rel)
  const r = relative(LOOK_DIR(), full)
  return r.startsWith('..') || isAbsolute(r) ? null : full
}

/* ---------- small prefs (first-run prompt) ---------- */
export const getPrefs = () => load<Prefs>('prefs.json', {})
// the Rust shell changes this file too (core.rs set_prefs): one at a time
export const setPrefs = (patch: Record<string, unknown>) => withLock('prefs.json', () => save('prefs.json', { ...getPrefs(), ...patch }))
