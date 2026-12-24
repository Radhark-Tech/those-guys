// Run from the repository root. No network or app startup.
import { readFileSync, writeFileSync } from 'node:fs'
import { eventCatalog, eventNames, PublicEventSchema } from '../../shared/events.ts'
import { signature } from '../../backend/webhooksTransport.ts'

const rows = eventNames.map(name => {
  const { group, schema, description, example } = eventCatalog[name]
  schema.parse(example)
  const status = 'status' in schema.shape ? (schema.shape.status.options ?? [...schema.shape.status.values]).join(', ') : '—'
  return '| ' + group + ' | `' + name + '` | ' + description + ' | ' + status + ' |'
})
const path = new URL('../events-webhooks.md', import.meta.url)
const doc = readFileSync(path, 'utf8')
const start = '<!-- catalog -->', end = '<!-- /catalog -->'
if (!doc.includes(start) || !doc.includes(end)) throw new Error('Missing catalog markers')
const table = [start, '| Group | Event | Meaning | status |', '|---|---|---|---|', ...rows, end].join('\n')
const next = doc.replace(/<!-- catalog -->[\s\S]*?<!-- \/catalog -->/, table)
const key = Buffer.from(Array.from({length: 32}, (_, i) => i)).toString('base64url')
const timestamp = '1800000000'
const delivery = 'dlv_11111111-1111-4111-8111-111111111111'
const event = 'state.snapshot'
const id = 'evt_' + 'a'.repeat(32)
const body = JSON.stringify(PublicEventSchema.parse({
  id, version: 1, event, timestamp: new Date(Number(timestamp) * 1000).toISOString(),
  source: { application: 'those-guys', instance_id: 'ins_' + 'b'.repeat(32) },
  seq: 42, test: false, data: eventCatalog[event].example,
}))
const headers = {
  'X-Those-Guys-Event': event,
  'X-Those-Guys-Event-Id': id,
  'X-Those-Guys-Timestamp': timestamp,
  'X-Those-Guys-Delivery-Id': delivery,
  'X-Those-Guys-Signature': signature(key, timestamp, id, delivery, body),
}
const vector = new URL('./vector.json', import.meta.url)
const fixture = JSON.stringify({ key, headers, body }, null, 2) + '\n'
if (process.argv.includes('--write')) {
  writeFileSync(path, next)
  writeFileSync(vector, fixture)
} else if (next !== doc || fixture !== readFileSync(vector, 'utf8')) {
  throw new Error('Reference drift. Re-run with --write and inspect the diff.')
}
console.log(eventNames.length + ' events and signature vector checked')
