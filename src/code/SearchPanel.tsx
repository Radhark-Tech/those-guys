import { hot } from '../shortcuts'
import { memo, useEffect, useRef, useState } from 'react'
import { call, errText, kbd } from '../api'
import { toast } from '../state/store'
import { openFile, abs, dragFiles } from './codeStore'
import { FileIcon } from '../look'
import { Ci, Ib } from './Ci'
import type { SearchOpts } from '../../shared/contracts'
import { t } from '../../shared/i18n'

type Hit = { path: string; line: number; col: number; len: number; text: string }
type Query = SearchOpts & { q: string; repl: string; showRepl: boolean; showGlobs: boolean }

// the query survives switching panels, like VS Code's
const last = new Map<string, Query>()
const MAX_HITS = 10_000 // the backend stops there
let tokens = 0 // tells this search's streamed batches from an older one's, across panels

const blank: Query = { q: '', repl: '', showRepl: false, showGlobs: false, regex: false, caseSensitive: false, wholeWord: false, include: '', exclude: '' }

/** The line around the match, with the match marked (and its replacement, while replacing). */
function Line({ h, repl }: { h: Hit; repl: string | null }) {
  const start = h.col - 1
  const from = Math.max(0, start - 40)
  const pre = (from ? '…' : '') + h.text.slice(from, start).trimStart()
  const m = h.text.slice(start, start + h.len)
  return (
    <span className="nm">
      {pre}
      {repl === null ? <mark>{m}</mark> : <><del>{m}</del><ins>{repl}</ins></>}
      {h.text.slice(start + h.len, start + h.len + 160)}
    </span>
  )
}

/** Find (and replace) in files, ripgrep underneath. Results grouped by file; click a line to jump to it. */
function SearchPanelView({ pid }: { pid: string }) {
  const [s, setS] = useState<Query>(last.get(pid) ?? blank)
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [run, setRun] = useState(0) // bump to search again (after replacing)
  const input = useRef<HTMLInputElement>(null)
  const seq = useRef(0)
  const fresh = useRef(0) // the search the hits on screen came from
  const set = (p: Partial<Query>) => setS((x) => ({ ...x, ...p }))
  const opts = (): SearchOpts => ({ regex: s.regex, caseSensitive: s.caseSensitive, wholeWord: s.wholeWord, include: s.include, exclude: s.exclude })

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  useEffect(() => void last.set(pid, s), [pid, s])
  // hits stream in while rg runs: the first batch replaces the last search's results, later ones add to them
  useEffect(() => window.tg.on((ch, p) => {
    if (ch !== 'search:hits' || p?.token !== seq.current) return
    setHits((h) => (fresh.current === p.token && h ? [...h, ...p.hits] : p.hits))
    fresh.current = p.token
  }), [])
  useEffect(() => {
    const n = (seq.current = ++tokens) // clearing the query outdates a search still running too
    if (!s.q) {
      setHits(null)
      setBusy(false)
      return
    }
    const timer = setTimeout(async () => {
      setBusy(true)
      let e = ''
      const r = await call('fs:search', pid, s.q, { ...opts(), token: n }).catch((x) => ((e = errText(x)), []))
      if (n === seq.current) (setHits(r), setErr(e), setBusy(false), (fresh.current = n))
    }, 220)
    return () => clearTimeout(timer)
  }, [s.q, s.regex, s.caseSensitive, s.wholeWord, s.include, s.exclude, pid, run])

  // a file with more than 10 hits starts collapsed, like VS Code, so one noisy file doesn't bury the rest
  const shut = (path: string, hs: Hit[]) => folded[path] ?? hs.length > 10
  const groups = new Map<string, Hit[]>()
  // rg finishes files in any order: by path, so results don't reshuffle as you type
  for (const h of [...(hits ?? [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) groups.set(h.path, [...(groups.get(h.path) ?? []), h])

  // literal replacement preview; regex replacements ($1…) show as typed
  const repl = s.showRepl ? s.repl : null
  const replace = async (files: string[]) => {
    try {
      const n = await call('fs:replace', pid, files, s.q, s.repl, opts())
      toast(t('Replaced {occ} in {files}', { occ: n === 1 ? t('1 occurrence') : t('{n} occurrences', { n }), files: files.length === 1 ? t('1 file') : t('{n} files', { n: files.length }) }))
    } catch (e) {
      toast(errText(e))
    }
    setRun((r) => r + 1)
  }
  // ↓ from the query into the results, ↑↓ between them, ↑ off the top back to the query
  const nav = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('.sfile, .sline')]
    const i = rows.indexOf(document.activeElement as HTMLElement)
    if (i < 0 && (e.target !== input.current || e.key === 'ArrowUp')) return
    e.preventDefault()
    ;(e.key === 'ArrowDown' ? rows[i + 1] : rows[i - 1] ?? input.current)?.focus()
  }
  const toggle = (k: 'regex' | 'caseSensitive' | 'wholeWord', label: string, title: string) => (
    <button className={s[k] ? 'on' : ''} title={title} aria-pressed={!!s[k]} onClick={() => set({ [k]: !s[k] })}>{label}</button>
  )

  return (
    <div className="search" onKeyDown={nav}>
      <div className="vhead">
        {t('Search')}
        <span className="grow" />
        <Ib icon="refresh" title={t('Refresh')} onClick={() => setRun((r) => r + 1)} />
        {s.q && <Ib icon="clear-all" title={t('Clear search results')} onClick={() => set({ q: '', repl: '' })} />}
        {groups.size > 0 && <Ib icon="collapse-all" title={t('Collapse all')} onClick={() => setFolded(Object.fromEntries([...groups.keys()].map((p) => [p, true])))} />}
      </div>
      <div className="srow">
        <button className="pa stw" title={t('Toggle replace')} aria-expanded={s.showRepl} onClick={() => set({ showRepl: !s.showRepl })}>
          <Ci name="chevron-right" className={`chev${s.showRepl ? ' open' : ''}`} />
        </button>
        <div className="scol">
          <div className="sbox">
            <input ref={input} value={s.q} onChange={(e) => set({ q: e.target.value })} placeholder={t('Search')} aria-label={t('Search in files')} />
            {toggle('caseSensitive', 'Aa', t('Match case'))}
            {toggle('wholeWord', 'ab', t('Match whole word'))}
            {toggle('regex', '.*', t('Regular expression'))}
          </div>
          {s.showRepl && (
            <div className="sbox">
              <input value={s.repl} onChange={(e) => set({ repl: e.target.value })} placeholder={t('Replace')} aria-label={t('Replace')}
                onKeyDown={(e) => hot(e, 'confirm') && groups.size && replace([...groups.keys()])} />
              <button title={kbd(t('Replace all ⌘↵'))} disabled={!groups.size} onClick={() => replace([...groups.keys()])}>{t('All')}</button>
            </div>
          )}
        </div>
      </div>
      <button className="sglobs" onClick={() => set({ showGlobs: !s.showGlobs })} aria-expanded={s.showGlobs}>{s.showGlobs ? t('hide') : t('files to include / exclude')}{!s.showGlobs && (s.include || s.exclude) ? ' ' + t('(on)') : ''}</button>
      {s.showGlobs && (
        <div className="sglob">
          <label>{t('files to include')}<input value={s.include} onChange={(e) => set({ include: e.target.value })} placeholder={t('e.g. src, *.ts')} /></label>
          <label>{t('files to exclude')}<input value={s.exclude} onChange={(e) => set({ exclude: e.target.value })} placeholder={t('e.g. **/*.test.ts, docs')} /></label>
        </div>
      )}
      {(hits || busy) && <div className="shint">{err || (hits?.length ? t('{n} results in {files} files', { n: hits.length, files: groups.size }) : busy ? t('Searching…') : t('No results'))}{!err && hits && hits.length >= MAX_HITS && <> · {t('only the first {n}: narrow the search', { n: MAX_HITS.toLocaleString() })}</>}</div>}
      {[...groups].map(([path, hs]) => (
        <div key={path}>
          <div className="fl sfile" role="button" tabIndex={0} aria-expanded={!shut(path, hs)} onClick={() => setFolded((f) => ({ ...f, [path]: !shut(path, hs) }))} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setFolded((f) => ({ ...f, [path]: !shut(path, hs) })))} title={path} draggable onDragStart={(e) => dragFiles(e, [abs(pid, path)])}>
            <span className="tw"><Ci name="chevron-right" className={`chev${shut(path, hs) ? '' : ' open'}`} /></span>
            <FileIcon name={path.split('/').pop()!} />
            <span className="nm">{path.split('/').pop()}</span>
            <small>{path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''}</small>
            {s.showRepl && <button className="srepl" title={t('Replace in this file')} onClick={(e) => { e.stopPropagation(); replace([path]) }}>{t('Replace')}</button>}
            <span className="cnt">{hs.length}</span>
          </div>
          {!shut(path, hs) && hs.map((h) => (
            <button key={`${h.line}:${h.col}`} className="fl sline" draggable onDragStart={(e) => dragFiles(e, [abs(pid, h.path)])} onClick={() => openFile(pid, abs(pid, h.path), { preview: true, line: h.line, col: h.col })} onDoubleClick={() => openFile(pid, abs(pid, h.path), { line: h.line, col: h.col })}>
              <span className="ln">{h.line}</span>
              <Line h={h} repl={repl} />
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
// memo: the editor reports its cursor on every keystroke, re-rendering the Code view around it
export const SearchPanel = memo(SearchPanelView)
