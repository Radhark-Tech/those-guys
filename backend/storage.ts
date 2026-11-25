import { app, desktop } from '../sidecar/host'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { AUDIO_FILE, QUICK, audioExpires, type StorageUsage } from '../shared/types'
import { outFiles, outPath } from './chats'
import { getPrefs } from './look'
import { listMeetings, meetingsDir } from './meetings'
import { home } from './workflows'

/* Settings → Storage: what the app keeps on disk. ~/those-guys by folder, the app's own data, and each project's
   .those-guys/out (its artifacts). Worktrees kept beside the repo or in a folder of your own aren't counted. */

async function walk(dir: string): Promise<number> {
  let n = 0
  for (const d of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const f = join(dir, d.name)
    n += d.isDirectory() ? await walk(f) : ((await stat(f).catch(() => null))?.size ?? 0)
  }
  return n
}
/** A folder's bytes: `du` where there is one (worktrees hold hundreds of thousands of files), else walked. */
export const folderBytes = (dir: string) =>
  new Promise<number>((resolve) => {
    if (!existsSync(dir)) return resolve(0)
    if (process.platform === 'win32') return void walk(dir).then(resolve)
    execFile('du', ['-sk', dir], { timeout: 120_000 }, (_err, out) => resolve((parseInt(out) || 0) * 1024)) // a folder it can't read still prints the rest
  })

type Cat = StorageUsage['cats'][number]['id']
const FOLDERS: Record<string, Cat> = { worktrees: 'worktrees', meetings: 'meetings', [QUICK]: 'desk', chats: 'chats', reviews: 'reviews' }
/** The most artifacts listed one by one, largest first. ponytail: the rest are only in the total; page them if someone has more worth picking through */
const MAX_LISTED = 300

const fileSizes = (dir: string, rel = ''): { name: string; size: number }[] => {
  try {
    return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((d) => {
      const name = rel ? `${rel}/${d.name}` : d.name
      return d.isDirectory() ? fileSizes(dir, name) : [{ name, size: statSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0 }]
    })
  } catch {
    return []
  }
}

export async function usage(projects: { id: string; name: string }[]): Promise<StorageUsage> {
  const sum: Record<Cat, number> = { worktrees: 0, artifacts: 0, app: 0, meetings: 0, desk: 0, chats: 0, reviews: 0, other: 0 }
  let top: string[] = []
  try {
    top = readdirSync(home())
  } catch {}
  // measured together, summed once all are in (several folders are "other": adding as each lands loses some)
  const sizes = await Promise.all(top.map((name) => folderBytes(join(home(), name))))
  top.forEach((name, i) => (sum[FOLDERS[name] ?? 'other'] += sizes[i]))
  sum.app = await folderBytes(app.path('userData'))
  const all = [{ id: QUICK, name: 'Desk' }, ...projects]
  // each out folder whole: the list below stops at a thousand files a project, and leaves out what isn't an artifact
  const outs = await Promise.all(all.map((p) => {
    try {
      return folderBytes(dirname(outPath(p.id, 'x')!))
    } catch {
      return 0 // a project whose folder is gone
    }
  }))
  sum.artifacts = outs.reduce((n, b) => n + b, 0)
  sum.desk = Math.max(0, sum.desk - outs[0]) // Desk's own artifacts are counted there
  const artifacts = all.flatMap((p) => {
    try {
      return outFiles(p.id).map((f) => ({ projectId: p.id, project: p.name, name: f.name, ts: f.ts, bytes: f.size }))
    } catch {
      return []
    }
  })
  const days = getPrefs().meetAudioDays ?? 7
  const meetings = listMeetings().map((m) => {
    const files = fileSizes(join(meetingsDir(), m.id))
    return { id: m.id, title: m.title, startedAt: m.startedAt, endedAt: m.endedAt, bytes: files.reduce((n, f) => n + f.size, 0), audio: files.filter((f) => AUDIO_FILE.test(f.name)).reduce((n, f) => n + f.size, 0), keep: m.audioKeep, expires: audioExpires(m, days) }
  })
  return { cats: (Object.keys(sum) as Cat[]).map((id) => ({ id, bytes: sum[id] })), meetings, artifacts: artifacts.sort((a, b) => b.bytes - a.bytes).slice(0, MAX_LISTED) }
}

/** One kind's folder, in the file manager. */
export function reveal(cat: string) {
  const dir = cat === 'app' ? app.path('userData') : cat === 'other' ? home() : join(home(), Object.keys(FOLDERS).find((k) => FOLDERS[k] === cat) ?? '.')
  if (existsSync(dir)) void desktop.openPath(dir)
}
