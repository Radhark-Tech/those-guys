import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs'
import { join } from 'node:path'

/*
 * Claude's /goal, as far as the app can see it. The CLI checks the goal each time Claude would stop: not met, the reason comes
 * back to Claude as a "Stop hook feedback" message, which the stream carries; met, only the session's transcript says so.
 */

/** A session's transcript: in its folder's directory, or wherever it turns out to be. */
export function transcript(dir: string, cwd: string, id: string): string | null {
  const guess = join(dir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)
  if (existsSync(guess)) return guess
  try {
    for (const p of readdirSync(join(dir, 'projects'))) if (existsSync(join(dir, 'projects', p, `${id}.jsonl`))) return join(dir, 'projects', p, `${id}.jsonl`)
  } catch {}
  return null
}

export interface GoalStatus { met: boolean; condition: string; reason?: string; iterations?: number; durationMs?: number; sentinel?: boolean }
/**
 * The goal as the transcript last had it. `sentinel`: set (not met) or cleared (met), rather than checked.
 * ponytail: only the last 2 MB; a goal not checked in that long reads as none
 */
export function lastGoal(file: string | null, tail = 2_000_000): GoalStatus | undefined {
  if (!file) return
  try {
    const fd = openSync(file, 'r')
    try {
      const { size } = fstatSync(fd)
      const buf = Buffer.alloc(Math.min(size, tail))
      readSync(fd, buf, 0, buf.length, size - buf.length)
      for (const line of buf.toString('utf8').split('\n').reverse()) {
        if (!line.includes('"goal_status"')) continue
        try {
          const a = JSON.parse(line).attachment
          if (a?.type === 'goal_status') return a
        } catch {} // cut by the tail, or a line still being written
      }
    } finally { closeSync(fd) }
  } catch {}
}

const FEEDBACK = 'Stop hook feedback:\n['
export const isFeedback = (s: string) => s.startsWith(FEEDBACK)
/** Why this check says the goal isn't met; undefined when the message is from another Stop hook. The CLI cuts a long goal in it. */
export function goalReason(message: string, goal: string): string | undefined {
  if (!isFeedback(message)) return
  const s = message.slice(FEEDBACK.length)
  const g = goal.trim()
  if (s.startsWith(`${g}]: `)) return s.slice(g.length + 3).trim()
  const cut = /… \[\+\d+ chars\]\]: /.exec(s)
  return cut && g.startsWith(s.slice(0, cut.index).trim()) ? s.slice(cut.index + cut[0].length).trim() : undefined
}
