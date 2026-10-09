// What the app's logic (src/main, on bun) gets from the shell. Each call goes to src-tauri over `../rpc`; nothing here
// touches the OS itself.
export { app } from './app'
export { Window, Page, closeRequested } from './window'
export type { Rectangle } from './window'
export { ipc } from './ipc'
export { menu, tray } from './menu'
export type { MenuItem } from './menu'
export { dialog, desktop, clipboard, notify, image, power, theme, permissions, screens, secrets, assets, asset, startSecrets } from './native'
export type { Display } from './native'
