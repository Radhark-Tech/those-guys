/** Fingers sideways or up and down. `dir` 1 is right and up. */
export type Step = (axis: 'x' | 'y', dir: 1 | -1) => void

// How it feels, in px and ms: tuned against recorded shapes of trackpad swipes, so these are the ones to turn.
const AXIS = 6 // before this it's jitter, after it the gesture keeps its axis
const SWIPE = 28 // sideways, for the one step a swipe makes
const SCROLL = 30 // up or down, for each step
const PACE = 150 // between two steps up or down
const QUIET = 140 // without events, the gesture is over
const COAST_PEAK = 12 // slower than this never coasts
const COAST_RUN = 4 // events in a row that only slowed down
const NOTCH = 60 // a mouse wheel's notch comes alone: nothing else this close to it

const fresh = () => ({ x: 0, y: 0, axis: '', peak: 0, prev: 0, low: Infinity, run: 0, coast: false, swiped: false })

/**
 * Wheel events in, steps out: a swipe sideways is one step however hard, a scroll is one every so often. macOS keeps sending
 * events after the fingers lift and doesn't say so to the page: fingers wobble while a coast only slows down, so that part is
 * dropped, and a new swipe (it speeds up again) cuts the coast short.
 */
export function wheelSteps(step: Step) {
  let g = fresh()
  let last = -Infinity
  let stepped = -Infinity
  let notch: ReturnType<typeof setTimeout> | undefined
  const up = (y: number) => (y < 0 ? 1 : -1)
  const read = (dx: number, dy: number, now: number) => {
    clearTimeout(notch)
    const size = Math.hypot(dx, dy)
    const gap = now - last
    if (gap > QUIET || (g.coast && size > g.low * 1.8 + 5)) g = fresh()
    last = now
    g.run = size < g.prev ? g.run + 1 : size > g.prev ? 0 : g.run
    g.prev = size
    g.peak = Math.max(g.peak, size)
    if (g.peak >= COAST_PEAK && g.run >= COAST_RUN) g.coast = true
    if (g.coast) return void (g.low = Math.min(g.low, size))
    if (g.x * dx < 0) (g.x = 0), (g.swiped = false) // turned around
    if (g.y * dy < 0) g.y = 0
    g.x += dx
    g.y += dy
    if (Math.max(Math.abs(g.x), Math.abs(g.y)) >= AXIS) g.axis ||= Math.abs(g.x) > Math.abs(g.y) ? 'x' : 'y'
    if (g.axis === 'x' && !g.swiped && Math.abs(g.x) >= SWIPE) {
      g.swiped = true
      return step('x', g.x > 0 ? 1 : -1)
    }
    if (g.axis === 'y' && now - stepped < PACE) return void (g.y = 0)
    if (g.axis === 'y' && Math.abs(g.y) >= SCROLL) {
      const dir = up(g.y)
      g.y = 0
      stepped = now
      return step('y', dir)
    }
    if (gap > NOTCH && size >= 3 && !g.swiped) notch = setTimeout(() => {
      g = fresh()
      stepped = now
      Math.abs(dx) > Math.abs(dy) ? step('x', dx > 0 ? 1 : -1) : step('y', up(dy))
    }, NOTCH)
  }
  return { read, stop: () => clearTimeout(notch) }
}
