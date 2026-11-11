import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp, get, set, toast, modelLabel, shown, defaultModel, acctLogo, acctName, autoModel, effortLabel } from '../state/store'
import { moveChat, newDeskChat, refreshMeetings, refreshTasks, send } from '../state/actions'
import { QuickList } from '../chrome/Chrome'
import { ArtifactsView } from '../chrome/Artifacts'
import { ChatPane, Thumbs } from '../panes/ChatPane'
import { ModelPicker } from '../panes/ModelPicker'
import { useDictation } from '../panes/Dictate'
import { call, errText } from '../api'
import { useDeskAuto } from '../chrome/Onboarding'
import { keepFor } from '../workflows/kept'
import { closePop, menuAt, popAt, type MenuItem } from '../ui'
import { QUICK, type ModelChoice, type Task } from '../../shared/types'
import { dateLocale, t } from '../../shared/i18n'

/** Desk: chats with no project. The list, and the chat open beside it or, with none, a place to start one. */
export function DeskView() {
  const sel = useApp((s) => s.quickSel)
  const open = useApp((s) => !!(s.quickSel && s.chats[s.quickSel]))
  const arts = useApp((s) => s.deskArts)
  return (
    <div className="view sessions desk">
      <QuickList />
      {arts ? <ArtifactsView pid={QUICK} /> : sel && open ? <DeskChat chatId={sel} /> : <DeskHome />}
    </div>
  )
}

const G = ({ d }: { d: string }) => <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const FOLDER = 'M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z'
const LOOP = 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3'
const MIC = 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3M5 11a7 7 0 0 0 14 0M12 18v3'
const TASK = 'M4 7h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4zM14 7v12'
const SEARCH = 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4'
const CLIP = 'M21 11.5l-8.6 8.6a5 5 0 0 1-7-7l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4L15.5 7.6'
const SEND = 'M22 2L11 13M22 2l-7 20-4-9-9-4z'
const BRANCH = 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6M18 9a9 9 0 0 1-9 9'
const PLUS = 'M12 5v14M5 12h14'
const UP = 'M12 19V5M5 12l7-7 7 7'

/** Something brought into a new chat: a meeting's or a project's folder it may read, or a ticket's text. */
type Att = { key: string; label: string; dir?: string; text: string }
const quoted = (ps: string[]) => ps.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' ')

/** Nothing open: one box to start a chat (its agent, + to bring something in, files, the mic), and four ways in. */
function DeskHome() {
  const meetings = useApp((s) => s.meetings)
  const tasks = useApp((s) => s.tasks)
  const projects = useApp((s) => s.projects)
  const [text, setText] = useState('')
  const [imgs, setImgs] = useState<string[]>([])
  const [atts, setAtts] = useState<Att[]>([])
  const accounts = useApp((s) => s.accounts)
  const limits = useApp((s) => s.limits)
  const autoOn = useDeskAuto()
  // null: Auto (the most capable agent with the most room today); a model once picked by hand
  const [picked, setPicked] = useState<ModelChoice | null>(() => (autoOn ? null : defaultModel()))
  const auto = useMemo(() => autoModel(), [accounts, limits])
  const model = picked ?? auto?.model ?? null
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => void (meetings.length || refreshMeetings(), tasks || refreshTasks().catch(() => {})), [])
  const put = (v: string) => (setText(v), requestAnimationFrame(() => box.current?.focus()))
  const add = (a: Att) => (setAtts((x) => [...x.filter((y) => y.key !== a.key), a]), box.current?.focus())
  const go = async (said = text) => {
    const v = said.trim()
    if ((!v && !imgs.length) || !model) return
    const dirs = atts.flatMap((a) => (a.dir ? [a.dir] : []))
    const id = await newDeskChat('', model, dirs)
    if (!id) return
    send(id, [...atts.map((a) => a.text), v].filter(Boolean).join('\n\n'), imgs)
    setText(''), setImgs([]), setAtts([])
  }
  const dict = useDictation(text, setText, (s) => void go(s), QUICK)
  // files: images go along as pictures, anything else is copied into Desk's folder and named in the text
  const addFiles = async (files: File[]) => {
    const paths: string[] = []
    for (const f of files) {
      if (f.size > 50 * 1024 * 1024) { toast(t('{name} is over 50 MB; copy it into the project instead.', { name: f.name })); continue }
      const bytes = new Uint8Array(await f.arrayBuffer())
      if (/^image\/(png|jpeg|gif|webp)$/.test(f.type)) { const n = await call('chats:image', QUICK, bytes, f.type.slice(6)); setImgs((x) => [...x, n]) }
      else paths.push(await call('chats:file', QUICK, f.name, bytes))
    }
    if (paths.length) setText((x) => `${x}${x && !/\s$/.test(x) ? ' ' : ''}${quoted(paths)} `)
    box.current?.focus()
  }
  const browse = async () => {
    const r = await call('chats:pick', QUICK).catch((err) => (toast(errText(err)), null))
    if (!r) return
    r.big.forEach((name) => toast(t('{name} is over 50 MB; copy it into the project instead.', { name })))
    setImgs((x) => [...x, ...r.images])
    if (r.paths.length) setText((x) => `${x}${x && !/\s$/.test(x) ? ' ' : ''}${quoted(r.paths)} `)
    box.current?.focus()
  }
  const recent = [...meetings].sort((a, b) => b.startedAt - a.startedAt).slice(0, 8)
  const meeting = (m: (typeof meetings)[number]) => {
    const day = new Date(m.startedAt).toLocaleDateString(dateLocale())
    const dir = `~/those-guys/meetings/${m.id}`
    add({ key: `m:${m.id}`, label: `${shown(m.title)} · ${day}`, dir, text: `About the meeting "${shown(m.title)}" (${day}), recorded in ${dir}: its transcript.md, notes.md and summary.md.` })
  }
  const task = (x: Task) => add({ key: `t:${x.key}`, label: x.ref ? `${x.ref} ${x.text}` : x.text, text: [x.ref ? `The ticket ${x.ref}: ${x.text}` : `The task: ${x.text}`, x.url, [x.owner && `Owner: ${x.owner}`, x.due && `Due: ${x.due}`, x.status && `Status: ${x.status}`].filter(Boolean).join(' · ')].filter(Boolean).join('\n') })
  const open = (tasks ?? []).filter((x) => !x.done && !x.gone).slice(0, 12)
  const live = projects.filter((p) => !p.closed)
  const plus = (el: Element) => menuAt(el, [
    { heading: t('Bring in') },
    { icon: <G d={MIC} />, label: t('A meeting'), disabled: !recent.length, onClick: (): MenuItem[] => [{ heading: t('Recent meetings') }, ...recent.map((m) => ({ label: shown(m.title), onClick: () => meeting(m) }))] },
    { icon: <G d={TASK} />, label: t('A task or ticket'), onClick: (): MenuItem[] => [{ heading: t('Your open tasks') }, ...open.map((x) => ({ label: x.ref ? `${x.ref} · ${x.text}` : x.text, onClick: () => task(x) })), ...(open.length ? [] : [{ label: tasks ? t('No open tasks') : t('Loading…'), disabled: true }]), { sep: true }, { label: t('All tasks…'), onClick: () => set({ view: 'tasks' }) }] },
    { icon: <G d={FOLDER} />, label: t('A project to read'), disabled: !live.length, onClick: (): MenuItem[] => [{ heading: t('It can read it, not change it') }, ...live.map((p) => ({ icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />, label: p.name, onClick: () => add({ key: `p:${p.id}`, label: p.name, dir: p.path, text: `The project ${p.name} is in ${p.path}: read what you need there; don't change it.` }) }))] },
    { icon: <G d={CLIP} />, label: t('Files or images…'), onClick: () => void browse() },
    { sep: true },
    { icon: <G d={LOOP} />, label: t('A loop to make'), onClick: () => put(t('Make a loop: ')) },
  ])
  const kinds: [string, string, string, () => void][] = [
    [MIC, t('Ask about a meeting'), t('Decisions, who said what, follow-ups'), () => (recent[0] && meeting(recent[0]), put(t('What did we decide, and what did I promise?')))],
    [TASK, t('Pick up a task'), t('From Tasks, Jira or Linear'), () => (open[0] ? (task(open[0]), put(t('Help me get this done.'))) : set({ view: 'tasks' }))],
    [LOOP, t('Make a loop'), t('Describe it, get a loop to create'), () => put(t('Make a loop: '))],
    [SEARCH, t('Research'), t('Searches the web, with sources'), () => put(t('Research this on the web and cite your sources: '))],
  ]
  return (
    <div className="deskhome" onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()} onDrop={(e) => e.dataTransfer.files.length && (e.preventDefault(), void addFiles([...e.dataTransfer.files]))}>
      <h2>{t('What’s on your mind?')}</h2>
      <p>{t('A chat with no project. Bring in a meeting, a task or a project when you need it.')}</p>
      <div className="deskask">
        {atts.length > 0 && <div className="deskatts">{atts.map((a) => <span key={a.key} className="deskatt" title={a.dir ?? a.text}><G d={a.key[0] === 'm' ? MIC : a.key[0] === 't' ? TASK : FOLDER} /><b>{a.label}</b><button aria-label={t('Remove')} onClick={() => setAtts((x) => x.filter((y) => y.key !== a.key))}>×</button></span>)}</div>}
        {imgs.length > 0 && <Thumbs names={imgs} onRemove={(n) => setImgs((x) => x.filter((y) => y !== n))} />}
        <textarea ref={box} autoFocus rows={3} value={text} readOnly={dict.live} placeholder={t('Ask anything, or + to bring in a meeting, a task or a project…')} onChange={(e) => setText(e.target.value)} onKeyUp={dict.onKeyUp}
          onPaste={(e) => e.clipboardData.files.length && (e.preventDefault(), void addFiles([...e.clipboardData.files]))}
          onKeyDown={(e) => dict.onKeyDown(e) || (e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), void go()))} />
        <div className="row">
          <button className="deskplus" title={t('Bring in a meeting, a task, a project or files')} onClick={(e) => plus(e.currentTarget)}><G d={PLUS} /></button>
          <button className="agent" title={model ? acctName(model.accountId) : undefined} onClick={(e) => popAt(e.currentTarget, <ModelPicker latest value={model} onPick={setPicked} />)}>
            {model ? <><span className="ag">{acctLogo(model.accountId)}</span><span className="agt">{!picked && <em className="deskauto">{t('Auto')}</em>}<b>{modelLabel(model)}</b><small>· {effortLabel(model.effort).toLowerCase()}</small></span></> : <span className="agt"><b>{t('Pick an agent')}</b></span>}
            <svg className="g cv" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg>
          </button>
          {picked && auto && <button className="link q" title={t('Let Desk pick again')} onClick={() => setPicked(null)}>{t('Auto')}</button>}
          <span className="grow" />
          {dict.bar}
          <button className="desksend" aria-label={t('Send')} disabled={(!text.trim() && !imgs.length) || !model} onClick={() => void go()}><G d={UP} /></button>
        </div>
      </div>
      {!picked && auto && <p className="deskwhy">{t('Auto picked {model} on {account}: {why}.', { model: modelLabel(auto.model), account: acctName(auto.model.accountId), why: auto.why })}</p>}
      <div className="deskkinds">
        {kinds.map(([d, title, sub, f]) => <button key={title} onClick={f}><G d={d} /><b>{title}</b><small>{sub}</small></button>)}
      </div>
    </div>
  )
}

/** What the chat said so far, for the loop builder to start from. */
function gist(chatId: string) {
  const c = get().chats[chatId]
  const said = (c?.entries ?? []).filter((e) => e.t === 'user').map((e) => ('text' in e ? e.text : '')).join('\n\n')
  const last = c?.entries.findLast((e) => e.t === 'text')
  return `${t('Make a loop out of this conversation.')}\n\n${said.slice(-2500)}${last && 'text' in last ? `\n\n${t('Its last answer:')}\n${last.text.slice(-1500)}` : ''}`
}

/** A worktree's branch name for a chat moving into project `pid`: Enter moves it there. */
function NewTree({ pid, chatId, title }: { pid: string; chatId: string; title: string }) {
  const [b, setB] = useState(() => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'desk-chat')
  const [repo, setRepo] = useState<boolean | null>(null)
  useEffect(() => void call('git:status', pid).then((g) => setRepo(!!g), () => setRepo(false)), [pid])
  const go = () => repo && b.trim() && (closePop(), void moveChat(chatId, pid, b.trim()))
  return (
    <div className="brpop">
      <div className="brhead"><b>{t('New worktree')}</b><button onClick={closePop} aria-label={t('Close')}>×</button></div>
      <small>{repo === false ? t('This project isn’t a git repository: a worktree needs one.') : t('A new branch from the base, in its own folder: the project’s folder stays as it is.')}</small>
      <input className="sfind" autoFocus value={b} placeholder={t('New branch name…')} aria-label={t('New branch name')} onChange={(e) => setB(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
      <button className="btn go" disabled={!repo || !b.trim()} onClick={go}>{t('Move it there')}</button>
    </div>
  )
}

/** The chat's last answer, to Slack: a DM to you or a channel the app is in. */
async function toSlack(el: Element, chatId: string) {
  const last = get().chats[chatId]?.entries.findLast((e) => e.t === 'text')
  const text = last && 'text' in last ? last.text : ''
  const st = await call('slack:status').catch(() => null)
  if (!st) return toast(t('Connect Slack first, from You.'))
  const chans = await call('slack:channels').then((c) => c.filter((x) => x.member), () => [])
  const post = (to: string, where: string) => call('slack:post', to, text).then(() => toast(t('Sent to {where}', { where })), (err) => toast(errText(err)))
  menuAt(el, [
    { heading: t('Send the last answer to') },
    { icon: <G d={SEND} />, label: t('Me (a DM)'), disabled: !st.me, onClick: () => void post('me', t('your DMs')) },
    ...chans.map((c) => ({ label: `#${c.name}`, onClick: () => void post(c.id, `#${c.name}`) })),
  ])
}

/** A Desk chat: its header moves it into a project, turns it into a loop or sends its answer to Slack. */
function DeskChat({ chatId }: { chatId: string }) {
  const chat = useApp((s) => s.chats[chatId])
  const projects = useApp((s) => s.projects)
  if (!chat) return null
  const where = (el: Element) => menuAt(el, [
    { heading: t('Move this chat into a project') },
    ...projects.filter((p) => !p.closed).map((p): MenuItem => ({ icon: <i className="pdot" style={{ ['--c' as any]: `var(${p.color})` }} />, label: p.name, onClick: (): MenuItem[] => [
      { icon: <G d={FOLDER} />, label: t('In its folder'), onClick: () => void moveChat(chatId, p.id) },
      { icon: <G d={BRANCH} />, label: t('In a new worktree…'), onClick: () => popAt(el, <NewTree pid={p.id} chatId={chatId} title={shown(chat.meta.title)} />) },
    ] })),
    ...(projects.some((p) => !p.closed) ? [] : [{ label: t('Open a project first'), disabled: true }]),
  ])
  const loop = () => (keepFor('loop:new:text', gist(chatId)), set({ view: 'workflows', wfSel: { id: 'new' } }))
  const answered = chat.entries.some((e) => e.t === 'text')
  return (
    <section className="pane focus wrun qchat">
      <header className="ph">
        <b>{shown(chat.meta.title)}</b>
        <span className="pmeta">{modelLabel(chat.meta.model)}</span>
        <span className="deskacts">
          <button className="deskbtn" title={t('Send its last answer to Slack')} disabled={!answered || chat.busy} onClick={(e) => void toSlack(e.currentTarget, chatId)}><G d={SEND} />{t('Slack')}</button>
          <button className="deskbtn" title={t('Open the loop builder with what this chat said')} disabled={!chat.entries.some((e) => e.t === 'user')} onClick={loop}><G d={LOOP} />{t('Make a loop')}</button>
          <button className="deskbtn" title={t('It carries on there as a session, with everything said so far')} disabled={chat.busy} onClick={(e) => where(e.currentTarget)}><G d={FOLDER} />{t('Not in a project')}<svg className="g cv" viewBox="0 0 24 24" aria-hidden><path d="M6 9l6 6 6-6" /></svg></button>
        </span>
      </header>
      <ChatPane pid={QUICK} chatId={chatId} focused />
    </section>
  )
}
