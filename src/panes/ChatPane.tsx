import { hot, hint } from '../shortcuts'
import { Fragment, memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useApp, get, set, useVisible, toast, drafts, acct, acctColor, acctIcon, acctLogo, acctName, effortLabel, effortShort, effortsOf, modelLabel, rememberModel, shown, type ChatState } from '../state/store'
import { addPane, forkChat, moveChat, switchSession, enqueue, sendToShell, loadChat, openInCode, openMeeting, openTeam, orchestrate, revealChat, send, setChatModel, showWorker, steer, unqueue, updateAgent } from '../state/actions'
import { call, errText, isWin, slash, kbd, OS } from '../api'
import { popAt, closePop, menuAt, openMenu, noAutocorrect, type MenuItem } from '../ui'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { ModelPicker } from './ModelPicker'
import { WorkflowBars, WorkflowCard } from './WorkflowCard'
import { BgCard } from './BgCard'
import { FindingsCard, ShippedCard } from './FindingsCard'
import { ShipDock } from './ShipDock'
import { AgentPet } from './AgentMark'
import { EDITS, toolDigest, turnStats } from './digest'
import { AGENT_NAME, QUICK, SHIP_TURN, reactionOf } from '../../shared/types'
import type { ChatMeta, ChromeStatus, LogEntry, ModelChoice, PermissionDecision, PlanReply, Question, SlashCommand, Team, WorkflowView, BgTask } from '../../shared/types'
import type { PastPrompt, Recap } from '../../shared/contracts'
import { envCmd, shq } from '../../shared/os'
import { dateLocale, t } from '../../shared/i18n'
import { ARCHIVE, DOCUMENT, IMAGE, deskOutName, openChatFile, resolveDeskFile } from './fileLinks'
import { showArtifact } from '../chrome/Artifacts'
import { openSettings, showNews, useAutocomplete, useCodexFast, useRecapPref, useStepsPref } from '../chrome/Onboarding'
import { StepsBar, type StepsSize } from './Steps'
import { turnSteps } from './turnSteps'
import { McpCard } from '../chrome/Mcp'
import { useDictation } from './Dictate'
import { BranchChip, WorktreeStrip } from './Worktree'
import { ChatStarters, themeMenu } from '../chrome/Chrome'

/** How long the running prompt has been going, in minutes; ticks while shown. */
/** Screen shots taken `y` CSS px apart, `vh` tall, into one page cut in slices: Claude shrinks very tall images past reading. */
export async function stitch(tiles: { png: Uint8Array; y: number }[], vh: number, put: (blob: Blob) => Promise<void>): Promise<void> {
  if (!tiles.length || vh <= 0) return
  const first = await createImageBitmap(new Blob([tiles[0].png as BlobPart], { type: 'image/png' }))
  const width = first.width
  const k = first.height / vh // pixels per CSS px (2 on Retina)
  first.close()
  const H = Math.round((tiles[tiles.length - 1].y + vh) * k)
  const SLICE = 4000
  for (let top = 0; top < H; top += SLICE) {
    const c = new OffscreenCanvas(width, Math.min(SLICE, H - top))
    const g = c.getContext('2d')!
    for (const x of tiles) {
      const bit = await createImageBitmap(new Blob([x.png as BlobPart], { type: 'image/png' }))
      g.drawImage(bit, 0, Math.round(x.y * k) - top)
      bit.close()
    }
    await put(await c.convertToBlob({ type: 'image/png' }))
  }
}
const MAX_DROP = 50 * 1024 * 1024 // bytes go over IPC into the project
const hello = (h =new Date().getHours()) => (h < 5 ? t('Up late?') : h < 12 ? t('Good morning') : h < 18 ? t('Good afternoon') : t('Good evening'))

type Stage = 'build' | 'plan'
const STAGES: [Stage, string, string][] = [
  ['build', t('Build'), t('Make the changes (⇧Tab)')],
  ['plan', t('Plan'), t('Plan only, no edits (⇧Tab)')],
]
const PROMPT: Record<Stage, string> = { build: t('Build amazing things'), plan: t('What should we plan?') }

const COMP_H = 'tg.compH' // the composer's dragged height, shared by every chat
/* Prompt history: what you sent here (kept locally) plus what you typed into the CLIs. */
const SENT = 'tg.prompts'
const sent = (): PastPrompt[] => {
  try {
    return JSON.parse(localStorage.getItem(SENT) ?? '[]')
  } catch {
    return []
  }
}
function remember(text: string, project?: string) {
  const t = text.trim()
  if (t) localStorage.setItem(SENT, JSON.stringify([{ text: t, ts: Date.now(), project }, ...sent().filter((p) => p.text !== t)].slice(0, 500)))
}
/** Newest first, each text once; `project` narrows to prompts from that folder (Codex doesn't log one, so ↑ skips it). */
async function pastPrompts(project?: string): Promise<string[]> {
  const cli = await call('history:prompts').catch(() => [] as PastPrompt[])
  return [...new Set([...sent(), ...cli].filter((p) => !project || p.project === project).sort((x, y) => y.ts - x.ts).map((p) => p.text))]
}

/** Build or Plan (neither while read only); how Build edits (ask or auto-approve) lives in the model picker. */
function ModeSwitch({ stage, onPick, agy }: { stage?: Stage; onPick: (s: Stage) => void; agy?: boolean }) {
  return (
    <div className="modes" role="radiogroup" aria-label={t('Mode')} data-stage={stage}>
      <span className="pill" />
      {STAGES.map(([s, label, title]) => <button key={s} role="radio" aria-checked={stage === s} title={agy && s === 'plan' ? t("Antigravity's plan is a request, not a lock: it may still run what you allowed with 'always'.") : kbd(title)} onClick={() => onPick(s)}>{label}</button>)}
    </div>
  )
}

// Chat links act like a terminal's: plain clicks select text, ⌘-click opens in the browser (via main's
// window-open handler). Holding ⌘ turns on the pointer cursor over them.
const cmdHeld = (on: boolean) => document.documentElement.classList.toggle('cmd-held', on)
addEventListener('keydown', (e) => cmdHeld(isWin ? e.ctrlKey : e.metaKey))
addEventListener('keyup', (e) => cmdHeld(isWin ? e.ctrlKey : e.metaKey))
addEventListener('blur', () => cmdHeld(false))
/** A file link's path, resolved against its chat's folder (a PR checkout, a run's folder) or else its project, and line. */
function fileLink(a: HTMLAnchorElement) {
  const f = a.dataset.file && /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)\S*)?$/.exec(a.dataset.file)
  const pid = (a.closest('[data-pid]') as HTMLElement | null)?.dataset.pid
  if (!f || !pid) return null
  const root = (a.closest('[data-root]') as HTMLElement | null)?.dataset.root ?? get().projects.find((p) => p.id === pid)?.path ?? ''
  // an agent in WSL writes its Linux paths (/home/me/x): on Windows they're under the distro's //wsl.localhost/<name>
  const wsl = /^\/\/wsl(?:\.localhost|\$)\/[^/]+/i.exec(root)?.[0]
  const path = slash(f[1])
  const linux = wsl && /^\/[^/]/.test(path)
  const relative = !linux && !/^([a-z]:)?\//i.test(path)
  const name = path.replace(/^\.\//, '')
  const full = linux ? wsl + path : relative ? `${root}/${name}` : path
  // a name an agent saved to .those-guys/out ("it's in Artifacts") is there, not at the root
  return {
    pid, path: full,
    ...(pid === QUICK ? { desk: { name: path, root, chatId: (a.closest('[data-chat-id]') as HTMLElement | null)?.dataset.chatId } } : {}),
    out: relative ? `${root}/.those-guys/out/${name}` : undefined,
    line: Number(f[2] ?? f[3]) || undefined,
  }
}
/** The link's file, or its copy in .those-guys/out when only that one exists. */
async function located<F extends { path: string; out?: string; desk?: { name: string; root?: string; chatId?: string } }>(f: F): Promise<F> {
  if (f.desk) return { ...f, path: await resolveDeskFile(f.desk.name, f.desk.chatId, f.desk.root) }
  if (!f.out) return f
  const found = async (p: string) => (await call('fsp:probe', p).catch(() => null))?.ok
  return !(await found(f.path)) && (await found(f.out)) ? { ...f, path: f.out } : f
}
const HTML = /\.html?$/i
const browse = (pid: string, path: string) => call('fs:browse', pid, path, t("{name} doesn't exist yet", { name: path.split(/[\\/]/).pop() ?? path })).catch((x) => toast(errText(x)))
addEventListener('click', (e) => {
  const a = (e.target as Element).closest?.('.tui a') as HTMLAnchorElement | null
  if (!a) return
  e.preventDefault()
  // a meeting cited by an Ask across meetings: opened at the line, that chat kept beside it
  const [mid, at] = a.dataset.meeting?.split('#') ?? []
  if (mid) return openMeeting(mid, get().view === 'meetings' ? get().meetSel.chatId : undefined, { at })
  const pid = (a.closest('[data-pid]') as HTMLElement | null)?.dataset.pid
  if (a.dataset.artifact !== undefined) return pid && void showArtifact(pid, a.dataset.artifact, (a.closest('[data-chat-id]') as HTMLElement | null)?.dataset.chatId)
  // File paths open on a plain click, using the viewer or save dialog for attachments.
  const f = fileLink(a)
  // a PR's Ask card takes a link into the PR's diff for itself (it cancels the event): it shows the line in Review
  const card = a.closest('.rask')
  if (f && card && !card.dispatchEvent(new CustomEvent('tg-file', { detail: f, cancelable: true }))) return
  if (f) void located(f).then(async (f) => {
    // a file a Desk chat saved opens in the Files panel beside it: previewed, with its versions
    const saved = f.desk && await deskOutName(f.path)
    if (saved) return showArtifact(QUICK, saved, f.desk!.chatId)
    return HTML.test(f.path) ? browse(f.pid, f.path) : openChatFile(f.pid, f.path, f.line)
  }).catch((x) => toast(errText(x)))
  else if ((isWin ? e.ctrlKey : e.metaKey) && !a.dataset.file) window.open(a.href)
}, true)
// capture, so it wins over the pane's own menu
addEventListener('contextmenu', (e) => {
  const a = (e.target as Element).closest?.('.tui a[data-file]') as HTMLAnchorElement | null
  const f = a && fileLink(a)
  if (!f || !HTML.test(f.path)) return
  e.preventDefault()
  e.stopPropagation()
  openMenu(e.clientX, e.clientY, [
    { label: t('Open in Browser'), onClick: () => void located(f).then((f) => browse(f.pid, f.path)).catch((x) => toast(errText(x))) },
    { label: t('Open in Code'), onClick: () => void located(f).then((f) => openInCode(f.pid, f.path, f.line)) },
  ])
}, true)

/** Bare http(s) URLs become links (trailing punctuation stays text); main opens them in the browser. */
const URL_RE = /(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]])/g
const links = (text: string, key = ''): ReactNode[] =>
  text.split(URL_RE).map((p, i) => (i % 2 ? <a key={key + i} href={p} title={kbd(t('⌘-click to open'))}>{p}</a> : p))

/** Known file paths (optionally :line[:col]) become links, opened by type. */
const FILE_RE = /(?<![\w/.@-])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:tsx?|jsx?|mjs|cjs|json|jsonl|mdx?|css|scss|html?|py|rb|go|rs|java|kt|swift|c|h|cpp|sh|ya?ml|toml|sql|txt|csv|env|xml|svg|lock|png|jpe?g|gif|webp|bmp|ico|avif|zip|tar|gz|tgz|bz2|xz|7z|rar|pdf|docx?|xlsx?|pptx?|odt|ods|odp|mp4|webm|mov|m4v|mp3|wav|ogg|flac|m4a)(?::\d+(?::\d+)?)?)(?![\w/])/g
const fileTitle = (p: string) => IMAGE.test(p) ? t('Open image') : ARCHIVE.test(p) ? t('Download') : DOCUMENT.test(p) ? t('Open') : (HTML.test(p) ? t('Open in browser\nRight-click to open in Code') : t('Open in Code'))
const files = (text: string, key = ''): ReactNode[] =>
  text.split(/(\bArtifacts\b(?: \(`?[^)`\n]+`?\))?)/g).flatMap((part, j) => j % 2 ? [part] :
    part.split(FILE_RE).map((p, i) => (i % 2 && !(p.includes('.those-guys/out/') && (IMAGE.test(p) || ARCHIVE.test(p) || DOCUMENT.test(p))) ? <a key={`${key}${j}-${i}`} data-file={p} title={fileTitle(p)}>{p}</a> : p)))

/** A file agents saved (any type: the code ones are already file links) and the word Artifacts, with the file named in parentheses after it if any: they open Artifacts there. */
const ART_RE = /(?:[^\s`'"()<>]*\/)?\.those-guys\/out\/([^\s`'"()<>]*[^\s`'"()<>.,;:!?])|\bArtifacts\b(?: \(`?([^)`\n]+?)`?\))?/g
const artifacts = (text: string, key = ''): ReactNode[] => {
  const out: ReactNode[] = []
  let at = 0
  for (const m of text.matchAll(ART_RE)) {
    out.push(text.slice(at, m.index), <a key={key + m.index} data-artifact={m[1] ?? m[2] ?? ''} title={t('Show in Artifacts')}>{m[0]}</a>)
    at = m.index + m[0].length
  }
  out.push(text.slice(at))
  return out
}
const strings = (ns: ReactNode[], f: (s: string, key: string) => ReactNode[], key: string) => ns.flatMap((n, i) => (typeof n === 'string' ? f(n, `${key}${i}`) : n))
/** URLs, then file paths, then Artifacts links in what's left. */
const rich = (text: string, key = ''): ReactNode[] => strings(strings(links(text, key), files, `${key}f`), artifacts, `${key}a`)

/** `code`, **bold** and [links](url) inside agent text, nothing fancier: the transcript is a terminal. */
const inline = (text: string): ReactNode[] =>
  text.split(/(\bArtifacts \(`[^`\n]+`\)|`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^\s)]+\))/g).flatMap((p, i) => {
    const art = /^Artifacts \(`([^`]+)`\)$/.exec(p) // the agent names the file it saved: Artifacts (`report`)
    if (art) return <a key={i} data-artifact={art[1]} title={t('Show in Artifacts')}>Artifacts (<code>{art[1]}</code>)</a>
    if (p.startsWith('`') && p.endsWith('`')) return <code key={i}>{rich(p.slice(1, -1), `${i}-`)}</code>
    if (p.startsWith('**') && p.endsWith('**')) return <b key={i}>{rich(p.slice(2, -2), `${i}-`)}</b>
    const m = /^\[([^\]]+)\]\(([^\s)]+)\)$/.exec(p)
    if (m && m[2].startsWith('meeting:')) return <a key={i} className="mcite" data-meeting={m[2].slice(8)} title={t('Open the meeting there')}>{m[1]}</a>
    // Codex cites files as [name](/abs/path:12)
    if (m) return /^https?:/.test(m[2]) ? <a key={i} href={m[2]} title={`${m[2]}\n${kbd(t('⌘-click to open'))}`}>{m[1]}</a> : <a key={i} data-file={m[2]} title={`${m[2]}\n${fileTitle(m[2])}`}>{m[1]}</a>
    return rich(p, `${i}-`)
  })

/** A markdown table row's cells: `| a | b |` → a, b. */
const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
const isRow = (l?: string) => !!l?.trim().startsWith('|')
const SEP = /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-*:?\s*$/ // |---|:--:|
const FENCE = /^(\s*)```\s*([\w+#.-]*)/
const SHELL_LANG = /^(sh|bash|zsh|shell|console|shellsession|terminal)$/i
const DOC_LANG = /^(markdown|md)$/i
/** Copy text/html (docs, Slack, Notion keep the formatting) and text/plain (editors get the source) at once. */
export function copyRich(html: string, plain: string) {
  // WebKit inlines each element's computed style into copied HTML: on a dark theme the text would paste white
  html = `<div style="color:#000;background:transparent;font-family:Arial,sans-serif">${html}</div>`
  const on = (e: ClipboardEvent) => (e.clipboardData?.setData('text/html', html), e.clipboardData?.setData('text/plain', plain), e.preventDefault())
  document.addEventListener('copy', on, { once: true })
  document.execCommand('copy') // ClipboardItem asks for permission in the webview; the copy event doesn't
  toast(t('Copied: formatted for docs, Markdown for editors'))
}
/** A fenced code block: verbatim, its language and a copy button above it (a shell one also goes to the terminal; a markdown one, text for a document, shows formatted and copies so). Unclosed (still streaming) it runs to the end. */
function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const doc = DOC_LANG.test(lang)
  const [raw, setRaw] = useState(false)
  const html = useMemo(() => (doc ? DOMPurify.sanitize(marked.parse(code, { gfm: true, async: false }) as string) : ''), [doc, code])
  return (
    <div className="mdc">
      <div className="mdch">{lang}
        {doc && <><button aria-pressed={!raw} onClick={() => setRaw(false)}>{t('Formatted')}</button><button aria-pressed={raw} onClick={() => setRaw(true)}>{t('Markdown')}</button></>}
        {SHELL_LANG.test(lang) && <button title={t('Put it at the prompt of this session’s terminal, a new one if there’s none; Enter runs it')} onClick={() => void sendToShell(code)}>{t('Send to terminal')}</button>}
        <button title={doc ? t('Pastes formatted in docs, Slack or Notion, as Markdown in an editor') : undefined} onClick={() => (doc ? copyRich(html, code) : navigator.clipboard.writeText(code).then(() => toast(t('Copied'))))}>{t('Copy')}</button>
      </div>
      {doc && !raw ? <div className="mdbody mdcdoc" dangerouslySetInnerHTML={{ __html: html }} /> : <pre>{code}</pre>}
    </div>
  )
}

/** A line of agent text: a markdown heading bold, a - or * bullet as a dot, the rest as is. */
const mdLine = (l: string, k: number): ReactNode => {
  const h = /^#{1,6}\s+(.*)$/.exec(l)
  if (h) return <b key={k} className="mh">{inline(h[1])}</b>
  const li = /^(\s*)[-*]\s+(.*)$/.exec(l)
  return <Fragment key={k}>{li ? <>{li[1]}• {inline(li[2])}</> : inline(l)}</Fragment>
}
/** Agent text with its fenced code blocks and markdown tables (a header row, a |---| line, rows) as such; headings and bullets marked; the rest as text. */
export const prose = (text: string): ReactNode[] => {
  const lines = text.split('\n')
  const out: ReactNode[] = []
  let from = 0
  const flush = (to: number, trim = false) => {
    while (trim && to > from && !lines[to - 1].trim()) to-- // the blank line before a code block is its margin
    if (to > from) out.push(<Fragment key={out.length}>{lines.slice(from, to).flatMap((l, i) => (i ? ['\n', mdLine(l, from + i)] : [mdLine(l, from + i)]))}</Fragment>)
  }
  for (let i = 0; i < lines.length; i++) {
    const f = FENCE.exec(lines[i])
    if (f) {
      let j = i + 1
      while (j < lines.length && !/^\s*```\s*$/.test(lines[j])) j++
      flush(i, true)
      const code = lines.slice(i + 1, j).map((l) => (l.startsWith(f[1]) ? l.slice(f[1].length) : l.trimStart())) // a fence indented in a list
      out.push(<CodeBlock key={out.length} lang={f[2]} code={code.join('\n')} />)
      from = j + 1
      if (!lines[from]?.trim()) from++ // and the one after
      i = from - 1
      continue
    }
    if (!isRow(lines[i]) || !SEP.test(lines[i + 1] ?? '')) continue
    let j = i + 2
    while (isRow(lines[j])) j++
    flush(i)
    out.push(
      <table key={out.length} className="mdt">
        <thead><tr>{cells(lines[i]).map((c, n) => <th key={n}>{inline(c)}</th>)}</tr></thead>
        <tbody>{lines.slice(i + 2, j).map((l, r) => <tr key={r}>{cells(l).map((c, n) => <td key={n}>{inline(c)}</td>)}</tr>)}</tbody>
      </table>,
    )
    from = j
    i = j - 1
  }
  flush(lines.length)
  return out
}

// entries never change once logged: each one's markdown is parsed once
const proseCache = new WeakMap<object, ReactNode[]>()
const planCache = new WeakMap<object, ReactNode[]>()
const cached = <E extends object>(c: WeakMap<object, ReactNode[]>, e: E, f: (e: E) => ReactNode[]) => c.get(e) ?? (c.set(e, f(e)), c.get(e)!)

/** A plan's markdown, terminal-style: headings bold, bullets and `code`/**bold** inline. */
export const md = (text: string): ReactNode[] =>
  text.split('\n').map((l, i) => {
    const h = /^(#{1,6})\s+(.*)$/.exec(l)
    return <div key={i} className={h ? `h h${h[1].length}` : undefined}>{h ? inline(h[2]) : l.trim() ? inline(l) : '\u00a0'}</div>
  })

// memo: the composer re-renders its pane on every keystroke; the history only changes with its entries
export const Transcript = memo(function Transcript({ pid, chatId, entries, busy, model, end }: { pid: string; chatId: string; entries: LogEntry[]; busy: boolean; model: ModelChoice; end?: ReactNode }) {
  const fast = useCodexFast(model)
  const renderEntries = useDeferredValue(entries)
  const lagging = renderEntries !== entries // the streamed reply's entry may be in, not drawn yet: its preview stays up till then
  const cwd = useApp((s) => s.chats[chatId]?.meta.cwd) // where its relative file links point
  // your messages can be edited and resent, except in a worker (read only), a PR's read-only chat and an orchestrator (its workers would lose track)
  const editable = useApp((s) => { const m = s.chats[chatId]?.meta; return !!m && !m.lead && !m.team && m.mode !== 'review' })
  const ref = useRef<HTMLDivElement>(null)
  const first = renderEntries.findIndex((e) => e.t !== 'switch') // model switches alone don't count as a conversation
  const stick = useRef(true)
  const seen = useRef(renderEntries.length)
  useLayoutEffect(() => {
    if (renderEntries.slice(seen.current).some((e) => e.t === 'user')) stick.current = true // you just sent (its turn_start lands in the same batch): follow it
    seen.current = renderEntries.length
    if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [renderEntries.length, busy, !!end]) // the recap coming in at the end: keep it in view
  useEffect(() => { // the composer or find bar growing shrinks it: keep the end in view
    const el = ref.current!
    const ro = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const flows = new Map<string, WorkflowView>() // workflows that ended, from the log
  const bgs = new Map<string, BgTask>() // background commands that ended, by the Bash call that started them
  const liveBg = new Set(useApp((s) => Object.keys(s.liveBgs[chatId] ?? {}).join(' ')).split(' ')) // and those still running
  const results = new Map<string, Extract<LogEntry, { t: 'tool_result' }>>()
  const answered = new Map<string, string>()
  const replies = new Map<string, Record<string, string> | null>()
  const plans = new Map<string, PlanReply>()
  // the agent's narration between its tool calls (not a turn's answer, the text after its last call): shown smaller
  const mid = new Set<number>()
  let said: number[] = []
  renderEntries.forEach((e, i) => {
    if (e.t === 'text') said.push(i)
    else if (e.t === 'tool_start') (said.forEach((j) => mid.add(j)), (said = []))
    else if (e.t === 'user' || e.t === 'turn_end') said = []
  })
  // turns that ended: their working-out (narration between calls, the calls) folds into one line over the answer.
  // A message you sent mid-turn splits it: what came before it is folded (and answered) on its own side.
  const ended = new Set<number>()
  let opened: number[] = []
  renderEntries.forEach((e, i) => {
    if (e.t === 'turn_start') opened = [i]
    else if (e.t === 'user' && opened.length) opened.push(i)
    else if (e.t === 'turn_end') (opened.forEach((j) => ended.add(j)), (opened = []))
  })
  const work = new Map<number, { at: number[]; names: string[] }>() // by turn: where its working-out is in `out`, and the calls
  let turnAt = -1
  const working = (name?: string) => {
    if (!ended.has(turnAt)) return
    const w = work.get(turnAt) ?? { at: [], names: [] }
    work.set(turnAt, w)
    w.at.push(out.length)
    if (name) w.names.push(name)
  }
  for (const e of renderEntries) {
    if (e.t === 'tool_result') results.set(e.id, e)
    if (e.t === 'workflow') flows.set(e.wf.id, e.wf)
    if (e.t === 'bg') bgs.set(e.bg.id, e.bg)
    if (e.t === 'permission_done') answered.set(e.reqId, e.decision)
    if (e.t === 'question_done') replies.set(e.reqId, e.answers)
    if (e.t === 'plan_done') plans.set(e.reqId, e.reply)
  }
  // the agent's reactions, by the message of yours each one answers; and the last review card (an earlier one's fixes are in it)
  const reacts = new Map<number, Reaction[]>()
  let lastUser = -1
  let lastFindings = -1
  // one card per review: a later report where every finding has its outcome is the same review, so it changes the card it came from; and the files edited since
  const cards = new Map<number, { after?: unknown; edited: string }>()
  const merged = new Set<number>()
  let reactor = model.accountId
  // a turn that only reacted shows as the reaction alone: no header, no time under it
  const quiet = new Set<number>()
  let began = -1
  let only = false
  renderEntries.forEach((e, i) => {
    if (e.t === 'turn_start') (began = i), (only = false)
    else if (e.t === 'react') only = began >= 0
    else if (e.t === 'turn_end') (only && (quiet.add(began), quiet.add(i))), (began = -1)
    else if (e.t !== 'tool_result' && !(e.t === 'tool_start' && e.name === 'mcp__loop__React')) (began = -1), (only = false)
    if (e.t === 'user') lastUser = i
    else if (e.t === 'turn_start') reactor = e.accountId
    else if (e.t === 'react' && lastUser >= 0) reacts.set(lastUser, [...(reacts.get(lastUser) ?? []), { emoji: e.emoji, say: e.say, ts: e.ts, agent: AGENT_NAME[acct(reactor)?.account.provider ?? 'claude'].replace(' Code', '') }])
    else if (e.t === 'tool_start' && e.name === 'ReportFindings') {
      const fs = (e.input as { findings?: { outcome?: string }[] } | undefined)?.findings
      const card = cards.get(lastFindings)
      if (card && Array.isArray(fs) && fs.length > 0 && fs.every((f) => f?.outcome)) (merged.add(i), (card.after = e.input))
      else (lastFindings = i), cards.set(i, { edited: '' })
    } else if (e.t === 'tool_start' && EDITS.has(e.name) && cards.has(lastFindings)) cards.get(lastFindings)!.edited += `\n${(e.input as { file_path?: string } | undefined)?.file_path ?? e.summary}`
  })

  const out: ReactNode[] = []
  let ac = '' // lines take the color of the model whose turn they belong to
  let accountId = ''
  let asked = '' // the last thing the user sent, for a command to rerun in the terminal
  let run: { at: number; calls: ToolCall[]; live: { on: boolean } } | null = null // the tool run being folded; its calls array is filled in place before render
  let turnFrom = 0 // where the turn being rendered started, for its numbers at its end
  // what Edit on each of your messages would drop: the turns after it, and whether they changed files (one pass from the end)
  const later = new Map<number, { turns: number; edits: boolean }>()
  if (editable && !busy)
    for (let i = renderEntries.length - 1, turns = 1, edits = false; i >= 0; i--) {
      const e = renderEntries[i]
      if (e.t === 'user') later.set(i, { turns: turns++, edits })
      else if (e.t === 'tool_start' && EDITS.has(e.name)) edits = true
    }
  // each of your messages and what followed it, with everything it shows from (`sig`): a streamed entry re-renders only the last one
  const chunks: { at: number; key: number; sig: unknown[] }[] = [{ at: 0, key: -1, sig: [] }]
  renderEntries.forEach((e, i) => {
    const k = i
    if (e.t === 'user') chunks.push({ at: out.length, key: i, sig: [] })
    const sig = chunks[chunks.length - 1].sig
    if (!sig.length) sig.push(pid, chatId, busy, editable, cwd, model.accountId, ac)
    sig.push(e)
    if (e.t === 'user') sig.push(later.get(i)?.turns, later.get(i)?.edits)
    else if (e.t === 'turn_start' || e.t === 'turn_end') sig.push(quiet.has(i))
    else if (e.t === 'tool_start') sig.push(results.get(e.id), flows.get(e.id), bgs.get(e.id), liveBg.has(e.id), e.name === 'ReportFindings' && i === lastFindings, cards.get(i)?.after, cards.get(i)?.edited, merged.has(i))
    else if (e.t === 'notice') sig.push(!!e.shipped && lastUser < i)
    else if (e.t === 'permission') sig.push(answered.get(e.reqId))
    else if (e.t === 'question') sig.push(replies.has(e.reqId), replies.get(e.reqId))
    else if (e.t === 'plan') sig.push(plans.get(e.reqId))
    if (e.t === 'turn_start' || e.t === 'user') turnAt = i
    if (e.t === 'turn_start') (ac = `var(${acctColor(e.accountId)})`), (accountId = e.accountId)
    if (e.t === 'user') (asked = e.text), (turnFrom = i)
    const at = ac ? { ['--ac' as any]: ac } : undefined
    switch (e.t) {
      case 'user': {
        // a turn /ship started (its review, a check-in): one quiet row, its prompt a click away
        const auto = SHIP_TURN.exec(e.text)?.[0]
        if (auto) { out.push(<details key={k} className="chk"><summary>{auto}</summary>{e.text.slice(auto.length).trim()}</details>); break }
        out.push(
          <UserMsg key={k} chatId={chatId} index={i} e={e} reacts={reacts.get(i)} edit={!editable ? undefined : busy ? null : later.get(i)} />
        )
        break
      }
      case 'turn_start':
        if (quiet.has(i)) { out.push(<Fragment key={k} />); break }
        out.push(<div key={k} className="hd" style={{ ['--ac' as any]: `var(${acctColor(e.accountId)})` }}>● {modelLabel({ accountId: e.accountId, model: e.model, effort: '' })}{e.effort && ` ${effortShort(e.effort)}`} <span>{acctName(e.accountId)}</span>{e.fast && <span>Fast</span>}{e.ultracode && <span className="uctag">Ultracode</span>}</div>)
        break
      case 'text': {
        // The CLI runs some commands (/permissions, /plugin…) only in its terminal UI: one click runs it there, same account and folder.
        const cmd = /^\/\S+ isn't available in this environment\.?$/.test(e.text.trim()) && asked.startsWith('/') ? terminalCmd(accountId, asked) : ''
        if (mid.has(i)) working()
        out.push(
          <div key={k} className={mid.has(i) ? 'say mid' : 'say'} style={at}>
            {cached(proseCache, e, (e) => prose(e.text))}
            {cmd && <div><button className="btn go fix" onClick={() => addPane(pid, 'shell', { cmd, name: asked.split(/\s/)[0] })}>{t('Run in terminal')}</button> <span className="res">{t('opens Claude Code in a shell pane')}</span></div>}
          </div>
        )
        break
      }
      case 'tool_start': {
        if (e.name === 'AskUserQuestion' || e.name === 'ExitPlanMode' || e.name === 'mcp__loop__React') break // shown as the question / plan itself, or under your message
        if (e.name === 'ReportFindings') { if (!merged.has(i)) out.push(<div key={k} style={at}><FindingsCard pid={pid} chatId={chatId} root={cwd} input={e.input} after={cards.get(i)?.after} edited={cards.get(i)?.edited} busy={busy} stale={i !== lastFindings} /></div>); break }
        const tc = { name: e.name, summary: e.summary, r: results.get(e.id), ts: e.ts }
        const wf = e.name === 'Workflow' ? flows.get(e.id) : undefined // once it ended; while it runs, the bar over the composer follows it
        if (wf) out.push(<div key={k} style={at}><ToolLine {...tc} /><WorkflowCard chatId={chatId} wf={wf} /></div>)
        // a command left running: its card, out of any fold so it stays in view
        // (a chat from before 0.79 logged one for every command that ran a while: those stay plain lines)
        else if ((bgs.has(e.id) || liveBg.has(e.id)) && ((e.input as { run_in_background?: boolean } | undefined)?.run_in_background === true || /running in (the )?background/i.test(tc.r?.summary ?? ''))) out.push(<div key={k} style={at}><BgCard pid={pid} chatId={chatId} id={e.id} ended={bgs.get(e.id)} /></div>)
        else if (EDITS.has(e.name) || tc.r?.blocked) (working(e.name), out.push(<div key={k} style={at}><ToolLine {...tc} /></div>)) // a blocked one shows where it happened
        // nothing rendered since this run's last call: it joins the run
        else if (run && run.at === out.length) (ended.has(turnAt) && work.get(turnAt)?.names.push(e.name), run.calls.push(tc))
        else {
          run = { at: out.length + 1, calls: [tc], live: { on: false } }
          working(e.name)
          out.push(<ToolRun key={k} style={at} calls={run.calls} live={run.live} />)
        }
        break
      }
      case 'permission':
        // an allowed call already shows as its tool line; only a refusal needs its own line (and a worker's answer, asked here)
        if (answered.get(e.reqId) === 'deny') out.push(<div key={k} className="res">  ⎿  <span className="er">{t('Denied')}</span> {e.role && <b>{e.role} · </b>}{e.tool}({e.summary})</div>)
        else if (!answered.has(e.reqId))
          // a turn that ended without an answer (a quit or crash) can't take one any more
          out.push(busy ? <Permission key={k} reqId={e.reqId} tool={e.tool} summary={e.summary} role={e.role} forever={e.forever} /> : <div key={k} className="res">  ⎿  <span className="er">{t('Dismissed')}</span> {e.tool}({e.summary})</div>)
        else if (e.role) out.push(<div key={k} className="res">  ⎿  {t('Allowed')} <b>{e.role}</b> · {e.tool}({e.summary})</div>)
        break
      case 'question': {
        if (e.blocked) break // an old Antigravity end-of-turn card: its tool lines say what was skipped
        if (!replies.has(e.reqId) && busy) { out.push(<Questions key={k} reqId={e.reqId} questions={e.questions} ship={e.ship} />); break }
        const a = replies.get(e.reqId)
        out.push(
          <div key={k} style={at}>
            {e.questions.map((q, j) => (
              <Fragment key={j}>{j > 0 && '\n'}<span className="bl">●</span> {q.question}{'\n  '}<span className="res">⎿  {a ? <b>{a[q.question] || '—'}</b> : <span className="er">{t('Dismissed')}</span>}</span></Fragment>
            ))}
          </div>
        )
        break
      }
      case 'plan': {
        const r = plans.get(e.reqId)
        out.push(
          <div key={k} className="plan">
            <div className="pt">{t('◈ Plan')}</div>
            <div className="pb">{cached(planCache, e, (e) => md(e.plan))}</div>
            {r ? <div className="res">⎿  {'feedback' in r ? <>{t('Kept planning')}{r.feedback && <>: <b>{r.feedback}</b></>}</> : <>{t('Approved')}{r.model && <> · {t('implemented by')} <b>{modelLabel(r.model)}</b> · {acctName(r.model.accountId)}</>}{r.team && <> · {t('orchestrated by a team')}</>}</>}</div>
               : <PlanChoice reqId={e.reqId} chatId={chatId} pid={pid} plan={e.plan} />}
            {r && 'implement' in r && r.team && <TeamCard pid={pid} from={chatId} />}
          </div>
        )
        break
      }
      case 'notice':
        out.push(
          <div key={k} className="res">
            {links(shown(e.text))}
            {e.team && <> · <button className="tlink" onClick={(ev) => pastTeamMenu(pid, chatId, ev.currentTarget)}>{t('See the team')}</button></>}
            {e.shipped && lastUser < i && <ShippedCard chatId={chatId} shipped={e.shipped} />}
            {e.update && <div><button className="btn go fix" onClick={() => updateAgent(pid, e.update!, true)}>{t('Update now')}</button> <span className="res">{t('runs it in a shell pane')}</span></div>}
          </div>
        )
        break
      case 'error': {
        // main appends "Update it with: <cmd>" when the CLI is too old; one click runs it in a shell pane
        const fix = /Update it with: (.+)$/m.test(e.text)
        out.push(
          <div key={k} className="er">
            ✗ {links(e.text)}
            {fix && <div><button className="btn go fix" onClick={() => updateAgent(pid, acct(model.accountId)?.account.provider ?? 'codex', true)}>{t('Update now')}</button> <span className="res">{t('runs it in a shell pane, then send again')}</span></div>}
          </div>
        )
        break
      }
      case 'turn_end': {
        const s = turnStats(renderEntries.slice(turnFrom, i + 1))
        out.push(!quiet.has(i) && (s.ms >= 3000 || s.files.length) ? <TurnLine key={k} pid={pid} root={cwd} s={s} /> : <Fragment key={k} />)
        break
      }
      case 'handoff':
        out.push(<HandoffLine key={k} e={e} />)
        break
      case 'mcp':
        out.push(<McpCard key={k} pid={pid} aid={e.accountId} chat={cwd ? chatId : undefined} />)
        break
    }
  })

  // the run still going: its last few calls show as they happen
  // each ended turn's working-out as one line where it began; open, it shows as it ran
  const skip = new Set<number>()
  const folds = new Map<number, ReactNode>()
  for (const [turn, w] of work) {
    if (w.at.length < 2 && !w.at.some((j) => mid.has(j))) continue // a single run of calls already folds itself
    w.at.slice(1).forEach((j) => skip.add(j))
    folds.set(w.at[0], <WorkFold key={`w${turn}`} names={w.names} style={(out[w.at[0]] as { props?: { style?: object } })?.props?.style}>{w.at.map((j) => out[j])}</WorkFold>)
  }
  const shownAt = (j: number) => (skip.has(j) ? [] : folds.has(j) ? [folds.get(j)] : [out[j]])
  const view = chunks.map((c, n) => <Chunk key={c.key} sig={c.sig} nodes={out.slice(c.at, chunks[n + 1]?.at ?? out.length).flatMap((_, d) => shownAt(c.at + d))} />)
  const tail = run as { at: number; live: { on: boolean } } | null // set in the loop above, which TS can't follow
  if (tail && busy && tail.at === out.length) tail.live.on = true
  return (
    <div className="tui" data-fast={fast || undefined} data-pid={pid} data-chat-id={chatId} data-root={cwd} ref={ref} onScroll={(ev) => { const t = ev.currentTarget; stick.current = t.scrollHeight - t.scrollTop - t.clientHeight < 40 }}>
      {first < 0 && (
        <div className="empty">
          <span className="pet" style={{ color: `var(${acctColor(model.accountId)})` }}><AgentPet provider={acct(model.accountId)?.account.provider} /></span>
          <b>{hello()}</b>
          <span>{t('{model} is here and ready when you are.', { model: modelLabel(model) })}</span>
          <span className="keys"><span><kbd>/</kbd> {t('commands')}</span>{hint('older') && <span><kbd>{hint('older')}</kbd> {t('past prompts')}</span>}{hint('stage') && <span><kbd>{hint('stage')}</kbd> {t('plan')}</span>}{(hint('more') || hint('less')) && <span><kbd>{[hint('more'), hint('less')].filter(Boolean).join(' / ')}</kbd> {t('effort')}</span>}</span>
          <ChatStarters pid={pid} chatId={chatId} />
        </div>
      )}
      {view}
      {(busy || lagging) && <LiveReply chatId={chatId} hold={lagging} follow={() => { if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight }} />}
      {end}
      <Jump scroller={ref} n={renderEntries.filter((e) => e.t === 'text' || e.t === 'tool_start').length} />
    </div>
  )
})

// Subscribe here so tokens redraw the reply without walking the transcript or the composer.
// `hold`: the transcript hasn't drawn its newest entries yet; the text they replaced stays until it has.
function LiveReply({ chatId, hold, follow }: { chatId: string; hold: boolean; follow: () => void }) {
  const live = useApp((s) => s.liveText[chatId] ?? '')
  const last = useRef('')
  if (live || !hold) last.current = live
  const text = live || last.current
  useLayoutEffect(() => { if (text) follow() }, [text, follow])
  return text.trim() && !reactionOf(text) ? <div className="say live-reply" inert>{prose(text)}</div> : null
}

/** A turn's nodes, kept as they were while nothing it shows changed. ponytail: accounts or the language changing don't redraw ended turns until their next change */
const Chunk = memo(({ nodes }: { nodes: ReactNode[]; sig: unknown[] }) => <>{nodes}</>, (a, b) => a.sig.length === b.sig.length && a.sig.every((x, i) => Object.is(x, b.sig[i])))

/**
 * ⌘F: finds text in what's right after the bar (a chat's transcript, a PR in Review), highlighting every match natively (CSS highlights, no DOM changes);
 * `watch` changing finds again.
 * ponytail: a match split across elements (bold, links) or inside a folded tool run isn't found; walk textContent offsets if that matters
 */
export function FindBar({ watch, tick, onClose, label = t('Find in chat') }: { watch: unknown; tick: number; onClose: () => void; label?: string }) {
  const bar = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [q, setQ] = useState('')
  const [i, setI] = useState(0)
  const [ranges, setRanges] = useState<Range[]>([])
  const jump = useRef(false) // scroll to the current match only when the user moves, not when the chat grows
  useEffect(() => input.current?.select(), [tick])
  useEffect(() => {
    const lq = q.toLowerCase()
    const tui = bar.current?.nextElementSibling
    const found: Range[] = []
    if (tui && lq) {
      const w = document.createTreeWalker(tui, NodeFilter.SHOW_TEXT)
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const s = n.textContent!.toLowerCase()
        for (let at = s.indexOf(lq); at >= 0; at = s.indexOf(lq, at + lq.length)) {
          const r = new Range()
          r.setStart(n, at)
          r.setEnd(n, at + lq.length)
          found.push(r)
        }
      }
    }
    setRanges(found)
  }, [q, watch])
  const cur = ranges.length ? ((i % ranges.length) + ranges.length) % ranges.length : -1
  useEffect(() => {
    CSS.highlights.set('find', new Highlight(...ranges))
    if (cur < 0) return void CSS.highlights.delete('find-cur')
    CSS.highlights.set('find-cur', new Highlight(ranges[cur]))
    if (jump.current) ranges[cur].startContainer.parentElement?.scrollIntoView({ block: 'center' })
    jump.current = false
  }, [ranges, cur])
  useEffect(() => () => { CSS.highlights.delete('find'); CSS.highlights.delete('find-cur') }, [])
  const step = (d: number) => { jump.current = true; setI(cur + d) }
  return (
    <div className="findbar" ref={bar}>
      <input ref={input} autoFocus value={q} placeholder={label} aria-label={label}
        onChange={(e) => { jump.current = true; setQ(e.target.value); setI(0) }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1) }
          if (e.key === 'Escape') { e.preventDefault(); onClose() }
        }} />
      <small>{cur >= 0 ? `${cur + 1}/${ranges.length}` : q && t('No match')}</small>
      <button title={t('Previous match (⇧↩)')} disabled={!ranges.length} onClick={() => step(-1)}><G><path d="M6 15l6-6 6 6" /></G></button>
      <button title={t('Next match (↩)')} disabled={!ranges.length} onClick={() => step(1)}><G><path d="M6 9l6 6 6-6" /></G></button>
      <button title={t('Close (esc)')} onClick={onClose}><G><path d="M6 6l12 12M18 6L6 18" /></G></button>
    </div>
  )
}

const terminalCmd = (accountId: string, text: string) => {
  const dir = acct(accountId)?.account.configDir
  return envCmd(dir ? { CLAUDE_CONFIG_DIR: dir } : {}, `claude ${shq(text.trim(), isWin)}`, isWin)
}

type ToolCall = { name: string; summary: string; r?: Extract<LogEntry, { t: 'tool_result' }>; ts?: number }

function ToolLine({ name, summary, r }: ToolCall) {
  return (
    <>
      <span className="bl">●</span> {name}({files(summary)})
      {r && <>{'\n  '}<span className="res">⎿  {r.blocked ? <><span className="wn">{t('Blocked')}</span> · {r.summary}</> : <span className={r.ok ? '' : 'er'}>{r.summary || (r.ok ? t('done') : t('failed'))}</span>}</span></>}
    </>
  )
}

/** m:ss since `from`, ticking every second while shown. */
function Since({ from }: { from?: number }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(i)
  }, [])
  if (!from) return null
  const s = Math.max(0, Math.floor((now - from) / 1000))
  return <>{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</>
}

/**
 * A run of lookups as one line, like the CLI; click for every call. While it runs (`live`, set in place by the
 * transcript) its last three calls show under it as they come, the current one bright, with the time it's been going.
 */
function ToolRun({ calls, style, live }: { calls: ToolCall[]; style?: object; live: { on: boolean } }) {
  const [open, setOpen] = useState(false)
  const running = calls.some((c) => !c.r)
  const failed = calls.filter((c) => c.r && !c.r.ok).length
  const head = <>{toolDigest(calls.map((c) => c.name))}{failed > 0 && <span className="er"> · {t('{n} failed', { n: failed })}</span>}</>
  if (live.on && !open)
    return (
      <div style={style} className="trun live">
        <button className="run" aria-expanded={false} onClick={() => setOpen(true)}>
          {running ? <span className="sp" aria-hidden /> : <span className="bl">●</span>} {head} {running && <em><Since from={calls[0].ts} /></em>}
        </button>
        <div className="tail">
          {calls.slice(-3).map((c, i, a) => <div key={calls.length - a.length + i} className={c.r ? (c.r.ok ? 'was' : 'was er') : 'now'}>{c.name}({c.summary})</div>)}
        </div>
      </div>
    )
  return (
    <div style={style} className="trun">
      <button className="run" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="bl">●</span> {head} <svg className="chev" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>
      </button>
      {open && calls.map((c, i) => <div key={i} className="runi"><ToolLine {...c} /></div>)}
    </div>
  )
}

/** A finished turn's working-out (what the agent said between its calls, and the calls) as one line; click to see it as it ran. */
function WorkFold({ names, style, children }: { names: string[]; style?: object; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`wfold${open ? ' open' : ''}`} style={style}>
      <button className="run" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="bl">●</span> {names.length ? toolDigest(names) : t('Thought it through')} <svg className="chev" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>
      </button>
      {open && <div className="wbody">{children}</div>}
    </div>
  )
}

/** Over the composer while the agent works, even when you're reading farther up. */
function WorkKeys({ chatId, entries, color, stopping }: { chatId: string; entries: LogEntry[]; color: string; stopping: boolean }) {
  const writing = useApp((s) => !!s.liveText[chatId]?.trim())
  const work = useMemo(() => currentWork(entries), [entries])
  const label = stopping ? t('interrupting…')
    : work.waiting ? t('Needs you')
    : writing ? t('Writing…')
    : work.tool ? toolActivity(work.tool) : t('Working…')
  return (
    <div className="wkeys" style={{ '--ac': `var(${color})` } as object}>
      <span className="work-label" data-waiting={work.waiting || undefined} role="status" title={label}><i aria-hidden />{label}</span>
      {work.since && <span className="el"><Since from={work.since} /></span>}
      <span className="grow" />
      <span className="work-key"><kbd>↵</kbd>{t('steer')}</span><span className="work-key"><kbd>tab</kbd>{t('queue')}</span><span className="work-key"><kbd>esc</kbd>{t('interrupt')}</span>
    </div>
  )
}

function currentWork(entries: LogEntry[]) {
  const answered = new Set<string>()
  const finished = new Set<string>()
  let tool: string | undefined
  let waiting = false
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.t === 'turn_start') return { since: e.ts, tool, waiting }
    if (e.t === 'turn_end' || e.t === 'error') break
    if (e.t === 'permission_done' || e.t === 'question_done' || e.t === 'plan_done') answered.add(e.reqId)
    else if (e.t === 'permission' || e.t === 'plan' || (e.t === 'question' && !e.blocked)) waiting ||= !answered.has(e.reqId)
    else if (e.t === 'tool_result') finished.add(e.id)
    else if (e.t === 'tool_start' && !finished.has(e.id)) tool ??= e.name
  }
  // no turn_start since the last ended (Claude woken by background work, a steer after an error): what runs now, without a start time
  return { tool, waiting }
}

/** Where the chat went on in a fresh session: open, the brief that session started from. */
function HandoffLine({ e }: { e: Extract<LogEntry, { t: 'handoff' }> }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`hoff${e.auto ? ' auto' : ''}`}>
      <button aria-expanded={open} onClick={() => setOpen(!open)}>
        {e.auto ? AUTO_ICON : HANDOFF_ICON}
        {e.from ? t('Handed off from “{title}” · fresh context', { title: e.from }) : e.auto ? t('Handed off automatically at {n}% · fresh context', { n: e.ctx }) : t('Handed off at {n}% · fresh context', { n: e.ctx })}
        <span className="res">· {t('what was carried')}</span>
        <svg className="chev" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>
      </button>
      {open && <div className="hbrief">{md(e.brief)}</div>}
    </div>
  )
}

const dur = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m ${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`)
const kilo = (n: number) => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`)
/** Under a finished turn: how long it took, what the agent wrote, and the lines its edits changed in how many files (a menu of them). */
function TurnLine({ pid, root, s }: { pid: string; root?: string; s: ReturnType<typeof turnStats> }) {
  const open = (el: HTMLElement) => {
    const base = root ?? get().projects.find((p) => p.id === pid)?.path ?? ''
    menuAt(el, s.files.map((f) => ({ label: f, onClick: () => void openInCode(pid, /^([a-z]:)?[\\/]/i.test(f) ? f : `${base}/${f.replace(/^\.\//, '')}`) })), true)
  }
  return (
    <div className="tstat">
      {[s.ms >= 1000 && dur(s.ms), s.tokens && t('{n} tok', { n: kilo(s.tokens) })].filter(Boolean).join(' · ')}
      {s.files.length > 0 && <>
        {(s.ms >= 1000 || s.tokens) && ' · '}
        {s.lines && <><span className="add">+{s.add}</span> <span className="del">-{s.del}</span> {t('in')} </>}
        <button onClick={(e) => open(e.currentTarget)}>{s.files.length === 1 ? t('1 file') : t('{n} files', { n: s.files.length })}</button>
      </>}
    </div>
  )
}

type Reaction = { emoji: string; say?: true; ts: number; agent: string }
/** What a reaction can say for a moment, by emoji. */
const WORDS: Record<string, (agent: string) => string[]> = {
  '👍': (agent) => [t('{agent} approves', { agent })],
  '❤️': (agent) => [t('{agent} loves you', { agent })],
  '🎉': (agent) => [t('{agent} is celebrating with you', { agent })],
  '🚀': (agent) => [t("{agent} let's gooo", { agent })],
  '👀': (agent) => [t('{agent} is on it', { agent })],
  '✅': (agent) => [t('{agent} got it', { agent })],
  '😂': (agent) => [t('{agent} thinks you are funny', { agent }), t('{agent} thinks this is funny', { agent })],
  '🙏': (agent) => [t('{agent} is with you always', { agent })],
  '🫡': () => [t('i got you boss o7')], // under /ship, now and then
}

/** Your message as a card; on hover its time, Copy, and Edit: resend it changed, the turns after it dropped (null: not while the chat works). */
function UserMsg({ chatId, index, e, sub, edit, reacts }: { chatId: string; index: number; e: Extract<LogEntry, { t: 'user' }>; sub?: ReactNode; edit?: { turns: number; edits: boolean } | null; reacts?: Reaction[] }) {
  const [draft, setDraft] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (draft == null || !box.current) return
    box.current.focus()
    box.current.setSelectionRange(draft.length, draft.length)
  }, [draft == null])
  const resend = async () => {
    if (draft == null || (!draft.trim() && !e.images?.length) || sending) return
    setSending(true)
    try {
      await call('chats:edit', chatId, index)
      const c = get().chats[chatId]
      if (c) set({ chats: { ...get().chats, [chatId]: { ...c, entries: c.entries.slice(0, index) } } })
      send(chatId, draft, e.images ?? [])
    } catch (err) {
      toast(errText(err))
      setSending(false)
    }
  }
  if (draft != null && edit)
    return (
      <div className="u editing">
        <textarea {...noAutocorrect} ref={box} rows={1} value={draft} aria-label={t('Edit your message')} onChange={(x) => setDraft(x.target.value)}
          onKeyDown={(k) => {
            if (k.key === 'Escape') { k.preventDefault(); setDraft(null) }
            if (k.key === 'Enter' && !k.shiftKey) { k.preventDefault(); void resend() }
          }} />
        <div className="ebar">
          <span>{edit.turns > 1 ? t('Resending replaces the {n} turns from here', { n: edit.turns }) : t('Resending replaces the reply to it')}{edit.edits && ` · ${t('files they changed stay as they are')}`}</span>
          <span className="grow" />
          <button onClick={() => setDraft(null)}>{t('Cancel')}</button>
          <button className="go" disabled={sending} onClick={() => void resend()}>{t('Resend')}</button>
        </div>
      </div>
    )
  return (
    <div className="u" data-u={index}>
      <div className="ub">{links(e.text)}{e.images && <Thumbs names={e.images} />}{sub}</div>
      {reacts && <div className="ur">{reacts.map((x, j) => {
        // the words pass: only on a reaction that just came in, gone (by its animation) a few seconds on
        const words = x.say && Date.now() - x.ts < 6000 ? WORDS[x.emoji]?.(x.agent) : undefined
        return <Fragment key={j}>{words && <div className="urw">{words[x.ts % words.length]}</div>}<span title={t('{agent} reacted with {emoji}', { agent: x.agent, emoji: x.emoji })}>{x.emoji}</span></Fragment>
      })}</div>}
      <div className="um">
        <span>{new Date(e.ts).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' })}</span>
        {edit !== undefined && <button disabled={!edit} title={edit ? t('Change it and send it again from here') : t('Stop the chat first (esc), then edit')} onClick={() => setDraft(e.text)}>{t('Edit')}</button>}
        <button onClick={() => navigator.clipboard.writeText(e.text).then(() => toast(t('Copied')))}>{t('Copy')}</button>
      </div>
    </div>
  )
}

/** At the bottom of the transcript when you've scrolled up and more came in: how much, and a click back to the end. `n`: steps and texts so far. */
function Jump({ scroller, n }: { scroller: { current: HTMLDivElement | null }; n: number }) {
  const [from, setFrom] = useState<number | null>(null)
  const count = useRef(n)
  count.current = n
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const on = () => {
      const away = el.scrollHeight - el.scrollTop - el.clientHeight >= 40
      setFrom((f) => (away ? f ?? count.current : null))
    }
    el.addEventListener('scroll', on, { passive: true })
    return () => el.removeEventListener('scroll', on)
  }, [])
  const fresh = from == null ? 0 : n - from
  return (
    <div className="jumpw">
      {fresh > 0 && (
        <button className="jump" onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}>
          <i /> {fresh === 1 ? t('1 new step') : t('{n} new steps', { n: fresh })} <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
        </button>
      )}
    </div>
  )
}

/** ↑/↓ walk the options; Enter/Space press the focused one (native button behavior). */
function arrows(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  const opts = [...e.currentTarget.querySelectorAll<HTMLElement>('.opt')]
  const i = opts.indexOf(document.activeElement as HTMLElement)
  opts[(i + (e.key === 'ArrowDown' ? 1 : opts.length - 1)) % opts.length]?.focus()
}

/** A prompt takes focus only in the pane you're in (or the quick bar, no pane): else your next keypress there would answer it. */
const ours = (el: HTMLElement | null) => !el?.closest('.pane:not(.focus)')

/** Claude's AskUserQuestion, one question at a time; typing your own answer is always an option. */
function Questions({ reqId, questions, ship }: { reqId: string; questions: Question[]; ship?: boolean }) {
  const [step, setStep] = useState(0)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  // Drafts are kept per question so hopping between steps doesn't wipe them.
  const [picks, setPicks] = useState<Record<string, string[]>>({})
  const [others, setOthers] = useState<Record<string, string>>({})
  const box = useRef<HTMLDivElement>(null)
  const q = questions[step]
  const picked = picks[q.question] ?? []
  const other = others[q.question] ?? ''
  useEffect(() => {
    if (ours(box.current)) box.current?.querySelector<HTMLElement>('.opt')?.focus()
  }, [step])

  const go = (i: number) => {
    setStep((i + questions.length) % questions.length)
  }
  // Answering moves to the next open question; the last one answered sends them all.
  const answer = (a: string) => {
    if (!a.trim()) return
    const next = { ...answers, [q.question]: a.trim() }
    const todo = questions.findIndex((x, i) => i > step && !next[x.question])
    const open = todo >= 0 ? todo : questions.findIndex((x) => !next[x.question])
    setAnswers(next)
    if (open < 0) call('chats:answer', reqId, next)
    else go(open)
  }
  const toggle = (l: string) => setPicks((p) => ({ ...p, [q.question]: picked.includes(l) ? picked.filter((x) => x !== l) : [...picked, l] }))

  return (
    <div className={ship ? 'box ask ship' : 'box ask'} ref={box} onKeyDown={(e) => {
      arrows(e)
      if (e.key === 'Escape') call('chats:answer', reqId)
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && questions.length > 1 && (e.target as HTMLElement).tagName === 'BUTTON') go(step + (e.key === 'ArrowRight' ? 1 : -1))
      const n = Number(e.key)
      if (e.target === e.currentTarget || (e.target as HTMLElement).tagName === 'BUTTON') {
        if (n >= 1 && n <= q.options.length) q.multiSelect ? toggle(q.options[n - 1].label) : answer(q.options[n - 1].label)
      }
    }}>
      {questions.length > 1 && (
        <div className="qtabs" role="tablist">
          {questions.map((x, i) => (
            <button key={x.question} role="tab" aria-selected={i === step} className={answers[x.question] ? 'ok' : ''} title={answers[x.question] ?? x.question} onClick={() => go(i)}>
              {answers[x.question] ? '✓' : '○'} {x.header}
            </button>
          ))}
        </div>
      )}
      <div className="q">{questions.length === 1 && <><span className="chip">{q.header}</span>{'\n'}</>}{q.question}</div>
      {q.options.map((o, i) => (
        <button key={o.label} className="opt" aria-pressed={q.multiSelect ? picked.includes(o.label) : answers[q.question] === o.label}
          onClick={() => (q.multiSelect ? toggle(o.label) : answer(o.label))}>
          {i + 1}. {q.multiSelect && (picked.includes(o.label) ? '[x] ' : '[ ] ')}{o.label}
          {o.description && <small>{o.description}</small>}
        </button>
      ))}
      <label className="orow">
        <input className="opt other" placeholder={t('{n}. Something else…', { n: q.options.length + 1 })} value={other} aria-label={t('Your own answer')}
          onChange={(e) => setOthers((o) => ({ ...o, [q.question]: e.target.value }))} onKeyDown={(e) => e.key === 'Enter' && answer(other)} />
      </label>
      {q.multiSelect && <button className="opt" onClick={() => answer(picked.join(', '))} disabled={!picked.length}>{t('Submit')}</button>}
      <div className="hint">{[t('↑↓ to move'), questions.length > 1 && t('←→ questions'), q.multiSelect ? t('enter to toggle') : t('enter to choose'), t('esc to dismiss')].filter(Boolean).join(' · ')}</div>
    </div>
  )
}

/** Implement (in the chat's Build mode) or keep planning with feedback. */
/** A checkbox for a menu row. */
const Tick = ({ on }: { on: boolean }) => <svg className="g" viewBox="0 0 24 24" aria-hidden><rect x="4" y="4" width="16" height="16" rx="4" />{on && <path d="M8 12.5l2.5 2.5L16 9.5" />}</svg>

function PlanChoice({ reqId, chatId, pid, plan }: { reqId: string; chatId: string; pid: string; plan: string }) {
  const [feedback, setFeedback] = useState('')
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (ours(box.current)) box.current?.querySelector<HTMLElement>('.opt')?.focus()
  }, [])
  const reply = (r: PlanReply) => call('chats:plan', reqId, r)
  const cur = useApp((s) => s.chats[chatId]?.meta.model)
  const inProject = useApp((s) => !!s.ws[pid]) // a meeting chat or a global run has no panes to open a team in
  // every model and effort but this chat's own, grouped by account; picking a model opens its efforts, the carried-over one marked
  const handOff = (el: Element) => menuAt(el, get().accounts.flatMap(({ account: a, models }) => [
    { heading: acctName(a.id) },
    ...models.map((m) => {
      const same = a.id === cur?.accountId && m.id === cur?.model
      const claude = a.provider === 'claude'
      // this chat's own model and effort is no handoff, unless Ultracode changes
      const effortsFor = (uc: boolean) => (same && uc === !!cur.ultracode ? m.efforts.filter((e) => e !== cur.effort) : m.efforts)
      const def = cur && m.efforts.includes(cur.effort) ? cur.effort : m.efforts.includes('high') ? 'high' : m.efforts.at(-1) ?? 'medium'
      const go = (effort: string, uc: boolean) => reply({ implement: true, model: { accountId: a.id, model: m.id, effort, ...(uc && { ultracode: true }) } })
      // Claude's efforts end with an Ultracode tick: ticking it reopens the list with it on
      const effortMenu = (uc: boolean): MenuItem[] => [
        { heading: m.label },
        ...effortsFor(uc).map((e) => ({ label: e === def ? <b>{effortLabel(e)}</b> : effortLabel(e), onClick: () => go(e, uc) })),
        ...(claude ? [{ sep: true }, { icon: <Tick on={uc} />, label: <span className="uct">Ultracode</span>, onClick: () => effortMenu(!uc) }] : []),
      ]
      const uc0 = same && !!cur.ultracode
      if (same && !effortsFor(uc0).length && !claude) return null
      return {
        icon: acctIcon(a.id),
        label: m.label,
        onClick: () => (effortsFor(uc0).length > 1 || claude ? effortMenu(uc0) : go(effortsFor(uc0)[0] ?? def, uc0)),
      }
    }).filter((x) => !!x),
  ]))
  // the planner stops; the team's orchestrator opens next to it with the plan
  const toTeam = (el: Element) => menuAt(el, teamMenu(pid, {
    onPick: (team) => {
      reply({ implement: true, team })
      const sid = Object.values(get().ws[pid]?.panes ?? {}).find((p) => p.chatId === chatId)?.sid
      void orchestrate(pid, team, { brief: `Implement this approved plan with your team:\n\n${plan}`, from: chatId, nextTo: sid })
    },
  }))
  return (
    <div className="box ask" ref={box} onKeyDown={(e) => {
      arrows(e)
      if ((e.target as HTMLElement).tagName !== 'BUTTON') return
      if (e.key === '1') reply({ implement: true })
      if (e.key === '2') handOff(e.target as Element)
      if (e.key === '3' && inProject) toTeam(e.target as Element)
      if (e.key === '4') box.current?.querySelector<HTMLElement>('.other')?.focus()
    }}>
      <div className="q">{t('Ready to implement?')}</div>
      <button className="opt" onClick={() => reply({ implement: true })}>{t('1. Yes, implement')}</button>
      <button className="opt" onClick={(e) => handOff(e.currentTarget)}>{t('2. Yes, implement with…')} <span style={{ color: 'var(--faint)' }}>{t('(pick a model and effort on any account)')}</span></button>
      <button className="opt" disabled={!inProject} onClick={(e) => toTeam(e.currentTarget)}>{t('3. Yes, orchestrate with…')} <span style={{ color: 'var(--faint)' }}>{inProject ? t('(pick a team)') : t('(from a chat in a project)')}</span></button>
      <label className="orow">
        <input className="opt other" placeholder={t('4. No, keep planning. Tell it what to change…')} value={feedback} aria-label={t('What to change in the plan')}
          onChange={(e) => setFeedback(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && reply({ feedback: feedback.trim() })} />
      </label>
      <div className="hint">{t('↑↓ to move')} · {t('enter to choose')}</div>
    </div>
  )
}

function Permission({ reqId, tool, summary, role, forever }: { reqId: string; tool: string; summary: string; role?: string; forever?: true }) {
  const first = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (ours(box.current)) first.current?.focus()
  }, [])
  const answer = (d: PermissionDecision) => call('chats:permission', reqId, d)
  return (
    <div className="box" ref={box} onKeyDown={(e) => { arrows(e); if (e.key === '1') answer('allow'); if (e.key === '2') answer('always'); if (e.key === '3') answer(forever ? 'forever' : 'deny'); if ((forever && e.key === '4') || e.key === 'Escape') answer('deny') }}>
      <div className="q">{role && <><b>{t('The {role} wants to run', { role })}</b>{'\n'}</>}{tool}  <code>{summary}</code>{'\n'}{role ? t("Your team's permission mode doesn't cover it. Allow it?") : t('Do you want to proceed?')}</div>
      <button className="opt" ref={first} onClick={() => answer('allow')}>{role ? t('1. Yes, once') : t('1. Yes')}</button>
      <button className="opt" onClick={() => answer('always')}>{role ? t('2. Yes, and don’t ask again for {tool} from the {role}', { tool, role }) : t('2. Yes, and don’t ask again for {tool} in this chat', { tool })}</button>
      {forever && <button className="opt" onClick={() => answer('forever')}>{t('3. Yes, and never ask again for {tool}, in any chat', { tool })}</button>}
      <button className="opt" onClick={() => answer('deny')}>{forever ? t('4. No, tell it what to do instead  (esc)') : t('3. No, tell it what to do instead  (esc)')}</button>
    </div>
  )
}

/** Pasted images; clicking one opens it in Preview. `at`: they go as an @path (Antigravity takes no image), and say so. */
export function Thumbs({ names, onRemove }: { names: string[]; onRemove?: (name: string) => void }) {
  return (
    <div className="thumbs">
      {names.map((n) => (
        <span key={n}>
          <img src={`tg-asset://img/${n}`} alt={t('Pasted image')} title={t('Open in {app}', { app: OS.viewer })} onClick={() => call('chats:openImage', n)} />
          {onRemove && <button onClick={() => onRemove(n)} aria-label={t('Remove image')}>×</button>}
        </span>
      ))}
    </div>
  )
}

/* ---------- teams: an orchestrator chat shows its workers beside it; a worker's chat is read only ---------- */

const G = ({ children }: { children: ReactNode }) => <svg className="g" viewBox="0 0 24 24" aria-hidden>{children}</svg>
export const CLOCK = 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2'
/** When a scheduled prompt goes: the time today, the weekday and time this week, else the date and time. */
export function whenText(at: number) {
  const d = new Date(at)
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5)
  return d.toLocaleString(dateLocale(), days === 0 ? { hour: '2-digit', minute: '2-digit' } : days < 7 ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

/** Send later's times: when the account's usage window resets (the fullest one, when it reports any), the usual ones, or any time. */
function SendLater({ accountId, onPick }: { accountId: string; onPick: (at: number) => void }) {
  const limits = useApp((s) => s.limits)
  const [custom, setCustom] = useState('')
  const now = Date.now()
  const reset = Object.values(limits).filter((l) => l.accountId === accountId && (l.resetsAt ?? 0) * 1000 > now).sort((a, b) => (b.utilization ?? 0) - (a.utilization ?? 0))[0]?.resetsAt
  const day = (days: number, h: number) => new Date(new Date().setDate(new Date().getDate() + days)).setHours(h, 0, 0, 0)
  const opts: [string, number][] = [
    ...(reset ? [[t('When my limit resets'), reset * 1000] as [string, number]] : []),
    [t('In 30 minutes'), now + 30 * 6e4],
    [t('In 1 hour'), now + 36e5],
    ...(day(0, 22) - now > 36e5 ? [[t('Tonight'), day(0, 22)] as [string, number]] : []),
    [t('Tomorrow morning'), day(1, 9)],
  ]
  const pick = (at: number) => (closePop(), onPick(at))
  // datetime-local speaks local time with no zone: yyyy-mm-ddThh:mm
  const local = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 6e4).toISOString().slice(0, 16)
  return (
    <div className="menu sendlater" role="menu">
      <span className="h">{t('Send later')}</span>
      {opts.map(([label, at]) => <button key={label} role="menuitem" onClick={() => pick(at)}>{label}<small>{whenText(at)}</small></button>)}
      <hr />
      <form onSubmit={(e) => { e.preventDefault(); const at = new Date(custom).getTime(); if (at > Date.now()) pick(at) }}>
        <input type="datetime-local" value={custom || local(day(1, 9))} min={local(now)} onChange={(e) => setCustom(e.target.value)} aria-label={t('Send at')} />
        <button className="btn" disabled={!custom}>{t('Schedule')}</button>
      </form>
    </div>
  )
}

export const CHAT_ICON = <G><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" /></G>
export const SHELL_ICON = <G><path d="M5 7l5 5-5 5M12 17h7" /></G>
export const TEAM_ICON = <G><rect x="9" y="3" width="6" height="5" rx="1.2" /><rect x="3" y="16" width="6" height="5" rx="1.2" /><rect x="15" y="16" width="6" height="5" rx="1.2" /><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" /></G>
export const HANDOFF_ICON = <G><path d="M5 5v14M9 12h11M15 7l5 5-5 5" /></G>
export const AUTO_ICON = <G><path d="M4 12a8 8 0 0 1 13.7-5.6L20 9M20 4v5h-5M20 12a8 8 0 0 1-13.7 5.6L4 15M4 20v-5h5" /></G>
/** A chat leaving for Desk: an arrow onto a desk top. */
export const DESK_ICON = <G><path d="M3 15h18M6 15v5M18 15v5M12 3v8M8.5 7.5 12 11l3.5-3.5" /></G>
export const FORK_ICON = <G><circle cx="6" cy="5" r="2" /><circle cx="18" cy="5" r="2" /><circle cx="12" cy="19" r="2" /><path d="M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7M12 12v5" /></G>
const PLUS_ICON = <G><path d="M12 5v14M5 12h14" /></G>
const EDIT_ICON = <G><path d="M4 20h4L19 9l-4-4L4 16z" /></G>

export const teamLine = (x: Team) => [t('{model} leads', { model: modelLabel(x.model) }), ...x.workers.map((w) => modelLabel(w.model))].join(' · ')

/** The teams to pick from (Orchestrate…, or a plan's "orchestrate with…"); none yet: make one in Workflows → Teams. */
export function teamMenu(pid: string, o: { nextTo?: number; onPick?: (teamId: string) => void } = {}): MenuItem[] {
  const teams = get().teams.filter((x) => !x.error)
  return [
    { heading: t('Teams') },
    ...teams.map((x) => {
      return {
        icon: TEAM_ICON,
        label: <span className="tm">{x.name}<em>{teamLine(x)}</em></span>,
        onClick: () => (o.onPick ? o.onPick(x.id) : void orchestrate(pid, x.id, { nextTo: o.nextTo })),
      }
    }),
    ...(teams.length ? [{ sep: true }] : []),
    { icon: PLUS_ICON, label: t('New team…'), onClick: () => openTeam('new') },
    ...(teams.length ? [{ icon: EDIT_ICON, label: t('Edit teams'), onClick: () => openTeam(null) }] : []),
  ]
}

type WStatus = 'idle' | 'working' | 'needs' | 'done' | 'failed' | 'stopped'
const W_LABEL: Record<WStatus, string> = { idle: t('idle'), working: t('working'), needs: t('needs your OK'), done: t('done'), failed: t('failed'), stopped: t('stopped') }

/** A worker's status, as crew.ts tells its orchestrator: a prompt of its waiting here in the orchestrator's chat is "needs". */
function workerStatus(lead: ChatState, role: string, w?: ChatState): WStatus {
  if (!w) return 'idle'
  if (w.busy) {
    const done = new Set(lead.entries.flatMap((e) => (e.t === 'permission_done' ? [e.reqId] : [])))
    return lead.entries.some((e) => e.t === 'permission' && e.role === role && !done.has(e.reqId)) ? 'needs' : 'working'
  }
  const end = w.entries.findLast((e) => e.t === 'turn_end' || e.t === 'error' || (e.t === 'notice' && e.text === 'Interrupted.'))
  return !end ? 'idle' : end.t === 'turn_end' ? 'done' : end.t === 'error' ? 'failed' : 'stopped'
}
/** A worker's chats in its team: the role itself, then the copies started so far ("implementer 2"…), in order. */
function keysOf(team: NonNullable<ChatState['meta']['team']>, w: Team['workers'][number]) {
  const n = (k: string) => Number(k.slice(w.role.length + 1))
  const copies = w.many ? Object.keys(team.chats).filter((k) => k.startsWith(`${w.role} `) && Number.isInteger(n(k)) && n(k) > 1) : []
  return [w.role, ...copies.sort((a, b) => n(a) - n(b))]
}

/** What a chat said or did last, one line. */
const lastLine = (c?: ChatState) => {
  const e = c?.entries.findLast((x) => x.t === 'text' || x.t === 'tool_start')
  return !e ? '' : e.t === 'text' ? e.text.trim().split('\n')[0] : e.t === 'tool_start' ? `${e.name} ${e.summary}`.trim() : ''
}
function Led({ st, accountId }: { st: WStatus; accountId: string }) {
  if (st === 'idle' || st === 'stopped') return <span className="led off" />
  const c = st === 'needs' ? '--warn' : st === 'working' ? acctColor(accountId) : st === 'failed' ? '--err' : '--ok'
  return <span className={`led on${st === 'working' ? ' pulse' : ''}`} style={{ ['--sc' as any]: `var(${c})` }} />
}

/** After Continue alone: each worker's chat, read only. */
function pastTeamMenu(pid: string, chatId: string, el: HTMLElement) {
  const past = get().chats[chatId]?.meta.pastTeam
  if (!past) return
  const r = el.getBoundingClientRect()
  openMenu(r.left, r.bottom + 4, Object.entries(past.chats).map(([role, id]) => ({ label: role, onClick: () => void showWorker(pid, id) })))
}

/** What the orchestrator is up to, in words, with the tool's own line (the command, the file) under it. */
const DOING: [RegExp, string][] = [
  [/worker_send/, t('Handing out work')], [/worker_wait/, t('Waiting for workers')], [/worker_read|worker_stop|team$/, t('Checking on the team')],
  [/^Bash$/, t('Running a command')], [/^(Read|NotebookRead)$/, t('Reading')], [/^(Grep|Glob|WebSearch|ToolSearch)$/, t('Searching')],
  [/^WebFetch$/, t('Reading the web')], [/^TodoWrite$/, t('Updating the plan')],
]
const toolActivity = (name: string) => {
  if (/claude[-_]in[-_]chrome|browser[_:]|playwright/i.test(name)) return t('Using the browser')
  if (EDITS.has(name)) return t('Editing files')
  return DOING.find(([r]) => r.test(name))?.[1] ?? name
}
const doing = (c: ChatState) => {
  const e = c.entries.findLast((x) => x.t === 'text' || x.t === 'tool_start')
  if (!e) return null
  if (e.t === 'text') return { label: e.text.trim().split('\n')[0], detail: '' }
  return e.t === 'tool_start' ? { label: toolActivity(e.name), detail: e.summary } : null
}

/**
 * The team beside the orchestrator's chat (or a row of dots on a narrow pane): click a worker to read its chat. Workers
 * never given work fold into one group. Once the work is done, Continue alone turns the chat back into a plain one.
 */
function TeamColumn({ pid, chatId, dots }: { pid: string; chatId: string; dots?: boolean }) {
  const chats = useApp((s) => s.chats)
  const lead = chats[chatId]
  const team = lead?.meta.team
  const ids = Object.values(team?.chats ?? {}).join(' ')
  useEffect(() => {
    for (const id of ids.split(' ').filter(Boolean)) void loadChat(id)
  }, [ids])
  const [kept, setKept] = useState(false) // "Keep the team": the finished card stays away until the next task
  useEffect(() => { if (lead?.busy) setKept(false) }, [lead?.busy])
  if (!lead || !team) return null
  const sid = Object.values(get().ws[pid]?.panes ?? {}).find((p) => p.chatId === chatId)?.sid
  const rows = team.workers.flatMap((w) => keysOf(team, w).map((key) => {
    const wc = chats[team.chats[key] ?? '']
    return { w, key, wc, st: workerStatus(lead, key, wc) }
  }))
  const open = (wc?: ChatState) => wc && void showWorker(pid, wc.meta.id, sid)
  const finished = !team.paused && !lead.busy && rows.some((r) => r.st === 'done') && !rows.some((r) => r.st === 'working' || r.st === 'needs')
  const leave = () => call('chats:leaveTeam', chatId)
  const pickAndLeave = (el: HTMLElement) => popAt(el, <ModelPicker value={lead.meta.model} onPick={(m) => { closePop(); setChatModel(pid, chatId, m); void leave() }} />)
  if (dots)
    return (
      <div className="tdots">
        {rows.map(({ w, key, wc, st }) => (
          <button key={key} disabled={!wc} onClick={() => open(wc)} title={`${key} · ${W_LABEL[st]}`}><Led st={st} accountId={w.model.accountId} />{key}</button>
        ))}
        {finished && <button className="go" onClick={leave}>{t('Continue alone')}</button>}
      </div>
    )
  const leadSt: WStatus = team.paused ? 'stopped' : lead.busy ? 'working' : 'done'
  const now = lead.busy ? doing(lead) : null
  const used = rows.filter((r) => r.st !== 'idle')
  const idle = rows.filter((r) => r.st === 'idle')
  const row = ({ w, key, wc, st }: (typeof rows)[number]) => (
    <button key={key} className={`twr ${st}`} disabled={!wc} onClick={() => open(wc)} title={wc ? t('Read its chat') : t('Not given work yet')}>
      <Led st={st} accountId={w.model.accountId} />
      <span className="twc">
        <span><b>{key}</b> <small>{modelLabel(w.model)}{w.mode === 'review' ? ` · ${t('read only')}` : ''}</small></span>
        {st !== 'idle' && !finished && <span className="sub">{st === 'needs' ? t('Waiting for your OK in this chat') : lastLine(wc)}</span>}
      </span>
      <small className="st">{finished && st === 'idle' ? t('not used') : W_LABEL[st]}</small>
    </button>
  )
  return (
    <aside className="tcol" aria-label={t('Team')}>
      {finished && !kept ? (
        <div className="tfin">
          <div className="thd"><svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M5 12l5 5L20 7" /></svg><b>{t('Team finished')}</b></div>
          <small>{t('{n} of {total} workers', { n: used.length, total: rows.length })}</small>
          <div className="tsplitb">
            <button className="btn pri" onClick={leave}>{t('Continue alone with {model}', { model: modelLabel(lead.meta.model) })}</button>
            <button className="btn pri" aria-label={t('Continue alone with another model')} title={t('Continue alone with another model')} onClick={(e) => pickAndLeave(e.currentTarget)}>⌄</button>
          </div>
          <button className="tlink" onClick={() => setKept(true)}>{t('Keep the team for another task')}</button>
        </div>
      ) : (
        <div className="tlead">
          <div className="thd"><span className="ag">{acctIcon(lead.meta.model.accountId)}</span><b>{modelLabel(lead.meta.model)}</b><small>{t('orchestrator')}</small><span className="grow" /><Led st={leadSt} accountId={lead.meta.model.accountId} /></div>
          <div className="say">{team.paused ? t('Paused. Resume picks it up.') : now?.label || lastLine(lead) || t('Waiting for a task.')}</div>
          {now?.detail && <div className="cmd">{now.detail}</div>}
        </div>
      )}
      <div className="tws">
        {(finished ? rows : used).map(row)}
        {!finished && idle.length > 0 && <div className="tsep">{t('Not given work yet · {n}', { n: idle.length })}</div>}
        {!finished && idle.map(row)}
      </div>
    </aside>
  )
}

/** Under the approved plan: how the team it went to is doing, without leaving this chat. */
function TeamCard({ pid, from }: { pid: string; from: string }) {
  const chats = useApp((s) => s.chats)
  const lead = Object.values(chats).find((c) => c.meta.team?.from === from)
  const team = lead?.meta.team
  if (!lead || !team) return null
  return (
    <div className="tcard">
      <div className="th">{TEAM_ICON}<b>{team.name}</b><small>{team.paused ? t('paused') : lead.busy ? t('working') : t('waiting')}</small>
        <button onClick={() => revealChat(pid, lead.meta.id)}>{t('Open orchestrator')}</button></div>
      <div className="tr"><Led st={team.paused ? 'stopped' : lead.busy ? 'working' : 'done'} accountId={lead.meta.model.accountId} /><b>{modelLabel(lead.meta.model)}</b><span>{lastLine(lead)}</span></div>
      {team.workers.flatMap((w) => keysOf(team, w).map((key) => {
        const wc = chats[team.chats[key] ?? '']
        const st = workerStatus(lead, key, wc)
        return <div key={key} className={`tr ${st}`}><Led st={st} accountId={w.model.accountId} /><b>{key}</b><span>{st === 'needs' ? t('needs your OK in the orchestrator’s chat') : lastLine(wc) || t('not started')}</span><small>{W_LABEL[st]}</small></div>
      }))}
    </div>
  )
}

// Unsent drafts outlive the pane, so hopping to Code (which unmounts sessions) and back keeps them.

const AWAY = 3 * 60_000
/** When each chat was last on screen in this run (its pane closed, its session or view left). One not shown yet this run was left when its last entry came. */
const leftAt = new Map<string, number>()
/** Per chat, the recap for the time it was left (written once per return), and whether it was dismissed. */
const recaps = new Map<string, { at: number; r?: Recap | null; off?: true }>()
/**
 * Coming back to a chat you left 3 minutes or more ago (another session, view or project, or the app closed): a
 * reminder of what it's about, written by the cheapest model, shown until you send something or dismiss it. Staying on
 * the chat, however long, never makes one; nor does coming back while it works. Not in a team worker's chat (its
 * orchestrator's is the one you read).
 */
function useRecap(chatId: string, entries: LogEntry[], on: boolean) {
  const loaded = entries.length > 0
  const [away, setAway] = useState<number | null>(null) // when you left it, if long enough ago
  const [, bump] = useState(0)
  const worker = useApp((s) => !!s.chats[chatId]?.meta.lead)
  useEffect(() => {
    if (!on || !loaded) return
    const c = get().chats[chatId]
    const left = leftAt.get(chatId) ?? c?.entries.at(-1)?.ts ?? 0
    setAway(left && Date.now() - left > AWAY && !c?.busy ? left : null)
    return () => void leftAt.set(chatId, Date.now())
  }, [chatId, on, loaded])
  const sent = (entries.findLast((e) => e.t === 'user')?.ts ?? 0) > (away ?? Infinity) // you've said something since
  const due = on && away != null && !worker && !sent && entries.some((e) => e.t === 'turn_end') // `on`: also turned off in Settings
  useEffect(() => {
    if (!due || recaps.get(chatId)?.at === away) return
    recaps.set(chatId, { at: away })
    call('chats:recap', chatId).then((r) => recaps.get(chatId)?.at === away && (recaps.set(chatId, { at: away, r }), bump((n) => n + 1)), () => {})
  }, [chatId, away, due])
  const c = recaps.get(chatId)
  return {
    recap: due && c?.at === away && !c.off ? c.r ?? null : null,
    since: away ?? 0,
    dismiss: () => (away != null && recaps.set(chatId, { at: away, off: true }), bump((n) => n + 1)),
  }
}
const ago = (ms: number) => (ms < 3_600_000 ? t('{n}m', { n: Math.round(ms / 60_000) }) : ms < 86_400_000 ? `${Math.floor(ms / 3_600_000)}h ${Math.round((ms % 3_600_000) / 60_000)}m` : t('{n}d', { n: Math.floor(ms / 86_400_000) }))
/** The recap over the composer: what the chat is about, what got done, what's waiting; `line`: as one line, like Claude Code's. */
function RecapCard({ r, since, line, onClose }: { r: Recap; since: number; line?: boolean; onClose: () => void }) {
  const x = <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M6 6l12 12M18 6L6 18" /></svg>
  if (line)
    return (
      <div className="recap line" role="note">
        <span><b>※ recap</b> · {ago(Date.now() - since)} · {inline(r.goal)}{r.done && <> · {t('Done::recap')}: {inline(r.done)}</>}{r.waiting && <> · {t('Waiting')}: {inline(r.waiting)}</>}</span>
        <button onClick={onClose} title={t('Dismiss')} aria-label={t('Dismiss')}>{x}</button>
      </div>
    )
  return (
    <div className="recap" role="note">
      <div className="rh">
        <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6" /></svg>
        {t('Recap')} <small>· {t('away {time}', { time: ago(Date.now() - since) })}</small>
        <button onClick={onClose} title={t('Dismiss')} aria-label={t('Dismiss')}>{x}</button>
      </div>
      <p>{inline(r.goal)}</p>
      <dl>
        {r.done && <><dt>{t('Done::recap')}</dt><dd>{inline(r.done)}</dd></>}
        {r.waiting && <><dt>{t('Waiting')}</dt><dd>{inline(r.waiting)}</dd></>}
      </dl>
    </div>
  )
}

function ChromeControl({ meta, focused, busy }: { meta: ChatMeta; focused: boolean; busy: boolean }) {
  // a chat that never chose follows the account's default, which only main knows: unknown until a check says
  const [status, setStatus] = useState<ChromeStatus>(meta.chrome === false ? 'off' : 'unknown')
  const [checking, setChecking] = useState(false)
  const [action, setAction] = useState(false)
  const [revision, refresh] = useState(0)
  const fresh = useRef(false) // the next check skips main's recent answer (Check connection)
  const connecting = useRef(false) // after Connect: coming back to this window checks again, until Chrome answers
  useEffect(() => setStatus((s) => (meta.chrome === false ? 'off' : s === 'off' ? 'unknown' : s)), [meta.chrome]) // /chrome or another window changed it
  useEffect(() => {
    if (!focused || busy || action) return
    let alive = true
    let inFlight = false
    const check = async (again: boolean) => {
      if (inFlight) return
      inFlight = true
      const slow = setTimeout(() => alive && setChecking(true), 200) // a recent answer comes back at once: no flash
      try {
        const result = await (again ? call('chats:chrome', meta.id, 'check') : call('chats:chrome', meta.id))
        if (!alive) return
        setStatus(result)
        if (result !== 'reconnect' && result !== 'unknown') connecting.current = false
      } catch {
        if (alive) setStatus('unknown')
      } finally {
        clearTimeout(slow)
        inFlight = false
        if (alive) setChecking(false)
      }
    }
    void check(fresh.current)
    fresh.current = false
    const back = () => { if (connecting.current) void check(true) }
    window.addEventListener('focus', back)
    return () => { alive = false; window.removeEventListener('focus', back) }
  }, [meta.id, meta.cwd, meta.chrome, focused, busy, action, revision])

  // on and fine, or still finding out: nothing to show (/chrome off turns it off); only off or a lost extension asks for a click
  if (status === 'unavailable' || ((status === 'ready' || status === 'unknown') && !action)) return null
  const change = async (next: 'connect' | 'off') => {
    setAction(true)
    connecting.current = next === 'connect'
    try { setStatus(await call('chats:chrome', meta.id, next)) }
    catch (err) { toast(errText(err)) }
    finally { setAction(false) }
  }
  const label = (checking && focused && !busy) || action ? t('Checking…')
    : status === 'off' ? t('Connect')
    : status === 'ready' ? t('Ready')
    : status === 'reconnect' ? t('Reconnect') : t('Check connection')
  return <button className="chrome-ctl" data-status={status} disabled={busy || action} aria-haspopup={status === 'off' ? undefined : 'menu'}
    onClick={(e) => status === 'off' ? void change('connect') : menuAt(e.currentTarget, [
      { label: t('Check connection'), disabled: checking && focused, onClick: () => { fresh.current = true; refresh((n) => n + 1) } },
      { label: t('Reconnect'), onClick: () => change('connect') },
      { label: t('Turn off'), onClick: () => change('off') },
    ], true)}>
    <i aria-hidden />Chrome · {label}
  </button>
}

export function ChatPane({ pid, chatId, focused: on }: { pid: string; chatId: string; focused: boolean }) {
  const visible = useVisible()
  const focused = on && visible // in a view kept hidden (a meeting's chat): not its shortcuts
  const chat = useApp((s) => s.chats[chatId])
  const fast = useCodexFast(chat?.meta.model)
  const [text, setText] = useState(() => drafts.get(chatId)?.text ?? '')
  const [imgs, setImgs] = useState<string[]>(() => drafts.get(chatId)?.imgs ?? [])
  const draft = useRef({ text, imgs })
  draft.current = { text, imgs }
  useEffect(() => {
    const d = drafts.get(chatId)
    setText(d?.text ?? '')
    setImgs(d?.imgs ?? [])
    return () => { drafts.set(chatId, draft.current) }
  }, [chatId])
  // Desk's Files panel hands a passage to edit: added to the draft, never over it
  useEffect(() => {
    const take = (e: Event) => {
      const d = (e as CustomEvent<{ chatId: string; text: string }>).detail
      if (d.chatId !== chatId) return
      setText((x) => (x.trim() ? `${x.trimEnd()}\n\n${d.text}` : d.text))
      requestAnimationFrame(() => ta.current?.focus())
    }
    addEventListener('tg-compose', take)
    return () => removeEventListener('tg-compose', take)
  }, [chatId])
  const ta = useRef<HTMLTextAreaElement>(null)
  const ro = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focused) ta.current?.focus()
  }, [focused])
  // ⌘F opens the find bar, or reselects its text when open; 0 = closed. Only the focused chat on screen takes it.
  const [find, setFind] = useState(0)
  useEffect(() => {
    if (!focused) return
    const key = (e: globalThis.KeyboardEvent) => {
      if (!hot(e, 'find') || !(ta.current ?? ro.current)?.offsetParent) return
      e.preventDefault()
      setFind((n) => n + 1)
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [focused])
  // The Steps strip over the transcript; ⌘⇧S cycles it: open, full size, closed. Only the focused chat takes it.
  const stepsOn = useStepsPref()
  const steps = useMemo(() => (chat && stepsOn ? turnSteps(chat.entries, chat.busy) : null), [chat?.entries, chat?.busy, stepsOn])
  const [stepsSize, setStepsSize] = useState<StepsSize>(0)
  const hasSteps = !!steps
  useEffect(() => {
    if (!focused || !hasSteps) return
    const key = (e: globalThis.KeyboardEvent) => {
      if (!hot(e, 'steps')) return
      if ((ta.current ?? ro.current)?.closest('.lane')?.classList.contains('focus') === false) return // Code on the focused side: ⌘⇧S is its save
      e.preventDefault()
      setStepsSize((v) => ((v + 1) % 3) as StepsSize)
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  }, [focused, hasSteps])
  // Both ⌘ keys (main/snap.ts): the shot lands in the focused chat of the project on screen.
  const onScreen = useApp((s) => s.active === pid)
  useEffect(() => {
    if (!focused || !onScreen) return
    return window.tg.on((ch, p) => {
      if (ch !== 'snap') return
      if (p.hint) toast(p.hint)
      const projectId = get().chats[chatId]?.meta.projectId
      const names: string[] = []
      void stitch(p.tiles, p.vh, async (b) => {
        names.push(await call('chats:image', projectId, new Uint8Array(await b.arrayBuffer()), 'png'))
      }).then(() => { setImgs((x) => [...x, ...names]); ta.current?.focus() })
    })
  }, [focused, onScreen, chatId])
  const endFind = () => { setFind(0); ta.current?.focus() }
  /**
   * Images become attachments; any other file goes into the draft as its path from the project root, for the agent to read.
   * A file from outside the project (Downloads…), or pasted or picked (no path), is copied in first, so the agent never reads outside the project.
   */
  const addFiles = async (files: File[]) => {
    const projectId = get().chats[chatId]?.meta.projectId
    const root = useApp.getState().projects.find((p) => p.id === projectId)?.path
    const paths: string[] = []
    for (const f of files) {
      if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) {
        const n = await call('chats:image', projectId, new Uint8Array(await f.arrayBuffer()), f.type.slice(6))
        setImgs((x) => [...x, n])
        continue
      }
      // a pasted or picked file has no path here (only a drop does), but its bytes are enough
      const p = slash(await window.tg.pathOf(f))
      if (p && root && p.startsWith(slash(root) + '/')) paths.push(p.slice(slash(root).length + 1))
      else if (f.size > MAX_DROP) toast(t('{name} is over 50 MB; copy it into the project instead.', { name: f.name }))
      else {
        const bytes = await f.arrayBuffer().catch(() => null) // a folder has none
        if (bytes) paths.push(await call('chats:file', projectId, f.name, new Uint8Array(bytes)))
        else toast(t('{name} can’t be attached: drop a folder from inside the project, or its files.', { name: f.name }))
      }
    }
    const quoted = paths.map((p) => (/\s/.test(p) ? `"${p}"` : p))
    if (quoted.length) setText((x) => `${x}${x && !/\s$/.test(x) ? ' ' : ''}${quoted.join(' ')} `)
    ta.current?.focus()
  }
  // the + : the system's picker for files only, on Recents (the hidden input stays for ui_file)
  const browseFiles = async () => {
    const projectId = get().chats[chatId]?.meta.projectId
    if (!projectId) return
    const r = await call('chats:pick', projectId).catch((err) => (toast(errText(err)), null))
    if (!r) return
    r.big.forEach((name) => toast(t('{name} is over 50 MB; copy it into the project instead.', { name })))
    if (r.images.length) setImgs((x) => [...x, ...r.images])
    const quoted = r.paths.map((p) => (/\s/.test(p) ? `"${p}"` : p))
    if (quoted.length) setText((x) => `${x}${x && !/\s$/.test(x) ? ' ' : ''}${quoted.join(' ')} `)
    ta.current?.focus()
  }
  const addRef = useRef(addFiles)
  addRef.current = addFiles
  // Files dropped anywhere on this chat's pane
  useEffect(() => {
    const pane = ta.current?.closest('.pane')
    if (!pane) return
    const has = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
    const over = (e: Event) => { if (has(e as DragEvent)) e.preventDefault() }
    const drop = (e: Event) => {
      if (!has(e as DragEvent)) return
      e.preventDefault()
      void addRef.current([...(e as DragEvent).dataTransfer!.files])
    }
    pane.addEventListener('dragover', over)
    pane.addEventListener('drop', drop)
    return () => { pane.removeEventListener('dragover', over); pane.removeEventListener('drop', drop) }
  }, [chatId, !chat]) // a chat still loading has no composer yet: attach once it shows
  const path = useApp((s) => s.projects.find((p) => p.id === s.chats[chatId]?.meta.projectId)?.path)
  // ↑/↓ walk this folder's past prompts; typing ends the walk. ctrl+r searches every prompt.
  const walk = useRef<Promise<{ list: string[]; i: number; draft: string }> | null>(null)
  // The draft as it was before the latest run of deletes; once it's erased it becomes ↑'s first stop.
  const peak = useRef('')
  const lost = useRef('')
  const [search, setSearch] = useState<{ q: string; i: number; list: string[] } | null>(null)
  // Ghost text: `full` is what `base` would become; it holds while the user types along it, Tab takes it.
  const [guess, setGuess] = useState<{ base: string; full: string } | null>(null)
  const autocomplete = useAutocomplete()
  const past = useRef<Promise<string[]> | null>(null)
  const ghostEl = useRef<HTMLDivElement>(null)
  // Each agent has its own commands; refetch when the chat moves to another account.
  const [cmds, setCmds] = useState<SlashCommand[]>([])
  const [pick, setPick] = useState(0)
  // Stop takes a moment to land; the button says so until the chat goes idle.
  const [stopping, setStopping] = useState(false)
  const laterBtn = useRef<HTMLButtonElement>(null)
  const pickFiles = useRef<HTMLInputElement>(null)
  // a time picked before the prompt is written: Enter then schedules it for then
  const [armed, setArmed] = useState<number | null>(null)
  const busyNow = !!useApp((s) => s.chats[chatId]?.busy)
  // the team chips only make sense while a worker is on it (busy covers waiting on your OK too)
  const workerBusy = useApp((s) => Object.values(s.chats[chatId]?.meta.team?.chats ?? {}).some((id) => s.chats[id]?.busy))
  // a meeting's Ask chat: one-click questions about what's being said
  const askChat = useApp((s) => !!s.meetLive && s.meetings.some((m) => m.id === s.meetLive!.id && m.chatIds.live === chatId)) // while it's recording
  useEffect(() => {
    if (!busyNow) setStopping(false)
  }, [busyNow])
  // Like Claude Code: cancelling hands the prompt back so it can be fixed and resent (unless you've started typing).
  const stop = () => {
    setStopping(true)
    call('chats:interrupt', chatId)
    const last = useApp.getState().chats[chatId]?.entries.findLast((e) => e.t === 'user')
    if (last?.t === 'user' && !draft.current.text.trim()) {
      setText(last.text)
      setImgs(last.images ?? [])
    }
  }
  const accountId = chat?.meta.model.accountId
  // dictated text goes out through submit, which is made after the loading check below
  const sendRef = useRef<(s: string) => void>(() => {})
  const dict = useDictation(text, setText, (s) => sendRef.current(s), chat?.meta.projectId)
  const rest = guess && text.startsWith(guess.base) && guess.full.startsWith(text) ? guess.full.slice(text.length) : ''
  // a past prompt that starts the same way right away, else the agent's cheapest model once typing pauses
  useEffect(() => {
    if (rest) return
    setGuess(null)
    if (!autocomplete || dict.live || text.trim().length < 3 || text.startsWith('/') || text.endsWith('\n')) return
    let live = true
    const timer = setTimeout(async () => {
      const lc = text.toLowerCase()
      const hit = (await (past.current ??= pastPrompts(path))).find((p) => p.length > text.length && p.toLowerCase().startsWith(lc))
      if (hit) return live && setGuess({ base: text, full: text + hit.slice(text.length) })
      await new Promise((r) => setTimeout(r, 500))
      // every pause is one model call (stale ones dropped, not cancelled); the model picker turns it off
      const more = live && (await call('chats:complete', chatId, text).catch(() => ''))
      if (live && more) setGuess({ base: text, full: text + more })
    }, 150)
    return () => { live = false; clearTimeout(timer) }
  }, [text, chatId, autocomplete])
  useLayoutEffect(() => {
    if (ghostEl.current && ta.current) ghostEl.current.scrollTop = ta.current.scrollTop
  })
  useEffect(() => {
    setCmds([])
    if (accountId) call('chats:commands', chatId).then(setCmds)
  }, [chatId, accountId])
  // asked again each time the menu opens: skills added since, or a first listing that failed, show up
  const menuOpening = text === '/'
  useEffect(() => {
    if (accountId && menuOpening) call('chats:commands', chatId).then(setCmds)
  }, [menuOpening])
  const recapStyle = useRecapPref()
  const { recap, since, dismiss } = useRecap(chatId, chat?.entries ?? [], visible && !!recapStyle)
  // its next step waits in the empty composer as ghost text: Tab takes it
  useEffect(() => {
    if (recap?.next && !draft.current.text) setGuess({ base: '', full: recap.next })
  }, [recap?.next])
  // kept across renders so a keystroke doesn't rebuild the memo'd transcript; dismiss only closes over chatId and since
  const recapEnd = useMemo(() => recap && <RecapCard r={recap} since={since} line={recapStyle === 'line'} onClose={() => { dismiss(); setGuess(null) }} />,
    [recap, since, recapStyle, chatId])

  if (!chat) return <div className="tui"><span className="res">{t('Loading…')}</span></div>
  const { meta, entries, busy } = chat
  const color = acctColor(meta.model.accountId)
  // Commands Claude Code only has in its terminal: here they do or open the app's own thing, for every agent, working or not.
  const appCmd = (line: string): boolean => {
    const [, cmd, arg = ''] = /^\/(resume|rewind|branch|btw|theme|stop|copy|artifacts|workflows|remote-control|login|skills|release-notes|cd|tasks)(?:\s+([\s\S]*))?$/.exec(line.trim()) ?? []
    const at = ta.current
    if (!cmd || !at) return false
    const sid = Object.values(get().ws[pid]?.panes ?? {}).find((p) => p.chatId === chatId)?.sid
    const has = (s: string) => s.toLowerCase().includes(arg.trim().toLowerCase())
    const pickFrom = (items: MenuItem[], none: string) => (items.length ? menuAt(at, items.slice(0, 20), true) : toast(none))
    if (cmd === 'resume') {
      const w = get().ws[pid]
      pickFrom((w?.sessions ?? []).filter((s) => !(sid != null && s.panes.includes(sid)) && has(s.name)).sort((a, b) => (b.seen ?? 0) - (a.seen ?? 0))
        .map((s) => ({ label: shown(s.name), onClick: () => switchSession(pid, s.id) })), t('No other session to resume here.'))
    } else if (cmd === 'rewind') {
      if (busy) return toast(t('Stop the chat first (esc), then edit.')), true
      // like Edit on that message: the chat goes back to before it and the message comes back to the box
      pickFrom(entries.flatMap((e, i) => (e.t === 'user' && has(e.text) ? [{ label: e.text.replace(/\s+/g, ' ').slice(0, 70), onClick: async () => {
        try {
          await call('chats:edit', chatId, i)
          const c = get().chats[chatId]
          if (c) set({ chats: { ...get().chats, [chatId]: { ...c, entries: c.entries.slice(0, i) } } })
          setText(e.text)
          setImgs(e.images ?? [])
          ta.current?.focus()
        } catch (err) {
          toast(errText(err))
        }
      } }] : [])).reverse(), t('No message to rewind to.'))
    } else if (cmd === 'branch' || cmd === 'btw') {
      if (sid != null) void forkChat(pid, sid, cmd === 'btw' ? arg : undefined) // /btw: the side question goes to the copy
    } else if (cmd === 'cd') {
      // the agent's folder is its project's: the chat moves to the project picked and carries on there
      if (meta.lead || meta.team) return toast(t('A team chat stays in its project.')), true
      const there = get().projects.filter((p) => !p.closed && p.id !== pid && has(p.name)).slice(0, 20)
      if (there.length) menuAt(at, [{ heading: t('Move this chat into a project') }, ...there.map((p): MenuItem => ({ icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />, label: p.name, onClick: () => void moveChat(chatId, p.id) }))], true)
      else toast(t('Open another project first.'))
    } else if (cmd === 'tasks') {
      pickFrom(Object.values(get().liveBgs[chatId] ?? {}).map((b) => ({ label: `${t('Stop')}: ${(b.about ?? b.command).replace(/\s+/g, ' ').slice(0, 60)}`, onClick: () => void call('chats:stopTask', chatId, b.taskId) })), t('No background task is running.'))
    } else if (cmd === 'release-notes') showNews()
    else if (cmd === 'theme') menuAt(at, themeMenu(), true)
    else if (cmd === 'stop') busy ? stop() : toast(t('Nothing is running.'))
    else if (cmd === 'copy') {
      const last = entries.findLast((e) => e.t === 'text')
      if (last?.t === 'text') void navigator.clipboard.writeText(last.text).then(() => toast(t('Copied')))
      else toast(t('Nothing to copy yet.'))
    } else if (cmd === 'artifacts' || cmd === 'workflows') set({ view: cmd })
    else if (cmd === 'remote-control') openSettings('phone')
    else if (cmd === 'skills') set({ view: 'skills', skillsTab: 'skills' })
    else {
      // login: accounts live in the model picker, opened by this pane's agent button
      let el: HTMLElement | null = at
      while (el && !el.querySelector('button.agent')) el = el.parentElement
      el?.querySelector<HTMLElement>('button.agent')?.click()
    }
    return true
  }
  const submit = (t = text) => {
    if (!t.trim() && !imgs.length) return // an image alone is a message too
    if (/^\/voice\s*$/.test(t.trim())) { setText(''); dict.start(''); return }
    if (appCmd(t)) return setText('')
    remember(t, path)
    walk.current = past.current = null
    peak.current = lost.current = ''
    if (armed != null && t.trim()) {
      call('chats:schedule', chatId, armed, t, imgs)
      setArmed(null)
    } else if (busy && !/^\/(new|clear)\s*$/.test(t.trim())) steer(chatId, t, imgs)
    else send(chatId, t, imgs)
    setText('')
    setImgs([])
  }
  sendRef.current = submit
  // Send later: the backend keeps it on the chat and sends it then; one per chat, a new one replaces it
  // with nothing typed yet the time waits for the prompt; with one, it's scheduled right away
  const later = () => laterBtn.current && popAt(laterBtn.current, <SendLater accountId={meta.model.accountId} onPick={(at) => {
    if (!text.trim()) setArmed(at)
    else {
      remember(text, path)
      call('chats:schedule', chatId, at, text, imgs)
      setText('')
      setImgs([])
    }
    ta.current?.focus()
  }} />)
  const scheduled = meta.scheduled
  const queue = () => {
    remember(text, path)
    walk.current = past.current = null
    peak.current = lost.current = ''
    enqueue(chatId, text, imgs)
    setText('')
    setImgs([])
  }
  // The menu is open while the first word is still being typed after a `/`.
  const q = /^\/(\S*)$/.exec(text)?.[1]
  const lq = q?.toLowerCase() ?? ''
  const menu = q == null ? [] : cmds.filter((c) => c.name.toLowerCase().includes(lq)).sort((x, y) => Number(y.name.toLowerCase().startsWith(lq)) - Number(x.name.toLowerCase().startsWith(lq)))
  const stage: Stage = meta.mode === 'plan' ? 'plan' : 'build'
  const readOnly = meta.mode === 'review' // a PR's Ask chat: Build or Plan takes it on from there
  const setStage = (s: Stage) => (s !== stage || readOnly) && call('chats:mode', chatId, s === 'build' ? meta.work ?? 'auto' : s)
  const sel = Math.min(pick, menu.length - 1)
  const choose = (c: SlashCommand, run: boolean) => {
    if (run && !c.argumentHint) submit(`/${c.name}`)
    else setText(`/${c.name} `)
    ta.current?.focus()
  }
  const recall = async (dir: 1 | -1) => {
    const draft = text
    const h = await (walk.current ??= pastPrompts(path).then((list) => ({ list: [...new Set([lost.current, ...list].filter(Boolean))], i: -1, draft })))
    const i = h.i + dir
    if (i < -1 || i >= h.list.length) return
    h.i = i
    const t = i === -1 ? h.draft : h.list[i]
    setText(t)
    const at = dir > 0 ? 0 : t.length
    requestAnimationFrame(() => ta.current?.setSelectionRange(at, at))
  }
  const hits = search ? search.list.filter((t) => t.toLowerCase().includes(search.q.toLowerCase())).slice(0, 50) : []
  const hit = Math.max(0, Math.min(search?.i ?? 0, hits.length - 1))
  const endSearch = (t?: string) => {
    if (t != null) setText(t)
    setSearch(null)
    walk.current = null
    ta.current?.focus()
  }

  if (meta.lead)
    return (
      <>
        {steps && <StepsBar s={steps} busy={busy} size={stepsSize} setSize={setStepsSize} color={color} />}
        {find > 0 && <FindBar watch={entries} tick={find} onClose={endFind} />}
        <Transcript pid={pid} chatId={chatId} entries={entries} busy={busy} model={meta.model} />
        <div className="ro" ref={ro}>
          <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>
          <span>{t('Read only: the {role} takes work from its orchestrator. Talk to the orchestrator.', { role: meta.lead.role })}</span>
          <button className="btn ghost" onClick={() => revealChat(pid, meta.lead!.chatId)}>{t('Go to orchestrator')}</button>
        </div>
      </>
    )
  const team = meta.team
  const agy = acct(meta.model.accountId)?.account.provider === 'antigravity'
  const body = (
    <>
      {steps && <StepsBar s={steps} busy={busy} size={stepsSize} setSize={setStepsSize} color={color} />}
      {find > 0 && <FindBar watch={entries} tick={find} onClose={endFind} />}
      <Transcript pid={pid} chatId={chatId} entries={entries} busy={busy} model={meta.model} end={recapEnd} />
      <WorkflowBars chatId={chatId} />
      <WorktreeStrip chatId={chatId} busy={busy} />
      <ShipDock chatId={chatId} busy={busy} />
      {busy && <WorkKeys chatId={chatId} entries={entries} color={color} stopping={stopping} />}
      <div className="comp" data-stage={stage} style={{ ['--ac' as any]: `var(${color})`, ['--tah' as any]: localStorage.getItem(COMP_H) ?? undefined }}>
        <div className="grow" role="separator" title={t('Drag to resize · double-click to reset')}
          onDoubleClick={(e) => { localStorage.removeItem(COMP_H); e.currentTarget.parentElement!.style.removeProperty('--tah') }}
          onPointerDown={(e) => {
            e.preventDefault()
            const comp = e.currentTarget.parentElement!
            const from = e.clientY + ta.current!.offsetHeight
            const move = (m: PointerEvent) => { const h = `${Math.max(0, from - m.clientY)}px`; comp.style.setProperty('--tah', h); localStorage.setItem(COMP_H, h) }
            addEventListener('pointermove', move)
            addEventListener('pointerup', () => removeEventListener('pointermove', move), { once: true })
          }} />
        {search && (
          <div className="slash hist" role="listbox" aria-label={t('Past prompts')}>
            <input autoFocus value={search.q} placeholder={t('Search past prompts…')} aria-label={t('Search past prompts')}
              onChange={(e) => setSearch({ ...search, q: e.target.value, i: 0 })}
              onBlur={() => setSearch(null)}
              onKeyDown={(e) => {
                const older = e.key === 'ArrowUp' || (hot(e, 'prompts'))
                if (older || e.key === 'ArrowDown') { e.preventDefault(); setSearch({ ...search, i: Math.max(0, Math.min(hits.length - 1, hit + (older ? 1 : -1))) }) }
                if (e.key === 'Enter') { e.preventDefault(); endSearch(hits[hit]) }
                if (e.key === 'Escape' || (e.ctrlKey && (e.key === 'c' || e.key === 'g'))) { e.preventDefault(); endSearch() }
              }} />
            {hits.map((t, i) => (
              <button key={t} ref={i === hit ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined} role="option" aria-selected={i === hit} className={i === hit ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); endSearch(t) }}>
                <span>{t}</span>
              </button>
            ))}
            {!hits.length && <small>{search.list.length ? t('No match') : t('Loading…')}</small>}
          </div>
        )}
        {!search && menu.length > 0 && (
          <div className="slash" role="listbox">
            {menu.map((c, i) => (
              <button key={c.name} ref={i === sel ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined} role="option" aria-selected={i === sel} className={i === sel ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); choose(c, true) }}>
                <b>/{c.name}</b>{c.argumentHint && <i> {c.argumentHint}</i>}<span>{c.description}</span>
              </button>
            ))}
          </div>
        )}
        {chat.steering?.length ? (
          <ol className="queue steering" aria-label={t('Sent, not read yet')}>
            {chat.steering.map((m, i) => <li key={i}><span>{m}</span><small>{t('sent · read when the current step ends')}</small></li>)}
          </ol>
        ) : null}
        {chat.queue?.length ? (
          <ol className="queue" aria-label={t('Queued messages')}>
            {chat.queue.map((m, i) => <li key={i}><span>{m.text}</span>{m.imgs.length > 0 && <small>+{m.imgs.length} img</small>}<button title={t('Remove from queue')} onClick={() => unqueue(chatId, i)}>×</button></li>)}
          </ol>
        ) : null}
        {armed != null && (
          <div className="sched">
            <G><path d={CLOCK} /></G>
            <span>{t('{key} schedules it for {when}', { key: hint('send') || t('Send'), when: whenText(armed) })}</span>
            <button onClick={later}>{t('Change')}</button>
            <button className="x" title={t('Cancel')} aria-label={t('Cancel')} onClick={() => setArmed(null)}>×</button>
          </div>
        )}
        {scheduled && armed == null && (
          <div className="sched">
            <G><path d={CLOCK} /></G>
            <span title={scheduled.text}>{t('Sends {when}', { when: whenText(scheduled.at) })} · <i>{scheduled.text}</i></span>
            <button onClick={() => { call('chats:schedule', chatId, 0); (busy ? steer : send)(chatId, scheduled.text, scheduled.images ?? []) }}>{t('Send now')}</button>
            <button onClick={() => { call('chats:schedule', chatId, 0); setText(scheduled.text); setImgs(scheduled.images ?? []); ta.current?.focus() }}>{t('Edit')}</button>
            <button className="x" title={t('Cancel')} aria-label={t('Cancel')} onClick={() => call('chats:schedule', chatId, 0)}>×</button>
          </div>
        )}
        {team && (team.paused || workerBusy) && (
          <div className="chips">
            <button className="chip" onClick={() => submit('Status? Where does each worker stand, and what are you doing now?')}><G><path d="M3 12h4l2-6 4 12 2-6h6" /></G>{t('Status?')}</button>
            <button className="chip" onClick={() => submit('How is it going? Anything in the plan or the approach you would change?')}><G><path d="M4 5h16v11H9l-5 4z" /></G>{t('Ask for feedback')}</button>
            {team.paused
              ? <button className="chip go" onClick={() => call('chats:pause', chatId, false)}><G><path d="M7 5l12 7-12 7z" /></G>{t('Resume')}</button>
              : <button className="chip stop" onClick={() => call('chats:pause', chatId, true)}><G><path d="M9 5v14M15 5v14" /></G>{t('Stop now, pick this up later')}</button>}
          </div>
        )}
        {askChat && !text && (
          <div className="chips one">
            <button className="chip" onClick={() => submit(t('What did I miss in the last 5 minutes? Just the gist, with the times.'))}><G><path d="M12 7.5V12l3 2M4 12a8 8 0 102.3-5.6M4 4v4h4" /></G>{t('Missed')}</button>
            <button className="chip" onClick={() => submit(t('What has been decided so far?'))}><G><path d="M5 12.5l4.5 4.5L19 7.5" /></G>{t('Decisions so far')}</button>
            <button className="chip" onClick={() => submit(t('What questions should I ask now?'))}><G><path d="M9.5 9a2.5 2.5 0 115 .5c0 1.5-2.5 2-2.5 4M12 17.5v.5" /></G>{t('Questions to ask')}</button>
            <button className="chip" onClick={() => submit(t('Draft my reply to what was just said, in the language it was said in.'))}><G><path d="M10 7l-5 5 5 5M5 12h9a5 5 0 015 5v1" /></G>{t('Draft my reply')}</button>
          </div>
        )}
        {imgs.length > 0 && <Thumbs names={imgs} onRemove={(n) => setImgs((x) => x.filter((y) => y !== n))} />}
        {stage === 'plan' && <div className="stars" aria-hidden />}
        {!text && !dict.vol && !rest && (
          // a placeholder can't carry a gradient, so an overlay stands in for it
          <div className="cph" aria-hidden>{team ? t('Give the team a task, or ask how it’s going') : readOnly ? t('Read only: it answers and changes nothing. Pick Build to go on.') : askChat ? t('Ask about what’s being said…') : busy ? t('Type to steer or queue…') : PROMPT[stage]}</div>
        )}
        <div className="tawrap">
        <textarea {...noAutocorrect} ref={ta} rows={1} value={text} readOnly={dict.live} onKeyUp={dict.onKeyUp} aria-label={team ? t('Give the team a task, or ask how it’s going') : PROMPT[stage]}
          onChange={(e) => {
            const v = e.target.value
            if (v.length >= text.length) peak.current = v
            if (!v.trim() && peak.current.trim()) { lost.current = peak.current; peak.current = ''; walk.current = null }
            setText(v)
            setPick(0)
          }}
          onPaste={(e) => {
            if (!e.clipboardData.files.length) return
            e.preventDefault()
            void addFiles([...e.clipboardData.files])
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || dict.onKeyDown(e)) return
            if (hot(e, 'interrupt') && busy) { e.preventDefault(); stop(); return }
            if (hot(e, 'prompts')) { e.preventDefault(); setSearch({ q: '', i: 0, list: [] }); pastPrompts().then((list) => setSearch((s) => s && { ...s, list })); return }
            const delta = hot(e, 'more') ? 1 : hot(e, 'less') ? -1 : 0
            if (delta) {
              e.preventDefault()
              const es = effortsOf(meta.model)
              const next = es[es.indexOf(meta.model.effort) + delta]
              if (next) { const m = { ...meta.model, effort: next }; rememberModel(m); setChatModel(pid, chatId, m) }
              return
            }
            if (hot(e, 'stage')) { e.preventDefault(); setStage(STAGES[(STAGES.findIndex(([s]) => s === stage) + 1) % STAGES.length][0]); return }
            if (hot(e, 'later')) { e.preventDefault(); e.stopPropagation(); later(); return }
            const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey
            if (plain && menu.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setPick((sel + (e.key === 'ArrowDown' ? 1 : menu.length - 1)) % menu.length); return }
            if (plain && menu.length && (e.key === 'Tab' || e.key === 'Enter')) { e.preventDefault(); choose(menu[sel], e.key === 'Enter'); return }
            if (e.key === 'Escape' && menu.length) { setText(''); return }
            if (plain && e.key === 'Tab' && rest && e.currentTarget.selectionStart === text.length) { e.preventDefault(); setText(text + rest); return }
            if (hot(e, 'queue') && text.trim()) { e.preventDefault(); queue(); return }
            if (hot(e, 'send')) { e.preventDefault(); submit(); return }
            if (e.key === 'Escape' && armed != null) { setArmed(null); return }
            if (e.key === 'Escape' && busy) stop()
            const caret = e.currentTarget.selectionStart
            if (!menu.length && e.currentTarget.selectionEnd === caret) {
              // only from the first / last line, so arrows still move through a multi-line draft
              if (hot(e, 'older') && !text.slice(0, caret).includes('\n')) { e.preventDefault(); recall(1) }
              if (hot(e, 'newer') && walk.current && !text.slice(caret).includes('\n')) { e.preventDefault(); recall(-1) }
            }
          }}
          onSelect={(e) => e.currentTarget.selectionEnd < text.length && guess && setGuess(null)}
          onScroll={(e) => ghostEl.current && (ghostEl.current.scrollTop = e.currentTarget.scrollTop)} />
        {dict.vol ? <div className="ghost" ref={ghostEl} aria-hidden>{text}<span>{text && !/\s$/.test(text) ? ' ' : ''}{dict.vol}</span></div>
          : rest && <div className="ghost" ref={ghostEl} aria-hidden>{text}<span>{rest}</span><kbd>tab</kbd></div>}
        </div>
        <div className="crow">
          <button className="attach" title={t('Attach files')} aria-label={t('Attach files')} onClick={browseFiles}><svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 5v14M5 12h14" /></svg></button>
          <input ref={pickFiles} type="file" multiple hidden onChange={(e) => { void addFiles([...(e.target.files ?? [])]); e.target.value = '' }} />
          <button className="agent" title={acctName(meta.model.accountId)} onClick={(e) => popAt(e.currentTarget, <ModelPicker value={meta.model} onPick={(m) => { rememberModel(m); setChatModel(pid, chatId, m) }} exclude={meta.pr || meta.ask || meta.loop ? ['antigravity'] : undefined} work={meta.work ?? (stage === 'build' ? meta.mode : 'auto')} onWork={(m) => call('chats:work', chatId, m)} />)}>
            <span className="ag">{acctLogo(meta.model.accountId)}</span>
            <span className="agt"><b>{modelLabel(meta.model)}</b><small>· {effortLabel(meta.model.effort).toLowerCase()}{fast && <span className="fast-mark" title={t('Fast mode')}> <svg viewBox="0 0 12 16" aria-hidden><path d="M7.5 1 1 9h4l-.6 6L11 6.6H7z" /></svg>Fast</span>}{meta.model.ultracode && acct(meta.model.accountId)?.account.provider === 'claude' && <> · <span className="uct">Ultracode</span></>}</small></span>
            <svg className="g cv" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
          </button>
          <ModeSwitch stage={readOnly ? undefined : stage} onPick={setStage} agy={agy} />
          <BranchChip pid={pid} chatId={chatId} started={entries.some((e) => e.t === 'user')} />
          {acct(meta.model.accountId)?.account.provider === 'claude' && <ChromeControl key={`${chatId}:${meta.model.accountId}`} meta={meta} focused={focused} busy={busy} />}
          <span className="grow" />
          {dict.bar}
          {busy
            ? <button className={`interrupt${stopping ? ' stopping' : ''}`} onClick={stop} disabled={stopping} title={kbd(t('Stop (esc or ⌃C)'))}>
                <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" /></svg>
                {stopping ? t('interrupting…') : <span><b>esc</b> {t('to interrupt')}</span>}
              </button>
            : <span className={`sendpair${text.trim() || imgs.length ? ' ready' : ''}`}>
                <button className="sendb" onClick={() => submit()} onContextMenu={(e) => { e.preventDefault(); later() }} aria-label={armed != null ? t('Schedule') : t('Send')} title={armed != null ? t('Schedule') : t('Send')}><svg className="g" viewBox="0 0 24 24" aria-hidden><path d={armed != null ? CLOCK : 'M12 19V5M6 11l6-6 6 6'} /></svg></button>
                <button className="later" ref={laterBtn} onClick={later} aria-label={t('Send later')} title={kbd(t('Send later ⇧⌘↩'), 'later')}><svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg></button>
              </span>}
        </div>
      </div>
    </>
  )
  if (!team) return body
  return (
    <div className="tsplit">
      <div className="tmain"><TeamColumn pid={pid} chatId={chatId} dots />{body}</div>
      <TeamColumn pid={pid} chatId={chatId} />
    </div>
  )
}
