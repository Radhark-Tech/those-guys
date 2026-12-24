import type { Provider as P } from '../../shared/types'

type Provider = P | undefined

/**
 * The agents' guys are the app's own little robots, one per agent, 10×12 pixels with their eyes as holes. Not the
 * companies' logos or mascots, which need their permission (Anthropic, OpenAI and Google) or can't be recolored (OpenCode).
 */
interface Guy {
  body: string
  /** Its holes: eyes, and a mouth if it has one. `lids` is what closes when it blinks. */
  face: string
  lids: string
  /** Where the big one's arms go; the saucer has none, nor legs: it floats on two dim thrusters. */
  arms?: number
  jets?: string
}
const GUYS: Record<P, Guy> = {
  // one antenna
  claude: { body: 'M4 0h2v3h3v1h1v5H9v1H8v2H2v-2H1V9H0V4h1V3h3z', face: 'M2 5v2h2V5zM6 5v2h2V5z', lids: 'M2 5h2v2H2zM6 5h2v2H6z', arms: 5 },
  // two antennas
  codex: { body: 'M1 0h2v3h4V0h2v3h1v7H9v2H1v-2H0V3h1z', face: 'M2 5v2h2V5zM6 5v2h2V5z', lids: 'M2 5h2v2H2zM6 5h2v2H6z', arms: 6 },
  // a little TV
  opencode: { body: 'M1 0h1v1h1v1h4V1h1V0h1v1H8v1h2v8H8v2H2v-2H0V2h2V1H1z', face: 'M2 4v1h2V4zM6 4v1h2V4zM3 7v1h4V7z', lids: 'M2 4h2v1H2zM6 4h2v1H6z', arms: 5 },
  // a flying saucer
  antigravity: { body: 'M3 0h4v1h1v1h1v3h1v3H8v1H2V8H0V5h1V2h1V1h1z', face: 'M3 3v2h1V3zM6 3v2h1V3z', lids: 'M3 3h1v2H3zM6 3h1v2H6z', jets: 'M2 10h2v2H2zM6 10h2v2H6z' },
}
const guyOf = (provider: Provider) => GUYS[provider ?? 'claude'] ?? GUYS.claude

const Pixels = ({ guy }: { guy: Guy }) => (
  <>
    <path d={guy.body + guy.face} fillRule="evenodd" />
    {guy.jets && <path d={guy.jets} opacity=".45" />}
  </>
)

export function AgentMark({ provider }: { provider: Provider }) {
  return (
    <svg className="mark" viewBox="0 0 10 12" width="0.85em" height="1.02em" fill="currentColor" shapeRendering="crispEdges" aria-hidden>
      <Pixels guy={guyOf(provider)} />
    </svg>
  )
}

/** The big one on an empty chat: same pixels, split into parts so it can bob, wave, step and blink. */
export function AgentPet({ provider }: { provider: Provider }) {
  const guy = guyOf(provider)
  return (
    <svg className="pet" viewBox="-3 -3 16 18" shapeRendering="crispEdges" aria-hidden>
      <g className="bob" fill="currentColor">
        <path d={guy.body + guy.face} fillRule="evenodd" />
        {/* the eyes are holes; NeyHub fills them dark (white holes get lost in a lime body) */}
        <path d={guy.face} style={{ fill: 'var(--pet-eye, transparent)' }} />
        <path className="lid" d={guy.lids} />
        {guy.jets && <path className="leg" d={guy.jets} opacity=".45" />}
        {guy.arms != null && (
          <>
            <rect className="arm" x="-2" y={guy.arms} width="2" height="2" />
            <rect className="arm r" x="10" y={guy.arms} width="2" height="2" />
            <rect className="leg" x="2" y="12" width="2" height="2" />
            <rect className="leg r" x="6" y="12" width="2" height="2" />
          </>
        )}
      </g>
    </svg>
  )
}

/** Loading: the guys hop in turn while something warms up. */
export function Loader({ label }: { label: string }) {
  return (
    <div className="view loader" role="status">
      <div className="guys">
        <span style={{ color: 'var(--claude)' }}><AgentPet provider="claude" /></span>
        <span style={{ color: 'var(--codex)' }}><AgentPet provider="codex" /></span>
        <span style={{ color: 'var(--opencode)' }}><AgentPet provider="opencode" /></span>
        <span style={{ color: 'var(--antigravity)' }}><AgentPet provider="antigravity" /></span>
      </div>
      <p>{label}<i>.</i><i>.</i><i>.</i></p>
    </div>
  )
}

/** The one in the model picker: the guy on a tile of its agent's color, white, or black where that color is light (lime). */
export function AgentLogo({ provider }: { provider: Provider }) {
  const color = `var(--${provider ?? 'claude'})`
  return (
    <svg viewBox="-4 -3 18 18" width="1em" height="1em" fill="#fff" shapeRendering="crispEdges" aria-hidden>
      <rect x="-4" y="-3" width="18" height="18" rx="4" style={{ fill: color }} />
      <g style={{ fill: `lch(from ${color} calc((75 - l) * 100) 0 0)` }}>
        <Pixels guy={guyOf(provider)} />
      </g>
    </svg>
  )
}
