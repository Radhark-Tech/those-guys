// The widgets' thoseguys:// links: what each one opens.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../sidecar/rpc', async (actual) => ({ ...(await actual<object>()), host: async () => 0 }))
vi.mock('./log', () => ({ log: () => {} }))
vi.mock('./chats', () => ({ getLimits: () => ({}) }))
vi.mock('./accounts', () => ({ listAccounts: () => [] }))
vi.mock('./meetings', () => ({ brief: () => null }))
vi.mock('./prs', () => ({ listPrs: async () => [] }))
vi.mock('./store', () => ({ save: () => {} }))
vi.mock('./gcal', () => ({ get: () => ({ configured: true, accounts: [], events: [] }), eventFor: (k: string) => (k === 'uid@1' ? { key: k, start: Date.now(), end: Date.now() + 3_600_000 } : k === 'far@1' ? { key: k, start: Date.now() + 86_400_000, end: Date.now() + 90_000_000 } : k === 'old@1' ? { key: k, start: Date.now() - 7_200_000, end: Date.now() - 3_600_000 } : undefined) }))
const { route, pageLoading, takeLinks } = await import('./widgets')

const open = (url: string) => {
  const told: unknown[] = []
  let shown = false
  route(url, () => void (shown = true), (ch, p) => void told.push([ch, p]))
  return { shown, told }
}

describe('widget links', () => {
  beforeEach(() => void takeLinks()) // the page has loaded
  it('keeps what a link opens until the page has loaded and takes it', () => {
    pageLoading()
    expect(open('thoseguys://meeting/m1').told).toEqual([])
    expect(takeLinks()).toEqual([['meetings:open', { id: 'm1' }]])
    expect(open('thoseguys://meeting/m2').told).toEqual([['meetings:open', { id: 'm2' }]])
  })
  it('opens what the link names', () => {
    expect(open('thoseguys://meeting/2026-10-12-1030-acme').told).toEqual([['meetings:open', { id: '2026-10-12-1030-acme' }]])
    expect(open('thoseguys://record/uid%401').told).toEqual([['cal:record', expect.objectContaining({ key: 'uid@1' })]])
    expect(open('thoseguys://record/far%401').told).toEqual([['cal:record', expect.objectContaining({ key: 'far@1' })]]) // the page asks first
    expect(open('thoseguys://record/old%401').told).toEqual([['cal:home', null]]) // ended
    expect(open('thoseguys://review/radhark/api/142').told).toEqual([['prs:open', { repo: 'radhark/api', number: 142 }]])
    expect(open('thoseguys://review').told).toEqual([['prs:open', {}]])
    expect(open('thoseguys://meetings').told).toEqual([['cal:home', null]])
  })
  it('brings the app up for anything else, and ignores other schemes', () => {
    expect(open('thoseguys://usage')).toEqual({ shown: true, told: [] })
    expect(open('thoseguys://record/gone').told).toEqual([])
    expect(open('https://example.com')).toEqual({ shown: false, told: [] })
  })
})
