// The app's old main process, as a sidecar of the Tauri shell: `src/main/*` unchanged in spirit, `electron` served by
// ./electron-shim and the shell on the other end of stdin/stdout.
import { listen, serve, tell } from './rpc'

// stdout is the channel: anything printed to it would be read as a message
for (const level of ['log', 'info', 'debug'] as const) console[level] = (...args: unknown[]) => console.error(...args)

// where the shell put what ships with the app (the meeting helper, the TypeScript compiler, the tray icon)
;(process as unknown as { resourcesPath: string }).resourcesPath = process.env.TG_RESOURCES ?? ''

// An agent on Windows has no `nc -U`: `--relay <pipe>` makes this binary pipe its stdio to the app's MCP socket (main/mcp.ts)
if (process.argv[2] === '--relay') {
  const { connect } = await import('node:net')
  const socket = connect(process.argv[3])
  process.stdin.pipe(socket).pipe(process.stdout)
  await new Promise(() => {})
}

listen()
const { initSecrets, asset, closeRequested } = await import('./electron-shim')
serve('asset', ({ url }: { url: string }) => asset(url))
serve('window.close', ({ id }: { id: number }) => ({ close: closeRequested(id) }))
await initSecrets()
await import('../main/index')
tell('sidecar.ready')
