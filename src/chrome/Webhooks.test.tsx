import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { setLang } from '../../shared/i18n'
import { WebhookInput, type WebhookDelivery, type WebhookStatus } from '../../shared/webhooks'
import { canReplay, initialInput, issueKey, routingChanged, validation, webhookError, WebhookSettings } from './Webhooks'

vi.mock('../state/store', () => ({}))
vi.mock('../api', () => ({ errText: (e: unknown) => e instanceof Error ? e.message : String(e) }))

const destination: WebhookStatus = {
  ...initialInput(), name: 'Build', id: 'local', maskedUrl: 'https://example.invalid/••••',
  events: ['agent.started', 'agent.completed', 'state.snapshot'], revision: 2, enabled: true,
  pending: 0, sending: false, heartbeatStatus: 'healthy',
}
const row: WebhookDelivery = {
  deliveryId: 'dlv_test', at: 1, durationMs: 30, attempts: 1, revision: 2,
  body: JSON.stringify({ event: 'agent.completed', test: false }), digest: '0'.repeat(64),
}

describe('webhook settings', () => {
  it('locks navigation before key IPC and replaces the wait with only the returned key', async () => {
    const reveal = vi.fn()
    let finish!: (reply: { key: string; destination: WebhookStatus }) => void
    const pending = issueKey(reveal, () => {
      expect(reveal).toHaveBeenCalledWith('waiting')
      return new Promise(resolve => { finish = resolve })
    })
    expect(reveal).toHaveBeenCalledTimes(1)
    finish({ key: 'synthetic', destination })
    await pending
    expect(reveal.mock.calls).toEqual([['waiting'], [{ key: 'synthetic' }]])
  })

  it('releases the wait on vault failure and forwards the error', async () => {
    const reveal = vi.fn()
    await expect(issueKey(reveal, async () => { throw new Error('Webhook vault unavailable') }))
      .rejects.toThrow('Webhook vault unavailable')
    expect(reveal.mock.calls).toEqual([['waiting'], [undefined]])
  })

  it('renders the localized entry point without requiring a live bridge', () => {
    try {
      setLang('pt-BR')
      expect(renderToStaticMarkup(<WebhookSettings />)).toContain('Adicionar webhook')
      expect(webhookError(new Error('Webhook busy'))).toContain('Envio em andamento')
    } finally { setLang('en') }
    expect(renderToStaticMarkup(<WebhookSettings />)).toContain('Add webhook')
    expect(webhookError(new Error('https://example.invalid/secret'))).toBe('Webhook operation failed.')
  })

  it('edits only allowed fields and never submits a masked URL', () => {
    const input = initialInput(destination)
    expect(WebhookInput.parse(input)).toEqual(input)
    expect(input).not.toHaveProperty('url')
    expect(validation(input, true)).toBe('')
    expect(validation(input, false)).toBeTruthy()
    expect(initialInput()).toMatchObject({ allowLocal: false, allowHttp: false, events: [], heartbeat: 60 })
  })

  it('requires both opt-ins for local HTTP and rejects URL credentials and fragments', () => {
    const input = { ...initialInput(destination), url: 'http://127.0.0.1/hook' }
    for (const [allowLocal, allowHttp] of [[true, false], [false, true], [false, false]]) {
      expect(validation({ ...input, allowLocal, allowHttp }, false)).toBeTruthy()
    }
    expect(validation({ ...input, allowLocal: true, allowHttp: true }, false)).toBe('')
    for (const url of ['https://user@example.invalid', 'https://example.invalid/#token', 'file:///tmp/a']) {
      expect(validation({ ...input, url }, false)).toBeTruthy()
    }
  })

  it('blocks empty or incompatible filters without excluding standalone Antigravity runs', () => {
    const input = initialInput(destination)
    expect(validation({ ...input, scope: { ...input.scope, scope: 'specific' } }, true)).toBeTruthy()
    const scope = { ...input.scope, providers: ['antigravity' as const] }
    expect(validation({ ...input, scope, events: ['workflow.completed', 'meeting.ended'] }, true)).toBeTruthy()
    expect(validation({ ...input, scope }, true)).toBe('')
    expect(validation({ ...input, scope: { ...scope, workflows: ['one'] } }, true)).toBeTruthy()
  })

  it('warns on routing changes but not sorting, renaming or heartbeat changes', () => {
    const input = initialInput(destination)
    expect(routingChanged(destination, { ...input, events: [...input.events].reverse(), name: 'Other', heartbeat: 0 })).toBe(false)
    expect(routingChanged(destination, { ...input, url: 'https://example.invalid/new' })).toBe(true)
    expect(routingChanged(destination, { ...input, allowLocal: true })).toBe(true)
    expect(routingChanged(destination, { ...input, events: ['agent.completed'] })).toBe(true)
    expect(routingChanged(destination, { ...input, scope: { ...input.scope, scope: 'global' } })).toBe(true)
  })

  it('only offers replay of eligible facts on the current active revision outside backoff', () => {
    expect(canReplay(destination, row)).toBe(true)
    for (const change of [{ enabled: false }, { suspended: 'vault' as const }, { nextAttempt: Date.now() + 60000 }, { revision: 3 }]) {
      expect(canReplay({ ...destination, ...change }, row)).toBe(false)
    }
    for (const event of [{ event: 'agent.started', test: true }, { event: 'state.snapshot' }, { event: 'agent.failed' }]) {
      expect(canReplay(destination, { ...row, body: JSON.stringify(event) })).toBe(false)
    }
  })
})
