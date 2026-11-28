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

// Windows: the shell runs the installer once the app has quit (lib.rs; the quit dialog can still cancel, it then runs on the
// next quit). A process started from here doesn't do: the hidden PowerShell that waited for the quit never ran the installer.
// /P shows only a progress bar, /R relaunches, /UPDATE is what Tauri's own updater passes.
async function installWin(tag: string): Promise<void> {
  // the downloads of earlier updates (~130 MB each), run or not
  for (const d of await readdir(tmpdir())) if (d.startsWith('those-guys-update-')) await rm(join(tmpdir(), d), { recursive: true, force: true }).catch(() => {})
  const dir = await mkdtemp(join(tmpdir(), 'those-guys-update-'))
  await run('gh', ['release', 'download', tag, '-R', REPO, '-p', GLOB, '-D', dir], { timeout: 600000 })
  const exe = (await readdir(dir)).find((f) => f.endsWith('.exe'))
  if (!exe) throw new Error(t('no Windows installer in release {tag}', { tag }))
  await app.installOnExit(join(dir, exe))
  app.quit()
}

const exists = (p: string) => access(p).then(() => true, () => false)
/** Whether a bundle is whole and signed as shipped: macOS empties old temp files in place, which leaves a staged copy missing parts. */
const intact = (bundle: string) => run('codesign', ['--verify', '--deep', '--strict', bundle], { timeout: 120000 }).then(() => true, () => false)
// Pulls the release DMG with `gh` (no quarantine flag, so no Gatekeeper prompt) and copies the app out, ahead of
// asking: Install then only swaps it in. One folder per release, so a copy staged before a restart is used again.
async function prepare(tag: string): Promise<string> {
  const dir = join(tmpdir(), `those-guys-update-${tag}`)
  const next = join(dir, 'next.app')
  if ((await exists(next)) && (await intact(next))) return next // renamed into place only once complete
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
  if (!(await intact(`${next}.part`))) throw new Error(t('The downloaded app is damaged. Try again, or download it from GitHub.'))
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

/**
 * The macOS swap, run detached with: the installed bundle ($1), the staged one ($2), the log ($3), the app's pid to wait
 * for ($4), whether to relaunch ($5, 0 in tests) and how long to wait for what's left ($6, 30 s). It waits for the app to quit (the shell; the quit dialog can still cancel,
 * the swap then happens on the next quit), then for everything still running from the bundle: the sidecar is killed on quit,
 * not what it started, so an agent's claude (Resources/claude), meetingd or a language server can still be going. 30 s, then
 * they're stopped: moving the bundle away under them crashed them. Not the widget extension (PlugIns/): WidgetKit keeps it
 * running, so waiting on it held every update 30 s, long enough to reopen the old app (then killed); it's stopped after the
 * swap and WidgetKit starts the new one. It swaps only a staged copy that's whole and signed,
 * moves the old bundle aside first and puts it back if the new one can't take its place, and writes each step to the log.
 * Launch Services then forgets the staged copy and re-reads the installed one: a copy of another version known to it keeps
 * WidgetKit from redrawing the widgets.
 */
export const SWAP = `P=$1 N=$2 LOG=$3
log() { printf '%s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG"; }
while kill -0 "$4" 2>/dev/null; do sleep 0.2; done
log "the app quit: updating $P"
PAT="$(printf '%s' "$P" | sed 's/[][\\.*^$+?(){}|]/\\\\&/g')/Contents/"
left() { pgrep -lf -- "$PAT" | grep -vF -- "$P/Contents/PlugIns/"; }
end=$(($(date +%s) + \${6:-30}))
while left >/dev/null && [ "$(date +%s)" -lt "$end" ]; do sleep 0.3; done
if left >/dev/null; then log "still running after \${6:-30} s, stopped: $(left | tr '\\n' ' ')"; left | cut -d' ' -f1 | xargs kill -9; sleep 1; fi
if ! codesign --verify --deep --strict "$N" >>"$LOG" 2>&1; then
  log "the new copy is damaged: kept the installed app"; rm -rf "$N"
elif mv "$P" "$N.old"; then
  if mv "$N" "$P"; then log "updated"; rm -rf "$N.old"; pkill -f -- "\${PAT}PlugIns/"; else log "couldn't put the new copy in place: the installed app is back"; mv "$N.old" "$P"; fi
else log "couldn't move the installed app aside: kept it"; fi
[ "$5" = 0 ] && exit 0
LS=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
"$LS" -u "$N"; "$LS" -f "$P"; open "$P"`

// Swaps the staged app over the running bundle once this process exits, then relaunches.
// Permissions survive only if every build is signed with the same certificate (build.mac.identity).
async function install(tag: string): Promise<void> {
  const current = resolve(process.execPath, '../../..') // …/Those guys.app/Contents/MacOS/Those guys
  // the swap runs after quit with nobody to tell: an app run from the dmg or a folder it can't write to fails here instead
  const movable = !current.startsWith('/Volumes/') && !current.includes('/AppTranslocation/') && (await access(dirname(current), constants.W_OK).then(() => true, () => false))
  if (!movable) throw new Error(t('Move Those guys to Applications (or a folder you can write to) and try again.'))
  const next = await stage(tag)
  await mkdir(app.path('logs'), { recursive: true })
  spawn('/bin/sh', ['-c', SWAP, 'sh', current, next, join(app.path('logs'), 'update.log'), String(process.ppid), '1'], { detached: true, stdio: 'ignore' }).unref()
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
export async function whatsNew(asked = false): Promise<Release[]> {
  const { seenVersion, onboard } = getPrefs()
  const cur = app.version
  if (!asked) {
    if (!app.packaged || seenVersion === cur) return []
    if (onboard !== 'done') return (setPrefs({ seenVersion: cur }), [])
  }
  try {
    const { stdout } = await run('gh', ['api', `repos/${REPO}/releases`, '--jq', '[.[] | select((.draft | not) and (.body // "") != "") | {tag: .tag_name, notes: .body}]'], { timeout: 15000 })
    // /release-notes: this version's and the four before it
    if (asked) return (JSON.parse(stdout) as Release[]).filter(({ tag }) => !isNewer(cur, tag)).slice(0, 5)
    setPrefs({ seenVersion: cur })
    return releasesSince(JSON.parse(stdout), seenVersion, cur)
  } catch {
    return [] // offline or no gh login: asks again next launch
  }
}
