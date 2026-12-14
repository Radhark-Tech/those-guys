// Builds the meeting helper into out/meetingd. On macOS the Swift one (macOS 26 + Xcode), skipped when the build is newer
// than its source; on Windows the Rust one in resources/meetingd-win (cmake and MSVC). `--windows`: only the Windows one
// (`dist`, which the Mac CI runner also runs without Xcode 26).
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { sign } from './sign.mjs'

const run = (cmd, args, env) => execFileSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } })
if (process.platform === 'win32') {
  // GGML_NATIVE off: whisper.cpp for any AVX2 CPU, not just the build machine's. The cmake crate replaces the Release
  // flags with cc's, which leave out /O2: unoptimized, whisper ran ~9x slower and meetings lost what it hadn't transcribed.
  // cc's flags still reach CMAKE_<LANG>_FLAGS, so Release only needs the optimization back
  const opt = '/O2 /Ob2 /DNDEBUG'
  run('cargo', ['build', '--release', '--manifest-path', 'resources/meetingd-win/Cargo.toml'], { GGML_NATIVE: 'OFF', CMAKE_C_FLAGS_RELEASE: opt, CMAKE_CXX_FLAGS_RELEASE: opt })
  mkdirSync('out/meetingd', { recursive: true })
  copyFileSync('resources/meetingd-win/target/release/meetingd.exe', 'out/meetingd/meetingd.exe')
  process.exit(0)
}
if (process.platform === 'darwin' && !process.argv.includes('--windows')) run(process.execPath, ['scripts/bundle-whisper.mjs'])
const src = 'resources/meetingd/main.swift'
const out = 'out/meetingd/meetingd'
if (process.platform !== 'darwin' || process.argv.includes('--windows') || (existsSync(out) && statSync(out).mtimeMs > statSync(src).mtimeMs)) process.exit(0)
mkdirSync('out/meetingd', { recursive: true })
run('swiftc', ['-O', '-target', 'arm64-apple-macos26.0', '-framework', 'Speech', '-framework', 'AVFoundation', '-framework', 'CoreAudio', '-framework', 'ScreenCaptureKit', '-framework', 'Vision', '-framework', 'NaturalLanguage',
  '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', 'resources/meetingd/Info.plist', '-o', out, src])
sign(out, 'src-tauri/Entitlements.plist')
