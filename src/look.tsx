import { create } from 'zustand'
import { memo } from 'react'
// VS Code's default file icons (Seti), used until you import an icon theme of your own.
import SETI from '@codingame/monaco-vscode-theme-seti-default-extension/resources/vs-seti-icon-theme.json'
import setiFont from '@codingame/monaco-vscode-theme-seti-default-extension/resources/seti.woff?url'
import type { Look } from '../shared/contracts'
export type { Detected, Look } from '../shared/contracts'

/* The imported VS Code look (see backend/look.ts): file icons, theme colors for terminals, fonts. */

interface IconMap {
  file?: string
  folder?: string
  folderExpanded?: string
  fileExtensions?: Record<string, string>
  fileNames?: Record<string, string>
  folderNames?: Record<string, string>
  folderNamesExpanded?: Record<string, string>
  languageIds?: Record<string, string>
}
interface IconTheme extends IconMap {
  iconDefinitions: Record<string, { iconPath?: string; fontCharacter?: string; fontColor?: string; fontId?: string; fontSize?: string }>
  fonts?: { id: string; src: { path: string; format: string }[]; weight?: string; style?: string; size?: string }[]
  light?: IconMap
}

interface LookState {
  look: Look | null
  icons: IconTheme | null
  themeColors: Record<string, string> // the imported color theme's `colors`, for terminals
  langs: { byExt: Record<string, string>; byName: Record<string, string> }
  rev: number
}
export const useLook = create<LookState>(() => ({ look: null, icons: null, themeColors: {}, langs: { byExt: {}, byName: {} }, rev: 0 }))

const ASSET = 'tg-asset://look/'

export async function loadLook() {
  const look: Look | null = await window.tg.call('look:get')
  let icons: IconTheme | null = null
  let themeColors: Record<string, string> = {}
  if (look?.iconTheme) {
    try {
      icons = await (await fetch(`${ASSET}icons/icons.json?${look.importedAt}`)).json()
      await addFonts(icons!, (path) => `${ASSET}icons/${path}`)
    } catch {
      icons = null
    }
  }
  if (!icons) {
    icons = SETI as IconTheme
    await addFonts(icons, () => setiFont)
  }
  if (look?.colorTheme) {
    try {
      themeColors = (await (await fetch(`${ASSET}theme.json?${look.importedAt}`)).json()).colors ?? {}
    } catch {}
  }
  useLook.setState((s) => ({ look, icons, themeColors, rev: s.rev + 1 }))
}

async function addFonts(t: IconTheme, url: (path: string) => string) {
  for (const f of t.fonts ?? []) {
    const src = f.src.map((s) => `url("${url(s.path)}") format("${s.format}")`).join(', ')
    const face = new FontFace(`tg-icons-${f.id}`, src, { weight: f.weight ?? 'normal', style: f.style ?? 'normal' })
    document.fonts.add(await face.load().catch(() => face))
  }
}

/** VS Code's language registry (from the Code tab's services) lets icon themes match by language id. */
export function setLanguages(langs: { id: string; extensions?: string[]; filenames?: string[] }[]) {
  const byExt: Record<string, string> = {}
  const byName: Record<string, string> = {}
  for (const l of langs) {
    for (const e of l.extensions ?? []) byExt[e.replace(/^\./, '').toLowerCase()] ??= l.id
    for (const n of l.filenames ?? []) byName[n.toLowerCase()] ??= l.id
  }
  useLook.setState((s) => ({ langs: { byExt, byName }, rev: s.rev + 1 }))
}

const isLightChrome = () => (document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'light' : !matchMedia('(prefers-color-scheme: dark)').matches)

/** VS Code's icon theme lookup order: exact file name, then longest extension, then language, then the default. */
function resolveIcon(t: IconTheme, name: string, dir: boolean, open: boolean, langs: LookState['langs']): string | undefined {
  const maps: IconMap[] = isLightChrome() && t.light ? [t.light, t] : [t]
  const lower = name.toLowerCase()
  for (const m of maps) {
    if (dir) {
      const hit = (open ? m.folderNamesExpanded?.[lower] : undefined) ?? m.folderNames?.[lower]
      if (hit) return hit
      continue
    }
    if (m.fileNames?.[lower] ?? m.fileNames?.[name]) return m.fileNames?.[lower] ?? m.fileNames?.[name]
    const parts = lower.split('.')
    for (let i = 1; i < parts.length; i++) {
      const ext = parts.slice(i).join('.')
      if (m.fileExtensions?.[ext]) return m.fileExtensions[ext]
    }
    const lang = langs.byName[lower] ?? langs.byExt[parts.slice(1).join('.')] ?? langs.byExt[parts.at(-1) ?? '']
    if (lang && m.languageIds?.[lang]) return m.languageIds[lang]
  }
  for (const m of maps) {
    const d = dir ? (open ? m.folderExpanded ?? m.folder : m.folder) : m.file
    if (d) return d
  }
}

/** Seti (VS Code's default) has no folder icons: a plain folder, filled like the ones most icon themes draw. */
const FolderIcon = ({ open }: { open: boolean }) => (
  <svg className="ficon folder" viewBox="0 0 16 16" aria-hidden>
    {open
      ? <path d="M1.5 4A1.5 1.5 0 0 1 3 2.5h3l1.5 1.5H12A1.5 1.5 0 0 1 13.5 5.5V6H4.6a1.5 1.5 0 0 0-1.4 1L1.5 11.6zM4.6 7h10.2a.7.7 0 0 1 .66.93l-1.7 4.6a1.5 1.5 0 0 1-1.4.97H2.3a.7.7 0 0 1-.66-.93l1.6-4.6A1.5 1.5 0 0 1 4.6 7z" />
      : <path d="M1.5 4A1.5 1.5 0 0 1 3 2.5h3l1.5 1.5H13A1.5 1.5 0 0 1 14.5 5.5V12A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12z" />}
  </svg>
)

/** A file or folder icon from the imported icon theme, or VS Code's Seti icons by default. */
export const FileIcon = memo(function FileIcon({ name, dir = false, open = false }: { name: string; dir?: boolean; open?: boolean }) {
  const t = useLook((s) => s.icons)
  const langs = useLook((s) => s.langs)
  useLook((s) => s.rev)
  if (!t) return null
  const id = resolveIcon(t, name, dir, open, langs)
  const def = id ? t.iconDefinitions[id] : undefined
  if (!def) return dir ? <FolderIcon open={open} /> : <span className="ficon" />
  if (def.iconPath) return <img className="ficon" src={`${ASSET}icons/${def.iconPath}`} alt="" draggable={false} />
  if (def.fontCharacter) {
    const fontId = def.fontId ?? t.fonts?.[0]?.id
    const ch = def.fontCharacter.replace(/\\([0-9a-f]{3,6})/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    return <span className="ficon glyph" style={{ fontFamily: `tg-icons-${fontId}`, color: def.fontColor, fontSize: def.fontSize ?? t.fonts?.find((f) => f.id === fontId)?.size }}>{ch}</span>
  }
  return <span className="ficon" />
})
