// The part of Electron the app's main process uses, run on bun: the real thing lives in the Rust shell (src-tauri), and
// each call here goes to it over `../rpc`. `src/main/*` imports 'electron' as before (tsconfig paths and the bundler's
// alias point here), which is what keeps the move from Electron to Tauri small there.
export { app } from './app'
export { BrowserWindow, WebContents, closeRequested } from './window'
export type { Rectangle } from './window'
export { ipcMain } from './ipc'
export { Menu, Tray } from './menu'
export type { MenuItemConstructorOptions } from './menu'
export {
  dialog, shell, clipboard, Notification, nativeImage, powerSaveBlocker, powerMonitor, nativeTheme, systemPreferences,
  desktopCapturer, screen, safeStorage, net, protocol, initSecrets, asset,
} from './native'
export type { Display } from './native'

import type { BrowserWindow } from './window'
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Electron {
    interface IpcMainInvokeEvent {
      sender: BrowserWindow['webContents']
      senderFrame: { parent: null; url: string }
    }
  }
}
