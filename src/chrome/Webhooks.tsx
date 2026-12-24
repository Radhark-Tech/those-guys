import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { eventCatalog, eventNames, type EventName, type PublicEvent } from '../../shared/events'
import { dateLocale, t } from '../../shared/i18n'
import { AGENT_NAME, type Provider } from '../../shared/types'
import { WebhookInput, eligibleEvent, type WebhookDelivery, type WebhookStatus, type WebhookTest } from '../../shared/webhooks'
import { call, errText } from '../api'
import { useApp } from '../state/store'
import { SettingIcon } from './RailIcons'
import './webhooks.css'

type Scope = WebhookInput['scope']
type Page = { kind: 'list' | 'create' } | { kind: 'edit' | 'history' | 'test'; id: string }
type Prompt = { title: string; message: string; action: string; accept: () => Promise<void> }
type Controls = { run: (action: () => Promise<void>) => void; confirm: (prompt: Prompt) => void; back: () => void }
const groups = [...new Set(eventNames.map(name => eventCatalog[name].group))]
const date = (at: number) => new Date(at).toLocaleString(dateLocale())
const toggle = <T,>(items: T[], value: T) => items.includes(value) ? items.filter(x => x !== value) : [...items, value]
const payload = (row: WebhookDelivery): PublicEvent => JSON.parse(row.body)
const pending = (d: WebhookStatus) => !!d.nextAttempt && d.nextAttempt > Date.now()
const scopeLabel = (s: Scope) => s.scope === 'all' ? t('All projects and global events') : s.scope === 'global' ? t('Global only') : t('Projects: {n}', { n: s.projects.length })

export function webhookError(error: unknown) {
  const messages = new Map([
    ['Invalid webhook configuration', t('Check the URL, network permissions, events and filters.')],
    ['Webhook vault unavailable', t('Cannot access the system vault.')],
    ['Webhook storage unavailable', t('Cannot save webhook data.')],
    ['Webhook unavailable', t('Webhook unavailable.')],
    ['Webhook busy', t('Delivery in progress. Try again shortly.')],
    ['Webhook queue full or already pending', t('Queue full or event already pending.')],
    ['Webhook retry pending', t('Wait for the retry delay to end.')],
    ['Webhook test cancelled', t('Test cancelled.')],
  ])
  return messages.get(errText(error)) ?? t('Webhook operation failed.')
}

export function initialInput(d?: WebhookStatus): WebhookInput {
  if (!d) return { name: '', description: '', events: [], scope: { scope: 'all', projects: [], providers: [], workflows: [] }, allowLocal: false, allowHttp: false, heartbeat: 60 }
  const { name, description, events, scope, allowHttp, allowLocal, heartbeat } = d
  return { name, description, events, scope, allowHttp, allowLocal, heartbeat }
}

export function routingChanged(d: WebhookStatus, input: WebhookInput) {
  const route = (v: WebhookInput) => JSON.stringify([v.scope.scope, v.allowHttp, v.allowLocal,
    ...[v.events, v.scope.projects, v.scope.providers, v.scope.workflows].map(a => [...a].sort())])
  return !!input.url || route(d) !== route(input)
}

export function canReplay(d: WebhookStatus, row: WebhookDelivery) {
  const e = payload(row)
  return d.enabled && !d.suspended && !pending(d) && row.revision === d.revision && !e.test &&
    e.event !== 'state.snapshot' && d.events.includes(e.event) && eligibleEvent(d.scope, e.event)
}

function Outcome({ row }: { row: WebhookDelivery }) {
  const reason = { tls: t('TLS error'), network: t('Network error'), timeout: t('Timed out'),
    blocked: t('Address blocked'), http: t('Failed'), cancelled: t('Cancelled') }
  return <span className={row.reason ? 'wh-bad' : 'wh-ok'}><i className="wh-dot" />{row.reason ? reason[row.reason] : t('Delivered')}{row.code && ' · HTTP ' + row.code}</span>
}

const actionIcons = {
  back: 'M15 6l-6 6 6 6',
  next: 'M9 6l6 6-6 6',
  add: 'M12 5v14M5 12h14',
  history: 'M3 12a9 9 0 1 1 3 6.7M3 5v7h7m2-5v5l3 2',
  send: 'M3 10 21 3l-7 18-3-8-8-3Zm8 3L21 3',
  edit: 'm4 16-1 5 5-1L21 7l-4-4L4 16Zm10-10 4 4',
  remove: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
}
function ActionIcon({ name }: { name: keyof typeof actionIcons }) {
  return <svg className="ico" viewBox="0 0 24 24" aria-hidden><path d={actionIcons[name]} /></svg>
}

function Health({ d }: { d: WebhookStatus }) {
  const loss = { expired: t('Expired'), full: t('Queue full'), cancelled: t('Cancelled'), disk: t('Storage failure'), subscriber: t('Event overflow') }
  const beats = { off: t('Heartbeat off'), waiting: t('Waiting for heartbeat'), healthy: t('Heartbeat healthy'), late: t('Heartbeat late') }
  return <>
    <div className="wh-line wh-meta">
      {d.suspended ? <strong className="wh-bad">{t('Suspended')} · {d.suspended === 'vault' ? webhookError('Webhook vault unavailable') : d.suspended === 'disk' ? webhookError('Webhook storage unavailable') : t('Damaged record')}</strong>
        : !d.enabled ? t('Disabled') : d.sending ? t('Sending…') : !d.last && t('Waiting for events')}
      {d.last && <><Outcome row={d.last} />{payload(d.last).test && t('Test')} {date(d.last.at)}</>}
      <span>{t('Pending: {n}', { n: d.pending })}</span>
    </div>
    {pending(d) && <div className="wh-warn">{t('Retry after {time}', { time: date(d.nextAttempt!) })}</div>}
    {d.loss && <div className="wh-warn">{t('Lost events: {n}', { n: d.loss.count })} · {loss[d.loss.reason]} · {date(d.loss.at)}</div>}
    {d.events.includes('state.snapshot') && <div className={d.heartbeatStatus === 'late' ? 'wh-warn' : 'wh-meta'}>{beats[d.heartbeatStatus]}{d.lastHeartbeat && ' · ' + date(d.lastHeartbeat)}</div>}
  </>
}

function Modal({ title, close, children }: { title: string; close?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return <dialog className="wh-modal" ref={ref} aria-label={title} onCancel={e => { e.preventDefault(); close?.() }}
    onKeyDown={e => e.stopPropagation()}>
    <strong>{title}</strong>{children}
  </dialog>
}

type KeyState = 'waiting' | { key: string } | undefined
type Reveal = (state: KeyState) => void

// Keep Settings inert from the request through the one-time reveal.
export async function issueKey(reveal: Reveal, request: () => Promise<{ key: string }>) {
  reveal('waiting')
  try {
    const { key } = await request()
    reveal({ key })
  } catch (error) {
    reveal(undefined)
    throw error
  }
}

function SigningKey({ secret, close }: { secret: string; close: () => void }) {
  const [notice, setNotice] = useState('')
  async function copy() {
    try { await navigator.clipboard.writeText(secret); setNotice(t('Copied')) }
    catch { setNotice(t('Select the key and copy it manually.')) }
  }
  return <Modal title={t('Signing key')} close={close}>
    <p>{t('Save this key securely now. It will only be shown once.')}</p>
    <code>{secret}</code>
    <div role="status">{notice}</div>
    <div className="wh-line"><button className="btn" onClick={copy}>{t('Copy key')}</button>
      <button className="btn go" onClick={close}>{t('Close')}</button></div>
  </Modal>
}

function Protocol() {
  return <details className="wh-block">
    <summary>{t('Signing and delivery limits')}</summary>
    <p>{t('Use the literal ASCII key and the raw UTF-8 body. Each attempt has a new timestamp. Deduplicate by event ID. Sequence gaps are normal.')}</p>
    <pre>{'X-Those-Guys-Event\nX-Those-Guys-Event-Id\nX-Those-Guys-Timestamp\nX-Those-Guys-Delivery-Id\nX-Those-Guys-Signature: sha256=<hex>\n\nHMAC-SHA256(key, timestamp + "." + event_id + "." + delivery_id + "." + body)'}</pre>
    <p>{t('One delivery per destination at a time, four overall. Timeout 10 s, up to 8 attempts within 24 h. Queue limit per destination: 1,000 events or 5 MiB. History: 100 entries or 7 days.')}</p>
  </details>
}

export function WebhookSettings() {
  const [page, setPage] = useState<Page>({ kind: 'list' })
  const [list, setList] = useState<{ destinations: WebhookStatus[]; corrupt: string[] }>()
  const [history, setHistory] = useState<WebhookDelivery[]>()
  const [refresh, reload] = useState(0)
  const [prompt, confirm] = useState<Prompt>()
  const [secret, reveal] = useState<KeyState>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const historyId = page.kind === 'history' ? page.id : undefined
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const data = await call('webhooks:list')
        const rows = historyId && data.destinations.some(d => d.id === historyId) ? await call('webhooks:history', historyId) : undefined
        if (!stopped) { setList(data); setHistory(rows); setLoadError('') }
      } catch (e) { if (!stopped) setLoadError(webhookError(e)) }
      if (!stopped) timer = setTimeout(read, 4000)
    }
    void read()
    return () => { stopped = true; clearTimeout(timer) }
  }, [historyId, refresh])

  function go(next: Page) {
    setPage(next)
    setError('')
    setNotice('')
    setHistory(undefined)
    heading.current?.focus()
    heading.current?.scrollIntoView({ block: 'nearest' })
  }
  const back = () => go({ kind: 'list' })
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    setNotice('')
    confirm(undefined)
    try { await action() }
    catch (e) { setError(webhookError(e)) }
    finally { setBusy(false); reload(n => n + 1) }
  }
  const controls = { run, confirm, back }
  const remove = (id: string, name: string) => confirm({
    title: t('Delete {name}?', { name }), message: t('Pending deliveries, signing key and history will be permanently deleted.'),
    action: t('Delete'), accept: () => call('webhooks:remove', id),
  })
  const current = 'id' in page ? list?.destinations.find(d => d.id === page.id) : undefined
  return <div className="wh">
    <fieldset disabled={busy}>
      <div className="wh-line">
        {page.kind !== 'list' && <button className="btn ghost" onClick={back}><ActionIcon name="back" />{t('Back')}</button>}
        <h4 ref={heading} tabIndex={-1}>{page.kind === 'list' ? t('Destinations') + (list ? ' · ' + list.destinations.length : '')
          : page.kind === 'create' ? t('New webhook') : (page.kind === 'history' ? t('History') : page.kind === 'test' ? t('Test') : t('Edit')) + ' · ' + (current?.name ?? '')}</h4>
        {page.kind === 'list' && <button className="btn go" onClick={() => go({ kind: 'create' })}><ActionIcon name="add" />{t('Add webhook')}</button>}
      </div>
      {loadError && <div role="alert">{loadError} <button className="btn" onClick={() => reload(n => n + 1)}>{t('Retry')}</button></div>}
      {page.kind === 'list' ? <>
        <p>{t('Send signed POST requests with metadata only. Prompts, replies, transcripts and file contents stay private.')}</p>
        {!list && !loadError && t('Loading…')}
        {list && !list.destinations.length && !list.corrupt.length && <p className="wh-block">{t('No destinations yet. New webhooks start disabled.')}</p>}
        {list?.corrupt.map(id => <div key={id} className="wh-block wh-line"><span className="wh-bad">{t('Damaged record')} · {id}</span>
          <button className="btn trash" onClick={() => remove(id, id)}><ActionIcon name="remove" />{t('Delete')}</button></div>)}
        {list?.destinations.map(d => <article key={d.id} className="wh-block" aria-label={d.name}>
          <div className="wh-line">
            <SettingIcon name="webhooks" />
            <div className="wh-grow"><strong>{d.name}</strong><code>{d.maskedUrl}</code></div>
            <label className="tgl"><input type="checkbox" role="switch" aria-label={t('Enable {name}', { name: d.name })} checked={d.enabled} disabled={!!d.suspended}
              onChange={() => d.enabled ? confirm({ title: t('Disable {name}?', { name: d.name }),
                message: t('Pending deliveries will be cancelled. History is preserved.'),
                action: t('Disable'), accept: async () => { await call('webhooks:enable', d.id, false) } })
                : run(async () => { await call('webhooks:enable', d.id, true) })} /></label>
          </div>
          {d.description && <p>{d.description}</p>}
          <Health d={d} />
          <div className="wh-line wh-meta">
            <span className="wh-grow">{t('Events: {n}', { n: d.events.length })} · {scopeLabel(d.scope)}
              {d.scope.providers.length > 0 && ' · ' + d.scope.providers.map(p => AGENT_NAME[p]).join(', ')}
              {d.scope.workflows.length > 0 && ' · ' + t('Workflows: {n}', { n: d.scope.workflows.length })}</span>
            <div className="wh-line">
              <button className="btn" onClick={() => go({ kind: 'history', id: d.id })}><ActionIcon name="history" />{t('History')}</button>
              <button className="btn" disabled={!!d.suspended} onClick={() => go({ kind: 'test', id: d.id })}><ActionIcon name="send" />{t('Test::webhook')}</button>
              <button className="btn ghost" disabled={!!d.suspended} onClick={() => go({ kind: 'edit', id: d.id })}><ActionIcon name="edit" />{t('Edit')}</button>
              <button className="btn trash" onClick={() => remove(d.id, d.name)}><ActionIcon name="remove" />{t('Delete')}</button>
            </div>
          </div>
        </article>)}
        <Protocol />
      </> : page.kind === 'create' || (page.kind === 'edit' && current) ?
        <Editor d={current} controls={controls} reveal={reveal} />
        : !current ? t('Webhook unavailable.')
        : page.kind === 'test' ? <Preview d={current} run={run} />
        : <>
          <Health d={current} />
          <p>{t('Latest 100 deliveries within 7 days. Tests, snapshots and previous configurations cannot be replayed.')}</p>
          {!history ? t('Loading…') : !history.length && t('No deliveries yet.')}
          {history?.map(row => <details className="wh-block" key={row.deliveryId}>
            <summary>{payload(row).event} · {date(row.at)} · <Outcome row={row} /> {payload(row).test && t('Test')}</summary>
            <Delivery row={row} />
            <button className="btn" disabled={!canReplay(current, row)} onClick={() => run(async () => {
              await call('webhooks:replay', current.id, row.deliveryId)
              setNotice(t('Replay queued.'))
            })}>{t('Replay')}</button>
          </details>)}
        </>}
    </fieldset>
    <div className="wh-feedback">
      {error && <div role="alert">{error}</div>}
      <div role="status">{busy ? t('Working…') : notice}</div>
    </div>
    {prompt && <Modal title={prompt.title} close={() => confirm(undefined)}>
      <p>{prompt.message}</p>
      <div className="wh-line"><button className="btn" onClick={() => confirm(undefined)}>{t('Cancel')}</button>
        <button className="btn danger" onClick={() => run(prompt.accept)}>{prompt.action}</button></div>
    </Modal>}
    {secret === 'waiting' ? <Modal title={t('Signing key')}><p role="status">{t('Working…')}</p></Modal>
      : secret && <SigningKey secret={secret.key} close={() => { reveal(undefined); requestAnimationFrame(() => heading.current?.focus()) }} />}
  </div>
}

function Delivery({ row }: { row: WebhookDelivery }) {
  return <div className="wh-stack">
    <div className="wh-meta">{date(row.at)} · {row.durationMs} ms · {t('Attempt')} {row.attempts}/{payload(row).test ? 1 : 8}</div>
    {row.retryAt && <span className="wh-warn">{t('Retry after {time}', { time: date(row.retryAt) })}</span>}
    <code>{row.deliveryId}<br />SHA-256 · {row.digest}</code>
    <pre tabIndex={0}>{JSON.stringify(payload(row), null, 2)}</pre>
  </div>
}

function Preview({ d, input, run }: { d?: WebhookStatus; input?: WebhookInput; run: Controls['run'] }) {
  const options = input ?? d!
  const choices = options.events.filter(name => eligibleEvent(options.scope, name))
  const [event, choose] = useState(choices[0])
  const [sample, setSample] = useState<PublicEvent>()
  const [result, setResult] = useState<WebhookDelivery>()
  const [failure, setFailure] = useState('')
  const id = d?.id
  useEffect(() => {
    let stale = false
    setSample(undefined)
    setFailure('')
    call('webhooks:preview', { id, input, event }).then(value => {
      if (!stale) setSample(value)
    }, e => { if (!stale) setFailure(webhookError(e)) })
    return () => { stale = true }
  }, [id, input, event])
  function send() {
    const test: WebhookTest = { id, input, event }
    setResult(undefined)
    run(async () => setResult(await call('webhooks:test', test)))
  }
  return <div className="wh-stack">
    <label>{t('Synthetic event')}
      <select value={event} onChange={e => { setResult(undefined); choose(e.target.value as EventName) }}>
        {choices.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    <p>{t(eventCatalog[event].description)}</p>
    <p>{t('Fictional data. Testing does not enable the destination or add events to its queue.')}</p>
    <p>{d && !input?.url ? t('Sends one test using the saved signing key, even when disabled.')
      : t('New URLs use a temporary test key. An unchanged URL uses its saved key.')}</p>
    {d && pending(d) && <span className="wh-warn">{t('Retry after {time}', { time: date(d.nextAttempt!) })}</span>}
    {failure && <div role="alert">{failure}</div>}
    <div className="wh-line">
      <button className="btn" disabled={!sample || (!!result?.retryAt && result.retryAt > Date.now()) || !!d?.sending || !!d?.suspended || (!!d && pending(d))} onClick={send}>{t('Send test')}</button>
      <span role="status">{result && <Outcome row={result} />}</span>
    </div>
    {result ? <Delivery row={result} /> : sample && <pre tabIndex={0}>{JSON.stringify(sample, null, 2)}</pre>}
    <Protocol />
  </div>
}

function Filters({ scope, set }: { scope: Scope; set: (s: Scope) => void }) {
  const projects = useApp(s => s.projects)
  const workflows = useApp(s => s.workflows)
  function choices(field: 'projects' | 'workflows', items: { id: string; name: string }[]) {
    const ids = new Map(items.map(x => [x.id, x.name]))
    for (const id of scope[field]) if (!ids.has(id)) ids.set(id, t('Unavailable') + ' · ' + id)
    return <div className="wh-choices">
      {!ids.size && t('None available')}
      {[...ids].map(([id, name]) => <label key={id}><input type="checkbox" checked={scope[field].includes(id)}
        onChange={() => set({ ...scope, [field]: toggle(scope[field], id) })} />{name}</label>)}
    </div>
  }
  return <div className="wh-stack">
    <p>{t('Match any selected value within a filter and all filters together. Missing fields do not match. Leave providers or workflows empty to include all.')}</p>
    <label>{t('Project scope')}
      <select value={scope.scope} onChange={e => set({ ...scope, scope: e.target.value as Scope['scope'], projects: [] })}>
        <option value="all">{t('All projects and global events')}</option>
        <option value="global">{t('Global only')}</option>
        <option value="specific">{t('Specific projects, excluding global events')}</option>
      </select>
    </label>
    {scope.scope === 'specific' && choices('projects', projects)}
    <strong>{t('Providers')}</strong>
    <div className="wh-choices">{(Object.keys(AGENT_NAME) as Provider[]).map(p => <label key={p}>
      <input type="checkbox" checked={scope.providers.includes(p)} onChange={() => set({ ...scope, providers: toggle(scope.providers, p) })} />{AGENT_NAME[p]}</label>)}</div>
    <strong>{t('Workflows')}</strong>
    {choices('workflows', workflows)}
    {!eligibleEvent(scope, 'meeting.started') && <p>{t('Meetings are global and have no provider or workflow.')}</p>}
    {!eligibleEvent(scope, 'workflow.started') && <span className="wh-warn">{t('Antigravity alone excludes workflows. Clear the workflow filter or add another provider.')}</span>}
  </div>
}

function Events({ input, patch }: { input: WebhookInput; patch: (p: Partial<WebhookInput>) => void }) {
  return <div>
    {groups.map(group => {
      const names = eventNames.filter(name => eventCatalog[name].group === group)
      const selected = names.filter(name => input.events.includes(name)).length
      const state = names.includes('state.snapshot')
      return <details key={group} className="wh-block">
        <summary>{t(group)} · {selected}/{names.length}</summary>
        {!state && <button className="btn ghost" onClick={() => patch({ events: selected === names.length ?
          input.events.filter(name => !names.includes(name)) : [...new Set([...input.events, ...names])] })}>
          {selected === names.length ? t('Clear selection') : t('Select all')}</button>}
        {state && <><p>{t(eventCatalog['state.snapshot'].description)}</p>
          <p>{t('Sent on activation, startup, recovery and grouped changes. Waiting includes approvals. Asynchronous questions are counted separately.')}</p></>}
        {names.map(name => <label className="wh-event" key={name}>
          <input type="checkbox" checked={input.events.includes(name)} onChange={() => patch({ events: toggle(input.events, name) })} />
          <span><code>{name}</code>{!state && <small>{t(eventCatalog[name].description)}</small>}
            {!eligibleEvent(input.scope, name) && <small className="wh-warn">{t('Excluded by filters')}</small>}</span>
        </label>)}
        {state && selected > 0 && <label>{t('Periodic heartbeat')}
          <select value={input.heartbeat} onChange={e => patch({ heartbeat: Number(e.target.value) as WebhookInput['heartbeat'] })}>
            <option value={0}>{t('Off')}</option><option value={30}>30 s</option><option value={60}>1 min</option><option value={300}>5 min</option><option value={900}>15 min</option>
          </select></label>}
      </details>
    })}
  </div>
}

export function validation(input: WebhookInput, editing: boolean) {
  if (!input.name.trim()) return t('Enter a name.')
  if (input.url || !editing) {
    const invalid = t('Enter an HTTPS URL without credentials or fragments. HTTP requires both local permissions.')
    try {
      const raw = input.url ?? ''
      const url = new URL(raw)
      if (!/^https?:\/\/[^/]/i.test(raw) || /[\s#\\]/.test(raw) || raw.split('/')[2].includes('@') ||
        (url.protocol === 'http:' && !(input.allowLocal && input.allowHttp))) return invalid
    } catch { return invalid }
  }
  if (input.scope.scope === 'specific' && !input.scope.projects.length) return t('Select at least one project.')
  if (!input.events.some(e => eligibleEvent(input.scope, e))) return t('Select at least one event that matches the filters.')
  return WebhookInput.safeParse(input).success ? '' : webhookError('Invalid webhook configuration')
}

function Editor({ d, controls, reveal }: { d?: WebhookStatus; controls: Controls; reveal: Reveal }) {
  const [input, set] = useState(() => initialInput(d))
  const [tab, select] = useState(0)
  const patch = (fields: Partial<WebhookInput>) => set({ ...input, ...fields })
  const { back, run, confirm } = controls
  const problem = validation(input, !!d)
  async function save() {
    if (d) await call('webhooks:update', d.id, input)
    else await issueKey(reveal, () => call('webhooks:create', input))
    back()
  }
  function submit() {
    if (d && routingChanged(d, input)) confirm({ title: t('Change delivery settings?'),
      message: t('Changing the URL, permissions, events or filters cancels pending deliveries and blocks replay of previous history.'),
      action: t('Save changes'), accept: save })
    else run(save)
  }
  return <>
    <div className="segs" role="group" aria-label={t('Webhook settings')}>
      {[t('Destination'), t('Events: {n}', { n: input.events.length }), t('Filters'), t('Preview')].map((title, i) =>
        <button key={i} aria-pressed={tab === i} onClick={() => select(i)}>{title}</button>)}
    </div>
    {tab === 0 ? <div className="wh-stack">
      <label>{t('Name')}<input type="text" maxLength={80} value={input.name} onChange={e => patch({ name: e.target.value })} /></label>
      <label>{t('Description (optional)')}<input type="text" maxLength={256} value={input.description} onChange={e => patch({ description: e.target.value })} /></label>
      <label>URL<input type="password" autoComplete="new-password" maxLength={2048} value={input.url ?? ''} placeholder={d?.maskedUrl ?? 'https://…'} onChange={e => patch({ url: e.target.value || undefined })} /></label>
      {d && <p>{t('Leave blank to keep the saved URL.')}</p>}
      <p>{t('HTTPS by default. The full URL and signing key are encrypted on this device. Only metadata is sent.')}</p>
      <label className="wh-event"><input type="checkbox" checked={input.allowLocal} onChange={e => patch({ allowLocal: e.target.checked, allowHttp: false })} />{t('Allow private network and loopback access')}</label>
      {input.allowLocal && <label className="wh-event wh-warn"><input type="checkbox" checked={input.allowHttp} onChange={e => patch({ allowHttp: e.target.checked })} />{t('Allow local HTTP. The URL and payload travel without encryption.')}</label>}
      {d ? <div className="wh-line"><button className="btn" onClick={() => confirm({ title: t('Rotate signing key?'),
        message: t('The existing key will stop working immediately. Update your receiver with the new key.'),
        action: t('Rotate key'), accept: () => issueKey(reveal, () => call('webhooks:rotate', d.id)) })}>{t('Rotate key')}</button></div>
        : <p>{t('Created disabled. The signing key is shown once after saving.')}</p>}
    </div> : tab === 1 ? <Events input={input} patch={patch} /> : tab === 2 ?
      <Filters scope={input.scope} set={scope => patch({ scope })} /> : !problem && <Preview input={input} d={d} run={run} />}
    <div className="wh-line wh-block">
      <span className="wh-meta wh-grow" role="status">{problem}</span>
      <button className="btn" onClick={back}>{t('Cancel')}</button>
      {tab < 3 && <button className="btn" onClick={() => select(tab + 1)}>{t('Next')}<ActionIcon name="next" /></button>}
      <button className="btn go" disabled={!!problem} onClick={submit}>{d ? t('Save changes') : t('Create webhook')}</button>
    </div>
  </>
}
