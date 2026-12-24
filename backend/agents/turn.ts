import { codexFast } from './fast'
import { mkdirSync } from 'node:fs'
import { strange } from '../trust'
import type { ModelChoice } from '../../shared/types'
import { getAccount } from '../accounts'
import { resolveModel } from './models'
import { runClaude, type RunOptions } from './claude'
import { runCodex } from './codex'
import { runOpencode } from './opencode'
import { runAntigravity } from './antigravity'
import { t } from '../../shared/i18n'

const RUN = { claude: runClaude, codex: runCodex, opencode: runOpencode, antigravity: runAntigravity }
/** One turn on the account's own agent CLI. */
export const runAgent = (o: RunOptions) => RUN[o.account.provider](o)

/**
 * One read-only turn on the picked agent, nothing saved: it may look around `cwd` but can't change it, and every
 * question or permission it asks for is declined. `untrusted`: the folder's own agent settings aren't the user's, so they're left out. Its reply's text; stopped by `signal` or after 5 minutes.
 */
export async function oneTurn(model: ModelChoice, cwd: string, prompt: string, signal?: AbortSignal, ms = 5 * 60_000, untrusted = false): Promise<string> {
  const account = getAccount(model.accountId)
  if (!account) throw new Error(t('That agent account is gone. Pick another.'))
  const timeout = AbortSignal.timeout(ms)
  let reply = ''
  let failed = ''
  const o: RunOptions = {
    account,
    model: resolveModel(account, model.model).model,
    effort: model.effort,
    fast: codexFast(account, model.model),
    mode: 'review',
    cwd,
    untrusted: untrusted || strange(cwd),
    prompt,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    emit: (e) => {
      if (e.t === 'text') reply += e.text + '\n'
      if (e.t === 'error') failed = e.text
    },
    onSession: () => {},
    onRateLimit: () => {},
    askPermission: async () => 'deny',
    askQuestions: async () => null,
    askPlan: async () => ({ feedback: 'No plan needed. Reply with the JSON block only.' }),
  }
  mkdirSync(cwd, { recursive: true })
  await runAgent(o)
  if (!reply.trim()) throw new Error(failed || (timeout.aborted ? t('The agent took too long.') : t('The agent sent no reply.')))
  return reply
}
