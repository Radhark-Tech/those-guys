// MCP tools that need the pane layout. Main forwards them here as `mcp:call` events; they run the same
// actions as the UI, so an agent's pane goes through the same lifecycle as one opened by hand.
import { asAgent, call } from '../api'
import { get, curSession } from './store'
import { addPane, closePane, flushWs, loadWs, openInCode, showProject, switchSession } from './actions'
import { leaves } from '../panes/tree'
import { FILES, type ModelChoice, type Project } from '../../shared/types'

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

/* ---------- ui_* (dev builds): read and drive the page the way a user would ---------- */

const PICK = 'button, a[href], input, select, textarea, [role=button], [role=tab], [role=menuitem], [role=option], [role=dialog], [role=status], [contenteditable=true]'
const shown = (el: Element) => el.checkVisibility({ visibilityProperty: true }) // not in a view kept hidden (App's Body), fixed ones too
const clip = (s: string, n = 80) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const labelOf = (el: Element) =>
  clip((el.getAttribute('aria-label') || (el as HTMLElement).innerText || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim())

/** One line per thing a user could see and use, each with a ref for ui_click/ui_type/ui_file. Refs last until the next snapshot. */
function snapshot(within?: string) {
  const root = within ? document.querySelector(within) : document.body
  if (!root) throw new Error(`Nothing matches ${within}`)
  document.querySelectorAll('[data-tg-ref]').forEach((el) => el.removeAttribute('data-tg-ref'))
  let n = 0
  const lines = [...root.querySelectorAll(PICK)].filter((el) => shown(el) || (el as HTMLInputElement).type === 'file').map((el) => {
    const ref = `r${++n}`
    el.setAttribute('data-tg-ref', ref)
    const i = el as HTMLInputElement
    const kind = el.getAttribute('role') ?? (el.tagName === 'INPUT' ? `input[${i.type}]` : el.tagName.toLowerCase())
    const state = [
      i.disabled && 'disabled',
      (i.type === 'checkbox' || i.type === 'radio') && (i.checked ? 'checked' : 'unchecked'),
      el.getAttribute('aria-current') === 'true' && 'current',
      el.tagName === 'SELECT' && `= ${(el as HTMLSelectElement).selectedOptions[0]?.text ?? ''}`,
      (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/checkbox|radio|file/.test(i.type))) && `= ${JSON.stringify(clip(i.value, 200))}`,
    ].filter(Boolean)
    const name = el.tagName === 'SELECT' ? el.getAttribute('aria-label') ?? '' : labelOf(el)
    return `${ref} ${kind}${name && ` "${name}"`}${state.length ? ` (${state.join(', ')})` : ''}`
  })
  const dialog = document.querySelector('[role=dialog]')
  return {
    title: document.title,
    dialog: dialog ? clip((dialog as HTMLElement).innerText.replace(/\s+/g, ' '), 400) : null,
    toast: (document.querySelector('.toast') as HTMLElement | null)?.innerText ?? null,
    elements: lines.join('\n'),
  }
}
const byRef = (ref: string) => {
  const el = document.querySelector(`[data-tg-ref="${CSS.escape(ref)}"]`) as HTMLElement | null
  if (!el) throw new Error(`No ${ref} on screen now. Take a new ui_snapshot.`)
  return el
}
/** Lets React re-render before the next snapshot reads the page. (Not requestAnimationFrame: a window in the background never gets one.) */
const settle = () => new Promise((r) => setTimeout(r, 120))
const refuse = (blocked: boolean) => {
  if (blocked) throw new Error('That answers an agent’s prompt (a permission, plan or question). Only the user does that, in the app.')
}

const tools: Record<string, (a: any) => Promise<unknown> | unknown> = {
  ui_snapshot: ({ within }: { within?: string }) => snapshot(within),
  ui_click: async ({ ref }: { ref: string }) => {
    const el = byRef(ref)
    refuse(asAgent(() => (el.focus(), el.click())))
    await settle()
    return snapshot()
  },
  ui_type: async ({ ref, text, enter }: { ref: string; text: string; enter?: boolean }) => {
    const el = byRef(ref) as HTMLInputElement
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)
    const value = field && Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set // the element's own setter, so React's onChange sees it
    if (!value && !el.isContentEditable) throw new Error(`${ref} is not a field (${el.tagName.toLowerCase()}). Take a new ui_snapshot: refs change after every action.`)
    el.focus()
    if (value) value.call(el, text)
    else el.textContent = text
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    if (enter) refuse(asAgent(() => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))))
    await settle()
    return snapshot()
  },
  ui_key: async ({ key, meta, shift, alt, ctrl }: { key: string; meta?: boolean; shift?: boolean; alt?: boolean; ctrl?: boolean }) => {
    const to = document.activeElement ?? document.body
    // xterm reads keyCode (ctrl+letter, Enter...), so fill it and code in like a real key press
    const named: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }
    const letter = /^[a-z]$/i.test(key) ? key.toUpperCase() : ''
    const keyCode = letter ? letter.charCodeAt(0) : named[key] ?? 0
    const code = letter ? `Key${letter}` : key in named ? key : ''
    refuse(asAgent(() => to.dispatchEvent(new KeyboardEvent('keydown', { key, code, keyCode, which: keyCode, metaKey: meta, shiftKey: shift, altKey: alt, ctrlKey: ctrl, bubbles: true, cancelable: true }))))
    await settle()
    return snapshot()
  },
  ui_file: async ({ ref, name, b64 }: { ref: string; name: string; b64: string }) => {
    const el = byRef(ref) as HTMLInputElement
    if (el.type !== 'file') throw new Error(`${ref} is not a file input`)
    const dt = new DataTransfer()
    dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name))
    el.files = dt.files
    el.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    await settle() // the page reads the file before it shows anything
    return snapshot()
  },
  // The page's CSP has no unsafe-eval, but loads blob: scripts
  ui_eval: async ({ code }: { code: string }) => {
    const box = ((window as any).__tgEval ??= {}) as Record<string, Promise<unknown>>
    const id = crypto.randomUUID()
    const src = URL.createObjectURL(new Blob([`window.__tgEval[${JSON.stringify(id)}] = (async () => (${code}))()`], { type: 'text/javascript' }))
    const tag = Object.assign(document.createElement('script'), { src })
    try {
      await new Promise((ok, fail) => (Object.assign(tag, { onload: ok, onerror: fail }), document.head.append(tag)))
    } finally {
      tag.remove()
      URL.revokeObjectURL(src)
    }
    if (!(id in box)) throw new Error('The code did not run (a syntax error?)')
    const v = await box[id].finally(() => delete box[id])
    return v === undefined ? null : JSON.parse(JSON.stringify(v))
  },

  project_open: async (p: Project) => {
    await showProject(p)
    return null
  },
  workspace_get: ({ projectId }: { projectId: string }) => workspace(projectId),
  shell_run: async ({ projectId, cmd, name }: { projectId: string; cmd?: string; name?: string }) => {
    await workspace(projectId)
    const pane = await addPane(projectId, 'shell', { cmd, name })
    if (!pane) throw new Error('No room for another pane in this session: close one first.')
    return { paneId: pane.sid, ptyId: pane.ptyId }
  },
  file_open: ({ projectId, path, line }: { projectId?: string; path: string; line?: number }) => openInCode(projectId ?? FILES, path, line),
  chat_start: async ({ projectId, prompt, model }: { projectId: string; prompt: string; model?: ModelChoice }) => {
    await workspace(projectId)
    const pane = await addPane(projectId, 'chat', { model })
    if (!pane) throw new Error('No room for another pane in this session: close one first.')
    if (!pane.chatId) throw new Error('No agent account is set up in the app yet.')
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
