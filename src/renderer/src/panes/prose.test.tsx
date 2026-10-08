import { it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
vi.hoisted(() => Object.assign(globalThis, { addEventListener: () => {} })) // ChatPane listens on window at import
vi.mock('../state/store', () => ({}))
vi.mock('../state/actions', () => ({}))
vi.mock('../api', () => ({ kbd: (s: string) => s, isWin: false }))
vi.mock('../ui', () => ({}))
vi.mock('./ModelPicker', () => ({}))
vi.mock('./AgentMark', () => ({}))
import { prose } from './ChatPane'

it('renders a markdown table as a table, the text around it as is', () => {
  const html = renderToStaticMarkup(<>{prose('From the run:\n\n| | Calls | Cost |\n|---|---:|---|\n| Full | 5 | **1×** |\n| Repair | 1 | ⅓× |\n\nDone.')}</>)
  expect(html).toContain('From the run:\n')
  expect(html).toContain('<thead><tr><th></th><th>Calls</th><th>Cost</th></tr></thead>')
  expect(html).toContain('<tr><td>Full</td><td>5</td><td><b>1×</b></td></tr><tr><td>Repair</td><td>1</td><td>⅓×</td></tr>')
  expect(html).toMatch(/<\/table>\nDone\.$/)
  expect(renderToStaticMarkup(<>{prose('a | b\nno table | here')}</>)).toBe('a | b\nno table | here')
})
