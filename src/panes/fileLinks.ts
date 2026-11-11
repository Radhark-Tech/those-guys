import { call } from '../api'
import { openInCode } from '../state/actions'
import { viewImages } from '../ui'
import { QUICK } from '../../shared/types'
import { t } from '../../shared/i18n'
import { toWire } from '../../shared/wire'

export const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i
export const ARCHIVE = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i
export const DOCUMENT = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|mp4|webm|mov|m4v|mp3|wav|ogg|flac|m4a)$/i

export async function downloadFile(path: string) {
  const r = await call('fsp:read', path)
  if (!r.ok) throw new Error(r.message)
  return call('files:saveCopy', path.split(/[\\/]/).pop()!, r.value)
}

/** Chat attachments open by type; Desk documents and media use the save dialog. */
export async function openChatFile(pid: string, path: string, line?: number) {
  if (ARCHIVE.test(path) || (pid === QUICK && DOCUMENT.test(path))) return downloadFile(path)
  if (IMAGE.test(path)) {
    const r = await call('fsp:read', path)
    if (!r.ok) throw new Error(r.message)
    const ext = path.split('.').pop()!.toLowerCase()
    const mime = ext === 'svg' ? 'svg+xml' : /jpe?g/.test(ext) ? 'jpeg' : ext === 'ico' ? 'x-icon' : ext
    viewImages([{ src: `data:image/${mime};base64,${(toWire(r.value) as { $bytes: string }).$bytes}`, alt: path.split(/[\\/]/).pop()! }])
    return
  }
  return openInCode(pid, path, line)
}

/** Desk outputs belong to their chat; relative links must never search another chat's folder. */
export async function resolveDeskFile(name: string, chatId?: string, root?: string): Promise<string> {
  if (/^([a-z]:)?[\\/]/i.test(name)) return name
  name = name.replace(/^\.\//, '')
  const desk = await call('desk:dir')
  const out = `${desk}/.those-guys/out`
  const saved = name.replace(/^\.those-guys\/out\//, '')
  const paths = [
    ...(chatId ? [`${out}/${chatId.slice(0, 8)}/${saved}`] : []),
    `${root || desk}/${name}`,
    `${out}/${saved}`,
  ]
  for (const path of new Set(paths)) {
    if ((await call('fsp:probe', path)).ok) return path
  }
  throw new Error(t("{name} doesn't exist yet", { name }))
}

/** A Desk file's name in the out folder (what Artifacts lists), or null when it's elsewhere. */
export async function deskOutName(path: string): Promise<string | null> {
  const out = `${await call('desk:dir')}/.those-guys/out/`
  return path.startsWith(out) ? path.slice(out.length) : null
}
