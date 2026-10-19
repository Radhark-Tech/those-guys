// Builds the macOS widgets (resources/widgets) into out/widgets: the extension, TGWidgets.appex, which the bundle puts in
// Contents/PlugIns, and libtgwidgets.dylib, which the app loads to tell WidgetKit to redraw. Skipped when up to date.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'

const dir = 'resources/widgets'
const out = 'out/widgets'
const appex = `${out}/TGWidgets.appex`
const lib = `${out}/libtgwidgets.dylib`
const version = JSON.parse(readFileSync('package.json', 'utf8')).version
const newest = Math.max(...['Widgets.swift', 'Reload.swift', 'Info.plist', 'Widgets.entitlements', '../../package.json'].map((f) => statSync(`${dir}/${f}`).mtimeMs))
if (process.platform !== 'darwin' || (existsSync(lib) && existsSync(`${appex}/Contents/MacOS/TGWidgets`) && statSync(lib).mtimeMs > newest)) process.exit(0)

const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })
// the release cert when this Mac has it (the app is signed with it too), else ad hoc
const identity = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }).includes('"Those guys Dev"') ? 'Those guys Dev' : '-'
const swiftc = (...args) => run('xcrun', ['swiftc', '-O', '-swift-version', '5', '-target', 'arm64-apple-macos14.0', ...args])

rmSync(appex, { recursive: true, force: true })
mkdirSync(`${appex}/Contents/MacOS`, { recursive: true })
// an extension starts in NSExtensionMain (as Xcode links it), which finds the @main bundle; Swift's own main traps
swiftc('-parse-as-library', '-application-extension', '-Xlinker', '-e', '-Xlinker', '_NSExtensionMain', '-framework', 'WidgetKit', '-framework', 'SwiftUI', `${dir}/Widgets.swift`, '-o', `${appex}/Contents/MacOS/TGWidgets`)
writeFileSync(`${appex}/Contents/Info.plist`, readFileSync(`${dir}/Info.plist`, 'utf8').replaceAll('VERSION', version))
run('codesign', ['-f', '-s', identity, '--entitlements', `${dir}/Widgets.entitlements`, appex])

swiftc('-emit-library', '-framework', 'WidgetKit', `${dir}/Reload.swift`, '-o', lib)
run('codesign', ['-f', '-s', identity, lib])
