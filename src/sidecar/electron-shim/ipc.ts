import { serve } from '../rpc'
import { BrowserWindow } from './window'

type Event = { sender: BrowserWindow['webContents']; senderFrame: { parent: null; url: string }; returnValue?: unknown }
type Handler = (e: Event, ...args: any[]) => unknown

const handlers = new Map<string, Handler>()

/** `window.tg.call(name, …)` arrives here as `tg:<name>`. */
export const ipcMain = {
  handle: (channel: string, fn: Handler) => void handlers.set(channel, fn),
}

/**
 * The shell forwards each call from one of the app's own windows: `window` is the id the page's window has here. (The
 * shell already refuses every other sender: a frame inside the page has no bridge at all.)
 */
serve('ipc', async ({ window, channel, args }: { window: number; channel: string; args: unknown[] }) => {
  const fn = handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  const win = BrowserWindow.getAllWindows().find((w) => w.id === window)
  if (!win) throw new Error(`${channel}: the window is gone`)
  return fn({ sender: win.webContents, senderFrame: { parent: null, url: win.url } }, ...args)
})
