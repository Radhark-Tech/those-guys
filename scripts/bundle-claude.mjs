// The Claude Agent SDK runs a native `claude`, which ships as a platform package next to the SDK. The compiled sidecar has
// no node_modules, so the binary goes in as an app resource (out/claude → Resources/claude), where agents/claude.ts looks.
import { chmodSync, cpSync, mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { sign } from './sign.mjs'

const exe = process.platform === 'win32' ? 'claude.exe' : 'claude'
const from = createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/${exe}`)
rmSync('out/claude', { recursive: true, force: true })
mkdirSync('out/claude', { recursive: true })
cpSync(from, `out/claude/${exe}`)
if (process.platform !== 'win32') chmodSync(`out/claude/${exe}`, 0o755)
if (process.platform === 'darwin') sign(`out/claude/${exe}`, 'src-tauri/Entitlements.plist')
console.log(`out/claude/${exe}`)
