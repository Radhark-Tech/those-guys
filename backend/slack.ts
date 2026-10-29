import { secrets } from '../sidecar/host'
import { host } from '../sidecar/rpc'
import { load, save } from './store'
import { t } from '../shared/i18n'
import { KEYCHAIN } from './platform'
import { SNAPSHOT_LINE, withoutSnapshots } from '../shared/types'

/**
 * Posting meetings to Slack with the user's own Slack app ("Those guys", from MANIFEST) and its bot token:
 * a card image with the meeting's name as the message, the summary in its thread. No agent, no tokens.
 * The token is kept encrypted in the Keychain-backed safeStorage, in <userData>/slack.json.
 */
export const MANIFEST = {
  display_information: { name: 'Those guys', description: 'Meeting summaries from Those guys', background_color: '#1d1e2b' },
  features: { bot_user: { display_name: 'Those guys', always_online: false }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: true } },
  oauth_config: { scopes: { bot: ['chat:write', 'chat:write.public', 'files:write', 'channels:read', 'groups:read', 'users:read'] } },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
}

const API = () => process.env.TG_SLACK_API ?? 'https://slack.com/api' // a local fake Slack in tests
type Saved = { token: string; team: string }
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

export const slackStatus = async () => {
  const s = load<Saved | null>('slack.json', null)
  return s?.token && (await token()) ? { team: s.team } : null
}

export async function connectSlack(raw: string) {
  const tok = raw.trim()
  if (!/^xoxb-/.test(tok)) throw new Error(t('That isn’t a bot token: copy the Bot User OAuth Token, it starts with xoxb-.'))
  if (!(await secrets.available())) throw new Error(t('{keychain} isn’t available to keep the token safe.', { keychain: KEYCHAIN }))
  const r = await api('auth.test', {}, { tok })
  save('slack.json', { token: await secrets.seal(tok), team: r.team } satisfies Saved)
  return { team: String(r.team) }
}

export const disconnectSlack = () => save('slack.json', null)

/** Public channels, and the private ones the app was invited to. */
export async function slackChannels() {
  const out: { id: string; name: string; private: boolean }[] = []
  let cursor = ''
  do {
    const r = await api('conversations.list', { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000', ...(cursor ? { cursor } : {}) })
    for (const c of r.channels ?? []) out.push({ id: c.id, name: c.name, private: !!c.is_private })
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

/** An image uploaded unshared, for a message's blocks to show by its id. */
async function upload(filename: string, data: Buffer, title: string) {
  const up = await api('files.getUploadURLExternal', { filename, length: String(data.length), alt_txt: title }, { form: true })
  const put = await fetch(up.upload_url, { method: 'POST', body: new Uint8Array(data) })
  if (!put.ok) throw new Error(`Slack upload: HTTP ${put.status}`)
  await api('files.completeUploadExternal', { files: [{ id: up.file_id, title }] }, { form: true })
  return String(up.file_id)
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
