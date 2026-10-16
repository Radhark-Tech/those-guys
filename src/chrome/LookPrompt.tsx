import { useEffect, useState } from 'react'
import { OS } from '../api'
import { create } from 'zustand'
import { useLook, loadLook, type Detected } from '../look'
import { toast } from '../state/store'
import { t } from '../../shared/i18n'
import { setEditorPref } from '../code/editorPrefs'

const useLookPrompt = create<{ open: boolean; found: Detected[] }>(() => ({ open: false, found: [] }))

/** Open the prompt from the Code tab's ◐ button. */
export async function openLookPrompt(force = false) {
  const found: Detected[] = await window.tg.call('look:detect')
  if (!found.length) {
    if (force) toast(t('No VS Code, Cursor, VSCodium or Windsurf settings found on {machine}.', { machine: OS.machine }))
    return
  }
  useLookPrompt.setState({ open: true, found })
}

/** Import an editor's look and apply it everywhere; the toast says what came over. */
export async function importEditorLook(product: string) {
  const l = await window.tg.call('look:import', product)
  await applyImported()
  toast(`${t('Imported your {name} look', { name: l.name })}${l.colorTheme ? `: ${l.colorTheme.label}` : ''}${l.iconTheme ? `, ${l.iconTheme.label}` : ''}`)
}

async function applyImported() {
  await loadLook()
  const look = useLook.getState().look
  // its color theme becomes the editor's theme (the app keeps its own)
  const th = look?.colorTheme && !look.colorTheme.builtin && (await window.tg.call('look:themes')).find((x) => x.label === look.colorTheme!.label)
  if (th) await setEditorPref({ theme: { id: th.id, label: th.label, uiTheme: th.uiTheme } })
  const { applyLook } = await import('../code/vscode') // only loads the editor bundle if the Code tab is used
  await applyLook()
}

export function LookPrompt() {
  const { open, found } = useLookPrompt()
  const look = useLook((s) => s.look)
  const [pick, setPick] = useState<string>('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) setPick(look?.product ?? found[0]?.product ?? '')
  }, [open])
  if (!open) return null
  const close = () => useLookPrompt.setState({ open: false })
  const run = async () => {
    setBusy(true)
    try {
      await importEditorLook(pick)
      close()
    } catch (e: any) {
      toast(e?.message ?? t('Import failed'))
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    await window.tg.call('look:remove')
    await loadLook()
    const { applyLook } = await import('../code/vscode')
    await applyLook()
    toast(t('Back to the those guys look'))
    close()
  }

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg lookdlg" role="dialog" aria-label={t('Import your editor look')}>
        <h3>{found.length === 1 ? t('Bring your {name} look?', { name: found[0].name }) : t('Bring your editor look?')}</h3>
        <p>{t("Your fonts, color theme and file icons, so the editor and terminals feel like the ones you already use. It's copied from {machine}; nothing is sent anywhere and your editor isn't changed.", { machine: OS.machine })}</p>
        <div className="lookopts" role="radiogroup">
          {found.map((d) => (
            <label key={d.product} className={`lookopt${pick === d.product ? ' on' : ''}`}>
              <input type="radio" name="lookfrom" checked={pick === d.product} onChange={() => setPick(d.product)} />
              <b>{d.name}</b>
              <span><i>{t('Theme')}</i>{d.colorTheme}{!d.found.color && <em> · {t('not found, keeps ours')}</em>}</span>
              <span><i>{t('Icons')}</i>{d.iconTheme ?? t('none')}{d.iconTheme && !d.found.icons && <em> · {t('not found')}</em>}</span>
              <span><i>{t('Font')}</i>{d.editorFont ?? t('VS Code default')}{d.editorFontSize ? ` · ${d.editorFontSize}px` : ''}{d.terminalFont ? ` · terminal: ${d.terminalFont}` : ''}</span>
            </label>
          ))}
        </div>
        <div className="acts">
          {look && <button className="btn ghost" onClick={remove} style={{ marginRight: 'auto' }}>{t('Remove imported look')}</button>}
          <button className="btn ghost" onClick={close}>{t('Not now')}</button>
          <button className="btn go" onClick={run} disabled={busy || !pick} autoFocus>{busy ? t('Importing…') : look ? t('Import again') : t('Import look')}</button>
        </div>
      </div>
    </div>
  )
}
