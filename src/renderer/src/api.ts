import type { Calls, CallName } from '../../shared/ipc'

declare global {
  interface Window {
    tg: {
      call: <K extends CallName>(name: K, ...args: Parameters<Calls[K]>) => Promise<Awaited<ReturnType<Calls[K]>>>
      on: (cb: (channel: string, payload: any) => void) => () => void
    }
  }
}

export const call = window.tg.call

/** An IPC rejection's own message, without Electron's "Error invoking remote method" prefix. */
export const errText = (x: unknown) => String((x as Error)?.message ?? x).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
