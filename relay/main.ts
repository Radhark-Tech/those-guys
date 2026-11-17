// The Phone access relay as a server: `bun relay/main.ts`. PORT (8787), MOBILE_DIR (../dist-mobile).
// Put it behind TLS (a proxy or a host that gives HTTPS): the page needs a secure context for WebCrypto.
import { join, normalize } from 'node:path'
import { createRelay } from './relay'

declare const Bun: any

const dir = process.env.MOBILE_DIR ?? join(import.meta.dirname, '..', 'dist-mobile')
const relay = createRelay({
  static: async (path) => {
    const rel = normalize(path === '/' ? '/mobile.html' : decodeURIComponent(path)).replace(/^(\.\.[/\\])+/, '')
    const file = Bun.file(join(dir, rel))
    if (!(await file.exists())) return null
    const headers: Record<string, string> = {
      'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; media-src blob:; frame-src blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'cache-control': rel.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    }
    return new Response(file, { headers })
  },
})
const server = Bun.serve({ port: Number(process.env.PORT ?? 8787), fetch: relay.fetch, websocket: relay.websocket })
console.log(`relay on :${server.port}, page from ${dir}`)
