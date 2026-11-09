import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { pickedModels, setPickedModels, shownModels } from './store'
import type { Account, ModelInfo } from '../../shared/types'

beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  })
})
afterEach(() => vi.unstubAllGlobals())

const entry = {
  account: { id: 'oc', provider: 'opencode', label: 'default' } as Account,
  models: [
    { id: 'provider/paid', free: false },
    { id: 'opencode/free', free: true },
  ] as ModelInfo[],
}

test('paid and free selections persist separately for each account', () => {
  setPickedModels('oc', ['provider/paid', 'opencode/free'])
  setPickedModels('other', ['other/model'])
  expect(pickedModels('oc')).toEqual(['provider/paid', 'opencode/free'])
  expect(pickedModels('other')).toEqual(['other/model'])
  expect(shownModels(entry)).toEqual(entry.models)
})

test('new accounts start empty and the active conversation model remains available', () => {
  expect(shownModels(entry)).toEqual([])
  expect(shownModels(entry, 'provider/paid')).toEqual([entry.models[0]])
})

test('legacy free selections are retained until explicitly replaced, including by an empty selection', () => {
  localStorage.setItem('tg.freeModels', JSON.stringify({ oc: ['opencode/free'] }))
  expect(shownModels(entry)).toEqual([entry.models[1]])
  setPickedModels('oc', [])
  expect(pickedModels('oc')).toEqual([])
  expect(shownModels(entry)).toEqual([])
})

test('other providers keep their full model lists', () => {
  expect(shownModels({ ...entry, account: { ...entry.account, provider: 'claude' } })).toEqual(entry.models)
})
