// VS Code's editor services (TextMate grammars, themes, model references, go-to-definition across files)
// on top of Monaco, via @codingame/monaco-vscode-api. Initialized once, lazily, the first time Code opens.

import * as monaco from 'monaco-editor'
import { MonacoVscodeApiWrapper } from 'monaco-languageclient/vscodeApiWrapper'
import { useWorkerFactory, Worker } from 'monaco-languageclient/workerFactory'
import { createModelReference } from '@codingame/monaco-vscode-api/monaco'
import { getService, ILanguageService, IKeybindingService, IThemeService } from '@codingame/monaco-vscode-api/services'
import { editorPrefs, onEditorPrefs, setEditorPref } from './editorPrefs'
import { updateUserConfiguration } from '@codingame/monaco-vscode-configuration-service-override'
import getKeybindingsServiceOverride, { updateUserKeybindings } from '@codingame/monaco-vscode-keybindings-service-override'
import {
  registerFileSystemOverlay,
  FileSystemProviderCapabilities,
  FileSystemProviderError,
  FileSystemProviderErrorCode,
  FileChangeType,
  type IFileSystemProviderWithFileReadWriteCapability,
  type IFileChange,
  type IStat,
} from '@codingame/monaco-vscode-files-service-override'
import { Emitter, Event } from '@codingame/monaco-vscode-api/vscode/vs/base/common/event'
import type { OpenEditor } from '@codingame/monaco-vscode-editor-service-override'
import editorWorkerUrl from 'monaco-editor/esm/vs/editor/editor.worker.js?worker&url'
import textmateWorkerUrl from '@codingame/monaco-vscode-textmate-service-override/worker?worker&url'

// grammars and language basics, the same ones VS Code ships
import '@codingame/monaco-vscode-typescript-basics-default-extension'
import '@codingame/monaco-vscode-javascript-default-extension'
import '@codingame/monaco-vscode-json-default-extension'
import '@codingame/monaco-vscode-css-default-extension'
import '@codingame/monaco-vscode-html-default-extension'
import '@codingame/monaco-vscode-markdown-basics-default-extension'
import '@codingame/monaco-vscode-yaml-default-extension'
import '@codingame/monaco-vscode-python-default-extension'
import '@codingame/monaco-vscode-shellscript-default-extension'
import '@codingame/monaco-vscode-make-default-extension'
import '@codingame/monaco-vscode-docker-default-extension'
import '@codingame/monaco-vscode-rust-default-extension'
import '@codingame/monaco-vscode-go-default-extension'
import '@codingame/monaco-vscode-sql-default-extension'
import '@codingame/monaco-vscode-ini-default-extension'
import '@codingame/monaco-vscode-xml-default-extension'
import '@codingame/monaco-vscode-swift-default-extension'
import '@codingame/monaco-vscode-ruby-default-extension'
import '@codingame/monaco-vscode-php-default-extension'
import '@codingame/monaco-vscode-java-default-extension'
import '@codingame/monaco-vscode-cpp-default-extension'
import '@codingame/monaco-vscode-csharp-default-extension'
import '@codingame/monaco-vscode-diff-default-extension'
import '@codingame/monaco-vscode-lua-default-extension'
import '@codingame/monaco-vscode-powershell-default-extension'
import '@codingame/monaco-vscode-perl-default-extension'
import '@codingame/monaco-vscode-r-default-extension'
import '@codingame/monaco-vscode-dart-default-extension'
import '@codingame/monaco-vscode-clojure-default-extension'
import '@codingame/monaco-vscode-fsharp-default-extension'
import '@codingame/monaco-vscode-groovy-default-extension'
import '@codingame/monaco-vscode-julia-default-extension'
import '@codingame/monaco-vscode-less-default-extension'
import '@codingame/monaco-vscode-scss-default-extension'
import '@codingame/monaco-vscode-pug-default-extension'
import '@codingame/monaco-vscode-razor-default-extension'
import '@codingame/monaco-vscode-objective-c-default-extension'
import '@codingame/monaco-vscode-bat-default-extension'
import '@codingame/monaco-vscode-coffeescript-default-extension'
import '@codingame/monaco-vscode-handlebars-default-extension'
import '@codingame/monaco-vscode-latex-default-extension'
import '@codingame/monaco-vscode-log-default-extension'
import '@codingame/monaco-vscode-vb-default-extension'
import '@codingame/monaco-vscode-restructuredtext-default-extension'
import '@codingame/monaco-vscode-hlsl-default-extension'
import '@codingame/monaco-vscode-shaderlab-default-extension'
import { GRAMMARS_EXTENSION } from './grammars'
import { THEME_EXTENSION, themeName } from './theme'
import { useCodeTheme, chromeVars, paletteVars } from './codeTheme'
import { registerExtension, ExtensionHostKind } from '@codingame/monaco-vscode-api/extensions'
import { useLook, setLanguages, type Look } from '../look'
import type { CallName, Provided } from '../../shared/api'

/* ---------- file:// backed by the main process (only inside open projects) ---------- */

const ERR: Record<string, FileSystemProviderErrorCode> = {
  FileNotFound: FileSystemProviderErrorCode.FileNotFound,
  FileExists: FileSystemProviderErrorCode.FileExists,
  FileIsADirectory: FileSystemProviderErrorCode.FileIsADirectory,
  FileNotADirectory: FileSystemProviderErrorCode.FileNotADirectory,
  NoPermissions: FileSystemProviderErrorCode.NoPermissions,
}
async function call<T>(name: CallName, ...args: unknown[]): Promise<T> {
  const r = (await (window.tg.call as (n: CallName, ...a: unknown[]) => Promise<Provided<T>>)(name, ...args))
  if (!r.ok) throw FileSystemProviderError.create(r.message, ERR[r.code] ?? FileSystemProviderErrorCode.Unknown)
  return r.value as T
}

class IpcFileSystem implements IFileSystemProviderWithFileReadWriteCapability {
  readonly capabilities = FileSystemProviderCapabilities.FileReadWrite
  readonly onDidChangeCapabilities = Event.None
  private changes = new Emitter<readonly IFileChange[]>()
  readonly onDidChangeFile = this.changes.event
  watch() {
    return { dispose() {} } // the main process watches each project; see fireChanges
  }
  async stat(uri: monaco.Uri): Promise<IStat> {
    return call('fsp:stat', uri.fsPath)
  }
  async readdir(uri: monaco.Uri) {
    return call<[string, number][]>('fsp:readdir', uri.fsPath) as any
  }
  async readFile(uri: monaco.Uri) {
    return call<Uint8Array>('fsp:read', uri.fsPath)
  }
  async writeFile(uri: monaco.Uri, content: Uint8Array) {
    await call('fsp:write', uri.fsPath, content)
  }
  async mkdir(uri: monaco.Uri) {
    await call('fsp:mkdir', uri.fsPath)
  }
  async delete(uri: monaco.Uri) {
    await call('fsp:delete', uri.fsPath)
  }
  async rename(from: monaco.Uri, to: monaco.Uri) {
    await call('fsp:rename', from.fsPath, to.fsPath)
  }
  fireChanges(paths: string[]) {
    this.changes.fire(paths.map((p) => ({ type: FileChangeType.UPDATED, resource: monaco.Uri.file(p) })))
  }
}
export const fsProvider = new IpcFileSystem()

/* ---------- init ---------- */

let openEditorHandler: OpenEditor = async () => undefined
/** CodeView registers how "open this other file" (go to definition, links) lands in our tabs. */
export const setOpenEditor = (f: OpenEditor) => (openEditorHandler = f)

let focusedEditor: monaco.editor.IStandaloneCodeEditor | null = null
/** The editor that last had focus: the palette lists its actions. */
export const setLastEditor = (e: monaco.editor.IStandaloneCodeEditor | null) => (focusedEditor = e)
export const lastEditor = () => focusedEditor
/** Word wrap on or off, saved in Settings › Editor (⌥Z, the palette). */
export const toggleWordWrap = () => void setEditorPref({ wordWrap: (focusedEditor?.getOption(monaco.editor.EditorOption.wordWrap) ?? 'off') === 'off' })

const isDark = () => (document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches)

/** An imported VS Code color theme, registered as a tiny extension that points at the copied theme file. */
function lookExtension(l: Look) {
  const t = l.colorTheme!
  return {
    config: {
      name: `imported-look-${l.importedAt}`,
      publisher: 'user',
      version: '1.0.0',
      engines: { vscode: '*' },
      contributes: { themes: [{ id: t.label, label: t.label, uiTheme: t.uiTheme as 'vs' | 'vs-dark', path: './imported-theme.json' }] },
    },
    filesOrContents: new Map<string, string | URL>([['/imported-theme.json', new URL(`tg-asset://look/theme.json?${l.importedAt}`)]]),
  }
}

export type EditorThemePick = NonNullable<ReturnType<typeof editorPrefs>['theme']>
/** The theme the picker is showing before you choose (undefined: none showing; null: back to following the app). */
let preview: EditorThemePick | null | undefined
const settingsId = (th: EditorThemePick) => (th.id.startsWith('app:') ? `those guys ${th.id.slice(4)}` : th.id)

/** The editor's theme: the one picked with the palette button, else the imported theme while it's the app's mode, else ours.
 *  Only the editor follows it; the app keeps its own theme. */
const colorTheme = (look: Look | null) => {
  const picked = preview === undefined ? editorPrefs().theme : preview
  if (picked) return settingsId(picked)
  const c = look?.colorTheme
  return c && /dark|black/.test(c.uiTheme) === isDark() ? c.label : themeName(isDark())
}

/** An editor's theme file, registered once as a tiny extension (ours are always there). */
const registered = new Map<string, Promise<void>>()
const themeColors = new Map<string, Record<string, string>>()
function ensureTheme(th: EditorThemePick): Promise<void> {
  if (th.id.startsWith('app:')) return Promise.resolve()
  let p = registered.get(th.id)
  if (!p) {
    p = (async () => {
      const json = await window.tg.call('look:theme', th.id)
      themeColors.set(th.id, json.colors ?? {})
      const reg = registerExtension({ name: `code-theme-${registered.size}`, publisher: 'user', version: '1.0.0', engines: { vscode: '*' }, contributes: { themes: [{ id: th.id, label: th.label, uiTheme: th.uiTheme, path: './theme.json' }] } } as any, ExtensionHostKind.LocalProcess)
      if ('registerFileUrl' in reg) reg.registerFileUrl('/theme.json', URL.createObjectURL(new Blob([JSON.stringify(json)], { type: 'application/json' })))
      await reg.whenReady()
    })()
    registered.set(th.id, p)
    p.catch(() => registered.delete(th.id))
  }
  return p
}

/** Apply the editor's theme (registering an editor's theme file first), then the rest of the settings. */
let applying = 0
async function applyTheme() {
  const n = ++applying
  const th = preview === undefined ? editorPrefs().theme : preview
  if (th) await ensureTheme(th).catch(() => {})
  if (n !== applying) return // a newer pick (arrowing through the list) supersedes this one
  // the editor's theme lands a moment after its setting changes (VS Code loads and applies it): the rest of the Code
  // tab waits for it, so the two change color in the same frame
  const themes = await getService(IThemeService)
  const want = colorTheme(useLook.getState().look)
  const now = themes.getColorTheme() as { settingsId?: string }
  const landed = now.settingsId === want ? null : new Promise<void>((done) => {
    const sub = themes.onDidColorThemeChange(() => (sub.dispose(), clearTimeout(t), done()))
    const t = setTimeout(() => (sub.dispose(), done()), 1000)
  })
  updateUserConfiguration(userConfig())
  await landed
  if (n !== applying) return
  const colors = (th && themeColors.get(th.id)) || {}
  useCodeTheme.setState({ vars: !th ? null : th.id.startsWith('app:') ? paletteVars(th.id.slice(4)) : chromeVars(colors), colors })
}

/** Show a theme in the editor without keeping it (`undefined`: stop previewing). */
export function previewTheme(th: EditorThemePick | null | undefined) {
  preview = th
  void applyTheme()
}

function userConfig() {
  const look = useLook.getState().look
  const ed = editorPrefs()
  return JSON.stringify({
    'workbench.colorTheme': colorTheme(look),
    'editor.fontFamily': getComputedStyle(document.documentElement).getPropertyValue('--mono').trim(),
    'editor.fontSize': 12.5,
    'editor.lineHeight': 21,
    'editor.minimap.enabled': true,
    'editor.minimap.renderCharacters': false,
    'editor.scrollBeyondLastLine': false,
    'editor.smoothScrolling': true,
    'editor.cursorSmoothCaretAnimation': 'on',
    'editor.bracketPairColorization.enabled': true,
    'editor.guides.bracketPairs': 'active',
    'editor.stickyScroll.enabled': true,
    'editor.renderWhitespace': 'selection',
    'editor.semanticHighlighting.enabled': true,
    'editor.tabSize': 2,
    'editor.padding.top': 10,
    'files.autoSave': 'off',
    // your VS Code fonts and editor habits win over our defaults
    ...Object.fromEntries(Object.entries(look?.settings ?? {}).filter(([k]) => k.startsWith('editor.') || k.startsWith('workbench.'))),
    // then Settings › Editor
    ...(ed.fontSize ? { 'editor.fontSize': ed.fontSize } : {}),
    ...(ed.tabSize ? { 'editor.tabSize': ed.tabSize } : {}),
    ...(ed.wordWrap !== undefined ? { 'editor.wordWrap': ed.wordWrap ? 'on' : 'off' } : {}),
    ...(ed.minimap !== undefined ? { 'editor.minimap.enabled': ed.minimap } : {}),
  })
}

let appliedLook = 0
/** Apply a look imported after the editor started: register its theme, then switch settings over. */
export async function applyLook() {
  const look = useLook.getState().look
  if (!ready) return // initVscode picks it up
  await ready
  if (look?.colorTheme && !look.colorTheme.builtin && appliedLook !== look.importedAt) {
    const ext = lookExtension(look)
    const reg = registerExtension(ext.config as any, ExtensionHostKind.LocalProcess)
    if ('registerFileUrl' in reg) for (const [path, url] of ext.filesOrContents) reg.registerFileUrl(path, url.toString())
    await reg.whenReady()
    appliedLook = look.importedAt
  }
  updateUserConfiguration(userConfig())
}

// the bits of VS Code's language service we use (its type isn't exported)
let languages: { getLanguageName(id: string): string | null; isRegisteredLanguageId(id: string): boolean; getLanguageIdByLanguageName(name: string): string | null; guessLanguageIdByFilepathOrFirstLine(uri: monaco.Uri): string | null } | null = null
/** A language's display name (TypeScript, not typescript). */
export const languageName = (id: string) => languages?.getLanguageName(id) ?? id
/** The shortcut VS Code binds to an editor action, as a label. */
export async function shortcutOf(id: string): Promise<string | undefined> {
  return (await getService(IKeybindingService)).lookupKeybinding(id)?.getLabel() ?? undefined
}
/** A language id for a Markdown fence name: an id, an alias (TypeScript) or an extension (ts). */
export const fenceLanguage = (tag: string) =>
  languages && (languages.isRegisteredLanguageId(tag) ? tag : languages.getLanguageIdByLanguageName(tag) ?? languages.guessLanguageIdByFilepathOrFirstLine(monaco.Uri.file(`x.${tag}`)))

let ready: Promise<void> | null = null
export function initVscode(): Promise<void> {
  ready ??= (async () => {
    const wrapper = new MonacoVscodeApiWrapper({
      $type: 'extended',
      viewsConfig: { $type: 'EditorService', openEditorFunc: (ref, opts, side) => openEditorHandler(ref, opts, side) },
      serviceOverrides: { ...getKeybindingsServiceOverride() },
      userConfiguration: { json: userConfig() },
      extensions: [THEME_EXTENSION, GRAMMARS_EXTENSION, ...(useLook.getState().look?.colorTheme && !useLook.getState().look?.colorTheme?.builtin ? [lookExtension(useLook.getState().look!)] : [])],
      monacoWorkerFactory: () =>
        useWorkerFactory({
          workerLoaders: {
            editorWorkerService: () => new Worker(editorWorkerUrl, { type: 'module' }),
            TextMateWorker: () => new Worker(textmateWorkerUrl, { type: 'module' }),
          },
        }),
      advanced: { loadThemes: true, enableExtHostWorker: false },
    })
    const startLook = useLook.getState().look
    await wrapper.start()
    if (startLook?.colorTheme) appliedLook = startLook.importedAt
    registerFileSystemOverlay(1, fsProvider)
    // File icon themes match some files by language: hand them VS Code's language registry (the extensions'
    // languages live there, not in monaco.languages), again whenever it changes.
    const ls = await getService(ILanguageService)
    languages = ls
    const langsNow = () => setLanguages(ls.getRegisteredLanguageIds().map((id) => ({ id, extensions: [...ls.getExtensions(id)], filenames: [...ls.getFilenames(id)] })))
    langsNow()
    ls.onDidChange(langsNow)
    onEditorPrefs(() => void applyTheme())
    if (editorPrefs().theme) void applyTheme()
    // Settings › Editor › Keyboard shortcuts: VS Code's keybindings.json, over the defaults
    let keys = ''
    const syncKeys = () => { const k = editorPrefs().keybindings ?? ''; if (k !== keys) void updateUserKeybindings((keys = k) || '[]') }
    syncKeys()
    onEditorPrefs(syncKeys)
    // follow the app's light/dark switch
    const sync = () => updateUserConfiguration(userConfig())
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', sync)
    new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-dark', 'data-light'] })
  })()
  return ready
}

export { monaco, createModelReference }
