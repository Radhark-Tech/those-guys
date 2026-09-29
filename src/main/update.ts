import { app, dialog, shell } from 'electron'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const REPO = 'Radhark-Tech/those-guys'

/** true when tag `b` (e.g. "v0.2.0") is a newer version than `a` */
export function isNewer(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/^v/, '').split(/[.-]/).map(Number)
  const [x, y] = [n(a), n(b)]
  for (let i = 0; i < 3; i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) > (x[i] || 0)
  return false
}

// ponytail: goes through the user's `gh` login since the repo is private; no gh or no login = no prompt.
// A silent in-place update needs a signed build + electron-updater.
export async function checkForUpdate(): Promise<void> {
  if (!app.isPackaged) return
  try {
    const { stdout } = await promisify(execFile)('gh', ['api', `repos/${REPO}/releases/latest`, '--jq', '[.tag_name, .html_url] | @tsv'], { timeout: 15000 })
    const [tag, url] = stdout.trim().split('\t')
    if (!tag || !isNewer(app.getVersion(), tag)) return
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: `Those guys ${tag.replace(/^v/, '')} is available`,
      detail: `You have ${app.getVersion()}. Download the new version from GitHub?`,
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) void shell.openExternal(url)
  } catch {}
}
