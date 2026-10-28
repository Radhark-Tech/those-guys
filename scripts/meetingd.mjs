// Builds the Swift meeting helper into out/meetingd (macOS 26 + Xcode); skipped when the build is newer than its source.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { sign } from './sign.mjs'

const src = 'resources/meetingd/main.swift'
const out = 'out/meetingd/meetingd'
if (process.platform !== 'darwin' || (existsSync(out) && statSync(out).mtimeMs > statSync(src).mtimeMs)) process.exit(0)
mkdirSync('out/meetingd', { recursive: true })
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' })
run('swiftc', ['-O', '-target', 'arm64-apple-macos26.0', '-framework', 'Speech', '-framework', 'AVFoundation', '-framework', 'CoreAudio', '-framework', 'ScreenCaptureKit', '-framework', 'Vision', '-framework', 'NaturalLanguage',
  '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', 'resources/meetingd/Info.plist', '-o', out, src])
sign(out, 'src-tauri/Entitlements.plist')
