import { it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { AgentLogo, AgentMark, AgentPet } from './AgentMark'

const agents = ['claude', 'codex', 'opencode', 'antigravity'] as const

it('every agent has its own guy, the same one at each size', () => {
  const bodies = agents.map((provider) => / d="([^"]+)"/.exec(renderToStaticMarkup(<AgentMark provider={provider} />))![1]!)
  expect(new Set(bodies).size).toBe(4)
  agents.forEach((provider, i) => {
    expect(renderToStaticMarkup(<AgentPet provider={provider} />)).toContain(bodies[i])
    const logo = renderToStaticMarkup(<AgentLogo provider={provider} />)
    expect(logo).toContain(bodies[i])
    expect(logo).toContain(`fill:var(--${provider})`)
  })
})

it("a palette's dark eyes reach every guy", () => {
  for (const provider of agents) expect(renderToStaticMarkup(<AgentPet provider={provider} />)).toContain('fill:var(--pet-eye, transparent)')
})
