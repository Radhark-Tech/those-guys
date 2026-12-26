import { expect, it, vi } from 'vitest'
vi.mock('../api', () => ({ OS: { files: 'Finder' } }))
vi.mock('../state/actions', () => ({}))
vi.mock('../state/store', () => ({}))
vi.mock('../ui', () => ({}))
import { wanted } from './Artifacts'
const items = ['newchat1/report.pdf', 'oldchat1/report.pdf', 'report.pdf'].map((file) => ({ file, name: file }))
it('selects the originating Desk chat’s output rather than a newer file or legacy root file', () => {
  expect(wanted(items, 'report.pdf', 'oldchat1-full-id')?.file).toBe('oldchat1/report.pdf')
  expect(wanted(items, 'report', 'oldchat1-full-id')?.file).toBe('oldchat1/report.pdf')
})
it('does not select another chat’s output when this chat has no match', () => {
  expect(wanted(items.slice(0, 2), 'report.pdf', 'missing1-full-id')).toBeUndefined()
})
it('honors qualified paths and retains legacy, non-Desk matching', () => {
  expect(wanted(items, 'newchat1/report.pdf', 'oldchat1-full-id')?.file).toBe('newchat1/report.pdf')
  expect(wanted(items, 'report.pdf')?.file).toBe('report.pdf')
  expect(wanted(items, 'report', 'missing1-full-id')).toBeUndefined()
})
it('selects a file whose name the link wrote encoded or cut at its first space', () => {
  const spaced = [{ file: 'proto/Nova consulta.html', name: 'proto/Nova consulta.html' }]
  expect(wanted(spaced, 'Nova%20consulta.html')?.file).toBe('proto/Nova consulta.html')
  expect(wanted(spaced, 'Nova')?.file).toBe('proto/Nova consulta.html')
})

it('matches decomposed accents and only expands a unique partial name', () => {
  const files = ['a/Próxima versão.pdf', 'b/Próxima edição.pdf'].map((path) => {
    const file = path.normalize('NFD')
    return { file, name: file }
  })
  expect(wanted(files, 'Próxima')).toBeUndefined()
  expect(wanted(files, 'a/Próxima')).toBe(files[0])
  expect(wanted(files, 'Próxima%20edição.pdf')).toBe(files[1])
})
