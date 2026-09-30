import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { Account, ModelInfo } from '../../shared/types'

// ponytail: static list; the SDK can report supported models per account, switch when it matters.
// Order matters: session import matches ids by prefix, so claude-opus-5-5 must stay before claude-opus-5.
const CLAUDE: ModelInfo[] = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', description: 'Most capable. Big refactors, hard bugs', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-5', label: 'Opus 5', description: 'Previous Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-4-8', label: 'Opus 4.8', description: 'Older Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-4-7', label: 'Opus 4.7', description: 'Older Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-opus-4-6', label: 'Opus 4.6', description: 'Older Opus', efforts: ['low', 'medium', 'high', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-fable-5-1', label: 'Fable 5.1', description: 'Strong and fast', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', description: 'Everyday edits', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contextWindow: 1_000_000 },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', description: 'Quick answers, cheap', efforts: ['low', 'medium', 'high'], contextWindow: 200_000 },
]

export const codexHome = (a: Account) => a.configDir ?? join(homedir(), '.codex')

/** Codex keeps the models an account can use in models_cache.json; read it per account. */
function codexModels(a: Account): ModelInfo[] {
  try {
    const cache = JSON.parse(readFileSync(join(codexHome(a), 'models_cache.json'), 'utf8'))
    return (cache.models as any[])
      .filter((m) => m.visibility !== 'hide')
      .map((m) => ({
        id: m.slug,
        label: m.display_name ?? m.slug,
        description: m.description ?? '',
        efforts: (m.supported_reasoning_levels ?? []).map((r: any) => r.effort),
        contextWindow: m.context_window ?? 272_000,
      }))
  } catch {
    return [{ id: 'gpt-5.5', label: 'GPT-5.5', description: 'Default Codex model', efforts: ['low', 'medium', 'high'], contextWindow: 272_000 }]
  }
}

export const modelsFor = (a: Account): ModelInfo[] => (a.provider === 'claude' ? CLAUDE : codexModels(a))

export const contextWindowOf = (a: Account, model: string) =>
  modelsFor(a).find((m) => m.id === model)?.contextWindow ?? 200_000
