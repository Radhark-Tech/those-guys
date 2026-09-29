import { useEffect, useRef, useState } from 'react'
import { call } from '../api'
import { openFile, abs } from './codeStore'
import { FileIcon } from '../look'

type Hit = { path: string; line: number; col: number; text: string }

/** Find in files (ripgrep). Results grouped by file; click a line to jump to it. */
export function SearchPanel({ pid }: { pid: string }) {
  const [q, setQ] = useState('')
  const [regex, setRegex] = useState(false)
  const [cs, setCs] = useState(false)
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [err, setErr] = useState('')
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const input = useRef<HTMLInputElement>(null)
  const seq = useRef(0)

  useEffect(() => {
    input.current?.focus()
  }, [])
  useEffect(() => {
    if (!q.trim()) {
      setHits(null)
      return
    }
    const n = ++seq.current
    const t = setTimeout(async () => {
      let e = ''
      const r = await call('fs:search', pid, q, { regex, caseSensitive: cs }).catch((x) => ((e = String(x?.message ?? x).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')), []))
      if (n === seq.current) (setHits(r), setErr(e))
    }, 220)
    return () => clearTimeout(t)
  }, [q, regex, cs, pid])

  const groups = new Map<string, Hit[]>()
  for (const h of hits ?? []) groups.set(h.path, [...(groups.get(h.path) ?? []), h])

  return (
    <div className="search">
      <div className="sidehead"><span>Search</span></div>
      <div className="sbox">
        <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search in files" aria-label="Search in files" />
        <button className={cs ? 'on' : ''} title="Match case" onClick={() => setCs(!cs)}>Aa</button>
        <button className={regex ? 'on' : ''} title="Regular expression" onClick={() => setRegex(!regex)}>.*</button>
      </div>
      {hits && <div className="shint">{err || (hits.length ? `${hits.length}${hits.length >= 2000 ? '+' : ''} results in ${groups.size} files` : 'No results')}</div>}
      {[...groups].map(([path, hs]) => (
        <div key={path}>
          <button className="fl sfile" onClick={() => setFolded((f) => ({ ...f, [path]: !f[path] }))} title={path}>
            <span className="tw">{folded[path] ? '▸' : '▾'}</span>
            <FileIcon name={path.split('/').pop()!} />
            <span className="nm">{path.split('/').pop()}</span>
            <small>{path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''}</small>
            <span className="cnt">{hs.length}</span>
          </button>
          {!folded[path] && hs.map((h) => (
            <button key={`${h.line}:${h.col}`} className="fl sline" onClick={() => openFile(pid, abs(pid, h.path), { preview: true, line: h.line, col: h.col })} onDoubleClick={() => openFile(pid, abs(pid, h.path), { line: h.line, col: h.col })}>
              <span className="ln">{h.line}</span>
              <span className="nm">{h.text.trim().slice(0, 200)}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
