import { useEffect, useRef, useState } from 'react'
import { call, errText, mod, kbd } from '../api'
import { toast } from '../state/store'
import { openFile, abs } from './codeStore'
import { FileIcon } from '../look'
import type { SearchOpts } from '../../../main/files'
import { t } from '../../../shared/i18n'

type Hit = { path: string; line: number; col: number; len: number; text: string }
type Query = SearchOpts & { q: string; repl: string; showRepl: boolean; showGlobs: boolean }

// the query survives switching panels, like VS Code's
const last = new Map<string, Query>()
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
export function SearchPanel({ pid }: { pid: string }) {
  const [s, setS] = useState<Query>(last.get(pid) ?? blank)
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [err, setErr] = useState('')
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [run, setRun] = useState(0) // bump to search again (after replacing)
  const input = useRef<HTMLInputElement>(null)
  const seq = useRef(0)
  const set = (p: Partial<Query>) => setS((x) => ({ ...x, ...p }))
  const opts = (): SearchOpts => ({ regex: s.regex, caseSensitive: s.caseSensitive, wholeWord: s.wholeWord, include: s.include, exclude: s.exclude })

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  useEffect(() => void last.set(pid, s), [pid, s])
  useEffect(() => {
    const n = ++seq.current // clearing the query outdates a search still running too
    if (!s.q) {
      setHits(null)
      return
    }
    const timer = setTimeout(async () => {
      let e = ''
      const r = await call('fs:search', pid, s.q, opts()).catch((x) => ((e = errText(x)), []))
      if (n === seq.current) (setHits(r), setErr(e))
    }, 220)
    return () => clearTimeout(timer)
  }, [s.q, s.regex, s.caseSensitive, s.wholeWord, s.include, s.exclude, pid, run])

  const groups = new Map<string, Hit[]>()
  for (const h of hits ?? []) groups.set(h.path, [...(groups.get(h.path) ?? []), h])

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
  const toggle = (k: 'regex' | 'caseSensitive' | 'wholeWord', label: string, title: string) => (
    <button className={s[k] ? 'on' : ''} title={title} aria-pressed={!!s[k]} onClick={() => set({ [k]: !s[k] })}>{label}</button>
  )

  return (
    <div className="search">
      <div className="sidehead">
        <span>{t('Search')}</span>
        <span className="grow" />
        {s.q && <button className="pa" title={t('Clear')} onClick={() => set({ q: '', repl: '' })}>{t('Clear')}</button>}
      </div>
      <div className="srow">
        <button className="pa stw" title={t('Toggle replace')} aria-expanded={s.showRepl} onClick={() => set({ showRepl: !s.showRepl })}>
          <svg className="ic" viewBox="0 0 24 24" aria-hidden style={{ transform: s.showRepl ? 'rotate(90deg)' : undefined }}><path d="M9 6l6 6-6 6" /></svg>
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
                onKeyDown={(e) => e.key === 'Enter' && mod(e) && groups.size && replace([...groups.keys()])} />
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
      {hits && <div className="shint">{err || (hits.length ? t('{n} results in {files} files', { n: `${hits.length}${hits.length >= 2000 ? '+' : ''}`, files: groups.size }) : t('No results'))}</div>}
      {[...groups].map(([path, hs]) => (
        <div key={path}>
          <div className="fl sfile" role="button" tabIndex={0} onClick={() => setFolded((f) => ({ ...f, [path]: !f[path] }))} title={path}>
            <span className="tw">{folded[path] ? '▸' : '▾'}</span>
            <FileIcon name={path.split('/').pop()!} />
            <span className="nm">{path.split('/').pop()}</span>
            <small>{path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''}</small>
            {s.showRepl && <button className="srepl" title={t('Replace in this file')} onClick={(e) => { e.stopPropagation(); replace([path]) }}>{t('Replace')}</button>}
            <span className="cnt">{hs.length}</span>
          </div>
          {!folded[path] && hs.map((h) => (
            <button key={`${h.line}:${h.col}`} className="fl sline" onClick={() => openFile(pid, abs(pid, h.path), { preview: true, line: h.line, col: h.col })} onDoubleClick={() => openFile(pid, abs(pid, h.path), { line: h.line, col: h.col })}>
              <span className="ln">{h.line}</span>
              <Line h={h} repl={repl} />
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
