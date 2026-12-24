import { describe, it, expect } from 'vitest'
import type { Meeting } from '../../shared/types'
import { again, labelStats, recordingSetup } from './launcher'

const m = (id: string, title: string, startedAt: number, x: Partial<Meeting> = {}): Meeting => ({ id, title, lang: 'pt-BR', startedAt, chatIds: {}, ...x })
const list = [
  m('e', 'Daily', 50, { label: 'Initech' }),
  m('d', 'Kickoff', 40, { label: 'Umbrella' }),
  m('c', 'daily ', 30, { label: 'Initech' }),
  m('b', 'Kickoff', 20, { prep: true, label: 'Globex' }),
  m('a', 'Untitled meeting', 10, { untitled: true }),
  m('z', 'Untitled meeting', 5, { untitled: true }),
]

describe('New meeting launcher', () => {
  it('counts labels and keeps when each was last used, Personal always there, prepped notes left out', () => {
    expect(Object.fromEntries(labelStats(list))).toEqual({ Personal: { n: 0, at: 0 }, Initech: { n: 2, at: 50 }, Umbrella: { n: 1, at: 40 } })
  })
  it('offers again only names run twice, the latest of each, never prepped or untitled ones', () => {
    expect(again(list).map((x) => x.id)).toEqual(['e'])
  })
})

it('keeps a muted call when calendar refresh adds a room event or drops it', () => {
  const event = { attendees: [{ email: 'guest@example.com' }] }
  expect(recordingSetup(null, event, '', null).inRoom).toBe(true)
  for (const used of [undefined, event, { ...event, meetUrl: 'https://example.com' }, undefined]) {
    expect(recordingSetup('muted', used, '', null)).toMatchObject({ micMuted: true, inRoom: false })
  }
  expect(recordingSetup('room', event, '', null)).toMatchObject({ micMuted: false, inRoom: true })
  expect(recordingSetup('call', event, '', null)).toMatchObject({ micMuted: false, inRoom: false })
})

it('keeps the saved UID until enumeration confirms that the device is missing', () => {
  expect(recordingSetup('muted', undefined, 'usb', null).picked).toBe('usb')
  expect(recordingSetup(null, undefined, 'usb', { default: null, list: [] }).picked).toBe('')
})
