import { app, desktop, dialog } from '../sidecar/host'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { access, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { getPrefs, setPrefs } from './look'
import { t } from '../shared/i18n'
import type { Release } from '../shared/contracts'
export type { Release } from '../shared/contracts'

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
/**
 * This platform's download in a release: `Those guys_0.27.0_aarch64.dmg`, or the Windows installer
 * `Those guys_0.27.0_x64-setup.exe` (uploaded by CI a few minutes after). Releases named any other way (older builds
 * of the app, other architectures) are not offered: an update must be of the kind of build that is running.
 */
export const releaseAsset = (name: string, platform = process.platform, arch = process.arch) =>
  platform === 'win32' ? /_x64-setup\.exe$/.test(name) : new RegExp(`_${arch === 'arm64' ? 'aarch64' : 'x64'}\\.dmg$`).test(name)
const GLOB = isWin ? '*_x64-setup.exe' : `*_${process.arch === 'arm64' ? 'aarch64' : 'x64'}.dmg`

// Windows: the installer waits for us to quit (the quit dialog can still cancel; it then runs on the next quit),
// replaces the app and starts it again: /P shows only a progress bar, /R relaunches, /UPDATE is what Tauri's own updater passes.
async function installWin(tag: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'those-guys-update-'))
  await run('gh', ['release', 'download', tag, '-R', REPO, '-p', GLOB, '-D', dir], { timeout: 600000 })
  const exe = (await readdir(dir)).find((f) => f.endsWith('.exe'))
  if (!exe) throw new Error(t('no Windows installer in release {tag}', { tag }))
  const q = (p: string) => `'${p.replace(/'/g, "''")}'`
  // Waits for the shell, then for every process running from the install folder (this sidecar, meetingd…): the installer
  // can't replace a file in use, and it skips those silently, leaving a half-updated app. Whatever is left after 30 s is stopped.
  // The installer's exit code goes to update.log next to the download, which stays when it fails.
  const root = dirname(process.execPath)
  const log = join(dir, 'update.log')
  const ps = [
    `$ErrorActionPreference = 'Continue'`,
    `Wait-Process -Id ${process.ppid} -ErrorAction SilentlyContinue`, // no time limit: a quit cancelled in its dialog keeps the app, and the update waits for the next quit
    `$root = ${q(root + '\\')}`,
    `$left = { Get-Process | Where-Object { $_.Id -ne $PID -and $_.Path -and $_.Path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) } }`,
    `$until = (Get-Date).AddSeconds(30)`,
    `while ((& $left) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 300 }`,
    `& $left | Stop-Process -Force -ErrorAction SilentlyContinue`,
    `Start-Sleep -Seconds 1`,
    `$p = Start-Process -FilePath ${q(join(dir, exe))} -ArgumentList '/P','/R','/UPDATE' -Wait -PassThru`,
    `"installer exit code $($p.ExitCode)" | Out-File -LiteralPath ${q(log)}`,
    `if ($p.ExitCode -eq 0) { Remove-Item -LiteralPath ${q(dir)} -Recurse -Force }`,
  ].join('; ')
  spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  app.quit()
}

const exists = (p: string) => access(p).then(() => true, () => false)
// Pulls the release DMG with `gh` (no quarantine flag, so no Gatekeeper prompt) and copies the app out, ahead of
// asking: Install then only swaps it in. One folder per release, so a copy staged before a restart is used again.
async function prepare(tag: string): Promise<string> {
  const dir = join(tmpdir(), `those-guys-update-${tag}`)
  const next = join(dir, 'next.app')
  if (await exists(next)) return next // renamed into place only once complete
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  await run('gh', ['release', 'download', tag, '-R', REPO, '-p', GLOB, '-D', dir], { timeout: 600000 })
  const dmg = (await readdir(dir)).find((f) => f.endsWith('.dmg'))
  if (!dmg) throw new Error(t('no .dmg in release {tag}', { tag }))
  const mnt = join(dir, 'mnt')
  await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mnt, join(dir, dmg)])
  try {
    const bundle = (await readdir(mnt)).find((f) => f.endsWith('.app'))
    if (!bundle) throw new Error(t('no .app in the dmg'))
    await run('ditto', [join(mnt, bundle), `${next}.part`])
  } finally {
    await run('hdiutil', ['detach', mnt, '-force']).catch(() => {})
  }
  await rename(`${next}.part`, next)
  await rm(join(dir, dmg), { force: true })
  return next
}
const staged = new Map<string, Promise<string>>() // tag → its next.app, downloading or ready
function stage(tag: string): Promise<string> {
  let p = staged.get(tag)
  if (!p) {
    staged.set(tag, (p = prepare(tag)))
    p.catch(() => staged.delete(tag)) // the next check tries again
  }
  return p
}

// Swaps the staged app over the running bundle once this process exits, then relaunches.
// Permissions survive only if every build is signed with the same certificate (build.mac.identity).
async function install(tag: string): Promise<void> {
  const current = resolve(process.execPath, '../../..') // …/Those guys.app/Contents/MacOS/Those guys
  // the swap runs after quit with nobody to tell: an app run from the dmg or a folder it can't write to fails here instead
  const movable = !current.startsWith('/Volumes/') && !current.includes('/AppTranslocation/') && (await access(dirname(current), constants.W_OK).then(() => true, () => false))
  if (!movable) throw new Error(t('Move Those guys to Applications (or a folder you can write to) and try again.'))
  const next = await stage(tag)
  // Waits for the app to quit (the shell, our parent; the quit dialog can still cancel, the swap then happens on the next quit).
  // Moves the old bundle aside first and puts it back if the new one can't take its place. Launch Services then forgets the
  // staged copy and re-reads the installed one: a copy of another version known to it keeps WidgetKit from redrawing the widgets.
  const script = `while kill -0 ${process.ppid} 2>/dev/null; do sleep 0.2; done
LS=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
mv "$1" "$2.old" && { mv "$2" "$1" || mv "$2.old" "$1"; }; rm -rf "$2.old"; "$LS" -u "$2"; "$LS" -f "$1"; open "$1"`
  spawn('/bin/sh', ['-c', script, 'sh', current, next], { detached: true, stdio: 'ignore' }).unref()
  app.quit()
}

let installing = false // a download under way or staged for the next quit: another check must not start a second one
let offered = '' // the release already offered this run: Later means until the next launch or a newer release
// ponytail: goes through the user's `gh` login since the repo is private; no gh or no login = no prompt.
/** At launch and hourly while open (index.ts); `manual` (Check for Updates…) asks again and says when there's nothing new. */
export async function checkForUpdate(manual = false): Promise<void> {
  if (!app.packaged) return
  if (installing) {
    if (manual) void dialog.ask({ title: t('An update is on its way'), detail: t('It installs when Those guys quits.'), buttons: ['OK'] })
    return
  }
  try {
    const { stdout } = await run('gh', ['api', `repos/${REPO}/releases/latest`, '--jq', '[.tag_name, .html_url, ([.assets[].name] | join("/"))] | @tsv'], { timeout: 15000 })
    const [tag, url, assets = ''] = stdout.trim().split('\t')
    if (!tag || !isNewer(app.version, tag) || !assets.split('/').some((a) => releaseAsset(a))) {
      if (manual) void dialog.ask({ title: t("You're up to date"), detail: t('Those guys {version} is the latest version.', { version: app.version }), buttons: ['OK'] })
      return
    }
    if (tag === offered && !manual) return
    // ready before asking, so Install is just the swap; Check for Updates… asks right away, and Install waits for it
    if (!isWin && !manual) await stage(tag)
    if (tag === offered && !manual) return // another check asked while this one downloaded
    offered = tag
    const response = await dialog.ask({
      title: t('Those guys {version} is available', { version: tag.replace(/^v/, '') }),
      detail: t('You have {version}. Install it and restart?', { version: app.version }),
      // Later last: the dialog's third button is its cancel one, which is what closing the window answers
      buttons: [t('Install and restart'), t('Open on GitHub'), t('Later')],
      cancel: 2,
    })
    if (response === 1) return void desktop.open(url)
    if (response !== 0 || installing) return
    installing = true
    await (isWin ? installWin : install)(tag).catch((err) => {
      installing = false
      dialog.ask({ kind: 'error', title: t('Update failed'), detail: String(err?.message ?? err), buttons: [t('Open on GitHub'), 'OK'] })
        .then((response) => { if (response === 0) void desktop.open(url) })
    })
  } catch (err) {
    if (manual) void dialog.ask({ kind: 'error', title: t("Couldn't check for updates"), detail: String((err as Error)?.message ?? err), buttons: ['OK'] })
  }
}

/** Releases after `seen` up to `cur`, as listed (newest first); no `seen` (updated from before this existed) = just `cur`'s. */
export const releasesSince = (all: Release[], seen: string | undefined, cur: string) =>
  all.filter(({ tag }) => !isNewer(cur, tag) && (seen ? isNewer(seen, tag) : !isNewer(tag, cur)))

/** Release notes since the version the user ran last, once per update. A fresh install records its version and shows none. */
export async function whatsNew(): Promise<Release[]> {
  if (!app.packaged) return []
  const { seenVersion, onboard } = getPrefs()
  const cur = app.version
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
