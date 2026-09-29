import { contextBridge, ipcRenderer } from 'electron'

// The renderer gets exactly two things: call a `tg:` handler, and listen to `tg:event`.
contextBridge.exposeInMainWorld('tg', {
  call: (name: string, ...args: unknown[]) => ipcRenderer.invoke(`tg:${name}`, ...args),
  on: (cb: (channel: string, payload: unknown) => void) => {
    const fn = (_: unknown, channel: string, payload: unknown) => cb(channel, payload)
    ipcRenderer.on('tg:event', fn)
    return () => ipcRenderer.removeListener('tg:event', fn)
  },
})
