// MCP tools that need the pane layout. Main forwards them here as `mcp:call` events; they run the same
// actions as the UI, so an agent's pane goes through the same lifecycle as one opened by hand.
import { call } from '../api'
import { get, curSession } from './store'
import { addPane, closePane, flushWs, loadWs, showProject, switchSession } from './actions'
import { leaves } from '../panes/tree'
import type { ModelChoice, Project } from '../../shared/types'

async function workspace(projectId: string) {
  if (!get().projects.some((p) => p.id === projectId)) throw new Error(`No open project ${projectId}. See projects_list.`)
  await loadWs(projectId)
  const w = get().ws[projectId]
  return {
    projectId,
    sessions: w.sessions.map((s) => {
      const shown = leaves(s.tree)
      return {
        sessionId: s.id,
        name: s.name,
        current: s.id === w.cur,
        panes: s.panes.flatMap((sid) => {
          const p = w.panes[sid]
          if (!p) return []
          const c = p.chatId ? get().chats[p.chatId] : undefined
          return [{
            paneId: sid,
            kind: p.kind,
            name: p.name,
            visible: shown.includes(sid),
            focused: s.focus === sid,
            ...(p.ptyId && { ptyId: p.ptyId, cmd: p.cmd }),
            ...(p.chatId && { chatId: p.chatId, busy: !!c?.busy, done: !!c?.meta.done }),
          }]
        }),
      }
    }),
  }
}

const tools: Record<string, (a: any) => Promise<unknown> | unknown> = {
  project_open: async (p: Project) => {
    await showProject(p)
    return null
  },
  workspace_get: ({ projectId }: { projectId: string }) => workspace(projectId),
  shell_run: async ({ projectId, cmd, name }: { projectId: string; cmd?: string; name?: string }) => {
    await workspace(projectId)
    const pane = await addPane(projectId, 'shell', { cmd, name })
    return { paneId: pane!.sid, ptyId: pane!.ptyId }
  },
  chat_start: async ({ projectId, prompt, model }: { projectId: string; prompt: string; model?: ModelChoice }) => {
    await workspace(projectId)
    const pane = await addPane(projectId, 'chat', { model })
    if (!pane?.chatId) throw new Error('No Claude or Codex account is set up in the app yet.')
    await call('chats:send', pane.chatId, prompt)
    return { paneId: pane.sid, chatId: pane.chatId }
  },
  // Not MCP tools: main's quit flow uses the same round trip (these names are never registered with the MCP server).
  app_save_all: async () => (await import('../code/codeStore')).saveDirty(),
  app_flush: async () => { await flushWs(); await call('chats:flush') },
  pane_close: async ({ projectId, paneId }: { projectId: string; paneId: number }) => {
    await workspace(projectId)
    const w = get().ws[projectId]
    const s = w.sessions.find((x) => x.panes.includes(paneId) || leaves(x.tree).includes(paneId))
    if (!s || !w.panes[paneId]) throw new Error(`No pane ${paneId} in that project. See workspace_get.`)
    // closePane acts on the current session, so show the pane's session first
    if (curSession(w)?.id !== s.id) switchSession(projectId, s.id)
    closePane(projectId, paneId)
    return null
  },
}

export async function answerMcp({ reqId, name, args }: { reqId: string; name: string; args: any }) {
  try {
    const fn = tools[name]
    if (!fn) throw new Error(`Unknown tool ${name}`)
    call('mcp:reply', reqId, { value: await fn(args) })
  } catch (e: any) {
    call('mcp:reply', reqId, { error: e?.message ?? String(e) })
  }
}
