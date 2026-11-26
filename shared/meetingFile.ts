import { MEETING_LANGS, TRANSCRIPT_LINE, withoutSnapshots, type CalEvent, type MeetingLang } from './types'

/** A meeting as one Markdown file, to hand to someone else: front matter (what import needs), its summary, its transcript. Reads fine anywhere; Meetings takes it back in. */
export type SharedMeeting = { id: string; title: string; start: number; end?: number; lang: MeetingLang; by: string; summary: string; transcript: string }

const KIND = 'meeting/1'
const SUMMARY = '<!-- those-guys:summary -->'
const TRANSCRIPT = '<!-- those-guys:transcript -->'
/** A name as it goes between ** in a transcript line and on one front matter line. */
const clean = (s: string, max: number) => s.replace(/[*\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
/** Only the lines that are speech, a blank line between them. */
const speech = (transcript: string, who: (label: string) => string) =>
  transcript.split('\n').flatMap((l) => {
    const m = TRANSCRIPT_LINE.exec(l.trim())
    return m ? [`**${who(m[1])}** [${m[2]}]: ${m[3]}`] : []
  }).join('\n\n')

/** `transcript`: transcript.md as recorded. Its "Me" lines go out under `by`, the name of who shares it: on another computer "Me" is someone else. */
export function meetingFile(m: SharedMeeting): string {
  const by = clean(m.by, 60) || 'Someone'
  const head = ['---', `those-guys: ${KIND}`, `id: ${m.id}`, `title: ${clean(m.title, 120)}`, `start: ${new Date(m.start).toISOString()}`, ...(m.end ? [`end: ${new Date(m.end).toISOString()}`] : []), `language: ${m.lang}`, `shared_by: ${by}`, '---']
  const summary = withoutSnapshots(m.summary).replace(/^\s*#\s+.*\n+/, '').trim() // the name is the file's heading; screens stay on the computer that took them
  return `${head.join('\n')}\n\n# ${clean(m.title, 120)}\n\n${SUMMARY}\n## Summary\n\n${summary}\n\n${TRANSCRIPT}\n## Transcript\n\n${speech(m.transcript, (l) => (l === 'Me' ? by : l))}\n`
}

/** What a shared file holds, or null when it isn't one. Everything in it is someone else's text: names and times are checked, the transcript rebuilt from its speech lines only. */
export function parseMeetingFile(text: string): SharedMeeting | null {
  const src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const fm = /^\s*---\n([\s\S]*?)\n---\n/.exec(src)
  if (!fm) return null
  const head = new Map(fm[1].split('\n').flatMap((l) => { const i = l.indexOf(':'); return i > 0 ? [[l.slice(0, i).trim(), l.slice(i + 1).trim()] as const] : [] }))
  const start = Date.parse(head.get('start') ?? ''), end = Date.parse(head.get('end') ?? '')
  const title = clean(head.get('title') ?? '', 120), id = (head.get('id') ?? '').slice(0, 200)
  if (head.get('those-guys') !== KIND || !Number.isFinite(start) || !title || !id) return null
  const body = src.slice(fm[0].length)
  const s = body.indexOf(SUMMARY), tr = body.lastIndexOf(TRANSCRIPT)
  if (s < 0 || tr < s) return null // cut short, or not as written: nothing to take in, and nothing to replace a good import with
  const part = (from: number, to: number, marker: string) => (from < 0 ? '' : body.slice(from + marker.length, to < from ? undefined : to).replace(/^\s*## .*\n/, '').trim())
  const lang = head.get('language') as MeetingLang
  const summary = withoutSnapshots(part(s, tr, SUMMARY))
  const transcript = speech(part(tr, -1, TRANSCRIPT), (l) => (l === 'Me' ? 'Them' : clean(l, 60) || 'Them')) // a "Me" in a file is never the one importing it
  if (!summary && !transcript) return null
  return { id, title, start, ...(Number.isFinite(end) && end > start && { end }), lang: lang in MEETING_LANGS ? lang : 'en-US', by: clean(head.get('shared_by') ?? '', 60) || 'Someone', summary, transcript }
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
/** The calendar events a meeting from `start` to `end` could be: the same day's, the likeliest first. `best`: the first one overlaps it or has its name. */
export function eventsNear(events: CalEvent[], start: number, end: number | undefined, title: string): { events: CalEvent[]; best: boolean } {
  const to = end ?? start + 30 * 60_000
  const day = (ms: number) => new Date(ms).toDateString()
  const score = (e: CalEvent) => Math.max(0, Math.min(e.end, to) - Math.max(e.start, start)) + (same(e.title, title) ? 86_400_000 : 0)
  const list = events.filter((e) => day(e.start) === day(start)).sort((a, b) => score(b) - score(a) || Math.abs(a.start - start) - Math.abs(b.start - start))
  return { events: list.slice(0, 6), best: !!list[0] && score(list[0]) > 0 }
}
