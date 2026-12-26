// Small helpers the phone's screens share: the link as a module singleton, assets as blob URLs, markdown, times, dictation.
import { useEffect, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { createLink } from './link'
import { dateLocale, getLang, t } from '../../shared/i18n'

export const link = createLink()

/** The last answers, kept for this tab (sessionStorage outlives Chrome discarding a backgrounded page, and ends with
 *  the tab): coming back shows them at once while the link reconnects, instead of a gate and spinners. */
export function cached<T>(key: string): T | null {
  try { return JSON.parse(sessionStorage.getItem(`tg:${key}`) ?? 'null') as T | null } catch { return null }
}
export function keep(key: string, v: unknown) {
  try { sessionStorage.setItem(`tg:${key}`, JSON.stringify(v)) } catch { /* full: the screen just loads fresh next time */ }
}

/** Re-runs `load` on mount, when the link comes back, and on the named events (debounced); with a `key`, starts from
 *  the last answer kept for this tab. */
export function useLive<T>(load: () => Promise<T>, events: string[], deps: unknown[] = [], key?: string): [T | null, () => void, string | null] {
  const [v, setV] = useState<T | null>(() => (key ? cached<T>(key) : null))
  const [err, setErr] = useState<string | null>(null)
  const ref = useRef(load)
  ref.current = load
  const run = () => void ref.current().then((x) => (setV(x), setErr(null), key && keep(key, x)), (e) => setErr(String(e?.message ?? e)))
  useEffect(() => {
    run()
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = link.on((ch) => {
      if (ch !== 'link:online' && !events.includes(ch)) return
      clearTimeout(timer)
      timer = setTimeout(run, 250)
    })
    return () => (off(), clearTimeout(timer))
  }, deps) // eslint-disable-line react-hooks/exhaustive-deps
  return [v, run, err]
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', html: 'text/html', htm: 'text/html', md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
export const extOf = (name: string) => (name.match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase()
export const mimeOf = (name: string) => MIME[extOf(name)] ?? 'application/octet-stream'
export const isImage = (name: string) => /^image\//.test(mimeOf(name))
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/')
export const outUrl = (pid: string, name: string) => `tg-asset://out/${encodeURIComponent(pid)}/${enc(name)}`
export const imgUrl = (name: string) => `tg-asset://img/${enc(name)}`
export const meetUrl = (id: string, file: string) => `tg-asset://meet/${encodeURIComponent(id)}/${enc(file)}`

/** A file's bytes from the computer, once per URL while the page lives. `v`: when the file was written, so one written again is fetched again. */
const blobs = new Map<string, Promise<Blob>>()
const keyOf = (url: string, v?: number) => (v ? `${url}@${v}` : url)
export function fetchBlob(url: string, name = url, v?: number): Promise<Blob> {
  const key = keyOf(url, v)
  let p = blobs.get(key)
  if (!p) {
    p = link.call<Uint8Array | null>('remote:asset', url).then((b) => {
      if (!b) throw new Error(t('File not found'))
      return new Blob([b as BlobPart], { type: mimeOf(name) })
    })
    p.catch(() => blobs.delete(key))
    blobs.set(key, p)
  }
  return p
}
const urls = new Map<string, string>()
export function useBlobUrl(url: string | null, name?: string, v?: number): string | null {
  const key = url && keyOf(url, v)
  const [u, setU] = useState<string | null>(key ? urls.get(key) ?? null : null)
  useEffect(() => {
    if (!url || !key || urls.has(key)) return void setU(key ? urls.get(key)! : null)
    let on = true
    const load = () => void fetchBlob(url, name, v).then((b) => {
      const made = urls.get(key) ?? URL.createObjectURL(b)
      urls.set(key, made)
      if (on) setU(made)
    }, () => {})
    load()
    const off = link.on((ev) => { if (ev === 'link:online' && !urls.has(key)) load() }) // asked for with the link down
    return () => ((on = false), off())
  }, [key])
  return u
}

marked.setOptions({ gfm: true, breaks: false })
/** Parsed once per text: a busy chat re-renders often, and re-parsing every message each time made typing lag. */
const mdCache = new Map<string, string>()
export function md(text: string): string {
  let html = mdCache.get(text)
  if (html == null) {
    if (mdCache.size > 2000) mdCache.clear() // ponytail: crude bound, LRU if long sessions thrash it
    mdCache.set(text, (html = render(text)))
  }
  return html
}
// in the sanitizer, not on its output: text replaced afterwards could end an attribute and turn into markup
DOMPurify.addHook('afterSanitizeAttributes', (n) => {
  if (n.tagName === 'A') (n.setAttribute('target', '_blank'), n.setAttribute('rel', 'noopener noreferrer'))
})
function render(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false }) as string, { FORBID_TAGS: ['style', 'iframe', 'form', 'input'], FORBID_ATTR: ['style'] })
}

export function ago(ms: number): string {
  if (!ms) return ''
  const s = (Date.now() - ms) / 1000
  if (s < 60) return t('now')
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400 && new Date(ms).toDateString() === new Date().toDateString()) return new Date(ms).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })
  if (s < 6 * 86400) return new Date(ms).toLocaleDateString(dateLocale(), { weekday: 'short' })
  return new Date(ms).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })
}
export const size = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`)

// ---- dictation: the browser's own speech recognition -------------------------------------------------------------

type Rec = { lang: string; interimResults: boolean; continuous: boolean; start(): void; stop(): void; onresult: (e: any) => void; onend: () => void; onerror: (e: any) => void }
const Speech = ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition) as (new () => Rec) | undefined
export const canDictate = !!Speech

/** Words land through `onText(base + heard)` as they're heard; `base` is what was in the field when it started. */
export function useDictation(onText: (text: string) => void) {
  const [on, setOn] = useState(false)
  const rec = useRef<Rec | null>(null)
  const stop = () => rec.current?.stop()
  const start = (base: string) => {
    if (!Speech || rec.current) return
    const r = new Speech()
    r.lang = getLang() === 'pt-BR' ? 'pt-BR' : navigator.language || 'en-US'
    r.interimResults = true
    r.continuous = true
    const pre = base && !/\s$/.test(base) ? `${base} ` : base
    r.onresult = (e) => {
      let heard = ''
      for (let i = 0; i < e.results.length; i++) heard += e.results[i][0].transcript
      onText(pre + heard.trimStart())
    }
    r.onend = () => ((rec.current = null), setOn(false))
    r.onerror = () => ((rec.current = null), setOn(false))
    rec.current = r
    r.start()
    setOn(true)
  }
  useEffect(() => () => rec.current?.stop(), [])
  return { on, start, stop }
}

/** A picked image to the computer's pastes: its name, for a message's images. */
export async function upload(pid: string, file: File): Promise<string> {
  const ext = (file.type.split('/')[1] ?? 'png').replace('jpg', 'jpeg')
  if (!['png', 'jpeg', 'gif', 'webp'].includes(ext)) throw new Error(t('Only PNG, JPEG, GIF or WebP images'))
  return link.call<string>('chats:image', pid, new Uint8Array(await file.arrayBuffer()), ext)
}
