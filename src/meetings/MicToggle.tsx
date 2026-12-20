import { t } from '../../shared/i18n'
import type { MeetingState } from '../../shared/types'
import { call, errText } from '../api'
import { toast } from '../state/store'

type Props = { live: MeetingState } | { muted: boolean; disabled: boolean; change: (muted: boolean) => void }

/** Preflight is local. During a call only the recorder's confirmation changes the button. */
export function MicToggle(props: Props) {
  const live = 'live' in props ? props.live : null
  if (live?.room) return null
  const muted = 'live' in props ? !!props.live.micMuted : props.muted
  const disabled = 'live' in props ? !['recording', 'paused'].includes(props.live.status) : props.disabled
  const toggle = () => {
    if ('live' in props) void call('meetings:micMuted').catch((err) => toast(errText(err)))
    else props.change(!muted)
  }
  return (
    <button type="button" className="mic-toggle" aria-label={t('Recording microphone')} aria-pressed={!muted} disabled={disabled}
      title={muted ? t('Turn on the microphone for this recording') : t('Turn off the microphone for this recording')} onClick={toggle}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {muted ? <path d="M3 3l18 18M9 9v2a3 3 0 0 0 4.7 2.5M15 9V5a3 3 0 0 0-5.8-1M5 11a7 7 0 0 0 11.8 5M19 11q0 1.2-.4 2.2M12 18v3" />
          : <path d="M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 11a7 7 0 0 0 14 0M12 18v3" />}
      </svg>
      {muted && <span>{t('System audio only')}</span>}
    </button>
  )
}
