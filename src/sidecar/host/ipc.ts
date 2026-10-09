import { serve } from '../rpc'
import { windowOf, type Page } from './window'

type Handler = (from: Page, ...args: any[]) => unknown

const handlers = new Map<string, Handler>()

/** `window.tg.call(name, …)` from the page arrives here. The shell only forwards calls from the app's own windows. */
export const ipc = {
  handle: (name: string, fn: Handler) => void handlers.set(name, fn),
}

serve('ipc', async ({ window, name, args }: { window: number; name: string; args: unknown[] }) => {
  const fn = handlers.get(name)
  if (!fn) throw new Error(`no handler for ${name}`)
  const win = windowOf(window)
  if (!win) throw new Error(`${name}: the window is gone`)
  return fn(win.page, ...args)
})
