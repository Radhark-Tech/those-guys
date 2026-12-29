import { t } from './i18n'
import type { ChatMeta } from './types'

/** Why a chat's queue waits though the agent is done. */
export const heldText = (held: NonNullable<ChatMeta['held']>) =>
  held === 'ask' ? t('Queue waiting for your answer') : held === 'stop' ? t('Queue paused: turn interrupted') : t('Queue paused: the turn failed')
