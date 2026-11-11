import { create } from 'zustand'
import { call, errText } from '../api'
import { get, toast } from '../state/store'
import { newDeskChat } from '../state/actions'
import { QUICK, type DeskSource, type ModelChoice } from '../../shared/types'
import { t } from '../../shared/i18n'

/** Something brought into a chat: a folder it may read, a ticket's text, a file. It stays as the chat's source. */
export type Att = DeskSource

// Like existing chat drafts, the new-chat draft outlives navigation, including uploads in flight.
export const useDeskDraft = create<{
  text: string; imgs: string[]; atts: Att[]; uploads: number; sending: boolean
}>(() => ({ text: '', imgs: [], atts: [], uploads: 0, sending: false }))
export const setDeskDraft = useDeskDraft.setState
const quoted = (ps: string[]) => ps.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' ')
const appendFiles = (paths: string[]) => {
  if (paths.length) setDeskDraft(({ text }) => ({ text: `${text}${text && !/\s$/.test(text) ? ' ' : ''}${quoted(paths)} ` }))
}
export const addDeskStarter = (starter: string) => setDeskDraft(({ text }) => ({ text: text.trim() ? `${text}\n\n${starter}` : starter }))

export async function addDeskFiles(files: File[]) {
  if (useDeskDraft.getState().sending) return
  setDeskDraft((s) => ({ uploads: s.uploads + 1 }))
  try {
    for (const file of files) {
      if (file.size > 50 * 1024 * 1024) { toast(t('{name} is over 50 MB; copy it into the project instead.', { name: file.name })); continue }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        if (/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
          const name = await call('chats:image', QUICK, bytes, file.type.slice(6))
          setDeskDraft((s) => ({ imgs: [...s.imgs, name] }))
        } else appendFiles([await call('chats:file', QUICK, file.name, bytes)])
      } catch (err) { toast(errText(err)) }
    }
  } finally { setDeskDraft((s) => ({ uploads: s.uploads - 1 })) }
}

export async function pickDeskFiles() {
  if (useDeskDraft.getState().sending) return
  setDeskDraft((s) => ({ uploads: s.uploads + 1 }))
  try {
    const r = await call('chats:pick', QUICK)
    r.big.forEach((name) => toast(t('{name} is over 50 MB; copy it into the project instead.', { name })))
    setDeskDraft((s) => ({ imgs: [...s.imgs, ...r.images] }))
    appendFiles(r.paths)
  } catch (err) { toast(errText(err)) }
  finally { setDeskDraft((s) => ({ uploads: s.uploads - 1 })) }
}

export async function submitDeskDraft(model: ModelChoice | null, said = useDeskDraft.getState().text) {
  const { imgs, atts, uploads, sending } = useDeskDraft.getState()
  if (sending || uploads || (!said.trim() && !imgs.length) || !model) return
  setDeskDraft({ sending: true })
  try {
    const id = await newDeskChat('', model)
    if (!id) return
    // a chat started from a collection's list goes in it; the sources are offered on every turn, not pasted in once
    const { deskFolder, deskCols } = get()
    if (deskCols.some((c) => c.id === deskFolder)) await call('desk:organize', id, { collection: deskFolder })
    if (atts.length) await call('desk:sources', id, atts)
    await call('chats:send', id, said.trim(), imgs)
    setDeskDraft({ text: '', imgs: [], atts: [] })
  } catch (err) { toast(errText(err)) }
  finally { setDeskDraft({ sending: false }) }
}
