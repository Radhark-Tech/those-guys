import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { create } from 'zustand'
import type { EditorTheme } from '../../shared/contracts'
import { t } from '../../shared/i18n'
import { APP_THEMES } from './theme'
import { previewTheme, type EditorThemePick } from './vscode'
import { editorPrefs, setEditorPref } from './editorPrefs'
import { openLookPrompt } from '../chrome/LookPrompt'
import { fuzzy } from './QuickOpen'
import { Ci } from './Ci'

/* The Code tab's palette button: VS Code's color theme picker. Arrow keys preview, Enter keeps, Esc puts the old one back.
   Only the editor changes; the app keeps the theme picked in Settings. */

const usePicker = create<{ open: boolean }>(() => ({ open: false }))
export const openThemePicker = () => usePicker.setState({ open: true })

type Row = { key: string; pick: EditorThemePick | null; label: string; hint?: string; group: string }
const kind = (ui: string) => (/hc/.test(ui) ? 'hc' : /dark|black/.test(ui) ? 'dark' : 'light')

export function ThemePicker() {
  const open = usePicker((s) => s.open)
  return open ? <Picker /> : null
}

function Picker() {
  const [q, setQ] = useState('')
  const [themes, setThemes] = useState<EditorTheme[]>([])
  const was = useRef(editorPrefs().theme ?? null)
  const [sel, setSel] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => void window.tg.call('look:themes').then(setThemes).catch(() => {}), [])

  const groups: Record<string, string> = { dark: t('dark themes'), light: t('light themes'), hc: t('high contrast themes') }
  const rows = useMemo(() => {
    const all: Row[] = [
      { key: 'follow', pick: null, label: t('Follow the app theme'), group: '' },
      ...[...APP_THEMES.map((x) => ({ ...x, ext: 'those guys' })), ...themes.slice().sort((a, b) => a.label.localeCompare(b.label))]
        .map((x) => ({ key: x.id, pick: { id: x.id, label: x.label, uiTheme: x.uiTheme }, label: x.label, hint: x.ext === x.label || x.id.startsWith('app:') ? undefined : x.ext, group: groups[kind(x.uiTheme)] }))
        .sort((a, b) => ['dark', 'light', 'hc'].indexOf(kind(a.pick.uiTheme)) - ['dark', 'light', 'hc'].indexOf(kind(b.pick.uiTheme))),
    ]
    return q ? all.filter((r) => fuzzy(q, `${r.label} ${r.hint ?? ''}`) > 0) : all
  }, [themes, q])

  // start on the current theme
  useEffect(() => {
    if (!q) setSel(Math.max(0, rows.findIndex((r) => (r.pick?.id ?? null) === (was.current?.id ?? null))))
  }, [themes.length])
  useEffect(() => {
    const r = rows[sel]
    if (!r) return
    const id = setTimeout(() => previewTheme(r.pick), 60) // holding an arrow key doesn't load every theme on the way
    list.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' })
    return () => clearTimeout(id)
  }, [sel, rows])

  const close = () => usePicker.setState({ open: false })
  const cancel = () => (previewTheme(undefined), close())
  const keep = (r?: Row) => {
    if (!r) return
    void setEditorPref({ theme: r.pick ?? undefined }).then(() => previewTheme(undefined))
    close()
  }

  return (
    <div className="scrim qscrim" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div className="qopen" role="dialog" aria-label={t('Change the VS Code theme')}>
        <input autoFocus value={q} placeholder={t('Select a color theme for the editor (↑↓ to preview)')} aria-label={t('Change the VS Code theme')}
          onChange={(e) => (setQ(e.target.value), setSel(0))}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(rows.length - 1, s + 1)) }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)) }
            if (e.key === 'Enter') keep(rows[sel])
            if (e.key === 'Escape') cancel()
          }} />
        <div className="qlist" ref={list}>
          {rows.map((r, i) => (
            <Fragment key={r.key}>
              {r.group && r.group !== rows[i - 1]?.group && <div className="qgrp">{r.group}</div>}
              <button data-i={i} className={`qitem${i === sel ? ' on' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => keep(r)}>
                {(r.pick?.id ?? null) === (was.current?.id ?? null) ? <Ci name="check" /> : <span className="cdi" style={{ width: 16 }} />}
                <b>{r.label}</b>
                {r.hint && <small>{r.hint}</small>}
              </button>
            </Fragment>
          ))}
          {!rows.length && <div className="qgrp">{t('No matching themes')}</div>}
        </div>
        <div className="qfoot">
          <button onClick={() => (cancel(), void openLookPrompt(true))}><Ci name="cloud-download" />{t('Import fonts and icons from VS Code…')}</button>
        </div>
      </div>
    </div>
  )
}
