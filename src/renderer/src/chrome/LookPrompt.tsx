import { useEffect, useState } from 'react'
import { OS } from '../api'
import { create } from 'zustand'
import { useLook, loadLook, type Detected } from '../look'
import { toast } from '../state/store'

const useLookPrompt = create<{ open: boolean; found: Detected[] }>(() => ({ open: false, found: [] }))

/** Open the prompt from the Code tab's ◐ button. */
export async function openLookPrompt(force = false) {
  const found: Detected[] = await window.tg.call('look:detect')
  if (!found.length) {
    if (force) toast(`No VS Code, Cursor, VSCodium or Windsurf settings found on ${OS.machine}.`)
    return
  }
  useLookPrompt.setState({ open: true, found })
}

/** Import an editor's look and apply it everywhere; the toast says what came over. */
export async function importEditorLook(product: string) {
  const l = await window.tg.call('look:import', product)
  await applyImported()
  toast(`Imported your ${l.name} look${l.colorTheme ? `: ${l.colorTheme.label}` : ''}${l.iconTheme ? `, ${l.iconTheme.label}` : ''}`)
}

async function applyImported() {
  await loadLook()
  const look = useLook.getState().look
  // match the app's light/dark chrome to the imported theme
  if (look?.colorTheme) document.documentElement.dataset.theme = look.colorTheme.uiTheme === 'vs' || look.colorTheme.uiTheme === 'hc-light' ? 'light' : 'dark'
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
      toast(e?.message ?? 'Import failed')
    } finally {
      setBusy(false)
    }
  }
  const remove = async () => {
    await window.tg.call('look:remove')
    await loadLook()
    delete document.documentElement.dataset.theme
    const { applyLook } = await import('../code/vscode')
    await applyLook()
    toast('Back to the those guys look')
    close()
  }

  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg lookdlg" role="dialog" aria-label="Import your editor look">
        <h3>Bring your {found.length === 1 ? found[0].name : 'editor'} look?</h3>
        <p>Your fonts, color theme and file icons, so the editor and terminals feel like the ones you already use. It's copied from {OS.machine}; nothing is sent anywhere and your editor isn't changed.</p>
        <div className="lookopts" role="radiogroup">
          {found.map((d) => (
            <label key={d.product} className={`lookopt${pick === d.product ? ' on' : ''}`}>
              <input type="radio" name="lookfrom" checked={pick === d.product} onChange={() => setPick(d.product)} />
              <b>{d.name}</b>
              <span><i>Theme</i>{d.colorTheme}{!d.found.color && <em> · not found, keeps ours</em>}</span>
              <span><i>Icons</i>{d.iconTheme ?? 'none'}{d.iconTheme && !d.found.icons && <em> · not found</em>}</span>
              <span><i>Font</i>{d.editorFont ?? 'VS Code default'}{d.editorFontSize ? ` · ${d.editorFontSize}px` : ''}{d.terminalFont ? ` · terminal: ${d.terminalFont}` : ''}</span>
            </label>
          ))}
        </div>
        <div className="acts">
          {look && <button className="btn ghost" onClick={remove} style={{ marginRight: 'auto' }}>Remove imported look</button>}
          <button className="btn ghost" onClick={close}>Not now</button>
          <button className="btn go" onClick={run} disabled={busy || !pick} autoFocus>{busy ? 'Importing…' : look ? 'Import again' : 'Import look'}</button>
        </div>
      </div>
    </div>
  )
}
