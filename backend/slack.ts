import { secrets } from '../sidecar/host'
import { host } from '../sidecar/rpc'
import { load, save } from './store'
import { t } from '../shared/i18n'
import { KEYCHAIN } from './platform'
import { SNAPSHOT_LINE, withoutSnapshots, type SlackChannel, type SlackState } from '../shared/types'

/**
 * Slack through the user's own Slack app ("Those guys", from MANIFEST). With its bot token it posts: a meeting's card
 * with the summary in its thread, a loop's answer in the thread it started from. With an app-level token it also
 * hears Slack, over Socket Mode (no public URL): mentions of the app, reactions, messages and DMs, which start loops.
 * The tokens are kept encrypted in the Keychain-backed safeStorage, in <userData>/slack.json.
 */
export const MANIFEST = {
  display_information: { name: 'Those guys', description: 'Meeting summaries and loops from Those guys', background_color: '#1d1e2b' },
  features: { bot_user: { display_name: 'Those guys', always_online: false }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
  oauth_config: { scopes: { bot: ['chat:write', 'chat:write.public', 'files:write', 'channels:read', 'groups:read', 'users:read', 'app_mentions:read', 'channels:history', 'groups:history', 'im:history', 'reactions:read'] } },
  settings: { event_subscriptions: { bot_events: ['app_mention', 'reaction_added', 'message.channels', 'message.groups', 'message.im'] }, org_deploy_enabled: false, socket_mode_enabled: true, token_rotation_enabled: false },
}

const API = () => process.env.TG_SLACK_API ?? 'https://slack.com/api' // a local fake Slack in tests
/** The bot token and its workspace; the app-level token that hears Slack, the app's id (for links to its settings), and who you are there (from Say hi). */
type Saved = { token: string; team: string; app?: string; appId?: string; me?: { id: string; name: string } }
const isLegacyToken = (token: string) => secrets.isLegacy?.(token) ?? false

async function token(): Promise<string | null> {
  const s = load<Saved | null>('slack.json', null)
  if (!s?.token) return null
  try {
    const plain = await secrets.unseal(s.token)
    if (isLegacyToken(s.token) && load<Saved | null>('slack.json', null)?.token === s.token) {
      save('slack.json', { ...s, token: await secrets.seal(plain) })
    }
    return plain
  } catch (error) {
    if (isLegacyToken(s.token)) throw error
    return null
  }
}

// A function: t() needs the app's language, set once the app is ready.
const why = (): Record<string, string> => ({
  invalid_auth: t('Slack refused the token. Connect again with the Bot User OAuth Token (xoxb-…).'),
  not_authed: t('Slack refused the token. Connect again with the Bot User OAuth Token (xoxb-…).'),
  account_inactive: t('That Slack app was removed or its token revoked. Connect again.'),
  token_revoked: t('That Slack app was removed or its token revoked. Connect again.'),
  not_in_channel: t('The Those guys app isn’t in that private channel. In Slack, type /invite @Those guys there, then send again.'),
  channel_not_found: t('Slack can’t find that channel. For a private one, invite @Those guys to it first.'),
  is_archived: t('That channel is archived.'),
  missing_scope: t('The Slack app is missing a permission: recreate it from the manifest, reinstall it, and connect the new token.'),
  ratelimited: t('Slack is rate limiting; try again in a minute.'),
})
const fail = (method: string, error: string) => new Error(why()[error] ?? t('Slack {method} failed: {error}', { method, error }))

/** One Web API call. `form` for the methods that only take form fields; JSON otherwise. */
async function api(method: string, params: Record<string, unknown>, opts: { form?: boolean; tok?: string } = {}): Promise<any> {
  const tok = opts.tok ?? (await token())
  if (!tok) throw new Error(t('Connect Slack first.'))
  const form = opts.form || method === 'conversations.list'
  const res = await fetch(`${API()}/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
    body: form ? new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])) : JSON.stringify(params),
  })
  if (!res.ok) throw new Error(`Slack ${method}: HTTP ${res.status}`)
  const r = await res.json()
  if (!r.ok) throw Object.assign(fail(method, r.error), { slack: r.error })
  return r
}

const saved = () => load<Saved | null>('slack.json', null)
const keep = (patch: Partial<Saved>) => {
  const s = saved()
  if (s) save('slack.json', { ...s, ...patch })
}

let lookedForApp = false
/** The app's id, for links to its settings page: asked once (connections from before it was kept). */
async function findApp() {
  const bot = (await api('auth.test', {})).bot_id
  if (bot) keep({ appId: String((await api('bots.info', { bot }, { form: true })).bot?.app_id ?? '') || undefined })
}

export async function slackStatus(): Promise<SlackState | null> {
  const s = saved()
  if (!s?.token || !(await token())) return null
  if (!s.appId && !lookedForApp) {
    lookedForApp = true
    await findApp().catch(() => {})
  }
  const now = saved() ?? s
  return { team: now.team, ...(now.appId ? { appId: now.appId } : {}), listening: !!now.app && !sock.error, ...(now.me ? { me: now.me } : {}), ...(sock.error ? { error: sock.error } : {}) }
}
/** Who you are on Slack, once you said hi. */
export const slackMe = () => saved()?.me

export async function connectSlack(raw: string) {
  const tok = raw.trim()
  if (!/^xoxb-/.test(tok)) throw new Error(t('That isn’t a bot token: copy the Bot User OAuth Token, it starts with xoxb-.'))
  if (!(await secrets.available())) throw new Error(t('{keychain} isn’t available to keep the token safe.', { keychain: KEYCHAIN }))
  const r = await api('auth.test', {}, { tok })
  const was = saved()
  save('slack.json', { ...(was?.team === r.team ? was : {}), token: await secrets.seal(tok), team: r.team } satisfies Saved) // the same workspace keeps its app token and you
  lookedForApp = false
  return { team: String(r.team) }
}

export const disconnectSlack = () => (stopListening(), save('slack.json', null))

/** Public channels, and the private ones the app was invited to. */
export async function slackChannels() {
  const out: SlackChannel[] = []
  let cursor = ''
  do {
    const r = await api('conversations.list', { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000', ...(cursor ? { cursor } : {}) })
    for (const c of r.channels ?? []) out.push({ id: c.id, name: c.name, private: !!c.is_private, member: !!c.is_member })
    cursor = r.response_metadata?.next_cursor ?? ''
  } while (cursor && out.length < 5000)
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** The workspace's people, to send to as a DM from the app (posting to a user id lands in its Messages tab). */
export async function slackPeople() {
  const out: { id: string; name: string; private: boolean; person: true }[] = []
  let cursor = ''
  do {
    const r = await api('users.list', { limit: '1000', ...(cursor ? { cursor } : {}) }, { form: true })
    for (const u of r.members ?? [])
      if (!u.deleted && !u.is_bot && u.id !== 'USLACKBOT') out.push({ id: u.id, name: u.profile?.display_name || u.real_name || u.name, private: true, person: true })
    cursor = r.response_metadata?.next_cursor ?? ''
  } while (cursor && out.length < 5000)
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** An image uploaded unshared, for a message's blocks to show by its id; with `to`, any file shared in that thread, `comment` above it. */
async function upload(filename: string, data: Buffer, title: string, to?: { channel: string; ts: string; comment?: string }) {
  const up = await api('files.getUploadURLExternal', { filename, length: String(data.length), ...(!to && { alt_txt: title }) }, { form: true })
  const put = await fetch(up.upload_url, { method: 'POST', body: new Uint8Array(data) })
  if (!put.ok) throw new Error(`Slack upload: HTTP ${put.status}`)
  await api('files.completeUploadExternal', { files: [{ id: up.file_id, title }], ...(to && { channel_id: to.channel, thread_ts: to.ts, ...(to.comment && { initial_comment: to.comment }) }) }, { form: true })
  return String(up.file_id)
}
/** A file in a thread (`channel` and `ts` as posting its first message returned them). */
export const threadFile = (channel: string, ts: string, filename: string, data: Buffer, title: string, comment?: string) => upload(filename, data, title, { channel, ts, comment })
/** A message of its own (to a channel, or a person by their id) with a file in its thread. */
export async function postFile(to: string, text: string, filename: string, data: Buffer, title: string) {
  const parent = await api('chat.postMessage', { channel: to, text: mrkdwn(text), unfurl_links: false })
  await threadFile(String(parent.channel), String(parent.ts), filename, data, title)
}

/** Slack takes a moment to process an uploaded image: a not-ready one is retried, then the message goes without its images rather than not at all. */
async function postWithImages(params: Record<string, unknown>, blocks: any[], wait: number) {
  const images = blocks.some((b) => b.type === 'image')
  for (let i = 0; ; i++) {
    try {
      return await api('chat.postMessage', { ...params, blocks: i < 5 ? blocks : blocks.filter((b) => b.type !== 'image') })
    } catch (err: any) {
      if (err.slack !== 'invalid_blocks' || !images || i >= 5) throw err
      await sleep(wait)
    }
  }
}

/** The summary as markdown blocks, its snapshot lines as image blocks in their place (`ids`: snapshot file → uploaded id). */
function summaryBlocks(md: string, ids: Map<string, string>) {
  const blocks: any[] = []
  let text: string[] = []
  const flush = () => {
    if (text.join('').trim()) blocks.push({ type: 'markdown', text: text.join('\n').trim() })
    text = []
  }
  for (const l of md.split('\n')) {
    const s = SNAPSHOT_LINE.exec(l)
    if (!s) text.push(l)
    else if (ids.has(s[2])) {
      flush()
      blocks.push({ type: 'image', slack_file: { id: ids.get(s[2]) }, alt_text: s[1].trim() || s[2] })
    }
  }
  flush()
  return blocks
}

/**
 * The message: `by` (who shared it), the card image with `title` as its text, then `thread` (markdown) as a reply, with
 * the `shots` (snapshots) it places shown where it puts them. Images go up unshared and are referenced from the messages.
 */
export async function postCard(channel: string, card: Buffer, title: string, line: string, thread: string, by: string, shots: { file: string; data: Buffer }[] = [], wait = 1500) {
  const cardId = await upload('meeting.png', card, title)
  const ids = new Map<string, string>()
  for (const s of shots.slice(0, 20)) ids.set(s.file, await upload(s.file, s.data, s.file)) // ponytail: 20 a summary; Slack allows 50 blocks a message

  const shared = { type: 'context', elements: [{ type: 'mrkdwn', text: by }] }
  const head = { type: 'section', text: { type: 'mrkdwn', text: `*${title}*\n${line}` } }
  const parent = await postWithImages({ channel, text: title, unfurl_links: false }, [shared, { type: 'image', slack_file: { id: cardId }, alt_text: title }, head], wait)
  const md = thread.slice(0, 11_900) // the markdown blocks' limit, together
  try {
    await postWithImages({ channel: parent.channel, thread_ts: parent.ts, text: plain(md) }, summaryBlocks(md, ids), wait)
  } catch (err: any) {
    if (err.slack !== 'invalid_blocks') throw err
    await api('chat.postMessage', { channel: parent.channel, thread_ts: parent.ts, text: mrkdwn(thread) }) // a workspace without markdown blocks
  }
  const link = await api('chat.getPermalink', { channel: parent.channel, message_ts: parent.ts }, { form: true }).then((r) => String(r.permalink)).catch(() => undefined)
  return { channel: String(parent.channel), ts: String(parent.ts), link, image: !!parent.message?.blocks?.some((b: any) => b.type === 'image') }
}

/** The notification text: markdown without its marks. */
const plain = (md: string) => withoutSnapshots(md).replace(/^#+\s*/gm, '').replace(/\*\*(.+?)\*\*/g, '$1').slice(0, 3000)
/** Slack's own mrkdwn, for workspaces without the markdown block. */
export const mrkdwn = (md: string) =>
  withoutSnapshots(md).replace(/^#+\s*(.+)$/gm, '*$1*').replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^(\s*)[-*]\s+/gm, '$1• ').slice(0, 39_000)

/* ---------- the card: a meeting's name on the app's colors ---------- */

/** The card as a PNG, drawn by the shell (the title on the app's gradient, the brand's five colors, the meeting's line below). */
export async function renderCard(title: string, meta: string): Promise<Buffer> {
  return Buffer.from(await host<string>('card.render', { title, meta }), 'base64')
}

/* ---------- hearing Slack: Socket Mode, with the app-level token ---------- */

/** What Slack sends that loops start from (the Events API's event). */
export type SlackEvent = {
  type: string
  user?: string
  text?: string
  channel?: string
  channel_type?: string
  ts?: string
  thread_ts?: string
  subtype?: string
  bot_id?: string
  reaction?: string
  item?: { type: string; channel: string; ts: string }
}

const sock: { ws?: WebSocket; error?: string; tries: number; timer?: ReturnType<typeof setTimeout> } = { tries: 0 }
let onEvent: (e: SlackEvent) => void = () => {}
export const onSlackEvent = (f: (e: SlackEvent) => void) => void (onEvent = f)
const hi = new Set<(e: SlackEvent) => void>()

/** Check an app-level token, keep it and start hearing Slack. */
export async function listenSlack(raw: string) {
  const tok = raw.trim()
  if (!/^xapp-/.test(tok)) throw new Error(t('That isn’t an app-level token: generate one under Basic Information → App-Level Tokens, with connections:write. It starts with xapp-.'))
  if (!saved()) throw new Error(t('Connect Slack first.'))
  await api('apps.connections.open', {}, { tok, form: true })
  keep({ app: await secrets.seal(tok) })
  sock.error = undefined
  await startListening()
}

/** Open the socket (again): every envelope is acknowledged, its event handed on; a closed socket opens again, a refused token stops it and says so. */
export async function startListening() {
  stopListening()
  const s = saved()
  if (!s?.app) return
  let url: string
  try {
    url = String((await api('apps.connections.open', {}, { tok: await secrets.unseal(s.app), form: true })).url)
  } catch (e: any) {
    if (e?.slack && e.slack !== 'ratelimited') return broke(String(e.message ?? e))
    return again()
  }
  const ws = new WebSocket(url)
  sock.ws = ws
  ws.onmessage = (m) => {
    let x: any
    try {
      x = JSON.parse(String(m.data))
    } catch {
      return
    }
    if (x.envelope_id) ws.send(JSON.stringify({ envelope_id: x.envelope_id }))
    if (x.type === 'hello') sock.tries = 0
    else if (x.type === 'disconnect') ws.close() // Slack moves the connection now and then: open a new one
    else if (x.type === 'events_api' && x.payload?.event) heard(x.payload.event)
  }
  ws.onclose = () => sock.ws === ws && again()
}
const again = () => void (sock.timer = setTimeout(() => void startListening(), Math.min(60_000, 2000 * 2 ** sock.tries++)))
export function stopListening() {
  const ws = sock.ws
  sock.ws = undefined
  clearTimeout(sock.timer)
  ws?.close()
}
function broke(why: string) {
  if (sock.error) return
  sock.error = why
  note(`stopped hearing: ${why}`)
  void import('./inbox').then(({ addInbox }) => addInbox({ tone: 'err', title: t('Slack stopped hearing'), body: t('{why} Loops that start from Slack wait until it’s fixed; the others go on.', { why }), act: 'slack' }))
}
// loaded when needed: posting a meeting needs neither (nor what they load)
const note = (msg: string) => void import('./log').then(({ log }) => log('slack', msg))

function heard(e: SlackEvent) {
  if (e.type === 'app_mention') for (const f of [...hi]) f(e)
  try {
    onEvent(e)
  } catch (err: any) {
    note(`event: ${err?.message ?? err}`)
  }
}

/** Wait for the next mention of the app: whoever wrote it is you on Slack (kept). null after `ms`, or once stopped. */
export function waitHi(ms = 5 * 60_000): Promise<{ name: string; channel: string; text: string } | null> {
  stopHi()
  return new Promise((done) => {
    const f = (e: SlackEvent) => {
      hi.delete(f)
      clearTimeout(timer)
      void Promise.all([person(e.user ?? ''), channelName(e.channel ?? '')]).then(([who, channel]) => {
        if (who) keep({ me: who })
        done({ name: who?.name ?? '', channel, text: e.text ?? '' })
      })
    }
    const timer = setTimeout(() => (hi.delete(f), done(null)), ms)
    hi.add(f)
    stopHi = () => (hi.delete(f), clearTimeout(timer), done(null))
  })
}
/** The steps closed: the next mention is no longer you saying hi (someone else could be first). */
export let stopHi = () => {}

const names = new Map<string, string>()
/** A channel's name ('' for a DM). */
export async function channelName(id: string): Promise<string> {
  if (!id || id.startsWith('D')) return ''
  if (!names.has(id)) names.set(id, String((await api('conversations.info', { channel: id }, { form: true }).catch(() => null))?.channel?.name ?? ''))
  return names.get(id)!
}
/** A person by id: their display name. */
export async function person(id: string): Promise<{ id: string; name: string } | null> {
  if (!id) return null
  const u = (await api('users.info', { user: id }, { form: true }).catch(() => null))?.user
  return u ? { id, name: u.profile?.display_name || u.real_name || u.name } : null
}
/** The message at `ts` (a reaction names only that), and its thread if it's in one. */
export async function slackMessage(channel: string, ts: string): Promise<{ text: string; user?: string; thread?: string } | null> {
  const find = (r: any) => r?.messages?.find((x: any) => x.ts === ts)
  const m = find(await api('conversations.history', { channel, latest: ts, inclusive: 'true', limit: '1' }, { form: true }).catch(() => null))
    ?? find(await api('conversations.replies', { channel, ts, limit: '1' }, { form: true }).catch(() => null))
  return m ? { text: String(m.text ?? ''), user: m.user, thread: m.thread_ts } : null
}
export const slackLink = (channel: string, ts: string) => api('chat.getPermalink', { channel, message_ts: ts }, { form: true }).then((r) => String(r.permalink), () => '')
/** An agent's words, which someone else's text may have steered: without Slack's `<!channel>`, `<!here>` and the like, so it can't ring everyone. */
export const noPing = (s: string) => s.replace(/<!/g, '&lt;!')
/** A message from the app: `to` 'me' is a DM to you (who said hi), else a channel the app is in (#releases). */
export function postSlack(to: string, text: string) {
  const channel = to === 'me' ? saved()?.me?.id : to.replace(/^#/, '')
  if (!channel) throw new Error(t('Slack doesn’t know who you are yet: say hi to it once, from You → Slack.'))
  return api('chat.postMessage', { channel, text: mrkdwn(text), unfurl_links: false })
}
/** A reply in the thread of the message at `ts` (markdown, as Slack's mrkdwn). */
export const replyInThread = (channel: string, ts: string, text: string) => api('chat.postMessage', { channel, thread_ts: ts, text: mrkdwn(noPing(text)), unfurl_links: false })
