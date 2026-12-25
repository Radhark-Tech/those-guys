import { expect, test } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { goalReason, lastGoal } from './goal'

test('reads why a check failed, with a long goal cut by the CLI, and leaves other Stop hooks alone', () => {
  expect(goalReason('Stop hook feedback:\n[tests pass]: 2 fail', 'tests pass')).toBe('2 fail')
  expect(goalReason('Stop hook feedback:\n[ship [a]: b]: not yet', 'ship [a]: b')).toBe('not yet')
  expect(goalReason('Stop hook feedback:\n[ship the app … [+3219 chars]]: one PR: missing', 'ship the app and so on')).toBe('one PR: missing')
  expect(goalReason('Stop hook feedback:\n[./lint.sh]: unused import', 'tests pass')).toBeUndefined()
  expect(goalReason('tests pass', 'tests pass')).toBeUndefined()
})

test('the last goal in a transcript, past lines that are cut or not goals', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'tg-goal-')), 's.jsonl')
  const line = (a: object) => JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', ...a } })
  writeFileSync(file, [line({ met: false, condition: 'a' }), line({ met: true, condition: 'a', reason: 'done' }), '{"type":"user"}', '{"attachment":{"type":"goal_status"'].join('\n'))
  expect(lastGoal(file)).toMatchObject({ met: true, reason: 'done' })
  expect(lastGoal(null)).toBeUndefined()
  expect(lastGoal(join(file, 'nope'))).toBeUndefined()
})
