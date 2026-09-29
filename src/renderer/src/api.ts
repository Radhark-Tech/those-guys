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
