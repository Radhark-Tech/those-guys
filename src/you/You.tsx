import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useApp, set, toast } from '../state/store'
import { openWorkflow } from '../state/actions'
import { popAt, closePop, confirmDlg } from '../ui'
import { call, errText } from '../api'
import { openSettings } from '../chrome/Onboarding'
import { keepFor } from '../workflows/kept'
import { t, dateLocale } from '../../shared/i18n'
import type { Fact, SlackChannel, SlackState, Workflow, YouApps } from '../../shared/types'

/* You (your picture at the bottom of the sidebar): what those guys knows about you, as sentences you can correct or forget; the
   apps it reads them from, which loops start from; what loops learned, waiting for you to keep it. Loops read it at
   the start of every run. Slack has a page of its own, and the steps that let it start loops. */

const SRC: Record<Fact['src'], string> = { git: 'git', github: 'GitHub', jira: 'Jira', linear: 'Linear', slack: 'Slack', calendar: 'Google Calendar', mac: t('this Mac'), learned: t('learned'), said: t('you said') }
const ORDER = ['name', 'tz', 'github', 'jira', 'linear', 'calendar', 'slack']
const rank = (f: Fact) => {
  const i = ORDER.findIndex((k) => f.key === k || f.key?.startsWith(`${k}:`))
  return i < 0 ? ORDER.length : i
}
const day = (at: number) => new Date(at).toLocaleDateString(dateLocale(), { day: 'numeric', month: 'short' })
const G = ({ d }: { d: string }) => <svg className="g" viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const I = { back: 'm15 6-6 6 6 6', next: 'm9 6 6 6-6 6', spark: 'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6', check: 'M20 6 9 17l-5-5', ear: 'M6 8.5a6 6 0 1 1 12 0c0 3-2 4-3 5.5s-1 3.5-3.5 3.5M9.5 9a2.5 2.5 0 1 1 5 0', send: 'M21 3 10 14M21 3l-7 18-4-7-7-4z', bot: 'M4 8h16v11H4zM12 4v4M9 13h.01M15 13h.01', loop: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3' }

/** The apps' own marks. */
export const MARK: Record<string, ReactNode> = {
  slack: <svg viewBox="0 0 24 24"><rect x="7.4" y="2" width="3.4" height="10" rx="1.7" fill="#36C5F0" /><rect x="12" y="7.4" width="10" height="3.4" rx="1.7" fill="#2EB67D" /><rect x="13.2" y="12" width="3.4" height="10" rx="1.7" fill="#ECB22E" /><rect x="2" y="13.2" width="10" height="3.4" rx="1.7" fill="#E01E5A" /></svg>,
  jira: <svg viewBox="0 0 24 24"><path d="M12 2.5 21.5 12 12 21.5 8.6 18.1l6.1-6.1-6.1-6.1z" fill="#2684FF" /><path d="M12 8.6 15.4 12 12 15.4 8.6 12z" fill="#0052CC" /><path d="M8.6 5.9 2.5 12l6.1 6.1L12 15.4 8.6 12 12 8.6z" fill="#4C9AFF" /></svg>,
  calendar: <svg viewBox="0 0 24 24"><rect x="3" y="3.5" width="18" height="17" rx="3.5" fill="#fff" stroke="#DADCE0" /><path d="M3 8.5V7a3.5 3.5 0 0 1 3.5-3.5h11A3.5 3.5 0 0 1 21 7v1.5z" fill="#4285F4" /><rect x="7" y="11.5" width="4" height="3.5" rx="1" fill="#34A853" /><rect x="13" y="11.5" width="4" height="3.5" rx="1" fill="#FBBC04" /><rect x="7" y="16" width="4" height="2.5" rx="1" fill="#EA4335" /></svg>,
  github: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="currentColor" /><g fill="none" stroke="var(--pane)" strokeWidth="1.6" strokeLinecap="round"><circle cx="9" cy="8" r="1.6" /><circle cx="9" cy="16" r="1.6" /><circle cx="15.5" cy="12" r="1.6" /><path d="M9 9.6v4.8M9 12.5c0-1.5 1.5-1.5 4.9-.5" /></g></svg>,
  linear: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#5E6AD2" /><path d="M5.5 13.5l5 5M5 10.5l8.5 8.5M6.5 7.5l10 10M9 5.5l9.5 9.5" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" /></svg>,
}
const Mark = ({ id }: { id: string }) => <span className="yo-mark">{MARK[id]}</span>

/** Loops a When of this kind starts. */
const startedBy = (list: Workflow[], kind: string) => list.filter((w) => (kind === 'meeting' ? !!w.on : w.source?.kind === kind)).length
const starts = (n: number) => (n === 1 ? t('Starts 1 loop') : t('Starts {n} loops', { n }))
/** Unconnected: the loops waiting for it, else what it's for. */
const waits = (n: number, what: string) => (!n ? what : n === 1 ? t('1 loop waits for it') : t('{n} loops wait for it', { n }))

/** Open a new loop already written out (the builder fills in the rest from You). */
export function suggestLoop(text: string) {
  keepFor('loop:new:text', text)
  set({ view: 'workflows', wfSel: { id: 'new' } })
}

export function YouView() {
  const page = useApp((s) => s.youPage)
  const [apps, setApps] = useState<YouApps | null>(null)
  const reload = () => void call('brain:apps').then(setApps, (e) => toast(errText(e)))
  const sheet = useApp((s) => s.slackSheet)
  useEffect(reload, [sheet])
  return <div className="view yo">{page === 'slack' ? <SlackPage apps={apps} /> : <Home apps={apps} reload={reload} />}</div>
}

/* ---------- the overview ---------- */

function Home({ apps, reload }: { apps: YouApps | null; reload: () => void }) {
  const brain = useApp((s) => s.brain)
  const loops = useApp((s) => s.workflows)
  const [since] = useState(() => useApp.getState().brain?.seenAt ?? 0) // what's new is what came since the last look
  const [editing, setEditing] = useState<string | null>(null)
  const [say, setSay] = useState('')
  useEffect(() => () => void call('brain:seen'), [])
  const facts = (brain?.facts ?? []).filter((f) => f.state === 'kept').sort((a, b) => rank(a) - rank(b) || a.at - b.at)
  const pending = (brain?.facts ?? []).filter((f) => f.state === 'pending')
  const after = (f: Fact) => since > 0 && f.at > since
  const counts: [number, string][] = [
    [(brain?.facts ?? []).filter((f) => f.src === 'learned' && f.state === 'kept' && after(f)).length, t('learned')],
    [(brain?.facts ?? []).filter((f) => f.src === 'said' && f.state === 'kept' && after(f)).length, t('you said or corrected')],
    [(brain?.facts ?? []).filter((f) => f.state === 'gone' && after(f)).length, t('forgotten')],
    [(brain?.uses ?? []).filter((at) => since > 0 && at > since).length, t('times loops used it')],
  ]
  if (counts[3][0] === 1) counts[3][1] = t('time a loop used it')
  const tell = () => say.trim() && void call('brain:tell', say).then(() => (setSay(''), toast(t('Got it. Loops see it from their next run.'))))
  const open = (el: Element, f: Fact) => popAt(el, (
    <div className="yo-pop">
      <b>{f.src === 'said' ? t('You said this') : f.src === 'learned' ? t('A loop learned this, and you kept it') : t('From {app}', { app: SRC[f.src] })}</b>
      <small>{f.src === 'said' || f.src === 'learned' ? day(f.at) : t('Read again each time you open You. Correct it, and your words stay.')}</small>
      <div className="acts">
        <button className="lp-btn sm" onClick={() => (closePop(), setEditing(f.id))}>{t('Correct it')}</button>
        <button className="lp-btn sm" onClick={() => (closePop(), void call('brain:forget', f.id).then(() => toast(t('Forgotten. Loops stop seeing it from their next run.'))))}>{t('Forget')}</button>
      </div>
    </div>
  ))
  return (
    <div className="yo-page">
      <div className="yo-hdr">
        <span className="ttl">{t('You')}</span>
        <span className="grow" />
        <label className="lp-tgl" title={t('New chats start knowing this too. Loops always do.')}>
          <input type="checkbox" checked={!!brain?.chats} onChange={(e) => void call('brain:chats', e.target.checked)} /><i />{t('Chats can read this too')}
        </label>
      </div>
      <div className="lp-band yo-band">
        {counts.some(([n]) => n) && <p className="yo-since">{t('Since {day}:', { day: day(since) })} {counts.filter(([n]) => n).map(([n, l]) => <span key={l}><b>{n}</b> {l}</span>)}</p>}
        <div className="yo-fl">{t('What those guys knows about you')}</div>
        <p className="lp-sent yo-brain">
          {facts.map((f) => editing === f.id ? (
            <Edit key={f.id} f={f} done={() => setEditing(null)} />
          ) : (
            <button key={f.id} className={`lp-tok${f.src === 'learned' ? ' learned' : ''}${after(f) ? ' new' : ''}`} onClick={(e) => open(e.currentTarget, f)}>
              <span className="lp-lab">{SRC[f.src]}</span>{f.text}
            </button>
          ))}
          {!facts.length && <span className="quiet">{t('Nothing yet. Connect an app below, or tell it something.')}</span>}
        </p>
        <div className="lp-say">
          <G d={I.spark} />
          <input value={say} placeholder={t('Tell it something, e.g. “I’m off Dec 20 to Jan 3” or “never post in #eng after 7 pm”')} onChange={(e) => setSay(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && tell()} />
          <kbd>↩</kbd>
        </div>
      </div>
      <div className="yo-cols">
        <div>
          <Apps apps={apps} loops={loops} reload={reload} />
        </div>
        <div>
          {pending.length > 0 && (
            <section className="yo-sec">
              <div className="yo-fl">{t('Learned lately')}</div>
              {pending.map((f) => (
                <div key={f.id} className="yo-learn">
                  {f.text}
                  <small>{t('{loop} learned this. Keep it for every loop?', { loop: loops.find((w) => w.id === f.loopId)?.name ?? t('A loop') })}</small>
                  <div className="acts">
                    <button className="link" onClick={() => void call('brain:keep', [f.id], true)}>{t('Keep for every loop')}</button>
                    <button className="link q" onClick={() => void call('brain:keep', [f.id], false)}>{t('Only in that loop')}</button>
                  </div>
                </div>
              ))}
            </section>
          )}
          <Suggest apps={apps} loops={loops} />
          <section className="yo-sec"><p className="quiet">{t('Every loop reads this at the start of a run, so “me”, “my tickets” and “tell me” mean you. Anything you forget here, loops stop seeing on their next run.')}</p></section>
        </div>
      </div>
    </div>
  )
}

/** A fact being corrected, in place. */
function Edit({ f, done }: { f: Fact; done: () => void }) {
  const [v, setV] = useState(f.text)
  const save = () => (v.trim() && v.trim() !== f.text ? void call('brain:edit', f.id, v).then(() => toast(t('Corrected. Your words win over what an app says.'))) : undefined, done())
  return <input className="yo-edit" autoFocus value={v} onChange={(e) => setV(e.target.value)} onBlur={save} onKeyDown={(e) => (e.key === 'Enter' ? save() : e.key === 'Escape' && done())} />
}

type Row = { id: string; name: string; on: boolean; account?: string; line?: ReactNode; warn?: boolean; go?: () => void; connect?: ReactNode }

function Apps({ apps, loops, reload }: { apps: YouApps | null; loops: Workflow[]; reload: () => void }) {
  const [busy, setBusy] = useState('')
  if (!apps) return <section className="yo-sec"><div className="yo-fl">{t('Connected')}</div><p className="quiet">{t('Looking at your apps…')}</p></section>
  const btn = (id: string, label: string, f: () => Promise<unknown> | void) => (
    <button className="lp-btn sm yo-connect" disabled={!!busy} onClick={() => { setBusy(id); void Promise.resolve(f()).then(reload, (e) => toast(errText(e))).finally(() => setBusy('')) }}>{busy === id ? t('Finish in your browser…') : label}</button>
  )
  const s = apps.slack
  const rows: Row[] = [
    { id: 'jira', name: 'Jira', on: apps.jira.length > 0, account: apps.jira.map((j) => `${j.who} · ${j.name || j.site}`).join(', '), line: apps.jira.length ? (startedBy(loops, 'jira') ? starts(startedBy(loops, 'jira')) : t('Your tickets show in Tasks')) : waits(startedBy(loops, 'jira'), t('Your tickets show in Tasks')), go: () => set({ view: 'tasks' }), connect: <button className="lp-btn sm yo-connect" onClick={() => set({ view: 'tasks' })}>{t('Connect in Tasks')}</button> },
    { id: 'slack', name: 'Slack', on: !!s, account: s ? `${s.me ? `@${s.me.name} · ` : ''}${s.team}` : undefined, warn: !!s?.error,
      line: !s ? waits(startedBy(loops, 'slack'), t('Start loops from a message, a reaction or a mention')) : s.error ? t('Stopped hearing: {why}', { why: s.error }) : s.listening ? (startedBy(loops, 'slack') ? `${t('Hears Slack')} · ${starts(startedBy(loops, 'slack'))}` : t('Hears Slack')) : <>{t('Posts only')} · <button className="link" onClick={(e) => (e.stopPropagation(), set({ slackSheet: true }))}>{t('let Slack start loops')}</button></>,
      go: () => set({ youPage: 'slack' }), connect: <button className="lp-btn sm yo-connect" onClick={() => set({ slackSheet: true })}>{t('Connect')}</button> },
    ...(apps.calendarOn || apps.calendar.length ? [{ id: 'calendar', name: 'Google Calendar', on: apps.calendar.length > 0, account: apps.calendar.join(', '), line: startedBy(loops, 'meeting') ? t('Starts {n} loops after meetings', { n: startedBy(loops, 'meeting') }) : t('Your meetings and free time'), go: () => openSettings('calendar'), connect: btn('calendar', t('Connect'), () => call('cal:connect')) }] : []),
    { id: 'github', name: 'GitHub', on: typeof apps.github === 'string' && apps.github !== 'missing', account: apps.github && apps.github !== 'missing' ? t('{login}, through gh', { login: apps.github }) : undefined,
      line: apps.github === 'missing' ? t('Install the GitHub CLI (gh) so loops can open draft PRs') : !apps.github ? t('Run gh auth login in a terminal so loops can open draft PRs') : loops.some((w) => w.draftPr) ? t('Draft PRs from {n} loops', { n: loops.filter((w) => w.draftPr).length }) : t('Draft PRs, when a loop opens them') },
    { id: 'linear', name: 'Linear', on: !!apps.linear, account: apps.linear ?? undefined, line: apps.linear ? (startedBy(loops, 'linear') ? starts(startedBy(loops, 'linear')) : t('Your issues show in Tasks')) : waits(startedBy(loops, 'linear'), t('Your issues show in Tasks')), go: () => set({ view: 'tasks' }), connect: <button className="lp-btn sm yo-connect" onClick={() => set({ view: 'tasks' })}>{t('Connect in Tasks')}</button> },
  ]
  const row = (r: Row) => (
    <div key={r.id} className={r.go && r.on ? 'yo-row as' : 'yo-row'} onClick={r.on ? r.go : undefined} role={r.go && r.on ? 'button' : undefined}>
      <Mark id={r.id} />
      <div className="t">
        <span className="nm">{r.name}</span>{r.on && r.account && <span className="acct">{r.account}</span>}
        {r.line && <small className={r.warn ? 'w' : ''}>{r.on && <i className={r.warn ? 'dot w' : 'dot'} />}{r.line}</small>}
      </div>
      {r.on ? r.go && <G d={I.next} /> : r.connect}
    </div>
  )
  return (
    <>
      <section className="yo-sec"><div className="yo-fl">{t('Connected')}</div>{rows.filter((r) => r.on).map(row)}{!rows.some((r) => r.on) && <p className="quiet">{t('Nothing yet.')}</p>}</section>
      {rows.some((r) => !r.on) && <section className="yo-sec"><div className="yo-fl">{t('More to connect')}</div>{rows.filter((r) => !r.on).map(row)}<p className="quiet">{t('Gmail and Notion are coming.')}</p></section>}
    </>
  )
}

/** Loops it could start for you, from what's connected, while you have none started by an app. */
function Suggest({ apps, loops }: { apps: YouApps | null; loops: Workflow[] }) {
  if (!apps || loops.some((w) => w.source || w.on)) return null
  const list = [
    apps.jira.length > 0 && t('Every Jira bug assigned to me: fix it until the tests pass and open a draft PR'),
    apps.slack?.listening && t('When I react with :robot_face: to a Slack message about a bug, fix it, open a draft PR and answer in the thread'),
    apps.calendar.length > 0 && t('After each meeting, list my action items with who owns each'),
  ].filter((x): x is string => !!x)
  if (!list.length) return null
  return (
    <section className="yo-sec">
      <div className="yo-fl">{t('Loops you could start')}</div>
      {list.map((x) => <button key={x} className="yo-sug" onClick={() => suggestLoop(x)}><span>{x}</span><G d={I.next} /></button>)}
    </section>
  )
}

/* ---------- Slack ---------- */

function SlackPage({ apps }: { apps: YouApps | null }) {
  const loops = useApp((s) => s.workflows).filter((w) => w.source?.kind === 'slack')
  const [chans, setChans] = useState<SlackChannel[] | null>(null)
  const s = apps?.slack
  useEffect(() => void (s && call('slack:channels').then((c) => setChans(c.filter((x) => x.member)), () => setChans([]))), [!!s])
  const back = <button className="back" onClick={() => set({ youPage: 'home' })}><G d={I.back} />{t('You')}</button>
  if (!apps) return <div className="yo-page"><div className="yo-hdr">{back}</div></div>
  if (!s) return (
    <div className="yo-page">
      <div className="yo-hdr">{back}</div>
      <div className="yo-dh"><span className="yo-mark lg">{MARK.slack}</span><div className="grow"><h2>Slack</h2><p>{t('Not connected yet.')}</p></div><button className="lp-btn pri" onClick={() => set({ slackSheet: true })}>{t('Connect Slack')}</button></div>
    </div>
  )
  const cap = (d: string, a: string, b?: string, off?: boolean) => <div className={off ? 'yo-cap off' : 'yo-cap'}><G d={d} /><div>{a}{b && <small>{b}</small>}</div></div>
  return (
    <div className="yo-page">
      <div className="yo-hdr">{back}</div>
      <div className="yo-dh">
        <span className="yo-mark lg">{MARK.slack}</span>
        <div className="grow"><h2>Slack</h2><p>{s.me ? t('{team} · you’re @{name} · the Those guys app', { team: s.team, name: s.me.name }) : t('{team} · the Those guys app', { team: s.team })}</p></div>
        {s.listening ? <span className="yo-ok"><G d={I.check} />{t('Hears Slack')}</span> : <button className="lp-btn pri" onClick={() => set({ slackSheet: true })}>{s.error ? t('Fix it') : t('Let Slack start loops')}</button>}
      </div>
      {s.error && <p className="yo-warn">{t('Stopped hearing: {why}', { why: s.error })}</p>}
      <div className="yo-three">
        <div>
          <h4>{t('Loops can start when')}</h4>
          {cap(I.ear, t('You react with an emoji'), t('to any message, e.g. :robot_face: on a bug report'), !s.listening)}
          {cap(I.ear, t('Someone mentions @Those guys'), t('in a channel it’s in'), !s.listening)}
          {cap(I.ear, t('A new message lands in a channel'), t('with “only if” to skip the chatter'), !s.listening)}
          {cap(I.ear, t('Someone messages Those guys directly'), undefined, !s.listening)}
          {!s.listening && <p className="quiet">{t('Off: it posts, but doesn’t hear yet.')}</p>}
        </div>
        <div>
          <h4>{t('Loops can')}</h4>
          {cap(I.send, t('Answer in the thread a run started from'), t('with its draft PR and what it did'))}
          {cap(I.send, t('Post a meeting’s summary to a channel'), t('from the meeting, in Meetings'))}
        </div>
        <div>
          <h4>{t('The agent can')}</h4>
          {cap(I.bot, t('Read threads and search Slack while it works'), t('through Claude’s own Slack connector, on Claude accounts that have it'))}
          {cap(I.bot, t('Nothing more on Codex, OpenCode and Antigravity'), t('they get the message the run started from'))}
        </div>
      </div>
      <div className="yo-lower">
        <div>
          <div className="yo-fl">{t('Used by')}</div>
          {loops.map((w) => <button key={w.id} className="yo-row as" onClick={() => openWorkflow(w.id)}><span className="yo-mark"><G d={I.loop} /></span><div className="t"><span className="nm">{w.name}</span></div><G d={I.next} /></button>)}
          {!loops.length && <p className="quiet">{t('No loop starts from Slack yet.')}</p>}
          <p><button className="link" onClick={() => suggestLoop(t('When I react with :robot_face: to a Slack message about a bug, fix it, open a draft PR and answer in the thread'))}>{t('New loop that starts from Slack')}</button></p>
        </div>
        <div>
          <div className="yo-fl">{t('Hears')}</div>
          {chans?.map((c) => <div key={c.id} className="yo-row"><div className="t"><span className="nm">#{c.name}</span></div></div>)}
          <div className="yo-row"><div className="t"><span className="nm">{t('Direct messages to Those guys')}</span></div></div>
          <p className="quiet">{t('It only hears channels it’s in. To add one, type /invite @Those guys there.')}</p>
          <p><button className="link q" onClick={() => confirmDlg({ title: t('Disconnect Slack?'), body: t('Meetings stop posting to it, and loops that start from Slack stop hearing it.'), yes: t('Disconnect'), onYes: () => call('slack:disconnect').then(() => set({ youPage: 'home' })) })}>{t('Disconnect Slack')}</button></p>
        </div>
      </div>
    </div>
  )
}

/* ---------- the steps: connect Slack, or let it start loops ---------- */

type StepId = 'create' | 'bot' | 'manifest' | 'reinstall' | 'key' | 'hi'

/** Open over anything (You, a loop's When, the bell's Fix): only the steps still missing, from the one that broke. */
export function SlackSheet() {
  const open = useApp((s) => s.slackSheet)
  return open ? <Sheet /> : null
}

function Sheet() {
  const [st, setSt] = useState<SlackState | null | undefined>(undefined)
  const [steps, setSteps] = useState<StepId[]>([])
  const [at, setAt] = useState(0)
  const [err, setErr] = useState('')
  const [heard, setHeard] = useState<{ name: string; channel: string; text: string } | null | 'waiting'>('waiting')
  const [tries, setTries] = useState(0)
  const manifest = useRef('')
  const close = () => set({ slackSheet: false })
  useEffect(() => {
    void call('slack:manifest').then((m) => (manifest.current = m))
    void call('slack:status').then((s) => {
      setSt(s)
      setSteps(!s ? ['create', 'bot', 'key', 'hi'] : s.error ? ['key', 'hi'] : s.listening ? ['hi'] : ['manifest', 'reinstall', 'key', 'hi'])
    }, () => setSt(null))
  }, [])
  const step = steps[at]
  const next = () => (setErr(''), setAt((i) => i + 1))
  useEffect(() => {
    if (step !== 'hi') return
    setHeard('waiting')
    let live = true
    void call('slack:hi').then((h) => live && setHeard(h), () => live && setHeard(null))
    return () => void ((live = false), call('slack:hiStop'))
  }, [step, tries])
  const app = (path: string) => window.open(st?.appId ? `https://api.slack.com/apps/${st.appId}/${path}` : 'https://api.slack.com/apps')
  const paste = async (kind: 'bot' | 'key', v: string) => {
    if (!v.trim()) return
    try {
      if (kind === 'bot') setSt({ ...(await call('slack:connect', v)), listening: false, ...(await call('slack:status')) })
      else await call('slack:listen', v)
      next()
    } catch (e) {
      setErr(errText(e))
    }
  }
  const BODY: Record<StepId, [string, string, ReactNode]> = {
    create: [t('Create the Those guys app in Slack'), t('Opens Slack with everything filled in: pick your workspace, then Create.'),
      <button className="lp-btn pri sm" onClick={() => (window.open(`https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(manifest.current)}`), next())}>{t('Open Slack')}</button>],
    bot: [t('Install it and paste its bot token'), t('Install App → Install to your workspace → Allow, then copy the Bot User OAuth Token. It starts with xoxb-.'),
      <input className="yo-key" autoFocus placeholder="xoxb-…" onPaste={(e) => void paste('bot', e.clipboardData.getData('text'))} onKeyDown={(e) => e.key === 'Enter' && void paste('bot', e.currentTarget.value)} />],
    manifest: [t('Give the Those guys app new permissions'), t('Copies its new manifest and opens the app’s manifest in Slack: paste it over the old one, then Save Changes.'),
      <button className="lp-btn pri sm" onClick={() => void navigator.clipboard.writeText(manifest.current).then(() => (app('app-manifest'), next()))}>{t('Copy and open Slack')}</button>],
    reinstall: [t('Reinstall it to {team}', { team: st?.team ?? 'Slack' }), t('Slack shows a banner on the app’s page: Reinstall your app, then Allow.'),
      <><button className="lp-btn sm" onClick={() => app('install-on-team')}>{t('Open the app’s page')}</button><button className="lp-btn pri sm" onClick={next}>{t('Done')}</button></>],
    key: [t('Paste its app key'), t('Basic Information → App-Level Tokens → Generate, with the scope connections:write. It starts with xapp-.'),
      <><input className="yo-key" autoFocus placeholder="xapp-…" onPaste={(e) => void paste('key', e.clipboardData.getData('text'))} onKeyDown={(e) => e.key === 'Enter' && void paste('key', e.currentTarget.value)} /><button className="lp-btn sm" onClick={() => app('general')}>{t('Open Basic Information')}</button></>],
    hi: [t('Say hi'), t('Mention @Those guys in any channel it’s in, so you see it hears you, and it learns who you are.'),
      heard === 'waiting' ? <span className="yo-listen"><i />{t('Listening…')}</span>
        : heard ? <div className="yo-heard">{heard.channel ? t('#{channel} · {name}:', { channel: heard.channel, name: heard.name }) : `${heard.name}:`} “{heard.text.replace(/<@\w+>\s*/g, '').trim() || '…'}”<small>{t('Heard you. Slack can start loops now.')}</small></div>
        : <><span className="quiet">{t('Nothing yet. Invite it to a channel with /invite @Those guys, then mention it.')}</span><button className="lp-btn sm" onClick={() => setTries((n) => n + 1)}>{t('Listen again')}</button></>],
  }
  const done = step === undefined || (step === 'hi' && heard && heard !== 'waiting')
  return (
    <div className="scrim yo-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg yo-sheet" role="dialog" aria-label={t('Slack')}>
        <div className="sh"><span className="yo-mark">{MARK.slack}</span><div><h3>{!st && st !== undefined ? t('Connect Slack') : t('Let Slack start loops')}</h3><p>{!st && st !== undefined ? t('Your own Those guys app in your workspace: it posts meeting summaries and loop answers, and hears what starts loops. About two minutes.') : t('Right now Those guys only posts to Slack. To start loops from it, it has to hear Slack too. About a minute.')}</p></div></div>
        <ol className="yo-steps">
          {steps.map((id, i) => {
            const [b, small, act] = BODY[id]
            return (
              <li key={id} className={i < at || (id === 'hi' && done) ? 'done' : i === at ? 'on' : ''}>
                <span className="num">{i < at || (id === 'hi' && done) ? <G d={I.check} /> : i + 1}</span>
                <div className="grow"><b>{b}</b><small>{small}</small>{i === at && <div className="act">{act}</div>}{i === at && err && <p className="yo-err">{err}</p>}</div>
              </li>
            )
          })}
        </ol>
        <div className="acts"><span className="quiet grow">{t('It hears Slack while the app is open, like all loops.')}</span>{done ? <button className="lp-btn pri" onClick={close}>{t('Done')}</button> : <button className="lp-btn" onClick={close}>{t('Cancel')}</button>}</div>
      </div>
    </div>
  )
}

/* ---------- onboarding: let those guys get to know you ---------- */

/** The onboarding step: connect the apps loops start from; what it learns from each shows as it comes in. Slack waits for You (it takes your own app). */
export function KnowStep({ back, next }: { back: () => void; next: () => void }) {
  const brain = useApp((s) => s.brain)
  const [apps, setApps] = useState<YouApps | null>(null)
  const [busy, setBusy] = useState('')
  const read = () => call('brain:apps').then(setApps, () => {})
  useEffect(() => void read(), [])
  const connect = (id: string, f: () => Promise<unknown>) => {
    setBusy(id)
    void f().then(read, (e) => toast(errText(e))).finally(() => setBusy(''))
  }
  const jira = async () => {
    const sites = await call('tasks:jiraSignIn')
    if (sites.length) await call('tasks:jiraSites', sites.map((x) => x.id))
  }
  const facts = (brain?.facts ?? []).filter((f) => f.state === 'kept').sort((a, b) => rank(a) - rank(b))
  const row = (id: string, name: string, what: string, on: boolean, act: ReactNode) => (
    <div className="yo-row" key={id}><Mark id={id} /><div className="t"><span className="nm">{name}</span><small>{what}</small></div>{on ? <span className="yo-ok"><G d={I.check} />{t('Connected')}</span> : act}</div>
  )
  const btn = (id: string, f: () => Promise<unknown>) => <button className="btn" disabled={!!busy} onClick={() => connect(id, f)}>{busy === id ? t('Finish in your browser…') : t('Connect')}</button>
  return (
    <>
      <h3>{t('Let those guys get to know you')}</h3>
      <p>{t('Connect the apps you use. It learns who you are in each, and your loops can start from them. It all stays on this computer, except what goes to the apps themselves.')}</p>
      <div className="yo-know">
        {apps ? <>
          {row('github', 'GitHub', typeof apps.github === 'string' && apps.github !== 'missing' ? t('{login}, through gh', { login: apps.github }) : t('Sign in with gh auth login, for draft PRs'), typeof apps.github === 'string' && apps.github !== 'missing', null)}
          {apps.atlassian && row('jira', 'Jira', apps.jira.length ? apps.jira.map((j) => j.name || j.site).join(', ') : t('Your tickets and the projects you work in'), apps.jira.length > 0, btn('jira', jira))}
          {apps.calendarOn && row('calendar', 'Google Calendar', apps.calendar.join(', ') || t('Your meetings and free time'), apps.calendar.length > 0, btn('calendar', () => call('cal:connect')))}
          {row('slack', 'Slack', t('It takes your own Slack app: set it up in You, at the bottom of the sidebar'), !!apps.slack, <span className="quiet">{t('Later, in You')}</span>)}
        </> : <p className="quiet">{t('Looking at your apps…')}</p>}
      </div>
      {facts.length > 0 && (
        <div className="yo-knows">
          <div className="yo-fl">{t('What it knows so far')}</div>
          {facts.map((f) => <p key={f.id}><small>{SRC[f.src]}</small>{f.text}</p>)}
        </div>
      )}
      <div className="acts">
        <button className="btn ghost" onClick={back} style={{ marginRight: 'auto' }}>{t('Back')}</button>
        <button className="btn go" onClick={next}>{t('Continue')}</button>
      </div>
    </>
  )
}
