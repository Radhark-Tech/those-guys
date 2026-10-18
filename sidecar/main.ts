// The app's logic (everything in backend: chats, agents, git, files, MCP, sync…), run on bun as the sidecar of the Tauri
// shell. What only the OS can give comes from ./host, which asks the shell on the other end of stdin/stdout.
import { listen, onShellGone, serve, tell } from './rpc'

// The command line tool (`tg`, sidecar/cli.ts): this binary, run from a terminal. Before anything takes stdout over.
if (process.argv[2] === '--cli') {
  await (await import('./cli')).main(process.argv.slice(3))
  process.exit(0)
}

const t0 = performance.now()
/** Where the start spends its time, on stderr (`TG_BENCH=1`). */
const trace = (what: string) => process.env.TG_BENCH && console.error(`[sidecar] ${Math.round(performance.now() - t0).toString().padStart(6)} ms  ${what}`)

const bunVersion = process.versions.bun ?? '0.0.0'
const [bunMajor, bunMinor] = bunVersion.split('.').map(Number)
if (bunMajor < 1 || (bunMajor === 1 && bunMinor < 3)) {
  const message = `Those guys needs Bun 1.3 or newer; found Bun ${bunVersion}`
  console.error(message)
  tell('sidecar.error', { message })
  setTimeout(() => process.exit(1), 10)
  await new Promise<void>(() => {})
}

// stdout is the channel: anything printed to it would be read as a message
for (const level of ['log', 'info', 'debug'] as const) console[level] = (...args: unknown[]) => console.error(...args)

// An agent on Windows has no `nc -U`: `--relay <pipe>` makes this binary pipe its stdio to the app's MCP socket (main/mcp.ts)
if (process.argv[2] === '--relay') {
  const { connect } = await import('node:net')
  const socket = connect(process.argv[3])
  process.stdin.pipe(socket).pipe(process.stdout)
  await new Promise(() => {})
}

// The shell is the only reader of stdout: once it is gone, writing to it fails, and that must not stop the cleanup below
if (process.stdout.listenerCount('error') === 0) process.stdout.on('error', () => {})
// No shell, no app. Its end of stdin closing means it quit, crashed or was killed (a quit stops the sidecar itself); without
// this the sidecar, its agents and the meeting helper would outlive it, one more for every restart. The app logic's own
// cleanup (backend/index.ts) runs first; the delay is for what it stops to go down.
onShellGone(() => void setTimeout(() => process.exit(0), 1_000))
listen()
// the shell asks before quitting: no answer means this event loop is stuck, and the app quits without asking (lib.rs)
serve('ping', () => true)
trace('listening')
const { asset, closeRequested } = await import('./host')
serve('asset', ({ url }: { url: string }) => asset(url))
serve('window.close', ({ id }: { id: number }) => ({ close: closeRequested(id) }))
trace('host loaded')
await import('../backend/index')
trace('app logic loaded')
tell('sidecar.ready')
