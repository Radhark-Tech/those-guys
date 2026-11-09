// You: what those guys knows about you, as short sentences loops read at the start of every run (chats too, when you
// let them). Some come from the apps you connected and are read again with them, some a loop's run learned and wait in
// the bell for you to keep, some you said. A fact you corrected or forgot stays that way, whatever the app says next.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Brain, Fact, YouApps } from '../shared/types'
import { send } from './chats'
import * as gcal from './gcal'
import { addInbox } from './inbox'
import { getPrefs } from './look'
import { execIn } from './platform'
import { slackStatus } from './slack'
import { dataDir, load, save } from './store'
import { trackers } from './tasks'
import { t } from '../shared/i18n'

const DAY = 86_400_000
const FILE = 'brain.json'

/** The brain as kept: learned facts nobody kept within a week, and what you forgot over a month ago, are gone. */
export function getBrain(): Brain {
  const b = load<Brain | null>(FILE, null) ?? { facts: [], seenAt: 0 }
  const now = Date.now()
  return { ...b, facts: b.facts.filter((f) => (f.state === 'pending' ? now - f.at < 7 * DAY : f.state === 'gone' && !f.key ? now - f.at < 30 * DAY : true)) }
}
function put(b: Brain) {
  save(FILE, b)
  send('brain', b)
}
const change = (f: (b: Brain) => Brain) => put(f(getBrain()))
const edit = (id: string, patch: Partial<Fact>) => change((b) => ({ ...b, facts: b.facts.map((x) => (x.id === id ? { ...x, ...patch, at: Date.now() } : x)) }))
const fact = (text: string, src: Fact['src'], more: Partial<Fact> = {}): Fact => ({ id: randomUUID(), text, src, state: 'kept', at: Date.now(), ...more })
const same = (a: string, b: string) => a.trim().toLowerCase().replace(/[.!]+$/, '') === b.trim().toLowerCase().replace(/[.!]+$/, '')
/** A sentence: capital first, a full stop last. */
const sentence = (s: string) => {
  const x = s.trim().replace(/\s+/g, ' ').slice(0, 300)
  return x && x[0].toUpperCase() + x.slice(1) + (/[.!?…]$/.test(x) ? '' : '.')
}

/* ---------- what you change ---------- */

export const tell = (text: string) => void (sentence(text) && change((b) => ({ ...b, facts: [...b.facts, fact(sentence(text), 'said')] })))
/** Your words win: it's yours now, and the app it came from no longer changes it. */
export const correct = (id: string, text: string) => void (sentence(text) && edit(id, { text: sentence(text), src: 'said', state: 'kept' }))
export const forget = (id: string) => edit(id, { state: 'gone' })
/** Learned facts kept for every loop, or dropped (they stay in their loop's own memory). */
export const keep = (ids: string[], yes: boolean) =>
  change((b) => ({ ...b, facts: yes ? b.facts.map((x) => (ids.includes(x.id) ? { ...x, state: 'kept', at: Date.now() } : x)) : b.facts.filter((x) => !ids.includes(x.id)) }))
export const seen = () => change((b) => ({ ...b, seenAt: Date.now() }))
export const forChats = (on: boolean) => change((b) => ({ ...b, chats: on }))
/** A loop run read it. */
export const used = () => change((b) => ({ ...b, uses: [...(b.uses ?? []), Date.now()].slice(-500) }))

/** A loop's run wrote these to its memory: each waits in the bell for you to keep it for every loop. */
export function learn(lines: string[], loopId: string, loop: string) {
  const b = getBrain()
  const fresh = lines.map(sentence).filter((l, i, a) => l && a.indexOf(l) === i && !b.facts.some((f) => f.state !== 'gone' && same(f.text, l))).slice(0, 5)
  if (!fresh.length) return
  const facts = fresh.map((l) => fact(l, 'learned', { state: 'pending', loopId }))
  put({ ...b, facts: [...b.facts, ...facts] })
  addInbox({ tone: 'ok', title: t('{loop} learned something', { loop }), body: fresh.join(' '), act: 'fact', factIds: facts.map((f) => f.id), loopId })
}

/** What loops (and chats, when you let them) are told about you: the kept facts. '' when there are none. */
export function brief(): string {
  const kept = getBrain().facts.filter((f) => f.state === 'kept')
  return kept.length ? `About the person you work for (from the app's You page, where they can correct it):\n${kept.map((f) => `- ${f.text}`).join('\n')}` : ''
}

/* ---------- what the apps say ---------- */

/**
 * The facts after reading the apps again: each app's fact (by key) as it reads now, a new one added, one whose app is
 * gone removed, unless you corrected or forgot it (yours stay yours).
 */
export function mergeApps(facts: Fact[], found: [key: string, src: Fact['src'], text: string][], now = Date.now()): Fact[] {
  const keys = new Set(found.map(([k]) => k))
  const out = facts.filter((f) => !f.key || f.src === 'said' || f.state === 'gone' || keys.has(f.key))
  for (const [key, src, text] of found) {
    const i = out.findIndex((f) => f.key === key)
    if (i < 0) out.push({ id: randomUUID(), key, src, text, state: 'kept', at: now })
    else if (out[i].src !== 'said' && out[i].state !== 'gone' && (out[i].text !== text || out[i].src !== src)) out[i] = { ...out[i], text, src }
  }
  return out
}

const sh = (cmd: string, args: string[]) => execIn(cmd, args, { timeout: 15_000 }).then((r) => r.stdout.trim(), () => '')
async function ghLogin(): Promise<string | null | 'missing'> {
  try {
    return (await execIn('gh', ['api', 'user', '-q', '.login'], { timeout: 15_000 })).stdout.trim() || null
  } catch (e: any) {
    return e?.code === 'ENOENT' ? 'missing' : null
  }
}

/** Who you are in each app, read now; the brain's app facts follow. */
export async function apps(): Promise<YouApps> {
  const [name, email, github, slack] = await Promise.all([sh('git', ['config', '--global', 'user.name']), sh('git', ['config', '--global', 'user.email']), ghLogin(), slackStatus().catch(() => null)])
  const tr = trackers()
  const cal = gcal.get()
  const you: YouApps = { github, jira: tr.jira, linear: tr.linear, calendar: cal.accounts.map((a) => a.email), calendarOn: cal.configured, atlassian: tr.atlassian, slack }
  const who = getPrefs().name || name
  const found: [string, Fact['src'], string][] = []
  if (who) found.push(['name', email ? 'git' : 'mac', email ? t('You’re {name} ({email}).', { name: who, email }) : t('You’re {name}.', { name: who })])
  found.push(['tz', 'mac', t('You’re on {tz} time.', { tz: Intl.DateTimeFormat().resolvedOptions().timeZone.replace(/_/g, ' ') })])
  if (github && github !== 'missing') found.push(['github', 'github', t('On GitHub you’re {login}.', { login: github })])
  for (const j of tr.jira) found.push([`jira:${j.site}`, 'jira', t('On Jira you’re {who} at {site}.', { who: j.who, site: j.name || j.site })])
  if (tr.linear) found.push(['linear', 'linear', t('On Linear you’re {name}.', { name: tr.linear })])
  if (you.calendar.length) found.push(['calendar', 'calendar', t('Your calendar is {emails}.', { emails: you.calendar.join(', ') })])
  if (slack) found.push(['slack', 'slack', slack.me ? t('On Slack you’re @{name} in {team}.', { name: slack.me.name, team: slack.team }) : t('Your Slack is {team}.', { team: slack.team })])
  const b = getBrain()
  const facts = mergeApps(b.facts, found)
  if (JSON.stringify(facts) !== JSON.stringify(b.facts)) put({ ...b, facts })
  return you
}

/** On launch: read the apps; someone who finished onboarding before You existed hears about it once, in the bell. */
export function start() {
  if (!existsSync(join(dataDir(), FILE))) {
    put({ facts: [], seenAt: 0 })
    if (getPrefs().onboard === 'done') addInbox({ tone: 'ok', title: t('Those guys can get to know you'), body: t('Connect your apps once in You, and loops know who “me” is, where to tell you and how you like things.'), act: 'you' })
  }
  void apps().catch(() => {})
}
