export type Bubble = { who: 'me' | 'them'; at: string; text: string; vol?: string }

const LINE = /^\*\*(Me|Them)\*\* \[(\d\d:\d\d:\d\d)\]: (.*)$/

/** The indices of the items at the latest time at or before `at` (`ats`: their times): a long line is several bubbles with one time. */
export function lineAt(ats: string[], at: string): number[] {
  const t = ats.reduce((m, a) => (a && a <= at && a > m ? a : m), '')
  return t ? ats.flatMap((a, i) => (a === t ? [i] : [])) : []
}

/**
 * The transcript as a conversation: transcript.md's lines plus the ones streamed since it was read (each once),
 * in time order, a speaker's consecutive sentences in one bubble until it holds a line or so (lines often end mid-sentence),
 * then the next sentence starts a new one, stamped with the line it's in. What's being said right now trails its speaker's bubble.
 */
export function bubbles(transcript: string, streamed: string[], vol: { me: string; them: string }): Bubble[] {
  const seen = new Set<string>()
  const lines = [...transcript.split('\n'), ...streamed.flatMap((l) => l.split('\n'))].map((l) => l.trim())
  const segs = lines
    .flatMap((l) => {
      const m = LINE.exec(l)
      if (!m || seen.has(l)) return []
      seen.add(l)
      return [{ who: m[1] === 'Me' ? ('me' as const) : ('them' as const), at: m[2], text: m[3] }]
    })
    .sort((a, b) => a.at.localeCompare(b.at)) // the two sides finish lines out of order; stable for equal times
    .flatMap((s) => s.text.split(/(?<=[.?!…])\s+/).map((text) => ({ ...s, text })))
  const out: Bubble[] = []
  for (const s of segs) {
    const last = out.at(-1)
    if (last?.who === s.who && !(last.text.length >= 80 && /[.?!…]$/.test(last.text))) last.text += ' ' + s.text
    else out.push({ ...s })
  }
  for (const who of ['them', 'me'] as const) {
    if (!vol[who]) continue
    const last = out.at(-1)
    if (last?.who === who) last.vol = vol[who]
    else out.push({ who, at: '', text: '', vol: vol[who] })
  }
  return out
}

/** A line without its markdown (heading, bullet, bold), for telling whose it is. */
const plain = (l: string) => l.replace(/^\s*(?:#+|[-*+]|\d+[.)])?\s*/, '').replace(/\*\*/g, '').trim().toLowerCase()
/** In notes enhanced into a summary: whether a line is one the user typed (kept as written) or the agent's; none when there are no notes. */
export function fromNotes(notes: string): ((line: string) => boolean) | undefined {
  const mine = new Set(notes.split('\n').map(plain).filter(Boolean))
  return mine.size ? (l) => !plain(l) || mine.has(plain(l)) : undefined
}
