// The license texts of everything a build ships, in one file inside the app: out/THIRD-PARTY-LICENSES.txt. Read from
// what's installed (node_modules, the cargo registry), so it always matches the build. `dist` and `dist:mac` run it.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (...p) => readFileSync(join(root, ...p), 'utf8').trim()
const texts = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && /^(licen[cs]e|copying|notice|copyright|unlicense|third.?party)/i.test(f.name) && !/\.(js|ts|json|rs)$/i.test(f.name))
    .map((f) => readFileSync(join(dir, f.name), 'utf8').replace(/\r\n/g, '\n').trim())
    .filter(Boolean)

/** Runtime npm packages, from package.json's dependencies down, each resolved as Node would from the one that needs it. */
export function npmPackages(base = root) {
  const found = new Map()
  const walk = (from, name) => {
    let dir = from
    while (!existsSync(join(dir, 'node_modules', name, 'package.json'))) {
      if (dir === dirname(dir) || dir === base.replace(/[\\/]$/, '')) return // an optional package for another platform
      dir = dirname(dir)
    }
    const at = join(dir, 'node_modules', name)
    if (found.has(at)) return
    const pkg = JSON.parse(readFileSync(join(at, 'package.json'), 'utf8'))
    // Anthropic's own `claude` for each platform: the SDK's optional binary, never in a build
    if (/^@anthropic-ai\/claude-agent-sdk-/.test(name)) return
    const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? 'see its text')
    found.set(at, { name: pkg.name, version: pkg.version, license, url: pkg.repository?.url ?? pkg.repository ?? pkg.homepage ?? '', texts: texts(at) })
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) walk(at, dep)
  }
  const top = base.replace(/[\\/]$/, '')
  for (const name of Object.keys(JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')).dependencies)) walk(top, name)
  return [...found.values()]
}

/** Crates linked into the shell for this platform: normal dependencies only, no build or test ones. */
function crates() {
  const host = /host: (.+)/.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))[1].trim()
  const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--filter-platform', host, '--manifest-path', join(root, 'src-tauri/Cargo.toml')], { encoding: 'utf8', maxBuffer: 1 << 28 }))
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]))
  const seen = new Set()
  const queue = [meta.resolve.root]
  while (queue.length) {
    const id = queue.pop()
    if (seen.has(id)) continue
    seen.add(id)
    for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null)) queue.push(d.pkg)
  }
  return meta.packages
    .filter((p) => seen.has(p.id) && p.id !== meta.resolve.root)
    .map((p) => ({ name: p.name, version: p.version, license: p.license ?? 'see its text', url: p.repository ?? '', authors: p.authors, texts: texts(dirname(p.manifest_path)) }))
}

/** One block per distinct text, headed by every package under it: hundreds of packages share a few licenses. */
export function render(list) {
  const groups = new Map()
  for (const p of list) for (const text of p.texts.length ? p.texts : ['']) groups.set(text, [...(groups.get(text) ?? []), p])
  const line = '-'.repeat(100)
  const by = (p) => (p.texts.length ? '' : p.authors?.length ? `, by ${p.authors.join(', ')}` : '')
  return [...groups]
    .map(([text, ps]) => {
      const head = ps.map((p) => `${p.name} ${p.version} (${p.license})${by(p)}${p.url ? ` ${p.url}` : ''}`).sort().join('\n')
      return `${line}\n${head}\n${line}\n\n${text || 'These packages ship no license file: the texts are at the end of this file.'}`
    })
    .sort()
    .join('\n\n')
}

if (import.meta.main) {
  const npm = npmPackages()
  const rust = crates()
  const own = ['src/assets/FiraCode-LICENSE.txt', 'src/assets/JetBrainsMono-LICENSE.txt', 'src/code/grammars/HASHICORP-LICENSE', 'src/code/grammars/TAPLO-LICENSE.md']
  const out = [
    read('NOTICE'),
    read('LICENSE'),
    ...own.map((f) => `${f}\n\n${read(f)}`),
    'Bun runs the app\'s backend: https://github.com/oven-sh/bun. Bun is MIT licensed and statically links JavaScriptCore and WebKit (LGPL-2) and other libraries, listed with their licenses at https://bun.com/docs/project/licensing',
    `npm packages\n\n${render(npm)}`,
    `Rust crates\n\n${render(rust)}`,
    read('scripts/license-texts.txt'),
  ].join(`\n\n${'='.repeat(100)}\n\n`)
  mkdirSync(join(root, 'out'), { recursive: true })
  writeFileSync(join(root, 'out/THIRD-PARTY-LICENSES.txt'), out + '\n')
  const bare = [...npm, ...rust].filter((p) => !p.texts.length)
  console.log(`licenses: ${npm.length} npm packages, ${rust.length} crates (${bare.length} without a license file), ${(out.length / 1e6).toFixed(1)} MB`)
}
