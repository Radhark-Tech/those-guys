import { closeSync, existsSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { replaceFile } from './store'

/**
 * ARTIFACTS.md in a project's .those-guys: every artifact in its out folder on a line (when it was last written, its path, what it
 * is, the chat that made it), newest first, so an agent finds what was made before in one read instead of guessing from file names.
 * Who made what is kept beside it in artifacts.json: after each turn, the files written since it started are that chat's.
 * Both sit beside out, not in it: that folder is the user's and the agents', and any name in it could be a file of theirs.
 * Like deskVersions, it's handed the out folder and its files: chats.ts knows where a project's are and which ones count.
 */
export const OUT_INDEX = 'ARTIFACTS.md'
const MADE = 'artifacts.json'
/** Where a project's index is, from its out folder. */
export const indexPath = (out: string) => join(dirname(out), OUT_INDEX)
type File = { name: string; ts: number; size: number }
type Made = Record<string, { id: string; title: string; at: number }>

function readMade(out: string): Made {
  try {
    const j = JSON.parse(readFileSync(join(dirname(out), MADE), 'utf8'))
    return Object.fromEntries(Object.entries(j).flatMap(([name, m]: [string, any]) => (typeof m?.id === 'string' && typeof m.title === 'string' && Number.isFinite(m.at) ? [[name, { id: m.id, title: m.title, at: m.at }]] : [])))
  } catch {
    return {}
  }
}
function put(out: string, file: string, text: string) {
  const dir = dirname(out), f = join(dir, file)
  if (existsSync(f) && readFileSync(f, 'utf8') === text) return
  writeFileSync(join(dir, `.${file}.tmp`), text)
  replaceFile(join(dir, `.${file}.tmp`), f)
}

/** The files written since a turn started (`since`) are its chat's, unless a turn that ended meanwhile already took them; files that are gone leave the record. */
// ponytail: by the file's modified time, so two chats of one project working at once split their files by which turn ends first, and a copy
// that keeps an old date goes unclaimed. Read the agents' own file events if that ever matters.
export function claim(dir: string, files: File[], since: number, chat: { id: string; title: string }) {
  if (!existsSync(dir)) return
  const had = readMade(dir), now = Date.now()
  // by the file itself, not by `files`: that list can stop short of a file that's still there
  const made: Made = Object.fromEntries(Object.entries(had).filter(([name]) => existsSync(join(dir, name))))
  for (const f of files) if (f.ts >= since - 1000 && !(had[f.name] && had[f.name].at >= since)) made[f.name] = { id: chat.id, title: chat.title, at: now }
  if (Object.keys(made).length || existsSync(join(dirname(dir), MADE))) put(dir, MADE, JSON.stringify(made, null, 1))
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 120)
/** What a file is, from itself: a page's <title>, a Markdown document's first heading. Its first 8 KB only. */
function about(path: string): string {
  const kind = /\.html?$/i.test(path) ? 'html' : /\.(md|markdown|mdx)$/i.test(path) ? 'md' : ''
  if (!kind) return ''
  try {
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.alloc(8192)
      const head = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
      return flat((kind === 'html' ? /<title[^>]*>([^<]*)<\/title>/i : /^#{1,2}\s+(.+)$/m).exec(head)?.[1] ?? '')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

/** The most lines the index has, the newest: it's read whole, and each line's file is opened for what it is. */
const LISTED = 1000
const pad = (n: number) => String(n).padStart(2, '0')
const when = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` }
/** ARTIFACTS.md as the out folder stands (`files`: newest first). `titleNow`: a chat's name today, for one renamed since it made a file. Never the first thing in the folder. */
// ponytail: one line a file, ~110 bytes each (the view lists at most a thousand); by month in files of their own once that's too long to read in one go
export function write(dir: string, files: File[], titleNow: (chatId: string) => string | undefined = () => undefined) {
  if (!existsSync(dir) || (!files.length && !existsSync(indexPath(dir)))) return
  const made = readMade(dir)
  const line = (f: File) => {
    const what = about(join(dir, f.name)), by = made[f.name] && flat(titleNow(made[f.name].id) ?? made[f.name].title)
    return `- ${when(f.ts)} · \`${f.name}\`${what ? ` · "${what}"` : ''}${by ? ` · chat: ${by}` : ''}`
  }
  const listed = files.slice(0, LISTED)
  put(dir, OUT_INDEX,
    `# Artifacts\n\nThe files made for the user in this project, newest first, one per line: when it was last written, its path in the out folder beside this file, what it is (a page's title, a document's heading) ` +
    `and the chat that made or last changed it, when known. Those guys rewrites this file before and after every turn: don't edit it.\n\n${listed.map(line).join('\n') || '(nothing yet)'}\n${files.length > LISTED ? `\nOlder files are in the folder, not listed here.\n` : ''}`)
}
