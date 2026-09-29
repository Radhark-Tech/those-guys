import CX from './codex-pet.json'

/** Clawd, the Claude Code critter, from its ▐▛███▜▌ start-up banner: 2×1 pixels, eyes are holes. */
const CLAWD = 'M3 0h12v2H3zM3 2h2v2H3zM6 2h6v2H6zM13 2h2v2h-2zM1 4h16v2H1zM3 6h12v2H3zM4 8h1v2H4zM6 8h1v2H6zM11 8h1v2h-1zM13 8h1v2h-1z'

/**
 * The Codex pet, pixelated from its official art (30×36, 3/4 view, blue gradient), split into parts
 * so it can move. Each part is a list of [fill, path].
 */
type Part = keyof typeof CX
const Px = ({ part, className }: { part: Part; className?: string }) => (
  <g className={className}>{CX[part].map(([fill, d]) => <path key={fill} fill={fill} d={d} />)}</g>
)

type Provider = 'claude' | 'codex' | undefined

export function AgentMark({ provider }: { provider: Provider }) {
  if (provider === 'codex')
    return (
      <svg className="mark" viewBox="0 0 30 36" width="0.9em" height="1.08em" aria-hidden>
        {(Object.keys(CX) as Part[]).map((p) => <Px key={p} part={p} />)}
      </svg>
    )
  return (
    <svg className="mark" viewBox="1 0 16 10" width="1.25em" height="0.78em" shapeRendering="crispEdges" aria-hidden>
      <path d={CLAWD} fill="currentColor" />
    </svg>
  )
}

/** The big one on an empty chat: same pixels, split into parts so it can bob, wave, step and blink. */
export function AgentPet({ provider }: { provider: Provider }) {
  if (provider === 'codex')
    return (
      <svg className="pet" viewBox="-2 -3 34 40" shapeRendering="crispEdges" aria-hidden>
        <g className="bob">
          <Px part="base" />
          <Px part="eyes" className="eyes" />
          <Px part="armL" className="arm s" />
          <Px part="armR" className="arm s r" />
          <Px part="legL" className="leg" />
          <Px part="legR" className="leg r" />
        </g>
      </svg>
    )
  return (
    <svg className="pet" viewBox="0 -3 18 14" shapeRendering="crispEdges" aria-hidden>
      <g className="bob" fill="currentColor">
        <path d="M3 0h12v2H3zM3 2h2v2H3zM6 2h6v2H6zM13 2h2v2h-2zM3 4h12v2H3zM3 6h12v2H3z" />
        <rect className="lid" x="5" y="2" width="1" height="2" />
        <rect className="lid" x="12" y="2" width="1" height="2" />
        <rect className="arm" x="1" y="4" width="2" height="2" />
        <rect className="arm r" x="15" y="4" width="2" height="2" />
        <path className="leg" d="M4 8h1v2H4zM11 8h1v2h-1z" />
        <path className="leg r" d="M6 8h1v2H6zM13 8h1v2h-1z" />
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
      </div>
      <p>{label}<i>.</i><i>.</i><i>.</i></p>
    </div>
  )
}
