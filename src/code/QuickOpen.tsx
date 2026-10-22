import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { call, kbd } from '../api'
import { toast } from '../state/store'
import { openFile, openToSide, abs, toggleQuickOpen, pc, rel, tabPath, upd, saveAll, reopenClosed, togglePanel, parsePalette, isMd, useCode, showOutline, toggleSec, joinGroups, refs, recentFiles, type ProjectCode } from './codeStore'
import { restartLanguageServers } from './lsp'
import { newTerm, splitTerm, killTerm } from './Terminals'
import { Ci, SymIcon, type CiName } from './Ci'
import { lastEditor, monaco, shortcutOf, toggleWordWrap } from './vscode'
import { symbols, type Sym } from './outline'
import { FileIcon } from '../look'
import { t } from '../../shared/i18n'

/** Where a subsequence match puts each query char (the first fit); [] when it doesn't match. */
export function hits(query: string, s: string): number[] {
  const p = s.toLowerCase()
  const at: number[] = []
  for (const ch of query.toLowerCase().replace(/\s+/g, '')) {
    const i = p.indexOf(ch, at.length ? at[at.length - 1] + 1 : 0)
    if (i < 0) return []
    at.push(i)
  }
  return at
}

/** Subsequence match, scored so filename hits, consecutive runs and word starts win. */
export function fuzzy(query: string, path: string): number {
  if (!query.trim()) return 1
  const at = hits(query, path)
  if (!at.length) return 0
  const p = path.toLowerCase()
  const nameStart = p.lastIndexOf('/') + 1
  let score = 0
  let run = 0
  at.forEach((i, k) => {
    run = i === (k ? at[k - 1] + 1 : 0) ? run + 1 : 0
    score += 1 + run * 3 + (i >= nameStart ? 4 : 0) + (i === 0 || '/._-'.includes(p[i - 1]) ? 3 : 0)
  })
  return score - p.length * 0.01
}

/** A shortcut as keycaps: one per chord (⌘K ⌘\\), else one per modifier and the key. */
export const chips = (s: string) => (s.includes(' ') ? s.split(' ') : s.length > 2 && s.includes('+') ? s.split('+') : s.match(/[⌘⌃⌥⇧]|[^⌘⌃⌥⇧]+/g) ?? [s])

/** Text with the matched chars marked. */
const Hl = ({ s, at }: { s: string; at?: number[] }) => <>{at?.length ? s.split('').map((c, i) => (at.includes(i) ? <mark key={i}>{c}</mark> : c)) : s}</>

interface Row { key: string; icon?: ReactNode; label: string; at?: number[]; hint?: string; hintAt?: number[]; right?: string; keys?: string; run: () => void; side?: () => void } // side: ⌘Enter

const RECENT = 'tg.code.recentCommands'
const recentCmds = (): string[] => { try { return JSON.parse(localStorage.getItem(RECENT) ?? '[]') } catch { return [] } }
const ran = (id: string) => localStorage.setItem(RECENT, JSON.stringify([id, ...recentCmds().filter((x) => x !== id)].slice(0, 5)))

/** The app's own commands; the editor's come from its action list. */
function appCommands(pid: string): { id: string; icon: CiName; label: string; kbd?: string; run: () => void }[] {
  const act = () => { const p = pc(pid); return p.tabs.find((x) => x.key === p.active) }
  const side = (s: 'files' | 'search' | 'git') => () => upd(pid, (p) => ({ ...p, side: s }))
  const show = (panel: ProjectCode['panel']) => () => upd(pid, (p) => ({ ...p, termOpen: true, panel }))
  return [
    { id: 'sidebar', icon: 'layout-sidebar-left', label: t('Toggle sidebar'), kbd: '⌘B', run: () => upd(pid, (p) => ({ ...p, side: p.side ? null : 'files' })) },
    { id: 'terminal', icon: 'terminal', label: t('Toggle terminal'), kbd: '⌘J', run: () => togglePanel(pid, 'term') },
    { id: 'newTerm', icon: 'add', label: t('New terminal'), run: () => void newTerm(pid) },
    { id: 'splitTerm', icon: 'split-horizontal', label: t('Split terminal'), run: () => void splitTerm(pid) },
    { id: 'killTerm', icon: 'trash', label: t('Kill terminal'), run: () => killTerm(pid) },
    { id: 'panelMax', icon: 'screen-full', label: t('Toggle maximized panel'), run: () => upd(pid, (p) => ({ ...p, termOpen: true, panelMax: !p.panelMax })) },
    { id: 'problems', icon: 'error', label: t('Toggle problems'), kbd: '⇧⌘M', run: () => togglePanel(pid, 'problems') },
    { id: 'focusProblems', icon: 'error', label: t('Focus Problems'), run: show('problems') },
    { id: 'lspRestart', icon: 'refresh', label: t('Restart language server'), run: () => { const a = act(); const lang = a && refs.get(a.path)?.object.textEditorModel?.getLanguageId(); if (lang) void restartLanguageServers(pid, lang) } },
    { id: 'focusOutput', icon: 'output', label: t('Focus Output'), run: show('output') },
    { id: 'focusPorts', icon: 'plug', label: t('Focus Ports'), run: show('ports') },
    { id: 'explorer', icon: 'files', label: t('Show Explorer'), kbd: '⇧⌘E', run: side('files') },
    { id: 'search', icon: 'search', label: t('Show Search'), kbd: '⇧⌘F', run: side('search') },
    { id: 'scm', icon: 'source-control', label: t('Show Source Control'), kbd: '⇧⌘G', run: side('git') },
    { id: 'outline', icon: 'list-tree', label: t('Show Outline'), run: () => showOutline(pid) },
    { id: 'outlineToggle', icon: 'list-tree', label: t('Toggle Outline'), run: () => (upd(pid, (p) => ({ ...p, side: 'files' })), toggleSec(pid, 'outline')) },
    { id: 'split', icon: 'split-horizontal', label: t('Split right'), run: () => { const a = act(); if (a) openToSide(pid, a.path, { kind: a.kind, ref: a.ref }) } },
    { id: 'join', icon: 'close-all', label: t('Join editor groups'), run: () => joinGroups(pid) },
    { id: 'saveAll', icon: 'save-all', label: t('Save all'), kbd: '⌥⌘S', run: () => void saveAll(pid) },
    { id: 'reopen', icon: 'history', label: t('Reopen closed tab'), kbd: '⇧⌘T', run: () => void reopenClosed(pid) },
    { id: 'wrap', icon: 'word-wrap', label: t('Toggle word wrap'), kbd: '⌥Z', run: toggleWordWrap },
    { id: 'md', icon: 'preview', label: t('Toggle Markdown preview'), kbd: '⇧⌘V', run: () => { const a = act(); if (a && isMd(a.path)) openFile(pid, a.path, { kind: a.kind === 'md' ? 'file' : 'md' }) } },
    { id: 'copyPath', icon: 'copy', label: t('Copy file path'), run: () => { const a = act(); if (a) navigator.clipboard.writeText(a.path).then(() => toast(t('Copied path'))) } },
    { id: 'changes', icon: 'git-compare', label: t('Open changes'), run: () => { const a = act(); if (a) openFile(pid, a.path, { kind: 'diff' }) } },
  ]
}

export function QuickOpen({ pid }: { pid: string }) {
  const [files, setFiles] = useState<string[]>([])
  const init = useCode((s) => s.quickText)
  const [q, setQ] = useState(init)
  useEffect(() => setQ(init), [init]) // ⇧⌘P while it's open on files
  const [sel, setSel] = useState(0)
  const [syms, setSyms] = useState<Sym[]>([])
  const [keys, setKeys] = useState<Record<string, string | undefined>>({})
  const list = useRef<HTMLDivElement>(null)
  const { mode, term, line } = parsePalette(q)
  const editor = lastEditor()
  const actions = useMemo(() => editor?.getSupportedActions().filter((a) => a.id !== 'editor.action.toggleWordWrap') ?? [], [editor]) // ours keeps the setting
  useEffect(() => {
    call('fs:all', pid).then(setFiles)
  }, [pid])
  useEffect(() => {
    if (mode === 'cmd') Promise.all(actions.map(async (a) => [a.id, await shortcutOf(a.id).catch(() => undefined)] as const)).then((e) => setKeys(Object.fromEntries(e)))
    const m = editor?.getModel()
    if (mode === 'sym' && m) symbols(m).then(setSyms)
  }, [mode === 'cmd', mode === 'sym'])

  const recent = useMemo(() => [...new Set([...pc(pid).tabs.map((t) => t.path), ...recentFiles(pid)])].map((p) => rel(pid, p)), [pid])
  const [rows, nRecent]: [Row[], number] = useMemo(() => {
    const close = () => toggleQuickOpen(false)
    if (mode === 'cmd') {
      const cmd = (key: string, label: string, icon: ReactNode, keys: string | undefined, run: () => void): Row => ({ key, icon, label, at: term ? hits(term, label) : undefined, keys, run: () => (close(), ran(key), run()) })
      const all: Row[] = [
        ...appCommands(pid).map((c) => cmd('app:' + c.id, c.label, <Ci name={c.icon} />, c.kbd && kbd(c.kbd), c.run)),
        ...actions.map((a) => cmd(a.id, a.label, <span className="cdi" />, keys[a.id], () => (editor!.focus(), a.run()))),
      ]
      const found = term ? all.map((r) => [r, fuzzy(term, r.label)] as const).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]).map(([r]) => r) : all
      const used = recentCmds().map((id) => found.find((r) => r.key === id)).filter((r) => !!r)
      return [[...used, ...found.filter((r) => !used.includes(r))], used.length]
    }
    if (mode === 'sym') {
      const path = tabPath(pid, pc(pid).active)
      const kind = (k: number) => monaco.languages.SymbolKind[k]
      return [syms.filter((s) => !term || fuzzy(term, s.name) > 0).map((s, i) => ({ key: i + s.name, icon: <SymIcon kind={s.kind} />, label: s.name, at: term ? hits(term, s.name) : undefined, hint: kind(s.kind), run: () => (close(), path && openFile(pid, path, { line: s.line, col: s.col })) })), 0]
    }
    const hit = (f: string): Row => {
      const cut = f.lastIndexOf('/') + 1
      const at = term ? hits(term, f) : []
      return { key: f, icon: <FileIcon name={f.slice(cut)} />, label: f.slice(cut), at: at.filter((i) => i >= cut).map((i) => i - cut), hint: f.slice(0, Math.max(0, cut - 1)), hintAt: at.filter((i) => i < cut - 1), right: !term && recent.includes(f) ? t('open') : undefined, run: () => (close(), openFile(pid, abs(pid, f), { line })), side: () => (close(), openToSide(pid, abs(pid, f), { line })) }
    }
    if (!term) return [[...new Set([...recent, ...files])].slice(0, 60).map(hit), 0]
    return [files.map((f) => [f, fuzzy(term, f)] as const).filter(([, s]) => s > 0).map(([f, s]) => [f, s + (recent.includes(f) ? 2 : 0)] as const).sort((a, b) => b[1] - a[1]).slice(0, 60).map(([f]) => hit(f)), 0]
  }, [mode, term, line, files, recent, syms, keys, actions])

  useEffect(() => {
    setSel(0)
  }, [q])
  useEffect(() => {
    list.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  // ":42" alone: no file to pick, jump in the current one
  const jump = () => {
    toggleQuickOpen(false)
    const path = tabPath(pid, pc(pid).active)
    if (path && line) openFile(pid, path, { line })
  }
  const place = mode === 'cmd' ? t('Type a command') : mode === 'sym' ? t('Go to symbol in file') : t('Go to file… (add :line to jump, > for commands, @ for symbols)')

  return (
    <div className="scrim qscrim" onMouseDown={(e) => e.target === e.currentTarget && toggleQuickOpen(false)}>
      <div className="qopen" role="dialog" aria-label={t('Go to file')}>
        <input autoFocus value={q} placeholder={place} aria-label={t('Go to file')}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(rows.length - 1, s + 1)) }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)) }
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && rows[sel]?.side) rows[sel].side!()
            else if (e.key === 'Enter') mode === 'file' && !term && line ? jump() : rows[sel]?.run()
            if (e.key === 'Escape') toggleQuickOpen(false)
          }} />
        <div className="qhint">
          {([['>', t('commands')], ['@', t('symbols')], [':', t('line')]] as const).map(([p, label]) => <button key={p} onClick={() => setQ(p)}><b>{p}</b> {label}</button>)}
        </div>
        <div className="qlist" ref={list}>
          {rows.map((r, i) => (
            <Fragment key={r.key}>
              {mode === 'cmd' && nRecent > 0 && (i === 0 || i === nRecent) && <div className="qgrp">{i ? t('other commands') : t('recently used')}</div>}
              <button data-i={i} className={`qitem${i === sel ? ' on' : ''}`} onMouseEnter={() => setSel(i)} onClick={r.run}>
                {r.icon}
                <b><Hl s={r.label} at={r.at} /></b>
                {r.hint && <small><Hl s={r.hint} at={r.hintAt} /></small>}
                {r.right && <em>{r.right}</em>}
                {r.keys && <kbd>{chips(r.keys).map((k, j) => <span key={j}>{k}</span>)}</kbd>}
              </button>
            </Fragment>
          ))}
          {!rows.length && <div className="qitem"><small>{mode === 'file' ? t('No matching files') : t('No matching results')}</small></div>}
        </div>
      </div>
    </div>
  )
}
