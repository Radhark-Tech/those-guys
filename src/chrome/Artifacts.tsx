import { useEffect, useRef, useState } from 'react'
import { ARCHIVE, DOCUMENT, IMAGE, downloadFile, linkPath } from '../panes/fileLinks'
import { call, errText, OS } from '../api'
import { openInCode, openProject, revealChat } from '../state/actions'
import { get, set, toast } from '../state/store'
import { closePop, confirmDlg, openMenu, popAt, viewImages } from '../ui'
import { QUICK, type Paste } from '../../shared/types'
import { t, dateLocale } from '../../shared/i18n'

/** One row: a pasted image (file = <projectId>/<name>), a dropped file (<projectId>/<8 hex>/<name>) or a file agents saved in .those-guys/out (file = its name). */
type Item = { file: string; name: string; ts: number; size: number; out: boolean; sent?: Paste['sent'] }
type Folder = 'all' | 'pasted' | 'out'
type Layout = 'list' | 'small' | 'medium'
const LAYOUT_KEY = 'tg.artifacts.layout'
const ext = (name: string) => (/\.([^./]+)$/.exec(name)?.[1] ?? '').toLowerCase()
const IMG = IMAGE
const TEXT = /\.(txt|md|markdown|mdx|json|jsonl|csv|tsv|ya?ml|toml|xml|[cm]?[jt]sx?|py|rb|go|rs|sh|sql|log|ini|env|diff|patch|css)$/i

const bytes = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`
const dayStart = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
const group = (ts: number) => ts >= dayStart() ? 'Today' : ts >= dayStart() - 864e5 ? 'Yesterday' : 'Earlier'
const GROUP = { Today: t('Today'), Yesterday: t('Yesterday'), Earlier: t('Earlier') }
const when = (ts: number) => {
  const d = new Date(ts)
  const time = d.toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })
  const day = d.toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })
  return group(ts) === 'Today' ? time : group(ts) === 'Yesterday' ? `${day}, ${time}` : day
}

const ICON = {
  copy: <path d="M8 8h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2zM16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />,
  reveal: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  trash: <path d="M4 7h16M10 11v6m4-6v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />,
  code: <path d="m8 9-4 3 4 3m8-6 4 3-4 3" />,
  doc: <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6" />,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  small: <path d="M4 4h4v4H4zM10 4h4v4h-4zM16 4h4v4h-4zM4 10h4v4H4zM10 10h4v4h-4zM16 10h4v4h-4zM4 16h4v4H4zM10 16h4v4h-4zM16 16h4v4h-4z" />,
  medium: <path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" />,
}
const LAYOUTS: [Layout, string][] = [['list', t('List')], ['small', t('Small icons')], ['medium', t('Medium icons')]]
const Svg = ({ d }: { d: keyof typeof ICON }) => <svg className="g" viewBox="0 0 24 24">{ICON[d]}</svg>

const DAYS_KEY = 'tg.artifacts.cleanDays'
/** Clean up: what was last written more than so many days ago, to the Trash. Pasted images stay unless asked for: the chats that sent them would show them as missing. */
function CleanUp({ pid, done }: { pid: string; done: () => void }) {
  const [days, setDays] = useState(() => Number(localStorage.getItem(DAYS_KEY)) || 30)
  const [pasted, setPasted] = useState(false)
  const [busy, setBusy] = useState(false)
  const ok = Number.isInteger(days) && days >= 1
  // counted where they're moved from: the list in the view stops at a thousand files
  const [old, setOld] = useState<{ n: number; bytes: number } | null>(null)
  useEffect(() => {
    setOld(null)
    if (!ok) return
    let live = true
    call('chats:cleanArtifacts', pid, days, pasted, true).then((r) => live && setOld(r)).catch((x) => live && toast(errText(x)))
    return () => { live = false }
  }, [pid, days, pasted, ok])
  const go = async () => {
    setBusy(true)
    try {
      localStorage.setItem(DAYS_KEY, String(days))
      const r = await call('chats:cleanArtifacts', pid, days, pasted)
      closePop()
      toast(r.n === 1 ? t('Moved 1 file to the Trash ({size})', { size: bytes(r.bytes) }) : t('Moved {n} files to the Trash ({size})', { n: r.n, size: bytes(r.bytes) }))
      done()
    } catch (x) {
      toast(errText(x))
      setBusy(false)
    }
  }
  return (
    <div className="aclean">
      <b>{t('Clean up artifacts')}</b>
      <label className="row">{t('Older than')}<input type="number" min={1} step={1} value={Number.isFinite(days) ? days : ''} aria-label={t('Days')} onChange={(e) => setDays(e.target.valueAsNumber)} onKeyDown={(e) => e.key === 'Enter' && !!old?.n && !busy && void go()} />{t('days')}</label>
      <label className="row"><input type="checkbox" checked={pasted} onChange={(e) => setPasted(e.target.checked)} />{t('Also what was pasted into chats')}</label>
      {pasted && <small>{t('A chat that sent one of them will show it as missing.')}</small>}
      <small>{!old ? '\u00a0' : old.n ? (old.n === 1 ? t('1 file, {size}.', { size: bytes(old.bytes) }) : t('{n} files, {size}.', { n: old.n, size: bytes(old.bytes) })) : t('Nothing that old.')} {old && t('They go to the Trash, so you can put them back.')}</small>
      <div className="row"><button className="btn go" disabled={!old?.n || busy} onClick={go}>{busy ? t('Cleaning up…') : t('Move to Trash')}</button></div>
    </div>
  )
}

/** The file a chat's link asked for (its path in out, or just its name), selected once the list is (re)loaded. */
let want: { pid: string; name: string; chatId?: string } | null = null
/** A chat's link to Artifacts: the project's Artifacts view, with `name` selected when it's one of them. */
export async function showArtifact(pid: string, name: string, chatId?: string) {
  if (pid === QUICK) {
    want = name ? { pid, name, chatId } : null
    const { quickSel, chats } = get()
    // from an open Desk chat: the Files panel beside it; else Desk's Artifacts
    set(quickSel && chats[quickSel] && (!chatId || chatId === quickSel) ? { view: 'quick', deskArts: false, deskPanel: 'files' } : { view: 'quick', deskArts: true })
    return dispatchEvent(new Event('tg-artifact'))
  }
  if (!get().projects.some((p) => p.id === pid)) return // a meeting chat has no Artifacts
  want = name ? { pid, name } : null
  if (get().active !== pid) await openProject(pid)
  set({ view: 'artifacts' })
  dispatchEvent(new Event('tg-artifact')) // already open: reload, the file may be new
}
/** The Desk file a link asked for, taken by the Files panel of chat `chatId` once it's listed. */
export function claimArtifact<T extends { file: string; name: string }>(items: T[], chatId: string): T | undefined {
  if (want?.pid !== QUICK || (want.chatId && want.chatId !== chatId)) return
  const w = wanted(items, want.name, want.chatId)
  if (w) want = null
  return w
}
export function wanted<T extends { file: string; name: string }>(items: T[], name: string, chatId?: string): T | undefined {
  name = linkPath(name).normalize() // an agent may write it Nova%20consulta.html
  const exact = items.find((i) => i.file.normalize() === name)
  if (exact && (!chatId || name.includes('/'))) return exact
  const scoped = chatId ? items.filter((i) => i.file.startsWith(`${chatId.slice(0, 8)}/`)) : items
  const matches = scoped.filter((i) => i.name.normalize() === name || i.name.normalize().endsWith('/' + name))
  if (matches.length) return matches.length === 1 ? matches[0] : undefined
  if (exact) return exact
  const partial = scoped.filter((i) => {
    const file = i.name.normalize().split('/').pop()!
    return file.startsWith(name + '.') || file.startsWith(name + ' ') || i.name.normalize().startsWith(name + ' ')
  })
  return partial.length === 1 ? partial[0] : undefined
}

/** Images pasted into this project's chats (.those-guys/pastes) and files agents saved (.those-guys/out), as a file list with a preview. */
export function ArtifactsView({ pid }: { pid: string }) {
  const [items, setItems] = useState<Item[] | null>(null)
  const [folder, setFolder] = useState<Folder>('all')
  const [q, setQ] = useState('')
  const [kind, setKind] = useState('') // file extension; '' = every type
  const [layout, setLayoutState] = useState<Layout>(() => (localStorage.getItem(LAYOUT_KEY) as Layout | null) ?? 'list')
  const setLayout = (l: Layout) => { localStorage.setItem(LAYOUT_KEY, l); setLayoutState(l) }
  const [sel, setSel] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const [deskDir, setDeskDir] = useState('')
  useEffect(() => void (pid === QUICK && call('desk:dir').then(setDeskDir)), [pid])
  const revision = useRef(0)
  const load = () => {
    const rev = ++revision.current
    return Promise.all([call('chats:pastes', pid), call('chats:out', pid)]).then(([ps, os]) => {
      if (rev !== revision.current) return
      const all = [
        ...ps.map((p) => ({ file: p.name, name: p.name.split('/').pop()!, ts: p.ts, size: p.size, out: false, sent: p.sent })),
        ...os.map((o) => ({ file: o.name, name: o.name, ts: o.ts, size: o.size, out: true })),
      ].sort((a, b) => b.ts - a.ts)
      setItems(all)
      const w = want?.pid === pid && wanted(all, want.name, want.chatId)
      if (w) want = null
      if (!w) return
      setFolder('all')
      setKind('')
      setQ('')
      setSel(w.file)
      requestAnimationFrame(() => list.current?.querySelector(`[data-f="${CSS.escape(w.file)}"]`)?.scrollIntoView({ block: 'nearest' }))
    })
  }
  useEffect(() => {
    setItems(null)
    setSel(null)
    let loading = false
    const again = async () => {
      if (loading) return
      loading = true
      try { await load() } catch (x) { toast(errText(x)) }
      finally { loading = false }
    }
    again()
    addEventListener('tg-artifact', again)
    const timer = pid === QUICK ? setInterval(again, 2000) : undefined
    addEventListener('focus', again)
    return () => {
      ++revision.current
      clearInterval(timer)
      removeEventListener('tg-artifact', again)
      removeEventListener('focus', again)
    }
  }, [pid])

  if (!items) return <div className="view welcome" />
  const root = `${pid === QUICK ? deskDir : get().projects.find((p) => p.id === pid)?.path}/.those-guys`
  const dir = `${root}/out`
  const path = (i: Item) => i.out ? `${root}/out/${i.name}` : `${root}/pastes/${i.file.slice(pid.length + 1)}`
  const outs = items.filter((i) => i.out).length
  const ql = q.trim().toLowerCase()
  const exts = [...items.reduce((m, i) => m.set(ext(i.name), (m.get(ext(i.name)) ?? 0) + 1), new Map<string, number>())].sort(([a], [b]) => a.localeCompare(b))
  const shown = items.filter((i) => (folder === 'all' || i.out === (folder === 'out')) && (!kind || ext(i.name) === kind)
    && (!ql || [i.name, i.sent?.title, i.sent?.text].some((s) => s?.toLowerCase().includes(ql))))
  const cur = shown.find((i) => i.file === sel) ?? null

  const src = (i: Item) => i.out ? `tg-asset://out/${pid}/${encodeURIComponent(i.file)}` : `tg-asset://img/${i.file}`
  // images open in the app's viewer, stepping through the images shown
  const view = (i: Item) => { const imgs = shown.filter((x) => IMG.test(x.name)); viewImages(imgs.map((x) => ({ src: src(x), alt: x.name })), imgs.indexOf(i)) }
  const download = (i: Item) => downloadFile(path(i)).catch((x) => toast(errText(x)))
  const open = (i: Item) => IMG.test(i.name) ? view(i) : ARCHIVE.test(i.name) ? download(i) : TEXT.test(i.name) ? openInCode(pid, path(i)) : !i.out ? call('chats:openImage', i.file) : call('chats:openOut', pid, i.file)
  const copy = (i: Item) => call('chats:artifact', pid, i.file, 'copy').then(() => toast(IMG.test(i.name) && !/\.svg$/i.test(i.name) ? t('Copied image') : TEXT.test(i.name) || /\.(html?|svg)$/i.test(i.name) ? t('Copied contents') : t('Copied path')))
  const reveal = (i: Item) => call('chats:artifact', pid, i.file, 'reveal')
  const trash = (i: Item) => {
    const go = () => call('chats:artifact', pid, i.file, 'trash').then(() => { toast(t('Moved {name} to Trash', { name: i.name })); void load() })
    if (i.sent) confirmDlg({ title: t('Move {name} to Trash?', { name: i.name }), body: t('It was sent in “{chat}”; that chat will show it as missing.', { chat: i.sent.title }), yes: t('Move to Trash'), onYes: go })
    else void go()
  }
  const menu = (e: React.MouseEvent, i: Item) => {
    e.preventDefault()
    setSel(i.file)
    openMenu(e.clientX, e.clientY, [
      { label: t('Open'), onClick: () => open(i) },
      ...(!IMG.test(i.name) && !ARCHIVE.test(i.name) && !(pid === QUICK && DOCUMENT.test(i.name)) && (i.out || TEXT.test(i.name)) ? [{ label: t('Open in Code'), onClick: () => openInCode(pid, path(i)) }] : []),
      ...(i.sent ? [{ label: t('Open the chat'), onClick: () => revealChat(pid, i.sent!.chatId) }] : []),
      { label: t('Download'), onClick: () => download(i) },
      { label: t('Copy'), onClick: () => copy(i) },
      { label: t('Copy path'), onClick: () => navigator.clipboard.writeText(path(i)).then(() => toast(t('Copied path'))) },
      { label: t('Reveal in {app}', { app: OS.files }), onClick: () => reveal(i) },
      { label: t('Move to Trash'), onClick: () => trash(i) },
    ])
  }
  const keys = (e: React.KeyboardEvent) => {
    const at = shown.findIndex((i) => i.file === sel)
    const move = (d: number) => {
      const n = shown[Math.max(0, Math.min(shown.length - 1, at + d))]
      if (!n) return
      setSel(n.file)
      list.current?.querySelector(`[data-f="${CSS.escape(n.file)}"]`)?.scrollIntoView({ block: 'nearest' })
    }
    if (e.key === 'ArrowDown') move(at < 0 ? 0 : 1)
    else if (e.key === 'ArrowUp') move(at < 0 ? 0 : -1)
    else if (!cur) return
    else if (e.key === 'Enter') open(cur)
    else if (e.key === 'Backspace' || e.key === 'Delete') trash(cur)
    else if (e.key === 'c' && (e.metaKey || e.ctrlKey)) copy(cur)
    else return
    e.preventDefault()
  }

  const folders: [Folder, string, number][] = [['all', t('All'), items.length], ['pasted', t('Pasted'), items.length - outs], ['out', t('Saved'), outs]]
  let last = ''
  return (
    <div className="view arts">
      <div className="tbar">
        <b>{t('Artifacts')}</b><small>{items.length - outs === 1 ? t('1 pasted') : t('{n} pasted', { n: items.length - outs })} · {outs === 1 ? t('1 saved') : t('{n} saved', { n: outs })} · .those-guys</small>
        <select className="atype" aria-label={t('File type')} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">{t('All types')}</option>
          {exts.map(([x, n]) => <option key={x} value={x}>{x ? `.${x}` : t('No extension')} ({n})</option>)}
        </select>
        <input className="afilter" placeholder={t('Filter by name or chat')} value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="seg alayout" role="radiogroup" aria-label={t('View')}>
          {LAYOUTS.map(([l, label]) => <button key={l} role="radio" aria-checked={layout === l} title={label} aria-label={label} onClick={() => setLayout(l)}><Svg d={l} /></button>)}
        </div>
        <button className="btn" disabled={!items.length} title={t('Move artifacts older than a number of days to the Trash')} onClick={(e) => popAt(e.currentTarget, <CleanUp pid={pid} done={() => void load()} />)}>{t('Clean up…')}</button>
        <button className="btn" title={dir} onClick={() => call('chats:openOutDir', pid)}>{t('Open in {app}', { app: OS.files })}</button>
        <button className="btn" title={dir} onClick={() => navigator.clipboard.writeText(dir).then(() => toast(t('Copied path')))}>{t('Copy path')}</button>
      </div>
      {!items.length ? <div className="welcome"><p>{t('Images and files you paste or drop into a chat, and files agents save to .those-guys/out, show up here.')}</p></div> : (
        <div className="abody">
          <nav className="aside">
            {folders.map(([f, label, n]) => (
              <button key={f} aria-current={folder === f} onClick={() => setFolder(f)}>{label}<span>{n}</span></button>
            ))}
          </nav>
          <div className={`alist${layout === 'list' ? '' : ` grid ${layout}`}`} ref={list} tabIndex={0} onKeyDown={keys}>
            {!shown.length && <p className="aempty">{t('Nothing matches.')}</p>}
            {shown.map((i) => {
              const g = group(i.ts)
              const head = g !== last && (last = g)
              return [
                head && <h6 key={`h/${g}`}>{GROUP[g]}</h6>,
                <div key={i.file} data-f={i.file} className="arow" aria-selected={i.file === sel}
                  onClick={() => setSel(i.file)} onDoubleClick={() => open(i)} onContextMenu={(e) => menu(e, i)}>
                  <span className="athumb">{IMG.test(i.name) ? <img src={`${src(i)}?w=320`} alt="" loading="lazy" decoding="async" /> : <>{<Svg d={TEXT.test(i.name) ? 'doc' : 'code'} />}{layout !== 'list' && ext(i.name) && <i>.{ext(i.name)}</i>}</>}</span>
                  <span className="aname" title={i.name}>{i.name}</span>
                  <small>{when(i.ts)}</small>
                  <small className="asize">{bytes(i.size)}</small>
                  <span className="aacts">
                    <button title={t('Copy')} onClick={(e) => { e.stopPropagation(); copy(i) }}><Svg d="copy" /></button>
                    <button title={t('Reveal in {app}', { app: OS.files })} onClick={(e) => { e.stopPropagation(); void reveal(i) }}><Svg d="reveal" /></button>
                    <button className="adel" title={t('Move to Trash')} onClick={(e) => { e.stopPropagation(); trash(i) }}><Svg d="trash" /></button>
                  </span>
                </div>,
              ]
            })}
          </div>
          <aside className="aprev">
            {!cur ? <p className="aempty">{t('Select a file to preview it.')}</p> : <>
              {IMG.test(cur.name)
                ? <img src={src(cur)} alt={cur.name} onDoubleClick={() => open(cur)} />
                : <div className="aext">{cur.name.split('.').pop()}</div>}
              <b>{cur.name}</b>
              <dl>
                <dt>{t('Size')}</dt><dd>{bytes(cur.size)}</dd>
                <dt>{t('Date')}</dt><dd>{new Date(cur.ts).toLocaleString(dateLocale())}</dd>
                {!cur.out && <><dt>Chat</dt><dd>{cur.sent ? <button className="alink" onClick={() => revealChat(pid, cur.sent!.chatId)}>{cur.sent.title}</button> : t('Not sent')}</dd></>}
                {cur.sent?.text && <><dt>{t('Message')}</dt><dd className="amsg">{cur.sent.text}</dd></>}
              </dl>
              <div className="abtns">
                <button className="btn" onClick={() => open(cur)}>{t('Open')}</button>
                <button className="btn" onClick={() => download(cur)}>{t('Download')}</button>
                <button className="btn" onClick={() => copy(cur)}>{t('Copy')}</button>
                <button className="btn" onClick={() => reveal(cur)}>{t('Reveal')}</button>
                <button className="btn adel" onClick={() => trash(cur)}>{t('Delete')}</button>
              </div>
            </>}
          </aside>
        </div>
      )}
    </div>
  )
}
