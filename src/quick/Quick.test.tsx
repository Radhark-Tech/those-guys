import { afterEach, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { setLang } from '../../shared/i18n'
import type { MeetingState } from '../../shared/types'
import { MicToggle } from '../meetings/MicToggle'
import { QuickBar } from './Quick'

const state = vi.hoisted(() => ({
  ready: true, accounts: [], meetLevel: { me: 0, them: 0 },
  meetLive: { id: 'test', status: 'recording', micMuted: true, lines: [], vol: { me: '', them: '' } } as MeetingState & { quiet?: number; ended?: number },
}))
vi.mock('../state/store', () => ({
  useApp: (select: (s: typeof state) => unknown) => select(state),
  defaultModel: () => null,
  shown: (s: string) => s,
}))
vi.mock('../state/actions', () => ({}))
vi.mock('../meetings/Calendar', () => ({ hm: () => '12:30' }))
vi.mock('../panes/ChatPane', () => ({}))
const call = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('../api', () => ({ call }))
vi.mock('../ui', () => ({}))
vi.mock('../shortcuts', () => ({}))

afterEach(() => {
  vi.unstubAllGlobals()
  setLang('en')
})

it.each([false, true])('keeps recording controls without a model, expanded=%s', (expanded) => {
  vi.stubGlobal('localStorage', { getItem: () => expanded ? '1' : '' })
  const render = () => renderToStaticMarkup(<QuickBar />)
  for (const lang of ['en', 'pt-BR'] as const) {
    setLang(lang)
    for (const status of ['starting', 'installing', 'recording', 'paused', 'stopping'] as const) {
      Object.assign(state.meetLive, { status, room: false, micMuted: true, quiet: undefined, ended: undefined })
      const html = render()
      expect(html).toContain(lang === 'en' ? 'System audio only' : 'Somente áudio do sistema')
      const toggle = html.match(/<button[^>]*class="mic-toggle"[^>]*>/)?.[0]
      expect(toggle).toContain('aria-pressed="false"')
      expect(toggle?.includes('disabled')).toBe(!['recording', 'paused'].includes(status))
    }
    Object.assign(state.meetLive, { status: 'recording', micMuted: false, quiet: Date.now() + 5000 })
    expect(render()).toContain('aria-pressed="true"')
    state.meetLive.ended = Date.now() + 5000
    expect(render()).toContain('role="alertdialog"')
    expect(render()).toContain('class="mic-toggle"')
    Object.assign(state.meetLive, { room: true, micMuted: true, warn: 'Missing microphone' })
    expect(render()).toContain('Missing microphone')
    state.meetLive.warn = ''
    expect(render()).not.toContain('Missing microphone')
    expect(render()).not.toContain('class="mic-toggle"')
  }
})

it('sends a toggle for every click even when both windows still show muted', () => {
  const live: MeetingState = { id: 'test', status: 'recording', micMuted: true }
  for (const window of [live, { ...live }]) {
    const button = MicToggle({ live: window })!
    button.props.onClick()
    expect(button.props['aria-pressed']).toBe(false)
  }
  expect(call.mock.calls).toEqual([['meetings:micMuted'], ['meetings:micMuted']])
})
