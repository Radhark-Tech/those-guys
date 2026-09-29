import { app, dialog, shell } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO = 'Radhark-Tech/those-guys'

/** true when tag `b` (e.g. "v0.2.0") is a newer version than `a` */
export function isNewer(a: string, b: string): boolean {
  const n = (v: string) => v.replace(/^v/, '').split(/[.-]/).map(Number)
  const [x, y] = [n(a), n(b)]
  for (let i = 0; i < 3; i++) if ((y[i] || 0) !== (x[i] || 0)) return (y[i] || 0) > (x[i] || 0)
  return false
}

const run = promisify(execFile)

// Pulls the release DMG with `gh` (no quarantine flag, so no Gatekeeper prompt), copies the app out,
// and swaps it over the running bundle once this process exits, then relaunches.
// Permissions survive only if every build is signed with the same certificate (build.mac.identity).
async function install(tag: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'those-guys-update-'))
  await run('gh', ['release', 'download', tag, '-R', REPO, '-p', '*.dmg', '-D', dir], { timeout: 600000 })
  const dmg = (await readdir(dir)).find((f) => f.endsWith('.dmg'))
  if (!dmg) throw new Error(`no .dmg in release ${tag}`)
  const mnt = join(dir, 'mnt')
  const next = join(dir, 'next.app')
  await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mnt, join(dir, dmg)])
  try {
    const bundle = (await readdir(mnt)).find((f) => f.endsWith('.app'))
    if (!bundle) throw new Error('no .app in the dmg')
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

// ponytail: goes through the user's `gh` login since the repo is private; no gh or no login = no prompt.
export async function checkForUpdate(): Promise<void> {
  if (!app.isPackaged) return
  try {
    const { stdout } = await promisify(execFile)('gh', ['api', `repos/${REPO}/releases/latest`, '--jq', '[.tag_name, .html_url] | @tsv'], { timeout: 15000 })
    const [tag, url] = stdout.trim().split('\t')
    if (!tag || !isNewer(app.getVersion(), tag)) return
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: `Those guys ${tag.replace(/^v/, '')} is available`,
      detail: `You have ${app.getVersion()}. Install it and restart?`,
      buttons: ['Install and restart', 'Later', 'Open on GitHub'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 2) return void shell.openExternal(url)
    if (response !== 0) return
    await install(tag).catch((err) => {
      dialog.showMessageBox({ type: 'error', message: 'Update failed', detail: String(err?.message ?? err), buttons: ['Open on GitHub', 'OK'] })
        .then(({ response }) => { if (response === 0) void shell.openExternal(url) })
    })
  } catch {}
}
