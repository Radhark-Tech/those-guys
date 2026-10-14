import { expect, test, vi } from 'vitest'
vi.mock('../sidecar/host', () => ({ desktop: {} }))
vi.mock('./accounts', () => ({ getAccount: () => undefined }))
vi.mock('./agents/models', () => ({ codexHome: () => '' }))
import { descriptionOf } from './skills'

test('a skill description reads the same written on one line, quoted, as a YAML block or wrapped', () => {
  expect(descriptionOf('---\nname: a\ndescription: Does a thing\n---\nbody')).toBe('Does a thing')
  expect(descriptionOf('---\ndescription: "Quoted: yes"\nname: a\n---')).toBe('Quoted: yes')
  expect(descriptionOf('---\nname: twg-jira\ndescription: >\n  Use with root `twg` for Jira,\n  and more.\n---')).toBe('Use with root `twg` for Jira, and more.')
  expect(descriptionOf('---\ndescription: |-\n  First.\n\n  Second.\nname: a\n---')).toBe('First. Second.')
  expect(descriptionOf('---\ndescription: Starts here\n  and wraps.\nlicense: MIT\n---')).toBe('Starts here and wraps.')
  expect(descriptionOf('---\nname: a\n---')).toBe('')
})
