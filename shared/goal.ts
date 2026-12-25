import type { AgentEvent } from './types'
import { t } from './i18n'

const took = (ms: number) => {
  const m = Math.round(ms / 60_000)
  return m < 1 ? t('under a minute') : m < 60 ? t('{n} min', { n: m }) : `${Math.floor(m / 60)}h ${m % 60}m`
}
/** What became of a chat's /goal, as one line of the chat. */
export const goalLine = (e: Extract<AgentEvent, { t: 'goal' }>): string =>
  e.state === 'wait' ? t('Goal paused, it needs you')
  : e.state === 'ended' ? t('Goal ended')
  : e.n === 1 ? t('Goal met on the first check, {time}', { time: took(e.ms ?? 0) })
  : t('Goal met after {n} checks, {time}', { n: e.n ?? 0, time: took(e.ms ?? 0) })
