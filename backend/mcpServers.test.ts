import { beforeEach, expect, test, vi } from 'vitest'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { appServerCall, codexCli } from './agents/codex'
import { liveMcp, send } from './chats'
import { desktop } from '../sidecar/host'

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }))
vi.mock('../sidecar/host', () => ({ app: { packaged: false }, desktop: { open: vi.fn() } }))
vi.mock('./agents/codex', () => ({ appServerCall: vi.fn(), codexCli: vi.fn(), distrust: (cwd: string) => ['-c', `distrust ${cwd}`] }))
const fake = vi.hoisted(() => ({ chats: [] as { id: string; cwd: string; ask?: object }[] }))
vi.mock('./chats', () => ({ liveMcp: vi.fn(() => []), send: vi.fn(), allChats: () => fake.chats, cwdOfChat: (id: string) => fake.chats.find((c) => c.id === id)!.cwd, untrustedIn: (m: { ask?: object }) => !!m.ask }))
vi.mock('./accounts', () => ({ getAccount: (id: string) => ({ id, provider: id.split('-')[0] }) }))
const { act, list } = await import('./mcpServers')

beforeEach(() => vi.clearAllMocks())

test('Claude: lists the servers, and an action hits the probe and the running turns, then lists again', async () => {
  let figma = 'failed'
  const q = {
    mcpServerStatus: async () => [{ name: 'figma', status: figma, error: figma === 'failed' ? 'boom' : undefined, scope: 'project' }],
    reconnectMcpServer: vi.fn(async () => void (figma = 'connected')),
    toggleMcpServer: vi.fn(async () => {}),
  }
  vi.mocked(query).mockReturnValue(q as any)
  const turn = { reconnect: vi.fn(), toggle: vi.fn() }
  vi.mocked(liveMcp).mockReturnValue([turn])
  expect(await list('p', '/repo', 'claude-a')).toEqual([{ name: 'figma', status: 'failed', error: 'boom', scope: 'project', tools: [] }])
  expect(await act('p', '/repo', 'claude-a', 'figma', 'reconnect')).toEqual([{ name: 'figma', status: 'connected', scope: 'project', tools: [] }])
  expect(turn.reconnect).toHaveBeenCalledWith('figma')
  await act('p', '/repo', 'claude-a', 'figma', 'disable')
  expect(q.toggleMcpServer).toHaveBeenCalledWith('figma', false)
  expect(turn.toggle).toHaveBeenCalledWith('figma', false)
  expect(query).toHaveBeenCalledTimes(1) // one probe, reused
  expect(send).toHaveBeenLastCalledWith('mcpsrv:status', { projectId: 'p', accountId: 'claude-a', servers: [{ name: 'figma', status: 'connected', scope: 'project', tools: [] }] })
})

test('Claude: in a PR checkout, only the user settings are loaded (its .mcp.json and hooks are its author\'s)', async () => {
  vi.mocked(query).mockReturnValue({ mcpServerStatus: async () => [] } as any)
  fake.chats = [{ id: 'c', cwd: '/reviews/pr-1', ask: {} }]
  await list('p', '/reviews/pr-1', 'claude-a')
  expect(vi.mocked(query).mock.lastCall![0].options!.settingSources).toEqual(['user'])
  await list('p', '/mine', 'claude-a')
  expect(vi.mocked(query).mock.lastCall![0].options!.settingSources).toEqual(['user', 'project', 'local'])
})

const STATUS = { data: [
  { name: 'atlassian', runtimeStatus: null, tools: { search: {} }, toolsError: null, authStatus: 'oAuth', pluginId: null },
  { name: 'linear', runtimeStatus: null, tools: {}, toolsError: null, authStatus: 'notLoggedIn', pluginId: null },
  { name: 'repl', runtimeStatus: null, tools: {}, toolsError: 'spawn ENOENT', authStatus: 'unsupported', pluginId: null },
  { name: 'code-review', runtimeStatus: null, tools: {}, toolsError: null, authStatus: 'unsupported', pluginId: 'code-review@openai-bundled' },
] }
const CONFIG = [{ name: 'atlassian', enabled: true }, { name: 'linear', enabled: true }, { name: 'repl', enabled: true }, { name: 'code-review', enabled: false }, { name: 'old', enabled: false }]

test('Codex: maps sign-in, tool discovery and config.toml into statuses', async () => {
  vi.mocked(appServerCall).mockResolvedValue(STATUS)
  vi.mocked(codexCli).mockResolvedValue(JSON.stringify(CONFIG))
  expect(await list('p', '/repo', 'codex-a')).toEqual([
    { name: 'atlassian', status: 'connected', scope: 'config.toml', tools: ['search'], oauth: true },
    { name: 'linear', status: 'needs-auth', scope: 'config.toml', tools: [] },
    { name: 'repl', status: 'failed', error: 'spawn ENOENT', scope: 'config.toml', tools: [] },
    { name: 'code-review', status: 'disabled', scope: 'code-review', tools: [] },
    { name: 'old', status: 'disabled', scope: 'config.toml', tools: [] },
  ])
})

test("Codex: in a PR checkout, every command is told the folder isn't trusted (its .codex servers aren't started)", async () => {
  vi.mocked(appServerCall).mockResolvedValue(STATUS)
  vi.mocked(codexCli).mockResolvedValue(JSON.stringify(CONFIG))
  fake.chats = [{ id: 'c', cwd: '/reviews/pr-1', ask: {} }]
  await list('p', '/reviews/pr-1', 'codex-a')
  expect(appServerCall).toHaveBeenLastCalledWith(expect.anything(), 'mcpServerStatus/list', '/reviews/pr-1', expect.anything(), undefined, ['-c', 'distrust /reviews/pr-1'])
  expect(codexCli).toHaveBeenLastCalledWith(expect.anything(), ['-c', 'distrust /reviews/pr-1', 'mcp', 'list', '--json'], '/reviews/pr-1')
  await list('p', '/mine', 'codex-a')
  expect(appServerCall).toHaveBeenLastCalledWith(expect.anything(), 'mcpServerStatus/list', '/mine', expect.anything(), undefined, [])
})

test('Codex: disable writes config.toml, only for its own servers; sign-in waits for the browser; sign-out runs the CLI', async () => {
  vi.mocked(codexCli).mockResolvedValue(JSON.stringify(CONFIG))
  vi.mocked(appServerCall).mockImplementation(async (_a, method, _cwd, _p, until) => {
    if (method === 'config/read') return { config: { mcp_servers: { atlassian: {} } } }
    if (method === 'mcpServer/oauth/login') return (until!.result({ authorizationUrl: 'https://auth' }), { success: true })
    return STATUS
  })
  await act('p', '/repo', 'codex-a', 'atlassian', 'disable')
  expect(appServerCall).toHaveBeenCalledWith(expect.anything(), 'config/value/write', '/repo', { keyPath: 'mcp_servers.atlassian.enabled', value: false, mergeStrategy: 'replace' }, undefined, [])
  await expect(act('p', '/repo', 'codex-a', 'code-review', 'enable')).rejects.toThrow(/plugin/)
  await act('p', '/repo', 'codex-a', 'linear', 'login')
  expect(desktop.open).toHaveBeenCalledWith('https://auth')
  await act('p', '/repo', 'codex-a', 'atlassian', 'logout')
  expect(codexCli).toHaveBeenCalledWith(expect.anything(), ['mcp', 'logout', 'atlassian'], '/repo')
})
