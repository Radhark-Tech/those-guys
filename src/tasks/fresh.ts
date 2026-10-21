import type { Meeting, Task } from '../../shared/types'

/** Just in from a meeting of the last 3 days and not sorted yet (kept, started, snoozed or ticked), nor carried on from an earlier one: Tasks' "New from meetings", the rail's count. */
export const isFresh = (x: Task, meetings: Meeting[], now = Date.now()) =>
  x.source === 'meeting' && x.mine && !x.earlier && !x.seen && !x.done && !x.pid && !(x.snooze && x.snooze > now) && (meetings.find((m) => m.id === x.id)?.startedAt ?? 0) > now - 3 * 86_400_000
