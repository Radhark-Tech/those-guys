import { contextBridge, ipcRenderer, webUtils } from 'electron'

// The renderer gets exactly five things: call a `tg:` handler, listen to `tg:event`, the OS it runs on, the UI language
// and a dropped file's path.
contextBridge.exposeInMainWorld('tg', {
  platform: process.platform,
  pathOf: (f: File) => webUtils.getPathForFile(f),
  lang: ipcRenderer.sendSync('tg-lang'), // before any module runs: module-level texts are translated as they load
  call: (name: string, ...args: unknown[]) => ipcRenderer.invoke(`tg:${name}`, ...args),
  on: (cb: (channel: string, payload: unknown) => void) => {
    const fn = (_: unknown, channel: string, payload: unknown) => cb(channel, payload)
    ipcRenderer.on('tg:event', fn)
    return () => ipcRenderer.removeListener('tg:event', fn)
  },
})
