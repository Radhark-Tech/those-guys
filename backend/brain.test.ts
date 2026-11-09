import { describe, expect, it, vi } from 'vitest'

vi.mock('./chats', () => ({ send: () => {} }))
vi.mock('./gcal', () => ({ get: () => ({ configured: false, accounts: [], events: [] }) }))
vi.mock('./inbox', () => ({ addInbox: () => {} }))
vi.mock('./look', () => ({ getPrefs: () => ({}) }))
vi.mock('./platform', () => ({ execIn: async () => ({ stdout: '', stderr: '' }) }))
vi.mock('./slack', () => ({ slackStatus: async () => null }))
vi.mock('./store', () => ({ load: (_n: string, d: unknown) => d, save: () => {}, dataDir: () => '/tmp' }))
vi.mock('./tasks', () => ({ trackers: () => ({ jira: [], linear: null, atlassian: false }) }))
import { mergeApps } from './brain'
import type { Fact } from '../shared/types'

const f = (p: Partial<Fact>): Fact => ({ id: p.key ?? p.text ?? 'x', text: 'x', src: 'jira', state: 'kept', at: 1, ...p })

describe("the apps' facts, read again", () => {
  it('adds new ones, updates changed ones and drops the ones whose app is gone', () => {
    const out = mergeApps([f({ key: 'jira:a', text: 'old' }), f({ key: 'linear', src: 'linear', text: 'gone' }), f({ text: 'Mine.', src: 'said' })], [['jira:a', 'jira', 'new'], ['github', 'github', 'On GitHub you’re g.']], 5)
    expect(out.map((x) => [x.key, x.text])).toEqual([['jira:a', 'new'], [undefined, 'Mine.'], ['github', 'On GitHub you’re g.']])
    expect(out[2]).toMatchObject({ state: 'kept', at: 5 })
  })
  it('leaves what you corrected or forgot as you left it, even when the app is gone', () => {
    const facts = [f({ key: 'jira:a', src: 'said', text: 'Call me G.' }), f({ key: 'tz', src: 'mac', state: 'gone', text: 'UTC' })]
    expect(mergeApps(facts, [['jira:a', 'jira', 'From Jira'], ['tz', 'mac', 'São Paulo']])).toEqual(facts)
    expect(mergeApps(facts, [])).toEqual(facts)
  })
})
