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
    expect(releaseAsset('Those guys_0.27.0_x64-setup.exe', 'win32', 'x64')).toBe(true)
    // how earlier releases were named
    expect(releaseAsset('Those guys-0.26.0-arm64.dmg', 'darwin', 'arm64')).toBe(false)
    expect(releaseAsset('Those guys-0.26.0-arm64-mac.zip', 'darwin', 'arm64')).toBe(false)
    expect(releaseAsset('Those guys Setup 0.26.0.exe', 'win32', 'x64')).toBe(false)
    // another architecture's
    expect(releaseAsset('Those guys_0.27.0_x64.dmg', 'darwin', 'arm64')).toBe(false)
  })
})
