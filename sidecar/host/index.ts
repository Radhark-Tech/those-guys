// What the app's logic (backend, on bun) gets from the shell. Each call goes to src-tauri over `../rpc`; nothing here
// touches the OS itself.
export { app } from './app'
export { Window, Page, closeRequested } from './window'
export type { Rectangle } from './window'
export { backend } from './backend'
export { menu, tray } from './menu'
export type { MenuItem } from './menu'
export { dialog, desktop, clipboard, notify, image, power, theme, permissions, screens, secrets, assets, asset } from './native'
export type { Display } from './native'
