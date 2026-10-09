// Compiles the sidecar (src/sidecar/main.ts: the app's old main process on bun, `electron` served by the shim) into one
// executable named the way Tauri's `externalBin` wants it: binaries/those-guys-sidecar-<target triple>.
// Usage: bun scripts/build-sidecar.mjs [--target aarch64-apple-darwin|x86_64-apple-darwin|x86_64-pc-windows-msvc|…]
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const args = process.argv.slice(2)
const hostTriple = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/host: (\S+)/)?.[1]
const target = args.includes('--target') ? args[args.indexOf('--target') + 1] : process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple
const bunTarget = {
  'aarch64-apple-darwin': 'bun-darwin-arm64',
  'x86_64-apple-darwin': 'bun-darwin-x64',
  'x86_64-pc-windows-msvc': 'bun-windows-x64',
  'x86_64-unknown-linux-gnu': 'bun-linux-x64',
  'aarch64-unknown-linux-gnu': 'bun-linux-arm64',
}[target]
if (!bunTarget) throw new Error(`no bun target for ${target}`)

const out = join(root, 'src-tauri/binaries', `those-guys-sidecar-${target}${target.includes('windows') ? '.exe' : ''}`)
mkdirSync(join(root, 'src-tauri/binaries'), { recursive: true })

// What electron-vite inlined into the main bundle (the Google sign-in's client id and secret, from .env) goes in here.
const env = { ...process.env }
try {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split('\n')) {
    const m = /^\s*(MAIN_VITE_[A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '')
  }
} catch { /* no .env: the Google sign-in is simply off, as before */ }
const define = ['MAIN_VITE_GOOGLE_CLIENT_ID', 'MAIN_VITE_GOOGLE_CLIENT_SECRET'].flatMap((name) => (env[name] ? ['--define', `import.meta.env.${name}=${JSON.stringify(env[name])}`] : []))

execFileSync('bun', ['build', '--compile', `--target=${bunTarget}`, '--minify', ...define, join(root, 'src/sidecar/main.ts'), '--outfile', out], { stdio: 'inherit', cwd: root })
console.log(out)
