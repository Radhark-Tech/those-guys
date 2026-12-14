import { binding, chord, ids, platformKey, shortcuts, type Bindings, type Key, type Shortcut } from '../shared/shortcuts'
import { keysFor } from '../shared/os'

const win = typeof window !== 'undefined' && window.tg?.platform === 'win32'
let prefs: Bindings = {}
export const setBindings = (bindings?: Bindings) => { prefs = bindings ?? {} }
export const bound = (id: Shortcut) => binding(prefs, id)
export const hint = (id: Shortcut) => keysFor(bound(id), win)
export const hot = (e: Key & { target?: EventTarget | null }, id: Shortcut) => {
  const key = bound(id)
  if (!key || (win && e.ctrlKey && /^[a-z]$/i.test(e.key) && (e.target as Element | null)?.closest?.('.xterm'))) return false
  return chord(e, win) === platformKey(key, win)
}

// Existing translated tooltips include their default shortcut. Match a complete chord, never a click gesture.
const defaults = new Map<string, Shortcut>()
for (const id of ids) if (!defaults.has(shortcuts[id][2])) defaults.set(shortcuts[id][2], id)
defaults.set('⇧⌘↩', 'zoom')
export function shortcutText(text: string, action?: Shortcut) {
  return keysFor(text.replace(/([⌃⌥⇧⌘]+)(Enter|Space|Tab|[A-Z0-9↩↵←↑→↓⌫,\[\]\\/])/g, (token, mods: string, key: string) => {
    const canonical = [...'⌃⌥⇧⌘'].filter(m => mods.includes(m)).join('') + (key === 'Enter' || key === '↵' ? '↩' : key)
    const id = action ?? defaults.get(canonical)
    return id && prefs[id] !== undefined ? prefs[id] || '—' : token
  }), win)
}

// Registered before the window's other capture listeners, including the editor and project cycler.
let recording: ((e: KeyboardEvent) => void) | undefined
export function captureKeys(handle: (e: KeyboardEvent) => void) {
  recording = handle
  return () => { if (recording === handle) recording = undefined }
}
if (typeof window !== 'undefined') window.addEventListener?.('keydown', e => {
  if (!recording) return
  e.preventDefault()
  e.stopImmediatePropagation()
  if (!e.repeat) recording(e)
}, true)
