import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useApp, get, drafts, acct, acctColor, acctIcon, acctLogo, acctName, effortLabel, modelLabel, rememberModel, shown } from '../state/store'
import { addPane, enqueue, openInCode, send, setChatModel, steer, unqueue } from '../state/actions'
import { call, isWin, slash, kbd, OS } from '../api'
import { popAt, menuAt, openMenu } from '../ui'
import { ModelPicker } from './ModelPicker'
import { AgentPet } from './AgentMark'
import { EDITS, toolDigest } from './digest'
import type { LogEntry, ModelChoice, PlanReply, Question, SlashCommand } from '../../../shared/types'
import type { PastPrompt } from '../../../main/history'
import { envCmd, shq } from '../../../shared/os'
import { t } from '../../../shared/i18n'

/** How long the running prompt has been going, in minutes; ticks while shown. */
function Elapsed({ since }: { since?: number }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const i = setInterval(() => setNow(Date.now()), 15000)
    return () => clearInterval(i)
  }, [])
  return since ? <>{Math.floor((now - since) / 60000)}m</> : null
}
const hello = (h = new Date().getHours()) => (h < 5 ? t('Up late?') : h < 12 ? t('Good morning') : h < 18 ? t('Good afternoon') : t('Good evening'))

type Stage = 'build' | 'plan'
const STAGES: [Stage, string, string][] = [
  ['build', t('Build'), t('Make the changes (⇧Tab)')],
  ['plan', t('Plan'), t('Plan only, no edits (⇧Tab)')],
]
const PROMPT: Record<Stage, string> = { build: t('Build amazing things'), plan: t('What should we plan?') }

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

/** Build or Plan; how Build edits (ask or auto-approve) lives in the model picker. */
function ModeSwitch({ stage, onPick }: { stage: Stage; onPick: (s: Stage) => void }) {
  return (
    <div className="modes" role="radiogroup" aria-label={t('Mode')} data-stage={stage}>
      <span className="pill" />
      {STAGES.map(([s, label, title]) => <button key={s} role="radio" aria-checked={stage === s} title={title} onClick={() => onPick(s)}>{label}</button>)}
    </div>
  )
}

// Chat links act like a terminal's: plain clicks select text, ⌘-click opens in the browser (via main's
// window-open handler). Holding ⌘ turns on the pointer cursor over them.
const cmdHeld = (on: boolean) => document.documentElement.classList.toggle('cmd-held', on)
addEventListener('keydown', (e) => cmdHeld(isWin ? e.ctrlKey : e.metaKey))
addEventListener('keyup', (e) => cmdHeld(isWin ? e.ctrlKey : e.metaKey))
addEventListener('blur', () => cmdHeld(false))
/** A file link's path, resolved against its chat's project, and line. */
function fileLink(a: HTMLAnchorElement) {
  const f = a.dataset.file && /^(.*?)(?::(\d+)(?::\d+)?|#L(\d+)\S*)?$/.exec(a.dataset.file)
  const pid = (a.closest('[data-pid]') as HTMLElement | null)?.dataset.pid
  if (!f || !pid) return null
  const root = get().projects.find((p) => p.id === pid)?.path ?? ''
  // an agent in WSL writes its Linux paths (/home/me/x): on Windows they're under the distro's //wsl.localhost/<name>
  const wsl = /^\/\/wsl(?:\.localhost|\$)\/[^/]+/i.exec(root)?.[0]
  const path = slash(f[1])
  const full = wsl && /^\/[^/]/.test(path) ? wsl + path : /^([a-z]:)?\//i.test(path) ? path : `${root}/${path.replace(/^\.\//, '')}`
  return { pid, path: full, line: Number(f[2] ?? f[3]) || undefined }
}
const HTML = /\.html?$/i
addEventListener('click', (e) => {
  const a = (e.target as Element).closest?.('.tui a') as HTMLAnchorElement | null
  if (!a) return
  e.preventDefault()
  // file paths open on a plain click (in-app, nothing to misfire): HTML in the browser, the rest in Code
  const f = fileLink(a)
  if (f) void (HTML.test(f.path) ? call('fs:browse', f.pid, f.path) : openInCode(f.pid, f.path, f.line))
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
    { label: t('Open in Browser'), onClick: () => call('fs:browse', f.pid, f.path) },
    { label: t('Open in Code'), onClick: () => openInCode(f.pid, f.path, f.line) },
  ])
}, true)

/** Bare http(s) URLs become links (trailing punctuation stays text); main opens them in the browser. */
const URL_RE = /(https?:\/\/[^\s<>"'`]*[^\s<>"'`.,;:!?)\]])/g
const links = (text: string, key = ''): ReactNode[] =>
  text.split(URL_RE).map((p, i) => (i % 2 ? <a key={key + i} href={p} title={kbd(t('⌘-click to open'))}>{p}</a> : p))

/** Paths with a known source/text extension (optionally :line[:col]) become links to the file in Code. */
const FILE_RE = /(?<![\w/.@-])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:tsx?|jsx?|mjs|cjs|json|jsonl|mdx?|css|scss|html?|py|rb|go|rs|java|kt|swift|c|h|cpp|sh|ya?ml|toml|sql|txt|csv|env|xml|svg|lock)(?::\d+(?::\d+)?)?)(?![\w/])/g
const fileTitle = (p: string) => (HTML.test(p) ? t('Open in browser\nRight-click to open in Code') : t('Open in Code'))
const files = (text: string, key = ''): ReactNode[] =>
  text.split(FILE_RE).map((p, i) => (i % 2 ? <a key={key + i} data-file={p} title={fileTitle(p)}>{p}</a> : p))
/** URLs, then file paths in what's left. */
const rich = (text: string, key = ''): ReactNode[] => links(text, key).flatMap((n, i) => (typeof n === 'string' ? files(n, `${key}${i}f`) : n))

/** `code`, **bold** and [links](url) inside agent text, nothing fancier: the transcript is a terminal. */
const inline = (text: string): ReactNode[] =>
  text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^\s)]+\))/g).flatMap((p, i) => {
    if (p.startsWith('`') && p.endsWith('`')) return <code key={i}>{rich(p.slice(1, -1), `${i}-`)}</code>
    if (p.startsWith('**') && p.endsWith('**')) return <b key={i}>{rich(p.slice(2, -2), `${i}-`)}</b>
    const m = /^\[([^\]]+)\]\(([^\s)]+)\)$/.exec(p)
    // Codex cites files as [name](/abs/path:12)
    if (m) return /^https?:/.test(m[2]) ? <a key={i} href={m[2]} title={`${m[2]}\n${kbd(t('⌘-click to open'))}`}>{m[1]}</a> : <a key={i} data-file={m[2]} title={`${m[2]}\n${fileTitle(m[2])}`}>{m[1]}</a>
    return rich(p, `${i}-`)
  })

/** A plan's markdown, terminal-style: headings bold, bullets and `code`/**bold** inline. */
export const md = (text: string): ReactNode[] =>
  text.split('\n').map((l, i) => {
    const h = /^(#{1,6})\s+(.*)$/.exec(l)
    return <div key={i} className={h ? `h h${h[1].length}` : undefined}>{h ? inline(h[2]) : l.trim() ? inline(l) : '\u00a0'}</div>
  })

// memo: the composer re-renders its pane on every keystroke; the history only changes with its entries
const Transcript = memo(function Transcript({ pid, chatId, entries, busy, model }: { pid: string; chatId: string; entries: LogEntry[]; busy: boolean; model: ModelChoice }) {
  const ref = useRef<HTMLDivElement>(null)
  const first = entries.findIndex((e) => e.t !== 'switch') // model switches alone don't count as a conversation
  const stick = useRef(true)
  useLayoutEffect(() => {
    if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [entries.length, busy])

  const results = new Map<string, Extract<LogEntry, { t: 'tool_result' }>>()
  const answered = new Map<string, string>()
  const replies = new Map<string, Record<string, string> | null>()
  const plans = new Map<string, PlanReply>()
  for (const e of entries) {
    if (e.t === 'tool_result') results.set(e.id, e)
    if (e.t === 'permission_done') answered.set(e.reqId, e.decision)
    if (e.t === 'question_done') replies.set(e.reqId, e.answers)
    if (e.t === 'plan_done') plans.set(e.reqId, e.reply)
  }

  const out: ReactNode[] = []
  let ac = '' // lines take the color of the model whose turn they belong to
  let accountId = ''
  let asked = '' // the last thing the user sent, for a command to rerun in the terminal
  let run: { at: number; calls: ToolCall[] } | null = null // the tool run being folded; its calls array is filled in place before render
  entries.forEach((e, i) => {
    const k = i
    if (e.t === 'turn_start') (ac = `var(${acctColor(e.accountId)})`), (accountId = e.accountId)
    if (e.t === 'user') asked = e.text
    const at = ac ? { ['--ac' as any]: ac } : undefined
    switch (e.t) {
      case 'user':
        out.push(<div key={k} className="u">{e.images && <Thumbs names={e.images} />}{links(e.text)}</div>)
        break
      case 'turn_start':
        out.push(<div key={k} className="hd" style={{ ['--ac' as any]: `var(${acctColor(e.accountId)})` }}>● {modelLabel({ accountId: e.accountId, model: e.model, effort: '' })} <span>{acctName(e.accountId)}</span></div>)
        break
      case 'text': {
        // The CLI runs some commands (/permissions, /plugin…) only in its terminal UI: one click runs it there, same account and folder.
        const cmd = /^\/\S+ isn't available in this environment\.?$/.test(e.text.trim()) && asked.startsWith('/') ? terminalCmd(accountId, asked) : ''
        out.push(
          <div key={k} style={at}>
            <span className="bl">●</span> {inline(e.text)}
            {cmd && <div><button className="btn go fix" onClick={() => addPane(pid, 'shell', { cmd, name: asked.split(/\s/)[0] })}>{t('Run in terminal')}</button> <span className="res">{t('opens Claude Code in a shell pane')}</span></div>}
          </div>
        )
        break
      }
      case 'tool_start': {
        if (e.name === 'AskUserQuestion' || e.name === 'ExitPlanMode') break // shown as the question / plan itself
        const tc = { name: e.name, summary: e.summary, r: results.get(e.id) }
        if (EDITS.has(e.name)) out.push(<div key={k} style={at}><ToolLine {...tc} /></div>)
        // nothing rendered since this run's last call: it joins the run
        else if (run && run.at === out.length) run.calls.push(tc)
        else {
          run = { at: out.length + 1, calls: [tc] }
          out.push(<ToolRun key={k} style={at} calls={run.calls} />)
        }
        break
      }
      case 'permission':
        // an allowed call already shows as its tool line; only a refusal needs its own line
        if (answered.get(e.reqId) === 'deny') out.push(<div key={k} className="res">  ⎿  <span className="er">{t('Denied')}</span> {e.tool}({e.summary})</div>)
        else if (!answered.has(e.reqId))
          out.push(<Permission key={k} reqId={e.reqId} tool={e.tool} summary={e.summary} />)
        break
      case 'question': {
        if (!replies.has(e.reqId)) { out.push(<Questions key={k} reqId={e.reqId} questions={e.questions} />); break }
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
            <div className="pb">{md(e.plan)}</div>
            {r ? <div className="res">⎿  {'feedback' in r ? <>{t('Kept planning')}{r.feedback && <>: <b>{r.feedback}</b></>}</> : <>{t('Approved')}{r.model && <> · {t('implemented by')} <b>{modelLabel(r.model)}</b> · {acctName(r.model.accountId)}</>}</>}</div>
               : <PlanChoice reqId={e.reqId} chatId={chatId} />}
          </div>
        )
        break
      }
      case 'notice':
        out.push(<div key={k} className="res">{links(shown(e.text))}</div>)
        break
      case 'error': {
        // main appends "Update it with: <cmd>" when the CLI is too old; one click runs it in a shell pane
        const fix = /Update it with: (.+)$/m.exec(e.text)?.[1]
        out.push(
          <div key={k} className="er">
            ✗ {links(e.text)}
            {fix && <div><button className="btn go fix" onClick={() => addPane(pid, 'shell', { cmd: fix, name: 'Update CLI' })}>{t('Update now')}</button> <span className="res">{t('runs it in a shell pane, then send again')}</span></div>}
          </div>
        )
        break
      }
      case 'turn_end':
        out.push(<Fragment key={k} />)
        break
    }
  })

  return (
    <div className="tui" data-pid={pid} ref={ref} onScroll={(ev) => { const t = ev.currentTarget; stick.current = t.scrollHeight - t.scrollTop - t.clientHeight < 40 }}>
      {first < 0 && (
        <div className="empty">
          <span className="pet" style={{ color: `var(${acctColor(model.accountId)})` }}><AgentPet provider={acct(model.accountId)?.account.provider} /></span>
          <b>{hello()}</b>
          <span>{t('{model} is here and ready when you are.', { model: modelLabel(model) })}</span>
          <span className="keys"><span><kbd>/</kbd> {t('commands')}</span><span><kbd>↑</kbd> {t('past prompts')}</span><span><kbd>⇧Tab</kbd> {t('plan')}</span></span>
        </div>
      )}
      {out}
      {busy && <div className="spin"><i>✻</i> {t('Working…')} <Elapsed since={entries.findLast((e) => e.t === 'turn_start')?.ts} /> {t('(enter to steer · tab to queue · esc to interrupt)')}</div>}
    </div>
  )
})

const terminalCmd = (accountId: string, text: string) => {
  const dir = acct(accountId)?.account.configDir
  return envCmd(dir ? { CLAUDE_CONFIG_DIR: dir } : {}, `claude ${shq(text.trim(), isWin)}`, isWin)
}

type ToolCall = { name: string; summary: string; r?: Extract<LogEntry, { t: 'tool_result' }> }

function ToolLine({ name, summary, r }: ToolCall) {
  return (
    <>
      <span className="bl">●</span> {name}({files(summary)})
      {r && <>{'\n  '}<span className="res">⎿  <span className={r.ok ? '' : 'er'}>{r.summary || (r.ok ? t('done') : t('failed'))}</span></span></>}
    </>
  )
}

/** A run of lookups as one line, like the CLI; click for every call. The one still running shows under it. */
function ToolRun({ calls, style }: { calls: ToolCall[]; style?: object }) {
  const [open, setOpen] = useState(false)
  const failed = calls.filter((c) => c.r && !c.r.ok).length
  const live = calls.at(-1)!.r ? null : calls.at(-1)!
  return (
    <div style={style}>
      <button className="run" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="bl">●</span> {toolDigest(calls.map((c) => c.name))}{failed > 0 && <span className="er"> · {t('{n} failed', { n: failed })}</span>} <svg className="chev" viewBox="0 0 24 24" aria-hidden><path d="M9 6l6 6-6 6" /></svg>
      </button>
      {open ? calls.map((c, i) => <div key={i} className="runi"><ToolLine {...c} /></div>)
        : live && <div className="runi res">⎿  {live.name}({live.summary})</div>}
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

/** Claude's AskUserQuestion, one question at a time; typing your own answer is always an option. */
function Questions({ reqId, questions }: { reqId: string; questions: Question[] }) {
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
    box.current?.querySelector<HTMLElement>('.opt')?.focus()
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
    <div className="box ask" ref={box} onKeyDown={(e) => {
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
function PlanChoice({ reqId, chatId }: { reqId: string; chatId: string }) {
  const [feedback, setFeedback] = useState('')
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('.opt')?.focus()
  }, [])
  const reply = (r: PlanReply) => call('chats:plan', reqId, r)
  const cur = useApp((s) => s.chats[chatId]?.meta.model)
  // every model but this one, grouped by account; the effort carries over where the model has it
  const handOff = (el: Element) => menuAt(el, get().accounts.flatMap(({ account: a, models }) => [
    { heading: acctName(a.id) },
    ...models.filter((m) => !(a.id === cur?.accountId && m.id === cur?.model)).map((m) => ({
      icon: acctIcon(a.id),
      label: m.label,
      onClick: () => reply({ implement: true, model: { accountId: a.id, model: m.id, effort: cur && m.efforts.includes(cur.effort) ? cur.effort : m.efforts.includes('high') ? 'high' : m.efforts.at(-1) ?? 'medium' } }),
    })),
  ]))
  return (
    <div className="box ask" ref={box} onKeyDown={(e) => {
      arrows(e)
      if ((e.target as HTMLElement).tagName !== 'BUTTON') return
      if (e.key === '1') reply({ implement: true })
      if (e.key === '2') handOff(e.target as Element)
      if (e.key === '3') box.current?.querySelector<HTMLElement>('.other')?.focus()
    }}>
      <div className="q">{t('Ready to implement?')}</div>
      <button className="opt" onClick={() => reply({ implement: true })}>{t('1. Yes, implement')}</button>
      <button className="opt" onClick={(e) => handOff(e.currentTarget)}>{t('2. Yes, implement with…')} <span style={{ color: 'var(--faint)' }}>{t('(pick a model on any account)')}</span></button>
      <label className="orow">
        <input className="opt other" placeholder={t('3. No, keep planning. Tell Claude what to change…')} value={feedback} aria-label={t('What to change in the plan')}
          onChange={(e) => setFeedback(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && reply({ feedback: feedback.trim() })} />
      </label>
      <div className="hint">{t('↑↓ to move')} · {t('enter to choose')}</div>
    </div>
  )
}

function Permission({ reqId, tool, summary }: { reqId: string; tool: string; summary: string }) {
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    first.current?.focus()
  }, [])
  const answer = (d: 'allow' | 'always' | 'deny') => call('chats:permission', reqId, d)
  return (
    <div className="box" onKeyDown={(e) => { arrows(e); if (e.key === '1') answer('allow'); if (e.key === '2') answer('always'); if (e.key === '3' || e.key === 'Escape') answer('deny') }}>
      <div className="q">{tool}  <code>{summary}</code>{'\n'}{t('Do you want to proceed?')}</div>
      <button className="opt" ref={first} onClick={() => answer('allow')}>{t('1. Yes')}</button>
      <button className="opt" onClick={() => answer('always')}>{t('2. Yes, and don’t ask again for {tool} in this chat', { tool })}</button>
      <button className="opt" onClick={() => answer('deny')}>{t('3. No, tell it what to do instead  (esc)')}</button>
    </div>
  )
}

/** Pasted images; clicking one opens it in Preview. */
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

// Unsent drafts outlive the pane, so hopping to Code (which unmounts sessions) and back keeps them.

export function ChatPane({ pid, chatId, focused }: { pid: string; chatId: string; focused: boolean }) {
  const chat = useApp((s) => s.chats[chatId])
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
  const ta = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (focused) ta.current?.focus()
  }, [focused])
  const path = useApp((s) => s.projects.find((p) => p.id === s.chats[chatId]?.meta.projectId)?.path)
  // ↑/↓ walk this folder's past prompts; typing ends the walk. ctrl+r searches every prompt.
  const walk = useRef<Promise<{ list: string[]; i: number; draft: string }> | null>(null)
  // The draft as it was before the latest run of deletes; once it's erased it becomes ↑'s first stop.
  const peak = useRef('')
  const lost = useRef('')
  const [search, setSearch] = useState<{ q: string; i: number; list: string[] } | null>(null)
  // Each agent has its own commands; refetch when the chat moves to another account.
  const [cmds, setCmds] = useState<SlashCommand[]>([])
  const [pick, setPick] = useState(0)
  // Stop takes a moment to land; the button says so until the chat goes idle.
  const [stopping, setStopping] = useState(false)
  const busyNow = !!useApp((s) => s.chats[chatId]?.busy)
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
  useEffect(() => {
    setCmds([])
    if (accountId) call('chats:commands', chatId).then(setCmds)
  }, [chatId, accountId])

  if (!chat) return <div className="tui"><span className="res">{t('Loading…')}</span></div>
  const { meta, entries, busy } = chat
  const color = acctColor(meta.model.accountId)
  const submit = (t = text) => {
    if (!t.trim() && !imgs.length) return // an image alone is a message too
    remember(t, path)
    walk.current = null
    peak.current = lost.current = ''
    if (busy && !/^\/new\s*$/.test(t.trim())) steer(chatId, t, imgs)
    else send(chatId, t, imgs)
    setText('')
    setImgs([])
  }
  const queue = () => {
    remember(text, path)
    walk.current = null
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
  const setStage = (s: Stage) => s !== stage && call('chats:mode', chatId, s === 'build' ? meta.work ?? 'auto' : s)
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

  return (
    <>
      <Transcript pid={pid} chatId={chatId} entries={entries} busy={busy} model={meta.model} />
      <div className="comp" data-stage={stage} style={{ ['--ac' as any]: `var(${color})` }}>
        {search && (
          <div className="slash hist" role="listbox" aria-label={t('Past prompts')}>
            <input autoFocus value={search.q} placeholder={t('Search past prompts…')} aria-label={t('Search past prompts')}
              onChange={(e) => setSearch({ ...search, q: e.target.value, i: 0 })}
              onBlur={() => setSearch(null)}
              onKeyDown={(e) => {
                const older = e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'r')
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
        {chat.queue?.length ? (
          <ol className="queue" aria-label={t('Queued messages')}>
            {chat.queue.map((m, i) => <li key={i}><span>{m.text}</span>{m.imgs.length > 0 && <small>+{m.imgs.length} img</small>}<button title={t('Remove from queue')} onClick={() => unqueue(chatId, i)}>×</button></li>)}
          </ol>
        ) : null}
        {imgs.length > 0 && <Thumbs names={imgs} onRemove={(n) => setImgs((x) => x.filter((y) => y !== n))} />}
        {stage === 'plan' && <div className="stars" aria-hidden />}
        {!text && (
          // a placeholder can't carry a gradient, so an overlay stands in for it
          <div className="cph" aria-hidden>{PROMPT[stage]}</div>
        )}
        <textarea ref={ta} rows={1} value={text} aria-label={PROMPT[stage]}
          onChange={(e) => {
            const v = e.target.value
            if (v.length >= text.length) peak.current = v
            if (!v.trim() && peak.current.trim()) { lost.current = peak.current; peak.current = ''; walk.current = null }
            setText(v)
            setPick(0)
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type))
            if (!files.length) return
            e.preventDefault()
            for (const f of files) f.arrayBuffer().then((b) => call('chats:image', meta.projectId, new Uint8Array(b), f.type.slice(6))).then((n) => setImgs((x) => [...x, n]))
          }}
          onKeyDown={(e) => {
            if (e.ctrlKey && e.key === 'c' && busy) { e.preventDefault(); stop(); return }
            if (e.ctrlKey && e.key === 'r') { e.preventDefault(); setSearch({ q: '', i: 0, list: [] }); pastPrompts().then((list) => setSearch((s) => s && { ...s, list })); return }
            if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); setStage(STAGES[(STAGES.findIndex(([s]) => s === stage) + 1) % STAGES.length][0]); return }
            if (menu.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setPick((sel + (e.key === 'ArrowDown' ? 1 : menu.length - 1)) % menu.length); return }
            if (menu.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) { e.preventDefault(); choose(menu[sel], e.key === 'Enter'); return }
            if (e.key === 'Escape' && menu.length) { setText(''); return }
            if (e.key === 'Tab' && text.trim()) { e.preventDefault(); queue(); return }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
            if (e.key === 'Escape' && busy) stop()
            const caret = e.currentTarget.selectionStart
            if (!menu.length && !e.shiftKey && !e.altKey && !e.metaKey && e.currentTarget.selectionEnd === caret) {
              // only from the first / last line, so arrows still move through a multi-line draft
              if (e.key === 'ArrowUp' && !text.slice(0, caret).includes('\n')) { e.preventDefault(); recall(1) }
              if (e.key === 'ArrowDown' && walk.current && !text.slice(caret).includes('\n')) { e.preventDefault(); recall(-1) }
            }
          }} />
        <div className="crow">
          <button className="agent" onClick={(e) => popAt(e.currentTarget, <ModelPicker value={meta.model} onPick={(m) => { rememberModel(m); setChatModel(pid, chatId, m) }} work={meta.work ?? (stage === 'build' ? meta.mode : 'auto')} onWork={(m) => call('chats:work', chatId, m)} />)}>
            <span className="ag">{acctLogo(meta.model.accountId)}</span>
            <span className="agt"><b>{acctName(meta.model.accountId)}</b><small>{modelLabel(meta.model)} · {effortLabel(meta.model.effort).toLowerCase()}</small></span>
            <span style={{ color: 'var(--faint)' }}>⌄</span>
          </button>
          <span className="vr" />
          <ModeSwitch stage={stage} onPick={setStage} />
          <span className="grow" />
          {busy
            ? <button className={`interrupt${stopping ? ' stopping' : ''}`} onClick={stop} disabled={stopping} title={t('Stop (esc or ⌃C)')}>
                <svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4" /></svg>
                {stopping ? t('interrupting…') : <span><b>esc</b> {t('to interrupt')}</span>}
              </button>
            : <button className="sendb" onClick={() => submit()} aria-label={t('Send')}><svg className="g" viewBox="0 0 24 24" aria-hidden><path d="M12 19V5M6 11l6-6 6 6" /></svg></button>}
        </div>
      </div>
    </>
  )
}
