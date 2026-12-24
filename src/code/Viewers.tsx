import { useEffect, useRef, useState } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { sanitize } from '../html'
import { monaco, fenceLanguage } from './vscode'
import { refs, openFile, abs, rel } from './codeStore'
import { t } from '../../shared/i18n'

/** A file's bytes through the editor's file provider (open projects only). */
async function bytes(path: string): Promise<Uint8Array> {
  const r = await window.tg.call('fsp:read', path)
  if (!r.ok) throw new Error(r.message)
  return r.value
}
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml' }
const toUrl = (path: string, b: Uint8Array) => URL.createObjectURL(new Blob([b as BlobPart], { type: MIME[path.split('.').pop()!.toLowerCase()] ?? '' }))
const blobUrl = async (path: string) => toUrl(path, await bytes(path))

/** Images, VS Code style: fit to the pane on a checkerboard; click for actual size. */
export function ImageView({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const [actual, setActual] = useState(false)
  const [size, setSize] = useState<{ w: number; h: number; bytes: number } | null>(null)
  useEffect(() => {
    let u = ''
    setUrl(null)
    setErr('')
    bytes(path)
      .then((b) => {
        u = toUrl(path, b)
        setSize({ w: 0, h: 0, bytes: b.byteLength })
        setUrl(u)
      })
      .catch((e) => setErr(e.message))
    return () => URL.revokeObjectURL(u)
  }, [path])
  return (
    <div className="imgview">
      {err && <div className="empty">{err}</div>}
      {url && (
        <div className={`imgwrap${actual ? ' actual' : ''}`} onClick={() => setActual(!actual)} title={actual ? t('Click to fit') : t('Click for actual size')}>
          <img src={url} alt={path.split('/').pop()} onLoad={(e) => { const { naturalWidth: w, naturalHeight: h } = e.currentTarget; setSize((s) => ({ bytes: s?.bytes ?? 0, w, h })) }} />
        </div>
      )}
      {size && <div className="imgmeta">{size.w ? `${size.w} × ${size.h} · ` : ''}{size.bytes < 1024 ? `${size.bytes} B` : size.bytes < 1048576 ? `${(size.bytes / 1024).toFixed(1)} KB` : `${(size.bytes / 1048576).toFixed(1)} MB`}</div>}
    </div>
  )
}

const dir = (p: string) => p.slice(0, p.lastIndexOf('/'))
/** Resolve a link in a Markdown file against its folder. */
const resolve = (from: string, href: string) => {
  const out: string[] = []
  for (const part of `${dir(from)}/${decodeURI(href.split('#')[0])}`.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '.') out.push(part)
  }
  return out.join('/')
}
const external = (href: string) => /^[a-z][a-z0-9+.-]+:/i.test(href) // not C: (a Windows drive)

/** Markdown, rendered like VS Code's preview; follows unsaved edits as you type in the source tab. */
export function MdView({ pid, path }: { pid: string; path: string }) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const model = refs.get(path)?.object.textEditorModel
    if (!model) return
    let seq = 0
    const urls: string[] = []
    const render = async () => {
      const n = ++seq
      const html = sanitize(await marked.parse(model.getValue(), { gfm: true }), true)
      const el = host.current
      if (!el || n !== seq) return
      el.innerHTML = html
      // code blocks in the editor's colors
      el.querySelectorAll('pre > code').forEach((c) => {
        const tag = [...c.classList].find((k) => k.startsWith('language-'))?.slice(9).toLowerCase()
        const lang = tag && fenceLanguage(tag)
        if (lang) monaco.editor.colorize(c.textContent ?? '', lang, {}).then((h) => n === seq && (c.innerHTML = DOMPurify.sanitize(h))).catch(() => {})
      })
      // relative images come from the project
      el.querySelectorAll('img').forEach((img) => {
        const src = img.getAttribute('src')
        if (!src || external(src) || src.startsWith('#')) return
        img.removeAttribute('src')
        blobUrl(resolve(path, src)).then((u) => (urls.push(u), n === seq && (img.src = u))).catch(() => {})
      })
      el.querySelectorAll('a[href^="http"]').forEach((a) => a.setAttribute('target', '_blank'))
    }
    render()
    let t: ReturnType<typeof setTimeout> | undefined
    const sub = model.onDidChangeContent(() => {
      clearTimeout(t)
      t = setTimeout(render, 150)
    })
    return () => {
      sub.dispose()
      clearTimeout(t)
      seq++
      urls.forEach((u) => URL.revokeObjectURL(u))
    }
  }, [path])

  // links: other files open in tabs, anchors scroll, the web goes to your browser
  const click = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a')
    const href = a?.getAttribute('href')
    if (!href || /^https?:/.test(href)) return
    e.preventDefault()
    if (href.startsWith('#')) {
      const id = decodeURIComponent(href.slice(1)).toLowerCase()
      const h = [...host.current!.querySelectorAll('h1,h2,h3,h4,h5,h6')].find((x) => slug(x.textContent ?? '') === id)
      h?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    } else if (!external(href)) {
      const target = resolve(path, href)
      if (target.startsWith(abs(pid, ''))) openFile(pid, target)
    }
  }
  return (
    <div className="mdview" onClick={click} title={rel(pid, path)}>
      <div className="mdbody" ref={host} />
    </div>
  )
}

/** GitHub's heading anchors: lowercase, punctuation dropped, spaces to dashes. */
const slug = (s: string) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-')
