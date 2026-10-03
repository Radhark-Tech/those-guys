import { useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../api'
import { openFile, abs, toggleQuickOpen, pc, rel, tabPath } from './codeStore'
import { FileIcon } from '../look'
import { t } from '../../../shared/i18n'

/** Subsequence match, scored so filename hits, consecutive runs and word starts win. */
export function fuzzy(query: string, path: string): number {
  const q = query.toLowerCase().replace(/\s+/g, '')
  if (!q) return 1
  const p = path.toLowerCase()
  const nameStart = p.lastIndexOf('/') + 1
  let score = 0
  let pi = 0
  let run = 0
  for (const ch of q) {
    const i = p.indexOf(ch, pi)
    if (i < 0) return 0
    run = i === pi ? run + 1 : 0
    score += 1 + run * 3 + (i >= nameStart ? 4 : 0) + (i === 0 || '/._-'.includes(p[i - 1]) ? 3 : 0)
    pi = i + 1
  }
  return score - p.length * 0.01
}

export function QuickOpen({ pid }: { pid: string }) {
  const [files, setFiles] = useState<string[]>([])
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    call('fs:all', pid).then(setFiles)
  }, [pid])

  // ":42" or "file:42" jumps to a line
  const [term, lineStr] = q.split(':')
  const line = lineStr ? parseInt(lineStr, 10) || undefined : undefined
  const recent = useMemo(() => pc(pid).tabs.map((t) => rel(pid, t.path)), [pid])
  const results = useMemo(() => {
    if (!term) return [...new Set([...recent, ...files])].slice(0, 60)
    return files
      .map((f) => [f, fuzzy(term, f) + (recent.includes(f) ? 2 : 0)] as const)
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 60)
      .map(([f]) => f)
  }, [term, files, recent])

  useEffect(() => {
    setSel(0)
  }, [q])
  useEffect(() => {
    list.current?.children[sel]?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  const go = (f: string | undefined) => {
    toggleQuickOpen(false)
    if (!f && line) {
      const path = tabPath(pid, pc(pid).active)
      if (path) openFile(pid, path, { line })
      return
    }
    if (f) openFile(pid, abs(pid, f), { line })
  }

  return (
    <div className="scrim qscrim" onMouseDown={(e) => e.target === e.currentTarget && toggleQuickOpen(false)}>
      <div className="qopen" role="dialog" aria-label={t('Go to file')}>
        <input autoFocus value={q} placeholder={t('Go to file… (add :line to jump)')} aria-label={t('Go to file')}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(results.length - 1, s + 1)) }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)) }
            if (e.key === 'Enter') go(term ? results[sel] : q.startsWith(':') ? undefined : results[sel])
            if (e.key === 'Escape') toggleQuickOpen(false)
          }} />
        <div className="qlist" ref={list}>
          {results.map((f, i) => (
            <button key={f} className={`qitem${i === sel ? ' on' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => go(f)}>
              <FileIcon name={f.split('/').pop()!} />
              <b>{f.split('/').pop()}</b>
              <small>{f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : ''}</small>
              {!term && recent.includes(f) && <em>{t('open')}</em>}
            </button>
          ))}
          {!results.length && <div className="qitem"><small>{t('No matching files')}</small></div>}
        </div>
      </div>
    </div>
  )
}
