import { describe, expect, it, vi } from 'vitest'
vi.mock('../sidecar/host', () => ({}))
import { isNewer, releaseAsset, releasesSince } from './update'

describe('isNewer', () => {
  it('compares tags numerically', () => {
    expect(isNewer('0.1.0', 'v0.2.0')).toBe(true)
    expect(isNewer('0.9.0', 'v0.10.0')).toBe(true)
    expect(isNewer('0.1.0', 'v0.1.0')).toBe(false)
    expect(isNewer('1.0.0', 'v0.9.9')).toBe(false)
  })
})

describe('releasesSince', () => {
  const all = ['v0.7.0', 'v0.6.1', 'v0.6.0', 'v0.5.4'].map((tag) => ({ tag, notes: tag }))
  const tags = (seen: string | undefined, cur: string) => releasesSince(all, seen, cur).map((r) => r.tag)
  it('lists the versions after the last one seen, up to this one', () => {
    expect(tags('0.5.4', '0.6.1')).toEqual(['v0.6.1', 'v0.6.0'])
    expect(tags('0.6.1', '0.6.1')).toEqual([])
    expect(tags('0.7.0', '0.6.1')).toEqual([]) // downgraded
  })
  it('lists just this version when the last one seen is unknown', () => {
    expect(tags(undefined, '0.6.1')).toEqual(['v0.6.1'])
  })
})

describe('releaseAsset', () => {
  it('takes only this platform’s downloads named the way this build is, never an older release’s, so an update is of the kind that is running', () => {
    expect(releaseAsset('Those guys_0.27.0_aarch64.dmg', 'darwin', 'arm64')).toBe(true)
    expect(releaseAsset('Those guys_0.27.0_x64.dmg', 'darwin', 'x64')).toBe(true)
    // how earlier releases were named
    expect(releaseAsset('Those guys-0.26.0-arm64.dmg', 'darwin', 'arm64')).toBe(false)
    expect(releaseAsset('Those guys-0.26.0-arm64-mac.zip', 'darwin', 'arm64')).toBe(false)
    // another architecture's
    expect(releaseAsset('Those guys_0.27.0_x64.dmg', 'darwin', 'arm64')).toBe(false)
  })
})

describe.runIf(process.platform === 'darwin')('the macOS swap', async () => {
  const { SWAP } = await import('./update')
  const { execFileSync, spawn } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  /** A minimal app bundle, ad hoc signed unless `signed` is false; `marker` says which one it is. */
  const bundle = (dir: string, marker: string, signed = true) => {
    mkdirSync(join(dir, 'Contents/MacOS'), { recursive: true })
    copyFileSync('/bin/sleep', join(dir, 'Contents/MacOS/app'))
    writeFileSync(join(dir, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>app</string><key>CFBundleIdentifier</key><string>test.${marker}</string></dict></plist>`)
    writeFileSync(join(dir, 'Contents/marker'), marker)
    if (signed) execFileSync('codesign', ['-s', '-', '--force', '--deep', dir])
  }
  const swap = (p: string, n: string, log: string, rule = 'identifier "test.new"') => execFileSync('/bin/sh', ['-c', SWAP, 'sh', p, n, log, '999999', '0', '1', rule])

  it('waits for what still runs from the app, stops it, then swaps in the new copy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-swap-'))
    const p = join(root, 'Those guys.app'), n = join(root, 'next.app'), log = join(root, 'update.log')
    bundle(p, 'old')
    bundle(n, 'new')
    const left = spawn(join(p, 'Contents/MacOS/app'), ['60'], { stdio: 'ignore' }) // an agent's claude, still going after quit
    const gone = new Promise<NodeJS.Signals | null>((ok) => left.once('exit', (_, sig) => ok(sig)))
    swap(p, n, log)
    expect(readFileSync(join(p, 'Contents/marker'), 'utf8')).toBe('new')
    expect(existsSync(`${n}.old`)).toBe(false)
    expect(await gone).toBe('SIGKILL') // stopped before the bundle moved
    expect(readFileSync(log, 'utf8')).toMatch(/still running after 1 s, stopped: \d+ .*Those guys\.app\/Contents\/MacOS\/app 60[\s\S]*updated/)
  }, 20000)

  it("doesn't wait for the widget extension, which WidgetKit keeps running, and stops it after the swap", async () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-swap-'))
    const p = join(root, 'Those guys.app'), n = join(root, 'next.app'), log = join(root, 'update.log')
    bundle(p, 'old')
    bundle(n, 'new')
    const ext = join(p, 'Contents/PlugIns/TGWidgets.appex/Contents/MacOS')
    mkdirSync(ext, { recursive: true })
    copyFileSync('/bin/sleep', join(ext, 'TGWidgets'))
    const widget = spawn(join(ext, 'TGWidgets'), ['60'], { stdio: 'ignore' })
    const gone = new Promise<NodeJS.Signals | null>((ok) => widget.once('exit', (_, sig) => ok(sig)))
    swap(p, n, log)
    expect(readFileSync(join(p, 'Contents/marker'), 'utf8')).toBe('new')
    expect(await gone).not.toBeNull() // stopped (SIGTERM, or SIGKILL by macOS once its binary is deleted)
    expect(readFileSync(log, 'utf8')).not.toMatch(/still running/)
  }, 20000)

  it('keeps the installed app when the new copy is damaged', () => {
    const root = mkdtempSync(join(tmpdir(), 'tg-swap-'))
    const p = join(root, 'Those guys.app'), n = join(root, 'next.app'), log = join(root, 'update.log')
    bundle(p, 'old')
    bundle(n, 'new')
    writeFileSync(join(n, 'Contents/MacOS/app'), 'cut short') // what macOS emptying old temp files leaves
    swap(p, n, log)
    expect(readFileSync(join(p, 'Contents/marker'), 'utf8')).toBe('old')
    expect(existsSync(n)).toBe(false) // gone, so the next check downloads it again
    expect(readFileSync(log, 'utf8')).toMatch(/the new copy is damaged or signed by someone else: kept the installed app/)
  }, 20000)

  it('keeps the installed app when the new copy is whole but signed by someone else, or there is no rule to check it by', () => {
    for (const rule of ['identifier "test.new" and anchor apple generic and certificate leaf[subject.OU] = L4H67RWUPJ', '']) {
      const root = mkdtempSync(join(tmpdir(), 'tg-swap-'))
      const p = join(root, 'Those guys.app'), n = join(root, 'next.app'), log = join(root, 'update.log')
      bundle(p, 'old')
      bundle(n, 'new')
      swap(p, n, log, rule)
      expect(readFileSync(join(p, 'Contents/marker'), 'utf8')).toBe('old')
      expect(readFileSync(log, 'utf8')).toMatch(/signed by someone else: kept the installed app/)
    }
  }, 20000)
})
