import { useEffect, useState, type ReactNode, type RefObject } from 'react'
import { useApp, acct, acctLogo, modelLabel, defaultModel, effortLabel, shown, toast } from '../state/store'
import { askMeetings, loadChat, openMeeting } from '../state/actions'
import { menuAt, noAutocorrect, popAt } from '../ui'
import { call } from '../api'
import { ModelPicker } from '../panes/ModelPicker'
import { ChatPane } from '../panes/ChatPane'
import { tint } from './Calendar'
import { stored, keep, MODEL_KEY } from './Meetings'
import type { ChatMeta, MeetingHit, ModelChoice } from '../../shared/types'
import { t } from '../../shared/i18n'

/** Which meetings an Ask reads: `all` = every one, the new ones too; else the ids listed (maybe none). */
export type Scope = { name: string; ids: string[]; all?: true }
export const allMeetings = (): Scope => ({ name: t('All meetings'), ids: [], all: true })

const Icon = ({ d }: { d: string }) => <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const ASK = 'M5 5.5h14a1.5 1.5 0 011.5 1.5v8.5A1.5 1.5 0 0119 17h-7l-4.5 3.5V17H5a1.5 1.5 0 01-1.5-1.5V7A1.5 1.5 0 015 5.5z'
export const AskIcon = () => <Icon d={ASK} />

/** All, the last 7 days, a label, or what's searched. */
function pickScope(el: Element, cur: Scope, onPick: (s: Scope) => void, search?: { q: string; hits: MeetingHit[] }) {
  const list = useApp.getState().meetings
  const week = Date.now() - 7 * 86_400_000
  const labels = [...new Set(list.flatMap((m) => (m.label ? [m.label] : [])))].map((l) => ({ l, ids: list.filter((m) => m.label === l).map((m) => m.id) })).sort((a, b) => b.ids.length - a.ids.length)
  const item = (s: Scope, n: number, icon?: ReactNode) => ({ icon: icon ?? (s.name === cur.name ? <Icon d="M5 12.5l4.5 4.5L19 7.5" /> : ''), label: <>{s.name}<small className="mcount">{n}</small></>, onClick: () => onPick(s) })
  menuAt(el, [
    item(allMeetings(), list.length),
    item({ name: t('Last 7 days'), ids: list.filter((m) => m.startedAt >= week).map((m) => m.id) }, list.filter((m) => m.startedAt >= week).length),
    ...(labels.length ? [{ sep: true }] : []),
    ...labels.map(({ l, ids }) => item({ name: shown(l), ids }, ids.length, <i className="msw" style={tint(l)} />)),
    ...(search?.hits.length ? [{ sep: true }, item({ name: `“${search.q.trim()}”`, ids: search.hits.map((h) => h.id) }, search.hits.length, <Icon d="M11 4.5a6.5 6.5 0 110 13 6.5 6.5 0 010-13zM16 16l4.5 4.5" />)] : []),
  ])
}

/** The box at the top of Meetings' home: a question, the meetings it's about, and the agent that answers. */
function AskBox({ scope, setScope, search, inputRef }: { scope: Scope; setScope: (s: Scope) => void; search?: { q: string; hits: MeetingHit[] }; inputRef: RefObject<HTMLTextAreaElement | null> }) {
  const meetings = useApp((s) => s.meetings)
  const ids = scope.ids.filter((id) => meetings.some((m) => m.id === id)) // a deleted meeting drops out of the scope
  const next = useApp((s) => s.cal?.events.find((e) => e.end > Date.now()))
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [model, setModel] = useState<ModelChoice | null>(() => {
    const k = stored<ModelChoice>(MODEL_KEY)
    return k && acct(k.accountId) ? k : defaultModel()
  })
  const go = async (q = text) => {
    if (!q.trim() || busy) return
    if (!model) return toast(t('Pick an agent first.'))
    setBusy(true)
    const ok = await askMeetings(ids, scope.name, model, q.trim(), scope.all)
    setBusy(false)
    if (ok) setText('')
  }
  const starters = [t('What did we decide this week?'), t('Which of my action items are still open?'), ...(next ? [t('Prep me for “{name}”', { name: next.title })] : [])]
  return (
    <div className="maskbox">
      <textarea {...noAutocorrect} ref={inputRef} rows={2} value={text} placeholder={t('Ask about your meetings…')} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void go() } }} />
      {!text && (
        <div className="masugs">
          {starters.map((s) => <button key={s} className="masug" onClick={() => void go(s)}>{s}</button>)}
        </div>
      )}
      <div className="matools">
        <button className="mascope" style={tint(ids.length ? scope.name : undefined)} title={t('Which meetings the agent reads')} onClick={(e) => pickScope(e.currentTarget, scope, setScope, search)}>
          <b>{scope.name}</b>{ids.length > 0 && <small>{t('{n} meetings', { n: ids.length })}</small>}<Icon d="M6 9l6 6 6-6" />
        </button>
        <span className="grow" />
        <button className="agent" title={t('The agent that answers')} onClick={(e) => popAt(e.currentTarget, <ModelPicker latest readOnly value={model} onPick={(x) => { setModel(x); keep(MODEL_KEY, x) }} />)}>
          <span className="ag">{model && acctLogo(model.accountId)}</span>
          <span className="agt"><small>{model ? `${modelLabel(model)} · ${effortLabel(model.effort).toLowerCase()}` : t('Pick an agent')}</small></span>
          <Icon d="M6 9l6 6 6-6" />
        </button>
        <button className="masend" disabled={!text.trim() || busy} title={t('Ask')} aria-label={t('Ask')} onClick={() => void go()}><Icon d="M12 19V5M6 11l6-6 6 6" /></button>
      </div>
    </div>
  )
}

/** Questions asked before, newest first, to pick one up again. */
function Earlier({ open }: { open?: string }) {
  const [asks, setAsks] = useState<ChatMeta[]>([])
  const n = useApp((s) => Object.keys(s.chats).length) // a new one was asked
  useEffect(() => void call('meetings:asks').then(setAsks).catch(() => {}), [n])
  if (!asks.length) return null
  return (
    <div className="mearlier">
      <div className="sh">{t('Earlier')}</div>
      {asks.slice(0, 5).map((c) => (
        <button key={c.id} className="sess" aria-current={c.id === open} onClick={() => openMeeting(null, c.id)}>
          <AskIcon />
          <span className="nm">{shown(c.title)}</span>
          {c.meetingsAsk!.ids.length > 0 && <span className="chip" style={tint(c.meetingsAsk!.scope)}>{c.meetingsAsk!.scope}</span>}
        </button>
      ))}
    </div>
  )
}

/** Meetings' home: Ask across meetings above `children` (Coming up, or the welcome), the chat asked beside them. */
export function Home({ scope, setScope, search, inputRef, children }: { scope: Scope; setScope: (s: Scope) => void; search?: { q: string; hits: MeetingHit[] }; inputRef: RefObject<HTMLTextAreaElement | null>; children: ReactNode }) {
  const chatId = useApp((s) => s.meetSel.chatId)
  const chat = useApp((s) => (chatId ? s.chats[chatId] : undefined))
  const any = useApp((s) => s.meetings.length > 0)
  useEffect(() => void (chatId && loadChat(chatId)), [chatId])
  return (
    <div className={`mhome${chat ? ' chat' : ''}`}>
      <div className="mhl">
        {any && (
          <div className="mask">
            <AskBox scope={scope} setScope={setScope} search={search} inputRef={inputRef} />
            <Earlier open={chatId} />
          </div>
        )}
        {children}
      </div>
      {chat && (
        <div className="mhside">
          <section className="pane focus wrun">
            <header className="ph">
              <button className="pa" title={t('Close the chat')} aria-label={t('Close the chat')} onClick={() => openMeeting(null)}><Icon d="M18 6L6 18M6 6l12 12" /></button>
              <b>{shown(chat.meta.title)}</b>
              <span className="pmeta">{chat.meta.meetingsAsk?.scope ?? ''} · {modelLabel(chat.meta.model)}</span>
            </header>
            <ChatPane pid={chat.meta.projectId} chatId={chatId!} focused />
          </section>
        </div>
      )}
    </div>
  )
}
