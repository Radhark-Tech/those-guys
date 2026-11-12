import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RunOptions } from './claude'
import type { Account, ModelInfo, PermissionMode } from '../../shared/types'
import { runAcp } from './acp'
import { killTree } from '../platform'
import { t } from '../../shared/i18n'

/** Another account's OpenCode keeps its own logins and sessions: OpenCode puts both under $XDG_DATA_HOME/opencode. */
// ponytail: the agent's own shells inherit XDG_DATA_HOME too; scope it if a tool it runs minds
export const opencodeEnv = (a: Account): NodeJS.ProcessEnv => ({ ...process.env, ...(a.configDir && { XDG_DATA_HOME: a.configDir }) })

export const spawnOpencode = (a: Account, args: string[], cwd?: string, extra: NodeJS.ProcessEnv = {}) =>
  spawn('opencode', args, { cwd, env: { ...opencodeEnv(a), ...extra }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })

/** An `opencode` subcommand's stdout. */
export function opencodeOut(a: Account, args: string[]): Promise<string> {
  const child = spawnOpencode(a, args)
  child.stdin.end()
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
  const timer = setTimeout(() => killTree(child), 30_000)
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve(out) : reject(new Error(err.trim() || `opencode ${args[0]} exited ${code}`))
    })
  })
}

/** Older CLIs include JSON metadata; OpenCode 2 lists only provider/model IDs. */
export function parseModels(out: string): ModelInfo[] {
  const lines = out.trim().split(/\r?\n/).filter(Boolean)
  if (lines.length && lines.every((line) => /^[\w.-]+\/\S+$/.test(line))) {
    return lines.map((id) => {
      const provider = id.slice(0, id.indexOf('/'))
      return { id, label: id.slice(id.indexOf('/') + 1), description: provider, efforts: [], contextWindow: 200_000,
        ...(provider === 'opencode' && (id.endsWith('-free') || id === 'opencode/big-pickle') && { free: true }) }
    })
  }
  return out.split(/^(?=[^\s{}"]+\/\S+$)/m).flatMap((block) => {
    const nl = block.indexOf('\n')
    try {
      const m = JSON.parse(block.slice(nl + 1))
      const free = !m.cost?.input && !m.cost?.output
      return [{ id: block.slice(0, nl).trim(), label: m.name ?? m.id, description: m.providerID ?? '', efforts: Object.keys(m.variants ?? {}), contextWindow: m.limit?.context || 200_000, ...(free && { free }) }]
    } catch {
      return []
    }
  })
}

/** The models this OpenCode offers (every provider the user logged into, plus OpenCode's free ones). */
export async function opencodeModelList(a: Account): Promise<{ models: ModelInfo[]; default: string; known: string[] }> {
  let out: string
  try {
    out = await opencodeOut(a, ['models', '--verbose'])
  } catch (err) {
    if (!(err instanceof Error) || !/unknown|unrecognized|unexpected|not (?:defined|recognized)/i.test(err.message) || !/verbose/i.test(err.message)) throw err
    out = await opencodeOut(a, ['models'])
  }
  const models = parseModels(out)
  if (!models.length) throw new Error('opencode listed no models')
  // a provider the user logged into before OpenCode's free models. ponytail: ignores a `model` set in opencode.json
  return { models, default: (models.find((m) => !m.free) ?? models[0]).id, known: models.map((m) => m.id) }
}

/** The chat's mode as OpenCode permission rules, merged over the user's config. Plan and review also switch OpenCode to its read-only plan agent. */
const RULES: Record<PermissionMode, object | null> = {
  agent: null, // the user's opencode.json decides
  default: { edit: 'ask', bash: 'ask', webfetch: 'ask' },
  acceptEdits: { edit: 'allow', bash: 'ask', webfetch: 'ask' },
  auto: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
  dontAsk: null, // the user's opencode.json decides what runs; whatever would ask is rejected (answer)
  bypassPermissions: { edit: 'allow', bash: 'allow', webfetch: 'allow', external_directory: 'allow' },
  plan: { edit: 'deny', bash: 'ask' },
  review: { edit: 'deny', bash: 'ask' },
}

/**
 * ACP has no system prompt, and in the first message the model takes the chat's instructions for the user's words:
 * OpenCode adds the files its config names under `instructions` to its system prompt, so they go in a file.
 */
function instructionsFile(text: string) {
  const f = join(tmpdir(), `those-guys-opencode-${createHash('sha1').update(text).digest('hex').slice(0, 12)}.md`)
  writeFileSync(f, text)
  return f
}

/** OpenCode's location lookup rejects Windows extended paths returned by folder pickers. */
function acpPath(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  if (/^\/\/\?\/UNC\//i.test(slashed)) return slashed.replace(/^\/\/\?\/UNC\//i, '//')
  if (/^\/\/\?\/[a-z]:\//i.test(slashed)) return slashed.slice(4)
  return path
}

/** One turn over `opencode acp`; its mode goes in as permission rules, its instructions as a file its config names. */
export function runOpencode(o: RunOptions): Promise<void> {
  const cwd = acpPath(o.cwd)
  const rules = RULES[o.mode] && {
    ...RULES[o.mode],
    ...(o.disallow?.includes('Edit') && { edit: 'deny' }),
    ...(o.dirs?.length && { external_directory: Object.fromEntries(o.dirs.map((d) => [`${d}/**`, 'allow'])) }),
  }
  const config = { ...(rules && { permission: rules }), ...(o.instructions && { instructions: [instructionsFile(o.instructions)] }) }
  const env = {
    ...(Object.keys(config).length && { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }),
    ...(o.untrusted && { OPENCODE_DISABLE_PROJECT_CONFIG: '1' }), // a PR's opencode.json and plugins are its author's
  }
  return runAcp(o, {
    child: spawnOpencode(o.account, ['acp'], cwd, env),
    cwd,
    name: 'OpenCode',
    startFailed: (error) => t('Could not start opencode: {error}. Is it installed and on PATH?', { error }),
    exited: t('opencode exited before the turn finished.'),
    refused: t('OpenCode refused to go on.'),
    setup: async (set) => {
      if (o.model && o.model !== 'default') await set('model', o.model)
      if (o.effort) await set('effort', o.effort)
      await set('mode', o.mode === 'plan' || o.mode === 'review' ? 'plan' : 'build')
    },
  })
}
