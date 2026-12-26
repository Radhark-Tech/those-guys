import { it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
vi.hoisted(() => Object.assign(globalThis, { addEventListener: () => {} })) // ChatPane listens on window at import
vi.mock('../state/store', () => ({}))
vi.mock('../state/actions', () => ({}))
vi.mock('../html', () => ({ sanitize: (s: string) => s })) // needs a DOM; marked's output is what's checked
vi.mock('../api', () => ({ kbd: (s: string) => s, isWin: false }))
vi.mock('../ui', () => ({}))
vi.mock('./ModelPicker', () => ({}))
vi.mock('./AgentMark', () => ({}))
vi.mock('../chrome/Artifacts', () => ({}))
import { prose } from './ChatPane'

it('renders a markdown table as a table, the text around it as is', () => {
  const html = renderToStaticMarkup(<>{prose('From the run:\n\n| | Calls | Cost |\n|---|---:|---|\n| Full | 5 | **1×** |\n| Repair | 1 | ⅓× |\n\nDone.')}</>)
  expect(html).toContain('From the run:\n')
  expect(html).toContain('<thead><tr><th></th><th>Calls</th><th>Cost</th></tr></thead>')
  expect(html).toContain('<tr><td>Full</td><td>5</td><td><b>1×</b></td></tr><tr><td>Repair</td><td>1</td><td>⅓×</td></tr>')
  expect(html).toMatch(/<\/table>\nDone\.$/)
  expect(renderToStaticMarkup(<>{prose('a | b\nno table | here')}</>)).toBe('a | b\nno table | here')
})

it('links Artifacts and the files agents saved there to the Artifacts view', () => {
  const html = (s: string) => renderToStaticMarkup(<>{prose(s)}</>)
  expect(html('The image and HTML are in Artifacts (`user-msg-before-after`).')).toContain('<a data-artifact="user-msg-before-after" title="Show in Artifacts">Artifacts (<code>user-msg-before-after</code>)</a>.')
  expect(html('in Artifacts (report.pdf)')).toContain('<a data-artifact="report.pdf" title="Show in Artifacts">Artifacts (report.pdf)</a>')
  expect(html("They're in Artifacts.")).toContain('<a data-artifact="" title="Show in Artifacts">Artifacts</a>.')
  expect(html('Saved /p/.those-guys/out/shot.png, done')).toContain('<a data-artifact="shot.png" title="Show in Artifacts">/p/.those-guys/out/shot.png</a>, done')
  // a code file there stays a file link
  expect(html('see .those-guys/out/a.html')).toContain('data-file=".those-guys/out/a.html"')
})

it('renders fenced code verbatim in a block with its language, without the blank lines around it', () => {
  const html = renderToStaticMarkup(<>{prose('Roles:\n\n```bash\nP=e2e \\\n  --format="x" src/a.ts\n```\n\nDone.\n  ```\n  indented\n    more\n  ```\nstreaming:\n```py\nx = 1')}</>)
  expect(html).toContain('Roles:<div class="mdc"><div class="mdch">bash<button title="Put it at the prompt of this session’s terminal, a new one if there’s none; Enter runs it">Send to terminal</button><button>Copy</button></div><pre>P=e2e \\\n  --format=&quot;x&quot; src/a.ts</pre></div>Done.')
  expect(html).toContain('<pre>indented\n  more</pre></div>streaming:')
  expect(html).toMatch(/py<button>Copy<\/button><\/div><pre>x = 1<\/pre><\/div>$/)
})

it('shows a markdown block, text for a document, formatted', () => {
  const html = renderToStaticMarkup(<>{prose('```markdown\n### 4.9.4 Cronograma\n- **fontes** de dados\n```')}</>)
  expect(html).toContain('<button aria-pressed="true">Formatted</button>')
  expect(html).toContain('<div class="mdbody mdcdoc"><h3>4.9.4 Cronograma</h3>\n<ul>\n<li><strong>fontes</strong> de dados</li>')
})

it('labels image and ZIP links by their action and keeps source links in Code', () => {
  const html = (s: string) => renderToStaticMarkup(<>{prose(s)}</>)
  expect(html('[Image](/desk/result.png)')).toContain('data-file="/desk/result.png" title="/desk/result.png\nOpen image"')
  expect(html('[Download](/desk/export.zip)')).toContain('data-file="/desk/export.zip" title="/desk/export.zip\nDownload"')
  expect(html('See export.zip')).toContain('data-file="export.zip" title="Download"')
  expect(html('See main.ts:12')).toContain('data-file="main.ts:12" title="Open in Code"')
})

it('links files with accents, spaces and encoded names whole', () => {
  const html = (s: string) => renderToStaticMarkup(<>{prose(s)}</>)
  expect(html('[site](<https://example.com/a>)')).toContain('href="https://example.com/a"')
  const decomposed = 'protótipo.html'.normalize('NFD')
  expect(html(decomposed)).toContain('data-file="' + decomposed + '"')
  expect(html('salvei protótipo.html aqui')).toContain('<a data-file="protótipo.html"')
  expect(html('veja [o protótipo](Nova%20consulta.html)')).toContain('<a data-file="Nova%20consulta.html"')
  expect(html('veja [o protótipo](<out/Nova consulta.html>).')).toContain('<a data-file="out/Nova consulta.html"')
})

it('keeps parentheses in a Markdown filename and leaves enclosing punctuation outside', () => {
  const html = renderToStaticMarkup(<>{prose('(veja [arquivo](Nova%20consulta(2).html)). [outro](doc.md)')}</>)
  expect(html).toContain('data-file="Nova%20consulta(2).html"')
  expect(html).toContain('arquivo</a>).')
  expect(html).toContain('data-file="doc.md"')
})
