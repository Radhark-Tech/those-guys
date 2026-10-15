// VS Code's editor services (TextMate grammars, themes, model references, go-to-definition across files)
// on top of Monaco, via @codingame/monaco-vscode-api. Initialized once, lazily, the first time Code opens.

import * as monaco from 'monaco-editor'
import { MonacoVscodeApiWrapper } from 'monaco-languageclient/vscodeApiWrapper'
import { useWorkerFactory, Worker } from 'monaco-languageclient/workerFactory'
import { createModelReference } from '@codingame/monaco-vscode-api/monaco'
import { getService, ILanguageService } from '@codingame/monaco-vscode-api/services'
import { updateUserConfiguration } from '@codingame/monaco-vscode-configuration-service-override'
import getKeybindingsServiceOverride from '@codingame/monaco-vscode-keybindings-service-override'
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
import { THEME_EXTENSION, themeName } from './theme'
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

/** The imported theme while it's the app's mode, else ours: Review and Markdown paint its colors on the app's own surfaces. */
const colorTheme = (look: Look | null) => {
  const c = look?.colorTheme
  return c && /dark|black/.test(c.uiTheme) === isDark() ? c.label : themeName(isDark())
}

function userConfig() {
  const look = useLook.getState().look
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
let languages: { isRegisteredLanguageId(id: string): boolean; getLanguageIdByLanguageName(name: string): string | null; guessLanguageIdByFilepathOrFirstLine(uri: monaco.Uri): string | null } | null = null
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
      extensions: [THEME_EXTENSION, ...(useLook.getState().look?.colorTheme && !useLook.getState().look?.colorTheme?.builtin ? [lookExtension(useLook.getState().look!)] : [])],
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
    // follow the app's light/dark switch
    const sync = () => updateUserConfiguration(userConfig())
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', sync)
    new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-dark', 'data-light'] })
  })()
  return ready
}

export { monaco, createModelReference }
