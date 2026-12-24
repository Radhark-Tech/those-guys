import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../sidecar/host', () => ({
  secrets: { available: async () => true, seal: async (s: string) => Buffer.from('enc:' + s).toString('base64'), unseal: async (s: string) => Buffer.from(s, 'base64').toString().replace(/^enc:/, '') },
}))
const saved = vi.hoisted(() => ({ v: null as any }))
vi.mock('./store', () => ({ load: (_n: string, f: unknown) => saved.v ?? f, save: (_n: string, v: unknown) => void (saved.v = v) }))
import { connectSlack, listenSlack, mrkdwn, noPing, onSlackEvent, postCard, postFile, slackPeople, slackStatus, stopListening, waitHi, type SlackEvent } from './slack'
import { withoutSnapshots } from '../shared/types'

type Call = { method: string; auth?: string; body: any }
let calls: Call[] = []
/** A fake Slack: answers per method, from a queue when given one. */
function fakeSlack(answers: Record<string, any | any[]>) {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    const method = url.replace(/^.*\/api\//, '').replace(/^https:\/\/upload\.test\/.*/, 'UPLOAD')
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body
    calls.push({ method, auth: init.headers?.Authorization, body })
    const a = answers[method]
    const r = Array.isArray(a) ? a.shift() : a
    return { ok: true, status: 200, json: async () => r ?? { ok: true } }
  }))
}

beforeEach(() => {
  saved.v = null
})

it('an agent’s words can’t ring a whole channel', () => {
  expect(noPing('done <!channel> <@U1> <https://x|y>')).toBe('done &lt;!channel> <@U1> <https://x|y>')
})

describe('slack', () => {
  it('keeps a checked bot token encrypted and refuses anything else', async () => {
    await expect(connectSlack('xoxp-user')).rejects.toThrow(/xoxb-/)
    fakeSlack({ 'auth.test': { ok: true, team: 'Initech' } })
    expect(await connectSlack(' xoxb-123 ')).toEqual({ team: 'Initech' })
    expect(saved.v.token).not.toContain('xoxb-123')
    expect(await slackStatus()).toMatchObject({ team: 'Initech', listening: false })
  })

  it('posts the card, waits out an image Slack hasn’t processed, and threads the summary', async () => {
    saved.v = { token: Buffer.from('enc:xoxb-1').toString('base64'), team: 'T' }
    fakeSlack({
      'files.getUploadURLExternal': { ok: true, upload_url: 'https://upload.test/x', file_id: 'F1' },
      'chat.postMessage': [{ ok: false, error: 'invalid_blocks' }, { ok: true, channel: 'C1', ts: '1.2', message: { blocks: [{ type: 'image' }] } }, { ok: true }],
      'chat.getPermalink': { ok: true, permalink: 'https://slack/p1' },
    })
    const r = await postCard('C1', Buffer.from('png'), 'Kickoff', 'Thu · 30 min · Acme', '## Decisions\n- **Ship** Friday', '@Gabriel shared', [], 1)
    expect(r).toEqual({ channel: 'C1', ts: '1.2', link: 'https://slack/p1', image: true })
    expect(calls.map((c) => c.method)).toEqual(['files.getUploadURLExternal', 'UPLOAD', 'files.completeUploadExternal', 'chat.postMessage', 'chat.postMessage', 'chat.postMessage', 'chat.getPermalink'])
    expect(calls[0].auth).toBe('Bearer xoxb-1')
    expect(JSON.parse(calls[2].body.files)).toEqual([{ id: 'F1', title: 'Kickoff' }])
    expect(calls[4].body.blocks[0]).toEqual({ type: 'context', elements: [{ type: 'mrkdwn', text: '@Gabriel shared' }] })
    expect(calls[4].body.blocks[1]).toEqual({ type: 'image', slack_file: { id: 'F1' }, alt_text: 'Kickoff' })
    expect(calls[5].body).toMatchObject({ channel: 'C1', thread_ts: '1.2', blocks: [{ type: 'markdown', text: '## Decisions\n- **Ship** Friday' }] })
  })

  it('a file goes in the thread of a message of its own: to a person, in the DM that message opened', async () => {
    saved.v = { token: Buffer.from('enc:xoxb-1').toString('base64'), team: 'T' }
    fakeSlack({ 'chat.postMessage': { ok: true, channel: 'D9', ts: '5.1' }, 'files.getUploadURLExternal': { ok: true, upload_url: 'https://upload.test/a', file_id: 'FA' } })
    await postFile('U7', '**Retro** · 12:30 – 14:10', 'retro-12.30.m4a', Buffer.from('aac'), 'Retro · 12:30 – 14:10')
    expect(calls.map((c) => c.method)).toEqual(['chat.postMessage', 'files.getUploadURLExternal', 'UPLOAD', 'files.completeUploadExternal'])
    expect(calls[0].body).toMatchObject({ channel: 'U7', text: '*Retro* · 12:30 – 14:10' })
    expect(calls[1].body).toEqual({ filename: 'retro-12.30.m4a', length: '3' })
    expect(calls[3].body).toMatchObject({ channel_id: 'D9', thread_ts: '5.1' })
  })

  it('still posts without the image, says why Slack refused, and speaks mrkdwn where markdown blocks are missing', async () => {
    saved.v = { token: Buffer.from('enc:xoxb-1').toString('base64'), team: 'T' }
    const bad = { ok: false, error: 'invalid_blocks' }
    fakeSlack({
      'files.getUploadURLExternal': { ok: true, upload_url: 'https://upload.test/x', file_id: 'F1' },
      'chat.postMessage': [bad, bad, bad, bad, bad, { ok: true, channel: 'C1', ts: '9', message: { blocks: [] } }, bad, { ok: true }],
    })
    const r = await postCard('C1', Buffer.from('png'), 'Kickoff', 'Thu', '## Decisions\n- **Ship**', '@G shared', [], 1)
    expect(r.image).toBe(false)
    expect(calls.at(-2)?.body).toEqual({ channel: 'C1', thread_ts: '9', text: '*Decisions*\n• *Ship*' })
    fakeSlack({ 'files.getUploadURLExternal': { ok: true, upload_url: 'https://upload.test/x', file_id: 'F1' }, 'chat.postMessage': { ok: false, error: 'not_in_channel' } })
    await expect(postCard('G1', Buffer.from('png'), 'K', 'Thu', 'x', '@G shared', [], 1)).rejects.toThrow(/invite @Those guys/)
    expect(mrkdwn('# A\n  * b')).toBe('*A*\n  • b')
  })

  it('puts the snapshots the summary placed in the thread where it put them, and leaves them out of plain text', async () => {
    saved.v = { token: Buffer.from('enc:xoxb-1').toString('base64'), team: 'T' }
    fakeSlack({
      'files.getUploadURLExternal': [{ ok: true, upload_url: 'https://upload.test/c', file_id: 'FC' }, { ok: true, upload_url: 'https://upload.test/s', file_id: 'FS' }],
      'chat.postMessage': [{ ok: true, channel: 'C1', ts: '1.2', message: { blocks: [{ type: 'image' }] } }, { ok: false, error: 'invalid_blocks' }, { ok: true }],
    })
    const summary = '## Board\n- Ana moved PLLL-9161\n![The sprint board](snapshots/00-03-20.jpg)\n\n## Next\n- Ship\n![gone](snapshots/00-09-00.jpg)'
    await postCard('C1', Buffer.from('png'), 'Daily', 'Thu', summary, '@G shared', [{ file: '00-03-20.jpg', data: Buffer.from('jpg') }], 1)
    expect(calls.filter((c) => c.method === 'files.getUploadURLExternal').map((c) => c.body.filename)).toEqual(['meeting.png', '00-03-20.jpg'])
    const thread = calls.filter((c) => c.method === 'chat.postMessage').at(-1)!.body
    expect(thread.blocks).toEqual([
      { type: 'markdown', text: '## Board\n- Ana moved PLLL-9161' },
      { type: 'image', slack_file: { id: 'FS' }, alt_text: 'The sprint board' },
      { type: 'markdown', text: '## Next\n- Ship' }, // a snapshot that isn't there is just left out
    ])
    expect(thread.text).not.toContain('snapshots/')
    expect(mrkdwn(summary)).toBe('*Board*\n• Ana moved PLLL-9161\n\n*Next*\n• Ship')
  })

  it('hears Slack over Socket Mode: acknowledges each envelope, hands its event on, and Say hi keeps who you are', async () => {
    const acks: string[] = []
    const server = (globalThis as any).Bun.serve({
      port: 0,
      fetch: (req: Request, srv: any) => (srv.upgrade(req) ? undefined : new Response('no', { status: 400 })),
      websocket: {
        open: (ws: any) => {
          ws.send(JSON.stringify({ type: 'hello' }))
          ws.send(JSON.stringify({ type: 'events_api', envelope_id: 'E1', payload: { event: { type: 'app_mention', user: 'U9', text: '<@B1> hi', channel: 'C1', ts: '1.1' } } }))
        },
        message: (_ws: unknown, m: string) => void acks.push(JSON.parse(String(m)).envelope_id),
      },
    })
    saved.v = { token: Buffer.from('enc:xoxb-1').toString('base64'), team: 'T' }
    fakeSlack({ 'apps.connections.open': { ok: true, url: `ws://localhost:${server.port}` }, 'users.info': { ok: true, user: { name: 'gabriel', profile: { display_name: 'Gabriel' } } }, 'conversations.info': { ok: true, channel: { name: 'eng' } } })
    await expect(listenSlack('xoxb-wrong')).rejects.toThrow(/xapp-/)
    const events: SlackEvent[] = []
    onSlackEvent((e) => events.push(e))
    const hi = waitHi(5000)
    await listenSlack(' xapp-1-abc ')
    expect(await hi).toEqual({ name: 'Gabriel', channel: 'eng', text: '<@B1> hi' })
    await new Promise((r) => setTimeout(r, 50))
    expect(acks).toEqual(['E1'])
    expect(events).toMatchObject([{ type: 'app_mention', user: 'U9' }])
    expect(saved.v.me).toEqual({ id: 'U9', name: 'Gabriel' })
    expect(saved.v.app).not.toContain('xapp')
    expect(calls.find((c) => c.method === 'apps.connections.open')?.auth).toBe('Bearer xapp-1-abc')
    stopListening()
    server.stop(true)
  })

  it('lists people to DM, without bots, Slackbot or deactivated accounts', async () => {
    saved.v = { token: Buffer.from('enc:xoxb-1').toString('base64'), team: 'T' }
    fakeSlack({
      'users.list': [
        { ok: true, members: [{ id: 'U2', name: 'zed', real_name: 'Zed', profile: { display_name: '' } }, { id: 'USLACKBOT', name: 'slackbot' }], response_metadata: { next_cursor: 'c' } },
        { ok: true, members: [{ id: 'U1', name: 'ana', profile: { display_name: 'Ana' } }, { id: 'B1', name: 'bot', is_bot: true }, { id: 'U3', name: 'old', deleted: true }] },
      ],
    })
    expect((await slackPeople()).map((p) => [p.id, p.name])).toEqual([['U1', 'Ana'], ['U2', 'Zed']])
    expect(calls[1].body.cursor).toBe('c')
  })
})

describe('withoutSnapshots', () => {
  const md = '## A\ntext\n\n![one](snapshots/00-01-00.jpg)\n\n## B\n![two](snapshots/00-02-00.jpg)\nend'
  it('drops every screen, or only the ones named', () => {
    expect(withoutSnapshots(md)).toBe('## A\ntext\n\n## B\nend')
    expect(withoutSnapshots(md, ['00-02-00.jpg'])).toBe('## A\ntext\n\n![one](snapshots/00-01-00.jpg)\n\n## B\nend')
    expect(withoutSnapshots(md, [])).toBe(md)
  })
})
