import { describe, expect, it } from 'vitest'
import { dedupe, guessLabel, plainNotes, toEvent, withNotes } from './cal'
import type { CalEvent, Meeting } from './types'

const g = (over: object = {}) => ({
  id: 'e1', iCalUID: 'u1@google.com', summary: 'CX sync', status: 'confirmed',
  start: { dateTime: '2026-06-11T17:00:00-03:00' }, end: { dateTime: '2026-06-11T17:30:00-03:00' },
  organizer: { email: 'ana@globex.com' },
  attendees: [{ email: 'me@radhark.tech', self: true, responseStatus: 'accepted' }, { email: 'ana@globex.com', displayName: 'Ana' }, { email: 'room@resource.calendar.google.com', resource: true }],
  hangoutLink: 'https://meet.google.com/abc-defg-hij',
  ...over,
})
const ev = (over: Partial<CalEvent> = {}): CalEvent => ({ ...toEvent(g(), 'me@radhark.tech', 'primary', '#39f')!, ...over })
const met = (label: string, e: Partial<CalEvent>): Meeting => ({ id: label, title: label, lang: 'en-US', startedAt: 0, chatIds: {}, label, event: ev(e) })

describe('calendar', () => {
  it('keeps timed meetings you go to, with the others invited and the call link', () => {
    const e = toEvent(g(), 'me@radhark.tech', 'primary', '#39f')!
    expect(e).toMatchObject({ title: 'CX sync', start: Date.parse('2026-06-11T20:00:00Z'), attendees: [{ email: 'ana@globex.com', name: 'Ana' }], meetUrl: 'https://meet.google.com/abc-defg-hij', editable: false })
    expect(toEvent(g({ start: { date: '2026-06-11' }, end: { date: '2026-06-12' } }), 'a', 'b', 'c')).toBeNull()
    expect(toEvent(g({ attendees: [{ email: 'me@radhark.tech', self: true, responseStatus: 'declined' }] }), 'a', 'b', 'c')).toBeNull()
    expect(toEvent(g({ eventType: 'outOfOffice' }), 'a', 'b', 'c')).toBeNull()
    expect(toEvent(g({ hangoutLink: undefined, description: 'Join: https://acme.zoom.us/j/123?pwd=x\nthanks' }), 'a', 'b', 'c')!.meetUrl).toBe('https://acme.zoom.us/j/123?pwd=x')
    expect(toEvent(g({ organizer: { self: true } }), 'a', 'b', 'c')!.editable).toBe(true)
  })
  it('lists a meeting once when two accounts see it, preferring the copy you can edit', () => {
    const a = ev({ account: 'x', editable: false }), b = ev({ account: 'y', editable: true })
    expect(dedupe([a, b, ev({ key: 'k2', start: 0 })]).map((e) => e.account)).toEqual(['me@radhark.tech', 'y'])
  })
  it('guesses who a meeting is for', () => {
    expect(guessLabel(ev(), [met('Acme', { title: 'CX sync' })], 'me@radhark.tech')).toBe('Acme') // same name as before
    expect(guessLabel(ev({ title: 'New' }), [met('Globex Inc', { title: 'Old', attendees: [{ email: 'bo@globex.com' }] })], 'me@radhark.tech')).toBe('Globex Inc')
    expect(guessLabel(ev({ title: 'New' }), [met('globex', { title: 'x' })], 'me@radhark.tech')).toBe('globex') // spelled as before
    expect(guessLabel(ev({ title: 'New', attendees: [{ email: 'jo@acme.com.br' }] }), [], 'me@radhark.tech')).toBe('Acme')
    expect(guessLabel(ev({ title: 'New', attendees: [{ email: 'jo@radhark.tech' }] }), [], 'me@radhark.tech')).toBeUndefined()
    expect(guessLabel(ev({ title: 'Dentist', account: 'me@gmail.com', attendees: [] }), [], 'me@radhark.tech')).toBe('Personal')
    expect(guessLabel(ev({ title: 'Standup', account: 'me@globex.com', attendees: [{ email: 'bo@globex.com' }] }), [], 'me@radhark.tech')).toBe('Globex')
  })
  it('puts the notes in the description once, replacing them when sent again', () => {
    const once = withNotes('Agenda: pricing', 'v1')
    expect(once).toBe('Agenda: pricing\n\n── Notes from Those guys ──\nv1\n── end of notes ──')
    expect(withNotes(once, 'v2 costs $1')).toBe('Agenda: pricing\n\n── Notes from Those guys ──\nv2 costs $1\n── end of notes ──')
    expect(withNotes('', 'v1')).toBe('── Notes from Those guys ──\nv1\n── end of notes ──')
    expect(withNotes('<b>Agenda</b>', 'a <b>\nc')).toBe('<b>Agenda</b><br><br>── Notes from Those guys ──<br>a &lt;b&gt;<br>c<br>── end of notes ──')
  })
  it('makes the summary plain, or just its action items', () => {
    const md = '# CX sync\n\n## Overview\nShip **it**.\n\n## Action items\n- Ana: flag\n  - sub\n\n## Open questions\n- When?'
    expect(plainNotes(md)).toBe('OVERVIEW\nShip it.\n\nACTION ITEMS\n• Ana: flag\n  • sub\n\nOPEN QUESTIONS\n• When?')
    expect(plainNotes(md, true)).toBe('ACTION ITEMS\n• Ana: flag\n  • sub')
    expect(plainNotes('# T\n\nno sections', true)).toBe('no sections')
  })
})
