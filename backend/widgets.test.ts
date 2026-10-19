// The widgets' thoseguys:// links: what each one opens.
import { describe, expect, it, vi } from 'vitest'

vi.mock('../sidecar/rpc', async (actual) => ({ ...(await actual<object>()), host: async () => 0 }))
vi.mock('./log', () => ({ log: () => {} }))
vi.mock('./chats', () => ({ getLimits: () => ({}) }))
vi.mock('./accounts', () => ({ listAccounts: () => [] }))
vi.mock('./meetings', () => ({ brief: () => null }))
vi.mock('./prs', () => ({ listPrs: async () => [] }))
vi.mock('./store', () => ({ save: () => {} }))
vi.mock('./gcal', () => ({ get: () => ({ configured: true, accounts: [], events: [] }), eventFor: (k: string) => (k === 'uid@1' ? { key: k } : undefined) }))
const { route, pageLoading, takeLinks } = await import('./widgets')

const open = (url: string) => {
  const told: unknown[] = []
  let shown = false
  route(url, () => void (shown = true), (ch, p) => void told.push([ch, p]))
  return { shown, told }
}

describe('widget links', () => {
  it('keeps what a link opens until the page has loaded and takes it', () => {
    pageLoading()
    expect(open('thoseguys://meeting/m1').told).toEqual([])
    expect(takeLinks()).toEqual([['meetings:open', { id: 'm1' }]])
    expect(open('thoseguys://meeting/m2').told).toEqual([['meetings:open', { id: 'm2' }]])
  })
  it('opens what the link names', () => {
    expect(open('thoseguys://meeting/2026-10-12-1030-acme').told).toEqual([['meetings:open', { id: '2026-10-12-1030-acme' }]])
    expect(open('thoseguys://record/uid%401').told).toEqual([['cal:record', { key: 'uid@1' }]])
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
