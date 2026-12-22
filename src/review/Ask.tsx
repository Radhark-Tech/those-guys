import { hot } from '../shortcuts'
import { useQuestionDrafts } from '../AsyncQuestion'
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useApp, get, useVisible, acctLogo, modelLabel, effortLabel, shown, lowest, toast, ago } from '../state/store'
import { loadChat, send, steer, keepInSessions, finishChat, revealChat, setChatModel } from '../state/actions'
import { Transcript } from '../panes/ChatPane'
import { ModelPicker } from '../panes/ModelPicker'
import { noAutocorrect, popAt } from '../ui'
import { call, errText, kbd } from '../api'
import { stored, keep } from '../meetings/Meetings'
import { askText, citedLine, findFile, type DiffFile, type Quote } from './diff'
import { QUICK, type ModelChoice, type PrDetail, type ReviewState } from '../../shared/types'
import { t } from '../../shared/i18n'

const Ic = ({ d }: { d: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const OUT = 'M15 3h6v6M10 14L21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'
const CHAT = 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z'
const CODE = 'M8 6l-6 6 6 6M16 6l6 6-6 6'
const DOC = 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5'
const X = 'M6 6l12 12M18 6L6 18'
const CHECK = 'M5 12.5l4.5 4.5L19 7.5'
const SIZE_KEY = 'tg.askSize'
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const label = (q: Quote) => `${q.path.slice(q.path.lastIndexOf('/') + 1)} ${q.from}${q.to > q.from ? `–${q.to}` : ''}`

/** The diff lines selected on screen (one file's, new side), as a quote; none when the selection is anything else. */
export function selectedQuote(): Quote | undefined {
  const s = getSelection()
  if (!s || s.isCollapsed || !s.rangeCount) return
  const r = s.getRangeAt(0)
  const row = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest('tr')
  const a = row(r.startContainer)
  const b = row(r.endContainer)
  const card = a?.closest<HTMLElement>('.dcard[data-path]')
  if (!a || !b || !card || b.closest('.dcard') !== card) return
  const rows = [...card.querySelectorAll<HTMLTableRowElement>('tr[data-ln], tr[data-old]')]
  const picked = rows.slice(rows.indexOf(a), rows.indexOf(b) + 1).slice(0, 80)
  const nums = picked.map((x) => Number(x.dataset.ln)).filter(Boolean)
  if (rows.indexOf(a) < 0 || !nums.length) return // ponytail: removed lines alone (old side only) aren't quoted
  const text = picked.map((x) => (x.querySelector('.sg')?.textContent || ' ') + (x.querySelector('.cd')?.textContent ?? '')).join('\n')
  return { path: card.dataset.path!, from: Math.min(...nums), to: Math.max(...nums), text }
}

/**
 * Ask about the PR: a button at the bottom right of the PR (not on Test, which has its chat) that opens a small chat over
 * it, knowing the whole PR unless lines are quoted. One chat per PR at a time; it's a session of the PR's project from its
 * first message, so Open in Sessions just goes there (out of read only, into Build), and × marks it done. ⌘J opens and
 * hides it, with the selected diff lines when there are some.
 */
export function Ask({ repo, n, d, st, files, model, tab, open, setOpen, quote, setQuote, go, comment }: {
  repo: string; n: number; d: PrDetail; st: ReviewState; files: DiffFile[]; model: ModelChoice | null; tab: string
  open: boolean; setOpen: (on: boolean) => void; quote?: Quote; setQuote: (q?: Quote) => void
  go: (path: string, line?: number) => void; comment: (path: string, line: number, body: string) => void
}) {
  const [asks, setAsks] = useState(st.asks ?? [])
  const [peek, setPeek] = useState<string | null>(null) // a done one from Earlier, looked at again
  const last = asks.at(-1)
  const lastChat = useApp((s) => (last ? s.chats[last] : undefined))
  const live = lastChat && !lastChat.meta.done ? lastChat : undefined
  const id = peek ?? (live ? last! : null)
  const chat = useApp((s) => (id ? s.chats[id] : undefined))
  const chats = useApp((s) => s.chats)
  const [pick, setPick] = useState<ModelChoice | null>(null)
  const m = chat?.meta.model ?? pick ?? (model && lowest(model))
  const busy = !!live?.busy
  // Earlier chats can be opened while the current chat still has a draft.
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draftKey = id ?? `new:${repo}#${n}`
  const text = drafts[draftKey] ?? ''
  const setText = useCallback((value: React.SetStateAction<string>) => {
    setDrafts((d) => ({ ...d, [draftKey]: typeof value === 'function' ? value(d[draftKey] ?? '') : value }))
  }, [draftKey])
  useQuestionDrafts(chat?.entries, setText)
  const [sending, setSending] = useState(false)
  const ta = useRef<HTMLTextAreaElement>(null)
  const card = useRef<HTMLElement>(null)
  const [size, setSize] = useState(() => stored<{ w: number; h: number }>(SIZE_KEY) ?? { w: 420, h: 600 })
  const [sel, setSel] = useState<{ q: Quote; x: number; y: number } | null>(null)
  const visible = useVisible()
  const shut = tab === 'test' || !visible // or Review kept behind another view: ⌘J is theirs

  useEffect(() => void (last && loadChat(last)), [last])
  useEffect(() => void (open && asks.forEach(loadChat)), [open]) // the Earlier list
  useEffect(() => void (open && ta.current?.focus()), [open, quote])
  // an answer that lands while the card is hidden shows on the button
  const [unread, setUnread] = useState(false)
  const was = useRef(busy)
  useEffect(() => {
    if (was.current && !busy && !open) setUnread(true)
    was.current = busy
  }, [busy])
  useEffect(() => void (open && setUnread(false)), [open])

  const openNow = useRef(open)
  openNow.current = open
  useEffect(() => {
    if (shut) return
    const key = (e: KeyboardEvent) => {
      if (!hot(e, 'ask')) return
      e.preventDefault()
      const q = selectedQuote()
      if (q) return (setQuote(q), setOpen(true))
      setOpen(!openNow.current)
    }
    // diff lines picked with the mouse: a small Ask over them
    const up = (e: MouseEvent) => requestAnimationFrame(() => {
      const q = selectedQuote()
      const r = q && getSelection()!.getRangeAt(0).getBoundingClientRect()
      // where the mouse let go (a long line's selection runs far right), else under the selection
      setSel(q && r ? { q, x: Math.min(e.clientX ? e.clientX + 8 : r.right, innerWidth - 110), y: (e.clientY || r.bottom) + 10 } : null)
    })
    const clear = () => getSelection()?.isCollapsed && setSel(null)
    const scrolled = () => setSel(null)
    addEventListener('keydown', key)
    document.addEventListener('mouseup', up)
    document.addEventListener('selectionchange', clear)
    addEventListener('scroll', scrolled, true)
    return () => {
      removeEventListener('keydown', key)
      document.removeEventListener('mouseup', up)
      document.removeEventListener('selectionchange', clear)
      removeEventListener('scroll', scrolled, true)
    }
  }, [shut])

  // the answer's file links: a file of the PR shows in Review (cancelling the Code view the transcript would open)
  const cwd = chat?.meta.cwd ?? ''
  useEffect(() => {
    const el = card.current
    if (!el) return
    const on = (e: Event) => {
      const f = (e as CustomEvent<{ path: string; line?: number }>).detail
      const rel = cwd && f.path.startsWith(`${cwd}/`) ? f.path.slice(cwd.length + 1) : f.path
      if (!findFile(files, rel)) return
      e.preventDefault()
      go(rel, f.line)
    }
    el.addEventListener('tg-file', on)
    return () => el.removeEventListener('tg-file', on)
  }, [open, cwd, files, go])

  const submit = async (q = text) => {
    const body = q.trim()
    if (!body || sending) return
    if (!m) return toast(t('Pick an agent first.'))
    setSending(true)
    try {
      let to = id
      if (!to) {
        const meta = await call('prs:ask', repo, n, m)
        await keepInSessions(meta)
        to = meta.id
        setAsks((a) => [...a, meta.id])
      } else if (get().chats[to]?.meta.done) {
        await keepInSessions(get().chats[to].meta) // its session was closed in the sidebar
        const back = to
        setAsks((a) => [...a.filter((x) => x !== back), back]) // picked up again: it's the PR's open chat now
      }
      setPeek(null)
      const msg = askText(body, quote)
      if (get().chats[to]?.busy) steer(to, msg, [])
      else send(to, msg)
      setText('')
      setQuote(undefined)
    } catch (e) {
      toast(errText(e))
    } finally {
      setSending(false)
    }
  }
  const done = async () => {
    setOpen(false)
    setPeek(null)
    if (!chat || chat.meta.done) return
    await finishChat(chat.meta.id)
    toast(t('Chat marked done'))
  }
  const toSessions = async () => {
    if (!chat) return
    // leaving Review for Sessions takes it out of read only, into its Build mode
    if (chat.meta.mode === 'review') await call('chats:mode', chat.meta.id, chat.meta.work ?? 'auto')
    await keepInSessions(chat.meta)
    setOpen(false)
    void revealChat(chat.meta.projectId, chat.meta.id)
  }
  const pickModel = (x: ModelChoice) => (chat ? setChatModel(chat.meta.projectId, chat.meta.id, x) : setPick(x))
  const resize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    const from = { x: e.clientX, y: e.clientY, ...size }
    let to = size
    el.setPointerCapture(e.pointerId)
    el.onpointermove = (p) => setSize((to = { w: clamp(from.w + from.x - p.clientX, 340, innerWidth - 160), h: clamp(from.h + from.y - p.clientY, 320, innerHeight - 120) }))
    el.onpointerup = () => ((el.onpointermove = el.onpointerup = null), keep(SIZE_KEY, to))
  }

  if (shut) return null
  const logo = m && <span className="lg">{acctLogo(m.accountId)}</span>
  const picked = sel && (
    <button className="raskq" style={{ left: sel.x, top: sel.y }} onMouseDown={(e) => e.preventDefault()} onClick={() => (setQuote(sel.q), setOpen(true), setSel(null))}>
      {logo}{t('Ask')}<kbd>{kbd('⌘J')}</kbd>
    </button>
  )
  if (!open)
    return (
      <>
        {picked}
        <button className="rfab" title={m ? `${modelLabel(m)} · ${effortLabel(m.effort).toLowerCase()}` : undefined} onClick={() => setOpen(true)}>
          <span className={`rfl${busy ? ' busy' : ''}`}>{logo}{unread && <i />}</span>
          <span className="rft">{busy ? t('Answering…') : unread ? t('New answer') : live ? shown(live.meta.title) : t('Ask about #{n}', { n })}</span>
          <kbd>{kbd('⌘J')}</kbd>
        </button>
      </>
    )

  const talked = !!chat?.entries.some((e) => e.t === 'user')
  // the last answer, when it cites a line of the diff: it can go on that line as a review comment
  const after = chat ? chat.entries.findLastIndex((e) => e.t === 'user') : -1
  const answer = chat && !chat.busy ? chat.entries.slice(after + 1).flatMap((e) => (e.t === 'text' ? [e.text] : [])).join('\n\n') : ''
  const cite = answer ? citedLine(answer, files, cwd) : null
  const earlier = asks.filter((x) => x !== id).map((x) => chats[x]).filter((c) => c?.entries.some((e) => e.t === 'user')).reverse()
  const context = [
    t('all of #{n}', { n }), t('description'), t('diff ({n} files)', { n: files.length }), st.guide && t('guide'),
    d.checkout ? t('checkout at {sha}', { sha: d.checkoutSha?.slice(0, 7) ?? '?' }) : d.projectId ? t('no checkout yet') : t('no checkout: {repo} isn’t open here', { repo }),
  ].filter(Boolean).join(' · ')
  return (
    <>
    {picked}
    <section ref={card} className="rask" style={{ width: size.w, height: `min(${size.h}px, calc(100% - 32px))` }} aria-label={t('Ask about #{n}', { n })}>
      <div className="rsz" title={t('Drag to resize')} onPointerDown={resize} />
      <header>
        {logo}
        <b>{chat ? shown(chat.meta.title) : t('Ask about #{n}', { n })}</b>
        {chat && <button className="qlink" onClick={toSessions}><Ic d={OUT} />{chat.meta.projectId === QUICK ? t('Open in Desk') : t('Open in Sessions')}</button>}
        <button className="pa" title={kbd(t('Hide (⌘J). It keeps working.'))} aria-label={t('Hide')} onClick={() => setOpen(false)}><Ic d="M5 12h14" /></button>
        <button className="pa" title={chat && !chat.meta.done ? t('Done: stops it and keeps it with the done sessions') : t('Close')} aria-label={t('Close')} onClick={done}><Ic d={X} /></button>
      </header>
      <div className="raskctx" title={context}><Ic d={DOC} /><b>{t('Context')}</b><span>{context}</span></div>
      {chat && talked ? (
        <Transcript pid={chat.meta.projectId} chatId={chat.meta.id} entries={chat.entries} busy={chat.busy} model={chat.meta.model} />
      ) : (
        <div className="raskempty">
          <p>{t('Ask anything about this PR. It reads the description, the diff, the guide and the code, and changes nothing.')}</p>
          {[t('What’s the riskiest part of this PR?'), t('Explain this PR in plain words'), t('What should I test by hand?')].map((s) => (
            <button key={s} className="sug" disabled={sending} onClick={() => submit(s)}>{s}</button>
          ))}
          {earlier.length > 0 && (
            <div className="earlier">
              <h6>{t('Earlier about #{n}', { n })}</h6>
              {earlier.map((c) => (
                <button key={c.meta.id} className="erow" onClick={() => setPeek(c.meta.id)}>
                  {c.meta.done ? <Ic d={CHECK} /> : <span className="led on" style={{ ['--sc' as any]: 'var(--ok)' }} />}
                  <span>{shown(c.meta.title)}</span><small>{ago(c.entries.at(-1)?.ts ?? 0)}</small>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {cite && (
        <div className="raskact">
          <button className="btn sm" title={t('A pending comment on that line, sent with your review; edit it there')} onClick={() => comment(cite.path, cite.line, answer)}>
            <Ic d={CHAT} />{t('Add as review comment on {at}', { at: `${cite.path.slice(cite.path.lastIndexOf('/') + 1)}:${cite.line}` })}
          </button>
        </div>
      )}
      <div className="raskin">
        {quote && (
          <div className="raskqt">
            <span className="qchip" title={quote.text}><Ic d={CODE} /><b>{label(quote)}</b><button aria-label={t('Ask about the whole PR')} title={t('Ask about the whole PR')} onClick={() => setQuote(undefined)}><Ic d={X} /></button></span>
          </div>
        )}
        <textarea {...noAutocorrect} ref={ta} rows={2} value={text} placeholder={chat ? t('Reply…') : t('Ask about #{n}…', { n })} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) (e.preventDefault(), void submit())
            else if (e.key === 'Escape') (e.preventDefault(), setOpen(false))
          }} />
        <div className="raskt">
          <span className="grow" />
          <button className="qchip" title={t('The agent that answers')} onClick={(e) => popAt(e.currentTarget, <ModelPicker latest exclude={['antigravity']} value={m} onPick={pickModel} />)}>
            {logo}<b>{m ? modelLabel(m) : t('Pick an agent')}</b>{m && <span>· {effortLabel(m.effort).toLowerCase()}</span>}<Ic d="M6 9l6 6 6-6" />
          </button>
          {busy && !text.trim()
            ? <button className="rsend stop" title={t('Stop')} aria-label={t('Stop')} onClick={() => call('chats:interrupt', live!.meta.id)}><i /></button>
            : <button className="rsend" aria-label={t('Send')} disabled={!text.trim() || sending} onClick={() => void submit()}><Ic d="M12 19V5M5 12l7-7 7 7" /></button>}
        </div>
      </div>
    </section>
    </>
  )
}
