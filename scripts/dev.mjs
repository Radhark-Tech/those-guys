import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

function canListen(port) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', (error) => {
      server.close()
      reject(error)
    })
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function freePort(from = 5173) {
  for (let port = from; port < 65536; port++) {
    try {
      await canListen(port)
      return port
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('No free development port found.')
}

const port = await freePort()
const tauri = join(root, 'node_modules/.bin/tauri' + (process.platform === 'win32' ? '.cmd' : ''))
// Its own app id and data folder, so it runs beside the installed app instead of handing over to it
const config = { identifier: 'com.thoseguys.app.dev', productName: 'Those guys Dev', build: { devUrl: `http://127.0.0.1:${port}` } }
const data = process.env.TG_USER_DATA ?? join(homedir(), 'Library', 'Application Support', 'those-guys-dev')
const child = spawn(tauri, ['dev', '--config', JSON.stringify(config)], {
  cwd: root,
  env: { ...process.env, TG_DEV_PORT: String(port), TG_USER_DATA: data },
  stdio: 'inherit',
})

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal))
child.once('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
