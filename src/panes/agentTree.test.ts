import { describe, expect, it } from 'vitest'
import { agentTree, changesTrees } from './agentTree'
import type { LogEntry } from '../../shared/types'

type ToolStart = Extract<LogEntry, { t: 'tool_start' }>
let nextId = 0
const tool = (name: string, input?: unknown, summary = ''): ToolStart => ({ t: 'tool_start', id: String(++nextId), name, summary, input, ts: 0 })
const result = (start: ToolStart, ok = true): LogEntry => ({ t: 'tool_result', id: start.id, ok, summary: '', ts: 1 })
const completed = (...calls: ToolStart[]) => calls.flatMap((e) => [e, result(e)])
const root = '/r/app'
const trees = [{ dir: '/r/app/.claude/worktrees/fix', branch: 'fix' }, { dir: '/r/app-feat', branch: 'feat' }]
const at = (...calls: ToolStart[]) => agentTree(completed(...calls), trees, root)?.branch

describe('agentTree', () => {
  it('follows the latest cd, edit or EnterWorktree', () => {
    expect(at(tool('Bash', { command: 'cd /r/app-feat && npm test' }))).toBe('feat')
    expect(at(tool('Edit', { file_path: '/r/app/.claude/worktrees/fix/a.ts' }), tool('Bash', { command: 'npm test' }))).toBe('fix')
    expect(at(tool('EnterWorktree', { name: 'fix' }))).toBe('fix')
  })
  it('uses the last directory in a successful command', () => {
    expect(at(tool('Bash', { command: 'cd /r/app-feat && cd /r/app' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'cd /r/app/.claude/worktrees/fix && cd /r/app-feat' }))).toBe('feat')
    expect(at(tool('Bash', { command: 'cd /r/app-feat && cd ../app' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'cd /r/app-feat && cd src' }))).toBe('feat')
    expect(at(tool('EnterWorktree', { name: 'fix' }), tool('Bash', { command: 'cd /r/app-feat && cd /elsewhere' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'cd /r/app-feat/../app' }))).toBeUndefined()
  })
  it('ignores pending, denied and failed calls, including worktree exits', () => {
    const before = completed(tool('EnterWorktree', { name: 'fix' }))
    const cd = tool('Bash', { command: 'cd /r/app-feat' }), exit = tool('ExitWorktree')
    expect(agentTree([...before, cd], trees, root)?.branch).toBe('fix')
    expect(agentTree([...before, cd, result(cd, false)], trees, root)?.branch).toBe('fix')
    expect(agentTree([...before, exit, result(exit, false)], trees, root)?.branch).toBe('fix')
    expect(agentTree([...before, cd, exit, result(cd)], trees, root)?.branch).toBe('feat')
  })
  it('is back in the project folder after ExitWorktree or a path there', () => {
    expect(at(tool('EnterWorktree', { name: 'fix' }), tool('ExitWorktree', {}))).toBeUndefined()
    expect(at(tool('Bash', { command: 'cd /r/app-feat' }), tool('Edit', { file_path: '/r/app/src/x.ts' }))).toBeUndefined()
  })
  it('ignores reads, look-alike prefixes, one-off commands and file contents', () => {
    expect(at(tool('Read', { file_path: '/r/app-feat/x.ts' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'cd /r/app-feature' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'git -C /r/app-feat log' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'git worktree remove /r/app-feat' }))).toBeUndefined()
    expect(at(tool('Write', { file_path: '/r/app/notes.md', content: 'cd /r/app-feat' }))).toBeUndefined()
  })
  it('matches real paths, Codex summaries and Windows paths', () => {
    expect(agentTree(completed(tool('Bash', { command: 'cd /tmp/x/app-feat && git status' })), [{ dir: '/private/tmp/x/app-feat', branch: 'feat' }], '/tmp/x/app')?.branch).toBe('feat')
    expect(at(tool('Bash', undefined, 'cd /r/app-feat && ls'))).toBe('feat')
    expect(at(tool('Edit', undefined, '/r/app-feat/a.ts'))).toBe('feat')
    expect(agentTree(completed(tool('Edit', { file_path: 'C:\\Users\\me\\App-Feat\\x.ts' })), [{ dir: 'C:/Users/me/app-feat', branch: 'feat' }], 'C:/Users/me/app')?.branch).toBe('feat')
  })
  it('resolves a relative cd from the project folder', () => {
    expect(at(tool('Bash', { command: 'cd ../app-feat && npm test' }))).toBe('feat')
    expect(at(tool('Bash', { command: 'cd ./.claude/worktrees/fix' }))).toBe('fix')
    expect(at(tool('Bash', { command: 'cd ../app-feat/../app' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'cd ~/app-feat' }))).toBeUndefined()
  })
  it('stays in a worktree inside the project folder on a relative cd within it', () => {
    expect(at(tool('EnterWorktree', { name: 'fix' }), tool('Bash', { command: 'cd src && npm test' }))).toBe('fix')
    expect(at(tool('Bash', { command: 'cd .claude/worktrees/fix' }), tool('Bash', { command: 'cd packages/web' }))).toBe('fix')
  })
  it('reads cd on later lines, in braces, quoted with spaces, and pushd', () => {
    const sp = [{ dir: '/r/my app-feat', branch: 'feat' }]
    expect(at(tool('Bash', { command: 'npm i\n  cd /r/app-feat' }))).toBe('feat')
    expect(at(tool('Bash', { command: '{ cd /r/app-feat; ls; }' }))).toBe('feat')
    expect(at(tool('Bash', { command: 'pushd /r/app-feat' }))).toBe('feat')
    expect(agentTree(completed(tool('Bash', { command: 'cd "/r/my app-feat" && ls' })), sp, root)?.branch).toBe('feat')
    expect(at(tool('Bash', { command: 'abcd /r/app-feat' }))).toBeUndefined()
  })
  it('ignores a cd in a subshell, which leaves the agent where it was', () => {
    expect(at(tool('Bash', { command: '(cd /r/app-feat && git log -1)' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'echo $(cd /r/app-feat && git rev-parse HEAD)' }))).toBeUndefined()
    expect(at(tool('Bash', { command: 'cd /r/app-feat' }), tool('Bash', { command: '(cd /r/app && git status)' }))).toBe('feat')
  })
  it('matches a WSL project, whose folders the app sees through \\\\wsl.localhost', () => {
    const wsl = [{ dir: '//wsl.localhost/Ubuntu/home/me/app-feat', branch: 'feat' }]
    expect(agentTree(completed(tool('Bash', { command: 'cd /home/me/app-feat' })), wsl, '\\\\wsl.localhost\\Ubuntu\\home\\me\\app')?.branch).toBe('feat')
    expect(agentTree(completed(tool('Bash', { command: 'cd ../app-feat' })), wsl, '\\\\wsl.localhost\\Ubuntu\\home\\me\\app')?.branch).toBe('feat')
  })
  it('knows which calls change the worktrees', () => {
    expect(changesTrees(tool('Bash', { command: 'git worktree add ../app-feat -b feat' }))).toBe(true)
    expect(changesTrees(tool('Bash', { command: 'git -C /r/app worktree remove /r/app-feat' }))).toBe(true)
    expect(changesTrees(tool('EnterWorktree', { name: 'fix' }))).toBe(true)
    expect(changesTrees(tool('Bash', { command: 'cd /r/app/.claude/worktrees/fix && npm test' }))).toBe(false)
  })
})
