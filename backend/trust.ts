// Projects you haven't said you trust (Project.trust): opened or cloned here, their code may be anyone's. Agents work in
// them without the hooks, MCP servers and settings they bring, and only language servers that just read files start.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Project } from '../shared/types'
import { slash } from './platform'

let projects: () => Project[] = () => []
export const setProjects = (f: typeof projects) => (projects = f)

export const distrusted = (projectId: string) => projects().some((p) => p.id === projectId && !!p.trust)
/** Whether a folder is in such a project (the innermost one it's in, when projects are nested). */
export function strange(cwd: string): boolean {
  const as = (p: string) => slash(p).toLowerCase().replace(/\/$/, '') + '/'
  return !!projects().filter((p) => as(cwd).startsWith(as(p.path))).sort((a, b) => b.path.length - a.path.length)[0]?.trust
}

/** A folder and those above it up to its repo's root: where agents look for a project's settings. Only itself without a repo. */
export function upToRepo(cwd: string): string[] {
  const dirs = [cwd]
  for (let d = cwd; !existsSync(join(d, '.git')); dirs.push(d)) {
    if (dirname(d) === d) return [cwd]
    d = dirname(d)
  }
  return dirs
}
