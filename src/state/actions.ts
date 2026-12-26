import { call, errText } from '../api'
import { useApp, get, set, drafts, leftAt, recaps, updWs, updSession, curSession, isDraft, shown, toast, defaultModel, acctColor, parseWs, tabsOf, codePid, codeTrees, type AppState, type Workspace, type Pane, type Session, type Side as WinSide } from './store'
import { L, addRight, leaves, splitAt, without, swap, moveTo, mapLeaves, type Node, type Side } from '../panes/tree'
import { CLI_NAME, CONSOLE, FILES, QUICK, LIGHT_THEMES, DARK_THEMES, surfaceVars, type CalEvent, type Provider, type MeetingLang, type MeetingState, type ChatMeta, type DeskCollection, type DarkTheme, type LightTheme, type LogEntry, type ModelChoice, type Project, type Surfaces } from '../../shared/types'
import { clearQuestionDrafts } from '../AsyncQuestion'
import { disposeTerm, getTerm } from '../panes/terms'
import { closeProjectCode } from '../code/lifecycle'
import { loadLook } from '../look'
import { answerMcp } from './mcp'
import { getLang, t } from '../../shared/i18n'

const SHELL_COLORS = ['--new', '--dev', '--tunnel', '--db', '--shell']
const uid = () => Math.random().toString(36).slice(2, 10)

/* ---------- boot ---------- */

/** Light, dark, or follow the system (no attribute). Saved so it survives a restart. */
/** `animate`: when this flips light/dark, the new look wipes in from the bottom (a view transition; see app.css). */
export function applyTheme(theme: 'system' | 'light' | 'dark' | undefined, animate = false) {
  const apply = () => {
    if (!theme || theme === 'system') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = theme
  }
  const dark = !theme || theme === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : theme === 'dark'
  if (!animate || dark === isDark() || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply()
  document.startViewTransition(apply)
}

/** Which palette dark / light uses; anything but the default rides on a data-dark / data-light attribute. */
export function applyDark(d: DarkTheme | undefined) {
  if (d && d in DARK_THEMES && d !== 'indigo') document.documentElement.dataset.dark = d
  else delete document.documentElement.dataset.dark
}
export function applyLight(l: LightTheme | undefined) {
  if (l && l in LIGHT_THEMES && l !== 'porcelain') document.documentElement.dataset.light = l
  else delete document.documentElement.dataset.light
}
export const isDark = () => (document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark'

// The non-default palettes as CSS, from the shared table: each takes over the surfaces while its mode is showing.
const paletteCss = (mode: 'light' | 'dark', list: Record<string, Surfaces>) =>
  Object.entries(list).slice(1).map(([n, p]) =>
    `@media (prefers-color-scheme: ${mode}) { :root[data-${mode}="${n}"]:not([data-theme="${mode === 'dark' ? 'light' : 'dark'}"]) { ${surfaceVars(p)} } }\n:root[data-${mode}="${n}"][data-theme="${mode}"] { ${surfaceVars(p)} }`)
document.head.append(Object.assign(document.createElement('style'), { textContent: [...paletteCss('light', LIGHT_THEMES), ...paletteCss('dark', DARK_THEMES)].join('\n') }))

// State events (including Stop) supersede any outstanding snapshot or start reply.
let meetingRevision = 0
export async function hydrateMeeting() {
  const revision = meetingRevision
  const live = await call('meetings:current')
  if (live && revision === meetingRevision) onEvent('meeting:state', live)
}

export async function boot() {
  const offMeeting = window.tg.on((ch, p) => { if (ch.startsWith('meeting:')) onEvent(ch, p) })
  const [projects, accounts, limits, , prefs, workflows, , teams] = await Promise.all([call('projects:list'), call('accounts:list'), call('limits:get'), loadLook(), window.tg.call('prefs:get'), call('workflows:list'), hydrateMeeting(), call('teams:list')])
  void refreshInbox().catch(() => {})
  void call('brain:get').then((brain) => set({ brain }), () => {})
  void call('loops:state').then((loopStates) => set({ loopStates }), () => {})
  if (prefs.theme) applyTheme(prefs.theme)
  applyDark(prefs.darkTheme)
  applyLight(prefs.lightTheme)
  let active: string | null = null
  let sides: WinSide[] = [], focus = 0
  try {
    active = localStorage.getItem('tg.active')
    set({ deskFolder: localStorage.getItem('tg.deskFolder') ?? 'all' }) // the Desk opens on the list left open; refreshQuick drops a gone collection
    // the split comes back while two of its sides still have their project
    const split = JSON.parse(localStorage.getItem('tg.split') ?? 'null')
    const all: WinSide[] = split.sides.slice(0, 2).map((s: WinSide, i: number) => ({ ...s, id: s.id ?? i }))
    sides = all.filter((s) => projects.some((p) => p.id === s.pid))
    focus = Math.max(0, sides.indexOf(all[split.focus]))
  } catch {}
  if (!projects.find((p) => p.id === active)) active = projects[0]?.id ?? null
  set({ projects, accounts, limits, active, workflows, teams, ready: true, ...(sides.length > 1 ? { sides, focus } : {}) })
  // before the workspaces load: a running chat's busy, entries and MCP calls sent meanwhile aren't lost (chats not loaded yet get them in their snapshot)
  offMeeting()
  window.tg.on(onEvent)
  if (sides.length > 1) {
    await Promise.all([...new Set(sides.map((s) => s.pid!))].map(loadWs))
    refreshGit()
  } else if (active) await openProject(active)
  useApp.subscribe((s, p) => {
    if (s.sides !== p.sides || s.focus !== p.focus)
      try {
        localStorage.setItem('tg.split', JSON.stringify({ sides: s.sides, focus: s.focus }))
      } catch {}
    if (s.deskFolder !== p.deskFolder)
      try {
        localStorage.setItem('tg.deskFolder', s.deskFolder)
      } catch {}
  })
  useApp.subscribe(freshBeside)
  void refreshQuick().then(() => void (prefs.startIn === 'desk' && openQuick())) // not a developer: the app opens on Desk
  void refreshCal()
  void call('agents:outdated').then((outdated) => set({ outdated })) // asks npm: not in the way of the window
  void takeFiles()
  for (const [channel, payload] of await call('links:take')) onEvent(channel, payload) // a widget link that launched the app
  setInterval(pollGit, 3000)
  // back from a terminal: pick up what was run in the CLIs meanwhile
  window.addEventListener('focus', () => (refreshGit(), get().active && syncHistory(get().active!)))
}

/** Each project's last tab (Sessions, Code, Meetings, Workflows…), kept as it changes: switching back to it lands there again. */
const lastView: Record<string, AppState['view']> = {}
useApp.subscribe((s) => void (s.active && s.view !== 'files' && s.view !== 'quick' && (lastView[s.active] = s.view)))

/** The project in the focused side (it joins that side's strip), on its last tab; one not seen yet keeps the tab shown. */
export async function openProject(pid: string) {
  const v = get().view
  const to = lastView[pid] ?? (v === 'files' ? 'code' : v === 'quick' ? 'sessions' : v)
  set({ active: pid, view: to })
  try {
    localStorage.setItem('tg.active', pid)
  } catch {}
  await loadWs(pid)
  refreshGit()
}

/* ---------- split sides ---------- */

/**
 * A second side at the window's left or right edge, focused. `rest`: the first side's projects (default all of them;
 * a tab moved out leaves without it).
 */
export function splitSide(side: Omit<WinSide, 'id'>, at: 'left' | 'right' = 'right', rest?: string[]) {
  const { sides } = get()
  if (sides.length > 1) return
  const one = { ...sides[0], tabs: rest ?? tabsOf(get(), 0) }
  const s = { tabs: side.pid ? [side.pid] : [], ...side, id: one.id + 1 }
  set(at === 'left' ? { sides: [s, one], focus: 0 } : { sides: [one, s], focus: 1 })
  if (side.pid) void loadWs(side.pid)
  refreshGit()
}

const PROJECT_VIEWS: WinSide['view'][] = ['sessions', 'code', 'artifacts']

/**
 * The project on both sides (a middle-click on its tab, ⌘\, its tab menu): side `i` shows it, the other side opens it
 * beside: Code beside Sessions, Sessions beside the rest. `view: 'sessions'` beside its sessions: another session of it.
 */
export async function splitProject(pid: string, i = get().focus, view?: 'sessions' | 'code') {
  focusSide(i)
  if (get().active !== pid) await openProject(pid)
  if (!PROJECT_VIEWS.includes(get().view)) set({ view: 'sessions' })
  const here = get().view
  const v = view ?? (here === 'sessions' ? 'code' : 'sessions')
  // beside its own sessions it needs another one: a fresh session, made without leaving this side's
  const sid = v === 'sessions' && here === 'sessions' ? await addSession(pid) : undefined
  const { sides } = get()
  if (sides.length < 2) return splitSide({ pid, view: v, sid })
  const j = 1 - i
  set({ sides: sides.map((s, k) => (k === j ? { ...s, pid, view: v, pr: undefined, tree: undefined, ...(sid ? { sid } : {}) } : s)), focus: j })
  refreshGit()
}

/** A tab to the other side (dragged there, or its menu); with one side, into a new side at that edge. */
export async function moveTab(pid: string, from: number, at: 'left' | 'right') {
  const st = get()
  if (st.sides.length < 2) {
    const rest = tabsOf(st, 0).filter((x) => x !== pid)
    if (!rest.length) return splitProject(pid, 0) // its only project: split it instead
    const left = st.sides[0].pid === pid ? rest[0] : st.sides[0].pid // what the old side keeps showing
    if (st.sides[0].pid === pid) set({ active: left })
    splitSide({ pid, view: 'sessions' }, at, rest)
    await loadWs(left!)
    return
  }
  const to = at === 'left' ? 0 : 1
  if (to === from) return
  const last = tabsOf(st, from).length === 1 // its side closes: what's left is side 0
  dropTab(pid, from)
  focusSide(last ? 0 : to)
  await openProject(pid)
}

/** A tab out of one side's strip, the project staying open on the other side; the side closes with its last tab. */
export function dropTab(pid: string, i: number) {
  const st = get()
  const tabs = tabsOf(st, i).filter((x) => x !== pid)
  if (!tabs.length) return closeSide(i)
  set({ sides: st.sides.map((s, j) => (j !== i ? s : { ...s, tabs, ...(s.pid === pid ? { pid: tabs[0], pr: undefined, tree: undefined } : {}) })) })
  if (get().sides[i].pid !== pid) void loadWs(get().sides[i].pid!)
}

/** The others fill the window; one side left shows every project in its strip again. */
export function closeSide(i: number) {
  const { sides, focus } = get()
  if (sides.length < 2) return
  set({ sides: sides.filter((_, j) => j !== i).map((s) => ({ ...s, tabs: undefined })), focus: focus > i || focus === sides.length - 1 ? focus - 1 : focus })
  refreshGit()
}

export function focusSide(i: number) {
  if (i === get().focus) return
  set({ focus: i })
  refreshGit()
}

// Two sides on one project's sessions showing the same one (the focused side just came to that project's sessions):
// the focused side gets a fresh session of its own.
let freshing = false
function freshBeside(s: AppState) {
  const f = s.sides[s.focus], cur = f?.pid ? s.ws[f.pid]?.cur : undefined
  if (freshing || f?.view !== 'sessions' || !cur) return
  if (!s.sides.some((x, i) => i !== s.focus && x.view === 'sessions' && x.pid === f.pid && x.sid === cur)) return
  freshing = true
  // the session is made later, when focus may have moved: it goes to the side that came to the project
  const { id, pid } = f
  void addSession(pid!)
    .then((sid) => {
      const { sides, focus, ws } = get()
      const i = sides.findIndex((x) => x.id === id)
      if (i < 0 || sides[i].pid !== pid || sides[i].view !== 'sessions') return
      const other = i !== focus && sides[focus].view === 'sessions' && sides[focus].pid === pid // the focused side keeps the project's current
      set({ sides: sides.map((x, k) => (k === i ? { ...x, sid } : x)), ...(other ? {} : { ws: { ...ws, [pid!]: { ...ws[pid!], cur: sid } } }) })
    })
    .finally(() => (freshing = false))
}

/** Bring a project's saved workspace into memory (a fresh session if it has none) without showing it. */
const loadingWs = new Map<string, Promise<void>>()
export function loadWs(pid: string): Promise<void> {
  // one load per project at a time: two at once (boot and an early event) would each make a fresh session
  if (!loadingWs.has(pid)) loadingWs.set(pid, readWs(pid).finally(() => loadingWs.delete(pid)))
  return loadingWs.get(pid)!
}
// The backend may have committed the deletion before the final workspace write failed.
// A missing chat alone proves nothing. Keep unknown panes, including in mixed sessions.
function reconcileDeleted(saved: Workspace, removed: Set<string>) {
  const panes = { ...saved.panes }
  const sessions = saved.sessions.filter((session) => {
    const ids = session.panes.flatMap((sid) => saved.panes[sid].chatId ?? [])
    if (!ids.length || !ids.every((id) => removed.has(id))) return true
    session.panes.forEach((sid) => delete panes[sid])
    return false
  })
  for (const pane of Object.values(panes)) if (pane.chatId && removed.has(pane.chatId)) delete panes[pane.sid]
  return parseWs({ ...saved, panes, sessions })! // prune the layout and repair focus and cur
}

async function readWs(pid: string) {
  if (!get().ws[pid]) {
    const saved = parseWs(await call('ws:get', pid))
    const ids = Object.values(saved?.panes ?? {}).flatMap((p) => p.chatId ?? [])
    const removed = ids.length ? await call('session:deleted', ids).catch(() => []) : []
    if (get().ws[pid]) return
    const restored = saved && removed.length ? reconcileDeleted(saved, new Set(removed)) : saved
    const ws = restored?.sessions.length ? restored : { sessions: [], cur: '', nextSid: 1, panes: {} }
    set({ ...(removed.length ? forgetChats(removed) : {}), ws: { ...get().ws, [pid]: ws } })
    if (!curSession(ws)) await newSession(pid, pid === CONSOLE ? 'shell' : 'chat') // the Console has terminals only
    if (removed.length) await saveWorkspace(pid, get().ws[pid]).catch((e) => toast(errText(e)))
    // chats referenced by panes need their logs in memory: the open sessions' first, done ones (the CLIs' history too) after, not waited for
    const w = get().ws[pid]
    if (!w) return
    const done = new Set(w.sessions.filter((s) => s.done).flatMap((s) => s.panes))
    const chatsOf = (inDone: boolean) => Object.values(w.panes).filter((p) => p.chatId && done.has(p.sid) === inDone).map((p) => loadChat(p.chatId!))
    await Promise.all(chatsOf(false))
    void Promise.all(chatsOf(true)).catch(() => {})
    if (pid !== CONSOLE) void syncHistory(pid)
  }
}

/** Sessions run in the project's folder outside the app (the CLIs themselves) show up as done sessions. */
export async function syncHistory(pid: string) {
  const chats = await call('history:sync', pid).catch(() => [])
  const project = get().projects.find((p) => p.id === pid)
  if (chats.length && project) await importHistory([{ project, chats }], false)
}

/** Sessions imported from the CLIs' history: each chat becomes a done session in its project's sidebar. */
export async function importHistory(results: { project: Project; chats: { meta: ChatMeta; updatedAt: number }[] }[], show = true) {
  for (const { project, chats } of results) {
    if (!get().projects.find((x) => x.id === project.id)) set({ projects: [...get().projects, project] })
    await loadWs(project.id)
    const loaded = await Promise.all(chats.filter((c) => !deletedChats.has(c.meta.id)).map((c) => call('chats:get', c.meta.id)))
    const live = loaded.filter((c) => c?.meta && !deletedChats.has(c.meta.id))
    set({ chats: { ...get().chats, ...Object.fromEntries(live.map((c) => [c.meta.id, c])) } })
    // newest ends up on top of the Done list
    for (const c of chats.filter((c) => !deletedChats.has(c.meta.id)).sort((a, b) => a.updatedAt - b.updatedAt))
      updWs(project.id, (w) => {
        const sid = w.nextSid
        const pane: Pane = { sid, kind: 'chat', name: c.meta.title, color: acctColor(c.meta.model.accountId), chatId: c.meta.id }
        const s: Session = { id: uid(), name: c.meta.title, panes: [sid], tree: L(sid), focus: sid, done: true, seen: c.updatedAt }
        return { ...w, nextSid: sid + 1, panes: { ...w.panes, [sid]: pane }, sessions: [s, ...w.sessions] }
      })
  }
  if (show && results[0]) await openProject(results[0].project.id)
}

export async function addProject() {
  const p = await call('projects:open', t('Open a project folder'))
  if (p) await showProject(p)
}

export async function showProject(p: Project) {
  if (!get().projects.find((x) => x.id === p.id)) set({ projects: [...get().projects, p] })
  await openProject(p.id)
}

/** Lets a project's own linters, language servers and agent settings run, or not for now. */
export async function trustProject(pid: string, yes: boolean) {
  set({ projects: await call('projects:trust', pid, yes) })
  if (yes) dispatchEvent(new CustomEvent('tg-trusted', { detail: pid })) // Code starts what it left out
}

/** Main stops the project's shells and agents; its layout and chats stay on disk for when it's reopened. */
export async function closeProject(pid: string) {
  const w = get().ws[pid]
  if (!(await closeProjectCode(pid))) return
  await call('projects:close', pid)
  if (w) Object.values(w.panes).forEach((p) => p.ptyId && disposeTerm(p.ptyId))
  const projects = get().projects.filter((p) => p.id !== pid)
  const ws = { ...get().ws }
  delete ws[pid]
  // a side showing it moves to the next project in its strip; a side with none left closes, the last one takes the first project
  const st = get()
  let sides = st.sides.map((s, i) => (s.pid !== pid ? s : { ...s, pid: tabsOf(st, i).find((x) => x !== pid) ?? null, pr: undefined, tree: undefined, sid: undefined }))
  const f = sides[st.focus]
  if (sides.length > 1) sides = sides.filter((s) => s.pid)
  if (!sides.length) sides = [{ ...f, pid: projects[0]?.id ?? null }]
  set({ projects, ws, sides: sides.map((s) => (s.tabs ? { ...s, tabs: s.tabs.filter((x) => x !== pid) } : s)), focus: Math.max(0, sides.indexOf(f)) })
  for (const s of get().sides) if (s.pid) await loadWs(s.pid)
  refreshGit()
}

export async function refreshAccounts() {
  set({ accounts: await call('accounts:list') })
}

/**
 * Updates an agent's CLI in a shell pane; its models are asked again once it's done. `here`: the CLI this project's
 * chats run (a chat's offer), else the one the user's agents run (the model picker's).
 */
export async function updateAgent(pid: string, provider: Provider, here = false) {
  const agent = CLI_NAME[provider]
  await addPane(pid, 'shell', { cmd: await call('agents:update', provider, pid, here), name: t('Update {agent}', { agent }) })
  toast(t('Updating {agent} in the new pane. Its new models show up once it’s done.', { agent }))
}

export async function refreshWorkflows() {
  const [workflows, loopStates] = await Promise.all([call('workflows:list'), call('loops:state')])
  set({ workflows, loopStates })
}

export async function refreshInbox() {
  set({ inbox: await call('inbox:list') })
}

export async function refreshTeams() {
  set({ teams: await call('teams:list') })
}

/** The Teams tab of the Workflows view, on a team ('new': an empty one). */
export function openTeam(id: string | 'new' | null) {
  set({ view: 'skills', skillsTab: 'teams', teamSel: id })
}

/** Open a workflow in its view, with one of its runs beside it. */
export function openWorkflow(id: string, chatId?: string) {
  if (chatId) void loadChat(chatId)
  set({ view: 'workflows', wfTab: 'flows', wfSel: { id, chatId }, ...(chatId ? { loopTab: 'runs' as const } : {}) })
}

/* ---------- meetings ---------- */

export async function refreshMeetings() {
  set({ meetings: await call('meetings:list') })
}
export async function refreshTasks() {
  set({ tasks: await call('tasks:list') })
}

/** Open a meeting in its view, with one of its chats beside it, or at the words searched or a time in its transcript; no id: Meetings' home. */
export function openMeeting(id: string | null, chatId?: string, to?: { find?: string; at?: string }) {
  if (chatId) void loadChat(chatId)
  set({ view: 'meetings', meetSel: { id, chatId, ...to } })
}

/** Ask the agent about some meetings (`all`: every one): a new read-only chat, opened beside Meetings' home. */
export async function askMeetings(ids: string[], scope: string, model: ModelChoice, text: string, all?: boolean): Promise<boolean> {
  try {
    const meta = await call('meetings:ask', ids, scope, model, all)
    set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
    send(meta.id, text)
    openMeeting(null, meta.id)
    return true
  } catch (err) {
    toast(errText(err))
    return false
  }
}

/* ---------- review ---------- */

/** What Review lists: PRs asked of you or all in the repos open here, and a GitHub search. Kept on this computer. */
export type PrFilter = { scope: 'mine' | 'repos'; q: string }
const PR_FILTER = 'tg.prFilter'
export function prFilter(): PrFilter {
  try {
    return { scope: 'mine', q: '', ...JSON.parse(localStorage.getItem(PR_FILTER) ?? '{}') }
  } catch {
    return { scope: 'mine', q: '' }
  }
}
export function setPrFilter(f: PrFilter) {
  localStorage.setItem(PR_FILTER, JSON.stringify(f))
  set({ prs: null })
  void refreshPrs()
}
let prsAsked = 0
/** The PRs for the filter: GitHub's answer of the last 5 minutes, or a new one when `fresh`; a failure keeps the list there was, and only the latest ask lands. */
export async function refreshPrs(fresh = false) {
  const n = ++prsAsked
  const f = prFilter()
  try {
    const prs = await call('prs:list', f.scope, f.q, fresh)
    if (n === prsAsked) set({ prs })
  } catch (err) {
    if (n === prsAsked) (set((s) => ({ prs: s.prs ?? [] })), toast(errText(err)))
  }
}

/** Open a PR in Review, on one of its tabs. */
export function openPr(repo: string, number: number, tab?: NonNullable<AppState['prSel']>['tab']) {
  set({ view: 'review', prSel: { repo, number, tab } })
}

export const TEMPLATE_KEY = 'tg.meetTemplate' // the summary template last used per label ('' = none)
const stored = <T,>(k: string): T | null => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null')
  } catch {
    return null
  }
}

/** `resume`: a finished meeting's id, recorded into again; `template`: its summary's, else the label's last one. */
/** `room`: in person, the others in the room. */
/** `audio`: keep its audio or not; none follows Settings → Meetings. */
export async function startMeeting(title: string, lang: MeetingLang, mic?: string, label?: string, event?: string, resume?: string, template?: string, room?: string[], audio?: boolean, micMuted = false) {
  const revision = meetingRevision
  try {
    const m = await (resume ? call('meetings:resume', resume, mic) : call('meetings:start', title, lang, mic, label, event, template ?? stored<Record<string, string>>(TEMPLATE_KEY)?.[label ?? ''], room, audio, !room && micMuted))
    if (revision === meetingRevision) onEvent('meeting:state', { id: m.id, status: 'starting', room: !!(m.room ?? room), mic: mic ?? '', micMuted: !resume && !room && micMuted })
    if (get().meetLive?.id === m.id) set({ meetSel: { id: m.id } })
  } catch (err) {
    toast(errText(err))
  }
}

export async function refreshCal() {
  set({ cal: await call('cal:get') })
}

/** The language and mic last used for a meeting (Meetings' form, the quick bar); a mic that's gone means the default. */
async function lastSetup(): Promise<{ lang: MeetingLang; mic?: string }> {
  const mic = stored<string>('tg.meetMic')
  const there = mic && (await call('meetings:mics')).list.some((m) => m.uid === mic)
  return { lang: stored<MeetingLang>('tg.meetLang') ?? (getLang() === 'pt-BR' ? 'pt-BR' : 'en-US'), mic: there ? mic : undefined }
}

/** Record a calendar meeting now: its name, guessed label and people come from the event; `join` opens its call too. */
export async function recordEvent(ev: CalEvent, join = false) {
  if (join && ev.meetUrl) window.open(ev.meetUrl)
  const { lang, mic } = await lastSetup()
  await startMeeting(ev.title, lang, mic, ev.label, ev.key)
}

/** Record into a finished meeting again, with the mic last used. */
export async function resumeMeeting(id: string) {
  const { mic } = await lastSetup()
  await startMeeting('', 'en-US', mic, undefined, undefined, id)
}

/** Record one that's not on the calendar, right away: untitled (its summary names it), sorted out later in Meetings. */
export async function quickMeeting() {
  const { lang, mic } = await lastSetup()
  await startMeeting('', lang, mic)
}

/** The meeting's live or summary chat (made on first use with the model given), opened beside it; `summarize` runs in the background instead (with `template` and `focus`, when given). */
export async function meetingChat(id: string, model: ModelChoice, kind: 'live' | 'summary', summarize = false, template?: string, focus?: string) {
  try {
    if (summarize) return void loadChat(await call('meetings:summarize', id, model, template, focus)) // loaded so the page sees it busy, then rereads summary.md
    openMeeting(id, await call('meetings:chat', id, model, kind))
  } catch (err) {
    toast(errText(err))
  }
}

/** A new session in `pid` whose chat (`model`, else the default one) has `text` in its composer, ready for a question; its chat's id. */
export async function chatWithDraft(pid: string, text: string, model = defaultModel()) {
  if (!model) return void toast(t('Add an agent account first: open the model picker in any chat.'))
  const meta = await call('chats:create', pid, model)
  drafts.set(meta.id, { text, imgs: [] }) // before its pane exists: a composer reads its draft only when it opens
  set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
  const { sid } = chatPane(pid, meta)
  const s: Session = { id: uid(), name: 'New session', panes: [sid], tree: L(sid), focus: sid }
  updWs(pid, (w) => ({ ...w, sessions: [s, ...w.sessions], cur: s.id }))
  set({ view: 'sessions' })
  return meta.id
}

/** A new session in the PR's project, its chat in the PR's own worktree, with the test's report and screenshots in its composer. */
export async function followUpPr(repo: string, n: number) {
  try {
    const { meta, imgs, dir } = await call('prs:followUp', repo, n)
    const pid = meta.projectId
    await openProject(pid)
    set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
    const { sid } = chatPane(pid, meta, meta.title)
    const s: Session = { id: uid(), name: meta.title, panes: [sid], tree: L(sid), focus: sid }
    updWs(pid, (w) => ({ ...w, sessions: [s, ...w.sessions], cur: s.id }))
    drafts.set(meta.id, { text: t('Let’s work on this: PR #{n}, test report and evidence in {dir}', { n, dir }), imgs })
    set({ view: 'sessions' })
  } catch (err) {
    toast(errText(err))
  }
}

/**
 * A PR's Ask chat as a session of its project, in the sidebar behind the one open there (or in the Quick tab when the
 * repo isn't open here); again after the user closed its session.
 */
export async function keepInSessions(meta: ChatMeta) {
  if (deletedChats.has(meta.id)) return
  await loadChat(meta.id).catch(() => {}) // with its log: a chat the window has isn't read again, and one with nothing said counts as a draft
  if (!get().chats[meta.id]) set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
  const pid = meta.projectId
  if (pid === QUICK) return refreshQuick()
  await loadWs(pid)
  if (deletedChats.has(meta.id) || Object.values(get().ws[pid]?.panes ?? {}).some((p) => p.chatId === meta.id)) return
  meta = get().chats[meta.id]?.meta ?? meta // it can get its title while the project loads
  const { sid } = chatPane(pid, meta, meta.title)
  const s: Session = { id: uid(), name: meta.title, panes: [sid], tree: L(sid), focus: sid, done: meta.done }
  updWs(pid, (w) => ({ ...w, sessions: [s, ...w.sessions] }))
}

/** Done from outside the sidebar: its session's ✓ (shells stopped, kept to pick up again), or the chat alone. */
export async function finishChat(chatId: string) {
  const meta = get().chats[chatId]?.meta
  if (!meta) return
  if (meta.projectId !== QUICK) await loadWs(meta.projectId) // its session may be in a project not opened since the app started
  const w = get().ws[meta.projectId]
  const pane = w && Object.values(w.panes).find((p) => p.chatId === chatId)
  const s = pane && w.sessions.find((x) => x.panes.includes(pane.sid))
  if (s && !s.done) return finishSession(meta.projectId, s.id)
  await call('session:end', [], [chatId])
}

/** Run now; a workflow that can't run says why. */
export async function runWorkflow(id: string, cwd?: string) {
  try {
    const started = await call('workflows:run', id, cwd)
    if (!started.length) toast(t('Already running there. It runs again once that run ends.'))
    return started
  } catch (err) {
    toast(errText(err))
    return []
  }
}

/* ---------- persistence: save a project's workspace shortly after it changes ---------- */

const timers: Record<string, ReturnType<typeof setTimeout>> = {}
let lastWs: AppState['ws'] = {}
useApp.subscribe((s) => {
  for (const [pid, w] of Object.entries(s.ws)) {
    if (lastWs[pid] === w) continue
    clearTimeout(timers[pid])
    timers[pid] = setTimeout(() => (delete timers[pid], call('ws:set', pid, w)), 400)
  }
  lastWs = s.ws
})
/** Write every pending workspace save now (before quitting). */
export async function flushWs() {
  const pids = Object.keys(timers)
  pids.forEach((pid) => clearTimeout(timers[pid]))
  await Promise.all(pids.map((pid) => (delete timers[pid], call('ws:set', pid, get().ws[pid]))))
}

/* ---------- panes ---------- */

async function makeShell(pid: string, cmd?: string, name?: string): Promise<Pane> {
  const ptyId = await call('pty:create', pid, cmd)
  const w = get().ws[pid]
  const sid = w.nextSid
  const pane: Pane = { sid, kind: 'shell', name: name ?? (cmd ? cmd.split(' ').slice(0, 2).join(' ') : 'zsh'), color: SHELL_COLORS[sid % SHELL_COLORS.length], ptyId, cmd }
  updWs(pid, (w) => ({ ...w, nextSid: w.nextSid + 1, panes: { ...w.panes, [sid]: pane } }))
  return pane
}

async function makeChat(pid: string, model = defaultModel()): Promise<Pane | null> {
  if (!model) {
    toast(t('Add an agent account first: open the model picker in any chat.'))
    return null
  }
  const meta = await call('chats:create', pid, model)
  set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
  return chatPane(pid, meta)
}

/** A pane for a chat that exists already. */
function chatPane(pid: string, meta: ChatMeta, name = 'New chat'): Pane {
  const sid = get().ws[pid].nextSid
  const pane: Pane = { sid, kind: 'chat', name, color: acctColor(meta.model.accountId), chatId: meta.id }
  updWs(pid, (w) => ({ ...w, nextSid: w.nextSid + 1, panes: { ...w.panes, [sid]: pane } }))
  return pane
}

/** A copy of the chat to take another way from here, in a pane of `pid` not placed yet. */
async function forkedPane(pid: string, chatId: string): Promise<Pane> {
  const meta = await call('chats:fork', chatId)
  await loadChat(meta.id)
  return chatPane(pid, meta, meta.title)
}

/** Fork the chat in pane `sid`: the copy opens next to it, and is sent `ask` when given (/btw). */
export async function forkChat(pid: string, sid: number, ask?: string) {
  const chatId = get().ws[pid].panes[sid]?.chatId
  if (!chatId || !roomNext(pid, sid, 'row')) return
  try {
    const pane = await forkedPane(pid, chatId)
    place(pid, pane.sid, sid)
    if (ask?.trim() && pane.chatId) send(pane.chatId, ask)
  } catch (e) {
    toast(errText(e))
  }
}

/** Fork a started chat onto `branch` in a worktree of its own: the copy opens next to it. Throws what went wrong. */
export async function forkToWorktree(pid: string, chatId: string, branch: string, create: boolean) {
  const sid = Object.values(get().ws[pid].panes).find((p) => p.chatId === chatId)?.sid
  if (!roomNext(pid, sid, 'row')) return
  const meta = await call('worktree:fork', chatId, branch, create)
  await loadChat(meta.id)
  place(pid, chatPane(pid, meta, meta.title).sid, sid)
}

/** A copy of a session under it in the sidebar, opened: the same layout, each chat forked, each shell started again with its command. */
export async function duplicateSession(pid: string, id: string) {
  const w = get().ws[pid]
  const s = w.sessions.find((x) => x.id === id)
  if (!s?.tree) return
  try {
    const sids = new Map<number, number>()
    for (const sid of leaves(s.tree)) {
      const p = w.panes[sid]
      const copy = p?.kind === 'shell' ? await makeShell(pid, p.cmd, p.name) : p?.chatId ? await forkedPane(pid, p.chatId) : null
      if (copy) sids.set(sid, copy.sid)
    }
    const kept = leaves(s.tree).filter((sid) => !sids.has(sid)).reduce<Node | null>(without, s.tree)
    if (!kept) return
    const panes = [...sids.values()]
    const copy: Session = { id: uid(), name: t('{title} (fork)', { title: shown(s.name) }), panes, tree: mapLeaves(kept, (l) => L(sids.get(l.sid)!)), focus: sids.get(s.focus ?? -1) ?? panes[0] }
    updWs(pid, (w) => {
      const sessions = [...w.sessions]
      sessions.splice(sessions.findIndex((x) => x.id === id) + 1, 0, copy)
      return { ...w, sessions }
    })
    switchSession(pid, copy.id)
  } catch (e) {
    toast(errText(e))
  }
}

/**
 * A team's orchestrator in a pane next to `nextTo` (or as the right half). With a brief (an approved plan, a task)
 * it starts on it; without, the user types the task.
 */
export async function orchestrate(pid: string, teamId: string, o: { brief?: string; from?: string; nextTo?: number } = {}) {
  if (!roomNext(pid, o.nextTo, 'row')) return
  try {
    const meta = await call('chats:team', pid, teamId, o.from)
    set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
    const pane = chatPane(pid, meta, meta.title)
    place(pid, pane.sid, o.nextTo)
    if (o.brief) call('chats:send', meta.id, o.brief)
  } catch (e) {
    toast(errText(e))
  }
}

/** A worker's chat, read only, next to its orchestrator's pane; focused if it's on screen already. */
export async function showWorker(pid: string, chatId: string, nextTo?: number) {
  const s = curSession(get().ws[pid])
  const open = s?.panes.find((sid) => get().ws[pid].panes[sid]?.chatId === chatId)
  if (open != null) return focusPane(pid, open)
  await loadChat(chatId)
  const c = get().chats[chatId]
  if (c) place(pid, chatPane(pid, c.meta, c.meta.title).sid, nextTo)
}

export async function loadChat(chatId: string) {
  if (deletedChats.has(chatId) || get().chats[chatId]) return
  const c = await call('chats:get', chatId)
  if (!c?.meta || deletedChats.has(chatId)) return
  pendingChatEntries.delete(chatId) // the snapshot already holds what streamed in meanwhile
  set({ chats: { ...get().chats, [chatId]: c } })
}

/** Place a new pane: next to another one, or as the right half of the screen. */
function place(pid: string, sid: number, nextTo?: number, dir: 'row' | 'col' = 'row') {
  updSession(pid, (s) => ({
    ...s,
    panes: [...s.panes, sid],
    tree: nextTo != null && leaves(s.tree).includes(nextTo) ? splitAt(s.tree!, nextTo, dir, sid) : addRight(s.tree, sid),
    focus: sid,
    zoom: undefined,
  }))
}

/** Can pane `sid` hold two minimum-size panes (160×80, app.css .tiles .pane) and a 10px gutter? Asked before the new pane is made. */
function roomFor(pid: string, sid: number, dir: 'row' | 'col') {
  const el = document.querySelector(`.tiles[data-pid="${CSS.escape(pid)}"] [data-sid="${sid}"]`)
  if (!el) return true
  const r = el.getBoundingClientRect()
  // ponytail: a narrow side of a split stacks rows (app.css, lane ≤760px); mirrored here, keep in step
  const stacked = dir === 'row' && !!el.closest('.twins') && (el.closest('.lane')?.clientWidth ?? Infinity) <= 760
  if (dir === 'row' && !stacked ? r.width >= 2 * 160 + 10 : r.height >= 2 * 80 + 10) return true
  toast(t('No room for another pane here'))
  return false
}

/** Room for what place() will do: split `nextTo`, or (addRight) halve the whole layout, so every pane must have room. */
function roomNext(pid: string, nextTo: number | undefined, dir: 'row' | 'col') {
  const tree = curSession(get().ws[pid])?.tree ?? null
  return nextTo != null && leaves(tree).includes(nextTo) ? roomFor(pid, nextTo, dir) : leaves(tree).every((sid) => roomFor(pid, sid, 'row'))
}

export async function addPane(pid: string, kind: 'shell' | 'chat', o: { nextTo?: number; dir?: 'row' | 'col'; cmd?: string; name?: string; model?: ModelChoice } = {}) {
  if (!roomNext(pid, o.nextTo, o.dir ?? 'row')) return null
  const pane = kind === 'shell' ? await makeShell(pid, o.cmd, o.name) : await makeChat(pid, o.model)
  if (pane) place(pid, pane.sid, o.nextTo, o.dir)
  return pane
}

/** Resolves once a new shell has printed something and gone quiet for a moment: its prompt, most likely. */
const settled = (ptyId: string) => new Promise<void>((done) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const end = setTimeout(() => (sub.dispose(), done()), 5000) // ponytail: no prompt marker from the hook, so quiet output stands in for one
  const sub = getTerm(ptyId).term.onWriteParsed(() => {
    clearTimeout(timer)
    timer = setTimeout(() => (clearTimeout(end), sub.dispose(), done()), 300)
  })
})

/** Put `text` at the prompt of the current session's shell (a new one if it has none), not run: bracketed paste keeps its lines from running one by one. */
export async function sendToShell(text: string) {
  const pid = get().active
  if (!pid) return toast(t('Open a project first.'))
  const w = get().ws[pid]
  const sid = curSession(w)?.panes.find((x) => w.panes[x]?.kind === 'shell' && !w.panes[x].cmd) // a command pane is busy with its command
  const pane = sid != null ? w.panes[sid] : await addPane(pid, 'shell')
  if (!pane?.ptyId) return
  if (sid == null) await settled(pane.ptyId) // before zle is up the tty echoes the paste markers raw
  await call('pty:write', pane.ptyId, `\x1b[200~${text.replace(/\n+$/, '')}\x1b[201~`)
  focusPane(pid, pane.sid)
  set({ view: 'sessions' })
}

/** A chat someone talked in is a session: closing its pane keeps it under Done in the sidebar instead of losing it. */
export function closePane(pid: string, sid: number) {
  const w = get().ws[pid]
  const pane = w.panes[sid]
  const c = get().chats[pane.chatId ?? '']
  const worker = !!c?.meta.lead // a worker's read-only view: closing only hides it, its orchestrator runs it
  const talked = !worker && !!c?.entries.some((e) => e.t === 'user')
  const cur = curSession(w)
  if (talked && cur?.panes.length === 1) return void finishSession(pid) // the whole session is this chat
  updSession(pid, (s) => {
    const tree = without(s.tree, sid)
    const old = leaves(s.tree), i = old.indexOf(sid) // focus goes to a neighbour, not the first pane
    return { ...s, tree, panes: s.panes.filter((x) => x !== sid), focus: s.focus === sid ? old[i - 1] ?? old[i + 1] ?? null : s.focus }
  })
  if (pane.ptyId) {
    call('pty:kill', pane.ptyId)
    disposeTerm(pane.ptyId)
  }
  if (pane.kind === 'shell' || !pane.chatId || worker) return
  if (!talked) {
    if (get().chats[pane.chatId]?.busy) call('chats:interrupt', pane.chatId)
    return
  }
  call('session:end', [], [pane.chatId]) // stops it if working, marks it done
  const s: Session = { id: uid(), name: pane.name, panes: [sid], tree: L(sid), focus: sid, done: true, seen: Date.now() }
  updWs(pid, (w) => ({ ...w, sessions: [s, ...w.sessions] }))
  toast(t('Chat moved to Done in Sessions.'))
}

export const focusPane = (pid: string, sid: number) => updSession(pid, (s) => (s.focus === sid ? s : { ...s, focus: sid }))
export const setTree = (pid: string, tree: Node) => updSession(pid, (s) => ({ ...s, tree }))
export const swapPanes = (pid: string, a: number, b: number) => updSession(pid, (s) => ({ ...s, tree: s.tree && swap(s.tree, a, b) }))
export const movePane = (pid: string, a: number, b: number, side: Side) => updSession(pid, (s) => ({ ...s, tree: s.tree && moveTo(s.tree, a, b, side), zoom: undefined }))
export const toggleZoom = (pid: string, sid: number) => updSession(pid, (s) => ({ ...s, zoom: s.zoom === sid ? undefined : sid, focus: sid }))
export const renamePane = (pid: string, sid: number, name: string) => {
  updWs(pid, (w) => ({ ...w, panes: { ...w.panes, [sid]: { ...w.panes[sid], name } } }))
  const chatId = get().ws[pid].panes[sid].chatId
  if (chatId) call('chats:title', chatId, name)
}
/** Name session `id` yourself; a session of one chat renames the chat too, which stops it following the conversation. */
export const renameSession = (pid: string, id: string, name: string) => {
  updWs(pid, (w) => ({ ...w, sessions: w.sessions.map((s) => (s.id === id ? { ...s, name } : s)) }))
  const s = get().ws[pid].sessions.find((x) => x.id === id)
  if (s?.panes.length === 1 && get().ws[pid].panes[s.panes[0]]?.chatId) renamePane(pid, s.panes[0], name)
}
export const recolorPane = (pid: string, sid: number) =>
  updWs(pid, (w) => {
    const p = w.panes[sid]
    return { ...w, panes: { ...w.panes, [sid]: { ...p, color: SHELL_COLORS[(SHELL_COLORS.indexOf(p.color) + 1) % SHELL_COLORS.length] } } }
  })
/** A shell whose process exited after an app restart gets a fresh one in the same pane. */
export const replacePty = (pid: string, sid: number, ptyId: string) =>
  updWs(pid, (w) => ({ ...w, panes: { ...w.panes, [sid]: { ...w.panes[sid], ptyId } } }))

/** A shell pane into `branch`'s worktree, or back to the project folder (no branch): a cd at its prompt. */
export async function moveShell(pid: string, sid: number, branch?: string, create?: boolean) {
  await call('worktree:shell', pid, get().ws[pid].panes[sid].ptyId!, branch, create)
  shellAt(pid, sid, branch ? { branch } : {})
}
/** Where a shell's prompt is (the hook says at each one): the project folder ({}), a worktree's branch, or outside (null). */
export function shellAt(pid: string, sid: number, where: { branch?: string } | null) {
  const p = get().ws[pid]?.panes[sid]
  if (!p || (p.tree?.branch === where?.branch && !p.out === !!where)) return
  updWs(pid, (w) => ({ ...w, panes: { ...w.panes, [sid]: { ...w.panes[sid], tree: where?.branch ? { branch: where.branch } : undefined, out: where ? undefined : true } } }))
}

/* ---------- sessions ---------- */

/** The default experience: a fresh chat (a shell when asked, or when there's no account to chat with). */
async function freshTree(pid: string, kind: Pane['kind'] = 'chat'): Promise<{ panes: number[]; tree: Node | null; focus: number | null }> {
  const p = (kind === 'chat' && (await makeChat(pid))) || (await makeShell(pid))
  return { panes: [p.sid], tree: L(p.sid), focus: p.sid }
}

/** `force`: even from a blank chat (one the other side shows). */
export async function newSession(pid: string, kind: Pane['kind'] = 'chat', force = false) {
  const w = get().ws[pid]
  const cur = curSession(w)
  if (cur && isDraft(w, cur) && kind === 'chat' && !force) return // already on a blank chat
  const id = await addSession(pid, kind)
  updWs(pid, (w) => ({ ...w, cur: id }))
}

/** A new session of the project, without switching to it. */
async function addSession(pid: string, kind: Pane['kind'] = 'chat') {
  const id = uid()
  const fresh = await freshTree(pid, kind)
  const s: Session = { id, name: 'New session', ...fresh }
  updWs(pid, (w) => ({ ...w, sessions: [s, ...w.sessions] }))
  return id
}

/** Both the session left and the one opened count as seen now, so neither shows as unread. A left draft is dropped. */
export function switchSession(pid: string, id: string) {
  const { sides, focus } = get()
  const there = sides.findIndex((s, i) => i !== focus && s.view === 'sessions' && s.pid === pid && s.sid === id && sides[focus].pid === pid && sides[focus].view === 'sessions')
  if (there >= 0) return focusSide(there) // a session shows once: it's open on the other side
  const w = get().ws[pid]
  const left = curSession(w)
  if (left?.id === id) return
  updWs(pid, (w) => ({ ...w, cur: id, sessions: w.sessions.map((s) => (s.id === id || s.id === w.cur ? { ...s, seen: Date.now() } : s)) }))
  if (left && isDraft(w, left)) closeSession(pid, left.id)
}

export function toggleFavorite(pid: string, id: string) {
  updWs(pid, (w) => ({ ...w, sessions: w.sessions.map((s) => s.id === id ? { ...s, favorite: !s.favorite || undefined } : s) }))
}

/** A favorite set or taken back on a phone: its chat's session, put back in the sidebar if it was closed. */
async function favoriteChat(meta: ChatMeta, on: boolean) {
  await loadChat(meta.id)
  await (on ? keepInSessions(meta) : loadWs(meta.projectId))
  const w = get().ws[meta.projectId]
  const s = w?.sessions.find((x) => x.panes.some((sid) => w.panes[sid]?.chatId === meta.id))
  if (s && !!s.favorite !== on) toggleFavorite(meta.projectId, s.id)
}

/** A chat's title names its pane and session, which follow it as it changes unless the user renamed them. Done (or picked back up) from a phone: the session's ✓ follows, once every chat in it is done. */
function followMeta(meta: ChatMeta, before: Pick<ChatMeta, 'title' | 'done'>) {
  const pid = meta.projectId, w = get().ws[pid]
  const pane = w && Object.values(w.panes).find((p) => p.chatId === meta.id)
  if (!pane) return
  const was = (n: string, fresh: string) => n === fresh || n === before.title
  const ended = (s: Session) => !!meta.done && s.panes.every((sid) => { const id = w.panes[sid]?.chatId; return !id || id === meta.id || !!get().chats[id]?.meta.done })
  if (!!meta.done !== !!before.done) updWs(pid, (w) => ({ ...w, sessions: w.sessions.map((s) => (s.panes.includes(pane.sid) && !!s.done !== ended(s) ? { ...s, done: ended(s), seen: Date.now() } : s)) }))
  if (meta.title !== before.title && was(pane.name, 'New chat')) {
    updWs(pid, (w) => ({
      ...w,
      panes: { ...w.panes, [pane.sid]: { ...pane, name: meta.title } },
      sessions: w.sessions.map((s) => (s.panes.includes(pane.sid) && was(s.name, 'New session') ? { ...s, name: meta.title } : s)),
    }))
  }
}

const deleting = new Map<string, Set<string>>()
const deletedChats = new Set<string>()

function forgetChats(removed: string[]) {
  const { chats, liveText, liveFlows, liveBgs } = get()
  for (const chatId of removed) {
    deletedChats.add(chatId)
    pendingChatEntries.delete(chatId)
    drafts.delete(chatId)
    leftAt.delete(chatId)
    recaps.delete(chatId)
    try { clearQuestionDrafts(get().chats[chatId]?.entries ?? []) } catch {}
  }
  const cache = { chats: { ...chats }, liveText: { ...liveText }, liveFlows: { ...liveFlows }, liveBgs: { ...liveBgs } }
  for (const chatId of removed) for (const entries of Object.values(cache)) delete entries[chatId]
  return cache
}

// Keep the debounced save as a retry on failure, without cancelling a newer edit.
async function saveWorkspace(pid: string, after: Workspace) {
  await call('ws:set', pid, after)
  if (get().ws[pid] === after) {
    clearTimeout(timers[pid])
    delete timers[pid]
  }
}

/** Unlike Close, deletion needs the saved pane ownership and an explicit backend acknowledgement. */
export async function deleteSession(pid: string, id: string, visible: string[]) {
  const saved = get().ws[pid]
  const session = saved?.sessions.find((s) => s.id === id)
  if (!session || deleting.has(pid)) return toast(t('The session changed. Please try again.'))
  const owned = session.panes.map((sid) => saved.panes[sid]).filter(Boolean)
  const chatIds = owned.flatMap((p) => p.chatId ? [p.chatId] : [])
  const ptyIds = owned.flatMap((p) => p.ptyId ? [p.ptyId] : [])
  deleting.set(pid, new Set(chatIds))
  let deleted = false
  let warning = ''
  try {
    await call('ws:set', pid, saved)
    const latest = get().ws[pid]
    if (latest?.sessions.find((s) => s.id === id)?.panes !== session.panes || owned.some((p) => latest.panes[p.sid]?.chatId !== p.chatId))
      throw new Error(t('The session changed. Please try again.'))
    const result = await call('session:delete', pid, id, chatIds)
    deleted = true
    if (result.cleanupPending) warning = t('Session deleted. Local log cleanup is still pending.')
    const removed = result.removed
    removed.forEach((chatId) => deletedChats.add(chatId))

    // A split keeps the other side's session. Prefer the next visible row, then the preceding one.
    const state = get()
    const occupied = new Set(state.sides.filter((s) => s.pid === pid && s.view === 'sessions').map((s) => s.sid))
    const at = visible.indexOf(id)
    const order = [...visible.slice(at + 1), ...visible.slice(0, at).reverse()]
    const replacing = state.ws[pid]?.cur === id || occupied.has(id)
    let next = replacing ? order.find((sid) => !occupied.has(sid) && state.ws[pid].sessions.some((s) => s.id === sid)) : undefined
    let createError: unknown
    if (replacing && !next) {
      try { next = await addSession(pid) } catch (e) { createError = e }
    }

    const { ws, sides } = get()
    const w = ws[pid] ?? saved, panes = { ...w.panes }
    session.panes.forEach((sid) => delete panes[sid])
    for (const pane of Object.values(panes)) if (pane.chatId && removed.includes(pane.chatId)) delete panes[pane.sid]
    const sessions = w.sessions.filter((s) => s.id !== id).map((s) => s.id === next ? { ...s, seen: Date.now() } : s)
    const updated = { ...w, panes, sessions, cur: w.cur === id ? next ?? '' : w.cur }
    set({
      ...forgetChats(removed),
      sides: sides.map((s) => s.pid === pid && s.sid === id ? { ...s, sid: next } : s),
      ws: ws[pid] ? { ...ws, [pid]: updated } : ws,
    })

    const save = saveWorkspace(pid, get().ws[pid] ?? updated)
    const stop = ptyIds.length ? call('session:end', ptyIds, []).finally(() => ptyIds.forEach(disposeTerm)) : undefined
    await Promise.all([save, stop])
    if (createError) throw createError
    if (warning) toast(warning)
  } catch (e) {
    const error = errText(e)
    if (warning) toast(warning + ' ' + error)
    else toast(deleted ? t('Session deleted, but cleanup failed. {error}', { error }) : t('Could not delete the session. {error}', { error }))
  } finally {
    deleting.delete(pid)
  }
}

/** Close: kill the session's shells, stop its chats (kept on disk) and drop it from the sidebar. */
export async function closeSession(pid: string, id: string, kind?: Pane['kind']) {
  const w = get().ws[pid]
  const s = w.sessions.find((x) => x.id === id)!
  const owned = s.panes.map((sid) => w.panes[sid]).filter(Boolean)
  await endPanes(owned)
  // its chats' own worktrees go with it, unless they hold changes
  const trees = owned.flatMap((p) => (p.chatId && get().chats[p.chatId]?.meta.worktree ? [p.chatId] : []))
  if (trees.length) void call('worktree:release', trees).then((kept) => kept.forEach((dir) => toast(t('Kept the worktree {dir}: it has changes.', { dir }))), (e) => toast(errText(e)))
  updWs(pid, (w) => {
    const panes = { ...w.panes }
    s.panes.forEach((sid) => delete panes[sid])
    const sessions = w.sessions.filter((x) => x.id !== id)
    return { ...w, panes, sessions, cur: w.cur === id ? '' : w.cur }
  })
  if (!curSession(get().ws[pid])) await newSession(pid, kind) // a blank chat is the empty state
}

async function endPanes(owned: Pane[]) {
  const ptyIds = owned.flatMap((p) => (p.ptyId ? [p.ptyId] : []))
  await call('session:end', ptyIds, owned.flatMap((p) => (p.chatId ? [p.chatId] : [])))
  ptyIds.forEach(disposeTerm)
}

/** Done: kill the shells, stop the chats and keep the session in the sidebar with a ✓; done with the open one, a blank one opens after, a shell if a shell was in use. */
export async function finishSession(pid: string, id = get().ws[pid].cur) {
  const w = get().ws[pid]
  const s = w.sessions.find((x) => x.id === id)
  if (!s) return
  const kind = w.panes[s.focus ?? s.panes[0]]?.kind ?? 'chat'
  const shells = s.panes.filter((sid) => w.panes[sid]?.kind === 'shell')
  const talked = s.panes.some((sid) => get().chats[w.panes[sid]?.chatId ?? '']?.entries.some((e) => e.t === 'user'))
  if (!talked) return closeSession(pid, s.id, kind) // nothing to come back to
  await endPanes(s.panes.map((sid) => w.panes[sid]).filter(Boolean))
  updWs(pid, (w) => {
    const panes = { ...w.panes }
    shells.forEach((sid) => delete panes[sid])
    const tree = shells.reduce<Node | null>(without, s.tree)
    const left = s.panes.filter((sid) => !shells.includes(sid))
    return { ...w, panes, cur: w.cur === s.id ? '' : w.cur, sessions: w.sessions.map((x) => (x.id === s.id ? { ...x, done: true, seen: Date.now(), panes: left, tree, focus: leaves(tree)[0] ?? null } : x)) }
  })
  if (!curSession(get().ws[pid])) await newSession(pid, kind)
}

/* ---------- chats ---------- */

export function send(chatId: string, text: string, images?: string[]) {
  if (!text.trim() && !images?.length) return
  const pid = get().chats[chatId]?.meta.projectId
  const sid = pid ? Object.values(get().ws[pid]?.panes ?? {}).find((p) => p.chatId === chatId)?.sid : undefined
  if (/^\/clear\s*$/.test(text.trim())) return pid && sid != null ? void freshChatIn(pid, sid, chatId) : undefined
  if (/^\/fork\s*$/.test(text.trim())) return pid && sid != null ? void forkChat(pid, sid) : undefined
  if (/^\/new\s*$/.test(text.trim())) return pid && sid != null ? void finishSession(pid, get().ws[pid].sessions.find((s) => s.panes.includes(sid))?.id) : undefined // Done, and a new session
  const go = () => call('chats:send', chatId, text, images)
  void (picking.get(chatId)?.then(go) ?? go())
  if (pid && sid != null) updWs(pid, (w) => ({ ...w, sessions: w.sessions.map((s) => (s.done && s.panes.includes(sid) ? { ...s, done: false } : s)) }))
}

/** /clear: like the CLI's, the pane starts a blank conversation on the same model and mode; the old chat stays saved. */
async function freshChatIn(pid: string, sid: number, oldId: string) {
  const old = get().chats[oldId]
  if (old.busy) call('chats:interrupt', oldId)
  const meta = await call('chats:create', pid, old.meta.model, old.meta.work ?? old.meta.mode)
  set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } } })
  updWs(pid, (w) => ({ ...w, panes: { ...w.panes, [sid]: { ...w.panes[sid], chatId: meta.id, name: 'New chat' } } }))
  if (!old.entries.some((e) => e.t === 'user')) return
  // the old chat gets its own Done session, like closing its pane, so it stays findable in the sidebar
  call('session:end', [], [oldId])
  updWs(pid, (w) => {
    const nsid = w.nextSid
    const pane: Pane = { sid: nsid, kind: 'chat', name: old.meta.title, color: acctColor(old.meta.model.accountId), chatId: oldId }
    const s: Session = { id: uid(), name: old.meta.title, panes: [nsid], tree: L(nsid), focus: nsid, done: true, seen: Date.now() }
    // the session left behind no longer carries the old chat's name
    const rest = w.sessions.map((x) => (x.panes.includes(sid) && x.name === old.meta.title ? { ...x, name: 'New session' } : x))
    return { ...w, nextSid: nsid + 1, panes: { ...w.panes, [nsid]: pane }, sessions: [s, ...rest] }
  })
}

/**
 * After /ship's pull request merged: a new session, and this chat's session Done. With `handoff` the new chat starts
 * from this one's brief, written behind the scenes like a full-context hand-off, plus what merged and what its review left open.
 */
export async function startFresh(chatId: string, shipped: { pr: number; url: string }, handoff: boolean) {
  const c = get().chats[chatId]
  if (!c) return
  const to = await chatWithDraft(c.meta.projectId, '', c.meta.model)
  if (!to) return
  if (handoff) {
    type F = { file: string; line?: number; summary: string; short_summary?: string; outcome?: string }
    const reports = c.entries.flatMap((e) => (e.t === 'tool_start' && e.name === 'ReportFindings' ? [((e.input as { findings?: F[] } | undefined)?.findings ?? []).filter((f) => f?.file && f.summary)] : []))
    const left = (reports.findLast((r) => r.some((f) => f.outcome)) ?? reports.at(-1) ?? []).filter((f) => f.outcome !== 'fixed' && f.outcome !== 'no_change_needed')
    const note = [
      `**${t('Shipped:')}** ${t('pull request #{n} is merged ({url}).', { n: shipped.pr, url: shipped.url })}`,
      ...(left.length ? ['', `**${t('Its review left open:')}**`, ...left.map((f) => `- ${f.file}${f.line ? `:${f.line}` : ''} ${f.short_summary || f.summary}`)] : []),
    ].join('\n')
    call('chats:handoffTo', chatId, to, note)
  }
  await finishChat(chatId)
}

/** Tab in the composer: send now if the chat is idle, else line it up for when the turn ends. */
export function enqueue(chatId: string, text: string, imgs: string[]) {
  const c = get().chats[chatId]
  if (!c || (!text.trim() && !imgs.length)) return
  if (!c.busy && !c.queue?.length) return send(chatId, text, imgs)
  set({ chats: { ...get().chats, [chatId]: { ...c, queue: [...(c.queue ?? []), { text, imgs }] } } })
}

/** Enter while the agent works: hand the message to the running turn. Commands, or a turn that just ended, fall back to the queue. */
export async function steer(chatId: string, text: string, imgs: string[]) {
  if (!text.trim() && !imgs.length) return
  if (/^\/mcp\b/.test(text.trim())) return send(chatId, text, imgs) // its card acts on the running turn
  // a goal is set, changed or ended (the CLI's words for it) in the running turn: queued, it would wait for the goal it changes
  const goal = !imgs.length && /^\/goal\s+(\S[\s\S]*)$/.exec(text.trim())?.[1]
  const meta = get().chats[chatId]?.meta
  if (goal && meta && get().accounts.find((a) => a.account.id === meta.model.accountId)?.account.provider === 'claude') return void call('chats:goal', chatId, /^(clear|stop|off|reset|none|cancel)$/i.test(goal) ? '' : goal)
  const took = !text.trimStart().startsWith('/') && (await call('chats:steer', chatId, text, imgs))
  if (!took) return enqueue(chatId, text, imgs)
  const c = get().chats[chatId]
  // its bubble lands where the agent takes it in; till then it shows over the composer
  if (took === 'later' && c?.busy)
    set({ chats: { ...get().chats, [chatId]: { ...c, steering: [...(c.steering ?? []), text] } } })
}

/** A message the agent took in: it leaves the "not read yet" list over the composer. */
function steered(chatId: string, text?: string) {
  const c = get().chats[chatId]
  if (!c?.steering?.length) return
  const i = text == null ? -1 : c.steering.indexOf(text)
  set({ chats: { ...get().chats, [chatId]: { ...c, steering: text == null ? undefined : c.steering.filter((_, j) => j !== i) } } })
}

export function unqueue(chatId: string, i: number) {
  const c = get().chats[chatId]
  if (c) set({ chats: { ...get().chats, [chatId]: { ...c, queue: c.queue?.filter((_, j) => j !== i) } } })
}

/** Model changes still on their way, per chat. The shell runs calls side by side, so a message sent right after one waits for it. */
const picking = new Map<string, Promise<unknown>>()
export function setChatModel(pid: string, chatId: string, m: ModelChoice) {
  const change = () => call('chats:model', chatId, m)
  const done = (picking.get(chatId)?.then(change) ?? change()).catch((e) => toast(errText(e))).finally(() => picking.get(chatId) === done && picking.delete(chatId))
  picking.set(chatId, done)
  const c = get().chats[chatId]
  if (c) set({ chats: { ...get().chats, [chatId]: { ...c, meta: { ...c.meta, model: m } } } }) // shown at once; the backend's own copy follows
  const w = get().ws[pid]
  const sid = w && Object.values(w.panes).find((p) => p.chatId === chatId)?.sid // workflow runs have no pane
  if (sid != null) updWs(pid, (w) => ({ ...w, panes: { ...w.panes, [sid]: { ...w.panes[sid], color: acctColor(m.accountId) } } }))
}

/* ---------- git ---------- */

export async function refreshGit() {
  // every side has its own status bar: each distinct project shown, and the worktree its Code is on
  const pids = [...new Set(get().sides.flatMap((s) => [s.pid, s.tree ? codePid(s) : null]).filter((p): p is string => !!p))]
  const sts = await Promise.all(pids.map((pid) => call('git:status', pid)))
  const git = { ...get().git }
  pids.forEach((pid, i) => {
    if (JSON.stringify(git[pid]) !== JSON.stringify(sts[i])) git[pid] = sts[i]
  })
  if (pids.some((pid) => git[pid] !== get().git[pid])) set({ git })
}

/** The focused side's Code on one of the project's worktrees (`dir`), or back on the project folder. */
export function codeTree(pid: string, dir?: string) {
  const { sides, focus } = get()
  if (dir) codeTrees.set(pid, dir)
  else codeTrees.delete(pid)
  set({ sides: sides.map((s, i) => (i === focus ? { ...s, pid, view: 'code', pr: undefined, tree: dir } : s)) })
  void refreshGit()
}

// Code back on a worktree it remembered: one removed meanwhile (here, by /ship, in a terminal) gives way to the project folder
useApp.subscribe((s, p) => {
  const f = s.sides[s.focus], was = p.sides[p.focus]
  if (!f?.pid || !f.tree || f.view !== 'code' || (was?.view === 'code' && was.pid === f.pid && was.tree === f.tree)) return
  const { pid, tree } = f
  void call('worktree:list', pid).then((l) => {
    if (l.some((w) => w.dir === tree)) return
    if (codeTrees.get(pid) === tree) codeTrees.delete(pid)
    const now = get().sides[get().focus]
    if (now?.pid === pid && now.view === 'code' && now.tree === tree) codeTree(pid)
  }, () => {})
})

let polling = false
/** The 3s poll runs only while the window has focus (background throttling is off, so the page never reads as hidden), one at a time for slow repos. */
async function pollGit() {
  if (polling || !document.hasFocus()) return
  polling = true
  await refreshGit().catch(() => {})
  polling = false
}

/** Bring a chat's pane on screen: its project, the Sessions view, its session, focused (and un-hide it if another pane is full size). */
/** /memory, Artifacts: the file in the project's Code view. */
export async function openInCode(pid: string, path: string, line?: number) {
  if (pid === QUICK) pid = FILES // a quick chat has no project: its files open on their own
  if (pid === FILES) {
    // shown once the tab exists: the Files view closes itself when it has none
    await (await import('../code/codeStore')).openFile(pid, path, { line })
    return set({ view: 'files', files: true })
  }
  if (get().active !== pid) await openProject(pid)
  set({ view: 'code' })
  await (await import('../code/codeStore')).openFile(pid, path, { line })
}

/** Files opened from Finder, in the Files view. */
async function takeFiles() {
  for (const path of await call('files:take')) await openInCode(FILES, path)
}

export async function revealChat(pid: string, chatId: string) {
  const meta = (get().chats[chatId] ?? (await call('chats:get', chatId)))?.meta
  if (meta?.projectId === QUICK) return openQuick(chatId)
  if (meta?.workflowId) return openWorkflow(meta.workflowId, chatId)
  if (meta?.meetingId) return openMeeting(meta.meetingId, chatId)
  if (meta?.meetingsAsk) return openMeeting(null, chatId)
  if (meta?.pr) return openPr(meta.pr.repo, meta.pr.number, 'test')
  if (!pid) return
  if (get().active !== pid) await openProject(pid)
  set({ view: 'sessions' })
  const w = get().ws[pid]
  const pane = w && Object.values(w.panes).find((p) => p.chatId === chatId)
  const s = pane && w.sessions.find((x) => x.panes.includes(pane.sid))
  if (!pane || !s) return
  switchSession(pid, s.id)
  updSession(pid, (x) => ({ ...x, focus: pane.sid, zoom: x.zoom === pane.sid ? x.zoom : undefined }))
}

/* ---------- the quick bar's chats ---------- */

/** The Quick group in Sessions: the quick bar's chats with their logs, newest first. */
export async function refreshQuick() {
  void call('desk:collections').then((deskCols) => set({ deskCols, ...(knownFolder(deskCols) ? {} : { deskFolder: 'all' }) }), () => {})
  const metas = await call('chats:quick')
  await Promise.all(metas.map((m) => loadChat(m.id)))
  const at = (id: string) => get().chats[id]?.entries.at(-1)?.ts ?? 0
  set({ quick: metas.map((m) => m.id).sort((a, b) => at(b) - at(a)) })
}

/** The Quick tab, on this chat; none given: the one open there last, else the newest that isn't done. */
export async function openQuick(chatId?: string) {
  if (chatId) await loadChat(chatId)
  if (chatId && !get().quick.includes(chatId)) await refreshQuick()
  const { quick, chats, quickSel, deskFolder } = get()
  // none given: one the open list shows, so the Desk stays on the list (collection) left open
  const listed = (x: string | null): x is string => !!x && !!chats[x] && inList(chats[x].meta, deskFolder)
  const id = chatId ?? (listed(quickSel) ? quickSel : quick.find((x) => chats[x] && inFolder(chats[x].meta, deskFolder)) ?? quick.find(listed) ?? null)
  const meta = id ? chats[id]?.meta : undefined
  // a chat opened from a notification shows in its list: Archived if it's there, else All when the list shown leaves it out
  const folder = !meta || inList(meta, get().deskFolder) ? get().deskFolder : deskArchived(meta) ? 'archived' : 'all' // stays put when the list shows it
  set({ view: 'quick', quickSel: id, deskArts: false, deskFolder: folder })
}

/* ---------- Desk: chats outside any project (the quick bar's land here too) ---------- */

/** Archived, or Done from before archiving existed. */
export const deskArchived = (m: ChatMeta) => m.desk?.archived ?? !!m.done
/** Whether the Desk list `folder` (all, unfiled, archived or a collection's id) shows this chat. */
export const inFolder = (m: ChatMeta, folder: string) =>
  folder === 'archived' ? deskArchived(m) : !deskArchived(m) && (folder === 'all' || (folder === 'unfiled' ? !m.desk?.collection : m.desk?.collection === folder))
/** Whether the Desk list in `folder` lists this chat: a folder's archived ones show below it. */
export const inList = (m: ChatMeta, folder: string) => inFolder(m, folder) || inFolder({ ...m, done: false, desk: { ...m.desk, archived: false } }, folder)
export const organizeDesk = (id: string, patch: { pinned?: boolean; archived?: boolean; collection?: string }) =>
  call('desk:organize', id, patch).catch((x) => toast(errText(x)))
/** Delete an archived Desk chat for good; its files in the Desk's folder stay. */
export async function deleteDeskChat(id: string) {
  const going = deleting.get(QUICK) ?? new Set<string>()
  deleting.set(QUICK, going.add(id)) // stopping it must not send its next queued message
  try {
    const { removed, cleanupPending } = await call('desk:delete', id)
    set({ ...forgetChats(removed), quick: get().quick.filter((x) => !removed.includes(x)), ...(removed.includes(get().quickSel ?? '') ? { quickSel: null } : {}) })
    if (cleanupPending) toast(t('Chat deleted. Local log cleanup is still pending.'))
  } catch (e) {
    toast(t('Could not delete the chat. {error}', { error: errText(e) }))
  } finally {
    going.delete(id)
  }
}
/** Whether the open Desk list still exists: a built-in one or a collection in `cols`. */
const knownFolder = (cols: DeskCollection[], f = get().deskFolder) => ['all', 'unfiled', 'archived'].includes(f) || cols.some((c) => c.id === f)
export const saveCollections = (list: DeskCollection[]) =>
  call('desk:setCollections', list).then((deskCols) => set({ deskCols, ...(knownFolder(deskCols) ? {} : { deskFolder: 'unfiled' }) }), (x) => toast(errText(x)))

/** A new Desk chat, open, with `text` in its composer when given; its id. */
export async function newDeskChat(text = '', model = defaultModel(), dirs?: string[]) {
  if (!model) return void toast(t('Add an agent account first: open the model picker in any chat.'))
  const meta = await call('chats:create', QUICK, model, undefined, dirs)
  if (text) drafts.set(meta.id, { text, imgs: [] })
  set({ chats: { ...get().chats, [meta.id]: { meta, entries: [], busy: false } }, quick: [meta.id, ...get().quick], quickSel: meta.id, view: 'quick', deskArts: false, ...(get().deskFolder === 'archived' ? { deskFolder: 'all' } : {}) }) // Archived wouldn't list it
  return meta.id
}

/**
 * A chat moves to Desk (QUICK) or into project `pid` (in a new worktree on `branch` when given): it carries on there, the
 * original ends with a note; opened where it went.
 */
export async function moveChat(chatId: string, pid: string, branch?: string) {
  try {
    const meta = await call('chats:move', chatId, pid, branch, !!branch)
    await loadChat(meta.id)
    if (pid === QUICK) return void (await refreshQuick(), await openQuick(meta.id))
    await openProject(pid)
    await keepInSessions(meta)
    const w = get().ws[pid]
    const pane = w && Object.values(w.panes).find((p) => p.chatId === meta.id)
    const s = pane && w.sessions.find((x) => x.panes.includes(pane.sid))
    set({ view: 'sessions' })
    if (s) switchSession(pid, s.id)
  } catch (err) {
    toast(errText(err))
  }
}

/* ---------- events from main ---------- */

/** `reset`: the agent streams the reply again (a retried request), so what came before goes */
type ChatUpdate = LogEntry | { t: 'text_delta'; text: string; reset?: boolean }
const pendingChatEntries = new Map<string, ChatUpdate[]>()
let chatEntryTimer: ReturnType<typeof setTimeout> | undefined
function flushChatEntries() {
  if (chatEntryTimer) clearTimeout(chatEntryTimer)
  chatEntryTimer = undefined
  if (!pendingChatEntries.size) return
  const { chats, liveText } = get()
  let next = chats
  const text = { ...liveText }
  for (const [chatId, updates] of pendingChatEntries) {
    const c = next[chatId]
    if (!c) continue
    const entries: LogEntry[] = []
    for (const update of updates) {
      if (update.t === 'text_delta') {
        if (update.reset) delete text[chatId]
        if (c.busy && update.text) text[chatId] = (text[chatId] ?? '') + update.text
      } else {
        entries.push(update)
        if (['text', 'turn_start', 'turn_end', 'error', 'react'].includes(update.t)) delete text[chatId]
      }
    }
    if (entries.length) {
      if (next === chats) next = { ...chats }
      next[chatId] = { ...c, entries: [...c.entries, ...entries] }
    }
  }
  pendingChatEntries.clear()
  set({ chats: next, liveText: text })
}

function clearLiveText(chatId: string) {
  if (!get().liveText[chatId]) return
  const { [chatId]: _, ...liveText } = get().liveText
  set({ liveText })
}

/** A workflow no longer running leaves the bar; a chat no longer busy has none running. */
function dropFlow(chatId: string, id?: string) {
  const { [chatId]: flows, ...others } = get().liveFlows
  if (!flows) return
  const { [id ?? '']: _, ...rest } = flows
  set({ liveFlows: id && Object.keys(rest).length ? { ...others, [chatId]: rest } : others })
}

export function onEvent(channel: string, payload: any) {
  if (channel.startsWith('chat:') && deletedChats.has(payload.chatId ?? payload.id)) return
  if (channel === 'chat:entry' || channel === 'chat:delta') {
    const { chatId } = payload
    const update: ChatUpdate = channel === 'chat:delta' ? { t: 'text_delta', text: payload.text ?? '', reset: !!payload.reset } : payload.entry
    if (update.t === 'user') steered(chatId, update.text)
    if (update.t === 'workflow') dropFlow(chatId, update.wf.id) // ended: its card is in the chat now
    if (update.t === 'bg') { // ended: the log has it now
      const { [update.bg.id]: _, ...rest } = get().liveBgs[chatId] ?? {}
      set({ liveBgs: { ...get().liveBgs, [chatId]: rest } })
    }
    const pending = pendingChatEntries.get(chatId) ?? []
    pending.push(update)
    pendingChatEntries.set(chatId, pending)
    if (['permission', 'question', 'plan', 'error', 'turn_end'].includes(update.t)) flushChatEntries()
    else chatEntryTimer ??= setTimeout(flushChatEntries, 16)
    return
  }
  if (channel === 'chat:busy' && !payload.busy) flushChatEntries()
  const chats = get().chats
  if (channel === 'chat:meta') {
    const c = chats[payload.id]
    if (c) {
      set({ chats: { ...chats, [payload.id]: { ...c, meta: payload } } })
      followMeta(payload, c.meta)
    }
  } else if (channel === 'chat:bg') {
    const lb = get().liveBgs
    set({ liveBgs: { ...lb, [payload.chatId]: { ...lb[payload.chatId], [payload.bg.id]: payload.bg } } })
  } else if (channel === 'chat:workflow') {
    const lf = get().liveFlows
    set({ liveFlows: { ...lf, [payload.chatId]: { ...lf[payload.chatId], [payload.wf.id]: payload.wf } } })
  } else if (channel === 'chat:busy') {
    if (!payload.busy) dropFlow(payload.chatId), steered(payload.chatId), clearLiveText(payload.chatId)
    const c = chats[payload.chatId]
    const pid = c?.meta.projectId
    if (!payload.busy && c?.busy && !c.meta.loop && pid && !get().sides.some((s) => s.pid === pid) && !get().doneTabs.includes(pid)) set({ doneTabs: [...get().doneTabs, pid] })
    if (c) set({ chats: { ...chats, [payload.chatId]: { ...c, busy: payload.busy } } })
    // Interrupting a running session during deletion must not start its next queued prompt.
    const pending = pid && deleting.get(pid)
    const stopping = pending && (pending.has(payload.chatId) || (c?.meta.lead && pending.has(c.meta.lead.chatId)))
    const next = !stopping && !payload.busy && !c?.meta.team?.paused && c?.queue?.[0] // a paused orchestrator holds its queue until Resume
    if (next) {
      unqueue(payload.chatId, 0)
      send(payload.chatId, next.text, next.imgs)
    }
  } else if (channel === 'chat:reload') {
    // another computer's longer copy of this chat (sync)
    flushChatEntries()
    if (chats[payload.chatId]) void call('chats:get', payload.chatId).then((c) => c?.meta && !deletedChats.has(payload.chatId) && (pendingChatEntries.delete(payload.chatId), clearLiveText(payload.chatId), set({ chats: { ...get().chats, [payload.chatId]: { ...get().chats[payload.chatId], ...c } } })))
  } else if (channel === 'sync:arrived') {
    // chats from other computers: into the sidebars of the projects loaded here (the rest get them when opened)
    for (const pid of payload as string[]) if (get().ws[pid]) void syncHistory(pid)
  } else if (channel === 'chat:error') toast(payload.text)
  else if (channel === 'accounts:changed') void refreshAccounts() // a login made in a pane, models the CLIs reported
  else if (channel === 'agents:outdated') set({ outdated: payload })
  else if (channel === 'limits') set({ limits: payload })
  else if (channel === 'mcp:call') answerMcp(payload)
  else if (channel === 'chat:reveal') revealChat(payload.projectId, payload.chatId)
  else if (channel === 'code:open') void openInCode(payload.projectId, payload.path)
  else if (channel === 'files:open') void takeFiles()
  else if (channel === 'workflows:changed') refreshWorkflows()
  else if (channel === 'inbox') set({ inbox: payload })
  else if (channel === 'brain') set({ brain: payload })
  else if (channel === 'teams:changed') refreshTeams()
  else if (channel === 'workflows:reveal') openWorkflow(payload.workflowId, payload.chatId)
  else if (channel === 'meetings:changed') {
    void refreshMeetings()
    void refreshTasks().catch(() => {})
    void refreshCal() // the labels guessed from them may change
  }
  else if (channel === 'cal:changed') void refreshCal()
  else if (channel === 'cal:nudge') set({ calNudge: payload })
  else if (channel === 'cal:home') set({ view: 'meetings', meetSel: { id: null } })
  else if (channel === 'quick:changed') void refreshQuick()
  else if (channel === 'phone:opened') void keepInSessions(payload) // a chat started from Phone access: in the sidebar, the window stays where it is
  else if (channel === 'phone:reopened') { if (!get().projects.some((p) => p.id === payload.id)) set({ projects: [...get().projects, payload] }) }
  else if (channel === 'phone:favorite') void favoriteChat(payload.meta, payload.on)
  else if (channel === 'phone:changed') void loadWs(payload.meta.projectId).then(() => followMeta(payload.meta, payload.was)) // in a project not loaded here, chat:meta found no session to change
  else if (channel === 'phone:state') set({ phone: payload })
  else if (channel === 'prs:changed') refreshPrs()
  else if (channel === 'meetings:open') openMeeting(payload.id)
  else if (channel === 'cal:record') void import('../meetings/Calendar').then((m) => m.record(payload)) // asks first when it isn't about to start
  else if (channel === 'prs:open') payload.repo ? openPr(payload.repo, payload.number) : set({ view: 'review' })
  else if (channel === 'meetings:prompt') set({ view: 'meetings', meetSel: { id: 'new', title: payload.title || undefined } })
  else if (channel === 'meeting:state') {
    meetingRevision++
    const s = payload as MeetingState
    if (s.status === 'stopped' || s.status === 'error') {
      set({ meetLive: null })
      if (s.error) toast(s.error)
    } else {
      const cur = get().meetLive
      const level = cur?.id !== s.id || s.status === 'paused' ? { me: 0, them: 0 } : s.micMuted ? { ...get().meetLevel, me: 0 } : get().meetLevel
      set({ meetLevel: level, meetLive: { vol: { me: '', them: '' }, lines: [], ...(cur?.id === s.id ? cur : {}), ...s } })
    }
  } else if (channel === 'meeting:level' || channel === 'meeting:warn' || channel === 'meeting:ended' || channel === 'meeting:quiet') {
    const cur = get().meetLive
    if (!cur || cur.id !== payload.id) return
    if (channel === 'meeting:ended') set({ meetLive: { ...cur, ended: payload.until, endWhy: payload.why } })
    else if (channel === 'meeting:quiet') set({ meetLive: { ...cur, quiet: payload.until } })
    else if (channel === 'meeting:warn') set({ meetLive: { ...cur, warn: payload.text, lang: payload.lang ?? cur.lang } }) // lang: it switched by itself
    else set({ meetLevel: { me: payload.me, them: payload.them } })
  } else if (channel === 'meeting:segment') {
    const cur = get().meetLive
    if (!cur || cur.id !== payload.id) return
    const who = payload.who as 'me' | 'them'
    set({ meetLive: { ...cur, vol: { ...cur.vol, [who]: payload.final ? '' : payload.text }, lines: payload.final && payload.text ? [...cur.lines, payload.text] : cur.lines } })
  }
}

