import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Account, SlashCommand } from '../../shared/types'
import { codexHome } from './models'
import { claudeBin } from './claude'
import { codexSkills } from './codex'
import { acpCommands } from './acp'
import { descriptionOf } from '../skills'
import { t } from '../../shared/i18n'

// The app's own commands work on every agent. Functions: t() needs the app's language, set once the app is ready.
const app = (): SlashCommand[] => [
  { name: 'compact', description: t('Condense the conversation to free up context'), argumentHint: '' },
  { name: 'plan', description: t('Toggle plan mode: the agent plans and makes no edits'), argumentHint: '' },
  { name: 'clear', description: t('Start a new conversation in this pane; the current one stays saved'), argumentHint: '' },
  { name: 'new', description: t('Mark this session done and open a new one'), argumentHint: '' },
  { name: 'fork', description: t('Copy this chat into a new pane next to it, to take another way from here'), argumentHint: '' },
  { name: 'voice', description: t('Dictate: talk and it types; Enter sends, Esc stops (or hold ⌥Space)'), argumentHint: '' },
  { name: 'help', description: t('List the commands this chat understands'), argumentHint: '' },
  { name: 'memory', description: t("Open the project's CLAUDE.md / AGENTS.md (user: your own, for every project)"), argumentHint: '[user]' },
  { name: 'export', description: t('Save this chat as Markdown in Artifacts'), argumentHint: '' },
  { name: 'ship', description: t('Commit and push your work and open a pull request if the branch has none, review it in this chat, fix the real problems, then watch the pull request (failing checks, conflicts, comments) until it is merged or closed. Never merges it'), argumentHint: '[low|medium|high|xhigh|max] [<pr#>|<pr url>|stop|terms] [+bot ...]' },
  { name: 'ship:steward', description: t("Watch this branch's open pull request (or the one named) and handle failing checks, conflicts and review comments until it is merged or closed. It doesn't review the code first. Never merges it"), argumentHint: '[<pr#>|<pr url>|stop|terms] [+bot ...]' },
]
const addDir = (): SlashCommand => ({ name: 'add-dir', description: t('Let the agent read and edit a folder outside this project'), argumentHint: t('<folder>') })
// Codex exec has no /status; the app reads Codex's usage log instead (chats.ts).
const codexStatus = (): SlashCommand => ({ name: 'status', description: t('Your 5h and weekly Codex usage'), argumentHint: '' })
const codexMcp = (): SlashCommand => ({ name: 'mcp', description: t('MCP servers: reconnect, sign in, turn on or off'), argumentHint: '' })
// Claude built-ins whose state the app owns (model picker, chat list); running them in the session would desync the pane.
// Its /ship only starts from a line typed in its terminal: the app has its own (ship.ts).
const HIDDEN = new Set(['compact', 'plan', 'model', 'effort', 'clear', 'fork', 'voice', 'ship'])

/** Claude reports its own list (built-ins it runs headless, project/user commands, skills) for this folder. */
async function claudeCommands(a: Account, cwd: string): Promise<SlashCommand[]> {
  const q = query({
    prompt: (async function* (): AsyncGenerator<SDKUserMessage> {})(), // no turn, just the session's metadata
    options: {
      cwd,
      pathToClaudeCodeExecutable: claudeBin,
      settingSources: ['user', 'project', 'local'],
      env: { ...(process.env as Record<string, string>), ...(a.configDir ? { CLAUDE_CONFIG_DIR: a.configDir } : {}) },
    },
  })
  try {
    // Claude Code's own commands first, then the user's commands and skills.
    return (await q.supportedCommands())
      .filter((c) => !c.name.startsWith('__') && !HIDDEN.has(c.name))
      .sort((x, y) => Number(!!y.builtin) - Number(!!x.builtin))
      .map(({ name, description, argumentHint }) => ({ name, description, argumentHint }))
  } finally {
    q.close()
  }
}

/** Codex custom prompts: $CODEX_HOME/prompts/<name>.md, invoked as /prompts:<name>. */
function codexPrompts(a: Account): (SlashCommand & { body: string })[] {
  const dir = join(codexHome(a), 'prompts')
  let files: string[] = []
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.md'))
  } catch {}
  return files.map((f) => {
    const raw = readFileSync(join(dir, f), 'utf8')
    const fm = raw.match(/^---\n([\s\S]*?)\n---\n?/)
    const field = (k: string) => fm?.[1].match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))?.[1].replace(/^["']|["']$/g, '') ?? ''
    return { name: `prompts:${f.slice(0, -3)}`, description: field('description'), argumentHint: field('argument-hint'), body: fm ? raw.slice(fm[0].length) : raw }
  })
}

/** agy expands `/<skill>` itself: the skills in the folders it reads (~/.agents first, its own built-ins left out). */
function agySkills(): SlashCommand[] {
  const out: SlashCommand[] = []
  for (const root of [join(homedir(), '.agents', 'skills'), join(homedir(), '.gemini', 'skills'), join(homedir(), '.gemini', 'config', 'skills')]) {
    let names: string[] = []
    try {
      names = readdirSync(root)
    } catch {}
    for (const name of names) {
      if (out.some((c) => c.name === name)) continue
      try {
        out.push({ name, description: descriptionOf(readFileSync(join(root, name, 'SKILL.md'), 'utf8')), argumentHint: '[prompt]' })
      } catch {} // not a skill folder
    }
  }
  return out
}

// ponytail: listing Claude's commands spawns the CLI, so a folder's list is reused for a minute.
const cache = new Map<string, { at: number; p: Promise<SlashCommand[]> }>()
export function commandsFor(a: Account, cwd: string): Promise<SlashCommand[]> {
  if (a.provider === 'codex') {
    const base = [...app(), codexStatus(), codexMcp(), ...codexPrompts(a).map(({ body, ...c }) => c)]
    return codexSkills(a, cwd)
      .then((ss) => [...base, ...ss.filter((s) => !base.some((c) => c.name === s.name)).map(({ name, description }) => ({ name, description, argumentHint: '[prompt]' }))])
      .catch(() => base)
  }
  if (a.provider === 'opencode') {
    // what OpenCode announced on its last turn: nothing before the first
    const base = [...app(), addDir()]
    return Promise.resolve([...base, ...acpCommands(a).filter((c) => !HIDDEN.has(c.name) && !base.some((b) => b.name === c.name))])
  }
  if (a.provider === 'antigravity') {
    // what agy announced on its last turn (its commands and skills); its skill folders before the first
    const base = [...app(), addDir()]
    const said = acpCommands(a)
    return Promise.resolve([...base, ...(said.length ? said : agySkills()).filter((c) => !HIDDEN.has(c.name) && !base.some((b) => b.name === c.name))])
  }
  const key = `${a.id}:${cwd}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.p
  const p = claudeCommands(a, cwd)
    .then((cs) => [...app(), addDir(), ...cs])
    // a failed listing (CLI slow to start, plugins syncing) isn't kept: the next ask tries again
    .catch(() => (cache.delete(key), [...app(), addDir()]))
  cache.set(key, { at: Date.now(), p })
  return p
}

/** `/prompts:name args` → the prompt text with $ARGUMENTS and $1..$9 filled in; null when no such prompt. */
export function expandCodexPrompt(a: Account, text: string): string | null {
  const [, name, rest = ''] = text.trim().match(/^\/(\S+)\s*([\s\S]*)$/) ?? []
  const p = codexPrompts(a).find((c) => c.name === name)
  if (!p) return null
  const args = rest.split(/\s+/).filter(Boolean)
  return p.body.replace(/\$ARGUMENTS/g, rest).replace(/\$([1-9])/g, (_, n) => args[+n - 1] ?? '')
}
