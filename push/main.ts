// The push gateway as a server: `bun push/main.ts`. PORT (8080), APNS_KEY (the .p8's text, from Secret Manager), APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC. TRUST_PROXY=1 behind a proxy other than Cloud Run's.
import { createApns } from './apns'
import { createGateway } from './gateway'

declare const Bun: any

const env = (k: string) => process.env[k] || (console.error(`set ${k}`), process.exit(1))
const send = createApns({ p8: env('APNS_KEY'), keyId: env('APNS_KEY_ID'), teamId: env('APNS_TEAM_ID'), topic: env('APNS_TOPIC') })
const handle = createGateway(send, Date.now, !!(process.env.K_SERVICE || process.env.TRUST_PROXY)) // Cloud Run sets K_SERVICE
const server = Bun.serve({
  port: Number(process.env.PORT ?? 8080),
  development: false,
  maxRequestBodySize: 4096,
  fetch: (req: Request, s: any) => handle(req, s.requestIP(req)?.address),
  error: () => new Response(null, { status: 500 }), // Bun's own error page would quote the request
})
console.log(`push gateway on :${server.port}`)
