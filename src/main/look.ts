import type { DarkTheme, LightTheme, Sound } from '../shared/types'
import { t, type Lang, type LangPref } from '../shared/i18n'
import { readFile, readdir, mkdir, copyFile, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname, resolve, relative, isAbsolute, basename } from 'node:path'
import { homedir } from 'node:os'
import { parse as parseJsonc } from 'jsonc-parser'
import { dataDir, load, save } from './store'

/**
 * "Your VS Code look": fonts, color theme and file icons, read from a local VS Code-family install
 * (no login, no Settings Sync) and copied into the app so it keeps working if that editor goes away.
 */

interface Product {
  id: string
  name: string
  userDir: string // …/User with settings.json
  extDirs: string[] // user extensions + the app's built-in ones
}

const H = homedir()
const AS = join(H, 'Library/Application Support')
const PRODUCTS: Product[] = [
  { id: 'vscode', name: 'VS Code', userDir: join(AS, 'Code/User'), extDirs: [join(H, '.vscode/extensions'), '/Applications/Visual Studio Code.app/Contents/Resources/app/extensions'] },
  { id: 'insiders', name: 'VS Code Insiders', userDir: join(AS, 'Code - Insiders/User'), extDirs: [join(H, '.vscode-insiders/extensions'), '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/extensions'] },
  { id: 'cursor', name: 'Cursor', userDir: join(AS, 'Cursor/User'), extDirs: [join(H, '.cursor/extensions'), '/Applications/Cursor.app/Contents/Resources/app/extensions'] },
  { id: 'vscodium', name: 'VSCodium', userDir: join(AS, 'VSCodium/User'), extDirs: [join(H, '.vscode-oss/extensions'), '/Applications/VSCodium.app/Contents/Resources/app/extensions'] },
  { id: 'windsurf', name: 'Windsurf', userDir: join(AS, 'Windsurf/User'), extDirs: [join(H, '.windsurf/extensions'), '/Applications/Windsurf.app/Contents/Resources/app/extensions'] },
]

// Settings that make an editor feel like yours. Everything else stays ours.
const KEEP = [
  'editor.fontFamily', 'editor.fontSize', 'editor.fontWeight', 'editor.fontLigatures', 'editor.lineHeight', 'editor.letterSpacing',
  'editor.cursorStyle', 'editor.cursorBlinking', 'editor.cursorSmoothCaretAnimation', 'editor.tabSize', 'editor.insertSpaces',
  'editor.wordWrap', 'editor.rulers', 'editor.renderWhitespace', 'editor.minimap.enabled', 'editor.lineNumbers',
  'editor.bracketPairColorization.enabled', 'editor.guides.bracketPairs', 'editor.stickyScroll.enabled', 'editor.smoothScrolling',
  'editor.tokenColorCustomizations', 'workbench.colorCustomizations',
  'terminal.integrated.fontFamily', 'terminal.integrated.fontSize', 'terminal.integrated.lineHeight', 'terminal.integrated.fontWeight',
  'terminal.integrated.cursorStyle', 'terminal.integrated.cursorBlinking',
]

// VS Code's own default themes are bundled with the editor library we use, so they need no files.
const BUILTIN_THEMES: Record<string, string> = {
  'Default Dark Modern': 'vs-dark', 'Default Light Modern': 'vs', 'Default Dark+': 'vs-dark', 'Default Light+': 'vs',
  'Visual Studio Dark': 'vs-dark', 'Visual Studio Light': 'vs', 'Default High Contrast': 'hc-black', 'Default High Contrast Light': 'hc-light',
}

const readJsonc = async (p: string) => parseJsonc(await readFile(p, 'utf8'), [], { allowTrailingComma: true })

interface Found {
  label: string
  extDir: string
  file: string // absolute path to the theme / icon theme json
  uiTheme?: string
}

/** Scan extensions (newest folder per extension id wins) for a theme or icon theme by id or label. */
async function findContribution(extDirs: string[], kind: 'themes' | 'iconThemes', want: string): Promise<Found | null> {
  for (const root of extDirs) {
    if (!existsSync(root)) continue
    const dirs = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse()
    for (const d of dirs) {
      const extDir = join(root, d)
      let pkg: any
      try {
        pkg = JSON.parse(await readFile(join(extDir, 'package.json'), 'utf8'))
      } catch {
        continue
      }
      const items: any[] = pkg.contributes?.[kind] ?? []
      if (!items.length) continue
      let nls: Record<string, string> = {}
      try {
        nls = JSON.parse(await readFile(join(extDir, 'package.nls.json'), 'utf8'))
      } catch {}
      const label = (s: string) => (typeof s === 'string' && s.startsWith('%') ? nls[s.slice(1, -1)] ?? s : s)
      const hit = items.find((t) => t.id === want || label(t.label) === want)
      if (hit) return { label: label(hit.label) ?? want, extDir, file: join(extDir, hit.path), uiTheme: hit.uiTheme }
    }
  }
  return null
}

export interface Detected {
  product: string
  name: string
  colorTheme: string
  iconTheme: string | null
  editorFont: string | null
  editorFontSize: number | null
  terminalFont: string | null
  found: { color: boolean; icons: boolean }
}

async function readProduct(p: Product) {
  const settingsFile = join(p.userDir, 'settings.json')
  if (!existsSync(settingsFile)) return null
  let settings: Record<string, any> = {}
  try {
    settings = (await readJsonc(settingsFile)) ?? {}
  } catch {}
  // VS Code's own defaults when the user never picked one
  const colorTheme = settings['workbench.colorTheme'] ?? 'Default Dark Modern'
  const iconTheme = settings['workbench.iconTheme'] === null ? null : settings['workbench.iconTheme'] ?? 'vs-seti'
  const [color, icons] = await Promise.all([findContribution(p.extDirs, 'themes', colorTheme), iconTheme ? findContribution(p.extDirs, 'iconThemes', iconTheme) : null])
  return { settings, colorTheme, iconTheme, color, icons }
}

/** Settings outlive an uninstall, so only offer editors whose app is still in /Applications or ~/Applications. */
const installed = (p: Product) => {
  const app = basename(p.extDirs[1].split('/Contents/')[0])
  return existsSync(join('/Applications', app)) || existsSync(join(H, 'Applications', app))
}

export async function detect(): Promise<Detected[]> {
  const out: Detected[] = []
  for (const p of PRODUCTS.filter(installed)) {
    const r = await readProduct(p)
    if (!r) continue
    out.push({
      product: p.id,
      name: p.name,
      colorTheme: r.color?.label ?? r.colorTheme,
      iconTheme: r.icons?.label ?? r.iconTheme,
      editorFont: r.settings['editor.fontFamily'] ?? null,
      editorFontSize: r.settings['editor.fontSize'] ?? null,
      terminalFont: r.settings['terminal.integrated.fontFamily'] ?? null,
      found: { color: !!r.color || r.colorTheme in BUILTIN_THEMES, icons: !!r.icons },
    })
  }
  return out
}

/* ---------- import ---------- */

const LOOK_DIR = () => join(dataDir(), 'vscode-look')

/** Theme files can `include` a parent theme and point tokenColors at another file; flatten into one. */
async function flattenTheme(file: string, depth = 0): Promise<any> {
  const t = (await readJsonc(file)) ?? {}
  let base: any = {}
  if (t.include && depth < 5) base = await flattenTheme(resolve(dirname(file), t.include), depth + 1)
  let tokenColors = t.tokenColors
  if (typeof tokenColors === 'string') {
    try {
      const inc = await readJsonc(resolve(dirname(file), tokenColors))
      tokenColors = inc?.tokenColors ?? inc ?? []
    } catch {
      tokenColors = [] // .tmTheme plist files aren't supported; colors still apply
    }
  }
  return {
    ...base,
    ...t,
    include: undefined,
    colors: { ...(base.colors ?? {}), ...(t.colors ?? {}) },
    tokenColors: [...(base.tokenColors ?? []), ...(tokenColors ?? [])],
    semanticTokenColors: { ...(base.semanticTokenColors ?? {}), ...(t.semanticTokenColors ?? {}) },
  }
}

/** Copy an icon theme's json plus only the icon and font files it references. Paths become relative to icons/. */
async function copyIconTheme(file: string, destDir: string) {
  const theme = (await readJsonc(file)) ?? {}
  const base = dirname(file)
  let n = 0
  const copy = async (rel: string) => {
    const src = resolve(base, rel)
    const safe = relative(dirname(base), src) // keep the tree, but never escape the extension
    if (safe.startsWith('..') || isAbsolute(safe)) return rel
    const dest = join(destDir, safe)
    await mkdir(dirname(dest), { recursive: true })
    await copyFile(src, dest).catch(() => {})
    n++
    return safe
  }
  for (const def of Object.values<any>(theme.iconDefinitions ?? {})) if (def.iconPath) def.iconPath = await copy(def.iconPath)
  for (const f of theme.fonts ?? []) for (const s of f.src ?? []) s.path = await copy(s.path)
  await writeFile(join(destDir, 'icons.json'), JSON.stringify(theme))
  return n
}

export interface Look {
  product: string
  name: string
  importedAt: number
  settings: Record<string, unknown>
  colorTheme: { label: string; uiTheme: string; builtin?: boolean } | null
  iconTheme: { label: string } | null
}

export async function importLook(productId: string): Promise<Look> {
  const p = PRODUCTS.find((x) => x.id === productId)
  if (!p) throw new Error('Unknown editor')
  const r = await readProduct(p)
  if (!r) throw new Error(t('{editor} settings not found', { editor: p.name }))
  const dir = LOOK_DIR()
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })

  let colorTheme: Look['colorTheme'] = null
  if (r.color) {
    const flat = await flattenTheme(r.color.file)
    await writeFile(join(dir, 'theme.json'), JSON.stringify({ ...flat, name: r.color.label }))
    colorTheme = { label: r.color.label, uiTheme: r.color.uiTheme ?? (flat.type === 'light' ? 'vs' : 'vs-dark') }
  } else if (r.colorTheme in BUILTIN_THEMES) {
    colorTheme = { label: r.colorTheme, uiTheme: BUILTIN_THEMES[r.colorTheme], builtin: true }
  }
  let iconTheme: Look['iconTheme'] = null
  if (r.icons) {
    await copyIconTheme(r.icons.file, join(dir, 'icons'))
    iconTheme = { label: r.icons.label }
  }
  if (!r.color) await writeFile(join(dir, 'theme.json'), '{}') // built-in theme: nothing to copy
  const settings = Object.fromEntries(KEEP.filter((k) => r.settings[k] !== undefined).map((k) => [k, r.settings[k]]))
  const look: Look = { product: p.id, name: p.name, importedAt: Date.now(), settings, colorTheme, iconTheme }
  await writeFile(join(dir, 'look.json'), JSON.stringify(look, null, 2))
  return look
}

export async function getLook(): Promise<Look | null> {
  try {
    return JSON.parse(await readFile(join(LOOK_DIR(), 'look.json'), 'utf8'))
  } catch {
    return null
  }
}

export async function removeLook() {
  await rm(LOOK_DIR(), { recursive: true, force: true })
}

/** Where tg-asset://look/<path> reads from; the protocol handler refuses anything outside it. */
export const lookAssetPath = (rel: string): string | null => {
  const full = resolve(LOOK_DIR(), rel)
  const r = relative(LOOK_DIR(), full)
  return r.startsWith('..') || isAbsolute(r) ? null : full
}

/* ---------- small prefs (first-run prompt) ---------- */
export interface Prefs {
  mcp?: boolean
  awake?: boolean // keep the Mac awake while open; unset = off
  name?: string
  onboard?: 'name' | 'notify' | 'look' | 'sync' | 'import' | 'done'
  theme?: 'system' | 'light' | 'dark'
  darkTheme?: DarkTheme // which palette dark uses; unset = indigo
  lightTheme?: LightTheme // which palette light uses; unset = porcelain
  notify?: boolean // unset = on
  soundDecision?: boolean
  sound?: Sound // unset = Ping
  railIcons?: 'pixel' | 'alive' | 'solid' // unset = pixel
  lang?: LangPref // unset = system
  sync?: { backend: 'git'; url: string } // unset = off; set through sync:set, not prefs:set
  wsl?: { distro: string; home: string } // open folders from this WSL distro, and import its history (main/wsl.ts)
  wslAsked?: boolean // the WSL offer was answered
  installAsked?: ('claude' | 'codex')[] // agents whose install offer (another computer has them) was answered
  updateAsked?: { claude?: string; codex?: string } // per agent, the version whose update offer was answered
  seenVersion?: string // the version whose release notes were shown; set by main/update.ts, not prefs:set
  reviewCheckout?: 'worktree' | 'branch' // how Review checks a PR out; unset = a worktree in ~/those-guys/reviews
  reviewLang?: Lang | 'app' // what Review's guide and test chat are written in; unset = the app's language
  calNudge?: boolean // 5 minutes before a calendar meeting with a call link, the quick bar offers to record it; unset = on
  calRail?: boolean // the next calendar meeting at the rail's bottom; unset = on
  console?: boolean // the Console in the rail (terminals without a project); unset = off
  snapshots?: boolean // while recording, a picture of each new screen someone shares in the call; unset = on
  portSuggest?: boolean // a shell pane's "port in use" offers to rerun on a free port; unset = on
}
export const getPrefs = () => load<Prefs>('prefs.json', {})
export const setPrefs = (patch: Record<string, unknown>) => save('prefs.json', { ...getPrefs(), ...patch })
