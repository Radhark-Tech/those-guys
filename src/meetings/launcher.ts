import type { CalEvent, Meeting, MicList } from '../../shared/types'

/** Each label (and Personal) with how many meetings have it and when it was last used; prepped notes don't count. */
export function labelStats(ms: Meeting[]) {
  const stats = new Map<string, { n: number; at: number }>([['Personal', { n: 0, at: 0 }]])
  for (const m of ms) {
    if (!m.label || m.prep) continue
    const s = stats.get(m.label) ?? { n: 0, at: 0 }
    stats.set(m.label, { n: s.n + 1, at: Math.max(s.at, m.startedAt) })
  }
  return stats
}

/** Meetings run more than once under one name, the latest of each, most recent first: New meeting's "Again". `ms` newest first, as the store has them. */
export function again(ms: Meeting[]): Meeting[] {
  const seen = new Map<string, { m: Meeting; n: number }>()
  for (const m of ms) {
    if (m.prep || m.untitled) continue
    const k = m.title.trim().toLowerCase()
    const s = seen.get(k)
    if (s) s.n++
    else seen.set(k, { m, n: 1 })
  }
  return [...seen.values()].filter((s) => s.n > 1).map((s) => s.m)
}

/** Calendar hints apply only until the user chooses how to record. */
export type RecordingMode = 'call' | 'muted' | 'room'
export function recordingSetup(mode: RecordingMode | null, event: Pick<CalEvent, 'meetUrl' | 'attendees'> | undefined, mic: string, mics: MicList | null) {
  return {
    inRoom: mode === null ? !!(event && !event.meetUrl && event.attendees.length) : mode === 'room',
    micMuted: mode === 'muted',
    picked: !mics || mics.list.some((m) => m.uid === mic) ? mic : '',
  }
}
