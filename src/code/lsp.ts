import * as vscode from 'vscode'
import { MonacoLanguageClient } from 'monaco-languageclient'
import { CloseAction, ErrorAction } from 'vscode-languageclient/browser'
import { AbstractMessageReader, AbstractMessageWriter, type DataCallback, type Message, type Disposable } from 'vscode-jsonrpc/browser'
import { create } from 'zustand'
import { toast } from '../state/store'
import { projectOf, pc } from './codeStore'
import { t } from '../../shared/i18n'

/* The language servers run in the main process; these relay their JSON-RPC over IPC. */

class IpcReader extends AbstractMessageReader {
  private cb: DataCallback | null = null
  private queue: Message[] = []
  push(m: Message) {
    if (this.cb) this.cb(m)
    else this.queue.push(m)
  }
  listen(cb: DataCallback): Disposable {
    this.cb = cb
    this.queue.splice(0).forEach(cb)
    return { dispose: () => (this.cb = null) }
  }
  close() {
    this.fireClose()
  }
}

class IpcWriter extends AbstractMessageWriter {
  dead = false // a restarted server's old client must not talk to its replacement (same key)
  constructor(private key: string) {
    super()
  }
  private last: Promise<unknown> = Promise.resolve()
  // each call is its own task in the shell, so one waits for the previous: a completion must not overtake its didChange
  write(msg: Message) {
    const sent = this.last.then(() => { if (!this.dead) return window.tg.call('lsp:send', this.key, msg) })
    this.last = sent.catch(() => {}) // a failed write doesn't hold up the next
    return sent
  }
  end() {}
}

/**
 * vscode-languageclient decides which documents are "visible" from VS Code's tab groups. Our tabs are our own,
 * so that list is always empty and pull diagnostics (errors) would never be requested. Every open doc counts.
 */
class TgLanguageClient extends MonacoLanguageClient {
  private readonly always = {
    isVisible: () => true,
    isActive: (d: vscode.TextDocument | vscode.Uri) => {
      const uri = d instanceof vscode.Uri ? d : d.uri
      return vscode.window.activeTextEditor?.document.uri.toString() === uri.toString()
    },
    getResources: () => new Set(vscode.workspace.textDocuments.map((d) => d.uri)),
    onOpen: new vscode.EventEmitter<Set<vscode.Uri>>().event,
    onClose: new vscode.EventEmitter<Set<vscode.Uri>>().event,
    dispose: () => {},
  }
  override get visibleDocuments() {
    return this.always
  }
}

const readers = new Map<string, IpcReader>()
const writers = new Map<string, IpcWriter>()
const clients = new Map<string, Promise<TgLanguageClient | null>>()
export interface Srv { server: string; up: boolean | null; install?: string; missing?: boolean } // up null: starting
/** Language servers by `${projectId}:${serverId}`, and which serve each `${projectId}:${languageId}`, for the status bar. */
export const useLsp = create<{ servers: Record<string, Srv>; langs: Record<string, string[]> }>(() => ({ servers: {}, langs: {} }))
/** What the language servers did (started, failed, stopped), for the Code panel's Output. */
export const useLspLog = create<{ lines: string[] }>(() => ({ lines: [] }))
export const lspLog = (line: string) => useLspLog.setState((s) => ({ lines: [...s.lines.slice(-199), `[${new Date().toLocaleTimeString()}] ${line}`] }))
const setSrv = (key: string, v: Partial<Srv>) => useLsp.setState((s) => ({ servers: { ...s.servers, [key]: { ...s.servers[key], ...v } as Srv } }))
/** A server's short name: tsc, eslint, terraform… */
export const serverName = (id: string) => (id === 'typescript' ? 'tsc' : id)
window.tg.on((ch, p) => {
  if (ch === 'lsp:msg') readers.get(p.key)?.push(p.msg)
  if (ch === 'lsp:exit') {
    const name = serverName(p.key.split(':').pop())
    const msg = p.error ? t("The {name} language server didn't start ({error}), so those files get highlighting only.", { name, error: p.error }) : t('{name} language server stopped', { name })
    if (p.error) toast(msg)
    lspLog(msg)
    readers.get(p.key)?.close()
    readers.delete(p.key)
    const w = writers.get(p.key)
    if (w) w.dead = true // its client must not talk to the server the next file open starts under the same key
    writers.delete(p.key)
    clients.delete(p.key) // the next file open starts it again
    if (useLsp.getState().servers[p.key]) setSrv(p.key, { up: false })
  }
})

const installing = new Map<string, () => void>() // install terminal → what starts the server when it ends
window.tg.on((ch, p) => {
  if (ch === 'pty:exit' && installing.has(p.id)) (installing.get(p.id)!(), installing.delete(p.id))
})

/** Run a server's install command in a terminal, and start the server when that ends. */
export async function installServer(projectId: string, serverId: string, cmd: string) {
  const { newTerm } = await import('./Terminals') // not at the top: Terminals needs codeStore, which needs this file
  // a command pane goes on as a shell after its command; `&& exit` ends it when the install worked, and stays open on an error
  // ponytail: Windows PowerShell 5 has no `&&` (pwsh does); give it `; if ($?) { exit }` if someone installs from there
  await newTerm(projectId, { cmd: `${cmd} && exit` })
  const term = pc(projectId).termAt
  if (term) installing.set(term, () => {
    const lang = Object.entries(useLsp.getState().langs).find(([k, ids]) => k.startsWith(`${projectId}:`) && ids.includes(serverId))?.[0].slice(projectId.length + 1)
    if (lang) void restartLanguageServers(projectId, lang)
  })
}

/** Say a server isn't installed, with a button that installs it. False when there's no install command. */
function offerInstall(projectId: string, serverId: string): boolean {
  const cmd = useLsp.getState().servers[`${projectId}:${serverId}`]?.install
  if (cmd) toast(t('{id} language server not installed, so go to definition and errors are off.', { id: serverName(serverId) }), () => void installServer(projectId, serverId, cmd), t('Install'))
  return !!cmd
}

let asking = false
/** Go to definition (⌘-click, F12) in a file whose server isn't installed says so, instead of doing nothing. */
function askOnDefinition() {
  if (asking) return
  asking = true
  vscode.languages.registerDefinitionProvider({ scheme: 'file' }, {
    provideDefinition(doc) {
      const { servers, langs } = useLsp.getState()
      for (const [k, ids] of Object.entries(langs)) {
        const pid = k.slice(0, k.lastIndexOf(':'))
        const root = projectOf(pid)?.path
        if (!k.endsWith(`:${doc.languageId}`) || !root || !doc.uri.path.startsWith(vscode.Uri.file(root).path)) continue
        const id = ids.find((id) => servers[`${pid}:${id}`]?.missing)
        if (id) offerInstall(pid, id)
      }
      return null
    },
  })
}

const noticed = new Set<string>() // servers whose missing-install notice showed this run

/** Make sure the right language servers are running for this project and language. */
export async function ensureLanguageClient(projectId: string, languageId: string): Promise<void> {
  askOnDefinition()
  const servers = await window.tg.call('lsp:servers', languageId, projectId)
  useLsp.setState((s) => ({ langs: { ...s.langs, [`${projectId}:${languageId}`]: servers.map((x) => x.id) } }))
  await Promise.all(servers.map(async ({ id, languages, install }) => {
    const key = `${projectId}:${id}`
    if (!clients.has(key)) {
      setSrv(key, { server: id, up: null, install: install || undefined, missing: false })
      clients.set(key, start(projectId, id, key, languages))
    }
    const c = await clients.get(key)!.catch(() => null)
    if (useLsp.getState().servers[key]?.missing) return
    setSrv(key, { up: !!c })
  }))
}

/** Stop a language's servers and start them again (after installing one, or when one is stuck). */
export async function restartLanguageServers(projectId: string, languageId: string) {
  for (const id of useLsp.getState().langs[`${projectId}:${languageId}`] ?? []) {
    const key = `${projectId}:${id}`
    const old = clients.get(key)
    clients.delete(key)
    const w = writers.get(key)
    if (w) w.dead = true
    writers.delete(key)
    await window.tg.call('lsp:stop', key).catch(() => {})
    readers.get(key)?.close()
    readers.delete(key)
    void old?.then((c) => c?.dispose(200)).catch(() => {})
  }
  lspLog(t('Restarting language servers for {lang}', { lang: languageId }))
  await ensureLanguageClient(projectId, languageId)
}

/** ESLint's server asks for the settings VS Code's ESLint extension would send. */
const eslintSettings = (root: string, name: string) => ({
  validate: 'on', packageManager: null, useESLintClass: false, codeActionOnSave: { enable: false, mode: 'all' }, format: false, quiet: false, onIgnoredFiles: 'off',
  rulesCustomizations: [], run: 'onType', problems: { shortenToSingleLine: false }, nodePath: null, workingDirectory: { mode: 'location' },
  workspaceFolder: { uri: vscode.Uri.file(root).toString(), name }, codeAction: { disableRuleComment: { enable: true, location: 'separateLine' }, showDocumentation: { enable: true } },
})

async function start(projectId: string, serverId: string, key: string, languages: string[]): Promise<TgLanguageClient | null> {
  const project = projectOf(projectId)
  if (!project) return null
  const reader = new IpcReader()
  readers.set(key, reader)
  const ok: boolean = await window.tg.call('lsp:start', projectId, serverId)
  if (!ok) {
    readers.delete(key)
    setSrv(key, { up: false, missing: true })
    const msg = serverId === 'typescript' ? t('The bundled TypeScript language server is missing, so TS and JS files get highlighting only.') : t('No {id} language server found on your PATH, so {id} files get highlighting only.', { id: serverName(serverId) })
    lspLog(msg)
    if (!noticed.has(serverId)) {
      noticed.add(serverId)
      if (!offerInstall(projectId, serverId)) toast(msg)
    }
    return null
  }
  lspLog(t('{name} language server started · {project}', { name: serverName(serverId), project: project.name }))
  const writer = new IpcWriter(key)
  writers.set(key, writer)
  const client = new TgLanguageClient({
    name: `${serverName(serverId)} · ${project.name}`,
    id: key,
    clientOptions: {
      documentSelector: languages.map((language) => ({ scheme: 'file', language, pattern: { baseUri: vscode.Uri.file(project.path).toString(), pattern: '**/*' } })), // not a path glob: Windows paths don't match one
      workspaceFolder: { uri: vscode.Uri.file(project.path), name: project.name, index: 0 },
      diagnosticPullOptions: { onChange: true, onSave: true },
      initializationOptions: ['json', 'css', 'html'].includes(serverId) ? { provideFormatter: true } : undefined,
      ...(serverId === 'eslint' && { middleware: { workspace: { configuration: (params: { items: unknown[] }) => params.items.map(() => eslintSettings(project.path, project.name)) } } }),
      errorHandler: {
        error: () => ({ action: ErrorAction.Continue }),
        closed: () => ({ action: CloseAction.DoNotRestart }),
      },
    },
    messageTransports: { reader, writer },
  })
  await client.start()
  return client
}
