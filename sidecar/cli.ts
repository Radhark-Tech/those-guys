// The command line tool (put on PATH from Settings, backend/cliInstall.ts runs this as `sidecar --cli`): talks to the app over
// its CLI socket with the same MCP tools agents use, and starts the app when it isn't running.
import { connect, type Socket } from 'node:net'
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const NAME = process.env.TG_NAME || 'tg'
const APP = process.env.TG_APP ?? ''
const HELP = `those guys from the terminal

  ${NAME}                     open the app
  ${NAME} <folder>            open a folder as a project (${NAME} . for this one)
  ${NAME} <file>[:line]       open a file, at a line
  ${NAME} ask "<prompt>"      ask an agent in this folder and print its reply; piped input is added to the prompt
                         -m <model> picks one (see ${NAME} models), --bg leaves it working in the app
  ${NAME} run "<command>"     run a command in a shell pane of this folder's project
  ${NAME} projects            open projects
  ${NAME} ports               listening ports and what runs on them
  ${NAME} models              agent models
  ${NAME} meetings            recent meetings
  ${NAME} meeting [id]        a meeting's summary, the latest by default (--transcript, --notes)
  ${NAME} tasks               open tasks from meetings and Tasks (--mine for yours)

  --json                 lists as JSON, for scripts
`

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const fail = (msg: string): never => (console.error(msg), process.exit(1))
const focus = () => APP && execFileSync('open', ['-a', APP])

const tryConnect = () =>
  new Promise<Socket | null>((ok) => {
    const s = connect(process.env.TG_SOCK ?? '')
    s.once('connect', () => ok(s)).once('error', () => ok(null))
  })

type Call = (name: string, args?: object) => Promise<any>

/** A connection to the app, MCP's handshake done; starts the app if it isn't running. */
async function app(): Promise<Call> {
  let sock = await tryConnect()
  const launched = !sock
  if (!sock) {
    if (!APP) fail("those guys isn't running. Start it first.")
    execFileSync('open', ['-g', '-a', APP])
    for (let i = 0; i < 120 && !sock; i++) sock = await sleep(250).then(tryConnect)
    if (!sock) fail("those guys didn't start.")
  }
  const s = sock!
  const waiting = new Map<number, (m: any) => void>()
  let buf = ''
  let id = 0
  s.setEncoding('utf8')
  s.on('data', (d: string) => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const m = buf.slice(0, i).trim() && JSON.parse(buf.slice(0, i))
      if (m && m.id != null && !m.method) waiting.get(m.id)?.(m)
    }
  })
  s.on('close', () => waiting.forEach((f) => f({ error: { message: 'those guys closed the connection.' } })))
  const rpc = (method: string, params: object) =>
    new Promise<any>((ok) => {
      waiting.set(++id, ok)
      s.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: NAME, version: '1' } })
  s.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const until = Date.now() + 30_000
  return async (name, args = {}) => {
    for (;;) {
      const m = await rpc('tools/call', { name, arguments: args })
      if (m.error) fail(m.error.message)
      const text: string = m.result.content?.[0]?.text ?? ''
      if (!m.result.isError) return text === 'ok' ? undefined : JSON.parse(text)
      // just started: the window is still loading
      if (!(launched && /window is closed/.test(text) && Date.now() < until)) fail(text)
      await sleep(500)
    }
  }
}

/** The open project this folder is in (the deepest), else this folder opened as one. */
async function here(call: Call): Promise<{ id: string; path: string }> {
  const cwd = process.cwd() + '/'
  const ps: { id: string; path: string }[] = await call('projects_list')
  return ps.filter((p) => cwd.startsWith(p.path.replace(/\/?$/, '/'))).sort((a, b) => b.path.length - a.path.length)[0] ?? call('project_open', { path: process.cwd() })
}

const table = (rows: (string | number | undefined)[][]) => {
  const w = rows[0]?.map((_, i) => Math.max(...rows.map((r) => String(r[i] ?? '').length))) ?? []
  for (const r of rows) console.log(r.map((c, i) => String(c ?? '').padEnd(i < r.length - 1 ? w[i] : 0)).join('  '))
}

async function ask(call: Call, words: string[], model: string | undefined, bg: boolean) {
  let prompt = words.join(' ')
  if (!process.stdin.isTTY) {
    let piped = ''
    for await (const c of process.stdin) piped += c
    prompt = [prompt, piped.trim()].filter(Boolean).join('\n\n')
  }
  if (!prompt) fail(`What to ask? ${NAME} ask "…"`)
  let choice
  if (model) {
    const accounts: { accountId: string; models: { id: string }[] }[] = await call('models_list')
    const a = accounts.find((x) => x.models.some((m) => m.id === model)) ?? fail(`No model ${model}. See ${NAME} models.`)
    choice = { accountId: a.accountId, model }
  }
  const { chatId } = await call('chat_start', { projectId: (await here(call)).id, prompt, model: choice })
  if (bg) return console.log(chatId)
  let since: number | undefined
  let asked = ''
  let started = false
  for (;;) {
    const v = await call('chat_read', { chatId, since })
    for (const e of v.entries) {
      if (e.t === 'turn_start') started = true
      else if (e.t === 'text') console.log(e.text)
      else if (e.t === 'tool_start') console.error(`\x1b[2m· ${e.summary || e.name}\x1b[0m`)
      else if (e.t === 'error') console.error(e.text)
      else if (e.t === 'question' || e.t === 'plan') console.error('It asks you something: answer in the app.')
    }
    since = v.next
    const p = v.waitingForPermission
    if (p && p.summary !== asked) console.error(`Waiting for your OK in the app: ${p.tool} ${(asked = p.summary)}`)
    if (started && !v.busy) return
    await sleep(400)
  }
}

export async function main(argv: string[]) {
  const flag = (f: string) => argv.includes(f)
  const opt = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined)
  const json = flag('--json')
  const words = argv.filter((a, i) => !a.startsWith('-') && argv[i - 1] !== '-m')
  const [cmd, ...rest] = words
  const out = (v: unknown, rows: () => (string | number | undefined)[][]) => (json ? console.log(JSON.stringify(v, null, 2)) : table(rows()))

  if (flag('-h') || flag('--help') || cmd === 'help') return console.log(HELP)
  if (!cmd) return APP ? focus() : console.log(HELP)
  const call = await app()
  switch (cmd) {
    case 'ask':
      return ask(call, rest, opt('-m'), flag('--bg'))
    case 'run': {
      const p = await here(call)
      await call('shell_run', { projectId: p.id, cmd: rest.join(' ') || undefined })
      return focus()
    }
    case 'projects': {
      const ps: { name: string; path: string }[] = await call('projects_list')
      return out(ps, () => ps.map((p) => [p.name, p.path]))
    }
    case 'ports': {
      const ps: { port: number; url: string; project?: string; process?: string; docker?: string }[] = await call('ports_list')
      return out(ps, () => ps.map((p) => [p.port, p.project ?? '', p.docker ?? p.process ?? '', p.url]))
    }
    case 'models': {
      const as: { label: string; provider: string; models: { id: string; label: string }[] }[] = await call('models_list')
      return out(as, () => as.flatMap((a) => a.models.map((m) => [m.id, m.label, a.label || a.provider])))
    }
    case 'meetings': {
      const ms: { id: string; title: string; label?: string; startedAt: string }[] = await call('meetings_list')
      return out(ms, () => ms.map((m) => [new Date(m.startedAt).toLocaleString('sv-SE').slice(0, 16), // local YYYY-MM-DD HH:mm
         m.title, m.label ?? '', m.id]))
    }
    case 'tasks': {
      const ts: { text: string; owner?: string; due?: string; label?: string; meeting?: string }[] = await call('tasks_list', { mine: flag('--mine') })
      return out(ts, () => ts.map((x) => [x.due?.slice(0, 10) ?? '', x.text, x.owner ?? '', x.label ?? x.meeting ?? '']))
    }
    case 'meeting': {
      const m = await call('meeting_read', { id: rest[0] ?? 'latest', part: flag('--transcript') ? 'transcript' : flag('--notes') ? 'notes' : undefined })
      return json ? console.log(JSON.stringify(m, null, 2)) : console.log(m.text || `(no ${m.part})`)
    }
  }
  // a folder or file, a file maybe with :line or :line:col
  const at = /^(.+?):(\d+)(?::\d+)?$/.exec(cmd)
  const [path, line] = existsSync(cmd) || !at ? [cmd, undefined] : [at[1], +at[2]]
  if (!existsSync(path)) fail(`${NAME}: no ${cmd}. ${NAME} help lists the commands.`)
  const full = resolve(path)
  if (statSync(full).isDirectory()) await call('project_open', { path: full })
  else await call('file_open', { path: full, line })
  focus()
}
