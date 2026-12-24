// The Phone access relay as a server: `bun relay/main.ts`. PORT (8787), MOBILE_DIR (../dist-mobile).
// MAX_PER_IP: open sockets from one address (200; 0 for no limit).
// Put it behind TLS (a proxy or a host that gives HTTPS): the page needs a secure context for WebCrypto.
import { join, normalize } from 'node:path'
import { createRelay } from './relay'

declare const Bun: any

const dir = process.env.MOBILE_DIR ?? join(import.meta.dirname, '..', 'dist-mobile')
// The phone's viewer for HTML files: an empty page in a sandboxed frame (its own origin-less world, no access to the
// phone's keys) that writes in the HTML the phone posts it. A served page rather than a blob: or srcdoc frame because
// those inherit the phone page's strict policy (no scripts) and iOS shows blob: in a sandboxed frame blank.
const VIEW = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><script>addEventListener('message',function f(e){if(e.source!==parent||typeof e.data!=='string')return;removeEventListener('message',f);document.open();document.write(e.data);document.close()});parent.postMessage('tg-view-ready','*')</script>`
const relay = createRelay({
  ...(process.env.MAX_PER_IP ? { maxPerIp: Number(process.env.MAX_PER_IP) } : {}),
  static: async (path) => {
    if (path === '/view') return new Response(VIEW, { headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; frame-ancestors 'self'",
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-cache',
    } })
    let name: string
    try { name = decodeURIComponent(path) } catch { return null }
    if (name.includes('\0')) return null
    const rel = normalize(name === '/' ? '/mobile.html' : name).replace(/^(\.\.[/\\])+/, '')
    const file = Bun.file(join(dir, rel))
    if (!(await file.exists())) return null
    const headers: Record<string, string> = {
      'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' blob: data:; media-src blob:; frame-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'cache-control': rel.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    }
    return new Response(file, { headers })
  },
})
const server = Bun.serve({ port: Number(process.env.PORT ?? 8787), development: false, fetch: relay.fetch, websocket: relay.websocket })
console.log(`relay on :${server.port}, page from ${dir}`)
