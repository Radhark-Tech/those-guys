import type { Calls, CallName } from '../shared/api'
import { slashPath } from '../shared/os'
import { t, type Lang } from '../shared/i18n'

declare global {
  interface Window {
    tg: {
      call: <K extends CallName>(name: K, ...args: Parameters<Calls[K]>) => Promise<Awaited<ReturnType<Calls[K]>>>
      on: (cb: (channel: string, payload: any) => void) => () => void
      platform: string
      pathOf: (f: File) => Promise<string> // '' when it isn't a file on disk
      lang: Lang
    }
  }
}

/** Answers to an agent's prompts, and trusting a project: only the user gives them, never a ui_* MCP tool clicking for another agent. */
const HUMAN_ONLY = new Set<string>(['chats:permission', 'chats:plan', 'chats:answer', 'projects:trust'])
let driving: { blocked: boolean } | null = null
/** Runs a ui_* tool's click or keypress; true if it tried to answer a prompt (refused). */
export const asAgent = (act: () => void) => {
  driving = { blocked: false }
  try {
    act()
    return driving.blocked
  } finally {
    driving = null
  }
}
export const call: Window['tg']['call'] = (name, ...args) => {
  if (driving && HUMAN_ONLY.has(name)) return (driving.blocked = true), Promise.reject(new Error('Only the user answers this'))
  return window.tg.call(name, ...args)
}
export const isWin = window.tg.platform === 'win32'
export const isLinux = window.tg.platform === 'linux'
export const canRecordMeetings = window.tg.platform === 'darwin' || isWin
/** The Mac recorder can keep a meeting's audio; the Windows one only transcribes. */
export const canKeepAudio = window.tg.platform === 'darwin'
/** Dictation (and meetings' screen snapshots) use macOS speech and screen capture: Mac only. */
export const canDictate = window.tg.platform === 'darwin'
/** A path from the editor (VS Code's fsPath is `c:\\x` on Windows) as the rest of the app writes it: `C:/x`. */
export const slash = (p: string) => slashPath(p, isWin)
/** This OS's names in UI text. */
export const OS = isWin
  ? { name: 'Windows', files: t('File Explorer'), machine: t('this PC'), viewer: t('Photos') }
  : isLinux
    ? { name: 'Linux', files: t('File manager'), machine: t('this computer'), viewer: t('Image viewer') }
    : { name: 'macOS', files: 'Finder', machine: t('this Mac'), viewer: t('Preview') }
/** Shortcut labels in this OS's spelling: ⌘W, or Ctrl+W on Windows. */
export { shortcutText as kbd } from './shortcuts'
/**
 * The app's shortcut modifier: ⌘, or Ctrl on Windows. There a terminal keeps Ctrl+letter (Ctrl+W, Ctrl+D, ...)
 * for its shell; Ctrl+digit and the rest still reach the app.
 */
export const mod = (e: { ctrlKey: boolean; metaKey: boolean; key: string; target: EventTarget | null }) =>
  isWin ? e.ctrlKey && !(/^[a-z]$/i.test(e.key) && !!(e.target as Element | null)?.closest?.('.xterm')) : e.metaKey

/** An IPC rejection's own message: the shell passes the handler's text through as it is. */
export const errText = (x: unknown) => String((x as Error)?.message ?? x)
