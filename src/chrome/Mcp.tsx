import { Fragment, useEffect, useState, type ReactElement } from 'react'
import { create } from 'zustand'
import { AGENT_NAME, type McpAction, type McpServer } from '../../shared/types'
import { call, errText } from '../api'
import { popAt, useUi } from '../ui'
import { acct, acctColor, acctLogo, acctName, defaultModel, get, shown, toast, useApp } from '../state/store'
import { t } from '../../shared/i18n'

/* The MCP button beside Ports, its popover, and the /mcp card in chats (backend/mcpServers.ts does the work). */

// lists by project:account (chat:account for a chat in its own folder), from mcpsrv:list and the mcpsrv:status pushes, false when listing failed; busy by that key:server;
// asks: the failing servers the reconnect popup offers
type Ask = { id: string; aid: string; name: string }
const useMcp = create<{ lists: Record<string, McpServer[] | false>; busy: Record<string, string>; asks: Ask[] }>(() => ({ lists: {}, busy: {}, asks: [] }))
const keyOf = (pid: string, aid: string) => `${pid}:${aid}`
const failing = (s?: McpServer) => s?.status === 'failed' || s?.status === 'needs-auth'
// an ask stays while its server is still not up: a pending mid-reconnect keeps the row, so a failed result shows
const unsettled = (s?: McpServer) => !!s && s.status !== 'connected' && s.status !== 'disabled'
/**
 * The servers in a fresh list to prompt for, once per failure: a connected one is forgotten, a failing one not in prompted (keyed list key:server) is added and returned.
 * A failed one prompts only once it was seen connected (up): one that never came up, like a dev app's socket while the dev app is off, just stays in the popover.
 */
export function newlyFailing(k: string, list: McpServer[], prompted: Set<string>, up: Set<string>): McpServer[] {
  return list.filter((s) => {
    const p = `${k}:${s.name}`
    if (s.status === 'connected') (prompted.delete(p), up.add(p))
    if (!failing(s) || prompted.has(p) || (s.status === 'failed' && !up.has(p))) return false
    prompted.add(p)
    return true
  })
}
const MUTED = 'tg.mcpMuted' // server names the user said never to ask about again
const muted = () => new Set<string>(JSON.parse(localStorage.getItem(MUTED) ?? '[]'))
const PROMPTED = 'tg.mcpPrompted' // survives restarts, so a server still failing then doesn't prompt again
let prompted: Set<string> | undefined
const up = new Set<string>() // this run's servers seen connected
function setList(id: string, aid: string, servers: McpServer[] | false) {
  const k = keyOf(id, aid)
  useMcp.setState((s) => ({ lists: { ...s.lists, [k]: servers } }))
  if (!servers) return
  prompted ??= new Set(JSON.parse(localStorage.getItem(PROMPTED) ?? '[]'))
  const m = muted()
  const fresh = newlyFailing(k, servers, prompted, up).filter((x) => !m.has(x.name))
  localStorage.setItem(PROMPTED, JSON.stringify([...prompted]))
  useMcp.setState((s) => ({
    asks: [...s.asks.filter((a) => keyOf(a.id, a.aid) !== k || (unsettled(servers.find((x) => x.name === a.name)) && !fresh.some((x) => x.name === a.name))), ...fresh.map((x) => ({ id, aid, name: x.name }))],
  }))
}
const fail = (e: unknown) => toast(errText(e))
let listening = false
function listen() {
  if (listening) return
  listening = true
  window.tg.on((ch, p) => ch === 'mcpsrv:status' && setList(p.projectId, p.accountId, p.servers))
}
const loading = new Set<string>()
function load(pid: string, aid: string, chat?: string) {
  listen()
  const k = keyOf(chat ?? pid, aid)
  if (loading.has(k)) return
  loading.add(k)
  call('mcpsrv:list', pid, aid, chat)
    .then((l) => setList(chat ?? pid, aid, l), (e) => (fail(e), setList(chat ?? pid, aid, useMcp.getState().lists[k] || false)))
    .finally(() => loading.delete(k))
}

const BUSY: Record<McpAction, string> = { reconnect: t('Reconnecting…'), login: t('Waiting for browser…'), logout: t('Signing out…'), enable: t('Enabling…'), disable: t('Disabling…') }
async function act(pid: string, aid: string, name: string, a: McpAction, chat?: string) {
  const b = `${keyOf(chat ?? pid, aid)}:${name}`
  if (useMcp.getState().busy[b]) return
  useMcp.setState((s) => ({ busy: { ...s.busy, [b]: BUSY[a] } }))
  try {
    setList(chat ?? pid, aid, await call('mcpsrv:act', pid, aid, name, a, chat)) // login resolves once the browser sign-in ends
  } catch (e) {
    fail(e)
  } finally {
    useMcp.setState((s) => ({ busy: Object.fromEntries(Object.entries(s.busy).filter(([k]) => k !== b)) }))
  }
}
/** Enter on a row: its main action. */
const main = (s: McpServer): McpAction | null => (s.status === 'needs-auth' ? (s.managed ? null : 'login') : s.status === 'disabled' ? 'enable' : 'reconnect')

const PROVIDERS = ['claude', 'codex'] as const
/** A provider's account the popover shows: the default model's when it's that agent, else its first. */
function accountOf(p: (typeof PROVIDERS)[number]) {
  const m = defaultModel()
  if (m && acct(m.accountId)?.account.provider === p) return m.accountId
  return get().accounts.find((a) => a.account.provider === p)?.account.id
}

const Ic = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const RE = 'M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6'
const OUT = 'M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3M16 8l4 4-4 4M20 12H10'
const POW = 'M12 3v8M6.3 6.8a8 8 0 1 0 11.4 0'
const PLUG = 'M9 3v4M15 3v4M7 7h10v3a5 5 0 0 1-10 0zM12 15v3a3 3 0 0 1-3 3H7'
const LABEL: Record<McpServer['status'], string> = { connected: t('connected'), failed: t('failed'), 'needs-auth': t('needs sign-in'), pending: t('connecting'), disabled: t('disabled') }
const CLS: Record<McpServer['status'], string> = { connected: '', failed: 'failed', 'needs-auth': 'auth', pending: 'pending', disabled: 'off' }
const FAILED = t("Couldn't list servers.")
const HINT = t('Changes reach running chats from their next message; a running Claude turn reconnects now.')

function Row({ pid, aid, chat, s }: { pid: string; aid: string; chat?: string; s: McpServer }) {
  const busy = useMcp((x) => x.busy[`${keyOf(chat ?? pid, aid)}:${s.name}`])
  const st = s.status
  const go = (a: McpAction) => () => act(pid, aid, s.name, a, chat)
  const sub = [s.scope, st === 'connected' && t('{n} tools', { n: s.tools.length })].filter(Boolean).join(' · ')
  const det = st === 'failed' ? s.error
    : st === 'needs-auth' ? (s.managed ? t('Connected through claude.ai; sign in there.') : t('Sign in opens your browser; this list updates when it finishes.'))
    : st === 'connected' ? s.tools.join(', ')
    : st === 'disabled' ? t('Off. Chats start without it.')
    : t('Starting…')
  return (
    <div className={`po-row mcp ${CLS[st]}${busy ? ' stopping' : ''}`} tabIndex={0}
      onKeyDown={(e) => { const a = main(s); if (e.key === 'Enter' && e.target === e.currentTarget && a) act(pid, aid, s.name, a, chat) }}>
      <span className="who">{s.name}{sub && <i>{sub}</i>}</span>
      {busy ? (
        <button className="po-stopping" disabled><span className="spin" />{busy}</button>
      ) : (
        <>
          <span className="st"><i className="d" />{LABEL[st]}</span>
          <span className="x">
            {st === 'needs-auth' && (s.managed
              ? <button className="po-ic po-expose" title={t('Connectors are signed in on claude.ai')} onClick={() => window.open('https://claude.ai/settings/connectors')}>{t('Manage on claude.ai')}</button>
              : <button className="po-ic po-expose" title={t('Sign in in your browser')} onClick={go('login')}>{t('Sign in')}</button>)}
            {st !== 'disabled' && st !== 'needs-auth' && <button className="po-ic" title={t('Reconnect')} onClick={go('reconnect')}><Ic d={RE} /></button>}
            {s.oauth && st === 'connected' && <button className="po-ic" title={t('Sign out')} onClick={go('logout')}><Ic d={OUT} /></button>}
            {!s.fixed && <button className="po-ic" title={st === 'disabled' ? t('Enable') : t('Disable')} onClick={go(st === 'disabled' ? 'enable' : 'disable')}><Ic d={POW} /></button>}
          </span>
        </>
      )}
      {det && <div className="det">{det}</div>}
    </div>
  )
}

function McpPop() {
  const pid = useApp((s) => s.active)
  const project = useApp((s) => s.projects.find((p) => p.id === s.active)?.name)
  useApp((s) => s.accounts)
  const lists = useMcp((s) => s.lists)
  const [q, setQ] = useState('')
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const [details, setDetails] = useState(false)
  const groups = pid ? PROVIDERS.flatMap((p) => { const aid = accountOf(p); return aid ? [{ p, aid, list: lists[keyOf(pid, aid)] }] : [] }) : []
  useEffect(() => {
    if (pid) for (const g of groups) load(pid, g.aid) // fresh on every open
  }, [pid])
  const f = q.trim().toLowerCase()
  const match = (s: McpServer) => !f || s.name.toLowerCase().includes(f)
  const n = groups.reduce((n, g) => n + (g.list || []).filter(match).length, 0)
  const failed = groups.flatMap((g) => (g.list || []).filter((s) => s.status === 'failed').map((s) => () => act(pid!, g.aid, s.name, 'reconnect')))
  const open = (p: string) => !folded[p] || !!f
  return (
    <div className={details ? 'ports mcp details' : 'ports mcp'}>
      <div className="po-srch">
        <Ic d="M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M20 20l-4-4" />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('Filter servers in {project}', { project: project ?? '' })} aria-label={t('Filter MCP servers')} />
        <span className="cnt">{n}</span>
        <button className="po-fold" title={details ? t('Fold all') : t('Unfold all')} aria-label={details ? t('Fold all') : t('Unfold all')} aria-pressed={details} onClick={() => { setDetails(!details); if (!details) setFolded({}) }}>
          <Ic d={details ? 'M7 15l5-5 5 5M7 9l5-5 5 5' : 'M7 9l5 5 5-5M7 15l5 5 5-5'} />
        </button>
      </div>
      <div className="po-list">
        {groups.map((g) => {
          const rows = (g.list || []).filter(match)
          return (
            <Fragment key={g.p}>
              <div className="po-grp">
                <button className="po-tog" onClick={() => setFolded((s) => ({ ...s, [g.p]: !s[g.p] }))} aria-expanded={open(g.p)}>
                  <Ic d={open(g.p) ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} /><i className="po-mark" style={{ color: `var(${acctColor(g.aid)})` }}>{acctLogo(g.aid)}</i>{AGENT_NAME[g.p]}<span>{rows.length}</span>
                </button>
                <span className="po-clean acct">{shown(acct(g.aid)?.account.label ?? '')}</span>
              </div>
              {open(g.p) && rows.map((s) => <Row key={s.name} pid={pid!} aid={g.aid} s={s} />)}
              {open(g.p) && !!n && !g.list && <div className="po-empty">{g.list === false ? FAILED : t('Loading…')}</div>}
            </Fragment>
          )
        })}
        {!n && <div className="po-empty">{!pid ? t('Open a project first.') : groups.some((g) => g.list === undefined) ? t('Loading…') : groups.some((g) => g.list === false) ? FAILED : f ? t('No server matches.') : t('No MCP servers are set up for this folder.')}</div>}
      </div>
      <div className="po-ft">
        <span className="hint">{HINT}</span>
        <button className="po-lnk" disabled={!failed.length} title={t('Reconnect every failed server')} onClick={() => failed.forEach((f) => f())}>
          {t('Reconnect failed')}{failed.length > 0 && <span>{failed.length}</span>}
        </button>
      </div>
    </div>
  )
}

let wasOpen = false
export function McpButton() {
  useEffect(listen, [])
  const pid = useApp((s) => s.active)
  useApp((s) => s.accounts)
  const keys = PROVIDERS.map(accountOf).flatMap((aid) => (pid && aid ? [keyOf(pid, aid)] : []))
  const bad = useMcp((s) => { const m = muted(); return keys.flatMap((k) => s.lists[k] || []).filter((x) => failing(x) && !m.has(x.name)).length })
  return (
    <button className="portsbtn mcp" title={t('MCP servers')} aria-label={t('MCP servers')}
      onMouseDownCapture={() => (wasOpen = (useUi.getState().pop?.node as ReactElement | undefined)?.type === McpPop)} // a click on the button again closes it (the outside click already did)
      onClick={(e) => !wasOpen && popAt(e.currentTarget, <McpPop />)}>
      <svg viewBox="0 0 24 24" aria-hidden><path d={PLUG} /></svg>
      {bad > 0 && <span className="n">{bad}</span>}
    </button>
  )
}

/** /mcp in a chat: that account's servers for the chat's folder (chat set when it has its own), listed unless already known; ↑↓ walk them, enter acts, esc dismisses. */
export function McpCard({ pid, aid, chat }: { pid: string; aid: string; chat?: string }) {
  const list = useMcp((s) => s.lists[keyOf(chat ?? pid, aid)])
  const project = useApp((s) => (chat && s.chats[chat]?.meta.cwd?.split('/').pop()) || s.projects.find((p) => p.id === pid)?.name || '')
  const [gone, setGone] = useState(false)
  useEffect(() => {
    if (!useMcp.getState().lists[keyOf(chat ?? pid, aid)]) load(pid, aid, chat) // pushes keep it fresh after
  }, [pid, aid, chat])
  if (gone) return <div className="res">{'  ⎿  '}{t('Dismissed')}</div>
  return (
    <div className="box ask mcpc" style={{ ['--ac' as any]: `var(${acctColor(aid)})` }} onKeyDown={(e) => {
      const r = (e.target as HTMLElement).closest('.po-row')
      if (!r) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        ;((e.key === 'ArrowDown' ? r.nextElementSibling : r.previousElementSibling) as HTMLElement | null)?.focus()
      }
      if (e.key === 'Escape') setGone(true)
    }}>
      <div className="q"><span className="chip">MCP</span>{list ? t('{n} servers for {project}', { n: list.length, project }) : list === false ? FAILED : t('Loading…')} · {acctName(aid)}</div>
      <div className="ports">
        <div className="po-list">
          {list && list.map((s) => <Row key={s.name} pid={pid} aid={aid} chat={chat} s={s} />)}
          {list && !list.length && <div className="po-empty">{t('No MCP servers are set up for this folder.')}</div>}
        </div>
      </div>
      <div className="hint">{HINT}<br />{[t('↑↓ to move'), t('enter to reconnect or sign in'), t('esc to dismiss')].join(' · ')}</div>
    </div>
  )
}

/** The popup under the chrome bar offering to reconnect servers that just failed: once per failure, closing or acting on it is the answer. */
export function McpAsk() {
  useEffect(listen, [])
  const asks = useMcp((s) => s.asks)
  const lists = useMcp((s) => s.lists)
  useApp((s) => s.accounts)
  const rows = asks.flatMap((a) => {
    const s = (lists[keyOf(a.id, a.aid)] || []).find((x) => x.name === a.name)
    return s && unsettled(s) ? [{ a, s }] : []
  })
  if (!rows.length) return null
  return (
    <div className="mcpask" role="status">
      <div className="ports mcp">{rows.map(({ a, s }) => <AskRow key={`${a.id}:${a.aid}:${a.name}`} a={a} s={s} />)}</div>
    </div>
  )
}

function AskRow({ a, s }: { a: Ask; s: McpServer }) {
  const busy = useMcp((x) => x.busy[`${keyOf(a.id, a.aid)}:${a.name}`])
  const close = () => useMcp.setState((x) => ({ asks: x.asks.filter((y) => y !== a) }))
  const mute = () => {
    localStorage.setItem(MUTED, JSON.stringify([...muted().add(a.name)]))
    useMcp.setState((x) => ({ asks: x.asks.filter((y) => y.name !== a.name) }))
  }
  const chat = get().projects.some((p) => p.id === a.id) ? undefined : a.id // a chat in its own folder lists under its id
  const go = main(s)
  return (
    <div className={`po-row mcp ${CLS[s.status]}${busy ? ' stopping' : ''}`}>
      <Ic d={PLUG} />
      <span className="who">{s.name}</span>
      {busy ? (
        <button className="po-stopping" disabled><span className="spin" />{busy}</button>
      ) : go ? (
        <button className="po-ic po-expose" onClick={() => act(a.id, a.aid, s.name, go, chat)}>{go === 'login' ? t('Sign in') : t('Reconnect')}</button>
      ) : (
        <button className="po-ic po-expose" title={t('Connectors are signed in on claude.ai')} onClick={() => (window.open('https://claude.ai/settings/connectors'), close())}>{t('Manage on claude.ai')}</button>
      )}
      <button className="po-ic po-expose" title={t('Never ask about {name} again', { name: s.name })} onClick={mute}>{t('Don’t ask again')}</button>
      <button className="po-ic" title={t('Dismiss')} aria-label={t('Dismiss')} onClick={close}><Ic d="M6 6l12 12M18 6L6 18" /></button>
      <div className="det">{acctName(a.aid)} · {s.status === 'failed' ? s.error || LABEL.failed : LABEL['needs-auth']}</div>
    </div>
  )
}
