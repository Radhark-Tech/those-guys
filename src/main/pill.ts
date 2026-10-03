import { BrowserWindow, screen } from 'electron'
import { appWindow } from './chats'
import { t } from '../shared/i18n'

/**
 * The floating meeting pill: while a meeting records and the app isn't in front, a small always-on-top capsule at
 * the screen edge (every Space, over full-screen apps) with the mic and live level bars. The mic opens the meeting;
 * the rest drags it. A data: page without preload or IPC: main draws the bars, a title change carries the click.
 */
const W = 48
const H = 104
const page = () => `<!doctype html><title>pill</title><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;-webkit-user-select:none;cursor:default}
#p{position:absolute;inset:4px;border-radius:20px;background:#1d1e2b;border:1px solid #3a3b52;box-shadow:0 4px 14px rgba(0,0,0,.35);
  display:flex;flex-direction:column;align-items:center;justify-content:space-between;padding:9px 0 13px;box-sizing:border-box;-webkit-app-region:drag}
#o{-webkit-app-region:no-drag;width:30px;height:30px;border-radius:50%;display:grid;place-items:center;border:0;background:none;padding:0}
#o:hover{background:#2e2f45}
svg{width:18px;height:18px;fill:none;stroke:#F1EFFA;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
#b{display:flex;gap:3px;align-items:center;height:24px}
#b i{display:block;width:4px;height:4px;border-radius:2px;background:#4ADE80;transition:height .12s linear}
</style><div id=p><button id=o title="${t('Open the meeting')}"><svg viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8"/></svg></button><div id=b title="${t('Me · both · Them')}"><i></i><i></i><i></i></div></div>
<script>
o.onclick = () => (document.title = 'open ' + Date.now())
const bar = (v) => Math.round(4 + Math.min(1, Math.sqrt(v)) * 20) + 'px'
window.lv = (me, them) => { const [a, b, c] = document.querySelectorAll('#b i'); a.style.height = bar(me); b.style.height = bar(Math.max(me, them)); c.style.height = bar(them) }
</script>`

let pill: BrowserWindow | null = null
let on = false
let open = () => {}

/** Shown while recording, unless the app's own window is in front. */
function sync() {
  if (!pill || pill.isDestroyed()) return
  const app = appWindow()
  if (on && !(app?.isFocused() && app.isVisible())) pill.showInactive()
  else pill.hide()
}

function create() {
  const wa = screen.getPrimaryDisplay().workArea
  pill = new BrowserWindow({
    type: 'panel', width: W, height: H, x: wa.x + wa.width - W - 12, y: Math.round(wa.y + wa.height / 2 - H / 2),
    frame: false, transparent: true, hasShadow: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, alwaysOnTop: true, show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  })
  pill.setAlwaysOnTop(true, 'floating')
  pill.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  pill.webContents.on('page-title-updated', (_e, t) => t.startsWith('open ') && open())
  pill.webContents.on('will-navigate', (e) => e.preventDefault())
  pill.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  void pill.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page()))
  const app = appWindow()
  for (const ev of ['focus', 'blur', 'show', 'hide', 'minimize', 'restore'] as const) app?.on(ev as any, sync)
  pill.on('closed', () => (pill = null))
}

export function pillOn(onOpen: () => void) {
  open = onOpen
  on = true
  if (!pill) create()
  sync()
}

/** `destroy` on quit, so the pill never keeps the app alive. */
export function pillOff(destroy = false) {
  on = false
  if (destroy) pill?.destroy()
  else sync()
}

export function pillLevel(me: number, them: number) {
  if (!on || !pill?.isVisible() || !Number.isFinite(me + them)) return
  void pill.webContents.executeJavaScript(`lv(${me}, ${them})`).catch(() => {})
}
