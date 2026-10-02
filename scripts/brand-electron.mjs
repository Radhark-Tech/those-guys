// Dev runs inside the stock Electron.app, so the dock/menu read its name. The Dock uses the bundle's folder name,
// so rename Electron.app itself (and point electron's path.txt at it), then make macOS re-read it.
import { execFileSync } from 'node:child_process'
import { copyFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

if (process.platform !== 'darwin') process.exit(0) // Windows dev keeps Electron's own name
const NAME = 'Those guys'
const pkg = dirname(createRequire(import.meta.url).resolve('electron/package.json'))
const app = resolve(pkg, 'dist', `${NAME}.app`)
const cur = readdirSync(resolve(pkg, 'dist')).find((f) => f.endsWith('.app')) // Electron.app, or an earlier name
if (cur !== `${NAME}.app`) renameSync(resolve(pkg, 'dist', cur), app)
writeFileSync(resolve(pkg, 'path.txt'), `${NAME}.app/Contents/MacOS/Electron`)
for (const k of ['CFBundleName', 'CFBundleDisplayName']) execFileSync('plutil', ['-replace', k, '-string', NAME, `${app}/Contents/Info.plist`])
// Notifications show the bundle's icon, cached per bundle id: our icon, under our own id so macOS doesn't reuse Electron's.
copyFileSync(resolve(import.meta.dirname, '../resources/icon.icns'), `${app}/Contents/Resources/electron.icns`)
execFileSync('plutil', ['-replace', 'CFBundleIdentifier', '-string', 'com.thoseguys.app', `${app}/Contents/Info.plist`])
// Editing Info.plist breaks Electron's signature, and macOS silently drops notifications from a badly signed app: re-sign.
// With the release cert, Keychain's "Always Allow" (safeStorage, e.g. the Slack token) survives reinstalls; an ad hoc
// signature pins it to this exact build, so every pnpm install re-prompts for the login password. No cert: ad hoc.
const certs = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning']).toString()
execFileSync('codesign', ['--force', '--deep', '--sign', certs.includes('"Those guys Dev"') ? 'Those guys Dev' : '-', app])
execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', app])
