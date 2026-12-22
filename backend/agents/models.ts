import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Account, ModelInfo } from '../../shared/types'
import { load, save } from '../store'

/** Until the SDK has reported an account's models (first launch, offline): these, and their context windows after. */
export const CLAUDE: ModelInfo[] = [
  { id: 'claude-opus-5-6', label: 'Opus 5.6', description: 'Most capable. Big refactors, hard bugs', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', description: 'Previous Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-5', label: 'Opus 5', description: 'Older Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', description: 'Older Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-4-7', label: 'Opus 4.7', description: 'Older Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-4-6', label: 'Opus 4.6', description: 'Older Opus', efforts: ['low', 'medium', 'high', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-fable-5-1', label: 'Fable 5.1', description: 'Strong and fast', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', description: 'Everyday edits', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', description: 'Quick answers, cheap', efforts: ['low', 'medium', 'high'], contextWindow: 200_000 },
]

export const codexHome = (a: Account) => a.configDir ?? join(homedir(), '.codex')
/** The user's own OpenCode keeps its logins and sessions here ($XDG_DATA_HOME/opencode). */
export const OPENCODE_DATA = join(homedir(), '.local', 'share', 'opencode')
/** OpenCode's free model, until its CLI has listed what the user's logins offer. */
const OPENCODE: ModelInfo[] = [{ id: 'opencode/big-pickle', label: 'Big Pickle', description: 'opencode', efforts: [], contextWindow: 200_000 }]
/** Antigravity keeps its settings, conversations and logs here (its sign-in is in the OS keyring). */
export const AGY_HOME = join(homedir(), '.gemini', 'antigravity-cli')
/** Antigravity's own model, until `agy models` has listed what the account offers. */
const AGY: ModelInfo[] = [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', description: 'Gemini 3.8 Flash, 1M context.', efforts: ['low', 'medium', 'high'], contextWindow: 1_000_000 }]
const FALLBACK = { claude: () => CLAUDE, codex: codexModels, opencode: () => OPENCODE, antigravity: () => AGY }
const fallback = (a: Account) => FALLBACK[a.provider](a)

export function offersFast(tiers?: { id: string }[], speeds?: string[]): boolean {
  return !!(tiers?.some((tier) => tier.id === 'priority' || tier.id === 'fast') || speeds?.includes('fast'))
}

/** Codex keeps the models an account can use in models_cache.json; read it per account. */
export function codexModels(a: Account): ModelInfo[] {
  try {
    const cache = JSON.parse(readFileSync(join(codexHome(a), 'models_cache.json'), 'utf8'))
    return (cache.models as any[])
      .filter((m) => m.visibility !== 'hide')
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)) // Codex's own default comes first
      .map((m) => ({
        id: m.slug,
        supportsFast: offersFast(m.service_tiers, m.additional_speed_tiers),
        label: m.display_name ?? m.slug,
        description: m.description ?? '',
        efforts: (m.supported_reasoning_levels ?? []).map((r: any) => r.effort),
        contextWindow: m.context_window ?? 272_000,
      }))
  } catch {
    return [{ id: 'gpt-5.5', label: 'GPT-5.5', description: 'Default Codex model', efforts: ['low', 'medium', 'high'], contextWindow: 272_000 }]
  }
}

/** What the CLI reported per account (Claude SDK's supportedModels, codex's model/list): its models, its default, and every id and alias it accepts. */
type Live = Record<string, { at: number; models: ModelInfo[]; default: string; known: string[] }>
let live: Live | null = null
const liveAll = () => (live ??= load<Live>('models-live.json', {}))
export function setLiveModels(accountId: string, v: { models: ModelInfo[]; default: string; known: string[] }) {
  liveAll()[accountId] = { at: Date.now(), ...v }
  save('models-live.json', liveAll())
}

export const modelsFor = (a: Account): ModelInfo[] => liveAll()[a.id]?.models ?? fallback(a)

/** The model the agent picks by itself: the Claude SDK's "Default (recommended)", Codex's top-priority model, OpenCode's first listed. */
export const defaultModelOf = (a: Account): string =>
  liveAll()[a.id]?.default ?? fallback(a)[0]?.id ?? 'gpt-5.5'

/** The model to run for `id`: 'default' follows the agent; a pinned model the agent stopped offering falls back to it. */
export function resolveModel(a: Account, id: string): { model: string; gone?: true } {
  if (id === 'default') return { model: defaultModelOf(a) }
  const known = liveAll()[a.id]?.known
  const ok = known ? known.includes(id) : modelsFor(a).some((m) => m.id === id)
  return ok ? { model: id } : { model: defaultModelOf(a), gone: true }
}

export const contextWindowOf = (a: Account, model: string) =>
  modelsFor(a).find((m) => m.id === model)?.contextWindow ?? 200_000
