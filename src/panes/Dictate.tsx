import { hot, bound } from '../shortcuts'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { call, canDictate, errText, kbd } from '../api'
import { toast } from '../state/store'
import { stored, keep } from '../meetings/Meetings'
import { getLang, t } from '../../shared/i18n'
import type { MeetingLang } from '../../shared/types'

// The language last heard, per project ('' the last one anywhere): dictation starts in it and works out if it's the other.
const LANG_KEY = 'tg.dictLangs'
const langs = () => stored<Record<string, MeetingLang>>(LANG_KEY) ?? {}
const langOf = (project: string): MeetingLang => langs()[project] ?? langs()[''] ?? stored<MeetingLang>('tg.dictLang') ?? (getLang() === 'pt-BR' ? 'pt-BR' : 'en-US')
const join = (a: string, b: string) => (a && b && !/\s$/.test(a) ? `${a} ${b}` : a + b)
// longer than this, ⌥Space (or the mic) was held to talk and letting go stops; shorter was a tap, and it keeps listening
const HOLD_MS = 400

type Phase = 'off' | 'starting' | 'installing' | 'on'
// The composer dictating: the events (sent to every window) are its alone. Starting in another lets this one go.
let owner: { release: () => void } | null = null

/**
 * Dictation into a composer, on-device (meetingd). ⌥Space or the mic: hold to talk, or tap to start and tap again
 * to stop (the mic's second tap also sends); Enter stops and sends, Esc stops (a held one: throws that take away). Final words land in the text,
 * the ones still being heard are `vol`, for a ghost after it.
 */
export function useDictation(text: string, setText: (s: string) => void, onSend: (s: string) => void, project = '') {
  const [phase, setPhase] = useState<Phase>('off')
  const [vol, setVol] = useState('')
  const r = useRef({ base: '', said: '', downAt: 0, send: false, project }).current
  r.project = project
  const cb = useRef({ setText, onSend })
  cb.current = { setText, onSend }
  const me = useRef({ release: () => { setPhase('off'); setVol('') } }).current

  useEffect(() => {
    const off = window.tg.on((ch, p) => {
      if (owner !== me) return
      if (ch === 'dictate:text') {
        if (!p.final) return setVol(String(p.text).trim())
        r.said = join(r.said, String(p.text).trim())
        setVol('')
        cb.current.setText(join(r.base, r.said))
      } else if (ch === 'dictate:redo') {
        r.said = String(p.text).trim()
        setVol('')
        cb.current.setText(join(r.base, r.said))
      } else if (ch === 'dictate:lang') {
        keep(LANG_KEY, { ...langs(), [r.project]: p.lang, '': p.lang })
      } else if (ch === 'dictate:state') {
        if (p.status === 'installing' || p.status === 'recording') return setPhase(p.status === 'recording' ? 'on' : 'installing')
        owner = null
        me.release()
        if (p.status === 'error') toast(p.error)
        else if (r.send && join(r.base, r.said).trim()) cb.current.onSend(join(r.base, r.said))
        r.send = false
      }
    })
    return () => {
      off()
      if (owner === me) { owner = null; void call('dictate:stop', true) } // the pane closed mid-sentence
    }
  }, [])

  const start = (base = text) => {
    if (owner && owner !== me) owner.release()
    owner = me
    Object.assign(r, { base, said: '', send: false })
    setPhase('starting')
    call('dictate:start', langOf(r.project)).catch((e) => {
      if (owner === me) owner = null
      me.release()
      toast(errText(e))
    })
  }
  const stop = (cancel = false) => {
    if (owner !== me) return
    r.downAt = 0
    if (cancel) cb.current.setText(r.base)
    void call('dictate:stop', cancel)
  }
  const press = (send = false) => {
    if (phase === 'off') {
      start()
      r.downAt = Date.now()
    } else {
      r.send = send
      stop()
    }
  }
  const release = () => {
    if (r.downAt && Date.now() - r.downAt > HOLD_MS) stop()
    r.downAt = 0
  }

  /** The composer's keys; true when dictation took it. */
  const heldKey = useRef('')
  const onKeyDown = (e: KeyboardEvent) => {
    if (canDictate && hot(e, 'dictate')) {
      e.preventDefault()
      if (!e.repeat) { heldKey.current = e.code || e.key; press() }
      return true
    }
    if (phase === 'off') return false
    if (e.key === 'Escape') { e.preventDefault(); stop(r.downAt > 0); return true }
    if (hot(e, 'send')) { e.preventDefault(); r.send = true; stop(); return true }
    return false
  }
  const onKeyUp = (e: KeyboardEvent) => {
    const mod = ({ Alt: '⌥', Meta: '⌘', Shift: '⇧', Control: '⌃' } as Record<string, string>)[e.key]
    if (heldKey.current && (heldKey.current === (e.code || e.key) || (mod && bound('dictate').includes(mod)))) {
      heldKey.current = ''
      release()
    }
  }

  const bar = canDictate && (
    <span className="dict">
      {phase !== 'off' && (
        <span className="dhint">
          {phase === 'on' ? <><Meter /><b>{t('Listening')}</b> <small>{t('↩ sends · esc stops')}</small></> : phase === 'installing' ? t('Getting the speech model ready…') : t('Starting…')}
        </span>
      )}
      <button className={phase === 'off' ? 'dmic' : 'dmic on'} aria-label={phase === 'off' ? t('Dictate') : t('Send')} title={phase === 'off' ? bound('dictate') ? kbd(t('Dictate: hold ⌥Space to talk, or tap it')) : t('Dictate') : t('Send')}
        onPointerDown={(e: PointerEvent) => { e.preventDefault(); press(true) }} onPointerUp={release}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
      </button>
    </span>
  )
  return { live: phase !== 'off', vol, start, onKeyDown, onKeyUp, bar }
}

/** How loud the mic is, straight to the bars: 10 updates a second shouldn't re-render the chat. */
function Meter() {
  const el = useRef<HTMLSpanElement>(null)
  useEffect(() => window.tg.on((ch, p) => {
    if (ch !== 'dictate:level' || !el.current) return
    const v = Math.min(1, Math.sqrt(Number(p.level) || 0) * 2)
    ;[...el.current.children].forEach((b, i) => ((b as HTMLElement).style.height = `${3 + v * 11 * [0.6, 1, 0.8, 0.95, 0.5][i]}px`))
  }), [])
  return <span className="meter" ref={el} aria-hidden><i /><i /><i /><i /><i /></span>
}
