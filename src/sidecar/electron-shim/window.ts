import { EventEmitter } from 'node:events'
import { host, onNotice, tell } from '../rpc'

export interface Rectangle { x: number; y: number; width: number; height: number }

/** What a window's page can be told, and asked: the shell has the real thing, this is its handle. */
export class WebContents extends EventEmitter {
  constructor(readonly window: BrowserWindow) { super() }
  get id() { return this.window.id }
  /** To the page: `window.tg.on` hears it. */
  send(channel: string, ...args: unknown[]) {
    if (!this.window.isDestroyed()) this.window._out('window.send', { id: this.window.id, channel, args })
  }
  isDestroyed() { return this.window.isDestroyed() }
  getURL() { return this.window.url }
  // The shell sends links to the browser and keeps the page from navigating; the page's edit keys are its own.
  setWindowOpenHandler(_: (details: { url: string }) => unknown) {}
  on(event: 'before-input-event', listener: (e: { preventDefault(): void }, input: { type: string; key: string; meta: boolean; alt: boolean; control: boolean; shift: boolean }) => void): this
  on(event: string, listener: (...args: any[]) => void): this
  on(event: string, listener: (...args: any[]) => void): this { return super.on(event, listener) }
  private edit(action: string) { this.window._out('window.edit', { id: this.id, action }) }
  paste() { this.edit('paste') }
  copy() { this.edit('copy') }
  cut() { this.edit('cut') }
  selectAll() { this.edit('selectAll') }
  undo() { this.edit('undo') }
  redo() { this.edit('redo') }
  /** A picture of what the page shows (PNG). */
  async capturePage(): Promise<{ toPNG: () => Buffer }> {
    const png = Buffer.from(await host<string>('window.capture', { id: this.id }), 'base64')
    return { toPNG: () => png }
  }
}

const windows = new Map<number, BrowserWindow>()
let next = 1

/** A window of the app. Calls go to the shell in the order they are made, so `new` can be used at once. */
export class BrowserWindow extends EventEmitter {
  readonly id = next++
  readonly webContents = new WebContents(this)
  url = 'tauri://localhost/index.html'
  private gone = false
  private state = { visible: false, focused: false, fullScreen: false, minimized: false, bounds: { x: 0, y: 0, width: 0, height: 0 } as Rectangle }

  constructor(options: Record<string, any> = {}) {
    super()
    windows.set(this.id, this)
    this.state.visible = options.show !== false
    this.state.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width ?? 0, height: options.height ?? 0 }
    const { webPreferences: _ignored, ...plain } = options
    // created on the next tick: a `loadFile(…, { hash })` made right after `new` is part of the creation
    queueMicrotask(() => {
      this.created = true
      tell('window.create', { id: this.id, options: plain, hash: this.hash })
      this.queue.splice(0).forEach((f) => f())
    })
  }
  private created = false
  private hash = ''
  private queue: (() => void)[] = []
  _out(method: string, params: object) { if (this.created) tell(method, params); else this.queue.push(() => tell(method, params)) }

  static fromWebContents(wc: WebContents | null | undefined) { return wc && !wc.isDestroyed() ? wc.window : null }
  static getAllWindows() { return [...windows.values()].filter((w) => !w.isDestroyed()) }

  /** The page is the app's own; a hash picks the quick bar. */
  async loadURL(_url: string) {}
  async loadFile(_path: string, options?: { hash?: string }) { if (options?.hash) this.hash = options.hash }

  private call(method: string, ...args: unknown[]) { if (!this.gone) this._out('window.call', { id: this.id, method, args }) }
  show() { this.state.visible = true; this.call('show') }
  showInactive() { this.state.visible = true; this.call('showInactive') }
  hide() { this.state.visible = false; this.call('hide') }
  focus() { this.call('focus') }
  minimize() { this.state.minimized = true; this.call('minimize') }
  restore() { this.state.minimized = false; this.call('restore') }
  isMinimized() { return this.state.minimized }
  close() { this.call('close') }
  destroy() { const was = this.gone; this.gone = true; windows.delete(this.id); if (!was) this._out('window.call', { id: this.id, method: 'destroy', args: [] }) }
  setFullScreen(on: boolean) { this.call('setFullScreen', on) }
  setBounds(bounds: Rectangle) { this.state.bounds = bounds; this.call('setBounds', bounds) }
  setAlwaysOnTop(on: boolean, level?: string) { this.call('setAlwaysOnTop', on, level) }
  setVisibleOnAllWorkspaces(on: boolean, options?: object) { this.call('setVisibleOnAllWorkspaces', on, options) }
  setContentProtection(on: boolean) { this.call('setContentProtection', on) }
  setTitleBarOverlay(options: object) { this.call('setTitleBarOverlay', options) }
  isDestroyed() { return this.gone }
  isVisible() { return this.state.visible }
  isFocused() { return this.state.focused }
  isFullScreen() { return this.state.fullScreen }
  getBounds(): Rectangle { return this.state.bounds }

  /** What the shell says happened to it. */
  _event(name: string, data: any) {
    if (name === 'focus') this.state.focused = true
    else if (name === 'blur') this.state.focused = false
    else if (name === 'minimize') this.state.minimized = true
    else if (name === 'restore') this.state.minimized = false
    else if (name === 'show') this.state.visible = true
    else if (name === 'hide') this.state.visible = false
    else if (name === 'enter-full-screen') this.state.fullScreen = true
    else if (name === 'leave-full-screen') this.state.fullScreen = false
    else if (name === 'moved' || name === 'resized') this.state.bounds = data?.bounds ?? this.state.bounds
    else if (name === 'closed') { this.gone = true; windows.delete(this.id) }
    this.emit(name, data)
  }
}

onNotice('window.event', ({ id, name, data }: { id: number; name: string; data?: unknown }) => windows.get(id)?._event(name, data))

/**
 * The close button: the window's `close` handlers may call `preventDefault()` (the app hides it instead). The shell asks
 * and waits; no answer from a handler means close.
 */
export function closeRequested(id: number): boolean {
  const win = windows.get(id)
  if (!win) return true
  let prevented = false
  win.emit('close', { preventDefault: () => (prevented = true) })
  return !prevented
}
