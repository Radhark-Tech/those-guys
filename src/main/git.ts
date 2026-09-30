import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { GitStatus } from '../shared/types'

const run = promisify(execFile)

export async function gitStatus(cwd: string): Promise<GitStatus | null> {
  try {
    const { stdout } = await run('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=all'], { cwd })
    const st: GitStatus = { branch: '', ahead: 0, behind: 0, dirty: 0, files: [] }
    for (const line of stdout.split('\n')) {
      if (line.startsWith('# branch.head ')) st.branch = line.slice(14)
      else if (line.startsWith('# branch.ab ')) {
        const [a, b] = line.slice(12).split(' ')
        st.ahead = +a.replace('+', '')
        st.behind = Math.abs(+b)
      } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
        const parts = line.split(' ')
        const xy = parts[1]
        const path = line.startsWith('2 ') ? parts.slice(9).join(' ').split('\t')[0] : parts.slice(8).join(' ')
        st.files.push({ code: xy.includes('A') ? 'A' : xy.includes('D') ? 'D' : 'M', path })
      } else if (line.startsWith('? ')) st.files.push({ code: 'A', path: line.slice(2) })
    }
    st.dirty = st.files.length
    return st
  } catch {
    return null // not a git repo
  }
}

/** Local branches, most recently committed first. */
export async function gitBranches(cwd: string): Promise<string[]> {
  const { stdout } = await run('git', ['branch', '--sort=-committerdate', '--format=%(refname:short)'], { cwd })
  return stdout.split('\n').filter(Boolean)
}

/** Git's own message on failure (e.g. local changes would be overwritten), null when it worked. */
async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    await run('git', args, { cwd })
    return null
  } catch (e: any) {
    return String(e.stderr || e.message).trim()
  }
}

export function gitSwitch(cwd: string, name: string, create: boolean): Promise<string | null> {
  if (!name.trim() || name.startsWith('-')) return Promise.resolve('Not a valid branch name.')
  return tryGit(cwd, create ? ['switch', '-c', name.trim()] : ['switch', name])
}

export const gitPush = (cwd: string) => tryGit(cwd, ['push', '-u', 'origin', 'HEAD'])
export const gitPull = (cwd: string) => tryGit(cwd, ['pull', '--ff-only'])
