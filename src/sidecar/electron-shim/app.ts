import { EventEmitter } from 'node:events'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { onNotice, serve, tell } from '../rpc'

/** The ids of the places the app asks for: the shell passes them in the environment (`TG_PATHS`, JSON). */
const paths: Record<string, string> = { home: homedir(), temp: tmpdir(), ...JSON.parse(process.env.TG_PATHS ?? '{}') }

class App extends EventEmitter {
  isPackaged = process.env.TG_PACKAGED === '1'
  private ready = false
  private waiting: (() => void)[] = []
  dock = { setIcon: (_: string) => {} }

  getPath(name: string) { return paths[name] ?? join(paths.userData ?? homedir(), name) }
  setPath(name: string, value: string) { paths[name] = value }
  getVersion() { return process.env.TG_VERSION ?? '0.0.0' }
  getLocale() { return process.env.TG_LOCALE ?? 'en-US' }
  getPreferredSystemLanguages() { return [this.getLocale()] }
  isReady() { return this.ready }
  whenReady() { return this.ready ? Promise.resolve() : new Promise<void>((ok) => this.waiting.push(ok)) }
  setAppUserModelId(_: string) {}
  requestSingleInstanceLock() { return true } // the shell keeps one instance
  /** Like Electron: `before-quit` may be prevented (the app asks first), and quitting again, after it agreed, goes. */
  quit() {
    let prevented = false
    this.emit('before-quit', { preventDefault: () => (prevented = true) })
    if (!prevented) tell('app.exit', { code: 0 })
  }
  exit(code = 0) { tell('app.exit', { code }) }

  _ready() { this.ready = true; this.waiting.splice(0).forEach((f) => f()); this.emit('ready') }
}
export const app = new App()

// the shell tells the app it is up, that someone asked to quit, and what was opened with it
serve('app.ready', () => app._ready())
serve('app.quit', async () => {
  let prevented = false
  app.emit('before-quit', { preventDefault: () => (prevented = true) })
  return { prevented }
})

// Finder's "Open With" and a second launch, and the Dock icon clicked with no window
onNotice('app.open-file', ({ path }: { path: string }) => app.emit('open-file', { preventDefault: () => {} }, path))
onNotice('app.activate', () => app.emit('activate'))
onNotice('app.second-instance', ({ argv }: { argv: string[] }) => app.emit('second-instance', {}, argv))
