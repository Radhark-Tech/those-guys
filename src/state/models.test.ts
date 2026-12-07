import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { autoModel, defaultModel, pickedModels, rememberModel, set, setPickedModels, shownModels } from './store'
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

test("Desk's Auto takes the most capable agent's least used account, skipping ones near their limit, at medium effort", () => {
  const m = (id: string) => ({ id, label: id, efforts: ['low', 'medium', 'high'] }) as ModelInfo
  const acct = (id: string, provider: string) => ({ account: { id, provider, label: id } as Account, models: [m('best'), m('small')], default: 'best' })
  const until = Date.now() / 1000 + 3600
  const lim = (id: string, five: number, week = 0) => ({ [`${id}:five_hour`]: { accountId: id, kind: 'five_hour', utilization: five, resetsAt: until, status: '' }, [`${id}:seven_day`]: { accountId: id, kind: 'seven_day', utilization: week, resetsAt: until, status: '' } })
  set({ accounts: [acct('codex', 'codex'), acct('c1', 'claude'), acct('c2', 'claude'), acct('c3', 'claude')], limits: { ...lim('c1', 0.4), ...lim('c2', 0.1, 0.95), ...lim('c3', 0.2), ...lim('codex', 0) } })
  const a = autoModel()!
  expect(a.model).toEqual({ accountId: 'c3', model: 'best', effort: 'medium' }) // c2 has the emptier window but its week is full
  expect(a.why).toContain('20%')
  set({ limits: { ...lim('c1', 0.95), ...lim('c2', 0.92), ...lim('c3', 0.99) } })
  expect(autoModel()!.model.accountId).toBe('codex') // every Claude account is near its limit
})

test('defaultModel skips excluded providers even when one was last picked', () => {
  const m = (id: string) => ({ id, label: id, efforts: ['medium', 'high'] }) as ModelInfo
  const acct = (id: string, provider: string) => ({ account: { id, provider, label: id } as Account, models: [m('best')], default: 'best' })
  set({ accounts: [acct('agy', 'antigravity'), acct('c1', 'claude')] })
  rememberModel({ accountId: 'agy', model: 'best', effort: 'high' })
  expect(defaultModel()?.accountId).toBe('agy')
  expect(defaultModel(['antigravity'])?.accountId).toBe('c1')
  set({ accounts: [acct('agy', 'antigravity')] })
  expect(defaultModel(['antigravity'])).toBeNull()
})
