import { it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { AgentMark } from './AgentMark'

it('the Codex pet keeps its outlines and highlight under a palette that repaints it', () => {
  const svg = renderToStaticMarkup(<AgentMark provider="codex" />)
  expect(svg).toContain('fill:var(--pet-eye, #262f66)') // outlines go dark with the eyes
  expect(svg).toContain('fill:var(--pet-eye, #34418f)')
  expect(svg).toContain('fill:var(--pet-eye, #b8f4ff)') // the eyes
  expect(svg).toContain('fill:var(--pet, #5f7ae0)') // the body
  expect(svg).toContain('fill:#f0fbff') // the white highlight stays white
})
