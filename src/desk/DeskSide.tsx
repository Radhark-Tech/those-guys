import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { useApp, get, set, toast, shown } from '../state/store'
import { openMeeting, openProject } from '../state/actions'
import { call, errText } from '../api'
import { menuAt, type MenuItem } from '../ui'
import { claimArtifact } from '../chrome/Artifacts'
import { IMAGE, openChatFile } from '../panes/fileLinks'
import { QUICK, type DeskSource, type DeskVersion, type Task } from '../../shared/types'
import { dateLocale, t } from '../../shared/i18n'

const G = ({ d }: { d: string }) => <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
export const FOLDER = 'M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z'
export const MIC = 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3M5 11a7 7 0 0 0 14 0M12 18v3'
export const TASK = 'M4 7h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4zM14 7v12'
export const CLIP = 'M21 11.5l-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4L15.5 7.6'
const DOC = 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6'
const PIC = 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01'
const X = 'M6 6l12 12M18 6L6 18'
export const sourceIcon = (key: string) => ({ m: MIC, t: TASK, p: FOLDER, i: PIC }[key[0]] ?? DOC)

/* ---------- sources: what a chat can be given (Desk's home box and a chat's Context tab) ---------- */

export const meetingSource = (m: { id: string; title: string; startedAt: number }): DeskSource => {
  const day = new Date(m.startedAt).toLocaleDateString(dateLocale())
  const dir = `~/those-guys/meetings/${m.id}`
  return { key: `m:${m.id}`, label: `${shown(m.title)} · ${day}`, dir, text: `The meeting "${shown(m.title)}" (${day}), recorded in ${dir}: its transcript.md, notes.md and summary.md.` }
}
export const taskSource = (x: Task): DeskSource => ({
  key: `t:${x.key}`, label: x.ref ? `${x.ref} ${x.text}` : x.text,
  text: [x.ref ? `The ticket ${x.ref}: ${x.text}` : `The task: ${x.text}`, x.url, [x.owner && `Owner: ${x.owner}`, x.due && `Due: ${x.due}`, x.status && `Status: ${x.status}`].filter(Boolean).join(' · ')].filter(Boolean).join('\n'),
})
/** The Bring in menu: a meeting, a task, a project to read, files. */
export function bringIn(add: (a: DeskSource) => void, browse: () => void): MenuItem[] {
  const { meetings, tasks, projects } = get()
  const recent = [...meetings].sort((a, b) => b.startedAt - a.startedAt).slice(0, 8)
  const open = (tasks ?? []).filter((x) => !x.done && !x.gone).slice(0, 12)
  const live = projects.filter((p) => !p.closed)
  return [
    { heading: t('Bring in') },
    { icon: <G d={MIC} />, label: t('A meeting'), disabled: !recent.length, onClick: (): MenuItem[] => [{ heading: t('Recent meetings') }, ...recent.map((m) => ({ label: shown(m.title), onClick: () => add(meetingSource(m)) }))] },
    { icon: <G d={TASK} />, label: t('A task or ticket'), onClick: (): MenuItem[] => [{ heading: t('Your open tasks') }, ...open.map((x) => ({ label: x.ref ? `${x.ref} · ${x.text}` : x.text, onClick: () => add(taskSource(x)) })), ...(open.length ? [] : [{ label: tasks ? t('No open tasks') : t('Loading…'), disabled: true }]), { sep: true }, { label: t('All tasks…'), onClick: () => set({ view: 'tasks' }) }] },
    { icon: <G d={FOLDER} />, label: t('A project to read'), disabled: !live.length, onClick: (): MenuItem[] => [{ heading: t('It can read it, not change it') }, ...live.map((p) => ({ icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />, label: p.name, onClick: () => add({ key: `p:${p.id}`, label: p.name, dir: p.path, text: `The project ${p.name} is in ${p.path}: read what you need there; don't change it.` }) }))] },
    { icon: <G d={CLIP} />, label: t('Files or images…'), onClick: browse },
  ]
}

/* ---------- the panel ---------- */

const W_KEY = 'tg.desk.side.w'
const TAB_KEY = 'tg.desk.side.tab'
/** Opens the panel on the tab last used (Files the first time). */
export const openDeskPanel = (tab?: 'files' | 'context') => set({ deskPanel: tab ?? ((localStorage.getItem(TAB_KEY) as 'files' | 'context' | null) ?? 'files') })

/** Beside a Desk chat: the files it made (preview, history, edit with the agent) and the sources it has. */
export function DeskSide({ chatId }: { chatId: string }) {
  const tab = useApp((s) => s.deskPanel)
  const [w, setW] = useState(() => Number(localStorage.getItem(W_KEY)) || 440)
  const drag = (e: React.PointerEvent) => {
    const x0 = e.clientX, w0 = w
    const move = (m: PointerEvent) => setW(Math.max(300, Math.min(900, w0 + x0 - m.clientX)))
    const up = (m: PointerEvent) => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); localStorage.setItem(W_KEY, String(Math.max(300, Math.min(900, w0 + x0 - m.clientX)))) }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  }
  if (!tab) return null
  const pick = (x: 'files' | 'context') => (localStorage.setItem(TAB_KEY, x), set({ deskPanel: x }))
  return (
    <aside className="deskside" style={{ width: w }} aria-label={t('Files and context')}>
      <div className="dsgrip" role="separator" aria-orientation="vertical" aria-label={t('Resize')} onPointerDown={drag} />
      <div className="dshead" role="tablist">
        {(['files', 'context'] as const).map((x) => <button key={x} role="tab" aria-selected={tab === x} onClick={() => pick(x)}>{x === 'files' ? t('Files') : t('Context')}</button>)}
        <span className="grow" />
        <button className="dsx" aria-label={t('Close')} title={t('Close')} onClick={() => set({ deskPanel: null })}><G d={X} /></button>
      </div>
      {tab === 'files' ? <DeskFiles chatId={chatId} /> : <DeskContext chatId={chatId} />}
    </aside>
  )
}

/* ---------- Files ---------- */

type Out = { name: string; ts: number; size: number }
const PDF = /\.pdf$/i
const MD = /\.(md|markdown|mdx)$/i
const HTML = /\.html?$/i
const TEXT = /\.(txt|json|jsonl|csv|tsv|ya?ml|toml|xml|[cm]?[jt]sx?|py|rb|go|rs|sh|sql|log|ini|env|diff|patch|css|svg)$/i
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', pdf: 'application/pdf' }
/** HTML runs in a frame with no app, no network and no way out: only what's in the file. */
const ISOLATE = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; font-src data:; script-src 'unsafe-inline'">`
const hex = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b as BufferSource))].map((x) => x.toString(16).padStart(2, '0')).join('')
const when = (ts: number) => new Date(ts).toLocaleString(dateLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const sizeOf = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`
async function read(path: string) {
  const r = await call('fsp:read', path)
  if (!r.ok) throw new Error(r.message)
  return r.value
}

function DeskFiles({ chatId }: { chatId: string }) {
  const [scope, setScope] = useState<'chat' | 'all'>('chat')
  const [items, setItems] = useState<Out[] | null>(null)
  const [sel, setSel] = useState<string | null>(null)
  const [dir, setDir] = useState('')
  const own = `${chatId.slice(0, 8)}/`
  useEffect(() => void call('desk:dir').then((d) => setDir(`${d}/.those-guys/out`)), [])
  useEffect(() => {
    setSel(null)
    let alive = true
    const load = () => call('chats:out', QUICK).then((all) => {
      if (!alive) return
      setItems(all)
      const w = claimArtifact(all.map((o) => ({ file: o.name, name: o.name })), chatId)
      if (w) (setSel(w.file), setScope(w.file.startsWith(own) ? 'chat' : 'all'))
    }, (x) => toast(errText(x)))
    void load()
    const again = () => void load()
    const timer = setInterval(again, 2000)
    addEventListener('tg-artifact', again)
    return () => { alive = false; clearInterval(timer); removeEventListener('tg-artifact', again) }
  }, [chatId])
  if (!items || !dir) return <div className="dsbody" />
  const list = scope === 'chat' ? items.filter((o) => o.name.startsWith(own)) : items
  const cur = items.find((o) => o.name === sel)
  return (
    <div className="dsbody">
      <div className="seg dsscope" role="radiogroup" aria-label={t('Which files')}>
        <button role="radio" aria-checked={scope === 'chat'} onClick={() => setScope('chat')}>{t('This chat')}</button>
        <button role="radio" aria-checked={scope === 'all'} onClick={() => setScope('all')}>{t('All Desk files')}</button>
      </div>
      <div className={`dslist${cur ? ' short' : ''}`} role="listbox" aria-label={t('Files')}>
        {!list.length && <p className="aempty">{scope === 'chat' ? t('Files this chat saves show here.') : t('Files Desk chats save show here.')}</p>}
        {list.map((o) => (
          <button key={o.name} role="option" aria-selected={o.name === sel} className="dsrow" onClick={() => setSel(o.name === sel ? null : o.name)}>
            <G d={IMAGE.test(o.name) ? PIC : DOC} />
            <span className="nm" title={o.name}>{scope === 'chat' ? o.name.slice(own.length) : o.name}</span>
            <small>{when(o.ts)}</small>
          </button>
        ))}
      </div>
      {cur && <Preview key={cur.name} chatId={chatId} file={cur} path={`${dir}/${cur.name}`} owned={cur.name.startsWith(own) ? cur.name.slice(own.length) : null} />}
    </div>
  )
}

/** One file: shown by type, its versions (this chat's files only), and, in text, a passage to hand the agent. */
function Preview({ chatId, file, path, owned }: { chatId: string; file: Out; path: string; owned: string | null }) {
  const busy = useApp((s) => !!s.chats[chatId]?.busy)
  const [versions, setVersions] = useState<DeskVersion[]>([])
  const [rev, setRev] = useState<string | null>(null) // null: the file as it is now
  const [now, setNow] = useState<{ bytes: Uint8Array; hash: string } | null>(null)
  const [old, setOld] = useState<Uint8Array | null>(null)
  const [err, setErr] = useState('')
  const [picked, setPicked] = useState('')
  const [ask, setAsk] = useState('')
  const name = file.name.split('/').pop()!
  const loadNow = async () => {
    const bytes = await read(path)
    const hash = await hex(bytes)
    setNow((n) => n?.hash === hash ? n : { bytes, hash })
    if (owned) setVersions(await call('desk:versions', chatId, owned))
    return hash
  }
  useEffect(() => void loadNow().then(() => setErr(''), (x) => setErr(errText(x))), [file.ts])
  useEffect(() => {
    setOld(null)
    if (rev && owned) call('desk:version', chatId, owned, rev).then(setOld, (x) => toast(errText(x)))
  }, [rev])
  const bytes = rev ? old : now?.bytes
  const ext = (/\.([^./]+)$/.exec(name)?.[1] ?? '').toLowerCase()
  const text = useMemo(() => (bytes && (MD.test(name) || HTML.test(name) || TEXT.test(name)) ? new TextDecoder().decode(bytes) : ''), [bytes])
  const url = useMemo(() => (bytes && MIME[ext] ? URL.createObjectURL(new Blob([bytes as BlobPart], { type: MIME[ext] })) : ''), [bytes])
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url])
  const html = useMemo(() => (MD.test(name) && text ? DOMPurify.sanitize(marked.parse(text, { gfm: true, async: false }) as string) : ''), [text])
  const editable = !rev && (MD.test(name) || TEXT.test(name)) && !!owned
  const select = () => editable && setPicked(getSelection()?.toString().trim() ?? '')
  const save = () => bytes && call('files:saveCopy', name, bytes).catch((x) => toast(errText(x)))
  const restore = () => rev && now && call('desk:restore', chatId, owned!, rev, now.hash).then(() => (setRev(null), toast(t('Restored the version from {when}', { when: when(versions.find((v) => v.hash === rev)?.ts ?? 0) })), loadNow()), (x) => toast(errText(x)))
  // the passage goes to the composer, added to whatever is there; checked against the file first so it never points at text that moved
  const hand = async () => {
    if (!now) return
    const hash = await loadNow().catch(() => '')
    if (hash !== now.hash) return toast(t('The file changed since you selected that. Select it again.'))
    const at = text.indexOf(picked)
    const around = at < 0 ? '' : `\n\nAround it:\n…${text.slice(Math.max(0, at - 200), at)}[the passage]${text.slice(at + picked.length, at + picked.length + 200)}…`
    const msg = `Edit ${path} (revision ${now.hash.slice(0, 8)}): ${ask.trim()}\n\nThe passage:\n"""\n${picked}\n"""${around}`
    dispatchEvent(new CustomEvent('tg-compose', { detail: { chatId, text: msg } }))
    setAsk('')
    setPicked('')
    getSelection()?.removeAllRanges()
  }
  let body: ReactNode
  if (err) body = <p className="aempty">{err}</p>
  else if (!bytes) body = <p className="aempty">{t('Loading…')}</p>
  else if (IMAGE.test(name) && url) body = <img src={url} alt={name} />
  else if (PDF.test(name) && url) body = <iframe title={name} src={url} />
  else if (HTML.test(name)) body = <iframe title={name} sandbox="allow-scripts" srcDoc={ISOLATE + text} />
  else if (MD.test(name)) body = <div className="dsmd prose" onMouseUp={select} dangerouslySetInnerHTML={{ __html: html }} />
  else if (TEXT.test(name)) body = <pre onMouseUp={select}>{text}</pre>
  else body = (
    <div className="dsinfo">
      <div className="aext">{ext || '?'}</div>
      <p>{t('No preview for this kind of file.')}</p>
    </div>
  )
  const history = owned && versions.length > 1
  return (
    <div className="dsprev">
      <div className="dsfile">
        <b title={file.name}>{name}</b>
        <small>{sizeOf(rev ? versions.find((v) => v.hash === rev)?.size ?? 0 : file.size)}</small>
        {history && (
          <select aria-label={t('Version')} value={rev ?? ''} onChange={(e) => setRev(e.target.value || null)}>
            <option value="">{t('Current')}</option>
            {versions.slice(0, -1).reverse().map((v, i) => <option key={v.hash + i} value={v.hash}>{when(v.ts)}</option>)}
          </select>
        )}
      </div>
      <div className="dsview">{body}</div>
      {editable && picked && (
        <div className="dsask">
          <small>{t('Edit with agent: what should change in the selected passage?')}</small>
          <textarea rows={2} autoFocus value={ask} placeholder={t('Make it shorter, fix the numbers…')} onChange={(e) => setAsk(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && ask.trim()) { e.preventDefault(); void hand() } if (e.key === 'Escape') setPicked('') }} />
          <div className="row"><button className="btn" onClick={() => setPicked('')}>{t('Cancel')}</button><button className="btn go" disabled={!ask.trim()} onClick={() => void hand()}>{t('Add to chat')}</button></div>
        </div>
      )}
      <div className="abtns">
        {rev ? <button className="btn go" disabled={busy || !now} title={busy ? t('Wait until it’s done working') : t('It becomes the newest version; nothing after it is lost')} onClick={() => void restore()}>{t('Restore this version')}</button>
          : <button className="btn" onClick={() => call('chats:openOut', QUICK, file.name)}>{t('Open externally')}</button>}
        <button className="btn" disabled={!bytes} onClick={() => void save()}>{t('Download')}</button>
      </div>
    </div>
  )
}

/* ---------- Context ---------- */

const KIND: Record<string, string> = { m: t('Meeting'), t: t('Task'), p: t('Project'), f: t('File'), i: t('Image') }

function DeskContext({ chatId }: { chatId: string }) {
  const sources = useApp((s) => s.chats[chatId]?.meta.desk?.sources) ?? []
  const busy = useApp((s) => !!s.chats[chatId]?.busy)
  const ref = useRef<HTMLButtonElement>(null)
  const save = (next: DeskSource[]) => call('desk:sources', chatId, next).catch((x) => toast(errText(x)))
  const add = (a: DeskSource) => void save([...sources.filter((x) => x.key !== a.key), a])
  const browse = async () => {
    try {
      const desk = await call('desk:dir')
      const r = await call('chats:pick', QUICK)
      r.big.forEach((name) => toast(t('{name} is over 50 MB; copy it into the project instead.', { name })))
      const files = r.paths.map((p): DeskSource => {
        const path = /^([a-z]:)?[\\/]/i.test(p) ? p : `${desk}/${p}`
        return { key: `f:${path}`, label: path.split(/[\\/]/).pop()!, path, text: `A file: ${path}` }
      })
      const imgs = r.images.map((n): DeskSource => ({ key: `i:${n}`, label: t('Image'), text: 'An image the user attached' }))
      if (files.length || imgs.length) void save([...sources.filter((x) => ![...files, ...imgs].some((y) => y.key === x.key)), ...files, ...imgs])
    } catch (x) { toast(errText(x)) }
  }
  const open = (x: DeskSource) => {
    const id = x.key.slice(2)
    if (x.key[0] === 'm') return openMeeting(id)
    if (x.key[0] === 't') return set({ view: 'tasks' })
    if (x.key[0] === 'p') return void openProject(id).then(() => set({ view: 'sessions' }))
    if (x.path) void openChatFile(QUICK, x.path).catch((e) => toast(errText(e)))
  }
  return (
    <div className="dsbody">
      <p className="dsnote">{busy ? t('Wait until it’s done working to change its sources.') : t('Available to the agent on every turn; it reads them when the question needs them.')}</p>
      <div className="dslist">
        {!sources.length && <p className="aempty">{t('Nothing attached. Bring in a meeting, a task, a project or files.')}</p>}
        {sources.map((x) => (
          <div key={x.key} className="dsrow src">
            <G d={sourceIcon(x.key)} />
            <button className="nm" title={x.dir ?? x.path ?? x.text} onClick={() => open(x)}>{x.label}<small>{KIND[x.key[0]] ?? KIND.f}{x.dir || x.path ? ` · ${(x.dir ?? x.path)!.replace(/^.*[\\/](?=[^\\/]+$)/, '')}` : ''}</small></button>
            <button className="dsx" aria-label={t('Remove {name}', { name: x.label })} title={t('Remove')} disabled={busy} onClick={() => void save(sources.filter((y) => y.key !== x.key))}><G d={X} /></button>
          </div>
        ))}
      </div>
      <button ref={ref} className="btn dsadd" disabled={busy} onClick={() => ref.current && menuAt(ref.current, bringIn(add, () => void browse()))}>{t('Add a source…')}</button>
    </div>
  )
}
