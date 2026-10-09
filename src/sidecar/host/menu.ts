import { onNotice, tell } from '../rpc'

export interface MenuItem {
  label?: string
  /** A window's own command the shell supplies: cut, copy, paste, selectAll, reload, zoomIn… (and `appMenu`, `help`). */
  role?: string
  type?: 'normal' | 'separator' | 'checkbox'
  accelerator?: string
  checked?: boolean
  enabled?: boolean
  submenu?: MenuItem[]
  click?: (checked: boolean) => void
}

let nextItem = 1
const clicks = new Map<number, (checked: boolean) => void>()

/** The template as the shell takes it: functions become ids it reports back. */
function plain(items: MenuItem[]): object[] {
  return items.map((item) => {
    const id = nextItem++
    if (item.click) clicks.set(id, item.click)
    const { click: _click, submenu, ...rest } = item
    return { id, ...rest, ...(submenu ? { submenu: plain(submenu) } : {}) }
  })
}

onNotice('menu.click', ({ id, checked }: { id: number; checked?: boolean }) => clicks.get(id)?.(!!checked))

export const menu = {
  /** The application menu (the menu bar on macOS). */
  set: (template: MenuItem[]) => void tell('menu.set', { template: plain(template) }),
}

/** The icon in the menu bar or the system tray. */
export const tray = {
  set: (options: { icon?: string; tooltip?: string; menu?: MenuItem[] }) => {
    if (options.icon) tell('tray.create', { icon: options.icon })
    if (options.tooltip) tell('tray.tooltip', { text: options.tooltip })
    if (options.menu) tell('tray.menu', { template: plain(options.menu) })
  },
}
