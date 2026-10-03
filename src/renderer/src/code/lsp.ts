import * as vscode from 'vscode'
import { MonacoLanguageClient } from 'monaco-languageclient'
import { CloseAction, ErrorAction } from 'vscode-languageclient/browser'
import { AbstractMessageReader, AbstractMessageWriter, type DataCallback, type Message, type Disposable } from 'vscode-jsonrpc/browser'
import { get as appGet, toast } from '../state/store'
import { t } from '../../../shared/i18n'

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
  constructor(private key: string) {
    super()
  }
  async write(msg: Message) {
    await window.tg.call('lsp:send', this.key, msg)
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
const clients = new Map<string, Promise<TgLanguageClient | null>>()
window.tg.on((ch, p) => {
  if (ch === 'lsp:msg') readers.get(p.key)?.push(p.msg)
  if (ch === 'lsp:exit') {
    if (p.error) toast(t("The {name} language server didn't start ({error}), so those files get highlighting only.", { name: p.key.split(':').pop(), error: p.error }))
    readers.get(p.key)?.close()
    readers.delete(p.key)
    clients.delete(p.key) // the next file open starts it again
  }
})

/** Make sure the right language server is running for this project and language. */
export async function ensureLanguageClient(projectId: string, languageId: string): Promise<void> {
  const serverId: string | null = await window.tg.call('lsp:server', languageId)
  if (!serverId) return
  const key = `${projectId}:${serverId}`
  if (clients.has(key)) return void (await clients.get(key))
  clients.set(key, start(projectId, serverId, key))
  await clients.get(key)
}

async function start(projectId: string, serverId: string, key: string): Promise<TgLanguageClient | null> {
  const project = appGet().projects.find((p) => p.id === projectId)
  if (!project) return null
  const reader = new IpcReader()
  readers.set(key, reader)
  const ok: boolean = await window.tg.call('lsp:start', projectId, serverId)
  if (!ok) {
    readers.delete(key)
    toast(serverId === 'typescript' ? t('The bundled TypeScript language server is missing, so TS and JS files get highlighting only.') : t('No {id} language server found on your PATH, so {id} files get highlighting only.', { id: serverId }))
    return null
  }
  const languages: Record<string, string[]> = {
    typescript: ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
    python: ['python'],
    go: ['go'],
    rust: ['rust'],
  }
  const client = new TgLanguageClient({
    name: `${serverId} · ${project.name}`,
    id: key,
    clientOptions: {
      documentSelector: languages[serverId].map((language) => ({ scheme: 'file', language, pattern: { baseUri: vscode.Uri.file(project.path).toString(), pattern: '**/*' } })), // not a path glob: Windows paths don't match one
      workspaceFolder: { uri: vscode.Uri.file(project.path), name: project.name, index: 0 },
      diagnosticPullOptions: { onChange: true, onSave: true },
      errorHandler: {
        error: () => ({ action: ErrorAction.Continue }),
        closed: () => ({ action: CloseAction.DoNotRestart }),
      },
    },
    messageTransports: { reader, writer: new IpcWriter(key) },
  })
  await client.start()
  return client
}
