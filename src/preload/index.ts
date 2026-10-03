import { contextBridge, ipcRenderer } from 'electron'

// The renderer gets exactly four things: call a `tg:` handler, listen to `tg:event`, the OS it runs on and the UI language.
contextBridge.exposeInMainWorld('tg', {
  platform: process.platform,
  lang: ipcRenderer.sendSync('tg-lang'), // before any module runs: module-level texts are translated as they load
  call: (name: string, ...args: unknown[]) => ipcRenderer.invoke(`tg:${name}`, ...args),
  on: (cb: (channel: string, payload: unknown) => void) => {
    const fn = (_: unknown, channel: string, payload: unknown) => cb(channel, payload)
    ipcRenderer.on('tg:event', fn)
    return () => ipcRenderer.removeListener('tg:event', fn)
  },
})
