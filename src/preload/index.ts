import { contextBridge, ipcRenderer } from 'electron'

// The renderer gets exactly three things: call a `tg:` handler, listen to `tg:event`, and the OS it runs on.
contextBridge.exposeInMainWorld('tg', {
  platform: process.platform,
  call: (name: string, ...args: unknown[]) => ipcRenderer.invoke(`tg:${name}`, ...args),
  on: (cb: (channel: string, payload: unknown) => void) => {
    const fn = (_: unknown, channel: string, payload: unknown) => cb(channel, payload)
    ipcRenderer.on('tg:event', fn)
    return () => ipcRenderer.removeListener('tg:event', fn)
  },
})
