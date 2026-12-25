import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { autoModel, defaultModel, pickedModels, recentModels, rememberModel, set, setPickedModels, shownModels } from './store'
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

test('recent models: newest first, one per account and model, with the way back and without what is gone', () => {
  const models = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => ({ id, label: id, efforts: ['low', 'high'] }) as ModelInfo)
  const acct = (id: string, provider: string) => ({ account: { id, provider, label: id } as Account, models, default: 'a' })
  const pick = (accountId: string, model: string, effort = 'high') => ({ accountId, model, effort })
  const names = (now: ReturnType<typeof pick>, exclude?: 'antigravity'[]) => recentModels(now, exclude).map((m) => `${m.accountId}:${m.model}:${m.effort}`)
  set({ accounts: [acct('c1', 'claude'), acct('c2', 'claude'), acct('agy', 'antigravity')] })
  expect(names(pick('c1', 'a'))).toEqual([])
  rememberModel(pick('c1', 'b'), { ...pick('c1', 'a'), ultracode: true })
  expect(recentModels(pick('c1', 'b'))).toEqual([pick('c1', 'a')]) // Ultracode stays with its chat
  rememberModel(pick('c2', 'b'), pick('c1', 'b')) // the same model on another account is another one
  rememberModel(pick('c2', 'b', 'low'), pick('c2', 'b')) // a new effort isn't
  expect(names(pick('c1', 'a'))).toEqual(['c2:b:low', 'c1:b:high'])
  rememberModel(pick('agy', 'a'))
  expect(names(pick('c1', 'a'), ['antigravity'])).toEqual(['c2:b:low', 'c1:b:high'])
  for (const m of ['c', 'd', 'e', 'f', 'g']) rememberModel(pick('c1', m))
  expect(names(pick('c1', 'g'))).toEqual(['c1:f:high', 'c1:e:high', 'c1:d:high', 'c1:c:high', 'agy:a:high'])
  set({ accounts: [{ ...acct('c1', 'claude'), models: models.filter((m) => m.id !== 'e') }] })
  expect(names(pick('c1', 'g'))).toEqual(['c1:f:high', 'c1:d:high', 'c1:c:high'])
  localStorage.setItem('tg.recentModels', '{"not":"a list"}')
  expect(names(pick('c1', 'a'))).toEqual([])
})
