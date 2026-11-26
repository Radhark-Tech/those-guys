import { useEffect, useRef, useState } from 'react'
import { call, errText } from '../api'
import { closePop, confirmDlg, useUi } from '../ui'
import { toast, useApp } from '../state/store'
import { openMeeting, refreshMeetings } from '../state/actions'
import { t, dateLocale } from '../../shared/i18n'
import type { Meeting, MeetingImport } from '../../shared/types'
import { hm, who } from './Calendar'

/* A meeting handed to someone else as one Markdown file (shared/meetingFile.ts), and one of those taken in. */

export const SHARE = 'M12 15V3.5M7.5 8L12 3.5 16.5 8M5 12.5v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6'
const IMPORT = 'M12 3.5V15M7.5 10.5L12 15l4.5-4.5M5 12.5v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6'

/** Share meeting: its file saved somewhere, or copied to paste anywhere. */
export function ShareMeeting({ m, hasNotes }: { m: Meeting; hasNotes: boolean }) {
  const [notes, setNotes] = useState(false)
  const [busy, setBusy] = useState(false)
  const go = async (then: (f: { name: string; text: string }) => Promise<unknown>) => {
    setBusy(true)
    try {
      await then(await call('meetings:export', m.id, notes))
    } catch (err) {
      toast(errText(err))
    } finally {
      setBusy(false)
    }
  }
  const save = () => go(async (f) => (await call('files:saveCopy', f.name, new TextEncoder().encode(f.text))) && (closePop(), toast(t('Saved {name}.', { name: f.name }))))
  const copy = () => go(async (f) => (await navigator.clipboard.writeText(f.text), closePop(), toast(t('Copied: paste it anywhere, or into Meetings to import it.'))))
  return (
    <div className="mslack">
      <b>{t('Share meeting')}</b>
      <small>{t('Its summary and transcript as one Markdown file. It reads fine anywhere, and whoever has Those guys drops it into Meetings to import it. The audio and the screens stay on this computer.')}</small>
      {hasNotes && <label className="mchk"><input type="checkbox" checked={notes} onChange={(e) => setNotes(e.target.checked)} />{t('Include my notes')}</label>}
      <div className="mrow">
        <button className="btn go" disabled={busy} onClick={save}>{t('Save…')}</button>
        <button className="btn" disabled={busy} onClick={copy}>{t('Copy')}</button>
      </div>
    </div>
  )
}

/** The import dialog's body: what the file holds and the event to link it to. `pick.key` is read when the dialog is confirmed. */
function ImportBody({ info, pick }: { info: MeetingImport; pick: { key: string } }) {
  const [key, setKey] = useState(pick.key)
  const set = (k: string) => { pick.key = k; setKey(k) }
  const day = new Date(info.startedAt).toLocaleDateString(dateLocale(), { weekday: 'short', day: 'numeric', month: 'short' })
  return (
    <div className="mimp">
      <p>{[t('Shared by {name}', { name: info.by }), `${day} ${hm(info.startedAt)}`, info.summary && t('Summary'), info.lines > 0 && t('Transcript ({n} lines)', { n: info.lines })].filter(Boolean).join(' · ')}</p>
      {info.dup && <div className="wban warn">{t('You imported this meeting before. Importing it again replaces its summary and transcript.')}</div>}
      {info.events.length > 0 && (
        <>
          <b>{t('Link it to an event on your calendar')}</b>
          <div className="mevs" role="radiogroup" aria-label={t('Link it to an event on your calendar')}>
            {info.events.map((e, i) => (
              <label key={e.key}>
                <input type="radio" name="mimp" checked={key === e.key} onChange={() => set(e.key)} />
                <span>{e.title}<small>{i === 0 && info.best && <em>{t('Best match')}</em>}{[e.label, who(e)].filter(Boolean).join(' · ')}</small></span>
                <time>{hm(e.start)} – {hm(e.end)}</time>
              </label>
            ))}
            <label><input type="radio" name="mimp" checked={!key} onChange={() => set('')} /><span>{info.dup ? t('Leave it as it is') : t('Don’t link it')}</span></label>
          </div>
        </>
      )}
    </div>
  )
}

/** A shared meeting's file, read: ask where it goes, then take it in and open it. */
export async function importMeeting(text: string) {
  try {
    const info = await call('meetings:importInfo', text)
    const pick = { key: info.best && !info.dup ? info.events[0].key : '' }
    confirmDlg({
      title: t('Import “{title}”', { title: info.title }), body: <ImportBody info={info} pick={pick} />, yes: info.dup ? t('Replace') : t('Import'), form: { no: t('Cancel') },
      onYes: async () => {
        const m = await call('meetings:import', text, pick.key || undefined)
        await refreshMeetings()
        openMeeting(m.id)
        toast(t('Imported “{title}”.', { title: m.title }))
      },
    })
  } catch (err) {
    toast(errText(err))
  }
}

const isFile = (f: File) => /\.(md|markdown|txt)$/i.test(f.name)
const SHARED = /^\s*---\r?\nthose-guys: meeting\//

/** Meetings' "Import" button: pick the file someone shared. */
export function ImportButton() {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <button className="ib" title={t('Import a meeting someone shared with you (or drop its file here)')} aria-label={t('Import a meeting')} onClick={() => input.current?.click()}>
        <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={IMPORT} /></svg>
      </button>
      <input ref={input} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void f.text().then(importMeeting) }} />
    </>
  )
}

/** A shared meeting's file dropped on Meetings (not on the chat beside, which takes files itself), or its text pasted there: `over` while one is dragged in. */
export function useImportDrop() {
  const [over, setOver] = useState(false)
  useEffect(() => {
    const paste = (e: ClipboardEvent) => {
      const ui = useUi.getState()
      if (useApp.getState().view !== 'meetings' || ui.confirm || ui.pop || (e.target as Element).closest?.('input, textarea, [contenteditable]:not([contenteditable="false"])')) return
      const text = e.clipboardData?.getData('text/plain') ?? ''
      if (SHARED.test(text)) (e.preventDefault(), void importMeeting(text))
    }
    addEventListener('paste', paste)
    return () => removeEventListener('paste', paste)
  }, [])
  const mine = (e: React.DragEvent) => e.dataTransfer.types.includes('Files') && !(e.target as Element).closest('.pane')
  return {
    over,
    on: {
      onDragOver: (e: React.DragEvent) => { if (mine(e)) (e.preventDefault(), setOver(true)) },
      onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false) },
      onDrop: (e: React.DragEvent) => {
        setOver(false)
        const f = mine(e) && [...e.dataTransfer.files].find(isFile)
        if (!f) return
        e.preventDefault()
        void f.text().then(importMeeting)
      },
    },
  }
}
