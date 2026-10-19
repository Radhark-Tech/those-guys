import { EventEmitter } from 'node:events'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { onNotice, serve, tell } from '../rpc'

/** The places the app asks for: the shell passes them in the environment (`TG_PATHS`, JSON). */
const paths: Record<string, string> = { home: homedir(), temp: tmpdir(), ...JSON.parse(process.env.TG_PATHS ?? '{}') }

type Quit = () => 'cancel' | void | Promise<'cancel' | void>

class App extends EventEmitter {
  readonly packaged = process.env.TG_PACKAGED === '1'
  readonly version = process.env.TG_VERSION ?? '0.0.0'
  /** Where what ships with the app is: the meeting helper, the TypeScript compiler, the tray icon. */
  readonly resources = process.env.TG_RESOURCES ?? ''
  /** The system's language, as `pt-BR`. */
  readonly locale = process.env.TG_LOCALE ?? 'en-US'
  private up = false
  private waiting: (() => void)[] = []
  private quitting: Quit | null = null

  path(name: string) { return paths[name] ?? join(paths.userData ?? homedir(), name) }
  setPath(name: string, value: string) { paths[name] = value }
  /** Resolves once the shell says the app is up: the windows, menu and tray are made from there. */
  ready() { return this.up ? Promise.resolve() : new Promise<void>((ok) => this.waiting.push(ok)) }
  /** Asks to quit: the handler of `onQuit` may say no (it asks the person first). */
  quit() { tell('app.requestQuit') }
  /** Quits now, whatever. */
  exit(code = 0) { tell('app.exit', { code }) }
  /** What happens when something asks to quit (⌘Q, the menu, an update): return `'cancel'` to stay. */
  onQuit(handler: Quit) { this.quitting = handler }

  _up() { this.up = true; this.waiting.splice(0).forEach((f) => f()) }
  /** A handler that fails (its dialog did) stays: the shell quits on any answer but cancel, over unsaved files. */
  async _quitRequested() {
    try {
      return (await this.quitting?.()) === 'cancel'
    } catch (err) {
      console.error('quit:', err)
      return true
    }
  }
}
export const app = new App()

serve('app.ready', () => app._up())
serve('app.quit', async () => ({ cancel: await app._quitRequested() }))
// Finder's "Open With" and a second launch, and the Dock icon clicked with no window
// before the app logic listens (it is still loading), kept for it: Electron queued them too
const early: string[] = []
onNotice('app.open-file', ({ path }: { path: string }) => void (app.listenerCount('open-file') ? app.emit('open-file', path) : early.push(path)))
app.on('newListener', (name) => name === 'open-file' && queueMicrotask(() => early.splice(0).forEach((p) => app.emit('open-file', p))))
onNotice('app.activate', () => app.emit('activate'))
const earlyUrls: string[] = []
onNotice('app.open-url', ({ url }: { url: string }) => void (app.listenerCount('open-url') ? app.emit('open-url', url) : earlyUrls.push(url)))
app.on('newListener', (name) => name === 'open-url' && queueMicrotask(() => earlyUrls.splice(0).forEach((u) => app.emit('open-url', u))))
onNotice('app.second-instance', ({ argv }: { argv: string[] }) => app.emit('second-instance', argv))
