import type { Account } from '../../shared/types'
import { getPrefs } from '../look'
import { defaultModelOf, modelsFor } from './models'

/** An unset preference leaves the CLI's own service tier in effect. */
export function codexFast(account: Account, model: string): boolean | undefined {
  if (account.provider !== 'codex') return undefined
  const pref = getPrefs().codexFast
  if (pref === undefined) return undefined
  const id = model === 'default' ? defaultModelOf(account) : model
  return modelsFor(account).find((m) => m.id === id)?.supportsFast ? pref : undefined
}
