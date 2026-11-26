import { expect, test } from 'vitest'
import { eventsNear, meetingFile, parseMeetingFile } from './meetingFile'
import type { CalEvent } from './types'

const at = Date.parse('2026-11-26T13:00:00Z')
const m = {
  id: '2026-11-26-1000-retro', title: 'Retro: sprint 42', start: at, end: at + 52 * 60_000, lang: 'pt-BR' as const, by: 'Gabriel *Panza*',
  summary: '# Old name\n\nThe deploy slipped.\n\n![Board](snapshots/00-01-02.jpg)\n\n## Action items\n\n- Pedro: pipeline',
  transcript: '# Retro\n\n_date_\n\n**Me** [00:00:03]: Bora começar.\n\n**Them** [00:00:07]: A entrega saiu.\n\n_Resumed 10:30_\n\n**Ana** [00:00:12]: Sim.\n',
}

test('a meeting goes out as Markdown and comes back the same, "Me" as who shared it', () => {
  const file = meetingFile(m)
  expect(file).toContain('# Retro: sprint 42')
  expect(file).not.toContain('snapshots/')
  const back = parseMeetingFile(file)!
  expect(back).toMatchObject({ id: m.id, title: m.title, start: m.start, end: m.end, lang: 'pt-BR', by: 'Gabriel Panza' })
  expect(back.summary).toBe('The deploy slipped.\n\n## Action items\n\n- Pedro: pipeline')
  expect(back.transcript).toBe('**Gabriel Panza** [00:00:03]: Bora começar.\n\n**Them** [00:00:07]: A entrega saiu.\n\n**Ana** [00:00:12]: Sim.')
  expect(parseMeetingFile(file.replace(/\n/g, '\r\n'))).toEqual(back) // saved on Windows
})

test('what is not a shared meeting is refused, and a file takes nothing in but speech', () => {
  expect(parseMeetingFile('# Notes\n\nhello')).toBeNull()
  expect(parseMeetingFile(meetingFile(m).replace('meeting/1', 'meeting/9'))).toBeNull()
  expect(parseMeetingFile(meetingFile(m).replace(/start: .*/, 'start: soon'))).toBeNull()
  const file = meetingFile(m)
  expect(parseMeetingFile(file.slice(0, file.indexOf('# Retro')))).toBeNull() // cut short after its header
  expect(parseMeetingFile(file.slice(0, file.indexOf('<!-- those-guys:transcript')))).toBeNull() // or before its transcript
  expect(parseMeetingFile(meetingFile({ ...m, summary: '', transcript: '' }))).toBeNull() // nothing in it
  const odd = parseMeetingFile(meetingFile({ ...m, transcript: '**Me** [00:00:01]: hi' }).replace('**Gabriel Panza** [00:00:01]: hi', '**Me** [00:00:01]: hi\n\n<script>x</script>\n\n![x](snapshots/00-00-01.jpg)'))!
  expect(odd.transcript).toBe('**Them** [00:00:01]: hi')
})

test('the events a shared meeting could be: its day, the one it overlaps first', () => {
  const ev = (title: string, h: number, d = 0) => ({ key: title, title, start: at + d * 86_400_000 + h * 3_600_000, end: at + d * 86_400_000 + (h + 1) * 3_600_000 }) as CalEvent
  const r = eventsNear([ev('Lunch', 2), ev('Weekly', -1), ev('Retro', 0), ev('Tomorrow', 0, 1)], m.start, m.end, m.title)
  expect(r.events.map((e) => e.title)).toEqual(['Retro', 'Weekly', 'Lunch'])
  expect(r.best).toBe(true)
  expect(eventsNear([ev('Lunch', 3)], m.start, m.end, m.title).best).toBe(false)
  expect(eventsNear([ev('Other', 0), ev('retro: sprint 42', 5)], m.start, m.end, m.title).events[0].title).toBe('retro: sprint 42')
})
