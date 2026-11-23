import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { MeetingLang } from '../shared/types'
import { t } from '../shared/i18n'
import { send } from './chats'
import { askMic, helper, oldMac, oldMacError } from './meetings'
import { log } from './log'

/**
 * Dictation into a composer: meetingd's `dictate` on the default mic. Events: `dictate:state` {status, error?},
 * `dictate:text` {text, final} (an utterance: partials grow it, final ends it), `dictate:level` {level};
 * `dictate:redo` {text} and `dictate:lang` {lang} once it hears it's the other language (pt-BR / en-US).
 * One at a time; starting again ends the one before, quietly.
 */
let cur: ChildProcess | null = null
let endedAt = 0
/** Ours is the mic in use: dictating, or just stopped (the mic watcher looks every 2s). */
export const dictating = () => !!cur || Date.now() - endedAt < 5000

export async function startDictation(lang: MeetingLang) {
  if (oldMac()) throw oldMacError()
  if (process.platform !== 'darwin' || !existsSync(helper())) throw new Error(t("The recorder isn't built: run pnpm meetingd (needs macOS 26 and Xcode)."))
  await askMic()
  cur?.kill() // another composer's: it already let go
  const proc = spawn(helper(), ['dictate', lang], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  cur = proc
  let error = ''
  const mine = () => cur === proc // a cancelled one's last lines don't land in the next
  createInterface({ input: proc.stdout! }).on('line', (l) => {
    let ev: any
    try {
      ev = JSON.parse(l)
    } catch {
      return log('meetingd', l)
    }
    if (!mine()) return
    if (ev.t === 'seg') send('dictate:text', { text: String(ev.text ?? ''), final: !!ev.final })
    else if (ev.t === 'redo') send('dictate:redo', { text: String(ev.text ?? '') }) // it was the other language: what was said, in it
    else if (ev.t === 'lang') send('dictate:lang', { lang: ev.lang })
    else if (ev.t === 'level') send('dictate:level', { level: Number(ev.me) || 0 })
    else if (ev.t === 'status' && (ev.s === 'installing' || ev.s === 'recording')) send('dictate:state', { status: ev.s })
    else if (ev.t === 'error') error = String(ev.text)
  })
  proc.stderr!.on('data', (d) => log('meetingd', String(d).trim()))
  proc.on('error', (err) => (error = err.message))
  proc.on('close', (code) => {
    endedAt = Date.now()
    if (!mine()) return
    cur = null
    send('dictate:state', code ? { status: 'error', error: error || t('The recorder stopped unexpectedly (exit {code}).', { code }) } : { status: 'stopped' })
  })
}

/** Stop listening: what was still being heard comes out first; `cancel` drops it and says nothing more. */
export function stopDictation(cancel = false) {
  const proc = cur
  if (!proc) return
  if (cancel) {
    cur = null
    proc.kill()
    send('dictate:state', { status: 'stopped' })
  } else proc.stdin?.end('stop\n')
}
