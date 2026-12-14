// Build a CPU-only helper. No Homebrew dylibs or GPU drivers on the user's Mac.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { sign } from './sign.mjs'

const version = '1.9.5'
const sha = 'ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720'
const root = `out/whisper-${version}`
const src = `${root}/whisper.cpp-${version}`
const cli = 'out/meetingd/whisper-cli'
const license = 'out/meetingd/whisper-LICENSE.txt'
const key = createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex')
const stamp = `${root}/built`
if (existsSync(cli) && existsSync(license) && existsSync(stamp) && readFileSync(stamp, 'utf8') === key) process.exit(0)
const run = (bin, args) => execFileSync(bin, args, { stdio: 'inherit' })
const cmake = (...args) => Bun.which('cmake') ? run('cmake', args) : run('uv', ['tool', 'run', '--from', 'cmake==3.31.6', 'cmake', ...args])
mkdirSync(root, { recursive: true })
mkdirSync('out/meetingd', { recursive: true })
const archive = `${root}/source.tar.gz`
if (!existsSync(archive)) run('curl', ['-fsSL', '--retry', '3', '-o', archive, `https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v${version}`])
if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== sha) throw new Error('Whisper source checksum mismatch')
run('tar', ['-xzf', archive, '-C', root])
cmake('-S', src, '-B', `${root}/build`, '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_OSX_ARCHITECTURES=arm64',
  '-DCMAKE_OSX_DEPLOYMENT_TARGET=26.0', '-DBUILD_SHARED_LIBS=OFF', '-DGGML_NATIVE=OFF', '-DGGML_METAL=OFF',
  '-DGGML_OPENMP=OFF', '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_SERVER=OFF')
cmake('--build', `${root}/build`, '--target', 'whisper-cli', '--parallel', '6')
copyFileSync(`${root}/build/bin/whisper-cli`, cli)
copyFileSync(`${src}/LICENSE`, license)
const deps = execFileSync('otool', ['-L', cli], { encoding: 'utf8' }).trim().split('\n').slice(1)
if (deps.some(d => !/^\s+\/(usr\/lib|System\/Library)\//.test(d))) throw new Error(`Non-system dependency: ${deps.join('\n')}`)
sign(cli)
writeFileSync(stamp, key)
