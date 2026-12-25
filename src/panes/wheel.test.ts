import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { wheelSteps } from './wheel'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

/** A trackpad flick as macOS sends it, a frame apart: the fingers speed up, then a coast that loses 4.5% each frame. */
const flick = (peak: number, frames = 80) => {
  const out = [2, 5, peak * 0.4, peak * 0.75, peak]
  for (let v = peak * 0.955; v >= 1 && out.length < frames; v *= 0.955) out.push(v)
  return out.map(Math.round)
}
function run() {
  const steps: string[] = []
  const wheel = wheelSteps((axis, dir) => steps.push(axis === 'x' ? (dir > 0 ? 'right' : 'left') : dir > 0 ? 'up' : 'down'))
  let now = 1000
  const play = (deltas: number[], axis: 'x' | 'y' = 'x', every = 16) => {
    for (const d of deltas) {
      wheel.read(axis === 'x' ? d : 0, axis === 'y' ? d : 0, now)
      now += every
      vi.advanceTimersByTime(every)
    }
  }
  const rest = (ms = 300) => ((now += ms), vi.advanceTimersByTime(ms))
  return { steps, play, rest, wheel }
}
const neg = (a: number[]) => a.map((v) => -v)

test('a swipe is one step, however hard', () => {
  for (const peak of [12, 40, 90, 200]) {
    const { steps, play, rest } = run()
    play(flick(peak))
    rest()
    expect(steps, `peak ${peak}`).toEqual(['right'])
  }
})

test('a slow drag that wobbles is one step too', () => {
  const { steps, play, rest } = run()
  play([1, 2, 3, 3, 4, 3, 4, 3, 4, 4, 3, 4, 3, 2, 3, 4, 3, 2, 1])
  rest()
  expect(steps).toEqual(['right'])
})

test('swipes in a row all count, though the one before is still coasting', () => {
  const { steps, play } = run()
  play(flick(40, 14))
  play(flick(40, 14))
  play(neg(flick(40, 14)))
  expect(steps).toEqual(['right', 'right', 'left'])
})

test('up and down keep their axis and stop with the fingers', () => {
  const { steps, play, rest } = run()
  play(neg(flick(30)), 'y')
  rest()
  play(flick(30), 'y')
  rest()
  expect(steps).toEqual(['up', 'down'])
  play([10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12], 'y') // still dragging: goes on
  expect(steps.length).toBeGreaterThan(3)
})

test("a mouse wheel's notches each step, and a lone brush of the trackpad doesn't", () => {
  const { steps, play, rest } = run()
  play([4, 4, 4], 'y', 200)
  play([-4], 'y', 200)
  play([4], 'x', 200) // shift + wheel
  expect(steps).toEqual(['down', 'down', 'down', 'up', 'right'])
  play([1, 2], 'x', 200)
  rest()
  expect(steps).toHaveLength(5)
})

test('stop drops a notch still waiting', () => {
  const { steps, play, rest, wheel } = run()
  play([4], 'y', 10)
  wheel.stop()
  rest()
  expect(steps).toEqual([])
})
