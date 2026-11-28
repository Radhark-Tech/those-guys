import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { call, errText, OS } from '../api'
import { toast, useVisible } from '../state/store'
import { closePop, menuAt, popAt } from '../ui'
import { ChannelSelect, slackTag, useSlack } from './Meetings'
import { useMeetAudio } from '../chrome/Onboarding'
import { t, dateLocale } from '../../shared/i18n'
import { audioExpires, meetingClock, type Meeting } from '../../shared/types'

/** How long before a line's time its audio starts: the line's clock is when its first words came out of the recognizer, a moment after they were said. */
const LEAD = 1.5
export type Cut = [number, number]
/** Lines `i` to `j` of the transcript (their clocks, in order) as stretches of the meeting in seconds: from a moment before the first is said to when the line after the last starts; overlapping ones merged. */
export function lineCuts(ats: string[], picks: Cut[]): Cut[] {
  const cuts = picks.flatMap(([i, j]): Cut[] => {
    const a = ats.slice(i, j + 1).find(Boolean), next = ats.slice(j + 1).find(Boolean)
    return a ? [[Math.max(0, secs(a) - LEAD), next ? secs(next) - LEAD / 2 : Infinity]] : []
  }).sort((x, y) => x[0] - y[0])
  return cuts.reduce<Cut[]>((out, c) => (out.length && c[0] <= out[out.length - 1][1] ? (out[out.length - 1][1] = Math.max(out[out.length - 1][1], c[1]), out) : [...out, c]), [])
}
const secs = (at: string) => at.split(':').reduce((n, x) => n * 60 + Number(x), 0)
const mmss = (s: number) => meetingClock(s * 1000).replace(/^00:/, '')
const Ico = ({ d, fill }: { d: string; fill?: boolean }) => <svg className={fill ? 'ico f' : 'ico'} viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
export const WAVE = 'M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4'
const PLAY = 'M8 5.5v13l10-6.5z'
const PAUSE = 'M8 5.5h3v13H8zM13 5.5h3v13h-3z'
const DOWN = 'M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14'
const DOTS = 'M5.5 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2zM12 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2zM18.5 11a1 1 0 1 0 0 2 1 1 0 1 0 0-2z'

/** A time typed as the transcript shows it (12:30, 1:02:05), in seconds; none when it isn't one. */
const typed = (v: string) => (/^\d+(:\d{1,2}){0,2}$/.test(v.trim()) ? secs(v.trim()) : undefined)
/** A time of the stretch, typed: taken on Enter or on leaving the field, put back when it isn't a time. */
function TimeBox({ v, set, label }: { v: number; set: (s: number) => void; label: string }) {
  const [text, setText] = useState<string>()
  const done = () => { const s = typed(text ?? ''); if (s !== undefined) set(s); setText(undefined) }
  return <input value={text ?? mmss(v)} aria-label={label} onChange={(e) => setText(e.target.value)} onBlur={done} onKeyDown={(e) => e.key === 'Enter' && done()} />
}

/**
 * Download audio: the file as it is, or a stretch of it cut out (two handles, or the times typed as the transcript shows them); the stretch can go to Slack too.
 * `off`: how far into the meeting the file starts, so its times read like the transcript's. `hear`: play the stretch in the player.
 */
// ponytail: one file at a time; a meeting recorded in several runs is cut within the part the player has, not across them
/** `picked`: the stretches selected in the transcript (seconds into the file); several are joined in one file. */
function Clip({ m, file, off, total, part, picked, hear }: { m: Meeting; file: string; off: number; total: number; part?: string; picked: Cut[]; hear: (from: number, to: number) => void }) {
  const [cuts, setCuts] = useState<Cut[]>(picked.length ? picked : [[0, total]])
  const [busy, setBusy] = useState(false)
  const slack = useSlack(m.label)
  const many = cuts.length > 1
  const [a, b] = cuts[0]
  const whole = !many && a <= 0 && b >= total
  const from = (v: number) => setCuts([[Math.max(0, Math.min(v, b - 1)), b]])
  const to = (v: number) => setCuts([[a, Math.min(total, Math.max(v, a + 1))]])
  const all = () => setCuts([[0, total]])
  const flat = cuts.flat()
  const len = Math.round(cuts.reduce((n, [x, y]) => n + y - x, 0))
  const lenText = len >= 60 ? t('{m} min {s} s', { m: Math.floor(len / 60), s: len % 60 }) : t('{s} s', { s: len })
  const pct = (v: number) => `${total ? (v / total) * 100 : 0}%`
  const name = `${m.title.replace(/[\\/:*?"<>|]/g, ' ').trim() || 'meeting'}${whole ? '' : ` ${mmss(off + a)}-${mmss(off + cuts[cuts.length - 1][1])}`.replace(/:/g, '.')}.m4a`
  const download = async () => {
    setBusy(true)
    try {
      // ponytail: the bytes cross to the shell's save dialog in one piece (~18 MB for a whole hour); write it from the backend if that gets slow
      const bytes = whole ? new Uint8Array(await (await fetch(`tg-asset://meet/${m.id}/${file}`)).arrayBuffer()) : await call('meetings:audioClip', m.id, file, flat)
      if (await call('files:saveCopy', name, bytes)) (closePop(), toast(t('Saved {name}.', { name })))
    } catch (err) {
      toast(errText(err))
    } finally {
      setBusy(false)
    }
  }
  const send = () => slack.sendTo(async (c) => {
    await call('meetings:audioSlack', m.id, file, flat, c.id)
    closePop()
    toast(t('Sent to {to}.', { to: slackTag(c) }))
  })
  return (
    <div className="mslack mclip">
      <div className="mrow"><b>{t('Download audio')}</b><span className="grow" />{part && <small>{part}</small>}</div>
      {many ? (
        <>
          {cuts.map(([x, y], i) => (
            <div key={i} className="mrow mtimes">
              <span>{mmss(off + x)} – {mmss(off + y)}</span>
              <span className="grow" />
              <button className="mlink" onClick={() => hear(x, y)}>{t('Listen')}</button>
              <button className="mlink" onClick={() => setCuts(cuts.filter((_, j) => j !== i))}>{t('Remove')}</button>
            </div>
          ))}
          <div className="mrow mtimes">
            <small>{t('{n} sections, {len}, joined in one file', { n: cuts.length, len: lenText })}</small>
            <span className="grow" />
            <button className="mlink" onClick={all}>{t('All')}</button>
          </div>
        </>
      ) : (
        <>
          <div className="mcut" style={{ ['--a' as any]: pct(a), ['--b' as any]: pct(b) }}>
            <i />
            <input type="range" min={0} max={total} step={1} value={a} aria-label={t('Where the section starts')} onChange={(e) => from(Number(e.target.value))} />
            <input type="range" min={0} max={total} step={1} value={b} aria-label={t('Where the section ends')} onChange={(e) => to(Number(e.target.value))} />
          </div>
          <div className="mrow mtimes">
            <TimeBox v={off + a} set={(v) => from(v - off)} label={t('Where the section starts')} />
            <span>–</span>
            <TimeBox v={off + b} set={(v) => to(v - off)} label={t('Where the section ends')} />
            <small>{whole ? t('All of it') : lenText}</small>
            <span className="grow" />
            <button className="mlink" onClick={() => hear(a, b)}>{t('Listen')}</button>
            {!whole && <button className="mlink" onClick={all}>{t('All')}</button>}
          </div>
        </>
      )}
      <small>{t('Select lines in the transcript to cut them out; hold ⌘ to add more. Or drag the ends, or type the times.')}</small>
      <div className="mrow"><button className="btn go" disabled={busy} onClick={download}>{busy ? t('Cutting…') : whole ? t('Download') : t('Download section')}</button></div>
      {slack.status && <small>{t('Send to Slack')}</small>}
      {slack.status && (
        <div className="mrow msend">
          <ChannelSelect s={slack} />
          <button className="btn" disabled={slack.busy || !slack.ch} onClick={send}>{slack.busy ? t('Sending…') : t('Send')}</button>
        </div>
      )}
      {slack.status && slack.err && <p className="bad">{slack.err}</p>}
    </div>
  )
}

/**
 * A finished meeting's kept audio: `play(at)` starts it at a transcript line's clock, `now` is the clock of what's playing
 * (for the line to mark), `bar` the player. `picks`: stretches selected in the transcript (seconds into the meeting), what the download starts with. Its files (one per recording run) load on the first play, each whole.
 */
// ponytail: the file is fetched whole into a blob (the asset protocol has no ranges): ~18 MB an hour; stream it if meetings get much longer
export function useAudio(m: Meeting, live: boolean, picks: Cut[] = []): { has: (at: string) => boolean; now: string; play: (at: string) => void; bar: ReactNode } {
  const parts = live ? [] : (m.audio ?? [])
  const { days } = useMeetAudio()
  const el = useRef<HTMLAudioElement | null>(null)
  // the player goes when the transcript is hidden: what it had loaded goes with it
  const mount = useCallback((a: HTMLAudioElement | null) => {
    el.current = a
    if (!a) setReady(false), setPlaying(false)
  }, [])
  const urls = useRef(new Map<string, string>())
  const [part, setPart] = useState(0)
  const [ready, setReady] = useState(false) // a file is in the player
  const [playing, setPlaying] = useState(false)
  const [cur, setCur] = useState(0)
  const [dur, setDur] = useState(0)
  const [rate, setRate] = useState(1)
  const visible = useVisible()

  // another meeting, or its audio went: what was loaded is let go
  useEffect(() => () => {
    el.current?.pause()
    for (const u of urls.current.values()) URL.revokeObjectURL(u)
    urls.current.clear()
    setReady(false), setPlaying(false), setCur(0), setDur(0), setPart(0)
  }, [m.id, parts.map((p) => p.file).join()])

  const turn = useRef(0) // only the latest play asked for goes on: a click while another loads takes over
  const until = useRef<number | undefined>(undefined) // hearing a stretch before cutting it out: where it ends
  const start = async (i: number, pos: number, end?: number) => {
    const a = el.current, p = parts[i]
    if (!a || !p) return
    const mine = ++turn.current
    until.current = end
    try {
      let u = urls.current.get(p.file)
      if (!u) {
        const r = await fetch(`tg-asset://meet/${m.id}/${p.file}`)
        if (!r.ok) throw new Error(t('The audio file is gone.'))
        const blob = await r.blob()
        u = urls.current.get(p.file) ?? URL.createObjectURL(blob) // another click loaded it meanwhile
        urls.current.set(p.file, u)
      }
      if (mine !== turn.current || a !== el.current) return
      if (a.src !== u) {
        a.src = u
        await new Promise((ok, no) => { a.onloadedmetadata = ok; a.onerror = () => no(new Error(t('The audio couldn’t be played.'))) })
      }
      if (mine !== turn.current) return
      setPart(i)
      setReady(true)
      a.playbackRate = rate
      a.currentTime = Math.min(Math.max(0, pos), Math.max(0, a.duration - 0.5 || 0))
      await a.play()
    } catch (err) {
      if (mine === turn.current) toast(errText(err)) // not the play() a newer one cut short
    }
  }
  /** The file a line's clock falls in: -1 for one said while no audio was being kept (before it was turned on, or between two recordings). */
  const partAt = (at: string) => {
    const ms = m.startedAt + secs(at) * 1000
    return parts.findLastIndex((p) => ms >= p.at - 1000 && ms <= (p.end ?? Infinity)) // the last: one with no end (its recorder was killed) would claim every later line
  }
  const play = (at: string) => {
    const i = partAt(at)
    if (i >= 0) void start(i, (m.startedAt + secs(at) * 1000 - parts[i].at) / 1000 - LEAD)
  }
  const toggle = () => (!ready ? void start(part, cur) : playing ? el.current?.pause() : void el.current?.play())
  const speed = () => {
    const next = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1
    setRate(next)
    if (el.current) el.current.playbackRate = next
  }
  // Space plays and pauses once it's been played here, unless you're typing or on a button
  useEffect(() => {
    if (!ready || !visible) return
    const key = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest?.('input, textarea, select, button, [contenteditable]:not([contenteditable="false"])')) return
      e.preventDefault()
      toggle()
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [ready, visible, playing])

  if (!parts.length) {
    const gone = !live && m.audio && <div className="maud gone">{t('The audio of this meeting was deleted. The transcript stays.')}</div>
    return { has: () => false, now: '', play: () => {}, bar: gone || null }
  }
  const p = parts[Math.min(part, parts.length - 1)]
  const total = dur || Math.max(0, ((p.end ?? m.endedAt ?? p.at) - p.at) / 1000) // until it's loaded: about as long as the recording
  const exp = audioExpires(m, days)
  const keep = (v: boolean) => call('meetings:audioKeep', m.id, v).catch((err) => toast(errText(err)))
  const more = (at: Element) => menuAt(at, [
    m.audioKeep ? { label: t('Delete it with the others'), onClick: () => keep(false) } : { label: t('Keep this audio'), onClick: () => keep(true) },
    { label: t('Reveal in {app}', { app: OS.files }), onClick: () => call('meetings:reveal', m.id) },
    { sep: true },
    { label: t('Delete audio'), danger: true, onClick: () => call('meetings:audioDelete', m.id).then(() => toast(t('Audio moved to the Trash'))).catch((err) => toast(errText(err))) },
  ], true)
  const bar = (
    <div className="maud">
      <audio ref={mount} hidden preload="auto"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => {
          setCur(e.currentTarget.currentTime)
          if (until.current !== undefined && e.currentTarget.currentTime >= until.current) (until.current = undefined, e.currentTarget.pause())
        }}
        onDurationChange={(e) => setDur(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
        onEnded={() => (part + 1 < parts.length ? void start(part + 1, 0) : setPlaying(false))} />
      <div className="row">
        <button className="pp" title={playing ? t('Pause') : t('Play')} aria-label={playing ? t('Pause') : t('Play')} onClick={toggle}><Ico d={playing ? PAUSE : PLAY} fill /></button>
        <time>{mmss(cur)}</time>
        <input type="range" min={0} max={total || 1} step={0.1} value={Math.min(cur, total)} aria-label={t('Position')} style={{ ['--p' as any]: `${total ? (Math.min(cur, total) / total) * 100 : 0}%` }}
          onChange={(e) => { const v = Number(e.target.value); setCur(v); if (ready && el.current) el.current.currentTime = v }} />
        <time>{mmss(total)}</time>
        <button className="spd" title={t('Speed')} onClick={speed}>{rate}×</button>
        <button className="cb ic" disabled={total < 2} title={t('Download the audio, or a section of it')} aria-label={t('Download audio')}
          onClick={(e) => {
            // the part the first selected line is in, else the one in the player
            const at = picks.length ? partAt(meetingClock(picks[0][0] * 1000 + LEAD * 1000)) : -1
            const i = at >= 0 ? at : Math.min(part, parts.length - 1), q = parts[i]
            const off = Math.max(0, (q.at - m.startedAt) / 1000)
            const len = Math.floor(i === part && dur ? dur : Math.max(0, ((q.end ?? m.endedAt ?? q.at) - q.at) / 1000))
            const cuts = picks.map(([x, y]): Cut => [Math.max(0, Math.floor(x - off)), Math.min(len, Math.ceil(y - off))]).filter(([x, y]) => y > x)
            popAt(e.currentTarget, <Clip m={m} file={q.file} off={off} total={len} picked={cuts} part={parts.length > 1 ? t('Part {i} of {n}', { i: i + 1, n: parts.length }) : undefined} hear={(from, to) => void start(i, from, to)} />)
          }}><Ico d={DOWN} /></button>
        <button className="cb ic" title={t('More')} aria-label={t('More')} onClick={(e) => more(e.currentTarget)}><Ico d={DOTS} /></button>
      </div>
      <small>
        <Ico d={WAVE} />
        {parts.length > 1 && <span>{t('Part {i} of {n}', { i: Math.min(part, parts.length - 1) + 1, n: parts.length })} ·</span>}
        <span>{exp ? t('Audio is deleted on {date}.', { date: new Date(exp).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' }) }) : t('Audio kept until you delete it.')}</span>
        {exp ? <button onClick={() => keep(true)}>{t('Keep')}</button> : m.audioKeep && days > 0 && <button onClick={() => keep(false)}>{t('Undo')}</button>}
        <span className="grow" />
        <span>{t('Click a line to hear it')}</span>
      </small>
    </div>
  )
  return { has: (at) => partAt(at) >= 0, now: ready ? meetingClock(p.at + (cur + LEAD) * 1000 - m.startedAt) : '', play, bar }
}
