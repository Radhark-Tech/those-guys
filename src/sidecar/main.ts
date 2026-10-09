// The app's logic (everything in src/main: chats, agents, git, files, MCP, sync…), run on bun as the sidecar of the Tauri
// shell. What only the OS can give comes from ./host, which asks the shell on the other end of stdin/stdout.
import { listen, serve, tell } from './rpc'

// stdout is the channel: anything printed to it would be read as a message
for (const level of ['log', 'info', 'debug'] as const) console[level] = (...args: unknown[]) => console.error(...args)

// An agent on Windows has no `nc -U`: `--relay <pipe>` makes this binary pipe its stdio to the app's MCP socket (main/mcp.ts)
if (process.argv[2] === '--relay') {
  const { connect } = await import('node:net')
  const socket = connect(process.argv[3])
  process.stdin.pipe(socket).pipe(process.stdout)
  await new Promise(() => {})
}

listen()
const { startSecrets, asset, closeRequested } = await import('./host')
serve('asset', ({ url }: { url: string }) => asset(url))
serve('window.close', ({ id }: { id: number }) => ({ close: closeRequested(id) }))
startSecrets() // the keychain may wait on a prompt: not waited for here
await import('../main/index')
tell('sidecar.ready')
