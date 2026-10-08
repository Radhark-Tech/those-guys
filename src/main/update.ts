import { app, dialog, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { getPrefs, setPrefs } from './look'
import { t } from '../shared/i18n'

const REPO = 'Radhark-Tech/those-guys'

/** true when tag `b` (e.g. "v0.2.0") is a newer version than `a` */
export function isNewer(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/^v/, '').split(/[.-]/).map(Number)
  const [x, y] = [n(a), n(b)]
  for (let i = 0; i < 3; i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) > (x[i] || 0)
  return false
}

const run = promisify(execFile)
const isWin = process.platform === 'win32'
/** This platform's download in a release: the dmg, or the Windows installer (uploaded by CI a few minutes after). */
const ASSET = isWin ? '.exe' : '.dmg'

// Windows: the installer waits for us to quit (the quit dialog can still cancel; it then runs on the next quit),
// replaces the app and starts it again.
async function installWin(tag: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'those-guys-update-'))
  await run('gh', ['release', 'download', tag, '-R', REPO, '-p', '*.exe', '-D', dir], { timeout: 600000 })
  const exe = (await readdir(dir)).find((f) => f.endsWith('.exe'))
  if (!exe) throw new Error(t('no Windows installer in release {tag}', { tag }))
  const ps = `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue; Start-Process -FilePath '${join(dir, exe).replace(/'/g, "''")}'`
  spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  app.quit()
}

// Pulls the release DMG with `gh` (no quarantine flag, so no Gatekeeper prompt), copies the app out,
// and swaps it over the running bundle once this process exits, then relaunches.
// Permissions survive only if every build is signed with the same certificate (build.mac.identity).
async function install(tag: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'those-guys-update-'))
  await run('gh', ['release', 'download', tag, '-R', REPO, '-p', '*.dmg', '-D', dir], { timeout: 600000 })
  const dmg = (await readdir(dir)).find((f) => f.endsWith('.dmg'))
  if (!dmg) throw new Error(t('no .dmg in release {tag}', { tag }))
  const mnt = join(dir, 'mnt')
  const next = join(dir, 'next.app')
  await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mnt, join(dir, dmg)])
  try {
    const bundle = (await readdir(mnt)).find((f) => f.endsWith('.app'))
    if (!bundle) throw new Error(t('no .app in the dmg'))
    await run('ditto', [join(mnt, bundle), next])
  } finally {
    await run('hdiutil', ['detach', mnt, '-force']).catch(() => {})
  }
  const current = resolve(process.execPath, '../../..') // …/Those guys.app/Contents/MacOS/Those guys
  // Waits for us to quit (the quit dialog can still cancel; the swap then happens on the next quit).
  // Moves the old bundle aside first and puts it back if the new one can't take its place.
  const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done
mv "$1" "$2.old" && { mv "$2" "$1" || mv "$2.old" "$1"; }; rm -rf "$2.old"; open "$1"`
  spawn('/bin/sh', ['-c', script, 'sh', current, next], { detached: true, stdio: 'ignore' }).unref()
  app.quit()
}

let offered = '' // the release already offered this run: Later means until the next launch or a newer release
// ponytail: goes through the user's `gh` login since the repo is private; no gh or no login = no prompt.
/** At launch and hourly while open (index.ts). */
export async function checkForUpdate(): Promise<void> {
  if (!app.isPackaged) return
  try {
    const { stdout } = await run('gh', ['api', `repos/${REPO}/releases/latest`, '--jq', '[.tag_name, .html_url, ([.assets[].name] | join("/"))] | @tsv'], { timeout: 15000 })
    const [tag, url, assets = ''] = stdout.trim().split('\t')
    if (!tag || tag === offered || !isNewer(app.getVersion(), tag) || !assets.split('/').some((a) => a.endsWith(ASSET))) return
    offered = tag
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: t('Those guys {version} is available', { version: tag.replace(/^v/, '') }),
      detail: t('You have {version}. Install it and restart?', { version: app.getVersion() }),
      buttons: [t('Install and restart'), t('Later'), t('Open on GitHub')],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 2) return void shell.openExternal(url)
    if (response !== 0) return
    await (isWin ? installWin : install)(tag).catch((err) => {
      dialog.showMessageBox({ type: 'error', message: t('Update failed'), detail: String(err?.message ?? err), buttons: [t('Open on GitHub'), 'OK'] })
        .then(({ response }) => { if (response === 0) void shell.openExternal(url) })
    })
  } catch {}
}

export interface Release { tag: string; notes: string }

/** Releases after `seen` up to `cur`, as listed (newest first); no `seen` (updated from before this existed) = just `cur`'s. */
export const releasesSince = (all: Release[], seen: string | undefined, cur: string) =>
  all.filter(({ tag }) => !isNewer(cur, tag) && (seen ? isNewer(seen, tag) : !isNewer(tag, cur)))

/** Release notes since the version the user ran last, once per update. A fresh install records its version and shows none. */
export async function whatsNew(): Promise<Release[]> {
  if (!app.isPackaged) return []
  const { seenVersion, onboard } = getPrefs()
  const cur = app.getVersion()
  if (seenVersion === cur) return []
  if (onboard !== 'done') return (setPrefs({ seenVersion: cur }), [])
  try {
    const { stdout } = await run('gh', ['api', `repos/${REPO}/releases`, '--jq', '[.[] | select((.draft | not) and (.body // "") != "") | {tag: .tag_name, notes: .body}]'], { timeout: 15000 })
    setPrefs({ seenVersion: cur })
    return releasesSince(JSON.parse(stdout), seenVersion, cur)
  } catch {
    return [] // offline or no gh login: asks again next launch
  }
}
