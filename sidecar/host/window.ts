import { EventEmitter } from 'node:events'
import { host, onNotice, tell } from '../rpc'
import { toWire } from '../../shared/wire'

export interface Rectangle { x: number; y: number; width: number; height: number }

/** What a window shows: the page of the app. It is told things (`send`), and backend calls arrive through the sidecar. */
export class Page {
  constructor(readonly window: Window) {}
  get id() { return this.window.id }
  /** To the page: `window.tg.on` hears `(channel, payload)`. */
  send(channel: string, payload?: unknown) {
    if (!this.window.destroyed) this.window._out('window.send', { id: this.window.id, channel, payload: toWire(payload) })
  }
  get destroyed() { return this.window.destroyed }
  /** The edit commands of the page (its text fields), for a window whose app is not the active one. */
  edit(action: 'copy' | 'cut' | 'paste' | 'selectAll' | 'undo' | 'redo') { this.window._out('window.edit', { id: this.id, action }) }
  /** A picture of what the page shows (PNG). */
  async capture(): Promise<Buffer> { return Buffer.from(await host<string>('window.capture', { id: this.id }), 'base64') }
}

const windows = new Map<number, Window>()
let next = 1

/**
 * A window of the app. The shell has the real one; calls go to it in the order they are made, so `new` can be used at once,
 * and what only the shell can know (focus, position, full screen) is kept here as it was last told.
 */
export class Window extends EventEmitter {
  readonly id = next++
  readonly page = new Page(this)
  destroyed = false
  private created = false
  private hash = ''
  private queue: (() => void)[] = []
  private closing: (() => boolean | void) | null = null
  private state = { visible: false, focused: false, fullScreen: false, minimized: false, bounds: { x: 0, y: 0, width: 0, height: 0 } as Rectangle }

  constructor(private options: Record<string, any> = {}) {
    super()
    windows.set(this.id, this)
    this.state.visible = options.show !== false
    this.state.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width ?? 0, height: options.height ?? 0 }
    // created on the next tick: a `showAs(…)` made right after `new` is part of the creation
    queueMicrotask(() => {
      this.created = true
      tell('window.create', { id: this.id, options: this.options, hash: this.hash })
      this.queue.splice(0).forEach((f) => f())
    })
  }

  static all() { return [...windows.values()].filter((w) => !w.destroyed) }
  static ofPage(page: Page | null | undefined) { return page && !page.destroyed ? page.window : null }

  /** The same page, as another view of the app: `#quick` is the quick bar. */
  showAs(hash: string) { this.hash = hash }

  _out(method: string, params: object) { if (this.created) tell(method, params); else this.queue.push(() => tell(method, params)) }
  private call(method: string, ...args: unknown[]) { if (!this.destroyed) this._out('window.call', { id: this.id, method, args }) }

  show() { this.state.visible = true; this.call('show') }
  showInactive() { this.state.visible = true; this.call('showInactive') }
  hide() { this.state.visible = false; this.call('hide') }
  focus() { this.call('focus') }
  minimize() { this.state.minimized = true; this.call('minimize') }
  restore() { this.state.minimized = false; this.call('restore') }
  close() { this.call('close') }
  destroy() { const was = this.destroyed; this.destroyed = true; windows.delete(this.id); if (!was) this._out('window.call', { id: this.id, method: 'destroy', args: [] }) }
  setFullScreen(on: boolean) { this.call('setFullScreen', on) }
  setBounds(bounds: Rectangle) { this.state.bounds = bounds; this.call('setBounds', bounds) }
  setAlwaysOnTop(on: boolean) { this.call('setAlwaysOnTop', on) }
  showOnAllWorkspaces(on: boolean) { this.call('setVisibleOnAllWorkspaces', on) }
  /** Left out of screenshots and screen sharing. */
  hideFromCapture(on: boolean) { this.call('setContentProtection', on) }
  get visible() { return this.state.visible }
  get focused() { return this.state.focused }
  get fullScreen() { return this.state.fullScreen }
  get minimized() { return this.state.minimized }
  get bounds(): Rectangle { return this.state.bounds }

  /** The close button: return false to keep the window (the app hides it instead). */
  onClose(handler: () => boolean | void) { this.closing = handler }
  _closeRequested() { return this.closing?.() !== false }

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
    else if (name === 'moved') this.state.bounds = data?.bounds ?? this.state.bounds
    else if (name === 'closed') { this.destroyed = true; windows.delete(this.id) }
    this.emit(name, data)
  }
}

onNotice('window.event', ({ id, name, data }: { id: number; name: string; data?: unknown }) => windows.get(id)?._event(name, data))

/** The close button was pressed: the shell asks, and a window with no handler closes. */
export const closeRequested = (id: number): boolean => windows.get(id)?._closeRequested() ?? true
export const windowOf = (id: number) => windows.get(id)
