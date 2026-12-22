import { describe, expect, it } from 'vitest'
import { TEMPLATES, fromTemplate } from './teamTemplates'
import { TeamSchema } from '../../shared/api'

const efforts = ['low', 'medium', 'high', 'xhigh', 'max']
const claude = { account: { id: 'c1', provider: 'claude' as const, label: 'work' }, default: 'claude-opus-5-5', models: ['claude-opus-5-5', 'claude-fable-5-1', 'claude-sonnet-5'].map((id) => ({ id, label: id, description: '', efforts, contextWindow: 1 })) }
const codex = { account: { id: 'x1', provider: 'codex' as const, label: 'personal' }, default: 'gpt-5.5', models: [{ id: 'gpt-5.5', label: 'GPT-5.5', description: '', efforts: ['low', 'medium', 'high', 'xhigh'], contextWindow: 1 }] }
const [review, , bugs] = TEMPLATES
const seats = (x: ReturnType<typeof fromTemplate>) => [x.model, ...x.workers.map((w) => w.model)].map((m) => `${m.accountId} ${m.model} ${m.effort}`)

describe('team templates', () => {
  it('prefers Opus 5.6 when the account also offers 5.5', () => {
    const updated = { ...claude, models: [...claude.models, { ...claude.models[0], id: 'claude-opus-5-6' }] }
    expect(fromTemplate(review, [updated]).model.model).toBe('claude-opus-5-6')
  })
  it('send review to the other provider when both are there', () => {
    expect(seats(fromTemplate(review, [claude, codex]))).toEqual(['c1 claude-opus-5-5 high', 'c1 claude-opus-5-5 high', 'x1 default xhigh'])
  })
  it('use other models and efforts on one provider, older ids and lower efforts when that is what it has', () => {
    expect(seats(fromTemplate(review, [claude]))).toEqual(['c1 claude-opus-5-5 high', 'c1 claude-fable-5-1 high', 'c1 claude-opus-5-5 max'])
    expect(seats(fromTemplate(bugs, [claude]))[1]).toBe('c1 claude-sonnet-5 medium')
    expect(seats(fromTemplate(review, [codex]))).toEqual(['x1 default high', 'x1 default high', 'x1 default xhigh'])
  })
  it('make teams the team file takes', () => {
    for (const tpl of TEMPLATES) for (const acc of [[claude, codex], [claude], [codex]]) expect(() => TeamSchema.parse(fromTemplate(tpl, acc))).not.toThrow()
  })
  it('leave models to pick with no account', () => {
    expect(fromTemplate(review, []).model).toEqual({ accountId: '', model: 'default', effort: 'high' })
  })
})
