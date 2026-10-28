import { readdir, readFile, realpath, mkdir, rename, stat, lstat, cp, open as openFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { watch, type FSWatcher } from 'node:fs'
import { join, relative, isAbsolute, dirname, basename, sep } from 'node:path'
import { desktop, type Page } from '../sidecar/host'
import type { DirEntry } from '../shared/types'
import type { ProviderStat, SearchHit, SearchOpts } from '../shared/contracts'
export type { ProviderStat, SearchHit, SearchOpts } from '../shared/contracts'
import { execIn, rgCommand, slash } from './platform'
import { t } from '../shared/i18n'

const run = execIn // a project inside WSL uses that Linux's git and rg
const HIDDEN = new Set(['.git', 'node_modules', '.DS_Store', 'out', 'dist', '.next', '.turbo'])

/** The renderer only ever touches files inside an open project. */
export async function inside(root: string, p: string): Promise<string> {
  const r = await realpath(root)
  // resolve the deepest existing parent so paths that don't exist yet (new files) still check out
  let probe = p
  let rest = ''
  for (;;) {
    try {
      const real = await realpath(probe)
      const full = rest ? join(real, rest) : real
      const rel = relative(r, full)
      if (rel.startsWith('..') || isAbsolute(rel)) break
      return full
    } catch {
      // A path that exists but won't resolve is a dangling symlink: writing through it would land wherever it points.
      if (await lstat(probe).then(() => true, () => false)) break
      const parent = dirname(probe)
      if (parent === probe) break
      rest = rest ? join(probe.slice(parent.length + 1), rest) : probe.slice(parent.length + 1)
      probe = parent
    }
  }
  throw new Error(t('Refusing to touch {path}: it is outside the project', { path: p }))
}

/** A path to act on as an entry (trash, rename, copy): its folder must be inside, a symlink itself stays the link. */
async function insideEntry(root: string, p: string): Promise<string> {
  const name = basename(p)
  if (!name || name === '..') throw new Error(t('Refusing to touch {path}: it is outside the project', { path: p }))
  return join(await inside(root, dirname(p)), name)
}

export async function listDir(root: string, dir: string, all = false): Promise<DirEntry[]> {
  const items = await readdir(await inside(root, dir), { withFileTypes: true })
  const base = isAbsolute(dir) ? dir : join(root, dir) // as the project names it (maybe through a symlink), to match tabs and badges
  const entries = await Promise.all(items
    .filter((d) => (all ? d.name !== '.git' && d.name !== '.DS_Store' : !HIDDEN.has(d.name)))
    // a link to a folder opens like one; a dangling link stays a file
    .map(async (d) => ({ name: d.name, path: slash(join(base, d.name)), dir: d.isSymbolicLink() ? await stat(join(base, d.name)).then((s) => s.isDirectory(), () => false) : d.isDirectory() })))
  return entries
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
}

export async function createPath(root: string, p: string, dir: boolean): Promise<void> {
  const full = await inside(root, p)
  if (dir) await mkdir(full, { recursive: true })
  else {
    await mkdir(dirname(full), { recursive: true })
    await writeSafe(full, '', true) // never clobber an existing file
  }
}

async function writeSafe(path: string, data: string | Uint8Array, exclusive = false): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | (exclusive ? constants.O_EXCL : constants.O_TRUNC) | (constants.O_NOFOLLOW ?? 0)
  const file = await openFile(path, flags, 0o666)
  try {
    await file.writeFile(data)
  } finally {
    await file.close()
  }
}

export async function renamePath(root: string, from: string, to: string): Promise<void> {
  // dst keeps the name as typed: realpath of an existing NEW.txt on a case-insensitive disk gives back new.txt
  const [src, dst] = [await insideEntry(root, from), await insideEntry(root, to)]
  // never clobber what's there; a case-only rename on macOS finds the file itself
  const there = await lstat(dst).catch(() => null)
  if (there) {
    const s = await lstat(src)
    if (s.ino !== there.ino || s.dev !== there.dev) throw new Error(t('{name} already exists', { name: basename(dst) }))
  }
  await rename(src, dst)
}

/** Copy a file or folder (links stay links), never over what's there or a folder into itself. */
export async function copyPath(root: string, from: string, to: string): Promise<void> {
  const [src, dst] = [await insideEntry(root, from), await inside(root, to)]
  if (await lstat(dst).then(() => true, () => false)) throw new Error(t('{name} already exists', { name: basename(dst) }))
  if (dst === src || dst.startsWith(src + sep)) throw new Error(t('A folder cannot go inside itself'))
  await cp(src, dst, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true })
}

/** Delete goes to the macOS Trash, so it can be undone from Finder. */
export async function trashPath(root: string, p: string): Promise<void> {
  await desktop.trash(await insideEntry(root, p))
}

/** Every file for quick open: git's view when it's a repo (respects .gitignore), else a walk. */
export async function allFiles(root: string): Promise<string[]> {
  try {
    // -z: names come raw, not C-quoted
    const { stdout } = await run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
    return stdout.split('\0').filter(Boolean)
  } catch {
    const out: string[] = []
    const walk = async (d: string) => {
      if (out.length > 50_000) return
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        if (HIDDEN.has(e.name)) continue
        const p = join(d, e.name)
        if (e.isDirectory()) await walk(p)
        else out.push(slash(relative(root, p)))
      }
    }
    await walk(root)
    return out
  }
}


/** VS Code-style globs to ripgrep's: "./src" or "src" means the folder, "*.ts" any file. */
const globs = (list: string | undefined, neg: boolean) =>
  (list ?? '').split(',').map((g) => g.trim().replace(/^\.\//, '')).filter(Boolean)
    .flatMap((g) => (/[*?[{]/.test(g) ? [g] : [g, `${g.replace(/\/$/, '')}/**`]))
    .flatMap((g) => ['-g', neg ? `!${g}` : g])

/** The same match rules as the search, as a JS regex, for replacing. */
export function matcher(query: string, o: SearchOpts): RegExp {
  let src = o.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (o.wholeWord) src = `(?<!\\w)(?:${src})(?!\\w)` // rg -w: no word character right outside, so `--force` matches in `run --force`
  return new RegExp(src, o.caseSensitive ? 'gm' : 'gim') // case-insensitive unless asked, like VS Code
}

/** Most hits a search returns; the panel says when it stopped there. */
const MAX_HITS = 10_000

export async function search(root: string, query: string, o: SearchOpts): Promise<SearchHit[]> {
  if (!query) return []
  const hits: SearchHit[] = []
  try {
    const args = ['--json', '--no-messages', o.caseSensitive ? '--case-sensitive' : '--ignore-case', ...(o.regex ? [] : ['--fixed-strings']), ...(o.wholeWord ? ['-w'] : []), ...globs(o.include, false), ...globs(o.exclude, true), '--hidden', '-g', '!.git', '--path-separator', '/', '--', query, '.']
    const { stdout } = await run(rgCommand(root), args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }).catch((e) => {
      if (e.code === 'ENOENT') throw e // no rg: fall back to git grep below
      if (e.code === 2 && !e.stdout) throw Object.assign(new Error(String(e.stderr).trim().split('\n').pop() || t('Search failed')), { shown: true })
      return { stdout: e.stdout ?? '' } // exit 1 is just "no matches"; exit 2 with matches is a partial read error"
    })
    for (const line of String(stdout).split('\n')) {
      if (!line.startsWith('{"type":"match"')) continue
      const m = JSON.parse(line).data
      const text: string = m.lines.text?.replace(/\n$/, '') ?? ''
      // ripgrep counts bytes; the editor counts characters
      const bytes = Buffer.from(text)
      for (const sm of m.submatches.length ? m.submatches : [{ start: 0, end: 0 }]) {
        const col = bytes.subarray(0, sm.start).toString().length + 1
        hits.push({ path: m.path.text.replace(/^\.\//, ''), line: m.line_number, col, len: bytes.subarray(sm.start, sm.end).toString().length, text })
      }
      if (hits.length >= MAX_HITS) break
    }
    return hits
  } catch (err: any) {
    if (err?.shown) throw err
    const { stdout } = await run('git', ['grep', '-n', '--column', ...(o.caseSensitive ? [] : ['-i']), ...(o.wholeWord ? ['-w'] : []), ...(o.regex ? ['-E'] : ['-F']), '--', query], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).catch((e) => {
      if (e.code !== 1) throw new Error(String(e.stderr).trim().split('\n').pop() || t('Search is unavailable: install ripgrep, or open a git repo'))
      return { stdout: e.stdout ?? '' } // exit 1 is just "no matches"
    })
    for (const line of String(stdout).split('\n').slice(0, MAX_HITS)) {
      const m = line.match(/^(.*?):(\d+):(\d+):(.*)$/)
      if (m) hits.push({ path: m[1], line: +m[2], col: +m[3], len: o.regex ? 0 : query.length, text: m[4] })
    }
    return hits
  }
}

/** Replace every match in these files (relative paths, as the search returned them). Returns how many were replaced. */
export async function replaceIn(root: string, files: string[], query: string, replacement: string, o: SearchOpts): Promise<number> {
  if (!query) return 0
  const re = matcher(query, o)
  let n = 0
  for (const f of files) {
    const full = await inside(root, join(root, f))
    const text = await readFile(full, 'utf8')
    const count = text.match(re)?.length ?? 0
    if (!count) continue
    // regex mode understands $1 like VS Code; plain mode replaces literally
    await writeSafe(full, o.regex ? text.replace(re, replacement) : text.replace(re, () => replacement))
    n += count
  }
  return n
}

/** The file as committed at HEAD (or another commit, `<sha>^` for its parent), for diff views. Empty where it didn't exist. */
export async function headText(root: string, p: string, ref = 'HEAD'): Promise<string> {
  const rel = slash(relative(await realpath(root), await inside(root, p))) // git wants / even on Windows
  try {
    const { stdout } = await run('git', ['show', `${ref}:./${rel}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 }) // ./ = from the project, which may be a repo's subfolder
    return stdout
  } catch {
    return ''
  }
}

/** Tell the renderer which paths changed on disk (agents edit files too). */
const watchers = new Map<string, FSWatcher>()
export function watchProject(wc: Page, projectId: string, root: string) {
  if (watchers.has(projectId)) return
  let pending = new Set<string>()
  let t: ReturnType<typeof setTimeout> | undefined
  try {
    const w = watch(root, { recursive: true }, (_ev, name) => {
      if (!name || /(^|[\\/])(\.git|node_modules|out|dist)([\\/]|$)/.test(name)) return
      pending.add(slash(join(root, name)))
      clearTimeout(t)
      t = setTimeout(() => {
        if (!wc.destroyed) wc.send('fs:changed', { projectId, paths: [...pending] })
        pending = new Set()
      }, 150)
    })
    watchers.set(projectId, w)
  } catch {
    // ponytail: no watcher (e.g. network volume); the tree still refreshes on focus
  }
}

/* ---------- the editor's file:// provider: plain fs calls, but only inside an open project ---------- */


export async function insideAny(roots: string[], p: string, entry = false): Promise<string> {
  for (const r of roots) {
    try {
      return await (entry ? insideEntry : inside)(r, p)
    } catch {}
  }
  throw Object.assign(new Error(t('Refusing to touch {path}: it is outside every open project', { path: p })), { code: 'NoPermissions' })
}

const fsCode = (e: any) => (e?.code === 'ENOENT' ? 'FileNotFound' : e?.code === 'EEXIST' ? 'FileExists' : e?.code === 'EISDIR' ? 'FileIsADirectory' : e?.code === 'ENOTDIR' ? 'FileNotADirectory' : e?.code === 'NoPermissions' ? 'NoPermissions' : 'Unknown')
/** Errors cross IPC as plain objects so the renderer can map them to VS Code's FileSystemProviderErrorCode. */
export async function viaProvider<T>(f: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }> {
  try {
    return { ok: true, value: await f() }
  } catch (e: any) {
    return { ok: false, code: fsCode(e), message: e?.message ?? String(e) }
  }
}

export async function pStat(roots: string[], p: string): Promise<ProviderStat> {
  const full = await insideAny(roots, p)
  const s = await stat(full)
  return { type: s.isDirectory() ? 2 : 1, ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size }
}
export async function pReaddir(roots: string[], p: string): Promise<[string, number][]> {
  const full = await insideAny(roots, p)
  return (await readdir(full, { withFileTypes: true })).map((d) => [d.name, d.isDirectory() ? 2 : d.isSymbolicLink() ? 64 : 1])
}
export async function pRead(roots: string[], p: string): Promise<Uint8Array> {
  return readFile(await insideAny(roots, p))
}
export async function pProbe(roots: string[], p: string): Promise<{ size: number; binary: boolean }> {
  const full = await insideAny(roots, p)
  const f = await openFile(full, 'r')
  try {
    const { bytesRead, buffer } = await f.read(Buffer.alloc(8192), 0, 8192, 0)
    return { size: (await f.stat()).size, binary: buffer.subarray(0, bytesRead).includes(0) }
  } finally {
    await f.close()
  }
}
export async function pWrite(roots: string[], p: string, data: Uint8Array): Promise<void> {
  await writeSafe(await insideAny(roots, p), data)
}
export async function pMkdir(roots: string[], p: string): Promise<void> {
  await mkdir(await insideAny(roots, p))
}
export async function pDelete(roots: string[], p: string): Promise<void> {
  await desktop.trash(await insideAny(roots, p, true))
}
export async function pRename(roots: string[], from: string, to: string): Promise<void> {
  await rename(await insideAny(roots, from, true), await insideAny(roots, to, true))
}
