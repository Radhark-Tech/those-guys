// The MCP servers Claude and Codex chats use (not the app's own server, that's mcp.ts): what /mcp and the MCP button show and do.
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import { desktop } from '../sidecar/host'
import type { Account, McpAction, McpServer } from '../shared/types'
import { getAccount } from './accounts'
import { claudeServer, controlQuery, toldAuth } from './agents/claude'
import { appServerCall, codexCli, distrust } from './agents/codex'
import { strange } from './trust'
import { allChats, cwdOfChat, liveMcp, send, untrustedIn } from './chats'
import { t } from '../shared/i18n'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ponytail: one idle Claude CLI per account and folder, closed after a minute unused; settings edited meanwhile show once it closes.
const probes = new Map<string, { q: Query; close: () => void; timer?: ReturnType<typeof setTimeout> }>()
function probe(a: Account, cwd: string, untrusted: boolean) {
  const key = `${a.id}:${cwd}:${untrusted}`
  let p = probes.get(key)
  if (!p) probes.set(key, (p = controlQuery(a, cwd, untrusted)))
  clearTimeout(p.timer)
  const it = p
  p.timer = setTimeout(() => (probes.delete(key), it.close()), 60_000)
  return p
}
/** Someone else's code is in this folder (a PR's checkout, a project not trusted yet): the servers it sets up itself aren't started for a look at the list. */
const untrustedAt = (cwd: string) => strange(cwd) || allChats().some((m) => untrustedIn(m) && cwdOfChat(m.id) === cwd)
/** A probe whose request failed is dropped (only that one, if a newer one replaced it), so the next call starts a fresh CLI. */
async function claude<T>(a: Account, cwd: string, f: (q: Query) => Promise<T>): Promise<T> {
  const untrusted = untrustedAt(cwd)
  const p = probe(a, cwd, untrusted)
  try {
    return await f(p.q)
  } catch (err) {
    const key = `${a.id}:${cwd}:${untrusted}`
    if (probes.get(key) === p) (clearTimeout(p.timer), p.close(), probes.delete(key))
    throw err
  }
}

async function claudeList(a: Account, cwd: string): Promise<McpServer[]> {
  let all = await claude(a, cwd, (q) => q.mcpServerStatus())
  for (let i = 0; i < 30 && all.some((s) => s.status === 'pending'); i++) all = (await sleep(500), await claude(a, cwd, (q) => q.mcpServerStatus()))
  return all.map(claudeServer)
}

/**
 * The CLI catches the OAuth redirect on localhost and reconnects; a claude.ai connector is authorized on claude.ai, so it's
 * reconnected here. Changes persist (the CLI keeps disabled servers per project), and a running turn gets them too.
 */
async function claudeAct(a: Account, cwd: string, name: string, action: McpAction) {
  const live = liveMcp(a.id, cwd)
  if (action === 'enable' || action === 'disable') {
    await claude(a, cwd, (q) => q.toggleMcpServer(name, action === 'enable'))
    return live.forEach((l) => l.toggle(name, action === 'enable'))
  }
  // ponytail: mcpAuthenticate and mcpClearAuth are in the SDK but not its types; if they go away, only Reconnect and the toggle work.
  if (action === 'logout') await claude(a, cwd, (q) => (q as any).mcpClearAuth(name))
  if (action === 'login') {
    const r: { authUrl?: string; callbackExpected?: boolean } = await claude(a, cwd, (q) => (q as any).mcpAuthenticate(name))
    if (r.authUrl) void desktop.open(r.authUrl)
    let status = 'needs-auth'
    for (const until = Date.now() + 5 * 60_000; status === 'needs-auth' && Date.now() < until; ) {
      await sleep(3000)
      if (r.authUrl && !r.callbackExpected) await claude(a, cwd, (q) => q.reconnectMcpServer(name).catch(() => {}))
      status = (await claude(a, cwd, (q) => q.mcpServerStatus())).find((x) => x.name === name)?.status ?? status
    }
    if (status !== 'connected') throw new Error(t('{server} is still not signed in.', { server: name }))
    toldAuth.delete(`${a.id}:${name}`)
  }
  // a failed reconnect shows as the server's error in the list
  if (action === 'reconnect') await claude(a, cwd, (q) => q.reconnectMcpServer(name).catch(() => {}))
  live.forEach((l) => l.reconnect(name))
}

/** Codex's statuses; without a thread there's no runtime status, so sign-in and tool discovery tell. */
const RUNTIME: Record<string, McpServer['status']> = { connected: 'connected', authenticationRequired: 'needs-auth', failed: 'failed', cancelled: 'failed', starting: 'pending', notStarted: 'pending', disabled: 'disabled' }
type CodexConfig = { name: string; enabled: boolean }

/** Flags for every codex command the panel runs in `cwd`: none, or the ones that keep an untrusted folder's own settings out. */
const codexFlags = (cwd: string) => (untrustedAt(cwd) ? distrust(cwd) : [])

async function codexList(a: Account, cwd: string): Promise<McpServer[]> {
  // each call starts a fresh app-server, which connects every server: that's Codex's reconnect
  const [r, config] = await Promise.all([
    appServerCall(a, 'mcpServerStatus/list', cwd, { detail: 'toolsAndAuthOnly' }, undefined, codexFlags(cwd)),
    codexConfig(a, cwd),
  ])
  const out: McpServer[] = r.data.map((s: any): McpServer => {
    const c = config.find((x) => x.name === s.name)
    return {
      name: s.name,
      status: c && !c.enabled ? 'disabled' : RUNTIME[s.runtimeStatus] ?? (s.authStatus === 'notLoggedIn' ? 'needs-auth' : s.toolsError ? 'failed' : 'connected'),
      ...(s.toolsError && { error: s.toolsError }),
      ...((s.pluginId || c) && { scope: s.pluginId ? s.pluginId.split('@')[0] : 'config.toml' }),
      tools: Object.keys(s.tools ?? {}),
      ...(s.authStatus === 'oAuth' && { oauth: true }),
      ...(!c && { fixed: true }),
    }
  })
  return [...out, ...config.filter((c) => !c.enabled && !out.some((s) => s.name === c.name)).map((c): McpServer => ({ name: c.name, status: 'disabled', scope: 'config.toml', tools: [] }))]
}
/** The servers config.toml and plugins set up, with whether each is on. */
const codexConfig = (a: Account, cwd: string): Promise<CodexConfig[]> => codexCli(a, [...codexFlags(cwd), 'mcp', 'list', '--json'], cwd).then((o) => JSON.parse(o)).catch(() => [])

async function codexAct(a: Account, cwd: string, name: string, action: McpAction) {
  if (action === 'enable' || action === 'disable') {
    // only config.toml's own servers: a plugin's or ChatGPT's has no entry there, and writing one would leave a broken server
    if (!(await appServerCall(a, 'config/read', cwd, { cwd }, undefined, codexFlags(cwd))).config?.mcp_servers?.[name]) throw new Error(t('{server} comes with a Codex plugin or app; turn it on or off there.', { server: name }))
    await appServerCall(a, 'config/value/write', cwd, { keyPath: `mcp_servers.${name}.enabled`, value: action === 'enable', mergeStrategy: 'replace' }, undefined, codexFlags(cwd))
  }
  if (action === 'logout') await codexCli(a, [...codexFlags(cwd), 'mcp', 'logout', name], cwd)
  if (action === 'login') {
    const done = await appServerCall(a, 'mcpServer/oauth/login', cwd, { name }, { method: 'mcpServer/oauthLogin/completed', result: (r) => void desktop.open(r.authorizationUrl), ms: 5 * 60_000 }, codexFlags(cwd))
    if (!done.success) throw new Error(t('Sign-in to {server} failed: {error}', { server: name, error: done.error ?? '' }))
  }
}

const accountOf = (accountId: string) => {
  const a = getAccount(accountId)
  return a && (a.provider === 'claude' || a.provider === 'codex') ? a : null
}

/** One account's servers in a project, sent to every window as `mcpsrv:status` too. */
export async function list(projectId: string, cwd: string, accountId: string): Promise<McpServer[]> {
  const a = accountOf(accountId)
  const servers = !a ? [] : a.provider === 'claude' ? await claudeList(a, cwd) : await codexList(a, cwd)
  send('mcpsrv:status', { projectId, accountId, servers })
  return servers
}

/** Changes reach chats from their next message; a running Claude turn is reconnected or switched now. */
export async function act(projectId: string, cwd: string, accountId: string, name: string, action: McpAction): Promise<McpServer[]> {
  const a = accountOf(accountId)
  if (a?.provider === 'claude') await claudeAct(a, cwd, name, action)
  else if (a) await codexAct(a, cwd, name, action)
  return list(projectId, cwd, accountId)
}
