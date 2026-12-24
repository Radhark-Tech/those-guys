// Signs a Mach-O the way notarization wants (hardened runtime + timestamp) with the Developer ID cert when this Mac has it,
// else the local "Those guys Dev" cert, else ad hoc.
import { execFileSync } from 'node:child_process'

// imported on every OS, and `security` is macOS-only
const found = process.platform === 'darwin' ? execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }) : ''
const developerId = found.match(/"(Developer ID Application: [^"]+)"/)?.[1]
export const identity = developerId ?? (found.includes('"Those guys Dev"') ? 'Those guys Dev' : '-')

export const sign = (path, entitlements) =>
  execFileSync('codesign', ['-f', '-s', identity, ...(developerId ? ['--options', 'runtime', '--timestamp'] : []), ...(entitlements ? ['--entitlements', entitlements] : []), path], { stdio: 'inherit' })

// run directly: the Tauri config that signs the app with the same identity (dist:mac passes it to `tauri build --config`)
if (import.meta.main) console.log(JSON.stringify({ bundle: { macOS: { signingIdentity: identity } } }))
