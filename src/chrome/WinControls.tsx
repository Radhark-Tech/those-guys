import { getCurrentWindow } from '@tauri-apps/api/window'

// Windows: the native caption buttons are gone with the native title bar (Tauri has no overlay of them), so the top bar
// draws its own at its right end, in the theme's ink.
const glyph = { fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round' as const }

export function WinControls() {
  const win = getCurrentWindow()
  return (
    <div className="wincontrols">
      <button type="button" aria-label="Minimize" title="Minimize" onClick={() => void win.minimize()}>
        <svg viewBox="0 0 10 10" aria-hidden><path d="M0 5.5h10" {...glyph} /></svg>
      </button>
      <button type="button" aria-label="Maximize" title="Maximize" onClick={() => void win.toggleMaximize()}>
        <svg viewBox="0 0 10 10" aria-hidden><rect x=".5" y=".5" width="9" height="9" {...glyph} /></svg>
      </button>
      <button type="button" className="close" aria-label="Close" title="Close" onClick={() => void win.close()}>
        <svg viewBox="0 0 10 10" aria-hidden><path d="M0 0l10 10M10 0L0 10" {...glyph} /></svg>
      </button>
    </div>
  )
}
