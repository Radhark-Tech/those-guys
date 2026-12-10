import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { create } from 'zustand'
import { set, toast } from '../state/store'
import { call, errText } from '../api'
import { t } from '../../shared/i18n'
import type { IconEdit, Project } from '../../shared/types'

const THEME = ['--claude', '--dev', '--tunnel', '--gemini', '--codex', '--db']
const EMOJIS = '🚀 ⚡ 🔥 🌱 💰 📈 🧾 🏠 🎨 🧩 🤖 💬 🃏 🎯 🛠 📦 🧪 🔒 🌐 📱 🎮 🗂 ✨ 🐙 🦊 🍕 ☕ 🎵 📚 🧠'.split(' ')
const STAGE = 224 // the editor's canvas, in CSS pixels

/** Each project's repo icon (its best one, '' for none), asked once per project: a tab's picture until one is picked. */
export const useFound = create<Record<string, string>>(() => ({}))
export function findIcons(ids: string[], again = false) {
  for (const id of ids) {
    if (id in useFound.getState() && !again) continue
    if (!(id in useFound.getState())) useFound.setState({ [id]: '' })
    call('projects:icons', id, true).then((l) => useFound.setState({ [id]: l[0]?.src ?? '' }))
      .catch(() => { const { [id]: _, ...rest } = useFound.getState(); useFound.setState(rest, true) }) // not kept: asked again next time
  }
}
const lookedAt = new Map<string, number>()
/** Back in the app: ask the repos again (a favicon may have changed), at most every 30s for the same tabs (each side of a split asks for its own). */
export function refindIcons(ids: string[]) {
  const k = ids.join()
  if (Date.now() - (lookedAt.get(k) ?? 0) < 30_000) return
  lookedAt.set(k, Date.now())
  findIcons(ids, true)
}

/** A project color as CSS can paint it on a canvas: a theme variable's value, or the picked hex. */
const picked = (color: string) => color.match(/#[0-9a-f]{6}$/i)?.[0] ?? null
const paintable = (color: string) => picked(color) ?? getComputedStyle(document.documentElement).getPropertyValue(color).trim()
const lum = (hex: string) => { const n = parseInt(hex.slice(1, 7), 16); return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 }

// an SVG with only a viewBox can report no natural size: draw it as a square
const sizeOf = (im: HTMLImageElement) => [im.naturalWidth || 256, im.naturalHeight || 256]
const images = new Map<string, HTMLImageElement>()
/** The loaded image for a data URL; `onLoad` runs once it's ready, to draw again. */
function image(src: string, onLoad: () => void) {
  let im = images.get(src)
  if (!im) { im = new Image(); im.src = src; images.set(src, im) }
  if (!im.complete) { im.addEventListener('load', onLoad, { once: true }); im.addEventListener('error', onLoad, { once: true }) }
  return im
}

/** The image once it has loaded (or failed to): saving draws it right away, so it can't still be decoding. */
const loaded = (src: string) => new Promise<void>((ok) => { if (image(src, () => ok()).complete) ok() })

/** A picture scaled to fit 256px, as a PNG: what's kept to edit the icon again (an SVG or ICO too). */
async function shrink(src: string) {
  const im = new Image()
  im.src = src
  await im.decode()
  const [w, h] = sizeOf(im), k = Math.min(1, 256 / Math.max(w, h))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k))
  c.getContext('2d')!.drawImage(im, 0, 0, c.width, c.height)
  return c.toDataURL('image/png')
}

/** Draws the icon on a square canvas of side S: the editor's stage and the saved PNG are the same drawing. `cssBg`: leave the project color's background to the tab's CSS, so it follows the theme. */
export function drawIcon(ctx: CanvasRenderingContext2D, S: number, e: IconEdit, color: string, redraw: () => void, cssBg = false) {
  ctx.clearRect(0, 0, S, S)
  ctx.save()
  ctx.beginPath()
  if (e.shape === 'circle') ctx.arc(S / 2, S / 2, S / 2, 0, Math.PI * 2)
  else ctx.roundRect(0, 0, S, S, e.shape === 'square' ? S * 0.06 : S * 0.24)
  ctx.clip()
  const bg = e.bg === 'project' ? color : e.bg
  if (bg !== 'none' && !(cssBg && e.bg === 'project')) { ctx.fillStyle = bg; ctx.fillRect(0, 0, S, S) }
  const inner = S * (1 - 2 * e.pad), cx = S / 2 + e.x * inner, cy = S / 2 + e.y * inner
  if (e.kind === 'repo' || e.kind === 'file') {
    const im = e.src ? image(e.src, redraw) : null
    if (im?.complete) {
      const [w, h] = sizeOf(im), k = (inner / Math.max(w, h)) * e.zoom
      ctx.imageSmoothingQuality = 'high'
      try { ctx.drawImage(im, cx - (w * k) / 2, cy - (h * k) / 2, w * k, h * k) } catch { /* a picture that won't decode draws nothing */ }
    }
  } else {
    const emoji = e.kind === 'emoji', text = emoji ? e.emoji : e.letter || '?'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = emoji ? `${inner * 0.72 * e.zoom}px "Apple Color Emoji","Segoe UI Emoji",sans-serif` : `700 ${inner * (text.length > 1 ? 0.46 : 0.6) * e.zoom}px ui-rounded, system-ui, sans-serif`
    ctx.fillStyle = bg === 'none' ? color : lum(bg) > 0.55 ? '#14151f' : '#ffffff'
    if (e.bg === 'project' && !emoji) {
      // the project color behind it is the theme's (light or dark): white with a dark edge reads on either
      ctx.fillStyle = '#ffffff'
      ctx.lineJoin = 'round'
      ctx.lineWidth = S * 0.05
      ctx.strokeStyle = 'rgba(0,0,0,.35)'
      ctx.strokeText(text, cx, cy + S * 0.02)
    }
    ctx.fillText(text, cx, cy + S * (emoji ? 0.03 : 0.02))
  }
  ctx.restore()
}

/** A tab's picture: its icon (over the project's color when that's its background, so it follows the theme), else its letter. */
export function TabIcon({ name, src, edit, color }: { name: string; src?: string; edit?: IconEdit; color?: string }) {
  const style = color ? { ['--c' as any]: `var(${color})` } : undefined // where no tab around it sets the color
  const [bad, setBad] = useState('') // a picture that won't load (a Git LFS pointer, an empty file): its letter instead
  return src && src !== bad
    ? <i className="pic" style={style} data-shape={edit?.bg === 'project' ? edit.shape : undefined}><img src={src} alt="" draggable={false} onError={() => setBad(src)} /></i>
    : <i style={style}>{(name.match(/[a-z0-9]/i)?.[0] ?? '?').toUpperCase()}</i>
}

const letterOf = (p: Project) => (p.name.match(/[a-z0-9]/i)?.[0] ?? '?').toUpperCase()
const start = (p: Project, found: { path: string; src: string }[]): IconEdit =>
  found[0] ? { kind: 'repo', src: found[0].src, path: found[0].path, emoji: '🚀', letter: letterOf(p), zoom: 1, x: 0, y: 0, bg: 'none', shape: 'round', pad: 0 }
    : { kind: 'letter', emoji: '🚀', letter: letterOf(p), zoom: 1, x: 0, y: 0, bg: 'project', shape: 'round', pad: 0 }

/** Right-click a tab, Icon and color…: where its picture comes from, how it's framed, and the project's color, with the tab live in the bar. */
export function IconEditor({ project: p, neighbors, onClose }: { project: Project; neighbors: Project[]; onClose: () => void }) {
  const [found, setFound] = useState<{ path: string; src: string }[] | null>(null)
  const [e, setE] = useState<IconEdit | null>(null)
  const [color, setColor] = useState(p.color)
  // nothing picked yet, or Restore default: saving keeps no icon, so the tab follows the repo's icon (or its letter, in its color)
  const [cleared, setCleared] = useState(!p.icon)
  const [, redraw] = useState(0)
  const [busy, setBusy] = useState(false)
  const cv = useRef<HTMLCanvasElement>(null)
  const uploaded = useRef<string | undefined>(undefined)
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const kept = p.iconEdit && (p.iconEdit.kind === 'repo' || p.iconEdit.kind === 'file') ? call('projects:iconSource', p.id).catch(() => '') : Promise.resolve('')
    void Promise.all([call('projects:icons', p.id).catch(() => []), kept]).then(([l, src]) => {
      uploaded.current = p.iconEdit?.kind === 'file' && src ? src : undefined
      setFound(l)
      setE(p.iconEdit ? { ...start(p, l), ...p.iconEdit, src: src || undefined } : start(p, l))
    })
  }, [p.id])
  // the keyboard starts on the picture, so Esc closes and the arrows move it right away
  useEffect(() => stage.current?.focus(), [found])
  useEffect(() => () => images.clear(), [])
  const paint = paintable(color) || '#888'
  const again = () => redraw((n) => n + 1)
  useEffect(() => { if (e && cv.current) drawIcon(cv.current.getContext('2d')!, cv.current.width, e, paint, again) })
  if (!e || !found) return null
  const edit = (patch: Partial<IconEdit>) => { setCleared(false); setE({ ...e, ...patch }) }
  const kind = (k: IconEdit['kind']) => {
    if (k === e.kind) return
    const picture = k === 'repo' || k === 'file'
    const src = k === 'repo' ? found[0]?.src : k === 'file' ? uploaded.current : undefined
    edit({ kind: k, zoom: 1, x: 0, y: 0, src, path: k === 'repo' ? found[0]?.path : undefined, bg: picture ? (e.bg === 'project' ? 'none' : e.bg) : e.bg === 'none' ? 'project' : e.bg })
  }
  const file = async (f: File | undefined) => {
    if (!f) return
    try {
      const src = await shrink(await new Promise<string>((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result as string); r.onerror = no; r.readAsDataURL(f) }))
      uploaded.current = src
      edit({ kind: 'file', src, path: undefined, zoom: 1, x: 0, y: 0, bg: e.bg === 'project' ? 'none' : e.bg })
    } catch { toast(t('That file isn’t an image this app can open.')) }
  }
  const png = (edit: IconEdit, cssBg = true) => { const c = document.createElement('canvas'); c.width = c.height = 64; drawIcon(c.getContext('2d')!, 64, edit, paint, () => {}, cssBg); return c.toDataURL('image/png') }
  const preview = cleared ? undefined : png(e)
  const missingPicture = !cleared && (e.kind === 'repo' || e.kind === 'file') && !e.src
  const save = async () => {
    setBusy(true)
    try {
      if (cleared) set({ projects: await call('projects:style', p.id, color, '') }) // no icon kept: its picture isn't read, so one that won't decode can't stop a color change
      else {
        if (e.src && (e.kind === 'repo' || e.kind === 'file')) await loaded(e.src)
        // keep a small copy of the picture, not the repo's file, so editing later doesn't depend on it
        const kept = e.src && (e.kind === 'repo' || e.kind === 'file') ? { ...e, src: await shrink(e.src) } : { ...e, src: undefined }
        set({ projects: await call('projects:style', p.id, color, png(e), kept) })
      }
      onClose()
    } catch (x) { toast(errText(x)); setBusy(false) }
  }
  const key = (k: ReactKeyboardEvent) => {
    const d = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[k.key]
    if (d) { k.preventDefault(); edit({ x: e.x + d[0] * 0.02, y: e.y + d[1] * 0.02 }) }
    if (k.key === '+' || k.key === '=') edit({ zoom: Math.min(4, e.zoom * 1.08) })
    if (k.key === '-') edit({ zoom: Math.max(0.3, e.zoom / 1.08) })
  }
  const tab = (x: Project, src?: string, edit?: IconEdit) => (
    <span key={x.id} className="ptab" aria-selected={x.id === p.id} style={{ ['--c' as any]: `var(${x.id === p.id ? color : x.color})` }}>
      <TabIcon name={x.name} src={src} edit={edit} /><b>{x.name}</b>
    </span>
  )
  const repo = (x: Project) => useFound.getState()[x.id] || undefined
  const row = [neighbors[0], p, neighbors[1]].filter(Boolean).map((x) => x.id === p.id ? tab(x, preview ?? repo(x), cleared ? undefined : e) : tab(x, x.icon ?? repo(x), x.iconEdit))
  const own = picked(color)
  return (
    <div className="scrim" onMouseDown={(ev) => ev.target === ev.currentTarget && !busy && onClose()}>
      <div className="dlg iconed" role="dialog" aria-label={t('Icon and color · {name}', { name: p.name })} onKeyDown={(ev) => ev.key === 'Escape' && !busy && onClose()}>
        <header>
          <img src={png(e, false)} alt="" width={28} height={28} />
          <div><h3>{t('Icon and color · {name}', { name: p.name })}</h3><small>{p.path}</small></div>
        </header>
        <div className="iecols">
          <div>
            <div className="iestage" ref={stage} tabIndex={0} aria-label={t('Drag or use the arrow keys to position the picture')} onKeyDown={key}
              onPointerDown={(ev) => { drag.current = { x: ev.clientX, y: ev.clientY, ox: e.x, oy: e.y }; ev.currentTarget.setPointerCapture(ev.pointerId) }}
              onPointerMove={(ev) => { const d = drag.current; if (!d) return; const inner = STAGE * (1 - 2 * e.pad); edit({ x: d.ox + (ev.clientX - d.x) / inner, y: d.oy + (ev.clientY - d.y) / inner }) }}
              onPointerUp={() => (drag.current = null)}
              onWheel={(ev) => edit({ zoom: Math.min(4, Math.max(0.3, e.zoom * Math.exp(-ev.deltaY * 0.0015))) })}>
              <canvas ref={cv} width={STAGE * 2} height={STAGE * 2} />
            </div>
            <input type="range" className="iezoom" min={0.3} max={4} step={0.01} value={e.zoom} onChange={(ev) => edit({ zoom: +ev.target.value })} aria-label={t('Zoom')} />
            <small className="iehint">{t('Drag to position · scroll or use the slider to zoom')}</small>
          </div>
          <div className="iefields">
            <div className="segs" role="group" aria-label={t('Image')}>
              {([['repo', t('From the project')], ['emoji', t('Emoji')], ['letter', t('Letter')], ['file', t('File')]] as const).map(([k, label]) => (
                <button key={k} aria-pressed={e.kind === k} onClick={() => kind(k)}>{label}</button>
              ))}
            </div>
            {e.kind === 'repo' && (found.length ? (
              <div className="iefound">
                {found.map((f) => <button key={f.path} aria-pressed={e.path ? e.path === f.path : e.src === f.src} onClick={() => edit({ src: f.src, path: f.path, zoom: 1, x: 0, y: 0 })}><img src={f.src} alt="" /><code>{f.path}</code></button>)}
              </div>
            ) : <p className="iemuted">{t('No icon in {path}. Try an emoji, the letter or a file.', { path: p.path })}</p>)}
            {e.kind === 'emoji' && <div className="ieemoji">{EMOJIS.map((m) => <button key={m} aria-pressed={e.emoji === m} aria-label={m} onClick={() => edit({ emoji: m })}>{m}</button>)}</div>}
            {e.kind === 'letter' && <input className="onbin ieletter" maxLength={2} value={e.letter} onChange={(ev) => edit({ letter: ev.target.value.toUpperCase() })} aria-label={t('Up to 2 characters')} />}
            {e.kind === 'file' && (
              <label className="iedrop" onDragOver={(ev) => ev.preventDefault()} onDrop={(ev) => { ev.preventDefault(); void file(ev.dataTransfer.files[0]) }}>
                {t('Drop an image here or choose a file')}
                <input type="file" accept="image/*,.ico" aria-label={t('Drop an image here or choose a file')} onChange={(ev) => void file(ev.target.files?.[0])} />
              </label>
            )}
            <div className="iegrid">
              <span>{t('Icon background')}</span>
              <div className="iesw">
                <button className="none" aria-pressed={e.bg === 'none'} aria-label={t('No background')} title={t('No background')} onClick={() => edit({ bg: 'none' })} />
                <button style={{ background: paint }} aria-pressed={e.bg === 'project'} aria-label={t('Project color')} title={t('Project color')} onClick={() => edit({ bg: 'project' })} />
                {['#ffffff', '#14151f'].map((c) => <button key={c} style={{ background: c }} aria-pressed={e.bg === c} aria-label={c} onClick={() => edit({ bg: c })} />)}
                <label className="own" title={t('Another color')} data-on={e.bg.startsWith('#') && !['#ffffff', '#14151f'].includes(e.bg)}>
                  <input type="color" value={e.bg.startsWith('#') ? e.bg : '#7c83ff'} onChange={(ev) => edit({ bg: ev.target.value })} aria-label={t('Another color')} />
                </label>
              </div>
              <span>{t('Shape')}</span>
              <div className="segs" role="group" aria-label={t('Shape')}>
                {([['round', t('Rounded')], ['circle', t('Circle')], ['square', t('Square')]] as const).map(([k, label]) => <button key={k} aria-pressed={e.shape === k} onClick={() => edit({ shape: k })}>{label}</button>)}
              </div>
              <span title={t('Its letter, menus and dots')}>{t('Project color')}</span>
              <div className="iesw">
                {THEME.map((c) => <button key={c} style={{ background: `var(${c})` }} aria-pressed={color === c} aria-label={c.slice(2)} onClick={() => setColor(c)} />)}
                <label className="own" title={t('Another color')} data-on={!!own} style={own ? { background: own } : undefined}>
                  <input type="color" value={own ?? '#7c83ff'} onChange={(ev) => setColor(`--pick, ${ev.target.value}`)} aria-label={t('Another color')} />
                </label>
              </div>
              <span>{t('Margin')}</span>
              <input type="range" min={0} max={0.3} step={0.01} value={e.pad} onChange={(ev) => edit({ pad: +ev.target.value })} aria-label={t('Margin')} />
            </div>
            <div className="iepreview" aria-hidden>
              <div className="ptabs">{row}</div>
              <div className="ptabs compact">{row}</div>
            </div>
          </div>
        </div>
        <div className="acts">
          <button className="btn ghost" style={{ marginRight: 'auto' }} onClick={() => { setE(start(p, found)); setCleared(true) }}>{t('Restore default')}</button>
          <button className="btn ghost" onClick={onClose} disabled={busy}>{t('Cancel')}</button>
          <button className="btn go" onClick={save} disabled={busy || missingPicture}>{t('Save')}</button>
        </div>
      </div>
    </div>
  )
}
