import { onNotice, tell } from '../rpc'

export interface MenuItemConstructorOptions {
  label?: string
  role?: string
  type?: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'radio'
  accelerator?: string
  checked?: boolean
  enabled?: boolean
  submenu?: MenuItemConstructorOptions[]
  click?: (item: { checked: boolean; label?: string }) => void
}

let nextItem = 1
const clicks = new Map<number, (checked: boolean) => void>()

/** The template as the shell takes it: functions become ids it reports back. */
function plain(items: MenuItemConstructorOptions[]): object[] {
  return items.map((item) => {
    const id = nextItem++
    if (item.click) {
      const { click, label } = item
      clicks.set(id, (checked) => click({ checked, label }))
    }
    const { click: _click, submenu, ...rest } = item
    return { id, ...rest, ...(submenu ? { submenu: plain(submenu) } : {}) }
  })
}

onNotice('menu.click', ({ id, checked }: { id: number; checked?: boolean }) => clicks.get(id)?.(!!checked))

export class Menu {
  private constructor(readonly template: MenuItemConstructorOptions[]) {}
  static buildFromTemplate(template: MenuItemConstructorOptions[]) { return new Menu(template) }
  static setApplicationMenu(menu: Menu | null) {
    tell('menu.set', { template: menu ? plain(menu.template) : [] })
  }
}

let tray: Tray | null = null
export class Tray {
  constructor(icon: string) { tray = this; tell('tray.create', { icon }) }
  setToolTip(text: string) { tell('tray.tooltip', { text }) }
  setContextMenu(menu: Menu | null) { tell('tray.menu', { template: menu ? plain(menu.template) : [] }) }
  static current() { return tray }
}
