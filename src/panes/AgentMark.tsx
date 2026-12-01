import CX from './codex-pet.json'
import type { Provider as P } from '../../shared/types'

/** Clawd, the Claude Code critter, from its ▐▛███▜▌ start-up banner: 2×1 pixels, eyes are holes. */
const CLAWD = 'M3 0h12v2H3zM3 2h2v2H3zM6 2h6v2H6zM13 2h2v2h-2zM1 4h16v2H1zM3 6h12v2H3zM4 8h1v2H4zM6 8h1v2H6zM11 8h1v2h-1zM13 8h1v2h-1z'

/**
 * The Codex pet, pixelated from its official art (30×36, 3/4 view, blue gradient), split into parts
 * so it can move. Each part is a list of [fill, path].
 */
type Part = keyof typeof CX
// --pet / --pet-eye: a palette can repaint it (NeyHub: lime, dark eyes and outlines, the white highlight kept); otherwise its own blues
const OUTLINE = ['#262f66', '#34418f']
const petFill = (part: Part, fill: string) =>
  fill === '#f0fbff' ? fill : `var(${part === 'eyes' || OUTLINE.includes(fill) ? '--pet-eye' : '--pet'}, ${fill})`
const Px = ({ part, className }: { part: Part; className?: string }) => (
  <g className={className}>{CX[part].map(([fill, d]) => <path key={fill} style={{ fill: petFill(part, fill) }} d={d} />)}</g>
)

type Provider = P | undefined

/** OpenCode's own mark, from its start-up banner's blocky "o": a square frame, the lower half of its inside filled. */
const OC_FRAME = 'M0 0h10v2H0zM0 2h2v8H0zM8 2h2v8H8zM0 10h10v2H0z'
const OC_FILL = 'M2 6h6v4H2z'
/** Antigravity's arch, blocky: a pointed "A" with no crossbar, its feet a shade lighter (the logo fades toward them). */
const AG_ARCH = 'M4 0h2v2H4zM2 2h2v3H2zM6 2h2v3H6zM0 5h2v5H0zM8 5h2v5H8z'
const AG_FEET = 'M0 10h2v2H0zM8 10h2v2H8z'

export function AgentMark({ provider }: { provider: Provider }) {
  if (provider === 'antigravity')
    return (
      <svg className="mark" viewBox="0 0 10 12" width="0.85em" height="1.02em" shapeRendering="crispEdges" aria-hidden>
        <path d={AG_ARCH} fill="currentColor" />
        <path d={AG_FEET} fill="currentColor" opacity=".45" />
      </svg>
    )
  if (provider === 'opencode')
    return (
      <svg className="mark" viewBox="0 0 10 12" width="0.85em" height="1.02em" shapeRendering="crispEdges" aria-hidden>
        <path d={OC_FRAME} fill="currentColor" />
        <path d={OC_FILL} fill="currentColor" opacity=".45" />
      </svg>
    )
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
  if (provider === 'antigravity')
    return (
      <svg className="pet" viewBox="-3 -3 16 18" shapeRendering="crispEdges" aria-hidden>
        <g className="bob" fill="currentColor">
          <path d={AG_ARCH} />
          <path d={AG_FEET} opacity=".45" />
          <path className="eyes" d="M3 5h1v2H3zM6 5h1v2H6z" />
          <rect className="arm s" x="-2" y="7" width="2" height="2" />
          <rect className="arm s r" x="10" y="7" width="2" height="2" />
          <rect className="leg" x="0" y="12" width="2" height="2" />
          <rect className="leg r" x="8" y="12" width="2" height="2" />
        </g>
      </svg>
    )
  if (provider === 'opencode')
    return (
      <svg className="pet" viewBox="-3 -3 16 18" shapeRendering="crispEdges" aria-hidden>
        <g className="bob" fill="currentColor">
          <path d={OC_FRAME} />
          <path d={OC_FILL} opacity=".45" />
          <path className="eyes" d="M3 3h1v2H3zM6 3h1v2H6z" />
          <rect className="arm s" x="-2" y="6" width="2" height="2" />
          <rect className="arm s r" x="10" y="6" width="2" height="2" />
          <rect className="leg" x="2" y="12" width="2" height="2" />
          <rect className="leg r" x="6" y="12" width="2" height="2" />
        </g>
      </svg>
    )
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
        {/* the eyes are holes; NeyHub fills them dark (white holes get lost in a lime body) */}
        <path d="M5 2h1v2H5zM12 2h1v2h-1z" style={{ fill: 'var(--pet-eye, transparent)' }} />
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
        <span style={{ color: 'var(--opencode)' }}><AgentPet provider="opencode" /></span>
        <span style={{ color: 'var(--antigravity)' }}><AgentPet provider="antigravity" /></span>
      </div>
      <p>{label}<i>.</i><i>.</i><i>.</i></p>
    </div>
  )
}

/** The companies' own marks (simple-icons paths): Claude's spark, OpenAI's knot on a blue disc, OpenCode's block o on black,
 * Antigravity's arch in Google blue fading to green on white. */
const CLAUDE_LOGO = 'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z'
const OPENAI_LOGO = 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z'

export function AgentLogo({ provider }: { provider: Provider }) {
  if (provider === 'antigravity')
    return (
      <svg viewBox="-4 -3 18 18" width="1em" height="1em" shapeRendering="crispEdges" aria-hidden>
        <rect x="-4" y="-3" width="18" height="18" rx="4" fill="#FFFFFF" />
        <path d={AG_ARCH} fill="#4285F4" />
        <path d={AG_FEET} fill="#34A853" />
      </svg>
    )
  if (provider === 'opencode')
    return (
      <svg viewBox="-4 -3 18 18" width="1em" height="1em" shapeRendering="crispEdges" aria-hidden>
        <rect x="-4" y="-3" width="18" height="18" rx="4" fill="#0B0B0F" />
        <path d={OC_FRAME} fill="#F1EFFA" />
        <path d={OC_FILL} fill="#8E8A99" />
      </svg>
    )
  if (provider === 'codex')
    return (
      <svg viewBox="-6 -6 36 36" width="1em" height="1em" aria-hidden>
        <circle cx="12" cy="12" r="18" fill="#3B82F6" />
        <path d={OPENAI_LOGO} fill="#fff" />
      </svg>
    )
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden>
      <path d={CLAUDE_LOGO} style={{ fill: 'var(--spark, #D97757)' }} />
    </svg>
  )
}
