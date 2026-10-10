import { serve } from '../rpc'
import { windowOf, type Page } from './window'
import { fromWire, toWire } from '../../shared/wire'

type Handler = (from: Page, ...args: any[]) => unknown

/** The page's JSON turns an omitted optional argument into null (Electron kept it undefined); no call takes a null. */
export const fromJson = (args: unknown[]) => args.map((a) => (a === null ? undefined : fromWire(a)))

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
  return toWire(await fn(win.page, ...fromJson(args)))
})
